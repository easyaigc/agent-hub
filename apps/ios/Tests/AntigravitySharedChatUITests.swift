import XCTest

final class AntigravitySharedChatUITests: XCTestCase {
  override func setUpWithError() throws {
    continueAfterFailure = false
  }

  private func replace(_ element: XCUIElement, with text: String) {
    element.tap()
    let existing = element.value as? String ?? ""
    if !existing.isEmpty {
      element.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: existing.count))
    }
    element.typeText(text)
  }

  private func screenshot(_ app: XCUIApplication, _ name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  @MainActor private func allowLocalNetworkPermission() {
    #if !targetEnvironment(simulator)
    let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    for _ in 0..<3 {
      let title = system.staticTexts.matching(NSPredicate(format:
        "(label CONTAINS[c] '本地网络' OR label CONTAINS[c] 'local network' OR label CONTAINS '无线数据') AND (label CONTAINS 'Agent Hub' OR label CONTAINS 'CodexManageUITests-Runner')")).firstMatch
      guard title.waitForExistence(timeout: 2) else { return }
      let allow = system.buttons.matching(NSPredicate(format:
        "label IN %@", ["仅无线局域网", "无线局域网与蜂窝网络", "无线局域网与蜂窝数据", "允许", "Allow"])).firstMatch
      if allow.waitForExistence(timeout: 3) {
        allow.tap()
      } else {
        return
      }
    }
    #endif
  }

  @MainActor func testAntigravitySharedChatSwitchSendAndCodexRegression() async throws {
    let env = ProcessInfo.processInfo.environment
    let fixture: [String: String]
    if let rawJson = env["ANTIGRAVITY_SHARED_CHAT_FIXTURE_JSON"] ?? env["TEST_RUNNER_ANTIGRAVITY_SHARED_CHAT_FIXTURE_JSON"],
      let jsonData = rawJson.data(using: .utf8),
      let parsed = try JSONSerialization.jsonObject(with: jsonData) as? [String: String]
    {
      fixture = parsed
    } else if let rawUrl = env["ANTIGRAVITY_SHARED_CHAT_FIXTURE"] ?? env["TEST_RUNNER_ANTIGRAVITY_SHARED_CHAT_FIXTURE"],
      let url = URL(string: rawUrl)
    {
      let (data, _) = try await URLSession.shared.data(from: url)
      fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
    } else {
      throw XCTSkip("Requires scripts/antigravity-shared-chat-ios-acceptance.mjs fixture")
    }

    let hostId = try XCTUnwrap(fixture["hostId"])
    let convAlpha = try XCTUnwrap(fixture["convAlpha"])
    let convBeta = try XCTUnwrap(fixture["convBeta"])
    let projectId = try XCTUnwrap(fixture["projectId"])
    let codexThreadId = try XCTUnwrap(fixture["codexThreadId"])
    let pairingUri = fixture["pairingUri"]
    let endpoint = fixture["endpoint"]
    let token = fixture["token"]
    let evidenceUrl = fixture["evidenceUrl"].flatMap { URL(string: $0) }
    let bundleId = fixture["bundleId"]

    let app: XCUIApplication
    if let bundleId, !bundleId.isEmpty {
      app = XCUIApplication(bundleIdentifier: bundleId)
    } else {
      app = XCUIApplication()
    }

    addUIInterruptionMonitor(withDescription: "System Permission") { alert in
      let allow = alert.buttons.matching(NSPredicate(format:
        "label IN %@", ["允许", "Allow", "仅无线局域网", "无线局域网与蜂窝网络", "无线局域网与蜂窝数据"])).firstMatch
      if allow.exists {
        allow.tap()
        return true
      }
      return false
    }

    app.launchArguments = ["-ui-testing", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
    app.launch()
    allowLocalNetworkPermission()
    XCTAssertTrue(app.buttons["client-switch"].waitForExistence(timeout: 30))

    // 1. Pair isolated local DEV Host (Codex + Antigravity v2 + history/events)
    app.buttons["client-switch"].tap()
    let addClient = app.buttons["add-client"]
    for _ in 0..<5 where !addClient.isHittable { app.swipeUp() }
    XCTAssertTrue(addClient.waitForExistence(timeout: 15))
    addClient.tap()

    let methodButton = app.buttons["client-connection-method"]
    XCTAssertTrue(methodButton.waitForExistence(timeout: 15))
    methodButton.tap()

    if let pairingUri, !pairingUri.isEmpty {
      let qrButton = app.buttons["扫码连接"].firstMatch
      XCTAssertTrue(qrButton.waitForExistence(timeout: 10))
      qrButton.tap()

      let qrField = app.textFields["client-qr-description"]
      XCTAssertTrue(qrField.waitForExistence(timeout: 15))
      qrField.tap()
      qrField.typeText(pairingUri)
      if app.buttons["完成输入"].isHittable { app.buttons["完成输入"].tap() }

      app.buttons["connect-client-qr"].tap()
      allowLocalNetworkPermission()
      let paired = XCTNSPredicateExpectation(
        predicate: NSPredicate(format: "exists == false"),
        object: qrField)
      XCTAssertEqual(XCTWaiter.wait(for: [paired], timeout: 90), .completed)
    } else {
      let endpointValue = try XCTUnwrap(endpoint)
      let tokenValue = try XCTUnwrap(token)
      let manualButton = app.buttons["手动连接"].firstMatch
      XCTAssertTrue(manualButton.waitForExistence(timeout: 8))
      manualButton.tap()

      let addressField = app.textFields["client-address"]
      XCTAssertTrue(addressField.waitForExistence(timeout: 10))
      replace(addressField, with: endpointValue)
      if app.buttons["完成输入"].isHittable { app.buttons["完成输入"].tap() }

      let tokenField = app.secureTextFields["client-token"]
      XCTAssertTrue(tokenField.waitForExistence(timeout: 10))
      replace(tokenField, with: tokenValue)
      if app.buttons["完成输入"].isHittable { app.buttons["完成输入"].tap() }

      app.buttons["connect-client"].tap()
      allowLocalNetworkPermission()
      let paired = XCTNSPredicateExpectation(
        predicate: NSPredicate(format: "exists == false"),
        object: app.secureTextFields["client-token"])
      XCTAssertEqual(XCTWaiter.wait(for: [paired], timeout: 30), .completed)
    }

    // Confirm Codex initial history loaded
    let codexReply = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", "Codex regression reply", "Codex regression reply")).firstMatch
    if !codexReply.waitForExistence(timeout: 20) {
      XCTFail("Missing Codex reply. Hierarchy:\n\(app.debugDescription)")
    }

    // 2. Open Client Picker and select Antigravity card -> enters shared chat UI directly
    app.buttons["client-switch"].tap()
    let codexCard = app.buttons["client-\(hostId)"]
    let agyCard = app.buttons["client-antigravity-\(hostId)"]
    XCTAssertTrue(codexCard.waitForExistence(timeout: 15))
    XCTAssertTrue(agyCard.waitForExistence(timeout: 15))
    agyCard.tap()

    // Ensure Antigravity Desktop Form sheet is NOT presented; instead shared toolbar displays Antigravity
    XCTAssertFalse(app.buttons["antigravity-send"].waitForExistence(timeout: 2))
    let switchButton = app.buttons["client-switch"]
    XCTAssertEqual(
      XCTWaiter.wait(for: [XCTNSPredicateExpectation(
        predicate: NSPredicate(format: "label CONTAINS %@", "Antigravity"),
        object: switchButton)], timeout: 25),
      .completed)
    XCTAssertTrue(app.buttons["添加图片或文件"].exists, "Attachment menu must be available when Antigravity supports controlled attachments")
    screenshot(app, "01-antigravity-shared-chat-entered")

    // 3. Open sidebar, verify codex-manage project and two conversations, tap Alpha conversation
    XCTAssertTrue(app.buttons["open-sidebar"].waitForExistence(timeout: 10))
    app.buttons["open-sidebar"].tap()

    let projectRow = app.buttons["project-\(projectId)"]
    XCTAssertTrue(projectRow.waitForExistence(timeout: 20))
    let alphaRow = app.buttons["thread-\(convAlpha)"].exists ? app.buttons["thread-\(convAlpha)"] : app.buttons["recent-thread-\(convAlpha)"]
    if !alphaRow.exists {
      projectRow.tap()
    }
    let alphaTarget = app.buttons["thread-\(convAlpha)"].exists ? app.buttons["thread-\(convAlpha)"] : app.buttons["recent-thread-\(convAlpha)"]
    XCTAssertTrue(alphaTarget.waitForExistence(timeout: 15))
    let betaTarget = app.buttons["thread-\(convBeta)"].exists ? app.buttons["thread-\(convBeta)"] : app.buttons["recent-thread-\(convBeta)"]
    XCTAssertTrue(betaTarget.waitForExistence(timeout: 15))
    screenshot(app, "02-antigravity-sidebar-list")

    alphaTarget.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing alpha prompt")).firstMatch.waitForExistence(timeout: 20))
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing alpha reply")).firstMatch.waitForExistence(timeout: 20))
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing alpha sys notice")).firstMatch.waitForExistence(timeout: 15))
    screenshot(app, "03-antigravity-alpha-history")

    // 4. Switch to Beta conversation, read history, send plain text with standard semantics
    app.buttons["open-sidebar"].tap()
    let betaRow = app.buttons["thread-\(convBeta)"].exists ? app.buttons["thread-\(convBeta)"] : app.buttons["recent-thread-\(convBeta)"]
    XCTAssertTrue(betaRow.waitForExistence(timeout: 15))
    betaRow.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing beta reply")).firstMatch.waitForExistence(timeout: 20))

    let input = app.descendants(matching: .any).matching(identifier: "composer-input").firstMatch
    XCTAssertTrue(input.waitForExistence(timeout: 15))
    input.tap()
    input.typeText("Hello Antigravity shared chat")
    let enteredText = (input.value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let expectedSentText = enteredText.isEmpty ? "Hello Antigravity shared chat" : enteredText
    XCTAssertTrue(expectedSentText.contains("Antigravity"), "Unexpected composer text: \(expectedSentText)")

    let sendButton = app.buttons["send-message"]
    if XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: sendButton)], timeout: 15) != .completed {
      XCTFail("send-message remained disabled. Hierarchy:\n\(app.debugDescription)")
    }
    sendButton.tap()

    let allowConsent = app.buttons["ai-sharing-allow"]
    if allowConsent.waitForExistence(timeout: 5) {
      allowConsent.tap()
      XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: sendButton)], timeout: 15), .completed)
      sendButton.tap()
    }

    // Wait for live assistant reply pushed via /v1/antigravity/events
    let sentBubble = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", expectedSentText)).firstMatch
    let liveReply = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Antigravity beta live reply")).firstMatch
    if !liveReply.waitForExistence(timeout: 30) {
      XCTFail("Missing live reply. Hierarchy:\n\(app.debugDescription)")
    }
    if !sentBubble.waitForExistence(timeout: 10) {
      XCTFail("Missing sent user bubble (\(expectedSentText)). Hierarchy:\n\(app.debugDescription)")
    }
    screenshot(app, "04-antigravity-beta-live-reply")

    if let evidenceUrl {
      let (evData, _) = try await URLSession.shared.data(from: evidenceUrl)
      let evJson = try XCTUnwrap(JSONSerialization.jsonObject(with: evData) as? [String: Any])
      let sentPosts = try XCTUnwrap(evJson["antigravityPosts"] as? [[String: Any]])
      let matchedPost = sentPosts.first {
        ($0["conversationId"] as? String) == convBeta && ($0["text"] as? String) == expectedSentText
      }
      XCTAssertNotNil(matchedPost)
      XCTAssertEqual(matchedPost?["version"] as? Int, 3)
      XCTAssertEqual((matchedPost?["target"] as? [String: Any])?["agentId"] as? String, "antigravity")
      XCTAssertEqual(matchedPost?["action"] as? String, "send")
      XCTAssertEqual(matchedPost?["asUser"] as? Bool, true)
    }

    // 5. Verify coordination sheet fallback entry from chat menu still works
    app.buttons["chat-menu"].tap()
    let coordEntry = app.buttons["antigravity-coordination-entry"]
    XCTAssertTrue(coordEntry.waitForExistence(timeout: 10))
    coordEntry.tap()
    XCTAssertTrue(app.buttons["antigravity-send"].waitForExistence(timeout: 20))
    screenshot(app, "05-antigravity-coordination-fallback")
    app.buttons["antigravity-switch-client"].tap()

    // 6. Switch back to Codex card from client picker and regress Codex conversations + history
    let codexSwitchCard = app.buttons["client-\(hostId)"]
    XCTAssertTrue(codexSwitchCard.waitForExistence(timeout: 15))
    codexSwitchCard.tap()

    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Codex regression reply")).firstMatch.waitForExistence(timeout: 25))
    XCTAssertTrue(app.buttons["添加图片或文件"].waitForExistence(timeout: 8), "Codex attachments must remain enabled")

    app.buttons["open-sidebar"].tap()
    let codexThreadRow = app.buttons["thread-\(codexThreadId)"].exists ? app.buttons["thread-\(codexThreadId)"] : app.buttons["recent-thread-\(codexThreadId)"]
    XCTAssertTrue(codexThreadRow.waitForExistence(timeout: 15))
    XCTAssertFalse(app.buttons["thread-\(convBeta)"].exists, "Antigravity threads must stay isolated from Codex sidebar")
    screenshot(app, "06-codex-regression")
  }
}
