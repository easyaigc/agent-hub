package com.agenthub.android

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

@Composable
internal fun RelaySettingsPage(session: MobileSession, close: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val clipboard = LocalClipboardManager.current
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val scope = rememberCoroutineScope()

    var selectedMode by remember { mutableStateOf(RelaySettingsStore.networkMode) }
    var relayUrl by remember { mutableStateOf(RelaySettingsStore.relayUrl) }
    var roomSecret by remember { mutableStateOf(RelaySettingsStore.currentRoomSecret()) }
    var accessToken by remember { mutableStateOf(RelaySettingsStore.currentAccessToken()) }
    var inviteInput by remember { mutableStateOf("") }
    var scanningInvite by remember { mutableStateOf(false) }
    var noticeMessage by remember { mutableStateOf<String?>(null) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var pairingTarget by remember { mutableStateOf<RelayHostPresence?>(null) }

    val derivedRoomIdPreview = remember(relayUrl, roomSecret) {
        runCatching {
            val origin = RelayCodec.canonicalRelayOrigin(relayUrl)
            RelayCrypto.deriveRoomKeys(roomSecret, origin).roomId
        }.getOrNull()
    }

    fun applyInvite(raw: String) {
        focus.clearFocus(); keyboard?.hide()
        try {
            val nextMode = if (selectedMode == RelayNetworkMode.DIRECT) RelayNetworkMode.HYBRID else selectedMode
            val invite = RelaySettingsStore.importInviteUri(raw, switchModeTo = nextMode)
            selectedMode = RelaySettingsStore.networkMode
            relayUrl = invite.relayUrl
            roomSecret = invite.roomSecret
            accessToken = invite.accessToken.orEmpty()
            inviteInput = ""
            errorMessage = null
            noticeMessage = "已导入中继房间配置并切换到「${selectedMode.title}」"
            scope.launch { RelaySettingsStore.refreshOnlinePeers() }
        } catch (err: Exception) {
            errorMessage = err.message ?: "导入邀请链接失败"
            noticeMessage = null
        }
    }

    fun saveConfig() {
        focus.clearFocus(); keyboard?.hide()
        try {
            RelaySettingsStore.save(selectedMode, relayUrl, roomSecret, accessToken)
            errorMessage = null
            noticeMessage = "已保存网络配置（${selectedMode.title}）"
            if (selectedMode != RelayNetworkMode.DIRECT) {
                scope.launch { RelaySettingsStore.refreshOnlinePeers() }
            }
        } catch (err: Exception) {
            errorMessage = err.message ?: "保存配置失败"
            noticeMessage = null
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .testTag("relay-settings-content"),
    ) {
        GroupTitle(productText("连接模式"))
        GroupCard {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                RelayNetworkMode.entries.forEach { mode ->
                    val active = selectedMode == mode
                    Box(
                        Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(8.dp))
                            .background(if (active) Color(0xFF007AFF) else colors.surfaceVariant)
                            .clickable { selectedMode = mode }
                            .padding(vertical = 10.dp)
                            .testTag("relay-mode-${mode.wireValue}"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            mode.title,
                            fontSize = 14.sp,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (active) Color.White else colors.onSurface,
                        )
                    }
                }
            }
            Text(
                selectedMode.subtitle,
                Modifier.padding(horizontal = 16.dp).padding(bottom = 12.dp),
                fontSize = 13.sp,
                color = colors.onSurfaceVariant,
            )
        }

        GroupTitle(productText("一键导入房间邀请"))
        GroupCard {
            NativeFormField(
                inviteInput,
                { inviteInput = it },
                "ahrelay://v1?relay=...",
                "relay-invite-input",
                true,
                KeyboardType.Uri,
            )
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TextButton(
                    onClick = {
                        val raw = clipboard.getText()?.text?.takeIf { it.isNotBlank() } ?: inviteInput
                        applyInvite(raw)
                    },
                    modifier = Modifier.testTag("relay-invite-paste"),
                ) { Text("粘贴并导入") }
                if (inviteInput.isNotBlank()) {
                    TextButton(
                        onClick = { applyInvite(inviteInput) },
                        modifier = Modifier.testTag("relay-invite-apply"),
                    ) { Text("导入输入链接") }
                }
                Spacer(Modifier.weight(1f))
                TextButton(
                    onClick = { scanningInvite = true },
                    modifier = Modifier.testTag("relay-invite-scan"),
                ) { Text("扫码导入") }
            }
            if (RelaySettingsStore.hasRoomSecret && RelaySettingsStore.relayUrl.isNotEmpty()) {
                HorizontalDivider(color = colors.onSurface.copy(alpha = 0.08f))
                TextButton(
                    onClick = {
                        try {
                            val uri = RelaySettingsStore.exportInviteUri()
                            clipboard.setText(AnnotatedString(uri))
                            noticeMessage = "已复制 ahrelay://v1 邀请链接（含房间口令，请仅分享给自己的设备）"
                            errorMessage = null
                        } catch (err: Exception) {
                            errorMessage = err.message ?: "导出邀请链接失败"
                        }
                    },
                    modifier = Modifier.fillMaxWidth().testTag("relay-invite-export"),
                ) { Text("复制房间邀请链接") }
            }
        }

        GroupTitle(productText("中继服务与隔离房间"))
        GroupCard {
            NativeFormField(relayUrl, { relayUrl = it }, "https://relay.example.com", "relay-url-field", true, KeyboardType.Uri)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) {
                    NativeFormField(roomSecret, { roomSecret = it }, "房间口令（至少 16 字节高熵随机串）", "relay-room-secret-field", true, KeyboardType.Password)
                }
                TextButton(
                    onClick = { roomSecret = RelayCodec.generateStrongRoomSecret() },
                    modifier = Modifier.padding(end = 8.dp).testTag("relay-generate-secret"),
                ) { Text("随机生成") }
            }
            NativeFormField(accessToken, { accessToken = it }, "网关访问令牌（可选）", "relay-access-token-field", true, KeyboardType.Password)
            if (derivedRoomIdPreview != null) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("派生房间 ID", Modifier.weight(1f), fontSize = 14.sp, color = colors.onSurfaceVariant)
                    Text(
                        derivedRoomIdPreview.take(16) + "…",
                        fontSize = 13.sp,
                        fontFamily = FontFamily.Monospace,
                        color = colors.onSurfaceVariant,
                    )
                }
            }
        }
        Text(
            "房间口令与访问令牌由 Android Keystore 加密保存，永不发送给中继网关；同一中继下不同房间端到端隔离。",
            Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
            fontSize = 12.sp,
            color = colors.onSurfaceVariant,
        )

        GroupCard {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(enabled = !RelaySettingsStore.testing) {
                        focus.clearFocus(); keyboard?.hide()
                        scope.launch {
                            try {
                                val (ms, peers) = RelaySettingsStore.testConnection(relayUrl, roomSecret, accessToken)
                                errorMessage = null
                                noticeMessage = "中继连通正常（$ms ms），房间在线电脑：${peers.size} 台"
                            } catch (err: Exception) {
                                errorMessage = err.message ?: "中继连接测试失败"
                                noticeMessage = null
                            }
                        }
                    }
                    .padding(horizontal = 16.dp, vertical = 14.dp)
                    .testTag("relay-test-button"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("测试中继连接", Modifier.weight(1f), fontSize = 16.sp, color = Color(0xFF007AFF))
                if (RelaySettingsStore.testing) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                } else {
                    RelaySettingsStore.lastTestLatencyMs?.let { ms ->
                        Text("$ms ms", fontSize = 14.sp, color = Color(0xFF34C759))
                    }
                }
            }
            HorizontalDivider(Modifier.padding(start = 16.dp), color = colors.onSurface.copy(alpha = 0.08f))
            TextButton(
                onClick = { saveConfig() },
                modifier = Modifier.fillMaxWidth().testTag("relay-save-button"),
            ) { Text("保存配置", fontSize = 16.sp) }
        }

        noticeMessage?.let { msg ->
            Text(
                msg,
                Modifier.padding(horizontal = 24.dp, vertical = 8.dp).testTag("relay-notice"),
                fontSize = 13.sp,
                color = Color(0xFF34C759),
            )
        }
        errorMessage?.let { msg ->
            Text(
                msg,
                Modifier.padding(horizontal = 24.dp, vertical = 8.dp).testTag("relay-error"),
                fontSize = 13.sp,
                color = colors.error,
            )
        }

        if (RelaySettingsStore.hasRoomSecret && RelaySettingsStore.relayUrl.isNotEmpty()) {
            GroupTitle("房间在线电脑")
            GroupCard {
                val peers = RelaySettingsStore.onlinePeers
                if (peers.isEmpty()) {
                    Text(
                        if (RelaySettingsStore.discovering) "正在刷新房间内在线电脑…" else "当前房间暂无在线电脑，请确认电脑端已开启中继模式并加入同一房间。",
                        Modifier.padding(16.dp),
                        fontSize = 14.sp,
                        color = colors.onSurfaceVariant,
                    )
                } else {
                    peers.forEachIndexed { idx, peer ->
                        val saved = session.clients.firstOrNull { !it.isDemo && it.id == peer.hostId }
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable {
                                    if (saved != null) {
                                        session.openCodexClient(saved)
                                        close()
                                    } else {
                                        pairingTarget = peer
                                    }
                                }
                                .padding(horizontal = 16.dp, vertical = 12.dp)
                                .testTag("relay-peer-${peer.hostId}"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(peer.displayName, fontSize = 16.sp, fontWeight = FontWeight.Medium)
                                Text(
                                    "SHA-256: ${peer.fingerprint.take(12)}… · ${if (saved != null) "已配对" else "点选核对并配对"}",
                                    fontSize = 12.sp,
                                    fontFamily = FontFamily.Monospace,
                                    color = colors.onSurfaceVariant,
                                )
                            }
                            Text(
                                "中继 E2EE",
                                Modifier
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Color(0xFF007AFF).copy(alpha = 0.14f))
                                    .padding(horizontal = 8.dp, vertical = 3.dp),
                                fontSize = 11.sp,
                                color = Color(0xFF007AFF),
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                        if (idx < peers.lastIndex) {
                            HorizontalDivider(Modifier.padding(start = 16.dp), color = colors.onSurface.copy(alpha = 0.08f))
                        }
                    }
                }
                HorizontalDivider(color = colors.onSurface.copy(alpha = 0.08f))
                TextButton(
                    onClick = { scope.launch { RelaySettingsStore.refreshOnlinePeers() } },
                    enabled = !RelaySettingsStore.discovering,
                    modifier = Modifier.fillMaxWidth().testTag("relay-refresh-peers"),
                ) { Text("刷新中继房间电脑") }
            }
        }
        Spacer(Modifier.height(28.dp))
    }

    if (scanningInvite) {
        NativeQRScanner("ahrelay://v1?", { scanningInvite = false }) { scanned ->
            scanningInvite = false
            inviteInput = scanned
            applyInvite(scanned)
        }
    }

    pairingTarget?.let { peer ->
        RelayHostPairingDialog(
            session = session,
            peer = peer,
            onDismiss = { pairingTarget = null },
            onPaired = {
                pairingTarget = null
                close()
            },
        )
    }
}

