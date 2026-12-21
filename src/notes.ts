import { Fault, id, millis, object, rows, sha256, text, type Row } from './core.js';
import type { FileRef, Reader } from './http.js';

export interface Note {
  id: string;
  title: string;
  folderId: string | null;
  folder: string | null;
  createdAt: number | null;
  updatedAt: number | null;
  encrypted: boolean;
  supported: boolean;
  pinned: boolean;
}
export interface NoteEntry {
  info: Note;
  version: string;
  revision: string;
  digest: string;
  hasResources: boolean;
}
export interface Resource {
  id: string;
  name: string;
  mime: string;
  ref: FileRef;
}
export interface NoteDocument {
  html: string;
  resources: Resource[];
}
export type Folder = { id: string; name: string; parentId: string | null };

export async function noteCounter(client: Reader) {
  const { updateCount } = object(await client.note('sync/getSyncState', { type: 0 }), '笔记同步状态');
  if (typeof updateCount !== 'number' || !Number.isSafeInteger(updateCount) || updateCount < 0)
    throw new Fault('PROTOCOL', '缺少笔记同步版本。');
  return updateCount;
}

export async function folders(client: Reader): Promise<Folder[]> {
  const raw = rows(await client.note('noteBook/getList', { maxEntries: 100000 }), '笔记分组');
  if (raw.length >= 100000) throw new Fault('INCOMPLETE', '笔记分组超过单次查询上限。');
  return raw.map((row) => ({
    id: id(row.guid, '笔记分组'),
    name: text(row.nameNew) || text(row.name),
    parentId: text(row.parentGuid) || null,
  }));
}

function belongs(client: Reader, row: Row) {
  if (text(row.userId) !== client.account.userId) {
    throw new Fault('ACCOUNT_MISMATCH', '原子笔记数据不属于当前登录账号。');
  }
}
function parseEntry(client: Reader, row: Row, names: Map<string, string>, trash = false): NoteEntry {
  belongs(client, row);
  if (row.deleted !== (trash ? 0 : 1)) throw new Fault('INCOMPLETE', '笔记状态发生变化，请重试。');
  const encrypted = row.encryptType != null && row.encryptType !== 0;
  const digest = encrypted ? '' : text(row.contentDigest);
  const folderId = text(row.noteBookGuid);
  const updatedAt = millis(row.updateTime);
  const revision = text(row.updateSequenceNum);
  const info: Note = {
    id: id(row.guid, '笔记'),
    title: text(row.title).trim(),
    folderId: folderId || null,
    folder: names.get(folderId) ?? null,
    createdAt: millis(row.createTime) ?? null,
    updatedAt: updatedAt ?? null,
    encrypted,
    supported: !encrypted && row.type === 1,
    pinned: Number(row.stickTop) === 1,
  };
  return {
    info,
    digest,
    revision,
    hasResources: Array.isArray(row.resources) ? row.resources.length > 0 : !!row.resources,
    version: sha256(JSON.stringify([info, revision, row.contentUpdateTime, row.attrUpdateTime, digest])),
  };
}

export async function trashedNotes(client: Reader): Promise<NoteEntry[]> {
  let beforeUsn = Number.MAX_SAFE_INTEGER;
  const result = new Map<string, NoteEntry>();
  const names = new Map<string, string>();
  for (let page = 0; page < 10000; page++) {
    const data = object(
      await client.note('service/getRecentlyDeleted/v2', { type: 0, maxEntries: 20, beforeUsn }),
      '笔记回收站',
    );
    const batch = rows(data.notes, '笔记回收站');
    for (const row of batch) {
      const entry = parseEntry(client, row, names, true);
      if (result.has(entry.info.id)) throw new Fault('INCOMPLETE', '回收站分页重复。');
      result.set(entry.info.id, entry);
    }
    if (batch.length < 20) return [...result.values()];
    const next = Number(batch.at(-1)?.updateSequenceNum);
    if (!Number.isSafeInteger(next) || next < 0 || next >= beforeUsn) break;
    beforeUsn = next;
  }
  throw new Fault('INCOMPLETE', '回收站分页不完整，已停止。');
}

