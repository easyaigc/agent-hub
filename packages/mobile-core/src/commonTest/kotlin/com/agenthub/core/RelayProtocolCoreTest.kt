package com.agenthub.core

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RelayProtocolCoreTest {
    @Test
    fun canonicalOriginRejectsPathsPrivateHostsAndNormalizesPorts() {
        assertEquals("https://relay.51easyai.com", RelayProtocolCore.canonicalRelayOrigin("HTTPS://Relay.51EasyAI.com:443/").value)
        assertEquals("https://relay.51easyai.com:8443", RelayProtocolCore.canonicalRelayOrigin("https://relay.51easyai.com:8443").value)
        assertEquals("INVALID_RELAY_ORIGIN", RelayProtocolCore.canonicalRelayOrigin("https://relay.example.com/path").errorCode)
        assertEquals("INVALID_RELAY_ORIGIN", RelayProtocolCore.canonicalRelayOrigin("http://relay.example.com").errorCode)
        assertEquals("INVALID_RELAY_ORIGIN", RelayProtocolCore.canonicalRelayOrigin("https://192.168.1.10").errorCode)
        assertEquals(
            "http://127.0.0.1:8788",
            RelayProtocolCore.canonicalRelayOrigin("http://127.0.0.1:8788", allowLoopbackHttp = true).value,
        )
        assertTrue(RelayProtocolCore.isPrivateOrLoopbackHost("100.64.0.1"))
        assertFalse(RelayProtocolCore.isPrivateOrLoopbackHost("8.8.8.8"))
    }

    @Test
    fun inviteUriRoundTripsAndRejectsDuplicates() {
        val secret = "abCDef1234567890_XYz"
        val formatted = RelayProtocolCore.formatRelayInviteUri(
            relayUrl = "https://relay.51easyai.com/",
            roomSecret = secret,
            accessToken = "tok_12345678",
        )
        val uri = assertNotNull(formatted.value)
        val parsed = RelayProtocolCore.parseRelayInviteUri(uri)
        assertNull(parsed.errorCode)
        assertEquals("https://relay.51easyai.com", parsed.relayUrl)
        assertEquals(secret, parsed.roomSecret)
        assertEquals("tok_12345678", parsed.accessToken)

        val dup = RelayProtocolCore.parseRelayInviteUri("$uri&room=$secret")
        assertEquals("INVALID_RELAY_INVITE", dup.errorCode)
    }

    @Test
    fun tlvOuterAadAndInnerFramesRoundTripByteForByte() {
        val tunnelId = ByteArray(16) { it.toByte() }
        val aad = RelayProtocolCore.buildOuterFrameAad(tunnelId, directionCode = 0x01, seq = 42L, flags = 0x02)
        assertEquals(RelayProtocolCore.OUTER_AAD_BYTES, aad.size)
        val packet = aad + ByteArray(10) { 0x5a } + ByteArray(16) { 0x7e }
        val header = assertNotNull(RelayProtocolCore.unpackOuterHeader(packet))
        assertEquals(1, header.version)
        assertEquals(0x01.toByte(), header.directionCode)
        assertEquals(42L, header.seq)
        assertEquals(0x02, header.flags)

        val payload = "hello-relay".encodeToByteArray()
        val encoded = assertNotNull(RelayProtocolCore.encodeInnerFrame(0x01, 0x01, 7L, payload))
        val decoded = assertNotNull(RelayProtocolCore.decodeInnerFrame(encoded))
        assertEquals(0x01.toByte(), decoded.frameTypeCode)
        assertEquals(0x01, decoded.flags)
        assertEquals(7L, decoded.streamId)
        assertContentEquals(payload, decoded.payload)

        val caps = RelayProtocolCore.encodeCanonicalCaps(listOf("b", "a", "b"))
        assertEquals(
            RelayProtocolCore.encodeTlv(
                listOf(
                    RelayProtocolCore.uint32be(2L),
                    "a".encodeToByteArray(),
                    "b".encodeToByteArray(),
                ),
            ).toList(),
            caps.toList(),
        )
    }
}
