package com.agenthub.core

/**
 * Shared business rules for Antigravity capability normalization, state mapping,
 * and coordination/fallback sending across iOS and Android.
 */
object AntigravityPolicy {
    private val UUID_REGEX = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

    fun epoch(conversationId: String): String = "antigravity:$conversationId"

    fun isValidConversationId(value: String): Boolean = UUID_REGEX.matches(value)

    fun mapRunState(raw: String): String = when (raw) {
        "RUN_STATE_RUNNING", "RUN_STATE_CANCELLING" -> "running"
        "RUN_STATE_IDLE" -> "idle"
        else -> "unknown"
    }

    fun mapPhase(phase: String): String = when (phase) {
        "running" -> "running"
        "idle" -> "idle"
        else -> "unknown"
    }

    fun mapReceiptState(raw: String): String = when (raw) {
        "accepted", "running" -> "submitted"
        "queued", "completed", "interrupted", "failed", "cancelled", "submitting", "uncertain" -> raw
        else -> "uncertain"
    }

    fun normalizedCapabilities(capabilities: List<String>, connectionMode: String?): List<String> {
        val result = ArrayList<String>(capabilities.size + 8)
        fun appendUnique(cap: String) {
            if (cap !in result) result.add(cap)
        }
        for (cap in capabilities) appendUnique(cap)
        if ("subagents:history" in result) {
            appendUnique("subagents:history:read:v1")
        }
        appendUnique("antigravity:desktop:v1")
        if (connectionMode == "machine-v2" || "antigravity:desktop:v2" in result) {
            appendUnique("antigravity:desktop:v2")
        }
        if ("antigravity:desktop:v1" in result || "antigravity:desktop:v2" in result) {
            appendUnique("reply")
        }
        if ("antigravity:history:v1" in result) {
            appendUnique("events")
        }
        if ("antigravity:queue:v1" in result) {
            appendUnique("queue")
        }
        if ("antigravity:steer:v1" in result) {
            appendUnique("steer")
            appendUnique("queue:execute")
        }
        if ("antigravity:stop:v1" in result) {
            appendUnique("stop")
        }
        appendUnique("commands:target-bound:v1")
        return result
    }

    fun coordinationCanSend(
        ready: Boolean,
        machineMode: Boolean,
        phase: String,
        pending: Boolean,
        directoryReady: Boolean,
        conversationIdleInDirectory: Boolean,
        hasIncompleteOperationInConversation: Boolean,
    ): Boolean {
        if (!ready) return false
        if (!machineMode) return phase == "idle" && !pending
        return directoryReady && conversationIdleInDirectory && !hasIncompleteOperationInConversation
    }

    fun coordinationCanSubmitText(text: String): Boolean =
        text.trim().isNotEmpty() && text.length <= 4000

    fun coordinationStatusKey(ready: Boolean, canSend: Boolean, phase: String): String = when {
        !ready -> "连接中"
        canSend -> "空闲"
        phase == "unknown" -> "结果未知"
        else -> "运行中"
    }

    fun shouldClearCoordinationWaiting(receiptCompleted: Boolean): Boolean = receiptCompleted
}
