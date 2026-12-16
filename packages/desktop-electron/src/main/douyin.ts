import { BrowserWindow } from "electron"
import { douyinStealthPreload } from "./douyin-stealth"
import { guardExternalSchemes } from "./window-navigation"

/**
 * 抖音页面抓取：隐藏窗口里用真实浏览器加载分享页 / 作品页。
 * 抖音详情数据带前端风控（jsvmp + cookie 校验），服务端裸请求拿不到，
 * 交给本机浏览器环境执行页面 JS 后，从 _ROUTER_DATA / RENDER_DATA 里取回给后端解析。
 * 会话独立分区（persist:shengxue-douyin），与 PC 代操作窗口互不影响。
 */

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1"
const PC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

const ALLOWED_HOST = /(^|\.)douyin\.com$|(^|\.)iesdouyin\.com$/i

export interface DouyinFetchResult {
  finalUrl: string
  /** /aweme/(v1/web/)?aweme/(detail|post) XHR 的响应体——完整 aweme_detail（含官方字幕、直链） */
  awemeJson: string | null
  routerData: string | null
  html: string
}

/** aweme 详情/列表接口的响应才值得回传（页面还会打埋点、配置等一堆请求） */
const AWEME_API = /aweme\/(v1\/web\/)?aweme\/(detail|post|item_react|mix\/list)/i

/** 分享文本里第一个落在抖音域的 http(s) 链接 */
function firstDouyinUrl(raw: string): string {
  const match = raw.match(/https?:\/\/[^\s"'<>]+/i)
  if (!match) throw new Error("输入里没有链接，请粘贴抖音视频链接或分享口令")
  const url = match[0].replace(/[。，；！？」』】)）]+$/, "")
  if (!ALLOWED_HOST.test(new URL(url).hostname)) {
    throw new Error("只支持抖音链接（douyin.com / v.douyin.com）")
  }
  return url
}

const PROBE = `(() => {
  const rd = window._ROUTER_DATA
  if (rd) {
    try {
      const s = JSON.stringify(rd)
      if (/aweme_detail|videoInfoRes|itemInfo/.test(s)) return { kind: "router", s }
    } catch (e) {}
  }
  const el = document.getElementById("RENDER_DATA")
  if (el && el.textContent && el.textContent.length > 2000) return { kind: "render", s: el.textContent }
  return null
})()`

async function probeOnce(win: BrowserWindow): Promise<{ kind: string; s: string } | null> {
  try {
    return (await win.webContents.executeJavaScript(PROBE)) as { kind: string; s: string } | null
  } catch {
    return null
  }
}

async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** 单个地址：加载 → 最多等 18s 轮询出内嵌数据 → 拿不到也返回整页 HTML 兜底 */
async function loadAndProbe(
  win: BrowserWindow,
  url: string,
): Promise<{ awemeJson: string | null; routerData: string | null; html: string }> {
  // iesdouyin 分享页按移动站渲染，douyin.com 作品页按桌面站渲染
  win.webContents.setUserAgent(/(^|\.)iesdouyin\.com$/i.test(new URL(url).hostname) ? MOBILE_UA : PC_UA)

  // 完整 aweme_detail 不走 DOM：分享页是精简 SSR，作品页数据在 XHR 里。
  // CDP 嗅探 detail/post 响应体，拿到即停（比轮询页面状态快且全）。
  let awemeJson: string | null = null
  const dbg = win.webContents.debugger
  try {
    dbg.attach("1.3")
    void dbg.sendCommand("Network.enable").then(
      () => console.log("[douyin] debugger attached", url),
      () => console.log("[douyin] Network.enable failed"),
    )
    dbg.on("message", (_e, method, params: { requestId?: string; response?: { url?: string } }) => {
      const url2 = params?.response?.url ?? ""
      if (method !== "Network.responseReceived" || !AWEME_API.test(url2) || awemeJson) return
      const requestId = String(params.requestId)
      void dbg.sendCommand("Network.getResponseBody", { requestId })
        .then((body: { body?: string }) => {
          if (body?.body && /aweme_detail|item_list|aweme_id/.test(body.body)) awemeJson = body.body
        })
        .catch(() => { /* 响应体已释放 */ })
    })
  } catch {
    /* debugger 占用时退化为页面解析 */
  }

  try {
    // douyin.com 的长连接资源会让 loadURL 迟迟不 resolve：15s 后放行去轮询，主体通常已在
    await Promise.race([win.loadURL(url), sleep(15_000)])
  } catch {
    // 加载被中断（深链拦截等）也继续轮询——页面主体通常已在
  }
  let hit = await probeOnce(win)
  console.log("[douyin] first probe", { hit: hit?.kind, awemeJson: !!awemeJson })
  // 等到 detail XHR 回来：RENDER_DATA 命中很早但只是 App 壳，数据在 XHR 里
  const deadline = Date.now() + 20_000
  while (!awemeJson && Date.now() < deadline) {
    await sleep(600)
    if (win.isDestroyed()) break
    hit = hit ?? (await probeOnce(win))
  }
  console.log("[douyin] probe done", { hit: hit?.kind, aweme: !!awemeJson })
  let html = ""
  try {
    html = String(await win.webContents.executeJavaScript("document.documentElement.outerHTML"))
  } catch {
    /* window already gone */
  }
  try { dbg.detach() } catch { /* not attached */ }
  return { awemeJson, routerData: hit?.s ?? null, html }
}

/**
 * 抓取抖音页面数据：先按用户贴的地址加载；没拿到数据且能解析出作品 ID 时，
 * 再用 iesdouyin 移动分享页补一次（无需登录即可渲染数据）。
 */
export async function fetchDouyinPage(raw: string): Promise<DouyinFetchResult> {
  const startUrl = firstDouyinUrl(raw)
  console.log("[douyin] fetch start", startUrl)
  const win = new BrowserWindow({
    show: false,
    width: 480,
    height: 800,
    webPreferences: {
      partition: "persist:shengxue-douyin",
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
      preload: douyinStealthPreload(),
    },
  })
  try {
    // 分享页会尝试 snssdk1128:// 深链拉起 App，子框架与重定向也要一起拦
    guardExternalSchemes(win.webContents)
    let { awemeJson, routerData, html } = await loadAndProbe(win, startUrl)
    const finalUrl = win.isDestroyed() ? startUrl : win.webContents.getURL()
    if (!awemeJson) {
      const id = finalUrl.match(/\/(?:video|note|slides)\/(\d{10,})/)?.[1]
        ?? finalUrl.match(/[?&](?:modal_id|aweme_id|item_id)=(\d{10,})/)?.[1]
      if (id) {
        const retry = await loadAndProbe(win, `https://www.iesdouyin.com/share/video/${id}`)
        awemeJson = awemeJson ?? retry.awemeJson
        routerData = routerData ?? retry.routerData
        html = retry.html || html
      }
    }
    return { finalUrl, awemeJson, routerData, html }
  } finally {
    if (!win.isDestroyed()) win.destroy()
  }
}
