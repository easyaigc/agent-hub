import SwiftUI

enum ClientCardKind: String {
    case codex, easywork, antigravity, demo

    init(client: Client) {
        if client.isDemo { self = .demo }
        else { self = client.agentConnection?.target.agentId == "easywork" ? .easywork : .codex }
    }

    var title: String {
        switch self {
        case .codex: "Codex"
        case .easywork: "EasyWork"
        case .antigravity: "Antigravity"
        case .demo: L10n.tr("示例")
        }
    }

    var brandImage: String? {
        switch self {
        case .codex: "ClientBrandCodex"
        case .easywork: "ClientBrandEasyWork"
        case .antigravity: "ClientBrandAntigravity"
        case .demo: nil
        }
    }
}

struct ClientCardLabel<Details: View>: View {
    let kind: ClientCardKind
    let name: String
    @ViewBuilder let details: () -> Details

    var body: some View {
        HStack(spacing: 9) {
            Group {
                if let brandImage = kind.brandImage {
                    Image(brandImage)
                        .resizable()
                        .scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 7))
                } else {
                    Image(systemName: "play.rectangle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Palette.secondary)
                }
            }.frame(width: 30, height: 30).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(name).font(.subheadline.weight(.semibold))
                    Text(kind.title).font(.caption2).foregroundStyle(Palette.secondary)
                        .fixedSize(horizontal: true, vertical: false)
                }
                details()
                    .font(.caption2)
                    .foregroundStyle(Palette.secondary)
            }.lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
        }.frame(minHeight: 44).padding(.vertical, 1).contentShape(Rectangle())
    }
}

struct ClientPickerView: View {
    @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    @ObservedObject var store: SessionStore
    @ObservedObject private var notifications = TaskNotificationController.shared
    @State private var editingClient: Client?
    @State private var usageClient: Client?

    private struct Entry: Identifiable {
        let client: Client
        let kind: ClientCardKind
        var ownsConnection = true
        var id: String { kind.rawValue + ":" + client.id }
    }

    private var entries: [Entry] {
        let clients = store.saved.clients
        return clients.filter { !$0.isAntigravityOnly }.map { Entry(client: $0, kind: ClientCardKind(client: $0)) }
            + clients.filter { $0.isAntigravityOnly || store.supportsAntigravity($0) }.map {
                Entry(client: $0, kind: .antigravity, ownsConnection: $0.isAntigravityOnly)
            }
    }

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 15)) { context in
                List {
                    ForEach(entries) { entry in
                        if entry.kind == .antigravity {
                            antigravityRow(entry, now: context.date)
                        } else {
                            clientRow(entry, now: context.date)
                        }
                    }
                    Button {
                        store.sheet = .addClient
                    } label: {
                        Label(L10n.tr("添加客户端"), systemImage: "plus")
                    }.accessibilityIdentifier("add-client")
                }
            }.navigationTitle(L10n.tr("客户端")).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(L10n.tr("完成")) { store.sheet = nil }
                    }
                }
        }.presentationDetents([.medium, .large])
            .sheet(item: $editingClient) { client in
                AddClientView(store: store, clientToEdit: client)
            }
            .sheet(item: $usageClient) { client in
                UsageDetailsView(client: client, target: store.mobileReadingTarget(client),
                                 active: store.allowsPassiveClientRead(client))
            }
    }

    private func clientRow(_ entry: Entry, now: Date) -> some View {
        let client = entry.client
        let agentId = client.agentConnection?.target.agentId ?? "codex"
        let target = store.mobileReadingTarget(client, agentId: agentId)
        let expired = client.isAuthorizationExpired(at: now)
        let selected = client.id == store.client?.id && !store.isAntigravityActive
        let status = store.connectionLabel(for: client)
        let running = store.runningConversationCount(for: client, agentId: agentId)
        let unread = store.unreadCount(for: client, snapshot: notifications.unreadSnapshot, agentId: agentId)
        return HStack(spacing: 8) {
            Button {
                store.selectClient(client.id, agentId: agentId)
            } label: {
                ClientCardLabel(kind: entry.kind, name: client.displayName) {
                    HStack(spacing: 5) {
                        Text(status).foregroundStyle(expired ? Color.red : Palette.secondary)
                        clientCounts(client, running: running?.formatted() ?? "—", unread: unread)
                    }.minimumScaleFactor(0.8)
                    HStack(spacing: 6) {
                        if let expirySummary = client.authorizationExpirySummary(now: now) {
                            clientAuthorizationBadge(client, summary: expirySummary, now: now)
                                .layoutPriority(1)
                        }
                        ClientUsageSummary(client: client, target: target, active: store.allowsPassiveClientRead(client))
                    }
                }
            }.buttonStyle(.plain).foregroundStyle(Color.primary)
                .accessibilityIdentifier("client-\(client.id)")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityValue(L10n.tr("\(unread)个未读对话，\(status)，\(running.map { L10n.tr("\($0)个会话进行中") } ?? L10n.tr("进行中数量未知"))"))
                .contextMenu {
                    Button(L10n.tr("当前客户端额度"), systemImage: "gauge.with.dots.needle.33percent") {
                        usageClient = client
                    }
                }
            if selected {
                Image(systemName: "checkmark").font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor).accessibilityHidden(true)
            }
            connectionActions(client, expired: expired)
        }.swipeActions(edge: .leading, allowsFullSwipe: false) {
            if !client.isDemo {
                Button {
                    store.clearMobileUnread(for: client, target: target)
                } label: {
                    Label(L10n.tr("清理未读"), systemImage: "checkmark.message")
                }.tint(.blue).accessibilityIdentifier("clear-client-unread-\(client.id)")
            }
        }.swipeActions {
            Button(L10n.tr("移除连接"), role: .destructive) { store.removeClient(client.id) }
        }
    }

    private func antigravityRow(_ entry: Entry, now: Date) -> some View {
        let client = entry.client
        let selected = client.id == store.client?.id && store.isAntigravityActive
        let expired = client.isAuthorizationExpired(at: now)
        let status = store.connectionLabel(for: client)
        let running = store.runningConversationCount(for: client, agentId: "antigravity")
        return HStack(spacing: 8) {
            Button {
                store.openAntigravityClient(client.id)
            } label: {
                ClientCardLabel(kind: .antigravity, name: client.displayName) {
                    HStack(spacing: 5) {
                        Text(status).foregroundStyle(expired ? Color.red : Palette.secondary)
                        if let running {
                            Text("·")
                            Text(L10n.tr("进行中 \(running.formatted())")).monospacedDigit()
                        }
                    }.minimumScaleFactor(0.8)
                    if let summary = client.authorizationExpirySummary(now: now) {
                        clientAuthorizationBadge(client, summary: summary, now: now)
                    }
                }
            }.buttonStyle(.plain).foregroundStyle(Color.primary)
                .accessibilityIdentifier("client-antigravity-\(client.id)")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .disabled(!store.supportsAntigravity(client) || expired)
            if selected {
                Image(systemName: "checkmark").font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor).accessibilityHidden(true)
            }
            if entry.ownsConnection {
                connectionActions(client, expired: expired)
            }
        }.swipeActions {
            if entry.ownsConnection {
                Button(L10n.tr("移除连接"), role: .destructive) { store.removeClient(client.id) }
            }
        }
    }

    @ViewBuilder private func connectionActions(_ client: Client, expired: Bool) -> some View {
        if !client.isDemo {
            if expired {
                Button {
                    editingClient = client
                } label: {
                    Image(systemName: "key").foregroundStyle(.orange).frame(minHeight: 44)
                }.buttonStyle(.borderless)
                    .accessibilityLabel(L10n.tr("重新授权\(client.displayName)"))
                    .accessibilityIdentifier("reauthorize-client-\(client.id)")
            }
            Button {
                editingClient = client
            } label: {
                Image(systemName: "pencil").frame(minHeight: 44)
            }.buttonStyle(.borderless)
                .accessibilityLabel(L10n.tr("编辑\(client.displayName)"))
                .accessibilityIdentifier("edit-client-\(client.id)")
        }
    }

    private func clientAuthorizationBadge(_ client: Client, summary: String, now: Date) -> some View {
        let expired = client.isAuthorizationExpired(at: now)
        let expiringSoon = !expired && client.authorization?.isExpiringSoon(at: now) == true
        let temporary = client.authorization?.isTemporary == true || expired
        let color: Color = expired ? .red : (expiringSoon ? .orange : (temporary ? .blue : Palette.secondary))
        let symbol = expired ? "exclamationmark.triangle.fill" : (expiringSoon ? "clock.badge.exclamationmark" : (temporary ? "clock" : "checkmark.shield"))
        return Label(summary, systemImage: symbol)
            .fontWeight(expired || expiringSoon ? .semibold : .regular)
            .foregroundStyle(color)
            .accessibilityIdentifier("client-auth-expiry-\(client.id)")
    }

    private func clientCounts(_ client: Client, running: String, unread: Int) -> some View {
        HStack(spacing: 5) {
            Text("·")
            Text(L10n.tr("进行中 \(running)"))
                .monospacedDigit()
                .accessibilityIdentifier("client-running-\(client.id)")
            Text("·")
            Text(L10n.tr("未读 \(unread.formatted())"))
                .fontWeight(unread > 0 ? .semibold : .regular)
                .foregroundStyle(unread > 0 ? Color.blue : Palette.secondary)
                .monospacedDigit()
                .accessibilityIdentifier("client-unread-\(client.id)")
        }.fixedSize(horizontal: true, vertical: false)
    }
}

@MainActor enum AgentConfigurationViews {
    private static var linkPresentation = UUID()

    static func adapter(for text: String) -> String? {
        guard let link = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              link.host == "pair" else { return nil }
        switch link.scheme {
        case "codex-host": return "codex"
        case "easywork-host", "easywork": return "easywork"
        default: return nil
        }
    }

    static func open(_ url: URL, store: SessionStore) {
        guard !store.clientConnectionInProgress, let agentId = adapter(for: url.absoluteString) else { return }
        if let client = store.client { store.invalidateAgentConnection(client.id) }
        let presentation = UUID(), target = store.targetKey
        linkPresentation = presentation
        store.error = nil
        store.sheet = nil
        store.pendingConnection = (agentId, url.absoluteString, presentation)
        // Let the previous alert or sheet finish dismissing before presenting this link.
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(350))
            guard linkPresentation == presentation, store.pendingConnection?.presentation == presentation else { return }
            guard store.targetKey == target, store.sheet == nil else {
                store.finishConnectionLink(presentation: presentation)
                return
            }
            store.error = nil
            store.sheet = .addClient
        }
    }
}

struct AddClientView: View {
    private enum Method: String, CaseIterable {
        case discovery, qr, manual, relay

        var title: String {
            switch self {
            case .discovery: L10n.tr("自动发现")
            case .qr: L10n.tr("扫码连接")
            case .manual: L10n.tr("手动连接")
            case .relay: L10n.tr("通过中继连接")
            }
        }
    }

    @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    @ObservedObject var store: SessionStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject private var codexDiscovery = CodexHostDiscovery.shared
    @ObservedObject private var vpnDiscovery = VPNHostDiscovery.shared
    @ObservedObject private var officeDiscovery = OfficeHostDiscovery.shared
    @StateObject private var easyWorkDiscovery = EasyWorkDiscovery()
    let clientToEdit: Client?
    @State private var method: Method = .discovery
    private var busy: Bool { store.clientConnectionInProgress }
    private var busyBinding: Binding<Bool> { $store.clientConnectionInProgress }
    private var discoveryLifecycleActive: Bool {
        let showsDiscovery = (clientToEdit == nil || clientToEdit?.agentConnection?.target.agentId == "easywork") && method == .discovery
        return showsDiscovery && scenePhase == .active
    }
    @State private var connectionLinkPresentation: UUID?
    @State private var pairingLink = ""
    @State private var scanning = false
    @State private var pairingProgress: String?
    @State private var pairingError: String?

