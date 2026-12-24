import AVFoundation
import AVKit
import SwiftUI
import UIKit
import XCTest

#if canImport(CodexManage_com_easyai_agenthub_easyworkacceptance)
@testable import CodexManage_com_easyai_agenthub_easyworkacceptance
#elseif canImport(CodexManage_com_codexmanage_ios)
@testable import CodexManage_com_codexmanage_ios
#else
#error("Build with the independent EasyWork acceptance bundle or default local compiler target")
#endif

final class MediaPlaybackNativeTests: XCTestCase {
  private func makeSampleVideoURL() async throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("media-playback-test-\(UUID().uuidString).mp4")
    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: 320,
      AVVideoHeightKey: 180,
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: input,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: 320,
        kCVPixelBufferHeightKey as String: 180,
      ]
    )
    writer.add(input)
    XCTAssertTrue(writer.startWriting())
    writer.startSession(atSourceTime: .zero)
    for frame in 0..<90 {
      while !input.isReadyForMoreMediaData {
        try await Task.sleep(for: .milliseconds(5))
      }
      var buffer: CVPixelBuffer?
      CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
      if let buffer {
        CVPixelBufferLockBaseAddress(buffer, [])
        if let base = CVPixelBufferGetBaseAddress(buffer) {
          let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
          let ptr = base.assumingMemoryBound(to: UInt8.self)
          let blue: UInt8 = frame % 2 == 0 ? 220 : 40
          let red: UInt8 = frame % 2 == 0 ? 40 : 220
          for y in 0..<180 {
            let row = ptr + y * bytesPerRow
            for x in 0..<320 {
              row[x * 4 + 0] = blue
              row[x * 4 + 1] = 180
              row[x * 4 + 2] = red
              row[x * 4 + 3] = 255
            }
          }
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 30))
      }
    }
    input.markAsFinished()
    await writer.finishWriting()
    XCTAssertEqual(writer.status, .completed, "Writer error: \(String(describing: writer.error))")
    return url
  }

  @MainActor private func until(_ timeout: TimeInterval = 10, _ condition: () -> Bool) async throws {
    let deadline = Date().addingTimeInterval(timeout)
    while !condition() {
      guard Date() < deadline else {
        throw NSError(domain: "MediaPlaybackNativeTestsTimeout", code: 1)
      }
      try await Task.sleep(for: .milliseconds(25))
    }
  }

  @MainActor func testNativePlayerAudioMuteAndNoLayoutShift() async throws {
    let videoURL = try await makeSampleVideoURL()
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let session = MediaPlaybackSession(url: videoURL)
    let panel = MediaPlaybackPanel(
      session: session,
      fullScreen: true,
      canCollapse: false,
      expand: {},
      close: { session.stop() }
    )
    let host = UIHostingController(rootView: panel)
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: UIScreen.main.bounds)
    window.rootViewController = host
    window.makeKeyAndVisible()
    defer {
      session.stop()
      window.isHidden = true
      window.rootViewController = nil
    }

    session.start()
    try await until(10) { session.player != nil }
    try await until(10) { session.firstFrame }
    try await until(10) { session.phase == "playing" }

    // Audio session must be configured for playback so silent mode does not mute video.
    try await until(5) { AVAudioSession.sharedInstance().category == .playback }
    XCTAssertEqual(AVAudioSession.sharedInstance().mode, .moviePlayback)

    // Mute control must start unmuted and toggle cleanly in sync with AVPlayer.
    XCTAssertFalse(session.isMuted)
    XCTAssertEqual(session.player?.isMuted, false)
    session.toggleMute()
    XCTAssertTrue(session.isMuted)
    XCTAssertEqual(session.player?.isMuted, true)
    session.toggleMute()
    XCTAssertFalse(session.isMuted)
    XCTAssertEqual(session.player?.isMuted, false)

    // External AVPlayerViewController pause/play must sync wantsPlayback and phase without auto-resuming.
    session.player?.pause()
    try await until(3) { !session.wantsPlayback && session.phase == "paused" }
    try await Task.sleep(for: .milliseconds(600))
    XCTAssertFalse(session.wantsPlayback)
    XCTAssertEqual(session.phase, "paused")
    XCTAssertFalse(session.showBuffering)

    session.player?.play()
    try await until(5) { session.wantsPlayback && session.phase == "playing" }
    XCTAssertFalse(session.showBuffering)

    // Confirm AVPlayerViewController is mounted inside MediaPlayerControllerView.
    func findPlayerController(in vc: UIViewController) -> AVPlayerViewController? {
      if let av = vc as? AVPlayerViewController { return av }
      for child in vc.children {
        if let found = findPlayerController(in: child) { return found }
      }
      return nil
    }
    let avController = try XCTUnwrap(findPlayerController(in: host))
    XCTAssertTrue(avController.showsPlaybackControls)
    let initialFrame = avController.view.convert(avController.view.bounds, to: window)
    XCTAssertGreaterThan(initialFrame.height, 200)

    // Verify frame remains identical (no layout shift) across play/pause/mute transitions.
    session.toggleMute()
    session.player?.pause()
    try await Task.sleep(for: .milliseconds(150))
    let pausedFrame = avController.view.convert(avController.view.bounds, to: window)
    XCTAssertEqual(initialFrame, pausedFrame)
    session.toggleMute()
    session.player?.play()
    try await until(5) { session.phase == "playing" }
    let resumedFrame = avController.view.convert(avController.view.bounds, to: window)
    XCTAssertEqual(initialFrame, resumedFrame)

    // Capture rendered hierarchy screenshot for visual inspection.
    let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
      window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
    }
    let shot = XCTAttachment(image: image)
    shot.name = "media-playback-native-panel"
    shot.lifetime = .keepAlways
    add(shot)
  }

  @MainActor func testNativeSeekAndCoordinatorFullScreenLifecycle() async throws {
    let videoURL = try await makeSampleVideoURL()
    defer { try? FileManager.default.removeItem(at: videoURL) }

    let coordinator = MediaPlaybackCoordinator()
    let anchor = UUID()
    coordinator.appeared(anchor)

    let session = MediaPlaybackSession(url: videoURL)
    let panel = MediaPlaybackPanel(
      session: session,
      fullScreen: false,
      canCollapse: false,
      detachPlayer: coordinator.isModalFullScreen,
      expand: { coordinator.enterFullScreen() },
      close: { session.stop() },
      nativeFullScreenChanged: { coordinator.nativeFullScreenChanged($0) }
    )
    let host = UIHostingController(rootView: panel)
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
    let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: UIScreen.main.bounds)
    window.rootViewController = host
    window.makeKeyAndVisible()
    defer {
      session.stop()
      coordinator.stop()
      window.isHidden = true
      window.rootViewController = nil
    }

    session.start()
    try await until(10) { session.player != nil && session.firstFrame && session.duration > 1.0 }

    // Native seek while paused must settle cleanly at the target without stalling into buffering.
    session.player?.pause()
    try await until(3) { !session.wantsPlayback && session.phase == "paused" }
    let seekDone = expectation(description: "native seek completed")
    session.player?.seek(to: CMTime(seconds: 1.5, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero) { finished in
      XCTAssertTrue(finished)
      seekDone.fulfill()
    }
    await fulfillment(of: [seekDone], timeout: 5)
    try await until(3) { session.phase == "paused" && session.position >= 1.2 }
    XCTAssertFalse(session.showBuffering)

    // Coordinator native fullscreen guard: disappeared(anchor) during native fullscreen must not stop.
    let c2 = MediaPlaybackCoordinator()
    let a2 = UUID()
    c2.appeared(a2)
    c2.open(url: videoURL)
    XCTAssertNotNil(c2.session)
    c2.nativeFullScreenChanged(true)
    c2.disappeared(a2)
    XCTAssertNotNil(c2.session)
    c2.nativeFullScreenChanged(false)
    c2.stop()
    XCTAssertNil(c2.session)
  }

  @MainActor func testVideoPreviewQualityDefaultsAndDescriptors() {
    XCTAssertEqual(VideoPreviewQuality.original.rawValue, "original")
    XCTAssertEqual(VideoPreviewQuality.smooth.rawValue, "smooth")
    XCTAssertEqual(VideoPreviewQuality.original.label, L10n.tr("原画质"))
    XCTAssertEqual(VideoPreviewQuality.smooth.label, L10n.tr("流畅"))

    let session = MediaPlaybackSession(url: URL(string: "https://example.com/demo.mp4")!)
    XCTAssertEqual(session.quality, .original)
    XCTAssertFalse(session.supportsSmooth)
    XCTAssertFalse(session.canSwitchQuality)
    XCTAssertNil(session.qualityNotice)
    session.switchQuality(.smooth)
    XCTAssertEqual(session.quality, .original)
  }
}
