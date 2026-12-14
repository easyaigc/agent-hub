import CryptoKit
import Foundation
import MobileCore
import Security
import zlib

// MARK: - Protocol Constants (backed by MobileCore.RelayProtocolCore)

enum RelayProtocolConstants {
  static let version: UInt8 = UInt8(RelayProtocolCore.shared.VERSION)
  static let frameHeaderBytes = Int(RelayProtocolCore.shared.FRAME_HEADER_BYTES)
  static let outerAadBytes = Int(RelayProtocolCore.shared.OUTER_AAD_BYTES)
  static let gcmTagBytes = Int(RelayProtocolCore.shared.GCM_TAG_BYTES)
  static let maxInnerFrameBytes = Int(RelayProtocolCore.shared.MAX_INNER_FRAME_BYTES)
  static let maxInnerPayloadBytes = Int(RelayProtocolCore.shared.MAX_INNER_PAYLOAD_BYTES)
  static let sessionWindowBytes = Int(RelayProtocolCore.shared.SESSION_WINDOW_BYTES)
  static let streamWindowBytes = Int(RelayProtocolCore.shared.STREAM_WINDOW_BYTES)
  static let maxTunnelSeq = UInt64(RelayProtocolCore.shared.MAX_TUNNEL_SEQ)
  static let maxResponseJsonBytes = Int(RelayProtocolCore.shared.MAX_RESPONSE_JSON_BYTES)
  static let minRoomSecretBytes = Int(RelayProtocolCore.shared.MIN_ROOM_SECRET_BYTES)
  static let maxRoomSecretBytes = Int(RelayProtocolCore.shared.MAX_ROOM_SECRET_BYTES)
  static let timestampSkewMs = RelayProtocolCore.shared.TIMESTAMP_SKEW_MS
}

enum RelayNetworkMode: String, Codable, CaseIterable, Sendable {
  case direct
  case hybrid
  case relay

  var title: String {
    switch self {
    case .direct: return L10n.tr("仅直连")
    case .hybrid: return L10n.tr("混合模式")
    case .relay: return L10n.tr("纯中继")
    }
  }

  var subtitle: String {
    switch self {
    case .direct: return L10n.tr("仅通过局域网或 Tailscale 直连电脑")
    case .hybrid: return L10n.tr("优先局域网/Tailscale 直连，不通时自动经中继 E2EE 连接")
    case .relay: return L10n.tr("所有请求均经中继服务端到端加密转发，不依赖同一局域网")
    }
  }
}

enum RelayDirection: UInt8, Sendable {
  case c2h = 0x01
  case h2c = 0x02
}

enum RelayInnerFrameType: UInt8, Sendable {
  case httpReqHead = 0x01
  case httpReqBody = 0x02
  case httpResHead = 0x03
  case httpResBody = 0x04
  case streamWindow = 0x05
  case streamAbort = 0x06
  case p2pSignal = 0x07
  case pingPong = 0x08
  case tunnelAuth = 0x09
  case tunnelFinished = 0x0a
}

enum RelayFrameFlags {
  static let none: UInt8 = 0x00
  static let endStream: UInt8 = 0x01
  static let compressedGzip: UInt8 = 0x02
  static let compressedZstd: UInt8 = 0x04
  static let pong: UInt8 = 0x08
}

// MARK: - Wire Models

struct RelayMachineTarget: Codable, Equatable, Hashable, Sendable {
  var agentId: String
  var hostId: String
  var workspaceId: String
  var runtimeId: String

  var agentRuntimeTarget: AgentRuntimeTarget {
    AgentRuntimeTarget(agentId: agentId, hostId: hostId, workspaceId: workspaceId, runtimeId: runtimeId)
  }

  init(agentId: String, hostId: String, workspaceId: String, runtimeId: String) {
    self.agentId = agentId
    self.hostId = hostId
    self.workspaceId = workspaceId
    self.runtimeId = runtimeId
  }

  init(_ target: AgentRuntimeTarget) {
    self.agentId = target.agentId
    self.hostId = target.hostId
    self.workspaceId = target.workspaceId
    self.runtimeId = target.runtimeId
  }

  var machineKey: String {
    "\(agentId)|\(hostId)|\(workspaceId)|\(runtimeId)"
  }
}

struct RelayHostPresence: Codable, Equatable, Identifiable, Sendable {
  var id: String { hostId }
  var hostId: String
  var target: RelayMachineTarget
  var displayName: String
  var platform: String
  var fingerprint: String
  var supportsAntigravity: Bool
  var protocolVersion: Int
  var connectionEpoch: Int
  var onlineSince: String
}

struct RelayHostDescriptor: Codable, Equatable, Sendable {
  var version: Int
  var agentId: String
  var name: String
  var platform: String
  var target: RelayMachineTarget
  var fingerprint: String
  var connectionMode: String
  var supportsAntigravity: Bool
}

struct RelayPeerRoute: Codable, Equatable, Sendable {
  var relayUrl: String
  var roomId: String
  var configRevision: Int
  var lastVerifiedAt: String? = nil
  var lastTransportUsed: String? = nil
  var active: Bool = true
}

