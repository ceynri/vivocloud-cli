import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { mockSession, temp } from './fixtures.js';

async function cli(t: TestContext, auth = true) {
  const root = await temp(t);
  const home = join(root, 'home');
  const output = join(root, '输出 目录');
  if (auth) await mockSession(home);
  return (args: string[], expected = 0, fail = false, protocol = false) => {
    const code = "await import('./tests/cli-fixture.ts');await import('./src/cli.ts')";
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx/esm', '--input-type=module', '-e', code, '--', 'vivocloud', ...args, '--json'],
      {
        encoding: 'utf8',
        timeout: 12000,
        env: {
          ...process.env,
          VIVOCLOUD_HOME: home,
          VIVOCLOUD_OUTPUT: output,
          FIXTURE_PROTOCOL: protocol ? '1' : '',
          FIXTURE_ERROR: fail ? '1' : '',
        },
      },
    );
    assert.equal(result.status, expected, result.stderr || result.stdout);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /fake-cookie|sensitive-example|sample-grant|local-only/);
    assert.equal(result.stdout.trimEnd().split('\n').length, 1);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.ok, expected !== 1);
    return envelope;
  };
}
test('JSON errors never start a GUI and usage errors precede any login requirement', async (t) => {
  const run = await cli(t, false);
  assert.equal(run(['status'], 1).code, 'AUTH_REQUIRED');
  assert.equal(run(['login'], 1).code, 'USAGE');
  assert.equal(run(['rec', 'pull', '--limit', '0'], 1).code, 'USAGE');
  assert.equal(run(['rec', 'pull', '--type', 'wrong'], 1).code, 'USAGE');
  assert.equal(run(['rec', 'delete'], 1).code, 'USAGE');
  for (const value of ['', 'audio,', 'note', 'text,summary', 'wrong'])
    assert.equal(run(['rec', 'pull', '--content', value], 1).code, 'USAGE');
  assert.equal(run(['rec', 'delete', 'one', '--require', 'summary'], 1).code, 'USAGE');
});
test('CLI scopes bulk pulls to ordinary recordings and filters with aliases', async (t) => {
  const run = await cli(t);
  assert.equal(run(['recording', 'list']).data.length, 2);
  assert.equal(run(['rec', 'list', '--type', 'phonecall']).data[0].id, 'call');
  assert.equal(run(['rec', 'search', '原文', '--text', '--limit', '1']).data.length, 1);
  assert.equal(run(['rec', 'info', 'one']).data.title, '普通录音');
  assert.equal(run(['rec', 'transcript', 'one']).data.segments[0].text, '原文');
  assert.equal(run(['rec', 'download', 'absent'], 1).code, 'NOT_FOUND');
  assert.equal(run(['rec', 'export-text']).data.pulled[0].kind, 'transcript');
  assert.equal(run(['rec', 'pull']).data.pulled.length, 1);
  assert.equal(run(['rec', 'pull', '--type', 'all']).data.pulled[0].id, 'call');
});
test('trash CLI previews by default, rejects stale confirmations and exposes no purge command', async (t) => {
  const run = await cli(t);
  run(['sync']);
  for (const [kind, id] of [
    ['note', 'sample'],
    ['rec', 'one'],
  ] as const) {
    const plan = run([kind, 'delete', id]).data;
    assert.equal(plan.dryRun, true);
    assert.equal(plan.items[0].id, id);
    assert.equal(run([kind, 'delete', id, '--dry-run']).data.confirmation, plan.confirmation);
    assert.equal(run([kind, 'delete', id, '--confirm', 'wrong'], 1).code, 'CONFLICT');
    assert.equal(run([kind, 'purge', id], 1).code, 'USAGE');
  }
  assert.equal(run(['note', 'trash']).data[0].id, 'old');
  assert.equal(run(['note', 'restore', 'old']).data.dryRun, true);
  assert.deepEqual(run(['rec', 'trash']).data, []);
});
test('single note and text search commands return content, never transport values', async (t) => {
  const run = await cli(t);
  assert.equal(run(['note', 'search', '摘要']).data[0].id, 'sample');
  assert.equal(run(['note', 'get', 'sample']).data.markdown, '离线示例');
  assert.equal(run(['note', 'get', 'sample', '--raw']).data.html, '<p>离线示例</p>');
  assert.equal(run(['note', 'export', 'sample']).data.pulled.length, 1);
  assert.equal(run(['note', 'pull']).data.alreadyPulled, 1);
});
test('sync, partial failure, incremental resume and offline verification have stable exit codes', async (t) => {
  const run = await cli(t);
  const preview = run(['sync', '--dry-run']).data;
  assert.equal(preview.planned.length, 3);
  assert.equal(preview.pulled.length, 0);
  const result = run(['sync'], 2, true).data;
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].code, 'INCOMPLETE');
  assert.equal(result.pulled.length, 2);
  assert.ok(result.pulled[0].file.startsWith('/'));
  const next = run(['sync']).data;
  assert.equal(next.pulled.length, 0);
  assert.equal(next.transcripts.length, 0);
  assert.equal(run(['logout']).data.removed, true);
  assert.equal(run(['status'], 1).code, 'AUTH_REQUIRED');
  const files = run(['files']).data;
  assert.ok(files.length >= 3);
  assert.equal(run(['verify']).data.issues.length, 0);
  assert.deepEqual(
    run(['inbox'])
      .data.items.map((i: { kind: string; id: string }) => i.kind + ':' + i.id)
      .sort(),
    ['note:sample', 'transcript:missing', 'transcript:one'],
  );
  const audio = files.find((item: { kind: string }) => item.kind === 'recording');
  await writeFile(audio.file, 'changed');
  assert.equal(run(['verify'], 2).data.issues[0].reason, 'changed');
  const partial = run(['inbox'], 2).data;
  assert.deepEqual(partial.issues, [{ key: 'recording:one', reason: 'changed', file: audio.file }]);
  assert.equal(partial.items.length, 3);
});

