package com.agenthub.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.agenthub.core.CodexDiscoveryContract
import com.agenthub.core.TargetScope
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import java.time.Instant
import java.util.UUID
import java.util.concurrent.TimeUnit

data class RelaySettingsSnapshot(
    val networkMode: RelayNetworkMode,
    val relayUrl: String,
    val roomId: String,
    val configRevision: Int,
    val roomSecret: String,
    val accessToken: String,
) {
    val isConfigured: Boolean
        get() = relayUrl.isNotEmpty() && roomSecret.isNotEmpty() && roomId.isNotEmpty()
}

object RelaySettingsStore {
    private const val STORAGE_KEY = "relay-network-config-v1"
    private val lock = Any()
    private val ioExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()
    @Volatile
    private var storage: NativeSessionStorage? = null
    @Volatile
    private var cached = RelaySettingsSnapshot(RelayNetworkMode.DIRECT, "", "", 1, "", "")

    var networkMode by mutableStateOf(RelayNetworkMode.DIRECT)
        private set
    var relayUrl by mutableStateOf("")
        private set
    var roomId by mutableStateOf("")
        private set
    var configRevision by mutableStateOf(1)
        private set
    var hasRoomSecret by mutableStateOf(false)
        private set
    var hasAccessToken by mutableStateOf(false)
        private set
    var onlinePeers by mutableStateOf<List<RelayHostPresence>>(emptyList())
        private set
    var lastTestLatencyMs by mutableStateOf<Int?>(null)
        private set
    var lastError by mutableStateOf<String?>(null)
        private set
    var testing by mutableStateOf(false)
        private set
    var discovering by mutableStateOf(false)
        private set

    fun attach(sessionStorage: NativeSessionStorage?) {
        storage = sessionStorage
        reload()
    }

    fun snapshot(): RelaySettingsSnapshot = synchronized(lock) { cached }

    fun currentRoomSecret(): String = snapshot().roomSecret
    fun currentAccessToken(): String = snapshot().accessToken

    fun reload() {
        val currentStorage = storage ?: return
        ioExecutor.execute {
            val raw = try { currentStorage.read(STORAGE_KEY) } catch (_: Exception) { null }
            val snap = if (raw != null) {
                try {
                    val json = JSONObject(raw)
                    RelaySettingsSnapshot(
                        networkMode = RelayNetworkMode.fromWire(json.optString("networkMode", "direct")),
                        relayUrl = json.optString("relayUrl", ""),
                        roomId = json.optString("roomId", ""),
                        configRevision = maxOf(1, json.optInt("configRevision", 1)),
                        roomSecret = json.optString("roomSecret", ""),
                        accessToken = json.optString("accessToken", ""),
                    )
                } catch (_: Exception) {
                    RelaySettingsSnapshot(RelayNetworkMode.DIRECT, "", "", 1, "", "")
                }
            } else {
                RelaySettingsSnapshot(RelayNetworkMode.DIRECT, "", "", 1, "", "")
            }
            publish(snap)
        }
    }

    private fun publish(snap: RelaySettingsSnapshot) {
        synchronized(lock) { cached = snap }
        networkMode = snap.networkMode
        relayUrl = snap.relayUrl
        roomId = snap.roomId
        configRevision = snap.configRevision
        hasRoomSecret = snap.roomSecret.isNotEmpty()
        hasAccessToken = snap.accessToken.isNotEmpty()
    }

    fun save(
        mode: RelayNetworkMode,
        rawUrl: String,
        rawSecret: String,
        rawToken: String,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ) {
        val trimmedUrl = rawUrl.trim()
        val trimmedSecret = rawSecret.trim()
        val trimmedToken = rawToken.trim()
        var canonicalUrl = ""
        var derivedRoomId = ""
        var validatedSecret = ""

        if (mode != RelayNetworkMode.DIRECT || trimmedUrl.isNotEmpty() || trimmedSecret.isNotEmpty()) {
            if (mode != RelayNetworkMode.DIRECT) {
                canonicalUrl = RelayCodec.canonicalRelayOrigin(trimmedUrl, allowLoopbackHttp, allowPrivateHttps)
                validatedSecret = RelayCodec.assertStrongRoomSecret(trimmedSecret)
                derivedRoomId = RelayCrypto.deriveRoomKeys(validatedSecret, canonicalUrl).roomId
            } else if (trimmedUrl.isNotEmpty()) {
                canonicalUrl = RelayCodec.canonicalRelayOrigin(trimmedUrl, allowLoopbackHttp, allowPrivateHttps)
                if (trimmedSecret.isNotEmpty()) {
                    validatedSecret = RelayCodec.assertStrongRoomSecret(trimmedSecret)
                    derivedRoomId = RelayCrypto.deriveRoomKeys(validatedSecret, canonicalUrl).roomId
                }
            }
        }

        val nextRev = snapshot().configRevision + 1
        val next = RelaySettingsSnapshot(
            networkMode = mode,
            relayUrl = canonicalUrl,
            roomId = derivedRoomId,
            configRevision = nextRev,
            roomSecret = validatedSecret,
            accessToken = trimmedToken,
        )
        val currentStorage = storage
        if (currentStorage != null) {
            val payloadStr = JSONObject()
                .put("version", 1)
                .put("networkMode", next.networkMode.wireValue)
                .put("relayUrl", next.relayUrl)
                .put("roomId", next.roomId)
                .put("configRevision", next.configRevision)
                .put("roomSecret", next.roomSecret)
                .put("accessToken", next.accessToken)
                .toString()
            ioExecutor.execute {
                runCatching {
                    currentStorage.operationTransaction {
                        currentStorage.write(STORAGE_KEY, payloadStr)
                    }
                }
            }
        }
        publish(next)
        lastError = null
        RelayTransportManager.invalidateAll()
    }

    fun importInviteUri(
        uri: String,
        switchModeTo: RelayNetworkMode? = null,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): RelayInviteConfig {
        val invite = RelayCodec.parseRelayInviteUri(uri, allowLoopbackHttp, allowPrivateHttps)
        val targetMode = switchModeTo ?: if (snapshot().networkMode == RelayNetworkMode.DIRECT) {
            RelayNetworkMode.HYBRID
        } else {
            snapshot().networkMode
        }
        save(
            mode = targetMode,
            rawUrl = invite.relayUrl,
            rawSecret = invite.roomSecret,
            rawToken = invite.accessToken.orEmpty(),
            allowLoopbackHttp = allowLoopbackHttp,
            allowPrivateHttps = allowPrivateHttps,
        )
        return invite
    }

    fun exportInviteUri(): String {
        val snap = snapshot()
        if (!snap.isConfigured) {
            throw RelayException("RELAY_ROOM_REQUIRED", "请先配置中继地址与房间口令")
        }
        return RelayCodec.formatRelayInviteUri(
            relayUrl = snap.relayUrl,
            roomSecret = snap.roomSecret,
            accessToken = snap.accessToken.takeIf { it.isNotEmpty() },
        )
    }

