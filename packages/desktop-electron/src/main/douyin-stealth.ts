import { app } from "electron"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
// ?raw 把脚本打进来——运行时写到 userData 再作 preload 路径，
// 避免 packaged 后依赖 asar 外文件路径
import stealthEvasions from "./douyin-stealth.min.js?raw"

/**
 * 抖音窗口反检测 preload：直接用 puppeteer-extra 官方 stealth evasions 包
 *（omnipost_desktop/utils/stealth.min.js 同款，patchright 登录链路验证过抖音风控）。
 * sandbox 预加载只跑纯 JS/DOM，evasions 全是属性覆盖，兼容；
 * contextIsolation:false 让它进主世界，覆盖 webdriver/chrome/plugins/平台特征。
 * 文件只在内容变化时重写，避免每次启动写盘。
 */
const STEALTH_PRELOAD = `${stealthEvasions}\n`

let cached: string | null = null

export function douyinStealthPreload(): string {
  if (cached && existsSync(cached)) return cached
  const dir = join(app.getPath("userData"), "douyin")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "stealth-preload.cjs")
  try {
    if (!existsSync(file) || readFileSync(file, "utf8") !== STEALTH_PRELOAD) {
      writeFileSync(file, STEALTH_PRELOAD, "utf8")
    }
  } catch {
    /* 写不进也照常跑：指纹覆盖只是加分项 */
  }
  cached = file
  return file
}
