package com.agenthub.android

import android.content.Context
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.agenthub.core.AntigravityPolicy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.UUID

/** Controller owning state, persistence, and Host IO for [AntigravityDesktopPage]. */
@Stable
internal class AntigravityCoordinationController(
    context: Context,
    private val session: MobileSession,
    private val host: MobileClient,
    private val scope: CoroutineScope,
) {
    private val prefs = context.applicationContext.getSharedPreferences("antigravity-desktop", Context.MODE_PRIVATE)

    var snapshot by mutableStateOf<AntigravityDesktopSnapshot?>(null)
        private set
    var directory by mutableStateOf<AntigravityDesktopDirectory?>(null)
        private set
    var selectedConversationId by mutableStateOf(
        if (session.selectedClient.id == host.id && session.isAntigravityActive && session.selectedThread.isNotBlank()) {
            session.selectedThread
        } else {
            null
        },
    )
        private set
    var message by mutableStateOf("")
    var pendingId by mutableStateOf<String?>(null)
        private set
    var sending by mutableStateOf(false)
        private set
    var failure by mutableStateOf<String?>(null)
        private set

    fun selectConversation(conversationId: String) {
        selectedConversationId = conversationId
    }

    fun activeConversationId(value: AntigravityDesktopSnapshot): String? =
        value.conversationId ?: selectedConversationId ?: directory?.activeConversations?.firstOrNull()?.id

    fun canSend(
        value: AntigravityDesktopSnapshot,
        conversationId: String?,
        dir: AntigravityDesktopDirectory?,
    ): Boolean = conversationId != null && AntigravityPolicy.coordinationCanSend(
        ready = value.ready,
        machineMode = value.mode == AntigravityDesktopMode.MACHINE,
        phase = value.phase,
        pending = value.pending,
        directoryReady = dir?.ready == true,
        conversationIdleInDirectory = dir?.activeConversations?.any {
            it.id == conversationId && it.runState == "RUN_STATE_IDLE"
        } == true,
        hasIncompleteOperationInConversation = value.operations.any {
            it.conversationId == conversationId &&
                it.reply == null &&
                it.state !in setOf("completed", "failed", "cancelled", "interrupted")
        },
    )

    fun canSubmit(value: AntigravityDesktopSnapshot, readyToSend: Boolean): Boolean =
        !sending && pendingId == null && readyToSend && AntigravityPolicy.coordinationCanSubmitText(message)

    fun showsEndWaiting(value: AntigravityDesktopSnapshot): Boolean {
        val pending = pendingId ?: return false
        return value.operations.none { it.operationId.equals(pending, ignoreCase = true) }
    }

    suspend fun poll() {
        while (scope.isActive) {
            refresh()
            delay(2000)
        }
    }

    suspend fun refresh() {
        try {
            val token = session.credential(host.id)
            val reads = NativeHostReads { token }
            val value = reads.antigravitySnapshot(host)
            val dir = if (value.mode == AntigravityDesktopMode.MACHINE) {
                runCatching { reads.antigravityDirectory(host) }.getOrNull()
            } else {
                null
            }
            val waitingKey = value.copy(conversationId = value.conversationId ?: selectedConversationId).waitingKey
            val id = prefs.getString(waitingKey, null) ?: prefs.getString(value.waitingKey, null)
            if (id != null) {
                val queried = reads.antigravitySnapshot(host, id)
                require(sameScope(queried.target, value.target))
                val matched = queried.operations.firstOrNull { it.operationId.equals(id, ignoreCase = true) }
                val completed = matched != null &&
                    (matched.reply != null || matched.state in setOf("completed", "failed", "cancelled", "interrupted"))
                if (AntigravityPolicy.shouldClearCoordinationWaiting(completed)) {
                    prefs.edit().remove(waitingKey).remove(value.waitingKey).apply()
                }
            }
            pendingId = prefs.getString(waitingKey, null) ?: prefs.getString(value.waitingKey, null)
            snapshot = value
            directory = dir
            if (selectedConversationId == null || (dir != null && dir.activeConversations.none { it.id == selectedConversationId })) {
                selectedConversationId = value.conversationId ?: dir?.activeConversations?.firstOrNull()?.id
            }
            failure = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            failure = error.localizedMessage
        }
    }

    fun send(value: AntigravityDesktopSnapshot, targetConversation: String) {
        val effectiveWaitingKey = value.copy(conversationId = targetConversation).waitingKey
        if (sending || prefs.getString(effectiveWaitingKey, null) != null) return
        if (!AntigravityPolicy.coordinationCanSubmitText(message)) return
        if (!session.requireAntigravityCoordinationSharing(value.target, host.name)) return
        val original = message
        sending = true
        scope.launch {
            try {
                val token = session.credential(host.id)
                val reads = NativeHostReads { token }
                val fresh = reads.antigravitySnapshot(host)
                require(sameScope(fresh.target, value.target) && fresh.mode == value.mode && fresh.conversationId == value.conversationId) {
                    "操作目标已变化，请刷新后重试。"
                }
                val freshDir = if (fresh.mode == AntigravityDesktopMode.MACHINE) {
                    runCatching { reads.antigravityDirectory(host) }.getOrNull()
                } else {
                    null
                }
                check(canSend(fresh, targetConversation, freshDir)) {
                    "Antigravity 会话暂不可发送，请刷新后重试。"
                }
                val id = UUID.randomUUID().toString()
                if (!prefs.edit().putString(effectiveWaitingKey, id).commit()) return@launch
                pendingId = id
                // Coordination form explicitly omits `asUser` per Host v1/v2 contract.
                val receipt = NativeCodexCommands { token }.antigravitySend(
                    host,
                    AntigravityDesktopSend(
                        operationId = id,
                        target = value.target,
                        mode = value.mode,
                        conversationId = targetConversation,
                        text = original,
                        asUser = null,
                    ),
                )
                require(receipt.operationId.equals(id, ignoreCase = true))
                if (message == original) message = ""
                val receiptCompleted = receipt.reply != null ||
                    receipt.state in setOf("completed", "failed", "cancelled", "interrupted")
                if (AntigravityPolicy.shouldClearCoordinationWaiting(receiptCompleted)) {
                    prefs.edit().remove(effectiveWaitingKey).remove(value.waitingKey).apply()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failure = error.localizedMessage
            } finally {
                sending = false
            }
            refresh()
        }
    }

    fun endWaiting(value: AntigravityDesktopSnapshot, activeConversationId: String?) {
        val effectiveWaitingKey = value.copy(conversationId = activeConversationId).waitingKey
        prefs.edit().remove(effectiveWaitingKey).remove(value.waitingKey).apply()
        pendingId = null
        scope.launch { refresh() }
    }
}
