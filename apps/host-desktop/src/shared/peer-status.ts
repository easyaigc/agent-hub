import type { PeerComputerDto } from './ipc-contract.js';

export type PeerAgentKind = 'codex' | 'antigravity' | 'easywork';
export type PeerDeviceStatusTone = 'connected' | 'pending' | 'offline';

export interface VerifyButtonStatus {
  phase: 'verifying' | 'ok' | 'fail';
  verb?: 'verify' | 'reconnect';
  message?: string;
}

export type PeerPrimaryActionKind =
  'verify' | 'pair' | 'recover' | 'reconnect' | 'repair' | 'remove' | 'checking';

export interface PeerRowPresentation {
  avatarTone: PeerDeviceStatusTone;
  statusLabel: string;
  statusCls: 'pill-success' | 'pill-neutral' | 'pill-warn' | 'pill-danger';
  actionKind: PeerPrimaryActionKind;
  actionLabel: string;
  actionBtnCls: string;
  actionDisabled: boolean;
  tooltip?: string;
}

export function isWorkspaceUnavailable(peer: PeerComputerDto): boolean {
  return (
    peer.agentId === 'codex' &&
    peer.authorizationStatus === 'authorized' &&
    peer.reachabilityStatus === 'reachable' &&
    peer.connectionStatus === 'error' &&
    peer.lastErrorCode === 'HTTP_503'
  );
}

export function isPeerConfigInvalid(peer: PeerComputerDto): boolean {
  if (peer.reachabilityStatus === 'config_invalid') return true;
  if (peer.lastErrorCode === 'INVALID_TLS_PIN' || peer.lastErrorCode === 'PEER_NO_ROUTES') {
    return true;
  }
  if (peer.authorizationStatus === 'authorized') {
    const missingPin = !peer.trustedFingerprint && !peer.fingerprint;
    const hasUsableRoute = peer.routes.length > 0 || Boolean(peer.relayRoute?.active);
    if (missingPin || !hasUsableRoute) return true;
  }
  return false;
}

export function isPeerAgentLiveConnected(peer: PeerComputerDto, kind: PeerAgentKind): boolean {
  if (
    peer.authorizationStatus !== 'authorized' ||
    peer.certificateChanged ||
    peer.reachabilityStatus === 'tls_mismatch' ||
    isPeerConfigInvalid(peer)
  ) {
    return false;
  }
  if (kind === 'antigravity') {
    return (
      (peer.connectionStatus === 'connected' || isWorkspaceUnavailable(peer)) &&
      Boolean(peer.antigravity?.ready)
    );
  }
  return peer.connectionStatus === 'connected';
}

export function peerAvatarStatusTone(
  peer: PeerComputerDto,
  options?: { checking?: boolean; otherAgentConnected?: boolean },
): PeerDeviceStatusTone {
  if (isPeerConfigInvalid(peer)) return 'pending';
  if (peer.reachabilityStatus === 'tls_mismatch' || peer.certificateChanged) return 'pending';
  if (
    peer.authorizationStatus === 'pending_verification' ||
    peer.authorizationStatus === 'revoked' ||
    peer.authorizationStatus === 'credentials_rejected' ||
    peer.authorizationStatus === 'forbidden'
  ) {
    return 'pending';
  }
  if (peer.authorizationStatus === 'authorized') {
    if (options?.checking || peer.connectionStatus === 'connecting') return 'pending';
    if (peer.connectionStatus === 'connected') return 'connected';
    if (isWorkspaceUnavailable(peer)) {
      return isPeerAgentLiveConnected(peer, 'antigravity') || options?.otherAgentConnected
        ? 'connected'
        : 'pending';
    }
    if (
      peer.connectionStatus === 'disconnected' &&
      peer.reachabilityStatus === 'unknown' &&
      peer.lastErrorCode !== 'USER_DISCONNECTED'
    ) {
      return 'pending';
    }
    return 'offline';
  }
  return 'offline';
}

