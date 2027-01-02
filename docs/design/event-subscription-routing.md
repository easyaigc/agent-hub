# 事件订阅与跨机规则路由引擎 — 代码级架构与设计方案（终版 v2）

> **状态**：终版（已消化 GPT-6.3 Astra Ultra + Gemini 4 Carbon High 两方独立 Review 全部 P0/P1 与关键 P2 意见）
> **基线提交**：`origin/main` (`053e05c44ab024dfb9e06c106bc146e1e78f3a06`)
> **开发分支 / 工作树**：`codex/feat/event-subscription-routing`（`~/projects/.worktrees/event-subscriptions/agent-hub-app`）

---

## 0. 双模型独立 Review 意见消化记录

本次设计经背靠背两方独立审查（`gpt-6.3-astra / ultra` 与 `gemini-4-carbon-high`），均判定「修订后通过」。所有 P0 / P1 及核心 P2 缺陷已全量采纳并固化到以下终版设计中：

| 来源编号                             | 核心缺陷                                                                                                                                                                                                         | 采纳与修订落点                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Astra P0-01 / Carbon P0-1            | 受限配对设备经 `/v1/event-subscriptions` + `/test` 借托管机凭证实施困惑副手跨机越权注入与快照越界                                                                                                                | **采纳**：受限 `authenticatedDevice` 仅允许管理 `match.hosts === 'self'` 且 `handler.hostId === 'self'` 且不含 `easywork` 的本机规则，严格校验 `allowedAgents` 子集，绑定 `ownerBinding`（`publicKeySha256`/`grantId`/`expiresAt`）并在撤销/到期时立即停发；`includeActiveSnapshot` 严格取规则 `match` 过滤器交集。                                                      |
| Astra P0-02                          | `easywork-client.ts` 写操作位于切路循环内，超时后可跨路由重发写入                                                                                                                                                | **采纳**：拆离建连切路与已写保护，写出 `turn/start` 或 `turn/steer` 后遇超时/断连禁止切路重发，直接只读查原回执或标 `outcome_unknown`。                                                                                                                                                                                                                                  |
| Astra P0-03                          | 无发送前持久认领账本，进程崩溃或 1000 键淘汰可导致重复投递                                                                                                                                                       | **采纳**：发前原子落盘不可变 `claim` 记录（含 `operationId`、完整目标、批次与 `deliveryKeys`），落盘失败不发；启动时 `sending` 转为 `outcome_unknown`；展示历史（每规则 100 条）与去重保护集分离，活跃项与 `outcome_unknown` 永不淘汰。                                                                                                                                  |
| Astra P1-01 / Carbon P0-2 & P0-3     | Relay 路由白名单 404、`operation-scope.ts` 拦截纯 Antigravity 授权、逐次建拆 Relay 隧道触发限流、无 `AbortSignal` 泄漏、仅支持 GET/POST                                                                          | **采纳**：更新 `relay-transport.ts` 白名单与请求体策略、`operation-scope.ts` 新增 `multi-agent-shared` 路由及共享能力；跨机管理一律用 `GET` + 具名 `POST`；全链路透传 `AbortSignal`；`RemoteAttentionSubscriber` 按目标/证书/凭据代次复用持久 `PinnedTlsHttpSession` 或 `RelayE2eeTunnelClient`。                                                                        |
| Astra P1-06/07 / Carbon P0-4         | 三端 `steer` 竞态（含 Codex HTTP 200 `not-submitted`、AGY 409、反向 `idle->running`）、`waiting-for-approval`/`failed` 分支、AGY 归档伪装 200 OK、本机 `asUser:true`、EW loopback 寻址、`hasEncodedPayload` 误拦 | **采纳**：精确化三端前置未受理轮次竞态单次补偿（关联新旧 `operationId`）；目标归档/存在性统一经权威目录+能力核验；`failed(turnId=null)` 走 `next-turn`、`waiting-for-approval` 视为 steer 不可用走 `onSteerUnavailable`；本机/跨机 AGY 统一 `asUser:true`（`steer` 禁传 `asUser:false`/`model`/`effort`/`title`）；EW `'self'` 仅匹配 loopback；渲染防误触 Base64 检测。 |
| Astra P1-03 / Carbon P1-1            | 冷态 `GET /v1/attention` 空假象；新建/重启/重启用规则击穿 `openedAt < createdAt` 基线；重连清空游标漏事件                                                                                                        | **采纳**：冷态读取先同步刷新；源端持久化活跃项 `firstObservedAt`；规则新建/重启用写入 `seededKeys` 基线防存量刷屏；正常重连保留 `(epoch, seq)` 游标续读。                                                                                                                                                                                                                |
| Astra P1-05 / Carbon P1-2            | AGY 15s 快照过期与 Codex IPC 瞬断误判 `resolved`；抢占手机 `notification.json`                                                                                                                                   | **采纳**：区分权威空与观测过期/离线，离线期间冻结 `activeMap` 不发假 `resolved`；事件引擎独立维护 AGY 完成消费位置，零接触 `notification.json`。                                                                                                                                                                                                                         |
| Astra P1-04/08 / Carbon P1-3         | Codex `wireId` 不一致、`uncertain` 哈希碰撞、订阅 `resolved`/`updated` 被去重与发前复核吞掉                                                                                                                      | **采纳**：`attentionObservation` 统一输出可操作 `wireId`；`eventKey` 纳入完整 `(turnId, requestId/planId, operationId)`；投递去重绑定 `(ruleId, eventKey, phase, transitionSeq)`；存在性复核仅作用于 `opened`/`updated`。                                                                                                                                                |
| Astra P1-09 / Carbon P1-4            | 同机多规则与跨机双向总控（A↔B）缓慢乒乓死循环                                                                                                                                                                    | **采纳**：同机所有已启用规则处理会话自动互排；投递消息头打 `origin=agent-hub-event-engine｜hop=1` 染色标记，源端感知后置 `triggeredByEventEngine: true` 阻断衍生生命周期事件二次路由。                                                                                                                                                                                   |
| Astra P1-10 / Carbon P1-5            | `peers-v2.json` 跨进程变更不感知；凭据脱敏覆盖不全                                                                                                                                                               | **采纳**：10s 轻量 `mtimeMs` 检查同步配对/网络配置变更；扩展 `redactAttentionPayload()` 覆盖 `ahgrant_`、JWT、URL 凭据、CLI/env secret、PEM 私钥与 `isSecret` 题干/选项保护。                                                                                                                                                                                            |
| Astra P2-01/02/03 / Carbon P1-6 & P2 | Local Admin 5s/10s 超时掐断 `test`；缺托管机视角目标选择器；字节分页预算；`receivingDeadline` GET 排空；`state-v1.json` 写盘节流                                                                                 | **采纳**：提升 Local Admin 服务端超时至 35s、`test` 客户端 30s + `clientOperationId` + 默认 `dryRun: true`；新增 `listEventRoutingTargets`；分页列表与渲染溢出留待下批；`GET /v1/attention/events` 显式 `request.resume()`；抑制/限流日志节流刷盘；429 使用专用错误码 `ATTENTION_STREAM_BUSY`。                                                                          |

