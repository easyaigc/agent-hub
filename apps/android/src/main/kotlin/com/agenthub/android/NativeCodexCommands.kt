package com.agenthub.android

import com.agenthub.core.TargetScope
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class CodexCommandError(message: String, val status: Int? = null, cause: Throwable? = null,val appOwnedCopy: Boolean=false): Exception(message,cause)

/** Single-attempt HTTP transport. Recovery and durable intent belong to the session, never here. */
class NativeCodexCommands(private val token: (String)->String): CodexCommands, AntigravityWriteTransport {
    companion object { private val executor=Executors.newFixedThreadPool(4) }
    private suspend fun request(client: MobileClient, path: String, query: Map<String,String> = emptyMap(),
        body: JSONObject? = null, definition: String? = null, bytes: ByteArray? = null, mediaType: String? = null): JSONObject =
        exchange(client,path,query,body,definition,bytes,mediaType) { input,active -> JSONObject(NativeWireReader.read(input,if(path.startsWith("v1/uploads")) 1024*1024 else if(path=="v1/usage") 262144 else if(path=="v1/threads/read") 32*1024 else if(path.startsWith("v1/voice/")) 2*1024*1024 else if(path in RESOURCE_QUERYLESS_ROUTES) 1024*1024 else 64*1024*1024,active)) }
    private suspend fun <T> exchange(client: MobileClient, path: String, query: Map<String,String> = emptyMap(),
        body: JSONObject? = null, definition: String? = null, bytes: ByteArray? = null, mediaType: String? = null,transfer: ComputerFileUpload? = null,progress: (Long)->Unit = {},decode: (java.io.InputStream,()->Boolean)->T): T {
        require(!client.isDemo && client.id.isNotBlank() && client.scope?.hostId==client.id) { "未绑定真实电脑目标" }
        require(path in ROUTES) { "未知电脑操作" }
        require(transfer==null || path=="v1/file-transfers/content"&&body==null&&bytes==null&&query==mapOf("id" to transfer.file.id)&&transfer.file.hostId==client.id)
        val post=body!=null || bytes!=null || transfer!=null
        require(!post || path in POST_ROUTES) { "此接口仅可读取" }
        if(body!=null) {
            require(body.getString("hostId")==client.id) { "操作电脑身份不匹配" }
            require(definition!=null)
            if(path=="v1/uploads") {require(definition=="nativeUploadManifest");NativeUploadManifest.decode(body)}
            else if(path=="v1/file-transfers") {require(definition=="computerFileManifest");ComputerFileCodec.manifest(body)}
            else if(path=="v1/threads/read" || path=="v1/antigravity/read") { require(definition=="phoneReadRequest");NativeThreadReadingWire.validateRequest(body) }
            else if(path=="v1/antigravity" && body.optInt("version") in setOf(2,3)) validateAntigravityV2OrV3(body)
            else if(path=="v1/antigravity/threads") validateAntigravityThreadCreation(body)
            else if(path in setOf("v1/antigravity/stop","v1/antigravity/queue/cancel","v1/antigravity/queue/execute")) validateAntigravityQueueOrStop(path,body)
            else if(path=="v1/antigravity/approvals") {
                require(definition=="antigravityApproval" && body.getInt("version")==1)
                require(sameScope(HostReadCodec.target(body.getJSONObject("target")),client.scope) && client.scope?.agentId=="antigravity")
                for (key in listOf("threadId","turnId","approvalId","operationId")) {
                    val id=body.getString(key)
                    require(java.util.UUID.fromString(id).toString()==id)
                }
                require(body.getString("decision") in setOf("","approve","deny") && body.get("answers") is JSONObject)
            }
            else if(path=="v1/antigravity/actions") { require(definition=="chatActionRequest");require(com.agenthub.core.ChatManagementRules.validIntent(body.toString())) { "Antigravity 聊天操作格式无效" } }
            else CodexCommandCodec.validate(body,definition)
        }
        val isAntigravityTarget = client.scope?.agentId == "antigravity"
        val omitTargetQuery =
            (!isAntigravityTarget && (path in setOf("v1/file-transfers","v1/file-transfers/content") || path.startsWith("v1/voice/"))) ||
                (!post && path in RESOURCE_QUERYLESS_ROUTES) ||
                path == "v1/antigravity" ||
                (post && path in setOf("v1/antigravity/approvals","v1/antigravity/threads","v1/antigravity/actions","v1/antigravity/read","v1/antigravity/stop","v1/antigravity/queue/cancel","v1/antigravity/queue/execute"))
        val parameters=if(path=="v1/usage")query else mapOf("hostId" to client.id)+query+if(omitTargetQuery || "target" in query) emptyMap() else mapOf("target" to CodexCommandCodec.target(client.scope!!).toString())
        if (RelayTransportManager.shouldUseRelay(client)) {
            val reqHeaders = mutableMapOf(
                "Accept" to if (!post && (path == "v1/attachments" || path == "v1/antigravity/attachments")) "application/octet-stream" else "application/json",
                "X-Agent-Hub-Approvals" to "mcp-v1",
            )
            val payloadBytes: ByteArray? = if (post) {
                if (transfer != null) {
                    val out = java.io.ByteArrayOutputStream()
                    transfer.copyTo(out, { true }, progress)
                    reqHeaders["Content-Type"] = transfer.file.mediaType
                    reqHeaders["X-Content-SHA256"] = transfer.file.sha256
                    out.toByteArray()
                } else {
                    val content = bytes ?: body!!.toString().toByteArray(Charsets.UTF_8)
                    reqHeaders["Content-Type"] = mediaType ?: "application/json; charset=utf-8"
                    if (bytes != null) reqHeaders["X-Content-SHA256"] = hash(bytes)
                    content
                }
            } else null
            val res = try {
                RelayTransportManager.executeHttp(
                    client = client,
                    deviceToken = token(client.id),
                    method = if (post) "POST" else "GET",
                    path = path,
                    query = parameters,
                    headers = reqHeaders,
                    body = payloadBytes,
                    timeoutMs = 35_000L,
                )
            } catch (failure: Exception) {
                throw if (!post && path in RESOURCE_READ_ROUTES) CodexCommandError("读取电脑资源失败，请重试。", cause = failure, appOwnedCopy = true)
                else CodexCommandError("电脑操作未确认，请查询原操作记录", cause = failure)
            }
            if (res.statusCode != 200) {
                val detail = runCatching { JSONObject(res.bodyText).optional("error") }.getOrNull()
                throw CodexCommandError(detail ?: "电脑请求失败（${res.statusCode}）", res.statusCode, appOwnedCopy = detail == null)
            }
            return java.io.ByteArrayInputStream(res.body).use { input -> decode(input) { true } }
        }
        val base=NativeHostReads.baseAddress(client.endpoint ?: throw CodexCommandError("尚未配置电脑地址")).toString().trimEnd('/')
        val encoded=parameters.entries.joinToString("&") { (k,v)->URLEncoder.encode(k,"UTF-8")+"="+URLEncoder.encode(v,"UTF-8") }
        val url=URI("$base/$path?$encoded").toURL()
        return suspendCancellableCoroutine { continuation ->
            val active=AtomicReference<HttpURLConnection?>()
            val future=NativeMigrationIoWork.submit(executor,continuation.context) {
                var connection: HttpURLConnection?=null
                try {
                    if(!continuation.isActive) return@submit
                    connection=url.openConnection() as HttpURLConnection; active.set(connection)
                    if(!continuation.isActive) return@submit
                    client.codexDirect?.let { paired ->
                        val endpoint=CodexEndpoints.local(client.endpoint!!)
                        require(connection is javax.net.ssl.HttpsURLConnection) { "地址不属于已配对电脑" }
                        PairedCodexTLS.configure(connection as javax.net.ssl.HttpsURLConnection,endpoint,paired)
                    }
                    connection.instanceFollowRedirects=false; connection.useCaches=false
                    connection.connectTimeout=10_000; connection.readTimeout=35_000
                    connection.requestMethod=if(post) "POST" else "GET"
                    connection.setRequestProperty("Accept",if(!post && (path=="v1/attachments" || path=="v1/antigravity/attachments")) "application/octet-stream" else "application/json")
                    connection.setRequestProperty("X-Agent-Hub-Approvals","mcp-v1")
                    token(client.id).takeIf { it.isNotEmpty() }?.let { connection.setRequestProperty("Authorization","Bearer $it") }
                    if(post) {
                        val content=if(transfer==null)bytes ?: body!!.toString().toByteArray(Charsets.UTF_8) else null
                        connection.doOutput=true; connection.setFixedLengthStreamingMode(transfer?.file?.sizeBytes ?: content!!.size.toLong())
                        connection.setRequestProperty("Content-Type",transfer?.file?.mediaType ?: mediaType ?: "application/json; charset=utf-8")
                        if(bytes!=null) connection.setRequestProperty("X-Content-SHA256",hash(bytes))
                        transfer?.let {connection.setRequestProperty("X-Content-SHA256",it.file.sha256)}
                        connection.outputStream.use { output ->
                            if(transfer!=null)transfer.copyTo(output,{continuation.isActive},progress)
                            else {val payload=requireNotNull(content);var offset=0
                            while(offset<payload.size) {
                                if(!continuation.isActive) return@submit
                                val size=minOf(16_384,payload.size-offset); output.write(payload,offset,size); offset+=size
                            }}
                        }
                    }
                    val status=connection.responseCode
                    if(status!=200) {
                        val detail=try { connection.errorStream?.use { input ->
                            val buffer=ByteArray(8192); val n=input.read(buffer)
                            if(n>0) JSONObject(String(buffer,0,n,Charsets.UTF_8)).optional("error") else null
                        } } catch(_: Exception) { null }
                        throw CodexCommandError(detail ?: "电脑请求失败（$status）",status,appOwnedCopy=detail==null)
                    }
                    val value=connection.inputStream.use { input -> decode(input) { continuation.isActive } }
                    if(continuation.isActive) continuation.resume(value)
                } catch(failure: Exception) {
                    if(continuation.isActive) continuation.resumeWithException(if(failure is CodexCommandError) failure else if(!post&&path in RESOURCE_READ_ROUTES) CodexCommandError("读取电脑资源失败，请重试。",cause=failure,appOwnedCopy=true) else CodexCommandError("电脑操作未确认，请查询原操作记录",cause=failure))
                } catch(failure: OutOfMemoryError) {
                    if(continuation.isActive) continuation.resumeWithException(if(!post&&path in RESOURCE_READ_ROUTES) CodexCommandError("读取电脑资源失败，请重试。",appOwnedCopy=true) else CodexCommandError("手机内存不足，电脑操作结果未确认；请查询原操作记录"))
                } finally { active.getAndSet(null)?.disconnect(); connection?.disconnect() }
            }
            continuation.invokeOnCancellation { NativeMigrationIoWork.cancelHttp(continuation.context,active,future) }
        }
    }
    private suspend fun computerFileRequest(client: MobileClient,query: Map<String,String> = emptyMap(),body: JSONObject? = null,
        source: ComputerFileUpload? = null,progress: (Long)->Unit = {}): JSONObject =
        exchange(client,if(source==null)"v1/file-transfers" else "v1/file-transfers/content",query,body,
            if(body==null)null else "computerFileManifest",transfer=source,progress=progress) {input,active->
            StrictMigrationJson.parse(NativeWireReader.read(input,1024*1024,active).toByteArray(Charsets.UTF_8))
        }
    override suspend fun computerFiles(client: MobileClient)=ComputerFileCodec.catalog(computerFileRequest(client),client.id)
    override suspend fun prepareComputerFile(client: MobileClient,file: ComputerFileManifest): ComputerFileReceipt {
        require(file.hostId==client.id);ComputerFileCodec.manifest(file.json())
        return ComputerFileCodec.receipt(computerFileRequest(client,body=file.json()),client.id).also {it.validate(file)}
    }
    override suspend fun computerFile(client: MobileClient,id: String): ComputerFileReceipt {
        ComputerFileCodec.uuid(id)
        return ComputerFileCodec.receipt(computerFileRequest(client,mapOf("id" to id)),client.id).also {require(it.file.id==id)}
    }
    override suspend fun uploadComputerFile(client: MobileClient,source: ComputerFileUpload,progress: (Long)->Unit): ComputerFileReceipt {
        require(source.file.hostId==client.id);ComputerFileCodec.manifest(source.file.json())
        return ComputerFileCodec.receipt(computerFileRequest(client,mapOf("id" to source.file.id),source=source,progress=progress),client.id)
            .also {it.validate(source.file);require(it.phase=="completed")}
    }
    override suspend fun acknowledgeRead(client: MobileClient,request: NativePendingRead): JSONObject {
        require(sameScope(client.scope,request.target) && client.id==request.target.hostId &&
            client.readerId?.let(::nativeReaderId)==request.readerId)
        return NativeThreadReadingWire.acknowledgement(request,this.request(client,"v1/threads/read",body=NativeThreadReadingWire.request(request),definition="phoneReadRequest"))
    }
    override suspend fun archiveWorkspace(client: MobileClient,request: WorkspaceArchiveRequest): WorkspaceArchiveReceipt {
        require(request.hostId==client.id&&sameScope(request.target,client.scope))
        return WorkspaceArchiveCodec.receipt(this.request(client,"v1/workspace-management",body=request.body(),definition="workspaceManagementRequest"))
    }
    override suspend fun workspaceArchiveStatus(client: MobileClient,request: WorkspaceArchiveRequest): WorkspaceArchiveReceipt {
        require(request.hostId==client.id&&sameScope(request.target,client.scope))
        return WorkspaceArchiveCodec.receipt(this.request(client,"v1/workspace-management",mapOf("id" to request.operationId)))
    }
    override suspend fun chatAction(client: MobileClient,request: ChatActionRequest): ChatActionReceipt {
        require(request.hostId==client.id&&sameScope(request.target,client.scope)) { "聊天操作目标不匹配" }
        return ChatActionCodec.receipt(request(client,"v1/threads/actions",body=request.body(),definition="chatActionRequest"))
    }
    override suspend fun chatActionStatus(client: MobileClient,threadId: String,operationId: String): ChatActionReceipt =
        ChatActionCodec.receipt(request(client,"v1/threads/actions",mapOf("threadId" to threadId,"id" to operationId)))
    private fun scoped(client: MobileClient,threadId: String) = JSONObject().put("hostId",client.id).put("threadId",threadId).also { require(threadId.isNotBlank()) }
    override suspend fun voiceReadiness(client: MobileClient)=VoiceCodec.readiness(request(client,"v1/voice/readiness")).also { require(it.hostId==client.id) }
    override suspend fun voiceStatus(client: MobileClient,request: VoiceManifest): VoiceReceipt {
        require(request.hostId==client.id)
        return VoiceCodec.receipt(this.request(client,"v1/voice/transcriptions",mapOf("id" to request.operationId)),request)
    }
    override suspend fun prepareVoice(client: MobileClient,request: VoiceManifest)=VoiceCodec.receipt(this.request(client,"v1/voice/transcriptions",body=request.json(),definition="voiceManifest"),request)
    override suspend fun uploadVoice(client: MobileClient,request: VoiceManifest,bytes: ByteArray): VoiceReceipt {
        require(request.hostId==client.id);request.verify(bytes)
        return VoiceCodec.receipt(this.request(client,"v1/voice/transcriptions/audio",mapOf("id" to request.operationId),bytes=bytes,mediaType="audio/wav"),request)
    }
    private fun operation(client: MobileClient,id: String) = JSONObject().put("hostId",client.id).put("clientOperationId",id).also { require(id.isNotBlank()) }
    private fun verify(client: MobileClient,value: DeliveryReceipt,thread: String,id: String): DeliveryReceipt {
        require(value.hostId==client.id && value.threadId==thread && value.operationId==id) { "消息回执目标不匹配" }; return value
    }
    private fun verify(client: MobileClient,value: DesktopCreation,id: String): DesktopCreation {
        require(value.hostId==client.id && value.operationId==id) { "新建回执目标不匹配" }
        value.thread?.let { require(it.hostId==client.id && it.id==value.threadId && it.projectId==value.projectId) { "新建聊天身份不匹配" } }
        require(value.phase!="confirmed" || value.thread!=null) { "新建确认缺少准确聊天" }; return value
    }
    override suspend fun forkOptions(client: MobileClient,threadId: String)=ThreadForkCodec.options(request(client,"v1/threads/fork-options",mapOf("threadId" to threadId))).also {
        require(it.hostId==client.id && it.threadId==threadId) { "分支选项目标不匹配" }
    }
    override suspend fun forkThread(client: MobileClient,request: ThreadForkRequest): ThreadForkOperation {
        require(request.hostId==client.id)
        return ThreadForkCodec.operation(this.request(client,"v1/threads/fork",body=request.body(),definition="threadForkRequest")).also {
            require(it.request==request) { "分支回执原意图不匹配" }
        }
    }
    override suspend fun forkStatus(client: MobileClient,threadId: String,operationId: String)=ThreadForkCodec.operation(request(client,"v1/threads/fork",mapOf("threadId" to threadId,"id" to operationId))).also {
        require(it.request.hostId==client.id && it.request.threadId==threadId && it.request.operationId==operationId) { "分支回执目标不匹配" }
    }
    override suspend fun usage(client: MobileClient)=request(client,"v1/usage",mapOf("target" to usageTarget(client).toString())).toString()
    internal suspend fun antigravityDesktop(client: MobileClient, operationId: String? = null): AntigravityDesktopSnapshot =
        AntigravityDesktopSnapshot.decode(request(client, "v1/antigravity",
            operationId?.let { mapOf("operationId" to it.lowercase()) }.orEmpty()), client.id)

