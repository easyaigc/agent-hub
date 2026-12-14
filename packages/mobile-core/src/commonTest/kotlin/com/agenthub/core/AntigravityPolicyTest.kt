package com.agenthub.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AntigravityPolicyTest {
    @Test
    fun normalizesCapabilitiesConsistentlyAcrossModes() {
        val bound = AntigravityPolicy.normalizedCapabilities(listOf("antigravity:desktop:v1"), "bound-v1")
        assertEquals(
            listOf("antigravity:desktop:v1", "reply", "commands:target-bound:v1"),
            bound,
        )

        val machine = AntigravityPolicy.normalizedCapabilities(
            listOf("antigravity:history:v1", "antigravity:desktop:v1"),
            "machine-v2",
        )
        assertEquals(
            listOf(
                "antigravity:history:v1",
                "antigravity:desktop:v1",
                "antigravity:desktop:v2",
                "reply",
                "events",
                "commands:target-bound:v1",
            ),
            machine,
        )
        val full = AntigravityPolicy.normalizedCapabilities(
            listOf(
                "subagents:history",
                "antigravity:history:v1",
                "antigravity:desktop:v1",
                "antigravity:queue:v1",
                "antigravity:steer:v1",
                "antigravity:stop:v1",
            ),
            "machine-v2",
        )
        assertTrue("subagents:history:read:v1" in full)
        assertTrue("queue" in full)
        assertTrue("steer" in full)
        assertTrue("queue:execute" in full)
        assertTrue("stop" in full)
    }

    @Test
    fun mapsRunStatesPhasesReceiptsAndIds() {
        assertEquals("antigravity:c1", AntigravityPolicy.epoch("c1"))
        assertEquals("running", AntigravityPolicy.mapRunState("RUN_STATE_RUNNING"))
        assertEquals("running", AntigravityPolicy.mapRunState("RUN_STATE_CANCELLING"))
        assertEquals("idle", AntigravityPolicy.mapRunState("RUN_STATE_IDLE"))
        assertEquals("unknown", AntigravityPolicy.mapRunState("OTHER"))

        assertEquals("running", AntigravityPolicy.mapPhase("running"))
        assertEquals("idle", AntigravityPolicy.mapPhase("idle"))
        assertEquals("unknown", AntigravityPolicy.mapPhase("booting"))

        assertEquals("submitted", AntigravityPolicy.mapReceiptState("accepted"))
        assertEquals("submitted", AntigravityPolicy.mapReceiptState("running"))
        assertEquals("queued", AntigravityPolicy.mapReceiptState("queued"))
        assertEquals("completed", AntigravityPolicy.mapReceiptState("completed"))
        assertEquals("uncertain", AntigravityPolicy.mapReceiptState("bogus"))

        assertTrue(AntigravityPolicy.isValidConversationId("aaaaaaaa-1111-4111-8111-111111111111"))
        assertFalse(AntigravityPolicy.isValidConversationId("not-a-uuid"))
    }

    @Test
    fun enforcesSharedCoordinationSendAndWaitingRules() {
        assertFalse(
            AntigravityPolicy.coordinationCanSend(
                ready = false, machineMode = false, phase = "idle", pending = false,
                directoryReady = false, conversationIdleInDirectory = false, hasIncompleteOperationInConversation = false,
            ),
        )
        assertTrue(
            AntigravityPolicy.coordinationCanSend(
                ready = true, machineMode = false, phase = "idle", pending = false,
                directoryReady = false, conversationIdleInDirectory = false, hasIncompleteOperationInConversation = false,
            ),
        )
        assertFalse(
            AntigravityPolicy.coordinationCanSend(
                ready = true, machineMode = true, phase = "idle", pending = false,
                directoryReady = true, conversationIdleInDirectory = true, hasIncompleteOperationInConversation = true,
            ),
        )
        assertTrue(
            AntigravityPolicy.coordinationCanSend(
                ready = true, machineMode = true, phase = "running", pending = false,
                directoryReady = true, conversationIdleInDirectory = true, hasIncompleteOperationInConversation = false,
            ),
        )

        assertTrue(AntigravityPolicy.coordinationCanSubmitText("hello"))
        assertFalse(AntigravityPolicy.coordinationCanSubmitText("   \n\t "))
        assertFalse(AntigravityPolicy.coordinationCanSubmitText("x".repeat(4001)))

        assertFalse(AntigravityPolicy.shouldClearCoordinationWaiting(receiptCompleted = false))
        assertTrue(AntigravityPolicy.shouldClearCoordinationWaiting(receiptCompleted = true))
        assertEquals("空闲", AntigravityPolicy.coordinationStatusKey(ready = true, canSend = true, phase = "idle"))
        assertEquals("结果未知", AntigravityPolicy.coordinationStatusKey(ready = true, canSend = false, phase = "unknown"))
    }
}
