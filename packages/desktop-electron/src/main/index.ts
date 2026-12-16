import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, session, shell, type Event } from "electron"
import contextMenu from "electron-context-menu"
import pkg from "electron-updater"
import { SHENGXUE_APP } from "./app-identity"
import {
  CHANNEL,
  UPDATE_CHANNEL,
  UPDATE_FEED_BASE,
  UPDATER_ACTIVE,
} from "./constants"
import { ciSmokeCdpSwitches } from "./ci-smoke-cdp"
import { DshLifecycle, type DshLifecycleState } from "./dsh-lifecycle"
import { createDshMenu } from "./dsh-menu"
import { assertDshPluginRequest } from "./dsh-plugins"
import {
  buildDshEnvironment,
  prepareDshProductHome,
  resolveHostModules,
  resolveDshPackagePath,
  resolvePnpmPackagePath,
  resolveProductResources,
} from "./dsh-product-home"
import { expertPluginStateOf, launchDshSidecar, roleOf, type ExpertPluginState } from "./dsh-sidecar"
import { fetchDouyinPage } from "./douyin"
import { createDouyinRadar } from "./douyin-radar"
import { prepareDshToolsEnvironment } from "./dsh-tools"
import { failingProfileBundle, removeProfileBundle } from "./dsh-profile-repair"
import { migrateDshHome, resolveDshHome } from "./shengxue-home"
import { initLogging } from "./logging"
import { detectSystemMenuLocale, type MenuLocale } from "./menu-labels"
import { createUpdateFeed, genericFeed, type FeedTarget } from "./update-feed"
import { applyUserShellPath } from "./user-shell-env"
import { SHENGXUE_ISSUE_URL, SHENGXUE_WEBSITE_URL } from "./support-links"
import { createUpdaterController } from "./updater"
import { createUpdateScheduler } from "./updater-scheduler"
import { pendingUpdateCacheDir } from "./updater-cache"
import { readStartupColorScheme, writeStartupColorScheme } from "./startup-theme"
import type { WindowColorScheme } from "./window-options"
import { applyWindowColorScheme, createMainWindow, navigateWindow, setDockIcon, setRoleIcon, setTitlebarModalDimmed, startupUrl } from "./windows"

contextMenu({ showSaveImageAs: true, showLookUpSelection: false, showSearchWithGoogle: false })

if (process.platform === "darwin") {
  try {
    process.chdir(homedir())
  } catch {}
}

const CI_SMOKE_HOME = process.env.SHENGXUE_CI_SMOKE_HOME
const CI_SMOKE_ENABLED = process.env.SHENGXUE_CI_SMOKE === "true"
const UPDATE_FEED_TIMEOUT_MS = 10_000
// Silent re-check cadence while the app runs: frequent enough that users who
// never quit pick up a release the same day, sparse enough to stay noise-free.
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const UPDATE_CHANNEL_FILE = process.platform === "win32" ? `${UPDATE_CHANNEL}.yml` : `${UPDATE_CHANNEL}-mac.yml`
// Shown when a second launch finds the data already in use. Without it the Dock
// icon bounces once and the launch disappears with nothing said.
const SECOND_INSTANCE_NOTICE: Record<MenuLocale, { message: string; detail: string; button: string }> = {
  en: {
    message: "Shengxue Assistant is already running",
    detail: "Another Shengxue Assistant window is using the same data. If you just upgraded, quit the older copy first, then open it again.",
    button: "OK",
  },
  zh: {
    message: "升学助手已经在运行",
    detail: "另一个升学助手窗口正在使用同一份数据。如果你刚从旧版本升级，请先退出旧版升学助手，再重新打开。",
    button: "好",
  },
}

// Offered when macOS finds the app running outside /Applications — almost always
// straight off the DMG. A copy that never lands in /Applications is invisible to
// Launchpad (Launchpad and the macOS 26 Apps launcher only index the Applications
// folders) and vanishes with the DMG eject, which reads as "the install didn't
// work". `moveToApplicationsFolder` quits and relaunches from the new location,
// so the offer has to happen before the window opens and the sidecar spawns.
const MOVE_TO_APPLICATIONS_NOTICE: Record<MenuLocale, { message: string; detail: string; move: string; stay: string }> = {
  en: {
    message: "Move to the Applications folder?",
    detail: "Shengxue Assistant is running outside the Applications folder. Apps outside it do not appear in Launchpad, and one running from the install disk image disappears when the image is ejected.",
    move: "Move to Applications",
    stay: "Keep Running Here",
  },
  zh: {
    message: "移到「应用程序」文件夹？",
    detail: "升学助手当前不在「应用程序」文件夹里运行。不在其中的应用不会出现在启动台；从安装磁盘映像直接运行的应用，在映像弹出后会整个消失。",
    move: "移到「应用程序」",
    stay: "仍在当前位置运行",
  },
}

