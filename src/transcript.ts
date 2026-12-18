import { Fault } from './core.js';
import { transcriptMarkdown, type TextKind } from './markdown.js';
import type { AudioEntry, Segment } from './recordings.js';

export const textFormats = ['markdown', 'json', 'jsonl', 'txt', 'srt', 'vtt'] as const;
export type TextFormat = (typeof textFormats)[number];

type Section = Exclude<TextKind, 'transcript'>;

function selected(entry: AudioEntry, kind: TextKind) {
  const { segments, arranged, summary } = entry.transcript;
  return {
    ...(kind === 'transcript' || kind === 'original' ? { segments } : {}),
    ...(kind === 'transcript' || kind === 'arranged' ? { arranged } : {}),
    ...(kind === 'transcript' || kind === 'summary' ? { summary } : {}),
  };
}

function timestamp(ms: number, decimal = '.') {
  const whole = Math.round(ms);
  const seconds = Math.floor(whole / 1000);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
  return clock + decimal + String(whole % 1000).padStart(3, '0');
}

function plainSegment(segment: Segment) {
  return [
    segment.startMs == null ? '' : '[' + timestamp(segment.startMs) + ']',
    segment.speaker,
    segment.text,
  ]
    .filter(Boolean)
    .join(' ');
}

function subtitles(entry: AudioEntry, kind: TextKind, format: 'srt' | 'vtt') {
  const { segments, arranged, summary } = entry.transcript;
  if (kind === 'summary') throw new Fault('UNSUPPORTED', '摘要没有时间轴，无法导出为字幕。');
  const useArranged = kind === 'arranged' || (kind === 'transcript' && !segments.length);
  const source = useArranged ? arranged : segments;
  const warnings = [];
  if (kind === 'transcript') {
    if (summary.trim()) warnings.push('字幕未包含无时间轴的摘要。');
    if (!useArranged && arranged.length) warnings.push('字幕仅包含原文，整理稿可单独导出。');
  }
  const cues = [];
  for (const segment of source) {
    const { startMs, endMs } = segment;
    if (
      startMs == null ||
      endMs == null ||
      !Number.isSafeInteger(Math.round(startMs)) ||
      !Number.isSafeInteger(Math.round(endMs)) ||
      startMs < 0 ||
      Math.round(endMs) <= Math.round(startMs)
    )
      continue;
    let body = [segment.speaker, segment.text]
      .filter(Boolean)
      .join(': ')
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .split('\n')
      .filter((line) => line.trim())
      .join('\n');
    if (!body.trim()) continue;
    if (format === 'vtt') body = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const decimal = format === 'srt' ? ',' : '.';
    cues.push({
      startMs,
      endMs,
      body,
      interval: timestamp(startMs, decimal) + ' --> ' + timestamp(endMs, decimal),
    });
  }
  if (!cues.length) throw new Fault('UNSUPPORTED', '没有可导出的完整字幕时间区间。');
  if (cues.length !== source.length)
    warnings.push('已省略 ' + (source.length - cues.length) + ' 个无有效时间区间或正文的片段。');
  cues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const body = cues.map((cue, index) => `${index + 1}\n${cue.interval}\n${cue.body}`).join('\n\n');
  return { content: (format === 'vtt' ? 'WEBVTT\n\n' : '') + body + '\n', warnings };
}

export function renderTranscript(
  entry: AudioEntry,
  kind: TextKind = 'transcript',
  format: TextFormat = 'markdown',
) {
  if (format === 'srt' || format === 'vtt') return subtitles(entry, kind, format);
  const { id, title } = entry.info;
  const fields = selected(entry, kind);
  let content: string;
  switch (format) {
    case 'markdown':
      content = transcriptMarkdown(entry, kind);
      break;
    case 'json':
      content = JSON.stringify({ id, title, kind, ...fields }, null, 2) + '\n';
      break;
    case 'jsonl': {
      const lines: ({ section: Section } & (Segment | { text: string }))[] = [];
      if (fields.summary?.trim()) lines.push({ section: 'summary', text: fields.summary });
      for (const segment of fields.arranged ?? []) lines.push({ section: 'arranged', ...segment });
      for (const segment of fields.segments ?? []) lines.push({ section: 'original', ...segment });
      content = lines.map((line) => JSON.stringify({ id, title, kind, ...line })).join('\n') + '\n';
      break;
    }
    case 'txt': {
      const blocks = [title];
      if (fields.summary?.trim()) blocks.push('摘要', fields.summary);
      if (fields.arranged?.length) blocks.push('整理稿', fields.arranged.map(plainSegment).join('\n\n'));
      if (fields.segments?.length) blocks.push('原文', fields.segments.map(plainSegment).join('\n\n'));
      content = blocks.join('\n\n') + '\n';
      break;
    }
  }
  return { content, warnings: [] };
}
