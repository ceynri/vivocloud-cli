# 接入本地 Agent

`sync` 跟踪云端版本和文件落盘进度。下游要自行记录处理进度。举例来说，文件已保存、会议纪要尚未生成时进程退出，下一次 `sync` 很可能返回零新增。用 `inbox` 可以重新找到这份转写。

## 选择输入

- 文字工作流用 `vivocloud sync --content note,text --json`，完整归档用 `vivocloud sync --json`，解析 `data.pulled` 和 `data.transcripts`。音频和文字可能分批抵达。若要优先处理现成文字，先按录音 ID 合并两组结果，再检查以前的处理记录。
- 首次接入或漏跑用 `vivocloud inbox --json`。它离线核对主文件和附件，仅返回校验通过的资料。同一录音优先选文字，原音损坏时仍可处理健康的转写。仅有摘要的文件也算文字，引用前请检查原文是否存在。
- 需要所有原件时用 `files` 定位，`verify` 核对。`inbox` 和 `sync` 默认只涉及普通录音和笔记，`files` 与 `verify` 检查指定目录的所有类型。完整的命令选择和异常处理见[归档与恢复](../skills/vivocloud/references/ingest.md)。

## 为下游生成 JSON Lines

把以下示例保存为 `queue.mjs`，将 `VIVOCLOUD_CLI` 设为 [README](../README.md) 中打印的绝对路径。执行 `node queue.mjs` 使用默认归档，也可传 `node queue.mjs "/路径/到归档"`。每行是一份候选。示例不访问云端、不调用转写服务，也不写入完成记录。

```js
import { spawnSync } from 'node:child_process';

const cli = process.env.VIVOCLOUD_CLI;
if (!cli) throw new Error('请先设置 VIVOCLOUD_CLI');
const args = [cli, 'inbox', '--json'];
if (process.argv[2]) args.push('-o', process.argv[2]);
const result = spawnSync(process.execPath, args, {
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
if (result.error) throw result.error;
if (result.signal) throw new Error('CLI interrupted');
const reply = JSON.parse(result.stdout);
if (!reply.ok) {
  console.error(reply.code, reply.error);
  process.exitCode = 1;
} else {
  for (const item of reply.data.items) {
    const { kind, id, contentSha256, file, assets, warnings } = item;
    const key = [kind, id, contentSha256];
    console.log(JSON.stringify({ key, file, assets, warnings }));
  }
  for (const issue of reply.data.issues) console.error(issue.key, issue.reason);
  process.exitCode = result.status;
}
```

1. 为每个账号使用独立归档和处理记录。若已有成功记录包含同一个 `key` 就跳过。`contentSha256` 覆盖主文件和附件，无附件时等于主文件的 `sha256`。同一笔记的附件变化也能触发重新处理。
2. 下游将 `file` 作为路径参数读取，笔记使用 `assets` 和 `warnings` 了解附件及转换损失。不要把文件名或正文拼入 shell 命令。只在结果保存成功后才登记 `key`。
3. 文字比音频晚到时，用录音 ID 将新结果关联到已有记录。`note` 和录音可能同 ID，应分别存放。重新生成清单时，已完成的项目仍在候选中。

## 结果判定

| 退出码 | JSON | 处理 |
| --- | --- | --- |
| 0 | `ok: true` | 读取结果和文件级提示，空数组也可能是正常结果 |
| 1 | `ok: false` | 检查 `code` 和 `error`，登录失效时由本人交互扫码 |
| 2 | `ok: true` | 保留成功项并上报异常。导出看 `data.failed`，离线校验和收件看 `data.issues` |

`issues[].key` 为 `kind:id`，用于查找异常条目，与示例中的完成记录键用途不同。避免将整份输出写入公共日志。

## 时间和引用

`recordedAt`、`createdAt`、`updatedAt` 都是毫秒时间戳。录音时长 `duration` 按秒表示。`timeSource` 优先取创建时间 `created`，其次取经过时长和文件修改时间交叉核对的 `originTitle`。如退回 `added`、`modified`、`sync`，时间可能晚于实际录制。`unknown` 表示缺少时间。

`rec transcript` 中的 `startMs` 和 `endMs` 相对于录音起点。逐字引用、整理稿和摘要的区别见[录音机指南](../skills/vivocloud/references/recording.md)。笔记正文与附件的处理见[原子笔记指南](../skills/vivocloud/references/note.md)。
