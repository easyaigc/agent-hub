import Foundation
import CryptoKit
import UniformTypeIdentifiers
import MobileCore

/// Local read observation, outside the strict versioned Connection wire DTO.
/// The scope follows the peer identity and trust pins, never an endpoint address.
struct HostDiscoveryObservation: Codable, Equatable, Sendable {
  var target: AgentRuntimeTarget
  var credentialRef: String
  var peerFingerprints: [String]
  var networks: [HostDiscoveryNetwork]
  init(connection: AgentConnection, networks: [HostDiscoveryNetwork]) {
    target = connection.target; credentialRef = connection.credentialRef
    peerFingerprints = Self.pins(connection); self.networks = networks
  }
  func matches(_ connection: AgentConnection) -> Bool {
    target == connection.target && credentialRef == connection.credentialRef && peerFingerprints == Self.pins(connection)
  }
  private static func pins(_ connection: AgentConnection) -> [String] {
    Array(Set(connection.candidates.compactMap { $0.peerFingerprint?.lowercased() })).sorted()
  }
}

struct ClientAuthorizationInfo: Codable, Equatable, Sendable {
  var grantType: String
  var grantId: String? = nil
  var grantLabel: String? = nil
  var allowedAgents: [String]? = nil
  var expiresAt: String? = nil

  var isTemporary: Bool {
    grantType == "temporary" || expiresAt != nil
  }

  var expiresDate: Date? {
    guard let raw = expiresAt?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    let withFractional = ISO8601DateFormatter()
    withFractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let parsed = withFractional.date(from: raw) { return parsed }
    let standard = ISO8601DateFormatter()
    standard.formatOptions = [.withInternetDateTime]
    return standard.date(from: raw)
  }

  func isExpired(at now: Date = Date()) -> Bool {
    guard let expires = expiresDate else { return false }
    return expires <= now
  }

  func isExpiringSoon(at now: Date = Date()) -> Bool {
    guard let expires = expiresDate else { return false }
    let remaining = expires.timeIntervalSince(now)
    return remaining > 0 && remaining <= 15 * 60
  }

  var scopeLabel: String? {
    guard let agents = allowedAgents, !agents.isEmpty else { return nil }
    let normalized = Set(agents.map { $0.lowercased() })
    if normalized.contains("codex") && normalized.contains("antigravity") { return nil }
    if normalized == ["codex"] { return L10n.tr("仅 Codex") }
    if normalized == ["antigravity"] { return L10n.tr("仅 Antigravity") }
    return nil
  }

  func expirySummary(now: Date = Date(), expiredOverride: Bool = false) -> String {
    let suffix = scopeLabel.map { " · \($0)" } ?? ""
    if expiredOverride || isExpired(at: now) {
      let base = isTemporary ? L10n.tr("临时授权 · 已到期") : L10n.tr("授权已失效")
      return base + suffix
    }
    guard let expires = expiresDate else {
      return L10n.tr("永久授权") + suffix
    }
    let remainingSeconds = max(0, Int(expires.timeIntervalSince(now)))
    let remainingText: String
    if remainingSeconds >= 86_400 {
      let days = remainingSeconds / 86_400
      let hours = (remainingSeconds % 86_400) / 3_600
      remainingText = hours > 0 ? L10n.tr("\(days)天\(hours)小时") : L10n.tr("\(days)天")
    } else if remainingSeconds >= 3_600 {
      let hours = remainingSeconds / 3_600
      let minutes = (remainingSeconds % 3_600) / 60
      remainingText = minutes > 0 ? L10n.tr("\(hours)小时\(minutes)分") : L10n.tr("\(hours)小时")
    } else if remainingSeconds >= 60 {
      let minutes = remainingSeconds / 60
      remainingText = L10n.tr("\(minutes)分")
    } else {
      remainingText = L10n.tr("不足1分")
    }
    let formatter = DateFormatter()
    formatter.locale = L10n.locale
    formatter.timeZone = .current
    formatter.dateFormat = "MM/dd HH:mm"
    let clock = formatter.string(from: expires)
    return L10n.tr("临时授权 · 剩 \(remainingText)（\(clock) 到期）") + suffix
  }
}

struct Client: Identifiable, Codable, Equatable, Sendable {
  let id: String
  var name: String
  var endpoint: String?
  var isDemo: Bool
  var online: Bool
  var agentConnection: AgentConnection? = nil
  var readingScopeId: String? = nil
  var readingTarget: AgentRuntimeTarget? = nil
  var codexDirect: CodexDirectConnection? = nil
  var relayRoute: RelayPeerRoute? = nil
  var migrationNeedsVerification: Bool? = nil
  var hostDiscoveryObservation: HostDiscoveryObservation? = nil
  var authorization: ClientAuthorizationInfo? = nil
  var authorizationExpired: Bool? = nil

  static func relaySyntheticEndpoint(hostId: String) -> String {
    "https://\(hostId.lowercased()).relay.agent-hub.internal"
  }

  static func isRelaySyntheticEndpoint(_ endpoint: String?) -> Bool {
    guard let endpoint, let host = URL(string: endpoint)?.host?.lowercased() else { return false }
    return host.hasSuffix(".relay.agent-hub.internal")
  }

  var isPureRelay: Bool {
    relayRoute != nil && (endpoint == nil || Self.isRelaySyntheticEndpoint(endpoint))
  }
  var displayName: String {
    switch name {
    case "EasyWork", "本机 Codex · 原桌面", "Local Codex · Original desktop":
      return L10n.tr("电脑")
    default:
      return name
    }
  }

  var isAntigravityOnly: Bool {
    guard !isDemo, agentConnection == nil, let agents = authorization?.allowedAgents else { return false }
    return Set(agents.map { $0.lowercased() }) == ["antigravity"]
  }

  func isAuthorizationExpired(at now: Date = Date()) -> Bool {
    guard !isDemo, agentConnection == nil else { return false }
    return authorizationExpired == true || authorization?.isExpired(at: now) == true
  }

  func authorizationExpirySummary(now: Date = Date()) -> String? {
    guard !isDemo, agentConnection == nil else { return nil }
    if let authorization {
      return authorization.expirySummary(now: now, expiredOverride: authorizationExpired == true)
    }
    if authorizationExpired == true {
      return L10n.tr("临时授权 · 已到期")
    }
    return L10n.tr("永久授权")
  }

  var authenticatedDiscoveryNetworks: [HostDiscoveryNetwork] {
    if let networks = codexDirect?.discoveryNetworks { return networks }
    guard let connection = agentConnection, let observation = hostDiscoveryObservation,
      observation.matches(connection) else { return [] }
    return observation.networks
  }
}

struct Project: Identifiable, Codable, Equatable {
  let id: String
  let hostId: String
  var name: String
  var roots: [String]
  var desktopVisibility: String? = nil
}

