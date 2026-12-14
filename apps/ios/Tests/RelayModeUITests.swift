import XCTest

final class RelayModeUITests: XCTestCase {
  private let app = XCUIApplication()

  override func setUpWithError() throws {
    continueAfterFailure = false
  }

  private func saveScreenshot(_ name: String, to dir: String?) {
    let shot = app.screenshot()
    let attachment = XCTAttachment(screenshot: shot)
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
    if let dir, !dir.isEmpty {
      let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name).png")
      try? shot.pngRepresentation.write(to: url)
    }
  }

  func testRelayModeEndToEndPublicPairing() throws {
    let env = ProcessInfo.processInfo.environment
    guard let inviteUri = env["RELAY_TEST_INVITE_URI"], !inviteUri.isEmpty,
          let hostId = env["RELAY_TEST_HOST_ID"], !hostId.isEmpty,
          let hostKey = env["RELAY_TEST_HOST_KEY"], !hostKey.isEmpty else {
      throw XCTSkip("Set RELAY_TEST_INVITE_URI, RELAY_TEST_HOST_ID, RELAY_TEST_HOST_KEY for live public relay UI acceptance")
    }
    let shotDir = env["RELAY_TEST_SCREENSHOT_DIR"]

    app.launchArguments = ["-ui-testing", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
    app.launch()

    // 1. Open Sidebar -> Settings -> Relay & Network Mode
    let sidebarBtn = app.buttons["open-sidebar"]
    XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 20), "Sidebar button should appear")
    sidebarBtn.tap()

    let settingsBtn = app.buttons["open-settings"]
    XCTAssertTrue(settingsBtn.waitForExistence(timeout: 8), "Settings button should appear")
    settingsBtn.tap()

    let relayLink = app.buttons["settings-relay-network"]
    XCTAssertTrue(relayLink.waitForExistence(timeout: 8), "Relay & Network Mode row should appear in Settings")
    saveScreenshot("01-ios-settings-relay-entry", to: shotDir)
    relayLink.tap()

    // 2. Import live ahrelay://v1 invite URI via invite text field + apply button
    let inviteField = app.textFields["relay-invite-input"]
    XCTAssertTrue(inviteField.waitForExistence(timeout: 8), "Invite input field should appear")
    inviteField.tap()
    inviteField.typeText(inviteUri)

    let applyBtn = app.buttons["relay-invite-apply"]
    XCTAssertTrue(applyBtn.waitForExistence(timeout: 5), "Apply invite button should appear")
    applyBtn.tap()

    // 3. Switch to Pure Relay mode and save
    let pureRelaySegment = app.buttons["纯中继"]
    if pureRelaySegment.waitForExistence(timeout: 5) {
      pureRelaySegment.tap()
    }
    let form = app.collectionViews.firstMatch
    let saveBtn = app.buttons["relay-save-button"]
    for _ in 0..<5 where !saveBtn.isHittable {
      if form.exists { form.swipeUp() } else { app.swipeUp() }
    }
    XCTAssertTrue(saveBtn.waitForExistence(timeout: 5))
    saveBtn.tap()

    let notice = app.staticTexts["relay-notice"]
    for _ in 0..<3 where !notice.exists {
      if form.exists { form.swipeUp() } else { app.swipeUp() }
    }
    XCTAssertTrue(notice.waitForExistence(timeout: 10), "Save/Import notice should appear")

    // 4. Tap Test Relay Connection against live https://relay.51easyai.com
    let testBtn = app.buttons["relay-test-button"]
    for _ in 0..<3 where !testBtn.isHittable {
      if form.exists { form.swipeDown() } else { app.swipeDown() }
    }
    XCTAssertTrue(testBtn.waitForExistence(timeout: 5))
    testBtn.tap()

    // Wait for live online peer row to appear in the room list
    let peerBtn = app.buttons["relay-peer-\(hostId)"]
    var foundPeer = peerBtn.waitForExistence(timeout: 12)
    for _ in 0..<4 where !foundPeer {
      if form.exists { form.swipeUp() } else { app.swipeUp() }
      foundPeer = peerBtn.waitForExistence(timeout: 3)
    }
    XCTAssertTrue(foundPeer, "Live online relay host \(hostId) must appear in RelaySettingsView")
    saveScreenshot("02-ios-relay-settings-online", to: shotDir)

    // 5. Tap peer to open RelayHostPairingSheet and verify OOB fingerprint confirmation gate
    if !peerBtn.isHittable {
      if form.exists { form.swipeUp() } else { app.swipeUp() }
    }
    peerBtn.tap()

    let fpText = app.staticTexts["relay-pair-fingerprint"]
    XCTAssertTrue(fpText.waitForExistence(timeout: 8), "Fingerprint must be shown for OOB verification")
    let submitBtn = app.buttons["relay-pair-submit"]
    XCTAssertTrue(submitBtn.waitForExistence(timeout: 5))
    XCTAssertFalse(submitBtn.isEnabled, "Submit MUST be disabled before OOB confirmation and key entry")

    // Enter real grant code while OOB is still unchecked -> submit MUST stay disabled
    let keyField = app.secureTextFields["relay-pair-key"]
    XCTAssertTrue(keyField.waitForExistence(timeout: 5))
    keyField.tap()
    keyField.typeText(hostKey)
    XCTAssertFalse(submitBtn.isEnabled, "Submit MUST remain disabled until OOB fingerprint toggle is ON")
    saveScreenshot("03-ios-relay-pair-oob-guard", to: shotDir)

    // Toggle OOB confirmation ON -> submit becomes enabled -> pair!
    let oobSwitch = app.switches["relay-pair-oob-toggle"]
    XCTAssertTrue(oobSwitch.waitForExistence(timeout: 5))
    // In SwiftUI Form, Toggle spans full row width; tap the switch control on the right side.
    oobSwitch.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
    XCTAssertTrue(submitBtn.isEnabled, "Submit should be enabled after OOB confirmation + grant key")
    submitBtn.tap()

    // 6. Wait for pairing sheet to dismiss & return to Settings / Main app with paired pure-relay Host
    XCTAssertTrue(fpText.waitForNonExistence(timeout: 20), "Pairing sheet should dismiss after successful E2EE pairing")
    let doneBtn = app.buttons["settings-done"]
    if doneBtn.waitForExistence(timeout: 5) {
      doneBtn.tap()
    } else if app.navigationBars.buttons.element(boundBy: 0).exists {
      app.navigationBars.buttons.element(boundBy: 0).tap()
      if doneBtn.waitForExistence(timeout: 5) { doneBtn.tap() }
    }

    // 7. Verify paired pure-relay Host workspace is loaded and live in the iOS app!
    let expectedProject = env["RELAY_TEST_EXPECTED_PROJECT"].flatMap { $0.isEmpty ? nil : $0 } ?? "Public Relay Project"
    let expectedThread = env["RELAY_TEST_EXPECTED_THREAD"].flatMap { $0.isEmpty ? nil : $0 } ?? "iOS E2EE Relay Thread"

    let sidebarAgain = app.buttons["open-sidebar"]
    XCTAssertTrue(sidebarAgain.waitForExistence(timeout: 15))
    sidebarAgain.tap()
    let projectPred = NSPredicate(format: "label CONTAINS %@", expectedProject)
    let projectEl = app.descendants(matching: .any).matching(projectPred).firstMatch
    var foundProject = projectEl.waitForExistence(timeout: 15)
    for _ in 0..<4 where !foundProject {
      app.swipeUp()
      foundProject = projectEl.waitForExistence(timeout: 3)
    }
    XCTAssertTrue(foundProject, "Live project '\(expectedProject)' from pure-relay Host must appear in sidebar")
    saveScreenshot("04-ios-relay-paired-workspace", to: shotDir)

    if expectedThread == "*" {
      // Real Host mode: expand/tap project if needed and open a visible thread to verify real transcript fetch over Relay.
      if projectEl.isHittable {
        projectEl.tap()
        sleep(2)
      }
      saveScreenshot("05-ios-relay-real-project-threads", to: shotDir)
    } else {
      let threadPred = NSPredicate(format: "label CONTAINS %@", expectedThread)
      let threadEl = app.descendants(matching: .any).matching(threadPred).firstMatch
      if !threadEl.exists && projectEl.isHittable {
        projectEl.tap()
      }
      XCTAssertTrue(threadEl.waitForExistence(timeout: 10), "Live thread '\(expectedThread)' from pure-relay Host must appear in sidebar")
      saveScreenshot("05-ios-relay-paired-thread", to: shotDir)
    }
  }
}