    override suspend fun antigravitySend(client: MobileClient, send: AntigravityDesktopSend): AntigravityDesktopReceipt {
        val body = send.payload(client.id)
        return AntigravityDesktopReceipt.decode(
            request(client, "v1/antigravity", body = body, definition = "antigravityMessage"),
            expectedConversationId = send.conversationId,
        )
    }

    override suspend fun antigravityAnswer(
        client: MobileClient, threadId: String, turnId: String, approvalId: String,
        decision: String, answers: Map<String, List<String>>,
    ) {
        val target = requireNotNull(client.scope)
        val path = "v1/antigravity/approvals"
        val operationId = java.util.UUID.randomUUID().toString()
        val body = JSONObject().put("version", 1).put("hostId", client.id)
            .put("target", CodexCommandCodec.target(target)).put("threadId", threadId)
            .put("turnId", turnId).put("approvalId", approvalId).put("operationId", operationId)
            .put("decision", decision).put("answers", JSONObject(answers))
        suspend fun status() = request(client, path, mapOf("threadId" to threadId, "operationId" to operationId))
        fun checked(receipt: JSONObject): JSONObject {
            require(receipt.getInt("version") == 1 && sameScope(HostReadCodec.target(receipt.getJSONObject("target")), target) &&
                receipt.getString("threadId") == threadId && receipt.getString("turnId") == turnId &&
                receipt.getString("approvalId") == approvalId && receipt.getString("operationId") == operationId) { "审批回执目标不匹配" }
            return receipt
        }
        var receipt = checked(try {
            request(client, path, body = body, definition = "antigravityApproval")
        } catch (failure: CodexCommandError) {
            if (failure.status != null) throw failure
            try { status() } catch (_: CodexCommandError) { throw failure }
        })
        if (receipt.getString("phase") == "pending") {
            kotlinx.coroutines.delay(600)
            receipt = checked(status())
        }
        require(receipt.getString("phase") == "confirmed" && receipt.opt("ok") == true) { "回复未确认，请刷新请求" }
    }

