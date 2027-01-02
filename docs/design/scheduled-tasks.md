# 定时任务管理技术方案（Host Agent + Host Manager + Agent Hub + CLI）

状态：已获用户确认（2026-12-27），实施中。

## 1. 背景与目标

针对部分 Agent 桌面平台（如 Antigravity／反重力）定时任务必须手动点击「启动」、关闭窗口中断、跨机分散且缺乏 CLI 自治的问题，将统一的后台定时调度引擎内置于 **Host Agent**（macOS LaunchAgent / Windows 交互用户计划任务 + supervisor），由三端协同管理：

- **Host Manager 桌面端（Windows / macOS）**：左侧新增「定时任务」入口，采用 macOS 日历风格 **「日 / 周 / 月」日历视图 +「列表」全量视图**。
- **Agent Hub 移动端（iOS / Android）**：侧栏新增「定时任务」入口（位于「项目与任务」与「文件互传」之间），复用同一套 Host HTTPS API，支持日/周/月与列表视图及直达关联会话。
- **统一 CLI（`agent-hub schedule`）**：支持本机与 `--peer` 跨机全生命周期管理及 Agent 主动进度/结单汇报（`agent-hub schedule report`）。

## 2. 无人值守自动直发与混合收口机制

### 2.1 免点击后台直发

- **Antigravity**：Host 后台直接通过 `apps/host-agent/src/antigravity/bridge.ts`（Sidecar v2）投递新建或续聊消息，无需人工点「启动」，桌面 GUI 关闭照常触发。复用已有会话（`reuse`）在 `machine-v2` 下始终优先走原生队列（`mode: 'queue'`），避免因目标会话此刻正在处理其他消息而 409 拒发或擅自新建会话破坏上下文。
- **Codex**：Host 后台直连原桌面运行时，默认按 `full-access` 无人值守执行；复用会话空闲时直发，忙时优先复用兼容原生队列或在严格前置拦截（未创建回执）后安全退避等待。
- **EasyWork**：通过 `:4319` EWDAP/1 加密通道投递，默认 `allow_all` 免弹窗执行；复用会话走 `auto` 自动忙时入队。
- **不重复投递的前置重试边界**：仅当上游返回已确认的「入队前 / 建回执前」瞬时忙碌或未就绪拒绝（如 Sidecar 未就绪、Codex 运行时未连接或忙时前置 409）时，引擎才保持 `queued` 状态并复用同一 `operationId` 与冻结提示词做有界退避重试；每次发起投递前先在磁盘清除待重试标记，崩溃或遇到未知/入队后错误绝不自动重放。

### 2.2 混合收口模式（解决多轮 / 跨机异步误判结束）

每次定时触发时，Host 生成唯一 `runId` 并在投递正文前自动注入运行上下文头与汇报命令：

```text
[定时任务｜scheduleId: <id>｜runId: <runId>｜收口模式: auto|explicit]
阶段变化或任务真正完成时，请调用：
agent-hub schedule report --run-id <runId> --status waiting|succeeded|failed --summary "一句话结论"
```

- **`auto`（默认：智能单轮 + 可显式延展）**：
  - 若 Agent 主动调用 `report --status succeeded|failed|cancelled`，直接按上报时刻与摘要封账 `finishedAt`。
  - 若 Agent 调用 `report --status waiting`（例如派发跨机异步协作或等待后台长任务）或存在待审批项，任务转入 `waiting`，**本轮空闲不提前结单，不触发自动归档**，等待后续轮次主动 `report` 结单。
  - 若为普通单轮任务且未声明 `waiting`、无未决审批，本轮上游终态后自动兜底封账，防止简单模型忘调 CLI 导致挂死。
- **`explicit`（严格显式收口）**：
  - 面向明确的多轮流水线或跨机编排，**仅认 Agent 主动调用 `report --status succeeded|failed|cancelled`**（或人工手动结单）才封账 `finishedAt` 并执行会话自动归档。
  - 配套 **空闲未结单告警**（`idleWarnMinutes`，默认 15 分钟）与 **总超时上限**（`timeoutMinutes`，默认 60 分钟）。

### 2.3 时长设置与日历块高推导

创建任务默认免手填「持续时长」，同时支持在桌面端日历通过点击整点/半点与拖拽任务框上下边缘调整可选「预计时长」（`estimatedDurationMinutes`，1–1440 分钟，向后兼容）：

- **已执行（过去时段）**：使用运行账本实测耗时 `finishedAt - startedAt`（`< 25m` 保底单行可读方卡）。
- **执行中 / 等待回调（当前）**：从 `startedAt` 实时延伸至当前时间线。
- **待触发（未来时段）**：若显式设置了 `estimatedDurationMinutes` 则按预计时长绘制（`durationSource: 'estimated'`）；未设置时有成功历史取最近 5 次成功平均耗时（`historical_avg`），从未跑过则按 25 分钟默认槽位展示（`default_slot`）。当预计时长超出当前 `timeoutMinutes` 时自动放宽超时封顶，但不反向收紧超时上限。

### 2.4 桌面端查看与编辑

单击任务查看详情和执行历史。日视图使用右侧栏，周、月和列表视图使用详情抽屉。双击任务或点击「编辑」打开独立弹窗。取消时丢弃本次修改，保存后按执行电脑和任务 ID 选中返回的任务。

「新建任务」默认每天 09:00 执行。点选日历空白时段会预填单次执行的日期和时间，拖选还会带入预计时长。任务名称、任务内容、执行频率、电脑与 Agent 常驻弹窗。会话、收口、模型、推理强度、时长和超时设置默认折叠。

每天、工作日和每周单日使用对应的协议类型，每周多选按五段 Cron 的星期列表保存。固定间隔与自定义 Cron 归入「自定义」。编辑时仅在执行计划发生变化时提交 `schedule`，保留原计划的类型、时区和单次时间精度。本机预览复用 Host 的下次执行时间算法，远端计划变更后以执行电脑返回的时间为准。

## 3. 协议与接口边界

- 能力标识：`scheduled-tasks:v1`。
- **本机管理 IPC（`packages/protocol/src/host-local-admin.ts`）**：`listScheduledTasks`、`getScheduledTask`、`createScheduledTask`、`updateScheduledTask`、`deleteScheduledTask`、`setScheduledTaskEnabled`、`runScheduledTask`、`listScheduledTaskRuns`、`reportScheduledTaskRun`、`getScheduledTaskCalendar`。
- **认证 HTTPS 路由（`apps/host-agent/src/runtime-server.ts`）**：
  - `GET /v1/scheduled-tasks`
  - `POST /v1/scheduled-tasks`
  - `GET /v1/scheduled-tasks/calendar`
  - `GET /v1/scheduled-tasks/:id`
  - `PATCH /v1/scheduled-tasks/:id`
  - `DELETE /v1/scheduled-tasks/:id`
  - `POST /v1/scheduled-tasks/:id/enable`
  - `POST /v1/scheduled-tasks/:id/disable`
  - `POST /v1/scheduled-tasks/:id/run`
  - `GET /v1/scheduled-tasks/:id/runs`
  - `POST /v1/scheduled-tasks/runs/:runId/report`
