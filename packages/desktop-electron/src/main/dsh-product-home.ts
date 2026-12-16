import {
  PROFILES_DIR,
  PROFILE_TEMPLATES,
  initProfile,
  readProfileManifest,
  writeProfileBundles,
} from "@deepseek-ai/dsh-app-boot"
import yaml, { JSON_SCHEMA, Type } from "js-yaml"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join } from "node:path"

const PRODUCT_BUNDLE = "@shengxue/dsh-bundle"
const RETIRED_ROUTES = ["opencode", "opencode-responses"]

// 产品版精简掉的 profile bundle：插件商店 / Git worktree / 第三方 Agent
// （Codex、Claude Code）等面向开发者的组合，老师与学生用不到。留在 manifest
// 里会让 bundle 在每次启动时仍被解析，selectProductBundle 一并清掉。
const RETIRED_PROFILE_BUNDLES = new Set([
  "@deepseek-ai/dsh-experimental-inspector-profile",
  "@deepseek-ai/dsh-experimental-voice-input-bundle",
  "@deepseek-ai/dsh-experimental-tool-worktree",
  "@deepseek-ai/dsh-experimental-plugin-market-bundle",
  "@deepseek-ai/dsh-subagent-codex",
  "@deepseek-ai/dsh-subagent-claude-code",
  "@deepseek-ai/dsh-experimental-terminal-bundle",
  "@deepseek-ai/dsh-experimental-auto-review",
  "@deepseek-ai/dsh-experimental-ralph-bundle",
])

// The registry trusts the saved `selectedDefault` verbatim at session-create
// time: when the product retires a preset (`preset-*` disabled in the bundle
// patch), a default the user picked while it existed keeps pointing at an id
// the roster no longer holds — and every new session then fails with
// `agent-preset/not-found`, which survives reinstalls because the profile patch
// lives under the home, not the install directory.
const AGENT_PRESET_ENTRY = "agent-preset-registry"
const SELECTED_DEFAULT_KEY = "selectedDefault"

// Patch files may carry `!!js` expressions (e.g. `disabled: !!js …`). Loading
// with a tolerant schema keeps them as source text instead of throwing, so a
// repair pass can walk user-saved rows the same way the loader does.
const jsExpression = new Type("tag:yaml.org,2002:js", {
  kind: "scalar",
  construct: (data: string) => data,
  resolve: () => true,
})
const ENTRY_LIST_SCHEMA = JSON_SCHEMA.extend([jsExpression])

type PatchRow = { id?: string; name?: string; disabled?: unknown; config?: Record<string, unknown>; insert?: PatchRow[] }

const RETIRED_VOICE_IDS = new Set(["speech-to-text", "speech-to-text-sensevoice", "api-speech-to-text", "ui-voice-input"])
const RETIRED_VOICE_MODULE = /^@deepseek-ai\/dsh-experimental-(voice-input-bundle|client-ui-voice-input|api-speech-to-text|speech-to-text(?:-sensevoice)?)(?:\/|$)/

// Preserve loader expressions as inert tagged data when rewriting just a
// legacy profile that explicitly mounted voice, never execute those expressions.
class StoredPatchExpression {
  constructor(readonly value: string) {}
}
const VOICE_PATCH_SCHEMA = JSON_SCHEMA.extend([
  new Type("tag:yaml.org,2002:js", {
    kind: "scalar",
    construct: (value: string) => new StoredPatchExpression(value),
    instanceOf: StoredPatchExpression,
    represent: (value: object) => (value as StoredPatchExpression).value,
  }),
])

function retireVoiceOverrides(path: string) {
  if (!existsSync(path)) return
  const source = readFileSync(path, "utf8")
  let rows: unknown
  try {
    rows = yaml.load(source, { schema: VOICE_PATCH_SCHEMA })
  } catch {
    return // Unknown custom config is left untouched.
  }
  if (!Array.isArray(rows)) return
  let changed = false
  const prune = (entries: PatchRow[]): PatchRow[] => entries.flatMap((row) => {
    if (row && (RETIRED_VOICE_IDS.has(row.id ?? "") || RETIRED_VOICE_MODULE.test(row.name ?? ""))) {
      changed = true
      return []
    }
    if (row && Array.isArray(row.insert)) {
      const insert = prune(row.insert)
      if (insert.length !== row.insert.length || insert.some((r, i) => r !== row.insert![i])) {
        if (!insert.length && Object.keys(row).length === 1) return []
        return [{ ...row, insert }]
      }
    }
    return [row]
  })
  const kept = prune(rows)
  if (!changed) return
  const staging = `${path}.shengxue-voice-tmp`
  writeFileSync(staging, yaml.dump(kept, { schema: VOICE_PATCH_SCHEMA, lineWidth: -1 }), { mode: statSync(path).mode & 0o777 })
  renameSync(staging, path)
}

