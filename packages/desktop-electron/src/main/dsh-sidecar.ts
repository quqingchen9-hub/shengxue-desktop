type DshReadableStream = {
  on(event: "data", listener: (data: Buffer | string) => void): unknown
  off(event: "data", listener: (data: Buffer | string) => void): unknown
}

export interface DshChildProcess {
  readonly stdout: DshReadableStream | null
  readonly stderr: DshReadableStream | null
  readonly pid?: number
  send(message: unknown): boolean
  kill(signal?: NodeJS.Signals | number): boolean
  // "error" is declared because it must be listened to, not because anything
  // here wants it: an EventEmitter with no "error" listener rethrows the event
  // as an uncaught exception, and in the main process that is the app dying
  // before any promise this module returns can settle.
  on(event: "exit", listener: (code: number | null) => void): this
  on(event: "error", listener: (error: Error) => void): this
  on(event: "message", listener: (message: unknown) => void): this
  once(event: "exit", listener: (code: number | null) => void): this
  off(event: "exit", listener: (code: number | null) => void): this
  off(event: "message", listener: (message: unknown) => void): this
}

type SpawnDshProcess = (
  executable: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe", "ipc"] },
) => DshChildProcess

type LaunchDshSidecarOptions = {
  executable: string
  dshBin: string
  sidecarPreload: string
  env: NodeJS.ProcessEnv
  stopTimeoutMs?: number
  spawn: SpawnDshProcess
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onError?: (error: Error) => void
  /**
   * Owned-sidecar expert plugin snapshots. Only messages of the exact type
   * `shengxue:expert-plugins` are routed here, from the spawned child only —
   * never renderer-sourced. `state` is null when the sidecar reports the
   * authority (logout / failed refresh) is unavailable.
   */
  onExpertPluginState?: (state: unknown) => void
  /** Owned-sidecar login role (`shengxue:role`), same trust boundary as above; validate with {@link roleOf}. */
  onRole?: (role: unknown) => void
  /** Owned-sidecar host capability request. The response is carried back over the same IPC channel. */
  onHostRequest?: (request: { action: string; payload: Record<string, unknown> }) => unknown | Promise<unknown>
}

/** 登录角色：学员会话为 student，老师或未登录为 expert；其它值拒收（undefined） */
export type ShengxueRole = "student" | "expert"
export function roleOf(role: unknown): ShengxueRole | undefined {
  return role === "student" || role === "expert" ? role : undefined
}

/**
 * Strict shape check for an inbound expert plugin snapshot:
 * { edition:'expert', account_key:'<tenantId>-<adminId>', plugins:{students,copywriting,radar} }.
 * null clears flags; anything malformed is rejected (fail closed). radar is newer than
 * the other two, so a snapshot without it is still well-formed and reads as off.
 */
export function expertPluginStateOf(state: unknown): ExpertPluginState | null | undefined {
  if (state === null) return null
  if (typeof state !== "object" || state === null) return undefined
  const s = state as { edition?: unknown; account_key?: unknown; plugins?: unknown }
  if (s.edition !== "expert") return undefined
  if (typeof s.account_key !== "string" || !/^[1-9]\d*-[1-9]\d*$/.test(s.account_key)) return undefined
  if (typeof s.plugins !== "object" || s.plugins === null) return undefined
  const p = s.plugins as Record<string, unknown>
  if (typeof p.students !== "boolean" || typeof p.copywriting !== "boolean") {
    return undefined
  }
  return {
    edition: "expert",
    account_key: s.account_key,
    plugins: { students: p.students, copywriting: p.copywriting, radar: p.radar === true },
  }
}

export type ExpertPluginState = {
  edition: "expert"
  account_key: string
  plugins: { students: boolean; copywriting: boolean; radar: boolean }
}

export type DshRun = {
  ready: Promise<string>
  exited: Promise<number | null>
  stop(): Promise<void>
}

// Node reports a signal kill as a null code, so "code null" is what a plain
// interpolation puts in front of the user. It is not a status; say so.
export function describeExit(code: number | null) {
  return code === null ? "without a status code" : `with code ${code}`
}

const DEFAULT_STOP_TIMEOUT_MS = 5_000

/**
 * Readiness arrives as data on the IPC channel this spawn opens, sent by the
 * `shengxue-web-ready` plugin mounted inside the sidecar — which owns the
 * argument for why DSH's own `dsh web:` line is not an interface. The literal
 * is spelled independently on both sides so a rename on either fails a test
 * rather than hanging a launch.
 */
const WEB_READY_MESSAGE = "shengxue:web-ready"

/** The announced URL, or undefined for anything else the sidecar sends. */
function readyUrlOf(message: unknown) {
  if (typeof message !== "object" || message === null) return undefined
  const { type, url } = message as { type?: unknown; url?: unknown }
  if (type !== WEB_READY_MESSAGE || typeof url !== "string") return undefined
  return url
}