struct Conversation: Identifiable, Codable, Equatable {
  let id: String
  let hostId: String
  var projectId: String?
  var title: String
  var state: String
  var projectIds: [String]? = nil
  var hasUnreadTurn: Bool? = nil
  var readState: ThreadReadState? = nil
  var readAuthorityRevision: Int? = nil
  var archived: Bool? = nil
  var pendingAsyncQuestionCount: Int? = nil
  var archiveUnavailableReason: String? = nil
  var lastTurnStatus: String? = nil
  var lastTurnCompletedAt: String? = nil
  var lastActivityAt: String? = nil
  var backgroundTaskCount: Int? = nil

  var displayState: String {
    WorkspaceSidebarRules.shared.displayState(state: state, backgroundTaskCount: Int32(clamping: backgroundTaskCount ?? 0))
  }

  var showsUnreadDot: Bool {
    hasUnreadTurn == true && !["running", "waiting-for-approval"].contains(state)
  }

  func belongs(to project: Project) -> Bool {
    hostId == project.hostId && (projectId == project.id || projectIds?.contains(project.id) == true)
  }
}

struct PlanArtifactStepSnapshot: Codable, Equatable, Identifiable {
  let id: String
  let order: Int
  let title: String
  let status: String
}

struct PlanArtifactSnapshot: Codable, Equatable {
  let id: String
  let version: Int
  let status: String
  let title: String
  let steps: [PlanArtifactStepSnapshot]

  var valid: Bool {
    !id.isEmpty && version > 0 && version <= Int(Int32.max) && !status.isEmpty
      && Set(steps.map(\.id)).count == steps.count
      && Set(steps.map(\.order)).count == steps.count
      && steps.allSatisfy { !$0.id.isEmpty && $0.order > 0 && $0.order <= Int(Int32.max) && !$0.status.isEmpty }
  }
}

struct ChatMessage: Identifiable, Codable, Equatable {
  let id: String
  let role: String
  var text: String
  var files: [String] = []
  var kind: String?
  var status: String?
  var detail: String?
  var attachments: [RemoteAttachment]?
  var blocks: [AgentContentPart]? = nil
  var runId: String? = nil
  var replyPhase: String? = nil
  var replyMessageId: String? = nil
  var readingProjection: ReadContentProjection? = nil
  var planArtifact: PlanArtifactSnapshot? = nil
  var createdAt: String? = nil

  var isGroupedTool: Bool { role == "tool" && !["subAgent", "contextCompaction", "plan", "planImplementation", "error", "turnFailure"].contains(kind ?? "") }
}

enum ReplyTimestampFormatter {
  private static let posixLocale = Locale(identifier: "en_US_POSIX")

  static func parse(_ raw: String?) -> Date? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    let withFractional = ISO8601DateFormatter()
    withFractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let parsed = withFractional.date(from: trimmed) { return parsed }
    let standard = ISO8601DateFormatter()
    standard.formatOptions = [.withInternetDateTime]
    return standard.date(from: trimmed)
  }

  static func isRelative(_ raw: String?, now: Date = Date()) -> Bool {
    guard let date = parse(raw) else { return false }
    let elapsed = now.timeIntervalSince(date)
    return elapsed >= -300 && elapsed < 3600
  }

  static func format(_ raw: String?, now: Date = Date(), timeZone: TimeZone = .current) -> String? {
    guard let date = parse(raw) else { return nil }
    let elapsed = now.timeIntervalSince(date)
    if elapsed >= -300 && elapsed < 60 {
      return L10n.tr("刚刚")
    }
    if elapsed >= 60 && elapsed < 3600 {
      let minutes = max(1, Int(elapsed / 60))
      return L10n.tr("\(minutes)分钟前")
    }
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = timeZone
    let formatter = DateFormatter()
    formatter.locale = posixLocale
    formatter.calendar = calendar
    formatter.timeZone = timeZone
    formatter.dateFormat = "HH:mm"
    let clock = formatter.string(from: date)
    if calendar.isDate(date, inSameDayAs: now) {
      return clock
    }
    if let yesterday = calendar.date(byAdding: .day, value: -1, to: now),
      calendar.isDate(date, inSameDayAs: yesterday)
    {
      return L10n.tr("昨天 \(clock)")
    }
    if calendar.component(.year, from: date) == calendar.component(.year, from: now) {
      formatter.dateFormat = "MM/dd HH:mm"
      return formatter.string(from: date)
    }
    formatter.dateFormat = "yyyy/MM/dd HH:mm"
    return formatter.string(from: date)
  }
}

// Presentation only: keep the original messages and their runtime IDs intact.
final class ChatTimeline {
  enum Item: Identifiable {
    case message(ChatMessage)
    case tools(id: String, messages: [ChatMessage])
    case compaction(ChatMessage)
    case errors(id: String, messages: [ChatMessage])
    case replyActions(id: String, text: String, turnId: String?, createdAt: String? = nil)

    var id: String {
      switch self {
      case .message(let message): return "message-\(message.id)"
      case .tools(let id, _): return "tools-\(id)"
      case .compaction(let message): return "compaction-\(message.id)"
      case .errors(let id, _): return "errors-\(id)"
      case .replyActions(let id, _, _, _): return "reply-actions-\(id)"
      }
    }
  }

  let items: [Item]
  let hasEarlierMessages: Bool

  init(messages: [ChatMessage], messageLimit: Int, activeRunId: String? = nil, isRunning: Bool = false, focusedMessageId: String? = nil) {
    #if DEBUG
    let started = ProcessInfo.processInfo.systemUptime
    defer { if Thread.isMainThread { MainActor.assumeIsolated {
      if HistoryScrollProbe.enabled { HistoryScrollProbe.shared.timelineMS.append((ProcessInfo.processInfo.systemUptime - started) * 1000) }
    } } }
    #endif
    let projection = SharedMobileRules.timeline(messages, limit: messageLimit, activeRunId: activeRunId, running: isRunning, focusedMessageId: focusedMessageId)
    hasEarlierMessages = projection.hasEarlierMessages
    items = projection.rows.flatMap { row -> [Item] in
      let values = row.indices.map { messages[$0.intValue] }
      switch row.kind {
      case "tools": return [.tools(id: row.id, messages: values)]
      case "errors": return [.errors(id: row.id, messages: values)]
      case "compaction": return [.compaction(values[0])]
      case "replyActions": return [.replyActions(id: row.id, text: row.text ?? "", turnId: row.runId, createdAt: row.createdAt)]
      default: return [.message(values[0])]
      }
    }
  }
}

/// One presentation per view/target. Scrolling and unrelated store updates must
/// not bridge the entire cached history into Kotlin again. All message fields
/// participate so streams, tool output, attachments and final actions stay fresh.
final class ChatTimelineCache {
  private struct Input: Equatable {
    let targetKey: String
    let messages: [ChatMessage]
    let limit: Int
    let activeRunId: String?
    let running: Bool
    let focusedMessageId: String?
  }
  private var input: Input?
  private var value: ChatTimeline?

