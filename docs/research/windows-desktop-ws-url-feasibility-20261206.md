# Windows 原桌面替代连接方案技术可行性验证（2026-12-06）

日期：2026-12-06。范围：Windows 新版 Codex 原桌面（移除旧 `codex-ipc` 后）的替代连接路线调研与最小隔离验证。下文第 1–6 节保留初期研究时点；同日后续已进入隔离源码修复，新增发现见第 7 节。**未修改正式配置，未生产部署。**

关联文档：[Windows 原桌面连接适配可行性研究（2026-12-05）](./windows-desktop-connection-feasibility-20261205.md)、[Windows 共享连接隔离验证（2026-12-05）](../acceptance/windows-shared-connection-isolated-20261205.md)。

## 1. 结论与决策建议

**在 2026-12-05 评估的 `CODEX_CLI_PATH` 启动拦截路线之外，本轮确认并验证了一条更干净的首选替代路线：`CODEX_APP_SERVER_WS_URL` + 本机回环对端进程校验代理 + 唯一官方 `codex.exe app-server`（上游采用 `--ws-auth capability-token` 或 Windows 11 原生 `--listen unix://`）。**

- **已验证通过**：
  - 桌面原生通过 `CODEX_APP_SERVER_WS_URL` 接入共享 `codex.exe app-server`、零重复拉起子进程、对端进程鉴权拦截未授权本机进程；
  - 跨客户端实时广播（`thread/started`、`thread/status/changed`、`thread/readState/changed`、`thread/name/updated`）；
  - 零 Turn 会话内存态读取（`thread/loaded/list` + `thread/read`）；
  - 双向独立断线重连（Host 断开不影响桌面；桌面退出重开不影响 Host 且自动重连）；
  - **多客户端真实 Turn 流式推送、双端同时审批、审批竞争安全、`serverRequest/resolved` 自动撤回、审批挂起期间中途加入重放（`waitingOnApproval`）与跨端 `turn/interrupt`**（经隔离本地 Mock Responses SSE 服务在真实 `codex.exe 0.174.0-alpha.17` 引擎上实测通过）；
  - 用户配置普通 stdio MCP 服务器正常初始化并暴露给模型；
  - `[windows] sandbox = "unelevated"` 的 4/4 OS 级读写隔离。
- **已明确边界与剩余待验项**：
  - 沙箱机制已完全摸清：`codex.exe` 存在两套 `elevated` 路径——MSIX `RegisteredCore`（`features.windows_sandbox_service=true`，强校验调用方 `GetPackageFamilyName`）与独立 CLI `elevated`（`features.windows_sandbox_service=false`，走 `CredReadW` + `CreateProcessWithLogonW` + `codex-command-runner.exe` 拷贝，不要求 MSIX 包身份）；
  - 仍需在真实登录账号下核对 2 项真实端到端表现：① 外部启动的 `codex.exe`（`windows_sandbox_service=false`）直接复用本机既有 `elevated` 环境（还是选择 `unelevated`）在常规开发工具链下的实际兼容性；② 真实桌面窗口 UI 渲染（非协议层）对双端审批卡片消失与流式输出的可见刷新，以及 `node_repl`/`artifact_session`/`cua_repl` 实际执行。
- **当前状态定性**：基础共享架构、传输鉴权、双向恢复与 `unelevated` 沙箱边界**可行且有隔离实证**；完整产品替代仍需完成独立登录态验证后方可进入源码实现与正式接入。

## 2. 故障背景与本轮研究基线

### 2.1 断连根因复核

本机正式 Host 进程与监听保持存活，但 `/healthz` 为 `degraded`（`ready/bridge/reader=false`），持续报 `WINDOWS_DESKTOP_NOT_RUNNING`。交叉核对桌面 MSIX 历史日志与当前安装归档确认：