    suspend fun testConnection(
        rawUrl: String? = null,
        rawSecret: String? = null,
        rawToken: String? = null,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): Pair<Int, List<RelayHostPresence>> {
        testing = true
        lastError = null
        try {
            val snap = snapshot()
            val origin = RelayCodec.canonicalRelayOrigin(rawUrl ?: snap.relayUrl, allowLoopbackHttp, allowPrivateHttps)
            val secret = RelayCodec.assertStrongRoomSecret(rawSecret ?: snap.roomSecret)
            val token = (rawToken ?: snap.accessToken).trim().takeIf { it.isNotEmpty() }
            val started = System.nanoTime()
            val client = RelayGatewayClient(origin, secret, token)
            return try {
                val peers = client.connect(10_000L)
                val ms = maxOf(1, ((System.nanoTime() - started) / 1_000_000L).toInt())
                lastTestLatencyMs = ms
                onlinePeers = peers
                ms to peers
            } finally {
                client.close()
            }
        } catch (err: Exception) {
            lastError = err.message ?: "中继连接测试失败"
            throw err
        } finally {
            testing = false
        }
    }

    suspend fun refreshOnlinePeers() {
        val snap = snapshot()
        if (!snap.isConfigured || snap.networkMode == RelayNetworkMode.DIRECT) {
            onlinePeers = emptyList()
            return
        }
        discovering = true
        lastError = null
        try {
            val client = RelayGatewayClient(snap.relayUrl, snap.roomSecret, snap.accessToken.takeIf { it.isNotEmpty() })
            try {
                onlinePeers = client.connect(10_000L)
            } finally {
                client.close()
            }
        } catch (err: Exception) {
            lastError = err.message ?: "刷新中继房间失败"
        } finally {
            discovering = false
        }
    }
}

data class RelayHttpResponse(
    val statusCode: Int,
    val headers: Map<String, String>,
    val body: ByteArray,
    val fromCache304: Boolean,
    val dispatched: Boolean,
) {
    val bodyText: String get() = body.toString(Charsets.UTF_8)
}

