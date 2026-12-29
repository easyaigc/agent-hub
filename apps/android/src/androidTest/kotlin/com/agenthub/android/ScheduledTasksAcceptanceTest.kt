package com.agenthub.android

import android.graphics.Bitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Assume
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule
import java.io.File
import java.io.FileOutputStream

/** Live Scheduled Tasks acceptance test on Android against an isolated Host Agent. */
class ScheduledTasksAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private val session get() = ui.activity.session
    private var admitted = false

    private fun args() = InstrumentationRegistry.getArguments()

    private fun requireAdmitted() {
        val enabled = args().getString("scheduledTasksAcceptance") == "1"
        Assume.assumeTrue("Explicit scheduledTasksAcceptance=1 instrumentation arg required", enabled)
        val pkg = InstrumentationRegistry.getInstrumentation().targetContext.packageName
        check(pkg == "com.easyai.agenthub.android.acceptance") {
            "Isolated acceptance package required, got $pkg"
        }
        admitted = true
    }

    @After
    fun tearDown() {
        if (admitted) {
            ui.runOnIdle {
                session.resetAcceptance()
            }
        }
    }

    private fun hasTag(tag: String): Boolean =
        ui.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    private fun hasText(text: String, substring: Boolean = false): Boolean =
        ui.onAllNodesWithText(text, substring = substring, useUnmergedTree = true)
            .fetchSemanticsNodes().isNotEmpty()

    private fun waitForTag(tag: String, timeoutMs: Long = 20_000L) {
        ui.waitUntil(timeoutMs) { hasTag(tag) }
    }

    private fun waitForText(text: String, substring: Boolean = false, timeoutMs: Long = 20_000L) {
        ui.waitUntil(timeoutMs) { hasText(text, substring) }
    }

    private fun saveScreenshot(name: String, captureDialog: Boolean = false) {
        ui.waitForIdle()
        val inst = InstrumentationRegistry.getInstrumentation()
        val outDir = File(inst.targetContext.getExternalFilesDir(null), "sched-acceptance")
        outDir.mkdirs()
        val bmp = if (captureDialog) {
            ui.onNode(isDialog()).captureToImage().asAndroidBitmap()
        } else {
            ui.onRoot().captureToImage().asAndroidBitmap()
        }
        FileOutputStream(File(outDir, "$name.png")).use { out ->
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        }
        bmp.recycle()
    }

    @Test
    fun scheduledTasksLiveEndToEndViews() = runBlocking {
        requireAdmitted()
        val endpoint = requireNotNull(args().getString("schedEndpoint")) { "Missing schedEndpoint" }
        val token = requireNotNull(args().getString("schedToken")) { "Missing schedToken" }

        // 1. Connect real session to live isolated Host on Main thread
        withContext(Dispatchers.Main) {
            session.connect("定时任务验收机", endpoint, token, null)
        }
        delay(1000)

        // 2. Open Sidebar -> verify Scheduled Tasks entry -> screenshot
        waitForTag("open-sidebar")
        ui.onNodeWithTag("open-sidebar").performClick()
        waitForTag("sidebar-scheduled-tasks")
        delay(400)
        saveScreenshot("android-01-sidebar-entry")

        // 3. Open Scheduled Tasks -> Day View
        ui.onNodeWithTag("sidebar-scheduled-tasks").performClick()
        waitForTag("scheduled-tasks-page")
        waitForText("每日早报与线上监控汇总")
        delay(500)
        saveScreenshot("android-02-day-view", captureDialog = true)

        // 4. Switch to Week View
        ui.onNodeWithText("周").performClick()
        delay(700)
        saveScreenshot("android-03-week-view", captureDialog = true)

        // 5. Switch to Full List View
        waitForText("列表(", substring = true)
        ui.onAllNodesWithText("列表(", substring = true).onFirst().performClick()
        waitForText("夜间日志与账单对账")
        delay(500)
        saveScreenshot("android-04-list-view", captureDialog = true)

        // 6. Open Task Detail & Execution History
        ui.onAllNodesWithText("每日早报与线上监控汇总").onFirst().performClick()
        waitForText("执行历史", substring = true)
        delay(600)
        saveScreenshot("android-05-detail-history", captureDialog = true)

        ui.onNodeWithText("← 返回").performClick()
        waitForTag("scheduled-tasks-create")
        delay(300)

        // 7. Open Create Editor (hybrid completion mode, NO manual duration field)
        ui.onNodeWithTag("scheduled-tasks-create").performClick()
        waitForText("新建定时任务")
        assertTrue(hasText("混合自动", substring = true))
        delay(500)
        saveScreenshot("android-06-create-sheet", captureDialog = true)
    }
}
