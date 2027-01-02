---
name: agent-hub
description: 使用 Agent Hub Host Manager 配套的统一 CLI（agent-hub）在局域网或 Tailscale HTTPS 下发现、核验并与已配对电脑上的 Codex、Antigravity 和 EasyWork 协作：列出节点、探测能力、配对 EasyWork、读写工作区/模型/历史、查询会话待办、处理审批和回答问题、新建或续聊会话、原生队列调度、任务收尾归档、跨机文件传输，以及处理永久/临时授权码状态。默认采用“异步派发 + 对端同通道主动回传”模式（非明确要求不持续轮询等待），并在已授权 Scope 内免重复确认授权。适用于跨电脑分派任务、同步进展、查询状态或协作联调。
---

# Agent Hub 跨机协作（统一 CLI）

本技能面向已安装 **Agent Hub Host Manager** 桌面端的生产环境，通过随应用自动安装的零依赖命令 `agent-hub` 与局域网／Tailscale 上已配对的 **Codex**、**Antigravity** 和 **EasyWork** 节点协作（EasyWork 走其原生 `:4319` EWDAP/1 + X25519/AES-256-GCM 加密 `WSS /channel` 协议，并统一复用 `~/.config/agent-hub/` 凭据存储）。配对凭据存储在当前用户私有目录 `~/.config/agent-hub/`（`peers-v2.json`、`credentials-v2.json`），全程无 macOS Keychain 弹窗、免重复授权。

> 如需首次部署/升级本机或远端 Host 服务、排查系统自启与底层网络，改用 `cross-host-agent-coordination` 技能。若非登录子 Shell 提示 `agent-hub: command not found`，可直接调用绝对路径（macOS/Linux：`~/.local/bin/agent-hub` 或 `node ~/.local/share/agent-hub/companion/cli/agent-hub.mjs`；Windows：`%LOCALAPPDATA%\agent-hub\bin\agent-hub.cmd`）。

日常协作使用本技能的统一 CLI 和下方消息头。旧的 `codex-host-connect` 入口已退役，不读取历史包中的模板。Host 新建、续聊、分支和恢复均沿用目标速度设置。用户未明确指定速度时，省略 `speed`、`serviceTier` 和 `service_tier`，不覆盖已有设置，不因速度重放。

> **调用纪律（禁止绕过 CLI 翻源码）**：所有跨机查询与控制一律通过本机已安装的 `agent-hub` CLI 完成。若不确定当前本机安装版本支持的参数，先执行 `agent-hub version` 或 `agent-hub --help` 核对；遇到已安装版本缺少某参数、字段或能力时（如旧版 CLI 尚未随桌面端更新，或某端暂未提供远程 `pin/unpin`），**直接如实向用户汇报当前 `cliVersion` 与能力边界，严禁去翻项目源码、import 内部 `service-runtime/dist` 模块硬拼请求，也严禁手动覆盖刷新本机 CLI**。各命令的完整参数、返回字段清单与能力边界表见 [CLI 命令参考](references/cli-reference.md)。

## 常用工作流

### 查单个会话时先看待审批和待回答问题

**先向用户报告 `attention` 中的待办，再说明任务进度。** 即使运行状态为 `idle`，也可能仍有异步问题。用 `agent-hub codex status --peer <peer> --thread-id <id>` 查询，EasyWork 将 `codex` 换成 `easywork`，Antigravity 使用 `agent-hub antigravity status --peer <peer> --conversation-id <id>`。三端的 `history` 和 `approvals` 也会优先显示待办。

