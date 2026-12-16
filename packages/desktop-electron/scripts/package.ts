#!/usr/bin/env tsx
// Local packaging entry: prepare tools + runtime, build, then electron-builder.
//
// These scripts produce builds end users install, so the channel defaults to
// `prod` — a bare `pnpm run build` + `electron-builder` run (what CI does, with
// OPENCODE_CHANNEL set per job) still honours the environment, and a dev
// package stays available as `pnpm package:dev`. Without this default the
// channel falls back to dev and the installer ships as "升学助手 Dev" with the
// dev appId, an isolated userData directory, and no update feed.
//
// Usage: tsx ./scripts/package.ts [--platform darwin|win32] [--arch x64|arm64]
//                                  [--channel dev|prod] [--notarize]
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { isShengxueChannel, type ShengxueChannel } from "../src/main/app-identity"

export type PackagePlatform = "darwin" | "win32"
export type PackageArch = "x64" | "arm64"

export interface PackageTarget {
  platform: PackagePlatform
  arch: PackageArch
}

export interface PlannedCommand {
  command: string
  args: string[]
}

/**
 * 目标平台/架构校验：platform 默认本机，arch 默认「Windows 锁 x64、其它跟本机」。
 * 支持的组合与 prepare-* 脚本的 runtime lock 一致：darwin arm64+x64、win32 仅 x64。
 */
export function resolveTarget(
  platformFlag: string | undefined,
  archFlag: string | undefined,
  runtime: { platform: string; arch: string } = { platform: process.platform, arch: process.arch },
): PackageTarget {
  const platform = platformFlag ?? runtime.platform
  if (platform !== "darwin" && platform !== "win32") {
    throw new Error(`unknown platform ${JSON.stringify(platform)} (expected darwin or win32)`)
  }
  const arch = archFlag ?? (platform === "win32" ? "x64" : runtime.arch)
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`unknown arch ${JSON.stringify(arch)} (expected x64 or arm64)`)
  }
  if (platform === "win32" && arch !== "x64") {
    throw new Error("Windows packaging only supports x64")
  }
  return { platform, arch }
}

const require_ = createRequire(import.meta.url)

// 每个工具都定位到包内 JS 入口，用 process.execPath（当前 Node）直接拉起，
// 不经 PATH 里的 .cmd/.ps1 shim——Windows 上 spawn .cmd 必须过 shell，
// 既慢又给参数注入留了面。
function requireBin(file: string, what: string): string {
  if (!existsSync(file)) {
    throw new Error(`${what} not found at ${file} — run pnpm install first`)
  }
  return file
}

export function resolveTsxCli(): string {
  return requireBin(require_.resolve("tsx/cli"), "tsx CLI")
}

export function resolvePnpmCli(): string {
  // pnpm 的 exports 只暴露 "."，require_.resolve("pnpm") 拿到的正是 package.json 本体
  let pkgJson: string
  try {
    pkgJson = require_.resolve("pnpm/package.json")
  } catch {
    pkgJson = require_.resolve("pnpm")
  }
  return requireBin(path.join(path.dirname(pkgJson), "bin", "pnpm.mjs"), "pnpm CLI")
}

export function resolveElectronBuilderCli(): string {
  const pkgJsonPath = require_.resolve("electron-builder/package.json")
  const dir = path.dirname(pkgJsonPath)
  const bin = (require_(pkgJsonPath) as { bin?: Record<string, string> | string }).bin
  const rel = typeof bin === "string" ? bin : bin?.["electron-builder"] ?? "out/cli/cli.js"
  return requireBin(path.join(dir, rel), "electron-builder CLI")
}

// authenticode 签名块必含 signedData OID 1.2.840.113549.1.7.2 的 DER 编码。
// electron-builder 没有证书时照样逐文件打印 "signing with signtool.exe"，
// 产物却一个字节都没签——只能靠成品里有没有这段字节判断，不能信日志。
const AUTHENTICODE_SIGNED_DATA_OID = Buffer.from("06092a864886f70d010702", "hex")

export function isAuthenticodeSigned(file: string): boolean {
  try {
    return readFileSync(file).includes(AUTHENTICODE_SIGNED_DATA_OID)
  } catch {
    return false
  }
}

