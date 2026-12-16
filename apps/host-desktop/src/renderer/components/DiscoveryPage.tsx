import { useState } from 'react';
import type {
  DiscoverySessionDto,
  NetworkModeSnapshotDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { groupComputerPeers } from '../../shared/peer-groups.js';
import { PeerTable } from './PeerTable.js';
import type { PeerAgentKind, PeerPrimaryActionKind, VerifyButtonStatus } from './peer-status.js';

interface Props {
  discovery: DiscoverySessionDto;
  peers: readonly PeerComputerDto[];
  networkSnapshot: NetworkModeSnapshotDto | null;
  verifyStatuses: Record<string, VerifyButtonStatus>;
  checkingPeerIds: ReadonlySet<string>;
  onStartScan: () => void;
  onStopScan: () => void;
  onProbeManual: (url: string) => Promise<void>;
  onSelectPeer: (peer: PeerComputerDto, focus?: PeerAgentKind) => void;
  onPeerAction: (
    peer: PeerComputerDto,
    kind: PeerAgentKind,
    actionKind: PeerPrimaryActionKind,
  ) => void;
  onOpenPermissionGuide: () => void;
  onOpenLocalNetworkSettings: () => void;
}

export function DiscoveryPage({
  discovery,
  peers,
  networkSnapshot,
  verifyStatuses,
  checkingPeerIds,
  onStartScan,
  onStopScan,
  onProbeManual,
  onSelectPeer,
  onPeerAction,
  onOpenPermissionGuide,
  onOpenLocalNetworkSettings,
}: Props) {
  const [manualUrl, setManualUrl] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const groups = groupComputerPeers(discovery.candidates);
  const knownById = new Map(peers.map((p) => [p.id, p]));
  const currentMode = networkSnapshot?.config.networkMode ?? 'direct';
  const modeBadgeLabel =
    currentMode === 'relay'
      ? '纯中继模式'
      : currentMode === 'hybrid'
        ? '混合模式（直连 + 中继）'
        : '局域网直连模式';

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
          <h1 className="page-title">
            {currentMode === 'direct' ? '局域网发现' : '跨网与局域网发现'}
          </h1>
          <p className="page-subtitle">
            {currentMode === 'relay'
              ? '仅从当前已配置的中继隔离房间拉取在线主机（不广播局域网 mDNS），首次配对须核对完整目标与证书指纹。'
              : currentMode === 'hybrid'
                ? '同时扫描局域网并拉取中继隔离房间在线主机，按完整目标合并路线（优先直连，中继自动兜底）。'
                : '发现局域网内的 Mac / Windows 电脑及其 Codex、Antigravity 和 EasyWork 客户端，或手动录入 HTTPS 地址核验。'}
          </p>
        </div>
        <div className="header-actions" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="pill pill-neutral">{modeBadgeLabel}</span>
          {discovery.scanning ? (
            <button type="button" className="btn" onClick={onStopScan}>
              停止扫描
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onStartScan}>
              {currentMode === 'relay' ? '刷新中继房间' : '开始扫描'}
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
              请输入局域网或 Tailscale 的 HTTPS 地址。Codex 和 Antigravity 默认使用 8796，EasyWork
              使用 4319。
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
              {[
                `共 ${groups.length} 台电脑`,
                discovery.message || `第 ${discovery.generation} 轮发现`,
              ].join(' · ')}
            </div>
          </div>
        </div>

        {discovery.candidates.length === 0 ? (
          <div className="empty-state">
            尚未发现可核验的局域网候选。点击右上角「开始扫描」或使用手动 HTTPS 探测。
          </div>
        ) : (
          <PeerTable
            groups={groups}
            knownById={knownById}
            checkingPeerIds={checkingPeerIds}
            verifyStatuses={verifyStatuses}
            onPeerAction={onPeerAction}
            onSelectPeer={onSelectPeer}
          />
        )}
      </div>
    </div>
  );
}
