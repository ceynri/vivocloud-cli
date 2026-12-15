import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { rename, writeFile } from 'node:fs/promises';
import { notes } from '../src/notes.js';
import { pullNotes, pullRecordings } from '../src/pull.js';
import { contentHash, inbox, localFiles } from '../src/state.js';
import { audio, fakeAudio, mockClient, notebook, plainNote, temp } from './fixtures.js';

test('inbox prefers valid text and preserves same-ID notes, scoped recording types and warnings', async (t) => {
  const root = await temp(t);
  const output = join(root, 'recordings');
  const client = mockClient({ file: async () => new Response(fakeAudio) });
  const batch = await pullRecordings(
    client,
    [audio('same'), audio('phone', { category: 3 })],
    { output },
    'both',
  );
  const text = batch.transcripts[0]!;
  const source = notebook([plainNote('same')], '<p>保存</p><img src="https://example.invalid/p.png">');
  const note = (await pullNotes(source, await notes(source), { output: join(root, 'notes') })).pulled[0]!;
  const replay = await inbox(root);
  assert.deepEqual(
    replay.items.map((v) => v.kind),
    ['transcript', 'note'],
  );
  assert.equal(replay.items[0]?.contentSha256, text.contentSha256);
  assert.equal(replay.items[1]?.warnings.length, 1);
  assert.deepEqual(replay.items[1]?.warnings, note.warnings);
  assert.equal((await inbox(root, 'phonecall')).items[0]?.id, 'phone');
  assert.equal((await inbox(root, 'all')).items.length, 3);
  await assert.rejects(inbox(root, 'invalid'), { code: 'USAGE' });

  await writeFile(batch.transcripts[1]!.file, 'bad');
  assert.deepEqual((await inbox(root)).issues, []);
  await writeFile(text.file, 'tampered');
  const fallback = await inbox(root);
  assert.deepEqual(fallback.issues, [{ key: 'transcript:same', file: text.file, reason: 'changed' }]);
  assert.equal(fallback.items[0]?.kind, 'recording');
  await rename(batch.pulled[0]!.file, join(root, 'moved'));
  assert.deepEqual(
    (await inbox(root)).items.map((v) => v.kind),
    ['note'],
  );
});
test('a missing or corrupt attachment keeps its note out of the inbox, even with a present main file', async (t) => {
  const output = await temp(t);
  const source = notebook(
    [
      plainNote('n', {
        resources: [
          {
            guid: 'photo',
            name: 'photo.jpg',
            mime: 'image/jpeg',
            resourceKey: 'asset',
            resourceSize: 4,
            userId: '42',
            noteGuid: 'n',
          },
        ],
      }),
    ],
    '<p>见图</p>',
    { file: async () => new Response('jpeg') },
  );
  const run = async (restoreMissing = false) =>
    pullNotes(source, await notes(source), { output, restoreMissing });
  const entry = (await run()).pulled[0]!;
  const asset = entry.assets[0]!;
  assert.equal((await inbox(output)).items[0]?.contentSha256, entry.contentSha256);
  assert.notEqual(entry.contentSha256, entry.sha256);
  await writeFile(asset, 'xxxx');
  assert.equal((await inbox(output)).issues[0]?.reason, 'changed');
  await rename(asset, join(output, 'away'));
  assert.equal((await localFiles(output))[0]?.present, true);
  assert.deepEqual(await inbox(output), {
    items: [],
    issues: [{ key: 'note:n', file: asset, reason: 'missing' }],
  });
  await run(true);
  assert.equal((await inbox(output)).items.length, 1);
});
test('attachment digests participate in deduplication, local path changes do not', () => {
  const main = { path: 'note.md', bytes: 5, sha256: 'a'.repeat(64) };
  const asset = { path: 'assets/a.png', bytes: 8, sha256: 'b'.repeat(64) };
  const key = contentHash(main, [asset]);
  assert.equal(key, contentHash(main, [{ ...asset, path: 'assets/b.png' }]));
  assert.notEqual(key, contentHash(main, [{ ...asset, sha256: 'c'.repeat(64) }]));
});