struct RelayInviteConfig: Equatable, Sendable {
  var relayUrl: String
  var roomSecret: String
  var accessToken: String?
}

struct RelayInnerFrame: Equatable, Sendable {
  var frameType: RelayInnerFrameType
  var flags: UInt8
  var streamId: UInt32
  var payload: Data
}

struct RelayUnpackedOuterFrame: Equatable, Sendable {
  var version: UInt8
  var relayTunnelId16: Data
  var direction: RelayDirection
  var seq: UInt64
  var flags: UInt8
  var aad27: Data
  var ciphertext: Data
  var authTag16: Data
}

enum RelayError: LocalizedError, Sendable {
  case invalidOrigin(String)
  case invalidRoomSecret(String)
  case invalidInviteUri(String)
  case unreachable(String)
  case authFailed(String)
  case peerOffline(String)
  case handshakeFailed(String)
  case certChanged
  case targetMismatch
  case seqDiscontinuity
  case aeadFailed
  case seqExhausted
  case tunnelClosed(String)
  case streamAborted(String, dispatched: Bool)
  case operationOutcomeUnknown(String)
  case bodyTooLarge
  case protocolError(String)
  case fingerprintNotConfirmed

  var code: String {
    switch self {
    case .invalidOrigin: return "INVALID_RELAY_ORIGIN"
    case .invalidRoomSecret: return "RELAY_ROOM_REQUIRED"
    case .invalidInviteUri: return "INVALID_RELAY_INVITE"
    case .unreachable: return "RELAY_UNREACHABLE"
    case .authFailed: return "RELAY_AUTH_FAILED"
    case .peerOffline: return "RELAY_PEER_OFFLINE"
    case .handshakeFailed: return "RELAY_HANDSHAKE_FAILED"
    case .certChanged: return "TLS_CERT_CHANGED"
    case .targetMismatch: return "TARGET_MISMATCH"
    case .seqDiscontinuity: return "RELAY_SEQ_DISCONTINUITY"
    case .aeadFailed: return "RELAY_AEAD_AUTH_FAILED"
    case .seqExhausted: return "RELAY_TUNNEL_SEQ_EXHAUSTED"
    case .tunnelClosed: return "RELAY_TUNNEL_CLOSED"
    case .streamAborted(let reason, _): return reason
    case .operationOutcomeUnknown: return "OPERATION_OUTCOME_UNKNOWN"
    case .bodyTooLarge: return "BODY_TOO_LARGE"
    case .protocolError: return "PROTOCOL_ERROR"
    case .fingerprintNotConfirmed: return "FINGERPRINT_NOT_CONFIRMED"
    }
  }

  var errorDescription: String? {
    switch self {
    case .invalidOrigin(let msg): return msg
    case .invalidRoomSecret(let msg): return msg
    case .invalidInviteUri(let msg): return msg
    case .unreachable(let msg): return L10n.tr("无法连接中继服务：\(msg)")
    case .authFailed(let msg): return L10n.tr("中继认证失败：\(msg)")
    case .peerOffline(let msg): return L10n.tr("目标电脑当前不在线：\(msg)")
    case .handshakeFailed(let msg): return L10n.tr("端到端加密握手失败：\(msg)")
    case .certChanged: return L10n.tr("已配对电脑的证书指纹已变化，已停止连接以保护安全。请核对后重新配对。")
    case .targetMismatch: return L10n.tr("电脑运行时身份不匹配，已停止连接。")
    case .seqDiscontinuity: return L10n.tr("加密隧道序号异常，已断开重连。")
    case .aeadFailed: return L10n.tr("端到端密文校验失败，已断开连接。")
    case .seqExhausted: return L10n.tr("加密隧道达到密钥轮换上限，正在重新建立隧道。")
    case .tunnelClosed(let msg): return L10n.tr("中继隧道已断开：\(msg)")
    case .streamAborted(let reason, _): return L10n.tr("中继请求中止（\(reason)）")
    case .operationOutcomeUnknown(let msg): return L10n.tr("请求已发出但连接中断，结果未知（\(msg)），请查询原操作状态而非重发。")
    case .bodyTooLarge: return L10n.tr("响应内容超过安全上限。")
    case .protocolError(let msg): return L10n.tr("中继协议错误：\(msg)")
    case .fingerprintNotConfirmed: return L10n.tr("首次经中继配对前，请先与电脑端核对并确认证书指纹。")
    }
  }
}

// MARK: - Canonical Encoding, TLV, Invite URI

enum RelayCodec {
  private static func kotlinBytes(_ data: Data) -> KotlinByteArray {
    let arr = KotlinByteArray(size: Int32(data.count))
    data.withUnsafeBytes { raw in
      guard let base = raw.bindMemory(to: Int8.self).baseAddress else { return }
      for i in 0..<data.count { arr.set(index: Int32(i), value: base[i]) }
    }
    return arr
  }

  private static func swiftData(_ bytes: KotlinByteArray) -> Data {
    let count = Int(bytes.size)
    var out = Data(count: count)
    out.withUnsafeMutableBytes { raw in
      guard let base = raw.bindMemory(to: Int8.self).baseAddress else { return }
      for i in 0..<count { base[i] = bytes.get(index: Int32(i)) }
    }
    return out
  }

