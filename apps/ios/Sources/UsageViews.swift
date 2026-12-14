import SwiftUI
import MobileCore

struct UsageMetricViewData: Codable, Identifiable {
  let id: String; let label: String; let bucket: String?; let kind: String; let state: String
  let value: String; let unit: String; let validUntil: String; let observedAt: String
  let resetAt: String?; let expiresAt: String?; let percent: Double?
  let remainingPercent: Double?; let remainingValue: String?
  let entitlement: String?; let note: String?; let debt: Bool?
  struct Applies: Codable { let kind: String; let ids: [String]? }
  struct Combination: Codable { let kind: String }
  let appliesTo: Applies; let combination: Combination
}
struct UsageViewData: Codable {
  struct Source: Codable { let adapterId: String; let scopeRef: String?; let scopeLabel: String?; let planLabel: String? }
  let source: Source?; let balanceDebt: Bool?; let cached: Bool?; let failureReason: String?
  let status: String; let reason: String?; let partial: Bool?; let stale: Bool?
  let snapshotId: String?; let sampledAt: String?; let metrics: [UsageMetricViewData]?
  let ringMetricId: String?
  let ringLabel: String?; let percent: Double?; let balance: String?; let balanceUnit: String?; let extraBalances: Int?
  static let unknown = UsageViewData(source: nil, balanceDebt: nil, cached: nil, failureReason: nil, status: "unavailable", reason: "not-returned", partial: nil, stale: nil, snapshotId: nil, sampledAt: nil, metrics: nil, ringMetricId: nil, ringLabel: nil, percent: nil, balance: nil, balanceUnit: nil, extraBalances: nil)
}

private func usageValue(_ metric: UsageMetricViewData) -> String {
  switch metric.state {
  case "unlimited": return L10n.tr("无限额")
  case "unavailable": return L10n.tr("暂不可用")
  default: return metric.value + (metric.unit.isEmpty ? "" : " " + metric.unit) + (metric.debt == true ? " · " + L10n.tr("欠额") : "")
  }
}
enum UsagePresentation {
  static func remaining(_ metric: UsageMetricViewData) -> String? {
    if metric.state == "unlimited" { return L10n.tr("无限额") }
    if metric.state == "amount", metric.kind == "balance" { return usageValue(metric) }
    if let value = metric.remainingValue { return value + (metric.unit.isEmpty ? "" : " " + metric.unit) }
    guard let percent = metric.remainingPercent, percent.isFinite else { return nil }
    if percent > 0 && percent < 0.01 { return "<0.01%" }
    let formatter = NumberFormatter(); formatter.numberStyle = .decimal
    formatter.maximumFractionDigits = 2
    return (formatter.string(from: NSNumber(value: percent)) ?? "—") + "%"
  }
  static func countdown(_ raw: String, now: Date, compact: Bool = false) -> String {
    guard let seconds = UsageRules.shared.resetSeconds(resetAt: raw, nowMillis: Int64(now.timeIntervalSince1970 * 1000))?.int64Value else { return L10n.tr("暂不可用") }
    guard seconds > 0 else { return L10n.tr("已到重置时间，等待更新") }
    let parts = [(seconds / 86400, L10n.tr("天")), (seconds % 86400 / 3600, L10n.tr("小时")), (seconds % 3600 / 60, L10n.tr("分钟")), (seconds % 60, L10n.tr("秒"))]
    return parts.filter { $0.0 > 0 }.prefix(compact ? 2 : 4).map { "\($0.0) " + $0.1 }.joined(separator: " ")
  }
  static func resetSummary(_ metric: UsageMetricViewData, now: Date) -> String {
    guard let reset = metric.resetAt else { return L10n.tr("重置时间暂不可用") }
    let value = countdown(reset, now: now, compact: true)
    if value == L10n.tr("已到重置时间，等待更新") || value == L10n.tr("暂不可用") { return value }
    return L10n.tr("\(value)后重置")
  }
  static func windowSummary(_ metric: UsageMetricViewData, now: Date) -> String {
    resetSummary(metric, now: now) + " · " + L10n.tr("剩余\(remaining(metric) ?? L10n.tr("暂不可用"))")
  }
}
struct UsageRing: View {
  let percent: Double?
  var body: some View {
    ZStack {
      Circle().stroke(Color.secondary.opacity(0.15), lineWidth: 3)
      if let percent { Circle().trim(from: 0, to: min(1, max(0, percent / 100))).stroke(Color.accentColor, style: StrokeStyle(lineWidth: 3, lineCap: .round)).rotationEffect(.degrees(-90)) }
      Text(percent.map { "\(Int(min(100, max(0, $0)).rounded(.down)))%" } ?? "—").font(.system(size: 10, weight: .medium)).monospacedDigit().minimumScaleFactor(0.6).lineLimit(1)
    }.frame(width: 34, height: 34).accessibilityHidden(true)
  }
}
struct ClientUsageSummary: View {
  @State private var visible = false
  @Environment(\.scenePhase) private var scenePhase
  let client: Client; let target: AgentRuntimeTarget
  var active = true
  @ObservedObject private var usage = UsageStore.shared
  var body: some View {
    let data = usage.value(client, target: target)
    let cached = usage.cached(client, target: target)
    let limits = (data.metrics ?? []).filter { $0.kind == "window-limit" && $0.state != "unlimited" }
    Group {
      if limits.isEmpty {
        Text(summary(data, limits: limits, cached: cached, now: .now))
      } else {
        TimelineView(.periodic(from: .now, by: 1)) { context in
          Text(summary(data, limits: limits, cached: cached, now: context.date))
        }.accessibilityIdentifier("client-usage-windows-" + client.id)
      }
    }.lineLimit(1).minimumScaleFactor(0.8)
      .onAppear { visible = true }.onDisappear { visible = false }
      .task(id: "\(usage.identity(client, target: target)):\(scenePhase):\(visible):\(active)") { if active && visible && scenePhase == .active { await usage.poll(client, target: target) } }
  }