export function launchDshSidecar(options: LaunchDshSidecarOptions): DshRun {
  const child = options.spawn(
    options.executable,
    [
      "--expose-internals",
      "--import",
      options.sidecarPreload,
      options.dshBin,
      "web",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--no-open",
    ],
    {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  )

  let exitedAlready = false
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => {
      exitedAlready = true
      resolve(code)
    })
  })

  let settled = false
  let stopping: Promise<void> | undefined
  let rejectReady!: (error: Error) => void
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS

  const waitForExit = () => {
    if (exitedAlready) return Promise.resolve(true)
    return new Promise<boolean>((resolveWait) => {
      const waitTimeout = setTimeout(() => resolveWait(false), stopTimeoutMs)
      void exited.then(() => {
        clearTimeout(waitTimeout)
        resolveWait(true)
      })
    })
  }

  const cleanupReadiness = () => {
    child.off("message", onMessage)
    child.off("exit", onEarlyExit)
  }

  const stopProcess = () => {
    stopping ??= (async () => {
      if (!settled) {
        settled = true
        cleanupReadiness()
        rejectReady(new Error("DSH stopped before readiness"))
      }
      if (exitedAlready || child.pid === undefined) return
      try {
        child.send("SIGTERM")
      } catch {
        child.kill()
      }
      if (await waitForExit()) return
      if (!exitedAlready) child.kill("SIGKILL")
      await waitForExit()
    })()
    return stopping
  }

  const fail = async (error: Error, terminate: boolean) => {
    if (settled) return
    settled = true
    cleanupReadiness()
    rejectReady(error)
    if (terminate && child.pid !== undefined) await stopProcess()
  }

  const onEarlyExit = (code: number | null) => {
    void fail(new Error(`DSH exited before readiness ${describeExit(code)}`), false)
  }

  // Spawn failure — an unexecutable helper, a bad path, a process table that
  // is full — arrives here rather than as a throw from spawn(), and it is the
  // one failure where no child exists: readiness will never time out, and the
  // exit event will never come, so this is the only signal there is. It stays
  // attached past readiness because kill and send report their failures the
  // same way, and dropping the listener would put the crash back.
  const onSpawnError = (error: Error) => {
    options.onError?.(error)
    void fail(new Error(`DSH failed to start: ${error.message}`, { cause: error }), true)
  }

  let resolveReady!: (url: string) => void
  const ready = new Promise<string>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })

  const onMessage = (message: unknown) => {
    const url = readyUrlOf(message)
    if (url === undefined) return
    settled = true
    cleanupReadiness()
    resolveReady(url)
  }

  child.on("message", onMessage)

  // Independent channel for expert plugin state: deliberately NOT removed on
  // readiness — the sidecar publishes snapshots for the whole session. Only
  // the exact type is routed; everything else stays untouched. Detached on exit.
  const onSidecarMessage = (message: unknown) => {
    if (typeof message !== "object" || message === null) return
    const { type } = message as { type?: unknown }
    if (type === "shengxue:expert-plugins") {
      options.onExpertPluginState?.((message as { state?: unknown }).state)
      return
    }
    if (type === "shengxue:role") {
      options.onRole?.((message as { role?: unknown }).role)
      return
    }
    if (type !== "shengxue:host-request") return
    const { requestId, action, payload } = message as { requestId?: unknown; action?: unknown; payload?: unknown }
    const respond = (response: { result?: unknown; error?: string }) => {
      if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 120) return
      try {
        child.send({ type: "shengxue:host-response", requestId, ...response })
      } catch {
        // The child may already be gone; the caller's timeout owns the user-visible failure.
      }
    }
    if (typeof action !== "string" || typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      respond({ error: "invalid host request" })
      return
    }
    if (!options.onHostRequest) {
      respond({ error: "host requests are unavailable" })
      return
    }
    void Promise.resolve()
      .then(() => options.onHostRequest?.({ action, payload: payload as Record<string, unknown> }))
      .then(
        (result) => respond({ result }),
        (error) => respond({ error: error instanceof Error ? error.message : String(error) }),
      )
  }
  child.on("message", onSidecarMessage)
  child.once("exit", () => child.off("message", onSidecarMessage))
  // Both streams are forwarded whole and unbuffered. They are log now and
  // nothing else — no line here is parsed, and holding one back until its
  // newline would only hide the last thing a wedged or dying runtime said,
  // which is what the startup-failure dialog is built from.
  child.stdout?.on("data", (data: Buffer | string) => options.onStdout?.(data.toString()))
  child.stderr?.on("data", (data: Buffer | string) => options.onStderr?.(data.toString()))
  child.once("exit", onEarlyExit)
  child.on("error", onSpawnError)

  // There is deliberately no readiness deadline. The sidecar says nothing at
  // all until it is ready, so elapsed silence cannot tell a wedged runtime from
  // a slow one — a first launch behind an antivirus scan of the freshly
  // unpacked runtime looks exactly like a hang. A deadline here only ever
  // killed starts that were about to succeed (#1614). The failures that are
  // real announce themselves above: the process exits, or the spawn errors.
  return { ready, exited, stop: stopProcess }
}