test('content choices are incremental and independent across commands', async (t) => {
  const run = await cli(t);
  const partial = run(['rec', 'pull', '--content', 'original,summary']).data;
  assert.deepEqual(
    partial.pulled.map((p: { kind: string }) => p.kind),
    ['original'],
  );
  assert.equal(run(['rec', 'pull', '--content', 'original']).data.alreadyPulled, 1);
  const all = run(['rec', 'pull']).data;
  assert.equal(all.pulled[0].kind, 'recording');
  assert.equal(all.transcripts[0].kind, 'transcript');
  const subset = run(['sync', '--content', 'note', '--dry-run']).data;
  assert.ok(subset.planned.length);
  assert.ok(subset.planned.every((p: { kind: string }) => p.kind === 'note'));
  assert.equal(run(['rec', 'download', 'one', '--content', 'audio']).data.transcripts.length, 0);
  assert.equal(run(['rec', 'download', 'one']).data.transcripts.length, 1);
});

test('doctor isolates protocol failures and never prints cloud content', async (t) => {
  const run = await cli(t);
  assert.equal(run(['auth', 'status']).data.loggedIn, true);
  const result = run(['doctor'], 2, false, true).data;
  assert.equal(result.healthy, false);
  assert.equal(result.loginRequired, false);
  assert.equal(result.checks.find((c: { name: string }) => c.name === 'recordings').code, 'PROTOCOL');
  assert.equal(result.checks.find((c: { name: string }) => c.name === 'notes').status, 'ok');
  assert.doesNotMatch(JSON.stringify(result), /普通录音|原文|离线示例/);
  const file = run(['rec', 'export-text']).data.pulled[0].file;
  assert.equal(run(['doctor', '--offline']).data.healthy, true);
  await writeFile(file, 'corrupt');
  assert.equal(run(['doctor', '--offline'], 2).data.checks[0].issues, 1);
  const anonymous = await cli(t, false);
  assert.equal(anonymous(['doctor'], 2).data.loginRequired, true);
});
test('file format and CLI response format are independent', async (t) => {
  const run = await cli(t);
  assert.equal(run(['rec', 'export-text', '--format', 'csv'], 1).code, 'USAGE');
  assert.equal(run(['rec', 'pull', '--content', 'audio', '--format', 'json'], 1).code, 'USAGE');
  const report = run(['sync', '--content', 'original', '--format', 'jsonl']).data;
  assert.equal(report.transcripts[0].format, 'jsonl');
  assert.equal(report.pulled.length, 0);
  assert.equal(
    run(['rec', 'export-text', '--content', 'original', '--format', 'jsonl']).data.alreadyPulled,
    1,
  );
  assert.match(
    run(['rec', 'download', 'one', '--content', 'original', '--format', 'srt']).data.pulled[0].file,
    /\.srt$/,
  );
});

test('changes CLI validates options and accepts explicit replay', async (t) => {
  const run = await cli(t);
  const first = run(['changes']).data;
  assert.equal(first.baseline, true);
  assert.deepEqual(first.items, []);
  assert.equal(run(['changes', '--cursor', first.cursor]).data.fromObservedAt, first.observedAt);
  assert.equal(run(['changes', '--cursor', first.cursor, '--since', '1h'], 1).code, 'USAGE');
  assert.equal(run(['changes', '--since', 'bad'], 1).code, 'USAGE');
});
