import { useState } from 'react';
import type { PairHostInput, PeerComputerDto } from '../../shared/ipc-contract.js';
import { directPairingMethod } from '../../shared/peer-groups.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { FingerprintGroups } from './HostDetailDrawer.js';

interface Props {
  peer: PeerComputerDto;
  localHostId?: string | null;
  localReciprocalReady?: boolean;
  onClose: () => void;
  onSubmit: (input: PairHostInput) => Promise<void>;
}

export function parseHostKeyPasteInput(raw: string): {
  hostKey: string;
  directionHint: 'bidirectional' | 'unidirectional' | null;
  extractedEndpoint: string | null;
} {
  const directionHint: 'bidirectional' | 'unidirectional' | null = /授权方向[:：]\s*单向/.test(raw)
    ? 'unidirectional'
    : /授权方向[:：]\s*双向/.test(raw)
      ? 'bidirectional'
      : null;
  // Works both for multi-line clipboard text AND single-line stripped <input type="password"> values
  const codeMatch = raw.match(
    /(?:^|[^A-Za-z0-9_-])(ah[pt]_[A-Za-z0-9_-]{20,})(?=$|[^A-Za-z0-9_-])/,
  );
  if (codeMatch && codeMatch[1] && raw.trim() !== codeMatch[1]) {
    // Stop strictly before CJK / whitespace so stripped single-line bundles don't glue "指纹..." onto the URL
    const urlMatch = raw.match(/https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/);
    return {
      hostKey: codeMatch[1],
      directionHint,
      extractedEndpoint: urlMatch ? urlMatch[0] : null,
    };
  }
  return {
    hostKey: raw,
    directionHint,
    extractedEndpoint: null,
  };
}