function patchRows(rows: PatchRow[]): PatchRow[] {
  return rows.flatMap((row) => [row, ...patchRows(row.insert ?? [])])
}

// Preset ids the product pulls out of the roster: `preset-<id>` rows disabled
// unconditionally in the product bundle patch. Conditional `disabled: !!js`
// rows do not count — the preset still registers on the platforms it targets.
function retiredAgentPresets(productPatch: string): Set<string> {
  let rows: PatchRow[] = []
  try {
    const parsed = yaml.load(readFileSync(productPatch, "utf8"), { schema: ENTRY_LIST_SCHEMA })
    if (Array.isArray(parsed)) rows = parsed as PatchRow[]
  } catch {
    return new Set()
  }
  const retired = new Set<string>()
  for (const row of patchRows(rows)) {
    if (row.disabled === true && typeof row.id === "string" && row.id.startsWith("preset-")) {
      retired.add(row.id.slice("preset-".length))
    }
  }
  return retired
}

// Rewrite a stale saved default in the user layer of the web profile. The edit
// is line-level rather than a YAML round-trip so `!!js` rows survive byte for
// byte: `selectedDefault` is unique to the registry's config, so dropping the
// line drops the reference — the registry then falls back to the composition
// default (standard). Rewriting it to another id would just move the failure.
function repairAgentPresetDefault(path: string, retired: Set<string>) {
  if (!existsSync(path) || retired.size === 0) return
  const source = readFileSync(path, "utf8")
  const ids = [...retired].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  const pattern = new RegExp(`^[ \\t]*${SELECTED_DEFAULT_KEY}:[ \\t]*["']?(?:${ids})["']?[ \\t]*\\r?\\n`, "gm")
  const next = source.replace(pattern, "")
  if (next !== source) writeFileSync(path, next)
}

// The legacy settings file is imported into the profile once — drop the stale
// default there too, or it becomes a recurrence source for any future profile.
function dropRetiredPresetDefault(home: string, retired: Set<string>) {
  const path = join(home, "settings.yaml")
  if (!existsSync(path) || retired.size === 0) return
  let sections: Record<string, Record<string, unknown> | undefined> | undefined
  try {
    sections = yaml.load(readFileSync(path, "utf8")) as typeof sections
  } catch {
    return
  }
  let changed = false
  const selected = sections?.[AGENT_PRESET_ENTRY]?.[SELECTED_DEFAULT_KEY]
  if (typeof selected === "string" && retired.has(selected)) {
    delete sections![AGENT_PRESET_ENTRY]![SELECTED_DEFAULT_KEY]
    changed = true
  }
  // Older builds kept the choice under the `agent-presets` namespace.
  const legacy = sections?.["agent-presets"]?.["default"]
  if (typeof legacy === "string" && retired.has(legacy)) {
    delete sections!["agent-presets"]!["default"]
    changed = true
  }
  if (!changed) return
  const staging = `${path}.shengxue-tmp`
  writeFileSync(staging, yaml.dump(sections), { mode: statSync(path).mode & 0o777 })
  renameSync(staging, path)
}

// An inherited key would reach the sidecar beside the one the Models page writes, and
// credentials-local ranks the environment above its own store, so the store's value would be
// silently shadowed by whatever the launching shell happened to export.
const DROPPED_MODEL_ENVIRONMENT = [
  "OPENCODE_API_KEY",
  "OPENCODE_GO_API_KEY",
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_BASE_URL",
] as const

type PrepareDshProductHomeOptions = {
  productHome: string
  resources: string
  hostModules: string
  // Resolved gateway origin for the shengxue llm route (e.g. http://127.0.0.1:8093
  // in dev, https://www.985hub.cn packaged). The `llm-pi-ai` provider schema
  // requires baseURL to be a plain string — the `!!js` env expression in
  // cordis.patch.yml stays a marker object in the stored config, which fails
  // provider-form validation on save. Materialise it to a literal at copy time.
  shengxueApiBase?: string
}

type ResolveProductResourcesOptions = {
  appPath: string
  isPackaged: boolean
  resourcesPath: string
}

type ResolveDshPackagePathOptions = {
  isPackaged: boolean
  resourcesPath: string
  resolveDevelopmentPackage: () => string
}

type ResolvePnpmPackagePathOptions = ResolveDshPackagePathOptions

