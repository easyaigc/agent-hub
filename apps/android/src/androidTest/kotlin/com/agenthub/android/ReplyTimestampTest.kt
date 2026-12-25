package com.agenthub.android

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.*
import org.junit.Assert.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

class ReplyTimestampTest {
    @get:Rule(order = 0) val foreground: org.junit.rules.TestRule = NativeTestForeground()
    @get:Rule(order = 1) val ui = createAndroidComposeRule<MainActivity>()
    private lateinit var owned: OwnedControlAcceptance
    private val session get() = owned.session

    @Before fun setup() {
        ui.waitUntil(30_000) { !ui.activity.session.restoring }
        ui.runOnIdle { owned = OwnedControlAcceptance(ui.activity, "reply-timestamp") }
    }

    @After fun finish() {
        if (::owned.isInitialized) {
            runBlocking { withContext(Dispatchers.Main) { session.leaveForeground() } }
            owned.verifyDefault()
        }
    }

    @Test fun formatterFormatsRelativeAnd24HourAbsoluteTimestamps() {
        val zone = ZoneId.of("Asia/Shanghai")
        val now = Instant.parse("2026-12-25T05:38:47Z").toEpochMilli() // 13:38:47 CST
        fun zh(raw: String?) = ReplyTimestampFormatter.format(raw, now, zone) { key, args ->
            when (key) {
                "刚刚" -> "刚刚"
                "%@分钟前" -> "${args[0]}分钟前"
                "昨天 %@" -> "昨天 ${args[0]}"
                else -> key
            }
        }
        fun en(raw: String?) = ReplyTimestampFormatter.format(raw, now, zone) { key, args ->
            when (key) {
                "刚刚" -> "Just now"
                "%@分钟前" -> "${args[0]}m ago"
                "昨天 %@" -> "Yesterday ${args[0]}"
                else -> key
            }
        }

        assertEquals("刚刚", zh("2026-12-25T05:38:10Z"))
        assertEquals("Just now", en("2026-12-25T05:38:55Z"))
        assertEquals("1分钟前", zh("2026-12-25T05:37:47Z"))
        assertEquals("59分钟前", zh("2026-12-25T04:39:47Z"))
        assertEquals("59m ago", en("2026-12-25T04:39:47Z"))
        // 60+ minutes ago on the same day -> 24-hour HH:mm
        assertEquals("12:38", zh("2026-12-25T04:38:47Z"))
        assertEquals("00:05", zh("2026-12-24T16:05:00Z"))
        // Yesterday -> 昨天 HH:mm / Yesterday HH:mm
        assertEquals("昨天 23:45", zh("2026-12-24T15:45:00Z"))
        assertEquals("Yesterday 23:45", en("2026-12-24T15:45:00Z"))
        // Earlier this year -> MM/dd HH:mm
        assertEquals("12/20 19:05", zh("2026-12-20T11:05:00Z"))
        // Previous year -> yyyy/MM/dd HH:mm
        assertEquals("2025/12/20 19:05", zh("2025-12-20T11:05:00Z"))
        assertNull(zh(null))
        assertNull(zh("invalid"))
    }