const userDataRoot = CI_SMOKE_HOME ?? app.getPath("appData")
const appChannel = app.isPackaged ? CHANNEL : "dev"
const appIdentity = SHENGXUE_APP[appChannel]
app.setName(appIdentity.name)
if (CI_SMOKE_HOME) app.setPath("appData", CI_SMOKE_HOME)
app.setPath("userData", join(userDataRoot, appIdentity.id))
if (CI_SMOKE_HOME) app.setPath("logs", join(app.getPath("userData"), "logs"))

const CI_SMOKE_READY_FILE = join(app.getPath("userData"), "ci-smoke-ready.json")
const STARTUP_THEME_FILE = join(app.getPath("userData"), "startup-theme.json")
const { autoUpdater } = pkg
const logger = initLogging()
// Both the value and the reading of it have to wait for `ready`: before it,
// getLocale() answers "" and getSystemLocale() throws. getLocale() is also the
// wrong question — it reports the locale Electron's own UI was built for, which
// is en-US on a zh-CN machine. Everything that reads this runs after ready.
let menuLocale: MenuLocale = "en"

// GUI-launched apps inherit launchd's minimal PATH, so user-installed CLIs
// (`/opt/homebrew/bin`, …) stay invisible to everything we spawn. Kicking off
// the probe here lets it overlap Electron setup; it is awaited just before the
// first child spawn, so the sidecar and every later child inherit the fixed
// PATH. On failure (or off macOS) nothing changes.
const userShellPath = applyUserShellPath()

// Pure path work over values that never change for the life of the process, so
// there is nothing to sequence and nothing that can be read before it is set.
const productPaths = {
  appPath: app.isPackaged ? app.getAppPath() : join(dirname(fileURLToPath(import.meta.url)), "../.."),
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
}
const productResources = resolveProductResources(productPaths)
const productPreload = join(productResources.dsh, "product", "preload.cjs")

// DSH states the cause and the fix on its own stderr before it exits, and the
// window has no other copy of it: once DSH is gone, its stdio is gone with it.
// Keeping the tail costs a few kilobytes.
//
// It has to be tens of kilobytes, not a few: Node prints a failed plugin import
// as a chain of nested causes whose frames are all deep pnpm paths, so a single
// one runs past 4 KB and several failing plugins push the sentence that names
// them — the one fact the recovery path can act on — off the front of a short
// tail. What the dialog shows is capped separately; nobody wants 40 KB of Node
// stack in a message box.
const DSH_OUTPUT_TAIL_CHARS = 40_000
const DSH_OUTPUT_EXCERPT_CHARS = 4_000
let dshOutputTail = ""
// Set by launchDsh: the recovery path needs the profile directory, and the home
// is only settled once the migration inside launchDsh has run.
let dshHome: string | undefined
// 爆点雷达按账号分区；账号切换 / 关插件时整个丢弃
let douyinRadarInstance: { key: string; radar: ReturnType<typeof createDouyinRadar> } | undefined
// 最近一次经后端验证的专家插件状态（只收 owned sidecar 的快照，渲染层不可伪造）。
// undefined = 权威不可用/未登录 → 原生桥全部 fail closed。
let nativeExpertState: ExpertPluginState | undefined
// 每代 sidecar 一个序号：旧子进程迟到的快照不得改写当前身份
let sidecarGeneration = 0

function assertExpertPlugin(plugin: "students" | "copywriting" | "radar") {
  if (nativeExpertState?.plugins[plugin] !== true) throw new Error("此插件未开启")
}

/** 身份/开关快照落盘后的 reconciliation：同账号刷新不抖动，换身份/关插件/登出则先停后建 */
function applyExpertState() {
  const key = nativeExpertState?.account_key
  if (douyinRadarInstance && (nativeExpertState?.plugins.radar !== true || douyinRadarInstance.key !== key)) {
    douyinRadarInstance.radar.dispose()
    douyinRadarInstance = undefined
  }
}

function resetExpertState() {
  nativeExpertState = undefined
  douyinRadarInstance?.radar.dispose()
  douyinRadarInstance = undefined
}

/** 当前账号的爆点雷达；expectedAccount 来自 sidecar 请求，与宿主验证过的身份不一致就拒 */
function douyinRadar(expectedAccount?: unknown) {
  const state = nativeExpertState
  if (!state || state.plugins.radar !== true) throw new Error("「爆点雷达」插件未开启")
  if (expectedAccount !== undefined && expectedAccount !== state.account_key) throw new Error("账号已切换，请重试")
  if (douyinRadarInstance?.key !== state.account_key) {
    douyinRadarInstance?.radar.dispose()
    douyinRadarInstance = {
      key: state.account_key,
      radar: createDouyinRadar({ partition: `persist:shengxue-douyin-${state.account_key}` }),
    }
  }
  return douyinRadarInstance.radar
}

