import Foundation
import CryptoKit
import Network
import Combine
import MobileCore
import Darwin

struct ParsedAccessGrantShare: Equatable, Sendable {
  var name: String?
  var endpoints: [String]
  var fingerprintPrefix: String?
  var code: String?
}

enum AccessGrantShareParser {
  static func isAccessGrantCode(_ raw: String) -> Bool {
    AccessGrantRules.shared.isAccessGrantCode(raw: raw)
  }

  static func extractCode(from raw: String) -> String? {
    AccessGrantRules.shared.extractCode(raw: raw)
  }

  static func parse(_ raw: String) -> ParsedAccessGrantShare? {
    guard let parsed = AccessGrantRules.shared.parse(raw: raw) else { return nil }
    return ParsedAccessGrantShare(
      name: parsed.name,
      endpoints: parsed.endpoints,
      fingerprintPrefix: parsed.fingerprintPrefix,
      code: parsed.code)
  }
}

// Versioned domain binding is shared; CryptoKit remains the native key-agreement/AEAD implementation.
enum CodexPrivateCredential {
  static func open(_ data: Data, target: TargetScope, privateKey: String, publicKey: String) throws -> String {
    guard let json = String(data: data, encoding: .utf8),
      PrivateConnectionRules.shared.replyMatches(json: json, captured: target, publicKey: publicKey) else { throw HostServiceError.invalidResponse }
    struct Reply: Decodable { var ephemeralPublicKey: String; var nonce: String; var ciphertext: String }
    let reply = try JSONDecoder().decode(Reply.self, from: data)
    func raw(_ value: String, count: Int? = nil) throws -> Data {
      guard let bytes = Data(base64URL: value), bytes.base64URL == value, count == nil || bytes.count == count else { throw HostServiceError.invalidResponse }
      return bytes
    }
    let key = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: raw(privateKey, count: 32))
    guard key.publicKey.rawRepresentation == (try raw(publicKey, count: 32)) else { throw HostServiceError.invalidResponse }
    let secret = try key.sharedSecretFromKeyAgreement(with: Curve25519.KeyAgreement.PublicKey(rawRepresentation: raw(reply.ephemeralPublicKey, count: 32)))
    let context = Data(PrivateConnectionRules.shared.context(target: target, publicKey: publicKey).utf8)
    let derived = secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data(), sharedInfo: context, outputByteCount: 32)
    let ciphertext = try raw(reply.ciphertext)
    guard (17...1024).contains(ciphertext.count) else { throw HostServiceError.invalidResponse }
    let box = try AES.GCM.SealedBox(nonce: AES.GCM.Nonce(data: raw(reply.nonce, count: 12)), ciphertext: ciphertext.dropLast(16), tag: ciphertext.suffix(16))
    let clear = try AES.GCM.open(box, using: derived, authenticating: context)
    guard let token = String(data: clear, encoding: .utf8), token.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else { throw HostServiceError.invalidResponse }
    return token
  }
}

struct HostDiscoveryNetwork: Codable, Equatable, Sendable { var address: String; var cidr: String }

/// Both adapters decode the same authenticated network snapshot. Optional
/// metadata rejection never revokes the underlying connection or clears cache.
enum AuthenticatedHostDiscoveryNetworks {
  static func read(_ data: Data, target: AgentRuntimeTarget?) throws -> [HostDiscoveryNetwork] {
    guard let target, let wire = String(data: data, encoding: .utf8),
      CodexDiscoveryContract.shared.validateNamed(json: wire, definition: "discoveryNetworks") == nil else { throw HostServiceError.invalidResponse }
    struct Snapshot: Decodable { var version: Int; var target: AgentRuntimeTarget; var networks: [HostDiscoveryNetwork] }
    let snapshot = try JSONDecoder().decode(Snapshot.self, from: data)
    guard snapshot.version == 1, snapshot.target == target else { throw HostServiceError.wrongHost }
    guard snapshot.networks.allSatisfy({ $0.scope != nil }) else { throw HostServiceError.invalidResponse }
    return snapshot.networks
  }
}

struct CodexDirectConnection: Codable, Equatable, Sendable {
  typealias Network = HostDiscoveryNetwork
  var target: AgentRuntimeTarget
  var candidates: [AgentConnectionCandidate]
  var fingerprint: String
  var systemEndpoints: [String]? = nil
  // A TLS-verified route learned independently of the Host advertisement (v1 max 32).
  var observedEndpoint: String? = nil
  // Learned through this saved target's authenticated, certificate-checked
  // connection. Removing the record removes its network hints as well.
  var discoveryNetworks: [Network]? = nil
  var observedRoute: String? { observedEndpoint.flatMap { try? EasyWorkPairing.localEndpoint($0).absoluteString } }
  var systemRoutes: [String] { (systemEndpoints ?? []).prefix(4).compactMap { CodexRouteRules.shared.systemEndpoint(value: $0) } }
}
struct CodexHostDescriptor: Codable, Sendable {
  private enum CodingKeys: String, CodingKey {
    case version, agentId, name, target, fingerprint, endpoints, endpointHints, connectionMode, token,
      systemEndpoints, discoveryNetworks
  }

  var version: Int
  var agentId: String
  var name: String
  var target: AgentRuntimeTarget
  var fingerprint: String
  var endpoints: [String]
  var endpointHints: [EasyWorkEndpointHint]?
  var connectionMode: String? = nil
  var token: String? = nil
  // Learned only from the separate authenticated routes contract; /host stays v1 compatible.
  var systemEndpoints: [String]? = nil
  // Local observation only; the public /host v1 payload remains unchanged.
  var discoveryNetworks: [HostDiscoveryNetwork]? = nil
  // Display hint supplied outside the strict v1 JSON contract.
  var advertisesAntigravity = false
  static func validatePayload(_ data: Data, allowToken: Bool = false) throws {
    guard var object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw HostServiceError.invalidResponse }
    if allowToken { object.removeValue(forKey: "token") }
    let descriptor = try JSONSerialization.data(withJSONObject: object)
    guard let json = String(data: descriptor, encoding: .utf8), CodexDiscoveryContract.shared.validate(json: json) == nil else { throw HostServiceError.invalidResponse }
  }
  static func parse(_ text: String) throws -> Self {
    guard let uri = URLComponents(string: text), uri.scheme == "codex-host", uri.host == "pair", uri.path.isEmpty,
      uri.queryItems?.count == 1, let encoded = uri.queryItems?.first, encoded.name == "descriptor",
      let data = Data(base64URL: encoded.value ?? ""), data.count <= 16384 else { throw HostServiceError.invalidAddress }
    try validatePayload(data, allowToken: true)
    let value = try JSONDecoder().decode(Self.self, from: data)
    try value.validate()
    guard let token = value.token, (32...512).contains(token.count), !token.contains(where: \.isWhitespace) else { throw HostServiceError.invalidResponse }
    return value
  }
  func validate() throws {
    guard version == 1, agentId == "codex", target.agentId == "codex", TaskNotificationValidation.target(target),
      fingerprint.range(of: "^[a-fA-F0-9]{64}$", options: .regularExpression) != nil,
      !name.isEmpty, name.count <= 256, !endpoints.isEmpty, endpoints.count <= 32, (endpointHints?.count ?? 0) <= 32 else { throw HostServiceError.invalidResponse }
    _ = try candidates()
  }
  func candidates() throws -> [AgentConnectionCandidate] {
    try EasyWorkPairing.directCandidates(endpoints, hints: endpointHints ?? [], fingerprint: fingerprint).map { value in
      var candidate = value; candidate.transportId = "codex-https"; return candidate
    }
  }
}