/**
 * Windows 成品签名核查：未签名包触发 SmartScreen 拦截，且 Defender 对无签名
 * 二进制逐文件加强扫描，是 Windows 端启动慢的最大单一因素（有签名时扫描
 * 走声誉缓存快路径）。缺签名不阻断打包——证书采购是商务决策——但必须喊出来。
 */
export function warnIfWindowsUnsigned(distDir: string): boolean {
  const mainExe = path.join(distDir, "win-unpacked", "升学助手.exe")
  if (!existsSync(mainExe)) return true
  if (isAuthenticodeSigned(mainExe)) return true
  console.warn("")
  console.warn("!! Windows 成品未签名（signtool 日志是空跑，无证书时不产出任何签名）")
  console.warn("!! 后果：SmartScreen 蓝色拦截页 + Defender 对每次启动的万余个文件加强扫描，启动显著变慢")
  console.warn("!! 修复：采购 OV 代码签名证书导出 .p12，打包前设 CSC_LINK=<p12 路径> CSC_KEY_PASSWORD=<密码> 重打")
  console.warn("")
  return false
}

/**
 * 完整打包命令计划：准备脚本与 electron-builder 拿到同一份 platform/arch
 * （--mac/--win + --arm64/--x64），全部经 node 直接执行、无 shell。
 */
export function commandPlan(target: PackageTarget, options: { notarize: boolean }): PlannedCommand[] {
  const node = process.execPath
  const tsx = resolveTsxCli()
  const pnpm = resolvePnpmCli()
  const electronBuilder = resolveElectronBuilderCli()
  const targetArgs = ["--platform", target.platform, "--arch", target.arch]
  const plan: PlannedCommand[] = [
    { command: node, args: [tsx, "./scripts/prepare-uv.ts", ...targetArgs] },
    { command: node, args: [pnpm, "run", "build"] },
  ]
  // 发布由发布脚本/工作流统一负责（上传到 CDN 并刷新清单）；electron-builder
  // 只负责打包与生成本地 latest-v2*.yml，CI/tag 下也不允许隐式触发 publish。
  const builderArgs = ["--config", "electron-builder.config.ts", "--publish", "never"]
  if (target.platform === "darwin") {
    builderArgs.push("--mac")
    // Local Mac builds stay unsigned unless notarization is asked for — CI owns
    // the signed/notarized pipeline.
    if (!options.notarize) builderArgs.push("--config.mac.notarize=false")
  } else {
    builderArgs.push("--win")
  }
  builderArgs.push(`--${target.arch}`)
  plan.push({ command: node, args: [electronBuilder, ...builderArgs] })
  return plan
}

const args = process.argv.slice(2)

function flag(name: string): string | undefined {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}

function run(command: PlannedCommand, env: Record<string, string>) {
  console.log(`$ ${command.command} ${command.args.join(" ")}`)
  const result = spawnSync(command.command, command.args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (import.meta.main) {
  const channel: ShengxueChannel = (() => {
    const raw = flag("channel") ?? "prod"
    if (!isShengxueChannel(raw)) {
      console.error(`unknown channel ${JSON.stringify(raw)} (expected dev or prod)`)
      process.exit(1)
    }
    return raw
  })()

  let target: PackageTarget
  try {
    target = resolveTarget(flag("platform"), flag("arch"))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }

  const env = {
    OPENCODE_CHANNEL: channel,
    // electron-builder.config.ts 的 mac 原生包过滤按它选架构；
    // 普通 electron-builder 直跑没这个变量时回落 process.arch
    SHENGXUE_PACKAGE_ARCH: target.arch,
    // Windows NSIS 归档走低延迟压缩级，缩短安装包生成时间；已显式设置时不覆盖
    ...(target.platform === "win32" && !process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL
      ? { ELECTRON_BUILDER_COMPRESSION_LEVEL: "3" }
      : {}),
  }
  for (const command of commandPlan(target, { notarize: args.includes("--notarize") })) {
    run(command, env)
  }
  if (target.platform === "win32") warnIfWindowsUnsigned(path.resolve("dist"))
}
