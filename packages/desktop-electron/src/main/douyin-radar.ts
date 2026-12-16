import { BrowserWindow, session } from "electron"
import { guardExternalSchemes } from "./window-navigation"

/**
 * 爆点雷达：按关键词在抖音搜视频，取热门几条的评论区，交回 sidecar 汇总成舆情。
 *
 * 采集边界（刻意的，别「优化」掉）：
 * - 只用老师自己登录的抖音会话，像人一样打开搜索页、作品页、往下翻评论；
 *   数据取自页面自己发出的接口响应（CDP 只读嗅探），不拼接口、不算签名。
 * - 不挂 stealth 反检测脚本、不代替老师处理验证码：遇到验证就弹出采集窗口等老师完成，
 *   完成后继续；老师关掉窗口或一直不处理才停止，把已采到的交回。
 * - 每次限量（视频数、每条评论数有上限），视频之间留间隔，单任务串行。
 */

const PC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

const SEARCH_API = /\/aweme\/v1\/web\/(general\/search\/single|search\/item)\//i
const COMMENT_API = /\/aweme\/v1\/web\/comment\/list\/(\?|$)/i
const REPLY_API = /\/aweme\/v1\/web\/comment\/list\/reply\//i

export const RADAR_LIMITS = { maxVideos: 20, maxComments: 200, defaultVideos: 10, defaultComments: 100 } as const

export interface RadarComment {
  cid: string
  text: string
  likes: number
  reply_total: number
  ip: string
  time: number
  replies: { text: string; likes: number; ip: string }[]
}

export interface RadarVideo {
  aweme_id: string
  url: string
  title: string
  author: string
  cover: string
  create_time: number
  likes: number
  comments: number
  shares: number
  collects: number
  sampled: RadarComment[]
}

export type RadarBlock = "login" | "captcha" | "empty" | "cancelled" | null

export interface RadarResult {
  keyword: string
  videos: RadarVideo[]
  blocked: RadarBlock
  started_at: number
  finished_at: number
}

// ---------------------------------------------------------------- 纯函数（单测覆盖）

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0)
const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "")

/** 搜索接口两种形态：general/search/single 的 data[].aweme_info，search/item 同名字段；也兼容 aweme_list */
export function videosFromSearch(body: string): RadarVideo[] {
  let json: { data?: unknown; aweme_list?: unknown }
  try { json = JSON.parse(body) } catch { return [] }
  const items: unknown[] = Array.isArray(json?.data)
    ? (json.data as { aweme_info?: unknown }[]).map((d) => d?.aweme_info)
    : Array.isArray(json?.aweme_list) ? (json.aweme_list as unknown[]) : []
  const out: RadarVideo[] = []
  for (const raw of items) {
    const a = raw as Record<string, any> | undefined
    const id = String(a?.aweme_id ?? "")
    if (!/^\d{8,}$/.test(id)) continue
    const st = a?.statistics ?? {}
    out.push({
      aweme_id: id,
      url: `https://www.douyin.com/video/${id}`,
      title: text(a?.desc, 200),
      author: text(a?.author?.nickname, 40),
      cover: String(a?.video?.cover?.url_list?.[0] ?? a?.video?.origin_cover?.url_list?.[0] ?? ""),
      create_time: num(a?.create_time),
      likes: num(st.digg_count),
      comments: num(st.comment_count),
      shares: num(st.share_count),
      collects: num(st.collect_count),
      sampled: [],
    })
  }
  return out
}

/**
 * 评论只留正文、点赞、IP 属地、时间：不存昵称、头像、用户 ID。
 * 纯表情 / 空评论（只有 [xx] 或图片）丢掉，对舆情没有信息量。
 */
export function commentsFromList(body: string): { awemeId: string; comments: RadarComment[] } {
  let json: { comments?: unknown }
  try { json = JSON.parse(body) } catch { return { awemeId: "", comments: [] } }
  const list = Array.isArray(json?.comments) ? (json.comments as Record<string, any>[]) : []
  const comments: RadarComment[] = []
  let awemeId = ""
  for (const c of list) {
    awemeId ||= String(c?.aweme_id ?? "")
    const t = text(c?.text, 500)
    if (!t || /^(\[[^\]]{1,8}\]\s*)+$/.test(t)) continue
    comments.push({
      cid: String(c?.cid ?? ""),
      text: t,
      likes: num(c?.digg_count),
      reply_total: num(c?.reply_comment_total),
      ip: text(c?.ip_label, 16),
      time: num(c?.create_time),
      replies: Array.isArray(c?.reply_comment)
        ? (c.reply_comment as Record<string, any>[]).map(replyOf).filter((r) => r.text)
        : [],
    })
  }
  return { awemeId, comments }
}

