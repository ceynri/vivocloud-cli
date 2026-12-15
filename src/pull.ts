import { join, resolve, relative } from 'node:path';
import { Fault, failure, sha256 } from './core.js';
import { attachmentExt, download, writeText, type Artifact, type Written } from './files.js';
import type { Reader } from './http.js';
import { ensureDir, locked, stat } from './local.js';
import { literal, markdown, transcriptMarkdown } from './markdown.js';
import { notes, readNote, unavailableNote, type NoteEntry } from './notes.js';
import { hasText, recordings, type AudioEntry } from './recordings.js';
import type { makeFilter } from './filters.js';
import {
  checkAssetsDir,
  contentHash,
  layout,
  loadState,
  localInfo,
  saveState,
  type Kind,
  type Snapshot,
} from './state.js';

type Work = {
  kind: Kind;
  id: string;
  title: string;
  version: string;
  info: AudioEntry['info'] | NoteEntry['info'];
  unavailable?: Fault;
  perform: (dir: string) => Promise<{ main: Written; assets?: Artifact[]; warnings?: string[] }>;
};
export type PullOptions = {
  output: string;
  dryRun?: boolean;
  limit?: number;
  force?: boolean;
  restoreMissing?: boolean;
};
type Plan = Pick<Work, 'kind' | 'id' | 'title'>;
type Saved = Plan & {
  file: string;
  relativePath: string;
  sha256: string;
  contentSha256: string;
  bytes: number;
  existing: boolean;
  assets: string[];
  warnings: string[];
};
export type Problem = Plan & { code: string; error: string };
export type Report = {
  outputDir: string;
  dryRun: boolean;
  matched: number;
  alreadyPulled: number;
  planned: Plan[];
  pulled: Saved[];
  transcripts: Saved[];
  failed: Problem[];
};

function audioJob(client: Reader, item: AudioEntry): Work {
  const { title, id, extension } = item.info;
  const ref = item.ref;
  const unavailable = ref
    ? undefined
    : new Fault('INCOMPLETE', '云端没有可下载的原录音，请检查手机同步进度。');
  return {
    kind: 'recording',
    id,
    title,
    version: item.version,
    info: item.info,
    unavailable,
    async perform(dir) {
      if (!ref) throw unavailable;
      const main = await download(client, ref, { dir, key: id, stem: title, ext: extension, audio: true });
      return { main };
    },
  };
}

function textJob(item: AudioEntry): Work {
  const { title, id } = item.info;
  const content = transcriptMarkdown(item);
  return {
    kind: 'transcript',
    id,
    title,
    version: sha256(content),
    info: item.info,
    async perform(dir) {
      const main = await writeText(dir, id, title + '--' + sha256(id).slice(0, 8), content, 'transcript.md');
      return { main };
    },
  };
}

function noteJob(client: Reader, item: NoteEntry): Work {
  const { title, id } = item.info;
  return {
    kind: 'note',
    id,
    title,
    version: item.version,
    info: item.info,
    unavailable: unavailableNote(item.info),
    async perform(dir) {
      const doc = await readNote(client, item);
      const paths = new Map<string, string>();
      const assets: Artifact[] = [];
      if (doc.resources.length) await ensureDir(join(dir, 'assets'));
      for (const resource of doc.resources) {
        const key = id + ':' + resource.id;
        const saved = await download(client, resource.ref, {
          dir: join(dir, 'assets'),
          key,
          stem: sha256(key).slice(0, 24),
          ext: attachmentExt(resource.name, resource.mime),
        });
        const path = 'assets/' + saved.path;
        paths.set(resource.id, path);
        assets.push({ path, sha256: saved.sha256, bytes: saved.bytes });
      }
      const { markdown: body, warnings } = markdown(doc, paths);
      if (!body && !title) throw new Fault('UNSUPPORTED', '未取得可导出的文字或附件。');
      const content = (title ? '# ' + literal(title) + '\n\n' : '') + body + '\n';
      const stem = (title || '原子笔记') + '--' + sha256(id).slice(0, 10);
      const main = await writeText(dir, id, stem, content);
      return { main, assets, warnings };
    },
  };
}

