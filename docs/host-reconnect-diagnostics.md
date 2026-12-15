# Host 诊断与只读恢复

## Windows 续传暂存目录自检与恢复

当探测和工作区读取正常、上传准备却返回 `UNSAFE_WINDOWS_PRIVATE_STATE` 时，先核对原传输操作 ID、实际监听进程、运行身份、状态根和运行包指纹。管理器安装版本不能证明独立 Host 已切换。0.1.11 源码仍使用普通递归建目录，管理员令牌可能把目录和文件的所有者设为 Administrators。修复版使用原生当前用户所有者和私有 DACL 创建各级上传目录、回执及分块文件，不接管旧对象。

在 Windows 上使用原 Host 身份，从含修复的统一接入包运行只读检查。目标为实际状态根下的 `upload-scopes/<64位小写十六进制摘要>/resumable-uploads`。

```powershell
node scripts/windows-private-state-preflight.mjs --upload-directory "<既有续传目录>" --bundle "<同一接入包的 bundle.json>"
```

脚本验证包指纹，逐层运行原生 check，输出 component（scopes、scope、staging 或全部通过的 all）和脱敏错误。它不修改权限、不枚举回执，也不证明业务上传已恢复。先处理运行包不匹配、路径重定向或自检期间元数据变化。不要使用 takeown、重置 ACL、删除目录或重新提交传输。

1. 记录旧版本、原操作回执和回退入口。核实原进程已停写且没有在途任务后，逐级检查实际路径、所有者和目录项。若有重解析点、未知内容、回执、分块、其他作用域或无法核实的占用，保留现场，停止重建并按原操作对账。
2. 仅在确认故障分支只有空目录、上级可信且可恢复时，由现场维护者在同一父目录下将最高异常层改为唯一隔离名，不覆盖、不改所有者。保留原路径与隔离名。若无法安全隔离，保持拒绝。通过正式升级入口切换已验证的修复版，保留原身份、密钥和状态。受保护安装见 [Windows 增量升级](windows-host-regular-upgrade.md)。
3. 先用独立合成文件验证首次创建，复跑自检并检查当前用户 SID、受保护 DACL、分块中断后按原 ID 续传、重启后的回执和接收端 SHA-256。原业务仅按原操作查询，未知结果不重放。若失败，停写后按原升级回执回退，确认没有新状态且原路径为空缺才可原位恢复隔离目录。保留未对账的两侧资料。

## 2026-12-10 目录刷新惰性历史水合与通知扫描修复

`DesktopWorkspaceView.refresh()` 在保留未列入最新目录但仍有原桌面 owner 的会话时，先前通过 `session.history(thread.id).runtime.canControl === true` 判断归属。在开启桌面按需历史加载后，该调用会触发未列举会话的惰性 `thread.messages` getter，在 10 秒周期的通知刷新里同步反复 `readFileSync` + `JSON.parse` 冷历史文件，引起主线程事件循环长时间阻塞（数十秒至百秒级）与 JS 堆锯齿暴涨，并连带触发 TLS 握手超时与 `503 CODEX_RUNTIME_DISCONNECTED`。

修复后新增只读 `RuntimeSession.hasDesktopOwner(threadId)`，目录刷新改用 O(1) owner 检查且跳过归档与已删除会话，同时消除 `create()` / `creationView()` / `runDesktopProjections()` / `searchHistoryPage()` 中多余的惰性历史水合，并将 `notificationObservations()`、`workspace()` 与 `open()` 中的线性全表查找优化为单次索引映射。

在包含 3,818 条会话元数据、1,529 条未归档会话（1,479 条未列入当页目录）、1,027 个历史文件（约 1.7 GB）与 1,537 条回执的隔离真实缓存副本上验证：修复后一次完整 `DesktopWorkspaceView.workspace()` 耗时 24.7 ms、`notificationObservations()` 耗时 9.1 ms，冷历史文件读取次数为 0，JS 堆维持在 43–53 MB；对照仅抽样旧逻辑 100 条未列举会话即发生 100 次同步磁盘读取、阻塞 1,172 ms 且堆升至 418 MB。线上正式 Host 仍需按标准流程构建并升级后单独核对持续运行表现。

## 2026-12-08 对话同步与内存修复

桌面 Host 在启动和目录刷新时只读取会话元数据。按需读取仍使用原 v1 历史文件，已成功落盘的正文按近用顺序最多保留 16 个会话、累计 64 MiB 文件大小。超出预算的正文可按需读取并在请求结束后回收。正在使用的正文保留原对象，未落盘的修改留在原持久化队列，失败继续按原规则重试。其他运行模式沿用原读取策略，命令、回执与设备授权格式沿用现有版本。

原问题已在正式 Host 的同一对话上以连续事件游标复现。没有实时 owner 的已结束对话，成功读取历史 10 秒后被事件标记为不可用，开始恰好与手机的下一次历史请求竞争。修复后，已独立确认最新轮次结束的历史保留原读取时间，继续按手机原节奏核对。真实历史读取失败、新的实时状态或桥接断开会撤销该确认。历史确认无法授予命令控制。

