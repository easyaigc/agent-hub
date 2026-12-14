import SwiftUI

struct RelaySettingsView: View {
  @ObservedObject var store: SessionStore
  @ObservedObject private var relay = RelaySettingsStore.shared

  @State private var selectedMode: RelayNetworkMode = .direct
  @State private var relayUrl = ""
  @State private var roomSecret = ""
  @State private var accessToken = ""
  @State private var inviteInput = ""
  @State private var scanningInvite = false
  @State private var noticeMessage: String?
  @State private var errorMessage: String?
  @State private var pairingTarget: RelayHostPresence?

  var body: some View {
    Form {
      Section {
        Picker(L10n.tr("网络模式"), selection: $selectedMode) {
          ForEach(RelayNetworkMode.allCases, id: \.self) { mode in
            Text(mode.title).tag(mode)
          }
        }
        .pickerStyle(.segmented)
        .accessibilityIdentifier("relay-network-mode-picker")
        Text(selectedMode.subtitle)
          .font(.footnote)
          .foregroundStyle(Palette.secondary)
      } header: {
        Text(L10n.tr("连接模式"))
      }

      Section {
        TextField("ahrelay://v1?relay=...", text: $inviteInput)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .privacySensitive()
          .accessibilityIdentifier("relay-invite-input")
        HStack {
          Button(L10n.tr("粘贴并导入")) {
            let clip = UIPasteboard.general.string ?? inviteInput
            importInvite(clip)
          }
          .accessibilityIdentifier("relay-invite-paste")
          Spacer()
          if !inviteInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Button(L10n.tr("导入输入链接")) {
              importInvite(inviteInput)
            }
            .accessibilityIdentifier("relay-invite-apply")
          }
          if ClientQRScanner.isAvailable {
            Button {
              scanningInvite = true
            } label: {
              Image(systemName: "qrcode.viewfinder")
            }
            .accessibilityIdentifier("relay-invite-scan")
          }
        }
        if relay.hasRoomSecret && !relay.relayUrl.isEmpty {
          Button(L10n.tr("复制房间邀请链接"), systemImage: "doc.on.doc") {
            do {
              let uri = try relay.exportInviteUri()
              UIPasteboard.general.string = uri
              noticeMessage = L10n.tr("已复制 ahrelay://v1 邀请链接（含房间口令，请仅分享给自己的设备）")
              errorMessage = nil
            } catch {
              errorMessage = error.localizedDescription
            }
          }
          .accessibilityIdentifier("relay-invite-export")
        }
      } header: {
        Text(L10n.tr("一键导入房间邀请"))
      } footer: {
        Text(L10n.tr("可在电脑端桌面管理器「本机服务 → 中继模式」生成并复制 ahrelay://v1 邀请链接或扫码导入。"))
      }

      Section {
        TextField("https://relay.example.com", text: $relayUrl)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .keyboardType(.URL)
          .accessibilityIdentifier("relay-url-field")
        HStack {
          SecureField(L10n.tr("房间口令（至少 16 字节高熵随机串）"), text: $roomSecret)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityIdentifier("relay-room-secret-field")
          Button(L10n.tr("随机生成")) {
            roomSecret = RelayCodec.generateStrongRoomSecret()
          }
          .buttonStyle(.borderless)
          .accessibilityIdentifier("relay-generate-secret")
        }
        SecureField(L10n.tr("网关访问令牌（可选，服务端开启鉴权时必填）"), text: $accessToken)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .accessibilityIdentifier("relay-access-token-field")
        if let previewRoomId = derivedRoomIdPreview {
          LabeledContent(L10n.tr("派生房间 ID")) {
            Text(String(previewRoomId.prefix(16)) + "…")
              .font(.caption.monospaced())
              .foregroundStyle(Palette.secondary)
          }
        }
      } header: {
        Text(L10n.tr("中继服务与隔离房间"))
      } footer: {
        Text(L10n.tr("房间口令与访问令牌仅保存在 iOS Keychain，永不发送给中继网关；同一中继服务下不同房间完全端到端隔离。"))
      }

      Section {
        Button {
          Task { await testRelay() }
        } label: {
          HStack {
            Text(L10n.tr("测试中继连接"))
            Spacer()
            if relay.testing {
              ProgressView()
            } else if let ms = relay.lastTestLatencyMs {
              Text("\(ms) ms")
                .font(.footnote.monospacedDigit())
                .foregroundStyle(.green)
            }
          }
        }
        .disabled(relay.testing)
        .accessibilityIdentifier("relay-test-button")

        Button(L10n.tr("保存配置")) {
          saveConfig()
        }
        .accessibilityIdentifier("relay-save-button")
      }

      if let noticeMessage {
        Section {
          Text(noticeMessage)
            .font(.footnote)
            .foregroundStyle(.green)
            .accessibilityIdentifier("relay-notice")
        }
      }

      if let errorMessage {
        Section {
          Text(errorMessage)
            .font(.footnote)
            .foregroundStyle(.red)
            .accessibilityIdentifier("relay-error")
        }
      }

      if relay.hasRoomSecret && !relay.relayUrl.isEmpty {
        Section {
          if relay.onlinePeers.isEmpty {
            Text(relay.discovering ? L10n.tr("正在刷新房间内在线电脑…") : L10n.tr("当前房间暂无在线电脑，请确认电脑端已开启中继模式并加入同一房间。"))
              .font(.footnote)
              .foregroundStyle(Palette.secondary)
          } else {
            ForEach(relay.onlinePeers) { peer in
              let saved = store.saved.clients.first(where: { $0.id == peer.hostId })
              let relayBound = saved?.relayRoute?.active == true
                && saved?.relayRoute?.relayUrl == relay.relayUrl
                && saved?.relayRoute?.roomId == relay.roomId
              Button {
                if store.attachRelayRouteIfVerified(peer) {
                  noticeMessage = L10n.tr("已为「\(peer.displayName)」启用当前中继房间并切换连接")
                } else {
                  pairingTarget = peer
                }
              } label: {
                HStack {
                  VStack(alignment: .leading, spacing: 3) {
                    Text(peer.displayName)
                      .font(.body.weight(.medium))
                      .foregroundStyle(Color.primary)
                    Text("SHA-256: \(peer.fingerprint.prefix(12))… · \(relayBound ? L10n.tr("已配对 · 中继就绪") : (saved != nil ? L10n.tr("已配对 · 点选绑定中继") : L10n.tr("点选核对并配对")))")
                      .font(.caption.monospaced())
                      .foregroundStyle(Palette.secondary)
                  }
                  Spacer()
                  Text(L10n.tr("中继 E2EE"))
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.accentColor.opacity(0.14))
                    .foregroundStyle(Color.accentColor)
                    .clipShape(Capsule())
                }
              }
              .accessibilityIdentifier("relay-peer-\(peer.hostId)")
            }
          }
          Button(L10n.tr("刷新中继房间电脑"), systemImage: "arrow.clockwise") {
            Task { await relay.refreshOnlinePeers() }
          }
          .disabled(relay.discovering)
          .accessibilityIdentifier("relay-refresh-peers")
        } header: {
          Text(L10n.tr("房间在线电脑"))
        }
      }
    }
    .navigationTitle(L10n.tr("中继与网络模式"))
    .navigationBarTitleDisplayMode(.inline)
    .onAppear {
      relay.reload()
      selectedMode = relay.networkMode
      relayUrl = relay.relayUrl
      roomSecret = relay.currentRoomSecret
      accessToken = relay.currentAccessToken
    }
    .sheet(isPresented: $scanningInvite) {
      ClientQRScanner { scanned in
        scanningInvite = false
        inviteInput = scanned
        importInvite(scanned)
      }.ignoresSafeArea()
    }
    .sheet(item: $pairingTarget) { peer in
      RelayHostPairingSheet(store: store, peer: peer) {
        pairingTarget = nil
      }
    }
  }

  private var derivedRoomIdPreview: String? {
    guard let origin = try? RelayCodec.canonicalRelayOrigin(relayUrl),
          let keys = try? RelayCrypto.deriveRoomKeys(roomSecret: roomSecret, canonicalOrigin: origin) else {
      return nil
    }
    return keys.roomId
  }

  private func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
  }

  private func importInvite(_ raw: String) {
    dismissKeyboard()
    do {
      let nextMode: RelayNetworkMode = selectedMode == .direct ? .hybrid : selectedMode
      let invite = try relay.importInviteUri(raw, switchModeTo: nextMode)
      selectedMode = relay.networkMode
      relayUrl = invite.relayUrl
      roomSecret = invite.roomSecret
      accessToken = invite.accessToken ?? ""
      inviteInput = ""
      errorMessage = nil
      noticeMessage = L10n.tr("已导入中继房间配置并切换到「\(selectedMode.title)」")
      Task { await relay.refreshOnlinePeers() }
    } catch {
      errorMessage = error.localizedDescription
      noticeMessage = nil
    }
  }

  private func saveConfig() {
    dismissKeyboard()
    do {
      try relay.save(
        networkMode: selectedMode,
        relayUrl: relayUrl,
        roomSecret: roomSecret,
        accessToken: accessToken
      )
      errorMessage = nil
      noticeMessage = L10n.tr("已保存网络配置（\(selectedMode.title)）")
      if selectedMode != .direct {
        Task { await relay.refreshOnlinePeers() }
      }
    } catch {
      errorMessage = error.localizedDescription
      noticeMessage = nil
    }
  }

  private func testRelay() async {
    do {
      let result = try await relay.testConnection(
        relayUrl: relayUrl,
        roomSecret: roomSecret,
        accessToken: accessToken
      )
      errorMessage = nil
      noticeMessage = L10n.tr("中继连通正常（\(result.latencyMs) ms），房间在线电脑：\(result.peers.count) 台")
    } catch {
      errorMessage = error.localizedDescription
      noticeMessage = nil
    }
  }
}

