import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { mockSession, temp } from './fixtures.js';

// This test installs the actual npm archive. Only dependency installation may
// need the registry. All cloud requests go to cli-fixture, never a user account.
test('installed package supports the documented workflows from a different directory', async (t) => {
  const root = await temp(t);
  const app = join(root, '安装 路径');
  const cwd = join(root, 'empty');
  await mkdir(cwd);
  const metadata = JSON.parse(await readFile('package.json', 'utf8'));
  const [tar] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', root], {
      encoding: 'utf8',
    }),
  );
  assert.equal(tar.version, metadata.version);
  execFileSync(
    'npm',
    [
      'install',
      '--prefix',
      app,
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      '--no-save',
      join(root, tar.filename),
    ],
    { cwd, timeout: 120000 },
  );
  const pkg = join(app, 'node_modules', metadata.name);
  const bin = join(app, 'node_modules', '.bin', 'vivocloud');
  const skill = join(pkg, 'skills', 'vivocloud');
  const cli = resolve(skill, '../../dist/cli.js');
  const output = join(root, '归档 目录');
  const home = join(root, 'mock-session');
  const env = {
    ...process.env,
    VIVOCLOUD_HOME: home,
    VIVOCLOUD_OUTPUT: output,
    VIVOCLOUD_CLI: cli,
    FIXTURE_ERROR: '',
  };
  assert.equal(execFileSync(bin, ['--version'], { cwd, env, encoding: 'utf8' }).trim(), metadata.version);
  assert.equal(
    execFileSync(process.execPath, [cli, '--version'], { cwd, env, encoding: 'utf8' }).trim(),
    metadata.version,
  );
  const paths = new Set<string>(tar.files.map((f: { path: string }) => f.path));
  for (const required of [
    'README.md',
    'CHANGELOG.md',
    'docs/agent.md',
    'docs/verification.md',
    'NOTICE',
    'skills/vivocloud/SKILL.md',
    ...['note', 'recording', 'ingest', 'trash'].map((name) => 'skills/vivocloud/references/' + name + '.md'),
  ]) {
    assert.ok(paths.has(required), 'missing ' + required);
  }
  for (const file of paths) {
    assert.match(
      file,
      /^(?:dist\/[\w-]+\.js|(?:README|CHANGELOG)\.md|NOTICE|package\.json|docs\/[\w-]+\.md|skills\/vivocloud\/(?:SKILL|references\/[\w-]+)\.md)$/,
    );
    if (!file.endsWith('.md')) continue;
    const doc = join(pkg, file);
    const contents = await readFile(doc, 'utf8');
    for (const [, link] of contents.matchAll(/\]\(([^)#\s]+)/g)) {
      if (!link || link.startsWith('https://')) continue;
      const target = resolve(dirname(doc), link);
      assert.ok(target.startsWith(pkg + sep));
      await access(target);
    }
  }

  const preload = join(root, 'fixture.mjs');
  const fixture = new URL('./cli-fixture.ts', import.meta.url).href;
  await writeFile(
    preload,
    'import ' +
      JSON.stringify(import.meta.resolve('tsx/esm')) +
      ';\nawait import(' +
      JSON.stringify(fixture) +
      ');\n',
  );
  const run = (args: string[], expected = 0) => {
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args, '--json'], {
      env,
      cwd,
      encoding: 'utf8',
      timeout: 12000,
    });
    assert.equal(r.status, expected, r.stderr || r.stdout);
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  };
  assert.equal(run(['status'], 1).code, 'AUTH_REQUIRED');
  await mockSession(home);
  assert.equal(run(['status']).data.loggedIn, true);
  assert.equal(run(['doctor']).data.healthy, true);
  const baseline = run(['changes']).data;
  assert.equal(run(['changes', '--cursor', baseline.cursor]).data.fromObservedAt, baseline.observedAt);
  const sample = run(['rec', 'export-text', '--format', 'jsonl', '-o', join(root, 'jsonl')]).data.pulled[0];
  assert.equal(JSON.parse(await readFile(sample.file, 'utf8')).section, 'original');
  const rec = run(['rec', 'search', '原文', '--text', '--type', 'recorder', '--since', '7d']).data;
  assert.deepEqual(
    rec.map((row: { id: string }) => row.id),
    ['one'],
  );
  const segment = run(['rec', 'transcript', rec[0].id]).data.segments[0];
  assert.equal(segment.text, '原文');
  assert.equal(segment.startMs, 1111);
  assert.deepEqual(run(['note', 'search', '离线示例']).data, []);
  const notes = run(['note', 'list', '--folder', '工作']).data;
  assert.equal(run(['note', 'get', notes[0].id]).data.markdown, '离线示例');

  assert.equal(run(['sync', '--dry-run']).data.planned.length, 3);
  const first = run(['sync']).data;
  assert.equal(first.pulled.length, 2);
  assert.equal(first.transcripts.length, 1);
  assert.equal(run(['sync', '--dry-run']).data.planned.length, 0);
  assert.equal(run(['verify']).data.valid, 3);
  assert.equal(run(['note', 'delete', 'sample', '--dry-run']).data.dryRun, true);
  assert.equal(run(['rec', 'delete', 'one', '--dry-run']).data.dryRun, true);
  assert.equal(run(['note', 'restore', 'old', '--dry-run']).data.dryRun, true);
  assert.equal(run(['logout']).data.removed, true);
  const inbox = run(['inbox']).data;
  assert.deepEqual(
    inbox.items.map((i: { kind: string }) => i.kind),
    ['transcript', 'note'],
  );

  // Exercise the literal example as shipped, including a partial failure.
  const example = (await readFile(join(pkg, 'docs', 'agent.md'), 'utf8')).match(/```js\n([\s\S]*?)\n```/);
  assert.ok(example?.[1]);
  const script = join(cwd, 'queue.mjs');
  await writeFile(script, example[1]);
  const queue = (expected: number) => {
    const r = spawnSync(process.execPath, [script, output], { cwd, env, encoding: 'utf8', timeout: 12000 });
    assert.equal(r.status, expected, r.stderr || r.stdout);
    return r.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).key[0]);
  };
  assert.deepEqual(queue(0), ['transcript', 'note']);
  await writeFile(inbox.items[1].file, 'modified');
  assert.deepEqual(queue(2), ['transcript']);
});