/// Applies the paired certificate to every Codex request, including uploads and receipts.
/// A submitted request is never retried here. Existing operation recovery owns uncertainty.
final class CodexHostRoutes: @unchecked Sendable {
  static let shared = CodexHostRoutes()
  private let lock = NSLock()
  private var pins: [String: String] = [:]
  private var relayBindings: [String: RelayRouteBinding] = [:]
  private var sessions: [String: URLSession] = [:]
  private var systemSession = URLSession(configuration: .ephemeral, delegate: CodexSystemTrust(), delegateQueue: nil)
  private let pathMonitor = NWPathMonitor()
  private var pathSignature: String?
  init() {
    pathMonitor.pathUpdateHandler = { [weak self] path in
      let signature = "\(path.status):\(path.isExpensive):\(path.isConstrained):" + path.availableInterfaces.filter { path.usesInterfaceType($0.type) }.map { "\($0.type):\($0.index)" }.sorted().joined(separator: ",")
      guard let self else { return }
      let changed = self.lock.withLock {
        defer { self.pathSignature = signature }
        return self.pathSignature != nil && self.pathSignature != signature
      }
      if changed { self.resetReadConnections() }
    }
    pathMonitor.start(queue: DispatchQueue(label: "agent-hub.codex-network-path"))
  }
  deinit { pathMonitor.cancel() }
  func resetReadConnections() {
    let previous = lock.withLock {
      let previous = Array(sessions.values) + [systemSession]
      sessions.removeAll()
      systemSession = URLSession(configuration: .ephemeral, delegate: CodexSystemTrust(), delegateQueue: nil)
      return previous
    }
    for session in previous {
      session.getAllTasks { tasks in
        for task in tasks where task.originalRequest?.httpMethod == "GET" {
          if let path = task.originalRequest?.url?.path,
            ["/v1/events", "/v1/history", "/v1/workspace", "/v1/desktop/open-status", "/v1/receipts", "/v1/replies/status"].contains(path) { task.cancel() }
        }
        // Let every submitted write finish on its original connection. Recovery
        // only rotates read connections and never retries a command.
        session.finishTasksAndInvalidate()
      }
    }
    DispatchQueue.main.async { NotificationCenter.default.post(name: Notification.Name("CodexNetworkPathChanged"), object: nil) }
  }
  private func origin(_ url: URL) -> String? {
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
    components.path = ""; components.query = nil; components.fragment = nil
    return components.url?.absoluteString
  }
  func register(_ client: Client) {
    lock.withLock {
      if let connection = client.codexDirect {
        for endpoint in connection.systemRoutes { if let url = URL(string: endpoint), let origin = origin(url) { pins.removeValue(forKey: origin) } }
        if let endpoint = connection.observedRoute, !connection.systemRoutes.contains(endpoint),
          let url = URL(string: endpoint), let origin = origin(url) { pins[origin] = connection.fingerprint }
        for candidate in connection.candidates where !connection.systemRoutes.contains(candidate.endpoint) {
          if let url = URL(string: candidate.endpoint), let origin = origin(url) { pins[origin] = connection.fingerprint }
        }
        if let route = client.relayRoute, route.active {
          let binding = RelayRouteBinding(hostId: client.id, target: connection.target, fingerprint: connection.fingerprint.lowercased(), route: route)
          let synthetic = Client.relaySyntheticEndpoint(hostId: client.id)
          if let url = URL(string: synthetic), let o = origin(url) { relayBindings[o] = binding }
          if let ep = client.endpoint, let url = URL(string: ep), let o = origin(url) { relayBindings[o] = binding }
          if let ep = connection.observedRoute, let url = URL(string: ep), let o = origin(url) { relayBindings[o] = binding }
          for candidate in connection.candidates {
            if let url = URL(string: candidate.endpoint), let o = origin(url) { relayBindings[o] = binding }
          }
        }
      }
    }
  }
  private func relayBinding(for request: URLRequest) -> RelayRouteBinding? {
    guard let url = request.url, let origin = origin(url) else { return nil }
    return lock.withLock { relayBindings[origin] }
  }
  func shouldUseRelay(for request: URLRequest) -> Bool {
    guard let url = request.url else { return false }
    if Client.isRelaySyntheticEndpoint(url.absoluteString) { return true }
    guard relayBinding(for: request) != nil else { return false }
    let snap = RelaySettingsStore.currentSnapshot()
    return snap.networkMode == .relay && snap.isConfigured
  }
  private func isNetworkTransportError(_ error: Error) -> Bool {
    if let urlErr = error as? URLError {
      switch urlErr.code {
      case .timedOut, .cannotFindHost, .cannotConnectToHost, .networkConnectionLost,
           .dnsLookupFailed, .notConnectedToInternet, .internationalRoamingOff,
           .callIsActive, .dataNotAllowed, .cannotLoadFromNetwork:
        return true
      default:
        return false
      }
    }
    return false
  }
  func session(for request: URLRequest) -> URLSession {
    lock.withLock { () -> URLSession in
      guard let url = request.url, let origin = origin(url), let fingerprint = pins[origin] else { return systemSession }
      let key = origin + "|" + fingerprint
      if let session = sessions[key] { return session }
      let session = URLSession(configuration: CodexDiscoveryAPI.directSessionConfiguration(), delegate: PairedHostTrust(endpoint: url.absoluteString, fingerprint: fingerprint), delegateQueue: nil)
      sessions[key] = session; return session
    }
  }
  func download(for request: URLRequest, totalBytes: Int64, progress: FileDownloadProgressHandler?) async throws -> (Data, URLResponse) {
    if let binding = relayBinding(for: request), shouldUseRelay(for: request) {
      let (data, response) = try await RelayTransportManager.shared.performURLRequest(request, binding: binding)
      progress?(FileDownloadProgress(phase: .downloading, receivedBytes: Int64(data.count), totalBytes: max(totalBytes, Int64(data.count))))
      return (data, response)
    }
    do {
      return try await FileDownloadOperation(totalBytes: totalBytes, progress: progress)
        .run(session: session(for: request), request: request)
    } catch {
      let snap = RelaySettingsStore.currentSnapshot()
      if snap.networkMode == .hybrid, snap.isConfigured,
         let binding = relayBinding(for: request),
         isNetworkTransportError(error) {
        let (data, response) = try await RelayTransportManager.shared.performURLRequest(request, binding: binding)
        progress?(FileDownloadProgress(phase: .downloading, receivedBytes: Int64(data.count), totalBytes: max(totalBytes, Int64(data.count))))
        return (data, response)
      }
      throw error
    }
  }
  func downloadToFile(for request: URLRequest, destination: URL, totalBytes: Int64, progress: FileDownloadProgressHandler?) async throws -> URLResponse {
    if let binding = relayBinding(for: request), shouldUseRelay(for: request) {
      let (data, response) = try await RelayTransportManager.shared.performURLRequest(request, binding: binding)
      try data.write(to: destination, options: [.atomic])
      progress?(FileDownloadProgress(phase: .downloading, receivedBytes: Int64(data.count), totalBytes: max(totalBytes, Int64(data.count))))
      return response
    }
    do {
      return try await FileDownloadOperation(totalBytes: totalBytes, progress: progress)
        .runToFile(session: session(for: request), request: request, destination: destination)
    } catch {
      let snap = RelaySettingsStore.currentSnapshot()
      if snap.networkMode == .hybrid, snap.isConfigured,
         let binding = relayBinding(for: request),
         isNetworkTransportError(error) {
        let (data, response) = try await RelayTransportManager.shared.performURLRequest(request, binding: binding)
        try data.write(to: destination, options: [.atomic])
        progress?(FileDownloadProgress(phase: .downloading, receivedBytes: Int64(data.count), totalBytes: max(totalBytes, Int64(data.count))))
        return response
      }
      throw error
    }
  }
  func data(for request: URLRequest, maxBytes: Int? = nil) async throws -> (Data, URLResponse) {
    if let binding = relayBinding(for: request), shouldUseRelay(for: request) {
      return try await RelayTransportManager.shared.performURLRequest(request, binding: binding, maxBytes: maxBytes)
    }
    let session = session(for: request)
    let read: @Sendable () async throws -> (Data, URLResponse) = {
      if let maxBytes {
        let (bytes, response) = try await session.bytes(for: request)
        defer { bytes.task.cancel() }
        var data = Data()
        for try await byte in bytes {
          guard data.count < maxBytes else { throw HostServiceError.invalidResponse }
          data.append(byte)
        }
        return (data, response)
      }
      return try await session.data(for: request)
    }
    let performDirect: () async throws -> (Data, URLResponse) = {
      // Legacy binary uploads and downloads retain their transfer budgets.
      // A JSON control response, unlike an idle timeout, must finish even when
      // an old connection keeps delivering small amounts of data indefinitely.
      if let type = request.value(forHTTPHeaderField: "Content-Type"),
        !type.lowercased().hasPrefix("application/json") { return try await read() }
      let timeout = request.httpMethod == "GET" && request.url?.path != "/v1/events"
        ? min(request.timeoutInterval, CodexControlRequestBudget.readTimeout ?? request.timeoutInterval)
        : request.timeoutInterval
      return try await CodexControlRequestBudget.perform(timeout: timeout, operation: read)
    }
    do {
      return try await performDirect()
    } catch {
      let snap = RelaySettingsStore.currentSnapshot()
      let method = (request.httpMethod ?? "GET").uppercased()
      let safeForHybridFallback = (method == "GET" || method == "HEAD")
      if snap.networkMode == .hybrid, snap.isConfigured,
         safeForHybridFallback,
         let binding = relayBinding(for: request),
         isNetworkTransportError(error) {
        return try await RelayTransportManager.shared.performURLRequest(request, binding: binding, maxBytes: maxBytes)
      }
      throw error
    }
  }
}

enum CodexControlRequestBudget {
  @TaskLocal static var connectionDeadline: ContinuousClock.Instant?
  @TaskLocal static var readTimeout: TimeInterval?

  static func perform(timeout: TimeInterval,
    operation: @escaping @Sendable () async throws -> (Data, URLResponse)) async throws -> (Data, URLResponse) {
    let clock = ContinuousClock()
    let requestDeadline = clock.now.advanced(by: .seconds(timeout))
    let deadline = min(connectionDeadline ?? requestDeadline, requestDeadline)
    try Task.checkCancellation()
    guard clock.now < deadline else { throw URLError(.timedOut) }
    return try await withThrowingTaskGroup(of: (Data, URLResponse).self) { group in
      group.addTask { try await operation() }
      group.addTask {
        try await clock.sleep(until: deadline)
        throw URLError(.timedOut)
      }
      defer { group.cancelAll() }
      guard let response = try await group.next() else { throw URLError(.cancelled) }
      try Task.checkCancellation()
      guard clock.now < deadline else { throw URLError(.timedOut) }
      return response
    }
  }
}
/// Observe the task itself: async download(for:) does not forward intermediate
/// download delegate callbacks on all supported OS versions.
final class FileDownloadOperation: @unchecked Sendable {
  private let lock = NSLock()
  private let meter: FileDownloadMeter
  private let totalBytes: Int64
  private var task: URLSessionDownloadTask?
  private var observation: NSKeyValueObservation?
  private var cancelled = false
  init(totalBytes: Int64, progress: FileDownloadProgressHandler?) {
    self.totalBytes = totalBytes; meter = FileDownloadMeter(progress)
  }
  func run(session: URLSession, request: URLRequest) async throws -> (Data, URLResponse) {
    try await execute(session: session, request: request) { url, response in
      (try Data(contentsOf: url, options: .mappedIfSafe), response)
    }
  }
  func runToFile(session: URLSession, request: URLRequest, destination: URL) async throws -> URLResponse {
    try await execute(session: session, request: request) { url, response in
      let manager = FileManager.default
      if manager.fileExists(atPath: destination.path) { try manager.removeItem(at: destination) }
      try manager.moveItem(at: url, to: destination)
      return response
    }
  }
  private func execute<T: Sendable>(session: URLSession, request: URLRequest,
    transform: @escaping @Sendable (URL, URLResponse) throws -> T) async throws -> T {
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        let task: URLSessionDownloadTask = session.downloadTask(with: request) { [self] url, response, error in
          lock.withLock { self.observation = nil; self.task = nil }
          do {
            if let error { throw error }
            guard let url, let response else { throw HostServiceError.invalidResponse }
            // URLSession owns and removes this temporary file after this callback.
            continuation.resume(returning: try transform(url, response))
          } catch { continuation.resume(throwing: error) }
        }
        let observation: NSKeyValueObservation = task.observe(\URLSessionDownloadTask.countOfBytesReceived, options: [.new]) { [self] observedTask, _ in
          guard (observedTask.response as? HTTPURLResponse)?.statusCode == 200 else { return }
          meter.receive(observedTask.countOfBytesReceived, total: totalBytes)
        }
        lock.withLock {
          self.task = task; self.observation = observation
          if cancelled { task.cancel() }
        }
        task.resume()
      }
    } onCancel: {
      self.lock.withLock { self.cancelled = true; self.task?.cancel() }
    }
  }
}
final class CodexSystemTrust: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