    init(store: SessionStore, clientToEdit: Client? = nil) {
        self.store = store
        self.clientToEdit = clientToEdit
    }

    var body: some View {
        NavigationStack {
            Form {
                if let clientToEdit {
                    if clientToEdit.agentConnection?.target.agentId == "easywork" {
                        EasyWorkConnectionForm(store: store, clientToEdit: clientToEdit, mode: .edit, busy: busyBinding)
                        addConnectionFields
                    } else {
                        CodexConnectionForm(store: store, clientToEdit: clientToEdit, discoveryOnly: false, connecting: busyBinding)
                    }
                } else {
                    addConnectionFields
                }
            }
            .navigationTitle(clientToEdit == nil ? L10n.tr("添加客户端") : L10n.tr("编辑客户端"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button(L10n.tr("完成输入")) {
                        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                    }
                }
                ToolbarItem(placement: .cancellationAction) {
                    Button(clientToEdit == nil ? L10n.tr("取消") : L10n.tr("完成")) {
                        if clientToEdit != nil { dismiss() }
                        else {
                            if let connectionLinkPresentation { store.finishConnectionLink(presentation: connectionLinkPresentation) }
                            store.sheet = .clients
                        }
                    }.disabled(busy).accessibilityIdentifier("cancel-client-form")
                }
            }
        }
        .interactiveDismissDisabled(busy)
        .onAppear {
            #if DEBUG
            pairingLink = ProcessInfo.processInfo.arguments.contains("-easywork-local-dev")
                ? ProcessInfo.processInfo.environment["EASYWORK_DEV_LAN_OFFER"] ?? "" : ""
            #endif
            applyIncomingLink()
        }
        .onChange(of: store.pendingConnection?.presentation) { _, _ in applyIncomingLink() }
        .onChange(of: method) { _, next in
            pairingError = nil
            if next != .qr, let connectionLinkPresentation {
                store.finishConnectionLink(presentation: connectionLinkPresentation)
                self.connectionLinkPresentation = nil
                pairingLink = ""
            }
        }
        .onDisappear {
            officeDiscovery.deactivate()
            easyWorkDiscovery.stop()
            if store.sheet != .addClient, let connectionLinkPresentation {
                store.finishConnectionLink(presentation: connectionLinkPresentation)
            }
        }
        .task(id: discoveryLifecycleActive) {
            if discoveryLifecycleActive {
                officeDiscovery.activate(store)
                easyWorkDiscovery.start()
                await scanClients()
            } else {
                officeDiscovery.deactivate()
                easyWorkDiscovery.stop()
            }
        }
        .onChange(of: store.saved.clients.map { $0.authenticatedDiscoveryNetworks }) { _, _ in
            if discoveryLifecycleActive { officeDiscovery.updateScopes(store) }
        }
        .sheet(isPresented: $scanning) {
            ClientQRScanner { text in
                pairingLink = text
                scanning = false
                connectLink()
            }.ignoresSafeArea()
        }
    }