class RelayE2eeTunnelClient(
    val relayTunnelId16: ByteArray,
    val hostCertPem: String,
    val hostFingerprint: String,
    val hostTarget: RelayMachineTarget,
    val negotiatedEncoding: String,
    private val channel: RelayAeadChannel,
    private val sendBinary: (ByteArray) -> Unit,
    private val sendCloseControl: (String) -> Unit,
) {
    val relayTunnelIdHex: String = RelayCodec.bytesToHexLower(relayTunnelId16)
    private val lock = Any()
    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private data class CachedEtag(
        val etag: String,
        val statusCode: Int,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private class PendingStream(
        val streamId: Long,
        val cacheKey: String?,
        val cachedEntry: CachedEtag?,
        val deferred: CompletableDeferred<RelayHttpResponse>,
    ) {
        var dispatched = false
        var sendWindow = RelayProtocolConstants.STREAM_WINDOW_BYTES
        var statusCode: Int? = null
        val headers = mutableMapOf<String, String>()
        val bodyChunks = mutableListOf<ByteArray>()
        var totalCompressedBytes = 0
        var compressionFlag = 0
        var unconsumedBytes = 0
        var settled = false
    }

    private data class WindowWaiter(
        val streamId: Long,
        val bytes: Int,
        val ready: CompletableDeferred<Unit>,
    )

    private val streams = mutableMapOf<Long, PendingStream>()
    private val etagCache = mutableMapOf<String, CachedEtag>()
    private var nextStreamId = 1L
    private var sessionSendWindow = RelayProtocolConstants.SESSION_WINDOW_BYTES
    private val windowWaiters = mutableListOf<WindowWaiter>()
    private var authDeferred: CompletableDeferred<JSONObject>? = null
    private var p2pDeferred: CompletableDeferred<JSONObject>? = null
    @Volatile
    private var closed = false

    val isClosed: Boolean get() = closed

    fun sendFinished(clientFinished32: ByteArray) {
        val payload = JSONObject()
            .put("clientFinished", RelayCodec.base64UrlEncode(clientFinished32))
            .toString()
            .toByteArray(Charsets.UTF_8)
        sendEncrypted(RelayInnerFrame(RelayInnerFrameType.TUNNEL_FINISHED, RelayFrameFlags.END_STREAM, 0L, payload))
    }

    suspend fun authenticateDevice(
        deviceToken: String,
        target: RelayMachineTarget,
        timeoutMs: Long = 10_000L,
    ): JSONObject {
        if (closed) throw RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开")
        val deferred = CompletableDeferred<JSONObject>()
        synchronized(lock) {
            if (closed) throw RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开")
            authDeferred = deferred
        }
        val payload = JSONObject()
            .put("deviceToken", deviceToken)
            .put("target", target.toJson())
            .toString()
            .toByteArray(Charsets.UTF_8)
        sendEncrypted(RelayInnerFrame(RelayInnerFrameType.TUNNEL_AUTH, RelayFrameFlags.END_STREAM, 0L, payload))
        val res = try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            synchronized(lock) { if (authDeferred === deferred) authDeferred = null }
            throw RelayException("TUNNEL_AUTH_TIMEOUT", "设备认证超时")
        }
        if (!res.optBoolean("ok", false)) {
            val code = res.optString("code", "CREDENTIALS_REJECTED")
            throw RelayException(code, when (code) {
                "AUTH_GRANT_EXPIRED" -> "临时授权已到期，请向电脑端重新获取授权码。"
                "AUTH_GRANT_REVOKED" -> "此授权已被电脑端撤销，请重新获取授权码。"
                else -> "中继隧道设备认证失败（$code）"
            })
        }
        return res
    }

    suspend fun probeP2pSignal(timeoutMs: Long = 5_000L): JSONObject {
        if (closed) throw RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开")
        val deferred = CompletableDeferred<JSONObject>()
        synchronized(lock) {
            if (closed) throw RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开")
            p2pDeferred = deferred
        }
        val payload = JSONObject().put("kind", "probe").toString().toByteArray(Charsets.UTF_8)
        sendEncrypted(RelayInnerFrame(RelayInnerFrameType.P2P_SIGNAL, RelayFrameFlags.END_STREAM, 0L, payload))
        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            synchronized(lock) { if (p2pDeferred === deferred) p2pDeferred = null }
            throw RelayException("P2P_SIGNAL_TIMEOUT", "P2P 探测超时")
        }
    }

    suspend fun httpRequest(
        method: String,
        path: String,
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        timeoutMs: Long = 35_000L,
        allowConditionalCache: Boolean = false,
        cacheScopeKey: String? = null,
    ): RelayHttpResponse {
        if (closed) throw RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开")
        val upperMethod = method.uppercase()
        val reqHeaders = mutableMapOf<String, String>()
        headers.forEach { (k, v) -> reqHeaders[k.lowercase()] = v }

        val cacheKey = if (allowConditionalCache && upperMethod == "GET") {
            "${cacheScopeKey.orEmpty()}|$upperMethod|$path"
        } else null
        val cachedEntry = cacheKey?.let { synchronized(lock) { etagCache[it] } }
        if (cacheKey != null) {
            reqHeaders["x-agent-hub-etag"] = "1"
        }
        if (cachedEntry != null && "if-none-match" !in reqHeaders) {
            reqHeaders["if-none-match"] = cachedEntry.etag
        }

        val rawBody = body ?: ByteArray(0)
        var wireBody = rawBody
        var bodyFlag = RelayFrameFlags.NONE
        val ct = reqHeaders["content-type"].orEmpty().lowercase()
        val isCredential = path.startsWith("/connection/claim")
        val isBinary = path.startsWith("/v1/uploads/chunk") ||
            path.startsWith("/v1/file-transfers/content") ||
            path.startsWith("/v1/attachments") ||
            path.startsWith("/v1/voice/transcribe") ||
            ct.startsWith("application/octet-stream") || ct.startsWith("image/") ||
            ct.startsWith("audio/") || ct.startsWith("video/")
        if (rawBody.size >= 512 && !isCredential && !isBinary && negotiatedEncoding == "gzip") {
            val gz = RelayGzip.compress(rawBody)
            if (gz.size < rawBody.size) {
                wireBody = gz
                bodyFlag = RelayFrameFlags.COMPRESSED_GZIP
            }
        }

        val headersJson = JSONObject()
        reqHeaders.forEach { (k, v) -> headersJson.put(k, v) }
        val headPayload = JSONObject()
            .put("method", upperMethod)
            .put("path", path)
            .put("headers", headersJson)
            .toString()
            .toByteArray(Charsets.UTF_8)

        val deferred = CompletableDeferred<RelayHttpResponse>()
        val stream = synchronized(lock) {
            if (closed) throw RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开")
            val sid = nextStreamId
            nextStreamId += 2L
            PendingStream(sid, cacheKey, cachedEntry, deferred).also { streams[sid] = it }
        }

        val hasBody = rawBody.isNotEmpty()
        try {
            synchronized(lock) { stream.dispatched = true }
            sendEncrypted(
                RelayInnerFrame(
                    frameType = RelayInnerFrameType.HTTP_REQ_HEAD,
                    flags = if (hasBody) RelayFrameFlags.NONE else RelayFrameFlags.END_STREAM,
                    streamId = stream.streamId,
                    payload = headPayload,
                ),
            )
        } catch (err: Exception) {
            synchronized(lock) {
                stream.settled = true
                streams.remove(stream.streamId)
            }
            throw err
        }

        if (hasBody) {
            ioScope.launch {
                var offset = 0
                while (offset < wireBody.size) {
                    if (closed || synchronized(lock) { stream.settled }) return@launch
                    val chunkLen = minOf(RelayProtocolConstants.MAX_INNER_PAYLOAD_BYTES, wireBody.size - offset)
                    val isLast = offset + chunkLen >= wireBody.size
                    val chunk = wireBody.copyOfRange(offset, offset + chunkLen)
                    offset += chunkLen
                    try {
                        consumeSendWindow(stream.streamId, chunkLen)
                        if (closed || synchronized(lock) { stream.settled }) return@launch
                        sendEncrypted(
                            RelayInnerFrame(
                                frameType = RelayInnerFrameType.HTTP_REQ_BODY,
                                flags = if (isLast) (bodyFlag or RelayFrameFlags.END_STREAM) else bodyFlag,
                                streamId = stream.streamId,
                                payload = chunk,
                            ),
                        )
                    } catch (_: Exception) {
                        abortStream(stream.streamId, "CLIENT_ABORT")
                        return@launch
                    }
                }
            }
        }

        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            abortStream(stream.streamId, "TIMEOUT")
            throw RelayException("OPERATION_OUTCOME_UNKNOWN", "请求超时且已发出，结果未知，请查询原操作状态", dispatched = true)
        } catch (cancel: kotlinx.coroutines.CancellationException) {
            abortStream(stream.streamId, "CLIENT_ABORT")
            throw cancel
        }
    }

    private fun sendEncrypted(frame: RelayInnerFrame) {
        if (closed) throw RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开")
        val packet = channel.encryptInnerFrame(frame)
        sendBinary(packet)
    }

    private suspend fun consumeSendWindow(streamId: Long, uncompressedBytes: Int) {
        if (uncompressedBytes <= 0) return
        val waiter: CompletableDeferred<Unit>? = synchronized(lock) {
            val s = streams[streamId]
            if (closed || s == null || s.settled) throw RelayException("RELAY_TUNNEL_CLOSED", "STREAM_CLOSED")
            if (sessionSendWindow >= uncompressedBytes && s.sendWindow >= uncompressedBytes) {
                sessionSendWindow -= uncompressedBytes
                s.sendWindow -= uncompressedBytes
                null
            } else {
                CompletableDeferred<Unit>().also { windowWaiters.add(WindowWaiter(streamId, uncompressedBytes, it)) }
            }
        }
        waiter?.await()
    }

    private fun flushWindowWaitersLocked(): List<CompletableDeferred<Unit>> {
        val ready = mutableListOf<CompletableDeferred<Unit>>()
        var progressed = true
        while (progressed && windowWaiters.isNotEmpty()) {
            progressed = false
            val iter = windowWaiters.iterator()
            while (iter.hasNext()) {
                val w = iter.next()
                val s = streams[w.streamId]
                if (s == null || s.settled) {
                    iter.remove()
                    w.ready.completeExceptionally(RelayException("RELAY_TUNNEL_CLOSED", "STREAM_CLOSED"))
                    continue
                }
                if (sessionSendWindow >= w.bytes && s.sendWindow >= w.bytes) {
                    sessionSendWindow -= w.bytes
                    s.sendWindow -= w.bytes
                    iter.remove()
                    ready.add(w.ready)
                    progressed = true
                    break
                }
            }
        }
        return ready
    }

    private fun refundCreditOnce(stream: PendingStream, sessionOnly: Boolean) {
        val amount = synchronized(lock) {
            val n = stream.unconsumedBytes
            stream.unconsumedBytes = 0
            n
        }
        if (amount <= 0 || closed) return
        val inc = RelayCodec.uint32be(amount.toLong())
        runCatching {
            sendEncrypted(RelayInnerFrame(RelayInnerFrameType.STREAM_WINDOW, RelayFrameFlags.NONE, 0L, inc))
            if (!sessionOnly) {
                sendEncrypted(RelayInnerFrame(RelayInnerFrameType.STREAM_WINDOW, RelayFrameFlags.NONE, stream.streamId, inc))
            }
        }
    }

    fun abortStream(streamId: Long, reason: String) {
        val stream = synchronized(lock) {
            val s = streams[streamId]
            if (s == null || s.settled) return
            s.settled = true
            streams.remove(streamId)
            s
        }
        refundCreditOnce(stream, sessionOnly = true)
        if (!closed) {
            runCatching {
                val payload = JSONObject().put("reason", reason).toString().toByteArray(Charsets.UTF_8)
                sendEncrypted(RelayInnerFrame(RelayInnerFrameType.STREAM_ABORT, RelayFrameFlags.END_STREAM, streamId, payload))
            }
        }
        val err = if (stream.dispatched && reason == "TIMEOUT") {
            RelayException("OPERATION_OUTCOME_UNKNOWN", "请求超时且已发出，结果未知", dispatched = true)
        } else {
            RelayException(reason, "中继请求中止（$reason）", dispatched = stream.dispatched)
        }
        stream.deferred.completeExceptionally(err)
    }

    fun handleIncomingBinaryPacket(packet: ByteArray) {
        if (closed) return
        val frame = try {
            channel.decryptOuterPacket(packet)
        } catch (err: RelayException) {
            close(err.code, notifyGateway = true)
            return
        } catch (_: Exception) {
            close("RELAY_AEAD_AUTH_FAILED", notifyGateway = true)
            return
        }

        when (frame.frameType) {
            RelayInnerFrameType.PING_PONG -> {
                if ((frame.flags and RelayFrameFlags.PONG) == 0) {
                    runCatching {
                        sendEncrypted(RelayInnerFrame(RelayInnerFrameType.PING_PONG, RelayFrameFlags.PONG, 0L, frame.payload))
                    }
                }
            }
            RelayInnerFrameType.TUNNEL_AUTH -> {
                val parsed = runCatching { JSONObject(frame.payload.toString(Charsets.UTF_8)) }
                    .getOrElse { JSONObject().put("ok", false).put("code", "PROTOCOL_ERROR") }
                val d = synchronized(lock) { authDeferred.also { authDeferred = null } }
                d?.complete(parsed)
            }
            RelayInnerFrameType.P2P_SIGNAL -> {
                val parsed = runCatching { JSONObject(frame.payload.toString(Charsets.UTF_8)) }
                    .getOrElse { JSONObject().put("code", "PROTOCOL_ERROR") }
                val d = synchronized(lock) { p2pDeferred.also { p2pDeferred = null } }
                d?.complete(parsed)
            }
            RelayInnerFrameType.STREAM_WINDOW -> {
                if (frame.payload.size != 4) return
                val inc = RelayCodec.readUInt32BE(frame.payload, 0).toInt()
                val ready = synchronized(lock) {
                    if (frame.streamId == 0L) {
                        sessionSendWindow = minOf(RelayProtocolConstants.SESSION_WINDOW_BYTES, sessionSendWindow + inc)
                    } else {
                        streams[frame.streamId]?.let { s ->
                            s.sendWindow = minOf(RelayProtocolConstants.STREAM_WINDOW_BYTES, s.sendWindow + inc)
                        }
                    }
                    flushWindowWaitersLocked()
                }
                ready.forEach { it.complete(Unit) }
            }
            RelayInnerFrameType.STREAM_ABORT -> {
                val stream = synchronized(lock) {
                    val s = streams[frame.streamId]
                    if (s == null || s.settled) return
                    s.settled = true
                    streams.remove(frame.streamId)
                    s
                }
                refundCreditOnce(stream, sessionOnly = true)
                val reason = runCatching { JSONObject(frame.payload.toString(Charsets.UTF_8)).optString("reason", "STREAM_ABORTED") }
                    .getOrDefault("STREAM_ABORTED")
                stream.deferred.completeExceptionally(RelayException(reason, "中继请求中止（$reason）", dispatched = stream.dispatched))
            }
            RelayInnerFrameType.HTTP_RES_HEAD -> {
                val stream = synchronized(lock) { streams[frame.streamId]?.takeIf { !it.settled } } ?: return
                val parsed = try {
                    JSONObject(frame.payload.toString(Charsets.UTF_8))
                } catch (_: Exception) {
                    abortStream(frame.streamId, "PROTOCOL_ERROR")
                    return
                }
                synchronized(lock) {
                    stream.statusCode = parsed.optInt("statusCode", 500)
                    val hdrs = parsed.optJSONObject("headers")
                    hdrs?.keys()?.forEach { k ->
                        val v = hdrs.opt(k)
                        if (v is String) stream.headers[k.lowercase()] = v
                    }
                }
                if ((frame.flags and RelayFrameFlags.END_STREAM) != 0) {
                    finishResponseStream(stream)
                }
            }
            RelayInnerFrameType.HTTP_RES_BODY -> {
                val stream = synchronized(lock) { streams[frame.streamId]?.takeIf { !it.settled } }
                if (stream == null) {
                    if (frame.payload.isNotEmpty() && !closed) {
                        val inc = RelayCodec.uint32be(frame.payload.size.toLong())
                        runCatching {
                            sendEncrypted(RelayInnerFrame(RelayInnerFrameType.STREAM_WINDOW, RelayFrameFlags.NONE, 0L, inc))
                        }
                    }
                    return
                }
                val exceeded = synchronized(lock) {
                    stream.totalCompressedBytes += frame.payload.size
                    if (stream.totalCompressedBytes > RelayProtocolConstants.MAX_RESPONSE_JSON_BYTES * 2) return@synchronized true
                    if ((frame.flags and RelayFrameFlags.COMPRESSED_ZSTD) != 0) {
                        stream.compressionFlag = RelayFrameFlags.COMPRESSED_ZSTD
                    } else if ((frame.flags and RelayFrameFlags.COMPRESSED_GZIP) != 0) {
                        stream.compressionFlag = RelayFrameFlags.COMPRESSED_GZIP
                    }
                    if (frame.payload.isNotEmpty()) {
                        stream.bodyChunks.add(frame.payload)
                        stream.unconsumedBytes += frame.payload.size
                    }
                    false
                }
                if (exceeded) {
                    abortStream(stream.streamId, "BODY_TOO_LARGE")
                    return
                }
                if (frame.payload.isNotEmpty()) {
                    refundCreditOnce(stream, sessionOnly = false)
                }
                if ((frame.flags and RelayFrameFlags.END_STREAM) != 0) {
                    finishResponseStream(stream)
                }
            }
            else -> Unit
        }
    }

    private fun finishResponseStream(stream: PendingStream) {
        val (statusCode, headers, chunks, compFlag, dispatched) = synchronized(lock) {
            if (stream.settled) return
            stream.settled = true
            streams.remove(stream.streamId)
            Tuple5(stream.statusCode ?: 200, stream.headers.toMap(), stream.bodyChunks.toList(), stream.compressionFlag, stream.dispatched)
        }
        val raw = ByteArrayOutputStream().apply { chunks.forEach { write(it) } }.toByteArray()
        val body = try {
            when (compFlag) {
                RelayFrameFlags.COMPRESSED_GZIP -> RelayGzip.decompress(raw, RelayProtocolConstants.MAX_RESPONSE_JSON_BYTES)
                RelayFrameFlags.COMPRESSED_ZSTD -> throw RelayException("PROTOCOL_ERROR", "ZSTD_UNSUPPORTED")
                else -> {
                    if (raw.size > RelayProtocolConstants.MAX_RESPONSE_JSON_BYTES) {
                        throw RelayException("BODY_TOO_LARGE", "响应内容超过安全上限")
                    }
                    raw
                }
            }
        } catch (err: Exception) {
            stream.deferred.completeExceptionally(err)
            return
        }

        if (stream.cacheKey != null) {
            if (statusCode == 304 && stream.cachedEntry != null) {
                stream.deferred.complete(
                    RelayHttpResponse(
                        statusCode = stream.cachedEntry.statusCode,
                        headers = stream.cachedEntry.headers,
                        body = stream.cachedEntry.body,
                        fromCache304 = true,
                        dispatched = dispatched,
                    ),
                )
                return
            }
            val etag = headers["etag"]
            if (statusCode == 200 && !etag.isNullOrEmpty()) {
                synchronized(lock) {
                    if (etagCache.size > 64) etagCache.clear()
                    etagCache[stream.cacheKey] = CachedEtag(etag, 200, headers, body)
                }
            }
        }

        stream.deferred.complete(RelayHttpResponse(statusCode, headers, body, fromCache304 = false, dispatched = dispatched))
    }

    private data class Tuple5<A, B, C, D, E>(val a: A, val b: B, val c: C, val d: D, val e: E)

    fun close(code: String = "CLIENT_CLOSED", notifyGateway: Boolean = true) {
        val (aDef, pDef, pending, waiters) = synchronized(lock) {
            if (closed) return
            closed = true
            val a = authDeferred.also { authDeferred = null }
            val p = p2pDeferred.also { p2pDeferred = null }
            val s = streams.values.toList().onEach { it.settled = true }
            streams.clear()
            val w = windowWaiters.toList()
            windowWaiters.clear()
            Tuple4(a, p, s, w)
        }
        val err = RelayException("RELAY_TUNNEL_CLOSED", "中继隧道已断开（$code）")
        aDef?.completeExceptionally(err)
        pDef?.completeExceptionally(err)
        waiters.forEach { it.ready.completeExceptionally(err) }
        pending.forEach { s ->
            if (s.dispatched) {
                s.deferred.completeExceptionally(RelayException("OPERATION_OUTCOME_UNKNOWN", "请求已发出但连接中断（$code）", dispatched = true))
            } else {
                s.deferred.completeExceptionally(err)
            }
        }
        if (notifyGateway) sendCloseControl(code)
    }

    private data class Tuple4<A, B, C, D>(val a: A, val b: B, val c: C, val d: D)
}

