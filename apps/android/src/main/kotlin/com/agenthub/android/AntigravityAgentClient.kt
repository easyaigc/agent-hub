package com.agenthub.android

import com.agenthub.core.AntigravityPolicy
import com.agenthub.core.HistoryWindowPolicy
import com.agenthub.core.TargetScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

// The Antigravity Host terminates each UTF-8 length-prefixed field with NUL.
internal fun antigravityReadProjection(message: MobileMessage): ReadContentProjection {
    val status = message.status ?: "completed"
    val source = listOf(message.id, message.text, status).joinToString("") {
        "${it.encodeToByteArray().size}:$it\u0000"
    }
    return ReadContentProjection(readingSHA(source), ThreadReadPosition.contentVersion(message.id, message.text, status))
}

/** The Sidecar can serve its previous active list briefly after a confirmed action.
 * Keep the local lifecycle flag through that window, never the old message or read state.
 * A later active row is authoritative, including restoration from another device. */
internal class AntigravityArchiveDirectory(private val now: () -> Long = System::nanoTime) {
    private val confirmations = mutableMapOf<String, Long>()

    fun confirmed(request: ChatActionRequest) {
        if (request.action !in setOf("archive", "unarchive")) return
        confirmations[ThreadReadingIdentity.key(request.target, request.threadId)] = now()
    }

    fun merge(previous: MobileWorkspace, incoming: MobileWorkspace): MobileWorkspace {
        val target = incoming.scope ?: return incoming
        if (target.agentId != "antigravity" || !sameScope(previous.scope, target)) return incoming
        val time = now()
        confirmations.entries.removeAll { time - it.value >= 3_000_000_000L }
        val rows = incoming.threads.associateByTo(linkedMapOf()) { it.id }
        for (old in previous.threads) {
            val listed = rows[old.id]
            val recent = confirmations.isNotEmpty() && ThreadReadingIdentity.key(target, old.id) in confirmations
            // The active-only directory omits archived rows. Retain their Restore entry.
            if (listed == null && (old.archived == true || recent)) rows[old.id] = old
            else if (listed != null && recent) rows[old.id] = listed.copy(archived = old.archived)
        }
        return incoming.copy(threads = rows.values.toList())
    }
}

enum class AntigravityDesktopMode(val wire: String) {
    BOUND("bound-v1"),
    MACHINE("machine-v2");

    companion object {
        fun fromWire(value: String?, hasV2Capability: Boolean = false): AntigravityDesktopMode = when (value) {
            MACHINE.wire -> MACHINE
            BOUND.wire -> BOUND
            null -> if (hasV2Capability) MACHINE else BOUND
            else -> error("不支持的 Antigravity 会话模式：$value")
        }
    }
}

data class AntigravityDesktopProject(
    val id: String,
    val name: String,
    val path: String? = null,
    val roots: List<String> = emptyList(),
) {
    val resolvedRoots: List<String>
        get() = if (roots.isNotEmpty()) roots else listOfNotNull(path)

    companion object {
        fun decode(value: JSONObject): AntigravityDesktopProject {
            val rootsArray = value.optJSONArray("roots")
            val roots = if (rootsArray != null) {
                buildList {
                    for (i in 0 until rootsArray.length()) {
                        val item = rootsArray.optString(i).trim()
                        if (item.isNotEmpty()) add(item)
                    }
                }
            } else {
                emptyList()
            }
            return AntigravityDesktopProject(
                id = value.getString("id"),
                name = value.getString("name"),
                path = value.optional("path"),
                roots = roots,
            )
        }
    }
}

data class AntigravityDesktopConversation(
    val id: String,
    val title: String? = null,
    val summary: String? = null,
    val projectId: String? = null,
    val runState: String,
    val archived: Boolean? = null,
    val pinned: Boolean? = null,
    val updateTime: String? = null,
    val readState: JSONObject? = null,
    val waitingForApproval: Boolean = false,
    val backgroundTaskCount: Int? = null,
    val lastActivityAt: String? = null,
) {
    val displayTitle: String
        get() = title?.trim()?.takeIf { it.isNotEmpty() }
            ?: summary?.trim()?.takeIf { it.isNotEmpty() }
            ?: id.take(8)

    companion object {
        fun decode(value: JSONObject): AntigravityDesktopConversation {
            val id = value.getString("id")
            require(UUID.fromString(id).toString() == id) { "Antigravity 对话 ID 无效" }
            return AntigravityDesktopConversation(
                id = id,
                title = value.optional("title"),
                summary = value.optional("summary"),
                projectId = value.optional("projectId"),
                runState = value.optional("runState") ?: "RUN_STATE_IDLE",
                archived = value.booleanOrNull("archived"),
                pinned = value.booleanOrNull("pinned"),
                updateTime = value.optional("updateTime"),
                readState = value.optJSONObject("readState"),
                waitingForApproval = value.optBoolean("waitingForApproval", false),
                backgroundTaskCount = MobileWorkspaceMetadata.count(value, "backgroundTaskCount"),
                lastActivityAt = value.optional("lastActivityAt"),
            )
        }
    }
}

data class AntigravityDesktopDirectory(
    val mode: AntigravityDesktopMode,
    val ready: Boolean,
    val projects: List<AntigravityDesktopProject>,
    val conversations: List<AntigravityDesktopConversation>,
    val nextCursor: String? = null,
    val sidebar: JSONObject? = null,
    val target: TargetScope? = null,
) {
    val activeConversations: List<AntigravityDesktopConversation>
        get() {
            val seen = HashSet<String>()
            val result = mutableListOf<AntigravityDesktopConversation>()
            for (item in conversations) {
                if (item.archived == true) continue
                if (seen.add(item.id)) result.add(item)
            }
            return result
        }

    companion object {
        fun decode(value: JSONObject): AntigravityDesktopDirectory {
            val mode = AntigravityDesktopMode.fromWire(value.optional("mode"))
            val projects = value.optJSONArray("projects")?.objects()?.map(AntigravityDesktopProject::decode).orEmpty()
            val conversations = value.optJSONArray("conversations")?.objects()?.map(AntigravityDesktopConversation::decode).orEmpty()
            return AntigravityDesktopDirectory(
                mode = mode,
                ready = value.optBoolean("ready", false),
                projects = projects,
                conversations = conversations,
                nextCursor = value.optional("nextCursor"),
                sidebar = value.optJSONObject("sidebar"),
                target = value.optJSONObject("target")?.let { requireNotNull(HostReadCodec.target(it)) },
            )
        }
    }
}