---

## 1. 总体架构与核心不变量

### 1.1 拓扑：「源端实时事件流（长轮询）+ 订阅端集中规则引擎」

- **本机模式**：`sources = self` 且 `handler.hostId = self` 时走进程内直通（0 HTTP、0 序列化开销）。
- **跨机多源模式**：一条规则可在托管 Host 上同时监听本机 + 多台已配对远端 Host（单向配对即可，无需远端反向配对）；订阅端通过长连接/复用 Relay 隧道长轮询 `GET /v1/attention/events?hostId=...&after=<seq>&epoch=<epoch>&waitMs=25000`，源端有新事件立即唤醒返回。
- **跨机目标模式**：规则的 `handler.hostId` 可指向 `'self'`（进程内直投）或任意已配对远端 `hostId`（经 `UnifiedPeerRegistry` 跨机投递）。

### 1.2 核心安全与可靠性不变量

1. **Host 绝不代点审批，绝不自动反归档既有目标会话**；仅当规则显式配置 `handler.sessionMode = 'new'` 时按触发批次创建独立处理会话，`sessionMode = 'existing'` 严禁擅自新建回退会话。
2. **授权零越界**：受限 `authenticatedDevice` 不能借用托管机凭证订阅/投递第三机或操作 EasyWork；规则绑定 `ownerBinding`，授权撤销/过期即停发。
3. **写操作严格非重放**：发前原子持久化 `claim`；任何 `outcome_unknown` / 超时 / 5xx 绝不自动重试或跨路由重发；仅对明确未受理的轮次竞态允许最多 1 次新 `operationId` 补偿并关联原 ID。
4. **向后兼容**：新增独立能力 `attention-stream:v1`、`event-subscriptions:v1`；旧版 Host 缺失能力时优雅标记 `unsupported_legacy_host`，不破坏任何既有功能。

