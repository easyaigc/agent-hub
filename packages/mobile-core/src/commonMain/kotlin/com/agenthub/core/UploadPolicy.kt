package com.agenthub.core

/**
 * Shared resumable upload rules (chunk budgeting, transient retry policy,
 * progress calculations, and phase classification) for iOS and Android.
 */
object UploadPolicy {
    const val DEFAULT_CHUNK_LIMIT: Int = 256 * 1024
    const val MIN_CHUNK_LIMIT: Int = 16 * 1024
    const val MAX_CHUNK_BYTES_CONTRACT: Int = 1024 * 1024
    const val MAX_TRANSIENT_CHUNK_RETRIES: Int = 3
    const val MAX_CONCURRENT_UPLOADS_PER_HOST: Int = 2

    private val TRANSIENT_HTTP_STATUSES = setOf(408, 409, 429, 502, 503, 504)
    private val ACTIVE_UPLOAD_PHASES = setOf("preparing", "queued", "uploading", "verifying", "reconciling", "legacy", "legacy-verifying")
    private val RESUMABLE_UI_PHASES = setOf("paused", "failed", "waiting", "stopped", "unknown", "cancel-pending")

    fun isTransientHttpStatus(status: Int): Boolean = status in TRANSIENT_HTTP_STATUSES

    /**
     * Retries transient transport/HTTP failures ONLY during chunk transfers (`isCompleteAction == false`),
     * and never auto-retries `COMPLETE` or `CANCEL` where an unknown response may mean publication
     * already started on the Host.
     */
    fun canRetryTransientChunk(
        isTransportFailure: Boolean,
        httpStatus: Int?,
        attemptCount: Int,
        isCompleteAction: Boolean,
    ): Boolean {
        if (isCompleteAction) return false
        if (attemptCount >= MAX_TRANSIENT_CHUNK_RETRIES) return false
        if (isTransportFailure) return true
        return httpStatus != null && isTransientHttpStatus(httpStatus)
    }

    fun reducedChunkLimit(currentChunkLimit: Int): Int =
        maxOf(MIN_CHUNK_LIMIT, currentChunkLimit / 2)

    fun retryDelayMillis(nextAttemptNumber: Int): Long =
        maxOf(1, nextAttemptNumber).toLong() * 2000L

    fun nextChunkSize(
        receiptMaxChunkBytes: Int,
        capabilityMaxChunkBytes: Int,
        chunkLimit: Int,
        remainingBytes: Long,
    ): Int {
        val capBound = if (capabilityMaxChunkBytes > 0) capabilityMaxChunkBytes else chunkLimit
        val bounded = minOf(
            receiptMaxChunkBytes.toLong(),
            capBound.toLong(),
            chunkLimit.toLong(),
            remainingBytes,
        )
        return maxOf(0L, bounded).toInt()
    }

    fun failurePhase(
        cancelRequested: Boolean,
        paused: Boolean,
        isTransportFailure: Boolean,
        allowFailedPhase: Boolean = true,
    ): String = when {
        cancelRequested -> "cancel-pending"
        paused -> "paused"
        isTransportFailure -> "waiting"
        allowFailedPhase -> "failed"
        else -> "waiting"
    }

    fun progressPercent(committedBytes: Long, totalBytes: Long): Int {
        if (totalBytes <= 0L) return 0
        val clamped = committedBytes.coerceIn(0L, totalBytes)
        return ((clamped * 100L) / totalBytes).toInt()
    }

    fun etaSeconds(committedBytes: Long, totalBytes: Long, bytesPerSecond: Double): Long? {
        if (bytesPerSecond <= 0.0 || committedBytes >= totalBytes) return null
        val remaining = (totalBytes - committedBytes).toDouble()
        return maxOf(1L, kotlin.math.ceil(remaining / bytesPerSecond).toLong())
    }

    fun isLegacyPhase(phase: String): Boolean = phase.startsWith("legacy")
    fun isResumableControlPhase(phase: String): Boolean = phase in RESUMABLE_UI_PHASES
    fun isActivePhase(phase: String): Boolean = phase in ACTIVE_UPLOAD_PHASES
}