data class AntigravityDesktopReceipt(
    val operationId: String,
    val state: String,
    val conversationId: String?,
    val reply: String?,
    val queueSource: String? = null,
    val queuePresent: Boolean? = null,
    val canExecuteNow: Boolean? = null,
    val text: String? = null,
    val attachmentIds: List<String> = emptyList(),
    val error: String? = null,
) {
    val receiptTurnId: String? get() = AntigravityPolicy.receiptTurnId(state, operationId, error)
    val failure: String? get() = AntigravityPolicy.receiptFailure(state, error)

    companion object {
        fun decode(value: JSONObject, expectedConversationId: String? = null): AntigravityDesktopReceipt {
            val id = value.getString("operationId")
            require(UUID.fromString(id).toString().equals(id, ignoreCase = true)) { "Antigravity 操作 ID 无效" }
            val convId = value.optional("conversationId")
            if (convId != null) {
                require(UUID.fromString(convId).toString() == convId) { "Antigravity 对话 ID 无效" }
                if (expectedConversationId != null) {
                    require(convId == expectedConversationId) { "Antigravity 回执对话不匹配" }
                }
            }
            val reply = value.optJSONObject("completion")?.optional("reply")
            return AntigravityDesktopReceipt(
                operationId = id,
                state = value.getString("state"),
                conversationId = convId,
                reply = reply,
                error = value.optJSONObject("completion")?.optional("error"),
                queueSource = value.optional("queueSource"),
                queuePresent = value.booleanOrNull("queuePresent"),
                canExecuteNow = value.booleanOrNull("canExecuteNow"),
                text = value.optional("text"),
                attachmentIds = value.optJSONArray("attachmentIds")?.strings().orEmpty(),
            )
        }
    }
}

data class AntigravityDesktopSnapshot(
    val target: TargetScope,
    val mode: AntigravityDesktopMode,
    val capabilities: List<String>?,
    val conversationId: String?,
    val ready: Boolean,
    val phase: String,
    val pending: Boolean,
    val operations: List<AntigravityDesktopReceipt>,
) {
    val waitingKey: String
        get() = "pending." + target.hostId + "." + target.runtimeId + "." + (conversationId ?: mode.wire)

    companion object {
        fun decode(value: JSONObject, hostId: String): AntigravityDesktopSnapshot {
            val target = requireNotNull(HostReadCodec.target(value.getJSONObject("target")))
            require(value.getInt("version") == 1 && target.agentId == "antigravity" && target.hostId == hostId) {
                "Antigravity 快照目标不匹配"
            }
            val capabilities = value.optJSONArray("capabilities")?.strings()
            val mode = AntigravityDesktopMode.fromWire(
                value.optional("mode"),
                hasV2Capability = capabilities?.contains("antigravity:desktop:v2") == true,
            )
            val convId = value.optional("conversationId")?.also {
                require(UUID.fromString(it).toString() == it) { "Antigravity 会话 ID 无效" }
            }
            val records = value.getJSONArray("operations")
            require(records.length() <= 8) { "Antigravity 操作回执过多" }
            val receipts = List(records.length()) { index ->
                AntigravityDesktopReceipt.decode(
                    records.getJSONObject(index),
                    expectedConversationId = if (mode == AntigravityDesktopMode.BOUND) convId else null,
                )
            }
            return AntigravityDesktopSnapshot(
                target = target,
                mode = mode,
                capabilities = capabilities,
                conversationId = convId,
                ready = value.getBoolean("ready"),
                phase = value.getString("phase"),
                pending = value.getBoolean("pending"),
                operations = receipts,
            )
        }
    }
}

data class AntigravityDesktopHistorySnapshot(
    val version: Int,
    val hostId: String,
    val target: TargetScope,
    val conversationId: String,
    val messages: List<MobileMessage>,
    val nextCursor: String?,
    val turnInProgress: Boolean,
    val activeTurnId: String?,
    val lastObservedModel: String?,
    val plan: JSONArray?,
    val receipts: JSONArray?,
    val runState: String,
    val readState: JSONObject?,
    val approvals: JSONArray? = null,
    val backgroundTaskCount: Int? = null,
    val lastActivityAt: String? = null,
) {
    companion object {
        fun decode(value: JSONObject, expectedHostId: String, expectedConversationId: String): AntigravityDesktopHistorySnapshot {
            val version = value.getInt("version")
            val hostId = value.getString("hostId")
            val target = requireNotNull(HostReadCodec.target(value.getJSONObject("target")))
            val conversationId = value.getString("conversationId")
            require(
                version == 1 &&
                    hostId == expectedHostId &&
                    conversationId == expectedConversationId &&
                    target.agentId == "antigravity" &&
                    target.hostId == expectedHostId,
            ) { "Antigravity 历史目标不匹配" }
            val messages = value.optJSONArray("messages")?.objects()?.map(HostReadCodec::message).orEmpty()
            return AntigravityDesktopHistorySnapshot(
                version = version,
                hostId = hostId,
                target = target,
                conversationId = conversationId,
                messages = messages,
                nextCursor = value.optional("nextCursor"),
                turnInProgress = value.optBoolean("turnInProgress", false),
                activeTurnId = value.optional("activeTurnId"),
                lastObservedModel = value.optional("lastObservedModel"),
                plan = value.optJSONArray("plan"),
                receipts = value.optJSONArray("receipts"),
                approvals = value.optJSONArray("approvals"),
                backgroundTaskCount = MobileWorkspaceMetadata.count(value, "backgroundTaskCount"),
                lastActivityAt = value.optional("lastActivityAt"),
                runState = value.optional("runState") ?: "RUN_STATE_IDLE",
                readState = value.optJSONObject("readState"),
            )
        }
    }
}

data class AntigravityDesktopEvent(
    val type: String,
    val conversationId: String,
    val turnInProgress: Boolean?,
    val activeTurnId: String?,
    val runState: String?,
) {
    companion object {
        fun decode(value: JSONObject): AntigravityDesktopEvent = AntigravityDesktopEvent(
            type = value.getString("type"),
            conversationId = value.getString("conversationId"),
            turnInProgress = value.booleanOrNull("turnInProgress"),
            activeTurnId = value.optional("activeTurnId"),
            runState = value.optional("runState"),
        )
    }
}

