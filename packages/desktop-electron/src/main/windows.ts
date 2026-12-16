import windowState from "electron-window-state"
import log from "electron-log/main.js"
import { app, BrowserWindow, nativeImage, shell } from "electron"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { macTrafficLightPosition, shengxueWindowTitle, titlebarInsetCss } from "./window-chrome"
import { decideDshNavigation, guardDshNavigation, handleDshWindowOpen, isAllowedSubframeNavigation } from "./window-navigation"
import {
  dshTitleBarOptions,
  dshWebPreferences,
  SURFACE_COLOR,
  titleBarOverlayOptions,
  type WindowColorScheme,
} from "./window-options"

const root = dirname(fileURLToPath(import.meta.url))

const startupHtml = (scheme: WindowColorScheme, logo: string) => `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><title>升学助手</title><style>
:root{color-scheme:${scheme};--bg:${SURFACE_COLOR[scheme]};--logo:url("${logo}")}
html,body{height:100%;margin:0}body{background:var(--bg);display:grid;place-items:center}
.titlebar{-webkit-app-region:drag;height:var(--shengxue-titlebar-host-height,env(titlebar-area-height,0px));left:0;position:fixed;right:0;top:0}
.startup-logo{aspect-ratio:1;background:var(--logo) center/contain no-repeat;display:grid;place-items:center;position:relative;width:clamp(112px,12vmin,132px)}
.startup-logo::after{background:linear-gradient(117deg,transparent 35%,#add8ff4a 45%,#fffdf3d9 50%,#add8ff4a 55%,transparent 65%);background-position:100% 0;background-size:250% 100%;content:"";inset:0;mask:var(--logo) center/contain no-repeat;pointer-events:none;position:absolute;animation:startup-sweep 1.55s ease-in-out infinite}
@keyframes startup-sweep{0%,12%{background-position:100% 0}68%,100%{background-position:0 0}}
@media(prefers-reduced-motion:reduce){.startup-logo::after{display:none}}
</style></head><body><div class="titlebar" aria-hidden="true"></div><div aria-label="升学助手启动中" class="startup-logo" role="progressbar">${logo ? "" : "升学助手"}</div></body></html>`

/** The page every window sits on while DSH is not serving one. */
export function startupUrl(scheme: WindowColorScheme) {
  const icon = nativeImage.createFromPath(roleIcons(iconRole).dock)
  return `data:text/html;charset=utf-8,${encodeURIComponent(startupHtml(scheme, icon.isEmpty() ? "" : icon.toDataURL()))}`
}

function iconsDir() {
  return app.isPackaged ? join(process.resourcesPath, "icons") : join(root, "../../resources/icons")
}

function iconPath() {
  const extension = process.platform === "win32" ? "ico" : "png"
  return join(iconsDir(), `icon.${extension}`)
}

export type IconRole = "expert" | "student"

// 学员登录用学生版，老师和未登录用专家版（安装包 / exe / 快捷方式图标是静态的，始终专家版）
let iconRole: IconRole = "expert"

function roleIcons(role: IconRole) {
  return role === "student"
    ? { dock: join(iconsDir(), "dock-student.png"), window: join(iconsDir(), "icon-student.png") }
    : { dock: join(iconsDir(), "dock.png"), window: iconPath() }
}

export function setDockIcon() {
  if (process.platform !== "darwin") return
  const icon = nativeImage.createFromPath(roleIcons(iconRole).dock)
  if (!icon.isEmpty()) app.dock?.setIcon(icon)
}

/** 登录角色变化：换 Dock 图标（macOS）与所有窗口 / 任务栏图标（Windows），之后新开的窗口也用它 */
export function setRoleIcon(role: IconRole) {
  if (role === iconRole) return
  iconRole = role
  setDockIcon()
  if (process.platform === "darwin") return
  const icon = nativeImage.createFromPath(roleIcons(role).window)
  if (icon.isEmpty()) return
  for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.setIcon(icon)
}

