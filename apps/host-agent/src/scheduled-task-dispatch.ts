import {
  BridgeError,
  accept as acceptAntigravityCommand,
  cancelQueuedCommand as cancelAntigravityQueuedCommand,
  commands as listAntigravityCommands,
  readHeartbeat as readAntigravityHeartbeat,
  receipt as readAntigravityReceipt,
  type Binding as AntigravityBinding,
} from './antigravity/bridge.js';
import type { ScheduledDispatchResult, ScheduledUpstreamStatus } from './scheduled-tasks.js';
import { RuntimeError } from '@codex-manage/codex-adapter';
import {
  cancelEasyWorkQueue,
  createEasyWorkThread,
  fetchEasyWorkHistory,
  fetchEasyWorkReceipt,
  sendEasyWorkMessage,
  UnifiedPeerRegistry,
} from '@codex-manage/service-runtime';
import type { ScheduledTaskRecord, ScheduledTaskRunRecord } from '@codex-manage/protocol';

const LOWERCASE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Strictly pre-intake Antigravity 409 guards from `bridge.ts:accept()`.
 * Every message in this set is thrown BEFORE `mkdirSync(directory + '.intake')`
 * and BEFORE `command.json` is written, guaranteeing zero upstream side-effects.
 * Never include `'The original Antigravity intake is incomplete'` or any
 * ambiguous / post-intake / validation error here.
 */
export const ANTIGRAVITY_PRE_INTAKE_RETRYABLE_MESSAGES = new Set<string>([
  'Antigravity sidecar is not ready',
  'Antigravity desktop is not ready for a new message',
  'An earlier Antigravity operation is still pending',
  'An earlier operation on this Antigravity conversation is pending',
]);

export function isAntigravityPreIntakeRetryableError(error: unknown): error is BridgeError {
  return (
    error instanceof BridgeError &&
    error.status === 409 &&
    ANTIGRAVITY_PRE_INTAKE_RETRYABLE_MESSAGES.has(error.message)
  );
}

/**
 * Strictly pre-receipt Codex errors from `runtime-session.ts:submit()` / `createThread()` /
 * `prepareDesktopCreation()` / `submitDesktopCreation()`.
 * Every error matched here is thrown BEFORE any receipt is persisted or any
 * execution RPC is sent to Codex, guaranteeing retrying with the same
 * `clientMessageId` cannot cause duplicate delivery.
 */
const CODEX_PRE_RECEIPT_RETRYABLE_MESSAGES = new Set<string>([
  'Codex 运行时未连接',
  '对话正在创建',
  '对话正在提交消息',
  '当前任务进行中，请排队或补充指令',
  '原桌面归属校验超时，消息未提交',
  '原 Codex 桌面连接不可用',
]);

const CODEX_PRE_RECEIPT_RETRYABLE_CODES = new Set<string>([
  'CODEX_RUNTIME_DISCONNECTED',
  'DESKTOP_SHARED_LISTENER_TIMEOUT',
]);

export function isCodexPreReceiptRetryableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; message?: unknown };
  if (typeof err.code === 'string' && CODEX_PRE_RECEIPT_RETRYABLE_CODES.has(err.code)) {
    return true;
  }
  if (
    (err.status === 409 || err.status === 503) &&
    typeof err.message === 'string' &&
    CODEX_PRE_RECEIPT_RETRYABLE_MESSAGES.has(err.message)
  ) {
    return true;
  }
  return false;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function mapAntigravityReceiptToDispatchResult(
  rec: Record<string, unknown>,
  fallbackConvId: string | null,
  sessionTitle: string,
): ScheduledDispatchResult {
  const completion = isObjectRecord(rec.completion) ? rec.completion : undefined;
  const stateStr = typeof rec.state === 'string' ? rec.state : 'accepted';
  const convId = typeof rec.conversationId === 'string' ? rec.conversationId : fallbackConvId;
  if (completion) {
    const outcome = typeof completion.outcome === 'string' ? completion.outcome : 'completed';
    const finishedAt =
      typeof completion.finishedAt === 'string' ? completion.finishedAt : undefined;
    const reply =
      typeof completion.reply === 'string' ? completion.reply.trim().slice(0, 220) : null;
    if (outcome === 'failed') {
      const errorText =
        typeof completion.error === 'string' && completion.error.trim()
          ? completion.error.trim()
          : 'Antigravity 定时轮次执行失败';
      return {
        state: 'failed',
        conversationId: convId,
        threadId: convId,
        sessionTitle,
        ...(finishedAt ? { finishedAt } : {}),
        errorCode: 'UPSTREAM_FAILED',
        errorMessage: errorText,
        summary: errorText,
      };
    }
    if (outcome === 'cancelled' || outcome === 'interrupted') {
      const reason =
        typeof completion.error === 'string' && completion.error.trim()
          ? completion.error.trim()
          : outcome === 'interrupted'
            ? 'Antigravity 定时轮次被中断'
            : 'Antigravity 定时轮次已取消';
      return {
        state: 'cancelled',
        conversationId: convId,
        threadId: convId,
        sessionTitle,
        ...(finishedAt ? { finishedAt } : {}),
        errorCode: outcome === 'interrupted' ? 'UPSTREAM_INTERRUPTED' : 'UPSTREAM_CANCELLED',
        errorMessage: reason,
        summary: reason,
      };
    }
    return {
      state: 'succeeded',
      conversationId: convId,
      threadId: convId,
      sessionTitle,
      ...(finishedAt ? { finishedAt } : {}),
      summary: reply || 'Antigravity 定时轮次已结束',
    };
  }
  if (stateStr === 'cancelled' || stateStr === 'interrupted') {
    return {
      state: 'cancelled',
      conversationId: convId,
      threadId: convId,
      sessionTitle,
      errorCode: stateStr === 'interrupted' ? 'UPSTREAM_INTERRUPTED' : 'UPSTREAM_CANCELLED',
      errorMessage: 'Antigravity 队列消息已取消',
      summary: 'Antigravity 队列消息已取消',
    };
  }
  if (stateStr === 'failed') {
    return {
      state: 'failed',
      conversationId: convId,
      threadId: convId,
      sessionTitle,
      errorCode: 'UPSTREAM_FAILED',
      errorMessage: 'Antigravity 投递失败',
      summary: 'Antigravity 投递失败',
    };
  }
  return {
    state: stateStr === 'queued' ? 'queued' : 'running',
    conversationId: convId,
    threadId: convId,
    sessionTitle,
  };
}