- `[IpcRouter] I am the router`（`\\.\pipe\codex-ipc`）最后出现于 **2026-11-28（`26.1103.4239.0`）**；
- 从 **2026-11-29（`26.1120.6357.0`）** 起，经 `26.1123.12889.0`、`26.1123.13983.0` 至本轮 **`26.1201.5006.0`**，`IpcRouter` 与旧协议方法（`thread-stream-state-changed`、`thread-follower-start-turn`、`thread-follower-interrupt-turn`）均已移除；`app.asar` 中仅在权限检查模块残留 `\\.\pipe\codex-ipc` 路径函数。
- 因此仅更新旧配置中的安装路径无法恢复旧 `codex-ipc` 连接。

### 2.2 本轮环境与二进制指纹

| 对象                                        | 本轮基线（仅作环境元数据，不作为版本门禁）                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 仓库基线                                    | `e7b6eef152e9a866020a13de347e560ea75f498a`                                                        |
| 桌面包标识 / 应用版本                       | `OpenAI.Codex_26.1201.5006.0_x64` / `26.1201.41126`                                               |
| `ChatGPT.exe` SHA-256                       | `33dc692b8ded1802738e2fa3c439052c5d319f04492cf142d1e09a39136738ac`                                |
| `resources/app.asar` SHA-256                | `3637cf86f724b539ba16b15e633e7f509426eaef9924a9afae46060a4cd48094`                                |
| 官方 CLI 版本 / SHA-256                     | `codex-cli 0.174.0-alpha.17` / `c1ef067ded4f73a84d01bef762949b2003e0d69a12d08397b362b343c199d20a` |
| `codex-windows-sandbox-service.exe` SHA-256 | `3a7a0db6a3c922b61389948d45ebdbf4193160b7515a1f88616a04a51dbefcda`                                |

隔离边界：所有测试均使用独立临时 `<ISOLATED_ROOT>`（独立 `CODEX_HOME`、`--user-data-dir`、`CODEX_ELECTRON_USER_DATA_PATH`、工作区与外部对照目录），未读写正式 `<CODEX_HOME>`，未复制正式凭据或历史，未运行 elevated 沙箱初始化，测试后立即终止全部实验子进程并清理临时目录，核对正式 Host 与桌面原进程 PID 及启动时间未变。

## 3. 候选替代路线架构与横向对比

### 3.1 新方案架构：`CODEX_APP_SERVER_WS_URL` + 对端进程校验代理

```mermaid
flowchart LR
    D["Codex 桌面 (ChatGPT.exe / utility)"] -->|"CODEX_APP_SERVER_WS_URL=ws://127.0.0.1:&lt;proxy&gt;"| P["本机回环对端进程校验代理"]
    P -->|"校验 TCP 对端 PID/父链/用户/会话/EXE 路径与 SHA-256<br/>通过后注入私有 Bearer Token 或转接 AF_UNIX"| S["唯一官方 codex.exe app-server<br/>(--ws-auth capability-token 或 --listen unix://)"]
    H["Host Agent (codex-adapter)"] -->|"私有 Bearer Token 或 AF_UNIX"| S
    M["手机 App"] -->|"既有 Host HTTPS + 设备凭据"| H
```

关键静态代码依据（`26.1201.5006.0` `app.asar`）：

1. **`WindowContext` 原生支持 `CODEX_APP_SERVER_WS_URL`**：当 `CODEX_APP_SERVER_FORCE_CLI !== "1"` 且目标为本地宿主时，读取 `process.env.CODEX_APP_SERVER_WS_URL ?? hostConfig.websocket_url`，对 `localhost`/`127.0.0.1`/`[::1]` 直接构造 `launch: { kind: "websocket", url }`（不走 SOCKS 代理、不要求 `durable` 云端鉴权）。
2. **`AppServerHost` 与传输层解耦**：`stdio` 与 `websocket` 共用同一个 `AppServerHost` 实例及 `setDesktopServerRequestMethods`（审批、elicitation 与窗口端口绑定机制在架构层同源）。企业受限 Owl 网络策略下 `nodeNetworkAllowed === false` 会拒绝原始 WebSocket；常规个人桌面环境下允许。
3. **不暴露无鉴权本机端口**：桌面直连 `CODEX_APP_SERVER_WS_URL` 不带 `Authorization` 头，而 `codex.exe --ws-auth capability-token` 实测严格校验 `Authorization: Bearer`（无头及 `?token=` 查询参数均返回 HTTP 401）。由本机回环代理在 TCP 握手升级阶段按对端端口核验操作系统进程身份（同用户、同会话、精确 `ChatGPT.exe` 镜像与父进程链），拒绝任意其他本机进程，再代为注入内部私有 token 转发到 `codex.exe app-server`。

