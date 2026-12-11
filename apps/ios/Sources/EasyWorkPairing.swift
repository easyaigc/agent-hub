import AuthenticationServices
import CryptoKit
import Darwin
import Foundation
import SwiftUI
import VisionKit

struct EasyWorkLANOffer: Decodable {
  var endpoints: [String]
  var fingerprint: String
  var publicKey: String
  var target: EasyWorkTarget
  var offerId: String
  var pairingCode: String
  var expiresAt: String
  var connectionMode: String?
  var endpointHints: [EasyWorkEndpointHint]?
  static func parse(_ text: String) throws -> Self {
    guard let uri = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), uri.scheme == "easywork-host", uri.host == "pair", let encoded = uri.queryItems?.first(where: { $0.name == "descriptor" })?.value, let data = Data(base64URL: encoded), data.count < 16384 else { throw HostServiceError.message(L10n.tr("请扫描或粘贴桌面的局域网配对二维码")) }
    let value = try JSONDecoder().decode(Self.self, from: data)
    let date = ISO8601DateFormatter(); date.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard value.fingerprint.range(of: "^[a-fA-F0-9]{64}$", options: .regularExpression) != nil, value.publicKey.count == 43, value.pairingCode.range(of: "^[0-9]{6}$", options: .regularExpression) != nil, let expiry = date.date(from: value.expiresAt), value.connectionMode == "automatic" || expiry > Date(), !value.endpoints.isEmpty, value.endpoints.count <= 32, value.endpoints.allSatisfy({ (try? EasyWorkPairing.localEndpoint($0)) != nil }) else { throw HostServiceError.message(L10n.tr("连接信息无效或已过期，请在桌面重新生成")) }
    return value
  }
}

enum EasyWorkPairing {
  static func lan(_ text: String, name: String) async throws -> (EasyWorkBinding, [AgentConnectionCandidate]) {
    let offer = try EasyWorkLANOffer.parse(text)
    #if R2_REAL_DEV_ACCEPTANCE
    try R2Admission.offer(offer)
    #endif
    let identity = try EasyWorkIdentity.load()
    var lastError: Error = HostServiceError.unavailable
    for endpoint in offer.endpoints {
      if offer.connectionMode == "automatic" {
        do {
          let connected = try await connect(endpoint: endpoint, name: name, offer: offer)
          guard connected.0.target == offer.target, connected.0.desktopPublicKey == offer.publicKey, connected.1.first?.peerFingerprint == offer.fingerprint.lowercased() else { throw HostServiceError.wrongHost }
          return connected
        }
        catch { lastError = error; continue }
      }
      let delegate = PairedHostTrust(endpoint: endpoint, fingerprint: offer.fingerprint)
      let session = URLSession(configuration: .ephemeral, delegate: delegate, delegateQueue: nil)
      defer { session.invalidateAndCancel() }
      do {
        let host = try await readHost(endpoint: endpoint, fingerprint: offer.fingerprint, target: offer.target, publicKey: offer.publicKey)
        var request = HostService.request(try HostService.baseURL(endpoint).appendingPathComponent("pairing/claim"), method: "POST", body: try easyWorkJSON(["offerId": offer.offerId, "code": offer.pairingCode, "mobileDeviceId": identity.deviceId, "publicKey": identity.publicKey, "name": name]))
        request.timeoutInterval = 90 // Desktop confirmation is part of this exchange.
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse, response.statusCode == 200 else { throw HostServiceError.message(L10n.tr("桌面拒绝配对或配对码已失效")) }
        let value = try easyWorkObject(data)
        let binding = try JSONDecoder().decode(EasyWorkBinding.self, from: easyWorkJSON(value["binding"] ?? [:]))
        guard binding.target == offer.target, binding.desktopPublicKey == offer.publicKey, binding.mobileDeviceId == identity.deviceId, binding.mobilePublicKey == identity.publicKey, binding.status == "active" else { throw HostServiceError.wrongHost }
        return (binding, try directCandidates([endpoint] + offer.endpoints + (host.endpoints ?? []), hints: (host.endpointHints ?? []) + (offer.endpointHints ?? []), fingerprint: offer.fingerprint))
      } catch { lastError = error; if case HostServiceError.message = error { throw error } }
    }
    throw lastError
  }
  static func relay(endpoint: String, code: String, token: String) async throws -> EasyWorkBinding {
    #if R2_REAL_DEV_ACCEPTANCE
    throw R2AdmissionPolicy.Denied(reason: "Relay is outside this local task")
    #endif
    let identity = try EasyWorkIdentity.load()
    let api = try RelayAgentTransport(candidate: AgentConnectionCandidate(id: "relay", transportId: "relay-http", endpoint: endpoint), token: token)
    let claimed = try easyWorkObject(await api.api("/pairing/claim", method: "POST", body: ["pairingCode": code]))
    let pending = try JSONDecoder().decode(EasyWorkBinding.self, from: easyWorkJSON(claimed))
    guard pending.mobileDeviceId == identity.deviceId, pending.mobilePublicKey == identity.publicKey else { throw HostServiceError.wrongHost }
    if pending.status == "active" { return pending }
    let deadline = Date().addingTimeInterval(90)
    while Date() < deadline {
      let value = try easyWorkObject(await api.api("/bindings"))
      let bindings = try JSONDecoder().decode([EasyWorkBinding].self, from: easyWorkJSON(value["bindings"] ?? []))
      if let binding = bindings.first(where: { $0.bindingId == pending.bindingId }) {
        if binding.status == "active" { return binding }
        if binding.status == "revoked" { throw HostServiceError.message(L10n.tr("桌面拒绝了配对")) }
      }
      try await Task.sleep(for: .milliseconds(500))
    }
    throw HostServiceError.message(L10n.tr("等待桌面确认超时"))
  }
}

