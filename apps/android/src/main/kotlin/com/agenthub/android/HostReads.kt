package com.agenthub.android

import com.agenthub.core.*
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal fun JSONObject.optional(name: String): String? = if (has(name) && !isNull(name)) getString(name) else null
internal fun JSONObject.resourceIdentityOrNull(): String? = when(val value=opt("resourceId")) {
    null,JSONObject.NULL -> null
    is String -> value.takeIf { it.isNotEmpty() } ?: error("文件资源身份无效")
    else -> error("文件资源身份无效")
}
internal fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
internal fun JSONArray.strings(): List<String> = (0 until length()).map { getString(it) }

data class MobileProject(val id: String, val hostId: String, val name: String, val roots: List<String>,val desktopVisibility: String? = null)
data class MobileThread(val id: String, val hostId: String, val title: String, val state: String,
    val projectId: String? = null, val projectIds: List<String> = emptyList(), val unread: Boolean = false,
    val archived: Boolean? = null, val lastTurnStatus: String? = null,
    val pendingAsyncQuestionCount: Int? = null, val archiveUnavailableReason: String? = null,
    val readState: ThreadReadState? = null, val lastTurnCompletedAt: String? = null,
    val lastActivityAt: String? = null, val backgroundTaskCount: Int? = null) {
    val displayState get() = com.agenthub.core.WorkspaceSidebarRules.displayState(state, backgroundTaskCount ?: 0)
    fun belongs(project: MobileProject) = hostId == project.hostId && (projectId == project.id || project.id in projectIds)
    val showsUnread get() = unread && state !in listOf("running", "waiting-for-approval")
}
data class MobileFile(val id: String, val name: String, val mediaType: String, val sizeBytes: Long,
    val hostId: String, val threadId: String, val sha256: String,val resourceId: String?=null,
    val documentSource: DocumentFileSource?=null,val documentMessageSource: DocumentMessageSource?=null) {
    val resourceIdentity get()=resourceId ?: id
}
data class ClientAuthorizationInfo(
    val grantType: String,
    val grantId: String? = null,
    val grantLabel: String? = null,
    val allowedAgents: List<String>? = null,
    val expiresAt: String? = null,
) {
    val isTemporary: Boolean get() = grantType == "temporary" || !expiresAt.isNullOrBlank()
    val expiresAtEpochMillis: Long?
        get() = expiresAt?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            try { java.time.Instant.parse(raw).toEpochMilli() } catch (_: Exception) { null }
        }

    fun isExpired(nowMillis: Long = System.currentTimeMillis()): Boolean {
        val exp = expiresAtEpochMillis ?: return false
        return exp <= nowMillis
    }

    fun isExpiringSoon(nowMillis: Long = System.currentTimeMillis()): Boolean {
        val exp = expiresAtEpochMillis ?: return false
        val remaining = exp - nowMillis
        return remaining in 1..(15 * 60 * 1000L)
    }

    val scopeLabel: String?
        get() {
            val agents = allowedAgents?.map { it.lowercase() }?.toSet().orEmpty()
            if (agents.isEmpty() || ("codex" in agents && "antigravity" in agents)) return null
            return when {
                agents == setOf("codex") -> "仅 Codex"
                agents == setOf("antigravity") -> "仅 Antigravity"
                else -> null
            }
        }

    fun expirySummary(nowMillis: Long = System.currentTimeMillis(), expiredOverride: Boolean = false): String {
        val suffix = scopeLabel?.let { " · $it" } ?: ""
        if (expiredOverride || isExpired(nowMillis)) {
            return (if (isTemporary) "临时授权 · 已到期" else "授权已失效") + suffix
        }
        val exp = expiresAtEpochMillis ?: return "永久授权$suffix"
        val remainingSeconds = ((exp - nowMillis) / 1000L).coerceAtLeast(0L)
        val remainingText = when {
            remainingSeconds >= 86_400L -> {
                val days = remainingSeconds / 86_400L
                val hours = (remainingSeconds % 86_400L) / 3_600L
                if (hours > 0) "${days}天${hours}小时" else "${days}天"
            }
            remainingSeconds >= 3_600L -> {
                val hours = remainingSeconds / 3_600L
                val minutes = (remainingSeconds % 3_600L) / 60L
                if (minutes > 0) "${hours}小时${minutes}分" else "${hours}小时"
            }
            remainingSeconds >= 60L -> "${remainingSeconds / 60L}分"
            else -> "不足1分"
        }
        val formatter = java.time.format.DateTimeFormatter.ofPattern("MM/dd HH:mm")
            .withZone(java.time.ZoneId.systemDefault())
        val clock = formatter.format(java.time.Instant.ofEpochMilli(exp))
        return "临时授权 · 剩 ${remainingText}（${clock} 到期）$suffix"
    }

    fun json(): JSONObject = JSONObject().put("grantType", grantType).apply {
        grantId?.let { put("grantId", it) }
        grantLabel?.let { put("grantLabel", it) }
        allowedAgents?.let { put("allowedAgents", JSONArray(it)) }
        expiresAt?.let { put("expiresAt", it) }
    }

    companion object {
        fun decode(json: JSONObject): ClientAuthorizationInfo = ClientAuthorizationInfo(
            grantType = json.getString("grantType"),
            grantId = json.optional("grantId"),
            grantLabel = json.optional("grantLabel"),
            allowedAgents = json.optJSONArray("allowedAgents")?.strings(),
            expiresAt = json.optional("expiresAt"),
        )
    }
}