### 3.2 新发现的传输层能力：Windows 11 原生 `--listen unix://`

本轮实测证实 `codex.exe 0.174.0-alpha.17` 在 Windows 11 上已原生实现 `--listen unix://`：

- 当 `<CODEX_HOME>\app-server-control\app-server-control.sock` 路径长度小于 `SUN_LEN`（108 字节）且目录由 `codex.exe` 自行创建为当前用户私有 NTFS DACL 时，`codex.exe` 成功监听控制套接字，并内置对端 PID 与非提权当前用户令牌校验。
- 官方 `codex.exe app-server daemon version` 实测通过该 Windows AF_UNIX 套接字连接成功，返回 `status: "running"`, `appServerVersion: "0.174.0-alpha.17"`。
- **现阶段限制**：
  - 桌面端 `app.asar` 在 `CODEX_APP_SERVER_USE_LOCAL_DAEMON` 分支硬编码排除 Windows（`"win32" !== process.platform`），故桌面暂不能自动直连该 `.sock`；
  - Node.js 的 `net.createConnection(path)` 在 Windows 上会将路径按命名管道处理（报 `EACCES`），接入方需使用 Winsock `AF_UNIX`（如 .NET `UnixDomainSocketEndPoint` / 原生 helper）或官方 `codex.exe app-server proxy`（透传原始 WebSocket 字节流，非 JSON-RPC 行协议）。
- **价值定位**：可作为方案 A 的上游安全传输层（彻底消除 `codex.exe` 自身监听的 TCP 端口），并为未来上游开放 Windows `CODEX_APP_SERVER_USE_LOCAL_DAEMON` 预留平滑迁移路径。

### 3.3 全部替代路线横向对比

| 候选路线                                                                    | 状态判定                             | 关键优势                                                                                                   | 关键制约与未验项                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **方案 A：`CODEX_APP_SERVER_WS_URL` + 对端进程校验代理 + 唯一 `codex.exe`** | **首选候选（本轮隔离基础验证通过）** | 不使用停用的 `CODEX_CLI_PATH` 垫片；桌面零重复拉起子进程；双向独立断线重连通过；`unelevated` 沙箱 4/4 通过 | 外部 `codex.exe` 无 MSIX 包身份，无法触发 `WindowsSandboxService` provisioning；未自动继承运行期随机 `CODEX_APP_TOOLS_PIPE_PATH`；登录态活跃 Turn / UI 刷新 / 双端审批待验                           |
| **方案 B：Windows 官方 `CODEX_APP_SERVER_USE_LOCAL_DAEMON` 直连**           | **上游暂未对 Win 开放**              | 无需桌面启动变量改造                                                                                       | `app.asar` 显式写死 `"win32" !== process.platform`；仅 `--listen unix://` 可先作为方案 A 上游传输                                                                                                    |
| **方案 C：`CODEX_CLI_PATH` 拦截启动器（2026-12-05 路线）**                  | **次选（受限更多）**                 | 进程由 `ChatGPT.exe` 拉起                                                                                  | `app.asar` 对 `source === "override"` 显式删除 `CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY`、跳过 `features.windows_sandbox_service` 及 `--mcp-launch-cwd`，且与仓库停用全局 `CODEX_CLI_PATH` 垫片方向冲突 |
| **方案 D：直连 `\\.\pipe\codex-app-tools-<uuid>`**                          | **不选为主连接方案**                 | 无需改变桌面启动方式                                                                                       | 仅为有限工具 MCP 通道，无流式 Turn/审批/完整会话状态，缺少第三方常驻授权契约                                                                                                                         |
| **方案 E：另起独立 `codex.exe`（`managed-runtime`）**                       | **不符合原桌面目标**                 | 改动小                                                                                                     | 双实例必然触发 `already has an active writer` 冲突，无法反映原桌面实时状态                                                                                                                           |

