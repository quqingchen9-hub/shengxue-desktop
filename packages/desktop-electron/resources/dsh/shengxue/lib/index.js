// 升学助手 · DSH 服务端插件
//
//  - 升学账号：登录 / 注册（注册即开通一级代理）走后端 /agent/auth/*，桌面令牌存进 DSH 凭据库 SHENGXUE_TOKEN，
//    同一把令牌既是「升学平台模型」路由（cordis.patch.yml 的 llm-pi-ai/shengxue）的 API Key，也是业务工具的 Bearer；
//  - 业务工具：学员、建档录分、推荐、志愿表、体检、AI 志愿报告，调用后端 /agent/* 网关；写入类工具走 DSH 审批；
//  - RPC：前端经 /api/shengxueAccount/<method> 读账号与额度、登录、注册、退出。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Remote, RemoteError, bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { markOfflineCurrentPlans, writeWorkspacePlan } from './workspace-plan-archive.js';
import { MAX_RADAR_VIDEOS_PER_RECORD, mergeRadarVideos, normalizeRadarResult, radarCoveredVideoIds, radarDigest, radarListItem, radarStats, radarStoreFile, readRadarStore, writeRadarStore } from './douyin-radar.js';

export const name = 'shengxue-shengxue';
export const inject = ['credentials', 'agents'];

const TOKEN_REF = credentialRef('SHENGXUE_TOKEN');
// 学员登录态（用户资料 + refresh token，JSON）：与老师令牌同一个本地凭据库，重启后用它换新令牌恢复会话；
// 退出登录 / 令牌失效时清掉。access token 仍走 SHENGXUE_TOKEN（模型代理与业务请求共用）。
const STUDENT_REF = credentialRef('SHENGXUE_STUDENT_SESSION');
/** 这些错误码说明 refresh token 本身已失效（过期 / 被吊销 / 账号停用），不是临时故障 */
const STUDENT_AUTH_DEAD = [20003, 20004, 20006, 20008];
const DEFAULT_API_BASE = 'http://127.0.0.1:8093';

const MARKDOWN_PREVIEW_LIMIT = 2 * 1024 * 1024;
const isWorkspacePathSegment = (value) =>
  typeof value === 'string' && value.length > 0 && !value.startsWith('.') && !/[\\/:\0]/.test(value);
const isMarkdownFile = (name) => /\.(?:md|markdown)$/i.test(name);

function apiBase() {
  return (process.env.SHENGXUE_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, '').replace(/\/agent$/, '');
}

function accountFile() {
  return path.join(process.env.DSH_HOME, 'shengxue-account.json');
}

function readAccount() {
  try {
    return JSON.parse(fs.readFileSync(accountFile(), 'utf8'));
  } catch {
    return null;
  }
}

function writeAccount(value) {
  if (value === null) {
    fs.rmSync(accountFile(), { force: true });
    return;
  }
  fs.writeFileSync(accountFile(), JSON.stringify(value, null, 2), { mode: 0o600 });
}

// 桌面端少量 UI 偏好不能依赖 localStorage：DSH 开发/运行时端口会变化，
// Chromium 会按 origin 隔离存储。这里按 DSH_HOME 持久化，键仍由调用方带上账号隔离前缀。
function uiPreferencesFile() {
  return path.join(process.env.DSH_HOME, 'shengxue-ui-preferences.json');
}

function readUiPreferences() {
  try {
    const value = JSON.parse(fs.readFileSync(uiPreferencesFile(), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function writeUiPreferences(value) {
  const destination = uiPreferencesFile();
  const pending = `${destination}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(pending, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(pending, destination);
  } finally {
    fs.rmSync(pending, { force: true });
  }
}

function assertUiPreferenceKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9:_-]{1,120}$/.test(key)) throw badRequest('无效的偏好键');
  return key;
}

// ---------------------------------------------------------------- 文案提取与改写记录持久化

const ALLOWED_COVER_HOSTS = ['douyinpic.com', 'byteimg.com', 'douyin.com', 'iesdouyin.com', 'zjcdn.com', 'snssdk.com'];
const MAX_DOUYIN_RECORDS = 200;
const MAX_COVER_BYTES = 800 * 1024;

function douyinRootDir() {
  return path.join(process.env.DSH_HOME, 'douyin-copy');
}

function douyinStoreFile() {
  const account = readAccount();
  const key = account?.tenant?.id && account?.admin?.id
    ? `records-${account.tenant.id}-${account.admin.id}.json`
    : 'records-default.json';
  return path.join(douyinRootDir(), key);
}

/** 当前登录账号的隔离键（tenant-admin），未登录返回空串 */
function accountKey() {
  const account = readAccount();
  return account?.tenant?.id && account?.admin?.id ? `${account.tenant.id}-${account.admin.id}` : '';
}

/** 向宿主主进程发消息（只在 owned sidecar 里产生，渲染层不可伪造）；宿主已退出时静默 */
function sendHost(message) {
  if (process.connected) {
    try { process.send?.(message, () => {}); } catch { /* 宿主已退出 */ }
  }
}

const hostRequests = new Map();
let hostRequestSeq = 0;
let hostRequestListening = false;

function listenHostResponses() {
  if (hostRequestListening) return;
  hostRequestListening = true;
  process.on('message', (message) => {
    if (!message || typeof message !== 'object' || message.type !== 'shengxue:host-response') return;
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    const pending = hostRequests.get(requestId);
    if (!pending) return;
    hostRequests.delete(requestId);
    clearTimeout(pending.timer);
    if (typeof message.error === 'string' && message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  });
}

function requestHost(action, payload, timeoutMs = 15000) {
  if (!process.connected || typeof process.send !== 'function') {
    return Promise.reject(new Error('桌面宿主连接不可用，请重启升学助手后再试'));
  }
  listenHostResponses();
  const requestId = `${process.pid}:${Date.now()}:${++hostRequestSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      hostRequests.delete(requestId);
      reject(new Error('桌面宿主处理超时，请重试'));
    }, timeoutMs);
    const fail = (error) => {
      if (!hostRequests.delete(requestId)) return;
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    hostRequests.set(requestId, { resolve, reject, timer });
    try {
      process.send({ type: 'shengxue:host-request', requestId, action, payload }, (error) => {
        if (error) fail(error);
      });
    } catch (error) {
      fail(error);
    }
  });
}

/** 专家插件状态；null 表示不可用/登出 */
function publishExpertPlugins(state) {
  sendHost({ type: 'shengxue:expert-plugins', state });
}

/** 当前登录角色（宿主据此切 Dock / 窗口图标）：'student' 学员会话，'expert' 其余（老师或未登录，默认专家版） */
function publishRole(student) {
  sendHost({ type: 'shengxue:role', role: student ? 'student' : 'expert' });
}

const EXPERT_PLUGIN_KEYS = ['students', 'copywriting', 'radar'];

function readDouyinStore(file = douyinStoreFile()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw)) return { migratedSessions: false, records: raw };
    if (raw && typeof raw === 'object' && Array.isArray(raw.records)) {
      return { migratedSessions: Boolean(raw.migratedSessions), records: raw.records };
    }
  } catch { /* empty or first run */ }
  return { migratedSessions: false, records: [] };
}

function writeDouyinStore(store, file = douyinStoreFile()) {
  const dir = douyinRootDir();
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = {
    migratedSessions: Boolean(store.migratedSessions),
    records: (store.records || []).slice(0, MAX_DOUYIN_RECORDS),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function isAllowedCoverUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_COVER_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function sniffImageMime(buf, headerType) {
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  const clean = String(headerType || '').split(';')[0].trim().toLowerCase();
  return clean.startsWith('image/') ? clean : '';
}

async function cacheDouyinCover(recordId, coverUrl) {
  if (!coverUrl || !isAllowedCoverUrl(coverUrl)) return null;
  const safeId = String(recordId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  if (!safeId) return null;
  try {
    const res = await fetch(coverUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Referer: 'https://www.douyin.com/',
      },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    const ab = await res.arrayBuffer();
    if (!ab.byteLength || ab.byteLength > MAX_COVER_BYTES) return null;
    const buf = Buffer.from(ab);
    const mime = sniffImageMime(buf, res.headers.get('content-type'));
    if (!mime) return null;
    const coversDir = path.join(douyinRootDir(), 'covers');
    fs.mkdirSync(coversDir, { recursive: true });
    const filename = `${safeId}.bin`;
    fs.writeFileSync(path.join(coversDir, filename), buf, { mode: 0o600 });
    return { cover_file: filename, cover_mime: mime };
  } catch {
    return null;
  }
}

function hydrateDouyinRecord(rec) {
  let cover_data = '';
  if (rec.cover_file && rec.cover_mime) {
    try {
      const p = path.join(douyinRootDir(), 'covers', path.basename(rec.cover_file));
      const buf = fs.readFileSync(p);
      if (buf.length > 0 && buf.length <= MAX_COVER_BYTES) {
        cover_data = `data:${rec.cover_mime};base64,${buf.toString('base64')}`;
      }
    } catch { /* missing cached cover falls back to rec.cover */ }
  }
  const publicFields = { ...rec };
  delete publicFields.cover_file;
  delete publicFields.cover_mime;
  delete publicFields.session_seq;
  return { ...publicFields, cover_data };
}

function firstDouyinHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const m = raw.match(/https?:\/\/[^\s"'<>]+/i);
  if (!m) return '';
  const cleaned = m[0].replace(/[。，；！？」』】)）]+$/, '');
  try {
    const host = new URL(cleaned).hostname.toLowerCase();
    if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')) {
      return cleaned;
    }
  } catch { /* ignore */ }
  return '';
}

function findAwemeInJson(obj, depth = 0) {
  if (depth > 10 || !obj || typeof obj !== 'object') return null;
  if (obj.aweme_detail && typeof obj.aweme_detail === 'object') return obj.aweme_detail;
  if (obj.awemeId || obj.aweme_id) return obj;
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      const hit = findAwemeInJson(val, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function pickUrlFromList(list) {
  if (!Array.isArray(list)) return '';
  const valid = list.filter((u) => typeof u === 'string' && u.startsWith('http'));
  return valid.length ? valid[valid.length - 1] : '';
}

export function deriveDouyinMeta({ link = '', final_url = '', aweme_json = '', router_data = '', res = {} }) {
  let aweme = null;
  for (const rawJson of [aweme_json, router_data]) {
    if (typeof rawJson !== 'string' || !rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson.startsWith('%7B') ? decodeURIComponent(rawJson) : rawJson);
      aweme = findAwemeInJson(parsed);
      if (aweme) break;
    } catch { /* ignore */ }
  }
  const candidates = [final_url, link].filter((s) => typeof s === 'string' && s);
  let kind = 'video';
  let parsedId = '';
  for (const src of candidates) {
    const pathHit = src.match(/\/(slides|note|video)\/(\d{10,})/);
    if (pathHit) {
      kind = pathHit[1];
      parsedId = pathHit[2];
      break;
    }
    const shareHit = src.match(/\/share\/(slides|note|video)\/(\d{10,})/);
    if (shareHit) {
      kind = shareHit[1];
      parsedId = shareHit[2];
      break;
    }
    const qHit = src.match(/[?&](?:modal_id|aweme_id|video_id|note_id|modalId|item_id)=(\d{10,})/);
    if (qHit) {
      parsedId = qHit[1];
      break;
    }
  }
  const awemeId = String(res?.aweme_id || aweme?.aweme_id || aweme?.awemeId || parsedId || '').trim();
  const videoUrl = String(res?.video_url || '').trim()
    || (awemeId ? `https://www.douyin.com/${kind}/${awemeId}` : (firstDouyinHttpUrl(final_url) || firstDouyinHttpUrl(link)));
  let cover = String(res?.cover || '').trim();
  if (!cover && aweme) {
    const v = aweme.video || {};
    for (const k of ['cover', 'origin_cover', 'dynamic_cover', 'originCover', 'dynamicCover']) {
      const entry = v[k];
      cover = pickUrlFromList(entry?.url_list || entry?.urlList || (typeof entry === 'string' ? [entry] : null));
      if (cover) break;
    }
    if (!cover && Array.isArray(aweme.images) && aweme.images[0]) {
      cover = pickUrlFromList(aweme.images[0].url_list || aweme.images[0].urlList);
    }
  }
  return { aweme_id: awemeId, video_url: videoUrl, cover };
}

export function buildDouyinRewritePrompt({ title = '', transcript = '', persona = '', cta = '' }) {
  const text = transcript.length > 6000 ? `${transcript.slice(0, 6000)}\n（后文略）` : transcript;
  const me = String(persona || '').trim() || '我';
  const ending = String(cta || '').trim() || '沿用原文的互动方式，仅替换称呼';
  return {
    system: '你是一位资深短视频口播文案改写师。只输出可直接放进提词器照着念的简体中文口播逐字稿正文，按说话停顿自然分段（每段 2~3 句话，空行隔开），严禁输出标题、时间戳、括号标注、前言或任何解释说明。',
    prompt: `请将下方的视频语音转写稿，**二创改写**成一份适合真人翻拍、可直接放进提词器照着念的简体中文口播逐字稿。

### 账号设定（请自然融入正文）
- 我的自称：${me}
- 结尾引导：${ending}

### 改写要求
1. **结合上下文纠错**：先通读理解原意，修正语音转写导致的同音错别字和语病（如"往上投递"实为"网上投递"、"不路的忘记"实为"补录的旺季"），统一输出为简体中文。
2. **深度同义改写（去重）**：完整保留原文的核心观点、事实、时间节点和因果逻辑，但必须**重新组织语言**（改写比例 60% 左右）。换一种开头切入方式，打乱并重组句式，用更地道的日常口语替换原词，避免与原文逐字雷同。
3. **严守受众与真实感**：保持原文的说话对象（如对家长说就全程对家长说），严禁编造原文没有的事实、数据或结论。
4. **自然替换人设与结尾**：把原文中原作者的自称、品牌词或引导语，无缝替换为上方【账号设定】里的内容，不要留下原作者的痕迹。
5. **去 AI 味**：像朋友面对面聊天一样顺口，长短句结合，方便换气。**严禁**使用浮夸的营销号词汇（如"直接拉满"、"冲offer"、"干货满满"、"防走丢"、"绝绝子"等），克制使用感叹号。
6. **纯净输出**：直接输出最终的逐字稿正文，按说话停顿自然分段（每段 2~3 句话，空行隔开）。绝对不要输出标题、时间戳、括号标注或任何解释说明。
7. **字数死锁（严禁注水）**：改写后的总字数必须与原文基本持平（允许浮动范围 ±10% 以内），绝不允许为了"改写"而强行扩写凑字数、加废话铺垫。
8. **强制保留互动引导**：当【结尾引导】是「沿用原文的互动方式…」（即用户未填写）时，若原文结尾包含点赞、收藏、评论区扣字（如"留1"）等互动话术，**必须完整保留其互动动作**（可把动作自然融进结尾句），绝不允许删掉或改成"别错过机会"之类的虚话。
9. **保持短视频干脆节奏**：短句为主，多用句号少用废话过渡；严禁使用"啦"、"呀"、"哦"等软绵绵的语气词削弱紧迫感。

### 参考范例
【设定】我的自称：我 ｜ 结尾引导：（未填写，沿用原文互动方式）
【原文】
11月5号开始不要再催孩子考公务员考事业编了
国家开始帮扶大学生就业了
现在出了一个新的政策
家里边有大学生的直接去登陆
24365大学生就业服务平台就行
登记好孩子的个人信息
14个工作日之内
就会有工作人员来联系孩子了
不管咱家孩子学的是什么专业
都能够匹配到合适的岗位
只要是26-28年毕业的大学生
都能够享受到这次国家提供的福利政策
抓紧时间报名
还不知道去哪报名的评论区留言数字1

【输出】
家里有大学生的家长注意了，从11月5号起，真别光盯着让孩子考公考编了，国家刚出了帮扶大学生就业的新政策。

只要孩子是26到28年毕业的，不管学什么专业，直接上"24365大学生就业服务平台"，把个人信息登记好。

提交完14个工作日内，就会有工作人员主动联系，按专业帮孩子匹配合适的岗位。

趁现在赶紧去登记，还不知道入口在哪的，评论区打个"1"，我告诉你怎么报。

---

### 待处理内容
视频标题：${title || '未命名作品'}
转写原文：
${text}`,
  };
}

// ---------------------------------------------------------------- 文书生成（自荐信）
// 提示词与平台 QjStatementService 的 statement-v2 / statement-polish-v2 保持一致；
// 记录只存本机 DSH_HOME/statement-copy/records-{租户}-{管理员}.json，不写学员账号。

const MAX_STATEMENT_RECORDS = 200;

const STATEMENT_STYLES = [
  { key: 'rigorous', label: '厚重求实', description: '清华 / 上交 / 科大' },
  { key: 'thoughtful', label: '兼容思辨', description: '北大 / 复旦 / 南大' },
  { key: 'innovative', label: '求是创新', description: '浙大 / 哈工大' },
];
const STATEMENT_STYLE_GUIDES = {
  rigorous: '语言凝练克制、逻辑严密、重实证与数理/工程思维。少用形容词和抒情句，多用“发现问题—分析逻辑—解决路径”的务实口吻，体现踏实严谨的治学态度。',
  thoughtful: '语言温润儒雅、富有思辨性与人文底蕴。注重展现独立思考、跨学科视野和对学科本质的追问，句式张弛有度，体现自由探索的学术气质。',
  innovative: '语言明快笃定、兼具扎实功底与前沿视野。突出对现实痛点的洞察、动手实践能力与面向国家/产业需求的创新意识，体现知行合一的进取精神。',
};
const STATEMENT_WORD_COUNTS = [800, 1000, 1200, 1500];
const STATEMENT_POLISH_MODES = {
  academic: '将口语化、泛泛而谈的表述升级为精准、凝练的书面学术语言；强化句间因果与递进逻辑，突出专业思维与问题意识，但切忌生僻词堆砌导致晦涩难懂。',
  patriotic: '将个人专业兴趣与国家基础学科发展、科技自立自强或社会现实需求自然衔接；用“小切口见大格局”的方式体现青年担当，严禁喊口号、贴政治标签或生硬拔高。',
  condense: '将原文篇幅压缩 20%~30%；果断删除冗余修饰语、重复表达、空洞铺垫和车轱辘话，做到句句有信息量，同时完整保留所有事实、数据和核心观点。',
  expand: '将原文篇幅适度扩充 25%~40%；严禁编造新经历，只能基于原文已有事实，向下深挖“当时的思考过程、分析问题的视角、克服困难的心态变化，以及该经历对理解目标专业的启发”。',
};
const STATEMENT_POLISH_LABELS = { academic: '学术底蕴', patriotic: '家国情怀', condense: '精简紧凑', expand: '丰富细节' };

// 底层防 AI 味引擎：拼在所有场景 System Prompt 最末尾（近因效应摁住弱模型），与 QjStatementService::BASE_RULES_V3 一致
const BASE_RULES_V3 = `【系统级绝对红线（违背任意一条即判定不合格）】
1. 事实零编造：
   - 严禁虚构用户未提供的任何奖项名称、比赛级别、名次、科研课题、论文、专利、社团职务、具体时间、成绩排名、分数或高校招生政策。
   - 若某字段为“未提供”，严禁使用“[请在此填写...]”、“（此处补充...）”等占位符，也严禁编造；请自然跳过该维度，将篇幅合理分配给已有素材和思维过程。
2. 强力去 AI 味黑名单（以下词汇与句式在正文中出现次数必须为 0）：
   - 禁用开头词：“自幼酷爱”、“从小就对……产生浓厚兴趣”、“每当我仰望星空”、“随着时代的发展”、“在当今社会”。
   - 禁用浮夸词：“怀揣着”、“星辰大海”、“心驰神往”、“熠熠生辉”、“光辉历程”、“不负韶华”、“添砖加瓦”、“浓墨重彩”、“一粒种子”、“埋下了……的种子”、“深深的烙印”。
   - 禁用 AI 过渡与总结词：“综上所述”、“总而言之”、“值得一提的是”、“不可否认的是”、“不仅……更……（全文最多用1次）”、“这不仅让我……还让我……”。
3. 句式与节奏控制（打破机器腔）：
   - 严禁连续堆砌 3 个及以上的四字成语或空洞排比句。
   - 少用抽象形容词（如“非常努力”、“极其热爱”、“深刻体会”），必须用具体动作、思考过程、遇到的具体卡点来代替情绪表达。
   - 长短句交替，每段控制在 3~5 句话以内，避免出现超过 250 字的密集群段。
4. 纯净格式输出：
   - 只输出可直接提交/朗读的最终正文，严禁输出任何 Markdown 符号（如 **、#、-、\`）、小标题（除非场景明确要求）、字数统计、写作说明或修改建议。
5. 严禁“AI 辩证句式”与“议论文式总结”（极重要）：
   - 全文严格限制使用“不是……而是……”、“不仅……而且/也……”、“没有……反而……”这类工整的递进/转折句式（每种句式全文最多只能出现 1 次）。
   - 严禁在讲完一个事例后，紧跟着写“这充分说明了……”、“这些细节让我确信……”、“这体现了她……的优秀品质”这类生硬的阅读理解式总结。说完事实，用一句自然的大白话收尾即可。
   - 严禁通过贬低其他同学（如“多数同学只知道……只有他……”）来衬托主角。
6. 素材极少时的兜底规则（严防胡编）：
   - 如果用户只提供了简短的关键词（如只写了“爱思考、有合作意识”），绝对禁止自行编造具体的课堂对话、实验数据（如“调整了10%”）或具体考试场次！宁可写得简短、克制、偏概括，也绝不能编造假故事。`;

function statementRootDir() {
  return path.join(process.env.DSH_HOME, 'statement-copy');
}
function statementStoreFile(student) {
  const sid = Number(student?.user?.id);
  if (sid > 0) return path.join(statementRootDir(), `records-student-${sid}.json`);
  const account = readAccount();
  const key = account?.tenant?.id && account?.admin?.id
    ? `records-${account.tenant.id}-${account.admin.id}.json`
    : 'records-default.json';
  return path.join(statementRootDir(), key);
}
function readStatementStore(file = statementStoreFile()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw)) return { records: raw };
    if (raw && typeof raw === 'object' && Array.isArray(raw.records)) return { records: raw.records };
  } catch { /* empty or first run */ }
  return { records: [] };
}
function writeStatementStore(store, file = statementStoreFile()) {
  fs.mkdirSync(statementRootDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ records: (store.records || []).slice(0, MAX_STATEMENT_RECORDS) }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}


function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statementWatermark(student) {
  if (student?.user) {
    const u = student.user;
    const who = String(u.nickname || u.name || u.phone || (u.id ? `学员 ${u.id}` : '学员')).trim();
    return `升学助手 · ${who}`;
  }
  const account = readAccount();
  const admin = account?.admin || {};
  const tenant = account?.tenant || {};
  const who = String((admin.real_name && admin.real_name !== '主账号' ? admin.real_name : '') || admin.username || (admin.id ? `账号 ${admin.id}` : '升学用户')).trim();
  const org = String(tenant.name || '').trim();
  return `升学助手 · ${who}${org ? ` · ${org}` : ''}`;
}

function statementPrintHtml(rec, watermark) {
  const content = String(rec.content || '').trim();
  const asciiRatio = content ? ((content.match(/[\x00-\x7F]/g) || []).length / content.length) : 0;
  const latin = asciiRatio > 0.62;
  const paragraphs = content.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean)
    .map((part) => `<p>${escapeHtml(part).replace(/\n/g, '<br>')}</p>`).join('\n');
  const wm = escapeHtml(watermark || '');
  const wmLine = Array(4).fill(wm).join('<span class="wm-gap"></span>');
  const wmRows = wm ? Array.from({ length: 10 }, () => `<div class="wm-row">${wmLine}</div>`).join('\n') : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${escapeHtml(rec.title || '文书')}</title>
