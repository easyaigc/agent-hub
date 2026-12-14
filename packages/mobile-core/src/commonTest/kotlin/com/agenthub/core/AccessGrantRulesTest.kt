package com.agenthub.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AccessGrantRulesTest {
    @Test
    fun recognizesAndExtractsGrantCodes() {
        val tempCode = "aht_" + "a".repeat(24)
        val permCode = "ahp_" + "B123_".repeat(5)
        assertTrue(AccessGrantRules.isAccessGrantCode(tempCode))
        assertTrue(AccessGrantRules.isAccessGrantCode("  $permCode  "))
        assertFalse(AccessGrantRules.isAccessGrantCode("aht_short"))
        assertFalse(AccessGrantRules.isAccessGrantCode("token with space " + "a".repeat(20)))

        assertEquals(tempCode, AccessGrantRules.extractCode("授权码：$tempCode\n地址：https://mac.local:8788"))
        assertEquals(permCode, AccessGrantRules.extractCode("Paste here: $permCode done"))
        assertNull(AccessGrantRules.extractCode("hello world"))
    }

    @Test
    fun parsesMultilineShareBundleAndStandaloneCode() {
        val code = "aht_" + "0123456789abcdef".repeat(2)
        val bundle = """
            电脑：Mac Mini M4 Pro
            地址：https://192.168.1.10:8788, https://100.64.0.2:8788
            指纹前 8 位：ABCD 1234
            临时授权码：$code
        """.trimIndent()
        val parsed = assertNotNull(AccessGrantRules.parse(bundle))
        assertEquals("Mac Mini M4 Pro", parsed.name)
        assertEquals(listOf("https://192.168.1.10:8788", "https://100.64.0.2:8788"), parsed.endpoints)
        assertEquals("abcd1234", parsed.fingerprintPrefix)
        assertEquals(code, parsed.code)

        val directCode = assertNotNull(AccessGrantRules.parse(code))
        assertEquals(code, directCode.code)
        assertTrue(directCode.endpoints.isEmpty())

        assertNull(AccessGrantRules.parse("random text without labels or urls"))
    }
}
