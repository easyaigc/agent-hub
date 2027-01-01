import { NoticeDialog } from './NoticeDialog.js';
import { grantCopyBlock, grantReferences } from '../../shared/grant-display.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { useState } from 'react';
import type {
  AccessGrantsSnapshotDto,
  HostAccessGrantSummary,
  InboundBindingsSnapshotDto,
  InboundBindingViewDto,
  PeerComputerDto,
} from '../../shared/ipc-contract.js';
import { AntigravityIcon, CodexIcon } from './BrandIcons.js';
import { formatGrantDateTime, formatRemainingDuration } from './CreateGrantModal.js';
import { ExtendExpiryModal } from './ExtendExpiryModal.js';
import {
  isPeerAgentLiveConnected,
  resolvePeerRowPresentation,
  type PeerAgentKind,
  type PeerPrimaryActionKind,
  type VerifyButtonStatus,
} from './peer-status.js';
import { groupComputerPeers } from '../../shared/peer-groups.js';

interface Props {
  inbound: InboundBindingsSnapshotDto;
  grants: AccessGrantsSnapshotDto;
  savedPeers: readonly PeerComputerDto[];
  localPeers: readonly PeerComputerDto[];
  verifyStatuses: Record<string, VerifyButtonStatus>;
  checkingPeerIds: ReadonlySet<string>;
  onCopyGrant: (grantId: string) => Promise<void>;
  onRetrySync: () => Promise<void>;
  onExtendGrant: (grantId: string, nextExpiresAtIso: string) => Promise<void>;
  onRevokeGrant: (grantId: string) => Promise<void>;
  onPruneGrants: () => Promise<void>;
  onRevokeInbound: (publicKeySha256: string) => Promise<void>;
  onExtendInboundBinding: (publicKeySha256: string, nextExpiresAtIso: string) => Promise<void>;
  onSetInboundAlias: (publicKeySha256: string, alias: string) => Promise<void>;
  onPeerAction: (
    peer: PeerComputerDto,
    kind: PeerAgentKind,
    actionKind: PeerPrimaryActionKind,
  ) => void;
  onDisconnectPeer: (peerId: string) => void;
  onForgetPeer: (peerId: string) => void;
  onSelectPeer: (peer: PeerComputerDto) => void;
}

function grantStatusPill(grant: HostAccessGrantSummary): {
  label: string;
  cls: string;
  sub?: string;
} {
  if (grant.status === 'revoked') {
    return {
      label: '已停用',
      cls: 'pill-danger',
      ...(grant.revokedAt ? { sub: `${formatGrantDateTime(grant.revokedAt)} 停用` } : {}),
    };
  }
  if (grant.status === 'expired') {
    const expIso = grant.accessExpiresAt ?? grant.claimExpiresAt;
    return {
      label: '已到期',
      cls: 'pill-neutral',
      ...(expIso ? { sub: `${formatGrantDateTime(expIso)} 到期` } : {}),
    };
  }
  if (grant.grantType === 'permanent') {
    if (grant.status === 'active') {
      return { label: '永久有效', cls: 'pill-success', sub: `已绑定 ${grant.claimedCount} 台` };
    }
    const rem = formatRemainingDuration(grant.claimExpiresAt);
    return {
      label: '待领取',
      cls: rem.soon ? 'pill-warn' : 'pill-info',
      sub: grant.claimExpiresAt ? `领取${rem.text}` : '永久可领',
    };
  }
  const rem = formatRemainingDuration(grant.accessExpiresAt);
  if (rem.expired) {
    return {
      label: '已到期',
      cls: 'pill-neutral',
      sub: `${formatGrantDateTime(grant.accessExpiresAt)} 到期`,
    };
  }
  const prefix = grant.status === 'active' ? '生效中' : '待领取';
  return {
    label: `${prefix} · ${rem.text}`,
    cls: rem.soon ? 'pill-warn' : grant.status === 'active' ? 'pill-success' : 'pill-warn',
    sub: `${formatGrantDateTime(grant.accessExpiresAt)} 到期`,
  };
}

