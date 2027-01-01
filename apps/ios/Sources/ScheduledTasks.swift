import MobileCore
import SwiftUI

struct ScheduledTaskScheduleSpec: Codable, Equatable, Sendable {
  let kind: String
  let cron: String
  let timezone: String
  let timeHHMM: String?
  let weekday: Int?
  let dayOfMonth: Int?
  let intervalMinutes: Int?
  let onceAt: String?
  let humanSummary: String
}

struct ScheduledTaskRunRecord: Codable, Equatable, Sendable, Identifiable {
  let runId: String
  let scheduleId: String
  let operationId: String
  let hostId: String
  let agent: String
  let triggerSource: String
  let completionMode: String
  let status: String
  let scheduledAt: String
  let queuedAt: String?
  let startedAt: String?
  let finishedAt: String?
  let durationMs: Int?
  let durationSource: String?
  let reportedByAgent: Bool?
  let threadId: String?
  let conversationId: String?
  let turnId: String?
  let sessionTitle: String?
  let summary: String?
  let errorCode: String?
  let errorMessage: String?
  let updatedAt: String
  var id: String { runId }
}

struct ScheduledTaskRecord: Codable, Equatable, Sendable, Identifiable {
  let id: String
  let hostId: String
  let hostName: String
  let name: String
  let agent: String
  let projectId: String?
  let sessionMode: String
  let threadId: String?
  let model: String?
  let effort: String?
  let schedule: ScheduledTaskScheduleSpec
  let prompt: String
  let onBusy: String
  let onMissed: String
  let completionMode: String
  let idleWarnMinutes: Int
  let timeoutMinutes: Int
  let enabled: Bool
  let createdAt: String
  let updatedAt: String
  let nextRunAt: String?
  let averageDurationMs: Int?
  let lastRun: ScheduledTaskRunRecord?
}

struct ScheduledTasksListSummary: Codable, Equatable, Sendable {
  let total: Int
  let enabled: Int
  let running: Int
  let waiting: Int
  let paused: Int
  let failed: Int
  let idleUnreported: Int
}

struct ScheduledTasksListResult: Codable, Equatable, Sendable {
  let hostId: String
  let hostName: String
  let engineState: String
  let checkedAt: String
  let summary: ScheduledTasksListSummary
  let tasks: [ScheduledTaskRecord]
}

struct ScheduledTaskCalendarBlock: Codable, Equatable, Sendable, Identifiable {
  let blockId: String
  let kind: String
  let scheduleId: String
  let runId: String?
  let hostId: String
  let hostName: String
  let agent: String
  let taskName: String
  let projectId: String?
  let scheduleSummary: String
  let startAt: String
  let endAt: String
  let durationMs: Int
  let durationSource: String
  let status: String
  let completionMode: String
  let enabled: Bool
  let summary: String?
  let errorMessage: String?
  let threadId: String?
  let conversationId: String?
  var id: String { blockId }
}

struct ScheduledTasksCalendarResult: Codable, Equatable, Sendable {
  let hostId: String
  let hostName: String
  let range: String
  let from: String
  let to: String
  let checkedAt: String
  let blocks: [ScheduledTaskCalendarBlock]
}

private struct ScheduledTaskRunsResponse: Decodable, Sendable {
  let scheduleId: String
  let runs: [ScheduledTaskRunRecord]
}

private struct ScheduledTaskDeleteResponse: Decodable, Sendable {
  let deleted: Bool
  let scheduleId: String
}