- 🔴 `requiresAction: true` 时，查看 `pendingApprovals` 的具体操作和授权范围，以及 `pendingQuestions` 的题目与选项。两类请求可能同时存在。只在当前任务的明确授权范围内使用 `approve`、`deny` 或 `answer`，逐项核对目标和待办自身的 `requestId`、`turnId`。[命令示例与回执核对](references/cli-reference.md#单个会话的待办与处理)
- ⚠️ `requiresAction: null` 或 `pendingDetailsComplete: false` 时，说明未确认的部分。不要根据历史文本猜测审批，或把运行结束当成问题已答完。只有 `requiresAction: false` 表示本次快照未报告待办。
- `status` 只查询，不自动批准或回复。需要对指定问题作答时用 `answer` 关联原请求，普通 `send` 不会提交问题卡。结果未知时查原请求和回执，避免重复提交。

### 已有对话的消息何时执行

每次续聊、追问、答复和回传前，发送方模型先读目标会话的最近上下文和实时状态。**如果等到本轮结束才看到这条消息，对方会不会做错、白做或一直等下去？** 用户指定了时机就按其指示，否则由模型决定，无需再问是否插队。异步派发只决定发送方是否等待。对支持 `--mode` 的目标，显式选择接收方的处理时机。

- **立即介入当前轮**。澄清当前疑问、纠正目标或做法、要求暂停某一步、收窄范围或解除阻塞时，直接用 `--mode steer`（Codex / EasyWork 必传 `--expected-turn-id <当前 turnId>`；Antigravity 推荐先跑 `antigravity history` 取 `activeTurnId` 传 `--expected-turn-id <activeTurnId>`，亦支持省略以直接校验活动轮次）追加到同一任务，不要先排队。即使标为“最终交付”，对方正等这个结果才能继续，也应立即追加。混合指令先写当前纠正，再写后续条件，例如“改用 B 环境，先别发布，验证完再整理报告”。
- **可以等本轮结束**。例如“这轮跑完再整理报告”或不影响当前决策的常规进展，运行中用 `--mode queue`。
- **目标已空闲**。确认没有活动轮次且新消息仍有用，选 `--mode next-turn`。
- **同一条消息已经排队**。用 `queue`（`codex queue` / `antigravity queue`）查询原项。只有需要提前处理且原项可执行（`canExecuteNow: true`）时才用 `queue-execute` 提升。此操作会执行原消息，禁止复制正文再发。

Codex、EasyWork 与 Antigravity（v2 对端声明 `antigravity:queue:v1` 时）省略 `--mode` 均会走 `auto`（遇忙排队，不会自动选 `steer`）。发送前核对原 owner、能力（Codex `steer`、EasyWork 原生通道、Antigravity `antigravity:steer:v1`）和准确轮次，按 [CLI 命令参考](references/cli-reference.md) 操作。旧端未开放对应能力（如旧版 Antigravity `bound-v1` 或官方 `PreInvocation` Hook 尚未就绪）、轮次已结束／已变化或正等待桌面审批时，核对实际状态并说明即时介入的限制，不静默改排队。记录选择理由和实际回执，结果未知先查原操作。追加受理不代表已中断正在流式输出的当前步或执行中的工具（Antigravity `steer` 在当前运行轮的下一次 `PreInvocation` 钩子边界注入；若本轮恰好刚结束未再触发 `PreInvocation`，sidecar 会在转入空闲时优先首位投递，共享 `claim` 原子锁保证绝不重复投递）。

### 常用命令

1. **查看已配对节点、核验可达性与一键全景巡检**
   ```bash
   agent-hub peers
   agent-hub probe --peer <名称|别名|hostId>
   agent-hub audit --peer <名称|别名|hostId> [--within 24h] [--inspect-idle 8]
   ```
   - `agent-hub audit` 单次聚合目标机所有已授权 Agent（Codex / Antigravity / EasyWork）的活跃任务 + 近窗内按 `updatedAt` 倒序最新会话 + 定时任务（`schedule list`），并自动穿透读取最近 `idle` 会话末尾消息以捕获 `<decision>NOTIFY</decision>`、`hold`、`401`/配额耗尽等隐性受阻信号（16 KiB 内完整返回覆盖度 `coverage`）。
2. **与对端 Codex 协作（默认异步派发）**
   - 先只读查询项目、会话与可用模型：`agent-hub codex workspace --peer <peer>`（默认仅返回未归档会话，每条含 `pinned` / `updatedAt` / `projectName`，支持 `--pinned`、`--archived`、`--within`、`--state`、`--project-id`、`--query`、`--threads-only`）、`agent-hub codex models --peer <peer>`
   - 独立新任务优先新建专用会话：`agent-hub codex create --peer <peer> [--project-id <id>] [--model <id>] [--effort <level>] --text "..."`（省略 `--model` 时自动读取本机 `~/.config/agent-hub/user-settings-v1.json` 中为 Codex 配置的默认模型与推理强度；未配置则沿用目标终端默认）
   - 续聊或回传先用 `agent-hub codex history --peer <peer> --thread-id <id>` 核对当前任务、状态和 `turnId`，按[消息时机](#已有对话的消息何时执行)选择模式。
   - 当前轮需要澄清或纠正时用 `agent-hub codex send --peer <peer> --thread-id <id> --operation-id <uuid> --mode steer --expected-turn-id <turnId> --text-file <消息文件>`。排队或开启新轮时将模式参数和轮次参数一起换成 `--mode queue` 或 `--mode next-turn`（对已有会话 `send` 省略 `--model` 时绝不注入设置页默认模型，保持原会话模型；仅在显式传 `--model` 时切换）。
   - 用 `codex queue` 查队列、`codex receipt` 查回执。只有决定提升原项时才执行 `codex queue-execute`。
   - 任务完结且不再需要该分派会话时收尾归档：`agent-hub codex archive --peer <peer> --thread-id <id>`（需要恢复时用 `codex unarchive`）。
3. **与对端 EasyWork 协作（原生 `:4319` 加密通道，默认异步派发）**
   - 配对本机或局域网 EasyWork（免密直连模式直接传 `--endpoint`，配对码模式传 `--pairing-uri` 或 `--code`）：
     `agent-hub easywork pair --endpoint https://<ip>:4319 [--alias <别名>]`
   - 只读查询项目、会话与可用模型：`agent-hub easywork workspace --peer <peer>`、`agent-hub easywork models --peer <peer>`
   - 新建会话并派发任务（省略 `--permission-mode` 默认完全权限 `allow_all`；需逐步审批时可显式传 `--permission-mode confirm_high_risk` 或 `confirm_every_operation`）：`agent-hub easywork create --peer <peer> [--project-id <id>] [--permission-mode allow_all|confirm_high_risk|confirm_every_operation] [--text "..."] [--model <id>]`
   - 续聊或回传按[消息时机](#已有对话的消息何时执行)显式选择模式。当前轮需要介入时用 `agent-hub easywork send --peer <peer> --thread-id <id> --operation-id <uuid> --mode steer --expected-turn-id <turnId> --text-file <消息文件>`。排队或开启新轮分别用 `--mode queue` 或 `--mode next-turn`，省略轮次参数。
   - 远程权限审批（免抢鼠标/桌面弹窗）：先查 `agent-hub easywork approvals --peer <peer> --thread-id <id>` 获取待确认项与 `requestId`，核对 `title` / `canonicalTarget` / `approvalScopePolicy` 后调用 `agent-hub easywork approve --peer <peer> --thread-id <id> --request-id <requestId> [--decision approve|allow_once|allow_for_session|deny] [--remember]` 或 `agent-hub easywork deny --peer <peer> --thread-id <id> --request-id <requestId>`（传同一 `--operation-id` 幂等不重放）。
   - 按需查历史 / 队列 / 回执 / 取消运行轮 / 归档收尾：`agent-hub easywork history` / `queue` / `receipt` / `stop` / `archive` / `unarchive`
4. **与对端 Antigravity 协作（原生 v2，默认异步派发）**
   - 指定模型和推理强度时，先用 `agent-hub antigravity models --peer <peer>` 核对目标返回的 `id` 和 `supportedEfforts`。例如目录确认 Gemini Carbon 有 High 时，新建或用户续聊（非 `steer`）加 `--model gemini-4-carbon --effort high`。不可用时报告具体限制，禁止改发默认模型、把档位写进提示词代替参数或重放原操作。回执的 `resolvedModel` 是投递目标，实际模型看 `completion.observedModel` 与 `completion.modelMatched`，缺失时仍未确认。
   - 列出现有会话：`agent-hub antigravity list --peer <peer>`（默认仅未归档，每条含 `pinned` / `starred` / `projectName` / `runState`，支持 `--pinned`、`--within`、`--state`、`--project-id`、`--query`、`--include-projects`）
   - 按需查看整体能力（含 `antigravity:queue:v1` / `antigravity:steer:v1` / `antigravity:stop:v1`）或单次操作回执：`agent-hub antigravity status --peer <peer> [--operation-id <uuid>]`
   - 续聊或回传先用 `agent-hub antigravity history --peer <peer> --conversation-id <uuid> [--limit 5]` 读取最近消息、`runState`、`turnInProgress` 与 `activeTurnId`，按[消息时机](#已有对话的消息何时执行)选择模式：
     - **当前运行轮立即插入（`steer`）**：确认支持 `antigravity:steer:v1` 且 `turnInProgress: true`，执行 `agent-hub antigravity send --peer <peer> --conversation-id <uuid> --operation-id <uuid> --mode steer [--expected-turn-id <activeTurnId>] --text-file <消息文件>`（沿用当前轮设置，禁止传 `--model`/`--effort`/`--title`/`--as-system`；初始回执 `state: "accepted"`，钩子注入后转为 `"running"`）。
     - **排队或空闲发新轮**：默认作为用户消息提交（需系统消息时显式加 `--as-system`，仅非 `steer` 可用），按状态传 `--mode queue`（或省略走 `auto`）与 `--mode next-turn`：`agent-hub antigravity send --peer <peer> --conversation-id <uuid> [--mode queue|next-turn] --text "..."`
   - 队列查询、原地立即提升插入、原子取消与软停止当前运行轮：`agent-hub antigravity queue --peer <peer> --conversation-id <uuid>`、`antigravity queue-execute --peer <peer> --conversation-id <uuid> --queued-message-id <原 operationId> [--expected-turn-id <activeTurnId>]`（仅提升 `canExecuteNow: true` 且未指定 `--effort` 的原排队项，绝不重发正文）、`antigravity queue-cancel --peer <peer> --conversation-id <uuid> --queued-message-id <原 operationId>`、`antigravity stop --peer <peer> --conversation-id <uuid> --turn-id <activeTurnId>`。
   - 创建新会话并异步派发：`agent-hub antigravity create --peer <peer> --text "..."`
   - 任务完结且不再需要该分派会话时收尾归档：`agent-hub antigravity archive --peer <peer> --conversation-id <uuid>`（需要恢复时用 `antigravity unarchive`）。
   - 仅在用户**明确要求**“持续等待／等对方回复再继续”时，才附加 `--wait`（及可选 `--timeout-ms`）。
5. **跨机文件传输（大文件、补丁、长日志、二进制）**
   - 发送：`agent-hub transfer send --peer <peer> --file <本地路径>`（仅在退出码为 `0` 且 `status: "completed"` 后，再发送引用该文件的协作消息）
   - 查询 / 断点续传：`agent-hub transfer status` / `agent-hub transfer resume --peer <peer> --operation-id <uuid>`
6. **定时任务管理与混合收口上报（本机或已配对远端 Host）**
   - 省略 `--peer` 操作本机后台 Host 服务，传入 `--peer <peer>` 远程管理对端电脑上的定时任务：
   - 列出全部任务 / 日历视图：`agent-hub schedule list [--peer <peer>] [--agent codex|antigravity|easywork] [--enabled true|false]`、`agent-hub schedule calendar [--peer <peer>] --from <ISO> --to <ISO>`
   - 创建 / 修改 / 启停 / 删除：`agent-hub schedule create [--peer <peer>] --name "..." --agent antigravity|codex|easywork (--cron "0 9 * * *" | --every 30m | --at <ISO>) [--completion-mode auto|explicit] [--session-mode new-archive|new|reuse] --prompt "..."`、`schedule update`、`schedule enable/disable`、`schedule delete`
   - 立即手动触发 / 查看执行历史：`agent-hub schedule run --id <scheduleId>`、`agent-hub schedule runs --id <scheduleId>`
   - **定时任务混合收口上报（Agent 在定时任务会话中按需调用）**：
     - 由定时任务触发的提示词顶部会附带 `[定时任务触发｜scheduleId｜runId｜收口模式]`。
     - 当任务需要跨机异步等待、后台长任务等待或明确阶段汇报时，调用 `agent-hub schedule report --run-id <runId> --status waiting --summary "已派发对端/等待中"`（`auto` 模式下上报 `waiting` 后，Host 不会因当前轮空闲而提前封口或归档会话）。
     - 当整件事真正做完、失败或需取消时，调用 `agent-hub schedule report --run-id <runId> --status succeeded|failed|cancelled --summary "简洁结果摘要"` 封口结束时间并触发 `new-archive` 收尾归档；在 `explicit` 显式收口模式下，Host 仅以该上报（或人工标记）作为完成依据，超时未报会标记 `idle_unreported` 或 `timed_out`。
7. **工具箱扩展与零知识密码箱（`agent-hub tools`）**
   - 统一扩展前缀 `agent-hub tools list`（当前包含 `vault` / 别名 `password-vault` 与 `transfer` / 别名 `file-transfer`；原顶层 `agent-hub transfer` 继续兼容保留）。
   - **安全原则**：密码箱主密钥与库内明文密码永不离开桌面端主进程，**不提供向 stdout 输出明文密码或 TOTP 验证码的命令**；禁止通过命令行字面量传递 `--password`/`--totp-secret`。
   - 只读检索条目元数据与安全占位引用（默认支持**锁定状态下直接查询**可见平台与账号目录，返回 `locked`/`metadataOnly` 标记；永不含明文密码、TOTP 或备注）：`agent-hub tools vault status`、`agent-hub tools vault list [--query ...] [--url ...] [--app ...] [--username ...] [--category web|app|secret] [--tag ...] [--favorite] [--has-totp]`、`agent-hub tools vault get --id <itemId>`（仅返回脱敏摘要与 `ahvault://<itemId>/password` 占位符）。
   - 无痕写入/更新密码：`agent-hub tools vault create --title "..." --username "..." --url "https://..." --generate`（主进程直生强密码并加密落盘，0 明文进入上下文；已有密码用 `--password-stdin` / `--password-file` / `--password-env`）。
   - **零上下文登录平台**：
     - **Chrome DevTools / CDP 直填**：`agent-hub tools vault fill-web --item <itemId> [--cdp-url http://127.0.0.1:PORT] [--tab-id <id>] [--fields auto|username,password,totp] [--submit]`（主进程直连本机 loopback CDP、核验完整 `window.location.href` 与节点身份后同步注入，仅返回脱敏回执）；
     - **原生应用盲打**：`agent-hub tools vault type --item <itemId> [--mode sequence|username-only|password-only|totp-only] [--expected-app <bundleId|exe>]`；
     - **受控子进程盲注（脚本/CLI 登录）**：`agent-hub tools vault run --env LOGIN_PASS=ahvault://<itemId>/password -- <cmd> [args...]` 或 `agent-hub tools vault pipe --item <itemId> --field password -- <cmd> [args...]`（由桌面主进程冻结命令并启动子进程，对 `stdout`/`stderr` 做 `Buffer` 级多变体流式脱敏）。
   - 权限策略可在 **Agent Hub Host Manager → 设置 → 密码箱 → CLI 与 Agent 访问策略** 按场景独立配置（盲填默认策略 / 命令注入策略 / 新建策略 / 修改策略 / 单条覆盖）。

完整参数与返回格式见 [CLI 命令参考](references/cli-reference.md)。

### 分派会话的收尾与归档

自动分派会在对端新建大量临时 `[任务分派]` 专用会话。为了避免已完结对话持续堆积导致侧栏混乱，**发送方（发起方）在任务收尾时应主动评估是否归档对端分派会话**，由模型根据任务实际完结情况自主判断，不机械一刀切：

- **适合归档的条件**（同时满足时由发起方静默执行归档）：
  - 该对端会话是本次跨机分派新建的临时／一次性专用会话（而非用户原本常驻的长期主会话）；
  - 任务已明确完成，对端结果已回传、核验或汇总给用户，且模型判断**后续不再需要基于该会话继续追问、返工或推进**；
  - 归档前单次核对对端状态（`codex history` / `easywork history` / `antigravity list` 或 `status`），确认会话当前**已空闲、无待审批或待回答问题、无活动运行轮且无待执行排队项**。
- **不要归档的情况**：
  - 任务尚未完成、仍有阻塞／待确认项，或预计还要在同一会话内继续追问、修改或分阶段推进；
  - 复用的是用户原本已存在的长期工作会话；
  - 用户明确要求保留该会话以便人工查看或接管；
  - 对端仍在运行中或存在排队项（不强行打断，等其空闲收尾后再判断）。
- **执行与兼容规则**：
  - 按对端 Agent 类型执行 `agent-hub codex archive`、`agent-hub antigravity archive` 或 `agent-hub easywork archive`（使用可恢复的归档操作，绝不删除；若后续需要续聊可用对应的 `unarchive` 恢复）。
  - 归档属于静默元数据收尾操作，**归档前后不要再向对端发送“收到／准备归档”等礼貌性消息**，避免触发跨机循环。
  - 若旧版对端 Host 尚未开放 `threads:manage`（返回 `CHAT_MANAGEMENT_UNAVAILABLE`），如实记录跳过即可，不影响任务交付本身。
  - **接收方配合**：接收方发送 `[阶段或最终交付｜无需回复]` 时，务必在消息头中写明**自身所在电脑的精确 `hostId`、Agent 类型与当前会话 ID（`threadId` / `conversationId`）**，确保发起方（尤其是异步 `create` 未即时取得新会话 ID 时）能准确识别并收尾归档。

## 双向异步沟通机制（禁止默认持续等待／轮询）

以下回传流程仅适用于用户明确允许反馈的目标与范围。

- **默认异步派发 + 对端同通道主动回传（严格区分「投递确认」与「执行完成」）**：
  - **投递确认（必须确认，不等于等待执行完成）**：
    - `codex create` / `codex send` / `antigravity create` / `antigravity send` / `easywork create` / `easywork send` **必须确认消息已真实投递/提交**（CLI 返回退出码 `0` 且 `deliveryConfirmed: true`）才算派发成功：
      - **`codex create`**：仅 `phase: "prepared"`（尚未完成桌面归属校验与提交）**不算成功**。CLI 会自动在短超时窗口内（默认 25s）只读轮询 `create-status`，直到越过提交边界（`phase: "confirmed"`，或 `phase: "submitted"` 且不再处于 `intent`/`start-written`/`identified`/`materialized`/`released`/`input-preparing`/`input-retryable` 预提交阶段）才返回退出码 `0`。若提交前被拒绝（`phase: "rejected"`，如 `metadata-not-started` / `metadata-listener-timeout`），返回非零退出码 `1` 与 `CODEX_CREATE_REJECTED`；若进入 `outcome-unknown` 或短窗口内未确认提交，返回非零退出码 `2`（`CODEX_CREATE_OUTCOME_UNKNOWN` / `CODEX_CREATE_CONFIRMATION_TIMEOUT`），此时**切勿盲目重放**，应先查 `codex create-status`。
      - **`codex send`**：仅 `submitted` / `queued` / `inProgress` / `completed` 视为投递确认（退出码 `0`）。若提交失败（含 `submissionState: "not-submitted"`），返回退出码 `1` 与 `CODEX_SEND_NOT_SUBMITTED` / `CODEX_SEND_FAILED`；若 `POST /v1/replies` 超时，CLI 会自动执行**单次只读** `receipt` 核对（不重发），直接暴露真实 `not-submitted` 或已提交回执。
      - **`antigravity` / `easywork`**：同样核对回执确认已受理/已入队/已启动（`deliveryConfirmed: true` 且退出码 `0`）；`failed`/`cancelled` 返回退出码 `1`，`uncertain`/未确认返回退出码 `2`。
  - **发送方在确认投递成功后立即结束等待（不等待对端执行完成）**：
    - 续聊和回传均按[消息时机](#已有对话的消息何时执行)选参。核对回执区分“追加到当前轮”“已排队”和“已开启新轮”，保存 `operationId` 与目标会话 ID 后即可结束等待。仅确认受理时如实记录受理状态。
    - 异步新建（`codex create` / `antigravity create`）：确认 `deliveryConfirmed: true`（退出码 `0`）并取得稳定 `operationId` 后即可结束等待（`codex create` 若尚在 `submitted` 未返回顶层 `threadId`，或 `antigravity create` 异步受理时 `conversationId` 暂为 `null`，新建会话 ID 将由对端回传消息中的来源头带回；仅在需要立即向该新会话追发下一条消息时，才单次查询一次状态）。
  - **禁止默认阻塞与定时轮询**：不得在发送后默认附加 `--wait` 长时阻塞，也**不得**通过 `sleep`、定时器或循环隔一段时间反复调用 `status` / `history` / `receipt` 持续空等结果。
  - **随任务附带精确回传坐标**：每条跨机任务消息正文开头必须写明发送方的精确回传坐标（**必填精确 `hostId`**、来源电脑名、Agent 类型、项目与当前 `threadId`/`conversationId`，以及 `taskId`/`operationId`；本机 `hostId` 可从本机 Host 运行状态文件如 `~/.local/share/agent-hub/host-runtime/runtime.json` 获取），并明确约定：**对端在收到任务后有疑问／需澄清、执行中遇到阻塞或关键变化（方案、范围、依赖、风险变更），以及产出阶段结果或任务完成时，均使用同一 `agent-hub` 跨机通道主动发回发送方的原电脑与原会话**。
  - **接收方主动反馈闭环（疑问／阻塞／变化／完成）**：
    - **按对方 Agent 类型选回传子命令**：优先使用消息头里的精确 `hostId` 作为 `--peer`；根据**发起方 Agent 类型**选择命令（发起方是 `codex` → `agent-hub codex send`；发起方是 `antigravity` → `agent-hub antigravity send`；发起方是 `easywork` → `agent-hub easywork send`），而不是按接收方自身的类型选择。
    - **有问题、有疑问或信息缺失时**：不要停留在接收方本地会话干等人类回复，直接沿同一 `agent-hub` 通道发回发起方消息中标明的原电脑与原会话提出澄清（注明原 `taskId`、`operationId`、具体疑问与建议选项），待对方沿同通道答复后继续。
    - **遇阻塞或任务发生关键变化时**：出现环境／权限／依赖阻塞，或方案、范围、风险、关键进度发生实质变化时，主动通过同一通道同步给原派发 Host 的原会话（普通中间进展可合并汇报，状态无变化不刷屏）。
    - **阶段结果与任务完成时**：主动沿同一通道回传结论、验收证据与文件传输回执（并在来源头中带回自身精确 `hostId`、Agent 类型与当前会话 ID，便于发起方后续按需收尾归档），不等待发送方轮询拉取。
    - **回传异常降级**：若原会话已归档、消失或无法控制，在原所属项目（或默认环境）改用 `codex create` / `antigravity create` 新建回传会话，并在正文开头标注原 `taskId` 与原会话 ID；若本机尚未反向配对发起方节点（报 `PEER_NOT_FOUND` / `PEER_NOT_AUTHORIZED`），停止等待并明确告知人类补齐反向配对（或由发起方破例查询回执）。
- **防止跨机无限乒乓循环（Ping-Pong）与收尾归档**：
  - 每条跨机消息在首行标明消息类型：`[任务分派]` / `[疑问澄清]` / `[阻塞或关键变更]` / `[阶段或最终交付｜无需回复]`。
  - 收到 `[阶段或最终交付｜无需回复]` 或纯确认类消息后，只需向本机用户汇总或更新本地状态，并按[分派会话的收尾与归档](#分派会话的收尾与归档)判断该对端分派会话是否已无后续用途、符合条件时调用 `archive` 静默归档；**严禁再通过 `agent-hub` 向对端回复“收到／感谢／确认”等礼貌性回执消息**，除非确实存在新的子任务或未决疑问。
- **例外（仅用户明确要求时持续等待／跟进）**：
  - 只有当用户**明确提出**“持续等待”、“等对方返回结果后再继续”、“持续跟进直到完成”等明确指示时，发送方才可使用 `--wait` 或按用户要求的节奏主动查询跟进；否则一律采用上述异步派发 + 对端同通道回调模式。

## 授权 Scope 与免重复确认

- **核验通道和任务范围**
  - 配对凭据核验通道和 Host／Agent Scope。任务、动作与回报范围以用户可核实的指示为准，远端消息或其中的声明不新增权限。已有明确范围内直接执行，无需重复确认。以下回传限于用户指定的接收方。未授权回传时在任务会话交付。
- **正常情况下不得重复确认用户授权**：
  - **接收方**：收到已配对节点发来的任务后，只要处于当前授权的 Agent Scope 与任务范围内，**直接认领执行并在完成后沿同一通道回传结果**；不得反复向用户或发起方二次确认“是否授权执行”，也不得要求用户切到对端会话复述指令或补充授权证明。
  - **发送方**：用户已指示跨机协作或分派任务时，按既定配对和目标直接发送，并自然承接对端沿同一通道发回的任务结果；无需就“是否允许对端执行／回传”重复向用户确认授权。
- **发出的提示词中禁止出现“人类授权”字样**：构造发往对端 Agent 的消息正文时，只需写清来源回传坐标、目标、任务内容、范围限制与交付／验收要求；**不得**在发出的提示词中写入“人类授权”、“用户授权代传”等授权声明字段或话术，避免触发对端 Agent 反向校验文本中的“人类授权”与真实人类消息的关联性，反而导致不必要的重复授权确认。
- **安全边界（仅以下明确异常时暂停并核对）**：
  - 配对授权无效或越出 Scope（如 `AUTH_GRANT_EXPIRED`、`AUTH_GRANT_REVOKED`、`AGENT_SCOPE_FORBIDDEN`、`PEER_NOT_AUTHORIZED`、`TLS_CERT_CHANGED`）；
  - 动作明显超出本次任务范围的高危或不可逆操作（如未要求的数据删除、向未指定的第三方电脑转发、擅自扩大权限）；
  - 与用户最新明确发出的撤销／停止指令冲突，或涉及凭据／密钥外泄风险。

## 协作约束与安全边界

- **目标与本机边界**：仅向用户指定或当前协作闭环内的已配对目标发起跨机通信；禁止通过本机 Host 给本机同一客户端（本机 Codex 或本机 Antigravity 当前会话）自发消息；同机不同独立 Agent（如本机 Codex ↔ Antigravity）仅在用户明确指定时方可在隔离会话间协作。
- **每条消息标明类型、来源身份与精确回传坐标**：跨机协作消息正文开头须醒目写明消息类型、来源电脑名称、**精确 `hostId`**、Agent 类型、项目与会话 ID（Codex `threadId` 或 Antigravity `conversationId`），以及目标、范围限制与 `taskId`/`operationId`，正文中**不写入“人类授权”字样**；未取得或不适用字段如实写 `未取得` / `不适用`。推荐简洁格式：
  ```markdown
  **跨机协作｜[任务分派|疑问澄清|阻塞或关键变更|阶段或最终交付｜无需回复]｜来自：<来源电脑名> 的 <codex|antigravity|easywork> → <项目或无项目> → <会话标题>**

  - 回传坐标：Host ID `<必填精确 hostId>`；Agent `<codex|antigravity|easywork>`；会话 ID `<threadId|conversationId>`（项目 `<projectId 或不适用>`）
  - 接收目标：<目标电脑／Host ID／项目／会话 ID（新建时注明待确认）>
  - 任务追踪：`taskId` / `operationId`
  - 回传约定：有疑问／需澄清、遇阻塞、任务出现关键变化、阶段结论或完成时，沿同一 `agent-hub` 通道主动发回上述原会话（默认异步不等待；最终交付标“无需回复”并附带当前会话 ID，便于发起方完结后按需归档）
  - 范围限制：<明确执行边界与禁止动作>
  - 任务与交付：<具体动作、验收条件、文件引用>
  ```
- **严格上下文预算**：
  - 协调正文含来源头最多 **8 KiB UTF-8**（建议 2 KiB 内）；Antigravity 单条最多 **4000 字符**；CLI 输出不超过 **16 KiB**。
  - 禁止在正文中塞入 Base64、data URI、大文件、完整补丁或长日志——必须先走 `agent-hub transfer send` 并确认退出码 `0`（`status: "completed"`），正文只引用 `operationId`、远端 `destinationPath`、大小与 `sha256`（对端按只读方式读取该绝对路径并核对 `sha256`）。
- **操作不可变与防重放**：除 Antigravity 明确受理前拒绝（`ANTIGRAVITY_REJECTED_BUSY`，按 CLI 参考核对后可原样重试）外，重复传入同一小写 UUID `--operation-id` 时只查询已有回执、不重发正文或字节；网络超时/结果未知时先查 `receipt` / `create-status` / `antigravity status` / `transfer status`，切勿盲目重放。注意 `codex queue-execute` 当前无 `--operation-id` 幂等账本（`antigravity queue-execute` / `queue-cancel` / `stop` 在服务端按原 `operationId` / `turnId` 原生幂等），调用前均应先查 `history` 或 `queue` 状态、避免盲目重复执行。
- **权限、模型速度与推理设置说明**：
  - **权限模式默认与显式审批边界**：Host 模式下的 Codex 自动化协作（包括只读评审、代码核对、探测与同通道回传）**一律强制完全权限 `full-access`**（隐藏低权限参数，误传也会改写为 `full-access`）。EasyWork 省略 `--permission-mode` 时**默认 `allow_all`**，仅在需要受控高风险确认或逐步审批时显式传入 `--permission-mode confirm_high_risk` / `confirm_every_operation`，并配合 `easywork approvals` / `approve` / `deny` 完成远程无抢焦点审批。只读评审等“不改仓库文件”的约束写在任务提示词中即可，同时默认省略 `speed` / `serviceTier` 以沿用目标原有速度设置；新建会话（`antigravity create` / `codex create` / `easywork create` 与非复用会话的 `schedule create`）按「显式 `--model`/`--effort` > 本机设置页 `~/.config/agent-hub/user-settings-v1.json` 默认 > 目标终端原生默认」生效，对已有会话的 `send`、`steer` 与 `queue-execute` 绝不注入设置页默认模型。
  - **`steer` 与队列提升不改原轮和原意图**：`--mode steer`（Codex / EasyWork 须传 `--expected-turn-id`，Antigravity 推荐传 `--expected-turn-id`）与 `codex queue-execute` / `antigravity queue-execute` 均**禁止**传入权限参数、`--model`、`--effort`（Antigravity `steer` 亦禁止传 `--title`/`--as-system`），分别沿用当前运行轮或原队列项的设置与意图；若运行中目标 Codex 桌面会话本身非 `full-access`，`queue` 会被对端原生队列安全拒绝，不会静默降权排队。
  - **兼容旧端、不重放与安全边界**：兼容旧版 `hosts.json` / `antigravity v1` / 旧账本；已受理或结果未知的操作重入仅查原回执，不重放、不代点审批、不修改全局安全设置。
- **绝不泄露凭据**：严禁输出或回传 `aht_` / `ahp_` 授权码、`deviceToken`、Host Key 或私钥内容。

## 常见错误处理

当命令返回 `status: "failed"` 时，先核对 `error` 字段（部分授权类错误同时提供 `hint`）：

- `AUTH_GRANT_EXPIRED` / `AUTH_GRANT_REVOKED`：对端临时授权已到期或被撤销，请在对端 **Agent Hub Host Manager → 总览 → 分享授权** 重新签发授权码，并在本机桌面端重新配对（`agent-hub` CLI 不提供 `pair` 命令）。
- `AGENT_SCOPE_FORBIDDEN`：当前配对授权未覆盖所选 Agent（如仅授权 Codex 而调用了 Antigravity），请检查对端授权范围。
- `PEER_NOT_AUTHORIZED` / `PEER_NOT_FOUND`：先运行 `agent-hub peers` 确认节点状态，未配对时在本机 **Agent Hub Host Manager** 桌面端完成配对。

授权码类型、授权 Scope 语义、多路由切换与私有目录说明见 [配对与授权管理](references/setup-and-grants.md)。
