package com.agenthub.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class AntigravityPolicyTest {
    @Test
    fun showsOnlyTheCurrentFailedTurnAndKeepsTheOriginalReceiptReason() {
        val reason = "额度已用尽，预计 23:24 重置"
        assertEquals("op", AntigravityPolicy.receiptTurnId("failed", "op", reason))
        assertEquals(null, AntigravityPolicy.receiptTurnId("failed", "op", "ANTIGRAVITY_EFFORT_UNAVAILABLE"))
        assertEquals(null, AntigravityPolicy.receiptTurnId("uncertain", "op", null))
        assertEquals(reason, AntigravityPolicy.receiptFailure("failed", reason))
        assertTrue(AntigravityPolicy.receiptFailure("failed", null)!!.contains("任务失败"))
        assertTrue(AntigravityPolicy.receiptFailure("failed", "ANTIGRAVITY_EFFORT_UNAVAILABLE")!!.contains("推理强度"))
        for (state in listOf("completed", "cancelled", "interrupted", "uncertain", "running")) {
            assertEquals(null, AntigravityPolicy.receiptFailure(state, reason))
        }
        assertEquals(reason, AntigravityPolicy.currentFailure(true, "idle", false, "turnFailure", reason))
        assertEquals(null, AntigravityPolicy.currentFailure(false, "idle", false, "turnFailure", reason))
        assertEquals(null, AntigravityPolicy.currentFailure(true, "running", true, "turnFailure", reason))
        assertEquals(null, AntigravityPolicy.currentFailure(true, "idle", true, "turnFailure", reason))
        assertEquals(null, AntigravityPolicy.currentFailure(true, "idle", false, "agentMessage", reason))
    }

    @Test
    fun promotesOnlyRuntimeQuotaWarningsOutOfToolGroups() {
        val notice = "[quota] model gemini-test is low on quota (4% remaining, resets at 2026-12-28T15:24:52Z)"
        val oldTool = AntigravityPolicy.normalizeHistoryMessage("a", "tool", "tool", "[配额提示] ...", notice, "completed")
        val embedded = AntigravityPolicy.normalizeHistoryMessage("b", "assistant", "systemMessage", "<SYSTEM_MESSAGE>\n$notice\n</SYSTEM_MESSAGE>", null, "completed")
        for (messages in listOf(oldTool, embedded)) {
            val item = messages.single()
            assertEquals("assistant", item.role)
            assertEquals("systemMessage", item.kind)
            assertEquals("completed", item.status)
            assertTrue(item.text.contains("4%") && item.text.contains("15:24:52") && item.text.contains("gemini-test"))
        }
        val user = AntigravityPolicy.normalizeHistoryMessage("c", "user", "userMessage", notice, null, "completed").single()
        assertEquals("user", user.role)
        assertEquals(notice, user.text)
    }

    @Test
    fun approvalsRequireAReadyMachineHandlerAndHistory() {
        val caps = listOf("antigravity:history:v1", "antigravity:approvals:v1")
        assertTrue("approvals" in AntigravityPolicy.normalizedCapabilities(caps, "machine-v2"))
        assertFalse("approvals" in AntigravityPolicy.normalizedCapabilities(caps, "bound-v1"))
        for (cap in caps) assertFalse("approvals" in AntigravityPolicy.normalizedCapabilities(listOf(cap), "machine-v2"))
    }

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

    @Test
    fun normalizesLegacyHostRuntimeSystemMessagesIntoCollapsibleToolRows() {
        val bgFinished = AntigravityPolicy.normalizeHistoryMessage(
            id = "agy-sys-479",
            role = "assistant",
            kind = "systemMessage",
            text = "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:40:43Z sender=6841c83c-8862-4c9a-aced-e2aa938e3634/task-479 priority=MESSAGE_PRIORITY_HIGH content=Task \"task-479\" finished with result:\nCommand exited with code 1.\nFAIL pkg/foo\n</SYSTEM_MESSAGE>",
            detail = null,
            status = "completed",
        )
        assertEquals(1, bgFinished.size)
        assertEquals("tool", bgFinished[0].role)
        assertEquals("commandExecution", bgFinished[0].kind)
        assertEquals("failed", bgFinished[0].status)
        assertTrue(bgFinished[0].text.contains("退出码 1"))
        assertTrue(bgFinished[0].detail.orEmpty().contains("FAIL pkg/foo"))

        val bgRunningHist = AntigravityPolicy.normalizeHistoryMessage(
            id = "agy-sys-478",
            role = "assistant",
            kind = "systemMessage",
            text = "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:37:38Z sender=6841c83c-8862-4c9a-aced-e2aa938e3634/task-479 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 120s: go test ./...\n</SYSTEM_MESSAGE>",
            detail = null,
            status = "completed",
            isLiveTail = false,
        )
        assertEquals("tool", bgRunningHist[0].role)
        assertEquals("commandExecution", bgRunningHist[0].kind)
        assertEquals("completed", bgRunningHist[0].status)

        // Genuine Agent Hub system message keeps systemMessage badge and unwraps envelope + op tag
        val genuineSys = AntigravityPolicy.normalizeHistoryMessage(
            id = "agy-sys-op",
            role = "assistant",
            kind = "systemMessage",
            text = "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:41:20Z sender=system priority=MESSAGE_PRIORITY_HIGH content=来自：MacBook 128G 汇报\n\n[Agent Hub operation 2c7b6bc0-0c70-4039-898e-802f1cd978f7]\n</SYSTEM_MESSAGE>",
            detail = null,
            status = "completed",
        )
        assertEquals(1, genuineSys.size)
        assertEquals("assistant", genuineSys[0].role)
        assertEquals("systemMessage", genuineSys[0].kind)
        assertEquals("来自：MacBook 128G 汇报", genuineSys[0].text)

        // Plain synthetic system message stays untouched
        val plainSys = AntigravityPolicy.normalizeHistoryMessage(
            id = "alpha-sys-0",
            role = "assistant",
            kind = "systemMessage",
            text = "System instruction header",
            detail = null,
            status = "completed",
        )
        assertEquals("assistant", plainSys[0].role)
        assertEquals("systemMessage", plainSys[0].kind)
        assertEquals("System instruction header", plainSys[0].text)

        // Embedded <SYSTEM_MESSAGE> inside assistant message splits into clean prose + collapsed tool row
        val split = AntigravityPolicy.normalizeHistoryMessage(
            id = "agy-msg-9",
            role = "assistant",
            kind = "agentMessage",
            text = "继续等待测试完成。\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[board] the latest message is #12\n</SYSTEM_MESSAGE>",
            detail = null,
            status = "completed",
        )
        assertEquals(2, split.size)
        assertEquals("assistant", split[0].role)
        assertEquals("继续等待测试完成。", split[0].text)
        assertEquals("tool", split[1].role)
        assertEquals("tool", split[1].kind)

        // Verify MessageProjection actually collapses normalized runtime notifications into a single tools row
        val timeline = MessageProjection.project(
            messages = listOf(
                TimelineMessage("u1", "user", "run tests", "userMessage", "completed", null, null, null),
                TimelineMessage(bgRunningHist[0].id, bgRunningHist[0].role, bgRunningHist[0].text, bgRunningHist[0].kind, bgRunningHist[0].status, null, null, null),
                TimelineMessage(bgFinished[0].id, bgFinished[0].role, bgFinished[0].text, bgFinished[0].kind, bgFinished[0].status, null, null, null),
                TimelineMessage("a1", "assistant", "Done.", "agentMessage", "completed", null, null, null),
            ),
            messageLimit = 50,
            activeRunId = null,
            running = false,
        )
        assertEquals(listOf("message", "tools", "message", "replyActions"), timeline.rows.map { it.kind })
        assertEquals(listOf(1, 2), timeline.rows[1].indices)
    }
}
