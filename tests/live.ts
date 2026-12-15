import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { SessionStore } from '../src/session.js';
import { recordings } from '../src/recordings.js';
import { notes } from '../src/notes.js';
import { pullNotes, pullRecordings } from '../src/pull.js';
import { verify } from '../src/state.js';
import { temp } from './fixtures.js';

// This file is deliberately outside the offline *.test.ts pattern. No titles,
// object identifiers, content, session data or full responses go into TAP output.
test('real account: independent HTTP read and local incremental export', async (t) => {
  const dir = await temp(t);
  const store = new SessionStore();
  await store.use(async (client) => {
    const all = await recordings(client);
    const allNotes = await notes(client);
    t.diagnostic(`Recordings ${all.length}, notes ${allNotes.length}`);
    const sample = all
      .filter((r) => r.info.type === 'recorder' && r.ref && r.info.size && r.info.size <= 10 * 1024 * 1024)
      .sort((a, b) => a.info.size! - b.info.size!)[0];
    if (sample) {
      const output = join(dir, 'audio');
      const first = await pullRecordings(client, [sample], { output }, 'both');
      assert.equal(first.failed.length, 0, first.failed[0]?.code);
      assert.equal(first.pulled.length, 1);
      assert.equal(first.pulled[0]?.bytes, sample.info.size);
      assert.equal((await verify(output)).issues.length, 0);
      const repeated = await pullRecordings(client, [sample], { output }, 'both');
      assert.equal(repeated.alreadyPulled, 1);
      assert.equal(repeated.pulled.length + repeated.transcripts.length, 0);
      t.diagnostic('Audio sample passed');
    } else t.diagnostic('No eligible ordinary recording under 10 MiB');
    const item = allNotes.find((n) => n.info.supported && !n.hasResources);
    if (item) {
      const output = join(dir, 'notes');
      const result = await pullNotes(client, [item], { output });
      assert.equal(result.failed.length, 0, result.failed[0]?.code);
      assert.equal(result.pulled.length, 1);
      assert.equal((await verify(output)).issues.length, 0);
      assert.equal((await pullNotes(client, [item], { output })).alreadyPulled, 1);
      t.diagnostic('Note sample passed');
    } else t.diagnostic('No eligible text note');
  });
});