  private func summary(_ data: UsageViewData, limits: [UsageMetricViewData], cached: Bool, now: Date) -> String {
    var parts: [String] = []
    if let balance = data.balance {
      let extra = data.extraBalances ?? 0
      parts.append(balance + " " + (data.balanceUnit ?? "") + (extra > 0 ? " +\(extra)" : "") +
        (data.balanceDebt == true ? " · " + L10n.tr("欠额") : ""))
    }
    parts += limits.map { metric in
      (limits.count > 1 ? metric.label + " " : "") + UsagePresentation.windowSummary(metric, now: now)
    }
    parts += (data.metrics ?? []).filter { $0.kind == "capacity-limit" }.map {
      $0.label + " " + usageValue($0)
    }
    if data.status != "ok" { parts.append(L10n.tr("暂未提供额度")) }
    if cached { parts.append(L10n.tr("缓存额度")) }
    else if data.partial == true { parts.append(L10n.tr("部分额度暂不可用")) }
    return parts.joined(separator: " · ")
  }
}
struct UsageFooterButton: View {
  let client: Client; let target: AgentRuntimeTarget; let active: Bool; let action: () -> Void
  @ObservedObject private var usage = UsageStore.shared
  @Environment(\.scenePhase) private var scenePhase
  var body: some View {
    let data = usage.value(client, target: target)
    let cached = usage.cached(client, target: target)
    let window = (data.metrics ?? []).first { $0.id == data.ringMetricId && $0.kind == "window-limit" }
    Button(action: action) {
      HStack(spacing: 8) {
        if window != nil, let percent = data.percent {
          UsageRing(percent: percent).accessibilityIdentifier("usage-remaining-ring")
        }
        if let balance = data.balance {
          VStack(alignment: .trailing, spacing: 1) {
            Text(balance + (data.balanceDebt == true ? " · " + L10n.tr("欠额") : "")).font(.system(size: 12, weight: .medium)).monospacedDigit()
            Text((data.balanceUnit ?? "") + ((data.extraBalances ?? 0) > 0 ? " +\(data.extraBalances!)" : "") + (cached ? " · " + L10n.tr("缓存") : ""))
              .font(.system(size: 10)).foregroundStyle(.secondary)
          }.lineLimit(1).minimumScaleFactor(0.7)
        } else if cached { Text(L10n.tr("缓存")).font(.caption2).foregroundStyle(.secondary) }
        else if window == nil { Text(L10n.tr("当前客户端额度")).font(.caption2).foregroundStyle(.secondary) }
      }.frame(minHeight: 44).contentShape(Rectangle())
    }.accessibilityIdentifier("current-client-usage")
      .accessibilityLabel(([L10n.tr("当前客户端额度")] + [window.flatMap { UsagePresentation.remaining($0) }.map { L10n.tr("剩余\($0)") }, data.balance.map { $0 + " " + (data.balanceUnit ?? "") + (data.balanceDebt == true ? " · " + L10n.tr("欠额") : "") }, cached ? L10n.tr("缓存额度") : nil, data.partial == true ? L10n.tr("部分额度暂不可用") : nil, window == nil && data.balance == nil ? L10n.tr("暂不可用") : nil].compactMap { $0 }).joined(separator: "，"))
      .task(id: "\(usage.identity(client, target: target)):\(scenePhase):\(active)") { if active && scenePhase == .active { await usage.poll(client, target: target) } }
  }
}
struct UsageDetailsView: View {
  @Environment(\.scenePhase) private var scenePhase
  let client: Client; let target: AgentRuntimeTarget
  var active = true
  @ObservedObject private var usage = UsageStore.shared
  @Environment(\.dismiss) private var dismiss
  var body: some View {
    let data = usage.value(client, target: target)
    let metrics = data.metrics ?? []
    let limitCount = metrics.filter { $0.kind == "window-limit" || $0.kind == "capacity-limit" }.count
    let balanceCount = metrics.filter { $0.kind == "balance" }.count
    NavigationStack {
      List {
        if usage.cached(client, target: target) || data.partial == true {
          Section {
            if usage.cached(client, target: target) { Label(L10n.tr("缓存额度"), systemImage: "clock") }
            if data.partial == true { Text(L10n.tr("部分额度暂不可用")) }
          }
        }
        ForEach(metrics) { metric in
          Section {
            if metric.kind != "extension", (metric.kind == "balance" ? balanceCount : limitCount) > 1 {
              Text(metric.label).font(.caption).foregroundStyle(.secondary)
            }
            if metric.kind == "window-limit" {
              if let reset = metric.resetAt {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                  LabeledContent(L10n.tr("距离下次重置"), value: UsagePresentation.countdown(reset, now: context.date))
                    .monospacedDigit().accessibilityIdentifier("usage-reset-countdown-" + metric.id)
                }
              } else { Text(L10n.tr("重置时间暂不可用")).font(.caption).foregroundStyle(.secondary) }
            }
            if metric.kind == "extension" { LabeledContent(metric.label, value: usageValue(metric)).textSelection(.enabled) }
            else {
              LabeledContent(L10n.tr("剩余额度"), value: UsagePresentation.remaining(metric) ?? L10n.tr("暂不可用"))
                .textSelection(.enabled).accessibilityIdentifier("usage-remaining-" + metric.id)
            }
          }
        }
        if data.status != "ok" { Text(L10n.tr("暂未提供额度")); if let reason = data.reason { Text(usageReasonText(reason)).font(.caption).foregroundStyle(.secondary) }; if let failure = data.failureReason, failure != data.reason { Text(usageReasonText(failure)).font(.caption).foregroundStyle(.secondary) } }
      }.accessibilityIdentifier("usage-details-content")
        .navigationTitle(L10n.tr("当前客户端额度"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L10n.tr("完成")) { dismiss() } } }
        .refreshable { if active && scenePhase == .active { await usage.refresh(client, target: target, force: true) } }
        .task(id: "\(usage.identity(client, target: target)):\(scenePhase):\(active)") { if active && scenePhase == .active { await usage.poll(client, target: target) } }
    }.presentationDetents([.medium, .large])
  }
}

