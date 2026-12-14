package com.agenthub.android

import com.agenthub.core.RelayProtocolCore
import com.agenthub.core.TargetScope
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.engines.RSABlindedEngine
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.RSAKeyParameters
import org.bouncycastle.crypto.params.X25519PrivateKeyParameters
import org.bouncycastle.crypto.params.X25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.bouncycastle.crypto.signers.PSSSigner
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.interfaces.ECPublicKey
import java.security.interfaces.RSAPublicKey
import java.util.Base64
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

// MARK: - Protocol Constants (byte-for-byte parity with packages/protocol/src/relay-transport.ts)

object RelayProtocolConstants {
    const val VERSION: Int = RelayProtocolCore.VERSION
    const val FRAME_HEADER_BYTES: Int = RelayProtocolCore.FRAME_HEADER_BYTES
    const val OUTER_AAD_BYTES: Int = RelayProtocolCore.OUTER_AAD_BYTES
    const val GCM_TAG_BYTES: Int = RelayProtocolCore.GCM_TAG_BYTES
    const val MAX_INNER_FRAME_BYTES: Int = RelayProtocolCore.MAX_INNER_FRAME_BYTES
    const val MAX_INNER_PAYLOAD_BYTES: Int = RelayProtocolCore.MAX_INNER_PAYLOAD_BYTES
    const val SESSION_WINDOW_BYTES: Int = RelayProtocolCore.SESSION_WINDOW_BYTES
    const val STREAM_WINDOW_BYTES: Int = RelayProtocolCore.STREAM_WINDOW_BYTES
    const val MAX_TUNNEL_SEQ: Long = RelayProtocolCore.MAX_TUNNEL_SEQ
    const val MAX_RESPONSE_JSON_BYTES: Int = RelayProtocolCore.MAX_RESPONSE_JSON_BYTES
    const val MIN_ROOM_SECRET_BYTES: Int = RelayProtocolCore.MIN_ROOM_SECRET_BYTES
    const val MAX_ROOM_SECRET_BYTES: Int = RelayProtocolCore.MAX_ROOM_SECRET_BYTES
    const val TIMESTAMP_SKEW_MS: Long = RelayProtocolCore.TIMESTAMP_SKEW_MS
}

enum class RelayNetworkMode(val wireValue: String, val title: String, val subtitle: String) {
    DIRECT("direct", "仅直连", "仅通过局域网或 Tailscale 直连电脑"),
    HYBRID("hybrid", "混合模式", "优先局域网/Tailscale 直连，不通时自动经中继 E2EE 连接"),
    RELAY("relay", "纯中继", "所有请求均经中继服务端到端加密转发，不依赖同一局域网");

    companion object {
        fun fromWire(raw: String?): RelayNetworkMode = when (raw) {
            "hybrid" -> HYBRID
            "relay" -> RELAY
            else -> DIRECT
        }
    }
}

enum class RelayDirection(val code: Byte) {
    C2H(0x01),
    H2C(0x02);

    companion object {
        fun fromByte(b: Byte): RelayDirection = when (b) {
            0x01.toByte() -> C2H
            0x02.toByte() -> H2C
            else -> throw RelayException("PROTOCOL_ERROR", "Invalid outer frame direction")
        }
    }
}

enum class RelayInnerFrameType(val code: Byte) {
    HTTP_REQ_HEAD(0x01),
    HTTP_REQ_BODY(0x02),
    HTTP_RES_HEAD(0x03),
    HTTP_RES_BODY(0x04),
    STREAM_WINDOW(0x05),
    STREAM_ABORT(0x06),
    P2P_SIGNAL(0x07),
    PING_PONG(0x08),
    TUNNEL_AUTH(0x09),
    TUNNEL_FINISHED(0x0a);

    companion object {
        fun fromByte(b: Byte): RelayInnerFrameType = entries.firstOrNull { it.code == b }
            ?: throw RelayException("PROTOCOL_ERROR", "Unknown inner frame type: ${b.toInt() and 0xff}")
    }
}

