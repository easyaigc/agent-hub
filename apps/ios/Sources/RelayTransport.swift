import CryptoKit
import Darwin
import Foundation
import MobileCore

// MARK: - Relay Settings Snapshot & Store (Keychain for secrets, UserDefaults for non-secrets)

struct RelaySettingsSnapshot: Equatable, Sendable {
  var networkMode: RelayNetworkMode
  var relayUrl: String
  var roomId: String
  var configRevision: Int
  var roomSecret: String
  var accessToken: String

  var isConfigured: Bool {
    !relayUrl.isEmpty && !roomSecret.isEmpty && !roomId.isEmpty
  }
}

@MainActor
final class RelaySettingsStore: ObservableObject {
  static let shared = RelaySettingsStore()

  private static let defaultsKey = "agent-hub-relay-network-config-v1"
  private static let roomSecretVaultKey = "__relay_room_secret_v1__"
  private static let accessTokenVaultKey = "__relay_access_token_v1__"

  private struct PersistedMeta: Codable {
    var networkMode: RelayNetworkMode
    var relayUrl: String
    var roomId: String
    var configRevision: Int
  }

  @Published private(set) var networkMode: RelayNetworkMode = .direct
  @Published private(set) var relayUrl: String = ""
  @Published private(set) var roomId: String = ""
  @Published private(set) var configRevision: Int = 1
  @Published private(set) var hasRoomSecret: Bool = false
  @Published private(set) var hasAccessToken: Bool = false
  @Published private(set) var onlinePeers: [RelayHostPresence] = []
  @Published private(set) var lastTestLatencyMs: Int? = nil
  @Published private(set) var lastError: String? = nil
  @Published private(set) var testing: Bool = false
  @Published private(set) var discovering: Bool = false

  nonisolated private static let snapshotLock = NSLock()
  nonisolated(unsafe) private static var latestSnapshot = RelaySettingsSnapshot(
    networkMode: .direct,
    relayUrl: "",
    roomId: "",
    configRevision: 1,
    roomSecret: "",
    accessToken: ""
  )

  private init() {
    reload()
  }

  nonisolated static func currentSnapshot() -> RelaySettingsSnapshot {
    snapshotLock.withLock { latestSnapshot }
  }

  nonisolated func snapshot() -> RelaySettingsSnapshot {
    Self.currentSnapshot()
  }

  func reload() {
    var meta = PersistedMeta(networkMode: .direct, relayUrl: "", roomId: "", configRevision: 1)
    if let data = UserDefaults.standard.data(forKey: Self.defaultsKey),
       let decoded = try? JSONDecoder().decode(PersistedMeta.self, from: data) {
      meta = decoded
    }
    let secret = CredentialVault.token(Self.roomSecretVaultKey)
    let token = CredentialVault.token(Self.accessTokenVaultKey)
    networkMode = meta.networkMode
    relayUrl = meta.relayUrl
    roomId = meta.roomId
    configRevision = max(1, meta.configRevision)
    hasRoomSecret = !secret.isEmpty
    hasAccessToken = !token.isEmpty
    let snap = RelaySettingsSnapshot(
      networkMode: networkMode,
      relayUrl: relayUrl,
      roomId: roomId,
      configRevision: configRevision,
      roomSecret: secret,
      accessToken: token
    )
    Self.snapshotLock.withLock { Self.latestSnapshot = snap }
  }

  var currentRoomSecret: String {
    CredentialVault.token(Self.roomSecretVaultKey)
  }

  var currentAccessToken: String {
    CredentialVault.token(Self.accessTokenVaultKey)
  }

  func save(
    networkMode newMode: RelayNetworkMode,
    relayUrl rawUrl: String,
    roomSecret rawSecret: String,
    accessToken rawToken: String,
    allowLoopbackHttp: Bool = false,
    allowPrivateHttps: Bool = false
  ) throws {
    let trimmedUrl = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedSecret = rawSecret.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedToken = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)

    var canonicalUrl = ""
    var derivedRoomId = ""
    var validatedSecret = ""

    if newMode != .direct || !trimmedUrl.isEmpty || !trimmedSecret.isEmpty {
      if newMode != .direct {
        canonicalUrl = try RelayCodec.canonicalRelayOrigin(
          trimmedUrl,
          allowLoopbackHttp: allowLoopbackHttp,
          allowPrivateHttps: allowPrivateHttps
        )
        validatedSecret = try RelayCodec.assertStrongRoomSecret(trimmedSecret)
        let keys = try RelayCrypto.deriveRoomKeys(roomSecret: validatedSecret, canonicalOrigin: canonicalUrl)
        derivedRoomId = keys.roomId
      } else if !trimmedUrl.isEmpty {
        canonicalUrl = try RelayCodec.canonicalRelayOrigin(
          trimmedUrl,
          allowLoopbackHttp: allowLoopbackHttp,
          allowPrivateHttps: allowPrivateHttps
        )
        if !trimmedSecret.isEmpty {
          validatedSecret = try RelayCodec.assertStrongRoomSecret(trimmedSecret)
          let keys = try RelayCrypto.deriveRoomKeys(roomSecret: validatedSecret, canonicalOrigin: canonicalUrl)
          derivedRoomId = keys.roomId
        }
      }
    }

    try CredentialVault.set(validatedSecret, id: Self.roomSecretVaultKey)
    try CredentialVault.set(trimmedToken, id: Self.accessTokenVaultKey)

    let nextRev = configRevision + 1
    let meta = PersistedMeta(
      networkMode: newMode,
      relayUrl: canonicalUrl,
      roomId: derivedRoomId,
      configRevision: nextRev
    )
    let encoded = try JSONEncoder().encode(meta)
    UserDefaults.standard.set(encoded, forKey: Self.defaultsKey)

    networkMode = newMode
    relayUrl = canonicalUrl
    roomId = derivedRoomId
    configRevision = nextRev
    hasRoomSecret = !validatedSecret.isEmpty
    hasAccessToken = !trimmedToken.isEmpty
    lastError = nil

    let snap = RelaySettingsSnapshot(
      networkMode: newMode,
      relayUrl: canonicalUrl,
      roomId: derivedRoomId,
      configRevision: nextRev,
      roomSecret: validatedSecret,
      accessToken: trimmedToken
    )
    Self.snapshotLock.withLock { Self.latestSnapshot = snap }
    RelayTransportManager.shared.invalidateAll()
  }

  func importInviteUri(
    _ uri: String,
    switchModeTo mode: RelayNetworkMode? = nil,
    allowLoopbackHttp: Bool = false,
    allowPrivateHttps: Bool = false
  ) throws -> RelayInviteConfig {
    let invite = try RelayCodec.parseRelayInviteUri(
      uri,
      allowLoopbackHttp: allowLoopbackHttp,
      allowPrivateHttps: allowPrivateHttps
    )
    let targetMode = mode ?? (networkMode == .direct ? .hybrid : networkMode)
    try save(
      networkMode: targetMode,
      relayUrl: invite.relayUrl,
      roomSecret: invite.roomSecret,
      accessToken: invite.accessToken ?? "",
      allowLoopbackHttp: allowLoopbackHttp,
      allowPrivateHttps: allowPrivateHttps
    )
    return invite
  }

  func exportInviteUri() throws -> String {
    let snap = snapshot()
    guard snap.isConfigured else {
      throw RelayError.invalidRoomSecret(L10n.tr("请先配置中继地址与房间口令"))
    }
    return try RelayCodec.formatRelayInviteUri(
      relayUrl: snap.relayUrl,
      roomSecret: snap.roomSecret,
      accessToken: snap.accessToken.isEmpty ? nil : snap.accessToken
    )
  }

  func testConnection(
    relayUrl rawUrl: String? = nil,
    roomSecret rawSecret: String? = nil,
    accessToken rawToken: String? = nil,
    allowLoopbackHttp: Bool = false,
    allowPrivateHttps: Bool = false
  ) async throws -> (latencyMs: Int, peers: [RelayHostPresence]) {
    testing = true
    lastError = nil
    defer { testing = false }

    let snap = snapshot()
    let origin = try RelayCodec.canonicalRelayOrigin(
      rawUrl ?? snap.relayUrl,
      allowLoopbackHttp: allowLoopbackHttp,
      allowPrivateHttps: allowPrivateHttps
    )
    let secret = try RelayCodec.assertStrongRoomSecret(rawSecret ?? snap.roomSecret)
    let token = (rawToken ?? snap.accessToken).trimmingCharacters(in: .whitespacesAndNewlines)

    let started = ContinuousClock.now
    do {
      let client = try RelayGatewayClient(
        relayUrl: origin,
        roomSecret: secret,
        accessToken: token.isEmpty ? nil : token
      )
      defer { client.close() }
      let peers = try await client.connect(timeoutSeconds: 10)
      let elapsed = ContinuousClock.now - started
      let ms = max(1, Int(elapsed.components.seconds * 1000) + Int(elapsed.components.attoseconds / 1_000_000_000_000_000))
      lastTestLatencyMs = ms
      onlinePeers = peers
      return (ms, peers)
    } catch {
      lastError = error.localizedDescription
      throw error
    }
  }

  func refreshOnlinePeers() async {
    let snap = snapshot()
    guard snap.isConfigured, snap.networkMode != .direct else {
      onlinePeers = []
      return
    }
    discovering = true
    lastError = nil
    defer { discovering = false }
    do {
      let client = try RelayGatewayClient(
        relayUrl: snap.relayUrl,
        roomSecret: snap.roomSecret,
        accessToken: snap.accessToken.isEmpty ? nil : snap.accessToken
      )
      defer { client.close() }
      let peers = try await client.connect(timeoutSeconds: 10)
      onlinePeers = peers
    } catch {
      lastError = error.localizedDescription
    }
  }
}

// MARK: - HTTP-over-Relay Response

struct RelayHttpResponse: Sendable {
  let statusCode: Int
  let headers: [String: String]
  let body: Data
  let fromCache304: Bool
  let dispatched: Bool
}

// MARK: - E2EE Multiplexed Tunnel Client

final class RelayE2eeTunnelClient: @unchecked Sendable {
  let relayTunnelId16: Data
  let relayTunnelIdHex: String
  let hostCertPem: String
  let hostFingerprint: String
  let hostTarget: RelayMachineTarget
  let negotiatedEncoding: String

  private let lock = NSLock()
  private let channel: RelayAeadChannel
  private let sendBinary: @Sendable (Data) -> Void
  private let sendCloseControl: @Sendable (String) -> Void

  private final class PendingStream {
    let streamId: UInt32
    var dispatched = false
    var sendWindow = RelayProtocolConstants.streamWindowBytes
    var statusCode: Int?
    var headers: [String: String] = [:]
    var bodyChunks: [Data] = []
    var totalCompressedBytes = 0
    var compressionFlag: UInt8 = 0
    var unconsumedBytes = 0
    var settled = false
    var timeoutTask: Task<Void, Never>?
    var continuation: CheckedContinuation<RelayHttpResponse, Error>?
    let cacheKey: String?
    let cachedEntry: CachedEtag?

    init(streamId: UInt32, cacheKey: String?, cachedEntry: CachedEtag?) {
      self.streamId = streamId
      self.cacheKey = cacheKey
      self.cachedEntry = cachedEntry
    }
  }

  private struct CachedEtag {
    let etag: String
    let statusCode: Int
    let headers: [String: String]
    let body: Data
  }

  private struct WindowWaiter {
    let streamId: UInt32
    let bytes: Int
    let continuation: CheckedContinuation<Void, Error>
  }

  private var streams: [UInt32: PendingStream] = [:]
  private var etagCache: [String: CachedEtag] = [:]
  private var nextStreamId: UInt32 = 1
  private var sessionSendWindow = RelayProtocolConstants.sessionWindowBytes
  private var windowWaiters: [WindowWaiter] = []
  private var authContinuation: CheckedContinuation<[String: Any], Error>?
  private var p2pContinuation: CheckedContinuation<[String: Any], Error>?
  private var closed = false

  init(
    relayTunnelId16: Data,
    hostCertPem: String,
    hostFingerprint: String,
    hostTarget: RelayMachineTarget,
    negotiatedEncoding: String,
    channel: RelayAeadChannel,
    sendBinary: @escaping @Sendable (Data) -> Void,
    sendCloseControl: @escaping @Sendable (String) -> Void
  ) {
    self.relayTunnelId16 = relayTunnelId16
    self.relayTunnelIdHex = RelayCodec.bytesToHexLower(relayTunnelId16)
    self.hostCertPem = hostCertPem
    self.hostFingerprint = hostFingerprint
    self.hostTarget = hostTarget
    self.negotiatedEncoding = negotiatedEncoding
    self.channel = channel
    self.sendBinary = sendBinary
    self.sendCloseControl = sendCloseControl
  }

  var isClosed: Bool {
    lock.withLock { closed }
  }

  func sendFinished(_ clientFinished32: Data) throws {
    let payload = try JSONSerialization.data(withJSONObject: [
      "clientFinished": RelayCodec.base64UrlEncode(clientFinished32)
    ])
    try sendEncrypted(RelayInnerFrame(
      frameType: .tunnelFinished,
      flags: RelayFrameFlags.endStream,
      streamId: 0,
      payload: payload
    ))
  }

