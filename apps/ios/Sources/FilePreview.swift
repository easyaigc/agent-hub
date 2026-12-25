import SwiftUI
import QuickLook
import WebKit
import CryptoKit
import ImageIO
import MobileCore
import FilePreviewKit

struct FileDownloadProgressView: View {
  let progress: FileDownloadProgress
  private func size(_ bytes: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
  }
  private var title: String {
    switch progress.phase {
    case .preparing: return L10n.tr("正在准备文件…")
    case .downloading: return L10n.tr("正在下载…")
    case .verifying: return L10n.tr("正在校验文件…")
    case .cached: return L10n.tr("正在打开缓存文件…")
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack {
        Text(title).accessibilityIdentifier("file-download-phase")
        Spacer(minLength: 8)
        if let fraction = progress.fraction {
          Text(fraction, format: .percent.precision(.fractionLength(0)))
            .monospacedDigit().accessibilityIdentifier("file-download-percent")
        }
      }
      if progress.phase != .preparing {
        ProgressView(value: progress.fraction).accessibilityLabel(L10n.tr("下载进度"))
          .accessibilityIdentifier("file-download-progress")
        ViewThatFits(in: .horizontal) {
          HStack { counts; Spacer(minLength: 8); speed }
          VStack(alignment: .leading, spacing: 3) { counts; speed }
        }.font(.caption2).monospacedDigit()
      }
    }.font(.caption).foregroundStyle(Palette.secondary)
      .accessibilityElement(children: .contain)
  }
  private var counts: some View {
    Text(size(progress.receivedBytes) + " / " + size(progress.totalBytes))
      .accessibilityIdentifier("file-download-bytes")
  }
  private var speed: some View {
    TimelineView(.periodic(from: .now, by: 0.5)) { _ in
      let value = size(Int64(progress.speed(at: ProcessInfo.processInfo.systemUptime))) + "/s"
      Text(value)
        .accessibilityLabel(L10n.tr("下载速度") + " " + value)
        .accessibilityIdentifier("file-download-speed")
    }
  }
}

/// An immutable downloaded snapshot. Renderers receive no credentials or transport.
struct FilePreviewItem: Identifiable {
  let url: URL
  let name: String
  let mediaType: String
  let scopeKey: String
  let file: RemoteAttachment
  let client: Client
  var initialAnchor: String? = nil
  var id: String { scopeKey + "\n" + url.absoluteString }

  init(url: URL, file: RemoteAttachment, client: Client) {
    self.file = file; self.client = client
    self.url = url; name = file.name; mediaType = file.mediaType
    let target = client.readingTarget ?? client.agentConnection?.target
    let machine = target.map { SharedMobileRules.machineReadingKey($0, threadId: file.threadId) }
      ?? client.id + ":" + (client.readingScopeId ?? "") + ":" + file.threadId
    scopeKey = machine + "\n" + file.readingResourceIdentity
  }
}

struct FilePreviewCapabilities {
  let source: Bool
  let outline: Bool
  let search: Bool
}

/// Register new renderers here; file access and presentation remain independent.
enum FilePreviewRegistry {
  struct Renderer {
    let id: String
    let capabilities: FilePreviewCapabilities
    let load: @Sendable (URL, Int) throws -> PreviewDocument
  }
  static let renderers = [Renderer(id: "markdown",
    capabilities: .init(source: true, outline: true, search: true),
    load: { try PreviewDocument.load($0, maximumBytes: $1) })]
  static func renderer(_ item: FilePreviewItem) -> Renderer? {
    let id = FilePreviewRules.shared.renderer(fileName: item.name, mediaType: item.mediaType)
    return renderers.first { $0.id == id }
  }
}

extension View {
  func filePreview(_ selection: Binding<FilePreviewItem?>, onDismiss: (() -> Void)? = nil) -> some View {
    sheet(item: Binding(get: {
      selection.wrappedValue.flatMap { FilePreviewRegistry.renderer($0) != nil || VisualizationPreview.accepts($0) ? $0 : nil }
    }, set: { selection.wrappedValue = $0 }), onDismiss: onDismiss) { item in
      if VisualizationPreview.accepts(item) { VisualizationFilePreview(item: item).id(item.id) }
      else if let renderer = FilePreviewRegistry.renderer(item) { DocumentFilePreview(item: item, renderer: renderer).id(item.id) }
    }.quickLookPreview(Binding(get: {
      selection.wrappedValue.flatMap { FilePreviewRegistry.renderer($0) == nil && !VisualizationPreview.accepts($0) ? $0.url : nil }
    }, set: { if $0 == nil { selection.wrappedValue = nil; onDismiss?() } }))
  }
}

@MainActor private final class FilePreviewPositions {
  static let shared = FilePreviewPositions()
  // Bounded process-local reading positions; never content, credentials or permissions.
  private struct Position { var block: Int?; var offset: CGFloat? }
  private var values: [String: Position] = [:]
  private var order: [String] = []
  func get(_ key: String) -> Int? { values[key]?.block }
  func offset(_ key: String) -> CGFloat? { values[key]?.offset }
  private func insert(_ key: String) {
    guard values[key] == nil else { return }
    order.append(key); values[key] = Position()
    if order.count > 128 { values.removeValue(forKey: order.removeFirst()) }
  }
  func set(_ value: Int?, key: String) {
    guard let value else { return }
    insert(key); values[key]?.block = value
  }
  func setOffset(_ value: CGFloat, key: String) {
    insert(key); values[key]?.offset = max(0, value)
  }
}