function replyOf(r: Record<string, any>) {
  return { text: text(r?.text, 300), likes: num(r?.digg_count), ip: text(r?.ip_label, 16) }
}

export function repliesFromList(body: string): { parentId: string; replies: RadarComment["replies"] } {
  let json: { comments?: unknown }
  try { json = JSON.parse(body) } catch { return { parentId: "", replies: [] } }
  const list = Array.isArray(json?.comments) ? (json.comments as Record<string, any>[]) : []
  const parentId = String(list[0]?.reply_id ?? "")
  return { parentId, replies: list.map(replyOf).filter((r) => r.text) }
}

const KEYWORD_STOP_PARTS = new Set([
  "怎么", "怎样", "如何", "什么", "为什么", "值不", "不值", "值得", "要不要", "好不好",
  "靠谱", "吗", "呢", "一下", "哪些", "多少", "是不是", "能不能", "可以",
])

/** 中文关键词没有空格分词：长词拆 2–4 字片段，疑问/评价类虚词不作为相关性证据 */
function keywordParts(keyword: string): string[] {
  const out = new Set<string>()
  const tokens = keyword.toLowerCase().split(/[\s,，。!！?？;；:：/\\|]+/).map((t) => t.trim()).filter(Boolean)
  for (const token of tokens) {
    if (token.length < 2) continue
    if (/^[\da-z][\da-z._-]*$/i.test(token)) {
      out.add(token)
      const digits = token.match(/\d{2,}/)?.[0]
      if (digits) out.add(digits)
      continue
    }
    if (token.length <= 4) {
      if (!KEYWORD_STOP_PARTS.has(token)) out.add(token)
      continue
    }
    for (const size of [4, 3, 2]) {
      for (let i = 0; i + size <= token.length; i += 1) {
        const part = token.slice(i, i + size)
        if (!KEYWORD_STOP_PARTS.has(part)) out.add(part)
      }
    }
  }
  // 全是「怎么/值不值」这类虚词时不过滤，免得误杀；正常关键词不会走到这里
  if (out.size === 0) for (const token of tokens) if (token.length >= 2) out.add(token)
  return [...out].sort((a, b) => b.length - a.length)
}

/** 深挖越往后抖音越会掺推荐流；标题/作者至少命中一个关键词片段才允许进入候选 */
export function videoMatchesKeyword(video: Pick<RadarVideo, "title" | "author">, keyword: string): boolean {
  const haystack = `${video.title} ${video.author}`.toLowerCase()
  return keywordParts(keyword).some((part) => haystack.includes(part))
}

/** 选题看的是讨论度：评论数权重高于点赞；没有评论的视频不选。深挖时排除已采视频 */
export function pickVideos(videos: RadarVideo[], n: number, excludeIds?: ReadonlySet<string>, keyword = ""): RadarVideo[] {
  const seen = new Set<string>()
  return videos
    .filter((v) => v.comments > 0 && !excludeIds?.has(v.aweme_id) && !seen.has(v.aweme_id) && seen.add(v.aweme_id))
    .filter((v) => !keyword || videoMatchesKeyword(v, keyword))
    .sort((a, b) => (b.comments * 5 + b.likes) - (a.comments * 5 + a.likes))
    .slice(0, n)
}

type CaptchaMarker = { display: string; visibility: string; width: number; height: number }

export function captchaBlockFromPage(input: { text: string; markers: CaptchaMarker[] }): "captcha" | null {
  const visibleMarker = input.markers.some((m) =>
    m.display !== "none" && m.visibility !== "hidden" && m.visibility !== "collapse" && m.width > 0 && m.height > 0)
  if (visibleMarker || /请完成下列验证|拖动滑块/.test(input.text)) return "captcha"
  return null
}

/** 页面是否被验证码 / 登录弹层挡住（只判断，不处理） */
const BLOCK_PROBE = `(() => {
  const html = document.body ? document.body.innerText.slice(0, 4000) : ""
  const markers = [...document.querySelectorAll('#captcha_container, .captcha_verify_container, iframe[src*="verify"]')].map((el) => {
    const s = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    return { display: s.display, visibility: s.visibility, width: r.width, height: r.height }
  })
  return (${captchaBlockFromPage.toString()})({ text: html, markers })
})()`

