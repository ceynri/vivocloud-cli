# 原子笔记

## 找一篇笔记或一段正文

```sh
vivocloud note folders --json
vivocloud note search "复盘" --folder "工作" --json
vivocloud note list --folder "工作" --since 30d --json
```

- `search` 只匹配标题与云端摘要。关键词只在正文时可能返回空数组。对限定分组和时间的候选逐篇 `get` 再查正文。候选过多时分批处理，明确报告已查范围。不要把截断的列表当作全量检索。
- `folders` 返回 `id`、`name`、`parentId`。`--folder` 精确匹配分组名或 ID。同名时先核对父分组再用 ID。不会自动包含子分组。`--since` 和 `--until` 按修改时间生效，纯日期的结束日含当天。
- 看 `data[]` 的 `id`、`title`、`folder`、`updatedAt`、`encrypted`、`supported`。同名或无标题时用分组、修改时间和正文确认。将实际 ID 赋给 `ID`。有多篇都符合时给出候选，别擅自认定最新一篇就是目标。

```sh
vivocloud note get "$ID" --json
vivocloud note get "$ID" --raw --json
```

正文读 `data.markdown`。引用时给标题、ID 和对应小节。提取待办时保留完成状态，不从段落猜测已完成。需要对照样式或内容缺失时检查 `data.warnings`，再用 `--raw` 读 `data.html`，按文本处理，避免执行脚本或打开外链。两种查询的 `data.attachments[]` 都只提供附件信息。

### 只记得正文，没有分组和日期

例如找含「周五前给出方案」的一篇笔记。先用 `vivocloud note search "周五前给出方案" --json`。没有命中时按下面的顺序查。

1. 已有归档时，先用 `vivocloud inbox -o "$ARCHIVE/notes" --json`，在 `data.items` 的 `file` 中搜索原句，避免搜进同目录的旧副本。未命中时说明本地覆盖范围。
2. 需要查云端时，运行 `vivocloud note list --json`，从 `data[]` 取 `supported=true` 且未加密的候选。按修改时间分批取 ID，依次执行 `vivocloud note get "$ID" --json`，比对 `data.markdown`。`--limit` 只保留前几项，重复运行不会翻页。
3. 只找一篇且正文足以确认时即可交付。要找全部命中时遍历剩下的候选，记录未能核对的数量和原因。只读正文不需要下载附件。

## 把正文和附件一起交付

以下例子导出选定笔记并验证本地笔记目录。`ARCHIVE` 是用户选定的归档根目录。用默认目录时将两条命令的 `-o` 一起去掉，默认校验会覆盖整个归档。

```sh
vivocloud note export "$ID" -o "$ARCHIVE/notes" --json
vivocloud verify -o "$ARCHIVE/notes" --json
```

- 对多篇传多个 ID。按分组归档时省略 ID，先用 `vivocloud note export --folder "工作" --dry-run --json` 核对范围，再去掉 `--dry-run`。指定 ID 和筛选条件会取交集。
- `data.pulled[].file` 是 Markdown 绝对路径，`assets[]` 是附件绝对路径。正文用相对链接，交付时保留同层 `assets/` 的相对结构。查看 `warnings` 是否省略外部媒体、专有内容或待办状态。校验通过只代表已保存的文件完整。
- 如果 `pulled` 为空，先看 `failed` 和 `alreadyPulled`。已导出时按 `kind=note` 和 ID 在 `vivocloud inbox -o "$ARCHIVE/notes" --json` 的 `data.items` 中找。只查 `files` 的 `present` 会遗漏附件损坏。
- 加密或不支持的笔记标为未导出。遇到 `INCOMPLETE` 时等待手机同步稳定后重试。缺附件、变更冲突和混用目录按[归档与恢复](ingest.md)处理。