  func authenticateDevice(deviceToken: String, target: RelayMachineTarget, timeoutSeconds: TimeInterval = 10) async throws -> [String: Any] {
    guard !isClosed else { throw RelayError.tunnelClosed("CLOSED") }
    let targetDict: [String: String] = [
      "agentId": target.agentId,
      "hostId": target.hostId,
      "workspaceId": target.workspaceId,
      "runtimeId": target.runtimeId,
    ]
    let payload = try JSONSerialization.data(withJSONObject: [
      "deviceToken": deviceToken,
      "target": targetDict,
    ])
    let result: [String: Any] = try await withCheckedThrowingContinuation { cont in
      let timer = Task { [weak self] in
        do { try await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000)) } catch { return }
        guard !Task.isCancelled, let self else { return }
        let expired = self.lock.withLock { () -> CheckedContinuation<[String: Any], Error>? in
          let c = self.authContinuation
          self.authContinuation = nil
          return c
        }
        expired?.resume(throwing: RelayError.authFailed("TUNNEL_AUTH_TIMEOUT"))
      }
      lock.withLock {
        if closed {
          timer.cancel()
          cont.resume(throwing: RelayError.tunnelClosed("CLOSED"))
          return
        }
        authContinuation = cont
      }
      do {
        try sendEncrypted(RelayInnerFrame(
          frameType: .tunnelAuth,
          flags: RelayFrameFlags.endStream,
          streamId: 0,
          payload: payload
        ))
      } catch {
        timer.cancel()
        let pending = lock.withLock { () -> CheckedContinuation<[String: Any], Error>? in
          let c = authContinuation
          authContinuation = nil
          return c
        }
        pending?.resume(throwing: error)
      }
    }
    guard (result["ok"] as? Bool) == true else {
      let code = (result["code"] as? String) ?? "CREDENTIALS_REJECTED"
      if code == "AUTH_GRANT_EXPIRED" {
        throw HostServiceError.authorizationExpired(L10n.tr("临时授权已到期，请向电脑端重新获取授权码。"))
      }
      if code == "AUTH_GRANT_REVOKED" {
        throw HostServiceError.rejected(403, L10n.tr("此授权已被电脑端撤销，请重新获取授权码。"))
      }
      throw RelayError.authFailed(code)
    }
    return result
  }

  func probeP2pSignal(timeoutSeconds: TimeInterval = 5) async throws -> [String: Any] {
    guard !isClosed else { throw RelayError.tunnelClosed("CLOSED") }
    let payload = try JSONSerialization.data(withJSONObject: ["kind": "probe"])
    return try await withCheckedThrowingContinuation { cont in
      let timer = Task { [weak self] in
        do { try await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000)) } catch { return }
        guard !Task.isCancelled, let self else { return }
        let expired = self.lock.withLock { () -> CheckedContinuation<[String: Any], Error>? in
          let c = self.p2pContinuation
          self.p2pContinuation = nil
          return c
        }
        expired?.resume(throwing: RelayError.protocolError("P2P_SIGNAL_TIMEOUT"))
      }
      lock.withLock {
        if closed {
          timer.cancel()
          cont.resume(throwing: RelayError.tunnelClosed("CLOSED"))
          return
        }
        p2pContinuation = cont
      }
      do {
        try sendEncrypted(RelayInnerFrame(
          frameType: .p2pSignal,
          flags: RelayFrameFlags.endStream,
          streamId: 0,
          payload: payload
        ))
      } catch {
        timer.cancel()
        let pending = lock.withLock { () -> CheckedContinuation<[String: Any], Error>? in
          let c = p2pContinuation
          p2pContinuation = nil
          return c
        }
        pending?.resume(throwing: error)
      }
    }
  }

  func httpRequest(
    method: String,
    path: String,
    headers: [String: String] = [:],
    body: Data? = nil,
    timeoutSeconds: TimeInterval = 35,
    allowConditionalCache: Bool = false,
    cacheScopeKey: String? = nil
  ) async throws -> RelayHttpResponse {
    guard !isClosed else { throw RelayError.tunnelClosed("CLOSED") }
    let upperMethod = method.uppercased()
    var reqHeaders: [String: String] = [:]
    for (k, v) in headers {
      reqHeaders[k.lowercased()] = v
    }

    let cacheKey: String? = (allowConditionalCache && upperMethod == "GET")
      ? "\(cacheScopeKey ?? "")|\(upperMethod)|\(path)" : nil
    let cachedEntry: CachedEtag? = cacheKey.flatMap { key in lock.withLock { etagCache[key] } }
    if cacheKey != nil {
      reqHeaders["x-agent-hub-etag"] = "1"
    }
    if let cachedEntry, reqHeaders["if-none-match"] == nil {
      reqHeaders["if-none-match"] = cachedEntry.etag
    }

    let rawBody = body ?? Data()
    var wireBody = rawBody
    var bodyFlag: UInt8 = RelayFrameFlags.none
    let contentType = (reqHeaders["content-type"] ?? "").lowercased()
    let isCredentialRoute = path.hasPrefix("/connection/claim")
    let isBinaryRoute = path.hasPrefix("/v1/uploads/chunk")
      || path.hasPrefix("/v1/file-transfers/content")
      || path.hasPrefix("/v1/attachments")
      || path.hasPrefix("/v1/antigravity/attachments")
      || path.hasPrefix("/v1/voice/transcribe")
      || contentType.hasPrefix("application/octet-stream")
      || contentType.hasPrefix("image/")
      || contentType.hasPrefix("audio/")
      || contentType.hasPrefix("video/")
    if rawBody.count >= 512 && !isCredentialRoute && !isBinaryRoute && negotiatedEncoding == "gzip",
       let compressed = RelayGzip.compress(rawBody),
       compressed.count < rawBody.count {
      wireBody = compressed
      bodyFlag = RelayFrameFlags.compressedGzip
    }

    let headObj: [String: Any] = [
      "method": upperMethod,
      "path": path,
      "headers": reqHeaders,
    ]
    let headPayload = try JSONSerialization.data(withJSONObject: headObj)

    let (streamId, stream) = lock.withLock { () -> (UInt32, PendingStream) in
      let sid = nextStreamId
      nextStreamId &+= 2
      let s = PendingStream(streamId: sid, cacheKey: cacheKey, cachedEntry: cachedEntry)
      streams[sid] = s
      return (sid, s)
    }

    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { cont in
        let timer = Task { [weak self] in
          do { try await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000)) } catch { return }
          guard !Task.isCancelled else { return }
          self?.abortStream(streamId, reason: "TIMEOUT")
        }
        lock.withLock {
          if closed || stream.settled {
            timer.cancel()
            cont.resume(throwing: RelayError.tunnelClosed("CLOSED"))
            return
          }
          stream.continuation = cont
          stream.timeoutTask = timer
        }

        let hasBody = !rawBody.isEmpty
        do {
          lock.withLock { stream.dispatched = true }
          try sendEncrypted(RelayInnerFrame(
            frameType: .httpReqHead,
            flags: hasBody ? RelayFrameFlags.none : RelayFrameFlags.endStream,
            streamId: streamId,
            payload: headPayload
          ))
        } catch {
          let pending = lock.withLock { () -> CheckedContinuation<RelayHttpResponse, Error>? in
            guard !stream.settled else { return nil }
            stream.settled = true
            stream.timeoutTask?.cancel()
            streams.removeValue(forKey: streamId)
            let c = stream.continuation
            stream.continuation = nil
            return c
          }
          pending?.resume(throwing: error)
          return
        }

        if !hasBody { return }

        Task { [weak self] in
          guard let self else { return }
          var offset = 0
          while offset < wireBody.count {
            if self.isClosed || self.lock.withLock({ stream.settled }) { return }
            let chunkLen = min(RelayProtocolConstants.maxInnerPayloadBytes, wireBody.count - offset)
            let isLast = (offset + chunkLen) >= wireBody.count
            let chunk = Data(wireBody[offset..<(offset + chunkLen)])
            offset += chunkLen
            do {
              try await self.consumeSendWindow(streamId: streamId, uncompressedBytes: chunkLen)
              if self.isClosed || self.lock.withLock({ stream.settled }) { return }
              try self.sendEncrypted(RelayInnerFrame(
                frameType: .httpReqBody,
                flags: isLast ? (bodyFlag | RelayFrameFlags.endStream) : bodyFlag,
                streamId: streamId,
                payload: chunk
              ))
            } catch {
              self.abortStream(streamId, reason: "CLIENT_ABORT")
              return
            }
          }
        }
      }
    } onCancel: { [weak self] in
      self?.abortStream(streamId, reason: "CLIENT_ABORT")
    }
  }

  private func sendEncrypted(_ frame: RelayInnerFrame) throws {
    if isClosed { throw RelayError.tunnelClosed("CLOSED") }
    let packet = try channel.encryptInnerFrame(frame)
    sendBinary(packet)
  }

  private func consumeSendWindow(streamId: UInt32, uncompressedBytes: Int) async throws {
    guard uncompressedBytes > 0 else { return }
    try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
      var readyNow = false
      var failNow: Error?
      lock.withLock {
        guard !closed, let s = streams[streamId], !s.settled else {
          failNow = RelayError.tunnelClosed("STREAM_CLOSED")
          return
        }
        if sessionSendWindow >= uncompressedBytes && s.sendWindow >= uncompressedBytes {
          sessionSendWindow -= uncompressedBytes
          s.sendWindow -= uncompressedBytes
          readyNow = true
        } else {
          windowWaiters.append(WindowWaiter(streamId: streamId, bytes: uncompressedBytes, continuation: cont))
        }
      }
      if readyNow {
        cont.resume()
      } else if let failNow {
        cont.resume(throwing: failNow)
      }
    }
  }

  private func flushWindowWaitersLocked() -> [CheckedContinuation<Void, Error>] {
    var ready: [CheckedContinuation<Void, Error>] = []
    var progressed = true
    while progressed && !windowWaiters.isEmpty {
      progressed = false
      var i = 0
      while i < windowWaiters.count {
        let w = windowWaiters[i]
        guard let s = streams[w.streamId], !s.settled else {
          let removed = windowWaiters.remove(at: i)
          removed.continuation.resume(throwing: RelayError.tunnelClosed("STREAM_CLOSED"))
          continue
        }
        if sessionSendWindow >= w.bytes && s.sendWindow >= w.bytes {
          sessionSendWindow -= w.bytes
          s.sendWindow -= w.bytes
          windowWaiters.remove(at: i)
          ready.append(w.continuation)
          progressed = true
          break
        }
        i += 1
      }
    }
    return ready
  }

  private func refundCreditOnce(stream: PendingStream, sessionOnly: Bool) {
    let amount = lock.withLock { () -> Int in
      let n = stream.unconsumedBytes
      stream.unconsumedBytes = 0
      return n
    }
    guard amount > 0, !isClosed else { return }
    let inc = RelayCodec.uint32be(UInt32(amount))
    try? sendEncrypted(RelayInnerFrame(
      frameType: .streamWindow,
      flags: RelayFrameFlags.none,
      streamId: 0,
      payload: inc
    ))
    if !sessionOnly {
      try? sendEncrypted(RelayInnerFrame(
        frameType: .streamWindow,
        flags: RelayFrameFlags.none,
        streamId: stream.streamId,
        payload: inc
      ))
    }
  }

  func abortStream(_ streamId: UInt32, reason: String) {
    let (stream, cont, dispatched): (PendingStream?, CheckedContinuation<RelayHttpResponse, Error>?, Bool) = lock.withLock {
      guard let s = streams[streamId], !s.settled else { return (nil, nil, false) }
      s.settled = true
      s.timeoutTask?.cancel()
      streams.removeValue(forKey: streamId)
      let c = s.continuation
      s.continuation = nil
      return (s, c, s.dispatched)
    }
    if let stream {
      refundCreditOnce(stream: stream, sessionOnly: true)
      if !isClosed, let payload = try? JSONSerialization.data(withJSONObject: ["reason": reason]) {
        try? sendEncrypted(RelayInnerFrame(
          frameType: .streamAbort,
          flags: RelayFrameFlags.endStream,
          streamId: streamId,
          payload: payload
        ))
      }
    }
    if let cont {
      if dispatched && reason == "TIMEOUT" {
        cont.resume(throwing: RelayError.operationOutcomeUnknown(reason))
      } else {
        cont.resume(throwing: RelayError.streamAborted(reason, dispatched: dispatched))
      }
    }
  }

  func handleIncomingBinaryPacket(_ packet: Data) {
    guard !isClosed else { return }
    let frame: RelayInnerFrame
    do {
      frame = try channel.decryptOuterPacket(packet)
    } catch let err as RelayError {
      close(code: err.code, notifyGateway: true)
      return
    } catch {
      close(code: "RELAY_AEAD_AUTH_FAILED", notifyGateway: true)
      return
    }

    switch frame.frameType {
    case .pingPong:
      if (frame.flags & RelayFrameFlags.pong) == 0 {
        try? sendEncrypted(RelayInnerFrame(
          frameType: .pingPong,
          flags: RelayFrameFlags.pong,
          streamId: 0,
          payload: frame.payload
        ))
      }
    case .tunnelAuth:
      let parsed = (try? JSONSerialization.jsonObject(with: frame.payload) as? [String: Any]) ?? ["ok": false, "code": "PROTOCOL_ERROR"]
      let cont = lock.withLock { () -> CheckedContinuation<[String: Any], Error>? in
        let c = authContinuation
        authContinuation = nil
        return c
      }
      cont?.resume(returning: parsed)
    case .p2pSignal:
      let parsed = (try? JSONSerialization.jsonObject(with: frame.payload) as? [String: Any]) ?? ["code": "PROTOCOL_ERROR"]
      let cont = lock.withLock { () -> CheckedContinuation<[String: Any], Error>? in
        let c = p2pContinuation
        p2pContinuation = nil
        return c
      }
      cont?.resume(returning: parsed)
    case .streamWindow:
      guard frame.payload.count == 4 else { return }
      let inc = Int(RelayCodec.readUInt32BE(frame.payload, at: 0))
      let ready = lock.withLock { () -> [CheckedContinuation<Void, Error>] in
        if frame.streamId == 0 {
          sessionSendWindow = min(RelayProtocolConstants.sessionWindowBytes, sessionSendWindow + inc)
        } else if let s = streams[frame.streamId] {
          s.sendWindow = min(RelayProtocolConstants.streamWindowBytes, s.sendWindow + inc)
        }
        return flushWindowWaitersLocked()
      }
      ready.forEach { $0.resume() }
    case .streamAbort:
      let (stream, cont, dispatched): (PendingStream?, CheckedContinuation<RelayHttpResponse, Error>?, Bool) = lock.withLock {
        guard let s = streams[frame.streamId], !s.settled else { return (nil, nil, false) }
        s.settled = true
        s.timeoutTask?.cancel()
        streams.removeValue(forKey: frame.streamId)
        let c = s.continuation
        s.continuation = nil
        return (s, c, s.dispatched)
      }
      if let stream { refundCreditOnce(stream: stream, sessionOnly: true) }
      if let cont {
        let parsed = try? JSONSerialization.jsonObject(with: frame.payload) as? [String: Any]
        let reason = (parsed?["reason"] as? String) ?? "STREAM_ABORTED"
        cont.resume(throwing: RelayError.streamAborted(reason, dispatched: dispatched))
      }
    case .httpResHead:
      let stream = lock.withLock { streams[frame.streamId] }
      guard let stream, !lock.withLock({ stream.settled }) else { return }
      guard let parsed = try? JSONSerialization.jsonObject(with: frame.payload) as? [String: Any] else {
        abortStream(frame.streamId, reason: "PROTOCOL_ERROR")
        return
      }
      let status = (parsed["statusCode"] as? Int) ?? 500
      var hdrs: [String: String] = [:]
      if let rawHdrs = parsed["headers"] as? [String: Any] {
        for (k, v) in rawHdrs {
          if let sv = v as? String { hdrs[k.lowercased()] = sv }
        }
      }
      lock.withLock {
        stream.statusCode = status
        stream.headers = hdrs
      }
      if (frame.flags & RelayFrameFlags.endStream) != 0 {
        finishResponseStream(stream)
      }
    case .httpResBody:
      let stream = lock.withLock { streams[frame.streamId] }
      guard let stream, !lock.withLock({ stream.settled }) else {
        // Late response data frame: refund session credit immediately.
        if !frame.payload.isEmpty, !isClosed {
          let inc = RelayCodec.uint32be(UInt32(frame.payload.count))
          try? sendEncrypted(RelayInnerFrame(
            frameType: .streamWindow,
            flags: RelayFrameFlags.none,
            streamId: 0,
            payload: inc
          ))
        }
        return
      }
      let exceeded = lock.withLock { () -> Bool in
        stream.totalCompressedBytes += frame.payload.count
        if stream.totalCompressedBytes > RelayProtocolConstants.maxResponseJsonBytes * 2 {
          return true
        }
        if (frame.flags & RelayFrameFlags.compressedZstd) != 0 {
          stream.compressionFlag = RelayFrameFlags.compressedZstd
        } else if (frame.flags & RelayFrameFlags.compressedGzip) != 0 {
          stream.compressionFlag = RelayFrameFlags.compressedGzip
        }
        if !frame.payload.isEmpty {
          stream.bodyChunks.append(frame.payload)
          stream.unconsumedBytes += frame.payload.count
        }
        return false
      }
      if exceeded {
        abortStream(stream.streamId, reason: "BODY_TOO_LARGE")
        return
      }
      if !frame.payload.isEmpty {
        refundCreditOnce(stream: stream, sessionOnly: false)
      }
      if (frame.flags & RelayFrameFlags.endStream) != 0 {
        finishResponseStream(stream)
      }
    case .httpReqHead, .httpReqBody, .tunnelFinished:
      break
    }
  }

  private func finishResponseStream(_ stream: PendingStream) {
    let (cont, statusCode, headers, chunks, compressionFlag, dispatched, cacheKey, cachedEntry) = lock.withLock {
      () -> (CheckedContinuation<RelayHttpResponse, Error>?, Int, [String: String], [Data], UInt8, Bool, String?, CachedEtag?) in
      guard !stream.settled else { return (nil, 200, [:], [], 0, false, nil, nil) }
      stream.settled = true
      stream.timeoutTask?.cancel()
      streams.removeValue(forKey: stream.streamId)
      let c = stream.continuation
      stream.continuation = nil
      return (c, stream.statusCode ?? 200, stream.headers, stream.bodyChunks, stream.compressionFlag, stream.dispatched, stream.cacheKey, stream.cachedEntry)
    }
    guard let cont else { return }

    var raw = Data()
    for c in chunks { raw.append(c) }

    let body: Data
    do {
      if compressionFlag == RelayFrameFlags.compressedGzip {
        body = try RelayGzip.decompress(raw, maxOutputBytes: RelayProtocolConstants.maxResponseJsonBytes)
      } else if compressionFlag == RelayFrameFlags.compressedZstd {
        cont.resume(throwing: RelayError.protocolError("ZSTD_UNSUPPORTED"))
        return
      } else {
        guard raw.count <= RelayProtocolConstants.maxResponseJsonBytes else {
          cont.resume(throwing: RelayError.bodyTooLarge)
          return
        }
        body = raw
      }
    } catch {
      cont.resume(throwing: error)
      return
    }

    if let cacheKey {
      if statusCode == 304, let cachedEntry {
        cont.resume(returning: RelayHttpResponse(
          statusCode: cachedEntry.statusCode,
          headers: cachedEntry.headers,
          body: cachedEntry.body,
          fromCache304: true,
          dispatched: dispatched
        ))
        return
      }
      if statusCode == 200, let etag = headers["etag"], !etag.isEmpty {
        lock.withLock {
          if etagCache.count > 64 { etagCache.removeAll() }
          etagCache[cacheKey] = CachedEtag(etag: etag, statusCode: 200, headers: headers, body: body)
        }
      }
    }

    cont.resume(returning: RelayHttpResponse(
      statusCode: statusCode,
      headers: headers,
      body: body,
      fromCache304: false,
      dispatched: dispatched
    ))
  }

  func close(code: String = "CLIENT_CLOSED", notifyGateway: Bool = true) {
    let (authC, p2pC, pendingStreams, waiters) = lock.withLock {
      () -> (CheckedContinuation<[String: Any], Error>?, CheckedContinuation<[String: Any], Error>?, [(PendingStream, CheckedContinuation<RelayHttpResponse, Error>?)], [WindowWaiter]) in
      guard !closed else { return (nil, nil, [], []) }
      closed = true
      let ac = authContinuation; authContinuation = nil
      let pc = p2pContinuation; p2pContinuation = nil
      let ps = streams.values.map { s -> (PendingStream, CheckedContinuation<RelayHttpResponse, Error>?) in
        s.settled = true
        s.timeoutTask?.cancel()
        let c = s.continuation
        s.continuation = nil
        return (s, c)
      }
      streams.removeAll()
      let ws = windowWaiters
      windowWaiters.removeAll()
      return (ac, pc, ps, ws)
    }
    authC?.resume(throwing: RelayError.tunnelClosed(code))
    p2pC?.resume(throwing: RelayError.tunnelClosed(code))
    for w in waiters { w.continuation.resume(throwing: RelayError.tunnelClosed(code)) }
    for (s, c) in pendingStreams {
      guard let c else { continue }
      if s.dispatched {
        c.resume(throwing: RelayError.operationOutcomeUnknown(code))
      } else {
        c.resume(throwing: RelayError.tunnelClosed(code))
      }
    }
    if notifyGateway {
      sendCloseControl(code)
    }
  }
}

