package com.agenthub.android

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.view.LayoutInflater
import android.view.View
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.ui.PlayerView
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

internal enum class VideoPreviewQuality(val wireValue: String, val labelKey: String) {
    ORIGINAL("original", "原画质"),
    SMOOTH("smooth", "流畅"),
    ;

    companion object {
        fun fromWire(value: String?): VideoPreviewQuality? =
            entries.firstOrNull { it.wireValue == value }
    }
}

internal data class MediaReadDescriptor(
    val readId: String,
    val etag: String,
    val file: MobileFile,
    val renewAfterNanos: Long,
    val quality: VideoPreviewQuality = VideoPreviewQuality.ORIGINAL,
    val supportsSmooth: Boolean = false,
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
    val isClosed: Boolean get() = closed.get()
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
                EasyWorkMediaRangeTransport.prepare(session, client, source, nextId, current.quality) { _, _ -> }
            } else {
                CodexMediaRangeTransport.prepare(session, client, source, nextId, current.quality) { _, _ -> }
            } ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            if (prepared.file.sha256 != current.file.sha256 ||
                prepared.file.sizeBytes != current.file.sizeBytes ||
                prepared.quality != current.quality
            ) {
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
        val query = CodexMediaRangeTransport.mediaQuery(client, source, read.readId, read.quality)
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

@OptIn(UnstableApi::class)
private class MediaByteReaderDataSource(
    private val reader: MediaByteReader,
) : BaseDataSource(/* isNetwork = */ true) {
    private var uri: Uri? = null
    private var position = 0L
    private var bytesRemaining = 0L
    private var opened = false

    override fun open(dataSpec: DataSpec): Long {
        uri = dataSpec.uri
        val total = reader.totalSize
        val start = dataSpec.position
        if (start < 0L || start > total) {
            throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
        }
        position = start
        bytesRemaining = if (dataSpec.length == C.LENGTH_UNSET.toLong()) {
            total - start
        } else {
            min(dataSpec.length, total - start)
        }
        opened = true
        transferStarted(dataSpec)
        return bytesRemaining
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (bytesRemaining <= 0L) return C.RESULT_END_OF_INPUT
        val toRead = min(length.toLong(), bytesRemaining).toInt()
        val count = reader.readAtBlocking(position, buffer, offset, toRead)
        if (count < 0) {
            if (reader.isClosed) return C.RESULT_END_OF_INPUT
            throw IOException("Media read failed at offset=$position")
        }
        position += count
        bytesRemaining -= count
        bytesTransferred(count)
        return count
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        uri = null
        if (opened) {
            opened = false
            transferEnded()
        }
    }
}

internal object CodexMediaRangeTransport {
    fun attachmentsPath(client: MobileClient): String =
        if (client.scope?.agentId == "antigravity") "/v1/antigravity/attachments" else "/v1/attachments"

    private fun requiredCapability(client: MobileClient): String =
        if (client.scope?.agentId == "antigravity") "antigravity:attachments:range-read:v1" else "attachments:range-read:v1"

    private fun smoothCapability(client: MobileClient): String =
        if (client.scope?.agentId == "antigravity") "antigravity:attachments:range-read:smooth:v1" else "attachments:range-read:smooth:v1"

    fun mediaQuery(
        client: MobileClient,
        file: MobileFile,
        readId: String,
        quality: VideoPreviewQuality = VideoPreviewQuality.ORIGINAL,
    ): String {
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
        if (quality == VideoPreviewQuality.SMOOTH) {
            params["quality"] = VideoPreviewQuality.SMOOTH.wireValue
        }
        return params.entries.joinToString("&") { (k, v) ->
            "${URLEncoder.encode(k, "UTF-8")}=${URLEncoder.encode(v, "UTF-8")}"
        }
    }

    suspend fun prepare(
        session: MobileSession,
        client: MobileClient,
        file: MobileFile,
        readId: String,
        quality: VideoPreviewQuality = VideoPreviewQuality.ORIGINAL,
        onProgress: (Long, Long) -> Unit,
    ): MediaReadDescriptor? = withContext(Dispatchers.IO) {
        val expectedTarget = client.scope ?: return@withContext null
        val (baseEndpoint, _) = resolveCodexMediaEndpoint(client)
        val token = session.credential(client.id)
        val http = buildCodexMediaClient(client)
        try {
            val capabilities = probeCapabilities(http, baseEndpoint, token) ?: return@withContext null
            if (requiredCapability(client) !in capabilities) return@withContext null
            val supportsSmooth = smoothCapability(client) in capabilities
            val effectiveQuality = if (quality == VideoPreviewQuality.SMOOTH && supportsSmooth) {
                VideoPreviewQuality.SMOOTH
            } else {
                VideoPreviewQuality.ORIGINAL
            }

            val query = mediaQuery(client, file, readId, effectiveQuality)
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
                        val resolvedQuality = VideoPreviewQuality.fromWire(body.optional("quality")) ?: effectiveQuality
                        val resolved = decodeMobileFile(attJson, client.id)
                        val validMediaType = if (resolvedQuality == VideoPreviewQuality.SMOOTH) {
                            resolved.mediaType == "video/mp4" || resolved.mediaType == file.mediaType
                        } else {
                            resolved.mediaType == file.mediaType
                        }
                        if (resolved.hostId != file.hostId || resolved.threadId != file.threadId ||
                            resolved.name != file.name || !validMediaType ||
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
                            quality = resolvedQuality,
                            supportsSmooth = supportsSmooth,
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
    private fun params(
        file: MobileFile,
        readId: String,
        quality: VideoPreviewQuality = VideoPreviewQuality.ORIGINAL,
    ): JSONObject =
        JSONObject()
            .put("read", "range-v1")
            .put("resourceId", file.id)
            .put("threadId", file.threadId)
            .put("readId", readId.lowercase())
            .apply {
                if (quality == VideoPreviewQuality.SMOOTH) {
                    put("quality", VideoPreviewQuality.SMOOTH.wireValue)
                }
            }

    suspend fun prepare(
        session: MobileSession,
        client: MobileClient,
        file: MobileFile,
        readId: String,
        quality: VideoPreviewQuality = VideoPreviewQuality.ORIGINAL,
        onProgress: (Long, Long) -> Unit,
    ): MediaReadDescriptor? {
        val expectedTarget = client.scope ?: return null
        val channel = session.easyWorkChannelForDevPreview(client)
        val context = channel.request("runtime/context", JSONObject())
        val caps = context.optJSONArray("capabilities")?.strings().orEmpty()
        if ("attachments:range-read:v1" !in caps) return null
        val supportsSmooth = "attachments:range-read:smooth:v1" in caps
        val effectiveQuality = if (quality == VideoPreviewQuality.SMOOTH && supportsSmooth) {
            VideoPreviewQuality.SMOOTH
        } else {
            VideoPreviewQuality.ORIGINAL
        }

        val startedNanos = System.nanoTime()
        val deadlineNanos = startedNanos + TimeUnit.SECONDS.toNanos(125)
        while (System.nanoTime() < deadlineNanos) {
            currentCoroutineContext().ensureActive()
            val body = channel.request("resource/read", params(file, readId, effectiveQuality))
            verifyEnvelope(body, expectedTarget, file, readId)
            when (body.optString("phase")) {
                "ready" -> {
                    val attJson = body.optJSONObject("attachment")
                        ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                    val etag = body.optional("etag")
                        ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
                    val resolvedQuality = VideoPreviewQuality.fromWire(body.optional("quality")) ?: effectiveQuality
                    val resolved = decodeMobileFile(attJson, client.id)
                    val validMediaType = if (resolvedQuality == VideoPreviewQuality.SMOOTH) {
                        resolved.mediaType == "video/mp4" || resolved.mediaType == file.mediaType
                    } else {
                        resolved.mediaType == file.mediaType
                    }
                    if (resolved.threadId != file.threadId || resolved.name != file.name ||
                        !validMediaType || resolved.sizeBytes < 0 ||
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
                        quality = resolvedQuality,
                        supportsSmooth = supportsSmooth,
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
            params(file, read.readId, read.quality)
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
    private val appContext: Context,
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
    var showBuffering by mutableStateOf(false)
        private set
    var playing by mutableStateOf(false)
        private set
    var muted by mutableStateOf(false)
        private set
    var durationMs by mutableIntStateOf(0)
        private set
    var positionMs by mutableIntStateOf(0)
        private set
    var bufferedPositionMs by mutableIntStateOf(0)
        private set
    var videoWidth by mutableIntStateOf(16)
        private set
    var videoHeight by mutableIntStateOf(9)
        private set
    var fullscreen by mutableStateOf(false)
    var controlsVisible by mutableStateOf(true)
    var streamingMode by mutableStateOf(false)
        private set
    var quality by mutableStateOf(VideoPreviewQuality.ORIGINAL)
        private set
    var supportsSmooth by mutableStateOf(false)
        private set
    var qualityNotice by mutableStateOf<String?>(null)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var sharing by mutableStateOf(false)
        private set
    var preparedLocalResource by mutableStateOf(localFileResource)
        private set

    val canSwitchQuality: Boolean get() = source != null && supportsSmooth

    private var player: ExoPlayer? = null
    private var reader: MediaByteReader? = null
    private var activePlayerView: PlayerView? = null
    private var pollJob: Job? = null
    private var loadJob: Job? = null
    private var bufferingDebounceJob: Job? = null
    private var noticeJob: Job? = null
    private var closed = false
    private var mediaPrepared = false
    private var manualOriginalOverride = false
    private var pendingResumePositionMs: Long? = null
    private var pendingResumePlayWhenReady = true
    private var playbackWaitStartMs = 0L
    private var currentStallStartMs = 0L
    private val recentStallTimestamps = ArrayDeque<Long>()

    val title: String get() = source?.file?.name ?: localFileResource?.name.orEmpty()

    fun start() {
        if (closed || loadJob != null) return
        launchLoad(quality)
    }

    fun retry() {
        if (closed) return
        releasePlayerAndReader()
        error = null
        preparing = true
        buffering = false
        showBuffering = false
        currentStallStartMs = 0L
        recentStallTimestamps.clear()
        playbackWaitStartMs = 0L
        launchLoad(quality)
    }

    fun switchQuality(target: VideoPreviewQuality, automatic: Boolean = false) {
        if (closed || !supportsSmooth) return
        if (quality == target && error == null) return
        if (!automatic) {
            manualOriginalOverride = (target == VideoPreviewQuality.ORIGINAL)
        }
        val currentPos = player?.currentPosition?.takeIf { it > 500L } ?: positionMs.toLong().takeIf { it > 500L }
        pendingResumePositionMs = currentPos
        pendingResumePlayWhenReady = player?.playWhenReady ?: true
        releasePlayerAndReader()
        error = null
        preparing = true
        buffering = false
        showBuffering = false
        quality = target
        currentStallStartMs = 0L
        recentStallTimestamps.clear()
        playbackWaitStartMs = 0L
        showQualityNotice(
            if (automatic) {
                "网络较慢，已自动切换为流畅模式"
            } else if (target == VideoPreviewQuality.SMOOTH) {
                "已切换为流畅模式"
            } else {
                "已切换为原画质"
            },
        )
        launchLoad(target)
    }

    private fun showQualityNotice(key: String) {
        noticeJob?.cancel()
        qualityNotice = key
        noticeJob = scope.launch {
            delay(5_500L)
            if (isActive && !closed) {
                qualityNotice = null
            }
        }
    }

    private fun launchLoad(requestedQuality: VideoPreviewQuality) {
        loadJob?.cancel()
        var launched: Job? = null
        launched = scope.launch {
            try {
                loadInternal(requestedQuality)
            } finally {
                if (loadJob === launched) {
                    loadJob = null
                }
            }
        }
        loadJob = launched
    }

    @OptIn(UnstableApi::class)
    fun attachPlayerView(playerView: PlayerView?) {
        if (activePlayerView === playerView) return
        activePlayerView?.player = null
        activePlayerView = playerView
        if (playerView != null) {
            playerView.useController = true
            playerView.setShowBuffering(PlayerView.SHOW_BUFFERING_NEVER)
            playerView.controllerAutoShow = true
            playerView.controllerShowTimeoutMs = 3000
            playerView.setFullscreenButtonState(fullscreen)
            playerView.setFullscreenButtonClickListener { isFs ->
                fullscreen = isFs
            }
            playerView.setControllerVisibilityListener(
                PlayerView.ControllerVisibilityListener { visibility ->
                    controlsVisible = visibility == View.VISIBLE
                },
            )
            playerView.player = player
        }
    }

    fun toggleMute() {
        muted = !muted
        player?.volume = if (muted) 0f else 1f
    }

    fun togglePlayPause() {
        val p = player ?: return
        if (!mediaPrepared || closed) return
        if (p.isPlaying) {
            p.pause()
            playing = false
            updateBufferingState(false)
        } else {
            if (p.playbackState == Player.STATE_ENDED) {
                p.seekTo(0L)
            }
            p.play()
            playing = true
        }
    }

    fun pause() {
        val p = player ?: return
        if (!mediaPrepared || closed) return
        p.pause()
        playing = false
        updateBufferingState(false)
    }

    fun seekTo(targetMs: Int) {
        val p = player ?: return
        if (!mediaPrepared || closed) return
        val clamped = targetMs.coerceIn(0, durationMs.coerceAtLeast(0))
        positionMs = clamped
        updateBufferingState(p.playWhenReady)
        p.seekTo(clamped.toLong())
    }

    private fun updateBufferingState(isBuffering: Boolean) {
        buffering = isBuffering
        if (!isBuffering || preparing || closed) {
            bufferingDebounceJob?.cancel()
            bufferingDebounceJob = null
            showBuffering = false
            return
        }
        if (showBuffering || bufferingDebounceJob?.isActive == true) return
        bufferingDebounceJob = scope.launch {
            delay(600L)
            if (isActive && !closed && !preparing && buffering && (player?.playWhenReady == true)) {
                showBuffering = true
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

    private fun shouldFallbackToSmooth(e: Exception): Boolean {
        if (closed || !supportsSmooth || quality != VideoPreviewQuality.ORIGINAL || manualOriginalOverride) return false
        if (e is CodexCommandError && e.status in 400..499) return false
        return true
    }

    @OptIn(UnstableApi::class)
    private suspend fun loadInternal(requestedQuality: VideoPreviewQuality) {
        try {
            if (!isCurrent() || closed) return
            val existingLocal = localFileResource
            if (existingLocal != null) {
                streamingMode = false
                supportsSmooth = false
                quality = VideoPreviewQuality.ORIGINAL
                prepareExoPlayer { exo ->
                    exo.setMediaItem(MediaItem.fromUri(Uri.fromFile(existingLocal.local)))
                }
                return
            }
            val src = source ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            val activeSession = session ?: throw CodexCommandError("读取电脑资源失败，请重试。", appOwnedCopy = true)
            val agentId = src.client.scope?.agentId
            val readId = UUID.randomUUID().toString()
            val descriptor: MediaReadDescriptor? = when (agentId) {
                "codex", "antigravity" -> CodexMediaRangeTransport.prepare(activeSession, src.client, src.file, readId, requestedQuality) { _, _ -> }
                "easywork" -> EasyWorkMediaRangeTransport.prepare(activeSession, src.client, src.file, readId, requestedQuality) { _, _ -> }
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
                supportsSmooth = descriptor.supportsSmooth
                quality = descriptor.quality
                val byteReader = MediaByteReader(
                    session = activeSession,
                    client = src.client,
                    source = src.file,
                    initialDescriptor = descriptor,
                    cacheRoot = cacheRoot,
                    isEasyWork = agentId == "easywork",
                )
                reader = byteReader
                val dataSourceFactory = DataSource.Factory { MediaByteReaderDataSource(byteReader) }
                val mediaSource = ProgressiveMediaSource.Factory(dataSourceFactory)
                    .createMediaSource(MediaItem.fromUri(Uri.parse("agent-hub-media://${descriptor.readId}/asset.mp4")))
                prepareExoPlayer { exo ->
                    exo.setMediaSource(mediaSource)
                }
            } else {
                // Host lacks attachments:range-read:v1 -> fall back seamlessly to complete download.
                streamingMode = false
                supportsSmooth = false
                quality = VideoPreviewQuality.ORIGINAL
                val downloaded = activeSession.downloadVideoForShare(src.owner, src.client, src.file, File(cacheRoot, "resources"))
                if (closed || !isCurrent()) return
                preparedLocalResource = downloaded
                prepareExoPlayer { exo ->
                    exo.setMediaItem(MediaItem.fromUri(Uri.fromFile(downloaded.local)))
                }
            }
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (e: Exception) {
            if (!closed) {
                if (streamingMode && shouldFallbackToSmooth(e)) {
                    switchQuality(VideoPreviewQuality.SMOOTH, automatic = true)
                } else {
                    preparing = false
                    updateBufferingState(false)
                    error = e.message ?: "读取电脑资源失败，请重试。"
                }
            }
        }
    }

    @OptIn(UnstableApi::class)
    private fun prepareExoPlayer(configureSource: (ExoPlayer) -> Unit) {
        if (closed) return
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                /* minBufferMs = */ 2_500,
                /* maxBufferMs = */ 5_000,
                /* bufferForPlaybackMs = */ 500,
                /* bufferForPlaybackAfterRebufferMs = */ 1_000,
            )
            .build()
        val audioAttributes = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
            .build()
        val codecSelector = MediaCodecSelector { mimeType, requiresSecureDecoder, requiresTunnelingDecoder ->
            val infos = MediaCodecSelector.DEFAULT.getDecoderInfos(mimeType, requiresSecureDecoder, requiresTunnelingDecoder)
            val nonGoldfish = infos.filterNot { it.name.startsWith("c2.goldfish.", ignoreCase = true) }
            if (nonGoldfish.isNotEmpty()) {
                nonGoldfish + infos.filter { it.name.startsWith("c2.goldfish.", ignoreCase = true) }
            } else {
                infos
            }
        }
        val renderersFactory = DefaultRenderersFactory(appContext)
            .setEnableDecoderFallback(true)
            .setMediaCodecSelector(codecSelector)
        val exo = ExoPlayer.Builder(appContext, renderersFactory)
            .setLoadControl(loadControl)
            .setAudioAttributes(audioAttributes, /* handleAudioFocus = */ true)
            .build()
        exo.volume = if (muted) 0f else 1f
        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (closed) return
                when (playbackState) {
                    Player.STATE_READY -> {
                        mediaPrepared = true
                        preparing = false
                        updateBufferingState(false)
                        val dur = exo.duration
                        if (dur != C.TIME_UNSET && dur > 0L) {
                            durationMs = dur.toInt()
                        }
                        positionMs = exo.currentPosition.coerceAtLeast(0L).toInt()
                        bufferedPositionMs = exo.bufferedPosition.coerceAtLeast(0L).toInt()
                    }
                    Player.STATE_BUFFERING -> {
                        if (!preparing) {
                            updateBufferingState(exo.playWhenReady)
                        }
                    }
                    Player.STATE_ENDED -> {
                        playing = false
                        updateBufferingState(false)
                        positionMs = durationMs
                    }
                    Player.STATE_IDLE -> Unit
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (closed) return
                playing = isPlaying
                if (isPlaying) {
                    updateBufferingState(false)
                } else if (!exo.playWhenReady) {
                    updateBufferingState(false)
                }
            }

            override fun onVolumeChanged(volume: Float) {
                if (!closed) {
                    muted = volume <= 0.001f
                }
            }

            override fun onVideoSizeChanged(videoSize: VideoSize) {
                if (videoSize.width > 0 && videoSize.height > 0) {
                    videoWidth = videoSize.width
                    videoHeight = videoSize.height
                }
            }

            override fun onPlayerError(playerError: PlaybackException) {
                if (!closed) {
                    if (streamingMode && supportsSmooth && quality == VideoPreviewQuality.ORIGINAL && !manualOriginalOverride) {
                        switchQuality(VideoPreviewQuality.SMOOTH, automatic = true)
                    } else {
                        preparing = false
                        updateBufferingState(false)
                        playing = false
                        error = "读取电脑资源失败，请重试。"
                    }
                }
            }
        })
        player = exo
        activePlayerView?.player = exo
        configureSource(exo)
        val resumeMs = pendingResumePositionMs
        pendingResumePositionMs = null
        if (resumeMs != null && resumeMs > 500L) {
            exo.seekTo(resumeMs)
        }
        exo.playWhenReady = pendingResumePlayWhenReady
        pendingResumePlayWhenReady = true
        playbackWaitStartMs = System.currentTimeMillis()
        exo.prepare()
        startPositionPolling()
    }

    private fun startPositionPolling() {
        pollJob?.cancel()
        pollJob = scope.launch {
            while (isActive && !closed) {
                val p = player
                val now = System.currentTimeMillis()
                if (p != null && mediaPrepared) {
                    positionMs = p.currentPosition.coerceAtLeast(0L).toInt()
                    bufferedPositionMs = p.bufferedPosition.coerceAtLeast(0L).toInt()
                    val dur = p.duration
                    if (dur != C.TIME_UNSET && dur > 0L) {
                        durationMs = dur.toInt()
                    }
                    playing = p.isPlaying
                }
                if (p != null && streamingMode && supportsSmooth && quality == VideoPreviewQuality.ORIGINAL && !manualOriginalOverride && error == null) {
                    if (!p.playWhenReady) {
                        currentStallStartMs = 0L
                        playbackWaitStartMs = now
                    } else if (!mediaPrepared) {
                        if (playbackWaitStartMs > 0L && now - playbackWaitStartMs >= 4_000L) {
                            switchQuality(VideoPreviewQuality.SMOOTH, automatic = true)
                            break
                        }
                    } else if (p.playbackState == Player.STATE_BUFFERING || (!p.isPlaying && p.playbackState != Player.STATE_ENDED)) {
                        if (currentStallStartMs == 0L) {
                            currentStallStartMs = now
                        } else if (now - currentStallStartMs >= 3_000L) {
                            switchQuality(VideoPreviewQuality.SMOOTH, automatic = true)
                            break
                        }
                    } else if (p.isPlaying) {
                        if (currentStallStartMs > 0L && now - currentStallStartMs >= 1_000L) {
                            recentStallTimestamps.addLast(now)
                            while (recentStallTimestamps.isNotEmpty() && now - recentStallTimestamps.first() > 20_000L) {
                                recentStallTimestamps.removeFirst()
                            }
                            if (recentStallTimestamps.size >= 2) {
                                switchQuality(VideoPreviewQuality.SMOOTH, automatic = true)
                                break
                            }
                        }
                        currentStallStartMs = 0L
                    }
                }
                delay(200L)
            }
        }
    }

    private fun releasePlayerAndReader() {
        pollJob?.cancel()
        pollJob = null
        bufferingDebounceJob?.cancel()
        bufferingDebounceJob = null
        mediaPrepared = false
        playing = false
        buffering = false
        showBuffering = false
        val p = player
        player = null
        activePlayerView?.player = null
        val r = reader
        reader = null
        // Close reader first so any blocked DataSource.read unblocks immediately.
        r?.close()
        p?.release()
    }

    fun close() {
        if (closed) return
        closed = true
        loadJob?.cancel()
        loadJob = null
        releasePlayerAndReader()
        activePlayerView = null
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
        NativeVideoController(context.applicationContext, session, source, localFile, context.cacheDir, current)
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
                    NativeVideoTopBar(
                        controller = controller,
                        onClose = {
                            controller.close()
                            onDismiss()
                        },
                        onShare = {
                            shareScope.launch {
                                val complete = controller.prepareFullFileForShare() ?: return@launch
                                runCatching {
                                    NativeResourceIntents.launch(context, complete, true, shareTitle)
                                }
                            }
                        },
                    )
                }

                Box(
                    Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .background(Color.Black),
                    contentAlignment = Alignment.Center,
                ) {
                    AndroidView(
                        factory = { ctx ->
                            (LayoutInflater.from(ctx).inflate(R.layout.native_player_view, null, false) as PlayerView).apply {
                                controller.attachPlayerView(this)
                            }
                        },
                        update = { playerView ->
                            controller.attachPlayerView(playerView)
                        },
                        modifier = Modifier
                            .fillMaxSize()
                            .testTag("video-surface"),
                    )

                    if (controller.fullscreen && controller.controlsVisible) {
                        Box(
                            Modifier
                                .align(Alignment.TopCenter)
                                .fillMaxWidth()
                                .windowInsetsPadding(WindowInsets.safeDrawing)
                                .background(Color.Black.copy(alpha = 0.55f)),
                        ) {
                            NativeVideoTopBar(
                                controller = controller,
                                onClose = {
                                    controller.close()
                                    onDismiss()
                                },
                                onShare = {
                                    shareScope.launch {
                                        val complete = controller.prepareFullFileForShare() ?: return@launch
                                        runCatching {
                                            NativeResourceIntents.launch(context, complete, true, shareTitle)
                                        }
                                    }
                                },
                            )
                        }
                    }

                    if (controller.preparing || controller.showBuffering) {
                        Surface(
                            color = Color.Black.copy(alpha = 0.7f),
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                CircularProgressIndicator(color = Color.White, modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
                                Text(
                                    productText(
                                        if (controller.preparing) {
                                            if (controller.quality == VideoPreviewQuality.SMOOTH) {
                                                "正在准备流畅预览…"
                                            } else {
                                                "正在准备视频…"
                                            }
                                        } else {
                                            "正在缓冲…"
                                        },
                                    ),
                                    color = Color.White,
                                    fontSize = 13.sp,
                                    modifier = Modifier.testTag("video-status"),
                                )
                            }
                        }
                    }

                    controller.qualityNotice?.let { noticeKey ->
                        Surface(
                            color = Color.Black.copy(alpha = 0.78f),
                            shape = RoundedCornerShape(999.dp),
                            modifier = Modifier
                                .align(Alignment.TopCenter)
                                .padding(top = 12.dp)
                                .testTag("video-quality-notice"),
                        ) {
                            Text(
                                productText(noticeKey),
                                color = Color.White,
                                fontSize = 12.sp,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                            )
                        }
                    }

                    controller.error?.let { err ->
                        Surface(
                            color = Color.Black.copy(alpha = 0.85f),
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.padding(24.dp),
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                                modifier = Modifier.padding(16.dp),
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
                }
            }
        }
    }
}

@Composable
private fun NativeVideoTopBar(
    controller: NativeVideoController,
    onClose: () -> Unit,
    onShare: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TextButton(
            onClick = onClose,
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
                .padding(horizontal = 6.dp)
                .testTag("video-title"),
        )
        if (controller.canSwitchQuality) {
            var qualityMenuExpanded by remember { mutableStateOf(false) }
            Box {
                TextButton(
                    onClick = { qualityMenuExpanded = true },
                    modifier = Modifier.testTag("video-quality"),
                ) {
                    Text(
                        productText(controller.quality.labelKey),
                        color = Color.White,
                        fontSize = 12.sp,
                    )
                }
                DropdownMenu(
                    expanded = qualityMenuExpanded,
                    onDismissRequest = { qualityMenuExpanded = false },
                ) {
                    DropdownMenuItem(
                        text = {
                            Text(
                                productText("流畅") +
                                    if (controller.quality == VideoPreviewQuality.SMOOTH) " ✓" else "",
                            )
                        },
                        onClick = {
                            qualityMenuExpanded = false
                            controller.switchQuality(VideoPreviewQuality.SMOOTH)
                        },
                        modifier = Modifier.testTag("video-quality-smooth"),
                    )
                    DropdownMenuItem(
                        text = {
                            Text(
                                productText("原画质") +
                                    if (controller.quality == VideoPreviewQuality.ORIGINAL) " ✓" else "",
                            )
                        },
                        onClick = {
                            qualityMenuExpanded = false
                            controller.switchQuality(VideoPreviewQuality.ORIGINAL)
                        },
                        modifier = Modifier.testTag("video-quality-original"),
                    )
                }
            }
        }
        TextButton(
            onClick = { controller.toggleMute() },
            modifier = Modifier.testTag("video-mute"),
        ) {
            Text(
                productText(if (controller.muted) "取消静音" else "静音播放"),
                color = Color.White,
                fontSize = 12.sp,
            )
        }
        TextButton(
            enabled = !controller.sharing,
            onClick = onShare,
            modifier = Modifier.testTag("video-share"),
        ) {
            Text(productText("保存或分享文件"), color = Color.White, fontSize = 12.sp)
        }
    }
}
