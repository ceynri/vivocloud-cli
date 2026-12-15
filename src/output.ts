import type { Report } from './pull.js';

export function line(value: string) {
  return value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
}
export function outcome(json: boolean, data: unknown, display: () => string, partial = false) {
  if (json) process.stdout.write(JSON.stringify({ ok: true, data }) + '\n');
  else {
    const formatted = display().replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
    process.stdout.write(formatted.trimEnd() + '\n');
  }
  if (partial) process.exitCode = 2;
}
export function printReport(json: boolean, report: Report) {
  outcome(
    json,
    report,
    () => {
      const rows = [
        report.dryRun ? '预演，不写入文件' : '写入 ' + line(report.outputDir),
        ...report.planned.map((p) => `计划 ${p.kind}  ${line(p.title) || p.id}`),
        ...[...report.pulled, ...report.transcripts].flatMap((p) => [
          line(p.file),
          ...p.warnings.map((w) => '  提示 ' + w),
        ]),
        ...report.failed.map((f) => `失败 ${f.kind} ${f.id} [${f.code}] ${f.error}`),
        `匹配 ${report.matched} 项，已拉取 ${report.alreadyPulled} 项，本次${report.dryRun ? '计划' : '完成'} ${report.dryRun ? report.planned.length : report.pulled.length + report.transcripts.length} 个文件，失败 ${report.failed.length} 项。`,
      ];
      return rows.join('\n');
    },
    !!report.failed.length,
  );
}
export function date(value: number | null) {
  return value == null ? '-' : new Date(value).toLocaleString('zh-CN', { hour12: false });
}
export function listing<T>(data: T[], render: (item: T) => string) {
  return data.map(render).join('\n') || '没有匹配的条目。';
}