同一份真实历史缓存的隔离对照使用 1,244 个会话元数据、909 个历史文件，逻辑大小约 1.25 GB。原全量加载结束后 JS 堆约 1.85 GB，按需版本冷启动约 31 MB。依次读取全部会话并回收后约 31 MB，进程 RSS 仍会因原生分配器及文件读取缓冲高于 JS 堆。此结果证明历史总量对常驻 JS 堆的累积已解除，涉及正式 Host 的持续运行和手机交互另行验收。

每 10 秒的压力记录增加 JS 堆已用、堆上限、外部内存和 RSS。桌面 IPC 关闭区分对端 EOF、连接重置、其他 I/O、帧错误和消息处理错误，共享桌面路径另有关闭记录。旧记录只保存重连与恢复的场景仍无法追溯断开原因。诊断只发布固定分类和数值。

2026-11-23 读取器隔离修复：元数据读取器超时或管道关闭只触发该读取器的有界恢复，不再关闭健康的原桌面 IPC。恢复期间 `runtime.reader=false`、整体 `ready=false`，命令仍要求原有完整目标和 owner；原 live 快照、审批、Turn 与输入回执不因元数据故障清空。仅元数据恢复不重置事件 epoch，也不将全部缓存历史标记为待写；真实 IPC 断开仍沿原失联与完整恢复路径。源码修复、辅助故障注入、目标部署和手机交互分别验收，不能用编译或 HTTP 200 代替后两项。

2026-10-29 源码候选。Windows 迁移现场的那次 503 尚未取得准确 route／response body，不能认定为 IPC、存储或账号问题。Windows 正式进程未由本任务重启、升级或验收；部署后按包 SHA 重新核对。

## 请求与分层状态

所有 Host HTTP 错误响应增加 `code`、`requestId`、`diagnosticId`，响应头为 `X-Agent-Hub-Diagnostic-Id`。ID 由服务器生成，不能用客户端传入的请求头覆盖。正常响应同样有该响应头。原 JSON 错误正文继续保留具体原因；不要把任意 503 都转换成“Codex 断开”。

| 内部分类                                             | 含义与处理                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------- |
| `CODEX_RUNTIME_DISCONNECTED`                         | bridge 或只读 reader 未就绪；恢复只读连接                   |
| `HOST_STATE_SAVE_FAILED`                             | 操作状态保存失败；保留原操作 ID，查询原回执，不重发         |
| `DESKTOP_OWNER_UNAVAILABLE`／`DESKTOP_OWNER_CHANGED` | 该聊天的准确原 owner 不可用或已变化；重新核对 owner         |
| `SUGGESTION_OWNER_UNAVAILABLE`                       | 建议来源 owner 不可用                                       |
| `SUGGESTION_READ_BUSY`／`SUGGESTION_READ_DEADLINE`   | 建议读取互斥或截止；不等同运行时掉线                        |
| `DESKTOP_TRANSCRIPTION_UNAVAILABLE`                  | 原桌面转写能力不可用                                        |
| `HOST_CLOSED`                                        | 已关闭代次拒绝迟到回复                                      |
| `WINDOWS_PRIVATE_STATE_UNAVAILABLE`                  | 辅助通道启动／响应／退出不可用；查看阶段与 PID              |
| `UNSAFE_WINDOWS_PRIVATE_STATE`                       | 本次权限保护／校验被拒绝；不放宽 OWNER、DACL 或重解析点守卫 |

`GET /healthz` 的 200 只说明 HTTP 服务响应。`runtime.ready`、`runtime.bridge`、`runtime.reader` 和已有 `persistence` 分开报告；`commandCommitPending`、`historyPending`、`historyStalled` 不能被 HTTP 状态掩盖。聊天控制仍以准确目标的现有 `canControl`／原 owner 查询为准。`diagnostics` 返回启动 ID、程序指纹、待写队列、抑制计数与日志故障标记。未更改设备凭据、Codex 账号策略或模型输入规则。

## 日志位置、隐私和限额

位置为当前 `HOST_AGENT_STATE_DIR/diagnostics/errors.jsonl`，轮转为 `.1`、`.2`。每文件最多 2 MiB，共最多 6 MiB；写入前删除超过七天未写的这三个固定文件，不扫描或删除其他诊断目录。目录 0700、文件 0600；Windows 每批仍执行真实原生 OWNER／DACL 保护与校验，不缓存权限成功。文件或目录符号链接／重解析点失败关闭写入。

记录字段采用固定 Schema：发生时的 Unix／单调时间、写入时间、Host／boot ID、Adapter 指纹、scope／stage、服务器 request ID、已解析且符合格式的 operation ID、允许清单中的 pathname、HTTP 方法／status／分类、耗时、ready／bridge／reader、提交保存门禁、历史待写与阻塞数量。只记录符合 UUID／摘要格式的 thread／message／resource ID；未知路径写 `/other`。

Windows 辅助通道记录启动等待、准备、spawn gate、原生派发／响应、deadline 剩余、同步／异步等待耗时、队列等待、request 序号、worker／native PID、退出码、取消发起方、迟到响应和清理确认。PID 与时间、boot／worker ID 联合关联；PID 本身不授予恢复或终止权。原生执行耗时含其管道写入到确认的往返，不能冒充 C# 内部各系统调用耗时。