type MainWindowOptions = {
  preload: string
  colorScheme: WindowColorScheme
  // Read on every navigation rather than captured: the window is created before
  // DSH has an origin, and outlives the one it eventually gets.
  dshUrl: () => string | undefined
  // Hosts a subframe may navigate to — the WeChat qrconnect iframe and the
  // auth callback it redirects into after a scan.
  subframeHosts: () => readonly string[]
}

// Only windows built with the hidden title bar + overlay take a recoloured
// caption strip; auxiliary windows keep native frames and follow the OS theme.
const overlayWindows = new WeakSet<BrowserWindow>()

// Windows currently showing a modal: their native caption buttons sit above the
// backdrop, so the overlay repaints dimmed until the modal closes. Tracked on
// the window because a theme change must re-apply the dimmed variant, not the
// normal one.
const modalDimmedWindows = new WeakSet<BrowserWindow>()

export function setTitlebarModalDimmed(win: BrowserWindow, dimmed: boolean) {
  if (dimmed) modalDimmedWindows.add(win)
  else modalDimmedWindows.delete(win)
}

// The window background and, where an overlay owns the caption strip, that
// strip too; auxiliary windows' native frames take care of their own chrome.
export function applyWindowColorScheme(
  win: Pick<BrowserWindow, "setBackgroundColor" | "setTitleBarOverlay">,
  platform: NodeJS.Platform,
  colorScheme: WindowColorScheme,
) {
  win.setBackgroundColor(SURFACE_COLOR[colorScheme])
  if (platform === "win32" && overlayWindows.has(win as BrowserWindow)) {
    win.setTitleBarOverlay(titleBarOverlayOptions(colorScheme, modalDimmedWindows.has(win as BrowserWindow)))
  }
}

// A load that is superseded rejects with ERR_ABORTED, and an unhandled rejection
// in the main process is a crash. Superseding one is ordinary now: the startup
// page is replaced by DSH's own URL the moment DSH is ready, and a failed run
// returns every window to the startup surface before native recovery is shown.
export function navigateWindow(win: BrowserWindow, url: string) {
  win.loadURL(url)
    .then(() => {
      // The app shell is a single-page surface: earlier entries (startup page)
      // are dead ends, so side-button back/forward should not reach them.
      win.webContents.navigationHistory.clear()
    })
    .catch((error) => log.error("failed to load URL", { url: redactCredentialedUrl(url), error }))
}