enum CodexDiscoveryAPI {
  static func networks(_ session: URLSession, base: URL, token: String, host: CodexHostDescriptor) async -> [HostDiscoveryNetwork]? {
    guard !token.isEmpty else { return nil }
    do {
      var url = URLComponents(url: base.appendingPathComponent("v1/discovery/networks"), resolvingAgainstBaseURL: false)!
      url.queryItems = [URLQueryItem(name: "hostId", value: host.target.hostId)]
      // Authenticated network inventory has no descriptor-size/count ceiling.
      // Keep the same route-specific TLS delegate and request cancellation;
      // the public /host reader retains its separate 64 KiB limit.
      let (data, response) = try await session.data(for: HostService.request(url.url!, token: token), delegate: session.delegate as? URLSessionTaskDelegate)
      guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
      return try AuthenticatedHostDiscoveryNetworks.read(data, target: host.target)
    } catch { return nil } // 404/old version/offline is not an empty replacement or authorization loss.
  }
  static func systemEndpoints(_ session: URLSession, base: URL, token: String, target: AgentRuntimeTarget) async -> [String] {
    guard !token.isEmpty else { return [] }
    do {
      var url = URLComponents(url: base.appendingPathComponent("v1/connection-routes"), resolvingAgainstBaseURL: false)!
      url.queryItems = [URLQueryItem(name: "hostId", value: target.hostId)]
      let (data, response) = try await session.data(for: HostService.request(url.url!, token: token))
      guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 8192,
        let wire = String(data: data, encoding: .utf8), CodexDiscoveryContract.shared.validateNamed(json: wire, definition: "connectionRoutes") == nil else { return [] }
      struct Routes: Decodable { var target: AgentRuntimeTarget; var httpsEndpoints: [String] }
      let routes = try JSONDecoder().decode(Routes.self, from: data)
      guard routes.target == target else { return [] }
      let values = routes.httpsEndpoints.compactMap { CodexRouteRules.shared.systemEndpoint(value: $0) }
      guard values.count == routes.httpsEndpoints.count else { return [] }
      return values
    } catch { return [] } // Older Hosts have no routes endpoint; retain saved routes.
  }
  nonisolated static func directSessionConfiguration(timeout: TimeInterval? = nil) -> URLSessionConfiguration {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.connectionProxyDictionary = [:]
    if let timeout {
      configuration.timeoutIntervalForRequest = timeout
      configuration.timeoutIntervalForResource = timeout
    }
    return configuration
  }
  static func read(_ endpoint: String, fingerprint: String?, target: AgentRuntimeTarget?, token: String = "", discover: Bool = false, timeout: TimeInterval = 2, useProbeBudget: Bool = true) async throws -> CodexHostDescriptor {
    let performRead: @Sendable () async throws -> CodexHostDescriptor = {
      let url = try HostService.baseURL(endpoint)
      if fingerprint != nil || discover { _ = try EasyWorkPairing.localEndpoint(endpoint) }
      let discovered = DiscoveredHostTrust(endpoint: url)
      let delegate: any URLSessionDelegate = fingerprint.map { PairedHostTrust(endpoint: endpoint, fingerprint: $0) } ?? (discover ? discovered : CodexSystemTrust())
      let configuration = (fingerprint != nil || discover) ? directSessionConfiguration(timeout: timeout) : URLSessionConfiguration.ephemeral
      configuration.timeoutIntervalForRequest = timeout; configuration.timeoutIntervalForResource = timeout
      let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
      defer { session.invalidateAndCancel() }
      var request = HostService.request(url.appendingPathComponent("host"), token: token); request.timeoutInterval = timeout
      let startedAt = ProcessInfo.processInfo.systemUptime
      NativeReadAcceptanceTiming.discovery(endpoint, event: "start", startedAt: startedAt)
      let data: Data, response: URLResponse
      do {
        (data, response) = try await DiscoveryResponse.read(session, request: request, authenticated: !token.isEmpty && target != nil)
        NativeReadAcceptanceTiming.discovery(endpoint, event: "response", startedAt: startedAt)
      } catch {
        NativeReadAcceptanceTiming.discovery(endpoint, event: "failed", startedAt: startedAt, error: error)
        throw error
      }
      guard let http = response as? HTTPURLResponse, http.statusCode == 200, data.count <= 65536 else { throw HostServiceError.unavailable }
      try CodexHostDescriptor.validatePayload(data)
      var value = try JSONDecoder().decode(CodexHostDescriptor.self, from: data); try value.validate()
      guard target == nil || value.target == target, fingerprint == nil || value.fingerprint.lowercased() == fingerprint?.lowercased() else { throw HostServiceError.wrongHost }
      if discover { guard value.fingerprint.lowercased() == discovered.fingerprint else { throw HostServiceError.wrongHost } }
      value.advertisesAntigravity = http.value(forHTTPHeaderField: "X-Agent-Hub-Antigravity") == "1"
      value.systemEndpoints = await systemEndpoints(session, base: url, token: token, target: value.target)
      // Never expand scan scope from an unauthenticated public descriptor.
      if target != nil { value.discoveryNetworks = await networks(session, base: url, token: token, host: value) }
      return value
    }
    return useProbeBudget ? try await EasyWorkProbeBudget.shared.perform(performRead) : try await performRead()
  }
  static func readPeers(_ endpoint: String, fingerprint: String, target: AgentRuntimeTarget) async throws -> VPNPeerSnapshot {
    try await EasyWorkProbeBudget.shared.perform {
      let base = try EasyWorkPairing.localEndpoint(endpoint)
      let configuration = directSessionConfiguration(timeout: 6)
      let session = URLSession(configuration: configuration, delegate: PairedHostTrust(endpoint: endpoint, fingerprint: fingerprint), delegateQueue: nil)
      defer { session.invalidateAndCancel() }
      var url = URLComponents(url: base.appendingPathComponent("discovery/peers"), resolvingAgainstBaseURL: false)!
      url.queryItems = [URLQueryItem(name: "hostId", value: target.hostId)]
      var request = HostService.request(url.url!); request.timeoutInterval = 6
      let (data, response) = try await session.data(for: request)
      guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 32768 else { throw HostServiceError.unavailable }
      guard let json = String(data: data, encoding: .utf8), CodexDiscoveryContract.shared.validateNamed(json: json, definition: "vpnSnapshot") == nil else { throw HostServiceError.invalidResponse }
      let snapshot = try JSONDecoder().decode(VPNPeerSnapshot.self, from: data)
      try snapshot.validate(target)
      return snapshot
    }
  }
  static func connectDiscovered(_ endpoint: String, hostId: String, name: String, hostKey: String = "", expected: CodexDirectConnection? = nil, expectedFingerprintPrefix: String? = nil) async throws -> (CodexHostDescriptor, Client, WorkspaceSnapshot) {
    let rawInput = hostKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let hostKey = (AccessGrantShareParser.extractCode(from: rawInput) ?? rawInput).trimmingCharacters(in: .whitespacesAndNewlines)
    // An explicit connection must tolerate a cold VPN/TLS handshake. Keep the
    // short background scan independent from this user-initiated read budget.
    var host = try await read(endpoint, fingerprint: expected?.fingerprint, target: expected?.target, discover: expected == nil, timeout: 8)
    guard host.target.hostId == hostId else { throw HostServiceError.wrongHost }
    if let prefix = expectedFingerprintPrefix?.lowercased(), !prefix.isEmpty {
      guard host.fingerprint.lowercased().hasPrefix(prefix) else { throw HostServiceError.wrongHost }
    }
    guard host.connectionMode == "host-key" || host.connectionMode == "automatic" else { throw HostServiceError.message(L10n.tr("请更新这台电脑的 Host 后使用密钥授权连接")) }
    if host.connectionMode == "host-key" {
      guard !hostKey.isEmpty else { throw HostServiceError.hostKeyRequired }
      let minLength = AccessGrantShareParser.isAccessGrantCode(hostKey) ? 20 : 32
      guard (minLength...512).contains(hostKey.count), !hostKey.contains(where: \.isWhitespace) else { throw HostServiceError.message(L10n.tr("请输入这台电脑的授权码或 Host Key")) }
    }
    let identity = try EasyWorkIdentity.load()
    struct Claim: Encodable { var version = 1; var target: AgentRuntimeTarget; var publicKey: String }
    let configuration = directSessionConfiguration()
    configuration.timeoutIntervalForRequest = 15; configuration.timeoutIntervalForResource = 30
    let session = URLSession(configuration: configuration, delegate: PairedHostTrust(endpoint: endpoint, fingerprint: host.fingerprint), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let base = try EasyWorkPairing.localEndpoint(endpoint)
    let claimTarget = host.target
    let request = HostService.request(base.appendingPathComponent("connection/claim"), token: host.connectionMode == "host-key" ? hostKey : "", method: "POST", body: try JSONEncoder().encode(Claim(target: claimTarget, publicKey: identity.publicKey)))
    let (data, response) = try await session.data(for: request)
    let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
    if statusCode == 401 || statusCode == 403 {
      let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
      let code = body?["code"] as? String
      switch code {
      case "AUTH_GRANT_EXPIRED":
        throw HostServiceError.authorizationExpired(L10n.tr("该临时授权码已过期，请在电脑端重新生成。"))
      case "AUTH_GRANT_REVOKED":
        throw HostServiceError.message(L10n.tr("该授权码已被电脑端撤销。"))
      case "AUTH_GRANT_CLAIM_LIMIT":
        throw HostServiceError.message(L10n.tr("该授权码的使用次数已达上限。"))
      default:
        if statusCode == 401 {
          throw HostServiceError.message(L10n.tr("授权码或 Host Key 不正确，请在电脑端核对后重试"))
        }
        throw HostServiceError.message(L10n.tr("此设备已撤销或未获得连接权限"))
      }
    }
    guard statusCode == 200, data.count <= 8192 else { throw HostServiceError.message(L10n.tr("无法连接这台电脑，请检查 Host 的直连访问设置")) }
    let token = try CodexPrivateCredential.open(data, target: SharedMobileRules.scope(claimTarget), privateKey: identity.privateKey, publicKey: identity.publicKey)
    let (workspaceData, workspaceResponse) = try await session.data(for: HostService.request(base.appendingPathComponent("v1/workspace"), token: token))
    let workspaceStatus = (workspaceResponse as? HTTPURLResponse)?.statusCode ?? 0
    if workspaceStatus == 401 {
      let body = (try? JSONSerialization.jsonObject(with: workspaceData)) as? [String: Any]
      if (body?["code"] as? String) == "AUTH_GRANT_EXPIRED" {
        throw HostServiceError.authorizationExpired(L10n.tr("临时授权已到期，请向电脑端重新获取授权码。"))
      }
      throw HostServiceError.rejected(401, L10n.tr("电脑拒绝了已有设备授权，请核对电脑端的授权状态。"))
    }
    guard workspaceStatus == 200 else { throw HostServiceError.unavailable }
    guard let wire = String(data: workspaceData, encoding: .utf8), CodexHttpContract.shared.validate(json: wire, definition: "workspace") == nil else { throw HostServiceError.invalidResponse }
    let workspace = try JSONDecoder().decode(WorkspaceSnapshot.self, from: workspaceData)
    guard workspace.hostId == host.target.hostId, workspace.readTarget == host.target, workspace.connectionMode == "desktop-runtime" else { throw HostServiceError.wrongHost }
    let candidates = try EasyWorkPairing.directCandidates(host.endpoints, hints: host.endpointHints ?? [], fingerprint: host.fingerprint).map { value in var candidate = value; candidate.transportId = "codex-https"; return candidate }
    host.systemEndpoints = await systemEndpoints(session, base: base, token: token, target: host.target)
    host.discoveryNetworks = await networks(session, base: base, token: token, host: host)
    let client = Client(id: host.target.hostId, name: name.isEmpty ? host.name : name, endpoint: endpoint, isDemo: false, online: false, codexDirect: CodexDirectConnection(target: host.target, candidates: candidates, fingerprint: host.fingerprint.lowercased(), systemEndpoints: host.systemEndpoints, observedEndpoint: endpoint, discoveryNetworks: host.discoveryNetworks), authorization: workspace.authorization, authorizationExpired: false)
    host.token = token
    return (host, client, workspace)
  }

  static func connectManualGrant(endpoints: [String], name: String, grantCode: String, expectedFingerprintPrefix: String? = nil, expectedClient: Client? = nil) async throws -> (CodexHostDescriptor, Client, WorkspaceSnapshot) {
    let normalizedEndpoints = endpoints.map { raw -> String in
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      return trimmed.contains("://") ? trimmed : "https://" + trimmed
    }.filter { !$0.isEmpty }
    guard !normalizedEndpoints.isEmpty else { throw HostServiceError.invalidAddress }
    var lastError: Error = HostServiceError.unavailable
    var protocolError: Error?
    for endpoint in normalizedEndpoints {
      do {
        let localEndpoint = try EasyWorkPairing.localEndpoint(endpoint).absoluteString
        let descriptor = try await read(localEndpoint, fingerprint: expectedClient?.codexDirect?.fingerprint, target: expectedClient?.codexDirect?.target, discover: expectedClient?.codexDirect == nil, timeout: 8)
        if let expectedClient, descriptor.target.hostId != expectedClient.id {
          throw HostServiceError.wrongHost
        }
        if let prefix = expectedFingerprintPrefix?.lowercased(), !prefix.isEmpty {
          guard descriptor.fingerprint.lowercased().hasPrefix(prefix) else { throw HostServiceError.wrongHost }
        }
        return try await connectDiscovered(localEndpoint, hostId: descriptor.target.hostId, name: name, hostKey: grantCode, expected: expectedClient?.codexDirect, expectedFingerprintPrefix: expectedFingerprintPrefix)
      } catch {
        // Authorization, grant, or identity errors are definitive — do not mask them behind another endpoint failure.
        if case HostServiceError.authorizationExpired = error { throw error }
        if case HostServiceError.wrongHost = error { throw error }
        if case HostServiceError.message = error { throw error }
        if case HostServiceError.hostKeyRequired = error { throw error }
        if case HostServiceError.invalidResponse = error { protocolError = error }
        lastError = error
      }
    }
    throw protocolError ?? lastError
  }

  static func connect(_ offer: CodexHostDescriptor, name: String) async throws -> (CodexHostDescriptor, Client, WorkspaceSnapshot) {
    var lastError: Error = HostServiceError.unavailable
    var authorizationError: HostServiceError?
    for candidate in try offer.candidates() {
      do {
        let host = try await read(candidate.endpoint, fingerprint: offer.fingerprint, target: offer.target, token: offer.token!)
        let merged = try EasyWorkPairing.directCandidates([candidate.endpoint] + host.endpoints + offer.endpoints, hints: (host.endpointHints ?? []) + (offer.endpointHints ?? []), fingerprint: host.fingerprint).map { value in var candidate = value; candidate.transportId = "codex-https"; return candidate }
        let session = URLSession(configuration: directSessionConfiguration(), delegate: PairedHostTrust(endpoint: candidate.endpoint, fingerprint: offer.fingerprint), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (data, response) = try await session.data(for: HostService.request(try HostService.baseURL(candidate.endpoint).appendingPathComponent("v1/workspace"), token: offer.token!))
        if (response as? HTTPURLResponse)?.statusCode == 401 {
          let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
          if (body?["code"] as? String) == "AUTH_GRANT_EXPIRED" {
            throw HostServiceError.authorizationExpired(L10n.tr("临时授权已到期，请向电脑端重新获取授权码。"))
          }
          throw HostServiceError.rejected(401, L10n.tr("电脑拒绝了已有设备授权，请核对电脑端的授权状态。"))
        }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw HostServiceError.unavailable }
        guard let wire = String(data: data, encoding: .utf8), CodexHttpContract.shared.validate(json: wire, definition: "workspace") == nil else { throw HostServiceError.invalidResponse }
        let workspace = try JSONDecoder().decode(WorkspaceSnapshot.self, from: data)
        guard workspace.hostId == host.target.hostId, workspace.readTarget == host.target, workspace.connectionMode == "desktop-runtime" else { throw HostServiceError.wrongHost }
        let client = Client(id: host.target.hostId, name: name.isEmpty ? host.name : name, endpoint: candidate.endpoint, isDemo: false, online: false, codexDirect: CodexDirectConnection(target: host.target, candidates: merged, fingerprint: host.fingerprint.lowercased(), systemEndpoints: host.systemEndpoints, discoveryNetworks: host.discoveryNetworks), authorization: workspace.authorization, authorizationExpired: false)
        return (offer, client, workspace)
      } catch {
        if case HostServiceError.authorizationExpired = error, let failure = error as? HostServiceError {
          authorizationError = failure
        } else if case HostServiceError.rejected(401, _) = error, let failure = error as? HostServiceError {
          authorizationError = failure
        }
        lastError = error
      }
    }
    if let authorizationError { throw authorizationError }
    throw lastError
  }
}

struct VPNPeerSnapshot: Decodable, Sendable {
  struct Peer: Decodable, Sendable { var name: String; var addresses: [String] }
  var version: Int
  var target: AgentRuntimeTarget
  var peers: [Peer]
  static func isVPNAddress(_ address: String) -> Bool {
    PrivateConnectionRules.shared.isVPNAddress(value: address)
  }
  static func orderedEndpoints(_ endpoints: [String]) -> [String] {
    var seen = Set<String>()
    let unique = endpoints.filter { seen.insert($0).inserted }
    func priority(_ endpoint: String) -> Int {
      let host = URL(string: endpoint)?.host?.trimmingCharacters(in: CharacterSet(charactersIn: "[]")) ?? ""
      if isVPNAddress(host) { return 0 }
      if (host.hasSuffix(".ts.net") || host.hasSuffix(".mesh.51easyai.com")) { return 1 }
      return host.hasSuffix(".local") ? 3 : 2
    }
    return unique.enumerated().sorted {
      let left = priority($0.element), right = priority($1.element)
      return left == right ? $0.offset < $1.offset : left < right
    }.map(\.element)
  }
  func validate(_ expected: AgentRuntimeTarget) throws {
    guard version == 1, target == expected, peers.count <= 32,
      peers.allSatisfy({ !$0.name.isEmpty && $0.name.count <= 256 && (1...2).contains($0.addresses.count) && $0.addresses.allSatisfy(Self.isVPNAddress) }) else { throw HostServiceError.invalidResponse }
  }
}

/// An automatically discovered private Host supplies hints before any client is paired.
/// Discovery never sends another computer's key or creates a binding.
@MainActor final class VPNHostDiscovery: ObservableObject {
  static let shared = VPNHostDiscovery()
  @Published private(set) var codexHosts: [CodexHostDiscovery.Host] = []
  @Published private(set) var easyworkHosts: [EasyWorkDiscovery.Host] = []
  @Published private(set) var searching = false
  private var generation = UUID()
  private var scanning: UUID?
  private var active = false
  private var monitor: NWPathMonitor?
  private var revision = UUID()
  private var rerun = false
  private struct Source: Codable { var target: AgentRuntimeTarget; var fingerprint: String; var endpoints: [String] }
  private static let cacheKey = "agent-hub-public-discovery-sources-v1"
  private var sources: [Source] = []
  private var seenCodex: [String: (host: CodexHostDiscovery.Host, at: TimeInterval)] = [:]
  private var bonjour: [String: String] = [:]
  private var checkedBonjour: [String: TimeInterval] = [:]
  private weak var store: SessionStore?
  private init() {
    if let data = UserDefaults.standard.data(forKey: Self.cacheKey), data.count <= 65536,
      let cached = try? JSONDecoder().decode([Source].self, from: data) {
      sources = Array(cached.filter { source in
        TaskNotificationValidation.target(source.target) && source.target.agentId == "codex" &&
        source.fingerprint.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil &&
        (1...32).contains(source.endpoints.count) && source.endpoints.allSatisfy { (try? EasyWorkPairing.localEndpoint($0)) != nil }
      }.prefix(4))
    }
  }
  func offerBonjour(endpoint: String, hostId: String) {
    guard active, (try? EasyWorkPairing.localEndpoint(endpoint)) != nil,
      bonjour[endpoint] != nil || bonjour.count < 8 else { return }
    bonjour[endpoint] = hostId
    if let store { Task { await self.scan(store) } }
  }
  private func remember(_ host: CodexHostDescriptor, endpoint: String) {
    var seen = Set<String>()
    let endpoints = ([endpoint] + host.endpoints).filter { seen.insert($0).inserted }
    sources.removeAll { $0.target.hostId == host.target.hostId }
    sources.insert(Source(target: host.target, fingerprint: host.fingerprint.lowercased(), endpoints: Array(VPNPeerSnapshot.orderedEndpoints(endpoints).prefix(32))), at: 0)
    sources = Array(sources.prefix(4))
    if let data = try? JSONEncoder().encode(sources) { UserDefaults.standard.set(data, forKey: Self.cacheKey) }
  }
  func stop() {
    active = false; generation = UUID(); revision = UUID(); searching = false
    scanning = nil; rerun = false
    monitor?.cancel(); monitor = nil
    codexHosts = []; seenCodex = [:]; easyworkHosts = []; bonjour = [:]; checkedBonjour = [:]; store = nil
  }
  func run(_ store: SessionStore) async {
    #if DEBUG && targetEnvironment(simulator)
    // A named independent UI examiner may test the LAN path without probing
    // unrelated VPN peers. Device and release discovery are unchanged.
    if Bundle.main.bundleIdentifier == "com.easyai.agenthub.officediscovery.acceptance",
      ProcessInfo.processInfo.arguments.contains("-ui-testing"),
      ProcessInfo.processInfo.arguments.contains("-office-local-discovery-acceptance") { return }
    #endif
    stop(); active = true; self.store = store; let current = generation
    let monitor = NWPathMonitor(); self.monitor = monitor
    monitor.pathUpdateHandler = { [weak self, weak store] _ in Task { @MainActor in
      guard let self, let store, self.active, self.generation == current else { return }
      self.revision = UUID(); await self.scan(store)
    } }
    monitor.start(queue: DispatchQueue(label: "agent-hub-vpn-discovery"))
    defer { if generation == current { stop() } }
    while !Task.isCancelled {
      await scan(store)
      do { try await Task.sleep(for: .seconds(15)) } catch { return }
    }
  }
  private func readDirectory(_ source: Source) async -> VPNPeerSnapshot? {
    let endpoints = Array(VPNPeerSnapshot.orderedEndpoints(source.endpoints).prefix(32))
    return await withTaskGroup(of: VPNPeerSnapshot?.self) { group in
      var index = 0
      func enqueue() {
        guard index < endpoints.count else { return }
        let endpoint = endpoints[index]; index += 1
        group.addTask {
          try? await CodexDiscoveryAPI.readPeers(endpoint, fingerprint: source.fingerprint, target: source.target)
        }
      }
      for _ in 0..<min(4, endpoints.count) { enqueue() }
      while let result = await group.next() {
        if Task.isCancelled { group.cancelAll(); return nil }
        if let result, !result.peers.isEmpty { group.cancelAll(); return result }
        enqueue()
      }
      return nil
    }
  }
  func scan(_ store: SessionStore) async {
    guard active else { return }
    if scanning != nil { rerun = true; return }
    let current = generation, path = revision, scanId = UUID()
    scanning = scanId; searching = true
    publishCodex()
    defer {
      if scanning == scanId { scanning = nil }
      if generation == current {
        searching = false
        if rerun { rerun = false; Task { await self.scan(store) } }
      }
    }
    // Bonjour supplies an address, never a client credential. Check the actual
    // descriptor/certificate before retaining any source across network changes.
    for (endpoint, hostId) in Array(bonjour.prefix(8)) {
      guard active, generation == current, revision == path, !Task.isCancelled else { return }
      let now = ProcessInfo.processInfo.systemUptime
      if let checked = checkedBonjour[endpoint], now - checked < 60 { continue }
      if let host = try? await CodexDiscoveryAPI.read(endpoint, fingerprint: nil, target: nil, discover: true), host.target.hostId == hostId {
        guard active, generation == current, revision == path, !Task.isCancelled else { return }
        checkedBonjour[endpoint] = now
        remember(host, endpoint: endpoint)
        CodexHostDiscovery.shared.updateBonjourMetadata(host, endpoint: endpoint)
      }
    }
    var peers: [VPNPeerSnapshot.Peer] = []
    var foundDirectory = false
    let savedSources = store.saved.clients.filter { !$0.isDemo && $0.agentConnection == nil && ($0.codexDirect != nil || store.saved.workspaces[$0.id]?.readTarget?.agentId == "codex") }
      .sorted { $0.online && !$1.online }
    // A saved connection is an independent seed if the public directory cache is absent.
    for client in savedSources.prefix(4) {
      guard let direct = client.codexDirect else { continue }
      let endpoints = VPNPeerSnapshot.orderedEndpoints(direct.candidates.map(\.endpoint) + (client.endpoint.map { [$0] } ?? []))
        .filter { (try? EasyWorkPairing.localEndpoint($0)) != nil }
      guard !endpoints.isEmpty else { continue }
      if let index = sources.firstIndex(where: { $0.target == direct.target && $0.fingerprint == direct.fingerprint }) {
        sources[index].endpoints = Array(VPNPeerSnapshot.orderedEndpoints(sources[index].endpoints + endpoints).prefix(32))
      } else if sources.count < 4 {
        sources.append(Source(target: direct.target, fingerprint: direct.fingerprint, endpoints: Array(endpoints.prefix(32))))
      }
    }
    for source in sources.prefix(4) {
      guard active, generation == current, revision == path, !Task.isCancelled else { return }
      if let snapshot = await readDirectory(source), !snapshot.peers.isEmpty {
        peers = snapshot.peers; foundDirectory = true; break
      }
    }
    // Compatibility with older Hosts. This path does not gate initial discovery.
    for source in savedSources.prefix(foundDirectory ? 0 : 4) {
      guard active, generation == current, revision == path, !Task.isCancelled else { return }
      guard let endpoint = source.endpoint, let expected = source.codexDirect?.target ?? store.saved.workspaces[source.id]?.readTarget,
        !CredentialVault.token(source.id).isEmpty else { continue }
      do {
        CodexHostRoutes.shared.register(source)
        var url = URLComponents(url: try HostService.baseURL(endpoint).appendingPathComponent("v1/discovery/peers"), resolvingAgainstBaseURL: false)!
        url.queryItems = [URLQueryItem(name: "hostId", value: source.id)]
        var request = HostService.request(url.url!, token: CredentialVault.token(source.id)); request.timeoutInterval = 6
        let probeRequest = request
        let (data, response) = try await EasyWorkProbeBudget.shared.perform { try await CodexHostRoutes.shared.data(for: probeRequest) }
        guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 32768 else { continue }
        guard let json = String(data: data, encoding: .utf8), CodexDiscoveryContract.shared.validateNamed(json: json, definition: "vpnSnapshot") == nil else { throw HostServiceError.invalidResponse }
      let snapshot = try JSONDecoder().decode(VPNPeerSnapshot.self, from: data); try snapshot.validate(expected)
        peers += snapshot.peers
        break
      } catch { continue }
    }
    guard active, generation == current, revision == path, !Task.isCancelled else { return }
    struct Probe: Sendable { var key: String; var endpoint: String; var codex: Bool }
    enum Result: Sendable { case codex(Probe, CodexHostDescriptor), easywork(Probe, EasyWorkHostDescriptor) }
    var probes: [Probe] = [], seen = Set<String>()
    for peer in peers.prefix(32) {
      for (port, codex) in [(8796, true), (4319, false)] {
        let key = peer.addresses[0] + ":" + String(port)
        for address in peer.addresses {
          let endpoint = "https://" + (address.contains(":") ? "[\(address)]" : address) + ":" + String(port)
          if seen.insert(endpoint).inserted { probes.append(Probe(key: key, endpoint: endpoint, codex: codex)) }
        }
      }
    }
    var easyworkRows: [EasyWorkDiscovery.Host] = []
    await withTaskGroup(of: Result?.self) { group in
      var index = 0, found = Set<String>()
      func enqueue() {
        while index < probes.count && found.contains(probes[index].key) { index += 1 }
        guard index < probes.count else { return }; let probe = probes[index]; index += 1
        group.addTask {
          do {
            if probe.codex { return .codex(probe, try await CodexDiscoveryAPI.read(probe.endpoint, fingerprint: nil, target: nil, discover: true)) }
            return .easywork(probe, try await EasyWorkPairing.readHost(endpoint: probe.endpoint))
          } catch { return nil }
        }
      }
      for _ in 0..<4 { enqueue() }
      while let result = await group.next() {
        guard active, generation == current, revision == path, !Task.isCancelled else { group.cancelAll(); return }
        switch result {
        case .codex(let probe, let host):
          let known = store.saved.clients.first { $0.id == host.target.hostId && $0.codexDirect?.target == host.target && $0.codexDirect?.fingerprint == host.fingerprint.lowercased() }
          if store.saved.clients.contains(where: { $0.id == host.target.hostId && $0.codexDirect != nil }), known == nil { break }
          remember(host, endpoint: probe.endpoint)
          if found.insert(probe.key).inserted {
            if let known, !known.online { _ = store.updateCodexDiscovery(known, host: host, reachableEndpoint: probe.endpoint) }
            let observed = CodexDirectConnection(target: host.target, candidates: (try? host.candidates()) ?? [],
              fingerprint: host.fingerprint.lowercased(), observedEndpoint: probe.endpoint)
            let row = CodexHostDiscovery.Host(id: host.target.hostId, name: host.name, endpoint: probe.endpoint,
              known: known != nil, reachable: true, networkKind: .vpn, observedConnection: observed,
              advertisesAntigravity: host.advertisesAntigravity)
            seenCodex[row.id] = (row, ProcessInfo.processInfo.systemUptime)
            // Publish a validated target immediately, before unrelated peers
            // exhaust their scan budgets. A missed scan does not erase it.
            publishCodex()
          }
        case .easywork(let probe, let host):
          if found.insert(probe.key).inserted {
            let known = store.saved.clients.first { client in
              guard let connection = client.agentConnection,
                let credential = try? JSONDecoder().decode(EasyWorkCredential.self, from: Data(CredentialVault.token(connection.credentialRef).utf8)) else { return false }
              return credential.binding.target == host.target && credential.binding.desktopPublicKey == host.publicKey && connection.candidates.contains { $0.peerFingerprint?.lowercased() == host.fingerprint.lowercased() }
            }
            EasyWorkKnownHosts.shared.offerBonjour(endpoint: probe.endpoint, deviceId: host.target.desktopDeviceId)
            if !easyworkRows.contains(where: { $0.observedDescriptor?.target == host.target && $0.observedDescriptor?.publicKey == host.publicKey && $0.observedDescriptor?.fingerprint.lowercased() == host.fingerprint.lowercased() }) {
              easyworkRows.append(.init(id: "vpn-" + HostService.hash(Data(probe.endpoint.utf8)).prefix(12) + "-" + host.target.desktopDeviceId, name: host.displayName, endpoint: probe.endpoint, knownClientId: known?.id, detail: "VPN · " + (known == nil ? L10n.tr("点选连接") : L10n.tr("已发现")), deviceId: host.target.desktopDeviceId, observedDescriptor: host))
            }
          }
        case nil: break
        }
        enqueue()
      }
    }
    guard active, generation == current, revision == path, !Task.isCancelled else { return }
    publishCodex(); easyworkHosts = easyworkRows.sorted { $0.name < $1.name }
  }
  private func publishCodex() {
    let now = ProcessInfo.processInfo.systemUptime
    seenCodex = seenCodex.filter { now - $0.value.at < 60 }
    codexHosts = seenCodex.values.sorted { $0.host.name < $1.host.name }.prefix(32).map { value in
      var row = value.host
      // This is a recently discovered address, never an online/readiness claim.
      row.reachable = now - value.at < 15
      return row
    }
  }
}

@MainActor final class CodexHostDiscovery: NSObject, ObservableObject, @preconcurrency NetServiceBrowserDelegate, @preconcurrency NetServiceDelegate {
  static let shared = CodexHostDiscovery()
  struct Host: Identifiable {
    var id: String
    var name: String
    var endpoint: String
    var known: Bool
    var reachable: Bool
    var networkKind: AgentConnectionCandidate.NetworkKind? = nil
    var observedConnection: CodexDirectConnection? = nil
    var advertisesAntigravity = false
  }
  @Published private(set) var hosts: [Host] = []
  private var browser: NetServiceBrowser?
  private var services: [NetService] = []
  private var bonjour: [String: Host] = [:]
  private weak var store: SessionStore?
  private var generation = UUID()
  private var pathRevision = UUID()
  private var scanning: UUID?
  private var rescanRequested = false
  private var active = false
  private var monitor: NWPathMonitor?
  func stop() {
    active = false; generation = UUID(); pathRevision = UUID(); browser?.stop(); browser = nil
    scanning = nil; rescanRequested = false
    services.forEach { $0.stop() }; services.removeAll(); bonjour.removeAll()
    monitor?.cancel(); monitor = nil
  }
  func run(_ store: SessionStore) async {
    self.store = store; active = true; generation = UUID(); let current = generation
    store.saved.clients.forEach { CodexHostRoutes.shared.register($0) }
    let browser = NetServiceBrowser(); self.browser = browser; browser.delegate = self
    browser.schedule(in: .main, forMode: .common); browser.searchForServices(ofType: "_codex-host._tcp.", inDomain: "local.")
    let monitor = NWPathMonitor(); self.monitor = monitor
    monitor.pathUpdateHandler = { [weak self] _ in Task { @MainActor in guard let self, self.active, self.generation == current, let store = self.store else { return }; self.pathRevision = UUID(); await self.scan(store) } }
    monitor.start(queue: DispatchQueue(label: "codex-host-path"))
    defer { if generation == current { stop() } }
    while !Task.isCancelled {
      await scan(store)
      if let client = store.client, client.agentConnection == nil, !client.online,
        store.allowsPassiveClientRead(client) { await store.refresh() }
      do { try await Task.sleep(for: .seconds(10)) } catch { return }
    }
  }
  func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) { services.append(service); service.delegate = self; service.startMonitoring(); service.resolve(withTimeout: 5) }
  func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
    bonjour.removeValue(forKey: service.name)
    services.removeAll { $0 == service }; rebuild()
  }
  func netServiceDidResolveAddress(_ sender: NetService) {
    guard active, let resolvedHost = sender.hostName, sender.port > 0,
      let id = sender.txtRecordData().flatMap({ NetService.dictionary(fromTXTRecord: $0)["hostId"] }).flatMap({ String(data: $0, encoding: .utf8) }), !id.isEmpty, id.count <= 256 else { return }
    // Bonjour returns an absolute DNS name. Use the .local spelling for iOS local-network ATS rules.
    let host = resolvedHost.hasSuffix(".") ? String(resolvedHost.dropLast()) : resolvedHost
    let endpoint = "https://\(host):\(sender.port)"
    if bonjour[sender.name]?.id != id || bonjour[sender.name]?.endpoint != endpoint {
      bonjour[sender.name] = Host(id: id, name: sender.name, endpoint: endpoint, known: false, reachable: true)
    }
    VPNHostDiscovery.shared.offerBonjour(endpoint: endpoint, hostId: id)
    rebuild(); if let store { Task { await scan(store) } }
  }
  func updateBonjourMetadata(_ descriptor: CodexHostDescriptor, endpoint: String) {
    for key in Array(bonjour.keys) where bonjour[key]?.id == descriptor.target.hostId && bonjour[key]?.endpoint == endpoint {
      bonjour[key]?.name = descriptor.name
      bonjour[key]?.advertisesAntigravity = descriptor.advertisesAntigravity
    }
    rebuild()
  }
  func netService(_ sender: NetService, didUpdateTXTRecord data: Data) { if active { sender.resolve(withTimeout: 2) } }
  private func rebuild() {
    guard let store else { return }
    hosts = hosts.filter { host in host.known && store.saved.clients.contains(where: { $0.id == host.id }) }
    var ids = Set(hosts.map(\.id)); hosts += bonjour.values.sorted { $0.name < $1.name }.filter { ids.insert($0.id).inserted }
  }
  func scan(_ store: SessionStore) async {
    guard active, !Task.isCancelled else { return }
    if scanning != nil { rescanRequested = true; return }
    let current = generation, revision = pathRevision, scanId = UUID(); scanning = scanId
    defer {
      if scanning == scanId {
        scanning = nil
        if active, generation == current, rescanRequested {
          rescanRequested = false
          // A Bonjour/path update can arrive while old routes are being probed.
          // Consume it before the periodic loop waits on a stale workspace route.
          Task { await self.scan(store) }
        }
      }
    }
    struct Probe: Sendable { var client: Client; var endpoint: String; var fingerprint: String?; var target: AgentRuntimeTarget }
    struct Result: Sendable { var probe: Probe; var host: CodexHostDescriptor }
    var probes: [Probe] = []
    let clients = store.saved.clients.filter { !$0.isDemo && $0.agentConnection == nil && ($0.codexDirect != nil || store.saved.workspaces[$0.id]?.readTarget?.agentId == "codex") }
      .sorted { $0.id == store.client?.id && $1.id != store.client?.id }
    for client in clients {
      guard let target = client.codexDirect?.target ?? store.saved.workspaces[client.id]?.readTarget else { continue }
      var endpoints = (client.endpoint.map { [$0] } ?? []) + (client.codexDirect?.candidates.map(\.endpoint) ?? []) + (client.codexDirect?.systemRoutes ?? []) + (client.codexDirect?.observedRoute.map { [$0] } ?? [])
      if client.codexDirect != nil { endpoints += bonjour.values.filter { $0.id == client.id }.map(\.endpoint) }
      // Probe the saved route together with VPN alternatives, before a long
      // tail of unreachable LAN hints. Keep the current route when healthy.
      endpoints = (client.endpoint.map { [$0] } ?? []) + VPNPeerSnapshot.orderedEndpoints(endpoints.filter { $0 != client.endpoint })
      var seen = Set<String>()
      for endpoint in endpoints where seen.insert(endpoint).inserted {
        let pin = client.codexDirect?.candidates.first(where: { $0.endpoint == endpoint })?.peerFingerprint ?? (client.codexDirect?.observedRoute == endpoint ? client.codexDirect?.fingerprint : nil) ?? (bonjour.values.contains(where: { $0.id == client.id && $0.endpoint == endpoint }) ? client.codexDirect?.fingerprint : nil)
        // Legacy discovery authenticates only the existing, system-trusted HTTPS route.
        if pin == nil && !endpoint.hasPrefix("https://") { continue }
        probes.append(Probe(client: client, endpoint: endpoint, fingerprint: pin, target: target))
      }
      if !hosts.contains(where: { $0.id == client.id }) { hosts.append(Host(id: client.id, name: client.name, endpoint: client.endpoint ?? "", known: true, reachable: false)) }
    }
    await withTaskGroup(of: Result?.self) { group in
      var index = 0, results: [Result] = [], resolved = Set<String>()
      func enqueue() {
        while index < probes.count && resolved.contains(probes[index].client.id) { index += 1 }
        guard index < probes.count else { return }; let probe = probes[index]; index += 1
        group.addTask {
          do { let token = CredentialVault.token(probe.client.id)
            return Result(probe: probe, host: try await CodexDiscoveryAPI.read(probe.endpoint, fingerprint: probe.fingerprint, target: probe.target, token: token))
          } catch { return nil }
        }
      }
      for _ in 0..<4 { enqueue() }
      while let result = await group.next() {
        guard active, generation == current, pathRevision == revision, !Task.isCancelled else { group.cancelAll(); return }
        if let result {
          results.append(result)
          // An offline client's first authenticated route is usable now. Do
          // not wait for every dead address or unrelated Host to time out.
          if !result.probe.client.online, !resolved.contains(result.probe.client.id),
            store.updateCodexDiscovery(result.probe.client, host: result.host, reachableEndpoint: result.probe.endpoint) {
            resolved.insert(result.probe.client.id)
            if let row = hosts.firstIndex(where: { $0.id == result.probe.client.id }) {
              hosts[row].reachable = true; hosts[row].known = true; hosts[row].endpoint = result.probe.endpoint
            }
            rebuild()
          }
        }
        enqueue()
      }
      guard active, generation == current, pathRevision == revision, !Task.isCancelled else { return }
      var found = resolved
      for client in clients where !resolved.contains(client.id) {
        let available = results.filter { $0.probe.client.id == client.id }
        // Keep a healthy current route even if another probe returns sooner.
        guard let selected = available.first(where: { $0.probe.endpoint == client.endpoint }) ?? available.first,
          store.updateCodexDiscovery(selected.probe.client, host: selected.host, reachableEndpoint: selected.probe.endpoint) else { continue }
        found.insert(client.id)
        if let row = hosts.firstIndex(where: { $0.id == client.id }) { hosts[row].reachable = true; hosts[row].known = true; hosts[row].endpoint = selected.probe.endpoint }
      }
      for row in hosts.indices where hosts[row].known && !found.contains(hosts[row].id) { hosts[row].reachable = false }
      rebuild()
    }
  }
}

