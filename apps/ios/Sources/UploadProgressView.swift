import SwiftUI
import MobileCore

struct UploadProgressView: View {
  let job: UploadJob
  private var legacy: Bool { UploadPolicy.shared.isLegacyPhase(phase: job.phase) }
  private var title: String {
    switch job.phase {
    case "preparing": return L10n.tr("正在准备文件…")
    case "queued": return L10n.tr("排队等待上传")
    case "paused": return L10n.tr("已暂停")
    case "waiting": return L10n.tr("等待网络恢复")
    case "reconciling": return L10n.tr("正在核对上传进度…")
    case "verifying": return L10n.tr("正在校验文件…")
    case "completed": return L10n.tr("上传完成")
    case "cancelled": return L10n.tr("上传已取消")
    case "cancel-pending": return L10n.tr("正在确认取消结果…")
    case "failed": return L10n.tr("上传中断，进度已保留")
    case "legacy": return L10n.tr("正在上传（不支持续传）")
    case "legacy-verifying": return L10n.tr("文件已发送，正在等待电脑确认…")
    default: return L10n.tr("正在上传…")
    }
  }
  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { _ in content }
  }
  private var content: some View {
    VStack(alignment: .leading, spacing: 7) {
      HStack {
        Text(job.manifest.name).lineLimit(1); Spacer(); Text(title)
        Text("\(UploadPolicy.shared.progressPercent(committedBytes: Int64(legacy ? job.sentBytes : job.committedBytes), totalBytes: Int64(job.manifest.sizeBytes)))%").monospacedDigit()
      }.font(.caption)
      ProgressView(value: Double(legacy ? job.sentBytes : job.committedBytes), total: Double(max(1, job.manifest.sizeBytes)))
      HStack {
        Text("\(ByteCountFormatter.string(fromByteCount: Int64(legacy ? job.sentBytes : job.committedBytes), countStyle: .file)) / \(ByteCountFormatter.string(fromByteCount: Int64(job.manifest.sizeBytes), countStyle: .file))")
        Spacer()
        if ["uploading", "legacy"].contains(job.phase), job.bytesPerSecond > 0, ProcessInfo.processInfo.systemUptime - job.sampledAt < 3,
          let eta = UploadPolicy.shared.etaSeconds(committedBytes: Int64(job.committedBytes), totalBytes: Int64(job.manifest.sizeBytes), bytesPerSecond: job.bytesPerSecond)?.int64Value {
          Text(ByteCountFormatter.string(fromByteCount: Int64(job.bytesPerSecond), countStyle: .file) + "/s")
          Text(L10n.tr("剩余约 \(eta) 秒"))
        } else if job.phase == "uploading" { Text(L10n.tr("正在等待传输进展…")) }
      }.font(.caption2).monospacedDigit().foregroundStyle(.secondary)
      if let error = job.error, !error.isEmpty, ["failed", "paused", "waiting"].contains(job.phase) {
        Text(UploadFailurePresentation.text(error)).font(.caption2).foregroundStyle(.red)
          .accessibilityIdentifier("upload-error-" + job.id)
      }
      if legacy { Text(L10n.tr("此电脑版本不支持断点续传，中断后需重新上传")).font(.caption2).foregroundStyle(.secondary) }
      if !["completed", "cancelled", "verifying"].contains(job.phase) && !legacy {
        HStack {
          Button {
            if UploadPolicy.shared.isResumableControlPhase(phase: job.phase) { UploadCenter.shared.resume(job.id) } else { UploadCenter.shared.pause(job.id) }
          } label: {
            Text(job.phase == "cancel-pending" ? L10n.tr("查询结果") : (UploadPolicy.shared.isResumableControlPhase(phase: job.phase) ? L10n.tr("继续上传") : L10n.tr("暂停")))
              .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
          }.accessibilityIdentifier("upload-pause-resume-\(job.id)")
          if job.phase != "cancel-pending" {
            Button { UploadCenter.shared.cancel(job.id) } label: {
              Text(job.client.agentConnection == nil ? L10n.tr("取消上传") : L10n.tr("停止上传"))
                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }.accessibilityIdentifier("upload-cancel-\(job.id)")
          }
        }.font(.caption).buttonStyle(.borderless)
        Text(L10n.tr("取消结果以电脑回执为准；消息和原附件保留。")).font(.caption2).foregroundStyle(.secondary)
      }
    }.accessibilityElement(children: .contain).accessibilityIdentifier("upload-progress-\(job.id)")
  }
}
