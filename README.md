# grokbot-opencode-bridge

**v0.2.0** · MIT · macOS · OpenCode v2.6.5

> **English:** A lightweight bridge between a Grok Bot (DEV) routine and a local
> OpenCode v2.6.5 background service (`opencode serve --service`). The routine
> dispatches coding tasks asynchronously via `grok-opencode dispatch`; an
> in-process OpenCode plugin then POSTs a webhook when the session completes,
> fails, or waits on a permission prompt — no polling, no custom daemon.
> v0.2.0 fixes duplicate webhooks when OpenCode loads the plugin once per
> workspace directory (see “插件行为与事件映射”). Setup, security, testing and
> the Grok Bot Plugin Marketplace submission checklist are below (主要说明为中文，
> 章节标题与清单为双语，方便提交审核时阅读）。

Grok Bot（DEV routine）与本机 OpenCode v2.6.5 后台服务（`opencode serve --service`）之间的轻量桥接层，面向 macOS。

Grok Bot 通过本工具**异步**把编码任务投递给任意项目目录里的 OpenCode；任务在后台执行，完成后端插件自动向 Grok Bot Webhook 发送通知，routine 随即被唤醒。无需轮询、无需常驻自定义进程——插件运行在 OpenCode 服务进程内，投递只是脱离的子进程。

## 架构

```
Grok Bot routine
  │  ① grok-opencode dispatch --dir <项目> --title <标题> --prompt <text|@file>
  ▼
bin/grok-opencode ── spawn `opencode run`（detached，输出落日志文件）
  │
  ▼
OpenCode 后台服务（opencode serve --service，HTTP API + 会话/插件运行时）
  │  ② plugin/grokbot-opencode-bridge 订阅事件（ctx.event.subscribe）
  │     session.execution.succeeded → completed
  │     session.execution.failed / .interrupted → error
  │     permission.asked → permission_required
  ▼
  │  ③ POST JSON（Authorization: Bearer <webhookSecret>）
  ▼
Grok Bot Webhook ──► routine 被唤醒，读取 payload 决定下一步
```

连通性自检走同一条链路的前半段：`grok-opencode test-webhook` 直接向 Webhook URL 发送 `event: "test"` 的 POST，不经过 OpenCode。

## 前置条件

- macOS，OpenCode **v2.6.5**（`/opt/homebrew/bin/opencode`）。升级/降级版本后请先用下面的事件命令复核：

  ```sh
  opencode --version
  opencode service status   # 应打印后台服务 URL，如 http://127.0.0.1:<port>
  ```

- CLI 运行时：Node ≥ 18 或 Bun 其一（`bin/grok-opencode` 启动脚本自动二选一）。插件本身运行在 OpenCode 服务进程内，不需要你自己装依赖。

## 快速开始

```sh
cd grokbot-opencode-bridge
./install.sh
```

`install.sh` 做三件事（全部幂等）：

1. 若不存在则创建 `~/.config/grokbot-opencode-bridge/config.json`（复制自 `config.example.json`，权限 `600`）；**已存在则不覆盖**，只收紧权限。
2. 把插件复制到 `~/.config/opencode/plugins/grokbot-opencode-bridge/`——这是 OpenCode 的全局插件自动发现目录，无需改动你的 `opencode.json`。
3. 把 CLI 链接到 `~/.local/bin/grok-opencode`。

### 粘贴 Webhook Secret（必须手动完成）

从 **Grok Bot routine 面板**复制 Webhook Secret，填入本机配置文件：

```json
{
  "webhookUrl": "https://api2.cursor.sh/automations/webhook/<your-webhook-id>",
  "webhookSecret": "<在这里粘贴你的 Webhook Secret>"
}
```

把 `<your-webhook-id>` 换成你自己的 Grok Bot routine 的 Webhook ID（在 routine 面板里复制完整 URL 即可）。仓库内的示例与代码里只保留这个占位符，不包含任何真实的 webhook ID 或 secret。

文件：`~/.config/grokbot-opencode-bridge/config.json`（权限保持 `600`）。Secret 不得写入仓库任何文件；本目录的 `.gitignore` 已忽略 `config.json`。也可以用环境变量注入（优先级见下文），适合临时覆盖。

### 让插件生效

配置目录变动通常会触发 OpenCode 自动 reload。保险起见执行其一：

```sh
opencode reload          # 推荐先试这条
opencode service restart # 仍不生效时再用
```

### 自检

```sh
grok-opencode test-webhook
# 期望输出 JSON 中 "ok": true、"status": 2xx，Grok Bot 侧应收到一条 event=test 的通知
```

## 命令用法

三个子命令的 stdout 均为单个 JSON 对象（便于 Grok Bot / 脚本直接解析）；错误信息同样以 JSON 形式输出在 stdout，进程退出码非 0。`grok-opencode --help` 可看完整帮助。

### dispatch — 异步投递任务

```sh
grok-opencode dispatch --dir <path> --title <title> --prompt <text | @file> \
  [--model provider/model] [--agent build] [--auto] [--log-dir <path>] [--dry-run]
```

- 以 detached 子进程在**后台服务**上启动 `opencode run`（**不要**加 `--standalone`，那会另起私有服务器、脱离插件运行时），立即返回，不阻塞调用方。
- 子进程的 stdout/stderr 写入日志文件：默认 `~/.local/state/grokbot-opencode-bridge/logs/<时间>-<标题slug>.log`（权限 `600`；可用 `--log-dir` 或环境变量 `GROKBOT_LOG_DIR` 改）。日志头部记录目录、标题、启动命令（prompt 仅记长度，不记全文）。
- `--prompt @<file>`：从文件读取 prompt（相对路径按当前目录解析），适合长任务描述。
- 成功输出示例：

  ```json
  { "ok": true, "pid": 12345, "dir": "/abs/project", "title": "修复登录页报错",
    "logFile": "~/.local/state/grokbot-opencode-bridge/logs/….log",
    "startedAt": "2026-12-20T08:00:00.000Z" }
  ```

- `--dry-run` 只打印将要执行的命令（JSON），不真正启动，可用于联调前确认参数。
- 参数错误（目录不存在、prompt 为空、prompt 文件读不到）以 JSON 错误 + 退出码 1 返回。
- 任务结束后如何通知 Grok Bot：靠插件的 Webhook（见下文），不需要轮询 pid；需要人工排障时直接看 `logFile`。

### status — 查看服务与会话状态

```sh
grok-opencode status [--dir <path>] [--limit <n>]   # --dir 默认当前目录，决定列哪个项目的会话
```

输出：服务是否运行、服务 URL/版本/pid、该目录最近 n 条会话（id/标题/更新时间原始文本）、Webhook 配置状态（只显示 URL 与 `secretConfigured` 布尔，**永不打印 secret**）。服务未运行时 JSON 依然打印，但退出码为 1。

### test-webhook — 测试 Webhook 连通性

```sh
grok-opencode test-webhook [--dir <path>] [--config <path>]
```

发送 `event: "test"` 的 POST（带 `Authorization: Bearer <secret>`），输出 HTTP 状态码与响应片段。未配置 secret 时以 JSON 错误 + 退出码 1 返回，并给出补救提示。

## 插件行为与事件映射

插件在 OpenCode 服务进程内通过 `ctx.event.subscribe()` 订阅事件，非阻塞：标题/摘要查询与 Webhook POST 都在后台 Promise 中完成，任何失败只写服务日志，绝不抛回 OpenCode。Webhook 未配置 secret 时**静默不发送**（绝不裸发无鉴权请求）；网络失败重试 1 次（间隔 1.5 秒）后放弃并记日志。

事件映射基于 OpenCode v2.6.5 的实时 OpenAPI（`opencode api get /openapi.json` 中的 `V2Event`）与本机已装插件 `@warp-dot-dev/opencode-warp` 的事件处理代码双重核对：

| OpenCode v2.6.5 事件 | Webhook `event` | 说明 |
| --- | --- | --- |
| `session.execution.succeeded` | `completed` | 一轮执行成功结束 |
| `session.execution.failed` | `error` | `error`/`summary` 取结构化错误信息 |
| `session.execution.interrupted` | `error` | `error` 含中断原因（user/shutdown/…） |
| `session.idle` | `completed` | 仅当该会话近 120 秒内没有收到过终态事件时才发，避免与上一行重复通知 |
| `permission.asked` | `permission_required` | 携带 `permission: {id, action, resources, message}`，按 request id 去重 |

payload 示例：

```json
{
  "event": "completed",
  "projectDir": "~/path/to/project",
  "sessionId": "ses_xxx",
  "sessionTitle": "修复登录页报错",
  "timestamp": "2026-12-20T08:00:00.000Z",
  "summary": "已修复 …（最后一条助手文本，截断至 300 字）",
  "source": "grokbot-opencode-bridge",
  "pluginVersion": "0.2.0"
}
```

错误事件额外带 `error` 字段；权限事件额外带 `permission` 对象。payload **不包含** prompt 全文与工具参数。

插件同时实现 V1 的 `server()` 入口（处理 `session.error` / `permission.updated` 等旧事件名），同一份代码可在 OpenCode 1.x 加载；V2 下以 `setup()` + `ctx.event.subscribe` 为准，订阅 API 不可用时自动回退到实验性的 push hook 观察模式。

### v0.2.0：重复 Webhook 与 projectDir 修正（Duplicate-webhook fix）

实测发现：当 OpenCode 服务同时加载多个 workspace 目录时，全局插件会被实例化多次，同一终态事件可能被每个实例各发一次 webhook，且 `projectDir` 各自变成该实例的目录。v0.2.0 的处理（三层，任一层都不足以单独保证正确性）：

1. **以会话元数据为准定 `projectDir`**：发送前用 `ctx.session.get(sessionID)` 查 Session.Info，其 `location.directory` 即会话真实目录（已包含 `subpath`；只有在拿到 project 根目录 + `subpath` 的形状时才做拼接）。拿不到会话元数据时才回退到事件 envelope 的 `location`，最后才回退到实例自身的 ctx 目录。
2. **无关 workspace 直接丢弃**：当会话真实目录与本实例目录互不包含（既非父级也非子级）时，该实例不处理该事件。父/子嵌套的实例都放行，再由第 3 层裁决。
3. **跨实例原子认领（最终保证恰好一次）**：共享 `globalThis` Map（同步 check-and-set，覆盖同一服务进程内的多实例）+ 原子状态文件（`wx` 创建，目录 `~/.local/state/grokbot-opencode-bridge/dedupe/`，可用 `GROKBOT_DEDUPE_DIR` 改路径；文件只存哈希 key 与时间戳，不存 payload/secret）。认领 key 为事件 ID（`evt:<id>`，窗口 120 秒）与 `sessionId + event`（窗口 30 秒），权限事件额外带 permission id 以免误杀不同的权限请求；过期文件在认领时自动清理。存储不可用时失败开放，靠内存 Map 兜底。

## 配置优先级

Webhook URL 与 Secret 均可三处配置，第一个命中的生效：

| 项 | 优先级（高 → 低） |
| --- | --- |
| `webhookUrl` | 环境变量 `GROKBOT_WEBHOOK_URL` → 插件 options（`opencode.json` 里登记插件时传入）→ 配置文件 `webhookUrl` → 内置占位符 `https://api2.cursor.sh/automations/webhook/<your-webhook-id>`（v0.2.0 起不再内置任何真实 ID；必须在你本机 config 里换成自己的 routine URL，否则通知发不到任何 routine） |
| `webhookSecret` | 环境变量 `GROKBOT_WEBHOOK_SECRET` → 插件 options → 配置文件 `webhookSecret` |

其他环境变量：

| 变量 | 作用 |
| --- | --- |
| `GROKBOT_CONFIG` | 配置文件路径（默认 `~/.config/grokbot-opencode-bridge/config.json`，遵循 `XDG_CONFIG_HOME`） |
| `GROKBOT_OPENCODE_BIN` | `opencode` 可执行文件路径（默认 `/opt/homebrew/bin/opencode`，不存在则回退 PATH 中的 `opencode`） |
| `GROKBOT_LOG_DIR` | dispatch 默认日志目录 |
| `GROKBOT_DEDUPE_DIR` | 跨实例去重状态文件目录（默认 `~/.local/state/grokbot-opencode-bridge/dedupe/`，遵循 `XDG_STATE_HOME`） |

## 目录结构

```
grokbot-opencode-bridge/
├── .cursor-plugin/
│   └── plugin.json           # Grok Bot Plugin Marketplace 清单（name/version/license/skills）
├── skills/
│   └── opencode-bridge/
│       └── SKILL.md          # 通用 Grok Bot skill：教 routine 检查安装、建 webhook routine、异步 dispatch、处理回调
├── assets/
│   └── logo.svg              # Marketplace logo（512×512，1:1 方图）
├── plugin/
│   ├── package.json          # 插件清单（name + exports 指向 index.js）
│   └── index.js              # OpenCode v2 插件本体（零第三方依赖）
├── bin/
│   ├── grok-opencode         # sh 启动脚本（解析符号链接，选 Node/Bun 运行下面的脚本）
│   └── grok-opencode.mjs     # dispatch / status / test-webhook 实现
├── config.example.json       # 配置模板（webhookUrl 为 <your-webhook-id> 占位符，webhookSecret 留空待粘贴）
├── install.sh                # 本机安装：建配置、装插件、链 CLI（已存在 config 永不覆盖）
├── test/run-tests.mjs        # 自测：本地回环 Webhook 捕获 + fake opencode（无外部网络；含多实例去重用例）
├── LICENSE                   # MIT
└── README.md
```

运行时产生的数据都在仓库之外：配置在 `~/.config/grokbot-opencode-bridge/`，dispatch 日志在 `~/.local/state/grokbot-opencode-bridge/logs/`。

## 安全约定

- Secret 只存在于本机 `600` 权限配置文件或环境变量，禁止提交进仓库（`.gitignore` 已忽略 `config.json`）。
- CLI 与插件的任何输出（含错误信息）都不打印 secret、不打印 prompt 全文。
- 日志文件权限 `600`，且只追加不覆盖（每次 dispatch 新文件）。
- 公开仓库只允许占位符：不含真实 webhook ID、secret 或个人用户名路径（提交前自查：确认仓库里搜不到你自己的 webhook ID 与用户名；`TASK*.md` 临时文件已在 `.gitignore` 中）。去重状态文件只存哈希 key + 时间戳，同样无敏感信息。

## 自测

```sh
node test/run-tests.mjs    # 或 npm test
```

测试在本机回环地址起一个临时 HTTP 服务捕获 Webhook，并用 fake 的 `opencode` 可执行文件验证 dispatch/status 的子进程行为，全程无外部网络、无真实模型调用。测试完毕自动清理。

## 故障排查

| 现象 | 排查 |
| --- | --- |
| `test-webhook` 报 secret 未配置 | 按上文把 Webhook Secret 粘贴进 `~/.config/grokbot-opencode-bridge/config.json`，或设置 `GROKBOT_WEBHOOK_SECRET` |
| `test-webhook` 返回 401/403 | Secret 与 Grok Bot routine 面板里的不一致，或 routine 已轮换 secret |
| `test-webhook` 返回网络错误 | 检查 URL（`config.json` 的 `webhookUrl` 或 `GROKBOT_WEBHOOK_URL`）；`curl` 该地址看连通性 |
| dispatch 后任务无通知 | 先用 `grok-opencode status` 确认服务在跑；看服务日志 `~/.local/share/opencode/log/opencode.log` 中 `grokbot-opencode-bridge` 字样；再看 dispatch 返回的 `logFile` 里子进程本身是否报错 |
| 插件好像没加载 | 确认目录为 `~/.config/opencode/plugins/grokbot-opencode-bridge/{package.json,index.js}`，执行 `opencode reload`（参考输出确认无误后）不行再 `opencode service restart`；注意不要同时又在 `opencode.json` 里登记同一插件，会重复通知 |
| `status` 显示服务未运行 | 执行 `opencode service status` 看原始输出；正常情况下执行过任意 `opencode` 命令后后台服务会自动拉起 |
| 版本漂移导致事件名变化 | 以 `opencode api get /openapi.json` 中 `V2Event` 的事件名单为准复核插件 `EVENT_TYPES` 与事件处理分支 |
| 同一任务收到多条重复通知 / `projectDir` 不对 | v0.2.0 起插件以会话元数据定目录并跨实例认领，正常应只发一条且 `projectDir` 为会话真实目录；若仍多发，先确认服务里加载的是新版插件（`opencode reload`）、去重目录可写（`~/.local/state/grokbot-opencode-bridge/dedupe/`），且不要在 `opencode.json` 里再重复登记同一插件 |

## Grok Bot Plugin Marketplace 提交清单 / Submission checklist

提交地址：<https://grok.com/marketplace/submit-a-plugin>（把仓库推到公开 GitHub 后，在该页填写仓库地址、名称、简介与 logo 提交审核）。

- [ ] 仓库已推到公开 GitHub（纯静态文件，无构建、无需部署链接）。
- [ ] `.cursor-plugin/plugin.json` 存在：`name: grokbot-opencode-bridge`、`version: 0.2.0`、简洁英文描述、`license: MIT`、`skills: ["skills/opencode-bridge"]`。
- [ ] `skills/opencode-bridge/SKILL.md` 为通用版：不含任何真实 webhook ID、secret、个人路径；已覆盖「检查安装 → 建 Webhook Routine → 非阻塞 dispatch → 处理 completed/error/permission 回调」。
- [ ] `assets/logo.svg` 为 1:1 方图（512×512 viewBox、实底色、极简桥/code 图形），XML 合法。
- [ ] `LICENSE` 为标准 MIT；版本号三处一致（0.2.0）：`package.json`、`plugin/package.json`、`plugin/index.js`（CLI 的 `bin/grok-opencode.mjs` 同步）。
- [ ] 公开版脱敏完成：`config.example.json`、README、插件与 CLI 里的 webhook URL 都是 `<your-webhook-id>` 占位符；无真实 ID / secret / 个人用户名路径；`TASK*.md` 不入仓（`.gitignore` 已含 `TASK*.md`）。
- [ ] 本地验证通过：`node test/run-tests.mjs`（含多实例「恰好一条 webhook + 真实 projectDir」用例）、`./install.sh` 不覆盖已有 `~/.config/grokbot-opencode-bridge/config.json`、`grok-opencode status` 显示 `"secretConfigured": true`（已配置 secret 的机器上）。
- [ ] 在提交页填：名称 `grokbot-opencode-bridge`、一句话简介（可用 plugin.json 的 description）、仓库 URL、logo（`assets/logo.svg`）、license MIT；提交后留意审核反馈，若要求改版号请发新补丁版本、不要复用 0.2.0。

## 卸载

```sh
rm -rf ~/.config/opencode/plugins/grokbot-opencode-bridge
rm -f   ~/.local/bin/grok-opencode
rm -rf  ~/.config/grokbot-opencode-bridge   # 含 secret，如需彻底清除再执行
```

## 已知限制

- 仅验证于 macOS + OpenCode v2.6.5；CLI 只依赖 Node/Bun 标准库与 `opencode` 子命令，理论上可移植到 Linux，但 `install.sh` 的默认路径按 macOS Homebrew 布局。
- `session.idle` 的补充通知无法区分「一轮真正结束」与「暂时空闲」，靠 120 秒去重窗口收敛；若 Grok Bot 侧对重复唤醒敏感，可在 routine 侧按 `sessionId`+`event` 去重。
- 跨实例去重的 `sessionId+event` 兜底窗口为 30 秒：30 秒内同一会话的同类终态通知会被当作同一次投递的重复分发（不同轮次通常间隔远大于此；事件带 `evt_` ID 时按事件 ID 认领，不同轮次互不影响）。
- Hook 模式（push）与 V1 `server()` 入口仅为兼容兜底，主路径是 V2 `ctx.event.subscribe`。
