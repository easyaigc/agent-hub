# Antigravity 原桌面 Host 接入 v1

首版绑定一个已经存在的 Antigravity App 会话。电脑端指定并核对桌面会话 UUID 和工作区。已配对的手机在 Agent Hub 设置里打开 Antigravity，查看绑定，发送文字，回读回复和完成状态。已有的任务通知订阅按用户设置接收完成、失败或中断提醒。

机器模式（v2）的 Sidecar 通过心跳报告实际入口和处理能力。新建和会话管理分别要求 `thread-creations` 和 `chat-actions`。旧桥接仍可处理其支持的消息。若管理器提示正在运行旧桥接，完成手头工作后正常重开 Antigravity。对升级前旧程序无法处理、且没有领取记录和结果的请求，按原操作 ID 核对，升级不会重新提交。

## 会话状态与目录刷新

有桌面会话服务时，Sidecar 在启动时读取完整目录。每轮结束后等至少 60 秒再做例行刷新，查询失败也按此间隔重试。单页读取的网络空闲超时为 60 秒，其他桌面请求的超时不变。按返回游标一直读取到末页，遇到无效响应、后续页失败或游标重复时保留上一次完整快照。经桥接确认新建或管理会话后提前刷新，正在读取目录时合并这些请求。仅在原桌面新建或改名的会话可能要到下一轮才显示。

每 2.5 秒检查已知会话的本地日志文件大小和修改时间，按需查询运行中、取消中和有变化的会话。排队、回执和侧栏对同一会话避免并发查询。查到忙碌或无法确定状态时，至少间隔 2.5 秒再查，因此任务结束后排队消息可能多等几秒。机器模式普通排队发送仍须当次确认空闲，不复用先前查到的空闲状态。

更新桥接后，对照 `heartbeat.json` 中的 `entryPath` 与已登记的 Sidecar 入口，核对心跳仍在更新。管理器重新同步随包程序时可能替换本机入口。

## 本机绑定

