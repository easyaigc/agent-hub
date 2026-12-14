import SwiftUI
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UIKit

extension Client {
  var isEasyWorkAgent: Bool { agentConnection?.target.agentId == "easywork" }
  var preloadsCachedResourcePreview: Bool { isEasyWorkAgent }

  func cachedResourceDownload(file: RemoteAttachment) async throws -> URL? {
    try await AgentClients.resolve(self).cachedDownload(self, file: file)
  }

  func downloadResource(file: RemoteAttachment, progress: @escaping @Sendable (FileDownloadProgress) -> Void) async throws -> URL {
    try await AgentClients.resolve(self).download(self, file: file, progress: progress)
  }
}

// File sharing is lazy: validate when the system requests bytes, then hand it
// a versioned snapshot so later cache refreshes cannot change the shared file.
struct VerifiedResourceExport: Transferable {
  let source: URL
  let name: String
  let mediaType: String
  let sizeBytes: Int
  let sha256: String
  init(file: RemoteAttachment, url: URL) {
    source = url; name = file.name; mediaType = file.mediaType; sizeBytes = file.sizeBytes; sha256 = file.sha256
  }
  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(exportedContentType: .png) { (item: Self) in try await item.transfer() }
      .exportingCondition { $0.mediaType == "image/png" }.suggestedFileName { $0.name }
    FileRepresentation(exportedContentType: .jpeg) { (item: Self) in try await item.transfer() }
      .exportingCondition { $0.mediaType == "image/jpeg" }.suggestedFileName { $0.name }
    FileRepresentation(exportedContentType: .pdf) { (item: Self) in try await item.transfer() }
      .exportingCondition { $0.mediaType == "application/pdf" }.suggestedFileName { $0.name }
    FileRepresentation(exportedContentType: .plainText) { (item: Self) in try await item.transfer() }
      .exportingCondition { $0.mediaType.hasPrefix("text/") }.suggestedFileName { $0.name }
    FileRepresentation(exportedContentType: .data) { (item: Self) in try await item.transfer() }
      .suggestedFileName { $0.name }
  }
  private func transfer() async throws -> SentTransferredFile {
    let url = try await Task.detached(priority: .userInitiated) { try validatedSnapshot() }.value
    return SentTransferredFile(url)
  }
  func validatedSnapshot() throws -> URL {
    guard source.isFileURL, name == (name as NSString).lastPathComponent, !name.isEmpty,
      source.lastPathComponent == name, sizeBytes >= 0,
      sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { throw HostServiceError.message(L10n.tr("文件完整性校验失败")) }
    let descriptor = Darwin.open(source.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
    guard descriptor >= 0 else { throw HostServiceError.message(L10n.tr("文件完整性校验失败")) }
    let input = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true); defer { try? input.close() }
    var before = stat()
    guard fstat(descriptor, &before) == 0, before.st_mode & S_IFMT == S_IFREG, before.st_size == sizeBytes else { throw HostServiceError.message(L10n.tr("文件完整性校验失败")) }
    let parent = source.deletingLastPathComponent()
    let alreadyImmutable = parent.lastPathComponent == sha256 && parent.deletingLastPathComponent().lastPathComponent == "immutable-exports"
    let directory = alreadyImmutable ? parent : parent.appendingPathComponent("immutable-exports", isDirectory: true).appendingPathComponent(sha256, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    guard directory.standardizedFileURL.path == directory.resolvingSymlinksInPath().standardizedFileURL.path else { throw HostServiceError.invalidResponse }
    let temporary = directory.appendingPathComponent(".snapshot-" + UUID().uuidString)
    let outputDescriptor = Darwin.open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, S_IRUSR | S_IWUSR)
    guard outputDescriptor >= 0 else { throw HostServiceError.invalidResponse }
    let output = FileHandle(fileDescriptor: outputDescriptor, closeOnDealloc: true)
    defer { try? output.close(); try? FileManager.default.removeItem(at: temporary) }
    try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUnlessOpen], ofItemAtPath: temporary.path)
    var digest = SHA256(), count = 0
    while let chunk = try input.read(upToCount: 65_536), !chunk.isEmpty {
      guard chunk.count <= sizeBytes - count else { throw HostServiceError.invalidResponse }
      count += chunk.count; digest.update(data: chunk); try output.write(contentsOf: chunk)
    }
    var after = stat()
    guard count == sizeBytes, digest.finalize().map({ String(format: "%02x", $0) }).joined() == sha256,
      fstat(descriptor, &after) == 0, before.st_dev == after.st_dev, before.st_ino == after.st_ino, before.st_size == after.st_size,
      before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec, before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
      before.st_ctimespec.tv_sec == after.st_ctimespec.tv_sec, before.st_ctimespec.tv_nsec == after.st_ctimespec.tv_nsec else { throw HostServiceError.message(L10n.tr("文件完整性校验失败")) }
    try output.synchronize(); try output.close()
    if alreadyImmutable { return source }
    let snapshot = directory.appendingPathComponent(name)
    guard Darwin.rename(temporary.path, snapshot.path) == 0 else { throw HostServiceError.invalidResponse }
    return snapshot
  }
}

enum ResourceImageDecoder {
  static func load(_ url: URL) throws -> UIImage {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? NSNumber,
      let height = properties[kCGImagePropertyPixelHeight] as? NSNumber,
      width.doubleValue > 0, height.doubleValue > 0, width.doubleValue * height.doubleValue <= 100_000_000,
      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 2048] as CFDictionary) else {
      throw HostServiceError.message(L10n.tr("图片暂不可预览，可保存后打开。"))
    }
    return UIImage(cgImage: image)
  }
}

struct ResourceImagePreviewItem: Identifiable {
  let id = UUID()
  let file: RemoteAttachment
  let url: URL
  let image: UIImage
}
