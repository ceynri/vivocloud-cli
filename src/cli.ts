#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { Command, CommanderError, Option } from 'commander';
import { failure, Fault } from './core.js';
import { dateBound, makeFilter, positiveInt, select, type Filters } from './filters.js';
import { login } from './login.js';
import { markdown, transcriptMarkdown } from './markdown.js';
import { folders, notes, readNote } from './notes.js';
import { date, line, listing, outcome, printReport } from './output.js';
import { pullNotes, pullRecordings, sync, type Content } from './pull.js';
import { recordings, hasText } from './recordings.js';
import { diagnose } from './doctor.js';
import { changes } from './changes.js';
import { textFormats, type TextFormat } from './transcript.js';
import { SessionStore } from './session.js';
import { inbox, localDirs, localFiles, verify } from './state.js';
import { recycle, trashList } from './trash.js';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const json = process.argv.slice(2).includes('--json');
const store = new SessionStore();
const program = new Command()
  .name('vivocloud')
  .version(version)
  .description('拉取 vivo 云端录音、已有转写和原子笔记，管理云端回收站。')
  .option('--json', '输出单个 JSON 对象，供 Agent 和脚本使用')
  .exitOverride()
  .configureOutput({ writeErr: () => {} });
const base = resolve(process.env.VIVOCLOUD_OUTPUT || join(homedir(), '.local', 'share', 'vivocloud'));
const recDir = join(base, 'recordings');
const noteDir = join(base, 'notes');

type ExportFlags = Filters & {
  output?: string;
  dryRun?: boolean;
  force?: boolean;
  restoreMissing?: boolean;
  content?: string;
  format?: TextFormat;
  withTranscript?: boolean;
  transcripts?: boolean;
};

function output(command: Command) {
  return command.option('-o, --output <目录>', '本地输出目录');
}
function filterFlags(command: Command) {
  return command
    .option('-q, --query <关键词>', '按标题或笔记摘要筛选')
    .option('--since <时间>', '起始时间，支持 7d、12h、today、YYYY-MM-DD 或 ISO 时间')
    .option('--until <时间>', '结束时间，仅填日期时包含整天');
}
function typeFlag(command: Command, bulk = false) {
  return command.option(
    '--type <类型>',
    'recorder,phonecall,app,unknown 或 all，默认 ' + (bulk ? 'recorder' : 'all'),
  );
}
function noteFlags(command: Command) {
  return filterFlags(command).option('--folder <名称或ID>', '按笔记分组过滤');
}
function limitFlag(command: Command) {
  return command.option('--limit <条数>', '最新 N 条，增量拉取时只计待拉取项');
}
function pullFlags(command: Command) {
  return output(limitFlag(command))
    .option('--dry-run', '预览增量，跳过文件下载和写入')
    .option('--force', '重新获取匹配项，保留已有文件')
    .option('--restore-missing', '补回本地已移走的文件');
}
function options(flags: ExportFlags, dir: string, limit?: number) {
  return {
    output: flags.output || dir,
    limit,
    dryRun: flags.dryRun,
    force: flags.force,
    restoreMissing: flags.restoreMissing,
    format: flags.format,
  };
}
function print(data: unknown, display?: () => string) {
  outcome(json, data, display ?? (() => JSON.stringify(data, null, 2)));
}

program
  .command('login')
  .description('只在这一步打开独立的 Chrome，扫码登录 vivo 官网')
  .option('--timeout <秒>', '等待扫码的时间', '300')
  .action(async (flags: { timeout: string }) => {
    if (json || !process.stdin.isTTY)
      throw new Fault('USAGE', '登录需要在交互式终端运行 vivocloud login，不要加 --json。');
    const seconds = positiveInt(flags.timeout, '--timeout');
    if (seconds > 3600) throw new Fault('USAGE', '扫码等待时间不能超过 3600 秒。');
    const result = await login(seconds, store);
    print(result, () => '登录成功。现在可以运行 vivocloud sync --dry-run。');
  });
async function status() {
  const account = await store.use(async (client) => client.account.fingerprint);
  print({ loggedIn: true, account }, () => '当前账号 ' + account + '，登录有效。');
}
program.command('status').alias('whoami').description('通过 HTTP 验证登录，显示脱敏账号标识').action(status);
program.command('auth').description('会话诊断').command('status').description('验证当前登录').action(status);
program
  .command('logout')
  .description('仅删除本机 CLI 会话，保留本地文件和云端数据')
  .action(async () => {
    const removed = await store.logout();
    print({ removed }, () => (removed ? '已清除本机登录记录。' : '当前没有本机登录记录。'));
  });

