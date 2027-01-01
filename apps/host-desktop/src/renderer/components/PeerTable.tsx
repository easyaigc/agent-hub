import { Fragment } from 'react';
import type { PeerComputerDto } from '../../shared/ipc-contract.js';
import { buildPeerAgentRows } from '../../shared/peer-groups.js';
import { AntigravityIcon, CodexIcon, ComputerDeviceAvatar, EasyWorkIcon } from './BrandIcons.js';
import {
  isPeerAgentLiveConnected,
  resolvePeerRowPresentation,
  type PeerAgentKind,
  type PeerPrimaryActionKind,
  type VerifyButtonStatus,
} from './peer-status.js';

interface Props {
  groups: readonly PeerComputerDto[][];
  knownById?: ReadonlyMap<string, PeerComputerDto>;
  verifyStatuses: Record<string, VerifyButtonStatus>;
  checkingPeerIds: ReadonlySet<string>;
  onSelectPeer: (peer: PeerComputerDto, focus?: PeerAgentKind) => void;
  onPeerAction: (
    peer: PeerComputerDto,
    kind: PeerAgentKind,
    actionKind: PeerPrimaryActionKind,
  ) => void;
}

function formatPeerEndpointBrief(peer: PeerComputerDto): string | null {
  const active = peer.routes.find((r) => r.active) ?? peer.routes[0];
  if (active) {
    try {
      const u = new URL(active.endpoint);
      const base = `${u.hostname}:${u.port || '443'}`;
      return peer.relayRoute?.active ? `${base} + 中继` : base;
    } catch {
      return peer.relayRoute?.active ? `${active.endpoint} + 中继` : active.endpoint;
    }
  }
  if (peer.relayRoute?.active) {
    try {
      const u = new URL(peer.relayRoute.relayUrl);
      return `中继 · ${u.hostname}`;
    } catch {
      return '中继房间';
    }
  }
  return null;
}

export function formatAntigravityMeta(peer: PeerComputerDto): string | null {
  const agy = peer.antigravity;
  if (!agy) return null;
  const parts: string[] = [];
  if (agy.mode === 'machine-v2') parts.push('v2');
  else if (agy.mode === 'bound-v1') parts.push('v1');
  if (typeof agy.conversationCount === 'number' && agy.conversationCount > 0) {
    parts.push(`${agy.conversationCount} 会话`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function PeerTable({
  groups,
  knownById,
  verifyStatuses,
  checkingPeerIds,
  onSelectPeer,
  onPeerAction,
}: Props) {
  return (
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
        {groups.map((group) => {
          const agentRows = group.flatMap((candidate) => {
            const known = knownById?.get(candidate.id);
            const peer = known
              ? {
                  ...known,
                  ...(candidate.supportsAntigravity ? { supportsAntigravity: true } : {}),
                  ...(candidate.relayRoute && !known.relayRoute
                    ? { relayRoute: candidate.relayRoute }
                    : {}),
                  ...(candidate.platform && candidate.platform !== 'unknown'
                    ? { platform: candidate.platform }
                    : {}),
                }
              : candidate;
            return buildPeerAgentRows(peer).map((agents) => ({ peer, candidate, agents }));
          });
          const groupHasOtherConnectedAgent = (currentPeer: PeerComputerDto) =>
            agentRows.some(({ peer: other, agents }) => {
              const [otherKind] = agents;
              if (other.id === currentPeer.id && otherKind === 'codex') return false;
              return isPeerAgentLiveConnected(other, otherKind);
            });
          const groupAvatarTone = agentRows.some(({ peer: other, agents }) =>
            isPeerAgentLiveConnected(other, agents[0]),
          )
            ? 'connected'
            : null;
          return (
            <Fragment key={group[0]!.id}>
              {agentRows.map(({ peer, candidate, agents }, idx) => {
                const [agentKind] = agents;
                const checking = checkingPeerIds.has(peer.id);
                const agyMeta = formatAntigravityMeta(peer);
                const endpointBrief = formatPeerEndpointBrief(candidate);
                const vState = verifyStatuses[`${peer.id}:${agentKind}`];
                const pres = resolvePeerRowPresentation(peer, agentKind, {
                  checking,
                  otherAgentConnected: groupHasOtherConnectedAgent(peer),
                  ...(vState ? { verifyState: vState } : {}),
                });
                const isFirst = idx === 0;
                const isLast = idx === agentRows.length - 1;
                const rowClass =
                  `${!isFirst ? 'peer-sub-row' : ''} ${isLast ? 'peer-group-end' : ''}`.trim();

                return (
                  <tr key={`${peer.id}:${agentKind}`} className={rowClass}>
                    {isFirst && (
                      <td rowSpan={agentRows.length} className="peer-group-cell">
                        <div className="peer-identity-cell">
                          <ComputerDeviceAvatar
                            platform={peer.platform}
                            statusTone={groupAvatarTone ?? pres.avatarTone}
                          />
                          <div className="peer-identity-text">
                            <div className="cell-primary peer-title-row">
                              <span>{peer.alias || peer.name}</span>
                            </div>
                            {group.length === 1 && !knownById && endpointBrief && (
                              <div className="cell-sub mono">{endpointBrief}</div>
                            )}
                          </div>
                        </div>
                      </td>
                    )}
                    <td>
                      <div className="agent-chip-row">
                        {agents.includes('codex') && (
                          <span className="agent-row-cell">
                            <CodexIcon size={16} />
                            <span className="agent-row-name">Codex</span>
                          </span>
                        )}
                        {agents.includes('antigravity') && (
                          <span className="agent-row-cell">
                            <AntigravityIcon size={16} />
                            <span className="agent-row-name">Antigravity</span>
                            {agyMeta && <span className="agent-row-meta">{agyMeta}</span>}
                          </span>
                        )}
                        {agents.includes('easywork') && (
                          <span className="agent-row-cell">
                            <EasyWorkIcon size={16} />
                            <span className="agent-row-name">EasyWork</span>
                          </span>
                        )}
                      </div>
                      {(group.length > 1 || knownById) && (
                        <div className="cell-sub mono">
                          {endpointBrief ?? '—'}
                          {knownById && ` · ${candidate.fingerprint.slice(0, 8).toUpperCase()}…`}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className={`pill ${pres.statusCls}`} title={pres.tooltip}>
                        {pres.statusLabel}
                      </span>
                    </td>
                    <td>
                      <div className="row-actions">
                        <button
                          type="button"
                          className={pres.actionBtnCls}
                          disabled={pres.actionDisabled}
                          title={pres.tooltip}
                          data-testid={
                            isFirst &&
                            (pres.actionKind === 'pair' ||
                              pres.actionKind === 'repair' ||
                              pres.actionKind === 'recover')
                              ? 'open-pair-modal-btn'
                              : undefined
                          }
                          onClick={() =>
                            onPeerAction(
                              pres.actionKind === 'pair' ? candidate : peer,
                              agentKind,
                              pres.actionKind,
                            )
                          }
                        >
                          {pres.actionLabel}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          data-testid={isFirst ? 'peer-detail-btn' : undefined}
                          onClick={() => onSelectPeer(peer, agentKind)}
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
  );
}
