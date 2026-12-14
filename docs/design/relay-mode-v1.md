# Agent Hub 中继模式与 P2P 直连升级技术方案（v1）

> **文档状态**：已终审定稿（双轮独立评审均通过，Codex `GPT-6.3-Astra` / `ultra` 终审签核 `P0=0 / P1=0 / P2=0`，正式启动 Phase 1 实施）  
> **适用范围**：`apps/relay-gateway`（新增独立服务）、`packages/protocol`、`packages/service-runtime`、`apps/host-agent`、`apps/host-desktop`、`apps/ios`、`apps/android`  
> **遵循规范**：[架构设计](../architecture.md)、[版本演进与兼容](compatibility.md)、[统一 Host 协议与客户端适配规范](unified-host-protocol.md)、[Host 桌面管理器技术方案](host-desktop-manager.md)

---

## 1. 背景、目标与已确认产品决策

### 1.1 背景

当前 Agent Hub 的 Codex Host、Antigravity（经父 Host）、Host 桌面管理器（`apps/host-desktop`）、统一 CLI（`agent-hub`）及移动端（iOS／Android）均依赖 **局域网直连（Bonjour / 私网 HTTPS）** 或 **Tailscale（含私有 Headscale / VPN）** 发现和通信。现有 `apps/relay` 仅承担 APNs／FCM 后台推送通知，不提供跨网发现与业务中继通道。

### 1.2 已确认核心决策（2026-12-13）

| 决策项                              | 确认结论                                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 网络模式**                     | 支持三种独立可切换模式：**直连模式（`direct`，局域网／Tailscale）**、**纯中继模式（`relay`）**、**混合模式（`hybrid`，直连／P2P 优先，跨网不可直连时自动走中继）**。直连与中继底层模块完全解耦，互不破坏。                                                                                                     |
| **2. 房间隔离**                     | 同一中继服务支持 **多房间隔离（Room / Namespace）**。不同房间的电脑与客户端互不可见、不可路由、不可探测；填写同一中继地址与同一高熵房间口令即可互相发现并通信。                                                                                                                                                |
| **3. 服务归属与独立部署**           | 源码位于本仓库独立包 **`apps/relay-gateway`**（复用 `packages/protocol` 契约，与 `apps/relay` 推送服务物理隔离），支持独立构建、独立 Docker／Node 单进程部署。                                                                                                                                                 |
| **4. 省流量与 P2P 升级（L1 + L3）** | 协议层全面省流（纯二进制帧、按需建隧道、25–30s 轻量心跳、安全 Body 压缩、后置投影 `304` 增量缓存、可唤醒事件微批），并纳入 **L3 点对点直连升级（L3a 同网/已知对端直连旁路 + L3b 跨 NAT Full ICE/DTLS 1.2+/SCTP 打洞，打不通自动回落中继）**；L3b 设独立性能与互通门禁，未达标时禁用 L3b 仅开放 `Relay + L3a`。 |
| **5. 分期落地顺序**                 | **Phase 1**：独立中继服务 + 协议契约 + Host Agent + 共享传输层／`agent-hub` CLI → **Phase 2**：桌面管理器（`apps/host-desktop`）三模式切换、房间管理、发现／配对／跨网协作与 P2P 升级 → **Phase 3**：移动端（iOS / Android）接入。                                                                             |

---

## 2. 总体架构与双通道解耦边界

### 2.1 系统分层拓扑

```mermaid
flowchart LR
  subgraph Client["发起端 (Desktop Manager / agent-hub CLI / iOS / Android)"]
    Biz["既有业务层 (发现 / 配对 / Codex / Antigravity / 文件传输)"]
    Router["HybridTransportRouter (direct / relay / hybrid)"]
    DirectT["DirectHttpsTransport (写 HTTP 前预校验叶证书 DER 指纹)"]
    P2PT["P2pDataTransport (L3a 严格同网直连 / L3b Full ICE+DTLS1.2+SCTP)"]
    RelayT["RelayE2eeTransport (WSS + relay-e2ee-v1)"]
    Biz --> Router
    Router --> DirectT
    Router --> P2PT
    Router --> RelayT
  end

  subgraph RelaySvc["独立部署中继服务 (apps/relay-gateway)"]
    RoomReg["无状态 Ed25519 房间准入与增量发现 (按 roomId 严格隔离)"]
    Fwd["逐隧道信用与公平调度路由 (控制帧预留 / 严禁丢帧)"]
    Stun["可选无状态基础 STUN UDP 反射 (默认 3478, 短包防放大)"]
    RoomReg --- Fwd
  end

  subgraph Host["电脑端 Host Agent (NAT 后无需公网 IP)"]
    TlsId["独立 host-identity-tls (保留原路径、成对自定义路径与残缺拒绝)"]
    DirectSrv["既有 direct-discovery HTTPS + 可热开关 Bonjour"]
    RelayConn["新增独立 RelayConnector (出站 WSS + E2EE + TUNNEL_AUTH + 流式桥)"]
    P2pHost["P2P DataChannel 接收端 (仅 AUTH+P2P_BIND 后开放 + 逐流鉴权)"]
    Disp["显式共用路由表 dispatchTransportRequest (精确方法+规范路径白名单)"]
    TlsId -.-> DirectSrv
    TlsId -.-> RelayConn
    DirectSrv --> Disp
    RelayConn --> Disp
    P2pHost --> Disp
  end

  DirectT -->|"局域网 / Tailscale 直连"| DirectSrv
  RelayT -->|"出站 HTTPS / WSS (443)"| Fwd
  Fwd -->|"Host 出站 WSS 密文隧道"| RelayConn
  P2PT -.->|"STUN 反射 (仅探测公网映射)"| Stun
  P2PT <-->|"L3 点对点加密直连 (0 中继数据面带宽)"| P2pHost
```

### 2.2 三种网络模式精确语义

| 模式                               | 本机 Host 行为                                                                                                                                                                                 | 发起端发现来源                                                                                                                          | 发起端数据面路由策略                                                                                                     | 兼容性保证                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| **`direct`（直连，默认）**         | 仅运行既有 `direct-discovery` + Bonjour；**不启动** `RelayConnector`，**零外连中继流量**                                                                                                       | 仅 Bonjour / 私网扫描 / 手动私网或 Tailscale 地址                                                                                       | 仅 `DirectHttpsTransport`                                                                                                | 100% 等同现状，老端与离线内网零影响              |
| **`relay`（纯中继）**              | 保留本机私有 HTTPS 监听与独立证书身份，通过 `direct-discovery.setBonjourEnabled(false)` 停发 mDNS 广播（不销毁重建端口），启动 `RelayConnector` 出站注册到指定中继房间；关闭直连拓扑端点与广告 | 仅订阅配置的中继服务器同房间在线节点                                                                                                    | E2EE 隧道经中继建连；若 L3b P2P 已达标开启且目标**已配对授权**，允许异步升级到 P2P 数据面，失败则留在中继                | 不依赖局域网或 Tailscale；仅需出站 443           |
| **`hybrid`（混合，推荐跨网使用）** | 同时保持既有局域网监听／Bonjour 与 `RelayConnector` 出站注册                                                                                                                                   | 并行汇聚局域网发现与中继房间发现，内部按 `machineRuntimeTargetKey(target)` + `trustedFingerprint` 隔离归并（UI 可按 `hostId` 折叠展示） | 按优先级与防抖滞回策略路由：**LAN Direct > Tailscale Direct > P2P Direct > Relay**；断网／异网时新请求自动切换至可用通道 | 同一台电脑跨网无缝衔接，兼容纯中继无直连地址节点 |

> **严格隔离边界**：
>
> - `apps/host-agent/src/direct-discovery.ts` 与 `direct-bonjour.ts` 保持原职责，不掺杂中继状态机；仅抽离证书加载模块 `host-identity-tls.ts`（保留原路径、成对自定义环境变量路径与残缺拒绝）并提供 `setBonjourEnabled(boolean)` 窄控制方法。
> - `apps/host-agent/src/relay-connector.ts` 是独立生命周期模块，启停或公网断连绝不影响局域网监听、原桌面 owner 或本地 IPC。
> - 中继与 P2P 入口按**共用精确「方法 + 规范路径」白名单**开放，严禁访问直连 `GET /host`、未鉴权 `GET /discovery/peers`、管理路由 `/v1/private-connections/*`、`dev-preview` 控制与 WS upgrade、`local-admin-ipc` 与 F74 模型代理（`responses-proxy`）。

---

## 3. 独立中继服务设计（`apps/relay-gateway`）

### 3.1 独立部署形态

- **包位置**：`apps/relay-gateway`，仅依赖 `@codex-manage/protocol`、Node.js 24 原生加密/网络模块与轻量化 WebSocket 库（`ws`）；**零数据库强制依赖**，单进程内存在线路由表即可运行。
- **独立交付物**：
  - `apps/relay-gateway/Dockerfile`、`docker-compose.yml` 与独立运行打包入口；
  - 前置 Caddy / Nginx 反向代理模板（显式设置 `proxy_read_timeout 120s`、`proxy_buffering off`，HTTPS/WSS 走 `443`，可选无状态基础 STUN 监听 UDP `3478`）。
