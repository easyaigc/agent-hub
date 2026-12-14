import Foundation
import Combine
import MobileCore

@MainActor
final class AntigravityCoordinationController: ObservableObject {
  let host: Client
  @Published var snapshot: AntigravityDesktopSnapshot?
  @Published var directory: AntigravityDesktopDirectory?
  @Published var selection: String?
  @Published var drafts: [String: String] = [:]
  @Published var recovered: [String: AntigravityDesktopReceipt] = [:]
  @Published var sharingRequest: AISharingRequest?
  @Published var connectionFailure: String?
  @Published var sendFailure: String?
  @Published var refreshing = false
  @Published var sending = false

  init(host: Client) {
    self.host = host
  }

  func conversationID(_ value: AntigravityDesktopSnapshot) -> String? {
    value.connectionMode == .bound ? value.conversationId : selection
  }

  func waitingKey(_ value: AntigravityDesktopSnapshot, _ conversation: String) -> String {
    let target = value.target
    if value.connectionMode == .bound {
      // Retain the key used by previously installed v1 clients.
      return "antigravity.pending.\(target.hostId).\(target.runtimeId).\(conversation)"
    }
    return "antigravity.pending.v2.\(target.hostId).\(target.workspaceId).\(target.runtimeId).\(conversation)"
  }

  func waitingID(_ key: String) -> String? {
    let defaults = UserDefaults.standard
    if let data = defaults.data(forKey: key) {
      return (try? JSONDecoder().decode(AntigravityDesktopSend.self, from: data))?.operationId
    }
    return defaults.string(forKey: key)
  }

  func hasPendingOperation(_ key: String) -> Bool {
    UserDefaults.standard.object(forKey: key) != nil
  }

  func endWaiting(_ key: String, _ operationId: String) {
    let defaults = UserDefaults.standard
    defaults.set(defaults.object(forKey: key), forKey: "\(key).detached.\(operationId)")
    defaults.removeObject(forKey: key)
  }

  func canSend(
    _ value: AntigravityDesktopSnapshot, _ conversation: String, directory: AntigravityDesktopDirectory?
  ) -> Bool {
    AntigravityPolicy.shared.coordinationCanSend(
      ready: value.ready,
      machineMode: value.connectionMode == .machine,
      phase: value.phase,
      pending: value.pending,
      directoryReady: directory?.ready == true,
      conversationIdleInDirectory: directory?.activeConversations.contains {
        $0.id == conversation && $0.runState == "RUN_STATE_IDLE"
      } == true,
      hasIncompleteOperationInConversation: value.operations.contains {
        $0.conversationId == conversation && $0.completion == nil
      })
  }

  func statusKey(for value: AntigravityDesktopSnapshot, conversation: String) -> String {
    let ready = canSend(value, conversation, directory: directory)
    return AntigravityPolicy.shared.coordinationStatusKey(
      ready: value.ready, canSend: ready, phase: value.phase)
  }

  func canSubmit(value: AntigravityDesktopSnapshot, conversation: String, message: String) -> Bool {
    let key = waitingKey(value, conversation)
    return !sending && connectionFailure == nil && canSend(value, conversation, directory: directory)
      && !hasPendingOperation(key) && AntigravityPolicy.shared.coordinationCanSubmitText(text: message)
  }

  func selectConversation(_ selected: String?, available: [AntigravityDesktopConversation], for value: AntigravityDesktopSnapshot, store: SessionStore) {
    guard let selected, available.contains(where: { $0.id == selected }),
      snapshot?.target == value.target else { return }
    selection = selected
    store.rememberAntigravityConversation(selected, for: value.target)
  }

  func receipts(_ value: AntigravityDesktopSnapshot, _ conversation: String) -> [AntigravityDesktopReceipt] {
    let current = value.operations.filter { $0.conversationId == conversation }
    let currentIDs = Set(current.map(\.id))
    let recoveredMissing = recovered.values.filter {
      $0.conversationId == conversation && !currentIDs.contains($0.id)
    }
    return current + recoveredMissing.sorted { $0.id < $1.id }
  }

  func scope(_ value: AntigravityDesktopSnapshot) -> AISharingScope {
    AISharingScope(target: value.target, model: "follow-computer")
  }

  func allowAISharing(_ request: AISharingRequest, store: SessionStore) {
    if let snapshot, store.client?.id == host.id, request.scope == scope(snapshot) {
      store.recordAISharingGrant(request)
    }
    sharingRequest = nil
  }

