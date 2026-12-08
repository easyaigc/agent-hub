import type { PeerComputerDto } from '../../shared/ipc-contract.js';

interface Props {
  peer: PeerComputerDto;
  onClose: () => void;
  onPair: (peer: PeerComputerDto) => void;
  onVerify: (peerId: string) => void;
  onDisconnect: (peerId: string) => void;
  onForget: (peerId: string) => void;
}

export function formatFingerprint(fp: string): string {
  if (!fp) return '—';
  const clean = fp.toUpperCase();
  return clean.match(/.{1,4}/g)?.join(' ') ?? clean;
}

export function FingerprintGroups({ fingerprint }: { fingerprint: string }) {
  if (!fingerprint) return <span>—</span>;
  const groups = fingerprint.toUpperCase().match(/.{1,4}/g) ?? [fingerprint.toUpperCase()];
  return (
    <div className="fp-groups" aria-label={fingerprint}>
      {groups.map((group, idx) => (
        <span key={`${group}-${idx}`} className="fp-group">
          {group}
        </span>
      ))}
    </div>
  );
}

function reachabilityLabel(status: PeerComputerDto['reachabilityStatus']): string {
  switch (status) {
    case 'reachable':
      return '可达';
    case 'unreachable':
      return '不可达';
    case 'timeout':
      return '连接超时';
    case 'permission_denied':
      return '本地网络权限受限';
    case 'tls_mismatch':
      return 'TLS 证书变化';
    case 'target_mismatch':
      return '目标身份不符';
    default:
      return '待核验';
  }
}

function connectionLabel(status: PeerComputerDto['connectionStatus']): string {
  switch (status) {
    case 'connected':
      return '已连接';
    case 'connecting':
      return '连接中';
    case 'error':
      return '连接异常';
    default:
      return '未连接';
  }
}

function authorizationLabel(status: PeerComputerDto['authorizationStatus']): string {
  switch (status) {
    case 'authorized':
      return '已授权';
    case 'pending_verification':
      return '待核对';
    case 'revoked':
      return '授权已撤销';
    case 'credentials_rejected':
      return '凭据被拒 (401)';
    case 'forbidden':
      return '访问受限 (403)';
    default:
      return '未配对';
  }
}

export function HostDetailDrawer({
  peer,
  onClose,
  onPair,
  onVerify,
  onDisconnect,
  onForget,
}: Props) {
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer-panel" onClick={(e) => e.stopPropagation()} aria-label="电脑详情">
        <div className="drawer-header">
          <div>
            <div className="cell-primary" style={{ fontSize: 15 }}>
              {peer.alias || peer.name}
            </div>
            <div className="cell-sub">
              {peer.agentId === 'easywork' ? 'EasyWork 内置 Host' : 'Codex Host'} · Host ID{' '}
              <span className="mono">{peer.target.hostId}</span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="drawer-close-btn"
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        <div className="drawer-body">
          {peer.certificateChanged && (
            <div className="banner banner-danger">
              <div>
                <strong>TLS 证书已变化</strong>
                <div>受影响路线已自动停用。请在目标机核对最新完整 SHA-256 指纹后再重新验证。</div>
              </div>
            </div>
          )}

          {peer.lastError && (
            <div className="banner banner-warn">
              <div>
                <strong>最近诊断提示</strong>
                <div>{peer.lastError}</div>
              </div>
            </div>
          )}

          <div className="drawer-section">
            <h3 className="drawer-section-title">身份与核验状态</h3>
            <div className="kv-grid">
              <div className="kv-key">完整机器目标</div>
              <div className="kv-val mono">
                {peer.target.agentId} / {peer.target.hostId} / {peer.target.workspaceId} /{' '}
                {peer.target.runtimeId}
              </div>
              <div className="kv-key">发现状态</div>
              <div className="kv-val">
                {peer.discoveryStatus === 'saved'
                  ? '已保存'
                  : peer.discoveryStatus === 'manual'
                    ? '手动核验'
                    : '已发现'}
              </div>
              <div className="kv-key">可达状态</div>
              <div className="kv-val">{reachabilityLabel(peer.reachabilityStatus)}</div>
              <div className="kv-key">连接状态</div>
              <div className="kv-val">{connectionLabel(peer.connectionStatus)}</div>
              <div className="kv-key">授权状态</div>
              <div className="kv-val">{authorizationLabel(peer.authorizationStatus)}</div>
              <div className="kv-key">最后核验</div>
              <div className="kv-val">
                {peer.lastVerifiedAt ? new Date(peer.lastVerifiedAt).toLocaleString() : '尚未核验'}
              </div>
            </div>
          </div>

          <div className="drawer-section">
            <h3 className="drawer-section-title">TLS 证书指纹（SHA-256）</h3>
            <div className="card" style={{ padding: 10, marginBottom: 0 }}>
              <FingerprintGroups fingerprint={peer.fingerprint} />
              <div className="cell-sub" style={{ marginTop: 4 }}>
                {peer.trustedFingerprint
                  ? '已固定可信指纹；每次连接均校验对端实际证书。'
                  : '候选证书指纹，请与目标电脑确认后再提交配对。'}
              </div>
            </div>
          </div>

          <div className="drawer-section">
            <h3 className="drawer-section-title">可用路线（LAN / Tailscale）</h3>
            {peer.routes.length === 0 ? (
              <div className="cell-sub">暂无可用 HTTPS 路线</div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>类型</th>
                    <th>地址</th>
                    <th>状态</th>
                  </tr>
                </thead>
                <tbody>
                  {peer.routes.map((route) => (
                    <tr key={route.endpoint}>
                      <td>{route.kind === 'tailscale' ? 'Tailscale' : 'LAN'}</td>
                      <td className="mono">{route.endpoint}</td>
                      <td>
                        <span className={`pill ${route.active ? 'pill-success' : 'pill-neutral'}`}>
                          {route.active ? '启用' : '停用'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="drawer-section">
            <h3 className="drawer-section-title">已声明能力</h3>
            {peer.capabilities.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {peer.capabilities.map((cap) => (
                  <span key={cap} className="pill pill-neutral">
                    {cap}
                  </span>
                ))}
              </div>
            ) : (
              <div className="cell-sub">完成认证连接后将读取该 Host 实际声明的能力列表。</div>
            )}
          </div>

          {peer.devicePublicKeySha256 && (
            <div className="drawer-section">
              <h3 className="drawer-section-title">本机设备公钥摘要</h3>
              <FingerprintGroups fingerprint={peer.devicePublicKeySha256} />
            </div>
          )}

          <div className="drawer-section" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {peer.authorizationStatus !== 'authorized' ? (
              <button
                type="button"
                className="btn btn-primary"
                data-testid="drawer-pair-btn"
                onClick={() => onPair(peer)}
              >
                {peer.authorizationStatus === 'revoked'
                  ? '重新授权配对'
                  : peer.pendingClaim
                    ? '恢复待核对配对'
                    : '核验并配对'}
              </button>
            ) : (
              <>
                <button type="button" className="btn btn-primary" onClick={() => onVerify(peer.id)}>
                  重新核验连接
                </button>
                <button type="button" className="btn" onClick={() => onDisconnect(peer.id)}>
                  断开连接
                </button>
              </>
            )}
            {peer.discoveryStatus === 'saved' && (
              <button type="button" className="btn btn-danger" onClick={() => onForget(peer.id)}>
                移除本机记录
              </button>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
