import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, readFile, symlink, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CookieJar } from 'tough-cookie';
import { SessionStore } from '../src/session.js';
import { loginJar } from '../src/login.js';
import { sha256 } from '../src/core.js';
import { ACCOUNT, ORIGIN } from '../src/http.js';
import { temp } from './fixtures.js';

const fingerprint = sha256('vivocloud:cn:42').slice(0, 20);
function jar() {
  const jar = new CookieJar();
  jar.setCookieSync('v=original; Secure; Path=/', ORIGIN);
  return jar;
}
const fixture: typeof fetch = async (url) => {
  const data = String(url).endsWith('/getUserCookie')
    ? {
        vivo_account_cookie_iqoo_openid: 'demo',
        vivo_account_cookie_iqoo_vivotoken: 'in-memory-only',
      }
    : { userId: '42' };
  return Response.json(
    { code: 0, data },
    { headers: { 'set-cookie': 'v=rotated; Path=/; Secure; HttpOnly' } },
  );
};

test('only cookies applicable to the CLI web origin are retained', async () => {
  const sample = {
    name: 'own',
    value: 'test',
    domain: '.vivo.com.cn',
    path: '/',
    secure: true,
    httpOnly: true,
    expires: -1,
    sameSite: 'Lax' as const,
  };
  const jar = await loginJar({
    cookies: async (urls) => {
      assert.deepEqual(urls, [ORIGIN + ACCOUNT]);
      return [
        sample,
        { ...sample, name: 'external', domain: 'other.example' },
        { ...sample, name: 'expired', expires: 1 },
        { ...sample, name: 'host', domain: 'pc.vivo.com.cn' },
      ];
    },
  });
  const name = jar.getCookieStringSync(ORIGIN + ACCOUNT);
  assert.match(name, /own=test/);
  assert.match(name, /host=test/);
  assert.doesNotMatch(name, /external|expired/);
});
test('local session is private, rotates on successful requests, and logout is idempotent', async (t) => {
  const dir = join(await temp(t), 'home');
  const path = join(dir, 'session.json');
  const store = new SessionStore(dir);
  await assert.rejects(
    store.use(async () => null, fixture),
    { code: 'AUTH_REQUIRED' },
  );
  await store.save(fingerprint, jar());
  if (process.platform !== 'win32') {
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  assert.equal(await store.use(async (c) => c.account.fingerprint, fixture), fingerprint);
  const raw = await readFile(path, 'utf8');
  assert.match(raw, /rotated/);
  assert.doesNotMatch(raw, /in-memory-only|original/);
  assert.equal(await store.logout(), true);
  assert.equal(await store.logout(), false);
});
test('a concurrent logout is not undone by a slow reader', async (t) => {
  const store = new SessionStore(await temp(t));
  await store.save(fingerprint, jar());
  await store.use(async () => store.logout(), fixture);
  assert.equal(await store.logout(), false);
});
test('a corrupt, linked or overexposed session fails closed', async (t) => {
  const root = await temp(t),
    path = join(root, 'session.json');
  const store = new SessionStore(root);
  const read = () => store.use(async () => null, fixture);
  await writeFile(path, 'invalid', { mode: 0o600 });
  await assert.rejects(read(), { code: 'SESSION_INVALID' });
  if (process.platform !== 'win32') {
    await store.save(fingerprint, jar());
    await chmod(path, 0o644);
    await assert.rejects(read(), { code: 'SESSION_INVALID' });
    await store.logout();
    await symlink('unknown', path);
    await assert.rejects(read(), { code: 'SESSION_INVALID' });
    await assert.rejects(store.logout(), { code: 'SESSION_INVALID' });
  }
});