output(program.command('doctor').description('只读诊断登录、云端目录和本地归档'))
  .option('--offline', '仅检查本地归档')
  .action(async (flags: { output?: string; offline?: boolean }) => {
    const result = await diagnose(store, flags.output || base, !!flags.output, !!flags.offline);
    outcome(
      json,
      { version, ...result },
      () =>
        result.checks
          .map((c) => [c.name, c.status, c.count, c.code, c.detail].filter((v) => v !== undefined).join('  '))
          .join('\n'),
      !result.healthy,
    );
  });
program
  .command('changes')
  .description('比较云端目录快照，返回本地续查游标')
  .option('--cursor <游标>', '从指定快照续查')
  .option('--since <时间>', '按云端时间筛选，例如 24h')
  .action(async (flags: { cursor?: string; since?: string }) => {
    if (flags.since !== undefined) dateBound(flags.since, false, Date.now());
    if (flags.cursor !== undefined && flags.since !== undefined)
      throw new Fault('USAGE', '--cursor 与 --since 互斥。');
    const result = await store.use((client) =>
      changes(client, { dir: join(store.dir, 'changes'), cursor: flags.cursor, since: flags.since }),
    );
    print(result, () =>
      [
        ...result.items.map((item) => [item.change, item.kind, item.id, item.fields.join(',')].join('  ')),
        '游标 ' + result.cursor,
      ].join('\n'),
    );
  });
const rec = program.command('rec').alias('recording').description('录音机原文件和手机端已有的文字');
function recList(flags: Filters) {
  const filter = makeFilter(flags);
  return store
    .use(async (client) =>
      (await recordings(client))
        .filter(filter.recording)
        .slice(0, filter.limit)
        .map((item) => item.info),
    )
    .then((items) =>
      print(items, () =>
        listing(
          items,
          (r) => `${r.id}  ${date(r.recordedAt)}  ${r.type}  ${r.duration ?? '?'}s  ${line(r.title)}`,
        ),
      ),
    );
}
function recListFlags(cmd: Command) {
  return limitFlag(typeFlag(filterFlags(cmd))).option('--text', '关键词也匹配转写、整理稿和摘要');
}
recListFlags(rec.command('list').description('按录音时间倒序列出，默认所有类型')).action(recList);
recListFlags(rec.command('search <关键词>').description('按关键词搜索录音')).action(
  (query: string, flags: Filters) => recList({ ...flags, query }),
);
typeFlag(filterFlags(rec.command('stats').description('统计录音条数、大小和转写覆盖情况'))).action(
  async (flags: Filters) => {
    const filter = makeFilter(flags);
    const list = await store.use(async (client) => (await recordings(client)).filter(filter.recording));
    print({
      count: list.length,
      bytes: list.reduce((s, r) => s + (r.info.size ?? 0), 0),
      duration: list.reduce((s, r) => s + (r.info.duration ?? 0), 0),
      downloadable: list.filter((r) => r.info.available).length,
      transcripts: list.filter((r) => r.info.hasTranscript).length,
      arrangements: list.filter((r) => r.info.hasArrangement).length,
      summaries: list.filter((r) => r.info.hasSummary).length,
    });
  },
);
rec
  .command('info <id>')
  .description('按 ID 查看录音信息')
  .action(async (id: string) => {
    const item = await store.use(async (client) => select(await recordings(client), [id])[0]!);
    print(item.info);
  });
rec
  .command('transcript <id>')
  .description('读取手机已有的逐段转写、整理稿和摘要，不发起新转写')
  .action(async (id: string) => {
    const item = await store.use(async (client) => select(await recordings(client), [id])[0]!);
    if (!hasText(item)) throw new Fault('NOT_FOUND', '此录音尚无同步到云端的文字。');
    print({ id, title: item.info.title, ...item.transcript }, () => transcriptMarkdown(item));
  });
