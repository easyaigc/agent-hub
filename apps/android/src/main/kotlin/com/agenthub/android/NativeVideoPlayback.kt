package com.agenthub.android

import android.graphics.SurfaceTexture
import android.media.AudioAttributes
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.os.Build
import android.util.Base64
import android.view.Surface
import android.view.TextureView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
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
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.min

internal object MediaPlaybackFormat {
    private val videoExtensions = setOf("mp4", "m4v", "mov", "webm")
    private val externalExtensions = setOf("mp4", "m4v", "mov", "m3u8")

    fun accepts(name: String, type: String): Boolean {
        val ext = name.substringAfterLast('.', "").lowercase()
        return type.lowercase().startsWith("video/") || ext in videoExtensions
    }

    fun external(reference: String): Boolean {
        val uri = runCatching { URI(reference) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase()
        val ext = uri.path.orEmpty().substringAfterLast('.', "").lowercase()
        return scheme in setOf("https", "http") && uri.rawUserInfo == null && ext in externalExtensions
    }
}

internal data class MediaReadDescriptor(
    val readId: String,
    val etag: String,
    val file: MobileFile,
    val renewAfterNanos: Long,
)

internal data class VideoPlaybackSource(
    val owner: MobileSession.MessageLinkContext,
    val client: MobileClient,
    val file: MobileFile,
    val reference: String,
)

internal class MediaByteReader(
    private val session: MobileSession,
    private val client: MobileClient,
    private val source: MobileFile,
    initialDescriptor: MediaReadDescriptor,
    private val cacheRoot: File,
    private val isEasyWork: Boolean,
    private val onRemoteBytes: (Long) -> Unit = {},
) {
    companion object {
        const val BLOCK_SIZE = 256 * 1024
        private const val MAX_MEMORY_BLOCKS = 16 // 4 MiB in memory
        private const val EASYWORK_CHUNK = 192 * 1024
        private const val MAX_DISK_CACHE_BYTES = 64L * 1024L * 1024L
    }

    private val closed = AtomicBoolean(false)
    private val lock = Any()
    private val memoryBlocks = LinkedHashMap<Long, ByteArray>(MAX_MEMORY_BLOCKS, 0.75f, true)
    private var descriptor: MediaReadDescriptor = initialDescriptor
    private val activeReadIds = mutableSetOf(initialDescriptor.readId)
    private val remoteBytesTotal = AtomicLong(0L)
    private val httpClient: OkHttpClient? = if (isEasyWork) {
        null
    } else {
        buildCodexMediaClient(client)
    }

    private val cacheKey: String = sha256Hex(
        (client.scope?.let { "${it.agentId}\n${it.hostId}\n${it.workspaceId}\n${it.runtimeId}\n${source.threadId}" }
            ?: "${client.id}\n${source.threadId}") + "\n${source.id}\n${initialDescriptor.file.sha256}",
    )

    val totalSize: Long get() = descriptor.file.sizeBytes
    val currentDescriptor: MediaReadDescriptor get() = synchronized(lock) { descriptor }
    val remoteBytesFetched: Long get() = remoteBytesTotal.get()

    fun readAtBlocking(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (closed.get()) return -1
        val total = totalSize
        if (position < 0L || position >= total) return -1
        if (size <= 0) return 0
        val toRead = min(size.toLong(), total - position).toInt()
        var copied = 0
        while (copied < toRead) {
            if (closed.get()) return -1
            val currentPos = position + copied
            val blockStart = (currentPos / BLOCK_SIZE) * BLOCK_SIZE
            val block = try {
                fetchBlockBlocking(blockStart)
            } catch (_: Exception) {
                return -1
            }
            if (closed.get()) return -1
            val inBlockOffset = (currentPos - blockStart).toInt()
            val available = block.size - inBlockOffset
            if (available <= 0) break
            val take = min(toRead - copied, available)
            System.arraycopy(block, inBlockOffset, buffer, offset + copied, take)
            copied += take
        }
        return if (copied == 0) -1 else copied
    }

    private fun fetchBlockBlocking(blockStart: Long): ByteArray {
        synchronized(lock) {
            memoryBlocks[blockStart]?.let { return it }
        }
        val active = ensureActiveDescriptorBlocking()
        val expectedLength = min(BLOCK_SIZE.toLong(), active.file.sizeBytes - blockStart).toInt()
        if (expectedLength <= 0) throw IOException("Out of range")

        loadDiskBlock(blockStart, expectedLength)?.let { cached ->
            putMemoryBlock(blockStart, cached)
            return cached
        }

        val fetched = runBlocking(Dispatchers.IO) {
            if (closed.get()) throw CancellationException("Media reader closed")
            var lastError: Exception? = null
            for (attempt in 0 until 3) {
                if (closed.get()) throw CancellationException("Media reader closed")
                try {
                    return@runBlocking if (isEasyWork) {
                        fetchEasyWorkBlock(active, blockStart, expectedLength)
                    } else {
                        fetchCodexBlock(active, blockStart, expectedLength)
                    }
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (e: CodexCommandError) {
                    // Definitive 4xx/policy/target errors fail immediately without retry.
                    if (e.status in 400..499) throw e
                    lastError = e
                    if (attempt < 2) delay(if (attempt == 0) 300L else 1_000L)
                } catch (e: Exception) {
                    lastError = e
                    if (attempt < 2) delay(if (attempt == 0) 300L else 1_000L)
                }
            }
            throw lastError ?: IOException("Failed to fetch media block")
        }

        if (closed.get()) throw IOException("Media reader closed")
        val updatedTotal = remoteBytesTotal.addAndGet(fetched.size.toLong())
        onRemoteBytes(updatedTotal)
        putMemoryBlock(blockStart, fetched)
        storeDiskBlock(blockStart, fetched)
        return fetched
    }

    private fun ensureActiveDescriptorBlocking(): MediaReadDescriptor {
        val current = synchronized(lock) { descriptor }
        if (System.nanoTime() < current.renewAfterNanos) return current
        val renewed = runBlocking(Dispatchers.IO) {
            val nextId = UUID.randomUUID().toString()
            val prepared = if (isEasyWork) {
                EasyWorkMediaRangeTransport.prepare(session, client, source, nextId) { _, _ -> }
            } else {
                CodexMediaRangeTransport.prepare(session, client, source, nextId) { _, _ -> }
            } ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            if (prepared.file.sha256 != current.file.sha256 || prepared.file.sizeBytes != current.file.sizeBytes) {
                cancelReadAsync(prepared.readId)
                throw CodexCommandError("文件已发生变化，请重新打开。", appOwnedCopy = true)
            }
            prepared
        }
        val oldId = current.readId
        synchronized(lock) {
            descriptor = renewed
            activeReadIds.add(renewed.readId)
        }
        cancelReadAsync(oldId)
        return renewed
    }

    private suspend fun fetchCodexBlock(read: MediaReadDescriptor, start: Long, count: Int): ByteArray {
        val http = httpClient ?: throw IOException("HTTP client unavailable")
        val (baseEndpoint, _) = resolveCodexMediaEndpoint(client)
        val token = session.credential(client.id)
        val query = CodexMediaRangeTransport.mediaQuery(client, source, read.readId)
        val path = CodexMediaRangeTransport.attachmentsPath(client)
        val url = "$baseEndpoint$path?$query"
        val end = start + count - 1
        val reqBuilder = Request.Builder()
            .url(url)
            .get()
            .header("If-Match", read.etag)
            .header("Range", "bytes=$start-$end")
            .header("Accept-Encoding", "identity")
        if (token.isNotEmpty()) {
            reqBuilder.header("Authorization", "Bearer $token")
        }
        http.newCall(reqBuilder.build()).execute().use { response ->
            val bytes = response.body.bytes()
            if (response.code != 206) {
                val detail = runCatching { JSONObject(bytes.toString(Charsets.UTF_8)).optional("error") }.getOrNull()
                throw CodexCommandError(
                    detail ?: "读取电脑资源失败，请重试。",
                    appOwnedCopy = detail == null,
                    status = response.code,
                )
            }
            val actualEtag = response.header("ETag")
            val actualRange = response.header("Content-Range")
            val encoding = response.header("Content-Encoding")?.lowercase()
            if (bytes.size != count ||
                actualEtag != read.etag ||
                actualRange != "bytes $start-$end/${read.file.sizeBytes}" ||
                (encoding != null && encoding != "identity")
            ) {
                throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            }
            return bytes
        }
    }

    private suspend fun fetchEasyWorkBlock(read: MediaReadDescriptor, start: Long, count: Int): ByteArray {
        val out = ByteArray(count)
        var filled = 0
        while (filled < count) {
            if (closed.get()) throw CancellationException("Media reader closed")
            val chunkLen = min(EASYWORK_CHUNK, count - filled)
            val chunkStart = start + filled
            val part = EasyWorkMediaRangeTransport.bytes(session, client, source, read, chunkStart, chunkLen)
            System.arraycopy(part, 0, out, filled, part.size)
            filled += part.size
        }
        return out
    }

    private fun putMemoryBlock(start: Long, bytes: ByteArray) {
        synchronized(lock) {
            memoryBlocks[start] = bytes
            while (memoryBlocks.size > MAX_MEMORY_BLOCKS) {
                val oldestKey = memoryBlocks.entries.first().key
                memoryBlocks.remove(oldestKey)
            }
        }
    }

    private fun diskDir(): File {
        val dir = File(File(cacheRoot, "media-parts/v1"), cacheKey)
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    private fun loadDiskBlock(start: Long, expectedLength: Int): ByteArray? {
        return runCatching {
            val file = File(diskDir(), "$start.part")
            if (!file.isFile || file.length() != expectedLength.toLong() + 32L) return null
            val raw = file.readBytes()
            if (raw.size != expectedLength + 32) return null
            val storedHash = raw.copyOfRange(0, 32)
            val payload = raw.copyOfRange(32, raw.size)
            val actualHash = MessageDigest.getInstance("SHA-256").digest(payload)
            if (!storedHash.contentEquals(actualHash)) return null
            file.setLastModified(System.currentTimeMillis())
            payload
        }.getOrNull()
    }

    private fun storeDiskBlock(start: Long, payload: ByteArray) {
        runCatching {
            val root = File(cacheRoot, "media-parts/v1")
            if (!root.exists()) root.mkdirs()
            trimDiskCache(root, payload.size.toLong() + 32L)
            val dir = diskDir()
            val target = File(dir, "$start.part")
            val tmp = File(dir, "${UUID.randomUUID()}.tmp")
            val digest = MessageDigest.getInstance("SHA-256").digest(payload)
            tmp.outputStream().use { out ->
                out.write(digest)
                out.write(payload)
            }
            if (!tmp.renameTo(target)) {
                tmp.delete()
            }
        }
    }

    private fun trimDiskCache(root: File, neededBytes: Long) {
        val dirs = root.listFiles()?.filter { it.isDirectory && it.name != cacheKey } ?: return
        var total = root.walkTopDown().filter { it.isFile }.sumOf { it.length() }
        if (total + neededBytes <= MAX_DISK_CACHE_BYTES) return
        for (dir in dirs.sortedBy { it.lastModified() }) {
            val size = dir.walkTopDown().filter { it.isFile }.sumOf { it.length() }
            dir.deleteRecursively()
            total -= size
            if (total + neededBytes <= MAX_DISK_CACHE_BYTES) break
        }
    }

    private fun cancelReadAsync(readId: String) {
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            runCatching {
                if (isEasyWork) {
                    EasyWorkMediaRangeTransport.cancel(session, client, source, readId)
                } else {
                    CodexMediaRangeTransport.cancel(session, client, source, readId)
                }
            }
        }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        val idsToCancel = synchronized(lock) {
            memoryBlocks.clear()
            activeReadIds.toList().also { activeReadIds.clear() }
        }
        httpClient?.let { c ->
            runCatching { c.dispatcher.cancelAll() }
            runCatching { c.dispatcher.executorService.shutdown() }
            runCatching { c.connectionPool.evictAll() }
        }
        for (id in idsToCancel) {
            cancelReadAsync(id)
        }
    }
}

private class StreamingMediaDataSource(
    private val reader: MediaByteReader,
) : MediaDataSource() {
    override fun getSize(): Long = reader.totalSize

    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int =
        reader.readAtBlocking(position, buffer, offset, size)

    override fun close() {
        reader.close()
    }
}

internal object CodexMediaRangeTransport {
    fun attachmentsPath(client: MobileClient): String =
        if (client.scope?.agentId == "antigravity") "/v1/antigravity/attachments" else "/v1/attachments"

    private fun requiredCapability(client: MobileClient): String =
        if (client.scope?.agentId == "antigravity") "antigravity:attachments:range-read:v1" else "attachments:range-read:v1"

    fun mediaQuery(client: MobileClient, file: MobileFile, readId: String): String {
        val target = client.scope ?: throw CodexCommandError("文件不属于当前电脑和对话", appOwnedCopy = true)
        if (target.hostId != client.id || file.hostId != client.id || file.threadId.isEmpty() || file.id.isEmpty()) {
            throw CodexCommandError("文件不属于当前电脑和对话", appOwnedCopy = true)
        }
        val targetJson = JSONObject()
            .put("agentId", target.agentId)
            .put("hostId", target.hostId)
            .put("workspaceId", target.workspaceId)
            .put("runtimeId", target.runtimeId)
            .toString()
        val params = linkedMapOf(
            "hostId" to target.hostId,
            "target" to targetJson,
            "threadId" to file.threadId,
            "id" to file.id,
            "read" to "range-v1",
            "readId" to readId.lowercase(),
        )
        return params.entries.joinToString("&") { (k, v) ->
            "${URLEncoder.encode(k, "UTF-8")}=${URLEncoder.encode(v, "UTF-8")}"
        }
    }

    suspend fun prepare(
        session: MobileSession,
        client: MobileClient,
        file: MobileFile,
        readId: String,
        onProgress: (Long, Long) -> Unit,
    ): MediaReadDescriptor? = withContext(Dispatchers.IO) {
        val expectedTarget = client.scope ?: return@withContext null
        val (baseEndpoint, _) = resolveCodexMediaEndpoint(client)
        val token = session.credential(client.id)
        val http = buildCodexMediaClient(client)
        try {
            val capabilities = probeCapabilities(http, baseEndpoint, token) ?: return@withContext null
            if (requiredCapability(client) !in capabilities) return@withContext null

            val query = mediaQuery(client, file, readId)
            val resolvePath = "${attachmentsPath(client)}/resolve"
            val startedNanos = System.nanoTime()
            val deadlineNanos = startedNanos + TimeUnit.SECONDS.toNanos(125)
            while (System.nanoTime() < deadlineNanos) {
                currentCoroutineContext().ensureActive()
                val reqBuilder = Request.Builder()
                    .url("$baseEndpoint$resolvePath?$query")
                    .get()
                    .header("Accept", "application/json")
                if (token.isNotEmpty()) reqBuilder.header("Authorization", "Bearer $token")
                val body = http.newCall(reqBuilder.build()).execute().use { response ->
                    val raw = response.body.string()
                    if (!response.isSuccessful) {
                        if (response.code == 501 || response.code == 404) return@withContext null
                        val detail = runCatching { JSONObject(raw).optional("error") }.getOrNull()
                        throw CodexCommandError(
                            detail ?: "读取电脑资源失败，请重试。",
                            appOwnedCopy = detail == null,
                            status = response.code,
                        )
                    }
                    JSONObject(raw)
                }
                val version = body.optInt("version", -1)
                val hostId = body.optString("hostId")
                val threadId = body.optString("threadId")
                val sourceAttachmentId = body.optString("sourceAttachmentId")
                val respReadId = body.optString("readId")
                val readTarget = HostReadCodec.target(body.optJSONObject("readTarget"))
                if (version != 1 || hostId != client.id || threadId != file.threadId ||
                    sourceAttachmentId != file.id || !respReadId.equals(readId, ignoreCase = true) ||
                    readTarget == null || !sameMachineScope(readTarget, expectedTarget)
                ) {
                    throw CodexCommandError("文件不属于当前电脑和对话", appOwnedCopy = true)
                }
                when (body.optString("phase")) {
                    "ready" -> {
                        val attJson = body.optJSONObject("attachment")
                            ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                        val etag = body.optional("etag")
                            ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                        val resolved = decodeMobileFile(attJson, client.id)
                        if (resolved.hostId != file.hostId || resolved.threadId != file.threadId ||
                            resolved.name != file.name || resolved.mediaType != file.mediaType ||
                            resolved.sizeBytes < 0 || !resolved.sha256.matches(Regex("[a-f0-9]{64}")) ||
                            etag != "\"${resolved.sha256}\""
                        ) {
                            throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                        }
                        val elapsedSeconds = (System.nanoTime() - startedNanos) / 1_000_000_000.0
                        val remainingSeconds = if (body.has("remainingSeconds") && !body.isNull("remainingSeconds")) {
                            body.optDouble("remainingSeconds", -1.0)
                        } else {
                            maxOf(0.0, 600.0 - elapsedSeconds)
                        }
                        if (remainingSeconds <= 0.0 || remainingSeconds > 600.0) {
                            throw CodexCommandError("视频读取租约已过期，请重试。", appOwnedCopy = true)
                        }
                        val margin = minOf(60.0, maxOf(1.0, remainingSeconds / 5.0))
                        val renewDelayNanos = ((remainingSeconds - margin).coerceAtLeast(0.0) * 1_000_000_000.0).toLong()
                        return@withContext MediaReadDescriptor(
                            readId = readId.lowercase(),
                            etag = etag,
                            file = resolved,
                            renewAfterNanos = System.nanoTime() + renewDelayNanos,
                        )
                    }

                    "preparing" -> {
                        val preparedBytes = body.optLong("preparedBytes", 0L)
                        val totalBytes = body.optLong("totalBytes", 0L)
                        onProgress(preparedBytes.coerceAtLeast(0L), totalBytes.coerceAtLeast(0L))
                        delay(200L)
                    }

                    else -> throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                }
            }
            throw CodexCommandError("准备视频超时，请重试。", appOwnedCopy = true)
        } finally {
            runCatching { http.dispatcher.executorService.shutdown() }
            runCatching { http.connectionPool.evictAll() }
        }
    }

    private fun probeCapabilities(http: OkHttpClient, baseEndpoint: String, token: String): Set<String>? {
        for (path in listOf("healthz", "health")) {
            val reqBuilder = Request.Builder()
                .url("$baseEndpoint/$path")
                .get()
                .header("Accept", "application/json")
            if (token.isNotEmpty()) reqBuilder.header("Authorization", "Bearer $token")
            val result = runCatching {
                http.newCall(reqBuilder.build()).execute().use { resp ->
                    if (resp.code == 404) return@use null
                    if (!resp.isSuccessful) return@use emptySet<String>()
                    val json = JSONObject(resp.body.string())
                    json.optJSONArray("capabilities")?.strings()?.toSet().orEmpty()
                }
            }.getOrNull()
            if (result != null) return result
        }
        return null
    }

    suspend fun cancel(session: MobileSession, client: MobileClient, file: MobileFile, readId: String): Boolean =
        withContext(Dispatchers.IO) {
            runCatching {
                val (baseEndpoint, _) = resolveCodexMediaEndpoint(client)
                val token = session.credential(client.id)
                val query = mediaQuery(client, file, readId)
                val http = buildCodexMediaClient(client)
                try {
                    val resolvePath = "${attachmentsPath(client)}/resolve"
                    val reqBuilder = Request.Builder()
                        .url("$baseEndpoint$resolvePath?$query")
                        .delete()
                    if (token.isNotEmpty()) reqBuilder.header("Authorization", "Bearer $token")
                    http.newCall(reqBuilder.build()).execute().use { resp ->
                        resp.code in setOf(200, 204, 410)
                    }
                } finally {
                    runCatching { http.dispatcher.executorService.shutdown() }
                    runCatching { http.connectionPool.evictAll() }
                }
            }.getOrDefault(false)
        }
}

internal object EasyWorkMediaRangeTransport {
    private fun params(file: MobileFile, readId: String): JSONObject =
        JSONObject()
            .put("read", "range-v1")
            .put("resourceId", file.id)
            .put("threadId", file.threadId)
            .put("readId", readId.lowercase())

    suspend fun prepare(
        session: MobileSession,
        client: MobileClient,
        file: MobileFile,
        readId: String,
        onProgress: (Long, Long) -> Unit,
    ): MediaReadDescriptor? {
        val expectedTarget = client.scope ?: return null
        val channel = session.easyWorkChannelForDevPreview(client)
        val context = channel.request("runtime/context", JSONObject())
        val caps = context.optJSONArray("capabilities")?.strings().orEmpty()
        if ("attachments:range-read:v1" !in caps) return null

        val startedNanos = System.nanoTime()
        val deadlineNanos = startedNanos + TimeUnit.SECONDS.toNanos(125)
        while (System.nanoTime() < deadlineNanos) {
            currentCoroutineContext().ensureActive()
            val body = channel.request("resource/read", params(file, readId))
            verifyEnvelope(body, expectedTarget, file, readId)
            when (body.optString("phase")) {
                "ready" -> {
                    val attJson = body.optJSONObject("attachment")
                        ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                    val etag = body.optional("etag")
                        ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                    val resolved = decodeMobileFile(attJson, client.id)
                    if (resolved.threadId != file.threadId || resolved.name != file.name ||
                        resolved.mediaType != file.mediaType || resolved.sizeBytes < 0 ||
                        !resolved.sha256.matches(Regex("[a-f0-9]{64}")) || etag != "\"${resolved.sha256}\""
                    ) {
                        throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                    }
                    val elapsedSeconds = (System.nanoTime() - startedNanos) / 1_000_000_000.0
                    val remainingSeconds = if (body.has("remainingSeconds") && !body.isNull("remainingSeconds")) {
                        body.optDouble("remainingSeconds", -1.0)
                    } else {
                        maxOf(0.0, 600.0 - elapsedSeconds)
                    }
                    if (remainingSeconds <= 0.0 || remainingSeconds > 600.0) {
                        throw CodexCommandError("视频读取租约已过期，请重试。", appOwnedCopy = true)
                    }
                    val margin = minOf(60.0, maxOf(1.0, remainingSeconds / 5.0))
                    val renewDelayNanos = ((remainingSeconds - margin).coerceAtLeast(0.0) * 1_000_000_000.0).toLong()
                    return MediaReadDescriptor(
                        readId = readId.lowercase(),
                        etag = etag,
                        file = resolved,
                        renewAfterNanos = System.nanoTime() + renewDelayNanos,
                    )
                }

                "preparing" -> {
                    onProgress(body.optLong("preparedBytes", 0L).coerceAtLeast(0L), body.optLong("totalBytes", 0L).coerceAtLeast(0L))
                    delay(200L)
                }

                else -> throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            }
        }
        throw CodexCommandError("准备视频超时，请重试。", appOwnedCopy = true)
    }

    suspend fun bytes(
        session: MobileSession,
        client: MobileClient,
        file: MobileFile,
        read: MediaReadDescriptor,
        start: Long,
        count: Int,
    ): ByteArray {
        val expectedTarget = client.scope ?: throw CodexCommandError("文件不属于当前电脑和对话", appOwnedCopy = true)
        val channel = session.easyWorkChannelForDevPreview(client)
        val end = start + count - 1
        val body = channel.request(
            "resource/download",
            params(file, read.readId)
                .put("range", "bytes=$start-$end")
                .put("ifMatch", read.etag),
        )
        verifyEnvelope(body, expectedTarget, file, read.readId)
        val encoded = body.optional("dataBase64")
            ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
        if (body.optInt("status", -1) != 206 ||
            body.optional("etag") != read.etag ||
            body.optional("contentRange") != "bytes $start-$end/${read.file.sizeBytes}"
        ) {
            throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
        }
        val decoded = Base64.decode(encoded, Base64.URL_SAFE or Base64.NO_WRAP)
        if (decoded.size != count) {
            throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
        }
        return decoded
    }

    suspend fun cancel(session: MobileSession, client: MobileClient, file: MobileFile, readId: String): Boolean =
        runCatching {
            val expectedTarget = client.scope ?: return@runCatching false
            val channel = session.easyWorkChannelForDevPreview(client)
            val body = channel.request("resource/read-cancel", params(file, readId))
            verifyEnvelope(body, expectedTarget, file, readId)
            body.optBoolean("cancelled", false)
        }.getOrDefault(false)

    private fun verifyEnvelope(body: JSONObject, expectedTarget: TargetScope, file: MobileFile, readId: String) {
        val readTarget = HostReadCodec.target(body.optJSONObject("readTarget"))
        if (body.optInt("version", -1) != 1 ||
            body.optString("hostId") != expectedTarget.hostId ||
            body.optString("threadId") != file.threadId ||
            body.optString("sourceAttachmentId") != file.id ||
            !body.optString("readId").equals(readId, ignoreCase = true) ||
            readTarget == null || !sameMachineScope(readTarget, expectedTarget)
        ) {
            throw CodexCommandError("文件不属于当前电脑和对话", appOwnedCopy = true)
        }
    }
}

private fun resolveCodexMediaEndpoint(client: MobileClient): Pair<String, String?> {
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

private fun buildCodexMediaClient(client: MobileClient): OkHttpClient {
    val (baseEndpoint, pin) = resolveCodexMediaEndpoint(client)
    return if (pin != null) {
        EasyWorkHttp.client(baseEndpoint, pin)
    } else {
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .build()
    }
}

private fun sameMachineScope(a: TargetScope, b: TargetScope): Boolean =
    a.agentId == b.agentId && a.hostId == b.hostId && a.workspaceId == b.workspaceId && a.runtimeId == b.runtimeId

private fun decodeMobileFile(json: JSONObject, clientId: String): MobileFile =
    MobileFile(
        id = json.getString("id"),
        name = json.getString("name"),
        mediaType = json.getString("mediaType"),
        sizeBytes = json.getLong("sizeBytes"),
        hostId = if (json.optString("hostId").isNotEmpty()) json.getString("hostId") else clientId,
        threadId = json.getString("threadId"),
        sha256 = json.getString("sha256"),
    )

private fun sha256Hex(value: String): String =
    MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it.toInt() and 0xff) }

private fun formatDurationMs(ms: Int): String {
    val totalSeconds = (ms.coerceAtLeast(0)) / 1000
    val minutes = totalSeconds / 60
    val seconds = totalSeconds % 60
    return "%02d:%02d".format(minutes, seconds)
}

internal class NativeVideoController(
    private val session: MobileSession?,
    private val source: VideoPlaybackSource?,
    private val localFileResource: MobileSession.PreparedMessageResource?,
    private val cacheRoot: File,
    private val isCurrent: () -> Boolean,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    var preparing by mutableStateOf(true)
        private set
    var buffering by mutableStateOf(false)
        private set
    var playing by mutableStateOf(false)
        private set
    var durationMs by mutableIntStateOf(0)
        private set
    var positionMs by mutableIntStateOf(0)
        private set
    var videoWidth by mutableIntStateOf(16)
        private set
    var videoHeight by mutableIntStateOf(9)
        private set
    var fullscreen by mutableStateOf(false)
    var streamingMode by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var sharing by mutableStateOf(false)
        private set
    var preparedLocalResource by mutableStateOf(localFileResource)
        private set

    private var player: MediaPlayer? = null
    private var reader: MediaByteReader? = null
    private var activeSurface: Surface? = null
    private var pollJob: Job? = null
    private var loadJob: Job? = null
    private var closed = false
    private var mediaPrepared = false

    val title: String get() = source?.file?.name ?: localFileResource?.name.orEmpty()

    fun start() {
        if (closed || loadJob != null) return
        loadJob = scope.launch {
            loadInternal()
        }
    }

    fun retry() {
        if (closed) return
        releasePlayerAndReader()
        error = null
        preparing = true
        loadJob?.cancel()
        loadJob = scope.launch {
            loadInternal()
        }
    }

    fun attachSurface(surface: Surface?) {
        activeSurface = surface
        runCatching { player?.setSurface(surface) }
    }

    fun togglePlayPause() {
        val p = player ?: return
        if (!mediaPrepared || closed) return
        runCatching {
            if (p.isPlaying) {
                p.pause()
                playing = false
            } else {
                p.start()
                playing = true
            }
        }
    }

    fun pause() {
        val p = player ?: return
        if (!mediaPrepared || closed) return
        runCatching {
            if (p.isPlaying) p.pause()
            playing = false
        }
    }

    fun seekTo(targetMs: Int) {
        val p = player ?: return
        if (!mediaPrepared || closed) return
        val clamped = targetMs.coerceIn(0, durationMs.coerceAtLeast(0))
        positionMs = clamped
        buffering = true
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                p.seekTo(clamped.toLong(), MediaPlayer.SEEK_CLOSEST)
            } else {
                p.seekTo(clamped)
            }
        }
    }

    suspend fun prepareFullFileForShare(): MobileSession.PreparedMessageResource? {
        preparedLocalResource?.let { return it }
        val src = source ?: return null
        val activeSession = session ?: return null
        if (!isCurrent() || closed) return null
        sharing = true
        return try {
            val complete = activeSession.downloadVideoForShare(src.owner, src.client, src.file, File(cacheRoot, "resources"))
            if (!closed && isCurrent()) {
                preparedLocalResource = complete
                complete
            } else {
                null
            }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (e: Exception) {
            if (!closed) error = e.message ?: "读取电脑资源失败，请重试。"
            null
        } finally {
            sharing = false
        }
    }

    private suspend fun loadInternal() {
        try {
            if (!isCurrent() || closed) return
            val existingLocal = localFileResource
            if (existingLocal != null) {
                streamingMode = false
                prepareMediaPlayer { mp -> mp.setDataSource(existingLocal.local.absolutePath) }
                return
            }
            val src = source ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            val activeSession = session ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            val agentId = src.client.scope?.agentId
            val readId = UUID.randomUUID().toString()
            val descriptor: MediaReadDescriptor? = when (agentId) {
                "codex", "antigravity" -> CodexMediaRangeTransport.prepare(activeSession, src.client, src.file, readId) { _, _ -> }
                "easywork" -> EasyWorkMediaRangeTransport.prepare(activeSession, src.client, src.file, readId) { _, _ -> }
                else -> null
            }
            if (closed || !isCurrent()) {
                if (descriptor != null) {
                    CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                        if (agentId == "easywork") EasyWorkMediaRangeTransport.cancel(activeSession, src.client, src.file, descriptor.readId)
                        else CodexMediaRangeTransport.cancel(activeSession, src.client, src.file, descriptor.readId)
                    }
                }
                return
            }
            if (descriptor != null) {
                streamingMode = true
                val byteReader = MediaByteReader(
                    session = activeSession,
                    client = src.client,
                    source = src.file,
                    initialDescriptor = descriptor,
                    cacheRoot = cacheRoot,
                    isEasyWork = agentId == "easywork",
                )
                reader = byteReader
                val dataSource = StreamingMediaDataSource(byteReader)
                prepareMediaPlayer { mp -> mp.setDataSource(dataSource) }
            } else {
                // Host lacks attachments:range-read:v1 -> fall back seamlessly to complete download.
                streamingMode = false
                val downloaded = activeSession.downloadVideoForShare(src.owner, src.client, src.file, File(cacheRoot, "resources"))
                if (closed || !isCurrent()) return
                preparedLocalResource = downloaded
                prepareMediaPlayer { mp -> mp.setDataSource(downloaded.local.absolutePath) }
            }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (e: Exception) {
            if (!closed) {
                preparing = false
                buffering = false
                error = e.message ?: "读取电脑资源失败，请重试。"
            }
        } finally {
            loadJob = null
        }
    }

    private suspend fun prepareMediaPlayer(configureSource: (MediaPlayer) -> Unit) {
        val ready = CompletableDeferred<Unit>()
        val mp = MediaPlayer().apply {
            setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                    .build(),
            )
            setOnPreparedListener { prepared ->
                if (closed) {
                    ready.cancel()
                    return@setOnPreparedListener
                }
                mediaPrepared = true
                preparing = false
                buffering = false
                durationMs = prepared.duration.coerceAtLeast(0)
                if (prepared.videoWidth > 0 && prepared.videoHeight > 0) {
                    this@NativeVideoController.videoWidth = prepared.videoWidth
                    this@NativeVideoController.videoHeight = prepared.videoHeight
                }
                activeSurface?.let { runCatching { prepared.setSurface(it) } }
                runCatching {
                    prepared.start()
                    playing = true
                }
                startPositionPolling()
                ready.complete(Unit)
            }
            setOnSeekCompleteListener {
                buffering = false
                runCatching { positionMs = it.currentPosition.coerceAtLeast(0) }
            }
            setOnInfoListener { _, what, _ ->
                when (what) {
                    MediaPlayer.MEDIA_INFO_BUFFERING_START -> buffering = true
                    MediaPlayer.MEDIA_INFO_BUFFERING_END, MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START -> buffering = false
                }
                false
            }
            setOnCompletionListener {
                playing = false
                positionMs = durationMs
            }
            setOnErrorListener { _, _, _ ->
                if (!closed) {
                    preparing = false
                    buffering = false
                    playing = false
                    error = "读取电脑资源失败，请重试。"
                }
                if (!ready.isCompleted) ready.completeExceptionally(IOException("MediaPlayer error"))
                true
            }
        }
        player = mp
        withContext(Dispatchers.IO) {
            configureSource(mp)
            mp.prepareAsync()
        }
        ready.await()
    }

    private fun startPositionPolling() {
        pollJob?.cancel()
        pollJob = scope.launch {
            while (isActive && !closed) {
                val p = player
                if (p != null && mediaPrepared) {
                    runCatching {
                        positionMs = p.currentPosition.coerceAtLeast(0)
                        playing = p.isPlaying
                    }
                }
                delay(200L)
            }
        }
    }

    private fun releasePlayerAndReader() {
        pollJob?.cancel()
        pollJob = null
        mediaPrepared = false
        playing = false
        val p = player
        player = null
        val r = reader
        reader = null
        // Close reader first so any blocked MediaDataSource.readAt unblocks immediately.
        r?.close()
        if (p != null) {
            runCatching { p.stop() }
            runCatching { p.setSurface(null) }
            runCatching { p.release() }
        }
    }

    fun close() {
        if (closed) return
        closed = true
        loadJob?.cancel()
        loadJob = null
        releasePlayerAndReader()
        activeSurface = null
        scope.cancel()
    }
}