export function dispatchScheduledAntigravity(params: {
  binding: AntigravityBinding;
  targetKey: string;
  task: ScheduledTaskRecord;
  run: ScheduledTaskRunRecord;
  renderedPrompt: string;
}): ScheduledDispatchResult {
  const { binding, targetKey, task, run, renderedPrompt } = params;
  const opId = run.operationId.toLowerCase();
  if (!LOWERCASE_UUID_PATTERN.test(opId)) {
    throw new RuntimeError(400, 'Antigravity operationId 须为有效 UUID', 'INVALID_OPERATION_ID');
  }
  const sessionTitle = run.sessionTitle ?? `[定时] ${task.name}`;
  const reuse = task.sessionMode === 'reuse' && Boolean(task.threadId);
  const fallbackConvId = reuse ? (task.threadId ?? null) : (run.conversationId ?? null);

  // If this operationId is NOT already on disk and the sidecar heartbeat is genuinely
  // missing/stale, return retry_pending BEFORE bridge.ts:accept() checks effortModels
  // (which would otherwise prematurely fail with ANTIGRAVITY_EFFORT_UNAVAILABLE while
  // heartbeat is absent). When heartbeat IS alive, real effort errors fail immediately.
  // When an existing command IS on disk, always pass through acceptAntigravityCommand()
  // so its full immutable intent check rejects mismatched operationId reuse.
  const existingOnDisk = listAntigravityCommands(binding).some((cmd) => cmd.operationId === opId);
  if (!existingOnDisk && binding.mode === 'machine-v2' && !readAntigravityHeartbeat(binding)) {
    return {
      state: 'retry_pending',
      conversationId: fallbackConvId,
      threadId: fallbackConvId,
      sessionTitle,
      errorCode: 'ANTIGRAVITY_TRANSIENT_BUSY',
      errorMessage: 'Antigravity sidecar is not ready',
      summary: 'Antigravity 暂忙或未就绪，等待自动重试投递',
    };
  }

  // For reused conversations on machine-v2, ALWAYS prefer native queue mode so an
  // unrelated in-flight turn on the same conversation queues cleanly instead of
  // failing with 409 or breaking continuity by creating a new conversation.
  const useNativeQueue = reuse && binding.mode === 'machine-v2';

  try {
    const accepted = acceptAntigravityCommand(binding, {
      operationId: opId,
      action: reuse ? 'send' : 'create',
      targetKey,
      ...(reuse && task.threadId ? { conversationId: task.threadId } : {}),
      ...(!reuse ? { title: sessionTitle } : {}),
      ...(task.projectId ? { projectId: task.projectId } : {}),
      ...(task.model ? { model: task.model } : {}),
      ...(task.effort ? { effort: task.effort } : {}),
      asUser: true,
      ...(useNativeQueue ? { mode: 'queue' as const } : {}),
      text: renderedPrompt,
    });
    return mapAntigravityReceiptToDispatchResult(
      accepted as unknown as Record<string, unknown>,
      fallbackConvId,
      sessionTitle,
    );
  } catch (error) {
    if (isAntigravityPreIntakeRetryableError(error)) {
      return {
        state: 'retry_pending',
        conversationId: fallbackConvId,
        threadId: fallbackConvId,
        sessionTitle,
        errorCode: 'ANTIGRAVITY_TRANSIENT_BUSY',
        errorMessage: error.message,
        summary: 'Antigravity 暂忙或未就绪，等待自动重试投递',
      };
    }
    throw error;
  }
}

export function inspectScheduledAntigravity(params: {
  binding: AntigravityBinding;
  run: ScheduledTaskRunRecord;
  expectedIntent?: {
    action: 'send' | 'create';
    conversationId?: string | null;
    text?: string;
    targetKey?: string;
  };
}): ScheduledUpstreamStatus | null {
  const { binding, run, expectedIntent } = params;
  const opId = run.operationId.toLowerCase();
  const cmd = listAntigravityCommands(binding).find((c) => c.operationId === opId);
  if (!cmd) return null;

  // Verify immutable intent on recovery so a pre-accept crash cannot adopt a completed
  // unrelated command that happened to share the same operationId.
  if (expectedIntent) {
    const cmdAction: 'send' | 'create' = cmd.action ?? (cmd.conversationId ? 'send' : 'create');
    const intentMismatch =
      cmdAction !== expectedIntent.action ||
      (expectedIntent.action === 'send' &&
        expectedIntent.conversationId &&
        cmd.conversationId !== expectedIntent.conversationId) ||
      (expectedIntent.text !== undefined && cmd.text !== expectedIntent.text) ||
      (expectedIntent.targetKey !== undefined &&
        cmd.targetKey !== undefined &&
        cmd.targetKey !== expectedIntent.targetKey);
    if (intentMismatch) {
      return {
        phase: 'failed',
        exactOperationMatch: true,
        errorCode: 'OPERATION_ID_CONFLICT',
        errorMessage: 'Antigravity 操作 ID 已绑定其他消息内容，拒绝接管',
        summary: 'Antigravity 操作 ID 冲突，拒绝接管无关会话',
      };
    }
  }

  const rec = readAntigravityReceipt(binding, cmd) as unknown as Record<string, unknown>;
  const completion = isObjectRecord(rec.completion) ? rec.completion : undefined;
  const convId =
    typeof rec.conversationId === 'string' ? rec.conversationId : (run.conversationId ?? null);
  if (completion) {
    const outcome = typeof completion.outcome === 'string' ? completion.outcome : 'completed';
    const finishedAt =
      typeof completion.finishedAt === 'string' ? completion.finishedAt : undefined;
    const reply =
      typeof completion.reply === 'string' ? completion.reply.trim().slice(0, 220) : null;
    if (outcome === 'failed') {
      const errText =
        typeof completion.error === 'string' && completion.error.trim()
          ? completion.error.trim()
          : 'Antigravity 定时轮次执行失败';
      return {
        phase: 'failed',
        exactOperationMatch: true,
        ...(finishedAt ? { finishedAt } : {}),
        conversationId: convId,
        threadId: convId,
        errorCode: 'UPSTREAM_FAILED',
        errorMessage: errText,
        summary: errText,
      };
    }
    if (outcome === 'cancelled' || outcome === 'interrupted') {
      const reason =
        typeof completion.error === 'string' && completion.error.trim()
          ? completion.error.trim()
          : outcome === 'interrupted'
            ? 'Antigravity 定时轮次被中断'
            : 'Antigravity 定时轮次已取消';
      return {
        phase: 'cancelled',
        exactOperationMatch: true,
        ...(finishedAt ? { finishedAt } : {}),
        conversationId: convId,
        threadId: convId,
        errorCode: outcome === 'interrupted' ? 'UPSTREAM_INTERRUPTED' : 'UPSTREAM_CANCELLED',
        errorMessage: reason,
        summary: reason,
      };
    }
    return {
      phase: 'completed',
      exactOperationMatch: true,
      ...(finishedAt ? { finishedAt } : {}),
      conversationId: convId,
      threadId: convId,
      summary: reply || 'Antigravity 定时轮次已结束',
    };
  }
  const st = typeof rec.state === 'string' ? rec.state : 'running';
  if (st === 'cancelled' || st === 'interrupted') {
    return {
      phase: 'cancelled',
      exactOperationMatch: true,
      conversationId: convId,
      threadId: convId,
      errorCode: st === 'interrupted' ? 'UPSTREAM_INTERRUPTED' : 'UPSTREAM_CANCELLED',
      errorMessage: 'Antigravity 队列消息已取消',
      summary: 'Antigravity 队列消息已取消',
    };
  }
  if (st === 'failed') {
    return {
      phase: 'failed',
      exactOperationMatch: true,
      conversationId: convId,
      threadId: convId,
      errorCode: 'UPSTREAM_FAILED',
      errorMessage: 'Antigravity 定时轮次执行失败',
      summary: 'Antigravity 定时轮次执行失败',
    };
  }
  if (st === 'uncertain') {
    return {
      phase: 'unknown',
      conversationId: convId,
      threadId: convId,
    };
  }
  return {
    phase: st === 'queued' ? 'queued' : 'running',
    conversationId: convId,
    threadId: convId,
  };
}

