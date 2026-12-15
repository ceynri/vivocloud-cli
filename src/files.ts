import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Fault, sha256 } from './core.js';
import type { FileRef, Reader } from './http.js';
import { hasCode, stat } from './local.js';

export type Artifact = { path: string; bytes: number; sha256: string };
export type Written = Artifact & { existing: boolean };
export function safeStem(title: string) {
  let stem = title
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = '_' + stem;
  let out = '';
  for (const ch of stem) {
    if (Buffer.byteLength(out + ch) > 150) break;
    out += ch;
  }
  return out.trim().replace(/[. ]+$/g, '') || 'untitled';
}
export function attachmentExt(name: string, mime: string) {
  const ext = name.match(/\.([a-z0-9]{1,8})$/i)?.[1] ?? mime.split('/').pop() ?? '';
  if (ext === 'mpeg') return 'mp3';
  if (ext === 'jpeg') return 'jpg';
  return /^(?:jpg|jpeg|png|webp|heic|heif|gif|bmp|tiff?|m4a|aac|mp3|flac|mp4|amr|wav|ogg|avi|mov|webm|opus|pdf|txt|csv|zip|docx?|xlsx?|pptx?|rtf|md)$/i.test(
    ext,
  )
    ? ext.toLowerCase()
    : 'bin';
}

export async function inspect(dir: string, file: Artifact): Promise<'ok' | 'missing' | 'changed'> {
  const path = join(dir, file.path);
  const info = await stat(path);
  if (!info) return 'missing';
  if (!info.isFile() || info.size !== file.bytes) return 'changed';
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex') === file.sha256 ? 'ok' : 'changed';
}

async function publish(
  tmp: string,
  dir: string,
  key: string,
  name: string,
  ext: string,
  bytes: number,
  digest: string,
): Promise<Written> {
  if (!/^[a-z0-9.]{1,24}$/i.test(ext)) throw new Fault('LOCAL_IO', '不安全的文件扩展名。');
  const stem = safeStem(name);
  // Content-addressed suffixes keep the number of probes bounded even for
  // a daily note with years of revisions. Never replace a local edit.
  const suffix = sha256(key + ':' + digest).slice(0, 16);
  for (let round = 0; round < 100; round++) {
    const tail = round === 0 ? '' : '--' + suffix + (round > 1 ? '-' + round : '');
    const relative = stem + tail + '.' + ext;
    const result = { path: relative, bytes, sha256: digest };
    try {
      // A same-directory link publishes a fully synced file atomically without
      // clobbering an existing name, even when another process creates it first.
      await link(tmp, join(dir, relative));
      return { ...result, existing: false };
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if ((await inspect(dir, result)) === 'ok') return { ...result, existing: true };
    }
  }
  throw new Fault('CONFLICT', '输出目录中同名文件过多，未覆盖已有内容。');
}

function audioHeader(header: Buffer) {
  const head = header.toString('latin1');
  return (
    head.slice(4, 8) === 'ftyp' ||
    head.startsWith('ID3') ||
    head.startsWith('OggS') ||
    head.startsWith('#!AMR') ||
    head.startsWith('fLaC') ||
    (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') ||
    (header[0] === 0xff && ((header[1] ?? 0) & 0xe0) === 0xe0) ||
    header.readUInt32BE(0) === 0x1a45dfa3
  );
}
type WriteOptions = {
  dir: string;
  key: string;
  stem: string;
  ext: string;
  audio?: boolean;
  expected?: number;
  md5?: string;
};
async function streamFile(options: WriteOptions, input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
  const { dir, key, stem, ext, expected, md5, audio } = options;
  const tmp = join(dir, '.vivocloud-' + randomUUID() + '.part');
  const hash = createHash('sha256');
  const checksum = md5 ? createHash('md5') : null;
  const fd = await open(tmp, 'wx', 0o600);
  let size = 0;
  let head: Buffer = Buffer.alloc(0);
  try {
    try {
      for await (const chunk of input) {
        size += chunk.length;
        if (expected != null && size > expected) throw new Fault('INTEGRITY', '文件大小超过预期。');
        if (head.length < 32) head = Buffer.concat([head, chunk.subarray(0, 32 - head.length)]);
        hash.update(chunk);
        checksum?.update(chunk);
        await fd.writeFile(chunk);
      }
      if (!size || (expected != null && size !== expected))
        throw new Fault('INTEGRITY', '文件为空或未完整下载。');
      if (md5 && checksum?.digest('hex') !== md5) throw new Fault('INTEGRITY', '文件摘要与云端不一致。');
      if (audio && (head.length < 8 || !audioHeader(head))) throw new Fault('INTEGRITY', '录音文件头无效。');
      await fd.sync();
    } finally {
      await fd.close();
    }
    return await publish(tmp, dir, key, stem, ext, size, hash.digest('hex'));
  } finally {
    await unlink(tmp).catch((error) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
  }
}

export function writeText(dir: string, key: string, stem: string, content: string, ext = 'md') {
  const bytes = Buffer.from(content);
  return streamFile({ dir, key, stem, ext, expected: bytes.length }, [bytes]);
}

async function* chunks(response: Response) {
  try {
    if (!response.body) throw new Error();
    yield* response.body;
  } catch {
    throw new Fault('NETWORK', '文件流中断。');
  }
}
export async function download(client: Reader, ref: FileRef, options: WriteOptions) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await client.file(ref);
      const length = Number(response.headers.get('content-length')) || undefined;
      if ((ref.bytes && length && ref.bytes !== length) || (!ref.bytes && !length && !ref.md5)) {
        await response.body?.cancel();
        throw new Fault('INTEGRITY', '文件长度不符或缺少可验证的大小与摘要。');
      }
      return await streamFile({ ...options, expected: ref.bytes ?? length, md5: ref.md5 }, chunks(response));
    } catch (error) {
      if (attempt >= 2 || !(error instanceof Fault) || error.code !== 'NETWORK') throw error;
      await wait(400 * 2 ** attempt);
    }
  }
}
