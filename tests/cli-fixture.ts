// Only loaded by the subprocess tests. No real account or network is needed.
import { fakeAudio, media, plainNote } from './fixtures.js';

const success = (data: unknown) => Response.json({ code: 0, data });
const note = plainNote('sample');
globalThis.fetch = async (url, opts) => {
  const path = new URL(String(url)).pathname;
  if (path === '/note-api/account/getUserCookie') {
    return success({
      vivo_account_cookie_iqoo_openid: 'local-only',
      vivo_account_cookie_iqoo_vivotoken: 'sensitive-example',
    });
  }
  if (path === '/note-api/account/getUserInfo') return success({ userId: '42' });
  if (path.endsWith('pullmapping')) {
    if (process.env.FIXTURE_PROTOCOL === '1') return success({ dataList: { renamed: [] } });
    const good = media(
      'one',
      { title: '普通录音', mCreateTime: Date.now() - 86_400_000 },
      { cloudVersion: '100' },
    );
    const phone = media('call', { title: '通话录音', category: 3 });
    const more = process.env.FIXTURE_ERROR ? [media('missing', {}, { metaList: [] })] : [];
    return success({ dataList: { addList: [good, phone, ...more] } });
  }
  if (path.endsWith('fileDomain.do')) {
    const metaId = JSON.parse(String(opts?.body)).metaIds[0];
    return success({ fileDomain: [{ metaId, domain: 'https://clouddisk-fixture.vivo.com.cn' }] });
  }
  if (path.endsWith('getStsToken.do')) return success({ stsToken: 'sample-grant' });
  if (path.endsWith('/download.do')) return new Response(fakeAudio);
  if (path.endsWith('statistics/note')) return success({ totalNotes: 1, encryptedNotes: 0 });
  if (path.endsWith('sync/getSyncState')) return success({ updateCount: 50 });
  if (path.endsWith('service/getRecentlyDeleted/v2'))
    return success({ notes: [plainNote('old', { deleted: 0 })] });
  if (path.endsWith('noteBook/getList')) return success([{ guid: 'work', nameNew: '工作' }]);
  if (path.endsWith('note/getAllNote/v2')) return success({ notes: [note] });
  if (path.endsWith('note/getIncludeItem/v2')) return success(note);
  if (path.endsWith('note/getContent/v2')) return success('<p>离线示例</p>');
  throw new Error('Unexpected request');
};