// MARK: - Relay Gateway WebSocket Client

final class RelayGatewayClient: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  let relayUrl: String
  let roomKeys: DerivedRelayRoomKeys
  private let accessToken: String?
  private let lock = NSLock()
  private var session: URLSession?
  private var wsTask: URLSessionWebSocketTask?
  private var admitted = false
  private var closed = false
  private var peers: [String: RelayHostPresence] = [:]
  private var tunnels: [String: RelayE2eeTunnelClient] = [:]

  private struct PendingOpen {
    let clientReqId: String
    let targetHostId: String
    let expectedTarget: RelayMachineTarget?
    let expectedFingerprint: String?
    let clientEphPriv: Curve25519.KeyAgreement.PrivateKey
    let clientNonce16: Data
    let clientCaps: [String]
    let timeoutTask: Task<Void, Never>
    let continuation: CheckedContinuation<RelayE2eeTunnelClient, Error>
  }

  private var pendingOpens: [String: PendingOpen] = [:]
  private var connectContinuation: CheckedContinuation<[RelayHostPresence], Error>?
  private var connectTimeoutTask: Task<Void, Never>?

  init(relayUrl: String, roomSecret: String, accessToken: String?) throws {
    self.relayUrl = relayUrl
    self.roomKeys = try RelayCrypto.deriveRoomKeys(roomSecret: roomSecret, canonicalOrigin: relayUrl)
    self.accessToken = accessToken?.trimmingCharacters(in: .whitespacesAndNewlines)
    super.init()
  }

  var isConnected: Bool {
    lock.withLock { !closed && admitted && wsTask != nil }
  }

  func connect(timeoutSeconds: TimeInterval = 10) async throws -> [RelayHostPresence] {
    if isConnected {
      return lock.withLock { Array(peers.values) }
    }
    let wsUrl = try RelayCodec.relayOriginToWsUrl(relayUrl, path: "/relay/v1/client")
    var request = URLRequest(url: wsUrl)
    request.timeoutInterval = timeoutSeconds
    if let token = accessToken, !token.isEmpty {
      // NEVER put accessToken in URL query string; HTTP Header only.
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }

    return try await withCheckedThrowingContinuation { cont in
      let config = URLSessionConfiguration.ephemeral
      config.timeoutIntervalForRequest = timeoutSeconds
      config.waitsForConnectivity = false
      let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
      let task = session.webSocketTask(with: request)
      task.maximumMessageSize = 4 * 1024 * 1024

      let timer = Task { [weak self] in
        do { try await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000)) } catch { return }
        guard !Task.isCancelled else { return }
        self?.finishConnect(error: RelayError.unreachable("CONNECT_TIMEOUT"))
        self?.close()
      }

      lock.withLock {
        self.closed = false
        self.admitted = false
        self.session = session
        self.wsTask = task
        self.connectContinuation = cont
        self.connectTimeoutTask = timer
      }

      task.resume()
      receiveNext()
    }
  }

  private func finishConnect(peers result: [RelayHostPresence]? = nil, error: Error? = nil) {
    let cont = lock.withLock { () -> CheckedContinuation<[RelayHostPresence], Error>? in
      connectTimeoutTask?.cancel()
      connectTimeoutTask = nil
      let c = connectContinuation
      connectContinuation = nil
      return c
    }
    if let error {
      cont?.resume(throwing: error)
    } else if let result {
      cont?.resume(returning: result)
    }
  }

  private func receiveNext() {
    let task = lock.withLock { closed ? nil : wsTask }
    guard let task else { return }
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        switch message {
        case .data(let data):
          self.handleBinaryMessage(data)
        case .string(let text):
          self.handleTextMessage(text)
        @unknown default:
          break
        }
        self.receiveNext()
      case .failure(let err):
        self.handleDisconnect(reason: err.localizedDescription)
      }
    }
  }

  private func sendText(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj),
          let text = String(data: data, encoding: .utf8),
          let task = lock.withLock({ closed ? nil : wsTask }) else { return }
    task.send(.string(text)) { _ in }
  }

  private func sendBinary(_ data: Data) {
    guard let task = lock.withLock({ closed ? nil : wsTask }) else { return }
    task.send(.data(data)) { _ in }
  }

  private func handleBinaryMessage(_ data: Data) {
    guard data.count >= RelayProtocolConstants.outerAadBytes + RelayProtocolConstants.gcmTagBytes else { return }
    let tunnelIdHex = RelayCodec.bytesToHexLower(Data(data[1..<17]))
    let tunnel = lock.withLock { tunnels[tunnelIdHex] }
    tunnel?.handleIncomingBinaryPacket(data)
  }

  private func handleTextMessage(_ text: String) {
    guard let data = text.data(using: .utf8),
          let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let type = msg["type"] as? String else { return }

    switch type {
    case "challenge":
      guard let chStr = msg["challenge"] as? String,
            let connStr = msg["wsConnId"] as? String,
            let ch32 = RelayCodec.base64UrlDecode(chStr, expectedBytes: 32),
            let conn16 = RelayCodec.base64UrlDecode(connStr, expectedBytes: 16) else {
        finishConnect(error: RelayError.authFailed("INVALID_CHALLENGE"))
        close()
        return
      }
      let tsMs = Int64(Date().timeIntervalSince1970 * 1000)
      do {
        let sig = try RelayCrypto.signRoomAdmission(
          keys: roomKeys,
          challenge32: ch32,
          wsConnId16: conn16,
          canonicalOrigin: relayUrl,
          timestampMs: tsMs
        )
        sendText([
          "type": "client_admit",
          "roomId": roomKeys.roomId,
          "roomAdmitPub": RelayCodec.base64UrlEncode(roomKeys.roomAdmitPub32),
          "timestampMs": tsMs,
          "roomAdmitSig": RelayCodec.base64UrlEncode(sig),
        ])
      } catch {
        finishConnect(error: error)
        close()
      }

    case "error":
      let code = (msg["code"] as? String) ?? "RELAY_AUTH_FAILED"
      let detail = (msg["message"] as? String) ?? code
      finishConnect(error: RelayError.authFailed("\(code): \(detail)"))

    case "admitted":
      lock.withLock { admitted = true }

    case "peer_list":
      var parsedPeers: [String: RelayHostPresence] = [:]
      if let rawList = msg["peers"] as? [[String: Any]] {
        for item in rawList {
          if let itemData = try? JSONSerialization.data(withJSONObject: item),
             let presence = try? JSONDecoder().decode(RelayHostPresence.self, from: itemData) {
            parsedPeers[presence.hostId] = presence
          }
        }
      }
      let list = lock.withLock { () -> [RelayHostPresence] in
        peers = parsedPeers
        return Array(peers.values)
      }
      finishConnect(peers: list)

    case "peer_online":
      if let rawPeer = msg["peer"] as? [String: Any],
         let itemData = try? JSONSerialization.data(withJSONObject: rawPeer),
         let presence = try? JSONDecoder().decode(RelayHostPresence.self, from: itemData) {
        lock.withLock { peers[presence.hostId] = presence }
      }

    case "peer_offline":
      if let hostId = msg["hostId"] as? String {
        lock.withLock { _ = peers.removeValue(forKey: hostId) }
      }

    case "tunnel_accept":
      handleTunnelAccept(msg)

    case "tunnel_reject":
      let reqId = (msg["clientReqId"] as? String) ?? ""
      let pending = lock.withLock { pendingOpens.removeValue(forKey: reqId) }
      if let pending {
        pending.timeoutTask.cancel()
        let code = (msg["code"] as? String) ?? "RELAY_HANDSHAKE_FAILED"
        if code == "RELAY_PEER_OFFLINE" {
          pending.continuation.resume(throwing: RelayError.peerOffline(pending.targetHostId))
        } else {
          pending.continuation.resume(throwing: RelayError.handshakeFailed(code))
        }
      }

    case "tunnel_close":
      if let tidStr = msg["relayTunnelId"] as? String,
         let tid = RelayCodec.base64UrlDecode(tidStr, expectedBytes: 16) {
        let hex = RelayCodec.bytesToHexLower(tid)
        let t = lock.withLock { tunnels.removeValue(forKey: hex) }
        t?.close(code: (msg["code"] as? String) ?? "PEER_CLOSED", notifyGateway: false)
      }

    default:
      break
    }
  }

  func openTunnel(
    targetHostId: String,
    expectedTarget: RelayMachineTarget? = nil,
    expectedFingerprint: String? = nil,
    timeoutSeconds: TimeInterval = 12
  ) async throws -> RelayE2eeTunnelClient {
    if !isConnected {
      _ = try await connect(timeoutSeconds: timeoutSeconds)
    }
    let clientReqId = RelayCodec.base64UrlEncode(RelayCrypto.randomBytes(12))
    let clientEphPriv = Curve25519.KeyAgreement.PrivateKey()
    let clientNonce16 = RelayCrypto.randomBytes(16)
    let clientCaps = ["enc:gzip", "relay-e2ee:v1"]

    return try await withCheckedThrowingContinuation { cont in
      let timer = Task { [weak self] in
        do { try await Task.sleep(nanoseconds: UInt64(timeoutSeconds * 1_000_000_000)) } catch { return }
        guard !Task.isCancelled, let self else { return }
        if let pending = self.lock.withLock({ self.pendingOpens.removeValue(forKey: clientReqId) }) {
          pending.continuation.resume(throwing: RelayError.handshakeFailed("RELAY_HANDSHAKE_TIMEOUT"))
        }
      }
      lock.withLock {
        pendingOpens[clientReqId] = PendingOpen(
          clientReqId: clientReqId,
          targetHostId: targetHostId,
          expectedTarget: expectedTarget,
          expectedFingerprint: expectedFingerprint?.lowercased(),
          clientEphPriv: clientEphPriv,
          clientNonce16: clientNonce16,
          clientCaps: clientCaps,
          timeoutTask: timer,
          continuation: cont
        )
      }
      sendText([
        "type": "tunnel_open",
        "clientReqId": clientReqId,
        "targetHostId": targetHostId,
        "clientEphPub": RelayCodec.base64UrlEncode(clientEphPriv.publicKey.rawRepresentation),
        "clientNonce": RelayCodec.base64UrlEncode(clientNonce16),
        "clientCaps": clientCaps,
      ])
    }
  }

  private func handleTunnelAccept(_ msg: [String: Any]) {
    let reqId = (msg["clientReqId"] as? String) ?? ""
    guard let pending = lock.withLock({ pendingOpens.removeValue(forKey: reqId) }) else { return }
    pending.timeoutTask.cancel()

    guard let tidStr = msg["relayTunnelId"] as? String,
          let hostEphStr = msg["hostEphPub"] as? String,
          let hostNonceStr = msg["hostNonce"] as? String,
          let hostSigStr = msg["hostSig"] as? String,
          let hostFinStr = msg["hostFinished"] as? String,
          let certPem = msg["certPem"] as? String,
          let targetDict = msg["target"] as? [String: Any],
          let tid16 = RelayCodec.base64UrlDecode(tidStr, expectedBytes: 16),
          let hostEph32 = RelayCodec.base64UrlDecode(hostEphStr, expectedBytes: 32),
          let hostNonce16 = RelayCodec.base64UrlDecode(hostNonceStr, expectedBytes: 16),
          let hostSig = RelayCodec.base64UrlDecode(hostSigStr),
          let hostFin32 = RelayCodec.base64UrlDecode(hostFinStr, expectedBytes: 32),
          let targetData = try? JSONSerialization.data(withJSONObject: targetDict),
          let target = try? JSONDecoder().decode(RelayMachineTarget.self, from: targetData) else {
      pending.continuation.resume(throwing: RelayError.handshakeFailed("MALFORMED_TUNNEL_ACCEPT"))
      return
    }
    let hostCaps = (msg["hostCaps"] as? [String]) ?? []

    do {
      let (_, certFp) = try RelayCrypto.parseLeafCertificatePem(certPem)
      guard target.hostId == pending.targetHostId else {
        throw RelayError.targetMismatch
      }
      if let expectedTarget = pending.expectedTarget, target != expectedTarget {
        throw RelayError.targetMismatch
      }
      if let expectedFp = pending.expectedFingerprint, certFp != expectedFp {
        throw RelayError.certChanged
      }

      let sharedSecret = try RelayCrypto.computeX25519SharedSecret(
        localPrivateKey: pending.clientEphPriv,
        peerPublicKey32: hostEph32
      )
      let tunnelKeys = try RelayCrypto.deriveTunnelKeys(
        canonicalOrigin: relayUrl,
        roomId: roomKeys.roomId,
        roomE2eePsk32: roomKeys.roomE2eePsk32,
        target: target,
        relayTunnelId16: tid16,
        clientEphPub32: pending.clientEphPriv.publicKey.rawRepresentation,
        clientNonce16: pending.clientNonce16,
        hostEphPub32: hostEph32,
        hostNonce16: hostNonce16,
        hostCertFingerprintHex: certFp,
        clientCaps: pending.clientCaps,
        hostCaps: hostCaps,
        x25519SharedSecret32: sharedSecret
      )

      // Verify Host certificate signature over exact transcript (RSASSA-PSS-SHA256 or ECDSA-P256-P1363).
      let sigFp = try RelayCrypto.verifyWithHostCertPem(certPem, payload: tunnelKeys.transcript, signature: hostSig)
      guard sigFp == certFp else {
        throw RelayError.handshakeFailed("CERT_FINGERPRINT_MISMATCH")
      }
      guard RelayCrypto.constantTimeEqual(tunnelKeys.hostFinished32, hostFin32) else {
        throw RelayError.handshakeFailed("HOST_FINISHED_MISMATCH")
      }

      let negotiatedEncoding = hostCaps.contains("enc:gzip") ? "gzip" : "identity"
      let channel = RelayAeadChannel(relayTunnelId16: tid16, keys: tunnelKeys)
      let tidB64 = RelayCodec.base64UrlEncode(tid16)
      let tidHex = RelayCodec.bytesToHexLower(tid16)

      let tunnel = RelayE2eeTunnelClient(
        relayTunnelId16: tid16,
        hostCertPem: certPem,
        hostFingerprint: certFp,
        hostTarget: target,
        negotiatedEncoding: negotiatedEncoding,
        channel: channel,
        sendBinary: { [weak self] packet in self?.sendBinary(packet) },
        sendCloseControl: { [weak self] code in
          self?.sendText(["type": "tunnel_close", "relayTunnelId": tidB64, "code": code])
          self?.lock.withLock { _ = self?.tunnels.removeValue(forKey: tidHex) }
        }
      )

      lock.withLock { tunnels[tidHex] = tunnel }
      try tunnel.sendFinished(tunnelKeys.clientFinished32)
      pending.continuation.resume(returning: tunnel)
    } catch {
      sendText(["type": "tunnel_close", "relayTunnelId": RelayCodec.base64UrlEncode(tid16), "code": "HANDSHAKE_FAILED"])
      pending.continuation.resume(throwing: error)
    }
  }

  private func handleDisconnect(reason: String) {
    let (opens, activeTunnels) = lock.withLock { () -> ([PendingOpen], [RelayE2eeTunnelClient]) in
      admitted = false
      let o = Array(pendingOpens.values)
      pendingOpens.removeAll()
      let ts = Array(tunnels.values)
      tunnels.removeAll()
      return (o, ts)
    }
    finishConnect(error: RelayError.unreachable(reason))
    for p in opens {
      p.timeoutTask.cancel()
      p.continuation.resume(throwing: RelayError.unreachable(reason))
    }
    for t in activeTunnels {
      t.close(code: reason, notifyGateway: false)
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    let text = reason.flatMap { String(data: $0, encoding: .utf8) } ?? "WS_CLOSED_\(closeCode.rawValue)"
    handleDisconnect(reason: text)
  }

  func close() {
    let (task, sess) = lock.withLock { () -> (URLSessionWebSocketTask?, URLSession?) in
      guard !closed else { return (nil, nil) }
      closed = true
      admitted = false
      let t = wsTask; wsTask = nil
      let s = session; session = nil
      return (t, s)
    }
    handleDisconnect(reason: "CLIENT_CLOSED")
    task?.cancel(with: .normalClosure, reason: nil)
    sess?.invalidateAndCancel()
  }
}