export async function notes(client: Reader): Promise<NoteEntry[]> {
  const stats = object(await client.note('statistics/note', { type: 0, encryptType: null }), '笔记统计');
  const total = Number(stats.totalNotes);
  if (stats.totalNotes == null || !Number.isSafeInteger(total) || total < 0) {
    throw new Fault('PROTOCOL', '未能确认笔记总数。');
  }
  const names = new Map((await folders(client)).map((f) => [f.id, f.name]));
  const result = new Map<string, NoteEntry>();
  const cursors = new Set<number>();
  let cursor: number | undefined;
  for (let page = 1; page <= 10000; page++) {
    const params: Row = { maxEntries: 50, pageNum: page, sortField: 0, syncProtocolVersion: 200 };
    if (cursor !== undefined) params.beforeTimeMs = cursor;
    const data = object(await client.note('note/getAllNote/v2', params), '笔记列表');
    // Moving the last note to trash returns an explicit null rather than [].
    if (total === 0 && data.notes === null) return [];
    const batch = rows(data.notes, '笔记列表');
    for (const row of batch) {
      const entry = parseEntry(client, row, names);
      if (result.has(entry.info.id)) throw new Fault('INCOMPLETE', '笔记分页发生重复，请重试。');
      result.set(entry.info.id, entry);
    }
    if (result.size >= total || batch.length === 0) break;
    const next = data.chunkLowTime;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || cursors.has(next)) {
      throw new Fault('INCOMPLETE', '笔记分页游标异常，请重试。');
    }
    cursors.add(next);
    cursor = next;
  }
  if (result.size !== total) throw new Fault('INCOMPLETE', '笔记数量与云端统计不一致，未能获取完整目录。');
  return [...result.values()].sort(
    (a, b) => (b.info.updatedAt ?? 0) - (a.info.updatedAt ?? 0) || a.info.id.localeCompare(b.info.id),
  );
}

function resource(client: Reader, row: Row, guid: string): Resource {
  belongs(client, row);
  if (text(row.noteGuid) !== guid) throw new Fault('INCOMPLETE', '附件与当前笔记不匹配。');
  const key = id(row.guid, '笔记附件');
  const bytes = Number(row.resourceSize);
  return {
    id: key,
    name: text(row.name) || key,
    mime: text(row.mime).toLowerCase(),
    ref: {
      metaId: id(row.resourceKey, '笔记附件'),
      domain: text(row.domainAddr),
      bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined,
    },
  };
}
export function unavailableNote(info: Note) {
  if (info.encrypted) return new Fault('UNSUPPORTED', '已加密的笔记需要在手机上解锁。');
  if (!info.supported) return new Fault('UNSUPPORTED', '暂不支持手写或其他专有笔记格式。');
}
export async function readNote(client: Reader, entry: NoteEntry): Promise<NoteDocument> {
  const { info, revision } = entry;
  const problem = unavailableNote(info);
  if (problem) throw problem;
  const guid = info.id;
  const html = await client.note('note/getContent/v2', { guid });
  if (typeof html !== 'string') throw new Fault('PROTOCOL', '笔记正文不是可识别的富文本。');
  const detail = object(
    await client.note('note/getIncludeItem/v2', { guid, syncProtocolVersion: 200 }),
    '笔记详情',
  );
  belongs(client, detail);
  if (
    detail.guid !== guid ||
    detail.deleted !== 1 ||
    (detail.encryptType ?? 0) !== 0 ||
    (revision && text(detail.updateSequenceNum) !== revision) ||
    (info.updatedAt && millis(detail.updateTime) !== info.updatedAt)
  ) {
    throw new Fault('INCOMPLETE', '笔记在读取时发生变化，请重新拉取。');
  }
  const resources = rows(detail.resources ?? [], '笔记附件').map((row) => resource(client, row, guid));
  if (
    (entry.hasResources && !resources.length) ||
    new Set(resources.map((r) => r.id)).size !== resources.length
  ) {
    throw new Fault('INCOMPLETE', '附件列表不完整或重复，请重试。');
  }
  if (!html.trim() && entry.digest.trim() && !resources.length) {
    throw new Fault('INCOMPLETE', '目录有内容但未取得正文。');
  }
  return { html, resources };
}
