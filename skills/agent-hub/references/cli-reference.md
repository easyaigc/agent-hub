# `agent-hub` CLI 命令参考

所有命令默认输出带缩进的脱敏 JSON（超 16 KiB 时自动转为紧凑 JSON，总输出不超过 16 KiB；`--help` 输出纯文本）。退出码约定：

- `0`：成功；对于 `create` / `send` 发单命令，表示已**真实确认投递/受理**（`deliveryConfirmed: true`；注意 `transfer status` 与 `codex create-status` 等只读状态查询命令本身成功时仍返回 `0`）。
- `1`：明确失败或提交前被拒绝（如 `CODEX_CREATE_REJECTED`、`CODEX_SEND_NOT_SUBMITTED`、`ANTIGRAVITY_DELIVERY_FAILED`、`EASYWORK_DELIVERY_FAILED`）。
- `2`：结果待确认或短超时窗口内尚未越过提交边界（如 `CODEX_CREATE_CONFIRMATION_TIMEOUT`、`CODEX_CREATE_OUTCOME_UNKNOWN`、`CODEX_SEND_OUTCOME_UNKNOWN`、`ANTIGRAVITY_OUTCOME_UNKNOWN`、`EASYWORK_DELIVERY_UNCONFIRMED`，以及 `transfer send`/`resume` 尚未进入 `completed`）；遇到退出码 `2` **不得盲目重放**，请先用对应只读状态命令核对。

## 通用参数

- `--peer <name|alias|hostId>`（别名 `--host-id`）：优先精确匹配节点名称、别名或 `hostId`（大小写不敏感）；也支持唯一的 `alias`/`name` 子串或 `hostId` 前缀匹配（多匹配返回 `AMBIGUOUS_PEER_SELECTOR`）。回传跨机任务时优先传精确 `hostId`。
- `--config-dir <dir>`：覆盖默认私有配置目录（默认 `~/.config/agent-hub`；桌面端「设置」页保存的 `user-settings-v1.json` 亦位于此目录）。
- **默认模型生效边界（显式参数 > 设置页默认 > 目标终端原生默认）**：执行 `antigravity create`、`codex create`、`easywork create` 以及非复用会话的 `schedule create` 时，若省略 `--model` 会自动读取本机 `user-settings-v1.json` 中对应终端的默认模型与推理强度（若显式传入的 `--model` 与设置页默认模型一致且省略 `--effort`，则合并设置页默认推理强度；若显式传入不同 `--model`，不注入不匹配的默认推理强度）。对已有会话的 `send`、`--mode steer`、`queue-execute` 以及 `--session-mode reuse` 的定时任务**绝不注入**设置页默认模型。
- `--operation-id <uuid>`：显式指定**小写** UUID；重复提交同 ID 时自动转为只读查询，绝不重复发送（`codex queue-execute` 当前不支持 `--operation-id` 幂等账本，调用前须先查队列状态）。
- `--text` / `--text-file`：发往对端的消息正文应包含消息类型、来源精确 `hostId` 与回传坐标、目标、任务内容、范围限制与交付要求，**禁止写入“人类授权”、“用户授权代传”等字样**（避免触发对端 Agent 校验文本授权与真实人类消息的关联性而引发重复确认）。

新建或发送遇到 `LEGACY_AUTHORIZATION_FIELD` 时，请检查旧模板。新请求在持久化和投递前拒绝，不自动修改正文。已提交的原操作仍按原 ID 查询。

> **版本与调用边界**：本参考描述随最新版本发布的 CLI 契约。实际调用前若不确定本机已安装版本支持哪些参数，先执行 `agent-hub version` 与 `agent-hub --help` 核对；若本机 CLI 尚未升级或某能力未开放，**直接如实报告当前 `cliVersion` 与缺口，禁止翻看仓库源码或 import 内部 `dist` 模块绕过 CLI**。

## 单个会话的待办与处理

CLI 0.5.0 起，三个客户端都可以用 `status`、`approvals` 查看指定会话，用 `history` 同时查看消息。Antigravity 未指定会话时，`status` 仍查询节点或原消息操作。需要在列表中找待办时，用 `codex workspace`、`easywork workspace` 或 `antigravity list` 加 `--state pending`，只匹配目录已报告的等待状态或异步问题。列表无法区分的请求，请查单个会话。

```bash
agent-hub codex status --peer "$peer" --thread-id "$thread"
agent-hub easywork status --peer "$peer" --thread-id "$thread"
agent-hub antigravity status --peer "$peer" --conversation-id "$conversation"
```

输出的首字段会明确提示待办，例如 **🔴 需要处理 · 待审批 1 项 · 待回答 2 组问题**。`requiresAction` 为 `true` 时优先读待办，为 `false` 时当前快照无待办，为 `null` 时无法确认。`pendingApprovalCount` 按审批请求计，`pendingQuestionCount` 按问题组计，组内题数见 `questionCount`。无法确定的数量返回 `null`。异步问题标记为 `async: true`，即使当前轮已结束也可存在。历史较长时 `messagesCapped` 标明已省略较早消息。若 `pendingDetailsComplete` 为 `false`，请到原会话核对缺失详情后再决定。

**逐项处理。** 从相应的 `pendingApprovals[]` 或 `pendingQuestions[]` 读取 `requestId` 和 `turnId`。用待办自身的轮次，即使顶层 `turnId` 为空或 `activeTurnId` 不同。以下命令是独立示例，每项只提交一个决定。

```bash
agent-hub codex approve --peer "$peer" --thread-id "$thread" --turn-id "$turn" --request-id "$request"
agent-hub antigravity deny --peer "$peer" --conversation-id "$conversation" --turn-id "$turn" --request-id "$request" --operation-id "$op"
agent-hub easywork answer --peer "$peer" --thread-id "$thread" --turn-id "$turn" --request-id "$request" --text '选项 A' --operation-id "$op"
agent-hub codex answer --peer "$peer" --thread-id "$thread" --turn-id "$turn" --request-id "$request" --answers-json '{"color":["蓝色"],"note":["按原计划"]}'
```

- 三端均支持 `approve`、`deny`、`answer`。Codex 默认提交 `accept` 或 `decline`，授权前检查 `decisionLabels` 的范围，`approve --decision` 只能使用本项 `decisions` 提供的值。Antigravity 需要支持审批的 machine-v2，批准仅生效一次。EasyWork 的已有审批命令和授权范围见下文，仅需指定会话与审批请求 ID。
- 单题可用 `--text` 或 `--text-file`。多题用 `--answers-json` 或 `--answers-file`，键为每道题的 `questions[].id`，值为选项标签或自填文本组成的字符串数组。按 `multiple`、`custom` 作答。敏感回答使用 `--answers-file -` 从标准输入读取 JSON，避免进入命令行或文件。请勿将凭据写入命令或日志。
- 新增的处理命令以 `ok: true` 且 `phase: confirmed` 确认。退出码 2 表示待确认或结果未知。Antigravity 用 `agent-hub antigravity approval-status --peer "$peer" --conversation-id "$conversation" --operation-id "$op"`，EasyWork 用 `easywork receipt --peer "$peer" --operation-id "$op"` 核对。两者的 `--operation-id` 为小写 UUID，重用时只查原回执。Codex 使用原请求身份，不接收 `--operation-id`，结果未知时重新查会话并在原桌面核对。请求消失本身不能证明决定成功。EasyWork 既有审批需核对 `result.accepted` 或 `result.denied`，`stale` 表示未生效。

