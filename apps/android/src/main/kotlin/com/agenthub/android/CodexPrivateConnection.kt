package com.agenthub.android

import com.agenthub.core.CodexDiscoveryContract
import com.agenthub.core.PrivateConnectionRules
import com.agenthub.core.TargetScope
import kotlinx.coroutines.suspendCancellableCoroutine
import org.bouncycastle.crypto.params.X25519PrivateKeyParameters
import org.bouncycastle.crypto.params.X25519PublicKeyParameters
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal data class ParsedAccessGrantShare(
    val name: String? = null,
    val endpoints: List<String> = emptyList(),
    val fingerprintPrefix: String? = null,
    val code: String? = null,
)

internal object AccessGrantShareParser {
    private val grantCodeRegex = Regex("\\b(aht|ahp)_[A-Za-z0-9_-]{16,}\\b")
    private val urlRegex = Regex("https?://[^\\s\\uFF0C,;；）)]+")

    fun isAccessGrantCode(raw: String): Boolean {
        val trimmed = raw.trim()
        return trimmed.length in 20..512 && trimmed.none(Char::isWhitespace) &&
            (trimmed.startsWith("aht_") || trimmed.startsWith("ahp_"))
    }

    fun extractCode(raw: String): String? {
        val trimmed = raw.trim()
        if (isAccessGrantCode(trimmed)) return trimmed
        for (line in trimmed.lines()) {
            val value = labeledValue(line.trim(), listOf("授权码", "临时授权码", "永久授权码", "访问口令", "code", "grant", "host key", "key"))
            if (!value.isNullOrEmpty() && value.none(Char::isWhitespace)) return value
        }
        return grantCodeRegex.find(trimmed)?.value
    }

    fun parse(raw: String): ParsedAccessGrantShare? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        var name: String? = null
        val endpoints = mutableListOf<String>()
        var fingerprintPrefix: String? = null
        var code: String? = null
        var sawLabel = false

        for (line in trimmed.lines()) {
            val clean = line.trim()
            if (clean.isEmpty()) continue
            labeledValue(clean, listOf("电脑", "设备", "主机", "名称", "host", "computer", "name"))?.let { value ->
                sawLabel = true
                if (value.isNotEmpty()) name = value
                continue
            }
            labeledValue(clean, listOf("地址", "主地址", "连接地址", "备用地址", "备用", "address", "endpoint", "backup"))?.let { value ->
                sawLabel = true
                value.split(' ', ',', '，', ';', '；').map { it.trim() }.forEach { candidate ->
                    if ((candidate.startsWith("https://", true) || candidate.startsWith("http://", true)) && candidate !in endpoints) {
                        endpoints.add(candidate)
                    }
                }
                continue
            }
            labeledValue(clean, listOf("指纹前 8 位", "指纹前8位", "证书指纹", "指纹", "fingerprint"))?.let { value ->
                sawLabel = true
                val hex = value.lowercase().filter { it in '0'..'9' || it in 'a'..'f' }
                if (hex.length >= 6) fingerprintPrefix = hex
                continue
            }
            labeledValue(clean, listOf("授权码", "临时授权码", "永久授权码", "访问口令", "code", "grant", "host key", "key"))?.let { value ->
                sawLabel = true
                if (value.isNotEmpty() && value.none(Char::isWhitespace)) code = value
                continue
            }
        }
        if (code == null) code = extractCode(trimmed)
        if (endpoints.isEmpty()) {
            urlRegex.findAll(trimmed).forEach { match ->
                if (match.value !in endpoints) endpoints.add(match.value)
            }
        }
        if (!sawLabel && !(code != null && (endpoints.isNotEmpty() || isAccessGrantCode(trimmed)))) {
            return null
        }
        return ParsedAccessGrantShare(name = name, endpoints = endpoints, fingerprintPrefix = fingerprintPrefix, code = code)
    }

    private fun labeledValue(line: String, prefixes: List<String>): String? {
        val lower = line.lowercase()
        for (prefix in prefixes) {
            val p = prefix.lowercase()
            for (sep in listOf("：", ":")) {
                val full = p + sep
                if (lower.startsWith(full)) {
                    return line.substring(full.length).trim()
                }
            }
        }
        return null
    }
}

internal data class CodexPrivateAuthorization(val descriptor: CodexDescriptor, val token: String, val workspace: MobileWorkspace)
internal data class CodexPublicSource(val target: TargetScope, val fingerprint: String, val endpoints: List<String>)
internal class CodexHostKeyRequired : IllegalStateException("请输入这台电脑的授权码或 Host Key")