  func project(targetKey: String, messages: [ChatMessage], messageLimit: Int,
    activeRunId: String?, isRunning: Bool, focusedMessageId: String?) -> ChatTimeline {
    let next = Input(targetKey: targetKey, messages: messages, limit: messageLimit,
      activeRunId: activeRunId, running: isRunning, focusedMessageId: focusedMessageId)
    if input == next, let value { return value }
    let result = ChatTimeline(messages: messages, messageLimit: messageLimit,
      activeRunId: activeRunId, isRunning: isRunning, focusedMessageId: focusedMessageId)
    input = next
    value = result
    return result
  }
}

struct Draft: Codable, Equatable {
  var text = ""
  var attachments: [LocalAttachment] = []
  var attachmentImportGeneration: String?
  var operationId: String?
  var desktopOpenOperationId: String?
  var collaborationMode: String? = nil
  var model: String? = nil
  var effort: String? = nil
  var permissionMode: String? = nil
  var speed: String? = nil
}

struct DesktopCreationFile: Codable, Equatable, Sendable {
  let id: String
  let name: String
  let mediaType: String
  let sizeBytes: Int
  let sha256: String
}
struct FirstMessageCreationIntent: Codable, Equatable {
  let version: Int
  let operationId: String
  let messageId: String
  let target: AgentRuntimeTarget
  let projectId: String?
  let text: String
  let manifest: [DesktopCreationFile]
  let attachments: [LocalAttachment]
  var metadataSubmitted = false
  var sourceDraft: Draft? = nil
  let collaborationMode: String?
  let model: String?
  let effort: String?
  let permissionMode: String?
  let speed: String?
  /// Restore the captured draft identity as well as its immutable content.
  /// Losing the import generation makes an untouched restored draft look edited.
  func restoredDraft() -> Draft {
    if var snapshot = sourceDraft {
      // Effective settings may differ from an unset choice in the captured
      // draft. Preserve that distinction when comparing untouched content.
      snapshot.operationId = operationId
      return snapshot
    }
    var draft = Draft()
    draft.text = text
    draft.attachments = attachments
    draft.operationId = operationId
    draft.collaborationMode = collaborationMode
    draft.model = model
    draft.effort = effort
    draft.permissionMode = permissionMode
    draft.speed = speed
    return draft
  }
  func matchesSubmittedDraft(_ current: Draft) -> Bool {
    guard var original = sourceDraft else { return false }
    original.operationId = operationId
    return current == original
  }
  func draftAfterMovingOriginal(_ current: Draft) -> Draft? {
    if matchesSubmittedDraft(current) { return nil }
    var remaining = current
    remaining.operationId = nil
    // Concurrent edits retain their bytes under fresh local identities. The
    // original attachment IDs stay exclusively bound to the recovered thread.
    remaining.attachments = current.attachments.map { file in
      guard attachments.contains(where: { $0.id == file.id }) else { return file }
      return LocalAttachment(id: UUID().uuidString, name: file.name, size: file.size, fileName: file.fileName,
        isImage: file.isImage, photoAssetId: file.photoAssetId)
    }
    return remaining
  }
  func resolveMetadata(originalOperationId: String?, create: (String) async throws -> Conversation,
    status: (String) async throws -> Conversation?) async throws -> Conversation {
    guard version == 1, originalOperationId == nil || originalOperationId == operationId else { throw HostServiceError.invalidResponse }
    let thread: Conversation
    if originalOperationId != nil {
      guard let original = try await status(operationId) else {
        throw HostServiceError.message(L10n.tr("操作结果仍不确定，请查询状态并核对桌面结果。"))
      }
      thread = original
    } else { thread = try await create(operationId) }
    guard !thread.id.isEmpty, thread.projectId == projectId else { throw HostServiceError.wrongHost }
    return thread
  }

}
struct DetachedFirstMessageCreation: Codable {
  let original: FirstMessageCreationIntent
  var thread: Conversation? = nil
  var error: String? = nil
}
struct PendingDesktopCreation: Codable {
  let hostId: String
  let clientOperationId: String
  let projectId: String?
  let text: String
  let attachments: [LocalAttachment]
  let manifest: [DesktopCreationFile]
  var phase: String
  var error: String? = nil
  var collaborationMode: String? = nil
  var model: String? = nil
  var effort: String? = nil
  var permissionMode: String? = nil
  var speed: String? = nil
  var stage: String? = nil
  var startedAt: Date? = nil
  var updatedAt: Date? = nil
  var preparation: DesktopCreationPreparation? = nil
  var sharingScope: AISharingScope? = nil
  var capturedTarget: AgentRuntimeTarget? = nil
  var trust: String? = nil

  var progressTitle: String {
    if phase == "rejected" { return L10n.tr("未提交 · 草稿已保留") }
    switch stage {
    case "saving": return L10n.tr("正在保存新建请求")
    case "preparing": return L10n.tr("正在准备聊天")
    case "uploading": return L10n.tr("正在上传首条附件")
    case "submitting": return L10n.tr("正在提交新建请求")
    case "querying": return L10n.tr("正在查询创建结果")
    default: return phase == "prepared" ? L10n.tr("新建尚未确认提交") : L10n.tr("正在等待电脑确认创建")
    }
  }
}
struct DesktopCreationPreparation: Codable, Equatable {
  struct Diagnostic: Codable, Equatable {
    let stage: String
    let code: String
    let disposition: String
  }
  let preparedThreadId: String?
  let preparationPhase: String
  let diagnostic: Diagnostic?
}
struct DesktopCreationOperation: Decodable {
  let hostId: String
  let clientOperationId: String
  let projectId: String?
  let phase: String
  let threadId: String?
  let error: String?
  let uploaded: [String]
  let thread: Conversation?
  var detached: Bool? = nil
  var preparation: DesktopCreationPreparation? = nil
}
struct DesktopOpenOperation: Decodable {
  let hostId: String
  let threadId: String
  let clientOperationId: String
  let phase: String
  let error: String?
}