struct EasyWorkOIDCSession: Codable {
  var accessToken: String
  var refreshToken: String?
  var expiresAt: Date
  var tokenEndpoint: String
  var clientId: String
  var audience: String
}
/// Mirrors the existing mobile OIDC device-bound PKCE login, with secrets in Keychain.
@MainActor final class EasyWorkLogin: NSObject, ASWebAuthenticationPresentationContextProviding {
  static let shared = EasyWorkLogin()
  private var browser: ASWebAuthenticationSession?
  func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
    UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first(where: \.isKeyWindow) ?? ASPresentationAnchor()
  }
  func login(issuer: String, clientId: String, audience: String) async throws -> String {
    #if R2_REAL_DEV_ACCEPTANCE
    throw R2AdmissionPolicy.Denied(reason: "OIDC is outside this local task")
    #endif
    guard let issuerURL = URL(string: issuer), issuerURL.scheme == "https" else { throw HostServiceError.invalidAddress }
    let (data, response) = try await URLSession.shared.data(from: issuerURL.appendingPathComponent(".well-known/openid-configuration"))
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw HostServiceError.unavailable }
    let discovery = try easyWorkObject(data)
    guard let authorization = discovery["authorization_endpoint"] as? String, let tokenEndpoint = discovery["token_endpoint"] as? String, var url = URLComponents(string: authorization), url.scheme == "https", URL(string: tokenEndpoint)?.scheme == "https" else { throw HostServiceError.invalidResponse }
    let identity = try EasyWorkIdentity.load()
    let verifier = (0..<2).map { _ in UUID().uuidString.replacingOccurrences(of: "-", with: "") }.joined()
    let state = UUID().uuidString
    let redirect = "com.easyai.remote://oauth/callback"
    var values = Self.deviceFields(identity)
    values.merge(["response_type": "code", "client_id": clientId, "redirect_uri": redirect, "scope": "openid profile offline_access", "audience": audience, "state": state, "code_challenge": Data(SHA256.hash(data: Data(verifier.utf8))).base64URL, "code_challenge_method": "S256"]) { _, rhs in rhs }
    url.queryItems = values.map { URLQueryItem(name: $0.key, value: $0.value) }
    guard let authorizationURL = url.url else { throw HostServiceError.invalidAddress }
    let callback: URL = try await withCheckedThrowingContinuation { continuation in
      browser = ASWebAuthenticationSession(url: authorizationURL, callbackURLScheme: "com.easyai.remote") { url, error in
        if let url { continuation.resume(returning: url) } else { continuation.resume(throwing: error ?? HostServiceError.unavailable) }
      }
      browser?.presentationContextProvider = self
      if browser?.start() != true { continuation.resume(throwing: HostServiceError.unavailable) }
    }
    browser = nil
    let query = URLComponents(url: callback, resolvingAgainstBaseURL: false)?.queryItems ?? []
    guard callback.host == "oauth", callback.path == "/callback", query.first(where: { $0.name == "state" })?.value == state, let code = query.first(where: { $0.name == "code" })?.value else { throw HostServiceError.message(L10n.tr("登录状态校验失败")) }
    var fields = Self.deviceFields(identity)
    fields.merge(["grant_type": "authorization_code", "client_id": clientId, "redirect_uri": redirect, "code": code, "code_verifier": verifier, "audience": audience]) { _, rhs in rhs }
    let session = try await Self.exchange(endpoint: tokenEndpoint, fields: fields, clientId: clientId, audience: audience)
    try Self.save(session)
    return session.accessToken
  }
  static func validToken(fallback: String?) async throws -> String {
    let saved = CredentialVault.token("easywork-oidc-session")
    guard let data = saved.data(using: .utf8), let session = try? JSONDecoder().decode(EasyWorkOIDCSession.self, from: data) else { guard let fallback, !fallback.isEmpty else { throw HostServiceError.message(L10n.tr("请先登录 EasyAI")) }; return fallback }
    if session.expiresAt > Date().addingTimeInterval(60) { return session.accessToken }
    guard let refresh = session.refreshToken else { throw HostServiceError.message(L10n.tr("请重新登录 EasyAI")) }
    var fields = deviceFields(try EasyWorkIdentity.load())
    fields.merge(["grant_type": "refresh_token", "refresh_token": refresh, "client_id": session.clientId, "audience": session.audience]) { _, rhs in rhs }
    var next = try await exchange(endpoint: session.tokenEndpoint, fields: fields, clientId: session.clientId, audience: session.audience)
    next.refreshToken = next.refreshToken ?? refresh
    try save(next); return next.accessToken
  }
  private static func deviceFields(_ identity: EasyWorkIdentity) -> [String: String] { ["device_id": identity.deviceId, "device_platform": "ios", "device_public_key": identity.publicKey] }
  private static func save(_ session: EasyWorkOIDCSession) throws { try CredentialVault.set(String(decoding: JSONEncoder().encode(session), as: UTF8.self), id: "easywork-oidc-session") }
  private static func exchange(endpoint: String, fields: [String: String], clientId: String, audience: String) async throws -> EasyWorkOIDCSession {
    guard let url = URL(string: endpoint), url.scheme == "https" else { throw HostServiceError.invalidAddress }
    var form = URLComponents(); form.queryItems = fields.map { URLQueryItem(name: $0.key, value: $0.value) }
    var request = URLRequest(url: url); request.httpMethod = "POST"; request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "content-type")
    request.httpBody = Data((form.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B").utf8)
    let (data, response) = try await URLSession.shared.data(for: request)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw HostServiceError.message(L10n.tr("EasyAI 登录失效，请重新登录")) }
    let value = try easyWorkObject(data)
    guard let token = value["access_token"] as? String, !token.isEmpty else { throw HostServiceError.invalidResponse }
    return EasyWorkOIDCSession(accessToken: token, refreshToken: value["refresh_token"] as? String, expiresAt: Date().addingTimeInterval(value["expires_in"] as? Double ?? 900), tokenEndpoint: endpoint, clientId: clientId, audience: audience)
  }
}