/** No caller credential enters an unpaired probe. A first certificate is bound to the returned descriptor. */
internal object CodexDiscoveryAPI {
    private val executor = Executors.newFixedThreadPool(4)
    private data class Response(val wire: String, val certificate: String?, val advertisesAntigravity: Boolean = false)
    private suspend fun request(endpoint: String, path: String, fingerprint: String? = null,
        body: JSONObject? = null, token: String = "", maximum: Int = 65_536, discover: Boolean = false, queryHost: String? = null,
        connectionBudget: CodexConnectionReadBudget? = null): Response = suspendCancellableCoroutine { c ->
        require(path in listOf("host", "discovery/peers", "connection/claim", "v1/workspace", "v1/discovery/peers"))
        require(connectionBudget==null || body==null && path in listOf("host","discovery/peers","v1/discovery/peers"))
        val base = if (discover || fingerprint != null) URI(CodexEndpoints.local(endpoint)) else NativeHostReads.baseAddress(endpoint)
        val active = AtomicReference<HttpURLConnection?>()
        val job = NativeMigrationIoWork.submit(executor,c.context) {
            var connection: HttpURLConnection? = null
            try {
                if (!c.isActive) return@submit
                connection = URI(base.toString().trimEnd('/') + "/" + path + (queryHost?.let { "?hostId=" + java.net.URLEncoder.encode(it, "UTF-8") } ?: "")).toURL().openConnection() as HttpURLConnection
                active.set(connection)
                if (!c.isActive) return@submit
                val observed = AtomicReference<String?>()
                if (fingerprint != null) {
                    require(connection is HttpsURLConnection)
                    PairedCodexTLS.configure(connection, base.toString(), fingerprint)
                } else if (discover) {
                    require(connection is HttpsURLConnection && token.isEmpty() && body == null)
                    val manager = object : X509TrustManager {
                        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
                        override fun checkClientTrusted(chain: Array<out X509Certificate>?, type: String?) { throw java.security.cert.CertificateException("Unsupported client certificate") }
                        override fun checkServerTrusted(chain: Array<out X509Certificate>?, type: String?) {
                            val leaf = chain?.firstOrNull() ?: throw java.security.cert.CertificateException("Missing certificate")
                            leaf.checkValidity()
                            observed.set(MessageDigest.getInstance("SHA-256").digest(leaf.encoded).joinToString("") { "%02x".format(it.toInt() and 255) })
                        }
                    }
                    val ssl = SSLContext.getInstance("TLS").apply { init(null, arrayOf(manager), SecureRandom()) }
                    connection.sslSocketFactory = ssl.socketFactory
                    connection.hostnameVerifier = HostnameVerifier { host, _ -> host.removeSurrounding("[", "]").equals(base.host.removeSurrounding("[", "]"), true) }
                }
                connection.instanceFollowRedirects = false
                connection.connectTimeout = connectionBudget?.millis ?: if (body == null) 2_000 else 15_000
                connection.readTimeout = connectionBudget?.millis ?: if (body == null) 6_000 else 15_000
                connection.useCaches = false
                connection.requestMethod = if (body == null) "GET" else "POST"
                connection.setRequestProperty("Accept", "application/json")
                if (token.isNotEmpty()) connection.setRequestProperty("Authorization", "Bearer $token")
                if (body != null) {
                    val bytes = body.toString().toByteArray(Charsets.UTF_8)
                    require(bytes.size <= 8192)
                    connection.doOutput = true; connection.setRequestProperty("Content-Type", "application/json")
                    connection.setFixedLengthStreamingMode(bytes.size)
                    connection.outputStream.use { it.write(bytes) }
                }
                val status = connection.responseCode
                if (status != 200) {
                    val errorBody = runCatching {
                        connection.errorStream?.use { NativeWireReader.read(it, 4096) { c.isActive } }
                    }.getOrNull()
                    val errorCode = errorBody?.let { runCatching { JSONObject(it).optional("code") }.getOrNull() }
                    val message = when {
                        errorCode == "AUTH_GRANT_EXPIRED" && path == "connection/claim" -> "该临时授权码已过期，请在电脑端重新生成。"
                        errorCode == "AUTH_GRANT_EXPIRED" -> "临时授权已到期，请向电脑端重新获取授权码。"
                        errorCode == "AUTH_GRANT_REVOKED" -> "该授权码已被电脑端撤销。"
                        errorCode == "AUTH_GRANT_CLAIM_LIMIT" -> "该授权码的使用次数已达上限。"
                        status == 401 && path == "connection/claim" -> "授权码或 Host Key 不正确，请在电脑端核对后重试"
                        status == 403 -> "此设备已撤销或未获得连接权限"
                        status in 300..399 -> "电脑地址发生重定向，未保存连接"
                        else -> "无法连接这台电脑（$status），原连接已保留"
                    }
                    throw HostReadError(message, status = status, errorCode = errorCode)
                }
                val antigravityHeader = connection.getHeaderField("X-Agent-Hub-Antigravity")?.trim() == "1"
                val wire = connection.inputStream.use { NativeWireReader.read(it, maximum) { c.isActive } }
                if (c.isActive) c.resume(Response(wire, observed.get(), antigravityHeader))
            } catch (failure: Exception) { if (c.isActive) c.resumeWithException(failure) }
            finally { NativeMigrationIoWork.finishHttp(c.context,active) }
        }
        c.invokeOnCancellation { NativeMigrationIoWork.cancelHttp(c.context,active,job) }
    }
    suspend fun discover(endpoint: String, expected: CodexPublicSource? = null): CodexDescriptor =
        readDescriptor(endpoint,expected,CodexConnectionReadBudget.BACKGROUND_DISCOVERY)
    suspend fun discoverForConnection(endpoint: String, expected: CodexPublicSource? = null): CodexDescriptor =
        readDescriptor(endpoint,expected,CodexConnectionReadBudget.EXPLICIT_CONNECTION)
    private suspend fun readDescriptor(endpoint: String,expected: CodexPublicSource?,budget: CodexConnectionReadBudget): CodexDescriptor=codexConnectionRead(budget) {
        val response = request(endpoint, "host", expected?.fingerprint, discover = expected == null,connectionBudget=budget)
        val descriptor = CodexDescriptor.decode(response.wire).copy(advertisesAntigravity = response.advertisesAntigravity)
        require(if (expected == null) descriptor.fingerprint == response.certificate else descriptor.fingerprint == expected.fingerprint && sameScope(descriptor.target, expected.target)) { "电脑证书或运行时身份不匹配，未保存连接" }
        descriptor
    }
    suspend fun peers(source: CodexPublicSource, endpoint: String): List<Pair<String, List<String>>> =codexConnectionRead(CodexConnectionReadBudget.PEER_DIRECTORY) {
        val response = request(endpoint, "discovery/peers", source.fingerprint, maximum = 32_768, queryHost = source.target.hostId,connectionBudget=CodexConnectionReadBudget.PEER_DIRECTORY)
        decodePeers(response.wire, source.target)
    }
    suspend fun legacyPeers(client: MobileClient, token: String): List<Pair<String, List<String>>> =codexConnectionRead(CodexConnectionReadBudget.PEER_DIRECTORY) {
        require(token.isNotEmpty() && client.scope?.agentId == "codex")
        // This authenticated compatibility read is limited to the already saved target and route.
        val response = request(client.endpoint ?: error("缺少地址"), "v1/discovery/peers", client.codexDirect?.takeIf { paired -> paired.routes.any { it.endpoint == client.endpoint } }?.fingerprint, token = token, maximum = 32_768, queryHost = client.id,connectionBudget=CodexConnectionReadBudget.PEER_DIRECTORY)
        decodePeers(response.wire, client.scope!!)
    }
    private fun decodePeers(wire: String, expected: TargetScope): List<Pair<String, List<String>>> {
        require(CodexDiscoveryContract.validateNamed(wire, "vpnSnapshot") == null) { "电脑发现目录格式无效" }
        val json = JSONObject(wire)
        require(sameScope(HostReadCodec.target(json.getJSONObject("target")), expected)) { "电脑发现目录目标不匹配" }
        return json.getJSONArray("peers").objects().map {
            val addresses = it.getJSONArray("addresses").strings()
            require(addresses.all(PrivateConnectionRules::isVPNAddress)) { "VPN 电脑地址无效" }
            it.getString("name") to addresses
        }
    }
    suspend fun authorize(host: DiscoveredCodexHost, identity: EasyWorkIdentity, storage: NativeSessionStorage, hostKey: String = "", expectedFingerprintPrefix: String? = null, checkpoint: ()->Unit = {}, accept: (CodexDescriptor)->Unit = {}): CodexPrivateAuthorization {
        checkpoint()
        val rawInput = hostKey.trim()
        val hostKey = (AccessGrantShareParser.extractCode(rawInput) ?: rawInput).trim()
        val endpoint = CodexEndpoints.local(host.endpoint)
        val descriptor = discoverForConnection(endpoint)
        require(descriptor.target.hostId == host.id && (host.target == null || sameScope(host.target, descriptor.target)) && (host.fingerprint == null || host.fingerprint == descriptor.fingerprint)) { "电脑身份已变化，请重新查找；原连接已保留" }
        if (!expectedFingerprintPrefix.isNullOrBlank()) {
            require(descriptor.fingerprint.lowercase().startsWith(expectedFingerprintPrefix.lowercase())) { "电脑证书指纹不匹配，未保存连接" }
        }
        require(descriptor.connectionMode in listOf("automatic", "host-key")) { "请更新这台电脑的 Host 后使用密钥授权连接" }
        if(descriptor.connectionMode == "host-key") {
            if(hostKey.isEmpty()) throw CodexHostKeyRequired()
            val minLen = if (AccessGrantShareParser.isAccessGrantCode(hostKey)) 20 else 32
            require(hostKey.length in minLen..512 && hostKey.none(Char::isWhitespace)) { "请输入这台电脑的授权码或 Host Key" }
        }
        accept(descriptor)
        checkpoint()
        val target = descriptor.target
        val claim = JSONObject().put("version", 1).put("target", encodeTarget(target)).put("publicKey", identity.publicKey)
        require(CodexDiscoveryContract.validateNamed(claim.toString(), "privateClaim") == null)
        // Persist the exact key/target/certificate before the only POST. An unknown result is never automatically retried.
        val intent=JSONObject().put("claim",claim).put("endpoint",endpoint).put("fingerprint",descriptor.fingerprint).toString()
        val intentId=MessageDigest.getInstance("SHA-256").digest(intent.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it.toInt() and 255) }
        storage.operationTransaction {
            checkpoint()
            val saved=storage.read("codex-private-claim:$intentId")
            if(saved==null) storage.write("codex-private-claim:$intentId",intent)
            else require(saved==intent) { "原连接申请记录不一致，未重新提交" }
            checkpoint()
        }
        checkpoint()
        val response = request(endpoint, "connection/claim", descriptor.fingerprint, body = claim, token = if(descriptor.connectionMode == "host-key") hostKey else "", maximum = 8192)
        checkpoint()
        val token = try { CodexPrivateCrypto.open(response.wire, target, identity) }
        catch (failure: Exception) { throw HostReadError("电脑凭据校验失败，原连接已保留",failure) }
        val client = MobileClient(host.id, host.name, target, endpoint, false, "desktop-runtime", false, null, true, PairedCodexConnection(target, descriptor.fingerprint, (listOf(CodexRoute(endpoint)) + descriptor.routes).distinctBy { it.endpoint }.take(32)))
        val workspace = NativeHostReads { token }.workspace(client)
        checkpoint()
        require(workspace.mode == "desktop-runtime" && sameScope(workspace.scope, target)) { "电脑运行时身份不匹配，未保存连接" }
        val routes = NativeHostReads { token }.connectionRoutes(client, target)
        checkpoint()
        val learnedNetworks = NativeHostReads { token }.discoveryNetworks(client, target)
        checkpoint()
        return CodexPrivateAuthorization(descriptor.copy(systemEndpoints = routes, discoveryNetworks = learnedNetworks), token, workspace)
    }
}