  static func uint32be(_ value: UInt32) -> Data {
    swiftData(RelayProtocolCore.shared.uint32be(value: Int64(value)))
  }

  static func uint64be(_ value: UInt64) -> Data {
    swiftData(RelayProtocolCore.shared.uint64be(value: Int64(bitPattern: value)))
  }

  static func readUInt32BE(_ data: Data, at offset: Int) -> UInt32 {
    let base = data.startIndex + offset
    return (UInt32(data[base]) << 24)
      | (UInt32(data[base + 1]) << 16)
      | (UInt32(data[base + 2]) << 8)
      | UInt32(data[base + 3])
  }

  static func readUInt64BE(_ data: Data, at offset: Int) -> UInt64 {
    let base = data.startIndex + offset
    var value: UInt64 = 0
    for i in 0..<8 {
      value = (value << 8) | UInt64(data[base + i])
    }
    return value
  }

  static func encodeTlv(_ fields: [Data]) -> Data {
    swiftData(RelayProtocolCore.shared.encodeTlv(fields: fields.map(kotlinBytes)))
  }

  static func encodeTlvStringsAndData(_ items: [Any]) -> Data {
    var fields: [Data] = []
    fields.reserveCapacity(items.count)
    for item in items {
      if let d = item as? Data {
        fields.append(d)
      } else if let s = item as? String {
        fields.append(Data(s.utf8))
      }
    }
    return encodeTlv(fields)
  }

  static func hexToFixedBytes(_ hex: String, expectedBytes: Int) throws -> Data {
    guard let decoded = RelayProtocolCore.shared.hexToFixedBytes(hex: hex, expectedBytes: Int32(expectedBytes)) else {
      throw RelayError.protocolError("Expected lowercase hex")
    }
    return swiftData(decoded)
  }

  static func bytesToHexLower(_ data: Data) -> String {
    RelayProtocolCore.shared.bytesToHexLower(bytes: kotlinBytes(data))
  }

  static func base64UrlEncode(_ data: Data) -> String {
    RelayProtocolCore.shared.base64UrlEncode(bytes: kotlinBytes(data))
  }

  static func base64UrlDecode(_ value: String, expectedBytes: Int? = nil) -> Data? {
    guard let decoded = RelayProtocolCore.shared.base64UrlDecode(
      value: value,
      expectedBytes: expectedBytes.map { KotlinInt(int: Int32($0)) }
    ) else { return nil }
    return swiftData(decoded)
  }

  static func isPrivateOrLoopbackHost(_ hostname: String) -> Bool {
    RelayProtocolCore.shared.isPrivateOrLoopbackHost(hostname: hostname)
  }

  static func isLoopbackHost(_ hostname: String) -> Bool {
    RelayProtocolCore.shared.isLoopbackHost(hostname: hostname)
  }

  static func canonicalRelayOrigin(
    _ rawUrl: String,
    allowLoopbackHttp: Bool = false,
    allowPrivateHttps: Bool = false
  ) throws -> String {
    let outcome = RelayProtocolCore.shared.canonicalRelayOrigin(
      rawUrl: rawUrl, allowLoopbackHttp: allowLoopbackHttp, allowPrivateHttps: allowPrivateHttps)
    if let origin = outcome.value { return origin }
    throw RelayError.invalidOrigin(L10n.tr(LocalizedText(stringLiteral: outcome.errorMessage ?? "无效的中继地址")))
  }

  static func relayOriginToWsUrl(_ canonicalOrigin: String, path: String = "/relay/v1/client") throws -> URL {
    let outcome = RelayProtocolCore.shared.relayOriginToWsUrl(canonicalOrigin: canonicalOrigin, path: path)
    guard let wsString = outcome.value, let url = URL(string: wsString) else {
      throw RelayError.invalidOrigin(L10n.tr(LocalizedText(stringLiteral: outcome.errorMessage ?? "无效的中继地址")))
    }
    return url
  }

  static func assertStrongRoomSecret(_ secret: String) throws -> String {
    let outcome = RelayProtocolCore.shared.validateRoomSecret(secret: secret)
    if let valid = outcome.value { return valid }
    throw RelayError.invalidRoomSecret(L10n.tr(LocalizedText(stringLiteral: outcome.errorMessage ?? "房间口令无效")))
  }

  static func generateStrongRoomSecret() -> String {
    var bytes = [UInt8](repeating: 0, count: 24)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return base64UrlEncode(Data(bytes))
  }

  static func formatRelayInviteUri(
    relayUrl: String,
    roomSecret: String,
    accessToken: String? = nil,
    allowLoopbackHttp: Bool = false,
    allowPrivateHttps: Bool = false
  ) throws -> String {
    let outcome = RelayProtocolCore.shared.formatRelayInviteUri(
      relayUrl: relayUrl,
      roomSecret: roomSecret,
      accessToken: accessToken,
      allowLoopbackHttp: allowLoopbackHttp,
      allowPrivateHttps: allowPrivateHttps)
    if let uri = outcome.value { return uri }
    switch outcome.errorCode {
    case "INVALID_RELAY_ORIGIN":
      throw RelayError.invalidOrigin(L10n.tr(LocalizedText(stringLiteral: outcome.errorMessage ?? "无效的中继地址")))
    case "RELAY_ROOM_REQUIRED":
      throw RelayError.invalidRoomSecret(L10n.tr(LocalizedText(stringLiteral: outcome.errorMessage ?? "房间口令无效")))
    default:
      throw RelayError.invalidInviteUri(L10n.tr(LocalizedText(stringLiteral: outcome.errorMessage ?? "中继邀请链接无效")))
    }
  }