enum AgentCache {
  private static let prefix = Data("agent-cache-v1\n".utf8)
  private static let keyLock = NSLock()
  private static func key(create: Bool) throws -> SymmetricKey {
    keyLock.lock(); defer { keyLock.unlock() }
    if let stored = try CredentialVault.existingToken("agent-cache-key-v1") {
      guard let data = Data(base64URL: stored), data.count == 32 else { throw HostServiceError.invalidResponse }
      return SymmetricKey(data: data)
    }
    guard create else { throw HostServiceError.message(L10n.tr("本地数据密钥不可用，已保留原数据。")) }
    let key = SymmetricKey(size: .bits256)
    try CredentialVault.set(key.withUnsafeBytes { Data($0).base64URL }, id: "agent-cache-key-v1")
    return key
  }
  static func seal<T: Encodable>(_ value: T) throws -> Data { let box = try AES.GCM.seal(JSONEncoder().encode(value), using: key(create: true), authenticating: prefix); guard let combined = box.combined else { throw HostServiceError.invalidResponse }; return prefix + combined }
  // One short-lived reader per restoration avoids a Keychain IPC round trip for
  // every encrypted history page. No key is cached globally or across restores.
  struct ReadSession {
    private var cachedKey: SymmetricKey?
    mutating func open<T: Decodable>(_ data: Data, as type: T.Type) throws -> T {
      if !data.starts(with: AgentCache.prefix) { return try JSONDecoder().decode(type, from: data) }
      let readKey: SymmetricKey
      if let cachedKey { readKey = cachedKey }
      else { readKey = try AgentCache.key(create: false); cachedKey = readKey }
      let box = try AES.GCM.SealedBox(combined: data.dropFirst(AgentCache.prefix.count))
      return try JSONDecoder().decode(type, from: AES.GCM.open(box, using: readKey, authenticating: AgentCache.prefix))
    }
  }
  static func open<T: Decodable>(_ data: Data, as type: T.Type) throws -> T {
    var reader = ReadSession()
    return try reader.open(data, as: type)
  }
  static func encode(_ value: SavedSession) throws -> Data { try seal(value) }
  static func decode(_ data: Data) throws -> SavedSession {
    let state = try open(data, as: SavedSession.self)
    #if DEBUG && targetEnvironment(simulator)
    let env = ProcessInfo.processInfo.environment
    if Bundle.main.bundleIdentifier == "com.easyai.agenthub.inc01acceptance",
      let caseId = env["INC01_COLD_CASE_ID"], UUID(uuidString: caseId) != nil,
      ProcessInfo.processInfo.arguments.contains("-inc01-cold-proof=" + caseId),
      let targetJSON = env["INC01_EXPECTED_TARGET"],
      let target = try? JSONDecoder().decode(AgentRuntimeTarget.self, from: Data(targetJSON.utf8)) {
      let matches = state.clients.filter { $0.agentConnection?.target == target }
      let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Acceptance", isDirectory: true)
      let output = directory.appendingPathComponent("inc01-cold-discovery-proof.json")
      let proof: [String: Any] = ["version": 1, "caseId": caseId, "phase": "cold-decode",
        "encrypted": data.starts(with: prefix), "inputSHA256": HostService.hash(data),
        "fullTargetMatched": matches.count == 1,
        "noCodexRecords": !state.clients.contains(where: { $0.codexDirect != nil }),
        "discoveryNetworks": (matches.count == 1 ? matches[0].authenticatedDiscoveryNetworks : []).map { ["address": $0.address, "cidr": $0.cidr] }]
      if let bytes = try? JSONSerialization.data(withJSONObject: proof, options: [.sortedKeys]) {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let fd = Darwin.open(output.path, O_WRONLY | O_CREAT | O_EXCL, mode_t(0o600))
        if fd >= 0 {
          let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
          try? file.write(contentsOf: bytes)
          try? file.close()
        }
      }
    }
    #endif
    return state
  }
}

