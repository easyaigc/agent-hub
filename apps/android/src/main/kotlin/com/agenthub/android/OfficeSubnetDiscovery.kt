package com.agenthub.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.agenthub.core.CodexDiscoveryContract
import com.agenthub.core.TargetScope
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URI
import java.util.UUID

data class HostDiscoveryNetwork(val address: String, val cidr: String) {
    val scope: OfficeDiscoveryScope?
        get() = OfficeDiscoveryScope.parseOrNull(cidr)?.takeIf { it.contains(address) }
}

/**
 * Strict RFC1918 IPv4 subnet scope with O(1) lazy indexing and containment deduplication.
 * Mirrors iOS OfficeDiscoveryScope exactly.
 */
class OfficeDiscoveryScope private constructor(
    val cidr: String,
    val networkAddress: Long,
    val networkCount: Long,
    val firstAddress: Long,
    val addressCount: Int,
) {
    fun addressAt(index: Int): String {
        require(index in 0 until addressCount) { "Index $index out of range 0..<$addressCount" }
        return formatIpv4(firstAddress + index.toLong())
    }

    fun contains(other: OfficeDiscoveryScope): Boolean =
        networkAddress <= other.networkAddress &&
            networkAddress + networkCount >= other.networkAddress + other.networkCount

    fun contains(address: String): Boolean {
        val host = parseOrNull("$address/32") ?: return false
        return host.networkAddress >= firstAddress && host.networkAddress < firstAddress + addressCount.toLong()
    }

    override fun equals(other: Any?): Boolean =
        other is OfficeDiscoveryScope && cidr == other.cidr

    override fun hashCode(): Int = cidr.hashCode()
    override fun toString(): String = cidr

    companion object {
        private val privateBlocks = listOf(
            0x0a000000L to 0x0affffffL, // 10.0.0.0/8
            0xac100000L to 0xac1fffffL, // 172.16.0.0/12
            0xc0a80000L to 0xc0a8ffffL, // 192.168.0.0/16
        )

        fun parseOrNull(raw: String): OfficeDiscoveryScope? {
            val parts = raw.trim().split('/')
            if (parts.size != 2) return null
            val prefix = parts[1].toIntOrNull() ?: return null
            if (prefix !in 8..32 || prefix.toString() != parts[1]) return null
            val address = parseIpv4(parts[0]) ?: return null
            val count = 1L shl (32 - prefix)
            if (address % count != 0L) return null
            val last = address + count - 1L
            if (privateBlocks.none { (lo, hi) -> address >= lo && last <= hi }) return null
            val canonical = "${formatIpv4(address)}/$prefix"
            val first = address + if (prefix < 31) 1L else 0L
            val usable = (count - if (prefix < 31) 2L else 0L).toInt()
            if (usable <= 0) return null
            return OfficeDiscoveryScope(canonical, address, count, first, usable)
        }

        fun fromInterfacePrefix(address: String, prefixLength: Int): OfficeDiscoveryScope? {
            if (prefixLength !in 8..32) return null
            val ip = parseIpv4(address) ?: return null
            val mask = if (prefixLength == 0) 0L else (0xffffffffL shl (32 - prefixLength)) and 0xffffffffL
            val network = ip and mask
            val scope = parseOrNull("${formatIpv4(network)}/$prefixLength") ?: return null
            return scope.takeIf { it.contains(address) }
        }

        fun fromInterfaceMask(address: String, netmask: String): OfficeDiscoveryScope? {
            val mask = parseIpv4(netmask) ?: return null
            val hostBits = 0xffffffffL - mask
            if ((hostBits and (hostBits + 1L)) != 0L) return null
            val prefix = 32 - java.lang.Long.bitCount(hostBits)
            return fromInterfacePrefix(address, prefix)
        }

        fun unique(scopes: List<OfficeDiscoveryScope>): List<OfficeDiscoveryScope> {
            val sorted = scopes.sortedWith(
                compareByDescending<OfficeDiscoveryScope> { it.networkCount }
                    .thenBy { it.networkAddress },
            )
            val result = mutableListOf<OfficeDiscoveryScope>()
            for (scope in sorted) {
                if (result.none { it.contains(scope) }) {
                    result.add(scope)
                }
            }
            return result.sortedBy { it.networkAddress }
        }

        private fun parseIpv4(text: String): Long? {
            val octets = text.split('.')
            if (octets.size != 4) return null
            var value = 0L
            for (part in octets) {
                val num = part.toIntOrNull() ?: return null
                if (num !in 0..255 || num.toString() != part) return null
                value = (value shl 8) or num.toLong()
            }
            return value
        }

        private fun formatIpv4(value: Long): String =
            "${(value ushr 24) and 255}.${(value ushr 16) and 255}.${(value ushr 8) and 255}.${value and 255}"
    }
}

