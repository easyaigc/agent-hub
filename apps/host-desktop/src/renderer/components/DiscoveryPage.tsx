import { useState } from 'react';
import type { DiscoverySessionDto, PeerComputerDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { formatFingerprint } from './HostDetailDrawer.js';

interface Props {
  discovery: DiscoverySessionDto;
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
            通过 Bonjour / NWBrowser 浏览受支持的私有局域网 Host，或手动录入 HTTPS
            地址核验真实证书与目标身份。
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
            placeholder="例如：https://192.168.1.24:8795"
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
          <span className="pill pill-neutral">mDNS 命中仅作候选，需核验后配对</span>
        </div>

        {discovery.candidates.length === 0 ? (
          <div className="empty-state">
            尚未发现可核验的局域网候选。点击右上角「开始扫描」或使用手动 HTTPS 探测。
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>电脑与 Host ID</th>
                <th>路线</th>
                <th>证书指纹（前 16 位）</th>
                <th>配对模式</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {discovery.candidates.map((cand) => (
                <tr key={cand.id}>
                  <td>
                    <div
                      className="cell-primary"
                      style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                    >
                      <span>{cand.name}</span>
                      {cand.isLocalMachine && <span className="pill pill-neutral">本机</span>}
                      <span className="pill pill-neutral">
                        {cand.agentId === 'easywork'
                          ? 'EasyWork'
                          : cand.supportsAntigravity
                            ? 'Codex · Antigravity'
                            : 'Codex'}
                      </span>
                    </div>
                    <div className="mono cell-sub">{cand.target.hostId}</div>
                  </td>
                  <td className="mono">{cand.routes[0]?.endpoint ?? '—'}</td>
                  <td className="mono">{formatFingerprint(cand.fingerprint.slice(0, 16))}…</td>
                  <td>
                    <span className="pill pill-neutral">
                      {cand.connectionMode === 'host-key' ? 'v1 管理密钥' : '旧兼容模式'}
                    </span>
                  </td>
                  <td>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        data-testid="open-pair-modal-btn"
                        onClick={() => onPairPeer(cand)}
                      >
                        核验并配对
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onSelectPeer(cand)}
                      >
                        详情
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
