package com.agenthub.android

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.EmptyCoroutineContext

class EasyWorkRemoteSession(val connection: AgentConnection,private val credential: EasyWorkCredential,private val token: suspend ()->String,
    private val transports: AgentTransportRegistry = AgentTransportRegistry(),private val authorize: EasyWorkRequestHeaders?=null,ownerContext: CoroutineContext=EmptyCoroutineContext) {
    val target=credential.binding.target
    internal val uploadMobileDeviceId get()=credential.binding.mobileId
    private val migrationContext=ownerContext.easyWorkOwnerContext()
    private val tasks=CoroutineScope(SupervisorJob()+Dispatchers.IO+migrationContext)
    private val connectionFlightLock=Any()
    private class ConnectionFlight {
        val id=UUID.randomUUID().toString()
        val result=CompletableDeferred<Unit>()
        lateinit var producer: Job
        lateinit var deadline: Job
    }
    private var connectionFlight: ConnectionFlight?=null
    private val livenessLock=Any()
    private var livenessFlight: Pair<String,Deferred<Boolean>>?=null
    @Volatile private var lastVerifiedTraffic=0L
    private var sending=Mutex()
    // A flight transition and its route claim must be one atomic decision.
    private val routeLock=connectionFlightLock
    private var routeOwner: String?=null
    @Volatile private var route: AgentFrameTransport?=null
    @Volatile private var crypto: EasyWorkCrypto?=null
    @Volatile private var closed=false
    @Volatile private var confirmed=false
    @Volatile private var lastError: Throwable?=null
    @Volatile var epoch=UUID.randomUUID().toString(); private set
    @Volatile var activeCandidate: AgentCandidate?=null; private set
    @Volatile var candidates=connection.candidates
    private val sequence=AtomicLong(1)
    private val pending=ConcurrentHashMap<String,CompletableDeferred<JSONObject>>()
    private val threadSequences=ConcurrentHashMap<String,Long>()
    private val eventChanges=EasyWorkEventSignal()
    private val subscriptions=ConcurrentHashMap<String,String>()
    private val subscribedThreads=ConcurrentHashMap.newKeySet<String>()
    private val syncReads=Mutex()
    private val threadSyncs=linkedMapOf<String,EasyWorkThreadSync>()
    private val subagents=com.agenthub.core.SubagentProjection()
    private val received=mutableMapOf<String,Pair<Long,MutableSet<Long>>>()
    private var pump: Job?=null
    init { require(sameScope(target.scope(),connection.target)) { "连接运行时身份不匹配" };require(credential.grantRef==null||authorize!=null) { "设备授权不可降级为旧登录凭据" };require(credential.binding.json.optJSONObject("deviceAuthorization")==null||credential.grantRef!=null) { "设备授权凭据缺失，请重新配对" } }
    private fun detachRoute(): AgentFrameTransport? {
        // Called with routeLock held. Close outside it so a retiring route
        // cannot hold the next connection owner behind platform cleanup.
        val previous=route;route=null;routeOwner=null;crypto=null;confirmed=false;pump?.cancel();pump=null
        synchronized(threadSyncs) { threadSyncs.clear() }
        synchronized(subagents) { subagents.clear() }
        eventChanges.signal()
        return previous
    }
    private fun disconnect(expectedEpoch: String?=null, owner: ConnectionFlight?=null) {
        val previous=synchronized(routeLock) {
            if(expectedEpoch!=null&&epoch!=expectedEpoch || owner!=null&&connectionFlight!==owner)return
            detachRoute()
        }
        previous?.close()
    }
    private val retirement=ownerContext[NativeEasyWorkMigrationOwners]?.register({stop()},{tasks.coroutineContext[Job]!!.join()})
    private fun stop() {
        synchronized(routeLock) {
            closed=true
            connectionFlight?.let { flight ->
                connectionFlight=null;flight.deadline.cancel();flight.producer.cancel();flight.result.cancel()
            }
        }
        disconnect();tasks.cancel();pending.values.forEach { it.cancel() };pending.clear()
    }
    fun close() {retirement?.retire()?:stop()}
    suspend fun closeAndJoinForMigration(){close();retirement?.await()?:tasks.coroutineContext[Job]!!.join()}
    private suspend fun connect(excluding: String? = null) {
        currentCoroutineContext().ensureActive()
        check(!closed)
        if(route!=null&&confirmed&&(excluding==null||activeCandidate?.id!=excluding))return
        val flight=synchronized(connectionFlightLock) {
            check(!closed)
            connectionFlight ?: ConnectionFlight().also { created ->
                connectionFlight=created
                created.producer=tasks.launch(start=CoroutineStart.LAZY) {
                    try { performConnect(excluding,created);finishConnection(created,null) }
                    catch(failure: Throwable) { finishConnection(created,failure) }
                }
                created.deadline=tasks.launch(start=CoroutineStart.LAZY) {
                    delay(30_000)
                    finishConnection(created,HostReadError("电脑握手超时",transient=true),expired=true)
                }
            }
        }
        flight.deadline.start();flight.producer.start()
        // Neither this waiter nor an uncooperative factory owns the deadline.
        flight.result.await()
    }
    private fun finishConnection(flight: ConnectionFlight,failure: Throwable?,expired: Boolean=false) {
        val previous=synchronized(connectionFlightLock) {
            if(connectionFlight!==flight)return
            connectionFlight=null;flight.deadline.cancel()
            if(expired)flight.producer.cancel()
            val previous=if(failure!=null&&routeOwner==flight.id)detachRoute() else null
            if(failure==null)flight.result.complete(Unit) else flight.result.completeExceptionally(failure)
            previous
        }
        previous?.close()
    }
    private suspend fun requireConnectionOwner(owner: ConnectionFlight) {
        currentCoroutineContext().ensureActive()
        synchronized(connectionFlightLock) {
            if(closed||connectionFlight!==owner)throw CancellationException("Connection owner retired")
        }
    }
    private suspend fun performConnect(excluding: String?,owner: ConnectionFlight) {
        requireConnectionOwner(owner)
        disconnect(owner=owner)
        requireConnectionOwner(owner)
        var options=candidates.filter { connection.preference!="lan-only"||it.transportId=="lan-wss" }
            .filter { connection.preference!="relay-only"||it.transportId=="relay-http" }
        if(connection.preference=="automatic") options=options.sortedBy { if(it.transportId=="lan-wss") 0 else 1 }
        val excludedEndpoint=options.firstOrNull { it.id==excluding }?.endpoint
        options=EasyWorkPairing.reachable(options,credential.binding)
        requireConnectionOwner(owner)
        if(excluding!=null) options=options.filter { it.id!=excluding&&it.endpoint!=excludedEndpoint }
        var failure: Throwable=HostReadError("电脑暂无可用连接",transient=true)
        for(candidate in options) {
            try {
                val binding=if(candidate.transportId=="relay-http") credential.relayBinding?:credential.binding else credential.binding
                require(binding.target==target) { "双通道运行时身份不匹配" }
                val channel=EasyWorkCrypto(credential,binding)
                val transport=transports.make(candidate,binding,token,authorize)
                try { requireConnectionOwner(owner) } catch(failure: Throwable) { transport.close();throw failure }
                val attemptEpoch=synchronized(routeLock) {
                    if(closed||connectionFlight!==owner)null else {
                        route=transport;routeOwner=owner.id;crypto=channel;sending=Mutex();sequence.set(1);confirmed=false;lastError=null;activeCandidate=candidate;epoch=UUID.randomUUID().toString()
                        epoch.also {value->pump=tasks.launch {receive(transport,channel,value)}}
                    }
                }
                if(attemptEpoch==null){transport.close();throw CancellationException("Connection owner retired")}
                withTimeout(8_000) {
                    publish(JSONObject().put("kind","key-confirmation").put("value",channel.confirmation),attemptEpoch)
                    while(!confirmed&&lastError==null&&!closed)delay(25)
                    if(!confirmed)throw lastError?:HostReadError("电脑握手未确认",transient=true)
                }
                requireConnectionOwner(owner)
                return
            } catch(cancel: CancellationException) { requireConnectionOwner(owner);val rejected=lastError as? EasyWorkDeviceAuthorizationError;disconnect(owner=owner);if(rejected!=null)throw rejected;failure=HostReadError("电脑握手超时",transient=true) }
            catch(e: Exception) { requireConnectionOwner(owner);failure=lastError as? EasyWorkDeviceAuthorizationError?:e;disconnect(owner=owner);if(failure is EasyWorkDeviceAuthorizationError)throw failure }
        }
        throw failure
    }
    private suspend fun publish(payload: JSONObject,expectedEpoch: String?=null) {
        // Serialization belongs to one route. A cancelled old route's send
        // cannot hold the next handshake behind an uncooperative platform call.
        val lane=synchronized(routeLock) { sending }
        lane.withLock {
            currentCoroutineContext().ensureActive()
            val frame=synchronized(routeLock) {
                check(!closed)
                if(sending!==lane || expectedEpoch!=null&&epoch!=expectedEpoch)throw HostReadError("电脑连接中断",transient=true)
                val transport=route?:throw HostReadError("电脑连接中断",transient=true)
                val channel=crypto?:throw HostReadError("电脑握手未确认",transient=true)
                transport to channel.seal(payload,sequence.getAndIncrement())
            }
            frame.first.send(frame.second)
        }
    }
    private suspend fun receive(transport: AgentFrameTransport,channel: EasyWorkCrypto,pumpEpoch: String) {
        try {
            while(currentCoroutineContext().isActive&&!closed&&epoch==pumpEpoch) {
                val frame=transport.receive();val opened=channel.open(frame)
                if(epoch!=pumpEpoch||closed)return
                val replay=synchronized(received) {
                    val old=received[opened.peerSession]?: (0L to mutableSetOf<Long>())
                    if(opened.sequence in old.second||opened.sequence<=old.first-2000) true
                    else { val highest=maxOf(old.first,opened.sequence);val window=old.second.filterTo(mutableSetOf()) { it>highest-2000 };window.add(opened.sequence);received[opened.peerSession]=highest to window;false }
                }
                if(replay) { transport.acknowledge(frame);continue }
                val payload=opened.payload
                synchronized(routeLock) {
                    if(closed||epoch!=pumpEpoch||route!==transport)return
                    when(payload.getString("kind")) {
                        "key-confirmation" -> { require(payload.getString("value")==channel.confirmation) { "电脑握手密钥不匹配" };confirmed=true }
                        "protocol" -> {
                            val message=payload.getJSONObject("envelope")
                            require(message.getInt("protocolVersion")==2) { "电脑协议版本不匹配" }
                            if(!confirmed)return@synchronized
                            message.optJSONObject("target")?.let { require(EasyWorkTarget.decode(it)==target) { "电脑消息运行时身份不匹配" } }
                            when(message.getString("kind")) {
                                "response" -> pending[message.getString("requestId")]?.complete(message)
                                "event" -> {
                                    require(EasyWorkTarget.decode(message.getJSONObject("target"))==target)
                                    val payload=message.getJSONObject("payload")
                                    val thread=payload.getString("threadId");val cursor=message.getLong("sequence")
                                    require(cursor in 0..9007199254740991L);threadSequences.merge(thread,cursor,::maxOf)
                                    synchronized(subagents) { subagents.accept(payload.toString()) }
                                    eventChanges.signal()
                                }
                                else -> error("电脑返回消息类型无效")
                            }
                        }
                        else -> error("电脑加密消息类型无效")
                    }
                    lastVerifiedTraffic=System.nanoTime()
                }
                transport.acknowledge(frame)
            }
        } catch(cancel: CancellationException) { throw cancel }
        catch(e: Exception) {
            synchronized(routeLock) {
                if(!closed&&epoch==pumpEpoch) {lastError=e;confirmed=false;route=null;transport.close();eventChanges.signal()}
            }
        }
    }
    internal fun subagentActivities(snapshot: JSONObject,threadId: String): List<com.agenthub.core.SubagentActivity> =
        synchronized(subagents) { subagents.project(snapshot.toString(),threadId) }
    suspend fun synchronizedThread(threadId: String): JSONObject = syncReads.withLock {
        currentCoroutineContext().ensureActive();check(!closed)
        connect()
        var readEpoch=epoch
        var previous=synchronized(threadSyncs) { threadSyncs[threadId] }?:EasyWorkThreadSync()
        var value=request("thread/sync",previous.parameters(threadId))
        if(readEpoch!=epoch) {
            previous=EasyWorkThreadSync();readEpoch=epoch
            value=request("thread/sync",previous.parameters(threadId))
        }
        if(readEpoch!=epoch)throw HostReadError("电脑连接已更新，请重新读取历史",transient=true)
        val next=try { previous.merging(value,threadId) }
        catch(_: InvalidThreadDelta) {
            // Retry only the read with no known messages. Never replay input.
            val empty=EasyWorkThreadSync();readEpoch=epoch
            empty.merging(request("thread/sync",empty.parameters(threadId)),threadId)
        }
        currentCoroutineContext().ensureActive()
        // Commit under the same lock/order as disconnect: a cleared session must not
        // be repopulated by a response that passed its check before invalidation.
        synchronized(routeLock) {
            if(closed||readEpoch!=epoch||route==null||!confirmed)
                throw HostReadError("电脑连接已更新，请重新读取历史",transient=true)
            synchronized(threadSyncs) {
                val budget=4L*1024*1024
                threadSyncs.remove(threadId)
                if(next.first.cacheWeight<=budget)threadSyncs[threadId]=next.first
                while(threadSyncs.size>4 || threadSyncs.values.sumOf { it.cacheWeight }>budget)
                    threadSyncs.remove(threadSyncs.keys.first())
            }
        }
        next.second
    }
    internal suspend fun devPreviewCandidate(): AgentCandidate {
        connect()
        val candidate = activeCandidate
        if (candidate == null || candidate.transportId != "lan-wss" ||
            !candidate.endpoint.startsWith("https://", ignoreCase = true) ||
            candidate.peerFingerprint?.matches(Regex("[a-fA-F0-9]{64}")) != true
        ) {
            throw CodexCommandError("开发服务预览需要局域网或 VPN 直连，请切换连接方式。", appOwnedCopy = true)
        }
        return candidate
    }
    /** Wire method whitelist is internal to this adapter; native UI uses named domain operations. */
    suspend fun request(method: String,params: JSONObject=JSONObject(),id: String=UUID.randomUUID().toString()): JSONObject =
        withContext(migrationContext){checkNotNull(requestOwned(method,params,id,false))}
    internal suspend fun originalQueueStatus(threadId: String,messageId: String): JSONObject? =
        withContext(migrationContext) {
            require(threadId.isNotEmpty()&&messageId.isNotEmpty()) { "电脑回执格式无效" }
            requestOwned("queue/status",JSONObject().put("threadId",threadId).put("messageId",messageId),UUID.randomUUID().toString(),true)
        }
    private suspend fun verifySessionLiveness(expectedEpoch: String): Boolean {
        val flight=synchronized(livenessLock) {
            livenessFlight?.takeIf { it.first==expectedEpoch && !it.second.isCompleted }?.second ?: tasks.async {
                val began=System.nanoTime()
                try { withTimeout(5_000) { requestOwned("runtime/context",JSONObject(),UUID.randomUUID().toString(),false,true) } }
                catch(_: Exception) { /* An authenticated rejection also proves the transport is alive. */ }
                epoch==expectedEpoch && lastError==null && lastVerifiedTraffic>began
            }.also { livenessFlight=expectedEpoch to it }
        }
        return flight.await()
    }
    private suspend fun requestOwned(method: String,params: JSONObject,id: String,nullableQueue: Boolean,livenessCheck: Boolean=false): JSONObject? {
        require(method in READ_METHODS||method in WRITE_METHODS) { "未注册此电脑操作" }
        check(!nullableQueue||method=="queue/status")
        val response=CompletableDeferred<JSONObject>()
        require(pending.putIfAbsent(id,response)==null) { "同一操作正在等待电脑回执" }
        val request=JSONObject().put("protocolVersion",2).put("kind","request").put("requestId",id).put("target",target.json()).put("method",method).put("params",params)
        try {
            repeat(2) { attempt ->
                connect();val currentRoute=activeCandidate?.id;val requestEpoch=epoch
                val requestStarted=System.nanoTime()
                var timedOut=false
                try {
                    publish(JSONObject().put("kind","protocol").put("envelope",request),requestEpoch)
                    val deadline=System.nanoTime()+(if(livenessCheck)5_000_000_000L else 30_000_000_000L)
                    while(!response.isCompleted&&lastError==null&&!closed&&System.nanoTime()<deadline)delay(25)
                    check(!closed)
                    if(response.isCompleted) {
                        val v=response.await()
                        return if(nullableQueue)queueResult(v) else result(v)
                    }
                    timedOut=lastError==null
                    throw lastError?:HostReadError("电脑操作结果未确认",transient=true)
                } catch(e: EasyWorkRejection) {
                    // The method is already whitelisted. Never log arbitrary peer error
                    // text or codes; hashes let a diagnostic match known contract codes.
                    if(BuildConfig.DEBUG)android.util.Log.i("EasyWorkRPC","kind=rejected method=$method requestSHA=${easyHash(id.toByteArray()).take(16)} codeSHA=${easyHash(e.code.orEmpty().toByteArray())}")
                    throw e
                }
                catch(e: EasyWorkDeviceAuthorizationError) { throw e }
                catch(e: org.json.JSONException) { throw e }
                catch(e: IllegalArgumentException) { throw e }
                catch(cancel: CancellationException) { throw cancel }
                catch(e: Exception) {
                    if(livenessCheck)throw e
                    if(timedOut && epoch==requestEpoch && lastError==null &&
                        (lastVerifiedTraffic>requestStarted || verifySessionLiveness(requestEpoch)))throw e
                    currentCoroutineContext().ensureActive()
                    disconnect(expectedEpoch=requestEpoch)
                    if(attempt==1)throw e
                    if(connection.preference=="automatic")connect(currentRoute) else connect()
                    if(method == "thread/open") {
                        // An interrupted navigation is query-only, never another thread/open.
                        return request("thread/open-status",JSONObject().put("threadId",params.getString("threadId"))
                            .put("clientOperationId",params.getString("clientOperationId")))
                    }
                    if(method !in READ_METHODS) {
                        val operation=params.optional("clientRequestId")?:params.optional("operationId")?:params.optional("guidanceId")?:id
                        val status=request("command/status",JSONObject().put("commandId",operation))
                        if(!status.has("state")||status.optString("state") in listOf("submitting","uncertain"))throw EasyWorkRejection("操作结果仍不确定，请查询状态并核对电脑结果。原操作不会自动重放。")
                        val expectedHash=easyHash(easyCanonical(JSONObject().put("target",target.json()).put("method",method).put("params",params)).toByteArray())
                        require(status.getString("operationId")==operation&&status.getString("method")==method&&status.getString("requestHash")==expectedHash&&EasyWorkTarget.decode(status.getJSONObject("target"))==target) { "原操作回执身份或内容不匹配" }
                        return result(status.getJSONObject("response"))
                    }
                    // Only reads retry. Writes return a verified receipt and never replay.
                }
            }
            throw HostReadError("电脑操作结果未确认",transient=true)
        } finally { pending.remove(id,response);response.cancel() }
    }
    private fun result(v: JSONObject): JSONObject {
        if(!v.getBoolean("ok"))throw rejection(v)
        val value=v.opt("result")
        return if(value is JSONObject)value else if(value==null||value===JSONObject.NULL)JSONObject() else JSONObject().put("value",value)
    }
    private fun rejection(v: JSONObject): EasyWorkRejection {
        val error=v.optJSONObject("error")
        return EasyWorkRejection(error?.optString("message")?:"电脑拒绝了请求",error?.opt("code") as? String)
    }
    private fun queueResult(v: JSONObject): JSONObject? {
        if(!v.getBoolean("ok"))throw rejection(v)
        val value=v.opt("result")
        require(value==null||value===JSONObject.NULL||value is JSONObject) { "电脑回执格式无效" }
        return value as? JSONObject
    }
    suspend fun events(threadId: String,after: Long): Long {
        val deadline=System.nanoTime()+12_000_000_000L
        do {
            currentCoroutineContext().ensureActive()
            if(closed)throw CancellationException("Session closed")
            val observed=eventChanges.revision
            if(route==null||lastError!=null)connect()
            for(previous in subscribedThreads.toList().filter { it!=threadId }) {
                request("thread/unsubscribe",JSONObject().put("threadId",previous))
                currentCoroutineContext().ensureActive()
                subscribedThreads.remove(previous);subscriptions.remove(previous);threadSequences.remove(previous)
            }
            if(subscriptions[threadId]!=epoch) {
                subscribedThreads.add(threadId)
                request("thread/subscribe",JSONObject().put("threadId",threadId).put("afterSequence",after))
                currentCoroutineContext().ensureActive();subscriptions[threadId]=epoch
                threadSequences.merge(threadId,after,::maxOf)
            }
            if((threadSequences[threadId]?:after)>after)break
            val remaining=(deadline-System.nanoTime())/1_000_000L
            eventChanges.awaitChange(observed,remaining)
        } while(System.nanoTime()<deadline&&!closed)
        return threadSequences[threadId]?:after
    }
    companion object {
        private val READ_METHODS=setOf("usage/read","runtime/context","runtime/summary","project/list","thread/list","thread/search","thread/read","thread/history","thread/suggestion/read","thread/sync","thread/subscribe","thread/unsubscribe","model/list","queue/list","queue/status","filesystem/access-status","filesystem/roots","filesystem/list-directories","filesystem/list-entries","voice/readiness","voice/status","resource/read","resource/download","resource/read-cancel","resource/transfer-list","resource/upload-status","command/status","thread/open-status","notification/status","notification/events")
        private val WRITE_METHODS=setOf("voice/prepare","voice/upload","filesystem/request-access","project/create","thread/create","turn/start","turn/cancel","turn/steer","queue/cancel","queue/execute","plan/action","approval/respond","serverRequest/resolve","resource/resolve","resource/resolve-document-link","resource/upload","resource/upload-chunk","resource/upload-complete","resource/download-complete","resource/transfer-cancel","thread/open","notification/register","notification/preferences","notification/unregister","dev/preview/create","dev/preview/close")
    }
}
class EasyWorkRejection(message: String,val code: String?=null): Exception(message)