extension SessionStore {
  private func bindingPin(_ candidates: [AgentConnectionCandidate]) -> String? { candidates.first(where: { $0.transportId == "lan-wss" })?.peerFingerprint }
  func saveEasyWork(name: String, binding: EasyWorkBinding, candidates: [AgentConnectionCandidate], token: String? = nil, grantRef: String? = nil, useHostName: Bool = false) async throws {
    let directoryObservation = captureWorkspacePublications()
    #if R2_REAL_DEV_ACCEPTANCE
    let admission = try R2Admission.require()
    try R2AdmissionPolicy.require(admission.lease.mode == "enroll" && saved.clients.isEmpty, "fresh enrollment only")
    try R2Admission.peer(target: binding.target, fingerprint: candidates.first?.peerFingerprint,
      publicKey: binding.desktopPublicKey, endpoints: candidates.map(\.endpoint))
    try R2AdmissionPolicy.require(token == nil && grantRef == nil, "no imported token/grant reference")
    #endif
    let identity = try EasyWorkIdentity.load()
    let target = AgentRuntimeTarget(agentId: "easywork", hostId: binding.desktopDeviceId, workspaceId: binding.target.workspaceId, runtimeId: binding.target.runtimeId, account: binding.account)
    // Full identity is the cache/draft/receipt scope; endpoint changes cannot change it.
    let encoded = try JSONEncoder().encode(target)
    let id = "easywork-" + HostService.hash(try easyWorkJSON(JSONSerialization.jsonObject(with: encoded)))
    let existing = saved.clients.first(where: { $0.id == id })
    var displayName = name
    if useHostName || name == "EasyWork" || name.hasPrefix("EasyWork device-") {
      if let candidate = candidates.first(where: { $0.transportId == "lan-wss" && $0.peerFingerprint != nil }),
        let host = try? await EasyWorkPairing.readHost(endpoint: candidate.endpoint, fingerprint: candidate.peerFingerprint, target: binding.target, publicKey: binding.desktopPublicKey) {
        displayName = host.displayName
      }
    }
    if let existing { displayName = existing.name }
    let ref = existing?.agentConnection?.credentialRef ?? "agent-" + id
    let migrated = existing?.migrationNeedsVerification == true
    var credential = (migrated ? nil : try? JSONDecoder().decode(EasyWorkCredential.self, from: Data(CredentialVault.token(ref).utf8))) ?? EasyWorkCredential(binding: binding, privateKey: identity.privateKey)
    let replacingGrantWithExplicitLegacyPairing = grantRef == nil && credential.grantRef != nil
    if replacingGrantWithExplicitLegacyPairing { credential = EasyWorkCredential(binding: binding, privateKey: identity.privateKey) }
    if let grantRef { credential = EasyWorkCredential(binding: binding, privateKey: identity.privateKey, relayBinding: binding, grantRef: grantRef) }
    else if candidates.first?.transportId == "relay-http" { credential.relayBinding = binding; credential.accessToken = token }
    else { credential.binding = binding }
    let previousCredential = CredentialVault.token(ref)
    let oldDirect = (migrated ? [] : existing?.agentConnection?.candidates ?? []).filter { $0.transportId == "lan-wss" && (bindingPin(candidates) == nil || $0.peerFingerprint == bindingPin(candidates)) }
    let oldHints = oldDirect.compactMap { value in value.networkKind.map { EasyWorkEndpointHint(endpoint: value.endpoint, networkKind: $0) } }
    let direct = try EasyWorkPairing.directCandidates(candidates.filter { $0.transportId == "lan-wss" }.map(\.endpoint) + oldDirect.map(\.endpoint), hints: oldHints + candidates.compactMap { value in value.networkKind.map { EasyWorkEndpointHint(endpoint: value.endpoint, networkKind: $0) } }, fingerprint: bindingPin(candidates) ?? oldDirect.first?.peerFingerprint ?? "")
    let merged = (migrated || replacingGrantWithExplicitLegacyPairing ? [] : existing?.agentConnection?.candidates ?? []).filter { $0.transportId != "lan-wss" && !Set(candidates.map(\.id)).contains($0.id) } + candidates.filter { $0.transportId != "lan-wss" } + direct
    var connection = AgentConnection(target: target, candidates: merged, preference: existing?.agentConnection?.preference ?? .automatic, credentialRef: ref)
    var client = Client(id: id, name: displayName, endpoint: candidates.first?.endpoint, isDemo: false, online: false, agentConnection: connection)
    // Validate the new peer without overwriting an existing trusted credential.
    invalidateAgentConnection(id)
    if let existing { await (try AgentClients.resolve(existing)).close(existing) }
    // Pairing must prove the incoming authorization, irrespective of a saved
    // path preference. A previous Relay consumer must close before this check.
    let incomingConnection = AgentConnection(target: target, candidates: candidates, preference: .automatic, credentialRef: ref)
    let validation = try EasyWorkRemoteSession(connection: incomingConnection, credential: credential)
    var learnedNetworks: [HostDiscoveryNetwork]?
    do {
      let context = try easyWorkObject(await validation.request("runtime/context", [:]))
      let actual = try JSONDecoder().decode(EasyWorkTarget.self, from: easyWorkJSON(context["target"] as Any))
      guard actual == binding.target else { throw HostServiceError.wrongHost }
      if let raw = context["discoveryNetworks"],
        let networks = try? AuthenticatedHostDiscoveryNetworks.read(easyWorkJSON(raw), target: target) {
        learnedNetworks = networks
      }
      #if DEBUG && targetEnvironment(simulator)
      // Opt-in evidence from the normal authenticated native pairing path only.
      // Never export credentials, private keys, tokens or alternate transport data.
      if Bundle.main.bundleIdentifier == "com.easyai.agenthub.p4motion",
         ProcessInfo.processInfo.arguments.contains("-p4-native-pairing-proof"),
         binding.mobileDeviceId == identity.deviceId, binding.mobilePublicKey == identity.publicKey,
         let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
         let publicTarget = try? JSONSerialization.jsonObject(with: JSONEncoder().encode(target)),
         let proof = try? easyWorkJSON([
          "version": 1, "source": "actual native App identity/connection public metadata",
          "appBundleId": Bundle.main.bundleIdentifier ?? "", "clientId": id,
          "mobileDeviceId": identity.deviceId, "bindingId": binding.bindingId,
          "publicKeySHA256": HostService.hash(Data(identity.publicKey.utf8)),
          "target": publicTarget, "authenticatedContextVerified": true,
          "observedAt": ISO8601DateFormatter().string(from: Date())
         ]) {
        let directory = root.appendingPathComponent("Acceptance", isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let path = directory.appendingPathComponent("p4-native-pairing-public.json")
        try? proof.write(to: path, options: [.atomic, .completeFileProtectionUnlessOpen])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path.path)
      }
      #endif
      if grantRef != nil {
        let routes = context["connectionCandidates"] as? [[String: Any]] ?? []
        guard routes.count <= 32 else { throw HostServiceError.invalidResponse }
        var authenticated: [AgentConnectionCandidate] = []
        for route in routes {
          guard route["transportId"] as? String == "lan-wss", let endpoint = route["endpoint"] as? String, let pin = route["peerFingerprint"] as? String, pin.range(of: "^[a-fA-F0-9]{64}$", options: .regularExpression) != nil else { throw HostServiceError.invalidResponse }
          authenticated += try EasyWorkPairing.directCandidates([endpoint], fingerprint: pin)
        }
        let endpoints = Set(authenticated.map(\.endpoint))
        connection.candidates = authenticated + connection.candidates.filter { !endpoints.contains($0.endpoint) }
        client.agentConnection = connection
      }
      if let learnedNetworks { client.hostDiscoveryObservation = HostDiscoveryObservation(connection: connection, networks: learnedNetworks) }
      await validation.close()
    }
    catch { await validation.close(); throw error }
    try CredentialVault.set(String(decoding: JSONEncoder().encode(credential), as: UTF8.self), id: ref)
    let snapshot: WorkspaceSnapshot
    do { snapshot = try await AgentClients.resolve(client).workspace(client, projectCursor: nil, threadCursor: nil) }
    catch {
      await (try AgentClients.resolve(client)).close(client)
      try CredentialVault.set(previousCredential, id: ref)
      throw error
    }
    client.online = true
    if let index = saved.clients.firstIndex(where: { $0.id == id }) { saved.clients[index] = client } else { saved.clients.append(client) }
    installWorkspaceDirectory(snapshot, observed: directoryObservation)
    pendingConnection = nil
    try await finishValidatedAgentConnection(id)
  }
  func setConnectionPreference(_ client: Client, _ preference: AgentConnectionPreference) {
    guard let index = saved.clients.firstIndex(where: { $0.id == client.id }) else { return }
    saved.clients[index].agentConnection?.preference = preference
    invalidateAgentConnection(client.id)
    persist(); Task { if let provider = try? AgentClients.resolve(client) { await provider.close(client) }; await refresh() }
  }
  func renameAgentClient(_ id: String, name: String) {
    guard let index = saved.clients.firstIndex(where: { $0.id == id }), !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    saved.clients[index].name = name; persist()
  }
}