// 往下翻：搜索页滚整页；作品页滚评论容器（找不到就滚整页）。点「展开 N 条回复」看前几条楼中楼。
const SCROLL_PAGE = `window.scrollBy(0, Math.round(window.innerHeight * 0.9)); true`
const SCROLL_COMMENTS = `(() => {
  const list = document.querySelector('[data-e2e="comment-list"]')
  let el = list
  while (el && el !== document.body) {
    const s = getComputedStyle(el)
    if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 20) break
    el = el.parentElement
  }
  if (el && el !== document.body) el.scrollTop = el.scrollHeight
  else window.scrollBy(0, Math.round(window.innerHeight * 0.9))
  return Boolean(list)
})()`
const EXPAND_REPLIES = (n: number) => `(() => {
  const root = document.querySelector('[data-e2e="comment-list"]') || document.body
  const btns = [...root.querySelectorAll('button, span, div')]
    .filter((el) => el.children.length === 0 && /^展开\\d+条回复$/.test((el.textContent || '').trim()))
    .slice(0, ${n})
  btns.forEach((el, i) => setTimeout(() => el.click(), i * 700))
  return btns.length
})()`

// ---------------------------------------------------------------- 采集

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const jitter = (base: number) => base + Math.round(Math.random() * base * 0.6)

type RadarControl = { cancelled: boolean; win: BrowserWindow | null }

/** 采集里的等待都要能被「停止扫描」唤醒；返回 false 表示等待因取消提前结束 */
export async function sleepUnlessCancelled(ms: number, control?: RadarControl): Promise<boolean> {
  const until = Date.now() + ms
  while (!control?.cancelled) {
    const left = until - Date.now()
    if (left <= 0) return true
    await sleep(Math.min(120, left))
  }
  return false
}

type Sniffer = { on: (fn: (url: string, body: string) => void) => void; dispose: () => void }

/** 只读嗅探页面自己发出的接口响应（与 douyin.ts 同一手法） */
function sniff(win: BrowserWindow, match: RegExp): Sniffer {
  const listeners: ((url: string, body: string) => void)[] = []
  const dbg = win.webContents.debugger
  const pending = new Map<string, string>()
  const onMessage = (_e: unknown, method: string, params: any) => {
    if (method === "Network.responseReceived") {
      const url = String(params?.response?.url ?? "")
      if (match.test(url)) pending.set(String(params.requestId), url)
      return
    }
    if (method !== "Network.loadingFinished") return
    const requestId = String(params?.requestId)
    const url = pending.get(requestId)
    if (!url) return
    pending.delete(requestId)
    void dbg.sendCommand("Network.getResponseBody", { requestId })
      .then((r: { body?: string; base64Encoded?: boolean }) => {
        const body = r?.base64Encoded ? Buffer.from(r.body ?? "", "base64").toString("utf8") : (r?.body ?? "")
        if (body) for (const fn of listeners) fn(url, body)
      })
      .catch(() => { /* 响应体已释放 */ })
  }
  try {
    dbg.attach("1.3")
    void dbg.sendCommand("Network.enable").catch(() => {})
    dbg.on("message", onMessage)
  } catch { /* 已被占用：拿不到数据，按空结果处理 */ }
  return {
    on: (fn) => listeners.push(fn),
    dispose: () => {
      dbg.removeListener("message", onMessage)
      try { dbg.detach() } catch { /* not attached */ }
    },
  }
}

async function exec<T>(win: BrowserWindow, js: string): Promise<T | null> {
  if (win.isDestroyed()) return null
  try { return (await win.webContents.executeJavaScript(js)) as T } catch { return null }
}

async function load(win: BrowserWindow, url: string, control?: RadarControl) {
  // douyin.com 有长连接，loadURL 可能迟迟不 resolve：12s 后放行；停止扫描时立即放行
  await Promise.race([win.loadURL(url).catch(() => {}), sleepUnlessCancelled(12_000, control)])
}

const CAPTCHA_WAIT_TIMEOUT_MS = 10 * 60_000
const MAX_CAPTCHA_RESUMES = 2

async function waitForCaptchaClear(win: BrowserWindow, control: RadarControl): Promise<{ solved: boolean; waited: number }> {
  const started = Date.now()
  const deadline = started + CAPTCHA_WAIT_TIMEOUT_MS
  win.setTitle("抖音 · 完成安全验证后会自动继续，请勿关闭")
  win.show()
  win.focus()
  let clearReads = 0
  while (Date.now() < deadline && !control.cancelled) {
    if (!(await sleepUnlessCancelled(900, control))) break
    if (win.isDestroyed()) return { solved: false, waited: Date.now() - started }
    if ((await exec<string>(win, BLOCK_PROBE)) === "captcha") {
      clearReads = 0
      continue
    }
    clearReads += 1
    if (clearReads >= 2) {
      const waited = Date.now() - started
      if (!win.isDestroyed()) win.hide()
      return { solved: true, waited }
    }
  }
  return { solved: false, waited: Date.now() - started }
}