// Asked per use, never resolved once: `nativeTheme` means nothing before the
// app is ready.
let publishedColorScheme: WindowColorScheme | undefined = readStartupColorScheme(STARTUP_THEME_FILE)
function windowColorScheme(): WindowColorScheme {
  return publishedColorScheme ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light")
}
let currentProgress: number | null = null
// Set by launchDsh alongside dshHome: the login page's WeChat iframe is allowed
// to redirect into the callback on this origin, so the subframe guard needs it.
let shengxueApiBase: string | undefined

const lifecycle = new DshLifecycle({ launch: launchDsh, onChange: handleLifecycleChange })

function buildUpdateFeeds(): FeedTarget[] {
  return [
    genericFeed(UPDATE_FEED_BASE, UPDATE_CHANNEL, UPDATE_CHANNEL_FILE),
  ]
}

const updateFeed = createUpdateFeed({
  feeds: buildUpdateFeeds(),
  setFeedURL: (options) => autoUpdater.setFeedURL(options),
  checkForUpdates: () => autoUpdater.checkForUpdates(),
  downloadUpdate: () => autoUpdater.downloadUpdate(),
  timeoutMs: UPDATE_FEED_TIMEOUT_MS,
  log: (message, data) => logger.log(message, data),
  error: (message, error) => logger.error(message, error),
})

const updater = createUpdaterController({
  enabled: UPDATER_ACTIVE,
  currentVersion: () => app.getVersion(),
  checkForUpdates: () => updateFeed.check(),
  downloadUpdate: () => updateFeed.download(),
  clearPendingUpdate,
  // Windows：不静默（不传 /S）——静默安装全程无窗口，旧版卸载删上万个
  // node_modules 小文件 + 新版解包要几分钟，期间点图标没反应，且
  // isForceRunAfter 静默重启历来不稳（electron-builder #1746）。非静默时
  // NSIS 显示安装进度页，完成页默认勾「运行」直接拉起新版。
  quitAndInstall: () => {
    logger.log("update install requested")
    return lifecycle.stop()
      .catch((error) => logger.error("DSH shutdown before update failed", error))
      .then(() => autoUpdater.quitAndInstall(false, true))
  },
  // The hand-off stopped DSH; if the app is still here the install did not
  // happen, so bring DSH back (its "loading" phase re-points every window).
  onInstallAborted: () => {
    if (lifecycle.state.phase === "stopped" || lifecycle.state.phase === "failed") {
      logger.log("restarting DSH after aborted update install")
      lifecycle.start()
    }
  },
  log: (message, data) => logger.log(message, data),
  error: (message, error) => logger.error(message, error),
})

const updateScheduler = createUpdateScheduler({
  check: () => updater.check(),
  intervalMs: UPDATE_CHECK_INTERVAL_MS,
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
})

// The single push channel the renderer's update UI lives on: every controller
// transition and every download-progress tick is mirrored to all windows.
type UpdaterSnapshot = {
  state: ReturnType<typeof updater.getState>
  progress: number | null
  currentVersion: string
}

function updaterSnapshot(): UpdaterSnapshot {
  return { state: updater.getState(), progress: currentProgress, currentVersion: app.getVersion() }
}

function publishUpdaterState() {
  for (const win of liveWindows()) win.webContents.send("shengxue:updater:state", updaterSnapshot())
}

updater.subscribe(publishUpdaterState)

// 启动耗时打点：冷启动（开机首次 / 刚更新完）引擎要读上万个 JS 文件，
// 日志里各阶段带毫秒数，才分得清慢在 Electron、引擎还是页面
const APP_STARTED_AT = Date.now()
let sidecarSpawnedAt = 0
logger.log("app starting", { version: app.getVersion(), packaged: app.isPackaged })
setupApp()