@Composable
internal fun RelayHostPairingDialog(
    session: MobileSession,
    peer: RelayHostPresence,
    onDismiss: () -> Unit,
    onPaired: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val colors = MaterialTheme.colorScheme
    var customName by remember { mutableStateOf("") }
    var hostKey by remember { mutableStateOf("") }
    var fingerprintConfirmed by remember { mutableStateOf(false) }
    var pairing by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!pairing) onDismiss() },
        title = { Text("经中继配对电脑") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("电脑名称：${peer.displayName}", fontSize = 14.sp, fontWeight = FontWeight.Medium)
                Text("Host ID：${peer.hostId}", fontSize = 12.sp, fontFamily = FontFamily.Monospace, color = colors.onSurfaceVariant)
                Text("叶证书 DER SHA-256 指纹：", fontSize = 12.sp, color = colors.onSurfaceVariant)
                Text(
                    peer.fingerprint.lowercase(),
                    Modifier.testTag("relay-pair-fingerprint"),
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                )
                errorMessage?.let { err ->
                    Text(err, Modifier.testTag("relay-pair-error"), fontSize = 13.sp, color = colors.error)
                }
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable(enabled = !pairing) { fingerprintConfirmed = !fingerprintConfirmed }
                        .testTag("relay-pair-oob-toggle"),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(
                        checked = fingerprintConfirmed,
                        onCheckedChange = { if (!pairing) fingerprintConfirmed = it },
                    )
                    Text("我已在电脑端独立核对以上证书指纹一致", fontSize = 13.sp)
                }
                OutlinedTextField(
                    value = customName,
                    onValueChange = { customName = it },
                    label = { Text("自定义名称（可选）") },
                    singleLine = true,
                    enabled = !pairing,
                    modifier = Modifier.fillMaxWidth().testTag("relay-pair-name"),
                )
                OutlinedTextField(
                    value = hostKey,
                    onValueChange = { hostKey = it },
                    label = { Text("授权码或 Host Key") },
                    singleLine = true,
                    enabled = !pairing,
                    modifier = Modifier.fillMaxWidth().testTag("relay-pair-key"),
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    pairing = true
                    errorMessage = null
                    scope.launch {
                        try {
                            session.connectCodexRelay(
                                presence = peer,
                                hostKey = hostKey,
                                confirmedFingerprint = if (fingerprintConfirmed) peer.fingerprint else "",
                                customName = customName,
                            )
                            onPaired()
                        } catch (err: Exception) {
                            android.util.Log.e("RelayPair", "connectCodexRelay failed", err)
                            val top = err.stackTrace.firstOrNull()?.let { " (${it.fileName}:${it.lineNumber})" }.orEmpty()
                            errorMessage = (err.message ?: "中继配对失败") + if (err.message == "Check failed.") top else ""
                        } finally {
                            pairing = false
                        }
                    }
                },
                enabled = !pairing && fingerprintConfirmed && hostKey.isNotBlank(),
                modifier = Modifier.testTag("relay-pair-submit"),
            ) {
                Text(if (pairing) "正在配对…" else "确认指纹并配对")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !pairing) { Text("取消") }
        },
    )
}