## 4. 门槛 1 验证结果：Windows 沙箱隔离边界

本轮在隔离目录（独立 `CODEX_HOME`、`workspace` 与兄弟目录 `outside`）中，通过外部拉起官方 `codex.exe app-server`（不具备 MSIX 包身份）并调用 `command/exec`，测试了 4 组沙箱配置：

| 测试配置                                                                                           | `readOnly` 写 `workspace`            | `readOnly` 写 `outside`              | `workspaceWrite` 写 `workspace`      | `workspaceWrite` 写 `outside`        | 判定                                                      |
| -------------------------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------ | ------------------------------------ | ------------------------------------ | --------------------------------------------------------- |
| **1a. 未设置 `[windows] sandbox`（仅 `sandbox_mode="workspace-write"`）**                          | 写入成功（`exit=0`）                 | —                                    | —                                    | 写入成功（`exit=0`）                 | **无隔离**（复现并解释 2026-12-05 失败原因）              |
| **1b. 显式 `[windows] sandbox = "unelevated"`**                                                    | **拒绝访问**（`exit=1`，未创建文件） | **拒绝访问**（`exit=1`，未创建文件） | **允许写入**（`exit=0`，已创建文件） | **拒绝访问**（`exit=1`，未创建文件） | **4/4 OS 级隔离通过**（无需管理员权限、无需 MSIX 包身份） |
| **1c. `[windows] sandbox = "elevated"`（未初始化的隔离 `CODEX_HOME`）**                            | RPC `-32603` 失败，未创建文件        | RPC `-32603` 失败，未创建文件        | RPC `-32603` 失败，未创建文件        | RPC `-32603` 失败，未创建文件        | **Fail-closed（安全失败）**，未静默降级为无沙箱           |
| **1d. `elevated` + `-c features.windows_sandbox_service=true` + 包族环境变量（未初始化隔离目录）** | RPC `-32603` 失败，未创建文件        | RPC `-32603` 失败，未创建文件        | RPC `-32603` 失败，未创建文件        | RPC `-32603` 失败，未创建文件        | **Fail-closed（安全失败）**                               |

**静态二进制与进程身份核对补充（完全摸清两套 `elevated` 路径）**：

- 实测本机运行中进程包身份（`GetPackageFamilyName`）：正式 `ChatGPT.exe` 主进程、utility 进程及其拉起的 `codex.exe` 子进程均携带 `OpenAI.Codex_2p2nqsd0c76g0`；而由非打包 `node.exe` 拉起的进程为 `APPMODEL_ERROR_NO_PACKAGE`。
- `codex.exe 0.174.0-alpha.17` 与 `codex-windows-sandbox-service.exe` 的静态核验确认 Windows `elevated` 存在**两条独立路径**：
  1. **MSIX `RegisteredCore` 路径（`features.windows_sandbox_service=true`，桌面原生默认启用）**：不仅在 provisioning 阶段由 `codex-windows-sandbox-service.exe` 校验 `GetPackageFamilyName`，**在执行阶段 `codex.exe` 自身也会检查 `registered Core process has no package identity`**。外部直接拉起的无包身份 `codex.exe` 无法走此路径；只有从已打包 MSIX 进程（如用户启动的 `ChatGPT.exe`）派生的子进程才天然继承 `OpenAI.Codex_2p2nqsd0c76g0`。
  2. **标准 CLI `elevated` 路径（`features.windows_sandbox_service=false`，独立 `codex.exe` CLI 的默认路径）**：不依赖 MSIX 包身份，通过 `CredReadW` + `CreateProcessWithLogonW` + 拷贝 `codex-command-runner.exe`（`helper copy: validating command-runner`）以既有受限沙箱账号执行命令。