export function resolveProductResources(options: ResolveProductResourcesOptions) {
  return {
    dsh: options.isPackaged
      ? join(options.resourcesPath, "dsh")
      : join(options.appPath, "resources", "dsh"),
    skills: options.isPackaged
      ? join(options.resourcesPath, "skills")
      : join(options.appPath, "..", "..", "skills"),
  }
}

export function resolveDshPackagePath(options: ResolveDshPackagePathOptions) {
  if (!options.isPackaged) return options.resolveDevelopmentPackage()
  return join(
    options.resourcesPath,
    "app",
    "node_modules",
    "@deepseek-ai",
    "dsh",
    "package.json",
  )
}

export function resolvePnpmPackagePath(options: ResolvePnpmPackagePathOptions) {
  if (!options.isPackaged) return options.resolveDevelopmentPackage()
  return join(options.resourcesPath, "app", "node_modules", "pnpm", "package.json")
}

// The app's own module tree, not the tree the installed `dsh` package sits in:
// under pnpm those differ, because a dependency resolves into its own store
// directory that holds only what that package declared. What a product plugin
// needs to reach is what *this* package declared.
export function resolveHostModules(options: ResolveProductResourcesOptions) {
  return options.isPackaged
    ? join(options.resourcesPath, "app", "node_modules")
    : join(options.appPath, "node_modules")
}

// Product plugins live under the home, not under the host's own tree, so Node
// resolves their imports from `<home>/node_modules` upward and never reaches the
// harness packages the app ships. Linking the host's `@deepseek-ai` scope in is
// what lets a product plugin build on a DSH implementation package instead of
// restating its wire format — and it points at the very packages the running app
// loaded, so the plugin cannot bind a second copy at a different version.
function linkHostScope(productHome: string, hostModules: string) {
  const target = join(hostModules, "@deepseek-ai")
  // Loud, not silent. Without this link every bundled plugin fails to resolve
  // its harness imports, and the product patch points `web.searchProvider` at
  // one of them — so a missing scope is not a degraded feature but every
  // `web_search` answering `configured web provider "shengxue" is not
  // registered`. Returning quietly would ship that as a mystery; throwing puts
  // the real cause on the startup-failure page the lifecycle already renders.
  if (!existsSync(target)) {
    throw new Error(`DSH host module scope is missing at ${target}`)
  }
  const link = join(productHome, "node_modules", "@deepseek-ai")
  // `lstatSync`, not `existsSync`: the link this replaces is usually dangling —
  // "run once from Downloads, then drag to /Applications" moves the host tree
  // out from under it — and `existsSync` follows symlinks, so it reports a
  // dangling link as absent and the `symlinkSync` below then fails `EEXIST`
  // on every launch thereafter.
  const existing = lstatSync(link, { throwIfNoEntry: false })
  // An upgrade moves the host tree, so a link surviving from an older install
  // would resolve to packages that are no longer there.
  if (existing?.isSymbolicLink() === true && readlinkSync(link) === target) return
  if (existing?.isSymbolicLink()) {
    // Remove the link itself, including a Windows junction with a missing target.
    unlinkSync(link)
  } else if (existing !== undefined) {
    rmSync(link, { force: true, recursive: true })
  }
  symlinkSync(target, link, "junction")
}