struct RelayHostPairingSheet: View {
  @ObservedObject var store: SessionStore
  let peer: RelayHostPresence
  let onDone: () -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var hostName = ""
  @State private var hostKey = ""
  @State private var fingerprintConfirmed = false
  @State private var pairing = false
  @State private var errorMessage: String?

  var body: some View {
    NavigationStack {
      Form {
        Section(L10n.tr("带外指纹核对（必选）")) {
          LabeledContent(L10n.tr("电脑名称"), value: peer.displayName)
          LabeledContent("Host ID") {
            Text(peer.hostId)
              .font(.caption.monospaced())
              .foregroundStyle(Palette.secondary)
          }
          VStack(alignment: .leading, spacing: 6) {
            Text(L10n.tr("叶证书 DER SHA-256 指纹"))
              .font(.caption)
              .foregroundStyle(Palette.secondary)
            Text(peer.fingerprint.lowercased())
              .font(.caption.monospaced())
              .textSelection(.enabled)
              .accessibilityIdentifier("relay-pair-fingerprint")
          }
          Toggle(L10n.tr("我已在电脑端独立核对以上证书指纹一致"), isOn: $fingerprintConfirmed)
            .accessibilityIdentifier("relay-pair-oob-toggle")
        }

        Section(L10n.tr("授权凭据")) {
          TextField(L10n.tr("自定义名称（可选）"), text: $hostName)
            .accessibilityIdentifier("relay-pair-name")
          SecureField(L10n.tr("授权码或 Host Key"), text: $hostKey)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityIdentifier("relay-pair-key")
        }

        if let errorMessage {
          Section {
            Text(errorMessage)
              .font(.footnote)
              .foregroundStyle(.red)
              .accessibilityIdentifier("relay-pair-error")
          }
        }

        Section {
          Button {
            Task { await submitPair() }
          } label: {
            HStack {
              Spacer()
              if pairing {
                ProgressView()
                Text(L10n.tr("正在经中继 E2EE 配对…"))
              } else {
                Text(L10n.tr("确认指纹并配对"))
              }
              Spacer()
            }
          }
          .disabled(pairing || !fingerprintConfirmed || hostKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          .accessibilityIdentifier("relay-pair-submit")
        }
      }
      .navigationTitle(L10n.tr("经中继配对电脑"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(L10n.tr("取消")) {
            dismiss()
            onDone()
          }.disabled(pairing)
        }
      }
    }
    .interactiveDismissDisabled(pairing)
  }

  private func submitPair() async {
    pairing = true
    errorMessage = nil
    defer { pairing = false }
    do {
      try await store.addCodexRelay(
        presence: peer,
        hostKey: hostKey,
        confirmedFingerprint: fingerprintConfirmed ? peer.fingerprint : "",
        name: hostName
      )
      dismiss()
      onDone()
    } catch {
      errorMessage = error.localizedDescription
    }
  }
}

/// Embedded inside AddClientView's `.discovery` section when Relay is active.
struct RelayRoomDiscoverySection: View {
  @ObservedObject var store: SessionStore
  @ObservedObject private var relay = RelaySettingsStore.shared
  @State private var pairingTarget: RelayHostPresence?