1. 在原 Antigravity App 的目标工作区创建专用会话并取得真实 UUID。配置写入由当前系统用户持有的私有 JSON 文件。conversationId 是会话 UUID，workspace 是工作区绝对路径，directory 是桥接状态目录的绝对路径。可选 dataRoot 指定 Antigravity App 数据根，默认 ~/.gemini/antigravity。
2. 仅为该工作区配置 SessionStart、PreInvocation、PostInvocation 和 Stop。四个 Hook 均由本机 Node 运行构建产物 apps/host-agent/dist/antigravity/hook-entry.js，传入同一份私有绑定文件路径。Windows 适用原生 DACL 校验，Hook 启动预算建议 15 秒。
3. 按 [Google Sidecars 文档](https://antigravity.google/docs/sidecars/) 启用 Sidecar。command 为可信 Node 的绝对路径，args 依次是 apps/host-agent/dist/antigravity/sidecar-entry.js 的绝对路径及绑定文件。Host、Sidecar 和 Hook 应以同一系统用户运行。Windows 使用受保护的 Host 程序目录和原生存储配置。Sidecar 启动后完成一轮原桌面交互，建立本实例的运行观察。
4. 在 Host 环境设置 HOST_ANTIGRAVITY_BINDING_FILE。手机刷新已配对电脑的工作区，通过设置的 Antigravity 入口进入。停用或换绑前先核对旧操作回执。

## 协议和断线恢复

GET /v1/antigravity?hostId=... 返回版本、Antigravity 完整目标、绑定会话和最近回执。附 operationId 时只返回该操作。POST 使用同一 Host 鉴权，严格核对 Antigravity 完整目标、会话 UUID 和稳定操作 UUID。每条消息最多 4000 UTF-16 单元。

Host 持久化不可变请求，原桌面 Sidecar 取得独占本地提交标记后才调用 agentapi。Host 或 Sidecar 退出后保留提交标记和原回执。手机断线时只按同一 ID 查询。实际投递依据会话日志中的系统消息及操作标记，完成依据同一会话的 Stop、结束原因和模型回复。通知通过已配对电脑的现有订阅发出。

Google agentapi 将消息显示为系统消息。首版提供指定会话的发送记录和回复。新建、主动打开、附件输入、停止和审批未开放。

## iOS 接入机器模式（v2）与共用对话页

iOS 从客户端列表或自动发现进入同一 Host 的 Antigravity 后，通过 `AntigravityAgentClient` 直接进入复用 Codex 导航、侧栏与时间线的共用聊天页；不支持 `antigravity:history:v1` 的旧 Host 自动退化为操作回执投影，并可在对话菜单与设置中打开独立“Antigravity 协调消息与回执”表单（固定模式继续走版本号 1 与绑定目标）。

Host 在 `antigravity:desktop:v2` 基础上按能力通告 `antigravity:history:v1`，新增同一 device/host 鉴权下的只读历史与增量端点：

- `GET /v1/antigravity/conversations` 支持分页游标（`cursor`/`limit`）与可选 `target` 校验，优先从可信本地项目配置目录（`projectConfigRoot`，默认 `~/.gemini/config/projects`；过滤内部 `sidecar` 项目、防符号链接并排除凭据/权限字段）读取独立项目主记录（`name`、多根 `roots`）并与会话元数据合并，输出 `projects`、`projectCompleteness`（`full`/`partial`）和 `sidebar`（含 `pinned`、`recentThreadIds`、`projectIds`、`projectThreadIds`）；iOS 消费多根并去除未知项目硬编码 `"Antigravity"` 兜底；
- `GET /v1/antigravity/history?hostId=...&conversationId=...&cursor=...&limit=...` 读取只读对话记录：优先读 `transcript.jsonl`，遇到截断正文或思考内容按 `step_index` 从 `transcript_full.jsonl` 补全；将 `USER_INPUT`、`SYSTEM_MESSAGE`（标为 `kind: "systemMessage"`）、`PLANNER_RESPONSE` 思考/工具调用与回答（含实际 `model`）分别投影；对本机已登记附件操作剥离受控引用区块并还原标准 `attachments`；将 `GENERIC` 原始工具输出与前序工具调用状态合并而不污染正文时间线，同时纳入本地未落盘的活动发送操作；
- `GET /v1/antigravity/events?hostId=...&conversationId=...&after=...` 基于 transcript、活动操作与 `runState` 指纹执行长轮询，变化时立即返回 `history.updated` 供时间线实时刷新。
- **路由与目标隔离、受控附件及转写边界（Batch 0–1C，源码与辅助集成测试已实现，真机实测另计）**：
  - `operation-scope.ts` 精确按 `method + path + target + allowedAgents` 鉴权；纯 Antigravity 授权访问 `/healthz`、`/v1/workspace` 不再投影 Codex 项目、会话或诊断数据；
  - `POST /v1/antigravity` 支持严格 `version: 3` 写信封（必填 `target` 与显式 `action`）与完整操作指纹校验；Sidecar 取消 `CreateConversation` 失败后回退 CLI `new-conversation` 的重复创建路径，按会话并发派发并在下一输入边界内归因回复；
  - 独立文件互传（F59 手机→电脑）复用按完整 `target` 分区的 `/v1/uploads/*` 与 `/v1/file-transfers*`；聊天附件通过 `attachments:reference:v1` 经 Host 私有 staging 校验后原子发布至会话可读 `scratch/mobile-attachments/` 并提供 `/v1/antigravity/attachments` 验签下载（Antigravity 2.39.0 Product API 拒绝原生 `media` 字段）；
  - `/v1/voice/*` 升级 `voice:target-bound:v1` 按完整 `target` 分派处理方；Antigravity 原生听写尚未获得 Sidecar 正式接口准入，当前显式返回不可用并严禁借用 Codex 登录态，iOS 按 `agentId` 独立隔离聊天与听写 AI 共享同意。
- **新建、会话管理、模型、已读与独立目标通知（Batch 2A–2B，源码与辅助集成测试已实现，真机实测另计）**：
  - `POST/GET /v1/antigravity/threads` 通过 Sidecar 调用无 `prompt` 的 `ConversationService/CreateConversation` 创建空会话（支持项目与无项目 `null`），带 `clientOperationId` 幂等持久化并回读校验项目归属；
  - `POST/GET /v1/antigravity/actions` 支持 `pin`/`unpin`/`archive`/`unarchive`/`rename`（仅提交变更字段；永久 `delete` 默认拒绝返回 403），幂等回执并支持断线查询；
  - `GET /v1/antigravity/models` 保留 `models` 中的 `flash`、`pro`、`flash_lite`。机器模式的实时心跳有可验证目录时，额外返回 `effortModels` 并声明 `antigravity:effort:v1`。旧客户端继续只读原列表。Sidecar 每分钟刷新一次，并在指定档位的操作投递前重新读取。只采用桌面 `GetAvailableModels` 返回的 `groupedModels.supportedThinkingLevels`、可用且支持思考的模型和 `agentModelSorts` 的交集，排除废弃 ID。桌面登录和模型凭据留在原进程。
  - 显式分档使用 v3 完整目标、`model` 模型组和 `effort`，适用于 `create` 或 `asUser: true` 的新轮及排队。例为 `gemini-4-carbon` 加 `high`，目录确认后向 `CreateConversation.model` 或 `agentapi send-message --as-user --model` 传入 `gemini-4-carbon-high`。原始别名或具体模型 ID 不附加强度时保留旧路径。v1、系统消息及当前轮插队不能选档。操作 ID 绑定原选择，已受理后只查原回执。投递前档位失效以 `failed` 和 `ANTIGRAVITY_EFFORT_UNAVAILABLE` 结束。
  - 回执分别展示请求的 `model`、`effort` 和解析出的 `resolvedModel`。当操作标记之后且下一轮边界之前的最终回复带有 `PLANNER_RESPONSE.model`，完成回执记录 `observedModel` 和 `modelMatched`。无值时不得推定实际使用了请求档位。
  - `POST /v1/antigravity/read` 与 `readerId` 投影提供按完整 `target` + `readerId` 隔离的独立手机已读状态（`threads:read-state`）；
  - Host 为 Antigravity 维护独立 `NotificationPublisher` 实例（独立状态文件与真实 `agentId: "antigravity"` target、真实会话标题与摘要、首次基线去重），并通过带 `target` 的 `/v1/notifications/*` 接通订阅与偏好管理。
- **深度阅读、子 Agent、搜索与受控文件链接（Batch 3A，源码与辅助集成测试已实现，真机实测另计）**：
  - `bridge.ts` 升级分块有界读取（突破原 2 MiB 尾读限制，上限 32 MiB，按页大小 ≤ 1 MiB 分页并按 `step_index` 选择性补全截断正文）、工具输出脱敏（剔除 data URI 与长 Base64）、`update_steps` 只读计划步投影（`plan`）与 `invoke_subagent` 关联提取；
  - `GET /v1/antigravity/search-history` 提供全历史搜索分页，所有 Antigravity JSON 只读接口接入 `sendReadJSON` gzip 协商；
  - `GET /v1/antigravity/subagents/history` 仅允许读取父会话 transcript 明确引用的子 Agent 会话（能力 `subagents:history`），拒绝未关联的任意 UUID；
  - `GET /v1/antigravity/attachments/resolve-link` 与 `resolve-document-link` 校验精确助手回复消息（`role: "assistant", kind: "agentMessage"`）或已登记 Markdown 文档中的显式文件链接，允许解析当前会话 `brain/<convId>` 非 `.system_generated` 目录、所属项目根，以及助手消息或文档显式引用的项目外常规文件（与 Codex `resolve-link` 对齐，持久化绑定首次规范真实路径并在目标改向时拒绝；仍拒绝相对路径越出受控目录、用户／工具消息、未引用路径、符号链接、`.system_generated`、跨会话 `brain`、桥接与凭据目录、`.git`、`.env` 与密钥文件）。链接解析采用流式分块摘要校验且不拷贝至暂存区，取消 20 MiB 预览上限（手机端主动上传聊天附件仍保留 20 MiB 限制）。
  - 声明能力 `antigravity:attachments:range-read:v1`：支持基于 `/v1/antigravity/attachments/resolve` 与 `/v1/antigravity/attachments` 的 `read=range-v1` 零拷贝固定版本租约流式预览（`If-Match` + 单段 RFC 7233 `Range` 206/416、`HEAD` 与 `DELETE` 取消）及大文件流式下载，不限制媒体预览文件大小并在底层文件变更时返回 409。

机器模式共用聊天页以标准用户输入语义（`version: 3` 或兼容 `version: 2`, `action: "send"`, `asUser: true`）提交文字与受控附件引用，而独立协调表单保留系统消息语义（省略 `asUser` / v1）。两种模式均严格按 Host、完整 `target`（区分同机 Codex 与 Antigravity）及会话 UUID 隔离状态，结果未知时只按原操作 UUID 查询。首次发送前沿用该电脑上 Antigravity 的 AI 共享范围许可，允许后由用户再次主动发送。Android 继续使用固定会话模式。当前实现与适用验收按 [F78 / F10](../plans/android-ios-alignment-20261107/progress.md) 登记。

## 验收

辅助测试覆盖丢弃 POST 回包、重建 HTTP 服务、原操作恢复、重复请求和冲突拒绝、不同会话 Hook 拒绝、回复与通知事件去重，以及只读历史投影（全量补全、`GENERIC` 归并、活动操作合并、游标分页）、长轮询事件唤醒、项目主目录多根与内部项目过滤、纯 Antigravity 路由隔离、严格 v3 指纹、受控附件发布与历史还原、原生转写边界及 Sidecar 防重复新建/防跨轮误归因。运行 `node --test scripts/antigravity-desktop.test.mjs scripts/antigravity-v2-machine-mode.test.mjs scripts/antigravity-history-events.test.mjs scripts/antigravity-protocol-alignment.test.mjs`；隔离 DEV 模拟器原生 UI 验收通过 `scripts/antigravity-shared-chat-ios-acceptance.mjs` 验证切换 Antigravity、两条不同会话读取、标准发送与时间线回复及切回 Codex 回归（不替代物理真机复验）。

独立原桌面和真机分别记录实际投递、回复和完成状态，断线重连验证一次投递，通知分别记录 Host 事件、供应商接受和手机系统到达。