struct EasyWorkConnectionForm: View {
  enum Mode { case edit, relay }

  @ObservedObject var store: SessionStore
  @Environment(\.dismiss) private var dismiss
  let clientToEdit: Client?
  let mode: Mode
  @Binding var busy: Bool
  @State private var name = ""
  @State private var relayURL = ""
  @State private var code = ""
  @State private var pairingStatus: String?
  @State private var token = ""
  @State private var error: String?

  init(store: SessionStore, clientToEdit: Client?, mode: Mode, busy: Binding<Bool>) {
    self.store = store
    self.clientToEdit = clientToEdit
    self.mode = mode
    self._busy = busy
    self._name = State(initialValue: clientToEdit?.displayName ?? "")
  }

  var body: some View {
    Group {
      if mode == .edit, let clientToEdit, let connection = clientToEdit.agentConnection {
        Section(L10n.tr("客户端")) {
          TextField(L10n.tr("名称"), text: $name).accessibilityIdentifier("easywork-name")
            .onChange(of: name) { _, value in
              store.renameAgentClient(clientToEdit.id, name: value)
            }
          Picker(L10n.tr("连接偏好"), selection: Binding(get: {
            store.saved.clients.first(where: { $0.id == clientToEdit.id })?.agentConnection?.preference ?? connection.preference
          }, set: { store.setConnectionPreference(clientToEdit, $0) })) {
            ForEach(AgentConnectionPreference.allCases, id: \.self) { Text($0.title).tag($0) }
          }.accessibilityIdentifier("connection-preference")
        }
      } else {
        Section(L10n.tr("通过中继连接")) {
          TextField(L10n.tr("中继服务地址"), text: $relayURL).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("easywork-relay-url")
          #if DEBUG
          #if targetEnvironment(simulator)
          if ProcessInfo.processInfo.arguments.contains("-easywork-local-dev") {
            Button(L10n.tr("使用本地 DEV 登录")) { perform {
              let endpoint = try HostService.baseURL(relayURL)
              guard endpoint.scheme == "http", ["127.0.0.1", "localhost"].contains(endpoint.host ?? "") else { throw HostServiceError.invalidAddress }
              let identity = try EasyWorkIdentity.load()
              token = "easyai-ios-simulator-v1." + (try easyWorkJSON(["deviceId": identity.deviceId, "publicKey": identity.publicKey])).base64URL
            } }.accessibilityIdentifier("easywork-dev-login")
            SecureField(L10n.tr("本地 DEV 凭据"), text: $token).textInputAutocapitalization(.never).accessibilityIdentifier("easywork-dev-token")
          }
          #endif
          #endif
          connectionCodeField
          Button(L10n.tr("连接电脑")) { connectDeviceCode() }.disabled(code.isEmpty || relayURL.isEmpty).accessibilityIdentifier("easywork-pair-relay")
          if busy { ProgressView(pairingStatus ?? L10n.tr("正在连接…")).accessibilityIdentifier("easywork-connecting") }
          if let error { Text(error).foregroundStyle(.red).accessibilityIdentifier("easywork-pair-error") }
          Text(L10n.tr("输入电脑显示的连接码，再在已登录的电脑上确认此设备。手机无需登录账号。")).font(.caption).foregroundStyle(.secondary)
        }
      }
    }.disabled(busy)
      .onAppear {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-easywork-local-dev") {
          relayURL = ProcessInfo.processInfo.environment["EASYWORK_DEV_RELAY_URL"] ?? relayURL
          code = ProcessInfo.processInfo.environment["EASYWORK_DEV_RELAY_CODE"] ?? code
        }
        #endif
        if relayURL.isEmpty {
          relayURL = clientToEdit?.agentConnection?.candidates.first(where: { $0.transportId == "relay-http" })?.endpoint ?? "https://51easyai.com"
        }
      }
  }

  private func connectDeviceCode() {
    perform {
      #if DEBUG
      #if targetEnvironment(simulator)
      if ProcessInfo.processInfo.arguments.contains("-easywork-local-dev"), !token.isEmpty {
        let binding = try await EasyWorkPairing.relay(endpoint: relayURL, code: code, token: token)
        try await store.saveEasyWork(name: L10n.tr("电脑"), binding: binding,
          candidates: [AgentConnectionCandidate(id: "relay", transportId: "relay-http", endpoint: relayURL)], token: token)
        dismiss(); return
      }
      #endif
      #endif
      let offer = EasyWorkDeviceOffer(origin: try EasyWorkDeviceOffer.origin(relayURL), code: try EasyWorkDeviceOffer.code(code))
      try await store.pairDesktopWithCode(offer) { pairingStatus = $0 }
      dismiss()
    }
  }

  @ViewBuilder private var connectionCodeField: some View {
    #if DEBUG
    #if targetEnvironment(simulator)
    if ProcessInfo.processInfo.arguments.contains("-easywork-local-dev"), !token.isEmpty {
      SecureField(L10n.tr("本地 DEV 电脑连接码"), text: $code).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("easywork-relay-code")
    } else {
      TextField(L10n.tr("电脑连接码"), text: $code).textInputAutocapitalization(.characters).autocorrectionDisabled().accessibilityIdentifier("easywork-relay-code")
    }
    #else
    TextField(L10n.tr("电脑连接码"), text: $code).textInputAutocapitalization(.characters).autocorrectionDisabled().accessibilityIdentifier("easywork-relay-code")
    #endif
    #else
    TextField(L10n.tr("电脑连接码"), text: $code).textInputAutocapitalization(.characters).autocorrectionDisabled().accessibilityIdentifier("easywork-relay-code")
    #endif
  }
  private func perform(_ work: @escaping @MainActor () async throws -> Void) {
    guard !busy else { return }
    busy = true
    error = nil
    pairingStatus = nil
    Task {
      defer { busy = false }
      do { try await work() }
      catch { self.error = error.userFacingDescription }
    }
  }
}

