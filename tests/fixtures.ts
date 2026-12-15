import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { CookieJar } from 'tough-cookie';
import { SessionStore } from '../src/session.js';
import { ORIGIN } from '../src/http.js';
import { sha256 } from '../src/core.js';
import type { Reader } from '../src/http.js';
import type { Row } from '../src/core.js';
import { parseRecording } from '../src/recordings.js';

export async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'vivocloud-tests-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
export async function mockSession(home: string) {
  const jar = new CookieJar();
  jar.setCookieSync('sample=fake-cookie; Path=/; Secure', ORIGIN);
  await new SessionStore(home).save(sha256('vivocloud:cn:42').slice(0, 20), jar);
}
export const fakeAudio = Buffer.from('\0\0\0\x18ftypM4A \0\0\0\0M4A isomTEST', 'binary');
export function mockClient(overrides: Partial<Reader> = {}): Reader {
  const unexpected = async (): Promise<never> => {
    throw new Error('unexpected request');
  };
  return {
    account: { userId: '42', fingerprint: '0123456789abcdef0123' },
    recorder: unexpected,
    note: unexpected,
    file: unexpected,
    ...overrides,
  };
}
export function media(id: string, props: Row = {}, extra: Row = {}) {
  return {
    guid: id,
    status: 1,
    inRecycle: 0,
    moduleData: JSON.stringify({
      mAudioBean: {
        title: '录音 ' + id,
        mDuration: 12345,
        mSize: fakeAudio.length,
        mDateModified: 1700000000,
        mPath: '/storage/emulated/0/Recordings/Record/demo.m4a',
        ...props,
      },
      mRecognizeItemInfoBean: { mRecognizeItemList: [{ startTime: 1111, endTime: 2555, content: '原文' }] },
    }),
    metaList: [{ metaId: 'resource-' + id, file_name: 'voice.m4a' }],
    ...extra,
  };
}
export function audio(id: string, props: Row = {}, extra: Row = {}) {
  return parseRecording(media(id, props, extra));
}
export function plainNote(id: string, overrides: Row = {}) {
  return {
    guid: id,
    userId: '42',
    type: 1,
    deleted: 1,
    title: '测试 ' + id,
    contentDigest: '内容摘要',
    updateTime: 1700000000000,
    createTime: 1600000000000,
    updateSequenceNum: 11,
    noteBookGuid: 'work',
    ...overrides,
  };
}
export function notebook(items: Row[], html = '<h1>标题</h1><p>内容</p>', overrides: Partial<Reader> = {}) {
  return mockClient({
    note: async (route, data) => {
      if (route === 'statistics/note') return { totalNotes: items.length, encryptedNotes: 0 };
      if (route === 'noteBook/getList') return [{ guid: 'work', nameNew: '工作' }];
      if (route === 'note/getAllNote/v2') {
        const page = Number(data.pageNum);
        return { notes: items.slice((page - 1) * 50, page * 50), chunkLowTime: 1000 - page };
      }
      if (route === 'note/getContent/v2') return html;
      if (route === 'note/getIncludeItem/v2') return items.find((n) => n.guid === data.guid);
      throw new Error('unexpected call');
    },
    ...overrides,
  });
}