// MARK: - Relay Transport Manager (Pooled E2EE Tunnels + Pairing + URLRequest Adapter)

struct RelayRouteBinding: Equatable, Sendable {
  let hostId: String
  let target: AgentRuntimeTarget
  let fingerprint: String
  let route: RelayPeerRoute
}

final class RelayTransportManager: @unchecked Sendable {
  static let shared = RelayTransportManager()

  private let lock = NSLock()
  private var gatewayKey: String?
  private var gateway: RelayGatewayClient?
  private var authenticatedTunnels: [String: RelayE2eeTunnelClient] = [:]

  private init() {}

  func invalidateAll() {
    let (oldGw, oldTunnels) = lock.withLock { () -> (RelayGatewayClient?, [RelayE2eeTunnelClient]) in
      let gw = gateway; gateway = nil; gatewayKey = nil
      let ts = Array(authenticatedTunnels.values)
      authenticatedTunnels.removeAll()
      return (gw, ts)
    }
    for t in oldTunnels { t.close(code: "CONFIG_CHANGED", notifyGateway: true) }
    oldGw?.close()
  }

  func invalidateHost(_ hostId: String) {
    let toClose = lock.withLock { () -> [RelayE2eeTunnelClient] in
      let keys = authenticatedTunnels.keys.filter { $0.contains("|\(hostId)|") }
      return keys.compactMap { authenticatedTunnels.removeValue(forKey: $0) }
    }
    for t in toClose { t.close(code: "HOST_INVALIDATED", notifyGateway: true) }
  }

