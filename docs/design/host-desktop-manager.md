# Agent Hub Host 桌面管理器技术方案

设计基线为 2026-12-07 用户确认的 macOS 风格交互稿。源码依据为 Gitea `BCAI/agent-hub-app` 的 `main@bdc0752b5438386e97c3ed95d525ee3798784167`，已用远端主线引用核对。文中的桌面管理器、安装器及其新增本机契约均属于设计，实机验收按本方案执行。

## 1. 产品范围与决策

桌面管理器是当前系统用户的 Host 控制台。它接管已有 Agent Hub Host 安装，或者引导首次安装，并提供本机监听启停、登录自启、局域网发现、连接和授权管理。首页只展示本机 Host 状态与局域网电脑列表。每台电脑的地址、证书指纹、配对、能力和诊断放在详情中。应用运行在任务所在电脑，用户可以在管理器中查看实际接入能力。

| 选择       | 决定与依据                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 桌面框架   | Electron + TypeScript，界面用 React、CSS 和本地静态资源。Electron 的托盘、窗体和 Node 主进程让两端共用界面与应用逻辑。Tauri 也可分发 Node sidecar，但这里仍须维护独立 Host、跨架构 Node 与权限引导，因此首版采用 Electron。 |
| 运行时     | Host Agent、Codex Adapter 和现有协议继续沿用仓库的 Node.js 24、ESM 和 pnpm 配置。Host 运行在独立 Node 进程，Electron 附带的 Node 只服务于桌面主进程，升级两者可分别验证。                                                   |
| 打包       | Electron Forge 生成 macOS 签名公证 DMG 和 Windows 用户级签名 Setup.exe（Squirrel）。Host 使用同源冻结接入包、平台 Node 和固定用途原生 helper，安装到独立稳定位置。                                                          |
| 后台       | macOS 复用当前用户 LaunchAgent；Windows 复用当前交互用户计划任务与现有 supervisor。GUI 退出后服务按系统托管状态运行。                                                                                                       |
| 网络与数据 | 复用 LAN HTTPS、Bonjour、现有 Tailscale Serve 和设备认证。桌面管理器的配置是小型版本化本机状态，按原子提交保存。凭据用操作系统提供的保护。                                                                                  |

Electron、React、Forge 和构建工具的精确版本由第一个可重现构建按受支持版本锁入 pnpm Catalog 与锁文件。发布按实际验证的 OS 和架构列资产。首批交付目标是 Apple Silicon macOS 和原生 x64 Windows，Intel macOS 和 Windows ARM64 在对应 Node、上游客户端、helper、签名及真机组合通过后独立列入下载页。

