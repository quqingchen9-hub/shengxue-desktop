import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, rmSync, unlinkSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { getPath7za } from "app-builder-lib/out/toolsets/7zip.js"
import type { Configuration } from "electron-builder"
import { SHENGXUE_APP, SHENGXUE_PACKAGE_NAME, SHENGXUE_UPDATE_CHANNEL, type ShengxueChannel, localizedShengxueName, parseShengxueChannel } from "./src/main/app-identity"
import { createNodeModulesInventory, writeNodeModulesInventory } from "./scripts/node-modules-manifest"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
// 自建发布源：latest-v2.yml / latest-v2-mac.yml 与安装包镜像在缤纷云桶（管理端
// 「应用更新」发布后同步），经 CDN 分发；generic provider 生成与运行时一致的 app-update.yml
const UPDATE_FEED_BASE = "https://cdn.985hub.cn/updates"
type GenericPublishConfig = {
  provider: "generic"
  url: string
  channel: string
}
export function getPublishConfig(channel: ShengxueChannel): GenericPublishConfig | undefined {
  if (!SHENGXUE_APP[channel].publishUpdates) return undefined
  return { provider: "generic", url: UPDATE_FEED_BASE, channel: SHENGXUE_UPDATE_CHANNEL }
}

async function writeLocalizedMacDisplayName(resourcesDir: string, channel: ShengxueChannel) {
  const name = localizedShengxueName(SHENGXUE_APP[channel].name)
  const content = [`CFBundleDisplayName = "${name}";`, `CFBundleName = "${name}";`, ""].join("\n")

  for (const locale of ["zh-Hans.lproj", "zh_CN.lproj"]) {
    const dir = path.join(resourcesDir, locale)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, "InfoPlist.strings"), content, "utf8")
  }
}

const repositoryUrl = () => "https://github.com/quqingchen9-hub/shengxue-desktop"

// Windows 安装提速：DSH 依赖闭包约 1.2 万个小文件，NSIS 默认先 Nsis7z 解到
// $PLUGINSDIR 再 CopyFiles 逐文件搬进 $INSTDIR，每个文件过一遍 AV 扫描，是
// 安装约 2 分钟的大头。这里把 node_modules 收成单个 node_modules.7z 随 app
// 包下发；首次安装仍就地解压，后续更新则按 shengxue-deps-revision 复用未变化
// 的依赖树，依赖变化时再由 installer.nsh 做暂存镜像同步并清理过期文件。
// 大二进制（exe/dll/node）保持散放：CopyFiles 慢在文件个数不在大小，
// 几百个 dll/node 逐文件复制也就几秒，而它们打进内层 7z 会白白占用解压量；
// 散放同时保证 electron-builder 照常逐个签名。
// 7za 用 electron-builder 自己的工具供给（getPath7za：缓存没有就按平台下载，
// 干净构建机和 mac/Linux 交叉构建 Windows 包都能拿到），保证产物是真 7z——
// Nsis7z::Extract 按文件名走 7z 格式，不能假定它识别 zip 内容。
const KEEP_LOOSE = /\.(exe|dll|node|so|dylib|pdb|lib|onnx)$/i
async function packNodeModulesAsArchive(appOutDir: string): Promise<void> {
  const appDir = path.join(appOutDir, "resources", "app")
  const nm = path.join(appDir, "node_modules")
  if (!existsSync(nm)) return
  // afterPack 发生在签名前，revision 不会被未来 Authenticode 时间戳噪声改变。
  // 更新提速依赖这份清单：revision 覆盖归档小文件和散放二进制，安装器只有
  // 在新旧 revision 完全一致时才复用已解压树；manifest 作为完整安装的哨兵和
  // 排障清单随依赖树保留，过期文件由安装器的暂存镜像同步统一删除。
  writeNodeModulesInventory(appDir, createNodeModulesInventory(nm))
  const archive = path.join(appDir, "node_modules.7z")
  const exclusions = ["exe", "dll", "node", "so", "dylib", "pdb", "lib", "onnx"].map(ext => `-xr!*.${ext}`)
  execFileSync(await getPath7za(), ["a", "-t7z", "-mx=5", "-ms=on", ...exclusions, archive, nm], { stdio: "inherit" })
  // 归档完成后删掉散件原件；空目录一并清掉，保留含二进制的目录骨架
  const walk = (dir: string): boolean => {
    let hasLoose = false
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!walk(p)) rmSync(p, { recursive: true })
        else hasLoose = true
      } else if (KEEP_LOOSE.test(entry.name)) {
        hasLoose = true
      } else {
        unlinkSync(p)
      }
    }
    return hasLoose
  }
  walk(nm)
}



// 打包目标架构：包装脚本 scripts/package.ts 显式设置 SHENGXUE_PACKAGE_ARCH，
// 直接跑 electron-builder 的普通构建回落到本机架构。
const packageArch = process.env.SHENGXUE_PACKAGE_ARCH ?? process.arch

