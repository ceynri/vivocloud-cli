import { setTimeout as wait } from 'node:timers/promises';
import { CookieJar } from 'tough-cookie';
import { Fault, needsLogin, object, parseJson, sha256, text, type Row } from './core.js';
import { NoteEnvelope } from './wire.js';

export const ORIGIN = 'https://pc.vivo.com.cn';
export const HOME = ORIGIN + '/suite';
export const ACCOUNT = '/note-api/account/getUserCookie';
const USER = '/note-api/account/getUserInfo';
const META = '/clouddisk-api/api/suite/web/meta/';
type NoteRoute =
  | 'sync/getSyncState'
  | 'service/getRecentlyDeleted/v2'
  | 'statistics/note'
  | 'noteBook/getList'
  | 'note/getAllNote/v2'
  | 'note/getContent/v2'
  | 'note/getIncludeItem/v2';
type RecorderRoute = 'pullmapping' | 'pulldata';
export type FileRef = { metaId: string; domain?: string; bytes?: number; md5?: string };
export type Account = { fingerprint: string; userId: string };
export interface Reader {
  readonly account: Account;
  note(route: NoteRoute, data: Row): Promise<unknown>;
  recorder(route: RecorderRoute, data: Row): Promise<Row>;
  file(ref: FileRef): Promise<Response>;
}
type Transport = typeof globalThis.fetch;

export function fileOrigin(input: string): string {
  // Metadata is remote data. Reject userinfo, arbitrary ports, lookalike hosts,
  // subdomains and paths before adding any scoped file credentials.
  const match = /^https?:\/\/(clouddisk-[a-z0-9-]+\.vivo\.com\.cn)\/?$/i.exec(input);
  if (!match || !match[1]) throw new Fault('UNSAFE_HOST', '文件服务地址不在 vivo 允许列表中。');
  return 'https://' + match[1].toLowerCase();
}

export async function readBody(response: Response, limit = 64 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response.body ?? []) {
      total += chunk.length;
      if (total > limit) throw new Fault('PROTOCOL', '响应超过大小限制，请缩小范围。');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault('NETWORK', '读取服务响应时中断。');
  }
}

function dataOf(value: unknown, where: string): unknown {
  const row = object(value, where);
  if ((row.code === 0 || (row.code == null && row.status === 200)) && 'data' in row) return row.data;
  const code = text(row.code ?? row.status);
  if (['401', '403'].includes(code) || /登录|未授权|token.*(invalid|失效|过期)/i.test(text(row.msg))) {
    throw needsLogin();
  }
  const suffix = /^-?\d{1,10}$/.test(code) ? '（服务码 ' + code + '）' : '';
  throw new Fault('SERVICE', where + ' 请求未成功' + suffix + '。');
}

export class Vivo implements Reader {
  #headers: Record<string, string> = {};
  #session?: { token: string; openId: string; region: string; userId: string };

  constructor(
    readonly jar: CookieJar,
    private readonly send: Transport = globalThis.fetch,
    private readonly pause: (ms: number) => Promise<void> = wait,
  ) {}