    override suspend fun antigravityStop(
        client: MobileClient,
        target: TargetScope,
        threadId: String,
        turnId: String,
    ) {
        val body = JSONObject()
            .put("hostId", client.id)
            .put("target", CodexCommandCodec.target(target))
            .put("threadId", threadId)
            .put("turnId", turnId)
        val res = request(client.copy(scope = target), "v1/antigravity/stop", body = body, definition = "antigravityStop")
        require(res.optBoolean("ok", false)) { "停止未确认，请刷新任务状态" }
    }

    override suspend fun antigravityCancelQueue(
        client: MobileClient,
        target: TargetScope,
        threadId: String,
        operationId: String,
    ) {
        val body = JSONObject()
            .put("hostId", client.id)
            .put("target", CodexCommandCodec.target(target))
            .put("threadId", threadId)
            .put("clientMessageId", operationId.lowercase())
        val res = request(client.copy(scope = target), "v1/antigravity/queue/cancel", body = body, definition = "antigravityCancelQueue")
        require(res.optBoolean("ok", false)) { "队列取消未确认，请刷新任务状态" }
    }

    override suspend fun antigravityExecuteQueue(
        client: MobileClient,
        target: TargetScope,
        threadId: String,
        operationId: String,
        expectedTurnId: String?,
    ) {
        val body = JSONObject()
            .put("hostId", client.id)
            .put("target", CodexCommandCodec.target(target))
            .put("threadId", threadId)
            .put("clientMessageId", operationId.lowercase())
            .apply { expectedTurnId?.takeIf { it.isNotBlank() }?.let { put("expectedTurnId", it) } }
        val res = request(client.copy(scope = target), "v1/antigravity/queue/execute", body = body, definition = "antigravityExecuteQueue")
        require(res.optBoolean("ok", false)) { "队列立即执行未确认，请刷新任务状态" }
    }