object RelayFrameFlags {
    const val NONE: Int = 0x00
    const val END_STREAM: Int = 0x01
    const val COMPRESSED_GZIP: Int = 0x02
    const val COMPRESSED_ZSTD: Int = 0x04
    const val PONG: Int = 0x08
}

data class RelayMachineTarget(
    val agentId: String,
    val hostId: String,
    val workspaceId: String,
    val runtimeId: String,
) {
    fun toTargetScope(): TargetScope = TargetScope(agentId, null, null, hostId, workspaceId, runtimeId)
    fun toJson(): JSONObject = JSONObject()
        .put("agentId", agentId)
        .put("hostId", hostId)
        .put("workspaceId", workspaceId)
        .put("runtimeId", runtimeId)

    companion object {
        fun fromTargetScope(scope: TargetScope): RelayMachineTarget =
            RelayMachineTarget(scope.agentId, scope.hostId, scope.workspaceId, scope.runtimeId)

        fun fromJson(json: JSONObject): RelayMachineTarget = RelayMachineTarget(
            agentId = json.getString("agentId"),
            hostId = json.getString("hostId"),
            workspaceId = json.getString("workspaceId"),
            runtimeId = json.getString("runtimeId"),
        )
    }
}

data class RelayHostPresence(
    val hostId: String,
    val target: RelayMachineTarget,
    val displayName: String,
    val platform: String,
    val fingerprint: String,
    val supportsAntigravity: Boolean,
    val protocolVersion: Int,
    val connectionEpoch: Int,
    val onlineSince: String,
) {
    companion object {
        fun fromJson(json: JSONObject): RelayHostPresence = RelayHostPresence(
            hostId = json.getString("hostId"),
            target = RelayMachineTarget.fromJson(json.getJSONObject("target")),
            displayName = json.getString("displayName"),
            platform = json.optString("platform", "unknown"),
            fingerprint = json.getString("fingerprint").lowercase(),
            supportsAntigravity = json.optBoolean("supportsAntigravity", false),
            protocolVersion = json.optInt("protocolVersion", 1),
            connectionEpoch = json.optInt("connectionEpoch", 0),
            onlineSince = json.optString("onlineSince", ""),
        )
    }
}

data class RelayHostDescriptor(
    val version: Int,
    val agentId: String,
    val name: String,
    val platform: String,
    val target: RelayMachineTarget,
    val fingerprint: String,
    val connectionMode: String,
    val supportsAntigravity: Boolean,
) {
    companion object {
        fun fromJson(json: JSONObject): RelayHostDescriptor = RelayHostDescriptor(
            version = json.getInt("version"),
            agentId = json.getString("agentId"),
            name = json.getString("name"),
            platform = json.optString("platform", "unknown"),
            target = RelayMachineTarget.fromJson(json.getJSONObject("target")),
            fingerprint = json.getString("fingerprint").lowercase(),
            connectionMode = json.getString("connectionMode"),
            supportsAntigravity = json.optBoolean("supportsAntigravity", false),
        )
    }
}

data class RelayPeerRoute(
    val relayUrl: String,
    val roomId: String,
    val configRevision: Int,
    val lastVerifiedAt: String? = null,
    val lastTransportUsed: String? = null,
    val active: Boolean = true,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("relayUrl", relayUrl)
        .put("roomId", roomId)
        .put("configRevision", configRevision)
        .put("active", active)
        .apply {
            lastVerifiedAt?.let { put("lastVerifiedAt", it) }
            lastTransportUsed?.let { put("lastTransportUsed", it) }
        }

    companion object {
        fun fromJson(json: JSONObject): RelayPeerRoute = RelayPeerRoute(
            relayUrl = json.getString("relayUrl"),
            roomId = json.getString("roomId"),
            configRevision = json.optInt("configRevision", 1),
            lastVerifiedAt = json.optString("lastVerifiedAt").takeIf { it.isNotEmpty() },
            lastTransportUsed = json.optString("lastTransportUsed").takeIf { it.isNotEmpty() },
            active = json.optBoolean("active", true),
        )
    }
}