  get account(): Account {
    if (!this.#session) throw needsLogin();
    const { userId } = this.#session;
    return { fingerprint: sha256('vivocloud:cn:' + userId).slice(0, 20), userId };
  }

  async connect(expected?: string): Promise<string> {
    this.#session = undefined;
    this.#headers = {};
    const session = object(await this.#api(ACCOUNT), '登录信息');
    const token = text(session.vivo_account_cookie_iqoo_vivotoken);
    const openId = text(session.vivo_account_cookie_iqoo_openid);
    if (!token || !openId) throw needsLogin();
    this.#headers = { openId, token, source: '1' };
    const user = object(await this.#api(USER, { openId }), '账号信息');
    const userId = text(user.userId);
    if (!userId) throw needsLogin();
    const region = text(session.vivo_account_cookie_iqoo_regioncode) || 'CN';
    this.#session = { token, openId, region, userId };
    const fingerprint = this.account.fingerprint;
    if (expected && fingerprint !== expected) {
      this.#session = undefined;
      this.#headers = {};
      throw new Fault('ACCOUNT_MISMATCH', '登录账号已改变，请重新登录。');
    }
    return fingerprint;
  }

  async #api(path: string, data?: Row, encrypted = false, mutation = false): Promise<unknown> {
    const url = ORIGIN + path;
    const codec = encrypted ? new NoteEnvelope() : undefined;
    const body = data ? JSON.stringify(codec ? { jvq_param: codec.encode(data) } : data) : undefined;
    const where = path.split('/').slice(-2).join('/');
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {
        ...this.#headers,
        Accept: 'application/json',
        Referer: ORIGIN + '/',
        Origin: ORIGIN,
      };
      if (body) headers['Content-Type'] = 'application/json';
      const cookie = this.jar.getCookieStringSync(url);
      if (cookie) headers.Cookie = cookie;
      let delay = 400 * 2 ** attempt;
      try {
        const result = await this.send(url, {
          method: data ? 'POST' : 'GET',
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(45_000),
        });
        if (result.status !== 200) {
          await result.body?.cancel();
          const retry = Number(result.headers.get('retry-after'));
          if (retry > 0) delay = Math.max(delay, retry * 1000);
          if ([401, 403].includes(result.status) || (result.status >= 300 && result.status < 400)) {
            throw needsLogin();
          }
          if (result.status === 429) throw new Fault('RATE_LIMITED', 'vivo 限流，请稍后重试。');
          throw new Fault(
            result.status >= 500 ? 'NETWORK' : 'SERVICE',
            where + ' 返回 HTTP ' + result.status + '。',
          );
        }
        for (const value of result.headers.getSetCookie()) {
          this.jar.setCookieSync(value, url, { ignoreError: true });
        }
        const raw = await readBody(result);
        if (/^\s*</.test(raw)) throw needsLogin();
        const wrapper = object(parseJson(raw, where), where);
        if (mutation && (wrapper.code === 0 || (wrapper.code == null && wrapper.status === 200))) return;
        return dataOf(
          codec && typeof wrapper.jvq_response === 'string' ? codec.decode(wrapper.jvq_response) : wrapper,
          where,
        );
      } catch (error) {
        const fault = error instanceof Fault ? error : new Fault('NETWORK', where + ' 网络请求失败。');
        if (mutation || attempt >= 2 || delay > 15000 || !['NETWORK', 'RATE_LIMITED'].includes(fault.code))
          throw fault;
        await this.pause(delay);
      }
    }
  }

  async note(route: NoteRoute, data: Row) {
    if (!this.#session) throw needsLogin();
    return this.#api('/note-api/' + route, data, route.endsWith('/v2'));
  }

  async moveNotes(restore: boolean, ids: string[], lastUpdateCount: number) {
    if (!this.#session) throw needsLogin();
    if (!ids.length) throw new Fault('USAGE', '请指定笔记 ID。');
    // In vivo's note protocol "delete" is permanent. Only "remove" moves to trash.
    if (restore)
      await this.#api(
        '/note-api/service/recover',
        { type: 0, lastUpdateCount, notes: ids, documents: [] },
        false,
        true,
      );
    else await this.#api('/note-api/note/expunge', { lastUpdateCount, delete: [], remove: ids }, false, true);
  }

  async moveRecordings(restore: boolean, opList: { guid: string; cloudVersion: string }[]) {
    if (!opList.length) throw new Fault('USAGE', '请指定录音 ID。');
    const route = restore ? 'restore' : 'totrash';
    await this.#api(
      '/recorder-api/suite/web/record/' + route,
      this.#recordBody({
        opList,
        opAll: false,
      }),
      false,
      true,
    );
  }

  #recordBody(data: Row) {
    if (!this.#session) throw needsLogin();
    const { region, userId, openId, token } = this.#session;
    return {
      accountregion: region,
      countrycode: region,
      syncUri: 'SDK_RECORD',
      openid: openId,
      token,
      uid: userId,
      vaid: '',
      emmcid: '',
      av: '',
      aaid: '',
      imei: '',
      sdkVer: '',
      model: '',
      appVersionName: '',
      version: '',
      an: '',
      ...data,
    };
  }

  async recorder(route: RecorderRoute, data: Row) {
    return object(
      await this.#api('/recorder-api/suite/web/record/' + route, this.#recordBody(data)),
      '录音机',
    );
  }

  async file(ref: FileRef): Promise<Response> {
    if (!this.#session) throw needsLogin();
    let domain = ref.domain;
    if (!domain) {
      const data = object(await this.#api(META + 'fileDomain.do', { metaIds: [ref.metaId] }), '文件地址');
      const found = Array.isArray(data.fileDomain)
        ? data.fileDomain.find((row) => text(row?.metaId) === ref.metaId)
        : undefined;
      domain = text(found?.domain ?? found?.domainAddr);
    }
    const origin = fileOrigin(domain);
    const grant = await this.#api(META + 'getStsToken.do', { tokenType: 2 });
    const sts =
      typeof grant === 'string' ? grant : text(object(grant, '文件授权').stsToken ?? (grant as Row).ststoken);
    if (!sts) throw new Fault('SERVICE', '未获得单次文件下载授权。');
    try {
      // Use the web export, not playback, thumbnail or a media conversion URL.
      const res = await this.send(origin + '/api/file/webdisk/download.do?_t=' + Date.now(), {
        headers: {
          'x-yun-ststoken': sts,
          'x-yun-openid': this.#session.openId,
          'x-yun-metaid': ref.metaId,
          Origin: ORIGIN,
          Referer: ORIGIN + '/',
          'Accept-Encoding': 'identity',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(30 * 60_000),
      });
      if (
        res.status !== 200 ||
        !res.body ||
        /(?:json|text\/html|xml)/i.test(res.headers.get('content-type') ?? '')
      ) {
        await res.body?.cancel();
        throw new Fault(
          res.status >= 500 ? 'NETWORK' : 'SERVICE',
          '文件服务未返回完整文件（HTTP ' + res.status + '）。',
        );
      }
      return res;
    } catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault('NETWORK', '下载文件时网络中断。');
    }
  }
}