    @ViewBuilder private var addConnectionFields: some View {
        Section {
            Menu {
                ForEach(Method.allCases, id: \.self) { option in
                    Button { method = option } label: {
                        if method == option { Label(option.title, systemImage: "checkmark") }
                        else { Text(option.title) }
                    }
                }
            } label: {
                HStack {
                    Text(L10n.tr("连接方式")).foregroundStyle(Color.primary)
                    Spacer(minLength: 12)
                    Text(method.title)
                    Image(systemName: "chevron.up.chevron.down")
                }.frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .disabled(busy)
            .accessibilityLabel(L10n.tr("连接方式"))
            .accessibilityValue(method.title)
            .accessibilityIdentifier("client-connection-method")
        }
        switch method {
        case .discovery:
            Section(L10n.tr("可连接的客户端")) {
                let hasSaved = store.saved.clients.contains { !$0.isDemo }
                if !hasSaved && codexDiscovery.hosts.isEmpty && vpnDiscovery.codexHosts.isEmpty &&
                    officeDiscovery.codexHosts.isEmpty && easyWorkDiscovery.hosts.isEmpty && officeDiscovery.easyworkHosts.isEmpty {
                    Text(L10n.tr("尚未找到可连接的电脑。可重新查找、扫码或输入地址。"))
                        .foregroundStyle(Palette.secondary)
                }
                CodexConnectionForm(store: store, clientToEdit: nil, discoveryOnly: true, connecting: busyBinding)
                EasyWorkDiscoveredClients(store: store, discovery: easyWorkDiscovery, busy: busyBinding) {
                    method = .qr
                }
                Button(L10n.tr("重新查找"), systemImage: "arrow.clockwise") {
                    officeDiscovery.start(store)
                    Task { await scanClients() }
                }.disabled(busy).accessibilityIdentifier("refresh-discovered-clients")
            }
            RelayRoomDiscoverySection(store: store)
                .disabled(busy)
            OfficeDiscoverySection(store: store)
                .disabled(busy)
        case .qr:
            qrConnection
        case .manual:
            CodexConnectionForm(store: store, clientToEdit: nil, discoveryOnly: false, connecting: busyBinding) {
                method = .qr
            }
        case .relay:
            EasyWorkConnectionForm(store: store, clientToEdit: nil, mode: .relay, busy: busyBinding)
        }
    }

    private func scanClients() async {
        async let codex: Void = codexDiscovery.scan(store)
        async let saved: Void = EasyWorkKnownHosts.shared.scan(store)
        async let vpn: Void = vpnDiscovery.scan(store)
        _ = await (codex, saved, vpn)
    }

    private var qrConnection: some View {
        Section(L10n.tr("扫码连接")) {
            Button(L10n.tr("扫描电脑二维码"), systemImage: "qrcode.viewfinder") {
                if ClientQRScanner.isAvailable { scanning = true }
                else { pairingError = L10n.tr("当前设备无法使用相机，请粘贴电脑提供的连接链接。") }
            }.accessibilityIdentifier("scan-client-qr")
            TextField(L10n.tr("或粘贴连接二维码内容"), text: $pairingLink)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .privacySensitive().accessibilityIdentifier("client-qr-description")
            Button(L10n.tr("连接电脑")) { connectLink() }
                .disabled(pairingLink.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("connect-client-qr")
            if busy { ProgressView(pairingProgress ?? L10n.tr("正在连接…")).accessibilityIdentifier("client-qr-progress") }
            if let pairingError { Text(pairingError).foregroundStyle(.red).accessibilityIdentifier("client-qr-error") }
        }.disabled(busy)
    }

    private func applyIncomingLink() {
        guard clientToEdit == nil, let pending = store.pendingConnection else { return }
        connectionLinkPresentation = pending.presentation
        pairingLink = pending.payload
        method = .qr
    }

    private func connectLink() {
        let link = pairingLink.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !busy else { return }
        if link.hasPrefix("ahrelay://v1?") {
            do {
                _ = try RelaySettingsStore.shared.importInviteUri(link)
                pairingError = nil
                method = .discovery
                Task { await RelaySettingsStore.shared.refreshOnlinePeers() }
            } catch {
                pairingError = error.localizedDescription
            }
            return
        }
        guard let adapter = AgentConfigurationViews.adapter(for: link) else {
            pairingError = L10n.tr("无法识别连接信息，请使用电脑提供的配对二维码。")
            return
        }
        let presentation = connectionLinkPresentation
        store.clientConnectionInProgress = true
        pairingProgress = nil
        pairingError = nil
        Task {
            defer { store.clientConnectionInProgress = false; pairingProgress = nil }
            do {
                if adapter == "codex" {
                    try await store.addCodexQR(link, name: "")
                } else if URLComponents(string: link)?.scheme == "easywork" {
                    let offer = try EasyWorkDeviceOffer.parse(link)
                    try await store.pairDesktopWithCode(offer) { pairingProgress = $0 }
                } else {
                    let (binding, candidates) = try await EasyWorkPairing.lan(link, name: UIDevice.current.name)
                    try await store.saveEasyWork(name: L10n.tr("电脑"), binding: binding, candidates: candidates, useHostName: true)
                }
                if let presentation { store.finishConnectionLink(presentation: presentation) }
                dismiss()
            } catch { pairingError = error.userFacingDescription }
        }
    }
}

struct CodexConnectionForm: View {
  @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    private struct DiscoveryEntry: Identifiable {
        var host: CodexHostDiscovery.Host
        let kind: ClientCardKind
        var id: String { kind.rawValue + "-discovered-" + host.id }
    }

    private enum ManualTarget {
        case desktop(EasyWorkHostDescriptor, String)
        case host(CodexHostDiscovery.Host)

        var name: String {
            switch self {
            case .desktop(let descriptor, _): descriptor.displayName
            case .host(let host): host.name
            }
        }
    }

    @ObservedObject var store: SessionStore
    @Environment(\.dismiss) private var dismiss
    private let clientToEdit: Client?
    @State private var name: String
    @State private var address: String
    let discoveryOnly: Bool
    let useQR: (() -> Void)?
    @Binding var connecting: Bool
    @State private var manualTarget: ManualTarget?
    @State private var offerHistoryConnection = false
    @State private var formError: String?
    @State private var token: String
    @ObservedObject private var discovery = CodexHostDiscovery.shared
    @ObservedObject private var vpnDiscovery = VPNHostDiscovery.shared
    @ObservedObject private var officeDiscovery = OfficeHostDiscovery.shared
    @State private var authorizationEntry: DiscoveryEntry?
    @State private var hostKey = ""
    @State private var failedKnownEntry: DiscoveryEntry?
    @State private var backupEndpoints: [String] = []
    @State private var expectedFingerprintPrefix: String?
    @State private var smartPasteNotice: String?
    @State private var shareBundleInput = ""

    init(store: SessionStore, clientToEdit: Client?, discoveryOnly: Bool, connecting: Binding<Bool>, useQR: (() -> Void)? = nil) {
        self.store = store
        self.clientToEdit = clientToEdit
        self.discoveryOnly = discoveryOnly
        self.useQR = useQR
        _connecting = connecting
        _name = State(initialValue: clientToEdit?.displayName ?? "")
        _address = State(initialValue: clientToEdit?.endpoint ?? "")
        let initialToken: String
        if let clientToEdit, !clientToEdit.isAuthorizationExpired() {
            initialToken = CredentialVault.token(clientToEdit.id)
        } else {
            initialToken = ""
        }
        _token = State(initialValue: initialToken)
    }

    var body: some View {
        Group {
            if discoveryOnly { discoveredHosts }
            else { manualConnection }
        }.disabled(connecting)
            .onChange(of: address) { _, newValue in
                if newValue.contains("\n") || newValue.contains("授权码：") || newValue.contains("授权码:") {
                    applyPastedShareBundle(newValue)
                } else {
                    clearManualTarget()
                }
            }
            .onChange(of: token) { _, newValue in
                if newValue.contains("\n") || newValue.contains("地址：") || newValue.contains("地址:") {
                    applyPastedShareBundle(newValue)
                } else {
                    clearManualTarget()
                }
            }
            .onChange(of: hostKey) { _, newValue in
                if (newValue.contains("\n") || newValue.contains("授权码：") || newValue.contains("授权码:")),
                   let extracted = AccessGrantShareParser.extractCode(from: newValue), extracted != newValue {
                    hostKey = extracted
                }
            }
    }

    @ViewBuilder private var discoveredHosts: some View {
        if let entry = authorizationEntry {
            ClientCardLabel(kind: entry.kind, name: entry.host.name) { EmptyView() }
            SecureField(L10n.tr("授权码或 Host Key"), text: $hostKey)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .accessibilityIdentifier("codex-host-key")
            if let formError {
                Text(formError).foregroundStyle(.red).accessibilityIdentifier("client-form-error")
            }
            Button(L10n.tr("授权并连接")) { connectDiscovered(entry) }
                .disabled(hostKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("codex-authorize-connect")
            Button(L10n.tr("取消")) { authorizationEntry = nil; hostKey = ""; formError = nil }
                .accessibilityIdentifier("codex-authorize-cancel")
        }
        ForEach(discoveryEntries) { entry in
            Button {
                authorizationEntry = nil; hostKey = ""
                connectDiscovered(entry)
            } label: {
                HStack(spacing: 8) {
                    ClientCardLabel(kind: entry.kind, name: entry.host.name) {
                        Text(discoveryDetail(entry.host))
                    }
                    if store.saved.clients.contains(where: { $0.id == entry.host.id && $0.online }) {
                        Image(systemName: "checkmark").foregroundStyle(.green).accessibilityHidden(true)
                    }
                }
            }.buttonStyle(.plain).foregroundStyle(Color.primary).disabled(connecting)
                .accessibilityIdentifier(entry.id)
                .accessibilityValue(entry.host.endpoint)
        }
        if authorizationEntry == nil, let formError {
            Text(formError).foregroundStyle(.red).accessibilityIdentifier("client-form-error")
            if var entry = failedKnownEntry {
                Button(L10n.tr("使用密钥重新授权")) {
                    entry.host.known = false
                    authorizationEntry = entry; hostKey = ""; failedKnownEntry = nil; self.formError = nil
                }.accessibilityIdentifier("codex-reauthorize")
            }
        }
    }

    private var discoveryRows: [CodexHostDiscovery.Host] {
        let saved = store.saved.clients.filter { !$0.isDemo && $0.agentConnection == nil }
        let observations = officeDiscovery.codexHosts + vpnDiscovery.codexHosts + discovery.hosts
        var seen = Set(saved.map(\.id))
        let alreadySaved = saved.map { client in
            let found = observations.first { host in
                guard host.id == client.id, host.reachable else { return false }
                if let observed = host.observedConnection, let paired = client.codexDirect {
                    return observed.target == paired.target && observed.fingerprint == paired.fingerprint
                }
                // The authenticated discovery source may report the same saved
                // route without attaching a public descriptor.
                return host.known && host.observedConnection == nil
            }
            return CodexHostDiscovery.Host(id: client.id, name: client.displayName,
                endpoint: found?.endpoint ?? client.endpoint ?? "", known: true, reachable: found != nil,
                networkKind: found?.networkKind, observedConnection: found?.observedConnection,
                advertisesAntigravity: store.supportsAntigravity(client))
        }
        return alreadySaved + observations.filter { seen.insert($0.id).inserted }
    }
    private var discoveryEntries: [DiscoveryEntry] {
        let hosts = discoveryRows
        let antigravityOnly = Set(store.saved.clients.filter(\.isAntigravityOnly).map(\.id))
        return hosts.filter { !antigravityOnly.contains($0.id) }.map { DiscoveryEntry(host: $0, kind: .codex) }
            + hosts.filter { $0.advertisesAntigravity || antigravityOnly.contains($0.id) }.map {
                DiscoveryEntry(host: $0, kind: .antigravity)
            }
    }
    private func discoveryDetail(_ host: CodexHostDiscovery.Host) -> String {
        if officeDiscovery.codexHosts.contains(where: { $0.id == host.id && $0.reachable && $0.endpoint == host.endpoint }) {
            let connected = store.saved.clients.contains { $0.id == host.id && $0.online }
            return L10n.tr("本轮已发现") + " · " + (connected ? L10n.tr("已连接") : L10n.tr("点选连接"))
        }
        if let client = store.saved.clients.first(where: { $0.id == host.id }) {
            let network = host.networkKind == .vpn ? "VPN · " : ""
            if client.online { return network + L10n.tr("已连接") }
            return host.reachable ? network + L10n.tr("未连接 · 点选连接") : L10n.tr("未连接 · \(store.connectionLabel(for: client))")
        }
        return (host.networkKind == .vpn ? "VPN · " : "") + L10n.tr("未连接 · 点选连接")
    }

    private func connectDiscovered(_ entry: DiscoveryEntry) {
        guard !connecting else { return }
        let host = entry.host
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        NativeReadAcceptanceTiming.record("connection-start", hostId: host.id)
        connecting = true; formError = nil; failedKnownEntry = nil
        Task {
            defer { connecting = false }
            do {
                if !host.known {
                    try await store.addCodexDiscovered(host, hostKey: hostKey, requiresAntigravity: entry.kind == .antigravity)
                    hostKey = ""; authorizationEntry = nil
                } else {
                    if let previous = store.saved.clients.first(where: { $0.id == host.id }), let direct = previous.codexDirect, host.reachable {
                        let systemTrusted = direct.systemRoutes.contains(host.endpoint)
                        let descriptor = try await CodexDiscoveryAPI.read(host.endpoint, fingerprint: systemTrusted ? nil : direct.fingerprint, target: direct.target, token: CredentialVault.token(previous.id), timeout: 8)
                        guard store.updateCodexDiscovery(previous, host: descriptor, reachableEndpoint: host.endpoint, verifiedObservedEndpoint: systemTrusted ? nil : host.endpoint) else { throw HostServiceError.wrongHost }
                    }
                    store.selectClient(host.id, refreshAutomatically: false, dismissSheet: false)
                    // Keep the form available to show an authorization or network error.
                    await store.refresh(includeHistory: false, userInitiated: true)
                    guard store.client?.id == host.id else { return }
                    guard store.client?.online == true else { throw store.connectionFailure(for: host.id) ?? HostServiceError.unavailable }
                }
                if entry.kind == .antigravity {
                    guard store.openAntigravityClient(host.id) else {
                        throw HostServiceError.message(L10n.tr("此连接未提供 Antigravity，请核对电脑端的服务和授权范围。"))
                    }
                } else {
                    store.sheet = .clients
                }
                NativeReadAcceptanceTiming.record("connection-success", hostId: host.id)
            } catch {
                NativeReadAcceptanceTiming.record("connection-failed", hostId: host.id)
                if case HostServiceError.hostKeyRequired = error {
                    authorizationEntry = entry; hostKey = ""; formError = nil
                } else {
                    formError = error.userFacingDescription
                    if host.known {
                        if case HostServiceError.authorizationExpired = error { failedKnownEntry = entry }
                        else if case HostServiceError.rejected(401, _) = error { failedKnownEntry = entry }
                    }
                }
            }
        }
    }

    private func applyPastedShareBundle(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            formError = L10n.tr("剪贴板为空，请先在电脑端复制完整配对信息或授权码。")
            return
        }
        guard let parsed = AccessGrantShareParser.parse(trimmed) else {
            if AccessGrantShareParser.isAccessGrantCode(trimmed) {
                token = trimmed
                smartPasteNotice = L10n.tr("已识别授权码")
                formError = nil
            } else {
                formError = L10n.tr("未识别到有效的分享配对信息或授权码。")
            }
            return
        }
        if clientToEdit == nil, let parsedName = parsed.name, !parsedName.isEmpty {
            name = parsedName
        }
        if let primary = parsed.endpoints.first {
            address = primary
            backupEndpoints = Array(parsed.endpoints.dropFirst())
        }
        if let prefix = parsed.fingerprintPrefix {
            expectedFingerprintPrefix = prefix
        }
        if let code = parsed.code {
            token = code
        }
        formError = nil
        smartPasteNotice = L10n.tr("已自动填充电脑端分享信息")
    }

    private var manualConnection: some View {
        Section {
            if let clientToEdit, clientToEdit.isAuthorizationExpired() {
                Label(L10n.tr("当前临时授权已到期，请粘贴电脑端新生成的授权码或完整分享信息重新授权。"), systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundStyle(.red)
                    .accessibilityIdentifier("edit-client-expired-notice")
            }
            PasteButton(payloadType: String.self) { items in
                applyPastedShareBundle(items.first ?? "")
            }
            .buttonBorderShape(.roundedRectangle)
            .accessibilityLabel(L10n.tr("粘贴电脑端分享信息"))
            .accessibilityIdentifier("paste-access-grant-share")
            TextField(L10n.tr("或直接粘贴电脑端完整分享信息"), text: $shareBundleInput, axis: .vertical)
                .lineLimit(1...4)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .accessibilityIdentifier("share-bundle-input")
                .onChange(of: shareBundleInput) { _, newValue in
                    let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return }
                    if AccessGrantShareParser.parse(trimmed) != nil || AccessGrantShareParser.isAccessGrantCode(trimmed) {
                        applyPastedShareBundle(trimmed)
                        shareBundleInput = ""
                    }
                }
            if let smartPasteNotice {
                Text(smartPasteNotice).font(.caption).foregroundStyle(.green)
                    .accessibilityIdentifier("smart-paste-notice")
            }
            TextField(L10n.tr("客户端名称"), text: $name).accessibilityIdentifier("client-name")
            TextField(L10n.tr("连接地址"), text: $address).keyboardType(.URL)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .accessibilityIdentifier("client-address")
            SecureField(L10n.tr("授权码或 Host Key"), text: $token).textInputAutocapitalization(.never)
                .autocorrectionDisabled().accessibilityIdentifier("client-token")
            if let formError {
                Text(formError).foregroundStyle(.red).accessibilityIdentifier("client-form-error")
            }
            if let manualTarget {
                LabeledContent(L10n.tr("找到的电脑"), value: manualTarget.name)
                Button(L10n.tr("确认并连接")) {
                    submitAddress(target: manualTarget)
                }.accessibilityIdentifier("confirm-client-address")
            }
            if offerHistoryConnection {
                Button(L10n.tr("连接只读历史")) {
                    submitAddress(historyOnly: true)
                }.accessibilityIdentifier("connect-client-read-only")
            }
            if formError != nil, let useQR { Button(L10n.tr("改用扫码连接"), action: useQR) }
            Button {
                submitAddress()
            } label: {
                HStack {
                    Text(connecting
                        ? (clientToEdit == nil ? L10n.tr("正在连接…") : L10n.tr("正在保存…"))
                        : (clientToEdit != nil ? L10n.tr("保存修改") :
                            token.isEmpty ? L10n.tr("连接客户端") : L10n.tr("使用地址和密钥连接")))
                    Spacer()
                    if connecting { ProgressView() }
                }
            }
            .accessibilityIdentifier(clientToEdit == nil ? "connect-client" : "save-client")
        } header: {
            Text(L10n.tr("客户端"))
        } footer: {
            Text(L10n.tr("输入电脑提供的连接地址。需要密钥时，请使用电脑端提供的密钥。也可以改用扫码连接。"))
        }
    }

    private func clearManualTarget() {
        manualTarget = nil
        offerHistoryConnection = false
        formError = nil
    }

    private func submitAddress(historyOnly: Bool = false, target: ManualTarget? = nil) {
        guard !connecting else { return }
        connecting = true
        clearManualTarget()
        Task {
            defer { connecting = false }
            do {
                if let clientToEdit {
                    let label = name == clientToEdit.displayName ? clientToEdit.name : name
                    try await store.updateClient(clientToEdit.id, name: label, address: address, token: token)
                } else if let target {
                    switch target {
                    case .desktop(let descriptor, let endpoint):
                        try await store.connectObservedDesktop(descriptor, endpoint: endpoint, name: name)
                    case .host(let host):
                        try await store.addCodexDiscovered(host)
                    }
                } else {
                    guard try await connectAddress(historyOnly: historyOnly) else { return }
                }
                dismiss()
            } catch { formError = error.userFacingDescription }
        }
    }

    private func connectAddress(historyOnly: Bool) async throws -> Bool {
        let input = address.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = input.contains("://") ? input : "https://" + input
        let base = try HostService.baseURL(normalized)
        let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = label.isEmpty ? base.host ?? L10n.tr("电脑") : label
        if historyOnly {
            try await store.addClient(name: displayName, address: normalized, historyOnly: true)
            return true
        }
        let easyWorkAddress = try? EasyWorkPairing.localEndpoint(normalized).absoluteString
        let saved = store.saved.clients.filter { client in
            guard !client.isDemo else { return false }
            if let easyWorkAddress, client.agentConnection?.target.agentId == "easywork" {
                return client.agentConnection?.candidates.contains {
                    $0.transportId == "lan-wss" &&
                    (try? EasyWorkPairing.localEndpoint($0.endpoint).absoluteString) == easyWorkAddress
                } == true
            }
            return client.agentConnection == nil && client.endpoint.flatMap { try? HostService.baseURL($0) } == base
        }
        guard saved.count <= 1 else {
            throw HostServiceError.message(L10n.tr("此地址对应多个客户端，请从列表选择或扫码连接。"))
        }
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let extractedGrantCode = AccessGrantShareParser.extractCode(from: trimmedToken)
        if let grantCode = extractedGrantCode {
            var candidates = [normalized]
            for backup in backupEndpoints where !candidates.contains(backup) {
                candidates.append(backup)
            }
            let existing = saved.first
            try await store.addCodexManualGrant(
                endpoints: candidates,
                name: label,
                grantCode: grantCode,
                expectedFingerprintPrefix: expectedFingerprintPrefix,
                expectedClientId: existing?.id)
            return true
        }
        if let known = saved.first, trimmedToken.isEmpty || known.agentConnection != nil || known.codexDirect != nil {
            guard trimmedToken.isEmpty else {
                if known.codexDirect != nil {
                    try await store.addCodexManualGrant(
                        endpoints: [normalized] + backupEndpoints,
                        name: label,
                        grantCode: trimmedToken,
                        expectedFingerprintPrefix: expectedFingerprintPrefix,
                        expectedClientId: known.id)
                    return true
                }
                throw HostServiceError.message(L10n.tr("请使用已保存连接的编辑或重新授权入口。"))
            }
            store.selectClient(known.id, refreshAutomatically: false)
            await store.refresh()
            guard store.client?.id == known.id, store.client?.online == true else {
                throw store.connectionFailure(for: known.id) ?? HostServiceError.unavailable
            }
            return true
        }
        if !trimmedToken.isEmpty, let easyWorkAddress,
           let direct = try? await CodexDiscoveryAPI.read(easyWorkAddress, fingerprint: nil, target: nil, discover: true, timeout: 4),
           direct.connectionMode == "host-key" {
            try await store.addCodexManualGrant(
                endpoints: [easyWorkAddress] + backupEndpoints,
                name: label,
                grantCode: trimmedToken,
                expectedFingerprintPrefix: expectedFingerprintPrefix)
            return true
        }
        // A typed address and key is an explicit request for the legacy address/key
        // flow. Detection never forwards a key or retries with one after a failure.
        if let easyWorkAddress, token.isEmpty, saved.isEmpty {
            async let paired = try? EasyWorkPairing.readHost(endpoint: easyWorkAddress)
            async let direct = try? CodexDiscoveryAPI.read(easyWorkAddress, fingerprint: nil, target: nil, discover: true)
            let (other, codex) = await (paired, direct)
            if other != nil && codex != nil {
                throw HostServiceError.message(L10n.tr("此地址对应多个客户端，请从列表选择或扫码连接。"))
            }
            if let other, other.connectionMode == "automatic" {
                manualTarget = .desktop(other, easyWorkAddress)
                return false
            }
            if let codex, codex.connectionMode == "automatic" {
                let observed = CodexDirectConnection(target: codex.target, candidates: try codex.candidates(),
                    fingerprint: codex.fingerprint.lowercased(), observedEndpoint: easyWorkAddress)
                let host = CodexHostDiscovery.Host(id: codex.target.hostId, name: codex.name, endpoint: easyWorkAddress,
                    known: false, reachable: true, observedConnection: observed)
                manualTarget = .host(host)
                return false
            }
        }
        guard !token.isEmpty else {
            offerHistoryConnection = true
            throw HostServiceError.message(L10n.tr("这台电脑需要配对或密钥。请扫码、输入密钥，或连接只读历史。"))
        }
        try await store.addClient(name: displayName, address: normalized, token: token)
        return true
    }
}

struct ProjectPickerView: View {
  @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    @ObservedObject var store: SessionStore
    var body: some View {
        let target = store.newChatTarget
        NavigationStack {
            List {
                if let reason = store.newChatUnavailableReason {
                    Section {
                        Text(reason)
                            .foregroundStyle(Palette.secondary)
                            .accessibilityIdentifier("new-chat-unavailable")
                    }
                }
                if store.canCreateProjectless {
                    Section {
                        Button { store.newProjectlessConversation(target: target) } label: {
                            Label(L10n.tr("不选择项目"), systemImage: "square.and.pencil")
                        }.disabled(store.client?.online != true).foregroundStyle(Color.primary).accessibilityIdentifier("choose-projectless")
                    }
                }
                if !store.recentProjects.isEmpty {
                    Section {
                        ForEach(store.recentProjects) { project in
                            Button {
                                store.newConversation(in: project, target: target)
                            } label: {
                                projectChoice(project, icon: "clock")
                            }.disabled(!store.canChooseNewChatProject).foregroundStyle(Color.primary).accessibilityIdentifier(
                                "choose-recent-project-\(project.id)")
                        }
                    } header: {
                        Text(L10n.tr("最近使用"))
                    }
                }
                Section {
                    ForEach(store.projects) { project in
                        Button {
                            store.newConversation(in: project, target: target)
                        } label: {
                            projectChoice(project, icon: "folder")
                        }.disabled(!store.canChooseNewChatProject).foregroundStyle(Color.primary).accessibilityIdentifier(
                            "choose-project-\(project.id)")
                    }
                    if store.projects.isEmpty {
                        Text(store.loading
                            ? L10n.tr("正在读取电脑上的项目…")
                            : L10n.tr("尚无可选项目。可在电脑端添加项目或文件夹后刷新。"))
                            .foregroundStyle(Palette.secondary).accessibilityIdentifier("new-chat-empty-projects")
                    }
                } header: {
                    Text(store.client?.displayName ?? L10n.tr("未连接"))
                }
                Section {
                    if store.client?.isDemo != true {
                        Button(L10n.tr("刷新项目")) { Task { await store.refreshNewChatProjects(for: target) } }
                            .disabled(store.loading).accessibilityIdentifier("new-chat-refresh")
                        if store.hasMoreNewChatProjects {
                            Button(L10n.tr("更多项目")) { Task { await store.refreshNewChatProjects(for: target, loadMore: true) } }
                                .disabled(store.loading).accessibilityIdentifier("new-chat-more-projects")
                        }
                    }
                    if store.canCreateProject && store.client?.online == true {
                        Button(L10n.tr("添加项目")) {
                            if target == store.newChatTarget && store.canCreateProject && store.client?.online == true {
                                store.sheet = .addProject
                            }
                        }
                    }
                } footer: {
                    Text(L10n.tr("选择对话所属的项目或文件夹，发送第一条消息后创建。"))
                }
            }.navigationTitle(L10n.tr("选择项目")).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.tr("取消")) { store.sheet = nil }
                    }
                }
        }.presentationDetents([.medium, .large])
    }
    private func projectChoice(_ project: Project, icon: String) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 3) {
                Text(project.name)
                ForEach(Array(project.roots.enumerated()), id: \.offset) { _, root in
                    Text(root).font(.caption).foregroundStyle(Palette.secondary)
                        .lineLimit(nil).fixedSize(horizontal: false, vertical: true)
                }
            }
        } icon: { Image(systemName: icon) }
    }
}

