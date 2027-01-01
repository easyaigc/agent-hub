import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  machineRuntimeTargetKey,
  parseNotificationTarget,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  actionError,
  matchRequest,
  resolveAnswers,
  type AnswerInput,
} from './conversation-attention.js';
import { writeAtomicPrivateFile } from './host-lifecycle.js';
import { assertSafePrivateRead, type UnifiedPeerRegistry } from './peer-registry.js';
import {
  createPeerHttpError,
  executeAuthenticatedPeerRequest,
  fetchPeerAntigravityHistory,
  fetchPeerCodexHistory,
} from './peer-transport.js';

export interface ResponseOptions {
  threadId: string;
  turnId: string;
  requestId: string;
  operationId?: string;
  action: 'approve' | 'deny' | 'answer';
  decision?: string;
  input?: AnswerInput;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// The CLI never persists the user's answer. Publish one immutable digest before
// dispatch so concurrent invocations and transport retries can only read a receipt.
export function responseIntent(
  registry: UnifiedPeerRegistry,
  target: RuntimeTarget,
  options: ResponseOptions,
) {
  const operationId = options.operationId ?? randomUUID();
  if (!uuid.test(operationId)) throw actionError('INVALID_OPERATION_ID');
  const path = join(registry.operationsDir, `response-${operationId}.json`);
  const digest = createHash('sha256')
    .update(JSON.stringify([machineRuntimeTargetKey(target), { operationId, ...options }]))
    .digest('hex');
  function existing() {
    if (!existsSync(path)) return false;
    assertSafePrivateRead(path);
    if (JSON.parse(readFileSync(path, 'utf8')).digest !== digest)
      throw actionError('OPERATION_ID_CONFLICT');
    return true;
  }
  function reserve() {
    const tmp = path + '.' + randomUUID();
    writeAtomicPrivateFile(tmp, JSON.stringify({ version: 1, operationId, digest }));
    try {
      linkSync(tmp, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && existing()) return false;
      throw error;
    } finally {
      unlinkSync(tmp);
    }
  }
  return { operationId, existing, reserve };
}

export function unknownResponse(operationId?: string) {
  return {
    phase: 'outcome-unknown',
    ok: false,
    ...(operationId ? { operationId } : {}),
    hint: '提交结果未知，请核对原请求或回执，不要重新提交。',
  };
}

export async function respondDesktopRequest(
  registry: UnifiedPeerRegistry,
  selector: string,
  agent: 'codex' | 'antigravity',
  options: ResponseOptions | { action: 'approval-status'; threadId: string; operationId: string },
) {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const { hostId } = peer.target;
  const ag = agent === 'antigravity';
  const threadId = ag ? options.threadId.toLowerCase() : options.threadId;
  const history = ag
    ? await fetchPeerAntigravityHistory(registry, peer.id, { conversationId: threadId, limit: 1 })
    : await fetchPeerCodexHistory(registry, peer.id, { threadId, limit: 1 });
  const target = 'conversationId' in history ? history.target : peer.target;
  if (!target || target.agentId !== agent || target.hostId !== hostId)
    throw actionError('TARGET_MISMATCH');
  const base = {
    operation: agent + ':' + options.action,
    hostId,
    ...(ag ? { conversationId: threadId } : { threadId }),
  };
  const targetKey = machineRuntimeTargetKey(target);
  const path = '/v1/antigravity/approvals';
  async function receipt(operationId: string, data?: string) {
    if (!ag || !uuid.test(operationId)) throw actionError('INVALID_OPERATION_ID');
    const qs = new URLSearchParams({ hostId });
    if (!data) {
      qs.set('target', JSON.stringify(target));
      qs.set('threadId', threadId);
      qs.set('operationId', operationId);
    }
    const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
      path: path + '?' + qs.toString(),
      timeoutMs: 12_000,
      ...(data ? { method: 'POST', body: data, allowRouteFailover: false } : { method: 'GET' }),
    });
    if (!data && result.statusCode === 404) return { ...base, ...unknownResponse(operationId) };
    if (result.statusCode !== 200)
      throw createPeerHttpError(
        result.statusCode,
        result.bodyText,
        'APPROVAL_HTTP_' + result.statusCode,
      );
    const r = JSON.parse(result.bodyText);
    if (
      r.operationId !== operationId ||
      r.threadId !== threadId ||
      machineRuntimeTargetKey(parseNotificationTarget(r.target)) !== targetKey ||
      (options.action !== 'approval-status' &&
        (r.approvalId !== options.requestId || r.turnId !== options.turnId))
    )
      throw actionError('RECEIPT_MISMATCH');
    return {
      ...base,
      operationId,
      requestId: r.approvalId,
      turnId: r.turnId,
      phase: r.phase,
      ok: r.phase === 'confirmed' && r.ok === true,
    };
  }
  if (options.action === 'approval-status') return receipt(options.operationId);
  if (!ag && options.operationId)
    throw actionError('INVALID_ARGUMENT', 'Codex 使用请求 ID 和轮次，不支持 --operation-id');
  const intent = ag ? responseIntent(registry, target, options) : undefined;
  if (intent?.existing()) return receipt(intent.operationId);
  if ('ready' in history && (!history.ready || history.canControl === false))
    throw actionError('RUNTIME_UNAVAILABLE');
  const { requestId, turnId } = options;
  let decision = '';
  let answers: Record<string, string[]> = {};
  if (options.action === 'answer') {
    const question = matchRequest(history.pendingQuestions, requestId, turnId);
    if (!options.input) throw actionError('INVALID_ANSWERS');
    answers = resolveAnswers(question, options.input);
  } else {
    const request = matchRequest(history.pendingApprovals, requestId, turnId);
    const positive = ag ? 'approve' : 'accept';
    const negative = ag ? 'deny' : 'decline';
    decision = options.action === 'deny' ? negative : (options.decision ?? positive);
    if (!request.decisions?.includes(decision))
      throw actionError('INVALID_DECISION', '请选择 status 中该请求提供的决定');
  }
  const body = { hostId, threadId, turnId, approvalId: requestId, decision, answers };
  const identity = { ...base, requestId, turnId, ...(decision ? { decision } : {}) };
  if (intent && !intent.reserve()) return receipt(intent.operationId);
  try {
    if (intent)
      return await receipt(
        intent.operationId,
        JSON.stringify({ ...body, target, operationId: intent.operationId, version: 1 }),
      );
    const qs = new URLSearchParams({ target: JSON.stringify(target) });
    const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
      path: '/v1/approvals?' + qs.toString(),
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'x-agent-hub-approvals': 'mcp-v1' },
      timeoutMs: 20_000,
      allowRouteFailover: false,
    });
    if (result.statusCode !== 200)
      throw createPeerHttpError(
        result.statusCode,
        result.bodyText,
        'APPROVAL_HTTP_' + result.statusCode,
      );
    const ok = JSON.parse(result.bodyText).ok;
    return {
      ...identity,
      phase: ok === true ? 'confirmed' : ok === false ? 'rejected' : 'outcome-unknown',
      ok: ok === true,
    };
  } catch (err) {
    const e = err as { statusCode?: number; code?: string };
    if (
      (e.statusCode && e.statusCode < 500) ||
      e.code === 'RECEIPT_MISMATCH' ||
      e.code === 'TLS_CERT_CHANGED'
    )
      throw err;
    return { ...identity, ...unknownResponse(intent?.operationId) };
  }
}