/// An observed private subnet is a discovery scope, not a VPN peer or a trust grant.
/// Keep this value independent from the v1 VPN directory wire contract.
struct OfficeDiscoveryScope: Equatable, Sendable {
  let cidr: String
  let addressCount: Int
  private let firstAddress: UInt64
  private let networkAddress: UInt64
  private let networkCount: UInt64
  init(_ input: String) throws {
    let parts = input.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 2, let prefix = Int(parts[1]), (0...32).contains(prefix) else { throw HostServiceError.invalidAddress }
    let octets = parts[0].split(separator: ".", omittingEmptySubsequences: false)
    guard octets.count == 4 else { throw HostServiceError.invalidAddress }
    let numbers = octets.compactMap { value -> UInt64? in
      guard let byte = UInt8(value), String(byte) == value else { return nil }; return UInt64(byte)
    }
    guard numbers.count == 4 else { throw HostServiceError.invalidAddress }
    let address = numbers.reduce(UInt64(0)) { ($0 << 8) | $1 }
    let count = UInt64(1) << (32 - prefix)
    // The entire scope must be within one RFC1918 block, not merely its first IP.
    let privateBlocks: [(UInt64, UInt64)] = [(0x0a000000, 0x0affffff), (0xac100000, 0xac1fffff), (0xc0a80000, 0xc0a8ffff)]
    guard address % count == 0, privateBlocks.contains(where: { address >= $0.0 && address + count - 1 <= $0.1 }) else { throw HostServiceError.invalidAddress }
    cidr = Self.text(address) + "/" + String(prefix)
    networkAddress = address; networkCount = count
    // /31 point-to-point and /32 single-host scopes have no broadcast address.
    firstAddress = address + (prefix < 31 ? 1 : 0)
    addressCount = Int(count) - (prefix < 31 ? 2 : 0)
  }
  private static func text(_ value: UInt64) -> String {
    [24, 16, 8, 0].map { String((value >> $0) & 255) }.joined(separator: ".")
  }
  func address(at index: Int) -> String {
    precondition((0..<addressCount).contains(index))
    return Self.text(firstAddress + UInt64(index))
  }
  func contains(_ other: OfficeDiscoveryScope) -> Bool {
    networkAddress <= other.networkAddress && networkAddress + networkCount >= other.networkAddress + other.networkCount
  }
  func contains(address: String) -> Bool {
    guard let host = try? OfficeDiscoveryScope(address + "/32") else { return false }
    return host.networkAddress >= firstAddress && host.networkAddress < firstAddress + UInt64(addressCount)
  }
  static func interface(address: String, netmask: String) -> OfficeDiscoveryScope? {
    func number(_ text: String) -> UInt64? {
      let parts = text.split(separator: ".", omittingEmptySubsequences: false)
      guard parts.count == 4 else { return nil }
      let bytes = parts.compactMap { part -> UInt64? in
        guard let byte = UInt8(part), String(byte) == part else { return nil }; return UInt64(byte)
      }
      return bytes.count == 4 ? bytes.reduce(0) { ($0 << 8) | $1 } : nil
    }
    guard let ip = number(address), let mask = number(netmask) else { return nil }
    let hostBits = UInt64(0xffffffff) - mask
    guard hostBits & (hostBits + 1) == 0 else { return nil }
    let prefix = 32 - hostBits.nonzeroBitCount
    guard let scope = try? OfficeDiscoveryScope(text(ip & mask) + "/" + String(prefix)), scope.contains(address: address) else { return nil }
    return scope
  }
  static func unique(_ scopes: [OfficeDiscoveryScope]) -> [OfficeDiscoveryScope] {
    var result: [OfficeDiscoveryScope] = []
    for scope in scopes.sorted(by: { $0.networkCount > $1.networkCount || $0.networkCount == $1.networkCount && $0.networkAddress < $1.networkAddress }) {
      if !result.contains(where: { $0.contains(scope) }) { result.append(scope) }
    }
    return result.sorted { $0.networkAddress < $1.networkAddress }
  }
}

