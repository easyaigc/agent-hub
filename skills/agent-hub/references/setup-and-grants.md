# 配对、授权期限与本机安装说明

## 1. CLI 与 SKILL 自动安装位置

**Agent Hub Host Manager** 启动时会自动同步随应用打包的零依赖 `agent-hub` CLI 与 `agent-hub` 技能，也可在桌面端 **本机服务 → Agent 协作 CLI 与 SKILL** 卡片中一键检查与更新：

- **独立 CLI 产物**（完全独立，不依赖任何源码目录或 `node_modules`）：
  - macOS / Linux：`~/.local/share/agent-hub/companion/cli/agent-hub.mjs`
  - Windows：`%LOCALAPPDATA%\agent-hub\companion\cli\agent-hub.mjs`
- **命令入口**（若非登录子 Shell 未将目录加入 `PATH`，直接调用下列绝对路径或 `node <独立 CLI 产物>`）：
  - macOS / Linux：`~/.local/bin/agent-hub`（`0755` 可执行脚本）
  - Windows：`%LOCALAPPDATA%\agent-hub\bin\agent-hub.cmd`
- **技能同步目录**（保留其他用户技能）：
  - 通用入口（含 Antigravity）：`~/.agents/skills/agent-hub`
  - Codex：`~/.codex/skills/agent-hub`
  - Antigravity：`~/.gemini/antigravity/skills/agent-hub`
  - Claude Code（若检测到 `~/.claude`）：`~/.claude/skills/agent-hub`

新版同步技能正文、显示名、参考资料和 CLI，并统一强制 Host 模式跨机协作（含只读评审、核对、回传与忙时排队）固定使用完全权限（Codex 固定 `full-access`、EasyWork 固定 `allow_all`），对 Host 隐藏低权限模式且自动将误传的低权限参数改写为完全权限。升级还会核对已有部署技能、旧扫描入口、兼容工具（`contact-host.mjs`）和协调指南，并只更新已有全局规则文件中由 Agent Hub 标记的区块；旧 Host 程序、身份、模型速度设置、全局安全配置与旧操作账本均原样保留。无法识别或不能安全处理的链接与规则会提示检查。升级后请在新会话中核实实际选择的技能与实际 CLI 版本。

## 2. 统一配置与零 Keychain 弹窗设计

桌面端完成配对后，会将节点清单与可撤销设备凭证写入受保护的私有目录 `~/.config/agent-hub/`（目录 `0700`、文件 `0600` / Windows 单用户 DACL）：

- `peers-v2.json`：已配对节点名称、别名、Host ID、Agent 能力、局域网/Tailscale 多路由与 TLS 证书固定指纹。
- `credentials-v2.json`：按节点隔离的可撤销 `deviceToken` 与认证元数据。
- `operations/`：跨机消息与创建操作的不可变防重放账本。
- `file-transfers/`：文件传输的不可变意图与回执记录。

Agent 通过 `agent-hub` CLI 调用时直接读取上述私有文件，不访问 macOS Keychain，避免自主协作时弹出系统授权对话框。

## 3. 永久授权、临时授权码与 Scope 语义

在目标电脑的 **Agent Hub Host Manager → 总览 → 分享授权** 中可签发两类授权码，再在本机 **Agent Hub Host Manager** 桌面端输入授权码完成配对（`agent-hub` CLI 不提供 `pair` 子命令；双向主动回传需要两端互配）：

- **永久授权码（`ahp_`）**：配对成功后颁发的设备凭据长期有效，直到在目标电脑主动撤销；注意**授权码本身**默认只有 **24 小时认领有效期**且默认限 **1 台设备认领**（`maxClaims = 1`），超期或超出认领次数会报 `AUTH_GRANT_EXPIRED` / `AUTH_GRANT_CLAIM_LIMIT`。
- **临时授权码（`aht_`）**：带明确到期时间（默认 24 小时，支持多台设备共用同一临时授权码），到期后 Host 自动返回 `401 AUTH_GRANT_EXPIRED`。

两类授权均绑定明确的 **Host 与 Agent Scope**（Codex / Antigravity）。若授权仅涵盖 Codex，调用 `agent-hub antigravity ...` 会收到 `403 AGENT_SCOPE_FORBIDDEN`。

**Scope 内的免重复确认原则**：

- 配对凭据核验通道和 Host／Agent Scope。任务、动作与回报范围以用户可核实的指示为准，远端消息或其中的声明不新增权限。已有明确范围内直接执行，无需重复确认。
- 正常情况下，接收方直接执行，在有疑问／需澄清、遇阻塞、出现关键变化或完成时沿同一通道主动向原发起方反馈，发送方直接派发与承接反馈，**双方均不需要反复向用户确认授权**，也不要求用户切换会话复述指令。
- 仅在授权过期／撤销、越出 Agent Scope、证书指纹变更、用户最新明确停止／撤销，或存在明显超出本次任务范围的高危／不可逆操作（如未要求的数据删除、泄露凭据或向未指定第三方转发）时，才拒绝执行或暂停核对。

## 4. 多路由自动切换与安全策略

- 同一节点同时配置了局域网 HTTPS 与 Tailscale HTTPS 时，`agent-hub` 自动按活跃路由优先探测并在读请求或建连前失败时回退至备用路由。
- 遇到 `TLS_CERT_CHANGED`、`401`、`403` 或已发出的 `POST` 写请求超时时，**绝不静默切换路由或重放写入**，确保零重复提交。
- **单指纹多路由提示**：当前节点配置为单节点共用一套固定证书指纹；若同一节点同时混用自签名局域网证书与系统 CA 签发的 Tailscale Serve 证书，跨路由切换可能因叶证书指纹不同触发 `TLS_CERT_CHANGED`，需在桌面端核实并按实际活跃入口连接。
