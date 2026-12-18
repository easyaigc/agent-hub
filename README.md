# Agent Hub

iOS 与 Android 的功能和验收进度见[双端功能清单](docs/plans/android-ios-alignment-20261107/progress.md)。

**在手机上一键切换多台电脑、多种 Agent 客户端。**

连接电脑上的 Codex、EasyWork 和 Antigravity，按各客户端的能力管理项目、对话和任务。任务继续在所选电脑上执行，手机负责查看、交互与控制。

已安装任一受支持的客户端即可接入。如果需要安装桌面客户端，可以先[下载我们的 EasyWork](https://aise.si)，再通过 Agent Hub 连接。

| 平台        | 下载                                                                                                                                                                                                                                                                 | 源码与本地构建                                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Android** | [下载预览版 APK](https://github.com/easyaigc/agent-hub/releases/download/v0.1.0-android-preview.1/agent-hub-0.1.0-android-preview.1.apk)（Android 8.0+，开发签名） · [版本说明与校验值](https://github.com/easyaigc/agent-hub/releases/tag/v0.1.0-android-preview.1) | [Android 源码与构建说明](apps/android/README.md)                                                                                               |
| **iOS**     | [从 App Store 下载](https://apps.apple.com/app/id6821946521) · 全球各区均可下载，本区商店搜索 **Agent Hub** 或 **Agent Hub by EasyAI**                                                                                                                               | [iOS 源码](apps/ios) · [本地构建与安装](#本地构建-ios)（iOS 17.0+）                                                                            |
| **macOS**   | [下载已签名、公证的 DMG](https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.19/Agent-Hub-Host-Manager-0.1.19-darwin-arm64.dmg)（Apple 芯片，v0.1.19）                                                                                              | [桌面管理器源码](apps/host-desktop) · [版本说明与签名清单](https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.19/index.html) |
| **Windows** | [下载已签名的 Setup.exe](https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.19/Agent-Hub-Host-Manager-0.1.19-win32-x64-Setup.exe)（x64，v0.1.19）                                                                                                  | [桌面管理器源码](apps/host-desktop) · [版本说明与签名清单](https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.19/index.html) |

## 使用方法

在准备连接的电脑上打开 Codex、EasyWork、Antigravity 或其他具备本地安装配置能力的 Agent。点击下方代码块右上角的复制按钮，将整段提示词粘贴给 Agent 执行。Agent 会配置电脑端并指导你完成手机端操作。需要本人完成的系统认证、登录或设备审批时，请按提示操作。

```text
请帮我配置 Agent Hub，让手机可以连接并管理这台电脑上的 Agent 客户端。请实际完成电脑端安装与配置，再指导我完成手机端连接。

1. 克隆 https://github.com/easyaigc/agent-hub.git；如果本机已有该项目，先核对来源、版本及未提交工作，复用合适的目录。阅读仓库 AGENTS.md、README.md、docs/runtime.md，以及 skills/cross-host-agent-coordination/SKILL.md 和相关接入说明，按当前操作系统与客户端选择已支持的安装方式，并按仓库要求准备依赖、使用 pnpm 构建。
2. 检查要连接的客户端是否已安装、登录并运行。Codex 按接入 Skill 配置本地完整 Host，包括当前用户登录后自启、原桌面运行时连接、客户端发现、设备授权，以及当前平台已支持的新建、无项目新建、主动打开、历史阅读、发送续聊、实时状态、停止、审批、附件和聊天管理能力。EasyWork 使用桌面内置 Host。Antigravity 通过 Agent Hub Host Manager 的本机服务入口按引导配置，并按 docs/integrations/antigravity-desktop-v1.md 核对供手机使用的会话绑定。保留已有身份、密钥、配置和用户数据，逐项说明平台限制及尚未就绪的能力。
3. 检查并安装或复用官方 Tailscale 客户端，将私有控制服务器（Headscale／自定义服务器）配置为 https://headscale.51easyai.com，指导我完成该服务要求的登录、设备注册和审批，确认电脑已加入目标私有网络。已有其他网络或服务配置时，先说明切换影响并保留恢复资料。按实际网络和 Host 支持配置可用的 HTTPS 入口并验证证书，不假定自建 Headscale 支持 Tailscale Serve 或自动提供 .ts.net 地址。
4. 根据我的手机系统，提供本仓库 README 中的 Agent Hub 下载入口：iOS 使用 App Store，Android 使用预览版 APK；同时指导我安装官方 Tailscale 手机 App，在其自定义服务器设置中填写同一个 https://headscale.51easyai.com，完成登录、必要的设备审批和 VPN 授权，开启连接，确认手机与电脑在同一私有网络且可以互通。
5. 指导我在 Agent Hub 中连接电脑及所选客户端。优先使用当前支持的自动发现或扫码配对。跨网无法发现时，按对应客户端说明使用手动地址或连接码。使用 Antigravity 时，在 iOS 自动发现或客户端列表中点选 Antigravity 卡片，在 Android 使用设置入口。说明每个字段的用途，提供实际电脑名称、Host HTTPS 地址和适用的目标标识。需要 Host Key 或客户端密钥时，只告知受保护的本机文件位置及填写方法，不把完整密钥输出到聊天或日志。Headscale 控制服务器地址填写在 Tailscale 中，不能作为 Agent Hub 的 Host 地址。
6. 核对手机连接的是这台电脑及所选客户端。对支持项目、历史和新建的客户端，指导我查看项目和已有对话、新建测试对话、发送一条测试消息并查看实时回复。使用手机端 Antigravity 时，iOS 机器模式会打开上一次或最近的对话，固定模式沿用绑定对话。发送文字后查看回复与完成状态。在电脑端核对同一结果，再检查其余适用功能。分别记录电脑配置、手机连接和实际功能验证结果。需要跨网络使用时，再验证手机切到蜂窝网络后的连接。遇到可恢复问题请先排查修复，确需本人操作时给出最小步骤，未验证的项目如实标明。
```

详细步骤见 [跨 Host Agent 协调 Skill](skills/cross-host-agent-coordination/SKILL.md)、[EasyWork 接入说明](docs/integrations/easywork-ewdap-1/README.md)、[Antigravity 接入说明](docs/integrations/antigravity-desktop-v1.md)和[网络配置](skills/cross-host-agent-coordination/references/network.md)。

### 公网远程连接（手机 Tailscale 自定义服务器，国内免代理）

在手机的 **Tailscale App** 中添加自定义服务器 `https://headscale.51easyai.com`。请勿将这个地址填入 Agent Hub 的 Host 地址栏。

- **Android**：右上角头像 → Accounts → 右上角 ⋮ → Use an alternate server → 填入 `https://headscale.51easyai.com` → Add account。
- **iOS**：右上角菜单 → Use an alternate server → 填入 `https://headscale.51easyai.com`。

在电脑端的 Tailscale 中也使用同一服务器地址登录。两端完成必要的设备审批、加入同一私有网络并开启连接后，手机就可以通过 5G 公网访问已配对的电脑。Tailscale 会优先建立加密直连，网络条件不允许直连时会通过中继传输加密数据。

## 核心特点

- **多客户端一键切换**：在不同电脑的 Codex、EasyWork 和 Antigravity 之间切换。Codex 和 EasyWork 的项目、对话和草稿按客户端独立保存。
- **按电脑连接，Codex 不绑定登录账号**：通过电脑身份与设备密钥建立连接，Codex 切换登录账号无需重新添加电脑；其他客户端沿用各自的认证规则。
- **局域网直接连接**：手机与电脑在同一局域网即可直连；跨网络可按需配置 Tailscale／VPN。
- **手机与桌面协同**：在手机上查看桌面已有对话、接收任务进度、发送后续指令和处理审批，任务仍在原电脑执行。
- **跨 Agent 协作**：通过 Host 协议分派任务、交换进度与交付物；已有 Codex 跨电脑协调工具，其他 Agent 可接入同一协作流程。

<p align="center">
  <img src="docs/assets/readme/agent-hub-demo.gif" alt="Agent Hub 横版真机演示：客户端、真实项目与对话、计划模式三个界面并排展示" width="1168">
</p>

<p align="center">iPhone 15 Pro Max 真机截图：多客户端切换 · 真实项目与对话 · 计划模式</p>

## 支持的客户端与扩展方式

| 客户端                                 | 接入状态         | 接入方式                                                                    |
| -------------------------------------- | ---------------- | --------------------------------------------------------------------------- |
| **Codex**                              | 已接入           | 电脑端 Host Agent 对接 Codex CLI／App Server 与原桌面运行时                 |
| **EasyWork**                           | 已接入           | 对接桌面内置 Host，支持局域网／VPN 直连及其远程连接协议                     |
| **Antigravity**                        | 已接入           | 在桌面管理器中配置 Host。手机可向已绑定会话发送文字，并查看回复和完成状态。 |
| **其他 Agent CLI、客户端与工作流工具** | 可扩展，尚未内置 | 为 Host Agent 增加对应客户端适配器                                          |

提供可调用 **CLI 或 API** 的客户端，都可以作为扩展接入的目标，例如 Claude Code 或其他工作流工具。接入时，将其项目、对话、消息、任务、附件和审批操作映射到统一领域协议，再注册客户端类型及能力；已有手机界面可复用，新增能力可继续扩展协议和界面。

设计目标是把桌面通过接口开放的能力带到手机。具体能否复用桌面已有会话、支持哪些操作，取决于客户端提供的接口与授权。协议、认证与传输差异留在适配层，详见[架构设计](docs/architecture.md)与[通用 Agent 协议](docs/protocol.md)。

## 跨 Agent 协作

Agent Hub 的 Host 协议也可作为 Agent 之间的协作通道。用户指定协作目标与任务后，来源 Agent 通过协调工具查询目标电脑的项目与会话，在对应项目中新建专用对话、提交任务、查询进度与回执，再核对代码或文件交付物。

- **同类 Agent**：例如 Mac 上的 Codex 分派给 Windows 上的 Codex，复用目标电脑已有登录与原桌面运行时。仓库提供 `contact-host.mjs` 协调工具和 `transfer-host.mjs` 文件交付工具。
- **不同 Agent**：来源侧通过协调工具调用目标 Host，各方可以使用各自的模型。对已配对且支持 Antigravity v2 的电脑，可使用 [Agent Hub CLI](skills/agent-hub/SKILL.md) 列出会话、新建和续聊。具体可用操作取决于目标 Host 的版本和授权。
- **可追踪的协作**：固定目标 Host、runtime、项目和会话；同一任务使用稳定 task ID，每次提交使用独立 operation ID。目标忙碌时按能力排队，未知结果先查原回执，避免重复执行。

```mermaid
flowchart LR
  A["来源 Agent"] --> B["协调工具／协议调用端"]
  B --> C["目标 Host：鉴权与目标校验"]
  C --> D["客户端适配器"]
  D --> E["目标 Codex／EasyWork／Antigravity"]
  E --> F["进度、回执与交付物"]
  F --> B
```

客户端差异由适配器处理，协作层使用项目、会话、消息、队列和回执等具名操作。协作以用户明确授权为前提；使用方法与扩展边界见 [跨 Agent 协作说明](skills/cross-host-agent-coordination/references/agent-collaboration.md)及 [协调流程](skills/cross-host-agent-coordination/references/coordination-guide.md)。

## 核心功能

- **项目管理**：浏览和切换电脑上的项目，按客户端能力登记已有目录；移除项目记录、批量管理，保留电脑上的文件与对话。
- **对话管理**：项目内或无项目新建对话，查看历史、搜索全文、置顶、归档、恢复与删除。
- **任务交互**：发送与续聊、实时流式回复、工具进度与 Diff、计划查看与执行、停止／恢复、原生任务排队。
- **文件与图片**：发送图片和文件作为附件，手机向电脑独立传文件，下载与预览任务中的资源。
- **模型与权限**：选择模型、推理强度与执行模式，设置权限并在手机处理审批和问题回复。
- **语音输入**：将录音转写为可编辑草稿，支持电脑端转写与手机本地听写。
- **通知与恢复**：未读标记、任务和审批通知、草稿保存、缓存浏览与断线重连；后台推送需配置通知服务。

各客户端、平台及 Host 版本的能力不同，手机按实际能力开放操作。归档、恢复、删除等生命周期操作仍受上游接口与任务状态约束，逐项状态见[双端功能清单](docs/product/mobile-parity.md)与[聊天管理说明](docs/chat-actions.md)。

## 平台与连接

- **手机端**：原生 iOS／SwiftUI 与 Android／Kotlin／Jetpack Compose。两端均提供 Antigravity 已绑定会话入口，各客户端的功能和验收状态见[双端功能清单](docs/plans/android-ios-alignment-20261107/progress.md)。
- **电脑端**：macOS 与 Windows 的 Agent Hub Host Manager 提供 Codex 和 Antigravity 配置入口。EasyWork 使用桌面内置 Host。Linux Host 尚未实现。
- **网络**：优先局域网直连，跨网络按客户端接入方式配置 Tailscale／VPN 或已支持的远程通道。
- **语言**：简体中文与 English，可跟随系统或在 App 内切换。

## 开始使用与开发

源码开发需要 Node.js 24.x、pnpm 11.19.0；iOS 编译另需 macOS、完整 Xcode（含 iOS Simulator SDK）和 JDK 17。

```bash
git clone https://github.com/easyaigc/agent-hub.git
cd agent-hub
pnpm install
pnpm build
```

- **跨 Host Agent 协调**：按 [跨 Host Agent 协调 Skill](skills/cross-host-agent-coordination/SKILL.md) 处理跨机任务或安装和配置 Host Agent；完整接入包可运行 `pnpm package:connect` 生成。
- **接入 EasyWork**：先从 [EasyWork 官网](https://aise.si) 下载桌面客户端，再按 [EasyWork 接入协议](docs/integrations/easywork-ewdap-1/README.md) 连接。
- **接入 Antigravity**：在 Agent Hub Host Manager 的「本机服务」中找到 Antigravity 配置入口，再按[接入说明](docs/integrations/antigravity-desktop-v1.md)完成手机配对与会话绑定。
- **编译 Android App**：按 [Android 工程说明](apps/android/README.md) 配置 JDK 17 和 Android SDK，运行 `pnpm build:android`；开发 APK 输出到 `.build/native/android/outputs/apk/debug/`。
- **编译与安装 iOS App**：按下方[本地构建说明](#本地构建-ios)，使用模拟器或自己的 iPhone 运行。
- **检查源码**：运行 `pnpm check`；编译 iOS 使用 `pnpm build:ios`。

Host 的正式连接、能力配置与故障排查见[运行指南](docs/runtime.md)。`pnpm dev` 启动的是开发服务，默认只监听回环地址并提供健康检查；手机直连需要另行完成 Host 配置。

### 本地构建 iOS

如需从源码本地构建，完成上面的依赖安装后，在仓库根目录执行：

```bash
pnpm build:ios
open apps/ios/CodexManage.xcodeproj
```

`pnpm build:ios` 编译模拟器版本，无需配置开发团队。Xcode 构建会自动调用仓库的 Gradle Wrapper 编译 KMP 共享核心；首次构建需要下载依赖，Node.js 和 JDK 17 需对 Xcode 构建脚本可见。

1. **模拟器运行**：在 Xcode 中选择 `CodexManage` Scheme 和 iPhone 模拟器，点击 Run。
2. **真机安装**：在 Xcode 登录自己的 Apple 开发者账号，将项目 Build Settings 中 `DEVELOPMENT_TEAM` 和 `NOTIFICATION_APP_BUNDLE_ID` 的 iPhoneOS 配置改为自己的团队和唯一 Bundle ID；为主 App 与通知扩展配置匹配的签名，然后选择自己的 iPhone 运行。
3. **连接电脑**：App 启动后，按上方 Codex、EasyWork 或 Antigravity 接入说明添加电脑，即可通过局域网或已配置的远程通道使用。

## 项目结构

```text
apps/
  ios/                SwiftUI 原生 iOS App
  android/            Compose 原生 Android App
  host-agent/         电脑端 Host Agent
  relay/              中继与通知服务
packages/
  protocol/           版本化领域协议与能力契约
  codex-adapter/      Codex CLI／桌面运行时适配
  mobile-core/        KMP 共享业务核心
  service-runtime/    服务启动与健康检查
docs/                 产品、架构、接入与开发文档
scripts/              构建、检查与验收工具
skills/               电脑接入 Skill
```

## 更多文档

- [运行与连接](docs/runtime.md) · [文件互传](docs/file-transfers.md) · [通知配置](docs/notifications.md)
- [开发指南](docs/development.md) · [架构设计](docs/architecture.md) · [领域协议](docs/protocol.md)
- [双端功能清单](docs/product/mobile-parity.md) · [界面规格](docs/design/mobile-parity.md) · [验收规范](docs/acceptance/mobile-parity.md)
- [Android 开发计划](docs/plans/android-native.md) · [共享核心决策](docs/adr/0002-native-mobile-shared-core.md)

## 沟通交流群

安装、配置 Agent Hub 或通过公网连接电脑时遇到问题？欢迎开发者用微信扫描下方二维码，添加 EasyAI 官方微信，备注 **Agent Hub**，我们会邀请你加入开源技术交流群。

<img src="docs/assets/wechat-community-qr.png" alt="EasyAI 官方微信二维码（扫码备注 Agent Hub 进交流群）" width="240" />

## EasyWork 企业服务

EasyWork 支持**企业私有化部署**与**贴牌（白标）定制**。企业部署、品牌定制与合作咨询，请访问 [EasyWork 官网](https://aise.si)。

## 开源许可

[MIT License](LICENSE)。