enum ScheduledTasksClient {
  private static func encodeJSON(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object)
  }

  private static func mapError(_ error: Error) -> Error {
    if case HostServiceError.rejected(404, _) = error {
      return HostServiceError.message(L10n.tr("此电脑尚未支持定时任务，请升级电脑端 Agent Hub Host。"))
    }
    return error
  }

  static func list(_ client: Client) async throws -> ScheduledTasksListResult {
    do {
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks"),
        token: CredentialVault.token(client.id)
      )
      return try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }

  static func calendar(
    _ client: Client,
    range: String,
    date: String,
    includePaused: Bool = true
  ) async throws -> ScheduledTasksCalendarResult {
    do {
      let req = HostService.request(
        try HostService.url(
          client,
          "v1/scheduled-tasks/calendar",
          ["range": range, "date": date, "includePaused": includePaused ? "1" : "0"]
        ),
        token: CredentialVault.token(client.id)
      )
      return try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }

  static func create(_ client: Client, payload: [String: Any]) async throws -> ScheduledTaskRecord {
    do {
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks"),
        token: CredentialVault.token(client.id),
        method: "POST",
        body: try encodeJSON(payload)
      )
      return try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }

  static func update(
    _ client: Client,
    scheduleId: String,
    payload: [String: Any]
  ) async throws -> ScheduledTaskRecord {
    do {
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks/\(scheduleId)/update"),
        token: CredentialVault.token(client.id),
        method: "POST",
        body: try encodeJSON(payload)
      )
      return try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }

  static func setEnabled(
    _ client: Client,
    scheduleId: String,
    enabled: Bool
  ) async throws -> ScheduledTaskRecord {
    do {
      let action = enabled ? "enable" : "disable"
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks/\(scheduleId)/\(action)"),
        token: CredentialVault.token(client.id),
        method: "POST",
        body: Data("{}".utf8)
      )
      return try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }

  static func delete(_ client: Client, scheduleId: String) async throws {
    do {
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks/\(scheduleId)/delete"),
        token: CredentialVault.token(client.id),
        method: "POST",
        body: Data("{}".utf8)
      )
      let _: ScheduledTaskDeleteResponse = try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }

  static func runNow(_ client: Client, scheduleId: String) async throws -> ScheduledTaskRunRecord {
    do {
      let body = try encodeJSON(["triggerSource": "mobile"])
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks/\(scheduleId)/run"),
        token: CredentialVault.token(client.id),
        method: "POST",
        body: body
      )
      return try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }

  static func runs(
    _ client: Client,
    scheduleId: String,
    limit: Int = 20
  ) async throws -> [ScheduledTaskRunRecord] {
    do {
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks/\(scheduleId)/runs", ["limit": String(limit)]),
        token: CredentialVault.token(client.id)
      )
      let res: ScheduledTaskRunsResponse = try await HostService.load(req)
      return res.runs
    } catch {
      throw mapError(error)
    }
  }

  static func reportRun(
    _ client: Client,
    runId: String,
    status: String,
    summary: String
  ) async throws -> ScheduledTaskRunRecord {
    do {
      let body = try encodeJSON([
        "runId": runId,
        "status": status,
        "summary": summary,
        "reportedByAgent": false,
      ])
      let req = HostService.request(
        try HostService.url(client, "v1/scheduled-tasks/runs/\(runId)/report"),
        token: CredentialVault.token(client.id),
        method: "POST",
        body: body
      )
      return try await HostService.load(req)
    } catch {
      throw mapError(error)
    }
  }
}

private enum ScheduledViewMode: String, CaseIterable {
  case day, week, month, list
  var label: String {
    switch self {
    case .day: return L10n.tr("日")
    case .week: return L10n.tr("周")
    case .month: return L10n.tr("月")
    case .list: return L10n.tr("列表")
    }
  }
}

private enum ScheduledListFilter: String, CaseIterable {
  case all, enabled, active, paused, attention
  var label: String {
    switch self {
    case .all: return L10n.tr("全部")
    case .enabled: return L10n.tr("已启用")
    case .active: return L10n.tr("执行中")
    case .paused: return L10n.tr("已暂停")
    case .attention: return L10n.tr("异常")
    }
  }
}

// Scope the grant to the scheduler, not the chat open underneath this sheet.
// The v1 scheduler picks the execution route at dispatch time.
@MainActor private struct ScheduledSharing: DynamicProperty {
  @EnvironmentObject private var store: SessionStore
  @State private var pending: AISharingRequest?
  @State private var failure: String?

  private func scope(_ client: Client, agent: String, model: String?) -> AISharingScope? {
    guard let current = store.client, current.id == client.id, !current.isDemo,
      !current.isAuthorizationExpired(), current.endpoint == client.endpoint,
      current.agentConnection?.target == client.agentConnection?.target,
      current.agentConnection?.credentialRef == client.agentConnection?.credentialRef,
      current.codexDirect?.target == client.codexDirect?.target,
      current.codexDirect?.fingerprint == client.codexDirect?.fingerprint,
      current.authorization?.grantId == client.authorization?.grantId else { return nil }

    let host = client.agentConnection?.target ?? client.codexDirect?.target
    let workspace = store.currentWorkspace(for: current, agentId: agent)?.readTarget
    let destination = host?.agentId == agent ? host : (workspace?.agentId == agent ? workspace : nil)
    guard (host?.hostId ?? client.id) == client.id,
      (destination?.hostId ?? client.id) == client.id else { return nil }
    let binding = client.codexDirect?.fingerprint ?? client.agentConnection?.credentialRef ?? client.endpoint ?? ""
    let identity = CodexMachineStorage.encoded([
      binding, client.authorization?.grantId ?? "", host.map(CodexMachineStorage.machine) ?? [],
      destination?.runtimeId ?? "",
    ])
    let target = AgentRuntimeTarget(agentId: agent, hostId: client.id,
      workspaceId: destination?.workspaceId ?? client.id, runtimeId: "scheduled-tasks:v1:" + identity,
      account: destination?.account)
    return AISharingScope(target: target, model: AISharingRules.shared.model(value: model))
  }

