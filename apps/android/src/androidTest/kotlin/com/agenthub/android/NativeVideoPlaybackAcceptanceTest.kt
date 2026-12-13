package com.agenthub.android

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule
import java.net.HttpURLConnection
import java.net.URI

/**
 * Isolated real-emulator acceptance for F77 (Android online video streaming playback).
 * Connects to a live Host backed by production AttachmentReads (range-v1) and a second
 * legacy Host without range-read capability to verify fallback playback.
 */
class NativeVideoPlaybackAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private val session get() = ui.activity.session
    private var admitted = false

    private fun args() = InstrumentationRegistry.getArguments()

    private fun requireAdmitted(): Boolean {
        val enabled = args().getString("videoStreamingAcceptance") == "1"
        Assume.assumeTrue("Explicit videoStreamingAcceptance=1 instrumentation arg required", enabled)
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

    private fun waitForTag(tag: String, timeoutMs: Long = 25_000L) {
        try {
            ui.waitUntil(timeoutMs) { hasTag(tag) }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            val errNodes = ui.onAllNodesWithTag("video-error", useUnmergedTree = true).fetchSemanticsNodes()
            val errText = errNodes.joinToString("; ") { it.config.toString() }
            throw AssertionError("waitForTag('$tag') timed out. errNodes=[$errText]", failure)
        }
    }

    private fun waitForTagGone(tag: String, timeoutMs: Long = 15_000L) {
        ui.waitUntil(timeoutMs) { !hasTag(tag) }
    }

    private fun fetchJson(url: String): JSONObject {
        val conn = URI(url).toURL().openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = "GET"
            conn.connectTimeout = 5_000
            conn.readTimeout = 5_000
            check(conn.responseCode == 200) { "GET $url failed with ${conn.responseCode}" }
            JSONObject(conn.inputStream.bufferedReader().readText())
        } finally {
            conn.disconnect()
        }
    }

    private fun tapMarkdownLink(tag: String) {
        val node = ui.onNodeWithTag(tag).performScrollTo().assertIsDisplayed()
        var layout: TextLayoutResult? = null
        node.performSemanticsAction(SemanticsActions.GetTextLayoutResult) { get ->
            val result = mutableListOf<TextLayoutResult>()
            get(result)
            layout = result.single()
        }
        node.performTouchInput { click(checkNotNull(layout).getBoundingBox(2).center) }
    }

    private fun nodeText(tag: String): String {
        val nodes = ui.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes()
        return nodes.firstOrNull()?.config?.getOrNull(SemanticsProperties.Text)
            ?.joinToString("") { it.text }.orEmpty()
    }

    @Test
    fun streamingRangePlaybackSeekFullscreenCancelAndLegacyFallback() {
        if (!requireAdmitted()) return
        val a = args()
        val streamEndpoint = requireNotNull(a.getString("videoStreamEndpoint"))
        val legacyEndpoint = requireNotNull(a.getString("videoLegacyEndpoint"))
        val token = requireNotNull(a.getString("videoToken"))
        val adminUrl = requireNotNull(a.getString("videoAdminUrl"))
        val totalVideoBytes = requireNotNull(a.getString("videoSizeBytes")).toLong()

        ui.waitUntil(30_000) { !session.restoring }

        // Part 1: Range-capable Host (real production AttachmentReads)
        runBlocking {
            withContext(Dispatchers.Main) {
                session.resetAcceptance()
                session.changeLanguage("zh-Hans")
                session.connect("F77 Range Host", streamEndpoint, token)
            }
            waitUntil { !session.loading && session.threads.isNotEmpty() }
            withContext(Dispatchers.Main) {
                session.selectThread(session.threads.first())
            }
            waitUntil { !session.historyLoading && session.messages.isNotEmpty() }
        }

        // Open video attachment link -> progressive streaming playback starts
        tapMarkdownLink("markdown-video-msg-0")
        waitForTag("video-player-inline")

        // Wait until MediaPlayer prepares and starts playing (button switches to "暂停" and duration > 00:00)
        ui.waitUntil(25_000L) {
            val posText = nodeText("video-position")
            posText.contains("/") && !posText.endsWith("00:00")
        }
        // Let playback advance at least 1s
        runBlocking { delay(1_200L) }

        val stateBeforeSeek = fetchJson("$adminUrl/state")
        assertTrue(
            "Range streaming must serve bytes via range-v1, got ${stateBeforeSeek.getInt("rangeRequests")}",
            stateBeforeSeek.getInt("rangeRequests") >= 1,
        )
        assertTrue(
            "Streaming playback must start BEFORE downloading full video (served=${stateBeforeSeek.getLong("rangeBytesServed")}, total=$totalVideoBytes)",
            stateBeforeSeek.getLong("rangeBytesServed") < totalVideoBytes,
        )
        assertEquals(0, stateBeforeSeek.getInt("fullDownloads"))

        // Pause playback
        ui.onNodeWithTag("video-play-pause").performClick()
        ui.waitUntil(5_000L) {
            ui.onAllNodesWithText("播放", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }

        // Seek to ~75% of the video -> triggers high-offset Range request on Host
        val rangeCountBeforeSeek = fetchJson("$adminUrl/state").getInt("rangeRequests")
        ui.onNodeWithTag("video-seek-slider").performTouchInput {
            click(percentOffset(0.75f, 0.5f))
        }
        runBlocking {
            withTimeout(15_000L) {
                while (true) {
                    val s = fetchJson("$adminUrl/state")
                    if (s.getInt("rangeRequests") > rangeCountBeforeSeek &&
                        s.getLong("maxRangeStart") > totalVideoBytes / 2L
                    ) {
                        break
                    }
                    delay(150L)
                }
            }
        }

        // Resume play briefly, toggle Fullscreen ON and OFF keeping the same readId (no new prepare)
        val preparesBeforeFs = fetchJson("$adminUrl/state").getInt("distinctReadIds")
        ui.onNodeWithTag("video-play-pause").performClick()
        ui.onNodeWithTag("video-fullscreen").performClick()
        waitForTag("video-player-fullscreen")
        ui.onNodeWithTag("video-fullscreen").performClick()
        waitForTag("video-player-inline")
        val preparesAfterFs = fetchJson("$adminUrl/state").getInt("distinctReadIds")
        assertEquals("Fullscreen toggle must preserve active playback session without re-preparing", preparesBeforeFs, preparesAfterFs)

        // Close player -> must cancel Host readId and stop further Range requests
        ui.onNodeWithTag("video-close").performClick()
        waitForTagGone("video-player-inline")
        runBlocking {
            withTimeout(10_000L) {
                while (fetchJson("$adminUrl/state").getInt("cancelRequests") < 1) {
                    delay(100L)
                }
            }
        }
        val rangeCountAfterClose = fetchJson("$adminUrl/state").getInt("rangeRequests")
        runBlocking { delay(800L) }
        assertEquals(
            "Closing video player must stop loading further bytes",
            rangeCountAfterClose,
            fetchJson("$adminUrl/state").getInt("rangeRequests"),
        )

        // Part 2: Legacy Host WITHOUT attachments:range-read:v1 -> full-download fallback plays smoothly
        runBlocking {
            withContext(Dispatchers.Main) {
                session.connect("F77 Legacy Host", legacyEndpoint, token)
            }
            waitUntil { !session.loading && session.selectedClient.name == "F77 Legacy Host" && session.threads.isNotEmpty() }
            withContext(Dispatchers.Main) {
                session.selectThread(session.threads.first())
            }
            waitUntil { !session.historyLoading && session.messages.any { it.id == "legacy-video-msg" } }
        }

        tapMarkdownLink("markdown-legacy-video-msg-0")
        waitForTag("video-player-inline")
        ui.waitUntil(25_000L) {
            val posText = nodeText("video-position")
            posText.contains("/") && !posText.endsWith("00:00")
        }
        val legacyState = fetchJson("$adminUrl/state")
        assertTrue("Legacy Host must serve via complete download fallback", legacyState.getInt("legacyFullDownloads") >= 1)
        ui.onNodeWithTag("video-close").performClick()
        waitForTagGone("video-player-inline")
    }
}
