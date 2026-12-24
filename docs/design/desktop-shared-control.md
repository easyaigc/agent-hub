# 原桌面共享服务的控制适配

2026-11-24 源码候选。部署和手机验收分别记录；当前功能状态只在[唯一功能清单](../plans/android-ios-alignment-20261107/progress.md)维护。

原 `desktop-runtime` 使用私有 follower IPC 取得桌面 owner、状态和控制。当前本机桌面未监听该入口，相关 follower 方法也未在当前桌面产物中发现，而原 Electron 启动的共享 App Server 仍正常运行。因此缺少 IPC 不应使实际可用的同一原桌面服务永久断连；不能仅通过修改版本声明恢复能力。

调用链为手机既有 HTTPS/设备授权 → Host 原有完整目标和不可变回执 → `RuntimeSession` → `DesktopRuntime` → 已验证的原桌面共享服务。外部 `agentId/hostId/workspaceId/runtimeId` 保持原值，仍为 `desktop-runtime`。不切换为托管运行时，不产生第二执行服务，不变更登录、密钥、草稿或操作 ID。

## 选择与归属

先使用原 IPC。仅 `ENOENT` 或 `ECONNREFUSED` 且已有明确共享 URL 时尝试共享适配；权限失败、协议结构不兼容和未知结果不触发替代写入。旧 IPC 和 Windows 原路径保持。

共享入口仅接受明确的回环 WS 根地址。验证私有 v2 环境与 launcher 摘要、owner 文件、当前用户、进程开始时间、原 Electron utility/launcher/官方 executor 父链及唯一端口监听。读前及命令写出前复核同一代身份；变更、歧义或退出撤销该次就绪。只关闭 Host 自己的 WebSocket，不关闭或重建原桌面服务。

安装器生成的共享 launcher 通过绝对路径 Node shebang 运行，进程可执行文件因此在应用包外。此时以已核对摘要的私有 wrapper 为依据，同时核对 shebang 指向的 Node 与实际解释器一致、进程首个脚本参数为准确 wrapper；仅在后续参数提到该路径不予接纳。原 Electron 父链、当前用户及唯一官方 executor 的校验继续执行，不以目录前缀误拒正常 Node 启动器，也不接受任意外部进程。

进程查询异步执行，不阻塞 Host HTTP。健康连接内的普通只读归属检查与 loaded 目录合并，并仅复用最多一秒的观察；历史中不存在的 owner 不逐条启动系统查询。显式命令仍单独刷新 loaded 目录并重新核验进程归属，然后才进入原持久化写出边界。断线清除读租期、模型/权限观察和旧代合并占位。

macOS 检查监听端口或进程归属达到五秒截止时间（原为两秒，提升以吸收瞬态高负载抖动）时，已验证的共享连接继续保持在线。该次读取暂停发布，已有快照沿用原有效期，后续读取重新校验。读取尾部在 500ms 新鲜窗口内复用刚完成的核验，并省去 `thread/resume` 后与写出前紧邻的重复核验，减少同一次发送中的重复子进程探测；`thread/resume` 前和实际写出前仍单独执行 `verify(true)` 新鲜归属校验，写入不会自动重试。共享空会话准备在 `thread/start` 写出前遇到瞬态监听/归属超时时，最多只读重试 3 次（间隔 300ms）；仍超时则拒绝为 `metadata-listener-timeout`（不吞没原因）。回复前只在原有三次归属查询内重新核验。遇到超时且未确认归属时返回 `503 DESKTOP_SHARED_LISTENER_TIMEOUT`，不主动打开聊天，不提交输入。首次连接、明确的归属变化和真实传输关闭继续按原规则处理。Host 诊断在 `desktop-shared-owner` 下分别记录 `listener-timeout` 和 `process-timeout`。

非分页会话的 `thread/read` 可能在一个 WebSocket 文本消息里返回全部轮次。Host 适配器完整解析已验证本机共享服务返回的文本，不再因单条响应大于 32 MiB 关闭共享连接。分页会话继续使用现有窗口。二进制帧、真实传输断开或归属变更仍撤销连接，结果未知的命令只核对原回执。

## 操作映射

| 领域含义      | 共享服务方法与约束                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 浏览项目/历史 | 原独立只读 reader 保持；不 resume、不发送模型输入。                                                                      |
| 当前会话可控  | `thread/loaded/list` 正面命中准确 ID，再用同服务 `thread/read` 验证目标及当前状态。持久历史不授予控制。                  |
| 最新状态      | 对已观察会话读取有界 turns/items 窗口，结合实际通知刷新；窗口不是完整历史，不替代原历史分页和未知回执核对。              |
| 显式发送/追加 | 只对已加载原会话 attach 同服务连接，省略模型、速度和权限覆盖；然后映射 `turn/start` / `turn/steer`，复用原持久提交边界。 |
| 停止          | 映射 `turn/interrupt`，要求准确且仍活动的原 Turn ID。                                                                    |
| 设置          | 映射 `thread/settings/update`，仅原操作已指定的设置进入请求。                                                            |
| 审批/问题回答 | 仅处理本连接收到且与同一线程/请求匹配的请求；等待准确 `serverRequest/resolved` 后确认。                                  |

读连接不会 attach 未加载对话或创建执行器；显式打开仍沿既有具名打开与原桌面 URI。结果未知不通过另一通道重发。断线/关闭使晚到读取失效，后续重连只建立新的观察，不迁移或重复输入。原 Host 的回执、审批、附加文件和恢复规则继续有效。

