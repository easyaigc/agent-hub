import XCTest

final class ScheduledTasksUITests: XCTestCase {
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

  @MainActor func testScheduledTasksLiveEndToEndViews() throws {
    let env = ProcessInfo.processInfo.environment
    guard let endpoint = env["SCHED_TEST_ENDPOINT"], !endpoint.isEmpty,
          let token = env["SCHED_TEST_TOKEN"], !token.isEmpty else {
      throw XCTSkip("Set SCHED_TEST_ENDPOINT and SCHED_TEST_TOKEN for live scheduled-tasks UI acceptance")
    }
    let shotDir = env["SCHED_TEST_SCREENSHOT_DIR"]

    app.launchArguments = ["-ui-testing", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
    app.launch()

    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    func dismissSystemPrompts() {
      for title in ["以后", "Not Now", "暂不", "以后再说", "取消"] {
        let sbBtn = springboard.buttons[title].firstMatch
        if sbBtn.exists && sbBtn.isHittable { sbBtn.tap() }
      }
    }
    dismissSystemPrompts()

    // 1. Connect to live isolated Host via real Add Client flow (unless already connected)
    let clientSwitch = app.buttons["client-switch"].firstMatch
    XCTAssertTrue(clientSwitch.waitForExistence(timeout: 25), "Client switch button should appear")
    if !clientSwitch.label.contains("AcceptanceMac") {
      clientSwitch.tap()

      let addBtn = app.buttons["add-client"].firstMatch
      XCTAssertTrue(addBtn.waitForExistence(timeout: 10), "Add client button should appear")
      addBtn.tap()

      let methodBtn = app.buttons["client-connection-method"].firstMatch
      XCTAssertTrue(methodBtn.waitForExistence(timeout: 10), "Connection method menu should appear")
      methodBtn.tap()

      let manualBtn = app.buttons["手动连接"].firstMatch
      XCTAssertTrue(manualBtn.waitForExistence(timeout: 5), "Manual connection option should appear")
      manualBtn.tap()

      let nameField = app.textFields["client-name"].firstMatch
      if nameField.waitForExistence(timeout: 4) {
        nameField.tap()
        nameField.typeText("AcceptanceMac")
      }

      let addrField = app.textFields["client-address"].firstMatch
      for _ in 0..<3 where !addrField.waitForExistence(timeout: 3) {
        app.swipeUp()
      }
      XCTAssertTrue(addrField.waitForExistence(timeout: 8), "Client address field should appear")
      addrField.tap()
      addrField.typeText(endpoint)

      let tokenField = app.secureTextFields["client-token"].firstMatch
      XCTAssertTrue(tokenField.waitForExistence(timeout: 5))
      tokenField.tap()
      tokenField.typeText(token)

      let connectBtn = app.buttons["connect-client"].firstMatch
      for _ in 0..<3 where !connectBtn.isHittable {
        app.swipeUp()
      }
      XCTAssertTrue(connectBtn.waitForExistence(timeout: 5))
      connectBtn.tap()
    }

    // Dismiss Clients sheet or iOS system "保存密码?" alert if presented after adding client
    let sidebarBtn = app.buttons["open-sidebar"].firstMatch
    for _ in 0..<12 {
      dismissSystemPrompts()
      for title in ["以后", "Not Now", "暂不"] {
        let appBtn = app.buttons[title].firstMatch
        if appBtn.exists && appBtn.isHittable { appBtn.tap() }
      }
      if sidebarBtn.exists && sidebarBtn.isHittable {
        sleep(1)
        dismissSystemPrompts()
        for title in ["以后", "Not Now", "暂不"] {
          let appBtn = app.buttons[title].firstMatch
          if appBtn.exists && appBtn.isHittable { appBtn.tap() }
        }
        if sidebarBtn.isHittable { break }
      }
      let confirmBtn = app.buttons["confirm-client-address"].firstMatch
      if confirmBtn.exists && confirmBtn.isHittable {
        confirmBtn.tap()
      }
      let doneBtn = app.buttons["完成"].firstMatch
      if doneBtn.exists && doneBtn.isHittable {
        doneBtn.tap()
      }
      sleep(1)
    }
    XCTAssertTrue(sidebarBtn.waitForExistence(timeout: 15), "Sidebar button should return after connecting")
    if !sidebarBtn.isHittable {
      saveScreenshot("ios-debug-after-connect", to: shotDir)
    }
    XCTAssertTrue(sidebarBtn.isHittable, "Sidebar button must be hittable after closing Clients sheet")
    sidebarBtn.tap()

    // 2. Verify sidebar entry & capture
    let schedEntry = app.buttons["sidebar-scheduled-tasks"]
    XCTAssertTrue(schedEntry.waitForExistence(timeout: 10), "Sidebar scheduled-tasks entry must appear")
    saveScreenshot("ios-01-sidebar-entry", to: shotDir)
    schedEntry.tap()

    // 3. Day View: wait for real seeded task card from live Host
    let morningTask = app.staticTexts["每日早报与线上监控汇总"]
    XCTAssertTrue(morningTask.waitForExistence(timeout: 15), "Seeded scheduled task should load from live Host")
    sleep(1)
    saveScreenshot("ios-02-day-view", to: shotDir)

    // 4. Week View
    let weekSeg = app.buttons["周"]
    if weekSeg.waitForExistence(timeout: 5) {
      weekSeg.tap()
      sleep(1)
      saveScreenshot("ios-03-week-view", to: shotDir)
    }

    // 5. Full List View
    let listSeg = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "列表")).firstMatch
    XCTAssertTrue(listSeg.waitForExistence(timeout: 5), "List view segment should exist")
    listSeg.tap()
    sleep(1)
    XCTAssertTrue(app.staticTexts["夜间日志与账单对账"].waitForExistence(timeout: 8))
    saveScreenshot("ios-04-list-view", to: shotDir)

