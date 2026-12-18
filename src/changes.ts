import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Fault, sha256 } from './core.js';
import { dateBound } from './filters.js';
import type { Reader } from './http.js';
import { atomicJson, ensureDir, locked, stat } from './local.js';
import { noteCounter, notes, trashedNotes, type NoteEntry } from './notes.js';
import { recordings, recordingTypes, type AudioEntry, type RecordingType } from './recordings.js';

const historyLimit = 64;
const maxFileSize = 64 * 1024 * 1024;
const accountPattern = /^[a-f0-9]{20}$/;
const cursorPattern = /^[a-f0-9]{20}\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const keyPattern = /^(recording|note):[\w.:-]{1,256}$/;
const fieldNames = ['metadata', 'revision', 'audio', 'original', 'arranged', 'summary'] as const;
type Field = (typeof fieldNames)[number];
type Fields = Partial<Record<Field, string>>;
type Kind = 'recording' | 'note';
type Visibility = 'active' | 'trash';
type Entry = { state: Visibility; type?: RecordingType; updatedAt: number | null; fields: Fields };
type Snapshot = {
  version: 1;
  account: string;
  cursor: string;
  observedAt: number;
  entries: Record<string, Entry>;
};
type Checkpoint = { cursor: string; observedAt: number };
type Manifest = { version: 1; account: string; latest?: string; cursors: Checkpoint[] };
export type Change = {
  kind: Kind;
  id: string;
  change: 'present' | 'added' | 'modified' | 'trashed' | 'restored' | 'removed';
  state: Visibility | null;
  type?: RecordingType;
  fields: Field[];
  updatedAt: number | null;
};
export type ChangeOptions = { dir: string; since?: string; cursor?: string };

function hash(value: unknown) {
  return sha256(JSON.stringify(value));
}
function recordingEntry(item: AudioEntry, state: Visibility): Entry {
  const { hasTranscript, hasArrangement, hasSummary, ...info } = item.info;
  return {
    state,
    type: info.type,
    updatedAt: info.modifiedAt,
    fields: {
      metadata: hash(info),
      revision: hash(item.cloudVersion ?? ''),
      ...(item.ref ? { audio: item.version } : {}),
      ...(hasTranscript ? { original: hash(item.transcript.segments) } : {}),
      ...(hasArrangement ? { arranged: hash(item.transcript.arranged) } : {}),
      ...(hasSummary ? { summary: hash(item.transcript.summary) } : {}),
    },
  };
}
function noteEntry(item: NoteEntry, state: Visibility): Entry {
  return {
    state,
    updatedAt: item.info.updatedAt,
    fields: { metadata: hash([item.info, item.hasResources]), revision: item.version },
  };
}

async function collect(client: Reader) {
  const entries: Record<string, Entry> = {};
  const add = (key: string, entry: Entry) => {
    if (entries[key]) throw new Fault('INCOMPLETE', '条目同时出现在正常目录和回收站，请重试。');
    entries[key] = entry;
  };
  // Reuse a single recording mapping for both views so a concurrent move
  // cannot be missed by fetching the active and trash mappings separately.
  const mapping = await client.recorder('pullmapping', { cloudMaxVersion: 0 });
  for (const state of ['active', 'trash'] as const) {
    for (const item of await recordings(client, state === 'trash', mapping))
      add('recording:' + item.info.id, recordingEntry(item, state));
  }
  const version = await noteCounter(client);
  for (const item of await notes(client)) add('note:' + item.info.id, noteEntry(item, 'active'));
  for (const item of await trashedNotes(client)) add('note:' + item.info.id, noteEntry(item, 'trash'));
  if (version !== (await noteCounter(client)))
    throw new Fault('INCOMPLETE', '笔记目录查询期间发生变化，请重试。');
  return entries;
}

const corrupt = () => new Fault('CONFLICT', '本地变化记录损坏或版本不兼容，请备份后检查状态文件。');
const expired = () => new Fault('NOT_FOUND', '变化游标不存在或已过期。');
function validCursor(cursor: unknown, account: string): cursor is string {
  return typeof cursor === 'string' && cursorPattern.test(cursor) && cursor.startsWith(account + '.');
}
function validTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000;
}
async function readJson(path: string): Promise<unknown> {
  const info = await stat(path);
  if (!info) return undefined;
  if (
    !info.isFile() ||
    info.size > maxFileSize ||
    (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.()))
  )
    throw corrupt();
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw corrupt();
  }
}
async function readManifest(path: string, account: string): Promise<Manifest> {
  const raw = await readJson(path);
  if (raw === undefined) return { version: 1, account, cursors: [] };
  const manifest = raw as Manifest;
  if (
    !manifest ||
    manifest.version !== 1 ||
    manifest.account !== account ||
    !Array.isArray(manifest.cursors) ||
    manifest.cursors.length > historyLimit ||
    !manifest.cursors.every(
      (entry) => entry && validCursor(entry.cursor, account) && validTime(entry.observedAt),
    ) ||
    new Set(manifest.cursors.map((entry) => entry.cursor)).size !== manifest.cursors.length ||
    (manifest.latest !== undefined && !manifest.cursors.some((entry) => entry.cursor === manifest.latest))
  )
    throw corrupt();
  return manifest;
}
async function readSnapshot(path: string, cursor: string, account: string): Promise<Snapshot> {
  const raw = await readJson(path);
  const snapshot = raw as Snapshot;
  if (
    !snapshot ||
    snapshot.version !== 1 ||
    snapshot.account !== account ||
    snapshot.cursor !== cursor ||
    !validTime(snapshot.observedAt) ||
    !snapshot.entries ||
    typeof snapshot.entries !== 'object' ||
    Array.isArray(snapshot.entries)
  )
    throw corrupt();
  for (const [key, entry] of Object.entries(snapshot.entries)) {
    if (
      !keyPattern.test(key) ||
      !entry ||
      !['active', 'trash'].includes(entry.state) ||
      (key.startsWith('recording:') ? !recordingTypes.includes(entry.type!) : entry.type !== undefined) ||
      (entry.updatedAt !== null && !validTime(entry.updatedAt)) ||
      !entry.fields ||
      typeof entry.fields !== 'object' ||
      Array.isArray(entry.fields) ||
      !digestPattern.test(entry.fields.metadata ?? '') ||
      !digestPattern.test(entry.fields.revision ?? '') ||
      !Object.entries(entry.fields).every(
        ([name, digest]) =>
          fieldNames.includes(name as Field) && typeof digest === 'string' && digestPattern.test(digest),
      )
    )
      throw corrupt();
  }
  return snapshot;
}