private struct DocumentFilePreview: View {
  @Environment(\.mediaPlayback) private var mediaPlayback
  let item: FilePreviewItem
  let renderer: FilePreviewRegistry.Renderer
  @Environment(\.dismiss) private var dismiss
  @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
  @State private var document: PreviewDocument?
  @State private var failure: String?
  @State private var source = false
  @State private var outline = false
  @State private var searching = false
  @State private var query = ""
  @State private var matches: [Int] = []
  @State private var hit = 0
  @State private var position: Int?
  @State private var sourceOffset: CGFloat = 0
  @State private var jump: Int?
  @State private var share: PreparedFileShare?
  @State private var systemURL: URL?
  @State private var linkError: String?
  @State private var webURL: PreviewWebLink?
  @State private var linkedFile: FilePreviewItem?
  @State private var imagePreview: ResourceImagePreviewItem?
  @State private var pendingLink: URL?
  @State private var linkDownloadProgress = FileDownloadProgress()
  @State private var linkDownloadOwner: UUID?
  @State private var selectedLink: URL?
  @State private var imageThumbnails: [String: UIImage] = [:]
  @State private var imageFiles: [String: (url: URL, file: RemoteAttachment)] = [:]
  @State private var imagePreloadAttempted: Set<String> = []
  @State private var imagePreloadTasks: [String: Task<Void, Never>] = [:]
  @State private var imagePreloadGate = MediaPreloadGate()
  @FocusState private var searchFocused: Bool

