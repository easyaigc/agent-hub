// Only the Sidecar sees native trajectory data. All interaction IDs bind the
// request, not merely its position (another permission can reuse the step).
import { createHash } from 'node:crypto';
import {
  machineRuntimeTargetKey,
  type RuntimeTarget,
  type AgentApproval,
} from '@codex-manage/protocol';
import { BridgeError, uuid } from './bridge.js';

type Dict = Record<string, unknown>;
export const record = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length <= max && !!v.trim() && !v.includes('\0');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    record(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  );
}
export function digest(v: unknown) {
  return createHash('sha256').update(canonical(v)).digest('hex');
}
interface Question {
  question: string;
  options: { id: string; text: string }[];
  isMultiSelect?: boolean;
}
export interface Waiting {
  threadId: string;
  trajectoryId: string;
  stepIndex: number;
  fingerprint: string;
  requestDigest: string;
  completedCount: number;
  request:
    | { askQuestion: { questions: Question[] } }
    | {
        permission: {
          resource: { action: string; target: string };
          reason?: string;
          shellName?: string;
        };
      };
}
export interface Answer {
  decision: string;
  answers: Record<string, string[]>;
}
export function steps(raw: unknown) {
  return record(raw) ? list(raw.steps).filter(record) : [];
}
function source(step: Dict) {
  const meta = step.metadata;
  const from = record(meta) ? meta.sourceTrajectoryStepInfo : null;
  return record(from) ? from : {};
}
function validQuestion(v: unknown): v is Question {
  if (
    !record(v) ||
    !text(v.question, 4096) ||
    (v.isMultiSelect !== undefined && typeof v.isMultiSelect !== 'boolean') ||
    (v.options !== undefined && !Array.isArray(v.options)) ||
    v.selectedOptionIds !== undefined ||
    v.writeInResponse !== undefined ||
    v.skipped
  )
    return false;
  const ids = new Set(),
    labels = new Set();
  const opts = list(v.options);
  return (
    opts.length <= 64 &&
    opts.every((opt) => {
      if (
        !record(opt) ||
        !text(opt.id, 256) ||
        !text(opt.text, 1024) ||
        ids.has(opt.id) ||
        labels.has(opt.text)
      )
        return false;
      ids.add(opt.id);
      labels.add(opt.text);
      return true;
    })
  );
}
export function waiting(threadId: string, step: Dict): Waiting | undefined {
  const { trajectoryId, cascadeId, stepIndex } = source(step);
  const requested = step.requestedInteraction;
  if (
    !uuid(threadId) ||
    threadId !== cascadeId ||
    !uuid(trajectoryId) ||
    typeof stepIndex !== 'number' ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0 ||
    step.status !== 'CORTEX_STEP_STATUS_WAITING' ||
    !record(requested) ||
    Object.keys(requested).length !== 1 ||
    Buffer.byteLength(JSON.stringify(requested)) > 48 * 1024
  )
    return;
  const meta = record(step.metadata) ? step.metadata : {};
  const toolId = record(meta.toolCall) ? meta.toolCall.id : undefined;
  const identity = {
    threadId,
    trajectoryId,
    stepIndex,
    requestDigest: digest(requested),
    completedCount: list(step.completedInteractions).length,
    fingerprint: digest([
      trajectoryId,
      stepIndex,
      meta.executionId,
      toolId,
      requested,
      list(step.completedInteractions).length,
    ]),
  };
  const ask = requested.askQuestion;
  if (
    step.type === 'CORTEX_STEP_TYPE_ASK_QUESTION' &&
    record(ask) &&
    Array.isArray(ask.questions) &&
    ask.questions.length > 0 &&
    ask.questions.length <= 16 &&
    ask.questions.every(validQuestion)
  ) {
    const questions = ask.questions.map((q) => ({
      question: q.question,
      options: (q.options ?? []).map(({ id, text }) => ({ id, text })),
      ...(q.isMultiSelect ? { isMultiSelect: true } : {}),
    }));
    return { ...identity, request: { askQuestion: { questions } } };
  }
  const p = requested.permission;
  if (
    !record(p) ||
    !record(p.resource) ||
    !text(p.resource.action, 80) ||
    !text(p.resource.target, 8192) ||
    p.onceCoversTask === true ||
    p.workflowCall !== undefined ||
    (p.approvalScopeFilter !== undefined &&
      (!Array.isArray(p.approvalScopeFilter) ||
        !p.approvalScopeFilter.includes('PERMISSION_SCOPE_ONCE')))
  )
    return;
  const { action, target } = p.resource;
  // No command editing, remembered grants or scope escalation. Decline to
  // project ambiguous or hidden targets instead of truncating what is approved.
  if (
    !['command', 'read_file', 'write_file', 'edit_file', 'list_dir'].includes(action) ||
    /[\u202a-\u202e\u2066-\u2069]/u.test(target)
  )
    return;
  return {
    ...identity,
    request: {
      permission: {
        resource: { action, target },
        ...(text(p.reason, 2048) ? { reason: p.reason } : {}),
        ...(text(p.shellName, 64) ? { shellName: p.shellName } : {}),
      },
    },
  };
}
export function approval(item: Waiting, target: RuntimeTarget): AgentApproval {
  // One immutable decision slot per interaction across devices and reconnects.
  const h = digest([machineRuntimeTargetKey(target), item.threadId, item.fingerprint]);
  const id = [
    h.slice(0, 8),
    h.slice(8, 12),
    '8' + h.slice(13, 16),
    'a' + h.slice(17, 20),
    h.slice(20, 32),
  ].join('-');
  const base = { id, threadId: item.threadId, runId: item.trajectoryId, target };
  if ('permission' in item.request) {
    const { resource, reason, shellName } = item.request.permission;
    return {
      ...base,
      kind: 'permission',
      title: '工具请求一次性权限',
      detail: [resource.action, shellName, resource.target, reason].filter(Boolean).join('\n'),
      decisions: ['approve', 'deny'],
      questions: [],
    };
  }
  return {
    ...base,
    kind: 'question',
    title: '请回答以下问题',
    detail: '',
    decisions: ['answer'],
    questions: item.request.askQuestion.questions.map((q, i) => ({
      id: 'q' + i,
      question: q.question,
      options: q.options.map((o) => ({ label: o.text, description: '' })),
      multiple: q.isMultiSelect === true,
      custom: true,
    })),
  };
}
export function interaction(item: Waiting, { decision, answers }: Answer) {
  const invalid = (): never => {
    throw new BridgeError(400, 'Invalid Antigravity approval decision');
  };
  const base = { trajectoryId: item.trajectoryId, stepIndex: item.stepIndex };
  if ('permission' in item.request) {
    if (!['approve', 'deny'].includes(decision) || Object.keys(answers).length) return invalid();
    return {
      ...base,
      permission: { allow: decision === 'approve', scope: 'PERMISSION_SCOPE_ONCE' },
    };
  }
  const { questions } = item.request.askQuestion;
  if (decision !== '' || Object.keys(answers).length !== questions.length) return invalid();
  const responses = questions.map((q, i) => {
    const values = answers['q' + i];
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > q.options.length + 1 ||
      new Set(values).size !== values.length
    )
      return invalid();
    const ids: string[] = [];
    let writeInResponse: string | undefined;
    for (const v of values) {
      if (!text(v, 8192)) return invalid();
      const opt = q.options.find((o) => o.text === v);
      if (opt) ids.push(opt.id);
      else if (writeInResponse === undefined) writeInResponse = v;
      else return invalid();
    }
    if (!q.isMultiSelect && ids.length > 1) return invalid();
    return {
      question: q.question,
      ...(q.options.length ? { options: q.options } : {}),
      ...(q.isMultiSelect ? { isMultiSelect: true } : {}),
      ...(ids.length ? { selectedOptionIds: ids } : {}),
      ...(writeInResponse ? { writeInResponse } : {}),
    };
  });
  return { ...base, askQuestion: { responses } };
}
export function completed(item: Waiting, answer: Answer, raw: unknown) {
  const expected = interaction(item, answer);
  return steps(raw).some((step) => {
    const from = source(step);
    if (
      from.cascadeId !== item.threadId ||
      from.trajectoryId !== item.trajectoryId ||
      from.stepIndex !== item.stepIndex
    )
      return false;
    // Only the next response to this exact native request can settle the
    // decision. A single step can ask for more than one identical permission.
    const entry = list(step.completedInteractions)[item.completedCount];
    if (
      !record(entry) ||
      !record(entry.request) ||
      digest(entry.request) !== item.requestDigest ||
      !record(entry.response)
    )
      return false;
    const r = entry.response;
    if (r.trajectoryId !== item.trajectoryId || r.stepIndex !== item.stepIndex || r.timedOut)
      return false;
    if ('permission' in expected) {
      const p = r.permission;
      // ProtoJSON elides false. An absent permission message is never a denial.
      return (
        record(p) &&
        p.scope === expected.permission.scope &&
        (expected.permission.allow ? p.allow === true : p.allow === false || p.allow === undefined)
      );
    }
    return (
      record(r.askQuestion) &&
      !r.askQuestion.cancelled &&
      canonical(r.askQuestion.responses) === canonical(expected.askQuestion.responses)
    );
  });
}
