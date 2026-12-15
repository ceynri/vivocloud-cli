import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { Fault } from './core.js';

export function hasCode(error: unknown, code: string) {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}
export async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return;
    throw error;
  }
}
export async function ensureDir(dir: string, secret = false) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Fault('LOCAL_IO', '目标目录不能是文件或符号链接。');
  if (secret && process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid?.())) {
    throw new Fault('SESSION_INVALID', '登录目录必须是本人所有、权限 0700 的独立目录。');
  }
}
export async function atomicJson(path: string, data: unknown) {
  const tmp = path + '.' + randomUUID() + '.part';
  const fd = await open(tmp, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(JSON.stringify(data) + '\n');
      await fd.sync();
    } finally {
      await fd.close();
    }
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch((error) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
  }
}

const busy = () => new Fault('BUSY', '另一个任务正在使用此目录，请在它结束后重试。');
async function clearStale(path: string) {
  const info = await stat(path);
  if (!info) return;
  if (!info.isFile() || info.size > 512) throw busy();
  let owner;
  try {
    owner = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw busy();
  }
  if (owner?.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw busy();
  try {
    process.kill(owner.pid, 0);
    throw busy();
  } catch (error) {
    if (!hasCode(error, 'ESRCH')) throw busy();
  }
  if (info.ino !== (await stat(path))?.ino) throw busy();
  await unlink(path);
}

/** One writer per local directory. Only remove a stale lock owned by a dead local PID. */
export async function locked<T>(dir: string, callback: () => Promise<T>): Promise<T> {
  const path = join(dir, '.vivocloud.lock');
  const fd = await open(path, 'wx', 0o600).catch(async (error) => {
    if (!hasCode(error, 'EEXIST')) throw error;
    await clearStale(path);
    return open(path, 'wx', 0o600).catch(() => {
      throw busy();
    });
  });
  try {
    await fd.writeFile(JSON.stringify({ host: hostname(), pid: process.pid }));
    return await callback();
  } finally {
    try {
      if ((await stat(path))?.ino === (await fd.stat()).ino) await unlink(path);
    } finally {
      await fd.close();
    }
  }
}
