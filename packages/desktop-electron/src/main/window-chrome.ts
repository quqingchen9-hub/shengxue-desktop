// A frameless window paints the native window controls into the content's own
// coordinate space: traffic lights top-left on macOS, the overlay buttons
// top-right on Windows. Only those corners need layout space; a transparent
// renderer strip supplies the drag region without pushing all content down.
//
// Windows publishes the real geometry to CSS itself through
// env(titlebar-area-*), so the renderer reads it there and gets fullscreen and
// DPI handling for free. macOS has no equivalent: titleBarOverlay is ignored
// there and the env variables are unset, and we position the traffic lights
// ourselves anyway — so macOS is the one platform whose geometry we publish.
// Windows caption overlay height (titleBarOverlay.height).
export const TITLEBAR_HEIGHT = 32
// macOS 对齐 ChatGPT 桌面端：44px 单行标题栏，红绿灯 x=16、在行内垂直居中，会话标题与窗口按钮
// 共用这一行（ChatGPT 主进程 trafficLightPosition = { x: 16, y: round((44 - 14) / 2) }）。
export const MAC_TITLEBAR_HEIGHT = 44
const MAC_TRAFFIC_LIGHT_BOX = 14
const MAC_TRAFFIC_LIGHT_LEFT = 16
const MAC_TRAFFIC_LIGHT_TOP = Math.round((MAC_TITLEBAR_HEIGHT - MAC_TRAFFIC_LIGHT_BOX) / 2)
const MAC_CONTROL_CENTER = MAC_TITLEBAR_HEIGHT / 2
// Measured from the window edge through the trailing edge of the native cluster (60px wide).
const MAC_TRAFFIC_LIGHT_INSET = MAC_TRAFFIC_LIGHT_LEFT + 60

export function macTrafficLightPosition() {
  return { x: MAC_TRAFFIC_LIGHT_LEFT, y: MAC_TRAFFIC_LIGHT_TOP }
}

// Fullscreen hides the traffic lights, so both their corner inset and the drag
// strip height collapse with them.
export function titlebarInsetCss(platform: NodeJS.Platform, options: { fullscreen: boolean }) {
  if (platform !== "darwin" || options.fullscreen) return ""
  return `:root { --shengxue-titlebar-host-height: ${MAC_TITLEBAR_HEIGHT}px; --shengxue-titlebar-host-inset-left: ${MAC_TRAFFIC_LIGHT_INSET}px; --shengxue-titlebar-host-control-center-y: ${MAC_CONTROL_CENTER}px; }`
}

const DSH_TITLE = "DeepSeek Harness"

export function shengxueWindowTitle(pageTitle: string) {
  if (pageTitle === DSH_TITLE) return "升学助手"
  const suffix = ` — ${DSH_TITLE}`
  return pageTitle.endsWith(suffix) ? `${pageTitle.slice(0, -suffix.length)} — 升学助手` : pageTitle
}
