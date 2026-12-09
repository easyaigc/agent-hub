import { Fragment } from 'react';
import type {
  AgentInstallStateDto,
  DiscoverySessionDto,
  InstallableAgentId,
  LocalInstallationDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';
import {
  AntigravityIcon,
  CodexIcon,
  ComputerDeviceAvatar,
  EasyWorkIcon,
  type DeviceStatusTone,
} from './BrandIcons.js';

export type PeerAgentKind = 'codex' | 'antigravity' | 'easywork';

export interface VerifyButtonStatus {
  phase: 'verifying' | 'ok' | 'fail';
  message?: string;
}

export function peerAvatarStatusTone(peer: PeerComputerDto): DeviceStatusTone {
  if (peer.reachabilityStatus === 'tls_mismatch') return 'pending';
  if (peer.authorizationStatus === 'authorized') {
    if (peer.connectionStatus === 'connected') return 'connected';
    if (peer.reachabilityStatus === 'unreachable') return 'offline';
    return 'pending';
  }
  if (
    peer.authorizationStatus === 'pending_verification' ||
    peer.authorizationStatus === 'revoked' ||
    peer.authorizationStatus === 'credentials_rejected' ||
    peer.authorizationStatus === 'forbidden'
  ) {
    return 'pending';
  }
  return 'offline';
}

interface Props {
  installation: LocalInstallationDto | null;
  discovery: DiscoverySessionDto;
  peers: readonly PeerComputerDto[];
  agentInstallStates: Record<InstallableAgentId, AgentInstallStateDto> | null;
  verifyStatuses: Record<string, VerifyButtonStatus>;
  busyAction: string | null;
  onToggleListening: (enabled: boolean) => void;
  onStartScan: () => void;
  onStopScan: () => void;
  onSelectPeer: (peer: PeerComputerDto, focus?: PeerAgentKind) => void;
  onPairPeer: (peer: PeerComputerDto) => void;
  onVerifyPeer: (peerId: string, kind?: PeerAgentKind) => void;
  onVerifyAntigravity: (peer: PeerComputerDto) => void;
  onOpenInstall: () => void;
  onOpenAgentInstall: (agentId: InstallableAgentId) => void;
  onOpenInstalledAgentApp: (agentId: InstallableAgentId) => void;
  onOpenPermissionGuide: () => void;
}

function serviceStatePill(state: LocalInstallationDto['state']): { label: string; cls: string } {
  switch (state) {
    case 'listening':
      return { label: '监听中', cls: 'pill-success' };
    case 'starting':
    case 'configuring':
      return { label: '配置/启动中', cls: 'pill-warn' };
    case 'stopping':
      return { label: '停止中', cls: 'pill-warn' };
    case 'needs_attention':
    case 'uncertain':
      return { label: '需处理', cls: 'pill-danger' };
    case 'uninstalled':
      return { label: '未安装', cls: 'pill-neutral' };
    default:
      return { label: '已停止', cls: 'pill-neutral' };
  }
}

/** Single unified status for Codex / EasyWork or Antigravity row (connected implies authorized). */
export function unifiedAgentStatusPill(
  peer: PeerComputerDto,
  kind: PeerAgentKind,
): { label: string; cls: string } {
  if (peer.reachabilityStatus === 'tls_mismatch') {
    return { label: '证书变化', cls: 'pill-danger' };
  }
  switch (peer.authorizationStatus) {
    case 'revoked':
      return { label: '授权已撤销', cls: 'pill-danger' };
    case 'credentials_rejected':
      return { label: '凭据被拒', cls: 'pill-danger' };
    case 'forbidden':
      return { label: '访问受限', cls: 'pill-danger' };
    case 'pending_verification':
      return { label: '待核对', cls: 'pill-warn' };
    case 'authorized':
      if (kind === 'antigravity') {
        if (peer.reachabilityStatus === 'unreachable') {
          return { label: '未连接', cls: 'pill-neutral' };
        }
        if (peer.reachabilityStatus === 'timeout') {
          return { label: '连接超时', cls: 'pill-warn' };
        }
        if (peer.antigravity?.ready) return { label: '已连接', cls: 'pill-success' };
        if (peer.antigravity && !peer.antigravity.ready) {
          return { label: '未就绪', cls: 'pill-warn' };
        }
        return { label: '待核验', cls: 'pill-warn' };
      }
      if (peer.connectionStatus === 'connected') return { label: '已连接', cls: 'pill-success' };
      if (peer.connectionStatus === 'connecting') return { label: '连接中', cls: 'pill-warn' };
      if (peer.reachabilityStatus === 'timeout') return { label: '连接超时', cls: 'pill-warn' };
      if (peer.reachabilityStatus === 'unreachable') {
        return { label: '未连接', cls: 'pill-neutral' };
      }
      if (peer.connectionStatus === 'error') return { label: '连接异常', cls: 'pill-danger' };
      return { label: '待核验', cls: 'pill-warn' };
    default:
      if (peer.reachabilityStatus === 'timeout') return { label: '超时', cls: 'pill-warn' };
      return { label: '未配对', cls: 'pill-neutral' };
  }
}

export function buildPeerAgentRows(peer: PeerComputerDto): PeerAgentKind[] {
  if (peer.agentId === 'easywork') return ['easywork'];
  return peer.supportsAntigravity ? ['codex', 'antigravity'] : ['codex'];
}

function formatPeerEndpointBrief(peer: PeerComputerDto): string | null {
  const active = peer.routes.find((r) => r.active) ?? peer.routes[0];
  if (!active) return null;
  try {
    const u = new URL(active.endpoint);
    return `${u.hostname}:${u.port || '443'}`;
  } catch {
    return active.endpoint;
  }
}

function formatAntigravityMeta(peer: PeerComputerDto): string | null {
  const agy = peer.antigravity;
  if (!agy) return null;
  const parts: string[] = [];
  if (agy.mode === 'machine-v2') parts.push('v2');
  else if (agy.mode === 'bound-v1') parts.push('v1');
  if (typeof agy.conversationCount === 'number' && agy.conversationCount > 0) {
    parts.push(`${agy.conversationCount} 会话`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function OverviewPage({
  installation,
  discovery,
  peers,
  agentInstallStates,
  verifyStatuses,
  busyAction,
  onToggleListening,
  onStartScan,
  onStopScan,
  onSelectPeer,
  onPairPeer,
  onVerifyPeer,
  onVerifyAntigravity,
  onOpenInstall,
  onOpenAgentInstall,
  onOpenInstalledAgentApp,
  onOpenPermissionGuide,
}: Props) {
  const pill = installation
    ? serviceStatePill(installation.state)
    : { label: '读取中', cls: 'pill-neutral' };
  const localPeer = peers.find((p) => p.isLocalMachine) ?? null;
  const localStatusTone: DeviceStatusTone = installation?.running
    ? 'connected'
    : installation?.state === 'needs_attention' || installation?.state === 'starting'
      ? 'pending'
      : 'offline';
  const codexInstalled = Boolean(installation?.readiness.codexDesktop.ready);
  const agyInstalled = Boolean(
    installation?.readiness.antigravity.installed ||
    installation?.readiness.antigravity.sidecarReady,
  );
  const ewInstalled = Boolean(installation?.readiness.easyWork.detected);
  const codexDl = agentInstallStates?.codex;
  const agyDl = agentInstallStates?.antigravity;
  const ewDl = agentInstallStates?.easywork;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">总览</h1>
          <p className="page-subtitle">管理本机 Host 与局域网电脑上的 Codex、Antigravity 连接。</p>
        </div>
        <div className="header-actions">
          {discovery.scanning ? (
            <button type="button" className="btn" onClick={onStopScan}>
              停止扫描
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onStartScan}>
              扫描局域网
            </button>
          )}
        </div>
      </div>

      {/* Local Host Summary Card */}
      <div className="card local-hero-card">
        <div className="card-header" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <ComputerDeviceAvatar
              platform={installation?.platform}
              statusTone={localStatusTone}
              size="lg"
            />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="card-title" style={{ fontSize: 15 }}>
                  {installation?.hostName ?? '本机 Host'}
                </span>
                <span className={`pill ${pill.cls}`}>
                  <span
                    className={`dot ${
                      installation?.state === 'listening'
                        ? 'dot-success'
                        : installation?.state === 'needs_attention'
                          ? 'dot-danger'
                          : 'dot-neutral'
                    }`}
                  />
                  {pill.label}
                </span>
              </div>
              <div className="card-subtitle" style={{ marginTop: 4 }}>
                {installation?.installed
                  ? `端口 ${installation.httpPort}${installation.discoveryPort ? ` · LAN HTTPS ${installation.discoveryPort}` : ''} · ${
                      installation.autostartMode === 'system-managed-autostart'
                        ? '登录自启已启用'
                        : installation.autostartMode === 'session-only'
                          ? '仅当前会话运行'
                          : installation.autostartMode === 'stopped-autostart-suspended'
                            ? '已停止（自启暂挂）'
                            : '登录自启已关闭'
                    }`
                  : '尚未接管或安装本机 Host，点击右侧引导完成初始化。'}
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
            {!installation?.installed ? (
              <button type="button" className="btn btn-primary" onClick={onOpenInstall}>
                安装 / 接管本机 Host
              </button>
            ) : (
              <button
                type="button"
                className={installation.running ? 'btn' : 'btn btn-primary'}
                disabled={busyAction === 'listening'}
                onClick={() => onToggleListening(!installation.running)}
              >
                {busyAction === 'listening'
                  ? '处理中...'
                  : installation.running
                    ? '停止监听'
                    : '启动监听'}
              </button>
            )}
          </div>
        </div>

        {/* Local Agents Visual Strip */}
        <div className="local-agent-strip">
          <div
            className={`local-agent-tile ${codexInstalled ? 'is-clickable' : ''}`}
            title={codexInstalled ? '点击打开 Codex 或切换到前台' : undefined}
            onClick={() => {
              if (codexInstalled) onOpenInstalledAgentApp('codex');
            }}
            role={codexInstalled ? 'button' : undefined}
            tabIndex={codexInstalled ? 0 : undefined}
          >
            <CodexIcon size={26} />
            <div className="local-agent-tile-body">
              <div className="local-agent-tile-title">
                <span>Codex</span>
                <span className={`dot ${codexInstalled ? 'dot-success' : 'dot-neutral'}`} />
              </div>
              <div className="local-agent-tile-sub">
                {codexDl?.phase === 'downloading'
                  ? `下载中 ${codexDl.percent}%`
                  : codexInstalled
                    ? '已就绪'
                    : '未安装'}
              </div>
            </div>
            {codexInstalled ? (
              <button
                type="button"
                className="btn btn-sm local-agent-install-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenInstalledAgentApp('codex');
                }}
              >
                打开
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-primary local-agent-install-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenAgentInstall('codex');
                }}
              >
                {codexDl?.phase === 'downloading' ? `${codexDl.percent}%` : '安装'}
              </button>
            )}
          </div>

          <div
            className={`local-agent-tile ${agyInstalled ? 'is-clickable' : ''}`}
            title={agyInstalled ? '点击打开 Antigravity 或切换到前台' : undefined}
            onClick={() => {
              if (agyInstalled) onOpenInstalledAgentApp('antigravity');
            }}
            role={agyInstalled ? 'button' : undefined}
            tabIndex={agyInstalled ? 0 : undefined}
          >
            <AntigravityIcon size={26} />
            <div className="local-agent-tile-body">
              <div className="local-agent-tile-title">
                <span>Antigravity</span>
                <span
                  className={`dot ${installation?.readiness.antigravity.sidecarReady ? 'dot-success' : agyInstalled ? 'dot-warn' : 'dot-neutral'}`}
                />
              </div>
              <div className="local-agent-tile-sub">
                {agyDl?.phase === 'downloading'
                  ? `下载中 ${agyDl.percent}%`
                  : installation?.readiness.antigravity.sidecarReady
                    ? (formatAntigravityMeta(localPeer ?? ({} as PeerComputerDto)) ?? '运行中')
                    : agyInstalled
                      ? '已安装'
                      : '未安装'}
              </div>
            </div>
            {agyInstalled ? (
              <button
                type="button"
                className="btn btn-sm local-agent-install-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenInstalledAgentApp('antigravity');
                }}
              >
                打开
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-primary local-agent-install-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenAgentInstall('antigravity');
                }}
              >
                {agyDl?.phase === 'downloading' ? `${agyDl.percent}%` : '安装'}
              </button>
            )}
          </div>

          <div
            className={`local-agent-tile ${ewInstalled ? 'is-clickable' : ''}`}
            title={ewInstalled ? '点击打开 EasyWork 或切换到前台' : undefined}
            onClick={() => {
              if (ewInstalled) onOpenInstalledAgentApp('easywork');
            }}
            role={ewInstalled ? 'button' : undefined}
            tabIndex={ewInstalled ? 0 : undefined}
          >
            <EasyWorkIcon size={26} />
            <div className="local-agent-tile-body">
              <div className="local-agent-tile-title">
                <span>EasyWork</span>
                <span className={`dot ${ewInstalled ? 'dot-success' : 'dot-neutral'}`} />
              </div>
              <div className="local-agent-tile-sub">
                {ewDl?.phase === 'downloading'
                  ? `下载中 ${ewDl.percent}%`
                  : ewInstalled
                    ? '已安装'
                    : '未安装'}
              </div>
            </div>
            {ewInstalled ? (
              <button
                type="button"
                className="btn btn-sm local-agent-install-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenInstalledAgentApp('easywork');
                }}
              >
                打开
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-primary local-agent-install-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenAgentInstall('easywork');
                }}
              >
                {ewDl?.phase === 'downloading' ? `${ewDl.percent}%` : '安装'}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Merged-Computer / Per-Agent Table */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">局域网电脑</h2>
            <div className="card-subtitle">
              {discovery.scanning
                ? '正在扫描并核验局域网 Host...'
                : discovery.message || `共 ${peers.length} 台电脑`}
            </div>
          </div>
          {discovery.permissionStatus === 'policy_denied' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <span className="pill pill-warn">本地网络权限受限</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-action="open-permission-guide"
                onClick={onOpenPermissionGuide}
              >
                去开启权限
              </button>
            </div>
          )}
        </div>

        {peers.length === 0 ? (
          <div className="empty-state">
            暂无电脑。点击「扫描局域网」或前往「局域网发现」手动录入 HTTPS 地址。
          </div>
        ) : (
          <table className="data-table grouped-peer-table">
            <thead>
              <tr>
                <th>电脑</th>
                <th>客户端</th>
                <th>状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {peers.map((peer) => {
                const agentRows = buildPeerAgentRows(peer);
                const endpointBrief = formatPeerEndpointBrief(peer);
                const statusTone = peerAvatarStatusTone(peer);
                const agyMeta = formatAntigravityMeta(peer);

                return (
                  <Fragment key={peer.id}>
                    {agentRows.map((agentKind, idx) => {
                      const status = unifiedAgentStatusPill(peer, agentKind);
                      const isFirst = idx === 0;
                      const isLast = idx === agentRows.length - 1;
                      const rowClass =
                        `${!isFirst ? 'peer-sub-row' : ''} ${isLast ? 'peer-group-end' : ''}`.trim();

                      return (
                        <tr key={`${peer.id}:${agentKind}`} className={rowClass}>
                          {isFirst && (
                            <td rowSpan={agentRows.length} className="peer-group-cell">
                              <div className="peer-identity-cell">
                                <ComputerDeviceAvatar
                                  platform={peer.platform}
                                  statusTone={statusTone}
                                />
                                <div className="peer-identity-text">
                                  <div className="cell-primary peer-title-row">
                                    <span>{peer.alias || peer.name}</span>
                                    {peer.isLocalMachine && (
                                      <span className="pill pill-neutral">本机</span>
                                    )}
                                  </div>
                                  {endpointBrief && (
                                    <div className="cell-sub mono">{endpointBrief}</div>
                                  )}
                                </div>
                              </div>
                            </td>
                          )}
                          <td>
                            <div className="agent-row-cell">
                              {agentKind === 'codex' ? (
                                <>
                                  <CodexIcon size={16} />
                                  <span className="agent-row-name">Codex</span>
                                </>
                              ) : agentKind === 'antigravity' ? (
                                <>
                                  <AntigravityIcon size={16} />
                                  <span className="agent-row-name">Antigravity</span>
                                  {agyMeta && <span className="agent-row-meta">{agyMeta}</span>}
                                </>
                              ) : (
                                <>
                                  <EasyWorkIcon size={16} />
                                  <span className="agent-row-name">EasyWork</span>
                                </>
                              )}
                            </div>
                          </td>
                          <td>
                            <span className={`pill ${status.cls}`} title={peer.lastError}>
                              {status.label}
                            </span>
                          </td>
                          <td>
                            <div className="row-actions">
                              {peer.authorizationStatus === 'authorized' ? (
                                (() => {
                                  const vState = verifyStatuses[`${peer.id}:${agentKind}`];
                                  const cls =
                                    vState?.phase === 'verifying'
                                      ? 'btn btn-sm btn-verifying'
                                      : vState?.phase === 'ok'
                                        ? 'btn btn-sm btn-verify-ok'
                                        : vState?.phase === 'fail'
                                          ? 'btn btn-sm btn-verify-fail'
                                          : 'btn btn-sm';
                                  const label =
                                    vState?.phase === 'verifying'
                                      ? '核验中...'
                                      : vState?.phase === 'ok'
                                        ? '已核验 ✓'
                                        : vState?.phase === 'fail'
                                          ? '核验失败'
                                          : '核验';
                                  return (
                                    <button
                                      type="button"
                                      className={cls}
                                      disabled={vState?.phase === 'verifying'}
                                      title={vState?.message}
                                      onClick={() =>
                                        agentKind === 'antigravity'
                                          ? onVerifyAntigravity(peer)
                                          : onVerifyPeer(peer.id, agentKind)
                                      }
                                    >
                                      {label}
                                    </button>
                                  );
                                })()
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  data-testid={isFirst ? 'open-pair-modal-btn' : undefined}
                                  onClick={() => onPairPeer(peer)}
                                >
                                  {peer.authorizationStatus === 'revoked' ? '重新授权' : '配对'}
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm"
                                data-testid={isFirst ? 'peer-detail-btn' : undefined}
                                onClick={() => onSelectPeer(peer, agentKind)}
                              >
                                详情
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