// 平台级 mac.files / win.files 会整体替换顶层 files（electron-builder 只取其一
// 算主文件匹配），而它们只写了排除项，于是回落成 "**/*"，把工程目录（src、
// scripts、测试、残留的 packages/ 等）整份打进安装包。所以三处都从这份白名单展开。
const appFiles = [
  "out/main/**/*",
  "!node_modules/**/*.map",
  "!node_modules/**/*.d.ts",
  "!node_modules/**/*.d.mts",
  "!node_modules/**/*.d.cts",
  // TS sources ship beside the compiled .js nothing loads them from, and
  // package test suites are the single biggest pocket of dead files in the
  // closure (~20k files): every excluded file is one the installer and the
  // antivirus scan never touch.
  "!node_modules/**/*.ts",
  "!node_modules/**/{test,tests,__tests__,spec}/**",
  // libreoffice-kit 只被 dsh-office-to-pdf / dsh-skill-office 两个插件用，
  // 而 cordis.patch.yml 明确不注册它们（升学助手没有 AI 产出 Office 文件的
  // 需求）；整包 ~180MB 纯死重，排除后安装包和安装耗时同步受益
  "!node_modules/@deepseek-ai/libreoffice-kit*/**",
  // pnpm ships its CLI twice: dist/ and a near-identical copy under
  // artifacts/exe/dist/ that only its own standalone-executable build reads.
  // We invoke bin/pnpm.mjs (see dsh-tools.ts), so the second copy is 14M of
  // nothing.
  "!node_modules/pnpm/artifacts/**/*",
  // The optional DSH voice-input bundle is not a Shengxue feature. Remove the
  // microphone client, API, provider and native runtime on every target.
  "!node_modules/@deepseek-ai/dsh-experimental-voice-input-bundle/**",
  "!node_modules/@deepseek-ai/dsh-experimental-client-ui-voice-input/**",
  "!node_modules/@deepseek-ai/dsh-experimental-api-speech-to-text/**",
  "!node_modules/@deepseek-ai/dsh-experimental-speech-to-text*/**",
  "!node_modules/sherpa-onnx*/**",
]