export function cancelScheduledAntigravityQueue(params: {
  binding: AntigravityBinding;
  run: ScheduledTaskRunRecord;
}): boolean {
  const { binding, run } = params;
  const convId = run.conversationId ?? run.threadId;
  if (!convId || binding.mode !== 'machine-v2') return true;
  const opId = run.operationId.toLowerCase();
  try {
    const res = cancelAntigravityQueuedCommand(binding, convId, opId) as { ok?: boolean };
    return res?.ok !== false;
  } catch (error) {
    if (error instanceof BridgeError && (error.status === 404 || error.status === 409)) {
      // Confirm command is actually absent or no longer queued before clearing queueCancelPending.
      const cmd = listAntigravityCommands(binding).find((c) => c.operationId === opId);
      if (!cmd) return true;
      const rec = readAntigravityReceipt(binding, cmd) as unknown as { state?: string };
      return rec.state !== 'queued';
    }
    return false;
  }
}

export interface CodexDesktopCreationViewLike {
  clientOperationId: string;
  projectId: string | null;
  phase: 'prepared' | 'submitted' | 'confirmed' | 'outcome-unknown' | 'rejected' | string;
  threadId: string | null;
  error: string | null;
}

export interface CodexScheduledSessionLike {
  readonly hostId: string;
  readonly ready: boolean;
  readonly mode?: string;
  readonly capabilities: readonly string[];
  createThread(projectId: string | null, key: string): Promise<unknown>;
  workspace?(): Promise<unknown>;
  refreshDesktopCreationAvailability?(): Promise<void>;
  prepareDesktopCreation?(input: {
    hostId: string;
    clientOperationId: string;
    projectId: string | null;
    text: string;
    attachments: [];
    permissionMode?: string;
    model?: string;
    effort?: string;
  }): CodexDesktopCreationViewLike;
  submitDesktopCreation?(id: string): Promise<CodexDesktopCreationViewLike>;
  inspectDesktopCreation?(id: string): Promise<CodexDesktopCreationViewLike>;
  submit(caller: {
    hostId: string;
    threadId: string;
    clientMessageId: string;
    text: string;
    attachmentIds: string[];
    mode: 'next-turn' | 'queue' | 'steer';
    permissionMode?: string;
    model?: string;
    effort?: string;
  }): Promise<unknown>;
  replyDeliveryStatus?(
    threadId: string,
    clientMessageId: string,
  ): {
    status: string;
    receipt: Record<string, unknown> | null;
  };
  refreshHistory?(threadId: string, cursor?: string, windowed?: boolean): Promise<unknown>;
  cancelQueue?(threadId: string, id: string): unknown;
}

function mapCodexReceiptToDispatchResult(
  threadId: string,
  rec: Record<string, unknown>,
  sessionTitle: string,
  receiptId: string,
): ScheduledDispatchResult {
  const subState =
    typeof rec.state === 'string'
      ? rec.state
      : typeof rec.status === 'string'
        ? rec.status
        : 'running';
  const turnId =
    typeof rec.turnId === 'string'
      ? rec.turnId
      : typeof rec.acceptedTurnId === 'string'
        ? rec.acceptedTurnId
        : null;
  if (subState === 'failed') {
    const errMsg =
      typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : 'Codex 投递失败';
    return {
      state: 'failed',
      threadId,
      turnId,
      dispatchReceiptId: receiptId,
      sessionTitle,
      errorCode: 'CODEX_SUBMIT_FAILED',
      errorMessage: errMsg,
      summary: errMsg,
    };
  }
  if (subState === 'cancelled' || subState === 'interrupted') {
    const reason =
      typeof rec.error === 'string' && rec.error.trim()
        ? rec.error.trim()
        : subState === 'interrupted'
          ? 'Codex 定时轮次被中断'
          : 'Codex 定时轮次已取消';
    return {
      state: 'cancelled',
      threadId,
      turnId,
      dispatchReceiptId: receiptId,
      sessionTitle,
      errorCode: subState === 'interrupted' ? 'UPSTREAM_INTERRUPTED' : 'UPSTREAM_CANCELLED',
      errorMessage: reason,
      summary: reason,
    };
  }
  if (subState === 'completed') {
    return {
      state: 'succeeded',
      threadId,
      turnId,
      dispatchReceiptId: receiptId,
      sessionTitle,
      summary: 'Codex 定时轮次已结束',
    };
  }
  return {
    state: subState === 'queued' ? 'queued' : 'running',
    threadId,
    turnId,
    dispatchReceiptId: receiptId,
    sessionTitle,
  };
}

