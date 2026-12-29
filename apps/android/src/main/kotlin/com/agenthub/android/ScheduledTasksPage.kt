package com.agenthub.android

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.net.ssl.HttpsURLConnection

internal data class AndroidScheduledRun(
    val runId: String,
    val scheduleId: String,
    val agent: String,
    val triggerSource: String,
    val completionMode: String,
    val status: String,
    val scheduledAt: String,
    val startedAt: String?,
    val finishedAt: String?,
    val durationMs: Long?,
    val reportedByAgent: Boolean,
    val summary: String?,
    val errorMessage: String?,
)

internal data class AndroidScheduledTask(
    val id: String,
    val hostId: String,
    val hostName: String,
    val name: String,
    val agent: String,
    val sessionMode: String,
    val threadId: String?,
    val scheduleKind: String,
    val scheduleCron: String,
    val scheduleIntervalMinutes: Int?,
    val scheduleOnceAt: String?,
    val scheduleSummary: String,
    val prompt: String,
    val completionMode: String,
    val idleWarnMinutes: Int,
    val timeoutMinutes: Int,
    val enabled: Boolean,
    val nextRunAt: String?,
    val averageDurationMs: Long?,
    val lastRun: AndroidScheduledRun?,
)

internal data class AndroidScheduledCalendarBlock(
    val blockId: String,
    val scheduleId: String,
    val agent: String,
    val taskName: String,
    val scheduleSummary: String,
    val startAt: String,
    val endAt: String,
    val durationMs: Long,
    val durationSource: String,
    val status: String,
    val completionMode: String,
    val enabled: Boolean,
    val summary: String?,
    val errorMessage: String?,
)

private object AndroidScheduledTasksClient {
    private fun JSONObject.optNonNullString(key: String): String? =
        if (isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }

    private fun parseRun(obj: JSONObject?): AndroidScheduledRun? {
        if (obj == null) return null
        return AndroidScheduledRun(
            runId = obj.optString("runId"),
            scheduleId = obj.optString("scheduleId"),
            agent = obj.optString("agent", "codex"),
            triggerSource = obj.optString("triggerSource", "schedule"),
            completionMode = obj.optString("completionMode", "auto"),
            status = obj.optString("status", "queued"),
            scheduledAt = obj.optString("scheduledAt"),
            startedAt = obj.optNonNullString("startedAt"),
            finishedAt = obj.optNonNullString("finishedAt"),
            durationMs = if (obj.has("durationMs") && !obj.isNull("durationMs")) obj.optLong("durationMs") else null,
            reportedByAgent = obj.optBoolean("reportedByAgent", false),
            summary = obj.optNonNullString("summary"),
            errorMessage = obj.optNonNullString("errorMessage"),
        )
    }

    private fun parseTask(obj: JSONObject): AndroidScheduledTask {
        val sched = obj.optJSONObject("schedule") ?: JSONObject()
        return AndroidScheduledTask(
            id = obj.optString("id"),
            hostId = obj.optString("hostId"),
            hostName = obj.optString("hostName"),
            name = obj.optString("name"),
            agent = obj.optString("agent", "codex"),
            sessionMode = obj.optString("sessionMode", "new-archive"),
            threadId = obj.optNonNullString("threadId"),
            scheduleKind = sched.optString("kind", "cron"),
            scheduleCron = sched.optNonNullString("cron") ?: "",
            scheduleIntervalMinutes = if (sched.has("intervalMinutes") && !sched.isNull("intervalMinutes")) sched.optInt("intervalMinutes") else null,
            scheduleOnceAt = sched.optNonNullString("onceAt"),
            scheduleSummary = sched.optNonNullString("humanSummary") ?: sched.optNonNullString("cron") ?: "",
            prompt = obj.optString("prompt"),
            completionMode = obj.optString("completionMode", "auto"),
            idleWarnMinutes = obj.optInt("idleWarnMinutes", 15),
            timeoutMinutes = obj.optInt("timeoutMinutes", 60),
            enabled = obj.optBoolean("enabled", true),
            nextRunAt = obj.optNonNullString("nextRunAt"),
            averageDurationMs = if (obj.has("averageDurationMs") && !obj.isNull("averageDurationMs")) obj.optLong("averageDurationMs") else null,
            lastRun = parseRun(obj.optJSONObject("lastRun")),
        )
    }