data class MobileWorkspace(val hostId: String, val name: String, val mode: String,
    val projects: List<MobileProject>, val threads: List<MobileThread>,
    val nextProjectCursor: String?, val nextThreadCursor: String?, val scope: TargetScope?,
    val capabilities: List<String>, val wire: String, val runtimeConnected: Boolean? = null,
    val pinnedThreadIds: List<String>? = null, val sidebar: MobileWorkspaceSidebar? = null,
    // Adapter observation only: not a wire field or cached authority. Session accepts it under its read owner.
    val authenticatedConnection: AgentConnection? = null,
    val authorization: ClientAuthorizationInfo? = null)
data class MobileHistory(val hostId: String, val threadId: String, val messages: List<MobileMessage>,
    val nextCursor: String?, val scope: TargetScope?, val state: String, val turnId: String?, val wire: String,
    val runtimePresent: Boolean = false, val runtime: MobileRuntime? = null, val epoch: String? = null, val cursor: Long? = null,
    val windowed: Boolean = false, val historyRevision: Long? = null,
    val historyWindowKind: String? = null, val synchronization: MobileHistorySynchronization? = null,
    val readState: ThreadReadState? = null, val summary: MobileThread? = null)
data class MobileHistorySynchronization(val state: String, val checkedAt: String? = null)

/** Conversation-scoped history-window conflict; must not mark the Host offline. */
class StaleHistoryWindowException(message: String = "聊天历史已变化，请刷新后重试。") : IllegalStateException(message)

internal fun MobileHistory.toWindowPage(): com.agenthub.core.HistoryWindowPage =
    com.agenthub.core.HistoryWindowPage(
        hostId = hostId,
        threadId = threadId,
        epoch = epoch,
        windowed = windowed,
        kind = historyWindowKind,
        revision = historyRevision ?: com.agenthub.core.HistoryWindowPolicy.ABSENT_REVISION,
        hasSynchronization = synchronization != null,
    )