data class RelayInviteConfig(
    val relayUrl: String,
    val roomSecret: String,
    val accessToken: String?,
)

data class RelayInnerFrame(
    val frameType: RelayInnerFrameType,
    val flags: Int,
    val streamId: Long,
    val payload: ByteArray,
)

data class RelayUnpackedOuterFrame(
    val version: Int,
    val relayTunnelId16: ByteArray,
    val direction: RelayDirection,
    val seq: Long,
    val flags: Int,
    val aad27: ByteArray,
    val ciphertext: ByteArray,
    val authTag16: ByteArray,
)

class RelayException(
    val code: String,
    message: String,
    val dispatched: Boolean = false,
    cause: Throwable? = null,
) : Exception(message, cause)

object RelayCodec {
    private val secureRandom = SecureRandom()

    fun uint32be(value: Long): ByteArray = RelayProtocolCore.uint32be(value)

    fun uint64be(value: Long): ByteArray = RelayProtocolCore.uint64be(value)

    fun readUInt32BE(bytes: ByteArray, offset: Int): Long = RelayProtocolCore.readUInt32BE(bytes, offset)

    fun readUInt64BE(bytes: ByteArray, offset: Int): Long = RelayProtocolCore.readUInt64BE(bytes, offset)

    fun encodeTlv(vararg fields: Any): ByteArray = RelayProtocolCore.encodeTlv(
        fields.map { f ->
            when (f) {
                is ByteArray -> f
                is String -> f.toByteArray(Charsets.UTF_8)
                else -> throw IllegalArgumentException("Unsupported TLV field type")
            }
        },
    )

    fun hexToFixedBytes(hex: String, expectedBytes: Int): ByteArray =
        RelayProtocolCore.hexToFixedBytes(hex, expectedBytes)
            ?: throw RelayException("PROTOCOL_ERROR", "Expected ${expectedBytes * 2}-char lowercase hex")

    fun bytesToHexLower(bytes: ByteArray): String = RelayProtocolCore.bytesToHexLower(bytes)

    fun base64UrlEncode(bytes: ByteArray): String = RelayProtocolCore.base64UrlEncode(bytes)

    fun base64UrlDecode(value: String?, expectedBytes: Int? = null): ByteArray? =
        RelayProtocolCore.base64UrlDecode(value, expectedBytes)

    fun canonicalRelayOrigin(
        rawUrl: String,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): String {
        val result = RelayProtocolCore.canonicalRelayOrigin(rawUrl, allowLoopbackHttp, allowPrivateHttps)
        return result.value ?: throw RelayException(result.errorCode ?: "INVALID_RELAY_ORIGIN", result.errorMessage ?: "无效的中继地址")
    }

    fun relayOriginToWsUrl(canonicalOrigin: String, path: String = "/relay/v1/client"): String {
        val result = RelayProtocolCore.relayOriginToWsUrl(canonicalOrigin, path)
        return result.value ?: throw RelayException(result.errorCode ?: "INVALID_RELAY_ORIGIN", result.errorMessage ?: "无效的中继地址")
    }

    fun assertStrongRoomSecret(secret: String): String {
        val result = RelayProtocolCore.validateRoomSecret(secret)
        return result.value ?: throw RelayException(result.errorCode ?: "RELAY_ROOM_REQUIRED", result.errorMessage ?: "房间口令无效")
    }

    fun generateStrongRoomSecret(): String {
        val bytes = ByteArray(24)
        secureRandom.nextBytes(bytes)
        return base64UrlEncode(bytes)
    }

    fun formatRelayInviteUri(
        relayUrl: String,
        roomSecret: String,
        accessToken: String? = null,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): String {
        val result = RelayProtocolCore.formatRelayInviteUri(relayUrl, roomSecret, accessToken, allowLoopbackHttp, allowPrivateHttps)
        return result.value ?: throw RelayException(result.errorCode ?: "INVALID_RELAY_INVITE", result.errorMessage ?: "中继邀请链接生成失败")
    }

