import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { Fault } from '../src/core.js';
import { writeText } from '../src/files.js';
import { makeFilter } from '../src/filters.js';
import { pullRecordings, pullNotes, sync } from '../src/pull.js';
import { notes } from '../src/notes.js';
import { localDirs, localFiles } from '../src/state.js';
import { audio, fakeAudio, media, mockClient, notebook, plainNote, temp } from './fixtures.js';

const filter = makeFilter({}, 'recorder');
const fixture = () =>
  notebook([plainNote('n')], '<p>笔记</p>', {
    file: async () => new Response(fakeAudio),
    recorder: async () => ({ dataList: { addList: [media('a')] } }),
  });

test('bounded pulls make progress past failed downloads and eventually retry each version', async (t) => {
  const output = await temp(t);
  const requests: string[] = [];
  const client = mockClient({
    file: async (ref) => {
      requests.push(ref.metaId);
      return new Response(ref.metaId === 'resource-ok' ? fakeAudio : Buffer.from('bad'));
    },
  });
  const items = [audio('bad1'), audio('bad2'), audio('ok')];
  const run = (dryRun = false) => pullRecordings(client, items, { output, limit: 1, dryRun });
  assert.equal((await run()).failed[0]?.id, 'bad1');
  assert.equal((await run(true)).planned[0]?.id, 'bad2');
  assert.equal((await run()).failed[0]?.id, 'bad2');
  assert.equal((await run()).pulled[0]?.id, 'ok');
  assert.equal((await run()).failed[0]?.id, 'bad1');
  assert.equal((await run()).failed[0]?.id, 'bad2');
  assert.equal(requests.length, 5);
  const retry = await pullRecordings(fixture(), items, { output, limit: 2 });
  assert.equal(retry.pulled.length, 2);
  assert.equal((await run()).alreadyPulled, 3);
});
test('a repaired cloud version does not inherit the retry rank of the broken one', async (t) => {
  const output = await temp(t);
  const items = [audio('a'), audio('b')];
  const client = mockClient({ file: async () => new Response(Buffer.from('bad')) });
  await pullRecordings(client, items, { output, limit: 1 });
  const repaired = audio('a', {}, { metaList: [{ metaId: 'fixed' }] });
  const report = await pullRecordings(fixture(), [repaired, items[1]!], { output, limit: 1 });
  assert.equal(report.pulled[0]?.id, 'a');
});
test('a broken note does not prevent the next limited export', async (t) => {
  const output = await temp(t);
  const source = notebook([plainNote('a'), plainNote('b')]);
  const items = await notes(source);
  const client = {
    ...source,
    note: async (...args: Parameters<typeof source.note>) => {
      if (args[1].guid === 'a') throw new Fault('INCOMPLETE', 'fixture');
      return source.note(...args);
    },
  };
  assert.equal((await pullNotes(client, items, { output, limit: 1 })).failed.length, 1);
  assert.equal((await pullNotes(client, items, { output, limit: 1 })).pulled[0]?.id, 'b');
});
test('do not write an archive over a single directory or the converse', async (t) => {
  const output = await temp(t);
  const client = fixture();
  await pullRecordings(client, [audio('a')], { output });
  for (const dryRun of [true, false]) {
    await assert.rejects(sync(client, { output, dryRun }, filter, true), { code: 'CONFLICT' });
  }
  assert.ok(!(await readdir(output)).includes('recordings'));
  const root = await temp(t);
  await sync(client, { output: root }, filter, true);
  await assert.rejects(pullNotes(client, await notes(client), { output: root }), { code: 'CONFLICT' });
  assert.equal((await localDirs(root)).length, 2);
});
test('existing mixed layouts cannot silently hide subdirectory state', async (t) => {
  const output = await temp(t);
  const root = await temp(t);
  const client = fixture();
  await pullRecordings(client, [audio('a')], { output });
  await pullNotes(client, await notes(client), { output: root });
  await rename(root, join(output, 'notes'));
  await assert.rejects(localDirs(output), { code: 'CONFLICT' });
});
test('offline scans refuse to merge different accounts', async (t) => {
  const output = await temp(t);
  await sync(fixture(), { output }, filter, true);
  const path = join(output, 'notes', '.vivocloud-state.json');
  const state = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...state, account: 'b'.repeat(20) }));
  await assert.rejects(localDirs(output), { code: 'ACCOUNT_MISMATCH' });
  assert.equal((await localFiles(join(output, 'notes'))).length, 1);
});
test('text-only success remains visible when the following note request loses its session', async (t) => {
  const output = await temp(t);
  const client = mockClient({
    recorder: async () => ({ dataList: { addList: [media('a', {}, { metaList: [] })] } }),
    note: async () => {
      throw new Fault('AUTH_REQUIRED', 'fixture');
    },
  });
  const report = await sync(client, { output }, filter, true);
  assert.equal(report.transcripts.length, 1);
  assert.equal(report.failed.at(-1)?.code, 'AUTH_REQUIRED');
  assert.match(await readFile(report.transcripts[0]!.file, 'utf8'), /原文/);
});
test('the 101st version of a note can be published and reused', async (t) => {
  const dir = await temp(t);
  const names = new Set<string>();
  for (let i = 0; i <= 100; i++) names.add((await writeText(dir, 'one', 'note', String(i))).path);
  assert.equal(names.size, 101);
  assert.equal((await writeText(dir, 'one', 'note', '100')).existing, true);
  assert.equal(await readFile(join(dir, 'note.md'), 'utf8'), '0');
});
test('after a successful empty sync Agent discovery returns an empty list', async (t) => {
  const output = await temp(t);
  const client = notebook([], '', { recorder: async () => ({ dataList: { addList: [] } }) });
  await sync(client, { output }, filter, true);
  const dirs = await localDirs(output);
  assert.deepEqual((await Promise.all(dirs.map(localFiles))).flat(), []);
});