async function pending(item: Work, old: Snapshot | undefined, dir: string, options: PullOptions) {
  if (options.force || !old || old.version !== item.version) return true;
  if (options.restoreMissing) {
    for (const file of [old.main, ...old.assets]) {
      if (!(await stat(join(dir, file.path)))?.isFile()) return true;
    }
  }
  return false;
}

const retryKey = (job: Work) => job.kind + ':' + job.id;

async function batch(client: Reader, groups: Work[][], options: PullOptions, separateText: boolean) {
  const dir = resolve(options.output);
  const report: Report = {
    outputDir: dir,
    dryRun: !!options.dryRun,
    matched: groups.length,
    alreadyPulled: 0,
    planned: [],
    pulled: [],
    transcripts: [],
    failed: [],
  };
  const run = async () => {
    const initialized = (await layout(dir, 'leaf')).length > 0;
    const state = await loadState(dir, client.account.fingerprint);
    await checkAssetsDir(dir);
    // For limited runs, give an untried version a turn before retrying a failed
    // one. Repeated failures rotate to the back. Keep the per-call limit intact.
    const deferred = new Map(Object.entries(state.retry ?? {}));
    if (options.limit && !options.force && deferred.size) {
      const rank = new Map([...deferred.keys()].map((key, i) => [key, i + 1]));
      const priority = (group: Work[]) =>
        Math.max(
          ...group.map((job) => {
            const key = retryKey(job);
            return deferred.get(key) === job.version ? rank.get(key)! : 0;
          }),
        );
      const order = new Map(groups.map((group) => [group, priority(group)]));
      groups.sort((a, b) => order.get(a)! - order.get(b)!);
    }
    let selected = 0;
    let refreshed = !initialized && !options.dryRun;
    for (const group of groups) {
      const jobs = [];
      for (const job of group) {
        const old = state.entries[job.kind + ':' + job.id];
        if (await pending(job, old, dir, options)) jobs.push(job);
        else if (old && !options.dryRun) {
          const info = localInfo(job.info);
          if (JSON.stringify(info) !== JSON.stringify(old.info)) {
            old.info = info;
            refreshed = true;
          }
        }
      }
      if (jobs.length === 0) {
        report.alreadyPulled++;
        continue;
      }
      if (options.limit && selected >= options.limit) continue;
      // Known unavailable items never starve the remaining queue under --limit.
      let counted = false;
      for (const job of jobs) {
        const { kind, id, title } = job;
        if (job.unavailable) {
          report.failed.push({ kind, id, title, ...failure(job.unavailable) });
          continue;
        }
        if (!counted) {
          selected++;
          counted = true;
        }
        if (options.dryRun) {
          report.planned.push({ kind, id, title });
          continue;
        }
        const key = retryKey(job);
        try {
          const { main, assets = [], warnings = [] } = await job.perform(dir);
          if (deferred.delete(key)) state.retry = Object.fromEntries(deferred);
          const { existing, ...artifact } = main;
          const previous = state.entries[key];
          state.entries[key] = {
            version: job.version,
            main: artifact,
            assets,
            info: localInfo(job.info),
            warnings,
          };
          try {
            await saveState(dir, state);
            refreshed = false;
          } catch (error) {
            if (previous) state.entries[key] = previous;
            else delete state.entries[key];
            throw error;
          }
          const target = separateText && kind === 'transcript' ? report.transcripts : report.pulled;
          target.push({
            ...job.info,
            kind,
            id,
            title,
            file: join(dir, main.path),
            relativePath: main.path,
            bytes: main.bytes,
            sha256: main.sha256,
            contentSha256: contentHash(main, assets),
            existing,
            assets: assets.map((a) => join(dir, a.path)),
            warnings,
          });
        } catch (error) {
          const problem = failure(error);
          report.failed.push({ kind, id, title, ...problem });
          if (
            ['AUTH_REQUIRED', 'ACCOUNT_MISMATCH', 'RATE_LIMITED', 'UNSAFE_HOST', 'LOCAL_IO'].includes(
              problem.code,
            )
          )
            return report;
          if (options.limit) {
            deferred.delete(key);
            deferred.set(key, job.version);
            state.retry = Object.fromEntries(deferred);
            refreshed = true;
          }
        }
      }
    }
    if (refreshed) await saveState(dir, state);
    return report;
  };
  if (options.dryRun) return run();
  await ensureDir(dir);
  return locked(dir, run);
}