data class AntigravityDesktopEventBatch(
    val version: Int,
    val hostId: String,
    val cursor: String,
    val events: List<AntigravityDesktopEvent>,
) {
    companion object {
        fun decode(value: JSONObject, expectedHostId: String): AntigravityDesktopEventBatch {
            val version = value.getInt("version")
            val hostId = value.getString("hostId")
            require(version == 1 && hostId == expectedHostId) { "Antigravity 事件目标不匹配" }
            return AntigravityDesktopEventBatch(
                version = version,
                hostId = hostId,
                cursor = value.getString("cursor"),
                events = value.optJSONArray("events")?.objects()?.map(AntigravityDesktopEvent::decode).orEmpty(),
            )
        }
    }
}

data class AntigravityDesktopSend(
    val operationId: String,
    val target: TargetScope,
    val mode: AntigravityDesktopMode,
    val conversationId: String,
    val text: String,
    val asUser: Boolean? = null,
    val model: String? = null,
    val deliveryMode: String? = null,
    val expectedTurnId: String? = null,
    val attachmentIds: List<String> = emptyList(),
    val strictV3: Boolean = false,
    val effort: String? = null,
) {
    fun payload(hostId: String): JSONObject {
        val values = JSONObject()
            .put("hostId", hostId)
            .put("target", CodexCommandCodec.target(target))
            .put("operationId", operationId.lowercase())
            .put("conversationId", conversationId)
            .put("text", text)
        when (mode) {
            AntigravityDesktopMode.BOUND -> values.put("version", 1)
            AntigravityDesktopMode.MACHINE -> {
                values.put("version", if (strictV3) 3 else 2)
                values.put("action", "send")
                if (asUser != null) values.put("asUser", asUser)
                model?.trim()?.takeIf { it.isNotEmpty() }?.let { values.put("model", it) }
                effort?.let {
                    require(strictV3 && asUser == true && deliveryMode != "steer" && !model.isNullOrBlank())
                    values.put("effort", it)
                }
                deliveryMode?.trim()?.takeIf { it.isNotEmpty() }?.let { values.put("mode", it) }
                expectedTurnId?.trim()?.takeIf { it.isNotEmpty() }?.let { values.put("expectedTurnId", it) }
                if (attachmentIds.isNotEmpty()) values.put("attachmentIds", JSONArray(attachmentIds))
            }
        }
        return values
    }
}

interface AntigravityReadTransport {
    suspend fun antigravitySnapshot(client: MobileClient, operationId: String? = null): AntigravityDesktopSnapshot
    suspend fun antigravityDirectory(
        client: MobileClient,
        limit: Int = 100,
        cursor: String? = null,
        target: TargetScope? = null,
        readerId: String? = null,
    ): AntigravityDesktopDirectory
    suspend fun antigravityHistory(
        client: MobileClient,
        conversationId: String,
        cursor: String? = null,
        limit: Int = 80,
        readerId: String? = null,
    ): AntigravityDesktopHistorySnapshot
    suspend fun antigravitySearchHistory(
        client: MobileClient,
        conversationId: String,
        cursor: String? = null,
        target: TargetScope? = null,
    ): AntigravityDesktopHistorySnapshot
    suspend fun antigravitySubagentHistory(
        client: MobileClient,
        request: MobileSubagentHistoryRequest,
        target: TargetScope,
    ): MobileSubagentHistory
    suspend fun antigravityModels(client: MobileClient, target: TargetScope): List<CodexModel>
    suspend fun antigravityEvents(client: MobileClient, conversationId: String, after: String? = null): AntigravityDesktopEventBatch
}

interface AntigravityWriteTransport {
    suspend fun antigravitySend(client: MobileClient, send: AntigravityDesktopSend): AntigravityDesktopReceipt
    suspend fun antigravityCreateThread(client: MobileClient, target: TargetScope, projectId: String?, operationId: String): JSONObject
    suspend fun antigravityCreatedThread(client: MobileClient, target: TargetScope, operationId: String): JSONObject
    suspend fun antigravityChatAction(client: MobileClient, request: ChatActionRequest): ChatActionReceipt
    suspend fun antigravityChatActionStatus(client: MobileClient, target: TargetScope, threadId: String, operationId: String): ChatActionReceipt
    suspend fun antigravityAcknowledgeRead(client: MobileClient, request: NativePendingRead): JSONObject
    suspend fun antigravityUploadAttachment(client: MobileClient, target: TargetScope, threadId: String, file: CreationFile, bytes: ByteArray): MobileFile
    suspend fun antigravityResolveMessageFile(client: MobileClient, target: TargetScope, threadId: String, messageId: String, reference: String): MobileFile
    suspend fun antigravityResolveDocumentFile(client: MobileClient, target: TargetScope, file: MobileFile, reference: String, sourceSha256: String): MobileFile
    suspend fun antigravityDownloadResource(client: MobileClient, target: TargetScope, file: MobileFile, cache: java.io.File, progress: ResourceDownloadProgressHandler?): ResourceDownloadSnapshot
    suspend fun antigravityVoiceReadiness(client: MobileClient, target: TargetScope): VoiceReadiness
    suspend fun antigravityVoiceStatus(client: MobileClient, target: TargetScope, request: VoiceManifest): VoiceReceipt
    suspend fun antigravityPrepareVoice(client: MobileClient, target: TargetScope, request: VoiceManifest): VoiceReceipt
    suspend fun antigravityUploadVoice(client: MobileClient, target: TargetScope, request: VoiceManifest, bytes: ByteArray): VoiceReceipt
    suspend fun antigravityComputerFiles(client: MobileClient, target: TargetScope): ComputerFileCatalog
    suspend fun antigravityPrepareComputerFile(client: MobileClient, target: TargetScope, file: ComputerFileManifest): ComputerFileReceipt
    suspend fun antigravityComputerFile(client: MobileClient, target: TargetScope, id: String): ComputerFileReceipt
    suspend fun antigravityUploadComputerFile(client: MobileClient, target: TargetScope, source: ComputerFileUpload, progress: (Long) -> Unit): ComputerFileReceipt
    suspend fun antigravityUploadCapability(client: MobileClient, target: TargetScope, manifest: NativeUploadManifest): NativeUploadCapability?
    suspend fun antigravityUploadRequest(client: MobileClient, target: TargetScope, manifest: NativeUploadManifest, action: NativeUploadAction, offset: Long = 0, bytes: ByteArray? = null): NativeUploadReceipt
    suspend fun antigravityAnswer(client: MobileClient, threadId: String, turnId: String, approvalId: String, decision: String, answers: Map<String, List<String>>) {
        throw CodexCommandError("此客户端暂不支持审批操作", appOwnedCopy = true)
    }
    suspend fun antigravityStop(client: MobileClient, target: TargetScope, threadId: String, turnId: String) {
        throw CodexCommandError("Antigravity 暂不支持从手机端中断正在执行的回复", appOwnedCopy = true)
    }
    suspend fun antigravityCancelQueue(client: MobileClient, target: TargetScope, threadId: String, operationId: String) {
        throw CodexCommandError("Antigravity 暂不支持队列管理", appOwnedCopy = true)
    }
    suspend fun antigravityExecuteQueue(client: MobileClient, target: TargetScope, threadId: String, operationId: String, expectedTurnId: String?) {
        throw CodexCommandError("此客户端未开放立即执行队列", appOwnedCopy = true)
    }
}

