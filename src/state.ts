import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Fault, object, sha256 } from './core.js';
import { allowedTypes } from './filters.js';
import { inspect, type Artifact } from './files.js';
import { atomicJson, locked, stat } from './local.js';
import type { Recording } from './recordings.js';
import type { Note } from './notes.js';
import type { TextFormat } from './transcript.js';

const STATE_FILE = '.vivocloud-state.json';
const digest = /^[a-f0-9]{64}$/;
const entryKey =
  /^(?:note|recording|(?:transcript|original|arranged|summary)(?:\.(?:json|jsonl|txt|srt|vtt))?):[\w.:-]{1,256}$/;
export type Kind = 'recording' | 'transcript' | 'original' | 'arranged' | 'summary' | 'note';
type LocalInfo =
  Pick<Recording, 'type' | 'duration' | 'recordedAt' | 'timeSource'> | Pick<Note, 'createdAt' | 'updatedAt'>;
// Preserve only the local routing fields, never the original cloud response.
export function localInfo(info: LocalInfo): LocalInfo {
  if ('recordedAt' in info) {
    const { type, duration, recordedAt, timeSource } = info;
    return { type, duration, recordedAt, timeSource };
  }
  return { createdAt: info.createdAt, updatedAt: info.updatedAt };
}
export type Snapshot = {
  version: string;
  main: Artifact;
  assets: Artifact[];
  info?: LocalInfo;
  warnings?: string[];
};
// Use the same identity for a live delivery and a later offline replay.
export function contentHash(main: Artifact, assets: Artifact[]) {
  return assets.length ? sha256(JSON.stringify([main.sha256, ...assets.map((a) => a.sha256)])) : main.sha256;
}
export type State = {
  version: 1;
  account: string;
  entries: Record<string, Snapshot>;
  retry?: Record<string, string>;
};

function validFile(value: unknown, attachment: boolean) {
  const file = object(value, '本地状态文件');
  if (
    typeof file.path !== 'string' ||
    typeof file.sha256 !== 'string' ||
    !digest.test(file.sha256) ||
    typeof file.bytes !== 'number' ||
    !Number.isSafeInteger(file.bytes) ||
    file.bytes <= 0
  )
    return false;
  const [prefix, name, ...extra] = file.path.split('/');
  if (attachment ? prefix !== 'assets' || !name || extra.length : name != null) return false;
  const base = attachment ? name : prefix;
  return !!base && !base.startsWith('.') && !/[:\\\x00-\x1f]/.test(base);
}

export async function loadState(dir: string, account?: string): Promise<State> {
  const parent = await stat(dir);
  if (parent && !parent.isDirectory()) throw new Fault('LOCAL_IO', '输出路径不是普通目录。');
  const path = join(dir, STATE_FILE);
  const info = await stat(path);
  if (!info) {
    if (!account) throw new Fault('NOT_FOUND', '当前目录没有拉取记录。');
    return { version: 1, account, entries: {} };
  }
  if (!info.isFile() || info.size > 64 * 1024 * 1024) throw new Fault('CONFLICT', '本地状态文件异常。');
  const raw = await readFile(path, 'utf8');
  let state: State;
  try {
    state = JSON.parse(raw);
    if (
      state.version !== 1 ||
      !/^[a-f0-9]{20}$/.test(state.account) ||
      (state.retry !== undefined &&
        (!state.retry ||
          typeof state.retry !== 'object' ||
          Array.isArray(state.retry) ||
          !Object.entries(state.retry).every(
            ([key, version]) => entryKey.test(key) && typeof version === 'string' && digest.test(version),
          ))) ||
      !state.entries ||
      typeof state.entries !== 'object' ||
      Array.isArray(state.entries)
    )
      throw new Error();
    for (const [key, row] of Object.entries(state.entries)) {
      if (
        !entryKey.test(key) ||
        !digest.test(row.version) ||
        (row.warnings !== undefined &&
          (!Array.isArray(row.warnings) || !row.warnings.every((w) => typeof w === 'string'))) ||
        (row.info !== undefined && (!row.info || typeof row.info !== 'object' || Array.isArray(row.info))) ||
        !validFile(row.main, false) ||
        !Array.isArray(row.assets) ||
        !row.assets.every((asset) => validFile(asset, true))
      )
        throw new Error();
    }
  } catch {
    throw new Fault('CONFLICT', '本地拉取记录损坏或版本不兼容，已停止。请备份后检查状态文件。');
  }
  if (account && state.account !== account)
    throw new Fault('ACCOUNT_MISMATCH', '输出目录属于另一个 vivo 账号，请换一个目录。');
  return state;
}

export async function saveState(dir: string, state: State) {
  await atomicJson(join(dir, STATE_FILE), state);
}