    fun parseRelayInviteUri(
        uri: String,
        allowLoopbackHttp: Boolean = false,
        allowPrivateHttps: Boolean = false,
    ): RelayInviteConfig {
        val result = RelayProtocolCore.parseRelayInviteUri(uri, allowLoopbackHttp, allowPrivateHttps)
        val url = result.relayUrl
        val secret = result.roomSecret
        if (url == null || secret == null) {
            throw RelayException(result.errorCode ?: "INVALID_RELAY_INVITE", result.errorMessage ?: "无效的中继邀请链接")
        }
        return RelayInviteConfig(url, secret, result.accessToken)
    }

    fun encodeRelayTargetBytes(target: RelayMachineTarget): ByteArray =
        RelayProtocolCore.encodeRelayTargetBytes(target.agentId, target.hostId, target.workspaceId, target.runtimeId)

    fun encodeCanonicalCaps(caps: List<String>): ByteArray =
        RelayProtocolCore.encodeCanonicalCaps(caps)

    fun buildRoomIdInput(canonicalOrigin: String, roomAdmitPub32: ByteArray): ByteArray =
        RelayProtocolCore.buildRoomIdInput(canonicalOrigin, roomAdmitPub32)

    fun buildRoomAdmitSignInput(
        challenge32: ByteArray,
        wsConnId16: ByteArray,
        canonicalOrigin: String,
        roomId: String,
        role: String,
        timestampMs: Long,
    ): ByteArray = RelayProtocolCore.buildRoomAdmitSignInput(challenge32, wsConnId16, canonicalOrigin, roomId, role, timestampMs)

    fun buildTunnelTranscript(
        canonicalOrigin: String,
        roomId: String,
        target: RelayMachineTarget,
        relayTunnelId16: ByteArray,
        clientEphPub32: ByteArray,
        clientNonce16: ByteArray,
        hostEphPub32: ByteArray,
        hostNonce16: ByteArray,
        hostCertFingerprintHex: String,
        clientCaps: List<String>,
        hostCaps: List<String>,
    ): ByteArray = RelayProtocolCore.buildTunnelTranscript(
        canonicalOrigin = canonicalOrigin,
        roomId = roomId,
        agentId = target.agentId,
        hostId = target.hostId,
        workspaceId = target.workspaceId,
        runtimeId = target.runtimeId,
        relayTunnelId16 = relayTunnelId16,
        clientEphPub32 = clientEphPub32,
        clientNonce16 = clientNonce16,
        hostEphPub32 = hostEphPub32,
        hostNonce16 = hostNonce16,
        hostCertFingerprintHex = hostCertFingerprintHex,
        clientCaps = clientCaps,
        hostCaps = hostCaps,
    ) ?: throw RelayException("PROTOCOL_ERROR", "Invalid handshake field sizes")

    fun buildOuterFrameAad(
        relayTunnelId16: ByteArray,
        direction: RelayDirection,
        seq: Long,
        flags: Int = 0,
    ): ByteArray = RelayProtocolCore.buildOuterFrameAad(relayTunnelId16, direction.code, seq, flags)

    fun unpackOuterEncryptedFrame(packet: ByteArray): RelayUnpackedOuterFrame {
        val header = RelayProtocolCore.unpackOuterHeader(packet)
            ?: throw RelayException("PROTOCOL_ERROR", "Invalid outer frame")
        return RelayUnpackedOuterFrame(
            version = header.version,
            relayTunnelId16 = header.aad27.copyOfRange(1, 17),
            direction = RelayDirection.fromByte(header.directionCode),
            seq = header.seq,
            flags = header.flags,
            aad27 = header.aad27,
            ciphertext = packet.copyOfRange(header.ciphertextStart, header.ciphertextEnd),
            authTag16 = packet.copyOfRange(header.tagStart, packet.size),
        )
    }