struct AddProjectView: View {
  @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    @ObservedObject var store: SessionStore
    @Environment(\.dismiss) private var dismiss
    private enum SubmissionKind: Equatable { case create(String, String); case query(String) }
    @State private var submissionToken: UUID?
    @State private var submissionKind: SubmissionKind?
    @State private var name = ""
    @State private var directory = "."
    var body: some View {
        let failureRevision = store.errorRevision
        return NavigationStack {
            Form {
                Section { TextField(L10n.tr("项目名称"), text: $name).accessibilityIdentifier("project-name") }
                if store.client?.isDemo == false {
                    Section(L10n.tr("电脑上的目录")) {
                        TextField(L10n.tr("相对于授权工作目录的路径"), text: $directory)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("project-directory")
                    }
                }
                Section {
                    Text(store.client?.isDemo == true ? L10n.tr("这里只添加本地示例项目。") : L10n.tr("选择电脑授权工作目录中的已有文件夹。")).font(
                        .subheadline
                    ).foregroundStyle(
                        Palette.secondary)
                }
                if !store.pendingProjectCreations.isEmpty {
                    Section(L10n.tr("待确认的项目创建")) {
                        ForEach(store.pendingProjectCreations, id: \.operationId) { intent in
                            Button {
                                guard !store.isProjectCreationBusy(intent) else { return }
                                let presentation = confirmation(for: intent)
                                store.queryProjectCreation(intent, isCurrent: presentation.isCurrent, onConfirmed: presentation.confirmed)
                            } label: {
                                VStack(alignment: .leading) {
                                    Text(intent.name)
                                    Text(intent.directory).font(.caption).foregroundStyle(.secondary)
                                    Text(L10n.tr("查询创建结果")).font(.caption)
                                }
                            }.disabled(store.isProjectCreationBusy(intent))
                              .accessibilityIdentifier("recover-project-" + intent.operationId)
                        }
                    }
                }
                Button(L10n.tr("添加项目")) {
                    guard !store.isProjectCreationBusy(name: name, directory: directory) else { return }
                    let presentation = confirmation()
                    store.addProject(name, directory: directory, isCurrent: presentation.isCurrent, onConfirmed: presentation.confirmed)
                }.disabled(
                    name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !store.canCreateProject || store.isProjectCreationBusy(name: name, directory: directory)
                ).accessibilityIdentifier("confirm-project")
            }.navigationTitle(L10n.tr("添加项目")).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(L10n.tr("取消")) { store.sheet = nil }
                    }
                }
        }.presentationDetents([.medium, .large])
          // The presented form owns its alert so a rejection cannot replace
          // the sheet and discard the user's independent creation draft.
          .alert(store.errorTitle, isPresented: Binding(
            get: { store.error != nil && store.errorRevision == failureRevision && store.sheet == .addProject },
            set: { if !$0 { store.dismissError(failureRevision, inProjectForm: true) } }
          )) {
            Button(L10n.tr("好"), role: .cancel) { store.dismissError(failureRevision, inProjectForm: true) }
          } message: {
            Text(store.error ?? "")
          }
          .onChange(of: name) { _, _ in submissionToken = nil; submissionKind = nil }
          .onChange(of: directory) { _, _ in submissionToken = nil; submissionKind = nil }
          .onDisappear { submissionToken = nil; submissionKind = nil }
    }
    private func confirmation(for query: ProjectCreationIntent? = nil) -> (isCurrent: () -> Bool, confirmed: () -> Void) {
        let kind = query.map { SubmissionKind.query($0.operationId) } ?? .create(name, directory)
        let token = submissionKind == kind ? submissionToken ?? UUID() : UUID()
        submissionToken = token; submissionKind = kind
        let capturedName = name, capturedDirectory = directory
        let owned = { submissionToken == token && submissionKind == kind && name == capturedName && directory == capturedDirectory }
        let mayDismiss = query == nil || (name.isEmpty && directory == ".") || (name == query?.name && directory == query?.directory)
        return (owned, {
            guard mayDismiss, owned() else { return }
            store.drawerOpen = false
            dismiss()
        })
    }
}