extension HostDiscoveryNetwork {
  var scope: OfficeDiscoveryScope? {
    guard let value = try? OfficeDiscoveryScope(cidr), value.contains(address: address) else { return nil }
    return value
  }
}

enum LocalDiscoveryNetworks {
  static func read() -> [HostDiscoveryNetwork] {
    var first: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&first) == 0 else { return [] }
    defer { freeifaddrs(first) }
    func ipv4(_ address: UnsafeMutablePointer<sockaddr>?) -> String? {
      guard let address, address.pointee.sa_family == UInt8(AF_INET) else { return nil }
      var value = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
      var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
      guard inet_ntop(AF_INET, &value, &buffer, socklen_t(buffer.count)) != nil else { return nil }
      return String(cString: buffer)
    }
    var result: [HostDiscoveryNetwork] = [], current = first
    while let interface = current {
      defer { current = interface.pointee.ifa_next }
      let value = interface.pointee, flags = value.ifa_flags
      let name = String(cString: value.ifa_name)
      // iOS Wi-Fi/Ethernet only. Cellular private addresses, point-to-point
      // utun and peer-to-peer Apple interfaces are not office networks.
      guard name.range(of: "^en[0-9]+$", options: .regularExpression) != nil,
        flags & UInt32(IFF_UP) != 0, flags & UInt32(IFF_RUNNING) != 0,
        flags & UInt32(IFF_LOOPBACK | IFF_POINTOPOINT) == 0,
        let address = ipv4(value.ifa_addr), let mask = ipv4(value.ifa_netmask),
        let scope = OfficeDiscoveryScope.interface(address: address, netmask: mask) else { continue }
      result.append(.init(address: address, cidr: scope.cidr))
    }
    return result
  }
}

