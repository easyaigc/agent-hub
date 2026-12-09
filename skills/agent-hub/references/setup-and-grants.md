# 配对、授权期限与本机安装说明

## 1. CLI 与 SKILL 自动安装位置

**Agent Hub Host Manager** 启动时会自动同步随应用打包的零依赖 `agent-hub` CLI 与 `agent-hub` 技能，也可在桌面端 **本机服务 → Agent 协作 CLI 与 SKILL** 卡片中一键检查与更新：

- **独立 CLI 产物**：`~/.local/share/agent-hub/companion/cli/agent-hub.mjs`（完全独立，不依赖任何源码目录或 `node_modules`）
- **命令入口**：
  - macOS / Linux：`~/.local/bin/agent-hub`（`0755` 可执行脚本）
  - Windows：`%LOCALAPPDATA%\agent-hub\bin\agent-hub.cmd`
- **技能同步目录**（仅同步 `agent-hub` 子目录，不改动其他用户技能）：
  - Codex：`~/.codex/skills/agent-hub`
  - Antigravity：`~/.gemini/antigravity/skills/agent-hub`
  - Claude Code（若检测到 `~/.claude`）：`~/.claude/skills/agent-hub`

## 2. 统一配置与零 Keychain 弹窗设计

桌面端完成配对后，会将节点清单与可撤销设备凭证写入受保护的私有目录 `~/.config/agent-hub/`（目录 `0700`、文件 `0600` / Windows 单用户 DACL）：

- `peers-v2.json`：已配对节点名称、别名、Host ID、Agent 能力、局域网/Tailscale 多路由与 TLS 证书固定指纹。
- `credentials-v2.json`：按节点隔离的可撤销 `deviceToken` 与认证元数据。
- `operations/`：跨机消息与创建操作的不可变防重放账本。
- `file-transfers/`：文件传输的不可变意图与回执记录。

Agent 通过 `agent-hub` CLI 调用时直接读取上述私有文件，不访问 macOS Keychain，避免自主协作时弹出系统授权对话框。

## 3. 永久授权与临时授权码

在目标电脑的 **Agent Hub Host Manager → 总览 → 分享授权** 中可签发两类授权码：

- **永久授权码（`ahp_`）**：长期有效，直到在目标电脑主动撤销。
- **临时授权码（`aht_`）**：带明确到期时间（默认 24 小时，支持多台设备共用同一临时授权码），到期后 Host 自动返回 `401 AUTH_GRANT_EXPIRED`。

两类授权均可限定 Agent 范围（Codex / Antigravity）。若授权仅涵盖 Codex，调用 `agent-hub antigravity ...` 会收到 `403 AGENT_SCOPE_FORBIDDEN`。

## 4. 多路由自动切换与安全策略

- 同一节点同时配置了局域网 HTTPS 与 Tailscale HTTPS 时，`agent-hub` 自动按活跃路由优先探测并在读请求或建连前失败时回退至备用路由。
- 遇到 `TLS_CERT_CHANGED`、`401`、`403` 或已发出的 `POST` 写请求超时时，**绝不静默切换路由或重放写入**，确保零重复提交。