---

## 2. 协议契约（`packages/protocol`）

### 2.1 `packages/protocol/src/event-subscriptions.ts`

- **能力标识**：`ATTENTION_STREAM_CAPABILITY = 'attention-stream:v1'`、`EVENT_SUBSCRIPTIONS_CAPABILITY = 'event-subscriptions:v1'`。
- **内置事件类型（默认预置 `['approval', 'question', 'plan']`）**：
  - 状态型（进入 `AttentionEventHub.activeMap`，支持 `opened` / `updated` / `resolved`）：`approval`、`question`、`plan`、`uncertain`、`paused`。
  - 一次性（支持 `occurred`）：`failed`、`completed`、`interrupted`。
  - 可扩展命名空间类型：`${namespace}.${name}`（如 `schedule.failed`、`custom.deploy_gate`），读端前向兼容透传。
- **规则模型 `EventSubscriptionRule`**：
  - `match`: `eventTypes`（创建省略时默认 `['approval', 'question', 'plan']`，显式空数组拒绝）、`phases`（默认 `['opened', 'occurred']`）、`hosts`（`'self' | 'all_paired' | string[]`）、`agents`、`projectIds`、`excludeThreadIds`、`excludeTitlePatterns`、`allowChainingFromHandlers?: boolean`（默认 `false`）。
  - `handler`: 可判别联合（一期 `kind: 'conversation'`），支持 `sessionMode: 'existing' | 'new'`（默认 `'existing'` 指定已有对话，`'new'` 按批次自动新建对话），含 `hostId`（`'self'` 或精确 `hostId`）、`agent`、`threadId`（`existing` 必填）、`threadTitleHint`、`projectIdHint`、`deliveryMode`（默认 `'steer'`）、`onSteerUnavailable`（默认 `'queue'`）、`promptTemplate`（≤ 2 KiB）、`includeActiveSnapshot`（默认 `true`）。
  - `delivery`: `debounceMs`（默认 `1500`）、`cooldownMs`（默认 `0`）、`maxBatchSize`（默认 `10`）、`maxDispatchesPer5Min`（默认 `20`）。
  - `ownerBinding?`: `{ publicKeySha256: string; grantId?: string; expiresAt?: string | null }`（由受限设备创建时绑定，本机所有者创建为 `null`）。
- **确定性事件键与投递去重键**：
  - `computeHubEventKey(source, type)`：`sha256(JSON.stringify([source.hostId, source.agent, source.threadId, type, source.turnId ?? null, source.requestId ?? source.planId ?? null, source.operationId ?? null]))`
  - `computeDeliveryDedupeKey(ruleId, eventKey, phase, transitionSeq)`：区分 `opened` / `updated` / `resolved` / `occurred`，确保订阅 `resolved` 永不被 `opened` 吞掉。

