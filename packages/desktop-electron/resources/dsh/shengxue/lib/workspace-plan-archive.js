import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ARCHIVE_FOLDER = '志愿表归档';

function archiveConflict(message) {
  return Object.assign(new Error(message), { code: 'WORKSPACE_ARCHIVE_CONFLICT' });
}

function archivedIdentity(plan) {
  return [plan.profile_id, plan.plan_id, plan.version_id ?? 'current'].join(':');
}

function managedDocument(identity, content) {
  const digest = createHash('sha256').update(identity).update('\0').update(content).digest('hex');
  // Keep the Markdown heading first; the footer isn't displayed in normal Markdown previews.
  return `${content}\n<!-- sx-workspace-archive:v1:${identity}:${digest} -->\n`;
}

function isUnmodifiedArchive(identity, document) {
  const index = document.lastIndexOf('\n<!-- sx-workspace-archive:v1:');
  return index >= 0 && managedDocument(identity, document.slice(0, index)) === document;
}

// A current version the server no longer returns stays as an offline copy, never as the current plan.
function offlineIdentity(identity) {
  return `${identity}:offline`;
}

function localTime(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function offlineDocument(plain, lastSyncedMs, checkedMs) {
  const banner = [
    `> 离线副本：${localTime(checkedMs)} 同步时服务端已不再返回这份志愿表（可能已删除或无权查看）。`,
    `> 本文件最后一次同步于 ${localTime(lastSyncedMs)}，内容仅供参考，不是当前版本。`,
  ];
  const lines = plain.split('\n');
  const heading = lines[0]?.startsWith('# ') ? `# [离线副本] ${lines[0].slice(2)}` : '# [离线副本] 志愿表';
  const rest = lines[0]?.startsWith('# ') ? lines.slice(1) : lines;
  return [heading, '', ...banner, ...rest].join('\n');
}

function markdown(value) {
  return String(value ?? '').replace(/[\r\n\u0000-\u001f]+/g, ' ').replace(/[&<>"'\\|`*_#\[\]~]/g,
    (character) => `&#${character.charCodeAt(0)};`).trim();
}

function planDocument(plan) {
  const version = plan.version_id == null ? '当前版本' : `历史版本 ${plan.version_id}`;
  const metadata = [
    ['学员', plan.student_name], ['档案编号', plan.profile_id], ['志愿表编号', plan.plan_id],
    ['版本', version], ['记录时间', plan.saved_at], ['赛道', plan.track === 'art' ? '艺术类' : '普通类'],
    ['批次', plan.batch_name], ['状态', plan.status === 'final' ? '定稿' : '草稿'],
  ];
  const lines = [`# ${markdown(plan.name) || '志愿表'}`, '',
    ...metadata.filter(([, value]) => value).map(([label, value]) => `- ${label}：${markdown(value)}`), ''];
  if (!plan.items.length) return [...lines, '暂无志愿。', ''].join('\n');
  lines.push('| 志愿号 | 院校 | 专业组 | 专业 | 调剂 |', '| --- | --- | --- | --- | --- |');
  for (const item of plan.items) {
    const no = item.major_no ? `${item.volunteer_no}-${item.major_no}` : item.volunteer_no;
    const cells = [no, item.school_name, item.group_code, item.major_name, item.is_adjust ? '服从' : '不服从'];
    lines.push(`| ${cells.map(markdown).join(' | ')} |`);
  }
  return [...lines, ''].join('\n');
}

function ordinaryDirectory(dir, create = false) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!fs.lstatSync(dir).isDirectory()) throw archiveConflict('归档位置存在同名文件或链接');
}