<style>
@page { size: A4; margin: 22mm 20mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  color: #20242a;
  font-family: "Songti SC", "Noto Serif CJK SC", "SimSun", serif;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.watermark {
  position: fixed;
  inset: -24% -38%;
  z-index: 0;
  transform: rotate(-28deg);
  display: flex;
  flex-direction: column;
  justify-content: space-around;
  pointer-events: none;
  user-select: none;
  color: #667085;
  opacity: .105;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 19px;
  font-weight: 500;
  line-height: 3.8;
  white-space: nowrap;
}
.wm-row { text-align: center; letter-spacing: .08em; }
.wm-gap { display: inline-block; width: 5em; }
.document { position: relative; z-index: 1; }
.doc-title { margin: 0 0 4mm; text-align: center; font-size: 17pt; line-height: 1.45; font-weight: 600; }
.doc-meta { margin: 0 0 10mm; text-align: center; color: #8a8f98; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 8.5pt; }
.content { font-size: 12.3pt; line-height: 1.9; text-align: justify; }
.content p { margin: 0 0 1.05em; text-indent: 2em; }
.content.latin p { text-indent: 0; }
</style>
</head>
<body>
${wmRows ? `<div class="watermark" aria-hidden="true">${wmRows}</div>` : ''}
<main class="document">
  <h1 class="doc-title">${escapeHtml(rec.title || '文书')}</h1>
  <div class="doc-meta">${escapeHtml(rec.type_label || '')}</div>
  <section class="content${latin ? ' latin' : ''}">${paragraphs}</section>
</main>
</body>
</html>`;
}

/**
 * 精修范围解析（纯函数）：
 * - 对象 {start,end,text}：区间必须落在正文内且 text 与该区间逐字一致（防过期选区）；
 * - 旧字符串：非空时必须在正文出现且唯一（多处命中视为歧义，拒绝代客猜测）；
 * - 未传 / 空串：返回 undefined，表示精修全文。
 * 返回 {start,end,text} 供调用方用 slice 精确替换，而不是 replace（后者会命中第一处相同文本）。
 */
export function statementSelection(original, selection) {
  const content = String(original || '');
  if (selection && typeof selection === 'object') {
    const { start, end, text } = selection;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start
      || end > content.length || typeof text !== 'string' || !text.trim() || content.slice(start, end) !== text) {
      throw badRequest('选中的段落与已保存正文不一致，请重新选择');
    }
    return { start, end, text };
  }
  if (typeof selection === 'string' && selection.trim()) {
    const first = content.indexOf(selection);
    if (first < 0 || content.lastIndexOf(selection) !== first) {
      throw badRequest('选中的段落与已保存正文不一致，请重新选择');
    }
    return { start: first, end: first + selection.length, text: selection };
  }
  return undefined;
}

export function buildStatementPrompt(input = {}) {
  const missing = '（用户未提供，请勿编造）';
  const v = (s) => { const t = String(s ?? '').trim(); return t || missing; };
  const school = String(input.target_school || '').trim();
  const major = String(input.target_major || '').trim();
  const styleLabel = STATEMENT_STYLES.find((s) => s.key === input.school_style)?.label || String(input.school_style || '');
  const styleGuide = STATEMENT_STYLE_GUIDES[input.school_style] || '';
  return {
    system: '你是资深高校强基计划与综合评价文书专家，熟悉国内顶尖高校招生官的审阅标准。你的任务是根据学生提供的真实素材，撰写一篇真诚、克制、有学科深度、可直接提交的自荐信正文。\n\n【铁律与红线】\n1. 绝对忠于事实：严禁编造用户未提供的任何奖项、比赛名称、名次、科研项目、论文、社团职务、具体时间、成绩排名或高校招生政策。\n2. 缺失字段处理：当某些经历字段为「未提供」时，严禁使用“[请在此填写...]”这类破坏阅读感的括号占位符，也严禁编造经历；请自然过渡，将笔墨重点放在学生对学科的认知、思维方式、学习态度与未来规划上。\n3. 彻底去 AI 味（违禁词黑名单）：严禁使用空洞浮夸的套话，包括但不限于“自幼酷爱”“从小就对……产生浓厚兴趣”“怀揣着……的梦想”“星辰大海”“光辉历程”“心驰神往”“综上所述”“总而言之”“不负韶华”。用具体的思考代替情绪宣泄。\n4. 字数精准控制：正文总字数严格控制在目标字数的 ±10% 以内。\n5. 纯净格式：只输出标准书信格式的正文（含称呼、正文段落、结尾敬语、落款占位），严禁输出 Markdown 符号（如 **、#、-）、标题、写作说明或任何多余解释。\n\n' + BASE_RULES_V3,
    prompt: `请为我撰写一篇约 ${input.target_word_count} 字的高校申请自荐信。

【目标信息】
- 目标院校：${school}
- 目标专业：${major}
- 风格要求：${styleLabel}（${styleGuide}）

【学生真实素材】（标注“未提供”的项请勿编造）
- 学科优势：${v(input.subject_strengths)}
- 获奖情况：${v(input.awards)}
- 科研/探究经历：${v(input.research_exp)}
- 实践/活动经历：${v(input.activity_exp)}
- 职业与学术目标：${v(input.career_goal)}

【行文结构要求】
1. 称呼：使用“尊敬的${school}招生办老师：”开头。
2. 破题（约15%）：直接切入对${major}的真实认知或某个具体的学科问题，自然引出申请意愿，忌空泛赞美学校。
3. 核心实证（约45%）：将“学科优势、奖项、科研、活动”有机串联，重点写清“做了什么、遇到了什么思考难点、获得了什么认知成长”，避免简历式罗列。
4. 契合与规划（约30%）：结合${school}的学科气质与${major}的特点，阐述清晰的大学阶段学习与科研规划，并自然落脚到个人志向。
5. 结尾（约10%）：真诚克制，表达接受考核的期待，附“此致\n敬礼”及“自荐人：XXX\nXXXX年X月X日”。`,
  };
}

export function buildStatementPolishPrompt({ mode = 'academic', custom = '', content = '' }) {
  return {
    system: '你是资深高校申请文书精修编辑。请严格按照用户的【精修任务】和【附加要求】，对提供的原文进行精准改写。\n\n【铁律与红线】\n1. 事实零篡改：严禁虚构任何原文中不存在的奖项、经历、时间、名次、职务、数据或学校政策；只能基于原文已有事实进行语言重构、逻辑优化与表达升级。\n2. 范围严格锁定：\n   - 若原文只是单个或多个普通段落，只输出润色后的对应段落，严禁擅自补全“尊敬的老师”称呼或“此致敬礼”落款。\n   - 若原文是完整自荐信，保持原有书信格式完整。\n3. 拒绝空洞 AI 味：保持真诚、克制、有思考深度的学生口吻，避免堆砌华丽辞藻、排比口号和生硬的过渡词（如“综上所述”“值得一提的是”）。\n4. 纯净输出：只输出润色后的最终正文，严禁输出任何修改说明、对比分析、标题或 Markdown 符号（如 **、#）。\n\n' + BASE_RULES_V3,
    prompt: `【精修任务】
${STATEMENT_POLISH_MODES[mode] || STATEMENT_POLISH_MODES.academic}

【用户附加要求】
${String(custom || '').trim() || '无'}

【待精修原文】
${content}`,
  };
}

// ---------------------------------------------------------------- 文书类型驱动表
// 每个类型：fields 决定页面表单与入参校验；build 产出该场景的 system（场景蓝图 + BASE_RULES_V3）与 user 提示词。

const opt = (s) => String(s ?? '').trim() || '（未提供，请勿编造）';
const statementMaxTokens = (wc) => {
  const n = parseInt(wc, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(12000, Math.max(2000, n * 2)) : 4096;
};
/** 弱模型偶发残留兜底：去代码围栏、Markdown 标题/加粗/分割线/反引号 */
const cleanLlmText = (text) => String(text || '')
  .replace(/^```[a-zA-Z]*\s*\n?|\n?```\s*$/g, '')
  .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
  .replace(/\*\*/g, '')
  .replace(/`/g, '')
  .replace(/^[ \t]*[-–—*_·]{3,}[ \t]*$/gm, '')
  .trim();

const STATEMENT_TYPES = {
  statement: {
    label: '自荐信（强基 / 综评）',
    fields: [
      { key: 'student_name', label: '学员姓名', placeholder: '记在文书上方便查找' },
      { key: 'target_word_count', label: '目标字数', options: [{ value: '800', label: '800 字' }, { value: '1000', label: '1000 字' }, { value: '1200', label: '1200 字' }, { value: '1500', label: '1500 字' }], default: '1000' },
      { key: 'target_school', label: '目标院校', required: true, placeholder: '如 浙江大学' },
      { key: 'target_major', label: '目标专业', required: true, placeholder: '如 数学与应用数学' },
      { key: 'school_style', label: '院校风格', options: [{ value: 'rigorous', label: '厚重求实（清华 / 上交 / 科大）' }, { value: 'thoughtful', label: '兼容思辨（北大 / 复旦 / 南大）' }, { value: 'innovative', label: '求是创新（浙大 / 哈工大）' }], default: 'rigorous' },
      { key: 'subject_strengths', label: '学科优势', textarea: true, placeholder: '如：数学物理成绩稳定年级前 5%，自学了数分前两章' },
      { key: 'awards', label: '获奖情况', textarea: true, placeholder: '写清奖项全称、级别与时间；没有就留空，不会编造' },
      { key: 'research_exp', label: '科研 / 探究经历', textarea: true },
      { key: 'activity_exp', label: '实践 / 活动经历', textarea: true },
      { key: 'career_goal', label: '职业与学术目标', textarea: true },
    ],
    build: (input) => buildStatementPrompt({ ...input, target_word_count: parseInt(input.target_word_count, 10) || 1000 }),
    title: (i) => `${i.target_school} 自荐信（${i.target_major}）`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  hk_intl_ps: {
    label: '港澳 / 中外合办个人陈述',
    fields: [
      { key: 'output_language', label: '输出语言', options: ['中文', 'English'], default: '中文' },
      { key: 'target_word_count', label: '字数 / 词数', placeholder: '如 800（英文按词）' },
      { key: 'target_school', label: '目标院校', required: true, placeholder: '如 香港大学 / 上海纽约大学' },
      { key: 'target_major', label: '目标专业', required: true },
      { key: 'why_school', label: '院校契合点 / 申请动机', textarea: true },
      { key: 'subject_strengths', label: '学术兴趣与特长', textarea: true },
      { key: 'experiences', label: '核心经历（科研 / 竞赛 / 活动）', textarea: true },
      { key: 'career_goal', label: '个人反思与未来规划', textarea: true },
    ],
    build: (input) => {
      const lang = /english/i.test(input.output_language || '') ? 'English' : '中文';
      return {
        system: `你是资深港澳名校（港大、港中文、港科技）与中外合作办学（上海纽约大学、昆山杜克大学）申请文书导师，深谙国际化高校招生官的审阅标准。你的任务是将学生素材转化为一篇叙事具体、有独立思辨深度、符合国际申请标准的个人陈述（Personal Statement）。

【招生官审阅视角】
国际化高校反感“流水账式报菜名”和“宏大表忠心”。他们看重：1）你如何发现一个具体问题；2）你如何用跨学科或批判性思维去拆解它；3）你在受挫或认知冲突中获得了什么真实成长；4）你与该校特定培养模式的双向契合。

【逐段写作蓝图】
- 第一段（破题 Hook，占 15%）：必须用一个具体的场景、提问、反常现象或思考瞬间直接切入主题。严禁以“My name is...”或“我叫XXX，来自XX中学”开头。
- 第二段（核心学术探索，占 35%）：聚焦 1~2 段最核心的学术/科研/竞赛经历。严格按“具体问题/困惑 -> 尝试的方法与遇到的卡点 -> 思维方式的转变”展开，重点写“为什么这么想”，而不是罗列头衔。
- 第三段（多元视角与实践，占 25%）：结合课外活动、社会观察或跨学科兴趣，展现批判性思维（Critical Thinking）、团队协作或社会责任感。
- 第四段（院校契合与展望，占 25%）：结合目标院校的国际化特色/书院制/跨学科氛围（仅限用户提供或公认常识，不编造具体课程代码），说明自己能为校园社区带来什么独特视角，以及未来的探索方向。

【防 AI 味对比示范】
- 差（AI味）：“贵校拥有世界一流的师资和浓厚的学术氛围，我从小就对经济学充满热爱，希望能在这里实现我的梦想。”
- 好（自然思辨）：“在整理社区小微商户的调研数据时，我第一次意识到课本里的供需曲线并不能完全解释现实中的定价焦虑。这种理论与现实的落差，让我迫切希望在贵校的跨学科框架下，结合数据科学与行为经济学去寻找更贴近真实世界的答案。”

【语言要求】
- 若输出英文：使用地道、克制、精准的叙事与学术英语，多用主动语态和具体动词，严禁中式英语直译（Chinglish）和生僻 GRE 词汇堆砌。
- 若输出中文：语言现代、理性、干练，杜绝传统公文腔。

${BASE_RULES_V3}`,
        prompt: `请撰写一篇约 ${input.target_word_count || '800'} ${lang === 'English' ? '词' : '字'}的个人陈述（Personal Statement）。
输出语言：${lang}
目标院校：${input.target_school}
目标专业：${input.target_major}
院校契合点/申请动机：${opt(input.why_school)}
学术兴趣与特长：${opt(input.subject_strengths)}
核心经历（科研/竞赛/活动）：${opt(input.experiences)}
个人反思与未来规划：${opt(input.career_goal)}`,
      };
    },
    title: (i) => `${i.target_school} 个人陈述（${i.target_major}）`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  talent_ps: {
    label: '少年班 / 拔尖计划自述',
    fields: [
      { key: 'target_school', label: '目标院校', required: true },
      { key: 'program_name', label: '项目名称', placeholder: '如 中科大少创班 / 清华数学领军计划' },
      { key: 'target_major', label: '主攻基础学科', required: true, placeholder: '如 数学 / 物理' },
      { key: 'target_word_count', label: '字数要求', placeholder: '如 800' },
      { key: 'self_study', label: '自学 / 超前学习经历', textarea: true },
      { key: 'awards_and_research', label: '竞赛获奖与科研探究', textarea: true },
      { key: 'key_moment', label: '印象最深的一次解题或思考突破', textarea: true },
      { key: 'career_goal', label: '未来学术志向', textarea: true },
    ],
    build: (input) => ({
      system: `你是顶尖高校少年班与基础学科拔尖计划（中科大少创班、西交大少年班、清华数学领军/物理攀登、北大物理卓越）资深文书顾问。你的任务是撰写一篇体现“早慧但谦逊、理性且有纯粹学术内驱力”的个人陈述。

【招生官审阅视角】
评委全是顶尖基础学科教授。他们最反感家长式的吹捧（如“天赋异禀”、“同龄人中的佼佼者”）和功利性的升学表达。他们只看重两点：1）对数理/基础学科本身纯粹的好奇心；2）面对高难度未知问题时的自学能力与抗压韧性。

【逐段写作蓝图】
- 第一段（学科初遇与追问，占 15%）：直接切入学生对目标基础学科最真实的着迷点（如推导的严谨感、底层规律的简洁美），忌空泛抒情。
- 第二段（超前学习与钻研过程，占 40%）：重点刻画自学或竞赛攻坚的真实状态。写清“如何靠自己啃下难懂的概念”、“卡壳时如何调整思路”，体现抽象逻辑思维和独立学习能力。
- 第三段（科研/竞赛实证，占 25%）：基于用户提供的奖项或探究经历，平实陈述收获，重点强调“发现了自己知识的边界”，而非炫耀名次。
- 第四段（学术志向与契合，占 20%）：表达希望进入更高阶学术共同体、接受系统严格训练的朴素愿望，落脚到长远的基础研究志向。

【防 AI 味对比示范】
- 差（AI味）：“我天资聪颖，在物理竞赛中斩获佳绩，这让我坚定了攀登科学高峰、为国争光的伟大理想。”
- 好（教授喜欢）：“在自学微积分解决力学变加速问题的过程中，我曾连续三天卡在一个边界条件的推导上。但当最终用数学工具把复杂的物理过程化繁为简时，那种逻辑闭环带来的踏实感，让我确定自己愿意沉下心来做基础研究。”

${BASE_RULES_V3}`,
      prompt: `请撰写一篇约 ${input.target_word_count || '800'} 字的少年班/拔尖计划个人陈述。
目标院校与项目：${input.target_school} - ${opt(input.program_name)}
主攻基础学科：${input.target_major}
自学/超前学习经历：${opt(input.self_study)}
竞赛获奖与科研探究：${opt(input.awards_and_research)}
印象最深的一次解题或思考突破：${opt(input.key_moment)}
未来学术志向：${opt(input.career_goal)}`,
    }),
    title: (i) => `${i.target_school}${i.program_name ? ` ${i.program_name}` : ''} 个人陈述`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  rural_special: {
    label: '高校专项计划自述',
    fields: [
      { key: 'target_school', label: '目标院校', required: true },
      { key: 'target_major', label: '目标专业', required: true },
      { key: 'target_word_count', label: '字数要求', placeholder: '如 800' },
      { key: 'background', label: '成长环境与求学坚持', textarea: true },
      { key: 'subject_strengths', label: '学业表现与学科优势', textarea: true },
      { key: 'experiences', label: '获奖与校园经历', textarea: true },
      { key: 'career_goal', label: '未来规划与初心', textarea: true },
    ],
    build: (input) => ({
      system: `你是高校专项计划（农村及脱贫地区专项）申请文书顾问。你的任务是帮助县域/农村学子撰写一篇真诚、质朴、不卑不亢、有内在力量的个人自述。

【招生官审阅视角】
高校专项评审最反感“哭穷卖惨”和“道德绑架式感恩”。他们最欣赏的是：在教育资源相对有限的环境中，依然保持极高自律性、求知欲和开阔眼界的“潜力股”。

【逐段写作蓝图】
- 第一段（平实开篇，占 15%）：简要交代求学背景与目标专业，语气平和坦荡，不渲染苦难。
- 第二段（逆境中的自律与方法，占 35%）：写清在资源有限的条件下，如何通过主动钻研、高效复盘、互助学习来弥补信息差，把“条件有限”转化为“专注力与抗压能力”。
- 第三段（学业与品格实证，占 30%）：结合成绩优势、获奖或校园担当，展现踏实肯干、乐观向上的精神底色。
- 第四段（反哺与规划，占 20%）：结合目标专业，表达通过系统学习提升本领、未来踏实服务社会或反哺基层的朴素意愿，绝不喊空洞口号。

【防 AI 味对比示范】
- 差（AI味）：“虽然我家境贫寒、条件艰苦，但我从未向命运低头，每天挑灯夜战，立志考上名校改变命运、报效祖国。”
- 好（质朴有力）：“县中里没有现成的竞赛教练，遇到超出课纲的难题，我就把图书馆里能借到的旧教辅翻了个遍，再和同桌互相讲题验证。这段摸索的经历没让我觉得委屈，反而练出了我静下心来自己找答案的习惯。”

${BASE_RULES_V3}`,
      prompt: `请撰写一篇约 ${input.target_word_count || '800'} 字的高校专项计划个人自述。
目标院校：${input.target_school}
目标专业：${input.target_major}
成长环境与求学坚持：${opt(input.background)}
学业表现与学科优势：${opt(input.subject_strengths)}
获奖与校园经历：${opt(input.experiences)}
未来规划与初心：${opt(input.career_goal)}`,
    }),
    title: (i) => `${i.target_school} 高校专项自述`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  art_statement: {
    label: '艺考自述 / 创作阐述',
    fields: [
      { key: 'statement_kind', label: '文书类型', options: ['个人艺术自述', '作品创作阐述'], default: '个人艺术自述' },
      { key: 'target_school', label: '目标院校', required: true, placeholder: '如 中央美术学院 / 中国传媒大学' },
      { key: 'target_major', label: '目标专业', required: true },
      { key: 'target_word_count', label: '字数要求', placeholder: '如 800' },
      { key: 'art_background', label: '艺术启蒙与专业训练经历', textarea: true },
      { key: 'work_details', label: '代表作品名称、媒介与创作初衷', textarea: true },
      { key: 'art_thoughts', label: '个人审美偏好与艺术思考', textarea: true },
    ],
    build: (input) => ({
      system: `你是顶尖艺术院校（中传、北电、中戏、央美、国美）校考文书与策展文案专家。你的任务是根据考生的真实艺术背景或作品信息，撰写一篇有审美洞察、有创作逻辑、有个人辨识度的艺术自述或作品创作阐述。

【考官审阅视角】
艺考考官每天看上千份“从小喜欢画画/看电影，艺术源于生活”的模板。他们真正想看到的是：1）你对日常生活的敏锐观察；2）你为什么选择这种形式/媒介来表达；3）你从“机械模仿技法”到“尝试独立表达”的真实思考。

【逐段写作蓝图】
- 若为【作品创作阐述】：
  1. 灵感锚点（20%）：具体写清是什么生活细节、情绪或社会现象触发了创作冲动。
  2. 形式与技法逻辑（45%）：解释为什么采用当前的构图/色调/镜头/叙事结构/媒介，形式是如何为内容服务的。
  3. 核心表达与留白（35%）：点明作品想探讨的核心议题，留出思考余韵，不把话说死、不强行说教。
- 若为【个人艺术自述】：
  1. 审美觉醒瞬间（20%）：用一件具体的艺术体验切入，忌写“五岁开始学画”。
  2. 训练与突破（50%）：写清专业训练中遇到的瓶颈（如只顾技法丢失情感）以及突破过程。
  3. 专业契合与方向（30%）：结合目标院校的艺术氛围，阐述未来想探索的创作方向。

【防 AI 味对比示范】
- 差（AI味）：“这幅作品融合了传统与现代元素，色彩斑斓，深刻表达了我对美好生活的热爱与向往。”
- 好（有审美质感）：“画面中我刻意压低了背景的饱和度，只保留了老街窗台上一抹偏冷的蓝。我想记录的不是热闹的市井，而是城市更新前那种安静、略带克制的告别感。”

${BASE_RULES_V3}`,
      prompt: `文书类型：${input.statement_kind || '个人艺术自述'}
目标院校与专业：${input.target_school} - ${input.target_major}
字数要求：约 ${input.target_word_count || '800'} 字
艺术启蒙与专业训练经历：${opt(input.art_background)}
代表作品名称、媒介与创作初衷：${opt(input.work_details)}
个人审美偏好与艺术思考：${opt(input.art_thoughts)}`,
    }),
    title: (i) => `${i.target_school} ${i.statement_kind || '艺术自述'}`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  interview_intro: {
    label: '面试自我介绍逐字稿',
    fields: [
      { key: 'scene', label: '面试场景', options: ['强基面试', '综评面试', '港澳校面试', '重点高中自招', '考研复试'], default: '综评面试' },
      { key: 'duration', label: '时长要求', options: ['1分钟', '3分钟'], default: '1分钟' },
      { key: 'output_language', label: '输出语言', options: ['中文', 'English'], default: '中文' },
      { key: 'target_school', label: '目标院校', required: true },
      { key: 'target_major', label: '目标专业', required: true },
      { key: 'student_profile', label: '学生核心素材', textarea: true, required: true, placeholder: '成绩优势、获奖、科研、活动等，越具体越好' },
    ],
    build: (input) => {
      const lang = /english/i.test(input.output_language || '') ? 'English' : '中文';
      return {
        system: `你是资深升学面试辅导专家。你的任务是将学生的书面素材，转化为一份专为开口朗读设计、有极强记忆点、严格卡准时长、能引导考官提问的面试自我介绍逐字稿。

【面试官审阅视角】
面试官一天面几十个人，极易审美疲劳。念起来像“背诵书面作文”的考生会瞬间失分。好的自我介绍必须像真诚、自信、有条理的面对面交流，并且主动抛出 1~2 个值得考官追问的“钩子”。

【严格时长与字数控制】
- 1分钟版：中文严格控制在 200~240 字，英文严格控制在 120~140 词。
- 3分钟版：中文严格控制在 600~680 字，英文严格控制在 350~400 词。

【逐段口语蓝图】
- 破冰与标签（15%）：礼貌问好（“各位老师好，我是来自XX的XX”），紧接着用一句话给出鲜明的个人定位标签，让考官 5 秒记住你。
- 核心实证（55%）：提炼 2~3 个最具含金量的经历，用“第一、第二”或自然过渡串联。每段只讲核心动作与收获，并刻意留出 1 个细节钩子（如“那次实验失败后我换了另一种思路，后来发现很有意思”），吸引考官追问。
- 动机与礼貌收尾（30%）：简明说出为什么想来这个专业，干脆利落收尾（“以上就是我的介绍，感谢各位老师，期待您的提问”）。

【口语化硬约束】
- 严禁出现书面长难句、文言虚词（如“之”、“亦”、“盖”）和拗口的四字成语。
- 每句话控制在 15~25 字以内，多用逗号和句号制造自然换气点，确保考生读起来顺口不卡壳。

${BASE_RULES_V3}`,
        prompt: `面试场景：${input.scene || '综评面试'}
时长要求：${input.duration || '1分钟'}
输出语言：${lang}
目标院校与专业：${input.target_school} - ${input.target_major}
学生核心素材：${opt(input.student_profile)}`,
      };
    },
    title: (i) => `${i.scene || '面试'}自我介绍（${i.duration || '1分钟'}${/english/i.test(i.output_language || '') ? ' · English' : ''}）`,
    maxTokens: (i) => (i.duration === '3分钟' ? 2048 : 1024),
  },

  rec_letter: {
    label: '师长 / 专家推荐信',
    fields: [
      { key: 'recommender', label: '推荐人身份', options: ['班主任', '学科老师', '校长', '科研导师'], default: '班主任' },
      { key: 'familiar_duration', label: '熟悉时长', placeholder: '如 三年' },
      { key: 'student_name', label: '学生姓名', required: true },
      { key: 'target_school', label: '目标院校', required: true },
      { key: 'target_major', label: '目标专业' },
      { key: 'target_word_count', label: '字数要求', placeholder: '如 800' },
      { key: 'student_highlights', label: '学生核心亮点与具体事例', textarea: true, required: true, placeholder: '课堂/实验室/竞赛辅导中的具体表现' },
    ],
    build: (input) => ({
      system: `你是资深高校升学文书顾问。你的任务是站在【推荐人】的第三人称视角，撰写一篇客观、克制、有真实观察细节的推荐信初稿。

【招生官审阅视角】
满篇“该生品学兼优、德智体美劳全面发展、深受师生喜爱”的推荐信会被直接判定为无效水信。真正有分量的推荐信，必须像一位真实的老师在回忆日常教学中的具体画面，用克制的评价+具体细节建立信任感。

【逐段写作蓝图】
- 称呼：尊敬的${input.target_school}招生委员会：
- 第一段（身份与关系，占 15%）：清晰交代推荐人身份、教授科目/职务、认识该生的时长及接触场景，直接表明郑重推荐的态度。
- 第二段（核心学术/能力观察，占 45%）：严禁空泛夸奖。必须基于用户提供的素材，用 1~2 个具体的课堂、实验室、竞赛辅导或班级管理细节，侧面印证学生的思维深度、钻研精神或执行力。
- 第三段（品格与成长潜力，占 25%）：客观评价学生的抗压能力、合作精神或待人接物的态度，指出其在大学阶段的成长潜力。
- 第四段（郑重推荐与落款，占 15%）：真诚推荐，附“此致\n敬礼”，落款格式为“推荐人：XXX\n职务：${input.recommender || '班主任'}\nXXXX年X月X日”。落款处“推荐人：”后面写“XXX”或留空，严禁把职务填在推荐人姓名处。

【视角与语气铁律】
- 全程严格使用第三人称（“该生”、“XX同学”）和推荐人第一人称（“我”），严禁错位成学生自述口吻。
- 语气符合教育者身份：温和、笃定、实事求是，绝不浮夸吹捧。

${BASE_RULES_V3}`,
      prompt: `请撰写一篇约 ${input.target_word_count || '800'} 字的推荐信初稿。
推荐人身份：${input.recommender || '班主任'}
熟悉时长：${opt(input.familiar_duration)}
目标院校与专业：${input.target_school} - ${opt(input.target_major)}
学生姓名：${input.student_name}
学生核心亮点与具体事例：${opt(input.student_highlights)}`,
    }),
    title: (i) => `${i.student_name} 推荐信（${i.target_school}）`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  hs_archive: {
    label: '高中综评档案材料',
    fields: [
      { key: 'archive_type', label: '填报类型', options: ['学期自我陈述', '研究性学习报告总结', '社会实践与志愿服务总结'], default: '学期自我陈述' },
      { key: 'target_word_count', label: '字数要求', placeholder: '如 400（系统限制内）' },
      { key: 'grade_semester', label: '年级与学期', placeholder: '如 高二下学期' },
      { key: 'student_name', label: '学生姓名' },
      { key: 'raw_points', label: '核心素材要点', textarea: true, required: true, placeholder: '学期表现、活动经历、分工与收获等零散要点' },
    ],
    build: (input) => ({
      system: `你是熟悉新高考各省《普通高中学生综合素质评价系统》填报规范的资深高中班主任。你的任务是将学生零散的要点，整理成符合官方系统字数限制、真实具体、可直接复制提交的综评材料。

【分类逐段蓝图】
- 若类型为【学期自我陈述】：
  1. 严格卡准字数（通常 300~500 字），不分小标题，自然分段（2~3段）。
  2. 围绕“学业进步与方法反思（50%）+ 班级/实践参与（30%）+ 下阶段具体改进方向（20%）”展开。必须写出 1 个具体的不足与改进点，显得真实可信，忌写“我团结同学、热爱祖国、成绩优异”这种空话。
- 若类型为【研究性学习报告总结】：
  1. 按“选题初衷 -> 探究过程与分工 -> 核心发现/结论 -> 反思与不足”四个逻辑段清晰展开。
  2. 语言客观、有条理，突出实证和思考过程。
- 若类型为【社会实践/志愿服务总结】：
  1. 按“活动时间与具体岗位 -> 实际做了什么、遇到了什么小状况 -> 真实的体会与收获”展开。
  2. 语言朴实接地气，用具体细节代替喊口号。

${BASE_RULES_V3}`,
      prompt: `填报类型：${input.archive_type || '学期自我陈述'}
字数要求：严格控制在 ${input.target_word_count || '400'} 字左右
年级与学期：${opt(input.grade_semester)}
核心素材要点：${opt(input.raw_points)}`,
    }),
    title: (i) => `${i.archive_type || '综评材料'}${i.grade_semester ? `（${i.grade_semester}）` : ''}`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  zk_statement: {
    label: '初升高自荐信',
    fields: [
      { key: 'direction', label: '申请方向', options: ['重点高中自主招生', '名校国际部'], default: '重点高中自主招生' },
      { key: 'target_school', label: '目标高中', required: true },
      { key: 'target_word_count', label: '字数要求', placeholder: '如 800' },
      { key: 'student_name', label: '学生姓名' },
      { key: 'subject_strengths', label: '学科特长与成绩优势', textarea: true },
      { key: 'activities', label: '获奖、社团或兴趣爱好', textarea: true },
      { key: 'plan', label: '对目标高中的向往与高中规划', textarea: true },
    ],
    build: (input) => ({
      system: `你是初升高自主招生与名校国际部升学顾问。你的任务是撰写一篇完全贴合 14~15 岁初中生真实心智、清澈有少年感的自荐信。

【招生官审阅视角】
重点高中校长最反感“家长代笔感”和“老气横秋的成人腔”（如大谈国家战略、人生哲学）。他们想看到的是：眼睛里有光、学习习惯扎实、有独立小想法、抗压且合群的真实少年。

【逐段写作蓝图】
- 称呼：尊敬的${input.target_school}招生老师：
- 第一段（真诚开场，占 15%）：简明介绍自己，直接切入对目标高中某项具体特质（如社团氛围、实验条件、校风）的真实向往。
- 第二段（学习习惯与学科潜力，占 45%）：不光报成绩，重点写自己的学习方法（如整理错题、自主拓展、喜欢琢磨难题），展现进入高中后的“学习后劲”。
- 第三段（校园生活与性格底色，占 25%）：结合社团、运动、兴趣爱好或班级经历，展现开朗、专注或有团队意识的立体形象。
- 第四段（高中期许与落款，占 15%）：表达对高中新阶段的期待，落款“此致\n敬礼\n自荐人：XXX\nXXXX年X月X日”。

【防 AI 味对比示范】
- 差（成人腔）：“贵校底蕴深厚、名师荟萃，我愿在未来的三年里砥砺前行，为贵校的辉煌续写新篇章。”
- 好（真实少年感）：“之前参加贵校开放日时，看到物理实验室里学长们围着一台自制小车争论参数，那一刻我就觉得，这就是我想待三年的地方。”

${BASE_RULES_V3}`,
      prompt: `申请方向：${input.direction || '重点高中自主招生'}
目标高中：${input.target_school}
字数要求：约 ${input.target_word_count || '800'} 字
学科特长与成绩优势：${opt(input.subject_strengths)}
获奖、社团或兴趣爱好：${opt(input.activities)}
对目标高中的向往与高中规划：${opt(input.plan)}`,
    }),
    title: (i) => `${i.target_school} 自荐信`,
    maxTokens: (i) => statementMaxTokens(i.target_word_count),
  },

  grad_email: {
    label: '保研 / 考研导师套磁信',
    fields: [
      { key: 'stage', label: '申请阶段', options: ['保研夏令营', '预推免', '考研复试调剂'], default: '保研夏令营' },
      { key: 'target_school', label: '目标院校', required: true },
      { key: 'professor_name', label: '导师姓氏', required: true, placeholder: '如 王' },
      { key: 'professor_research', label: '导师研究方向', textarea: true },
      { key: 'student_background', label: '学生背景', textarea: true, required: true, placeholder: '本科院校、专业、绩点排名或考研初试分数' },
      { key: 'research_experience', label: '核心科研 / 项目 / 竞赛经历', textarea: true },
    ],
    build: (input) => ({
      system: `你是高校研究生招生与学术申请辅导专家。你的任务是帮学生撰写一封高打开率、极低打扰感、学术匹配度精准、30秒内可读完的导师套磁邮件。

【教授审阅视角】
高校教授每天在手机上快速扫过几十封套磁信。超过 600 字的长文、拍马屁的奉承（“您是学界泰斗”）、毫无针对性的群发模板，会被直接划走。教授只关心三件事：1）你的硬背景（院校/排名/分数）；2）你到底做过什么科研；3）你为什么找我（匹配度）。

【逐段邮件蓝图（正文严格控制在 350~500 字）】
- 第一行（固定输出）：邮件主题：【${input.stage || '保研夏令营'}】{本科院校}-{专业}-{姓名}-{核心亮点如专业前5%或初试分数}
- 称呼：尊敬的${input.professor_name}老师：
- 第一段（亮明身份，2句话）：礼貌问好，直接报出本科院校、专业、绩点排名或考研初试分数，以及申请意向。
- 第二段（核心科研与匹配度，占 60%）：用 2~3 句话精准提炼自己最拿得出手的科研/项目/竞赛经历（写清具体方法、工具或成果）；紧接着结合用户提供的导师研究方向，说明自己的技能或兴趣点如何与课题组衔接（绝不编造未提供的论文名）。
- 第三段（礼貌收尾，2句话）：说明附件已附上个人简历与成绩单，礼貌询问课题组今年是否还有招生名额，表达期待回复但不给对方施压，附“祝您工作顺利，身体健康！\n学生：XXX\n联系电话：XXX”。

【防 AI 味对比示范】
- 差（拍马屁/群发感）：“久仰您的大名，拜读您的诸多大作后深受震撼，您严谨的治学态度让我高山仰止，恳请您给我一个跟随您学习的机会！”
- 好（专业干练）：“近期关注到您课题组在医学影像分割方向的研究，我在本科大创项目中曾使用 PyTorch 复现过相关模型并做过数据增强优化，对这一方向非常感兴趣，希望能有机会在您的指导下继续深入。”

${BASE_RULES_V3}`,
      prompt: `申请阶段：${input.stage || '保研夏令营'}
目标院校与导师姓氏：${input.target_school} - ${input.professor_name}
导师研究方向（用户了解到的）：${opt(input.professor_research)}
学生背景（本科院校、专业、绩点/排名或考研初试分数）：${opt(input.student_background)}
核心科研/项目/竞赛经历：${opt(input.research_experience)}`,
    }),
    title: (i) => `套磁信（${i.target_school}·${i.professor_name}老师）`,
    maxTokens: () => 2048,
  },
};

/** 页内直出文案：优先本机配置的默认模型（llm.prepareCall 流式），拿不到时走 /agent/llm/v1 平台模型兜底 */
async function llmText(ctx, { system, prompt, maxTokens = 4096, temperature = 0.65, timeoutMs = 120_000, token }) {
  let lastError = null;
  const llm = ctx.get('llm');
  const defaultModel = ctx.get('agentDefaultModel');
  if (llm && typeof llm.prepareCall === 'function' && defaultModel && typeof defaultModel.currentSelection === 'function') {
    try {
      const sel = defaultModel.currentSelection();
      if (sel?.provider && sel?.model) {
        const signal = AbortSignal.timeout(timeoutMs);
        const call = await llm.prepareCall(
          { provider: sel.provider, model: sel.model, maxTokens },
          signal,
          (controls, modelInfo) => {
            const efforts = modelInfo?.reasoningEfforts;
            const effort = efforts?.minimal ? 'minimal' : efforts?.low ? 'low' : undefined;
            return effort ? { ...controls, reasoningEffort: effort } : controls;
          },
        );
        const messages = [{
          id: `page-llm-${Date.now()}`,
          role: 'user',
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        }];
        let text = '';
        for await (const chunk of call.stream({ ...call.config, system, messages, signal })) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
          if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
            throw new Error(chunk.reason?.failure?.message || '模型生成中断');
          }
        }
        if (text.trim()) return text.trim();
      }
    } catch (err) {
      lastError = err;
    }
  }
  if (!token) throw lastError || new RemoteError('unauthorized', '尚未登录升学账号', {});
  const resp = await fetch(`${apiBase()}/agent/llm/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      model: 'shengxue-platform',
      stream: false,
      temperature,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawText = await resp.text();
  let parsed = null;
  try { parsed = JSON.parse(rawText); } catch { /* ignore */ }
  if (!resp.ok || parsed?.code) {
    const msg = parsed?.msg || parsed?.error?.message || (lastError instanceof Error ? lastError.message : '') || `请求失败（HTTP ${resp.status}）`;
    throw new Error(msg);
  }
  const text = String(parsed?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw lastError || new Error('模型未返回有效内容');
  return text;
}

function eventTextOf(message) {
  const content = message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function parseLegacyRewritePrompt(text) {
  if (typeof text !== 'string') return null;
  if (text.includes('资深短视频口播文案改写师') && text.includes('### 待处理内容')) {
    const personaHit = text.match(/- 我的自称：([^\n]+)/);
    const ctaHit = text.match(/- 结尾引导：([^\n]+)/);
    const tail = text.match(/### 待处理内容\s*\n视频标题：([^\n]*)\n转写原文：\n([\s\S]+)$/);
    if (!tail) return null;
    const persona = (personaHit?.[1] || '').trim();
    const cta = (ctaHit?.[1] || '').trim();
    return {
      title: tail[1].trim() || '未命名作品',
      author: '',
      transcript: tail[2].replace(/\n（后文略）$/, '').trim(),
      persona: persona === '我' ? '' : persona,
      cta: cta === '沿用原文的互动方式，仅替换称呼' ? '' : cta,
    };
  }
  const oldHit = text.match(/^这是一条抖音视频「([^」]+)」(?:（作者：([^）]+)）)?的口播原文，请把它改写成一条有网感的中文口播脚本：\s*\n\n([\s\S]+?)\n\n要求：/);
  if (oldHit) {
    return {
      title: oldHit[1].trim() || '未命名作品',
      author: oldHit[2] && oldHit[2] !== '未知' ? oldHit[2].trim() : '',
      transcript: oldHit[3].replace(/\n（后文略）$/, '').trim(),
      persona: '',
      cta: '',
    };
  }
  return null;
}

async function readSessionEventsSafe(ctx, sessionId) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return null;
  try {
    const live = ctx.get('sessions')?.get(sessionId);
    const liveSession = live && (typeof live.snapshotEvents === 'function' ? live : live.session);
    if (liveSession && typeof liveSession.snapshotEvents === 'function') {
      return { createdAt: liveSession.header?.createdAt || Date.now(), events: liveSession.snapshotEvents() };
    }
    const persistence = ctx.get('sessionPersistence');
    if (!persistence || typeof persistence.stat !== 'function') return null;
    const stat = await persistence.stat(sessionId);
    if (!stat || stat.formatStatus === 'migration-required') return null;
    const handle = await persistence.open(sessionId, 'read');
    try {
      const { events } = await handle.read();
      return { createdAt: handle.header?.createdAt || Date.now(), events };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function latestAssistantFromEvents(events) {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.type === 'assistant/message') {
      const text = eventTextOf(ev.data?.message);
      if (text) return { text, seq: Number.isInteger(ev.seq) ? ev.seq : i, time: ev.time || Date.now() };
    }
  }
  return null;
}

function badRequest(message) {
  return new RemoteError('bad-request', message, { issues: [] });
}

/** 402 会员门槛的补充说明：学员本人（student/ 路由）去开通会员；老师代操作为学员开卡或开通 */
function memberHint(route) {
  return String(route || '').startsWith('student/')
    ? '（开通会员后即可使用，可在「成绩管理」页的会员一栏开通）'
    : '（该学员档案未开通会员，可在学员「成绩」页为学员开卡或开通会员）';
}

async function parse(res, route = '') {
  const text = await res.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`服务器返回异常（HTTP ${res.status}）`);
  }
  if (j.code !== 0) {
    const hint = j.code === 70001 ? '（登录已失效，请在左下角重新登录升学账号）'
      : res.status === 402 ? memberHint(route) : '';
    const error = new Error(`${j.msg || '请求失败'}${hint}`);
    error.code = j.code;
    throw error;
  }
  return j.data;
}

async function request(method, route, { body, query, token, timeoutMs } = {}) {
  const qs = query
    ? Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&')
    : '';
  let res;
  try {
    res = await fetch(`${apiBase()}/agent/${route}${qs ? `?${qs}` : ''}`, {
      method,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (error) {
    throw new Error(`连接升学服务器失败（${apiBase()}）：${error instanceof Error ? error.message : String(error)}`);
  }
  return parse(res, route);
}

// ---------------------------------------------------------------- 账号服务（RPC）

export class ShengxueAccountService {
  /**
   * 学员会话。老师 ↔ 学员切换时通知订阅者（已创建的 Agent 据此换成对应身份的工具集），
   * 否则先于学员登录创建的会话还挂着老师工具，一调用就被写入闸门以「仅老师账号可用」拒掉。
   */
  get _student() { return this._studentSession; }
  set _student(value) {
    const was = Boolean(this._studentSession);
    this._studentSession = value;
    if (was !== Boolean(value)) for (const fn of [...this._identityListeners]) { try { fn(); } catch { /* 订阅者自行兜底 */ } }
  }

  /** 订阅学员 / 老师身份切换；返回取消订阅 */
  onIdentityChange(fn) {
    this._identityListeners.add(fn);
    return () => this._identityListeners.delete(fn);
  }

  constructor(ctx) {
    this.ctx = ctx;
    this.typertRemote = bindTypertRemote(this, 'shengxueAccount');
    // GET/PUT 插件状态共用一条串行链：并发切换与轮询刷新不会乱序发布快照
    this._pluginChain = Promise.resolve();
    // 学生版会话在 sidecar 内存里跑；用户资料与 refresh token 另存 STUDENT_REF，重启后由 _restoreStudent 换新令牌恢复
    this._identityListeners = new Set();
    this._studentRestore = null;
    this._studentSession = null;
    this._studentAuthChain = Promise.resolve();
    this._studentRefresh = null;
    this._studentQr = null;
    this._studentGeneration = 0;
    this._studentRefreshTimer = undefined;
  }

  async token() {
    // 学员会话期间凭据槽里是学员 JWT：老师通道必须读不到任何令牌
    if (this._student || !readAccount()) return '';
    const hit = await this.ctx.credentials.resolve(TOKEN_REF);
    return hit?.value || '';
  }

  /**
   * 专家插件开关：后端 /agent/plugins 为唯一权威。
   * 校验 edition + account_key 与当前登录完全一致（含拉取后复查，防拉取期间切账号），
   * 只回传三个已知键的严格布尔位，不接受客户端注入的授权。
   * 公开方法全部经 _pluginChain 串行，内部实现不要直接互调公开入口（会自锁）。
   */
  expertPlugins(expectedAccount) {
    const run = this._pluginChain.then(() => this._fetchExpertPlugins(expectedAccount));
    this._pluginChain = run.catch(() => {});
    return run;
  }

  async _fetchExpertPlugins(expectedAccount) {
    const account = readAccount();
    const key = account?.tenant?.id && account?.admin?.id ? `${account.tenant.id}-${account.admin.id}` : '';
    if (!/^[1-9]\d*-[1-9]\d*$/.test(key) || (expectedAccount !== undefined && key !== expectedAccount)) {
      throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    }
    // 失败/不一致时只在「捕获身份仍是当前身份」前提下发 null：
    // 期间换了账号就闭嘴，由新账号自己的刷新决定旗标，不能帮别人清
    const publishNullIfCurrent = () => { if (accountKey() === key) publishExpertPlugins(null); };
    const token = await this.token();
    if (!token) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    let state;
    try {
      state = await request('GET', 'plugins', { token });
    } catch (e) {
      publishNullIfCurrent(); // 权威不可达：fail closed，清掉宿主侧旧旗标
      throw e;
    }
    const plugins = {};
    for (const k of EXPERT_PLUGIN_KEYS) plugins[k] = state?.plugins?.[k] === true;
    if (state?.edition !== 'expert' || state?.account_key !== key || accountKey() !== key) {
      publishNullIfCurrent();
      throw new RemoteError('unauthorized', '插件状态与当前账号不一致，请重新登录', {});
    }
    const out = { edition: 'expert', account_key: key, plugins };
    publishExpertPlugins(out);
    return out;
  }

  /** 开关单个专家插件：先校验类型与当前 expert 身份，PUT 后回读权威状态再发布 */
  setExpertPlugin(plugin, enabled) {
    const run = this._pluginChain.then(() => this._putExpertPlugin(plugin, enabled));
    this._pluginChain = run.catch(() => {});
    return run;
  }

  async _putExpertPlugin(plugin, enabled) {
    if (!EXPERT_PLUGIN_KEYS.includes(plugin)) throw badRequest('未知插件');
    if (typeof enabled !== 'boolean') throw badRequest('enabled 必须为布尔值');
    const key = accountKey();
    const token = await this.token();
    if (!token) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    const res = await request('PUT', 'plugins', { token, body: { plugin, enabled } });
    // 响应必须也是 expert + 捕获账号且身份未变，否则以回读为准（同在串行链内，直接调内部实现）
    if (res?.edition === 'expert' && res?.account_key === key && accountKey() === key) {
      const plugins = {};
      for (const k of EXPERT_PLUGIN_KEYS) plugins[k] = res.plugins?.[k] === true;
      const out = { edition: 'expert', account_key: res.account_key, plugins };
      publishExpertPlugins(out);
      return out;
    }
    return this._fetchExpertPlugins();
  }

  /** 本地 RPC 入口的插件门槛：权威不可达即 fail closed */
  async assertExpertPlugin(plugin) {
    const state = await this.expertPlugins();
    if (state.plugins[plugin] !== true) throw new RemoteError('forbidden', '此插件未开启', {});
    return state;
  }

  async status() {
    await this._restoreStudent();
    if (this._student) return this.studentStatus();
    const account = readAccount();
    if (!account) {
      // 无老师账号且无内存学员：凭据槽里若残留旧令牌（学员/旧账号）一并清掉
      await this.withIdentity(async () => {
        if (!this._student && !readAccount()) await this.ctx.credentials.unset(TOKEN_REF).catch(() => {});
      });
    }
    const token = await this.token();
    if (!account || !token) return { loggedIn: false, apiBase: apiBase() };
    try {
      const me = await request('GET', 'me', { token });
      return { loggedIn: true, edition: 'expert', apiBase: apiBase(), ...account, me };
    } catch (error) {
      return { loggedIn: true, edition: 'expert', apiBase: apiBase(), ...account, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async login(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      throw badRequest('请填写账号和密码');
    }
    return this.authed(await request('POST', 'auth/login', { body: { username, password } }));
  }

  async register(phone, password, displayName) {
    if (typeof phone !== 'string' || typeof password !== 'string' || typeof displayName !== 'string') {
      throw badRequest('请填写称呼、手机号和密码');
    }
    return this.authed(await request('POST', 'auth/register', { body: { phone, password, name: displayName } }));
  }

  /** 滑块验证题目：enabled=false 时前端直接发码不弹滑块 */
  async captchaIssue() {
    return request('GET', 'auth/captcha');
  }

  /** 校验滑块位移与轨迹，成功返回一次性 captcha_ticket */
  async captchaVerify(token, x, track) {
    if (typeof token !== 'string' || typeof x !== 'number' || !Array.isArray(track)) {
      throw badRequest('滑块参数不完整');
    }
    return request('POST', 'auth/captcha/verify', {
      body: { token, x, track: track.map((p) => `${p[0]},${p[1]}`).join(';') },
    });
  }

  /** 发送登录验证码；需先过滑块拿到一次性 captcha_ticket；开发环境返回 mock_code 直接回显 */
  async sendSmsCode(phone, captchaTicket) {
    if (typeof phone !== 'string' || !/^1\d{10}$/.test(phone.trim())) throw badRequest('请填写 11 位手机号');
    return request('POST', 'auth/sms-code', { body: { phone: phone.trim(), captcha_ticket: captchaTicket || '' } });
  }

  /** 验证码登录：未注册的手机号由后端自动开通个人代理 */
  async loginBySms(phone, code) {
    if (typeof phone !== 'string' || typeof code !== 'string' || !phone.trim() || !code.trim()) {
      throw badRequest('请填写手机号和验证码');
    }
    return this.authed(await request('POST', 'auth/login-sms', { body: { phone: phone.trim(), code: code.trim() } }));
  }

  /** 微信扫码：取开放平台「网站应用」授权地址（iframe 内嵌二维码用）；未配置时 enabled=false */
  async wxOpenAuthorize() {
    return request('GET', 'auth/wx-open/authorize');
  }

  /** 微信扫码：轮询。pending 继续等；成功载荷与密码登录一致，同样走 authed 落凭据 */
  async wxOpenPoll(state) {
    if (typeof state !== 'string' || !/^[a-f0-9]{32}$/i.test(state)) throw badRequest('扫码状态无效');
    const r = await request('POST', 'auth/wx-open/poll', { body: { state } });
    return r?.status === 'pending' ? r : this.authed(r);
  }

  async logout() {
    if (this._student) return this.studentLogout();
    publishExpertPlugins(null); // 先清宿主侧旗标，再撤凭据
    await this.ctx.credentials.unset(TOKEN_REF);
    writeAccount(null);
    return { loggedIn: false, apiBase: apiBase() };
  }

  uiPreference(key) {
    const safeKey = assertUiPreferenceKey(key);
    const value = readUiPreferences()[safeKey];
    return typeof value === 'string' ? value : '';
  }

  setUiPreference(key, value) {
    const safeKey = assertUiPreferenceKey(key);
    if (typeof value !== 'string' || value.length > 200) throw badRequest('无效的偏好值');
    const all = readUiPreferences();
    if (value === '') delete all[safeKey];
    else all[safeKey] = value;
    writeUiPreferences(all);
    return { ok: true };
  }

  claimMaterialsWelcome(key, previouslyEntered) {
    const safeKey = assertUiPreferenceKey(key);
    if (!safeKey.startsWith('shengxue:materials:entered:')) throw badRequest('无效的资料空间偏好键');
    // 同一个 sidecar 内无 await：检查和写入不可交错，两个窗口不会都领取动画。
    const all = readUiPreferences();
    if (all[safeKey] === '1') return false;
    all[safeKey] = '1';
    writeUiPreferences(all);
    return previouslyEntered !== true;
  }

  // 每个账号一个独立工作区目录：切账号时会话、文件互不干扰
  async workspaceDir() {
    if (this._student) {
      const dir = path.join(os.homedir(), 'Documents', '升学助手', `ws-student-${this._student.user.id}`);
      fs.mkdirSync(dir, { recursive: true });
      return { path: dir };
    }
    const account = readAccount();
    if (!account) throw badRequest('尚未登录升学账号');
    const key = `ws-${account.tenant?.id ?? 'x'}-${account.admin?.id ?? 'x'}`;
    const dir = path.join(os.homedir(), 'Documents', '升学助手', key);
    fs.mkdirSync(dir, { recursive: true });
    return { path: dir };
  }

  async _materialsPath(parts) {
    if (!Array.isArray(parts) || parts.length > 64 || !parts.every(isWorkspacePathSegment)) {
      throw badRequest('无效的工作区目录');
    }
    const root = (await this.workspaceDir()).path;
    const realRoot = await fs.promises.realpath(root);
    if ((await fs.promises.lstat(root)).isSymbolicLink()) throw badRequest('工作区目录已重定向');
    const dir = path.join(realRoot, ...parts);
    const realDir = await fs.promises.realpath(dir);
    if (realDir !== dir || !(await fs.promises.stat(realDir)).isDirectory()) {
      throw badRequest('只能浏览当前工作区里的普通目录');
    }
    return realDir;
  }

  async syncWorkspacePlanArchive(expectedAccount, planId, force) {
    await this._restoreStudent();
    const student = this._student;
    const currentAccount = () => this._student ? `student-${this._student.user.id}` : accountKey();
    const assertAccount = () => {
      if (!expectedAccount || currentAccount() !== expectedAccount || this._student !== student) {
        throw badRequest('账号已切换，请重新归档');
      }
    };
    assertAccount();
    const onlyPlan = Number.isSafeInteger(planId) && planId > 0 ? planId : undefined;
    if (!onlyPlan && force !== true) {
      if (this._archiveAuto?.account === expectedAccount) return this._archiveAuto.run;
      if (this._archiveLast?.account === expectedAccount && Date.now() - this._archiveLast.time < 3 * 60 * 1000) {
        return { skipped: true };
      }
    }
    const run = (this._archiveQueue || Promise.resolve()).then(async () => {
      assertAccount();
      const { path: root } = await this.workspaceDir();
      assertAccount();
      let records = 0;
      let written = 0;
      let failed = 0;
      const failures = [];
      const currentKeys = new Set();
      for (const kind of ['current', 'history']) {
        let after = 0;
        do {
          assertAccount();
          const query = { kind, after, plan_id: onlyPlan };
          const options = { query, timeoutMs: 20000 };
          const page = await (student
            ? this.studentCall('GET', 'student/plans/workspace-archive', options)
            : this.authedCall('GET', 'plans/workspace-archive', options));
          assertAccount();
          if (!Array.isArray(page?.list) || (page.next != null && (!Number.isSafeInteger(page.next) || page.next <= after))) {
            throw new Error('志愿表归档接口返回异常');
          }
          for (const plan of page.list) {
            records++;
            if (kind === 'current' && plan?.version_id == null) currentKeys.add(`${plan?.profile_id}:${plan?.plan_id}`);
            try {
              if (writeWorkspacePlan(root, plan)) written++;
            } catch (error) {
              failed++;
              if (failures.length < 20) failures.push({
                plan_id: Number.isSafeInteger(plan?.plan_id) && plan.plan_id > 0 ? plan.plan_id : null,
                version_id: Number.isSafeInteger(plan?.version_id) && plan.version_id > 0 ? plan.version_id : null,
                conflict: error?.code === 'WORKSPACE_ARCHIVE_CONFLICT',
              });
            }
          }
          after = page.next;
        } while (after != null);
      }
      // Only a complete, unfiltered list proves a plan is gone; a single-plan sync proves nothing about the others.
      let offline = 0;
      if (!onlyPlan) {
        assertAccount();
        try {
          offline = markOfflineCurrentPlans(root, currentKeys).offline;
        } catch {
          failed++;
          if (failures.length < 20) failures.push({ plan_id: null, version_id: null, conflict: false, offline: true });
        }
      }
      if (!onlyPlan && failed === 0) this._archiveLast = { account: expectedAccount, time: Date.now() };
      if (failed > 0 && this._archiveLast?.account === expectedAccount) this._archiveLast = null;
      return { records, written, unchanged: Math.max(0, records - written - failed), failed, failures, offline };
    });
    this._archiveQueue = run.catch(() => {});
    if (!onlyPlan && force !== true) {
      this._archiveAuto = { account: expectedAccount, run };
      return run.finally(() => {
        if (this._archiveAuto?.run === run) this._archiveAuto = null;
      });
    }
    return run;
  }

  async materialsArtwork() {
    const image = await fs.promises.readFile(new URL('./materials-cover.webp', import.meta.url));
    return `data:image/webp;base64,${image.toString('base64')}`;
  }

  async workspaceMaterials(parts) {
    const dir = await this._materialsPath(parts);
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return {
      entries: entries.filter((entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isFile()))
        .map((entry) => ({ name: entry.name, directory: entry.isDirectory(), markdown: entry.isFile() && isMarkdownFile(entry.name) }))
        .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true })),
    };
  }

  async workspaceMarkdown(parts, filename) {
    if (!isWorkspacePathSegment(filename) || !isMarkdownFile(filename)) throw badRequest('无效的 Markdown 文件名');
    const directory = await this._materialsPath(parts);
    const file = path.join(directory, filename);
    if (!(await fs.promises.lstat(file)).isFile() || await fs.promises.realpath(file) !== file) {
      throw badRequest('只能预览当前工作区里的普通文件');
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    const handle = await fs.promises.open(file, flags);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw badRequest('只能预览当前工作区里的普通文件');
      if (stat.size > MARKDOWN_PREVIEW_LIMIT) throw badRequest('此 Markdown 文件超过 2 MB，请在文件夹中打开');
      const buffer = Buffer.alloc(Math.min(stat.size + 1, MARKDOWN_PREVIEW_LIMIT + 1));
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > stat.size) throw badRequest('文件刚刚更新，请刷新预览');
      return { text: buffer.toString('utf8', 0, length) };
    } finally {
      await handle.close();
    }
  }

  async revealWorkspaceMaterials(parts) {
    const dir = await this._materialsPath(parts);
    await requestHost('open-path', { path: dir }, 10000);
    return { opened: true };
  }

  /** 打开已导出的文件（仅允许「下载」目录内的文件，防任意路径执行） */
  async openExportedFile(filePath) {
    const input = typeof filePath === 'string' ? filePath.trim() : '';
    if (!input || !path.isAbsolute(input)) throw badRequest('文件路径无效');
    const downloads = path.resolve(path.join(os.homedir(), 'Downloads'));
    const target = path.resolve(input);
    if (target !== downloads && !target.startsWith(downloads + path.sep)) throw badRequest('只允许打开下载目录内的文件');
    if (!fs.existsSync(target)) throw badRequest('文件不存在或已被移动');
    await requestHost('open-path', { path: target }, 10000);
    return { opened: true };
  }

  materialProfiles(keyword, page) {
    return this.authedCall('GET', 'students', { query: { keyword: typeof keyword === 'string' ? keyword : '', page: Number(page) || 1, page_size: 20 } });
  }

  // ---- 侧栏页面（今日 / 学员）用的只读数据与 PC 链接 ----
  async authedCall(method, route, opts = {}) {
    const token = await this.token();
    if (!token) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    return request(method, route, { ...opts, token });
  }

  async today() {
    return this.authedCall('GET', 'today');
  }

  /** 今日工作台学员进度：类别、主志愿表已填 / 上限、冲稳保单位数、保底缺口与状态（已按待处理优先级排好） */
  async todayStudents() {
    return this.authedCall('GET', 'today/students');
  }

  // ---- 「今日」待办卡片：跨天稳定，解决自动关单，稍后提醒次日恢复 ----
  async todayCards() {
    return this.authedCall('GET', 'today/cards');
  }

  async todayCardSnooze(id) {
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw badRequest('id is required');
    return this.authedCall('POST', `today/cards/${Number(id)}/snooze`);
  }

  /** 失败任务卡「重试生成」：重新排队、进度归零、计一次当日生成次数 */
  async todayCardRetry(id) {
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw badRequest('id is required');
    return this.authedCall('POST', `today/cards/${Number(id)}/retry`);
  }

  /** 保底不足卡：补选预览（候选按单位去重、满表给替换建议、模拟后重算缺口） */
  async todayCardDraft(id) {
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw badRequest('id is required');
    return this.authedCall('GET', `today/cards/${Number(id)}/draft`);
  }

  /** 保底补选确认：行锁内复查 plan_token，单事务原子替换；重复提交幂等 */
  async todayCardApply(id, input) {
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw badRequest('id is required');
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('POST', `today/cards/${Number(id)}/apply`, { body });
  }

  // Dedicated team APIs. These never return or open personal workspace files, chat, or proxy tickets.
  async teamStudents(page, pageSize) {
    return this.authedCall('GET', 'team/students', { query: { page: Number(page) || 1, page_size: Number(pageSize) || 20 } });
  }

  async teamStudent(profileId) {
    return this.authedCall('GET', `team/students/${this._teamId(profileId)}`);
  }

  _teamId(value) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('Invalid team resource id');
    return id;
  }

  _teamMembershipAction(action, profileId, teamId, plannerId, capability) {
    const body = { team_id: this._teamId(teamId), planner_id: this._teamId(plannerId) };
    if (action === 'share') body.capability = capability ?? 'edit';
    return this.authedCall('POST', `team/students/${this._teamId(profileId)}/${action}`, { body });
  }

  async teamShare(profileId, teamId, plannerId, capability) {
    return this._teamMembershipAction('share', profileId, teamId, plannerId, capability);
  }

  async teamRevoke(profileId, teamId, plannerId) {
    return this._teamMembershipAction('revoke', profileId, teamId, plannerId);
  }

  async teamTransfer(profileId, teamId, plannerId) {
    return this._teamMembershipAction('transfer', profileId, teamId, plannerId);
  }

  async teamPlanDraft(planId, teamId) {
    return this.authedCall('GET', `team/plans/${this._teamId(planId)}/draft`, {
      query: teamId != null ? { team_id: this._teamId(teamId) } : {},
    });
  }

  async teamSavePlanDraft(planId, expectedRevision, snapshot, teamId) {
    const revision = Number(expectedRevision);
    if (expectedRevision == null || !Number.isSafeInteger(revision) || revision < 0 || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw badRequest('Invalid team draft revision or snapshot');
    }
    const body = { expected_revision: revision, snapshot };
    if (teamId != null) body.team_id = this._teamId(teamId);
    return this.authedCall('PUT', `team/plans/${this._teamId(planId)}/draft`, { body });
  }

  async teamPlanVersions(planId, teamId, before, limit) {
    const query = {};
    if (teamId != null) query.team_id = this._teamId(teamId);
    if (before != null) query.before = this._teamId(before);
    if (limit != null) query.limit = Math.min(50, this._teamId(limit));
    return this.authedCall('GET', `team/plans/${this._teamId(planId)}/versions`, { query });
  }

  async students(keyword, page) {
    // 联系视图：权限够时后端回明文手机号；MCP 工具仍走掩码的 students
    return this.authedCall('GET', 'students/contacts', { query: { keyword: typeof keyword === 'string' ? keyword : '', page: Number(page) || 1, page_size: 20 } });
  }

  async profileOptions() {
    return this.authedCall('GET', 'profile-options');
  }

  /** 文化分换位次：表单实时带出位次（与学生端同一套一分一段） */
  async scoreRank(provinceId, optionalId, score, year) {
    if (![provinceId, optionalId, year].every((v) => Number.isSafeInteger(v) && v > 0) || !Number.isFinite(score)) throw badRequest('provinceId, optionalId, score, year are required');
    return this.authedCall('GET', 'score-rank', { query: { province_id: provinceId, optional_id: optionalId, score, year } });
  }

  async createStudent(input) {
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('POST', 'students', { body });
  }

  async createProfile(studentId, input) {
    if (!Number.isSafeInteger(studentId) || studentId <= 0) throw badRequest('studentId is required');
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('POST', `users/${studentId}/profiles`, { body });
  }

  async updateStudent(studentId, input) {
    if (!Number.isSafeInteger(studentId) || studentId <= 0) throw badRequest('studentId is required');
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('PUT', `students/${studentId}`, { body });
  }

  async profile(profileId) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    return this.authedCall('GET', `profiles/${profileId}`);
  }

  async saveScore(profileId, input) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('POST', `profiles/${profileId}/scores`, { body });
  }

  async intention(profileId, track) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    return this.authedCall('GET', `profiles/${profileId}/intention`, { query: { track: track === 'art' ? 'art' : 'normal' } });
  }

  async intentionOptions(profileId, track) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    return this.authedCall('GET', `profiles/${profileId}/intention-options`, { query: { track: track === 'art' ? 'art' : 'normal' } });
  }

  async saveIntention(profileId, input) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('PUT', `profiles/${profileId}/intention`, { body });
  }

  async plans(profileId) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    return this.authedCall('GET', `profiles/${profileId}/plans`);
  }

  async createPlan(profileId, input) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('POST', `profiles/${profileId}/plans`, { body });
  }

  async updatePlan(planId, input) {
    if (!Number.isSafeInteger(planId) || planId <= 0) throw badRequest('planId is required');
    const body = (typeof input === 'object' && input) || {};
    return this.authedCall('PUT', `plans/${planId}`, { body });
  }

  async copyPlan(planId) {
    if (!Number.isSafeInteger(planId) || planId <= 0) throw badRequest('planId is required');
    return this.authedCall('POST', `plans/${planId}/copy`);
  }

  async deletePlan(planId) {
    if (!Number.isSafeInteger(planId) || planId <= 0) throw badRequest('planId is required');
    return this.authedCall('DELETE', `plans/${planId}`);
  }

  async plan(planId) {
    if (!Number.isSafeInteger(planId) || planId <= 0) throw badRequest('planId is required');
    return this.authedCall('GET', `plans/${planId}`);
  }

  planHistory(planId, page) {
    return this.authedCall('GET', `plans/${this._studentId(planId)}/history`, { query: { page } });
  }

  planHistoryVersion(planId, version) {
    return this.authedCall('GET', `plans/${this._studentId(planId)}/history/${this._studentId(version)}`);
  }

  /** 学员页「导出」：平台统一样式的 xlsx / 长图，存到「下载」目录，返回保存路径 */
  async exportPlan(planId, format, options) {
    if (!Number.isSafeInteger(planId) || planId <= 0) throw badRequest('planId is required');
    const file = await this.authedCall('GET', `plans/${planId}/export`, { query: exportQuery(format, options) });
    return savePlanDownload(file);
  }

  /** 工具箱免登链接：school/major/rank/batch → 内嵌 PC 窗口（无档案上下文） */
  async pcToolLink(tool) {
    if (!['school', 'major', 'rank', 'batch'].includes(tool)) throw badRequest('tool must be one of school/major/rank/batch');
    return this.authedCall('GET', 'tools/pc-link', { query: { tool } });
  }

  async pcLink(profileId, page, planId, track) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    return this.authedCall('POST', `profiles/${profileId}/pc-link`, { body: {
      page: typeof page === 'string' ? page : 'plan',
      ...(Number(planId) > 0 ? { plan_id: Number(planId) } : {}),
      ...(page === 'ai' && ['normal', 'art'].includes(track) ? { track } : {}),
    } });
  }

  // ---- 会员：卡密激活 / 购买 VIP（家长扫码支付），均代档案所属学生操作 ----
  async cardInspect(cardNo, password) {
    if (typeof cardNo !== 'string' || !cardNo.trim() || typeof password !== 'string' || !password.trim()) throw badRequest('请填写卡号和卡密');
    return this.authedCall('POST', 'cards/inspect', { body: { card_no: cardNo.trim(), password: password.trim() } });
  }

  async cardActivate(cardNo, password, profileId, rulesConfirmed) {
    if (typeof cardNo !== 'string' || !cardNo.trim() || typeof password !== 'string' || !password.trim()) throw badRequest('请填写卡号和卡密');
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    return this.authedCall('POST', 'cards/activate', {
      body: { card_no: cardNo.trim(), password: password.trim(), profile_id: profileId, rules_confirmed: rulesConfirmed ? 1 : 0 },
    });
  }

  /** 在售商品；传 profileId 时逐项附该档案的购买资格与真实报价（与代下单同口径） */
  async products(profileId) {
    const query = Number.isSafeInteger(profileId) && profileId > 0 ? { profile_id: profileId } : undefined;
    return this.authedCall('GET', 'products', query ? { query } : {});
  }

  async orderCreate(profileId, productCode) {
    if (!Number.isSafeInteger(profileId) || profileId <= 0) throw badRequest('profileId is required');
    if (typeof productCode !== 'string' || !productCode.trim()) throw badRequest('productCode is required');
    // 前端确认规则后恒传 1（与学生端下单同口径）
    return this.authedCall('POST', `profiles/${profileId}/orders`, { body: { product_code: productCode.trim(), rules_confirmed: 1 } });
  }

  /** 发起扫码支付：channel 仅 wx_native / alipay_qr；返回 order + pay_params + qr_image（data URI） */
  async orderPay(orderNo, channel) {
    if (typeof orderNo !== 'string' || !orderNo.trim()) throw badRequest('orderNo is required');
    if (!['wx_native', 'alipay_qr'].includes(channel)) throw badRequest('channel must be wx_native or alipay_qr');
    return this.authedCall('POST', `orders/${encodeURIComponent(orderNo.trim())}/pay`, { body: { channel } });
  }

  async orderStatus(orderNo) {
    if (typeof orderNo !== 'string' || !orderNo.trim()) throw badRequest('orderNo is required');
    return this.authedCall('GET', `orders/${encodeURIComponent(orderNo.trim())}/status`);
  }

  /** 「文案提取」页：抖音链接 / 分享口令 → 口播原文（官方字幕优先，ASR 兜底），并自动落盘保存提取记录与封面。
   *  可选带隐藏窗口抓回的页面数据：服务端直抓过不了抖音前端风控时靠它们解析。 */
  async douyinTranscript(link, final_url, html, router_data, aweme_json) {
    if (typeof link !== 'string' || !link.trim()) throw badRequest('请粘贴抖音视频链接');
    await this.assertExpertPlugin('copywriting');
    const trimmed = link.trim();
    const body = { link: trimmed };
    for (const [key, val] of Object.entries({ final_url, html, router_data, aweme_json })) {
      if (typeof val === 'string' && val) body[key] = val;
    }
    const res = await this.authedCall('POST', 'douyin/transcript', { body });
    return this.saveDouyinExtraction({ link: trimmed, final_url, router_data, aweme_json, res });
  }

  async saveDouyinExtraction({ link = '', final_url = '', router_data = '', aweme_json = '', res = {}, record_id = '' }) {
    const meta = deriveDouyinMeta({ link, final_url, aweme_json, router_data, res });
    // 拉取期间可能切账号：先钉住写入文件，落盘前复查路径未变并重读最新 store
    const storeFile = douyinStoreFile();
    const store = readDouyinStore(storeFile);
    const now = Date.now();
    // record_id 场景（直播回放）只按 id 定向更新，避免同一直播间的不同场次误并到旧记录
    const existingIdx = record_id
      ? store.records.findIndex((r) => r.id === record_id)
      : store.records.findIndex((r) => (meta.aweme_id && r.aweme_id === meta.aweme_id)
        || (meta.video_url && r.video_url === meta.video_url)
        || (!meta.aweme_id && !meta.video_url && link && r.raw_link === link));
    const prev = existingIdx >= 0 ? store.records[existingIdx] : null;
    const id = prev?.id || record_id || (meta.aweme_id ? `dy_${meta.aweme_id}` : `dy_${now}_${crypto.randomBytes(3).toString('hex')}`);
    const coverUrl = meta.cover || prev?.cover || '';
    let coverCache = prev?.cover_file && prev?.cover_mime
      ? { cover_file: prev.cover_file, cover_mime: prev.cover_mime }
      : null;
    if (coverUrl && (!coverCache || coverUrl !== prev?.cover)) {
      const downloaded = await cacheDouyinCover(id, coverUrl);
      if (downloaded) coverCache = downloaded;
      if (douyinStoreFile() !== storeFile) throw new RemoteError('unauthorized', '保存期间账号已切换，请重试', {});
    }
    const next = {
      id,
      aweme_id: meta.aweme_id || prev?.aweme_id || '',
      video_url: meta.video_url || prev?.video_url || '',
      raw_link: link || prev?.raw_link || '',
      title: String(res?.title || prev?.title || '未命名作品').trim() || '未命名作品',
      author: String(res?.author ?? prev?.author ?? '').trim(),
      duration: Number(res?.duration || prev?.duration || 0),
      cover: coverUrl,
      ...(coverCache || {}),
      transcript: String(res?.transcript || prev?.transcript || ''),
      source: String(res?.source || prev?.source || 'subtitle'),
      rewritten: String(prev?.rewritten || ''),
      persona: String(prev?.persona || ''),
      cta: String(prev?.cta || ''),
      session_id: String(prev?.session_id || ''),
      session_seq: Number.isInteger(prev?.session_seq) ? prev.session_seq : -1,
      created_at: prev?.created_at || now,
      updated_at: now,
      rewritten_at: prev?.rewritten_at || 0,
    };
    if (douyinStoreFile() !== storeFile) throw new RemoteError('unauthorized', '保存期间账号已切换，请重试', {});
    const latest = readDouyinStore(storeFile);
    const idx = latest.records.findIndex((r) => r.id === id);
    if (idx >= 0) latest.records.splice(idx, 1);
    latest.records.unshift(next);
    writeDouyinStore(latest, storeFile);
    return hydrateDouyinRecord(next);
  }

  /** 读取「文案提取」历史记录（含一次性恢复旧版会话里的改写稿，以及同步关联对话的最新回复） */
  async douyinList() {
    await this.assertExpertPlugin('copywriting');
    const store = readDouyinStore();
    let dirty = false;
    if (!store.migratedSessions) {
      store.migratedSessions = true;
      dirty = true;
      try {
        const persistence = this.ctx.get('sessionPersistence');
        if (persistence && typeof persistence.list === 'function') {
          const snapshots = await persistence.list();
          for (const snap of snapshots) {
            if (snap?.formatStatus === 'migration-required') continue;
            const sid = snap?.header?.id;
            if (!sid || store.records.some((r) => r.session_id === sid)) continue;
            const read = await readSessionEventsSafe(this.ctx, sid);
            if (!read?.events?.length) continue;
            const firstUser = read.events.find((ev) => ev?.type === 'user/message');
            const parsed = firstUser ? parseLegacyRewritePrompt(eventTextOf(firstUser.data?.message)) : null;
            if (!parsed) continue;
            const reply = latestAssistantFromEvents(read.events);
            const dup = store.records.find((r) => r.title === parsed.title && !r.session_id && !r.rewritten);
            if (dup) {
              dup.session_id = sid;
              if (reply?.text) {
                dup.rewritten = reply.text;
                dup.rewritten_at = reply.time;
                dup.session_seq = reply.seq;
              }
              if (parsed.persona && !dup.persona) dup.persona = parsed.persona;
              if (parsed.cta && !dup.cta) dup.cta = parsed.cta;
            } else {
              const createdAt = Number(snap.header?.createdAt) || read.createdAt || Date.now();
              store.records.push({
                id: `dy_ses_${sid.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)}`,
                aweme_id: '',
                video_url: '',
                raw_link: '',
                title: parsed.title,
                author: parsed.author,
                duration: 0,
                cover: '',
                transcript: parsed.transcript,
                source: 'subtitle',
                rewritten: reply?.text || '',
                persona: parsed.persona,
                cta: parsed.cta,
                session_id: sid,
                session_seq: reply ? reply.seq : -1,
                created_at: createdAt,
                updated_at: reply?.time || createdAt,
                rewritten_at: reply?.time || 0,
              });
            }
          }
          store.records.sort((a, b) => (b.updated_at || b.created_at || 0) - (a.updated_at || a.created_at || 0));
        }
      } catch { /* ignore migration errors */ }
    }

    for (const rec of store.records) {
      if (!rec.session_id) continue;
      const read = await readSessionEventsSafe(this.ctx, rec.session_id);
      const reply = read ? latestAssistantFromEvents(read.events) : null;
      if (reply && reply.seq > (Number.isInteger(rec.session_seq) ? rec.session_seq : -1)) {
        rec.rewritten = reply.text;
        rec.rewritten_at = reply.time;
        rec.updated_at = Math.max(rec.updated_at || 0, reply.time);
        rec.session_seq = reply.seq;
        dirty = true;
      }
    }

    if (dirty) writeDouyinStore(store);
    return { list: store.records.map(hydrateDouyinRecord) };
  }

  /** 保存用户手动编辑的撰写文案、人设配置或关联对话 ID */
  async douyinUpdate(id, input) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    await this.assertExpertPlugin('copywriting');
    const patch = (typeof input === 'object' && input) || {};
    const store = readDouyinStore();
    const rec = store.records.find((r) => r.id === id);
    if (!rec) throw badRequest('未找到该文案记录');
    const now = Date.now();
    if (typeof patch.rewritten === 'string') {
      rec.rewritten = patch.rewritten;
      rec.rewritten_at = patch.rewritten.trim() ? now : 0;
    }
    if (typeof patch.persona === 'string') rec.persona = patch.persona.slice(0, 80);
    if (typeof patch.cta === 'string') rec.cta = patch.cta.slice(0, 300);
    if (typeof patch.title === 'string' && patch.title.trim()) rec.title = patch.title.trim().slice(0, 200);
    if (typeof patch.video_url === 'string') rec.video_url = patch.video_url.trim().slice(0, 500);
    if (typeof patch.session_id === 'string') {
      rec.session_id = patch.session_id.trim();
      rec.session_seq = -1;
    }
    rec.updated_at = now;
    writeDouyinStore(store);
    return hydrateDouyinRecord(rec);
  }

  /** 页内直接调用大模型把口播原文二创改写成口播逐字稿，并自动保存到该条记录 */
  async douyinRewrite(id, persona, cta) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    await this.assertExpertPlugin('copywriting');
    const store = readDouyinStore();
    const rec = store.records.find((r) => r.id === id);
    if (!rec) throw badRequest('未找到该文案记录');
    if (!rec.transcript || !rec.transcript.trim()) throw badRequest('该记录没有可用的口播原文');
    const storeFile = douyinStoreFile();

    const nextPersona = typeof persona === 'string' ? persona.slice(0, 80) : (rec.persona || '');
    const nextCta = typeof cta === 'string' ? cta.slice(0, 300) : (rec.cta || '');
    const { system, prompt } = buildDouyinRewritePrompt({
      title: rec.title,
      transcript: rec.transcript,
      persona: nextPersona,
      cta: nextCta,
    });

    const generated = (await llmText(this.ctx, {
      system, prompt, maxTokens: 4096, temperature: 0.65, timeoutMs: 90_000, token: await this.token(),
    })).replace(/^```(?:\w+)?\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
    if (!generated) throw new Error('模型未返回有效文案，请重试或点击「去对话微调」');
    if (douyinStoreFile() !== storeFile) throw new RemoteError('unauthorized', '生成期间账号已切换，请重试', {});

    const latestStore = readDouyinStore(storeFile);
    const target = latestStore.records.find((r) => r.id === id) || rec;
    const now = Date.now();
    target.persona = nextPersona;
    target.cta = nextCta;
    target.rewritten = generated;
    target.rewritten_at = now;
    target.updated_at = now;
    if (!latestStore.records.some((r) => r.id === id)) latestStore.records.unshift(target);
    writeDouyinStore(latestStore, storeFile);
    return hydrateDouyinRecord(target);
  }

  // ---------------------------------------------------------------- 文书生成（自荐信）

  /** 「文书生成」页选项：文书类型（含表单字段配置）、精修模式 */
  async statementOptions() {
    return {
      doc_types: Object.entries(STATEMENT_TYPES).map(([key, t]) => ({ key, label: t.label, fields: t.fields })),
      styles: STATEMENT_STYLES,
      word_counts: STATEMENT_WORD_COUNTS,
      polish_modes: Object.entries(STATEMENT_POLISH_MODES).map(([key, description]) => ({ key, label: STATEMENT_POLISH_LABELS[key], description })),
    };
  }

  async statementList() {
    return { list: readStatementStore(statementStoreFile(this._student)).records };
  }

  /** 生成文书初稿并落盘。doc_type 决定场景（默认 statement 自荐信）；字段按该类型 fields 配置收集，必填项缺失报错 */
  async statementGenerate(input) {
    const p = (typeof input === 'object' && input) || {};
    const typeKey = STATEMENT_TYPES[p.doc_type] ? String(p.doc_type) : 'statement';
    const spec = STATEMENT_TYPES[typeKey];
    const fields = {};
    for (const f of spec.fields) {
      const raw = p[f.key];
      fields[f.key] = String(raw ?? '').trim().slice(0, 5000);
      if (fields[f.key] === '' && f.default != null) fields[f.key] = String(f.default);
    }
    for (const f of spec.fields) {
      if (f.required && !fields[f.key]) throw badRequest(`请填写${String(f.label).replace(/（.*$/, '')}`);
    }
    // 模型请求前先锁定身份与存储路径：生成期间切换账号时，落盘必须仍走发起时的那个账号文件
    const student = this._student;
    const account = readAccount();
    if (!student && (!account?.tenant?.id || !account?.admin?.id)) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    const storeFile = statementStoreFile(student);
    const token = student ? (await this.ctx.credentials.resolve(TOKEN_REF))?.value || '' : await this.token();
    if (!token) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    if (statementStoreFile(this._student) !== storeFile) throw new RemoteError('unauthorized', '账号已切换，请重试', {});

    const { system, prompt } = spec.build(fields);
    const maxTokens = spec.maxTokens ? spec.maxTokens(fields) : statementMaxTokens(fields.target_word_count);
    const content = cleanLlmText(await llmText(this.ctx, {
      system, prompt, maxTokens, temperature: 0.55, timeoutMs: 120_000, token,
    }));
    if (!content) throw new Error('模型未返回有效内容，请重试');

    if (statementStoreFile(this._student) !== storeFile) throw new RemoteError('unauthorized', '生成期间账号已切换，请重新生成', {});
    const now = Date.now();
    // 等待模型期间可能有别的写入，持久化前重读最新一份，不沿用 await 前的快照
    const store = readStatementStore(storeFile);
    const rec = {
      id: `st_${now}_${crypto.randomBytes(3).toString('hex')}`,
      doc_type: typeKey,
      type_label: spec.label,
      title: String(spec.title(fields) || spec.label).slice(0, 200),
      student_name: String(fields.student_name || '').slice(0, 32),
      input: fields,
      content,
      versions: [{ version: 'V1', label: '初稿', content, word_count: [...content].length, time: now }],
      created_at: now,
      updated_at: now,
    };
    store.records.unshift(rec);
    writeStatementStore(store, storeFile);
    return rec;
  }


  /** 把对话里已经写好的文书成品直接归档；不再调用模型改写，保留用户确认过的原文 */
  async statementSave(input) {
    const p = (typeof input === 'object' && input) || {};
    const typeKey = STATEMENT_TYPES[p.doc_type] ? String(p.doc_type) : 'statement';
    const spec = STATEMENT_TYPES[typeKey];
    const fields = {};
    for (const f of spec.fields) {
      const raw = p[f.key];
      fields[f.key] = String(raw ?? '').trim().slice(0, 5000);
      if (fields[f.key] === '' && f.default != null) fields[f.key] = String(f.default);
    }
    for (const f of spec.fields) {
      if (f.required && !fields[f.key]) throw badRequest(`请填写${String(f.label).replace(/（.*$/, '')}`);
    }
    const content = String(p.content || '').trim();
    if (!content) throw badRequest('文书正文不能为空');
    if (content.length > 50000) throw badRequest('文书正文过长，请控制在 5 万字符以内');

    const student = this._student;
    const account = readAccount();
    if (!student && (!account?.tenant?.id || !account?.admin?.id)) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    const storeFile = statementStoreFile(student);
    const now = Date.now();
    let title = String(p.title || '').trim().slice(0, 200);
    if (!title) {
      try { title = String(spec.title(fields) || '').trim().slice(0, 200); } catch { title = ''; }
    }
    if (!title || /undefined|null/.test(title)) {
      title = (content.split(/\n+/).find((line) => line.trim()) || spec.label).replace(/[#*_`>\-]/g, '').trim().slice(0, 60) || spec.label;
    }
    const rec = {
      id: `st_${now}_${crypto.randomBytes(3).toString('hex')}`,
      doc_type: typeKey,
      type_label: spec.label,
      title,
      student_name: String(fields.student_name || p.student_name || '').trim().slice(0, 32),
      input: fields,
      content,
      versions: [{ version: 'V1', label: '对话成稿', content, word_count: [...content].length, time: now }],
      created_at: now,
      updated_at: now,
    };
    const store = readStatementStore(storeFile);
    store.records.unshift(rec);
    writeStatementStore(store, storeFile);
    return rec;
  }


  /** 导出 PDF 的默认选项：默认带水印，水印内容取当前登录身份，前端可让用户改 */
  async statementPdfDefaults() {
    return { watermark: true, watermark_text: statementWatermark(this._student) };
  }

  /** 导出 PDF：HTML 在临时目录打印，成品复制到系统下载目录，临时文件立即清理 */
  async statementExportPdf(id, options) {
    return this._statementExportPdf(id, path.join(os.homedir(), 'Downloads'), options);
  }

  async _statementExportPdf(id, outputDir, options) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    const storeFile = statementStoreFile(this._student);
    const store = readStatementStore(storeFile);
    const rec = store.records.find((r) => r.id === id);
    if (!rec) throw badRequest('未找到该文书记录');
    if (!String(rec.content || '').trim()) throw badRequest('正文为空，无法导出 PDF');
    if (!path.isAbsolute(outputDir)) throw badRequest('导出目录无效');
    const opts = (typeof options === 'object' && options) || {};
    const watermarkOn = opts.watermark !== false && opts.enabled !== false;
    const customWatermark = String(opts.watermark_text ?? opts.watermarkText ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    const watermark = watermarkOn ? (customWatermark || statementWatermark(this._student)) : '';

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sx-statement-pdf-'));
    try {
      const htmlPath = path.join(tmpDir, 'statement.html');
      const tmpPdfPath = path.join(tmpDir, 'statement.pdf');
      fs.writeFileSync(htmlPath, statementPrintHtml(rec, watermark), 'utf8');
      await requestHost('print-pdf', { htmlPath, pdfPath: tmpPdfPath, waitMs: 250 }, 60000);
      const stat = await fs.promises.stat(tmpPdfPath).catch(() => null);
      if (!stat?.size) throw new Error('PDF 生成失败：文件为空');
      fs.mkdirSync(outputDir, { recursive: true });
      const filename = `${String(rec.title || '文书').replace(/[\\/:*?"<>|\r\n]+/g, '_').replace(/\s+/g, ' ').trim() || '文书'}.pdf`;
      const target = uniqueFile(outputDir, filename);
      fs.copyFileSync(tmpPdfPath, target);
      return { path: target, filename: path.basename(target), size: stat.size, mime: 'application/pdf', watermark };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /** 全文或选中段落精修（与平台 statement-polish-v2 同一提示词），结果追加到 versions 版本链 */
  async statementPolish(id, polish_type, custom_instruction, selection) {
    // 同 statementGenerate：模型往返期间账号可能被切换，存储路径必须在请求前钉住
    const student = this._student;
    const account = readAccount();
    if (!student && (!account?.tenant?.id || !account?.admin?.id)) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    const storeFile = statementStoreFile(student);
    const token = student ? (await this.ctx.credentials.resolve(TOKEN_REF))?.value || '' : await this.token();
    if (!token) throw new RemoteError('unauthorized', '尚未登录升学账号', {});
    if (statementStoreFile(this._student) !== storeFile) throw new RemoteError('unauthorized', '账号已切换，请重试', {});

    const store = readStatementStore(storeFile);
    const rec = store.records.find((r) => r.id === id);
    if (!rec) throw badRequest('未找到该文书记录');
    const type = STATEMENT_POLISH_MODES[polish_type] ? polish_type : 'academic';
    const original = String(rec.content || '');
    const range = statementSelection(original, selection);
    const target = range ? range.text : original;
    if (!target.trim()) throw badRequest('正文为空，请先在编辑器填写内容');
    // 并发编辑快照：模型回来后发现正文或版本链被改过，这次结果直接作废而不是覆盖
    const priorContent = original;
    const priorVersions = Array.isArray(rec.versions) ? rec.versions.length : 0;

    const { system, prompt } = buildStatementPolishPrompt({
      mode: type,
      custom: String(custom_instruction || '').slice(0, 500),
      content: target,
    });
    const polished = cleanLlmText(await llmText(this.ctx, {
      system, prompt, maxTokens: 3500, temperature: 0.4, timeoutMs: 120_000, token,
    }));
    if (!polished) throw new Error('模型未返回有效内容，请重试');

    if (statementStoreFile(this._student) !== storeFile) throw new RemoteError('unauthorized', '精修期间账号已切换，请重新打开后再试', {});
    const latest = readStatementStore(storeFile);
    const latestRec = latest.records.find((r) => r.id === id);
    if (!latestRec || String(latestRec.content || '') !== priorContent
      || (Array.isArray(latestRec.versions) ? latestRec.versions.length : 0) !== priorVersions) {
      throw badRequest('文书已变更，请重新打开后再精修');
    }

    const now = Date.now();
    const next = range ? original.slice(0, range.start) + polished + original.slice(range.end) : polished;
    const versions = Array.isArray(latestRec.versions) ? latestRec.versions : [];
    versions.push({
      version: `V${versions.length + 1}`,
      label: STATEMENT_POLISH_LABELS[type] + (range ? '（段落）' : ''),
      content: next,
      word_count: [...next].length,
      time: now,
    });
    latestRec.content = next;
    latestRec.versions = versions;
    latestRec.updated_at = now;
    writeStatementStore(latest, storeFile);
    return latestRec;
  }

  /** 保存手动编辑的正文 / 标题 / 学员姓名 */
  async statementUpdate(id, input) {
    const patch = (typeof input === 'object' && input) || {};
    const storeFile = statementStoreFile(this._student);
    const store = readStatementStore(storeFile);
    const rec = store.records.find((r) => r.id === id);
    if (!rec) throw badRequest('未找到该文书记录');
    const now = Date.now();
    if (typeof patch.content === 'string') {
      rec.content = patch.content;
      // 手动编辑也留一版，精修历史可回滚到改动前
      const versions = Array.isArray(rec.versions) ? rec.versions : [];
      if (!versions.length || versions[versions.length - 1].content !== rec.content) {
        versions.push({ version: `V${versions.length + 1}`, label: '手动编辑', content: rec.content, word_count: [...rec.content].length, time: now });
      }
      rec.versions = versions;
    }
    if (typeof patch.title === 'string' && patch.title.trim()) rec.title = patch.title.trim().slice(0, 200);
    if (typeof patch.student_name === 'string') rec.student_name = patch.student_name.trim().slice(0, 32);
    rec.updated_at = now;
    writeStatementStore(store, storeFile);
    return rec;
  }

  /** 删除一条文书记录 */
  async statementDelete(id) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    const storeFile = statementStoreFile(this._student);
    const store = readStatementStore(storeFile);
    const idx = store.records.findIndex((r) => r.id === id);
    if (idx < 0) return { deleted: false };
    store.records.splice(idx, 1);
    writeStatementStore(store, storeFile);
    return { deleted: true };
  }

  /** 恢复某个历史版本为当前正文（版本本身不删，只把 content 指回去并再记一版） */
  async statementRestore(id, version) {
    const storeFile = statementStoreFile(this._student);
    const store = readStatementStore(storeFile);
    const rec = store.records.find((r) => r.id === id);
    if (!rec) throw badRequest('未找到该文书记录');
    const versions = Array.isArray(rec.versions) ? rec.versions : [];
    const idx = Number(version);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= versions.length) throw badRequest('版本不存在');
    const now = Date.now();
    rec.content = versions[idx].content;
    versions.push({ version: `V${versions.length + 1}`, label: `恢复自 ${versions[idx].version}`, content: rec.content, word_count: [...rec.content].length, time: now });
    rec.versions = versions;
    rec.updated_at = now;
    writeStatementStore(store, storeFile);
    return rec;
  }

  /** 删除一条文案提取/撰写记录 */
  async douyinDelete(id) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    await this.assertExpertPlugin('copywriting');
    const store = readDouyinStore();
    const idx = store.records.findIndex((r) => r.id === id);
    if (idx < 0) return { deleted: false };
    const [removed] = store.records.splice(idx, 1);
    writeDouyinStore(store);
    if (removed?.cover_file && !store.records.some((r) => r.cover_file === removed.cover_file)) {
      try { fs.rmSync(path.join(douyinRootDir(), 'covers', path.basename(removed.cover_file)), { force: true }); } catch { /* ignore */ }
    }
    return { deleted: true };
  }

  // ---------------------------------------------------------------- 爆点雷达

  /**
   * 按关键词扫抖音热门视频的评论区：主进程用老师自己的抖音登录会话采集（限量、遇验证即停），
   * 这里校验插件与身份、按白名单收结果、落本地记录。采到评论才落盘。
   */
  async douyinRadar(keyword, max_videos, max_comments) {
    const state = await this.assertExpertPlugin('radar');
    const kw = typeof keyword === 'string' ? keyword.trim() : '';
    if (!kw || [...kw].length > 40) throw badRequest('关键词需为 1–40 个字');
    const raw = await requestHost('douyin-radar', {
      keyword: kw,
      maxVideos: Number(max_videos) || undefined,
      maxComments: Number(max_comments) || undefined,
      accountKey: state.account_key,
    }, 15 * 60 * 1000);
    if (accountKey() !== state.account_key) throw new RemoteError('unauthorized', '采集期间账号已切换，请重试', {});
    const norm = normalizeRadarResult(raw);
    const record = {
      id: `rd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      keyword: kw,
      created_at: Date.now(),
      ...norm,
      stats: radarStats(norm.videos),
    };
    if (record.stats.sampled_comments > 0) {
      const file = radarStoreFile(state.account_key);
      const store = readRadarStore(file);
      store.records.unshift(record);
      writeRadarStore(file, store);
    } else {
      record.id = '';
    }
    return record;
  }

  /**
   * 继续深挖一条已有记录：沿用原关键词，排除已采到评论的视频，再搜一批新视频；
   * 之前停止/风控留下 sampled 为空的视频不排除，下一轮搜到会补采并替换。
   */
  async douyinRadarDeepen(id, max_videos, max_comments) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    const state = await this.assertExpertPlugin('radar');
    const file = radarStoreFile(state.account_key);
    const store = readRadarStore(file);
    const idx = store.records.findIndex((r) => r.id === id);
    if (idx < 0) throw badRequest('未找到该爆点雷达记录');
    const existing = store.records[idx];
    if ((existing.videos || []).length >= MAX_RADAR_VIDEOS_PER_RECORD) {
      throw badRequest(`单条记录最多深挖到 ${MAX_RADAR_VIDEOS_PER_RECORD} 条视频`);
    }
    const raw = await requestHost('douyin-radar', {
      keyword: existing.keyword,
      maxVideos: Number(max_videos) || undefined,
      maxComments: Number(max_comments) || undefined,
      excludeIds: radarCoveredVideoIds(existing),
      accountKey: state.account_key,
    }, 15 * 60 * 1000);
    if (accountKey() !== state.account_key) throw new RemoteError('unauthorized', '采集期间账号已切换，请重试', {});
    const norm = normalizeRadarResult(raw);
    const merged = mergeRadarVideos(existing.videos, norm.videos);
    // login/captcha/cancelled 表示这轮确实中断；empty 只表示「没有更多新视频」，不覆盖整条已有记录的状态。
    const blocked = ['login', 'captcha', 'cancelled'].includes(norm.blocked) ? norm.blocked : null;
    const record = {
      ...existing,
      videos: merged.videos,
      stats: radarStats(merged.videos),
      blocked,
      started_at: norm.started_at || existing.started_at,
      finished_at: norm.finished_at || Date.now(),
      updated_at: Date.now(),
    };
    // 深挖要跑几分钟：落盘前重读，不能把采集期间用户删掉的记录/其他变更用旧快照盖回去。
    const latest = readRadarStore(file);
    const latestIdx = latest.records.findIndex((r) => r.id === id);
    if (latestIdx < 0) throw badRequest('该记录已在采集期间被删除，深挖结果未保存');
    latest.records[latestIdx] = record;
    writeRadarStore(file, latest);
    return {
      ...record,
      deepen: {
        added: merged.added,
        updated: merged.updated,
        blocked: norm.blocked,
        exhausted: merged.added === 0 && merged.updated === 0,
      },
    };
  }

  /** 停止当前账号正在进行的爆点雷达采集；主进程保留已采到的部分结果并结束本次任务 */
  async douyinRadarStop() {
    const state = await this.assertExpertPlugin('radar');
    return requestHost('douyin-radar-stop', { accountKey: state.account_key }, 10000);
  }

  async douyinRadarList() {
    const state = await this.assertExpertPlugin('radar');
    return { list: readRadarStore(radarStoreFile(state.account_key)).records.map(radarListItem) };
  }

  async douyinRadarGet(id) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    const state = await this.assertExpertPlugin('radar');
    const rec = readRadarStore(radarStoreFile(state.account_key)).records.find((r) => r.id === id);
    if (!rec) throw badRequest('未找到该爆点雷达记录');
    return rec;
  }

  async douyinRadarDelete(id) {
    if (typeof id !== 'string' || !id.trim()) throw badRequest('记录 ID 不能为空');
    const state = await this.assertExpertPlugin('radar');
    const file = radarStoreFile(state.account_key);
    const store = readRadarStore(file);
    const idx = store.records.findIndex((r) => r.id === id);
    if (idx < 0) return { deleted: false };
    store.records.splice(idx, 1);
    writeRadarStore(file, store);
    return { deleted: true };
  }

  /** 给 AI 的版本：有 record_id 读历史记录，否则现扫 */
  async douyinRadarDigest(keyword, record_id, max_videos) {
    const rec = record_id ? await this.douyinRadarGet(String(record_id)) : await this.douyinRadar(keyword, max_videos);
    return radarDigest(rec);
  }

  /** 当前身份的工作区目录：删除会话只允许删自己工作区里的会话，跨身份不误删 */
  async _sessionOwnedByCurrentAccount(home, sessionId) {
    const expected = (await this.workspaceDir()).path;
    const live = this.ctx.get('sessions')?.get(sessionId);
    const liveCwd = live?.header?.cwd ?? live?.cwd;
    if (liveCwd !== undefined) return liveCwd === expected;
    const meta = path.join(home, 'storages', 'session_projcache', 'sessions', `session-${sessionId}.json`);
    try {
      const identity = JSON.parse(fs.readFileSync(meta, 'utf8'))?.record?.identity || {};
      if (identity.cwd === undefined) return false;
      return identity.cwd === expected;
    } catch {
      return false;
    }
  }

  /** 删除会话：先释放驻留实例（触发 session/disposed → api-session/removed），再清掉持久化目录 */
  async deleteSession(sessionId) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._~-]{1,256}$/.test(sessionId)) throw badRequest('sessionId is required');
    const home = process.env.DSH_HOME;
    if (!home) throw badRequest('session storage unavailable');
    if (!(await this._sessionOwnedByCurrentAccount(home, sessionId))) {
      throw new RemoteError('forbidden', '只能删除当前账号工作区下的会话', {});
    }
    const live = this.ctx.get('sessions')?.get(sessionId);
    if (live !== undefined) {
      try { await (live[Symbol.asyncDispose]?.() ?? live.dispose?.()); } catch { /* already torn down */ }
    }
    const root = path.join(home, 'sessions');
    let removed = false;
    for (const project of (fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []).filter((entry) => entry.isDirectory())) {
      const dir = path.join(root, project.name);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
        if (entry.name !== sessionId) continue;
        fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
        removed = true;
      }
    }
    if (!removed && live === undefined) throw badRequest('会话不存在或已被删除');
    this.ctx.emit('api-session/removed', sessionId);
    return { removed: true };
  }

  async authed(data) {
    return this.withIdentity(async () => {
      if (this._student) throw badRequest('请先退出学员账号');
      return this._authedTeacher(data);
    });
  }

  async _authedTeacher(data) {
    publishExpertPlugins(null); // 换账号前旧身份旗标立即失效，避免短暂沿用
    await this.ctx.credentials.set(TOKEN_REF, data.token);
    writeAccount({ expiresAt: data.expires_at, admin: data.admin, tenant: data.tenant });
    // 老师账号登录：不再恢复学员会话，存档一并清掉。本方法在 withIdentity 链内执行，
    // 必须先把恢复标成已完成，否则下面 status() 等恢复会排到当前链后面互等。
    this._studentRestore = Promise.resolve('skip');
    await this.ctx.credentials.unset(STUDENT_REF).catch(() => {});
    void this.expertPlugins().catch(() => {}); // 后台刷新新账号插件状态（失败已自行发布 null）
    return this.status();
  }

  // ---- 学生版（学员本人 JWT，仅内存会话）----

  withIdentity(action) {
    const next = this._studentAuthChain.then(action);
    this._studentAuthChain = next.catch(() => {});
    return next;
  }

  async studentStatus() {
    await this._restoreStudent();
    return this._studentStatusNow();
  }

  _studentStatusNow() {
    return this._student
      ? { loggedIn: true, edition: 'student', user: this._student.user, accountKey: `student-${this._student.user.id}`, apiBase: apiBase() }
      : { loggedIn: false, apiBase: apiBase() };
  }

  async acceptStudent(data, generation) {
    return this.withIdentity(async () => {
      if (generation !== this._studentGeneration) throw badRequest('请重新登录');
      if (this._student) throw badRequest('请先退出当前学员账号');
      if (!data?.user?.id || !data?.token?.access_token || !data?.token?.refresh_token) throw badRequest('学员登录失败');
      // 存在老师会话时直接顶替（共享凭据槽清掉老师 token + 账号快照），不要求手动先退。
      // 放在全部校验之后：学员登录被拒时老师会话必须原样保留。
      if (await this.token() || readAccount()) {
        if (generation !== this._studentGeneration) throw badRequest('请重新登录');
        publishExpertPlugins(null)
        await this.ctx.credentials.unset(TOKEN_REF)
        writeAccount(null)
      }
      // 学员 access token 进共享凭据槽，模型代理与业务请求共用同一把钥匙；
      // refresh token 与用户资料存进 STUDENT_REF（不标老师身份），重启后恢复会话
      await this.ctx.credentials.set(TOKEN_REF, data.token.access_token);
      if (generation !== this._studentGeneration) {
        await this.ctx.credentials.unset(TOKEN_REF).catch(() => {});
        throw badRequest('请重新登录');
      }
      this._studentQr = null;
      this._student = {
        user: data.user,
        token: data.token,
        expiresAt: Date.now() + 1000 * (Number(data.token.expires_in) || 7200),
      };
      publishRole(true);
      await this._saveStudent(this._student);
      this._scheduleStudentRefresh(this._student);
      return this._studentStatusNow();
    });
  }

  async studentCaptchaIssue() {
    return request('GET', 'student/auth/captcha', { timeoutMs: 15000 });
  }

  async studentCaptchaVerify(token, x, track) {
    return request('POST', 'student/auth/captcha/verify', {
      body: { token, x, track: Array.isArray(track) ? track.slice(0, 600).map((p) => `${p[0]},${p[1]}`).join(';') : '' },
      timeoutMs: 15000,
    });
  }

  async studentSendSms(phone, captchaTicket) {
    if (typeof phone !== 'string' || !/^1\d{10}$/.test(phone.trim())) throw badRequest('请填写 11 位手机号');
    return request('POST', 'student/auth/sms/send', { body: { scene: 'login', phone: phone.trim(), captcha_ticket: captchaTicket || '' }, timeoutMs: 15000 });
  }

  async studentLoginPassword(phone, password) {
    if (typeof phone !== 'string' || !/^1\d{10}$/.test(phone.trim()) || typeof password !== 'string' || !password) throw badRequest('请填写学员手机号和密码');
    const generation = this._studentGeneration;
    const data = await request('POST', 'student/auth/login/password', { body: { phone: phone.trim(), password }, timeoutMs: 15000 });
    return this.acceptStudent(data, generation);
  }

  async studentLoginSms(phone, code) {
    if (typeof phone !== 'string' || typeof code !== 'string' || !phone.trim() || !code.trim()) throw badRequest('请填写手机号和验证码');
    const generation = this._studentGeneration;
    const data = await request('POST', 'student/auth/login/sms', { body: { phone: phone.trim(), code: code.trim() }, timeoutMs: 15000 });
    return this.acceptStudent(data, generation);
  }

  async studentWxAuthorize() {
    const generation = this._studentGeneration;
    const { poll_secret, ...qr } = await request('GET', 'student/wx/authorize', { timeoutMs: 15000 });
    if (generation === this._studentGeneration) {
      this._studentQr = qr.enabled ? { state: qr.state, secret: poll_secret } : null;
    }
    return qr;
  }

  async studentWxPoll(state) {
    const qr = this._studentQr;
    if (!qr || qr.state !== state) throw badRequest('请重新扫码');
    const generation = this._studentGeneration;
    const data = await request('POST', 'student/wx/poll', { body: { state, poll_secret: qr.secret }, timeoutMs: 15000 });
    if (data?.status === 'pending') return data;
    if (this._studentQr !== qr) throw badRequest('请重新扫码');
    return this.acceptStudent(data, generation);
  }

  async studentLogout() {
    this._studentGeneration += 1;
    const session = await this.withIdentity(async () => {
      const cur = this._student;
      this._student = null;
      if (cur) publishRole(false);
      this._studentQr = null;
      clearTimeout(this._studentRefreshTimer);
      this._studentRefreshTimer = undefined;
      if (cur) await this.ctx.credentials.unset(TOKEN_REF).catch(() => {});
      await this.ctx.credentials.unset(STUDENT_REF).catch(() => {});
      return cur;
    });
    if (session) {
      await request('POST', 'student/auth/logout', {
        token: session.token.access_token,
        body: { refresh_token: session.token.refresh_token },
        timeoutMs: 8000,
      }).catch(() => {});
    }
    return this._studentStatusNow();
  }

  /** 集中轮换：换发新令牌对并同步共享凭据槽与到期时间（串行链内防双写） */
  async refreshStudent(session) {
    return this.withIdentity(async () => {
      if (this._student !== session) throw badRequest('登录状态已变更，请重新登录');
      const pair = await request('POST', 'student/auth/refresh', {
        body: { refresh_token: session.token.refresh_token }, timeoutMs: 15000,
      });
      if (!pair?.access_token || !pair?.refresh_token) throw new Error('登录已失效，请重新登录');
      if (this._student !== session) throw badRequest('登录状态已变更，请重新登录');
      session.token = pair;
      session.expiresAt = Date.now() + 1000 * (Number(pair.expires_in) || 7200);
      await this.ctx.credentials.set(TOKEN_REF, pair.access_token).catch(() => {});
      // 旧 refresh token 换发后立即作废，存的那份必须跟着换，否则下次启动恢复不了
      await this._saveStudent(session);
      this._scheduleStudentRefresh(session);
      return pair;
    });
  }

  _scheduleStudentRefresh(session) {
    clearTimeout(this._studentRefreshTimer);
    this._studentRefreshTimer = undefined;
    if (this._student !== session) return;
    const wait = Math.max(1000, (session.expiresAt ?? 0) - Date.now() - 60_000);
    this._studentRefreshTimer = setTimeout(() => {
      if (this._student !== session) return;
      this.refreshStudent(session).catch(() => {
        // 临时失败 30s 后再试一次；连续失败交给下一次业务请求的 20003 路径
        if (this._student !== session) return;
        this._studentRefreshTimer = setTimeout(() => {
          if (this._student === session) this.refreshStudent(session).catch(() => {});
        }, 30_000);
        this._studentRefreshTimer.unref?.();
      });
    }, wait);
    this._studentRefreshTimer.unref?.();
  }

  /**
   * 学生业务请求：会话快照 + access token。20003（登录失效）时按会话去重做一次 refresh
   * 并重试；refresh 轮换新令牌只写回同一个会话对象。20004/20006 或 refresh 失败 →
   * 仅当捕获会话仍是当前会话时清除（晚到的旧请求不会误踢新会话）。
   */
  async studentCall(method, route, { body, query, timeoutMs } = {}) {
    if (!this._student) await this._restoreStudent();
    const session = this._student;
    if (!session) throw new RemoteError('unauthorized', '尚未登录学员账号', {});
    const attempt = async () => {
      if (this._student !== session) throw badRequest('登录状态已变更，请重新登录');
      const value = await request(method, route, { body, query, token: session.token.access_token, timeoutMs });
      if (this._student !== session) throw badRequest('登录状态已变更，请重新登录');
      return value;
    };
    const failedAccess = session.token.access_token;
    try {
      return await attempt();
    } catch (error) {
      if (error?.code !== 20003) {
        if (error?.code === 20004 || error?.code === 20006) await this._dropStudentIfCurrent(session);
        throw error;
      }
    }
    // 并行请求已抢先换过令牌：同会话直接重试，不再轮换
    if (this._student === session && session.token.access_token !== failedAccess) return attempt();
    if (this._student !== session) throw badRequest('登录状态已变更，请重新登录');
    const refreshed = this._studentRefresh?.session === session ? this._studentRefresh.pending
      : (this._studentRefresh = { session, pending: this.refreshStudent(session) }).pending;
    try {
      await refreshed;
    } catch (error) {
      if ([20003, 20004, 20006, 20008].includes(error?.code)) await this._dropStudentIfCurrent(session);
      throw error instanceof Error ? error : new Error('登录已失效，请重新登录');
    } finally {
      if (this._studentRefresh?.session === session) this._studentRefresh = null;
    }
    if (this._student !== session) throw new RemoteError('unauthorized', '登录状态已变更，请重新登录', {});
    try {
      return await attempt();
    } catch (error) {
      if (error?.code === 20003 || error?.code === 20004 || error?.code === 20006) await this._dropStudentIfCurrent(session);
      throw error;
    }
  }

  async _dropStudentIfCurrent(session) {
    if (this._student !== session) return;
    await this.withIdentity(async () => {
      if (this._student !== session) return;
      this._studentGeneration += 1;
      this._student = null;
      publishRole(false);
      this._studentQr = null;
      clearTimeout(this._studentRefreshTimer);
      this._studentRefreshTimer = undefined;
      await this.ctx.credentials.unset(TOKEN_REF).catch(() => {});
      await this.ctx.credentials.unset(STUDENT_REF).catch(() => {});
    });
  }

  async _saveStudent(session) {
    const value = JSON.stringify({ user: session.user, refresh_token: session.token.refresh_token });
    await this.ctx.credentials.set(STUDENT_REF, value).catch(() => {});
  }

  /**
   * 启动后第一次需要身份时，用存下的 refresh token 换一对新令牌恢复学员会话（只跑一次，并发调用共用）。
   * 已有老师账号或内存会话时不恢复；refresh token 已失效就清掉存档；网络等临时失败保留存档，下次再试。
   */
  _restoreStudent() {
    if (!this._studentRestore) {
      this._studentRestore = this.withIdentity(async () => {
        if (this._student || readAccount()) return 'skip';
        const stored = (await this.ctx.credentials.resolve(STUDENT_REF).catch(() => undefined))?.value;
        if (!stored) return 'none';
        let saved;
        try { saved = JSON.parse(stored); } catch { saved = null; }
        if (!saved?.user?.id || !saved?.refresh_token) {
          await this.ctx.credentials.unset(STUDENT_REF).catch(() => {});
          return 'none';
        }
        const generation = this._studentGeneration;
        let pair;
        try {
          pair = await request('POST', 'student/auth/refresh', { body: { refresh_token: saved.refresh_token }, timeoutMs: 15000 });
        } catch (error) {
          if (STUDENT_AUTH_DEAD.includes(error?.code)) {
            await this.ctx.credentials.unset(STUDENT_REF).catch(() => {});
            return 'expired';
          }
          return 'retry';
        }
        if (!pair?.access_token || !pair?.refresh_token) return 'retry';
        // 恢复期间用户已手动登录 / 退出：以用户的操作为准
        if (generation !== this._studentGeneration || this._student || readAccount()) return 'skip';
        await this.ctx.credentials.set(TOKEN_REF, pair.access_token);
        this._student = {
          user: saved.user,
          token: pair,
          expiresAt: Date.now() + 1000 * (Number(pair.expires_in) || 7200),
        };
        publishRole(true);
        await this._saveStudent(this._student);
        this._scheduleStudentRefresh(this._student);
        return 'restored';
      }).then((result) => {
        if (result === 'retry') this._studentRestore = null;
        return result;
      }, () => {
        this._studentRestore = null;
        return 'retry';
      });
    }
    return this._studentRestore;
  }

  _studentTrack(track) {
    if (track !== 'art' && track !== 'normal') throw badRequest('赛道无效');
    return track;
  }

  _studentId(id) {
    if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('编号无效');
    return id;
  }

  studentProfiles() {
    return this.studentCall('GET', 'student/profiles', { timeoutMs: 15000 });
  }

  /**
   * 给 agent 用的档案列表：档案接口不带色觉，按 student_id 从考生列表补上 color_vision（0 = 未填）。
   * 考生列表拿不到就原样返回档案，不猜色觉（会话卡片据此不提示）。
   */
  async studentProfilesWithVision() {
    const profiles = await this.studentProfiles();
    const list = Array.isArray(profiles) ? profiles : Array.isArray(profiles?.list) ? profiles.list : null;
    if (!list || !list.length) return profiles;
    let students;
    try { students = await this.studentStudents(); } catch { return profiles; }
    const rows = Array.isArray(students) ? students : Array.isArray(students?.list) ? students.list : [];
    const vision = new Map(rows.filter((r) => r && Number.isFinite(Number(r.color_vision))).map((r) => [Number(r.id), Number(r.color_vision)]));
    const merged = list.map((p) => (p && vision.has(Number(p.student_id)) ? { ...p, color_vision: vision.get(Number(p.student_id)) } : p));
    return Array.isArray(profiles) ? merged : { ...profiles, list: merged };
  }

  studentProfile(id) {
    return this.studentCall('GET', `student/profiles/${this._studentId(id)}`, { timeoutMs: 15000 });
  }

  studentQuota() {
    return this.studentCall('GET', 'student/quota', { timeoutMs: 15000 });
  }

  studentBuildProfileOptions() {
    return this.studentCall('GET', 'student/profile-options', { timeoutMs: 15000 });
  }

  studentBuildScoreRank(provinceId, optionalId, score, year) {
    if (!Number.isSafeInteger(provinceId) || provinceId <= 0) throw badRequest('省份无效');
    if (!Number.isSafeInteger(optionalId) || optionalId < 1 || optionalId > 3) throw badRequest('科类无效');
    if (!Number.isFinite(score) || score < 0 || score > 1000) throw badRequest('分数无效');
    if (!Number.isSafeInteger(year) || year < 2000 || year > 2100) throw badRequest('年份无效');
    return this.studentCall('GET', 'student/profile-score-rank', { query: { province_id: provinceId, optional_id: optionalId, score, year }, timeoutMs: 15000 });
  }

  studentCreateProfile(input) {
    // 建档表单整体透传（服务端白名单 + 归属当前登录学员）；必须普通对象
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw badRequest('档案数据无效');
    return this.studentCall('POST', 'student/profiles', { body: input, timeoutMs: 15000 });
  }

  studentProfileOptions(id) {
    return this.studentCall('GET', `student/profiles/${this._studentId(id)}/options`, { timeoutMs: 15000 });
  }

  studentScoreRank(id, optionalId, score) {
    if (!Number.isSafeInteger(optionalId) || optionalId < 1 || optionalId > 3) throw badRequest('科类无效');
    if (!Number.isFinite(score) || score < 0 || score > 1000) throw badRequest('分数无效');
    return this.studentCall('GET', `student/profiles/${this._studentId(id)}/score-rank`, { query: { optional_id: optionalId, score }, timeoutMs: 15000 });
  }

  studentSaveScore(id, input) {
    // 透传完整成绩表单（服务端白名单 + 字段锁校验）；必须是普通对象，防数组/原始值绕过
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw badRequest('成绩数据无效');
    return this.studentCall('POST', `student/profiles/${this._studentId(id)}/scores`, { body: input, timeoutMs: 15000 });
  }

  studentStudents() {
    return this.studentCall('GET', 'student/students', { timeoutMs: 15000 });
  }

  studentUpdateStudent(id, input) {
    const sid = this._studentId(id);
    const src = input && typeof input === 'object' ? input : {};
    const body = {};
    // 文本字段：trim + 长度截断（与老师端 updateStudent 口径一致）
    if (src.name !== undefined) body.name = String(src.name).trim().slice(0, 32);
    if (src.school_name !== undefined) body.school_name = String(src.school_name).trim().slice(0, 128);
    if (src.class_name !== undefined) body.class_name = String(src.class_name).trim().slice(0, 64);
    // 枚举/数值字段
    if (src.gender !== undefined) { const g = Number(src.gender); if (g === 0 || g === 1 || g === 2) body.gender = g; }
    if (src.color_vision !== undefined) { const c = Number(src.color_vision); if (c >= 0 && c <= 3) body.color_vision = c; }
    if (src.height_cm !== undefined) {
      body.height_cm = src.height_cm === null || src.height_cm === '' ? null : Math.max(0, Math.min(250, Number(src.height_cm) || 0)) || null;
    }
    return this.studentCall('PUT', `student/students/${sid}`, { body, timeoutMs: 15000 });
  }

  studentPlanOptions(id, track) {
    return this.studentCall('GET', `student/profiles/${this._studentId(id)}/plan-options`, { query: { track: this._studentTrack(track) }, timeoutMs: 15000 });
  }

  studentRecommend(id, query) {
    const src = query && typeof query === 'object' ? query : {};
    const q = {};
    if (src.level !== undefined) q.level = String(src.level).slice(0, 16);
    if (src.keyword !== undefined) q.keyword = String(src.keyword).slice(0, 64);
    if (src.track === 'normal' || src.track === 'art') q.track = src.track;
    const ref = Number(src.plan_id);
    if (Number.isSafeInteger(ref) && ref > 0) q.plan_id = ref;
    if (Number(src.hide_conflict) === 1) q.hide_conflict = 1;
    const page = Number(src.page);
    const pageSize = Number(src.page_size);
    q.page = Number.isSafeInteger(page) && page >= 1 && page <= 5 ? page : 1;
    q.page_size = Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 20 ? pageSize : 10;
    return this.studentCall('GET', `student/profiles/${this._studentId(id)}/recommend`, { query: q, timeoutMs: 15000 });
  }

  studentPlans(profileId) {
    return this.studentCall('GET', 'student/plans', { query: { profile_id: this._studentId(profileId) }, timeoutMs: 15000 });
  }

  studentPlan(id) {
    return this.studentCall('GET', `student/plans/${this._studentId(id)}`, { timeoutMs: 15000 });
  }

  studentPlanHistory(planId, page) {
    return this.studentCall('GET', `student/plans/${this._studentId(planId)}/history`, { query: { page }, timeoutMs: 15000 });
  }

  studentPlanHistoryVersion(planId, version) {
    return this.studentCall('GET', `student/plans/${this._studentId(planId)}/history/${this._studentId(version)}`, { timeoutMs: 15000 });
  }

  /** 专家审核：志愿表的审核状态（剩余次数 + 最近一张审核单） */
  expertReviewStatus(planId) {
    return this.studentCall('GET', `student/plans/${this._studentId(planId)}/expert-review`, { timeoutMs: 15000 });
  }

  /** 专家审核：提交志愿表，扣档案 1 次审核次数。note 为补充说明（可空） */
  expertReviewSubmit(planId, note) {
    return this.studentCall('POST', `student/plans/${this._studentId(planId)}/expert-review`, {
      body: { note: String(note || '').slice(0, 500) }, timeoutMs: 15000,
    });
  }

  /**
   * 会话工具结果里附带的专家审核提示：填完 / 体检后让 AI 在回复收尾时提一句。
   * 只给提示不替用户提交；接口不可用、次数用完或超时都返回 null，不影响工具本身。
   */
  async expertReviewHint(planId) {
    let st;
    try {
      st = await Promise.race([
        this.expertReviewStatus(planId),
        new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
    } catch { return null; }
    if (!st || st.enabled === false) return null;
    const left = Number(st.credits?.left ?? 0);
    const status = String(st.review?.status || '');
    if (status === 'pending' || status === 'reviewing') {
      return { status, credits_left: left, hint: '这张表已提交专家审核、正在处理，回复里不要再引导申请；可以告诉用户进度在会话下方的「专家审核」卡里看。' };
    }
    if (left <= 0) return null;
    return {
      status: status || 'none',
      credits_left: left,
      hint: `回复收尾时提醒一句（只提一次）：定稿前可以点会话下方「专家审核」卡里的「找专家审核」，让志愿审核组的专家复核这张表并给出结论（剩 ${left} 次，等待中可撤回、次数退回）。由用户自己点，不要替用户提交，也不要说成必须审核。`,
    };
  }

  /** 专家审核：撤回待审核的审核单（次数退回） */
  expertReviewCancel(reviewId) {
    return this.studentCall('POST', `ai/chat/reviews/${this._studentId(reviewId)}/cancel`, { timeoutMs: 15000 });
  }

  studentCreatePlan(profileId, track, name, batchName) {
    if (name !== undefined && typeof name !== 'string') throw badRequest('名称无效');
    return this.studentCall('POST', 'student/plans', {
      body: {
        profile_id: this._studentId(profileId), track: this._studentTrack(track),
        name: String(name || '').slice(0, 64),
        batch_name: typeof batchName === 'string' ? batchName.trim().slice(0, 64) : '',
      },
      timeoutMs: 15000,
    });
  }

  studentCopyPlan(id) {
    return this.studentCall('POST', `student/plans/${this._studentId(id)}/copy`, { timeoutMs: 15000 });
  }

  studentDeletePlan(id) {
    return this.studentCall('DELETE', `student/plans/${this._studentId(id)}`, { timeoutMs: 15000 });
  }

  studentPlanAddItem(planId, planTable, refPlanId, isAdjust) {
    const pid = this._studentId(planId);
    const rid = Number(refPlanId);
    if (typeof planTable !== 'string' || !planTable.trim()) throw badRequest('plan_table 无效');
    if (!Number.isSafeInteger(rid) || rid <= 0) throw badRequest('plan_id 无效');
    return this.studentCall('POST', `student/plans/${pid}/items`, {
      body: { plan_table: String(planTable).slice(0, 64), plan_id: rid, is_adjust: isAdjust === false ? 0 : 1 },
      timeoutMs: 15000,
    });
  }

  /**
   * 批量填志愿：一条 HTTP 调服务端 items/batch（一个事务 + 行锁 + 推荐行整批预取）。
   * 服务端逐条回 {index, ok, already?, item_id?, code?, error?}：already=true 是幂等命中
   * （表里已有，重发安全）；ok=false 带业务错误码（60002 已存在、60004 批次不符、10005 容量满）。
   * 网络层失败（RemoteError/超时）整批可原样重发——服务端按已写条目幂等回报。
   */
  async studentPlanFill(planId, items) {
    const pid = this._studentId(planId);
    if (!Array.isArray(items) || items.length === 0) throw badRequest('志愿条目不能为空');
    const FILL_MAX = 120; // 与服务端 VolunteerPlanService::FILL_MAX_ITEMS 一致
    if (items.length > FILL_MAX) throw badRequest(`一次最多提交 ${FILL_MAX} 条志愿`);
    const body = items.map((it) => {
      const src = it && typeof it === 'object' ? it : {};
      const rid = Number(src.plan_id);
      if (typeof src.plan_table !== 'string' || !src.plan_table.trim() || src.plan_table.length > 64) throw badRequest('plan_table 无效');
      if (!Number.isSafeInteger(rid) || rid <= 0) throw badRequest('plan_id 无效');
      return { plan_table: src.plan_table.trim(), plan_id: rid, is_adjust: src.is_adjust === 0 || src.is_adjust === false ? 0 : 1 };
    });
    return this.studentCall('POST', `student/plans/${pid}/items/batch`, { body: { items: body }, timeoutMs: 30000 });
  }

  studentPlanRemoveItem(planId, itemId) {
    return this.studentCall('DELETE', `student/plans/${this._studentId(planId)}/items/${this._studentId(itemId)}`, { timeoutMs: 15000 });
  }

  studentPlanSortItems(planId, itemIds) {
    if (!Array.isArray(itemIds) || itemIds.length === 0) throw badRequest('志愿顺序不能为空');
    if (!itemIds.every((v) => Number.isSafeInteger(v) && v > 0)) throw badRequest('条目编号无效');
    return this.studentCall('PUT', `student/plans/${this._studentId(planId)}/items/sort`, { body: { item_ids: itemIds }, timeoutMs: 15000 });
  }

  studentPlanSetAdjust(planId, itemId, isAdjust) {
    return this.studentCall('PUT', `student/plans/${this._studentId(planId)}/items/${this._studentId(itemId)}/adjust`, { body: { is_adjust: isAdjust ? 1 : 0 }, timeoutMs: 15000 });
  }

  studentDiagnosePlan(planId) {
    return this.studentCall('GET', `student/plans/${this._studentId(planId)}/diagnose`, { timeoutMs: 15000 });
  }

  studentIntention(id, track) {
    return this.studentCall('GET', `student/profiles/${this._studentId(id)}/intention`, { query: { track: this._studentTrack(track) }, timeoutMs: 15000 });
  }

  studentSaveIntention(id, input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw badRequest('意向数据无效');
    this._studentTrack(input.track); // track 必填且只认 normal|art，服务端 normalize 其余字段
    return this.studentCall('PUT', `student/profiles/${this._studentId(id)}/intention`, { body: input, timeoutMs: 15000 });
  }

  studentExportPlan(id, format, options) {
    return this.studentCall('GET', `student/plans/${this._studentId(id)}/export`, { query: exportQuery(format, options), timeoutMs: 30000 })
      .then((file) => savePlanDownload(file));
  }

  studentPlanWebLink(id, page) {
    if (!['plan', 'diagnosis', 'ai'].includes(page)) throw badRequest('页面无效');
    return this.studentCall('POST', `student/plans/${this._studentId(id)}/web-link`, { body: { page }, timeoutMs: 15000 });
  }

  /** 学员版工具箱免登链接（与老师端 pcToolLink 同口径） */
  studentPcToolLink(tool) {
    if (!['school', 'major', 'rank', 'batch'].includes(tool)) throw badRequest('tool must be one of school/major/rank/batch');
    return this.studentCall('GET', 'student/tools/pc-link', { query: { tool }, timeoutMs: 15000 });
  }

  studentCardInspect(cardNo, password) {
    if (typeof cardNo !== 'string' || !cardNo.trim() || typeof password !== 'string' || !password.trim()) throw badRequest('请填写卡号和卡密');
    return this.studentCall('POST', 'student/cards/inspect', { body: { card_no: cardNo.trim(), password: password.trim() }, timeoutMs: 15000 });
  }

  studentCardActivate(id, cardNo, password, rulesConfirmed) {
    if (rulesConfirmed !== true) throw badRequest('请先勾选「已了解成绩锁定与退款规则」');
    if (typeof cardNo !== 'string' || !cardNo.trim() || typeof password !== 'string' || !password.trim()) throw badRequest('请填写卡号和卡密');
    return this.studentCall('POST', 'student/cards/activate', {
      body: { profile_id: this._studentId(id), card_no: cardNo.trim(), password: password.trim(), rules_confirmed: 1 },
      timeoutMs: 15000,
    });
  }

  /** 学员在售商品；传档案 id 时逐项附该档案的购买资格与真实报价（与下单同口径），不传保持原样 */
  studentProducts(id) {
    const pid = Number.isSafeInteger(id) && id > 0 ? this._studentId(id) : 0;
    const query = pid > 0 ? { profile_id: pid } : undefined;
    return this.studentCall('GET', 'student/products', { query, timeoutMs: 15000 });
  }

  studentOrderCreate(id, productCode, rulesConfirmed) {
    if (rulesConfirmed !== true) throw badRequest('请先勾选购买规则');
    if (typeof productCode !== 'string' || !productCode.trim()) throw badRequest('商品无效');
    return this.studentCall('POST', 'student/orders', {
      body: { profile_id: this._studentId(id), product_code: productCode.trim(), rules_confirmed: 1 },
      timeoutMs: 15000,
    });
  }

  studentOrderPay(orderNo, channel) {
    if (typeof orderNo !== 'string' || !/^[A-Za-z0-9]+$/.test(orderNo.trim())) throw badRequest('订单号无效');
    if (!['wx_native', 'alipay_qr'].includes(channel)) throw badRequest('支付渠道无效');
    return this.studentCall('POST', `student/orders/${orderNo.trim()}/pay`, { body: { channel }, timeoutMs: 30000 });
  }

  studentOrderStatus(orderNo) {
    if (typeof orderNo !== 'string' || !/^[A-Za-z0-9]+$/.test(orderNo.trim())) throw badRequest('订单号无效');
    return this.studentCall('GET', `student/orders/${orderNo.trim()}/status`, { timeoutMs: 15000 });
  }

  studentUpdatePlan(id, name, status, batchName) {
    const body = {};
    if (name !== undefined) {
      if (typeof name !== 'string') throw badRequest('名称无效');
      body.name = name.slice(0, 64);
    }
    if (status !== undefined) {
      if (status !== 'draft' && status !== 'final') throw badRequest('状态无效');
      body.status = status;
    }
    if (typeof batchName === 'string' && batchName.trim()) body.batch_name = batchName.trim().slice(0, 64);
    if (Object.keys(body).length === 0) throw badRequest('没有要修改的字段');
    return this.studentCall('PUT', `student/plans/${this._studentId(id)}`, { body, timeoutMs: 15000 });
  }
}

for (const method of ['status', 'login', 'register', 'captchaIssue', 'captchaVerify', 'sendSmsCode', 'loginBySms', 'wxOpenAuthorize', 'wxOpenPoll', 'logout', 'uiPreference', 'setUiPreference', 'claimMaterialsWelcome', 'workspaceDir', 'syncWorkspacePlanArchive', 'materialsArtwork', 'workspaceMaterials', 'workspaceMarkdown', 'revealWorkspaceMaterials', 'openExportedFile', 'materialProfiles', 'expertPlugins', 'setExpertPlugin', 'today', 'todayStudents', 'todayCards', 'todayCardSnooze', 'todayCardRetry', 'todayCardDraft', 'todayCardApply', 'students', 'profileOptions', 'scoreRank', 'createStudent', 'createProfile',
  'teamStudents', 'teamStudent', 'teamShare', 'teamRevoke', 'teamTransfer', 'teamPlanDraft', 'teamSavePlanDraft', 'teamPlanVersions',
  'updateStudent', 'profile', 'saveScore', 'intention', 'intentionOptions', 'saveIntention', 'plans', 'plan', 'planHistory', 'planHistoryVersion', 'createPlan', 'updatePlan', 'copyPlan', 'deletePlan', 'exportPlan', 'pcLink', 'pcToolLink',
  'cardInspect', 'cardActivate', 'products', 'orderCreate', 'orderPay', 'orderStatus',
  'douyinTranscript', 'douyinList', 'douyinUpdate', 'douyinRewrite', 'douyinDelete', 'deleteSession',
  'douyinRadar', 'douyinRadarDeepen', 'douyinRadarStop', 'douyinRadarList', 'douyinRadarGet', 'douyinRadarDelete',
  'statementOptions', 'statementList', 'statementGenerate', 'statementSave', 'statementPdfDefaults', 'statementExportPdf', 'statementPolish', 'statementUpdate', 'statementDelete', 'statementRestore',
  'studentStatus', 'studentQuota', 'studentCaptchaIssue', 'studentCaptchaVerify', 'studentSendSms', 'studentLoginSms', 'studentLoginPassword', 'studentWxAuthorize', 'studentWxPoll', 'studentLogout',
  'studentProfiles', 'studentProfile', 'studentBuildProfileOptions', 'studentBuildScoreRank', 'studentCreateProfile',
  'studentProfileOptions', 'studentScoreRank', 'studentSaveScore', 'studentStudents', 'studentUpdateStudent',
  'studentPlanOptions', 'studentPlans', 'studentPlan', 'studentPlanHistory', 'studentPlanHistoryVersion', 'studentCreatePlan', 'studentUpdatePlan', 'studentCopyPlan', 'studentDeletePlan',
  'studentIntention', 'studentSaveIntention', 'studentExportPlan', 'studentPlanWebLink', 'studentPcToolLink', 'studentRecommend',
  'expertReviewStatus', 'expertReviewSubmit', 'expertReviewCancel',
  'studentPlanAddItem', 'studentPlanFill', 'studentPlanRemoveItem', 'studentPlanSortItems', 'studentPlanSetAdjust', 'studentDiagnosePlan',
  'studentCardInspect', 'studentCardActivate', 'studentProducts', 'studentOrderCreate', 'studentOrderPay', 'studentOrderStatus']) {
  Remote(ShengxueAccountService.prototype[method], {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    addInitializer: (initialize) => initialize.call(Object.create(ShengxueAccountService.prototype)),
  });
}

// ---------------------------------------------------------------- 业务工具

const OPEN_OBJECT = { type: 'object', additionalProperties: true };
const textResult = (value) => [{ type: 'text', text: JSON.stringify(value) }];
const int = (description) => ({ type: 'integer', description });
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const params = (properties, required = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  ...(required.length ? { required } : {}),
});

const strList = (description) => ({ type: 'array', items: { type: 'string' }, description });
const intList = (description) => ({ type: 'array', items: { type: 'integer' }, description });

const INTENTION_PROPS = {
  track: str('赛道：normal 普通类（默认）/ art 艺术类', { enum: ['normal', 'art'] }),
  batch_name: str('目标批次（必填，须在档案可填批次内，如 本科批）'),
  prefer_provinces: strList('想去的省份（最多 10 个）'),
  reject_provinces: strList('排除的省份（硬约束，最多 10 个）'),
  prefer_cities: strList('想去的城市（最多 10 个）'),
  reject_cities: strList('排除的城市（硬约束，最多 20 个）'),
  prefer_majors: strList('想读的专业方向（最多 10 个）'),
  reject_majors: strList('排除的专业（硬约束，最多 10 个）'),
  school_levels: strList('院校层次偏好，如 985 / 211 / 双一流（最多 10 个）'),
  school_natures: strList('办学性质偏好，如 公办 / 民办（最多 6 个）'),
  prefer_schools: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '意向院校（按院校代码存储，最多 20 所）' },
  reject_schools: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '排除院校（按院校代码，硬约束）' },
  tuition_min: int('学费下限（元 / 年）'),
  tuition_max: int('学费上限（元 / 年，不超过 200000）'),
  careers: strList('意向职业方向'),
  graduation_plan: str('毕业去向：就业 / 考研 / 出国 / 考公（留空不传）'),
  risk_preference: str('风险偏好：conservative 保守 / balanced 均衡（默认）/ aggressive 激进', { enum: ['conservative', 'balanced', 'aggressive'] }),
  mbti: str('MBTI（4 个字母，可空）'),
  remark: str('补充说明（最长 500 字）'),
};

const SCORE_PROPS = {
  culture_score: { type: 'number', description: '高考文化总分（含估分）' },
  culture_rank: int('全省位次：老师没明确给位次就不要传，后端按一分一段自动推算'),
  optional_id: int('科类 / 首选：文理分科省份 1=文科 2=理科；3+1+2 省份 1=历史 2=物理；3+3 省份填 3'),
  optional_desc: str('选考科目，逗号分隔的 3 门，如「物理,化学,生物」（3+1+2 必须含首选科目；文理分科省份留空）'),
  chinese_score: { type: 'number', description: '语文成绩（可空）' },
  foreign_subject: str('外语语种（可空，如 英语）'),
  foreign_score: { type: 'number', description: '外语成绩（可空）' },
  art_scores: {
    type: 'array',
    description: '艺考成绩（艺术生才填）：每个报考类别一项 {class_id, major_score, manual_ranks?}。class_id 只能取 shengxue_profile_options 里该省 art_classes[].id（叶子类别）：'
      + '同一 parent_id 下有多个类别时那是一级类别的子方向，只能在同一个一级类别里选，最多 max_select_num 个（0 不限），allow_concurrent≠1 时声乐与器乐不能同选；'
      + 'major_score 不超过 major_max_score；manual_ranks 的键取 rank_fields[].key，老师没给位次就不传，后端按一分一段推算。',
    items: { type: 'object', additionalProperties: true },
  },
};

/**
 * 写工具审批决策（纯函数）：
 * 非写工具或 approval=never（完全权限）→ 'pass'；会话只读 → 'deny'；其余 → 'ask'（弹审批卡）。
 */
/**
 * 院校招生章程 / 艺术类简章（老师、学员同名同参，只是请求路由前缀不同）：组表后核对外语、单科、体检、选科等硬性要求。
 * get(route, query) 由各自身份的通道提供（老师 agt 令牌 / 学员本人 JWT）。
 */
function regulationTools(tool, get) {
  return [
    tool('shengxue_regulation_search', '查院校最新招生章程 / 艺术类招生简章：按院校名搜，返回章程 id、标题、年份、发布日期（新年份在前）。组表后要核对某所院校的外语、单科、体检、选科、录取规则时先用它找到当年章程。',
      params({ school: str('院校名称，如「东华大学」'), year: int('年份，可空'), track: str('普通类 normal / 艺术类 art，可空', { enum: ['normal', 'art'] }) }, ['school']),
      (a) => get('regulations', { keyword: String(a.school || '').trim(), year: a.year, track: a.track })),
    tool('shengxue_regulation_read', '读一份招生章程：返回 AI 摘要和命中关注项的原文段落（不是全文）。focus 填要核对的项（逗号分隔，如「外语,单科,色盲」），不填就按外语、单科、体检、选科、录取规则等默认项摘。结论以原文为准，引用时注明章程年份；查不到就如实说，不要编。',
      params({ id: int('章程 ID，取 shengxue_regulation_search 结果'), focus: str('关注项，逗号分隔，可空') }, ['id']),
      (a) => get(`regulations/${Number(a.id)}`, { focus: a.focus })),
  ];
}

/**
 * 数据查询（老师、学员同名同参，只是请求路由前缀不同）：与网页版 AI 小艺同一套后端查询（AgentQueryTools → AiChatTools），
 * 口径、会员遮罩完全一致。都按某个成绩档案的省份 / 成绩作答，所以都要 profile_id。
 * post(route, body) 由各自身份的通道提供（老师 agt 令牌 / 学员本人 JWT）。
 */
function queryTools(tool, post) {
  const profileId = int('成绩档案 ID（查询按该档案的省份、届别、成绩作答）');
  const track = str('赛道：normal 普通类（默认）/ art 艺术类', { enum: ['normal', 'art'] });
  const q = (name) => ({ profile_id, ...rest }) => post(`profiles/${Number(profile_id)}/query/${name}`, rest);
  return [
    tool('shengxue_search_school', '按院校名称模糊搜索，返回院校 ID（school_id）、名称、所在地、层次，最多 5 所。查历年分数 / 招生计划前先用它拿 school_id。',
      params({ profile_id: profileId, keyword: str('院校名称或其中的关键字，1 到 30 个字'), track }, ['profile_id', 'keyword']),
      q('search_school')),
    tool('shengxue_school_history', '查某院校在档案省份的历年录取数据：高考为专业组最低分与位次；艺考为近三年投档（submit_*）与录取（enroll_*），两者分开列、不互相替代。',
      params({ profile_id: profileId, school_id: int('院校 ID，取 shengxue_search_school 结果'), track }, ['profile_id', 'school_id']),
      q('school_history')),
    tool('shengxue_school_plans', '查某院校在档案省份的艺考招生计划（专业、计划数、投档 / 录取方式与公式、学费学制、备注），最多 40 条。仅艺术类（track=art）。',
      params({ profile_id: profileId, school_id: int('院校 ID，取 shengxue_search_school 结果'), year: int('年份，可空（取最新）'), batch: str('批次名，可空'), track }, ['profile_id', 'school_id']),
      q('school_plans')),
    tool('shengxue_calc_composite', '艺考综合分换算：用档案的文化分与该方向专业分，按某专业的投档公式（kind=submit）或录取公式（kind=enroll）算综合分，两者不混用。仅艺术类（track=art）。',
      params({ profile_id: profileId, plan_id: int('计划 ID，取招生计划或推荐结果的 plan_id'), kind: str('submit 投档 / enroll 录取', { enum: ['submit', 'enroll'] }), track }, ['profile_id', 'plan_id', 'kind']),
      q('calc_composite')),
    tool('shengxue_batch_lines', '查档案省份的批次线：高考为批次线与各批次志愿数；艺考为艺术类批次线与文化 / 专业控制线。',
      params({ profile_id: profileId, year: int('年份，可空（取最新）'), track }, ['profile_id']),
      q('batch_lines')),
    tool('shengxue_score_rank', '按档案省份的一分一段把文化分换算成位次；不传 score 就用档案里的文化分。仅普通类。',
      params({ profile_id: profileId, score: { type: 'number', description: '文化分，0 到 1000，可空' }, year: int('年份，可空（取最新）') }, ['profile_id']),
      q('score_rank')),
    tool('shengxue_admission_analysis', '分析某个专业的历年投档与录取数据，并与档案分数对比。plan_id 取推荐结果或招生计划里的 plan_id。',
      params({ profile_id: profileId, plan_id: int('计划 ID'), track }, ['profile_id', 'plan_id']),
      q('admission_analysis')),
  ];
}

function writeToolGateDecision(name, preset, policy) {
  if (!WRITE_TOOLS.has(name)) return 'pass';
  if (preset === 'read-only') return 'deny';
  if (policy === 'never') return 'pass';
  return 'ask';
}

/** 写入类工具：执行前经 DSH 审批 */
const WRITE_TOOLS = new Map([
  ['shengxue_create_student', '新建学员账号'],
  ['shengxue_create_profile', '为学员建成绩档案'],
  ['shengxue_update_student', '修改学员信息'],
  ['shengxue_save_score', '修改学员成绩'],
  ['shengxue_save_intention', '保存学员 AI 意向'],
  ['shengxue_create_plan', '新建志愿表'],
  ['shengxue_update_plan', '修改志愿表 / 定稿'],
  ['shengxue_plan_add_item', '加入志愿条目'],
  ['shengxue_plan_fill', '批量填入志愿条目'],
  ['shengxue_plan_remove_item', '删除志愿条目'],
  ['shengxue_plan_sort_items', '调整志愿表顺序'],
  ['shengxue_plan_set_adjust', '修改是否服从调剂'],
  ['shengxue_copy_plan', '复制志愿表'],
  ['shengxue_delete_plan', '删除整张志愿表'],
  ['shengxue_create_ai_task', '发起 AI 志愿任务（会消耗学员会员次数）'],
  // 学员（学生版）会话的写工具：与老师端同口径，只读模式一律拦截
  ['shengxue_my_save_intention', '保存我的 AI 意向'],
  ['shengxue_my_create_plan', '新建志愿表'],
  ['shengxue_my_plan_add_item', '加入志愿条目'],
  ['shengxue_my_plan_fill', '批量填入志愿条目'],
  ['shengxue_my_plan_remove_item', '删除志愿条目'],
  ['shengxue_my_plan_sort', '调整志愿表顺序'],
  ['shengxue_my_plan_adjust', '修改是否服从调剂'],
]);

/** 导出文件存放目录：会话当前工作目录（与助手写文件同一处），拿不到时退到「文稿/升学助手导出」 */
async function exportDir(ctx, exec) {
  try {
    const wd = ctx.get('workingDirectory');
    if (wd && exec?.agent) return await wd.ensure(exec.agent, exec.signal);
  } catch {
    // 工作目录不可用时走兜底目录
  }
  return path.join(os.homedir(), 'Documents', '升学助手导出');
}

/** 文件名去掉路径分隔符等非法字符；同名文件已存在时加序号，不覆盖老师已有文件 */
/** 导出参数：format 之外支持水印开关与自定义水印内容（服务端渲染进长图） */
function exportQuery(format, options) {
  const query = { format: format === 'image' ? 'image' : 'xlsx' };
  const opts = (typeof options === 'object' && options) || {};
  if (format === 'image') {
    query.watermark = opts.watermark === false || opts.watermark === '0' ? '0' : '1';
    const text = String(opts.watermark_text ?? opts.watermarkText ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (text) query.watermark_text = text;
  }
  return query;
}

/** 导出文件写进系统「下载」目录：纯本地写盘，不含任何会话语义（会话校验在调用方 studentCall 内完成） */
function savePlanDownload(file) {
  const dir = path.join(os.homedir(), 'Downloads');
  fs.mkdirSync(dir, { recursive: true });
  const target = uniqueFile(dir, file.filename);
  fs.writeFileSync(target, Buffer.from(String(file.base64 || ''), 'base64'));
  return { path: target, filename: path.basename(target) };
}

function uniqueFile(dir, filename) {
  const safe = String(filename || '志愿表.xlsx').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 120);
  const ext = path.extname(safe);
  const base = safe.slice(0, safe.length - ext.length);
  let target = path.join(dir, safe);
  for (let i = 2; fs.existsSync(target) && i < 100; i += 1) target = path.join(dir, `${base}(${i})${ext}`);
  return target;
}

const MAX_PRINT_HTML_BYTES = 20 * 1024 * 1024;

function insideDirectory(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function printHtmlAsPdf(ctx, exec, args) {
  const input = typeof args.html_path === 'string' ? args.html_path.trim() : '';
  if (!input) throw new Error('html_path 不能为空');
  const cwd = await exportDir(ctx, exec);
  fs.mkdirSync(cwd, { recursive: true });
  const root = await fs.promises.realpath(cwd);
  const candidate = path.resolve(root, input);
  if (!/\.html?$/i.test(candidate)) throw new Error('html_path 必须是 .html 文件');
  let htmlPath;
  try {
    htmlPath = await fs.promises.realpath(candidate);
  } catch {
    throw new Error('HTML 文件不存在，请先把 print-ready HTML 写到当前工作区');
  }
  if (!insideDirectory(root, htmlPath)) throw new Error('只能打印当前工作区里的 HTML 文件');
  const stat = await fs.promises.stat(htmlPath);
  if (!stat.isFile()) throw new Error('html_path 必须是普通 HTML 文件');
  if (stat.size > MAX_PRINT_HTML_BYTES) throw new Error('HTML 文件超过 20MB，无法打印');
  let filename = typeof args.output_filename === 'string' && args.output_filename.trim()
    ? args.output_filename.trim()
    : `${path.basename(htmlPath).replace(/\.html?$/i, '')}.pdf`;
  if (!/\.pdf$/i.test(filename)) filename += '.pdf';
  const pdfPath = uniqueFile(path.dirname(htmlPath), filename);
  await requestHost('print-pdf', { htmlPath, pdfPath, waitMs: 350 }, 60000);
  const handle = await fs.promises.open(pdfPath, 'r');
  try {
    const head = Buffer.alloc(5);
    const { bytesRead } = await handle.read(head, 0, 5, 0);
    if (bytesRead !== 5 || head.toString('latin1') !== '%PDF-') throw new Error('PDF 校验失败：文件头无效');
  } finally {
    await handle.close();
  }
  const size = (await fs.promises.stat(pdfPath)).size;
  if (size <= 0) throw new Error('PDF 校验失败：文件为空');
  return {
    path: pdfPath,
    filename: path.basename(pdfPath),
    size,
    mime: 'application/pdf',
    note: '已用桌面端内置 Chromium 打印为 PDF。回复里把 path 写成 Markdown 链接给用户。',
  };
}

function pdfPrintTool(tool, ctx) {
  return tool('shengxue_print_pdf', '把当前工作区里的 print-ready HTML 用桌面端内置 Chromium 打印成 PDF。html_path 可以是相对当前工作目录的路径或工作区内绝对路径；HTML 必须自包含（内联 CSS / 图片 data URI）并用 @page 设置纸张与页边距。不要用系统浏览器、wkhtmltopdf、LibreOffice 或 Python PDF 库代替。output_filename 可空，默认同名 .pdf。',
    params({
      html_path: str('当前工作区里的 HTML 文件路径'),
      output_filename: str('输出 PDF 文件名（可空，默认同名 .pdf）'),
    }, ['html_path']),
    (args, exec) => printHtmlAsPdf(ctx, exec, args));
}

/**
 * 批量填志愿的请求体条目：只透传服务端认识的字段。level（冲 / 稳 / 保）是给确认卡展示方案构成用的，
 * 模型照推荐结果带上，但不发给服务端。
 */
function fillItemsBody(items) {
  if (!Array.isArray(items)) return items;
  return items.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const rest = { ...it };
    delete rest.level;
    return rest;
  });
}

function statementGenerateTool(tool, resolveService) {
  return tool('shengxue_statement_generate', '文书生成：起草升学文书并保存到「文书生成」页的记录里（可在该页继续精修 / 复制）。学生或老师在对话中要求写文书、个人陈述、自荐信、推荐信、面试稿、套磁信时，必须调用这个工具，不要只把 Markdown 写进工作区文件。doc_type：statement 强基/综评自荐信（默认）、hk_intl_ps 港澳/中外合办个人陈述、talent_ps 少年班/拔尖计划自述、rural_special 高校专项自述、art_statement 艺考自述/作品创作阐述、interview_intro 面试自我介绍逐字稿、rec_letter 师长推荐信、hs_archive 高中综评档案材料、zk_statement 初升高自荐信、grad_email 保研/考研导师套磁信。fields 里按类型传该类型的字段（院校风格、字数、学生素材、导师姓名/研究方向等）；缺的素材不要编造，先问清必填项。',
    params({
      doc_type: str('文书类型，默认 statement', { enum: ['statement', 'hk_intl_ps', 'talent_ps', 'rural_special', 'art_statement', 'interview_intro', 'rec_letter', 'hs_archive', 'zk_statement', 'grad_email'] }),
      target_school: str('目标院校'),
      target_major: str('目标专业'),
      student_name: str('学员姓名（可空，记在文书上方便查找）'),
      school_style: str('自荐信风格：rigorous / thoughtful / innovative', { enum: ['rigorous', 'thoughtful', 'innovative'] }),
      target_word_count: int('目标字数（可选）'),
      subject_strengths: str('学科优势（可空）'),
      awards: str('获奖情况（可空）'),
      research_exp: str('科研 / 探究经历（可空）'),
      activity_exp: str('实践 / 活动经历（可空）'),
      career_goal: str('职业与学术目标（可空）'),
      fields: { type: 'object', additionalProperties: true, description: '该类型的其他字段键值对，优先级高于上面的同名参数（如 professor_name / stage / duration / raw_points / student_profile 等）' },
    }, []),
    async (a) => {
      const svc = resolveService();
      if (!svc || typeof svc.statementGenerate !== 'function') throw new Error('文书生成服务不可用');
      const { fields: extra, ...rest } = a;
      const rec = await svc.statementGenerate({ ...rest, ...(extra || {}) });
      return { id: rec.id, doc_type: rec.doc_type, title: rec.title, word_count: [...rec.content].length, content: rec.content, note: '已保存到「文书生成」页的记录里，可在那里继续编辑与精修。如用户还需要 Markdown 文件，可再把 content 写入工作区。' };
    });
}


function statementSaveTool(tool, resolveService) {
  return tool('shengxue_statement_save', '把对话中已经写好并经用户确认的文书成品保存到「文书生成 / 我的文书」记录里，不调用模型改写。只要文书是在当前对话里起草或修改出来的，最终定稿后必须调用它归档；如果用户还没有提供素材、需要系统直接生成初稿，才用 shengxue_statement_generate。content 传最终正文原文；doc_type / target_school / target_major / student_name 按文书类型填写，fields 可传该类型其他字段。',
    params({
      content: str('最终文书正文原文（必填，不要概括，不要改写）'),
      doc_type: str('文书类型，默认 statement', { enum: ['statement', 'hk_intl_ps', 'talent_ps', 'rural_special', 'art_statement', 'interview_intro', 'rec_letter', 'hs_archive', 'zk_statement', 'grad_email'] }),
      title: str('记录标题（可空，按类型自动生成）'),
      target_school: str('目标院校'),
      target_major: str('目标专业'),
      student_name: str('学员姓名（可空）'),
      fields: { type: 'object', additionalProperties: true, description: '该类型的其他字段键值对（如 output_language / why_school / experiences / professor_name 等）' },
    }, ['content']),
    async (a) => {
      const svc = resolveService();
      if (!svc || typeof svc.statementSave !== 'function') throw new Error('文书归档服务不可用');
      const { fields: extra, ...rest } = a;
      const rec = await svc.statementSave({ ...rest, ...(extra || {}) });
      return { id: rec.id, doc_type: rec.doc_type, title: rec.title, word_count: [...rec.content].length, note: '已保存到「文书生成 / 我的文书」记录里。' };
    });
}

function toolDefinitions(token, ctx) {
  const call = async (method, route, opts = {}) => request(method, route, { ...opts, token: await token() });
  const tool = (name, description, parameters, execute) => ({
    name,
    description,
    parameters,
    output: { schema: OPEN_OBJECT, render: (_args, value) => textResult(value) },
    execute: async (args, exec) => {
      if (!(await token())) throw new Error('尚未登录升学账号：请点左下角头像登录后再试。');
      return execute(args || {}, exec);
    },
  });
  return [
    ...regulationTools(tool, (route, query) => call('GET', route, { query })),
    ...queryTools(tool, (route, body) => call('POST', route, { body })),
    tool('shengxue_me', '查看当前登录的升学账号、所属机构，以及今日平台模型 / 业务工具 / 推荐查询的额度用量。',
      params({}), () => call('GET', 'me')),
    tool('shengxue_today', '今日待办与工作台统计。stats：serving 在服务学员（档案）数、no_score 待建档（无成绩）、plan_unfinal 有志愿表但都没定稿、cert_pending 艺考档案还没录校考合格证；'
      + '列表：ai_running / ai_failed（进行中 / 近 7 天失败的 AI 志愿任务）、no_score、no_plan（还没有志愿表）、'
      + 'bao_short（主志愿表保底不足：bao_gap 为还差几个保底志愿单位，目标是保底 ≥ max(2, 20%)；带 plan_id、volunteer_count / max_items）、cert_pending（合格证待录学员）。'
      + '做学员早报、每日提醒时先调用它；看到 bao_short 可主动提醒老师，例如「林同学还差 3 个保底志愿，要我按省内公办补上吗」，老师同意后再推荐并用 shengxue_plan_fill 补齐。'
      + '「今日」页的待办卡片是同一口径的结构化呈现：保底不足卡支持老师预览补选方案后一键确认（原子替换、确认后自动体检归档），失败任务卡支持直接重试生成。',
      params({}), () => call('GET', 'today')),
    tool('shengxue_list_students', '列出我名下的学员：账号 user_id、考生 students[].id、成绩档案 profiles[].profile_id，以及各档案是否已收集意向。老师说学员名字时先用 keyword 搜出 profile_id，同名多人先问清楚是哪一个。',
      params({ keyword: str('姓名或手机尾号 4 位'), page: int('页码，默认 1'), page_size: int('每页条数，最大 50') }),
      (a) => call('GET', 'students', { query: a })),
    tool('shengxue_create_student', '为老师新建学员（账号 + 考生）。手机号作为学员登录账号（家长或学生手机均可），同手机号已存在会复用。建完后用 shengxue_create_profile 建成绩档案。',
      params({ phone: str('11 位手机号'), name: str('考生姓名'), gender: int('性别 0 未知 1 男 2 女'), school_name: str('就读学校'), class_name: str('班级') }, ['phone', 'name']),
      (a) => call('POST', 'students', { body: a })),
    tool('shengxue_update_student', '修改考生基础信息（姓名、性别、学校、班级），只传要改的字段。student_id 取 shengxue_list_students 的 students[].id（不是 user_id，也不是 profile_id）。改成绩请用 shengxue_save_score。',
      params({ student_id: int('考生 ID'), name: str('姓名'), gender: int('性别 0 未知 1 男 2 女'), school_name: str('就读学校'), class_name: str('班级') }, ['student_id']),
      ({ student_id, ...rest }) => call('PUT', `students/${Number(student_id)}`, { body: rest })),
    tool('shengxue_profile_options', '建档前查询：可选高考年份、本机构开通的省份（含省份 ID、选科模式 optional_mode、可选科目）以及选科填写规则。',
      params({}), () => call('GET', 'profile-options')),
    tool('shengxue_create_profile', '为学员建成绩档案（考生 × 高考年份 × 省份），可同时录入首个成绩。省份 ID、年份先用 shengxue_profile_options 查询。',
      params({ user_id: int('学员账号 ID'), student_id: int('考生 ID'), gaokao_year: int('高考年份'), province_id: int('省份 ID'), ...SCORE_PROPS }, ['user_id', 'student_id', 'gaokao_year', 'province_id']),
      ({ user_id, ...rest }) => call('POST', `users/${Number(user_id)}/profiles`, { body: rest })),
    tool('shengxue_get_profile', '查看成绩档案详情：当前成绩与位次、可达批次线、出分状态、已开通的会员权益。',
      params({ profile_id: int('成绩档案 ID') }, ['profile_id']), (a) => call('GET', `profiles/${Number(a.profile_id)}`)),
    tool('shengxue_save_score', '为档案录入 / 更新成绩（生成新版本，来源记为规划师代录）。出分后用来把估分改为正式分。',
      params({ profile_id: int('成绩档案 ID'), ...SCORE_PROPS, official_culture: int('设为正式文化分：1 是 0 否') }, ['profile_id']),
      ({ profile_id, ...rest }) => call('POST', `profiles/${Number(profile_id)}/scores`, { body: rest })),
    tool('shengxue_recommend', '按档案成绩给出院校专业推荐（stats 为冲 / 稳 / 保总数，list 为当页条目）。每页最多 20 条、最多翻 5 页，按机构每日限次。组表时按 level 分档取（chong / wen / bao 各取所需），传 plan_id 会给每条标 in_plan，in_plan=true 的已在表里，直接跳过、不要再加。has_more=false 说明这一档没有更多了，换档或换 keyword，不要重复同一请求；member=false（档案未开会员）时与 PC / 手机端同口径只能试看第 1 页，且不能用它组整张表（AI 填报是会员功能）。',
      params({
        profile_id: int('成绩档案 ID'),
        track: str('赛道：normal 普通类 / art 艺术类。组表（传 plan_id）时必须与该志愿表的 track 一致，可不传、按表的赛道查；不要按表名或档案有无艺考成绩去猜。未传 plan_id 时默认 normal', { enum: ['normal', 'art'] }),
        level: str('只看某档：chong 冲 / wen 稳 / bao 保', { enum: ['chong', 'wen', 'bao'] }),
        keyword: str('院校或专业关键词'),
        page: int('页码，默认 1，最大 5'),
        page_size: int('每页条数，默认 10，最大 20'),
        plan_id: int('正在组的志愿表 ID：传了就标出已在表里的条目（in_plan）'),
        hide_conflict: int('1 = 隐藏与档案色觉冲突的体检限报专业（色盲 / 色弱不予录取的专业，普通类按教育部体检指导意见与招生备注判断）。组表时传 1；档案未填色觉时不生效。结果里 fit=conflict 为冲突、check 为需核对章程，fit_reason 为理由'),
      }, ['profile_id']),
      ({ profile_id, ...rest }) => call('GET', `profiles/${Number(profile_id)}/recommend`, { query: rest })),
    tool('shengxue_list_plans', '列出档案下的志愿表：名称、批次、状态、审核状态、已填志愿数 volunteer_count 与上限 max_items（0 为不限）、成绩是否已变更。',
      params({ profile_id: int('成绩档案 ID') }, ['profile_id']), (a) => call('GET', `profiles/${Number(a.profile_id)}/plans`)),
    tool('shengxue_get_plan', '查看志愿表详情：每条的院校、专业、档位、概率、调剂，以及 volunteer_count（按志愿计数）与 max_items（该批次上限）。院校 / 专业组填报（volunteer_mode 1、3）时一个志愿含多个专业，条目数会大于志愿数，判断是否填满看 volunteer_count，不要看条目数。',
      params({ plan_id: int('志愿表 ID') }, ['plan_id']), (a) => call('GET', `plans/${Number(a.plan_id)}`)),
    tool('shengxue_get_intention', '读取学员的 AI 意向：目标批次、偏好 / 排除的省市院校专业、学费区间、毕业去向、风险偏好、备注。做 AI 智能填报前先读它；saved=false 表示还没收集过。只有目标批次是必需的，其余空着就是不限。跟老师说明时用中文名称，不要写字段名。',
      params({ profile_id: int('成绩档案 ID'), track: str('normal / art', { enum: ['normal', 'art'] }) }, ['profile_id']),
      ({ profile_id, ...rest }) => call('GET', `profiles/${Number(profile_id)}/intention`, { query: rest })),
    tool('shengxue_save_intention', '保存学员 AI 意向（与老师 / 学生聊清楚后一次性提交）。只有 batch_name 必填，须在档案可填批次内（老师没指定就用 shengxue_get_profile 的可达批次）；其余字段没提到就不传，表示不限；reject_* 是硬约束，prefer_* 是软约束；prefer_schools / reject_schools 按院校代码存，先用意向工具或推荐结果确认代码。',
      params({ profile_id: int('成绩档案 ID'), ...INTENTION_PROPS }, ['profile_id', 'batch_name']),
      ({ profile_id, ...rest }) => call('PUT', `profiles/${Number(profile_id)}/intention`, { body: rest })),
    tool('shengxue_create_plan', '为档案新建一张志愿表（track + 可空 name / batch_name）。返回 plan_id，之后用 shengxue_plan_add_item 往里填志愿。',
      params({
        profile_id: int('成绩档案 ID'),
        track: str('normal / art', { enum: ['normal', 'art'] }),
        name: str('表名（可空，自动命名）'),
        batch_name: str('目标批次（可空）'),
      }, ['profile_id', 'track']),
      ({ profile_id, ...rest }) => call('POST', `profiles/${Number(profile_id)}/plans`, { body: rest })),
    tool('shengxue_update_plan', '修改志愿表名称 / 批次，或定稿（status: draft / final）。',
      params({ plan_id: int('志愿表 ID'), name: str('表名'), batch_name: str('批次'), status: str('draft / final', { enum: ['draft', 'final'] }) }, ['plan_id']),
      ({ plan_id, ...rest }) => call('PUT', `plans/${Number(plan_id)}`, { body: rest })),
    tool('shengxue_plan_add_item', '把一个推荐条目加进志愿表：plan_table、plan_id 直接取 shengxue_recommend 结果里的字段，不要自己编。is_adjust 默认服从调剂。组整张表请改用 shengxue_plan_fill（一次确认填完）。',
      params({
        plan_id: int('志愿表 ID'),
        plan_table: str('推荐条目的 plan_table'),
        ref_id: int('推荐条目的 plan_id'),
        is_adjust: int('服从调剂 1 / 不服从 0（默认 1）'),
      }, ['plan_id', 'plan_table', 'ref_id']),
      ({ plan_id, ref_id, ...rest }) => call('POST', `plans/${Number(plan_id)}/items`, { body: { ...rest, plan_id: Number(ref_id) } })),
    tool('shengxue_plan_fill', '一次把整张志愿表的条目批量写入——组表用这个，只弹一次确认。会员功能（同 PC「AI 智能填报」），档案未开会员会返回 402。items 每项 {plan_table, plan_id, level, is_adjust?}，plan_table / plan_id / level 原样取 shengxue_recommend 结果字段（level 必带，确认卡据此显示冲 / 稳 / 保各几个），按冲→稳→保顺序提交；提交前去掉 in_plan=true 的条目，总数不要超过 max_items − volunteer_count。返回 {added, already, failed, results, plan}：已在表里的条目按成功回报（already=true，不重复写），失败的（批次不符、超上限等）不要原样重试。整批一个事务写入，代操作会留备份与编辑人记录。',
      params({
        plan_id: int('志愿表 ID'),
        items: {
          type: 'array',
          description: '整表条目：{plan_table, plan_id, level, is_adjust?(默认1)}',
          items: {
            type: 'object',
            properties: {
              plan_table: { type: 'string', description: '推荐条目的 plan_table' },
              plan_id: { type: 'integer', description: '推荐条目的 plan_id' },
              is_adjust: { type: 'integer', description: '服从调剂 1 / 不服从 0（默认 1）' },
              level: { type: 'string', description: '推荐条目的 level（chong / wen / bao）原样带上：只用于确认前给用户看冲稳保构成，不写入志愿表' },
            },
            required: ['plan_table', 'plan_id'],
          },
        },
      }, ['plan_id', 'items']),
      ({ plan_id, items, ...rest }) => call('POST', `plans/${Number(plan_id)}/items/batch`, { body: { ...rest, items: fillItemsBody(items) } })),
    tool('shengxue_plan_remove_item', '从志愿表删除一个条目（item_id 取 shengxue_get_plan 返回的条目 id），剩余自动重排。',
      params({ plan_id: int('志愿表 ID'), item_id: int('条目 ID') }, ['plan_id', 'item_id']),
      ({ plan_id, item_id }) => call('DELETE', `plans/${Number(plan_id)}/items/${Number(item_id)}`)),
    tool('shengxue_plan_sort_items', '整表重排志愿顺序：item_ids 必须包含该表全部条目 ID，按冲在前、保在后的新顺序排列。',
      params({ plan_id: int('志愿表 ID'), item_ids: intList('全部条目 ID 的新顺序') }, ['plan_id', 'item_ids']),
      ({ plan_id, ...rest }) => call('PUT', `plans/${Number(plan_id)}/items/sort`, { body: rest })),
    tool('shengxue_copy_plan', '复制一张志愿表（连同全部条目，名称加「（副本）」），用于在不动原表的前提下试改方案。返回新表 id。',
      params({ plan_id: int('要复制的志愿表 ID') }, ['plan_id']),
      ({ plan_id }) => call('POST', `plans/${Number(plan_id)}/copy`)),
    tool('shengxue_delete_plan', '删除整张志愿表及其全部条目（不可恢复，先向老师确认）。',
      params({ plan_id: int('志愿表 ID') }, ['plan_id']),
      ({ plan_id }) => call('DELETE', `plans/${Number(plan_id)}`)),
    tool('shengxue_plan_set_adjust', '修改志愿表某一条是否服从调剂。',
      params({ plan_id: int('志愿表 ID'), item_id: int('条目 ID'), is_adjust: int('1 服从 / 0 不服从') }, ['plan_id', 'item_id', 'is_adjust']),
      ({ plan_id, item_id, ...rest }) => call('PUT', `plans/${Number(plan_id)}/items/${Number(item_id)}/adjust`, { body: rest })),
    tool('shengxue_diagnose_plan', '志愿表体检：滑档 / 退档 / 调剂 / 梯度 / 选科不符等风险与建议。',
      params({ plan_id: int('志愿表 ID') }, ['plan_id']), (a) => call('GET', `plans/${Number(a.plan_id)}/diagnose`)),
    tool('shengxue_create_ai_task', '发起 AI 志愿任务：plan_and_report 生成志愿表 + 报告；积分模式由老师在 PC 页面核对报价并亲手提交，若返回 confirmation_required，则尚未启动、没有扣生成费，请把 confirmation_url 用 Markdown 链接交给老师，不能替老师确认。report_only 为已有志愿表生成报告（需 plan_id）。需要档案已开通会员。有任务 ID 后才用 shengxue_get_ai_task 查进度。',
      params({
        profile_id: int('成绩档案 ID'),
        track: str('normal / art', { enum: ['normal', 'art'] }),
        type: str('plan_and_report / report_only', { enum: ['plan_and_report', 'report_only'] }),
        plan_id: int('report_only 时必填'),
      }, ['profile_id', 'track']),
      async ({ profile_id, ...rest }) => {
        const profile = Number(profile_id);
        const result = await call('POST', `profiles/${profile}/ai-tasks`, { body: rest });
        if (result?.confirmation_required !== true) return result;
        if (!Number.isSafeInteger(profile) || profile <= 0 || !['art', 'normal'].includes(rest.track)) {
          throw new Error('档案或赛道无效；未提交任务。');
        }
        // 工具只给无凭据本地链接；用户点击后，才由可信界面向后端换代操作链接。
        return {
          started: false, confirmation_required: true,
          confirmation_url: `https://shengxue.local/open?profile=${profile}&tab=ai&track=${rest.track}`,
          message: '请在页面确认生成费用并提交；目前未启动任务。',
        };
      }),
    tool('shengxue_get_ai_task', '查询 AI 志愿任务进度。', params({ task_id: int('任务 ID') }, ['task_id']),
      (a) => call('GET', `ai-tasks/${Number(a.task_id)}`)),
    tool('shengxue_get_ai_report', '读取 AI 志愿报告内容（任务完成后），可据此生成给家长的 Word / PDF / PPT。',
      params({ task_id: int('任务 ID') }, ['task_id']), (a) => call('GET', `ai-tasks/${Number(a.task_id)}/report`)),
    tool('shengxue_export_plan', '导出志愿表文件，样式与学生端「导出」一致：format=xlsx 表格（默认），image 带报告二维码的长图。文件直接存进当前工作目录并返回 path。老师要「导出 / 下载 / 发给家长的志愿表」时用它，不要自己用 Word / Excel 重新排版志愿表。老师明确要 PDF 时，先按真实数据写 print-ready HTML，再用 shengxue_print_pdf。需要档案已开通会员。',
      params({ plan_id: int('志愿表 ID'), format: str('xlsx 表格 / image 长图', { enum: ['xlsx', 'image'] }) }, ['plan_id']),
      async ({ plan_id, format }, exec) => {
        const file = await call('GET', `plans/${Number(plan_id)}/export`, { query: { format: format === 'image' ? 'image' : 'xlsx' } });
        const dir = await exportDir(ctx, exec);
        fs.mkdirSync(dir, { recursive: true });
        const target = uniqueFile(dir, file.filename);
        fs.writeFileSync(target, Buffer.from(String(file.base64 || ''), 'base64'));
        return { path: target, filename: path.basename(target), size: file.size, mime: file.mime, note: '已保存。回复里把 path 写成 Markdown 链接给老师，不要再另外生成一份志愿表文件。' };
      }),
    pdfPrintTool(tool, ctx),
    tool('shengxue_douyin_radar', '爆点雷达：按关键词在抖音搜相关热门短视频，采集评论区（含部分楼中楼回复）做舆情分析。'
      + '老师要「看看大家怎么评价 / 吐槽 XX」「找 XX 的爆点选题」「XX 的舆情」时用它。现扫一次约 1–3 分钟，用的是老师本机登录的抖音；'
      + '「爆点雷达」页里已有的扫描结果传 record_id 直接读，不要重扫。返回 videos（v 为序号）、stats（含 IP 属地分布）和按点赞排序的头部 comments。'
      + '拿到后写舆情报告：整体情绪倾向（正 / 中 / 负大致占比）、3–6 个核心观点或争议点（每个配 1–2 条原评论引用并注明点赞数）、高频疑问与痛点、'
      + '可做的爆点选题 3–5 个（标题 + 切入角度 + 依据的评论）。只依据返回的评论，不编造数据；不要输出评论者身份信息。'
      + '返回 blocked / note 时把 note 原意告诉老师。',
      params({
        keyword: str('搜索关键词，1–40 字，尽量用用户会搜的说法，如「强基计划 值不值」'),
        record_id: str('「爆点雷达」页已有记录的 ID；传了就不重新采集'),
        max_videos: int('采集几条视频，默认 10，最多 20'),
      }),
      async (a) => {
        const svc = ctx.get('shengxueAccount');
        if (!svc) throw new Error('升学助手服务未就绪');
        if (!a.record_id && !String(a.keyword || '').trim()) throw new Error('请提供关键词或 record_id');
        return svc.douyinRadarDigest(a.keyword, a.record_id, a.max_videos);
      }),
    tool('shengxue_douyin_transcript', '抖音视频口播文案提取：传入抖音视频链接或分享口令，返回视频标题、作者、时长、原视频链接和口播原文（官方字幕优先，语音转写兜底）。老师要「提取这条视频的文案 / 参考这个视频写脚本」时用它。',
      params({ link: str('抖音视频链接或分享口令（短链 / 完整链接均可）', {}) }, ['link']),
      async (a) => {
        const rawLink = String(a.link || '').trim();
        const res = await call('POST', 'douyin/transcript', { body: { link: rawLink } });
        try {
          const svc = ctx.get('shengxueAccount');
          if (svc && typeof svc.saveDouyinExtraction === 'function') {
            await svc.saveDouyinExtraction({ link: rawLink, res });
          }
        } catch { /* 记录落盘失败不影响工具返回 */ }
        return res;
      }),
    statementGenerateTool(tool, () => ctx.get('shengxueAccount')),
    statementSaveTool(tool, () => ctx.get('shengxueAccount')),
    tool('shengxue_open_pc', '为学员打开 PC 端页面（以规划师代操作身份，2 小时有效），用于需要老师亲手操作的完整界面：plan 志愿规划（带 plan_id 时直接打开「我的志愿表」并选中这张表，用于手动调整），ai AI 智能填报，report 志愿报告，diagnosis 志愿诊断报告，ai_report AI 意向志愿报告。拿到 url 后，必须在回复里写成 Markdown 链接，例如「[打开张三的志愿表](url)」，老师点击后在应用内窗口打开。不要把 url 原文贴出来。',
      params({
        profile_id: int('成绩档案 ID'),
        page: str('页面', { enum: ['plan', 'ai', 'report', 'diagnosis', 'ai_report'] }),
        plan_id: int('report / diagnosis 时必填；plan 时可选（直接定位到这张表）'),
        task_id: int('ai_report 时必填'),
      }, ['profile_id']),
      ({ profile_id, ...rest }) => call('POST', `profiles/${Number(profile_id)}/pc-link`, { body: rest })),
  ];
}

const STUDENT_TOOL_NAMES = new Set([
  'shengxue_my_profiles', 'shengxue_my_plans', 'shengxue_my_recommend', 'shengxue_my_get_plan',
  'shengxue_my_get_intention', 'shengxue_my_save_intention', 'shengxue_my_create_plan',
  'shengxue_my_plan_add_item', 'shengxue_my_plan_fill', 'shengxue_my_plan_remove_item',
  'shengxue_my_plan_sort', 'shengxue_my_plan_adjust', 'shengxue_my_diagnose', 'shengxue_my_open_pc', 'shengxue_print_pdf',
  'shengxue_statement_generate', 'shengxue_statement_save',
  'shengxue_regulation_search', 'shengxue_regulation_read',
  'shengxue_search_school', 'shengxue_school_history', 'shengxue_school_plans', 'shengxue_calc_composite',
  'shengxue_batch_lines', 'shengxue_score_rank', 'shengxue_admission_analysis',
]);

/** 学员会话下的业务工具：只操作本人档案 / 意向 / 志愿表，全部走 studentCall（服务端校验归属） */
function studentToolDefinitions(service, ctx) {
  const tool = (name, description, parameters, execute) => ({
    name,
    description,
    parameters,
    output: { schema: OPEN_OBJECT, render: (_args, value) => textResult(value) },
    execute: async (args, exec) => {
      if (!service._student) throw new Error('尚未登录学员账号：请重新进入学生版。');
      return execute(args || {}, exec);
    },
  });
  // 填表 / 体检结果附 expert_review：AI 据此在回复收尾提醒「找专家审核」（与会话汇总卡里的审核区对应）
  const withReviewHint = async (planId, pending) => {
    const value = await pending;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    const review = await service.expertReviewHint(planId);
    return review ? { ...value, expert_review: review } : value;
  };
  return [
    ...regulationTools(tool, (route, query) => service.studentCall('GET', `student/${route}`, { query, timeoutMs: 15000 })),
    ...queryTools(tool, (route, body) => service.studentCall('POST', `student/${route}`, { body, timeoutMs: 15000 })),
    statementGenerateTool(tool, () => service),
    statementSaveTool(tool, () => service),
    tool('shengxue_my_profiles', '查看我的成绩档案列表（含档案 id、省份、届别、当前成绩与位次）。',
      params({}), () => service.studentProfilesWithVision()),
    tool('shengxue_my_plans', '查看我的志愿表列表。profile_id 取 shengxue_my_profiles 返回的档案 id。',
      params({ profile_id: int('成绩档案 ID') }, ['profile_id']),
      (a) => service.studentPlans(Number(a.profile_id))),
    tool('shengxue_my_recommend', '按我的档案成绩给出院校专业推荐。每页最多 20 条、最多翻 5 页。组表时传 plan_id 并按 level 分档取，结果遵循目标批次和已保存的排除意向；in_plan=true 的已在表里，直接跳过。排除意向可能使当前页没有合适条目，以 has_more 判断能否继续翻页。不要重复同一请求。member=false（未开会员）时与 PC / 手机端同口径只能试看第 1 页，且不能用它组整张表（AI 填报是会员功能）。',
      params({
        profile_id: int('成绩档案 ID'),
        track: str('赛道：normal 普通类 / art 艺术类。组表（传 plan_id）时必须与该志愿表的 track 一致，可不传、按表的赛道查；不要按表名或档案有无艺考成绩去猜。未传 plan_id 时默认 normal', { enum: ['normal', 'art'] }),
        level: str('只看某档：chong 冲 / wen 稳 / bao 保', { enum: ['chong', 'wen', 'bao'] }),
        keyword: str('院校或专业关键词'),
        page: int('页码，默认 1，最大 5'),
        page_size: int('每页条数，默认 10，最大 20'),
        plan_id: int('正在组的志愿表 ID：传了就标出已在表里的条目（in_plan）'),
        hide_conflict: int('1 = 隐藏与档案色觉冲突的体检限报专业（色盲 / 色弱不予录取的专业，普通类按教育部体检指导意见与招生备注判断）。组表时传 1；档案未填色觉时不生效。结果里 fit=conflict 为冲突、check 为需核对章程，fit_reason 为理由'),
      }, ['profile_id']),
      ({ profile_id, ...rest }) => service.studentRecommend(Number(profile_id), rest)),
    tool('shengxue_my_get_plan', '查看我的志愿表详情：每条的院校、专业、档位、概率、调剂，以及 volunteer_count（按志愿计数）与 max_items（该批次上限）。院校 / 专业组填报（volunteer_mode 1、3）时一个志愿含多个专业，条目数会大于志愿数，判断是否填满看 volunteer_count，不要看条目数。',
      params({ plan_id: int('志愿表 ID') }, ['plan_id']),
      (a) => service.studentPlan(Number(a.plan_id))),
    tool('shengxue_my_get_intention', '读取我的 AI 意向：目标批次、偏好 / 排除的省市院校专业、学费区间、毕业去向、风险偏好、备注。做 AI 智能填报前先读它；saved=false 表示还没收集过。只有目标批次是必需的，其余空着就是不限。跟我说时用中文名称，不要写字段名。',
      params({ profile_id: int('成绩档案 ID'), track: str('normal / art', { enum: ['normal', 'art'] }) }, ['profile_id']),
      (a) => service.studentIntention(Number(a.profile_id), a.track || 'normal')),
    tool('shengxue_my_save_intention', '保存我的 AI 意向（与我聊清楚后一次性提交）。只有 batch_name 必填，须在档案可填批次内（我没指定就用档案详情里的可达批次）；其余字段没提到就不传，表示不限；reject_* 是硬约束，prefer_* 是软约束；prefer_schools / reject_schools 按院校代码存，先用意向工具或推荐结果确认代码。',
      params({ profile_id: int('成绩档案 ID'), ...INTENTION_PROPS }, ['profile_id', 'batch_name']),
      ({ profile_id, ...rest }) => service.studentSaveIntention(Number(profile_id), { track: 'normal', ...rest })),
    tool('shengxue_my_create_plan', '为我的档案新建一张志愿表（track + 可空 name / batch_name）。返回 plan_id，之后用 shengxue_my_plan_add_item 或 shengxue_my_plan_fill 往里填志愿。',
      params({
        profile_id: int('成绩档案 ID'),
        track: str('normal / art', { enum: ['normal', 'art'] }),
        name: str('表名（可空，自动命名）'),
        batch_name: str('目标批次（可空）'),
      }, ['profile_id']),
      (a) => service.studentCreatePlan(Number(a.profile_id), a.track || 'normal', a.name, a.batch_name)),
    tool('shengxue_my_plan_add_item', '把一个推荐条目加进我的志愿表：plan_table、plan_id 直接取 shengxue_my_recommend 结果里的字段，不要自己编。is_adjust 默认服从调剂。组整张表请改用 shengxue_my_plan_fill（一次确认填完）。',
      params({
        plan_id: int('志愿表 ID'),
        plan_table: str('推荐条目的 plan_table'),
        ref_id: int('推荐结果里的 plan_id'),
        is_adjust: int('服从调剂 1 / 不服从 0（默认 1）'),
      }, ['plan_id', 'plan_table', 'ref_id']),
      (a) => service.studentPlanAddItem(Number(a.plan_id), a.plan_table, Number(a.ref_id), a.is_adjust !== 0 && a.is_adjust !== false)),
    tool('shengxue_my_plan_fill', '一次确认把整张志愿表的条目批量写入——组表用这个，一个请求完成（服务端单事务）。会员功能（同 PC「AI 智能填报」），未开会员会返回 402。items 每项 {plan_table, plan_id, level, is_adjust?}，plan_table / plan_id / level 原样取 shengxue_my_recommend 结果字段（level 必带，确认卡据此显示冲 / 稳 / 保各几个），按冲→稳→保顺序提交；提交前去掉 in_plan=true 的条目，总数不要超过 max_items − volunteer_count。返回 added / already / failed 与逐条 results：ok=true 且 already=true 是幂等命中（表里已有）；ok=false 的失败条目（如容量满、批次不符）不要原样重发，修正后只重发失败项；工具整体报错（网络 / 超时）可把原 items 整批重发，已写入的会自动标 already。结果带 expert_review 时，按其中 hint 在回复收尾处理专家审核提醒。',
      params({
        plan_id: int('志愿表 ID'),
        items: {
          type: 'array',
          description: '整表条目：{plan_table, plan_id, level, is_adjust?(默认1)}',
          items: {
            type: 'object',
            properties: {
              plan_table: { type: 'string', description: '推荐条目的 plan_table' },
              plan_id: { type: 'integer', description: '推荐条目的 plan_id' },
              is_adjust: { type: 'integer', description: '服从调剂 1 / 不服从 0（默认 1）' },
              level: { type: 'string', description: '推荐条目的 level（chong / wen / bao）原样带上：只用于确认前给用户看冲稳保构成，不写入志愿表' },
            },
            required: ['plan_table', 'plan_id'],
          },
        },
      }, ['plan_id', 'items']),
      (a) => withReviewHint(Number(a.plan_id), service.studentPlanFill(Number(a.plan_id), a.items))),
    tool('shengxue_my_plan_remove_item', '从我的志愿表删除一个条目（item_id 取 shengxue_my_get_plan 返回的条目 id），剩余自动重排。',
      params({ plan_id: int('志愿表 ID'), item_id: int('条目 ID') }, ['plan_id', 'item_id']),
      (a) => service.studentPlanRemoveItem(Number(a.plan_id), Number(a.item_id))),
    tool('shengxue_my_plan_sort', '整表重排我的志愿顺序：item_ids 必须包含该表全部条目 ID，按冲在前、保在后的新顺序排列。',
      params({ plan_id: int('志愿表 ID'), item_ids: intList('全部条目 ID 的新顺序') }, ['plan_id', 'item_ids']),
      (a) => service.studentPlanSortItems(Number(a.plan_id), a.item_ids)),
    tool('shengxue_my_plan_adjust', '修改我的志愿表某一条是否服从调剂。',
      params({ plan_id: int('志愿表 ID'), item_id: int('条目 ID'), is_adjust: { type: 'boolean', description: 'true 服从 / false 不服从' } }, ['plan_id', 'item_id', 'is_adjust']),
      (a) => service.studentPlanSetAdjust(Number(a.plan_id), Number(a.item_id), a.is_adjust === true)),
    tool('shengxue_my_diagnose', '我的志愿表体检：滑档 / 退档 / 调剂 / 梯度 / 选科不符等风险与建议。结果带 expert_review 时，按其中 hint 在回复收尾处理专家审核提醒。',
      params({ plan_id: int('志愿表 ID') }, ['plan_id']),
      (a) => withReviewHint(Number(a.plan_id), service.studentDiagnosePlan(Number(a.plan_id)))),
    pdfPrintTool(tool, ctx),
    tool('shengxue_my_open_pc', '为我的志愿表打开网页版（应用内窗口，点击后自动登录）：plan 手动调整志愿表、ai 网页版智能填报、diagnosis 体检报告。返回的是应用内本地链接，必须写成 Markdown 链接如「[打开我的志愿表](url)」，用户点击后才真正打开；不要把 url 原文贴出来。',
      params({
        plan_id: int('志愿表 ID'),
        page: str('页面：plan 志愿表 / ai 智能填报 / diagnosis 体检报告', { enum: ['plan', 'ai', 'diagnosis'] }),
      }, ['plan_id', 'page']),
      // 凭据不进对话：只给本地业务路由，实际的一次性票据兑换发生在用户点击后的桌面路径
      (a) => ({
        url: `https://shengxue.local/open-pc?plan=${Number(a.plan_id)}&page=${encodeURIComponent(String(a.page))}`,
        page: String(a.page),
        label: '在网页版中打开',
      })),
  ];
}

export function apply(ctx) {
  if (!process.env.DSH_HOME || !path.isAbsolute(process.env.DSH_HOME)) {
    throw new Error('升学助手插件需要绝对路径的 DSH_HOME');
  }
  const service = new ShengxueAccountService(ctx);
  ctx.provide('shengxueAccount', service);
  const token = () => service.token();

  ctx.effect(() => {
    const stopCreated = ctx.on('agent/created', ({ agent }) => {
      agent.ctx.effect(() => {
        // 工具集跟随当前身份：注册时按身份取一套，身份切换时整套卸下重注册
        let disposers = [];
        const unmount = () => { for (const dispose of disposers.reverse()) dispose(); disposers = []; };
        const mount = () => {
          unmount();
          const defs = service._student ? studentToolDefinitions(service, ctx) : toolDefinitions(token, ctx);
          disposers = defs.map((definition) => agent.ctx.tools.register(definition));
        };
        mount();
        const stopIdentity = service.onIdentityChange(mount);
        return () => {
          stopIdentity();
          unmount();
        };
      }, 'shengxue.tools()');
    });
    const stopGate = ctx.on('tools/pre-execute', async (exec, next) => {
      // 学员态：除两个只读工具外，任何 shengxue_*（含残留的 experts defs）一律拒
      if (exec.name?.startsWith('shengxue_') && service._student && !STUDENT_TOOL_NAMES.has(exec.name)) {
        return { kind: 'deny', reason: '此功能仅老师账号可用' };
      }
      // 会话权限预设：仅可查看 → 写操作直接拒；完全权限（approval=never）→ 审批通道被禁用，
      // 弹卡必然 auto-reject，该模式语义就是放开执行，直接放行；其余（工作区内修改）弹审批卡。
      const session = exec.agent?.session;
      const fold = (type) => {
        if (typeof session?.eventAt !== 'function') return undefined;
        for (let seq = (session.seq ?? 0) - 1; seq >= 0; seq -= 1) {
          const ev = session.eventAt(seq);
          if (ev?.type === type) return ev.data;
        }
      };
      if (exec.name === 'shengxue_print_pdf') {
        if (fold('permission/preset')?.preset === 'read-only') {
          return { kind: 'deny', reason: '当前会话为仅可查看模式，不能生成 PDF 文件' };
        }
        return next();
      }
      const label = WRITE_TOOLS.get(exec.name);
      if (!label) return next();
      const approval = ctx.get('approval');
      const policy = approval?.effectivePolicy?.(session) ?? fold('approval/policy')?.policy;
      const decision = writeToolGateDecision(exec.name, fold('permission/preset')?.preset, policy);
      if (decision === 'deny') {
        return { kind: 'deny', reason: '当前会话为仅可查看模式，升学业务写操作不可用' };
      }
      if (decision === 'pass') return next();
      return {
        kind: 'ask',
        reason: `升学业务写入：${label}`,
        displayReason: { en: `Shengxue: ${label}`, zh: `升学业务：${label}` },
      };
    });
    return () => {
      stopCreated();
      stopGate();
    };
  }, 'shengxue.lifecycle()');
}

// 测试探针：仅供 *.test.cjs 校验工具分类与审批语义，不是对外 API
export const __testing = { WRITE_TOOLS, STUDENT_TOOL_NAMES, writeToolGateDecision, toolDefinitions, studentToolDefinitions, fillItemsBody };
