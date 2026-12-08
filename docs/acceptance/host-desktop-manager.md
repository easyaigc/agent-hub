# Agent Hub Host 桌面管理器验收记录

设计方案见 [host-desktop-manager.md](../design/host-desktop-manager.md)。源码基线为 `origin/main@bdc0752b5438386e97c3ed95d525ee3798784167`，开发与隔离验收在独立工作树分支 `codex/host-desktop-manager` 执行，未改动主开发目录既有未提交工作与本机正式运行中的 Host 实例。

## 1. 交付产物与锁定版本

- **桌面端应用**：`apps/host-desktop`（Electron `45.6.1`、React `19.3.1`、Vite `8.4.1`、Electron Forge `8.0.1`，均已锁入 `pnpm-workspace.yaml` Catalog 与 `pnpm-lock.yaml`）。
- **后台基础与本机管理契约**：
  - `packages/protocol/src/host-local-admin.ts`（v1 本机管理 IPC 与生命周期意图契约）
  - `apps/host-agent/src/local-admin-ipc.ts`、`apps/host-agent/src/private-connections.ts`、`apps/host-agent/src/runtime-server.ts`（Unix Socket / Named Pipe 权威本机管理入口、脱敏入站列表、单设备撤销及活动通道即时断开、macOS 104 字节 `sun_path` 安全回退）
  - `packages/service-runtime/src/host-lifecycle.ts`、`host-local-admin-client.ts`、`release-manifest.ts`（四态监听/登录自启矩阵、互斥写锁与操作回执、不覆写权威撤销状态的安全升级回退、Ed25519 签名发布清单与防降档重放校验）
  - `scripts/desktop-service.mjs`（与桌面管理器共享独立意图与写锁，保持既有 CLI 兼容）
  - `apps/host-desktop/native/macos/nw-bonjour-browser.swift`（macOS 原生 `NWBrowser` 辅助程序，用于区分 `PolicyDenied` 与空局域网）
- **macOS Apple Silicon 本地打包产物**：
  - `Agent Hub Host Manager.app`（`CFBundleIdentifier = com.bcai.agenthub.hostmanager`，含 `NSLocalNetworkUsageDescription`、`NSBonjourServices = ["_codex-host._tcp", "_easywork._tcp"]` 与内嵌 `Contents/Resources/nw-bonjour-browser`）
  - `Agent Hub Host Manager-0.1.0-arm64.dmg`（`119,378,929` 字节，SHA-256 `b803f3e55ef6ffa6115054b22cf40e2296d695dd10dc31dc28fb1af48f20e180`）

## 2. 自动化边界与集成检查（通过）

| 检查项                                 | 命令                                                        | 结果                            |
| -------------------------------------- | ----------------------------------------------------------- | ------------------------------- |
| 桌面管理器与 Host 管理核心测试（6 项） | `node --test scripts/host-desktop-manager.test.mjs`         | **PASS (6/6)**                  |
| 既有私有设备连接生命周期回归（7 项）   | `node --test scripts/private-connection-lifecycle.test.mjs` | **PASS (7/7)**                  |
| ESLint 全仓检查                        | `eslint .`                                                  | **PASS (0 errors, 0 warnings)** |
| TypeScript 构建与类型检查              | `tsc` + `vite build` + preload bundle                       | **PASS**                        |
| Prettier 格式检查（本次新增/修改文件） | `prettier --check`                                          | **PASS**                        |

自动化用例覆盖：

1. 本机管理 IPC 脱敏列表、单设备撤销、活动通道按设备隔离断开、409 操作输入冲突拒绝、0644 权限拒绝及老 Host 降级提示（「此 Host 版本不提供本机授权列表」）。
2. `desiredListening × loginAutostartPreference` 四态组合（系统托管自启 / 仅当前会话 / 停止但保留自启偏好 / 停止）、互斥写锁冲突与不完整 TLS 证书检测。
3. 升级准备后撤销已配对设备并注入切换失败触发回退，证实仅恢复程序指针与静态配置，原设备撤销状态、操作回执及其他正常设备均完整保留。
4. 真实 HTTPS `/host` 探测与 TLS 证书 SHA-256 核验、禁止 `host-key` 降级为 `automatic`、错误 Key 拒绝、掉包恢复复用同一 X25519 公钥、证书轮换自动停用受影响路线。
5. Ed25519 签名发布清单校验（拒绝篡改、过期、错渠道、序号降档重放、非受信 URL、全零摘要及 Ed448 错算法公钥，支持双公钥重叠轮转）。
6. 脱敏过滤与原子 JSON 导出（覆盖 Bearer Token、PEM 私钥、配对二维码、Host Key、正反斜杠 Windows 盘符路径及单/多段 POSIX 含空格/括号/中文路径，同时完整保留正文斜杠与同行 `https://` URL）。

## 3. Codex 桌面可视化与交互验收（macOS 内容区 PASS）

按方案 §7.1，由本机 **Codex**（`gpt-6.2-sol`，独立只读沙箱评审）对真实运行的 Electron 桌面管理器（连接隔离的实时 Local Admin IPC Unix Socket 与真实 HTTPS 对端 Host）执行多轮实景截图与源码复核：