export function createMainWindow(options: MainWindowOptions) {
  const state = windowState({ defaultWidth: 1280, defaultHeight: 800 })
  const win = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 768,
    minHeight: 480,
    show: false,
    title: "升学助手",
    icon: roleIcons(iconRole).window,
    backgroundColor: SURFACE_COLOR[options.colorScheme],
    ...dshTitleBarOptions(process.platform, options.colorScheme),
    ...(process.platform === "darwin" ? { trafficLightPosition: macTrafficLightPosition() } : {}),
    webPreferences: dshWebPreferences(options.preload),
  })

  state.manage(win)
  overlayWindows.add(win)
  // 鼠标侧键（X1/X2）触发 app-command 的浏览器前进/后退：默认行为退回历史里
  // 的启动/加载页（白屏死路），应用壳内没有可退的页面，直接吞掉。
  win.on("app-command", (event, command) => {
    if (command === "browser-backward" || command === "browser-forward") event.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url: target }) =>
    handleDshWindowOpen(options.dshUrl(), target, (destination) => navigateWindow(win, destination), openExternal))
  win.webContents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) {
      guardDshNavigation(options.dshUrl(), event.url, event, openExternal)
      return
    }
    if (decideDshNavigation(options.dshUrl(), event.url) !== "same-window"
      && !isAllowedSubframeNavigation(options.subframeHosts(), event.url)) event.preventDefault()
  })
  win.webContents.on("will-redirect", (event, target) => {
    guardDshNavigation(options.dshUrl(), target, event, openExternal)
  })
  // A dead renderer paints nothing — the window is left holding its
  // background colour, which reads as a black screen while the app is still
  // "running". Reload back onto the live surface; a renderer that dies again
  // within a minute gets the local startup page instead of a crash loop.
  let lastGoneAt = 0
  win.webContents.on("render-process-gone", (_event, details) => {
    log.error("renderer process gone", { reason: details.reason, exitCode: details.exitCode })
    if (win.isDestroyed()) return
    const now = Date.now()
    const repeated = now - lastGoneAt < 60_000
    lastGoneAt = now
    const url = repeated ? startupUrl(options.colorScheme) : (options.dshUrl() ?? startupUrl(options.colorScheme))
    navigateWindow(win, url)
  })
  win.webContents.on("unresponsive", () => {
    log.error("renderer became unresponsive")
  })
  // insertCSS is scoped to one navigation and returns a key we have to hand back,
  // or a reload just stacks another copy of the same sheet. Publishes are chained
  // rather than run concurrently: two overlapping calls would both observe no key,
  // both insert, and the untracked sheet would survive the next removal as stale
  // native-control geometry.
  let insetKey: string | undefined
  let publishing = Promise.resolve()
  const publishTitlebarInset = (navigated = false) => {
    publishing = publishing.then(async () => {
      // A navigation drops every sheet insertCSS gave us, so the key is stale
      // rather than removable — reset it inside the chain, not beside it.
      if (navigated) insetKey = undefined
      if (insetKey !== undefined) {
        await win.webContents.removeInsertedCSS(insetKey).catch(() => undefined)
        insetKey = undefined
      }
      const css = titlebarInsetCss(process.platform, { fullscreen: win.isFullScreen() })
      if (css) insetKey = await win.webContents.insertCSS(css)
    }).catch(() => undefined)
    return publishing
  }
  win.webContents.on("dom-ready", () => void publishTitlebarInset(true))
  win.on("enter-full-screen", () => void publishTitlebarInset())
  win.on("leave-full-screen", () => void publishTitlebarInset())
  win.webContents.setZoomFactor(1)
  win.webContents.on("zoom-changed", () => win.webContents.setZoomFactor(1))
  win.webContents.on("page-title-updated", (event, title) => {
    event.preventDefault()
    win.setTitle(shengxueWindowTitle(title))
  })
  navigateWindow(win, options.dshUrl() ?? startupUrl(options.colorScheme))
  win.once("ready-to-show", () => win.show())

  return win
}

function openExternal(target: string) {
  // 升学助手：升学业务工具给出的 PC 代操作链接（/proxy#…embed=1）在应用内独立窗口打开，其余外链仍交给系统浏览器
  if (isShengxuePcLink(target)) {
    openShengxuePcWindow(target)
    return Promise.resolve()
  }
  // 升学助手应用内链接（如「去填写意向」）由侧栏页面插件在窗口内拦截处理；漏到这里也不要打开浏览器
  if (isShengxueAppLink(target)) return Promise.resolve()
  return shell.openExternal(target).catch((error) => {
    log.error("failed to open external URL", { target: redactCredentialedUrl(target), error })
  })
}

/** 应用内链接：https://shengxue.local/open?profile=…&tab=…（助手在对话里给出，点击打开学员详情） */
export function isShengxueAppLink(target: string) {
  try {
    return new URL(target).host === "shengxue.local"
  } catch {
    return false
  }
}

