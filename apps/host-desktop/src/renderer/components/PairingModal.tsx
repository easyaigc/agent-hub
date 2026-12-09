import { useState } from 'react';
import type { PairHostInput, PeerComputerDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { FingerprintGroups } from './HostDetailDrawer.js';

interface Props {
  peer: PeerComputerDto;
  onClose: () => void;
  onSubmit: (input: PairHostInput) => Promise<void>;
}

export function PairingModal({ peer, onClose, onSubmit }: Props) {
  const defaultEndpoint =
    peer.routes.find((r) => r.active)?.endpoint ?? peer.routes[0]?.endpoint ?? '';
  const [endpoint, setEndpoint] = useState(defaultEndpoint);
  const [hostKey, setHostKey] = useState('');
  const [alias, setAlias] = useState(peer.alias ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isLegacyAuto = peer.connectionMode === 'automatic';
  const isRevoked = peer.authorizationStatus === 'revoked';
  const isCertChanged = peer.certificateChanged || peer.reachabilityStatus === 'tls_mismatch';
  const isReauth =
    isRevoked ||
    peer.authorizationStatus === 'credentials_rejected' ||
    peer.authorizationStatus === 'forbidden';

  const handleHostKeyChange = (raw: string) => {
    // Smart paste: extract authorization code (aht_ / ahp_) and optional HTTPS address from share bundle
    const codeMatch = raw.match(/\b(ah[pt]_[A-Za-z0-9_-]{20,})\b/);
    if (codeMatch && raw.includes('\n')) {
      setHostKey(codeMatch[1]!);
      const urlMatch = raw.match(/https:\/\/[^\s]+/);
      if (urlMatch && !endpoint.trim()) {
        setEndpoint(urlMatch[0]);
      }
      return;
    }
    setHostKey(raw);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await onSubmit({
        peerId: peer.id,
        endpoint,
        expectedFingerprint: peer.fingerprint,
        mode: isLegacyAuto ? 'automatic' : 'host-key',
        ...(isLegacyAuto ? {} : { hostKey }),
        ...(alias.trim() ? { alias: alias.trim() } : {}),
      });
      setHostKey('');
      onClose();
    } catch (err) {
      setError(formatUserVisibleError(err, '配对失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="modal-scroll">
          <h2 className="modal-title">
            {isCertChanged
              ? '重新核验指纹并配对'
              : isReauth
                ? '重新授权配对'
                : peer.pendingClaim
                  ? '恢复待核对配对'
                  : '核验并配对目标 Host'}
          </h2>
          <p className="modal-desc">
            {isCertChanged
              ? '目标电脑的 TLS 证书已更新，请核对最新 SHA-256 指纹后输入管理密钥重新建立配对。'
              : isReauth
                ? '原设备凭据已失效或在目标机被撤销。请确认已获目标所有者重新授权，本次将建立新的独立设备绑定。'
                : '提交前将在固定 TLS 路线上无凭据重读目标描述，核对完整机器身份与证书指纹。'}
          </p>

          {error && (
            <div className="banner banner-danger" style={{ marginBottom: 12 }}>
              <div>{error}</div>
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)}>
            <div className="form-field">
              <label className="form-label">目标电脑与完整 Host ID</label>
              <div className="card" style={{ padding: '8px 10px', marginBottom: 0 }}>
                <div className="cell-primary">{peer.name}</div>
                <div className="mono cell-sub">{peer.target.hostId}</div>
              </div>
            </div>

            <div className="form-field">
              <label className="form-label">核验 TLS 证书指纹（SHA-256）</label>
              <div className="card" style={{ padding: '8px 10px', marginBottom: 0 }}>
                <FingerprintGroups fingerprint={peer.fingerprint} />
              </div>
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="pair-endpoint">
                连接地址（HTTPS）
              </label>
              <input
                id="pair-endpoint"
                className="input"
                style={{ width: '100%' }}
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                required
              />
            </div>

            {!isLegacyAuto && (
              <div className="form-field">
                <label className="form-label" htmlFor="pair-host-key">
                  授权码 / 目标 Host 管理密钥
                </label>
                <input
                  id="pair-host-key"
                  type="password"
                  className="input"
                  style={{ width: '100%' }}
                  placeholder="粘贴对方发来的临时/永久授权码（或完整配对信息）"
                  value={hostKey}
                  onChange={(e) => handleHostKeyChange(e.target.value)}
                  autoComplete="off"
                  required
                />
                <div className="form-hint">
                  支持临时授权码（aht_）、永久授权码（ahp_）或原管理密钥；仅用于本次 X25519
                  配对交换独立设备凭据，完成后立即清空内存。
                </div>
              </div>
            )}

            <div className="form-field">
              <label className="form-label" htmlFor="pair-alias">
                本机显示别名（可选）
              </label>
              <input
                id="pair-alias"
                className="input"
                style={{ width: '100%' }}
                placeholder="例如：办公室 Mac Mini"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
              />
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                data-testid="modal-close-btn"
                onClick={onClose}
                disabled={submitting}
              >
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? '正在核验并配对...' : '确认配对'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