// `dsh web` loads the `web` profile. Shengxue's composition is its last bundle:
// above every other bundle, so its rows outrank what they set, and beneath the
// user's own profile patch, so settings the user saves override it.
// Re-applied on every launch because installing a bundle appends it after this
// one and a profile recovery resets the list.
function selectProductBundle(profileDir: string) {
  initProfile(profileDir, [...PROFILE_TEMPLATES.web.bundles, PRODUCT_BUNDLE])
  const manifest = readProfileManifest("dsh", profileDir)
  const bundles = manifest.dsh?.profile?.bundles ?? PROFILE_TEMPLATES.web.bundles
  const kept = bundles.filter((name) => !/^@(shengxue|pawwork)\//.test(name) && !RETIRED_PROFILE_BUNDLES.has(name))
  if (bundles.at(-1) === PRODUCT_BUNDLE && kept.length + 1 === bundles.length) return
  writeProfileBundles(profileDir, manifest, [...kept, PRODUCT_BUNDLE])
}

// The retired OpenCode Free tier wrote these routes into the legacy settings file.
// DSH imports that file into the profile once, so they have to go before it does.
function dropRetiredRoutes(home: string) {
  const path = join(home, "settings.yaml")
  if (!existsSync(path)) return
  let sections: { "llm-pi-ai"?: { providers?: Record<string, unknown> } } | undefined
  try {
    sections = yaml.load(readFileSync(path, "utf8")) as typeof sections
  } catch {
    return
  }
  const providers = sections?.["llm-pi-ai"]?.providers
  const retired = RETIRED_ROUTES.filter((route) => providers?.[route] !== undefined)
  if (retired.length === 0) return
  for (const route of retired) delete providers![route]
  const staging = `${path}.shengxue-tmp`
  writeFileSync(staging, yaml.dump(sections), { mode: statSync(path).mode & 0o777 })
  renameSync(staging, path)
}

// The shengxue gateway route saved into the user patch freezes the backend
// origin it was written under: a row saved while a build pointed at localhost
// keeps pointing there after an upgrade ships the production URL, so the
// provider looks empty and every request fails. The route is infrastructure,
// not user preference — re-pin it to this build's gateway on every launch.
function repointSavedShengxueRoute(profilePatch: string, shengxueApiBase?: string) {
  if (!existsSync(profilePatch)) return
  const source = readFileSync(profilePatch, "utf8")
  const next = source.replace(
    /baseURL:\s*["']?[^\s"']*\/agent\/llm\/v1["']?/,
    `baseURL: ${JSON.stringify(`${shengxueApiBase ?? "http://127.0.0.1:8093"}/agent/llm/v1`)}`,
  )
  if (next !== source) writeFileSync(profilePatch, next)
}

export function prepareDshProductHome(options: PrepareDshProductHomeOptions) {
  if (!isAbsolute(options.productHome)) throw new Error("DSH product home must be absolute")

  const productPackageParent = join(options.productHome, "node_modules", "@shengxue")
  rmSync(join(options.productHome, "node_modules", "@pawwork"), { recursive: true, force: true })
  mkdirSync(productPackageParent, { recursive: true })
  for (const plugin of ["bundle", "product", "automations", "identity", "web-search", "updater", "mcp-oauth", "shengxue", "shengxue-pages"] as const) {
    cpSync(join(options.resources, plugin), join(productPackageParent, `dsh-${plugin}`), {
      force: true,
      recursive: true,
    })
  }
  const productPatch = join(productPackageParent, "dsh-bundle", "cordis.patch.yml")
  if (existsSync(productPatch)) {
    writeFileSync(
      productPatch,
      readFileSync(productPatch, "utf8").replaceAll(
        "!!js (process.env.SHENGXUE_API_BASE || 'http://127.0.0.1:8093') + '/agent/llm/v1'",
        JSON.stringify(`${options.shengxueApiBase ?? "http://127.0.0.1:8093"}/agent/llm/v1`),
      ),
    )
  }
  linkHostScope(options.productHome, options.hostModules)
  selectProductBundle(join(options.productHome, PROFILES_DIR, "web"))
  retireVoiceOverrides(join(options.productHome, PROFILES_DIR, "web", "cordis.patch.yml"))
  repointSavedShengxueRoute(join(options.productHome, PROFILES_DIR, "web", "cordis.patch.yml"), options.shengxueApiBase)
  dropRetiredRoutes(options.productHome)
  const retired = retiredAgentPresets(productPatch)
  repairAgentPresetDefault(join(options.productHome, PROFILES_DIR, "web", "cordis.patch.yml"), retired)
  dropRetiredPresetDefault(options.productHome, retired)

  return {
    home: options.productHome,
    sidecarPreload: join(options.resources, "sidecar-preload.mjs"),
  }
}

export function buildDshEnvironment(
  resources: { skills: string },
  source: NodeJS.ProcessEnv = process.env,
) {
  // Windows treats environment names case-insensitively, but this is a plain object: a shell that
  // exported `opencode_api_key` survives a `delete` of the canonical spelling and reaches the
  // sidecar under a second name. Drop on the lowercased name so every spelling leaves with one
  // rule.
  const owned = new Set(
    // DSH_PRIMARY_RUNTIME / DSH_BUNDLED_PRIMARY_RUNTIME would switch DSH's own default
    // workspace-dependencies and skill-office rows back on from the user's shell.
    [
      "DSH_HOME",
      "DSH_BUNDLED_SKILL_DIR",
      "DSH_PRIMARY_RUNTIME",
      "DSH_BUNDLED_PRIMARY_RUNTIME",
      "DSH_BUNDLED_OFFICE_CLI",
      ...DROPPED_MODEL_ENVIRONMENT,
    ].map(
      (name) => name.toLowerCase(),
    ),
  )
  return {
    ...Object.fromEntries(Object.entries(source).filter(([name]) => !owned.has(name.toLowerCase()))),
    DSH_BUNDLED_SKILL_DIR: resources.skills,
  } satisfies NodeJS.ProcessEnv
}
