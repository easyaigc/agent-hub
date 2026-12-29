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
}
