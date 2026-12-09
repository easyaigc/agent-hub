import { useCallback, useEffect, useState } from 'react';
import type {
  PeerAntigravityConversationsDto,
  PeerAntigravitySendResultDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { AgentBrandChip, AntigravityIcon, ComputerDeviceAvatar, OsPill } from './BrandIcons.js';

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

function runStateLabel(runState: string): { label: string; cls: string } {
  if (runState === 'RUN_STATE_RUNNING') return { label: '运行中', cls: 'pill-warn' };
  if (runState === 'RUN_STATE_IDLE') return { label: '空闲', cls: 'pill-success' };
  if (runState === 'RUN_STATE_CANCELLING') return { label: '停止中', cls: 'pill-warn' };
  return { label: '未知', cls: 'pill-neutral' };
}

export function HostDetailDrawer({
  peer,
  onClose,
  onPair,
  onVerify,
  onDisconnect,
  onForget,
}: Props) {
  const [agyData, setAgyData] = useState<PeerAntigravityConversationsDto | null>(null);
  const [agyLoading, setAgyLoading] = useState(false);
  const [agyError, setAgyError] = useState<string | null>(null);
  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerMode, setComposerMode] = useState<'send' | 'create'>('send');
  const [composerTitle, setComposerTitle] = useState('');
  const [composerText, setComposerText] = useState('');
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<PeerAntigravitySendResultDto | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  const canQueryAntigravity =
    peer.authorizationStatus === 'authorized' &&
    Boolean(peer.supportsAntigravity || peer.antigravity);

  const loadAntigravity = useCallback(async () => {
    if (!canQueryAntigravity) return;
    setAgyLoading(true);
    setAgyError(null);
    try {
      const data = await window.hostDesktop.listPeerAntigravityConversations(
        peer.target.hostId,
        20,
      );
      setAgyData(data);
      if (data.mode === 'bound-v1') {
        setSelectedConvId(data.conversationId);
        setComposerMode('send');
      } else if (!selectedConvId && data.conversations.length > 0) {
        setSelectedConvId(data.conversations[0]!.id);
      }
    } catch (err) {
      setAgyError(formatUserVisibleError(err, '读取远端 Antigravity 状态失败'));
    } finally {
      setAgyLoading(false);
    }
  }, [canQueryAntigravity, peer.target.hostId, selectedConvId]);

  useEffect(() => {
    setAgyData(null);
    setAgyError(null);
    setSelectedConvId(null);
    setComposerOpen(false);
    setSendResult(null);
    setSendError(null);
    if (canQueryAntigravity) {
      void loadAntigravity();
    }
  }, [peer.target.hostId, canQueryAntigravity]);

  const handleSendAntigravity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composerText.trim()) return;
    setSending(true);
    setSendError(null);
    setSendResult(null);
    try {
      const action = agyData?.mode === 'machine-v2' ? composerMode : 'send';
      const targetConv =
        action === 'send' ? (selectedConvId ?? agyData?.conversationId ?? undefined) : undefined;
      const result = await window.hostDesktop.sendPeerAntigravityMessage({
        hostId: peer.target.hostId,
        action,
        ...(targetConv ? { conversationId: targetConv } : {}),
        ...(action === 'create' && composerTitle.trim() ? { title: composerTitle.trim() } : {}),
        asUser: true,
        text: composerText.trim(),
        waitForCompletion: false,
      });
      setSendResult(result);
      setComposerText('');
      setComposerTitle('');
      setTimeout(() => void loadAntigravity(), 1500);
    } catch (err) {
      setSendError(formatUserVisibleError(err, '发送 Antigravity 消息失败'));
    } finally {
      setSending(false);
    }
  };

  const isOnline = peer.connectionStatus === 'connected' || peer.reachabilityStatus === 'reachable';

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer-panel" onClick={(e) => e.stopPropagation()} aria-label="电脑详情">
        <div className="drawer-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <ComputerDeviceAvatar platform={peer.platform} online={isOnline} size="lg" />
            <div style={{ minWidth: 0 }}>
              <div className="cell-primary peer-title-row" style={{ fontSize: 15 }}>
                <span>{peer.alias || peer.name}</span>
                {peer.isLocalMachine && <span className="pill pill-neutral">本机</span>}
                <OsPill platform={peer.platform} />
              </div>
              <div className="cell-sub" style={{ marginTop: 2 }}>
                Host ID <span className="mono">{peer.target.hostId}</span>
              </div>
              <div className="agent-chip-row" style={{ marginTop: 6 }}>
                {peer.agentId === 'easywork' ? (
                  <AgentBrandChip kind="easywork" label="EasyWork" />
                ) : (
                  <>
                    <AgentBrandChip kind="codex" label="Codex" />
                    {peer.supportsAntigravity && (
                      <AgentBrandChip
                        kind="antigravity"
                        label="Antigravity"
                        detail={
                          agyData?.mode === 'machine-v2'
                            ? `v2 · ${agyData.conversations.length} 会话`
                            : peer.antigravity?.mode === 'machine-v2'
                              ? 'v2 整机'
                              : '已支持'
                        }
                      />
                    )}
                  </>
                )}
              </div>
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

          {/* Remote / Local Antigravity Live Panel */}
          {(peer.supportsAntigravity || peer.antigravity) && (
            <div className="drawer-section agy-panel" data-testid="peer-antigravity-panel">
              <div className="agy-panel-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <AntigravityIcon size={20} />
                  <div>
                    <div className="agy-panel-title">Antigravity（反重力）</div>
                    <div className="cell-sub">
                      {agyData
                        ? `${agyData.mode === 'machine-v2' ? 'v2 整机免建会话模式' : 'v1 单会话模式'} · ${
                            agyData.ready ? 'Sidecar 就绪' : 'Sidecar 未就绪'
                          }${agyData.updatedAt ? ` · 同步于 ${new Date(agyData.updatedAt).toLocaleTimeString()}` : ''}`
                        : peer.authorizationStatus === 'authorized'
                          ? '正在连接对端 Antigravity...'
                          : '配对授权后可直连查看该电脑的全部 Antigravity 会话'}
                    </div>
                  </div>
                </div>
                {canQueryAntigravity && (
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={agyLoading}
                      onClick={() => void loadAntigravity()}
                    >
                      {agyLoading ? '刷新中...' : '刷新'}
                    </button>
                    {agyData?.ready && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => {
                          setComposerOpen((v) => !v);
                          if (agyData.mode === 'machine-v2' && !selectedConvId) {
                            setComposerMode('create');
                          }
                        }}
                      >
                        {composerOpen ? '收起发送' : '发消息 / 新建'}
                      </button>
                    )}
                  </div>
                )}
              </div>

              {peer.authorizationStatus !== 'authorized' ? (
                <div className="agy-unpaired-note">
                  <span>
                    完成本机与该电脑的 Host 配对后，无需重复授权即可直接读取与操作其 Antigravity。
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => onPair(peer)}
                  >
                    立即配对
                  </button>
                </div>
              ) : agyError ? (
                <div className="banner banner-danger" style={{ marginTop: 8, marginBottom: 0 }}>
                  <div>{agyError}</div>
                </div>
              ) : agyLoading && !agyData ? (
                <div className="cell-sub" style={{ padding: '10px 0' }}>
                  正在通过零弹窗加密通道读取对端 Antigravity 会话...
                </div>
              ) : agyData ? (
                <>
                  {agyData.conversations.length > 0 ? (
                    <div className="agy-conv-list">
                      {agyData.conversations.map((conv) => {
                        const rs = runStateLabel(conv.runState);
                        const isSelected = selectedConvId === conv.id;
                        return (
                          <div
                            key={conv.id}
                            className={`agy-conv-item ${isSelected ? 'is-selected' : ''}`}
                            onClick={() => {
                              setSelectedConvId(conv.id);
                              setComposerMode('send');
                            }}
                          >
                            <div className="agy-conv-top">
                              <span className="agy-conv-title">{conv.title || '未命名会话'}</span>
                              <span className={`pill ${rs.cls}`}>{rs.label}</span>
                            </div>
                            {conv.summary && <div className="agy-conv-summary">{conv.summary}</div>}
                            <div className="agy-conv-meta">
                              <span className="mono">{conv.id.slice(0, 8)}…</span>
                              {conv.updateTime && (
                                <span>{new Date(conv.updateTime).toLocaleString()}</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="cell-sub" style={{ padding: '8px 0' }}>
                      {agyData.mode === 'bound-v1' && agyData.conversationId
                        ? `v1 已绑定会话 ${agyData.conversationId}`
                        : '当前暂无活动会话，点击右上角「发消息 / 新建」可直接发起新会话。'}
                    </div>
                  )}

                  {composerOpen && (
                    <form className="agy-composer" onSubmit={(e) => void handleSendAntigravity(e)}>
                      {agyData.mode === 'machine-v2' && (
                        <div className="agy-composer-tabs">
                          <button
                            type="button"
                            className={`btn btn-sm ${composerMode === 'send' ? 'btn-primary' : ''}`}
                            disabled={!selectedConvId}
                            onClick={() => setComposerMode('send')}
                          >
                            续发到所选会话
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${composerMode === 'create' ? 'btn-primary' : ''}`}
                            onClick={() => setComposerMode('create')}
                          >
                            新建会话（免预建 UUID）
                          </button>
                        </div>
                      )}
                      {composerMode === 'create' && agyData.mode === 'machine-v2' && (
                        <input
                          type="text"
                          className="input"
                          placeholder="可选：新会话标题"
                          value={composerTitle}
                          onChange={(e) => setComposerTitle(e.target.value)}
                        />
                      )}
                      <textarea
                        className="input agy-textarea"
                        rows={3}
                        placeholder={
                          composerMode === 'create'
                            ? `在 ${peer.alias || peer.name} 上新建 Antigravity 会话并发送指令...`
                            : `向所选会话（${selectedConvId?.slice(0, 8) ?? '未选择'}…）发送指令...`
                        }
                        value={composerText}
                        onChange={(e) => setComposerText(e.target.value)}
                        required
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setComposerOpen(false)}
                        >
                          取消
                        </button>
                        <button
                          type="submit"
                          className="btn btn-sm btn-primary"
                          disabled={sending || !composerText.trim()}
                        >
                          {sending
                            ? '提交中...'
                            : composerMode === 'create'
                              ? '新建并发送'
                              : '发送消息'}
                        </button>
                      </div>
                      {sendError && (
                        <div className="banner banner-danger" style={{ marginBottom: 0 }}>
                          <div>{sendError}</div>
                        </div>
                      )}
                      {sendResult && (
                        <div className="banner banner-success" style={{ marginBottom: 0 }}>
                          <div>
                            <strong>已提交到对端 Antigravity</strong>（状态：{sendResult.state}
                            {sendResult.conversationId
                              ? ` · 会话 ${sendResult.conversationId.slice(0, 8)}…`
                              : ''}
                            ）
                          </div>
                        </div>
                      )}
                    </form>
                  )}
                </>
              ) : null}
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
