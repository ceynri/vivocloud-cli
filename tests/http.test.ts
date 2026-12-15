import test from 'node:test';
import assert from 'node:assert/strict';
import { CookieJar } from 'tough-cookie';
import { failure, parseJson } from '../src/core.js';
import { ACCOUNT, ORIGIN, Vivo, fileOrigin, readBody } from '../src/http.js';
import { NoteEnvelope } from '../src/wire.js';
import { fakeAudio } from './fixtures.js';

const success = (data: unknown) => Response.json({ data, code: 0 });
const jar = () => {
  const jar = new CookieJar();
  jar.setCookieSync('sample=session-value; Secure; Path=/', ORIGIN);
  return jar;
};
function authenticated(handler: typeof fetch): typeof fetch {
  return async (url, opts) => {
    if (url === ORIGIN + ACCOUNT)
      return success({
        vivo_account_cookie_iqoo_openid: 'oid',
        vivo_account_cookie_iqoo_vivotoken: 'pc-only',
      });
    if (url === ORIGIN + '/note-api/account/getUserInfo') return success({ userId: '42' });
    return handler(url, opts);
  };
}
test('large numeric IDs survive parsing intact', () => {
  assert.deepEqual(parseJson('{"guid":9022337203685477581,"a":2}', 'test'), {
    guid: '9022337203685477581',
    a: 2,
  });
  assert.throws(() => parseJson('malformed', 'test'), { code: 'PROTOCOL' });
});
test('per-request note envelope checks length, checksum and key', () => {
  const a = new NoteEnvelope(),
    b = new NoteEnvelope();
  const original = { title: '中文 🚊', payload: { id: '123', enabled: true } };
  const data = a.encode(original);
  assert.deepEqual(a.decode(data), original);
  assert.notEqual(data, b.encode(original));
  assert.throws(() => b.decode(data), { code: 'PROTOCOL' });
  const raw = Buffer.from(data, 'base64url');
  for (const index of [0, 3, 13, 17, 24]) {
    const changed = Buffer.from(raw);
    changed[index] = changed[index]! ^ 0xff;
    assert.throws(() => a.decode(changed.toString('base64url')), { code: 'PROTOCOL' });
  }
  for (const bad of ['', '***', data.slice(0, -2), data + '!!']) {
    assert.throws(() => a.decode(bad), { code: 'PROTOCOL' });
  }
});
test('recording metadata uses login scope, original download uses a one-time grant without PC cookies', async () => {
  const seen: string[] = [];
  const client = new Vivo(
    jar(),
    authenticated(async (url, opts) => {
      const u = new URL(String(url));
      const h = new Headers(opts?.headers);
      const payload = opts?.body && JSON.parse(String(opts.body));
      seen.push(u.pathname);
      assert.equal(opts?.redirect, 'manual');
      if (u.origin === ORIGIN) {
        assert.equal(h.get('cookie'), 'sample=session-value');
        assert.equal(h.get('token'), 'pc-only');
        if (u.pathname.endsWith('pullmapping')) {
          assert.equal(payload.uid, '42');
          assert.equal(payload.openid, 'oid');
          assert.equal(payload.syncUri, 'SDK_RECORD');
          assert.equal(payload.cloudMaxVersion, 0);
          return Response.json({ status: 200, data: { dataList: { addList: [] } } });
        }
        if (u.pathname.endsWith('fileDomain.do')) {
          assert.deepEqual(payload.metaIds, ['file1']);
          return success({ fileDomain: [{ metaId: 'file1', domain: 'http://clouddisk-a.vivo.com.cn/' }] });
        }
        if (u.pathname.endsWith('getStsToken.do')) {
          assert.deepEqual(payload, { tokenType: 2 });
          return success({ stsToken: 'one-time' });
        }
      }
      assert.equal(u.origin, 'https://clouddisk-a.vivo.com.cn');
      assert.equal(u.pathname, '/api/file/webdisk/download.do');
      assert.equal(u.searchParams.has('asMedia'), false);
      assert.equal(h.has('cookie') || h.has('token'), false);
      assert.equal(h.get('x-yun-ststoken'), 'one-time');
      assert.equal(h.get('x-yun-openid'), 'oid');
      assert.equal(h.get('x-yun-metaid'), 'file1');
      return new Response(fakeAudio);
    }),
  );
  await client.connect();
  await client.recorder('pullmapping', { cloudMaxVersion: 0 });
  const content = await client.file({ metaId: 'file1' });
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), fakeAudio);
  assert.equal(seen.length, 4);
});
test('host validation rejects external redirects and noncanonical addresses before requesting grants', async () => {
  const bad = [
    'https://not-vivo.example',
    'https://clouddisk-a.vivo.com.cn.evil.invalid',
    'https://clouddisk-a.vivo.com.cn@outside.invalid',
    'http://user@clouddisk-ab.vivo.com.cn',
    'https://clouddisk-a.vivo.com.cn:443',
    'https://clouddisk-b.vivo.com.cn/path',
    'file:///etc/hosts',
    'https://clouddisk-a.vivo.com.cn/#misc',
    'http://127.0.0.1',
  ];
  for (const host of bad) assert.throws(() => fileOrigin(host), { code: 'UNSAFE_HOST' });
  let calls = 0;
  const client = new Vivo(
    jar(),
    authenticated(async () => {
      calls++;
      return success({});
    }),
  );
  await client.connect();
  await assert.rejects(client.file({ metaId: '1', domain: bad[0] }), { code: 'UNSAFE_HOST' });
  assert.equal(calls, 0);
});
test('expired, redirected and mismatched accounts fail closed without logging identifiers', async () => {
  for (const status of [302, 401, 403]) {
    const client = new Vivo(jar(), async () => new Response(null, { status }));
    await assert.rejects(client.connect(), { code: 'AUTH_REQUIRED' });
  }
  const client = new Vivo(
    jar(),
    authenticated(async () => success({})),
  );
  await assert.rejects(client.connect('other-account'), { code: 'ACCOUNT_MISMATCH' });
  await assert.rejects(client.recorder('pulldata', {}), { code: 'AUTH_REQUIRED' });
  const noToken = new Vivo(jar(), async () => success({}));
  await assert.rejects(noToken.connect(), { code: 'AUTH_REQUIRED' });
  assert.doesNotMatch(JSON.stringify(failure(new Error('private data'))), /private data/);
});
test('transient errors back off, service errors are not retried and bodies have a size limit', async () => {
  const delays: number[] = [];
  let tries = 0;
  const client = new Vivo(
    jar(),
    authenticated(async () => {
      if (++tries === 1) return new Response('', { status: 429, headers: { 'retry-after': '1' } });
      if (tries === 2) return new Response('', { status: 503 });
      return Response.json({ code: 99, msg: 'private error text' });
    }),
    async (n) => {
      delays.push(n);
    },
  );
  await client.connect();
  await assert.rejects(client.note('statistics/note', {}), (err) => {
    const info = failure(err);
    assert.equal(info.code, 'SERVICE');
    assert.doesNotMatch(info.error, /private/);
    return true;
  });
  assert.equal(tries, 3);
  assert.deepEqual(delays, [1000, 800]);
  await assert.rejects(readBody(new Response('too large'), 3), { code: 'PROTOCOL' });
});
test('grant errors cannot be saved as media', async () => {
  for (const res of [
    Response.json({ code: 801 }),
    new Response('redirect', { status: 302 }),
    new Response('x', { status: 206 }),
  ]) {
    const client = new Vivo(
      jar(),
      authenticated(async (url) =>
        String(url).includes('getStsToken') ? success({ stsToken: 'limited' }) : res,
      ),
    );
    await client.connect();
    await assert.rejects(client.file({ metaId: 'file1', domain: 'https://clouddisk-a.vivo.com.cn' }), {
      code: 'SERVICE',
    });
  }
});
