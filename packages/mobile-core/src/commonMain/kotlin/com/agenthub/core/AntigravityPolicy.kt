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

    // The desktop rejects a stale effort selection before submission. A failed
    // execution, like a running one, belongs to the original operation's turn.
    fun receiptTurnId(state: String, operationId: String, error: String?): String? = when {
        state == "running" -> operationId
        state == "failed" && error != "ANTIGRAVITY_EFFORT_UNAVAILABLE" -> operationId
        else -> null
    }

    fun receiptFailure(state: String, error: String?): String? {
        if (state != "failed") return null
        return when (val reason = error?.trim()) {
            null, "" -> "Antigravity 任务失败。请在电脑端查看错误详情。"
            "ANTIGRAVITY_EFFORT_UNAVAILABLE" -> "所选模型的推理强度已不可用，请刷新模型列表后重新选择。"
            else -> reason
        }
    }

    fun currentFailure(latestPage: Boolean, state: String, inProgress: Boolean, kind: String?, text: String?): String? =
        text?.takeIf { latestPage && state == "idle" && !inProgress && kind == "turnFailure" && it.isNotBlank() }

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
        if (connectionMode == "machine-v2" && "antigravity:history:v1" in result && "antigravity:approvals:v1" in result) {
            appendUnique("approvals")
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

    private val SYSTEM_MESSAGE_TAG_REGEX =
        Regex("<SYSTEM_MESSAGE>\\r?\\n([\\s\\S]*?)(?:\\r?\\n</SYSTEM_MESSAGE>|\$)")
    private val SYSTEM_MESSAGE_PREAMBLE_REGEX =
        Regex("^The following is a <SYSTEM_MESSAGE> not actually sent by the user\\.[^\\n]*\\r?\\n*", RegexOption.IGNORE_CASE)
    private val RUNTIME_MESSAGE_HEADER_REGEX =
        Regex("^\\[Message]\\s+timestamp=[^\\s]+\\s+sender=([^\\s]+)\\s+priority=[^\\s]+\\s+content=([\\s\\S]*)\$")
    private val OPERATION_TAG_REGEX =
        Regex("\\r?\\n+\\[Agent Hub operation ([a-f0-9-]{36})]\\s*\$", RegexOption.IGNORE_CASE)
    private val EMBEDDED_SYSTEM_MESSAGE_REGEX =
        Regex("\\r?\\n(?:user\\r?\\n)?The following is a <SYSTEM_MESSAGE> not actually sent by the user\\.[^\\n]*\\r?\\n+<SYSTEM_MESSAGE>\\r?\\n([\\s\\S]*?)(?:\\r?\\n</SYSTEM_MESSAGE>|\$)", RegexOption.IGNORE_CASE)
    private val USER_REQUEST_ENVELOPE_REGEX =
        Regex("<USER_REQUEST>\\r?\\n?([\\s\\S]*?)\\r?\\n?</USER_REQUEST>")
    private val USER_NOISE_TAG_BLOCK_REGEX =
        Regex("<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL|EPHEMERAL_MESSAGE)>[\\s\\S]*?</(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL|EPHEMERAL_MESSAGE)>")
    private val USER_TRAILING_UNCLOSED_META_REGEX =
        Regex("<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL|EPHEMERAL_MESSAGE)>[\\s\\S]*\$")
    private val TASK_FINISHED_REGEX =
        Regex("^Task(?:\\s+id)?\\s+\"([^\"]+)\"\\s+finished with result:", RegexOption.IGNORE_CASE)
    private val EXIT_CODE_REGEX =
        Regex("Command exited with code (\\d+)", RegexOption.IGNORE_CASE)
    private val BG_RUNNING_REGEX =
        Regex("^Background command is still running after ([^:]+):\\s*([\\s\\S]*)", RegexOption.IGNORE_CASE)
    private val TASK_CANCELED_REGEX =
        Regex("^Task(?:\\s+id)?\\s+\"([^\"]+)\"\\s+(?:was canceled|has been cancelled)", RegexOption.IGNORE_CASE)
    private val SUBAGENT_IDLE_REGEX =
        Regex("^Subagent\\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b", RegexOption.IGNORE_CASE)
    private val BROWSER_STEP_REGEX =
        Regex("^\\[Browser Step (\\d+)]|^<latest_browser_step_result\\s+step=(\\d+)>", RegexOption.IGNORE_CASE)
    private val MONITOR_TICK_REGEX = Regex("^\\[monitor]\\s*tick:", RegexOption.IGNORE_CASE)
    private val SWARM_NOTICE_REGEX = Regex("^\\[(?:board|swarm)]|^Stop hook blocked termination", RegexOption.IGNORE_CASE)
    private val QUOTA_REGEX = Regex("^\\[quota]", RegexOption.IGNORE_CASE)
    private val MODEL_SWITCH_REGEX = Regex("^(?:The coordinator |You )?switched (?:you )?to the model", RegexOption.IGNORE_CASE)
    private val TASK_SENDER_REGEX = Regex("/task-\\d+\$", RegexOption.IGNORE_CASE)
    private val DATA_URI_REGEX = Regex("data:[a-z0-9.+-]+/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\\s]{64,}", RegexOption.IGNORE_CASE)
    private val LONG_BASE64_REGEX = Regex("[A-Za-z0-9+/]{256,}={0,2}")
    private const val STOP_NOTICE_MARKER = "[Agent Hub] The user explicitly stopped the previous turn."

    private data class UnwrappedRuntimeEnvelope(
        val wrapped: Boolean,
        val body: String,
        val sender: String?,
    )

    private fun unwrapRuntimeEnvelope(raw: String): UnwrappedRuntimeEnvelope {
        val tagMatch = SYSTEM_MESSAGE_TAG_REGEX.find(raw)
        var wrapped = false
        var inner = raw.trim()
        if (tagMatch != null) {
            wrapped = true
            inner = tagMatch.groupValues[1].trim()
        } else if (SYSTEM_MESSAGE_PREAMBLE_REGEX.containsMatchIn(raw)) {
            wrapped = true
            inner = raw.replace(SYSTEM_MESSAGE_PREAMBLE_REGEX, "").trim().ifEmpty { raw.trim() }
        }
        val msgMatch = RUNTIME_MESSAGE_HEADER_REGEX.find(inner)
        if (msgMatch != null) {
            val sender = msgMatch.groupValues[1].trim().ifEmpty { null }
            val body = msgMatch.groupValues[2].trim()
            return UnwrappedRuntimeEnvelope(wrapped = true, body = body, sender = sender)
        }
        return UnwrappedRuntimeEnvelope(wrapped = wrapped, body = inner, sender = null)
    }

    private fun sanitizeDetail(raw: String, maxChars: Int = 2000): String {
        val scrubbed = raw
            .replace(DATA_URI_REGEX, "[data-uri omitted]")
            .replace(LONG_BASE64_REGEX, "[encoded-blob omitted]")
            .trim()
        if (scrubbed.length <= maxChars) return scrubbed
        return scrubbed.substring(0, maxChars - 1) + "…"
    }

    private fun firstLinePreview(raw: String, maxChars: Int = 85): String {
        val line = raw.lineSequence().map { it.trim() }.firstOrNull { it.isNotEmpty() } ?: ""
        val compact = line.replace(Regex("\\s+"), " ").trim()
        if (compact.length <= maxChars) return compact
        return compact.substring(0, maxChars - 1) + "…"
    }

    private fun shortTaskLabel(raw: String): String {
        val trimmed = raw.trim()
        val slash = trimmed.lastIndexOf('/')
        return if (slash >= 0) trimmed.substring(slash + 1) else trimmed
    }

    // Older Hosts send quota warnings as collapsed tool output, or embedded in an
    // assistant message. Neither form represents a failed turn or a model reply.
    private fun quotaNotice(id: String, body: String): AntigravityNormalizedMessage {
        val model = Regex("""^\[quota]\s+model\s+([\w.-]+)""", RegexOption.IGNORE_CASE)
            .find(body)?.groupValues?.get(1)
        val remaining = Regex("""(\d{1,3}(?:\.\d+)?%) remaining""", RegexOption.IGNORE_CASE)
            .find(body)?.groupValues?.get(1)
        val reset = Regex("""resets at (\d{4}-\d\d-\d\dT[\d:.]+Z)""", RegexOption.IGNORE_CASE)
            .find(body)?.groupValues?.get(1)
        val notice = buildString {
            append(model ?: "Antigravity")
            append(if (remaining == null) " 额度提醒" else " 额度仅剩 $remaining")
            if (reset != null) append("，预计 $reset 重置")
        }
        return AntigravityNormalizedMessage(id, "assistant", "systemMessage", notice, null, "completed", false)
    }

    private fun buildRuntimeToolMessage(
        id: String,
        body: String,
        sender: String?,
        isLiveTail: Boolean,
    ): AntigravityNormalizedMessage {
        val detail = sanitizeDetail(body, 2000).ifEmpty { null }
        val finished = TASK_FINISHED_REGEX.find(body)
        if (finished != null) {
            val taskName = shortTaskLabel(finished.groupValues[1].ifEmpty { "task" })
            val exitCode = EXIT_CODE_REGEX.find(body)?.groupValues?.getOrNull(1)
            val failed = (exitCode != null && exitCode != "0") ||
                Regex("^Error:", setOf(RegexOption.MULTILINE)).containsMatchIn(body.take(300))
            val text = if (exitCode != null && exitCode != "0") {
                "后台任务失败 (退出码 $exitCode) · $taskName"
            } else {
                "后台任务完成 · $taskName"
            }
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "commandExecution",
                text = text,
                detail = detail,
                status = if (failed) "failed" else "completed",
                preservesSourceExtras = false,
            )
        }
        val bgRunning = BG_RUNNING_REGEX.find(body)
        if (bgRunning != null) {
            val duration = bgRunning.groupValues[1].trim()
            val preview = firstLinePreview(bgRunning.groupValues[2], 70)
            val text = if (preview.isNotEmpty()) {
                "后台命令运行中 ($duration) · $preview"
            } else {
                "后台命令运行中 ($duration)"
            }
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "commandExecution",
                text = text,
                detail = detail,
                status = if (isLiveTail) "inProgress" else "completed",
                preservesSourceExtras = false,
            )
        }
        val canceled = TASK_CANCELED_REGEX.find(body)
        if (canceled != null || Regex("background tasks have been stopped|Task canceled\\.?", RegexOption.IGNORE_CASE).containsMatchIn(body.take(200))) {
            val taskName = canceled?.groupValues?.getOrNull(1)?.takeIf { it.isNotEmpty() }?.let(::shortTaskLabel)
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "commandExecution",
                text = if (taskName != null) "后台任务已取消 · $taskName" else "后台任务已停止",
                detail = detail,
                status = "interrupted",
                preservesSourceExtras = false,
            )
        }
        if ((sender != null && isValidConversationId(sender)) || SUBAGENT_IDLE_REGEX.containsMatchIn(body)) {
            val preview = firstLinePreview(body, 80)
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "tool",
                text = if (preview.isNotEmpty()) "[子 Agent 通知] $preview" else "[子 Agent 通知]",
                detail = detail,
                status = "completed",
                preservesSourceExtras = false,
            )
        }
        if (body.contains("[BROWSER_HOST_FACTS")) {
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "tool",
                text = "[浏览器状态] Host 事实记录",
                detail = detail,
                status = "completed",
                preservesSourceExtras = false,
            )
        }
        val browserStep = BROWSER_STEP_REGEX.find(body)
        if (browserStep != null) {
            val num = browserStep.groupValues[1].ifEmpty { browserStep.groupValues[2] }
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "tool",
                text = if (num.isNotEmpty()) "[浏览器步骤] Step $num" else "[浏览器步骤]",
                detail = detail,
                status = "completed",
                preservesSourceExtras = false,
            )
        }
        if (MONITOR_TICK_REGEX.containsMatchIn(body)) {
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "tool",
                text = "[定时巡检] ${firstLinePreview(body, 80)}",
                detail = detail,
                status = "completed",
                preservesSourceExtras = false,
            )
        }
        if (SWARM_NOTICE_REGEX.containsMatchIn(body)) {
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "tool",
                text = "[协作通知] ${firstLinePreview(body, 80)}",
                detail = detail,
                status = "completed",
                preservesSourceExtras = false,
            )
        }
        if (QUOTA_REGEX.containsMatchIn(body)) return quotaNotice(id, body)
        if (MODEL_SWITCH_REGEX.containsMatchIn(body)) {
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "tool",
                text = "[模型切换] ${firstLinePreview(body, 80)}",
                detail = detail,
                status = "completed",
                preservesSourceExtras = false,
            )
        }
        if (sender != null && TASK_SENDER_REGEX.containsMatchIn(sender)) {
            return AntigravityNormalizedMessage(
                id = id,
                role = "tool",
                kind = "tool",
                text = "[后台定时触发] ${firstLinePreview(body, 80)}",
                detail = detail,
                status = "completed",
                preservesSourceExtras = false,
            )
        }
        val preview = firstLinePreview(body, 85)
        return AntigravityNormalizedMessage(
            id = id,
            role = "tool",
            kind = "tool",
            text = if (preview.isNotEmpty()) "[系统通知] $preview" else "[系统通知]",
            detail = detail,
            status = "completed",
            preservesSourceExtras = false,
        )
    }

    /**
     * Backward-compatible client-side normalization for Antigravity history messages
     * (including older Hosts that still project internal runtime <SYSTEM_MESSAGE>
     * notifications as uncollapsed assistant systemMessage bubbles).
     */
    fun normalizeHistoryMessage(
        id: String,
        role: String,
        kind: String?,
        text: String,
        detail: String?,
        status: String?,
        isLiveTail: Boolean = false,
    ): List<AntigravityNormalizedMessage> {
        if (role == "tool" && kind == "tool" && text.startsWith("[配额提示]")) {
            val body = detail ?: text.removePrefix("[配额提示]").trim()
            if (QUOTA_REGEX.containsMatchIn(body)) return listOf(quotaNotice(id, body))
        }
        if (role == "assistant" && kind == "systemMessage") {
            if (text.contains(STOP_NOTICE_MARKER)) {
                return listOf(
                    AntigravityNormalizedMessage(
                        id = id,
                        role = role,
                        kind = kind,
                        text = "已从手机端请求停止当前任务",
                        detail = detail,
                        status = status,
                        preservesSourceExtras = true,
                    ),
                )
            }
            val unwrapped = unwrapRuntimeEnvelope(text)
            if (!unwrapped.wrapped) {
                return listOf(
                    AntigravityNormalizedMessage(
                        id = id,
                        role = role,
                        kind = kind,
                        text = text,
                        detail = detail,
                        status = status,
                        preservesSourceExtras = true,
                    ),
                )
            }
            val opMatch = OPERATION_TAG_REGEX.find(unwrapped.body)
            if (opMatch != null) {
                val cleanBody = unwrapped.body.substring(0, opMatch.range.first).trimEnd()
                return listOf(
                    AntigravityNormalizedMessage(
                        id = id,
                        role = role,
                        kind = kind,
                        text = cleanBody,
                        detail = detail,
                        status = status,
                        preservesSourceExtras = true,
                    ),
                )
            }
            if (unwrapped.body.isEmpty()) return emptyList()
            return listOf(buildRuntimeToolMessage(id, unwrapped.body, unwrapped.sender, isLiveTail))
        }

        if (role == "assistant" && (kind == null || kind == "agentMessage") && text.contains("<SYSTEM_MESSAGE>")) {
            val matches = EMBEDDED_SYSTEM_MESSAGE_REGEX.findAll(text).toList()
            if (matches.isNotEmpty()) {
                val out = mutableListOf<AntigravityNormalizedMessage>()
                val cleanProse = text.substring(0, matches.first().range.first).trim()
                if (cleanProse.isNotEmpty()) {
                    out.add(
                        AntigravityNormalizedMessage(
                            id = id,
                            role = role,
                            kind = kind,
                            text = cleanProse,
                            detail = detail,
                            status = if (status == "inProgress") "completed" else status,
                            preservesSourceExtras = true,
                        ),
                    )
                }
                matches.forEachIndexed { index, match ->
                    val rawBlock = "<SYSTEM_MESSAGE>\n${match.groupValues[1]}\n</SYSTEM_MESSAGE>"
                    val unwrapped = unwrapRuntimeEnvelope(rawBlock)
                    if (unwrapped.body.isNotEmpty()) {
                        out.add(
                            buildRuntimeToolMessage(
                                id = "$id-rt-$index",
                                body = unwrapped.body,
                                sender = unwrapped.sender,
                                isLiveTail = isLiveTail && index == matches.lastIndex,
                            ),
                        )
                    }
                }
                return out
            }
        }

        if (role == "user" && (text.contains("<USER_REQUEST>") || text.contains("<ADDITIONAL_METADATA>") || text.contains("<USER_SETTINGS_CHANGE>") || text.contains("<SKILL>") || text.contains("<EPHEMERAL_MESSAGE>"))) {
            val withoutNoise = text
                .replace(USER_NOISE_TAG_BLOCK_REGEX, "")
                .replace(USER_TRAILING_UNCLOSED_META_REGEX, "")
            val match = USER_REQUEST_ENVELOPE_REGEX.find(withoutNoise)
            val cleaned = if (match != null) {
                val before = withoutNoise.substring(0, match.range.first).trim()
                val inner = match.groupValues[1].trim()
                listOf(before, inner).filter { it.isNotEmpty() }.joinToString("\n\n")
            } else {
                withoutNoise.trim()
            }
            return listOf(
                AntigravityNormalizedMessage(
                    id = id,
                    role = role,
                    kind = kind,
                    text = cleaned,
                    detail = detail,
                    status = status,
                    preservesSourceExtras = true,
                ),
            )
        }

        return listOf(
            AntigravityNormalizedMessage(
                id = id,
                role = role,
                kind = kind,
                text = text,
                detail = detail,
                status = status,
                preservesSourceExtras = true,
            ),
        )
    }
}

class AntigravityNormalizedMessage(
    val id: String,
    val role: String,
    val kind: String?,
    val text: String,
    val detail: String?,
    val status: String?,
    val preservesSourceExtras: Boolean,
)