struct WorkspaceManagementView: View {
  @ObservedObject var store: SessionStore
  @State private var action = WorkspaceManagementAction.deleteProjects
  @State private var search = ""
  @State private var selected: Set<String> = []
  @State private var confirming = false
  @State private var confirmedIds: [String] = []
  @State private var confirmedLabels: [String: String] = [:]
  @State private var confirmedTarget: AgentRuntimeTarget?
  @State private var error: String?

  private struct Row: Identifiable { let id: String; let title: String; let detail: String; let enabled: Bool }
  private var rows: [Row] {
    if action == .deleteProjects {
      return store.projects.map { Row(id: $0.id, title: $0.name, detail: $0.roots.first ?? "", enabled: true) }
    }
    return store.threads.filter { $0.archived != true }.map { thread in
      let project = store.projects.first { thread.belongs(to: $0) }?.name ?? L10n.tr("无项目")
      return Row(id: thread.id, title: thread.title,
        detail: project + " · " + store.chatLifecycleStatus(thread), enabled: store.canArchive(thread))
    }
  }
  private var filteredRows: [Row] { rows.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) || $0.detail.localizedCaseInsensitiveContains(search) } }
  private var eligibleIds: Set<String> { Set(filteredRows.filter(\.enabled).map(\.id)) }
  private var allSelected: Bool { !eligibleIds.isEmpty && eligibleIds.isSubset(of: selected) }
  private var archiveEligibleIds: Set<String> { Set(rows.filter(\.enabled).map(\.id)) }
  private var validSelection: Bool {
    !selected.isEmpty && (action != .archiveThreads || selected.isSubset(of: archiveEligibleIds))
  }
  private var available: Bool { store.canManageWorkspace(action) && store.client?.online == true }
  private var actionLabel: String {
    action == .deleteProjects ? L10n.tr("删除 \(selected.count) 个项目") : L10n.tr("归档 \(selected.count) 个对话")
  }
  var body: some View {
    List {
      Section {
        LabeledContent(L10n.tr("客户端"), value: store.client?.displayName ?? L10n.tr("未连接"))
        Picker(L10n.tr("管理内容"), selection: $action) {
          Text(L10n.tr("项目")).tag(WorkspaceManagementAction.deleteProjects)
          Text(L10n.tr("对话")).tag(WorkspaceManagementAction.archiveThreads)
        }.pickerStyle(.segmented).accessibilityIdentifier("management-kind")
      } footer: {
        Text(action == .deleteProjects ? L10n.tr("从此电脑的项目列表移除，保留文件和对话。") : store.supportsChatManagement ? L10n.tr("归档后从活跃列表移除，可在已归档对话中恢复。") : L10n.tr("归档后从活跃列表移除，可在电脑端恢复。"))
      }
      if !store.canManageWorkspace(action) {
        Section { Text(L10n.tr("此客户端尚未支持此操作，请更新电脑连接程序或切换客户端。")) }
      } else if store.client?.online != true {
        Section { Text(L10n.tr("电脑离线，连接后可批量管理。")) }
      }
      if let error { Section { Text(error).foregroundStyle(.red).accessibilityIdentifier("management-error") } }
      Section {
        HStack {
          Button(allSelected ? L10n.tr("取消全选") : L10n.tr("全选")) {
            if action == .archiveThreads {
              selected = Set(SharedMobileRules.workspaceArchiveSelect(current: Array(selected), eligible: filteredRows.filter(\.enabled).map(\.id), all: allSelected))
            } else if allSelected { selected.subtract(eligibleIds) }
            else { selected.formUnion(filteredRows.filter { $0.enabled && !selected.contains($0.id) }.prefix(max(0, 100 - selected.count)).map(\.id)) }
          }.disabled(!available || store.managementBusy || eligibleIds.isEmpty)
            .accessibilityIdentifier("management-select-all")
          Spacer()
          Text(L10n.tr("已选 \(selected.count) 项")).accessibilityIdentifier("management-selected-count").foregroundStyle(.secondary)
        }
        if filteredRows.isEmpty {
          Text(search.isEmpty ? L10n.tr("没有可管理的内容") : L10n.tr("没有找到相关内容")).foregroundStyle(.secondary)
        }
        ForEach(filteredRows) { row in
          Button {
            if selected.contains(row.id) { selected.remove(row.id) }
            else if selected.count < 100 { selected.insert(row.id) }
          } label: {
            HStack(spacing: 12) {
              Image(systemName: selected.contains(row.id) ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(selected.contains(row.id) ? Color.accentColor : Color.secondary)
              VStack(alignment: .leading, spacing: 4) {
                Text(row.title).foregroundStyle(.primary).lineLimit(2)
                if !row.detail.isEmpty { Text(row.detail).font(.caption).foregroundStyle(.secondary).lineLimit(2) }
              }
              Spacer(minLength: 0)
            }.frame(minHeight: 44).contentShape(Rectangle())
          }.buttonStyle(.plain)
            .disabled(!available || store.managementBusy || !row.enabled || (!selected.contains(row.id) && selected.count >= 100))
            .accessibilityIdentifier("management-item-" + row.id)
            .accessibilityLabel(row.title)
            .accessibilityValue(selected.contains(row.id) ? L10n.tr("已选择") : L10n.tr("未选择"))
        }
        if store.client.flatMap({ store.currentWorkspace(for: $0) }).map({ $0.nextProjectCursor != nil || $0.nextThreadCursor != nil }) == true {
          Button(L10n.tr("加载更多")) { Task { await store.refresh(loadMore: true, includeHistory: false) } }.disabled(store.loading || store.managementBusy)
        }
      } header: { Text(action == .deleteProjects ? L10n.tr("选择要删除的项目") : L10n.tr("选择要归档的对话")) }
        footer: { Text(L10n.tr("每批最多选择 100 项。全选仅选择当前搜索结果。")) }
      if !store.workspaceManagementOperations.isEmpty {
        Section(L10n.tr("操作记录")) {
          ForEach(store.workspaceManagementOperations) { operation in
            VStack(alignment: .leading, spacing: 8) {
              Text(operation.action.title).font(.headline)
              Text(operation.id).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
                .textSelection(.enabled).accessibilityIdentifier("management-operation-" + operation.id)
              let completed = operation.items.filter { $0.state == "completed" }.count
              let rejected = operation.items.filter { $0.state == "rejected" }.count
              Text(L10n.tr("成功 \(completed) 项 · 失败 \(rejected) 项 · 待确认 \(operation.items.count - completed - rejected) 项"))
                .font(.subheadline).foregroundStyle(.secondary).accessibilityIdentifier("management-result-" + operation.id)
              ForEach(operation.items.filter { $0.error != nil }, id: \.id) { item in
                Text((operation.labels?[item.id] ?? item.id) + "：" + ChatAction.errorDescription(item.error ?? "")).font(.caption).foregroundStyle(.secondary)
              }
              if operation.needsCheck {
                Button(L10n.tr("核对结果")) { Task {
                  do { try await store.checkWorkspaceManagement(operation); selected.formIntersection(Set(rows.map(\.id))); error = nil }
                  catch { self.error = error.localizedDescription }
                } }.disabled(store.managementBusy || store.client?.online != true)
                  .accessibilityIdentifier("management-check-" + operation.id)
              }
            }.padding(.vertical, 4)
          }
        }
      }
    }.navigationTitle(L10n.tr("项目与对话管理")).navigationBarTitleDisplayMode(.inline)
      .searchable(text: $search, prompt: L10n.tr("搜索项目和对话"))
      .safeAreaInset(edge: .bottom) {
        VStack(spacing: 8) {
          if store.managementBusy { ProgressView(L10n.tr("正在处理批量操作")) }
          Button {
            confirmedIds = rows.filter { selected.contains($0.id) && $0.enabled }.map(\.id)
            confirmedLabels = Dictionary(uniqueKeysWithValues: rows.filter { selected.contains($0.id) }.map { ($0.id, $0.title) })
            confirmedTarget = store.workspaceManagementTarget
            confirming = true
          } label: {
            Label(actionLabel, systemImage: action == .deleteProjects ? "trash" : "archivebox")
              .frame(maxWidth: .infinity, minHeight: 36)
          }.buttonStyle(.borderedProminent).tint(action == .deleteProjects ? .red : .accentColor)
            .disabled(!validSelection || !available || store.managementBusy)
            .accessibilityIdentifier("management-submit")
        }.padding().background(.bar)
      }
      .alert(action == .deleteProjects ? L10n.tr("删除选中的 \(confirmedIds.count) 个项目？") : L10n.tr("归档选中的 \(confirmedIds.count) 个对话？"), isPresented: $confirming) {
        Button(action.title, role: .destructive) { Task {
          guard confirmedTarget == store.workspaceManagementTarget else { error = L10n.tr("管理目标已变化，请重新选择。"); return }
          do { try await store.manageWorkspace(action, ids: confirmedIds, labels: confirmedLabels); selected.formIntersection(Set(rows.map(\.id))); error = nil }
          catch { self.error = error.localizedDescription }
        } }.accessibilityIdentifier("management-confirm")
        Button(L10n.tr("取消"), role: .cancel) {}
      } message: {
        Text(action == .deleteProjects ? L10n.tr("仅移除此电脑的项目记录，文件和对话历史会保留。") : L10n.tr("所选对话将从活跃列表移除，历史会保留。"))
      }
      .onChange(of: archiveEligibleIds) { _, ids in
        if action == .archiveThreads { selected.formIntersection(ids) }
      }
      .onChange(of: action) { _, _ in selected = []; error = nil }
      .onChange(of: store.client?.id) { _, _ in selected = []; error = nil }
      .refreshable { await store.refresh(includeHistory: false) }
      .task { if store.client?.isDemo == false { await store.refresh(includeHistory: false) } }
  }
}