    fun encodeInnerFrame(frame: RelayInnerFrame): ByteArray =
        RelayProtocolCore.encodeInnerFrame(frame.frameType.code, frame.flags, frame.streamId, frame.payload)
            ?: throw RelayException("PROTOCOL_ERROR", "Inner frame exceeds 64 KiB limit")

    fun decodeInnerFrame(bytes: ByteArray): RelayInnerFrame {
        val packet = RelayProtocolCore.decodeInnerFrame(bytes)
            ?: throw RelayException("PROTOCOL_ERROR", "Invalid inner frame")
        return RelayInnerFrame(
            frameType = RelayInnerFrameType.fromByte(packet.frameTypeCode),
            flags = packet.flags,
            streamId = packet.streamId,
            payload = packet.payload,
        )
    }
}

// MARK: - Crypto Primitives (BouncyCastle Ed25519, X25519, RSA-PSS-SHA256, ECDSA-P256-P1363, HKDF, AES-256-GCM)

data class DerivedRelayRoomKeys(
    val roomAdmitPrivKey: Ed25519PrivateKeyParameters,
    val roomAdmitPub32: ByteArray,
    val roomId: String,
    val roomE2eePsk32: ByteArray,
)

data class DerivedRelayTunnelKeys(
    val transcript: ByteArray,
    val transcriptHash32: ByteArray,
    val c2hKey32: ByteArray,
    val c2hIv12: ByteArray,
    val h2cKey32: ByteArray,
    val h2cIv12: ByteArray,
    val hostFinished32: ByteArray,
    val clientFinished32: ByteArray,
)

data class EphemeralX25519Pair(
    val privateKey: X25519PrivateKeyParameters,
    val publicKey32: ByteArray,
)

object RelayCrypto {
    private val random = SecureRandom()

    fun randomBytes(count: Int): ByteArray = ByteArray(count).also { random.nextBytes(it) }

