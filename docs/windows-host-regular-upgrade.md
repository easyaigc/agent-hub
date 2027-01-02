# Windows 受保护 Host 增量升级

冻结时从实际写入的 `bin/node.exe` 读取 PE 文件版本和产品版本，两者一致后才将目标版本写入 `runtime-manifest.json`。解析工具仅在构建时加载。Host Manager 的 Windows x64 发布还要求目标与构建进程使用同一完整 Node 24 版本，见[管理器分发与回退](design/host-desktop-manager.md#63-分发与回退)。

此入口适用于已有 `windows-host-regular-installation-v1` 安装。它使用本仓库从干净提交冻结的 Windows 运行闭包，不是 macOS `ditto` 生成的完整跨平台 Skill ZIP；原跨平台打包及 macOS 安装入口保持不变。部署记录必须同时保存 source commit、runtime manifest SHA-256 和本机验收回执，不能把 Windows 结果复制到其他电脑。

先执行构建与相关检查，从干净提交运行 `node scripts/windows-host-regular-runtime.mjs freeze <node.exe> <私有操作目录>`。冻结包包含同一提交的程序、Node 和依赖闭包，不包含身份、密钥或聊天。安装先验证完整清单，在同卷私有 staging 创建全部文件、再次验证后发布到按摘要命名的目录；已有目标必须完整匹配，不能覆盖未知部分。

`node scripts/windows-host-regular-upgrade.mjs prepare <runtime目录> <manifest SHA-256> <原launcher路径> <原launcher SHA-256>` 只准备候选及私有快照，不停止服务。保留 Host ID、状态、配置路径、端口和已有环境配置，候选只剔除已退役的 Windows Responses 转发设置。原 launcher 实现有变化时拒绝此入口，不能隐式重编译或修复旧安装。原 launcher 路径与摘要须来自已核对的实际私有安装，不能来自任意下载或未核实的命令行。

检查准备结果后用 `apply <operation目录>` 切换。入口核对旧指针、配置和 Task 快照，先停止准确旧进程，再保持 Task 的触发器、Settings、Principal 和安全描述符，只替换 Exec action。配置与指针分别采用原子替换及实际备份摘要核对。它们不是一个原子事务，也不对非协作 writer 提供内核 CAS；每阶段有独立 intent 和确认回执。启动后验证认证 HTTP 的原 Host 身份，以及监听端口对应的新 child／supervisor／launcher 三层 PID、启动时间、用户、会话、路径和命令。

`inspect` 可查看准备中途失败的阶段；仅在尚无 stop intent 且原指针与配置未改变时，`abandon-preparation` 可解除本次准备锁，保留产物与回执。`reconcile` 用于核对残留的 `upgrades/active.json`：若持锁进程仍存活且未记录 `interrupted.json` 则拒绝（`HOST_UPGRADE_LOCK_BUSY`）；若尚无 `stop-intent` 且原指针/配置未变则按 `abandon-preparation` 解除准备锁；若在 `stop-intent` 之后尚未记录 `stopped.json` 即失败写入 `interrupted.json`（保留结构化 `stage`/`code`/`exitCode`/脱敏尾段 `stderrTail`），且严格核验原指针、原配置、原运行包、Task 路由为 `old` 且唯一运行实例、旧服务 HTTP 健康及三层运行态血缘均一致时，按原快照经 `enable-old` 安全复原 `Enabled=True`（或确认仍启用）后写入 `reconciled-aborted-stop.json` 并释放锁；若已完成切换并记录 `started.json`（如首次健康检查超时后新服务实际已就绪），则在严格核对现行指针、配置（允许 worker 正常启动恢复仅更新已核实的 `CODEX_EXECUTABLE`、`CODEX_DESKTOP_VERSION`、`CODEX_SHARED_SERVER_TOKEN_FILE` 三项及缩进格式，其余所有键严格一致）、Task 路由、新运行包清单、认证 HTTP 身份（`/v1/workspace` 并在预热超时或 503 时回退 `/v1/connection-routes`）与三层运行态验证（`verify-runtime`）全部通过后补齐收尾回执并释放锁，绝不重放 `stop`/`apply`/`start`；其余中间态仍保持拒绝（`HOST_UPGRADE_RECONCILE_REQUIRED`）并保留现场。进入切换后先用 `status <operation目录>` 核对实际状态，不自动重放。`rollback <operation目录>` 仅接受仍匹配本次旧／新摘要（含 `original-pointer.json` 与 `original-configuration.json` 备份摘要）和 Task 的未完成事务；若停服前中断且原服务唯一实例仍健康运行，直接经 `enable-old` 复原并保留运行中的旧 Host（避免递归触发停服），否则停止准确服务后恢复原文件及 Task。若用户或 worker 的正常启动恢复已改写配置，摘要冲突会保留现场，不能覆盖这些变化；需先核对具体差异。已成功结束的操作不会被旧 operation 自动重放或回滚。

升级和回退只会清理有归属回执的旧 Responses URL。若入口移除了该行，它会在停止 Host 前结束本次尝试；按[退役说明](runtime.md#windows-原生建议-responses-转发退役)正常重开 Codex 后，再从同一事务继续。曾准备的旧计划可查询或回退，带旧转发设置的计划不能继续应用。回退也剔除旧设置，保留原备份与回执。

升级准备只读核对原状态的 Host 身份。配置与回执保留 2 MiB 上限；包含聊天缓存的 `runtime.json` 单独允许至 64 MiB，使用保留的文件句柄及有界读取，读取期间变化则拒绝。不会缩减、迁移或改写运行状态来适配升级器。

辅助覆盖包括运行包闭包、大状态身份与预算隔离、并发配置摘要、独立 Scheduler XML／安全描述符保留和真实隐藏进程执行。完整 protected CLI 和实际服务升级须在目标机单独验收。

2026-11-25 打包兼容修复：受保护运行包现包含 Host 已使用的 `dev-preview` 工作区组件及其固定 `ws 8.18.3` 依赖，与现有跨平台接入包保持闭包一致。原 v1 清单、已安装运行包、身份和升级事务保持原语义；本次不改变监听验证或启用新的升级后备路径。源码闭包检查不等于 Windows 原生安装、升级或重启验收。

辅助验证：合成慢初始化场景在旧测试计时器下复现 `CODEX_READER_TIMEOUT`，修复后生命周期测试 14 项通过，运行包测试 4 项通过，完整 `pnpm check` 通过。这些结果不替代 Windows 原生安装、升级和重启验收。

共享桌面模式的管理入口与验收

使用已安装冻结程序的 `bin/node.exe scripts/windows-desktop-service.mjs preflight` 核对原桌面。保存的私有配置指定共享服务时，管理入口验证本机上游、代理和执行进程的用户、会话、启动身份及配置，并比对安装包、CLI、桌面程序、归档与令牌文件路径。失败时在写配置或停止任务前退出，不能切到旧管道继续。旧管道安装继续核验管道所有者。显式 `restart` 会重新验证，完成后另行核对新进程、端口、原 Host 身份和断点。预检通过本身不证明重启成功。