  func refresh(store: SessionStore) async {
    guard !refreshing else { return }
    refreshing = true
    defer { refreshing = false }
    do {
      let value = try await HostService.antigravitySnapshot(host)
      let catalog = value.connectionMode == .machine
        ? try await HostService.antigravityDirectory(host) : nil
      try Task.checkCancellation()
      if let previous = snapshot, previous.target != value.target || previous.connectionMode != value.connectionMode {
        selection = nil
        recovered = [:]
      }
      if let catalog, catalog.ready {
        selection = catalog.preferredConversation(
          current: selection, remembered: store.lastAntigravityConversation(for: value.target))
        if let selection { store.rememberAntigravityConversation(selection, for: value.target) }
      }
      directory = catalog
      snapshot = value
      if let conversation = conversationID(value) {
        let key = waitingKey(value, conversation)
        if let id = waitingID(key) {
          let record = try await HostService.antigravitySnapshot(host, operationId: id)
          guard record.target == value.target, record.connectionMode == value.connectionMode,
            record.conversationId == value.conversationId else { throw HostServiceError.wrongHost }
          guard record.operations.count <= 1,
            record.operations.allSatisfy({ $0.id == id && $0.conversationId == conversation })
          else { throw HostServiceError.invalidResponse }
          if let receipt = record.operations.first, waitingID(key) == id {
            recovered[id] = receipt
            if AntigravityPolicy.shared.shouldClearCoordinationWaiting(receiptCompleted: receipt.completion != nil) {
              UserDefaults.standard.removeObject(forKey: key)
            }
          }
        }
      }
      connectionFailure = nil
    } catch is CancellationError {
      return
    } catch {
      connectionFailure = error.localizedDescription
    }
  }

  func send(to value: AntigravityDesktopSnapshot, conversation: String, store: SessionStore) async {
    let key = waitingKey(value, conversation)
    let message = drafts[key, default: ""]
    let sharingScope = scope(value)
    guard !sending, store.client?.id == host.id, conversationID(value) == conversation,
      canSend(value, conversation, directory: directory), !hasPendingOperation(key),
      AntigravityPolicy.shared.coordinationCanSubmitText(text: message)
    else { return }
    if store.saved.aiSharingGrants?.contains(where: { $0.scope == sharingScope }) != true {
      sharingRequest = AISharingRequest(scope: sharingScope, targetKey: key,
        computerName: host.displayName, agentName: "Antigravity", modelName: L10n.tr("跟随电脑端配置"))
      return
    }

    sending = true
    defer { sending = false }
    sendFailure = nil
    do {
      let fresh = try await HostService.antigravitySnapshot(host)
      guard fresh.target == value.target, fresh.connectionMode == value.connectionMode,
        fresh.conversationId == value.conversationId else { throw HostServiceError.wrongHost }
      let catalog = fresh.connectionMode == .machine
        ? try await HostService.antigravityDirectory(host) : nil
      try Task.checkCancellation()
      guard store.client?.id == host.id, snapshot?.target == value.target,
        snapshot?.connectionMode == value.connectionMode, conversationID(value) == conversation,
        !hasPendingOperation(key),
        store.saved.aiSharingGrants?.contains(where: { $0.scope == sharingScope }) == true
      else { throw HostServiceError.wrongHost }
      guard canSend(fresh, conversation, directory: catalog) else {
        throw HostServiceError.message(L10n.tr("Antigravity 会话暂不可发送，请刷新后重试。"))
      }
      let operation = AntigravityDesktopSend(operationId: UUID().uuidString.lowercased(),
        target: value.target, mode: value.connectionMode, conversationId: conversation, text: message)
      let payload = try operation.payload()
      UserDefaults.standard.set(try JSONEncoder().encode(operation), forKey: key)
      let receipt: AntigravityDesktopReceipt = try await HostService.post(host, "v1/antigravity", payload)
      guard receipt.id == operation.operationId, receipt.conversationId == conversation else {
        throw HostServiceError.invalidResponse
      }
      recovered[receipt.id] = receipt
      if drafts[key] == message { drafts.removeValue(forKey: key) }
      if AntigravityPolicy.shared.shouldClearCoordinationWaiting(receiptCompleted: receipt.completion != nil) {
        UserDefaults.standard.removeObject(forKey: key)
      }
    } catch {
      sendFailure = error.localizedDescription
    }
    await refresh(store: store)
  }
}