@Composable
internal fun NativeVideoPlayerDialog(
    session: MobileSession? = null,
    source: VideoPlaybackSource? = null,
    localFile: MobileSession.PreparedMessageResource? = null,
    current: () -> Boolean,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val shareScope = rememberCoroutineScope()
    val shareTitle = productText("保存或分享文件")
    val controller = remember(source, localFile) {
        NativeVideoController(session, source, localFile, context.cacheDir, current)
    }

    LaunchedEffect(controller) {
        controller.start()
    }
    LaunchedEffect(current()) {
        if (!current()) {
            controller.close()
            onDismiss()
        }
    }
    DisposableEffect(lifecycleOwner, controller) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
                controller.pause()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            controller.close()
        }
    }

    Dialog(
        onDismissRequest = {
            controller.close()
            onDismiss()
        },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = !controller.fullscreen,
        ),
    ) {
        Surface(
            modifier = Modifier
                .fillMaxSize()
                .testTag(if (controller.fullscreen) "video-player-fullscreen" else "video-player-inline"),
            color = Color.Black,
        ) {
            Column(
                Modifier
                    .fillMaxSize()
                    .then(if (controller.fullscreen) Modifier else Modifier.windowInsetsPadding(WindowInsets.safeDrawing)),
            ) {
                if (!controller.fullscreen) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TextButton(
                            onClick = {
                                controller.close()
                                onDismiss()
                            },
                            modifier = Modifier.testTag("video-close"),
                        ) {
                            Text(productText("关闭"), color = Color.White)
                        }
                        Text(
                            controller.title,
                            color = Color.White,
                            fontSize = 15.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f)
                                .padding(horizontal = 8.dp)
                                .testTag("video-title"),
                        )
                        TextButton(
                            enabled = !controller.sharing,
                            onClick = {
                                shareScope.launch {
                                    val complete = controller.prepareFullFileForShare() ?: return@launch
                                    runCatching {
                                        NativeResourceIntents.launch(context, complete, true, shareTitle)
                                    }
                                }
                            },
                            modifier = Modifier.testTag("video-share"),
                        ) {
                            Text(productText("保存或分享文件"), color = Color.White, fontSize = 12.sp)
                        }
                    }
                }

                Box(
                    Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .background(Color.Black),
                    contentAlignment = Alignment.Center,
                ) {
                    val aspect = (controller.videoWidth.toFloat() / controller.videoHeight.coerceAtLeast(1).toFloat())
                        .coerceIn(0.25f, 4f)
                    AndroidView(
                        factory = { ctx ->
                            TextureView(ctx).apply {
                                surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                                    private var surface: Surface? = null
                                    override fun onSurfaceTextureAvailable(st: SurfaceTexture, w: Int, h: Int) {
                                        surface?.release()
                                        surface = Surface(st)
                                        controller.attachSurface(surface)
                                    }

                                    override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, w: Int, h: Int) = Unit

                                    override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                                        controller.attachSurface(null)
                                        surface?.release()
                                        surface = null
                                        return true
                                    }

                                    override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit
                                }
                            }
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .aspectRatio(aspect)
                            .testTag("video-surface"),
                    )

                    if (controller.preparing || controller.buffering) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            CircularProgressIndicator(color = Color.White, modifier = Modifier.size(32.dp))
                            Text(
                                productText(if (controller.preparing) "正在准备视频…" else "正在缓冲…"),
                                color = Color.White,
                                modifier = Modifier.testTag("video-status"),
                            )
                        }
                    }

                    controller.error?.let { err ->
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                            modifier = Modifier.padding(24.dp),
                        ) {
                            Text(
                                productText(err),
                                color = MaterialTheme.colorScheme.error,
                                modifier = Modifier.testTag("video-error"),
                            )
                            Button(
                                onClick = { controller.retry() },
                                modifier = Modifier.testTag("video-retry"),
                            ) {
                                Text(productText("重试"))
                            }
                        }
                    }
                }

                // Transport controls bar
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(Color.Black.copy(alpha = 0.85f))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                ) {
                    val maxPos = controller.durationMs.coerceAtLeast(1).toFloat()
                    var draggingValue by remember { mutableStateOf<Float?>(null) }
                    val sliderValue = (draggingValue ?: controller.positionMs.toFloat()).coerceIn(0f, maxPos)
                    Slider(
                        value = sliderValue,
                        onValueChange = { draggingValue = it },
                        onValueChangeFinished = {
                            val target = draggingValue?.toInt()
                            draggingValue = null
                            if (target != null) controller.seekTo(target)
                        },
                        valueRange = 0f..maxPos,
                        enabled = !controller.preparing && controller.durationMs > 0,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("video-seek-slider"),
                    )
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        TextButton(
                            onClick = { controller.togglePlayPause() },
                            enabled = !controller.preparing && controller.error == null,
                            modifier = Modifier
                                .heightIn(min = 44.dp)
                                .testTag("video-play-pause"),
                        ) {
                            Text(
                                productText(if (controller.playing) "暂停" else "播放"),
                                color = Color.White,
                            )
                        }
                        Text(
                            "${formatDurationMs(controller.positionMs)} / ${formatDurationMs(controller.durationMs)}",
                            color = Color.White.copy(alpha = 0.85f),
                            fontSize = 12.sp,
                            modifier = Modifier.testTag("video-position"),
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            if (controller.fullscreen) {
                                TextButton(
                                    onClick = {
                                        controller.close()
                                        onDismiss()
                                    },
                                    modifier = Modifier
                                        .heightIn(min = 44.dp)
                                        .testTag("video-close"),
                                ) {
                                    Text(productText("关闭"), color = Color.White)
                                }
                            }
                            TextButton(
                                onClick = { controller.fullscreen = !controller.fullscreen },
                                modifier = Modifier
                                    .heightIn(min = 44.dp)
                                    .testTag("video-fullscreen"),
                            ) {
                                Text(
                                    productText(if (controller.fullscreen) "退出全屏" else "全屏"),
                                    color = Color.White,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
