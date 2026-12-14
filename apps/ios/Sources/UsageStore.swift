import Foundation
import Combine
import MobileCore

func usageTargetJSON(_ target: AgentRuntimeTarget) throws -> String {
  String(decoding: try JSONSerialization.data(withJSONObject: ["agentId": target.agentId, "hostId": target.hostId,
    "workspaceId": target.workspaceId, "runtimeId": target.runtimeId], options: [.sortedKeys]), as: UTF8.self)
}
/// Cancellation of a hidden waiter is visible before a queued shared read may start.
private final class UsageReadConsumers: @unchecked Sendable {
  private let lock = NSLock()
  private var tokens: Set<UUID> = []
  func add(_ id: UUID) { lock.lock(); defer { lock.unlock() }; tokens.insert(id) }
  @discardableResult func remove(_ id: UUID) -> Bool { lock.lock(); defer { lock.unlock() }; tokens.remove(id); return tokens.isEmpty }
  var isEmpty: Bool { lock.lock(); defer { lock.unlock() }; return tokens.isEmpty }
}

@MainActor private final class UsageReadGate {
  static let shared = UsageReadGate()
  private var active: Set<UUID> = []
  private var waiting: [(UUID, CheckedContinuation<Void, Error>)] = []
  func acquire() async throws -> UUID {
    let id = UUID()
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        if Task.isCancelled { continuation.resume(throwing: CancellationError()) }
        else if active.count < 2 { active.insert(id); continuation.resume() }
        else { waiting.append((id, continuation)) }
      }
      do { try Task.checkCancellation() } catch { release(id); throw error }
    } onCancel: { Task { @MainActor in self.cancelWaiting(id) } }
    return id
  }
  private func cancelWaiting(_ id: UUID) {
    if let index = waiting.firstIndex(where: { $0.0 == id }) { waiting.remove(at: index).1.resume(throwing: CancellationError()) }
  }
  func release(_ id: UUID) {
    guard active.remove(id) != nil else { return }
    if !waiting.isEmpty { let (next, continuation) = waiting.removeFirst(); active.insert(next); continuation.resume() }
  }
}
func usageFailureReason(_ error: Error) -> String {
  if case HostServiceError.authorizationExpired = error { return UsageReadRules.shared.httpFailure(status: 401) }
  if case HostServiceError.rejected(let status, _) = error { return UsageReadRules.shared.httpFailure(status: Int32(status)) }
  if let rejection = error as? EasyWorkRemoteRejection { return UsageReadRules.shared.remoteFailure(code: rejection.code ?? "") }
  if case HostServiceError.wrongHost = error { return "wrong-target" }
  if case HostServiceError.invalidResponse = error { return "invalid-data" }
  if case HostServiceError.hostKeyRequired = error { return "http-unauthenticated" }
  if let url = error as? URLError {
    switch url.code {
    case .timedOut: return "timeout"
    case .notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed: return "offline"
    case .userAuthenticationRequired: return "http-unauthenticated"
    default: return "connection-unverified"
    }
  }
  return "read-failed"
}
@MainActor final class UsageStore: ObservableObject {
  static let shared = UsageStore()
  struct Entry { var raw: String?; var value: UsageViewData }
  private final class Flight {
    let id = UUID(); let consumers = UsageReadConsumers()
    var task: Task<Void, Never>!
  }
  @Published private var entries: [String: Entry] = [:]
  private var attempts: [String: Date] = [:]
  @Published private var pending: [String: Flight] = [:]
  private let now: () -> Date
  private let readUsage: (Client, AgentRuntimeTarget) async throws -> Data
  init(now: @escaping () -> Date = Date.init, read: @escaping (Client, AgentRuntimeTarget) async throws -> Data = { client, target in
    var bound = client; bound.readingTarget = target
    return try await AgentClients.resolve(bound).usage(bound, target: target)
  }) { self.now = now; self.readUsage = read }
  private func key(_ client: Client, _ target: AgentRuntimeTarget) -> String {
    let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]
    let connection = (try? encoder.encode(client.agentConnection)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    // Normalize only quota identity; leave the saved connection and command payload untouched.
    var usageDirect = client.codexDirect
    if usageDirect?.target.agentId == "codex" { usageDirect?.target.account = nil }
    let direct = (try? encoder.encode(usageDirect)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    return [client.id, client.endpoint ?? "", (try? usageTargetJSON(target)) ?? "", connection, direct].joined(separator: "\n")
  }
  func identity(_ client: Client, target: AgentRuntimeTarget) -> String { key(client, target) }
  #if DEBUG && targetEnvironment(simulator)
  private static let fixtureReset = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3661))
  #endif
  private func project(_ raw: String, target: AgentRuntimeTarget) -> UsageViewData {
    guard let json = try? UsageReadRules.shared.projectResponse(json: raw, targetJson: usageTargetJSON(target), nowMillis: Int64(now().timeIntervalSince1970 * 1000)),
      let value = try? JSONDecoder().decode(UsageViewData.self, from: Data(json.utf8)) else { return .unknown }
    return value
  }
  func value(_ client: Client, target: AgentRuntimeTarget) -> UsageViewData {
    #if DEBUG && targetEnvironment(simulator)
    if client.isDemo, ProcessInfo.processInfo.arguments.contains("-ui-testing"),
      ProcessInfo.processInfo.arguments.contains("-usage-details-fixture") {
      let window = UsageMetricViewData(id: "fixture-window", label: "7d", bucket: "7d", kind: "window-limit",
        state: "percent", value: "65", unit: "%", validUntil: Self.fixtureReset, observedAt: "fixture",
        resetAt: Self.fixtureReset, expiresAt: nil, percent: 65, remainingPercent: 35, remainingValue: nil,
        entitlement: nil, note: nil, debt: nil, appliesTo: .init(kind: "all", ids: nil), combination: .init(kind: "all-of"))
      return UsageViewData(source: nil, balanceDebt: nil, cached: nil, failureReason: nil, status: "ok", reason: nil, partial: false, stale: false, snapshotId: "fixture",
        sampledAt: "fixture", metrics: [window], ringMetricId: window.id, ringLabel: "7d", percent: 35,
        balance: nil, balanceUnit: nil, extraBalances: nil)
    }
    #endif
    guard let entry = entries[key(client, target)] else { return .unknown }
    return entry.raw.map { project($0, target: target) } ?? entry.value
  }
  func cached(_ client: Client, target: AgentRuntimeTarget) -> Bool {
    let value = value(client, target: target)
    return value.status == "ok" && (value.cached == true || value.stale == true)
  }
  // A queued/shared read is visible before its task can acquire a transport slot.
  func refreshing(_ client: Client, target: AgentRuntimeTarget) -> Bool {
    guard let flight = pending[key(client, target)] else { return false }
    return flight.task?.isCancelled != true
  }
  func refresh(_ client: Client, target: AgentRuntimeTarget, force: Bool = false) async {
    guard !client.isDemo, client.migrationNeedsVerification != true, !Task.isCancelled else { return }
    let key = key(client, target)
    let flight: Flight
    if let existing = pending[key], !existing.task.isCancelled { flight = existing }
    else {
      // User refresh and polling obey the same minimum; force never creates a second read.
      let attempted = attempts[key].map { Int64($0.timeIntervalSince1970 * 1000) } ?? Int64.min
      guard UsageReadRules.shared.mayRefresh(nowMillis: Int64(now().timeIntervalSince1970 * 1000), attemptedMillis: attempted) else { return }
      flight = Flight()
      pending[key] = flight
      flight.task = Task {
        defer { if self.pending[key]?.id == flight.id { self.pending[key] = nil } }
        do {
          let permit = try await UsageReadGate.shared.acquire()
          defer { UsageReadGate.shared.release(permit) }
          try Task.checkCancellation()
          guard !flight.consumers.isEmpty, self.pending[key]?.id == flight.id else { return }
          self.attempts[key] = self.now()
          await self.read(client, target: target, key: key, flight: flight)
        } catch { /* A cancelled queued read never reaches the transport. */ }
      }
    }
    let token = UUID(); flight.consumers.add(token)
    let task = flight.task!
    let consumers = flight.consumers
    await withTaskCancellationHandler { await task.value } onCancel: {
      if consumers.remove(token) { task.cancel() }
    }
    flight.consumers.remove(token)
  }
  private func read(_ client: Client, target: AgentRuntimeTarget, key: String, flight: Flight) async {
    let raw: String?
    let value: UsageViewData
    do {
      let data = try await readUsage(client, target)
      try Task.checkCancellation()
      if data.count <= 262144, let text = String(data: data, encoding: .utf8) { raw = text; value = project(text, target: target) }
      else { raw = nil; value = (try? JSONDecoder().decode(UsageViewData.self, from: Data(UsageReadRules.shared.unavailable(reason: "invalid-data").utf8))) ?? .unknown }
    } catch {
      guard !Task.isCancelled, self.pending[key]?.id == flight.id else { return }
      applyFailure(usageFailureReason(error), key: key); return
    }
    guard !Task.isCancelled, self.pending[key]?.id == flight.id else { return }
    if value.status == "ok" { entries[key] = Entry(raw: raw, value: value) }
    else { applyFailure(value.reason ?? "invalid-data", key: key) }
    if entries.count > 64, let oldest = entries.keys.first(where: { $0 != key && pending[$0] == nil }) { entries[oldest] = nil; attempts[oldest] = nil }
  }
  private func applyFailure(_ reason: String, key: String) {
    let previous = entries[key].flatMap { try? JSONEncoder().encode($0.value) }.map { String(decoding: $0, as: UTF8.self) }
    // No failed wire supplies a current source proof; prior scopeRef alone is insufficient.
    let json = UsageReadRules.shared.failed(previousProjection: previous, reason: reason, confirmedSourceJson: nil)
    let value = (try? JSONDecoder().decode(UsageViewData.self, from: Data(json.utf8))) ?? .unknown
    entries[key] = Entry(raw: nil, value: value)
  }
  func poll(_ client: Client, target: AgentRuntimeTarget) async {
    while !Task.isCancelled {
      await refresh(client, target: target)
      do { try await Task.sleep(for: .seconds(30)) } catch { return }
    }
  }
}