    internal suspend fun antigravitySend(client: MobileClient, snapshot: AntigravityDesktopSnapshot,
        id: String, text: String): AntigravityDesktopReceipt {
        val convId = checkNotNull(snapshot.conversationId) { "Antigravity 会话 ID 缺失" }
        return antigravitySend(client, AntigravityDesktopSend(id, snapshot.target, snapshot.mode, convId, text))
    }

    override suspend fun antigravityCreateThread(
        client: MobileClient,
        target: TargetScope,
        projectId: String?,
        operationId: String,
    ): JSONObject {
        val body = JSONObject()
            .put("hostId", client.id)
            .put("target", CodexCommandCodec.target(target))
            .put("projectId", projectId ?: JSONObject.NULL)
            .put("clientOperationId", operationId)
        return request(client.copy(scope = target), "v1/antigravity/threads", body = body, definition = "antigravityCreateThread")
    }

    override suspend fun antigravityCreatedThread(
        client: MobileClient,
        target: TargetScope,
        operationId: String,
    ): JSONObject = request(
        client.copy(scope = target),
        "v1/antigravity/threads",
        mapOf("id" to operationId, "target" to CodexCommandCodec.target(target).toString()),
    )

    override suspend fun antigravityChatAction(client: MobileClient, request: ChatActionRequest): ChatActionReceipt {
        require(request.hostId == client.id && sameScope(request.target, client.scope)) { "聊天操作目标不匹配" }
        return ChatActionCodec.receipt(
            request(client, "v1/antigravity/actions", body = request.body(), definition = "chatActionRequest"),
        )
    }

    override suspend fun antigravityChatActionStatus(
        client: MobileClient,
        target: TargetScope,
        threadId: String,
        operationId: String,
    ): ChatActionReceipt = ChatActionCodec.receipt(
        request(
            client.copy(scope = target),
            "v1/antigravity/actions",
            mapOf("threadId" to threadId, "id" to operationId, "target" to CodexCommandCodec.target(target).toString()),
        ),
    )

    override suspend fun antigravityAcknowledgeRead(client: MobileClient, request: NativePendingRead): JSONObject {
        require(
            sameScope(client.scope, request.target) &&
                client.id == request.target.hostId &&
                client.readerId?.let(::nativeReaderId) == request.readerId,
        )
        return NativeThreadReadingWire.acknowledgement(
            request,
            this.request(client, "v1/antigravity/read", body = NativeThreadReadingWire.request(request), definition = "phoneReadRequest"),
        )
    }

    override suspend fun antigravityUploadAttachment(
        client: MobileClient,
        target: TargetScope,
        threadId: String,
        file: CreationFile,
        bytes: ByteArray,
    ): MobileFile {
        bytes(file, bytes)
        val scoped = client.copy(scope = target)
        val v = CodexCommandCodec.validate(
            request(
                scoped,
                "v1/antigravity/attachments",
                mapOf("threadId" to threadId, "name" to file.name, "target" to CodexCommandCodec.target(target).toString()),
                bytes = bytes,
                mediaType = file.mediaType,
            ),
            "attachment",
        )
        require(
            v.getString("hostId") == client.id &&
                v.getString("threadId") == threadId &&
                v.getString("sha256") == file.sha256 &&
                v.getLong("sizeBytes") == file.sizeBytes &&
                v.getString("name") == file.name,
        ) { "附件回执不匹配" }
        return MobileFile(v.getString("id"), v.getString("name"), v.getString("mediaType"), v.getLong("sizeBytes"), client.id, threadId, v.getString("sha256"))
    }

