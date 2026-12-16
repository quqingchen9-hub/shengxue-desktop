const { contextBridge, ipcRenderer, webUtils } = require("electron")

let productReady = false
let publishTitlebarTheme = () => {}

function installBootStyle() {
  if (typeof document === "undefined" || document.documentElement === null) return false
  const style = document.createElement("style")
  style.textContent = `
[data-dsh-boot]:has([data-dsh-boot-spinner]) > * > :not([data-dsh-boot-spinner]) { display: none; }
[data-dsh-boot-spinner]::after {
  background: conic-gradient(#2645e7 var(--dsh-boot-arc, 72deg), transparent 0);
}
@media (prefers-reduced-motion: reduce) {
  [data-dsh-boot-spinner] { animation: none !important; }
}`
  document.documentElement.appendChild(style)
  return true
}

function installTitlebarThemeSync() {
  if (typeof document === "undefined" || document.documentElement === null) return
  let published
  const publish = () => {
    if (!productReady) return
    const declared = document.documentElement.style?.colorScheme
    if ((declared !== "dark" && declared !== "light") || declared === published) return
    published = declared
    ipcRenderer.send("shengxue:titlebar-color-scheme", declared)
  }
  publishTitlebarTheme = publish
  publish()
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(publish).observe(document.documentElement, { attributeFilter: ["style"] })
  }
}

function installModalDimSync() {
  if (typeof document === "undefined" || document.body === null) return
  // Windows caption buttons are OS-drawn above all web content, so a modal's
  // backdrop can never cover them. Tell main to repaint the caption dimmed
  // while any dialog is open instead; portals always append to <body>, so a
  // top-level childList watch catches every open and close.
  let dimmed
  const check = () => {
    const next = document.querySelector('[role="dialog"],[role="alertdialog"]') !== null
    if (next === dimmed) return
    dimmed = next
    ipcRenderer.send("shengxue:titlebar-modal-dim", dimmed)
  }
  check()
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(check).observe(document.body, { childList: true })
  }
}

function installDocumentFeatures() {
  if (!installBootStyle()) return false
  installTitlebarThemeSync()
  installModalDimSync()
  return true
}

function installDocumentFeaturesWhenReady() {
  if (!installDocumentFeatures()) return
  document.removeEventListener("readystatechange", installDocumentFeaturesWhenReady)
}

if (!installDocumentFeatures() && typeof document !== "undefined") {
  document.addEventListener("readystatechange", installDocumentFeaturesWhenReady)
}

contextBridge.exposeInMainWorld("shengxueLifecycle", {
  // The web layer needs the platform to decide whether the frameless window chrome exists;
  // macOS is frameless, Windows/Linux keep their native frame.
  platform: typeof process === "undefined" ? "browser" : process.platform,
  ready: () => {
    ipcRenderer.send("shengxue:product-ready")
    productReady = true
    publishTitlebarTheme()
  },
})

contextBridge.exposeInMainWorld("__DSH_HOST_PATHS__", {
  pathFor: (file) => webUtils.getPathForFile(file),
})

contextBridge.exposeInMainWorld("shengxueDouyin", {
  // 文案提取页：隐藏窗口加载抖音页面，返回内嵌数据给后端解析（服务端裸请求过不了抖音前端风控）
  fetchPage: (raw) => ipcRenderer.invoke("shengxue:douyin:fetch", raw),
  // 爆点雷达：打开可见的抖音窗口（登录 / 完成验证），采集本身走 sidecar → 主进程
  radarOpen: () => ipcRenderer.invoke("shengxue:douyin:radar-open"),
})

contextBridge.exposeInMainWorld("shengxueUpdater", {
  getState: () => ipcRenderer.invoke("shengxue:updater:get-state"),
  check: () => ipcRenderer.invoke("shengxue:updater:check"),
  install: () => ipcRenderer.invoke("shengxue:updater:install"),
  openDownloadPage: () => ipcRenderer.send("shengxue:updater:open-download-page"),
  subscribe: (listener) => {
    // Only forward well-formed updater snapshots; a stray send on this channel
    // with any other shape must not reach the page.
    const forward = (_event, payload) => {
      if (typeof payload !== "object" || payload === null) return
      if (typeof payload.state !== "object" || payload.state === null) return
      if (typeof payload.currentVersion !== "string") return
      listener(payload)
    }
    ipcRenderer.on("shengxue:updater:state", forward)
    return () => ipcRenderer.removeListener("shengxue:updater:state", forward)
  },
})
