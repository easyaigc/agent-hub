package com.agenthub.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class UploadPolicyTest {
    @Test
    fun retriesTransientChunkFailuresButNeverAutoRetriesComplete() {
        assertTrue(UploadPolicy.canRetryTransientChunk(isTransportFailure = true, httpStatus = null, attemptCount = 0, isCompleteAction = false))
        assertTrue(UploadPolicy.canRetryTransientChunk(isTransportFailure = false, httpStatus = 503, attemptCount = 2, isCompleteAction = false))
        assertFalse(UploadPolicy.canRetryTransientChunk(isTransportFailure = false, httpStatus = 401, attemptCount = 0, isCompleteAction = false))
        assertFalse(UploadPolicy.canRetryTransientChunk(isTransportFailure = true, httpStatus = null, attemptCount = 3, isCompleteAction = false))
        assertFalse(UploadPolicy.canRetryTransientChunk(isTransportFailure = true, httpStatus = null, attemptCount = 0, isCompleteAction = true))
    }

    @Test
    fun calculatesChunkBoundsBackoffAndProgress() {
        assertEquals(128 * 1024, UploadPolicy.reducedChunkLimit(256 * 1024))
        assertEquals(16 * 1024, UploadPolicy.reducedChunkLimit(16 * 1024))
        assertEquals(2000L, UploadPolicy.retryDelayMillis(1))
        assertEquals(6000L, UploadPolicy.retryDelayMillis(3))

        assertEquals(
            64 * 1024,
            UploadPolicy.nextChunkSize(
                receiptMaxChunkBytes = 512 * 1024,
                capabilityMaxChunkBytes = 64 * 1024,
                chunkLimit = 256 * 1024,
                remainingBytes = 1024 * 1024,
            ),
        )
        assertEquals(
            12,
            UploadPolicy.nextChunkSize(
                receiptMaxChunkBytes = 512 * 1024,
                capabilityMaxChunkBytes = 0,
                chunkLimit = 256 * 1024,
                remainingBytes = 12,
            ),
        )

        assertEquals(50, UploadPolicy.progressPercent(500L, 1000L))
        assertEquals(100, UploadPolicy.progressPercent(1200L, 1000L))
        assertEquals(0, UploadPolicy.progressPercent(0L, 0L))
        assertEquals(4L, UploadPolicy.etaSeconds(600L, 1000L, 100.0))
        assertNull(UploadPolicy.etaSeconds(1000L, 1000L, 100.0))
        assertNull(UploadPolicy.etaSeconds(500L, 1000L, 0.0))
    }

    @Test
    fun classifiesFailureAndUiPhases() {
        assertEquals("cancel-pending", UploadPolicy.failurePhase(cancelRequested = true, paused = false, isTransportFailure = false))
        assertEquals("paused", UploadPolicy.failurePhase(cancelRequested = false, paused = true, isTransportFailure = true))
        assertEquals("waiting", UploadPolicy.failurePhase(cancelRequested = false, paused = false, isTransportFailure = true))
        assertEquals("failed", UploadPolicy.failurePhase(cancelRequested = false, paused = false, isTransportFailure = false))
        assertEquals("waiting", UploadPolicy.failurePhase(cancelRequested = false, paused = false, isTransportFailure = false, allowFailedPhase = false))

        assertTrue(UploadPolicy.isLegacyPhase("legacy-verifying"))
        assertTrue(UploadPolicy.isResumableControlPhase("waiting"))
        assertTrue(UploadPolicy.isActivePhase("uploading"))
        assertFalse(UploadPolicy.isActivePhase("completed"))
    }
}