/**
 * Decodes GET /v1/discovery/networks?hostId=<saved-host> against the shared discoveryNetworks contract.
 * Optional metadata failures never revoke existing connections or clear saved learned networks.
 */
internal object AuthenticatedHostDiscoveryNetworks {
    fun decode(wire: String, expectedTarget: TargetScope?): List<HostDiscoveryNetwork> {
        require(expectedTarget != null) { "缺少电脑运行目标" }
        require(CodexDiscoveryContract.validateNamed(wire, "discoveryNetworks") == null) {
            "电脑发现网络清单格式无效"
        }
        val json = JSONObject(wire)
        require(json.optInt("version", -1) == 1) { "电脑发现网络清单版本不受支持" }
        val target = HostReadCodec.target(json.optJSONObject("target"))
        require(target != null && sameScope(target, expectedTarget)) { "电脑发现网络清单目标不匹配" }
        val raw = json.getJSONArray("networks")
        val networks = mutableListOf<HostDiscoveryNetwork>()
        for (i in 0 until raw.length()) {
            val item = raw.getJSONObject(i)
            val network = HostDiscoveryNetwork(item.getString("address"), item.getString("cidr"))
            require(network.scope != null) { "电脑发现网络范围无效" }
            networks.add(network)
        }
        return networks
    }

    fun encodeArray(networks: List<HostDiscoveryNetwork>): JSONArray =
        JSONArray(networks.map { JSONObject().put("address", it.address).put("cidr", it.cidr) })

    fun decodeArray(array: JSONArray?): List<HostDiscoveryNetwork> {
        if (array == null) return emptyList()
        val out = mutableListOf<HostDiscoveryNetwork>()
        for (i in 0 until array.length()) {
            val item = array.optJSONObject(i) ?: continue
            val address = item.optString("address")
            val cidr = item.optString("cidr")
            val candidate = HostDiscoveryNetwork(address, cidr)
            if (candidate.scope != null) out.add(candidate)
        }
        return out
    }
}

internal object LocalDiscoveryNetworks {
    private val excludedInterfacePrefixes = listOf(
        "lo", "tun", "utun", "rmnet", "ccmni", "pdp", "wg", "tailscale",
        "dummy", "docker", "virbr", "veth", "vmnet", "vboxnet", "awdl", "p2p",
    )

    fun read(context: Context): List<HostDiscoveryNetwork> {
        val fromConnectivity = runCatching { readFromConnectivityManager(context) }.getOrNull()
        if (!fromConnectivity.isNullOrEmpty()) return fromConnectivity
        return runCatching { readFromNetworkInterfaces() }.getOrDefault(emptyList())
    }

    @Suppress("DEPRECATION")
    private fun readFromConnectivityManager(context: Context): List<HostDiscoveryNetwork> {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return emptyList()
        val out = mutableListOf<HostDiscoveryNetwork>()
        for (network in cm.allNetworks) {
            val caps = cm.getNetworkCapabilities(network) ?: continue
            val isLan = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
            val isExcluded = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
            if (!isLan || isExcluded) continue
            val props = cm.getLinkProperties(network) ?: continue
            for (linkAddr in props.linkAddresses) {
                val addr = linkAddr.address as? Inet4Address ?: continue
                if (addr.isLoopbackAddress || addr.isLinkLocalAddress) continue
                val hostAddr = addr.hostAddress ?: continue
                val scope = OfficeDiscoveryScope.fromInterfacePrefix(hostAddr, linkAddr.prefixLength) ?: continue
                out.add(HostDiscoveryNetwork(hostAddr, scope.cidr))
            }
        }
        return out.distinct()
    }

    private fun readFromNetworkInterfaces(): List<HostDiscoveryNetwork> {
        val out = mutableListOf<HostDiscoveryNetwork>()
        val interfaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
        while (interfaces.hasMoreElements()) {
            val nif = interfaces.nextElement()
            val name = nif.name?.lowercase().orEmpty()
            if (!nif.isUp || nif.isLoopback || nif.isPointToPoint || nif.isVirtual) continue
            if (excludedInterfacePrefixes.any { name.startsWith(it) }) continue
            for (ia in nif.interfaceAddresses) {
                val addr = ia.address as? Inet4Address ?: continue
                if (addr.isLoopbackAddress || addr.isLinkLocalAddress) continue
                val hostAddr = addr.hostAddress ?: continue
                val scope = OfficeDiscoveryScope.fromInterfacePrefix(hostAddr, ia.networkPrefixLength.toInt()) ?: continue
                out.add(HostDiscoveryNetwork(hostAddr, scope.cidr))
            }
        }
        return out.distinct()
    }