fun interface EasyWorkChannels { suspend fun session(client: MobileClient): EasyWorkRemoteSession }

class EasyWorkSessions(private val storage: NativeSessionStorage,private val login: EasyWorkLogin,private val ownerContext: CoroutineContext=EmptyCoroutineContext): EasyWorkChannels {
    private val deviceAuthorization=EasyWorkDeviceAuthorization(storage)
    private val lock=Mutex()
    private val sessions=mutableMapOf<String,Pair<String,EasyWorkRemoteSession>>()
    override suspend fun session(client: MobileClient): EasyWorkRemoteSession = lock.withLock {
        NativeMigrationEasyWorkGate.requireReady(client)
        val connection=client.agentConnection?:error("缺少电脑连接")
        val credential=withContext(Dispatchers.IO) { EasyWorkCredential.decode(JSONObject(storage.read("easywork-credential:${connection.credentialRef}")?:error("配对授权已失效"))) }
        val signature=easyCanonical(connection.json().put("candidates",org.json.JSONArray()).put("credentialRevision",easyHash(credential.json().toString().toByteArray())))
        sessions[client.id]?.let { (old,value)->if(old==signature) { value.candidates=connection.candidates;return@withLock value } else value.close() }
        val authorization: EasyWorkRequestHeaders?=credential.grantRef?.let { ref->{ method,url,body->deviceAuthorization.headers(ref,credential.binding,method,url,body) } }
        val value=EasyWorkRemoteSession(connection,credential,{ login.validToken(credential.accessToken,credential.binding.target) },authorize=authorization,ownerContext=ownerContext);sessions[client.id]=signature to value;value
    }
    suspend fun remove(id: String)=lock.withLock { sessions.remove(id)?.second?.close() }
    suspend fun closeAll()=lock.withLock { sessions.values.forEach { it.second.close() };sessions.clear() }
}