  private var positionKey: String { item.scopeKey + ":" + (document?.digest ?? "") }

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        if let document {
          if renderer.capabilities.source { Picker(L10n.tr("显示方式"), selection: $source) {
            Text(L10n.tr("预览")).tag(false)
            Text(L10n.tr("源码")).tag(true)
          }.pickerStyle(.segmented).padding(.horizontal).padding(.vertical, 8)
            .accessibilityIdentifier("file-preview-mode") }
          if searching { searchBar }
          Divider()
          if source {
            HStack {
              Text(L10n.tr("原始文本")).font(.caption).foregroundStyle(Palette.secondary)
              Spacer()
              Button(L10n.tr("复制源码")) { UIPasteboard.general.string = document.source }
                .accessibilityIdentifier("file-preview-copy-source")
            }.padding(.horizontal).padding(.top, 8)
            SourcePreviewText(text: document.source, offset: $sourceOffset)
              .accessibilityIdentifier("file-preview-source")
          } else { reader(document) }
        } else if let failure {
          ContentUnavailableView {
            Label(L10n.tr("暂时无法排版此文件"), systemImage: "doc.text")
          } description: { Text(failure) } actions: {
            Button(L10n.tr("使用系统预览")) { systemURL = item.url }
            Button(L10n.tr("保存或分享文件")) { share = PreparedFileShare(url: item.url) }
          }.accessibilityIdentifier("file-preview-error")
        } else { ProgressView(L10n.tr("正在准备预览…")).frame(maxWidth: .infinity, maxHeight: .infinity) }
      }
      .background(Palette.background)
      .navigationTitle(item.name).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button(L10n.tr("完成")) { dismiss() }.accessibilityIdentifier("file-preview-close")
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
          if document != nil {
            if renderer.capabilities.search { Button { searching.toggle() } label: { Image(systemName: "magnifyingglass") }
              .accessibilityLabel(L10n.tr("搜索文件")).accessibilityIdentifier("file-preview-search")
            }
            if renderer.capabilities.outline { Button { outline = true } label: { Image(systemName: "list.bullet") }
              .disabled(document?.headings.isEmpty != false)
              .accessibilityLabel(L10n.tr("目录")).accessibilityIdentifier("file-preview-outline") }
          }
          Button { share = PreparedFileShare(url: item.url) } label: { Image(systemName: "square.and.arrow.up") }
            .accessibilityLabel(L10n.tr("保存或分享文件"))
        }
      }
      .sheet(isPresented: $outline) {
        NavigationStack {
          List(document?.headings ?? []) { heading in
            Button { source = false; jump = heading.id; outline = false } label: {
              Text(heading.text).padding(.leading, CGFloat(max(0, heading.indent) * 10))
            }.accessibilityIdentifier("file-preview-heading-\(heading.id)")
          }.navigationTitle(L10n.tr("目录"))
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button(L10n.tr("完成")) { outline = false } } }
        }.presentationDetents([.medium, .large])
      }
      .sheet(item: $share) { FileShareSheet(url: $0.url) }
      .sheet(item: $webURL) { MessageWebPreview(url: $0.url) }
      .filePreview($linkedFile)
      .fullScreenCover(item: $imagePreview) { ResourceImagePreview(item: $0) }
      .overlay(alignment: .bottom) {
        if pendingLink != nil {
          HStack(spacing: 12) {
            FileDownloadProgressView(progress: linkDownloadProgress)
              .frame(maxWidth: .infinity)
            Button(L10n.tr("取消")) { linkDownloadOwner = nil; pendingLink = nil }
              .accessibilityIdentifier("file-preview-link-cancel")
          }.padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
            .padding().accessibilityIdentifier("file-preview-link-loading")
        }
      }
      .task(id: pendingLink) {
        guard let url = pendingLink, let document else { return }
        let owner = UUID()
        linkDownloadOwner = owner
        defer {
          if linkDownloadOwner == owner {
            linkDownloadOwner = nil
            if !Task.isCancelled, pendingLink == url { pendingLink = nil }
          }
        }
        do {
          if let cached = imageFiles[url.absoluteString] ?? imageFiles[selectedLink?.absoluteString ?? ""],
            await presentDocumentImageIfSupported(local: cached.url, file: cached.file) {
            return
          }
          let service = try AgentClients.resolve(item.client)
          let file = try await service.resolveDocumentFile(item.client, file: item.file, reference: url.absoluteString, sourceSha256: document.digest)
          try Task.checkCancellation()
          if MediaPlaybackFormat.accepts(name: file.name, type: file.mediaType), let mediaPlayback {
            mediaPlayback.open(client: item.client, file: file); return
          }
          let local = try await service.download(item.client, file: file, progress: { value in
            Task { @MainActor in
              guard linkDownloadOwner == owner, pendingLink == url,
                value.sampledAt >= linkDownloadProgress.sampledAt else { return }
              linkDownloadProgress = value
            }
          })
          try Task.checkCancellation()
          guard linkDownloadOwner == owner, pendingLink == url else { return }
          if file.mediaType.hasPrefix("image/") {
            rememberDocumentImage(key: url.absoluteString, local: local, file: file)
            if await presentDocumentImageIfSupported(local: local, file: file) { return }
          }
          var next = FilePreviewItem(url: local, file: file, client: item.client)
          next.initialAnchor = url.fragment?.removingPercentEncoding
          linkedFile = next
        } catch {
          if !Task.isCancelled, linkDownloadOwner == owner, pendingLink == url {
            linkError = error.localizedDescription
          }
        }
      }
      .onDisappear {
        linkDownloadOwner = nil; pendingLink = nil
        for task in imagePreloadTasks.values { task.cancel() }
        imagePreloadTasks = [:]
      }
      .quickLookPreview($systemURL)
      .alert(L10n.tr("无法打开链接"), isPresented: Binding(get: { linkError != nil }, set: { if !$0 { linkError = nil } })) {
        if let selectedLink {
          Button(L10n.tr("复制链接")) { UIPasteboard.general.string = selectedLink.absoluteString }
        }
        Button(L10n.tr("好"), role: .cancel) { linkError = nil }
      } message: { Text(linkError ?? "") }
      .environment(\.openURL, OpenURLAction { url in openLink(url); return .handled })
      .task(id: item.id) {
        for task in imagePreloadTasks.values { task.cancel() }
        imagePreloadTasks = [:]; imagePreloadAttempted = []; imageThumbnails = [:]; imageFiles = [:]; imagePreloadGate = MediaPreloadGate()
        document = nil; failure = nil
        let url = item.url
        let load = renderer.load
        let maximum = Int(FilePreviewRules.shared.maximumMarkdownBytes)
        let task = Task.detached(priority: .userInitiated) {
          try load(url, maximum)
        }
        do {
          let value = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
          try Task.checkCancellation()
          document = value
          position = FilePreviewPositions.shared.get(item.scopeKey + ":" + value.digest)
          if let anchor = item.initialAnchor {
            jump = value.headings.first(where: { $0.anchor == anchor })?.id
          }
        } catch {
          guard !Task.isCancelled else { return }
          switch error {
          case PreviewError.tooLarge: failure = L10n.tr("文件较大，请使用系统预览或保存原文件。")
          case PreviewError.encoding: failure = L10n.tr("暂不支持此文件的文本编码，请使用系统预览或保存原文件。")
          case PreviewError.complexity: failure = L10n.tr("文档结构较复杂，请使用系统预览或保存原文件。")
          default: failure = error.localizedDescription
          }
        }
      }
      .onChange(of: position) { _, value in
        guard document != nil, !source else { return }
        FilePreviewPositions.shared.set(value, key: positionKey)
      }
      .onChange(of: searching) { _, value in if !value { query = "" } }
      .task(id: query) {
        let input = query
        guard !input.isEmpty, let document else { matches = []; return }
        try? await Task.sleep(for: .milliseconds(120))
        guard !Task.isCancelled else { return }
        let values = await Task.detached {
          document.blocks.filter { $0.text.localizedCaseInsensitiveContains(input) }.map(\.id)
        }.value
        guard !Task.isCancelled, input == query else { return }
        matches = values; hit = 0
        if !values.isEmpty { source = false; jump = values.first }
      }
    }.accessibilityIdentifier("file-preview-screen")
  }

  private var searchBar: some View {
    HStack {
      TextField(L10n.tr("搜索文件"), text: $query).textFieldStyle(.roundedBorder)
        .focused($searchFocused).submitLabel(.search).onSubmit { searchFocused = false }
        .autocorrectionDisabled().accessibilityIdentifier("file-preview-query")
      Text(query.isEmpty ? "" : "\(matches.isEmpty ? 0 : hit + 1)/\(matches.count)").font(.caption).monospacedDigit()
        .accessibilityIdentifier("file-preview-match-count")
      Button { goToMatch(-1) } label: { Image(systemName: "chevron.up") }
        .disabled(matches.isEmpty).accessibilityLabel(L10n.tr("上一个结果"))
      Button { goToMatch(1) } label: { Image(systemName: "chevron.down") }
        .disabled(matches.isEmpty).accessibilityLabel(L10n.tr("下一个结果"))
    }.padding(.horizontal).padding(.bottom, 8)
  }

  private func goToMatch(_ step: Int) {
    let values = matches
    guard !values.isEmpty else { return }
    hit = (hit + step + values.count) % values.count
    jump = values[hit]
  }

  private func reader(_ document: PreviewDocument) -> some View {
    ScrollViewReader { proxy in
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 16) {
          ForEach(document.blocks) { block in
            PreviewBlockView(
              block: block,
              highlighted: matches.contains(block.id),
              thumbnails: imageThumbnails,
              onAppearImage: { destination, url in preloadDocumentImage(destination: destination, url: url, document: document) },
              openLink: openLink
            )
              .padding(.leading, CGFloat(min(block.indent, 6) * 12))
              .frame(maxWidth: .infinity, alignment: .leading).id(block.id)
          }
        }.scrollTargetLayout().padding(16)
          .background {
            PreviewScrollObserver(key: positionKey, saved: FilePreviewPositions.shared.offset(positionKey)) { value in
              FilePreviewPositions.shared.setOffset(value, key: positionKey)
            }
          }
      }.scrollPosition(id: $position, anchor: .top)
        .accessibilityIdentifier("file-preview-content")
        .onAppear {
          if let value = jump { proxy.scrollTo(value, anchor: .top); jump = nil }
        }
        .onChange(of: jump) { _, value in
          guard let value else { return }
          if source { source = false }
          proxy.scrollTo(value, anchor: .top)
          jump = nil
        }
    }
  }

  private func openLink(_ url: URL) {
    guard pendingLink == nil else { return }
    selectedLink = url
    let kind = FilePreviewRules.shared.linkKind(reference: url.absoluteString)
    if kind == "anchor" {
      let anchor = String(url.absoluteString.dropFirst()).removingPercentEncoding ?? ""
      if let block = document?.headings.first(where: { $0.anchor == anchor }) { jump = block.id }
      else { linkError = L10n.tr("文档中没有找到此章节。") }
    } else if kind == "web", case .web = MessageLinkDestination.resolve(url) {
      webURL = PreviewWebLink(url: url)
    } else if kind == "external" {
      UIApplication.shared.open(url)
    } else if case .computerFile = MessageLinkDestination.resolve(url) {
      linkDownloadProgress = FileDownloadProgress()
      pendingLink = url
    } else {
      linkError = L10n.tr("此引用尚未由电脑提供为可访问资源，可在源码中查看原链接。")
    }
  }

  private func presentDocumentImageIfSupported(local: URL, file: RemoteAttachment) async -> Bool {
    guard file.mediaType.hasPrefix("image/") else { return false }
    guard let snapshot = try? await Task.detached(priority: .userInitiated, operation: {
      try VerifiedResourceExport(file: file, url: local).validatedSnapshot()
    }).value,
    let decoded = try? await Task.detached(priority: .userInitiated, operation: {
      try ResourceImageDecoder.load(snapshot)
    }).value else { return false }
    guard !Task.isCancelled else { return true }
    imagePreview = ResourceImagePreviewItem(file: file, url: snapshot, image: decoded)
    return true
  }

  private func rememberDocumentImage(key: String, local: URL, file: RemoteAttachment) {
    if imageFiles.count >= 16 { imageFiles = [:] }
    imageFiles[key] = (local, file)
    Task { @MainActor in
      let decoded = await Task.detached(priority: .utility) { () -> UIImage? in
        guard let source = CGImageSourceCreateWithURL(local as CFURL, nil),
          let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 640,
          ] as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
      }.value
      guard !Task.isCancelled, let decoded, document?.digest == file.sha256 || imageFiles[key]?.file.sha256 == file.sha256 else { return }
      if imageThumbnails.count >= 16 { imageThumbnails = [:] }
      imageThumbnails[key] = decoded
    }
  }

  private func preloadDocumentImage(destination: String, url: URL, document currentDoc: PreviewDocument) {
    let key = url.absoluteString
    guard imageThumbnails[key] == nil, imageThumbnails[destination] == nil,
      imagePreloadTasks[key] == nil else { return }
    let kind = FilePreviewRules.shared.linkKind(reference: key)
    guard kind != "anchor", kind != "web", kind != "external",
      case .computerFile = MessageLinkDestination.resolve(url) else { return }
    let ext = url.pathExtension.lowercased()
    guard !["mp4", "m4v", "mov", "webm", "mkv", "mp3", "m4a", "wav", "aac", "flac", "ogg"].contains(ext),
      imagePreloadAttempted.insert(key).inserted else { return }
    let expectedItemId = item.id
    let gate = imagePreloadGate
    imagePreloadTasks[key] = Task { @MainActor in
      defer { imagePreloadTasks.removeValue(forKey: key) }
      await gate.withSlot {
        guard !Task.isCancelled, item.id == expectedItemId else { return }
        guard let service = try? AgentClients.resolve(item.client),
          let file = try? await service.resolveDocumentFile(item.client, file: item.file, reference: key, sourceSha256: currentDoc.digest),
          !Task.isCancelled, item.id == expectedItemId,
          file.mediaType.hasPrefix("image/"), file.sizeBytes <= 20 * 1024 * 1024,
          let local = try? await service.download(item.client, file: file, progress: nil),
          !Task.isCancelled, item.id == expectedItemId else { return }
        rememberDocumentImage(key: key, local: local, file: file)
        if destination != key { imageFiles[destination] = (local, file) }
      }
    }
  }
}