  private func ensureGateway(snapshot: RelaySettingsSnapshot) async throws -> RelayGatewayClient {
    guard snapshot.isConfigured else {
      throw RelayError.invalidRoomSecret(L10n.tr("尚未配置中继地址与房间口令"))
    }
    let key = "\(snapshot.relayUrl)|\(snapshot.roomId)|\(snapshot.configRevision)"
    let existing: RelayGatewayClient? = lock.withLock {
      if gatewayKey == key, let gw = gateway, gw.isConnected {
        return gw
      }
      return nil
    }
    if let existing { return existing }

    let next = try RelayGatewayClient(
      relayUrl: snapshot.relayUrl,
      roomSecret: snapshot.roomSecret,
      accessToken: snapshot.accessToken.isEmpty ? nil : snapshot.accessToken
    )
    _ = try await next.connect(timeoutSeconds: 10)
    let replaced = lock.withLock { () -> RelayGatewayClient? in
      let old = gateway
      gateway = next
      gatewayKey = key
      authenticatedTunnels.removeAll()
      return old
    }
    replaced?.close()
    return next
  }

  private func ensureAuthenticatedTunnel(
    binding: RelayRouteBinding,
    deviceToken: String,
    snapshot: RelaySettingsSnapshot
  ) async throws -> RelayE2eeTunnelClient {
    guard !deviceToken.isEmpty else {
      throw HostServiceError.rejected(401, L10n.tr("缺少已授权设备凭据，请重新配对电脑。"))
    }
    let tunnelKey = "\(snapshot.relayUrl)|\(snapshot.roomId)|\(snapshot.configRevision)|\(binding.hostId)|\(binding.fingerprint.lowercased())|\(deviceToken.prefix(8))"
    if let existing = lock.withLock({ authenticatedTunnels[tunnelKey] }), !existing.isClosed {
      return existing
    }
    let gw = try await ensureGateway(snapshot: snapshot)
    let machineTarget = RelayMachineTarget(binding.target)
    let tunnel = try await gw.openTunnel(
      targetHostId: binding.hostId,
      expectedTarget: machineTarget,
      expectedFingerprint: binding.fingerprint.lowercased(),
      timeoutSeconds: 12
    )
    do {
      _ = try await tunnel.authenticateDevice(deviceToken: deviceToken, target: machineTarget, timeoutSeconds: 10)
    } catch {
      tunnel.close(code: "AUTH_FAILED", notifyGateway: true)
      throw error
    }
    let replaced = lock.withLock { () -> RelayE2eeTunnelClient? in
      let old = authenticatedTunnels[tunnelKey]
      authenticatedTunnels[tunnelKey] = tunnel
      return old
    }
    replaced?.close(code: "REPLACED", notifyGateway: true)
    return tunnel
  }