class RelayGatewayClient(
    val relayUrl: String,
    roomSecret: String,
    private val accessToken: String?,
) {
    val roomKeys: DerivedRelayRoomKeys = RelayCrypto.deriveRoomKeys(roomSecret, relayUrl)
    private val lock = Any()
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .build()

    private var ws: WebSocket? = null
    @Volatile
    private var admitted = false
    @Volatile
    private var closed = false
    private val peers = mutableMapOf<String, RelayHostPresence>()
    private val tunnels = mutableMapOf<String, RelayE2eeTunnelClient>()

    private data class PendingOpen(
        val clientReqId: String,
        val targetHostId: String,
        val expectedTarget: RelayMachineTarget?,
        val expectedFingerprint: String?,
        val clientEph: EphemeralX25519Pair,
        val clientNonce16: ByteArray,
        val clientCaps: List<String>,
        val deferred: CompletableDeferred<RelayE2eeTunnelClient>,
    )

    private val pendingOpens = mutableMapOf<String, PendingOpen>()
    private var connectDeferred: CompletableDeferred<List<RelayHostPresence>>? = null

    val isConnected: Boolean get() = !closed && admitted && ws != null

    suspend fun connect(timeoutMs: Long = 10_000L): List<RelayHostPresence> {
        if (isConnected) return synchronized(lock) { peers.values.toList() }
        val wsUrl = RelayCodec.relayOriginToWsUrl(relayUrl, "/relay/v1/client")
        val reqBuilder = Request.Builder().url(wsUrl)
        accessToken?.trim()?.takeIf { it.isNotEmpty() }?.let {
            // NEVER put accessToken in URL query string; HTTP Header only.
            reqBuilder.header("Authorization", "Bearer $it")
        }
        val deferred = CompletableDeferred<List<RelayHostPresence>>()
        synchronized(lock) {
            closed = false
            admitted = false
            connectDeferred = deferred
        }
        val socket = httpClient.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                handleTextMessage(text)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                handleBinaryMessage(bytes.toByteArray())
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                handleDisconnect(reason.ifEmpty { "WS_CLOSED_$code" })
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handleDisconnect(reason.ifEmpty { "WS_CLOSED_$code" })
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val msg = response?.let { "HTTP_${it.code}" } ?: (t.message ?: "WS_FAILURE")
                handleDisconnect(msg)
            }
        })
        synchronized(lock) { ws = socket }

        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            close()
            throw RelayException("RELAY_UNREACHABLE", "连接中继服务超时")
        }
    }

    private fun sendText(json: JSONObject) {
        val socket = synchronized(lock) { if (closed) null else ws } ?: return
        socket.send(json.toString())
    }

    private fun sendBinary(bytes: ByteArray) {
        val socket = synchronized(lock) { if (closed) null else ws } ?: return
        socket.send(bytes.toByteString(0, bytes.size))
    }

    private fun handleBinaryMessage(packet: ByteArray) {
        if (packet.size < RelayProtocolConstants.OUTER_AAD_BYTES + RelayProtocolConstants.GCM_TAG_BYTES) return
        val tidHex = RelayCodec.bytesToHexLower(packet.copyOfRange(1, 17))
        val tunnel = synchronized(lock) { tunnels[tidHex] }
        tunnel?.handleIncomingBinaryPacket(packet)
    }

    private fun handleTextMessage(text: String) {
        val msg = try { JSONObject(text) } catch (_: Exception) { return }
        when (msg.optString("type")) {
            "challenge" -> {
                val ch32 = RelayCodec.base64UrlDecode(msg.optString("challenge"), 32)
                val conn16 = RelayCodec.base64UrlDecode(msg.optString("wsConnId"), 16)
                if (ch32 == null || conn16 == null) {
                    finishConnect(error = RelayException("RELAY_AUTH_FAILED", "INVALID_CHALLENGE"))
                    close()
                    return
                }
                val tsMs = System.currentTimeMillis()
                val sig = RelayCrypto.signRoomAdmission(roomKeys, ch32, conn16, relayUrl, tsMs)
                sendText(
                    JSONObject()
                        .put("type", "client_admit")
                        .put("roomId", roomKeys.roomId)
                        .put("roomAdmitPub", RelayCodec.base64UrlEncode(roomKeys.roomAdmitPub32))
                        .put("timestampMs", tsMs)
                        .put("roomAdmitSig", RelayCodec.base64UrlEncode(sig)),
                )
            }
            "error" -> {
                val code = msg.optString("code", "RELAY_AUTH_FAILED")
                val detail = msg.optString("message", code)
                finishConnect(error = RelayException(code, "$code: $detail"))
            }
            "admitted" -> {
                admitted = true
            }
            "peer_list" -> {
                val parsed = mutableMapOf<String, RelayHostPresence>()
                val arr = msg.optJSONArray("peers") ?: JSONArray()
                for (i in 0 until arr.length()) {
                    runCatching { RelayHostPresence.fromJson(arr.getJSONObject(i)) }.getOrNull()?.let {
                        parsed[it.hostId] = it
                    }
                }
                val list = synchronized(lock) {
                    peers.clear()
                    peers.putAll(parsed)
                    peers.values.toList()
                }
                finishConnect(peers = list)
            }
            "peer_online" -> {
                msg.optJSONObject("peer")?.let { raw ->
                    runCatching { RelayHostPresence.fromJson(raw) }.getOrNull()?.let { p ->
                        synchronized(lock) { peers[p.hostId] = p }
                    }
                }
            }
            "peer_offline" -> {
                val hid = msg.optString("hostId")
                if (hid.isNotEmpty()) synchronized(lock) { peers.remove(hid) }
            }
            "tunnel_accept" -> handleTunnelAccept(msg)
            "tunnel_reject" -> {
                val reqId = msg.optString("clientReqId")
                val pending = synchronized(lock) { pendingOpens.remove(reqId) } ?: return
                val code = msg.optString("code", "RELAY_HANDSHAKE_FAILED")
                pending.deferred.completeExceptionally(
                    RelayException(code, if (code == "RELAY_PEER_OFFLINE") "目标电脑当前不在线" else "端到端握手被拒绝（$code）"),
                )
            }
            "tunnel_close" -> {
                val tid = RelayCodec.base64UrlDecode(msg.optString("relayTunnelId"), 16) ?: return
                val hex = RelayCodec.bytesToHexLower(tid)
                val t = synchronized(lock) { tunnels.remove(hex) }
                t?.close(msg.optString("code", "PEER_CLOSED"), notifyGateway = false)
            }
        }
    }

    private fun finishConnect(peers: List<RelayHostPresence>? = null, error: Throwable? = null) {
        val d = synchronized(lock) { connectDeferred.also { connectDeferred = null } } ?: return
        if (error != null) d.completeExceptionally(error) else d.complete(peers.orEmpty())
    }

    suspend fun openTunnel(
        targetHostId: String,
        expectedTarget: RelayMachineTarget? = null,
        expectedFingerprint: String? = null,
        timeoutMs: Long = 12_000L,
    ): RelayE2eeTunnelClient {
        if (!isConnected) connect(timeoutMs)
        val clientReqId = RelayCodec.base64UrlEncode(RelayCrypto.randomBytes(12))
        val clientEph = RelayCrypto.generateEphemeralX25519()
        val clientNonce16 = RelayCrypto.randomBytes(16)
        val clientCaps = listOf("enc:gzip", "relay-e2ee:v1")
        val deferred = CompletableDeferred<RelayE2eeTunnelClient>()
        synchronized(lock) {
            pendingOpens[clientReqId] = PendingOpen(
                clientReqId, targetHostId, expectedTarget, expectedFingerprint?.lowercase(),
                clientEph, clientNonce16, clientCaps, deferred,
            )
        }
        sendText(
            JSONObject()
                .put("type", "tunnel_open")
                .put("clientReqId", clientReqId)
                .put("targetHostId", targetHostId)
                .put("clientEphPub", RelayCodec.base64UrlEncode(clientEph.publicKey32))
                .put("clientNonce", RelayCodec.base64UrlEncode(clientNonce16))
                .put("clientCaps", JSONArray(clientCaps)),
        )
        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            synchronized(lock) { pendingOpens.remove(clientReqId) }
            throw RelayException("RELAY_HANDSHAKE_FAILED", "RELAY_HANDSHAKE_TIMEOUT")
        }
    }

    private fun handleTunnelAccept(msg: JSONObject) {
        val reqId = msg.optString("clientReqId")
        val pending = synchronized(lock) { pendingOpens.remove(reqId) } ?: return
        val tid16 = RelayCodec.base64UrlDecode(msg.optString("relayTunnelId"), 16)
        val hostEph32 = RelayCodec.base64UrlDecode(msg.optString("hostEphPub"), 32)
        val hostNonce16 = RelayCodec.base64UrlDecode(msg.optString("hostNonce"), 16)
        val hostSig = RelayCodec.base64UrlDecode(msg.optString("hostSig"))
        val hostFin32 = RelayCodec.base64UrlDecode(msg.optString("hostFinished"), 32)
        val certPem = msg.optString("certPem")
        val targetObj = msg.optJSONObject("target")
        if (tid16 == null || hostEph32 == null || hostNonce16 == null || hostSig == null ||
            hostFin32 == null || certPem.isEmpty() || targetObj == null) {
            pending.deferred.completeExceptionally(RelayException("RELAY_HANDSHAKE_FAILED", "MALFORMED_TUNNEL_ACCEPT"))
            return
        }
        val hostCapsArr = msg.optJSONArray("hostCaps") ?: JSONArray()
        val hostCaps = (0 until hostCapsArr.length()).mapNotNull { hostCapsArr.optString(it).takeIf { s -> s.isNotEmpty() } }

        try {
            val target = RelayMachineTarget.fromJson(targetObj)
            val (_, certFp) = RelayCrypto.parseLeafCertificatePem(certPem)
            if (target.hostId != pending.targetHostId || (pending.expectedTarget != null && target != pending.expectedTarget)) {
                throw RelayException("TARGET_MISMATCH", "电脑运行时身份不匹配")
            }
            if (pending.expectedFingerprint != null && certFp != pending.expectedFingerprint) {
                throw RelayException("TLS_CERT_CHANGED", "已配对电脑证书指纹已变化，已停止连接")
            }
            val sharedSecret = RelayCrypto.computeX25519SharedSecret(pending.clientEph, hostEph32)
            val tunnelKeys = RelayCrypto.deriveTunnelKeys(
                canonicalOrigin = relayUrl,
                roomId = roomKeys.roomId,
                roomE2eePsk32 = roomKeys.roomE2eePsk32,
                target = target,
                relayTunnelId16 = tid16,
                clientEphPub32 = pending.clientEph.publicKey32,
                clientNonce16 = pending.clientNonce16,
                hostEphPub32 = hostEph32,
                hostNonce16 = hostNonce16,
                hostCertFingerprintHex = certFp,
                clientCaps = pending.clientCaps,
                hostCaps = hostCaps,
                x25519SharedSecret32 = sharedSecret,
            )
            val sigFp = RelayCrypto.verifyWithHostCertPem(certPem, tunnelKeys.transcript, hostSig)
            if (sigFp != certFp) {
                throw RelayException("RELAY_HANDSHAKE_FAILED", "CERT_FINGERPRINT_MISMATCH")
            }
            if (!RelayCrypto.constantTimeEqual(tunnelKeys.hostFinished32, hostFin32)) {
                throw RelayException("RELAY_HANDSHAKE_FAILED", "HOST_FINISHED_MISMATCH")
            }

            val negotiatedEncoding = if ("enc:gzip" in hostCaps) "gzip" else "identity"
            val channel = RelayAeadChannel(tid16, tunnelKeys)
            val tidB64 = RelayCodec.base64UrlEncode(tid16)
            val tidHex = RelayCodec.bytesToHexLower(tid16)
            val tunnel = RelayE2eeTunnelClient(
                relayTunnelId16 = tid16,
                hostCertPem = certPem,
                hostFingerprint = certFp,
                hostTarget = target,
                negotiatedEncoding = negotiatedEncoding,
                channel = channel,
                sendBinary = { sendBinary(it) },
                sendCloseControl = { code ->
                    sendText(JSONObject().put("type", "tunnel_close").put("relayTunnelId", tidB64).put("code", code))
                    synchronized(lock) { tunnels.remove(tidHex) }
                },
            )
            synchronized(lock) { tunnels[tidHex] = tunnel }
            tunnel.sendFinished(tunnelKeys.clientFinished32)
            pending.deferred.complete(tunnel)
        } catch (err: Exception) {
            sendText(JSONObject().put("type", "tunnel_close").put("relayTunnelId", RelayCodec.base64UrlEncode(tid16)).put("code", "HANDSHAKE_FAILED"))
            pending.deferred.completeExceptionally(err)
        }
    }

    private fun handleDisconnect(reason: String) {
        val (opens, active) = synchronized(lock) {
            admitted = false
            val o = pendingOpens.values.toList()
            pendingOpens.clear()
            val t = tunnels.values.toList()
            tunnels.clear()
            o to t
        }
        finishConnect(error = RelayException("RELAY_UNREACHABLE", "无法连接中继服务：$reason"))
        opens.forEach { it.deferred.completeExceptionally(RelayException("RELAY_UNREACHABLE", reason)) }
        active.forEach { it.close(reason, notifyGateway = false) }
    }

    fun close() {
        val socket = synchronized(lock) {
            if (closed) return
            closed = true
            admitted = false
            ws.also { ws = null }
        }
        handleDisconnect("CLIENT_CLOSED")
        socket?.close(1000, "CLIENT_CLOSED")
        httpClient.dispatcher.executorService.shutdown()
        httpClient.connectionPool.evictAll()
    }
}

