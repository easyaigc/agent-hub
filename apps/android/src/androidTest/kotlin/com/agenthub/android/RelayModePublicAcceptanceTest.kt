package com.agenthub.android

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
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
import java.net.URLEncoder
import java.util.UUID

/** Live public-relay E2EE & Jetpack Compose UI acceptance on Android Emulator against https://relay.51easyai.com. */
class RelayModePublicAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private val session get() = ui.activity.session
    private var admitted = false

    private fun args() = InstrumentationRegistry.getArguments()

    private fun requireAdmitted() {
        val enabled = args().getString("relayModePublicAcceptance") == "1"
        Assume.assumeTrue("Explicit relayModePublicAcceptance=1 instrumentation arg required", enabled)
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
                RelayTransportManager.invalidateAll()
                RelaySettingsStore.save(RelayNetworkMode.DIRECT, "", "", "")
                session.resetAcceptance()
            }
        }
    }

    private fun hasTag(tag: String): Boolean =
        ui.onAllNodesWithTag(tag, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()

    private fun waitForTag(tag: String, timeoutMs: Long = 20_000L) {
        ui.waitUntil(timeoutMs) { hasTag(tag) }
    }

    @Test
    fun relayModePublicEndToEndPairingAndUpload() = runBlocking {
        requireAdmitted()
        val inviteUri = requireNotNull(args().getString("relayInviteUri")) { "Missing relayInviteUri" }
        val expectedRoomId = requireNotNull(args().getString("expectedRoomId")) { "Missing expectedRoomId" }
        val expectedHostId = requireNotNull(args().getString("expectedHostId")) { "Missing expectedHostId" }
        val expectedFingerprint = requireNotNull(args().getString("expectedFingerprint")) { "Missing expectedFingerprint" }.lowercase()
        val hostKey = requireNotNull(args().getString("hostKey")) { "Missing hostKey" }

        // 1. Cross-language roomId parity & live room isolation on https://relay.51easyai.com
        val invite = RelayCodec.parseRelayInviteUri(inviteUri)
        val derived = RelayCrypto.deriveRoomKeys(invite.roomSecret, invite.relayUrl)
        assertEquals("Cross-language roomId must match Node.js byte-for-byte", expectedRoomId, derived.roomId)

        withContext(Dispatchers.IO) {
            val isolated = RelayGatewayClient(invite.relayUrl, RelayCodec.generateStrongRoomSecret(), invite.accessToken)
            try {
                val isolatedPeers = isolated.connect(10_000L)
                assertTrue("Unrelated room must see 0 peers", isolatedPeers.isEmpty())
            } finally {
                isolated.close()
            }
        }

        // 2. Navigate via real Compose UI: Sidebar -> Settings -> Relay & Network Mode
        waitForTag("open-sidebar")
        ui.onNodeWithTag("open-sidebar").performClick()
        waitForTag("sidebar-settings")
        ui.onNodeWithTag("sidebar-settings").performClick()
        waitForTag("settings-relay-network")
        ui.onNodeWithTag("settings-relay-network").performClick()
        waitForTag("relay-invite-input")

        // 3. Import live ahrelay://v1 invite URI & switch to Pure Relay mode
        ui.onNodeWithTag("relay-invite-input").performTextInput(inviteUri)
        waitForTag("relay-invite-apply")
        ui.onNodeWithTag("relay-invite-apply").performClick()

        ui.onNodeWithTag("relay-mode-relay").performClick()
        ui.onNodeWithTag("relay-save-button").performScrollTo().performClick()
        waitForTag("relay-notice")

        // 4. Test live public relay connection & wait for online peer row
        ui.onNodeWithTag("relay-test-button").performScrollTo().performClick()
        val peerTag = "relay-peer-$expectedHostId"
        ui.waitUntil(20_000L) { hasTag(peerTag) }

        // 5. Open pairing dialog & verify OOB fingerprint confirmation gate
        ui.onNodeWithTag(peerTag).performScrollTo().performClick()
        waitForTag("relay-pair-fingerprint")
        ui.onNodeWithTag("relay-pair-fingerprint").assertTextContains(expectedFingerprint, substring = true)
        ui.onNodeWithTag("relay-pair-submit").assertIsNotEnabled()

        // Enter grant key while OOB checkbox is still unchecked -> MUST remain disabled
        ui.onNodeWithTag("relay-pair-key").performTextInput(hostKey)
        ui.onNodeWithTag("relay-pair-submit").assertIsNotEnabled()

        // Check OOB confirmation -> submit becomes enabled -> pair E2EE over live https://relay.51easyai.com!
        ui.onNodeWithTag("relay-pair-oob-toggle").performClick()
        ui.onNodeWithTag("relay-pair-submit").assertIsEnabled()
        ui.onNodeWithTag("relay-pair-submit").performClick()

        // 6. Wait for pure-relay Host workspace to load into MobileSession
        withTimeout(25_000L) {
            while (withContext(Dispatchers.Main) {
                    session.selectedClient.id != expectedHostId ||
                        session.workspace?.threads?.none { it.title == "Android E2EE Relay Thread" } != false
                }) {
                if (hasTag("relay-pair-error")) {
                    val nodes = ui.onAllNodesWithTag("relay-pair-error", useUnmergedTree = true).fetchSemanticsNodes()
                    val msg = nodes.firstOrNull()?.config?.getOrNull(SemanticsProperties.Text)?.joinToString("")
                    throw AssertionError("Relay pairing dialog displayed error: $msg")
                }
                delay(150)
            }
        }
        val pairedClient = withContext(Dispatchers.Main) { session.selectedClient }
        assertTrue("Client must be pure-relay", pairedClient.isPureRelay)
        assertTrue("Client must be online", pairedClient.online)
        val deviceToken = withContext(Dispatchers.Main) { session.credential(expectedHostId) }
        assertEquals(43, deviceToken.length)

        // 7. Deep protocol checks over live https://relay.51easyai.com:
        //    - Wrong pin -> TLS_CERT_CHANGED
        //    - Authenticated ETag 304 + gzip
        //    - P2P_SIGNAL -> P2P_DISABLED
        //    - 300 KiB multi-chunk binary resumable upload verified SHA-256
        withContext(Dispatchers.IO) {
            val gw = RelayGatewayClient(invite.relayUrl, invite.roomSecret, invite.accessToken)
            try {
                val peers = gw.connect(10_000L)
                val targetPeer = peers.first { it.hostId == expectedHostId }

                var sawCertChanged = false
                try {
                    gw.openTunnel(expectedHostId, targetPeer.target, "a".repeat(64), 10_000L)
                } catch (err: RelayException) {
                    sawCertChanged = err.code == "TLS_CERT_CHANGED"
                }
                assertTrue("Mismatched pin must fail with TLS_CERT_CHANGED", sawCertChanged)

                val tunnel = gw.openTunnel(expectedHostId, targetPeer.target, expectedFingerprint, 12_000L)
                try {
                    tunnel.authenticateDevice(deviceToken, targetPeer.target, 10_000L)

                    val ws1 = tunnel.httpRequest(
                        method = "GET",
                        path = "/v1/workspace?hostId=$expectedHostId",
                        headers = mapOf("authorization" to "Bearer $deviceToken", "accept" to "application/json"),
                        allowConditionalCache = true,
                        cacheScopeKey = "android-live-test",
                    )
                    assertEquals(200, ws1.statusCode)
                    assertFalse(ws1.fromCache304)
                    assertTrue("First workspace GET must return ETag", !ws1.headers["etag"].isNullOrEmpty())

                    val ws2 = tunnel.httpRequest(
                        method = "GET",
                        path = "/v1/workspace?hostId=$expectedHostId",
                        headers = mapOf("authorization" to "Bearer $deviceToken", "accept" to "application/json"),
                        allowConditionalCache = true,
                        cacheScopeKey = "android-live-test",
                    )
                    assertEquals(200, ws2.statusCode)
                    assertTrue("Second workspace GET must hit ETag 304", ws2.fromCache304)
                    assertEquals(ws1.bodyText, ws2.bodyText)

                    val p2p = tunnel.probeP2pSignal(5_000L)
                    assertEquals("P2P_DISABLED", p2p.optString("code"))

                    // 300 KiB multi-chunk resumable upload
                    val payloadSize = 300 * 1024
                    val uploadBytes = ByteArray(payloadSize) { i -> ((i * 31 + 17) and 0xff).toByte() }
                    val uploadSha = RelayCodec.bytesToHexLower(RelayCrypto.sha256(uploadBytes))
                    val uploadId = UUID.randomUUID().toString().lowercase()
                    val targetEncoded = URLEncoder.encode(targetPeer.target.toJson().toString(), "UTF-8")
                    val manifest = JSONObject()
                        .put("version", 1)
                        .put("id", uploadId)
                        .put("purpose", "file-transfer")
                        .put("hostId", expectedHostId)
                        .put("threadId", JSONObject.NULL)
                        .put("creationId", JSONObject.NULL)
                        .put("attachmentId", JSONObject.NULL)
                        .put("name", "android-relay-300k.bin")
                        .put("mediaType", "application/octet-stream")
                        .put("sizeBytes", payloadSize)
                        .put("sha256", uploadSha)
                    val prepRes = tunnel.httpRequest(
                        method = "POST",
                        path = "/v1/uploads?hostId=$expectedHostId&target=$targetEncoded&id=$uploadId",
                        headers = mapOf("authorization" to "Bearer $deviceToken", "content-type" to "application/json"),
                        body = manifest.toString().toByteArray(Charsets.UTF_8),
                    )
                    assertEquals("Upload prepare must succeed: ${prepRes.bodyText}", 200, prepRes.statusCode)

                    val chunkSize = 128 * 1024
                    var offset = 0
                    while (offset < payloadSize) {
                        val end = minOf(payloadSize, offset + chunkSize)
                        val chunk = uploadBytes.copyOfRange(offset, end)
                        val chunkSha = RelayCodec.bytesToHexLower(RelayCrypto.sha256(chunk))
                        val chunkRes = tunnel.httpRequest(
                            method = "POST",
                            path = "/v1/uploads/chunk?hostId=$expectedHostId&target=$targetEncoded&id=$uploadId&offset=$offset",
                            headers = mapOf(
                                "authorization" to "Bearer $deviceToken",
                                "content-type" to "application/octet-stream",
                                "x-content-sha256" to chunkSha,
                            ),
                            body = chunk,
                            timeoutMs = 30_000L,
                        )
                        assertEquals("Chunk at $offset failed: ${chunkRes.bodyText}", 200, chunkRes.statusCode)
                        offset = end
                    }
                    val compRes = tunnel.httpRequest(
                        method = "POST",
                        path = "/v1/uploads/complete?hostId=$expectedHostId&target=$targetEncoded&id=$uploadId",
                        headers = mapOf("authorization" to "Bearer $deviceToken", "content-type" to "application/json"),
                        body = "{}".toByteArray(Charsets.UTF_8),
                        timeoutMs = 30_000L,
                    )
                    assertEquals("Upload complete failed: ${compRes.bodyText}", 200, compRes.statusCode)
                } finally {
                    tunnel.close("TEST_DONE", notifyGateway = true)
                }
            } finally {
                gw.close()
            }
        }
    }
}
