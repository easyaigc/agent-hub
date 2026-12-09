# `agent-hub` CLI 命令参考

所有命令均输出紧凑 JSON（<= 16 KiB），自动脱敏凭据字段，退出码 `0` 表示成功，`1` 表示失败，`2` 表示文件传输尚未进入 `completed`（如 `prepared` / `not-found`）。

## 通用参数

- `--peer <name|alias|hostId>`（别名 `--host-id`）：按名称、别名或 Host ID 精确匹配节点。
- `--config-dir <dir>`：覆盖默认私有配置目录（默认 `~/.config/agent-hub`）。
- `--operation-id <uuid>`：显式指定稳定 UUID；重复提交同 ID 时自动转为只读查询，绝不重复发送。

## 1. 版本与节点发现

```bash
# 查看 CLI 版本、Node 版本、配置目录与已配对节点数
agent-hub version

# 列出已配对节点、路由、Agent 能力与授权状态
agent-hub peers

# 实时探测节点 HTTPS/TLS Pin、能力列表及 Antigravity 运行状态
agent-hub probe --peer <peer>
```

## 2. Codex 协作命令

```bash
# 查询项目列表与未归档会话（支持分页）
agent-hub codex workspace --peer <peer> [--limit 20] [--offset 0]

# 读取指定会话状态、当前 turnId 与最近消息
agent-hub codex history --peer <peer> --thread-id <threadId> [--limit 5]

# 新建专用会话并提交首轮任务（默认 permissionMode=full-access）
agent-hub codex create --peer <peer> \
  [--project-id <projectId>] \
  [--operation-id <uuid>] \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--permission-mode full-access|read-only|guardian-approvals] \
  [--effort low|medium|high|xhigh]

# 查询新建会话回执（含创建出的 threadId 与阶段）
agent-hub codex create-status --peer <peer> --operation-id <uuid>

# 向已有会话发送消息（mode 默认 auto：空闲 next-turn，运行中 queue）
agent-hub codex send --peer <peer> --thread-id <threadId> \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--mode auto|next-turn|queue|steer] \
  [--expected-turn-id <turnId>] \
  [--operation-id <uuid>] \
  [--permission-mode full-access|read-only|guardian-approvals] \
  [--effort low|medium|high|xhigh]

# 查看会话当前原生排队项
agent-hub codex queue --peer <peer> --thread-id <threadId>

# 立即提升执行指定原生排队项（运行中时附带当前 --expected-turn-id）
agent-hub codex queue-execute --peer <peer> --thread-id <threadId> \
  --queued-message-id <uuid> [--expected-turn-id <turnId>]

# 查询单次发送回执
agent-hub codex receipt --peer <peer> --operation-id <uuid>
```

> 说明：`codex send` 在 `queue` 或 `steer` 模式下不会自动注入 `effort` 或 `permissionMode`，避免覆盖对端原生桌面设置；仅 `next-turn` 未指定时默认 `permissionMode: full-access`。

## 3. Antigravity 协作命令（原生 v2）

Antigravity v2 直接对接对端桌面本机服务，无需在目标机新建合成 UUID 占位会话。

```bash
# 列出现有会话（默认过滤/汇总标题、状态与更新时间）
agent-hub antigravity list --peer <peer> [--limit 20]

# 查看对端 Antigravity 就绪度或指定 operationId 的执行结果
agent-hub antigravity status --peer <peer> [--operation-id <uuid>]

# 向指定会话发送消息（不传 --conversation-id 时默认当前活跃会话；--wait 等待回复）
agent-hub antigravity send --peer <peer> \
  [--conversation-id <uuid>] \
  [--operation-id <uuid>] \
  [--title "..."] [--model <modelId>] [--as-user] \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--wait] [--timeout-ms 120000]

# 新建 Antigravity 会话并发送首条消息
agent-hub antigravity create --peer <peer> \
  [--project-id <id>] [--title "..."] [--model <modelId>] \
  [--operation-id <uuid>] \
  (--text "..." | --text-file /path/to/msg.txt) \
  [--wait] [--timeout-ms 120000]
```

## 4. 跨机文件传输

适用于大文件、完整 diff/补丁、长日志、图片或二进制产物：

```bash
# 首次发送（保存不可变本地意图与字节快照，上传完成后清理临时快照并保留回执）
agent-hub transfer send --peer <peer> --file /path/to/artifact.tar.gz \
  [--operation-id <uuid>] [--media-type application/gzip]

# 只读查询传输状态（不触发重传）
agent-hub transfer status --peer <peer> --operation-id <uuid>

# 中断后显式续传（复用同一 operationId 与已冻结字节）
agent-hub transfer resume --peer <peer> --operation-id <uuid>
```

传输成功后，在协作消息中引用返回的 `operationId`、`receipt.destinationPath`、`receipt.sizeBytes` 与 `receipt.sha256`。

## 5. 常见错误码

| `error`                                 | 含义与建议动作                                                      |
| --------------------------------------- | ------------------------------------------------------------------- |
| `AUTH_GRANT_EXPIRED`                    | 临时授权已过期；请在对端重新签发授权码后重新配对                    |
| `AUTH_GRANT_REVOKED`                    | 授权已被对端撤销；需重新获取授权码                                  |
| `AUTH_GRANT_CLAIM_LIMIT`                | 授权码达到认领次数上限；请生成新授权码                              |
| `AGENT_SCOPE_FORBIDDEN`                 | 授权范围未覆盖目标 Agent（如仅授权了 Codex）                        |
| `CREDENTIALS_REJECTED`                  | 凭证失效（HTTP 401）；检查配对状态或重新配对                        |
| `PEER_NOT_AUTHORIZED`                   | 节点尚未配对；在 Agent Hub Host Manager 中先完成配对                |
| `TLS_CERT_CHANGED`                      | 目标节点 TLS 证书指纹变化；先核实对端身份再重新信任配对             |
| `OPERATION_ID_CONFLICT`                 | 复用同一 `operationId` 但目标或正文变化；请改用新 UUID 或查询原回执 |
| `TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER` | 正文超过 8 KiB UTF-8；请改用 `agent-hub transfer send`              |
| `ENCODED_PAYLOAD_USE_FILE_TRANSFER`     | 检测到 Base64/data URI；请改用 `agent-hub transfer send`            |