export function isShengxuePcLink(target: string) {
  try {
    const url = new URL(target)
    if (url.protocol !== "http:" && url.protocol !== "https:") return false
    const hash = new URLSearchParams(url.hash.replace(/^#/, ""))
    if (url.pathname === "/proxy" && hash.get("embed") === "1" && Boolean(hash.get("token") || hash.get("ticket"))) return true
    // 工具箱免登链接（?embed=1）：仅限公开工具页路径，不携带任何凭据
    return url.searchParams.get("embed") === "1" && ["/collegeSpecialLibrary", "/voluntaryPlan"].includes(url.pathname)
  } catch {
    return false
  }
}

/** 含凭据的链接（token/ticket）不写进日志：只保留 origin + 路径，票据段截断 */
export function redactCredentialedUrl(target: string) {
  try {
    const url = new URL(target)
    const hash = url.hash.replace(/^#/, "")
    if (/[?&]?(token|ticket)=/i.test(hash) || /[?&](token|ticket)=/i.test(url.search)) {
      return `${url.origin}${url.pathname}#…(redacted)`
    }
    return target
  } catch {
    return target
  }
}

let shengxuePcWindow: BrowserWindow | null = null

/**
 * 升学 PC 页面窗口：与主窗口隔离的会话分区，不注入任何 preload；
 * 同源页面在本窗口内跳转，跨源链接交给系统浏览器。同一时间只保留一个窗口，新链接直接替换。
 */
function openShengxuePcWindow(target: string) {
  const origin = new URL(target).origin
  if (shengxuePcWindow && !shengxuePcWindow.isDestroyed()) {
    void shengxuePcWindow.loadURL(target)
    shengxuePcWindow.show()
    shengxuePcWindow.focus()
    return
  }
  const win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 1100,
    minHeight: 680,
    title: "升学助手 · 志愿填报",
    show: false,
    webPreferences: {
      partition: "persist:shengxue-pc",
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  shengxuePcWindow = win
  win.on("closed", () => {
    if (shengxuePcWindow === win) shengxuePcWindow = null
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      if (new URL(url).origin === origin) void win.loadURL(url)
      else if (/^https?:/i.test(url)) void shell.openExternal(url)
    } catch {
      /* ignore */
    }
    return { action: "deny" }
  })
  win.webContents.on("will-navigate", (event, url) => {
    try {
      if (url.startsWith("data:") || new URL(url).origin === origin) return
    } catch {
      /* fallthrough */
    }
    event.preventDefault()
    if (/^https?:/i.test(url)) void shell.openExternal(url)
  })
  // 渲染进程崩溃时窗口只会剩一片背景色（深色模式下近乎全黑），重新加载目标页；
  // 一分钟内再崩则直接关掉，用户可以重新点击链接而不是面对一个死窗。
  let lastGoneAt = 0
  win.webContents.on("render-process-gone", (_event, details) => {
    log.error("shengxue pc renderer process gone", { reason: details.reason, exitCode: details.exitCode })
    if (win.isDestroyed()) return
    const now = Date.now()
    const repeated = now - lastGoneAt < 60_000
    lastGoneAt = now
    if (repeated) win.destroy()
    else {
      const current = win.webContents.getURL()
      void win.loadURL(current && current !== "about:blank" ? current : target)
    }
  })
  // 代操作链接会过期、PC 服务也可能没起：加载失败不能留一个无声的白窗。
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    if (errorCode === -3) return // ERR_ABORTED：hash/同文档跳转会触发，不是失败
    log.error("shengxue pc page failed to load", { errorCode, errorDescription, validatedURL: redactCredentialedUrl(validatedURL) })
    const reason = /CONNECTION_REFUSED|ERR_NAME/i.test(errorDescription)
      ? "无法连接升学规划服务，请确认 PC 服务已启动后重新点击链接。"
      : `页面加载失败（${errorDescription}），请重新点击链接或稍后再试。`
    const page = `<!doctype html><meta charset="utf-8"><body style="margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;font:14px/1.6 -apple-system,sans-serif;color:#444;background:#fff"><div style="max-width:320px;text-align:center"><p style="font-size:15px;font-weight:600;margin:0 0 8px">志愿规划页面打不开</p><p style="margin:0">${reason}</p></div></body>`
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`)
  })
  win.once("ready-to-show", () => win.show())
  void win.loadURL(target)
}