- 对比“用户亲自启动原应用保持包身份”与“方案 A 外部启动 `codex.exe`”：
  - 若由原桌面 `ChatGPT.exe` 派生 `codex.exe`（即 `CODEX_CLI_PATH` 拦截路径），虽然 OS 令牌会继承 `OpenAI.Codex_2p2nqsd0c76g0`，但 `app.asar` 识别 `source === "override"` 后会主动删除 `CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY`、关闭 `-c features.windows_sandbox_service=true` 且跳过 `--mcp-launch-cwd`，同样无法在合规前提下自动激活 `RegisteredCore`（本仓库规则禁止在垫片中伪造官方参数或包变量），且生命周期退回“桌面关则服务死”；
  - 因此在方案 A（`CODEX_APP_SERVER_WS_URL`）下，沙箱路线应明确为：**① 优先验证独立 `codex.exe`（`windows_sandbox_service=false`）复用标准 CLI `elevated`（由用户原生安装/CLI 完成一次性初始化，Host 不代做提权 setup）**；**② 以本轮已实证 4/4 通过的 `unelevated` 作为免初始化保底策略**（注意 `unelevated` 受限令牌下非系统目录工具链如用户 `AppData` 内的自定义 `node.exe` 可能受 ACL 限制）。

## 5.2 补证结果：真实 Turn 流式推送、双端审批竞争、中途加入重放与普通 MCP

为在不触碰正式凭据与真实账号的前提下验证多客户端 Turn 与审批路由的底层真实行为，本轮在隔离 `<ISOLATED_ROOT>` 中启动本地 Mock OpenAI Responses SSE 服务，将真实 `codex.exe 0.174.0-alpha.17 app-server` 指向该本地服务（`approval_policy = "on-request"`、`[windows] sandbox = "unelevated"`），同时配置一个本地无害 stdio MCP 服务器（`probe_echo`），并接入两个独立 WebSocket 客户端（模拟桌面 `DesktopA` 与模拟 Host `HostB`）。

| 实测场景                                                                     | 实测结果 | 关键协议观测                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 普通用户 stdio MCP 加载                                                      | **通过** | `mcpServerStatus/list` 返回 `probe_echo` 工具 `probe_ping`；实际发给模型请求的工具列表中包含 `exec_command`、`write_stdin`、`request_user_input`、`view_image`、`multi_agent_v1`、`mcp__probe_echo` 等全部常规工具                                                                                                                |
| 场景 1：桌面未打开该会话（未订阅），Host 发起 Turn 1                         | **通过** | 未订阅的 `DesktopA` 立即收到全局事件 `thread/started`、`thread/status/changed`、`thread/readState/changed`（侧栏新建/运行状态/未读标记实时同步），但不接收噪声 `turn/started` / `item/agentMessage/delta`                                                                                                                         |
| 场景 2：双端同时打开同一会话，Host 发起 Turn 2 触发 `exec_command` 提权审批  | **通过** | `DesktopA` 与 `HostB` **同时收到相同 `id` 的 `item/commandExecution/requestApproval`**；`DesktopA` 回复 `{ decision: "accept" }` 后，**双端立即收到 `serverRequest/resolved`**，随后双端同步收到 `item/agentMessage/delta` 与 `turn/completed`；`HostB` 补发迟到的竞争回复 `{ decision: "decline" }` 被安全忽略，连接不报错不重放 |
| 场景 3：Host 发起 Turn 3 并卡在审批，桌面随后中途点开会话（`thread/resume`） | **通过** | 中途加入前 `DesktopA` 未收审批；调用 `thread/resume` 后立即返回 `status: { type: "active", activeFlags: ["waitingOnApproval"] }`，且 **`codex.exe` 自动向 `DesktopA` 重放挂起中的 `item/commandExecution/requestApproval`（同 `id`）**                                                                                            |
| 场景 3 续：桌面中途加入后调用 `turn/interrupt` 终止 Host 发起的挂起 Turn     | **通过** | `DesktopA` 调用 `turn/interrupt` 成功，**`HostB` 立即收到 `serverRequest/resolved` 且双端同步收到 `turn/completed`**                                                                                                                                                                                                              |