/// No credentials, claim, binding or command is sent by office discovery.
/// Only real local interfaces and saved authenticated Host observations supply
/// ranges. The retired manual UserDefaults key is deliberately not read.
@MainActor final class OfficeHostDiscovery: ObservableObject {
  static let shared = OfficeHostDiscovery()
  @Published private(set) var scopes: [OfficeDiscoveryScope] = []
  @Published private(set) var codexHosts: [CodexHostDiscovery.Host] = []
  @Published private(set) var easyworkHosts: [EasyWorkDiscovery.Host] = []
  @Published private(set) var searching = false
  @Published private(set) var completed = 0
  @Published private(set) var total = 0
  private var task: Task<Void, Never>?
  private var generation = UUID()
  private var monitor: NWPathMonitor?
  private var active = false
  private var stoppedByUser = false
  private let localNetworks: () -> [HostDiscoveryNetwork]
  private let tcpReachable: @Sendable (String, UInt16, TimeInterval) async -> Bool
  private nonisolated static let tcpQueue = DispatchQueue(label: "agent-hub.office-tcp-probe")
  private nonisolated static let scanConcurrency = 32
  private nonisolated static let tcpProbeTimeout: TimeInterval = 0.65

  init(
    localNetworks: @escaping () -> [HostDiscoveryNetwork] = LocalDiscoveryNetworks.read,
    tcpReachable: @escaping @Sendable (String, UInt16, TimeInterval) async -> Bool = { host, port, timeout in
      await OfficeHostDiscovery.probeTCP(host: host, port: port, timeout: timeout)
    }
  ) {
    self.localNetworks = localNetworks
    self.tcpReachable = tcpReachable
  }

