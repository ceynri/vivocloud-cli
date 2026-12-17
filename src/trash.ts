import { resolve } from 'node:path';
import { Fault, object, sha256 } from './core.js';
import { inspect } from './files.js';
import { select } from './filters.js';
import type { Reader, Vivo } from './http.js';
import { locked, stat } from './local.js';
import { noteMarkdown, transcriptMarkdown, type TextKind } from './markdown.js';
import { notes, readNote, trashedNotes, type NoteEntry } from './notes.js';
import { hasText, recordings, type AudioEntry } from './recordings.js';
import { checkAssetsDir, layout, loadState, type State } from './state.js';

type Client = Reader & Pick<Vivo, 'moveNotes' | 'moveRecordings'>;
type Kind = 'recording' | 'note';
type Item = AudioEntry | NoteEntry;
type Options = { require?: string; dir: string; confirm?: string; dryRun?: boolean };

function snapshot(client: Reader, kind: Kind, trash: boolean): Promise<Item[]> {
  if (kind === 'recording') return recordings(client, trash);
  return trash ? trashedNotes(client) : notes(client);
}

export async function trashList(client: Reader, kind: Kind) {
  return (await snapshot(client, kind, true)).map((item) => item.info);
}

async function noteCounter(client: Reader) {
  const { updateCount } = object(await client.note('sync/getSyncState', { type: 0 }), '笔记同步状态');
  if (typeof updateCount !== 'number' || !Number.isSafeInteger(updateCount) || updateCount < 0)
    throw new Fault('PROTOCOL', '缺少笔记同步版本。');
  return updateCount;
}

const stale = () => new Fault('CONFLICT', '云端或本地版本不符，或缺少完整副本。请同步、校验后重新预演。');

async function verifyCopy(client: Reader, item: Item, dir: string, state: State, originalOnly: boolean) {
  const check = async (kind: string, version: string) => {
    const row = state.entries[kind + ':' + item.info.id];
    if (!row || row.version !== version || row.warnings?.length) throw stale();
    for (const file of [row.main, ...row.assets]) {
      if ((await inspect(dir, file)) !== 'ok') throw stale();
    }
    return row;
  };
  if ('transcript' in item) {
    const verifiedHash = async (kind: TextKind) => {
      const hash = sha256(transcriptMarkdown(item, kind));
      const row = state.entries[kind + ':' + item.info.id];
      if (row?.version !== hash || row.main.sha256 !== hash || row.warnings?.length) return;
      if ((await inspect(dir, row.main)) === 'ok') return hash;
    };
    if (originalOnly) {
      if (!item.info.hasTranscript) throw stale();
      const hash = (await verifiedHash('transcript')) ?? (await verifiedHash('original'));
      if (!hash) throw stale();
      return hash;
    }
    if (!item.ref) throw stale();
    const audio = await check('recording', item.version);
    if (hasText(item) && !(await verifiedHash('transcript'))) {
      if (item.info.hasTranscript && !(await verifiedHash('original'))) throw stale();
      if (item.info.hasArrangement && !(await verifiedHash('arranged'))) throw stale();
      if (item.info.hasSummary && !(await verifiedHash('summary'))) throw stale();
    }
    return audio.main.sha256;
  }
  const local = await check('note', item.version);
  const doc = await readNote(client, item);
  if (local.assets.length !== doc.resources.length) throw stale();
  const paths = new Map(doc.resources.map((resource, i) => [resource.id, local.assets[i]!.path]));
  const { content, warnings } = noteMarkdown(doc, item.info.title, paths);
  if (warnings.length || sha256(content) !== local.main.sha256) throw stale();
  return local.main.sha256;
}

export async function recycle(client: Client, kind: Kind, restore: boolean, ids: string[], options: Options) {
  if (!ids.length || (options.dryRun && options.confirm !== undefined))
    throw new Fault('USAGE', '请指定 ID。--dry-run 和 --confirm 不能同时使用。');
  if (
    options.require !== undefined &&
    (restore || kind !== 'recording' || !['full', 'original'].includes(options.require))
  )
    throw new Fault('USAGE', 'rec delete --require 仅支持 full 或 original。');
  const requirement = kind === 'recording' && !restore ? (options.require ?? 'full') : undefined;
  const dir = resolve(options.dir);
  const run = async () => {
    const counter = kind === 'note' ? await noteCounter(client) : undefined;
    const chosen = select(await snapshot(client, kind, restore), ids);
    const selected = chosen.map((i) => i.info.id);
    const state = restore ? undefined : await loadState(dir, client.account.fingerprint);
    const revisions = [];
    const opList = [];
    const items = [];
    for (const item of chosen) {
      const { id, title } = item.info;
      if ('transcript' in item) {
        if (item.inRecycle !== restore || !item.cloudVersion || !/^\d+$/.test(item.cloudVersion))
          throw new Fault('INCOMPLETE', '缺少可信的录音版本或回收站状态。');
        opList.push({ guid: id, cloudVersion: item.cloudVersion });
        revisions.push(item.cloudVersion);
      } else {
        if (!item.revision || item.info.encrypted)
          throw new Fault('UNSUPPORTED', '加密或无版本的笔记请在手机操作。');
        revisions.push(item.revision);
      }
      const localSha256 = state
        ? await verifyCopy(client, item, dir, state, requirement === 'original')
        : undefined;
      items.push({
        id,
        title,
        localSha256,
        ...(requirement ? { require: requirement } : {}),
        ...('type' in item.info ? { type: item.info.type } : {}),
      });
    }
    const action = restore ? 'restore' : 'delete';
    const confirmation = sha256(
      JSON.stringify([client.account.fingerprint, kind, action, items, revisions, counter]),
    ).slice(0, 20);
    if (options.confirm === undefined) return { kind, action, dryRun: true, items, confirmation };
    if (options.confirm !== confirmation)
      throw new Fault('CONFLICT', '确认码不匹配或预演已变化，请重新预演。');
    if (counter !== undefined && counter !== (await noteCounter(client))) throw stale();
    // Never repeat an ambiguous write. Verify both views, including partial moves.
    try {
      if (counter !== undefined) await client.moveNotes(restore, selected, counter);
      else await client.moveRecordings(restore, opList);
      const destination = new Set((await snapshot(client, kind, !restore)).map((i) => i.info.id));
      const source = new Set((await snapshot(client, kind, restore)).map((i) => i.info.id));
      const done = (id: string) => destination.has(id) && !source.has(id);
      return {
        kind,
        action,
        dryRun: false,
        items: items.filter((i) => done(i.id)),
        failed: items
          .filter((i) => !done(i.id))
          .map((i) => ({ ...i, code: 'UNCONFIRMED', error: '未确认云端状态，请先查询正常列表和回收站。' })),
      };
    } catch (e) {
      if (e instanceof Fault && ['AUTH_REQUIRED', 'RATE_LIMITED', 'SERVICE'].includes(e.code))
        throw new Fault(e.code, e.message + ' 请先核对正常列表和回收站，勿直接重试。');
      throw new Fault('UNCONFIRMED', '无法确认云端操作结果。请先查询正常列表和回收站，勿直接重试。');
    }
  };
  if (restore) return run();
  if (!(await stat(dir))?.isDirectory()) throw stale();
  return locked(dir, async () => {
    if (!(await layout(dir, 'leaf')).length) throw stale();
    await checkAssetsDir(dir);
    return run();
  });
}
