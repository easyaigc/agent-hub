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

  @MainActor private func openChatMenuItem(_ app: XCUIApplication, id: String, label: String, timeout: TimeInterval = 12) -> XCUIElement {
    let menu = app.buttons["chat-menu"]
    XCTAssertTrue(menu.waitForExistence(timeout: 10))
    menu.tap()
    let predicate = NSPredicate(format: "identifier == %@ OR label == %@", id, label)
    let item = app.buttons.matching(predicate).firstMatch
    if !item.waitForExistence(timeout: 5) {
      menu.tap()
    }
    XCTAssertTrue(item.waitForExistence(timeout: timeout), "Missing chat menu item \(id)/\(label). Hierarchy:\n\(app.debugDescription)")
    return item
  }

  @MainActor private func dismissSystemPasswordOffer(_ app: XCUIApplication) {
    let roots = [XCUIApplication(bundleIdentifier: "com.apple.springboard"), app]
    let title = NSPredicate(format: "label CONTAINS '保存密码' OR label CONTAINS 'Save Password'")
    var presenter: XCUIApplication?
    let offered = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
      presenter = roots.first { $0.staticTexts.matching(title).firstMatch.exists }
      return presenter != nil
    }, object: app)
    if XCTWaiter.wait(for: [offered], timeout: 10) == .completed, let presenter {
      let offer = presenter.staticTexts.matching(title).firstMatch
      let later = presenter.buttons.matching(NSPredicate(
        format: "label == '以后' OR label == 'Not Now'")).firstMatch
      for _ in 0..<2 {
        var previousFrame = CGRect.null
        let stable = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
          guard later.exists, later.isHittable, later.isEnabled else { return false }
          let frame = later.frame
          let unchanged = frame == previousFrame && !frame.isEmpty
          previousFrame = frame
          return unchanged
        }, object: later)
        if XCTWaiter.wait(for: [stable], timeout: 10) == .completed {
          later.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
          let dismissed = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == false"), object: offer)
          if XCTWaiter.wait(for: [dismissed], timeout: 3) == .completed { return }
        }
      }
    }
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
    let convGamma = fixture["convGamma"]
    let projectId = try XCTUnwrap(fixture["projectId"])
    let emptyProjectId = fixture["emptyProjectId"]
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
      if !qrField.waitForExistence(timeout: 6) {
        methodButton.tap()
        if qrButton.waitForExistence(timeout: 6) { qrButton.tap() }
      }
      XCTAssertTrue(qrField.waitForExistence(timeout: 15), "Missing client-qr-description. Hierarchy:\n\(app.debugDescription)")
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
      dismissSystemPasswordOffer(app)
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
    for _ in 0..<5 where !agyCard.isHittable { app.swipeUp() }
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

    // 3. Open sidebar, verify real projects (codex-manage + empty project) and two conversations, tap Alpha conversation
    XCTAssertTrue(app.buttons["open-sidebar"].waitForExistence(timeout: 10))
    app.buttons["open-sidebar"].tap()

    let projectRow = app.buttons["project-\(projectId)"]
    XCTAssertTrue(projectRow.waitForExistence(timeout: 20))
    if let emptyProjectId, !emptyProjectId.isEmpty {
      let emptyProjectRow = app.buttons["project-\(emptyProjectId)"]
      XCTAssertTrue(emptyProjectRow.waitForExistence(timeout: 10), "Empty Antigravity project must appear in sidebar catalog")
    }
    let alphaRow = app.buttons["thread-\(convAlpha)"].exists ? app.buttons["thread-\(convAlpha)"] : app.buttons["recent-thread-\(convAlpha)"]
    if !alphaRow.exists {
      projectRow.tap()
    }
    let alphaTarget = app.buttons["thread-\(convAlpha)"].exists ? app.buttons["thread-\(convAlpha)"] : app.buttons["recent-thread-\(convAlpha)"]
    XCTAssertTrue(alphaTarget.waitForExistence(timeout: 15))
    let betaTarget = app.buttons["thread-\(convBeta)"].exists ? app.buttons["thread-\(convBeta)"] : app.buttons["recent-thread-\(convBeta)"]
    XCTAssertTrue(betaTarget.waitForExistence(timeout: 15))
    XCTAssertTrue((alphaTarget.value as? String)?.contains("后台执行中") == true, "Expected background activity on the idle parent")
    XCTAssertEqual(betaTarget.value as? String, "2d")
    screenshot(app, "02-antigravity-sidebar-list")

    alphaTarget.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing alpha prompt")).firstMatch.waitForExistence(timeout: 20))
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing alpha reply")).firstMatch.waitForExistence(timeout: 20))
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing alpha sys notice")).firstMatch.waitForExistence(timeout: 15))
    XCTAssertTrue(app.descendants(matching: .any)["runtime-background"].waitForExistence(timeout: 10))
    screenshot(app, "03-antigravity-alpha-history")

    // 3a. Load earlier history pages (local window + intermediate remote page + oldest page)
    // and confirm neither stale-history errors nor host disconnects occur.
    let historyScroll = app.scrollViews.firstMatch
    let oldestMessage = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Alpha history item 0")).firstMatch
    let historyStart = app.staticTexts["history-start"]
    for _ in 0..<24 {
      if historyStart.exists || oldestMessage.exists { break }
      let remoteMore = app.buttons["history-more"]
      if remoteMore.exists && remoteMore.isHittable {
        remoteMore.tap()
        Thread.sleep(forTimeInterval: 0.9)
        XCTAssertFalse(app.alerts["无法完成操作"].exists, "Unexpected error alert while loading earlier Antigravity history")
        continue
      }
      let localMore = app.buttons["history-local-more"]
      if localMore.exists && localMore.isHittable {
        localMore.tap()
        Thread.sleep(forTimeInterval: 0.4)
        continue
      }
      if historyScroll.exists {
        historyScroll.swipeDown(velocity: .fast)
      } else {
        app.swipeDown(velocity: .fast)
      }
      Thread.sleep(forTimeInterval: 0.25)
    }
    XCTAssertFalse(app.alerts["无法完成操作"].exists, "Error alert appeared after loading earlier Antigravity history")
    XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "聊天历史已变化")).firstMatch.exists, "Stale history error must not appear")
    XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "等待重新连接")).firstMatch.exists, "Host disconnected after loading earlier Antigravity history")
    XCTAssertTrue(oldestMessage.waitForExistence(timeout: 15) || historyStart.waitForExistence(timeout: 5), "Expected oldest Antigravity message after paging to top")
    screenshot(app, "03a-antigravity-alpha-oldest-history")

    // 3b. Verify in-chat history search (/v1/antigravity/search-history)
    openChatMenuItem(app, id: "chat-search", label: "在聊天中查找").tap()
    let searchField = app.descendants(matching: .any).matching(identifier: "chat-search-query").firstMatch
    XCTAssertTrue(searchField.waitForExistence(timeout: 10))
    searchField.tap()
    searchField.typeText("Existing alpha")
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing alpha prompt")).firstMatch.waitForExistence(timeout: 15))
    app.buttons["chat-search-close"].tap()

    // 3c. Verify Antigravity models list (/v1/antigravity/models)
    openChatMenuItem(app, id: "模型、推理与权限", label: "模型、推理与权限").tap()
    let modelPicker = app.descendants(matching: .any).matching(identifier: "model-picker").firstMatch
    XCTAssertTrue(modelPicker.waitForExistence(timeout: 15))
    let genDone = app.buttons["generation-done"]
    XCTAssertTrue(genDone.waitForExistence(timeout: 10))
    genDone.tap()

    // 4. Switch to Beta conversation, read history, send plain text with standard semantics
    app.buttons["open-sidebar"].tap()
    let alphaAfterSwitch = app.buttons["thread-\(convAlpha)"].exists ? app.buttons["thread-\(convAlpha)"] : app.buttons["recent-thread-\(convAlpha)"]
    XCTAssertTrue(alphaAfterSwitch.waitForExistence(timeout: 15))
    XCTAssertEqual(alphaAfterSwitch.label, "Antigravity Alpha", "Selected thread title must remain visible immediately after switching")
    let betaRow = app.buttons["thread-\(convBeta)"].exists ? app.buttons["thread-\(convBeta)"] : app.buttons["recent-thread-\(convBeta)"]
    XCTAssertTrue(betaRow.waitForExistence(timeout: 15))
    betaRow.tap()
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Existing beta reply")).firstMatch.waitForExistence(timeout: 20))

    openChatMenuItem(app, id: "模型、推理与权限", label: "模型、推理与权限").tap()
    XCTAssertTrue(modelPicker.waitForExistence(timeout: 10))
    modelPicker.tap()
    let carbon = app.buttons["Gemini Carbon"].firstMatch
    XCTAssertTrue(carbon.waitForExistence(timeout: 5))
    carbon.tap()
    app.descendants(matching: .any).matching(identifier: "effort-picker").firstMatch.tap()
    app.buttons["高"].firstMatch.tap()
    genDone.tap()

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

    let color = app.buttons["question-option-q0-AH-BLUE"].firstMatch
    XCTAssertTrue(color.waitForExistence(timeout: 20), "Missing blocking question")
    color.tap()
    app.buttons["answer-question"].firstMatch.tap()
    let deny = app.buttons["approval-deny"].firstMatch
    XCTAssertTrue(deny.waitForExistence(timeout: 20), "Missing command permission")
    deny.tap()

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

    // 4b. Verify chat management on Beta: delete is hidden, pin and rename work end-to-end
    let pinButton = openChatMenuItem(app, id: "chat-pin", label: "置顶")
    XCTAssertFalse(app.buttons["chat-delete"].exists || app.buttons["删除"].exists, "Destructive remote delete must stay hidden for Antigravity")
    XCTAssertEqual(
      XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: pinButton)], timeout: 15),
      .completed)
    pinButton.tap()
    sleep(1)

    openChatMenuItem(app, id: "chat-rename", label: "重命名").tap()
    let renameField = app.descendants(matching: .any).matching(identifier: "chat-rename-title").firstMatch
    XCTAssertTrue(renameField.waitForExistence(timeout: 10))
    replace(renameField, with: "Beta Renamed")
    let renameSave = app.buttons["chat-rename-save"]
    XCTAssertTrue(renameSave.waitForExistence(timeout: 10))
    renameSave.tap()
    let renameClosed = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "exists == false"),
      object: renameField)
    XCTAssertEqual(XCTWaiter.wait(for: [renameClosed], timeout: 20), .completed)

    // 4c. Verify empty thread creation + first message send + archive
    app.buttons["open-sidebar"].tap()
    let newChatButton = app.buttons["sidebar-new"]
    XCTAssertTrue(newChatButton.waitForExistence(timeout: 10))
    newChatButton.tap()
    let chooseProject = app.buttons["choose-project-\(projectId)"].exists
      ? app.buttons["choose-project-\(projectId)"]
      : app.buttons["choose-recent-project-\(projectId)"]
    XCTAssertTrue(chooseProject.waitForExistence(timeout: 15))
    chooseProject.tap()

    let newInput = app.descendants(matching: .any).matching(identifier: "composer-input").firstMatch
    XCTAssertTrue(newInput.waitForExistence(timeout: 15))
    newInput.tap()
    newInput.typeText("Hello created Antigravity")
    let newSend = app.buttons["send-message"]
    XCTAssertEqual(
      XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: newSend)], timeout: 15),
      .completed)
    newSend.tap()
    let createdReply = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Antigravity created live reply")).firstMatch
    if !createdReply.waitForExistence(timeout: 30) {
      XCTFail("Missing created thread live reply. Hierarchy:\n\(app.debugDescription)")
    }

    // Archive the newly created conversation
    openChatMenuItem(app, id: "chat-archive", label: "归档").tap()
    sleep(1)

    // 4d. Verify running Antigravity conversation: queue, cancel, promote (hook steer), and soft-stop
    if let convGamma, !convGamma.isEmpty {
      app.buttons["open-sidebar"].tap()
      let gammaRow = app.buttons["thread-\(convGamma)"].exists
        ? app.buttons["thread-\(convGamma)"]
        : app.buttons["recent-thread-\(convGamma)"]
      XCTAssertTrue(gammaRow.waitForExistence(timeout: 15), "Missing convGamma row in sidebar")
      gammaRow.tap()

      XCTAssertTrue(
        app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Long running desktop task")).firstMatch.waitForExistence(timeout: 20),
        "Missing convGamma initial task text",
      )
      let stopButton = app.buttons["stop-turn"]
      XCTAssertTrue(stopButton.waitForExistence(timeout: 15), "Stop button must be visible when Antigravity hook stop capability is advertised")
      XCTAssertTrue(stopButton.isEnabled, "Stop button must be enabled on running Antigravity turn")

      // Queue item 1 (will be cancelled)
      let gammaInput = app.descendants(matching: .any).matching(identifier: "composer-input").firstMatch
      XCTAssertTrue(gammaInput.waitForExistence(timeout: 10))
      gammaInput.tap()
      gammaInput.typeText("Queue cancel item")
      let queueSend1 = app.buttons["send-message"]
      XCTAssertEqual(
        XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: queueSend1)], timeout: 15),
        .completed)
      queueSend1.tap()

      let cancelItemText = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Queue cancel item")).firstMatch
      XCTAssertTrue(cancelItemText.waitForExistence(timeout: 15), "First queued item must appear in queued panel")

      // Queue item 2 (will be promoted via execute-queued)
      gammaInput.tap()
      gammaInput.typeText("Queue promote item")
      let queueSend2 = app.buttons["send-message"]
      XCTAssertEqual(
        XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: queueSend2)], timeout: 15),
        .completed)
      queueSend2.tap()

      let promoteItemText = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Queue promote item")).firstMatch
      XCTAssertTrue(promoteItemText.waitForExistence(timeout: 15), "Second queued item must appear in queued panel")
      screenshot(app, "04d-antigravity-queued-items")

      // Cancel first queued item
      let cancelFirstBtn = app.buttons.matching(NSPredicate(format: "label == %@", "取消第 1 条排队指令")).firstMatch
      XCTAssertTrue(cancelFirstBtn.waitForExistence(timeout: 10), "Missing cancel button for queued item 1")
      cancelFirstBtn.tap()
      let cancelGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: cancelItemText)
      XCTAssertEqual(XCTWaiter.wait(for: [cancelGone], timeout: 15), .completed, "Cancelled queued item must disappear")

      // Promote remaining queued item (now #1) via 立即追加
      let executeBtn = app.buttons.matching(NSPredicate(format: "label == %@", "立即执行第 1 条排队指令")).firstMatch
      XCTAssertTrue(executeBtn.waitForExistence(timeout: 10), "Missing execute button for remaining queued item")
      executeBtn.tap()

      let promotedReply = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Antigravity promoted steer reply")).firstMatch
      XCTAssertTrue(promotedReply.waitForExistence(timeout: 20), "Promoted queue item must trigger PreInvocation steer reply")
      screenshot(app, "04e-antigravity-promoted-steer")

      // Tap Stop button to terminate running turn via PostInvocation/Stop hook
      XCTAssertTrue(stopButton.waitForExistence(timeout: 15))
      stopButton.tap()
      let stopNotice = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "已从手机端请求停止当前任务")).firstMatch
      XCTAssertTrue(stopNotice.waitForExistence(timeout: 20), "Soft-stop must render clean stop notice and return turn to idle")
      screenshot(app, "04f-antigravity-soft-stopped")
    }

    // 5. Verify coordination sheet fallback entry from chat menu still works
    openChatMenuItem(app, id: "antigravity-coordination-entry", label: "Antigravity 协调消息与回执").tap()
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

  @MainActor func testReplyTimestampsCodexAndAntigravity() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let rawUrl = env["REPLY_TIMESTAMP_FIXTURE"] ?? env["TEST_RUNNER_REPLY_TIMESTAMP_FIXTURE"],
      let url = URL(string: rawUrl)
    else {
      throw XCTSkip("Requires scripts/reply-timestamp-ios-acceptance.mjs fixture")
    }
    let (data, _) = try await URLSession.shared.data(from: url)
    let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
    let hostId = try XCTUnwrap(fixture["hostId"])
    let endpoint = try XCTUnwrap(fixture["endpoint"])
    let token = try XCTUnwrap(fixture["token"])
    let expectedCodexOlder = try XCTUnwrap(fixture["expectedCodexOlder"])
    let expectedCodex2h = try XCTUnwrap(fixture["expectedCodex2h"])
    let expectedCodex5mZh = try XCTUnwrap(fixture["expectedCodex5mZh"])
    let expectedCodex5mEn = try XCTUnwrap(fixture["expectedCodex5mEn"])
    let expectedAgy2h = try XCTUnwrap(fixture["expectedAgy2h"])
    let expectedAgy12mZh = try XCTUnwrap(fixture["expectedAgy12mZh"])
    let expectedAgyJustNowZh = try XCTUnwrap(fixture["expectedAgyJustNowZh"])
    let screenshotDir = fixture["screenshotDir"]

    let app = XCUIApplication()
    app.launchArguments = ["-ui-testing", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
    app.launch()
    XCTAssertTrue(app.buttons["client-switch"].waitForExistence(timeout: 30))

    // 1. Connect isolated local mock host (Codex + Antigravity)
    app.buttons["client-switch"].tap()
    let addClient = app.buttons["add-client"]
    for _ in 0..<5 where !addClient.isHittable { app.swipeUp() }
    XCTAssertTrue(addClient.waitForExistence(timeout: 15))
    addClient.tap()

    let methodButton = app.buttons["client-connection-method"]
    XCTAssertTrue(methodButton.waitForExistence(timeout: 15))
    let addressField = app.textFields["client-address"]
    for _ in 0..<3 where !addressField.exists {
      methodButton.tap()
      let manualButton = app.buttons["手动连接"].firstMatch
      if manualButton.waitForExistence(timeout: 5) {
        manualButton.tap()
      }
      if addressField.waitForExistence(timeout: 5) { break }
    }
    XCTAssertTrue(addressField.waitForExistence(timeout: 10), "Missing client-address. Hierarchy:\n\(app.debugDescription)")
    replace(addressField, with: endpoint)
    if app.buttons["完成输入"].isHittable { app.buttons["完成输入"].tap() }

    let tokenField = app.secureTextFields["client-token"]
    XCTAssertTrue(tokenField.waitForExistence(timeout: 10))
    replace(tokenField, with: token)
    if app.buttons["完成输入"].isHittable { app.buttons["完成输入"].tap() }

    app.buttons["connect-client"].tap()
    let paired = XCTNSPredicateExpectation(
      predicate: NSPredicate(format: "exists == false"),
      object: app.secureTextFields["client-token"])
    XCTAssertEqual(XCTWaiter.wait(for: [paired], timeout: 30), .completed)
    dismissSystemPasswordOffer(app)

    func saveShot(_ name: String) {
      let shot = app.screenshot()
      let attachment = XCTAttachment(screenshot: shot)
      attachment.name = name
      attachment.lifetime = .keepAlways
      add(attachment)
      if let screenshotDir, !screenshotDir.isEmpty {
        try? shot.pngRepresentation.write(to: URL(fileURLWithPath: screenshotDir).appendingPathComponent("\(name).png"))
      }
    }

    // 2. Verify Codex reply timestamps (older MM/dd HH:mm, 2h ago 24h HH:mm, 5m ago relative)
    let codex5m = app.staticTexts["reply-timestamp-codex-reply-5m"]
    XCTAssertTrue(codex5m.waitForExistence(timeout: 20), "Missing Codex 5m timestamp. Hierarchy:\n\(app.debugDescription)")
    XCTAssertEqual(codex5m.label, expectedCodex5mZh)

    let codex2h = app.staticTexts["reply-timestamp-codex-reply-2h"]
    XCTAssertTrue(codex2h.waitForExistence(timeout: 10))
    XCTAssertEqual(codex2h.label, expectedCodex2h)

    let codexOlder = app.staticTexts["reply-timestamp-codex-reply-older"]
    if !codexOlder.exists {
      app.swipeDown()
    }
    XCTAssertTrue(codexOlder.waitForExistence(timeout: 10))
    XCTAssertEqual(codexOlder.label, expectedCodexOlder)

    // Verify action icons sit right beside the timestamp in the same reply-actions row
    let actionsRow = app.descendants(matching: .any).matching(identifier: "run-reply-actions-codex-reply-5m").firstMatch
    XCTAssertTrue(actionsRow.exists)
    XCTAssertTrue(actionsRow.buttons["copy-reply"].exists)
    XCTAssertTrue(actionsRow.buttons["share-reply"].exists)
    saveShot("01-ios-codex-timestamps-zh")

    // 3. Switch to Antigravity card and verify Antigravity transcript timestamps
    app.buttons["client-switch"].tap()
    let agyCard = app.buttons["client-antigravity-\(hostId)"]
    XCTAssertTrue(agyCard.waitForExistence(timeout: 15))
    for _ in 0..<5 where !agyCard.isHittable { app.swipeUp() }
    agyCard.tap()

    let agyJustNow = app.staticTexts["reply-timestamp-agy-msg-5"]
    XCTAssertTrue(agyJustNow.waitForExistence(timeout: 25), "Missing Antigravity just-now timestamp. Hierarchy:\n\(app.debugDescription)")
    XCTAssertEqual(agyJustNow.label, expectedAgyJustNowZh)

    let agy12m = app.staticTexts["reply-timestamp-agy-msg-3"]
    XCTAssertTrue(agy12m.waitForExistence(timeout: 10))
    XCTAssertEqual(agy12m.label, expectedAgy12mZh)

    let agy2h = app.staticTexts["reply-timestamp-agy-msg-1"]
    if !agy2h.exists {
      app.swipeDown()
    }
    XCTAssertTrue(agy2h.waitForExistence(timeout: 10))
    XCTAssertEqual(agy2h.label, expectedAgy2h)
    saveShot("02-ios-antigravity-timestamps-zh")

    // 4. Switch app language to English and verify relative labels update while 24h stays 24h
    app.buttons["open-sidebar"].tap()
    XCTAssertTrue(app.buttons["open-settings"].waitForExistence(timeout: 10))
    app.buttons["open-settings"].tap()
    XCTAssertTrue(app.buttons["language-picker"].waitForExistence(timeout: 10))
    app.buttons["language-picker"].tap()
    app.buttons["English"].firstMatch.tap()
    XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 5))
    app.buttons["Done"].tap()

    XCTAssertEqual(app.staticTexts["reply-timestamp-agy-msg-5"].label, "Just now")
    XCTAssertEqual(app.staticTexts["reply-timestamp-agy-msg-3"].label, "12m ago")
    saveShot("03-ios-antigravity-timestamps-en")

    app.buttons["client-switch"].tap()
    let codexCard = app.buttons["client-\(hostId)"]
    XCTAssertTrue(codexCard.waitForExistence(timeout: 15))
    codexCard.tap()
    XCTAssertTrue(codex5m.waitForExistence(timeout: 20))
    XCTAssertEqual(codex5m.label, expectedCodex5mEn)
    XCTAssertEqual(codex2h.label, expectedCodex2h)
    saveShot("04-ios-codex-timestamps-en")
  }
}