export async function dispatchScheduledCodex(params: {
  session: CodexScheduledSessionLike;
  task: ScheduledTaskRecord;
  run: ScheduledTaskRunRecord;
  renderedPrompt: string;
}): Promise<ScheduledDispatchResult> {
  const { session, task, run, renderedPrompt } = params;
  const sessionTitle = run.sessionTitle ?? `[定时] ${task.name}`;
  const reuse = task.sessionMode === 'reuse' && Boolean(task.threadId);
  let targetThreadId = reuse ? (task.threadId ?? null) : (run.threadId ?? null);

  if (!session.ready) {
    return {
      state: 'retry_pending',
      threadId: targetThreadId,
      sessionTitle,
      errorCode: 'CODEX_RUNTIME_DISCONNECTED',
      errorMessage: 'Codex 运行时未连接',
      summary: 'Codex 运行时暂未连接，等待自动重试投递',
    };
  }

  // New-session creation in Codex desktop-runtime MUST go through the idempotent
  // DesktopCreationBroker: refresh availability first (so a restarted desktop bridge
  // isn't stuck on stale available=false), prepareDesktopCreation validates the full
  // SHA-256 intent fingerprint, and submitDesktopCreation sends the first message under
  // clientMessageId `'first-' + run.operationId`. Never call session.submit() twice!
  if (
    !reuse &&
    session.mode === 'desktop-runtime' &&
    session.prepareDesktopCreation &&
    session.submitDesktopCreation
  ) {
    const firstReceiptId = `first-${run.operationId}`;
    await session.refreshDesktopCreationAvailability?.().catch(() => {});
    const prepareInput = {
      hostId: session.hostId,
      clientOperationId: run.operationId,
      projectId: task.projectId ?? null,
      text: renderedPrompt,
      attachments: [] as [],
      permissionMode: 'full-access',
      ...(task.model ? { model: task.model } : {}),
      ...(task.effort ? { effort: task.effort } : {}),
    };

    let creation: CodexDesktopCreationViewLike;
    try {
      creation = session.prepareDesktopCreation(prepareInput);
    } catch (error) {
      const errObj = error as { status?: unknown; message?: unknown };
      // On cold Host startup, project list may not have been loaded yet; refresh workspace once.
      if (errObj?.status === 404 && task.projectId && session.workspace) {
        await session.workspace().catch(() => {});
        try {
          creation = session.prepareDesktopCreation(prepareInput);
        } catch (retryErr) {
          if (isCodexPreReceiptRetryableError(retryErr)) {
            return {
              state: 'retry_pending',
              threadId: null,
              dispatchReceiptId: firstReceiptId,
              dispatchViaDesktopCreation: true,
              sessionTitle,
              errorCode: 'CODEX_TRANSIENT_BUSY',
              errorMessage: retryErr instanceof Error ? retryErr.message : String(retryErr),
              summary: 'Codex 运行时暂忙或未就绪，等待自动重试投递',
            };
          }
          throw retryErr;
        }
      } else if (isCodexPreReceiptRetryableError(error)) {
        return {
          state: 'retry_pending',
          threadId: null,
          dispatchReceiptId: firstReceiptId,
          dispatchViaDesktopCreation: true,
          sessionTitle,
          errorCode: 'CODEX_TRANSIENT_BUSY',
          errorMessage: error instanceof Error ? error.message : String(error),
          summary: 'Codex 运行时暂忙或未就绪，等待自动重试投递',
        };
      } else {
        throw error;
      }
    }

    if (creation.phase === 'prepared') {
      try {
        creation = await session.submitDesktopCreation(run.operationId);
      } catch (error) {
        if (isCodexPreReceiptRetryableError(error)) {
          return {
            state: 'retry_pending',
            threadId: creation.threadId ?? null,
            dispatchReceiptId: firstReceiptId,
            dispatchViaDesktopCreation: true,
            sessionTitle,
            errorCode: 'CODEX_TRANSIENT_BUSY',
            errorMessage: error instanceof Error ? error.message : String(error),
            summary: 'Codex 运行时暂忙或未就绪，等待自动重试投递',
          };
        }
        throw error;
      }
    }

    if (creation.phase === 'rejected') {
      return {
        state: 'failed',
        threadId: creation.threadId ?? null,
        dispatchReceiptId: firstReceiptId,
        dispatchViaDesktopCreation: true,
        sessionTitle,
        errorCode: 'CODEX_DESKTOP_CREATION_REJECTED',
        errorMessage: creation.error || 'Codex 创建对话被拒绝',
        summary: creation.error || 'Codex 创建对话被拒绝',
      };
    }

    return {
      state: 'running',
      threadId: creation.threadId ?? null,
      dispatchReceiptId: firstReceiptId,
      dispatchViaDesktopCreation: true,
      sessionTitle,
    };
  }

  if (!targetThreadId) {
    try {
      const created = (await session.createThread(
        task.projectId ?? null,
        `${run.operationId}-create`,
      )) as unknown as Record<string, unknown>;
      const threadObj = isObjectRecord(created.thread) ? created.thread : undefined;
      targetThreadId =
        (typeof created.id === 'string' ? created.id : null) ??
        (typeof created.threadId === 'string' ? created.threadId : null) ??
        (typeof threadObj?.id === 'string' ? threadObj.id : null);
      if (!targetThreadId) {
        return {
          state: 'failed',
          errorCode: 'CODEX_THREAD_CREATE_FAILED',
          errorMessage: 'Codex 新建定时会话失败',
        };
      }
    } catch (error) {
      if (isCodexPreReceiptRetryableError(error)) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          state: 'retry_pending',
          threadId: null,
          sessionTitle,
          errorCode: 'CODEX_TRANSIENT_BUSY',
          errorMessage: msg,
          summary: 'Codex 运行时暂忙或未就绪，等待自动重试投递',
        };
      }
      throw error;
    }
  }

  const basePayload = {
    hostId: session.hostId,
    threadId: targetThreadId,
    clientMessageId: run.operationId,
    text: renderedPrompt,
    attachmentIds: [] as string[],
    permissionMode: 'full-access',
    ...(task.model ? { model: task.model } : {}),
    ...(task.effort ? { effort: task.effort } : {}),
  };

  // Submit directly via next-turn first: session.submit() validates full immutable
  // fingerprint against any existing receipt (preventing operationId collision with
  // mismatched text/target) and executes immediately on idle threads.
  try {
    const submitted = (await session.submit({
      ...basePayload,
      mode: 'next-turn',
    })) as unknown as Record<string, unknown>;
    return mapCodexReceiptToDispatchResult(
      targetThreadId,
      submitted,
      sessionTitle,
      run.operationId,
    );
  } catch (error) {
    if (!isCodexPreReceiptRetryableError(error)) {
      throw error;
    }
    const errMessage = error instanceof Error ? error.message : String(error);

    // When a reused Codex thread is actively running another turn, check actual
    // `runtime.generationSettings` before entering Codex's native queue so we never
    // burn clientMessageId on a settings mismatch.
    if (
      reuse &&
      errMessage === '当前任务进行中，请排队或补充指令' &&
      session.capabilities.includes('queue:native') &&
      session.refreshHistory
    ) {
      try {
        const hist = (await session.refreshHistory(targetThreadId, undefined, true)) as {
          runtime?: {
            generationSettings?: {
              permissionMode?: string | null;
              model?: string | null;
              effort?: string | null;
            };
          };
        };
        const gen = hist?.runtime?.generationSettings;
        const canNativeQueue =
          gen?.permissionMode === 'full-access' &&
          (!task.model || gen.model === task.model) &&
          (!task.effort || gen.effort === task.effort);
        if (canNativeQueue) {
          const queued = (await session.submit({
            ...basePayload,
            mode: 'queue',
          })) as unknown as Record<string, unknown>;
          return mapCodexReceiptToDispatchResult(
            targetThreadId,
            queued,
            sessionTitle,
            run.operationId,
          );
        }
      } catch (queueError) {
        if (!isCodexPreReceiptRetryableError(queueError)) {
          throw queueError;
        }
      }
    }

    return {
      state: 'retry_pending',
      threadId: targetThreadId,
      sessionTitle,
      errorCode: 'CODEX_TRANSIENT_BUSY',
      errorMessage: errMessage,
      summary: 'Codex 目标会话或运行时暂忙，等待自动重试投递',
    };
  }
}

