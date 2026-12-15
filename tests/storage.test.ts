import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, readFile, readdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { download, safeStem, writeText } from '../src/files.js';
import { makeFilter } from '../src/filters.js';
import { locked } from '../src/local.js';
import { pullNotes, pullRecordings, sync } from '../src/pull.js';
import { notes } from '../src/notes.js';
import { loadState, localDirs, localFiles, verify } from '../src/state.js';
import { audio, fakeAudio, media, mockClient, notebook, plainNote, temp } from './fixtures.js';

test('dry runs write nothing, limits apply to pending groups and repeat runs skip moved files', async (t) => {
  const root = await temp(t),
    output = join(root, 'one');
  let reads = 0;
  const client = mockClient({
    file: async () => {
      reads++;
      return new Response(fakeAudio);
    },
  });
  const items = [audio('x'), audio('y')];
  const preview = await pullRecordings(client, items, { output, dryRun: true, limit: 1 }, 'both');
  assert.equal(preview.planned.length, 2);
  assert.equal(preview.pulled.length, 0);
  assert.deepEqual(await readdir(root), []);
  assert.equal(reads, 0);
  const one = await pullRecordings(client, items, { output, limit: 1 }, 'both');
  assert.equal(one.pulled[0]?.id, 'x');
  assert.equal(one.transcripts.length, 1);
  await rename(one.pulled[0]!.file, join(root, 'moved'));
  const two = await pullRecordings(client, items, { output, limit: 1 }, 'both');
  assert.equal(two.pulled[0]?.id, 'y');
  assert.equal(two.alreadyPulled, 1);
  const again = await pullRecordings(client, items, { output }, 'both');
  assert.equal(again.alreadyPulled, 2);
  assert.equal(reads, 2);
  assert.equal((await localFiles(output)).filter((i) => i.present).length, 3);
  const verified = await verify(output);
  assert.equal(verified.issues[0]?.reason, 'missing');
  const restored = await pullRecordings(client, items, { output, restoreMissing: true }, 'both');
  assert.equal(restored.pulled.length, 1);
  assert.equal(restored.transcripts.length, 0);
  assert.equal(reads, 3);
  assert.equal((await verify(output)).valid, 4);
});
test('offline file metadata can improve without re-ingesting audio', async (t) => {
  const output = await temp(t);
  const client = mockClient({ file: async () => new Response(fakeAudio) });
  const list = [audio('a')];
  await pullRecordings(client, list, { output }, 'both');
  const first = await localFiles(output);
  assert.equal(first.length, 2);
  for (const f of first) {
    assert.ok('timeSource' in f);
    assert.equal(f.timeSource, 'modified');
    assert.equal(f.type, 'recorder');
    assert.equal(f.recordedAt, 1700000000000);
  }
  const changed = [audio('a', { mCreateTime: 1699999999000 })];
  const report = await pullRecordings(mockClient(), changed, { output }, 'both');
  assert.equal(report.alreadyPulled, 1);
  assert.equal(report.failed.length + report.pulled.length + report.transcripts.length, 0);
  const next = await localFiles(output);
  assert.ok(
    next.every((f) => 'timeSource' in f && f.timeSource === 'created' && f.recordedAt === 1699999999000),
  );
});
test('a new transcript never resends an unchanged audio file', async (t) => {
  const output = await temp(t);
  const row = audio('a');
  const client = mockClient({ file: async () => new Response(fakeAudio) });
  const first = await pullRecordings(client, [row], { output }, 'both');
  row.transcript.segments[0]!.text = '补充内容';
  const second = await pullRecordings(mockClient(), [row], { output }, 'both');
  assert.equal(second.failed.length, 0);
  assert.equal(second.pulled.length, 0);
  assert.equal(second.transcripts.length, 1);
  assert.notEqual(first.transcripts[0]!.file, second.transcripts[0]!.file);
  assert.match(await readFile(second.transcripts[0]!.file, 'utf8'), /补充内容/);
});
test('an encrypted note does not block subsequent items under a limit of one', async (t) => {
  const output = await temp(t);
  const client = notebook([plainNote('first', { encryptType: 1 }), plainNote('second')]);
  const result = await pullNotes(client, await notes(client), { output, limit: 1 });
  assert.equal(result.pulled[0]?.id, 'second');
  assert.equal(result.failed[0]?.code, 'UNSUPPORTED');
});
test('sync checks account bindings before starting either download', async (t) => {
  const output = await temp(t);
  const original = notebook([plainNote('n')]);
  await pullNotes(original, await notes(original), { output: join(output, 'notes') });
  const different = mockClient({ account: { userId: '43', fingerprint: 'a'.repeat(20) } });
  await assert.rejects(sync(different, { output }, makeFilter({}), true), { code: 'ACCOUNT_MISMATCH' });
  assert.deepEqual(await readdir(output), ['notes']);
});
test('file size, signature and digest are checked before a file becomes visible', async (t) => {
  const dir = await temp(t);
  const opts = { dir, stem: 'sample', key: 'id', ext: 'm4a', audio: true };
  const valid = mockClient({ file: async () => new Response(fakeAudio) });
  for (const ref of [
    { metaId: 'file', bytes: fakeAudio.length + 1 },
    { metaId: 'file', bytes: 3 },
    { metaId: 'file', md5: '0'.repeat(32) },
    { metaId: 'file' },
  ]) {
    await assert.rejects(download(valid, ref, opts), { code: 'INTEGRITY' });
  }
  const invalid = mockClient({ file: async () => new Response('<html>bad</html>') });
  await assert.rejects(download(invalid, { metaId: 'bad', bytes: 16 }, opts), { code: 'INTEGRITY' });
  const mismatch = mockClient({
    file: async () => new Response(fakeAudio, { headers: { 'content-length': '7' } }),
  });
  await assert.rejects(download(mismatch, { metaId: 'bad', bytes: fakeAudio.length }, opts), {
    code: 'INTEGRITY',
  });
  assert.deepEqual(await readdir(dir), []);
});
test('failed downloads do not get checkpointed; valid items continue and can be verified', async (t) => {
  const output = await temp(t);
  const client = mockClient({
    file: async (ref) => new Response(ref.metaId === 'resource-x' ? Buffer.from('x') : fakeAudio),
  });
  const list = [audio('x'), audio('y')];
  const result = await pullRecordings(client, list, { output });
  assert.equal(result.failed[0]?.code, 'INTEGRITY');
  assert.equal(result.pulled[0]?.id, 'y');
  const retry = await pullRecordings(mockClient({ file: async () => new Response(fakeAudio) }), list, {
    output,
  });
  assert.equal(retry.alreadyPulled, 1);
  assert.equal(retry.pulled[0]?.id, 'x');
  await writeFile(retry.pulled[0]!.file, Buffer.alloc(fakeAudio.length));
  assert.equal((await verify(output)).issues[0]?.reason, 'changed');
  const force = await pullRecordings(mockClient({ file: async () => new Response(fakeAudio) }), list, {
    output,
    force: true,
  });
  assert.equal(force.pulled[0]?.existing, false);
  assert.equal(force.pulled[1]?.existing, true);
  assert.deepEqual(await readFile(retry.pulled[0]!.file), Buffer.alloc(fakeAudio.length));
  assert.equal((await verify(output)).valid, 2);
});
test('unsafe names are contained and local conflicts never clobber an existing file', async (t) => {
  const dir = await temp(t);
  const title = '../../bad\\name\nשלום?*';
  const main = await writeText(dir, 'a', title, 'v1');
  assert.doesNotMatch(main.path, /[/\\\n?]/);
  assert.ok(Buffer.byteLength(safeStem('📖'.repeat(160))) <= 150);
  assert.equal(safeStem('CON'), '_CON');
  const collision = await writeText(dir, 'b', title, 'v2');
  const rerun = await writeText(dir, 'b', title, 'v2');
  assert.notEqual(main.path, collision.path);
  assert.equal(collision.path, rerun.path);
  assert.equal(rerun.existing, true);
  assert.equal(await readFile(join(dir, main.path), 'utf8'), 'v1');
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(dir, main.path))).mode & 0o777, 0o600);
    await symlink(main.path, join(dir, 'outside.md'));
    const safe = await writeText(dir, 'c', 'outside', 'v1');
    assert.notEqual(safe.path, 'outside.md');
  }
});
test('damaged states, traversal and account switching never silently reset a manifest', async (t) => {
  const dir = await temp(t);
  const client = mockClient({ file: async () => new Response(fakeAudio) });
  await pullRecordings(client, [audio('d')], { output: dir });
  await assert.rejects(loadState(dir, 'a'.repeat(20)), { code: 'ACCOUNT_MISMATCH' });
  const state = await loadState(dir);
  const path = join(dir, '.vivocloud-state.json');
  for (const name of ['..', '../escape.md', '/abs', 'a/b', 'assets/../../bad.md', 'E:\\outside']) {
    state.entries['recording:d']!.main.path = name;
    await writeFile(path, JSON.stringify(state));
    await assert.rejects(loadState(dir), { code: 'CONFLICT' });
  }
  await writeFile(path, 'not-json');
  await assert.rejects(pullRecordings(client, [audio('d')], { output: dir }), { code: 'CONFLICT' });
  assert.equal(await readFile(path, 'utf8'), 'not-json');
});
test('concurrent writers fail fast and stale local locks are reclaimed', async (t) => {
  const dir = await temp(t);
  await locked(dir, async () => {
    await assert.rejects(
      locked(dir, async () => {}),
      { code: 'BUSY' },
    );
  });
  const lock = join(dir, '.vivocloud.lock');
  await writeFile(lock, JSON.stringify({ host: hostname(), pid: 2147483646 }));
  assert.equal(await locked(dir, async () => 7), 7);
  await writeFile(lock, JSON.stringify({ host: 'different.machine.example', pid: 123 }));
  await assert.rejects(
    locked(dir, async () => {}),
    { code: 'BUSY' },
  );
});
test('a missing recording file is reported and does not prevent independent note exports', async (t) => {
  const output = await temp(t);
  const client = notebook([plainNote('n')], '<p>some text</p>', {
    recorder: async () => ({ dataList: { addList: [media('a', {}, { metaList: [] })] } }),
  });
  const report = await sync(client, { output }, makeFilter({}, 'recorder'), true);
  assert.equal(report.failed[0]?.kind, 'recording');
  assert.equal(report.pulled[0]?.kind, 'note');
  assert.equal(report.transcripts[0]?.kind, 'transcript');
  assert.equal((await localDirs(output)).length, 2);
  assert.equal((await localDirs(join(output, 'notes'))).length, 1);
});
test('symlink roots and attachment folders cannot redirect local writes', async (t) => {
  if (process.platform === 'win32') return;
  const root = await temp(t),
    dir = join(root, 'out'),
    link = join(root, 'link');
  await mkdir(dir);
  await chmod(dir, 0o700);
  await symlink(dir, link);
  await assert.rejects(pullRecordings(mockClient(), [audio('n')], { output: link }), { code: 'LOCAL_IO' });
  await symlink(root, join(dir, 'assets'));
  await assert.rejects(pullRecordings(mockClient(), [audio('n')], { output: dir }), { code: 'LOCAL_IO' });
});
