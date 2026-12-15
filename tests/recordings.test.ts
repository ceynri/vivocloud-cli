import test from 'node:test';
import assert from 'node:assert/strict';
import { hasText, parseRecording, recordings } from '../src/recordings.js';
import { dateBound, makeFilter, select } from '../src/filters.js';
import { transcriptMarkdown } from '../src/markdown.js';
import { audio, media, mockClient } from './fixtures.js';

test('full zero-version snapshot joins add and update, excluding trash and tombstones', async () => {
  const client = mockClient({
    recorder: async (route, payload) => {
      assert.equal(route, 'pullmapping');
      assert.equal(payload.cloudMaxVersion, 0);
      return {
        dataList: {
          addList: [media('first'), media('trash', {}, { inRecycle: 1 })],
          updateList: [media('last', { mCreateTime: 1800000000000 }), media('removed', {}, { status: 3 })],
          deleteList: [{ guid: 'removed' }],
        },
      };
    },
  });
  const all = await recordings(client);
  assert.deepEqual(
    all.map((i) => i.info.id),
    ['last', 'first'],
  );
  assert.equal(all[1]?.info.recordedAt, 1700000000000);
  assert.equal(all[1]?.info.duration, 12.345);
  assert.deepEqual(
    select(all, ['first', 'last', 'first']).map((i) => i.info.id),
    ['first', 'last'],
  );
  assert.throws(() => select(all, ['missing']), { code: 'NOT_FOUND' });
});
test('a renamed recording spanning midnight uses the verified original start time', () => {
  const start = Date.parse('2026-01-02T23:59:55+08:00');
  const metadata = {
    title: '重命名的录音',
    mOriginTitle: '20260102_235955',
    mDuration: 12000,
    mDateModified: start + 13000,
  };
  const row = audio('renamed', metadata);
  assert.equal(row.info.timeSource, 'originTitle');
  assert.equal(row.info.recordedAt, start);
  assert.equal(makeFilter({ until: '2026-01-02T23:59:59+08:00' }).recording(row), true);
  for (const name of ['20260110_100000', '20260231_102030', '20260102_235955 xx']) {
    assert.equal(audio('renamed', { ...metadata, mOriginTitle: name }).info.timeSource, 'modified');
  }
  assert.equal(audio('renamed', { ...metadata, mCreateTime: start - 1250 }).info.timeSource, 'created');
});
test('mapping-only rows are read in bounded batches and incomplete detail fails', async () => {
  const batches: number[] = [];
  const client = mockClient({
    recorder: async (route, payload) => {
      if (route === 'pullmapping')
        return { dataList: { addList: Array.from({ length: 62 }, (_, i) => ({ guid: String(i) })) } };
      const ids = payload.ids as string[];
      batches.push(ids.length);
      assert.equal(payload.cloudMaxVersion, '0');
      return { dataList: { updateList: ids.map((i) => media(i)) } };
    },
  });
  assert.equal((await recordings(client)).length, 62);
  assert.deepEqual(batches, [30, 30, 2]);
  for (const data of [
    { dataList: { addList: [{ guid: '1' }] } },
    { dataList: { addList: [media('2'), media('2')] } },
    { afterCount: 2, dataList: { addList: [] } },
  ]) {
    await assert.rejects(
      recordings(
        mockClient({
          recorder: async (route) => (route === 'pullmapping' ? data : { dataList: { addList: [] } }),
        }),
      ),
      { code: 'INCOMPLETE' },
    );
  }
});
test('recording types distinguish ordinary, call, app and unknown, with conservative path handling', () => {
  const regular = makeFilter({}, 'recorder');
  assert.equal(regular.recording(audio('1')), true);
  for (const [folder, type] of [
    ['Call', 'phonecall'],
    ['SmartAnswer', 'phonecall'],
    ['App', 'app'],
  ]) {
    const item = audio('2', {
      mMediaFileOriginalPath: '/storage/emulated/0/Recordings/Record/' + folder + '/item.amr',
    });
    assert.equal(item.info.type, type);
    assert.equal(regular.recording(item), false);
  }
  assert.equal(audio('3', {}, { summaryData: '{"category":4}' }).info.type, 'app');
  assert.equal(audio('4', { category: 9 }).info.type, 'unknown');
  assert.equal(makeFilter({ type: 'app,recorder' }).recording(audio('4', { category: 9 })), false);
  assert.throws(() => makeFilter({ type: 'app,token' }), { code: 'USAGE' });
});
test('titles do not change audio identity, new cloud files do', () => {
  const entry = audio('1');
  assert.equal(entry.version, audio('1', { title: 'another name' }).version);
  assert.notEqual(entry.version, audio('1', {}, { metaList: [{ metaId: 'new-file' }] }).version);
  assert.equal(audio('1', {}, { metaList: [] }).info.available, false);
});
test('native transcripts, summary and arrangement are independent of audio playback', () => {
  const item = parseRecording(
    media(
      'r',
      {},
      {
        moduleData: JSON.stringify({
          title: '样本',
          mSummaryRecognizeItem: { content: '摘要内容' },
          mTextArrangementItemInfoBean: { mRecognizeItemList: [{ content: '整理内容', startTime: 0 }] },
          mRecognizeItemInfoBean: {
            mRecognizeItemList: [
              { bg: 61100, ed: 62900, content: '说话', speakerName: 'A', mIsBackground: 1 },
            ],
          },
        }),
      },
    ),
  );
  assert.equal(hasText(item), true);
  assert.equal(makeFilter({ query: '整理内容' }).recording(item), false);
  assert.equal(makeFilter({ query: '整理内容', text: true }).recording(item), true);
  assert.equal(item.transcript.segments[0]?.endMs, 62900);
  const rendered = transcriptMarkdown(item);
  assert.match(rendered, /摘要内容/);
  assert.match(rendered, /整理内容/);
  assert.match(rendered, /\[00:01:01\] A 说话/);
});
test('filters use local inclusive date bounds and reject invalid input', () => {
  const now = new Date(2026, 3, 3, 15, 0).getTime();
  assert.equal(dateBound('2h', false, now), now - 7200000);
  assert.equal(dateBound('2026-04-02', true, now), new Date(2026, 3, 2, 23, 59, 59, 999).getTime());
  assert.equal(dateBound('yesterday', false, now), new Date(2026, 3, 2).getTime());
  assert.throws(() => dateBound('2026-02-30', false, now), { code: 'USAGE' });
  assert.throws(() => makeFilter({ since: '1d', until: '10d' }), { code: 'USAGE' });
  assert.throws(() => makeFilter({ limit: '0' }), { code: 'USAGE' });
});