private class AntigravityClientState {
    private data class CursorEntry(val seq: Long, val serverCursor: String)

    private val lock = Mutex()
    private val sequences = HashMap<String, CursorEntry>()
    private val capabilitiesByHost = HashMap<String, List<String>>()
    private val cachedSnapshots = HashMap<String, AntigravityDesktopSnapshot>()

    private fun key(hostId: String, conversationId: String): String = "$hostId:$conversationId"

    suspend fun recordWorkspace(hostId: String, snapshot: AntigravityDesktopSnapshot, capabilities: List<String>) {
        lock.withLock {
            cachedSnapshots[hostId] = snapshot
            capabilitiesByHost[hostId] = capabilities
        }
    }

    suspend fun cachedSnapshot(hostId: String): AntigravityDesktopSnapshot? = lock.withLock {
        cachedSnapshots[hostId]
    }

    suspend fun capabilities(hostId: String): List<String>? = lock.withLock {
        capabilitiesByHost[hostId]
    }

    suspend fun currentSequence(hostId: String, conversationId: String): Long = lock.withLock {
        maxOf(1L, sequences[key(hostId, conversationId)]?.seq ?: 1L)
    }

    suspend fun serverCursor(hostId: String, conversationId: String, afterSeq: Long): String? = lock.withLock {
        val entry = sequences[key(hostId, conversationId)] ?: return@withLock null
        if (entry.seq == afterSeq) entry.serverCursor else null
    }

    suspend fun update(hostId: String, conversationId: String, serverCursor: String, changed: Boolean): Long = lock.withLock {
        val k = key(hostId, conversationId)
        val existing = sequences[k]
        val nextSeq = if (existing != null) {
            if (changed || existing.serverCursor != serverCursor) maxOf(existing.seq + 1L, 2L) else existing.seq
        } else {
            if (changed) 2L else 1L
        }
        sequences[k] = CursorEntry(nextSeq, serverCursor)
        nextSeq
    }
}

