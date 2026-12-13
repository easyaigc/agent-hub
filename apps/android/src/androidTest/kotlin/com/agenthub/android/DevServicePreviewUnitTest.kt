package com.agenthub.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class DevServicePreviewUnitTest {
    @Test
    fun expandsNumericPortShortcut() {
        assertEquals("http://localhost:5173", DevPreviewUrls.expandShortcut("5173"))
        assertEquals("http://localhost:3000", DevPreviewUrls.expandShortcut("  3000  "))
        assertEquals("http://127.0.0.1:4173/app", DevPreviewUrls.expandShortcut("http://127.0.0.1:4173/app"))
    }

    @Test
    fun validatesLocalHttpDevUrlsAndStripsFragment() {
        assertEquals(
            "http://localhost:5173/",
            DevPreviewUrls.validateAndNormalize("5173").toString(),
        )
        assertEquals(
            "http://127.0.0.1:4173/dashboard?tab=live",
            DevPreviewUrls.validateAndNormalize("http://127.0.0.1:4173/dashboard?tab=live#section").toString(),
        )
        assertEquals(
            "http://[::1]:8080/api",
            DevPreviewUrls.validateAndNormalize("http://[::1]:8080/api").toString(),
        )
    }

    @Test
    fun rejectsNonLocalNonHttpCredentialsAndLowPorts() {
        val invalid = listOf(
            "https://localhost:5173",
            "http://example.com:5173",
            "http://192.168.1.10:5173",
            "http://localhost:80",
            "http://localhost:1023",
            "http://localhost",
            "http://user:pass@localhost:5173",
            "javascript:alert(1)",
            "file:///etc/hosts",
            "",
        )
        for (raw in invalid) {
            assertThrows("Expected rejection for $raw", CodexCommandError::class.java) {
                DevPreviewUrls.validateAndNormalize(raw)
            }
        }
    }

    @Test
    fun rewritesPreservedPathAndQueryFromLocalGatewayOrigin() {
        assertEquals(
            "http://localhost:5173/settings?mode=edit",
            DevPreviewUrls.rewritePathFromLocal(
                "http://127.0.0.1:54321/settings?mode=edit#ignored",
                "http://localhost:5173/initial",
            ),
        )
    }
}
