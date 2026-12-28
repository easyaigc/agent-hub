import { useEffect, useState } from 'react';
import type { NetworkMode } from '@codex-manage/protocol';
import type {
  CompanionStatusDto,
  DiagnosticEntryDto,
  InstallableAgentId,
  LocalInstallationDto,
  NetworkModeSnapshotDto,
  RelayConnectionTestResultDto,
  UpdateNetworkModeInputDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { AntigravityIcon, CodexIcon, EasyWorkIcon } from './BrandIcons.js';
import { FingerprintGroups } from './HostDetailDrawer.js';

interface Props {
  installRecovery: React.ReactNode;
  installation: LocalInstallationDto | null;
  networkSnapshot: NetworkModeSnapshotDto | null;
  diagnostics: readonly DiagnosticEntryDto[];
  busyAction: string | null;
  onToggleListening: (enabled: boolean) => void;
  onToggleAutostart: (enabled: boolean) => void;
  onUpdateNetworkMode: (input: UpdateNetworkModeInputDto) => Promise<NetworkModeSnapshotDto>;
  onOpenInstall: () => void;
  onUninstallHost: (purgeState: boolean) => void;
  onOpenEasyWork: () => void;
  onOpenAntigravity: () => Promise<void>;
  onOpenAgentInstall: (agentId: InstallableAgentId) => void;
  onOpenAgentSetup: (agentId: InstallableAgentId) => void;
  onOpenInstalledAgentApp: (agentId: InstallableAgentId) => void;
  onExportDiagnostics: () => void;
}

function bonjourPhaseLabel(phase: string | null): string {
  switch (phase) {
    case 'announced-local':
      return '局域网广播中';
    case 'starting':
      return '启动中';
    case 'probing':
      return '探测中';
    case 'waiting-addresses':
      return '等待私网地址';
    case 'retry-wait':
      return '重试等待中';
    case 'closing':
      return '正在停止';
    case 'stop-unconfirmed':
      return '停止待确认';
    case 'closed':
      return '已停止';
    default:
      return '未广播';
  }
}

function autostartMatrixDescription(inst: LocalInstallationDto): {
  sessionText: string;
  nextLoginText: string;
} {
  switch (inst.autostartMode) {
    case 'system-managed-autostart':
      return {
        sessionText: '系统托管运行，允许正常故障恢复',
        nextLoginText: '自动启用',
      };
    case 'session-only':
      return {
        sessionText: '仅在当前主动开启的会话中运行',
        nextLoginText: '等待手动开启',
      };
    case 'stopped-autostart-suspended':
      return {
        sessionText: '已停止，登录自启暂挂（偏好已保留）',
        nextLoginText: '继续停止，手动开启后恢复自启',
      };
    default:
      return {
        sessionText: '已停止',
        nextLoginText: '继续停止',
      };
  }
}

export function LocalServicePage({
  installRecovery,
  installation,
  networkSnapshot,
  diagnostics,
  busyAction,
  onToggleListening,
  onToggleAutostart,
  onUpdateNetworkMode,
  onOpenInstall,
  onUninstallHost,
  onOpenEasyWork,
  onOpenAntigravity,
  onOpenAgentInstall,
  onOpenAgentSetup,
  onOpenInstalledAgentApp,
  onExportDiagnostics,
}: Props) {
  const [agyGuide, setAgyGuide] = useState<{
    installed: boolean;
    configured: boolean;
    sidecarReady: boolean;
    summary: string;
    agentPrompt: string;
    steps: readonly string[];
  } | null>(null);
  const [copiedFp, setCopiedFp] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [companion, setCompanion] = useState<CompanionStatusDto | null>(null);
  const [syncingCompanion, setSyncingCompanion] = useState(false);
  const [companionNotice, setCompanionNotice] = useState<string | null>(null);
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false);

  // Tri-mode network & relay config form state
  const [draftMode, setDraftMode] = useState<NetworkMode>(
    networkSnapshot?.config.networkMode ?? 'direct',
  );
  const [draftRelayUrl, setDraftRelayUrl] = useState(networkSnapshot?.config.relayUrl ?? '');
  const [draftRoomSecret, setDraftRoomSecret] = useState('');
  const [draftAccessToken, setDraftAccessToken] = useState('');
  const [inviteUriInput, setInviteUriInput] = useState('');
  const [showInviteImport, setShowInviteImport] = useState(false);
  const [savingNetwork, setSavingNetwork] = useState(false);
  const [testingRelay, setTestingRelay] = useState(false);
  const [relayTestResult, setRelayTestResult] = useState<RelayConnectionTestResultDto | null>(null);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  useEffect(() => {
    if (!networkSnapshot) return;
    setDraftMode(networkSnapshot.config.networkMode);
    setDraftRelayUrl(networkSnapshot.config.relayUrl ?? '');
  }, [
    networkSnapshot?.config.configRevision,
    networkSnapshot?.config.networkMode,
    networkSnapshot?.config.relayUrl,
  ]);

  useEffect(() => {
    void window.hostDesktop.getAntigravityGuide().then(setAgyGuide);
    void window.hostDesktop.getCompanionStatus().then(setCompanion);
  }, [installation?.checkedAt]);

  const handleInstallCompanion = async () => {
    setSyncingCompanion(true);
    setCompanionNotice(null);
    try {
      const res = await window.hostDesktop.installCompanion();
      setCompanion(res.status);
      const parts: string[] = [];
      if (res.changedCli) parts.push('agent-hub CLI 已更新');
      if (res.updatedSkills.length > 0)
        parts.push(`SKILL 已同步（${res.updatedSkills.join(' / ')}）`);
      setCompanionNotice(
        res.status.needsSync || !parts.length ? res.status.summary : parts.join('，'),
      );
    } catch (err) {
      setCompanionNotice(
        err instanceof Error ? `同步失败：${err.message}` : '同步失败，请稍后重试',
      );
    } finally {
      setSyncingCompanion(false);
    }
  };

  if (!installation) {
    return <div className="empty-state">正在读取本机服务状态...</div>;
  }

  const matrix = autostartMatrixDescription(installation);

  const copyFingerprint = () => {
    if (!installation.discoveryFingerprint) return;
    void navigator.clipboard?.writeText(installation.discoveryFingerprint);
    setCopiedFp(true);
    setTimeout(() => setCopiedFp(false), 1800);
  };

  const handleGenerateRoomSecret = async () => {
    setNetworkError(null);
    try {
      const { roomSecret } = await window.hostDesktop.generateRelayRoomSecret();
      setDraftRoomSecret(roomSecret);
    } catch (err) {
      setNetworkError(formatUserVisibleError(err, '生成房间密钥失败'));
    }
  };

  const handleImportInviteUri = async () => {
    setNetworkError(null);
    const trimmed = inviteUriInput.trim();
    if (!trimmed) return;
    try {
      const parsed = await window.hostDesktop.parseRelayInviteUri(trimmed);
      setDraftRelayUrl(parsed.relayUrl);
      setDraftRoomSecret(parsed.roomSecret);
      if (parsed.accessToken !== undefined) setDraftAccessToken(parsed.accessToken);
      if (draftMode === 'direct') setDraftMode('hybrid');
      setInviteUriInput('');
      setShowInviteImport(false);
      setRelayTestResult(null);
    } catch (err) {
      setNetworkError(formatUserVisibleError(err, '邀请码格式无效'));
    }
  };

  const handleCopyInviteUri = async () => {
    setNetworkError(null);
    try {
      const res = await window.hostDesktop.exportRelayInviteUri();
      await window.hostDesktop.copyTextToClipboard(res.inviteUri);
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 2000);
    } catch (err) {
      setNetworkError(formatUserVisibleError(err, '导出房间邀请码失败'));
    }
  };

  const handleTestRelay = async () => {
    setNetworkError(null);
    setTestingRelay(true);
    setRelayTestResult(null);
    try {
      const res = await window.hostDesktop.testRelayConnection({
        ...(draftRelayUrl.trim() ? { relayUrl: draftRelayUrl.trim() } : {}),
        ...(draftRoomSecret.trim() ? { roomSecret: draftRoomSecret.trim() } : {}),
        ...(draftAccessToken.trim() ? { accessToken: draftAccessToken.trim() } : {}),
      });
      setRelayTestResult(res);
    } catch (err) {
      setNetworkError(formatUserVisibleError(err, '中继连通性测试失败'));
    } finally {
      setTestingRelay(false);
    }
  };

  const handleSaveNetworkMode = async (e: React.FormEvent) => {
    e.preventDefault();
    setNetworkError(null);
    setSavingNetwork(true);
    try {
      const currentRev = networkSnapshot?.config.configRevision ?? 0;
      const input: UpdateNetworkModeInputDto = {
        expectedRevision: currentRev,
        networkMode: draftMode,
        ...(draftMode !== 'direct'
          ? {
              ...(draftRelayUrl.trim() ? { relayUrl: draftRelayUrl.trim() } : {}),
              ...(draftRoomSecret.trim() ? { roomSecret: draftRoomSecret.trim() } : {}),
              ...(draftAccessToken.trim() ? { accessToken: draftAccessToken.trim() } : {}),
            }
          : {}),
      };
      await onUpdateNetworkMode(input);
      setDraftRoomSecret('');
      setDraftAccessToken('');
      setRelayTestResult(null);
    } catch (err) {
      setNetworkError(formatUserVisibleError(err, '保存网络与中继配置失败'));
    } finally {
      setSavingNetwork(false);
    }
  };

  const relayStatusBadge = (() => {
    const mode = networkSnapshot?.config.networkMode ?? 'direct';
    if (mode === 'direct') return { label: '直连模式（局域网 / Tailscale）', cls: 'pill-neutral' };
    const st = networkSnapshot?.hostStatus;
    if (!st) return { label: '客户端已配置（本机 Host 未同步）', cls: 'pill-warn' };
    if (st.connectionState === 'online') {
      return {
        label: `中继已在线 · ${st.activeAuthenticatedTunnels} 隧道`,
        cls: 'pill-success',
      };
    }
    if (st.connectionState === 'connecting' || st.connectionState === 'reconnecting') {
      return { label: '中继连接中...', cls: 'pill-warn' };
    }
    if (st.connectionState === 'error') {
      return {
        label: `中继异常${st.lastErrorCode ? ` (${st.lastErrorCode})` : ''}`,
        cls: 'pill-danger',
      };
    }
    return { label: '中继未启用', cls: 'pill-neutral' };
  })();

  return (
    <div>
      {installation.warnings.length > 0 && (
        <div className="banner banner-warn">
          <div>
            <strong>服务状态提示</strong>
            {installation.warnings.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>
        </div>
      )}

      {/* Listening & Autostart 4-State Controls */}
      <div className="card">
        <div className="card-header">
          <h2 className="card-title">监听与登录自启（独立意图）</h2>
          {installation.installed && !installRecovery && busyAction !== 'install' ? (
            <span className="pill pill-neutral">收起窗口不影响后台服务</span>
          ) : (
            <button
              type="button"
              data-action="service-install-host"
              className="btn btn-sm btn-primary"
              disabled={installation.state === 'configuring' || busyAction === 'install'}
              onClick={onOpenInstall}
            >
              {installation.state === 'configuring' || busyAction === 'install'
                ? '初始化中...'
                : installRecovery
                  ? '重试安装 Host'
                  : '安装本机 Host'}
            </button>
          )}
        </div>

        {installRecovery}
        <div className="setting-row">
          <div>
            <div className="setting-label">本机监听服务</div>
            <div className="setting-desc">本次会话：{matrix.sessionText}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={installation.intent.desiredListening}
            aria-label="本机监听服务"
            disabled={!installation.installed || busyAction === 'listening'}
            className={`switch ${installation.intent.desiredListening ? 'checked' : ''}`}
            onClick={() => onToggleListening(!installation.intent.desiredListening)}
          />
        </div>

        <div className="setting-row">
          <div>
            <div className="setting-label">登录时自动启动 Host</div>
            <div className="setting-desc">下次登录：{matrix.nextLoginText}</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={installation.intent.loginAutostartPreference}
            aria-label="登录时自动启动 Host"
            disabled={!installation.installed || busyAction === 'autostart'}
            className={`switch ${installation.intent.loginAutostartPreference ? 'checked' : ''}`}
            onClick={() => onToggleAutostart(!installation.intent.loginAutostartPreference)}
          />
        </div>

        {installation.installed && (
          <div className="setting-row">
            <div>
              <div className="setting-label">卸载本机 Host</div>
              <div className="setting-desc">
                停止并移除当前用户的系统后台服务，可选择保留或清除本机身份与配对数据。
              </div>
            </div>
            <button
              type="button"
              data-action="uninstall-host"
              className="btn btn-sm btn-danger"
              disabled={busyAction === 'uninstall'}
              onClick={() => setConfirmUninstallOpen(true)}
            >
              {busyAction === 'uninstall' ? '卸载中...' : '卸载 Host'}
            </button>
          </div>
        )}

        {confirmUninstallOpen && (
          <div
            className="banner banner-warn"
            data-section="confirm-uninstall-host"
            style={{ marginTop: 12, flexDirection: 'column', alignItems: 'stretch', gap: 10 }}
          >
            <div>
              <strong>确认卸载本机 Host？</strong>
              <div>
                “仅卸载服务”会停止监听并移除登录自启，但保留原 Host ID、TLS
                证书与配对记录；“彻底卸载”会清除运行目录并回到未安装空白状态。
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setConfirmUninstallOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                data-action="confirm-uninstall-keep-state"
                className="btn btn-sm"
                disabled={busyAction === 'uninstall'}
                onClick={() => {
                  setConfirmUninstallOpen(false);
                  onUninstallHost(false);
                }}
              >
                仅卸载服务（保留身份）
              </button>
              <button
                type="button"
                data-action="confirm-uninstall-purge-state"
                className="btn btn-sm btn-danger"
                disabled={busyAction === 'uninstall'}
                onClick={() => {
                  setConfirmUninstallOpen(false);
                  onUninstallHost(true);
                }}
              >
                彻底卸载（清除全部状态）
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Tri-Mode Network & Self-Hosted Relay Configuration */}
      <div className="card" data-section="network-relay-config">
        <div className="card-header">
          <div>
            <h2 className="card-title">网络模式与独立中继房间</h2>
            <div className="card-subtitle">
              直连与中继层解耦：支持纯局域网/Tailscale、混合优先直连兜底中继，或跨网纯中继隔离房间（端到端加密，网关不可解密业务内容）。
            </div>
          </div>
          <span className={`pill ${relayStatusBadge.cls}`}>{relayStatusBadge.label}</span>
        </div>

        <form onSubmit={(e) => void handleSaveNetworkMode(e)}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            {(
              [
                { id: 'direct', label: '局域网 / Tailscale 直连', desc: '默认零中继依赖' },
                { id: 'hybrid', label: '混合模式（推荐跨网）', desc: '直连优先，自动兜底中继' },
                { id: 'relay', label: '纯中继模式', desc: '停发局域网广播，仅走隔离房间' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                data-action={`network-mode-${opt.id}`}
                className={`btn btn-sm ${draftMode === opt.id ? 'btn-primary' : ''}`}
                onClick={() => {
                  setDraftMode(opt.id);
                  setNetworkError(null);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {networkSnapshot?.hostNotice && (
            <div className="banner banner-warn" style={{ marginBottom: 12 }}>
              <div>{networkSnapshot.hostNotice}</div>
            </div>
          )}

          {draftMode !== 'direct' && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                padding: '10px 12px',
                borderRadius: 8,
                background: 'var(--bg-subtle, rgba(127,127,127,0.06))',
                marginBottom: 12,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <span className="cell-sub">
                  {networkSnapshot?.config.roomId
                    ? `当前房间 ID：${networkSnapshot.config.roomId.slice(0, 14)}…（rev ${networkSnapshot.config.configRevision}）`
                    : '填写同一中继地址与强随机房间密钥即可跨网自动发现'}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setShowInviteImport((v) => !v)}
                  >
                    {showInviteImport ? '收起邀请码导入' : '导入房间邀请码'}
                  </button>
                  {networkSnapshot?.config.hasRoomSecret && networkSnapshot.config.relayUrl && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleCopyInviteUri()}
                    >
                      {copiedInvite ? '已复制邀请码 ✓' : '复制房间邀请码'}
                    </button>
                  )}
                </div>
              </div>

              {showInviteImport && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input
                    type="password"
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="粘贴 ahrelay://v1?relay=...&room=... 邀请码"
                    value={inviteUriInput}
                    onChange={(e) => setInviteUriInput(e.target.value)}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleImportInviteUri()}
                  >
                    解析填入
                  </button>
                </div>
              )}

              <div className="form-field" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="relay-url-input">
                  中继服务地址（HTTPS）
                </label>
                <input
                  id="relay-url-input"
                  type="url"
                  className="input"
                  style={{ width: '100%' }}
                  placeholder="例如：https://relay.example.com"
                  value={draftRelayUrl}
                  onChange={(e) => setDraftRelayUrl(e.target.value)}
                  required
                />
              </div>

              <div className="form-field" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="relay-room-secret-input">
                  房间隔离密钥（≥128 位强随机，绝不上传明文）
                </label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    id="relay-room-secret-input"
                    type="password"
                    className="input"
                    style={{ flex: 1 }}
                    placeholder={
                      networkSnapshot?.config.hasRoomSecret
                        ? '已加密保存（留空保持不变，或输入新密钥切换房间）'
                        : '点击右侧生成强随机房间密钥，或粘贴已有房间密钥'
                    }
                    value={draftRoomSecret}
                    onChange={(e) => setDraftRoomSecret(e.target.value)}
                    autoComplete="off"
                    required={!networkSnapshot?.config.hasRoomSecret}
                  />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleGenerateRoomSecret()}
                  >
                    生成强密钥
                  </button>
                </div>
              </div>

              <div className="form-field" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="relay-access-token-input">
                  中继访问令牌（可选，自建网关开启 RELAY_ACCESS_TOKENS 时填写）
                </label>
                <input
                  id="relay-access-token-input"
                  type="password"
                  className="input"
                  style={{ width: '100%' }}
                  placeholder={
                    networkSnapshot?.config.hasAccessToken
                      ? '已加密保存（留空保持不变）'
                      : '若自建网关未设全局令牌，可留空'
                  }
                  value={draftAccessToken}
                  onChange={(e) => setDraftAccessToken(e.target.value)}
                  autoComplete="off"
                />
              </div>

              <div className="cell-sub">
                P2P 跨 NAT 直连升级（L3b）：按设计门禁当前保持禁用（返回
                P2P_DISABLED），同网段直连与中继省流量压缩已启用。
              </div>
            </div>
          )}

          {networkError && (
            <div className="banner banner-danger" style={{ marginBottom: 10 }}>
              <div>{networkError}</div>
            </div>
          )}

          {relayTestResult && (
            <div
              className={`banner ${relayTestResult.ok ? 'banner-info' : 'banner-danger'}`}
              style={{ marginBottom: 10 }}
            >
              <div>
                <strong>{relayTestResult.ok ? '中继测试通过' : '中继测试未通过'}</strong> ·{' '}
                {relayTestResult.message}（{relayTestResult.latencyMs} ms）
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            {draftMode !== 'direct' && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={testingRelay || !draftRelayUrl.trim()}
                onClick={() => void handleTestRelay()}
              >
                {testingRelay ? '测试中...' : '测试中继连接'}
              </button>
            )}
            <button
              type="submit"
              data-action="save-network-mode"
              className="btn btn-sm btn-primary"
              disabled={savingNetwork}
            >
              {savingNetwork ? '正在同步配置...' : '保存并应用'}
            </button>
          </div>
        </form>
      </div>

      {/* Routes & Pairing Identity */}
      <div className="grid-2">
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">监听路线与设备配对身份</h2>
            {installation.discoveryFingerprint && (
              <button type="button" className="btn btn-sm" onClick={copyFingerprint}>
                {copiedFp ? '已复制指纹' : '复制完整 SHA-256'}
              </button>
            )}
          </div>
          <div className="kv-grid">
            <div className="kv-key">Host ID</div>
            <div className="kv-val mono">{installation.hostId ?? '未生成'}</div>
            <div className="kv-key">本地 HTTP / PID</div>
            <div className="kv-val">
              127.0.0.1:{installation.httpPort}{' '}
              {installation.pid ? `· PID ${installation.pid}` : '· 未运行'}
            </div>
            <div className="kv-key">LAN HTTPS / Bonjour</div>
            <div className="kv-val">
              {installation.discoveryPort ? `端口 ${installation.discoveryPort}` : '未启用'} ·{' '}
              {bonjourPhaseLabel(installation.bonjourPhase)}
            </div>
            <div className="kv-key">Tailscale / 远程路线</div>
            <div className="kv-val mono-url">
              {installation.httpsEndpoints.length > 0
                ? installation.httpsEndpoints.join(', ')
                : '未配置额外远程 HTTPS 路线'}
            </div>
            <div className="kv-key">F74 模型代理</div>
            <div className="kv-val">
              {installation.f74ResponsesProxy.enabled
                ? `已开启（端口 ${installation.f74ResponsesProxy.port}，随 Host 启停）`
                : '未开启（独立开关管理）'}
            </div>
            <div className="kv-key">TLS 证书指纹</div>
            <div className="kv-val">
              {installation.discoveryFingerprint ? (
                <FingerprintGroups fingerprint={installation.discoveryFingerprint} />
              ) : installation.certificateStatus === 'incomplete' ? (
                '证书不完整（已停止覆盖）'
              ) : (
                '尚未生成'
              )}
            </div>
          </div>
        </div>

        {/* Upstream Readiness */}
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">上游运行时就绪度</h2>
          </div>

          <div className="setting-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <CodexIcon size={24} />
              <div>
                <div className="setting-label">Codex 原桌面</div>
                <div className="setting-desc">{installation.readiness.codexDesktop.detail}</div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span
                className={`pill ${installation.readiness.codexDesktop.ready ? 'pill-success' : 'pill-neutral'}`}
              >
                {installation.readiness.codexDesktop.ready ? '已就绪' : '未安装'}
              </span>
              {installation.readiness.codexDesktop.ready ? (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="service-agent-setup-codex"
                    onClick={() => onOpenAgentSetup('codex')}
                  >
                    一键配置
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onOpenInstalledAgentApp('codex')}
                  >
                    打开
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => onOpenAgentInstall('codex')}
                >
                  下载安装
                </button>
              )}
            </div>
          </div>

          <div className="setting-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <EasyWorkIcon size={24} />
              <div>
                <div className="setting-label">EasyWork 内置 Host</div>
                <div className="setting-desc">{installation.readiness.easyWork.detail}</div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span
                className={`pill ${installation.readiness.easyWork.lanListening ? 'pill-success' : 'pill-neutral'}`}
              >
                {installation.readiness.easyWork.lanListening
                  ? '已开启直连'
                  : installation.readiness.easyWork.detected
                    ? '待配置'
                    : '未安装'}
              </span>
              {installation.readiness.easyWork.detected ||
              installation.readiness.easyWork.lanListening ? (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="service-agent-setup-easywork"
                    onClick={() => onOpenAgentSetup('easywork')}
                  >
                    一键配置
                  </button>
                  <button type="button" className="btn btn-sm" onClick={onOpenEasyWork}>
                    打开
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => onOpenAgentInstall('easywork')}
                >
                  下载安装
                </button>
              )}
            </div>
          </div>

          <div className="setting-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <AntigravityIcon size={24} />
              <div>
                <div className="setting-label">Antigravity</div>
                <div className="setting-desc">{installation.readiness.antigravity.detail}</div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span
                className={`pill ${installation.readiness.antigravity.sidecarReady ? 'pill-success' : 'pill-neutral'}`}
              >
                {installation.readiness.antigravity.sidecarReady
                  ? '运行中'
                  : agyGuide?.installed || installation.readiness.antigravity.installed
                    ? '已安装'
                    : '未安装'}
              </span>
              {agyGuide?.installed || installation.readiness.antigravity.installed ? (
                <>
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="service-agent-setup-antigravity"
                    onClick={() => onOpenAgentSetup('antigravity')}
                  >
                    一键配置
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onOpenInstalledAgentApp('antigravity')}
                  >
                    打开
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => onOpenAgentInstall('antigravity')}
                >
                  下载安装
                </button>
              )}
            </div>
          </div>

          {agyGuide && (
            <div className="agent-prompt-box">
              <div className="agent-prompt-summary">{agyGuide.summary}</div>
              <div className="agent-prompt-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(agyGuide.agentPrompt);
                    setCopiedPrompt(true);
                    setTimeout(() => setCopiedPrompt(false), 2500);
                    void onOpenAntigravity();
                  }}
                >
                  {agyGuide.installed ? '复制提示词并打开 Antigravity' : '复制 Agent 配置提示词'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(agyGuide.agentPrompt);
                    setCopiedPrompt(true);
                    setTimeout(() => setCopiedPrompt(false), 2000);
                  }}
                >
                  {copiedPrompt ? '已复制提示词' : '仅复制给 Codex / Antigravity'}
                </button>
              </div>
              <details className="agent-prompt-details">
                <summary>查看提示词内容</summary>
                <pre className="agent-prompt-pre">{agyGuide.agentPrompt}</pre>
              </details>
            </div>
          )}
        </div>
      </div>

      {/* Companion CLI & SKILL Auto-Installer */}
      <div className="card" data-section="companion-cli-skill">
        <div className="card-header">
          <div>
            <h2 className="card-title">Agent 协作 CLI 与 SKILL</h2>
            <div className="card-subtitle">
              自动为本机 Codex、Antigravity 等 Agent 安装零依赖{' '}
              <code className="mono">agent-hub</code> 命令与配套技能，免 Keychain 弹窗直接跨机协作。
            </div>
          </div>
          <button
            type="button"
            data-action="install-companion"
            className={`btn btn-sm ${companion?.needsSync ? 'btn-primary' : ''}`}
            disabled={syncingCompanion || !companion?.sourceAvailable}
            onClick={() => void handleInstallCompanion()}
          >
            {syncingCompanion
              ? '同步中...'
              : companion?.needsSync
                ? '一键安装 / 更新'
                : '重新校验并同步'}
          </button>
        </div>

        {companion ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="setting-row" style={{ paddingTop: 4 }}>
              <div>
                <div className="setting-label">
                  统一 CLI（<span className="mono">agent-hub</span>
                  {companion.bundledVersion ? ` v${companion.bundledVersion}` : ''}）
                </div>
                <div className="setting-desc mono">{companion.cli.shimPath}</div>
              </div>
              <span
                className={`pill ${
                  companion.cli.upToDate
                    ? 'pill-ok'
                    : companion.cli.pointsToDevWorktree
                      ? 'pill-warn'
                      : 'pill-neutral'
                }`}
              >
                {companion.cli.upToDate
                  ? '已就绪'
                  : companion.cli.pointsToDevWorktree
                    ? '待替换为独立包'
                    : companion.cli.installed
                      ? '可更新'
                      : '未安装'}
              </span>
            </div>

            {companion.cli.installed && !companion.cli.onPath && (
              <div className="banner banner-warn">
                <div>
                  当前 Shell 的 <code className="mono">PATH</code> 未包含 CLI 所在目录，请将{' '}
                  <code className="mono">{companion.cli.shimPath}</code> 所在目录加入{' '}
                  <code className="mono">PATH</code>。
                </div>
              </div>
            )}

            <div className="setting-row">
              <div>
                <div className="setting-label">配套 SKILL（agent-hub）</div>
                <div className="setting-desc">{companion.summary}</div>
              </div>
              <div
                style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}
              >
                {companion.skills
                  .filter((skill) => skill.shouldManage)
                  .map((skill) => (
                    <span
                      key={skill.id}
                      className={`pill ${skill.upToDate ? 'pill-ok' : 'pill-warn'}`}
                      title={skill.targetDir}
                    >
                      {skill.label}：
                      {skill.upToDate ? '已同步' : skill.installed ? '待更新' : '未安装'}
                    </span>
                  ))}
              </div>
            </div>

            {companionNotice && (
              <div className="setting-desc" style={{ color: 'var(--color-accent, #0a84ff)' }}>
                {companionNotice}
              </div>
            )}
          </div>
        ) : (
          <div className="empty-state">正在检查 CLI 与 SKILL 状态...</div>
        )}
      </div>

      {/* Redacted Diagnostics */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">脱敏运行诊断</h2>
            <div className="card-subtitle">
              自动过滤 Host Key、设备 Token、私钥、二维码原文、项目路径与聊天内容。
            </div>
          </div>
          <button type="button" className="btn btn-sm" onClick={onExportDiagnostics}>
            校验并导出脱敏日志
          </button>
        </div>

        {diagnostics.length === 0 ? (
          <div className="empty-state">暂无最近诊断事件。</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>模块</th>
                <th>级别</th>
                <th>摘要</th>
              </tr>
            </thead>
            <tbody>
              {diagnostics.slice(0, 8).map((d) => (
                <tr key={d.id}>
                  <td>{new Date(d.timestamp).toLocaleTimeString()}</td>
                  <td className="mono">{d.scope}</td>
                  <td>
                    <span
                      className={`pill ${
                        d.level === 'error'
                          ? 'pill-danger'
                          : d.level === 'warn'
                            ? 'pill-warn'
                            : 'pill-neutral'
                      }`}
                    >
                      {d.level}
                    </span>
                  </td>
                  <td>{d.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