export function createDouyinRadar(options: { partition: string }) {
  const { partition } = options
  let activeRun: RadarControl | null = null
  let loginWindow: BrowserWindow | null = null

  async function loggedIn() {
    const cookies = await session.fromPartition(partition).cookies.get({ domain: "douyin.com" }).catch(() => [])
    return cookies.some((c) => (c.name === "sessionid_ss" || c.name === "sessionid") && c.value)
  }

  /** 可见的抖音窗口：老师自己登录 / 完成验证，不做任何代填 */
  function openDouyin() {
    if (loginWindow && !loginWindow.isDestroyed()) {
      loginWindow.show()
      loginWindow.focus()
      return { opened: true }
    }
    loginWindow = new BrowserWindow({
      width: 1180,
      height: 820,
      title: "抖音 · 登录或完成验证后关闭此窗口",
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true },
    })
    loginWindow.webContents.setUserAgent(PC_UA)
    guardExternalSchemes(loginWindow.webContents)
    loginWindow.on("closed", () => { loginWindow = null })
    void loginWindow.loadURL("https://www.douyin.com/").catch(() => {})
    return { opened: true }
  }

  async function run(input: { keyword: string; maxVideos?: number; maxComments?: number; excludeIds?: string[] }): Promise<RadarResult> {
    const keyword = String(input.keyword || "").trim().slice(0, 40)
    if (!keyword) throw new Error("请输入关键词")
    const maxVideos = Math.min(Math.max(1, Math.round(input.maxVideos || RADAR_LIMITS.defaultVideos)), RADAR_LIMITS.maxVideos)
    const maxComments = Math.min(Math.max(10, Math.round(input.maxComments || RADAR_LIMITS.defaultComments)), RADAR_LIMITS.maxComments)
    const excludeIds = new Set((Array.isArray(input.excludeIds) ? input.excludeIds : []).filter((id) => /^\d{8,}$/.test(String(id))).slice(0, 500))
    if (activeRun) throw new Error("已有一个爆点雷达任务在采集，请等它完成")
    if (!(await loggedIn())) {
      openDouyin()
      throw new Error("需要先登录抖音：已弹出抖音窗口，请扫码登录后再试")
    }
    const control: RadarControl = { cancelled: false, win: null }
    activeRun = control
    const started_at = Date.now()
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    })
    control.win = win
    win.webContents.setUserAgent(PC_UA)
    win.webContents.setAudioMuted(true)
    guardExternalSchemes(win.webContents)
    let blocked: RadarBlock = null
    let captchaResumes = 0
    const picked: RadarVideo[] = []
    const resumeAfterCaptcha = async () => {
      captchaResumes += 1
      if (captchaResumes > MAX_CAPTCHA_RESUMES) return { solved: false, waited: 0 }
      return waitForCaptchaClear(win, control)
    }
    try {
      // 1) 搜索页：翻到候选足够（目标数的 3 倍）或翻不出新结果为止
      const found: RadarVideo[] = []
      const s1 = sniff(win, SEARCH_API)
      s1.on((_url, body) => { found.push(...videosFromSearch(body)) })
      await load(win, `https://www.douyin.com/search/${encodeURIComponent(keyword)}?type=video`, control)
      let last = -1
      let idle = 0
      let deadline = Date.now() + 45_000
      // 首次扫描保持宽召回（搜到「卖房/看房」这类语义相关但无逐字命中的视频也保留）；
      // 只有深挖明确传了 excludeIds 时才启用关键词过滤，挡住抖音深层结果里的推荐流跑题视频。
      const relevanceKeyword = Array.isArray(input.excludeIds) ? keyword : ""
      const eligibleCount = () => pickVideos(found, maxVideos * 3, excludeIds, relevanceKeyword).length
      const uniqueFoundCount = () => new Set(found.map((v) => v.aweme_id)).size
      while (!control.cancelled && Date.now() < deadline && eligibleCount() < maxVideos * 3 && idle < 4) {
        if (!(await sleepUnlessCancelled(jitter(1500), control))) break
        if ((await exec<string>(win, BLOCK_PROBE)) === "captcha") {
          const resumed = await resumeAfterCaptcha()
          if (!resumed.solved) { blocked = "captcha"; break }
          deadline += resumed.waited
          idle = 0
          continue
        }
        await exec(win, SCROLL_PAGE)
        // 深挖会排除老视频：进度看“翻出了新的唯一视频”，否则前几条都是已采视频时会误判成没有进展
        const unique = uniqueFoundCount()
        idle = unique === last ? idle + 1 : 0
        last = unique
      }
      s1.dispose()
      picked.push(...pickVideos(found, maxVideos, excludeIds, relevanceKeyword))
      if (control.cancelled) blocked = "cancelled"
      else if (!blocked && picked.length === 0) blocked = "empty"

      // 2) 逐条作品页：首屏评论 + 往下翻 + 展开前几条楼中楼
      for (const [i, video] of picked.entries()) {
        if (blocked || control.cancelled || win.isDestroyed()) break
        if (i > 0 && !(await sleepUnlessCancelled(jitter(3000), control))) break
        const byCid = new Map<string, RadarComment>()
        const orphanReplies = new Map<string, RadarComment["replies"]>()
        const s2 = sniff(win, /\/aweme\/v1\/web\/comment\/list\//i)
        s2.on((url, body) => {
          if (REPLY_API.test(url)) {
            const { parentId, replies } = repliesFromList(body)
            const parent = byCid.get(parentId)
            if (parent) parent.replies = mergeReplies(parent.replies, replies)
            else if (parentId) orphanReplies.set(parentId, replies)
            return
          }
          if (!COMMENT_API.test(url)) return
          const { awemeId, comments } = commentsFromList(body)
          if (awemeId && awemeId !== video.aweme_id) return
          for (const c of comments) if (!byCid.has(c.cid)) byCid.set(c.cid, c)
        })
        await load(win, video.url, control)
        let lastN = -1
        let still = 0
        let until = Date.now() + 40_000
        let expanded = false
        while (!control.cancelled && Date.now() < until && byCid.size < maxComments && still < 4) {
          if (!(await sleepUnlessCancelled(jitter(1800), control))) break
          if ((await exec<string>(win, BLOCK_PROBE)) === "captcha") {
            const resumed = await resumeAfterCaptcha()
            if (!resumed.solved) { blocked = "captcha"; break }
            until += resumed.waited
            still = 0
            continue
          }
          await exec(win, SCROLL_COMMENTS)
          if (!expanded && byCid.size > 0) {
            expanded = true
            await exec(win, EXPAND_REPLIES(5))
          }
          still = byCid.size === lastN ? still + 1 : 0
          lastN = byCid.size
        }
        if (expanded) await sleepUnlessCancelled(2500, control) // 等楼中楼响应回来；停止时不再等
        s2.dispose()
        for (const [cid, replies] of orphanReplies) {
          const parent = byCid.get(cid)
          if (parent) parent.replies = mergeReplies(parent.replies, replies)
        }
        video.sampled = [...byCid.values()].slice(0, maxComments)
        // 一条都没拿到且评论数不为 0：多半是评论区要求登录 / 被风控，不再往下打
        if (!blocked && video.sampled.length === 0 && i === 0 && !(await loggedIn())) blocked = "login"
      }
    } finally {
      if (activeRun === control) activeRun = null
      if (control.cancelled) blocked = "cancelled"
      if (!win.isDestroyed()) {
        if (blocked === "captcha") {
          win.setTitle("抖音 · 本次扫描已停止，可完成验证后重新扫描")
          win.show()
          win.focus()
          loginWindow = win
          win.once("closed", () => { if (loginWindow === win) loginWindow = null })
        } else {
          win.destroy()
        }
      }
    }
    if (blocked === "login") openDouyin()
    return { keyword, videos: picked, blocked, started_at, finished_at: Date.now() }
  }

  function stop() {
    if (!activeRun) return { stopped: false }
    activeRun.cancelled = true
    // 停止是用户明确动作：立刻关掉采集/验证窗口，循环最迟百余毫秒内随取消令牌退出。
    if (activeRun.win && !activeRun.win.isDestroyed()) activeRun.win.destroy()
    return { stopped: true }
  }

  return {
    run,
    openDouyin,
    stop,
    dispose() {
      stop()
      if (loginWindow && !loginWindow.isDestroyed()) loginWindow.destroy()
      loginWindow = null
    },
  }
}

function mergeReplies(a: RadarComment["replies"], b: RadarComment["replies"]) {
  const seen = new Set(a.map((r) => r.text))
  return [...a, ...b.filter((r) => !seen.has(r.text) && seen.add(r.text))].slice(0, 20)
}