data class RelayPairingResult(
    val descriptor: RelayHostDescriptor,
    val client: MobileClient,
    val workspace: MobileWorkspace,
    val deviceToken: String,
)

object RelayTransportManager {
    private val lock = Any()
    private var gatewayKey: String? = null
    private var gateway: RelayGatewayClient? = null
    private val authenticatedTunnels = mutableMapOf<String, RelayE2eeTunnelClient>()

    fun shouldUseRelay(client: MobileClient): Boolean {
        if (MobileClient.isRelaySyntheticEndpoint(client.endpoint)) return true
        val route = client.relayRoute ?: return false
        if (!route.active) return false
        val snap = RelaySettingsStore.snapshot()
        return snap.networkMode == RelayNetworkMode.RELAY && snap.isConfigured
    }

    fun canHybridFallback(client: MobileClient): Boolean {
        if (MobileClient.isRelaySyntheticEndpoint(client.endpoint)) return false
        val route = client.relayRoute ?: return false
        if (!route.active) return false
        val snap = RelaySettingsStore.snapshot()
        return snap.networkMode == RelayNetworkMode.HYBRID && snap.isConfigured
    }

    fun invalidateAll() {
        val (oldGw, oldTunnels) = synchronized(lock) {
            val gw = gateway.also { gateway = null; gatewayKey = null }
            val ts = authenticatedTunnels.values.toList()
            authenticatedTunnels.clear()
            gw to ts
        }
        oldTunnels.forEach { it.close("CONFIG_CHANGED", notifyGateway = true) }
        oldGw?.close()
    }

