# vivocloud

把 vivo 录音机的原音、手机已有的转写和原子笔记拉到本地，交给脚本或 Agent 处理。**只在扫码登录时打开 Chrome**，之后直接走 HTTPS。无需安装 vivo 办公套件，也没有常驻服务。

适配中国大陆账号的 [vivo 办公套件网页版](https://pc.vivo.com.cn/suite)。先在手机上开启对应的云同步，确认网页版能看到资料。`sync` 单向导出，不会把电脑上的修改或删除同步到手机。移入和恢复云端回收站需要单独确认。

## 第一次使用

需要 Node.js 22.14 或更高版本，登录时需要 Chrome 或 Chromium。以下示例适用于 macOS 和 Linux。

**从 npm 安装**到项目，可用 `pnpm exec vivocloud` 执行各命令。若使用本地安装包，把包名换成安装包的绝对路径。

```sh
pnpm add --save-exact vivocloud-cli
export VIVOCLOUD_ROOT="$PWD/node_modules/vivocloud-cli"
```

**使用源码**时，在项目根目录构建。

```sh
pnpm install --frozen-lockfile
pnpm build
export VIVOCLOUD_ROOT="$PWD"
```

两种方式任选其一，然后在同一个终端继续。`vivocloud` 函数仅供当前 shell 简写。新终端或定时任务可直接用下面打印的绝对路径。

```sh
export VIVOCLOUD_CLI="$VIVOCLOUD_ROOT/dist/cli.js"
printf '%s\n' "$VIVOCLOUD_CLI" "$VIVOCLOUD_ROOT/skills/vivocloud/SKILL.md"
vivocloud() { node "$VIVOCLOUD_CLI" "$@"; }
vivocloud --version
vivocloud login
vivocloud status
vivocloud sync --dry-run
```

用手机「设置 → vivo 账号」扫描官方网页二维码并确认。已有有效会话可跳过 `login`。预演会列出计划，第一次正式同步会接收全部普通录音、已有文字和可导出的原子笔记。想先试小批量，可在两条 `sync` 命令都加 `--limit 1`。

确认范围后再运行以下命令。

```sh
vivocloud sync
vivocloud verify
```

成功时 `verify` 应报告 0 个异常。紧接着再跑 `sync --dry-run`，若云端没变化且上次已全部完成，应为 0 个计划文件。

## 给 Agent 用

将上面打印的 `SKILL.md` 路径交给 Agent，或将其所在的整个 `skills/vivocloud/` 目录作为本地 Skill 加载，保留 `references/`。随包使用时，Agent 可以从 Skill 的位置找到同一版本的 CLI。如果单独复制 Skill，请在 Agent 运行环境中将 `VIVOCLOUD_CLI` 设为刚才打印的绝对路径。升级时同时更新 CLI 和 Skill。

可以直接让 Agent 读[操作入口](skills/vivocloud/SKILL.md)后尝试以下任务。

- 「找过去七天普通录音里提到复盘的原话，给出录音标题和时间点。」见[录音机指南](skills/vivocloud/references/recording.md)。
- 「把工作分组里关于项目计划的原子笔记导出为 Markdown，核对图片和附件。」见[笔记指南](skills/vivocloud/references/note.md)。
- 「昨天同步后整理任务中断了，只用本地文件补处理，优先使用手机转写。」见[归档与恢复](skills/vivocloud/references/ingest.md)。

| 使用时机 | 命令 | 从 JSON 里取什么 |
| --- | --- | --- |
| 日常接收增量 | `vivocloud sync --json` | `data.pulled` 是原音和笔记，`data.transcripts` 是录音文字 |
| 上次处理被中断 | `vivocloud inbox --json` | `data.items` 是已校验的本地候选，同一录音优先文字 |
| 需要所有原件路径 | `vivocloud files --json` | `data[]` 含各条目最新本地版本，`present` 只查主文件是否存在 |
| 检查整个归档 | `vivocloud verify --json` | `data.issues` 列出缺失或已变更的主文件和附件 |

后面三条命令可离线使用。`inbox` 每次返回当前候选，包含已处理过的材料。下游按账号和 `(kind, id, contentSha256)` 记完成状态。CLI 仅记录哪些文件已保存。**退出码 2 也要读取成功结果**。完整示例见 [Agent 调用约定](docs/agent.md)。

## 变化查询与诊断

```sh
vivocloud changes --json
vivocloud changes --cursor "$CURSOR" --json
vivocloud changes --since 24h --json
vivocloud auth status
vivocloud doctor --json
vivocloud doctor --offline -o ./archive
```

首次无参数查询建立基线，后续返回上次成功查询以来的目录差异。脚本将上次处理成功的 `data.cursor` 传给下一次查询。查询覆盖所有录音类型、笔记及两个回收站，读取目录和云端已有文字，不下载原音。时间窗口按保留快照近似比较，查看 `fromObservedAt` 确认实际起点。详见[游标和结果判读](skills/vivocloud/references/ingest.md)。

`doctor` 只读检查在线会话、录音目录、笔记目录和回收站，校验默认归档或 `-o` 指定的资料。默认目录未初始化时跳过归档。离线模式只检查归档。报告给出状态、计数和错误码，省略标题、正文、账号和文件名。检查失败退出 2，自动化读取 `data.healthy` 与 `data.checks`。现场排查见[验证说明](docs/verification.md)。

## 录音机

| 任务 | 命令 |
| --- | --- |
| 看最近的普通录音和文字覆盖情况 | `vivocloud rec list --type recorder --limit 10`、`vivocloud rec stats --type recorder` |
| 搜标题和手机已有的文字 | `vivocloud rec search "复盘" --text --since 7d --type recorder --json` |
| 核对单条详情、逐段转写、整理稿和摘要 | `vivocloud rec info <id> --json`、`vivocloud rec transcript <id> --json` |
| 指定一条或多条，重新获取原音及文字 | `vivocloud rec download <id>` |
| 增量下载普通录音原文件 | `vivocloud rec pull --content audio -o ./archive/recordings` |
| 只导出已有文字，文件在 `data.pulled` | `vivocloud rec export-text --json` |

### 按内容选择

`--type` 筛选录音来源，`--content` 用逗号多选要保存的内容。省略时 `rec pull` 和 `rec download` 取原音和全部已有文字，`sync` 还取笔记。只要原音的旧脚本请显式加 `--content audio`。旧选项 `--with-transcript` 和 `--no-transcripts` 仍可单独使用。

| 内容 | 输出 |
| --- | --- |
| `audio` | 原音 |
| `text` | 所有已有文字合成一份 Markdown，沿用原来的 `transcript` 归档 |
| `original,arranged,summary` | 原文、整理稿、摘要，按所选类型分别保存与增量跟踪，可任选组合 |
| `note` | 原子笔记和附件，仅用于 `sync` |

```sh
vivocloud sync --content note,text --json
vivocloud rec pull --content original,arranged --json
vivocloud rec download "$ID" --content audio --json
```

`text` 与分稿互斥。未生成的文字跳过，缺稿不触发音频下载或新转写。用 `rec list --type recorder --json` 查看文字覆盖。录音命令仅取文字时读 `data.pulled`，同时选择原音或使用 `sync` 时文字在 `data.transcripts`。同一录音的所有选项合占一个限额。分稿与合稿可以共存，消费时按 ID 归组。

`list`、`stats`、`search` 默认包括全部可见类型。`sync`、`inbox`、`rec pull` 和 `rec export-text` 默认只选 `recorder` 普通录音。通话用 `phonecall`，应用录音用 `app`，未分类用 `unknown`，多种类型用逗号连接。`--type all` 才在批量任务中选全部类型。指定 ID 时直接按 ID 处理。

### 录音文字文件格式

```sh
vivocloud rec export-text --format jsonl --json
vivocloud rec download "$ID" --content original --format srt
vivocloud sync --content note,text --format json
```

`--format` 指定落盘的录音文字格式，`--json` 控制命令回执。默认 `markdown`，另有 `json`、`jsonl`、`txt`、`srt`、`vtt`。原子笔记仍导出 Markdown 与附件。每种格式独立跟踪，切换格式会新增文件。归档写入新格式后，旧版 CLI 可能无法读取该目录。字幕时间要求和字段说明见[录音机指南](skills/vivocloud/references/recording.md)。

## 原子笔记

| 任务 | 命令 |
| --- | --- |
| 看分组和最近修改的笔记 | `vivocloud note folders`、`vivocloud note list --since 7d` |
| 查标题或云端摘要 | `vivocloud note search "计划" --folder "工作" --json` |
| 读取 Markdown 或原始 HTML | `vivocloud note get <id>`、`vivocloud note get <id> --raw` |
| 指定笔记导出正文与附件 | `vivocloud note export <id> -o ./archive/notes --json` |
| 按分组增量导出 | `vivocloud note export --folder "工作" -o ./archive/notes --json` |

`note search` 不检索全部正文。正文关键词需要在限定范围内读取 `note get`，或搜索本地导出的 Markdown。`note get` 只列附件信息，`note export` 才会保存附件。普通富文本支持常见标题、列表、待办、表格与可识别的媒体。加密笔记、手写或专有格式可能无法导出，外部媒体不会自动抓取。查看 `warnings` 和 `failed` 了解缺失内容。

## 归档与恢复

`sync -o` 指向归档根目录。单项命令的 `-o` 直接指向相应子目录。**共用归档时保持这两个层级**，混用会返回 `CONFLICT`。以下三条命令可以配合使用。

```sh
vivocloud sync -o ./archive
vivocloud rec pull -o ./archive/recordings
vivocloud note export -o ./archive/notes
```

```text
archive/
├── recordings/    原音和 *.transcript.md
└── notes/         Markdown 和 assets/ 附件
```

- 两个子目录各自有 `.vivocloud-state.json`，记录账号指纹、云端版本和文件摘要。移动目录时连同隐藏清单一起保留。不同账号分目录存放。目录需支持硬链接。
- `--since` 和 `--until` 按录音时间或笔记修改时间筛选。只填日期时按系统时区计算，结束日含当天。`--limit` 对录音、笔记分别计数。音频和对应文字合占一个名额。
- 每次重新查云端目录，已保存版本通常跳过。转写后到可单独拉取，长期接收可省略时间条件。`sync --no-transcripts` 跳过文字。云端资料删除后本地副本保留。
- 文件搬走后默认跳过。需要补缺时用 `--restore-missing`。内容被改动时先保护本地修改，再按需用 `--force`。重名时复用相同文件或另存新文件。中断后保留已完成项，未完成的单个文件从头下载。

## 消费后清理云端

`rec` 和 `note` 都提供 `trash`（查看回收站）、`delete`（移入）和 `restore`（恢复）。**这些变更可能同步到手机及其他设备。** 属于实验功能，请先用可丢弃的测试资料验证移入、恢复和手机联动。普通同步从不自动清理。CLI 没有永久删除、清空或按名称删除命令。

```sh
vivocloud rec list --type recorder --json
vivocloud rec delete "$ID" --dry-run --json
# 核对预演的 ID、标题和下游处理结果后，把 data.confirmation 赋给 CODE
vivocloud rec delete "$ID" --confirm "$CODE" --json
vivocloud rec trash --json
vivocloud rec restore "$ID" --dry-run --json
# 需要恢复时，用这次恢复预演给出的新确认码
vivocloud rec restore "$ID" --confirm "$RESTORE_CODE" --json
```

将 `rec` 换成 `note` 即可处理笔记。可以指定多个 ID。自定义归档时，`delete -o` 传对应的 `recordings` 或 `notes` 子目录。预演和执行都会检查当前账号、版本、主文件以及已有转写或附件。转写未导出、文件被移走、笔记转换有警告等情况会阻止清理。请在下游处理完成且本地副本还完整时执行。

录音文字校验使用 Markdown。录音默认 `--require full` 校验原音和全部已有文字（合稿或齐全的分稿）。仅需保留原文时可用 `vivocloud rec delete "$ID" --require original --dry-run --json`，执行时保留相同选项。校验要求本地合稿或原文分稿与当前云端渲染一致且有非空原文。**移入的是整条录音，含原音和其他文字**。本地不会自动得到音频备份。CLI 只能确认文件一致，消费完成由调用方判断。

默认只预演。执行后复查云端两侧列表，遇到 `UNCONFIRMED` 应先查状态。云端保留期有限，详见[回收站操作指南](skills/vivocloud/references/trash.md)与[验证边界](docs/verification.md)。

## 会话与隐私

| 环境变量 | 用途和默认值 |
| --- | --- |
| `VIVOCLOUD_OUTPUT` | 归档根目录，默认 `~/.local/share/vivocloud` |
| `VIVOCLOUD_HOME` | 会话目录，默认 `~/.config/vivocloud` |
| `VIVOCLOUD_BROWSER` | 指定登录用的 Chromium 可执行文件，默认尝试 Chrome |

`session.json` 含授权信息，未另行加密。macOS 和 Linux 上会话目录权限为 0700，文件为 0600。会话失效时重新扫码。`logout` 只清除本机 CLI 会话。避免将会话、导出文件和完整 JSON 提交到 Git 或公共日志。

CLI 使用网页端服务，接口和登录策略可能变化。下载不转码，已有样本与网页导出逐字节一致。手机到云端这一段没有独立比对。真实样本覆盖范围和限制见[实现与验证](docs/verification.md)。

## 开发与交付

```sh
pnpm check         # 格式、类型、离线测试和构建
pnpm test:package  # 在临时目录装包，使用模拟账号验证，安装依赖可能需要 npm 源
pnpm test:live     # 可选。需要真实账号会话，仅读取小样本
npm pack           # 生成本地安装包
```

版本变化见 [CHANGELOG](CHANGELOG.md)。第三方参考和许可见 [NOTICE](NOTICE)。
