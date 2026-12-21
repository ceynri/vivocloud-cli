import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, unlink, readFile } from 'node:fs/promises';
import { recycle, trashList } from '../src/trash.js';
import { recordings } from '../src/recordings.js';
import { notes, trashedNotes } from '../src/notes.js';
import { pullNotes, pullRecordings } from '../src/pull.js';
import { fakeAudio, media, mockClient, notebook, plainNote, temp } from './fixtures.js';
import { CookieJar } from 'tough-cookie';
import { Vivo, ORIGIN, ACCOUNT } from '../src/http.js';

function fixture() {
  const archived = new Set<string>();
  const calls: string[][] = [];
  const state = {
    counter: 5,
    version: '9007199254740993',
    html: '<p>正文</p>',
    partial: false,
    timeout: false,
  };
  const raw = () => plainNote('note', { deleted: archived.has('note') ? 0 : 1 });
  const store = notebook([raw()]);
  const client = {
    ...mockClient(),
    recorder: async () => ({
      dataList: {
        addList: ['a', 'b'].map((id) =>
          media(
            id,
            {},
            {
              inRecycle: archived.has(id) ? 1 : 0,
              cloudVersion: state.version,
            },
          ),
        ),
      },
    }),
    file: async () => new Response(fakeAudio),
    note: async (...args: Parameters<typeof store.note>) => {
      const [route] = args;
      if (route === 'sync/getSyncState') return { updateCount: state.counter };
      if (route === 'note/getAllNote/v2' && archived.has('note')) return { notes: null };
      if (route === 'service/getRecentlyDeleted/v2') return { notes: archived.has('note') ? [raw()] : [] };
      return notebook(archived.has('note') ? [] : [raw()], state.html).note(...args);
    },
    moveNotes: async (restore: boolean, ids: string[], count: number) => {
      assert.equal(count, state.counter++);
      calls.push(ids);
      for (const id of ids)
        if (restore) archived.delete(id);
        else archived.add(id);
    },
    moveRecordings: async (restore: boolean, ops: { guid: string; cloudVersion: string }[]) => {
      calls.push(ops.map((op) => op.guid));
      for (const op of ops) {
        assert.equal(op.cloudVersion, state.version);
        if (restore) archived.delete(op.guid);
        else archived.add(op.guid);
        if (state.partial) break;
      }
      if (state.timeout) throw new Error('lost response');
    },
  };
  return { client, state, calls, archived };
}
test('explicit recording IDs round trip through trash, without removing local copies', async (t) => {
  const dir = await temp(t);
  const { client, calls } = fixture();
  await pullRecordings(client, await recordings(client), { output: dir }, 'both');
  const ids = ['a', 'b', 'a'];
  const plan = await recycle(client, 'recording', false, ids, { dir });
  assert.equal(plan.items.length, 2);
  assert.deepEqual(calls, []);
  const result = await recycle(client, 'recording', false, ids, { dir, confirm: plan.confirmation });
  assert.deepEqual(calls, [['a', 'b']]);
  assert.deepEqual(result.failed, []);
  assert.equal((await trashList(client, 'recording')).length, 2);
  const restore = await recycle(client, 'recording', true, ids, { dir });
  assert.notEqual(restore.confirmation, plan.confirmation);
  assert.equal(
    (await recycle(client, 'recording', true, ids, { dir, confirm: restore.confirmation })).items.length,
    2,
  );
  assert.equal((await recycle(client, 'recording', false, ids, { dir })).items.length, 2);
});
test('previews fail closed on missing copies, changed versions or a different selection', async (t) => {
  const dir = await temp(t);
  const { client, calls, state } = fixture();
  const items = await recordings(client);
  const run = (confirm?: string, ids = ['a']) => recycle(client, 'recording', false, ids, { dir, confirm });
  await assert.rejects(run(), { code: 'CONFLICT' });
  await pullRecordings(client, items, { output: dir });
  await assert.rejects(run(), { code: 'CONFLICT' });
  const saved = await pullRecordings(client, items, { output: dir }, 'text');
  const { confirmation } = await run();
  await assert.rejects(run(confirmation, ['b']), { code: 'CONFLICT' });
  await assert.rejects(run('', []), { code: 'USAGE' });
  await assert.rejects(
    recycle(client, 'recording', false, ['a'], { dir, dryRun: true, confirm: confirmation }),
    { code: 'USAGE' },
  );
  state.version = '3';
  await assert.rejects(run(confirmation), { code: 'CONFLICT' });
  await unlink(saved.pulled.find((i) => i.id === 'a')!.file);
  await assert.rejects(run(), { code: 'CONFLICT' });
  assert.deepEqual(calls, []);
});
test('note restore uses the recycle view and does not require a local archive', async (t) => {
  const dir = await temp(t);
  const { client, calls, state } = fixture();
  await pullNotes(client, await notes(client), { output: dir });
  const run = (confirm?: string) => recycle(client, 'note', false, ['note'], { dir, confirm });
  const first = await run();
  state.counter++;
  await assert.rejects(run(first.confirmation), { code: 'CONFLICT' });
  state.html = '<p>changed at source</p>';
  await assert.rejects(run(), { code: 'CONFLICT' });
  state.html = '<p>正文</p>';
  assert.deepEqual(calls, []);
  assert.deepEqual((await run((await run()).confirmation)).failed, []);
  assert.equal((await trashList(client, 'note')).length, 1);
  const recover = (confirm?: string) =>
    recycle(client, 'note', true, ['note'], { dir: dir + '/missing', confirm });
  assert.equal((await recover((await recover()).confirmation)).items[0]?.id, 'note');
  assert.equal((await trashList(client, 'note')).length, 0);
});
test('unverified rendering or tampered note blocks cleanup', async (t) => {
  for (const warning of [true, false]) {
    const dir = await temp(t);
    const { client, state, calls } = fixture();
    if (warning) state.html += '<img src="https://example.invalid/p.png">';
    const saved = await pullNotes(client, await notes(client), { output: dir });
    if (!warning) await writeFile(saved.pulled[0]!.file, 'changed');
    await assert.rejects(recycle(client, 'note', false, ['note'], { dir }), { code: 'CONFLICT' });
    assert.deepEqual(calls, []);
  }
});
test('partial results and unknown outcomes never cause automatic replays', async (t) => {
  for (const timeout of [true, false]) {
    const dir = await temp(t);
    const { client, calls, state } = fixture();
    state.partial = true;
    state.timeout = timeout;
    await pullRecordings(client, await recordings(client), { output: dir }, 'both');
    const run = (confirm?: string) => recycle(client, 'recording', false, ['a', 'b'], { dir, confirm });
    const apply = run((await run()).confirmation);
    if (timeout) await assert.rejects(apply, { code: 'UNCONFIRMED' });
    else {
      const report = await apply;
      assert.equal(report.items[0]?.id, 'a');
      assert.equal(report.failed?.[0]?.id, 'b');
    }
    assert.equal(calls.length, 1);
  }
});
test('recycle pagination rejects wrong accounts, active rows and repeated cursors', async () => {
  const batch = Array.from({ length: 20 }, (_, i) =>
    plainNote('n' + i, { deleted: 0, updateSequenceNum: 100 - i }),
  );
  const reader = (rows: unknown[]) => mockClient({ note: async () => ({ notes: rows }) });
  await assert.rejects(trashedNotes(reader(batch)), { code: 'INCOMPLETE' });
  await assert.rejects(trashedNotes(reader([plainNote('n')])), { code: 'INCOMPLETE' });
  await assert.rejects(trashedNotes(reader([plainNote('n', { deleted: 0, userId: 'other' })])), {
    code: 'ACCOUNT_MISMATCH',
  });
  const client = mockClient({ note: async (_, params) => ({ notes: params.beforeUsn === 81 ? [] : batch }) });
  assert.equal((await trashedNotes(client)).length, 20);
});
test('wire format excludes purge, opAll and write retries', async () => {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const client = new Vivo(
    new CookieJar(),
    async (url, options) => {
      if (url === ORIGIN + ACCOUNT)
        return Response.json({
          code: 0,
          data: { vivo_account_cookie_iqoo_openid: 'test', vivo_account_cookie_iqoo_vivotoken: 'test' },
        });
      const path = new URL(String(url)).pathname;
      if (path.endsWith('getUserInfo')) return Response.json({ code: 0, data: { userId: '42' } });
      calls.push({ path, body: JSON.parse(String(options?.body)) });
      return calls.length >= 5 ? new Response('', { status: 503 }) : Response.json({ status: 200 });
    },
    async () => {
      throw Error('unexpected retry');
    },
  );
  await client.connect();
  const ops = [{ guid: 'g', cloudVersion: '9' }];
  for (const restore of [false, true]) {
    await client.moveNotes(restore, ['n'], 42);
    await client.moveRecordings(restore, ops);
  }
  assert.deepEqual(
    calls.map((c) => c.path),
    [
      '/note-api/note/expunge',
      '/recorder-api/suite/web/record/totrash',
      '/note-api/service/recover',
      '/recorder-api/suite/web/record/restore',
    ],
  );
  assert.deepEqual(calls[0]!.body, { remove: ['n'], delete: [], lastUpdateCount: 42 });
  assert.deepEqual(calls[2]!.body, { type: 0, notes: ['n'], documents: [], lastUpdateCount: 42 });
  for (const i of [1, 3]) {
    assert.equal(calls[i]!.body.opAll, false);
    assert.deepEqual(calls[i]!.body.opList, ops);
  }
  await assert.rejects(client.moveNotes(false, [], 42), { code: 'USAGE' });
  await assert.rejects(client.moveRecordings(false, []), { code: 'USAGE' });
  await assert.rejects(client.moveRecordings(false, ops), { code: 'NETWORK' });
  assert.equal(calls.length, 5);
});

