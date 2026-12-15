import { Fault } from './core.js';
import type { NoteEntry } from './notes.js';
import { recordingTypes, type AudioEntry } from './recordings.js';

export interface Filters {
  limit?: string;
  since?: string;
  until?: string;
  query?: string;
  type?: string;
  folder?: string;
  text?: boolean;
}
const unit: Record<string, number> = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
export function dateBound(raw: string, end: boolean, now: number) {
  const value = raw.trim();
  const rel = /^(\d+)([smhdw])$/i.exec(value);
  if (rel) {
    const stamp = now - Number(rel[1]) * unit[rel[2]!.toLowerCase()]!;
    if (Number.isSafeInteger(stamp)) return stamp;
  }
  if (/^(?:\d{10}|\d{13})$/.test(value)) return Number(value) * (value.length === 10 ? 1000 : 1);
  const date = new Date(now);
  const day = /^(\d{4})-(\d{2})-(\d{2})((?:T| ).+)?$/.exec(value);
  if (value === 'today' || value === 'yesterday') {
    if (value === 'yesterday') date.setDate(date.getDate() - 1);
  } else if (day) {
    const [y, m, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
    date.setFullYear(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) {
      throw new Fault('USAGE', '日期不存在。');
    }
    if (day[4]) {
      const stamp = Date.parse(value);
      if (!Number.isFinite(stamp)) throw new Fault('USAGE', '时间格式无效。');
      return stamp;
    }
  } else throw new Fault('USAGE', '时间支持 YYYY-MM-DD、ISO 时间、today、7d、12h 或时间戳。');
  return end ? date.setHours(23, 59, 59, 999) : date.setHours(0, 0, 0, 0);
}
export function positiveInt(value: string, option: string) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || !Number.isSafeInteger(n))
    throw new Fault('USAGE', option + ' 必须是正整数。');
  return n;
}
export function allowedTypes(type: string) {
  const allowed = type === 'all' ? recordingTypes : type.split(',').map((s) => s.trim());
  if (!allowed.every((t) => recordingTypes.some((r) => r === t))) {
    throw new Fault('USAGE', '录音类型支持 recorder、phonecall、app、unknown 或 all。');
  }
  return new Set<string>(allowed);
}
export function makeFilter(options: Filters, defaultType = 'all', now = Date.now()) {
  const since = options.since != null ? dateBound(options.since, false, now) : null;
  const until = options.until != null ? dateBound(options.until, true, now) : null;
  if (since != null && until != null && until < since) throw new Fault('USAGE', '结束时间不能早于开始时间。');
  const during = (time: number | null) =>
    (since == null || (time != null && time >= since)) && (until == null || (time != null && time <= until));
  const allowed = allowedTypes(options.type ?? defaultType);
  const query = options.query?.trim().toLocaleLowerCase() || '';
  const contains = (s: string) => s.toLocaleLowerCase().includes(query);
  return {
    limit: options.limit == null ? undefined : positiveInt(options.limit, '--limit'),
    recording: (entry: AudioEntry) => {
      const { info, transcript } = entry;
      return (
        during(info.recordedAt) &&
        allowed.has(info.type) &&
        (!query ||
          contains(info.title) ||
          (!!options.text &&
            (contains(transcript.summary) ||
              transcript.segments.some((s) => contains(s.text)) ||
              transcript.arranged.some((s) => contains(s.text)))))
      );
    },
    note: (entry: NoteEntry) =>
      during(entry.info.updatedAt) &&
      (!options.folder || entry.info.folder === options.folder || entry.info.folderId === options.folder) &&
      (!query || contains(entry.info.title) || contains(entry.digest)),
  };
}
export function select<T extends { info: { id: string } }>(items: T[], ids: string[]) {
  const all = new Map(items.map((item) => [item.info.id, item]));
  return [...new Set(ids)].map((key) => {
    const item = all.get(key);
    if (!item) throw new Fault('NOT_FOUND', '指定的条目不在当前账号可用的云端目录中。');
    return item;
  });
}
