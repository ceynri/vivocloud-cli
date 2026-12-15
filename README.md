# vivocloud

从 vivo 云端读取录音原文件、手机已有的转写和原子笔记，保存到本地，让脚本或 Agent 接着处理。只在登录时打开独立的 Chrome 窗口。登录完成后直接通过 HTTPS 拉取，无需安装 vivo 办公套件，无后台常驻服务。

本项目是独立的只读客户端。目前适配中国大陆账号的 [vivo 办公套件网页版](https://pc.vivo.com.cn/suite)。手机上先开启相应的云同步，确保网页版能看到要导出的资料。CLI 不上传、删除或修改云端资料。

## 使用

需要 Node.js 22.14 或更高版本。登录用电脑上已有的 Chrome，也可以通过 `VIVOCLOUD_BROWSER` 指定 Chromium 可执行文件。源码版在项目目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
export PATH="$PWD/dist:$PATH"
vivocloud login
vivocloud sync --dry-run
vivocloud sync --json
vivocloud verify
```

使用本地 npm 安装包时，在一个空目录中运行以下命令。把安装包路径替换成本地的实际路径。

```sh
npm install --ignore-scripts --no-audit --no-fund --no-save /path/to/vivocloud-cli-0.1.0.tgz
export PATH="$PWD/node_modules/.bin:$PATH"
vivocloud --version
```

首次 `login` 时，在手机「设置 → vivo 账号」中扫描官方网页二维码并确认。窗口关闭后，`vivocloud status` 可以检查会话。后续命令不会自行弹出浏览器。会话失效时再运行一次 `login`。`logout` 仅清除本机 CLI 会话，保留原件和导出文件。

## 常用任务

| 要做的事 | 命令 |
| --- | --- |
| 一次接收普通录音、已有转写及原子笔记 | `vivocloud sync -o ./archive` |
| 预览过去一周的增量 | `vivocloud sync --since 7d --dry-run --json` |
| 查录音及已有文字 | `vivocloud rec search "复盘" --text --json` |
| 只拉普通录音原文件 | `vivocloud rec pull -o ./recordings --type recorder` |
| 只导出已有文字 | `vivocloud rec export-text --json` |
| 读取单条带时间戳的转写 | `vivocloud rec transcript <id> --json` |
| 指定录音并导出已有文字 | `vivocloud rec download <id> --with-transcript` |
| 查看原子笔记、分组 | `vivocloud note list --json`、`vivocloud note folders` |
| 查笔记标题或云端摘要 | `vivocloud note search "关键词"` |
| 读取 Markdown 或原始 HTML | `vivocloud note get <id>`、`vivocloud note get <id> --raw` |
| 增量导出笔记与附件 | `vivocloud note export -o ./notes --json` |
| 离线找回已拉取文件 | `vivocloud files --json` |
| 离线核对文件是否完整 | `vivocloud verify -o ./archive --json` |

`rec list`、`rec stats` 和 `rec search` 默认包含全部可见类型。批量拉取默认只收 `recorder` 普通录音。可按需指定 `--type phonecall`（通话）、`--type app`（应用）、`--type unknown` 或 `--type all`，多种类型用逗号分隔。单独指定 ID 下载时直接按 ID 选择。

`--since` 和 `--until` 以录音时间、笔记修改时间筛选。仅填日期时按当前系统时区计算，结束日期包含当天。`--limit` 对每个资料类别分别计数，增量拉取只计待处理的条目。其余选项见相应命令的 `--help`。

## 文件与增量

默认目录为 `~/.local/share/vivocloud/`，可用 `VIVOCLOUD_OUTPUT` 修改。`sync -o` 指向包含两个子目录的根目录。单独的 `rec pull -o` 和 `note export -o` 直接写入指定目录。

```text
vivocloud/
├── recordings/    录音原文件和 *.transcript.md
└── notes/         原子笔记 Markdown 和 assets/ 附件
```

- 每个子目录的 `.vivocloud-state.json` 记录账号指纹、云端版本和本地文件摘要。整体移动目录后仍可复用。不同账号请使用不同目录。
- 已拉取的文件即使被下游移走也会跳过。用 `--restore-missing` 补缺，用 `--force` 重新取回匹配项。写入前比对同名文件，保留已有不同内容。目录需要支持硬链接。
- 云端笔记或转写发生变化时，保留本地旧版，清单指向新版。音频和转写分别判断增量。删掉云端条目不会连带删除本地文件。
- `sync --no-transcripts` 只收音频与笔记。手机尚未同步转写时，后续 `sync` 可单独补入文本。CLI 不发起新的语音识别。
- 列表与详情会重新查询云端。增量主要节省原文件、正文及附件的重复传输与下游处理。中断时保留已完成项，重跑后未完成的文件从头下载。

## 给 Agent

```sh
vivocloud sync --json
vivocloud files --json
```

`--json` 的标准输出只有一个 JSON 对象。成功读 `data.pulled` 和 `data.transcripts` 内的绝对路径 `file`。首次处理历史数据或补处理可读 `files` 的 `data`。退出码 `0` 为成功，`1` 表示命令失败，`2` 表示有单项失败或校验问题。代码为 `2` 时已成功的条目仍可用。详见 [Agent 调用约定](docs/agent.md) 和 [随包操作指南](skills/vivocloud/SKILL.md)。

## 隐私和已知边界

- 会话放在 `~/.config/vivocloud/session.json`，可用 `VIVOCLOUD_HOME` 指定独立目录。文件含有授权信息，未另行加密。在 macOS/Linux 上会话目录权限为 0700，文件为 0600。不要共享会话目录，避免把本地导出文件或 JSON 输出提交进 Git。
- 录音经网页的音频导出路径获取，不做转码。下载核对大小和音频文件头，云端提供可用摘要时同时核对。本地 SHA-256 供后续校验。与网页导出一致不能证明手机和云端同步之间从未转码。
- 普通富文本支持常见标题、列表、待办、表格和可识别的附件。加密、手写或其他专有格式可能无法导出。外部媒体不自动抓取。请检查 `warnings` 和 `failed`。Markdown 可能无法完整复现手机版式。
- 使用网页版对应的服务，接口、授权有效期或账号策略可能变化。没有对会话有效时长或永久续期作保证。详见 [实现与验证](docs/verification.md)。

## 开发

```sh
pnpm check       # 格式、类型、离线测试和构建
pnpm test:live   # 显式选择真实账号，只读，先登录
npm pack         # 生成本地安装包，不发布
```

本项目按本地私有项目交付。第三方参考和许可见 [NOTICE](NOTICE)。
