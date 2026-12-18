import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { changes } from '../src/changes.js';
import { Fault, type Row } from '../src/core.js';
import { media, mockClient, plainNote, temp } from './fixtures.js';

function library(recordings: Row[], notes: Row[]) {
  const state = { recordings, notes, version: 1, fail: false, unstable: false, mappings: 0 };
  const client = mockClient({
    recorder: async (route) => {
      assert.equal(route, 'pullmapping');
      state.mappings++;
      return { dataList: { addList: state.recordings } };
    },
    note: async (route) => {
      const active = state.notes.filter((n) => n.deleted === 1);
      switch (route) {
        case 'sync/getSyncState':
          return { updateCount: state.unstable ? state.version++ : state.version };
        case 'statistics/note':
          return { totalNotes: active.length };
        case 'noteBook/getList':
          return [];
        case 'note/getAllNote/v2':
          if (state.fail) throw new Fault('NETWORK', 'offline');
          return { notes: active };
        case 'service/getRecentlyDeleted/v2':
          return { notes: state.notes.filter((n) => n.deleted === 0) };
        default:
          throw new Error('unexpected route');
      }
    },
  });
  return { client, state };
}

test('changes tracks late text, all recording types, notes, moves and removals and permits cursor replay', async (t) => {
  const dir = await temp(t);
  const recording = media('recording', { title: 'private-title' });
  const { client, state } = library(
    [recording, media('call', { category: 3 }), media('recover', {}, { inRecycle: 1 })],
    [plainNote('vanish'), plainNote('edit', { title: 'secret-note' })],
  );
  const first = await changes(client, { dir });
  assert.equal(first.baseline, true);
  assert.deepEqual(first.items, []);
  const { mAudioBean } = JSON.parse(recording.moduleData);
  state.recordings = [
    {
      ...recording,
      moduleData: JSON.stringify({
        mAudioBean: {
          ...mAudioBean,
          mRecognizeItemInfoBean: { mRecognizeItemList: [{ content: 'private-original' }] },
          mTextArrangementItemInfoBean: { mRecognizeItemList: [{ content: 'private-arranged' }] },
          mSummaryRecognizeItem: { content: 'private-summary' },
        },
      }),
    },
    media('call', { category: 3 }, { inRecycle: 1 }),
    media('recover'),
    media('app', { category: 4 }),
  ];
  state.notes = [plainNote('edit', { contentDigest: 'private-content' }), plainNote('new')];
  const second = await changes(client, { dir });
  assert.equal(second.baseline, false);
  assert.deepEqual(
    second.items.map(({ id, change }) => [id, change]),
    [
      ['edit', 'modified'],
      ['new', 'added'],
      ['vanish', 'removed'],
      ['app', 'added'],
      ['call', 'trashed'],
      ['recording', 'modified'],
      ['recover', 'restored'],
    ],
  );
  const late = second.items.find((item) => item.id === 'recording')!;
  assert.deepEqual(late.fields, ['original', 'arranged', 'summary']);
  assert.equal(second.items.find((item) => item.id === 'call')?.type, 'phonecall');
  assert.equal(second.items.find((item) => item.id === 'vanish')?.state, null);
  assert.equal(state.mappings, 2);
  assert.deepEqual((await changes(client, { dir })).items, []);
  assert.deepEqual((await changes(client, { dir, cursor: first.cursor })).items, second.items);
  for (const file of await readdir(dir)) {
    const raw = await readFile(join(dir, file), 'utf8');
    assert.doesNotMatch(raw, /private-|secret-note|原文|storage\/emulated/);
    if (process.platform !== 'win32') assert.equal((await stat(join(dir, file))).mode & 0o077, 0);
  }
});

test('first since query reports visible entries by cloud update time and binds cursor to the account', async (t) => {
  const dir = await temp(t);
  const { client } = library(
    [media('old'), media('recent', {}, { lastUpdate: 1750000000000 })],
    [plainNote('recent-trash', { deleted: 0, updateTime: 1750000000000 })],
  );
  const result = await changes(client, { dir, since: '1740000000000' });
  assert.deepEqual(
    result.items.map(({ id, change, state }) => [id, change, state]),
    [
      ['recent-trash', 'present', 'trash'],
      ['recent', 'present', 'active'],
    ],
  );
  const another = { ...client, account: { userId: '42', fingerprint: '11111111111111111111' } };
  await assert.rejects(changes(another, { dir, cursor: result.cursor }), { code: 'ACCOUNT_MISMATCH' });
  assert.equal((await changes(another, { dir })).baseline, true);
  await assert.rejects(changes(client, { dir, cursor: '../latest' }), { code: 'USAGE' });
  await assert.rejects(changes(client, { dir, cursor: result.cursor, since: 'today' }), { code: 'USAGE' });
});

test('failed or unstable scan leaves the prior cursor usable and advances no baseline', async (t) => {
  const dir = await temp(t);
  const { client, state } = library([], []);
  const baseline = await changes(client, { dir });
  const existing = await readdir(dir);
  state.recordings.push(media('late'));
  state.fail = true;
  await assert.rejects(changes(client, { dir }), { code: 'NETWORK' });
  state.fail = false;
  state.unstable = true;
  await assert.rejects(changes(client, { dir }), { code: 'INCOMPLETE' });
  assert.deepEqual(await readdir(dir), existing);
  state.unstable = false;
  const next = await changes(client, { dir });
  assert.equal(next.items[0]?.id, 'late');
  assert.deepEqual((await changes(client, { dir, cursor: baseline.cursor })).items, next.items);
});

test('old cursors expire explicitly after 64 successful snapshots', async (t) => {
  const dir = await temp(t);
  const { client } = library([], []);
  const first = await changes(client, { dir });
  for (let i = 0; i < 64; i++) await changes(client, { dir });
  await assert.rejects(changes(client, { dir, cursor: first.cursor }), { code: 'NOT_FOUND' });
  assert.equal((await readdir(dir)).length, 65);
});

test('since uses a retained observation and keeps late changes available to default polling', async (t) => {
  const dir = await temp(t);
  const recent = Date.now() - 1000;
  const { client, state } = library([media('late')], [plainNote('recent', { updateTime: recent })]);
  const baseline = await changes(client, { dir });
  state.recordings = [media('late', { mSummaryRecognizeItem: { content: 'late summary' } })];
  const query = await changes(client, { dir, since: String(recent - 1000) });
  assert.equal(query.fromObservedAt, baseline.observedAt);
  assert.deepEqual(
    query.items.map(({ id, change }) => [id, change]),
    [
      ['recent', 'present'],
      ['late', 'modified'],
    ],
  );
  assert.deepEqual(query.items.find((item) => item.id === 'late')?.fields, ['summary']);
  const poll = await changes(client, { dir });
  assert.equal(poll.fromObservedAt, baseline.observedAt);
  assert.deepEqual(
    poll.items.map(({ id, change }) => [id, change]),
    [['late', 'modified']],
  );
  assert.deepEqual((await changes(client, { dir, cursor: query.cursor })).items, []);
});
