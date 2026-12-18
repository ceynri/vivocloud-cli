import { failure, Fault } from './core.js';
import { notes, trashedNotes } from './notes.js';
import { recordings } from './recordings.js';
import type { SessionStore } from './session.js';
import { localDirs, loadState, verify } from './state.js';

type Check = {
  name: string;
  status: 'ok' | 'failed' | 'skipped';
  code?: string;
  detail?: string;
  count?: number;
  issues?: number;
};

export async function diagnose(store: SessionStore, dir: string, explicit: boolean, offline: boolean) {
  const checks: Check[] = [];
  let account: string | undefined;
  if (!offline) {
    try {
      await store.use(async (client) => {
        account = client.account.fingerprint;
        checks.push({ name: 'session', status: 'ok' });
        const probes = [
          ['recordings', () => recordings(client)],
          ['notes', () => notes(client)],
          ['recordingTrash', () => recordings(client, true)],
          ['noteTrash', () => trashedNotes(client)],
        ] as const;
        let stop = false;
        for (const [name, probe] of probes) {
          if (stop) {
            checks.push({ name, status: 'skipped' });
            continue;
          }
          try {
            const rows = await probe();
            checks.push({ name, status: 'ok', count: rows.length });
          } catch (error) {
            const problem = failure(error);
            checks.push({ name, status: 'failed', code: problem.code, detail: problem.error });
            stop = ['AUTH_REQUIRED', 'ACCOUNT_MISMATCH', 'RATE_LIMITED'].includes(problem.code);
          }
        }
      });
    } catch (error) {
      const problem = failure(error);
      checks.push({
        name: account ? 'sessionSave' : 'session',
        status: 'failed',
        code: problem.code,
        detail: problem.error,
      });
    }
  }
  try {
    const dirs = await localDirs(dir);
    let count = 0;
    let issues = 0;
    for (const path of dirs) {
      const state = await loadState(path);
      if (account && state.account !== account)
        throw new Fault('ACCOUNT_MISMATCH', '归档与当前登录账号不符。');
      const result = await verify(path);
      count += result.checked;
      issues += result.issues.length;
    }
    checks.push({
      name: 'archive',
      status: issues ? 'failed' : 'ok',
      count,
      issues,
      ...(issues ? { code: 'INTEGRITY', detail: '请用 verify 核对缺失或改动的文件。' } : {}),
    });
  } catch (error) {
    const problem = failure(error);
    const absent = problem.code === 'NOT_FOUND' && !explicit && !offline;
    checks.push({
      name: 'archive',
      status: absent ? 'skipped' : 'failed',
      code: problem.code,
      detail: problem.error,
    });
  }
  return {
    healthy: checks.every((c) => c.status !== 'failed'),
    loginRequired: checks.some((c) => ['SESSION_INVALID', 'AUTH_REQUIRED'].includes(c.code ?? '')),
    checks,
  };
}
