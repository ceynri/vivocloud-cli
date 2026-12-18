import { Fault, id, millis, object, parseJson, rows, sha256, text, type Row } from './core.js';
import type { FileRef, Reader } from './http.js';

export const recordingTypes = ['recorder', 'phonecall', 'app', 'unknown'] as const;
export type RecordingType = (typeof recordingTypes)[number];

export interface Recording {
  id: string;
  title: string;
  fileName: string;
  extension: string;
  type: RecordingType;
  recordedAt: number | null;
  timeSource: 'created' | 'originTitle' | 'added' | 'modified' | 'sync' | 'unknown';
  modifiedAt: number | null;
  duration: number | null;
  size: number | null;
  available: boolean;
  hasTranscript: boolean;
  hasSummary: boolean;
  hasArrangement: boolean;
}
export interface Segment {
  startMs?: number;
  endMs?: number;
  text: string;
  speaker?: string;
  background: boolean;
}
export interface AudioEntry {
  cloudVersion?: string;
  inRecycle?: boolean;
  info: Recording;
  version: string;
  ref?: FileRef;
  transcript: { segments: Segment[]; arranged: Segment[]; summary: string };
}

function parts(input: Row) {
  const list = object(input.dataList, '录音目录');
  if (list.addList == null && list.updateList == null && list.deleteList == null) {
    throw new Fault('PROTOCOL', '录音目录缺少分组。');
  }
  return {
    live: [...rows(list.addList ?? [], '录音新增项'), ...rows(list.updateList ?? [], '录音更新项')],
    deleted: rows(list.deleteList ?? [], '已移除项'),
  };
}

function section(value: unknown): Row {
  if (!value) return {};
  return object(typeof value === 'string' ? parseJson(value, '录音详情') : value, '录音详情');
}
function positive(value: unknown) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}
function recordingType(category: unknown, path: string): RecordingType {
  if (Number(category) === 3 || /\/Record\/(?:Call|SmartAnswer)(?:\/|$)/i.test(path)) return 'phonecall';
  if (Number(category) === 4 || /\/Record\/App(?:\/|$)/i.test(path)) return 'app';
  if (Number(category) === 2 || (category == null && path.trim())) return 'recorder';
  return 'unknown';
}
function segmentTime(value: unknown): number | undefined {
  if (value == null || value === '') return;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return n;
}

// Android may timestamp the media file when the recorder closes it. The
// original title survives renames. Trust its wall clock only when duration
// and file modification time independently agree to within three seconds.
function recordingStart(name: string, duration?: number, modified?: number) {
  const match = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})(?:\.[a-z0-9]{2,5})?$/i.exec(name);
  if (!match || !duration || !modified) return;
  const wall = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
  const utc = Date.parse(wall + 'Z');
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 19) !== wall) return;
  return [Date.parse(wall), Date.parse(wall + '+08:00')].find(
    (start) => Math.abs(start + duration - modified) <= 3000,
  );
}

function segmentsOf(value: unknown): Segment[] {
  return rows(section(value).mRecognizeItemList ?? [], '转写片段')
    .map((part) => ({
      startMs: segmentTime(part.startTime ?? part.bg),
      endMs: segmentTime(part.endTime ?? part.ed),
      text: text(part.content) || text(part.text) || text(part.onebest) || text(part.words),
      speaker: text(part.speakerName) || (part.isShowSpeaker ? text(part.speaker) : undefined),
      background: Number(part.mIsBackground) === 1,
    }))
    .filter((item) => item.text.trim());
}

export function hasText(row: AudioEntry) {
  return row.info.hasSummary || row.info.hasTranscript || row.info.hasArrangement;
}

