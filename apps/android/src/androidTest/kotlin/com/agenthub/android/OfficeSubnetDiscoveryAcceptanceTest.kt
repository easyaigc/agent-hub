package com.agenthub.android

import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import com.agenthub.core.TargetScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestRule
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Collections
import java.util.concurrent.Executors

/**
 * Real-emulator acceptance for F06 (Android trusted office subnet auto-learning, persistence & auto-discovery):
 * - Strict RFC1918 CIDR parsing, real mask computation (no /24 guessing), containment deduplication
 * - Authenticated GET /v1/discovery/networks decoding including >64 KiB (2,048 networks) payloads and 404 preservation
 * - Persistence round-trip & backward compatibility with legacy codexDirect JSON
 * - OfficeHostDiscovery priority-first + round-robin scheduling, spoof rejection, stop/preserve/late-barrier, and OfficeDiscoverySection UI
 */
class OfficeSubnetDiscoveryAcceptanceTest {
    @get:Rule(order = 0)
    val foreground: TestRule = NativeTestForeground()

    @get:Rule(order = 1)
    val ui = createAndroidComposeRule<MainActivity>()

    private val testTarget = TargetScope("codex", null, null, "host-office-1", "ws-1", "desktop-runtime")
    private val testFp = "a".repeat(64)

    @Test
    fun parsesStrictRfc1918ScopesMasksAndContainmentDeduplication() {
        val slash23 = requireNotNull(OfficeDiscoveryScope.fromInterfaceMask("10.20.5.17", "255.255.254.0"))
        assertEquals("10.20.4.0/23", slash23.cidr)
        assertEquals(510, slash23.addressCount)
        assertEquals("10.20.4.1", slash23.addressAt(0))
        assertEquals("10.20.5.254", slash23.addressAt(509))
        assertTrue(slash23.contains("10.20.5.17"))
        assertFalse(slash23.contains("10.20.4.0"))
        assertFalse(slash23.contains("10.20.5.255"))

        // Rejects non-contiguous mask, unaligned network, public IP, CGNAT, link-local
        assertNull(OfficeDiscoveryScope.fromInterfaceMask("10.20.5.17", "255.255.0.255"))
        assertNull(OfficeDiscoveryScope.parseOrNull("10.20.5.1/23"))
        assertNull(OfficeDiscoveryScope.parseOrNull("8.8.8.0/24"))
        assertNull(OfficeDiscoveryScope.parseOrNull("100.64.0.0/24"))
        assertNull(OfficeDiscoveryScope.parseOrNull("169.254.1.0/24"))

        // Containment deduplication removes narrower subset 10.20.5.0/24 covered by 10.20.4.0/23
        val s24 = requireNotNull(OfficeDiscoveryScope.parseOrNull("10.20.5.0/24"))
        val other = requireNotNull(OfficeDiscoveryScope.parseOrNull("192.168.8.0/24"))
        val deduped = OfficeDiscoveryScope.unique(listOf(s24, other, slash23, other))
        assertEquals(listOf("10.20.4.0/23", "192.168.8.0/24"), deduped.map { it.cidr })

        // Legacy LAN endpoint inference only matches active local LAN, never remote IP
        val local = listOf(HostDiscoveryNetwork("10.20.5.99", "10.20.4.0/23"))
        assertEquals(
            listOf(HostDiscoveryNetwork("10.20.5.17", "10.20.4.0/23")),
            LocalDiscoveryNetworks.inferForVerifiedLanEndpoint("https://10.20.5.17:8796", local),
        )
        assertNull(LocalDiscoveryNetworks.inferForVerifiedLanEndpoint("https://192.168.99.5:8796", local))
    }