  static func parseRelayInviteUri(
    _ uri: String,
    allowLoopbackHttp: Bool = false,
    allowPrivateHttps: Bool = false
  ) throws -> RelayInviteConfig {
    let parsed = RelayProtocolCore.shared.parseRelayInviteUri(
      uri: uri, allowLoopbackHttp: allowLoopbackHttp, allowPrivateHttps: allowPrivateHttps)
    guard let origin = parsed.relayUrl, let secret = parsed.roomSecret else {
      let msg = L10n.tr(LocalizedText(stringLiteral: parsed.errorMessage ?? "无效的中继邀请链接"))
      switch parsed.errorCode {
      case "INVALID_RELAY_ORIGIN": throw RelayError.invalidOrigin(msg)
      case "RELAY_ROOM_REQUIRED": throw RelayError.invalidRoomSecret(msg)
      default: throw RelayError.invalidInviteUri(msg)
      }
    }
    return RelayInviteConfig(relayUrl: origin, roomSecret: secret, accessToken: parsed.accessToken)
  }

  static func encodeRelayTargetBytes(_ target: RelayMachineTarget) -> Data {
    swiftData(RelayProtocolCore.shared.encodeRelayTargetBytes(
      agentId: target.agentId, hostId: target.hostId,
      workspaceId: target.workspaceId, runtimeId: target.runtimeId))
  }

  static func encodeCanonicalCaps(_ caps: [String]) -> Data {
    swiftData(RelayProtocolCore.shared.encodeCanonicalCaps(caps: caps))
  }

  static func buildRoomIdInput(canonicalOrigin: String, roomAdmitPub32: Data) throws -> Data {
    guard roomAdmitPub32.count == 32 else { throw RelayError.protocolError("roomAdmitPub must be 32B") }
    return swiftData(RelayProtocolCore.shared.buildRoomIdInput(
      canonicalOrigin: canonicalOrigin, roomAdmitPub32: kotlinBytes(roomAdmitPub32)))
  }

  static func buildRoomAdmitSignInput(
    challenge32: Data,
    wsConnId16: Data,
    canonicalOrigin: String,
    roomId: String,
    role: String,
    timestampMs: Int64
  ) throws -> Data {
    guard challenge32.count == 32, wsConnId16.count == 16 else {
      throw RelayError.protocolError("Invalid challenge/wsConnId length")
    }
    return swiftData(RelayProtocolCore.shared.buildRoomAdmitSignInput(
      challenge32: kotlinBytes(challenge32),
      wsConnId16: kotlinBytes(wsConnId16),
      canonicalOrigin: canonicalOrigin,
      roomId: roomId,
      role: role,
      timestampMs: timestampMs))
  }

  static func buildTunnelTranscript(
    canonicalOrigin: String,
    roomId: String,
    target: RelayMachineTarget,
    relayTunnelId16: Data,
    clientEphPub32: Data,
    clientNonce16: Data,
    hostEphPub32: Data,
    hostNonce16: Data,
    hostCertFingerprintHex: String,
    clientCaps: [String],
    hostCaps: [String]
  ) throws -> Data {
    guard let transcript = RelayProtocolCore.shared.buildTunnelTranscript(
      canonicalOrigin: canonicalOrigin,
      roomId: roomId,
      agentId: target.agentId,
      hostId: target.hostId,
      workspaceId: target.workspaceId,
      runtimeId: target.runtimeId,
      relayTunnelId16: kotlinBytes(relayTunnelId16),
      clientEphPub32: kotlinBytes(clientEphPub32),
      clientNonce16: kotlinBytes(clientNonce16),
      hostEphPub32: kotlinBytes(hostEphPub32),
      hostNonce16: kotlinBytes(hostNonce16),
      hostCertFingerprintHex: hostCertFingerprintHex,
      clientCaps: clientCaps,
      hostCaps: hostCaps
    ) else {
      throw RelayError.protocolError("Invalid handshake field sizes")
    }
    return swiftData(transcript)
  }

  static func buildOuterFrameAad(
    relayTunnelId16: Data,
    direction: RelayDirection,
    seq: UInt64,
    flags: UInt8 = 0
  ) throws -> Data {
    guard relayTunnelId16.count == 16, seq >= 1 else {
      throw RelayError.protocolError("Invalid outer frame AAD fields")
    }
    return swiftData(RelayProtocolCore.shared.buildOuterFrameAad(
      relayTunnelId16: kotlinBytes(relayTunnelId16),
      directionCode: Int8(bitPattern: direction.rawValue),
      seq: Int64(bitPattern: seq),
      flags: Int32(flags)))
  }

