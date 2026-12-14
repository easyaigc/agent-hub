package com.agenthub.core

import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi

class RelayCodecOutcome(
    val value: String? = null,
    val errorCode: String? = null,
    val errorMessage: String? = null,
)

class RelayInviteResult(
    val relayUrl: String? = null,
    val roomSecret: String? = null,
    val accessToken: String? = null,
    val errorCode: String? = null,
    val errorMessage: String? = null,
)

class RelayFrameHeader(
    val version: Int,
    val directionCode: Byte,
    val seq: Long,
    val flags: Int,
    val aad27: ByteArray,
    val ciphertextStart: Int,
    val ciphertextEnd: Int,
    val tagStart: Int,
)

class RelayInnerPacket(
    val frameTypeCode: Byte,
    val flags: Int,
    val streamId: Long,
    val payload: ByteArray,
)

/**
 * Shared byte-for-byte Relay E2EE protocol constants, origin/invite validation,
 * TLV transcript encoding, and outer/inner frame packing across iOS and Android.
 */
@OptIn(ExperimentalEncodingApi::class)
object RelayProtocolCore {
    const val VERSION: Int = 1
    const val FRAME_HEADER_BYTES: Int = 10
    const val OUTER_AAD_BYTES: Int = 27
    const val GCM_TAG_BYTES: Int = 16
    const val MAX_INNER_FRAME_BYTES: Int = 65_536
    const val MAX_INNER_PAYLOAD_BYTES: Int = MAX_INNER_FRAME_BYTES - FRAME_HEADER_BYTES
    const val SESSION_WINDOW_BYTES: Int = 2 * 1024 * 1024
    const val STREAM_WINDOW_BYTES: Int = 512 * 1024
    const val MAX_TUNNEL_SEQ: Long = 1L shl 28
    const val MAX_RESPONSE_JSON_BYTES: Int = 16 * 1024 * 1024
    const val MIN_ROOM_SECRET_BYTES: Int = 16
    const val MAX_ROOM_SECRET_BYTES: Int = 256
    const val TIMESTAMP_SKEW_MS: Long = 120_000L

    private val B64_URL_REGEX = Regex("^[A-Za-z0-9_-]+$")
    private val ORIGIN_REGEX = Regex("^(https?)://([^/?#@]+)(/?)$", RegexOption.IGNORE_CASE)
    private val PORT_COLON_REGEX = Regex("^:[0-9]{1,5}$")
    private val PORT_REGEX = Regex("^[0-9]{1,5}$")

    fun uint32be(value: Long): ByteArray {
        require(value in 0L..0xffff_ffffL) { "Invalid uint32: $value" }
        return byteArrayOf(
            ((value ushr 24) and 0xff).toByte(),
            ((value ushr 16) and 0xff).toByte(),
            ((value ushr 8) and 0xff).toByte(),
            (value and 0xff).toByte(),
        )
    }

    fun uint64be(value: Long): ByteArray {
        return byteArrayOf(
            ((value ushr 56) and 0xff).toByte(),
            ((value ushr 48) and 0xff).toByte(),
            ((value ushr 40) and 0xff).toByte(),
            ((value ushr 32) and 0xff).toByte(),
            ((value ushr 24) and 0xff).toByte(),
            ((value ushr 16) and 0xff).toByte(),
            ((value ushr 8) and 0xff).toByte(),
            (value and 0xff).toByte(),
        )
    }

    fun readUInt32BE(bytes: ByteArray, offset: Int): Long {
        return ((bytes[offset].toLong() and 0xff) shl 24) or
            ((bytes[offset + 1].toLong() and 0xff) shl 16) or
            ((bytes[offset + 2].toLong() and 0xff) shl 8) or
            (bytes[offset + 3].toLong() and 0xff)
    }

    fun readUInt64BE(bytes: ByteArray, offset: Int): Long {
        var value = 0L
        for (i in 0 until 8) {
            value = (value shl 8) or (bytes[offset + i].toLong() and 0xff)
        }
        return value
    }

    fun encodeTlv(fields: List<ByteArray>): ByteArray {
        val total = fields.sumOf { 4 + it.size }
        val out = ByteArray(total)
        var pos = 0
        for (item in fields) {
            val len = uint32be(item.size.toLong())
            len.copyInto(out, destinationOffset = pos)
            pos += 4
            item.copyInto(out, destinationOffset = pos)
            pos += item.size
        }
        return out
    }

