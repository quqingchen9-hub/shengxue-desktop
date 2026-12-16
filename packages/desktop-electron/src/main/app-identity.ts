export const SHENGXUE_APP = {
  dev: { id: "com.shengxue.agent.dev", name: "升学助手 Dev", releaseRepo: undefined, publishUpdates: false },
  prod: { id: "com.shengxue.agent", name: "升学助手", releaseRepo: "shengxue", publishUpdates: true },
} as const

// Legacy GitHub-release CI scripts still read these; the prod feed itself is
// self-hosted (www.985hub.cn/storage/updates) and does not use them.
export const SHENGXUE_RELEASE_OWNER = "Astro-Han"
export const SHENGXUE_UPDATE_CHANNEL = "latest-v2"

export type ShengxueChannel = keyof typeof SHENGXUE_APP

// electron-builder derives the updater cache directory itself, as
// sanitizeFileName(package.json name).toLowerCase() + "-updater", and writes it
// into app-update.yml on every platform it packages. The app cannot read that
// value back at build time, so instead of restating it we pin the packaged
// package name to a stem that sanitizes to itself and derive both sides from
// the stem. Left to its default the name "@shengxue/desktop" becomes
// "@shengxuedesktop-updater", and the app would clear a pending-update directory
// the updater never writes to.
export const SHENGXUE_PACKAGE_NAME = "shengxue"
export const UPDATER_CACHE_DIR_NAME = `${SHENGXUE_PACKAGE_NAME}-updater`

// The set of channels is SHENGXUE_APP's keys, so membership is asked here rather
// than re-spelled as a literal union at each parse site. Callers pick the policy
// for a miss: the app and the packager fall back to dev, the smoke CLI rejects.
export function isShengxueChannel(raw: string | undefined): raw is ShengxueChannel {
  // hasOwn, not `in`: `in` walks the prototype chain, so "toString" and
  // "__proto__" would answer yes and produce a build with no appId.
  return raw !== undefined && Object.hasOwn(SHENGXUE_APP, raw)
}

// Everything that reads OPENCODE_CHANNEL falls back to dev, so the fallback is
// stated here too. The one exception is the smoke CLI, which rejects a channel
// it was handed explicitly rather than quietly smoking a different build.
export function parseShengxueChannel(raw: string | undefined): ShengxueChannel {
  return isShengxueChannel(raw) ? raw : "dev"
}

// 升学助手 is the product name in Chinese; the channel suffix is not translated. The
// menu applies this at runtime to app.getName() and the packager writes it into
// InfoPlist.strings at pack time, so it is stated once rather than as a table
// per consumer. resources/installer.nsh restates it a third time and cannot
// import TypeScript — electron-builder-nsis-shortcut.test.ts pins those strings.
export function localizedShengxueName(name: string) {
  return name.replace(/^Shengxue\b/, "升学助手")
}