struct SettingsView: View {
  @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    @ObservedObject var store: SessionStore
    @AppStorage(VoiceTranscriptionPreference.storageKey) private var voicePreference: VoiceTranscriptionPreference = .desktop
    var body: some View {
        NavigationStack {
            Form {
                Section(L10n.tr("连接")) {
                    Button {
                        store.sheet = .clients
                    } label: {
                        HStack {
                            Label(L10n.tr("客户端"), systemImage: "laptopcomputer")
                            Spacer()
                            Text(L10n.tr("\(store.saved.clients.count) 个"))
                                .foregroundStyle(Palette.secondary)
                            Image(systemName: "chevron.right")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(.tertiary)
                        }
                    }
                    .accessibilityLabel(L10n.tr("客户端"))
                    .accessibilityValue(L10n.tr("\(store.saved.clients.count) 个"))
                    .accessibilityIdentifier("settings-clients")
                    Button {
                        store.sheet = .addClient
                    } label: {
                        Label(L10n.tr("添加客户端"), systemImage: "plus")
                    }
                    .accessibilityIdentifier("settings-add-client")
                    NavigationLink {
                        RelaySettingsView(store: store)
                    } label: {
                        HStack {
                            Label(L10n.tr("中继与网络模式"), systemImage: "antenna.radiowaves.left.and.right")
                            Spacer()
                            Text(RelaySettingsStore.shared.networkMode.title)
                                .foregroundStyle(Palette.secondary)
                        }
                    }
                    .accessibilityIdentifier("settings-relay-network")
                    if let host = store.client, store.supportsAntigravity(host) {
                        NavigationLink(L10n.tr("Antigravity 协调消息与回执")) { AntigravityDesktopView(host: host, store: store) }
                            .accessibilityIdentifier("settings-antigravity-desktop")
                    }
                }
                Section(L10n.tr("管理")) {
                    NavigationLink { WorkspaceManagementView(store: store) } label: {
                        Label(L10n.tr("项目与对话管理"), systemImage: "checklist")
                    }.accessibilityIdentifier("settings-workspace-management")
                }
                Section {
                    Picker(L10n.tr("外观"), selection: $store.saved.appearance) {
                        ForEach(Appearance.allCases, id: \.self) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.navigationLink)
                    .id(appLanguage)
                    .accessibilityIdentifier("appearance-picker").onChange(
                        of: store.saved.appearance
                    ) { _, _ in store.persist() }
                    AppIconBadgeToggle()
                } header: {
                    Text(L10n.tr("外观"))
                } footer: {
                    Text(L10n.tr("仅控制手机桌面 App 图标上的未读数量，不影响消息通知和客户端列表。"))
                }
                Section {
                    Picker(L10n.tr("语言"), selection: $appLanguage) {
                        ForEach(AppLanguage.allCases) { language in
                            Text(language.title).tag(language.rawValue)
                        }
                    }
                    .id(appLanguage)
                    .accessibilityIdentifier("language-picker")
                } footer: {
                    Text(L10n.tr("跟随系统，或选择中文和英文。更改会立即生效。"))
                }
                Section {
                    Picker(L10n.tr("默认转写"), selection: $voicePreference) {
                        ForEach(VoiceTranscriptionPreference.allCases, id: \.self) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.navigationLink)
                    .id(appLanguage)
                    .accessibilityIdentifier("voice-transcription-picker")
                } header: {
                    Text(L10n.tr("语音输入"))
                } footer: {
                    Text(L10n.tr("优先使用所选方式。电脑端转写不可用时，自动使用本地听写。本地听写使用手机系统语音识别，部分设备或语言可能需要联网。"))
                }
                Section {
                    NavigationLink { TaskNotificationSettingsView(store: store) } label: { Label(L10n.tr("通知"), systemImage: "bell.badge") }
                        .accessibilityIdentifier("notification-settings")
                    NavigationLink { AISharingSettingsView(store: store) } label: { Label(L10n.tr("AI 数据共享"), systemImage: "hand.raised") }
                        .accessibilityIdentifier("ai-sharing-settings")
                    NavigationLink { EncryptedMigrationView(store: store) } label: { Label(L10n.tr("安全迁移"), systemImage: "lock.doc") }.accessibilityIdentifier("settings-migration")
                }
                Section {
                    Toggle(L10n.tr("界面示例"), isOn: Binding(
                        get: { store.hasDemoClients },
                        set: { enabled in
                            if enabled { store.enableDemo() } else { store.disableDemo() }
                            store.sheet = .settings
                        }
                    )).accessibilityIdentifier("settings-demo-toggle")
                } header: {
                    Text(L10n.tr("本地体验"))
                } footer: {
                    Text(L10n.tr("无需账号或连接电脑即可浏览示例、切换项目和体验对话。示例回复在手机本地生成，不会发送给电脑或 AI 服务。"))
                }
                Section(L10n.tr("关于")) {
                    LabeledContent("Agent Hub", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "")
                    Link(destination: URL(string: "https://beian.miit.gov.cn/")!) {
                        LabeledContent(L10n.tr("APP 备案号"), value: "皖ICP备2024030146号-8A")
                    }.accessibilityIdentifier("settings-app-filing")
                    Link(destination: L10n.privacyPolicyURL) {
                        Label(L10n.tr("隐私政策"), systemImage: "hand.raised")
                    }.accessibilityIdentifier("settings-privacy-policy")
                    Link(destination: L10n.supportURL) {
                        Label(L10n.tr("帮助与支持"), systemImage: "questionmark.circle")
                    }.accessibilityIdentifier("settings-support")
                    Text(
                        L10n.tr("连接已授权的电脑，切换客户端，查看项目、会话和任务进度。")
                    ).font(.subheadline)
                        .foregroundStyle(Palette.secondary)
                }
            }.navigationTitle(L10n.tr("设置")).navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(L10n.tr("完成")) { store.sheet = nil }.accessibilityIdentifier("settings-done")
                    }
                }
        }.onAppear {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        }
    }
}

struct AISharingPermissionView: View {
    @ObservedObject var store: SessionStore
    var body: some View {
        AISharingConsentView(request: store.aiSharingRequest, allow: store.allowAISharing,
          dismiss: store.dismissAISharing)
    }
}

private struct AISharingConsentView: View {
    @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    let request: AISharingRequest?
    let allow: () -> Void
    let dismiss: () -> Void

    var body: some View {
        NavigationStack {
            Form {
                if let request {
                    Section(L10n.tr("发送到哪里")) {
                        LabeledContent(L10n.tr("电脑"), value: request.computerName)
                        LabeledContent(L10n.tr("客户端"), value: request.agentName)
                        LabeledContent(L10n.tr("模型"), value: request.modelName)
                    }
                    Section(L10n.tr(request.scope.model == "codex-dictation" && request.scope.target.agentId == "easywork" ? "语音如何处理" : "第三方 AI 如何处理内容")) {
                        Text(request.scope.target.agentId == "antigravity"
                          ? L10n.tr("发送的文字将由这台电脑上的 Antigravity 和当前配置的模型处理，用于生成回复。")
                          : request.scope.model == "codex-dictation"
                          ? (request.scope.target.agentId == "easywork"
                            ? L10n.tr("录音结束后，App 将原录音发送至所选电脑，由电脑本地识别，文字返回草稿。")
                            : L10n.tr("录音结束后，App 将原录音发送至所选电脑。此电脑端连接会使用桌面已有的登录会话，将录音转交 OpenAI 语音转写服务。文字返回草稿，由你确认后发送。"))
                          : L10n.tr("你的文字、图片、文件、问题回答及相关对话上下文将发送至这台电脑，并由电脑端实际配置的第三方 AI 服务处理，用于生成回复、分析附件和执行任务。"))
                        Text(L10n.tr("模型名称不一定代表服务商；请在电脑端确认实际服务商、数据保留、训练用途和处理地区。切换电脑或模型后需要重新允许。选择跟随电脑时，你允许使用该电脑的当前 AI 配置。"))
                        Text(L10n.tr("只发送你有权分享的内容。连接加密不影响 AI 服务读取已发送内容。你可以在设置中撤回许可；撤回不删除已经发送的内容，也不停止电脑上已有任务。"))
                        Link(L10n.tr("阅读隐私政策"), destination: L10n.privacyPolicyURL)
                    }
                    Section {
                        Button(L10n.tr("允许此电脑和模型处理内容"), action: allow)
                            .accessibilityIdentifier("ai-sharing-allow")
                        Button(L10n.tr("暂不允许"), role: .cancel, action: dismiss)
                            .accessibilityIdentifier("ai-sharing-decline")
                    } footer: {
                        Text(L10n.tr("允许后返回原界面，再次点击发送或原操作按钮。当前草稿和附件会保留；本页不会自动发送。"))
                    }
                }
            }.navigationTitle(L10n.tr("AI 数据共享")).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L10n.tr("取消"), action: dismiss) } }
        }.onDisappear(perform: dismiss)
    }
}

struct AISharingSettingsView: View {
  @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    @ObservedObject var store: SessionStore
    var body: some View {
        List {
            Section {
                Text(L10n.tr("发送前由你明确允许所选电脑及其 AI 配置处理文字、图片、文件和对话上下文。本地界面示例不访问 AI 服务。"))
                Link(L10n.tr("隐私政策"), destination: L10n.privacyPolicyURL)
            }
            Section {
                if (store.saved.aiSharingGrants ?? []).isEmpty {
                    Text(L10n.tr("尚未允许共享")).foregroundStyle(.secondary)
                }
                ForEach(store.saved.aiSharingGrants ?? []) { grant in
                    VStack(alignment: .leading, spacing: 8) {
                        Text(grant.computerName).font(.headline)
                        Text(grant.scope.model == "codex-dictation" ? L10n.tr("电脑端转写") : grant.modelName).font(.subheadline)
                        Button(L10n.tr("撤回许可"), role: .destructive) { store.revokeAISharing(grant.id) }
                            .accessibilityIdentifier("ai-sharing-revoke-" + grant.id)
                    }.padding(.vertical, 4)
                }
            } header: {
                Text(L10n.tr("已允许的电脑和模型"))
            } footer: {
                Text(L10n.tr("撤回后，新发送、回答及继续执行操作会再次询问。已经提交的内容和电脑端任务不受撤回影响；请到对应电脑或 AI 服务处理删除和停止请求。"))
            }
        }.navigationTitle(L10n.tr("AI 数据共享")).navigationBarTitleDisplayMode(.inline)
    }
}

