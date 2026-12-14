package com.agenthub.core

/** Window specification derived for providers that paginate without server-supplied window metadata. */
class HistoryWindowSpec(
    val windowed: Boolean,
    val kind: String?,
    val revision: Long,
)

/** Comparable history-window identity for one page snapshot. revision < 0 means absent. */
class HistoryWindowPage(
    val hostId: String,
    val threadId: String,
    val epoch: String?,
    val windowed: Boolean,
    val kind: String?,
    val revision: Long,
    val hasSynchronization: Boolean,
)

/**
 * Single source of truth for windowed history pagination, earlier-page acceptance,
 * prefix preservation, and connection-level failure classification across iOS and Android.
 */
object HistoryWindowPolicy {
    const val ABSENT_REVISION: Long = -1L
    const val CURSOR_EXPIRED_ERROR_CODE: String = "HOST_HISTORY_CURSOR_EXPIRED"

    /**
     * Antigravity `/v1/antigravity/history` paginates by index cursor without server window metadata.
     * Any paged read (`hasNextCursor` or non-empty `requestedCursor`) must keep a stable window kind
     * (`"earlier"` when paging backward, `"latest"` for the tail) and revision so earlier pages are
     * accepted and retained across event refreshes.
     */
    fun antigravityWindow(hasNextCursor: Boolean, requestedCursor: String?): HistoryWindowSpec {
        val isEarlier = !requestedCursor.isNullOrEmpty()
        if (!hasNextCursor && !isEarlier) {
            return HistoryWindowSpec(windowed = false, kind = null, revision = ABSENT_REVISION)
        }
        return HistoryWindowSpec(
            windowed = true,
            kind = if (isEarlier) "earlier" else "latest",
            revision = 1L,
        )
    }

    fun knownRevisionMatches(previousRevision: Long, incomingRevision: Long): Boolean =
        incomingRevision >= 0L && previousRevision == incomingRevision

    private fun isLegacyV9Window(page: HistoryWindowPage): Boolean =
        page.windowed &&
            page.revision < 0L &&
            page.hasSynchronization &&
            (page.kind == "latest" || page.kind == "earlier")

    private fun sameLegacyWindow(
        previous: HistoryWindowPage?,
        incoming: HistoryWindowPage,
        sameReadGeneration: Boolean,
    ): Boolean =
        sameReadGeneration &&
            previous != null &&
            isLegacyV9Window(previous) &&
            isLegacyV9Window(incoming) &&
            previous.hostId == incoming.hostId &&
            previous.threadId == incoming.threadId &&
            previous.epoch == incoming.epoch

    fun acceptsEarlierPage(
        previous: HistoryWindowPage?,
        incoming: HistoryWindowPage,
        sameReadGeneration: Boolean,
    ): Boolean {
        if (!incoming.windowed) return true
        if (previous != null && knownRevisionMatches(previous.revision, incoming.revision)) return true
        return sameLegacyWindow(previous, incoming, sameReadGeneration) && incoming.kind == "earlier"
    }

    fun compatiblePrefix(
        previous: HistoryWindowPage?,
        incoming: HistoryWindowPage,
        hasMessageOverlap: Boolean,
        sameReadGeneration: Boolean,
    ): Boolean {
        if (previous != null && knownRevisionMatches(previous.revision, incoming.revision)) return true
        if (!sameLegacyWindow(previous, incoming, sameReadGeneration) || incoming.kind != "latest") {
            return false
        }
        return hasMessageOverlap
    }

    /**
     * Conversation-scoped history-window conflicts (local revision mismatch or server cursor expiry
     * during earlier-page loading) must surface a retryable read error without marking the Host
     * offline or cancelling active event/sync tasks.
     */
    fun shouldRecordConnectionFailureForHistoryRead(
        more: Boolean,
        staleHistoryWindow: Boolean,
        httpStatus: Int,
        errorCode: String?,
    ): Boolean {
        if (staleHistoryWindow) return false
        if (more && httpStatus == 409 && errorCode == CURSOR_EXPIRED_ERROR_CODE) return false
        return true
    }
}
