import Foundation
import CryptoKit
import Darwin
import MobileCore
import UniformTypeIdentifiers

private actor AntigravityClientState {
  private var sequences: [String: (seq: Int, serverCursor: String)] = [:]
  private var capabilitiesByHost: [String: [String]] = [:]
  private var cachedSnapshots: [String: AntigravityDesktopSnapshot] = [:]

  func key(hostId: String, conversationId: String) -> String {
    hostId + ":" + conversationId
  }

  func recordWorkspace(_ hostId: String, snapshot: AntigravityDesktopSnapshot, capabilities: [String]) {
    cachedSnapshots[hostId] = snapshot
    capabilitiesByHost[hostId] = capabilities
  }

  func cachedSnapshot(for hostId: String) -> AntigravityDesktopSnapshot? {
    cachedSnapshots[hostId]
  }

  func capabilities(for hostId: String) -> [String]? {
    capabilitiesByHost[hostId]
  }

  func currentSequence(hostId: String, conversationId: String) -> Int {
    max(1, sequences[key(hostId: hostId, conversationId: conversationId)]?.seq ?? 1)
  }

  func serverCursor(hostId: String, conversationId: String, afterSeq: Int) -> String? {
    guard let entry = sequences[key(hostId: hostId, conversationId: conversationId)],
      entry.seq == afterSeq else { return nil }
    return entry.serverCursor
  }

  func update(hostId: String, conversationId: String, serverCursor: String, changed: Bool) -> Int {
    let k = key(hostId: hostId, conversationId: conversationId)
    let existing = sequences[k]
    let nextSeq: Int
    if let existing {
      if changed || existing.serverCursor != serverCursor {
        nextSeq = max(existing.seq + 1, 2)
      } else {
        nextSeq = existing.seq
      }
    } else {
      nextSeq = changed ? 2 : 1
    }
    sequences[k] = (nextSeq, serverCursor)
    return nextSeq
  }
}

struct AntigravityAgentClient: AgentClient {
  private let state = AntigravityClientState()

  static func epoch(for conversationId: String) -> String {
    "antigravity:" + conversationId
  }

  static func mapRunState(_ raw: String) -> String {
    switch raw {
    case "RUN_STATE_RUNNING", "RUN_STATE_CANCELLING":
      return "running"
    case "RUN_STATE_IDLE":
      return "idle"
    default:
      return "unknown"
    }
  }

  static func mapPhase(_ phase: String) -> String {
    switch phase {
    case "running":
      return "running"
    case "idle":
      return "idle"
    default:
      return "unknown"
    }
  }

  static func mapReceiptState(_ raw: String) -> String {
    AntigravityPolicy.shared.mapReceiptState(raw: raw)
  }

  func normalizedCapabilities(_ capabilities: [String], connectionMode: String?) -> [String] {
    AntigravityPolicy.shared.normalizedCapabilities(capabilities: capabilities, connectionMode: connectionMode)
  }

  func connectionTitle(_ client: Client) async -> String? {
    client.endpoint?.hasPrefix("http") == true ? L10n.tr("直连电脑") : nil
  }

  func workspace(_ client: Client, projectCursor: String?, threadCursor: String?) async throws
    -> WorkspaceSnapshot
  {
    let snapshot = try await HostService.antigravitySnapshot(client)
    var rawCaps = snapshot.capabilities ?? ["antigravity:desktop:v1"]
    if snapshot.capabilities == nil && snapshot.connectionMode == .machine {
      rawCaps.append("antigravity:desktop:v2")
    }
    let caps = normalizedCapabilities(rawCaps, connectionMode: snapshot.connectionMode.rawValue)
    await state.recordWorkspace(client.id, snapshot: snapshot, capabilities: caps)

    var projects: [Project] = []
    var threads: [Conversation] = []

    if snapshot.connectionMode == .machine {
      // Original machine-v2 predates scoped directory parameters. Only its
      // read-only first page uses the original wire format, never a write.
      let basic = snapshot.capabilities == nil && threadCursor == nil
      let directory = try await HostService.antigravityDirectory(
        client, cursor: threadCursor, target: basic ? nil : snapshot.target,
        readerId: basic ? nil : client.readingScopeId)
      if basic {
        let after = try await HostService.antigravitySnapshot(client)
        guard after.connectionMode == .machine, after.target == snapshot.target,
          directory.target == nil || directory.target == snapshot.target
        else { throw HostServiceError.wrongHost }
      }
      var projectById: [String: Project] = [:]
      for item in directory.projects ?? [] {
        let project = Project(
          id: item.id, hostId: client.id, name: item.name,
          roots: item.resolvedRoots)
        projectById[item.id] = project
        projects.append(project)
      }
      for item in directory.activeConversations {
        let projectId = item.projectId.flatMap {
          $0.isEmpty || $0 == "outside-of-project" ? nil : $0
        }
        if let projectId, projectById[projectId] == nil {
          let shortId = String(projectId.prefix(6))
          let fallback = Project(
            id: projectId, hostId: client.id,
            name: L10n.tr("未命名项目") + " · " + shortId, roots: [])
          projectById[projectId] = fallback
          projects.append(fallback)
        }
        let cleanedTitle = item.title?.trimmingCharacters(in: .whitespacesAndNewlines)
        let summaryTitle = item.summary?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title =
          (cleanedTitle?.isEmpty == false ? cleanedTitle : nil)
          ?? (summaryTitle?.isEmpty == false ? summaryTitle : nil)
          ?? String(item.id.prefix(8))
        threads.append(Conversation(
          id: item.id,
          hostId: client.id,
          projectId: projectId,
          title: title,
          state: item.waitingForApproval == true && caps.contains("approvals") ? "waiting-for-approval" : Self.mapRunState(item.runState),
          readState: item.readState,
          archived: item.archived, lastActivityAt: item.lastActivityAt,
          backgroundTaskCount: item.backgroundTaskCount))
      }
      let pinnedThreadIds = directory.sidebar?.pinned
        .filter { $0.kind == "thread" }
        .map(\.id)
      return WorkspaceSnapshot(
        hostId: client.id,
        name: client.name,
        connectionMode: snapshot.connectionMode.rawValue,
        projects: projects,
        threads: threads,
        nextProjectCursor: nil,
        nextThreadCursor: directory.nextCursor,
        capabilities: caps,
        clientType: ClientType(id: "antigravity", name: "Antigravity"),
        agentConnectionState: AgentConnectionState(
          target: snapshot.target,
          phase: snapshot.ready ? .connected : .connecting,
          transportId: nil,
          processHealthy: snapshot.ready,
          runtimeConnected: snapshot.ready,
          historyReadable: caps.contains("antigravity:history:v1")),
        readTarget: snapshot.target,
        pinnedThreadIds: pinnedThreadIds,
        sidebar: directory.sidebar)
    } else if let conversationId = snapshot.conversationId, UUID(uuidString: conversationId) != nil {
      threads.append(Conversation(
        id: conversationId,
        hostId: client.id,
        projectId: nil,
        title: L10n.tr("Antigravity 绑定会话"),
        state: Self.mapPhase(snapshot.phase),
        archived: false))
    }

    return WorkspaceSnapshot(
      hostId: client.id,
      name: client.name,
      connectionMode: snapshot.connectionMode.rawValue,
      projects: projects,
      threads: threads,
      nextProjectCursor: nil,
      nextThreadCursor: nil,
      capabilities: caps,
      clientType: ClientType(id: "antigravity", name: "Antigravity"),
      agentConnectionState: AgentConnectionState(
        target: snapshot.target,
        phase: snapshot.ready ? .connected : .connecting,
        transportId: nil,
        processHealthy: snapshot.ready,
        runtimeConnected: snapshot.ready,
        historyReadable: caps.contains("antigravity:history:v1")),
      readTarget: snapshot.target)
  }