/// Record the native offset without publishing per-frame SwiftUI state. A block
/// anchor alone cannot restore a location inside a long table or code block.
private struct PreviewScrollObserver: UIViewRepresentable {
  let key: String
  let saved: CGFloat?
  let record: @MainActor (CGFloat) -> Void
  func makeUIView(context: Context) -> Probe { Probe() }
  func updateUIView(_ view: Probe, context: Context) {
    view.record = record
    if view.key != key { view.key = key; view.pending = saved }
    view.attach()
  }
  static func dismantleUIView(_ view: Probe, coordinator: ()) { view.detach() }

  @MainActor final class Probe: UIView {
    var key = ""
    var pending: CGFloat?
    var record: @MainActor (CGFloat) -> Void = { _ in }
    private weak var scroll: UIScrollView?
    private var offsetObservation: NSKeyValueObservation?
    private var sizeObservation: NSKeyValueObservation?
    private var deadline: TimeInterval = 0
    private var earliestRestore: TimeInterval = 0
    private var scheduled = false
    override init(frame: CGRect) {
      super.init(frame: frame); isUserInteractionEnabled = false
      isAccessibilityElement = false; accessibilityElementsHidden = true
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    override func didMoveToWindow() {
      super.didMoveToWindow()
      if window == nil { detach() }
      else { DispatchQueue.main.async { [weak self] in self?.attach() } }
    }
    func attach() {
      guard window != nil else { return }
      var ancestor = superview
      while let view = ancestor, !(view is UIScrollView) { ancestor = view.superview }
      guard let found = ancestor as? UIScrollView, found !== scroll else { return }
      detach(); scroll = found; deadline = ProcessInfo.processInfo.systemUptime + 1
      earliestRestore = ProcessInfo.processInfo.systemUptime + 0.15
      offsetObservation = found.observe(\.contentOffset) { [weak self] value, _ in
        MainActor.assumeIsolated { if let self, self.pending == nil { self.record(value.contentOffset.y) } }
      }
      sizeObservation = found.observe(\.contentSize) { [weak self] _, _ in
        MainActor.assumeIsolated { self?.scheduleRestore() }
      }
      scheduleRestore()
    }
    private func restore() {
      guard let scroll else { return }
      guard let pending else { record(scroll.contentOffset.y); return }
      let maximum = max(0, scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height)
      if scroll.isDragging || scroll.isTracking {
        self.pending = nil; record(scroll.contentOffset.y); return
      }
      if scroll.bounds.height > 0 && ProcessInfo.processInfo.systemUptime >= earliestRestore &&
        (maximum >= pending || ProcessInfo.processInfo.systemUptime >= deadline) {
        self.pending = nil
        scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: min(pending, maximum)), animated: false)
        record(scroll.contentOffset.y)
      } else { scheduleRestore() }
    }
    private func scheduleRestore() {
      guard !scheduled else { return }; scheduled = true
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.04) { [weak self] in
        self?.scheduled = false; self?.restore()
      }
    }
    func detach() {
      offsetObservation?.invalidate(); sizeObservation?.invalidate()
      offsetObservation = nil; sizeObservation = nil; scroll = nil
    }
  }
}

