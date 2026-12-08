import type {
  DiscoverySessionDto,
  LocalInstallationDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';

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

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">总览</h1>
          <p className="page-subtitle">
            管理本机 Agent Hub Host 监听状态与局域网电脑连接；详细地址、指纹与诊断可在详情中查看。
          </p>
        </div>
        <div className="header-actions">
          {discovery.scanning ? (
            <button type="button" className="btn" onClick={onStopScan}>
              停止扫描
            </button>
          ) : (
            <button type="button" className="btn" onClick={onStartScan}>
              扫描局域网
            </button>
          )}
        </div>
      </div>

      {/* Local Host Summary Card */}
      <div className="card">
        <div className="card-header" style={{ marginBottom: 0 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="card-title" style={{ fontSize: 14 }}>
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
                Codex · {pill.label}
              </span>
              {installation?.readiness.antigravity.sidecarReady && (
                <span className="pill pill-success">
                  <span className="dot dot-success" />
                  Antigravity · 运行中
                </span>
              )}
              {installation?.readiness.easyWork.detected && (
                <span className="pill pill-neutral">EasyWork · 已安装</span>
              )}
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
          <div style={{ display: 'flex', gap: 8 }}>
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
      </div>

      {/* LAN Computers Concise List (§1 & §2: details live in HostDetailDrawer) */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">局域网电脑</h2>
            <div className="card-subtitle">
              {discovery.scanning
                ? '正在扫描并核验局域网 Host（随时可停止并保留已发现结果）...'
                : discovery.message || `共 ${peers.length} 台已发现或已保存的电脑`}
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
                <th>电脑</th>
                <th>连接状态</th>
                <th>授权状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {peers.map((peer) => {
                const conn = connectionPill(peer);
                const auth = authPill(peer);
                return (
                  <tr key={peer.id}>
                    <td>
                      <div
                        className="cell-primary"
                        style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                      >
                        <span>{peer.alias || peer.name}</span>
                        {peer.isLocalMachine && <span className="pill pill-neutral">本机</span>}
                      </div>
                      <div className="cell-sub">
                        {peer.agentId === 'easywork'
                          ? 'EasyWork'
                          : peer.supportsAntigravity
                            ? 'Codex · Antigravity'
                            : 'Codex Host'}
                        {peer.lastVerifiedAt
                          ? ` · 核验于 ${new Date(peer.lastVerifiedAt).toLocaleTimeString()}`
                          : ''}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${conn.cls}`}>{conn.label}</span>
                    </td>
                    <td>
                      <span className={`pill ${auth.cls}`}>{auth.label}</span>
                    </td>
                    <td>
                      <div className="row-actions">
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