    fun invalidateHost(hostId: String) {
        val toClose = synchronized(lock) {
            val keys = authenticatedTunnels.keys.filter { "|$hostId|" in it }
            keys.mapNotNull { authenticatedTunnels.remove(it) }
        }
        toClose.forEach { it.close("HOST_INVALIDATED", notifyGateway = true) }
    }

    private suspend fun ensureGateway(snap: RelaySettingsSnapshot): RelayGatewayClient {
        if (!snap.isConfigured) throw RelayException("RELAY_ROOM_REQUIRED", "尚未配置中继服务与房间口令")
        val key = "${snap.relayUrl}|${snap.roomId}|${snap.configRevision}"
        synchronized(lock) {
            if (gatewayKey == key && gateway?.isConnected == true) return gateway!!
        }
        val next = RelayGatewayClient(snap.relayUrl, snap.roomSecret, snap.accessToken.takeIf { it.isNotEmpty() })
        next.connect(10_000L)
        val replaced = synchronized(lock) {
            val old = gateway
            gateway = next
            gatewayKey = key
            authenticatedTunnels.clear()
            old
        }
        replaced?.close()
        return next
    }

    private suspend fun ensureAuthenticatedTunnel(
        client: MobileClient,
        deviceToken: String,
        snap: RelaySettingsSnapshot,
    ): RelayE2eeTunnelClient {
        if (deviceToken.isEmpty()) throw HostReadError("缺少已授权设备凭据，请重新配对电脑。", status = 401)
        val scope = client.scope ?: client.codexDirect?.target ?: throw HostReadError("未绑定电脑运行时身份")
        val fp = client.codexDirect?.fingerprint?.lowercase()
            ?: throw HostReadError("缺少已配对电脑证书指纹")
        val tunnelKey = "${snap.relayUrl}|${snap.roomId}|${snap.configRevision}|${client.id}|$fp|${deviceToken.take(8)}"
        synchronized(lock) {
            authenticatedTunnels[tunnelKey]?.takeIf { !it.isClosed }?.let { return it }
        }
        val gw = ensureGateway(snap)
        val target = RelayMachineTarget.fromTargetScope(scope)
        val tunnel = gw.openTunnel(client.id, expectedTarget = target, expectedFingerprint = fp, timeoutMs = 12_000L)
        try {
            tunnel.authenticateDevice(deviceToken, target, timeoutMs = 10_000L)
        } catch (err: Exception) {
            tunnel.close("AUTH_FAILED", notifyGateway = true)
            throw err
        }
        val replaced = synchronized(lock) { authenticatedTunnels.put(tunnelKey, tunnel) }
        replaced?.close("REPLACED", notifyGateway = true)
        return tunnel
    }