    @Test
    fun decodesLargeAuthenticatedDiscoveryNetworksAndPersistsBackwardCompatibly() {
        // Build a 2,048-entry (>100 KiB) valid authenticated discoveryNetworks payload
        val entries = JSONArray()
        for (i in 0 until 2048) {
            val second = 16 + (i / 256)
            val third = i % 256
            entries.put(JSONObject().put("address", "172.$second.$third.10").put("cidr", "172.$second.$third.0/24"))
        }
        val wire = JSONObject()
            .put("version", 1)
            .put("target", encodeTarget(testTarget))
            .put("networks", entries)
            .toString()
        assertTrue("Payload must exceed 64 KiB public descriptor cap", wire.toByteArray(Charsets.UTF_8).size > 65_536)

        val decoded = AuthenticatedHostDiscoveryNetworks.decode(wire, testTarget)
        assertEquals(2048, decoded.size)
        assertEquals("172.16.0.10", decoded.first().address)
        assertEquals("172.23.255.0/24", decoded.last().cidr)

        // Wrong target and public range are rejected
        val wrongTarget = TargetScope("codex", null, null, "host-other", "ws-1", "desktop-runtime")
        assertThrows(IllegalArgumentException::class.java) {
            AuthenticatedHostDiscoveryNetworks.decode(wire, wrongTarget)
        }
        val publicWire = JSONObject()
            .put("version", 1)
            .put("target", encodeTarget(testTarget))
            .put("networks", JSONArray().put(JSONObject().put("address", "8.8.8.8").put("cidr", "8.8.8.0/24")))
            .toString()
        assertThrows(IllegalArgumentException::class.java) {
            AuthenticatedHostDiscoveryNetworks.decode(publicWire, testTarget)
        }

        // Backward compatibility: legacy JSON without discoveryNetworks decodes cleanly
        val legacyDirect = PairedCodexConnection(testTarget, testFp, listOf(CodexRoute("https://10.20.5.17:8796", "lan")))
        val legacyJson = encodeCodexDirect(legacyDirect)
        assertFalse(legacyJson.has("discoveryNetworks"))
        assertEquals(legacyDirect, decodeCodexDirect(legacyJson))

        // New JSON with discoveryNetworks round-trips losslessly
        val learned = listOf(HostDiscoveryNetwork("10.20.5.17", "10.20.4.0/23"))
        val updatedDirect = legacyDirect.copy(discoveryNetworks = learned)
        val encoded = encodeCodexDirect(updatedDirect)
        assertTrue(encoded.has("discoveryNetworks"))
        assertEquals(updatedDirect, decodeCodexDirect(encoded))

        // Live HTTP GET /v1/discovery/networks via NativeHostReads (handles >64 KiB and 404 safely)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val pool = Executors.newCachedThreadPool()
        var return404 = false
        val worker = pool.submit {
            repeat(2) {
                val sock = server.accept()
                sock.use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                    val reqLine = reader.readLine().orEmpty()
                    var auth = ""
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Authorization:", ignoreCase = true)) auth = line
                    }
                    val out = s.getOutputStream()
                    if (return404) {
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}".toByteArray())
                    } else {
                        assertTrue(reqLine.contains("/v1/discovery/networks?hostId=host-office-1"))
                        assertTrue(auth.contains("Bearer office-token-123"))
                        val bodyBytes = wire.toByteArray(Charsets.UTF_8)
                        out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bodyBytes.size}\r\n\r\n".toByteArray())
                        out.write(bodyBytes)
                    }
                    out.flush()
                }
            }
        }
        try {
            val client = MobileClient(
                id = "host-office-1",
                name = "Office Mac",
                scope = testTarget,
                endpoint = "http://127.0.0.1:${server.localPort}",
                online = true,
                mode = "desktop-runtime",
                isDemo = false,
            )
            val reads = NativeHostReads { "office-token-123" }
            val fetched = runBlocking { reads.discoveryNetworks(client, testTarget) }
            assertNotNull(fetched)
            assertEquals(2048, fetched!!.size)

            return404 = true
            val on404 = runBlocking { reads.discoveryNetworks(client, testTarget) }
            assertNull("404 must return null so existing learned networks are preserved", on404)
            worker.get()
        } finally {
            server.close()
            pool.shutdownNow()
        }
    }

    @Test
    fun officeDiscoveryUiPriorityScanSpoofGuardStopBarrierAndRetry() {
        val session = ui.activity.session
        ui.waitUntil(30_000) { !session.restoring }

        // 1. Empty state when no local LAN and no learned networks
        val emptyDiscovery = OfficeHostDiscovery(localNetworksProvider = { emptyList() })
        ui.activityRule.scenario.onActivity { activity ->
            activity.setContent {
                MaterialTheme {
                    Surface {
                        Column(Modifier.verticalScroll(rememberScrollState())) {
                            OfficeDiscoverySection(session = session, discovery = emptyDiscovery)
                        }
                    }
                }
            }
        }
        ui.waitUntil(5_000) {
            ui.onAllNodesWithTag("office-discovery-awaiting-network", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty()
        }

        // 2. Learned scope scan with priority addresses first, Codex + EasyWork discovery, spoof guard, stop & late barrier
        val probeOrder = Collections.synchronizedList(mutableListOf<String>())
        val holdSecond = CompletableDeferred<Unit>()
        val codexHostId = "office-codex-mac"
        val codexTarget = TargetScope("codex", null, null, codexHostId, "ws-mac", "desktop-runtime")
        val codexFp = "b".repeat(64)
        val spoofedTarget = TargetScope("codex", null, null, "saved-pinned-host", "ws-pin", "desktop-runtime")
        val savedPinnedFp = "c".repeat(64)
        val spoofedWrongFp = "d".repeat(64)

        val ewJson = JSONObject()
            .put("name", "Office EasyWork")
            .put("fingerprint", "e".repeat(64))
            .put("publicKey", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
            .put(
                "target",
                JSONObject()
                    .put("desktopDeviceId", "ew-office-dev-1")
                    .put("workspaceId", "ws-ew")
                    .put("runtimeId", "rt-ew")
                    .put("account", JSONObject().put("authority", "https://auth.example").put("subject", "u1")),
            )

        // Attach a saved client with learned office subnet 10.20.5.16/30 (usable: .17, .18) where .18 is the learned priority address
        val savedClient = MobileClient(
            id = "saved-pinned-host",
            name = "Saved Pinned",
            scope = spoofedTarget,
            endpoint = "https://10.20.5.17:8796",
            online = false,
            mode = "desktop-runtime",
            isDemo = false,
            codexDirect = PairedCodexConnection(
                target = spoofedTarget,
                fingerprint = savedPinnedFp,
                routes = listOf(CodexRoute("https://10.20.5.17:8796", "lan")),
                discoveryNetworks = listOf(HostDiscoveryNetwork("10.20.5.18", "10.20.5.16/30")),
            ),
        )
        ui.runOnIdle {
            session.resetAcceptance()
            session.installAcceptanceClient(savedClient)
        }

        val liveDiscovery = OfficeHostDiscovery(
            localNetworksProvider = { emptyList() },
            probeCodex = { endpoint ->
                probeOrder.add(endpoint)
                when (endpoint) {
                    "https://10.20.5.18:8796" -> CodexDescriptor(
                        name = "Office Studio Mac",
                        target = codexTarget,
                        fingerprint = codexFp,
                        routes = listOf(CodexRoute(endpoint, "lan")),
                    )
                    "https://10.20.5.17:8796" -> {
                        holdSecond.await()
                        // Spoofed wrong fingerprint for saved-pinned-host -> must be dropped!
                        CodexDescriptor(
                            name = "Spoofed Host",
                            target = spoofedTarget,
                            fingerprint = spoofedWrongFp,
                            routes = listOf(CodexRoute(endpoint, "lan")),
                        )
                    }
                    else -> null
                }
            },
            probeEasyWork = { endpoint ->
                probeOrder.add(endpoint)
                if (endpoint == "https://10.20.5.18:4319") EasyWorkHostDescriptor(ewJson) else null
            },
        )

        ui.activityRule.scenario.onActivity { activity ->
            activity.setContent {
                MaterialTheme {
                    Surface {
                        Column(Modifier.verticalScroll(rememberScrollState())) {
                            OfficeDiscoverySection(session = session, discovery = liveDiscovery)
                        }
                    }
                }
            }
        }

        // Wait until priority address 10.20.5.18 discovers both Codex and EasyWork hosts while .17 is still held
        ui.waitUntil(10_000) {
            ui.onAllNodesWithTag("office-codex-$codexHostId", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() &&
                ui.onAllNodesWithTag("office-easywork-ew-office-dev-1", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }

        // Verify priority learned address 10.20.5.18 was scheduled first
        assertTrue(
            "Priority address 10.20.5.18 must be probed first, got $probeOrder",
            probeOrder.firstOrNull()?.contains("10.20.5.18") == true,
        )

        // User stops scan -> progress and discovered rows stay preserved; releasing late spoofed response does not add rows
        ui.onNodeWithTag("office-discovery-stop").performClick()
        ui.waitUntil(5_000) { !liveDiscovery.searching }
        val completedAtStop = liveDiscovery.completed
        holdSecond.complete(Unit)
        runBlocking { delay(250) }
        assertEquals("Late responses after stop must not advance completed counter", completedAtStop, liveDiscovery.completed)
        assertTrue(liveDiscovery.codexHosts.any { it.id == codexHostId })
        assertTrue(liveDiscovery.easyworkHosts.any { it.deviceId == "ew-office-dev-1" })
        assertTrue(liveDiscovery.codexHosts.none { it.id == "saved-pinned-host" })

        // Retry scan finishes cleanly and still rejects spoofed descriptor for saved-pinned-host
        ui.onNodeWithTag("office-discovery-retry").performClick()
        ui.waitUntil(10_000) { !liveDiscovery.searching && liveDiscovery.completed == liveDiscovery.total && liveDiscovery.total == 4 }
        assertTrue("Spoofed descriptor must never appear for saved pinned host", liveDiscovery.codexHosts.none { it.id == "saved-pinned-host" })
        assertTrue(liveDiscovery.codexHosts.any { it.id == codexHostId })
        assertTrue(liveDiscovery.easyworkHosts.any { it.deviceId == "ew-office-dev-1" })

        ui.runOnIdle { session.resetAcceptance() }
    }
}