  static func unpackOuterEncryptedFrame(_ packet: Data) throws -> RelayUnpackedOuterFrame {
    guard packet.count >= RelayProtocolConstants.outerAadBytes + RelayProtocolConstants.gcmTagBytes else {
      throw RelayError.protocolError("Outer frame too short")
    }
    let aad27 = Data(packet.prefix(RelayProtocolConstants.outerAadBytes))
    let version = aad27[0]
    guard version == RelayProtocolConstants.version else {
      throw RelayError.protocolError("Unsupported outer frame version \(version)")
    }
    guard let dir = RelayDirection(rawValue: aad27[17]) else {
      throw RelayError.protocolError("Invalid outer frame direction")
    }
    let seq = readUInt64BE(aad27, at: 18)
    guard seq >= 1 else { throw RelayError.protocolError("Outer frame seq must be >= 1") }
    let tagStart = packet.count - RelayProtocolConstants.gcmTagBytes
    return RelayUnpackedOuterFrame(
      version: version,
      relayTunnelId16: Data(aad27[1..<17]),
      direction: dir,
      seq: seq,
      flags: aad27[26],
      aad27: aad27,
      ciphertext: Data(packet[RelayProtocolConstants.outerAadBytes..<tagStart]),
      authTag16: Data(packet[tagStart...])
    )
  }

  static func encodeInnerFrame(_ frame: RelayInnerFrame) throws -> Data {
    guard frame.payload.count <= RelayProtocolConstants.maxInnerPayloadBytes else {
      throw RelayError.protocolError("Inner frame exceeds 64 KiB limit")
    }
    var out = Data(capacity: RelayProtocolConstants.frameHeaderBytes + frame.payload.count)
    out.append(frame.frameType.rawValue)
    out.append(frame.flags)
    out.append(uint32be(frame.streamId))
    out.append(uint32be(UInt32(frame.payload.count)))
    out.append(frame.payload)
    return out
  }

  static func decodeInnerFrame(_ bytes: Data) throws -> RelayInnerFrame {
    guard bytes.count >= RelayProtocolConstants.frameHeaderBytes,
          bytes.count <= RelayProtocolConstants.maxInnerFrameBytes else {
      throw RelayError.protocolError("Invalid inner frame size")
    }
    guard let frameType = RelayInnerFrameType(rawValue: bytes[bytes.startIndex]) else {
      throw RelayError.protocolError("Unknown inner frame type")
    }
    let flags = bytes[bytes.startIndex + 1]
    let streamId = readUInt32BE(bytes, at: 2)
    let payloadLen = Int(readUInt32BE(bytes, at: 6))
    guard RelayProtocolConstants.frameHeaderBytes + payloadLen == bytes.count else {
      throw RelayError.protocolError("Inner frame payload length mismatch")
    }
    let payload = Data(bytes[(bytes.startIndex + RelayProtocolConstants.frameHeaderBytes)...])
    return RelayInnerFrame(frameType: frameType, flags: flags, streamId: streamId, payload: payload)
  }
}

// MARK: - Cryptographic Primitives (Room Keys, X.509 DER, RSA-PSS / ECDSA-P256-P1363, X25519, AEAD)

struct DerivedRelayRoomKeys: Sendable {
  let roomAdmitPrivKey: Curve25519.Signing.PrivateKey
  let roomAdmitPub32: Data
  let roomId: String
  let roomE2eePsk32: Data
}

struct DerivedRelayTunnelKeys: Sendable {
  let transcript: Data
  let transcriptHash32: Data
  let c2hKey32: Data
  let c2hIv12: Data
  let h2cKey32: Data
  let h2cIv12: Data
  let hostFinished32: Data
  let clientFinished32: Data
}

