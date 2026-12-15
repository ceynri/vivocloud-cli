import { createHash } from 'node:crypto';

export type ErrorCode =
  | 'AUTH_REQUIRED'
  | 'ACCOUNT_MISMATCH'
  | 'LOGIN_FAILED'
  | 'SESSION_INVALID'
  | 'PROTOCOL'
  | 'NETWORK'
  | 'RATE_LIMITED'
  | 'SERVICE'
  | 'UNSAFE_HOST'
  | 'INTEGRITY'
  | 'UNSUPPORTED'
  | 'NOT_FOUND'
  | 'INCOMPLETE'
  | 'BUSY'
  | 'USAGE'
  | 'LOCAL_IO'
  | 'CONFLICT'
  | 'UNCONFIRMED'
  | 'ABORTED'
  | 'INTERNAL';

// Only deliberate, public messages cross the CLI boundary. In particular, never
// serialize thrown fetch/Playwright errors, cookie jars or raw API responses.
export class Fault extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}
export function failure(error: unknown) {
  if (error instanceof Fault) return { code: error.code, error: error.message };
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code && /^E[A-Z0-9]+$/.test(code)) {
    return { code: 'LOCAL_IO', error: `本地操作失败 (${code})，请检查路径、权限和磁盘空间。` };
  }
  return { code: 'INTERNAL', error: '发生未预期的内部错误。' };
}
export const needsLogin = () => new Fault('AUTH_REQUIRED', '请在终端运行 vivocloud login 完成登录。');
export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export type Row = Record<string, unknown>;

export function object(v: unknown, where: string): Row {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Fault('PROTOCOL', where + ' 的结构不符。');
  return v as Row;
}
export function rows(v: unknown, where: string): Row[] {
  if (!Array.isArray(v)) throw new Fault('PROTOCOL', where + ' 缺少列表。');
  return v.map((entry) => object(entry, where));
}
export function text(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
}
export function id(v: unknown, where: string) {
  const result = text(v);
  if (!/^[\w.:-]{1,256}$/.test(result) || result === '.' || result === '..') {
    throw new Fault('PROTOCOL', where + ' 的标识缺失或不合法。');
  }
  return result;
}
export function parseJson(raw: string, where: string): unknown {
  try {
    // Cloud IDs may be 64-bit integers. Preserve their original representation.
    return JSON.parse(raw, (_key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
        if (!context?.source || !/^-?\d+$/.test(context.source)) throw new Error();
        return context.source;
      }
      return value;
    });
  } catch {
    throw new Fault('PROTOCOL', where + ' 不是可识别的 JSON。');
  }
}
export function millis(v: unknown): number | undefined {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 8640000000000000) return undefined;
  return Math.trunc(n < 1e11 ? n * 1000 : n);
}