  private var changed: String {
    L10n.tr("任务或共享目标已变化，请刷新定时任务后重试。")
  }

  // A grant never owns the button action. Recheck the live task before a
  // previously granted action, including after an edit on another device.
  func authorize(_ client: Client, task: ScheduledTaskRecord?, agent: String, model: String?) async -> Bool {
    guard pending == nil else { return false }
    guard (task?.hostId ?? client.id) == client.id,
      let requested = scope(client, agent: agent, model: model) else { failure = changed; return false }
    guard store.saved.aiSharingGrants?.contains(where: { $0.scope == requested }) == true else {
      pending = AISharingRequest(scope: requested, targetKey: client.id, computerName: client.displayName,
        agentName: L10n.tr("定时任务") + " · " + scheduledAgentLabel(agent),
        modelName: requested.model == "follow-computer" ? L10n.tr("跟随电脑端配置") : requested.model)
      return false
    }
    if let task {
      do {
        let list = try await ScheduledTasksClient.list(client)
        guard list.hostId == client.id, let fresh = list.tasks.first(where: { $0.id == task.id }),
          fresh.hostId == task.hostId, fresh.agent == task.agent, fresh.model == task.model,
          fresh.projectId == task.projectId, fresh.threadId == task.threadId,
          fresh.sessionMode == task.sessionMode, fresh.prompt == task.prompt else {
          failure = changed
          return false
        }
      } catch {
        failure = error.localizedDescription
        return false
      }
    }
    guard scope(client, agent: agent, model: model) == requested,
      store.saved.aiSharingGrants?.contains(where: { $0.scope == requested }) == true else {
      failure = changed
      return false
    }
    return true
  }

  func present<Content: View>(_ content: Content, client: Client) -> some View {
    content.sheet(item: $pending) { request in
      AISharingConsentView(scheduled: true, request: request, allow: {
        defer { pending = nil }
        guard pending?.id == request.id,
          scope(client, agent: request.scope.target.agentId, model: request.scope.model) == request.scope
        else { failure = changed; return }
        store.recordAISharingGrant(request)
      }, dismiss: { if pending?.id == request.id { pending = nil } })
    }
    .alert(L10n.tr("定时任务"), isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
      Button(L10n.tr("确定")) { failure = nil }
    } message: { Text(failure ?? "") }
  }
}

@MainActor private final class ScheduledTasksViewModel: ObservableObject {
  let client: Client
  @Published var mode: ScheduledViewMode = .day
  @Published var selectedDate = Calendar.current.startOfDay(for: Date())
  @Published var listFilter: ScheduledListFilter = .all
  @Published var tasks: [ScheduledTaskRecord] = []
  @Published var blocks: [ScheduledTaskCalendarBlock] = []
  @Published var loading = false
  @Published var error: String?
  @Published var banner: String?

  init(client: Client) {
    self.client = client
  }

  func dayKey(_ date: Date) -> String {
    let f = DateFormatter()
    f.calendar = Calendar.current
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd"
    return f.string(from: date)
  }

  func refresh() async {
    loading = true
    error = nil
    defer { loading = false }
    let range = mode == .week ? "week" : (mode == .month ? "month" : "day")
    do {
      async let listCall = ScheduledTasksClient.list(client)
      async let calCall = ScheduledTasksClient.calendar(client, range: range, date: dayKey(selectedDate))
      let (listRes, calRes) = try await (listCall, calCall)
      guard listRes.hostId == client.id, calRes.hostId == client.id,
        listRes.tasks.allSatisfy({ $0.hostId == client.id }), calRes.blocks.allSatisfy({ $0.hostId == client.id })
      else { throw HostServiceError.message(L10n.tr("任务或共享目标已变化，请刷新定时任务后重试。")) }
      tasks = listRes.tasks
      blocks = calRes.blocks
    } catch {
      self.error = error.localizedDescription
    }
  }

  func toggle(_ task: ScheduledTaskRecord, enabled: Bool) async {
    do {
      _ = try await ScheduledTasksClient.setEnabled(client, scheduleId: task.id, enabled: enabled)
      banner = enabled ? "已启用「\(task.name)」" : "已暂停「\(task.name)」"
      await refresh()
    } catch {
      self.error = error.localizedDescription
    }
  }

  func runNow(_ task: ScheduledTaskRecord) async {
    do {
      let run = try await ScheduledTasksClient.runNow(client, scheduleId: task.id)
      banner = run.status == "failed" ? (run.errorMessage ?? "触发失败") : "已立即派发「\(task.name)」"
      await refresh()
    } catch {
      self.error = error.localizedDescription
    }
  }