- **与 `apps/relay` 推送服务物理隔离**：APNs/FCM 签名私钥与公网中继转发流量完全分进程部署，避免互为故障面与权限面。

### 3.2 多房间严格隔离：无状态 Ed25519 准入与原子双证注册

1. **强制高熵房间口令（全面移除公共默认常量房间）**：
   - 客户端与 Host 配置 `relayUrl`（规范化为 `canonicalRelayOrigin`：小写 `scheme://host[:port]`，默认 `443` 省略端口、无尾斜杠、无 path/query/userinfo）与 **强制高熵 `roomSecret`**（CSPRNG 生成 ≥ 16 字节 / 128-bit 熵，桌面端一键生成并导出可复制的 `ahrelay://v1?...` 接入码／二维码）。
   - 客户端/Host 侧强制拒绝空口令、短于 16 字节或低熵口令；中继服务端零明文口令、无法直接检验原始口令熵，故不存在任何公开常量默认房间。
   - 本地确定性派生三项严格域分离值：
     1. `roomAdmitSeed = HKDF-SHA256(ikm = roomSecret, salt = canonicalRelayOrigin, info = "agent-hub-relay-room-admit-ed25519-v1", len = 32)` → 确定性 Ed25519 密钥对 `(roomAdmitPriv, roomAdmitPub[32B raw])`；
     2. `roomId = Base64Url(SHA-256(TLV("agent-hub-relay-room-id-v1", canonicalRelayOrigin, roomAdmitPub)))`（将 `roomId` 密码学锚定至公钥）；
     3. `roomE2eePsk = HKDF-SHA256(ikm = roomSecret, salt = roomId, info = "agent-hub-relay-room-e2ee-psk-v1", len = 32)`（**永不发给中继**，仅参与端到端 E2EE 握手 KDF）。
2. **一次性 `challenge` 与双端一致的原子准入核验（消除二次消费与缺公钥缺口）**：
   - 节点连入 `WSS /relay/v1/{host,client}` 后，中继为该 WS 连接生成唯一 `wsConnId (16B)` 与 **一次性 32B 随机 `challenge`**（绑定 `(wsConnId, role, canonicalRelayOrigin)`，30s 过期）；**签名角色严格由 WS 入口路径固定**（`/relay/v1/client` 固定 `"client"`，`/relay/v1/host` 固定 `"host"`，不采信消息体自报角色）。
   - **双方共用必填房间准入字段**：无论是 `client_admit` 还是 `host_register`，均必填 `{ roomId, roomAdmitPub[32B raw], timestampMs(uint64be), roomAdmitSig }`。中继在同一次核验中先消费并销毁该 `challenge`，**对两端统一执行**：
     1. 按上述公式重算 `Base64Url(SHA-256(TLV("agent-hub-relay-room-id-v1", canonicalRelayOrigin, roomAdmitPub)))` 并核验与提交的 `roomId` 严格相等；
     2. 核对时间戳窗口（±120s）并以固定 WS 入口角色验证 `roomAdmitSig = Ed25519.Sign(roomAdmitPriv, TLV("agent-hub-relay-admit-v1", challenge, wsConnId, canonicalRelayOrigin, roomId, fixedRole, uint64be(timestampMs)))`。
   - **`WSS /relay/v1/host` 原子双证提交**：Host 在同一条 `host_register` 消息中除上述共用房间准入字段外，另交 `{ target, certPem, identityProof, presenceSummary }`，其中 `identityProof = Sign(direct-discovery/key.pem, TLV("agent-hub-relay-host-register-v1", challenge, wsConnId, canonicalRelayOrigin, roomId, targetBytes, uint64be(timestampMs)))`。中继在同一核验周期内完成房间锚定 + `roomAdmitSig` + `certPem` 解析 + `identityProof` 全部校验，**仅全部通过后**才写入房间在线表；缺公钥、错房间锚定、错角色签名均直接拒绝关闭连接且绝不入表（固化进双端一致黄金向量）。
3. **房间路由隔离与部署级防滥用（`RELAY_ACCESS_TOKEN`）**：
   - 发现事件与 `tunnel_open` 严格限定在同 `roomId` 内，跨房间查询统一返回 `RELAY_PEER_OFFLINE`。
   - 可选部署令牌 `RELAY_ACCESS_TOKEN` **仅允许通过 HTTP Upgrade `Authorization: Bearer <token>` 请求头传输**（严禁 URL Query String）。

### 3.3 中继服务端接口契约

| 接口                              | 协议                         | 用途与约束                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /relay/v1/health`            | HTTPS                        | 返回 `service`、`protocolVersion: 1`、`requiresAccessToken`、`stunEndpoints`、`stunShortBindingAllowed`、`limits`（不暴露房间与节点列表）                                                                                                                                                                                                                                                                                                                                                       |
| `WSS /relay/v1/host`              | WSS                          | Host 出站长连接：一次性 `challenge` 原子双证注册（`roomAdmitSig` + `identityProof`）+ 心跳与密文隧道转发                                                                                                                                                                                                                                                                                                                                                                                        |
| `WSS /relay/v1/client`            | WSS                          | 发起端长连接：一次性 `challenge` Ed25519 准入 + 订阅同房间增量上下线事件 + 发起/复用加密隧道                                                                                                                                                                                                                                                                                                                                                                                                    |
| `UDP :3478`（可选，默认按需开启） | 基础 STUN Binding (RFC 8489) | 仅实现基础 Binding Request/Response（仅返回 `XOR-MAPPED-ADDRESS`，≤ 44 B，禁用 `SOFTWARE` 等冗余属性，**不使用会与单属性响应冲突的 RFC 5780 PADDING 响应**）。**严格防放大默认模式**：按实际请求长度限制响应长度，短于统一保守阈值（44 B）的 UDP 短包静默丢弃不回包；**可选兼容模式**（`RELAY_STUN_ALLOW_SHORT_BINDING=1`，默认关闭）：允许 20 B 标准未填充请求并显式声明存在最大 **≤ 2.2×** 反射倍率，强制叠加单 IP 令牌桶限流（≤ 10 req/s）；验收覆盖严格模式下未填充标准客户端可正常回落中继 |

### 3.4 规范化二进制编码、权威指纹与在线冲突边界

- **跨语言唯一规范化编码（全部固化进黄金测试向量，避免 Node / Swift / Kotlin 分歧）**：
  - 所有签名与转录输入统一采用 `TLV(f_1, ..., f_n) = concat(uint32be(byteLen(f_i)) || rawBytes(f_i))`；
  - **`targetBytes` 显式四字段 TLV**（不复用 `agent-management.ts:11` 的 JSON 键字符串）：
    `targetBytes = TLV(utf8(target.agentId), utf8(target.hostId), utf8(target.workspaceId), utf8(target.runtimeId))`；
  - **`canonicalCaps` 确定性编码**：能力字符串集合去重后按 UTF-8/ASCII 字节序升序排列，编码为 `TLV(uint32be(count), utf8(cap_0), ..., utf8(cap_{n-1}))`；
  - **密钥、指纹与整数编码**：X25519/Ed25519 公钥一律 **32B raw bytes**；叶证书指纹在文本展示与 JSON 中为 64 位小写 hex（对齐 `direct-discovery.ts:181`），在 `TLV` 编码中统一解码为 **32B 原始字节 `fingerprintBytes`（即 `SHA-256(leafCert.raw DER)`，严禁哈希 PEM 文本）**；时间戳一律 **`uint64be`（UTC Unix 毫秒）**；所有序号与长度一律大端固定位宽整数；
  - **单次哈希签名**：各算法直接对原始 `TLV(...)` 字节调用标准单次签名原语（不双重手工哈希）：
    - RSA（强制 ≥ 2048 bit）：**`RSASSA-PSS`（SHA-256、MGF1-SHA256、`saltLength = 32`）**；
    - ECDSA（兼容用户自定义 P-256 证书）：**`ECDSA-P256-SHA256`（IEEE P1363 固定 64B `r || s`）**；拒绝其他弱密钥。
- **在线冲突与无状态网关重启边界**：
  - 中继解析 `certPem` 提取叶证书 DER 计算权威 `fingerprint` 并完成原子双证核验；在**网关当前运行周期内**若同 `roomId` 已有在线 `hostId`：相同 `fingerprint` 原子替换旧连接并递增 `connectionEpoch`；不同 `fingerprint` 拒绝新注册（`HOST_IDENTITY_CONFLICT`）。
  - **明确安全承诺边界**：`apps/relay-gateway` v1 为纯内存无数据库设计，在线冲突表仅保护**单次运行周期内原 Host 在线时的防顶号**；网关重启后的冒名防御依靠**客户端本地已固定的 `trustedFingerprint`**（不匹配即抛 `TLS_CERT_CHANGED` 拒绝）与**首配带外指纹核验**。
- **严格 `RelayHostPresence` 脱敏白名单**：
  - 仅允许 `{ hostId, target, displayName (≤ 64 UTF-8 B), platform, fingerprint, supportsAntigravity, protocolVersion, connectionEpoch, onlineSince }`，严禁任何 IP、端口、路径、目录或账号元数据。

---

## 4. 端到端加密（E2EE）、首配信任与 Host 流式桥接

### 4.1 首次配对信任红线（严禁中继自证首配）

- 同房间 Ed25519 准入仅证明成员持有房间口令，任意自签名证书均不证明对端是目标物理电脑。**中继内未配对 `GET /relay-host` 仅用于候选展示，绝不能自证 `hostId` 归属**（对应 `direct-discovery.ts:234-275`、`peer-client.ts:267-280,426-432`）。
- 首次配对前，客户端**必须先经带外可信源**（扫描目标机配对二维码，或用户在目标电脑核对完整机器目标 `agentId/hostId/workspaceId/runtimeId` + 64 位小写叶证书 DER SHA-256 指纹并显式确认）锁定 `expectedTarget` 与 `expectedFingerprint`；未核验前物理禁止向 `POST /connection/claim` 发送 `ahp_`/`aht_` 授权码或 Master Host Key。
- **已配对零重配对**：本地已有 `trustedFingerprint` 与 `deviceToken` 的电脑，无论原配对发生在局域网还是中继，握手核对叶证书 DER SHA-256 与完整 `target` 通过后即可经 `TUNNEL_AUTH` 建连；证书不符立即抛出 `TLS_CERT_CHANGED`。

### 4.2 E2EE 握手协议、外层二进制封包与显式 `TUNNEL_AUTH`

```mermaid
sequenceDiagram
  participant C as 发起端 (Desktop / CLI / App)
  participant R as Relay Gateway (权威分配 relayTunnelId 与 clientConnId)
  participant H as 目标 Host Agent

  C->>R: tunnel_open (clientReqId, targetHostId, clientEphX25519Pub, clientNonce, clientCaps)
  R->>R: 校验同 roomId + 限流, 权威生成 16B relayTunnelId 绑定 (roomId, clientConnId, hostConnId)
  R->>H: tunnel_open (relayTunnelId, clientConnId, clientEphX25519Pub, clientNonce, clientCaps)
  H->>H: 签名前全局总限流 + 半开/未认证合计量额核验; 生成 hostEphKey/Nonce, 验非零 ECDH, 签 transcript
  H->>R: tunnel_accept (relayTunnelId, hostEphPub, hostNonce, certPem, target, hostCaps, hostSig, hostFinished)
  R->>C: tunnel_accept (clientReqId, relayTunnelId, hostEphPub, hostNonce, certPem, target, hostCaps, hostSig, hostFinished)
  C->>C: 1) 计算 SHA256(leafCert.raw DER) 核对 expected/trustedFingerprint 与完整 target
  C->>C: 2) 验 hostSig 覆盖 transcript, 验 clientEphPub != hostEphPub 及 ECDH 非全零
  C->>C: 3) HKDF 派生密钥并验证 hostFinished MAC; 发送 seq=1 加密帧 0x0A TUNNEL_FINISHED
  H->>H: 10s 内验证 clientFinished MAC 后由 HALF_OPEN 转入 UNAUTHENTICATED 沙箱态 (待 TUNNEL_AUTH 或 /connection/claim)