  static func normalizeMessages(_ messages: [ChatMessage], running: Bool) -> [ChatMessage] {
    var result: [ChatMessage] = []
    result.reserveCapacity(messages.count)
    for (index, message) in messages.enumerated() {
      let isLiveTail = running && index == messages.count - 1
      let normalized = AntigravityPolicy.shared.normalizeHistoryMessage(
        id: message.id,
        role: message.role,
        kind: message.kind,
        text: message.text,
        detail: message.detail,
        status: message.status,
        isLiveTail: isLiveTail)
      for item in normalized {
        if item.preservesSourceExtras {
          result.append(ChatMessage(
            id: item.id,
            role: item.role,
            text: item.text,
            files: message.files,
            kind: item.kind,
            status: item.status,
            detail: item.detail,
            attachments: message.attachments,
            blocks: message.blocks,
            runId: message.runId,
            replyPhase: message.replyPhase,
            replyMessageId: message.replyMessageId,
            readingProjection: message.readingProjection,
            planArtifact: message.planArtifact,
            createdAt: message.createdAt))
        } else {
          result.append(ChatMessage(
            id: item.id,
            role: item.role,
            text: item.text,
            files: [],
            kind: item.kind,
            status: item.status,
            detail: item.detail,
            runId: message.runId,
            createdAt: message.createdAt))
        }
      }
    }
    return result
  }

  func history(_ client: Client, threadId: String, cursor: String?) async throws -> HistorySnapshot {
    let epoch = Self.epoch(for: threadId)
    do {
      let remote = try await HostService.antigravityHistory(
        client, conversationId: threadId, cursor: cursor, readerId: client.readingScopeId)
      let seq = await state.currentSequence(hostId: client.id, conversationId: threadId)
      let caps = await state.capabilities(for: client.id)
      let approvals = caps?.contains("approvals") == true ? (remote.approvals ?? []) : []
      guard Set(approvals.map(\.id)).count == approvals.count,
        approvals.allSatisfy({ $0.threadId == threadId && UUID(uuidString: $0.id) != nil &&
          UUID(uuidString: $0.turnId) != nil && Set($0.questions.map(\.id)).count == $0.questions.count })
      else { throw HostServiceError.invalidResponse }
      let runtimeState = approvals.isEmpty ? Self.mapRunState(remote.runState) : "waiting-for-approval"
      let runtime = ThreadRuntime(
        state: runtimeState,
        turnId: remote.activeTurnId,
        plan: remote.plan ?? [],
        error: AntigravityPolicy.shared.currentFailure(
          latestPage: cursor == nil, state: runtimeState, inProgress: remote.turnInProgress,
          kind: remote.messages.last?.kind, text: remote.messages.last?.text),
        approvals: approvals,
        receipts: remote.receipts ?? [],
        canControl: nil,
        generationSettings: remote.lastObservedModel.map {
          GenerationOptions(model: $0, effort: nil, permissionMode: nil)
        })
      let projectedThread = Conversation(
        id: threadId, hostId: client.id, projectId: nil, title: "",
        state: runtimeState, readState: remote.readState, lastActivityAt: remote.lastActivityAt,
        backgroundTaskCount: remote.backgroundTaskCount)
      let windowSpec = HistoryWindowPolicy.shared.antigravityWindow(
        hasNextCursor: remote.nextCursor != nil,
        requestedCursor: cursor)
      let historyWindow = windowSpec.kind.map { HistoryWindow(version: 1, kind: $0) }
      let historyRevision = windowSpec.revision == HistoryWindowPolicy.shared.ABSENT_REVISION
        ? nil
        : Int(windowSpec.revision)
      let normalizedMessages = Self.normalizeMessages(
        remote.messages,
        running: remote.runState == "RUN_STATE_RUNNING")
      return HistorySnapshot(
        readTarget: remote.target,
        hostId: client.id,
        threadId: threadId,
        thread: projectedThread,
        messages: normalizedMessages,
        nextCursor: remote.nextCursor,
        runtime: runtime,
        epoch: epoch,
        cursor: seq,
        historyWindow: historyWindow,
        synchronization: nil,
        historyRevision: historyRevision,
        threadMetadataPartial: true)
    } catch HostServiceError.rejected(404, _) {
      // Backward-compatible fallback for Hosts without /v1/antigravity/history
      let snapshot = try await HostService.antigravitySnapshot(client)
      let seq = await state.currentSequence(hostId: client.id, conversationId: threadId)
      let matchingOps = snapshot.operations.filter {
        $0.conversationId == threadId || ($0.conversationId == nil && snapshot.conversationId == threadId)
      }
      var messages: [ChatMessage] = [
        ChatMessage(
          id: "agy-legacy-notice-" + threadId,
          role: "assistant",
          text: L10n.tr("当前电脑连接程序暂不支持完整 Antigravity 历史同步，可升级 Host 或使用协调消息视图查看发送回执。"),
          kind: "systemMessage",
          status: "completed")
      ]
      for op in matchingOps.reversed() {
        if let completion = op.completion, !completion.reply.isEmpty {
          messages.append(ChatMessage(
            id: "agy-legacy-reply-" + op.operationId,
            role: "assistant",
            text: completion.reply,
            kind: "agentMessage",
            status: "completed"))
        }
        if let failure = op.failure {
          messages.append(ChatMessage(
            id: "agy-failure-" + op.operationId, role: "tool", text: failure,
            kind: "turnFailure", status: "failed"))
        }
      }
      let runtime = ThreadRuntime(
        state: Self.mapPhase(snapshot.phase),
        turnId: nil,
        plan: [],
        error: nil,
        approvals: [],
        receipts: [],
        canControl: false)
      return HistorySnapshot(
        readTarget: snapshot.target,
        hostId: client.id,
        threadId: threadId,
        thread: nil,
        messages: messages,
        nextCursor: nil,
        runtime: runtime,
        epoch: epoch,
        cursor: seq)
    }
  }

  func events(_ client: Client, epoch: String, after: Int, threadId: String) async throws
    -> EventBatch
  {
    let expectedEpoch = Self.epoch(for: threadId)
    let serverAfter = epoch == expectedEpoch
      ? await state.serverCursor(hostId: client.id, conversationId: threadId, afterSeq: after)
      : nil
    let remote = try await HostService.antigravityEvents(
      client, conversationId: threadId, after: serverAfter)
    let isInitialSync = serverAfter == nil
    let changed = !remote.events.isEmpty || isInitialSync
    let nextSeq = await state.update(
      hostId: client.id, conversationId: threadId, serverCursor: remote.cursor, changed: !remote.events.isEmpty)
    var events: [HostEvent] = []
    if changed {
      let snapshot = try await history(client, threadId: threadId, cursor: nil)
      let alignedSnapshot = HistorySnapshot(
        readTarget: snapshot.readTarget,
        hostId: snapshot.hostId,
        threadId: snapshot.threadId,
        thread: snapshot.thread,
        messages: snapshot.messages,
        nextCursor: snapshot.nextCursor,
        runtime: snapshot.runtime,
        epoch: expectedEpoch,
        cursor: nextSeq,
        historyWindow: snapshot.historyWindow,
        synchronization: snapshot.synchronization,
        historyRevision: snapshot.historyRevision,
        threadMetadataPartial: snapshot.threadMetadataPartial)
      events.append(HostEvent(threadId: threadId, snapshot: alignedSnapshot))
    }
    let caps = await state.capabilities(for: client.id)
    return EventBatch(
      hostId: client.id,
      epoch: expectedEpoch,
      cursor: nextSeq,
      reset: isInitialSync,
      events: events,
      ready: true,
      capabilities: caps)
  }