### 2.2 `packages/protocol/src/relay-transport.ts` & `packages/protocol/src/host-local-admin.ts`

- `relay-transport.ts` 白名单放行：
  - `GET /v1/attention`、`GET /v1/attention/events`
  - `GET /v1/event-subscriptions`、`POST /v1/event-subscriptions`、`GET /v1/event-subscriptions/deliveries`、`GET /v1/event-subscriptions/targets`
  - 正则受控路径 `GET /v1/event-subscriptions/:ruleId`、`GET /v1/event-subscriptions/:ruleId/deliveries`、`POST /v1/event-subscriptions/:ruleId/(update|delete|enable|disable|test)`
- `host-local-admin.ts` 新增 10 个操作：
  - `listEventSubscriptions`、`getEventSubscription`、`createEventSubscription`、`updateEventSubscription`、`deleteEventSubscription`、`setEventSubscriptionEnabled`、`listEventDeliveries`、`testEventSubscription`（含 `clientOperationId`、`dryRun`）、`getAttentionSnapshot`、`listEventRoutingTargets`（返回托管机视角的本机未归档会话 + 已配对远端 Peer）。

---

## 3. Host 引擎模块（`apps/host-agent` + `packages/codex-adapter`）

1. **`packages/codex-adapter/src/runtime-session.ts`**：
   - 新增只读方法 `attentionObservation(threadId)` & `attentionObservations()`：直接从有 owner 的 `this.runtime.ipc.state(threadId)`（未加载会话同样可用）投影完整待办详情，使用与 `/v1/approvals` 一致的可操作 `wireId`（`${threadId}:${request.id}` / `${threadId}:async:${question.id}`），并提取 `projectId`、`projectName`、`title`、`detail`、`decisions`、`decisionLabels`、`questions`（含 `isSecret`）、`plan` 与 `triggeredByEventEngine`。过滤空 `threadId` 创建占位项。
2. **`apps/host-agent/src/attention-hub.ts`（`AttentionEventHub`）**：
   - 维护本机 `epoch`、`seq`、`activeMap`、有界事件环（512 条）、挂起长轮询 `waiters`（上限 32，超限返回 `429 ATTENTION_STREAM_BUSY`）。
   - 持久化 `<hostStateDir>/event-subscriptions/attention-active-v1.json` 保留存量待办原始 `firstObservedAt`。
   - 区分权威空与观测过期/离线：Codex `live === false` 或 Antigravity `!owner` / 快照 > 15s 过期时冻结 `activeMap`，不发假 `resolved`。
   - 源端统一执行 `redactAttentionPayload()`（覆盖 `ah[pt]_`、`ahgrant_`、`Bearer`、`sk-`、`gh[pousr]_`、JWT、URL 凭据、CLI/env secret、PEM 私钥与 `isSecret` 保护）。
   - 支持冷态按需 `refreshSourcesOnce()`（首次 `GET /v1/attention` 或重同步立即触发实时对账）。
3. **`apps/host-agent/src/antigravity/routes.ts`**：
   - 新增独立 `AttentionEventHub` 推送钩子，1.5s 周期在 `hasConsumers()` 或有启用规则时持续扫描活跃运行会话的 `approvals/*.json`（区分新鲜快照与过期快照）以及独立跟踪的新完成/失败/中断 `commands`（绝不读写手机通知的 `notification.json`）。
4. **`apps/host-agent/src/remote-attention-subscriber.ts`（`RemoteAttentionSubscriber`）**：
   - 为每个被启用规则引用的远端 Peer 维护单条长轮询任务，按目标+证书+凭据代次复用直连 `PinnedTlsHttpSession` 或长生命周期 `RelayE2eeTunnelClient`，透传 `AbortSignal`；保留 `(epoch, seq)` 游标，仅在 `resyncRequired` 时按源端 `agentStates` 权威覆盖对账该 Peer 镜像；每 10s 检查 `peers-v2.json`/`credentials-v2.json`/`network-config-v1.json` `mtimeMs` 动态对账；区分 `404 ROUTE_NOT_ALLOWED` 与能力缺失，旧版标记 `unsupported_legacy_host`。