function bindingExpiryPill(binding: InboundBindingViewDto): {
  label: string;
  cls: string;
  sub?: string;
} {
  if (binding.revoked) return { label: '已撤销', cls: 'pill-danger' };
  if (binding.grantType !== 'temporary' && !binding.expiresAt) {
    return { label: '永久有效', cls: 'pill-success' };
  }
  const rem = formatRemainingDuration(binding.expiresAt);
  if (binding.expired || rem.expired) {
    return {
      label: '已到期',
      cls: 'pill-neutral',
      sub: `${formatGrantDateTime(binding.expiresAt)} 到期`,
    };
  }
  return {
    label: rem.text,
    cls: rem.soon ? 'pill-warn' : 'pill-success',
    sub: `${formatGrantDateTime(binding.expiresAt)} 到期`,
  };
}

export function AuthorizationPage({
  inbound,
  grants,
  savedPeers,
  localPeers,
  verifyStatuses,
  checkingPeerIds,
  onCopyGrant,
  onRetrySync,
  onExtendGrant,
  onRevokeGrant,
  onPruneGrants,
  onRevokeInbound,
  onExtendInboundBinding,
  onSetInboundAlias,
  onPeerAction,
  onDisconnectPeer,
  onForgetPeer,
  onSelectPeer,
}: Props) {
  const [grantFilter, setGrantFilter] = useState<'valid' | 'all'>('valid');
  const [revokingSha, setRevokingSha] = useState<string | null>(null);
  const [revokingGrantId, setRevokingGrantId] = useState<string | null>(null);
  const [pruning, setPruning] = useState(false);
  const [extendTarget, setExtendTarget] = useState<
    | { kind: 'grant'; grant: HostAccessGrantSummary }
    | { kind: 'binding'; binding: InboundBindingViewDto }
    | null
  >(null);
  const [confirmRevokeTarget, setConfirmRevokeTarget] = useState<{
    sha: string;
    label: string;
  } | null>(null);
  const [editingSha, setEditingSha] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const references = grantReferences(grants.grants, inbound.bindings);
  const [copying, setCopying] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const visibleGrants = grants.grants.filter((g) =>
    grantFilter === 'valid' ? g.status === 'pending' || g.status === 'active' : true,
  );
  const inactiveGrantCount = grants.grants.filter(
    (g) => g.status === 'expired' || g.status === 'revoked',
  ).length;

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

  const handleRevokeGrantClick = async (grant: HostAccessGrantSummary) => {
    setRevokingGrantId(grant.grantId);
    setActionNotice(null);
    try {
      await onRevokeGrant(grant.grantId);
      setActionNotice(
        `已停用授权码 ${references.id(grant.grantId)}${grant.claimedCount > 0 ? `，并同步撤销了 ${grant.claimedCount} 台已绑定设备` : ''}。`,
      );
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : '停用授权码失败');
    } finally {
      setRevokingGrantId(null);
    }
  };

  const handlePrune = async () => {
    setPruning(true);
    try {
      await onPruneGrants();
    } finally {
      setPruning(false);
    }
  };

  const handleSaveAlias = async (sha: string) => {
    await onSetInboundAlias(sha, aliasDraft);
    setEditingSha(null);
    setAliasDraft('');
  };

  const notices = [
    ...new Set(
      [
        grants.syncNotice,
        grants.legacyNotice,
        grants.error,
        inbound.legacyNotice && inbound.legacyNotice + '。升级 Host 后可查看和撤销实时授权。',
        inbound.error,
      ].filter(Boolean),
    ),
  ];
  const noticeKey = JSON.stringify(notices);
  const [dismissed, setDismissed] = useState<string | null>(null);

  return (
    <div>
      {actionNotice && (
        <NoticeDialog title="授权操作结果" onDismiss={() => setActionNotice(null)}>
          {actionNotice}
        </NoticeDialog>
      )}
      {notices.length > 0 && dismissed !== noticeKey && !actionNotice && (
        <NoticeDialog
          title="授权状态提示"
          onDismiss={() => setDismissed(noticeKey)}
          actions={
            <>
              {grants.syncNotice && grants.canRetrySync && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={retrying}
                  onClick={async () => {
                    setRetrying(true);
                    try {
                      await onRetrySync();
                    } catch {
                      setActionNotice('同步未完成，请检查本机服务。');
                    } finally {
                      setRetrying(false);
                    }
                  }}
                >
                  {retrying ? '正在同步…' : '重试同步 Host'}
                </button>
              )}

              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setDismissed(noticeKey)}
              >
                知道了
              </button>
            </>
          }
        >
          {notices.map((message) => (
            <div key={message}>{message}</div>
          ))}
        </NoticeDialog>
      )}

      {/* Card 1: 本机授权码（对外发放的永久 / 临时授权） */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              <span className="notice-anchor">
                本机授权码（永久 / 临时）{' '}
                {notices.length > 0 && (
                  <button
                    type="button"
                    className="notice-indicator"
                    title="查看授权状态提示"
                    aria-label="查看授权状态提示"
                    onClick={() => setDismissed(null)}
                  >
                    !
                  </button>
                )}
              </span>
            </h2>
            <div className="card-subtitle">
              可选择 Codex / Antigravity 范围与有效期；临时授权默认 24
              小时且支持多台设备共用，到期自动断开。
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
            <button
              type="button"
              className={`btn btn-sm ${grantFilter === 'valid' ? 'btn-primary' : ''}`}
              onClick={() => setGrantFilter('valid')}
            >
              仅有效
            </button>
            <button
              type="button"
              className={`btn btn-sm ${grantFilter === 'all' ? 'btn-primary' : ''}`}
              onClick={() => setGrantFilter('all')}
            >
              全部 ({grants.grants.length})
            </button>
            {inactiveGrantCount > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={pruning}
                onClick={() => void handlePrune()}
              >
                {pruning ? '清理中...' : `清理失效 (${inactiveGrantCount})`}
              </button>
            )}
          </div>
        </div>

        {visibleGrants.length === 0 ? (
          <div className="empty-state">
            {grants.supported
              ? grantFilter === 'valid' && grants.grants.length > 0
                ? '当前暂无生效中的授权码，可切换到「全部」查看历史记录或点击右上角生成新授权码。'
                : '尚未生成本机授权码。点击右上角「+ 生成授权码」，即可复制发给他人临时或永久连接本机。'
              : '启动或更新本机 Host 服务后即可使用授权码管理。'}
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>备注 / 编号</th>
                <th>类型与范围</th>
                <th>设备数</th>
                <th>到期状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleGrants.map((grant) => {
                const st = grantStatusPill(grant);
                const canExtend =
                  grant.grantType === 'temporary' && grant.status !== 'revoked' && !grant.revoked;
                const blocked = grants.stale
                  ? '请先刷新'
                  : (grantCopyBlock(grant) ??
                    (!grant.codeSaved ? '本机未保存，无法恢复' : undefined));
                const canRevoke = !grant.revoked && grant.status !== 'expired';
                return (
                  <tr key={grant.grantId}>
                    <td>
                      <div className="cell-primary">
                        {grant.label || (grant.grantType === 'temporary' ? '临时授权' : '永久授权')}
                      </div>
                      <div className="mono cell-sub">{references.id(grant.grantId)}</div>
                    </td>
                    <td>
                      <div
                        style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}
                      >
                        <span
                          className={`pill ${
                            grant.direction === 'bidirectional' ? 'pill-info' : 'pill-neutral'
                          }`}
                        >
                          {grant.direction === 'bidirectional' ? '双向' : '单向'}
                        </span>
                        <span
                          className={`pill ${
                            grant.grantType === 'temporary' ? 'pill-warn' : 'pill-neutral'
                          }`}
                        >
                          {grant.grantType === 'temporary' ? '临时' : '永久'}
                        </span>
                        {grant.allowedAgents.includes('codex') && (
                          <span className="pill pill-neutral" style={{ gap: 4 }}>
                            <CodexIcon size={12} />
                            Codex
                          </span>
                        )}
                        {grant.allowedAgents.includes('antigravity') && (
                          <span className="pill pill-neutral" style={{ gap: 4 }}>
                            <AntigravityIcon size={12} />
                            Antigravity
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <span className="cell-sub">
                        {grant.claimedCount} / {grant.maxClaims === null ? '不限' : grant.maxClaims}
                      </span>
                    </td>
                    <td>
                      <span className={`pill ${st.cls}`}>{st.label}</span>
                      {st.sub && (
                        <div className="cell-sub" style={{ marginTop: 2 }}>
                          {st.sub}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="row-actions">
                        {blocked ? (
                          <span className="cell-sub">{blocked}</span>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={copying !== null || revokingGrantId === grant.grantId}
                            onClick={async () => {
                              setCopying(grant.grantId);
                              try {
                                await onCopyGrant(grant.grantId);
                                setActionNotice(
                                  '已复制授权码 ' + references.id(grant.grantId) + '。',
                                );
                              } catch (err) {
                                setActionNotice(
                                  formatUserVisibleError(err, '无法复制，请刷新授权状态。'),
                                );
                              } finally {
                                setCopying(null);
                              }
                            }}
                          >
                            {copying === grant.grantId ? '复制中…' : '复制授权码'}
                          </button>
                        )}
                        {canExtend && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setExtendTarget({ kind: 'grant', grant })}
                          >
                            延期
                          </button>
                        )}
                        {canRevoke && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={revokingGrantId === grant.grantId}
                            onClick={() => void handleRevokeGrantClick(grant)}
                          >
                            {revokingGrantId === grant.grantId ? '停用中...' : '停用'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Card 2: 已授权访问本机的设备（入站） */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">已授权访问本机的设备（入站）</h2>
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

        {inbound.bindings.length === 0 ? (
          <div className="empty-state">
            {inbound.supported ? '本机当前尚无已配对的入站设备绑定。' : '暂无最近核验的授权快照。'}
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>设备显示名 / 公钥摘要</th>
                <th>授权来源与范围</th>
                <th>到期状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {inbound.bindings.map((binding) => {
                const exp = bindingExpiryPill(binding);
                const isTemp = binding.grantType === 'temporary' || Boolean(binding.expiresAt);
                const scopeAgents = binding.allowedAgents ?? ['codex', 'antigravity'];
                return (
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
                            {binding.alias || `已绑定设备 ${binding.publicKeySha256.slice(0, 8)}`}
                          </div>
                          <div className="mono cell-sub">
                            {binding.publicKeySha256.slice(0, 24)}…
                          </div>
                        </>
                      )}
                    </td>
                    <td>
                      <div
                        style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center' }}
                      >
                        <span
                          className="pill pill-neutral"
                          style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                        >
                          {binding.grantId && (isTemp ? '临时 · ' : '永久 · ')}
                          {references.source(binding)}
                        </span>
                        {(binding.grantDirection === 'bidirectional' ||
                          binding.reciprocalOrigin === 'issued_via_reciprocal') && (
                          <span className="pill pill-info">
                            {binding.reciprocalOrigin === 'issued_via_reciprocal'
                              ? '双向互配'
                              : binding.reciprocalPeerId
                                ? '双向已互通'
                                : '允许双向'}
                          </span>
                        )}
                        {scopeAgents.includes('codex') && (
                          <span className="pill pill-neutral" style={{ gap: 4 }}>
                            <CodexIcon size={12} />
                            Codex
                          </span>
                        )}
                        {scopeAgents.includes('antigravity') && (
                          <span className="pill pill-neutral" style={{ gap: 4 }}>
                            <AntigravityIcon size={12} />
                            Antigravity
                          </span>
                        )}
                      </div>
                    </td>
                    <td>
                      <span className={`pill ${exp.cls}`}>{exp.label}</span>
                      {exp.sub && (
                        <div className="cell-sub" style={{ marginTop: 2 }}>
                          {exp.sub}
                        </div>
                      )}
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
                          改名
                        </button>
                        {!binding.revoked && isTemp && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setExtendTarget({ kind: 'binding', binding })}
                          >
                            延期
                          </button>
                        )}
                        {!binding.revoked && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            data-testid="revoke-binding-btn"
                            disabled={revokingSha === binding.publicKeySha256 || !inbound.supported}
                            onClick={() =>
                              setConfirmRevokeTarget({
                                sha: binding.publicKeySha256,
                                label: binding.alias || binding.publicKeySha256.slice(0, 16),
                              })
                            }
                          >
                            {revokingSha === binding.publicKeySha256 ? '撤销中...' : '撤销授权'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Card 3: Outbound Saved Peers (Machines THIS desktop connects to) */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">本机连接的其他电脑（出站）</h2>
            <div className="card-subtitle">
              独立管理各远端电脑的连接凭据与授权状态；断开连接不会删除凭据。
            </div>
          </div>
        </div>

        {savedPeers.length === 0 ? (
          <div className="empty-state">本机尚未保存任何远端电脑连接记录。</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>目标电脑</th>
                <th>状态</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                const groups = groupComputerPeers(savedPeers);
                return savedPeers.map((peer) => {
                  const kind: PeerAgentKind = peer.agentId === 'easywork' ? 'easywork' : 'codex';
                  const vState = verifyStatuses[`${peer.id}:${kind}`];
                  const group = groups.find((g) => g.some((p) => p.id === peer.id)) ?? [peer];
                  const otherAgentConnected = group.some((other) => {
                    if (other.id === peer.id) {
                      return isPeerAgentLiveConnected(other, 'antigravity');
                    }
                    return (
                      isPeerAgentLiveConnected(
                        other,
                        other.agentId === 'easywork' ? 'easywork' : 'codex',
                      ) || isPeerAgentLiveConnected(other, 'antigravity')
                    );
                  });
                  const pres = resolvePeerRowPresentation(peer, kind, {
                    checking: checkingPeerIds.has(peer.id),
                    otherAgentConnected,
                    ...(vState ? { verifyState: vState } : {}),
                  });
                  return (
                    <tr key={peer.id}>
                      <td>
                        <div className="cell-primary">{peer.alias || peer.name}</div>
                        <div className="mono cell-sub">{peer.target.hostId}</div>
                      </td>
                      <td>
                        <span className={`pill ${pres.statusCls}`} title={pres.tooltip}>
                          {pres.statusLabel}
                        </span>
                      </td>
                      <td>
                        <div className="row-actions">
                          {pres.actionKind !== 'remove' && (
                            <button
                              type="button"
                              className={pres.actionBtnCls}
                              disabled={pres.actionDisabled}
                              title={pres.tooltip}
                              onClick={() => onPeerAction(peer, kind, pres.actionKind)}
                            >
                              {pres.actionLabel}
                            </button>
                          )}
                          {peer.authorizationStatus === 'authorized' &&
                            peer.connectionStatus === 'connected' && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => onDisconnectPeer(peer.id)}
                              >
                                断开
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
                  );
                });
              })()}
            </tbody>
          </table>
        )}
      </div>

      {localPeers.length > 0 && (
        <details className="card">
          <summary className="card-title" style={{ cursor: 'pointer' }}>
            本机连接（可选）
          </summary>
          <div className="card-subtitle">
            管理本机服务无需配对。仅在需要通过 CLI 或直连访问本机时，才需单独授权。
          </div>
          {localPeers.map((peer) => (
            <div className="setting-row" key={peer.id}>
              <div>
                <div className="setting-label">
                  {peer.agentId === 'easywork'
                    ? 'EasyWork'
                    : peer.supportsAntigravity
                      ? 'Codex / Antigravity'
                      : 'Codex'}
                </div>
                <div className="setting-desc">
                  {peer.alias || peer.name} · {peer.target.workspaceId} · {peer.target.runtimeId}
                </div>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => onSelectPeer(peer)}>
                连接详情
              </button>
            </div>
          ))}
        </details>
      )}

      {extendTarget && (
        <ExtendExpiryModal
          title={extendTarget.kind === 'grant' ? '延长授权码有效期' : '延长设备临时授权'}
          subtitle={
            extendTarget.kind === 'grant'
              ? `授权码 ${references.id(extendTarget.grant.grantId)} 延期后，已通过该授权码绑定的设备有效期将同步顺延。${
                  extendTarget.grant.direction === 'bidirectional'
                    ? '（仅更新对方访问本机的入站有效期，本机访问对方的反向授权由对端独立管理）'
                    : ''
                }`
              : `延长设备 ${extendTarget.binding.alias || extendTarget.binding.publicKeySha256.slice(0, 12)} 的临时访问截止时间。${
                  extendTarget.binding.grantDirection === 'bidirectional' ||
                  extendTarget.binding.reciprocalOrigin === 'issued_via_reciprocal'
                    ? '（仅更新本机入站授权，对端反向授权需在对端独立管理）'
                    : ''
                }`
          }
          currentExpiresAt={
            extendTarget.kind === 'grant'
              ? extendTarget.grant.accessExpiresAt
              : extendTarget.binding.expiresAt
          }
          onClose={() => setExtendTarget(null)}
          onConfirm={async (nextIso) => {
            if (extendTarget.kind === 'grant') {
              await onExtendGrant(extendTarget.grant.grantId, nextIso);
            } else {
              await onExtendInboundBinding(extendTarget.binding.publicKeySha256, nextIso);
            }
          }}
        />
      )}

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