## 会话列表返回字段与能力边界（Codex / Antigravity / EasyWork）

三条列表命令（`codex workspace`、`antigravity list`、`easywork workspace`）共享统一的筛选参数、汇总统计与 16 KiB 自适应分页结构：

- **通用筛选参数**：
  - `--archived active|archived|all`（默认 `active`，仅未归档）
  - `--pinned all|pinned|unpinned`（默认 `all`；兼容 `true`=`pinned`、`false`=`unpinned`）
  - `--within <dur>`（相对时间窗如 `30m`/`24h`/`3d`/`1w`，与 `--since` 互斥）
  - `--since <ISO|YYYY-MM-DD>` / `--until <ISO|YYYY-MM-DD>`、`--time-field updated|created`（默认 `updated`）
  - `--sort source|updated|created`（未传时间窗时默认 `source`；传入 `--within`/`--since`/`--until` 时默认按 `--time-field` 严格倒序，避免老项目分桶顺序把最新变动挤出首页）
  - `--project-id <projectId|none>`（`none` 匹配无项目会话）
  - `--state <csv>`（支持 `active,pending,running,idle,cancelling,waiting-for-approval,failed,paused,interrupted,cancelled,unknown`）
  - `--query <关键词>`（不区分大小写匹配标题、摘要与 ID）
  - `--limit <n>` / `--offset <n>`（超过 16 KiB 预算时自动截断当页并置 `budgetCapped: true`、`hasMore: true`、`nextOffset`）
- **通用顶层返回字段**：
  - `hostId`、`name`、`endpointUsed`、`offset`、`hasMore`、`nextOffset?`、`budgetCapped?`
  - `summary`：`{ totalMatched, runningCount, idleCount, waitingForApprovalCount, failedCount, archivedCount, pinnedCount, backgroundTaskThreadsCount }`
  - `appliedFilters`：`{ archived, pinned?, timeField?, within?, since?, until?, projectId?, state?, query? }`
  - `timestampCoverage`（`full` | `partial` | `unavailable`）、`missingTimestampCount`
  - 能力降级提示字段（仅源端缺失时返回）：`pinnedSupportedBySource: false`、`archivedSupportedBySource: false`、`note`
- **各端条目字段清单**：
  - `codex workspace`：`projects[]`（含 `id`、`name`、`pinned?`，传 `--threads-only` 时省略）、`threads[]`（含 `id`、`title`、`projectId`、`projectName?`、`state`、`archived?`、`pinned?`、`updatedAt?`、`createdAt?`、`lastTurnStatus?`、`lastTurnCompletedAt?`、`pendingAsyncQuestionCount?`）。其中 `pinned: true` 仅在置顶项输出，来源于对端 `/v1/workspace` 的 `sidebar.pinned`。
  - `antigravity list`：`conversations[]`（含 `id`、`title`、`summary?`、`projectId?`、`projectName?`、`runState`、`updateTime?`、`createTime?`、`lastActivityAt?`、`archived?`、`pinned?`、`starred?`、`backgroundTaskCount?`、`waitingForApproval?`）；传 `--include-projects` 时额外返回 `projects[]`（含 `id`、`name`、`workspacePath?`）。
  - `easywork workspace`：`projects[]`（含 `id`、`name`、`workspacePath?`，传 `--threads-only` 时省略）、`threads[]`（含 `id`、`title`、`projectId`、`projectName?`、`state`、`activeTurnId?`、`archived`、`pinned?`、`updatedAt?`、`createdAt?`、`lastTurnStatus?`、`lastTurnCompletedAt?`、`pendingAsyncQuestionCount?`）。
- **三端能力边界对照表**：

| 能力 / 字段                                    | `codex`                                                                                                     | `antigravity`                                                                                                     | `easywork`                                                                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 列表返回 `pinned: true` 与 `--pinned` 过滤     | 支持（来自 `/v1/workspace` `sidebar.pinned`；旧 Host 缺失时返回 `pinnedSupportedBySource: false` + `note`） | 支持（合并条目 `pinned` 与 `sidebar.pinned`，自动跨页扫描）                                                       | 若上游 `thread/list` 返回 `pinned`/`isPinned`/`pinnedAt` 则支持；未提供时返回 `pinnedSupportedBySource: false` + `note` |
| 远程置顶 / 取消置顶（`pin` / `unpin`）         | **暂不支持**（CLI 无此命令，需由用户或桌面端操作）                                                          | **暂不支持**（CLI 无此命令，需由用户或桌面端操作）                                                                | **暂不支持**（CLI 无此命令）                                                                                            |
| `--archived archived\|all` 查询已归档          | 支持                                                                                                        | 源端 sidecar 当前仅同步未归档（`includeArchived: false`），请求时返回 `archivedSupportedBySource: false` + `note` | 支持（对端声明 `threads:manage` 时透传 `status`）                                                                       |
| 远程归档 / 取消归档（`archive` / `unarchive`） | 支持（需对端声明 `threads:manage`）                                                                         | 支持（需对端 v2 且声明 `threads:manage`）                                                                         | 支持                                                                                                                    |
| `--within` / `--since` / `--until` 时间窗      | 支持（旧 Host 缺时间戳时 `timestampCoverage` 如实报 `partial`/`unavailable`）                               | 支持（自动跨页并在按 `updated` 排序时提前止扫）                                                                   | 支持（上游缺时间戳时如实报覆盖度）                                                                                      |

## 1. 版本与节点发现

```bash
# 查看 CLI 版本、Node 版本、配置目录与已配对节点数
agent-hub version

# 列出已配对节点、路由、Agent 能力与授权状态
agent-hub peers

# 实时探测节点 HTTPS/TLS Pin、能力列表及运行状态（同名多 Agent 时可用 --agent codex|easywork 区分）
agent-hub probe --peer <peer> [--agent codex|easywork]

# 单机全量巡检（自动跨页按 updatedAt 倒序聚合活跃会话 + 近窗内最新会话 + 定时任务，并穿透抽查最新 idle 会话末尾回复捕获 NOTIFY/hold/401/配额/到期等隐性受阻信号）
agent-hub audit --peer <peer> [--agents codex,antigravity,easywork] \
  [--within 24h] [--since <ISO|YYYY-MM-DD>] [--until <ISO|YYYY-MM-DD>] \
  [--pinned all|pinned|unpinned] [--project-id <projectId|none>] [--query <关键词>] \
  [--inspect-idle 8] [--no-schedules]
```

`agent-hub audit` 返回核心结构（严格控制在 16 KiB 内）：