struct GenerationSettings: View {
  @AppStorage(L10n.storageKey) private var appLanguage = AppLanguage.system.rawValue
    @ObservedObject var store: SessionStore
    @ObservedObject private var drafts: ComposerDraftStore
    init(store: SessionStore) { self.store = store; drafts = store.drafts }
    private var effortIndex: Binding<Double> {
        Binding(get: { Double(store.availableEfforts.firstIndex(of: store.selectedEffort ?? "") ?? 0) }, set: { value in
            let index = Int(value.rounded())
            if store.availableEfforts.indices.contains(index) { store.effort = store.availableEfforts[index] }
        })
    }
    var body: some View {
        NavigationStack {
            Form {
                if store.selectedThreadId != nil {
                    Section(L10n.tr("电脑当前设置")) {
                        LabeledContent(L10n.tr("模型"), value: store.currentModelLabel).accessibilityIdentifier("current-model")
                        LabeledContent(L10n.tr("推理强度"), value: store.currentEffortLabel).accessibilityIdentifier("current-effort")
                    }
                    Section {
                        Text(L10n.tr("以下选择用于下次发送，发送前不会修改电脑当前设置。"))
                            .font(.caption).foregroundStyle(Palette.secondary)
                    } header: { Text(L10n.tr("下次发送")) }
                }
                if let report = store.runtime?.generationSpeed, report.isValid {
                    Section(L10n.tr("最近一次回复速度")) {
                        LabeledContent(L10n.tr("请求速度"), value: store.speedLabel(report.requested)).accessibilityIdentifier("last-requested-speed")
                        LabeledContent(L10n.tr("实际速度"), value: report.status == "reported" ? store.speedLabel(report.actual) : L10n.tr("未确认")).accessibilityIdentifier("last-actual-speed")
                    }
                }
                Section(L10n.tr("选择模型")) {
                    Picker(L10n.tr("模型"), selection: Binding(get: { store.draft.model ?? store.runtime?.generationSettings?.model ?? store.selectedModel?.id ?? "" }, set: { store.model = $0 })) {
                        Text(L10n.tr("跟随电脑")).tag("")
                        ForEach(store.models) { Text($0.name + ($0.isDefault ? L10n.tr(" · 推荐") : "")).tag($0.id) }
                    }.pickerStyle(.menu).accessibilityIdentifier("model-picker")
                    if store.models.isEmpty { Text(L10n.tr("正在读取电脑的模型列表…")).font(.caption).foregroundStyle(Palette.secondary) }
                }
                Section(L10n.tr("推理强度")) {
                    HStack {
                        Image(systemName: "bolt.fill").foregroundStyle(Color.blue)
                        Text(store.effortLabel(store.selectedEffort)).font(.title3.weight(.semibold)).foregroundStyle(Color.blue)
                        Spacer()
                        Button(L10n.tr("跟随电脑"), systemImage: "arrow.counterclockwise") { store.effort = "" }.labelStyle(.iconOnly)
                            .accessibilityIdentifier("reset-effort")
                    }
                    if store.availableEfforts.count > 1 {
                        Slider(value: effortIndex, in: 0...Double(store.availableEfforts.count - 1), step: 1)
                            .accessibilityIdentifier("effort-slider").accessibilityLabel(L10n.tr("推理强度"))
                    }
                    Picker(L10n.tr("强度"), selection: Binding(get: { store.selectedEffort ?? "" }, set: { store.effort = $0 })) {
                        Text(L10n.tr("跟随电脑")).tag("")
                        ForEach(store.availableEfforts, id: \.self) { Text(store.effortLabel($0)).tag($0) }
                    }.pickerStyle(.menu).accessibilityIdentifier("effort-picker")
                }
                if store.supportsGenerationSpeed {
                    Section(L10n.tr("请求速度")) {
                        if store.availableSpeeds.contains("ultrafast") || (store.availableSpeeds.contains("fast") && !store.availableSpeeds.contains("standard")) {
                            Picker(L10n.tr("速度模式"), selection: Binding(get: { store.selectedSpeed ?? "" }, set: { store.speed = $0 })) {
                                Text(L10n.tr("跟随电脑")).tag("")
                                ForEach(store.availableSpeeds, id: \.self) { Text(store.speedLabel($0)).tag($0) }
                            }.pickerStyle(.menu).accessibilityIdentifier("speed-picker")
                        } else {
                            HStack {
                                Text(L10n.tr("快速模式"))
                                Spacer()
                                NativeGenerationSpeedSwitch(isOn: Binding(get: { store.selectedSpeed == "fast" }, set: { store.speed = $0 ? "fast" : "standard" }))
                                    .fixedSize()
                                    .disabled(!store.availableSpeeds.contains("fast"))
                            }
                        }
                        Button(L10n.tr("跟随电脑速度")) { store.speed = "" }.accessibilityIdentifier("reset-speed")
                        Text(L10n.tr("选择的是请求速度；实际档位以服务方回报为准，未回报或回报不一致时显示未确认。"))
                            .font(.caption).foregroundStyle(Palette.secondary)
                        Text(store.availableSpeeds.contains("fast") ? L10n.tr("加快模型响应，增加用量消耗。") : L10n.tr("当前模型未提供加速模式。"))
                            .font(.caption).foregroundStyle(Palette.secondary)
                    }
                }
                Section(L10n.tr("应如何批准操作？")) {
                    Button { store.permissionMode = "" } label: {
                        HStack { Text(L10n.tr("跟随电脑权限")); Spacer(); if store.selectedPermissionMode == nil { Image(systemName: "checkmark") } }
                    }.foregroundStyle(Palette.secondary).accessibilityIdentifier("permission-default")
                    ForEach(store.permissionOptions) { option in
                        Button { store.permissionMode = option.id } label: {
                            HStack(spacing: 12) {
                                Image(systemName: option.icon).frame(width: 24)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(option.title).font(.body.weight(.medium))
                                    Text(option.detail).font(.caption).foregroundStyle(Palette.secondary)
                                }
                                Spacer(minLength: 0)
                                if store.selectedPermissionMode == option.id { Image(systemName: "checkmark") }
                            }.padding(.vertical, 5)
                        }.foregroundStyle(option.highPrivilege ? Color.orange : Color.primary)
                            .accessibilityIdentifier("permission-" + option.id)
                    }
                }
                Text(L10n.tr("选择会记住，供此客户端的新对话使用。设置随下一条消息或排队消息提交，补充指令沿用当前任务设置。")).font(.caption).foregroundStyle(Palette.secondary)
            }.disabled(!store.canConfigureGeneration)
                .navigationTitle(L10n.tr("模型、推理与权限")).navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L10n.tr("完成")) { store.sheet = nil }.accessibilityIdentifier("generation-done") } }
                .task { await store.loadModels() }
        }.presentationDetents([.large])
    }
}

private struct NativeGenerationSpeedSwitch: UIViewRepresentable {
    @Binding var isOn: Bool
    @Environment(\.isEnabled) private var isEnabled
    final class Coordinator: NSObject {
        var value: Binding<Bool>
        init(_ value: Binding<Bool>) { self.value = value }
        @objc func changed(_ sender: UISwitch) { value.wrappedValue = sender.isOn }
    }
    func makeCoordinator() -> Coordinator { Coordinator($isOn) }
    func makeUIView(context: Context) -> UISwitch {
        let control = UISwitch()
        control.accessibilityIdentifier = "fast-mode-toggle"
        control.accessibilityLabel = L10n.tr("快速模式")
        control.addTarget(context.coordinator, action: #selector(Coordinator.changed(_:)), for: .valueChanged)
        return control
    }
    func updateUIView(_ control: UISwitch, context: Context) {
        context.coordinator.value = $isOn
        control.isEnabled = isEnabled
        control.accessibilityLabel = L10n.tr("快速模式")
        if control.isOn != isOn { control.setOn(isOn, animated: control.window != nil) }
    }
}

/// A single native action surface with the existing SwiftUI label. Touch,
/// assistive input and standard UIControl activation all invoke the same action.
struct NativeContentButton<Content: View>: UIViewRepresentable {
    let identifier: String
    let label: String
    var value: String? = nil
    var selected = false
    @ViewBuilder let content: () -> Content
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    final class Control: UIButton {
        var hosted: (UIView & UIContentView)?
        override var intrinsicContentSize: CGSize { hosted?.intrinsicContentSize ?? super.intrinsicContentSize }
        override func layoutSubviews() { super.layoutSubviews();hosted?.frame=bounds }
        override var isHighlighted: Bool { didSet { hosted?.alpha=isHighlighted ? 0.75 : 1 } }
    }
    final class Coordinator: NSObject {
        var action: () -> Void
        init(action: @escaping () -> Void) { self.action=action }
        @objc func activate(_ sender: UIButton) {
            guard sender.isEnabled,sender.window != nil else { return }
            action()
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator(action:action) }
    func makeUIView(context: Context) -> Control {
        // SwiftUI draws the complete row, including its selected background.
        // A custom button avoids UIKit's system selected-state paint covering it.
        let control=Control(type:.custom)
        control.addTarget(context.coordinator,action:#selector(Coordinator.activate(_:)),for:.touchUpInside)
        return control
    }
    func updateUIView(_ control: Control,context: Context) {
        context.coordinator.action=action
        control.isEnabled=isEnabled
        control.isAccessibilityElement=true
        control.accessibilityIdentifier=identifier
        control.accessibilityLabel=label
        control.accessibilityValue=value
        control.isSelected=selected
        var traits=control.accessibilityTraits
        if selected { traits.insert(.selected) }
        else { traits.remove(.selected) }
        // Explicit traits retain UIKit's disabled flag after isEnabled changes.
        // Keep assistive input in sync with the actual control and its guards.
        if control.isEnabled { traits.remove(.notEnabled) }
        else { traits.insert(.notEnabled) }
        traits.insert(.button)
        control.accessibilityTraits=traits
        let configuration=UIHostingConfiguration { content().allowsHitTesting(false).accessibilityHidden(true) }.margins(.all,0)
        if let hosted=control.hosted { hosted.configuration=configuration }
        else {
            let hosted=configuration.makeContentView()
            hosted.isUserInteractionEnabled=false
            control.addSubview(hosted);control.hosted=hosted
        }
        control.invalidateIntrinsicContentSize()
    }
    func sizeThatFits(_ proposal: ProposedViewSize,uiView: Control,context: Context) -> CGSize? {
        let width=proposal.width ?? max(44,uiView.intrinsicContentSize.width)
        let size=uiView.hosted?.systemLayoutSizeFitting(CGSize(width:width,height:0),withHorizontalFittingPriority:.required,verticalFittingPriority:.fittingSizeLevel) ?? .zero
        return CGSize(width:width,height:max(44,size.height))
    }
}

/// Standard controls keep generated-suggestion actions available to UIKit assistive input.
/// The action remains the same local draft operation owned by the SwiftUI caller.
struct NativeSuggestionButton: UIViewRepresentable {
    let title: String
    let identifier: String
    var secondary = false
    var filled = false
    var symbol: String? = nil
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    final class Coordinator: NSObject {
        var action: () -> Void
        init(action: @escaping () -> Void) { self.action = action }
        @objc func activate(_ sender: UIButton) {
            guard sender.isEnabled, sender.window != nil else { return }
            action()
        }
    }
    func makeCoordinator() -> Coordinator { Coordinator(action: action) }
    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(type: .system)
        button.addTarget(context.coordinator, action: #selector(Coordinator.activate(_:)), for: .touchUpInside)
        return button
    }
    func updateUIView(_ button: UIButton, context: Context) {
        context.coordinator.action = action
        button.isEnabled = isEnabled
        button.accessibilityIdentifier = identifier
        button.accessibilityLabel = title
        var configuration = filled ? UIButton.Configuration.filled() : .plain()
        configuration.title = title
        configuration.image = symbol.flatMap(UIImage.init(systemName:))
        configuration.imagePadding = 4
        configuration.baseForegroundColor = filled ? .systemBackground : secondary ? .secondaryLabel : .label
        if filled { configuration.baseBackgroundColor = .label }
        configuration.contentInsets = NSDirectionalEdgeInsets(top: 10, leading: 8, bottom: 10, trailing: 8)
        configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var result = attributes
            result.font = UIFont.preferredFont(forTextStyle: .subheadline)
            return result
        }
        button.configuration = configuration
        button.titleLabel?.adjustsFontForContentSizeCategory = true
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIButton, context: Context) -> CGSize? {
        let intrinsic = uiView.intrinsicContentSize
        return CGSize(width: proposal.width ?? max(44, intrinsic.width), height: max(44, intrinsic.height))
    }
}

/// Shared discovery configuration for Codex and EasyWork. Saving grants only a
/// bounded read of the specified subnet; each computer keeps its own pairing.
struct OfficeDiscoverySection: View {
    @ObservedObject var store: SessionStore
    @ObservedObject private var discovery = OfficeHostDiscovery.shared
    var body: some View {
        Section {
            if !discovery.scopes.isEmpty {
                if discovery.searching {
                    ProgressView(value: Double(discovery.completed), total: Double(max(1, discovery.total)))
                    Text(L10n.tr("正在查找办公室电脑…") + " \(discovery.completed)/\(discovery.total)")
                        .accessibilityIdentifier("office-discovery-progress")
                    Button(L10n.tr("停止查找")) { discovery.stop() }.accessibilityIdentifier("office-discovery-stop")
                } else if discovery.total > 0 {
                    Text(discovery.completed < discovery.total
                        ? L10n.tr("已停止") + " \(discovery.completed)/\(discovery.total)"
                        : L10n.tr("本轮查找已结束；未找到时请检查手机 VPN、子网路由及电脑 Host。"))
                        .font(.caption).foregroundStyle(.secondary)
                        .accessibilityIdentifier("office-discovery-progress")
                }
            } else {
                Text(L10n.tr("尚未取得可查找的网络。请先通过已有连接连上一次电脑，自动学习网络；电脑与手机连接程序需支持此功能。"))
                    .font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("office-discovery-awaiting-network")
            }
            if !discovery.searching {
                Button(L10n.tr("重新查找")) { discovery.start(store) }.accessibilityIdentifier("office-discovery-retry")
            }
        } header: { Text(L10n.tr("自动查找网络中的电脑")) } footer: {
            Text(L10n.tr("网络范围由当前局域网和已授权电脑自动提供，无需填写地址。查找可随时停止，已有记录和授权不会改变。"))
        }
    }
}

struct AntigravityDesktopView: View {
  let host: Client
  @ObservedObject var store: SessionStore
  @State private var snapshot: AntigravityDesktopSnapshot?
  @State private var directory: AntigravityDesktopDirectory?
  @State private var selection: String?
  @State private var drafts: [String: String] = [:]
  @State private var recovered: [String: AntigravityDesktopReceipt] = [:]
  @State private var sharingRequest: AISharingRequest?
  @State private var connectionFailure: String?
  @State private var sendFailure: String?
  @State private var refreshing = false
  @State private var sending = false

