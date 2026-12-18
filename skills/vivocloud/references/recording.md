# 录音机

## 确认内容是否可用

`rec info "$ID" --json` 的 `available`、`hasTranscript`、`hasArrangement`、`hasSummary` 分别表示原音、原文、整理稿和摘要当前是否可读。缺项可能尚未同步，也可能从未生成。按调用方指定的内容和格式导出，缺稿时报告缺口。是否换稿、补原音或使用本地识别由调用方决定。

## 选择导出格式

`rec pull`、`rec download`、`rec export-text`、`sync` 的 `--format` 只作用于录音文字。用 `--json` 读回执的 `kind`、`format`、`file` 和 `warnings`。同一条录音可有多种格式，按所需格式取用，避免重复消费。

- `markdown` 为默认，保留原有归档兼容性。`txt` 为纯文本。
- `json` 每文件一个对象，有 id、title、kind 与所选 segments、arranged、summary。`jsonl` 每行一个片段或一条摘要，用 section 区分 original、arranged、summary。
- `srt` 和 `vtt` 需要有效起止时间。合稿生成一条字幕轨，有原文时取原文，只有整理稿时取整理稿。导出指定轨用 `--content original` 或 `--content arranged`。部分片段无时间时检查警告。仅有摘要或完全没有有效时间区间会报 `UNSUPPORTED`。

## 找到提过某个词的原话

例子是「过去七天哪次提到了复盘，原话是什么」。先查文字，标题可能只有日期。

```sh
vivocloud rec search "复盘" --text --type recorder --since 7d --json
```

1. 在 `data[]` 看候选的 `id`、`title`、`recordedAt`、`duration` 和 `type`。同名按 ID 区分。要找上个自然周就给出上周一和周日的具体日期，`--since 7d` 表示过去 168 小时。`--until YYYY-MM-DD` 包含当地当天。
2. 用返回的真实 ID 代入 `ID`。搜索结果只列录音，关键词也可能只出现在整理稿或摘要里。逐条读候选文字，核对相邻片段，避免断章取义。
3. 只在 `data.segments[].text` 中找到依据时引用手机转写原文。给出标题、录音 ID 和起点偏移。例子中 `startMs=83400` 可标为 `[00:01:23]`。没给位置就省略时间。若只在摘要命中，标注「手机摘要提到，转写原文未找到」，不能补写引号里的话。

```sh
vivocloud rec transcript "$ID" --json
```

| 返回值 | 用法 |
| --- | --- |
| `segments[]` | 手机转写片段。`startMs`、`endMs` 为相对录音起点的毫秒数。`speaker` 缺失时不猜身份，`background` 保留来源标记 |
| `arranged[]` | 手机整理稿，可以提炼事项。不能作为逐字引语 |
| `summary` | 手机摘要。与 Agent 自己归纳的结论分开标注 |

需要核对原音才下载。机器转写可能听错。`NOT_FOUND` 时用 `rec info` 核对 ID、`available`、`hasTranscript`、`hasArrangement` 和 `hasSummary`。原音可用性与文字可用性相互独立。没有文字时说明缺口，按任务取原音，不自动上传给转写服务。

## 没有关键词或结果为空

```sh
vivocloud rec list --type recorder --limit 10 --json
vivocloud rec stats --type recorder --since 7d --json
vivocloud rec info "$ID" --json
```

- `list`、`search`、`stats` 默认覆盖所有可见类型。`--type phonecall` 是通话，`--type app` 是应用，`unknown` 表示无法分类。可用逗号组合。指定 ID 的命令不再按类型过滤。
- `recordedAt` 是毫秒时间戳，`duration` 是秒。`timeSource` 为 `created` 或 `originTitle` 时优先用作开始时间。`added`、`modified`、`sync` 只适合粗略定位。`unknown` 在有时间筛选时会漏掉。
- 搜不到可能源于缺少转写、时间回退或手机还没同步。必要时在用户指定范围内按日期找候选。不要把「没搜到」解释成「没有说过」。

## 取原件、只收文字或两者都要

按需要选一条。指定归档根目录时，录音命令的 `-o` 指向其 `recordings` 子目录。

```sh
vivocloud rec download "$ID" --content audio --json
vivocloud rec export-text --since 7d --type recorder --json
vivocloud rec pull --type recorder --limit 10 --content original,arranged --json
```

- `download` 可以给多个 ID。它重新获取指定内容。定期接收用 `pull`。两者默认取原音和全部文字。只收一份合稿用 `--content text`，需要独立文件时从 `original,arranged,summary` 逗号多选，缺哪份跳过哪份。
- `export-text` 只写有现成文字的 Markdown，可能只有摘要。取 `data.pulled[].file`。只有联合导出时文字才在 `data.transcripts[]`。用 `kind` 和 `id` 关联，不按数组位置配对。
- 原音失败也要检查文字结果。已有文件被搬走、需恢复历史任务或校验文件时，见[归档与恢复](ingest.md)。
