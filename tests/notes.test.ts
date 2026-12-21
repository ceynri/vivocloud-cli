import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { markdown } from '../src/markdown.js';
import { notes, readNote } from '../src/notes.js';
import { pullNotes } from '../src/pull.js';
import { makeFilter } from '../src/filters.js';
import { notebook, plainNote, temp } from './fixtures.js';

test('paginates 105 notes, applies both cursor and page number, and filters by folder or digest', async () => {
  const source = notebook(Array.from({ length: 105 }, (_, i) => plainNote(String(i))));
  const seen: unknown[] = [];
  const client = {
    ...source,
    note: async (...args: Parameters<typeof source.note>) => {
      if (args[0] === 'note/getAllNote/v2') seen.push([args[1].pageNum, args[1].beforeTimeMs]);
      return source.note(...args);
    },
  };
  const list = await notes(client);
  assert.equal(list.length, 105);
  assert.deepEqual(seen, [
    [1, undefined],
    [2, 999],
    [3, 998],
  ]);
  assert.equal(list.filter(makeFilter({ query: '摘要', folder: '工作' }).note).length, 105);
  assert.equal(list.filter(makeFilter({ folder: 'elsewhere' }).note).length, 0);
  assert.equal((await notes(notebook([]))).length, 0);
});
test('null note list only represents an empty account when statistics agree', async () => {
  for (const items of [[], [plainNote('x')]]) {
    const base = notebook(items);
    const client = notebook(items, '', {
      note: async (key, data) => (key === 'note/getAllNote/v2' ? { notes: null } : base.note(key, data)),
    });
    if (items.length) await assert.rejects(notes(client), { code: 'PROTOCOL' });
    else assert.deepEqual(await notes(client), []);
  }
});
test('short, duplicated, foreign or deleted notes stop a misleading export', async () => {
  await assert.rejects(notes(notebook([plainNote('same'), plainNote('same')])), { code: 'INCOMPLETE' });
  await assert.rejects(notes(notebook([plainNote('other', { userId: '900' })])), {
    code: 'ACCOUNT_MISMATCH',
  });
  await assert.rejects(notes(notebook([plainNote('deleted', { deleted: 0 })])), { code: 'INCOMPLETE' });
  const base = notebook([plainNote('x')]);
  const incomplete = notebook([], '', {
    note: async (key, data) => (key === 'statistics/note' ? { totalNotes: 30 } : base.note(key, data)),
  });
  await assert.rejects(notes(incomplete), { code: 'INCOMPLETE' });
});
test('locked and handwritten notes stay out of content requests, changed revisions fail explicitly', async () => {
  const client = notebook([plainNote('locked', { encryptType: 1 }), plainNote('sketch', { type: 3 })]);
  const list = await notes(client);
  for (const note of list) {
    assert.equal(note.info.supported, false);
    await assert.rejects(
      readNote(
        {
          ...client,
          note: async () => {
            throw new Error('should not fetch');
          },
        },
        note,
      ),
      { code: 'UNSUPPORTED' },
    );
  }
  const sample = (await notes(notebook([plainNote('a')])))[0]!;
  await assert.rejects(readNote(notebook([plainNote('a', { updateSequenceNum: 15 })]), sample), {
    code: 'INCOMPLETE',
  });
  await assert.rejects(readNote(notebook([plainNote('a')], ''), sample), { code: 'INCOMPLETE' });
});
test('Markdown handles rich text, lists, links, tables and unsafe markup', () => {
  const html = `<h1>标题</h1><p><span style="font-weight: bold">重点</span> <del>过时</del></p>
    <vnote-todo><todo-item done="true">完成</todo-item><todo-item done="false">待办</todo-item></vnote-todo>
    <vnote-divider/><p><a href="https://example.com/a(b)">链接</a></p>
    <table><tr><th>表头</th></tr><tr><td>单元格</td></tr></table>
    <script>secret()</script><a href="javascript:alert(1)">文字</a><img src="https://tracking.invalid/pixel">
    <p>&lt;script&gt;escaped&lt;/script&gt;</p>`;
  const result = markdown({ html, resources: [] });
  for (const token of [
    '# 标题',
    '**重点**',
    '~~过时~~',
    '- [x] 完成',
    '- [ ] 待办',
    '---',
    'https://example.com/a%28b%29',
    '| 表头 |',
    '| 单元格 |',
    '文字',
    '&lt;script&gt;',
  ])
    assert.ok(result.markdown.includes(token), token);
  assert.doesNotMatch(result.markdown, /secret|javascript|tracking|<script/);
  assert.ok(result.warnings.length >= 2);
});
test('a self-closing widget cannot absorb subsequent paragraphs, audio or images', () => {
  const resources = [
    { id: 'imgX', name: 'pic.png', mime: 'png', ref: { metaId: 'img' } },
    { id: 'voice', name: '语音.m4a', mime: 'audio/mp4', ref: { metaId: 'voc' } },
  ];
  const html = '<p>A</p><vnote-image guid="imgX"/><p>B</p><vnote-audio filename="语音.m4a"/><p>C</p>';
  const result = markdown(
    { html, resources },
    new Map([
      ['imgX', 'assets/x.png'],
      ['voice', 'assets/a.m4a'],
    ]),
  );
  assert.match(
    result.markdown,
    /A[\s\S]*!\[pic.png\]\(assets\/x.png\)[\s\S]*B[\s\S]*\[语音.m4a\]\(assets\/a.m4a\)[\s\S]*C/,
  );
  assert.deepEqual(result.warnings, []);
});
test('tables preserve media links and do not emit internal placeholder numbers', () => {
  const doc = {
    html: '<table><tr><th>图片</th></tr><tr><td><vnote-image guid="abc"/></td></tr></table>',
    resources: [{ id: 'abc', name: 'photo.png', mime: 'image/png', ref: { metaId: 'file' } }],
  };
  const result = markdown(doc, new Map([['abc', 'assets/a.png']]));
  assert.match(result.markdown, /\| !\[photo.png\]\(assets\/a.png\) \|/);
  assert.equal(result.markdown.includes('## 附件'), false);
});
test('attachments are scoped to their note and account, linked locally, and retained on updates', async (t) => {
  const dir = await temp(t);
  const asset = {
    guid: 'photo',
    name: '../../图片.jpg',
    mime: 'image/jpeg',
    resourceKey: 'file-id',
    resourceSize: 4,
    userId: '42',
    noteGuid: 'n',
  };
  const entry = plainNote('n', { resources: [asset] });
  const client = notebook([entry], '<p>图片</p><vnote-image guid="photo"></vnote-image>', {
    file: async (ref) => {
      assert.equal(ref.metaId, 'file-id');
      return new Response('jpeg');
    },
  });
  const items = await notes(client);
  const first = await pullNotes(client, items, { output: dir });
  assert.deepEqual(first.failed, []);
  const item = first.pulled[0]!;
  assert.equal(item.assets.length, 1);
  assert.equal((await stat(item.assets[0]!)).size, 4);
  const content = await readFile(item.file, 'utf8');
  assert.match(content, /\]\(assets\/[a-f0-9]+\.jpg\)/);
  assert.equal((await pullNotes(client, items, { output: dir })).alreadyPulled, 1);
  const updated = notebook([plainNote('n', { updateSequenceNum: 12 })], '<p>已更新</p>');
  const next = await pullNotes(updated, await notes(updated), { output: dir });
  assert.notEqual(next.pulled[0]!.file, item.file);
  assert.equal(await readFile(item.file, 'utf8'), content);
  assert.match(await readFile(next.pulled[0]!.file, 'utf8'), /已更新/);
  assert.equal((await stat(join(dir, 'assets'))).isDirectory(), true);
  for (const wrong of [{ userId: 'other' }, { noteGuid: 'bad' }]) {
    const other = notebook([plainNote('n', { resources: [{ ...asset, ...wrong }] })]);
    await assert.rejects(readNote(other, items[0]!));
  }
});
test('a broken attachment does not mark the note complete and a future run retries', async (t) => {
  const output = await temp(t);
  const entry = plainNote('n', {
    resources: [
      {
        guid: 'photo',
        name: 'doc.pdf',
        mime: 'pdf',
        resourceKey: 'file-id',
        resourceSize: 6,
        userId: '42',
        noteGuid: 'n',
      },
    ],
  });
  const client = notebook([entry], '<vnote-doc guid="photo"/>', { file: async () => new Response('short') });
  const list = await notes(client);
  const result = await pullNotes(client, list, { output });
  assert.equal(result.failed[0]?.code, 'INTEGRITY');
  assert.equal(result.pulled.length, 0);
  const retry = await pullNotes({ ...client, file: async () => new Response('longer') }, list, { output });
  assert.equal(retry.pulled.length, 1);
});