/** Shared-chat adapter for Antigravity, aligned with iOS AntigravityAgentClient and Host v1/v2 contracts. */
class AntigravityAgentClient(
    private val reads: AntigravityReadTransport,
    private val writes: AntigravityWriteTransport,
) : AgentReads, AgentCommands {
    private val state = AntigravityClientState()

    companion object {
        fun epochFor(conversationId: String): String = "antigravity:$conversationId"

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

        fun mapReceiptState(raw: String): String = AntigravityPolicy.mapReceiptState(raw)

        fun normalizedCapabilities(capabilities: List<String>, connectionMode: String?): List<String> =
            AntigravityPolicy.normalizedCapabilities(capabilities, connectionMode)
    }

    override fun agentTitle(client: MobileClient): String = "Antigravity"

    override fun permissionOptions(client: MobileClient): List<AgentPermissionOption> = emptyList()

    override suspend fun workspace(client: MobileClient, projectCursor: String?, threadCursor: String?): MobileWorkspace {
        val snapshot = reads.antigravitySnapshot(client)
        val rawCaps = snapshot.capabilities ?: buildList {
            add("antigravity:desktop:v1")
            if (snapshot.mode == AntigravityDesktopMode.MACHINE) add("antigravity:desktop:v2")
        }
        val caps = normalizedCapabilities(rawCaps, snapshot.mode.wire)
        state.recordWorkspace(client.id, snapshot, caps)

        val projects = ArrayList<MobileProject>()
        val threads = ArrayList<MobileThread>()
        var nextThreadCursor: String? = null
        var sidebarJson: JSONObject? = null
        val threadReadStates = HashMap<String, JSONObject>()

        if (snapshot.mode == AntigravityDesktopMode.MACHINE) {
            // The original machine-v2 directory accepts hostId and limit only.
            val basic = snapshot.capabilities == null && threadCursor == null
            val directory = reads.antigravityDirectory(
                client = client,
                limit = 100,
                cursor = threadCursor,
                target = if (basic) null else snapshot.target,
                readerId = if (basic) null else client.readerId,
            )
            if (basic) {
                val after = reads.antigravitySnapshot(client)
                require(after.mode == AntigravityDesktopMode.MACHINE && sameScope(after.target, snapshot.target) &&
                    (directory.target == null || sameScope(directory.target, snapshot.target))) { "Antigravity 目录目标不匹配" }
            }
            nextThreadCursor = directory.nextCursor
            sidebarJson = directory.sidebar
            val projectById = HashMap<String, MobileProject>()
            for (item in directory.projects) {
                val project = MobileProject(
                    id = item.id,
                    hostId = client.id,
                    name = item.name,
                    roots = item.resolvedRoots,
                )
                projectById[item.id] = project
                projects.add(project)
            }
            for (item in directory.conversations.distinctBy { it.id }) {
                val projectId = item.projectId?.takeIf { it.isNotEmpty() && it != "outside-of-project" }
                if (projectId != null && projectId !in projectById) {
                    val fallback = MobileProject(
                        id = projectId,
                        hostId = client.id,
                        name = "未命名项目 · ${projectId.take(6)}",
                        roots = emptyList(),
                    )
                    projectById[projectId] = fallback
                    projects.add(fallback)
                }
                item.readState?.let { threadReadStates[item.id] = it }
                threads.add(
                    MobileThread(
                        id = item.id,
                        hostId = client.id,
                        title = item.displayTitle,
                        state = if (item.waitingForApproval && "approvals" in caps) "waiting-for-approval" else mapRunState(item.runState),
                        projectId = projectId,
                        archived = item.archived,
                        backgroundTaskCount = item.backgroundTaskCount,
                        lastActivityAt = item.lastActivityAt,
                    ),
                )
            }
        } else if (snapshot.conversationId != null) {
            threads.add(
                MobileThread(
                    id = snapshot.conversationId,
                    hostId = client.id,
                    title = "Antigravity 绑定会话",
                    state = mapPhase(snapshot.phase),
                    projectId = null,
                    archived = false,
                ),
            )
        }

        val projectsJson = JSONArray(
            projects.map { p ->
                JSONObject()
                    .put("id", p.id)
                    .put("hostId", client.id)
                    .put("name", p.name)
                    .put("roots", JSONArray(p.roots))
            },
        )
        val threadsJson = JSONArray(
            threads.map { t ->
                JSONObject()
                    .put("id", t.id)
                    .put("hostId", client.id)
                    .put("title", t.title)
                    .put("state", t.state)
                    .put("backgroundTaskCount", t.backgroundTaskCount)
                    .put("lastActivityAt", t.lastActivityAt)
                    .apply {
                        t.projectId?.let { put("projectId", it) }
                        t.archived?.let { put("archived", it) }
                        threadReadStates[t.id]?.let { put("readState", it) }
                    }
            },
        )
        val wire = JSONObject()
            .put("hostId", client.id)
            .put("name", client.name)
            .put("connectionMode", snapshot.mode.wire)
            .put("projects", projectsJson)
            .put("threads", threadsJson)
            .put("nextProjectCursor", JSONObject.NULL)
            .put("nextThreadCursor", nextThreadCursor ?: JSONObject.NULL)
            .put("capabilities", JSONArray(caps))
            .put("readTarget", CodexCommandCodec.target(snapshot.target))
            .put("agentConnectionState", JSONObject().put("runtimeConnected", snapshot.ready))
            .apply {
                sidebarJson?.let { sb ->
                    put("sidebar", sb)
                    val pinnedArr = sb.optJSONArray("pinned")
                    if (pinnedArr != null) {
                        val pinnedThreadIds = JSONArray()
                        for (i in 0 until pinnedArr.length()) {
                            val item = pinnedArr.optJSONObject(i)
                            if (item?.optString("kind") == "thread") {
                                val id = item.optString("id")
                                if (id.isNotEmpty()) pinnedThreadIds.put(id)
                            }
                        }
                        put("pinnedThreadIds", pinnedThreadIds)
                    }
                }
            }

        return HostReadCodec.workspace(wire.toString()).copy(
            capabilities = caps,
            scope = snapshot.target,
            runtimeConnected = snapshot.ready,
        )
    }

    private suspend fun resolvedSnapshot(client: MobileClient): Pair<AntigravityDesktopSnapshot, List<String>> {
        val snapshot = state.cachedSnapshot(client.id) ?: reads.antigravitySnapshot(client)
        if (client.scope != null && !sameScope(client.scope, snapshot.target)) {
            throw CodexCommandError("操作电脑身份不匹配", appOwnedCopy = true)
        }
        val caps = state.capabilities(client.id) ?: normalizedCapabilities(
            snapshot.capabilities ?: listOf("antigravity:desktop:v1"),
            snapshot.mode.wire,
        )
        return snapshot to caps
    }

    private fun normalizeMessages(messages: List<MobileMessage>, running: Boolean): List<MobileMessage> {
        val result = ArrayList<MobileMessage>(messages.size)
        messages.forEachIndexed { index, message ->
            val isLiveTail = running && index == messages.lastIndex
            val normalized = AntigravityPolicy.normalizeHistoryMessage(
                id = message.id,
                role = message.role,
                kind = message.kind,
                text = message.text,
                detail = message.detail,
                status = message.status,
                isLiveTail = isLiveTail,
            )
            for (item in normalized) {
                if (item.preservesSourceExtras) {
                    result.add(
                        message.copy(
                            id = item.id,
                            role = item.role,
                            kind = item.kind,
                            text = item.text,
                            detail = item.detail,
                            status = item.status,
                        ),
                    )
                } else {
                    result.add(
                        MobileMessage(
                            id = item.id,
                            role = item.role,
                            text = item.text,
                            status = item.status,
                            kind = item.kind,
                            detail = item.detail,
                            runId = message.runId,
                            createdAt = message.createdAt,
                        ),
                    )
                }
            }
        }
        return result
    }

    override suspend fun history(client: MobileClient, threadId: String, cursor: String?): MobileHistory {
        val epoch = epochFor(threadId)
        try {
            val remote = reads.antigravityHistory(client, threadId, cursor, readerId = client.readerId)
            val seq = state.currentSequence(client.id, threadId)
            val approvals = remote.approvals?.takeIf { "approvals" in state.capabilities(client.id).orEmpty() } ?: JSONArray()
            val runtimeState = if (approvals.length() > 0) "waiting-for-approval" else mapRunState(remote.runState)
            val runtimeJson = JSONObject()
                .put("state", runtimeState)
                .put("turnId", remote.activeTurnId ?: JSONObject.NULL)
                .put("plan", remote.plan ?: JSONArray())
                .put("error", AntigravityPolicy.currentFailure(
                    cursor == null, runtimeState, remote.turnInProgress,
                    remote.messages.lastOrNull()?.kind, remote.messages.lastOrNull()?.text,
                ) ?: JSONObject.NULL)
                .put("approvals", approvals)
                .put("receipts", remote.receipts ?: JSONArray())
                .put("canControl", JSONObject.NULL)
                .apply {
                    remote.lastObservedModel?.let { model ->
                        put("generationSettings", JSONObject().put("model", model))
                    }
                }
            val windowSpec = HistoryWindowPolicy.antigravityWindow(
                hasNextCursor = remote.nextCursor != null,
                requestedCursor = cursor,
            )
            val wire = buildHistoryWire(
                hostId = client.id,
                threadId = threadId,
                target = remote.target,
                nextCursor = remote.nextCursor,
                epoch = epoch,
                cursor = seq,
                runtimeJson = runtimeJson,
                windowKind = windowSpec.kind,
                historyRevision = windowSpec.revision.takeIf { it != HistoryWindowPolicy.ABSENT_REVISION },
                readState = remote.readState,
                backgroundTaskCount = remote.backgroundTaskCount,
                lastActivityAt = remote.lastActivityAt,
            )
            return HostReadCodec.history(wire.toString()).copy(
                messages = normalizeMessages(remote.messages, running = remote.runState == "RUN_STATE_RUNNING"),
            )
        } catch (error: Exception) {
            val status = when (error) {
                is HostReadError -> error.status
                is CodexCommandError -> error.status
                else -> null
            }
            if (status != 404) throw error
            val snapshot = reads.antigravitySnapshot(client)
            val seq = state.currentSequence(client.id, threadId)
            val matchingOps = snapshot.operations.filter {
                it.conversationId == threadId || (it.conversationId == null && snapshot.conversationId == threadId)
            }
            val messages = mutableListOf(
                MobileMessage(
                    id = "agy-legacy-notice-$threadId",
                    role = "assistant",
                    text = "当前电脑连接程序暂不支持完整 Antigravity 历史同步，可升级 Host 或使用协调消息视图查看发送回执。",
                    status = "completed",
                    kind = "systemMessage",
                ),
            )
            for (op in matchingOps.asReversed()) {
                val reply = op.reply?.takeIf { it.isNotEmpty() }
                if (reply != null) messages.add(
                    MobileMessage(
                        id = "agy-legacy-reply-${op.operationId}",
                        role = "assistant",
                        text = reply,
                        status = "completed",
                        kind = "agentMessage",
                    ),
                )
                op.failure?.let {
                    messages.add(MobileMessage("agy-failure-${op.operationId}", "tool", it, "failed", "turnFailure"))
                }
            }
            val runtimeState = mapPhase(snapshot.phase)
            val runtimeJson = JSONObject()
                .put("state", runtimeState)
                .put("turnId", JSONObject.NULL)
                .put("plan", JSONArray())
                .put("error", JSONObject.NULL)
                .put("approvals", JSONArray())
                .put("receipts", JSONArray())
                .put("canControl", false)
            val wire = buildHistoryWire(
                hostId = client.id,
                threadId = threadId,
                target = snapshot.target,
                nextCursor = null,
                epoch = epoch,
                cursor = seq,
                runtimeJson = runtimeJson,
                windowKind = null,
            )
            return HostReadCodec.history(wire.toString()).copy(messages = messages)
        }
    }

    private fun buildHistoryWire(
        hostId: String,
        threadId: String,
        target: TargetScope,
        nextCursor: String?,
        epoch: String,
        cursor: Long,
        runtimeJson: JSONObject,
        windowKind: String?,
        historyRevision: Long? = null,
        readState: JSONObject? = null,
        backgroundTaskCount: Int? = null,
        lastActivityAt: String? = null,
    ): JSONObject = JSONObject()
        .put("hostId", hostId)
        .put("threadId", threadId)
        .put("messages", JSONArray())
        .put("nextCursor", nextCursor ?: JSONObject.NULL)
        .put("readTarget", CodexCommandCodec.target(target))
        .put("epoch", epoch)
        .put("cursor", cursor)
        .put("runtime", runtimeJson)
        .apply {
            if (windowKind != null) {
                put("historyWindow", JSONObject().put("version", 1).put("kind", windowKind))
                put("historyRevision", historyRevision ?: 1L)
            }
            if (readState != null || backgroundTaskCount != null || lastActivityAt != null) {
                put(
                    "thread",
                    JSONObject()
                        .put("id", threadId)
                        .put("hostId", hostId)
                        .put("title", "")
                        .put("state", runtimeJson.optString("state", "idle"))
                        .put("backgroundTaskCount", backgroundTaskCount)
                        .put("lastActivityAt", lastActivityAt)
                        .put("readState", readState),
                )
            }
        }

    override suspend fun searchHistory(client: MobileClient, threadId: String, cursor: String?): MobileHistory {
        val (snapshot, _) = resolvedSnapshot(client)
        return try {
            val remote = reads.antigravitySearchHistory(client, threadId, cursor, snapshot.target)
            val wire = buildHistoryWire(
                hostId = client.id,
                threadId = threadId,
                target = remote.target,
                nextCursor = remote.nextCursor,
                epoch = epochFor(threadId),
                cursor = state.currentSequence(client.id, threadId),
                runtimeJson = JSONObject()
                    .put("state", mapRunState(remote.runState))
                    .put("turnId", remote.activeTurnId ?: JSONObject.NULL)
                    .put("plan", remote.plan ?: JSONArray())
                    .put("error", JSONObject.NULL)
                    .put("approvals", JSONArray())
                    .put("receipts", JSONArray())
                    .put("canControl", JSONObject.NULL),
                windowKind = null,
            )
            HostReadCodec.history(wire.toString()).copy(
                messages = normalizeMessages(remote.messages, running = remote.runState == "RUN_STATE_RUNNING"),
            )
        } catch (error: HostReadError) {
            if (error.status == 404) history(client, threadId, cursor) else throw error
        }
    }

    override suspend fun subagentHistory(client: MobileClient, request: MobileSubagentHistoryRequest): MobileSubagentHistory {
        val (snapshot, _) = resolvedSnapshot(client)
        val raw = reads.antigravitySubagentHistory(client, request, snapshot.target)
        return raw.copy(messages = normalizeMessages(raw.messages, running = false))
    }

    override suspend fun models(client: MobileClient): List<CodexModel> {
        val (snapshot, caps) = resolvedSnapshot(client)
        if ("generation-settings" !in caps) return emptyList()
        return try {
            reads.antigravityModels(client, snapshot.target)
        } catch (error: HostReadError) {
            if (error.status == 404) emptyList() else throw error
        }
    }

    override suspend fun events(client: MobileClient, threadId: String, epoch: String, cursor: Long): EventBatch {
        val expectedEpoch = epochFor(threadId)
        val serverAfter = if (epoch == expectedEpoch) state.serverCursor(client.id, threadId, cursor) else null
        val remote = reads.antigravityEvents(client, threadId, serverAfter)
        val isInitialSync = serverAfter == null
        val changed = remote.events.isNotEmpty() || isInitialSync
        val nextSeq = state.update(client.id, threadId, remote.cursor, remote.events.isNotEmpty())
        val snapshots = if (changed) {
            val snapshot = history(client, threadId, null)
            listOf(snapshot.copy(epoch = expectedEpoch, cursor = nextSeq))
        } else {
            emptyList()
        }
        return EventBatch(
            hostId = client.id,
            epoch = expectedEpoch,
            cursor = nextSeq,
            reset = isInitialSync,
            ready = true,
            capabilities = state.capabilities(client.id),
            snapshots = snapshots,
        )
    }

    override suspend fun send(client: MobileClient, intent: ReplyIntent): DeliveryReceipt {
        val (snapshot, caps) = resolvedSnapshot(client)
        if (intent.attachmentIds.isNotEmpty() && "attachments:reference:v1" !in caps) {
            throw CodexCommandError("当前电脑连接程序暂不支持 Antigravity 受控附件引用，请升级 Host。", appOwnedCopy = true)
        }
        val useStrictV3 = "antigravity:write:v3" in caps
        val sendMode = if (snapshot.mode == AntigravityDesktopMode.MACHINE && intent.mode in setOf("next-turn", "queue", "steer")) {
            intent.mode
        } else {
            null
        }
        val operation = AntigravityDesktopSend(
            operationId = intent.operationId.lowercase(),
            target = snapshot.target,
            mode = snapshot.mode,
            conversationId = intent.threadId,
            text = intent.text,
            asUser = if (snapshot.mode == AntigravityDesktopMode.MACHINE) true else null,
            model = if (intent.mode != "steer") intent.settings.model else null,
            effort = if (intent.mode != "steer") intent.settings.effort else null,
            deliveryMode = sendMode,
            expectedTurnId = if (snapshot.mode == AntigravityDesktopMode.MACHINE) intent.expectedTurnId else null,
            attachmentIds = intent.attachmentIds,
            strictV3 = useStrictV3,
        )
        val receipt = writes.antigravitySend(client, operation)
        if (!receipt.operationId.equals(intent.operationId, ignoreCase = true) ||
            (receipt.conversationId != null && receipt.conversationId != intent.threadId)
        ) throw CodexCommandError("操作回执不属于当前对话", appOwnedCopy = true)
        return DeliveryReceipt(
            hostId = client.id,
            threadId = receipt.conversationId ?: intent.threadId,
            operationId = intent.operationId,
            state = mapReceiptState(receipt.state),
            turnId = receipt.receiptTurnId,
            error = receipt.failure,
            supersededByTurnId = null,
            text = receipt.text ?: intent.text,
            attachmentIds = receipt.attachmentIds.ifEmpty { intent.attachmentIds },
            queueSource = receipt.queueSource,
            queuePresent = receipt.queuePresent,
            canExecuteNow = receipt.canExecuteNow,
        )
    }

    override suspend fun receipt(client: MobileClient, threadId: String, operationId: String): DeliveryReceipt {
        val normalized = operationId.lowercase()
        val snapshot = reads.antigravitySnapshot(client, normalized)
        val op = snapshot.operations.firstOrNull { it.operationId.equals(normalized, ignoreCase = true) }
            ?: return DeliveryReceipt(
                hostId = client.id,
                threadId = threadId,
                operationId = operationId,
                state = "uncertain",
                turnId = null,
                error = null,
                supersededByTurnId = null,
                text = null,
                attachmentIds = emptyList(),
            )
        if (op.conversationId != null && op.conversationId != threadId) {
            throw CodexCommandError("操作回执不属于当前对话", appOwnedCopy = true)
        }
        return DeliveryReceipt(
            hostId = client.id,
            threadId = op.conversationId ?: threadId,
            operationId = operationId,
            state = mapReceiptState(op.state),
            turnId = op.receiptTurnId,
            error = op.failure,
            supersededByTurnId = null,
            text = op.text,
            attachmentIds = op.attachmentIds,
            queueSource = op.queueSource,
            queuePresent = op.queuePresent,
            canExecuteNow = op.canExecuteNow,
        )
    }

    private fun decodeCreatedThreadResponse(client: MobileClient, projectId: String?, value: JSONObject): MobileThread {
        val phase = value.optString("phase")
        if (phase == "confirmed") {
            val conv = value.getJSONObject("conversation")
            val thread = HostReadCodec.thread(conv)
            require(thread.hostId == client.id && (projectId == null || thread.projectId == projectId)) { "新建聊天归属不匹配" }
            return thread
        }
        if (phase == "rejected") {
            throw CodexCommandError(value.optional("error") ?: "Antigravity 拒绝了此次新建会话", appOwnedCopy = true)
        }
        throw CodexCommandError(value.optional("error") ?: "Antigravity 新建会话结果待确认，请查询原操作", appOwnedCopy = true)
    }

    override suspend fun createThread(client: MobileClient, projectId: String?, operationId: String): MobileThread {
        val (snapshot, caps) = resolvedSnapshot(client)
        if ("threads:create" !in caps) {
            throw CodexCommandError("请在 Antigravity 中选择已有会话，或升级电脑连接程序以支持新建空会话", appOwnedCopy = true)
        }
        val res = writes.antigravityCreateThread(client, snapshot.target, projectId, operationId)
        return decodeCreatedThreadResponse(client, projectId, res)
    }

    override suspend fun createdThread(client: MobileClient, operationId: String): MobileThread {
        val (snapshot, _) = resolvedSnapshot(client)
        val res = writes.antigravityCreatedThread(client, snapshot.target, operationId)
        return decodeCreatedThreadResponse(client, null, res)
    }

    override suspend fun chatAction(client: MobileClient, request: ChatActionRequest): ChatActionReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityChatAction(client.copy(scope = snapshot.target), request)
    }

    override suspend fun chatActionStatus(client: MobileClient, threadId: String, operationId: String): ChatActionReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityChatActionStatus(client, snapshot.target, threadId, operationId)
    }

    override suspend fun acknowledgeRead(client: MobileClient, request: NativePendingRead): JSONObject {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityAcknowledgeRead(client.copy(scope = snapshot.target), request)
    }

    override suspend fun voiceReadiness(client: MobileClient): VoiceReadiness {
        val (snapshot, caps) = resolvedSnapshot(client)
        val unavailable = VoiceReadiness(client.id, false, "当前电脑连接程序暂不支持 Antigravity 电脑端转写，请使用手机本地听写。", 12 * 1024 * 1024, 300_000)
        if ("voice:target-bound:v1" !in caps) return unavailable
        return try {
            val ready = writes.antigravityVoiceReadiness(client, snapshot.target)
            if (!ready.available && ready.reason.isNullOrBlank()) ready.copy(reason = unavailable.reason) else ready
        } catch (error: CodexCommandError) {
            if (error.status in setOf(400, 404)) unavailable else throw error
        }
    }

    override suspend fun voiceStatus(client: MobileClient, request: VoiceManifest): VoiceReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityVoiceStatus(client, snapshot.target, request)
    }

    override suspend fun prepareVoice(client: MobileClient, request: VoiceManifest): VoiceReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityPrepareVoice(client, snapshot.target, request)
    }

    override suspend fun uploadVoice(client: MobileClient, request: VoiceManifest, bytes: ByteArray): VoiceReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityUploadVoice(client, snapshot.target, request, bytes)
    }

    override suspend fun computerFiles(client: MobileClient): ComputerFileCatalog {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityComputerFiles(client, snapshot.target)
    }

    override suspend fun prepareComputerFile(client: MobileClient, file: ComputerFileManifest): ComputerFileReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityPrepareComputerFile(client, snapshot.target, file)
    }

    override suspend fun computerFile(client: MobileClient, id: String): ComputerFileReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityComputerFile(client, snapshot.target, id)
    }

    override suspend fun uploadComputerFile(client: MobileClient, source: ComputerFileUpload, progress: (Long) -> Unit): ComputerFileReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityUploadComputerFile(client, snapshot.target, source, progress)
    }

    override suspend fun uploadCapability(client: MobileClient, manifest: NativeUploadManifest): NativeUploadCapability? {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityUploadCapability(client, snapshot.target, manifest)
    }

    override suspend fun uploadRequest(
        client: MobileClient,
        manifest: NativeUploadManifest,
        action: NativeUploadAction,
        offset: Long,
        bytes: ByteArray?,
    ): NativeUploadReceipt {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityUploadRequest(client, snapshot.target, manifest, action, offset, bytes)
    }

    override suspend fun prepareCreation(client: MobileClient, intent: CreationIntent): DesktopCreation {
        throw CodexCommandError("请在 Antigravity 中选择已有会话，或先新建空会话后发送", appOwnedCopy = true)
    }

    override suspend fun creation(client: MobileClient, operationId: String, inspectOnly: Boolean): DesktopCreation {
        throw CodexCommandError("请在 Antigravity 中选择已有会话，或先新建空会话后发送", appOwnedCopy = true)
    }

    override suspend fun submitCreation(client: MobileClient, operationId: String): DesktopCreation {
        throw CodexCommandError("请在 Antigravity 中选择已有会话，或先新建空会话后发送", appOwnedCopy = true)
    }

    override suspend fun detachCreation(client: MobileClient, operationId: String): DesktopCreation {
        throw CodexCommandError("请在 Antigravity 中选择已有会话，或先新建空会话后发送", appOwnedCopy = true)
    }

    override suspend fun open(client: MobileClient, threadId: String, operationId: String, queryOnly: Boolean): DesktopOpen {
        throw CodexCommandError("Antigravity 暂不支持从手机端打开电脑桌面视图", appOwnedCopy = true)
    }

    override suspend fun stop(client: MobileClient, threadId: String, turnId: String) {
        val (snapshot, caps) = resolvedSnapshot(client)
        if ("stop" !in caps) {
            throw CodexCommandError("Antigravity 暂不支持从手机端中断正在执行的回复", appOwnedCopy = true)
        }
        writes.antigravityStop(client.copy(scope = snapshot.target), snapshot.target, threadId, turnId)
    }

    override suspend fun cancelQueue(client: MobileClient, threadId: String, operationId: String) {
        val (snapshot, caps) = resolvedSnapshot(client)
        if ("queue" !in caps) {
            throw CodexCommandError("Antigravity 暂不支持队列管理", appOwnedCopy = true)
        }
        writes.antigravityCancelQueue(client.copy(scope = snapshot.target), snapshot.target, threadId, operationId)
    }

    override suspend fun executeQueue(client: MobileClient, threadId: String, operationId: String, expectedTurnId: String?) {
        val (snapshot, caps) = resolvedSnapshot(client)
        if ("queue:execute" !in caps) {
            throw CodexCommandError("此客户端未开放立即执行队列", appOwnedCopy = true)
        }
        writes.antigravityExecuteQueue(client.copy(scope = snapshot.target), snapshot.target, threadId, operationId, expectedTurnId)
    }

    override suspend fun answer(
        client: MobileClient,
        threadId: String,
        turnId: String,
        approvalId: String,
        decision: String,
        answers: Map<String, List<String>>,
    ) {
        val (snapshot, caps) = resolvedSnapshot(client)
        require(snapshot.mode == AntigravityDesktopMode.MACHINE && "approvals" in caps) { "此客户端暂不支持审批操作" }
        writes.antigravityAnswer(client.copy(scope = snapshot.target), threadId, turnId, approvalId, decision, answers)
    }

    override suspend fun upload(client: MobileClient, threadId: String, file: CreationFile, bytes: ByteArray): MobileFile {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityUploadAttachment(client, snapshot.target, threadId, file, bytes)
    }

    override suspend fun resolveMessageFile(client: MobileClient, threadId: String, messageId: String, reference: String): MobileFile {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityResolveMessageFile(client, snapshot.target, threadId, messageId, reference)
    }

    override suspend fun resolveDocumentFile(client: MobileClient, file: MobileFile, reference: String, sourceSha256: String): MobileFile {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityResolveDocumentFile(client, snapshot.target, file, reference, sourceSha256)
    }

    override suspend fun downloadResource(client: MobileClient, file: MobileFile, cache: java.io.File): java.io.File =
        downloadResourceWithProgress(client, file, cache, null).local

    override suspend fun downloadResourceWithProgress(
        client: MobileClient,
        file: MobileFile,
        cache: java.io.File,
        progress: ResourceDownloadProgressHandler?,
    ): ResourceDownloadSnapshot {
        val (snapshot, _) = resolvedSnapshot(client)
        return writes.antigravityDownloadResource(client, snapshot.target, file, cache, progress)
    }

    override suspend fun uploadCreation(client: MobileClient, operationId: String, file: CreationFile, bytes: ByteArray) {
        throw CodexCommandError("Antigravity 请先新建空会话后再上传附件", appOwnedCopy = true)
    }
}
