package com.agenthub.android

import android.view.View
import android.widget.TextView
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.PlayerView
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.UiController
import androidx.test.espresso.ViewAction
import androidx.test.espresso.action.CoordinatesProvider
import androidx.test.espresso.action.GeneralClickAction
import androidx.test.espresso.action.Press
import androidx.test.espresso.action.Tap
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.matcher.RootMatchers.isDialog
import androidx.test.espresso.matcher.ViewMatchers.isAssignableFrom
import androidx.test.espresso.matcher.ViewMatchers.withId
import androidx.test.platform.app.InstrumentationRegistry
import org.hamcrest.Matcher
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
        val nodes = ui.onAllNodesWithTag(tag, useUnmergedTree = false).fetchSemanticsNodes()
        return nodes.firstOrNull()?.config?.getOrNull(SemanticsProperties.Text)
            ?.joinToString("") { it.text }.orEmpty()
    }

    @androidx.annotation.OptIn(UnstableApi::class)
    private fun showPlayerControls(): PlayerView? {
        var found: PlayerView? = null
        onView(isAssignableFrom(PlayerView::class.java))
            .inRoot(isDialog())
            .perform(object : ViewAction {
                override fun getConstraints(): Matcher<View> = isAssignableFrom(PlayerView::class.java)
                override fun getDescription(): String = "show PlayerView controls"
                override fun perform(uiController: UiController, view: View) {
                    val pv = view as PlayerView
                    pv.showController()
                    found = pv
                }
            })
        return found
    }

    private fun readPlayerViewDurationMs(): Long {
        val pv = showPlayerControls() ?: return 0L
        var duration = 0L
        ui.runOnIdle {
            duration = pv.player?.duration?.coerceAtLeast(0L) ?: 0L
        }
        return duration
    }

    private fun readPlayerViewBufferedPositionMs(): Long {
        val pv = showPlayerControls() ?: return 0L
        var buffered = 0L
        ui.runOnIdle {
            buffered = pv.player?.bufferedPosition?.coerceAtLeast(0L) ?: 0L
        }
        return buffered
    }

    private fun readPlayerViewPlaying(): Boolean {
        val pv = showPlayerControls() ?: return false
        var playing = false
        ui.runOnIdle {
            playing = pv.player?.isPlaying == true
        }
        return playing
    }

    private fun readPlayerViewVolume(): Float {
        val pv = showPlayerControls() ?: return -1f
        var vol = -1f
        ui.runOnIdle {
            vol = pv.player?.volume ?: -1f
        }
        return vol
    }

    private fun clickProgressAt(fractionX: Float) {
        showPlayerControls()
        onView(withId(androidx.media3.ui.R.id.exo_progress))
            .inRoot(isDialog())
            .perform(
                GeneralClickAction(
                    Tap.SINGLE,
                    CoordinatesProvider { view ->
                        val loc = IntArray(2)
                        view.getLocationOnScreen(loc)
                        floatArrayOf(loc[0] + view.width * fractionX, loc[1] + view.height * 0.5f)
                    },
                    Press.FINGER,
                    0,
                    0,
                ),
            )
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

        // Wait until ExoPlayer prepares, starts playing, and reports duration + buffered range > 0
        try {
            ui.waitUntil(25_000L) {
                readPlayerViewDurationMs() > 0L && readPlayerViewPlaying() && readPlayerViewBufferedPositionMs() > 0L
            }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            val pv = showPlayerControls()
            val errNodes = ui.onAllNodesWithTag("video-error", useUnmergedTree = true).fetchSemanticsNodes()
            val statusNodes = ui.onAllNodesWithTag("video-status", useUnmergedTree = true).fetchSemanticsNodes()
            val state = runCatching {
                var s = ""
                ui.runOnIdle {
                    val p = pv?.player
                    s = "player=${p != null} state=${p?.playbackState} playWhenReady=${p?.playWhenReady} isPlaying=${p?.isPlaying} dur=${p?.duration} buf=${p?.bufferedPosition} pos=${p?.currentPosition} err=${p?.playerError}"
                }
                s
            }.getOrElse { it.toString() }
            throw AssertionError("Player failed to start: $state errNodes=$errNodes statusNodes=$statusNodes", failure)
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

        // Verify mute/unmute toggle controls ExoPlayer volume cleanly
        assertEquals(1.0f, readPlayerViewVolume(), 0.01f)
        ui.onNodeWithTag("video-mute").performClick()
        ui.waitUntil(5_000L) { readPlayerViewVolume() <= 0.01f }
        ui.onNodeWithTag("video-mute").performClick()
        ui.waitUntil(5_000L) { readPlayerViewVolume() >= 0.99f }

        // Pause playback via native PlayerView control
        showPlayerControls()
        onView(withId(androidx.media3.ui.R.id.exo_play_pause)).inRoot(isDialog()).perform(click())
        ui.waitUntil(5_000L) { !readPlayerViewPlaying() }

        // Seek to ~75% via native PlayerView timeline -> triggers high-offset Range request on Host
        val rangeCountBeforeSeek = fetchJson("$adminUrl/state").getInt("rangeRequests")
        clickProgressAt(0.75f)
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

        // Resume play briefly, toggle Fullscreen ON and OFF via native PlayerView button keeping the same readId
        val preparesBeforeFs = fetchJson("$adminUrl/state").getInt("distinctReadIds")
        showPlayerControls()
        onView(withId(androidx.media3.ui.R.id.exo_play_pause)).inRoot(isDialog()).perform(click())
        showPlayerControls()
        onView(withId(androidx.media3.ui.R.id.exo_fullscreen)).inRoot(isDialog()).perform(click())
        waitForTag("video-player-fullscreen")
        showPlayerControls()
        onView(withId(androidx.media3.ui.R.id.exo_fullscreen)).inRoot(isDialog()).perform(click())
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
            readPlayerViewDurationMs() > 0L && readPlayerViewPlaying()
        }
        val legacyState = fetchJson("$adminUrl/state")
        assertTrue("Legacy Host must serve via complete download fallback", legacyState.getInt("legacyFullDownloads") >= 1)
        ui.onNodeWithTag("video-close").performClick()
        waitForTagGone("video-player-inline")
    }

    @Test
    fun weakNetworkAutoSmoothFallbackAndManualQualitySwitch() {
        if (!requireAdmitted()) return
        val a = args()
        val endpoint = requireNotNull(a.getString("weakVideoEndpoint"))
        val secret = requireNotNull(a.getString("weakVideoSecret"))
        val fingerprintPrefix = a.getString("weakVideoFingerprintPrefix")
        val adminUrl = requireNotNull(a.getString("weakVideoAdminUrl"))

        ui.waitUntil(30_000) { !session.restoring }

        runBlocking {
            withContext(Dispatchers.Main) {
                session.resetAcceptance()
                session.changeLanguage("zh-Hans")
                session.connect(
                    name = "WeakNet Video Host",
                    address = endpoint,
                    secret = secret,
                    expectedFingerprintPrefix = fingerprintPrefix,
                )
            }
            waitUntil(25_000) { !session.loading && session.threads.isNotEmpty() }
            withContext(Dispatchers.Main) {
                session.selectThread(session.threads.first())
            }
            waitUntil(25_000) { !session.historyLoading && session.messages.isNotEmpty() }
        }

        // 1. Open high-bitrate video under weak network -> starts in Original, stalls, auto-switches to Smooth
        tapMarkdownLink("markdown-weak-video-msg-0")
        waitForTag("video-player-inline")

        try {
            ui.waitUntil(45_000L) {
                nodeText("video-quality") == "流畅" && hasTag("video-quality-notice")
            }
            ui.waitUntil(45_000L) {
                nodeText("video-quality") == "流畅" &&
                    readPlayerViewDurationMs() > 0L &&
                    readPlayerViewPlaying()
            }
        } catch (failure: androidx.compose.ui.test.ComposeTimeoutException) {
            val qualityText = runCatching { nodeText("video-quality") }.getOrElse { it.toString() }
            val statusText = runCatching { nodeText("video-status") }.getOrElse { "" }
            val errText = runCatching { nodeText("video-error") }.getOrElse { "" }
            val pv = runCatching { showPlayerControls() }.getOrNull()
            var diag = ""
            ui.runOnIdle {
                val p = pv?.player
                diag = "quality=$qualityText status=$statusText errText=$errText state=${p?.playbackState} playWhenReady=${p?.playWhenReady} isPlaying=${p?.isPlaying} dur=${p?.duration} pos=${p?.currentPosition} err=${p?.playerError}"
            }
            throw AssertionError("Auto-smooth fallback timeout: $diag", failure)
        }
        runBlocking { delay(1_500L) }
        assertTrue("Smooth preview should be actively playing", readPlayerViewPlaying())

        val stateAfterAuto = fetchJson("$adminUrl/state")
        assertTrue(
            "Expected initial original quality attempt before auto-fallback",
            stateAfterAuto.getInt("originalPrepares") >= 1,
        )
        assertTrue(
            "Expected smooth quality prepare after stall auto-fallback",
            stateAfterAuto.getInt("smoothPrepares") >= 1,
        )
        assertTrue(
            "Expected smooth range reads",
            stateAfterAuto.getInt("smoothRangeRequests") >= 1,
        )

        // 2. Manual switch: Smooth -> Original
        ui.onNodeWithTag("video-quality").performClick()
        waitForTag("video-quality-original")
        ui.onNodeWithTag("video-quality-original").performClick()
        ui.waitUntil(15_000L) { nodeText("video-quality") == "原画质" }

        runBlocking {
            withTimeout(15_000L) {
                while (fetchJson("$adminUrl/state").getInt("originalPrepares") < 2) {
                    delay(150L)
                }
            }
        }

        // 3. Manual switch back: Original -> Smooth
        ui.onNodeWithTag("video-quality").performClick()
        waitForTag("video-quality-smooth")
        ui.onNodeWithTag("video-quality-smooth").performClick()
        ui.waitUntil(25_000L) {
            nodeText("video-quality") == "流畅" &&
                readPlayerViewDurationMs() > 0L &&
                readPlayerViewPlaying()
        }

        val stateAfterManual = fetchJson("$adminUrl/state")
        assertTrue(stateAfterManual.getInt("smoothPrepares") >= 2)
        assertTrue(stateAfterManual.getInt("cancelRequests") >= 2)
        assertEquals(0, stateAfterManual.getInt("fullDownloads"))

        // 4. Close player -> cancels active smooth readId and stops further range requests
        ui.onNodeWithTag("video-close").performClick()
        waitForTagGone("video-player-inline")
        val cancelsBeforeClose = stateAfterManual.getInt("cancelRequests")
        runBlocking {
            withTimeout(10_000L) {
                while (fetchJson("$adminUrl/state").getInt("cancelRequests") <= cancelsBeforeClose) {
                    delay(100L)
                }
            }
        }
        val rangeCountAtClose = fetchJson("$adminUrl/state").getInt("totalRangeRequests")
        runBlocking { delay(800L) }
        assertEquals(
            "Closing video player must stop all further range reads",
            rangeCountAtClose,
            fetchJson("$adminUrl/state").getInt("totalRangeRequests"),
        )
    }
}