internal object CodexPrivateCrypto {
    fun open(wire: String, target: TargetScope, identity: EasyWorkIdentity): String {
        require(CodexDiscoveryContract.validateNamed(wire, "privateReply") == null) { "电脑凭据响应格式无效" }
        val json = JSONObject(wire)
        require(PrivateConnectionRules.replyMatches(wire, target, identity.publicKey)) { "电脑凭据目标不匹配" }
        fun raw(value: String, size: Int? = null): ByteArray = easyBytes(value).also { require(easyBase64(it) == value && (size == null || it.size == size)) { "电脑凭据编码无效" } }
        val privateBytes = raw(identity.privateKey, 32)
        val secret = ByteArray(32)
        val key = X25519PrivateKeyParameters(privateBytes, 0)
        require(key.generatePublicKey().encoded.contentEquals(raw(identity.publicKey, 32))) { "设备身份密钥不匹配" }
        key.generateSecret(X25519PublicKeyParameters(raw(json.getString("ephemeralPublicKey"), 32), 0), secret, 0)
        require(secret.any { it.toInt() != 0 }) { "电脑密钥交换无效" }
        val context = PrivateConnectionRules.context(target, identity.publicKey).toByteArray(Charsets.UTF_8)
        fun hmac(k: ByteArray, v: ByteArray) = Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(k, "HmacSHA256")); doFinal(v) }
        val prk = hmac(ByteArray(32), secret)
        val derived = hmac(prk, context + byteArrayOf(1))
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(derived, "AES"), GCMParameterSpec(128, raw(json.getString("nonce"), 12)))
            cipher.updateAAD(context)
            val plain = cipher.doFinal(raw(json.getString("ciphertext")))
            return Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(plain)).toString().also { require(it.matches(Regex("[A-Za-z0-9_-]{43}"))) { "电脑凭据格式无效" } }
        } finally { privateBytes.fill(0); secret.fill(0); prk.fill(0); derived.fill(0) }
    }
}