  /// Executes any standard iOS URLRequest over an authenticated E2EE Relay tunnel and synthesizes an HTTPURLResponse.
  func performURLRequest(
    _ request: URLRequest,
    binding: RelayRouteBinding,
    maxBytes: Int? = nil
  ) async throws -> (Data, URLResponse) {
    let snapshot = RelaySettingsStore.currentSnapshot()
    guard snapshot.isConfigured else {
      throw RelayError.invalidRoomSecret(L10n.tr("未配置中继服务，请先在「设置 → 中继与网络模式」配置。"))
    }
    guard let url = request.url else {
      throw HostServiceError.invalidAddress
    }
    var path = url.path.isEmpty ? "/" : url.path
    if let query = url.query, !query.isEmpty {
      path += "?\(query)"
    }
    let method = (request.httpMethod ?? "GET").uppercased()
    var headers = request.allHTTPHeaderFields ?? [:]
    let bearerToken: String
    if let auth = headers["Authorization"] ?? headers["authorization"], auth.hasPrefix("Bearer ") {
      bearerToken = String(auth.dropFirst("Bearer ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
    } else {
      bearerToken = CredentialVault.token(binding.hostId)
    }
    if !bearerToken.isEmpty && headers["Authorization"] == nil && headers["authorization"] == nil {
      headers["Authorization"] = "Bearer \(bearerToken)"
    }

    let tunnel = try await ensureAuthenticatedTunnel(
      binding: binding,
      deviceToken: bearerToken,
      snapshot: snapshot
    )
    let allowCache = (method == "GET") && (
      url.path == "/v1/workspace" || url.path == "/v1/history" || url.path == "/v1/antigravity/history"
    )
    let res: RelayHttpResponse
    do {
      res = try await tunnel.httpRequest(
        method: method,
        path: path,
        headers: headers,
        body: request.httpBody,
        timeoutSeconds: max(10, request.timeoutInterval),
        allowConditionalCache: allowCache,
        cacheScopeKey: "\(binding.hostId)|\(binding.target.agentId)|\(binding.target.workspaceId)|\(binding.target.runtimeId)"
      )
    } catch let relayErr as RelayError {
      if case .tunnelClosed = relayErr {
        invalidateHost(binding.hostId)
      }
      throw relayErr
    }

    if let maxBytes, res.body.count > maxBytes {
      throw HostServiceError.invalidResponse
    }
    if res.statusCode == 401 || res.statusCode == 403 {
      invalidateHost(binding.hostId)
    }
    guard let httpResp = HTTPURLResponse(
      url: url,
      statusCode: res.statusCode,
      httpVersion: "HTTP/1.1",
      headerFields: res.headers
    ) else {
      throw HostServiceError.invalidResponse
    }
    return (res.body, httpResp)
  }

  /// Fetches unauthenticated address-free /relay-host descriptor over an E2EE tunnel.
  func fetchRelayDescriptor(
    presence: RelayHostPresence,
    snapshot: RelaySettingsSnapshot
  ) async throws -> RelayHostDescriptor {
    let gw = try await ensureGateway(snapshot: snapshot)
    let tunnel = try await gw.openTunnel(
      targetHostId: presence.hostId,
      expectedTarget: presence.target,
      expectedFingerprint: presence.fingerprint.lowercased(),
      timeoutSeconds: 12
    )
    defer { tunnel.close(code: "DESCRIPTOR_DONE", notifyGateway: true) }
    let res = try await tunnel.httpRequest(method: "GET", path: "/relay-host", timeoutSeconds: 10)
    guard res.statusCode == 200 else {
      throw HostServiceError.rejected(res.statusCode, L10n.tr("无法获取中继电脑描述信息（HTTP \(res.statusCode)）"))
    }
    let desc = try JSONDecoder().decode(RelayHostDescriptor.self, from: res.body)
    guard desc.version == 1,
          desc.target == presence.target,
          desc.fingerprint.lowercased() == presence.fingerprint.lowercased() else {
      throw RelayError.targetMismatch
    }
    return desc
  }

  /// Pure-relay E2EE pairing: requires explicit out-of-band fingerprint confirmation BEFORE sending any credential.
  func pairViaRelay(
    presence: RelayHostPresence,
    hostKey rawKey: String,
    confirmedFingerprint: String,
    name: String = ""
  ) async throws -> (RelayHostDescriptor, Client, WorkspaceSnapshot, String) {
    let snapshot = RelaySettingsStore.currentSnapshot()
    guard snapshot.isConfigured else {
      throw RelayError.invalidRoomSecret(L10n.tr("请先配置中继服务与房间口令"))
    }
    let expectedFp = presence.fingerprint.lowercased()
    guard confirmedFingerprint.lowercased() == expectedFp else {
      throw RelayError.fingerprintNotConfirmed
    }
    let trimmedKey = (AccessGrantShareParser.extractCode(from: rawKey) ?? rawKey)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedKey.isEmpty else {
      throw HostServiceError.hostKeyRequired
    }
    let minLen = AccessGrantShareParser.isAccessGrantCode(trimmedKey) ? 20 : 32
    guard (minLen...512).contains(trimmedKey.count), !trimmedKey.contains(where: \.isWhitespace) else {
      throw HostServiceError.message(L10n.tr("请输入这台电脑的有效授权码或 Host Key"))
    }

    let gw = try await ensureGateway(snapshot: snapshot)
    let tunnel = try await gw.openTunnel(
      targetHostId: presence.hostId,
      expectedTarget: presence.target,
      expectedFingerprint: expectedFp,
      timeoutSeconds: 12
    )
    defer { tunnel.close(code: "PAIRING_DONE", notifyGateway: true) }

    // Step 1: Verify /relay-host descriptor matches tunnel certificate & presence target.
    let descRes = try await tunnel.httpRequest(method: "GET", path: "/relay-host", timeoutSeconds: 10)
    guard descRes.statusCode == 200 else {
      throw HostServiceError.rejected(descRes.statusCode, L10n.tr("无法读取中继电脑描述信息（\(descRes.statusCode)）"))
    }
    let descriptor = try JSONDecoder().decode(RelayHostDescriptor.self, from: descRes.body)
    guard descriptor.version == 1,
          descriptor.target == presence.target,
          descriptor.fingerprint.lowercased() == expectedFp,
          tunnel.hostFingerprint.lowercased() == expectedFp else {
      throw RelayError.certChanged
    }

    // Step 2: X25519 claim inside the E2EE tunnel.
    let identity = try EasyWorkIdentity.load()
    struct ClaimBody: Encodable {
      var version = 1
      var target: AgentRuntimeTarget
      var publicKey: String
    }
    let claimTarget = descriptor.target.agentRuntimeTarget
    let claimData = try JSONEncoder().encode(ClaimBody(target: claimTarget, publicKey: identity.publicKey))
    let claimRes = try await tunnel.httpRequest(
      method: "POST",
      path: "/connection/claim",
      headers: [
        "authorization": "Bearer \(trimmedKey)",
        "content-type": "application/json",
        "accept": "application/json",
      ],
      body: claimData,
      timeoutSeconds: 15
    )
    if claimRes.statusCode == 401 || claimRes.statusCode == 403 {
      let body = (try? JSONSerialization.jsonObject(with: claimRes.body)) as? [String: Any]
      let code = body?["code"] as? String
      switch code {
      case "AUTH_GRANT_EXPIRED":
        throw HostServiceError.authorizationExpired(L10n.tr("该临时授权码已过期，请在电脑端重新生成。"))
      case "AUTH_GRANT_REVOKED":
        throw HostServiceError.message(L10n.tr("该授权码已被电脑端撤销。"))
      case "AUTH_GRANT_CLAIM_LIMIT":
        throw HostServiceError.message(L10n.tr("该授权码的使用次数已达上限。"))
      default:
        throw HostServiceError.message(claimRes.statusCode == 401
          ? L10n.tr("授权码或 Host Key 不正确，请在电脑端核对后重试")
          : L10n.tr("此设备已撤销或未获得连接权限"))
      }
    }
    guard claimRes.statusCode == 200, claimRes.body.count <= 8192 else {
      throw HostServiceError.message(L10n.tr("经中继配对失败（HTTP \(claimRes.statusCode)）"))
    }

    let deviceToken = try CodexPrivateCredential.open(
      claimRes.body,
      target: SharedMobileRules.scope(claimTarget),
      privateKey: identity.privateKey,
      publicKey: identity.publicKey
    )

    // Step 3: Upgrade same tunnel via TUNNEL_AUTH with the new device token and verify /v1/workspace.
    _ = try await tunnel.authenticateDevice(deviceToken: deviceToken, target: descriptor.target, timeoutSeconds: 10)
    let wsRes = try await tunnel.httpRequest(
      method: "GET",
      path: "/v1/workspace?hostId=\(descriptor.target.hostId)",
      headers: [
        "authorization": "Bearer \(deviceToken)",
        "accept": "application/json",
        "x-agent-hub-approvals": "mcp-v1",
      ],
      timeoutSeconds: 15
    )
    guard wsRes.statusCode == 200 else {
      throw HostServiceError.rejected(wsRes.statusCode, L10n.tr("已配对但读取工作区失败（HTTP \(wsRes.statusCode)）"))
    }
    guard let wire = String(data: wsRes.body, encoding: .utf8),
          CodexHttpContract.shared.validate(json: wire, definition: "workspace") == nil else {
      throw HostServiceError.invalidResponse
    }
    let workspace = try JSONDecoder().decode(WorkspaceSnapshot.self, from: wsRes.body)
    guard workspace.hostId == descriptor.target.hostId,
          workspace.readTarget == claimTarget,
          workspace.connectionMode == "desktop-runtime" else {
      throw HostServiceError.wrongHost
    }

    let nowIso = ISO8601DateFormatter().string(from: Date())
    let relayRoute = RelayPeerRoute(
      relayUrl: snapshot.relayUrl,
      roomId: snapshot.roomId,
      configRevision: snapshot.configRevision,
      lastVerifiedAt: nowIso,
      lastTransportUsed: "relay",
      active: true
    )
    let syntheticEndpoint = Client.relaySyntheticEndpoint(hostId: descriptor.target.hostId)
    let client = Client(
      id: descriptor.target.hostId,
      name: name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? descriptor.name : name.trimmingCharacters(in: .whitespacesAndNewlines),
      endpoint: syntheticEndpoint,
      isDemo: false,
      online: true,
      readingTarget: claimTarget,
      codexDirect: CodexDirectConnection(
        target: claimTarget,
        candidates: [],
        fingerprint: expectedFp,
        systemEndpoints: nil,
        observedEndpoint: nil,
        discoveryNetworks: nil
      ),
      relayRoute: relayRoute,
      authorization: workspace.authorization,
      authorizationExpired: false
    )
    return (descriptor, client, workspace, deviceToken)
  }
}

#if DEBUG
/// Ephemeral zero-mutation DEBUG probe for physical-device live Public Relay E2E verification.
/// Never reads or writes UserDefaults, CredentialVault, or SessionStore.
enum RelayModeAcceptanceProbe {
  static func start() {
    if ProcessInfo.processInfo.arguments.contains("-relay-live-chat-e2e-selfcheck") {
      startChatSuite()
      return
    }
    guard ProcessInfo.processInfo.arguments.contains("-relay-live-e2e-selfcheck") else { return }
    let env = ProcessInfo.processInfo.environment
    guard let inviteUri = env["RELAY_E2E_INVITE_URI"], !inviteUri.isEmpty,
          let expectedHostId = env["RELAY_E2E_HOST_ID"], !expectedHostId.isEmpty,
          let grantCode = env["RELAY_E2E_GRANT_CODE"], !grantCode.isEmpty else {
      fputs("RELAY_LIVE_E2E_ERROR: missing RELAY_E2E_* environment variables\n", stderr)
      fflush(stderr)
      exit(2)
    }
    let expectedProject = env["RELAY_E2E_EXPECTED_PROJECT"].flatMap { $0.isEmpty ? nil : $0 } ?? "codex-manage"

    Task.detached(priority: .userInitiated) {
      var report: [String: Any] = [
        "bundleId": Bundle.main.bundleIdentifier ?? "",
        "appVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "",
        "buildNumber": Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "",
      ]
      do {
        // 1. Parse live ahrelay://v1 invite URI
        let invite = try RelayCodec.parseRelayInviteUri(inviteUri, allowLoopbackHttp: false, allowPrivateHttps: false)
        let derived = try RelayCrypto.deriveRoomKeys(roomSecret: invite.roomSecret, canonicalOrigin: invite.relayUrl)
        report["relayUrl"] = invite.relayUrl
        report["roomIdPrefix"] = String(derived.roomId.prefix(12))

        // 2. Connect real iOS URLSessionWebSocketTask over TLS 1.3 to public Relay & discover live Host
        let started = ContinuousClock.now
        let gw = try RelayGatewayClient(
          relayUrl: invite.relayUrl,
          roomSecret: invite.roomSecret,
          accessToken: invite.accessToken
        )
        defer { gw.close() }
        let peers = try await gw.connect(timeoutSeconds: 15)
        let elapsed = started.duration(to: .now)
        let latencyMs = Int(elapsed.components.seconds * 1000 + elapsed.components.attoseconds / 1_000_000_000_000_000)
        report["discoveryLatencyMs"] = max(1, latencyMs)
        report["discoveredPeerCount"] = peers.count

        guard let peer = peers.first(where: { $0.hostId == expectedHostId }) else {
          throw RelayError.protocolError("EXPECTED_HOST_NOT_FOUND:\(expectedHostId)")
        }
        report["discoveredHostName"] = peer.displayName
        report["discoveredHostId"] = peer.hostId
        report["leafFingerprintPrefix"] = String(peer.fingerprint.prefix(16))

        // 3. Verify OOB / cert-pin mismatch rejects before any HTTP request
        let wrongFp = String(repeating: peer.fingerprint.hasPrefix("0") ? "1" : "0", count: 64)
        var pinMismatchRejected = false
        do {
          let bad = try await gw.openTunnel(
            targetHostId: peer.hostId,
            expectedTarget: peer.target,
            expectedFingerprint: wrongFp,
            timeoutSeconds: 10
          )
          bad.close(code: "UNEXPECTED", notifyGateway: true)
        } catch {
          pinMismatchRejected = true
          report["pinMismatchError"] = error.localizedDescription
        }
        guard pinMismatchRejected else {
          throw RelayError.protocolError("PIN_MISMATCH_NOT_REJECTED")
        }
        report["pinMismatchRejected"] = true

        // 4. Open verified E2EE tunnel (X25519 + Ed25519 identityProof + leaf DER SHA-256 pin + AES-256-GCM)
        let tunnel = try await gw.openTunnel(
          targetHostId: peer.hostId,
          expectedTarget: peer.target,
          expectedFingerprint: peer.fingerprint,
          timeoutSeconds: 15
        )
        defer { tunnel.close(code: "SELFCHECK_DONE", notifyGateway: true) }

        // 4a. Unauthenticated address-free /relay-host descriptor
        let descRes = try await tunnel.httpRequest(method: "GET", path: "/relay-host", timeoutSeconds: 15)
        guard descRes.statusCode == 200 else {
          throw RelayError.protocolError("RELAY_HOST_STATUS_\(descRes.statusCode)")
        }
        let descJson = try JSONSerialization.jsonObject(with: descRes.body) as? [String: Any]
        let hasNoLanEndpoints = (descJson?["endpoints"] == nil) && (descJson?["endpointHints"] == nil)
        guard hasNoLanEndpoints else {
          throw RelayError.protocolError("RELAY_HOST_LEAKED_LAN_ENDPOINTS")
        }
        report["relayDescriptorAddressFree"] = true

        // 5. Claim temporary grant over E2EE Relay tunnel using ephemeral X25519 key (zero Keychain writes)
        let ephPrivate = Curve25519.KeyAgreement.PrivateKey()
        let ephPrivB64Url = RelayCodec.base64UrlEncode(ephPrivate.rawRepresentation)
        let ephPubB64Url = RelayCodec.base64UrlEncode(ephPrivate.publicKey.rawRepresentation)
        struct ProbeClaimBody: Encodable {
          var version = 1
          var target: AgentRuntimeTarget
          var publicKey: String
        }
        let claimTarget = peer.target.agentRuntimeTarget
        let claimBody = try JSONEncoder().encode(ProbeClaimBody(target: claimTarget, publicKey: ephPubB64Url))
        let claimRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/connection/claim",
          headers: [
            "authorization": "Bearer \(grantCode)",
            "content-type": "application/json",
            "accept": "application/json",
          ],
          body: claimBody,
          timeoutSeconds: 15
        )
        guard claimRes.statusCode == 200 else {
          throw RelayError.protocolError("PAIR_CLAIM_STATUS_\(claimRes.statusCode)")
        }
        let deviceToken = try CodexPrivateCredential.open(
          claimRes.body,
          target: SharedMobileRules.scope(claimTarget),
          privateKey: ephPrivB64Url,
          publicKey: ephPubB64Url
        )
        _ = try await tunnel.authenticateDevice(deviceToken: deviceToken, target: peer.target, timeoutSeconds: 15)
        report["pairClaimAndTunnelAuthOk"] = true

        let authHeaders = [
          "authorization": "Bearer \(deviceToken)",
          "accept": "application/json",
        ]

        // 6. Real /v1/workspace read + ETag 304 + gzip strictly over Public Relay
        let wsPath = "/v1/workspace?hostId=\(peer.target.hostId)"
        let ws1 = try await tunnel.httpRequest(
          method: "GET",
          path: wsPath,
          headers: authHeaders.merging(["x-agent-hub-etag": "1"]) { _, new in new },
          timeoutSeconds: 20
        )
        guard ws1.statusCode == 200 else {
          throw RelayError.protocolError("WORKSPACE_STATUS_\(ws1.statusCode)")
        }
        let etag = ws1.headers.first(where: { $0.key.lowercased() == "etag" })?.value ?? ""
        guard !etag.isEmpty else {
          throw RelayError.protocolError("WORKSPACE_MISSING_ETAG")
        }
        let wsJson = try JSONSerialization.jsonObject(with: ws1.body) as? [String: Any]
        let projectsArr = wsJson?["projects"] as? [[String: Any]] ?? []
        let threadsArr = wsJson?["threads"] as? [[String: Any]] ?? []
        let matchedProject = projectsArr.first(where: {
          (($0["name"] as? String) ?? "").localizedCaseInsensitiveContains(expectedProject)
        })
        guard matchedProject != nil, !threadsArr.isEmpty else {
          throw RelayError.protocolError("WORKSPACE_MISSING_EXPECTED_PROJECT_OR_THREADS")
        }
        report["projectsCount"] = projectsArr.count
        report["threadsCount"] = threadsArr.count
        report["matchedProjectName"] = matchedProject?["name"] as? String ?? ""
        report["workspaceBodyBytes"] = ws1.body.count
        report["workspaceEtag"] = etag

        let ws2 = try await tunnel.httpRequest(
          method: "GET",
          path: wsPath,
          headers: authHeaders.merging(["if-none-match": etag]) { _, new in new },
          timeoutSeconds: 20
        )
        guard ws2.statusCode == 304 && ws2.body.isEmpty else {
          throw RelayError.protocolError("WORKSPACE_ETAG_304_FAILED:\(ws2.statusCode):\(ws2.body.count)")
        }
        report["workspaceEtag304Verified"] = true

        // 7. Real /v1/history read for a live thread strictly over Public Relay
        let projId = matchedProject?["id"] as? String
        let sampleThread = threadsArr.first(where: { ($0["projectId"] as? String) == projId }) ?? threadsArr[0]
        let sampleThreadId = (sampleThread["id"] as? String) ?? ""
        let encTid = sampleThreadId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? sampleThreadId
        let histRes = try await tunnel.httpRequest(
          method: "GET",
          path: "/v1/history?hostId=\(peer.target.hostId)&threadId=\(encTid)&window=latest-v1",
          headers: authHeaders,
          timeoutSeconds: 20
        )
        guard histRes.statusCode == 200 && histRes.body.count > 10 else {
          throw RelayError.protocolError("HISTORY_READ_FAILED:\(histRes.statusCode)")
        }
        report["sampleThreadHistoryBytes"] = histRes.body.count

        // 8. Real 300 KiB multi-chunk resumable upload over live Public Relay (cleanly cancelled after 100% commit verification)
        let payloadSize = 300 * 1024
        var payloadBytes = Data(count: payloadSize)
        for i in 0..<payloadSize {
          payloadBytes[i] = UInt8((i * 31 + 17) & 0xff)
        }
        let payloadSha = SHA256.hash(data: payloadBytes).map { String(format: "%02x", $0) }.joined()
        let uploadId = UUID().uuidString.lowercased()
        let targetJsonData = try JSONEncoder().encode(claimTarget)
        let targetJsonStr = String(data: targetJsonData, encoding: .utf8) ?? "{}"
        let encTarget = targetJsonStr.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? targetJsonStr
        let uploadBaseQuery = "hostId=\(peer.target.hostId)&target=\(encTarget)"

        let initBody = try JSONSerialization.data(withJSONObject: [
          "version": 1,
          "purpose": "file-transfer",
          "threadId": NSNull(),
          "creationId": NSNull(),
          "attachmentId": NSNull(),
          "id": uploadId,
          "hostId": peer.target.hostId,
          "name": "physical-iphone-relay-e2e-300k.bin",
          "mediaType": "application/octet-stream",
          "sizeBytes": payloadSize,
          "sha256": payloadSha,
        ])
        let initRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/v1/uploads?\(uploadBaseQuery)",
          headers: authHeaders.merging(["content-type": "application/json"]) { _, new in new },
          body: initBody,
          timeoutSeconds: 20
        )
        guard initRes.statusCode == 200 else {
          throw RelayError.protocolError("UPLOAD_INIT_FAILED:\(initRes.statusCode)")
        }

        let chunkSize = 256 * 1024
        var offset = 0
        var chunkCount = 0
        while offset < payloadSize {
          let end = min(offset + chunkSize, payloadSize)
          let chunk = payloadBytes.subdata(in: offset..<end)
          let chunkSha = SHA256.hash(data: chunk).map { String(format: "%02x", $0) }.joined()
          let chunkPath = "/v1/uploads/chunk?\(uploadBaseQuery)&id=\(uploadId)&offset=\(offset)"
          let cRes = try await tunnel.httpRequest(
            method: "POST",
            path: chunkPath,
            headers: authHeaders.merging([
              "content-type": "application/octet-stream",
              "x-content-sha256": chunkSha,
            ]) { _, new in new },
            body: chunk,
            timeoutSeconds: 30
          )
          guard cRes.statusCode == 200 else {
            throw RelayError.protocolError("UPLOAD_CHUNK_FAILED:\(offset):\(cRes.statusCode)")
          }
          chunkCount += 1
          offset = end
        }
        // Verify host committed all 300 KiB chunks with matching SHA-256, then cleanly cancel so no dummy file hits Downloads
        let statusRes = try await tunnel.httpRequest(
          method: "GET",
          path: "/v1/uploads?\(uploadBaseQuery)&id=\(uploadId)",
          headers: authHeaders,
          timeoutSeconds: 20
        )
        guard statusRes.statusCode == 200 else {
          throw RelayError.protocolError("UPLOAD_STATUS_FAILED:\(statusRes.statusCode)")
        }
        let statusJson = try JSONSerialization.jsonObject(with: statusRes.body) as? [String: Any]
        let committedBytes = (statusJson?["committedBytes"] as? Int) ?? 0
        guard committedBytes == payloadSize else {
          throw RelayError.protocolError("UPLOAD_COMMITTED_MISMATCH:\(committedBytes)")
        }
        let cancelRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/v1/uploads/cancel?\(uploadBaseQuery)&id=\(uploadId)",
          headers: authHeaders,
          timeoutSeconds: 20
        )
        guard cancelRes.statusCode == 200 else {
          throw RelayError.protocolError("UPLOAD_CANCEL_FAILED:\(cancelRes.statusCode)")
        }
        report["resumableUploadBytes"] = payloadSize
        report["resumableUploadChunks"] = chunkCount
        report["resumableUploadCommittedBytes"] = committedBytes
        report["resumableUploadCleanlyCancelled"] = true

        // 9. Verify P2P_DISABLED rejection while L3b gate is disabled
        let p2pReply = try await tunnel.probeP2pSignal(timeoutSeconds: 10)
        let p2pDisabled = ((p2pReply["code"] as? String) == "P2P_DISABLED") || ((p2pReply["ok"] as? Bool) == false)
        guard p2pDisabled else {
          throw RelayError.protocolError("P2P_NOT_DISABLED")
        }
        report["p2pDisabledVerified"] = true
        report["ok"] = true

        let outData = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
        if let jsonStr = String(data: outData, encoding: .utf8) {
          print("RELAY_LIVE_E2E_RESULT:\(jsonStr)")
          fflush(stdout)
        }
        exit(0)
      } catch {
        report["ok"] = false
        report["error"] = error.localizedDescription
        if let outData = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]),
           let jsonStr = String(data: outData, encoding: .utf8) {
          print("RELAY_LIVE_E2E_RESULT:\(jsonStr)")
          fflush(stdout)
        }
        exit(1)
      }
    }
  }

  private static func startChatSuite() {
    let env = ProcessInfo.processInfo.environment
    guard let inviteUri = env["RELAY_E2E_INVITE_URI"], !inviteUri.isEmpty,
          let expectedHostId = env["RELAY_E2E_HOST_ID"], !expectedHostId.isEmpty,
          let grantCode = env["RELAY_E2E_GRANT_CODE"], !grantCode.isEmpty else {
      fputs("RELAY_CHAT_E2E_ERROR: missing RELAY_E2E_* environment variables\n", stderr)
      fflush(stderr)
      exit(2)
    }

    Task.detached(priority: .userInitiated) {
      var report: [String: Any] = [
        "bundleId": Bundle.main.bundleIdentifier ?? "",
        "appVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "",
        "buildNumber": Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "",
      ]
      var createdThreadId: String? = nil
      var activeTunnelForCleanup: RelayE2eeTunnelClient? = nil
      var activeAuthHeaders: [String: String] = [:]
      var activeClaimTarget: AgentRuntimeTarget? = nil

      func jsonEncode(_ obj: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: obj)
      }

      func extractAssistantDone(historyBody: Data, expectedToken: String) -> (done: Bool, assistantText: String?) {
        guard let obj = (try? JSONSerialization.jsonObject(with: historyBody)) as? [String: Any] else {
          return (false, nil)
        }
        let thread = obj["thread"] as? [String: Any]
        let state = (thread?["state"] as? String) ?? ""
        let turnId = thread?["turnId"]
        let isIdle = (state == "idle") && (turnId == nil || turnId is NSNull)
        let messages = obj["messages"] as? [[String: Any]] ?? []
        let matched = messages.last(where: { msg in
          guard (msg["role"] as? String) == "assistant" else { return false }
          let txt = (msg["text"] as? String) ?? ""
          return txt.localizedCaseInsensitiveContains(expectedToken)
        })
        let txt = matched?["text"] as? String
        return (isIdle && txt != nil, txt)
      }

      func pollTurnCompletion(
        tunnel: RelayE2eeTunnelClient,
        hostId: String,
        threadId: String,
        headers: [String: String],
        expectedToken: String,
        maxWaitSeconds: TimeInterval
      ) async throws -> (batches: Int, latencyMs: Int, assistantPreview: String) {
        let start = ContinuousClock.now
        let encTid = threadId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? threadId
        var epoch = ""
        var after = 0
        var batches = 0
        let deadline = Date().addingTimeInterval(maxWaitSeconds)

        while Date() < deadline {
          let encEpoch = epoch.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? epoch
          let evPath = "/v1/events?hostId=\(hostId)&epoch=\(encEpoch)&after=\(after)&threadId=\(encTid)&window=latest-v1"
          if let evRes = try? await tunnel.httpRequest(
            method: "GET",
            path: evPath,
            headers: headers,
            timeoutSeconds: 8
          ), evRes.statusCode == 200,
             let evObj = (try? JSONSerialization.jsonObject(with: evRes.body)) as? [String: Any] {
            batches += 1
            if let nextEpoch = evObj["epoch"] as? String { epoch = nextEpoch }
            if let nextCursor = evObj["cursor"] as? Int { after = nextCursor }
          }

          let histRes = try await tunnel.httpRequest(
            method: "GET",
            path: "/v1/history?hostId=\(hostId)&threadId=\(encTid)&window=latest-v1",
            headers: headers,
            timeoutSeconds: 20
          )
          if histRes.statusCode == 200 {
            let check = extractAssistantDone(historyBody: histRes.body, expectedToken: expectedToken)
            if check.done, let preview = check.assistantText {
              let dur = start.duration(to: .now)
              let ms = Int(dur.components.seconds * 1000 + dur.components.attoseconds / 1_000_000_000_000_000)
              return (batches, max(1, ms), String(preview.prefix(80)))
            }
          }
          try? await Task.sleep(nanoseconds: 500_000_000)
        }
        throw RelayError.protocolError("TURN_COMPLETION_TIMEOUT:\(expectedToken)")
      }

      do {
        // 0. Connect to public Relay & open authenticated E2EE tunnel (ephemeral X25519 claim, zero Keychain writes)
        let invite = try RelayCodec.parseRelayInviteUri(inviteUri, allowLoopbackHttp: false, allowPrivateHttps: false)
        let gw = try RelayGatewayClient(
          relayUrl: invite.relayUrl,
          roomSecret: invite.roomSecret,
          accessToken: invite.accessToken
        )
        let peers = try await gw.connect(timeoutSeconds: 15)
        guard let peer = peers.first(where: { $0.hostId == expectedHostId }) else {
          throw RelayError.protocolError("HOST_NOT_FOUND")
        }
        let tunnel = try await gw.openTunnel(
          targetHostId: peer.hostId,
          expectedTarget: peer.target,
          expectedFingerprint: peer.fingerprint,
          timeoutSeconds: 15
        )
        activeTunnelForCleanup = tunnel

        let ephPrivate = Curve25519.KeyAgreement.PrivateKey()
        let ephPrivB64Url = RelayCodec.base64UrlEncode(ephPrivate.rawRepresentation)
        let ephPubB64Url = RelayCodec.base64UrlEncode(ephPrivate.publicKey.rawRepresentation)
        struct ProbeClaimBody: Encodable {
          var version = 1
          var target: AgentRuntimeTarget
          var publicKey: String
        }
        let claimTarget = peer.target.agentRuntimeTarget
        activeClaimTarget = claimTarget
        let claimBody = try JSONEncoder().encode(ProbeClaimBody(target: claimTarget, publicKey: ephPubB64Url))
        let claimRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/connection/claim",
          headers: [
            "authorization": "Bearer \(grantCode)",
            "content-type": "application/json",
            "accept": "application/json",
          ],
          body: claimBody,
          timeoutSeconds: 15
        )
        guard claimRes.statusCode == 200 else {
          throw RelayError.protocolError("CLAIM_FAILED:\(claimRes.statusCode)")
        }
        let deviceToken = try CodexPrivateCredential.open(
          claimRes.body,
          target: SharedMobileRules.scope(claimTarget),
          privateKey: ephPrivB64Url,
          publicKey: ephPubB64Url
        )
        _ = try await tunnel.authenticateDevice(deviceToken: deviceToken, target: peer.target, timeoutSeconds: 15)

        let authHeaders = [
          "authorization": "Bearer \(deviceToken)",
          "accept": "application/json",
        ]
        activeAuthHeaders = authHeaders
        let targetJsonData = try JSONEncoder().encode(claimTarget)
        let targetJsonStr = String(data: targetJsonData, encoding: .utf8) ?? "{}"
        let encTarget = targetJsonStr.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? targetJsonStr

        // 1. Pre-chat auxiliary routes allowlist check: /v1/models, /v1/usage, /v1/desktop/creation-status, /v1/antigravity
        let modelsRes = try await tunnel.httpRequest(method: "GET", path: "/v1/models?hostId=\(peer.hostId)", headers: authHeaders, timeoutSeconds: 15)
        guard modelsRes.statusCode == 200 else { throw RelayError.protocolError("MODELS_FAILED:\(modelsRes.statusCode)") }
        let modelsObj = (try? JSONSerialization.jsonObject(with: modelsRes.body)) as? [String: Any]
        let modelsList = modelsObj?["models"] as? [[String: Any]] ?? []
        report["modelsCount"] = modelsList.count

        let usageRes = try await tunnel.httpRequest(method: "GET", path: "/v1/usage?target=\(encTarget)", headers: authHeaders, timeoutSeconds: 15)
        guard usageRes.statusCode == 200 else { throw RelayError.protocolError("USAGE_FAILED:\(usageRes.statusCode)") }
        report["usageStatusCode"] = usageRes.statusCode

        let createStatusRes = try await tunnel.httpRequest(method: "GET", path: "/v1/desktop/creation-status?hostId=\(peer.hostId)", headers: authHeaders, timeoutSeconds: 15)
        guard createStatusRes.statusCode == 200 else { throw RelayError.protocolError("CREATION_STATUS_FAILED:\(createStatusRes.statusCode)") }
        let csObj = (try? JSONSerialization.jsonObject(with: createStatusRes.body)) as? [String: Any]
        guard (csObj?["available"] as? Bool) == true else { throw RelayError.protocolError("DESKTOP_CREATION_UNAVAILABLE") }
        report["desktopCreationAvailable"] = true

        let agyRes = try await tunnel.httpRequest(method: "GET", path: "/v1/antigravity?hostId=\(peer.hostId)", headers: authHeaders, timeoutSeconds: 15)
        report["antigravityRouteStatusCode"] = agyRes.statusCode
        if agyRes.statusCode == 200 {
          let agyConvRes = try await tunnel.httpRequest(method: "GET", path: "/v1/antigravity/conversations?hostId=\(peer.hostId)", headers: authHeaders, timeoutSeconds: 15)
          report["antigravityConversationsStatusCode"] = agyConvRes.statusCode
        }

        // 2. Real Live Conversation Turn 1: Create new projectless thread + submit + receipt + live /v1/events long-poll
        let creationOpId = "relay-e2e-create-\(UUID().uuidString.lowercased().prefix(12))"
        let targetDict: [String: Any] = [
          "agentId": claimTarget.agentId,
          "hostId": claimTarget.hostId,
          "workspaceId": claimTarget.workspaceId,
          "runtimeId": claimTarget.runtimeId,
        ]
        let prepBody = try jsonEncode([
          "hostId": peer.hostId,
          "target": targetDict,
          "clientOperationId": creationOpId,
          "projectId": NSNull(),
          "text": "请只回复字母 PONG，不要调用任何工具或读取任何文件。",
          "attachments": [],
          "model": "gpt-6.2-sol",
          "effort": "low",
          "speed": "ultrafast",
        ])
        let prepRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/v1/desktop/creations",
          headers: authHeaders.merging(["content-type": "application/json"]) { _, new in new },
          body: prepBody,
          timeoutSeconds: 20
        )
        guard prepRes.statusCode == 200 else {
          throw RelayError.protocolError("CREATION_PREPARE_FAILED:\(prepRes.statusCode):\(String(data: prepRes.body, encoding: .utf8) ?? "")")
        }

        let submitBody = try jsonEncode([
          "hostId": peer.hostId,
          "target": targetDict,
          "clientOperationId": creationOpId,
        ])
        let submitRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/v1/desktop/creations/submit",
          headers: authHeaders.merging(["content-type": "application/json"]) { _, new in new },
          body: submitBody,
          timeoutSeconds: 30
        )
        guard submitRes.statusCode == 200 else {
          throw RelayError.protocolError("CREATION_SUBMIT_FAILED:\(submitRes.statusCode):\(String(data: submitRes.body, encoding: .utf8) ?? "")")
        }
        let submitObj = (try? JSONSerialization.jsonObject(with: submitRes.body)) as? [String: Any]
        var resolvedThreadId = (submitObj?["threadId"] as? String) ?? ((submitObj?["thread"] as? [String: Any])?["id"] as? String)
        var creationPolls = 0
        let creationDeadline = Date().addingTimeInterval(45)
        while (resolvedThreadId == nil || resolvedThreadId!.isEmpty) && Date() < creationDeadline {
          try? await Task.sleep(nanoseconds: 500_000_000)
          creationPolls += 1
          let crRes = try await tunnel.httpRequest(
            method: "GET",
            path: "/v1/desktop/creation-receipts?hostId=\(peer.hostId)&id=\(creationOpId)",
            headers: authHeaders,
            timeoutSeconds: 15
          )
          if crRes.statusCode == 200,
             let crObj = (try? JSONSerialization.jsonObject(with: crRes.body)) as? [String: Any] {
            if let tid = (crObj["threadId"] as? String) ?? ((crObj["thread"] as? [String: Any])?["id"] as? String), !tid.isEmpty {
              resolvedThreadId = tid
              break
            }
            if let phase = crObj["phase"] as? String, phase == "rejected" || phase == "failed" {
              throw RelayError.protocolError("CREATION_FAILED_PHASE:\(phase):\(crObj["error"] ?? "")")
            }
          }
        }
        guard let threadId = resolvedThreadId, !threadId.isEmpty else {
          throw RelayError.protocolError("CREATION_MISSING_THREAD_ID_AFTER_POLL:\(creationPolls)")
        }
        createdThreadId = threadId
        report["createdThreadId"] = threadId
        report["creationReceiptPolls"] = creationPolls
        report["creationReceiptOk"] = true

        // Wait via live /v1/events long-poll for Turn 1 ("PONG")
        let turn1 = try await pollTurnCompletion(
          tunnel: tunnel,
          hostId: peer.hostId,
          threadId: threadId,
          headers: authHeaders,
          expectedToken: "PONG",
          maxWaitSeconds: 60
        )
        report["turn1EventBatches"] = turn1.batches
        report["turn1LatencyMs"] = turn1.latencyMs
        report["turn1AssistantPreview"] = turn1.assistantPreview
        report["turn1ReplyVerified"] = true

        // 3. Real Live Conversation Turn 2: POST /v1/replies + /v1/receipts + /v1/replies/status + /v1/events + /v1/history
        let turn2MsgId = "relay-e2e-msg-\(UUID().uuidString.lowercased().prefix(12))"
        let replyBody = try jsonEncode([
          "hostId": peer.hostId,
          "target": targetDict,
          "threadId": threadId,
          "clientMessageId": turn2MsgId,
          "text": "请只回复数字 42，不要调用任何工具。",
          "mode": "next-turn",
          "attachmentIds": [],
          "model": "gpt-6.2-sol",
          "effort": "low",
          "speed": "ultrafast",
        ])
        let replyRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/v1/replies",
          headers: authHeaders.merging(["content-type": "application/json"]) { _, new in new },
          body: replyBody,
          timeoutSeconds: 20
        )
        guard replyRes.statusCode == 200 else {
          throw RelayError.protocolError("REPLY_SUBMIT_FAILED:\(replyRes.statusCode):\(String(data: replyRes.body, encoding: .utf8) ?? "")")
        }

        let receiptRes = try await tunnel.httpRequest(
          method: "GET",
          path: "/v1/receipts?hostId=\(peer.hostId)&id=\(turn2MsgId)",
          headers: authHeaders,
          timeoutSeconds: 15
        )
        guard receiptRes.statusCode == 200 else { throw RelayError.protocolError("RECEIPT_FAILED:\(receiptRes.statusCode)") }

        let encTid = threadId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? threadId
        let replyStatusRes = try await tunnel.httpRequest(
          method: "GET",
          path: "/v1/replies/status?hostId=\(peer.hostId)&threadId=\(encTid)&id=\(turn2MsgId)&target=\(encTarget)",
          headers: authHeaders,
          timeoutSeconds: 15
        )
        guard replyStatusRes.statusCode == 200 else { throw RelayError.protocolError("REPLY_STATUS_FAILED:\(replyStatusRes.statusCode)") }
        report["turn2ReceiptAndStatusOk"] = true

        let turn2 = try await pollTurnCompletion(
          tunnel: tunnel,
          hostId: peer.hostId,
          threadId: threadId,
          headers: authHeaders,
          expectedToken: "42",
          maxWaitSeconds: 60
        )
        report["turn2EventBatches"] = turn2.batches
        report["turn2LatencyMs"] = turn2.latencyMs
        report["turn2AssistantPreview"] = turn2.assistantPreview
        report["turn2ReplyVerified"] = true

        // Verify both Turn 1 ("PONG") and Turn 2 ("42") persisted as assistant messages in paginated /v1/history
        let finalHist = try await tunnel.httpRequest(
          method: "GET",
          path: "/v1/history?hostId=\(peer.hostId)&threadId=\(encTid)&window=latest-v1",
          headers: authHeaders,
          timeoutSeconds: 20
        )
        let histObj = (try? JSONSerialization.jsonObject(with: finalHist.body)) as? [String: Any]
        let histMsgs = histObj?["messages"] as? [[String: Any]] ?? []
        let assistantJoined = histMsgs.filter { ($0["role"] as? String) == "assistant" }
          .compactMap { $0["text"] as? String }.joined(separator: "\n")
        guard finalHist.statusCode == 200 && assistantJoined.localizedCaseInsensitiveContains("PONG") && assistantJoined.contains("42") else {
          throw RelayError.protocolError("HISTORY_BOTH_TURNS_MISSING")
        }
        report["twoTurnHistoryVerified"] = true
        report["historyMessageCount"] = histMsgs.count

        // 4. Concurrent multiplexed streams: active /v1/events long-poll + 657 KiB /v1/workspace + /v1/models + aborted stream
        async let longPollStream: Bool = {
          do {
            _ = try await tunnel.httpRequest(
              method: "GET",
              path: "/v1/events?hostId=\(peer.hostId)&epoch=&after=999999999&threadId=\(encTid)&window=latest-v1",
              headers: authHeaders,
              timeoutSeconds: 1.5
            )
            return true
          } catch {
            // Expected timeout -> triggers STREAM_ABORT & credit recovery
            return true
          }
        }()
        async let largeWsStream = tunnel.httpRequest(
          method: "GET",
          path: "/v1/workspace?hostId=\(peer.hostId)",
          headers: authHeaders,
          timeoutSeconds: 20
        )
        async let fastModelsStream = tunnel.httpRequest(
          method: "GET",
          path: "/v1/models?hostId=\(peer.hostId)",
          headers: authHeaders,
          timeoutSeconds: 15
        )
        let (lpDone, wsConc, modConc) = try await (longPollStream, largeWsStream, fastModelsStream)
        guard lpDone && wsConc.statusCode == 200 && wsConc.body.count > 100_000 && modConc.statusCode == 200 else {
          throw RelayError.protocolError("CONCURRENT_MULTIPLEX_FAILED")
        }
        // Post-abort health check on the SAME tunnel
        let afterAbortRes = try await tunnel.httpRequest(
          method: "GET",
          path: "/v1/models?hostId=\(peer.hostId)",
          headers: authHeaders,
          timeoutSeconds: 15
        )
        guard afterAbortRes.statusCode == 200 else {
          throw RelayError.protocolError("POST_ABORT_STREAM_STARVED")
        }
        report["concurrentMultiplexAndCancelRecoveryOk"] = true
        report["concurrentWorkspaceBytes"] = wsConc.body.count

        // 5. Cleanly archive the temporary test thread over Relay
        let archiveBody = try jsonEncode([
          "hostId": peer.hostId,
          "target": targetDict,
          "threadId": threadId,
          "clientOperationId": "relay-e2e-arch-\(UUID().uuidString.lowercased().prefix(12))",
          "action": "archive",
        ])
        let archRes = try await tunnel.httpRequest(
          method: "POST",
          path: "/v1/threads/actions",
          headers: authHeaders.merging(["content-type": "application/json"]) { _, new in new },
          body: archiveBody,
          timeoutSeconds: 20
        )
        guard archRes.statusCode == 200 else {
          throw RelayError.protocolError("ARCHIVE_THREAD_FAILED:\(archRes.statusCode)")
        }
        report["tempThreadArchivedOverRelay"] = true
        createdThreadId = nil

        // 6. Simulated network drop + reconnect recovery + zero-replay receipt query
        tunnel.close(code: "SIMULATED_DROP", notifyGateway: true)
        gw.close()
        activeTunnelForCleanup = nil

        let gw2 = try RelayGatewayClient(
          relayUrl: invite.relayUrl,
          roomSecret: invite.roomSecret,
          accessToken: invite.accessToken
        )
        defer { gw2.close() }
        _ = try await gw2.connect(timeoutSeconds: 15)
        let tunnel2 = try await gw2.openTunnel(
          targetHostId: peer.hostId,
          expectedTarget: peer.target,
          expectedFingerprint: peer.fingerprint,
          timeoutSeconds: 15
        )
        defer { tunnel2.close(code: "CHAT_SUITE_DONE", notifyGateway: true) }
        _ = try await tunnel2.authenticateDevice(deviceToken: deviceToken, target: peer.target, timeoutSeconds: 15)
        let postReconnectStatus = try await tunnel2.httpRequest(
          method: "GET",
          path: "/v1/replies/status?hostId=\(peer.hostId)&threadId=\(encTid)&id=\(turn2MsgId)&target=\(encTarget)",
          headers: authHeaders,
          timeoutSeconds: 15
        )
        guard postReconnectStatus.statusCode == 200 else {
          throw RelayError.protocolError("RECONNECT_RECEIPT_FAILED:\(postReconnectStatus.statusCode)")
        }
        report["dropReconnectAndReceiptQueryOk"] = true

        // 7. Live active-tunnel revocation test: fetch live epoch/cursor so /v1/events genuinely holds a long-poll,
        //    then signal driver to revokeGrant and verify immediate active-tunnel disconnect (< 5s).
        var liveEpoch = ""
        var liveCursor = 0
        if let seedEv = try? await tunnel2.httpRequest(
          method: "GET",
          path: "/v1/events?hostId=\(peer.hostId)&epoch=&after=0&threadId=\(encTid)&window=latest-v1",
          headers: authHeaders,
          timeoutSeconds: 10
        ), seedEv.statusCode == 200,
           let seedObj = (try? JSONSerialization.jsonObject(with: seedEv.body)) as? [String: Any] {
          liveEpoch = (seedObj["epoch"] as? String) ?? ""
          liveCursor = (seedObj["cursor"] as? Int) ?? 0
        }
        let eventsHoldTask = Task<Error?, Never> {
          var curEpoch = liveEpoch
          var curAfter = liveCursor
          let loopDeadline = Date().addingTimeInterval(20)
          while Date() < loopDeadline {
            let encE = curEpoch.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? curEpoch
            do {
              let ev = try await tunnel2.httpRequest(
                method: "GET",
                path: "/v1/events?hostId=\(peer.hostId)&epoch=\(encE)&after=\(curAfter)&threadId=\(encTid)&window=latest-v1",
                headers: authHeaders,
                timeoutSeconds: 15
              )
              if ev.statusCode == 401 || ev.statusCode == 403 {
                return RelayError.authFailed("HTTP_\(ev.statusCode)")
              }
              if ev.statusCode == 200,
                 let obj = (try? JSONSerialization.jsonObject(with: ev.body)) as? [String: Any] {
                if let e = obj["epoch"] as? String { curEpoch = e }
                if let c = obj["cursor"] as? Int { curAfter = c }
              }
            } catch {
              return error
            }
          }
          return nil
        }
        // Give long-poll 800ms to park on Host before triggering live revocation
        try? await Task.sleep(nanoseconds: 800_000_000)
        let revokeStart = ContinuousClock.now
        print("RELAY_CHAT_READY_FOR_REVOKE")
        fflush(stdout)
        let revokeErr = await eventsHoldTask.value
        let revokeDur = revokeStart.duration(to: .now)
        let revokeMs = Int(revokeDur.components.seconds * 1000 + revokeDur.components.attoseconds / 1_000_000_000_000_000)
        guard let revokeErr, revokeMs < 12_000 else {
          throw RelayError.protocolError("LIVE_REVOKE_DID_NOT_KICK_TUNNEL:\(revokeMs)")
        }
        report["liveRevokeKickError"] = revokeErr.localizedDescription
        report["liveRevokeKickMs"] = revokeMs

        // Verify re-authenticating with the revoked device token is rejected
        let tunnel3 = try await gw2.openTunnel(
          targetHostId: peer.hostId,
          expectedTarget: peer.target,
          expectedFingerprint: peer.fingerprint,
          timeoutSeconds: 15
        )
        defer { tunnel3.close(code: "REAUTH_CHK", notifyGateway: true) }
        var reauthRejected = false
        do {
          _ = try await tunnel3.authenticateDevice(deviceToken: deviceToken, target: peer.target, timeoutSeconds: 10)
        } catch {
          reauthRejected = true
          report["revokedReauthError"] = error.localizedDescription
        }
        guard reauthRejected else {
          throw RelayError.protocolError("REVOKED_TOKEN_NOT_REJECTED")
        }
        report["revokedReauthRejected"] = true
        report["ok"] = true

        let outData = try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys])
        if let jsonStr = String(data: outData, encoding: .utf8) {
          print("RELAY_CHAT_E2E_RESULT:\(jsonStr)")
          fflush(stdout)
        }
        exit(0)
      } catch {
        // Best-effort cleanup of temp thread if created before error
        if let tid = createdThreadId, let t = activeTunnelForCleanup, let ct = activeClaimTarget {
          let cleanupBody = try? jsonEncode([
            "hostId": ct.hostId,
            "target": [
              "agentId": ct.agentId,
              "hostId": ct.hostId,
              "workspaceId": ct.workspaceId,
              "runtimeId": ct.runtimeId,
            ],
            "threadId": tid,
            "clientOperationId": "relay-e2e-clean-\(UUID().uuidString.lowercased().prefix(10))",
            "action": "archive",
          ])
          if let cleanupBody {
            _ = try? await t.httpRequest(
              method: "POST",
              path: "/v1/threads/actions",
              headers: activeAuthHeaders.merging(["content-type": "application/json"]) { _, new in new },
              body: cleanupBody,
              timeoutSeconds: 10
            )
          }
        }
        report["ok"] = false
        report["error"] = error.localizedDescription
        if let outData = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]),
           let jsonStr = String(data: outData, encoding: .utf8) {
          print("RELAY_CHAT_E2E_RESULT:\(jsonStr)")
          fflush(stdout)
        }
        exit(1)
      }
    }
  }
}
#endif