/** HTTP wire decoding stays at the provider boundary; shared schema validates before decoding. */
object HostReadCodec {
    fun target(json: JSONObject?): TargetScope? = json?.let {
        val account = it.optJSONObject("account")
        TargetScope(it.getString("agentId"), account?.getString("authority"), account?.getString("subject"),
            it.getString("hostId"), it.getString("workspaceId"), it.getString("runtimeId"))
    }
    fun thread(it: JSONObject) = MobileThread(it.getString("id"), it.getString("hostId"),
        it.getString("title"), it.getString("state"), it.optional("projectId"),
        it.optJSONArray("projectIds")?.strings().orEmpty(), it.optBoolean("hasUnreadTurn"),
        MobileWorkspaceMetadata.boolean(it,"archived"), MobileWorkspaceMetadata.text(it,"lastTurnStatus"),
        MobileWorkspaceMetadata.count(it,"pendingAsyncQuestionCount"), MobileWorkspaceMetadata.text(it,"archiveUnavailableReason"),NativeThreadReadingWire.state(it),
        it.optional("lastTurnCompletedAt"),it.optional("lastActivityAt"),MobileWorkspaceMetadata.count(it,"backgroundTaskCount"))
    fun message(it: JSONObject): MobileMessage = MobileMessage(it.getString("id"), it.getString("role"),
        NativeHistoryStrings.share(it.getString("text")), it.optional("status"), it.optional("kind"), it.optional("detail")?.let(NativeHistoryStrings::share),
        it.optional("runId"), it.optional("replyPhase"), it.optional("replyMessageId"),
        it.optJSONArray("files")?.strings().orEmpty(), it.optJSONArray("attachments")?.objects()?.map { file ->
            MobileFile(file.getString("id"), file.getString("name"), file.getString("mediaType"),
                file.getLong("sizeBytes"), file.getString("hostId"), file.getString("threadId"), file.getString("sha256"),
                    file.resourceIdentityOrNull())
        }.orEmpty(), it.optJSONArray("blocks")?.toString()?.let(NativeHistoryStrings::share), it.optional("createdAt"))
    private fun validated(wire: String, definition: String): JSONObject {
        require(CodexHttpContract.validate(wire, definition) == null) { "电脑返回的数据格式无效" }
        return JSONObject(wire)
    }
    fun workspace(wire: String): MobileWorkspace {
        val it = validated(wire, "workspace")
        val host = it.getString("hostId")
        val projects = it.getJSONArray("projects").objects().map { p -> MobileProject(p.getString("id"),
            p.getString("hostId"), p.getString("name"), p.getJSONArray("roots").strings(),p.optional("desktopVisibility")) }
        val threads = it.getJSONArray("threads").objects().map(::thread)
        val scope = target(it.optJSONObject("readTarget"))
        require(projects.all { p -> p.hostId == host } && threads.all { t -> t.hostId == host } &&
            (scope == null || scope.hostId == host)) { "电脑身份不匹配" }
        return MobileWorkspace(host, it.getString("name"), it.getString("connectionMode"), projects,
            threads, it.optional("nextProjectCursor"), it.optional("nextThreadCursor"), scope,
            SessionPolicies.codexCapabilities(it.optJSONArray("capabilities")?.strings().orEmpty(),it.getString("connectionMode")),wire,it.optJSONObject("agentConnectionState")?.booleanOrNull("runtimeConnected"),
            MobileWorkspaceMetadata.strings(it,"pinnedThreadIds"), MobileWorkspaceMetadata.sidebar(it),
            authorization = it.optJSONObject("authorization")?.let(ClientAuthorizationInfo::decode))
    }
    fun history(wire: String): MobileHistory {
        val it = validated(wire, "history")
        val windowed = MobileSnapshotCodec.decodeHistoryWindow(it.opt("historyWindow"))
        val revision = MobileSnapshotCodec.decodeHistoryRevision(it.opt("historyRevision"))
        val windowKind = MobileSnapshotCodec.decodeHistoryWindowKind(it.opt("historyWindow"))
        val synchronization = MobileSnapshotCodec.decodeSynchronization(it.opt("synchronization"))
        val scope = target(it.optJSONObject("readTarget"))
        val host = it.getString("hostId"); val thread = it.getString("threadId")
        val messages = it.getJSONArray("messages").objects().map(::message)
        require((scope == null || scope.hostId == host) && messages.flatMap { m -> m.attachments }.all { f ->
            f.hostId == host && f.threadId == thread }) { "电脑或附件身份不匹配" }
        val runtime = it.optJSONObject("runtime")
        val readingThread=it.optJSONObject("thread")
        require(readingThread==null || readingThread.getString("hostId")==host && readingThread.getString("id")==thread) { "阅读摘要不属于当前电脑或对话" }
        // Decoded messages own the content. Retaining the full raw report as
        // well doubles a long live thread in memory; the wire is cache metadata.
        it.put("messages", JSONArray())
        return MobileHistory(host, thread, messages, it.optional("nextCursor"), scope,
            runtime?.optional("state") ?: "idle", runtime?.optional("turnId"), it.toString(), runtime != null,
            runtime?.let { MobileRuntime.decode(it,host,thread) },it.optional("epoch"),if(it.has("cursor") && !it.isNull("cursor")) it.getLong("cursor") else null,windowed,revision,windowKind,synchronization,readingThread?.let(NativeThreadReadingWire::state),
            readingThread?.takeIf { row -> row.has("state") && row.has("title") }?.let(HostReadCodec::thread))
    }
}

