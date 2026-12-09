import { useState } from 'react';
import type { DiscoverySessionDto, PeerComputerDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { AgentBrandChip, AntigravityIcon, ComputerDeviceAvatar, OsPill } from './BrandIcons.js';
import { formatFingerprint } from './HostDetailDrawer.js';

interface Props {
  discovery: DiscoverySessionDto;
  peers: readonly PeerComputerDto[];
  onStartScan: () => void;
  onStopScan: () => void;
  onProbeManual: (url: string) => Promise<void>;
  onSelectPeer: (peer: PeerComputerDto) => void;
  onPairPeer: (peer: PeerComputerDto) => void;
  onOpenPermissionGuide: () => void;
  onOpenLocalNetworkSettings: () => void;
}

export function DiscoveryPage({
  discovery,
  peers,
  onStartScan,
  onStopScan,
  onProbeManual,
  onSelectPeer,
  onPairPeer,
  onOpenPermissionGuide,
  onOpenLocalNetworkSettings,
}: Props) {
  const [manualUrl, setManualUrl] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const knownByHostId = new Map(peers.map((p) => [p.target.hostId, p]));

  const handleProbe = async (e: React.FormEvent) => {
    e.preventDefault();
    setProbeError(null);
    setProbing(true);
    try {
      await onProbeManual(manualUrl.trim());
      setManualUrl('');
    } catch (err) {
      setProbeError(formatUserVisibleError(err, '手动探测失败'));
    } finally {
      setProbing(false);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">局域网发现</h1>
          <p className="page-subtitle">
            自动识别局域网中的 Mac / Windows 电脑及其 Codex 与
            Antigravity（反重力）能力，也可手动录入 HTTPS 地址核验真实证书。
          </p>
        </div>
        <div className="header-actions">
          {discovery.scanning ? (
            <button type="button" className="btn" onClick={onStopScan}>
              停止扫描
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onStartScan}>
              开始扫描
            </button>
          )}
        </div>
      </div>

      {discovery.permissionStatus === 'policy_denied' && (
        <div className="banner banner-warn">
          <div>
            <strong>macOS 本地网络权限当前受限</strong>
            <div>
              请在「系统设置 → 隐私与安全性 → 本地网络」允许 Agent Hub Host Manager
              后重新点击扫描；也可以直接使用下方已知 HTTPS 地址复测。
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={onOpenLocalNetworkSettings}
            >
              打开系统设置
            </button>
            <button type="button" className="btn btn-sm" onClick={onOpenPermissionGuide}>
              配置引导
            </button>
            <button type="button" className="btn btn-sm" onClick={onStartScan}>
              重新核验
            </button>
          </div>
        </div>
      )}

      {/* Manual HTTPS Probe */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">手动录入 HTTPS 地址</h2>
            <div className="card-subtitle">
              仅接纳受支持的私有局域网或 Tailscale 地址，禁止重定向与绕经代理，并核验对端真实 TLS
              证书。
            </div>
          </div>
        </div>
        <form
          onSubmit={(e) => void handleProbe(e)}
          style={{ display: 'flex', gap: 8, alignItems: 'center' }}
        >
          <input
            type="url"
            className="input"
            style={{ flex: 1 }}
            placeholder="例如：https://192.168.8.199:8796"
            value={manualUrl}
            onChange={(e) => setManualUrl(e.target.value)}
            required
          />
          <button type="submit" className="btn btn-primary" disabled={probing}>
            {probing ? '正在核验...' : '探测并核验'}
          </button>
        </form>
        {probeError && (
          <div className="banner banner-danger" style={{ marginTop: 10, marginBottom: 0 }}>
            <div>{probeError}</div>
          </div>
        )}
      </div>

      {/* Verified Candidates */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">已验证候选电脑</h2>
            <div className="card-subtitle">
              {discovery.message ||
                `第 ${discovery.generation} 轮发现 · 共 ${discovery.candidates.length} 台候选`}
            </div>
          </div>
          <span className="pill pill-neutral">mDNS 与局域网扫描已核验真实 TLS 证书</span>
        </div>

        {discovery.candidates.length === 0 ? (
          <div className="empty-state">
            尚未发现可核验的局域网候选。点击右上角「开始扫描」或使用手动 HTTPS 探测。
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>电脑与系统</th>
                <th>支持 Agent</th>
                <th>路线与指纹</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {discovery.candidates.map((cand) => {
                const known = knownByHostId.get(cand.target.hostId);
                const effective = known ?? cand;
                const isAuthorized = effective.authorizationStatus === 'authorized';
                const supportsAgy = Boolean(cand.supportsAntigravity || known?.supportsAntigravity);
                const agyCount = known?.antigravity?.conversationCount;
                return (
                  <tr key={cand.id}>
                    <td>
                      <div className="peer-identity-cell">
                        <ComputerDeviceAvatar
                          platform={effective.platform ?? cand.platform}
                          online
                        />
                        <div className="peer-identity-text">
                          <div className="cell-primary peer-title-row">
                            <span>{effective.alias || cand.name}</span>
                            {cand.isLocalMachine && <span className="pill pill-neutral">本机</span>}
                            <OsPill platform={effective.platform ?? cand.platform} />
                            {isAuthorized && <span className="pill pill-success">已授权</span>}
                          </div>
                          <div className="mono cell-sub">{cand.target.hostId}</div>
                        </div>
                      </div>
                    </td>
                    <td>
                      <div className="agent-chip-row">
                        {cand.agentId === 'easywork' ? (
                          <AgentBrandChip kind="easywork" label="EasyWork" />
                        ) : (
                          <>
                            <AgentBrandChip kind="codex" label="Codex" />
                            {supportsAgy && (
                              <AgentBrandChip
                                kind="antigravity"
                                label="Antigravity"
                                detail={
                                  typeof agyCount === 'number' && agyCount > 0
                                    ? `${agyCount} 会话`
                                    : known?.antigravity?.mode === 'machine-v2'
                                      ? 'v2 就绪'
                                      : '已支持'
                                }
                                onClick={() => onSelectPeer(effective)}
                              />
                            )}
                          </>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="mono" style={{ fontSize: 12 }}>
                        {cand.routes[0]?.endpoint ?? '—'}
                      </div>
                      <div className="mono cell-sub">
                        {formatFingerprint(cand.fingerprint.slice(0, 16))}… ·{' '}
                        {cand.connectionMode === 'host-key' ? 'v1 密钥' : '兼容模式'}
                      </div>
                    </td>
                    <td>
                      <div className="row-actions">
                        {isAuthorized && supportsAgy ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-antigravity"
                            onClick={() => onSelectPeer(effective)}
                          >
                            <AntigravityIcon size={13} />
                            <span>反重力</span>
                          </button>
                        ) : !isAuthorized ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            data-testid="open-pair-modal-btn"
                            onClick={() => onPairPeer(cand)}
                          >
                            核验并配对
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onSelectPeer(effective)}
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