export async function inspectScheduledCodex(params: {
  session: CodexScheduledSessionLike;
  task?: ScheduledTaskRecord;
  run: ScheduledTaskRunRecord;
}): Promise<ScheduledUpstreamStatus | null> {
  const { session, task, run } = params;
  let threadId = run.threadId ?? null;
  const isDesktopCreation =
    run.dispatchViaDesktopCreation === true ||
    (!threadId && session.mode === 'desktop-runtime' && task?.sessionMode !== 'reuse');
  const receiptId =
    run.dispatchReceiptId ?? (isDesktopCreation ? `first-${run.operationId}` : run.operationId);

  // Strictly read-only inspection via inspectDesktopCreation() (never queryDesktopCreation(),
  // which can trigger driver.reconcile() -> continueReleased() write side-effects).
  if (isDesktopCreation && session.inspectDesktopCreation) {
    try {
      const creation = await session.inspectDesktopCreation(run.operationId);
      if (creation.threadId && !threadId) {
        threadId = creation.threadId;
      }
      if (creation.phase === 'rejected') {
        return {
          phase: 'failed',
          exactOperationMatch: true,
          threadId,
          errorCode: 'CODEX_DESKTOP_CREATION_REJECTED',
          errorMessage: creation.error || 'Codex 创建对话被拒绝',
          summary: creation.error || 'Codex 创建对话被拒绝',
        };
      }
      if (!threadId) {
        return {
          phase: creation.phase === 'submitted' ? 'running' : 'unknown',
          threadId: null,
        };
      }
    } catch {
      if (!threadId) return null;
    }
  }

  if (!threadId) return null;

  type CodexHistorySnapshot = {
    runtime?: { state?: string; approvals?: unknown[]; turnId?: string | null };
    messages?: Array<{
      role?: string;
      text?: string;
      status?: string;
      runId?: string;
      turnId?: string;
      createdAt?: string;
      updatedAt?: string;
    }>;
  };
  let hist: CodexHistorySnapshot | null = null;
  if (session.refreshHistory) {
    try {
      hist = (await session.refreshHistory(threadId, undefined, true)) as CodexHistorySnapshot;
    } catch {
      hist = null;
    }
  }

  const hasApproval = Array.isArray(hist?.runtime?.approvals) && hist.runtime.approvals.length > 0;
  const runStartMs = Date.parse(run.startedAt ?? run.queuedAt ?? run.scheduledAt);
  const pickSummaryAndFinish = (targetTurnId: string | null) => {
    const messages = hist?.messages ?? [];
    const byTurn = targetTurnId
      ? [...messages]
          .reverse()
          .find(
            (m) =>
              m.role === 'assistant' && (m.runId === targetTurnId || m.turnId === targetTurnId),
          )
      : undefined;
    const lastAssistant = byTurn ?? [...messages].reverse().find((m) => m.role === 'assistant');
    const rawTs = lastAssistant?.updatedAt ?? lastAssistant?.createdAt;
    const updatedMs = rawTs ? Date.parse(rawTs) : NaN;
    const validFinish =
      Number.isFinite(updatedMs) && (!Number.isFinite(runStartMs) || updatedMs >= runStartMs)
        ? rawTs
        : undefined;
    const summaryText =
      byTurn || validFinish
        ? lastAssistant?.text?.trim().slice(0, 220) || 'Codex 定时轮次已结束'
        : 'Codex 定时轮次已结束';
    return { finishedAt: validFinish, summary: summaryText };
  };

  if (session.replyDeliveryStatus) {
    try {
      const delivery = session.replyDeliveryStatus(threadId, receiptId);
      if (delivery.status === 'confirming') {
        return { phase: 'running', threadId, hasPendingApproval: hasApproval };
      }
      if (delivery.status === 'not-accepted') {
        return {
          phase: 'failed',
          exactOperationMatch: true,
          threadId,
          errorCode: 'CODEX_DISPATCH_NOT_ACCEPTED',
          errorMessage: 'Codex 未收到本次投递记录（可能因服务中断），未自动重放',
          summary: 'Codex 未收到本次投递记录，未自动重放',
        };
      }
      if (delivery.status === 'unavailable' || !delivery.receipt) {
        return { phase: 'unknown', threadId, hasPendingApproval: hasApproval };
      }
      const rec = delivery.receipt;
      const rState = typeof rec.state === 'string' ? rec.state : '';
      const recTurnId =
        typeof rec.turnId === 'string'
          ? rec.turnId
          : typeof rec.acceptedTurnId === 'string'
            ? rec.acceptedTurnId
            : (run.turnId ?? null);

      if (rState === 'queued') {
        return { phase: 'queued', threadId, hasPendingApproval: hasApproval };
      }
      if (rState === 'received' || rState === 'submitting') {
        return { phase: 'running', threadId, hasPendingApproval: hasApproval };
      }
      if (rState === 'cancelled' || rState === 'interrupted') {
        const reason =
          typeof rec.error === 'string' && rec.error.trim()
            ? rec.error.trim()
            : rState === 'interrupted'
              ? 'Codex 定时轮次被中断'
              : 'Codex 定时轮次已取消';
        return {
          phase: 'cancelled',
          exactOperationMatch: true,
          threadId,
          turnId: recTurnId,
          errorCode: rState === 'interrupted' ? 'UPSTREAM_INTERRUPTED' : 'UPSTREAM_CANCELLED',
          errorMessage: reason,
          summary: reason,
        };
      }
      if (rState === 'failed') {
        const errText =
          typeof rec.error === 'string' && rec.error.trim()
            ? rec.error.trim()
            : 'Codex 定时轮次执行失败';
        return {
          phase: 'failed',
          exactOperationMatch: true,
          threadId,
          turnId: recTurnId,
          errorCode: 'CODEX_SUBMIT_FAILED',
          errorMessage: errText,
          summary: errText,
        };
      }
      if (rState === 'uncertain') {
        return { phase: 'unknown', threadId, turnId: recTurnId, hasPendingApproval: hasApproval };
      }
      if (rState === 'completed') {
        const { finishedAt, summary } = pickSummaryAndFinish(recTurnId);
        return {
          phase: 'completed',
          exactOperationMatch: true,
          threadId,
          turnId: recTurnId,
          hasPendingApproval: hasApproval,
          ...(finishedAt ? { finishedAt } : {}),
          summary,
        };
      }
      // Receipt is 'submitted' / 'running': only treat idle thread as completed when
      // this exact receipt already has a bound turnId.
      if (hist?.runtime?.state === 'idle' && recTurnId) {
        const { finishedAt, summary } = pickSummaryAndFinish(recTurnId);
        return {
          phase: 'completed',
          exactOperationMatch: true,
          threadId,
          turnId: recTurnId,
          hasPendingApproval: hasApproval,
          ...(finishedAt ? { finishedAt } : {}),
          summary,
        };
      }
      return {
        phase: hist?.runtime?.state === 'running' || rState === 'submitted' ? 'running' : 'unknown',
        threadId,
        turnId:
          recTurnId ?? (hist?.runtime?.state === 'running' ? (hist.runtime.turnId ?? null) : null),
        hasPendingApproval: hasApproval,
      };
    } catch {
      return { phase: 'unknown', threadId, hasPendingApproval: hasApproval };
    }
  }

  return { phase: 'unknown', threadId, hasPendingApproval: hasApproval };
}