```

**关键密码学、外层封包与状态机约束**：

1. **完整转录（`transcript`）**：
   `transcript = TLV("agent-hub-relay-e2ee-v1", canonicalRelayOrigin, roomId, targetBytes, relayTunnelId[16B], clientEphPub[32B], clientNonce[16B], hostEphPub[32B], hostNonce[16B], fingerprintBytes[32B], canonicalClientCaps, canonicalHostCaps)`；`hostSig = Sign(direct-discovery/key.pem, transcript)`（单次签名）。
2. **KDF 与双向密钥确认**：
   - `transcriptHash = SHA-256(transcript)`；
   - `prk = HKDF-Extract(salt = SHA-256(TLV(relayTunnelId, roomE2eePsk)), ikm = x25519SharedSecret)`；
   - 使用 `info = TLV(label, transcriptHash)` 派生 6 组密钥：`k_c2h(32B)`、`iv_c2h(12B)`、`k_h2c(32B)`、`iv_h2c(12B)`、`k_c2h_fin(32B)`、`k_h2c_fin(32B)`；
   - `hostFinished = HMAC-SHA256(k_h2c_fin, transcriptHash)`、`clientFinished = HMAC-SHA256(k_c2h_fin, transcriptHash)`（随客户端 `seq=1` `0x0A TUNNEL_FINISHED` 发送）；校验失败立即销毁隧道。
3. **外层加密二进制封包格式（固化进跨语言黄金向量）**：
   ```text
   +--------------+------------------+---------------+---------------+-----------+-----------------+--------------+
   | version (1B) | relayTunnelId    | direction (1B)| seq (8B)      | flags (1B)| ciphertext      | authTag      |
   | = 0x01       | (16 bytes)       | 0x01=c2h/02=h2c| uint64be >=1 | (1 byte)  | (N bytes)       | (16 bytes)   |
   +--------------+------------------+---------------+---------------+-----------+-----------------+--------------+
   |<-------------------------- 27 bytes AAD ---------------------------------->|
   ```
   - AES-256-GCM 认证标签固定 16 字节紧随密文尾部；Nonce = `iv XOR pad64(seq)`；`AAD` 即前 27 字节完整包头；
   - 接收端严格校验 **`seq === lastSeq + 1`**（拒绝重放、乱序与任意缺帧）；
   - 当任一方向 `seq >= 2^28` 或房间口令轮换时，不原地 rekey，而是建立下一代 `relayTunnelId` 承载新流，旧隧道在 **30s 硬上限**后强制关闭。
4. **三阶段隧道生命周期与防 DoS 限流**：
   - **签名前全局总限流**：Host 执行私钥签名前即对 `tunnel_open` 执行全局令牌桶（≤ 20 次/秒）与单 `clientConnId`（网关注入不可伪造）限速（≤ 5 次/10s）。
   - **阶段 1：`HALF_OPEN`（等待 `TUNNEL_FINISHED`）** 与 **阶段 2：`UNAUTHENTICATED`（沙箱态）**：
     - **合并计入未认证并发总额**：`HALF_OPEN` + `UNAUTHENTICATED` 全 Host 合计并发上限 **≤ 4**；
     - `HALF_OPEN` 独立超时 **10s**（未收有效 `TUNNEL_FINISHED` 即毁）；进入 `UNAUTHENTICATED` 后总存活上限 **30s**；
     - `UNAUTHENTICATED` **仅允许**：`GET /relay-host`、`POST /connection/claim`（按**每次尝试**限速：单 `clientConnId` ≤ 5 次/60s + 全局令牌桶）、以及 `0x09 TUNNEL_AUTH` 控制帧。
   - **阶段 3：`AUTHENTICATED`（固定设备身份态）**：
     - 客户端发送 `0x09 TUNNEL_AUTH`（`{ deviceToken, target }`）；Host 核验 `TUNNEL_AUTH.target` 同时等于握手目标与当前 `session.readingTarget()`，并调用 `privateConnections.authenticate(supplied, readingTarget())`（`private-connections.ts:593-630`），权威取回实际 `publicKeySha256`、`grantId`、`grantType`、`allowedAgents`、`expiresAt`；
     - **显式禁止 Master Host Key 直登中继隧道**（主密钥仅保留在局域网直连或经 `/connection/claim` 签发可撤销设备凭证）；
     - 认证通过即释放未认证名额，固定绑定该设备身份并立即按 `runtime-server.ts:567-591` `trackDeviceChannel(devicePublicKeySha256, closeFn)` 登记（撤销与过期钩子同步覆盖**正在建立中与已建立的**隧道、流和 P2P 通道）；后续每条 `HTTP_REQ_HEAD` 仍必须携带同一设备 `Bearer` 并走 `assertDeviceRouteScope`，严禁在同隧道内切换其他设备凭据或主密钥。

### 4.3 内层二进制多路复用帧、防 HOL 阻塞与取消流信用结清

解密后内层采用固定 10 字节大端头：

```text
+------------+------------+------------+------------+-----------------+
| frameType  | flags      | streamId   | payloadLen | payload bytes   |
| (1 byte)   | (1 byte)   | (4 bytes)  | (4 bytes)  | (payloadLen B)  |
+------------+------------+------------+------------+-----------------+
```

| `frameType` | 名称              | 是否占用数据窗 | 语义与约束                                                                                                                             |
| ----------- | ----------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `0x01`      | `HTTP_REQ_HEAD`   | 否（控制类）   | UTF-8 JSON `{ method, path, headers }`（**Headers 绝不压缩**）；`flags.END_STREAM` 标明无 Body                                         |
| `0x02`      | `HTTP_REQ_BODY`   | **是**         | 请求体分块（含 10B 头总帧 ≤ 64 KiB），`flags.COMPRESSED` 标明独立压缩（含凭据正文严禁压缩）                                            |
| `0x03`      | `HTTP_RES_HEAD`   | 否（控制类）   | UTF-8 JSON `{ statusCode, headers }`（Headers 不压缩）                                                                                 |
| `0x04`      | `HTTP_RES_BODY`   | **是**         | 响应体分块（含 10B 头总帧 ≤ 64 KiB）                                                                                                   |
| `0x05`      | `STREAM_WINDOW`   | 否（控制类）   | 端到端双级滑动窗口（`streamId=0` 会话级 2 MiB，非零单流级 512 KiB）                                                                    |
| `0x06`      | `STREAM_ABORT`    | 否（控制类）   | 显式取消指定 `streamId`（`CLIENT_ABORT` / `TIMEOUT` / `REVOKED` / `BODY_TOO_LARGE` / `IDENTITY_MISMATCH`）                             |
| `0x07`      | `P2P_SIGNAL`      | 否（控制类）   | 仅 `AUTHENTICATED` 隧道可用；单帧含 10B 头 ≤ 64 KiB，支持 `{ signalMsgId, chunkIndex, totalChunks, payload }` 分片重组（上限 128 KiB） |
| `0x08`      | `PING` / `PONG`   | 否（控制类）   | 会话级端到端 RTT 探测                                                                                                                  |
| `0x09`      | `TUNNEL_AUTH`     | 否（控制类）   | 沙箱态向 `AUTHENTICATED` 态转换的设备认证帧                                                                                            |
| `0x0A`      | `TUNNEL_FINISHED` | 否（控制类）   | 客户端 `seq=1` 密钥确认帧                                                                                                              |

- **双级滑动窗口与取消流会话欠额单次结清（防会话窗耗尽死锁）**：
  1. **仅数据帧（`0x02`/`0x04`）占用数据窗**，控制帧绝不占数据窗；
  2. **发送端与接收端均严格按未压缩（解压后）字节数记账**：发送端按未压缩载荷字节扣减会话窗与单流窗；接收端收到数据帧后按解压后字节数预扣该流未消费余额 `streamUnconsumedBytes` 与会话级剩余窗口（解压超限即发 `STREAM_ABORT(BODY_TOO_LARGE)`）；
  3. 正常流经下游消费时返还对应 `STREAM_WINDOW(streamId)` + `STREAM_WINDOW(0)`；
  4. **取消/异常/迟到帧一次性结清**：当任意流因 `STREAM_ABORT`、超限终止、本地销毁而结束，或流终止后又收到在途迟到数据帧时，接收端**精确执行一次会话级欠额结清**——将剩余 `streamUnconsumedBytes`（及迟到帧扣减量）通过 `STREAM_WINDOW(streamId=0, windowIncrement)` 一次性退还会话窗并原子清零，**防止 4 条满窗流被取消后永久耗尽 2 MiB 会话窗**！
- **网关侧消除共享 Host WS 队头阻塞（HOL Blocking）**：
  - 网关严禁因单一慢隧道暂停整个 Host 共享 WS 读取；改为**逐隧道发送信用（≤ 1 MiB）+ 轮询公平调度（WRR）+ 独立控制帧预留配额 + 全局网关内存硬上限**；慢隧道缓冲溢出或满载超 15s 仅精准关闭该慢隧道（`TUNNEL_BACKPRESSURE_CLOSED`），绝不丢帧、绝不影响同 Host 其他健康隧道。

### 4.4 Host 侧共用精确「方法 + 规范路径」白名单与流式桥接

1. **抽离 `apps/host-agent/src/host-identity-tls.ts`**：
   - 完整保留 `direct-discovery.ts:69-94` 原文件路径 `<stateDir>/direct-discovery/{cert.pem,key.pem}`、成对自定义环境变量 `HOST_AGENT_DISCOVERY_TLS_CERT`/`HOST_AGENT_DISCOVERY_TLS_KEY` 校验，以及“仅存其一时残缺拒绝、绝不静默轮换”不变量。
2. **新增独立无地址中继描述符 `GET /relay-host`**：
   - 直连 `GET /host`（`direct-discovery.ts:187-199`）保持 100% 不变，确保既有 iOS/Android `CodexDiscovery` 零破坏；
   - 新增 `GET /relay-host`（`version: 1`，仅含 `agentId, name, platform, target, fingerprint, connectionMode, supportsAntigravity`，**零 `endpoints`、零 `endpointHints`、零账号字段**）。
3. **共用精确「方法 + 规范路径」路由表（彻底消除通配符与遗漏）**：
   与 `operation-scope.ts:13-53`、`runtime-server.ts` 共享唯一精确静态表（先执行严格路径规范化，拒 `..`、多斜杠与未列方法）：

   | 通道与状态                                                           | 精确允许表（Method + Exact Path）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
   | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | **未认证中继态**（仅 `relay`；**P2P 绝不开放未认证态**）             | `GET /relay-host`、`POST /connection/claim`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
   | **已认证设备态**（`relay` 与已完成 `AUTH + P2P_BIND` 的 `p2p` 共用） | **健康与引导**：`GET /healthz`、`GET /v1/workspace`、`GET /v1/models`、`GET /v1/usage`、`GET /v1/receipts`<br/>**工作区与项目**：`GET /v1/workspace-management`、`POST /v1/workspace-management`、`GET /v1/projects/creations`、`POST /v1/projects`、`GET /v1/project-git`、`GET /v1/project-git/files`<br/>**Codex 会话、历史、事件与控制**：`GET /v1/history`、`GET /v1/events`、`GET /v1/subagents/history`、`GET /v1/threads/search-history`、`POST /v1/threads`、`GET /v1/threads/actions`、`POST /v1/threads/actions`、`POST /v1/threads/read`、`GET /v1/threads/fork-options`、`GET /v1/threads/fork`、`POST /v1/threads/fork`、`GET /v1/threads/next-turn-suggestion`、`POST /v1/replies`、`GET /v1/replies/status`、`POST /v1/stop`、`POST /v1/queue/cancel`、`POST /v1/queue/execute`、`POST /v1/approvals`<br/>**桌面创建与打开**：`POST /v1/desktop/open`、`GET /v1/desktop/open-status`、`POST /v1/desktop/creations`、`GET /v1/desktop/creations`、`POST /v1/desktop/creations/submit`、`POST /v1/desktop/creations/detach`、`GET /v1/desktop/creation-status`、`GET /v1/desktop/creation-receipts`、`POST /v1/desktop/creation-attachments`、`GET /v1/desktop/suggestion-observations`、`GET /v1/desktop/composer-suggestion`<br/>**Codex 附件（含 HEAD/DELETE）**：`GET /v1/attachments`、`HEAD /v1/attachments`、`POST /v1/attachments`、`GET /v1/attachments/resolve`、`DELETE /v1/attachments/resolve`、`GET /v1/attachments/resolve-link`、`GET /v1/attachments/resolve-document-link`<br/>**上传、文件互传、语音、通知（含 `notification-recovery-routes.ts:56-99` 全展开）**：`GET /v1/uploads/capabilities`、`POST /v1/uploads`、`GET /v1/uploads`、`POST /v1/uploads/chunk`、`POST /v1/uploads/complete`、`POST /v1/uploads/cancel`、`GET /v1/file-transfers`、`POST /v1/file-transfers`、`POST /v1/file-transfers/content`、`GET /v1/voice/readiness`、`POST /v1/voice/transcriptions`、`GET /v1/voice/transcriptions`、`POST /v1/voice/transcriptions/audio`、`POST /v1/notifications/register`、`POST /v1/notifications/unregister`、`POST /v1/notifications/preferences`、`GET /v1/notifications/status`、`GET /v1/notifications/events`、`GET /v1/notifications/recovery-v2/capabilities`、`GET /v1/notifications/recovery-v2/feed`、`GET /v1/notifications/recovery-v2/operations`、`POST /v1/notifications/recovery-v2/operations`<br/>**Antigravity 全精确路径（对齐 `operation-scope.ts:13-28` 与 `antigravity/routes.ts`）**：`GET /v1/antigravity`、`POST /v1/antigravity`、`GET /v1/antigravity/conversations`、`GET /v1/antigravity/history`、`GET /v1/antigravity/search-history`、`GET /v1/antigravity/subagents/history`、`GET /v1/antigravity/events`、`GET /v1/antigravity/threads`、`POST /v1/antigravity/threads`、`GET /v1/antigravity/actions`、`POST /v1/antigravity/actions`、`GET /v1/antigravity/models`、`POST /v1/antigravity/read`、`GET /v1/antigravity/attachments`、`POST /v1/antigravity/attachments`、`GET /v1/antigravity/attachments/resolve`、`GET /v1/antigravity/attachments/resolve-link`、`GET /v1/antigravity/attachments/resolve-document-link`<br/>**拓扑接口（仅 `hybrid` 模式放行；纯 `relay` 返回 `403 RELAY_TOPOLOGY_DISABLED` 且不宣告对应能力）**：`GET /v1/connection-routes`、`GET /v1/discovery/peers`、`GET /v1/discovery/networks` |
   | **中继与 P2P 显式拒绝路由**                                          | `GET /host`（404，中继走 `/relay-host`）、`GET /discovery/peers`（未鉴权，404）、`GET /v1/private-connections/status` 与 `POST /v1/private-connections/revoke`（403 `RELAY_MANAGEMENT_FORBIDDEN`，管理接口仅直连/本机 IPC）、`dev-preview` 控制与 WS upgrade（403，能力广告亦移除）、`responses-proxy`（不挂载）、`local-admin-ipc`（仅本机 socket/pipe）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

4. **完整流式虚拟 HTTP 适配器（`RelayStreamIncomingMessage` / `RelayStreamServerResponse`）**：
   - 继承标准 Node `Readable`/`Writable`，精确实现 `complete`、`setTimeout(ms, cb)`/`setTimeout(0)`、30s 空闲超时与 40s/120s 总接收时限（对齐 `upload-timeouts.ts:4-26`）；
   - 每流独立隔离虚拟 `socket`（单流 `socket.destroy()` 仅发该流 `STREAM_ABORT`）；`END_STREAM` / `STREAM_ABORT` / `destroy()` / `close` 具备**单次幂等清理守卫**；
   - 解压后双级窗口驱动背压；经中继/P2P 注入时剥离内层 `Accept-Encoding`，消除与 `read-json.ts` 的双重压缩。

---

## 5. 省流量（L1）与 P2P 点对点直连升级（L3）专项设计

### 5.1 L1：协议与业务层省流（精准路由解压上限、RFC 9111 缓存与可唤醒轮询）

| 优化维度                                          | 具体设计                                                                                                                                                                                                                                                                                                                                                  | 安全与兼容性门禁                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **零 Base64 二进制帧**                            | WSS Binary Frame + 10B 帧头 + 原始密文字节                                                                                                                                                                                                                                                                                                                | 消除 Base64 +33% 膨胀                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **低频心跳与按需建连**                            | 无操作不建 E2EE 隧道；Host 维持 `25–30s` 原生 WS Ping/Pong；增量发现推送；客户端空闲 3 分钟休眠隧道、退后台暂停 `/v1/events`                                                                                                                                                                                                                              | 低于 Nginx 60s 默认超时，防周期断连                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **安全 Body 压缩 + 精准逐路由解压上限**           | 协商锁定 `gzip`（level 6）为全平台必选基线、`zstd` 为可选增强；仅压缩 `>= 512 B` 非凭据文本/JSON Body，自动跳过已压缩媒体与二进制主体                                                                                                                                                                                                                     | **1) Headers 与含凭据正文（`/connection/claim`、`TUNNEL_AUTH`）严禁压缩**；**2) 流式累计解压硬上限精确对齐 `runtime-server.ts` 与 `antigravity/routes.ts`**：`POST /connection/claim` **8192 B（禁压）**、`POST /v1/uploads` 清单 **8192 B**（`runtime-server.ts:1064`）、Antigravity JSON POST（`/v1/antigravity`、`/v1/antigravity/threads`、`/v1/antigravity/actions`、`/v1/antigravity/read`，见 `antigravity/routes.ts:260,341,417,485,1003`）各 **16,384 B**、普通 Codex JSON 写操作 **150,000 B**、`recovery-v2` **300,000 B**、`POST /v1/uploads/chunk` **256 KiB（禁压）**、`POST /v1/voice/transcriptions/audio` **12 MiB**、二进制附件（`POST /v1/attachments`、`POST /v1/desktop/creation-attachments`、`POST /v1/antigravity/attachments`）保留 **20 MiB（禁压）**；**`POST /v1/file-transfers/content` 禁压且不设 20 MiB 固定上限**，按原清单与实际 Host `catalog.maxFileBytes`（可为 `null`）流式核大小与 SHA-256（`runtime-server.ts:1524-1528`、`file-transfers.ts:120-132,249-257`）；响应 JSON 上限 **16 MiB**（超大 JSON 走既有分页或返回 `413/RESPONSE_TOO_LARGE`），超限即销毁解压流并发 `STREAM_ABORT(BODY_TOO_LARGE)` |
| **后置投影 `ETag` 304 缓存（RFC 9111 §5.2.2.5）** | 仅对选定只读 GET 出口启用条件再验证：`runtime-server.ts:1194-1219`（纯 Antigravity workspace）、`1255-1272`（Codex workspace）、`1518-1537`（file-transfers）、`2263-2265`（受控只读快照）及 `/v1/models`；选定 GET 在支持条件再验证时返回 **`Cache-Control: private, no-cache`** + `ETag`，**其余全部接口及 `/v1/usage` 保持 `Cache-Control: no-store`** | 鉴权、能力合并、`projectReadState(..., readerId)` 与 `chatActions` 过滤全部完成后对最终序列化 UTF-8 字节算 `W/"<sha256-16B-b64url>"`；`refresh=1` 必先 `fresh: true` 再比对；**客户端缓存键严格按 `(method, canonicalPath, canonicalQuery, 完整 target, devicePublicKeySha256, allowedAgents 摘要, readerId, representationVariant)` 隔离，无本地缓存实体时禁发 `If-None-Match` 且禁用 `304`，权限变更/撤销/换房时清空对应缓存**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **可中断事件微批合并**                            | 改造 `runtime-session.ts:7003-7040` 的 `session.poll()` 支持可选 `coalesceMs`（直连默认 `75 ms`，中继传 `200 ms`）                                                                                                                                                                                                                                        | 定时等待支持被 **紧急事件（`reset === true`、审批请求、Turn 终态）或 `AbortSignal` 立即唤醒**，绝不在帧层拼接或改写事件 JSON                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### 5.2 L3：P2P 点对点直连升级与严格防线

#### 5.2.1 L3a：写 HTTP 前核 Pin 的同网直连旁路

1. **强制「写 HTTP 前预校验叶证书 DER 指纹」**：
   - 修复 `peer-transport.ts:197-255,301`（无 PEM 分支）与桌面 `peer-client.ts:101-131` 响应期验 Pin 导致 `Bearer` 先发的漏洞：在底层 `tls.connect` 的 `secureConnect` / `checkServerIdentity` 回调中核对 `SHA-256(peerCert.raw DER)` 小写 hex，**不匹配立即销毁连接，确保错 Pin 时写出 HTTP 字节数为 0**；
   - 新直连候选首次探测必须**无凭据**请求 `GET /host` 核对完整 `target` 与 DER 指纹；每次换连接或重连均独立重验。
2. **精细化 SSRF / DNS Rebinding / 端口过滤**：
   - 严禁域名（仅纯 IP 字面量）；显式黑名单：`127.0.0.0/8`、`::1`、`::ffff:127.0.0.0/104`、`169.254.0.0/16`、`fe80::/10`、多播与未指定地址；
   - 按地址类型分别核证：RFC1918 IPv4 核 `discovery-networks.ts` 本机真实网卡前缀；ULA IPv6（`fc00::/7`）核本机真实非隧道网卡 ULA 前缀；Tailscale（`100.64.0.0/10`）仅当本机存在有效 Tailscale 接口且匹配本机已核验已知对端清单时放行，缺证即跳过；
   - 仅允许已知 Host 服务端口（默认 `8796` 或已配对记录已验证端口）；单轮 ≤ 6 候选、并发 ≤ 3、超时 ≤ 1.5s、禁重定向与代理。

#### 5.2.2 L3b：跨 NAT Full ICE + DTLS 1.2+ + SCTP DataChannel（含 RFC 8841 §6 切块与独立门禁）

- **协议标准与 SCTP 消息上限（RFC 8841 §6）**：
  - 采用 **Full ICE（RFC 8445 §2.5）+ DTLS 1.2+（强制 AEAD `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256` / `AES_256_GCM_SHA384`）+ SCTP DataChannel**；ICE/STUN 目的地址同步过滤回环、APIPA、`fe80::/10` 与多播地址；
  - **严格遵循 RFC 8841 §6 双向协商实际 SCTP 消息上限**：取「本地实现上限」与「对端 SDP `a=max-message-size`」的较小值（对端省略按缺省 `64 KiB`；对端声明 `0` 表示仅受本地上限约束），内层单帧（含 10B 二进制头）严格按该有效上限切块发送；若有效上限 `< 1 KiB` 无法承载最小控制帧，立即放弃 L3b 并静默回落中继。
- **双向 `P2P_BIND` 确认与全链路撤销（严禁未认证 P2P）**：
  - P2P 仅在已完成 `TUNNEL_AUTH` 的 `AUTHENTICATED` 隧道内协商，且建连后须完成双向 `P2P_BIND` 才开放业务帧：
    - 双方核验实际底层 DTLS 对端叶证书 DER 指纹与经 Host 私钥签名的 `P2P_SIGNAL` 完全一致；
    - `bindKey = HKDF-SHA256(prk, salt = relayTunnelId, info = TLV("p2p-bind-v1", iceGeneration, devicePublicKeySha256), len = 32)`；
    - 双方分向交换 `HMAC(bindKey, TLV("c2h"|"h2c", relayTunnelId, iceGeneration, clientDtlsFp, hostDtlsFp, devicePublicKeySha256, targetBytes))` 完成双向确认；
  - 建连中与已建连的 DataChannel 均登记至 `runtime-server.ts:567-591` `trackDeviceChannel(devicePublicKeySha256, closeFn)`；撤销/过期同步切断中继信令隧道与 P2P DataChannel；每条 `HTTP_REQ_HEAD` 仍完整校验同设备 `Bearer` 与 `assertDeviceRouteScope`。
- **Phase 1 必测 vs L3b 独立启用门禁**：
  - 评估剥离音视频的 Node 纯 TS Full ICE/DTLS 1.2+/SCTP 栈，在 `200 MB 文件 + 5% 丢包 / 80ms 抖动` 下**分别实测**：① 进程总 RSS、② 相对空闲基线 RSS 增量 `< 64 MiB`、③ 吞吐稳定无死锁、④ libwebrtc 互通、⑤ 强制断链回落中继续传、⑥ P2P 设备撤销毫秒级断连。**任一项不达标则在 Phase 1/2 禁用 L3b（仅交付 `Relay + L3a`），禁用时必测验证 `P2P_SIGNAL` 不可协商**。

#### 5.2.3 路由滞回、全通道统一派发界与 `ResumableUploads` 切通道状态机

1. **路由防抖滞回**：高优先级通道连续 2 次失败或 5s 心跳超时即降级并进入 `30s → 60s → 300s` 冷却（系统换网重置）；回升需连续 2 次探测成功且稳定 ≥ 5s、距上次切换 ≥ 30s。
2. **全通道统一派发界与逐类真实回执核对**：
   - 跨 Direct / P2P / Relay 统一定义：**请求首次不可撤回入队至底层传输发送缓冲之前为 `pre-dispatch`，一旦入队即为 `dispatched`**；
   - `dispatched` 后发生断连/超时，对写操作一律判定 `OPERATION_OUTCOME_UNKNOWN`，严禁跨通道自动重放，并严格在**原完整目标**下按各路由真实只读查询核对（`id` 为原操作 ID）：
     - **回复（`POST /v1/replies`）**：带 `threadId + id = clientMessageId + target` 查 `GET /v1/replies/status`（`GET /v1/receipts` 仅按 `clientMessageId` 查消息回执，见 `runtime-session.ts:5473-5477`）；
     - **桌面创建（`POST /v1/desktop/creations`）**：先查 `GET /v1/desktop/creation-receipts?id=<clientOperationId>`；需按既有契约协调未知状态时查 `GET /v1/desktop/creations?id=<clientOperationId>`（`desktop-creation.ts:515-535`；注意 `GET /v1/desktop/creation-status` 仅用于查能力可用性而非单次创建回执，见 `runtime-session.ts:3252-3260`）；
     - **桌面打开（`POST /v1/desktop/open`）**：查 `GET /v1/desktop/open-status`（带 `threadId + id = clientOperationId`）；
     - **项目创建（`POST /v1/projects`）**：查 `GET /v1/projects/creations`（带 `hostId + target + id = clientOperationId`）；
     - **会话分支（`POST /v1/threads/fork`）**：查 `GET /v1/threads/fork`（带 `threadId + id = clientOperationId`，见 `runtime-server.ts:1774-1780`）；
     - **普通会话创建（`POST /v1/threads`）**：走独立 `state.creations`（`desktop-runtime` 模式显式拒绝，见 `runtime-session.ts:3204-3246`），无对应具名查询端点时保留 `outcome-unknown`，绝不推断为未执行或重放；
     - **分块上传（`/v1/uploads/*`）**：按 `hostId + target + id` 查 `GET /v1/uploads`（`verifying` 时对文件互传同步查 `GET /v1/file-transfers`）；
     - **无独立回执账本动作**（`/v1/stop`、`/v1/queue/execute`、`/v1/approvals`）：按原业务状态（`/v1/history`、`/v1/workspace`、队列快照）只读对账。
3. **CLI 大文件迁移至 `ResumableUploads` 与精准状态机（对齐真实阶段 `uploading` 与 `verifying` 对账）**：
   - 先调 `GET /v1/uploads/capabilities?hostId=<hostId>&target=<encodedTarget>` 协商能力与 `maxChunkBytes`（256 KiB）；
   - `GET /v1/uploads` 必传 `hostId + target + id`；`POST /v1/uploads/chunk` 必传 `hostId + target + id + offset`、`Content-Type: application/octet-stream` 与 `x-content-sha256`；
   - 在 `apps/host-agent/src/resumable-uploads.ts` 为内存活跃锁冲突新增独立错误码 **`UPLOAD_BUSY`**；
   - **切通道收敛规则（对齐 `uploads.ts:14`、`resumable-uploads.ts:189,225` 与 `file-transfers.ts:209-222`）**：
     - 旧通道断连 → 尽最大努力 `STREAM_ABORT` → 新通道查 `GET /v1/uploads?hostId=...&target=...&id=...` 核对原清单与阶段：
       - **`uploading`**：仅从权威 `committedBytes` 续传未提交分块；若 `chunk` 返回 `409 UPLOAD_BUSY`，按 `500ms / 1s / 2s` 退避重查 `GET /v1/uploads`（最多 5 次）再续传；
       - **`completed` / `cancelled`**：直接按终态收敛，不重传不重提；
       - **`verifying`**：因 `GET /v1/uploads` 为纯只读且发布回调可能在落盘前后中断，**文件互传必须同时以同完整 `target` 与同 `id` 查询 `GET /v1/file-transfers`**（触发 `file-transfers.ts:209-222` 幂等 `reconcile`）对照原清单与最终回执：证实完成后收敛为 `completed`，未证实则保持 `outcome-unknown` 保留本地冻结快照，**严禁盲目补发 `POST /v1/uploads/complete`**；
       - 超时未收敛：保留冻结快照与 `outcome-unknown` 供显式 `transfer resume`；
   - **既有旧协议恢复与跨协议隔离**：本地 `intent.json` 固化原 `operationId`、完整 `target`、协议版本（`legacy-file-transfer-v1` vs `resumable-upload-v1`）与流式源快照；**保留 `peer-transport.ts:1628-1658` 对 `legacy-file-transfer-v1` 显式 `transfer resume` 的同协议恢复路径与原回执查询**，仅严禁跨协议混用或补发到 `/v1/uploads`。

---

## 6. 各模块改造与向后兼容清单

### 6.1 `packages/protocol`

- 新增 `packages/protocol/src/relay-transport.ts`：三模式类型、规范化 TLV（含四字段 `targetBytes`、排序 `canonicalCaps`、32B DER `fingerprintBytes`）、Ed25519 房间派生、单次哈希签名与双向密钥确认、27B AAD 外层封包与 `0x01..0x0A` 内层帧编解码、共用精确路由白名单定义、`RelayHostPresence` 与 `/relay-host` Schema、统一错误码与跨语言黄金向量。
- 扩展 `packages/protocol/src/host-local-admin.ts`：新增可选能力 `relay-config:v1`（`getRelayConfig` / `setRelayConfig` / `getRelayStatus`）。

### 6.2 `apps/relay-gateway`

- 独立包：`src/index.ts`、`src/room-registry.ts`（一次性 `challenge` 原子双证注册）、`src/tunnel-router.ts`（逐隧道信用 + WRR + 控制预留 + 全局上限）、`src/stun-server.ts`（基础 Binding + 短包不回默认模式 / 可选兼容模式）、`Dockerfile`、`docker-compose.yml`、Caddy/Nginx 模板。

### 6.3 `apps/host-agent`

- 新增 `host-identity-tls.ts`、`relay-config.ts`、`relay-connector.ts`、`relay-http-bridge.ts`、`p2p-responder.ts`；
- `direct-discovery.ts` 增加 `setBonjourEnabled(boolean)`；`resumable-uploads.ts` 增加 `UPLOAD_BUSY`；
- `runtime-server.ts` 抽离共用精确路由表 `dispatchTransportRequest`、新增 `GET /relay-host`、全选定只读出口后置投影 `ETag`（`private, no-cache`）与 `trackDeviceChannel` 联动；
- `packages/codex-adapter/src/runtime-session.ts` 改造 `poll(coalesceMs)` 为可被紧急事件/`AbortSignal` 立即唤醒；
- `local-admin-ipc.ts:316-342` 升级为 `async` 并在 `await` 前锁定已收请求状态，回执区分 `persistedRevision` 与 `connectionState`；
- `<hostStateDir>/relay-config-v1.json` 成为 Host 权威源且**严禁裸存明文房间口令/令牌**（经受保护密钥封装），立即加入 `packages/service-runtime/src/host-lifecycle.ts` 的 `PROTECTED_AUTHORITATIVE_STATE_FILES`。

### 6.4 `packages/service-runtime`（固定共享 Vault Key、CAS 对账、完整键隔离与 CLI）

- **固定独立共享 Vault Key（保护桌面旧库、禁坏键重生、全盘无裸凭据）**：
  - 固定路径 **`~/.config/agent-hub/network-vault-v1.key`**（`0600` POSIX + Windows DACL，排他 `wx` 原子首次创建），保护 `~/.config/agent-hub/network-config-v1.json`、`<hostStateDir>/relay-config-v1.json` 与提交事务日志 `network-config-tx-v1.json` 中的敏感凭据（**Host 配置与事务日志均不得裸存明文凭据**）；
  - 不触碰桌面既有 `userData/manager-state/.local-vault.key` 与旧库；若存在既有密文但 `network-vault-v1.key` 丢失、损坏或权限异常，**严格拒绝重建与写入并报错**。
- **双文件同版 CAS 与崩溃对账**：
  - Host `relay-config-v1.json` 与客户端 `network-config-v1.json` 共用单调 `configRevision`（CAS `expectedRevision`）与脱敏提交日志 `network-config-tx-v1.json`；切换房间前先失效旧 `roomId` 代次（旧代禁止重连），启动时自动对账任一文件写后崩溃残留。
- **完整键隔离（全面修复 `peer-registry.ts` 与 `service-controller.ts` 裸 `hostId` 缺陷）**：
  - 在 `UnifiedPeerEntry`、`StoredPeerRecord`、`PeerComputerDto` 新增独立可选 `relayRoute?: { relayUrl, roomId, configRevision, lastVerifiedAt?, lastTransportUsed?, active }`，**绝不写入既有 `UnifiedPeerRoute[]`**；
  - 覆盖 `peer-registry.ts:341-365,383,427-446,478,553-561,590-597` 与 `service-controller.ts:886,954-1027`：
    1. 精确 `peerId`（完整 `machineRuntimeTargetKey(target)`）优先；仅传裸 `hostId` 且存在多目标匹配时直接拒绝报 `AMBIGUOUS_PEER_SELECTOR`，不再静默选首条或回退串凭据；
    2. 落盘证书文件按 **`trustedFingerprint`**（而非裸 `hostId`）命名隔离，删除节点前核查 Pin 引用计数，无引用才删证书；
    3. 节点删除仅按完整 `peerId` 键；`relayRoute` 合并核对 `roomId` 与 `configRevision`，禁时间戳复活；
    4. **`peer-transport.ts:356-359` 先按当前 `networkMode` 选路再判无可用路由**，完整支持无直连 `routes` 但含有效 `relayRoute` 的纯中继节点。
- **`agent-hub` CLI 兼容扩展**：
  - 网络模式临时覆写参数命名为 **`--network-mode direct|relay|hybrid`**（避开 `codex send --mode` 冲突）；新增 `agent-hub network status`、`agent-hub relay discover`；在 `collectKnownSecrets()` 登记 `roomSecret` 与 `relayAccessToken`。

### 6.5 `apps/host-desktop`（Phase 2）

- 改造 `service-controller.ts:886,954-1027` 完整兼容纯中继节点与精确键合并；
- 「本机服务」页新增三模式切换、高熵房间接入码生成/防钓鱼导入（二次确认目标域名与房间 ID 摘要，强制 `https://`、禁 `userinfo`/重定向/私网回环）与实时通道诊断；`redaction.ts` 增加 `ahrelay://` 与中继凭据脱敏规则；
- 「发现」页融合展示局域网与中继房间在线列表，复用 `HostDetailDrawer`、`PairingModal`（强制带外指纹核验）与 `AuthorizationPage`。

### 6.6 `apps/ios` & `apps/android`（Phase 3）

- 新增三模式设置、扫码导入 `ahrelay://`（二次确认）、`/relay-host` 无地址描述符解析、遵循共同向量的 `RelayE2eeTransport`（必选 `gzip` 基线）与 L3a/L3b 升级，结果回填项目唯一功能清单。

---

## 7. 运维安全基线与理论流量预估（待 Phase 1 实测标定）

### 7.1 服务端默认安全基线

- 生产强制 HTTPS/WSS（TLS 1.2+），`RELAY_ACCESS_TOKEN` 仅允许 Upgrade `Authorization: Bearer` 头；
- 默认限流：单 IP 建连限速、单 `roomId` ≤ 64 Host / 128 Client、单 `clientConnId` `tunnel_open` ≤ 5 次/10s 且并发 ≤ 4、单会话 ≤ 32 流、单帧含 10B 头 ≤ 64 KiB、单隧道发送信用 ≤ 1 MiB（溢出/满载 > 15s 仅关慢隧道）、基础 STUN 默认丢弃短于统一保守阈值（44 B）的短包（可选兼容模式明示 ≤ 2.2× 放大上限并叠加单 IP ≤ 10 req/s）。

### 7.2 理论流量估算（预估值，须以 Phase 1 实测标定）

| 场景                                 | 应用层载荷估算（L1 省流中继） | 线速总流量估算（含 TLS/TCP/WS 头、探测与回落开销） | 启用 L3 P2P 直连后中继线速估算                    |
| ------------------------------------ | ----------------------------- | -------------------------------------------------- | ------------------------------------------------- |
| 单台电脑 24h 待机在线（25–30s 心跳） | ~80–120 KB / 天               | ~250–450 KB / 天（约 **8–14 MB/月**，待测）        | ~250–450 KB / 天（待机不建 P2P）                  |
| 重度文字对话 + Diff + 切页刷新       | ~3–10 MB / 天                 | ~4–13 MB / 天（含重连探测，待测）                  | 仅信令/心跳约 **< 500 KB / 天**（打不通回落中继） |
| 跨网互传 200 MB 大文件               | ~201 MB（分块续传）           | ~210–218 MB（含帧头/TCP/重传，待测）               | 仅信令约 **< 10 KB**，200 MB 走 P2P 满速直传      |

---

## 8. 分期实施计划与验收门槛

### Phase 1：独立中继服务 + 协议 + Host Agent + CLI

1. `packages/protocol`：实现 `relay-transport.ts`、跨语言黄金向量（TLV/四字段 `targetBytes`/排序 `canonicalCaps`/32B DER 指纹/27B AAD+16B GCM 标签外层封包/Ed25519/RSA-PSS/ECDSA-P256/HKDF/双向密钥确认）、共用精确路由白名单、`host-local-admin` `relay-config:v1`；
2. `apps/relay-gateway`：一次性 `challenge` 原子双证注册、无状态 Ed25519 房间准入、逐隧道信用 + WRR 防 HOL 阻塞路由、基础 STUN 防放大、Docker/反代模板；
3. `apps/host-agent`：`host-identity-tls.ts`（含成对自定义路径与残缺拒绝）、`dispatchTransportRequest`、`/relay-host`、`TUNNEL_AUTH`、流式虚拟 HTTP 桥（含取消流欠额结清）、选定只读 `ETag`（`private, no-cache`）、可唤醒 `poll(coalesceMs)`、`UPLOAD_BUSY`、`local-admin-ipc` 异步锁序；
4. `packages/service-runtime`：固定独立 `network-vault-v1.key`（禁坏键重建、无裸凭据）、CAS 双文件崩溃对账、写 HTTP 前预校验 Pin（错 Pin 零字节 HTTP）、独立 `relayRoute` 与完整目标/Pin 隔离、`ResumableUploads` 迁移与 `uploading`/`verifying` 对账状态机、`agent-hub` `--network-mode`。

- **Phase 1 必测验收门槛（核心放行）**：
  - 局域网/Tailscale 全量回归（`direct` 模式零外连、旧版 `peers-v2.json` 零误报 `TLS_CERT_CHANGED`、桌面旧库零受影响）；
  - 首配与路由安全测试：未带外核验指纹前严禁发凭据；中继内 `/host` 与 `/discovery/peers` 拒 `404`、`/v1/private-connections/*` 拒 `403`、`/relay-host` 零内网地址、纯 `relay` 模式拓扑接口 `403`、Master Host Key 不可直登中继隧道；**对共用「方法 + 规范路径」白名单与 `runtime-server.ts` / `antigravity/routes.ts` / `notification-recovery-routes.ts` 执行双向差集验收**；
  - 密码学、流控与防滥用测试：房间跨房不可见/不可路由、一次性 `challenge` 防重放、**两端一致的缺公钥 / 错房间锚定 / 错角色签名拒绝且绝不入表向量**、Host 原子双证核验、`HALF_OPEN` 10s 超时与合计量额、缺帧 `seq` 即断、签名前总限流、`/connection/claim` 按次限流、慢隧道溢出不阻塞同 Host 健康隧道、**连续多次满窗流取消后同隧道健康流仍可正常读取**、压缩炸弹按精准路由上限拦截（含 Antigravity 16,384 B 与附件 20 MiB 禁压）、STUN 严格模式短包拒回且标准客户端正常回落；
  - 存储与崩溃恢复测试：已有密文但密钥丢失/损坏时拒绝重建；Host/客户端任一文件写后崩溃可对账恢复；旧房间代次不得重连；同 Host 多目标裸 `hostId` 拒绝歧义、按 Pin 隔离证书与删除不误删；
  - L3a 写前核 Pin 与 SSRF 拦截测试（**验证错 Pin 时 HTTP 写出 0 字节**、无凭据首探、回环/APIPA/域名/非本机子网/未知端口全拒）；
  - `ResumableUploads` 断连切通道（`uploading` + `UPLOAD_BUSY` 退避、`verifying` 经 `GET /v1/file-transfers` 幂等对账、**超过 20 MiB 的旧协议同 ID 显式续传**且禁跨协议补发）、**逐类写操作（回复/桌面创建/桌面打开/项目创建/分支/普通创建）断连仅查原操作回执、零写重放**；撤销设备覆盖建连中与已建连中继隧道；L3b 禁用时验证 `P2P_SIGNAL` 不可协商。
- **L3b P2P 独立启用门禁（不达标则自动禁用 L3b、延期独立迭代，不阻塞 Phase 1/2）**：
  - `200 MB 文件 + 5% 丢包 / 80ms 抖动` 下分别实测：进程总 RSS、相对空闲基线 RSS 增量 `< 64 MiB`、SCTP RFC 8841 §6 切块与小上限回落、无死锁、libwebrtc 互通、强制断链回落中继续传、以及 **P2P 设备撤销（含建连中）毫秒级断开**。

### Phase 2：桌面管理器（`apps/host-desktop`）三模式与跨网协作打通

- 三模式切换、高熵房间接入码生成/防钓鱼导入、纯中继无直连地址节点兼容、发现页融合与带外指纹核验配对；macOS/Windows 实机由 Codex 执行可视化与交互验收 + 异网双机实测。

### Phase 3：移动端（`apps/ios` & `apps/android`）接入

- 遵循共同向量实现两端 `RelayE2eeTransport`、`/relay-host` 解析与 L3a/L3b 升级，蜂窝网络真机验收结果回填唯一功能清单。

---

## 9. 方案评审记录

### 第一轮独立评审（Antigravity High 推理子代理，2026-12-13）

- **评审模型**：本会话继承之高推理模型（Gemini 4 Neon High；本地未安装独立 Claude/Carbon CLI）。
- **初审结果**：检出 5 项 P0、5 项 P1、3 项 P2，已在第一版修订候选（SHA-256 `7c3ec9def6e233b621d00b6e7a138a21a5ceb4368e38b05e3841b45d3a223325`）全部修订。

### 第二轮独立终审（本机 Codex `GPT-6.3-Astra` / `ultra`，2026-12-13）

- **初审回执**：`threadId: 01a26b27-8d2d-78f3-8deb-4e1fc691539b`，`turn_context` 实核 `gpt-6.3-astra / ultra`，文档 SHA-256 `7c3ec9def6e233b621d00b6e7a138a21a5ceb4368e38b05e3841b45d3a223325`，检出 2 项 P0、8 项 P1、2 项 P2。
- **二次复核回执**（文档 SHA-256 `f2560e2e54f627fe0a972504cf732337fb6b488931797339c8b568deb0508609`）：**P0 全部清零（1、2 已关闭）**，P1 4、8 已关闭，尚余 6 项 P1（3、5、6、7、9、10）与 2 项 P2（11、12）。
- **本版终修逐项闭环**：
  - `P1-3`：Host 改单条 `host_register` 原子双证提交并同次销毁 `challenge`；`HALF_OPEN`（10s 超时）与 `UNAUTHENTICATED` 合并计入 ≤ 4 并发；锁定四字段 TLV `targetBytes`、排序 `canonicalCaps`、32B DER `fingerprintBytes` 与 27B AAD + 16B GCM 标签外层二进制封包（§3.2、§3.4、§4.2）；
  - `P1-5`：废弃通配符，建立共用精确「方法 + 规范路径」静态表（补齐 `GET/POST /v1/antigravity`、`/v1/desktop/creation-receipts`、`open-status`、`creation-status`、`creation-attachments`、`subagents/history`、附件 `HEAD`/`DELETE` 及精确管理路由拒绝策略）；删除未认证 P2P 分支，明确 P2P 仅在 `AUTH + P2P_BIND` 后开放（§4.4）；
  - `P1-6`：明确控制帧不占数据窗、按解压后字节预扣、取消/超限/迟到帧一次性结清会话欠额防 2 MiB 会话窗耗尽；按真实操作键（含 `/v1/replies` 的 `clientMessageId` 与无回执动作状态对账）恢复（§4.3、§5.2.3）；
  - `P1-7`：阶段名修正为真实值 `uploading`，明确 `completed`/`cancelled` 收敛；`verifying` 经同目标同 ID 查询 `GET /v1/file-transfers` 触发幂等 `reconcile` 对账，禁止盲补 `complete`；保留 `legacy-file-transfer-v1` 既有同协议显式 `resume`（§5.2.3）；
  - `P1-9`：覆盖 `peer-registry.ts`（含首匹配、按 Pin 隔离证书文件与引用计数删除、按完整键删节点）与 `service-controller.ts` 合并；`peer-transport.ts` 先按 `networkMode` 选路再判无可用路由（§6.4）；
  - `P1-10`：补齐 SCTP RFC 8841 §6 双向 `max-message-size` 切块与过小回落；P2P 撤销实测归入 L3b 启用门禁，禁用时验 `P2P_SIGNAL` 不可协商（§5.2.2、§8）；
  - `P2-11` / `P2-12`：补全 `ETag` 缓存键（含方法/路径/表示变体/权限失效清理）及选定 GET 改 `Cache-Control: private, no-cache`（RFC 9111 §5.2.2.5），补齐 `POST /v1/uploads` 8192 B 上限与 20 MiB 二进制附件禁压；STUN 改基础 Binding 短包不回默认模式 + 可选兼容模式并修正 RFC 8489 引用（§3.3、§5.1）。
- **三次复核回执**（文档 SHA-256 `3bc21645ad73249631ad5b3e7e843bb7ee1c5b4133942d104c57527646ba7b03`）：**P0=0，8 项已关闭（1、2、4、7、8、9、10、12）**，尚余 3 项 P1（3、5、6）与 1 项 P2（11）。
- **本版四项精修**：
  - `P1-3`：统一 `client_admit` 与 `host_register` 必填 `roomId`、`roomAdmitPub[32B]`、`timestampMs`、`roomAdmitSig`，按 WS 入口路径固定 `client`/`host` 角色并重算 `roomId` 锚定校验；Host 同包另交 `target`/`certPem`/`identityProof`，增补两端一致的缺公钥/错房间/错角色拒绝向量（§3.2、§8）；
  - `P1-5`：精确白名单补入 `GET /v1/threads/fork` 及全展开 `notification-recovery-routes.ts:56-99` 四项路由，移除不存在的 `POST /v1/desktop/suggestion-observations`、`HEAD /v1/antigravity/attachments`、`DELETE /v1/antigravity/attachments/resolve`，增补方法+路径双向差集验收（§4.4、§8）；
  - `P1-6`：明确发送端同样按未压缩字节扣减数据窗；精确拆清桌面创建（`creation-receipts` / `creations`，不误用 `creation-status`）、桌面打开（`open-status`）、项目创建（`projects/creations`）、分支（`GET /v1/threads/fork`）、普通 `POST /v1/threads`（保留未知）与回复（`replies/status` + `clientMessageId`）的真实回执对账路径（§4.3、§5.2.3、§8）；
  - `P2-11`：从 20 MiB 固定上限移除 `POST /v1/file-transfers/content`（禁压，按原清单与 `catalog.maxFileBytes` 流式校验，增补 >20 MiB 旧协议同 ID 显式续传验收），并补齐 Antigravity 16,384 B JSON POST 与 20 MiB 附件禁压上限；同步将 STUN 44 B 校准为统一保守阈值（§3.3、§5.1、§8）。
- **最终终审签核**（2026-12-13，回执 `operationId: 10596da8-556e-406f-af56-16879d35ccfb`）：Codex `turn_context` 核实 `gpt-6.3-astra / ultra`，复核定稿正文 SHA-256 `d1f4177c82efd723d1f32b3bd520aadbd018b074699ccc1fe29f813834727a55`（除本行签核记录与页首定稿态外正文字节完全一致），确认 **`P0=0 / P1=0 / P2=0`，通过定稿，可启动 Phase 1**；§8 各项须在实施后实测验收，L3b 独立门禁通过前保持禁用。
