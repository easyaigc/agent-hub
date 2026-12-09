import { Fragment, useState } from 'react';
import type { DiscoverySessionDto, PeerComputerDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { AntigravityIcon, CodexIcon, ComputerDeviceAvatar, EasyWorkIcon } from './BrandIcons.js';
import { formatFingerprint } from './HostDetailDrawer.js';
import {
  buildPeerAgentRows,
  peerAvatarStatusTone,
  unifiedAgentStatusPill,
  type PeerAgentKind,
  type VerifyButtonStatus,
} from './OverviewPage.js';

interface Props {
  discovery: DiscoverySessionDto;
  peers: readonly PeerComputerDto[];
  verifyStatuses: Record<string, VerifyButtonStatus>;
  onStartScan: () => void;
  onStopScan: () => void;
  onProbeManual: (url: string) => Promise<void>;
  onSelectPeer: (peer: PeerComputerDto, focus?: PeerAgentKind) => void;
  onPairPeer: (peer: PeerComputerDto) => void;
  onVerifyPeer: (peerId: string, kind?: PeerAgentKind) => void;
  onVerifyAntigravity: (peer: PeerComputerDto) => void;
  onOpenPermissionGuide: () => void;
  onOpenLocalNetworkSettings: () => void;
}

export function DiscoveryPage({
  discovery,
  peers,
  verifyStatuses,
  onStartScan,
  onStopScan,
  onProbeManual,
  onSelectPeer,
  onPairPeer,
  onVerifyPeer,
  onVerifyAntigravity,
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
            发现局域网内的 Mac / Windows 电脑及其 Codex、Antigravity 客户端，或手动录入 HTTPS
            地址核验。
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
              仅接纳受支持的私有局域网或 Tailscale 地址，并核验对端真实 TLS 证书。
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

      {/* Verified Candidates — Merged Computer + Per-Agent Rows */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">已验证候选电脑</h2>
            <div className="card-subtitle">
              {discovery.message ||
                `第 ${discovery.generation} 轮发现 · 共 ${discovery.candidates.length} 台`}
            </div>
          </div>
        </div>

        {discovery.candidates.length === 0 ? (
          <div className="empty-state">
            尚未发现可核验的局域网候选。点击右上角「开始扫描」或使用手动 HTTPS 探测。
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
              {discovery.candidates.map((cand) => {
                const known = knownByHostId.get(cand.target.hostId);
                const resolvedPlatform =
                  cand.platform && cand.platform !== 'unknown' ? cand.platform : known?.platform;
                const effective: PeerComputerDto = known
                  ? {
                      ...known,
                      ...(cand.supportsAntigravity ? { supportsAntigravity: true } : {}),
                      ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
                    }
                  : cand;
                const agentRows = buildPeerAgentRows(effective);
                const isAuthorized = effective.authorizationStatus === 'authorized';
                const agyCount = effective.antigravity?.conversationCount;
                const agyMeta =
                  effective.antigravity?.mode === 'machine-v2'
                    ? typeof agyCount === 'number' && agyCount > 0
                      ? `v2 · ${agyCount} 会话`
                      : 'v2'
                    : effective.antigravity?.mode === 'bound-v1'
                      ? 'v1'
                      : null;

                return (
                  <Fragment key={cand.id}>
                    {agentRows.map((agentKind, idx) => {
                      const status = unifiedAgentStatusPill(effective, agentKind);
                      const isFirst = idx === 0;
                      const isLast = idx === agentRows.length - 1;
                      const rowClass =
                        `${!isFirst ? 'peer-sub-row' : ''} ${isLast ? 'peer-group-end' : ''}`.trim();

                      return (
                        <tr key={`${cand.id}:${agentKind}`} className={rowClass}>
                          {isFirst && (
                            <td rowSpan={agentRows.length} className="peer-group-cell">
                              <div className="peer-identity-cell">
                                <ComputerDeviceAvatar
                                  platform={effective.platform}
                                  statusTone={peerAvatarStatusTone(effective)}
                                />
                                <div className="peer-identity-text">
                                  <div className="cell-primary peer-title-row">
                                    <span>{effective.alias || cand.name}</span>
                                    {cand.isLocalMachine && (
                                      <span className="pill pill-neutral">本机</span>
                                    )}
                                  </div>
                                  <div className="cell-sub mono">
                                    {cand.routes[0]?.endpoint ?? '—'} ·{' '}
                                    {formatFingerprint(cand.fingerprint.slice(0, 8))}…
                                  </div>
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
                            <span className={`pill ${status.cls}`} title={effective.lastError}>
                              {status.label}
                            </span>
                          </td>
                          <td>
                            <div className="row-actions">
                              {isAuthorized ? (
                                (() => {
                                  const vState = verifyStatuses[`${effective.id}:${agentKind}`];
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
                                          ? onVerifyAntigravity(effective)
                                          : onVerifyPeer(effective.id, agentKind)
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
                                  onClick={() => onPairPeer(cand)}
                                >
                                  配对
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => onSelectPeer(effective, agentKind)}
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