  nonisolated static func probeTCP(host: String, port: UInt16, timeout: TimeInterval) async -> Bool {
    guard let nwPort = NWEndpoint.Port(rawValue: port) else { return false }
    final class State: @unchecked Sendable {
      private let lock = NSLock()
      private var resumed = false
      private var continuation: CheckedContinuation<Bool, Never>?
      private var connection: NWConnection?
      private var timer: Task<Void, Never>?

      func attachAndStart(
        continuation: CheckedContinuation<Bool, Never>,
        connection: NWConnection,
        queue: DispatchQueue,
        timer: Task<Void, Never>
      ) {
        let shouldCancel = lock.withLock { () -> Bool in
          if resumed { return true }
          self.continuation = continuation
          self.connection = connection
          self.timer = timer
          connection.start(queue: queue)
          return false
        }
        if shouldCancel {
          timer.cancel()
          continuation.resume(returning: false)
        }
      }

      func finish(_ value: Bool) {
        let pending = lock.withLock { () -> (CheckedContinuation<Bool, Never>?, NWConnection?, Task<Void, Never>?) in
          guard !resumed else { return (nil, nil, nil) }
          resumed = true
          let result = (continuation, connection, timer)
          continuation = nil; connection = nil; timer = nil
          return result
        }
        pending.2?.cancel()
        pending.1?.cancel()
        pending.0?.resume(returning: value)
      }
    }

    let state = State()
    return await withTaskCancellationHandler {
      await withCheckedContinuation { continuation in
        let parameters = NWParameters.tcp
        parameters.preferNoProxies = true
        let connection = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: parameters)
        let timer = Task {
          try? await Task.sleep(nanoseconds: UInt64(max(0.05, timeout) * 1_000_000_000))
          state.finish(false)
        }
        connection.stateUpdateHandler = { status in
          switch status {
          case .ready: state.finish(true)
          case .waiting, .failed, .cancelled: state.finish(false)
          default: break
          }
        }
        state.attachAndStart(continuation: continuation, connection: connection, queue: tcpQueue, timer: timer)
      }
    } onCancel: {
      state.finish(false)
    }
  }
  func activate(_ store: SessionStore) {
    guard !active else { return }; active = true
    let monitor = NWPathMonitor(); self.monitor = monitor
    monitor.pathUpdateHandler = { [weak self, weak store] _ in Task { @MainActor in
      guard let self, let store, self.active else { return }; self.updateScopes(store)
    } }
    monitor.start(queue: DispatchQueue(label: "agent-hub-office-path"))
    start(store)
  }
  func deactivate() { active = false; monitor?.cancel(); monitor = nil; stop() }
  private func availableScopes(_ store: SessionStore) -> [OfficeDiscoveryScope] {
    let learned = store.saved.clients.filter { !$0.isDemo }.flatMap { $0.authenticatedDiscoveryNetworks }
    return OfficeDiscoveryScope.unique((localNetworks() + learned).compactMap(\.scope))
  }
  func updateScopes(_ store: SessionStore) {
    guard active, !stoppedByUser, availableScopes(store) != scopes else { return }
    start(store)
  }
  func stop() {
    generation = UUID(); task?.cancel(); task = nil; searching = false; stoppedByUser = true
  }
  private func reset() {
    stop()
    codexHosts = []; easyworkHosts = []; completed = 0; total = 0
  }
  func start(_ store: SessionStore) {
    let next = availableScopes(store)
    if searching, next == scopes { return }
    reset(); scopes = next; stoppedByUser = false
    guard !scopes.isEmpty else { return }
    let epoch = generation
    searching = true; total = scopes.reduce(0) { $0 + $1.addressCount * 2 }
    let captured = scopes
    var seenAddresses = Set<String>()
    let priority = store.saved.clients.flatMap { $0.authenticatedDiscoveryNetworks }.map(\.address)
      .filter { address in captured.contains { $0.contains(address: address) } && seenAddresses.insert(address).inserted }
    task = Task { [weak self, weak store] in
      guard let self, let store else { return }
      await self.scan(captured, priority: priority, store: store, epoch: epoch)
      if self.generation == epoch { self.searching = false; self.task = nil }
    }
  }
  private func scan(_ scopes: [OfficeDiscoveryScope], priority: [String], store: SessionStore, epoch: UUID) async {
    struct Probe: Sendable { var address: String; var endpoint: String; var codex: Bool; var priority: Bool }
    enum Result: Sendable { case codex(String, CodexHostDescriptor), easywork(String, EasyWorkHostDescriptor) }
    // Iterate even a /8 in constant space. No peer-count truncation and no
    // request beyond the observed scopes. User cancellation stops it.
    let tcpReachable = self.tcpReachable
    await withTaskGroup(of: Result?.self) { group in
      var states = scopes.map { _ in (index: 0, codex: true) }
      var nextScope = 0, priorityIndex = 0
      let prioritized = Set(priority)
      @MainActor func enqueue() {
        guard !Task.isCancelled, generation == epoch else { return }
        let address: String, codex: Bool, isPriority: Bool
        if priorityIndex < priority.count * 2 {
          address = priority[priorityIndex / 2]; codex = priorityIndex % 2 == 0; priorityIndex += 1; isPriority = true
        } else {
          // Within each scope, sweep Codex/Antigravity (:8796) before EasyWork (:4319),
          // while round-robining across scopes so a large learned subnet cannot starve a small LAN's :4319.
          func nextSweepTarget() -> (String, Bool)? {
            for slot in scopes.indices {
              while states[slot].index < scopes[slot].addressCount,
                prioritized.contains(scopes[slot].address(at: states[slot].index)) {
                states[slot].index += 1
              }
              if states[slot].index >= scopes[slot].addressCount && states[slot].codex {
                states[slot] = (index: 0, codex: false)
                while states[slot].index < scopes[slot].addressCount,
                  prioritized.contains(scopes[slot].address(at: states[slot].index)) {
                  states[slot].index += 1
                }
              }
            }
            guard let slot = (0..<scopes.count).map({ (nextScope + $0) % scopes.count })
              .first(where: { states[$0].index < scopes[$0].addressCount }) else { return nil }
            let idx = states[slot].index, isCodex = states[slot].codex
            states[slot].index = idx + 1
            if states[slot].index >= scopes[slot].addressCount && isCodex {
              states[slot] = (index: 0, codex: false)
            }
            nextScope = (slot + 1) % scopes.count
            return (scopes[slot].address(at: idx), isCodex)
          }
          guard let found = nextSweepTarget() else { return }
          (address, codex) = found; isPriority = false
        }
        let port: UInt16 = codex ? 8796 : 4319
        let probe = Probe(address: address, endpoint: "https://\(address):\(port)", codex: codex, priority: isPriority)
        group.addTask {
          guard !Task.isCancelled else { return nil }
          if !probe.priority {
            guard await tcpReachable(probe.address, port, Self.tcpProbeTimeout), !Task.isCancelled else { return nil }
          }
          if probe.codex, let host = try? await CodexDiscoveryAPI.read(probe.endpoint, fingerprint: nil, target: nil, discover: true, timeout: 2, useProbeBudget: false) { return .codex(probe.endpoint, host) }
          if !probe.codex, let host = try? await EasyWorkPairing.readHost(endpoint: probe.endpoint, timeout: 2, useProbeBudget: false) { return .easywork(probe.endpoint, host) }
          return nil
        }
      }
      for _ in 0..<Self.scanConcurrency { enqueue() }
      while let result = await group.next() {
        guard generation == epoch, !Task.isCancelled else { group.cancelAll(); return }
        completed += 1
        switch result {
        case .codex(let endpoint, let host):
          // The observation is separate from the unchanged, at-most-32 advertised routes.
          let saved = store.saved.clients.first { $0.id == host.target.hostId }
          // A spoofed descriptor cannot replace an existing target or pin.
          if let saved, saved.codexDirect?.target != host.target || saved.codexDirect?.fingerprint.lowercased() != host.fingerprint.lowercased() { break }
          if let saved, !saved.online { _ = store.updateCodexDiscovery(saved, host: host, reachableEndpoint: endpoint, verifiedObservedEndpoint: endpoint) }
          if !codexHosts.contains(where: { $0.id == host.target.hostId }) {
            codexHosts.append(.init(id: host.target.hostId, name: host.name, endpoint: endpoint, known: saved != nil, reachable: true,
              networkKind: .lan, observedConnection: CodexDirectConnection(target: host.target, candidates: (try? host.candidates()) ?? [],
                fingerprint: host.fingerprint.lowercased(), observedEndpoint: endpoint), advertisesAntigravity: host.advertisesAntigravity))
          }
        case .easywork(let endpoint, let host):
          let saved = store.saved.clients.first { client in
            guard let connection = client.agentConnection,
              let credential = try? JSONDecoder().decode(EasyWorkCredential.self, from: Data(CredentialVault.token(connection.credentialRef).utf8)) else { return false }
            return credential.binding.target == host.target && credential.binding.desktopPublicKey == host.publicKey &&
              connection.candidates.contains { $0.peerFingerprint?.lowercased() == host.fingerprint.lowercased() }
          }
          EasyWorkKnownHosts.shared.offerBonjour(endpoint: endpoint, deviceId: host.target.desktopDeviceId)
          if !easyworkHosts.contains(where: { $0.observedDescriptor?.target == host.target && $0.observedDescriptor?.publicKey == host.publicKey && $0.observedDescriptor?.fingerprint.lowercased() == host.fingerprint.lowercased() }) {
            easyworkHosts.append(.init(id: "office-" + HostService.hash(Data(endpoint.utf8)).prefix(12) + "-" + host.target.desktopDeviceId, name: host.displayName, endpoint: endpoint, knownClientId: saved?.id, detail: L10n.tr("办公室网络"), deviceId: host.target.desktopDeviceId, observedDescriptor: host))
          }
        case nil: break
        }
        enqueue()
      }
    }
  }
}

/// Enforce the descriptor limit while receiving, before allocating an arbitrary body.
enum DiscoveryResponse {
  static func read(_ session: URLSession, request: URLRequest, authenticated: Bool = false) async throws -> (Data, URLResponse) {
    let (bytes, response) = try await session.bytes(for: request, delegate: session.delegate as? URLSessionTaskDelegate)
    defer { bytes.task.cancel() }
    if authenticated, (response as? HTTPURLResponse)?.statusCode == 401 {
      throw HostServiceError.rejected(401, L10n.tr("电脑拒绝了已有设备授权，请核对电脑端的授权状态。"))
    }
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw HostServiceError.unavailable }
    var data = Data()
    for try await byte in bytes {
      guard data.count < 65536 else { throw HostServiceError.invalidResponse }
      data.append(byte)
    }
    return (data, response)
  }
}