enum RelayCrypto {
  static func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count {
      diff |= a[a.startIndex + i] ^ b[b.startIndex + i]
    }
    return diff == 0
  }

  static func randomBytes(_ count: Int) -> Data {
    var bytes = [UInt8](repeating: 0, count: count)
    _ = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
    return Data(bytes)
  }

  static func hkdfSha256(ikm: Data, salt: Data, info: Data, outputByteCount: Int) -> Data {
    let key = HKDF<SHA256>.deriveKey(
      inputKeyMaterial: SymmetricKey(data: ikm),
      salt: salt,
      info: info,
      outputByteCount: outputByteCount
    )
    return key.withUnsafeBytes { Data($0) }
  }

  static func hmacSha256(key: Data, message: Data) -> Data {
    let mac = HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: key))
    return Data(mac)
  }

  static func sha256(_ data: Data) -> Data {
    Data(SHA256.hash(data: data))
  }

  static func computeRoomId(canonicalOrigin: String, roomAdmitPub32: Data) throws -> String {
    let input = try RelayCodec.buildRoomIdInput(canonicalOrigin: canonicalOrigin, roomAdmitPub32: roomAdmitPub32)
    return RelayCodec.base64UrlEncode(sha256(input))
  }

  static func deriveRoomKeys(roomSecret: String, canonicalOrigin: String) throws -> DerivedRelayRoomKeys {
    let validated = try RelayCodec.assertStrongRoomSecret(roomSecret)
    let secretBytes = Data(validated.utf8)
    let seed = hkdfSha256(
      ikm: secretBytes,
      salt: Data(canonicalOrigin.utf8),
      info: Data("agent-hub-relay-room-admit-ed25519-v1".utf8),
      outputByteCount: 32
    )
    let privKey = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
    let pub32 = privKey.publicKey.rawRepresentation
    let roomId = try computeRoomId(canonicalOrigin: canonicalOrigin, roomAdmitPub32: pub32)
    let psk32 = hkdfSha256(
      ikm: secretBytes,
      salt: Data(roomId.utf8),
      info: Data("agent-hub-relay-room-e2ee-psk-v1".utf8),
      outputByteCount: 32
    )
    return DerivedRelayRoomKeys(
      roomAdmitPrivKey: privKey,
      roomAdmitPub32: pub32,
      roomId: roomId,
      roomE2eePsk32: psk32
    )
  }

  static func signRoomAdmission(
    keys: DerivedRelayRoomKeys,
    challenge32: Data,
    wsConnId16: Data,
    canonicalOrigin: String,
    timestampMs: Int64
  ) throws -> Data {
    let msg = try RelayCodec.buildRoomAdmitSignInput(
      challenge32: challenge32,
      wsConnId16: wsConnId16,
      canonicalOrigin: canonicalOrigin,
      roomId: keys.roomId,
      role: "client",
      timestampMs: timestampMs
    )
    return try keys.roomAdmitPrivKey.signature(for: msg)
  }

  /// Extracts leaf X.509 DER bytes from PEM and returns (SecCertificate, lowercase 64-char SHA-256 hex).
  static func parseLeafCertificatePem(_ certPem: String) throws -> (SecCertificate, String) {
    let beginMarker = "-----BEGIN CERTIFICATE-----"
    let endMarker = "-----END CERTIFICATE-----"
    guard let start = certPem.range(of: beginMarker)?.upperBound,
          let end = certPem.range(of: endMarker, range: start..<certPem.endIndex)?.lowerBound else {
      throw RelayError.handshakeFailed("INVALID_CERTIFICATE")
    }
    let body = certPem[start..<end].components(separatedBy: .whitespacesAndNewlines).joined()
    guard let der = Data(base64Encoded: body), !der.isEmpty,
          let cert = SecCertificateCreateWithData(nil, der as CFData) else {
      throw RelayError.handshakeFailed("INVALID_CERTIFICATE")
    }
    let actualDer = SecCertificateCopyData(cert) as Data
    let fingerprint = RelayCodec.bytesToHexLower(sha256(actualDer))
    return (cert, fingerprint)
  }

  /// Converts 64-byte IEEE-P1363 ECDSA-P256 (r || s) signature to ASN.1 DER for Security.framework.
  private static func ecdsaP1363ToDer(_ raw64: Data) throws -> Data {
    guard raw64.count == 64 else { throw RelayError.handshakeFailed("INVALID_ECDSA_SIG_LENGTH") }
    func encodeDerInteger(_ slice: Data) -> Data {
      var bytes = Array(slice)
      while bytes.count > 1 && bytes[0] == 0x00 { bytes.removeFirst() }
      if (bytes[0] & 0x80) != 0 { bytes.insert(0x00, at: 0) }
      var out = Data([0x02, UInt8(bytes.count)])
      out.append(contentsOf: bytes)
      return out
    }
    let r = encodeDerInteger(Data(raw64.prefix(32)))
    let s = encodeDerInteger(Data(raw64.suffix(32)))
    var seq = Data([0x30, UInt8(r.count + s.count)])
    seq.append(r)
    seq.append(s)
    return seq
  }

  /// Verifies single-pass RSASSA-PSS-SHA256 (salt=32) or ECDSA-P256-SHA256 (P1363 64B) signature against leaf cert PEM.
  static func verifyWithHostCertPem(_ certPem: String, payload: Data, signature: Data) throws -> String {
    let (cert, fingerprint) = try parseLeafCertificatePem(certPem)
    guard let secKey = SecCertificateCopyKey(cert),
          let attrs = SecKeyCopyAttributes(secKey) as? [String: Any],
          let keyType = attrs[kSecAttrKeyType as String] as? String,
          let keySize = attrs[kSecAttrKeySizeInBits as String] as? Int else {
      throw RelayError.handshakeFailed("UNSUPPORTED_CERT_KEY")
    }
    var verifyError: Unmanaged<CFError>?
    let ok: Bool
    if keyType == (kSecAttrKeyTypeRSA as String) {
      guard keySize >= 2048 else {
        throw RelayError.handshakeFailed("WEAK_RSA_KEY")
      }
      ok = SecKeyVerifySignature(
        secKey,
        .rsaSignatureMessagePSSSHA256,
        payload as CFData,
        signature as CFData,
        &verifyError
      )
    } else if keyType == (kSecAttrKeyTypeECSECPrimeRandom as String) {
      guard keySize == 256, signature.count == 64 else {
        throw RelayError.handshakeFailed("INVALID_EC_KEY_OR_SIG")
      }
      let derSig = try ecdsaP1363ToDer(signature)
      ok = SecKeyVerifySignature(
        secKey,
        .ecdsaSignatureMessageX962SHA256,
        payload as CFData,
        derSig as CFData,
        &verifyError
      )
    } else {
      throw RelayError.handshakeFailed("UNSUPPORTED_CERT_KEY")
    }
    guard ok else {
      throw RelayError.handshakeFailed("HOST_SIGNATURE_INVALID")
    }
    return fingerprint
  }

  static func computeX25519SharedSecret(
    localPrivateKey: Curve25519.KeyAgreement.PrivateKey,
    peerPublicKey32: Data
  ) throws -> Data {
    guard peerPublicKey32.count == 32 else {
      throw RelayError.handshakeFailed("INVALID_PEER_X25519_PUB")
    }
    if constantTimeEqual(localPrivateKey.publicKey.rawRepresentation, peerPublicKey32) {
      throw RelayError.handshakeFailed("PEER_X25519_EQUAL_LOCAL")
    }
    let peerPub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerPublicKey32)
    let secret = try localPrivateKey.sharedSecretFromKeyAgreement(with: peerPub)
    let raw = secret.withUnsafeBytes { Data($0) }
    var nonZero: UInt8 = 0
    for b in raw { nonZero |= b }
    guard nonZero != 0 else {
      throw RelayError.handshakeFailed("ALL_ZERO_X25519_SECRET")
    }
    return raw
  }

  static func deriveTunnelKeys(
    canonicalOrigin: String,
    roomId: String,
    roomE2eePsk32: Data,
    target: RelayMachineTarget,
    relayTunnelId16: Data,
    clientEphPub32: Data,
    clientNonce16: Data,
    hostEphPub32: Data,
    hostNonce16: Data,
    hostCertFingerprintHex: String,
    clientCaps: [String],
    hostCaps: [String],
    x25519SharedSecret32: Data
  ) throws -> DerivedRelayTunnelKeys {
    let transcript = try RelayCodec.buildTunnelTranscript(
      canonicalOrigin: canonicalOrigin,
      roomId: roomId,
      target: target,
      relayTunnelId16: relayTunnelId16,
      clientEphPub32: clientEphPub32,
      clientNonce16: clientNonce16,
      hostEphPub32: hostEphPub32,
      hostNonce16: hostNonce16,
      hostCertFingerprintHex: hostCertFingerprintHex,
      clientCaps: clientCaps,
      hostCaps: hostCaps
    )
    let transcriptHash32 = sha256(transcript)
    let salt = sha256(RelayCodec.encodeTlv([relayTunnelId16, roomE2eePsk32]))

    func expand(_ label: String, _ len: Int) -> Data {
      let info = RelayCodec.encodeTlv([Data(label.utf8), transcriptHash32])
      return hkdfSha256(ikm: x25519SharedSecret32, salt: salt, info: info, outputByteCount: len)
    }

    let c2hKey32 = expand("c2h-key-v1", 32)
    let c2hIv12 = expand("c2h-iv-v1", 12)
    let h2cKey32 = expand("h2c-key-v1", 32)
    let h2cIv12 = expand("h2c-iv-v1", 12)
    let c2hFinKey32 = expand("c2h-fin-v1", 32)
    let h2cFinKey32 = expand("h2c-fin-v1", 32)
    let hostFinished32 = hmacSha256(key: h2cFinKey32, message: transcriptHash32)
    let clientFinished32 = hmacSha256(key: c2hFinKey32, message: transcriptHash32)
    return DerivedRelayTunnelKeys(
      transcript: transcript,
      transcriptHash32: transcriptHash32,
      c2hKey32: c2hKey32,
      c2hIv12: c2hIv12,
      h2cKey32: h2cKey32,
      h2cIv12: h2cIv12,
      hostFinished32: hostFinished32,
      clientFinished32: clientFinished32
    )
  }
}