  private func resolvedTarget(_ client: Client) async throws -> (scoped: Client, snapshot: AntigravityDesktopSnapshot, caps: [String]) {
    let snapshot: AntigravityDesktopSnapshot
    if let cached = await state.cachedSnapshot(for: client.id) {
      snapshot = cached
    } else {
      snapshot = try await HostService.antigravitySnapshot(client)
    }
    if let expected = client.agentConnection?.target ?? client.readingTarget,
      expected.runtimeId != "pending",
      expected != snapshot.target
    {
      throw HostServiceError.wrongHost
    }
    let caps = await state.capabilities(for: client.id)
      ?? normalizedCapabilities(snapshot.capabilities ?? [], connectionMode: snapshot.connectionMode.rawValue)
    var scoped = client
    scoped.codexDirect = nil
    scoped.readingTarget = snapshot.target
    return (scoped, snapshot, caps)
  }

  private func encodedTarget(_ target: AgentRuntimeTarget) throws -> String {
    String(decoding: try JSONEncoder().encode(target), as: UTF8.self)
  }

  func send(_ client: Client, reply: PendingReply) async throws -> DeliveryReceipt {
    let (_, snapshot, caps) = try await resolvedTarget(client)
    if !reply.attachmentIds.isEmpty && !caps.contains("attachments:reference:v1") {
      throw HostServiceError.message(L10n.tr("当前电脑连接程序暂不支持 Antigravity 聊天附件引用，请更新电脑端后重试。"))
    }
    let sendMode: String? = snapshot.connectionMode == .machine
      && (reply.mode == "queue" || reply.mode == "steer" || reply.mode == "next-turn")
      ? reply.mode : nil
    let operation = AntigravityDesktopSend(
      operationId: reply.clientMessageId.lowercased(),
      target: snapshot.target,
      mode: snapshot.connectionMode,
      conversationId: reply.threadId,
      text: reply.text,
      asUser: snapshot.connectionMode == .machine ? true : nil,
      model: snapshot.connectionMode == .machine && reply.mode != "steer" ? reply.model : nil,
      effort: reply.mode != "steer" ? reply.effort : nil,
      deliveryMode: sendMode,
      expectedTurnId: snapshot.connectionMode == .machine ? reply.expectedTurnId : nil,
      attachmentIds: reply.attachmentIds,
      strictV3: snapshot.connectionMode == .machine && caps.contains("antigravity:write:v3"))
    let receipt: AntigravityDesktopReceipt = try await HostService.post(
      client, "v1/antigravity", try operation.payload())
    guard receipt.operationId.lowercased() == operation.operationId,
      receipt.conversationId == nil || receipt.conversationId == reply.threadId
    else { throw HostServiceError.wrongHost }
    return DeliveryReceipt(
      clientMessageId: reply.clientMessageId,
      hostId: client.id,
      threadId: receipt.conversationId ?? reply.threadId,
      state: Self.mapReceiptState(receipt.state),
      turnId: receipt.receiptTurnId,
      error: receipt.failure,
      text: receipt.text ?? reply.text,
      attachmentIds: receipt.attachmentIds ?? reply.attachmentIds,
      queueSource: receipt.queueSource,
      queuePresent: receipt.queuePresent,
      canExecuteNow: receipt.canExecuteNow)
  }

  func receipt(_ client: Client, id: String, threadId: String) async throws -> DeliveryReceipt {
    let normalized = id.lowercased()
    let snapshot = try await HostService.antigravitySnapshot(client, operationId: normalized)
    guard let op = snapshot.operations.first(where: { $0.operationId.lowercased() == normalized }) else {
      return DeliveryReceipt(
        clientMessageId: id,
        hostId: client.id,
        threadId: threadId,
        state: "uncertain",
        turnId: nil,
        error: nil)
    }
    if let opConv = op.conversationId, opConv != threadId {
      throw HostServiceError.wrongHost
    }
    return DeliveryReceipt(
      clientMessageId: id,
      hostId: client.id,
      threadId: op.conversationId ?? threadId,
      state: Self.mapReceiptState(op.state),
      turnId: op.receiptTurnId,
      error: op.failure,
      text: op.text,
      attachmentIds: op.attachmentIds,
      queueSource: op.queueSource,
      queuePresent: op.queuePresent,
      canExecuteNow: op.canExecuteNow)
  }