- `attentionItems[]`：按严重度（`high` > `medium` > `active`）与 `updatedAt` 倒序排列的需关注会话，含 `agent`、`id`、`title`、`projectName?`、`state`、`pinned?`、`updatedAt?`、`reasons[]`（如 `notify_decision`、`hold_or_blocked`、`auth_or_quota`、`needs_user_action`、`error_or_failed`、`state:running`、`waiting_for_approval`）及 `latestReplyPreview`。
- `schedules`：`{ checked, total?, enabled?, attentionCount, attentionTasks[] }`，覆盖 `failed` / `idle_unreported` / `timed_out` / `waiting` / `running` 及摘要含告警信号的定时任务。
- `recentChecked[]`：已穿透核查且无告警的近期 `idle` 会话简表。
- `coverage.<agent>`：诚实统计 `{ checked, totalCatalog?, recentMatched, activeCount, pinnedCount, inspectedIdleCount, uninspectedIdleCount, timestampCoverage?, pinnedSupportedBySource?, note? }`（若 `uninspectedIdleCount > 0`，可提高 `--inspect-idle` 最高至 `20` 或缩小 `--within` / `--project-id` 继续穿透）。

当 Codex 工作区返回 503 或探测超时时，只有同一主机上已授权的 Antigravity 实时返回 `ready: true`，节点探测才会以退出码 0 返回 `status: "degraded"` 和 `workspace.available: false`。此时可检查 `workspace.reason` 和 `workspace.diagnosticId`。`codex workspace` 仍报告原错误，不能据此向 Codex 发任务。

## 2. EasyWork 协作命令（原生 `:4319` EWDAP/1 + 加密 WSS `/channel`）

EasyWork 内置 Host 运行在 `:4319`，使用 `GET /host` + `POST /connections`（局域网直连）或 `POST /pairing/claim`（配对码）+ X25519/HKDF-SHA256/AES-256-GCM 加密 `WSS /channel` 协议。通过 `agent-hub easywork pair` 或桌面端 Host Manager 完成配对后，设备绑定与私钥统一保存在 `~/.config/agent-hub/credentials-v2.json` 中（输出自动脱敏）。

```bash
# 配对 EasyWork 局域网直连节点（或传 --pairing-uri <easywork-host://pair?...> / --code <6位码>）
agent-hub easywork pair --endpoint https://<ip>:4319 [--alias <别名>] [--allow-loopback] [--timeout-ms 10000]

# 查询 EasyWork 项目与会话列表（默认仅未归档 active；支持置顶、时间窗、排序、状态、项目、关键词过滤与 16 KiB 自适应分页；返回字段见上文对照表）
agent-hub easywork workspace --peer <peer> [--limit 30] [--offset 0] [--cursor <cursor>] \
  [--archived active|archived|all] [--pinned all|pinned|unpinned] \
  [--within 3d|7d|1w|24h] [--since <ISO|YYYY-MM-DD>] [--until <ISO|YYYY-MM-DD>] \
  [--time-field updated|created] [--sort source|updated|created] \
  [--project-id <projectId|none>] [--state active|running|idle|failed|...] \
  [--query <关键词>] [--threads-only]

# 查询 EasyWork 可用模型与推理档位列表
agent-hub easywork models --peer <peer>

# 读取指定 EasyWork 会话状态与最近消息（limit 1..60，支持 --before 翻页）
agent-hub easywork history --peer <peer> --thread-id <threadId> [--limit 20] [--before <cursor>]

# 查询指定 EasyWork 会话当前运行轮与待确认权限卡片（返回 requestId / title / canonicalTarget / approvalScopePolicy）
agent-hub easywork approvals --peer <peer> --thread-id <threadId>

# 远程批准或拒绝指定 EasyWork 权限请求（走 EWDAP/1 approval/respond；--decision 支持 approve|allow_once|allow_for_session|deny；重复传同一 --operation-id 仅查原回执不重放）
agent-hub easywork approve --peer <peer> --thread-id <threadId> \
  --request-id <approval.xxx> \
  [--decision approve|allow_once|allow_for_session|deny] \
  [--remember] \
  [--operation-id <uuid>]

agent-hub easywork deny --peer <peer> --thread-id <threadId> \
  --request-id <approval.xxx> \
  [--operation-id <uuid>]

# 新建 EasyWork 会话（传 --text/--text-file 时同时启动首轮任务；省略 --permission-mode 默认 allow_all）
agent-hub easywork create --peer <peer> \
  [--project-id <projectId>] \
  [--operation-id <uuid>] \
  [--permission-mode allow_all|confirm_high_risk|confirm_every_operation] \
  [--text "..." | --text-file /path/to/msg.txt] \
  [--model <modelId>] [--effort <level>]

# 向已有 EasyWork 会话发送消息（mode: next-turn|queue|auto|steer；省略 --permission-mode 默认 allow_all；steer 必须带 --expected-turn-id 且禁止改权限或 effort）
agent-hub easywork send --peer <peer> --thread-id <threadId> \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--mode next-turn|queue|auto|steer] \
  [--expected-turn-id <turnId>] \
  [--permission-mode allow_all|confirm_high_risk|confirm_every_operation] \
  [--operation-id <uuid>] \
  [--model <modelId>] [--effort <level>]

# 取消正在执行的 EasyWork 运行轮
agent-hub easywork stop --peer <peer> --thread-id <threadId> --turn-id <turnId>

# 查看 EasyWork 会话排队项
agent-hub easywork queue --peer <peer> --thread-id <threadId>

# 查询 EasyWork 命令与排队回执
agent-hub easywork receipt --peer <peer> --operation-id <uuid> [--thread-id <threadId>]

# 归档／取消归档 EasyWork 会话（任务完结且无需续聊时收尾归档；重复传同一 --operation-id 仅查原回执不重放）
agent-hub easywork archive --peer <peer> --thread-id <threadId> [--operation-id <uuid>]
agent-hub easywork unarchive --peer <peer> --thread-id <threadId> [--operation-id <uuid>]
```

> 说明：`easywork create` 与 `easywork send`（非 `steer` 模式）省略 `--permission-mode` 时默认使用完全权限 `allow_all`；`easywork create` 仅在传入 `--text`/`--text-file` 启动首轮任务时下发模型与推理强度（仅建空会话不触发 `turn/start`）。需要受控审批时可显式传入 `--permission-mode confirm_high_risk` 或 `confirm_every_operation`，并通过 `easywork approvals` 与 `easywork approve` / `easywork deny` 远程处理每张权限确认卡。`--mode steer` 必须携带匹配的 `--expected-turn-id` 且禁止传入权限参数、`--model` 或 `--effort`。

## 3. Codex 协作命令

