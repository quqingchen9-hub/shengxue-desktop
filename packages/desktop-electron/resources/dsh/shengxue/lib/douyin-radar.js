import fs from 'node:fs';
import path from 'node:path';

/**
 * 爆点雷达：采集结果的本地存储、统计与给 AI 的摘要。
 * 采集本身在 Electron 主进程（src/main/douyin-radar.ts），这里只做纯数据处理。
 * 评论在主进程就已去掉昵称 / 头像 / 用户 ID，这里不再接收这些字段。
 */

export const MAX_RADAR_RECORDS = 30;
/** 单条记录深挖上限：本地评论文件随视频数线性增长，避免无限膨胀 */
export const MAX_RADAR_VIDEOS_PER_RECORD = 100;
/** 给 AI 的评论条数上限：按点赞取头部，控制在一次对话上下文能装下 */
export const DIGEST_COMMENTS = 300;

export function radarStoreFile(accountKey) {
  const key = /^[1-9]\d*-[1-9]\d*$/.test(accountKey || '') ? accountKey : 'default';
  return path.join(process.env.DSH_HOME, 'douyin-radar', `records-${key}.json`);
}

export function readRadarStore(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { records: Array.isArray(v?.records) ? v.records : [] };
  } catch {
    return { records: [] };
  }
}

export function writeRadarStore(file, store) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ records: store.records.slice(0, MAX_RADAR_RECORDS) });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const s = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

/** 主进程回来的结果只按白名单取字段（sidecar 不信任形状） */
export function normalizeRadarResult(raw) {
  const videos = (Array.isArray(raw?.videos) ? raw.videos : []).slice(0, 20).map((v) => ({
    aweme_id: s(v?.aweme_id, 32),
    url: /^https:\/\/www\.douyin\.com\/video\/\d+$/.test(v?.url || '') ? v.url : '',
    title: s(v?.title, 200),
    author: s(v?.author, 40),
    cover: /^https:\/\//.test(v?.cover || '') ? s(v.cover, 600) : '',
    create_time: n(v?.create_time),
    likes: n(v?.likes),
    comments: n(v?.comments),
    shares: n(v?.shares),
    collects: n(v?.collects),
    sampled: (Array.isArray(v?.sampled) ? v.sampled : []).slice(0, 200).map((c) => ({
      text: s(c?.text, 500),
      likes: n(c?.likes),
      reply_total: n(c?.reply_total),
      ip: s(c?.ip, 16),
      time: n(c?.time),
      replies: (Array.isArray(c?.replies) ? c.replies : []).slice(0, 20).map((r) => ({
        text: s(r?.text, 300), likes: n(r?.likes), ip: s(r?.ip, 16),
      })).filter((r) => r.text),
    })).filter((c) => c.text),
  }));
  const blocked = ['login', 'captcha', 'empty', 'cancelled'].includes(raw?.blocked) ? raw.blocked : null;
  return { videos, blocked, started_at: n(raw?.started_at), finished_at: n(raw?.finished_at) };
}

/** 已经采到评论的视频 ID：深挖时排除它们；停止/风控导致 sampled 为空的视频允许补采 */
export function radarCoveredVideoIds(record) {
  return (Array.isArray(record?.videos) ? record.videos : [])
    .filter((v) => typeof v?.aweme_id === 'string' && v.aweme_id && (Array.isArray(v.sampled) ? v.sampled.length : 0) > 0)
    .map((v) => v.aweme_id);
}

/**
 * 合并深挖结果：新视频追加；同一个视频只有在新一轮采到更多评论时才替换（用于补采停止前留下的空视频）。
 * 返回 added/updated 供页面区分「真的挖到新内容」和「搜索已经到底」。
 */
export function mergeRadarVideos(existing, incoming, limit = MAX_RADAR_VIDEOS_PER_RECORD) {
  const order = [];
  const byId = new Map();
  for (const video of Array.isArray(existing) ? existing : []) {
    const id = typeof video?.aweme_id === 'string' ? video.aweme_id : '';
    if (!id || byId.has(id) || order.length >= limit) continue;
    order.push(id);
    byId.set(id, video);
  }
  let added = 0;
  let updated = 0;
  for (const video of Array.isArray(incoming) ? incoming : []) {
    const id = typeof video?.aweme_id === 'string' ? video.aweme_id : '';
    if (!id) continue;
    const prev = byId.get(id);
    if (!prev) {
      if (order.length >= limit) continue;
      order.push(id);
      byId.set(id, video);
      added += 1;
      continue;
    }
    const prevCount = Array.isArray(prev?.sampled) ? prev.sampled.length : 0;
    const nextCount = Array.isArray(video?.sampled) ? video.sampled.length : 0;
    if (nextCount > prevCount) {
      byId.set(id, video);
      updated += 1;
    }
  }
  return { videos: order.map((id) => byId.get(id)), added, updated };
}

/** 全局统计：页面和 AI 摘要共用 */
export function radarStats(videos) {
  let comments = 0;
  let replies = 0;
  const ip = new Map();
  for (const v of videos) {
    for (const c of v.sampled) {
      comments += 1;
      replies += c.replies.length;
      if (c.ip) ip.set(c.ip, (ip.get(c.ip) || 0) + 1);
    }
  }
  return {
    videos: videos.length,
    video_likes: videos.reduce((a, v) => a + v.likes, 0),
    video_comments: videos.reduce((a, v) => a + v.comments, 0),
    sampled_comments: comments,
    sampled_replies: replies,
    ip_top: [...ip.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count })),
  };
}

export const BLOCK_NOTE = {
  login: '抖音评论区要求登录，已弹出抖音窗口；老师登录后可重新扫描。',
  captcha: '抖音弹出了安全验证；验证窗口被关闭、长时间未完成或多次验证仍未解除，采集已停止。下面是停止前已采到的数据。',
  cancelled: '本次扫描已手动停止。下面是停止前已采到的数据。',
  empty: '没有搜到带评论的相关视频，可以换个更口语化的关键词再试。',
};

/**
 * 给 AI 的摘要：视频列表 + 全局统计 + 按点赞排序的头部评论（带视频序号 v 便于引用）。
 * 不给全量，避免一个工具结果吃掉整个上下文。
 */
export function radarDigest(record) {
  const all = [];
  record.videos.forEach((v, i) => {
    for (const c of v.sampled) all.push({ v: i + 1, ...c });
  });
  all.sort((a, b) => b.likes - a.likes);
  return {
    record_id: record.id,
    keyword: record.keyword,
    scanned_at: new Date(record.created_at).toISOString(),
    stats: record.stats,
    blocked: record.blocked,
    note: record.blocked ? BLOCK_NOTE[record.blocked] : null,
    videos: record.videos.map((v, i) => ({
      v: i + 1, title: v.title, author: v.author, url: v.url,
      likes: v.likes, comments: v.comments, shares: v.shares, sampled: v.sampled.length,
    })),
    comments: all.slice(0, DIGEST_COMMENTS).map((c) => ({
      v: c.v,
      text: c.text.slice(0, 140),
      likes: c.likes,
      ip: c.ip || null,
      reply_total: c.reply_total || null,
      replies: c.replies.slice(0, 3).map((r) => r.text.slice(0, 80)),
    })),
    omitted_comments: Math.max(0, all.length - DIGEST_COMMENTS),
  };
}

/** 列表页用的轻量摘要（不含评论正文） */
export function radarListItem(record) {
  return {
    id: record.id,
    keyword: record.keyword,
    created_at: record.created_at,
    blocked: record.blocked,
    stats: record.stats,
    cover: record.videos.find((v) => v.cover)?.cover || '',
  };
}