| 轮次                | Codex Session ID                                                                | 发现与闭环                                                                                                                                                                                           | 结论                                                         |
| ------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 第 1 轮             | `01a24f7d-5a86-7720-a1d4-dccb21cf90cc`                                          | 检出 3 项 P1（默认伪验签与全零摘要、缺少完整 64 位 SHA-256 复制、Host 版本直接取管理器版本）及 2 项 P2（英文状态枚举/指纹断行/侧栏对比度）                                                           | FAIL（已全部修复）                                           |
| 第 2 轮             | `01a24f82-c984-7de2-a41d-dfc135ba2a41`                                          | 检出 4 项 P1（Ed448 公钥类型校验与全零摘要拒签、移除 Windows 占位摘要、严格绑定 `@codex-manage/host-agent` 入口包、多目录路径脱敏）及 2 项 P2（`closing`/`stop-unconfirmed` 映射、弹窗最小高度滚动） | FAIL（已全部修复）                                           |
| 第 3 轮             | `01a24f89-fef2-71f1-8fb8-20d36ed5532a`                                          | 6 个页面通过；检出 4 项 P1（未签名本地 DMG 诚实标为「本地验证候选」、正斜杠 Windows 路径与含括号目录脱敏、真实原子写出脱敏日志 JSON、880×560 最小窗口错误态与滚动底部实测截图）                      | FAIL（已全部修复）                                           |
| 第 4 轮             | `01a24f8e-e212-7e42-a20f-cf2173c053af`                                          | 10/11 截图通过；检出 1 项 P1（任意根路径与逗号目录名脱敏）与 1 项 P2（剥离 Electron IPC 英文错误前缀）                                                                                               | FAIL（已全部修复）                                           |
| 第 5 轮             | `01a24f92-911e-7800-b7dd-476db580e737`                                          | 11/11 截图全部通过、5/5 视觉规范项为 `true`；指出收紧单段根路径与首级特殊字符目录脱敏                                                                                                                | FAIL（已修复）                                               |
| 第 6 轮             | `01a24f95-377d-7621-9103-fdaeca6c9813` / `01a24f96-bb32-7d13-984d-76ac7218c6a2` | 检出移除路由豁免后同行路径与 `https://` URL 混合消息被吞、以及最小窗口滚动条越出圆角轮廓                                                                                                             | FAIL（两阶段 URL 占位保护 + `.modal-scroll` 圆角内滚动修复） |
| **第 7 轮（终验）** | `01a24f9a-f791-7cb3-89ca-24f85c93994c`                                          | 全部视觉规范项（`compactTypographyConsistent`、`macosWindowGrammar`、`overviewConciseness`、`chineseCopyAndContrast`、`noOverlapOrClipping`）为 `true`，脱敏混合样例逐字匹配，**0 P0 / 0 P1 / 0 P2** | **PASS**                                                     |

终验实景截图清单（第 7 轮，11 张真实 Electron 窗口内容区截图）：

- `01-overview.png`（SHA-256 `82a1526b...90d`）
- `02-overview-detail-drawer.png`（SHA-256 `1ac5d37b...2c`）
- `03-local-service.png`（SHA-256 `5e1345d3...d3`）
- `03b-local-service-diagnostics.png`（SHA-256 `4e8b9886...28`）
- `04-lan-discovery.png`（SHA-256 `f8802821...3b`）
- `05-pairing-modal.png`（SHA-256 `4814c419...0f`）
- `05b-pairing-modal-560-error-top.png`（SHA-256 `a09f9182...2e`）
- `05c-pairing-modal-560-error-bottom.png`（SHA-256 `ec4a7b1b...b0`）
- `06-authorization.png`（SHA-256 `dd347e41...d5`）
- `06b-authorization-revoke-modal.png`（SHA-256 `f10db603...0f`）
- `07-downloads.png`（SHA-256 `02e5a082...66`）

## 4. 自动更新链路预发布专项验收（Codex R25 PASS）

按方案 §6.4，已完成桌面端低打扰自动更新链路（Ed25519 签名发布清单 + 严格 SemVer 2.0.0 `BigInt` 比较 + 防重放序号/持久化最低安全版本下限 + 流式 HTTPS 下载校验 + macOS 隔离暂存/原子替换/就绪确认回滚 + `recover-swap.sh` 与 Host CLI 独立双入口内核 `flock(2)` 恢复 + Windows Squirrel 边界控制）的开发与 macOS Apple Silicon 预发布闭环验收。