相关正式资料见 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security)、[托盘](https://www.electronjs.org/docs/latest/api/tray)、[Tauri Node sidecar](https://v2.tauri.app/learn/sidecar-nodejs/)、[Forge DMG](https://www.electronforge.io/config/makers/dmg) 和 [Forge Squirrel](https://www.electronforge.io/config/makers/squirrel.windows)。

## 2. 界面和用户操作

| 页面       | 展示与操作                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| 总览       | 本机监听状态和启停。局域网列表逐台展示连接状态、授权状态和当前可执行的操作。扫描过程可停止，保留已发现结果。 |
| 本机服务   | 监听、登录自启、局域网与远程路线、设备配对入口、Codex／EasyWork／Antigravity 就绪度、脱敏诊断。              |
| 局域网发现 | Bonjour 发现与验证后的候选、已知地址复测、手动录入 HTTPS 地址。选择具体电脑后再核验和连接。                  |
| 授权管理   | 本机授予设备的授权可按目标撤销。本机保存的远端连接支持断开、重连、移除和发起显式重新配对。                   |
| 下载与更新 | 对应 OS／架构的安装包、版本说明和校验，现有 Host 接入包发布入口，经过验证的 Host 更新状态。                  |

总览顶部的本机卡片直接显示各客户端的就绪状态。管理本机服务无需配对。总览和发现页的电脑列表及侧栏计数只包含其他电脑。手动输入本机地址后回到总览。Codex 和 Antigravity 共用本机 Host 身份，EasyWork 通过回环探测匹配完整目标和指纹。需要通过 CLI 或直连访问本机时，可在「授权管理 → 本机连接（可选）」查看连接详情、建立独立授权或管理原有记录。本机标记只用于展示，不授予访问权限。

其他电脑仅在已核验的直连地址能唯一匹配时合并显示。同一 Host 的 Codex 和 Antigravity 首次配对共用一个入口，授权后按实际授权范围分别显示状态与操作。EasyWork 独立配对。名称相同、仅有中继或多个目标共用地址时保留分行。各目标保留各自的地址、证书、凭据和授权范围。

配对 Codex 和 Antigravity 时，从目标电脑「总览 → 分享授权」获取所需范围的授权码。生成授权码默认选择**双向授权**（也可切换为**单向授权**）：使用双向授权码在电脑端配对并确认后，会在已建好的正向连接上经 `private-connections:reciprocal:v1` 能力协商与 TLS 私钥持有证明完成反向发证，反向权限范围与有效期与正向保持一致；手机端、未运行本机 Host、旧版桌面端或取消勾选双向时自动处理为仅单向连接。EasyWork 的局域网自动直连不要求 Host Key，核对目标电脑和指纹后建立独立绑定。要求六位码的 EasyWork 在目标的「设置 → 远程控制 → 局域网与 VPN 直连」生成配对码。旧清单中的 EasyWork 记录只提供连接线索，需通过原生配对建立管理器的授权。

授权管理使用完整的 `grantId` 关联本机授权码和入站设备。两处显示相同的公开编号，短编号冲突时自动延长。没有对应记录时保留历史备注和来源标识。Host 仍只持有校验摘要与原协议前缀。管理器仅在签发时收到一次明文，以当前机器目标、授权 ID 和创建时间绑定密文。Windows 使用当前用户 DPAPI，macOS 复用管理器的私有 AES-GCM 存储。复制时由主进程重新查询本机 Host，检查撤销、访问和领取期限后直接写入剪贴板。旧版未保存的授权码无法还原，原设备绑定继续生效。

使用确认过的紧凑视觉规格。桌面正文 13 px、表格 12 px、辅助信息 11–12 px、标题 22 px。既有的「总览／本机服务／局域网发现／授权管理」导航持续可用。macOS 用系统窗口语义和菜单栏。Windows 参考 EasyWork，将「文件／编辑／视图／帮助」收进窗口顶栏，右侧保留系统最小化、最大化和关闭按钮，菜单与系统窗口按钮之间可拖动窗口。「帮助」菜单和通知区提供「检查更新」。键盘、辅助技术与系统缩放按各端实测。收起窗口属于界面操作，启停属于服务操作。

macOS 左侧侧栏与右侧顶部固定页头栏形成 L 形外框（顶部固定页头栏高度 50 px，含 16 px 页面标题与右侧操作按钮，如总览的「扫描局域网／停止扫描」和「刷新状态」；侧栏与顶栏交界处以居中短虚线柔和分隔而不截断整体外框）；下方主内容区以左上角 12 px 倒圆角与细描边嵌合于一体化外框内，页面说明文字置于内容滚动区顶部以保留更大可视区，列表滚动或出现更新提示时页头栏始终固定在顶部。整个固定页头栏（除右侧操作按钮区外）以及左侧侧栏顶部品牌区均支持拖动窗口，按钮保留点击操作。Windows 沿用独立窗口标题栏（36 px，承载「文件／编辑／视图／帮助」菜单、拖动区与系统最小化／最大化／关闭按钮），主内容区直接紧贴窗口标题栏下方呈现（保留左上角 12 px 倒圆角与细描边），不再额外显示独立页头标题行与左侧竖向虚线；各内容页（总览、本机服务、局域网发现、授权管理、设置）在有页级操作按钮时将其内嵌至内容滚动区首行说明文字右侧，「定时任务」等全幅页面直接顶格展示工具栏，以最大化可用垂直空间。

侧栏按总览、本机服务、局域网发现（跨网模式为设备发现）、授权管理、定时任务、设置排序。进入设置后，左侧可搜索常规、版本与更新、默认模型、生效规则，右侧按分组展示说明与控件，切换分类保留模型草稿。提示遵守[桌面管理器界面规范](../development.md#桌面管理器界面规范)。

总览及设置分别显示 Host 已安装程序包版本与 CLI 已安装版本。Host 从本地服务注册的入口读取对应 Host 包元数据。CLI 仅在启动脚本和文件摘要均匹配时使用随包版本，其他可识别的受管程序读取自身版本标记，不执行本地脚本。缺失元数据时显示“版本待核对”。桌面管理器版本独立显示。

## 3. 进程和权限边界

```mermaid
flowchart LR
    UI["Electron Renderer<br/>本地资源与展示快照"] -->|"固定 typed IPC"| Main["Electron Main<br/>平台服务管理、发现、连接客户端和本机凭据"]
    Main -->|"当前用户具名服务操作"| OS["LaunchAgent / Task Scheduler"]
    OS -->|"独立 Node 运行闭包"| Host["既有 Host Agent"]
    Main -->|"本机身份校验后的管理 IPC"| Admin["Host 本机管理入口"]
    Admin -->|"同进程权威状态"| Host
    Main -->|"经核验的私有 HTTPS"| Peer["已选择的远端 Host"]
    Mobile["已授权手机"] -->|"现有 LAN HTTPS / Tailscale Serve"| Host
    Host -->|"现有 Adapter"| Runtime["原桌面运行时 / Antigravity Sidecar"]
    Main -->|"发现和原生配对入口"| EW["EasyWork 内置 Host"]
```

工作区入口定为 `apps/host-desktop`。平台启动、升级和状态读取由现有服务脚本提炼成稳定、有版本的结构化接口，Skill 和 GUI 共用实现。上游协议差异保留在原 Adapter。配对消息类型与加密上下文沿用 `packages/protocol` 的生产契约。桌面增加的控制消息是本机管理契约，与手机业务协议分开。

- Renderer 只加载本地资源，启用 `sandbox`、`contextIsolation`、关闭 `nodeIntegration`。通过 preload 暴露具名方法，验证 frame、窗口、参数和输出 DTO。窗口拒绝任意导航、开窗与 WebView。访问受信发布页时由 Main 核对 HTTPS 目的后交给系统浏览器。
- Main 负责当前用户的 `inspectInstallation`、`planInstall`、`applyInstall`、`setListening`、`setLoginAutostart`、`getOperation`、`discoverHosts`、`pairHost`、`closePeerConnection`、`forgetPeer` 与本机凭据。平台执行路径使用固定的签名程序与参数结构。渲染层收到的都是脱敏显示值。
- 运行中的 Host 新增本机专用管理入口，复用 `PrivateConnections` 负责 `listBindings`、`getBinding`、`revokeBinding` 和 `getRevokeReceipt`。macOS 采用位于私有目录的 Unix socket，核验目录、socket 类型、归属及对端 UID。Windows 采用签名 helper 创建显式 DACL 的本机命名管道，通过 logon SID 约束当前交互会话、拒绝远程客户端，两端校验目标进程和运行代次。Windows 的默认管道 DACL 不适用于这个入口。
- 本机管理消息采用版本、具名操作、完整目标、严格字段、长度／期限和有界回执。列表仅返回必要设备标识摘要、授权状态和有限显示元数据。会话、模型、原桌面 RPC、执行命令和公共代理仍由现有生产入口管理。F74 模型代理由既有独立开关和授权管理。

本机 IPC 的许可按当前用户及交互式会话设计，和系统管理员或同一系统用户已运行恶意进程的威胁层级分别处理。Electron 安全设置、端点身份与操作授权需共同成立。参见 [Electron context isolation](https://www.electronjs.org/docs/latest/tutorial/context-isolation) 和 [Microsoft 命名管道 ACL](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)。

## 4. 已有能力与实现工作

| 范围             | 已核对的生产入口                                                                                                                                                              | 管理器实现                                                                                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex 安装与运行 | `scripts/desktop-service.mjs` 和 `scripts/windows-desktop-service.mjs` 已有 `status/start/stop/restart`，Mac 另有 `upgrade`；Windows 受保护安装已有独立准备、切换和回退流程。 | 导入已有安装，规范化状态与回执，提供引导式安装、启停、升级和故障定位。                                                                                             |
| 原桌面控制       | `runtime-server.ts` → `codex-adapter` → 原桌面 owner。macOS 现有共享结构，Windows 既有命名管道及已合入的共享服务候选按各自实际配置和证据启用。                                | 读取已安装、运行、已授权可读、原 owner 就绪等状态。保留已有接入模式和功能完整性。                                                                                  |
| Codex LAN        | `direct-bonjour-worker.ts` 发布 `_codex-host._tcp`，`direct-discovery.ts` 处理公开 `/host` 和认证 `/connection/claim`，`/v1/connection-routes` 从已认证入口提供有效远程路线。 | macOS 用 `NWBrowser` 原生 helper，Windows 使用现有 `bonjour-service` 的 browse 能力。两端共用有界发现调度、接口过滤及候选验证。尾网和 LAN 路径按同一机器身份归组。 |
| 设备管理         | 既有 `/v1/private-connections/status` 查询特定绑定或原撤销回执，`/v1/private-connections/revoke` 核对原 Host Key、准确目标和设备公钥摘要，`PrivateConnections` 是权威写入者。 | 在本机 IPC 增加脱敏列表，并复用原查询、撤销、校验和回执；现有 HTTP 路由按原兼容范围保留。                                                                          |
| EasyWork         | 内置 Host，有独立的设备配对、电脑确认、grant、DPoP 和撤销契约。                                                                                                               | 发现和展示按已知上游描述，打开 EasyWork 原配对、授权设置。由实际能力决定入口。首版远端完整配对与授权管理以 Codex Host 为准，EasyWork 远端原生管理作为独立适配项。  |
| Antigravity      | `apps/host-agent/src/antigravity` 复用原桌面的 Sidecar、Hooks 与指定会话。手机沿原父 Host 鉴权，目标按绑定导出。                                                              | 指导用户在对应工作区核对并绑定一个已有会话，显示 Sidecar 与绑定就绪状态。换绑前核对原回执。保持单会话文字、回复与完成事件的现有能力。                              |

行为来源参见 [运行指南](../runtime.md)、[Windows 受保护安装升级](../windows-host-regular-upgrade.md)、[Windows 共享服务验证](https://git.51easyai.com/BCAI/agent-hub-app/src/commit/bdc0752b5438386e97c3ed95d525ee3798784167/docs/research/windows-desktop-ws-url-feasibility-20261206.md)、[Host Key 授权](../codex-host-key-authorization.md)、[EasyWork 设备授权](../integrations/easywork-ewdap-1/README.md) 与 [Antigravity v1](https://git.51easyai.com/BCAI/agent-hub-app/src/commit/bdc0752b5438386e97c3ed95d525ee3798784167/docs/integrations/antigravity-desktop-v1.md)。本表用于架构映射。移动端实施与验收状态以[项目唯一功能清单](../plans/android-ios-alignment-20261107/progress.md)为准。

## 5. LAN 发现、配对和授权

### 5.1 发现与状态

1. 浏览用户当前 LAN 的已支持服务类型，结合已保存地址及用户明确录入的 HTTPS 地址。扫描限于显式触发或发现页面活跃时运行，取消、换网和应用退出都会撤下本轮探测。超出实际接口可用范围的目标使用已知受信地址或已配置的 VPN。过期代次的结果直接丢弃。
2. mDNS 的机器名、TXT 和地址是候选提示。探测只读取限定大小的公开描述，绑定实际接口和解析地址，禁止重定向与绕经代理。只接纳受支持的私有地址，回环、链路本地范围异常、系统／管理网服务及多网卡歧义按真实路由拒绝或提示。未经核验的发现不会覆盖已保存路由、证书或目标。
3. 界面分别计算 **发现**、**可达**、**连接**与**授权**。mDNS 命中只能显示「已发现」，「已连接」要求使用准确凭据获得同一完整目标的认证响应。普通超时、断网、休眠、发现权限被拒、TLS 或目标不符各自显示原因。仅权威绑定状态明确为撤销才显示「授权已撤销」；`401` 表示现有凭据被拒，`403` 依具体错误分类。已保存状态可显示最后核验时间。
4. 新发现的 Host 和已保存 Host 同名时按可信身份处理。已验证目标为 `Agent + Host + workspace + runtime`，连接资格另核实际对端证书和设备凭据。Codex 账号和电脑名仅用于展示；地址变动不新建身份。

macOS 的 GUI 发现与后台 Host 广播分别核对系统认定的责任签名身份。GUI 由其固定 Bundle ID 负责。新装 Host 采用独立、稳定安装和注册的签名服务支持 App 作为责任身份，手工 LaunchAgent 通过 `AssociatedBundleIdentifiers` 关联；已有安装先识别并保留真实责任身份。两种责任 App 配置 `NSLocalNetworkUsageDescription` 与适用的 `NSBonjourServices`。用 `NWBrowser` 区分发现无结果与当前受本地网络权限限制。`PolicyDenied` 表示当前操作受限，系统提示尚待答复时也可能出现，界面允许用户处理权限后重新核验。后台广播进程收到暂时拒绝时保持 Host 服务并有界恢复，避免过早退出导致系统无提示。按 Finder、登录代理及卸载 GUI 后的后台状态分别验收，Terminal／SSH 的网络许可不能代签。Windows 通过系统正式入口处理当前 Profile 或防火墙策略，自有规则限定所需程序、协议、端口和私有范围；手动地址仍接受系统网络限制。参见 [Apple TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy) 与 [Windows 防火墙](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall)。

### 5.2 首次授权、重连和撤销

已授权电脑的 Codex 工作区返回 HTTP 503 时，管理器显示“工作区不可用”，保留重连入口。同机已授权的 Antigravity 通过原固定证书和设备凭据独立核验。仅本次目标匹配的实时结果可显示“已连接”，核验失败时显示“未核验”。主动断开、证书变化、授权失效及网络不可达仍按原有规则处理。

- 用户点选后核对准确 Host、地址及真实 TLS 证书。LAN 私有证书的可信指纹来自用户在目标机查看的完整 SHA-256、已有可信记录或受保护的原绑定二维码。未验证的 `/host` 返回值只用于候选展示。正式请求在该次实际连接校验通过后才写入任何凭据；发送前还应在可信 TLS 路线上无凭据重读公开描述并核对完整目标。固定证书按该连接生效，地址选择与 DNS 解析绑定同一次探测。Tailscale Serve 使用系统证书信任和已核验的机器身份，主要用于已授权连接恢复；首次 claim 走实际提供 `/connection/claim` 的私有 HTTPS 监听，不能假定所有 Serve 路由都支持。证书改变进入显式重新验证并停用受影响路线。
- 首版选择可信 Host 所有者之间的 v1 配对。Host Key 是可重复使用的高权限凭据，可签发设备、直接调用现有 Host API 及设备管理接口。表单明确标为「目标 Host 管理密钥」，由目标所有者或其已有管理员授权的操作者在核验目标后输入。Manager 为该对端持久保存 X25519 公私钥和待确认记录，Main 只在显式配对／原请求恢复期间短暂持有 Key，随后清空输入和内存引用。复用 `/connection/claim` 的严格 v1、X25519、HKDF 与 AES-GCM，核对公钥、目标及解密结果，持久化独立设备凭据后用它读取实际工作区。设备凭据的实际权限由现有 Host 契约决定。
- 网络响应丢失时保留原待确认记录和同一设备公钥，用户可在目标管理器按设备摘要核对绑定。证实仍是原目标、该绑定有效后，在用户明确继续且持有 Host Key 时，用原公钥恢复同一绑定的凭据，沿用现有幂等语义。核对为未受理时可用同一公钥重试。证书、目标、绑定或执行结果仍未知时保留待确认状态，等待可核验信息。
- 已有授权遇到路线变化可重新探测与重连，凭据与证书／目标校验始终生效。单纯断开保留连接配置与凭据；移除本机连接撤掉本机保存的配置与凭据，远端 owner 在其 Host 授权面板管理服务侧记录。`automatic` 旧端允许按已核实的旧契约走显式兼容入口，使用原目标与证书，不将 Key 发送到不接受 Key 的入口，`host-key` 失败禁止降级至 `automatic`。
- 管理本机入站授权时由 Host 以设备公钥摘要和完整机器目标选中绑定。撤销以稳定 `clientOperationId` 和不可变意图提交，持久化回执后重新读同一设备状态；超时只查询原操作。撤销后的新请求必须拒绝，并补齐现有长连接、事件等待和预览等通道按凭据撤退的验收。仅影响被撤销设备；已有原桌面任务仍按原执行者和回执规则完成。处于停止状态时可看最近核验快照，实时授权增删依赖同一 Host 权威进程。
- 撤销墓碑和旧公钥继续受现有 Host 策略保护。「重新授权」引导用户到目标机核对撤销并联系其所有者，取得明确的新设备配对授权后才按新公钥创建另一绑定。这个确认是 GUI 工作流，v1 服务端按 Host Key 和公钥授权，无法据此强制每次得到目标机二次同意。已知道 Host Key 的人仍有原管理权限，并可使用另一公钥申请新绑定。单设备撤销针对该绑定；管理密钥疑似泄露按独立凭据事件处置，并复核旧 Key 的直接 Bearer 访问和其他绑定影响。首版以受信管理员为使用边界，面向非管理员分享时需要另行增加由目标所有者批准、绑定目标与设备公钥、单次可消费、有期限和可查回执的授权能力。
- 老 Host 未提供新增本机管理 IPC 时，保留已核对的接管、启停和已有运行能力，授权列表显示「此 Host 版本不提供本机授权列表」。列表缺失、停服或错误返回保留上次经核对快照及时间。实时撤销在原权威进程可用后执行。历史绑定的显示名缺失时仅展示公钥摘要；没有 v1 存储中的字段就用本机显示别名，保留原严格存储格式。设备下线和停止接收实时 HTTP／WSS 访问属于 Host 授权；APNs／FCM 订阅的撤销另按其原管理流程，除非实现并验证其和绑定的精确归属。

### 5.3 存储和诊断

桌面端保存有版本的连接目录、可信证书、当前用户设置及对账状态。Electron 版本选择以支持异步 `safeStorage` 为准；Main 用该接口保护设备凭据和私钥，同一目标的元数据和保护后的凭据原子提交。macOS 保持可升级的签名和 Keychain 身份，Windows 使用当前用户 DPAPI 与私有 DACL。临时锁定时保留密文，解锁后恢复。需要重加密时使用同一目标的现存权威记录和原子换写。权限不具备时停止敏感写入。Windows DPAPI 与本机管理通道以 OS 用户边界为保护对象，已取得同用户代码执行的进程具有同一用户信任。原 Host 的证书私钥、Key、设备绑定及回执由原属服务独占写入。参见 [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)。

Main 对每条连接或操作保留目标、稳定 ID、阶段、请求 ID 与有限诊断。日志先过滤再写入或导出，排除 Host Key、设备 token、私钥、配对二维码内容、请求原文、项目路径及聊天内容。版本化数据未知或损坏时保留现场并提供具体恢复动作。首版采用有界、可恢复的本机文件，按同一目录的实际锁和提交边界串行写入。

## 6. 安装、启停、更新和回退

### 6.1 安装与接管

- 管理器升级完成与本机 Host 就绪分开显示。首装先自动执行，失败后在总览和本机服务保留「重试安装 Host」。重试前重新识别受保护实例，复用已经写入的身份与配置。安装回执和本机管理接口确认运行身份后才提示成功。仍未完成时显示错误码和可复制的修复提示词，引导用户粘贴至本机 Agent 客户端。复制失败可直接选中文字。
- Windows 对校验后的随包脚本使用系统 PowerShell 的进程级 `RemoteSigned`，覆盖目录初始化、计划任务、服务启动、升级和回退。给已核验的旧版受保护程序传入等效子进程环境，兼容仍按旧参数调用脚本的程序。不写用户和系统策略，服从组策略。策略拦截提示 `WINDOWS_SCRIPT_EXECUTION_BLOCKED`，诊断只提取已知步骤、错误码和可用的退出码，提示词不携带原始输出、路径或凭据。

- 预检系统架构和支持版本、安装归属、任务定义、程序闭包、端口、已有 HTTPS 路由和当前原桌面运行状态。分别比对实际服务 PID、启动时间、命令、用户／会话、监听进程与原 Host ID，匹配安装时读取并复用，保留旧状态路径、证书、设备绑定、共享通道、Task Hub 角色和原服务入口。识别冲突时只读诊断准确对象。
- 首次安装从已包含的验真产物引导当前用户创建服务和私有目录。默认按既有完整接入流程提供当前平台的适用能力，使用附带的独立 Node 与现有固定平台工具，普通用户无需准备开发工具链。登录或原桌面正常重开由用户按原入口完成。已启用的功能依实际状态显示，Windows 候选能力依逐机验证和真运行时就绪分别记录。
- 新装 Windows 的证书生成使用从锁定的 [OpenSSL 官方受支持源码](https://openssl-library.org/source/) 构建并签名的随包工具。固定 `HOST_AGENT_OPENSSL` 路径，随产物记录源、许可证、版本、DLL 及系统依赖，保持现有私有暂存和首次生成规则，私钥与证书分别原子改名。遇到只存在一件的不完整身份时停止配置，按原事务的暂存和回执恢复对应原件。旧安装沿用证书与实际有效配置。macOS 构建核对既有工具的原生可用性，分发清单覆盖默认完整能力所需的外部运行依赖；需要开发工具或另装解释器的默认链路须改为签名随包依赖再进入发行。干净 Mac／Windows 环境作为首装验收。
- GUI 和 Skill 使用同一服务管理实现与写操作互斥。启动／停止／升级先落稳定操作意图，检查原状态，再执行固定步骤并探测确认。未知结果查原 ID、系统任务与实际进程端口。已部署旧工具可能不遵守新锁，因此切换前后重新核对配置摘要、任务定义、指针和运行代次。发现竞争写入时保留原状态并报告冲突。保留既有原桌面单实例与 Sidecar，避免因为控制台重开、更新或重复点击而另启 Host。

### 6.2 监听状态与登录自启

`未安装 → 配置中 → 已停止 → 启动中 → 监听中 → 停止中 → 已停止`。配置或运行错误有独立的 `需处理` 与 `结果待核对`。`监听中`以准确服务与实际可用的配置路线确认，局部失败显示具体受影响路径和能力。原桌面可控单独依据真实 owner。

持久化两项独立意图 `desiredListening` 和 `loginAutostartPreference`，分别对照系统注册、当前会话和实际监听核对。旧脚本的 start／stop 会联动登录配置，GUI 使用新控制模块分别设置两项，旧 CLI 新装时维持既有默认，接管后按明确保存的用户偏好运行。

| 监听意图 | 登录自启偏好 | 本次会话                       | 下次登录                     |
| -------- | ------------ | ------------------------------ | ---------------------------- |
| 开启     | 开启         | 系统托管，允许正常故障恢复     | 自动启用                     |
| 开启     | 关闭         | 仅在用户主动开启的当前会话运行 | 等待手动开启                 |
| 停止     | 开启         | 停止，自启暂挂，偏好保留       | 继续停止，手动开启后恢复偏好 |
| 停止     | 关闭         | 停止                           | 继续停止                     |

- macOS 自动模式使用保留的登录 LaunchAgent 注册；仅会话模式从私有服务定义手动载入同一 label 至当前 gui domain，登录目录无该任务的自启注册，当前会话由 KeepAlive 托管。停用仅处理本产品已核实的 job。接管手改或未知配置时先对账实际权限、入口与状态。
- Windows 自动模式使用已有交互式计划任务的登录及周期恢复触发器；仅会话模式由用户调用同一受保护任务，移除登录和每分钟补启触发器，并关闭可跨登录补跑的 `StartWhenAvailable` 与计划任务失败重启，保留该会话内 supervisor 对 child 的恢复。外层 supervisor 退出时界面提供按原意图的手动启动。模式切换逐项核对触发器及 principal；任务定义需要等待新会话生效时按实际状态标记，避免重起尚未退出的原实例。
- 停止先持久化抑制意图并阻止自动补启，再对准确 Host 进入有界排空、停止和退出核验。已接受写操作沿原回执处理，响应未知时保留原操作。停止后活动 HTTP／WSS 连接断开、自有 Bonjour 广告撤下，持久配置及授权保留。Tailscale Serve 可保留原路由配置，但该路由须验证无法再转发到停止的 Host。启用的进程内 F74 及 Antigravity 父 Host 的手机入口随其下线；独立原桌面、共享桥接、Antigravity 原 Sidecar、EasyWork 内置 Host 和 Task Hub 按各自生命周期运行。窗口或 GUI 退出和更新影响界面与发现 Worker；停止 Host 是独立操作。

本机网络和控制操作有独立截止。局域网扫描默认约 6 秒并支持取消；首次配对、启动、停止和升级分别采用相应平台预算。界面等待结束后的进行中操作继续按原 ID 和阶段核对。升级或停用只做已核实的路由和进程控制，远端任务不因失去 HTTP 连接而被宣称取消。

### 6.3 分发与回退

Windows 同步使用候选清单核验过的原生助手。连续文件操作在回执写完后交接，不重放超时或结果未知的写入。升级随包启动器时，原任务对应的旧程序可能由管理员安装并继承受限访问权限。只针对当前安装清单中的原启动器核验路径、所有者、受信主体、签名发布者及文件摘要，禁止修改原 ACL。新启动器仍须通过私有文件校验。计划任务保留原用户 SID、交互登录和受限运行级别，启动器、Node 与工作进程按同一份计划切换，回退保留原动作。同步完成后按实际健康响应刷新双向能力。失败时可从授权管理重试，管理员进程提示改用原普通用户。

- Gitea 主线是源码基准。冻结输入同时包括主仓提交和 pnpm 锁、独立 Task Hub 的 source／lock／payload SHA-256、包的生产依赖及平台矩阵。按现有 `TASK_HUB_BUNDLE`、`bundle.json` 和冻结构建流程生成统一接入包，记录整包摘要；既有 Windows 受保护环境另核同源 runtime manifest 与闭包摘要。macOS 和 Windows 管理器嵌入或引用同一批准接入包，分别携带受验的平台签名依赖。已有 Task Hub 角色保持，当前适用的新装按原 executor 指南，primary 仅由明确指定的主机配置。桌面管理器为既有受保护安装调用原 prepare／apply／rollback 入口。
- macOS 交付签名并公证的 App/DMG，验证嵌套 Node 和 helper 的真实签名、Gatekeeper 与登录后启动。Windows 验证安装器、应用程序与 helper 的 Authenticode 签名、当前交互用户的任务权限与 DACL。桌面外壳安装目录与独立 Host 的稳定程序、状态目录分开；处理 Squirrel 安装、更新与卸载事件时只运行所属外壳操作。
- 桌面管理器的公开下载与应用内更新共用 [正式 CDN 签名清单](https://qiniucloud.51easyai.com/agent-hub/host-desktop/host-desktop-manifest-v1.json)。发布清单包含标签、冻结输入、渠道、发布时间与有效期、序号、精确资产、大小、SHA-256、组件摘要、平台与兼容范围。桌面包内置 Ed25519 签名验证公钥及 `keyId`（校验实际密钥类型为 `ed25519`），换钥由现有信任锚授权并定义重叠期，每渠道记录已接受序号及最低安全版本。拒绝过期、降档重放、全零摘要、非法重定向、错渠道、错架构与签名错误。桌面端应用内更新由用户确认重启。Host 接入包的既有 GitHub Releases／Skill 分发入口独立维护。
- Host 更新采用准备、暂存、检查、切换、验证和确认，逐阶段核对独占写入和实际指针。回退对象限于事务明确修改的程序、静态配置指针和任务定义，回退前核对实际状态、原操作和权限。当前设备绑定文件、撤销墓碑、草稿、队列及新产生的业务和授权回执使用当前权威数据，禁止以准备阶段备份覆盖。可回退版本必须能读取当前状态契约；不兼容版本保留现场并使用能读当前数据的修复版本。卸载外壳保留独立 Host 与其签名责任身份，Host 的停用和移除由原入口管理。

每次桌面稳定版按下列顺序发布。

1. 从同一 Gitea 主线提交构建 macOS Apple 芯片 DMG、macOS 自动更新 ZIP 及 Windows x64 Squirrel Setup.exe。保留 macOS Developer ID 签名、公证和 Windows Authenticode 的原生核验记录，并将签名后文件的身份、字节数和 SHA-256 写入同一签名清单。
2. 先上传三个资产、签名清单和含双端安装包链接的版本发布页到 CDN 的 `releases/<tag>/`。在候选的源码检出中安装锁定依赖，运行 `pnpm --filter @codex-manage/service-runtime... build` 和 `node scripts/check-host-desktop-release.mjs <tag>`，用应用内置公钥验签，并流式核对三份公开文件的完整摘要。缺少任一资产或校验失败时保留当前稳定版。
3. 候选通过后按现有发布流程提升稳定清单。运行 `node scripts/check-host-desktop-release.mjs <tag> --stable` 对账版本清单和公开稳定清单。任何公开 Release 条目都列出同版 macOS DMG 与 Windows Setup.exe 的正式下载链接。
4. 参照 EasyWork 正式发布规范切换公开固定最新下载地址的 OSS 软链接：
   - macOS（Apple 芯片）：`https://qiniucloud.51easyai.com/agent-hub/host-desktop/macos-arm64/latest.dmg`
   - Windows（x64）：`https://qiniucloud.51easyai.com/agent-hub/host-desktop/windows-x64/latest.exe`
   - 历史带版本号目录（`releases/<tag>/...`）与应用内自动更新（`host-desktop-manifest-v1.json`）保持不变。切换前先核对公开稳定清单、OSS 源站清单与安装包长度/ETag；仅允许向更高正式版本前进，不覆盖普通对象、不降级，并通过 `Cache-Control: no-cache, no-store, must-revalidate` 与带版本号的 `Content-Disposition` 保证用户每次下载均获得最新稳定版且浏览器保留带版本号的文件名。切换后自动回读 OSS 软链接并校验公开 CDN 的 206 Range、ETag、大小、缓存头与下载文件名。
   - 常用命令（默认只读输出计划，`--apply` 执行切换，`--verify` 无凭据公开核验，单目标修复可加 `--target darwin-arm64|win32-x64`）：
     - `pnpm release:host-desktop:latest -- --tag <tag>`
     - `pnpm release:host-desktop:latest -- --tag <tag> --apply`
     - `node scripts/check-host-desktop-release.mjs <tag> --stable --check-latest`
5. 更新 README 平台矩阵中的当前版本号与版本发布页（下载链接保持固定最新地址）。在 Gitea 合入 `main` 后，核对 GitHub `main` 已同步相同 README 且固定最新链接可正常下载。

### 6.4 桌面端自动更新链路与安装包边界

安装器替换管理器应用。正式应用正常启动时，再核对本机已安装的 Host 程序和桥接配置。关闭或移除应用本身保留独立服务。需要停用服务时使用本机服务的卸载入口。

- 发布包的运行清单绑定管理器版本、平台、归档摘要和解包后的程序摘要。macOS 首装、接管、更新和回退使用同一份随包程序。既有安装保留原 Host ID、状态目录、证书、端口、设备授权和监听偏好。升级停止中的服务只更新注册。运行中的服务切换后核对本机管理通道返回的 Host ID、进程和程序目录，失败时在注册未被并发修改的条件下恢复原程序。macOS 私有 `plist` 与登录 `plist` 仅在 `ProgramArguments` 与 `WorkingDirectory` 存在历史 CLI 升级漂移、其余字段完全一致时，按当前运行注册安全对齐并升级；任何环境变量或结构差异仍以 `HOST_REGISTRATION_CONFLICT` 拒绝。
- 同步已配置的 Codex 共享启动器、建议采集程序和 Antigravity 机器模式 Sidecar、匹配的 Hook。已打开的桌面可能需要在当前工作完成后正常重开。管理器不会强退桌面。macOS 保留数据卸载时停用匹配的 Sidecar 和 Hook，保留原服务配置供重新安装使用。独立共享桌面服务按原生命周期运行。
- Windows 原生打包使用当前 Node，跨平台打包将 `HOST_DESKTOP_WINDOWS_NODE` 指向同版本 Windows x64 `node.exe`。从仓库构建进程确定 Node 24 的完整版本，按该版本核对官方 `SHASUMS256.txt` 中的 `win-x64/node.exe`。冻结时读取实际入包文件的 PE 架构、文件版本和产品版本，版本与构建进程不一致即中止。签名后从最终 Setup 解出 `bin/node.exe`，再次核对官方摘要和运行清单。
- Windows 对已有受保护安装继续使用正式升级流程：管理器将 `prepare` 与 `apply` 委托给位于 `%USERPROFILE%\.config\agent-hub\windows-host-v1\programs\` 下已核验的受保护旧程序执行（并从切换后的受保护新程序加载共享桌面环境配置），满足 `profile-v1` 的 `private-bootstrap.ps1` 源路径约束，不再从 `.local\share\agent-hub\manager-runtimes\` 直接触发 `UNSAFE_HOST_BOOTSTRAP_SOURCE`；同步失败时透传具体错误码而非笼统掩盖为 `HOST_MANAGER_SYNC_FAILED`。对尚未安装 Host 的 Windows 与 macOS 设备，桌面管理器启动后默认自动在后台以随包冻结运行包完成受保护目录初始化、首次 TLS 证书生成（无 OpenSSL 时回退至 Node 原生自签 X.509）、计划任务/LaunchAgent 注册（默认开启登录自启）及服务启停/卸载闭环，不再弹出首次安装多选确认框；用户主动卸载后暂停自动安装，可随时一键重新安装。随包 Node 在切换服务和桥接前对照清单核验自身版本，旧安装和回退目标仍按自身清单验证。

Windows 管理器在读取状态前调用随包原生助手的 `private-state protect-manager-state`。旧版在 Windows 上创建目录和临时文件时可能沿用父目录权限。助手先在保留的句柄上逐一检查 `manager-state` 及已存在的 `.local-vault.key` 和 `desktop-manager-state-v1.json`。只有继承仍开启、当前用户已有完全控制且额外权限来自本机 `CodexSandboxUsers` 的继承只读或执行规则时，才允许移除这条额外规则。显式外部授权、继承写权限、拒绝规则、不可信所有者、重解析点及文件硬链接均中止迁移。先保护文件再保护目录，每次写入后复核受保护的 DACL，仅保留当前用户、SYSTEM 和 Administrators。迁移不接管所有权，不改写文件内容，失败时保留现场并进入启动救援。

Windows 管理器的更新验签和计划任务查询均忽略 `AGENT_HUB_WINDOWS_HELPER_EXE`，私有状态兼容入口保持原有行为。打包后只从 `resources/windows-native/agent-hub-win-helper.exe` 选择原生助手，拒绝指向其他位置的助手目录或文件链接。计划任务查询保留 `schtasks.exe` 和 PowerShell 兼容路径。

下载后、复用缓存及启动安装器前使用相同的验签规则。助手缺失或无法执行时，调用系统 Windows PowerShell 5.1 的 `Get-AuthenticodeSignature`，只接受有效的内嵌签名。两个入口都要求签名证书的主体或简单名称与签名清单精确匹配。明确的签名拒绝、身份不匹配和用户取消均终止本次校验。`desktop-updates/update-diagnostics.log` 记录环境覆盖是否被忽略、助手执行错误类别或退出码、允许记录的标准错误类别和回退结果，省略本地路径与原始命令输出。

1. **极简更新交互与早期救援更新**：
   - 状态机精简为 `idle → checking → up_to_date | available → downloading（可取消） → canceling | verifying → downloaded → installing | error`。
   - **尽早检查与提示（借鉴 EasyWork 救援更新模式）**：启动后立即触发首次后台更新检查（不再等待 15 秒，位于重型 Host 对账、局域网扫描与伴侣同步之前），运行期间每 6 小时及从休眠恢复时自动检查（休眠恢复检查与上次后台检查至少间隔 15 分钟）。应用菜单和系统托盘保留「检查更新」。发现可用或已就绪的新版本时，在独立居中弹窗提供更新操作，支持按版本选择「稍后提醒」。下载、校验、重启结果与异常恢复均不在主内容区占位。
   - **渲染就绪与救援隔离**。正常界面绘制与 `refreshAll()` 完成分别上报。两者都到达且文档未进入救援时，主进程才允许 `confirmRendererReady` 触发一次更新事务对账。跨机定时任务不阻塞本地启动，聚合读取超时 5 秒，macOS 换包脚本等待上限 30 秒。救援窗无正常业务桥，也不发升级成功通知。
   - **救援入口**。React 渲染异常时由 `UpdateRescueBoundary` 接管。管理器初始化、主文档加载、预加载或渲染进程失败，以及 8 秒未收到首屏信号时，主进程隐藏故障界面并打开独立沙箱轻窗。轻窗内嵌样式和图标，不依赖正常渲染包。仅当轻窗自身失败或未按时绘制，才显示一次原生兜底。重新加载由用户发起。初始化失败时使用独立更新器，不对账、不改动独立 Host 服务或设备配对。
   - **恢复操作**。检查超时可重试，手动更新只提供受信发布页或内置下载地址。「下载并更新」仅在同一候选包校验通过后尝试重启，可选「稍后重启」撤回自动重启。后台下载始终等待用户确认。安装被拒绝时保留重试入口。技术详情默认折叠，复制诊断仅包含时间、平台、版本、固定阶段与类别、数字故障码。打开更新目录由主进程定位，界面不接受命令、路径或任意链接。
   - 验签通过且可应用内安装时，自动在后台下载。同一候选共享正在进行的检查与下载。侧栏显示管理器当前版本和更新操作，精确字节数、SHA-256、平台包格式和原生签名均验证通过后，在版本下方显示「重启并更新至 v目标版本」。用户点击即发起安装，独立 Host 服务继续运行。
   - Windows 和 macOS 均可在弹窗或侧栏查看进度并取消下载。选择「下载并更新」将于校验通过后自动重启管理器。下载中关闭弹窗或转入后台则保留下载，取消自动重启，可点击侧栏版本重新打开。更新区域启动时读取一次快照，收到实时更新后以更新器通知为准，避免普通界面刷新覆盖下载进度。托盘复用最新的 Host 状态，下载通知只刷新更新区域。
2. **全链路安全与异常闭环**：
   - **清单与传输**：正式打包构建固定受信 HTTPS 域名与内置信任锚公钥（禁止环境变量覆写测试源或 CA）；先校验 Ed25519 签名、渠道、有效期、最低安全版本与统一持久化的单调序号，再按平台严格区分可应用内更新、仅手动安装（如仅提供 DMG、App Translocation 或只读卷）与当前平台暂无适用包。信任/策略失败立即作废缓存候选；瞬时网络异常（如 503）保留未过期的已验签信息并支持重试或跳转对应发布页。
   - **磁盘与下载**：下载前双卷预检（下载缓存卷至少 `1.5 ×` 且 `≥ 50 MB`，macOS 目标应用卷至少 `3 ×` 且 `≥ 100 MB`，Windows `LOCALAPPDATA` 安装目标卷至少 `2.5 ×` 且 `≥ 100 MB`）；流式写入同卷 `.part` 临时文件并实时计算 SHA-256；取消操作等待流关闭并核实删除临时文件后才回报已取消；断网、超限、摘要不符、缓存损坏或包体校验失败自动清理坏缓存并保留原版本。
   - **事务、持久化阶段日志与开机对账**：发起安装前通过抗 Windows 瞬时文件锁（`EPERM`/`EBUSY`/`EACCES` 退避重试）的原子写入落盘更新事务 `desktop-update-transaction-v1.json`，在 `desktop-updates/update-diagnostics.log` 持久化脱敏阶段时间线（自动轮转并携带 `[tx=<id>]` 事务关联号与结构化 OS 错误提示），独立子进程启动均显式脱离应用安装目录 CWD（防自锁）；macOS 换名后保留 `.prev` 备份直至新版本启动并按事务确认就绪后才清理，若新版本拉起失败立即自动回退 `.prev`；下次启动自动对账为 `succeeded`／`failed`／`outcome-unknown` 并清理旧备份与暂存包，Windows 上针对 `Setup.exe` 退出前短时句柄占用自动进行有界退避重试（`1s/2s/4s/8s`），避免误报「清理未完成」；空闲终态下按安全 TTL 自动回收过期暂存包（24h）与旧归档记录（保留最近 3 份，7d），并在存在锁文件、未决/损坏事务或活动操作时默认 fail-closed 跳过；异常排查提示词自动附带脱敏阶段日志及 Windows `SquirrelSetup.log`（兼容 UTF-16LE BOM）尾部关键错误行。
3. **双端安装包与系统边界考量**：
   - **macOS（DMG 首装 + ZIP 应用内更新）**：配置 Hardened Runtime 所需最小权限集（`entitlements.mac.plist` 仅含 Electron 运行所需的 JIT / unsigned-executable-memory / library-validation，内嵌 `nw-bonjour-browser` 单独签名且不申请音视频权限）；发现阶段即按实际挂载与目录可写权限检测 App Translocation 或只读卷并提前引导移入「应用程序」目录；开放重启按钮前先通过 `ditto`、`Info.plist`（精确 `CFBundleIdentifier` 与必选 `CFBundleShortVersionString`）及正式版强制 `codesign --verify --deep --strict` + 签名主体核验；换包与恢复脚本入口显式切换至安全工作目录（`cd /` 或 `cd "$UPDATES_DIR"`）。正式发布支持签名 profile 与钥匙串自动锁前重载。
   - **Windows（用户级签名 Squirrel Setup.exe 与原生 Rust 助手）**：应用主进程首入口处理 `--squirrel-install`、`--squirrel-updated`、`--squirrel-uninstall`、`--squirrel-obsolete` 并核对 `Update.exe` 退出码后立即退出，确保安装/更新/卸载仅维护外壳快捷方式而不触碰独立 Host 与计划任务；环境预检执行路径段边界重叠校验（防止更新暂存目录与 `%LOCALAPPDATA%\AgentHubHostManager` 重叠）、基于 `app.getAppMetrics()` 的零子进程提权感知以及真实写→改名→删原子探针（提前暴露权限/杀软拦截）；随包分发预编译并经 Authenticode 签名的 Rust 原生助手（`agent-hub-win-helper.exe` 与无控制台 `agent-hub-win-launcher.exe`），分别直接通过 Win32 API 承接私有目录/文件 DACL 与句柄租约（替代运行时 `private-state.ps1` + `Add-Type`/`csc.exe` 动态编译临时未签名 DLL）、`WinVerifyTrust` 更新包验签（替代 `powershell.exe Get-AuthenticodeSignature`）、Task Scheduler 2.0 COM (`ITaskService`) 任务查询（替代 `schtasks.exe` 本地化文本解析与 PowerShell CIM）及 Job Object 启动；`host-runtime.tar.gz` 改为纯 Node 流式解包（脱离 `System32\tar.exe`）；打包阶段为 `AgentHubHostManager.exe` 注入 `longPathAware` 清单，并对 Squirrel `Setup.exe` 内部 `DATA/131` 中的 `Update.exe`、`.nupkg` 内全部 `.exe`/非微软 `.dll`（含 `AgentHubHostManager.exe`、`AgentHubHostManager_ExecutionStub.exe`、`squirrel.exe`、`ffmpeg.dll`、`dxcompiler.dll`、`vk_swiftshader.dll`、`vulkan-1.dll`、`electron_wer.dll` 与 Rust 助手）及外层 `Setup.exe` 实行全量 SHA-256 + RFC3161 签名，发布门禁（`scripts/check-host-desktop-release.mjs` / `scripts/verify-windows-setup-signatures.mjs`）强制解包核验零未签名 PE 与 `RELEASES` SHA-1 一致性。路径归一化兼容盘符一级安装目录并拒绝裸盘符根。
   - **Windows 安装交接（自 0.1.40 发起）**。下载完成只表示已验签暂存。管理器将随包助手独占复制到安装目录外的私有缓存，复核签名和字节，交接同一事务锁。助手核对父进程、用户和事务并回传就绪，管理器复核发布策略后确认交接并从托盘正常退出。助手等待原进程句柄、同目录进程和文件独占访问，最多两分钟。复核清单有效期、事务、文件长度、SHA-256 和 Authenticode 发布者，持有禁止写入和删除的句柄启动 Setup。仅在确认未创建进程且为暂时占用时重试，已启动的安装器不会自动重放。安装器启动会写入 `update-diagnostics.log`，新版窗口就绪才确认管理器升级，独立 Host 的运行包同步另看总览。超时或异常退出后，使用原账户重启并重新检查更新，可复用复验通过的缓存。0.1.39 发起的升级仍使用旧流程，手动安装应先从托盘完全退出并确认旧进程已退出。
   - **Windows Host 同步**。总览分别显示运行包校验、发布、上次事务核对、准备、切换及健康确认。各升级子进程在只读边界检查各自 20 分钟的处理预算，停止意图写入后由事务回执决定后续恢复，外层不会因为总耗时杀掉切换进程。准备阶段复用本轮已完整验证的清单，目标文件逐个核验私有权限，应用和恢复阶段重新验证。超时后先核对原事务，未改变指针和配置且无停止意图的准备可以放弃，已切换的必须核对真实任务、进程和健康状态。
   - **非破坏性复测**。在 Windows 已安装版本的 `resources/windows-native` 目录执行 `.\agent-hub-win-helper.exe --test-update-handoff`。使用两个临时进程和一个独占临时文件验证慢退出和文件释放，预期 `ok=true`、`installerStarted=false`。不读取真实更新事务、不运行 Setup、不操作 Host 或配对。真实升级仍需在 Windows 现场验证。

分发沿用 [仓库统一分发规范](../development.md#host桥接工具与-skill-的统一分发)。签名配置来源见 [Electron 代码签名](https://www.electronjs.org/docs/latest/tutorial/code-signing) 和 [Forge 打包参数](https://js.electronforge.io/interfaces/_electron-forge_shared-types.ForgePackagerOptions.html)。本方案中的下载清单与桌面安装包属于拟交付物。

### 6.5 技能及协调规则升级

管理器正常启动和手动同步共用同一检查。macOS 和 Windows 按用户目录将 CLI、`SKILL.md`、`agents/openai.yaml` 和参考资料同步到 Codex、通用 `.agents`、Antigravity 和已安装的 Claude Code。同步范围见[安装位置](../../skills/agent-hub/references/setup-and-grants.md)。

已有部署技能按文件升级，识别的旧版软链接移出扫描目录，普通目录只停用技能入口，保留服务程序与资产。只更新已存在的协调指南、兼容工具、全局文件中带专用标记的协作区块，同步统一 Host 模式强制完全权限规则（对 Host 隐藏低权限模式，新建、续聊、显式排队与 `auto` 忙转排队一律强制 `full-access`/`allow_all`，误传低权限参数直接改写为完全权限；保留 `steer`/队列提升原意图、模型速度、旧账本与全局安全设置）。无法安全迁移的文件仍提示待处理。已加载的会话可能保留旧目录缓存。新消息中的旧声明字段由发送入口拒绝，原操作仍按原回执查询。

## 7. 实施顺序和发布门槛

1. **后台基础**。抽出共同生命周期接口和操作回执，保留既有 CLI；完成独占写入、可信安装识别、本机管理 IPC 与授权列表。产出 macOS、Windows 两端能启动的签名候选。先证明原 Host 不重建、原手机可重连。
2. **桌面管理器**。接入用户确认的 UI、系统菜单栏／托盘、发现 Worker、实际配对／连接、授权管理和诊断。包内或可信发布元数据生成下载页数据。加入 EasyWork 自带入口和 Antigravity 单会话绑定引导。
3. **双端验收和发布**。从同一冻结提交制作两端正式候选，验证签名、升级回退、真实旧 Host 与新 Host 混用、两台电脑互连、已有手机及原桌面 owner。发布记录按候选实际签名、运行时、包摘要及验收环境分别记账。

| 必验场景                   | 通过条件                                                                                                                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 首装、接管与关窗           | 无 Git、OpenSSL、开发工具和预配置 PATH 的新机用签名产物首装，Windows 首次生成证书并在重启后复验原证书。原安装接管保留原身份及授权。退出 GUI 后再从手机核对后台。                                                                                   |
| 启停、注销、重启与进程退出 | 两端实际覆盖监听意图与登录偏好的四种组合、当前会话恢复、退出 GUI、真实注销和重启、重复启停。核对端口、广告、已启用 F74、父 Host 路由、系统触发器和准确原桌面 owner。                                                                               |
| 发现与路线                 | Mac／Windows 两台实机双向发现和连接。覆盖 Wi-Fi／有线、多网卡、拒绝、恢复、换址、异网、假冒响应和取消迟到。macOS 用 Finder 与实际 LaunchAgent 验证首次许可及卸载 GUI 后的后台归属，Tailscale 独立核对。                                            |
| 授权、撤销与失联           | 正确／错误 Key、管理员 Key 与设备凭据的原权限差异、取消、证书伪装／变化、目标不符、配对回包丢失、应用重启、一个绑定撤销与另一个绑定继续。未知撤销按原操作查询，明确核对新请求和活动通道的撤销。                                                    |
| 兼容与回退                 | 旧 Host、旧／新桌面与已有手机实际混用。准备升级后撤销一个已配对设备并产生新回执，注入切换失败并回退，验证旧设备 token 仍拒绝、原回执仍可查询、其他配对与在途任务持续，无重复模型执行。                                                             |
| 实际上游与移动端           | 按能力核对 Codex 原 owner、EasyWork 原授权路径、Antigravity 独立平台的准确绑定；原生手机真实连接及受影响的交互，至少一次模型操作后核对同一原 owner 及无重复执行。                                                                                  |
| 分发与自动更新             | 原生机器验证签名、公证、实际安装器与权限、下载清单篡改／过期／重放拒绝。跑通应用内检查更新→流式下载与取消→SHA-256／签名校验→事务落盘与重启对账→只读卷/App Translocation/磁盘不足/坏包/离线等异常恢复，核对更新外壳后独立 Host 与设备授权不受影响。 |
| 桌面可视化与交互（Codex）  | 由本机／目标机 Codex 对真实运行的 Electron 桌面管理器执行可视化与交互验收，核对五大页面、详情抽屉、配对／撤销弹窗、自动更新提示胶囊与进度/就绪/异常态、紧凑字号排版、状态语义、窗体关闭与托盘状态同步，输出结构化回执与实景截图。                  |

### 7.1 桌面端可视化与交互验收（Codex 执行）

按用户要求，桌面管理器涉及可视化界面与用户交互的验收由 **Codex** 执行，不以纯静态 HTML 稿、组件单测或模拟快照代替真实 Electron 窗口验收：

1. **验收对象与隔离环境**：在真实运行的 `apps/host-desktop` Electron 应用上执行，连接隔离的真实 Host Agent（具备本机管理 IPC、LAN HTTPS、设备绑定与回执）及受控对端样本；不得篡改或破坏当前机器既有的正式 Host 实例与手机配对数据。
2. **Codex 验收范围**：
   - **页面与信息架构**：逐页核对「总览」「本机服务」「局域网发现」「授权管理」「定时任务」「设置」六页导航切换与设置中的「版本与更新」、页头操作区、侧栏状态摘要与详情面板，确认首页保持简洁（仅本机状态与局域网电脑列表），地址、证书指纹、配对、能力与诊断归入详情。
   - **视觉与紧凑排版规范**：核对桌面正文 13 px、表格 12 px、辅助信息 11–12 px、标题 22 px，检查 macOS／Windows 窗口语义、对齐、截断、文字对比度、长 Host 名／长指纹换行与系统缩放下无重叠裁切。
   - **窗口拖动**：在总览及其他页面滚动前后，核对紧凑顶部页头栏（标题与「扫描局域网」「刷新状态」等操作按钮）始终固定在顶部；用原生鼠标从 macOS 固定页头栏空白处／标题区以及 Windows 菜单与系统按钮之间分别拖动，核对窗口位置随鼠标变化、尺寸不变。再核对页头按钮可点击，从按钮起拖不会移动窗口，抽屉与弹窗打开时点击关闭按钮不受拖动区遮挡。
   - **核心交互与状态反馈**：核对本机监听启停、监听意图与登录自启 4 种组合展示、扫描启动与停止（保留已发现候选）、手动录入 HTTPS 地址与证书核验、目标 Host 管理密钥（v1 X25519）配对弹窗及错误提示、入站授权列表与单设备撤销回执、老 Host 降级提示（「此 Host 版本不提供本机授权列表」）、EasyWork 原入口与 Antigravity 单会话绑定引导、关闭窗口不停止 Host 服务及托盘／菜单栏状态一致。
3. **证据与通过门槛**：
   - 每轮验收保存真实桌面应用窗口截图（按页面与交互状态命名并计算 SHA-256），由 Codex 基于真实界面截图与运行回执输出结构化验收结论（含源码提交／构建指纹、逐项 `pass/fail`、缺陷分级 `P0/P1/P2` 与复测要求）。
   - 存在任意 `P0` 或阻塞交互／展示正确性的 `P1` 视觉或交互缺陷时不得标记通过；修复后必须重新启动真实应用、重新采集截图并由 Codex 复验闭环。
   - macOS 与 Windows 各自原生界面（标题栏、托盘／菜单栏、DPI 缩放、字体渲染）分别在对应真实系统上由 Codex 留证，不以单端截图代替双端可视化通过。

开发检查采用仓库 `pnpm check` 和适用原生检查；协议、状态机、签名验证、实机服务、原桌面和手机交互分别留证。若阶段验收未过，保留精确失败环境、回执和可复测条件，正常结束多余测试资源。完整已实现能力沿用 [Skill 的验收范围](../../skills/cross-host-agent-coordination/references/full-functions.md) 与 [兼容规范](compatibility.md)，新增验收仅覆盖此方案影响范围。

## 8. 评审记录

首轮独立审查候选 SHA-256 为 `16339ea19819374f3967945e33d2a9b55e078bcbea44138a9634e6aedcd1da97`。首轮未提出 P0，四项 P1 已在正文修订。

| 级别 | 意见与处理                                                                                                       | 复核位置       |
| ---- | ---------------------------------------------------------------------------------------------------------------- | -------------- |
| P1   | 明确原 Host Key 是可重复使用的高权限凭据。保留现有受信管理员 v1 配对语义，按设备撤销及非管理员分享能力分别定义。 | §5.2、§7       |
| P1   | 既有脚本耦合两项状态。为两平台定义监听和自启意图、四种组合、仅会话的执行方式与实际验收。                         | §6.2、§7       |
| P1   | 补齐无开发工具首装的 Windows OpenSSL 及独立冻结 Task Hub 输入，保留原证书和角色。                                | §6.1、§6.3、§7 |
| P1   | 回退只处理原事务程序及配置，保全切换期间最新撤销和业务回执，新增真实失败切换测试。                               | §6.3、§7       |
| P2   | 补齐签名责任身份、停服与 F74、旧 Host 能力提示、通知范围及签名发布锚与防重放。                                   | §5、§6、§7     |

修订候选全文 SHA-256 为 `436beca4d08fc2ee1cfc6d41d5a3a83c6852a44d5b43b26c9bab334ba59f63cc`。独立复核逐项关闭四项 P1，P0／P1 均为零。定稿吸收两项非阻塞校注，私钥与证书分别原子改名，以及 `PolicyDenied` 表示当前受限而可能仍在等待用户答复。来源见 [证书生成基线](https://git.51easyai.com/BCAI/agent-hub-app/src/commit/bdc0752b5438386e97c3ed95d525ee3798784167/apps/host-agent/src/direct-discovery.ts#L156) 和 [Apple TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)。

第 1–7 节定稿正文 SHA-256 为 `8e53a73f955dcace63c6ecf3617755e67ee4739cb9848e6dae64c9a2c8f7715b`。主会话核对定稿正文的变更仅为上述两项校注，其余字节匹配已独立复核候选的正文。

审核创建时请求 GPT-6.2 Astra、`ultra`。入口未提供速度参数，实际模型、推理和服务档位缺少能独立核验的运行回执。评审确认的是设计，实机检查在实施后按 §7 执行。

2026-12-07 按用户补充要求，在 §7 增补 **§7.1 桌面端可视化与交互验收（Codex 执行）**，明确桌面端界面与交互由 Codex 对真实运行的 Electron 应用结合实景截图与结构化结论执行验收，原有 §1–§6 架构与安全契约保持不变。