extension SessionStore {
  func connectObservedDesktop(_ descriptor: EasyWorkHostDescriptor, endpoint: String, name: String = "") async throws {
    let matches = saved.clients.filter { client in
      guard let target = client.agentConnection?.target else { return false }
      return target.agentId == "easywork" && target.hostId == descriptor.target.desktopDeviceId &&
        target.workspaceId == descriptor.target.workspaceId && target.runtimeId == descriptor.target.runtimeId &&
        target.account == descriptor.target.account
    }
    if let match = matches.first {
      guard matches.count == 1, let connection = match.agentConnection,
        let credential = try? JSONDecoder().decode(EasyWorkCredential.self, from: Data(CredentialVault.token(connection.credentialRef).utf8)),
        credential.binding.target == descriptor.target, credential.binding.desktopPublicKey == descriptor.publicKey,
        connection.candidates.contains(where: { $0.peerFingerprint?.lowercased() == descriptor.fingerprint.lowercased() })
      else { throw HostServiceError.message(L10n.tr("请扫描电脑上的配对二维码以确认连接目标。")) }
      selectClient(match.id, refreshAutomatically: false)
      await refresh()
      guard client?.id == match.id, client?.online == true else {
        throw connectionFailure(for: match.id) ?? HostServiceError.unavailable
      }
      return
    }
    let (binding, candidates) = try await EasyWorkPairing.connectDiscovered(
      endpoint: endpoint, name: UIDevice.current.name, observed: descriptor)
    let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
    try await saveEasyWork(name: label.isEmpty ? descriptor.displayName : label, binding: binding, candidates: candidates)
  }