- **独立可重算构建指纹（`BUILD_FINGERPRINT`）**：`029157ae84c6168cc845f0334fe99fbd255dfd973bde79edaacdb7561db5202e`（覆盖 6 个编译 `dist` 目录、锁文件、Forge 配置及打包/测试脚本共 599 项输入；关联标签 `RUN_ID=r25-20261207T142038Z-22982`）。
- **同期本地打包基准产物（ad-hoc 预发布验证包）**：
  - `Agent Hub Host Manager-0.1.0-arm64.dmg`（SHA-256 `9755e445c116141912c59a9afb8609aac2b6a5a1fa8054c934402734b78e1f25`）
  - `Agent Hub Host Manager-darwin-arm64-0.1.0.zip`（SHA-256 `6f1c6f9663968a4d63ab0be183483b3aff6ebf6c53605ee9aafc8c64def3ba0c`）
  - `Agent Hub Host Manager.app/Contents/Resources/app.asar`（SHA-256 `e5621a8ec694f4f86e1132b8a3ee27d862beb85f12130c3b1ef5d9ce4addb22b`）
  - `Agent Hub Host Manager.app/Contents/MacOS/AgentHubHostManager`（SHA-256 `a4df6bb00127fd7ad51614b9baf6a0f1951c21c3bc3efe49f1504da940abdf20`）
- **自动化全量测试（32/32 PASS）**：
  - `scripts/host-desktop-manager.test.mjs`、`scripts/host-desktop-updater.test.mjs`、`scripts/private-connection-lifecycle.test.mjs`、`scripts/package-host-connect.test.mjs` 共 32 项全部通过（0 失败），覆盖签名/降档/安全下限、重定向与缓存篡改、双卷磁盘预检、App Translocation 与真实只读卷判断、非 ASCII/64 位 JSON 数值与 32 位 POSIX PID 边界下 Shell 与 Host CLI 恢复一致性，以及真实 macOS `apply-swap.sh` 替换与早崩自动回滚。
- **真实打包 `.app` 端到端升级、故障回滚与独立 Host Agent 连续性验收**：
  - 由 `scripts/host-desktop-packaged-e2e.mjs` 驱动本次 `--make` 产出的真实打包 `Agent Hub Host Manager.app` 执行完整 `0.1.0 → 0.1.1` 在线升级与 `0.1.1 → 损坏 0.1.2 → 0.1.1` 自动回滚，两次流转的磁盘安装包、签名清单、Electron 实测下载字节（`stagedFileSha256`）与落盘事务四方 SHA-256 全部一致，并完成 `.prev` 与缓存 ZIP 清理及界面横幅确认。
  - 全程并行运行独立子进程 `apps/host-agent/dist/runtime-entry.js`（真实独立 OS PID，与测试脚本 PID 隔离），持续并排空三路探针：**Local Admin IPC 105/105 成功、有效设备 HTTPS 200 105/105 成功、已撤销设备 HTTPS 401 105/105 拒绝（0 失败）**；升级与回滚前后 Host PID、`bootId`、实时 TLS X.509 证书指纹、`private-connections-v1.json` 原始字节及已确认撤销回执均保持完全不变。
- **本地 Codex 独立视觉、协议与安全终审（R25 PASS）**：
  - **Session ID**：`01a250e2-6d03-7b32-a387-3b5d38f15656`（`gpt-6.2-sol`，只读沙箱独立复核）。
  - **结论**：**`PASS`**（**0 P0 / 0 P1**；1 项非阻塞测试脚本 P2 `R25-P2-01`）。
  - **全部 5 项视觉规范均为 `true`**：`macOsNativeVisualConsistency`、`nonIntrusiveTopbarAndSidebarIndicators`、`clearUpdateStateTransitions`、`errorRecoveryAndManualFallback`、`independentHostSafetyBoundaryClarity`；复核 11 张自动更新流程及真实打包升级/回滚实景截图（含顶栏轻提示、键盘聚焦跳转、61% 下载进度条同步、HTTP 503 手动回退受验 URL 交接、中断恢复提示、打包升级成功与自动回滚通知）。
  - **验收边界说明**：本轮验证覆盖 macOS arm64 ad-hoc 预发布包与本地受验 URL 回调交接；系统默认浏览器实际拉起、Apple Developer ID 正式签名公证、离线 Ed25519 信任锚注入及原生 Windows x64 打包验收归属下方正式发布阶段，不冒称已完成。

## 5. 待在对应真机 / 正式发布环境补齐的独立验收项

以下项目依赖交互式钥匙串/公证、系统级注销重启或原生 Windows 硬件环境，本轮严格按实际边界单列，不冒称已完成：

1. **macOS 正式签名公证与系统级窗控验收**：在已解锁 `Developer ID Application` 钥匙串的发布环境执行签名公证、Gatekeeper 检查、原生红黄绿窗控与系统菜单栏实景截图、Finder 首次本地网络权限提示、以及真实注销/重启下的四态自启核对。
2. **Windows x64 原生构建与验收**：在原生 Windows 机器构建并 Authenticode 签名 Squirrel `Setup.exe` 与随包 OpenSSL、验证显式 DACL 命名管道、Task Scheduler 四态触发器，并由 Windows 端 Codex 执行原生界面可视化验收。
3. **跨机实网联调与真实手机回归**：Mac ↔ Windows 两台实机双向发现/配对、Tailscale Serve 独立核对，以及连接真实已授权手机完成至少一次原桌面模型任务核对。
