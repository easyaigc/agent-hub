package com.agenthub.android

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.lifecycle.Lifecycle
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assume
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule
import java.net.HttpURLConnection
import java.net.URI

/**
 * Isolated real-emulator acceptance for F76 (Android Dev Service Preview).
 * Connects to a live Host backed by the production @codex-manage/dev-preview engine
 * and a live local HTTP + API + WebSocket dev server.
 */
class DevServicePreviewAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private val session get() = ui.activity.session
    private var admitted = false

    private fun args() = InstrumentationRegistry.getArguments()

    private fun requireAdmitted(): Boolean {
        val enabled = args().getString("devPreviewAcceptance") == "1"
        Assume.assumeTrue("Explicit devPreviewAcceptance=1 instrumentation arg required", enabled)
        val pkg = InstrumentationRegistry.getInstrumentation().targetContext.packageName
        check(pkg == "com.easyai.agenthub.android.acceptance") {
            "Isolated acceptance package required, got $pkg"
        }
        admitted = true
        return true
    }

    @After
    fun tearDown() {
        if (admitted) {
            ui.runOnIdle { session.resetAcceptance() }
        }
    }

    private suspend fun waitUntil(timeoutMs: Long = 20_000L, checkBlock: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!withContext(Dispatchers.Main) { checkBlock() }) {
                delay(50)
            }
        }
    }

    private fun hasTag(tag: String): Boolean =
        ui.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    private fun waitForTag(tag: String, timeoutMs: Long = 20_000L) {
        try {
            ui.waitUntil(timeoutMs) { hasTag(tag) }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            val errNodes = ui.onAllNodesWithTag("dev-preview-error", useUnmergedTree = true).fetchSemanticsNodes()
            val errText = errNodes.joinToString("; ") { it.config.toString() }
            val pausedNodes = ui.onAllNodesWithTag("dev-preview-paused", useUnmergedTree = true).fetchSemanticsNodes().size
            throw AssertionError("waitForTag('$tag') timed out. errNodes=[$errText], paused=$pausedNodes", failure)
        }
    }

    private fun waitForTagGone(tag: String, timeoutMs: Long = 20_000L) {
        ui.waitUntil(timeoutMs) { !hasTag(tag) }
    }

    private fun fetchAdminJson(url: String, method: String = "GET", body: JSONObject? = null): JSONObject {
        val conn = URI(url).toURL().openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = method
            conn.connectTimeout = 5_000
            conn.readTimeout = 5_000
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = conn.responseCode
            check(code == 200) { "$method $url failed with $code" }
            JSONObject(conn.inputStream.bufferedReader().readText())
        } finally {
            conn.disconnect()
        }
    }

    @Test
    fun devServicePreviewEndToEnd() {
        if (!requireAdmitted()) return
        val a = args()
        val endpoint = requireNotNull(a.getString("devPreviewEndpoint"))
        val token = requireNotNull(a.getString("devPreviewToken"))
        val devPort = requireNotNull(a.getString("devPreviewDevPort"))
        val adminUrl = requireNotNull(a.getString("devPreviewAdminUrl"))

        ui.waitUntil(30_000) { !session.restoring }
        runBlocking {
            withContext(Dispatchers.Main) {
                session.resetAcceptance()
                session.changeLanguage("zh-Hans")
                session.connect("F76 Dev Host", endpoint, token)
            }
            waitUntil { !session.loading && session.threads.isNotEmpty() }
            withContext(Dispatchers.Main) {
                session.selectThread(session.threads.first())
            }
            waitUntil { !session.historyLoading && session.messages.isNotEmpty() && session.supportsDevPreview }
        }

        // 1. Open from Chat Menu ("开发服务") using numeric port shortcut
        ui.onNodeWithTag("chat-menu").performClick()
        waitForTag("dev-services-entry")
        ui.onNodeWithTag("dev-services-entry").performClick()
        waitForTag("dev-service-address")
        ui.onNodeWithTag("dev-service-address").performTextClearance()
        ui.onNodeWithTag("dev-service-address").performTextInput(devPort)
        ui.onNodeWithTag("dev-service-open").performClick()
        waitForTag("dev-preview-web")

        // Wait until real WebView loads /, executes POST /api/ping, and completes WebSocket ACK
        runBlocking {
            withTimeout(25_000L) {
                while (true) {
                    val state = fetchAdminJson("$adminUrl/state")
                    if (state.getInt("homeLoads") >= 1 &&
                        state.getInt("apiPosts") >= 1 &&
                        state.getInt("wsAcks") >= 1
                    ) {
                        assertFalse("Host cookie or token leaked to WebView JS", state.getBoolean("credentialLeaked"))
                        assertEquals(1, state.getInt("activeLeases"))
                        break
                    }
                    delay(150)
                }
            }
        }

        // 2. Verify reload button actually reloads through the tunnel
        val loadsBeforeReload = fetchAdminJson("$adminUrl/state").getInt("homeLoads")
        ui.onNodeWithTag("dev-preview-reload").performClick()
        runBlocking {
            withTimeout(15_000L) {
                while (fetchAdminJson("$adminUrl/state").getInt("homeLoads") <= loadsBeforeReload) {
                    delay(150)
                }
            }
        }

        // 3. Close menu-opened preview and verify Host lease is cleanly revoked
        ui.onNodeWithTag("dev-preview-close").performClick()
        waitForTagGone("dev-preview-web")
        runBlocking {
            withTimeout(15_000L) {
                while (fetchAdminJson("$adminUrl/state").getInt("activeLeases") != 0) {
                    delay(100)
                }
            }
        }

        // 4. Open from chat message localhost link (http://localhost:<devPort>/subpage?step=2)
        val linkNode = ui.onNodeWithTag("markdown-dev-link-msg-0").performScrollTo().assertIsDisplayed()
        var layout: TextLayoutResult? = null
        linkNode.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { get ->
            val result = mutableListOf<TextLayoutResult>()
            get(result)
            layout = result.single()
        }
        linkNode.performTouchInput { click(checkNotNull(layout).getBoundingBox(2).center) }
        waitForTag("dev-service-address")
        ui.onNodeWithTag("dev-service-address").assertTextContains("http://localhost:$devPort/subpage?step=2", substring = true)
        ui.onNodeWithTag("dev-service-open").performClick()
        waitForTag("dev-preview-web")

        // Wait until /subpage?step=2 loads and triggers an external link attempt (blocked by same-origin guard)
        runBlocking {
            withTimeout(20_000L) {
                while (fetchAdminJson("$adminUrl/state").getInt("subpageLoads") < 1) {
                    delay(150)
                }
            }
        }
        // The subpage triggers window.location = 'https://example.com/blocked' after 250ms;
        // verify Android WebView blocks external navigation with exact product copy.
        ui.waitUntil(15_000L) {
            ui.onAllNodesWithTag("dev-preview-error", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithTag("dev-preview-error").assertTextContains("此链接需要单独打开或配置服务地址。", substring = true)

        val firstSubpageLeaseId = fetchAdminJson("$adminUrl/state").getString("lastCreatedLeaseId")
        assertTrue(firstSubpageLeaseId.isNotEmpty())

        // 5. LIFE01 pause with forced DELETE failure -> unconfirmed close -> retry close with same id -> resume
        fetchAdminJson("$adminUrl/config", "POST", JSONObject().put("failNextDelete", true))

        // Drive real Activity lifecycle to ON_STOP (background) and back to ON_RESUME (foreground)
        ui.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        runBlocking { delay(600) }
        ui.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)

        waitForTag("dev-preview-paused")
        waitForTag("dev-preview-retry-close")
        ui.onNodeWithTag("dev-preview-error").assertTextContains("上次预览状态未确认", substring = true)
        assertFalse("Resume must stay unavailable until close confirms", hasTag("dev-preview-resume"))

        val failedDeleteLeaseId = fetchAdminJson("$adminUrl/state").getString("lastFailedDeleteLeaseId")
        assertEquals(firstSubpageLeaseId, failedDeleteLeaseId)

        // Retry close now succeeds with the exact same original lease id
        ui.onNodeWithTag("dev-preview-retry-close").performClick()
        waitForTag("dev-preview-resume")
        val confirmedState = fetchAdminJson("$adminUrl/state")
        assertEquals(0, confirmedState.getInt("activeLeases"))
        assertEquals(firstSubpageLeaseId, confirmedState.getString("lastClosedLeaseId"))

        // 6. Resume creates a fresh lease at the preserved /subpage?step=2 path
        val subpageLoadsBeforeResume = confirmedState.getInt("subpageLoads")
        ui.onNodeWithTag("dev-preview-resume").performClick()
        waitForTag("dev-preview-web")
        runBlocking {
            withTimeout(20_000L) {
                while (fetchAdminJson("$adminUrl/state").getInt("subpageLoads") <= subpageLoadsBeforeResume) {
                    delay(150)
                }
            }
        }
        val resumedState = fetchAdminJson("$adminUrl/state")
        val resumedLeaseId = resumedState.getString("lastCreatedLeaseId")
        assertNotEquals(firstSubpageLeaseId, resumedLeaseId)
        assertEquals(1, resumedState.getInt("activeLeases"))

        // 7. Close preview -> lease revoked, desktop dev server still alive
        ui.onNodeWithTag("dev-preview-close").performClick()
        waitForTagGone("dev-preview-web")
        runBlocking {
            withTimeout(15_000L) {
                while (fetchAdminJson("$adminUrl/state").getInt("activeLeases") != 0) {
                    delay(100)
                }
            }
        }
        val finalState = fetchAdminJson("$adminUrl/state")
        assertTrue("Desktop dev server must remain alive after closing preview", finalState.getBoolean("devServerAlive"))
        assertTrue("Host DevPreviews forwarded HTTP traffic", finalState.getInt("devPreviewHttpCount") >= 3)
        assertTrue("Host DevPreviews forwarded WebSocket upgrades", finalState.getInt("devPreviewUpgradeCount") >= 1)
    }
}