private struct PreviewWebLink: Identifiable { let url: URL; var id: String { url.absoluteString } }

private struct PreviewBlockView: View {
  let block: PreviewBlock
  let highlighted: Bool
  let thumbnails: [String: UIImage]
  let onAppearImage: (String, URL) -> Void
  let openLink: (URL) -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      switch block.kind {
      case .heading(let level):
        Text(block.attributed).font(level == 1 ? .title2 : level == 2 ? .title3 : .headline)
          .fontWeight(.semibold).accessibilityAddTraits(.isHeader)
      case .code(let language):
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text(language.isEmpty ? L10n.tr("代码") : language).font(.caption).foregroundStyle(Palette.secondary)
            Spacer()
            Button(L10n.tr("复制")) { UIPasteboard.general.string = block.text }
              .font(.caption).accessibilityIdentifier("file-preview-copy-code-\(block.id)")
          }
          ScrollView(.horizontal) {
            Text(verbatim: block.text).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
              .fixedSize(horizontal: true, vertical: false)
          }
        }.padding(12).background(Palette.sidebar, in: RoundedRectangle(cornerRadius: 10))
      case .table:
        PreviewTable(id: block.id, rows: block.rows, attributed: block.attributedRows)
      case .list(let marker):
        HStack(alignment: .top, spacing: 8) { Text(marker); Text(block.attributed) }
      case .quote:
        Label(L10n.tr("引用"), systemImage: "text.quote").font(.caption).foregroundStyle(Palette.secondary)
      case .divider: Divider()
      case .html:
        if !block.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text(verbatim: block.text).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
        }
      case .paragraph:
        if block.images.isEmpty || !String(block.attributed.characters).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text(block.attributed)
        }
      }
      ForEach(Array(block.images.enumerated()), id: \.offset) { _, image in
        if let url = MessageLinkDestination.url(from: image.destination) {
          let labelText = image.label.isEmpty
            ? (url.lastPathComponent.isEmpty ? L10n.tr("查看图片") : url.lastPathComponent)
            : image.label
          let thumb = thumbnails[url.absoluteString] ?? thumbnails[image.destination]
          Button { openLink(url) } label: {
            VStack(alignment: .leading, spacing: 8) {
              if let thumb {
                Image(uiImage: thumb).resizable().scaledToFit().frame(maxHeight: 220)
                  .clipShape(RoundedRectangle(cornerRadius: 8))
                  .accessibilityIdentifier("file-preview-image-thumbnail")
              }
              HStack(spacing: 12) {
                Image(systemName: "photo").font(.title2)
                Text(labelText).multilineTextAlignment(.leading)
                Spacer(minLength: 8)
                Image(systemName: "arrow.up.right")
              }
            }.padding(12).frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
              .background(Palette.sidebar, in: RoundedRectangle(cornerRadius: 12)).contentShape(Rectangle())
          }.buttonStyle(.plain).tint(Palette.link)
            .accessibilityLabel(labelText)
            .accessibilityIdentifier("file-preview-media-image")
            .task(id: url.absoluteString) { onAppearImage(image.destination, url) }
        }
      }
    }.textSelection(.enabled).tint(Palette.link).lineSpacing(5).background(highlighted ? Palette.link.opacity(0.12) : Color.clear)
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("file-preview-block-\(block.id)")
  }
}