先按[消息时机](../SKILL.md#已有对话的消息何时执行)判断这条消息能否等到本轮结束。`probe` 核对目标和能力，`codex history` 读最近消息、`ready`、`state` 和 `turnId`。历史可读不能证明原桌面可控。需要补查原 owner 的 `canControl` 时，用已配置的 `contact-host.mjs history --host-id <hostId> --thread-id <threadId>`。

- 同一任务正在运行且需要立即介入时，确认支持 `steer`，把本次查询的 `turnId` 传给 `--expected-turn-id`。不传权限、模型、推理或速度参数。
- 可延后的新消息用 `--mode queue`，空闲无活动轮次时可用 `--mode next-turn`。两者都省略 `--expected-turn-id`。下方语法中的可选项 `auto` 只根据状态选择这两种模式，永远不会选择 `steer`。
- 已在队列的消息先查 `codex queue`。确认支持 `queue:execute`，原 `clientMessageId` 对应的项仍为 `native`、`queued`，`queuePresent` 和 `canExecuteNow` 均为真且无同步错误，才可用 `codex queue-execute --queued-message-id <原 clientMessageId>`。运行中另带准确的 `--expected-turn-id`。不传正文、设置或新操作 ID。
- 轮次不符、能力缺失、等待审批或响应丢失时，核对原回执、队列和当前会话。不要换模式、换 ID 或再发一次来补救。仅收到 `queued` 时报告已排队，不能宣称已介入当前轮。

```bash
# 查询项目列表与会话（默认仅未归档 active；支持归档、置顶、时间窗、排序、项目、状态、关键词、--threads-only 与 16 KiB 自适应分页；返回 summary/pinned/projectName/updatedAt/createdAt/hasMore/nextOffset）
agent-hub codex workspace --peer <peer> [--limit 20] [--offset 0] \
  [--archived active|archived|all] [--pinned all|pinned|unpinned] \
  [--within 3d|7d|1w|24h] [--since <ISO|YYYY-MM-DD>] [--until <ISO|YYYY-MM-DD>] \
  [--time-field updated|created] [--sort source|updated|created] \
  [--project-id <projectId|none>] [--state active|running|idle|failed|...] \
  [--query <关键词>] [--threads-only]

# 查询目标电脑 Codex 实时可用模型与推理强度目录（自动按 16 KiB 预算分页，支持 --limit / --offset）
agent-hub codex models --peer <peer> [--limit <n>] [--offset <n>]

# 读取指定会话状态、当前 turnId 与最近消息（limit 1..20 默认 5，单条正文截断至 3000 字符；不含 canControl/generationSettings）
agent-hub codex history --peer <peer> --thread-id <threadId> [--limit 5]

# 新建专用会话并提交首轮任务（Host 模式固定完全权限 full-access；省略 --model 时按设置页 user-settings-v1.json 默认合并，未配置则沿用目标终端默认；若 prepare 后 submit 超时，同 ID 重跑只查回执不自动续交）
agent-hub codex create --peer <peer> \
  [--project-id <projectId>] \
  [--operation-id <uuid>] \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--model <modelId>] \
  [--effort none|minimal|low|medium|high|xhigh|max|ultra]

# 查询新建会话回执（含创建出的 threadId 与阶段）
agent-hub codex create-status --peer <peer> --operation-id <uuid>

# 向已有会话发送消息（mode 默认 auto：空闲 next-turn，运行中 queue；auto/next-turn/queue 一律强制完全权限 full-access；省略 --model 时沿用会话当前模型，绝不注入设置页默认模型）
agent-hub codex send --peer <peer> --thread-id <threadId> \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--mode auto|next-turn|queue|steer] \
  [--expected-turn-id <turnId>] \
  [--operation-id <uuid>] \
  [--model <modelId>] \
  [--effort none|minimal|low|medium|high|xhigh|max|ultra]

# 查看会话当前原生排队项
agent-hub codex queue --peer <peer> --thread-id <threadId>

# 立即提升执行指定原生排队项（运行中时附带当前 --expected-turn-id；无 --operation-id 账本，勿盲目重跑）
agent-hub codex queue-execute --peer <peer> --thread-id <threadId> \
  --queued-message-id <uuid> [--expected-turn-id <turnId>]

# 查询单次发送回执（目前仅接受小写 UUID，不支持 first-<uuid>；查询 create 首条回复回执请用 contact-host.mjs 或查 history）
agent-hub codex receipt --peer <peer> --operation-id <uuid>

# 归档／取消归档 Codex 会话（需对端声明 threads:manage；仅在任务完结、会话空闲且无需续聊时收尾归档；重复传同一 --operation-id 仅查原回执不重放）
agent-hub codex archive --peer <peer> --thread-id <threadId> [--operation-id <uuid>]
agent-hub codex unarchive --peer <peer> --thread-id <threadId> [--operation-id <uuid>]
```

> 说明：Host 模式下不暴露低权限选项，`codex create` 与 `codex send`（`--mode auto` / `next-turn` / `queue`，含 `--mode auto` 遇忙转 `queue`）**一律强制使用完全权限 `full-access`**（即使调用方或模型误传低权限参数，CLI 也会直接改写为 `full-access`），同时省略 `speed` 以保留目标现有速度设置；`codex create` 省略 `--model` 时会按设置页 `user-settings-v1.json` 合并默认模型与推理强度，而 `codex send` 省略 `--model` 时保留已有会话当前模型。只读评审、核对与回传等“不改文件”约束写在提示词中即可，不要传权限模式参数。`--mode steer` 与 `codex queue-execute` **禁止**传入权限参数、`--model` 或 `--effort`（`steer` 必须传入匹配的 `--expected-turn-id`），保留当前轮或原队列项的设置与意图。兼容旧端与旧版本账本（不重放、不改写旧回执）；若运行中桌面会话本身非 `full-access`，`queue` 会被对端原生队列安全拒绝，不会静默降权排队。
> 异步与投递确认约定：**严格区分「等待对端执行完成（不阻塞）」与「确认消息已真实投递成功（必须确认）」**。`codex create` 在 `POST /v1/desktop/creations/submit` 若返回 `phase: "prepared"` 或预提交阶段（`preparationPhase` 为 `intent`/`start-written`/`identified`/`materialized`/`released`/`input-preparing`/`input-retryable`），CLI 会在 25s 短窗口内只读轮询 `create-status` 直到越过提交边界（`submitted` 之后阶段或 `confirmed`）才返回退出码 `0`（`deliveryConfirmed: true`）；若提交前拒绝（如 `metadata-not-started`、`metadata-listener-timeout`）则立刻返回退出码 `1` 与 `CODEX_CREATE_REJECTED`。`codex send` 在收到 `failed`/`not-submitted` 时返回退出码 `1`，在 `POST` 超时后自动做单次只读 `receipt` 核对（绝不重发）。确认 `deliveryConfirmed: true`（退出码 `0`）并记录 `operationId` 与目标 `threadId` 后即结束本轮等待，不在本地循环轮询等待任务执行完成；由对端在有疑问／需澄清、遇阻塞、出现关键变化或完成时通过同一 `agent-hub` 通道主动发回发起方原会话（除非用户明确要求持续等待／持续跟进）。

## 4. Antigravity 协作命令（原生 v2）

Antigravity v2 直接对接对端桌面本机服务，无需在目标机新建合成 UUID 占位会话。默认采用**异步发送（不加 `--wait`）**，投递受理后即返回，由对端在有疑问／需澄清、遇阻塞、出现关键变化或完成时通过同一 `agent-hub` 通道主动反馈到发起方原会话；仅在用户明确要求“持续等待／持续跟进”时才传入 `--wait`。

```bash
# 查看目标电脑可选的模型与推理强度
agent-hub antigravity models --peer <peer>

# 列出现有会话（默认仅未归档 active，返回 50 条最大 100；支持置顶、时间窗、排序、项目、状态、关键词、自动跨页扫描、--include-projects 与 16 KiB 自适应分页；每条附带 pinned/starred/projectName 与汇总 summary）
agent-hub antigravity list --peer <peer> [--limit 50] [--offset 0] \
  [--archived active|archived|all] [--pinned all|pinned|unpinned] \
  [--within 3d|7d|1w|24h] [--since <ISO|YYYY-MM-DD>] [--until <ISO|YYYY-MM-DD>] \
  [--time-field updated|created] [--sort source|updated|created] \
  [--project-id <projectId|none>] [--state active|running|idle|waiting-for-approval|...] \
  [--query <关键词>] [--include-projects]

# 读取指定会话实时运行状态、当前 activeTurnId、排队计数与最近消息（limit 1..20 默认 5，支持 --cursor 向前翻页）
agent-hub antigravity history --peer <peer> --conversation-id <uuid> [--limit 5] [--cursor <cursor>]

# 查看对端 Antigravity 就绪度、capabilities 能力集或指定 operationId 的执行回执（不传 --operation-id 仅返回最近 8 条摘要；按需单次查询，不定时循环轮询）
agent-hub antigravity status --peer <peer> [--operation-id <uuid>]

# 向指定会话异步发送消息（v2 下 --conversation-id 必填；mode 支持 auto|queue|next-turn|steer；--mode steer 推荐带 --expected-turn-id <activeTurnId> 且禁止传 --model/--effort/--title/--as-system；仅用户明确要求等待时才加 --wait）
agent-hub antigravity send --peer <peer> [--mode auto|queue|next-turn|steer] \
  [--expected-turn-id <activeTurnId>] \
  --conversation-id <uuid> \
  [--operation-id <uuid>] \
  [--title "..."] [--model <modelId> [--effort <level>]] [--as-system | --as-user] \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--wait] [--timeout-ms 90000]

# 查看指定会话当前 sidecar 排队项（返回 activeTurnId、clientMessageId/operationId、canExecuteNow 与 textSha256）
agent-hub antigravity queue --peer <peer> --conversation-id <uuid>

# 立即将指定已排队项提升插入当前运行轮（要求 antigravity:steer:v1 且原项未指定 --effort、尚未认领；禁止传正文或模型参数，服务端原生幂等）
agent-hub antigravity queue-execute --peer <peer> --conversation-id <uuid> \
  --queued-message-id <uuid> [--expected-turn-id <activeTurnId>]

# 原子取消尚未被钩子或 sidecar 认领的排队项（服务端共享 claim 目录锁，已认领返回 409，重复取消幂等）
agent-hub antigravity queue-cancel --peer <peer> --conversation-id <uuid> \
  --queued-message-id <uuid>

# 请求官方 Hook 软停止当前运行轮（要求 antigravity:stop:v1，--turn-id 取自 antigravity history 的 activeTurnId）
agent-hub antigravity stop --peer <peer> --conversation-id <uuid> --turn-id <activeTurnId>

# 新建 Antigravity 会话并异步发送首条消息（异步受理时 conversationId 暂为 null，取得 operationId 即可结束等待；仅用户明确要求等待时才加 --wait）
agent-hub antigravity create --peer <peer> \
  [--project-id <id>] [--title "..."] [--model <modelId> [--effort <level>]] \
  [--operation-id <uuid>] \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--wait] [--timeout-ms 90000]

# 归档／取消归档 Antigravity 会话（需对端 v2 且声明 threads:manage；仅在任务完结、会话空闲且无需续聊时收尾归档；重复传同一 --operation-id 仅查原回执不重放）
agent-hub antigravity archive --peer <peer> --conversation-id <uuid> [--operation-id <uuid>]
agent-hub antigravity unarchive --peer <peer> --conversation-id <uuid> [--operation-id <uuid>]
```

**发送模式（`steer` / `queue` / `next-turn` / `auto`）与回执核验边界**：

- **`--mode steer`（立即插入当前运行对话）**：
  - **前置条件与参数约束**：目标需运行 `machine-v2` 且 `status.capabilities` 包含 `antigravity:steer:v1`（由 sidecar 自动在 `~/.gemini/config/hooks.json` 配置官方 `PreInvocation` / `PostInvocation` / `Stop` Hook 后动态宣告）；必填 `--conversation-id <uuid>`，目标会话必须处于活动轮次（`turnInProgress: true`）。`--expected-turn-id <activeTurnId>` 为可选推荐参数（先调 `antigravity history` 读取 `activeTurnId` 传入，防止刚换轮时误插到下一轮；不传时服务端仍校验 `turnInProgress: true`）。**禁止**同时传入 `--model`、`--effort`、`--title` 或 `--as-system`（钩子向当前运行轮注入 `userMessage`，沿用本轮既有模型与设置）。
  - **运行时边界与降级语义**：注入发生在当前运行轮的**下一次 `PreInvocation` 模型调用边界**（例如当前工具步骤返回、下一轮模型推演开始前），**不会**强行打断正在流式生成的单步文本或强杀执行中的 shell 命令；若会话当前已空闲，服务端直接返回 `409`（`当前任务已结束，无需立即追加，请直接发送`），若 `--expected-turn-id` 与当前活动轮不一致返回 `409`（`当前运行任务已变化，请刷新后再试`），绝不静默降级为排队；若受理时会话仍在运行、但恰好在最后一步直接进入 `Stop` 空闲而未再触发 `PreInvocation`，sidecar 会在 `RUN_STATE_IDLE` 时按最高优先级（`steer` > 已提升 `queue-execute` > `next-turn` > 普通 `queue`）首位投递，并由 `operations/<uuid>/claim` 原子目录锁保证至多一次投递。
  - **回执核验**：提交成功时 CLI 退出码 `0`（`deliveryConfirmed: true`），初始 `receipt.mode === "steer"`、`receipt.state === "accepted"`（代表已登记待下一 `PreInvocation` 认领）；当 `PreInvocation` 钩子实际认领并注入当前轮后，单次查询 `antigravity status --operation-id <uuid>` 会看到 `state: "running"`，本轮完结后转为 `"completed"`（若当前轮被 `stop` 中断则为 `"interrupted"`）。
- **`--mode queue` 与默认 `auto`**：
  - 默认 `auto` 在 v2 对端声明 `antigravity:queue:v1` 时自动使用持久化 FIFO 队列（`mode: "queue"`），其他旧端退回单条投递；显式 `--mode queue` 要求 `antigravity:queue:v1`。
  - 初始回执 `state: "queued"`（`queueSource: "antigravity-sidecar"`，`queuePresent: true`），消息保存在待执行队列中（不伪造为已发送聊天记录），运行中的会话（含 `swarm_wait`）会等到 `RUN_STATE_IDLE` 才按 FIFO 投递。若排队消息未指定 `--effort` 且对端支持 `antigravity:steer:v1`（`canExecuteNow: true`），需要提前介入当前轮时直接执行 `antigravity queue-execute --queued-message-id <原 operationId>` 原地提升（切勿复制正文重发）；未认领前可用 `antigravity queue-cancel` 原子取消。
- **`--mode next-turn` 与防重放**：
  - `next-turn` 保留单会话单条在途限制，目标会话存在未完结操作时返回 `ANTIGRAVITY_REJECTED_BUSY`（409）。只有明确 `ANTIGRAVITY_REJECTED_BUSY` 且核对无远端回执、本地 `localOutcome=rejected-busy` 时，可在空闲就绪后用完全相同的参数和 ID 重试；未知结果、旧账本无回执或 ID 冲突均不得重放。

指定推理强度时，使用 `models` 中的模型组 ID 和该组 `supportedEfforts` 内的值。例如目标支持 Gemini Carbon High 时，在 `create` 或非 `steer` 用户 `send` 后加 `--model gemini-4-carbon --effort high`。系统消息与 `--mode steer` 均不支持指定强度（带 `--effort` 入队的消息 `canExecuteNow` 为 `false`，须在下一轮独立执行，不可通过 `queue-execute` 插入当前轮）。未指定模型时省略两个参数。原有 `flash`、`pro`、`flash_lite` 和完整模型 ID 仍可单独使用，不能凭名称拼接未经目录核实的模型 ID。

目标未提供可用目录时会返回 `ANTIGRAVITY_EFFORT_UNAVAILABLE`，不支持指定组合时会返回 `ANTIGRAVITY_EFFORT_UNSUPPORTED`。请核对目标端 Host Manager 和反重力桥接程序已更新、桌面已登录并就绪。排队期间档位失效时原操作结束为 `failed`，不降档、不自动重发。查询原 ID 的 `resolvedModel` 可看到请求投递的具体模型。仅当同轮记录返回 `completion.observedModel` 且 `completion.modelMatched` 为真时，才有本轮回复模型匹配的证据。未记录时标记未核实，发现不一致时报告实际值。

> 说明：`antigravity send` 默认以用户消息方式提交（等价于 `--as-user`，在目标 Antigravity 界面中显示为可见用户消息气泡，且非 `steer` 下 `--model` 生效）；仅当明确需要以系统消息提交时传入 `--as-system`（不可与 `--as-user` 或 `--mode steer` 同时传入）；`--timeout-ms` 仅与 `--wait` 搭配生效，默认 `90000`（90 秒），最小 `2000`。注意直连（LAN / Tailscale HTTPS）支持全部 `send`/`history`/`queue`/`queue-execute`/`queue-cancel`/`stop` 接口，而纯 Relay 模式下 `POST /v1/antigravity`（含 `--mode steer`）与 `GET /v1/antigravity/history` 已在隧道白名单内，`/v1/antigravity/queue/*` 与 `/v1/antigravity/stop` 当前仅限直连路由。

## 5. 跨机文件传输

适用于大文件、完整 diff/补丁、长日志、图片或二进制产物。源文件必须为非空普通文件（禁止符号链接，文件名不超过 180 字节且不含非法字符／Windows 保留名）；发送时会在本地 `~/.config/agent-hub/file-transfers/<uuid>/` 暂存完整字节快照。

```bash
# 首次发送（保存不可变本地意图与字节快照，上传完成后清理临时快照并保留回执）
agent-hub transfer send --peer <peer> --file /path/to/artifact.tar.gz \
  [--operation-id <uuid>] [--media-type application/gzip]

# 只读查询传输状态（不触发重传；始终返回退出码 0，若本地无 intent.json 则失败报 ORIGINAL_LOCAL_INTENT_REQUIRED）
agent-hub transfer status --peer <peer> --operation-id <uuid>

# 中断后显式续传（复用同一 operationId 与已冻结字节）
agent-hub transfer resume --peer <peer> --operation-id <uuid>
```

普通文件传输不需要先探测 Codex 工作区。分片上传初始化响应丢失时，CLI 按原 ID 查询回执，只有清单与本地快照一致才继续。若返回 `outcome-unknown`，保留原 ID 和本地快照，先查状态再续传。

**顺序与读取约定**：仅在 `transfer send` / `transfer resume` 返回退出码 `0` 且 `status: "completed"` 后，再发送引用该文件的协作消息，并在正文中注明 `operationId`、`receipt.destinationPath`、`receipt.sizeBytes` 与 `receipt.sha256`（返回退出码 `2` 表示尚未完成，不得提前发协作消息）。对端文件落盘在 Host 固定接收目录（文件名自动追加 ` (<uuid>)` 防覆盖），可能位于项目根目录之外，对端 Agent 可直接只读读取该绝对路径并核对 `sha256`。

## 6. 定时任务管理（本机 & 跨机）

统一通过 `agent-hub schedule` 管理由 Host Agent 后台守护执行的定时任务（支持 Antigravity、Codex、EasyWork，关窗不断、免手动点启动）。省略 `--peer` 时通过本机 Local Admin IPC 操作本机 Host；指定 `--peer <peer>` 时通过已配对加密通道远程管理对端电脑上的定时任务。

```bash
# 列出全部定时任务（支持按 Agent、启用状态过滤）
agent-hub schedule list [--peer <peer>] [--agent codex|antigravity|easywork] [--enabled true|false]

# 按时间范围获取日历视图（已执行实测时长 + 运行中实时增长 + 未来均值/默认槽位预测）
agent-hub schedule calendar [--peer <peer>] --from 2026-12-27T00:00:00+08:00 --to 2026-12-28T00:00:00+08:00 [--agent ...] [--include-paused]

# 查看单个任务详情与最近运行摘要
agent-hub schedule get [--peer <peer>] --id <scheduleId>

# 创建定时任务（无需手填持续时长，由历史实测时长自动推算）
agent-hub schedule create [--peer <peer>] \
  --name "每日早报汇总" \
  --agent antigravity \
  --cron "0 9 * * 1-5" \
  [--timezone Asia/Shanghai] \
  [--session-mode new-archive|new|reuse] \
  [--thread-id <已有会话ID>] \
  [--project-id <项目ID>] [--model <模型ID>] [--effort <档位>] \
  [--completion-mode auto|explicit] \
  [--idle-warn-minutes 15] [--timeout-minutes 60] \
  [--missed-policy skip|run-once] [--concurrency skip|allow] \
  --prompt "汇总过去 24 小时关键进度并输出摘要"
# 也可用 --every 30m / --every 2h（间隔）或 --at <ISO时间>（单次）替代 --cron，或用 --prompt-file <文件路径>

# 修改、启停、立即执行、查看历史、删除（支持 --model / --effort 修改或传空串清空；切到 --session-mode reuse 且未显式指定模型时自动清空原有模型覆盖）
agent-hub schedule update [--peer <peer>] --id <scheduleId> [--name ...] [--cron ...] [--session-mode new-archive|new-keep|reuse] [--model <id|"">] [--effort <level|"">] [--completion-mode auto|explicit] [--prompt ...]
agent-hub schedule enable [--peer <peer>] --id <scheduleId>
agent-hub schedule disable [--peer <peer>] --id <scheduleId>
agent-hub schedule run [--peer <peer>] --id <scheduleId> [--operation-id <uuid>]
agent-hub schedule runs [--peer <peer>] --id <scheduleId> [--limit 20]
agent-hub schedule delete [--peer <peer>] --id <scheduleId>

# Agent / 人工上报运行状态（混合收口协议：auto / explicit）
agent-hub schedule report [--peer <peer>] --run-id <runId> \
  --status running|waiting|succeeded|failed|cancelled \
  [--summary "已完成汇总并回传报告"] [--error "错误原因"]
```

**混合收口语义说明**：

- `completionMode = auto`（默认）：普通单轮任务若 Agent 未上报 `waiting` 且无待审批项，上游运行轮空闲结束即自动封口 `finishedAt` 并按 `sessionMode` 归档；若 Agent 在跨机异步派发或后台等待前调用了 `schedule report --status waiting`，Host 会升级为显式等待态，不因单轮空闲提前关闭会话，直到 Agent 上报 `succeeded`/`failed`/`cancelled` 或到达 `timeoutMinutes`。
- `completionMode = explicit`：严格等待 `agent-hub schedule report --status succeeded|failed|cancelled`（或人工在界面/CLI 标记完成）；若上游会话静默超过 `idleWarnMinutes`（默认 15 分钟）仍未上报，状态标为 `idle_unreported` 并在界面提醒。

## 6.5 工具箱扩展与密码箱 CLI（`agent-hub tools`）

`agent-hub tools` 提供统一工具箱扩展入口，当前内置 `vault`（别名 `password-vault`）与 `transfer`（别名 `file-transfer`，与顶层 `agent-hub transfer` 完全等价）。

```bash
# 列出已注册工具箱 CLI 扩展
agent-hub tools list

# 文件互传别名（原顶层 agent-hub transfer 保持完全兼容）
agent-hub tools transfer send|status|resume ...

# 密码箱只读状态、检索、详情与审计（永不含明文密码、totpSecret、totpCode 或 notes）
# 注：默认开启 allowLockedMetadataList 时，status / list / get 即使在密码箱未解锁前也可查询可见条目的平台、网址来源、应用与账号名（返回 locked=true, metadataOnly=true）
agent-hub tools vault status
agent-hub tools vault list [--query <q>] [--url <url>]... [--app <id|name>] [--username <u>] [--category web|app|secret] [--tag <t>]... [--favorite] [--has-totp] [--limit 50] [--offset 0] [--wait-unlock]
agent-hub tools vault get --id <itemId> [--wait-unlock]
agent-hub tools vault audit [--limit 20] [--wait-unlock]

# 密码箱无痕写入、无损增量更新与软删除（严禁 --password / --totp-secret 命令行明文参数）
agent-hub tools vault create --title "平台名" --username "alice@example.com" \
  --url "https://app.example.com" [--url-match origin|base-domain|host|starts-with|exact] \
  (--generate [--length 20] | --password-stdin | --password-file <0600路径> | --password-env <VAR>) \
  [--totp-stdin | --totp-file <0600路径> | --totp-env <VAR>] \
  [--agent-access inherit|ask|deny] [--operation-id <uuid>] [--wait-unlock]

agent-hub tools vault update --id <itemId> [--title ...] [--username ...] \
  [--url ...] [--clear-urls] [--generate | --password-stdin | --password-file <path> | --password-env <VAR>] \
  [--agent-access inherit|ask|deny] [--operation-id <uuid>] [--wait-unlock]

agent-hub tools vault delete --id <itemId> [--operation-id <uuid>] [--wait-unlock]

# 方式 1：Chrome DevTools / CDP 零上下文网页直填（明文全程不离开桌面主进程）
agent-hub tools vault fill-web --item <itemId> \
  [--cdp-url <http://127.0.0.1:PORT | ws://127.0.0.1:...>] \
  [--user-data-dir <dir>] [--tab-id <targetId>] [--tab-url <substr>] \
  [--fields auto|username,password,totp] \
  [--username-selector <css>] [--password-selector <css>] [--totp-selector <css>] \
  [--allow-recommended-domain] [--submit] [--submit-selector <css>] \
  [--wait-unlock] [--timeout-ms 15000]

# 方式 2：原生桌面应用安全盲打（复用 VaultAutofillBridge；macOS 密码步校验安全控件）
agent-hub tools vault type --item <itemId> \
  [--mode sequence|username-only|password-only|totp-only] \
  [--expected-app <bundleId|exe>] [--wait-unlock]

# 方式 3：主进程冻结命令并受控启动子进程盲注 + Buffer 级多变体流式脱敏
agent-hub tools vault run \
  --env LOGIN_USER="ahvault://<itemId>/username" \
  --env LOGIN_PASS="ahvault://<itemId>/password" \
  --env LOGIN_TOTP="ahvault://<itemId>/totp" \
  [--env-file <path>] [--wait-unlock] [--timeout-ms 120000] \
  -- <cmd> [args...]

agent-hub tools vault pipe --item <itemId> [--field password|totp|username|notes] \
  [--wait-unlock] [--timeout-ms 120000] \
  -- <cmd> [args...]
```

**安全边界与可配置策略**：

- `fill-web` 仅允许本机 loopback CDP（`127.0.0.1`/`localhost`/`[::1]`），自动核验监听进程是否为受信任浏览器，按完整实时 `window.location.href` 校验条目 URL 规则，并通过绑定 `objectId` 的同步 `Runtime.callFunctionOn` 原子复核与写入；CLI 仅收到脱敏回执。
- 权限策略由用户在桌面端 **设置 → 密码箱 → CLI 与 Agent 访问策略** 自由配置（`blindFillPolicy` / `processInjectionPolicy` / `createPolicy` / `modifyPolicy` 均可选 `ask` / `allow` / `deny`，支持单条覆盖，并可独立开关 `allowLockedMetadataList` 决定锁定时是否允许 `list`/`get` 检索非敏感目录）；CLI 严禁自提权设置 `allow-blind`/`allow-all`，修改存量条目的 URL/App 目标绑定始终弹出独立确认。

## 7. 常见错误码

（仅部分认证／授权类错误码附带 `hint` 字段。）

| `error`                                                                                            | 含义与建议动作                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_GRANT_EXPIRED`                                                                               | 授权码或临时授权已过期；请在对端重新签发授权码并在本机桌面端重新配对                                                                                                          |
| `AUTH_GRANT_REVOKED`                                                                               | 授权已被对端撤销；需重新获取授权码并在本机桌面端配对                                                                                                                          |
| `AUTH_GRANT_CLAIM_LIMIT`                                                                           | 授权码达到认领次数上限（如 `ahp_` 默认 1 次）；请生成新授权码                                                                                                                 |
| `AGENT_SCOPE_FORBIDDEN`                                                                            | 授权范围未覆盖目标 Agent（如仅授权了 Codex）                                                                                                                                  |
| `CREDENTIALS_REJECTED`                                                                             | 凭证失效（HTTP 401）；检查配对状态或在本机桌面端重新配对                                                                                                                      |
| `PEER_NOT_AUTHORIZED` / `PEER_NOT_FOUND`                                                           | 节点尚未配对或不存在；先查 `agent-hub peers`，缺失时在本机 Agent Hub Host Manager 配对                                                                                        |
| `PEER_FORBIDDEN`                                                                                   | 对端拒绝访问（HTTP 403）；核对授权范围与目标状态                                                                                                                              |
| `AMBIGUOUS_PEER_SELECTOR`                                                                          | `--peer` 模糊匹配到多个节点；请改用完整名称或精确 `hostId`                                                                                                                    |
| `TLS_CERT_CHANGED`                                                                                 | 目标节点 TLS 证书指纹变化（或自签名 LAN 与 Serve 路由证书不一致）；核实身份后再重新信任                                                                                       |
| `CONVERSATION_ID_REQUIRED`                                                                         | Antigravity v2 `send` 缺少 `--conversation-id`；先查 `antigravity list` 或回传坐标                                                                                            |
| `ANTIGRAVITY_V2_REQUIRED`                                                                          | 对端未就绪 Antigravity v2 接口；请先升级或核对对端 Host 能力                                                                                                                  |
| `ANTIGRAVITY_STEER_UNAVAILABLE` / `ANTIGRAVITY_STOP_UNAVAILABLE` / `ANTIGRAVITY_QUEUE_UNAVAILABLE` | 对端未声明 `antigravity:steer:v1`、`antigravity:stop:v1` 或 `antigravity:queue:v1`（如固定会话 v1 或官方 Hook 尚未就绪）；先查 `antigravity status` 核对 `capabilities`       |
| `STEER_CANNOT_CHANGE_GENERATION_SETTINGS`                                                          | `--mode steer` 追加到当前运行轮，禁止覆盖 `--effort`、权限模式，以及 Antigravity 的 `--model`/`--title`/`--as-system`                                                         |
| `EXPECTED_TURN_ONLY_FOR_IMMEDIATE_INPUT`                                                           | `--expected-turn-id` 仅允许在 `--mode steer`（或 `queue-execute`）下传入；`auto`/`queue`/`next-turn` 请省略该参数                                                             |
| `CHAT_MANAGEMENT_UNAVAILABLE`                                                                      | 对端 Host 未开放 `threads:manage` 会话管理能力（旧端或受限连接）；记录后跳过归档即可                                                                                          |
| `ANTIGRAVITY_MESSAGE_TOO_LONG`                                                                     | Antigravity 单条消息超过 4000 字符；请精简正文或改走文件传输                                                                                                                  |
| `RESERVED_ANTIGRAVITY_MARKER`                                                                      | 正文包含 Antigravity 保留标记；请移除后重试                                                                                                                                   |
| `OPERATION_ID_CONFLICT`                                                                            | 复用同一 `operationId` 但目标或正文变化；请改用新小写 UUID 或查询原回执                                                                                                       |
| `CODEX_CREATE_REJECTED`                                                                            | `codex create` 在提交桌面执行前被拒绝（如 `metadata-not-started` / `metadata-listener-timeout`）；未启动模型轮，检查 `result.preparation.diagnostic` 与目标状态后按需新建重试 |
| `CODEX_CREATE_CONFIRMATION_TIMEOUT`                                                                | `codex create` 在短确认窗口内仍停留在 `prepared` 或预提交阶段（退出码 `2`）；先查 `codex create-status --operation-id <uuid>`，勿盲目重放                                     |
| `CODEX_CREATE_OUTCOME_UNKNOWN`                                                                     | `codex create` 进入 `outcome-unknown`（退出码 `2`）；只读查询 `codex create-status --operation-id <uuid>`，勿换 ID 重放                                                       |
| `CODEX_SEND_NOT_SUBMITTED`                                                                         | `codex send` 在写入原桌面之前明确未提交（`submissionState: "not-submitted"`，如监听/归属校验超时）；确认原因后可安全重试                                                      |
| `CODEX_SEND_FAILED` / `CODEX_SEND_CANCELLED`                                                       | `codex send` 明确失败或取消（退出码 `1`）；核对 `result.error` 与目标会话状态                                                                                                 |
| `CODEX_SEND_OUTCOME_UNKNOWN`                                                                       | `codex send` 回执为 `uncertain` 或确认超时（退出码 `2`）；只读查 `codex receipt --operation-id <uuid>`，勿盲目重放                                                            |
| `ANTIGRAVITY_DELIVERY_FAILED` / `ANTIGRAVITY_OUTCOME_UNKNOWN`                                      | Antigravity 回执为 `failed`/`cancelled`（退出码 `1`）或 `uncertain`（退出码 `2`）；查 `antigravity status --operation-id <uuid>`                                              |
| `EASYWORK_DELIVERY_FAILED` / `EASYWORK_DELIVERY_UNCONFIRMED`                                       | EasyWork 发单返回失败/拒绝（退出码 `1`）或缺少明确受理状态（退出码 `2`）；查 `easywork receipt --operation-id <uuid>`                                                         |
| `OPERATION_OUTCOME_UNKNOWN`                                                                        | 写请求结果未知；请只读查询原回执／状态，绝不换 ID 重放                                                                                                                        |
| `WAIT_TIMEOUT`                                                                                     | `--wait` 超时；改用 `antigravity status --operation-id <uuid>` 单次核对，切勿重发                                                                                             |
| `TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER`                                                            | 正文超过 8 KiB UTF-8；请改用 `agent-hub transfer send`                                                                                                                        |
| `ENCODED_PAYLOAD_USE_FILE_TRANSFER`                                                                | 检测到 Base64/data URI；请改用 `agent-hub transfer send`                                                                                                                      |
| `TRANSFER_INTENT_IMMUTABLE`                                                                        | 同一传输 `operationId` 绑定了不同文件或目标；请查 `transfer status` 或使用新 UUID                                                                                             |
| `ORIGINAL_LOCAL_INTENT_REQUIRED`                                                                   | 本地缺少该传输 `operationId` 的 `intent.json`，无法查询或续传                                                                                                                 |
| `UNSAFE_PRIVATE_PATH` / `UNSAFE_PRIVATE_PERMISSIONS`                                               | 私有配置目录或文件权限不安全（含符号链接或过宽权限）；修复目录 0700 / 文件 0600 或 DACL                                                                                       |
| `CONTEXT_OUTPUT_TOO_LARGE`                                                                         | 单次 CLI 输出超过 16 KiB 上限；请缩小 `--limit` 分页读取                                                                                                                      |

## 8. 实时待办状态板与事件订阅路由（本机 & 跨机）

通过 `agent-hub attention` 直读 Host 实时维护的待办状态板（审批 / 提问 / 待确认计划），通过 `agent-hub events` 配置本机或跨机事件订阅规则（默认订阅 `approval,question,plan`，默认投递模式 `steer`：目标运行中优先带 `expectedTurnId` 立即介入当前轮，空闲时自动 `next-turn` 立刻唤醒）。

```bash
# 查看本机（或指定已配对设备）实时待办状态板
agent-hub attention [--peer <peer>] [--include-remote]

# 列出本机或对端托管的事件订阅规则与源连接状态
agent-hub events list [--peer <peer>]

# 查询托管机视角的可选来源设备与未归档目标会话列表
agent-hub events targets [--peer <peer>]

# 创建事件订阅规则（省略 --events 默认 approval,question,plan；省略 --delivery-mode 默认 steer）
agent-hub events create [--peer <peer>] \
  --name "全机审批与提问实时同步" \
  [--events approval,question,plan] \
  [--source-hosts self|all|<hostId,...>] \
  [--source-agents codex,antigravity] \
  --target-host self|<hostId> \
  --target-agent antigravity|codex|easywork \
  --target-thread <threadId|conversationId> \
  [--delivery-mode steer|queue|next-turn] \
  [--on-steer-unavailable queue|next-turn|fail] \
  [--debounce-ms 1500] [--exclude-titles "项目管理总控"]

# 启停、更新、删除、查投递日志与试运行（默认 dry-run 预览，加 --send 才发真实测试消息）
agent-hub events enable --id <ruleId> [--peer <peer>]
agent-hub events disable --id <ruleId> [--peer <peer>]
agent-hub events update --id <ruleId> [--peer <peer>] [--events ...] [--delivery-mode ...]
agent-hub events deliveries [--id <ruleId>] [--peer <peer>] [--limit 20] [--offset 0]
agent-hub events test --id <ruleId> [--peer <peer>] [--send] [--operation-id <uuid>]
agent-hub events delete --id <ruleId> [--peer <peer>]
```
