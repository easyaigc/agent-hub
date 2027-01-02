import {
  approvalCapability,
  approvalOwner,
  decisionStatus,
  inspectThreadApprovals,
  projected,
  submitDecision,
  currentItems,
} from './approvals.js';
import { approval as projectWaitingApproval } from './interaction.js';
import type { AttentionEventHub, ReconcileAttentionItemInput } from '../attention-hub.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { NotificationPublisher } from '@codex-manage/notification-runtime';
import {
  machineRuntimeTargetKey,
  parseReadPosition,
  UPLOAD_CAPABILITY,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  accept,
  acceptChatAction,
  acceptThreadCreation,
  ANTIGRAVITY_ATTACHMENT_READ_CAPABILITY,
  ANTIGRAVITY_ATTACHMENT_SMOOTH_READ_CAPABILITY,
  ANTIGRAVITY_ATTACHMENTS_REFERENCE_CAPABILITY,
  ANTIGRAVITY_CAPABILITY,
  ANTIGRAVITY_HISTORY_CAPABILITY,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_PROJECTS_CAPABILITY,
  ANTIGRAVITY_QUEUE_CAPABILITY,
  ANTIGRAVITY_STEER_CAPABILITY,
  ANTIGRAVITY_STOP_CAPABILITY,
  ANTIGRAVITY_STRICT_WRITE_CAPABILITY,
  ANTIGRAVITY_V2_CAPABILITY,
  antigravityChatActionNames,
  BridgeError,
  buildAntigravitySidebar,
  cancelQueuedCommand,
  chatActionRecords,
  commands,
  findConversationMessageById,
  friendlyFailure,
  isAntigravityHookConfigured,
  localBinding,
  observation,
  operationPath,
  promoteQueuedCommand,
  putObject,
  readChatActionReceipt,
  readConversationHistory,
  readConversationsSnapshot,
  readObject,
  readSubagentConversationHistory,
  readThreadCreationResult,
  receipt,
  requestStop,
  sidecarReady,
  readHeartbeat,
  supportsSidecarHandler,
  threadCreations,
  transcriptSignature,
  uuid,
  type AntigravityChatActionName,
  type AntigravityDeliveryMode,
} from './bridge.js';
import { AntigravityAttachments, formatAttachmentReferenceBlock } from './attachments.js';
import { AntigravityMediaReads } from './media-reads.js';
import { AntigravityReadStateStore } from './read-state.js';
import { resolveSmoothFfmpegPath } from '../smooth-video.js';

export function deriveAntigravityTarget(filename: string, parent: RuntimeTarget): RuntimeTarget {
  const binding = localBinding(filename);
  const hash = (...values: string[]) =>
    createHash('sha256').update(JSON.stringify(values)).digest('hex');
  return {
    agentId: 'antigravity',
    hostId: parent.hostId,
    workspaceId: binding.workspace ? hash(binding.workspace) : hash('machine-v2', parent.hostId),
    runtimeId: binding.conversationId
      ? hash(parent.runtimeId, binding.conversationId)
      : hash(parent.runtimeId, 'machine-v2'),
  };
}