    fun sha256(data: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(data)

    fun hmacSha256(key: ByteArray, message: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(message)
    }

    fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        val effectiveSalt = if (salt.isEmpty()) ByteArray(32) else salt
        val prk = hmacSha256(effectiveSalt, ikm)
        val out = ByteArrayOutputStream(length)
        var t = ByteArray(0)
        var counter = 1
        while (out.size() < length) {
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(prk, "HmacSHA256"))
            mac.update(t)
            mac.update(info)
            mac.update(counter.toByte())
            t = mac.doFinal()
            out.write(t, 0, minOf(t.size, length - out.size()))
            counter++
        }
        return out.toByteArray()
    }

    fun constantTimeEqual(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)

    fun computeRoomId(canonicalOrigin: String, roomAdmitPub32: ByteArray): String =
        RelayCodec.base64UrlEncode(sha256(RelayCodec.buildRoomIdInput(canonicalOrigin, roomAdmitPub32)))

    fun deriveRoomKeys(roomSecret: String, canonicalOrigin: String): DerivedRelayRoomKeys {
        val validated = RelayCodec.assertStrongRoomSecret(roomSecret)
        val secretBytes = validated.toByteArray(Charsets.UTF_8)
        val seed = hkdfSha256(
            ikm = secretBytes,
            salt = canonicalOrigin.toByteArray(Charsets.UTF_8),
            info = "agent-hub-relay-room-admit-ed25519-v1".toByteArray(Charsets.UTF_8),
            length = 32,
        )
        val priv = Ed25519PrivateKeyParameters(seed, 0)
        val pub32 = priv.generatePublicKey().encoded
        val roomId = computeRoomId(canonicalOrigin, pub32)
        val psk32 = hkdfSha256(
            ikm = secretBytes,
            salt = roomId.toByteArray(Charsets.UTF_8),
            info = "agent-hub-relay-room-e2ee-psk-v1".toByteArray(Charsets.UTF_8),
            length = 32,
        )
        return DerivedRelayRoomKeys(priv, pub32, roomId, psk32)
    }

    fun signRoomAdmission(
        keys: DerivedRelayRoomKeys,
        challenge32: ByteArray,
        wsConnId16: ByteArray,
        canonicalOrigin: String,
        timestampMs: Long,
    ): ByteArray {
        val msg = RelayCodec.buildRoomAdmitSignInput(
            challenge32, wsConnId16, canonicalOrigin, keys.roomId, "client", timestampMs,
        )
        val signer = Ed25519Signer()
        signer.init(true, keys.roomAdmitPrivKey)
        signer.update(msg, 0, msg.size)
        return signer.generateSignature()
    }

    fun parseLeafCertificatePem(certPem: String): Pair<X509Certificate, String> {
        val begin = "-----BEGIN CERTIFICATE-----"
        val end = "-----END CERTIFICATE-----"
        val sIdx = certPem.indexOf(begin)
        val eIdx = if (sIdx >= 0) certPem.indexOf(end, sIdx + begin.length) else -1
        if (sIdx < 0 || eIdx < 0) {
            throw RelayException("RELAY_HANDSHAKE_FAILED", "INVALID_CERTIFICATE")
        }
        val b64 = certPem.substring(sIdx + begin.length, eIdx).replace(Regex("\\s+"), "")
        val der = try { Base64.getDecoder().decode(b64) } catch (_: Exception) {
            throw RelayException("RELAY_HANDSHAKE_FAILED", "INVALID_CERTIFICATE")
        }
        val cert = try {
            CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(der)) as X509Certificate
        } catch (_: Exception) {
            throw RelayException("RELAY_HANDSHAKE_FAILED", "INVALID_CERTIFICATE")
        }
        val fp = RelayCodec.bytesToHexLower(sha256(cert.encoded))
        return cert to fp
    }

    private fun ecdsaP1363ToDer(raw64: ByteArray): ByteArray {
        if (raw64.size != 64) throw RelayException("RELAY_HANDSHAKE_FAILED", "INVALID_ECDSA_SIG_LENGTH")
        fun encodeInt(slice: ByteArray): ByteArray {
            var start = 0
            while (start < slice.size - 1 && slice[start] == 0.toByte()) start++
            val trimmed = slice.copyOfRange(start, slice.size)
            val needsPad = (trimmed[0].toInt() and 0x80) != 0
            val len = trimmed.size + if (needsPad) 1 else 0
            val out = ByteArray(2 + len)
            out[0] = 0x02
            out[1] = len.toByte()
            if (needsPad) {
                out[2] = 0x00
                System.arraycopy(trimmed, 0, out, 3, trimmed.size)
            } else {
                System.arraycopy(trimmed, 0, out, 2, trimmed.size)
            }
            return out
        }
        val r = encodeInt(raw64.copyOfRange(0, 32))
        val s = encodeInt(raw64.copyOfRange(32, 64))
        val seq = ByteArray(2 + r.size + s.size)
        seq[0] = 0x30
        seq[1] = (r.size + s.size).toByte()
        System.arraycopy(r, 0, seq, 2, r.size)
        System.arraycopy(s, 0, seq, 2 + r.size, s.size)
        return seq
    }

    fun verifyWithHostCertPem(certPem: String, payload: ByteArray, signature: ByteArray): String {
        val (cert, fp) = parseLeafCertificatePem(certPem)
        val ok = when (val pub = cert.publicKey) {
            is RSAPublicKey -> {
                if (pub.modulus.bitLength() < 2048) {
                    throw RelayException("RELAY_HANDSHAKE_FAILED", "WEAK_RSA_KEY")
                }
                val signer = PSSSigner(RSABlindedEngine(), SHA256Digest(), SHA256Digest(), 32)
                signer.init(false, RSAKeyParameters(false, pub.modulus, pub.publicExponent))
                signer.update(payload, 0, payload.size)
                signer.verifySignature(signature)
            }
            is ECPublicKey -> {
                if (pub.params.curve.field.fieldSize != 256 || signature.size != 64) {
                    throw RelayException("RELAY_HANDSHAKE_FAILED", "INVALID_EC_KEY_OR_SIG")
                }
                val derSig = ecdsaP1363ToDer(signature)
                val sig = Signature.getInstance("SHA256withECDSA")
                sig.initVerify(pub)
                sig.update(payload)
                sig.verify(derSig)
            }
            else -> throw RelayException("RELAY_HANDSHAKE_FAILED", "UNSUPPORTED_CERT_KEY")
        }
        if (!ok) throw RelayException("RELAY_HANDSHAKE_FAILED", "HOST_SIGNATURE_INVALID")
        return fp
    }

    fun generateEphemeralX25519(): EphemeralX25519Pair {
        val priv = X25519PrivateKeyParameters(random)
        return EphemeralX25519Pair(priv, priv.generatePublicKey().encoded)
    }

    fun computeX25519SharedSecret(local: EphemeralX25519Pair, peerPublicKey32: ByteArray): ByteArray {
        if (peerPublicKey32.size != 32) {
            throw RelayException("RELAY_HANDSHAKE_FAILED", "INVALID_PEER_X25519_PUB")
        }
        if (constantTimeEqual(local.publicKey32, peerPublicKey32)) {
            throw RelayException("RELAY_HANDSHAKE_FAILED", "PEER_X25519_EQUAL_LOCAL")
        }
        val secret = ByteArray(32)
        local.privateKey.generateSecret(X25519PublicKeyParameters(peerPublicKey32, 0), secret, 0)
        if (!secret.any { it != 0.toByte() }) {
            throw RelayException("RELAY_HANDSHAKE_FAILED", "ALL_ZERO_X25519_SECRET")
        }
        return secret
    }

    fun deriveTunnelKeys(
        canonicalOrigin: String,
        roomId: String,
        roomE2eePsk32: ByteArray,
        target: RelayMachineTarget,
        relayTunnelId16: ByteArray,
        clientEphPub32: ByteArray,
        clientNonce16: ByteArray,
        hostEphPub32: ByteArray,
        hostNonce16: ByteArray,
        hostCertFingerprintHex: String,
        clientCaps: List<String>,
        hostCaps: List<String>,
        x25519SharedSecret32: ByteArray,
    ): DerivedRelayTunnelKeys {
        val transcript = RelayCodec.buildTunnelTranscript(
            canonicalOrigin, roomId, target, relayTunnelId16,
            clientEphPub32, clientNonce16, hostEphPub32, hostNonce16,
            hostCertFingerprintHex, clientCaps, hostCaps,
        )
        val transcriptHash32 = sha256(transcript)
        val salt = sha256(RelayCodec.encodeTlv(relayTunnelId16, roomE2eePsk32))
        fun expand(label: String, len: Int): ByteArray = hkdfSha256(
            ikm = x25519SharedSecret32,
            salt = salt,
            info = RelayCodec.encodeTlv(label, transcriptHash32),
            length = len,
        )
        val c2hKey32 = expand("c2h-key-v1", 32)
        val c2hIv12 = expand("c2h-iv-v1", 12)
        val h2cKey32 = expand("h2c-key-v1", 32)
        val h2cIv12 = expand("h2c-iv-v1", 12)
        val c2hFinKey32 = expand("c2h-fin-v1", 32)
        val h2cFinKey32 = expand("h2c-fin-v1", 32)
        val hostFinished32 = hmacSha256(h2cFinKey32, transcriptHash32)
        val clientFinished32 = hmacSha256(c2hFinKey32, transcriptHash32)
        return DerivedRelayTunnelKeys(
            transcript, transcriptHash32, c2hKey32, c2hIv12, h2cKey32, h2cIv12, hostFinished32, clientFinished32,
        )
    }
}