    // 6. Task Detail & Execution History Sheet
    app.staticTexts["每日早报与线上监控汇总"].firstMatch.tap()
    XCTAssertTrue(app.staticTexts["执行历史 (1)"].waitForExistence(timeout: 10) || app.staticTexts["任务配置"].waitForExistence(timeout: 10))
    sleep(1)
    saveScreenshot("ios-05-detail-history", to: shotDir)

    let closeBtn = app.buttons["关闭"]
    if closeBtn.waitForExistence(timeout: 5) {
      closeBtn.tap()
      sleep(1)
    }

    // 7. Create Task Sheet (hybrid completion mode, NO manual duration field)
    let createBtn = app.buttons["scheduled-tasks-create"]
    XCTAssertTrue(createBtn.waitForExistence(timeout: 5), "Create button should exist")
    createBtn.tap()
    XCTAssertTrue(app.navigationBars["新建定时任务"].waitForExistence(timeout: 8))
    sleep(1)
    saveScreenshot("ios-06-create-sheet", to: shotDir)
  }
  // Run only against the isolated loopback fixture. The fixture rejects writes after
  // recording them, so no scheduler or external model receives this synthetic text.
  @MainActor func testScheduleConsentLoopback() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let raw = env["ANTIGRAVITY_SHARED_CHAT_FIXTURE"] ?? env["TEST_RUNNER_ANTIGRAVITY_SHARED_CHAT_FIXTURE"],
          let url = URL(string: raw) else { throw XCTSkip("Requires isolated loopback fixture") }
    let (data, _) = try await URLSession.shared.data(from: url)
    let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: String])
    let endpoint = try XCTUnwrap(fixture["endpoint"])
    XCTAssertTrue(endpoint.hasPrefix("http://127.0.0.1:"))
    let token = try XCTUnwrap(fixture["token"])
    let evidence = try XCTUnwrap(fixture["evidenceUrl"].flatMap(URL.init(string:)))
    func posts() async throws -> [[String: Any]] {
      let (data, _) = try await URLSession.shared.data(from: evidence)
      let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
      return try XCTUnwrap(json["schedulePosts"] as? [[String: Any]])
    }
    func fill(_ field: XCUIElement, _ value: String) {
      field.tap()
      let previous = field.value as? String ?? ""
      if !previous.isEmpty { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: previous.count)) }
      field.typeText(value)
      if app.buttons["完成输入"].isHittable { app.buttons["完成输入"].tap() }
    }
    func reveal(_ element: XCUIElement) {
      for _ in 0..<8 where !element.isHittable { app.swipeUp() }
    }
    app.launchArguments = ["-ui-testing", "-AppleLanguages", "(zh-Hans)", "-AppleLocale", "zh_CN"]
    app.launch()
    XCTAssertTrue(app.buttons["client-switch"].waitForExistence(timeout: 30))
    app.buttons["client-switch"].tap()
    let add = app.buttons["add-client"]
    XCTAssertTrue(add.waitForExistence(timeout: 15)); add.tap()
    let method = app.buttons["client-connection-method"]
    XCTAssertTrue(method.waitForExistence(timeout: 15)); method.tap()
    let manual = app.buttons["手动连接"].firstMatch
    XCTAssertTrue(manual.waitForExistence(timeout: 8)); manual.tap()
    let address = app.textFields["client-address"]
    XCTAssertTrue(address.waitForExistence(timeout: 10)); fill(address, endpoint)
    let secret = app.secureTextFields["client-token"]
    XCTAssertTrue(secret.waitForExistence(timeout: 10)); fill(secret, token)
    let connect = app.buttons["connect-client"]; reveal(connect); connect.tap()
    let connected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: secret)
    XCTAssertEqual(XCTWaiter.wait(for: [connected], timeout: 30), .completed)
    for title in ["以后", "Not Now", "暂不", "完成"] {
      let button = app.buttons[title].firstMatch
      if button.exists && button.isHittable { button.tap() }
    }
    let sidebar = app.buttons["open-sidebar"]
    XCTAssertTrue(sidebar.waitForExistence(timeout: 20)); sidebar.tap()
    let entry = app.buttons["sidebar-scheduled-tasks"]
    XCTAssertTrue(entry.waitForExistence(timeout: 10)); entry.tap()
    let create = app.buttons["scheduled-tasks-create"]
    XCTAssertTrue(create.waitForExistence(timeout: 15)); create.tap()
    XCTAssertTrue(app.navigationBars["新建定时任务"].waitForExistence(timeout: 10))
    let name = app.textFields["任务名称"]
    XCTAssertTrue(name.waitForExistence(timeout: 5)); name.tap(); name.typeText("Synthetic consent test")
    let prompt = app.textViews.firstMatch; reveal(prompt)
    XCTAssertTrue(prompt.waitForExistence(timeout: 10)); prompt.tap(); prompt.typeText("[synthetic schedule marker]")
    let save = app.buttons["保存"]
    XCTAssertTrue(save.waitForExistence(timeout: 5)); XCTAssertTrue(save.isEnabled); save.tap()
    let decline = app.buttons["ai-sharing-decline"]
    XCTAssertTrue(app.navigationBars["AI 数据共享"].waitForExistence(timeout: 10), "First save must request consent")
    reveal(decline)
    XCTAssertTrue(decline.waitForExistence(timeout: 5))
    let count0 = try await posts().count
    XCTAssertEqual(count0, 0, "First save must not send")
    reveal(decline); decline.tap()
    XCTAssertTrue(name.waitForExistence(timeout: 5)); XCTAssertEqual(name.value as? String, "Synthetic consent test")
    XCTAssertTrue((prompt.value as? String ?? "").contains("[synthetic schedule marker]"))
    let count1 = try await posts().count
    XCTAssertEqual(count1, 0, "Decline must not send")
    save.tap()
    let allow = app.buttons["ai-sharing-allow"]
    XCTAssertTrue(app.navigationBars["AI 数据共享"].waitForExistence(timeout: 10)); reveal(allow)
    XCTAssertTrue(allow.waitForExistence(timeout: 5)); allow.tap()
    XCTAssertTrue(name.waitForExistence(timeout: 5))
    let count2 = try await posts().count
    XCTAssertEqual(count2, 0, "Allow only records permission")
    save.tap()
    let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
      self.app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'Synthetic fixture rejection'")).firstMatch.exists
    }, object: app)
    _ = XCTWaiter.wait(for: [expectation], timeout: 10)
    let sent = try await posts()
    XCTAssertEqual(sent.count, 1, "Second save sends exactly once")
    XCTAssertEqual(sent.first?["prompt"] as? String, "[synthetic schedule marker]")
    XCTAssertEqual(sent.first?["agent"] as? String, "antigravity")
    let agent = app.buttons.matching(NSPredicate(format: "label CONTAINS '执行 Agent'")).firstMatch
    for _ in 0..<8 where !agent.isHittable { app.swipeDown() }
    XCTAssertTrue(agent.waitForExistence(timeout: 5)); agent.tap()
    let codex = app.buttons["Codex"].firstMatch
    XCTAssertTrue(codex.waitForExistence(timeout: 5)); codex.tap()
    save.tap()
    XCTAssertTrue(app.navigationBars["AI 数据共享"].waitForExistence(timeout: 10), "Changing Agent requires new consent")
    reveal(decline); XCTAssertTrue(decline.waitForExistence(timeout: 5))
    let count3 = try await posts().count
    XCTAssertEqual(count3, 1, "Changing Agent must not send before consent")
    reveal(decline); decline.tap()
  }

}