export function pullRecordings(
  client: Reader,
  items: AudioEntry[],
  options: PullOptions,
  mode: 'audio' | 'both' | 'text' = 'audio',
) {
  const jobs = items
    .map((item) => {
      const group: Work[] = [];
      if (mode !== 'text') group.push(audioJob(client, item));
      if (mode !== 'audio' && hasText(item)) group.push(textJob(item));
      return group;
    })
    .filter((group) => group.length);
  return batch(client, jobs, options, mode === 'both');
}

export function pullNotes(client: Reader, items: NoteEntry[], options: PullOptions) {
  return batch(
    client,
    items.map((item) => [noteJob(client, item)]),
    options,
    false,
  );
}

export async function sync(
  client: Reader,
  options: PullOptions,
  filter: ReturnType<typeof makeFilter>,
  includeText: boolean,
) {
  const root = resolve(options.output);
  const run = async () => {
    await layout(root, 'archive');
    // Check both directories before writing the first file. This matters when
    // the destination has existing notes from another account but no recordings.
    for (const name of ['recordings', 'notes']) {
      await layout(join(root, name), 'leaf');
      await loadState(join(root, name), client.account.fingerprint);
    }
    return syncDirs(client, root, options, filter, includeText);
  };
  if (options.dryRun) return run();
  await ensureDir(root);
  return locked(root, run);
}

async function syncDirs(
  client: Reader,
  root: string,
  options: PullOptions,
  filter: ReturnType<typeof makeFilter>,
  includeText: boolean,
) {
  const merged: Report = {
    outputDir: root,
    dryRun: !!options.dryRun,
    matched: 0,
    alreadyPulled: 0,
    planned: [],
    pulled: [],
    transcripts: [],
    failed: [],
  };
  for (const kind of ['recording', 'note'] as const) {
    const output = join(root, kind === 'note' ? 'notes' : 'recordings');
    let result: Report;
    try {
      result =
        kind === 'note'
          ? await pullNotes(client, (await notes(client)).filter(filter.note), { ...options, output })
          : await pullRecordings(
              client,
              (await recordings(client)).filter(filter.recording),
              { ...options, output },
              includeText ? 'both' : 'audio',
            );
    } catch (error) {
      const problem = failure(error);
      if (problem.code === 'AUTH_REQUIRED' && !merged.pulled.length && !merged.transcripts.length)
        throw error;
      merged.failed.push({ kind, id: '', title: '', ...problem });
      if (['ACCOUNT_MISMATCH', 'AUTH_REQUIRED', 'RATE_LIMITED'].includes(problem.code)) break;
      continue;
    }
    merged.matched += result.matched;
    merged.alreadyPulled += result.alreadyPulled;
    for (const item of [...result.pulled, ...result.transcripts])
      item.relativePath = relative(root, item.file);
    merged.planned.push(...result.planned);
    merged.pulled.push(...result.pulled);
    merged.transcripts.push(...result.transcripts);
    merged.failed.push(...result.failed);
    if (result.failed.some((f) => ['ACCOUNT_MISMATCH', 'AUTH_REQUIRED', 'RATE_LIMITED'].includes(f.code)))
      break;
  }
  return merged;
}