    @Test fun codexEasyWorkAndAntigravityDecodeCreatedAtAndRenderInReplyActions() {
        val recentIso = Instant.now().minusSeconds(180).toString()
        val olderSameYearIso = Instant.parse("2026-10-15T14:05:00Z").toString()
        val expectedOlder = DateTimeFormatter.ofPattern("MM/dd HH:mm", Locale.ROOT)
            .withZone(ZoneId.systemDefault())
            .format(Instant.parse(olderSameYearIso))

        // 1. Codex HTTP wire decoding
        val codexWire = JSONObject()
            .put("hostId", "host-codex")
            .put("threadId", "thread-codex")
            .put(
                "messages",
                JSONArray()
                    .put(JSONObject().put("id", "u1").put("role", "user").put("text", "codex q1").put("runId", "r1").put("createdAt", olderSameYearIso))
                    .put(JSONObject().put("id", "a1").put("role", "assistant").put("text", "codex older reply").put("kind", "agentMessage").put("status", "completed").put("runId", "r1").put("createdAt", olderSameYearIso))
                    .put(JSONObject().put("id", "u2").put("role", "user").put("text", "codex q2").put("runId", "r2").put("createdAt", recentIso))
                    .put(JSONObject().put("id", "a2").put("role", "assistant").put("text", "codex recent reply").put("kind", "agentMessage").put("status", "completed").put("runId", "r2").put("createdAt", recentIso)),
            )
        val codexHistory = HostReadCodec.history(codexWire.toString())
        assertEquals(olderSameYearIso, codexHistory.messages[1].createdAt)
        assertEquals(recentIso, codexHistory.messages[3].createdAt)

        // 2. Antigravity history decoding + normalization
        val agyWire = JSONObject()
            .put("version", 1)
            .put("hostId", "host-agy")
            .put(
                "target",
                JSONObject()
                    .put("agentId", "antigravity")
                    .put("hostId", "host-agy")
                    .put("workspaceId", "a".repeat(64))
                    .put("runtimeId", "b".repeat(64)),
            )
            .put("conversationId", "11111111-1111-4111-8111-111111111111")
            .put("turnInProgress", false)
            .put("runState", "RUN_STATE_IDLE")
            .put(
                "messages",
                JSONArray()
                    .put(JSONObject().put("id", "agy-u1").put("role", "user").put("kind", "userMessage").put("text", "agy prompt").put("status", "completed").put("createdAt", recentIso))
                    .put(JSONObject().put("id", "agy-a1").put("role", "assistant").put("kind", "agentMessage").put("text", "agy reply").put("status", "completed").put("createdAt", recentIso)),
            )
        val agyDecoded = AntigravityDesktopHistorySnapshot.decode(agyWire, "host-agy", "11111111-1111-4111-8111-111111111111")
        assertEquals(recentIso, agyDecoded.messages.last().createdAt)

        // 3. EasyWork adapter projection
        runBlocking {
            val context = InstrumentationRegistry.getInstrumentation().context
            val vector = JSONObject(context.assets.open("easywork-crypto-vector.json").bufferedReader().use { it.readText() })
            val credential = EasyWorkCredential.decode(vector.getJSONObject("credential"))
            val connection = AgentConnection(
                credential.binding.target.scope(),
                listOf(AgentCandidate("fixture", "relay-http", "https://relay.invalid")),
                "synthetic-ref",
                "relay-only",
            )
            val ewMessages = JSONArray()
                .put(
                    JSONObject()
                        .put("id", "ew-u1")
                        .put("role", "user")
                        .put("status", "complete")
                        .put("sourceRunId", "ew-run-1")
                        .put("createdAt", recentIso)
                        .put("content", JSONArray().put(JSONObject().put("type", "text").put("text", "easywork prompt"))),
                )
                .put(
                    JSONObject()
                        .put("id", "ew-a1")
                        .put("role", "assistant")
                        .put("status", "complete")
                        .put("sourceRunId", "ew-run-1")
                        .put("createdAt", recentIso)
                        .put("content", JSONArray().put(JSONObject().put("type", "text").put("text", "easywork reply"))),
                )
            val ewFrame = JSONObject()
                .put("snapshot", JSONObject().put("thread", JSONObject().put("id", "ew-thread").put("branchRevision", 1)))
                .put("branchRevision", 1)
                .put("messages", ewMessages)
            val peer = NativeEasyWorkProtocolPeer(credential, vector.getString("confirmation")) { req ->
                if (req.getString("method") in listOf("runtime/context", "thread/subscribe", "thread/unsubscribe")) JSONObject()
                else JSONObject(ewFrame.toString())
            }
            val transports = AgentTransportRegistry().apply { register("relay-http") { _, _, _, _ -> peer } }
            val remote = EasyWorkRemoteSession(connection, credential, { "synthetic" }, transports)
            val client = MobileClient(
                connection.target.hostId,
                "Synthetic EasyWork",
                connection.target,
                "https://relay.invalid",
                true,
                "easywork-runtime",
                false,
                agentConnection = connection,
            )
            try {
                val history = EasyWorkAgentClient(EasyWorkChannels { remote }).history(client, "ew-thread", null)
                assertEquals(recentIso, history.messages.last().createdAt)
            } finally {
                remote.close()
            }
        }

        // 4. UI rendering: both 24h absolute timestamp and relative timestamp beside action icons
        ui.runOnIdle {
            session.resetAcceptance()
            session.setDemoMode(true)
            session.changeLanguage("zh-Hans")
            session.installAcceptanceHistory(codexHistory.messages)
        }
        ui.waitForIdle()
        ui.onNodeWithTag("message-list").performScrollToNode(hasTestTag("reply-actions-a1"))
        ui.waitForIdle()
        ui.onNodeWithTag("reply-actions-a1").assertExists()
        ui.onNodeWithTag("reply-timestamp-a1").assertTextEquals(expectedOlder)

        ui.onNodeWithTag("message-list").performScrollToNode(hasTestTag("reply-actions-a2"))
        ui.waitForIdle()
        ui.onNodeWithTag("reply-actions-a2").assertExists()
        ui.onNodeWithTag("copy-reply-a2").assertExists()
        ui.onNodeWithTag("share-reply-a2").assertExists()
        ui.onNodeWithTag("reply-timestamp-a2").assertTextEquals("3分钟前")
        owned.nodeShot(ui.onNodeWithTag("reply-actions-a2"), "reply-actions-timestamp-zh")

        ui.runOnIdle { session.changeLanguage("en") }
        ui.waitForIdle()
        ui.onNodeWithTag("reply-timestamp-a2").assertTextEquals("3m ago")
        ui.onNodeWithTag("reply-timestamp-a1").assertTextEquals(expectedOlder)
        owned.nodeShot(ui.onNodeWithTag("reply-actions-a2"), "reply-actions-timestamp-en")
    }
}