    fun hexToFixedBytes(hex: String, expectedBytes: Int): ByteArray? {
        if (hex.length != expectedBytes * 2 || !hex.all { it in '0'..'9' || it in 'a'..'f' }) {
            return null
        }
        val out = ByteArray(expectedBytes)
        for (i in 0 until expectedBytes) {
            out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }

    fun bytesToHexLower(bytes: ByteArray): String {
        val hexChars = "0123456789abcdef"
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xff
            sb.append(hexChars[v ushr 4])
            sb.append(hexChars[v and 0x0f])
        }
        return sb.toString()
    }

    fun base64UrlEncode(bytes: ByteArray): String =
        Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT).encode(bytes)

    fun base64UrlDecode(value: String?, expectedBytes: Int? = null): ByteArray? {
        if (value.isNullOrEmpty() || !B64_URL_REGEX.matches(value)) return null
        val decoded = try {
            Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT_OPTIONAL).decode(value)
        } catch (_: Exception) {
            return null
        }
        if (expectedBytes != null && decoded.size != expectedBytes) return null
        return decoded
    }

    fun isPrivateOrLoopbackHost(hostname: String): Boolean {
        val bare = hostname.removeSurrounding("[", "]").lowercase()
        if (bare == "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local")) return true
        val parts = bare.split('.')
        if (parts.size == 4) {
            val octets = parts.map { it.toIntOrNull()?.takeIf { n -> n in 0..255 } }
            if (octets.all { it != null }) {
                val a = octets[0]!!
                val b = octets[1]!!
                if (a == 0 || a == 10 || a == 127) return true
                if (a == 169 && b == 254) return true
                if (a == 172 && b in 16..31) return true
                if (a == 192 && b == 168) return true
                if (a == 100 && b in 64..127) return true
                return false
            }
        }
        if (':' in bare) {
            if (bare == "::1" || bare == "::" ||
                bare.startsWith("fc") || bare.startsWith("fd") || bare.startsWith("fe80:") ||
                bare.startsWith("::ffff:127.") || bare.startsWith("::ffff:10.") ||
                bare.startsWith("::ffff:192.168.") || bare.startsWith("::ffff:169.254.")
            ) {
                return true
            }
        }
        return false
    }

    fun isLoopbackHost(hostname: String): Boolean {
        val bare = hostname.removeSurrounding("[", "]").lowercase()
        return bare == "127.0.0.1" || bare == "::1" || bare == "localhost"
    }

    fun canonicalRelayOrigin(
        rawUrl: String,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): RelayCodecOutcome {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty() || trimmed.length > 512) {
            return RelayCodecOutcome(
                errorCode = "INVALID_RELAY_ORIGIN",
                errorMessage = "请输入有效的中继服务地址（如 https://relay.example.com）",
            )
        }
        val match = ORIGIN_REGEX.matchEntire(trimmed)
            ?: return RelayCodecOutcome(
                errorCode = "INVALID_RELAY_ORIGIN",
                errorMessage = "中继地址必须是纯 https:// 域名，不包含路径、参数或账号密码",
            )
        val proto = match.groupValues[1].lowercase() + ":"
        val authority = match.groupValues[2]
        val hostname: String
        var portStr = ""
        if (authority.startsWith("[")) {
            val end = authority.indexOf(']')
            if (end == -1) {
                return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "无效的 IPv6 地址")
            }
            hostname = authority.substring(0, end + 1).lowercase()
            val rest = authority.substring(end + 1)
            if (rest.isNotEmpty()) {
                if (!PORT_COLON_REGEX.matches(rest)) {
                    return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "无效的端口")
                }
                portStr = rest.substring(1)
            }
        } else {
            val colon = authority.lastIndexOf(':')
            if (colon != -1) {
                hostname = authority.substring(0, colon).lowercase()
                portStr = authority.substring(colon + 1)
                if (!PORT_REGEX.matches(portStr)) {
                    return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "无效的端口")
                }
            } else {
                hostname = authority.lowercase()
            }
        }
        if (hostname.isEmpty() || hostname.any(Char::isWhitespace)) {
            return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "中继地址缺少有效域名")
        }
        if (portStr.isNotEmpty()) {
            val port = portStr.toIntOrNull()
            if (port == null || port !in 1..65535) {
                return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "中继端口必须在 1–65535 之间")
            }
        }
        if (proto == "http:") {
            if (!allowLoopbackHttp || !isLoopbackHost(hostname)) {
                return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "中继服务必须使用 https://")
            }
        } else if (proto != "https:") {
            return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "中继服务必须使用 https://")
        }
        if (!allowPrivateHttps && !allowLoopbackHttp && isPrivateOrLoopbackHost(hostname)) {
            return RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "中继地址不能指向内网或回环地址")
        }
        val defaultPort = if (proto == "https:") "443" else "80"
        val portPart = if (portStr.isNotEmpty() && portStr != defaultPort) ":$portStr" else ""
        return RelayCodecOutcome(value = "$proto//$hostname$portPart")
    }

    fun relayOriginToWsUrl(canonicalOrigin: String, path: String = "/relay/v1/client"): RelayCodecOutcome = when {
        canonicalOrigin.startsWith("https://") -> RelayCodecOutcome(value = "wss://${canonicalOrigin.removePrefix("https://")}$path")
        canonicalOrigin.startsWith("http://") -> RelayCodecOutcome(value = "ws://${canonicalOrigin.removePrefix("http://")}$path")
        else -> RelayCodecOutcome(errorCode = "INVALID_RELAY_ORIGIN", errorMessage = "无效的中继地址")
    }

    fun validateRoomSecret(secret: String): RelayCodecOutcome {
        val trimmed = secret.trim()
        val bytes = trimmed.encodeToByteArray()
        if (bytes.size < MIN_ROOM_SECRET_BYTES || bytes.size > MAX_ROOM_SECRET_BYTES) {
            return RelayCodecOutcome(errorCode = "RELAY_ROOM_REQUIRED", errorMessage = "房间口令长度需在 16–256 字节之间")
        }
        if (bytes.toSet().size < 6) {
            return RelayCodecOutcome(errorCode = "RELAY_ROOM_REQUIRED", errorMessage = "房间口令复杂度过低，请使用随机高熵口令")
        }
        return RelayCodecOutcome(value = trimmed)
    }

    fun formatRelayInviteUri(
        relayUrl: String,
        roomSecret: String,
        accessToken: String? = null,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): RelayCodecOutcome {
        val originRes = canonicalRelayOrigin(relayUrl, allowLoopbackHttp, allowPrivateHttps)
        val origin = originRes.value ?: return originRes
        val secretRes = validateRoomSecret(roomSecret)
        val secret = secretRes.value ?: return secretRes
        val parts = mutableListOf(
            "relay=${percentEncode(origin)}",
            "room=${percentEncode(secret)}",
        )
        accessToken?.trim()?.takeIf { it.isNotEmpty() }?.let {
            parts.add("token=${percentEncode(it)}")
        }
        return RelayCodecOutcome(value = "ahrelay://v1?${parts.joinToString("&")}")
    }

    fun parseRelayInviteUri(
        uri: String,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): RelayInviteResult {
        val trimmed = uri.trim()
        if (!trimmed.startsWith("ahrelay://v1?") || trimmed.length > 2048) {
            return RelayInviteResult(
                errorCode = "INVALID_RELAY_INVITE",
                errorMessage = "无效的中继邀请链接（应以 ahrelay://v1? 开头）",
            )
        }
        val query = trimmed.removePrefix("ahrelay://v1?")
        val seen = mutableMapOf<String, String>()
        for (part in query.split('&')) {
            val eq = part.indexOf('=')
            if (part.isEmpty() || eq <= 0) {
                return RelayInviteResult(
                    errorCode = "INVALID_RELAY_INVITE",
                    errorMessage = "中继邀请链接参数格式错误",
                )
            }
            val key = percentDecode(part.substring(0, eq))
            val value = percentDecode(part.substring(eq + 1))
            if (key == null || value == null || key !in setOf("relay", "room", "token") || key in seen) {
                return RelayInviteResult(
                    errorCode = "INVALID_RELAY_INVITE",
                    errorMessage = "中继邀请链接包含重复或非法参数",
                )
            }
            seen[key] = value
        }
        val originRes = canonicalRelayOrigin(seen["relay"].orEmpty(), allowLoopbackHttp, allowPrivateHttps)
        val origin = originRes.value ?: return RelayInviteResult(
            errorCode = originRes.errorCode,
            errorMessage = originRes.errorMessage,
        )
        val secretRes = validateRoomSecret(seen["room"].orEmpty())
        val secret = secretRes.value ?: return RelayInviteResult(
            errorCode = secretRes.errorCode,
            errorMessage = secretRes.errorMessage,
        )
        val token = seen["token"]
        if (token != null && token.length !in 8..512) {
            return RelayInviteResult(
                errorCode = "INVALID_RELAY_INVITE",
                errorMessage = "中继访问令牌长度无效",
            )
        }
        return RelayInviteResult(relayUrl = origin, roomSecret = secret, accessToken = token)
    }

    fun encodeRelayTargetBytes(
        agentId: String,
        hostId: String,
        workspaceId: String,
        runtimeId: String,
    ): ByteArray = encodeTlv(
        listOf(
            agentId.encodeToByteArray(),
            hostId.encodeToByteArray(),
            workspaceId.encodeToByteArray(),
            runtimeId.encodeToByteArray(),
        ),
    )

    fun encodeCanonicalCaps(caps: List<String>): ByteArray {
        val unique = caps.toSet().sortedWith { a, b ->
            val ab = a.encodeToByteArray()
            val bb = b.encodeToByteArray()
            val len = minOf(ab.size, bb.size)
            for (i in 0 until len) {
                val d = (ab[i].toInt() and 0xff) - (bb[i].toInt() and 0xff)
                if (d != 0) return@sortedWith d
            }
            ab.size - bb.size
        }
        val fields = ArrayList<ByteArray>(unique.size + 1)
        fields.add(uint32be(unique.size.toLong()))
        for (item in unique) fields.add(item.encodeToByteArray())
        return encodeTlv(fields)
    }

    fun buildRoomIdInput(canonicalOrigin: String, roomAdmitPub32: ByteArray): ByteArray {
        require(roomAdmitPub32.size == 32) { "roomAdmitPub must be 32B" }
        return encodeTlv(
            listOf(
                "agent-hub-relay-room-id-v1".encodeToByteArray(),
                canonicalOrigin.encodeToByteArray(),
                roomAdmitPub32,
            ),
        )
    }

    fun buildRoomAdmitSignInput(
        challenge32: ByteArray,
        wsConnId16: ByteArray,
        canonicalOrigin: String,
        roomId: String,
        role: String,
        timestampMs: Long,
    ): ByteArray {
        require(challenge32.size == 32 && wsConnId16.size == 16) { "Invalid challenge/wsConnId length" }
        return encodeTlv(
            listOf(
                "agent-hub-relay-admit-v1".encodeToByteArray(),
                challenge32,
                wsConnId16,
                canonicalOrigin.encodeToByteArray(),
                roomId.encodeToByteArray(),
                role.encodeToByteArray(),
                uint64be(timestampMs),
            ),
        )
    }

    fun buildTunnelTranscript(
        canonicalOrigin: String,
        roomId: String,
        agentId: String,
        hostId: String,
        workspaceId: String,
        runtimeId: String,
        relayTunnelId16: ByteArray,
        clientEphPub32: ByteArray,
        clientNonce16: ByteArray,
        hostEphPub32: ByteArray,
        hostNonce16: ByteArray,
        hostCertFingerprintHex: String,
        clientCaps: List<String>,
        hostCaps: List<String>,
    ): ByteArray? {
        if (relayTunnelId16.size != 16 || clientEphPub32.size != 32 ||
            clientNonce16.size != 16 || hostEphPub32.size != 32 || hostNonce16.size != 16
        ) {
            return null
        }
        val fpBytes = hexToFixedBytes(hostCertFingerprintHex, 32) ?: return null
        return encodeTlv(
            listOf(
                "agent-hub-relay-e2ee-v1".encodeToByteArray(),
                canonicalOrigin.encodeToByteArray(),
                roomId.encodeToByteArray(),
                encodeRelayTargetBytes(agentId, hostId, workspaceId, runtimeId),
                relayTunnelId16,
                clientEphPub32,
                clientNonce16,
                hostEphPub32,
                hostNonce16,
                fpBytes,
                encodeCanonicalCaps(clientCaps),
                encodeCanonicalCaps(hostCaps),
            ),
        )
    }

    fun buildOuterFrameAad(
        relayTunnelId16: ByteArray,
        directionCode: Byte,
        seq: Long,
        flags: Int = 0,
    ): ByteArray {
        require(relayTunnelId16.size == 16 && seq >= 1L) { "Invalid outer frame AAD fields" }
        val aad = ByteArray(OUTER_AAD_BYTES)
        aad[0] = VERSION.toByte()
        relayTunnelId16.copyInto(aad, destinationOffset = 1)
        aad[17] = directionCode
        uint64be(seq).copyInto(aad, destinationOffset = 18)
        aad[26] = (flags and 0xff).toByte()
        return aad
    }

    fun unpackOuterHeader(packet: ByteArray): RelayFrameHeader? {
        if (packet.size < OUTER_AAD_BYTES + GCM_TAG_BYTES) return null
        val aad27 = packet.copyOfRange(0, OUTER_AAD_BYTES)
        val version = aad27[0].toInt() and 0xff
        if (version != VERSION) return null
        val dir = aad27[17]
        if (dir != 0x01.toByte() && dir != 0x02.toByte()) return null
        val seq = readUInt64BE(aad27, 18)
        if (seq < 1L) return null
        val tagStart = packet.size - GCM_TAG_BYTES
        return RelayFrameHeader(
            version = version,
            directionCode = dir,
            seq = seq,
            flags = aad27[26].toInt() and 0xff,
            aad27 = aad27,
            ciphertextStart = OUTER_AAD_BYTES,
            ciphertextEnd = tagStart,
            tagStart = tagStart,
        )
    }

    fun encodeInnerFrame(
        frameTypeCode: Byte,
        flags: Int,
        streamId: Long,
        payload: ByteArray,
    ): ByteArray? {
        if (payload.size > MAX_INNER_PAYLOAD_BYTES) return null
        val out = ByteArray(FRAME_HEADER_BYTES + payload.size)
        out[0] = frameTypeCode
        out[1] = (flags and 0xff).toByte()
        uint32be(streamId).copyInto(out, destinationOffset = 2)
        uint32be(payload.size.toLong()).copyInto(out, destinationOffset = 6)
        payload.copyInto(out, destinationOffset = FRAME_HEADER_BYTES)
        return out
    }

    fun decodeInnerFrame(bytes: ByteArray): RelayInnerPacket? {
        if (bytes.size < FRAME_HEADER_BYTES || bytes.size > MAX_INNER_FRAME_BYTES) return null
        val typeCode = bytes[0]
        val typeInt = typeCode.toInt() and 0xff
        if (typeInt !in 1..10) return null
        val flags = bytes[1].toInt() and 0xff
        val streamId = readUInt32BE(bytes, 2)
        val payloadLen = readUInt32BE(bytes, 6).toInt()
        if (FRAME_HEADER_BYTES + payloadLen != bytes.size) return null
        val payload = bytes.copyOfRange(FRAME_HEADER_BYTES, bytes.size)
        return RelayInnerPacket(typeCode, flags, streamId, payload)
    }

    private fun isUnreserved(b: Int): Boolean =
        (b in 'A'.code..'Z'.code) ||
            (b in 'a'.code..'z'.code) ||
            (b in '0'.code..'9'.code) ||
            b == '-'.code || b == '.'.code || b == '_'.code || b == '~'.code

    private fun percentEncode(value: String): String {
        val hex = "0123456789ABCDEF"
        val bytes = value.encodeToByteArray()
        val sb = StringBuilder(bytes.size)
        for (raw in bytes) {
            val b = raw.toInt() and 0xff
            if (isUnreserved(b)) {
                sb.append(b.toChar())
            } else {
                sb.append('%')
                sb.append(hex[b ushr 4])
                sb.append(hex[b and 0x0f])
            }
        }
        return sb.toString()
    }

    private fun percentDecode(value: String): String? {
        val out = ArrayList<Byte>(value.length)
        var i = 0
        while (i < value.length) {
            val ch = value[i]
            if (ch == '%') {
                if (i + 2 >= value.length) return null
                val hi = value[i + 1].digitToIntOrNull(16) ?: return null
                val lo = value[i + 2].digitToIntOrNull(16) ?: return null
                out.add(((hi shl 4) or lo).toByte())
                i += 3
            } else {
                for (b in ch.toString().encodeToByteArray()) out.add(b)
                i++
            }
        }
        return out.toByteArray().decodeToString()
    }
}
