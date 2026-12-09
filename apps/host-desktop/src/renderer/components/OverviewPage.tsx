import type {
  DiscoverySessionDto,
  LocalInstallationDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';
import {
  AgentBrandChip,
  AntigravityIcon,
  CodexIcon,
  ComputerDeviceAvatar,
  EasyWorkIcon,
  OsPill,
} from './BrandIcons.js';

interface Props {
  installation: LocalInstallationDto | null;
  discovery: DiscoverySessionDto;
  peers: readonly PeerComputerDto[];
  busyAction: string | null;
  onToggleListening: (enabled: boolean) => void;
  onStartScan: () => void;
  onStopScan: () => void;
  onSelectPeer: (peer: PeerComputerDto) => void;
  onPairPeer: (peer: PeerComputerDto) => void;
  onVerifyPeer: (peerId: string) => void;
  onOpenInstall: () => void;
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

function connectionPill(peer: PeerComputerDto): { label: string; cls: string } {
  if (peer.reachabilityStatus === 'tls_mismatch') return { label: '证书变化', cls: 'pill-danger' };
  if (peer.connectionStatus === 'connected') return { label: '已连接', cls: 'pill-success' };
  if (peer.connectionStatus === 'connecting') return { label: '连接中', cls: 'pill-warn' };
  if (peer.reachabilityStatus === 'reachable') return { label: '已发现', cls: 'pill-neutral' };
  if (peer.reachabilityStatus === 'timeout') return { label: '超时', cls: 'pill-warn' };
  return { label: '未连接', cls: 'pill-neutral' };
}

function authPill(peer: PeerComputerDto): { label: string; cls: string } {
  switch (peer.authorizationStatus) {
    case 'authorized':
      return { label: '已授权', cls: 'pill-success' };
    case 'pending_verification':
      return { label: '待核对', cls: 'pill-warn' };
    case 'revoked':
      return { label: '授权已撤销', cls: 'pill-danger' };
    case 'credentials_rejected':
      return { label: '凭据被拒 (401)', cls: 'pill-danger' };
    case 'forbidden':
      return { label: '访问受限 (403)', cls: 'pill-danger' };
    default:
      return { label: '未配对', cls: 'pill-neutral' };
  }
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

function formatAntigravityChipDetail(peer: PeerComputerDto): string {
  const agy = peer.antigravity;
  if (agy) {
    const modeTag = agy.mode === 'machine-v2' ? 'v2' : agy.mode === 'bound-v1' ? 'v1' : '';
    if (typeof agy.conversationCount === 'number' && agy.conversationCount > 0) {
      return modeTag
        ? `${modeTag} · ${agy.conversationCount} 会话`
        : `${agy.conversationCount} 会话`;
    }
    if (agy.ready) {
      return modeTag ? `${modeTag} · 就绪` : '就绪';
    }
    return '待连接';
  }
  if (peer.capabilities.includes('antigravity:desktop:v2')) return 'v2';
  return '已支持';
}

export function OverviewPage({
  installation,
  discovery,
  peers,
  busyAction,
  onToggleListening,
  onStartScan,
  onStopScan,
  onSelectPeer,
  onPairPeer,
  onVerifyPeer,
  onOpenInstall,
  onOpenPermissionGuide,
}: Props) {
  const pill = installation
    ? serviceStatePill(installation.state)
    : { label: '读取中', cls: 'pill-neutral' };
  const localPeer = peers.find((p) => p.isLocalMachine) ?? null;
  const antigravityPeerCount = peers.filter((p) => p.supportsAntigravity).length;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">总览</h1>
          <p className="page-subtitle">
            直观查看本机与局域网电脑的系统类型、Codex 与 Antigravity（反重力）状态及实时会话。
          </p>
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

      {/* Local Host Visual Hero Card */}
      <div className="card local-hero-card">
        <div className="card-header" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <ComputerDeviceAvatar
              platform={installation?.platform}
              online={Boolean(installation?.running)}
              size="lg"
            />
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="card-title" style={{ fontSize: 15 }}>
                  {installation?.hostName ?? '本机 Host'}
                </span>
                <OsPill platform={installation?.platform} arch={installation?.arch} />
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
                            ? '已停止（自启暂挂，开启后恢复）'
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
          <div className="local-agent-tile">
            <CodexIcon size={24} />
            <div className="local-agent-tile-body">
              <div className="local-agent-tile-title">
                <span>Codex</span>
                <span
                  className={`dot ${installation?.readiness.codexDesktop.ready ? 'dot-success' : 'dot-neutral'}`}
                />
              </div>
              <div className="local-agent-tile-sub">
                {installation?.readiness.codexDesktop.ready
                  ? '原桌面运行时已就绪'
                  : '未检测到 Codex'}
              </div>
            </div>
          </div>

          <div
            className={`local-agent-tile ${localPeer?.supportsAntigravity ? 'is-clickable' : ''}`}
            onClick={() => {
              if (localPeer?.supportsAntigravity) onSelectPeer(localPeer);
            }}
            role={localPeer?.supportsAntigravity ? 'button' : undefined}
            tabIndex={localPeer?.supportsAntigravity ? 0 : undefined}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === ' ') && localPeer?.supportsAntigravity) {
                onSelectPeer(localPeer);
              }
            }}
          >
            <AntigravityIcon size={24} />
            <div className="local-agent-tile-body">
              <div className="local-agent-tile-title">
                <span>Antigravity</span>
                <span
                  className={`dot ${installation?.readiness.antigravity.sidecarReady ? 'dot-success' : 'dot-neutral'}`}
                />
              </div>
              <div className="local-agent-tile-sub">
                {installation?.readiness.antigravity.sidecarReady
                  ? localPeer?.antigravity?.mode === 'machine-v2'
                    ? `v2 整机就绪${typeof localPeer.antigravity.conversationCount === 'number' ? ` · ${localPeer.antigravity.conversationCount} 会话` : ''}`
                    : 'Sidecar 运行中'
                  : '待配置接入'}
              </div>
            </div>
          </div>

          <div className="local-agent-tile">
            <EasyWorkIcon size={24} />
            <div className="local-agent-tile-body">
              <div className="local-agent-tile-title">
                <span>EasyWork</span>
                <span
                  className={`dot ${installation?.readiness.easyWork.detected ? 'dot-success' : 'dot-neutral'}`}
                />
              </div>
              <div className="local-agent-tile-sub">
                {installation?.readiness.easyWork.detected ? '已安装原桌面端' : '未检测到安装'}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* LAN & Connected Computers List */}
      <div className="card">
        <div className="card-header">
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 className="card-title">局域网与已配对电脑</h2>
              {antigravityPeerCount > 0 && (
                <AgentBrandChip
                  kind="antigravity"
                  label={`${antigravityPeerCount} 台支持 Antigravity`}
                />
              )}
            </div>
            <div className="card-subtitle">
              {discovery.scanning
                ? '正在扫描并核验局域网 Host（随时可停止并保留已发现结果）...'
                : discovery.message || `共 ${peers.length} 台已发现或已授权的电脑`}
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
            暂无已发现或已保存的局域网电脑。点击「扫描局域网」或前往「局域网发现」手动录入 HTTPS
            地址。
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>电脑与系统</th>
                <th>已接入 Agent</th>
                <th>连接 / 授权</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {peers.map((peer) => {
                const conn = connectionPill(peer);
                const auth = authPill(peer);
                const endpointBrief = formatPeerEndpointBrief(peer);
                const isOnline =
                  peer.connectionStatus === 'connected' || peer.reachabilityStatus === 'reachable';
                return (
                  <tr key={peer.id}>
                    <td>
                      <div className="peer-identity-cell">
                        <ComputerDeviceAvatar platform={peer.platform} online={isOnline} />
                        <div className="peer-identity-text">
                          <div className="cell-primary peer-title-row">
                            <span>{peer.alias || peer.name}</span>
                            {peer.isLocalMachine && <span className="pill pill-neutral">本机</span>}
                            <OsPill platform={peer.platform} />
                          </div>
                          <div className="cell-sub">
                            {endpointBrief ? <span className="mono">{endpointBrief}</span> : null}
                            {endpointBrief && peer.lastVerifiedAt ? ' · ' : ''}
                            {peer.lastVerifiedAt
                              ? `核验于 ${new Date(peer.lastVerifiedAt).toLocaleTimeString()}`
                              : ''}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className="agent-chip-row">
                        {peer.agentId === 'easywork' ? (
                          <AgentBrandChip kind="easywork" label="EasyWork" />
                        ) : (
                          <>
                            <AgentBrandChip kind="codex" label="Codex" />
                            {peer.supportsAntigravity && (
                              <AgentBrandChip
                                kind="antigravity"
                                label="Antigravity"
                                detail={formatAntigravityChipDetail(peer)}
                                onClick={() => onSelectPeer(peer)}
                                title="点击查看该电脑的 Antigravity 会话与状态"
                              />
                            )}
                          </>
                        )}
                      </div>
                    </td>
                    <td>
                      <div
                        style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
                      >
                        <span className={`pill ${conn.cls}`}>{conn.label}</span>
                        <span className={`pill ${auth.cls}`}>{auth.label}</span>
                      </div>
                    </td>
                    <td>
                      <div className="row-actions">
                        {peer.authorizationStatus === 'authorized' && peer.supportsAntigravity && (
                          <button
                            type="button"
                            className="btn btn-sm btn-antigravity"
                            data-testid="peer-antigravity-btn"
                            onClick={() => onSelectPeer(peer)}
                          >
                            <AntigravityIcon size={13} />
                            <span>反重力</span>
                          </button>
                        )}
                        {peer.authorizationStatus === 'authorized' ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onVerifyPeer(peer.id)}
                          >
                            核验
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            data-testid="open-pair-modal-btn"
                            onClick={() => onPairPeer(peer)}
                          >
                            {peer.authorizationStatus === 'revoked' ? '重新授权' : '配对'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          data-testid="peer-detail-btn"
                          onClick={() => onSelectPeer(peer)}
                        >
                          详情
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