    /**
     * Legacy fallback when an older Host lacks /v1/discovery/networks:
     * only learns the subnet if the verified endpoint IPv4 matches an active local LAN interface.
     */
    fun inferForVerifiedLanEndpoint(
        endpoint: String,
        localNetworks: List<HostDiscoveryNetwork>,
    ): List<HostDiscoveryNetwork>? {
        val host = runCatching { URI(endpoint).host?.removeSurrounding("[", "]") }.getOrNull() ?: return null
        val matched = localNetworks.firstOrNull { it.scope?.contains(host) == true } ?: return null
        return listOf(HostDiscoveryNetwork(host, matched.cidr))
    }
}

internal data class OfficeDiscoveredEasyWorkHost(
    val id: String,
    val name: String,
    val endpoint: String,
    val deviceId: String,
    val knownClientId: String?,
)

/**
 * Automatic trusted-subnet discovery shared by Codex and EasyWork.
 * Sends zero credentials, claims, bindings, or commands during scanning.
 */
internal class OfficeHostDiscovery(
    private val localNetworksProvider: () -> List<HostDiscoveryNetwork>,
    private val probeCodex: suspend (String) -> CodexDescriptor? = { endpoint ->
        runCatching { CodexDiscoveryAPI.discover(endpoint) }.getOrNull()
    },
    private val probeEasyWork: suspend (String) -> EasyWorkHostDescriptor? = { endpoint ->
        runCatching { EasyWorkPairing.readHost(endpoint) }.getOrNull()
    },
) {
    var scopes by mutableStateOf<List<OfficeDiscoveryScope>>(emptyList())
        private set
    var codexHosts by mutableStateOf<List<DiscoveredCodexHost>>(emptyList())
        private set
    var easyworkHosts by mutableStateOf<List<OfficeDiscoveredEasyWorkHost>>(emptyList())
        private set
    var searching by mutableStateOf(false)
        private set
    var completed by mutableIntStateOf(0)
        private set
    var total by mutableIntStateOf(0)
        private set

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var scanJob: Job? = null
    private var generation = UUID.randomUUID().toString()
    private var active = false
    private var stoppedByUser = false

    fun availableScopes(clients: List<MobileClient>): List<OfficeDiscoveryScope> {
        val learned = clients.filter { !it.isDemo }.flatMap { it.codexDirect?.discoveryNetworks.orEmpty() }
        val local = localNetworksProvider()
        return OfficeDiscoveryScope.unique((local + learned).mapNotNull { it.scope })
    }

    fun activate(session: MobileSession) {
        if (active) return
        active = true
        start(session)
    }

    fun deactivate() {
        active = false
        stop()
    }

    fun updateScopes(session: MobileSession) {
        if (!active || stoppedByUser) return
        val next = availableScopes(session.clients.toList())
        if (next != scopes) {
            start(session)
        }
    }

    fun stop() {
        generation = UUID.randomUUID().toString()
        scanJob?.cancel()
        scanJob = null
        searching = false
        stoppedByUser = true
    }

    private fun reset() {
        stop()
        codexHosts = emptyList()
        easyworkHosts = emptyList()
        completed = 0
        total = 0
    }

    fun start(session: MobileSession) {
        val clientsSnapshot = session.clients.toList()
        val next = availableScopes(clientsSnapshot)
        if (searching && next == scopes) return
        reset()
        scopes = next
        stoppedByUser = false
        if (next.isEmpty()) return

        val epoch = generation
        searching = true
        total = next.sumOf { it.addressCount * 2 }

        val seenPriority = LinkedHashSet<String>()
        val priority = clientsSnapshot
            .filter { !it.isDemo }
            .flatMap { it.codexDirect?.discoveryNetworks.orEmpty() }
            .map { it.address }
            .filter { addr -> next.any { it.contains(addr) } && seenPriority.add(addr) }

        scanJob = scope.launch {
            try {
                runScan(next, priority, session, epoch)
            } finally {
                if (generation == epoch) {
                    searching = false
                    scanJob = null
                }
            }
        }
    }

    private suspend fun runScan(
        capturedScopes: List<OfficeDiscoveryScope>,
        priority: List<String>,
        session: MobileSession,
        epoch: String,
    ) = coroutineScope {
        val semaphore = Semaphore(4)
        val indices = IntArray(capturedScopes.size)
        var nextSlot = 0
        var priorityIndex = 0
        val prioritized = priority.toSet()

        data class Probe(val endpoint: String, val isCodex: Boolean)
        data class Outcome(
            val probe: Probe,
            val codex: CodexDescriptor? = null,
            val easywork: EasyWorkHostDescriptor? = null,
        )

        val results = Channel<Outcome>(4)
        val workers = mutableListOf<Job>()
        var pending = 0

        fun nextProbe(): Probe? {
            if (priorityIndex < priority.size * 2) {
                val address = priority[priorityIndex / 2]
                val isCodex = priorityIndex % 2 == 0
                priorityIndex++
                return Probe("https://$address:${if (isCodex) 8796 else 4319}", isCodex)
            }
            for (slot in capturedScopes.indices) {
                while (indices[slot] < capturedScopes[slot].addressCount * 2 &&
                    capturedScopes[slot].addressAt(indices[slot] / 2) in prioritized
                ) {
                    indices[slot]++
                }
            }
            val slot = (0 until capturedScopes.size)
                .map { (nextSlot + it) % capturedScopes.size }
                .firstOrNull { indices[it] < capturedScopes[it].addressCount * 2 }
                ?: return null
            val idx = indices[slot]
            indices[slot] = idx + 1
            nextSlot = (slot + 1) % capturedScopes.size
            val address = capturedScopes[slot].addressAt(idx / 2)
            val isCodex = idx % 2 == 0
            return Probe("https://$address:${if (isCodex) 8796 else 4319}", isCodex)
        }

        fun enqueue() {
            if (generation != epoch) return
            val probe = nextProbe() ?: return
            pending++
            workers += launch(Dispatchers.IO) {
                val outcome = semaphore.withPermit {
                    if (generation != epoch || !isActive) {
                        Outcome(probe)
                    } else if (probe.isCodex) {
                        Outcome(probe, codex = runCatching { withTimeout(2_000L) { probeCodex(probe.endpoint) } }.getOrNull())
                    } else {
                        Outcome(probe, easywork = runCatching { withTimeout(2_000L) { probeEasyWork(probe.endpoint) } }.getOrNull())
                    }
                }
                results.trySend(outcome)
            }
        }

        try {
            repeat(4) { enqueue() }
            while (pending > 0) {
                val outcome = results.receive()
                pending--
                if (generation != epoch || !isActive) return@coroutineScope
                completed++
                outcome.codex?.let { host ->
                    val saved = session.clients.firstOrNull { it.id == host.target.hostId }
                    val validSaved = saved == null || (
                        sameScope(saved.scope, host.target) &&
                            (saved.codexDirect == null || saved.codexDirect.fingerprint.equals(host.fingerprint, ignoreCase = true))
                        )
                    if (validSaved) {
                        if (saved != null && !saved.online) {
                            session.updateCodexRoute(saved, outcome.probe.endpoint, host)
                        }
                        if (codexHosts.none { it.id == host.target.hostId }) {
                            codexHosts = codexHosts + DiscoveredCodexHost(
                                id = host.target.hostId,
                                name = host.name,
                                endpoint = outcome.probe.endpoint,
                                known = saved != null,
                                reachable = true,
                                networkKind = "lan",
                                target = host.target,
                                fingerprint = host.fingerprint.lowercase(),
                                advertisesAntigravity = host.advertisesAntigravity,
                            )
                        }
                    }
                }
                outcome.easywork?.let { host ->
                    val saved = session.clients.firstOrNull { client ->
                        val conn = client.agentConnection ?: return@firstOrNull false
                        sameScope(conn.target, host.target.scope()) &&
                            conn.candidates.any { it.peerFingerprint.equals(host.fingerprint, ignoreCase = true) }
                    }
                    session.easyWorkDiscovery?.offerVPN(
                        listOf(
                            DiscoveredEasyWorkHost(
                                id = saved?.id ?: host.target.desktopDeviceId,
                                name = saved?.name ?: host.displayName,
                                endpoint = outcome.probe.endpoint,
                                deviceId = host.target.desktopDeviceId,
                                known = saved != null,
                                networkKind = "lan",
                                requiresPairing = saved == null,
                            ),
                        ),
                    )
                    if (easyworkHosts.none { it.deviceId == host.target.desktopDeviceId && it.endpoint == outcome.probe.endpoint }) {
                        easyworkHosts = easyworkHosts + OfficeDiscoveredEasyWorkHost(
                            id = "office-${host.target.desktopDeviceId}",
                            name = saved?.name ?: host.displayName,
                            endpoint = outcome.probe.endpoint,
                            deviceId = host.target.desktopDeviceId,
                            knownClientId = saved?.id,
                        )
                    }
                }
                enqueue()
            }
        } finally {
            workers.forEach { it.cancel() }
            results.close()
        }
    }
}