private struct UsageMetricSection: View {
  let metric: UsageMetricViewData
  var body: some View {
    Section(metric.bucket ?? metric.label) {
      LabeledContent(metric.label, value: usageValue(metric)).textSelection(.enabled)
      if metric.state == "unavailable" { Text(usageReasonText(metric.value)).font(.caption) }
      if metric.kind == "window-limit" || metric.kind == "capacity-limit" { Text(L10n.tr("百分比为已用用量，各窗口单独计算")).font(.caption).foregroundStyle(.secondary) }
      Text(L10n.tr("适用范围") + "：" + (metric.appliesTo.kind == "all" ? L10n.tr("所有模型和功能") : (metric.appliesTo.ids ?? []).joined(separator: " · "))).font(.caption)
      Text(L10n.tr(metric.combination.kind == "all-of" ? "全部限制同时生效" : metric.combination.kind == "any-of" ? "任一限制可用" : "按服务端规则")).font(.caption).foregroundStyle(.secondary)
      Text(L10n.tr("观察时间") + "：" + metric.observedAt).font(.caption).foregroundStyle(.secondary)
      if let note = metric.note { Text(note).font(.caption) }
      if let reset = metric.resetAt { Text(L10n.tr("重置时间") + "：" + reset).font(.caption) }
      if let expiry = metric.expiresAt { Text(L10n.tr("到期时间") + "：" + expiry).font(.caption) }
      if metric.entitlement == "unlimited" { Text(L10n.tr("无限额")) }
    }
  }
}

private func usageReasonText(_ reason: String) -> String {
  let key: String = UsageReadRules.shared.reasonKey(reason: reason)
  return L10n.tr(LocalizedText(stringLiteral: key))
}