5. **`apps/host-agent/src/event-subscriptions.ts`（`EventSubscriptionEngine`）**：
   - 原子落盘 `rules-v1.json`、`claims-v1.json`（发前认领 + 永不淘汰活跃/未知键）、`deliveries-v1.json`（展示历史，抑制类事件节流刷盘）。
   - 新建/重启用规则时自动 `seed` 当前已知活跃键防存量刷屏；同机所有已启用规则处理者自动互排；支持 `triggeredByEventEngine` 跨机全事件类型 `hop=1` 防乒乓；短窗合并（`debounceMs`）+ 仅对 `opened`/`updated` 做发前存在性复核；按 UTF-8 字节（≤7,600 B）和分端字符上限（Codex/EasyWork ≤7,200 字符、Antigravity ≤3,800 字符）双预算渲染，溢出项留待下批绝不记成功。
6. **`apps/host-agent/src/event-action-dispatcher.ts`（`EventActionDispatcher`）**：
   - 统一封装本机直投（Codex `session` / AGY `bridge` / 本地 loopback EasyWork）与跨机投递（`peer-transport` / `easywork-client`）。
   - 完整实现上文修订后的三端前置归档/能力/状态核验、默认 `steer` 状态机、`waiting-for-approval` 降级、确定性前置轮次竞态单次补偿（双向覆盖 `steer <-> next-turn`）、以及 `outcome_unknown` 零重放保护。
7. **`apps/host-agent/src/operation-scope.ts` & `runtime-server.ts` & `local-admin-ipc.ts`**：
   - 补齐 `multi-agent-shared` 路由权限与能力保留；`GET /v1/attention/events` 显式 `request.resume()`；`local-admin-ipc.ts` 服务端超时调至 35s；撤销设备绑定时自动通知引擎停发该设备拥有的规则。

---

## 4. `service-runtime`、CLI 与 Host Desktop Manager UI

1. **`packages/service-runtime/`**：
   - `easywork-client.ts`：拆离建连切路与写后保护，确保已写出的 `turn/start`/`turn/steer` 不在超时后跨路由重发。
   - `peer-transport.ts` & `relay-client.ts`：全链路透传 `AbortSignal`，扩展 `isBusyRejection` 覆盖 AGY `steer` 轮次结束/变化 409，透出 `fetchPeerCodexHistory` 的 `archived`/`capabilities`，新增 `attention` 与 `event-subscriptions` 客户端方法（严格使用 `GET` / 具名 `POST`）及复用会话/隧道支持。
   - `host-local-admin-client.ts`：新增 10 个本地管理方法（`testEventSubscription` 30s 超时）。
   - `agent-hub-cli.ts`：新增 `agent-hub attention` 与 `agent-hub events list/get/create/update/enable/disable/delete/deliveries/test/targets`。
2. **`apps/host-desktop/`**：
   - 侧栏紧邻「定时任务」新增「事件订阅」（`events`）一级页面；
   - `ipc-contract.ts`、`main/service-controller.ts`、`main/index.ts`、`preload/index.ts`：完整贯通多机规则聚合、实时待办状态板、托管机视角目标选择器（`listEventRoutingTargets`）、规则 CRUD、投递记录与试运行（默认预览，显式确认真实试发并带稳定 `clientOperationId`）。
   - 新增 `EventSubscriptionsPage.tsx` 与 `EventRuleEditor.tsx`：默认勾选 `审批 + 提问 + 计划`（可展开更多事件）、来源设备/客户端多选、目标设备/客户端/对话下拉选择、默认 `steer` 投递模式与降级策略、源连接健康状态与活跃待办抽屉。
