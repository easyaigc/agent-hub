import { randomUUID } from 'node:crypto';
import {
  machineRuntimeTargetKey,
  type ConversationEventHandlerSpec,
  type EventDeliveryMode,
  type HubEventAgent,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import type { RuntimeSession } from '@codex-manage/codex-adapter';
import {
  createEasyWorkThread,
  createPeerCodexThread,
  fetchEasyWorkHistory,
  fetchEasyWorkWorkspace,
  fetchPeerAntigravityHistory,
  fetchPeerAntigravityStatus,
  fetchPeerCodexHistory,
  fetchPeerCodexWorkspace,
  listPeerAntigravityConversations,
  sendEasyWorkMessage,
  sendPeerAntigravityMessage,
  sendPeerCodexMessage,
  UnifiedPeerRegistry,
  type UnifiedPeerEntry,
} from '@codex-manage/service-runtime';
import {
  accept as acceptAntigravityCommand,
  commands as listAntigravityCommands,
  isAntigravityHookConfigured,
  readConversationHistory as readAntigravityHistory,
  readConversationsSnapshot as readAntigravityConversationsSnapshot,
  receipt as readAntigravityReceipt,
  sidecarReady as isAntigravitySidecarReady,
  type Binding as AntigravityBinding,
} from './antigravity/bridge.js';
import { currentItems as currentAntigravityApprovals } from './antigravity/approvals.js';

export interface TargetRuntimeProbe {
  reachable: boolean;
  archived: boolean;
  exists: boolean;
  state: 'idle' | 'running' | 'waiting-for-approval' | 'failed' | 'unknown' | 'unavailable';
  activeTurnId: string | null;
  canSteer: boolean;
  canQueue: boolean;
  blockingOwnAttention: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface EventActionDispatchResult {
  status: 'delivered' | 'target_unavailable' | 'failed' | 'outcome_unknown';
  requestedMode: EventDeliveryMode;
  attemptedMode?: 'steer' | 'queue' | 'next-turn';
  deliveryPhase?: 'accepted' | 'confirmed' | 'rejected' | 'outcome_unknown';
  fallbackReason?: string;
  compensationOperationId?: string;
  createdThreadId?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface EventActionDispatcherDeps {
  selfHostId: string;
  codexSession: RuntimeSession;
  getAntigravity?: () => { binding: AntigravityBinding; target: RuntimeTarget } | undefined;
  registryFactory?: () => UnifiedPeerRegistry;
  isThreadArchivedLocalCodex?: (threadId: string) => boolean;
}

function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint);
    const h = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

function findLocalLoopbackEasyWorkPeer(
  registry: UnifiedPeerRegistry,
): UnifiedPeerEntry | undefined {
  return registry
    .listPeers()
    .find(
      (p) =>
        p.agentId === 'easywork' &&
        p.authorizationStatus === 'authorized' &&
        p.routes.some((r) => isLoopbackEndpoint(r.endpoint)),
    );
}

function resolveRemoteEasyWorkPeer(
  registry: UnifiedPeerRegistry,
  hostId: string,
): UnifiedPeerEntry | undefined {
  return registry
    .listPeers()
    .find(
      (p) =>
        p.agentId === 'easywork' &&
        p.authorizationStatus === 'authorized' &&
        p.target.hostId === hostId,
    );
}

function isCodexPreAcceptTurnRace(err: unknown): boolean {
  const obj = err as {
    statusCode?: number;
    status?: number;
    message?: string;
    code?: string;
  } | null;
  const msg = String(obj?.message ?? '');
  const status = obj?.statusCode ?? obj?.status;
  if (status === 409) {
    return msg.includes('当前任务已变化') || msg.includes('当前任务进行中，请排队或补充指令');
  }
  return false;
}

function isCodexTargetUnavailableError(err: unknown): boolean {
  const msg = String((err as { message?: string } | null)?.message ?? '');
  return (
    msg.includes('请先在 Codex 中打开此对话') ||
    msg.includes('已归档') ||
    msg.includes('不存在') ||
    msg.includes('未连接')
  );
}

function isAntigravityPreAcceptTurnRace(err: unknown): boolean {
  const obj = err as {
    statusCode?: number;
    status?: number;
    message?: string;
    serverMessage?: string;
    busyReason?: string;
    code?: string;
  } | null;
  if (obj?.busyReason) {
    return (
      obj.busyReason === 'turn_ended' ||
      obj.busyReason === 'turn_changed' ||
      obj.busyReason === 'earlier_operation_pending'
    );
  }
  const msg = String(obj?.serverMessage ?? obj?.message ?? '');
  const status = obj?.statusCode ?? obj?.status;
  if (status === 409 || obj?.code === 'ANTIGRAVITY_REJECTED_BUSY') {
    return (
      msg.includes('当前任务已结束，无需立即追加') ||
      msg.includes('当前运行任务已变化') ||
      msg.includes('An earlier operation on this Antigravity conversation is pending') ||
      msg.includes('An earlier Antigravity operation is still pending')
    );
  }
  return false;
}

function isConfirmedNetworkUncertainty(err: unknown): boolean {
  const obj = err as {
    code?: string;
    statusCode?: number;
    status?: number;
    dispatched?: boolean;
  } | null;
  if (obj?.dispatched === true) return true;
  const code = obj?.code ?? '';
  if (
    code === 'OPERATION_OUTCOME_UNKNOWN' ||
    code === 'TIMEOUT' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'CODEX_SEND_OUTCOME_UNKNOWN' ||
    code === 'ANTIGRAVITY_OUTCOME_UNKNOWN'
  ) {
    return true;
  }
  const status = obj?.statusCode ?? obj?.status ?? 0;
  return status >= 500;
}

/**
 * Resolves live target conversation state and dispatches rendered event messages
 * using the strict default `steer` state machine (busy -> steer with expectedTurnId;
 * idle/failed-no-turn -> next-turn; waiting-for-approval or steer unavailable -> onSteerUnavailable).
 */
export class EventActionDispatcher {
  private readonly registryFactory: () => UnifiedPeerRegistry;

  constructor(private readonly deps: EventActionDispatcherDeps) {
    this.registryFactory = deps.registryFactory ?? (() => new UnifiedPeerRegistry());
  }

  resolveTargetHostId(handlerHostId: string): string {
    return handlerHostId === 'self' ? this.deps.selfHostId : handlerHostId;
  }

  async probeTarget(handler: ConversationEventHandlerSpec): Promise<TargetRuntimeProbe> {
    const targetHostId = this.resolveTargetHostId(handler.hostId);
    const isLocal = targetHostId === this.deps.selfHostId;

    if (handler.sessionMode === 'new') {
      return isLocal
        ? this.probeLocalNewConversationTarget(handler.agent)
        : await this.probeRemoteNewConversationTarget(targetHostId, handler.agent);
    }

    if (isLocal) {
      return await this.probeLocalTarget(handler.agent, handler.threadId);
    }
    return await this.probeRemoteTarget(targetHostId, handler.agent, handler.threadId);
  }

  private probeLocalNewConversationTarget(agent: HubEventAgent): TargetRuntimeProbe {
    if (agent === 'codex') {
      if (!this.deps.codexSession.ready) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'CODEX_RUNTIME_NOT_READY',
          errorMessage: '本机 Codex 运行时尚未就绪',
        };
      }
      return {
        reachable: true,
        archived: false,
        exists: true,
        state: 'idle',
        activeTurnId: null,
        canSteer: false,
        canQueue: true,
        blockingOwnAttention: false,
      };
    }
    if (agent === 'antigravity') {
      const agy = this.deps.getAntigravity?.();
      if (!agy || !isAntigravitySidecarReady(agy.binding)) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'ANTIGRAVITY_NOT_READY',
          errorMessage: '本机 Antigravity Sidecar 尚未就绪',
        };
      }
      return {
        reachable: true,
        archived: false,
        exists: true,
        state: 'idle',
        activeTurnId: null,
        canSteer: false,
        canQueue: agy.binding.mode === 'machine-v2',
        blockingOwnAttention: false,
      };
    }
    const registry = this.registryFactory();
    const ewPeer = findLocalLoopbackEasyWorkPeer(registry);
    if (!ewPeer) {
      return {
        reachable: false,
        archived: false,
        exists: false,
        state: 'unavailable',
        activeTurnId: null,
        canSteer: false,
        canQueue: false,
        blockingOwnAttention: false,
        errorCode: 'LOCAL_EASYWORK_NOT_PAIRED',
        errorMessage: '本机尚未配对本地回环 EasyWork 节点',
      };
    }
    return {
      reachable: true,
      archived: false,
      exists: true,
      state: 'idle',
      activeTurnId: null,
      canSteer: false,
      canQueue: true,
      blockingOwnAttention: false,
    };
  }

  private async probeRemoteNewConversationTarget(
    hostId: string,
    agent: HubEventAgent,
  ): Promise<TargetRuntimeProbe> {
    const registry = this.registryFactory();
    if (agent === 'easywork') {
      const ewPeer = resolveRemoteEasyWorkPeer(registry, hostId);
      if (!ewPeer) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'PEER_NOT_AUTHORIZED',
          errorMessage: `未找到已授权的 EasyWork 目标节点 (${hostId})`,
        };
      }
      return {
        reachable: true,
        archived: false,
        exists: true,
        state: 'idle',
        activeTurnId: null,
        canSteer: false,
        canQueue: true,
        blockingOwnAttention: false,
      };
    }
    const peer = registry
      .listPeers()
      .find(
        (p) =>
          p.agentId === 'codex' &&
          p.target.hostId === hostId &&
          p.authorizationStatus === 'authorized',
      );
    if (!peer) {
      return {
        reachable: false,
        archived: false,
        exists: false,
        state: 'unavailable',
        activeTurnId: null,
        canSteer: false,
        canQueue: false,
        blockingOwnAttention: false,
        errorCode: 'PEER_NOT_AUTHORIZED',
        errorMessage: `未找到已授权的目标主机 (${hostId})`,
      };
    }
    if (agent === 'antigravity') {
      try {
        const status = await fetchPeerAntigravityStatus(registry, peer.id);
        const isReady = status.status.ready === true;
        return {
          reachable: isReady,
          archived: false,
          exists: true,
          state: isReady ? 'idle' : 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: isReady,
          blockingOwnAttention: false,
          ...(!isReady
            ? { errorCode: 'ANTIGRAVITY_NOT_READY', errorMessage: '目标 Antigravity 尚未就绪' }
            : {}),
        };
      } catch (err) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'TARGET_UNAVAILABLE',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }
    try {
      await fetchPeerCodexWorkspace(registry, peer.id, {
        archived: 'active',
        threadsOnly: true,
        limit: 1,
      });
      return {
        reachable: true,
        archived: false,
        exists: true,
        state: 'idle',
        activeTurnId: null,
        canSteer: false,
        canQueue: true,
        blockingOwnAttention: false,
      };
    } catch (err) {
      return {
        reachable: false,
        archived: false,
        exists: false,
        state: 'unavailable',
        activeTurnId: null,
        canSteer: false,
        canQueue: false,
        blockingOwnAttention: false,
        errorCode: 'TARGET_UNAVAILABLE',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async probeLocalTarget(
    agent: HubEventAgent,
    threadId: string,
  ): Promise<TargetRuntimeProbe> {
    if (agent === 'codex') {
      const session = this.deps.codexSession;
      if (!session.ready) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'CODEX_RUNTIME_NOT_READY',
          errorMessage: '本机 Codex 运行时尚未就绪',
        };
      }
      if (this.deps.isThreadArchivedLocalCodex?.(threadId)) {
        return {
          reachable: false,
          archived: true,
          exists: true,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'TARGET_THREAD_ARCHIVED',
          errorMessage: '目标 Codex 会话已归档，禁止自动反归档',
        };
      }
      try {
        const hist = (await session.refreshHistory(threadId, undefined, true)) as unknown as {
          ready?: boolean;
          thread?: { archived?: boolean };
          runtime?: {
            state?: string;
            turnId?: string | null;
            canControl?: boolean;
            approvals?: Array<{ interactionMode?: string }>;
          };
        };
        if (hist?.thread?.archived === true) {
          return {
            reachable: false,
            archived: true,
            exists: true,
            state: 'unavailable',
            activeTurnId: null,
            canSteer: false,
            canQueue: false,
            blockingOwnAttention: false,
            errorCode: 'TARGET_THREAD_ARCHIVED',
            errorMessage: '目标 Codex 会话已归档',
          };
        }
        const rtState = hist?.runtime?.state ?? 'unknown';
        const turnId = typeof hist?.runtime?.turnId === 'string' ? hist.runtime.turnId : null;
        const approvals = Array.isArray(hist?.runtime?.approvals) ? hist.runtime!.approvals! : [];
        const syncBlocking =
          rtState === 'waiting-for-approval' ||
          approvals.some((a) => a && a.interactionMode !== 'async');
        const state: TargetRuntimeProbe['state'] =
          rtState === 'waiting-for-approval'
            ? 'waiting-for-approval'
            : rtState === 'running'
              ? 'running'
              : rtState === 'idle'
                ? 'idle'
                : rtState === 'failed'
                  ? 'failed'
                  : 'unknown';
        return {
          reachable: true,
          archived: false,
          exists: true,
          state,
          activeTurnId: turnId,
          canSteer: Boolean(turnId) && !syncBlocking && hist?.runtime?.canControl !== false,
          canQueue: hist?.runtime?.canControl !== false,
          blockingOwnAttention: syncBlocking,
        };
      } catch (err) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'TARGET_UNAVAILABLE',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (agent === 'antigravity') {
      const agy = this.deps.getAntigravity?.();
      if (!agy || !isAntigravitySidecarReady(agy.binding)) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'ANTIGRAVITY_NOT_READY',
          errorMessage: '本机 Antigravity Sidecar 尚未就绪',
        };
      }
      const normalizedId = threadId.toLowerCase();
      const catalog = readAntigravityConversationsSnapshot(agy.binding);
      const entry = catalog.conversations.find((c) => c.id.toLowerCase() === normalizedId);
      if (!entry || entry.archived === true || entry.runState === 'UNKNOWN') {
        return {
          reachable: false,
          archived: entry?.archived === true,
          exists: Boolean(entry),
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: entry?.archived ? 'TARGET_THREAD_ARCHIVED' : 'TARGET_THREAD_NOT_FOUND',
          errorMessage: entry?.archived
            ? '目标 Antigravity 会话已归档，禁止自动反归档'
            : '未在活跃目录中找到目标 Antigravity 会话（可能已归档或不存在）',
        };
      }
      const hist = readAntigravityHistory(agy.binding, normalizedId, undefined, 1);
      const turnInProgress = hist.turnInProgress === true;
      const hasPendingBridgeOp = listAntigravityCommands(agy.binding).some((cmd) => {
        const rec = readAntigravityReceipt(agy.binding, cmd);
        if (rec.completion) return false;
        const cid = (rec.conversationId ?? cmd.conversationId ?? '').toLowerCase();
        return (
          cid === normalizedId &&
          (rec.state === 'accepted' ||
            rec.state === 'queued' ||
            rec.state === 'submitting' ||
            rec.state === 'running')
        );
      });
      const histQueuedCount = Number((hist as { queuedCount?: number }).queuedCount ?? 0);
      const busy = turnInProgress || hasPendingBridgeOp || histQueuedCount > 0;
      const pendingItems = currentAntigravityApprovals(agy.binding, normalizedId);
      const blockingOwnAttention = pendingItems.length > 0;
      const hookReady = isAntigravityHookConfigured(agy.binding);
      return {
        reachable: true,
        archived: false,
        exists: true,
        state: blockingOwnAttention ? 'waiting-for-approval' : busy ? 'running' : 'idle',
        activeTurnId: typeof hist.activeTurnId === 'string' ? hist.activeTurnId : null,
        canSteer: turnInProgress && hookReady && !blockingOwnAttention,
        canQueue: agy.binding.mode === 'machine-v2',
        blockingOwnAttention,
      };
    }

    // Local EasyWork: strictly match loopback paired peer only
    const registry = this.registryFactory();
    const ewPeer = findLocalLoopbackEasyWorkPeer(registry);
    if (!ewPeer) {
      return {
        reachable: false,
        archived: false,
        exists: false,
        state: 'unavailable',
        activeTurnId: null,
        canSteer: false,
        canQueue: false,
        blockingOwnAttention: false,
        errorCode: 'LOCAL_EASYWORK_NOT_PAIRED',
        errorMessage: '本机尚未配对本地回环 EasyWork 节点',
      };
    }
    return await this.probeEasyWorkPeerTarget(registry, ewPeer.id, threadId);
  }

  private async probeRemoteTarget(
    hostId: string,
    agent: HubEventAgent,
    threadId: string,
  ): Promise<TargetRuntimeProbe> {
    const registry = this.registryFactory();
    if (agent === 'easywork') {
      const ewPeer = resolveRemoteEasyWorkPeer(registry, hostId);
      if (!ewPeer) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'PEER_NOT_AUTHORIZED',
          errorMessage: `未找到已授权的 EasyWork 目标节点 (${hostId})`,
        };
      }
      return await this.probeEasyWorkPeerTarget(registry, ewPeer.id, threadId);
    }

    const peer = registry
      .listPeers()
      .find(
        (p) =>
          p.agentId === 'codex' &&
          p.target.hostId === hostId &&
          p.authorizationStatus === 'authorized',
      );
    if (!peer) {
      return {
        reachable: false,
        archived: false,
        exists: false,
        state: 'unavailable',
        activeTurnId: null,
        canSteer: false,
        canQueue: false,
        blockingOwnAttention: false,
        errorCode: 'PEER_NOT_AUTHORIZED',
        errorMessage: `未找到已授权的目标主机 (${hostId})`,
      };
    }

    if (agent === 'codex') {
      try {
        const hist = await fetchPeerCodexHistory(registry, peer.id, { threadId, limit: 1 });
        if (hist.archived === true) {
          return {
            reachable: false,
            archived: true,
            exists: true,
            state: 'unavailable',
            activeTurnId: null,
            canSteer: false,
            canQueue: false,
            blockingOwnAttention: false,
            errorCode: 'TARGET_THREAD_ARCHIVED',
            errorMessage: '目标远端 Codex 会话已归档',
          };
        }
        // Fallback archive check if /v1/history omitted archived flag
        if (hist.archived === undefined) {
          const ws = await fetchPeerCodexWorkspace(registry, peer.id, {
            archived: 'archived',
            threadsOnly: true,
            query: threadId,
            limit: 50,
          }).catch(() => null);
          if (ws?.threads.some((t) => t.id === threadId)) {
            return {
              reachable: false,
              archived: true,
              exists: true,
              state: 'unavailable',
              activeTurnId: null,
              canSteer: false,
              canQueue: false,
              blockingOwnAttention: false,
              errorCode: 'TARGET_THREAD_ARCHIVED',
              errorMessage: '目标远端 Codex 会话已归档',
            };
          }
        }
        const syncBlocking =
          hist.state === 'waiting-for-approval' ||
          (hist.pendingApprovalCount ?? 0) > 0 ||
          hist.pendingQuestions.some((q) => !q.async);
        const state: TargetRuntimeProbe['state'] = syncBlocking
          ? 'waiting-for-approval'
          : hist.state === 'running'
            ? 'running'
            : hist.state === 'idle'
              ? 'idle'
              : hist.state === 'failed'
                ? 'failed'
                : 'unknown';
        return {
          reachable: hist.ready,
          archived: false,
          exists: true,
          state: hist.ready ? state : 'unavailable',
          activeTurnId: hist.turnId,
          canSteer:
            hist.ready && Boolean(hist.turnId) && !syncBlocking && hist.canControl !== false,
          canQueue: hist.ready && hist.canControl !== false,
          blockingOwnAttention: syncBlocking,
          ...(!hist.ready
            ? { errorCode: 'CODEX_RUNTIME_NOT_READY', errorMessage: '目标 Codex 运行时尚未就绪' }
            : {}),
        };
      } catch (err) {
        return {
          reachable: false,
          archived: false,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'TARGET_UNAVAILABLE',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Remote Antigravity
    try {
      const normalizedId = threadId.toLowerCase();
      const [status, listRes, hist] = await Promise.all([
        fetchPeerAntigravityStatus(registry, peer.id),
        listPeerAntigravityConversations(registry, peer.id, {
          archived: 'active',
          query: normalizedId,
          limit: 100,
        }),
        fetchPeerAntigravityHistory(registry, peer.id, {
          conversationId: normalizedId,
          limit: 1,
        }),
      ]);
      const entry = listRes.conversations.find((c) => c.id.toLowerCase() === normalizedId);
      if (!entry || entry.archived === true || hist.runState === 'UNKNOWN') {
        return {
          reachable: false,
          archived: entry?.archived === true,
          exists: Boolean(entry),
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: entry?.archived ? 'TARGET_THREAD_ARCHIVED' : 'TARGET_THREAD_NOT_FOUND',
          errorMessage: '目标远端 Antigravity 会话已归档或不在活跃列表中',
        };
      }
      const statusPayload = status.status;
      const caps = statusPayload.capabilities ?? [];
      const isReady = statusPayload.ready === true;
      const turnInProgress = hist.turnInProgress === true;
      const hasPendingRemoteOp = (statusPayload.operations ?? []).some((op) => {
        if (op.completion) return false;
        const cid = (op.conversationId ?? '').toLowerCase();
        return (
          cid === normalizedId &&
          (op.state === 'accepted' ||
            op.state === 'queued' ||
            op.state === 'submitting' ||
            op.state === 'running')
        );
      });
      const remoteQueuedCount = Number((hist as { queuedCount?: number }).queuedCount ?? 0);
      const busy = turnInProgress || hasPendingRemoteOp || remoteQueuedCount > 0;
      const syncBlocking =
        entry.waitingForApproval === true ||
        (hist.pendingApprovalCount ?? 0) > 0 ||
        (hist.pendingQuestionCount ?? 0) > 0;
      return {
        reachable: isReady,
        archived: false,
        exists: true,
        state: !isReady
          ? 'unavailable'
          : syncBlocking
            ? 'waiting-for-approval'
            : busy
              ? 'running'
              : 'idle',
        activeTurnId: hist.activeTurnId ?? null,
        canSteer:
          isReady && turnInProgress && caps.includes('antigravity:steer:v1') && !syncBlocking,
        canQueue: isReady && caps.includes('antigravity:queue:v1'),
        blockingOwnAttention: syncBlocking,
        ...(!isReady
          ? { errorCode: 'ANTIGRAVITY_NOT_READY', errorMessage: '目标 Antigravity 尚未就绪' }
          : {}),
      };
    } catch (err) {
      return {
        reachable: false,
        archived: false,
        exists: false,
        state: 'unavailable',
        activeTurnId: null,
        canSteer: false,
        canQueue: false,
        blockingOwnAttention: false,
        errorCode: 'TARGET_UNAVAILABLE',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async probeEasyWorkPeerTarget(
    registry: UnifiedPeerRegistry,
    peerId: string,
    threadId: string,
  ): Promise<TargetRuntimeProbe> {
    try {
      const [ws, hist] = await Promise.all([
        fetchEasyWorkWorkspace(registry, peerId, {
          archived: 'active',
          threadsOnly: true,
          query: threadId,
          limit: 100,
        }),
        fetchEasyWorkHistory(registry, peerId, { threadId, limit: 1 }),
      ]);
      const row = ws.threads.find((t) => t.id === threadId);
      if (!row) {
        return {
          reachable: false,
          archived: true,
          exists: false,
          state: 'unavailable',
          activeTurnId: null,
          canSteer: false,
          canQueue: false,
          blockingOwnAttention: false,
          errorCode: 'TARGET_THREAD_NOT_FOUND',
          errorMessage: '未在 EasyWork 活跃会话中找到目标对话（可能已归档或不存在）',
        };
      }
      const histObj = hist as unknown as {
        state?: string;
        activeTurn?: { id?: string } | null;
        pendingApprovalCount?: number | null;
        pendingQuestionCount?: number | null;
      };
      const st = histObj.state ?? row.state ?? 'unknown';
      const activeTurnId =
        typeof histObj.activeTurn?.id === 'string' && histObj.activeTurn.id
          ? histObj.activeTurn.id
          : null;
      const syncBlocking =
        st === 'waiting-for-approval' ||
        st === 'waiting_for_approval' ||
        (histObj.pendingApprovalCount ?? 0) > 0 ||
        (histObj.pendingQuestionCount ?? 0) > 0;
      const running = st === 'running' || st === 'in_progress' || st === 'inProgress';
      return {
        reachable: true,
        archived: false,
        exists: true,
        state: syncBlocking
          ? 'waiting-for-approval'
          : running
            ? 'running'
            : st === 'failed'
              ? 'failed'
              : 'idle',
        activeTurnId,
        canSteer: running && Boolean(activeTurnId) && !syncBlocking,
        canQueue: true,
        blockingOwnAttention: syncBlocking,
      };
    } catch (err) {
      return {
        reachable: false,
        archived: false,
        exists: false,
        state: 'unavailable',
        activeTurnId: null,
        canSteer: false,
        canQueue: false,
        blockingOwnAttention: false,
        errorCode: 'TARGET_UNAVAILABLE',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  resolveWireMode(
    handler: ConversationEventHandlerSpec,
    probe: TargetRuntimeProbe,
  ):
    | {
        ok: true;
        mode: 'steer' | 'queue' | 'next-turn';
        expectedTurnId?: string;
        fallbackReason?: string;
      }
    | {
        ok: false;
        status: 'target_unavailable' | 'failed';
        errorCode: string;
        errorMessage: string;
      } {
    if (!probe.reachable || probe.archived || !probe.exists) {
      return {
        ok: false,
        status: 'target_unavailable',
        errorCode: probe.errorCode ?? 'TARGET_UNAVAILABLE',
        errorMessage: probe.errorMessage ?? '目标会话不可达或已归档',
      };
    }

    if (handler.sessionMode === 'new') {
      return { ok: true, mode: 'next-turn' };
    }

    const isIdleLike =
      !probe.blockingOwnAttention &&
      (probe.state === 'idle' ||
        (probe.state === 'failed' && !probe.activeTurnId) ||
        (probe.state === 'unknown' && !probe.activeTurnId));

    if (handler.deliveryMode === 'steer') {
      if (isIdleLike) {
        return { ok: true, mode: 'next-turn' };
      }
      if (probe.canSteer && (handler.agent === 'antigravity' || probe.activeTurnId)) {
        return {
          ok: true,
          mode: 'steer',
          ...(probe.activeTurnId ? { expectedTurnId: probe.activeTurnId } : {}),
        };
      }
      const reason = probe.blockingOwnAttention
        ? 'target_waiting_own_attention'
        : 'steer_capability_unavailable';
      if (handler.onSteerUnavailable === 'queue' && probe.canQueue) {
        return { ok: true, mode: 'queue', fallbackReason: reason };
      }
      if (handler.onSteerUnavailable === 'next-turn') {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'TARGET_BUSY',
          errorMessage: '目标会话运行中且 Steer 不可用，策略为 next-turn 故未发送',
        };
      }
      return {
        ok: false,
        status: 'failed',
        errorCode: 'STEER_UNAVAILABLE',
        errorMessage: `目标会话当前无法 Steer（${reason}）`,
      };
    }

    if (handler.deliveryMode === 'queue') {
      if (isIdleLike) return { ok: true, mode: 'next-turn' };
      if (!probe.canQueue) {
        return {
          ok: false,
          status: 'failed',
          errorCode: 'QUEUE_UNAVAILABLE',
          errorMessage: '目标会话不支持队列模式',
        };
      }
      return { ok: true, mode: 'queue' };
    }

    // Explicit next-turn: never escalate to steer or queue when busy
    if (!isIdleLike) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'TARGET_BUSY',
        errorMessage: '目标会话正在运行中，规则要求仅空闲 next-turn 投递',
      };
    }
    return { ok: true, mode: 'next-turn' };
  }

  async dispatch(params: {
    handler: ConversationEventHandlerSpec;
    operationId: string;
    text: string;
    ruleName?: string;
    precomputedProbe?: TargetRuntimeProbe;
    onBeforeCompensation?: (info: {
      compensationOperationId: string;
      attemptedMode: 'steer' | 'queue' | 'next-turn';
      expectedTurnId?: string;
    }) => void;
  }): Promise<EventActionDispatchResult> {
    const { handler, operationId, text, ruleName } = params;
    const probe = params.precomputedProbe ?? (await this.probeTarget(handler));
    const plan = this.resolveWireMode(handler, probe);
    if (!plan.ok) {
      return {
        status: plan.status,
        requestedMode: handler.deliveryMode,
        deliveryPhase: 'rejected',
        errorCode: plan.errorCode,
        errorMessage: plan.errorMessage,
      };
    }

    if (handler.sessionMode === 'new') {
      const created = await this.createAndSendOnce({
        handler,
        operationId,
        text,
        ...(ruleName ? { ruleName } : {}),
      });
      return {
        status: created.outcome,
        requestedMode: 'next-turn',
        attemptedMode: 'next-turn',
        deliveryPhase: created.deliveryPhase,
        ...(created.createdThreadId ? { createdThreadId: created.createdThreadId } : {}),
        ...(created.errorCode ? { errorCode: created.errorCode } : {}),
        ...(created.errorMessage ? { errorMessage: created.errorMessage } : {}),
      };
    }

    const first = await this.sendOnce({
      handler,
      operationId,
      text,
      mode: plan.mode,
      ...(plan.expectedTurnId ? { expectedTurnId: plan.expectedTurnId } : {}),
    });

    if (first.outcome === 'delivered') {
      return {
        status: 'delivered',
        requestedMode: handler.deliveryMode,
        attemptedMode: plan.mode,
        deliveryPhase: first.deliveryPhase,
        ...(plan.fallbackReason ? { fallbackReason: plan.fallbackReason } : {}),
      };
    }

    if (first.outcome === 'outcome_unknown') {
      return {
        status: 'outcome_unknown',
        requestedMode: handler.deliveryMode,
        attemptedMode: plan.mode,
        deliveryPhase: 'outcome_unknown',
        errorCode: first.errorCode ?? 'OPERATION_OUTCOME_UNKNOWN',
        errorMessage: first.errorMessage ?? '投递结果未知，严禁自动重放',
      };
    }

    if (first.outcome === 'target_unavailable') {
      return {
        status: 'target_unavailable',
        requestedMode: handler.deliveryMode,
        attemptedMode: plan.mode,
        deliveryPhase: 'rejected',
        errorCode: first.errorCode ?? 'TARGET_UNAVAILABLE',
        errorMessage: first.errorMessage ?? '目标会话不可用',
      };
    }

    // Confirmed pre-accept turn race: allow AT MOST ONE fresh re-probe & linked compensation opId.
    // Must persist compensation opId via `onBeforeCompensation` BEFORE issuing the second write.
    if (first.preAcceptTurnRace === true && handler.deliveryMode !== 'next-turn') {
      const freshProbe = await this.probeTarget(handler);
      const freshPlan = this.resolveWireMode(handler, freshProbe);
      if (freshPlan.ok) {
        const compOpId = randomUUID();
        if (params.onBeforeCompensation) {
          try {
            params.onBeforeCompensation({
              compensationOperationId: compOpId,
              attemptedMode: freshPlan.mode,
              ...(freshPlan.expectedTurnId ? { expectedTurnId: freshPlan.expectedTurnId } : {}),
            });
          } catch (persistErr) {
            return {
              status: 'failed',
              requestedMode: handler.deliveryMode,
              attemptedMode: plan.mode,
              deliveryPhase: 'rejected',
              errorCode: 'COMPENSATION_CLAIM_PERSIST_FAILED',
              errorMessage:
                persistErr instanceof Error
                  ? persistErr.message
                  : '补偿操作持久化失败，已中止二次投递',
            };
          }
        }
        const second = await this.sendOnce({
          handler,
          operationId: compOpId,
          text,
          mode: freshPlan.mode,
          ...(freshPlan.expectedTurnId ? { expectedTurnId: freshPlan.expectedTurnId } : {}),
        });
        if (second.outcome === 'delivered') {
          return {
            status: 'delivered',
            requestedMode: handler.deliveryMode,
            attemptedMode: freshPlan.mode,
            deliveryPhase: second.deliveryPhase,
            compensationOperationId: compOpId,
            fallbackReason: `turn_race_compensated:${plan.mode}->${freshPlan.mode}`,
          };
        }
        return {
          status:
            second.outcome === 'outcome_unknown'
              ? 'outcome_unknown'
              : second.outcome === 'target_unavailable'
                ? 'target_unavailable'
                : 'failed',
          requestedMode: handler.deliveryMode,
          attemptedMode: freshPlan.mode,
          deliveryPhase: second.deliveryPhase,
          compensationOperationId: compOpId,
          ...(second.errorCode ? { errorCode: second.errorCode } : {}),
          ...(second.errorMessage ? { errorMessage: second.errorMessage } : {}),
        };
      }
    }

    return {
      status: 'failed',
      requestedMode: handler.deliveryMode,
      attemptedMode: plan.mode,
      deliveryPhase: 'rejected',
      ...(first.errorCode ? { errorCode: first.errorCode } : {}),
      ...(first.errorMessage ? { errorMessage: first.errorMessage } : {}),
    };
  }

  private async createAndSendOnce(params: {
    handler: ConversationEventHandlerSpec;
    operationId: string;
    text: string;
    ruleName?: string;
  }): Promise<{
    outcome: 'delivered' | 'target_unavailable' | 'failed' | 'outcome_unknown';
    deliveryPhase: 'accepted' | 'confirmed' | 'rejected' | 'outcome_unknown';
    createdThreadId?: string;
    errorCode?: string;
    errorMessage?: string;
  }> {
    const { handler, operationId, text, ruleName } = params;
    const targetHostId = this.resolveTargetHostId(handler.hostId);
    const isLocal = targetHostId === this.deps.selfHostId;
    const newTitle =
      handler.threadTitleHint?.trim() || (ruleName ? `[事件] ${ruleName}` : '[事件] 事件订阅处理');

    try {
      if (isLocal) {
        if (handler.agent === 'codex') {
          const created = (await this.deps.codexSession.createThread(
            handler.projectIdHint ?? null,
            `${operationId}-create`,
          )) as unknown as Record<string, unknown>;
          const threadObj = created.thread as Record<string, unknown> | undefined;
          const createdThreadId =
            (typeof created.threadId === 'string' ? created.threadId : null) ??
            (typeof threadObj?.id === 'string' ? threadObj.id : null);
          if (!createdThreadId) {
            return {
              outcome: 'failed',
              deliveryPhase: 'rejected',
              errorCode: 'CODEX_THREAD_CREATE_FAILED',
              errorMessage: '本机 Codex 新建事件处理会话失败',
            };
          }
          const submitted = (await this.deps.codexSession.submit({
            hostId: this.deps.selfHostId,
            threadId: createdThreadId,
            clientMessageId: operationId,
            text,
            attachmentIds: [],
            mode: 'next-turn',
            permissionMode: 'full-access',
          })) as unknown as {
            state?: string;
            error?: string | null;
          };
          if (submitted?.state === 'uncertain') {
            return {
              outcome: 'outcome_unknown',
              deliveryPhase: 'outcome_unknown',
              createdThreadId,
              errorCode: 'CODEX_SEND_OUTCOME_UNKNOWN',
              errorMessage: submitted.error ?? 'Codex 新建会话投递结果未知',
            };
          }
          if (submitted?.state === 'failed') {
            return {
              outcome: 'failed',
              deliveryPhase: 'rejected',
              createdThreadId,
              errorCode: 'CODEX_SEND_FAILED',
              errorMessage: submitted.error ?? 'Codex 新建会话投递失败',
            };
          }
          return {
            outcome: 'delivered',
            deliveryPhase: 'confirmed',
            createdThreadId,
          };
        }

        if (handler.agent === 'antigravity') {
          const agy = this.deps.getAntigravity?.();
          if (!agy) {
            return {
              outcome: 'target_unavailable',
              deliveryPhase: 'rejected',
              errorCode: 'ANTIGRAVITY_NOT_CONFIGURED',
              errorMessage: '本机未配置 Antigravity Sidecar',
            };
          }
          const accepted = acceptAntigravityCommand(agy.binding, {
            operationId,
            action: 'create',
            targetKey: machineRuntimeTargetKey(agy.target),
            title: newTitle,
            ...(handler.projectIdHint ? { projectId: handler.projectIdHint } : {}),
            text,
            asUser: true,
          }) as unknown as { state?: string; conversationId?: string };
          const stateStr = accepted?.state ?? 'accepted';
          const createdThreadId =
            typeof accepted?.conversationId === 'string' && accepted.conversationId
              ? accepted.conversationId
              : undefined;
          if (stateStr === 'failed' || stateStr === 'cancelled') {
            return {
              outcome: 'failed',
              deliveryPhase: 'rejected',
              ...(createdThreadId ? { createdThreadId } : {}),
              errorCode: 'ANTIGRAVITY_CREATE_FAILED',
              errorMessage: '本机 Antigravity 新建事件处理会话失败',
            };
          }
          return {
            outcome: 'delivered',
            deliveryPhase: stateStr === 'accepted' ? 'accepted' : 'confirmed',
            ...(createdThreadId ? { createdThreadId } : {}),
          };
        }

        // Local EasyWork (loopback only)
        const registry = this.registryFactory();
        const ewPeer = findLocalLoopbackEasyWorkPeer(registry);
        if (!ewPeer) {
          return {
            outcome: 'target_unavailable',
            deliveryPhase: 'rejected',
            errorCode: 'LOCAL_EASYWORK_NOT_PAIRED',
            errorMessage: '本机未配对本地回环 EasyWork',
          };
        }
        const created = (await createEasyWorkThread(registry, ewPeer.id, {
          ...(handler.projectIdHint ? { projectId: handler.projectIdHint } : {}),
          text,
          operationId,
          permissionMode: 'allow_all',
        })) as unknown as { threadId?: string };
        return {
          outcome: 'delivered',
          deliveryPhase: 'confirmed',
          ...(typeof created.threadId === 'string' && created.threadId
            ? { createdThreadId: created.threadId }
            : {}),
        };
      }

      // Remote create-and-send
      const registry = this.registryFactory();
      if (handler.agent === 'easywork') {
        const ewPeer = resolveRemoteEasyWorkPeer(registry, targetHostId);
        if (!ewPeer) {
          return {
            outcome: 'target_unavailable',
            deliveryPhase: 'rejected',
            errorCode: 'PEER_NOT_AUTHORIZED',
            errorMessage: `未找到已授权的 EasyWork 目标节点 (${targetHostId})`,
          };
        }
        const created = (await createEasyWorkThread(registry, ewPeer.id, {
          ...(handler.projectIdHint ? { projectId: handler.projectIdHint } : {}),
          text,
          operationId,
          permissionMode: 'allow_all',
        })) as unknown as { threadId?: string };
        return {
          outcome: 'delivered',
          deliveryPhase: 'confirmed',
          ...(typeof created.threadId === 'string' && created.threadId
            ? { createdThreadId: created.threadId }
            : {}),
        };
      }

      const peer = registry
        .listPeers()
        .find(
          (p) =>
            p.agentId === 'codex' &&
            p.target.hostId === targetHostId &&
            p.authorizationStatus === 'authorized',
        );
      if (!peer) {
        return {
          outcome: 'target_unavailable',
          deliveryPhase: 'rejected',
          errorCode: 'PEER_NOT_AUTHORIZED',
          errorMessage: `目标主机未配对或未授权 (${targetHostId})`,
        };
      }

      if (handler.agent === 'codex') {
        const res = await createPeerCodexThread(registry, peer.id, {
          ...(handler.projectIdHint !== undefined ? { projectId: handler.projectIdHint } : {}),
          text,
          operationId,
          permissionMode: 'full-access',
        });
        const resultObj = res.result as {
          threadId?: string;
          thread?: { id?: string };
          error?: string;
        };
        const createdThreadId =
          (typeof resultObj?.threadId === 'string' ? resultObj.threadId : undefined) ??
          (typeof resultObj?.thread?.id === 'string' ? resultObj.thread.id : undefined);
        if (res.deliveryConfirmed) {
          return {
            outcome: 'delivered',
            deliveryPhase: 'confirmed',
            ...(createdThreadId ? { createdThreadId } : {}),
          };
        }
        if (res.deliveryStatus === 'pending' || res.deliveryStatus === 'outcome-unknown') {
          return {
            outcome: 'outcome_unknown',
            deliveryPhase: 'outcome_unknown',
            ...(createdThreadId ? { createdThreadId } : {}),
            errorCode: 'CODEX_CREATE_OUTCOME_UNKNOWN',
            errorMessage: resultObj?.error || '远端 Codex 新建会话结果未知',
          };
        }
        return {
          outcome: 'failed',
          deliveryPhase: 'rejected',
          ...(createdThreadId ? { createdThreadId } : {}),
          errorCode: 'CODEX_CREATE_FAILED',
          errorMessage: resultObj?.error || '远端 Codex 新建会话失败',
        };
      }

      // Remote Antigravity create
      const res = await sendPeerAntigravityMessage(registry, peer.id, {
        action: 'create',
        title: newTitle,
        ...(handler.projectIdHint ? { projectId: handler.projectIdHint } : {}),
        text,
        operationId,
        asUser: true,
      });
      const recState = String((res.receipt as { state?: string } | undefined)?.state ?? '');
      const createdThreadId =
        typeof res.conversationId === 'string' && res.conversationId
          ? res.conversationId
          : undefined;
      if (
        recState === 'accepted' ||
        recState === 'queued' ||
        recState === 'submitting' ||
        recState === 'running' ||
        recState === 'completed'
      ) {
        return {
          outcome: 'delivered',
          deliveryPhase: recState === 'accepted' ? 'accepted' : 'confirmed',
          ...(createdThreadId ? { createdThreadId } : {}),
        };
      }
      if (recState === 'failed' || recState === 'cancelled') {
        return {
          outcome: 'failed',
          deliveryPhase: 'rejected',
          ...(createdThreadId ? { createdThreadId } : {}),
          errorCode: 'ANTIGRAVITY_CREATE_FAILED',
          errorMessage: '远端 Antigravity 新建会话失败',
        };
      }
      return {
        outcome: 'outcome_unknown',
        deliveryPhase: 'outcome_unknown',
        ...(createdThreadId ? { createdThreadId } : {}),
        errorCode: 'ANTIGRAVITY_OUTCOME_UNKNOWN',
        errorMessage: '远端 Antigravity 新建会话结果未知',
      };
    } catch (err) {
      const errObj = err as { code?: string; message?: string };
      if (isConfirmedNetworkUncertainty(err)) {
        return {
          outcome: 'outcome_unknown',
          deliveryPhase: 'outcome_unknown',
          errorCode: errObj.code ?? 'OPERATION_OUTCOME_UNKNOWN',
          errorMessage: errObj.message ?? String(err),
        };
      }
      return {
        outcome: 'failed',
        deliveryPhase: 'rejected',
        errorCode: errObj.code ?? 'CREATE_DISPATCH_ERROR',
        errorMessage: errObj.message ?? String(err),
      };
    }
  }

  private async sendOnce(params: {
    handler: ConversationEventHandlerSpec;
    operationId: string;
    text: string;
    mode: 'steer' | 'queue' | 'next-turn';
    expectedTurnId?: string;
  }): Promise<{
    outcome: 'delivered' | 'target_unavailable' | 'failed' | 'outcome_unknown';
    deliveryPhase: 'accepted' | 'confirmed' | 'rejected' | 'outcome_unknown';
    preAcceptTurnRace?: boolean;
    errorCode?: string;
    errorMessage?: string;
  }> {
    const { handler, operationId, text, mode, expectedTurnId } = params;
    const targetHostId = this.resolveTargetHostId(handler.hostId);
    const isLocal = targetHostId === this.deps.selfHostId;

    try {
      if (isLocal) {
        if (handler.agent === 'codex') {
          const submitted = (await this.deps.codexSession.submit({
            hostId: this.deps.selfHostId,
            threadId: handler.threadId,
            clientMessageId: operationId,
            text,
            attachmentIds: [],
            mode,
            ...(mode === 'steer' && expectedTurnId ? { expectedTurnId } : {}),
            ...(mode !== 'steer' ? { permissionMode: 'full-access' } : {}),
          })) as unknown as {
            state?: string;
            submissionState?: string;
            error?: string | null;
          };
          if (submitted?.state === 'failed' && submitted?.submissionState === 'not-submitted') {
            const errMsg = submitted.error ?? 'Codex 未受理该提交';
            return {
              outcome: 'failed',
              deliveryPhase: 'rejected',
              preAcceptTurnRace: errMsg.includes('当前任务已变化'),
              errorCode: 'CODEX_SEND_NOT_SUBMITTED',
              errorMessage: errMsg,
            };
          }
          if (submitted?.state === 'uncertain') {
            return {
              outcome: 'outcome_unknown',
              deliveryPhase: 'outcome_unknown',
              errorCode: 'CODEX_SEND_OUTCOME_UNKNOWN',
              errorMessage: submitted.error ?? 'Codex 投递结果未知',
            };
          }
          if (submitted?.state === 'failed') {
            return {
              outcome: 'failed',
              deliveryPhase: 'rejected',
              errorCode: 'CODEX_SEND_FAILED',
              errorMessage: submitted.error ?? 'Codex 投递失败',
            };
          }
          return { outcome: 'delivered', deliveryPhase: 'confirmed' };
        }

        if (handler.agent === 'antigravity') {
          const agy = this.deps.getAntigravity?.();
          if (!agy) {
            return {
              outcome: 'target_unavailable',
              deliveryPhase: 'rejected',
              errorCode: 'ANTIGRAVITY_NOT_CONFIGURED',
              errorMessage: '本机未配置 Antigravity Sidecar',
            };
          }
          const accepted = acceptAntigravityCommand(agy.binding, {
            operationId,
            action: 'send',
            targetKey: machineRuntimeTargetKey(agy.target),
            conversationId: handler.threadId.toLowerCase(),
            text,
            asUser: true,
            ...(mode === 'steer'
              ? {
                  mode: 'steer',
                  ...(expectedTurnId ? { expectedTurnId } : {}),
                }
              : mode === 'queue'
                ? { mode: 'queue' }
                : {}),
          });
          const stateStr = (accepted as unknown as { state?: string })?.state ?? 'accepted';
          if (stateStr === 'failed' || stateStr === 'cancelled') {
            return {
              outcome: 'failed',
              deliveryPhase: 'rejected',
              errorCode: 'ANTIGRAVITY_DELIVERY_FAILED',
              errorMessage: 'Antigravity 拒绝投递',
            };
          }
          return {
            outcome: 'delivered',
            deliveryPhase: stateStr === 'accepted' ? 'accepted' : 'confirmed',
          };
        }

        // Local EasyWork (loopback only)
        const registry = this.registryFactory();
        const ewPeer = findLocalLoopbackEasyWorkPeer(registry);
        if (!ewPeer) {
          return {
            outcome: 'target_unavailable',
            deliveryPhase: 'rejected',
            errorCode: 'LOCAL_EASYWORK_NOT_PAIRED',
            errorMessage: '本机未配对本地回环 EasyWork',
          };
        }
        return await this.sendEasyWorkPeerOnce(registry, ewPeer.id, {
          threadId: handler.threadId,
          operationId,
          text,
          mode,
          ...(expectedTurnId ? { expectedTurnId } : {}),
        });
      }

      // Remote target dispatch via UnifiedPeerRegistry
      const registry = this.registryFactory();
      if (handler.agent === 'easywork') {
        const ewPeer = resolveRemoteEasyWorkPeer(registry, targetHostId);
        if (!ewPeer) {
          return {
            outcome: 'target_unavailable',
            deliveryPhase: 'rejected',
            errorCode: 'PEER_NOT_AUTHORIZED',
            errorMessage: `未找到已授权的 EasyWork 目标节点 (${targetHostId})`,
          };
        }
        return await this.sendEasyWorkPeerOnce(registry, ewPeer.id, {
          threadId: handler.threadId,
          operationId,
          text,
          mode,
          ...(expectedTurnId ? { expectedTurnId } : {}),
        });
      }

      const peer = registry
        .listPeers()
        .find(
          (p) =>
            p.agentId === 'codex' &&
            p.target.hostId === targetHostId &&
            p.authorizationStatus === 'authorized',
        );
      if (!peer) {
        return {
          outcome: 'target_unavailable',
          deliveryPhase: 'rejected',
          errorCode: 'PEER_NOT_AUTHORIZED',
          errorMessage: `目标主机未配对或未授权 (${targetHostId})`,
        };
      }

      if (handler.agent === 'codex') {
        const res = await sendPeerCodexMessage(registry, peer.id, {
          threadId: handler.threadId,
          text,
          operationId,
          mode,
          ...(mode === 'steer' && expectedTurnId ? { expectedTurnId } : {}),
          ...(mode !== 'steer' ? { permissionMode: 'full-access' } : {}),
        });
        if (res.deliveryConfirmed) {
          return { outcome: 'delivered', deliveryPhase: 'confirmed' };
        }
        const rawErr = String((res.result as { error?: string } | undefined)?.error ?? '');
        const subState = String(
          (res.result as { submissionState?: string } | undefined)?.submissionState ?? '',
        );
        const rawState = String((res.result as { state?: string } | undefined)?.state ?? '');
        if (res.deliveryStatus === 'failed' && subState === 'not-submitted') {
          return {
            outcome: 'failed',
            deliveryPhase: 'rejected',
            preAcceptTurnRace: rawErr.includes('当前任务已变化'),
            errorCode: 'CODEX_SEND_NOT_SUBMITTED',
            errorMessage: rawErr || '远端 Codex 未受理提交',
          };
        }
        if (
          res.deliveryStatus === 'uncertain' ||
          res.deliveryStatus === 'pending' ||
          rawState === 'pending' ||
          rawState === 'submitting'
        ) {
          return {
            outcome: 'outcome_unknown',
            deliveryPhase: 'outcome_unknown',
            errorCode: 'CODEX_SEND_OUTCOME_UNKNOWN',
            errorMessage: rawErr || '远端 Codex 投递结果未知或确认超时',
          };
        }
        return {
          outcome: 'failed',
          deliveryPhase: 'rejected',
          errorCode: 'CODEX_SEND_FAILED',
          errorMessage: rawErr || '远端 Codex 投递失败',
        };
      }

      // Remote Antigravity
      const res = await sendPeerAntigravityMessage(registry, peer.id, {
        action: 'send',
        conversationId: handler.threadId.toLowerCase(),
        text,
        operationId,
        mode,
        ...(mode === 'steer' && expectedTurnId ? { expectedTurnId } : {}),
        ...(mode !== 'steer' ? { asUser: true } : {}),
      });
      const recState = String((res.receipt as { state?: string } | undefined)?.state ?? '');
      if (
        recState === 'accepted' ||
        recState === 'queued' ||
        recState === 'submitting' ||
        recState === 'running' ||
        recState === 'completed'
      ) {
        return {
          outcome: 'delivered',
          deliveryPhase: recState === 'accepted' ? 'accepted' : 'confirmed',
        };
      }
      if (recState === 'failed' || recState === 'cancelled') {
        return {
          outcome: 'failed',
          deliveryPhase: 'rejected',
          errorCode: 'ANTIGRAVITY_DELIVERY_FAILED',
          errorMessage: '远端 Antigravity 投递失败',
        };
      }
      return {
        outcome: 'outcome_unknown',
        deliveryPhase: 'outcome_unknown',
        errorCode: 'ANTIGRAVITY_OUTCOME_UNKNOWN',
        errorMessage: '远端 Antigravity 投递结果未知',
      };
    } catch (err) {
      const errObj = err as {
        code?: string;
        message?: string;
        statusCode?: number;
        status?: number;
      };
      if (handler.agent === 'codex' && isCodexTargetUnavailableError(err)) {
        return {
          outcome: 'target_unavailable',
          deliveryPhase: 'rejected',
          errorCode: errObj.code ?? 'TARGET_UNAVAILABLE',
          errorMessage: errObj.message ?? String(err),
        };
      }
      if (handler.agent === 'codex' && isCodexPreAcceptTurnRace(err)) {
        return {
          outcome: 'failed',
          deliveryPhase: 'rejected',
          preAcceptTurnRace: true,
          errorCode: errObj.code ?? 'TURN_RACE_409',
          errorMessage: errObj.message ?? String(err),
        };
      }
      if (handler.agent === 'antigravity' && isAntigravityPreAcceptTurnRace(err)) {
        return {
          outcome: 'failed',
          deliveryPhase: 'rejected',
          preAcceptTurnRace: true,
          errorCode: errObj.code ?? 'TURN_RACE_409',
          errorMessage: errObj.message ?? String(err),
        };
      }
      if (isConfirmedNetworkUncertainty(err)) {
        return {
          outcome: 'outcome_unknown',
          deliveryPhase: 'outcome_unknown',
          errorCode: errObj.code ?? 'OPERATION_OUTCOME_UNKNOWN',
          errorMessage: errObj.message ?? String(err),
        };
      }
      return {
        outcome: 'failed',
        deliveryPhase: 'rejected',
        errorCode: errObj.code ?? 'DISPATCH_ERROR',
        errorMessage: errObj.message ?? String(err),
      };
    }
  }

  private async sendEasyWorkPeerOnce(
    registry: UnifiedPeerRegistry,
    peerId: string,
    params: {
      threadId: string;
      operationId: string;
      text: string;
      mode: 'steer' | 'queue' | 'next-turn';
      expectedTurnId?: string;
    },
  ): Promise<{
    outcome: 'delivered' | 'target_unavailable' | 'failed' | 'outcome_unknown';
    deliveryPhase: 'accepted' | 'confirmed' | 'rejected' | 'outcome_unknown';
    preAcceptTurnRace?: boolean;
    errorCode?: string;
    errorMessage?: string;
  }> {
    try {
      const res = await sendEasyWorkMessage(registry, peerId, {
        threadId: params.threadId,
        text: params.text,
        operationId: params.operationId,
        mode: params.mode,
        ...(params.mode === 'steer' && params.expectedTurnId
          ? { expectedTurnId: params.expectedTurnId }
          : {}),
        ...(params.mode !== 'steer' ? { permissionMode: 'allow_all' } : {}),
      });
      if (res.deliveryConfirmed) {
        return { outcome: 'delivered', deliveryPhase: 'confirmed' };
      }
      const raw = res.result as
        { steered?: boolean; rejected?: boolean; error?: string } | undefined;
      if (res.deliveryStatus === 'failed' && raw?.steered === false && raw?.rejected === true) {
        return {
          outcome: 'failed',
          deliveryPhase: 'rejected',
          preAcceptTurnRace: true,
          errorCode: 'EASYWORK_STEER_REJECTED',
          errorMessage: raw.error ?? 'EasyWork 当前轮次已变化',
        };
      }
      if (res.deliveryStatus === 'uncertain') {
        return {
          outcome: 'outcome_unknown',
          deliveryPhase: 'outcome_unknown',
          errorCode: 'EASYWORK_OUTCOME_UNKNOWN',
          errorMessage: 'EasyWork 投递结果未知',
        };
      }
      return {
        outcome: 'failed',
        deliveryPhase: 'rejected',
        errorCode: 'EASYWORK_SEND_FAILED',
        errorMessage: raw?.error ?? 'EasyWork 投递失败',
      };
    } catch (err) {
      if (isConfirmedNetworkUncertainty(err)) {
        return {
          outcome: 'outcome_unknown',
          deliveryPhase: 'outcome_unknown',
          errorCode: (err as { code?: string })?.code ?? 'OPERATION_OUTCOME_UNKNOWN',
          errorMessage: err instanceof Error ? err.message : String(err),
        };
      }
      return {
        outcome: 'failed',
        deliveryPhase: 'rejected',
        errorCode: (err as { code?: string })?.code ?? 'EASYWORK_SEND_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
