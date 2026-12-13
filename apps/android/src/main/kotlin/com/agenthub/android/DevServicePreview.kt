package com.agenthub.android

import android.annotation.SuppressLint
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.agenthub.core.TargetScope
import kotlinx.coroutines.*
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.net.URLEncoder
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal data class DevPreviewSource(
    val client: MobileClient,
    val threadId: String,
    val initialUrl: String = "http://localhost:5173",
)

internal data class DevPreviewReceipt(
    val id: String,
    val target: TargetScope,
    val threadId: String,
    val expiresAt: String,
)

internal object DevPreviewUrls {
    private val allowedHosts = setOf("localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]", "::1", "::")

    fun expandShortcut(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.isNotEmpty() && trimmed.all { it in '0'..'9' }) "http://localhost:$trimmed" else trimmed
    }

    /** Strictly validates a local HTTP dev service URL with explicit port >= 1024 and strips fragment. */
    fun validateAndNormalize(raw: String): URI {
        val expanded = expandShortcut(raw)
        val parsed = runCatching { URI(expanded) }.getOrNull()
            ?: throw CodexCommandError("仅支持带明确端口的本地 HTTP DEV 地址。", appOwnedCopy = true)
        val scheme = parsed.scheme?.lowercase()
        val host = parsed.host?.lowercase()
        val port = parsed.port
        val hasUserInfo = parsed.rawUserInfo != null || parsed.rawAuthority?.contains('@') == true
        if (scheme != "http" || hasUserInfo || port !in 1024..65535 || host == null || host !in allowedHosts) {
            throw CodexCommandError("仅支持带明确端口的本地 HTTP DEV 地址。", appOwnedCopy = true)
        }
        val path = parsed.rawPath.orEmpty().ifEmpty { "/" }
        val query = parsed.rawQuery?.let { "?$it" }.orEmpty()
        val authorityHost = if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
        return URI("http://$authorityHost:$port$path$query")
    }

    fun isSameOrigin(candidate: Uri?, expectedOrigin: String): Boolean {
        if (candidate == null) return false
        val expected = runCatching { URI(expectedOrigin) }.getOrNull() ?: return false
        val expectedPort = if (expected.port > 0) expected.port else 80
        val candidatePort = if (candidate.port > 0) candidate.port else 80
        return candidate.scheme?.lowercase() == expected.scheme?.lowercase() &&
            candidate.host?.lowercase() == expected.host?.lowercase() &&
            candidatePort == expectedPort
    }

    fun rewritePathFromLocal(currentLocalUrl: String, originalServiceUrl: String): String? {
        val current = runCatching { URI(currentLocalUrl) }.getOrNull() ?: return null
        val original = runCatching { URI(originalServiceUrl) }.getOrNull() ?: return null
        val path = current.rawPath.orEmpty().ifEmpty { "/" }
        val query = current.rawQuery?.let { "?$it" }.orEmpty()
        val authorityHost = original.host?.let { if (it.contains(':') && !it.startsWith("[")) "[$it]" else it } ?: return null
        return "http://$authorityHost:${original.port}$path$query"
    }
}

/**
 * Only the native layer holds Host credentials. Browser traffic uses a loopback TCP listener
 * carrying a short-lived HttpOnly cookie over a native authenticated WebSocket tunnel.
 */
internal class DevPreviewGateway {
    private val stopped = AtomicBoolean(false)
    private val serverSocket = ServerSocket(0, 24, InetAddress.getByName("127.0.0.1"))
    private val executor = Executors.newCachedThreadPool()
    private val active = ConcurrentHashMap<String, Pair<Socket, WebSocket>>()
    @Volatile private var wsRequest: Request? = null
    @Volatile private var wsClient: OkHttpClient? = null
    @Volatile private var ownsClient: Boolean = false

    val localPort: Int get() = serverSocket.localPort

    fun configure(request: Request, client: OkHttpClient, ownsClient: Boolean = true) {
        this.wsRequest = request
        this.wsClient = client
        this.ownsClient = ownsClient
        executor.execute { acceptLoop() }
    }

    private fun acceptLoop() {
        while (!stopped.get()) {
            val socket = try {
                serverSocket.accept()
            } catch (_: IOException) {
                break
            }
            if (stopped.get() || active.size >= 24) {
                runCatching { socket.close() }
                continue
            }
            val request = wsRequest
            val client = wsClient
            if (request == null || client == null) {
                runCatching { socket.close() }
                continue
            }
            bridge(socket, request, client)
        }
    }