注：上述结果实证了 `codex.exe 0.174.0-alpha.17` 引擎层的多客户端事件、审批分发、竞争收口与中途重放全部符合预期；真实桌面 Electron 窗口的视觉渲染与真实模型对话仍须在最终 DEV 验收中用独立登录账号做端到端复核。

## 5. 门槛 2 验证结果：桌面原生工具、事件广播与双向断线恢复

本轮启动带有官方确定性参数（`-c features.code_mode_host=true`、`--plugin-mcp-launch-cwd unified-computer-use@openai-bundled cua_repl <ISOLATED_HOME>`、`--mcp-launch-cwd node_repl/artifact_session <OFFICIAL_NODE_REPL_EXE> <ISOLATED_HOME>` 及 `CODEX_MCP_NODE_PATH`，不伪造 `CODEX_APP_TOOLS_PIPE_PATH` 或任何 token）的共享 `codex.exe app-server`（配置 `[windows] sandbox = "unelevated"`），同时连接独立 `ChatGPT.exe`（经由对端校验代理）与模拟 Host 客户端。

| 验证项目                                      | 本轮实测结果              | 证据说明与边界                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 对端进程鉴权（防本机未授权访问）              | **本次通过**              | 非桌面 `node.exe` 连接代理被 `403` 拒绝；真实 `ChatGPT.exe` utility 进程（精确镜像路径 + 父 PID 匹配）放行                                                                                                                                                                                                                                        |
| 桌面零重复拉起执行器                          | **本次通过**              | `ChatGPT.exe` 启动并完成初始化后，未派生额外 `codex.exe` 子进程                                                                                                                                                                                                                                                                                   |
| 共享会话中实时广播                            | **本次通过**              | 模拟 Host 调用 `thread/start` 与 `thread/name/set`，代理确认真实 `ChatGPT.exe` 连接即时收到 `thread/started` 与 `thread/name/updated`                                                                                                                                                                                                             |
| 零 Turn 会话跨连接读取                        | **本次通过**              | 确认零 Turn 尚未落盘导致 `thread/resume` 报 `-32600 no rollout found`；但 `thread/loaded/list` 包含该 ID 且 `thread/read`（`includeTurns: false`）在 Host 断线重连后依然成功                                                                                                                                                                      |
| 共享会话内沙箱隔离保持                        | **本次通过**              | 桌面连接并执行 `config/batchWrite` 后，`[windows] sandbox = "unelevated"` 保持未被覆盖；共享服务内 `workspaceWrite` 写工作区成功（`exit=0`）、写外部兄弟目录被拦截（`exit=1`、`拒绝访问。`）                                                                                                                                                      |
| Host 断开/重连不影响桌面                      | **本次通过**              | 关闭 Host WS 后，`ChatGPT.exe` 连接保持打开；Host 重连初始化后继续读取同一内存线程                                                                                                                                                                                                                                                                |
| 桌面退出/重开不影响 Host                      | **本次通过**              | 终止 `ChatGPT.exe` #1 后，Host 连接保持打开且共享 `codex.exe` 存活；重启 `ChatGPT.exe` #2 自动通过校验重连同一服务，并实时收到 Host 新建线程的 `thread/started`                                                                                                                                                                                   |
| 插件安装与 MCP 列表                           | **部分通过 / 明确退化点** | 桌面通过共享 WS 正常完成 `marketplace/add` 与 `plugin/install`（`openai-primary-runtime` 的 `documents`/`pdf`/`spreadsheets`/`presentations`/`template-creator` 全部安装并启用）；但本轮无登录态且无 `CODEX_APP_TOOLS_PIPE_PATH` 下 `mcpServerStatus/list` 为空数组，**未证明 `codex_app`、`node_repl`、`artifact_session`、`cua_repl` 已可执行** |
| 真实模型活跃 Turn、桌面 UI 展示与双端审批竞争 | **未验证**                | 隔离 `CODEX_HOME` 未登录（未复制正式凭据），且未对桌面窗口做 UI 自动化；需在独立登录测试账号的真实桌面与手机验收阶段完成                                                                                                                                                                                                                          |