    override suspend fun antigravityResolveMessageFile(
        client: MobileClient,
        target: TargetScope,
        threadId: String,
        messageId: String,
        reference: String,
    ): MobileFile {
        require(threadId.isNotEmpty() && messageId.isNotEmpty() && reference.isNotEmpty())
        val scoped = client.copy(scope = target)
        return CodexResources.fromMessage(
            scoped,
            threadId,
            messageId,
            reference,
            request(
                scoped,
                "v1/antigravity/attachments/resolve-link",
                mapOf("threadId" to threadId, "messageId" to messageId, "reference" to reference, "target" to CodexCommandCodec.target(target).toString()),
            ),
            expectedAgentId = "antigravity",
        )
    }

    override suspend fun antigravityResolveDocumentFile(
        client: MobileClient,
        target: TargetScope,
        file: MobileFile,
        reference: String,
        sourceSha256: String,
    ): MobileFile {
        val scoped = client.copy(scope = target)
        CodexResources.validate(scoped, file, expectedAgentId = "antigravity")
        val value = request(
            scoped,
            "v1/antigravity/attachments/resolve-document-link",
            mapOf(
                "threadId" to file.threadId,
                "sourceAttachmentId" to file.id,
                "reference" to reference,
                "sourceSha256" to sourceSha256,
                "target" to CodexCommandCodec.target(target).toString(),
            ),
        )
        return CodexResources.fromDocument(scoped, file, reference, sourceSha256, value, expectedAgentId = "antigravity")
    }

    override suspend fun antigravityDownloadResource(
        client: MobileClient,
        target: TargetScope,
        file: MobileFile,
        cache: java.io.File,
        progress: ResourceDownloadProgressHandler?,
    ): ResourceDownloadSnapshot {
        val scoped = client.copy(scope = target)
        val targetParam = CodexCommandCodec.target(target).toString()
        return CodexResources.downloadSnapshot(
            scoped,
            file,
            cache,
            progress,
            resolve = {
                try {
                    CodexResources.current(
                        scoped,
                        file,
                        request(
                            scoped,
                            "v1/antigravity/attachments/resolve",
                            mapOf("threadId" to file.threadId, "id" to file.id, "target" to targetParam),
                        ),
                        expectedAgentId = "antigravity",
                    )
                } catch (error: CodexCommandError) {
                    if (error.status == 404) null else throw error
                }
            },
            fetch = { current, destination ->
                exchange(
                    scoped,
                    "v1/antigravity/attachments",
                    mapOf("threadId" to current.threadId, "id" to current.id, "target" to targetParam),
                ) { input, active ->
                    CodexResources.write(input, active, current, destination, progress)
                }
            },
            expectedAgentId = "antigravity",
        )
    }

    override suspend fun antigravityVoiceReadiness(client: MobileClient, target: TargetScope): VoiceReadiness {
        val scoped = client.copy(scope = target)
        val raw = request(scoped, "v1/voice/readiness", mapOf("target" to CodexCommandCodec.target(target).toString()))
        require(
            raw.optInt("version") == 1 &&
                raw.optString("providerId") == "antigravity-native" &&
                sameScope(HostReadCodec.target(raw.getJSONObject("target")), target),
        ) { "Antigravity 语音转写目标不匹配" }
        return VoiceCodec.readiness(raw.getJSONObject("readiness")).also { require(it.hostId == client.id) }
    }

    override suspend fun antigravityVoiceStatus(client: MobileClient, target: TargetScope, request: VoiceManifest): VoiceReceipt {
        require(request.hostId == client.id)
        val scoped = client.copy(scope = target)
        val raw = this.request(
            scoped,
            "v1/voice/transcriptions",
            mapOf("id" to request.operationId, "target" to CodexCommandCodec.target(target).toString()),
        )
        require(
            raw.optInt("version") == 1 &&
                raw.optString("providerId") == "antigravity-native" &&
                sameScope(HostReadCodec.target(raw.getJSONObject("target")), target),
        ) { "Antigravity 语音转写回执目标不匹配" }
        return VoiceCodec.receipt(raw.getJSONObject("receipt"), request)
    }

    override suspend fun antigravityPrepareVoice(client: MobileClient, target: TargetScope, request: VoiceManifest): VoiceReceipt {
        val scoped = client.copy(scope = target)
        val raw = this.request(
            scoped,
            "v1/voice/transcriptions",
            mapOf("target" to CodexCommandCodec.target(target).toString()),
            body = request.json(),
            definition = "voiceManifest",
        )
        require(
            raw.optInt("version") == 1 &&
                raw.optString("providerId") == "antigravity-native" &&
                sameScope(HostReadCodec.target(raw.getJSONObject("target")), target),
        ) { "Antigravity 语音转写准备目标不匹配" }
        return VoiceCodec.receipt(raw.getJSONObject("receipt"), request)
    }

    override suspend fun antigravityUploadVoice(
        client: MobileClient,
        target: TargetScope,
        request: VoiceManifest,
        bytes: ByteArray,
    ): VoiceReceipt {
        require(request.hostId == client.id)
        request.verify(bytes)
        val scoped = client.copy(scope = target)
        val raw = this.request(
            scoped,
            "v1/voice/transcriptions/audio",
            mapOf("id" to request.operationId, "target" to CodexCommandCodec.target(target).toString()),
            bytes = bytes,
            mediaType = "audio/wav",
        )
        require(
            raw.optInt("version") == 1 &&
                raw.optString("providerId") == "antigravity-native" &&
                sameScope(HostReadCodec.target(raw.getJSONObject("target")), target),
        ) { "Antigravity 语音转写上传目标不匹配" }
        return VoiceCodec.receipt(raw.getJSONObject("receipt"), request)
    }

