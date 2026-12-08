import { useState } from 'react';
import type { InboundBindingsSnapshotDto, PeerComputerDto } from '../../shared/ipc-contract.js';

interface Props {
  inbound: InboundBindingsSnapshotDto;
  savedPeers: readonly PeerComputerDto[];
  onRefreshInbound: () => void;
  onRevokeInbound: (publicKeySha256: string) => Promise<void>;
  onSetInboundAlias: (publicKeySha256: string, alias: string) => Promise<void>;
  onVerifyPeer: (peerId: string) => void;
  onDisconnectPeer: (peerId: string) => void;
  onForgetPeer: (peerId: string) => void;
  onPairPeer: (peer: PeerComputerDto) => void;
  onSelectPeer: (peer: PeerComputerDto) => void;
}

export function AuthorizationPage({
  inbound,
  savedPeers,
  onRefreshInbound,
  onRevokeInbound,
  onSetInboundAlias,
  onVerifyPeer,
  onDisconnectPeer,
  onForgetPeer,
  onPairPeer,
  onSelectPeer,
}: Props) {
  const [revokingSha, setRevokingSha] = useState<string | null>(null);
  const [confirmRevokeTarget, setConfirmRevokeTarget] = useState<{
    sha: string;
    label: string;
  } | null>(null);
  const [editingSha, setEditingSha] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const handleRevoke = async (sha: string) => {
    setConfirmRevokeTarget(null);
    setRevokingSha(sha);
    setActionNotice(null);
    try {
      await onRevokeInbound(sha);
      setActionNotice(
        `已确认撤销设备 ${sha.slice(0, 12)} 的入站授权（已写入持久回执并即时断开活动通道）。`,
      );
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : '撤销失败，已保留原操作回执以便查询');
    } finally {
      setRevokingSha(null);
    }
  };

  const handleSaveAlias = async (sha: string) => {
    await onSetInboundAlias(sha, aliasDraft);
    setEditingSha(null);
    setAliasDraft('');
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">授权管理</h1>
          <p className="page-subtitle">
            管理本机授予其他设备的入站绑定（支持按目标撤销与回执核对），以及本机保存的远端 Host
            连接。
          </p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" onClick={onRefreshInbound}>
            刷新本机授权
          </button>
        </div>
      </div>

      {actionNotice && (
        <div className="banner banner-info">
          <div>{actionNotice}</div>
        </div>
      )}

      {/* Inbound Bindings (Granted by THIS Host) */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">本机授予设备的授权（入站）</h2>
            <div className="card-subtitle">
              {inbound.checkedAt
                ? `最后核验时间：${new Date(inbound.checkedAt).toLocaleString()}${inbound.stale ? '（离线/快照）' : ''}`
                : '通过本机私有管理 IPC 读取实时权威绑定列表'}
            </div>
          </div>
          <span
            className={`pill ${inbound.supported && !inbound.stale ? 'pill-success' : 'pill-warn'}`}
          >
            {inbound.supported && !inbound.stale ? '权威实时状态' : '只读快照 / 需运行 Host'}
          </span>
        </div>

        {inbound.legacyNotice && (
          <div className="banner banner-warn">
            <div>
              <strong>{inbound.legacyNotice}</strong>
              <div>
                仍保留本机接管、启停与既有运行能力；升级到新版 Host 后将启用实时本机授权列表与撤销。
              </div>
            </div>
          </div>
        )}

        {inbound.error && (
          <div className="banner banner-danger">
            <div>{inbound.error}</div>
          </div>
        )}

        {inbound.bindings.length === 0 ? (
          <div className="empty-state">
            {inbound.supported ? '本机当前尚无已配对的入站设备绑定。' : '暂无最近核验的授权快照。'}
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>设备显示名 / 公钥摘要</th>
                <th>授权来源</th>
                <th>状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {inbound.bindings.map((binding) => (
                <tr key={binding.publicKeySha256}>
                  <td>
                    {editingSha === binding.publicKeySha256 ? (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <input
                          className="input"
                          style={{ height: 24, width: 160 }}
                          value={aliasDraft}
                          placeholder="本机显示别名"
                          onChange={(e) => setAliasDraft(e.target.value)}
                        />
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => void handleSaveAlias(binding.publicKeySha256)}
                        >
                          保存
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setEditingSha(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="cell-primary">
                          {binding.alias || `设备 ${binding.publicKeySha256.slice(0, 12)}`}
                        </div>
                        <div className="mono cell-sub">{binding.publicKeySha256}</div>
                      </>
                    )}
                  </td>
                  <td>{binding.hostKeyAuthorized ? 'Host 管理密钥 v1' : '历史绑定'}</td>
                  <td>
                    <span className={`pill ${binding.revoked ? 'pill-danger' : 'pill-success'}`}>
                      {binding.revoked ? '授权已撤销' : '已授权'}
                    </span>
                  </td>
                  <td>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setEditingSha(binding.publicKeySha256);
                          setAliasDraft(binding.alias ?? '');
                        }}
                      >
                        别名
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        data-testid="revoke-inbound-btn"
                        disabled={
                          binding.revoked ||
                          !inbound.supported ||
                          inbound.stale ||
                          revokingSha === binding.publicKeySha256
                        }
                        onClick={() =>
                          setConfirmRevokeTarget({
                            sha: binding.publicKeySha256,
                            label: binding.alias || `设备 ${binding.publicKeySha256.slice(0, 12)}`,
                          })
                        }
                      >
                        {revokingSha === binding.publicKeySha256
                          ? '撤销中...'
                          : binding.revoked
                            ? '已撤销'
                            : '撤销授权'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Outbound Saved Remote Connections */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">本机保存的远端连接（出站）</h2>
            <div className="card-subtitle">
              单纯断开保留凭据与配置；移除本机记录将撤销本机密钥与配置，远端记录由目标 Host
              所有者管理。
            </div>
          </div>
        </div>

        {savedPeers.length === 0 ? (
          <div className="empty-state">尚未保存任何远端 Host 连接。</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>目标电脑</th>
                <th>连接状态</th>
                <th>授权状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {savedPeers.map((peer) => (
                <tr key={peer.id}>
                  <td>
                    <div className="cell-primary">{peer.alias || peer.name}</div>
                    <div className="mono cell-sub">{peer.target.hostId}</div>
                  </td>
                  <td>
                    <span
                      className={`pill ${
                        peer.connectionStatus === 'connected' ? 'pill-success' : 'pill-neutral'
                      }`}
                    >
                      {peer.connectionStatus === 'connected' ? '已连接' : '已断开'}
                    </span>
                  </td>
                  <td>
                    <span
                      className={`pill ${
                        peer.authorizationStatus === 'authorized'
                          ? 'pill-success'
                          : peer.authorizationStatus === 'pending_verification'
                            ? 'pill-warn'
                            : 'pill-danger'
                      }`}
                    >
                      {peer.authorizationStatus === 'authorized'
                        ? '已授权'
                        : peer.authorizationStatus === 'pending_verification'
                          ? '待核对'
                          : peer.authorizationStatus === 'revoked'
                            ? '授权已撤销'
                            : '需重新配对'}
                    </span>
                  </td>
                  <td>
                    <div className="row-actions">
                      {peer.authorizationStatus === 'authorized' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onVerifyPeer(peer.id)}
                          >
                            重连核验
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onDisconnectPeer(peer.id)}
                          >
                            断开
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() => onPairPeer(peer)}
                        >
                          {peer.pendingClaim ? '恢复配对' : '重新配对'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onSelectPeer(peer)}
                      >
                        详情
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => onForgetPeer(peer.id)}
                      >
                        移除
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {confirmRevokeTarget && (
        <div className="modal-backdrop" onClick={() => setConfirmRevokeTarget(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} role="dialog">
            <div className="modal-scroll">
              <h2 className="modal-title">确认撤销设备入站授权</h2>
              <p className="modal-desc">
                撤销将通过稳定操作 ID
                持久化回执并立即断开该设备的活动连接，不影响其他已配对设备与进行中的原桌面任务。
              </p>
              <div className="card" style={{ padding: '8px 10px', marginBottom: 12 }}>
                <div className="cell-primary">{confirmRevokeTarget.label}</div>
                <div className="mono cell-sub">{confirmRevokeTarget.sha}</div>
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn"
                  data-testid="revoke-modal-cancel"
                  onClick={() => setConfirmRevokeTarget(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  data-testid="revoke-modal-confirm"
                  onClick={() => void handleRevoke(confirmRevokeTarget.sha)}
                >
                  确认撤销授权
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