  func delete(_ task: ScheduledTaskRecord) async {
    do {
      try await ScheduledTasksClient.delete(client, scheduleId: task.id)
      banner = "已删除「\(task.name)」"
      await refresh()
    } catch {
      self.error = error.localizedDescription
    }
  }
}

private func scheduledAgentColor(_ agent: String) -> Color {
  switch agent {
  case "antigravity": return Color(red: 0.345, green: 0.337, blue: 0.839)
  case "codex": return Color(red: 0.0, green: 0.443, blue: 0.89)
  case "easywork": return Color(red: 0.106, green: 0.541, blue: 0.294)
  default: return .accentColor
  }
}

private func scheduledAgentLabel(_ agent: String) -> String {
  switch agent {
  case "antigravity": return "Antigravity"
  case "codex": return "Codex"
  case "easywork": return "EasyWork"
  default: return agent
  }
}

private func scheduledDurationText(_ ms: Int?) -> String {
  guard let ms, ms > 0 else { return "—" }
  let sec = Int((Double(ms) / 1000.0).rounded())
  if sec < 60 { return "\(sec)s" }
  let min = Int((Double(ms) / 60000.0).rounded())
  if min < 60 { return "\(min)m" }
  let h = min / 60
  let m = min % 60
  return m > 0 ? "\(h)h\(m)m" : "\(h)h"
}

private func scheduledStatusText(_ status: String) -> (String, Color) {
  switch status {
  case "running": return ("执行中", .blue)
  case "waiting": return ("等待回执", .indigo)
  case "queued": return ("排队中", .blue)
  case "succeeded": return ("已完成", .green)
  case "idle_unreported": return ("静默未汇报", .orange)
  case "timed_out": return ("已超时", .red)
  case "failed": return ("失败", .red)
  case "cancelled": return ("已取消", .secondary)
  case "paused": return ("已暂停", .secondary)
  default: return ("计划触发", .secondary)
  }
}

private func scheduledDurationSourceText(_ source: String) -> String {
  switch source {
  case "measured": return "实测"
  case "live": return "实时"
  case "historical_avg": return "历史均值"
  default: return "默认槽位"
  }
}

private func parseISO(_ iso: String?) -> Date? {
  guard let iso, !iso.isEmpty else { return nil }
  let f = ISO8601DateFormatter()
  f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let d = f.date(from: iso) { return d }
  f.formatOptions = [.withInternetDateTime]
  return f.date(from: iso)
}

private func formatHHMM(_ iso: String?) -> String {
  guard let d = parseISO(iso) else { return "--:--" }
  let f = DateFormatter()
  f.dateFormat = "HH:mm"
  return f.string(from: d)
}

struct ScheduledTasksView: View {
  private var sharing = ScheduledSharing()
  let client: Client
  @Environment(\.dismiss) private var dismiss
  @StateObject private var model: ScheduledTasksViewModel
  @State private var selectedTask: ScheduledTaskRecord?
  @State private var creating = false

  init(client: Client) {
    self.client = client
    _model = StateObject(wrappedValue: ScheduledTasksViewModel(client: client))
  }

  private var filteredListTasks: [ScheduledTaskRecord] {
    model.tasks.filter { task in
      switch model.listFilter {
      case .all: return true
      case .enabled: return task.enabled
      case .active:
        let s = task.lastRun?.status ?? ""
        return s == "running" || s == "waiting" || s == "queued"
      case .paused: return !task.enabled
      case .attention:
        let s = task.lastRun?.status ?? ""
        return s == "failed" || s == "idle_unreported" || s == "timed_out"
      }
    }
  }

  private var highFreqTasks: [ScheduledTaskRecord] {
    model.tasks.filter { $0.schedule.kind == "interval" }
  }

  var body: some View {
    sharing.present(page, client: client)
  }

  private var page: some View {
    NavigationStack {
      VStack(spacing: 0) {
        Picker("", selection: $model.mode) {
          ForEach(ScheduledViewMode.allCases, id: \.self) { m in
            Text(m == .list ? "\(m.label) (\(model.tasks.count))" : m.label).tag(m)
          }
        }
        .pickerStyle(.segmented)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .onChange(of: model.mode) { _, _ in
          Task { await model.refresh() }
        }

        if let banner = model.banner {
          Text(banner)
            .font(.caption)
            .foregroundStyle(.secondary)
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
        }
        if let err = model.error {
          Text(err)
            .font(.footnote)
            .foregroundStyle(.red)
            .padding(.horizontal, 14)
            .padding(.bottom, 8)
        }

        if model.mode == .list {
          listBody
        } else {
          calendarBody
        }
      }
      .navigationTitle(L10n.tr("定时任务"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(L10n.tr("完成")) { dismiss() }
        }
        ToolbarItemGroup(placement: .primaryAction) {
          Button {
            Task { await model.refresh() }
          } label: {
            Image(systemName: "arrow.clockwise")
          }
          Button {
            creating = true
          } label: {
            Image(systemName: "plus")
          }
          .accessibilityIdentifier("scheduled-tasks-create")
        }
      }
      .task { await model.refresh() }
      .sheet(isPresented: $creating) {
        ScheduledTaskEditorSheet(client: client, existing: nil) {
          Task { await model.refresh() }
        }
      }
      .sheet(item: $selectedTask) { task in
        ScheduledTaskDetailSheet(
          client: client,
          task: task,
          onChanged: { Task { await model.refresh() } }
        )
      }
    }
  }