  func pairDesktopWithCode(_ offer: EasyWorkDeviceOffer, progress: @escaping @MainActor @Sendable (String) -> Void) async throws {
    let (binding, ref) = try await EasyWorkDeviceAuthorization.shared.pair(offer, deviceName: UIDevice.current.name, onPending: progress)
    try await saveEasyWork(name: L10n.tr("电脑"), binding: binding,
      candidates: [AgentConnectionCandidate(id: "relay", transportId: "relay-http", endpoint: offer.origin)], grantRef: ref)
  }
}

struct EasyWorkDiscoveredClients: View {
  @ObservedObject var store: SessionStore
  @ObservedObject var discovery: EasyWorkDiscovery
  @Environment(\.dismiss) private var dismiss
  @Binding var busy: Bool
  let useQR: () -> Void
  @State private var error: String?

  private var rows: [EasyWorkDiscovery.Host] {
    let saved = store.saved.clients.filter { !$0.isDemo && $0.agentConnection?.target.agentId == "easywork" }
    let discovered = discovery.hosts
    return saved.map { client in
      let observed = discovered.first { $0.knownClientId == client.id }
      return EasyWorkDiscovery.Host(id: client.id, name: client.displayName,
        endpoint: observed?.endpoint ?? client.endpoint ?? "", knownClientId: client.id,
        detail: client.online ? L10n.tr("已连接") : (observed?.detail ?? store.connectionLabel(for: client)))
    } + discovered.filter { host in
      guard let knownId = host.knownClientId else { return true }
      return !saved.contains { $0.id == knownId }
    }
  }