  var body: some View {
    if relay.networkMode != .direct && relay.hasRoomSecret && !relay.relayUrl.isEmpty {
      Section {
        if relay.onlinePeers.isEmpty {
          Text(relay.discovering ? L10n.tr("正在查找中继房间内的电脑…") : L10n.tr("中继房间暂无在线电脑"))
            .font(.footnote)
            .foregroundStyle(Palette.secondary)
        } else {
          ForEach(relay.onlinePeers) { peer in
            let saved = store.saved.clients.first(where: { $0.id == peer.hostId })
            let relayBound = saved?.relayRoute?.active == true
              && saved?.relayRoute?.relayUrl == relay.relayUrl
              && saved?.relayRoute?.roomId == relay.roomId
            Button {
              if !store.attachRelayRouteIfVerified(peer) {
                pairingTarget = peer
              }
            } label: {
              HStack {
                VStack(alignment: .leading, spacing: 2) {
                  Text(peer.displayName)
                    .foregroundStyle(Color.primary)
                  Text("中继房间 · \(peer.fingerprint.prefix(8)) · \(relayBound ? L10n.tr("已配对 · 中继就绪") : (saved != nil ? L10n.tr("已配对 · 点选绑定中继") : L10n.tr("点选配对")))")
                    .font(.caption)
                    .foregroundStyle(Palette.secondary)
                }
                Spacer()
                Text(L10n.tr("中继"))
                  .font(.caption2.weight(.semibold))
                  .padding(.horizontal, 6)
                  .padding(.vertical, 2)
                  .background(Color.accentColor.opacity(0.14))
                  .foregroundStyle(Color.accentColor)
                  .clipShape(Capsule())
              }
            }
            .accessibilityIdentifier("discovery-relay-peer-\(peer.hostId)")
          }
        }
        Button(L10n.tr("刷新中继房间"), systemImage: "antenna.radiowaves.left.and.right") {
          Task { await relay.refreshOnlinePeers() }
        }
        .disabled(relay.discovering)
        .accessibilityIdentifier("discovery-refresh-relay")
      } header: {
        Text(L10n.tr("中继房间电脑（\(relay.networkMode.title)）"))
      }
      .task { await relay.refreshOnlinePeers() }
      .sheet(item: $pairingTarget) { peer in
        RelayHostPairingSheet(store: store, peer: peer) {
          pairingTarget = nil
        }
      }
    }
  }
}