private struct PreviewTable: View {
  let id: Int
  let rows: [[String]]
  let attributed: [[AttributedString]]
  private let widths: [CGFloat]
  init(id: Int, rows: [[String]], attributed: [[AttributedString]]) {
    self.id = id; self.rows = rows; self.attributed = attributed
    widths = (0..<(rows.map(\.count).max() ?? 0)).map { column in
      let longest = rows.prefix(100).compactMap { $0.indices.contains(column) ? $0[column].count : nil }.max() ?? 0
      return CGFloat(min(300, max(120, longest * 7)))
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(L10n.tr("左右滑动查看完整表格")).font(.caption).foregroundStyle(Palette.secondary)
      ScrollView(.horizontal) {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
            HStack(alignment: .top, spacing: 0) {
              ForEach(Array(row.enumerated()), id: \.offset) { column, cell in
                Text(attributed[index][column])
                  .font(.subheadline).fontWeight(index == 0 ? .semibold : .regular)
                  .textSelection(.enabled).frame(width: widths[column], alignment: .leading).padding(10)
              }
            }.background(index == 0 ? Palette.sidebar : Palette.background)
            Divider()
          }
        }
      }.accessibilityIdentifier("file-preview-table-\(id)")
    }
  }
}

private struct SourcePreviewText: UIViewRepresentable {
  let text: String
  @Binding var offset: CGFloat
  func makeCoordinator() -> Coordinator { Coordinator(offset: $offset) }
  func makeUIView(context: Context) -> UITextView {
    let view = UITextView()
    view.isEditable = false; view.isSelectable = true; view.dataDetectorTypes = []
    view.backgroundColor = .clear
    view.textContainerInset = UIEdgeInsets(top: 16, left: 12, bottom: 16, right: 12)
    view.adjustsFontForContentSizeCategory = true
    view.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .monospacedSystemFont(ofSize: 16, weight: .regular))
    view.text = text; view.delegate = context.coordinator
    view.accessibilityIdentifier = "file-preview-source"
    let saved = offset
    DispatchQueue.main.async { view.setContentOffset(CGPoint(x: 0, y: saved), animated: false) }
    return view
  }
  func updateUIView(_ view: UITextView, context: Context) {}
  final class Coordinator: NSObject, UITextViewDelegate {
    let offset: Binding<CGFloat>
    init(offset: Binding<CGFloat>) { self.offset = offset }
    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { offset.wrappedValue = scrollView.contentOffset.y }
    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate: Bool) {
      if !willDecelerate { offset.wrappedValue = scrollView.contentOffset.y }
    }
  }
}