function applyInlineActionFeedback(
  baseKind: 'verify' | 'reconnect',
  verifyState?: VerifyButtonStatus,
): { actionLabel: string; actionBtnCls: string; actionDisabled: boolean; tooltip?: string } {
  const verb = verifyState?.verb ?? baseKind;
  if (verifyState?.phase === 'verifying') {
    return {
      actionLabel: verb === 'reconnect' ? '重连中...' : '核验中...',
      actionBtnCls: 'btn btn-sm btn-verifying',
      actionDisabled: true,
      ...(verifyState.message ? { tooltip: verifyState.message } : {}),
    };
  }
  if (verifyState?.phase === 'ok') {
    return {
      actionLabel: verb === 'reconnect' ? '已连接 ✓' : '已核验 ✓',
      actionBtnCls: 'btn btn-sm btn-verify-ok',
      actionDisabled: false,
      ...(verifyState.message ? { tooltip: verifyState.message } : {}),
    };
  }
  if (verifyState?.phase === 'fail') {
    return {
      actionLabel: verb === 'reconnect' ? '仍离线' : '核验失败',
      actionBtnCls: 'btn btn-sm btn-verify-fail',
      actionDisabled: false,
      ...(verifyState.message ? { tooltip: verifyState.message } : {}),
    };
  }
  return {
    actionLabel: baseKind === 'reconnect' ? '重连' : '核验',
    actionBtnCls: 'btn btn-sm',
    actionDisabled: false,
  };
}

/**
 * Single authoritative state-machine mapping from PeerComputerDto -> status pill,
 * avatar dot tone, and the exact valid primary action for both table rows and detail drawer.
 */