const getBase = (channel: ShengxueChannel): Configuration => ({
  artifactName: "shengxue-${os}-${arch}-${version}.${ext}",
  // The plain-Node sidecar needs real dependency paths. An app.asar.unpacked
  // directory also triggers node-pty's ASAR rewrite a second time.
  asar: false,
  directories: {
    output: "dist",
    buildResources: "resources",
  },
  // The DSH dependency closure ships ~20k files, a fifth of which nothing loads
  // at runtime: declaration files and source maps (no source-map-support is
  // installed, so nothing reads them). Dropping them cuts the installed
  // footprint and, more usefully, the file count that signing and notarization
  // have to walk.
  //
  // Documentation is deliberately NOT excluded. Markdown is only ~1.8M here,
  // but the closure uses .md for real payload too — the SKILL.md agent presets
  // under dsh/config/agent-presets and every LICENSE.md we are obliged to ship
  // — so any doc rule has to be maintained against whatever the next DSH
  // release adds. Not worth it for 0.4MB of DMG.
  files: appFiles,
  // electron-builder reads .git/config for repository info, which fails on
  // CI runners with persist-credentials: false. Set explicitly via
  // extraMetadata to avoid "Cannot detect repository by .git/config".
  extraMetadata: {
    // The packaged package name is what electron-builder turns into the updater
    // cache directory (see SHENGXUE_PACKAGE_NAME). userData and the app name are
    // set explicitly at startup, so the app itself never reads it — but NSIS
    // does: APP_PACKAGE_NAME comes from here and the uninstaller's
    // `--delete-app-data` does RMDir /r "$APPDATA\<name>". Keep nothing of ours
    // under %APPDATA%\shengxue.
    name: SHENGXUE_PACKAGE_NAME,
    repository: { type: "git", url: repositoryUrl() },
  },
  extraResources: [
    {
      from: "resources/dsh/",
      to: "dsh/",
      filter: ["**/*", "!**/*.test.cjs"],
    },
    {
      from: "resources/icons/",
      to: "icons",
      // dock-student / icon-student：学员登录后主进程切换的运行时图标
      filter: ["dock.png", "icon.png", "icon.ico", "dock-student.png", "icon-student.png"],
    },
    {
      from: path.join(rootDir, "skills"),
      to: "skills",
      filter: ["**/*"],
    },
    {
      from: path.join(rootDir, "THIRD_PARTY_NOTICES.md"),
      to: "THIRD_PARTY_NOTICES.md",
    },
    {
      from: "resources/tools/",
      to: "tools/",
      filter: ["**/*"],
    },
  ],
  mac: {
    // Chromium's own native strings (context menus, file dialogs, media
    // controls) — unrelated to anything DSH renders, and Shengxue only ships
    // English and Simplified Chinese. electron-builder matches these against
    // the locale file names on disk, which differ per platform: macOS has
    // en.lproj and zh_CN.lproj, Windows has en-US.pak and zh-CN.pak. Using the
    // wrong spelling silently deletes the locale it was meant to keep.
    electronLanguages: ["en", "zh_CN"],
    category: "public.app-category.developer-tools",
    icon: `resources/icons/icon.icns`,
    hardenedRuntime: true,
    gatekeeperAssess: false,
    extendInfo: {
      LSHasLocalizedDisplayName: true,
    },
    entitlements: "resources/entitlements.plist",
    entitlementsInherit: "resources/entitlements.plist",
    notarize: true,
    target: ["dmg", "zip"],
    // Same reason as win.files above: cross-platform optional native packages
    // are all present locally; the target dmg only needs its own arch's
    // darwin binaries (SHENGXUE_PACKAGE_ARCH, default process.arch).
    //
    // win32 排除必须带 arch 限定（win32-x64 / win32-arm64），不能用 *win32*：
    // @deepseek-ai/dsh-win32-process 名字带 win32 却是纯 JS 跨平台包，
    // dsh-subprocess-local / dsh-sandbox-windows-acl 在所有平台都无条件 import 它。
    // 被误删后 subprocess、sandbox 起不来，shell / ptcRuntime / workflowEngine
    // 全部 pending，打开工作区时 agent-preset 校验失败。
    // 注意不能用正面模式把它加回来——electron-builder 的 getNodeModuleFileMatcher
    // 拷贝 node_modules 时只保留 ! 开头的排除模式，正面 re-inclusion 静默丢弃。
    files: [
      ...appFiles,
      "!node_modules/**/*win32-x64*/**",
      "!node_modules/**/*win32-x64*",
      "!node_modules/**/*win32-arm64*/**",
      "!node_modules/**/*win32-arm64*",
      ...(packageArch === "arm64"
        ? ["!node_modules/**/*darwin-x64*/**", "!node_modules/**/*darwin-x64*"]
        : ["!node_modules/**/*darwin-arm64*/**", "!node_modules/**/*darwin-arm64*"]),
    ],
  },
  dmg: {
    sign: true,
    // 品牌背景图（1120x760 @2x 对应 560x380 窗口）：拖拽箭头与安装说明直接画进背景，
    // 不再放 txt 文件占位；electron-builder 会把背景藏进 .background/ 不在窗口露出
    background: "resources/dmg-background.png",
    window: { width: 560, height: 380 },
    contents: [
      { x: 140, y: 180 },
      { x: 420, y: 180, type: "link", path: "/Applications" },
    ],
  },
  // Dev and packaged builds register the same scheme under their displayed name.
  protocols: {
    name: SHENGXUE_APP[channel].name,
    schemes: ["shengxue"],
  },
  win: {
    electronLanguages: ["en-US", "zh-CN"],
    icon: `resources/icons/icon.ico`,
    target: [{ target: "nsis", arch: ["x64"] }],
    // pnpm-workspace.yaml's supportedArchitectures installs every platform's
    // optional native packages so a Mac can cross-build this target; without
    // these filters all of them (libreoffice-kit alone is ~500M across four
    // platforms) would ship inside the Windows installer.
    files: [
      ...appFiles,
      "!node_modules/**/*darwin*/**",
      "!node_modules/**/*darwin*",
      "!node_modules/**/*win32-arm64*/**",
      "!node_modules/**/*win32-arm64*",
    ],
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: false,
    createStartMenuShortcut: true,
    // 完成页默认勾「运行」：installer.nsh 的 customFinishPage 用 ShellAsUser
    // 拉起装好的 exe，不依赖快捷方式；静默/更新安装行为不变
    runAfterFinish: true,
    // 品牌图：欢迎/完成页左侧条（164×314）与内页右上角条图（150×57），
    // uninstaller 默认沿用 installerSidebar
    installerSidebar: "installer-welcome.bmp",
    installerHeader: "installer-header.bmp",
    include: "resources/installer.nsh",
    installerLanguages: ["en_US", "zh_CN"],
    installerIcon: `resources/icons/icon.ico`,
    installerHeaderIcon: `resources/icons/icon.ico`,
  },
})

export function createConfig(channel: ShengxueChannel = parseShengxueChannel(process.env.OPENCODE_CHANNEL)): Configuration {
  const identity = SHENGXUE_APP[channel]
  return {
    ...getBase(channel),
    appId: identity.id,
    productName: identity.name,
    publish: getPublishConfig(channel),
    // The localized display names live inside the packaged bundle, so they can
    // only be written once it exists.
    afterPack: async (context) => {
      if (context.electronPlatformName === "darwin") {
        await writeLocalizedMacDisplayName(context.packager.getMacOsResourcesDir(context.appOutDir), channel)
      } else if (context.electronPlatformName === "win32") {
        await packNodeModulesAsArchive(context.appOutDir)
      }
    },
  }
}

export default createConfig()