export async function cancelScheduledCodexQueue(params: {
  session: CodexScheduledSessionLike;
  run: ScheduledTaskRunRecord;
}): Promise<boolean> {
  const { session, run } = params;
  const threadId = run.threadId;
  const receiptId = run.dispatchReceiptId ?? run.operationId;
  if (!threadId || !session.cancelQueue) return true;
  if (!session.ready) return false;
  try {
    const res = (await session.cancelQueue(threadId, receiptId)) as
      { ok?: boolean } | undefined | null;
    if (res && typeof res === 'object' && 'ok' in res) {
      return res.ok === true;
    }
    return true;
  } catch (error) {
    const status = (error as { status?: unknown })?.status;
    if ((status === 404 || status === 409) && session.replyDeliveryStatus) {
      try {
        const delivery = session.replyDeliveryStatus(threadId, receiptId);
        if (delivery.status === 'not-accepted') return true;
        if (delivery.status === 'accepted' && delivery.receipt) {
          const st = typeof delivery.receipt.state === 'string' ? delivery.receipt.state : '';
          return st !== 'queued';
        }
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function findLocalEasyWorkPeer(registry: UnifiedPeerRegistry) {
  const ewPeers = registry
    .listPeers()
    .filter((p) => p.agentId === 'easywork' && p.authorizationStatus === 'authorized');
  return ewPeers.find((p) => p.routes.some((r) => isLoopbackEndpoint(r.endpoint))) ?? null;
}

export interface EasyWorkClientDeps {
  registry?: UnifiedPeerRegistry;
  sendMessage?: typeof sendEasyWorkMessage;
  createThread?: typeof createEasyWorkThread;
  fetchHistory?: typeof fetchEasyWorkHistory;
  fetchReceipt?: typeof fetchEasyWorkReceipt;
  cancelQueue?: typeof cancelEasyWorkQueue;
}

export async function dispatchScheduledEasyWork(params: {
  task: ScheduledTaskRecord;
  run: ScheduledTaskRunRecord;
  renderedPrompt: string;
  deps?: EasyWorkClientDeps;
}): Promise<ScheduledDispatchResult> {
  const { task, run, renderedPrompt, deps } = params;
  const sessionTitle = run.sessionTitle ?? `[定时] ${task.name}`;

  const registry = deps?.registry ?? new UnifiedPeerRegistry();
  const ewPeer = findLocalEasyWorkPeer(registry);
  if (!ewPeer) {
    return {
      state: 'failed',
      errorCode: 'EASYWORK_PEER_NOT_PAIRED',
      errorMessage: '本机尚未配对本地 EasyWork，请先在 Host Manager 或 CLI 完成本机 EasyWork 配对',
    };
  }

  const sendFn = deps?.sendMessage ?? sendEasyWorkMessage;
  const createFn = deps?.createThread ?? createEasyWorkThread;
  const reuse = task.sessionMode === 'reuse' && Boolean(task.threadId);

  if (reuse && task.threadId) {
    const res = (await sendFn(registry, ewPeer.id, {
      threadId: task.threadId,
      text: renderedPrompt,
      operationId: run.operationId,
      mode: 'auto',
      permissionMode: 'allow_all',
      loopbackOnly: true,
      ...(task.model ? { model: task.model } : {}),
      ...(task.effort ? { effort: task.effort } : {}),
    })) as unknown as Record<string, unknown>;

    const deliveryStatus = typeof res.deliveryStatus === 'string' ? res.deliveryStatus : '';
    const inner = isObjectRecord(res.result) ? res.result : null;
    const innerState = (
      typeof inner?.state === 'string'
        ? inner.state
        : typeof inner?.status === 'string'
          ? inner.status
          : ''
    ).toLowerCase();
    const runId =
      (typeof inner?.runId === 'string' && inner.runId ? inner.runId : null) ??
      (typeof inner?.turnId === 'string' && inner.turnId ? inner.turnId : null) ??
      (typeof inner?.id === 'string' && inner.id ? inner.id : null) ??
      (typeof res.turnId === 'string' && res.turnId ? res.turnId : null);

    if (
      deliveryStatus === 'failed' ||
      innerState === 'failed' ||
      innerState === 'rejected' ||
      innerState === 'error'
    ) {
      const errMsg =
        typeof inner?.error === 'string' && inner.error.trim()
          ? inner.error.trim()
          : 'EasyWork 拒绝投递或投递失败';
      return {
        state: 'failed',
        threadId: task.threadId,
        turnId: runId,
        dispatchReceiptId: run.operationId,
        sessionTitle,
        errorCode: 'EASYWORK_DELIVERY_FAILED',
        errorMessage: errMsg,
        summary: errMsg,
      };
    }
    if (innerState === 'cancelled' || innerState === 'canceled' || innerState === 'interrupted') {
      return {
        state: 'cancelled',
        threadId: task.threadId,
        turnId: runId,
        dispatchReceiptId: run.operationId,
        sessionTitle,
        errorCode: 'UPSTREAM_CANCELLED',
        errorMessage: 'EasyWork 定时轮次已取消',
        summary: 'EasyWork 定时轮次已取消',
      };
    }
    const isQueued =
      innerState === 'queued' ||
      inner?.queued === true ||
      inner?.queuePresent === true ||
      (typeof inner?.queueSource === 'string' && inner.queueSource.length > 0 && !runId);
    return {
      state: isQueued ? 'queued' : 'running',
      threadId: task.threadId,
      turnId: runId,
      dispatchReceiptId: run.operationId,
      sessionTitle,
      ...(deliveryStatus === 'uncertain' ? { summary: 'EasyWork 投递结果待确认' } : {}),
    };
  }

  const created = (await createFn(registry, ewPeer.id, {
    ...(task.projectId ? { projectId: task.projectId } : {}),
    text: renderedPrompt,
    operationId: run.operationId,
    permissionMode: 'allow_all',
    loopbackOnly: true,
    ...(task.model ? { model: task.model } : {}),
    ...(task.effort ? { effort: task.effort } : {}),
  })) as unknown as Record<string, unknown>;

  const createdThreadId = typeof created.threadId === 'string' ? created.threadId : null;
  const turnObj = isObjectRecord(created.turn) ? created.turn : null;
  const turnState = (
    typeof turnObj?.state === 'string'
      ? turnObj.state
      : typeof turnObj?.status === 'string'
        ? turnObj.status
        : ''
  ).toLowerCase();
  const runId =
    (typeof turnObj?.runId === 'string' && turnObj.runId ? turnObj.runId : null) ??
    (typeof turnObj?.turnId === 'string' && turnObj.turnId ? turnObj.turnId : null) ??
    (typeof turnObj?.id === 'string' && turnObj.id ? turnObj.id : null) ??
    (typeof created.turnId === 'string' && created.turnId ? created.turnId : null);
  const receiptId =
    typeof created.sendOperationId === 'string' ? created.sendOperationId : run.operationId;
  const deliveryStatus = typeof created.deliveryStatus === 'string' ? created.deliveryStatus : '';

  if (
    deliveryStatus === 'failed' ||
    turnState === 'failed' ||
    turnState === 'rejected' ||
    turnState === 'error'
  ) {
    return {
      state: 'failed',
      threadId: createdThreadId,
      turnId: runId,
      dispatchReceiptId: receiptId,
      sessionTitle,
      errorCode: 'EASYWORK_DELIVERY_FAILED',
      errorMessage: 'EasyWork 新建会话首条消息投递失败',
      summary: 'EasyWork 新建会话首条消息投递失败',
    };
  }

  const isQueued =
    turnState === 'queued' || turnObj?.queued === true || turnObj?.queuePresent === true;
  return {
    state: isQueued ? 'queued' : 'running',
    threadId: createdThreadId,
    turnId: runId,
    dispatchReceiptId: receiptId,
    sessionTitle,
  };
}

export async function inspectScheduledEasyWork(params: {
  run: ScheduledTaskRunRecord;
  deps?: EasyWorkClientDeps;
}): Promise<ScheduledUpstreamStatus | null> {
  const { run, deps } = params;
  const threadId = run.threadId;
  if (!threadId) return null;

  const registry = deps?.registry ?? new UnifiedPeerRegistry();
  const ewPeer = findLocalEasyWorkPeer(registry);
  if (!ewPeer) return null;

  const fetchHistoryFn = deps?.fetchHistory ?? fetchEasyWorkHistory;
  const fetchReceiptFn = deps?.fetchReceipt ?? fetchEasyWorkReceipt;
  const receiptId = run.dispatchReceiptId ?? run.operationId;

  // Parse real EWDAP/1 `command/status` + `queue/status` wire shapes:
  // - command/status: { state, method, threadId, response?: { ok, result?: { state, runId, queueSource } } }
  //   Note: outer `command.state === 'completed'` ONLY means the RPC finished (submitted/queued),
  //   NEVER that the model turn completed!
  // - queue/status: { clientMessageId, threadId, state, queuePresent, runId }
  let outerCmdState = '';
  let cmdOk: boolean | undefined;
  let cmdResultState = '';
  let queueState = '';
  let queuePresent = false;
  let receiptRunId: string | null = null;
  let rpcConfirmedSubmitted = false;

  try {
    const receiptRes = (await fetchReceiptFn(registry, ewPeer.id, {
      operationId: receiptId,
      threadId,
      loopbackOnly: true,
    })) as unknown as Record<string, unknown>;
    const cmdObj = isObjectRecord(receiptRes.command) ? receiptRes.command : null;
    const queueObj = isObjectRecord(receiptRes.queue) ? receiptRes.queue : null;
    if (cmdObj) {
      outerCmdState = (
        typeof cmdObj.state === 'string'
          ? cmdObj.state
          : typeof cmdObj.status === 'string'
            ? cmdObj.status
            : ''
      ).toLowerCase();
      const respObj = isObjectRecord(cmdObj.response) ? cmdObj.response : null;
      if (respObj && typeof respObj.ok === 'boolean') cmdOk = respObj.ok;
      const resultObj =
        respObj && isObjectRecord(respObj.result)
          ? respObj.result
          : isObjectRecord(cmdObj.result)
            ? cmdObj.result
            : null;
      if (resultObj) {
        cmdResultState = (
          typeof resultObj.state === 'string'
            ? resultObj.state
            : typeof resultObj.status === 'string'
              ? resultObj.status
              : ''
        ).toLowerCase();
        receiptRunId =
          (typeof resultObj.runId === 'string' && resultObj.runId ? resultObj.runId : null) ??
          (typeof resultObj.turnId === 'string' && resultObj.turnId ? resultObj.turnId : null);
      } else {
        receiptRunId =
          (typeof cmdObj.runId === 'string' && cmdObj.runId ? cmdObj.runId : null) ??
          (typeof cmdObj.turnId === 'string' && cmdObj.turnId ? cmdObj.turnId : null);
      }
      if (
        outerCmdState === 'completed' &&
        cmdOk !== false &&
        (Boolean(receiptRunId) ||
          cmdResultState === 'submitted' ||
          cmdResultState === 'running' ||
          cmdResultState === 'completed')
      ) {
        rpcConfirmedSubmitted = true;
      }
    }
    if (queueObj) {
      queueState = (
        typeof queueObj.state === 'string'
          ? queueObj.state
          : typeof queueObj.status === 'string'
            ? queueObj.status
            : ''
      ).toLowerCase();
      queuePresent = queueObj.queuePresent === true || queueObj.queued === true;
      if (!receiptRunId) {
        receiptRunId =
          (typeof queueObj.runId === 'string' && queueObj.runId ? queueObj.runId : null) ??
          (typeof queueObj.turnId === 'string' && queueObj.turnId ? queueObj.turnId : null);
      }
    }
  } catch {
    /* Older EasyWork versions may not expose command/status; fall through carefully. */
  }

  // 1. Queued state takes strict priority: never bind an unrelated active turn or seal on idle!
  if (
    queuePresent ||
    queueState === 'queued' ||
    (cmdResultState === 'queued' &&
      !receiptRunId &&
      queueState !== 'cancelled' &&
      queueState !== 'failed')
  ) {
    return { phase: 'queued', threadId };
  }

  // 2. Explicit terminal failure / cancellation from receipt or queue/status.
  if (
    queueState === 'cancelled' ||
    queueState === 'canceled' ||
    queueState === 'interrupted' ||
    cmdResultState === 'cancelled' ||
    cmdResultState === 'canceled' ||
    cmdResultState === 'interrupted'
  ) {
    return {
      phase: 'cancelled',
      exactOperationMatch: true,
      threadId,
      turnId: receiptRunId ?? run.turnId ?? null,
      errorCode: 'UPSTREAM_CANCELLED',
      errorMessage: 'EasyWork 定时轮次已取消或中断',
      summary: 'EasyWork 定时轮次已取消或中断',
    };
  }
  if (
    (outerCmdState === 'failed' && cmdOk === false) ||
    queueState === 'failed' ||
    cmdResultState === 'failed' ||
    cmdResultState === 'rejected'
  ) {
    return {
      phase: 'failed',
      exactOperationMatch: true,
      threadId,
      turnId: receiptRunId ?? run.turnId ?? null,
      errorCode: 'EASYWORK_RUN_FAILED',
      errorMessage: 'EasyWork 定时轮次执行失败',
      summary: 'EasyWork 定时轮次执行失败',
    };
  }
  if (queueState === 'uncertain' || (outerCmdState === 'uncertain' && !receiptRunId)) {
    return { phase: 'unknown', threadId };
  }

  try {
    const hist = (await fetchHistoryFn(registry, ewPeer.id, {
      threadId,
      limit: 10,
      loopbackOnly: true,
    })) as unknown as {
      state?: string;
      requiresAction?: boolean | null;
      pendingApproval?: unknown;
      pendingApprovalCount?: number | null;
      pendingQuestionCount?: number | null;
      activeTurn?: { id?: string; status?: string } | null;
      messages?: Array<{ role?: string; text?: string; status?: string; runId?: string }>;
    };

    const topState = typeof hist?.state === 'string' ? hist.state.toLowerCase() : 'unknown';
    const hasApproval =
      Boolean(hist?.pendingApproval) ||
      (typeof hist?.pendingApprovalCount === 'number' && hist.pendingApprovalCount > 0) ||
      (typeof hist?.pendingQuestionCount === 'number' && hist.pendingQuestionCount > 0) ||
      hist?.requiresAction === true;
    const activeTurnId = typeof hist?.activeTurn?.id === 'string' ? hist.activeTurn.id : null;
    const effectiveRunId = receiptRunId ?? run.turnId ?? null;
    const messages = hist?.messages ?? [];
    const matchedAssistant = effectiveRunId
      ? [...messages].reverse().find((m) => m.role === 'assistant' && m.runId === effectiveRunId)
      : undefined;

    // If our exact runId already produced a terminal assistant message, honor its status.
    if (matchedAssistant && matchedAssistant.status && matchedAssistant.status !== 'inProgress') {
      const msgStatus = matchedAssistant.status.toLowerCase();
      if (msgStatus === 'failed' || msgStatus === 'error') {
        return {
          phase: 'failed',
          exactOperationMatch: true,
          threadId,
          turnId: effectiveRunId,
          errorCode: 'EASYWORK_RUN_FAILED',
          errorMessage: 'EasyWork 定时轮次执行失败',
          summary: matchedAssistant.text?.trim().slice(0, 220) || 'EasyWork 定时轮次执行失败',
        };
      }
      if (msgStatus === 'cancelled' || msgStatus === 'canceled' || msgStatus === 'interrupted') {
        return {
          phase: 'cancelled',
          exactOperationMatch: true,
          threadId,
          turnId: effectiveRunId,
          errorCode: 'UPSTREAM_CANCELLED',
          errorMessage: 'EasyWork 定时轮次已取消或中断',
          summary: 'EasyWork 定时轮次已取消或中断',
        };
      }
      if (topState === 'idle' || activeTurnId !== effectiveRunId) {
        return {
          phase: 'completed',
          exactOperationMatch: true,
          threadId,
          turnId: effectiveRunId,
          hasPendingApproval: hasApproval,
          summary: matchedAssistant.text?.trim().slice(0, 220) || 'EasyWork 定时轮次已结束',
        };
      }
    }

    // Handle terminal thread states from easyWorkAttention (failed / cancelled / interrupted).
    if (topState === 'failed' && effectiveRunId) {
      return {
        phase: 'failed',
        exactOperationMatch: true,
        threadId,
        turnId: effectiveRunId,
        errorCode: 'EASYWORK_RUN_FAILED',
        errorMessage: 'EasyWork 定时轮次执行失败',
        summary: 'EasyWork 定时轮次执行失败',
      };
    }
    if (
      (topState === 'cancelled' || topState === 'canceled' || topState === 'interrupted') &&
      effectiveRunId
    ) {
      return {
        phase: 'cancelled',
        exactOperationMatch: true,
        threadId,
        turnId: effectiveRunId,
        errorCode: 'UPSTREAM_CANCELLED',
        errorMessage: 'EasyWork 定时轮次已取消或中断',
        summary: 'EasyWork 定时轮次已取消或中断',
      };
    }

    if (
      topState === 'running' ||
      topState === 'busy' ||
      topState === 'inprogress' ||
      topState === 'waiting-for-approval' ||
      Boolean(activeTurnId)
    ) {
      // Never attach an unrelated activeTurnId to this run if we haven't confirmed it belongs to us.
      const boundTurnId = effectiveRunId ?? (rpcConfirmedSubmitted ? activeTurnId : null);
      return {
        phase: effectiveRunId || rpcConfirmedSubmitted ? 'running' : 'unknown',
        threadId,
        turnId: boundTurnId,
        hasPendingApproval: hasApproval,
      };
    }

    if (topState === 'idle') {
      // Only conclude completed when we have positive confirmation of this operation's runId
      // (never seal an uncertain/unconfirmed dispatch with a previous turn's reply!).
      if (!effectiveRunId) {
        return { phase: 'unknown', threadId, hasPendingApproval: hasApproval };
      }
      return {
        phase: 'completed',
        exactOperationMatch: true,
        threadId,
        turnId: effectiveRunId,
        hasPendingApproval: hasApproval,
        summary: matchedAssistant?.text?.trim().slice(0, 220) || 'EasyWork 定时轮次已结束',
      };
    }

    return {
      phase: 'unknown',
      threadId,
      turnId: effectiveRunId,
      hasPendingApproval: hasApproval,
    };
  } catch {
    return null;
  }
}

export async function cancelScheduledEasyWorkQueue(params: {
  run: ScheduledTaskRunRecord;
  deps?: EasyWorkClientDeps;
}): Promise<boolean> {
  const { run, deps } = params;
  const threadId = run.threadId;
  if (!threadId) return true;
  const registry = deps?.registry ?? new UnifiedPeerRegistry();
  const ewPeer = findLocalEasyWorkPeer(registry);
  if (!ewPeer) return false;
  const cancelFn = deps?.cancelQueue ?? cancelEasyWorkQueue;
  const fetchReceiptFn = deps?.fetchReceipt ?? fetchEasyWorkReceipt;
  const receiptId = run.dispatchReceiptId ?? run.operationId;
  try {
    const res = await cancelFn(registry, ewPeer.id, {
      threadId,
      messageId: receiptId,
      loopbackOnly: true,
    });
    if (res.cancelled) return true;
  } catch {
    /* Fall through to verify whether item is still present in queue. */
  }
  try {
    const receiptRes = (await fetchReceiptFn(registry, ewPeer.id, {
      operationId: receiptId,
      threadId,
      loopbackOnly: true,
    })) as unknown as Record<string, unknown>;
    const queueObj = isObjectRecord(receiptRes.queue) ? receiptRes.queue : null;
    if (!queueObj) return false;
    const st = (
      typeof queueObj.state === 'string'
        ? queueObj.state
        : typeof queueObj.status === 'string'
          ? queueObj.status
          : ''
    ).toLowerCase();
    return queueObj.queuePresent !== true && st !== 'queued';
  } catch {
    return false;
  }
}