type Scope = 'rec' | 'text' | 'sync';
const sections: Content[] = ['original', 'arranged', 'summary'];
function choices(scope: Scope): Content[] {
  const allowed: Content[] = ['text', ...sections];
  if (scope !== 'text') allowed.unshift('audio');
  if (scope === 'sync') allowed.push('note');
  return allowed;
}
function contentFlag(command: Command, scope: Scope) {
  return command
    .addOption(new Option('--format <格式>', '录音文字文件格式，默认 markdown').choices(textFormats))
    .option(
      '--content <列表>',
      choices(scope).join(',') + '，逗号多选。text 合并全部文字，默认拉取全部可用内容',
    );
}
function selection(flags: ExportFlags, scope: Scope): Set<Content> {
  const allowed = choices(scope);
  if (flags.format && flags.transcripts === false) throw new Fault('USAGE', '跳过文字时不能选择格式。');
  if (flags.content === undefined)
    return new Set(
      allowed.filter((c) => !sections.includes(c) && (c !== 'text' || flags.transcripts !== false)),
    );
  if (flags.withTranscript || flags.transcripts === false)
    throw new Fault('USAGE', '--content 不能与旧版转写选项混用。');
  const values = new Set<Content>();
  for (const raw of flags.content.split(',')) {
    const part = allowed.find((c) => c === raw.trim());
    if (!part) throw new Fault('USAGE', '内容类型可选 ' + allowed.join(','));
    values.add(part);
  }
  if (values.has('text') && sections.some((c) => values.has(c)))
    throw new Fault('USAGE', 'text 已包含全部文字，请单选 text 或指定分稿。');
  if (flags.format && ![...values].some((value) => value !== 'note' && value !== 'audio'))
    throw new Fault('USAGE', '--format 只适用于录音文字。');
  return values;
}
function recPull(cmd: Command, textOnly: boolean) {
  const configured = typeFlag(pullFlags(filterFlags(cmd)), true);
  const scope = textOnly ? 'text' : 'rec';
  contentFlag(configured, scope);
  if (!textOnly) configured.option('--with-transcript', '同时导出可用的转写 Markdown');
  configured.action(async (flags: ExportFlags) => {
    const filter = makeFilter(flags, 'recorder');
    const parts = selection(flags, scope);
    const report = await store.use(async (client) =>
      pullRecordings(
        client,
        (await recordings(client)).filter(filter.recording),
        options(flags, recDir, filter.limit),
        parts,
      ),
    );
    printReport(json, report);
  });
}
recPull(rec.command('pull').description('增量拉取普通录音的原音和已有文字'), false);
recPull(rec.command('export-text').description('只导出已有录音文字，跳过音频文件'), true);
contentFlag(
  output(rec.command('download <ids...>').description('按 ID 下载原音和已有文字，保留同名文件')),
  'rec',
)
  .option('--with-transcript', '同时导出可用的转写')
  .action(async (ids: string[], flags: ExportFlags) => {
    const parts = selection(flags, 'rec');
    const report = await store.use(async (client) =>
      pullRecordings(
        client,
        select(await recordings(client), ids),
        { ...options(flags, recDir), force: true },
        parts,
      ),
    );
    printReport(json, report);
  });

const note = program.command('note').description('原子笔记和分组');
async function noteList(flags: Filters) {
  const filter = makeFilter(flags);
  const items = await store.use(async (client) =>
    (await notes(client))
      .filter(filter.note)
      .slice(0, filter.limit)
      .map((entry) => entry.info),
  );
  print(items, () =>
    listing(
      items,
      (n) => `${n.id}  ${date(n.updatedAt)}  ${line(n.title) || '无标题'}${n.encrypted ? ' [加密]' : ''}`,
    ),
  );
}
limitFlag(noteFlags(note.command('list').description('按修改时间倒序列出笔记'))).action(noteList);
limitFlag(noteFlags(note.command('search <关键词>').description('匹配标题或云端摘要'))).action(
  (query: string, flags: Filters) => noteList({ ...flags, query }),
);
note
  .command('folders')
  .description('列出分组')
  .action(async () => {
    const result = await store.use(folders);
    print(result, () => listing(result, (f) => f.id + '  ' + line(f.name)));
  });
note
  .command('get <id>')
  .description('读取一篇笔记，默认输出 Markdown')
  .option('--raw', '读取原始正文 HTML')
  .action(async (id: string, flags: { raw?: boolean }) => {
    const result = await store.use(async (client) => {
      const entry = select(await notes(client), [id])[0]!;
      const doc = await readNote(client, entry);
      const attachments = doc.resources.map((r) => ({
        id: r.id,
        name: r.name,
        mime: r.mime,
        size: r.ref.bytes,
      }));
      return { ...entry.info, attachments, ...(flags.raw ? { html: doc.html } : markdown(doc)) };
    });
    print(result, () => ('html' in result ? result.html : result.markdown));
  });
pullFlags(
  noteFlags(note.command('export [ids...]').alias('pull').description('增量导出 Markdown 和附件，默认全部')),
).action(async (ids: string[], flags: ExportFlags) => {
  const filter = makeFilter(flags);
  const result = await store.use(async (client) => {
    const list = await notes(client);
    const chosen = (ids?.length ? select(list, ids) : list).filter(filter.note);
    return pullNotes(client, chosen, options(flags, noteDir, filter.limit));
  });
  printReport(json, result);
});

contentFlag(
  typeFlag(
    pullFlags(filterFlags(program.command('sync').description('增量拉取普通录音、已有文字和原子笔记'))),
    true,
  ),
  'sync',
)
  .option('--no-transcripts', '跳过录音文字')
  .action(async (flags: ExportFlags) => {
    const filter = makeFilter(flags, 'recorder');
    const parts = selection(flags, 'sync');
    printReport(
      json,
      await store.use((client) => sync(client, options(flags, base, filter.limit), filter, parts)),
    );
  });