@Composable
internal fun OfficeDiscoverySection(
    session: MobileSession,
    discovery: OfficeHostDiscovery? = null,
    onSelectCodex: ((DiscoveredCodexHost) -> Unit)? = null,
    onSelectEasyWork: ((OfficeDiscoveredEasyWorkHost) -> Unit)? = null,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val colors = MaterialTheme.colorScheme
    val controller = discovery ?: remember(context) {
        OfficeHostDiscovery(localNetworksProvider = { LocalDiscoveryNetworks.read(context) })
    }

    val learnedSignature = session.clients.map { it.id to it.codexDirect?.discoveryNetworks.orEmpty() }
    LaunchedEffect(learnedSignature) {
        controller.updateScopes(session)
    }
    DisposableEffect(lifecycleOwner, controller, session) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> controller.activate(session)
                Lifecycle.Event.ON_PAUSE, Lifecycle.Event.ON_STOP -> controller.deactivate()
                else -> Unit
            }
        }
        if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            controller.activate(session)
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            controller.deactivate()
        }
    }

    GroupTitle(productText("自动查找网络中的电脑"))
    GroupCard {
        if (controller.scopes.isNotEmpty()) {
            if (controller.searching) {
                Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    LinearProgressIndicator(
                        progress = { controller.completed.toFloat() / controller.total.coerceAtLeast(1).toFloat() },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        "${productText("正在查找办公室电脑…")} ${controller.completed}/${controller.total}",
                        fontSize = 13.sp,
                        color = colors.onSurfaceVariant,
                        modifier = Modifier.testTag("office-discovery-progress"),
                    )
                }
                TextButton(
                    onClick = { controller.stop() },
                    modifier = Modifier.fillMaxWidth().testTag("office-discovery-stop"),
                ) {
                    Text(productText("停止查找"))
                }
            } else if (controller.total > 0) {
                val statusText = if (controller.completed < controller.total) {
                    "${productText("已停止")} ${controller.completed}/${controller.total}"
                } else {
                    productText("本轮查找已结束；未找到时请检查手机 VPN、子网路由及电脑 Host。")
                }
                Text(
                    statusText,
                    Modifier.padding(16.dp).testTag("office-discovery-progress"),
                    fontSize = 13.sp,
                    color = colors.onSurfaceVariant,
                )
            }
        } else {
            Text(
                productText("尚未取得可查找的网络。请先通过已有连接连上一次电脑，自动学习网络；电脑与手机连接程序需支持此功能。"),
                Modifier.padding(16.dp).testTag("office-discovery-awaiting-network"),
                fontSize = 13.sp,
                color = colors.onSurfaceVariant,
            )
        }

        controller.codexHosts.forEach { host ->
            DiscoveredComputerRow(
                host.name,
                "${productText("办公室网络")} · ${host.endpoint}",
                "office-codex-${host.id}",
                false,
                onSelectCodex != null,
            ) { onSelectCodex?.invoke(host) }
        }
        controller.easyworkHosts.forEach { host ->
            DiscoveredComputerRow(
                "${host.name} · EasyWork",
                "${productText("办公室网络")} · ${host.endpoint}",
                "office-easywork-${host.deviceId}",
                false,
                onSelectEasyWork != null,
            ) { onSelectEasyWork?.invoke(host) }
        }

        if (!controller.searching) {
            TextButton(
                onClick = { controller.start(session) },
                modifier = Modifier.fillMaxWidth().testTag("office-discovery-retry"),
            ) {
                Text(productText("重新查找"))
            }
        }
    }
    Text(
        productText("网络范围由当前局域网和已授权电脑自动提供，无需填写地址。查找可随时停止，已有记录和授权不会改变。"),
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
        fontSize = 13.sp,
        color = colors.onSurfaceVariant,
    )
}
