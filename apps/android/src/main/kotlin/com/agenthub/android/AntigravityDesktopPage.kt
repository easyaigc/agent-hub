package com.agenthub.android

import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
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
import com.agenthub.core.TargetScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

internal data class AntigravityDesktopSnapshot(
    val target: TargetScope,
    val conversationId: String,
    val ready: Boolean,
    val phase: String,
    val pending: Boolean,
    val operations: List<AntigravityDesktopReceipt>,
) {
    val waitingKey get() = "pending." + target.hostId + "." + target.runtimeId + "." + conversationId

    companion object {
        fun decode(value: JSONObject, hostId: String): AntigravityDesktopSnapshot {
            val target = requireNotNull(HostReadCodec.target(value.getJSONObject("target")))
            val id = value.getString("conversationId")
            require(value.getInt("version") == 1 && target.agentId == "antigravity" && target.hostId == hostId)
            require(UUID.fromString(id).toString() == id)
            val records = value.getJSONArray("operations")
            require(records.length() <= 8)
            val receipts = List(records.length()) { index -> AntigravityDesktopReceipt.decode(records.getJSONObject(index), id) }
            return AntigravityDesktopSnapshot(target, id, value.getBoolean("ready"),
                value.getString("phase"), value.getBoolean("pending"), receipts)
        }
    }
}

internal data class AntigravityDesktopReceipt(val operationId: String, val state: String, val reply: String?) {
    companion object {
        fun decode(value: JSONObject, conversationId: String): AntigravityDesktopReceipt {
            val id = value.getString("operationId")
            require(UUID.fromString(id).toString() == id && value.getString("conversationId") == conversationId)
            return AntigravityDesktopReceipt(id, value.getString("state"), value.optJSONObject("completion")?.getString("reply"))
        }
    }
}

@Composable internal fun AntigravityDesktopPage(session: MobileSession, host: MobileClient) {
    val t = currentProductText()
    val context = LocalContext.current
    val prefs = remember(context) { context.getSharedPreferences("antigravity-desktop", Context.MODE_PRIVATE) }
    val scope = rememberCoroutineScope()
    var snapshot by remember(host.id) { mutableStateOf<AntigravityDesktopSnapshot?>(null) }
    var message by remember(host.id) { mutableStateOf("") }
    var pendingId by remember(host.id) { mutableStateOf<String?>(null) }
    var sending by remember(host.id) { mutableStateOf(false) }
    var failure by remember(host.id) { mutableStateOf<String?>(null) }

    suspend fun refresh() {
        try {
            val token = session.credential(host.id)
            val transport = NativeCodexCommands { token }
            val value = transport.antigravityDesktop(host)
            val id = prefs.getString(value.waitingKey, null)
            if (id != null) {
                val queried = transport.antigravityDesktop(host, id)
                require(sameScope(queried.target, value.target) && queried.conversationId == value.conversationId)
                if (queried.operations.firstOrNull()?.operationId == id) {
                    prefs.edit().remove(value.waitingKey).apply()
                }
            }
            pendingId = prefs.getString(value.waitingKey, null)
            snapshot = value
            failure = null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            failure = error.localizedMessage
        }
    }

    LaunchedEffect(host) {
        while (isActive) {
            refresh()
            delay(2000)
        }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        snapshot?.let { value ->
            Text(value.conversationId)
            Text(t.tr(when {
                !value.ready -> "连接中"
                value.phase == "idle" -> "空闲"
                value.phase == "running" -> "运行中"
                else -> "结果未知"
            }))
            OutlinedTextField(message, { message = it }, label = { Text(t.tr("输入消息")) },
                modifier = Modifier.fillMaxWidth().testTag("antigravity-message"))
            Button(onClick = {
                if (sending || prefs.getString(value.waitingKey, null) != null) return@Button
                val id = UUID.randomUUID().toString()
                if (!prefs.edit().putString(value.waitingKey, id).commit()) return@Button
                val original = message
                pendingId = id
                sending = true
                scope.launch {
                    try {
                        val token = session.credential(host.id)
                        val receipt = NativeCodexCommands { token }.antigravitySend(host, value, id, original)
                        require(receipt.operationId == id)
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
            }, enabled = !sending && pendingId == null && value.ready && value.phase == "idle" &&
                !value.pending && message.isNotBlank() && message.length <= 4000,
                modifier = Modifier.testTag("antigravity-send")) {
                Text(t.tr("发送系统消息"))
            }
            val pending = pendingId
            if (pending != null && value.operations.none { it.operationId == pending }) {
                TextButton(onClick = {
                    prefs.edit().remove(value.waitingKey).apply()
                    pendingId = null
                    scope.launch { refresh() }
                }) { Text(t.tr("结束等待")) }
            }
            Text(t.tr("发送记录"))
            value.operations.forEach { receipt ->
                Column(Modifier.testTag("antigravity-receipt")) {
                    Text(t.tr(when (receipt.state) {
                        "completed" -> "已完成"
                        "uncertain" -> "结果未知"
                        "failed" -> "失败"
                        "interrupted" -> "已中断"
                        else -> "运行中"
                    }))
                    receipt.reply?.takeIf { it.isNotEmpty() }?.let { Text(it) }
                }
            }
        }
        failure?.let { Text(it) }
    }
}