function setupApp() {
  ensureLoopbackNoProxy()
  // GPU-buggy drivers can take every renderer down with them — the escape
  // hatch for a machine that keeps black-screening.
  if (process.env.SHENGXUE_DISABLE_GPU) app.disableHardwareAcceleration()
  // GPU and utility child deaths surface here — details.type names which one
  // ("GPU" included). Black-screen reports start from this log line.
  app.on("child-process-gone", (_event, details) => {
    logger.error("child process gone", { type: details.type, reason: details.reason, exitCode: details.exitCode })
  })
  app.commandLine.appendSwitch("proxy-bypass-list", "<-loopback>")
  for (const [name, value] of ciSmokeCdpSwitches(process.env)) app.commandLine.appendSwitch(name, value)

  ipcMain.handle("shengxue:updater:get-state", (event) => {
    readyProductStateFor(event)
    return updaterSnapshot()
  })
  ipcMain.handle("shengxue:updater:check", (event) => {
    readyProductStateFor(event)
    return updater.check()
  })
  ipcMain.handle("shengxue:updater:install", (event) => {
    readyProductStateFor(event)
    return updater.install()
  })
  ipcMain.on("shengxue:updater:open-download-page", (event) => {
    try {
      readyProductStateFor(event)
    } catch (error) {
      logger.warn("rejected updater download page request", error)
      return
    }
    void shell.openExternal(SHENGXUE_WEBSITE_URL)
  })
  ipcMain.on("shengxue:product-ready", (event) => {
    if (event.senderFrame !== event.sender.mainFrame) return
    lifecycle.productReady(event.senderFrame?.url ?? "")
    // The product UI is up: run the first silent check and start the cadence.
    // start() is idempotent, so re-readies after a DSH restart are harmless.
    if (UPDATER_ACTIVE) updateScheduler.start()
  })
  ipcMain.on("shengxue:titlebar-color-scheme", (event, colorScheme) => {
    if (event.senderFrame !== event.sender.mainFrame) return
    if (colorScheme !== "dark" && colorScheme !== "light") return
    // One user setting, so every window's native surfaces follow the window
    // that reported it, not just that window's own.
    for (const win of liveWindows()) applyWindowColorScheme(win, process.platform, colorScheme)
    if (colorScheme === publishedColorScheme) return
    publishedColorScheme = colorScheme
    writeStartupColorScheme(STARTUP_THEME_FILE, colorScheme)
  })
  ipcMain.on("shengxue:titlebar-modal-dim", (event, dimmed) => {
    if (event.senderFrame !== event.sender.mainFrame || typeof dimmed !== "boolean") return
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win === null || win.isDestroyed()) return
    // The overlay's caption buttons paint above any web backdrop, so a modal
    // asks for the dimmed caption colours until it closes.
    setTitlebarModalDimmed(win, dimmed)
    applyWindowColorScheme(win, process.platform, windowColorScheme())
  })
  ipcMain.handle("shengxue:douyin:fetch", (event, rawUrl) => {
    readyProductStateFor(event)
    assertExpertPlugin("copywriting")
    if (typeof rawUrl !== "string" || rawUrl.length > 2000) {
      throw new Error("invalid douyin link")
    }
    return fetchDouyinPage(rawUrl)
  })
  ipcMain.handle("shengxue:douyin:radar-open", (event) => {
    readyProductStateFor(event)
    assertExpertPlugin("radar")
    return douyinRadar().openDouyin()
  })


  app.on("second-instance", () => focusMainWindow(true))
  app.on("open-url", (event: Event) => {
    event.preventDefault()
    focusMainWindow(true)
  })
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit()
  })
  app.on("activate", () => {
    // 已有聚焦窗口就不抢焦点；全关时才按 mac 惯例重开主窗
    if (!BrowserWindow.getFocusedWindow()) focusMainWindow(true)
  })
  app.on("before-quit", (event) => {
    updateScheduler.stop()
    if (lifecycle.state.phase === "stopped") return
    event.preventDefault()
    // 立即释放单实例锁：停下 sidecar 最坏要数秒，期间用户重开不应撞上
    // “已经在运行”。旧 sidecar 本就在退出，不会再发起新的会话写入。
    app.releaseSingleInstanceLock()
    void lifecycle.stop()
      .catch((error) => logger.error("DSH shutdown failed", error))
      .finally(() => app.quit())
  })
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => app.quit())

  void app
    .whenReady()
    .then(async () => {
      menuLocale = detectSystemMenuLocale(app.getSystemLocale())

      // The lock is claimed after ready and before anything with an effect: a
      // process that requests it before ready and loses never becomes ready, so
      // it could only ever exit in silence.
      if (!CI_SMOKE_ENABLED && !app.requestSingleInstanceLock()) {
        const copy = SECOND_INSTANCE_NOTICE[menuLocale]
        logger.info("second instance: Shengxue Assistant is already running, notice shown")
        dialog.showMessageBoxSync({
          type: "info",
          message: copy.message,
          detail: copy.detail,
          buttons: [copy.button],
          defaultId: 0,
          cancelId: 0,
        })
        app.exit(0)
        return
      }

      // The move quits and relaunches from /Applications, so it precedes every
      // side effect. prod only: dev-channel builds legitimately run out of dist/.
      if (
        process.platform === "darwin" &&
        !CI_SMOKE_ENABLED &&
        app.isPackaged &&
        appChannel === "prod" &&
        !app.isInApplicationsFolder()
      ) {
        const copy = MOVE_TO_APPLICATIONS_NOTICE[menuLocale]
        const { response } = await dialog.showMessageBox({
          type: "question",
          message: copy.message,
          detail: copy.detail,
          buttons: [copy.move, copy.stay],
          defaultId: 0,
          cancelId: 1,
        })
        if (response === 0) {
          try {
            // A successful move means this process is already on the way out;
            // the relaunched copy in /Applications takes over from here.
            if (app.moveToApplicationsFolder()) return
            logger.log("move to /Applications declined or unavailable; continuing in place")
          } catch (error) {
            logger.error("move to /Applications failed; continuing in place", error)
          }
        }
      }

      app.setAsDefaultProtocolClient("shengxue")
      setDockIcon()
      setupAutoUpdater()

      // The window is what makes every DSH failure reportable, so it opens
      // before anything that can fail. The menu goes up with it: it is where the
      // issue link lives, and it used to be built only after a successful start.
      openMainWindow()
      wireMenu()
      // Before lifecycle.start(): every DSH child spawns below this line and
      // must already see the user's PATH.
      if (process.platform === "darwin" && !(await userShellPath)) {
        logger.log("could not resolve the user's shell PATH; keeping the inherited PATH")
      }
      lifecycle.start()
    })
    .catch((error) => {
      // Nothing here waits on DSH any more; what is left is Electron's own setup,
      // and a failure in it leaves no window to report through.
      logger.error("app initialization failed", error)
      app.exit(1)
    })
}

