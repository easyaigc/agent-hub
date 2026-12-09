---
name: agent-hub
description: 使用 Agent Hub Desktop Manager 配套的统一 CLI（agent-hub）在局域网或 Tailscale HTTPS 下发现、核验并与已配对电脑上的 Codex 和 Antigravity 协作：列出节点、探测能力、读写工作区/历史、新建或续聊会话、原生队列调度、跨机文件传输，以及处理永久/临时授权码状态。适用于跨电脑分派任务、同步进展、查询状态或协作联调。
---

# Agent Hub 跨机协作（统一 CLI）

本技能面向已安装 **Agent Hub Host Manager** 桌面端的生产环境，通过随应用自动安装的零依赖命令 `agent-hub` 与局域网／Tailscale 上已配对的 **Codex** 和 **Antigravity** 节点协作。配对凭据存储在当前用户私有目录 `~/.config/agent-hub/`（`peers-v2.json`、`credentials-v2.json`），全程无 macOS Keychain 弹窗、免重复授权。

> 如需首次部署/升级本机或远端 Host 服务、排查系统自启与底层网络，改用 `codex-host-connect` 技能。

## 常用工作流

1. **查看已配对节点并核验可达性**
   ```bash
   agent-hub peers
   agent-hub probe --peer <名称|别名|hostId>
   ```
2. **与对端 Codex 协作**
   - 先只读查询项目与未归档会话：`agent-hub codex workspace --peer <peer>`
   - 独立新任务优先新建专用会话：`agent-hub codex create --peer <peer> [--project-id <id>] --text "..."`
   - 续聊、排队或即时追加：`agent-hub codex send --peer <peer> --thread-id <id> --text "..." [--mode auto|next-turn|queue|steer]`
   - 查历史/队列/回执：`agent-hub codex history` / `codex queue` / `codex queue-execute` / `codex receipt`
3. **与对端 Antigravity 协作（原生 v2，无需新建假会话）**
   - 列出现有会话：`agent-hub antigravity list --peer <peer>`
   - 查看状态或操作结果：`agent-hub antigravity status --peer <peer> [--operation-id <uuid>]`
   - 向已有会话发送（可 `--wait` 等待回复）：`agent-hub antigravity send --peer <peer> --conversation-id <uuid> --text "..." --wait`
   - 创建新会话：`agent-hub antigravity create --peer <peer> --text "..." --wait`
4. **跨机文件传输（大文件、补丁、长日志、二进制）**
   - 发送：`agent-hub transfer send --peer <peer> --file <本地路径>`
   - 查询 / 断点续传：`agent-hub transfer status` / `agent-hub transfer resume --peer <peer> --operation-id <uuid>`

完整参数与返回格式见 [CLI 命令参考](references/cli-reference.md)。

## 协作约束与安全边界

- **明确授权范围**：仅在用户明确指定目标电脑或协作任务时发起跨机通信；禁止通过本机 Host 给本机自己的 Codex 会话发消息。
- **每条消息标明来源身份**：跨机协作消息正文开头须醒目写明来源电脑、Agent、项目与会话 ID，以及目标与 task/operation ID。
- **严格上下文预算**：
  - 协调正文含来源头最多 **8 KiB UTF-8**（建议 2 KiB 内）；Antigravity 单条最多 **4000 字符**；CLI 输出不超过 **16 KiB**。
  - 禁止在正文中塞入 Base64、data URI、大文件、完整补丁或长日志——必须走 `agent-hub transfer send`，正文只引用 `operationId`、远端 `destinationPath`、大小与 `sha256`。
- **操作不可变与防重放**：重复传入同一 `--operation-id` 时只查询已有回执、不重发正文或字节；网络超时/结果未知时先查 `receipt` / `create-status` / `antigravity status` / `transfer status`，切勿盲目重放。
- **队列模式设置**：`codex send --mode queue` 或 `steer` 默认不附带 `effort`/`permissionMode`，沿用对端原生桌面设置；`next-turn` / `create` 默认 `permissionMode: full-access`。
- **绝不泄露凭据**：严禁输出或回传 `aht_` / `ahp_` 授权码、`deviceToken`、Host Key 或私钥内容。

## 常见错误处理

当命令返回 `status: "failed"` 时，先核对 `error` 与 `hint` 字段：

- `AUTH_GRANT_EXPIRED` / `AUTH_GRANT_REVOKED`：对端临时授权已到期或被撤销，请在对端 **Agent Hub Host Manager → 分享授权** 重新签发授权码后在本机重新配对。
- `AGENT_SCOPE_FORBIDDEN`：当前配对授权未覆盖所选 Agent（如仅授权 Codex 而调用了 Antigravity），请检查对端授权范围。
- `PEER_NOT_AUTHORIZED` / `PEER_NOT_FOUND`：先运行 `agent-hub peers` 确认节点状态，未配对时在桌面端完成配对。

授权码类型、多路由切换与私有目录说明见 [配对与授权管理](references/setup-and-grants.md)。