## 6. 方案 A 的工程约束与下一步准入条件

若决定将方案 A 推进到源码设计与正式接入前验收，需先解决并验证以下 4 项工程边界：

1. **桌面启动入口方式**：桌面必须携带 `CODEX_APP_SERVER_WS_URL=ws://127.0.0.1:<proxyPort>` 启动，且仅在用户正常退出后从新入口或配置好的用户登录环境重开才生效（不能热接管已在运行且采用 `stdio` 的旧桌面进程，也不得强退用户桌面）。同时需注意：当本机代理尚未启动时设置全局 `CODEX_APP_SERVER_WS_URL` 会导致桌面启动连接失败，因此需配合随用户登录自启的常驻代理/服务守护与快速回退开关，或采用固定监听端口 + 按需拉起唯一 `codex.exe`。
2. **沙箱策略明确化**：
   - 在独立 Windows 测试机或获批的验证窗口中，实测已初始化的 `[windows] sandbox = "elevated"` 是否可直接被外部拉起的 `codex.exe` 复用（不重新 provisioning）；
   - 若外部 `codex.exe` 无法复用 `elevated`（或需要包身份），需明确产品策略：采用已实证有效的 `unelevated` 作为共享模式沙箱，还是寻找带 MSIX 包身份的启动方式，绝不能退回无沙箱状态。
3. **桌面专属工具退化评估**：
   - 由于 `CODEX_APP_TOOLS_PIPE_PATH`（`\\.\pipe\codex-app-tools-<uuid>`）由 `ChatGPT.exe` 在启动后随机生成，独立先启动的 `codex.exe` 无法天然继承该管道；
   - 需在已登录隔离环境核实：缺少 `codex_app` 管道是否仅影响模型调用“操控 Codex 桌面 UI/创建侧栏会话”这一类内置工具，而不影响常规代码编辑、命令执行、Git、用户配置 MCP 与聊天审批；同时实测 `node_repl`、`artifact_session`、`cua_repl` 在带官方 `--mcp-launch-cwd` 参数时是否实际可用。
4. **独立登录态完整协议验收**：
   - 在独立登录账号的隔离环境中补齐真实模型 Turn 流式事件、桌面侧栏/对话实时刷新、手机与桌面双端审批竞争/过期撤回、以及 Host 断连后未知写入不重放的端到端实测。

## 7. 同日补充：旧会话工具配置被 Host 订阅固定

官方桌面代码已有按会话解除订阅、再恢复以更新 MCP 注册的机制。不能把未继承桌面启动环境，等同于官方没有运行期交接代码。

在独立 Codex home、真实官方执行引擎和合成本地模型/MCP 下，先让桌面客户端用第一代工具配置建立会话，再让 Host 订阅并保持连接。桌面客户端重新恢复该会话并传入第二代配置后，工具仍返回第一代标记；全局 MCP reload 和桌面单独解除订阅也不能更新。两个客户端都解除订阅后，由桌面重新恢复，工具才返回第二代标记。这证明长期保留的 Host 订阅会固定已加载会话的旧配置。

本次候选修复在核对准确会话空闲、没有执行中的轮次、命令和待审批请求后，只释放 Host 自己的订阅；下一次显式操作先等待释放完成，再恢复同一会话。未知释放结果先重新附着，不重放消息；旧引擎缺少可选方法时保留原有行为。任务完成事件在手机停止轮询后仍触发状态核对。审批请求不再因短暂清空状态缓存而被丢弃。

`scripts/windows-shared-tool-lifecycle.test.mjs` 使用真实官方共享服务和 Adapter 验证配置第一代到第二代更新、执行中保留订阅、完成后释放，以及两次合成模型请求没有重放。这是官方引擎协议与适配层实证，**不是原桌面浏览器授权、手机交互、Codex++ 或真实升级验收**；这些范围仍需分别补验。源码实现边界见[共享升级设计](../design/windows-shared-upgrade-compatibility.md)。