function readyProductStateFor(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
  const state = lifecycle.state
  const frame = event.senderFrame
  if (state.phase !== "ready") throw new Error("DSH plugin requests require a ready product")
  assertDshPluginRequest({
    dshUrl: state.url,
    isMainFrame: frame === event.sender.mainFrame,
    senderUrl: frame?.url ?? "",
  })
}

// 仅产品宿主窗口接收桌面主题、导航与更新广播。
const productWindows = new Set<BrowserWindow>()
function liveWindows() {
  return [...productWindows].filter((win) => !win.isDestroyed())
}

function dshUrl() {
  return lifecycle.url
}

function showStartupPage() {
  for (const win of liveWindows()) navigateWindow(win, startupUrl(windowColorScheme()))
}

async function showDshFailure(state: Extract<DshLifecycleState, { phase: "failed" }>) {
  const copy = menuLocale === "zh"
    ? {
        title: state.reason === "startup" ? "升学助手无法启动" : "升学助手已停止",
        message: state.reason === "startup" ? "智能体运行时未能启动。" : "智能体运行时意外退出。",
        pluginCause: {
          missing: (bundle: string) =>
            `插件「${bundle}」没有安装完整，运行时因此起不来。移除它就能重新打开升学助手，之后可以在设置里重新安装。`,
          incompatible: (bundle: string) =>
            `插件「${bundle}」与当前版本的升学助手不兼容，运行时因此起不来。移除它就能重新打开升学助手；等插件发布适配新版本的更新后，再到设置里装回来。`,
        },
        removePlugin: "移除该插件并重试",
        removeFailed: (bundle: string) => `没能移除插件「${bundle}」，请查看日志。`,
        retry: "重试",
        showLog: "显示日志",
        report: "反馈问题",
        quit: "退出",
        log: "完整日志",
      }
    : {
        title: state.reason === "startup" ? "Shengxue Assistant Could Not Start" : "Shengxue Assistant Stopped",
        message: state.reason === "startup" ? "The agent runtime did not start." : "The agent runtime stopped unexpectedly.",
        pluginCause: {
          missing: (bundle: string) =>
            `The plugin "${bundle}" is not fully installed, which stops the runtime from starting.`
            + " Removing it lets Shengxue Assistant open again; you can reinstall it from Settings afterwards.",
          incompatible: (bundle: string) =>
            `The plugin "${bundle}" is not compatible with this version of Shengxue Assistant, which stops the runtime from starting.`
            + " Removing it lets Shengxue Assistant open again; you can install it again from Settings once the plugin ships an update.",
        },
        removePlugin: "Remove Plugin and Retry",
        removeFailed: (bundle: string) => `Could not remove the plugin "${bundle}". See the log for details.`,
        retry: "Try Again",
        showLog: "Show Log",
        report: "Report a Problem",
        quit: "Quit",
        log: "Full log",
      }
  const logPath = logger.transports.file.getFile().path
  const error = state.error instanceof Error ? state.error.message : String(state.error ?? "")
  // The runtime's own stderr is a Node stack over DSH's internals; it belongs in
  // the log, not in front of someone who just wants their app back. Only the one
  // fact they can act on is lifted out of it.
  const failure = dshHome === undefined ? undefined : failingProfileBundle(`${error}\n${dshOutputTail}`)
  let note = ""

  for (;;) {
    const buttons = [
      ...(failure === undefined ? [] : [copy.removePlugin]),
      copy.retry,
      copy.showLog,
      copy.report,
      copy.quit,
    ]
    const options = {
      type: "error" as const,
      title: copy.title,
      message: copy.message,
      // The runtime output only earns its space when nothing else explains the
      // failure: once the bundle is named, the tail is the same stack the
      // sentence already summarizes.
      detail: [
        note,
        ...(failure === undefined
          ? [error, dshOutputTail.slice(-DSH_OUTPUT_EXCERPT_CHARS).trim()]
          : [copy.pluginCause[failure.cause](failure.bundle)]),
        `${copy.log}: ${logPath}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
    }
    const owner = BrowserWindow.getFocusedWindow() ?? liveWindows()[0]
    const result = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options)
    const chosen = buttons[result.response]

    if (chosen === copy.removePlugin && failure !== undefined && dshHome !== undefined) {
      const bundle = failure.bundle
      let removed: boolean
      try {
        removed = removeProfileBundle({ profileDir: join(dshHome, "profiles", "web"), bundle })
      } catch (removeFailure) {
        logger.error("failed to remove failing profile bundle", removeFailure)
        note = copy.removeFailed(bundle)
        continue
      }
      // Nothing removed means the row was never in this manifest — the bundle
      // comes from somewhere we do not own, so restarting would hit the same
      // failure. Say so rather than reporting a repair that did not happen.
      if (!removed) {
        logger.error("failing profile bundle was not declared in the profile", { bundle, cause: failure.cause })
        note = copy.removeFailed(bundle)
        continue
      }
      logger.log("removed failing profile bundle", { bundle, cause: failure.cause })
      focusMainWindow(true)
      lifecycle.start()
      return
    }
    if (chosen === copy.retry) {
      focusMainWindow(true)
      lifecycle.start()
      return
    }
    if (chosen === copy.showLog) {
      shell.showItemInFolder(logPath)
      continue
    }
    if (chosen === copy.report) {
      await shell.openExternal(SHENGXUE_ISSUE_URL).catch((failure) => logger.error("failed to open issue form", failure))
      continue
    }
    app.quit()
    return
  }
}

// Each sidecar run issues a `dsh-auth-<token>` cookie keyed by its random
// token, and loopback cookies ignore ports — so every past run's cookie
// stays in the jar forever. Enough accumulated runs overflow the request
// header and the web server answers 431, leaving a permanently blank page.
// The fresh run re-establishes its own cookie from the `?token=` URL, so
// dropping every `dsh-auth-*` cookie before navigating is always safe.
async function clearStaleDshAuthCookies() {
  const jar = session.defaultSession.cookies
  for (const cookie of await jar.get({})) {
    if (!cookie.name.startsWith("dsh-auth-")) continue
    const host = (cookie.domain || "").replace(/^\./, "")
    if (host !== "127.0.0.1" && host !== "localhost") continue
    const url = `http${cookie.secure ? "s" : ""}://${host}${cookie.path}`
    await jar.remove(url, cookie.name).catch((error) => logger.warn("failed to clear stale DSH auth cookie", { name: cookie.name, error }))
  }
}

function startupTiming() {
  const now = Date.now()
  return { sinceSpawnMs: now - sidecarSpawnedAt, sinceAppStartMs: now - APP_STARTED_AT }
}

function handleLifecycleChange(state: DshLifecycleState) {
  if (state.phase === "starting") {
    dshOutputTail = ""
    resetExpertState() // 新一轮启动前的旧身份旗标与监控全部失效
    return
  }
  if (state.phase === "loading") {
    logger.log("DSH web server up", startupTiming())
    clearStaleDshAuthCookies()
    for (const win of liveWindows()) navigateWindow(win, state.url)
    return
  }
  if (state.phase === "ready") {
    logger.log("product UI ready", startupTiming())
    dshOutputTail = ""
    if (CI_SMOKE_ENABLED) {
      mkdirSync(dirname(CI_SMOKE_READY_FILE), { recursive: true })
      writeFileSync(CI_SMOKE_READY_FILE, JSON.stringify({ readyAt: new Date().toISOString() }), "utf8")
    }
    return
  }
  if (state.phase === "failed") {
    resetExpertState()
    logger.error("DSH lifecycle failed", state.error)
    if (CI_SMOKE_ENABLED) app.exit(1)
    else {
      showStartupPage()
      void showDshFailure(state)
    }
  }
}

function hostAbsolutePath(value: unknown, label: string) {
  if (typeof value !== "string" || value.length === 0 || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path`)
  }
  return value
}

async function printHtmlToPdf(payload: Record<string, unknown>) {
  const htmlPath = hostAbsolutePath(payload.htmlPath, "htmlPath")
  const pdfPath = hostAbsolutePath(payload.pdfPath, "pdfPath")
  if (!/\.html?$/i.test(htmlPath)) throw new Error("htmlPath must be an HTML file")
  if (!/\.pdf$/i.test(pdfPath)) throw new Error("pdfPath must be a PDF file")
  if (dirname(htmlPath) !== dirname(pdfPath)) throw new Error("pdfPath must stay beside the HTML file")
  const waitMs = typeof payload.waitMs === "number" && Number.isFinite(payload.waitMs)
    ? Math.max(0, Math.min(5000, Math.round(payload.waitMs)))
    : 250
  const win = new BrowserWindow({
    show: false,
    width: 1123,
    height: 794,
    webPreferences: {
      contextIsolation: true,
      javascript: true,
      nodeIntegration: false,
      partition: "shengxue-pdf-print",
      sandbox: true,
      webSecurity: true,
    },
  })
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      const url = details.url
      callback({ cancel: !(url.startsWith("file:") || url.startsWith("data:") || url.startsWith("blob:")) })
    })
    await win.loadFile(htmlPath)
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    const pdf = await win.webContents.printToPDF({
      displayHeaderFooter: false,
      generateDocumentOutline: true,
      generateTaggedPDF: true,
      margins: { top: 0, right: 0, bottom: 0, left: 0 },
      pageSize: "A4",
      preferCSSPageSize: true,
      printBackground: true,
    })
    if (pdf.length === 0) throw new Error("Chromium returned an empty PDF")
    writeFileSync(pdfPath, pdf)
    return { path: pdfPath, size: pdf.length, mime: "application/pdf" }
  } finally {
    win.destroy()
  }
}

async function handleShengxueHostRequest(request: { action: string; payload: Record<string, unknown> }) {
  if (request.action === "open-path") {
    const target = hostAbsolutePath(request.payload.path, "path")
    const failure = await shell.openPath(target)
    if (failure) throw new Error(failure)
    return { opened: true }
  }
  if (request.action === "print-pdf") return printHtmlToPdf(request.payload)
  if (request.action === "douyin-radar") {
    const { keyword, maxVideos, maxComments, excludeIds, accountKey } = request.payload
    if (typeof keyword !== "string" || !keyword.trim() || keyword.length > 40) throw new Error("关键词需为 1–40 个字")
    const excluded = Array.isArray(excludeIds)
      ? excludeIds.filter((id): id is string => typeof id === "string" && /^\d{8,}$/.test(id)).slice(0, 500)
      : undefined
    return douyinRadar(accountKey).run({ keyword, maxVideos: Number(maxVideos) || undefined, maxComments: Number(maxComments) || undefined, excludeIds: excluded })
  }
  if (request.action === "douyin-radar-open") return douyinRadar(request.payload.accountKey).openDouyin()
  if (request.action === "douyin-radar-stop") return douyinRadar(request.payload.accountKey).stop()
  throw new Error(`unsupported host action: ${request.action}`)
}

function launchDsh() {
  // The migration is the argument rather than a preceding statement, so it
  // cannot be reordered: prepareDshProductHome creates and populates whatever
  // home it is handed, and a migration running after it would read that overlay
  // as a home a newer build had written and leave the real data in userData.
  // Packaged builds talk to the production gateway; dev keeps the local
  // 127.0.0.1:8093 default inside the shengxue plugin. An explicit
  // SHENGXUE_API_BASE in the launching environment still wins. Shared by the
  // sidecar environment and the materialised llm route in cordis.patch.yml.
  shengxueApiBase = process.env.SHENGXUE_API_BASE || (app.isPackaged ? "https://www.985hub.cn" : "http://127.0.0.1:8093")
  const product = prepareDshProductHome({
    shengxueApiBase,
    // CI_SMOKE_HOME, not just homedir(): buildSmokeEnv can only set HOME, and
    // homedir() reads USERPROFILE on Windows, where a smoke run would then
    // migrate the real user profile.
    productHome: migrateDshHome({
      home: resolveDshHome({ channel: appChannel, homeRoot: CI_SMOKE_HOME ?? homedir() }),
      legacyHome: join(app.getPath("userData"), "dsh"),
      onEvent: (message, detail) => logger.log(message, detail),
    }),
    resources: productResources.dsh,
    hostModules: resolveHostModules(productPaths),
  })
  dshHome = product.home
  const require = createRequire(import.meta.url)
  const dshPackage = resolveDshPackagePath({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    resolveDevelopmentPackage: () => require.resolve("@deepseek-ai/dsh/package.json"),
  })
  const pnpmPackage = resolvePnpmPackagePath({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    resolveDevelopmentPackage: () => require.resolve("pnpm"),
  })
  const dshBin = join(dirname(dshPackage), "lib", "bin.js")
  const dshEnvironment: NodeJS.ProcessEnv = buildDshEnvironment(productResources)
  dshEnvironment.SHENGXUE_API_BASE ??= shengxueApiBase
  const environment = prepareDshToolsEnvironment({
    env: dshEnvironment,
    executable: process.execPath,
    home: product.home,
    pnpmBin: join(dirname(pnpmPackage), "bin", "pnpm.mjs"),
    productToolsDir: join(dirname(productResources.dsh), "tools"),
  })
  // V8 编译缓存：引擎第二次起就复用编译结果，不再逐个重新编译上万个模块。
  // 目录按 Node 版本分子目录，应用更新换了 Electron 会自动作废旧缓存。
  environment.NODE_COMPILE_CACHE = join(app.getPath("userData"), "node-compile-cache")

  sidecarSpawnedAt = Date.now()
  logger.log("spawning DSH sidecar", { sinceAppStartMs: sidecarSpawnedAt - APP_STARTED_AT })
  const generation = ++sidecarGeneration
  const run = launchDshSidecar({
    executable: process.execPath,
    dshBin,
    sidecarPreload: pathToFileURL(product.sidecarPreload).href,
    env: environment,
    spawn: (executable, args, options) => spawn(executable, args, options),
    onStdout: (chunk) => logger.log("DSH stdout", { chunk: chunk.trimEnd() }),
    onStderr: (chunk) => {
      dshOutputTail = (dshOutputTail + chunk).slice(-DSH_OUTPUT_TAIL_CHARS)
      logger.error("DSH stderr", chunk.trimEnd())
    },
    onError: (error) => logger.error("DSH sidecar process error", error),
    onHostRequest: handleShengxueHostRequest,
    // 只认本代子进程上报的插件快照；旧 sidecar 迟到消息或渲染层伪造都进不来
    onExpertPluginState: (state) => {
      if (generation !== sidecarGeneration) return
      const validated = expertPluginStateOf(state)
      // 畸形快照同样清旗标 fail closed——不能靠「维持现状」让旧授权残留
      nativeExpertState = validated === null || validated === undefined ? undefined : validated
      applyExpertState()
    },
    // 登录角色 → Dock / 窗口图标；同样只认本代子进程，畸形值按专家版处理
    onRole: (role) => {
      if (generation !== sidecarGeneration) return
      setRoleIcon(roleOf(role) ?? "expert")
    },
  })
  // 本代子进程退出后其上报的旗标与学员图标一并作废（学员会话只活在 sidecar 内存里）
  void run.exited.then(() => {
    if (generation !== sidecarGeneration) return
    resetExpertState()
    setRoleIcon("expert")
  })
  return run
}

function openMainWindow() {
  const win = createMainWindow({
    preload: productPreload,
    dshUrl,
    subframeHosts: () => {
      const hosts = ["open.weixin.qq.com"]
      try {
        if (shengxueApiBase) hosts.push(new URL(shengxueApiBase).host)
      } catch { /* configured base is always a URL */ }
      return hosts
    },
    colorScheme: windowColorScheme(),
  })
  productWindows.add(win)
  win.once("closed", () => productWindows.delete(win))
  if (currentProgress !== null) win.setProgressBar(currentProgress)
  return win
}

function focusMainWindow(openIfMissing = false) {
  const [existing] = liveWindows()
  const win = existing ?? (openIfMissing ? openMainWindow() : undefined)
  if (win?.isMinimized()) win.restore()
  win?.show()
  win?.focus()
}

function wireMenu() {
  createDshMenu({
    checkForUpdates: () => void updater.check(),
    newWindow: openMainWindow,
    relaunch: () => {
      void lifecycle.stop().finally(() => {
        app.relaunch()
        app.exit(0)
      })
    },
  }, menuLocale)
}

function applyProgressBar(value: number) {
  for (const win of BrowserWindow.getAllWindows()) win.setProgressBar(value)
}

function clearProgressBar() {
  currentProgress = null
  applyProgressBar(-1)
  publishUpdaterState()
}

// No feed is configured here: every check runs through updateFeed, which probes
// the feeds in order and points electron-updater at the one it picked. Setting
// the first feed at startup only duplicated that choice — with a worse fallback
// — and the packaged app-update.yml already covers anything that reads a feed
// before the first check.
function setupAutoUpdater() {
  if (!UPDATER_ACTIVE) return
  autoUpdater.logger = logger
  autoUpdater.channel = UPDATE_CHANNEL
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = process.platform !== "darwin"

  autoUpdater.on("download-progress", (info) => {
    currentProgress = info.percent / 100
    applyProgressBar(currentProgress)
    publishUpdaterState()
  })
  autoUpdater.on("update-downloaded", clearProgressBar)
  autoUpdater.on("update-not-available", clearProgressBar)
  autoUpdater.on("update-cancelled", () => {
    updater.cancelled()
    clearProgressBar()
  })
  autoUpdater.on("error", (error) => {
    logger.error("updater error", error)
    clearProgressBar()
    updater.installFailed(error)
  })
}

async function clearPendingUpdate() {
  await rm(pendingUpdateCacheDir(), { recursive: true, force: true })
}

function ensureLoopbackNoProxy() {
  const loopback = ["127.0.0.1", "localhost", "::1"]
  for (const key of ["NO_PROXY", "no_proxy"] as const) {
    const values = (process.env[key] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
    for (const host of loopback) if (!values.some((value) => value.toLowerCase() === host)) values.push(host)
    process.env[key] = values.join(",")
  }
}