// HTML is an immutable downloaded resource. Its scripts receive no native bridge,
// credentials, local file access, persistent website data or top-level navigation.
enum VisualizationPreview {
  static let maximumBytes = 2 * 1024 * 1024
  static func accepts(_ item: FilePreviewItem) -> Bool {
    ["html", "htm"].contains((item.name as NSString).pathExtension.lowercased())
      || item.mediaType.lowercased().split(separator: ";").first == "text/html"
  }
  static let externalSources = [
    "https://cdnjs.cloudflare.com", "https://esm.sh", "https://cdn.jsdelivr.net", "https://unpkg.com",
    "https://fonts.googleapis.com", "https://fonts.gstatic.com", "https://fonts.bunny.net",
    "https://persistent.oaistatic.com/plugins/visualize/"
  ]
  static func document(_ fragment: String, allowExternalResources: Bool = false) -> String {
    let sources = allowExternalResources ? externalSources.joined(separator: " ") : ""
    let connections = allowExternalResources ? sources : "'none'"
    let policy = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' \(sources); style-src 'unsafe-inline' \(sources); img-src data: blob: \(sources); font-src data: \(sources); connect-src \(connections); worker-src blob:; media-src data: blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
    func escape(_ text: String) -> String {
      text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "\"", with: "&quot;")
        .replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    }
    let inner = """
    <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="\(escape(policy))"><style>\(styles)</style></head><body>\(fragment)</body></html>
    """
    let outerPolicy = policy.replacingOccurrences(of: "frame-src 'none'", with: "frame-src about:")
    return """
    <!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="\(escape(outerPolicy))"><style>html,body{margin:0;height:100%;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe title="可视化" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="\(escape(inner))"></iframe></body></html>
    """
  }
  // The visualization fragment contract uses these semantic tokens. Keep them
  // independent of the conversation layout so desktop fixed-width charts can scroll.
  static let styles = """
  :root{color-scheme:light dark;--background:light-dark(#fff,#181818);--foreground:light-dark(#1a1c1f,#fff);--card:light-dark(#f5f5f5,#242424);--card-foreground:var(--foreground);--popover:var(--background);--popover-foreground:var(--foreground);--primary:light-dark(#007aff,#83c3ff);--primary-foreground:#fff;--secondary:var(--card);--secondary-foreground:var(--foreground);--muted:light-dark(#f0f0f0,#303030);--muted-foreground:light-dark(#737373,#aaa);--accent:light-dark(#e5f2ff,#0d273f);--accent-foreground:var(--primary);--border:light-dark(#ddd,#444);--input:var(--border);--ring:var(--primary);--destructive:#e25507;--blue:#339cff;--orange:#f3883b;--green:#5dc977;--red:#eb77b1;--purple:#9b79ec;--yellow:#ffc300;--viz-series-1:var(--primary);--viz-series-2:var(--orange);--viz-series-3:var(--green);--viz-series-4:var(--red);--viz-series-5:var(--purple);--viz-series-6:#3ab9b1;--color-background-primary:var(--background);--color-background-secondary:var(--card);--color-text-primary:var(--foreground);--color-text-secondary:var(--muted-foreground);--color-border-primary:var(--border);--color-border-secondary:var(--border);--color-text-info:var(--primary);--font-sans:-apple-system,BlinkMacSystemFont,system-ui,sans-serif;--font-mono:ui-monospace,monospace;--radius:12px}
  *{box-sizing:border-box}body{margin:0;padding:16px;font:16px/1.5 var(--font-sans);background:var(--background);color:var(--foreground);overflow-wrap:break-word;-webkit-text-size-adjust:100%}button,input,select,textarea{font:inherit}button,select,input[type=number]{min-height:44px}button{color:var(--foreground);background:var(--card);border:1px solid var(--border);border-radius:8px;padding:8px 14px;touch-action:manipulation}input[type=range]{max-width:100%}a{color:var(--primary)}svg,canvas,img{max-width:100%}pre{overflow:auto}table{border-collapse:collapse}td,th{padding:8px;border:1px solid var(--border)}.card{background:var(--card);border:1px solid var(--border);border-radius:var(--radius);padding:16px}.muted,.subtitle{color:var(--muted-foreground)}.chart-container{position:relative;width:100%}svg text{fill:var(--foreground)}.axis text{fill:var(--muted-foreground)}.axis path,.axis line,.grid line{stroke:var(--border)}
  """
}

