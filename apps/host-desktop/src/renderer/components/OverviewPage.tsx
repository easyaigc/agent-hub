import { Fragment } from 'react';
import type {
  AgentInstallStateDto,
  CompanionStatusDto,
  DiscoverySessionDto,
  InstallableAgentId,
  LocalInstallationDto,
  NetworkModeSnapshotDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';
import {
  AntigravityIcon,
  CodexIcon,
  ComputerDeviceAvatar,
  EasyWorkIcon,
  type DeviceStatusTone,
} from './BrandIcons.js';
import {
  peerAvatarStatusTone,
  resolvePeerRowPresentation,
  unifiedAgentStatusPill,
  type PeerAgentKind,
  type PeerPrimaryActionKind,
  type VerifyButtonStatus,
} from './peer-status.js';

export {
  peerAvatarStatusTone,
  resolvePeerRowPresentation,
  unifiedAgentStatusPill,
  type PeerAgentKind,
  type PeerPrimaryActionKind,
  type VerifyButtonStatus,
};

interface Props {
  installation: LocalInstallationDto | null;
  networkSnapshot?: NetworkModeSnapshotDto | null;
  initialLoading?: boolean;
  discovery: DiscoverySessionDto;
  peers: readonly PeerComputerDto[];
  companion: CompanionStatusDto | null;
  agentInstallStates: Record<InstallableAgentId, AgentInstallStateDto> | null;
  verifyStatuses: Record<string, VerifyButtonStatus>;
  checkingPeerIds: ReadonlySet<string>;
  busyAction: string | null;
  onToggleListening: (enabled: boolean) => void;
  onStartScan: () => void;
  onStopScan: () => void;
  onRefresh: () => void;
  onSelectPeer: (peer: PeerComputerDto, focus?: PeerAgentKind) => void;
  onPeerAction: (
    peer: PeerComputerDto,
    kind: PeerAgentKind,
    actionKind: PeerPrimaryActionKind,
  ) => void;
  onOpenInstall: () => void;
  onOpenCreateGrant: () => void;
  onOpenAgentInstall: (agentId: InstallableAgentId) => void;
  onOpenAgentSetup: (agentId: InstallableAgentId) => void;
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

export function buildPeerAgentRows(peer: PeerComputerDto): PeerAgentKind[] {
  if (peer.agentId === 'easywork') return ['easywork'];
  const allowed = peer.authorizationMeta?.allowedAgents;
  if (allowed && allowed.length > 0) {
    const rows: PeerAgentKind[] = [];
    if (allowed.includes('codex')) rows.push('codex');
    if (allowed.includes('antigravity') && (peer.supportsAntigravity || peer.antigravity)) {
      rows.push('antigravity');
    }
    if (rows.length > 0) return rows;
  }
  return peer.supportsAntigravity ? ['codex', 'antigravity'] : ['codex'];
}

function formatPeerEndpointBrief(peer: PeerComputerDto): string | null {
  const active = peer.routes.find((r) => r.active) ?? peer.routes[0];
  if (active) {
    try {
      const u = new URL(active.endpoint);
      const base = `${u.hostname}:${u.port || '443'}`;
      return peer.relayRoute?.active ? `${base} + 中继` : base;
    } catch {
      return peer.relayRoute?.active ? `${active.endpoint} + 中继` : active.endpoint;
    }
  }
  if (peer.relayRoute?.active) {
    try {
      const u = new URL(peer.relayRoute.relayUrl);
      return `中继 · ${u.hostname}`;
    } catch {
      return '中继房间';
    }
  }
  return null;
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
  networkSnapshot = null,
  initialLoading = false,
  discovery,
  peers,
  companion,
  agentInstallStates,
  verifyStatuses,
  checkingPeerIds,
  busyAction,
  onToggleListening,
  onStartScan,
  onStopScan,
  onRefresh,
  onSelectPeer,
  onPeerAction,
  onOpenInstall,
  onOpenCreateGrant,
  onOpenAgentInstall,
  onOpenAgentSetup,
  onOpenInstalledAgentApp,
  onOpenPermissionGuide,
}: Props) {
  const pill = installation
    ? serviceStatePill(installation.state)
    : { label: '读取中', cls: 'pill-neutral' };
  const localPeer = peers.find((p) => p.isLocalMachine) ?? null;
  const localReady = installation !== null;
  const localStatusTone: DeviceStatusTone = !localReady
    ? 'pending'
    : installation.running
      ? 'connected'
      : installation.state === 'needs_attention' || installation.state === 'starting'
        ? 'pending'
        : 'offline';
  const codexInstalled = Boolean(installation?.readiness.codexDesktop.ready);
  const codexSkillReady = companion
    ? Boolean(
        companion.cli.upToDate &&
        (companion.skills.find((s) => s.id === 'codex')?.upToDate ?? true),
      )
    : true;
  const codexReady = Boolean(
    codexInstalled && installation?.installed && installation?.running && codexSkillReady,
  );
  const agyInstalled = Boolean(
    installation?.readiness.antigravity.installed ||
    installation?.readiness.antigravity.sidecarReady,
  );
  const agyReady = Boolean(agyInstalled && installation?.readiness.antigravity.sidecarReady);
  const ewLanListening = Boolean(installation?.readiness.easyWork.lanListening);
  const ewInstalled = Boolean(installation?.readiness.easyWork.detected || ewLanListening);
  const ewConnected = peers.some(
    (p) =>
      p.agentId === 'easywork' &&
      p.authorizationStatus === 'authorized' &&
      p.connectionStatus === 'connected',
  );
  const ewReady = Boolean(ewInstalled && (ewLanListening || ewConnected));
  const codexDl = agentInstallStates?.codex;
  const agyDl = agentInstallStates?.antigravity;
  const ewDl = agentInstallStates?.easywork;

  return (
    <div>
      <div className="page-header overview-header">
        <div>
          <h1 className="page-title">总览</h1>
          <p className="page-subtitle">
            {networkSnapshot?.config.networkMode === 'relay'
              ? '管理本机 Host 与中继隔离房间内电脑上的 Codex、Antigravity 连接。'
              : networkSnapshot?.config.networkMode === 'hybrid'
                ? '管理本机 Host 与局域网及中继房间内电脑上的 Codex、Antigravity 连接。'
                : '管理本机 Host 与局域网电脑上的 Codex、Antigravity 连接。'}
          </p>
        </div>
        <div className="header-actions">
          {discovery.scanning ? (
            <button type="button" className="btn" onClick={onStopScan}>
              停止扫描
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onStartScan}>
              {networkSnapshot?.config.networkMode === 'relay'
                ? '刷新中继房间'
                : networkSnapshot?.config.networkMode === 'hybrid'
                  ? '扫描设备'
                  : '扫描局域网'}
            </button>
          )}
          <button type="button" className="btn" onClick={onRefresh}>
            刷新状态
          </button>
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
                {!localReady
                  ? '正在读取本机 Host 与客户端状态...'
                  : installation.installed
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
            {!localReady ? null : !installation.installed ? (
              <button type="button" className="btn btn-primary" onClick={onOpenInstall}>
                安装 / 接管本机 Host
              </button>
            ) : (
              <>
                {installation.running && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-testid="overview-share-grant-btn"
                    onClick={onOpenCreateGrant}
                  >
                    分享授权
                  </button>
                )}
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
              </>
            )}
          </div>
        </div>

        {/* Local Agents Visual Strip */}
        <div className="local-agent-strip">
          <div
            className={`local-agent-tile ${localReady && codexInstalled ? 'is-clickable' : ''}`}
            data-testid="overview-agent-card-codex"
            title={localReady && codexInstalled ? '点击打开 Codex 或切换到前台' : undefined}
            onClick={() => {
              if (localReady && codexInstalled) onOpenInstalledAgentApp('codex');
            }}
            role={localReady && codexInstalled ? 'button' : undefined}
            tabIndex={localReady && codexInstalled ? 0 : undefined}
          >
            <div className="local-agent-tile-top">
              <CodexIcon size={24} />
              <div className="local-agent-tile-body">
                <div className="local-agent-tile-title">
                  <span>Codex</span>
                  <span
                    className={`dot ${
                      !localReady
                        ? 'dot-warn'
                        : codexReady
                          ? 'dot-success'
                          : codexInstalled
                            ? 'dot-warn'
                            : 'dot-neutral'
                    }`}
                  />
                </div>
                <div className="local-agent-tile-sub">
                  {!localReady
                    ? '检测中...'
                    : codexDl?.phase === 'downloading'
                      ? `下载中 ${codexDl.percent}%`
                      : codexReady
                        ? '已就绪'
                        : codexInstalled
                          ? '待配置'
                          : '未安装'}
                </div>
              </div>
            </div>
            {localReady && (
              <div className="local-agent-tile-actions">
                {!codexInstalled ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="overview-agent-install-codex"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenAgentInstall('codex');
                    }}
                  >
                    {codexDl?.phase === 'downloading' ? `下载 ${codexDl.percent}%` : '下载安装'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`btn btn-sm ${codexReady ? '' : 'btn-primary'}`}
                      data-testid="overview-agent-setup-codex"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAgentSetup('codex');
                      }}
                    >
                      一键配置
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="overview-agent-open-codex"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInstalledAgentApp('codex');
                      }}
                    >
                      打开
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <div
            className={`local-agent-tile ${localReady && agyInstalled ? 'is-clickable' : ''}`}
            data-testid="overview-agent-card-antigravity"
            title={localReady && agyInstalled ? '点击打开 Antigravity 或切换到前台' : undefined}
            onClick={() => {
              if (localReady && agyInstalled) onOpenInstalledAgentApp('antigravity');
            }}
            role={localReady && agyInstalled ? 'button' : undefined}
            tabIndex={localReady && agyInstalled ? 0 : undefined}
          >
            <div className="local-agent-tile-top">
              <AntigravityIcon size={24} />
              <div className="local-agent-tile-body">
                <div className="local-agent-tile-title">
                  <span>Antigravity</span>
                  <span
                    className={`dot ${
                      !localReady
                        ? 'dot-warn'
                        : agyReady
                          ? 'dot-success'
                          : agyInstalled
                            ? 'dot-warn'
                            : 'dot-neutral'
                    }`}
                  />
                </div>
                <div className="local-agent-tile-sub">
                  {!localReady
                    ? '检测中...'
                    : agyDl?.phase === 'downloading'
                      ? `下载中 ${agyDl.percent}%`
                      : agyReady
                        ? (formatAntigravityMeta(localPeer ?? ({} as PeerComputerDto)) ?? '运行中')
                        : agyInstalled
                          ? '待配置'
                          : '未安装'}
                </div>
              </div>
            </div>
            {localReady && (
              <div className="local-agent-tile-actions">
                {!agyInstalled ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="overview-agent-install-antigravity"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenAgentInstall('antigravity');
                    }}
                  >
                    {agyDl?.phase === 'downloading' ? `下载 ${agyDl.percent}%` : '下载安装'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`btn btn-sm ${agyReady ? '' : 'btn-primary'}`}
                      data-testid="overview-agent-setup-antigravity"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAgentSetup('antigravity');
                      }}
                    >
                      一键配置
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="overview-agent-open-antigravity"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInstalledAgentApp('antigravity');
                      }}
                    >
                      打开
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <div
            className={`local-agent-tile ${localReady && ewInstalled ? 'is-clickable' : ''}`}
            data-testid="overview-agent-card-easywork"
            title={localReady && ewInstalled ? '点击打开 EasyWork 或切换到前台' : undefined}
            onClick={() => {
              if (localReady && ewInstalled) onOpenInstalledAgentApp('easywork');
            }}
            role={localReady && ewInstalled ? 'button' : undefined}
            tabIndex={localReady && ewInstalled ? 0 : undefined}
          >
            <div className="local-agent-tile-top">
              <EasyWorkIcon size={24} />
              <div className="local-agent-tile-body">
                <div className="local-agent-tile-title">
                  <span>EasyWork</span>
                  <span
                    className={`dot ${
                      !localReady
                        ? 'dot-warn'
                        : ewReady
                          ? 'dot-success'
                          : ewInstalled
                            ? 'dot-warn'
                            : 'dot-neutral'
                    }`}
                  />
                </div>
                <div className="local-agent-tile-sub">
                  {!localReady
                    ? '检测中...'
                    : ewDl?.phase === 'downloading'
                      ? `下载中 ${ewDl.percent}%`
                      : ewConnected
                        ? '已接入'
                        : ewLanListening
                          ? '已开启直连'
                          : ewInstalled
                            ? '待配置'
                            : '未安装'}
                </div>
              </div>
            </div>
            {localReady && (
              <div className="local-agent-tile-actions">
                {!ewInstalled ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    data-testid="overview-agent-install-easywork"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenAgentInstall('easywork');
                    }}
                  >
                    {ewDl?.phase === 'downloading' ? `下载 ${ewDl.percent}%` : '下载安装'}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className={`btn btn-sm ${ewReady ? '' : 'btn-primary'}`}
                      data-testid="overview-agent-setup-easywork"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAgentSetup('easywork');
                      }}
                    >
                      一键配置
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="overview-agent-open-easywork"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenInstalledAgentApp('easywork');
                      }}
                    >
                      打开
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Merged-Computer / Per-Agent Table */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              {networkSnapshot?.config.networkMode &&
              networkSnapshot.config.networkMode !== 'direct'
                ? '可用电脑'
                : '局域网电脑'}
            </h2>
            <div className="card-subtitle">
              {initialLoading && peers.length === 0
                ? '正在读取局域网与已保存电脑...'
                : discovery.scanning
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
            {initialLoading
              ? '正在读取电脑列表，请稍候...'
              : '暂无电脑。点击「扫描局域网」或前往「局域网发现」手动录入 HTTPS 地址。'}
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
                const checking = checkingPeerIds.has(peer.id);
                const statusTone = peerAvatarStatusTone(peer, { checking });
                const agyMeta = formatAntigravityMeta(peer);

                return (
                  <Fragment key={peer.id}>
                    {agentRows.map((agentKind, idx) => {
                      const vState = verifyStatuses[`${peer.id}:${agentKind}`];
                      const pres = resolvePeerRowPresentation(peer, agentKind, {
                        checking,
                        ...(vState ? { verifyState: vState } : {}),
                      });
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
                            <span className={`pill ${pres.statusCls}`} title={pres.tooltip}>
                              {pres.statusLabel}
                            </span>
                          </td>
                          <td>
                            <div className="row-actions">
                              <button
                                type="button"
                                className={pres.actionBtnCls}
                                disabled={pres.actionDisabled}
                                title={pres.tooltip}
                                data-testid={
                                  isFirst &&
                                  (pres.actionKind === 'pair' ||
                                    pres.actionKind === 'repair' ||
                                    pres.actionKind === 'recover')
                                    ? 'open-pair-modal-btn'
                                    : undefined
                                }
                                onClick={() => onPeerAction(peer, agentKind, pres.actionKind)}
                              >
                                {pres.actionLabel}
                              </button>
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