    private fun bridge(socket: Socket, request: Request, client: OkHttpClient) {
        val id = UUID.randomUUID().toString()
        runCatching { socket.tcpNoDelay = true }
        val output = try {
            socket.getOutputStream()
        } catch (_: IOException) {
            runCatching { socket.close() }
            return
        }
        val writeLock = Any()
        val closedEarly = AtomicBoolean(false)
        val ws = client.newWebSocket(request, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                if (stopped.get() || closedEarly.get()) { finish(id); return }
                try {
                    synchronized(writeLock) {
                        output.write(bytes.toByteArray())
                        output.flush()
                    }
                } catch (_: IOException) {
                    closedEarly.set(true)
                    finish(id)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (stopped.get() || closedEarly.get()) { finish(id); return }
                try {
                    synchronized(writeLock) {
                        output.write(text.toByteArray(Charsets.UTF_8))
                        output.flush()
                    }
                } catch (_: IOException) {
                    closedEarly.set(true)
                    finish(id)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                closedEarly.set(true)
                finish(id)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                closedEarly.set(true)
                finish(id)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                closedEarly.set(true)
                finish(id)
            }
        })
        active[id] = socket to ws
        if (stopped.get() || closedEarly.get()) {
            finish(id)
            return
        }
        executor.execute {
            val buffer = ByteArray(32_768)
            try {
                val input = socket.getInputStream()
                while (!stopped.get()) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    if (!ws.send(buffer.toByteString(0, read))) break
                }
            } catch (_: IOException) {
                // Socket closed or reset; clean up below.
            } finally {
                finish(id)
            }
        }
    }

    private fun finish(id: String) {
        val pair = active.remove(id) ?: return
        runCatching { pair.first.close() }
        runCatching { pair.second.close(1000, null) }
    }

    fun stop() {
        if (!stopped.compareAndSet(false, true)) return
        runCatching { serverSocket.close() }
        for (id in active.keys.toList()) finish(id)
        executor.shutdownNow()
        if (ownsClient) {
            val client = wsClient
            wsClient = null
            if (client != null) {
                runCatching { client.dispatcher.executorService.shutdown() }
                runCatching { client.connectionPool.evictAll() }
            }
        }
    }
}

