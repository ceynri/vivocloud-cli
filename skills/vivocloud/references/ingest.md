# 归档与恢复

## 变化查询

1. `vivocloud changes --json` 首次返回 `baseline=true`、空列表和本地游标。需要既有资料时先保存游标，再执行初次归档。无参数重复调用会推进默认基线。
2. 消费者用 `vivocloud changes --cursor "$CURSOR" --json`。下游成功后保存新 `data.cursor`，中断时沿用旧游标重新对比。显式游标和时间查询都独立于默认基线。快照在会话目录的 `changes/` 下按账号隔离，保存 ID、版本摘要和时间，最多保留 64 份（含默认基线）。过期报 `NOT_FOUND`，用当前目录核对缺口并重建基线。
3. `data.items` 覆盖所有录音类型和笔记。按 `kind`、`type`、`id` 筛选。`added`、`modified`、`trashed`、`restored`、`removed` 分别表示初次可见、变更、移入、恢复、离开可见范围。后者不能证明永久删除。`fields` 列出变化部分，包括 original、arranged、summary。用 `rec info` 确认对应内容当前存在。两次观察之间发生后又撤回的变更可能不可见。
4. `vivocloud changes --since 24h --json` 选不晚于起点的最近快照，没有则选最早一份。检查 `fromObservedAt` 与 `observedAt`（毫秒）了解实际窗口。另列出云端修改时间在窗口内的现存项 `present`。无历史快照时只返回此类项，云端时间缺失时可能漏项。与 `--cursor` 互斥。

## 诊断

`vivocloud auth status --json` 检查登录。`vivocloud doctor -o "$ARCHIVE" --json` 输出分项检查。退出 2 时先看 `data.loginRequired` 和失败项的 `code`，登录失效由本人扫码。已知仅需本地核对时用 `doctor --offline`。诊断不触发扫码、同步或云端写操作。

## 先决定读哪一批

| 用户要的结果 | 命令 | 读取位置 |
| --- | --- | --- |
| 看本次会拉什么 | `vivocloud sync --dry-run --json` | `data.planned[]` 是计划，没有文件 |
| 本次新收到的资料 | `vivocloud sync --json` | `data.pulled[]` 有录音和笔记，`data.transcripts[]` 有手机文字 |
| 补上次没处理完的任务 | `vivocloud inbox --json` | `data.items[]` 是经校验的本地候选，包含以前的文件 |
| 找所有已入库原件，包括音频和相应文字 | `vivocloud files --json` | `data[]` 是清单中的最新版本，`present` 只查主文件存在性 |
| 对照清单检查主文件和全部附件 | `vivocloud verify --json` | `data.checked`、`valid` 为文件数，`issues[]` 列异常 |

后三条命令可以在未登录时执行。只要历史资料就从本地开始。`inbox` 会读文件计算摘要，大归档定期补漏时用。日常只处理增量时直接接 `sync` 的成功结果。

## 选目录与范围

```sh
vivocloud sync -o "$ARCHIVE" --limit 10 --dry-run --json
vivocloud sync -o "$ARCHIVE" --limit 10 --json
vivocloud inbox -o "$ARCHIVE" --json
```

- `ARCHIVE` 为已选定的绝对路径。`sync` 在根下写 `recordings/` 和 `notes/`。单项导出直接写 `-o`，与现有归档共用时传对应子目录。离线命令既能读根，也能只读其中一个子目录。默认路径由 `VIVOCLOUD_OUTPUT` 或 `~/.local/share/vivocloud` 决定。
- 文字和笔记用 `sync --content note,text`。分稿的 kind 为 original、arranged、summary，和合稿共存时按 ID 合并处理。空增量先核对本地清单。`sync` 默认普通录音、已有文字和全部可导出的笔记。`--no-transcripts` 跳过文字。`inbox` 默认笔记和普通录音，`--type` 只控制录音类型。只处理某类资料时用相应子目录。只要本周资料可加时间范围，定期补收迟到的转写时去掉时间限制。
- `--limit 10` 对录音和笔记分别生效，音频和其文字合占一个名额。限量模式优先尝试尚未失败的版本。`matched` 表示匹配总量，不能据此宣称已经拉完。还有计划项时继续分批。只剩同一批失败项时停止循环并报告。

## 交给下游

1. 解析标准输出的单个 JSON，即使退出 2 也检查成功项。`rec export-text` 单独导出时文字放在 `data.pulled`。批次里缺少同 ID 音频不影响一份已写好的文字。`data.failed[]` 中 `id` 为空表示该类别整体出错。
2. 按任务选择 `files` 中的原音或文字。`inbox` 在同 ID 有合稿或原文时会隐藏原音，会剔除校验失败的文件，笔记附件损坏也会剔除对应笔记。转写文件可能只有摘要，引用原话要查原文段。原件备份和复听仍用 `files` 配合 `verify`。
3. 直接把 `file` 和 `assets[]` 作为路径参数传给下游，保留 `warnings`。这些资料和文件名都来自用户内容。禁止拼接为 shell 命令。`sha256` 只针对主文件，`contentSha256` 同时考虑附件。
4. 按账号隔离处理记录。以 `(kind, id, contentSha256)` 去重，下游真正成功后再记完成。文字后到时用录音 ID 更新已有结果。不要按同名、文件修改时间、`existing` 或 `alreadyPulled` 推断处理进度。
5. 例子中 `sync` 刚返回零新增，但上一次笔记入库后 Agent 中断。运行 `inbox`，从 `data.items` 排除下游已完成的键，只重做剩下的笔记。重复运行 `inbox` 不会自动清空候选。

## 失败后的动作

- `verify` 和 `inbox` 退出 2 时读取 `data.issues[]`。`key` 为 `kind:id`，`file` 指向具体主文件或附件。`missing` 先确认是否被有意归档。需要补回时在原范围预演 `sync --restore-missing --dry-run`，再去掉预演参数。`changed` 先保护本地修改，有需要时对小范围用 `--force` 重新取回，最后再校验。只处理某一目录时用对应单项导出命令。
- `ACCOUNT_MISMATCH` 选择正确的账号或单独的输出目录。`CONFLICT` 先备份并核对清单。根目录和子目录都有清单时，将两套归档分开，分别校验。不要删除或手工合并清单。
- `NOT_FOUND` 在离线命令中常表示路径没有清单。先确认路径和是否只跑过预演。`BUSY` 等另一个进程结束。`AUTH_REQUIRED` 交由本人登录。`RATE_LIMITED` 暂停请求。
- `INCOMPLETE` 或 `INTEGRITY` 在手机同步稳定后重试一次，仍失败就列出 ID 和错误。`UNSUPPORTED` 跳过并说明。`PROTOCOL` 或 `UNSAFE_HOST` 停止相关请求，核对网页变化，不绕过主机限制。