export function PairingModal({
  peer,
  localHostId = null,
  localReciprocalReady = false,
  onClose,
  onSubmit,
}: Props) {
  const defaultEndpoint =
    peer.routes.find((r) => r.active)?.endpoint ?? peer.routes[0]?.endpoint ?? '';
  const hasDirectRoute = Boolean(defaultEndpoint);
  const hasRelayRoute = Boolean(peer.relayRoute?.active);
  const [transport, setTransport] = useState<'direct' | 'relay'>(
    hasDirectRoute ? 'direct' : hasRelayRoute ? 'relay' : 'direct',
  );
  const [endpoint, setEndpoint] = useState(defaultEndpoint);
  const [outOfBandConfirmed, setOutOfBandConfirmed] = useState(false);
  const [hostKey, setHostKey] = useState('');
  const [bundleDirectionHint, setBundleDirectionHint] = useState<
    'bidirectional' | 'unidirectional' | null
  >(null);
  const [acceptReciprocal, setAcceptReciprocal] = useState(true);
  const [alias, setAlias] = useState(peer.alias ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [easyWorkCode, setEasyWorkCode] = useState('');
  const method = directPairingMethod(peer, transport);
  const isEasyWork = peer.agentId === 'easywork' && transport === 'direct' && method !== 'host-key';
  const isSelfPeer = Boolean(localHostId && localHostId === peer.target.hostId);
  const showReciprocalOption =
    method === 'host-key' && !isSelfPeer && bundleDirectionHint !== 'unidirectional';
  const canConsentReciprocal = showReciprocalOption && localReciprocalReady;
  const isRevoked = peer.authorizationStatus === 'revoked';
  const isCertChanged = peer.certificateChanged || peer.reachabilityStatus === 'tls_mismatch';
  const isReauth =
    isRevoked ||
    peer.authorizationStatus === 'credentials_rejected' ||
    peer.authorizationStatus === 'forbidden';

  const handleHostKeyChange = (raw: string) => {
    const parsed = parseHostKeyPasteInput(raw);
    setBundleDirectionHint(parsed.directionHint);
    if (parsed.extractedEndpoint && !endpoint.trim()) {
      setEndpoint(parsed.extractedEndpoint);
    }
    setHostKey(parsed.hostKey);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (transport === 'relay' && !outOfBandConfirmed) {
      setError('请先勾选确认：已通过扫码或独立渠道核对目标 Host ID 与 TLS 证书指纹一致');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await onSubmit({
        peerId: peer.id,
        transport,
        ...(transport === 'direct' ? { endpoint } : {}),
        expectedFingerprint: peer.fingerprint,
        ...(transport === 'relay' ? { outOfBandVerified: true } : {}),
        mode: method === 'host-key' ? 'host-key' : 'automatic',
        ...(method === 'host-key' ? { hostKey } : {}),
        ...(method === 'easywork-code' ? { easyWorkCode } : {}),
        ...(canConsentReciprocal && acceptReciprocal ? { acceptReciprocal: true } : {}),
        ...(alias.trim() ? { alias: alias.trim() } : {}),
      });
      onClose();
    } catch (err) {
      setError(formatUserVisibleError(err, '配对失败'));
    } finally {
      setHostKey('');
      setEasyWorkCode('');
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={submitting ? undefined : onClose}>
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
                  : transport === 'relay'
                    ? '中继 E2EE 核验并配对'
                    : isEasyWork
                      ? '配对 EasyWork'
                      : '核验并配对目标 Host'}
          </h2>
          <p className="modal-desc">
            {isCertChanged
              ? '目标电脑的 TLS 证书已更新，请先与目标电脑核对最新 SHA-256 指纹，再重新配对。'
              : isReauth
                ? '原设备凭据已失效或在目标机被撤销。请确认已获目标所有者重新授权，本次将建立新的独立设备绑定。'
                : transport === 'relay'
                  ? '首次经中继跨网配对必须先独立核对目标完整 Host ID 与下方证书指纹，再提交授权码交换端到端设备凭据。'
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

            {hasDirectRoute && hasRelayRoute && (
              <div className="form-field">
                <label className="form-label">配对通道</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${transport === 'direct' ? 'btn-primary' : ''}`}
                    disabled={submitting}
                    onClick={() => setTransport('direct')}
                  >
                    局域网 / Tailscale 直连
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm ${transport === 'relay' ? 'btn-primary' : ''}`}
                    disabled={submitting}
                    onClick={() => setTransport('relay')}
                  >
                    中继 E2EE 隧道
                  </button>
                </div>
              </div>
            )}

            {transport === 'relay' ? (
              <div className="form-field">
                <label className="form-label">中继隧道通道</label>
                <div className="card" style={{ padding: '8px 10px', marginBottom: 8 }}>
                  <div className="mono cell-sub">
                    {peer.relayRoute?.relayUrl ?? '当前已配置中继服务'}
                    {peer.relayRoute?.roomId
                      ? ` · 房间 ${peer.relayRoute.roomId.slice(0, 12)}…`
                      : ''}
                  </div>
                </div>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    fontSize: 12.5,
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    data-testid="relay-oob-verify-checkbox"
                    checked={outOfBandConfirmed}
                    onChange={(e) => setOutOfBandConfirmed(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    我已通过独立渠道（当面 / 扫码 / 聊天核对）确认目标完整 Host ID 与上方 64 位
                    SHA-256 证书指纹完全一致。
                  </span>
                </label>
              </div>
            ) : (
              <div className="form-field">
                <label className="form-label" htmlFor="pair-endpoint">
                  连接地址（HTTPS）
                </label>
                <input
                  id="pair-endpoint"
                  className="input"
                  style={{ width: '100%' }}
                  value={endpoint}
                  disabled={submitting}
                  onChange={(e) => setEndpoint(e.target.value)}
                  required
                />
              </div>
            )}

            {isEasyWork && (
              <div className="form-field">
                {method === 'easywork-code' ? (
                  <>
                    <label className="form-label" htmlFor="pair-easywork-code">
                      EasyWork 六位直连配对码
                    </label>
                    <input
                      id="pair-easywork-code"
                      className="input"
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      pattern="[0-9]{6}"
                      required
                      value={easyWorkCode}
                      disabled={submitting}
                      onChange={(event) => setEasyWorkCode(event.target.value)}
                    />
                    <div className="form-hint">
                      在目标 EasyWork 的「设置 → 远程控制 → 局域网与 VPN
                      直连」获取六位码。提交后请在目标电脑确认。
                    </div>
                  </>
                ) : (
                  <div className="banner banner-info">
                    EasyWork 局域网直连无需 Host Key。请在目标电脑的 EasyWork「设置 →
                    远程控制」核对直连地址和证书指纹，确认后建立独立设备授权。
                  </div>
                )}
              </div>
            )}
            {method === 'host-key' && (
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
                  disabled={submitting}
                  onPaste={(e) => {
                    const pasted = e.clipboardData?.getData('text');
                    if (pasted) {
                      e.preventDefault();
                      handleHostKeyChange(pasted);
                    }
                  }}
                  onChange={(e) => handleHostKeyChange(e.target.value)}
                  autoComplete="off"
                  required
                />
                <div className="form-hint">
                  在目标电脑打开 Agent Hub Host Manager，点击「总览 → 分享授权」生成 Codex 或
                  Antigravity 授权码。也可使用原管理密钥。
                </div>
              </div>
            )}

            {method === 'host-key' && !isSelfPeer && (
              <div className="form-field">
                {bundleDirectionHint === 'unidirectional' ? (
                  <div className="banner banner-info" style={{ marginBottom: 0 }}>
                    <div>对方设置为单向授权：配对后仅本机可访问对方，不建立反向连接。</div>
                  </div>
                ) : localReciprocalReady ? (
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 8,
                      fontSize: 12.5,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      data-testid="pair-accept-reciprocal-checkbox"
                      checked={acceptReciprocal}
                      disabled={submitting}
                      onChange={(e) => setAcceptReciprocal(e.target.checked)}
                      style={{ marginTop: 2 }}
                    />
                    <span>
                      同时授权对方访问本机（双向互通）
                      <div className="cell-sub" style={{ marginTop: 2 }}>
                        当对方使用双向授权码时，自动向对方授予相同客户端范围与有效期的反向访问权限；取消勾选则仅建立单向连接。
                      </div>
                    </span>
                  </label>
                ) : (
                  <div className="banner banner-info" style={{ marginBottom: 0 }}>
                    <div>本机 Host 服务未运行或版本较旧，本次配对将自动处理为仅单向连接。</div>
                  </div>
                )}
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