private struct VisualizationFilePreview: View {
  let item: FilePreviewItem
  @Environment(\.dismiss) private var dismiss
  @State private var fragment: String?
  @State private var loadedItemId: String?
  @State private var externalResourcesForItem: String?
  @State private var showExternalResourceDisclosure = false
  @State private var disclosureItemId: String?
  @State private var failure: String?
  @State private var share: PreparedFileShare?
  var body: some View {
    NavigationStack {
      Group {
        if let fragment, loadedItemId == item.id, failure == nil {
          VStack(spacing: 0) {
            HStack {
              Text(L10n.tr(externalResourcesForItem == item.id ? "已允许本次预览联网" : "默认离线预览，外部资源已阻止"))
                .font(.caption).foregroundStyle(.secondary)
              Spacer()
              Button {
                if externalResourcesForItem == item.id { externalResourcesForItem = nil }
                else { disclosureItemId = item.id; showExternalResourceDisclosure = true }
              } label: {
                Text(L10n.tr(externalResourcesForItem == item.id ? "切回离线" : "允许联网…"))
                  .font(.caption)
              }.accessibilityIdentifier("visualization-network-permission")
            }.padding(.horizontal).padding(.vertical, 8)
            VisualizationWebView(html: VisualizationPreview.document(fragment,
              allowExternalResources: externalResourcesForItem == item.id), failure: $failure)
              .id(item.id + (externalResourcesForItem == item.id ? ":online" : ":offline"))
          }
        }
        else if failure == nil { ProgressView(L10n.tr("正在准备预览…")) }
        if let failure { ContentUnavailableView(L10n.tr("无法显示可视化"), systemImage: "chart.xyaxis.line", description: Text(failure)) }
      }
      .navigationTitle(item.name).navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button(L10n.tr("完成")) { dismiss() }.accessibilityIdentifier("visualization-preview-close")
        }
        ToolbarItem(placement: .topBarTrailing) {
          Button { share = PreparedFileShare(url: item.url) } label: { Image(systemName: "square.and.arrow.up") }
            .accessibilityLabel(L10n.tr("保存或分享文件"))
        }
      }
      .sheet(item: $share) { FileShareSheet(url: $0.url) }
      .sheet(isPresented: $showExternalResourceDisclosure, onDismiss: { disclosureItemId = nil }) {
        NavigationStack {
          Form {
            Section {
              Text(L10n.tr("允许后，此文档可从下列第三方站点加载脚本、字体和图片。这些站点会收到你的 IP 地址和请求信息；加载的脚本也能读取此文档及你在预览中输入的内容，并可向下列站点发送数据。请只为你信任的文档允许联网。"))
              ForEach(VisualizationPreview.externalSources, id: \.self) { Text($0).font(.caption).textSelection(.enabled) }
              Text(L10n.tr("预览不提供电脑凭据或原生操作接口。联网许可仅适用于当前打开的这个文件，关闭后不保存。选择离线仍可查看不依赖外部资源的内容。"))
              Link(L10n.tr("阅读隐私政策"), destination: L10n.privacyPolicyURL)
            }
            Section {
              Button(L10n.tr("允许本次预览联网")) {
                guard disclosureItemId == item.id, loadedItemId == item.id, fragment != nil else { return }
                externalResourcesForItem = item.id
                showExternalResourceDisclosure = false
              }.accessibilityIdentifier("visualization-network-allow")
              Button(L10n.tr("保持离线"), role: .cancel) { showExternalResourceDisclosure = false }
                .accessibilityIdentifier("visualization-network-decline")
            }
          }
          .navigationTitle(L10n.tr("预览联网许可")).navigationBarTitleDisplayMode(.inline)
          .toolbar { ToolbarItem(placement: .cancellationAction) {
            Button(L10n.tr("取消")) { showExternalResourceDisclosure = false }
          } }
        }
      }
      .task(id: item.id) {
        fragment = nil; loadedItemId = nil; externalResourcesForItem = nil
        showExternalResourceDisclosure = false; disclosureItemId = nil; failure = nil
        let url = item.url
        do {
          let fragment = try await Task.detached(priority: .userInitiated) {
            let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? Int.max
            guard size <= VisualizationPreview.maximumBytes else { throw PreviewError.tooLarge }
            let data = try Data(contentsOf: url)
            guard data.count <= VisualizationPreview.maximumBytes else { throw PreviewError.tooLarge }
            guard let text = String(data: data, encoding: .utf8) else { throw PreviewError.encoding }
            return text
          }.value
          guard !Task.isCancelled else { return }
          self.fragment = fragment; loadedItemId = item.id
        } catch {
          guard !Task.isCancelled else { return }
          failure = L10n.tr("此可视化文件过大、编码不支持或无法读取，可保存原文件后查看。")
        }
      }
    }.accessibilityIdentifier("visualization-preview-screen")
  }
}

private struct VisualizationWebView: UIViewRepresentable {
  let html: String
  @Binding var failure: String?
  func makeCoordinator() -> Coordinator { Coordinator(failure: $failure) }
  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
    let view = WKWebView(frame: .zero, configuration: configuration)
    view.isOpaque = false
    view.backgroundColor = .clear
    view.navigationDelegate = context.coordinator
    view.accessibilityIdentifier = "visualization-web"
    view.loadHTMLString(html, baseURL: nil)
    return view
  }
  func updateUIView(_ view: WKWebView, context: Context) {}
  static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
    view.stopLoading(); view.navigationDelegate = nil
    view.configuration.websiteDataStore.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast) {}
  }
  final class Coordinator: NSObject, WKNavigationDelegate {
    let failure: Binding<String?>
    init(failure: Binding<String?>) { self.failure = failure }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
      // Only WebKit's initial document and sandbox frame may navigate.
      let url = action.request.url?.absoluteString ?? ""
      decisionHandler(action.navigationType == .other && ["about:blank", "about:srcdoc"].contains(url) ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      guard (error as NSError).code != NSURLErrorCancelled else { return }
      failure.wrappedValue = error.localizedDescription
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failure.wrappedValue = L10n.tr("预览已中断，请关闭后重新打开。") }
  }
}
