package com.agenthub.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class HistoryWindowPolicyTest {
    @Test
    fun antigravityWindowEmitsEarlierLatestAndUnwindowedSpecs() {
        val complete = HistoryWindowPolicy.antigravityWindow(hasNextCursor = false, requestedCursor = null)
        assertFalse(complete.windowed)
        assertNull(complete.kind)
        assertEquals(HistoryWindowPolicy.ABSENT_REVISION, complete.revision)

        val latest = HistoryWindowPolicy.antigravityWindow(hasNextCursor = true, requestedCursor = null)
        assertTrue(latest.windowed)
        assertEquals("latest", latest.kind)
        assertEquals(1L, latest.revision)

        val middleEarlier = HistoryWindowPolicy.antigravityWindow(hasNextCursor = true, requestedCursor = "160")
        assertTrue(middleEarlier.windowed)
        assertEquals("earlier", middleEarlier.kind)
        assertEquals(1L, middleEarlier.revision)

        val oldestEarlier = HistoryWindowPolicy.antigravityWindow(hasNextCursor = false, requestedCursor = "80")
        assertTrue(oldestEarlier.windowed)
        assertEquals("earlier", oldestEarlier.kind)
        assertEquals(1L, oldestEarlier.revision)
    }

    @Test
    fun acceptsEarlierPageAndPreservesCompatiblePrefixForMatchingRevision() {
        val latest = HistoryWindowPage("h1", "t1", "e1", windowed = true, kind = "latest", revision = 1L, hasSynchronization = false)
        val earlier = HistoryWindowPage("h1", "t1", "e1", windowed = true, kind = "earlier", revision = 1L, hasSynchronization = false)
        val changed = HistoryWindowPage("h1", "t1", "e1", windowed = true, kind = "earlier", revision = 2L, hasSynchronization = false)
        val missingRev = HistoryWindowPage("h1", "t1", "e1", windowed = true, kind = "earlier", revision = -1L, hasSynchronization = false)

        assertTrue(HistoryWindowPolicy.acceptsEarlierPage(latest, earlier, sameReadGeneration = true))
        assertTrue(HistoryWindowPolicy.acceptsEarlierPage(latest, earlier, sameReadGeneration = false))
        assertFalse(HistoryWindowPolicy.acceptsEarlierPage(latest, changed, sameReadGeneration = true))
        assertFalse(HistoryWindowPolicy.acceptsEarlierPage(latest, missingRev, sameReadGeneration = true))
        assertTrue(HistoryWindowPolicy.compatiblePrefix(earlier, latest, hasMessageOverlap = false, sameReadGeneration = true))
        assertFalse(HistoryWindowPolicy.compatiblePrefix(earlier, changed, hasMessageOverlap = true, sameReadGeneration = true))
    }

    @Test
    fun retainsBoundedLegacyV9Compatibility() {
        val latest = HistoryWindowPage("h1", "t1", "e1", windowed = true, kind = "latest", revision = -1L, hasSynchronization = true)
        val earlier = HistoryWindowPage("h1", "t1", "e1", windowed = true, kind = "earlier", revision = -1L, hasSynchronization = true)
        val wrongKind = HistoryWindowPage("h1", "t1", "e1", windowed = true, kind = "latest", revision = -1L, hasSynchronization = true)
        val wrongEpoch = HistoryWindowPage("h1", "t1", "e2", windowed = true, kind = "earlier", revision = -1L, hasSynchronization = true)

        assertTrue(HistoryWindowPolicy.acceptsEarlierPage(latest, earlier, sameReadGeneration = true))
        assertFalse(HistoryWindowPolicy.acceptsEarlierPage(latest, earlier, sameReadGeneration = false))
        assertFalse(HistoryWindowPolicy.acceptsEarlierPage(latest, wrongKind, sameReadGeneration = true))
        assertFalse(HistoryWindowPolicy.acceptsEarlierPage(latest, wrongEpoch, sameReadGeneration = true))

        assertTrue(HistoryWindowPolicy.compatiblePrefix(earlier, latest, hasMessageOverlap = true, sameReadGeneration = true))
        assertFalse(HistoryWindowPolicy.compatiblePrefix(earlier, latest, hasMessageOverlap = false, sameReadGeneration = true))
        assertFalse(HistoryWindowPolicy.compatiblePrefix(earlier, latest, hasMessageOverlap = true, sameReadGeneration = false))
    }

    @Test
    fun staleHistoryWindowDoesNotTriggerConnectionFailure() {
        assertFalse(HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(
            more = true, staleHistoryWindow = true, httpStatus = -1, errorCode = null))
        assertFalse(HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(
            more = true, staleHistoryWindow = false, httpStatus = 409, errorCode = "HOST_HISTORY_CURSOR_EXPIRED"))

        assertTrue(HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(
            more = true, staleHistoryWindow = false, httpStatus = 409, errorCode = "OTHER_CONFLICT"))
        assertTrue(HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(
            more = false, staleHistoryWindow = false, httpStatus = 409, errorCode = "HOST_HISTORY_CURSOR_EXPIRED"))
        assertTrue(HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(
            more = true, staleHistoryWindow = false, httpStatus = 401, errorCode = "AUTH_GRANT_EXPIRED"))
        assertTrue(HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(
            more = true, staleHistoryWindow = false, httpStatus = 503, errorCode = null))
        assertTrue(HistoryWindowPolicy.shouldRecordConnectionFailureForHistoryRead(
            more = true, staleHistoryWindow = false, httpStatus = -1, errorCode = null))
    }
}