// MARK: - Stateful AEAD Channel (Client Role: send = c2h, recv = h2c)

final class RelayAeadChannel: @unchecked Sendable {
  private let lock = NSLock()
  private let relayTunnelId16: Data
  private let sendKey: SymmetricKey
  private let sendIv: Data
  private let recvKey: SymmetricKey
  private let recvIv: Data
  private var sendSeq: UInt64 = 0
  private var lastRecvSeq: UInt64 = 0

  init(relayTunnelId16: Data, keys: DerivedRelayTunnelKeys) {
    self.relayTunnelId16 = relayTunnelId16
    self.sendKey = SymmetricKey(data: keys.c2hKey32)
    self.sendIv = keys.c2hIv12
    self.recvKey = SymmetricKey(data: keys.h2cKey32)
    self.recvIv = keys.h2cIv12
  }

  private static func xorIv(_ baseIv12: Data, seq: UInt64) -> Data {
    var out = Data(baseIv12)
    let seqBytes = RelayCodec.uint64be(seq)
    for i in 0..<8 {
      out[4 + i] ^= seqBytes[i]
    }
    return out
  }

  func encryptInnerFrame(_ frame: RelayInnerFrame, outerFlags: UInt8 = 0) throws -> Data {
    try lock.withLock {
      let nextSeq = sendSeq + 1
      guard nextSeq <= RelayProtocolConstants.maxTunnelSeq else {
        throw RelayError.seqExhausted
      }
      let plaintext = try RelayCodec.encodeInnerFrame(frame)
      let aad27 = try RelayCodec.buildOuterFrameAad(
        relayTunnelId16: relayTunnelId16,
        direction: .c2h,
        seq: nextSeq,
        flags: outerFlags
      )
      let nonce = try AES.GCM.Nonce(data: Self.xorIv(sendIv, seq: nextSeq))
      let sealed = try AES.GCM.seal(plaintext, using: sendKey, nonce: nonce, authenticating: aad27)
      sendSeq = nextSeq
      var packet = Data(capacity: aad27.count + sealed.ciphertext.count + sealed.tag.count)
      packet.append(aad27)
      packet.append(sealed.ciphertext)
      packet.append(sealed.tag)
      return packet
    }
  }