  private func conversationID(_ value: AntigravityDesktopSnapshot) -> String? {
    value.connectionMode == .bound ? value.conversationId : selection
  }

  private func waitingKey(_ value: AntigravityDesktopSnapshot, _ conversation: String) -> String {
    let target = value.target
    if value.connectionMode == .bound {
      // Retain the key used by previously installed v1 clients.
      return "antigravity.pending.\(target.hostId).\(target.runtimeId).\(conversation)"
    }
    return "antigravity.pending.v2.\(target.hostId).\(target.workspaceId).\(target.runtimeId).\(conversation)"
  }

  private func waitingID(_ key: String) -> String? {
    let defaults = UserDefaults.standard
    if let data = defaults.data(forKey: key) {
      return (try? JSONDecoder().decode(AntigravityDesktopSend.self, from: data))?.operationId
    }
    return defaults.string(forKey: key)
  }

  private func endWaiting(_ key: String, _ operationId: String) {
    let defaults = UserDefaults.standard
    defaults.set(defaults.object(forKey: key), forKey: "\(key).detached.\(operationId)")
    defaults.removeObject(forKey: key)
  }

  private func canSend(
    _ value: AntigravityDesktopSnapshot, _ conversation: String, directory: AntigravityDesktopDirectory?
  ) -> Bool {
    guard value.ready else { return false }
    if value.connectionMode == .bound {
      return value.phase == "idle" && !value.pending
    }
    return directory?.ready == true
      && directory?.activeConversations.contains { $0.id == conversation && $0.runState == "RUN_STATE_IDLE" } == true
      && !value.operations.contains {
        $0.conversationId == conversation && $0.completion == nil
      }
  }

  private func receipts(_ value: AntigravityDesktopSnapshot, _ conversation: String) -> [AntigravityDesktopReceipt] {
    let current = value.operations.filter { $0.conversationId == conversation }
    let currentIDs = Set(current.map(\.id))
    let recoveredMissing = recovered.values.filter {
      $0.conversationId == conversation && !currentIDs.contains($0.id)
    }
    return current + recoveredMissing.sorted { $0.id < $1.id }
  }

  private func scope(_ value: AntigravityDesktopSnapshot) -> AISharingScope {
    AISharingScope(target: value.target, model: "follow-computer")
  }

  var body: some View {
    Form {
      if let value = snapshot {
        Section {
          if value.connectionMode == .machine {
            let available = directory?.activeConversations ?? []
            if directory?.ready != true || available.isEmpty {
              Text(L10n.tr(directory?.ready == true ? "没有可用的 Antigravity 会话" : "连接中"))
            } else {
              Picker(L10n.tr("会话"), selection: Binding(
                get: { selection },
                set: { selected in
                  guard let selected, available.contains(where: { $0.id == selected }),
                    snapshot?.target == value.target else { return }
                  selection = selected
                  store.rememberAntigravityConversation(selected, for: value.target)
                })) {
                ForEach(available) { conversation in
                  Text(conversation.title?.isEmpty == false ? conversation.title ?? conversation.id : conversation.id)
                    .tag(Optional(conversation.id))
                    .accessibilityIdentifier("antigravity-conversation-\(conversation.id)")
                }
              }
              .pickerStyle(.navigationLink)
              .disabled(sending)
              .accessibilityIdentifier("antigravity-conversation-picker")
            }
          } else if let id = value.conversationId {
            Text(id).font(.footnote.monospaced()).textSelection(.enabled)
          }
          if let conversation = conversationID(value) {
            let ready = canSend(value, conversation, directory: directory)
            Text(!value.ready ? L10n.tr("连接中") :
              ready ? L10n.tr("空闲") :
              value.phase == "unknown" ? L10n.tr("结果未知") : L10n.tr("运行中"))
          }
        }
        if let conversation = conversationID(value) {
          let key = waitingKey(value, conversation)
          let message = drafts[key, default: ""]
          let displayedReceipts = receipts(value, conversation)
          Section {
            TextField(L10n.tr("输入消息"), text: Binding(
              get: { drafts[key, default: ""] },
              set: { drafts[key] = $0; sendFailure = nil }), axis: .vertical)
              .accessibilityIdentifier("antigravity-message")
            Button(L10n.tr("发送系统消息")) { Task { await send(to: value, conversation: conversation) } }
              .accessibilityIdentifier("antigravity-send")
              .disabled(sending || connectionFailure != nil || !canSend(value, conversation, directory: directory)
                || UserDefaults.standard.object(forKey: key) != nil
                || message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || message.utf16.count > 4000)
            if let id = waitingID(key), !displayedReceipts.contains(where: { $0.id == id }) {
              Text(L10n.tr("结果未知"))
              Button(L10n.tr("结束等待"), role: .cancel) {
                endWaiting(key, id)
                Task { await refresh() }
              }.disabled(sending)
            }
          }
          Section(L10n.tr("发送记录")) {
            ForEach(displayedReceipts) { receipt in
              VStack(alignment: .leading, spacing: 8) {
                Text(receipt.state == "completed" ? L10n.tr("已完成") :
                      receipt.state == "uncertain" ? L10n.tr("结果未知") :
                      receipt.state == "failed" ? L10n.tr("失败") :
                      receipt.state == "interrupted" ? L10n.tr("已中断") : L10n.tr("运行中"))
                if let reply = receipt.completion?.reply, !reply.isEmpty { Text(reply).textSelection(.enabled) }
              }.accessibilityIdentifier("antigravity-receipt")
            }
          }
        }
      } else if connectionFailure == nil {
        ProgressView(L10n.tr("连接中"))
      }
      if let sendFailure { Text(sendFailure).foregroundStyle(.secondary) }
      if let connectionFailure { Text(connectionFailure).foregroundStyle(.secondary) }
    }
    .navigationTitle("Antigravity")
    .onChange(of: selection) { _, _ in sendFailure = nil }
    .sheet(item: $sharingRequest) { request in
      AISharingConsentView(request: request, allow: {
        if let snapshot, store.client?.id == host.id, request.scope == scope(snapshot) {
          store.recordAISharingGrant(request)
        }
        sharingRequest = nil
      }, dismiss: { sharingRequest = nil })
    }
    .refreshable { await refresh() }
    .task {
      while !Task.isCancelled {
        await refresh()
        try? await Task.sleep(for: .seconds(2))
      }
    }
  }

  private func refresh() async {
    guard !refreshing else { return }
    refreshing = true
    defer { refreshing = false }
    do {
      let value = try await HostService.antigravitySnapshot(host)
      let catalog = value.connectionMode == .machine
        ? try await HostService.antigravityDirectory(host) : nil
      try Task.checkCancellation()
      if let previous = snapshot, previous.target != value.target || previous.connectionMode != value.connectionMode {
        selection = nil
        recovered = [:]
      }
      if let catalog, catalog.ready {
        selection = catalog.preferredConversation(
          current: selection, remembered: store.lastAntigravityConversation(for: value.target))
        if let selection { store.rememberAntigravityConversation(selection, for: value.target) }
      }
      directory = catalog
      snapshot = value
      if let conversation = conversationID(value) {
        let key = waitingKey(value, conversation)
        if let id = waitingID(key) {
          let record = try await HostService.antigravitySnapshot(host, operationId: id)
          guard record.target == value.target, record.connectionMode == value.connectionMode,
            record.conversationId == value.conversationId else { throw HostServiceError.wrongHost }
          guard record.operations.count <= 1,
            record.operations.allSatisfy({ $0.id == id && $0.conversationId == conversation })
          else { throw HostServiceError.invalidResponse }
          if let receipt = record.operations.first, waitingID(key) == id {
            recovered[id] = receipt
            if receipt.completion != nil { UserDefaults.standard.removeObject(forKey: key) }
          }
        }
      }
      connectionFailure = nil
    } catch is CancellationError {
      return
    } catch {
      connectionFailure = error.localizedDescription
    }
  }

  private func send(to value: AntigravityDesktopSnapshot, conversation: String) async {
    let key = waitingKey(value, conversation)
    let message = drafts[key, default: ""]
    let sharingScope = scope(value)
    guard !sending, store.client?.id == host.id, conversationID(value) == conversation,
      canSend(value, conversation, directory: directory), UserDefaults.standard.object(forKey: key) == nil,
      !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, message.utf16.count <= 4000
    else { return }
    if store.saved.aiSharingGrants?.contains(where: { $0.scope == sharingScope }) != true {
      sharingRequest = AISharingRequest(scope: sharingScope, targetKey: key,
        computerName: host.displayName, agentName: "Antigravity", modelName: L10n.tr("跟随电脑端配置"))
      return
    }

    sending = true
    defer { sending = false }
    sendFailure = nil
    do {
      let fresh = try await HostService.antigravitySnapshot(host)
      guard fresh.target == value.target, fresh.connectionMode == value.connectionMode,
        fresh.conversationId == value.conversationId else { throw HostServiceError.wrongHost }
      let catalog = fresh.connectionMode == .machine
        ? try await HostService.antigravityDirectory(host) : nil
      try Task.checkCancellation()
      guard store.client?.id == host.id, snapshot?.target == value.target,
        snapshot?.connectionMode == value.connectionMode, conversationID(value) == conversation,
        UserDefaults.standard.object(forKey: key) == nil,
        store.saved.aiSharingGrants?.contains(where: { $0.scope == sharingScope }) == true
      else { throw HostServiceError.wrongHost }
      guard canSend(fresh, conversation, directory: catalog) else {
        throw HostServiceError.message(L10n.tr("Antigravity 会话暂不可发送，请刷新后重试。"))
      }
      let operation = AntigravityDesktopSend(operationId: UUID().uuidString.lowercased(),
        target: value.target, mode: value.connectionMode, conversationId: conversation, text: message)
      let payload = try operation.payload()
      UserDefaults.standard.set(try JSONEncoder().encode(operation), forKey: key)
      let receipt: AntigravityDesktopReceipt = try await HostService.post(host, "v1/antigravity", payload)
      guard receipt.id == operation.operationId, receipt.conversationId == conversation else {
        throw HostServiceError.invalidResponse
      }
      recovered[receipt.id] = receipt
      if drafts[key] == message { drafts.removeValue(forKey: key) }
      if receipt.completion != nil { UserDefaults.standard.removeObject(forKey: key) }
    } catch {
      sendFailure = error.localizedDescription
    }
    await refresh()
  }
}