每十秒记录有界事件循环 mean／max 延迟、日志队列／抑制数。主线程仅保存 64 条最近事件和最多 64 条待写事件，同时至多一个批次在途、每批最多 64 条、每秒最多接收 200 条；过量抑制计数可见。ring 仅内存，不开放包含内部上下文的新 HTTP 接口。原生 worker 诊断使用独立线程消息通道，不混入执行协议；日志写入器及其辅助子通道被排除，避免递归日志。

独立 worker 执行文件、轮转与 Windows 辅助等待，不让错误响应重新同步执行 DACL 保护。写入失败丢弃该批并报告日志故障，30 秒冷却后由下一事件尝试同一写入器；worker 自身异常退出不由日志路径无限重建。写入器创建失败不阻止 Host 启动。日志为有界尽力记录；队列满、权限失败或关闭期限内未落盘时可能缺项，须同时核对丢弃计数，不能以“没有日志”证明没有失败。

不记录 Authorization、完整 query、用户正文、附件内容、原始 stderr、错误 message／stack、机器文件路径或密钥。旧版包含路径或 stack 的日志不会重写；按本机私有资料规则单独保管。

## 重连与停止

原桌面晚启动、共享 owner 已退出或登录时桌面先于共享环境启动时，Host 仍可监听并返回鉴权后的 `/healthz`，报告 `status=degraded` 与 `runtime.ready=false`。首次握手失败和后续断线共用进程内退避。共享回退失效后，下一轮重新检查原本地传输；两条路径仍分别校验原桌面身份。成功握手前不发布控制能力。配置、私有状态和端口初始化错误仍沿用原启动失败处理。

RuntimeSession 只有一个重连定时器与一次在途恢复，失败按 1、2、4、8、15 秒基数退避，并添加 ±20% 抖动；成功重置。只读 reader 和 DesktopRuntime 合并并发 connect。reader 先确认前一子进程 exit 及 stdio close，Windows bridge 先确认前一辅助进程 close，未确认则拒绝替换。Windows 私有辅助通道仍以实际 `gone` 与退出屏障允许新代次，权限拒绝保留同一通道，不自动重放失败调用。

首次握手失败和同一次断线期间的后续失败不生成新的全量断线事件。已连接的桌面断线时仍撤销控制、唤醒客户端并保存状态；仅有进行中消息实际变为未知的缓存加入写队列。恢复后的事件重置不改写历史文件。

macOS 共享服务通过 TCP 监听进程校验原 owner。监听查询避开挂载文件系统的阻塞探测。已验证连接遇到 `DESKTOP_SHARED_LISTENER_TIMEOUT` 时，聊天读取可使用上次投影并等待模型设置刷新恢复，发送和管理操作仍须通过当次 owner 校验。共享 WebSocket 收到不受支持的帧时关闭该连接，由现有重连流程恢复。 已知聊天的只读历史在发现 owner 或刷新观察时遇到同一短暂超时，继续返回独立历史读取器的结果。运行时不可用、目标未知、历史读取失败和需原 owner 的操作仍使用各自的错误与权限门禁。

IPC close 立即撤销 ready、取消正在准备的桥接；初始化和 reader 返回时核对代次及实际对象。reader EOF、流错误或退出撤销就绪并走既有恢复。DesktopRuntime 显式 close 后不可再次连接，RuntimeSession close 清除定时器，迟到成功不能重新发布 ready 或模型输入。Windows bridge 在构造 Duplex 后立即消费取消／关闭产生的流错误，并只结束自己的辅助进程。

命令与只读恢复分开：断线将已提交但未确认操作保留为 uncertain，恢复后查询原 ID；没有自动重新发送输入、审批、创建或原生保护请求。保留既有原 owner 验证和原 Host supervisor／登录自启 stop 策略；没有重启原 Codex、轮换密钥或不断重启 Host 的新策略。同步命令提交仍保持原持久化门禁，慢保护仍可能阻塞该原同步边界；本次没有用日志或延长 timeout 掩盖这一限制。

## 验证与部署

辅助检查运行 `pnpm check`，新增 `scripts/runtime-reconnect-diagnostics.test.mjs` 已接入根检查与 Windows 检查。Windows 原生用原机的 `pnpm check:windows-native`；不能用 Mac 的合成辅助通道通过代替 C#／NTFS 或 Task Scheduler 通过。

按 `bundle.json` 和 `verify-host-runtime.mjs` 比对实际 ESM 闭包后，再按原服务入口升级本产品 Host。保留原身份、令牌、目录、端口、TLS、设备授权与已有未知回执。部署只做差异合并。发生 503 时先保存诊断 ID／HTTP 状态／具体分类及非敏感健康快照；凭原 ID 查询操作，不重复提交来“验证重连”。当前已恢复的 Windows 无需为取证重启原桌面。

平台与本次结果见[专项验收](research/host-reconnect-diagnostics-20261029.md)。