  func decryptOuterPacket(_ packet: Data) throws -> RelayInnerFrame {
    try lock.withLock {
      let unpacked = try RelayCodec.unpackOuterEncryptedFrame(packet)
      guard RelayCrypto.constantTimeEqual(unpacked.relayTunnelId16, relayTunnelId16) else {
        throw RelayError.protocolError("RELAY_TUNNEL_ID_MISMATCH")
      }
      guard unpacked.direction == .h2c else {
        throw RelayError.protocolError("RELAY_DIRECTION_MISMATCH")
      }
      let expectedSeq = lastRecvSeq + 1
      guard unpacked.seq == expectedSeq else {
        throw RelayError.seqDiscontinuity
      }
      let nonce = try AES.GCM.Nonce(data: Self.xorIv(recvIv, seq: unpacked.seq))
      let box = try AES.GCM.SealedBox(nonce: nonce, ciphertext: unpacked.ciphertext, tag: unpacked.authTag16)
      let plaintext: Data
      do {
        plaintext = try AES.GCM.open(box, using: recvKey, authenticating: unpacked.aad27)
      } catch {
        throw RelayError.aeadFailed
      }
      lastRecvSeq = expectedSeq
      return try RelayCodec.decodeInnerFrame(plaintext)
    }
  }
}

// MARK: - Bounded Gzip Compression / Decompression (zlib)

enum RelayGzip {
  static func compress(_ input: Data) -> Data? {
    guard !input.isEmpty else { return Data() }
    var stream = z_stream()
    let initStatus = deflateInit2_(
      &stream,
      Z_DEFAULT_COMPRESSION,
      Z_DEFLATED,
      MAX_WBITS + 16,
      MAX_MEM_LEVEL,
      Z_DEFAULT_STRATEGY,
      ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size)
    )
    guard initStatus == Z_OK else { return nil }
    defer { deflateEnd(&stream) }

    var output = Data()
    let chunkSize = 16_384
    var buffer = [UInt8](repeating: 0, count: chunkSize)

    let ok: Bool = input.withUnsafeBytes { rawBuf in
      guard let base = rawBuf.bindMemory(to: Bytef.self).baseAddress else { return false }
      stream.next_in = UnsafeMutablePointer(mutating: base)
      stream.avail_in = uInt(input.count)
      var status: Int32 = Z_OK
      while status == Z_OK {
        let produced: Int = buffer.withUnsafeMutableBytes { outBuf in
          stream.next_out = outBuf.bindMemory(to: Bytef.self).baseAddress
          stream.avail_out = uInt(chunkSize)
          status = deflate(&stream, Z_FINISH)
          return chunkSize - Int(stream.avail_out)
        }
        if produced > 0 {
          output.append(buffer, count: produced)
        }
      }
      return status == Z_STREAM_END
    }
    return ok ? output : nil
  }

  static func decompress(_ input: Data, maxOutputBytes: Int) throws -> Data {
    guard !input.isEmpty else { return Data() }
    var stream = z_stream()
    let initStatus = inflateInit2_(
      &stream,
      MAX_WBITS + 16,
      ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size)
    )
    guard initStatus == Z_OK else { throw RelayError.protocolError("GZIP_INIT_FAILED") }
    defer { inflateEnd(&stream) }

    var output = Data()
    let chunkSize = 16_384
    var buffer = [UInt8](repeating: 0, count: chunkSize)

    try input.withUnsafeBytes { rawBuf in
      guard let base = rawBuf.bindMemory(to: Bytef.self).baseAddress else {
        throw RelayError.protocolError("GZIP_EMPTY_BUFFER")
      }
      stream.next_in = UnsafeMutablePointer(mutating: base)
      stream.avail_in = uInt(input.count)

      while true {
        var status: Int32 = Z_OK
        let produced: Int = buffer.withUnsafeMutableBytes { outBuf in
          stream.next_out = outBuf.bindMemory(to: Bytef.self).baseAddress
          stream.avail_out = uInt(chunkSize)
          status = inflate(&stream, Z_NO_FLUSH)
          return chunkSize - Int(stream.avail_out)
        }
        if produced > 0 {
          if output.count + produced > maxOutputBytes {
            throw RelayError.bodyTooLarge
          }
          output.append(buffer, count: produced)
        }
        if status == Z_STREAM_END { break }
        if status != Z_OK {
          throw RelayError.protocolError("GZIP_DECOMPRESS_FAILED_\(status)")
        }
      }
    }
    return output
  }
}
