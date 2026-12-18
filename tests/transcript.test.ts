import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { transcriptMarkdown } from '../src/markdown.js';
import { pullRecordings, sync } from '../src/pull.js';
import { makeFilter } from '../src/filters.js';
import { inbox, loadState, localFiles, verify } from '../src/state.js';
import { renderTranscript, textFormats } from '../src/transcript.js';
import { recycle } from '../src/trash.js';
import { recordings } from '../src/recordings.js';
import { audio, fakeAudio, media, mockClient, temp } from './fixtures.js';

function richTranscript() {
  const item = audio('a:json');
  item.transcript.segments = [
    { startMs: 1111, endMs: 2555, text: '原文 **甲**\n第二行', speaker: '说话人 A', background: true },
    { text: '缺少时间', background: false },
  ];
  item.transcript.arranged = [{ startMs: 100, endMs: 500, text: '整理内容', background: false }];
  item.transcript.summary = '摘要\n第二行';
  item.info.hasArrangement = true;
  item.info.hasSummary = true;
  return item;
}

test('structured and plain-text formats preserve selected native sections and segment metadata', () => {
  const item = richTranscript();
  assert.equal(renderTranscript(item).content, transcriptMarkdown(item));
  const json = JSON.parse(renderTranscript(item, 'transcript', 'json').content);
  assert.deepEqual(json, {
    id: item.info.id,
    title: item.info.title,
    kind: 'transcript',
    ...item.transcript,
  });
  assert.deepEqual(
    JSON.parse(renderTranscript(item, 'original', 'json').content).segments,
    item.transcript.segments,
  );
  assert.equal('summary' in JSON.parse(renderTranscript(item, 'original', 'json').content), false);
  const lines = renderTranscript(item, 'transcript', 'jsonl')
    .content.trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => line.section),
    ['summary', 'arranged', 'original', 'original'],
  );
  assert.deepEqual(lines[2], {
    id: item.info.id,
    title: item.info.title,
    kind: 'transcript',
    section: 'original',
    ...item.transcript.segments[0],
  });
  const plain = renderTranscript(item, 'original', 'txt').content;
  assert.match(plain, /\[00:00:01\.111\] 说话人 A 原文 \*\*甲\*\*\n第二行/);
  assert.match(plain, /缺少时间/);
  assert.doesNotMatch(plain, /整理内容|摘要/);
});

test('subtitle formats use accurate cues and report omitted sections or invalid timings', () => {
  const item = richTranscript();
  const srt = renderTranscript(item, 'transcript', 'srt');
  assert.equal(srt.content, '1\n00:00:01,111 --> 00:00:02,555\n说话人 A: 原文 **甲**\n第二行\n');
  assert.equal(srt.warnings.length, 3);
  const vtt = renderTranscript(item, 'arranged', 'vtt');
  assert.equal(vtt.content, 'WEBVTT\n\n1\n00:00:00.100 --> 00:00:00.500\n整理内容\n');
  assert.deepEqual(vtt.warnings, []);
  assert.throws(() => renderTranscript(item, 'summary', 'srt'), { code: 'UNSUPPORTED' });
  item.transcript.segments[0]!.endMs = 100;
  assert.throws(() => renderTranscript(item, 'original', 'vtt'), { code: 'UNSUPPORTED' });
});

test('all text formats retain independent snapshots, legacy Markdown identity and missing-file recovery', async (t) => {
  const output = await temp(t);
  const item = audio('legacy:id');
  const client = mockClient({ file: async () => new Response(fakeAudio) });
  const first = await pullRecordings(client, [item], { output }, 'both');
  assert.equal(first.transcripts[0]?.format, 'markdown');
  const old = (await loadState(output)).entries['transcript:legacy:id'];
  assert.ok(old);
  for (const format of textFormats) {
    const report = await pullRecordings(mockClient(), [item], { output, format }, 'both');
    assert.equal(report.pulled.length, 0);
    if (format === 'markdown') assert.equal(report.alreadyPulled, 1);
    else {
      assert.equal(report.transcripts[0]?.format, format);
      assert.ok(report.transcripts[0]?.file.endsWith('.' + format));
    }
  }
  const state = await loadState(output);
  assert.deepEqual(state.entries['transcript:legacy:id'], old);
  assert.deepEqual(Object.keys(state.entries), [
    'recording:legacy:id',
    'transcript:legacy:id',
    ...textFormats.slice(1).map((format) => `transcript.${format}:legacy:id`),
  ]);
  const files = await localFiles(output);
  assert.deepEqual(
    files.filter((row) => row.kind === 'transcript').map((row) => row.format),
    textFormats,
  );
  assert.equal((await inbox(output)).items.length, textFormats.length);
  const jsonFile = files.find((row) => row.format === 'json')!.file;
  await rename(jsonFile, join(output, 'moved.json'));
  const restored = await pullRecordings(
    mockClient(),
    [item],
    { output, format: 'json', restoreMissing: true },
    'both',
  );
  assert.equal(restored.transcripts[0]?.file, jsonFile);
  assert.equal((await verify(output)).valid, textFormats.length + 1);
});

test('unavailable subtitle jobs do not block audio or subsequent valid text under a limit', async (t) => {
  const output = await temp(t);
  const invalid = audio('invalid');
  invalid.transcript.segments[0]!.endMs = undefined;
  const report = await pullRecordings(
    mockClient(),
    [invalid, audio('valid')],
    { output, format: 'srt', limit: 1 },
    'text',
  );
  assert.equal(report.failed[0]?.code, 'UNSUPPORTED');
  assert.equal(report.pulled[0]?.id, 'valid');
  const combined = await pullRecordings(
    mockClient({ file: async () => new Response(fakeAudio) }),
    [invalid],
    { output, format: 'vtt' },
    'both',
  );
  assert.equal(combined.pulled[0]?.kind, 'recording');
  assert.equal(combined.failed[0]?.format, 'vtt');
});

test('sync applies the requested text format and archive paths', async (t) => {
  const output = await temp(t);
  const client = mockClient({ recorder: async () => ({ dataList: { addList: [media('sync')] } }) });
  const report = await sync(client, { output, format: 'json' }, makeFilter({}), new Set(['text']));
  const file = report.transcripts[0]!;
  assert.equal(file.format, 'json');
  assert.match(file.relativePath, /^recordings\/.*\.json$/);
  assert.equal(JSON.parse(await readFile(file.file, 'utf8')).id, 'sync');
});

test('alternate-format files never replace verified Markdown as cloud deletion evidence', async (t) => {
  const output = await temp(t);
  const client = {
    ...mockClient({
      file: async () => new Response(fakeAudio),
      recorder: async () => ({ dataList: { addList: [media('keep', {}, { cloudVersion: '1' })] } }),
    }),
    moveRecordings: async () => assert.fail('preview must not write'),
    moveNotes: async () => assert.fail('preview must not write'),
  };
  const items = await recordings(client);
  await pullRecordings(client, items, { output, format: 'json' }, 'both');
  const preview = (require: 'full' | 'original') =>
    recycle(client, 'recording', false, ['keep'], { dir: output, require });
  await assert.rejects(preview('full'), { code: 'CONFLICT' });
  await assert.rejects(preview('original'), { code: 'CONFLICT' });
  const markdown = await pullRecordings(client, items, { output }, 'text');
  assert.ok((await preview('full')).dryRun);
  assert.ok((await preview('original')).dryRun);
  await writeFile(markdown.pulled[0]!.file, 'tampered');
  await assert.rejects(preview('full'), { code: 'CONFLICT' });
  await assert.rejects(preview('original'), { code: 'CONFLICT' });
});