function compare(previous: Snapshot | undefined, next: Snapshot, since?: number): Change[] {
  const items: Change[] = [];
  for (const key of [
    ...new Set([...Object.keys(previous?.entries ?? {}), ...Object.keys(next.entries)]),
  ].sort()) {
    const before = previous?.entries[key];
    const after = next.entries[key];
    const entry = after ?? before!;
    const fields = fieldNames.filter((field) => before?.fields[field] !== after?.fields[field]);
    let change: Change['change'];
    if (!previous) {
      if (since === undefined || entry.updatedAt === null || entry.updatedAt < since) continue;
      change = 'present';
    } else {
      if (!before) change = 'added';
      else if (!after) change = 'removed';
      else if (before.state !== after.state) change = after.state === 'trash' ? 'trashed' : 'restored';
      else if (fields.length || before.updatedAt !== after.updatedAt) change = 'modified';
      else if (since !== undefined && entry.updatedAt !== null && entry.updatedAt >= since)
        change = 'present';
      else continue;
    }
    const separator = key.indexOf(':');
    items.push({
      kind: key.slice(0, separator) as Kind,
      id: key.slice(separator + 1),
      change,
      state: after?.state ?? null,
      ...(entry.type ? { type: entry.type } : {}),
      fields,
      updatedAt: entry.updatedAt,
    });
  }
  return items;
}

export async function changes(client: Reader, options: ChangeOptions) {
  const account = client.account.fingerprint;
  if (!accountPattern.test(account)) throw new Fault('PROTOCOL', '账号指纹格式异常。');
  if (options.cursor !== undefined && options.since !== undefined)
    throw new Fault('USAGE', '--since 和 --cursor 不能同时使用。');
  if (options.cursor !== undefined) {
    if (!cursorPattern.test(options.cursor)) throw new Fault('USAGE', '变化游标格式无效。');
    if (!validCursor(options.cursor, account))
      throw new Fault('ACCOUNT_MISMATCH', '变化游标属于另一个 vivo 账号。');
  }
  const since = options.since === undefined ? undefined : dateBound(options.since, false, Date.now());
  if (since !== undefined && since > Date.now()) throw new Fault('USAGE', '开始时间不能晚于当前时间。');
  const dir = resolve(options.dir);
  await ensureDir(dir, true);
  return locked(dir, async () => {
    const manifestPath = join(dir, account + '.json');
    const manifest = await readManifest(manifestPath, account);
    const snapshotPath = (cursor: string) => join(dir, cursor + '.json');
    let checkpoint = manifest.cursors.find((entry) => entry.cursor === (options.cursor ?? manifest.latest));
    if (options.cursor && !checkpoint) throw expired();
    if (since !== undefined) {
      const ordered = [...manifest.cursors].sort((a, b) => b.observedAt - a.observedAt);
      checkpoint = ordered.find((entry) => entry.observedAt <= since) ?? ordered.at(-1);
    }
    const previous = checkpoint
      ? await readSnapshot(snapshotPath(checkpoint.cursor), checkpoint.cursor, account)
      : undefined;
    if (previous && previous.observedAt !== checkpoint?.observedAt) throw corrupt();
    const entries = await collect(client);
    const cursor = account + '.' + randomUUID();
    const observedAt = Date.now();
    const next: Snapshot = { version: 1, account, cursor, observedAt, entries };
    const items = compare(previous, next, since);
    if (Buffer.byteLength(JSON.stringify(next)) + 1 > maxFileSize)
      throw new Fault('INCOMPLETE', '变化快照超过本地大小限制。');
    // A date query or explicit cursor can be used by an independent reader.
    // Keep the default polling baseline until the default poll succeeds.
    const latest = since === undefined && options.cursor === undefined ? cursor : manifest.latest;
    const cursors = [{ cursor, observedAt }, ...manifest.cursors];
    const kept = cursors.slice(0, historyLimit);
    const protectedCheckpoint = cursors.find((entry) => entry.cursor === latest);
    if (protectedCheckpoint && !kept.includes(protectedCheckpoint))
      kept[historyLimit - 1] = protectedCheckpoint;
    await atomicJson(snapshotPath(cursor), next);
    await atomicJson(manifestPath, { ...manifest, latest, cursors: kept });
    // Once the manifest is published the new cursor is usable. Cleanup must
    // never turn that successful result into an ambiguous failure.
    for (const old of cursors.filter((entry) => !kept.includes(entry)))
      await unlink(snapshotPath(old.cursor)).catch(() => {});
    return {
      cursor,
      baseline: previous === undefined,
      fromObservedAt: previous?.observedAt ?? null,
      observedAt,
      items,
    };
  });
}