enum ThreadForkEnvironment: String, Codable {
  case sameDirectory = "same-directory", worktree
  var title: String { self == .sameDirectory ? L10n.tr("在当前工作目录中分支") : L10n.tr("在新工作树中分支") }
}
struct ThreadForkRequest: Codable, Equatable {
  let hostId: String
  let threadId: String
  let turnId: String
  let clientOperationId: String
  let environment: ThreadForkEnvironment
}
struct ThreadForkOptions: Decodable {
  let hostId: String
  let threadId: String
  let sameDirectoryAvailable: Bool
  let worktreeAvailable: Bool
  let reason: String?
  let worktreeReason: String?
}
enum ThreadForkPhase: String, Codable {
  case submitted, confirmed, outcomeUnknown = "outcome-unknown", rejected
  var isPending: Bool { self == .submitted || self == .outcomeUnknown }
}
struct ThreadForkOperation: Decodable {
  let hostId: String
  let threadId: String
  let turnId: String
  let clientOperationId: String
  let environment: ThreadForkEnvironment
  let phase: ThreadForkPhase
  let forkedThreadId: String?
  let projectId: String?
  let error: String?
  var request: ThreadForkRequest {
    ThreadForkRequest(hostId: hostId, threadId: threadId, turnId: turnId,
      clientOperationId: clientOperationId, environment: environment)
  }
}
struct ThreadForkSource: Equatable {
  let target: AgentRuntimeTarget
  let threadId: String
  var key: String {
    ReadingIdentity.key(agentId: target.agentId, authority: target.account?.authority,
      subject: target.account?.subject, hostId: target.hostId, workspaceId: target.workspaceId,
      runtimeId: target.runtimeId, threadId: threadId)
  }
}
struct PendingThreadFork: Identifiable, Codable {
  // Submitted intent and full source identity never change with drafts or selection.
  let request: ThreadForkRequest
  let sourceTarget: AgentRuntimeTarget
  var sourceCredentialRef: String? = nil
  let createdAt: Date
  var phase: ThreadForkPhase
  var forkedThreadId: String?
  var projectId: String?
  var error: String?
  var detached: Bool? = nil
  var id: String { request.clientOperationId }
  var source: ThreadForkSource { ThreadForkSource(target: sourceTarget, threadId: request.threadId) }
  var title: String {
    switch phase {
    case .submitted: return detached == true ? L10n.tr("已结束等待 · 原回执保留") : L10n.tr("正在等待电脑确认分支")
    case .outcomeUnknown: return detached == true ? L10n.tr("已结束等待 · 结果待确认") : L10n.tr("分支结果待确认")
    case .confirmed: return L10n.tr("分支已创建")
    case .rejected: return L10n.tr("分支未创建")
    }
  }
}

struct LocalAttachment: Identifiable, Codable, Equatable, Sendable {
  let id: String
  let name: String
  let size: Int
  let fileName: String
  let isImage: Bool
  var photoAssetId: String? = nil

  var isVideo: Bool {
    guard !isImage else { return false }
    let ext = (name as NSString).pathExtension.lowercased()
    if ["mp4", "mov", "m4v", "webm", "mkv", "3gp"].contains(ext) { return true }
    guard !ext.isEmpty, let type = UTType(filenameExtension: ext) else { return false }
    return type.conforms(to: .movie) || type.conforms(to: .video)
  }
}

struct ClientType: Codable, Equatable {
  let id: String
  let name: String
}

enum WorkspaceManagementAction: String, Codable, CaseIterable, Identifiable {
  case deleteProjects = "projects:delete", archiveThreads = "threads:archive"
  var id: String { rawValue }
  var title: String { self == .deleteProjects ? L10n.tr("删除项目") : L10n.tr("归档对话") }
  var capability: String { self == .archiveThreads ? "threads:archive:unloaded" : rawValue }
}
struct WorkspaceManagementRequest: Codable, Equatable {
  let hostId: String
  let target: AgentRuntimeTarget
  let clientOperationId: String
  let action: WorkspaceManagementAction
  let ids: [String]
}
struct WorkspaceManagementOperation: Codable, Identifiable {
  struct Item: Codable { let id: String; var state: String; var error: String? }
  let hostId: String
  let target: AgentRuntimeTarget
  let clientOperationId: String
  let action: WorkspaceManagementAction
  let ids: [String]
  var items: [Item]
  var labels: [String: String]? = nil
  var id: String { clientOperationId }
  var request: WorkspaceManagementRequest { WorkspaceManagementRequest(hostId: hostId, target: target, clientOperationId: id, action: action, ids: ids) }
  var needsCheck: Bool { items.contains { SharedMobileRules.workspaceArchivePending($0.state) } }
}

struct WorkspaceSidebar: Codable, Equatable {
  struct Item: Codable, Equatable {
    let kind: String
    let id: String
    var key: String { kind + ":" + id }
  }
  let version: Int
  let pinned: [Item]
  let recentThreadIds: [String]
  let projectIds: [String]
  let projectThreadIds: [String: [String]]
  let pendingProjectIds: [String]
  enum CodingKeys: String, CodingKey { case version, pinned, recentThreadIds, projectIds, projectThreadIds, pendingProjectIds }
  init(version: Int, pinned: [Item], recentThreadIds: [String], projectIds: [String],
    projectThreadIds: [String: [String]], pendingProjectIds: [String] = []) {
    self.version = version; self.pinned = pinned; self.recentThreadIds = recentThreadIds
    self.projectIds = projectIds; self.projectThreadIds = projectThreadIds; self.pendingProjectIds = pendingProjectIds
  }
  init(from decoder: Decoder) throws {
    let value = try decoder.container(keyedBy: CodingKeys.self)
    version = try value.decode(Int.self, forKey: .version)
    guard version == 1 else {
      pinned = []; recentThreadIds = []; projectIds = []; projectThreadIds = [:]; pendingProjectIds = []
      return
    }
    pinned = try value.decode([Item].self, forKey: .pinned)
    recentThreadIds = try value.decode([String].self, forKey: .recentThreadIds)
    projectIds = try value.decode([String].self, forKey: .projectIds)
    projectThreadIds = try value.decode([String: [String]].self, forKey: .projectThreadIds)
    pendingProjectIds = try value.decodeIfPresent([String].self, forKey: .pendingProjectIds) ?? []
  }
}

struct WorkspaceSnapshot: Codable, Equatable {
  let hostId: String
  let name: String
  let connectionMode: String
  var projects: [Project]
  var threads: [Conversation]
  let nextProjectCursor: String?
  let nextThreadCursor: String?
  var capabilities: [String]?
  var clientType: ClientType? = nil
  var agentConnectionState: AgentConnectionState? = nil
  var readTarget: AgentRuntimeTarget? = nil
  var pinnedThreadIds: [String]? = nil
  var sidebar: WorkspaceSidebar? = nil
  var authorization: ClientAuthorizationInfo? = nil
}

struct SubagentHistorySnapshot: Decodable {
  struct Child: Decodable, Identifiable { let id: String; let title: String; let status: String }
  let version: Int
  let hostId: String
  let readTarget: AgentRuntimeTarget
  let parentThreadId: String
  let messageId: String
  let children: [Child]
  let childId: String
  let threadId: String
  let association: String?
  let source: String
  let messages: [ChatMessage]
  let nextCursor: String?
}