test('original-only cleanup needs current verified speech and binds the requirement', async (t) => {
  const { client, calls } = fixture();
  const dir = await temp(t);
  const list = await recordings(client);
  const opts = { dir, require: 'original' };
  const preview = () => recycle(client, 'recording', false, ['a'], opts);
  const result = await pullRecordings(client, list, { output: dir }, new Set(['original']));
  await assert.rejects(recycle(client, 'recording', false, ['a'], { dir }), { code: 'CONFLICT' });
  const { confirmation } = await preview();
  await writeFile(result.pulled[0]!.file, 'changed');
  await assert.rejects(preview(), { code: 'CONFLICT' });
  await pullRecordings(client, list, { output: dir }, 'both');
  await assert.rejects(recycle(client, 'recording', false, ['a'], { dir, confirm: confirmation }), {
    code: 'CONFLICT',
  });
  assert.equal(calls.length, 0);
  const fresh = await preview();
  await recycle(client, 'recording', false, ['a'], { ...opts, confirm: fresh.confirmation });
  assert.deepEqual(calls, [['a']]);
});

test('separate drafts neither leak other sections nor authorize cleanup without speech', async (t) => {
  const { client, calls } = fixture();
  const dir = await temp(t);
  const moduleData = {
    mAudioBean: { mSize: fakeAudio.length, title: '讨论', mSummaryRecognizeItem: { content: '摘要内容' } },
    mTextArrangementItemInfoBean: { mRecognizeItemList: [{ content: '整理内容' }] },
    mRecognizeItemInfoBean: { mRecognizeItemList: [{ content: '   ' }] },
  };
  client.recorder = async () => ({
    dataList: { addList: [media('a', {}, { cloudVersion: '42', moduleData: JSON.stringify(moduleData) })] },
  });
  const pull = async () =>
    pullRecordings(
      client,
      await recordings(client),
      { output: dir },
      new Set(['audio', 'summary', 'arranged', 'original']),
    );
  const draft = await pull();
  assert.deepEqual(draft.failed, []);
  assert.equal(draft.transcripts.length, 2);
  for (const part of draft.transcripts) {
    const body = await readFile(part.file, 'utf8');
    assert.equal(body.includes('摘要内容'), part.kind === 'summary');
    assert.equal(body.includes('整理内容'), part.kind === 'arranged');
  }
  const preview = () => recycle(client, 'recording', false, ['a'], { dir, require: 'original' });
  await assert.rejects(preview(), { code: 'CONFLICT' });
  moduleData.mRecognizeItemInfoBean.mRecognizeItemList = [{ content: '后来生成的原文' }];
  await assert.rejects(preview(), { code: 'CONFLICT' });
  const later = await pull();
  assert.deepEqual(
    later.transcripts.map((file) => file.kind),
    ['original'],
  );
  assert.ok((await preview()).dryRun);
  assert.ok((await recycle(client, 'recording', false, ['a'], { dir })).dryRun);
  moduleData.mRecognizeItemInfoBean.mRecognizeItemList = [{ content: '修订原文' }];
  await assert.rejects(preview(), { code: 'CONFLICT' });
  assert.equal(calls.length, 0);
});