/** Deliberately exposes reads only. Adding execution will use a separate capability boundary. */
interface AgentReads {
    suspend fun workspace(client: MobileClient, projectCursor: String? = null, threadCursor: String? = null): MobileWorkspace
    suspend fun latestWorkspace(client: MobileClient): MobileWorkspace = workspace(client)
    suspend fun history(client: MobileClient, threadId: String, cursor: String? = null): MobileHistory
    suspend fun searchHistory(client: MobileClient,threadId: String,cursor: String? = null): MobileHistory = history(client,threadId,cursor)
    suspend fun subagentHistory(client: MobileClient,request: MobileSubagentHistoryRequest): MobileSubagentHistory =
        throw HostReadError("此客户端暂不支持完整子 Agent 过程")
    suspend fun nextTurnSuggestion(client: MobileClient,scope: SuggestionScope): MobileDesktopSuggestionResponse =
        throw HostReadError("电脑尚未提供桌面建议读取")
}
typealias HostReads = AgentReads

class HostReadError(message: String, cause: Throwable? = null, val transient: Boolean = false, val status: Int? = null, val errorCode: String? = null): Exception(message, cause)
class NativeHostReads(private val token: (String) -> String) : HostReads, AntigravityReadTransport {
    companion object {
        private val executor = Executors.newFixedThreadPool(4)
        fun baseAddress(value: String): URI {
            val uri = try { URI(value.trim()) } catch (_: Exception) { throw HostReadError("连接地址无效") }
            require(uri.scheme == "https" || uri.scheme == "http" && uri.host in listOf("127.0.0.1", "localhost", "[::1]", "::1")) { "请使用 HTTPS 地址；本机开发可使用回环地址" }
            require(!uri.host.isNullOrBlank() && uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null && uri.rawPath in listOf("", "/")) { "连接地址无效" }
            return uri
        }
        fun url(endpoint: String, path: String, query: Map<String, String>): URI {
            require(
                path in listOf(
                    "v1/workspace",
                    "v1/history",
                    "v1/threads/search-history",
                    "v1/threads/next-turn-suggestion",
                    "v1/subagents/history",
                    "v1/antigravity",
                    "v1/antigravity/conversations",
                    "v1/antigravity/history",
                    "v1/antigravity/search-history",
                    "v1/antigravity/subagents/history",
                    "v1/antigravity/events",
                    "v1/antigravity/models",
                    "v1/discovery/networks",
                    "host",
                ),
            )
            val base = baseAddress(endpoint).toString().trimEnd('/')
            val encoded = query.entries.joinToString("&") { (k, v) -> URLEncoder.encode(k, "UTF-8") + "=" + URLEncoder.encode(v, "UTF-8") }
            return URI("$base/$path" + if (encoded.isEmpty()) "" else "?$encoded")
        }
    }
    private suspend fun read(client: MobileClient, path: String, query: Map<String, String>,descriptorBudget: CodexConnectionReadBudget=CodexConnectionReadBudget.BACKGROUND_DISCOVERY, onHeader: ((HttpURLConnection) -> Unit)? = null): String =
        readResponse(client,path,query,descriptorBudget, onHeader) { input,active -> NativeWireReader.read(input,if(path=="host") 65_536 else 64*1024*1024,active) }
    private suspend fun <T> readViaRelay(client: MobileClient, path: String, query: Map<String, String>, decode: (java.io.InputStream,()->Boolean)->T): T {
        val relayPath = if (path == "host") "relay-host" else path
        val allowCache = relayPath in setOf("v1/workspace", "v1/history", "v1/antigravity/history")
        val res = RelayTransportManager.executeHttp(
            client = client,
            deviceToken = token(client.id),
            method = "GET",
            path = relayPath,
            query = query,
            headers = mapOf("Accept" to "application/json", "X-Agent-Hub-Approvals" to "mcp-v1"),
            timeoutMs = 35_000L,
            allowConditionalCache = allowCache,
        )
        if (res.statusCode != 200) {
            val errorJson = runCatching { JSONObject(res.bodyText) }.getOrNull()
            val errorCode = errorJson?.optional("code")
            val message = when {
                res.statusCode == 401 && errorCode == "AUTH_GRANT_EXPIRED" -> "临时授权已到期，请向电脑端重新获取授权码。"
                res.statusCode == 403 && errorCode == "AGENT_SCOPE_FORBIDDEN" -> "当前授权不包含此应用，请检查电脑端授权范围。"
                res.statusCode == 403 && errorCode == "AUTH_GRANT_REVOKED" -> "此授权已被电脑端撤销，请重新获取授权码。"
                res.statusCode == 401 || res.statusCode == 403 -> "客户端密钥无效或未获得读取权限"
                else -> "电脑请求失败（${res.statusCode}）"
            }
            throw HostReadError(message, transient = res.statusCode in listOf(502, 503, 504), status = res.statusCode, errorCode = errorCode)
        }
        return java.io.ByteArrayInputStream(res.body).use { input -> decode(input) { true } }
    }
    private suspend fun <T> readResponse(client: MobileClient, path: String, query: Map<String, String>,descriptorBudget: CodexConnectionReadBudget=CodexConnectionReadBudget.BACKGROUND_DISCOVERY, onHeader: ((HttpURLConnection) -> Unit)? = null, decode: (java.io.InputStream,()->Boolean)->T): T {
        if (RelayTransportManager.shouldUseRelay(client)) {
            return readViaRelay(client, path, query, decode)
        }
        return try {
            readResponseDirect(client, path, query, descriptorBudget, onHeader, decode)
        } catch (err: HostReadError) {
            if (err.transient && RelayTransportManager.canHybridFallback(client)) {
                readViaRelay(client, path, query, decode)
            } else {
                throw err
            }
        }
    }
    private suspend fun <T> readResponseDirect(client: MobileClient, path: String, query: Map<String, String>,descriptorBudget: CodexConnectionReadBudget=CodexConnectionReadBudget.BACKGROUND_DISCOVERY, onHeader: ((HttpURLConnection) -> Unit)? = null, decode: (java.io.InputStream,()->Boolean)->T): T = suspendCancellableCoroutine { continuation ->
        val active = AtomicReference<HttpURLConnection?>()
        val future = NativeMigrationIoWork.submit(executor,continuation.context) {
            var connection: HttpURLConnection? = null
            try {
                if (!continuation.isActive) return@submit
                connection = url(client.endpoint ?: throw HostReadError("尚未配置连接"), path, query).toURL().openConnection() as HttpURLConnection
                active.set(connection)
                if (!continuation.isActive) return@submit
                client.codexDirect?.let { paired ->
                    val endpoint = CodexEndpoints.local(client.endpoint!!)
                    require(connection is javax.net.ssl.HttpsURLConnection) { "连接地址不属于已配对电脑" }
                    PairedCodexTLS.configure(connection as javax.net.ssl.HttpsURLConnection, endpoint, paired)
                }
                connection.instanceFollowRedirects = false
                connection.connectTimeout = if(path == "host") descriptorBudget.millis else if(path=="v1/threads/next-turn-suggestion")8_000 else 10_000
                connection.readTimeout = if(path == "host") descriptorBudget.millis else if(path=="v1/threads/next-turn-suggestion")8_000 else 35_000
                connection.useCaches = false; connection.requestMethod = "GET"
                if(path != "host") token(client.id).takeIf { it.isNotEmpty() }?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
                connection.setRequestProperty("Accept", "application/json")
                connection.setRequestProperty("X-Agent-Hub-Approvals", "mcp-v1")
                val status = connection.responseCode
                if (status != 200) {
                    val errorBody = runCatching {
                        connection.errorStream?.use { NativeWireReader.read(it, 4096) { continuation.isActive } }
                    }.getOrNull()
                    val errorJson = errorBody?.let { runCatching { JSONObject(it) }.getOrNull() }
                    val errorCode = errorJson?.optional("code")
                    val message = when {
                        status == 401 && errorCode == "AUTH_GRANT_EXPIRED" -> "临时授权已到期，请向电脑端重新获取授权码。"
                        status == 403 && errorCode == "AGENT_SCOPE_FORBIDDEN" -> "当前授权不包含此应用，请检查电脑端授权范围。"
                        status == 403 && errorCode == "AUTH_GRANT_REVOKED" -> "此授权已被电脑端撤销，请重新获取授权码。"
                        status == 401 || status == 403 -> "客户端密钥无效或未获得读取权限"
                        status in 300..399 -> "连接地址发生重定向，请核对电脑地址"
                        else -> "电脑请求失败（$status）"
                    }
                    throw HostReadError(message, transient = status in listOf(502,503,504), status = status, errorCode = errorCode)
                }
                onHeader?.invoke(connection)
                val value = connection.inputStream.use { input -> decode(input) { continuation.isActive } }
                if (continuation.isActive) continuation.resume(value)
            } catch (error: Exception) {
                val transient = error is java.net.SocketException || error is java.net.SocketTimeoutException || error is java.net.UnknownHostException || error is java.net.NoRouteToHostException
                if (continuation.isActive) continuation.resumeWithException(if (error is HostReadError || error is IllegalArgumentException) error else HostReadError("无法连接电脑，请检查网络或稍后重试", error, transient))
            } catch (failure: OutOfMemoryError) {
                if(continuation.isActive) continuation.resumeWithException(HostReadError("手机内存不足，未能读取完整历史；原缓存和草稿已保留"))
            } finally { NativeMigrationIoWork.finishHttp(continuation.context,active) }
        }
        continuation.invokeOnCancellation { NativeMigrationIoWork.cancelHttp(continuation.context,active,future) }
    }
    override suspend fun workspace(client: MobileClient, projectCursor: String?, threadCursor: String?): MobileWorkspace {
        return readWorkspace(client,projectCursor,threadCursor,false)
    }
    override suspend fun latestWorkspace(client: MobileClient): MobileWorkspace = readWorkspace(client,null,null,true)
    private suspend fun readWorkspace(client: MobileClient,projectCursor: String?,threadCursor: String?,fresh: Boolean): MobileWorkspace {
        val query = buildMap { projectCursor?.let { put("projectCursor", it) }; threadCursor?.let { put("threadCursor", it) }; client.readerId?.let { put("readerId", nativeReaderId(it)) };if(fresh)put("refresh","1") }
        val wire=read(client, "v1/workspace", query)
        val result = withContext(Dispatchers.Default) { decode { HostReadCodec.workspace(wire) } }
        if (client.id.isNotEmpty() && result.hostId != client.id) throw HostReadError("电脑身份不匹配，未保存连接")
        if (client.requiresReadTarget && result.scope == null || client.scope != null && result.scope != null && !sameScope(client.scope, result.scope)) throw HostReadError("电脑运行时身份已改变，请重新连接")
        return result
    }
    override suspend fun subagentHistory(client: MobileClient,request: MobileSubagentHistoryRequest): MobileSubagentHistory {
        require(client.scope?.agentId=="codex" && client.agentConnection==null)
        val query=buildMap {
            put("hostId",client.id);put("threadId",request.parentThreadId);put("messageId",request.messageId)
            request.childId?.let {put("childId",it)};request.cursor?.let {put("cursor",it)}
            request.association?.let {
                put("association",it);put("target",CodexCommandCodec.target(checkNotNull(client.scope)).toString())
            }
        }
        return readResponse(client,"v1/subagents/history",query) {input,active ->
            val wire=NativeWireReader.read(input,if(request.association=="parent-thread-lineage")2*1024*1024 else 16*1024*1024,active)
            try {NativeSubagentHistoryWire.decode(wire,client,request)}
            catch(cancel: kotlinx.coroutines.CancellationException) {throw cancel}
            catch(_: Exception) {throw HostReadError("电脑返回的数据格式无效")}
        }
    }
    override suspend fun nextTurnSuggestion(client: MobileClient,scope: SuggestionScope): MobileDesktopSuggestionResponse = boundedDesktopSuggestionRead {
        require(scope.target.agentId=="codex"&&client.id==scope.target.hostId&&sameScope(client.scope,scope.target)&&
            scope.threadId.isNotEmpty()&&scope.sourceTurnId.isNotEmpty()) { "桌面建议目标不匹配" }
        val target=CodexCommandCodec.target(scope.target).apply { remove("account") }
        val query=mapOf("hostId" to client.id,"target" to target.toString(),"threadId" to scope.threadId,"sourceTurnId" to scope.sourceTurnId)
        readResponse(client,"v1/threads/next-turn-suggestion",query) { input,active ->
            MobileDesktopSuggestionResponse.decode(JSONObject(NativeWireReader.read(input,512*1024,active)),scope)
        }
    }
    suspend fun descriptor(client: MobileClient): CodexDescriptor=readDescriptor(client,CodexConnectionReadBudget.BACKGROUND_DISCOVERY)
    internal suspend fun connectionDescriptor(client: MobileClient): CodexDescriptor=readDescriptor(client,CodexConnectionReadBudget.EXPLICIT_CONNECTION)
    private suspend fun readDescriptor(client: MobileClient,budget: CodexConnectionReadBudget): CodexDescriptor=codexConnectionRead(budget) {
        var advertisesAntigravity = false
        val wire = read(client, "host", emptyMap(), budget) { conn ->
            advertisesAntigravity = conn.getHeaderField("X-Agent-Hub-Antigravity")?.trim() == "1"
        }
        val descriptor = CodexDescriptor.decode(wire)
        require(descriptor.target.hostId == client.id && sameScope(descriptor.target, client.scope)) { "电脑运行时身份不匹配" }
        client.codexDirect?.let { require(descriptor.fingerprint == it.fingerprint) { "已配对电脑证书发生变化，请重新配对" } }
        descriptor.copy(
            systemEndpoints = connectionRoutes(client, descriptor.target),
            advertisesAntigravity = advertisesAntigravity,
            discoveryNetworks = discoveryNetworks(client, descriptor.target),
        )
    }
    suspend fun discoveryNetworks(client: MobileClient, target: com.agenthub.core.TargetScope): List<HostDiscoveryNetwork>? = try {
        if(token(client.id).isEmpty()) null else {
            val wire = readResponse(client, "v1/discovery/networks", mapOf("hostId" to client.id)) { input, active ->
                NativeWireReader.read(input, 4 * 1024 * 1024, active)
            }
            AuthenticatedHostDiscoveryNetworks.decode(wire, target)
        }
    } catch(cancel: kotlinx.coroutines.CancellationException) { throw cancel } catch(_: Exception) { null }
    suspend fun connectionRoutes(client: MobileClient, target: com.agenthub.core.TargetScope): List<String> = try {
        if(token(client.id).isEmpty()) emptyList() else {
            val wire = read(client, "v1/connection-routes", mapOf("hostId" to client.id))
            require(wire.toByteArray(Charsets.UTF_8).size <= 8192 && com.agenthub.core.CodexDiscoveryContract.validateNamed(wire, "connectionRoutes") == null)
            val json = org.json.JSONObject(wire)
            require(sameScope(HostReadCodec.target(json.getJSONObject("target")), target))
            json.getJSONArray("httpsEndpoints").strings().also { values -> require(values.all { com.agenthub.core.CodexRouteRules.systemEndpoint(it) == it }) }
        }
    } catch(cancel: kotlinx.coroutines.CancellationException) { throw cancel } catch(_: Exception) { emptyList() }
    override suspend fun history(client: MobileClient, threadId: String, cursor: String?): MobileHistory {
        val acceptanceTiming=NativeReadAcceptanceTiming.capture();val startedAt=android.os.SystemClock.elapsedRealtimeNanos()
        val query = buildMap { put("hostId", client.id); put("threadId", threadId); put("window", "latest-v1"); cursor?.let { put("cursor", it) }; client.readerId?.let { put("readerId", nativeReaderId(it)) } }
        val result = readResponse(client, "v1/history", query,decode=NativeHistoryWire::history)
        if (result.hostId != client.id || result.threadId != threadId || client.requiresReadTarget && result.scope == null || client.scope != null && result.scope != null && !sameScope(client.scope, result.scope)) throw HostReadError("电脑或对话身份不匹配")
        acceptanceTiming?.record(NativeReadAcceptanceTiming.Point.HISTORY_RESPONSE,result.hostId,threadId,startedAt)
        return result
    }
    override suspend fun searchHistory(client: MobileClient,threadId: String,cursor: String?): MobileHistory {
        val query=buildMap { put("hostId",client.id);put("threadId",threadId);cursor?.let { put("cursor",it) } }
        val result=readResponse(client,"v1/threads/search-history",query,decode=NativeHistoryWire::history)
        if(result.hostId!=client.id||result.threadId!=threadId||client.requiresReadTarget&&result.scope==null||
            client.scope!=null&&result.scope!=null&&!sameScope(client.scope,result.scope))throw HostReadError("电脑或对话身份不匹配")
        return result
    }
    override suspend fun antigravitySnapshot(client: MobileClient, operationId: String?): AntigravityDesktopSnapshot {
        val query = buildMap {
            put("hostId", client.id)
            operationId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("operationId", it.lowercase()) }
        }
        val wire = read(client, "v1/antigravity", query)
        return withContext(Dispatchers.Default) {
            AntigravityDesktopSnapshot.decode(JSONObject(wire), client.id)
        }
    }
    override suspend fun antigravityDirectory(
        client: MobileClient,
        limit: Int,
        cursor: String?,
        target: TargetScope?,
        readerId: String?,
    ): AntigravityDesktopDirectory {
        val query = buildMap {
            put("hostId", client.id)
            put("limit", limit.toString())
            cursor?.takeIf { it.isNotEmpty() }?.let { put("cursor", it) }
            target?.let { put("target", CodexCommandCodec.target(it).toString()) }
            readerId?.takeIf { it.isNotEmpty() }?.let { put("readerId", nativeReaderId(it)) }
        }
        val wire = read(client, "v1/antigravity/conversations", query)
        return withContext(Dispatchers.Default) {
            val json = JSONObject(wire)
            require(json.getInt("version") == 2 && json.getString("hostId") == client.id)
            AntigravityDesktopDirectory.decode(json).also {
                require(it.mode == AntigravityDesktopMode.MACHINE)
                if (target != null && it.target != null) require(sameScope(it.target, target)) { "Antigravity 目录目标不匹配" }
            }
        }
    }
    override suspend fun antigravityHistory(
        client: MobileClient,
        conversationId: String,
        cursor: String?,
        limit: Int,
        readerId: String?,
    ): AntigravityDesktopHistorySnapshot {
        val query = buildMap {
            put("hostId", client.id)
            put("conversationId", conversationId)
            put("limit", limit.toString())
            cursor?.takeIf { it.isNotEmpty() }?.let { put("cursor", it) }
            readerId?.takeIf { it.isNotEmpty() }?.let { put("readerId", nativeReaderId(it)) }
        }
        val wire = read(client, "v1/antigravity/history", query)
        return withContext(Dispatchers.Default) {
            AntigravityDesktopHistorySnapshot.decode(JSONObject(wire), client.id, conversationId)
        }
    }
    override suspend fun antigravitySearchHistory(
        client: MobileClient,
        conversationId: String,
        cursor: String?,
        target: TargetScope?,
    ): AntigravityDesktopHistorySnapshot {
        val query = buildMap {
            put("hostId", client.id)
            put("conversationId", conversationId)
            cursor?.takeIf { it.isNotEmpty() }?.let { put("cursor", it) }
            target?.let { put("target", CodexCommandCodec.target(it).toString()) }
        }
        val wire = read(client, "v1/antigravity/search-history", query)
        return withContext(Dispatchers.Default) {
            AntigravityDesktopHistorySnapshot.decode(JSONObject(wire), client.id, conversationId)
        }
    }
    override suspend fun antigravitySubagentHistory(
        client: MobileClient,
        request: MobileSubagentHistoryRequest,
        target: TargetScope,
    ): MobileSubagentHistory {
        require(target.agentId=="antigravity" && target.hostId==client.id && request.association==null)
        require(client.scope==null || sameScope(client.scope,target))
        val query = buildMap {
            put("hostId", client.id)
            put("threadId", request.parentThreadId)
            put("messageId", request.messageId)
            put("target", CodexCommandCodec.target(target).toString())
            request.childId?.takeIf { it.isNotEmpty() }?.let { put("childId", it) }
            request.cursor?.takeIf { it.isNotEmpty() }?.let { put("cursor", it) }
        }
        val wire = read(client, "v1/antigravity/subagents/history", query)
        return withContext(Dispatchers.Default) {
            NativeSubagentHistoryWire.decodeAntigravity(wire, client, target, request)
        }
    }
    override suspend fun antigravityModels(client: MobileClient, target: TargetScope): List<CodexModel> {
        val wire = read(
            client,
            "v1/antigravity/models",
            mapOf("hostId" to client.id, "target" to CodexCommandCodec.target(target).toString()),
        )
        return withContext(Dispatchers.Default) {
            val directory = JSONObject(wire)
            val models = CodexCommandCodec.models(directory)
            val groups = directory.optJSONArray("effortModels") ?: return@withContext models
            models + CodexCommandCodec.models(JSONObject().put("models", groups))
        }
    }
    override suspend fun antigravityEvents(client: MobileClient, conversationId: String, after: String?): AntigravityDesktopEventBatch {
        val query = buildMap {
            put("hostId", client.id)
            put("conversationId", conversationId)
            after?.takeIf { it.isNotEmpty() }?.let { put("after", it) }
        }
        val wire = read(client, "v1/antigravity/events", query)
        return withContext(Dispatchers.Default) {
            AntigravityDesktopEventBatch.decode(JSONObject(wire), client.id)
        }
    }
    private fun <T> decode(block: ()->T): T = try { block() } catch(_: OutOfMemoryError) {
        throw HostReadError("手机内存不足，未能读取完整历史；原缓存和草稿已保留")
    }
}

internal fun sameScope(a: TargetScope?, b: TargetScope?): Boolean = com.agenthub.core.RuntimeIdentity.matches(a, b)

internal fun nativeReaderId(value: String): String = if(value.matches(Regex("[a-f0-9]{64}"))) value else java.security.MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