    override suspend fun antigravityComputerFiles(client: MobileClient, target: TargetScope) =
        computerFiles(client.copy(scope = target))

    override suspend fun antigravityPrepareComputerFile(client: MobileClient, target: TargetScope, file: ComputerFileManifest) =
        prepareComputerFile(client.copy(scope = target), file)

    override suspend fun antigravityComputerFile(client: MobileClient, target: TargetScope, id: String) =
        computerFile(client.copy(scope = target), id)

    override suspend fun antigravityUploadComputerFile(client: MobileClient, target: TargetScope, source: ComputerFileUpload, progress: (Long) -> Unit) =
        uploadComputerFile(client.copy(scope = target), source, progress)

    override suspend fun antigravityUploadCapability(client: MobileClient, target: TargetScope, manifest: NativeUploadManifest) =
        uploadCapability(client.copy(scope = target), manifest)

    override suspend fun antigravityUploadRequest(
        client: MobileClient,
        target: TargetScope,
        manifest: NativeUploadManifest,
        action: NativeUploadAction,
        offset: Long,
        bytes: ByteArray?,
    ) = uploadRequest(client.copy(scope = target), manifest, action, offset, bytes)

    override suspend fun models(client: MobileClient) = CodexCommandCodec.models(request(client,"v1/models"))
    override suspend fun events(client: MobileClient,threadId: String,epoch: String,cursor: Long): EventBatch {
        require(threadId.isNotBlank() && cursor in 0..9007199254740991L)
        val batch=exchange(client,"v1/events",mapOf("threadId" to threadId,"window" to "latest-v1","epoch" to epoch,"after" to cursor.toString())+(client.readerId?.let { mapOf("readerId" to nativeReaderId(it)) } ?: emptyMap()),decode=NativeHistoryWire::events)
        require(batch.hostId==client.id && batch.snapshots.all { it.threadId==threadId && (!client.requiresReadTarget || it.scope!=null) && (it.scope==null || sameScope(it.scope,client.scope)) }) { "事件运行时或聊天身份不匹配" }
        return batch
    }
    override suspend fun send(client: MobileClient,intent: ReplyIntent): DeliveryReceipt {
        require(intent.hostId==client.id)
        return verify(client,CodexCommandCodec.receipt(request(client,"v1/replies",body=intent.body(),definition="replyRequest")),intent.threadId,intent.operationId)
    }
    override suspend fun receipt(client: MobileClient,threadId: String,operationId: String) = verify(client,
        CodexCommandCodec.receipt(request(client,"v1/receipts",mapOf("id" to operationId,"threadId" to threadId))),threadId,operationId)
    override suspend fun replyDeliveryStatus(client: MobileClient,threadId: String,operationId: String): JSONObject {
        require(threadId.isNotBlank() && operationId.isNotBlank())
        return CodexCommandCodec.validate(request(client,"v1/replies/status",mapOf("id" to operationId,"threadId" to threadId)),"replyInspection").also {
            require(it.getString("hostId")==client.id && it.getString("threadId")==threadId && it.getString("clientMessageId")==operationId) { "原消息检查目标不匹配" }
            require(CodexCommandCodec.target(HostReadCodec.target(it.getJSONObject("target"))!!).toString()==CodexCommandCodec.target(client.scope!!).toString()) { "原消息检查运行目标不匹配" }
        }
    }
    override suspend fun createThread(client: MobileClient,projectId: String?,operationId: String): MobileThread {
        val json=request(client,"v1/threads",body=operation(client,operationId).put("projectId",projectId ?: JSONObject.NULL),definition="createThreadRequest")
        val thread=HostReadCodec.thread(CodexCommandCodec.validate(json,"thread"))
        require(thread.hostId==client.id && thread.projectId==projectId) { "新建聊天归属不匹配" }; return thread
    }
    override suspend fun prepareCreation(client: MobileClient,intent: CreationIntent): DesktopCreation {
        require(intent.hostId==client.id)
        val value=verify(client,CodexCommandCodec.creation(request(client,"v1/desktop/creations",body=intent.body(),definition="creationRequest")),intent.operationId)
        require(value.projectId==intent.projectId && value.uploaded.all { id->intent.files.any { it.id==id } }) { "新建意图不匹配" }; return value
    }
    override suspend fun creation(client: MobileClient,operationId: String,inspectOnly: Boolean) = verify(client,
        CodexCommandCodec.creation(request(client,if(inspectOnly) "v1/desktop/creation-receipts" else "v1/desktop/creations",mapOf("id" to operationId))),operationId)
    override suspend fun submitCreation(client: MobileClient,operationId: String) = verify(client,
        CodexCommandCodec.creation(request(client,"v1/desktop/creations/submit",body=operation(client,operationId),definition="submitCreationRequest")),operationId)
    override suspend fun detachCreation(client: MobileClient,operationId: String) = verify(client,
        CodexCommandCodec.creation(request(client,"v1/desktop/creations/detach",body=operation(client,operationId).put("acknowledgeUncertain",true),definition="detachCreationRequest")),operationId)
    override suspend fun open(client: MobileClient,threadId: String,operationId: String,queryOnly: Boolean): DesktopOpen {
        val value=CodexCommandCodec.open(if(queryOnly) request(client,"v1/desktop/open-status",mapOf("threadId" to threadId,"id" to operationId))
            else request(client,"v1/desktop/open",body=scoped(client,threadId).put("clientOperationId",operationId),definition="openRequest"))
        require(value.hostId==client.id && value.threadId==threadId && value.operationId==operationId) { "打开回执目标不匹配" }; return value
    }
    private suspend fun command(client: MobileClient,path: String,body: JSONObject,definition: String) {
        require(CodexCommandCodec.validate(request(client,path,body=body,definition=definition),"commandResult").getBoolean("ok")) { "电脑没有完成此操作" }
    }
    override suspend fun stop(client: MobileClient,threadId: String,turnId: String) = command(client,"v1/stop",scoped(client,threadId).put("turnId",turnId),"stopRequest")
    override suspend fun executeQueue(client: MobileClient,threadId: String,operationId: String,expectedTurnId: String?) {
        require(threadId.isNotBlank() && operationId.isNotBlank() && (expectedTurnId==null || expectedTurnId.isNotBlank()))
        command(client,"v1/queue/execute",scoped(client,threadId).put("clientMessageId",operationId)
            .apply { expectedTurnId?.let { put("expectedTurnId",it) } },"executeQueueRequest")
    }
    override suspend fun cancelQueue(client: MobileClient,threadId: String,operationId: String) = command(client,"v1/queue/cancel",scoped(client,threadId).put("clientMessageId",operationId),"cancelQueueRequest")
    override suspend fun answer(client: MobileClient,threadId: String,turnId: String,approvalId: String,decision: String,answers: Map<String,List<String>>) = command(client,"v1/approvals",
        scoped(client,threadId).put("turnId",turnId).put("approvalId",approvalId).put("decision",decision).put("answers",JSONObject(answers.mapValues { JSONArray(it.value) })),"approvalRequest")
    private fun bytes(file: CreationFile,bytes: ByteArray) {
        CodexCommandCodec.validate(file.body(),"creationFile"); require(bytes.size.toLong()==file.sizeBytes && hash(bytes)==file.sha256) { "附件内容已改变，未上传" }
    }
    override suspend fun uploadCapability(client:MobileClient,manifest:NativeUploadManifest):NativeUploadCapability? {
        require(manifest.file.hostId==client.id)
        // Keep the original attachment contract (including empty/legacy file names).
        // This is local input representability, not treating auth/schema/network errors as404.
        if(manifest.purpose!="file-transfer"&&runCatching {ComputerFileCodec.manifest(manifest.file.json())}.isFailure)return null
        return try {
            val v=request(client,"v1/uploads/capabilities")
            require(v.keys().asSequence().toSet()==setOf("version","target","maxChunkBytes")&&v.get("version")==1)
            require(com.agenthub.core.RuntimeIdentity.matches(requireNotNull(client.scope),checkNotNull(HostReadCodec.target(v.getJSONObject("target")))))
            val n=uploadLong(v.get("maxChunkBytes"));require(n in 1..1024*1024)
            // F59's original prepared/unknown ledger has no remote-cancel terminal yet.
            // Keep its existing local-stop contract rather than claim both journals were cancelled.
            NativeUploadCapability(n.toInt(),manifest.purpose!="file-transfer","codex-upload-v1")
        } catch(failure:CodexCommandError) {if(failure.status==404)null else throw failure}
    }
    override suspend fun uploadRequest(client:MobileClient,manifest:NativeUploadManifest,action:NativeUploadAction,offset:Long,bytes:ByteArray?):NativeUploadReceipt {
        manifest.validate();require(manifest.file.hostId==client.id)
        val query=mutableMapOf("id" to manifest.id)
        val result=when(action) {
            NativeUploadAction.PREPARE->request(client,"v1/uploads",query,manifest.json(),"nativeUploadManifest")
            NativeUploadAction.STATUS->request(client,"v1/uploads",query)
            NativeUploadAction.CHUNK->{require(offset>=0&&bytes!=null&&bytes.isNotEmpty()&&bytes.size<=1024*1024);query["offset"]=offset.toString()
                request(client,"v1/uploads/chunk",query,bytes=bytes,mediaType="application/octet-stream")}
            NativeUploadAction.COMPLETE->request(client,"v1/uploads/complete",query,bytes=ByteArray(0))
            NativeUploadAction.CANCEL->request(client,"v1/uploads/cancel",query,bytes=ByteArray(0))
        }
        return NativeUploadReceipt.decode(result,manifest)
    }
    override suspend fun upload(client: MobileClient,threadId: String,file: CreationFile,bytes: ByteArray): MobileFile {
        bytes(file,bytes)
        val v=CodexCommandCodec.validate(request(client,"v1/attachments",mapOf("threadId" to threadId,"name" to file.name),bytes=bytes,mediaType=file.mediaType),"attachment")
        require(v.getString("hostId")==client.id && v.getString("threadId")==threadId && v.getString("sha256")==file.sha256 && v.getLong("sizeBytes")==file.sizeBytes && v.getString("name")==file.name) { "附件回执不匹配" }
        return MobileFile(v.getString("id"),v.getString("name"),v.getString("mediaType"),v.getLong("sizeBytes"),client.id,threadId,v.getString("sha256"))
    }
    override suspend fun resolveMessageFile(client: MobileClient,threadId: String,messageId: String,reference: String): MobileFile {
        require(threadId.isNotEmpty()&&messageId.isNotEmpty()&&reference.isNotEmpty())
        return CodexResources.fromMessage(client,threadId,messageId,reference,request(client,"v1/attachments/resolve-link",
            mapOf("threadId" to threadId,"messageId" to messageId,"reference" to reference)))
    }
    override suspend fun resolveDocumentFile(client: MobileClient,file: MobileFile,reference: String,sourceSha256: String): MobileFile {
        CodexResources.validate(client,file)
        require(reference.toByteArray(Charsets.UTF_8).size in 1..8192 && sourceSha256==file.sha256 &&
            MessageLinkDestination.resolve(reference.replace(" ","%20")).kind=="computerFile") { "不是有效的文档文件链接" }
        val value=try { request(client,"v1/attachments/resolve-document-link",mapOf("threadId" to file.threadId,
            "sourceAttachmentId" to file.id,"reference" to reference,"sourceSha256" to sourceSha256)) }
            catch(error: CodexCommandError) {
                if(error.status==404)throw CodexCommandError("当前连接程序不支持文档内文件链接，请更新电脑连接程序后重试。",appOwnedCopy=true)
                throw error
            }
        return CodexResources.fromDocument(client,file,reference,sourceSha256,value)
    }
    override suspend fun downloadResource(client: MobileClient,file: MobileFile,cache: java.io.File): java.io.File =
        downloadResourceWithProgress(client,file,cache,null).local
    override suspend fun downloadResourceWithProgress(client: MobileClient,file: MobileFile,cache: java.io.File,
        progress: ResourceDownloadProgressHandler?): ResourceDownloadSnapshot =
        CodexResources.downloadSnapshot(client,file,cache,progress,resolve={
            try { CodexResources.current(client,file,request(client,"v1/attachments/resolve",mapOf("threadId" to file.threadId,"id" to file.id))) }
            catch(error: CodexCommandError) { if(error.status==404)null else throw error }
        },fetch={ current,destination->
            exchange(client,"v1/attachments",mapOf("threadId" to current.threadId,"id" to current.id)) { input,active->
                CodexResources.write(input,active,current,destination,progress)
            }
        })
    override suspend fun uploadCreation(client: MobileClient,operationId: String,file: CreationFile,bytes: ByteArray) {
        bytes(file,bytes)
        val v=CodexCommandCodec.validate(request(client,"v1/desktop/creation-attachments",mapOf("id" to operationId,"attachmentId" to file.id),bytes=bytes,mediaType=file.mediaType),"creationUpload")
        require(v.getString("hostId")==client.id && v.getString("clientOperationId")==operationId && v.getString("id")==file.id && v.getString("sha256")==file.sha256 && v.getLong("sizeBytes")==file.sizeBytes) { "首条附件回执不匹配" }
    }


}
private fun validateAntigravityV2OrV3(body: JSONObject) {
    require(body.optInt("version") in setOf(2, 3)) { "Antigravity 版本无效" }
    require(body.optString("action") in setOf("send", "create")) { "Antigravity 操作无效" }
    val hostId = body.optString("hostId")
    require(hostId.isNotEmpty() && hostId.length <= 128) { "Antigravity 主机 ID 无效" }
    val target = body.getJSONObject("target")
    require(
        target.optString("agentId") == "antigravity" &&
            target.optString("hostId") == hostId &&
            target.optString("workspaceId").matches(Regex("^[a-f0-9]{64}$")) &&
            target.optString("runtimeId").matches(Regex("^[a-f0-9]{64}$")),
    ) { "Antigravity 目标无效" }
    if (body.optString("action") == "send") {
        val convId = body.optString("conversationId")
        require(java.util.UUID.fromString(convId).toString().equals(convId, ignoreCase = true)) { "Antigravity 对话 ID 无效" }
    }
    val opId = body.optString("operationId")
    require(java.util.UUID.fromString(opId).toString().equals(opId, ignoreCase = true)) { "Antigravity 操作 ID 无效" }
    val attachmentIds = body.optJSONArray("attachmentIds")
    val hasAttachments = attachmentIds != null && attachmentIds.length() > 0
    val text = body.optString("text")
    require((hasAttachments || text.isNotEmpty()) && text.length <= 4000) { "Antigravity 消息长度无效" }
    if (body.has("asUser")) require(body.opt("asUser") is Boolean) { "Antigravity asUser 无效" }
}
private fun validateAntigravityThreadCreation(body: JSONObject) {
    val hostId = body.optString("hostId")
    require(hostId.isNotEmpty() && hostId.length <= 128) { "Antigravity 主机 ID 无效" }
    val target = body.getJSONObject("target")
    require(
        target.optString("agentId") == "antigravity" &&
            target.optString("hostId") == hostId &&
            target.optString("workspaceId").matches(Regex("^[a-f0-9]{64}$")) &&
            target.optString("runtimeId").matches(Regex("^[a-f0-9]{64}$")),
    ) { "Antigravity 目标无效" }
    val opId = body.optString("clientOperationId")
    require(opId.matches(Regex("^[a-zA-Z0-9_-]{8,100}$"))) { "Antigravity 新建操作 ID 无效" }
}
private fun validateAntigravityQueueOrStop(path: String, body: JSONObject) {
    val hostId = body.optString("hostId")
    require(hostId.isNotEmpty() && hostId.length <= 128) { "Antigravity 主机 ID 无效" }
    val target = body.getJSONObject("target")
    require(
        target.optString("agentId") == "antigravity" &&
            target.optString("hostId") == hostId &&
            target.optString("workspaceId").matches(Regex("^[a-f0-9]{64}$")) &&
            target.optString("runtimeId").matches(Regex("^[a-f0-9]{64}$")),
    ) { "Antigravity 目标无效" }
    val threadId = body.optString("threadId")
    require(java.util.UUID.fromString(threadId).toString().equals(threadId, ignoreCase = true)) { "Antigravity 对话 ID 无效" }
    if (path == "v1/antigravity/stop") {
        val turnId = body.optString("turnId")
        require(turnId.isNotBlank() && turnId.length <= 160) { "Antigravity 运行任务 ID 无效" }
    } else {
        val opId = body.optString("clientMessageId")
        require(java.util.UUID.fromString(opId).toString().equals(opId, ignoreCase = true)) { "Antigravity 队列消息 ID 无效" }
    }
}
private fun hash(bytes: ByteArray)=MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
private val POST_ROUTES=setOf("v1/antigravity","v1/antigravity/approvals","v1/antigravity/threads","v1/antigravity/actions","v1/antigravity/read","v1/antigravity/stop","v1/antigravity/queue/cancel","v1/antigravity/queue/execute","v1/antigravity/attachments","v1/uploads","v1/uploads/chunk","v1/uploads/complete","v1/uploads/cancel","v1/file-transfers","v1/file-transfers/content","v1/threads/read","v1/workspace-management","v1/threads/actions","v1/replies","v1/threads/fork","v1/threads","v1/desktop/creations","v1/desktop/creations/submit","v1/desktop/creations/detach","v1/desktop/open","v1/stop","v1/queue/execute","v1/queue/cancel","v1/approvals","v1/attachments","v1/desktop/creation-attachments","v1/voice/transcriptions","v1/voice/transcriptions/audio")
private val RESOURCE_QUERYLESS_ROUTES=setOf("v1/attachments/resolve","v1/attachments/resolve-link","v1/attachments/resolve-document-link")
private val RESOURCE_READ_ROUTES=setOf("v1/uploads","v1/uploads/capabilities","v1/attachments","v1/attachments/resolve","v1/attachments/resolve-link","v1/attachments/resolve-document-link","v1/antigravity/attachments","v1/antigravity/attachments/resolve","v1/antigravity/attachments/resolve-link","v1/antigravity/attachments/resolve-document-link")
private val ROUTES=POST_ROUTES+RESOURCE_READ_ROUTES+setOf("v1/antigravity/models","v1/threads/fork-options","v1/models","v1/usage","v1/events","v1/receipts","v1/replies/status","v1/desktop/creation-receipts","v1/desktop/open-status","v1/voice/readiness")