export function antigravityDesktop(
  filename: string,
  parent: RuntimeTarget,
  notifications: NotificationPublisher,
  options: {
    attentionHub?: AttentionEventHub;
    needsAttentionObservation?: () => boolean;
  } = {},
) {
  const binding = localBinding(filename);
  const hash = (...values: string[]) =>
    createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const target: RuntimeTarget = {
    agentId: 'antigravity',
    hostId: parent.hostId,
    workspaceId: binding.workspace ? hash(binding.workspace) : hash('machine-v2', parent.hostId),
    runtimeId: binding.conversationId
      ? hash(parent.runtimeId, binding.conversationId)
      : hash(parent.runtimeId, 'machine-v2'),
  };

  const notifiedOperations = new Set<string>();
  const attentionConsumedOperations = new Set<string>();
  let wasObservingAttention = false;

  const seedCompletedAttentionBaseline = () => {
    for (const command of commands(binding, { excludeIds: attentionConsumedOperations })) {
      const current = receipt(binding, command);
      if (current.completion) {
        attentionConsumedOperations.add(command.operationId);
      }
    }
  };

  // Seed pre-existing completed operations so subscribing never replays historical completions.
  for (const command of commands(binding)) {
    const current = receipt(binding, command);
    if (!current.completion) continue;
    attentionConsumedOperations.add(command.operationId);
    const file = join(operationPath(binding, command.operationId), 'notification.json');
    if (!readObject(file)) {
      putObject(file, { baselineSkipped: true });
    }
    notifiedOperations.add(command.operationId);
  }

  function syncAttentionNow() {
    const hub = options.attentionHub;
    if (!hub) return;
    const owner = approvalOwner(binding);
    const readyNow = sidecarReady(binding);
    hub.setAgentState('antigravity', readyNow ? 'live' : 'unavailable');
    if (!readyNow) return;

    const convSnap = readConversationsSnapshot(binding);
    const projectById = new Map((convSnap.projects ?? []).map((p) => [p.id, p.name]));
    const convById = new Map(convSnap.conversations.map((c) => [c.id, c]));

    const activeItems: ReconcileAttentionItemInput[] = [];
    const staleThreadIds = new Set<string>();

    // Determine whether each active conversation's CURRENT turn was triggered by the event engine:
    // 1. Check ONLY currently active (uncompleted) bridge commands (zero stale carry-over to future manual turns!).
    // 2. For conversations with active waiting items where no active bridge command matched (e.g. steered turn),
    //    verify the latest user message in transcript history so subsequent desktop-UI manual turns reset cleanly.
    const eventEngineActiveConvs = new Set<string>();
    for (const cmd of commands(binding, { excludeIds: attentionConsumedOperations })) {
      const rec = receipt(binding, cmd);
      if (rec.completion) continue;
      const cid = (
        rec.conversationId ??
        cmd.conversationId ??
        binding.conversationId ??
        ''
      ).toLowerCase();
      if (!cid) continue;
      if (typeof cmd.text === 'string' && cmd.text.includes('origin=agent-hub-event-engine')) {
        eventEngineActiveConvs.add(cid);
      }
    }

    // Only reconcile as authoritative when BOTH approval owner AND conversations catalog are present.
    // A missing/unsynced catalog (updatedAt === 0) must freeze existing active items instead of
    // emitting false `resolved` events.
    if (owner && convSnap.updatedAt > 0) {
      for (const conv of convSnap.conversations) {
        if (conv.archived === true) continue;
        if (conv.runState !== 'RUN_STATE_RUNNING') continue;
        const inspected = inspectThreadApprovals(binding, conv.id);
        if (!inspected.authoritative) {
          staleThreadIds.add(conv.id);
          continue;
        }
        if (inspected.items.length === 0) continue;
        const projectId = conv.projectId ?? null;
        const projectName = projectId ? projectById.get(projectId) : undefined;
        const threadTitle = conv.title?.trim() || conv.summary?.trim() || conv.id;
        let triggeredByEventEngine = eventEngineActiveConvs.has(conv.id.toLowerCase());
        if (!triggeredByEventEngine) {
          try {
            const hist = readConversationHistory(binding, conv.id, undefined, 6);
            const lastUser = [...hist.messages].reverse().find((m) => m.role === 'user');
            if (lastUser?.text?.includes('origin=agent-hub-event-engine')) {
              triggeredByEventEngine = true;
            }
          } catch {
            /* best-effort transcript check */
          }
        }
        for (const waiting of inspected.items) {
          const proj = projectWaitingApproval(waiting, target);
          const itemType = proj.kind === 'question' ? 'question' : 'approval';
          activeItems.push({
            type: itemType,
            source: {
              agent: 'antigravity',
              projectId,
              ...(projectName ? { projectName } : {}),
              threadId: conv.id,
              threadTitle,
              turnId: proj.runId,
              requestId: proj.id,
              ...(triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
            },
            payload: {
              title: proj.title,
              ...(proj.detail ? { detail: proj.detail } : {}),
              summary:
                itemType === 'question'
                  ? proj.questions?.[0]?.question || proj.title
                  : proj.detail?.split('\n')[0] || proj.title,
              ...(proj.decisions?.length ? { decisions: [...proj.decisions] } : {}),
              ...(proj.questions?.length ? { questions: proj.questions } : {}),
            },
          });
        }
      }
      hub.reconcileAgentSnapshot('antigravity', activeItems, {
        authoritative: true,
        staleThreadIds,
      });
    }

    // Independent lifecycle completion tracking (never touches mobile push notification.json)
    for (const command of commands(binding, { excludeIds: attentionConsumedOperations })) {
      const current = receipt(binding, command);
      if (!current.completion) continue;
      const completed = current.completion;
      if (
        completed.outcome === 'failed' &&
        !completed.error &&
        Date.now() - Date.parse(completed.finishedAt) < 3500
      ) {
        continue;
      }
      attentionConsumedOperations.add(command.operationId);
      const convId = current.conversationId ?? binding.conversationId ?? '';
      if (!convId) continue;
      const conv = convById.get(convId);
      const projectId = conv?.projectId ?? null;
      const projectName = projectId ? projectById.get(projectId) : undefined;
      const threadTitle = conv?.title?.trim() || conv?.summary?.trim() || convId;
      const triggeredByEventEngine =
        typeof command.text === 'string' && command.text.includes('origin=agent-hub-event-engine');
      const eventType =
        completed.outcome === 'failed'
          ? 'failed'
          : completed.outcome === 'cancelled'
            ? 'interrupted'
            : 'completed';
      const summary =
        completed.outcome === 'failed'
          ? (friendlyFailure(completed.error) ?? 'Antigravity 任务失败，请在电脑端查看详情。')
          : completed.reply;
      hub.emitOneShot({
        category: 'lifecycle',
        type: eventType,
        source: {
          agent: 'antigravity',
          projectId,
          ...(projectName ? { projectName } : {}),
          threadId: convId,
          threadTitle,
          operationId: command.operationId,
          ...(triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
        },
        payload: {
          summary: summary.trim().replace(/\s+/g, ' ').slice(0, 240) || threadTitle,
        },
        occurredAt: completed.finishedAt,
      });
    }
  }

  function publish() {
    const observingNow = Boolean(
      options.attentionHub &&
      (options.attentionHub.hasWaiters() ||
        (options.needsAttentionObservation ? options.needsAttentionObservation() : true)),
    );
    if (observingNow) {
      if (!wasObservingAttention) {
        // Astra P2-12: Seed completions that occurred during idle/no-rule period before emitting new ones
        seedCompletedAttentionBaseline();
        wasObservingAttention = true;
      }
      syncAttentionNow();
    } else {
      wasObservingAttention = false;
    }
    if (!notifications.hasSubscribers) return;
    const convSnap = readConversationsSnapshot(binding);
    const convById = new Map(convSnap.conversations.map((c) => [c.id, c]));
    for (const command of commands(binding, { excludeIds: notifiedOperations })) {
      const current = receipt(binding, command);
      if (!current.completion) continue;
      const completed = current.completion;
      if (completed.outcome === 'cancelled') {
        notifiedOperations.add(command.operationId);
        continue;
      }
      const file = join(operationPath(binding, command.operationId), 'notification.json');
      if (readObject(file)) {
        notifiedOperations.add(command.operationId);
        continue;
      }
      const convId = current.conversationId ?? binding.conversationId ?? 'machine-v2';
      const conv = convById.get(convId);
      const threadTitle = conv?.title?.trim() || conv?.summary?.trim() || 'Antigravity';
      // Let an asynchronous desktop diagnostic arrive before publishing one
      // failure notification. Never issue a second notification on enrichment.
      if (
        completed.outcome === 'failed' &&
        !completed.error &&
        Date.now() - Date.parse(completed.finishedAt) < 3500
      )
        continue;
      const summary =
        completed.outcome === 'failed'
          ? (friendlyFailure(completed.error) ?? 'Antigravity 任务失败，请在电脑端查看详情。')
          : completed.reply;
      const taskSummary = summary.trim().replace(/\s+/g, ' ').slice(0, 120) || threadTitle;
      const id = hash(
        'antigravity-v2',
        machineRuntimeTargetKey(target),
        command.operationId,
        completed.outcome,
      );
      notifications.observe(
        [
          {
            version: 1,
            id,
            target,
            kind: completed.outcome,
            occurredAt: completed.finishedAt,
            runId: 'antigravity-' + command.operationId,
            operationId: command.operationId,
            threadTitle,
            taskSummary,
          },
        ],
        convId,
        [],
        true,
      );
      putObject(file, { id });
      notifiedOperations.add(command.operationId);
    }
  }

  let lastPublishError = false;
  const timer = setInterval(() => {
    try {
      publish();
      lastPublishError = false;
    } catch {
      lastPublishError = true;
    }
  }, 1500);
  timer.unref();

  const currentCapabilities = () => {
    const hookReady = isAntigravityHookConfigured(binding);
    const live = readHeartbeat(binding);
    return [
      ANTIGRAVITY_CAPABILITY,
      ...(binding.mode === 'machine-v2'
        ? [
            ANTIGRAVITY_V2_CAPABILITY,
            ANTIGRAVITY_PROJECTS_CAPABILITY,
            ANTIGRAVITY_STRICT_WRITE_CAPABILITY,
            ANTIGRAVITY_ATTACHMENTS_REFERENCE_CAPABILITY,
            ANTIGRAVITY_QUEUE_CAPABILITY,
            ...(approvalOwner(binding) ? [approvalCapability] : []),
            ...(live?.effortModels?.length ? ['antigravity:effort:v1'] : []),
            ...(hookReady ? [ANTIGRAVITY_STEER_CAPABILITY, ANTIGRAVITY_STOP_CAPABILITY] : []),
            ...(supportsSidecarHandler(live, 'thread-creations')
              ? ['threads:create', 'threads:create:projectless']
              : []),
            ...(supportsSidecarHandler(live, 'chat-actions')
              ? ['threads:manage', 'threads:rename']
              : []),
            'threads:read-state',
            'generation-settings',
          ]
        : []),
      ...(process.env.HOST_AGENT_ATTACHMENT_RANGE_READ !== '0'
        ? [
            ANTIGRAVITY_ATTACHMENT_READ_CAPABILITY,
            ...(resolveSmoothFfmpegPath() !== null
              ? [ANTIGRAVITY_ATTACHMENT_SMOOTH_READ_CAPABILITY]
              : []),
          ]
        : []),
      ANTIGRAVITY_HISTORY_CAPABILITY,
      'subagents:history',
      'files:upload',
      UPLOAD_CAPABILITY,
      'voice:target-bound:v1',
      'notifications',
    ];
  };
  const targetKey = machineRuntimeTargetKey(target);
  const attachments = new AntigravityAttachments(parent.hostId, targetKey, binding);
  const mediaReads = new AntigravityMediaReads(attachments, binding.directory);
  const readStateStore = new AntigravityReadStateStore(binding, targetKey);

  const verifyOptionalTarget = (rawTarget: unknown) => {
    if (
      !rawTarget ||
      typeof rawTarget !== 'object' ||
      Array.isArray(rawTarget) ||
      Object.keys(rawTarget as Record<string, unknown>).some(
        (key) => !['agentId', 'hostId', 'workspaceId', 'runtimeId'].includes(key),
      ) ||
      machineRuntimeTargetKey(rawTarget as RuntimeTarget) !== machineRuntimeTargetKey(target)
    ) {
      throw new BridgeError(409, 'Antigravity conversation binding changed');
    }
  };

  return {
    mode: binding.mode,
    target,
    binding,
    attachments,
    mediaReads,
    ready: () => sidecarReady(binding),
    syncAttentionNow,
    readModels: () => {
      const ready = sidecarReady(binding);
      const effortModels =
        binding.mode === 'machine-v2' ? (readHeartbeat(binding)?.effortModels ?? []) : [];
      return {
        ready,
        mode: binding.mode,
        models: [...ANTIGRAVITY_MODELS],
        effortModels,
      };
    },
    get capabilities() {
      return currentCapabilities();
    },
    close: () => {
      clearInterval(timer);
      void mediaReads.close();
    },
    async respond(
      request: IncomingMessage,
      url: URL,
      body: (request: IncomingMessage, limit: number) => Promise<Buffer>,
      signal?: AbortSignal,
    ) {
      if (url.pathname === '/v1/antigravity/approvals') {
        if (binding.mode !== 'machine-v2')
          throw new BridgeError(404, 'Antigravity approval unavailable');
        const query = url.searchParams;
        const allowed =
          request.method === 'GET' ? ['hostId', 'target', 'threadId', 'operationId'] : ['hostId'];
        if (
          query.get('hostId') !== parent.hostId ||
          [...query.keys()].some((k) => !allowed.includes(k) || query.getAll(k).length !== 1)
        )
          throw new BridgeError(400, 'Invalid approval target');
        try {
          if (request.method === 'GET') {
            const threadId = query.get('threadId'),
              op = query.get('operationId');
            if (!uuid(threadId) || !uuid(op))
              throw new BridgeError(400, 'Invalid approval identity');
            verifyOptionalTarget(JSON.parse(query.get('target') ?? 'null'));
            return decisionStatus(binding, target, threadId, op);
          }
          if (request.method !== 'POST') throw new BridgeError(405, 'Unsupported approval method');
          return await submitDecision(
            binding,
            target,
            JSON.parse((await body(request, 16384)).toString('utf8')),
            verifyOptionalTarget,
          );
        } catch (error) {
          if (error instanceof SyntaxError) throw new BridgeError(400, 'Invalid approval JSON');
          throw error;
        }
      }
      if (url.pathname === '/v1/antigravity/stop') {
        if (request.method !== 'POST') {
          throw new BridgeError(405, 'Unsupported Antigravity stop method');
        }
        let bodyData: Record<string, unknown>;
        try {
          bodyData = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
            string,
            unknown
          >;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new BridgeError(400, 'Invalid Antigravity stop JSON');
        }
        const allowed = new Set(['hostId', 'target', 'threadId', 'conversationId', 'turnId']);
        const convId =
          typeof bodyData.threadId === 'string'
            ? bodyData.threadId
            : typeof bodyData.conversationId === 'string'
              ? bodyData.conversationId
              : '';
        if (
          !bodyData ||
          Object.keys(bodyData).some((k) => !allowed.has(k)) ||
          bodyData.hostId !== parent.hostId ||
          !uuid(convId) ||
          typeof bodyData.turnId !== 'string' ||
          !bodyData.turnId.trim() ||
          bodyData.turnId.length > 160
        ) {
          throw new BridgeError(400, 'Invalid Antigravity stop request');
        }
        verifyOptionalTarget(bodyData.target);
        return requestStop(binding, convId, bodyData.turnId.trim());
      }

      if (url.pathname === '/v1/antigravity/queue/cancel') {
        if (request.method !== 'POST') {
          throw new BridgeError(405, 'Unsupported Antigravity queue cancel method');
        }
        let bodyData: Record<string, unknown>;
        try {
          bodyData = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
            string,
            unknown
          >;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new BridgeError(400, 'Invalid Antigravity queue cancel JSON');
        }
        const allowed = new Set([
          'hostId',
          'target',
          'threadId',
          'conversationId',
          'clientMessageId',
          'operationId',
        ]);
        const convId =
          typeof bodyData.threadId === 'string'
            ? bodyData.threadId
            : typeof bodyData.conversationId === 'string'
              ? bodyData.conversationId
              : '';
        const opId =
          typeof bodyData.clientMessageId === 'string'
            ? bodyData.clientMessageId.toLowerCase()
            : typeof bodyData.operationId === 'string'
              ? bodyData.operationId.toLowerCase()
              : '';
        if (
          !bodyData ||
          Object.keys(bodyData).some((k) => !allowed.has(k)) ||
          bodyData.hostId !== parent.hostId ||
          !uuid(convId) ||
          !uuid(opId)
        ) {
          throw new BridgeError(400, 'Invalid Antigravity queue cancel request');
        }
        verifyOptionalTarget(bodyData.target);
        return cancelQueuedCommand(binding, convId, opId);
      }

      if (url.pathname === '/v1/antigravity/queue/execute') {
        if (request.method !== 'POST') {
          throw new BridgeError(405, 'Unsupported Antigravity queue execute method');
        }
        let bodyData: Record<string, unknown>;
        try {
          bodyData = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
            string,
            unknown
          >;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new BridgeError(400, 'Invalid Antigravity queue execute JSON');
        }
        const allowed = new Set([
          'hostId',
          'target',
          'threadId',
          'conversationId',
          'clientMessageId',
          'operationId',
          'expectedTurnId',
        ]);
        const convId =
          typeof bodyData.threadId === 'string'
            ? bodyData.threadId
            : typeof bodyData.conversationId === 'string'
              ? bodyData.conversationId
              : '';
        const opId =
          typeof bodyData.clientMessageId === 'string'
            ? bodyData.clientMessageId.toLowerCase()
            : typeof bodyData.operationId === 'string'
              ? bodyData.operationId.toLowerCase()
              : '';
        if (
          !bodyData ||
          Object.keys(bodyData).some((k) => !allowed.has(k)) ||
          bodyData.hostId !== parent.hostId ||
          !uuid(convId) ||
          !uuid(opId) ||
          (bodyData.expectedTurnId !== undefined &&
            (typeof bodyData.expectedTurnId !== 'string' ||
              !bodyData.expectedTurnId.trim() ||
              bodyData.expectedTurnId.length > 160))
        ) {
          throw new BridgeError(400, 'Invalid Antigravity queue execute request');
        }
        verifyOptionalTarget(bodyData.target);
        return promoteQueuedCommand(
          binding,
          convId,
          opId,
          typeof bodyData.expectedTurnId === 'string' ? bodyData.expectedTurnId.trim() : undefined,
        );
      }

      if (url.pathname === '/v1/antigravity/models') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity models method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'target'].includes(key) || url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity models request');
        }
        const rawTargetParam = url.searchParams.get('target');
        if (rawTargetParam !== null) {
          let parsedTarget: unknown;
          try {
            if (rawTargetParam.length > 8192) throw new Error('target-too-large');
            parsedTarget = JSON.parse(rawTargetParam);
          } catch {
            throw new BridgeError(400, 'Invalid Antigravity target');
          }
          verifyOptionalTarget(parsedTarget);
        }
        // Older apps ignore effort on send. Keep their model list separate.
        const effortModels =
          binding.mode === 'machine-v2' ? readHeartbeat(binding)?.effortModels : undefined;
        return {
          models: [...ANTIGRAVITY_MODELS],
          ...(effortModels?.length ? { effortModels } : {}),
        };
      }

      if (url.pathname === '/v1/antigravity/threads') {
        if (request.method === 'GET') {
          if (
            url.searchParams.get('hostId') !== parent.hostId ||
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'id', 'target'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          ) {
            throw new BridgeError(400, 'Invalid Antigravity thread creation status request');
          }
          const rawTargetParam = url.searchParams.get('target');
          if (rawTargetParam !== null) {
            let parsedTarget: unknown;
            try {
              if (rawTargetParam.length > 8192) throw new Error('target-too-large');
              parsedTarget = JSON.parse(rawTargetParam);
            } catch {
              throw new BridgeError(400, 'Invalid Antigravity target');
            }
            verifyOptionalTarget(parsedTarget);
          }
          const opId = url.searchParams.get('id') ?? '';
          const record = threadCreations(binding).find((r) => r.clientOperationId === opId);
          if (!record) throw new BridgeError(404, 'Antigravity thread creation record not found');
          return readThreadCreationResult(binding, opId);
        }
        if (request.method !== 'POST') {
          throw new BridgeError(405, 'Unsupported Antigravity threads method');
        }
        let bodyData: Record<string, unknown>;
        try {
          bodyData = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
            string,
            unknown
          >;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new BridgeError(400, 'Invalid Antigravity thread creation JSON');
        }
        const allowed = new Set(['hostId', 'target', 'projectId', 'clientOperationId']);
        if (
          !bodyData ||
          Object.keys(bodyData).some((k) => !allowed.has(k)) ||
          bodyData.hostId !== parent.hostId ||
          typeof bodyData.clientOperationId !== 'string' ||
          !/^[a-zA-Z0-9_-]{8,100}$/.test(bodyData.clientOperationId) ||
          (bodyData.projectId !== null &&
            bodyData.projectId !== undefined &&
            (typeof bodyData.projectId !== 'string' || !bodyData.projectId.trim()))
        ) {
          throw new BridgeError(400, 'Invalid Antigravity thread creation request');
        }
        if (bodyData.target !== undefined) {
          verifyOptionalTarget(bodyData.target);
        }
        const projectId =
          typeof bodyData.projectId === 'string' && bodyData.projectId.trim()
            ? bodyData.projectId.trim()
            : null;
        let result = acceptThreadCreation(binding, {
          clientOperationId: bodyData.clientOperationId,
          hostId: parent.hostId,
          targetKey,
          projectId,
        });
        const deadline = Date.now() + 6_000;
        while (result.phase === 'submitted' && !signal?.aborted && Date.now() < deadline) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 150);
            t.unref?.();
          });
          result = readThreadCreationResult(binding, bodyData.clientOperationId);
        }
        return result;
      }

      if (url.pathname === '/v1/antigravity/actions') {
        if (request.method === 'GET') {
          if (
            url.searchParams.get('hostId') !== parent.hostId ||
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'threadId', 'id', 'target'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          ) {
            throw new BridgeError(400, 'Invalid Antigravity chat action query');
          }
          const rawTargetParam = url.searchParams.get('target');
          if (rawTargetParam !== null) {
            let parsedTarget: unknown;
            try {
              if (rawTargetParam.length > 8192) throw new Error('target-too-large');
              parsedTarget = JSON.parse(rawTargetParam);
            } catch {
              throw new BridgeError(400, 'Invalid Antigravity target');
            }
            verifyOptionalTarget(parsedTarget);
          }
          const opId = url.searchParams.get('id') ?? '';
          const threadId = url.searchParams.get('threadId') ?? '';
          const rec = chatActionRecords(binding).find(
            (r) => r.clientOperationId === opId && r.threadId === threadId,
          );
          if (!rec) throw new BridgeError(404, 'Antigravity chat action not found');
          return readChatActionReceipt(binding, rec);
        }
        if (request.method !== 'POST') {
          throw new BridgeError(405, 'Unsupported Antigravity actions method');
        }
        let bodyData: Record<string, unknown>;
        try {
          bodyData = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
            string,
            unknown
          >;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new BridgeError(400, 'Invalid Antigravity chat action JSON');
        }
        if (bodyData?.action === 'delete') {
          throw new BridgeError(
            403,
            'Antigravity 默认不开放远程永久删除，请使用归档或在桌面端删除',
          );
        }
        const allowed = new Set([
          'hostId',
          'target',
          'threadId',
          'clientOperationId',
          'action',
          'title',
        ]);
        if (
          !bodyData ||
          Object.keys(bodyData).some((k) => !allowed.has(k)) ||
          bodyData.hostId !== parent.hostId ||
          typeof bodyData.threadId !== 'string' ||
          !uuid(bodyData.threadId) ||
          typeof bodyData.clientOperationId !== 'string' ||
          !/^[a-zA-Z0-9_-]{8,100}$/.test(bodyData.clientOperationId) ||
          typeof bodyData.action !== 'string' ||
          !antigravityChatActionNames.includes(bodyData.action as AntigravityChatActionName)
        ) {
          throw new BridgeError(400, 'Invalid Antigravity chat action request');
        }
        verifyOptionalTarget(bodyData.target);
        let title: string | undefined;
        if (bodyData.action === 'rename') {
          if (
            typeof bodyData.title !== 'string' ||
            !bodyData.title.trim() ||
            bodyData.title.trim().length > 120
          ) {
            throw new BridgeError(400, 'Rename requires a valid title');
          }
          title = bodyData.title.trim();
        } else if (bodyData.title !== undefined && bodyData.title !== null) {
          throw new BridgeError(400, 'title is only allowed for rename');
        }
        let current = acceptChatAction(binding, {
          clientOperationId: bodyData.clientOperationId,
          hostId: parent.hostId,
          target,
          targetKey,
          threadId: bodyData.threadId,
          action: bodyData.action as AntigravityChatActionName,
          ...(title !== undefined ? { title } : {}),
        });
        const deadline = Date.now() + 6_000;
        while (current.phase === 'submitted' && !signal?.aborted && Date.now() < deadline) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 150);
            t.unref?.();
          });
          const rec = chatActionRecords(binding).find(
            (r) => r.clientOperationId === bodyData.clientOperationId,
          );
          if (!rec) break;
          current = readChatActionReceipt(binding, rec);
        }
        return current;
      }

      if (url.pathname === '/v1/antigravity/read') {
        if (request.method !== 'POST') {
          throw new BridgeError(405, 'Unsupported Antigravity read method');
        }
        let bodyData: Record<string, unknown>;
        try {
          bodyData = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
            string,
            unknown
          >;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          throw new BridgeError(400, 'Invalid Antigravity read JSON');
        }
        const allowed = new Set(['hostId', 'threadId', 'readerId', 'position', 'target']);
        if (
          !bodyData ||
          Object.keys(bodyData).some((k) => !allowed.has(k)) ||
          bodyData.hostId !== parent.hostId ||
          typeof bodyData.threadId !== 'string' ||
          !uuid(bodyData.threadId) ||
          typeof bodyData.readerId !== 'string'
        ) {
          throw new BridgeError(400, 'Invalid Antigravity read acknowledgement');
        }
        verifyOptionalTarget(bodyData.target);
        let position;
        try {
          position = parseReadPosition(bodyData.position);
        } catch {
          throw new BridgeError(400, 'Invalid read position');
        }
        const ack = readStateStore.acknowledge(bodyData.threadId, bodyData.readerId, position);
        return {
          target,
          hostId: parent.hostId,
          threadId: ack.threadId,
          readerId: bodyData.readerId,
          read: ack.readState.read ?? position,
          readState: ack.readState,
        };
      }

      if (url.pathname === '/v1/antigravity/attachments') {
        if (request.method === 'POST') {
          if (
            url.searchParams.get('hostId') !== parent.hostId ||
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'threadId', 'conversationId', 'name', 'target', 'id'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          ) {
            throw new BridgeError(400, 'Invalid Antigravity attachment upload request');
          }
          const rawTargetParam = url.searchParams.get('target');
          if (rawTargetParam !== null) {
            let parsedTarget: unknown;
            try {
              if (rawTargetParam.length > 8192) throw new Error('target-too-large');
              parsedTarget = JSON.parse(rawTargetParam);
            } catch {
              throw new BridgeError(400, 'Invalid Antigravity target');
            }
            verifyOptionalTarget(parsedTarget);
          }
          const threadId =
            url.searchParams.get('threadId') ?? url.searchParams.get('conversationId') ?? '';
          const name = url.searchParams.get('name') ?? '';
          const mediaType = String(request.headers['content-type'] ?? 'application/octet-stream');
          const sha256 = String(request.headers['x-content-sha256'] ?? '').trim();
          if (!/^[a-f0-9]{64}$/i.test(sha256)) {
            throw new BridgeError(400, 'Missing or invalid X-Content-SHA256');
          }
          const bytes = await body(request, 20 * 1024 * 1024);
          return attachments.registerFromBuffer({
            ...(url.searchParams.get('id') ? { id: url.searchParams.get('id')! } : {}),
            threadId,
            name,
            mediaType,
            sha256,
            bytes,
          });
        }
        throw new BridgeError(405, 'Unsupported Antigravity attachments method');
      }

      if (url.pathname === '/v1/antigravity/attachments/resolve') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity attachment resolve method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'threadId', 'conversationId', 'id', 'target'].includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity attachment resolve request');
        }
        const rawTargetParam = url.searchParams.get('target');
        if (rawTargetParam !== null) {
          let parsedTarget: unknown;
          try {
            if (rawTargetParam.length > 8192) throw new Error('target-too-large');
            parsedTarget = JSON.parse(rawTargetParam);
          } catch {
            throw new BridgeError(400, 'Invalid Antigravity target');
          }
          verifyOptionalTarget(parsedTarget);
        }
        const threadId =
          url.searchParams.get('threadId') ?? url.searchParams.get('conversationId') ?? '';
        const id = url.searchParams.get('id') ?? '';
        const record = await attachments.verifyAttachmentMetadata(threadId, id);
        return {
          hostId: parent.hostId,
          threadId,
          sourceAttachmentId: id,
          readTarget: target,
          attachment: record,
        };
      }
      if (url.pathname === '/v1/antigravity/attachments/resolve-link') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity resolve-link method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              ![
                'hostId',
                'threadId',
                'conversationId',
                'messageId',
                'reference',
                'target',
              ].includes(key) || url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity resolve-link request');
        }
        const rawTargetParam = url.searchParams.get('target');
        if (rawTargetParam !== null) {
          let parsedTarget: unknown;
          try {
            if (rawTargetParam.length > 8192) throw new Error('target-too-large');
            parsedTarget = JSON.parse(rawTargetParam);
          } catch {
            throw new BridgeError(400, 'Invalid Antigravity target');
          }
          verifyOptionalTarget(parsedTarget);
        }
        const threadId =
          url.searchParams.get('threadId') ?? url.searchParams.get('conversationId') ?? '';
        const messageId = url.searchParams.get('messageId') ?? '';
        const reference = url.searchParams.get('reference') ?? '';
        if (!uuid(threadId) || !messageId || messageId.length > 256 || !reference) {
          throw new BridgeError(400, 'Invalid Antigravity resolve-link parameters');
        }
        const msg = findConversationMessageById(binding, threadId, messageId);
        if (!msg) throw new BridgeError(404, '消息记录不存在');
        const snap = readConversationsSnapshot(binding);
        const conv = snap.conversations.find((c) => c.id === threadId);
        const proj = conv?.projectId
          ? (snap.projects ?? []).find((p) => p.id === conv.projectId)
          : undefined;
        const projectRoots = proj?.roots ?? (proj?.path ? [proj.path] : []);
        const attachment = await attachments.resolveMessageLink({
          conversationId: threadId,
          messageId,
          messageRole: msg.role,
          messageKind: msg.kind,
          messageText: msg.text,
          reference,
          projectRoots,
        });
        return {
          hostId: parent.hostId,
          threadId,
          messageId,
          reference,
          readTarget: target,
          attachment,
        };
      }

      if (url.pathname === '/v1/antigravity/attachments/resolve-document-link') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity resolve-document-link method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              ![
                'hostId',
                'threadId',
                'conversationId',
                'sourceAttachmentId',
                'sourceSha256',
                'reference',
                'target',
              ].includes(key) || url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity resolve-document-link request');
        }
        const rawTargetParam = url.searchParams.get('target');
        if (rawTargetParam !== null) {
          let parsedTarget: unknown;
          try {
            if (rawTargetParam.length > 8192) throw new Error('target-too-large');
            parsedTarget = JSON.parse(rawTargetParam);
          } catch {
            throw new BridgeError(400, 'Invalid Antigravity target');
          }
          verifyOptionalTarget(parsedTarget);
        }
        const threadId =
          url.searchParams.get('threadId') ?? url.searchParams.get('conversationId') ?? '';
        const sourceAttachmentId = url.searchParams.get('sourceAttachmentId') ?? '';
        const sourceSha256 = url.searchParams.get('sourceSha256') ?? '';
        const reference = url.searchParams.get('reference') ?? '';
        if (
          !uuid(threadId) ||
          !uuid(sourceAttachmentId) ||
          !/^[a-f0-9]{64}$/i.test(sourceSha256) ||
          !reference
        ) {
          throw new BridgeError(400, 'Invalid Antigravity resolve-document-link parameters');
        }
        const snap = readConversationsSnapshot(binding);
        const conv = snap.conversations.find((c) => c.id === threadId);
        const proj = conv?.projectId
          ? (snap.projects ?? []).find((p) => p.id === conv.projectId)
          : undefined;
        const projectRoots = proj?.roots ?? (proj?.path ? [proj.path] : []);
        const attachment = await attachments.resolveDocumentLink({
          conversationId: threadId,
          sourceAttachmentId,
          sourceSha256,
          reference,
          projectRoots,
        });
        return {
          hostId: parent.hostId,
          threadId,
          sourceAttachmentId,
          reference,
          readTarget: target,
          attachment,
        };
      }

      if (url.pathname === '/v1/antigravity/search-history') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity search-history method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'conversationId', 'threadId', 'cursor', 'limit', 'target'].includes(
                key,
              ) || url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity search-history request');
        }
        const rawTargetParam = url.searchParams.get('target');
        if (rawTargetParam !== null) {
          let parsedTarget: unknown;
          try {
            if (rawTargetParam.length > 8192) throw new Error('target-too-large');
            parsedTarget = JSON.parse(rawTargetParam);
          } catch {
            throw new BridgeError(400, 'Invalid Antigravity target');
          }
          verifyOptionalTarget(parsedTarget);
        }
        const conversationId =
          url.searchParams.get('conversationId') ?? url.searchParams.get('threadId') ?? '';
        const cursorParam = url.searchParams.get('cursor');
        if (cursorParam !== null && !/^\d+$/.test(cursorParam)) {
          throw new BridgeError(400, 'Invalid search-history cursor');
        }
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit ? Number(rawLimit) : 120;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new BridgeError(400, 'Invalid search-history limit');
        }
        const history = readConversationHistory(
          binding,
          conversationId,
          cursorParam ?? undefined,
          limit,
          parent.hostId,
        );
        return {
          version: 1,
          hostId: parent.hostId,
          target,
          ...history,
        };
      }

      if (url.pathname === '/v1/antigravity/subagents/history') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity subagents history method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              ![
                'hostId',
                'threadId',
                'conversationId',
                'messageId',
                'childId',
                'cursor',
                'limit',
                'target',
              ].includes(key) || url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity subagents history request');
        }
        const rawTargetParam = url.searchParams.get('target');
        if (rawTargetParam !== null) {
          let parsedTarget: unknown;
          try {
            if (rawTargetParam.length > 8192) throw new Error('target-too-large');
            parsedTarget = JSON.parse(rawTargetParam);
          } catch {
            throw new BridgeError(400, 'Invalid Antigravity target');
          }
          verifyOptionalTarget(parsedTarget);
        }
        const parentId =
          url.searchParams.get('threadId') ?? url.searchParams.get('conversationId') ?? '';
        const messageId = url.searchParams.get('messageId') ?? '';
        const childId = url.searchParams.get('childId') ?? undefined;
        const cursorParam = url.searchParams.get('cursor') ?? undefined;
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit ? Number(rawLimit) : 80;
        if (
          !uuid(parentId) ||
          !messageId ||
          messageId.length > 256 ||
          (childId !== undefined && !uuid(childId)) ||
          (cursorParam !== undefined && !/^\d+$/.test(cursorParam)) ||
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 200
        ) {
          throw new BridgeError(400, 'Invalid Antigravity subagents history parameters');
        }
        const page = readSubagentConversationHistory(
          binding,
          parentId,
          messageId,
          childId,
          cursorParam,
          limit,
        );
        return {
          version: 1,
          hostId: parent.hostId,
          readTarget: target,
          ...page,
        };
      }

      if (url.pathname === '/v1/antigravity/conversations') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity conversations method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'limit', 'cursor', 'target', 'readerId'].includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity conversations request');
        }
        const readerIdParam = url.searchParams.get('readerId') ?? undefined;
        if (readerIdParam !== undefined && !/^[a-f0-9]{64}$/.test(readerIdParam)) {
          throw new BridgeError(400, 'Invalid readerId');
        }
        const rawTargetParam = url.searchParams.get('target');
        if (rawTargetParam !== null) {
          let parsedTarget: unknown;
          try {
            if (rawTargetParam.length > 8192) throw new Error('target-too-large');
            parsedTarget = JSON.parse(rawTargetParam);
          } catch {
            throw new BridgeError(400, 'Invalid Antigravity target');
          }
          verifyOptionalTarget(parsedTarget);
        }
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit ? Number(rawLimit) : 50;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new BridgeError(400, 'Invalid limit');
        }
        const rawCursor = url.searchParams.get('cursor');
        let offset = 0;
        if (rawCursor !== null) {
          if (!/^\d+$/.test(rawCursor)) {
            throw new BridgeError(400, 'Invalid conversations cursor');
          }
          offset = Number(rawCursor);
        }
        const snap = readConversationsSnapshot(binding);
        const page = snap.conversations.slice(offset, offset + limit).map((conv) => {
          const readState = readStateStore.project(conv.id, readerIdParam);
          const waiting =
            conv.runState === 'RUN_STATE_RUNNING' &&
            uuid(conv.id) &&
            currentItems(binding, conv.id).length > 0;
          return {
            ...conv,
            ...(readState ? { readState } : {}),
            ...(waiting ? { waitingForApproval: true } : {}),
          };
        });
        const nextCursor =
          offset + page.length < snap.conversations.length ? String(offset + page.length) : null;
        const projects = snap.projects ?? [];
        const sidebar = buildAntigravitySidebar(snap.conversations, projects);
        return {
          version: 2,
          hostId: parent.hostId,
          target,
          mode: binding.mode,
          ready: sidecarReady(binding),
          updatedAt: snap.updatedAt > 0 ? new Date(snap.updatedAt).toISOString() : null,
          conversations: page,
          ...(nextCursor !== null ? { nextCursor } : {}),
          ...(projects.length > 0 ? { projects } : {}),
          projectCompleteness: snap.projectCompleteness ?? 'partial',
          sidebar,
        };
      }

      if (url.pathname === '/v1/antigravity/history') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity history method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'conversationId', 'cursor', 'limit', 'readerId'].includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity history request');
        }
        const readerIdParam = url.searchParams.get('readerId') ?? undefined;
        if (readerIdParam !== undefined && !/^[a-f0-9]{64}$/.test(readerIdParam)) {
          throw new BridgeError(400, 'Invalid readerId');
        }
        const conversationId = url.searchParams.get('conversationId') ?? '';
        const cursorParam = url.searchParams.get('cursor');
        if (cursorParam !== null && !/^\d+$/.test(cursorParam)) {
          throw new BridgeError(400, 'Invalid history cursor');
        }
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit ? Number(rawLimit) : 80;
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new BridgeError(400, 'Invalid history limit');
        }
        const history = readConversationHistory(
          binding,
          conversationId,
          cursorParam ?? undefined,
          limit,
          parent.hostId,
        );
        const readState =
          cursorParam === null
            ? readStateStore.observeMessages(conversationId, history.messages, readerIdParam)
            : readStateStore.project(conversationId, readerIdParam);
        return {
          version: 1,
          hostId: parent.hostId,
          target,
          ...history,
          ...(approvalOwner(binding)
            ? { approvals: projected(binding, target, conversationId, history.runState) }
            : {}),
          ...(readState ? { readState } : {}),
        };
      }

      if (url.pathname === '/v1/antigravity/events') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity events method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'conversationId', 'after'].includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity events request');
        }
        const conversationId = url.searchParams.get('conversationId') ?? '';
        if (!uuid(conversationId)) {
          throw new BridgeError(400, 'Invalid conversationId');
        }
        if (binding.mode === 'bound-v1' && conversationId !== binding.conversationId) {
          throw new BridgeError(409, 'Antigravity conversation binding changed');
        }
        const after = url.searchParams.get('after');
        const signature = () => {
          const base = transcriptSignature(binding, conversationId);
          const items = currentItems(binding, conversationId);
          return items.length ? base + '|' + items.map((it) => it.fingerprint).join(',') : base;
        };
        let currentSig = signature();
        if (after && after === currentSig) {
          const deadline = Date.now() + 20_000;
          while (!signal?.aborted && Date.now() < deadline) {
            await new Promise<void>((resolveWait) => {
              const sleep = setTimeout(resolveWait, 350);
              sleep.unref?.();
              signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(sleep);
                  resolveWait();
                },
                { once: true },
              );
            });
            if (signal?.aborted) break;
            currentSig = signature();
            if (currentSig !== after) break;
          }
        }
        const changed = Boolean(after && currentSig !== after);
        const snap = changed
          ? readConversationHistory(binding, conversationId, undefined, 1)
          : undefined;
        return {
          version: 1,
          hostId: parent.hostId,
          cursor: currentSig,
          events:
            changed && snap
              ? [
                  {
                    type: 'history.updated',
                    conversationId,
                    turnInProgress: snap.turnInProgress,
                    ...(snap.activeTurnId ? { activeTurnId: snap.activeTurnId } : {}),
                    runState: snap.runState,
                    ...(snap.backgroundTaskCount !== undefined
                      ? { backgroundTaskCount: snap.backgroundTaskCount }
                      : {}),
                    ...(snap.lastActivityAt ? { lastActivityAt: snap.lastActivityAt } : {}),
                    ...(approvalOwner(binding)
                      ? { approvals: projected(binding, target, conversationId, snap.runState) }
                      : {}),
                  },
                ]
              : [],
        };
      }

      if (
        url.searchParams.get('hostId') !== parent.hostId ||
        [...url.searchParams.keys()].some(
          (key) =>
            !['hostId', 'operationId'].includes(key) || url.searchParams.getAll(key).length !== 1,
        )
      ) {
        throw new BridgeError(400, 'Invalid Antigravity Host request');
      }

      if (request.method === 'GET') {
        const operationId = url.searchParams.get('operationId');
        if (operationId !== null && !uuid(operationId))
          throw new BridgeError(400, 'Invalid operation ID');
        const ready = sidecarReady(binding);
        const current = observation(binding);
        const entries = commands(binding);
        const convSnap = readConversationsSnapshot(binding);
        return {
          version: 1,
          mode: binding.mode,
          capabilities: currentCapabilities(),
          target,
          ...(binding.conversationId
            ? { conversationId: binding.conversationId }
            : { conversationId: null }),
          ready,
          phase: current?.phase ?? (binding.mode === 'machine-v2' && ready ? 'idle' : 'unknown'),
          pending: entries.some((entry) => !receipt(binding, entry).completion),
          notificationReady: notifications.hasSubscribers && !lastPublishError,
          conversationCount: convSnap.conversations.length,
          operations: (operationId === null
            ? entries.slice(-8).reverse()
            : entries.filter((entry) => entry.operationId === operationId)
          ).map((entry) => receipt(binding, entry)),
        };
      }

      if (request.method !== 'POST') throw new BridgeError(405, 'Unsupported Antigravity method');
      if (url.searchParams.has('operationId'))
        throw new BridgeError(400, 'Unexpected operation query');

      let data: Record<string, unknown>;
      try {
        data = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
          string,
          unknown
        >;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new BridgeError(400, 'Invalid Antigravity JSON');
      }

      const isValidText = (val: unknown, allowEmpty = false): val is string =>
        typeof val === 'string' &&
        (allowEmpty || Boolean(val.trim())) &&
        val.length <= 4000 &&
        ![...val].some(
          (character) => character.charCodeAt(0) < 32 && !['\n', '\t', '\r'].includes(character),
        ) &&
        !/\[Agent Hub operation /.test(val) &&
        !/\[Agent Hub attachments /.test(val);

      // v2 / strict v3 machine-level dynamic create/send request
      if (data?.version === 2 || data?.version === 3) {
        if (binding.mode !== 'machine-v2') {
          throw new BridgeError(409, 'Antigravity Host is running in v1 single-conversation mode');
        }
        const isV3 = data.version === 3;
        const allowedKeys = new Set([
          'version',
          'hostId',
          'target',
          'action',
          'conversationId',
          'title',
          'model',
          'effort',
          'projectId',
          'asUser',
          'mode',
          'expectedTurnId',
          'attachmentIds',
          'operationId',
          'text',
        ]);
        const hasAttachments = Array.isArray(data.attachmentIds) && data.attachmentIds.length > 0;
        if (
          Object.keys(data).some((key) => !allowedKeys.has(key)) ||
          data.hostId !== parent.hostId ||
          !uuid(data.operationId) ||
          !isValidText(data.text, hasAttachments)
        ) {
          throw new BridgeError(400, 'Invalid Antigravity v2 message');
        }
        if (isV3 && data.target === undefined) {
          throw new BridgeError(400, 'target is required for Antigravity v3 write');
        }
        if (data.target !== undefined) {
          verifyOptionalTarget(data.target);
        }
        if (isV3 && data.action !== 'create' && data.action !== 'send') {
          throw new BridgeError(400, 'Explicit action is required for Antigravity v3 write');
        }
        if (data.action !== undefined && data.action !== 'create' && data.action !== 'send') {
          throw new BridgeError(400, 'Invalid Antigravity action');
        }
        const action: 'send' | 'create' =
          data.action === 'create' || data.action === 'send'
            ? data.action
            : data.conversationId !== undefined
              ? 'send'
              : 'create';
        if (action === 'send' && !uuid(data.conversationId)) {
          throw new BridgeError(400, 'Valid conversationId required for v2 send');
        }
        if (action === 'create' && data.conversationId !== undefined) {
          throw new BridgeError(400, 'conversationId cannot be set for v2 create');
        }
        let title: string | undefined;
        if (data.title !== undefined) {
          if (
            typeof data.title !== 'string' ||
            !data.title.trim() ||
            data.title.trim().length > 120
          ) {
            throw new BridgeError(400, 'Invalid title');
          }
          title = data.title.trim();
        }
        let model: string | undefined;
        if (data.model !== undefined) {
          if (typeof data.model !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(data.model)) {
            throw new BridgeError(400, 'Invalid model');
          }
          model = data.model;
        }
        let projectId: string | undefined;
        if (data.projectId !== undefined) {
          if (
            typeof data.projectId !== 'string' ||
            !data.projectId.trim() ||
            data.projectId.trim().length > 128
          ) {
            throw new BridgeError(400, 'Invalid projectId');
          }
          projectId = data.projectId.trim();
        }
        let asUser: boolean | undefined;
        if (data.asUser !== undefined) {
          if (typeof data.asUser !== 'boolean') {
            throw new BridgeError(400, 'Invalid asUser flag');
          }
          asUser = data.asUser;
        }
        if (action === 'send' && asUser === true && title !== undefined) {
          throw new BridgeError(400, 'title cannot be combined with asUser send');
        }
        let mode: AntigravityDeliveryMode | undefined;
        if (data.mode !== undefined) {
          if (data.mode !== 'next-turn' && data.mode !== 'queue' && data.mode !== 'steer') {
            throw new BridgeError(400, 'Invalid Antigravity delivery mode');
          }
          if (action !== 'send' && data.mode !== 'next-turn') {
            throw new BridgeError(400, 'queue and steer modes require send action');
          }
          mode = data.mode;
        }
        const effort = data.effort;
        if (
          effort !== undefined &&
          (!isV3 ||
            !model ||
            typeof effort !== 'string' ||
            !/^[a-z][a-z0-9_]{0,23}$/.test(effort) ||
            mode === 'steer' ||
            (action === 'send' && asUser !== true))
        )
          throw new BridgeError(400, 'Invalid Antigravity effort selection');
        let expectedTurnId: string | undefined;
        if (data.expectedTurnId !== undefined) {
          if (
            typeof data.expectedTurnId !== 'string' ||
            !data.expectedTurnId.trim() ||
            data.expectedTurnId.length > 160
          ) {
            throw new BridgeError(400, 'Invalid expectedTurnId');
          }
          expectedTurnId = data.expectedTurnId.trim();
        }
        let attachmentIds: string[] | undefined;
        let publishedAttachments:
          ReturnType<AntigravityAttachments['publicAttachmentsForIds']> | undefined;
        let attachmentBlock: string | undefined;
        if (data.attachmentIds !== undefined) {
          if (
            !Array.isArray(data.attachmentIds) ||
            data.attachmentIds.length > 16 ||
            data.attachmentIds.some((id) => !uuid(id))
          ) {
            throw new BridgeError(400, 'Invalid attachmentIds');
          }
          if (action !== 'send' && data.attachmentIds.length > 0) {
            throw new BridgeError(400, 'Attachments require an existing Antigravity conversation');
          }
          attachmentIds = data.attachmentIds as string[];
          if (attachmentIds.length > 0) {
            const published = attachments.publishForConversation(
              data.conversationId as string,
              attachmentIds,
            );
            publishedAttachments = attachments.publicAttachmentsForIds(
              data.conversationId as string,
              attachmentIds,
            );
            attachmentBlock = formatAttachmentReferenceBlock(data.operationId, published);
          }
        }

        return accept(binding, {
          operationId: data.operationId,
          action,
          targetKey: machineRuntimeTargetKey(target),
          ...(action === 'send' ? { conversationId: data.conversationId as string } : {}),
          ...(title ? { title } : {}),
          ...(model ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(projectId ? { projectId } : {}),
          ...(asUser !== undefined ? { asUser } : {}),
          ...(mode ? { mode } : {}),
          ...(expectedTurnId ? { expectedTurnId } : {}),
          ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(publishedAttachments && publishedAttachments.length > 0
            ? { attachments: publishedAttachments }
            : {}),
          ...(attachmentBlock ? { attachmentBlock } : {}),
          text: data.text.replace(/\r\n?/g, '\n'),
        });
      }

      // v1 backward-compatible bound-conversation request
      if (
        !data ||
        Object.keys(data).some(
          (key) =>
            !['version', 'hostId', 'target', 'conversationId', 'operationId', 'text'].includes(key),
        ) ||
        data.version !== 1 ||
        data.hostId !== parent.hostId ||
        !uuid(data.operationId) ||
        !isValidText(data.text)
      ) {
        throw new BridgeError(400, 'Invalid Antigravity message');
      }
      if (
        !data.target ||
        typeof data.target !== 'object' ||
        Object.keys(data.target).some(
          (key) => !['agentId', 'hostId', 'workspaceId', 'runtimeId'].includes(key),
        ) ||
        machineRuntimeTargetKey(data.target as RuntimeTarget) !== machineRuntimeTargetKey(target) ||
        (binding.mode === 'bound-v1' && data.conversationId !== binding.conversationId) ||
        (binding.mode === 'machine-v2' && !uuid(data.conversationId))
      ) {
        throw new BridgeError(409, 'Antigravity conversation binding changed');
      }
      return accept(binding, {
        operationId: data.operationId,
        action: 'send',
        conversationId: data.conversationId as string,
        text: data.text.replace(/\r\n?/g, '\n'),
      });
    },
  };
}