export async function checkAssetsDir(dir: string) {
  const info = await stat(join(dir, 'assets'));
  if (info && !info.isDirectory()) throw new Fault('LOCAL_IO', '附件目录不能是文件或符号链接。');
}

function describe(dir: string, key: string, item: Snapshot) {
  const separator = key.indexOf(':');
  const [kind, format] = key.slice(0, separator).split('.') as [Kind, TextFormat?];
  return {
    ...(item.info ? localInfo(item.info) : {}),
    kind,
    ...(kind === 'recording' || kind === 'note' ? {} : { format: format ?? ('markdown' as const) }),
    id: key.slice(separator + 1),
    file: join(dir, item.main.path),
    bytes: item.main.bytes,
    sha256: item.main.sha256,
    contentSha256: contentHash(item.main, item.assets),
    assets: item.assets.map((asset) => join(dir, asset.path)),
    warnings: item.warnings ?? [],
  };
}

async function scan(output: string, types?: Set<string>) {
  const dir = resolve(output);
  if (!(await stat(dir))?.isDirectory()) throw new Fault('NOT_FOUND', '验证目录不存在或不是普通目录。');
  return locked(dir, async () => {
    const state = await loadState(dir);
    await checkAssetsDir(dir);
    const issues: { key: string; file: string; reason: 'missing' | 'changed' }[] = [];
    const items = [];
    let checked = 0;
    for (const [key, item] of Object.entries(state.entries)) {
      if (types && !key.startsWith('note:')) {
        const type = item.info && 'type' in item.info ? item.info.type : 'unknown';
        if (!types.has(type)) continue;
      }
      const before = issues.length;
      for (const file of [item.main, ...item.assets]) {
        const result = await inspect(dir, file);
        if (result !== 'ok') issues.push({ key, file: join(dir, file.path), reason: result });
        checked++;
      }
      if (types && before === issues.length) items.push(describe(dir, key, item));
    }
    return { outputDir: dir, checked, valid: checked - issues.length, issues, items };
  });
}

export async function verify(output: string) {
  const { outputDir, checked, valid, issues } = await scan(output);
  return { outputDir, checked, valid, issues };
}

export async function inbox(output: string, type = 'recorder') {
  const types = allowedTypes(type);
  const dirs = await localDirs(output);
  const results = await Promise.all(dirs.map((dir) => scan(dir, types)));
  const all = results.flatMap((r) => r.items);
  const texts = new Set(
    all.filter((item) => item.kind === 'transcript' || item.kind === 'original').map((item) => item.id),
  );
  const items = all.filter((item) => item.kind !== 'recording' || !texts.has(item.id));
  return { items, issues: results.flatMap((r) => r.issues) };
}

// A downstream agent can reconstruct its queue after a missed notification
// without forcing a second cloud download.
export async function localFiles(output: string) {
  const dir = resolve(output);
  const state = await loadState(dir);
  await checkAssetsDir(dir);
  const files = [];
  for (const [key, item] of Object.entries(state.entries)) {
    const row = describe(dir, key, item);
    files.push({ ...row, present: (await stat(row.file))?.isFile() ?? false });
  }
  return files;
}

// A leaf is written by rec pull / note export. A sync archive owns two leaves.
// A legacy mix must never silently omit files or start a second download.
export async function layout(root: string, expected?: 'leaf' | 'archive') {
  const info = await stat(root);
  if (info && !info.isDirectory()) throw new Fault('LOCAL_IO', '输出目录不能是文件或符号链接。');
  const direct = !!(await stat(join(root, STATE_FILE)));
  const dirs = [];
  for (const name of ['recordings', 'notes']) {
    const dir = join(root, name);
    if ((await stat(dir))?.isDirectory() && (await stat(join(dir, STATE_FILE)))) dirs.push(dir);
  }
  if (direct && dirs.length)
    throw new Fault('CONFLICT', '根目录与子目录都含拉取记录。请先备份，分开两套目录后再处理。');
  if (expected === 'leaf' && dirs.length)
    throw new Fault('CONFLICT', '这是同步根目录。单独导出时请指定 recordings 或 notes 子目录。');
  if (expected === 'archive' && direct)
    throw new Fault('CONFLICT', '这是单项导出目录。请改用独立的同步根目录。');
  return direct ? [root] : dirs;
}

export async function localDirs(output: string) {
  const dirs = await layout(resolve(output));
  if (!dirs.length) throw new Fault('NOT_FOUND', '未找到本地拉取记录。');
  if (dirs.length > 1) {
    const accounts = await Promise.all(dirs.map(async (dir) => (await loadState(dir)).account));
    if (new Set(accounts).size !== 1)
      throw new Fault('ACCOUNT_MISMATCH', '两个子目录属于不同账号，请分别指定子目录。');
  }
  return dirs;
}