    suspend fun executeHttp(
        client: MobileClient,
        deviceToken: String,
        method: String,
        path: String,
        query: Map<String, String> = emptyMap(),
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        timeoutMs: Long = 35_000L,
        allowConditionalCache: Boolean = false,
    ): RelayHttpResponse {
        val snap = RelaySettingsStore.snapshot()
        if (!snap.isConfigured) {
            throw RelayException("RELAY_ROOM_REQUIRED", "未配置中继服务，请先在「设置 → 中继与网络模式」配置。")
        }
        val normalizedPath = if (path.startsWith("/")) path else "/$path"
        val encodedQuery = query.entries.joinToString("&") { (k, v) ->
            URLEncoder.encode(k, "UTF-8") + "=" + URLEncoder.encode(v, "UTF-8")
        }
        val fullPath = if (encodedQuery.isEmpty()) normalizedPath else "$normalizedPath?$encodedQuery"
        val reqHeaders = mutableMapOf<String, String>()
        headers.forEach { (k, v) -> reqHeaders[k.lowercase()] = v }
        if (deviceToken.isNotEmpty() && "authorization" !in reqHeaders) {
            reqHeaders["authorization"] = "Bearer $deviceToken"
        }
        val tunnel = ensureAuthenticatedTunnel(client, deviceToken, snap)
        val res = try {
            tunnel.httpRequest(
                method = method,
                path = fullPath,
                headers = reqHeaders,
                body = body,
                timeoutMs = timeoutMs,
                allowConditionalCache = allowConditionalCache,
                cacheScopeKey = "${client.id}|${client.scope?.agentId.orEmpty()}|${client.scope?.workspaceId.orEmpty()}|${client.scope?.runtimeId.orEmpty()}",
            )
        } catch (err: RelayException) {
            if (err.code == "RELAY_TUNNEL_CLOSED") invalidateHost(client.id)
            throw err
        }
        if (res.statusCode == 401 || res.statusCode == 403) invalidateHost(client.id)
        return res
    }