  var body: some View {
    let rows = rows
    let repeatedNames = Set(Dictionary(grouping: rows, by: \.name).filter { $0.value.count > 1 }.keys)
    Group {
      ForEach(rows) { host in
        Button { connect(host) } label: {
          HStack {
            Image(systemName: "desktopcomputer")
            VStack(alignment: .leading, spacing: 4) {
              Text(host.name)
              Text("EasyWork").font(.caption).foregroundStyle(.secondary)
              if repeatedNames.contains(host.name) {
                Text(L10n.tr("连接标识 \(String(host.id.suffix(8)))"))
                  .font(.caption).foregroundStyle(.secondary)
              }
              Text(host.detail ?? L10n.tr("未连接 · 点选连接")).font(.caption).foregroundStyle(.secondary)
              if !host.address.isEmpty { Text(host.address).font(.caption).foregroundStyle(.secondary) }
            }
            Spacer()
            if store.saved.clients.first(where: { $0.id == host.knownClientId })?.online == true {
              Image(systemName: "checkmark").foregroundStyle(.green)
            }
          }
        }.buttonStyle(.plain).foregroundStyle(Color.primary)
          .accessibilityIdentifier("easywork-discovered-" + host.id).accessibilityValue(host.endpoint)
      }
      if let error {
        Text(error).foregroundStyle(.red).accessibilityIdentifier("easywork-pair-error")
        Button(L10n.tr("改用扫码连接"), action: useQR).accessibilityIdentifier("easywork-use-qr")
      }
    }.disabled(busy)
  }

  private func connect(_ host: EasyWorkDiscovery.Host) {
    guard !busy else { return }
    error = nil
    busy = true
    Task {
      defer { busy = false }
      do {
        if let id = host.knownClientId {
          store.selectClient(id, refreshAutomatically: false)
          await store.refresh()
          guard store.client?.id == id, store.client?.online == true else {
            throw store.connectionFailure(for: id) ?? HostServiceError.unavailable
          }
        } else {
          let descriptor: EasyWorkHostDescriptor
          if let observed = host.observedDescriptor { descriptor = observed }
          else { descriptor = try await EasyWorkPairing.readHost(endpoint: host.endpoint) }
          if let deviceId = host.deviceId, descriptor.target.desktopDeviceId != deviceId {
            throw HostServiceError.wrongHost
          }
          if descriptor.connectionMode != "automatic" { useQR(); return }
          try await store.connectObservedDesktop(descriptor, endpoint: host.endpoint)
        }
        dismiss()
      } catch { self.error = error.userFacingDescription }
    }
  }
}

#if DEBUG
extension SessionStore {
  func importEasyWorkDEVInputs() {
    guard ProcessInfo.processInfo.arguments.contains("-easywork-local-dev") else { return }
    let imageCode = "IMG_" + ["2", "4", "5", "6", "7", "9"].shuffled().joined()
    let textCode = "TXT_" + String(Int.random(in: 100000...999999))
    let image = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 400)).image { context in
      UIColor.white.setFill(); context.fill(CGRect(x: 0, y: 0, width: 1200, height: 400))
      ("Image verification code" as NSString).draw(at: CGPoint(x: 64, y: 32), withAttributes: [.font: UIFont.systemFont(ofSize: 48), .foregroundColor: UIColor.black])
      (String(imageCode) as NSString).draw(at: CGPoint(x: 64, y: 160), withAttributes: [.font: UIFont.monospacedSystemFont(ofSize: 140, weight: .bold), .foregroundColor: UIColor.black])
    }
    do {
      guard let png = image.pngData() else { throw HostServiceError.invalidResponse }
      try importData(png, name: "native-input.png", isImage: true, target: targetKey)
      try importData(Data("The verification code in this attachment is \(textCode).\n".utf8), name: "native-input.txt", isImage: false, target: targetKey)
      devAttachmentEvidence = "\(imageCode)|\(textCode)"
    } catch { self.error = error.localizedDescription }
  }
}
#endif