struct HistorySnapshot: Codable {
  var readTarget: AgentRuntimeTarget? = nil
  let hostId: String
  let threadId: String
  var thread: Conversation?
  let messages: [ChatMessage]
  let nextCursor: String?
  var runtime: ThreadRuntime?
  var epoch: String?
  var cursor: Int?
  var historyWindow: HistoryWindow? = nil
  var synchronization: ConversationSynchronization? = nil
  var historyRevision: Int? = nil
  var threadMetadataPartial: Bool? = nil
}

struct HistoryWindow: Codable {
  var version: Int
  var kind: String
  private var booleanRepresentation: Bool? = nil
  var isWindowed: Bool { booleanRepresentation ?? (version == 1) }
  init(version: Int, kind: String) { self.version = version; self.kind = kind }
  enum Keys: String, CodingKey { case version, kind }
  init(from decoder: Decoder) throws {
    let scalar = try decoder.singleValueContainer()
    if let flag = try? scalar.decode(Bool.self) {
      version = flag ? 1 : 0; kind = flag ? "latest" : "complete"; booleanRepresentation = flag
    } else {
      let fields = try decoder.container(keyedBy: Keys.self)
      version = try fields.decode(Int.self, forKey: .version)
      kind = try fields.decode(String.self, forKey: .kind)
    }
  }
  func encode(to encoder: Encoder) throws {
    if let booleanRepresentation {
      var scalar = encoder.singleValueContainer(); try scalar.encode(booleanRepresentation)
    } else {
      var fields = encoder.container(keyedBy: Keys.self)
      try fields.encode(version, forKey: .version); try fields.encode(kind, forKey: .kind)
    }
  }
}
struct ConversationSynchronization: Codable { var state: String; var checkedAt: String? = nil }

struct ReadAcknowledgement: Decodable {
  var target: AgentRuntimeTarget
  var hostId: String
  var threadId: String
  var readerId: String
  var read: ReadPosition
}

struct DocumentMessageSource: Codable, Equatable {
  let messageId: String
  let reference: String
}

struct DocumentFileSource: Codable, Equatable {
  let grantId: String
  let version: String
  let messageId: String
}

struct RemoteAttachment: Identifiable, Codable, Equatable {
  let id: String
  let hostId: String
  let threadId: String
  let name: String
  let mediaType: String
  let sizeBytes: Int
  let sha256: String
  var resourceId: String? = nil
  var documentSource: DocumentFileSource? = nil
  var documentMessageSource: DocumentMessageSource? = nil
  var resourceIdentity: String { resourceId ?? id }
  // A fresh download may receive a new resource ID. Reading position follows
  // the validated original message/reference; target, thread and content digest
  // are added by the reader. This key never selects a download or grants access.
  var readingResourceIdentity: String {
    guard let original = documentMessageSource, !original.messageId.isEmpty,
      !original.reference.isEmpty,
      let data = try? JSONEncoder().encode([original.messageId, original.reference]) else {
      // Preserve the reading key of existing attachments without a message source.
      return resourceIdentity
    }
    return "message-source-v1:" + SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}
struct PlanStep: Codable, Equatable {
  let step: String
  let status: String
}
struct ProposedPlan: Identifiable, Codable, Equatable {
  let id: String
  let turnId: String
  let text: String
}
struct ApprovalQuestion: Identifiable, Codable, Equatable {
  let id: String
  let question: String
  var options: [QuestionOption]?
  var isSecret: Bool?
  var multiple: Bool? = nil
  var custom: Bool? = nil
}
struct QuestionOption: Codable, Equatable {
  let label: String
  let description: String
}
struct Approval: Identifiable, Codable, Equatable {
  let id: String
  let threadId: String
  let turnId: String
  let kind: String
  let title: String
  let detail: String
  let questions: [ApprovalQuestion]
  let decisions: [String]
  var notificationRequestId: String? = nil
  var interactionMode: String? = nil
  var sourceItemId: String? = nil
  var decisionLabels: [String: String]? = nil
}
struct DeliveryReceipt: Identifiable, Codable, Equatable {
  var id: String { clientMessageId }
  let clientMessageId: String
  let hostId: String
  let threadId: String
  let state: String
  let turnId: String?
  let error: String?
  var supersededByTurnId: String? = nil
  var text: String? = nil
  var attachmentIds: [String]? = nil
  var queueSource: String? = nil
  var queuePresent: Bool? = nil
  var canExecuteNow: Bool? = nil
  var queueDisposition: String? = nil
  var queueSyncError: String? = nil
  var noticeContext: String? = nil
  var laterTurnId: String? = nil
  var submissionState: String? = nil
  var isUnsubmittedFailure: Bool {
    state == "failed" && turnId?.isEmpty != false && submissionState == "not-submitted"
  }
  var failureTitle: String {
    turnId?.isEmpty == false ? L10n.tr("任务执行失败") : L10n.tr("消息提交失败")
  }
}
/// Optional observation metadata must not prevent an older history from opening.
struct RunGenerationSpeedReport: Codable, Equatable {
  var version: Int = 1
  var runId: String
  var requested: String?
  var actual: String?
  var status: String