    /** Pure-relay E2EE pairing: enforces mandatory out-of-band fingerprint confirmation before sending credentials. */
    suspend fun pairViaRelay(
        presence: RelayHostPresence,
        rawHostKey: String,
        confirmedFingerprint: String,
        identity: EasyWorkIdentity,
        customName: String = "",
    ): RelayPairingResult {
        val snap = RelaySettingsStore.snapshot()
        if (!snap.isConfigured) throw RelayException("RELAY_ROOM_REQUIRED", "请先配置中继服务与房间口令")
        val expectedFp = presence.fingerprint.lowercase()
        if (confirmedFingerprint.lowercase() != expectedFp) {
            throw RelayException("FINGERPRINT_NOT_CONFIRMED", "首次经中继配对前，请先与电脑端核对并确认证书指纹。")
        }
        val hostKey = (AccessGrantShareParser.extractCode(rawHostKey.trim()) ?: rawHostKey.trim()).trim()
        if (hostKey.isEmpty()) throw CodexHostKeyRequired()
        val minLen = if (AccessGrantShareParser.isAccessGrantCode(hostKey)) 20 else 32
        if (hostKey.length !in minLen..512 || hostKey.any(Char::isWhitespace)) {
            throw HostReadError("请输入这台电脑的有效授权码或 Host Key")
        }

        val gw = ensureGateway(snap)
        val tunnel = gw.openTunnel(
            targetHostId = presence.hostId,
            expectedTarget = presence.target,
            expectedFingerprint = expectedFp,
            timeoutMs = 12_000L,
        )
        try {
            // 1. Read address-free /relay-host descriptor inside the E2EE tunnel.
            val descRes = tunnel.httpRequest("GET", "/relay-host", timeoutMs = 10_000L)
            if (descRes.statusCode != 200) {
                throw HostReadError("无法读取中继电脑描述信息（${descRes.statusCode}）", status = descRes.statusCode)
            }
            val descriptor = RelayHostDescriptor.fromJson(JSONObject(descRes.bodyText))
            if (descriptor.version != 1 || descriptor.target != presence.target ||
                descriptor.fingerprint.lowercase() != expectedFp ||
                tunnel.hostFingerprint.lowercase() != expectedFp) {
                throw RelayException("TLS_CERT_CHANGED", "电脑证书或运行时身份不匹配")
            }

            // 2. X25519 claim inside E2EE tunnel.
            val targetScope = descriptor.target.toTargetScope()
            val claim = JSONObject()
                .put("version", 1)
                .put("target", descriptor.target.toJson())
                .put("publicKey", identity.publicKey)
            require(CodexDiscoveryContract.validateNamed(claim.toString(), "privateClaim") == null)
            val claimRes = tunnel.httpRequest(
                method = "POST",
                path = "/connection/claim",
                headers = mapOf(
                    "authorization" to "Bearer $hostKey",
                    "content-type" to "application/json",
                    "accept" to "application/json",
                ),
                body = claim.toString().toByteArray(Charsets.UTF_8),
                timeoutMs = 15_000L,
            )
            if (claimRes.statusCode == 401 || claimRes.statusCode == 403) {
                val errCode = runCatching { JSONObject(claimRes.bodyText).optional("code") }.getOrNull()
                val msg = when (errCode) {
                    "AUTH_GRANT_EXPIRED" -> "该临时授权码已过期，请在电脑端重新生成。"
                    "AUTH_GRANT_REVOKED" -> "该授权码已被电脑端撤销。"
                    "AUTH_GRANT_CLAIM_LIMIT" -> "该授权码的使用次数已达上限。"
                    else -> if (claimRes.statusCode == 401) "授权码或 Host Key 不正确，请在电脑端核对后重试" else "此设备已撤销或未获得连接权限"
                }
                throw HostReadError(msg, status = claimRes.statusCode, errorCode = errCode)
            }
            if (claimRes.statusCode != 200 || claimRes.body.size > 8192) {
                throw HostReadError("经中继配对失败（HTTP ${claimRes.statusCode}）", status = claimRes.statusCode)
            }
            val deviceToken = CodexPrivateCrypto.open(claimRes.bodyText, targetScope, identity)

            // 3. Upgrade tunnel via TUNNEL_AUTH and verify /v1/workspace.
            tunnel.authenticateDevice(deviceToken, descriptor.target, timeoutMs = 10_000L)
            val wsRes = tunnel.httpRequest(
                method = "GET",
                path = "/v1/workspace?hostId=${URLEncoder.encode(descriptor.target.hostId, "UTF-8")}",
                headers = mapOf(
                    "authorization" to "Bearer $deviceToken",
                    "accept" to "application/json",
                    "x-agent-hub-approvals" to "mcp-v1",
                ),
                timeoutMs = 15_000L,
            )
            if (wsRes.statusCode != 200) {
                throw HostReadError("已配对但读取工作区失败（HTTP ${wsRes.statusCode}）", status = wsRes.statusCode)
            }
            val workspace = HostReadCodec.workspace(wsRes.bodyText)
            if (workspace.hostId != descriptor.target.hostId ||
                workspace.mode != "desktop-runtime" ||
                !sameScope(workspace.scope, targetScope)) {
                throw HostReadError("电脑运行时身份不匹配，未保存连接")
            }

            val relayRoute = RelayPeerRoute(
                relayUrl = snap.relayUrl,
                roomId = snap.roomId,
                configRevision = snap.configRevision,
                lastVerifiedAt = Instant.now().toString(),
                lastTransportUsed = "relay",
                active = true,
            )
            val resolvedName = customName.trim().ifEmpty { descriptor.name }
            val syntheticEndpoint = MobileClient.relaySyntheticEndpoint(descriptor.target.hostId)
            val client = MobileClient(
                id = descriptor.target.hostId,
                name = resolvedName,
                scope = targetScope,
                endpoint = syntheticEndpoint,
                online = true,
                mode = "desktop-runtime",
                isDemo = false,
                readerId = UUID.randomUUID().toString(),
                requiresReadTarget = true,
                codexDirect = PairedCodexConnection(targetScope, expectedFp, emptyList(), emptyList()),
                relayRoute = relayRoute,
                authorization = workspace.authorization,
                authorizationExpired = false,
            )
            return RelayPairingResult(descriptor, client, workspace, deviceToken)
        } finally {
            tunnel.close("PAIRING_DONE", notifyGateway = true)
        }
    }
}