旧桌面预设同时携带 profile 提示与具体 sandbox；当前共享接口要求二者互斥。仅三种已知预设与具体 sandbox 类型一致时，保留完整 sandbox（含根目录和网络限制）及审批策略，移除重复提示。未知自定义 profile 或冲突在写出前拒绝，不猜测或扩大权限。

共享服务的 `thread.projectId` 同时转换为既有 owner 快照的 `workspaceKind`：非空项目 ID 对应 `project`，明确的 null 对应 `projectless`，缺失或无法识别的值保持未确认。独立新建仍先核对官方空会话的准确项目、目录及零 Turn，再确认同一原桌面 owner 后提交首条输入。不能因新通道省略旧字段，把已打开的空会话长期误判为接管失败；也不能用缺失字段推断无项目归属。

独立新建和主动打开在原有接管等待窗口内重新观测暂时超时的共享监听者。只有取得准确会话的当前 owner 快照才继续，归属发生变化时立即失败。创建回执区分深链接分发异常、监听校验超时、未观察到 owner 和空会话归属未确认。已落盘为仅观察的创建失败继续查询原回执，查询不会再次打开准备线程或执行原首条。

## 网络配置恢复

系统信任的 Serve HTTPS 地址与固定证书的 LAN/VPN 直连属于不同信任路径。迁移到 Headscale 后旧 `.ts.net` 地址不可凭名称继续宣称在线，也不能把新私有证书套成系统 CA。核对实际控制网络、Serve 路由、直连描述和原证书，再撤下已失效的配置广告。手机在原 Host 记录内学习/更新可达的固定证书入口，保留设备授权、草稿和原操作；不删除重建电脑记录。

## 验证边界

辅助回归覆盖无副作用读取、正面 loaded/归属门禁、同服务显式 attach、速度继承、持久化写出边界、未知结果不重放、审批确认及关闭后的晚到读取。真实部署另核共享服务进程归属、原 Host/证书/设备授权指纹、实际手机项目/历史读取与一次独占测试输入。HTTP、辅助测试及原生手机结果分别留证。

## 已结束轮次的异步问题回复

共享服务的轮次读取不包含原 follower 的 `turn.params`。回答已结束任务的问题时，Adapter 从该 live owner 返回的官方 `thread.path` 只读取得准确 Thread/Turn 的 `turn_context`，校验会话元数据、当前用户所有权、会话目录和非符号链接来源；头部与尾部读取有界，不导出对话正文，不修改历史。原审批策略、审批者、沙箱、可写根目录、临时目录排除、网络限制及工作目录组成不可变权限快照，不再先压缩成三种手机预设。无法完整表示的自定义规则仍拒绝，不能用电脑当前默认权限替代。

权限读取后再次核对原 owner、轮次和问题。快照仅由 Host 内部的问题操作生成并持久保存，纳入原消息指纹；外部回复请求不能注入它。结果未知和旧操作沿原 ID 查询，不重新生成权限或重发。运行中的问题仍使用原 Turn 的 steer，普通消息继续走既有默认权限路径。旧版已保存的预设权限回复继续兼容，新旧状态都保留原提交意图；不改变手机协议。

该范围的边界回归包括精确权限保留、目录/来源和轮次隔离、不支持规则的明确拒绝、快照指纹以及旧 IPC 的问题回复；真实部署和原生验收按功能清单分别记录。

## 通过原桌面共享服务准备空会话

2026-12-23 源码已实现并通过本机单元测试与真实共享服务探针验证；运行中的托管 Host 仍需经统一构建与部署后生效。

- **动机**：此前每次独立新建都会启动一次性 `codex app-server --stdio` 准备子进程执行 `thread/start`、`thread/name/set`、`thread/read` 后退出。当 macOS `fseventsd` 阻塞时，一次性准备进程的 `FSEventStreamStart` 与退出阶段的 `SkillsWatcher::drop_slow` 极易触及元数据 RPC / 退出超时，造成会话已落盘但准备状态停在 `materialized` / `metadata-unconfirmed`。
- **共享准备路径**：当 `DesktopSharedControl` 已就绪且通过新鲜归属校验时，`DesktopPreparedBridge` 优先复用同一原桌面共享 App Server 直接执行 `thread/start`（`ephemeral: false, historyMode: 'legacy'`）、`thread/name/set`（如有标题）与 `thread/read`（`includeTurns: true`）校验零 Turn、准确 `projectId` 和工作目录，写出前后均核验同一代共享身份，不再拉起一次性准备子进程。准备回执记录 `preparedVia: 'shared-desktop'`；原桌面无需额外进程即可直接持有该空会话并自动同步到桌面侧栏目录。
- **降级与安全边界**：当共享控制不可用、未就绪或使用旧 IPC / 非共享路径时，自动回退到既有 `DesktopThreadPreparer` 隔离准备进程（`preparedVia: 'isolated-preparer'`）。隔离准备器的 `empty`/`fork` 元数据 RPC 与退出等待上限由 `20s` / `12s` 提升至 `45s`，并输出细分诊断码（`metadata-start-timeout`、`metadata-name-timeout`、`metadata-read-timeout`、`metadata-exit-timeout`、`metadata-exit-nonzero`、`metadata-read-mismatch` 等），同时继续严格保持 `observe-only`、零 Turn 校验、准备进程未确认退出前禁止接管以及未知结果不重放约束。