    private fun parseBlock(obj: JSONObject): AndroidScheduledCalendarBlock =
        AndroidScheduledCalendarBlock(
            blockId = obj.optString("blockId"),
            scheduleId = obj.optString("scheduleId"),
            agent = obj.optString("agent", "codex"),
            taskName = obj.optString("taskName"),
            scheduleSummary = obj.optString("scheduleSummary"),
            startAt = obj.optString("startAt"),
            endAt = obj.optString("endAt"),
            durationMs = obj.optLong("durationMs", 1_500_000L),
            durationSource = obj.optString("durationSource", "default_slot"),
            status = obj.optString("status", "scheduled"),
            completionMode = obj.optString("completionMode", "auto"),
            enabled = obj.optBoolean("enabled", true),
            summary = obj.optNonNullString("summary"),
            errorMessage = obj.optNonNullString("errorMessage"),
        )

    private suspend fun requestJson(
        client: MobileClient,
        token: String,
        method: String,
        path: String,
        query: Map<String, String> = emptyMap(),
        body: JSONObject? = null,
    ): JSONObject = withContext(Dispatchers.IO) {
        val params = mapOf("hostId" to client.id) + query
        val bodyBytes = body?.toString()?.toByteArray(Charsets.UTF_8)
        if (RelayTransportManager.shouldUseRelay(client)) {
            val headers = mutableMapOf("Accept" to "application/json")
            if (bodyBytes != null) headers["Content-Type"] = "application/json; charset=utf-8"
            val res = RelayTransportManager.executeHttp(
                client = client,
                deviceToken = token,
                method = method,
                path = path,
                query = params,
                headers = headers,
                body = bodyBytes,
                timeoutMs = 25_000L,
            )
            if (res.statusCode == 404) {
                throw IllegalStateException("此电脑尚未支持定时任务，请升级电脑端 Agent Hub Host。")
            }
            if (res.statusCode !in 200..299) {
                val detail = runCatching { JSONObject(res.bodyText).optString("error") }.getOrNull()
                throw IllegalStateException(detail?.takeIf { it.isNotEmpty() } ?: "请求失败（HTTP ${res.statusCode}）")
            }
            return@withContext JSONObject(res.bodyText.ifBlank { "{}" })
        }
        val base = NativeHostReads.baseAddress(client.endpoint ?: throw IllegalStateException("尚未配置电脑地址"))
            .toString().trimEnd('/')
        val encoded = params.entries.joinToString("&") { (k, v) ->
            URLEncoder.encode(k, "UTF-8") + "=" + URLEncoder.encode(v, "UTF-8")
        }
        val conn = URI("$base/$path?$encoded").toURL().openConnection() as HttpURLConnection
        try {
            client.codexDirect?.let { paired ->
                val endpoint = CodexEndpoints.local(client.endpoint!!)
                require(conn is HttpsURLConnection) { "地址不属于已配对电脑" }
                PairedCodexTLS.configure(conn, endpoint, paired)
            }
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            conn.connectTimeout = 10_000
            conn.readTimeout = 25_000
            conn.requestMethod = method
            conn.setRequestProperty("Accept", "application/json")
            if (token.isNotEmpty()) conn.setRequestProperty("Authorization", "Bearer $token")
            if (bodyBytes != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.setFixedLengthStreamingMode(bodyBytes.size)
                conn.outputStream.use { it.write(bodyBytes) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else (conn.errorStream ?: conn.inputStream)
            val text = stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            if (code == 404) {
                throw IllegalStateException("此电脑尚未支持定时任务，请升级电脑端 Agent Hub Host。")
            }
            if (code !in 200..299) {
                val detail = runCatching { JSONObject(text).optString("error") }.getOrNull()
                throw IllegalStateException(detail?.takeIf { it.isNotEmpty() } ?: "请求失败（HTTP $code）")
            }
            JSONObject(text.ifBlank { "{}" })
        } finally {
            conn.disconnect()
        }
    }

    suspend fun list(client: MobileClient, token: String): List<AndroidScheduledTask> {
        val json = requestJson(client, token, "GET", "v1/scheduled-tasks")
        val arr = json.optJSONArray("tasks") ?: JSONArray()
        return (0 until arr.length()).map { parseTask(arr.getJSONObject(it)) }
    }

    suspend fun calendar(
        client: MobileClient,
        token: String,
        range: String,
        dateKey: String,
    ): List<AndroidScheduledCalendarBlock> {
        val json = requestJson(
            client,
            token,
            "GET",
            "v1/scheduled-tasks/calendar",
            mapOf("range" to range, "date" to dateKey, "includePaused" to "1"),
        )
        val arr = json.optJSONArray("blocks") ?: JSONArray()
        return (0 until arr.length()).map { parseBlock(arr.getJSONObject(it)) }
    }

    suspend fun create(client: MobileClient, token: String, payload: JSONObject): AndroidScheduledTask =
        parseTask(requestJson(client, token, "POST", "v1/scheduled-tasks", body = payload))

    suspend fun update(client: MobileClient, token: String, id: String, payload: JSONObject): AndroidScheduledTask =
        parseTask(requestJson(client, token, "POST", "v1/scheduled-tasks/$id/update", body = payload))

    suspend fun setEnabled(client: MobileClient, token: String, id: String, enabled: Boolean): AndroidScheduledTask =
        parseTask(requestJson(client, token, "POST", "v1/scheduled-tasks/$id/${if (enabled) "enable" else "disable"}", body = JSONObject()))

    suspend fun delete(client: MobileClient, token: String, id: String) {
        requestJson(client, token, "POST", "v1/scheduled-tasks/$id/delete", body = JSONObject())
    }

    suspend fun runNow(client: MobileClient, token: String, id: String): AndroidScheduledRun? =
        parseRun(requestJson(client, token, "POST", "v1/scheduled-tasks/$id/run", body = JSONObject().put("triggerSource", "mobile")))

    suspend fun runs(client: MobileClient, token: String, id: String): List<AndroidScheduledRun> {
        val json = requestJson(client, token, "GET", "v1/scheduled-tasks/$id/runs", mapOf("limit" to "20"))
        val arr = json.optJSONArray("runs") ?: JSONArray()
        return (0 until arr.length()).mapNotNull { parseRun(arr.optJSONObject(it)) }
    }

    suspend fun report(client: MobileClient, token: String, runId: String, status: String, summary: String) {
        requestJson(
            client,
            token,
            "POST",
            "v1/scheduled-tasks/runs/$runId/report",
            body = JSONObject()
                .put("runId", runId)
                .put("status", status)
                .put("summary", summary)
                .put("reportedByAgent", false),
        )
    }
}

private fun agentAccent(agent: String): Color = when (agent) {
    "antigravity" -> Color(0xFF5856D6)
    "codex" -> Color(0xFF0071E3)
    "easywork" -> Color(0xFF1B8A4B)
    else -> Color(0xFF5856D6)
}

private fun agentDisplay(agent: String): String = when (agent) {
    "antigravity" -> "Antigravity"
    "codex" -> "Codex"
    "easywork" -> "EasyWork"
    else -> agent
}

private fun durationLabel(ms: Long?): String {
    if (ms == null || ms <= 0L) return "—"
    val sec = ((ms + 500L) / 1000L).toInt()
    if (sec < 60) return "${sec}s"
    val min = ((ms + 30_000L) / 60_000L).toInt()
    if (min < 60) return "${min}m"
    val h = min / 60
    val m = min % 60
    return if (m > 0) "${h}h${m}m" else "${h}h"
}

private fun statusBadge(status: String): Pair<String, Color> = when (status) {
    "running" -> "执行中" to Color(0xFF1D4ED8)
    "waiting" -> "等待回执" to Color(0xFF4F46E5)
    "queued" -> "排队中" to Color(0xFF1D4ED8)
    "succeeded" -> "已完成" to Color(0xFF15803D)
    "idle_unreported" -> "静默未汇报" to Color(0xFFB45309)
    "timed_out" -> "已超时" to Color(0xFFB91C1C)
    "failed" -> "失败" to Color(0xFFB91C1C)
    "cancelled" -> "已取消" to Color(0xFF6B7280)
    "paused" -> "已暂停" to Color(0xFF6B7280)
    else -> "计划触发" to Color(0xFF6B7280)
}

private fun sourceLabel(source: String): String = when (source) {
    "measured" -> "实测"
    "live" -> "实时"
    "historical_avg" -> "历史均值"
    else -> "默认槽位"
}

private fun formatIsoHHMM(iso: String?, includeDate: Boolean = false): String {
    if (iso.isNullOrBlank()) return "--:--"
    val patterns = listOf("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", "yyyy-MM-dd'T'HH:mm:ss'Z'")
    for (p in patterns) {
        try {
            val parser = SimpleDateFormat(p, Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
            val date = parser.parse(iso) ?: continue
            val fmt = if (includeDate) "MM/dd HH:mm" else "HH:mm"
            return SimpleDateFormat(fmt, Locale.getDefault()).format(date)
        } catch (_: Exception) {
            // try next format
        }
    }
    return iso.substringAfter('T', iso).take(5)
}

@Composable
internal fun ScheduledTasksPage(session: MobileSession) {
    val client = session.selectedClient
    val token = remember(client.id) { session.hostDeviceToken(client.id) }
    val scope = rememberCoroutineScope()
    val colors = MaterialTheme.colorScheme

    var mode by remember { mutableStateOf("day") } // day | week | month | list
    var selectedDate by remember { mutableStateOf(Date()) }
    var listFilter by remember { mutableStateOf("all") }
    var tasks by remember { mutableStateOf<List<AndroidScheduledTask>>(emptyList()) }
    var blocks by remember { mutableStateOf<List<AndroidScheduledCalendarBlock>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }

    var editingMode by remember { mutableStateOf(false) }
    var editingExisting by remember { mutableStateOf<AndroidScheduledTask?>(null) }
    var detailTask by remember { mutableStateOf<AndroidScheduledTask?>(null) }
    var detailRuns by remember { mutableStateOf<List<AndroidScheduledRun>>(emptyList()) }

    fun dateKey(d: Date): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(d)

    fun refresh() {
        scope.launch {
            loading = true
            error = null
            try {
                val range = when (mode) {
                    "week" -> "week"
                    "month" -> "month"
                    else -> "day"
                }
                tasks = AndroidScheduledTasksClient.list(client, token)
                blocks = AndroidScheduledTasksClient.calendar(client, token, range, dateKey(selectedDate))
                detailTask?.let { cur ->
                    detailTask = tasks.firstOrNull { it.id == cur.id }
                }
            } catch (e: Exception) {
                error = e.message ?: "读取定时任务失败"
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(client.id, mode, dateKey(selectedDate)) { refresh() }

    if (editingMode) {
        ScheduledTaskEditorView(
            existing = editingExisting,
            onCancel = {
                editingMode = false
                editingExisting = null
            },
            onSave = { payload ->
                scope.launch {
                    loading = true
                    error = null
                    try {
                        val existing = editingExisting
                        if (existing != null) {
                            AndroidScheduledTasksClient.update(client, token, existing.id, payload)
                            notice = "已保存定时任务"
                        } else {
                            AndroidScheduledTasksClient.create(client, token, payload)
                            notice = "已创建定时任务"
                        }
                        editingMode = false
                        editingExisting = null
                        refresh()
                    } catch (e: Exception) {
                        error = e.message ?: "保存失败"
                        loading = false
                    }
                }
            },
        )
        return
    }

    val currentDetail = detailTask
    if (currentDetail != null) {
        LaunchedEffect(currentDetail.id) {
            detailRuns = runCatching { AndroidScheduledTasksClient.runs(client, token, currentDetail.id) }
                .getOrDefault(emptyList())
        }
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = { detailTask = null }) { Text("← 返回") }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedButton(onClick = {
                        editingExisting = currentDetail
                        editingMode = true
                        detailTask = null
                    }) { Text("编辑") }
                    Button(onClick = {
                        scope.launch {
                            runCatching { AndroidScheduledTasksClient.runNow(client, token, currentDetail.id) }
                                .onSuccess {
                                    notice = "已立即派发「${currentDetail.name}」"
                                    detailRuns = runCatching { AndroidScheduledTasksClient.runs(client, token, currentDetail.id) }.getOrDefault(emptyList())
                                    refresh()
                                }
                                .onFailure { error = it.message }
                        }
                    }) { Text("立即执行") }
                }
            }
            Text(currentDetail.name, fontSize = 18.sp, fontWeight = FontWeight.Bold)
            Text(
                "${agentDisplay(currentDetail.agent)} · ${currentDetail.scheduleSummary} · 均值 ${durationLabel(currentDetail.averageDurationMs)} · ${if (currentDetail.completionMode == "explicit") "显式收口" else "混合自动"}",
                fontSize = 12.sp,
                color = colors.onSurfaceVariant,
            )
            Surface(shape = RoundedCornerShape(8.dp), color = colors.surfaceVariant.copy(alpha = 0.45f)) {
                Text(currentDetail.prompt, Modifier.fillMaxWidth().padding(12.dp), fontSize = 13.sp)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = {
                    scope.launch {
                        runCatching { AndroidScheduledTasksClient.setEnabled(client, token, currentDetail.id, !currentDetail.enabled) }
                            .onSuccess { refresh() }
                            .onFailure { error = it.message }
                    }
                }) { Text(if (currentDetail.enabled) "暂停任务" else "启用任务") }
                OutlinedButton(onClick = {
                    scope.launch {
                        runCatching { AndroidScheduledTasksClient.delete(client, token, currentDetail.id) }
                            .onSuccess {
                                detailTask = null
                                notice = "已删除「${currentDetail.name}」"
                                refresh()
                            }
                            .onFailure { error = it.message }
                    }
                }) { Text("删除", color = colors.error) }
            }
            HorizontalDivider()
            Text("执行历史 (${detailRuns.size})", fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
            if (detailRuns.isEmpty()) {
                Text("暂无执行记录", fontSize = 13.sp, color = colors.onSurfaceVariant)
            } else {
                detailRuns.forEach { run ->
                    val (label, badgeColor) = statusBadge(run.status)
                    Surface(
                        shape = RoundedCornerShape(6.dp),
                        border = BorderStroke(1.dp, colors.onSurface.copy(alpha = 0.1f)),
                    ) {
                        Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text(label, color = badgeColor, fontWeight = FontWeight.SemiBold, fontSize = 12.sp)
                                Text(
                                    "${formatIsoHHMM(run.startedAt ?: run.scheduledAt)} · ${durationLabel(run.durationMs)}",
                                    fontSize = 12.sp,
                                    color = colors.onSurfaceVariant,
                                )
                            }
                            val msg = run.errorMessage ?: run.summary
                            if (!msg.isNullOrBlank()) {
                                Text(msg, fontSize = 12.sp, color = if (run.errorMessage != null) colors.error else colors.onSurface)
                            }
                            if (run.status in setOf("running", "waiting", "idle_unreported")) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    OutlinedButton(onClick = {
                                        scope.launch {
                                            runCatching { AndroidScheduledTasksClient.report(client, token, run.runId, "succeeded", "已由移动端手动确认完成") }
                                                .onSuccess {
                                                    detailRuns = runCatching { AndroidScheduledTasksClient.runs(client, token, currentDetail.id) }.getOrDefault(emptyList())
                                                    refresh()
                                                }
                                        }
                                    }) { Text("标记已完成", fontSize = 12.sp) }
                                    OutlinedButton(onClick = {
                                        scope.launch {
                                            runCatching { AndroidScheduledTasksClient.report(client, token, run.runId, "failed", "已由移动端手动标记失败") }
                                                .onSuccess {
                                                    detailRuns = runCatching { AndroidScheduledTasksClient.runs(client, token, currentDetail.id) }.getOrDefault(emptyList())
                                                    refresh()
                                                }
                                        }
                                    }) { Text("标记失败", fontSize = 12.sp) }
                                }
                            }
                        }
                    }
                }
            }
        }
        return
    }

    Column(Modifier.fillMaxSize().testTag("scheduled-tasks-page")) {
        // Top Segmented Switch + Actions
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                listOf("day" to "日", "week" to "周", "month" to "月", "list" to "列表(${tasks.size})").forEach { (k, label) ->
                    FilterChip(
                        selected = mode == k,
                        onClick = { mode = k },
                        label = { Text(label, fontSize = 12.sp) },
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = { refresh() }) { Text("刷新", fontSize = 12.sp) }
                Button(
                    onClick = {
                        editingExisting = null
                        editingMode = true
                    },
                    modifier = Modifier.testTag("scheduled-tasks-create"),
                ) { Text("+ 新建", fontSize = 12.sp) }
            }
        }

        notice?.let {
            Text(it, Modifier.padding(horizontal = 14.dp, vertical = 2.dp), fontSize = 12.sp, color = Color(0xFF15803D))
        }
        error?.let {
            Text(it, Modifier.padding(horizontal = 14.dp, vertical = 4.dp), fontSize = 12.sp, color = colors.error)
        }

        if (mode != "list") {
            // Date navigator
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                OutlinedButton(onClick = {
                    val cal = Calendar.getInstance().apply { time = selectedDate }
                    when (mode) {
                        "month" -> cal.add(Calendar.MONTH, -1)
                        "week" -> cal.add(Calendar.DAY_OF_MONTH, -7)
                        else -> cal.add(Calendar.DAY_OF_MONTH, -1)
                    }
                    selectedDate = cal.time
                }) { Text("‹") }
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(
                        SimpleDateFormat(if (mode == "month") "yyyy年M月" else "yyyy年M月d日 E", Locale.CHINA).format(selectedDate),
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 14.sp,
                    )
                    Text("${client.name} · 后台守护执行", fontSize = 11.sp, color = colors.onSurfaceVariant)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    OutlinedButton(onClick = { selectedDate = Date() }) { Text("今天", fontSize = 12.sp) }
                    OutlinedButton(onClick = {
                        val cal = Calendar.getInstance().apply { time = selectedDate }
                        when (mode) {
                            "month" -> cal.add(Calendar.MONTH, 1)
                            "week" -> cal.add(Calendar.DAY_OF_MONTH, 7)
                            else -> cal.add(Calendar.DAY_OF_MONTH, 1)
                        }
                        selectedDate = cal.time
                    }) { Text("›") }
                }
            }

            // High-frequency strip
            val highFreq = tasks.filter { it.scheduleKind == "interval" }
            if (highFreq.isNotEmpty()) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("高频", fontSize = 11.sp, color = colors.onSurfaceVariant, fontWeight = FontWeight.SemiBold)
                    highFreq.forEach { t ->
                        val accent = agentAccent(t.agent)
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(4.dp))
                                .background(accent.copy(alpha = 0.1f))
                                .clickable { detailTask = t }
                                .padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Box(Modifier.size(3.dp, 12.dp).background(accent))
                            Text(t.name, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            Text(t.scheduleSummary, fontSize = 11.sp, color = colors.onSurfaceVariant)
                        }
                    }
                }
            }
            HorizontalDivider(color = colors.onSurface.copy(alpha = 0.08f))

            if (loading && blocks.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            } else if (blocks.isEmpty()) {
                Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("当前时间范围暂无定时任务", fontWeight = FontWeight.Medium)
                        Text("点击右上角「+ 新建」添加后台定时任务，关窗不断、免手动点启动。", fontSize = 12.sp, color = colors.onSurfaceVariant)
                    }
                }
            } else {
                LazyColumn(
                    Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(blocks, key = { it.blockId }) { block ->
                        val accent = agentAccent(block.agent)
                        val (stLabel, stColor) = statusBadge(block.status)
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .height(IntrinsicSize.Min)
                                .alpha(if (block.enabled) 1f else 0.65f)
                                .clip(RoundedCornerShape(4.dp))
                                .background(accent.copy(alpha = 0.08f))
                                .border(1.dp, accent.copy(alpha = 0.25f), RoundedCornerShape(4.dp))
                                .clickable {
                                    detailTask = tasks.firstOrNull { it.id == block.scheduleId }
                                },
                        ) {
                            Box(Modifier.width(4.dp).fillMaxHeight().background(accent))
                            Column(Modifier.weight(1f).padding(horizontal = 10.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Text(block.taskName, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                    Spacer(Modifier.width(6.dp))
                                    Text(stLabel, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = stColor)
                                }
                                Text(
                                    "${formatIsoHHMM(block.startAt, includeDate = mode != "day")}–${formatIsoHHMM(block.endAt)} · ${durationLabel(block.durationMs)} (${sourceLabel(block.durationSource)})",
                                    fontSize = 12.sp,
                                    color = colors.onSurfaceVariant,
                                )
                                Text(
                                    "${agentDisplay(block.agent)} · ${if (block.completionMode == "explicit") "显式收口" else "混合收口"}${block.errorMessage?.let { " · $it" } ?: block.summary?.let { " · $it" } ?: ""}",
                                    fontSize = 11.sp,
                                    color = if (block.errorMessage != null) colors.error else colors.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        } else {
            // Full List View
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                listOf("all" to "全部", "enabled" to "已启用", "active" to "执行中", "paused" to "已暂停", "attention" to "异常").forEach { (k, label) ->
                    FilterChip(selected = listFilter == k, onClick = { listFilter = k }, label = { Text(label, fontSize = 12.sp) })
                }
            }
            HorizontalDivider(color = colors.onSurface.copy(alpha = 0.08f))
            val filtered = tasks.filter { t ->
                val s = t.lastRun?.status
                when (listFilter) {
                    "enabled" -> t.enabled
                    "active" -> s in setOf("running", "waiting", "queued")
                    "paused" -> !t.enabled
                    "attention" -> s in setOf("failed", "idle_unreported", "timed_out")
                    else -> true
                }
            }
            if (filtered.isEmpty()) {
                Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                    Text("当前筛选下暂无定时任务", color = colors.onSurfaceVariant)
                }
            } else {
                LazyColumn(
                    Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(filtered, key = { it.id }) { task ->
                        val accent = agentAccent(task.agent)
                        Surface(
                            shape = RoundedCornerShape(6.dp),
                            border = BorderStroke(1.dp, colors.onSurface.copy(alpha = 0.1f)),
                            modifier = Modifier.fillMaxWidth().clickable { detailTask = task },
                        ) {
                            Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.size(4.dp, 44.dp).clip(RoundedCornerShape(2.dp)).background(accent))
                                Spacer(Modifier.width(10.dp))
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(task.name, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(
                                        "${agentDisplay(task.agent)} · ${task.scheduleSummary} · 均值 ${durationLabel(task.averageDurationMs)}",
                                        fontSize = 12.sp,
                                        color = colors.onSurfaceVariant,
                                    )
                                    task.lastRun?.let { lr ->
                                        val (lbl, clr) = statusBadge(lr.status)
                                        Text("$lbl：${lr.errorMessage ?: lr.summary ?: "已记录"}", fontSize = 11.sp, color = clr, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                }
                                Switch(
                                    checked = task.enabled,
                                    onCheckedChange = { next ->
                                        scope.launch {
                                            runCatching { AndroidScheduledTasksClient.setEnabled(client, token, task.id, next) }
                                                .onSuccess { refresh() }
                                                .onFailure { error = it.message }
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ScheduledTaskEditorView(
    existing: AndroidScheduledTask?,
    onCancel: () -> Unit,
    onSave: (JSONObject) -> Unit,
) {
    var name by remember { mutableStateOf(existing?.name ?: "") }
    var agent by remember { mutableStateOf(existing?.agent ?: "antigravity") }
    var scheduleKind by remember {
        mutableStateOf(
            when (existing?.scheduleKind) {
                "interval" -> "interval"
                "once" -> "once"
                else -> "cron"
            },
        )
    }
    var cron by remember { mutableStateOf(existing?.scheduleCron?.ifBlank { "0 9 * * *" } ?: "0 9 * * *") }
    var intervalText by remember { mutableStateOf((existing?.scheduleIntervalMinutes ?: 30).toString()) }
    var onceAt by remember {
        mutableStateOf(
            existing?.scheduleOnceAt ?: SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }.format(Date(System.currentTimeMillis() + 3_600_000L)),
        )
    }
    var sessionMode by remember { mutableStateOf(existing?.sessionMode ?: "new-archive") }
    var threadId by remember { mutableStateOf(existing?.threadId ?: "") }
    var completionMode by remember { mutableStateOf(existing?.completionMode ?: "auto") }
    var idleWarn by remember { mutableStateOf((existing?.idleWarnMinutes ?: 15).toString()) }
    var timeout by remember { mutableStateOf((existing?.timeoutMinutes ?: 60).toString()) }
    var prompt by remember { mutableStateOf(existing?.prompt ?: "") }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = onCancel) { Text("取消") }
            Text(if (existing == null) "新建定时任务" else "编辑定时任务", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
            Button(
                enabled = name.isNotBlank() && prompt.isNotBlank(),
                onClick = {
                    val tz = TimeZone.getDefault().id
                    val sched = JSONObject().put("kind", scheduleKind).put("timezone", tz)
                    when (scheduleKind) {
                        "interval" -> sched.put("intervalMinutes", (intervalText.toIntOrNull() ?: 30).coerceAtLeast(5))
                        "once" -> sched.put("onceAt", onceAt.trim())
                        else -> sched.put("cron", cron.trim())
                    }
                    val payload = JSONObject()
                        .put("name", name.trim())
                        .put("agent", agent)
                        .put("schedule", sched)
                        .put("sessionMode", sessionMode)
                        .put("completionMode", completionMode)
                        .put("idleWarnMinutes", (idleWarn.toIntOrNull() ?: 15).coerceAtLeast(1))
                        .put("timeoutMinutes", (timeout.toIntOrNull() ?: 60).coerceAtLeast(1))
                        .put("prompt", prompt.trim())
                    if (sessionMode == "reuse" && threadId.isNotBlank()) {
                        payload.put("threadId", threadId.trim())
                    }
                    onSave(payload)
                },
            ) { Text("保存") }
        }

        OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text("任务名称") }, singleLine = true, modifier = Modifier.fillMaxWidth())

        Text("执行 Agent", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("antigravity" to "Antigravity", "codex" to "Codex", "easywork" to "EasyWork").forEach { (k, label) ->
                FilterChip(selected = agent == k, onClick = { agent = k }, label = { Text(label, fontSize = 12.sp) })
            }
        }

        Text("触发周期（无需设置持续时长，按实测耗时自动推算）", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("cron" to "Cron", "interval" to "间隔", "once" to "单次").forEach { (k, label) ->
                FilterChip(selected = scheduleKind == k, onClick = { scheduleKind = k }, label = { Text(label, fontSize = 12.sp) })
            }
        }
        when (scheduleKind) {
            "interval" -> OutlinedTextField(value = intervalText, onValueChange = { intervalText = it }, label = { Text("间隔分钟数（≥5）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            "once" -> OutlinedTextField(value = onceAt, onValueChange = { onceAt = it }, label = { Text("单次执行时间（ISO-8601）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            else -> OutlinedTextField(value = cron, onValueChange = { cron = it }, label = { Text("Cron 表达式（分 时 日 月 周）") }, singleLine = true, modifier = Modifier.fillMaxWidth())
        }

        Text("会话策略与混合收口", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("new-archive" to "新建并归档", "new-keep" to "新建保留", "reuse" to "复用会话").forEach { (k, label) ->
                FilterChip(selected = sessionMode == k, onClick = { sessionMode = k }, label = { Text(label, fontSize = 12.sp) })
            }
        }
        if (sessionMode == "reuse") {
            OutlinedTextField(value = threadId, onValueChange = { threadId = it }, label = { Text("目标会话 ID") }, singleLine = true, modifier = Modifier.fillMaxWidth())
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            listOf("auto" to "混合自动（推荐）", "explicit" to "显式回执").forEach { (k, label) ->
                FilterChip(selected = completionMode == k, onClick = { completionMode = k }, label = { Text(label, fontSize = 12.sp) })
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(value = idleWarn, onValueChange = { idleWarn = it }, label = { Text("静默提醒(分)") }, singleLine = true, modifier = Modifier.weight(1f))
            OutlinedTextField(value = timeout, onValueChange = { timeout = it }, label = { Text("最大超时(分)") }, singleLine = true, modifier = Modifier.weight(1f))
        }

        OutlinedTextField(
            value = prompt,
            onValueChange = { prompt = it },
            label = { Text("提示词内容（支持 {date} {time} {hostName}）") },
            minLines = 4,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}