class RelayAeadChannel(
    private val relayTunnelId16: ByteArray,
    keys: DerivedRelayTunnelKeys,
) {
    private val lock = Any()
    private val sendKey = SecretKeySpec(keys.c2hKey32, "AES")
    private val sendIv = keys.c2hIv12.copyOf()
    private val recvKey = SecretKeySpec(keys.h2cKey32, "AES")
    private val recvIv = keys.h2cIv12.copyOf()
    private var sendSeq = 0L
    private var lastRecvSeq = 0L

    private fun xorIv(baseIv12: ByteArray, seq: Long): ByteArray {
        val out = baseIv12.copyOf()
        val seqBytes = RelayCodec.uint64be(seq)
        for (i in 0 until 8) {
            out[4 + i] = (out[4 + i].toInt() xor seqBytes[i].toInt()).toByte()
        }
        return out
    }

    fun encryptInnerFrame(frame: RelayInnerFrame, outerFlags: Int = 0): ByteArray = synchronized(lock) {
        val nextSeq = sendSeq + 1L
        if (nextSeq > RelayProtocolConstants.MAX_TUNNEL_SEQ) {
            throw RelayException("RELAY_TUNNEL_SEQ_EXHAUSTED", "加密隧道达到密钥轮换上限")
        }
        val plaintext = RelayCodec.encodeInnerFrame(frame)
        val aad27 = RelayCodec.buildOuterFrameAad(relayTunnelId16, RelayDirection.C2H, nextSeq, outerFlags)
        val nonce = xorIv(sendIv, nextSeq)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, sendKey, GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad27)
        val ctAndTag = cipher.doFinal(plaintext)
        sendSeq = nextSeq
        val packet = ByteArray(aad27.size + ctAndTag.size)
        System.arraycopy(aad27, 0, packet, 0, aad27.size)
        System.arraycopy(ctAndTag, 0, packet, aad27.size, ctAndTag.size)
        packet
    }

    fun decryptOuterPacket(packet: ByteArray): RelayInnerFrame = synchronized(lock) {
        val unpacked = RelayCodec.unpackOuterEncryptedFrame(packet)
        if (!RelayCrypto.constantTimeEqual(unpacked.relayTunnelId16, relayTunnelId16)) {
            throw RelayException("PROTOCOL_ERROR", "RELAY_TUNNEL_ID_MISMATCH")
        }
        if (unpacked.direction != RelayDirection.H2C) {
            throw RelayException("PROTOCOL_ERROR", "RELAY_DIRECTION_MISMATCH")
        }
        val expectedSeq = lastRecvSeq + 1L
        if (unpacked.seq != expectedSeq) {
            throw RelayException("RELAY_SEQ_DISCONTINUITY", "Expected seq $expectedSeq, got ${unpacked.seq}")
        }
        val nonce = xorIv(recvIv, unpacked.seq)
        val ctAndTag = ByteArray(unpacked.ciphertext.size + unpacked.authTag16.size)
        System.arraycopy(unpacked.ciphertext, 0, ctAndTag, 0, unpacked.ciphertext.size)
        System.arraycopy(unpacked.authTag16, 0, ctAndTag, unpacked.ciphertext.size, unpacked.authTag16.size)
        val plaintext = try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, recvKey, GCMParameterSpec(128, nonce))
            cipher.updateAAD(unpacked.aad27)
            cipher.doFinal(ctAndTag)
        } catch (err: Exception) {
            throw RelayException("RELAY_AEAD_AUTH_FAILED", "端到端密文校验失败", cause = err)
        }
        lastRecvSeq = expectedSeq
        RelayCodec.decodeInnerFrame(plaintext)
    }
}

object RelayGzip {
    fun compress(input: ByteArray): ByteArray {
        if (input.isEmpty()) return ByteArray(0)
        val baos = ByteArrayOutputStream()
        GZIPOutputStream(baos).use { it.write(input) }
        return baos.toByteArray()
    }

    fun decompress(input: ByteArray, maxOutputBytes: Int): ByteArray {
        if (input.isEmpty()) return ByteArray(0)
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16_384)
        GZIPInputStream(ByteArrayInputStream(input)).use { gis ->
            while (true) {
                val n = gis.read(buf)
                if (n < 0) break
                if (out.size() + n > maxOutputBytes) {
                    throw RelayException("BODY_TOO_LARGE", "响应内容超过安全上限")
                }
                out.write(buf, 0, n)
            }
        }
        return out.toByteArray()
    }
}