  var isValid: Bool { version == 1 && !runId.isEmpty && ["reported", "unconfirmed"].contains(status) }
  private enum CodingKeys: String, CodingKey { case version, runId, requested, actual, status }
  init(runId: String, requested: String?, actual: String? = nil, status: String = "unconfirmed") {
    self.runId = runId; self.requested = Self.speed(requested)
    self.actual = Self.speed(actual); self.status = status
  }
  init(from decoder: Decoder) throws {
    let value = try? decoder.container(keyedBy: CodingKeys.self)
    version = (try? value?.decode(Int.self, forKey: .version)) ?? 0
    runId = (try? value?.decode(String.self, forKey: .runId)) ?? ""
    requested = Self.speed(try? value?.decode(String.self, forKey: .requested))
    actual = Self.speed(try? value?.decode(String.self, forKey: .actual))
    status = (try? value?.decode(String.self, forKey: .status)) ?? "unconfirmed"
    if status != "reported" { actual = nil }
    if status == "reported" && actual == nil { status = "unconfirmed" }
  }
  private static func speed(_ value: String?) -> String? {
    guard let value, ["standard", "fast", "ultrafast"].contains(value) else { return nil }
    return value
  }
  static func project(_ run: [String: Any]?) -> Self? {
    guard let run, let id = run["id"] as? String, !id.isEmpty else { return nil }
    let requested = Self.speed((run["settings"] as? [String: Any])?["speed"] as? String)
    if let value = run["generationSpeed"], JSONSerialization.isValidJSONObject(value),
       let bytes = try? JSONSerialization.data(withJSONObject: value),
       let report = try? JSONDecoder().decode(Self.self, from: bytes),
       report.isValid, report.runId == id, report.requested == requested {
      if run["status"] as? String == "completed" { return report }
      return Self(runId: id, requested: requested)
    }
    // A recorded request is useful even when an older Host has no observation.
    return requested.map { Self(runId: id, requested: $0) }
  }
}

struct ThreadRuntime: Codable, Equatable {
  var state: String
  var turnId: String?
  var plan: [PlanStep]
  var error: String?
  var approvals: [Approval]
  var receipts: [DeliveryReceipt]
  var canControl: Bool?
  var collaborationMode: String? = nil
  var proposedPlan: ProposedPlan? = nil
  var generationSettings: GenerationOptions? = nil
  var suggestionSourceTurnId: String? = nil
  var generationSpeed: RunGenerationSpeedReport? = nil
}
struct EventBatch: Decodable {
  let hostId: String
  let epoch: String
  let cursor: Int
  let reset: Bool
  let events: [HostEvent]
  var ready: Bool?
  var capabilities: [String]?
}
struct HostEvent: Decodable {
  let threadId: String
  let snapshot: HistorySnapshot
}
struct PendingReply: Codable {
  let hostId: String
  let threadId: String
  let clientMessageId: String
  let text: String
  let attachmentIds: [String]
  let mode: String
  let expectedTurnId: String?
  var model: String?
  var effort: String?
  var collaborationMode: String? = nil
  var expectedPlanId: String? = nil
  var permissionMode: String? = nil
  var speed: String? = nil
  var sourceAttachments: [LocalAttachment]?
  var knownRejected: Bool?
}

struct DetachedReplyRecord: Codable, Identifiable {
  var id: String { original.clientMessageId }
  let original: PendingReply
  var receipt: DeliveryReceipt? = nil
  var error: String? = nil
}

// Recovery authority is separate from the immutable outbox body. Legacy rows
// without this captured context stay query-only; knownRejected is not proof.
struct ReplyRecoveryRecord: Codable {
  let original: PendingReply
  let target: AgentRuntimeTarget
  let trust: String
  let fingerprint: String
  var phase: String
  var inspection: ReplyDeliveryInspection? = nil
  var retryConsumed = false
  var sharingScope: AISharingScope? = nil
  var resentAs: String? = nil
  var resendDisabled: Bool? = nil
}
struct ReplyDeliveryInspection: Codable {
  struct Evidence: Codable {
    let kind: String
    let fingerprint: String
    let oldPid: Int
    let newPid: Int
    let ledgerSha256: String
    let fenceSha256: String
    let ledgerId: String
  }
  let version: Int
  let hostId: String
  let target: AgentRuntimeTarget
  let threadId: String
  let clientMessageId: String
  let status: String
  let observedAt: String
  let evidence: Evidence?
  let capturedTarget: AgentRuntimeTarget?
  let fingerprintVersion: Int?
  let fingerprint: String?
  let receipt: DeliveryReceipt?
}
enum ReplyRecoveryPolicy {
  private static func json(_ value: Any) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes])
    guard let string = String(data: data, encoding: .utf8) else { throw HostServiceError.invalidResponse }
    return string
  }
  // Match the canonical v2 ordered JSON, including captured legacy metadata.
  // Machine equality is never substituted for the immutable payload fingerprint.
  static func fingerprint(_ reply: PendingReply, target: AgentRuntimeTarget) throws -> String {
    var fields = try [("agentId", json(target.agentId)), ("hostId", json(target.hostId)),
      ("workspaceId", json(target.workspaceId)), ("runtimeId", json(target.runtimeId))]
    if let account = target.account {
      fields.append(("account", try "{\"authority\":" + json(account.authority) + ",\"subject\":" + json(account.subject) + "}"))
    }
    func object(_ fields: [(String, String)]) -> String { "{" + fields.map { "\"" + $0.0 + "\":" + $0.1 }.joined(separator: ",") + "}" }
    var body = try [("hostId", json(reply.hostId)), ("threadId", json(reply.threadId)),
      ("clientMessageId", json(reply.clientMessageId)), ("text", json(reply.text)),
      ("attachmentIds", json(reply.attachmentIds)), ("mode", json(reply.mode))]
    let optional: [(String, String?)] = [("expectedTurnId", reply.expectedTurnId), ("model", reply.model),
      ("effort", reply.effort), ("permissionMode", reply.permissionMode), ("speed", reply.speed),
      ("collaborationMode", reply.collaborationMode), ("expectedPlanId", reply.expectedPlanId)]
    for (key, value) in optional { if let value { body.append((key, try json(value))) } }
    let wire = "{\"version\":2,\"target\":" + object(fields) + ",\"reply\":" + object(body) + "}"
    return SHA256.hash(data: Data(wire.utf8)).map { String(format: "%02x", $0) }.joined()
  }
  static func sameIntent(_ reply: PendingReply, record: ReplyRecoveryRecord) -> Bool {
    // EasyWork's local connection key is distinct from its authenticated Host.
    // The captured fingerprint binds both; SessionStore separately verifies the
    // current connection's local ID, full target and credential/trust metadata.
    (record.target.agentId == "easywork" || reply.hostId == record.target.hostId)
      && reply.hostId == record.original.hostId
      && reply.threadId == record.original.threadId && reply.clientMessageId == record.original.clientMessageId
      && (try? fingerprint(reply, target: record.target)) == record.fingerprint
      && (try? fingerprint(record.original, target: record.target)) == record.fingerprint
  }
  static func strongNotAccepted(_ value: ReplyDeliveryInspection, record: ReplyRecoveryRecord, now: Date = Date()) -> Bool {
    guard record.target.agentId == "codex", sameIntent(record.original, record: record),
      value.version == 2, value.hostId == record.original.hostId,
      value.threadId == record.original.threadId, value.clientMessageId == record.original.clientMessageId,
      value.target.matchesCapturedPayload(record.target), value.capturedTarget?.matchesCapturedPayload(record.target) == true,
      value.status == "not-accepted", value.receipt == nil, value.fingerprintVersion == 2,
      value.fingerprint == record.fingerprint, let evidence = value.evidence,
      evidence.kind == "operator-fenced-checkpoint-v2", evidence.fingerprint == record.fingerprint,
      evidence.oldPid > 0, evidence.newPid > 0, evidence.oldPid != evidence.newPid,
      UUID(uuidString: evidence.ledgerId) != nil,
      [evidence.ledgerSha256, evidence.fenceSha256].allSatisfy({ $0.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil }) else { return false }
    let date = ISO8601DateFormatter(); date.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let observed = date.date(from: value.observedAt) ?? ISO8601DateFormatter().date(from: value.observedAt),
      abs(now.timeIntervalSince(observed)) <= 60 else { return false }
    return true
  }
  static func mayRetry(_ reply: PendingReply, record: ReplyRecoveryRecord?, now: Date = Date()) -> Bool {
    guard let record, !record.retryConsumed, sameIntent(reply, record: record) else { return false }
    if record.phase == "not-written" { return true } // Local durable pre-network disposition only.
    return record.phase == "strong-not-accepted" && record.inspection.map { strongNotAccepted($0, record: record, now: now) } == true
  }
  static func imported(_ record: ReplyRecoveryRecord) -> ReplyRecoveryRecord {
    // A backup cannot attest what the original installation submitted later.
    // Keep its immutable intent and consumed retry fence; query the original ID.
    var restored = record
    restored.phase = "uncertain"
    restored.inspection = nil
    restored.resendDisabled = true
    return restored
  }
}