export function resolvePeerRowPresentation(
  peer: PeerComputerDto,
  kind: PeerAgentKind,
  options?: {
    checking?: boolean;
    verifyState?: VerifyButtonStatus;
    otherAgentConnected?: boolean;
  },
): PeerRowPresentation {
  const avatarTone = peerAvatarStatusTone(peer, options);
  const errorTooltip = peer.lastError;

  // 1. Config invalid (missing TLS pin / no usable routes) — verification can never succeed
  if (isPeerConfigInvalid(peer)) {
    return {
      avatarTone,
      statusLabel: '配置失效',
      statusCls: 'pill-danger',
      actionKind: 'remove',
      actionLabel: '移除',
      actionBtnCls: 'btn btn-sm btn-danger',
      actionDisabled: false,
      tooltip: errorTooltip ?? '历史配置缺少可信 TLS 证书指纹或地址，请移除后重新扫描配对',
    };
  }

  // 2. TLS certificate changed — requires explicit re-pairing after verifying new fingerprint
  if (peer.reachabilityStatus === 'tls_mismatch' || peer.certificateChanged) {
    return {
      avatarTone,
      statusLabel: '证书已变',
      statusCls: 'pill-danger',
      actionKind: 'repair',
      actionLabel: '重新配对',
      actionBtnCls: 'btn btn-sm btn-primary',
      actionDisabled: false,
      tooltip: errorTooltip ?? '目标 TLS 证书已变化，需重新核对指纹并配对',
    };
  }

  // 3. Authorization expired / rejected / revoked / forbidden — requires re-pairing
  if (
    peer.authorizationStatus === 'revoked' ||
    peer.authorizationStatus === 'credentials_rejected' ||
    peer.authorizationStatus === 'forbidden'
  ) {
    const isExpired = peer.lastErrorCode === 'AUTH_GRANT_EXPIRED';
    return {
      avatarTone,
      statusLabel:
        peer.authorizationStatus === 'revoked'
          ? '授权已撤销'
          : isExpired
            ? '授权已到期'
            : '授权失效',
      statusCls: 'pill-danger',
      actionKind: 'repair',
      actionLabel: '重新配对',
      actionBtnCls: 'btn btn-sm btn-primary',
      actionDisabled: false,
      tooltip:
        errorTooltip ??
        (isExpired
          ? '临时授权已到期，请向对方申请新的授权码后重新配对'
          : '设备凭据已失效或被目标机拒绝，需重新配对'),
    };
  }

  // 4. Pending pairing recovery
  if (peer.authorizationStatus === 'pending_verification') {
    return {
      avatarTone,
      statusLabel: '待核对',
      statusCls: 'pill-warn',
      actionKind: 'recover',
      actionLabel: '继续配对',
      actionBtnCls: 'btn btn-sm btn-primary',
      actionDisabled: false,
      tooltip: errorTooltip ?? '上次配对回包超时，可复用原设备密钥继续完成配对',
    };
  }

  // 5. Online discovered peer, not yet paired
  if (peer.authorizationStatus !== 'authorized') {
    return {
      avatarTone,
      statusLabel: '未配对',
      statusCls: 'pill-neutral',
      actionKind: 'pair',
      actionLabel: '配对',
      actionBtnCls: 'btn btn-sm btn-primary',
      actionDisabled: false,
      ...(errorTooltip ? { tooltip: errorTooltip } : {}),
    };
  }

  // 6. Authorized peer — check live reachability & connection state
  const isChecking =
    Boolean(options?.checking) ||
    peer.connectionStatus === 'connecting' ||
    (peer.connectionStatus === 'disconnected' &&
      peer.reachabilityStatus === 'unknown' &&
      peer.lastErrorCode !== 'USER_DISCONNECTED');

  if (isChecking) {
    return {
      avatarTone,
      statusLabel: '检测中',
      statusCls: 'pill-warn',
      actionKind: 'checking',
      actionLabel: '检测中...',
      actionBtnCls: 'btn btn-sm btn-verifying',
      actionDisabled: true,
    };
  }

  // 6a. User explicitly disconnected (credentials preserved, can reconnect anytime)
  if (peer.connectionStatus === 'disconnected' && peer.lastErrorCode === 'USER_DISCONNECTED') {
    const fb = applyInlineActionFeedback('reconnect', options?.verifyState);
    return {
      avatarTone,
      statusLabel: '已断开',
      statusCls: 'pill-neutral',
      actionKind: 'reconnect',
      ...fb,
      tooltip: fb.tooltip ?? '已主动断开连接（凭据已保留），点击「重连」恢复',
    };
  }

  // A workspace 503 is a live Host response. Only a separate status check
  // can establish whether Antigravity on that same machine is ready.
  const workspaceUnavailable = isWorkspaceUnavailable(peer);
  if (workspaceUnavailable && kind === 'codex') {
    const fb = applyInlineActionFeedback('reconnect', options?.verifyState);
    const otherConnected = Boolean(
      isPeerAgentLiveConnected(peer, 'antigravity') || options?.otherAgentConnected,
    );
    return {
      avatarTone,
      statusLabel: otherConnected ? '未接通' : '工作区不可用',
      statusCls: otherConnected ? 'pill-neutral' : 'pill-warn',
      actionKind: 'reconnect',
      ...fb,
      ...(options?.verifyState?.phase === 'fail' ? { actionLabel: '重连失败' } : {}),
      tooltip:
        fb.tooltip ??
        (otherConnected
          ? '电脑在线且其他 Agent 已连接，Codex 工作区暂未接通（503），可点击「重连」刷新'
          : '电脑在线，Codex 工作区暂不可用（503），可稍后重连'),
    };
  }
  if (peer.connectionStatus !== 'connected' && !workspaceUnavailable) {
    const fb = applyInlineActionFeedback('reconnect', options?.verifyState);
    return {
      avatarTone,
      statusLabel: '已离线',
      statusCls: 'pill-neutral',
      actionKind: 'reconnect',
      ...fb,
      tooltip: fb.tooltip ?? errorTooltip ?? '当前无法连接到目标电脑，待对方在线后可点击「重连」',
    };
  }

  const fb = applyInlineActionFeedback('verify', options?.verifyState);
  if (kind === 'antigravity') {
    if (peer.antigravity?.ready) {
      return {
        avatarTone,
        statusLabel: '已连接',
        statusCls: 'pill-success',
        actionKind: 'verify',
        ...fb,
      };
    }
    if (peer.antigravity && !peer.antigravity.ready) {
      return {
        avatarTone,
        statusLabel: '未启动',
        statusCls: 'pill-warn',
        actionKind: 'verify',
        ...fb,
        tooltip: fb.tooltip ?? '目标电脑在线，但 Antigravity 客户端尚未启动或 Sidecar 未就绪',
      };
    }
    return {
      avatarTone,
      statusLabel: workspaceUnavailable ? '未核验' : '检测中',
      statusCls: 'pill-warn',
      actionKind: 'verify',
      ...fb,
    };
  }

  return {
    avatarTone,
    statusLabel: '已连接',
    statusCls: 'pill-success',
    actionKind: 'verify',
    ...fb,
  };
}

export function unifiedAgentStatusPill(
  peer: PeerComputerDto,
  kind: PeerAgentKind,
  options?: { checking?: boolean },
): { label: string; cls: string } {
  const pres = resolvePeerRowPresentation(peer, kind, options);
  return { label: pres.statusLabel, cls: pres.statusCls };
}
