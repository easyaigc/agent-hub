package com.agenthub.android

import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.UUID

/** Coordination & legacy compatibility sheet for bound-v1 and fallback receipts (always omits `asUser`). */
@Composable internal fun AntigravityDesktopPage(session: MobileSession, host: MobileClient) {
    val t = currentProductText()
    val context = LocalContext.current
    val prefs = remember(context) { context.getSharedPreferences("antigravity-desktop", Context.MODE_PRIVATE) }
    val scope = rememberCoroutineScope()
    var snapshot by remember(host.id) { mutableStateOf<AntigravityDesktopSnapshot?>(null) }
    var directory by remember(host.id) { mutableStateOf<AntigravityDesktopDirectory?>(null) }
    var selectedConversationId by remember(host.id) {
        mutableStateOf(
            if (session.selectedClient.id == host.id && session.isAntigravityActive && session.selectedThread.isNotBlank()) {
                session.selectedThread
            } else {
                null
            },
        )
    }
    var conversationPickerOpen by remember(host.id) { mutableStateOf(false) }
    var message by remember(host.id) { mutableStateOf("") }
    var pendingId by remember(host.id) { mutableStateOf<String?>(null) }
    var sending by remember(host.id) { mutableStateOf(false) }
    var failure by remember(host.id) { mutableStateOf<String?>(null) }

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
            val waitingKey = AntigravityDesktopSnapshot(
                target = value.target,
                mode = value.mode,
                capabilities = value.capabilities,
                conversationId = value.conversationId ?: selectedConversationId,
                ready = value.ready,
                phase = value.phase,
                pending = value.pending,
                operations = value.operations,
            ).waitingKey
            val id = prefs.getString(waitingKey, null) ?: prefs.getString(value.waitingKey, null)
            if (id != null) {
                val queried = reads.antigravitySnapshot(host, id)
                require(sameScope(queried.target, value.target))
                if (queried.operations.any { it.operationId.equals(id, ignoreCase = true) }) {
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

    LaunchedEffect(host.id) {
        while (isActive) {
            refresh()
            delay(2000)
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp).testTag("antigravity-coordination-sheet"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(t.tr("当前仅展示兼容模式，发普通对话请回到共享聊天页。"))
        snapshot?.let { value ->
            val conversations = directory?.activeConversations.orEmpty()
            val activeConversationId = value.conversationId ?: selectedConversationId ?: conversations.firstOrNull()?.id
            if (value.mode == AntigravityDesktopMode.MACHINE && conversations.isNotEmpty()) {
                val current = conversations.firstOrNull { it.id == activeConversationId }
                Text(t.tr("选择 Antigravity 会话"))
                Row(Modifier.fillMaxWidth()) {
                    OutlinedButton(
                        onClick = { conversationPickerOpen = true },
                        modifier = Modifier.fillMaxWidth().testTag("antigravity-coordination-picker"),
                    ) {
                        Text(current?.displayTitle ?: activeConversationId ?: t.tr("未选择"))
                    }
                    DropdownMenu(
                        expanded = conversationPickerOpen,
                        onDismissRequest = { conversationPickerOpen = false },
                    ) {
                        conversations.forEach { item ->
                            DropdownMenuItem(
                                text = { Text(item.displayTitle) },
                                onClick = {
                                    selectedConversationId = item.id
                                    conversationPickerOpen = false
                                },
                            )
                        }
                    }
                }
            } else {
                Text(activeConversationId ?: t.tr("未选择"))
            }

            Text(
                t.tr(
                    when {
                        !value.ready -> "连接中"
                        value.phase == "idle" -> "空闲"
                        value.phase == "running" -> "运行中"
                        else -> "结果未知"
                    },
                ),
            )
            OutlinedTextField(
                value = message,
                onValueChange = { message = it },
                label = { Text(t.tr("输入消息")) },
                modifier = Modifier.fillMaxWidth().testTag("antigravity-message"),
            )
            val effectiveWaitingKey = value.copy(conversationId = activeConversationId).waitingKey
            Button(
                onClick = {
                    val targetConversation = activeConversationId ?: return@Button
                    if (sending || prefs.getString(effectiveWaitingKey, null) != null) return@Button
                    val id = UUID.randomUUID().toString()
                    if (!prefs.edit().putString(effectiveWaitingKey, id).commit()) return@Button
                    val original = message
                    pendingId = id
                    sending = true
                    scope.launch {
                        try {
                            val token = session.credential(host.id)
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
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (error: Exception) {
                            failure = error.localizedMessage
                        } finally {
                            sending = false
                        }
                        refresh()
                    }
                },
                enabled = !sending && pendingId == null && value.ready && value.phase == "idle" &&
                    !value.pending && activeConversationId != null && message.isNotBlank() && message.length <= 4000,
                modifier = Modifier.testTag("antigravity-send"),
            ) {
                Text(t.tr("发送系统消息"))
            }
            val pending = pendingId
            if (pending != null && value.operations.none { it.operationId.equals(pending, ignoreCase = true) }) {
                TextButton(onClick = {
                    prefs.edit().remove(effectiveWaitingKey).remove(value.waitingKey).apply()
                    pendingId = null
                    scope.launch { refresh() }
                }) { Text(t.tr("结束等待")) }
            }
            Text(t.tr("发送记录"))
            value.operations.forEach { receipt ->
                Column(Modifier.testTag("antigravity-receipt")) {
                    Text(
                        t.tr(
                            when (receipt.state) {
                                "completed" -> "已完成"
                                "uncertain" -> "结果未知"
                                "failed" -> "失败"
                                "interrupted" -> "已中断"
                                else -> "运行中"
                            },
                        ),
                    )
                    receipt.reply?.takeIf { it.isNotEmpty() }?.let { Text(it) }
                }
            }
        }
        failure?.let { Text(it) }
    }
}
