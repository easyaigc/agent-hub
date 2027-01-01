import { NoticeDialog } from './NoticeDialog.js';
import { useState } from 'react';
import type { DiscoverySessionDto, PeerComputerDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { PeerTable } from './PeerTable.js';
import type { PeerAgentKind, PeerPrimaryActionKind, VerifyButtonStatus } from './peer-status.js';

interface Props {
  discovery: DiscoverySessionDto;
  groups: readonly PeerComputerDto[][];
  peers: readonly PeerComputerDto[];
  verifyStatuses: Record<string, VerifyButtonStatus>;
  checkingPeerIds: ReadonlySet<string>;
  onProbeManual: (url: string) => Promise<void>;
  onSelectPeer: (peer: PeerComputerDto, focus?: PeerAgentKind) => void;
  onPeerAction: (
    peer: PeerComputerDto,
    kind: PeerAgentKind,
    actionKind: PeerPrimaryActionKind,
  ) => void;
  onOpenPermissionGuide: () => void;
}

export function DiscoveryPage({
  discovery,
  groups,
  peers,
  verifyStatuses,
  checkingPeerIds,
  onProbeManual,
  onSelectPeer,
  onPeerAction,
  onOpenPermissionGuide,
}: Props) {
  const [manualUrl, setManualUrl] = useState('');
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const knownById = new Map(peers.filter((p) => !p.isLocalMachine).map((p) => [p.id, p]));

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
          <NoticeDialog title="手动探测失败" onDismiss={() => setProbeError(null)}>
            {probeError}
          </NoticeDialog>
        )}
      </div>

      {/* Verified Candidates — Merged Computer + Per-Agent Rows */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">已发现的其他电脑</h2>
            <div className="card-subtitle">
              {[
                `共 ${groups.length} 台`,
                discovery.permissionStatus === 'policy_denied' ? null : discovery.message,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          {discovery.permissionStatus === 'policy_denied' && (
            <button type="button" className="btn btn-sm" onClick={onOpenPermissionGuide}>
              本地网络权限受限 · 配置引导
            </button>
          )}
        </div>

        {groups.length === 0 ? (
          <div className="empty-state">
            {discovery.scanning
              ? '正在查找其他电脑…'
              : '尚未发现其他电脑。可重新扫描或在上方输入 HTTPS 地址。'}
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