@Composable
internal fun RelayRoomDiscoverySection(session: MobileSession, onPaired: () -> Unit) {
    val scope = rememberCoroutineScope()
    val colors = MaterialTheme.colorScheme
    var pairingTarget by remember { mutableStateOf<RelayHostPresence?>(null) }

    if (RelaySettingsStore.networkMode != RelayNetworkMode.DIRECT &&
        RelaySettingsStore.hasRoomSecret &&
        RelaySettingsStore.relayUrl.isNotEmpty()) {
        LaunchedEffect(RelaySettingsStore.configRevision) {
            RelaySettingsStore.refreshOnlinePeers()
        }
        GroupTitle("中继房间电脑（${RelaySettingsStore.networkMode.title}）")
        GroupCard {
            val peers = RelaySettingsStore.onlinePeers
            if (peers.isEmpty()) {
                Text(
                    if (RelaySettingsStore.discovering) "正在查找中继房间内的电脑…" else "中继房间暂无在线电脑",
                    Modifier.padding(16.dp),
                    fontSize = 14.sp,
                    color = colors.onSurfaceVariant,
                )
            } else {
                peers.forEach { peer ->
                    val saved = session.clients.firstOrNull { !it.isDemo && it.id == peer.hostId }
                    DiscoveredComputerRow(
                        name = peer.displayName,
                        detail = "中继房间 · ${peer.fingerprint.take(8)} · ${if (saved != null) "已配对" else "点选配对"}",
                        tag = "discovery-relay-peer-${peer.hostId}",
                        connected = saved?.online == true,
                        enabled = true,
                    ) {
                        if (saved != null) {
                            session.openCodexClient(saved)
                            onPaired()
                        } else {
                            pairingTarget = peer
                        }
                    }
                }
            }
            TextButton(
                onClick = { scope.launch { RelaySettingsStore.refreshOnlinePeers() } },
                enabled = !RelaySettingsStore.discovering,
                modifier = Modifier.fillMaxWidth().testTag("discovery-refresh-relay"),
            ) { Text("刷新中继房间") }
        }

        pairingTarget?.let { peer ->
            RelayHostPairingDialog(
                session = session,
                peer = peer,
                onDismiss = { pairingTarget = null },
                onPaired = {
                    pairingTarget = null
                    onPaired()
                },
            )
        }
    }
}
