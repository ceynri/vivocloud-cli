import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFile, unlink } from 'node:fs/promises';
import { CookieJar } from 'tough-cookie';
import { Fault, needsLogin, sha256 } from './core.js';
import { ACCOUNT, ORIGIN, Vivo } from './http.js';
import { atomicJson, ensureDir, locked, stat } from './local.js';

export function sessionDir() {
  return resolve(process.env.VIVOCLOUD_HOME || join(homedir(), '.config', 'vivocloud'));
}

function serialized(jar: CookieJar) {
  const data = jar.serializeSync();
  // Reading a cookie updates lastAccessed. Avoid rewriting the session for reads.
  for (const cookie of data.cookies) delete cookie.lastAccessed;
  return data;
}

export class SessionStore {
  private readonly path: string;
  constructor(readonly dir = sessionDir()) {
    this.path = join(dir, 'session.json');
  }

  async #read() {
    await ensureDir(this.dir, true);
    const file = await stat(this.path);
    if (!file) throw needsLogin();
    if (
      !file.isFile() ||
      file.size > 512 * 1024 ||
      (process.platform !== 'win32' && (file.mode & 0o077 || file.uid !== process.getuid?.()))
    ) {
      throw new Fault('SESSION_INVALID', '登录文件必须是本人所有、权限为 0600 的普通文件。');
    }
    const raw = await readFile(this.path, 'utf8');
    try {
      const data = JSON.parse(raw);
      if (data.version !== 1 || !/^[a-f0-9]{20}$/.test(data.account)) throw new Error();
      const jar = CookieJar.deserializeSync(data.jar);
      return { hash: sha256(raw), account: data.account as string, jar };
    } catch {
      throw new Fault('SESSION_INVALID', '登录文件损坏，请重新执行 vivocloud login。');
    }
  }

  async save(account: string, jar: CookieJar) {
    await ensureDir(this.dir, true);
    await locked(this.dir, () => this.#write(account, jar));
  }

  async #write(account: string, jar: CookieJar) {
    if (!jar.getCookieStringSync(ORIGIN + ACCOUNT)) throw needsLogin();
    await atomicJson(this.path, { version: 1, account, jar: serialized(jar) });
  }

  async logout() {
    await ensureDir(this.dir, true);
    return locked(this.dir, async () => {
      const file = await stat(this.path);
      if (!file) return false;
      if (!file.isFile()) throw new Fault('SESSION_INVALID', '登录文件路径异常。');
      await unlink(this.path);
      return true;
    });
  }

  async use<T>(callback: (client: Vivo) => Promise<T>, send = globalThis.fetch): Promise<T> {
    const original = await this.#read();
    const { jar } = original;
    if (!jar.getCookieStringSync(ORIGIN + ACCOUNT)) throw needsLogin();
    const before = JSON.stringify(serialized(jar));
    const client = new Vivo(jar, send);
    await client.connect(original.account);
    try {
      return await callback(client);
    } finally {
      // A concurrent login or logout must take precedence over cookie rotation.
      if (before !== JSON.stringify(serialized(jar))) {
        await locked(this.dir, async () => {
          if ((await stat(this.path)) && original.hash === sha256(await readFile(this.path))) {
            await this.#write(original.account, jar);
          }
        });
      }
    }
  }
}