struct CodexModel: Identifiable, Decodable {
  let id: String
  let name: String
  let isDefault: Bool
  var defaultEffort: String? = nil
  var supportedEfforts: [String]? = nil
  var defaultSpeed: String? = nil
  var supportedSpeeds: [String]? = nil
}
struct GenerationOptions: Codable, Equatable {
  var model: String?
  var effort: String?
  var permissionMode: String?
  var speed: String? = nil
}

enum PermissionOption: String, CaseIterable, Identifiable {
  case ask = "read-only", help = "guardian-approvals", full = "full-access"
  var id: String { rawValue }
  var title: String { switch self { case .ask: L10n.tr("请求批准"); case .help: L10n.tr("帮我批准"); case .full: L10n.tr("完全访问权限") } }
  var detail: String { switch self { case .ask: L10n.tr("编辑外部文件和使用互联网时始终询问"); case .help: L10n.tr("仅对检测到的风险操作请求批准"); case .full: L10n.tr("可访问互联网和电脑上的任何文件") } }
  var icon: String { switch self { case .ask: "hand.raised"; case .help: "checkmark.shield"; case .full: "exclamationmark.shield" } }
}
struct ModelList: Decodable { let models: [CodexModel] }
struct CommandResult: Decodable { let ok: Bool }

enum ComposerAction: String {
  case send, stop, resume, busy

  var symbol: String {
    switch self {
    case .send: return "arrow.up"
    case .stop: return "stop.fill"
    case .resume: return "play.fill"
    case .busy: return "ellipsis"
    }
  }
  var label: String {
    switch self {
    case .send: return L10n.tr("发送消息")
    case .stop: return L10n.tr("停止任务")
    case .resume: return L10n.tr("继续任务")
    case .busy: return L10n.tr("正在处理")
    }
  }
  var identifier: String {
    switch self {
    case .send: return "send-message"
    case .stop: return "stop-turn"
    case .resume: return "resume-task"
    case .busy: return "composer-busy"
    }
  }
}

enum AppSheet: String, Identifiable {
  case clients, addClient, projects, settings, usage, projectGit, addProject, generation, fileTransfers, scheduledTasks, aiSharing, taskHub, archivedChats, chatSearch
  case antigravity
  var id: String { rawValue }
}

enum Appearance: String, CaseIterable, Codable {
  case system = "跟随系统"
  case light = "浅色"
  case dark = "深色"

  var title: String {
    switch self {
    case .system: return L10n.tr("跟随系统")
    case .light: return L10n.tr("浅色")
    case .dark: return L10n.tr("深色")
    }
  }
}

struct SessionHistoryPage: Codable {
  let targetKey: String
  let messages: [ChatMessage]
  let encrypted: Bool
}

// Optional local cache facts. Old App versions ignore these; no control proof is saved.
struct HistoryPagingCheckpoint: Codable {
  var nextCursor: String?
  var windowed: Bool
  var revision: Int?
}

struct HistoryViewportBookmark: Codable {
  var anchorId: String
  var offset: Double
  var messageLimit: Int
  var followsLatest: Bool
}

struct ProjectCreationReceipt: Decodable {
  let hostId: String
  let target: AgentRuntimeTarget
  let operationId: String
  let name: String
  let directory: String
  let state: String
  var projectId: String?
  let requestName: String?
  let requestDirectory: String?
}

struct ProjectCreationIntent: Codable {
  let operationId: String
  let target: AgentRuntimeTarget
  let name: String
  let directory: String
  var confirmed = false
  var submitted: Bool? = nil
  var rejected: Bool? = nil
}

struct AntigravityConversationSelection: Codable {
  let target: AgentRuntimeTarget
  let conversationId: String
}

struct SavedSession: Codable {
  var projectCreationIntents: [String: ProjectCreationIntent]? = nil
  var historyPaging: [String: HistoryPagingCheckpoint]? = nil
  var historyViewports: [String: HistoryViewportBookmark]? = nil
  var recentProjects: RecentProjects? = nil
  var workspaceManagement: [WorkspaceManagementOperation]? = nil
  var demoDeletedProjectIds: [String]? = nil
  var demoArchivedThreadIds: [String]? = nil
  var mobileCacheVersion: Int? = nil
  var aiSharingGrants: [AISharingGrant]? = nil
  var readingDeviceId: String? = nil
  var codexReaderScopeIds: [String: String]? = nil
  var codexStorageAliases: [String: String]? = nil
  var mobileReads: [String: MobileReadRecord]? = nil
  var mobileReadBaselines: [String: MobileReadBaseline]? = nil
  var historyCacheNamespace: String? = nil
  var historyCacheKeys: [String]? = nil
  var historyCacheEncrypted: Bool? = nil
  var clients: [Client] = []
  var workspaces: [String: WorkspaceSnapshot] = [:]
  var antigravityWorkspaces: [String: WorkspaceSnapshot]? = nil
  var selectedClientAgents: [String: String]? = nil
  var drafts: [String: Draft] = [:]
  var history: [String: [ChatMessage]] = [:]
  var demoThreads: [Conversation] = []
  var lastThreads: [String: String] = [:]
  var antigravityConversationSelections: [AntigravityConversationSelection]? = nil
  var lastThreadProjects: [String: String]?
  var newProjects: [String: String] = [:]
  var expanded: [String: Set<String>] = [:]
  var selectedClientId: String?
  var appearance: Appearance = .system
  var runtimes: [String: ThreadRuntime]?
  var outbox: [String: PendingReply]?
  var replyRecovery: [String: ReplyRecoveryRecord]? = nil
  var detachedReplyWaits: [String]? = nil
  var detachedReplies: [String: [DetachedReplyRecord]]? = nil
  var dismissedReceiptFailures: [String: Set<String>]?
  var agentEventCursors: [String: AgentEventCursor]?
  var firstMessageCreations: [String: FirstMessageCreationIntent]? = nil
  var detachedFirstMessageCreations: [String: [DetachedFirstMessageCreation]]? = nil
  var desktopCreations: [String: PendingDesktopCreation]?
  var detachedDesktopCreations: [String: [PendingDesktopCreation]]?
  var chatActionReceipts: [String: ChatActionReceipt]?
  var threadForks: [String: PendingThreadFork]?
  var generationPreferences: [String: GenerationOptions]?
}