  func createThread(_ client: Client, projectId: String?, operationId: String) async throws
    -> Conversation
  {
    let (_, snapshot, _) = try await resolvedTarget(client)
    struct CreationResponse: Decodable {
      let phase: String
      let conversation: Conversation?
      let error: String?
    }
    let targetObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot.target))
    var body: [String: Any] = [
      "target": targetObj,
      "projectId": projectId as Any? ?? NSNull(),
      "clientOperationId": operationId,
    ]
    body["hostId"] = client.id
    let response: CreationResponse = try await HostService.post(client, "v1/antigravity/threads", body)
    if response.phase == "confirmed", let conversation = response.conversation {
      guard conversation.hostId == client.id else { throw HostServiceError.wrongHost }
      return conversation
    }
    throw HostServiceError.message(response.error ?? L10n.tr("Antigravity 新建会话结果待确认，请查询原操作。"))
  }

  func threadCreationStatus(_ client: Client, projectId: String?, operationId: String) async throws
    -> Conversation?
  {
    let (_, snapshot, _) = try await resolvedTarget(client)
    struct CreationResponse: Decodable {
      let phase: String
      let conversation: Conversation?
      let error: String?
    }
    let response: CreationResponse = try await HostService.load(HostService.request(
      try HostService.url(client, "v1/antigravity/threads", [
        "id": operationId, "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id)))
    if response.phase == "confirmed", let conversation = response.conversation {
      guard conversation.hostId == client.id else { throw HostServiceError.wrongHost }
      return conversation
    }
    if response.phase == "rejected" {
      throw HostServiceError.message(response.error ?? L10n.tr("Antigravity 拒绝了此次新建会话"))
    }
    return nil
  }

  func chatAction(_ client: Client, request: ChatActionRequest) async throws -> ChatActionReceipt {
    let (_, snapshot, _) = try await resolvedTarget(client)
    guard request.hostId == client.id, request.target == snapshot.target else {
      throw HostServiceError.wrongHost
    }
    return try await HostService.load(HostService.request(
      try HostService.url(client, "v1/antigravity/actions"),
      token: CredentialVault.token(client.id),
      method: "POST",
      body: try JSONEncoder().encode(request)))
  }

  func chatActionStatus(_ client: Client, threadId: String, operationId: String) async throws
    -> ChatActionReceipt
  {
    let (_, snapshot, _) = try await resolvedTarget(client)
    return try await HostService.load(HostService.request(
      try HostService.url(client, "v1/antigravity/actions", [
        "threadId": threadId, "id": operationId, "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id)))
  }

  func models(_ client: Client) async throws -> ModelList {
    struct Directory: Decodable {
      let models: [CodexModel]
      let effortModels: [CodexModel]?
    }
    let (_, snapshot, _) = try await resolvedTarget(client)
    let directory: Directory = try await HostService.load(HostService.request(
      try HostService.url(client, "v1/antigravity/models", [
        "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id)))
    return ModelList(models: directory.models + (directory.effortModels ?? []))
  }

  func acknowledgeRead(_ client: Client, threadId: String, readerId: String, position: ReadPosition)
    async throws -> ReadAcknowledgement
  {
    let (_, snapshot, _) = try await resolvedTarget(client)
    let posValue = try JSONSerialization.jsonObject(with: JSONEncoder().encode(position))
    let targetValue = try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot.target))
    return try await HostService.post(client, "v1/antigravity/read", [
      "threadId": threadId,
      "readerId": readerId,
      "position": posValue,
      "target": targetValue,
    ])
  }

  func registerNotifications(_ client: Client, registration: TaskNotificationRegistration) async throws
    -> TaskNotificationStatus
  {
    let (_, snapshot, _) = try await resolvedTarget(client)
    let value = try JSONSerialization.jsonObject(with: JSONEncoder().encode(registration))
    return try await HostService.post(
      client, "v1/notifications/register", ["registration": value],
      query: ["target": try encodedTarget(snapshot.target)])
  }

  func unregisterNotifications(_ client: Client, deviceId: String) async throws {
    let (_, snapshot, _) = try await resolvedTarget(client)
    let _: TaskNotificationStatus = try await HostService.post(
      client, "v1/notifications/unregister", ["deviceId": deviceId],
      query: ["target": try encodedTarget(snapshot.target)])
  }

  func notificationEvents(_ client: Client, deviceId: String, after: String) async throws
    -> TaskNotificationFeed
  {
    let (_, snapshot, _) = try await resolvedTarget(client)
    return try await HostService.load(HostService.request(
      try HostService.url(client, "v1/notifications/events", [
        "deviceId": deviceId, "after": after, "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id)))
  }

  func updateNotificationPreferences(
    _ client: Client, deviceId: String, target: AgentRuntimeTarget, preferences: TaskNotificationPreferences
  ) async throws -> TaskNotificationStatus {
    let (_, snapshot, _) = try await resolvedTarget(client)
    guard target == snapshot.target else { throw HostServiceError.wrongHost }
    let prefs = try JSONSerialization.jsonObject(with: JSONEncoder().encode(preferences))
    let identity = try JSONSerialization.jsonObject(with: JSONEncoder().encode(target))
    return try await HostService.post(
      client, "v1/notifications/preferences",
      ["deviceId": deviceId, "target": identity, "preferences": prefs],
      query: ["target": try encodedTarget(snapshot.target)])
  }

  func stop(_ client: Client, threadId: String, turnId: String) async throws -> CommandResult {
    let (_, snapshot, caps) = try await resolvedTarget(client)
    guard caps.contains("stop") else {
      throw HostServiceError.message(L10n.tr("Antigravity 暂不支持从手机端中断正在执行的回复"))
    }
    let targetObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot.target))
    return try await HostService.post(client, "v1/antigravity/stop", [
      "target": targetObj,
      "threadId": threadId,
      "turnId": turnId,
    ])
  }

  func cancelQueue(_ client: Client, threadId: String, messageId: String) async throws -> CommandResult {
    let (_, snapshot, caps) = try await resolvedTarget(client)
    guard caps.contains("queue") else {
      throw HostServiceError.unavailable
    }
    let targetObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot.target))
    return try await HostService.post(client, "v1/antigravity/queue/cancel", [
      "target": targetObj,
      "threadId": threadId,
      "clientMessageId": messageId.lowercased(),
    ])
  }

  func executeQueue(
    _ client: Client, threadId: String, messageId: String, expectedTurnId: String?
  ) async throws -> CommandResult {
    let (_, snapshot, caps) = try await resolvedTarget(client)
    guard caps.contains("queue:execute") else {
      throw HostServiceError.message(L10n.tr("此客户端未开放立即执行队列"))
    }
    let targetObj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot.target))
    var body: [String: Any] = [
      "target": targetObj,
      "threadId": threadId,
      "clientMessageId": messageId.lowercased(),
    ]
    if let expectedTurnId, !expectedTurnId.isEmpty {
      body["expectedTurnId"] = expectedTurnId
    }
    return try await HostService.post(client, "v1/antigravity/queue/execute", body)
  }

  func approve(
    _ client: Client, approval: Approval, decision: String, answers: [String: [String]]
  ) async throws -> CommandResult {
    let (_, snapshot, caps) = try await resolvedTarget(client)
    guard caps.contains("approvals"), snapshot.connectionMode == .machine else { throw HostServiceError.unavailable }
    struct Receipt: Decodable {
      let version: Int
      let target: AgentRuntimeTarget
      let threadId, turnId, approvalId, operationId, phase: String
      let ok: Bool
    }
    let operationId = UUID().uuidString.lowercased()
    let path = "v1/antigravity/approvals"
    let body: [String: Any] = [
      "version": 1, "target": try JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot.target)),
      "threadId": approval.threadId, "turnId": approval.turnId, "approvalId": approval.id,
      "operationId": operationId, "decision": decision, "answers": answers,
    ]
    func status() async throws -> Receipt {
      try await HostService.load(HostService.request(try HostService.url(client, path, [
        "target": try encodedTarget(snapshot.target), "threadId": approval.threadId, "operationId": operationId,
      ]), token: CredentialVault.token(client.id)))
    }
    func checked(_ receipt: Receipt) throws -> Receipt {
      guard receipt.version == 1, receipt.target == snapshot.target, receipt.threadId == approval.threadId,
        receipt.turnId == approval.turnId, receipt.approvalId == approval.id, receipt.operationId == operationId
      else { throw HostServiceError.wrongHost }
      return receipt
    }
    var result: Receipt
    do {
      result = try await HostService.post(client, path, body)
    } catch {
      guard !Task.isCancelled, let recovered = try? await status() else { throw error }
      result = recovered
    }
    result = try checked(result)
    if result.phase == "pending" {
      try await Task.sleep(nanoseconds: 600_000_000)
      result = try checked(await status())
    }
    guard result.phase == "confirmed", result.ok else {
      throw HostServiceError.message(L10n.tr("回复未确认，请刷新请求"))
    }
    return CommandResult(ok: true)
  }

  func voiceReadiness(_ client: Client) async throws -> VoiceTranscriptionReadiness {
    let (_, snapshot, caps) = try await resolvedTarget(client)
    guard caps.contains("voice:target-bound:v1") else {
      return VoiceTranscriptionReadiness(
        hostId: client.id, available: false,
        reason: L10n.tr("当前电脑连接程序暂不支持 Antigravity 电脑端转写，请使用手机本地听写。"),
        maxBytes: 12 * 1024 * 1024, maxDurationMs: 300_000)
    }
    struct Envelope: Decodable {
      let version: Int
      let target: AgentRuntimeTarget
      let providerId: String
      let readiness: VoiceTranscriptionReadiness
    }
    let query = ["target": try encodedTarget(snapshot.target)]
    do {
      let envelope: Envelope = try await HostService.load(HostService.request(
        try HostService.url(client, "v1/voice/readiness", query),
        token: CredentialVault.token(client.id)))
      guard envelope.version == 1, envelope.target == snapshot.target,
        envelope.providerId == "antigravity-native",
        envelope.readiness.hostId == client.id
      else {
        throw HostServiceError.wrongHost
      }
      return envelope.readiness
    } catch HostServiceError.rejected(400, _), HostServiceError.rejected(404, _) {
      return VoiceTranscriptionReadiness(
        hostId: client.id, available: false,
        reason: L10n.tr("当前电脑连接程序暂不支持 Antigravity 电脑端转写，请使用手机本地听写。"),
        maxBytes: 12 * 1024 * 1024, maxDurationMs: 300_000)
    }
  }

  func transcribeVoice(_ client: Client, recording: VoiceRecording, threadId: String?, draftId: String) async throws -> String {
    try await targetBoundVoiceResult(client, recording: recording, threadId: threadId, draftId: draftId, queryOnly: false)
  }

  func recoverVoice(_ client: Client, recording: VoiceRecording, threadId: String?, draftId: String) async throws -> String {
    try await targetBoundVoiceResult(client, recording: recording, threadId: threadId, draftId: draftId, queryOnly: true)
  }

  private func targetBoundVoiceResult(
    _ client: Client, recording: VoiceRecording, threadId: String?, draftId: String, queryOnly: Bool
  ) async throws -> String {
    let (_, snapshot, _) = try await resolvedTarget(client)
    let targetParam = try encodedTarget(snapshot.target)
    struct ReceiptEnvelope: Decodable {
      let version: Int
      let target: AgentRuntimeTarget
      let providerId: String
      let receipt: VoiceTranscriptionReceipt
    }
    let manifest = VoiceTranscriptionRequest(
      hostId: client.id, threadId: threadId, draftId: draftId,
      operationId: recording.operationId, mediaType: "audio/wav",
      sizeBytes: recording.data.count, sha256: recording.sha256, durationMs: recording.durationMs)
    func validate(_ env: ReceiptEnvelope) throws -> VoiceTranscriptionReceipt {
      guard env.version == 1, env.target == snapshot.target,
        env.providerId == "antigravity-native",
        try env.receipt.matches(manifest)
      else {
        throw HostServiceError.message(L10n.tr("转写回执与原录音或目标不一致"))
      }
      return env.receipt
    }
    func status(wait: Bool = false) async throws -> VoiceTranscriptionReceipt {
      var request = HostService.request(
        try HostService.url(client, "v1/voice/transcriptions", ["id": manifest.operationId, "target": targetParam]),
        token: CredentialVault.token(client.id))
      if wait { request.setValue("wait=20", forHTTPHeaderField: "Prefer") }
      return try validate(try await HostService.load(request))
    }
    var receipt: VoiceTranscriptionReceipt
    do {
      receipt = try await status()
    } catch HostServiceError.rejected(404, _) {
      guard !queryOnly else {
        throw HostServiceError.message(L10n.tr("转写仍在处理中，录音已保留；点击重试查询原结果。"))
      }
      let env: ReceiptEnvelope = try await HostService.load(HostService.request(
        try HostService.url(client, "v1/voice/transcriptions", ["target": targetParam]),
        token: CredentialVault.token(client.id), method: "POST", body: try JSONEncoder().encode(manifest)))
      receipt = try validate(env)
    }
    if receipt.phase == "awaiting-audio", !queryOnly {
      var request = HostService.request(
        try HostService.url(client, "v1/voice/transcriptions/audio", ["id": manifest.operationId, "target": targetParam]),
        token: CredentialVault.token(client.id), method: "POST", body: recording.data)
      request.setValue("audio/wav", forHTTPHeaderField: "Content-Type")
      receipt = try validate(try await HostService.load(request))
    }
    let deadline = Date().addingTimeInterval(100)
    while receipt.phase == "transcribing", Date() < deadline {
      try Task.checkCancellation()
      receipt = try await status(wait: true)
      if receipt.phase == "transcribing" { try await Task.sleep(for: .milliseconds(700)) }
    }
    if receipt.phase == "completed", let text = receipt.text { return text }
    throw HostServiceError.message(receipt.error ?? L10n.tr("转写仍在处理中，录音已保留；点击重试查询原结果。"))
  }

  func upload(_ client: Client, threadId: String, file: LocalAttachment, data: Data) async throws
    -> RemoteAttachment
  {
    let (_, snapshot, _) = try await resolvedTarget(client)
    let sha = HostService.hash(data)
    let mediaType = UTType(filenameExtension: (file.name as NSString).pathExtension)?.preferredMIMEType
      ?? "application/octet-stream"
    var req = HostService.request(
      try HostService.url(client, "v1/antigravity/attachments", [
        "threadId": threadId, "name": file.name, "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id), method: "POST", body: data)
    req.setValue(mediaType, forHTTPHeaderField: "Content-Type")
    req.setValue(sha, forHTTPHeaderField: "X-Content-SHA256")
    let result: RemoteAttachment = try await HostService.load(req)
    guard result.hostId == client.id, result.threadId == threadId, result.sha256 == sha,
      result.sizeBytes == data.count
    else { throw HostServiceError.wrongHost }
    return result
  }

  func uploadFile(_ client: Client, threadId: String, file: LocalAttachment, source: URL)
    async throws -> RemoteAttachment
  {
    let (scoped, snapshot, _) = try await resolvedTarget(client)
    let (size, hash) = try await Task.detached { try UploadCenter.fileHash(source) }.value
    guard size > 0, size == file.size else { throw HostServiceError.invalidResponse }
    let mediaType = UTType(filenameExtension: (file.name as NSString).pathExtension)?.preferredMIMEType
      ?? "application/octet-stream"
    let manifest = UploadManifest(
      hostId: client.id,
      id: UploadCenter.identifier(scoped, purpose: "attachment", parent: threadId, fileId: file.id),
      name: file.name, mediaType: mediaType, sizeBytes: size, sha256: hash,
      purpose: "attachment", threadId: threadId, creationId: nil, attachmentId: nil)
    let result: RemoteAttachment
    if try await CodexUploadAPI.supported(scoped) {
      let receipt = try await UploadCenter.shared.transfer(scoped, manifest: manifest, source: source)
      result = try receipt.value(RemoteAttachment.self)
    } else {
      var req = HostService.request(
        try HostService.url(client, "v1/antigravity/attachments", [
          "threadId": threadId, "name": file.name, "id": manifest.id,
          "target": try encodedTarget(snapshot.target),
        ]),
        token: CredentialVault.token(client.id), method: "POST")
      req.setValue(mediaType, forHTTPHeaderField: "Content-Type")
      req.setValue(hash, forHTTPHeaderField: "X-Content-SHA256")
      let data = try await UploadCenter.shared.legacyUpload(scoped, manifest: manifest, source: source, request: req)
      result = try JSONDecoder().decode(RemoteAttachment.self, from: data)
    }
    guard result.hostId == client.id, result.threadId == threadId, result.sha256 == hash,
      result.sizeBytes == size
    else { throw HostServiceError.wrongHost }
    return result
  }

  func uploadFile(
    _ client: Client, threadId: String, file: LocalAttachment, source: URL,
    manifest: DesktopCreationFile
  ) async throws -> RemoteAttachment {
    try await uploadFile(client, threadId: threadId, file: file, source: source)
  }

  func uploadCreationFile(_ client: Client, id: String, file: LocalAttachment, source: URL)
    async throws
  {
    throw HostServiceError.unavailable
  }

  func fileTransfers(_ client: Client) async throws -> ComputerFileCatalog {
    let (_, snapshot, _) = try await resolvedTarget(client)
    let value: ComputerFileCatalog = try await HostService.load(HostService.request(
      try HostService.url(client, "v1/file-transfers", ["target": try encodedTarget(snapshot.target)]),
      token: CredentialVault.token(client.id)))
    guard value.hostId == client.id else { throw HostServiceError.wrongHost }
    return value
  }

  func prepareFileTransfer(_ client: Client, file: ComputerFileManifest) async throws -> ComputerFileReceipt {
    let (_, snapshot, _) = try await resolvedTarget(client)
    guard file.hostId == client.id else { throw HostServiceError.wrongHost }
    let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(file)) as! [String: Any]
    let value: ComputerFileReceipt = try await HostService.post(
      client, "v1/file-transfers", body, query: ["target": try encodedTarget(snapshot.target)])
    try value.validate(file)
    return value
  }

  func fileTransfer(_ client: Client, id: String) async throws -> ComputerFileReceipt {
    let (_, snapshot, _) = try await resolvedTarget(client)
    let value: ComputerFileReceipt = try await HostService.load(HostService.request(
      try HostService.url(client, "v1/file-transfers", ["id": id, "target": try encodedTarget(snapshot.target)]),
      token: CredentialVault.token(client.id)))
    guard value.hostId == client.id, value.id == id else { throw HostServiceError.wrongHost }
    return value
  }

  func uploadFileTransfer(_ client: Client, file: ComputerFileManifest, data: Data) async throws -> ComputerFileReceipt {
    let (_, snapshot, _) = try await resolvedTarget(client)
    guard file.hostId == client.id, data.count == file.sizeBytes, HostService.hash(data) == file.sha256 else {
      throw HostServiceError.invalidResponse
    }
    var req = HostService.request(
      try HostService.url(client, "v1/file-transfers/content", ["id": file.id, "target": try encodedTarget(snapshot.target)]),
      token: CredentialVault.token(client.id), method: "POST", body: data)
    req.setValue(file.mediaType, forHTTPHeaderField: "Content-Type")
    let value: ComputerFileReceipt = try await HostService.load(req)
    try value.validate(file)
    guard value.phase == "completed" else { throw HostServiceError.invalidResponse }
    return value
  }

  func uploadTransferFile(_ client: Client, file: ComputerFileManifest, source: URL) async throws
    -> ComputerFileReceipt
  {
    let (scoped, snapshot, _) = try await resolvedTarget(client)
    let manifest = UploadManifest(
      hostId: client.id, id: file.id, name: file.name, mediaType: file.mediaType,
      sizeBytes: file.sizeBytes, sha256: file.sha256, purpose: "file-transfer",
      threadId: nil, creationId: nil, attachmentId: nil)
    let result: ComputerFileReceipt
    if try await CodexUploadAPI.supported(scoped) {
      let receipt = try await UploadCenter.shared.transfer(scoped, manifest: manifest, source: source)
      result = try receipt.value(ComputerFileReceipt.self)
    } else {
      var req = HostService.request(
        try HostService.url(client, "v1/file-transfers/content", [
          "id": file.id, "target": try encodedTarget(snapshot.target),
        ]),
        token: CredentialVault.token(client.id), method: "POST")
      req.setValue(file.mediaType, forHTTPHeaderField: "Content-Type")
      let data = try await UploadCenter.shared.legacyUpload(scoped, manifest: manifest, source: source, request: req)
      result = try JSONDecoder().decode(ComputerFileReceipt.self, from: data)
    }
    try result.validate(file)
    return result
  }

  func uploadRequest(
    _ client: Client, manifest: UploadManifest, action: UploadAction, bytes: Data?,
    sent: (@Sendable (Int64) -> Void)?
  ) async throws -> UploadReceipt {
    let (scoped, _, _) = try await resolvedTarget(client)
    return try await CodexUploadAPI.request(scoped, manifest: manifest, action: action, bytes: bytes, sent: sent)
  }

  func searchHistory(_ client: Client, threadId: String, cursor: String?) async throws -> HistorySnapshot {
    let (_, snapshot, _) = try await resolvedTarget(client)
    var query = ["conversationId": threadId, "target": try encodedTarget(snapshot.target)]
    if let cursor, !cursor.isEmpty { query["cursor"] = cursor }
    do {
      let remote: AntigravityDesktopHistorySnapshot = try await HostService.load(HostService.request(
        try HostService.url(client, "v1/antigravity/search-history", query),
        token: CredentialVault.token(client.id)))
      guard remote.version == 1, remote.hostId == client.id, remote.conversationId == threadId,
        remote.target == snapshot.target
      else {
        throw HostServiceError.wrongHost
      }
      return HistorySnapshot(
        readTarget: remote.target,
        hostId: client.id,
        threadId: threadId,
        thread: nil,
        messages: Self.normalizeMessages(
          remote.messages,
          running: remote.runState == "RUN_STATE_RUNNING"),
        nextCursor: remote.nextCursor,
        runtime: nil,
        epoch: Self.epoch(for: threadId),
        cursor: nil)
    } catch HostServiceError.rejected(404, _) {
      return try await history(client, threadId: threadId, cursor: cursor)
    }
  }

  func subagentHistory(
    _ client: Client, parentThreadId: String, messageId: String, childId: String?, cursor: String?
  ) async throws -> SubagentHistorySnapshot {
    let (_, snapshot, _) = try await resolvedTarget(client)
    var query = [
      "threadId": parentThreadId,
      "messageId": messageId,
      "target": try encodedTarget(snapshot.target),
    ]
    if let childId, !childId.isEmpty { query["childId"] = childId }
    if let cursor, !cursor.isEmpty { query["cursor"] = cursor }
    let value: SubagentHistorySnapshot = try await HostService.load(HostService.request(
      try HostService.url(client, "v1/antigravity/subagents/history", query),
      token: CredentialVault.token(client.id)))
    guard value.version == 1, value.hostId == client.id, value.parentThreadId == parentThreadId,
      value.messageId == messageId, value.readTarget == snapshot.target
    else {
      throw HostServiceError.wrongHost
    }
    return SubagentHistorySnapshot(
      version: value.version,
      hostId: value.hostId,
      readTarget: value.readTarget,
      parentThreadId: value.parentThreadId,
      messageId: value.messageId,
      children: value.children,
      childId: value.childId,
      threadId: value.threadId,
      association: value.association,
      source: value.source,
      messages: Self.normalizeMessages(value.messages, running: false),
      nextCursor: value.nextCursor)
  }

  func resolveMessageFile(
    _ client: Client, threadId: String, messageId: String, reference: String
  ) async throws -> RemoteAttachment {
    let (_, snapshot, _) = try await resolvedTarget(client)
    struct Resolution: Decodable {
      let hostId: String
      let threadId: String
      let messageId: String
      let reference: String
      let readTarget: AgentRuntimeTarget
      let attachment: RemoteAttachment
    }
    let result: Resolution = try await HostService.load(HostService.request(
      try HostService.url(client, "v1/antigravity/attachments/resolve-link", [
        "threadId": threadId,
        "messageId": messageId,
        "reference": reference,
        "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id)))
    let file = result.attachment
    guard result.hostId == client.id, result.threadId == threadId, result.messageId == messageId,
      result.reference == reference, result.readTarget == snapshot.target,
      file.hostId == client.id, file.threadId == threadId, !file.id.isEmpty,
      file.id != ".", file.id != "..", (file.id as NSString).lastPathComponent == file.id,
      !file.name.isEmpty, (file.name as NSString).lastPathComponent == file.name,
      file.sizeBytes >= 0,
      file.sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
    else {
      throw HostServiceError.wrongHost
    }
    return file
  }

  func resolveDocumentFile(
    _ client: Client, file: RemoteAttachment, reference: String, sourceSha256: String
  ) async throws -> RemoteAttachment {
    let (_, snapshot, _) = try await resolvedTarget(client)
    struct Resolution: Decodable {
      let hostId: String
      let threadId: String
      let sourceAttachmentId: String
      let reference: String
      let readTarget: AgentRuntimeTarget
      let attachment: RemoteAttachment
    }
    let result: Resolution = try await HostService.load(HostService.request(
      try HostService.url(client, "v1/antigravity/attachments/resolve-document-link", [
        "threadId": file.threadId,
        "sourceAttachmentId": file.id,
        "reference": reference,
        "sourceSha256": sourceSha256,
        "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id)))
    let current = result.attachment
    guard result.hostId == client.id, result.threadId == file.threadId,
      result.sourceAttachmentId == file.id, result.reference == reference,
      result.readTarget == snapshot.target,
      current.hostId == client.id, current.threadId == file.threadId,
      !current.id.isEmpty, current.id != ".", current.id != "..",
      (current.id as NSString).lastPathComponent == current.id,
      !current.name.isEmpty, (current.name as NSString).lastPathComponent == current.name,
      current.sizeBytes >= 0,
      current.sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
    else {
      throw HostServiceError.wrongHost
    }
    return current
  }

  func prepareMediaRead(
    _ client: Client, file: RemoteAttachment, readId: String, quality: VideoPreviewQuality,
    progress: @escaping @Sendable (Int64, Int64) -> Void
  ) async throws -> MediaReadDescriptor? {
    let (_, snapshot, _) = try await resolvedTarget(client)
    guard file.hostId == client.id, !file.threadId.isEmpty, !file.id.isEmpty,
      UUID(uuidString: readId) != nil else { throw HostServiceError.wrongHost }
    CodexHostRoutes.shared.register(client)
    struct Health: Decodable { let capabilities: [String] }
    var probe = HostService.request(try HostService.url(client, "healthz"), token: CredentialVault.token(client.id))
    probe.timeoutInterval = 8
    let health: Health
    do { health = try await HostService.load(probe) }
    catch HostServiceError.rejected(404, _) { return nil }
    guard health.capabilities.contains("antigravity:attachments:range-read:v1") else { return nil }
    let supportsSmooth = health.capabilities.contains("antigravity:attachments:range-read:smooth:v1")
    let effectiveQuality: VideoPreviewQuality = (quality == .smooth && supportsSmooth) ? .smooth : .original
    struct State: Decodable {
      let version: Int; let hostId: String; let readTarget: AgentRuntimeTarget
      let threadId: String; let sourceAttachmentId: String; let readId: String; let phase: String
      let quality: String?
      let preparedBytes: Int64?; let totalBytes: Int64?; let attachment: RemoteAttachment?; let etag: String?
      let remainingSeconds: Int?
    }
    var query: [String: String] = [
      "target": try encodedTarget(snapshot.target),
      "threadId": file.threadId,
      "id": file.id,
      "read": "range-v1",
      "readId": readId.lowercased(),
    ]
    if effectiveQuality == .smooth { query["quality"] = "smooth" }
    let requestedAt = ContinuousClock.now
    let deadline = ContinuousClock.now.advanced(by: .seconds(125))
    while ContinuousClock.now < deadline {
      try Task.checkCancellation()
      var poll = HostService.request(
        try HostService.url(client, "v1/antigravity/attachments/resolve", query),
        token: CredentialVault.token(client.id))
      let remaining = ContinuousClock.now.duration(to: deadline).components
      poll.timeoutInterval = max(0.1, min(10, Double(remaining.seconds) + Double(remaining.attoseconds) / 1e18))
      let value: State = try await HostService.load(poll)
      guard ContinuousClock.now < deadline else { throw URLError(.timedOut) }
      guard value.version == 1, value.hostId == client.id, value.threadId == file.threadId,
        value.sourceAttachmentId == file.id, value.readId.lowercased() == readId.lowercased(),
        value.readTarget == snapshot.target else { throw HostServiceError.wrongHost }
      if value.phase == "ready" {
        let resolvedQuality = value.quality.flatMap(VideoPreviewQuality.init(rawValue:)) ?? effectiveQuality
        let validMediaType = resolvedQuality == .smooth ? ["video/mp4", file.mediaType] : [file.mediaType]
        guard let current = value.attachment, let etag = value.etag,
          current.hostId == file.hostId, current.threadId == file.threadId,
          current.name == file.name, validMediaType.contains(current.mediaType), current.sizeBytes >= 0,
          current.sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
          etag == "\"" + current.sha256 + "\"" else { throw HostServiceError.invalidResponse }
        let elapsed = requestedAt.duration(to: ContinuousClock.now).components
        let elapsedSeconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
        let remainingLease = value.remainingSeconds.map(Double.init) ?? max(0, 600 - elapsedSeconds)
        guard remainingLease > 0, remainingLease <= 600 else { throw URLError(.timedOut) }
        let margin = min(60, max(1, remainingLease / 5))
        return MediaReadDescriptor(readId: readId, etag: etag, file: current,
          quality: resolvedQuality, supportsSmooth: supportsSmooth,
          renewAfter: ContinuousClock.now.advanced(by: .seconds(max(0, remainingLease - margin))))
      }
      guard value.phase == "preparing", (value.preparedBytes ?? 0) >= 0, (value.totalBytes ?? 0) >= 0 else {
        throw HostServiceError.invalidResponse
      }
      progress(value.preparedBytes ?? 0, value.totalBytes ?? 0)
      try await Task.sleep(for: .milliseconds(200))
    }
    throw URLError(.timedOut)
  }

  func mediaBytes(
    _ client: Client, source: RemoteAttachment, read: MediaReadDescriptor,
    offset: Int64, count: Int
  ) async throws -> Data {
    guard offset >= 0, count > 0, count <= 256 * 1024,
      offset <= Int64(read.file.sizeBytes) - Int64(count) else { throw HostServiceError.invalidResponse }
    let (_, snapshot, _) = try await resolvedTarget(client)
    guard source.hostId == client.id, !source.threadId.isEmpty, !source.id.isEmpty,
      UUID(uuidString: read.readId) != nil else { throw HostServiceError.wrongHost }
    var query: [String: String] = [
      "target": try encodedTarget(snapshot.target),
      "threadId": source.threadId,
      "id": source.id,
      "read": "range-v1",
      "readId": read.readId.lowercased(),
    ]
    if read.quality == .smooth { query["quality"] = "smooth" }
    var request = HostService.request(
      try HostService.url(client, "v1/antigravity/attachments", query),
      token: CredentialVault.token(client.id))
    request.timeoutInterval = 15
    request.setValue(read.etag, forHTTPHeaderField: "If-Match")
    request.setValue("bytes=\(offset)-\(offset + Int64(count) - 1)", forHTTPHeaderField: "Range")
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    let (bytes, response) = try await CodexHostRoutes.shared.data(for: request, maxBytes: max(8192, count))
    guard let http = response as? HTTPURLResponse else { throw HostServiceError.invalidResponse }
    guard http.statusCode == 206 else {
      let detail = ((try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any])?["error"] as? String
      throw HostServiceError.rejected(http.statusCode, detail ?? L10n.tr("读取电脑资源失败，请重试。"))
    }
    guard bytes.count == count, http.value(forHTTPHeaderField: "ETag") == read.etag,
      http.value(forHTTPHeaderField: "Content-Range") == "bytes \(offset)-\(offset + Int64(count) - 1)/\(read.file.sizeBytes)",
      http.value(forHTTPHeaderField: "Content-Encoding").map({ $0.lowercased() == "identity" }) ?? true
    else { throw HostServiceError.invalidResponse }
    return bytes
  }

  @discardableResult
  func cancelMediaRead(_ client: Client, file: RemoteAttachment, readId: String) async -> Bool {
    guard let (_, snapshot, _) = try? await resolvedTarget(client),
      let targetParam = try? encodedTarget(snapshot.target),
      let address = try? HostService.url(client, "v1/antigravity/attachments/resolve", [
        "target": targetParam,
        "threadId": file.threadId,
        "id": file.id,
        "read": "range-v1",
        "readId": readId.lowercased(),
      ]) else { return false }
    var request = HostService.request(address, token: CredentialVault.token(client.id), method: "DELETE")
    request.timeoutInterval = 5
    guard let (_, response) = try? await CodexHostRoutes.shared.data(for: request, maxBytes: 4096),
      let http = response as? HTTPURLResponse else { return false }
    return [200, 204, 410].contains(http.statusCode)
  }

  private static func streamingSHA256(at url: URL, expectedBytes: Int64) throws -> String? {
    let fd = Darwin.open(url.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
    guard fd >= 0 else { return nil }
    let input = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? input.close() }
    var before = stat()
    guard fstat(fd, &before) == 0, before.st_mode & S_IFMT == S_IFREG, before.st_size == expectedBytes else { return nil }
    var digest = SHA256()
    var count: Int64 = 0
    while count < expectedBytes {
      try Task.checkCancellation()
      let step = Int(min(256 * 1024, expectedBytes - count))
      let bytes = try autoreleasepool { () throws -> Data in
        try input.read(upToCount: step) ?? Data()
      }
      if bytes.isEmpty { break }
      digest.update(data: bytes)
      count += Int64(bytes.count)
    }
    var after = stat()
    guard fstat(fd, &after) == 0, before.st_ino == after.st_ino, before.st_dev == after.st_dev,
      before.st_size == after.st_size, count == expectedBytes else { return nil }
    return digest.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private func currentAttachment(
    _ client: Client, target: AgentRuntimeTarget, file: RemoteAttachment
  ) async throws -> RemoteAttachment? {
    struct Resolution: Decodable {
      let hostId: String
      let threadId: String
      let sourceAttachmentId: String
      let readTarget: AgentRuntimeTarget
      let attachment: RemoteAttachment
    }
    let result: Resolution
    do {
      result = try await HostService.load(HostService.request(
        try HostService.url(client, "v1/antigravity/attachments/resolve", [
          "threadId": file.threadId, "id": file.id, "target": try encodedTarget(target),
        ]),
        token: CredentialVault.token(client.id)))
    } catch HostServiceError.rejected(404, _) {
      return nil
    }
    let current = result.attachment
    guard result.hostId == client.id, result.threadId == file.threadId,
      result.sourceAttachmentId == file.id, result.readTarget == target,
      current.hostId == client.id, current.threadId == file.threadId,
      !current.id.isEmpty, current.id != ".", current.id != "..",
      (current.id as NSString).lastPathComponent == current.id,
      current.name == file.name, current.mediaType == file.mediaType,
      current.sizeBytes >= 0,
      current.sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil
    else { throw HostServiceError.wrongHost }
    return current
  }

  func download(
    _ client: Client, file: RemoteAttachment, progress: FileDownloadProgressHandler?
  ) async throws -> URL {
    let (_, snapshot, _) = try await resolvedTarget(client)
    guard file.hostId == client.id else { throw HostServiceError.wrongHost }
    CodexHostRoutes.shared.register(client)
    progress?(FileDownloadProgress())
    // Only a missing legacy resolve route can fall back to the original descriptor.
    let current = try await currentAttachment(client, target: snapshot.target, file: file) ?? file
    guard !current.threadId.isEmpty, !current.id.isEmpty,
      current.sha256.utf8.count == 64,
      current.sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
      current.sizeBytes >= 0, current.sizeBytes <= Int.max - 16 * 1024 * 1024
    else { throw HostServiceError.invalidResponse }
    let leaf = (current.name as NSString).lastPathComponent
    let safeName = leaf.isEmpty ? current.id : leaf
    guard safeName != ".", safeName != "..", !safeName.contains("/"), !safeName.utf8.contains(0)
    else { throw HostServiceError.invalidResponse }
    let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .resolvingSymlinksInPath()
      .appendingPathComponent("AntigravityAttachments", isDirectory: true)
      .appendingPathComponent(current.sha256, isDirectory: true)
    try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
    let dest = cacheDir.appendingPathComponent(safeName)
    let total = Int64(current.sizeBytes)
    if let actual = try await Task.detached(priority: .utility, operation: {
      try Self.streamingSHA256(at: dest, expectedBytes: total)
    }).value, actual == current.sha256 {
      progress?(FileDownloadProgress(phase: .cached, receivedBytes: total, totalBytes: total))
      return dest
    }
    let free = (try FileManager.default.attributesOfFileSystem(forPath: cacheDir.path)[.systemFreeSize] as? NSNumber)?.int64Value ?? 0
    guard free >= total + 16 * 1024 * 1024 else { throw CocoaError(.fileWriteOutOfSpace) }

    let req = HostService.request(
      try HostService.url(client, "v1/antigravity/attachments", [
        "threadId": current.threadId, "id": current.id, "target": try encodedTarget(snapshot.target),
      ]),
      token: CredentialVault.token(client.id))
    let temporary = cacheDir.appendingPathComponent(UUID().uuidString + ".partial")
    defer { try? FileManager.default.removeItem(at: temporary) }
    progress?(FileDownloadProgress(phase: .downloading, totalBytes: total))

    func downloadInChunks() async throws {
      let fd = Darwin.open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
      guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
      let output = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
      defer { try? output.close() }
      let meter = FileDownloadMeter(progress)
      var offset: Int64 = 0
      while offset < total {
        try Task.checkCancellation()
        let count = Int(min(512 * 1024, total - offset))
        var chunkReq = req
        chunkReq.setValue("bytes=\(offset)-\(offset + Int64(count) - 1)", forHTTPHeaderField: "Range")
        chunkReq.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let (bytes, response) = try await CodexHostRoutes.shared.data(for: chunkReq, maxBytes: max(8192, count))
        guard let http = response as? HTTPURLResponse else { throw HostServiceError.invalidResponse }
        if http.statusCode == 206 {
          guard bytes.count == count,
            http.value(forHTTPHeaderField: "Content-Range") == "bytes \(offset)-\(offset + Int64(count) - 1)/\(total)"
          else { throw HostServiceError.invalidResponse }
          try output.write(contentsOf: bytes)
          offset += Int64(bytes.count)
          meter.receive(offset, total: total)
        } else if http.statusCode == 200, offset == 0, Int64(bytes.count) == total {
          try output.write(contentsOf: bytes)
          offset = total
          meter.receive(offset, total: total)
        } else {
          let detail = ((try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any])?["error"] as? String
          throw HostServiceError.rejected(http.statusCode, detail ?? L10n.tr("电脑请求失败（\(http.statusCode)）"))
        }
      }
      try output.synchronize()
    }

    if total == 0 {
      try Data().write(to: temporary, options: [.atomic])
    } else if CodexHostRoutes.shared.shouldUseRelay(for: req) {
      try await downloadInChunks()
    } else {
      let response = try await CodexHostRoutes.shared.downloadToFile(
        for: req, destination: temporary, totalBytes: total, progress: progress)
      guard let http = response as? HTTPURLResponse else { throw HostServiceError.invalidResponse }
      guard http.statusCode == 200 else {
        let detail = ((try? Data(contentsOf: temporary))
          .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })?["error"] as? String
        throw HostServiceError.rejected(http.statusCode, detail ?? L10n.tr("电脑请求失败（\(http.statusCode)）"))
      }
    }

    try Task.checkCancellation()
    progress?(FileDownloadProgress(phase: .verifying, receivedBytes: total, totalBytes: total))
    guard let actualSha = try await Task.detached(priority: .utility, operation: {
      try Self.streamingSHA256(at: temporary, expectedBytes: total)
    }).value, actualSha == current.sha256 else {
      throw HostServiceError.message(L10n.tr("下载文件完整性校验失败"))
    }
    guard Darwin.rename(temporary.path, dest.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
    try FileManager.default.setAttributes(
      [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
      ofItemAtPath: dest.path)
    return dest
  }
}

struct AntigravityDesktopHistorySnapshot: Decodable {
  let version: Int
  let hostId: String
  let target: AgentRuntimeTarget
  let conversationId: String
  let messages: [ChatMessage]
  let nextCursor: String?
  let turnInProgress: Bool
  let activeTurnId: String?
  let lastObservedModel: String?
  let plan: [PlanStep]?
  let receipts: [DeliveryReceipt]?
  let runState: String
  let backgroundTaskCount: Int?
  let lastActivityAt: String?
  let approvals: [Approval]?
  let readState: ThreadReadState?
}

struct AntigravityDesktopEvent: Decodable {
  let type: String
  let conversationId: String
  let turnInProgress: Bool?
  let activeTurnId: String?
  let runState: String?
}

struct AntigravityDesktopEventBatch: Decodable {
  let version: Int
  let hostId: String
  let cursor: String
  let events: [AntigravityDesktopEvent]
}

extension HostService {
  static func antigravityHistory(
    _ host: Client, conversationId: String, cursor: String? = nil, limit: Int = 80,
    readerId: String? = nil
  ) async throws -> AntigravityDesktopHistorySnapshot {
    var query = ["conversationId": conversationId, "limit": String(limit)]
    if let cursor, !cursor.isEmpty { query["cursor"] = cursor }
    if let readerId, !readerId.isEmpty { query["readerId"] = readerId }
    let value: AntigravityDesktopHistorySnapshot = try await load(request(
      try url(host, "v1/antigravity/history", query), token: CredentialVault.token(host.id)))
    guard value.version == 1, value.hostId == host.id, value.conversationId == conversationId,
      value.target.agentId == "antigravity", value.target.hostId == host.id
    else {
      throw HostServiceError.wrongHost
    }
    return value
  }

  static func antigravityEvents(_ host: Client, conversationId: String, after: String?) async throws
    -> AntigravityDesktopEventBatch
  {
    var query = ["conversationId": conversationId]
    if let after, !after.isEmpty { query["after"] = after }
    var req = request(try url(host, "v1/antigravity/events", query), token: CredentialVault.token(host.id))
    req.timeoutInterval = 30
    let value: AntigravityDesktopEventBatch = try await load(req)
    guard value.version == 1, value.hostId == host.id else {
      throw HostServiceError.wrongHost
    }
    return value
  }
}
