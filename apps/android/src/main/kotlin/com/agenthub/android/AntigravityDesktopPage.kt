package com.agenthub.android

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
import com.agenthub.core.AntigravityPolicy

/** Coordination & legacy compatibility sheet for bound-v1 and fallback receipts (always omits `asUser`). */
@Composable internal fun AntigravityDesktopPage(session: MobileSession, host: MobileClient) {
    val t = currentProductText()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val controller = remember(host.id, context, scope) {
        AntigravityCoordinationController(context, session, host, scope)
    }
    var conversationPickerOpen by remember(host.id) { mutableStateOf(false) }

    LaunchedEffect(controller) { controller.poll() }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp).testTag("antigravity-coordination-sheet"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(t.tr("当前仅展示兼容模式，发普通对话请回到共享聊天页。"))
        controller.snapshot?.let { value ->
            val conversations = controller.directory?.activeConversations.orEmpty()
            val activeConversationId = controller.activeConversationId(value)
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
                                    controller.selectConversation(item.id)
                                    conversationPickerOpen = false
                                },
                            )
                        }
                    }
                }
            } else {
                Text(activeConversationId ?: t.tr("未选择"))
            }

            val readyToSend = controller.canSend(value, activeConversationId, controller.directory)
            Text(
                t.tr(
                    AntigravityPolicy.coordinationStatusKey(
                        ready = value.ready,
                        canSend = readyToSend,
                        phase = value.phase,
                    ),
                ),
            )
            OutlinedTextField(
                value = controller.message,
                onValueChange = { controller.message = it },
                label = { Text(t.tr("输入消息")) },
                modifier = Modifier.fillMaxWidth().testTag("antigravity-message"),
            )
            Button(
                onClick = {
                    val targetConversation = activeConversationId ?: return@Button
                    controller.send(value, targetConversation)
                },
                enabled = controller.canSubmit(value, readyToSend),
                modifier = Modifier.testTag("antigravity-send"),
            ) {
                Text(t.tr("发送系统消息"))
            }
            if (controller.showsEndWaiting(value)) {
                TextButton(onClick = { controller.endWaiting(value, activeConversationId) }) {
                    Text(t.tr("结束等待"))
                }
            }
            Text(t.tr("发送记录"))
            value.operations.filter { it.conversationId == activeConversationId }.forEach { receipt ->
                Column(Modifier.testTag("antigravity-receipt")) {
                    Text(
                        t.tr(
                            when (receipt.state) {
                                "completed" -> "已完成"
                                "uncertain" -> "结果未知"
                                "failed" -> "失败"
                                "interrupted" -> "已中断"
                                "cancelled" -> "已取消"
                                "queued" -> "排队中"
                                else -> "运行中"
                            },
                        ),
                    )
                    receipt.failure?.let { Text(it, color = androidx.compose.material3.MaterialTheme.colorScheme.error) }
                    receipt.reply?.takeIf { it.isNotEmpty() }?.let { Text(it) }
                }
            }
        }
        controller.failure?.let { Text(it) }
    }
}