export function writeWorkspacePlan(root, plan) {
  const ids = [plan.profile_id, plan.plan_id, ...(plan.version_id == null ? [] : [plan.version_id])];
  if (!ids.every((id) => Number.isSafeInteger(id) && id > 0) || !Array.isArray(plan.items)) {
    throw new Error('志愿表归档数据不完整');
  }
  ordinaryDirectory(root);
  let dir = root;
  const folders = [ARCHIVE_FOLDER, `档案-${plan.profile_id}`, `志愿表-${plan.plan_id}`];
  if (plan.version_id != null) folders.push('历史版本');
  for (const folder of folders) {
    dir = path.join(dir, folder);
    ordinaryDirectory(dir, true);
  }

  const filename = plan.version_id == null ? '当前版本.md' : `版本-${plan.version_id}.md`;
  const target = path.join(dir, filename);
  const identity = archivedIdentity(plan);
  const plain = planDocument(plan);
  const content = managedDocument(identity, plain);
  let previous = null;
  try {
    if (!fs.lstatSync(target).isFile()) throw archiveConflict('归档文件位置存在同名目录或链接');
    previous = fs.readFileSync(target, 'utf8');
    if (previous === content || previous === plain) return false;
    // Legacy folders and edited Markdown don't carry proof that they can be replaced.
    const replaceable = isUnmodifiedArchive(identity, previous) || isUnmodifiedArchive(offlineIdentity(identity), previous);
    if (plan.version_id != null || !replaceable) {
      throw archiveConflict('归档位置有同名文件或已修改的归档，已保留原文件');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const temporary = path.join(dir, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (previous === null) {
      // Link publishes the complete file without replacing a newly created user file.
      try { fs.linkSync(temporary, target); } catch (error) {
        if (error.code === 'EEXIST') throw archiveConflict('归档位置刚出现同名文件，已保留原文件');
        throw error;
      }
    } else {
      // The sync queue serializes application writes. Re-check for user edits before replacing.
      if (!fs.lstatSync(target).isFile() || fs.readFileSync(target, 'utf8') !== previous) {
        throw archiveConflict('归档文件已被修改，已保留原文件');
      }
      fs.renameSync(temporary, target);
    }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return true;
}

/**
 * After a complete sync, mark each unmodified 当前版本.md whose plan the server no longer returns.
 * User-edited or unrecognised files are left alone; history versions are kept as they are.
 * @param {Set<string>} currentKeys `${profile_id}:${plan_id}` of every current plan the server returned
 */
export function markOfflineCurrentPlans(root, currentKeys, now = Date.now()) {
  const result = { offline: 0, kept: 0 };
  const archive = path.join(root, ARCHIVE_FOLDER);
  const entries = (dir) => {
    try {
      if (!fs.lstatSync(dir).isDirectory()) return [];
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const idOf = (name, prefix) => {
    if (!name.startsWith(prefix)) return null;
    const id = Number(name.slice(prefix.length));
    return Number.isSafeInteger(id) && id > 0 && String(id) === name.slice(prefix.length) ? id : null;
  };
  for (const profileEntry of entries(archive)) {
    const profileId = profileEntry.isDirectory() ? idOf(profileEntry.name, '档案-') : null;
    if (profileId == null) continue;
    for (const planEntry of entries(path.join(archive, profileEntry.name))) {
      const planId = planEntry.isDirectory() ? idOf(planEntry.name, '志愿表-') : null;
      if (planId == null || currentKeys.has(`${profileId}:${planId}`)) continue;
      const target = path.join(archive, profileEntry.name, planEntry.name, '当前版本.md');
      let stat;
      try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isFile()) { result.kept++; continue; }
      const identity = [profileId, planId, 'current'].join(':');
      const previous = fs.readFileSync(target, 'utf8');
      if (isUnmodifiedArchive(offlineIdentity(identity), previous)) continue;
      if (!isUnmodifiedArchive(identity, previous)) { result.kept++; continue; }
      const plain = previous.slice(0, previous.lastIndexOf('\n<!-- sx-workspace-archive:v1:'));
      const content = managedDocument(offlineIdentity(identity), offlineDocument(plain, stat.mtimeMs, now));
      const temporary = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        if (!fs.lstatSync(target).isFile() || fs.readFileSync(target, 'utf8') !== previous) { result.kept++; continue; }
        fs.renameSync(temporary, target);
        result.offline++;
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    }
  }
  return result;
}