  private var dateHeader: some View {
    HStack {
      Button {
        stepDate(-1)
      } label: {
        Image(systemName: "chevron.left")
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      Spacer()
      VStack(spacing: 2) {
        Text(formattedDateTitle)
          .font(.headline)
        Text("\(client.name) · 后台守护执行")
          .font(.caption2)
          .foregroundStyle(.secondary)
      }
      Spacer()
      Button(L10n.tr("今天")) {
        model.selectedDate = Calendar.current.startOfDay(for: Date())
        Task { await model.refresh() }
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      Button {
        stepDate(1)
      } label: {
        Image(systemName: "chevron.right")
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 6)
  }

  private var formattedDateTitle: String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "zh_CN")
    f.dateFormat = model.mode == .month ? "yyyy年M月" : "yyyy年M月d日 E"
    return f.string(from: model.selectedDate)
  }

  private func stepDate(_ delta: Int) {
    let comp: Calendar.Component = model.mode == .month ? .month : .day
    let amount = model.mode == .week ? delta * 7 : delta
    if let next = Calendar.current.date(byAdding: comp, value: amount, to: model.selectedDate) {
      model.selectedDate = Calendar.current.startOfDay(for: next)
      Task { await model.refresh() }
    }
  }

  private var calendarBody: some View {
    VStack(spacing: 0) {
      dateHeader
      if !highFreqTasks.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            Text("高频")
              .font(.caption2.bold())
              .foregroundStyle(.secondary)
            ForEach(highFreqTasks) { task in
              Button {
                selectedTask = task
              } label: {
                HStack(spacing: 5) {
                  Rectangle()
                    .fill(scheduledAgentColor(task.agent))
                    .frame(width: 3, height: 14)
                  Text(task.name)
                    .font(.caption.weight(.medium))
                  Text(task.schedule.humanSummary)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(scheduledAgentColor(task.agent).opacity(0.1), in: RoundedRectangle(cornerRadius: 4))
              }
              .buttonStyle(.plain)
            }
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 6)
        }
        Divider()
      }

      ScrollView {
        if model.loading && model.blocks.isEmpty {
          ProgressView().padding(32)
        } else if model.blocks.isEmpty {
          VStack(spacing: 10) {
            Image(systemName: "calendar.badge.clock")
              .font(.largeTitle)
              .foregroundStyle(.secondary)
            Text("当前时间范围无定时任务")
              .font(.subheadline.weight(.medium))
            Text("点右上角「+」新建由电脑端 Host 后台守护执行的定时任务，关窗不断、无需手动点启动。")
              .font(.caption)
              .foregroundStyle(.secondary)
              .multilineTextAlignment(.center)
              .padding(.horizontal, 28)
            Button("新建定时任务") { creating = true }
              .buttonStyle(.borderedProminent)
              .controlSize(.small)
          }
          .padding(.top, 48)
        } else {
          LazyVStack(spacing: 8) {
            ForEach(model.blocks) { block in
              calendarBlockCard(block)
            }
          }
          .padding(14)
        }
      }
      .refreshable { await model.refresh() }
    }
  }

  private func calendarBlockCard(_ block: ScheduledTaskCalendarBlock) -> some View {
    let color = scheduledAgentColor(block.agent)
    let st = scheduledStatusText(block.status)
    return Button {
      if let found = model.tasks.first(where: { $0.id == block.scheduleId }) {
        selectedTask = found
      }
    } label: {
      HStack(spacing: 0) {
        Rectangle()
          .fill(color)
          .frame(width: 4)
        VStack(alignment: .leading, spacing: 4) {
          HStack {
            Text(block.taskName)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(.primary)
              .lineLimit(1)
            Spacer()
            Text(st.0)
              .font(.caption2.weight(.semibold))
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .background(st.1.opacity(0.14), in: Capsule())
              .foregroundStyle(st.1)
          }
          HStack(spacing: 6) {
            Text("\(formatHHMM(block.startAt))–\(formatHHMM(block.endAt))")
              .font(.caption.monospacedDigit())
              .foregroundStyle(.secondary)
            Text("· \(scheduledDurationText(block.durationMs)) (\(scheduledDurationSourceText(block.durationSource)))")
              .font(.caption)
              .foregroundStyle(.secondary)
          }
          HStack(spacing: 6) {
            Text(scheduledAgentLabel(block.agent))
              .font(.caption2.weight(.semibold))
              .foregroundStyle(color)
            Text("· \(block.completionMode == "explicit" ? "显式收口" : "混合收口")")
              .font(.caption2)
              .foregroundStyle(.secondary)
            if let summary = block.errorMessage ?? block.summary, !summary.isEmpty {
              Text("· \(summary)")
                .font(.caption2)
                .foregroundStyle(block.errorMessage != nil ? .red : .secondary)
                .lineLimit(1)
            }
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(color.opacity(block.enabled ? 0.08 : 0.04))
      .overlay(
        RoundedRectangle(cornerRadius: 4)
          .stroke(
            color.opacity(block.enabled ? 0.28 : 0.2),
            style: StrokeStyle(lineWidth: 1, dash: block.enabled ? [] : [4, 3])
          )
      )
      .clipShape(RoundedRectangle(cornerRadius: 4))
      .opacity(block.enabled ? 1 : 0.7)
    }
    .buttonStyle(.plain)
  }

  private var listBody: some View {
    VStack(spacing: 0) {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 8) {
          ForEach(ScheduledListFilter.allCases, id: \.self) { f in
            Button {
              model.listFilter = f
            } label: {
              Text(f.label)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                  model.listFilter == f ? Color.primary : Color.secondary.opacity(0.12),
                  in: Capsule()
                )
                .foregroundStyle(model.listFilter == f ? Color(uiColor: .systemBackground) : .primary)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
      }
      Divider()
      List {
        if filteredListTasks.isEmpty {
          Text("当前筛选下暂无定时任务")
            .foregroundStyle(.secondary)
        } else {
          ForEach(filteredListTasks) { task in
            HStack(alignment: .top, spacing: 10) {
              RoundedRectangle(cornerRadius: 2)
                .fill(scheduledAgentColor(task.agent))
                .frame(width: 4, height: 48)
              VStack(alignment: .leading, spacing: 4) {
                HStack {
                  Text(task.name)
                    .font(.subheadline.weight(.semibold))
                  Spacer()
                  Toggle(
                    "",
                    isOn: Binding(
                      get: { task.enabled },
                      set: { next in
                        Task {
                          if next { guard await sharing.authorize(client, task: task, agent: task.agent, model: task.model) else { return } }
                          await model.toggle(task, enabled: next)
                        }
                      }
                    )
                  )
                  .labelsHidden()
                }
                HStack(spacing: 6) {
                  Text(scheduledAgentLabel(task.agent))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(scheduledAgentColor(task.agent))
                  Text("· \(task.schedule.humanSummary)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                  Text("· 均值 \(scheduledDurationText(task.averageDurationMs))")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                if let last = task.lastRun {
                  let st = scheduledStatusText(last.status)
                  Text("\(st.0)：\(last.errorMessage ?? last.summary ?? "已记录")")
                    .font(.caption2)
                    .foregroundStyle(last.errorMessage != nil ? .red : .secondary)
                    .lineLimit(1)
                }
              }
            }
            .contentShape(Rectangle())
            .onTapGesture { selectedTask = task }
            .swipeActions(edge: .trailing) {
              Button("立即执行") {
                Task {
                  guard await sharing.authorize(client, task: task, agent: task.agent, model: task.model) else { return }
                  await model.runNow(task)
                }
              }.tint(.blue)
              Button("删除", role: .destructive) { Task { await model.delete(task) } }
            }
          }
        }
      }
      .listStyle(.plain)
      .refreshable { await model.refresh() }
    }
  }
}

private struct ScheduledTaskDetailSheet: View {
  private var sharing = ScheduledSharing()
  let client: Client
  let task: ScheduledTaskRecord
  let onChanged: () -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var runs: [ScheduledTaskRunRecord] = []
  @State private var loadingRuns = false
  @State private var editing = false
  @State private var error: String?

  var body: some View {
    sharing.present(page, client: client)
  }

  private var page: some View {
    NavigationStack {
      List {
        Section("任务配置") {
          LabeledContent("执行 Agent", value: scheduledAgentLabel(task.agent))
          LabeledContent("触发周期", value: task.schedule.humanSummary)
          LabeledContent("历史均值耗时", value: scheduledDurationText(task.averageDurationMs))
          LabeledContent("收口模式", value: task.completionMode == "explicit" ? "显式回执" : "混合自动")
          LabeledContent("会话策略", value: task.sessionMode)
          Text(task.prompt)
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
        Section {
          Button("立即执行") {
            Task {
              do {
                guard await sharing.authorize(client, task: task, agent: task.agent, model: task.model) else { return }
                _ = try await ScheduledTasksClient.runNow(client, scheduleId: task.id)
                onChanged()
                await loadRuns()
              } catch { self.error = error.localizedDescription }
            }
          }
          Button(task.enabled ? "暂停任务" : "启用任务") {
            Task {
              do {
                if !task.enabled { guard await sharing.authorize(client, task: task, agent: task.agent, model: task.model) else { return } }
                _ = try await ScheduledTasksClient.setEnabled(client, scheduleId: task.id, enabled: !task.enabled)
                onChanged()
                dismiss()
              } catch { self.error = error.localizedDescription }
            }
          }
          Button("编辑任务") { editing = true }
          Button("删除任务", role: .destructive) {
            Task {
              do {
                try await ScheduledTasksClient.delete(client, scheduleId: task.id)
                onChanged()
                dismiss()
              } catch { self.error = error.localizedDescription }
            }
          }
        }
        if let error {
          Section { Text(error).foregroundStyle(.red).font(.footnote) }
        }
        Section("执行历史 (\(runs.count))") {
          if loadingRuns {
            ProgressView()
          } else if runs.isEmpty {
            Text("暂无执行记录").foregroundStyle(.secondary)
          } else {
            ForEach(runs) { run in
              let st = scheduledStatusText(run.status)
              VStack(alignment: .leading, spacing: 4) {
                HStack {
                  Text(st.0).font(.caption.weight(.semibold)).foregroundStyle(st.1)
                  Spacer()
                  Text("\(formatHHMM(run.startedAt ?? run.scheduledAt)) · \(scheduledDurationText(run.durationMs))")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                }
                if let msg = run.errorMessage ?? run.summary, !msg.isEmpty {
                  Text(msg).font(.caption).foregroundStyle(run.errorMessage != nil ? .red : .secondary)
                }
                if run.status == "running" || run.status == "waiting" || run.status == "idle_unreported" {
                  HStack {
                    Button("标记已完成") {
                      Task {
                        _ = try? await ScheduledTasksClient.reportRun(
                          client, runId: run.runId, status: "succeeded", summary: "已由移动端手动确认完成"
                        )
                        onChanged()
                        await loadRuns()
                      }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    Button("标记失败") {
                      Task {
                        _ = try? await ScheduledTasksClient.reportRun(
                          client, runId: run.runId, status: "failed", summary: "已由移动端手动标记失败"
                        )
                        onChanged()
                        await loadRuns()
                      }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                  }
                }
              }
            }
          }
        }
      }
      .navigationTitle(task.name)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
      }
      .task { await loadRuns() }
      .sheet(isPresented: $editing) {
        ScheduledTaskEditorSheet(client: client, existing: task) {
          onChanged()
          dismiss()
        }
      }
    }
  }

  private func loadRuns() async {
    loadingRuns = true
    defer { loadingRuns = false }
    runs = (try? await ScheduledTasksClient.runs(client, scheduleId: task.id)) ?? []
  }
}

private struct ScheduledTaskEditorSheet: View {
  private var sharing = ScheduledSharing()
  let client: Client
  let existing: ScheduledTaskRecord?
  let onSaved: () -> Void
  @Environment(\.dismiss) private var dismiss

  @State private var name: String
  @State private var agent: String
  @State private var scheduleKind: String
  @State private var cron: String
  @State private var intervalMinutes: Int
  @State private var onceDate: Date
  @State private var sessionMode: String
  @State private var threadId: String
  @State private var completionMode: String
  @State private var idleWarnMinutes: Int
  @State private var timeoutMinutes: Int
  @State private var prompt: String
  @State private var saving = false
  @State private var error: String?

  init(client: Client, existing: ScheduledTaskRecord?, onSaved: @escaping () -> Void) {
    self.client = client
    self.existing = existing
    self.onSaved = onSaved
    _name = State(initialValue: existing?.name ?? "")
    _agent = State(initialValue: existing?.agent ?? "antigravity")
    _scheduleKind = State(initialValue: existing?.schedule.kind == "interval" ? "interval" : (existing?.schedule.kind == "once" ? "once" : "cron"))
    _cron = State(initialValue: existing?.schedule.cron.isEmpty == false ? existing!.schedule.cron : "0 9 * * *")
    _intervalMinutes = State(initialValue: existing?.schedule.intervalMinutes ?? 30)
    _onceDate = State(initialValue: parseISO(existing?.schedule.onceAt) ?? Date().addingTimeInterval(3600))
    _sessionMode = State(initialValue: existing?.sessionMode ?? "new-archive")
    _threadId = State(initialValue: existing?.threadId ?? "")
    _completionMode = State(initialValue: existing?.completionMode ?? "auto")
    _idleWarnMinutes = State(initialValue: existing?.idleWarnMinutes ?? 15)
    _timeoutMinutes = State(initialValue: existing?.timeoutMinutes ?? 60)
    _prompt = State(initialValue: existing?.prompt ?? "")
  }

  var body: some View {
    sharing.present(page, client: client)
  }

  private var page: some View {
    NavigationStack {
      Form {
        Section("基本信息") {
          TextField("任务名称", text: $name)
          Picker("执行 Agent", selection: $agent) {
            Text("Antigravity").tag("antigravity")
            Text("Codex").tag("codex")
            Text("EasyWork").tag("easywork")
          }
        }
        Section(footer: Text("无需设置持续时长：已执行任务按真实耗时绘制，未来任务按近 5 次历史均值或默认槽位展示。")) {
          Picker("触发方式", selection: $scheduleKind) {
            Text("Cron 计划").tag("cron")
            Text("固定间隔").tag("interval")
            Text("单次执行").tag("once")
          }
          if scheduleKind == "cron" {
            TextField("Cron (分 时 日 月 周)", text: $cron)
              .font(.body.monospaced())
              .autocorrectionDisabled()
              .textInputAutocapitalization(.never)
          } else if scheduleKind == "interval" {
            Stepper("每 \(intervalMinutes) 分钟", value: $intervalMinutes, in: 5...1440, step: 5)
          } else {
            DatePicker("执行时间", selection: $onceDate)
          }
        }
        Section("会话与混合收口策略") {
          Picker("会话策略", selection: $sessionMode) {
            Text("新建并完结归档").tag("new-archive")
            Text("新建并保留").tag("new-keep")
            Text("复用指定会话").tag("reuse")
          }
          if sessionMode == "reuse" {
            TextField("目标会话 ID", text: $threadId)
              .font(.body.monospaced())
          }
          Picker("收口模式", selection: $completionMode) {
            Text("混合自动（推荐）").tag("auto")
            Text("显式回执（长/跨机任务）").tag("explicit")
          }
          Stepper("静默提醒：\(idleWarnMinutes) 分钟", value: $idleWarnMinutes, in: 1...240)
          Stepper("最大超时：\(timeoutMinutes) 分钟", value: $timeoutMinutes, in: 5...1440, step: 5)
        }
        Section("提示词内容") {
          TextEditor(text: $prompt)
            .frame(minHeight: 100)
        }
        if let error {
          Section { Text(error).foregroundStyle(.red).font(.footnote) }
        }
      }
      .disabled(saving)
      .navigationTitle(existing == nil ? "新建定时任务" : "编辑定时任务")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button(saving ? "保存中..." : "保存") { Task { await save() } }
            .disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
    }
  }

  private func save() async {
    guard !saving else { return }
    saving = true
    error = nil
    defer { saving = false }
    // Match Host updateTask: changing agent or entering reuse clears model and effort.
    let resetModel = existing.map { $0.agent != agent || ($0.sessionMode != "reuse" && sessionMode == "reuse") } ?? false
    let selectedModel = resetModel ? nil : existing?.model
    guard await sharing.authorize(client, task: existing, agent: agent, model: selectedModel) else { return }
    let schedule: [String: Any]
    if scheduleKind == "interval" {
      schedule = ["kind": "interval", "intervalMinutes": intervalMinutes, "timezone": TimeZone.current.identifier]
    } else if scheduleKind == "once" {
      schedule = ["kind": "once", "onceAt": ISO8601DateFormatter().string(from: onceDate), "timezone": TimeZone.current.identifier]
    } else {
      schedule = ["kind": "cron", "cron": cron.trimmingCharacters(in: .whitespacesAndNewlines), "timezone": TimeZone.current.identifier]
    }
    var payload: [String: Any] = [
      "name": name.trimmingCharacters(in: .whitespacesAndNewlines),
      "agent": agent,
      "schedule": schedule,
      "sessionMode": sessionMode,
      "completionMode": completionMode,
      "idleWarnMinutes": idleWarnMinutes,
      "timeoutMinutes": timeoutMinutes,
      "prompt": prompt.trimmingCharacters(in: .whitespacesAndNewlines),
    ]
    if resetModel {
      payload["model"] = NSNull()
      payload["effort"] = NSNull()
    }
    if sessionMode == "reuse", !threadId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      payload["threadId"] = threadId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    do {
      if let existing {
        _ = try await ScheduledTasksClient.update(client, scheduleId: existing.id, payload: payload)
      } else {
        _ = try await ScheduledTasksClient.create(client, payload: payload)
      }
      onSaved()
      dismiss()
    } catch {
      self.error = error.localizedDescription
    }
  }
}
