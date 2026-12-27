package com.agenthub.android

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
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
import org.junit.Assert.assertTrue
import org.junit.Assume
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule
import java.net.HttpURLConnection
import java.net.URI
import java.util.UUID

/** Isolated DEV acceptance for Android Antigravity shared chat, fallback coordination, and Codex isolation. */
class AntigravitySharedChatAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private val session get() = ui.activity.session
    private var admitted = false

    private fun args() = InstrumentationRegistry.getArguments()

    private fun requireAdmitted(): Boolean {
        val enabled = args().getString("antigravitySharedChatAcceptance") == "1"
        Assume.assumeTrue("Explicit antigravitySharedChatAcceptance=1 instrumentation arg required", enabled)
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
            val s = session.selectedClient.scope
            val ws = session.workspace
            val diag = "active=${session.isAntigravityActive}, agent=${session.activeAgentId}, " +
                "client=${session.selectedClient.id}/${session.selectedClient.mode}/demo=${session.selectedClient.isDemo}, " +
                "scope=${s?.agentId}:${s?.hostId}:${s?.runtimeId?.take(12)}, " +
                "ws=${ws?.mode}/p=${ws?.projects?.map { it.id }}/t=${ws?.threads?.map { it.id }}, " +
                "loading=${session.loading}, err=${session.error}"
            throw AssertionError("waitForTag('$tag') timed out. $diag", failure)
        }
    }

    // LazyColumn may not compose an expanded project's off-screen rows.
    private fun selectProjectThread(project: String, thread: String) {
        waitForTag("sidebar-list")
        val list = ui.onNodeWithTag("sidebar-list")
        list.performScrollToNode(hasTestTag("project-$project"))
        if (!session.projectExpanded(project)) ui.onNodeWithTag("project-$project").performClick()
        val row = "project-thread-$project-$thread"
        list.performScrollToNode(hasTestTag(row))
        ui.onNodeWithTag(row).performClick()
    }

    private fun waitForText(text: String, substring: Boolean = true, timeoutMs: Long = 20_000L) {
        try {
            ui.waitUntil(timeoutMs) {
                ui.onAllNodesWithText(text, substring = substring, useUnmergedTree = true)
                    .fetchSemanticsNodes().isNotEmpty()
            }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            val diag = "error=${session.error}, active=${session.isAntigravityActive}, thread=${session.selectedThread}, " +
                "canCompose=${session.canCompose}, msgs=${session.messages.map { "${it.id}:${it.kind}:${it.text.take(40)}" }}, " +
                "ops=${session.operationRecords.map { "${it.kind}:${it.phase}:${it.error}" }}, " +
                "sharingReq=${session.aiSharingRequest != null}, sharingErr=${session.aiSharing.failure}"
            throw AssertionError("waitForText('$text') timed out. $diag", failure)
        }
    }

    private fun fetchJson(url: String, token: String): JSONObject {
        val conn = URI(url).toURL().openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = "GET"
            conn.connectTimeout = 5_000
            conn.readTimeout = 5_000
            conn.setRequestProperty("Authorization", "Bearer $token")
            val code = conn.responseCode
            check(code == 200) { "GET $url failed with $code" }
            JSONObject(conn.inputStream.bufferedReader().readText())
        } finally {
            conn.disconnect()
        }
    }

    @Test
    fun antigravitySharedChatEndToEnd() {
        if (!requireAdmitted()) return
        val a = args()
        val endpoint = requireNotNull(a.getString("antigravityEndpoint"))
        val legacyEndpoint = requireNotNull(a.getString("antigravityLegacyEndpoint"))
        val token = requireNotNull(a.getString("antigravityToken"))
        val hostId = requireNotNull(a.getString("antigravityHostId"))
        val legacyHostId = requireNotNull(a.getString("antigravityLegacyHostId"))
        val convAlpha = requireNotNull(a.getString("antigravityConvAlpha"))
        val convBeta = requireNotNull(a.getString("antigravityConvBeta"))
        val convGamma = a.getString("antigravityConvGamma")
        val legacyConv = requireNotNull(a.getString("antigravityLegacyConv"))
        val projectAlpha = requireNotNull(a.getString("antigravityProjectAlpha"))
        val projectBeta = requireNotNull(a.getString("antigravityProjectBeta"))
        val codexThreadId = requireNotNull(a.getString("antigravityCodexThreadId"))
        val evidenceUrl = requireNotNull(a.getString("antigravityEvidenceUrl"))

        runBlocking {
            waitUntil { !session.restoring }
            withContext(Dispatchers.Main) {
                session.changeLanguage("zh-Hans")
                session.connect("Isolated DEV Mac", endpoint, token)
            }
            waitUntil {
                session.clients.any { it.id == hostId && it.online } &&
                    session.supportsAntigravity(session.clients.first { it.id == hostId })
            }
        }

        // Verify Codex initial mode & attachment button visibility
        ui.waitUntil(10_000) { !session.isAntigravityActive && session.supportsChatAttachments }
        waitForTag("composer-add")

        // 1. Open client switcher -> verify both Codex & Antigravity cards -> click Antigravity card
        ui.onNodeWithTag("client-selector").performClick()
        waitForTag("client-$hostId")
        waitForTag("client-antigravity-$hostId")
        ui.onNodeWithTag("client-antigravity-$hostId").performClick()

        // Directly entered shared chat as Antigravity
        ui.waitUntil(15_000) { session.isAntigravityActive && !session.supportsChatAttachments }
        assertTrue(ui.onAllNodesWithTag("composer-add", useUnmergedTree = true).fetchSemanticsNodes().isEmpty())

        // Wait for alpha history + systemMessage badge
        waitForText("Existing alpha reply")
        waitForText("System instruction header")
        waitForTag("system-message-badge-alpha-sys-0")

        // 1b. Load earlier history pages (local window + intermediate remote page + oldest page)
        // and verify neither stale-history error nor disconnect occurs.
        for (step in 0 until 24) {
            assertFalse(
                "Unexpected stale history error while paging earlier Antigravity history",
                (session.error ?: "").contains("聊天历史已变化"),
            )
            assertTrue("Host must stay online while paging earlier Antigravity history", session.selectedClient.online)
            if (ui.onAllNodesWithText("Alpha history item 0", substring = true, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()) {
                break
            }
            val list = ui.onAllNodesWithTag("message-list").fetchSemanticsNodes()
            if (list.isNotEmpty()) {
                ui.onNodeWithTag("message-list").performTouchInput { swipeDown() }
            }
            if (hasTag("history-more")) {
                ui.onNodeWithTag("history-more").performClick()
                Thread.sleep(600)
            } else if (hasTag("history-local-more")) {
                ui.onNodeWithTag("history-local-more").performClick()
                Thread.sleep(250)
            } else {
                Thread.sleep(250)
            }
        }
        assertFalse("Stale history error appeared after paging", (session.error ?: "").contains("聊天历史已变化"))
        assertTrue("Host disconnected after paging earlier Antigravity history", session.selectedClient.online)
        waitForText("Alpha history item 0")

        // 2. Open sidebar, inspect projects & switch from convAlpha -> convBeta
        ui.onNodeWithTag("open-sidebar").performClick()
        waitForTag("project-$projectAlpha")
        waitForTag("project-$projectBeta")
        waitForText("Antigravity · 实时连接")

        selectProjectThread(projectBeta, convBeta)

        // Verify beta conversation loaded & header displays Antigravity · Beta Workspace
        waitForText("Existing beta prompt")
        waitForText("Existing beta reply")
        waitForText("Antigravity · Beta Workspace")

        // 3. Send plain text on convBeta -> approve first-time AI Sharing for Antigravity if prompted -> send -> verify live reply via /v1/antigravity/events
        ui.waitUntil(15_000) { session.canCompose && session.selectedThread == convBeta }
        ui.waitUntil(15_000) { session.models.any { it.id == "gemini-4-carbon" } }
        ui.onNodeWithTag("generation-settings").performClick()
        for (tag in listOf("model-picker", "model-gemini-4-carbon", "effort-picker", "effort-high")) {
            waitForTag(tag)
            ui.onNodeWithTag(tag).performScrollTo().performClick()
        }
        ui.onNodeWithTag("sheet-done").performClick()
        ui.onNodeWithTag("message-input").performTextReplacement("Hello Antigravity shared chat")
        ui.waitUntil(10_000) { session.decision.action == "send" && session.decision.enabled }
        ui.onNodeWithTag("send-message").performClick()

        ui.waitUntil(10_000) { session.aiSharingRequest != null || hasTag("ai-sharing-allow") || hasTag("question-option-q0-AH-BLUE") }
        if (session.aiSharingRequest != null || hasTag("ai-sharing-allow")) {
            waitForText("Antigravity")
            ui.onNodeWithTag("ai-sharing-allow").performScrollTo().performClick()
            ui.waitUntil(10_000) { session.aiSharingRequest == null && !hasTag("ai-sharing-allow") && session.decision.action == "send" && session.decision.enabled }
            ui.onNodeWithTag("send-message").performClick()
        }

        waitForTag("question-option-q0-AH-BLUE")
        ui.onNodeWithTag("question-option-q0-AH-BLUE").performScrollTo().performClick()
        ui.onNodeWithTag("answer-question").performScrollTo().assertIsEnabled().performClick()
        // A reply may require its own model-specific content grant. Consent
        // alone must not send the answer or clear the selected option.
        ui.waitUntil(20_000) { hasTag("approval-deny") || hasTag("ai-sharing-allow") || session.error != null }
        if (hasTag("ai-sharing-allow")) {
            ui.onNodeWithTag("ai-sharing-allow").performScrollTo().performClick()
            ui.waitUntil(10_000) { session.aiSharingRequest == null && !hasTag("ai-sharing-allow") }
            ui.onNodeWithTag("answer-question").performScrollTo().assertIsEnabled().performClick()
        }
        waitForTag("approval-deny")
        ui.onNodeWithTag("approval-deny").performScrollTo().assertIsEnabled().performClick()
        waitForText("Antigravity beta live reply", timeoutMs = 25_000L)

        // 4. Draft isolation between convAlpha & convBeta
        ui.onNodeWithTag("open-sidebar").performClick()
        selectProjectThread(projectAlpha, convAlpha)
        waitForText("Existing alpha reply")
        ui.onNodeWithTag("message-input").performTextReplacement("Alpha isolated draft")
        ui.waitUntil(10_000) { session.text == "Alpha isolated draft" }

        ui.onNodeWithTag("open-sidebar").performClick()
        selectProjectThread(projectBeta, convBeta)
        ui.waitUntil(10_000) { session.selectedThread == convBeta }
        assertEquals("", session.text)

        // 5. Open coordination fallback entry from chat menu & send coordination message (omits asUser)
        ui.onNodeWithTag("chat-menu").performClick()
        waitForTag("antigravity-coordination-entry")
        ui.onNodeWithTag("antigravity-coordination-entry").performClick()
        waitForTag("antigravity-coordination-sheet")
        waitForTag("antigravity-message")
        ui.onNodeWithTag("antigravity-message").performScrollTo().performTextReplacement("Coordination probe message")
        ui.waitUntil(10_000) {
            ui.onAllNodesWithTag("antigravity-send").fetchSemanticsNodes().isNotEmpty()
        }
        ui.onNodeWithTag("antigravity-send").performScrollTo().performClick()
        // The Carbon grant does not cover the coordination form's "follow computer" scope.
        fun bothCompleted() = ui.onAllNodesWithText("已完成", useUnmergedTree = true).fetchSemanticsNodes().size == 2
        ui.waitUntil(10_000) { hasTag("ai-sharing-allow") || bothCompleted() }
        if (hasTag("ai-sharing-allow")) {
            val beforeConsent = runBlocking { withContext(Dispatchers.IO) { fetchJson(evidenceUrl, token) } }
            assertEquals(1, beforeConsent.getJSONArray("antigravityPosts").length())
            ui.onNodeWithTag("ai-sharing-allow").performScrollTo().performClick()
            waitForTag("antigravity-message")
            ui.onNodeWithTag("antigravity-message").performScrollTo().performTextReplacement("Coordination probe message")
            ui.onNodeWithTag("antigravity-send").performScrollTo().assertIsEnabled().performClick()
        }
        ui.waitUntil(25_000) { bothCompleted() }
        ui.onNodeWithTag("sheet-done").performClick()

        // 6. Verify unknown operationId lookup queries GET /v1/antigravity?operationId=... and never replays
        runBlocking {
            val unknownId = UUID.randomUUID().toString()
            val agyClient = AntigravityAgentClient(
                NativeHostReads { token },
                NativeCodexCommands { token },
            )
            val scoped = withContext(Dispatchers.Main) { session.selectedClient }
            val receipt = agyClient.receipt(scoped, convBeta, unknownId)
            assertEquals("uncertain", receipt.state)
            assertEquals(unknownId, receipt.operationId)
        }

        // 7. Verify Host recorded POST payloads (`asUser: true` vs coordination without `asUser`)
        val evidence = runBlocking { withContext(Dispatchers.IO) { fetchJson(evidenceUrl, token) } }
        val posts = evidence.getJSONArray("antigravityPosts")
        assertEquals("Expected exactly 2 POST /v1/antigravity calls (no replay on unknown op)", 2, posts.length())
        val sharedChatPost = posts.getJSONObject(0)
        assertEquals(3, sharedChatPost.getInt("version"))
        assertEquals("gemini-4-carbon", sharedChatPost.getString("model"))
        assertEquals("high", sharedChatPost.getString("effort"))
        assertEquals("send", sharedChatPost.getString("action"))
        assertEquals(true, sharedChatPost.getBoolean("asUser"))
        assertEquals(convBeta, sharedChatPost.getString("conversationId"))
        assertEquals("Hello Antigravity shared chat", sharedChatPost.getString("text"))

        val coordPost = posts.getJSONObject(1)
        assertEquals(2, coordPost.getInt("version"))
        assertEquals("send", coordPost.getString("action"))
        assertFalse("Coordination form must omit asUser", coordPost.has("asUser"))
        assertEquals(convBeta, coordPost.getString("conversationId"))
        assertEquals("Coordination probe message", coordPost.getString("text"))

        val paths = evidence.getJSONArray("paths").let { arr ->
            (0 until arr.length()).map { arr.getString(it) }
        }
        assertTrue("/v1/antigravity/conversations must be requested", "/v1/antigravity/conversations" in paths)
        assertTrue("/v1/antigravity/history must be requested", "/v1/antigravity/history" in paths)
        assertTrue("/v1/antigravity/events must be requested", "/v1/antigravity/events" in paths)

        // 7b. Verify running Antigravity conversation: queue, cancel, promote (hook steer), and soft-stop
        if (!convGamma.isNullOrBlank()) {
            ui.onNodeWithTag("open-sidebar").performClick()
            selectProjectThread(projectBeta, convGamma)
            waitForText("Long running desktop task")
            ui.waitUntil(15_000) { session.running && session.canStop }
            waitForTag("stop-turn")

            // Queue item 1 (will be cancelled)
            ui.onNodeWithTag("message-input").performTextReplacement("Queue cancel item")
            ui.waitUntil(10_000) { session.decision.action == "send" && session.decision.enabled }
            ui.onNodeWithTag("send-message").performClick()
            waitForText("Queue cancel item")
            ui.waitUntil(10_000) { session.queuedReplies.size == 1 }
            val q1Id = session.queuedReplies.first().operationId

            // Queue item 2 (will be promoted)
            ui.onNodeWithTag("message-input").performTextReplacement("Queue promote item")
            ui.waitUntil(10_000) { session.decision.action == "send" && session.decision.enabled }
            ui.onNodeWithTag("send-message").performClick()
            waitForText("Queue promote item")
            ui.waitUntil(10_000) { session.queuedReplies.size == 2 }
            val q2Id = session.queuedReplies.last().operationId

            // Cancel q1
            waitForTag("cancel-queued-$q1Id")
            ui.waitUntil(10_000) {
                session.error == null && session.queuedReplies.firstOrNull()?.let { session.canCancelQueue(it, session.targetKey) } == true
            }
            ui.onNodeWithTag("cancel-queued-$q1Id").performClick()
            ui.waitUntil(15_000) { session.queuedReplies.size == 1 && session.queuedReplies.first().operationId == q2Id }

            // Promote q2 via execute-queued
            waitForTag("execute-queued-$q2Id")
            ui.waitUntil(10_000) {
                session.error == null && session.queuedReplies.firstOrNull()?.let {
                    session.canExecuteQueue(it, session.targetKey, session.runtime?.turnId)
                } == true
            }
            ui.onNodeWithTag("execute-queued-$q2Id").performClick()
            waitForText("Antigravity promoted steer reply", timeoutMs = 20_000L)
            ui.waitUntil(10_000) { session.queuedReplies.isEmpty() }

            // Tap stop-turn -> soft stop
            waitForTag("stop-turn")
            ui.waitUntil(10_000) { session.error == null && session.canStop }
            ui.onNodeWithTag("stop-turn").performClick()
            waitForText("已从手机端请求停止当前任务", timeoutMs = 20_000L)
            ui.waitUntil(15_000) { !session.running }
        }

        // 8. Switch back to Codex & verify workspace, sidebar, composer attachments, and draft isolation
        ui.onNodeWithTag("client-selector").performClick()
        waitForTag("client-$hostId")
        ui.onNodeWithTag("client-$hostId").performClick()
        ui.waitUntil(15_000) { !session.isAntigravityActive && session.supportsChatAttachments }
        waitForTag("composer-add")
        assertEquals("", session.text)

        ui.onNodeWithTag("open-sidebar").performClick()
        waitForTag("project-codex-proj")
        selectProjectThread("codex-proj", codexThreadId)
        waitForText("Codex regression prompt")
        waitForText("Codex regression reply")
        ui.onNodeWithTag("message-input").performTextReplacement("Codex isolated draft")
        ui.waitUntil(10_000) { session.text == "Codex isolated draft" }

        // Toggle back to Antigravity alpha -> draft is still Alpha's draft, toggle back to Codex -> Codex's draft intact
        ui.onNodeWithTag("client-selector").performClick()
        waitForTag("client-antigravity-$hostId")
        ui.onNodeWithTag("client-antigravity-$hostId").performClick()
        ui.waitUntil(10_000) { session.isAntigravityActive }
        ui.onNodeWithTag("open-sidebar").performClick()
        selectProjectThread(projectAlpha, convAlpha)
        ui.waitUntil(10_000) { session.selectedThread == convAlpha && session.text == "Alpha isolated draft" }

        ui.onNodeWithTag("client-selector").performClick()
        waitForTag("client-$hostId")
        ui.onNodeWithTag("client-$hostId").performClick()
        ui.waitUntil(10_000) { !session.isAntigravityActive && session.text == "Codex isolated draft" }

        // 9. Verify Legacy 404 Host degradation
        runBlocking {
            withContext(Dispatchers.Main) {
                session.connect("Legacy Antigravity Mac", legacyEndpoint, token)
            }
            waitUntil {
                session.clients.any { it.id == legacyHostId && it.online } &&
                    session.supportsAntigravity(session.clients.first { it.id == legacyHostId })
            }
        }
        ui.onNodeWithTag("client-selector").performClick()
        waitForTag("client-antigravity-$legacyHostId")
        ui.onNodeWithTag("client-antigravity-$legacyHostId").performScrollTo().performClick()
        ui.waitUntil(15_000) { session.isAntigravityActive && session.selectedClient.id == legacyHostId }
        waitForText("当前电脑连接程序暂不支持完整 Antigravity 历史同步")
        waitForTag("system-message-badge-agy-legacy-notice-$legacyConv")
    }
}