struct AISharingScope: Codable, Equatable {
  var version = 1
  let target: AgentRuntimeTarget
  let model: String
  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.version == 1 && rhs.version == 1 && AISharingRules.shared.matches(
      a: SharedMobileRules.scope(lhs.target), aModel: lhs.model,
      b: SharedMobileRules.scope(rhs.target), bModel: rhs.model)
  }
}

struct AISharingGrant: Codable, Identifiable {
  let id: String
  let scope: AISharingScope
  let computerName: String
  let agentName: String
  let modelName: String
  let grantedAt: Date
}

struct AISharingRequest: Identifiable {
  let id = UUID()
  let scope: AISharingScope
  let targetKey: String
  let computerName: String
  let agentName: String
  let modelName: String
}

enum DemoData {
  static let clients = [
    Client(id: "demo-mac", name: L10n.tr("我的 MacBook"), isDemo: true, online: true),
    Client(id: "demo-studio", name: L10n.tr("工作室 Mac"), isDemo: true, online: true),
    Client(id: "demo-home", name: L10n.tr("家里的 Mac"), isDemo: true, online: false),
  ]
  static let projects = [
    Project(id: "mobile", hostId: "demo-mac", name: "Agent Hub", roots: []),
    Project(id: "api", hostId: "demo-mac", name: "api-service", roots: []),
    Project(id: "design", hostId: "demo-mac", name: "design-system", roots: []),
    Project(id: "web", hostId: "demo-studio", name: "web-studio", roots: []),
    Project(id: "notes", hostId: "demo-home", name: L10n.tr("个人笔记"), roots: []),
  ]
  static let threads = [
    Conversation(
      id: "navigation", hostId: "demo-mac", projectId: "mobile", title: L10n.tr("设计移动端导航"),
      state: "idle"),
    Conversation(
      id: "pairing", hostId: "demo-mac", projectId: "mobile", title: L10n.tr("梳理设备配对流程"), state: "idle"
    ),
    Conversation(
      id: "query", hostId: "demo-mac", projectId: "api", title: L10n.tr("优化查询性能"), state: "idle"),
    Conversation(
      id: "spacing", hostId: "demo-mac", projectId: "design", title: L10n.tr("统一组件间距"), state: "idle"),
    Conversation(
      id: "website", hostId: "demo-studio", projectId: "web", title: L10n.tr("完善网站首页"), state: "idle"),
    Conversation(
      id: "reading", hostId: "demo-home", projectId: "notes", title: L10n.tr("整理读书笔记"),
      state: "unknown"),
  ]
  static let messages = [
    ChatMessage(
      id: "demo-user", role: "user", text: L10n.tr("帮我整理移动端开发任务，列出下一步工作。")),
    ChatMessage(
      id: "demo-assistant", role: "assistant",
      text:
        L10n.tr("下一步可以按三个阶段推进：\n\n1. **连接电脑**：在同一局域网中自动发现并添加客户端。\n2. **组织任务**：按项目浏览对话，继续已有工作或新建任务。\n3. **查看结果**：检查回复和工具进度，处理需要确认的操作。\n\n当前项目为 **Agent Hub**。切换电脑后，会进入对应电脑上的项目与对话。\n\n这是本地界面示例，不会向电脑或 AI 服务发送内容。")
    ),
  ]
}

struct AgentPermissionOption: Identifiable {
  let id: String
  let title: String
  let detail: String
  let icon: String
  var highPrivilege: Bool = false
}


enum ChatAction: String, Codable, Sendable {
  case pin, unpin, archive, unarchive, delete, rename
  var title: String { switch self {
    case .pin: L10n.tr("置顶")
    case .unpin: L10n.tr("取消置顶")
    case .archive: L10n.tr("归档")
    case .unarchive: L10n.tr("恢复对话")
    case .delete: L10n.tr("删除")
    case .rename: L10n.tr("重命名")
  } }
  static func errorDescription(_ message: String) -> String {
    switch message {
    case "电脑端拒绝了此次操作：当前连接暂不支持管理桌面已加载的对话，请在桌面端操作。对话未改变。":
      return L10n.tr("电脑端拒绝了此次操作：当前连接暂不支持管理桌面已加载的对话，请在桌面端操作。对话未改变。")
    case "电脑端拒绝了此次归档：当前连接暂不支持管理桌面已加载的对话，请在桌面端操作。对话未改变。":
      return L10n.tr("电脑端拒绝了此次归档：当前连接暂不支持管理桌面已加载的对话，请在桌面端操作。对话未改变。")
    default: return message
    }
  }
}
struct ChatActionRequest: Codable, Equatable, Sendable {
  let hostId: String
  let target: AgentRuntimeTarget
  let threadId: String
  let clientOperationId: String
  let action: ChatAction
  let title: String?
  init(hostId: String, target: AgentRuntimeTarget, threadId: String, clientOperationId: String, action: ChatAction, title: String? = nil) {
    self.hostId = hostId; self.target = target; self.threadId = threadId
    self.clientOperationId = clientOperationId; self.action = action; self.title = title
  }
}
struct ChatActionReceipt: Codable, Equatable, Identifiable, Sendable {
  let hostId: String
  let target: AgentRuntimeTarget
  let threadId: String
  let clientOperationId: String
  let action: ChatAction
  let title: String?
  var phase: String
  var error: String?
  var waitingEnded: Bool? = nil
  init(hostId: String, target: AgentRuntimeTarget, threadId: String, clientOperationId: String, action: ChatAction, phase: String, error: String? = nil, title: String? = nil, waitingEnded: Bool? = nil) {
    self.hostId = hostId; self.target = target; self.threadId = threadId
    self.clientOperationId = clientOperationId; self.action = action; self.phase = phase
    self.error = error; self.title = title; self.waitingEnded = waitingEnded
  }
  var id: String { clientOperationId }
  var request: ChatActionRequest { ChatActionRequest(hostId: hostId, target: target, threadId: threadId, clientOperationId: clientOperationId, action: action, title: title) }
  var pending: Bool { SharedMobileRules.chatActionPending(phase) }
}
struct ChatSearchJump: Equatable {
  let targetKey: String
  let message: ChatMessage
  let query: String
  let token = UUID()
}
extension ChatMessage {
  var searchableText: String {
    let parts = (blocks ?? []).flatMap { part -> [String] in
      switch part {
      case .text(let text): return [text]
      case .resource(_, let name, _): return [name]
      case .tool(_, let name, _, let input, let output): return [name, input ?? "", output ?? ""]
      case .diff(_, let text): return [text]
      case .extensionData: return []
      }
    }
    return SharedMobileRules.searchDocument(text: text, detail: detail, files: files, attachments: (attachments ?? []).map(\.name), parts: parts)
  }
}