internal class DevPreviewController(
    private val session: MobileSession,
    private val initialSource: DevPreviewSource,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    var currentSourceUrl by mutableStateOf(initialSource.initialUrl)
        private set
    var browserUrl by mutableStateOf<String?>(null)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var paused by mutableStateOf(false)
        private set
    var creationPending by mutableStateOf(false)
        private set
    var closeConfirmed by mutableStateOf(true)
        private set

    val canResume: Boolean get() = paused && closeConfirmed && !creationPending && !ended

    var webView: WebView? = null
    private var gateway: DevPreviewGateway? = null
    private var easyWorkChannel: EasyWorkRemoteSession? = null
    private var leaseId: String? = null
    private var ended = false
    private var creationJob: Job? = null
    private var revokeDeferred: CompletableDeferred<Boolean>? = null
    private var creationSubmitted = false
    private var receiptConfirmed = false
    private var pauseBudgetJob: Job? = null

    private fun randomSecretHex(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }

    private fun resolveCodexEndpointAndPin(client: MobileClient): Pair<String, String?> {
        val rawEndpoint = client.endpoint?.takeIf { it.isNotBlank() }
            ?: throw CodexCommandError("未取得电脑运行目标，请重新连接。", appOwnedCopy = true)
        val paired = client.codexDirect
        if (paired != null) {
            val normalized = CodexEndpoints.local(rawEndpoint).trimEnd('/')
            val pin = when {
                paired.routes.any { it.endpoint == normalized } -> paired.fingerprint
                com.agenthub.core.CodexRouteRules.systemEndpoint(normalized)?.let { it in paired.systemEndpoints } == true -> null
                else -> throw CodexCommandError("连接地址不属于已配对电脑", appOwnedCopy = true)
            }
            return normalized to pin
        }
        return NativeHostReads.baseAddress(rawEndpoint).toString().trimEnd('/') to null
    }

    private fun buildHttpClient(endpoint: String, pin: String?, longLivedSocket: Boolean = false): OkHttpClient {
        val base = if (pin != null) {
            EasyWorkHttp.client(endpoint, pin)
        } else {
            OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .retryOnConnectionFailure(false)
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(35, TimeUnit.SECONDS)
                .build()
        }
        return if (longLivedSocket) {
            base.newBuilder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .callTimeout(0, TimeUnit.MILLISECONDS)
                .build()
        } else {
            base
        }
    }

    private suspend fun executeJson(
        client: OkHttpClient,
        url: String,
        token: String,
        method: String = "GET",
        body: JSONObject? = null,
    ): JSONObject = withContext(Dispatchers.IO) {
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
        if (token.isNotEmpty()) {
            builder.header("Authorization", "Bearer $token")
        }
        val mediaType = "application/json; charset=utf-8".toMediaType()
        when (method) {
            "GET" -> builder.get()
            "POST" -> builder.post((body?.toString() ?: "{}").toRequestBody(mediaType))
            "DELETE" -> builder.delete((body?.toString() ?: "{}").toRequestBody(mediaType))
            else -> builder.method(method, body?.toString()?.toRequestBody(mediaType))
        }
        client.newCall(builder.build()).execute().use { response ->
            val raw = response.body.string()
            val parsed = runCatching { JSONObject(raw) }.getOrNull()
            if (!response.isSuccessful) {
                val serverMessage = parsed?.optional("error")?.takeIf { it.isNotBlank() }
                throw CodexCommandError(
                    serverMessage ?: "电脑请求失败（${response.code}）",
                    appOwnedCopy = serverMessage == null,
                    status = response.code,
                )
            }
            parsed ?: throw CodexCommandError("开发服务响应无效", appOwnedCopy = true)
        }
    }

    fun start() {
        if (creationJob != null || gateway != null || ended || paused) return
        creationPending = true
        val job = scope.launch {
            try {
                performStart()
            } finally {
                creationPending = false
                creationJob = null
                if (ended) {
                    scope.cancel()
                }
            }
        }
        creationJob = job
    }

    fun resume() {
        if (!canResume) return
        leaseId = null
        creationSubmitted = false
        receiptConfirmed = false
        paused = false
        error = null
        start()
    }

    private suspend fun performStart() {
        val client = initialSource.client
        val target = client.scope ?: throwIfMissingTarget()
        try {
            if (target.agentId !in setOf("codex", "easywork")) {
                throw CodexCommandError("当前电脑连接尚不支持开发服务预览，请检查连接方式。", appOwnedCopy = true)
            }
            val normalizedServiceUri = DevPreviewUrls.validateAndNormalize(currentSourceUrl)
            currentSourceUrl = normalizedServiceUri.toString()

            val localGateway = withContext(Dispatchers.IO) { DevPreviewGateway() }
            gateway = localGateway
            val localPort = localGateway.localPort
            if (paused || ended) {
                stopLocal()
                return
            }

            val secret = randomSecretHex()
            val id = UUID.randomUUID().toString()
            leaseId = id
            closeConfirmed = false

            val wsRequest: Request
            val wsClient: OkHttpClient
            val receipt: DevPreviewReceipt

            if (target.agentId == "easywork") {
                val channel = session.easyWorkChannelForDevPreview(client)
                easyWorkChannel = channel
                val candidate = channel.devPreviewCandidate()
                val context = channel.request("runtime/context", JSONObject())
                val caps = context.optJSONArray("capabilities")?.strings().orEmpty()
                if ("preview:http:v1" !in caps) {
                    throw CodexCommandError("当前电脑连接尚不支持开发服务预览，请检查连接方式。", appOwnedCopy = true)
                }
                if (paused || ended) {
                    closeConfirmed = true
                    stopLocal()
                    return
                }
                creationSubmitted = true
                val response = channel.request(
                    "dev/preview/create",
                    JSONObject()
                        .put("id", id)
                        .put("threadId", initialSource.threadId)
                        .put("url", normalizedServiceUri.toString())
                        .put("browserPort", localPort)
                        .put("browserSecret", secret),
                    id = id,
                )
                val receiptTarget = HostReadCodec.target(response.optJSONObject("target"))
                    ?: throw CodexCommandError("开发服务回执无效", appOwnedCopy = true)
                receipt = DevPreviewReceipt(
                    id = response.optString("id"),
                    target = receiptTarget,
                    threadId = response.optString("threadId"),
                    expiresAt = response.optString("expiresAt"),
                )
                receiptConfirmed = true
                val ticket = response.optional("token")
                if (receipt.id != id || !sameScope(receipt.target, target) || receipt.threadId != initialSource.threadId ||
                    ticket == null || !ticket.matches(Regex("[a-f0-9]{64}"))
                ) {
                    throw CodexCommandError("开发服务回执身份不匹配", appOwnedCopy = true)
                }
                val machineTarget = JSONObject()
                    .put("agentId", "easywork")
                    .put("hostId", target.hostId)
                    .put("workspaceId", target.workspaceId)
                    .put("runtimeId", target.runtimeId)
                    .toString()
                val baseUri = URI(CodexEndpoints.local(candidate.endpoint))
                val wsScheme = if (baseUri.scheme.equals("https", ignoreCase = true)) "wss" else "ws"
                val portPart = if (baseUri.port > 0) ":${baseUri.port}" else ""
                val connectUrl = "$wsScheme://${baseUri.host}$portPart/v1/dev-previews/connect" +
                    "?hostId=${URLEncoder.encode(target.hostId, "UTF-8")}" +
                    "&id=${URLEncoder.encode(id, "UTF-8")}" +
                    "&target=${URLEncoder.encode(machineTarget, "UTF-8")}"
                wsRequest = Request.Builder()
                    .url(connectUrl)
                    .header("Authorization", "Bearer $ticket")
                    .build()
                wsClient = buildHttpClient(candidate.endpoint, candidate.peerFingerprint, longLivedSocket = true)
            } else {
                val (baseEndpoint, pin) = resolveCodexEndpointAndPin(client)
                val token = session.credential(client.id)
                val controlClient = buildHttpClient(baseEndpoint, pin, longLivedSocket = false)
                try {
                    val health = executeJson(controlClient, "$baseEndpoint/health", token, "GET")
                    val healthCaps = health.optJSONArray("capabilities")?.strings().orEmpty()
                    if ("preview:http:v1" !in healthCaps) {
                        throw CodexCommandError("当前电脑连接尚不支持开发服务预览，请检查连接方式。", appOwnedCopy = true)
                    }
                    if (paused || ended) {
                        closeConfirmed = true
                        stopLocal()
                        return
                    }
                    val targetJson = JSONObject()
                        .put("agentId", target.agentId)
                        .put("hostId", target.hostId)
                        .put("workspaceId", target.workspaceId)
                        .put("runtimeId", target.runtimeId)
                    val payload = JSONObject()
                        .put("id", id)
                        .put("target", targetJson)
                        .put("threadId", initialSource.threadId)
                        .put("url", normalizedServiceUri.toString())
                        .put("browserPort", localPort)
                        .put("browserSecret", secret)
                    creationSubmitted = true
                    val created = executeJson(controlClient, "$baseEndpoint/v1/dev-previews", token, "POST", payload)
                    val receiptTarget = HostReadCodec.target(created.optJSONObject("target"))
                        ?: throw CodexCommandError("开发服务回执无效", appOwnedCopy = true)
                    receipt = DevPreviewReceipt(
                        id = created.optString("id"),
                        target = receiptTarget,
                        threadId = created.optString("threadId"),
                        expiresAt = created.optString("expiresAt"),
                    )
                    receiptConfirmed = true
                    if (receipt.id != id || !sameScope(receipt.target, target) || receipt.threadId != initialSource.threadId) {
                        throw CodexCommandError("开发服务回执身份不匹配", appOwnedCopy = true)
                    }
                    if (paused || ended) {
                        revoke()
                        return
                    }
                    val wsBase = if (baseEndpoint.startsWith("https://", ignoreCase = true)) {
                        "wss://" + baseEndpoint.removePrefix("https://")
                    } else {
                        "ws://" + baseEndpoint.removePrefix("http://")
                    }
                    val connectUrl = "$wsBase/v1/dev-previews/connect" +
                        "?hostId=${URLEncoder.encode(target.hostId, "UTF-8")}" +
                        "&id=${URLEncoder.encode(id, "UTF-8")}" +
                        "&target=${URLEncoder.encode(targetJson.toString(), "UTF-8")}"
                    wsRequest = Request.Builder()
                        .url(connectUrl)
                        .apply { if (token.isNotEmpty()) header("Authorization", "Bearer $token") }
                        .build()
                    wsClient = buildHttpClient(baseEndpoint, pin, longLivedSocket = true)
                } finally {
                    runCatching { controlClient.dispatcher.executorService.shutdown() }
                    runCatching { controlClient.connectionPool.evictAll() }
                }
            }

            if (paused || ended) {
                runCatching { wsClient.dispatcher.executorService.shutdown() }
                runCatching { wsClient.connectionPool.evictAll() }
                revoke()
                return
            }

            localGateway.configure(wsRequest, wsClient, ownsClient = true)
            val origin = "http://127.0.0.1:$localPort"
            installIsolatedCookie(origin, secret)
            val path = normalizedServiceUri.rawPath.orEmpty().ifEmpty { "/" }
            val query = normalizedServiceUri.rawQuery?.let { "?$it" }.orEmpty()
            if (paused || ended) {
                stopLocal()
                revoke()
                return
            }
            browserUrl = "$origin$path$query"
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (failure: Exception) {
            val message = failure.message ?: "开发服务连接失败"
            error = message
            paused = true
            stopLocal()
            val definitiveCreateRejection =
                !receiptConfirmed && failure is CodexCommandError && failure.status in 400..499
            if (creationSubmitted && !definitiveCreateRejection) {
                revoke()
            } else {
                closeConfirmed = true
            }
            if (closeConfirmed) {
                error = message
            }
        }
    }

    private fun throwIfMissingTarget(): Nothing {
        throw CodexCommandError("未取得电脑运行目标，请重新连接。", appOwnedCopy = true)
    }

    private suspend fun installIsolatedCookie(origin: String, secret: String) {
        withContext(Dispatchers.Main) {
            val manager = CookieManager.getInstance()
            manager.setAcceptCookie(true)
            // Isolate from any previous preview lease on loopback.
            runCatching { WebStorage.getInstance().deleteOrigin(origin) }
            val done = CompletableDeferred<Unit>()
            manager.setCookie(origin, "__agent_hub_preview=$secret; Path=/; HttpOnly") {
                manager.flush()
                done.complete(Unit)
            }
            withTimeout(8_000) { done.await() }
        }
    }

    private fun clearPreviewBrowserState(originUrl: String?) {
        val currentWebView = webView
        webView = null
        currentWebView?.let { view ->
            runCatching { view.stopLoading() }
            runCatching { view.loadUrl("about:blank") }
            runCatching { view.clearHistory() }
            runCatching { view.clearCache(true) }
            runCatching { view.destroy() }
        }
        if (originUrl != null) {
            runCatching {
                val uri = URI(originUrl)
                val origin = "http://${uri.host}:${uri.port}"
                val manager = CookieManager.getInstance()
                manager.setCookie(origin, "__agent_hub_preview=; Max-Age=0; Path=/; HttpOnly")
                manager.flush()
                WebStorage.getInstance().deleteOrigin(origin)
            }
        }
    }

    private fun stopLocal() {
        val previousUrl = browserUrl
        browserUrl = null
        clearPreviewBrowserState(previousUrl)
        gateway?.stop()
        gateway = null
    }

    fun reportWebError(message: String) {
        if (!paused && !ended) {
            error = message
        }
    }

    fun pause() {
        if (ended || paused) return
        paused = true
        val currentLocal = webView?.url
        val expectedOrigin = browserUrl
        if (currentLocal != null && expectedOrigin != null &&
            DevPreviewUrls.isSameOrigin(Uri.parse(currentLocal), expectedOrigin)
        ) {
            DevPreviewUrls.rewritePathFromLocal(currentLocal, currentSourceUrl)?.let { updated ->
                currentSourceUrl = updated
            }
        }
        stopLocal()
        pauseBudgetJob?.cancel()
        pauseBudgetJob = scope.launch {
            delay(8_000)
            if (paused && !closeConfirmed) {
                error = "上次预览状态未确认"
            }
        }
        // Do not close before the original create response: 404 is not a tombstone.
        if (!creationPending) {
            scope.launch { revoke() }
        }
    }

    fun close() {
        if (ended) return
        ended = true
        paused = true
        pauseBudgetJob?.cancel()
        stopLocal()
        if (!creationPending) {
            scope.launch {
                try {
                    revoke()
                } finally {
                    scope.cancel()
                }
            }
        }
    }

    fun retryClose() {
        if (creationPending) return
        scope.launch { revoke() }
    }

    private suspend fun revoke(): Boolean {
        revokeDeferred?.let { return it.await() }
        val id = leaseId
        val target = initialSource.client.scope
        if (id == null || target == null) {
            closeConfirmed = !creationSubmitted
            return closeConfirmed
        }
        val deferred = CompletableDeferred<Boolean>()
        revokeDeferred = deferred
        val ok = try {
            val channel = easyWorkChannel
            val result: JSONObject = if (channel != null) {
                channel.request(
                    "dev/preview/close",
                    JSONObject().put("id", id).put("threadId", initialSource.threadId),
                )
            } else {
                val (baseEndpoint, pin) = resolveCodexEndpointAndPin(initialSource.client)
                val token = session.credential(initialSource.client.id)
                val controlClient = buildHttpClient(baseEndpoint, pin, longLivedSocket = false)
                try {
                    val targetJson = JSONObject()
                        .put("agentId", target.agentId)
                        .put("hostId", target.hostId)
                        .put("workspaceId", target.workspaceId)
                        .put("runtimeId", target.runtimeId)
                    executeJson(
                        controlClient,
                        "$baseEndpoint/v1/dev-previews",
                        token,
                        "DELETE",
                        JSONObject()
                            .put("id", id)
                            .put("target", targetJson)
                            .put("threadId", initialSource.threadId),
                    )
                } finally {
                    runCatching { controlClient.dispatcher.executorService.shutdown() }
                    runCatching { controlClient.connectionPool.evictAll() }
                }
            }
            if (result.optString("id") != id || !result.optBoolean("closed", false)) {
                throw CodexCommandError("关闭回执无效", appOwnedCopy = true)
            }
            if (leaseId == id) {
                closeConfirmed = true
                error = null
                pauseBudgetJob?.cancel()
            }
            true
        } catch (_: Exception) {
            if (leaseId == id) {
                error = "上次预览状态未确认"
            }
            false
        }
        deferred.complete(ok)
        revokeDeferred = null
        return ok
    }
}

@Composable
internal fun DevServiceEntryDialog(
    session: MobileSession,
    source: DevPreviewSource,
    onDismiss: () -> Unit,
) {
    var address by remember(source) { mutableStateOf(source.initialUrl) }
    var previewSource by remember(source) { mutableStateOf<DevPreviewSource?>(null) }

    if (previewSource != null) {
        DevServicePreviewDialog(
            session = session,
            source = previewSource!!,
            onDismiss = {
                previewSource = null
                onDismiss()
            },
        )
        return
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = onDismiss, modifier = Modifier.testTag("dev-service-entry-close")) {
                        Text(productText("关闭"))
                    }
                    Text(
                        productText("开发服务"),
                        style = MaterialTheme.typography.titleMedium,
                        modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
                    )
                }
                HorizontalDivider()
                Column(
                    Modifier.fillMaxWidth().padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        source.client.name,
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedTextField(
                        value = address,
                        onValueChange = { address = it },
                        label = { Text(productText("本地服务地址")) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth().testTag("dev-service-address"),
                    )
                    Text(
                        productText("允许手机交互访问此电脑上的指定开发服务；网页操作可能修改开发数据。"),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Button(
                        onClick = {
                            previewSource = source.copy(initialUrl = DevPreviewUrls.expandShortcut(address))
                        },
                        enabled = address.isNotBlank(),
                        modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp).testTag("dev-service-open"),
                    ) {
                        Text(productText("在手机预览"))
                    }
                }
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun DevServicePreviewDialog(
    session: MobileSession,
    source: DevPreviewSource,
    onDismiss: () -> Unit,
) {
    val controller = remember(source) { DevPreviewController(session, source) }
    val lifecycleOwner = LocalLifecycleOwner.current
    var lifecycleResumed by remember { mutableStateOf(true) }

    LaunchedEffect(controller) {
        controller.start()
    }
    DisposableEffect(lifecycleOwner, controller) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> lifecycleResumed = true
                Lifecycle.Event.ON_PAUSE -> lifecycleResumed = false
                Lifecycle.Event.ON_STOP -> {
                    lifecycleResumed = false
                    controller.pause()
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            controller.close()
        }
    }

    val displayHost = remember(controller.currentSourceUrl) {
        runCatching { URI(controller.currentSourceUrl).host }.getOrNull().orEmpty()
    }

    Dialog(
        onDismissRequest = {
            controller.close()
            onDismiss()
        },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = {
                            controller.close()
                            onDismiss()
                        },
                        modifier = Modifier.testTag("dev-preview-close"),
                    ) {
                        Text(productText("关闭"))
                    }
                    Column(Modifier.weight(1f).padding(horizontal = 8.dp)) {
                        Text(
                            productText("开发服务"),
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            source.client.name,
                            fontSize = 12.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("dev-preview-host"),
                        )
                    }
                }
                HorizontalDivider()

                controller.error?.let { err ->
                    Text(
                        productText(err),
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.fillMaxWidth().padding(16.dp).testTag("dev-preview-error"),
                    )
                }

                Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    when {
                        controller.paused -> {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                                modifier = Modifier.padding(24.dp),
                            ) {
                                Text(
                                    productText("预览已暂停"),
                                    modifier = Modifier.testTag("dev-preview-paused"),
                                )
                                if (controller.canResume) {
                                    Button(
                                        onClick = { controller.resume() },
                                        enabled = lifecycleResumed,
                                        modifier = Modifier.heightIn(min = 44.dp).testTag("dev-preview-resume"),
                                    ) {
                                        Text(productText("继续预览"))
                                    }
                                } else if (!controller.creationPending) {
                                    OutlinedButton(
                                        onClick = { controller.retryClose() },
                                        enabled = lifecycleResumed,
                                        modifier = Modifier.heightIn(min = 44.dp).testTag("dev-preview-retry-close"),
                                    ) {
                                        Text(productText("重试关闭"))
                                    }
                                }
                            }
                        }

                        controller.browserUrl != null -> {
                            val activeUrl = controller.browserUrl!!
                            key(activeUrl) {
                                AndroidView(
                                    factory = { ctx ->
                                        WebView(ctx).apply {
                                            settings.javaScriptEnabled = true
                                            settings.domStorageEnabled = true
                                            settings.cacheMode = WebSettings.LOAD_NO_CACHE
                                            settings.allowFileAccess = false
                                            settings.allowContentAccess = false
                                            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                            webViewClient = object : WebViewClient() {
                                                override fun shouldOverrideUrlLoading(
                                                    view: WebView?,
                                                    request: WebResourceRequest?,
                                                ): Boolean {
                                                    if (controller.paused) return true
                                                    val next = request?.url
                                                    if (!DevPreviewUrls.isSameOrigin(next, activeUrl)) {
                                                        controller.reportWebError("此链接需要单独打开或配置服务地址。")
                                                        return true
                                                    }
                                                    return false
                                                }

                                                override fun onReceivedError(
                                                    view: WebView?,
                                                    request: WebResourceRequest?,
                                                    webError: WebResourceError?,
                                                ) {
                                                    if (request?.isForMainFrame == true) {
                                                        controller.reportWebError("开发服务连接中断，请核对网页操作结果后重新打开。")
                                                    }
                                                }

                                                override fun onRenderProcessGone(
                                                    view: WebView?,
                                                    detail: RenderProcessGoneDetail?,
                                                ): Boolean {
                                                    controller.pause()
                                                    return true
                                                }
                                            }
                                            controller.webView = this
                                            loadUrl(activeUrl)
                                        }
                                    },
                                    modifier = Modifier.fillMaxSize().testTag("dev-preview-web"),
                                )
                            }
                        }

                        controller.error == null -> {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                CircularProgressIndicator(Modifier.size(28.dp))
                                Text(productText("正在连接开发服务…"))
                            }
                        }
                    }
                }

                HorizontalDivider()
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = { controller.webView?.takeIf { it.canGoBack() }?.goBack() },
                        modifier = Modifier.heightIn(min = 44.dp).testTag("dev-preview-back"),
                    ) {
                        Text(productText("后退"))
                    }
                    TextButton(
                        onClick = { controller.webView?.takeIf { it.canGoForward() }?.goForward() },
                        modifier = Modifier.heightIn(min = 44.dp).testTag("dev-preview-forward"),
                    ) {
                        Text(productText("前进"))
                    }
                    Spacer(Modifier.weight(1f))
                    Text(
                        displayHost,
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.weight(1f))
                    TextButton(
                        onClick = { controller.webView?.reload() },
                        modifier = Modifier.heightIn(min = 44.dp).testTag("dev-preview-reload"),
                    ) {
                        Text(productText("重新加载网页"))
                    }
                }
            }
        }
    }
}