typeFlag(
  output(program.command('inbox').description('离线校验并列出可处理的笔记和录音，同一录音优先文字')),
  true,
).action(async (flags: ExportFlags) => {
  const result = await inbox(flags.output || base, flags.type);
  outcome(
    json,
    result,
    () =>
      [
        ...result.items.flatMap((item) => [
          item.kind + '  ' + line(item.file),
          ...item.warnings.map((w) => '  提示 ' + line(w)),
        ]),
        ...result.issues.map((i) => i.reason + '  ' + line(i.file)),
        '可处理 ' + result.items.length + ' 项，校验异常 ' + result.issues.length + ' 个文件。',
      ].join('\n'),
    !!result.issues.length,
  );
});
output(program.command('files').description('离线列出最新本地文件，供 Agent 重新取用')).action(
  async (flags: ExportFlags) => {
    const dirs = await localDirs(flags.output || base);
    const files = (await Promise.all(dirs.map(localFiles))).flat();
    print(files, () => listing(files, (f) => `${f.kind}  ${f.present ? '' : '[缺失] '}${line(f.file)}`));
  },
);
output(program.command('verify').description('离线核对本地文件大小和 SHA-256')).action(
  async (flags: ExportFlags) => {
    const dirs = await localDirs(flags.output || base);
    const results = await Promise.all(dirs.map(verify));
    const checked = results.reduce((sum, r) => sum + r.checked, 0);
    const issues = results.flatMap((r) => r.issues);
    outcome(
      json,
      { checked, valid: checked - issues.length, issues },
      () =>
        [
          `已校验 ${checked} 个文件，${issues.length} 个缺失或已更改。`,
          ...issues.map((i) => i.reason + '  ' + line(i.file)),
        ].join('\n'),
      !!issues.length,
    );
  },
);

for (const [group, kind, dir] of [
  [rec, 'recording', recDir],
  [note, 'note', noteDir],
] as const) {
  group
    .command('trash')
    .description('列出云端回收站')
    .action(async () => {
      const items = await store.use((client) => trashList(client, kind));
      print(items, () => listing(items, (i) => i.id + '  ' + line(i.title)));
    });
  for (const restore of [false, true]) {
    const action = restore ? 'restore' : 'delete';
    const label = restore ? '恢复' : '移入回收站';
    const command = group
      .command(action + ' <ids...>')
      .description(label + '，默认预演，执行后会影响其他同步设备')
      .option('--dry-run', '仅预演，不修改云端')
      .option('--confirm <确认码>', '使用本次预演返回的确认码执行');
    if (!restore)
      command.option('-o, --output <目录>', '已归档的' + (kind === 'note' ? '笔记' : '录音') + '子目录');
    if (!restore && kind === 'recording')
      command.addOption(
        new Option(
          '--require <校验>',
          'full 完整归档（默认），original 仅要求最新转写原文。整条录音移入回收站',
        ).choices(['full', 'original']),
      );
    command.action(
      async (
        ids: string[],
        flags: { require?: string; output?: string; dryRun?: boolean; confirm?: string },
      ) => {
        const report = await store.use((client) =>
          recycle(client, kind, restore, ids, {
            dir: flags.output || dir,
            require: flags.require,
            dryRun: flags.dryRun,
            confirm: flags.confirm,
          }),
        );
        outcome(
          json,
          report,
          () =>
            [
              (report.dryRun ? '预演，未修改云端。计划' : '已确认') +
                label +
                ' ' +
                report.items.length +
                ' 项。',
              ...(flags.require === 'original' ? ['仅核验原文，整条录音（含原音）将移入回收站。'] : []),
              ...report.items.map((i) => i.id + '  ' + line(i.title)),
              ...(report.failed ?? []).map((i) => i.id + '  ' + i.error),
              ...(report.dryRun
                ? [
                    '将影响其他同步设备。核对后去掉 --dry-run，在同一命令末尾加 --confirm ' +
                      report.confirmation,
                  ]
                : []),
            ].join('\n'),
          !!report.failed?.length,
        );
      },
    );
  }
}

try {
  if (process.argv.length === 2) program.outputHelp();
  else await program.parseAsync(process.argv);
} catch (error) {
  if (!(error instanceof CommanderError && error.exitCode === 0)) {
    const result =
      error instanceof CommanderError
        ? { code: 'USAGE', error: '参数不正确，请运行 vivocloud --help 或子命令 --help。' }
        : failure(error);
    if (json) process.stdout.write(JSON.stringify({ ok: false, ...result }) + '\n');
    else process.stderr.write(`[${result.code}] ${result.error}\n`);
    process.exitCode = 1;
  }
}