export function parseRecording(row: Row): AudioEntry {
  const guid = id(row.guid, '录音');
  const module = section(row.moduleData);
  const audio = { ...module, ...section(module.mAudioBean) };
  const summaryData = section(row.summaryData);
  const meta = rows(row.metaList ?? [], '录音文件').find((item) => item.metaId);
  const path = text(audio.mMediaFileOriginalPath) || text(audio.mPath);
  const name = text(meta?.file_name) || text(meta?.fileName) || text(audio.mDisplayName);
  const supported = /\.(m4a|aac|mp3|wav|amr|awb|ogg|opus|flac|3gp|mp4|webm)$/i;
  const extension = (name.match(supported)?.[1] ?? path.match(supported)?.[1] ?? 'm4a').toLowerCase();
  const title =
    (text(audio.title) || text(audio.mDisplayName) || name).replace(supported, '').trim() || '录音-' + guid;
  const bytes =
    positive(meta?.fileSize) ?? positive(meta?.file_size) ?? positive(meta?.size) ?? positive(audio.mSize);
  const digest = text(meta?.checkSum ?? meta?.checksum ?? meta?.md5).toLowerCase();
  const ref = meta
    ? {
        metaId: id(meta.metaId, '录音文件'),
        domain: text(meta.domain) || text(meta.domainAddr),
        bytes,
        md5: /^[a-f0-9]{32}$/.test(digest) ? digest : undefined,
      }
    : undefined;
  const duration = positive(audio.mDuration);
  const segments = segmentsOf(audio.mRecognizeItemInfoBean);
  const arranged = segmentsOf(audio.mTextArrangementItemInfoBean);
  const details = section(
    audio.mSummaryRecognizeItem ?? module.mAiSummaryInfoBean ?? module.mSummaryInfoBean,
  );
  const summary = text(details.content ?? details.summaryContent);
  const created =
    millis(audio.mCreateTime) ??
    millis(section(module.mMediaRecordRelatedInfoBean).mCreateTime) ??
    millis(audio.createTime);
  const added = millis(audio.mDateAdded);
  const modified = millis(audio.mDateModified) ?? millis(module.mRecordFileInfoModifiedTime);
  const originTitle = recordingStart(text(audio.mOriginTitle), duration, modified);
  const synced = millis(row.lastUpdate);
  const info: Recording = {
    id: guid,
    title,
    extension,
    fileName: `${title}.${extension}`,
    available: !!ref,
    type: recordingType(
      summaryData.category ?? audio.category ?? row.category,
      [audio.mMediaFileOriginalPath, audio.mPath, meta?.file_path, meta?.file_source_path]
        .map(text)
        .filter(Boolean)
        .join('\n')
        .replaceAll('\\', '/'),
    ),
    recordedAt: created ?? originTitle ?? added ?? modified ?? synced ?? null,
    timeSource: created
      ? 'created'
      : originTitle
        ? 'originTitle'
        : added
          ? 'added'
          : modified
            ? 'modified'
            : synced
              ? 'sync'
              : 'unknown',
    modifiedAt: millis(row.lastUpdate) ?? millis(audio.mDateModified) ?? null,
    duration: duration ? duration / 1000 : null,
    size: bytes ?? null,
    hasTranscript: segments.length > 0,
    hasSummary: !!summary.trim(),
    hasArrangement: arranged.length > 0,
  };
  // Title edits or cloud ASR updates should not cause the same audio to be ingested twice.
  const version = sha256(JSON.stringify([guid, ref?.metaId, bytes, ref?.md5]));
  return {
    info,
    version,
    ref,
    cloudVersion: text(row.cloudVersion),
    inRecycle: [0, 1, '0', '1'].includes(row.inRecycle as number | string)
      ? Number(row.inRecycle) === 1
      : undefined,
    transcript: { segments, arranged, summary },
  };
}

export async function recordings(client: Reader, trash = false, snapshot?: Row): Promise<AudioEntry[]> {
  const mapping = snapshot ?? (await client.recorder('pullmapping', { cloudMaxVersion: 0 }));
  const { live, deleted } = parts(mapping);
  if (mapping.afterCount != null && Number(mapping.afterCount) > live.length + deleted.length) {
    throw new Fault('INCOMPLETE', '录音数量少于云端统计，请重试。');
  }
  const active = new Map<string, Row>();
  const removed = new Set(deleted.map((row) => id(row.guid, '录音删除项')));
  for (const row of live) {
    const key = id(row.guid, '录音目录');
    if (removed.has(key) || Number(row.status) === 3 || (Number(row.inRecycle) === 1) !== trash) continue;
    if (active.has(key)) throw new Fault('INCOMPLETE', '录音目录有重复标识，请稍后重试。');
    active.set(key, row);
  }
  const incomplete = Array.from(active.values())
    .filter((item) => !item.moduleData)
    .map((row) => text(row.guid));
  for (let offset = 0; offset < incomplete.length; offset += 30) {
    const ids = incomplete.slice(offset, offset + 30);
    const batch = parts(await client.recorder('pulldata', { ids, cloudMaxVersion: '0' }));
    const pending = new Set(ids);
    for (const row of batch.live) {
      const key = id(row.guid, '录音详情');
      if (
        !pending.delete(key) ||
        !row.moduleData ||
        Number(row.status) === 3 ||
        (row.inRecycle != null && (Number(row.inRecycle) === 1) !== trash)
      ) {
        throw new Fault('INCOMPLETE', '录音详情与目录不一致，请重试。');
      }
      active.set(key, { ...active.get(key), ...row });
    }
    if (pending.size) throw new Fault('INCOMPLETE', '部分录音详情缺失，请重试。');
  }
  return Array.from(active.values(), parseRecording).sort(
    (a, b) => (b.info.recordedAt ?? 0) - (a.info.recordedAt ?? 0) || a.info.id.localeCompare(b.info.id),
  );
}
