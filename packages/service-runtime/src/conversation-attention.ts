// A waiting-for-approval state can also mean a synchronous question. Async
// questions, on the other hand, can outlive the turn. Keep state and requests separate.
export interface PendingApproval {
  requestId: string;
  turnId?: string;
  title?: string;
  detail?: string;
  decisions?: string[];
  decisionLabels?: Record<string, string>;
}

export interface Question {
  id: string;
  question: string;
  options: { label: string; description: string }[];
  multiple?: boolean;
  custom?: boolean;
  isSecret?: boolean;
}

export interface PendingQuestion {
  requestId: string;
  turnId?: string;
  async: boolean;
  questions: Question[];
  questionCount: number;
  serverRequestId?: string;
  sessionId?: string;
  runId?: string;
  threadId?: string;
}

export function actionError(code: string, message = code) {
  return Object.assign(new Error(message), { code });
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseQuestions(raw: unknown, key: 'id' | 'header'): Question[] {
  if (!Array.isArray(raw)) return [];
  const questions: Question[] = [];
  for (const item of raw) {
    if (!record(item)) return [];
    const id = item[key];
    if (
      typeof id !== 'string' ||
      !id ||
      typeof item.question !== 'string' ||
      !item.question ||
      questions.some((q) => q.id === id)
    )
      return [];
    const options: Question['options'] = [];
    if (item.options != null && !Array.isArray(item.options)) return [];
    for (const option of item.options ?? []) {
      if (!record(option) || typeof option.label !== 'string') return [];
      options.push({
        label: option.label,
        description: typeof option.description === 'string' ? option.description : '',
      });
    }
    questions.push({
      id,
      question: item.question,
      options,
      ...(typeof item.multiple === 'boolean' ? { multiple: item.multiple } : {}),
      ...(typeof item.custom === 'boolean' ? { custom: item.custom } : {}),
      ...(typeof item.isSecret === 'boolean' ? { isSecret: item.isSecret } : {}),
    });
  }
  return questions;
}

export function conversationAttention(
  pendingApprovals: PendingApproval[],
  pendingQuestions: PendingQuestion[],
  known: boolean,
  waiting = false,
  asyncCount = 0,
) {
  const missing = Math.max(0, asyncCount - pendingQuestions.filter((q) => q.async).length);
  const approvals = pendingApprovals.length;
  const questions = pendingQuestions.length + missing;
  const unresolved = waiting && !approvals && !pendingQuestions.some((q) => !q.async);
  const complete = known && !unresolved && !missing;
  const needs = !!(approvals || questions || waiting);
  const attention = [
    ...(approvals ? [`待审批 ${approvals} 项`] : []),
    ...(questions ? [`待回答 ${questions} 组问题`] : []),
    ...(unresolved ? ['正在等待审批或回答'] : []),
    ...(!complete ? ['待办信息不完整，请核对原会话'] : []),
  ];
  return {
    attention: needs
      ? '🔴 需要处理 · ' + attention.join(' · ')
      : complete
        ? '无待审批或待回答问题'
        : '⚠️ 待办状态未知，请核对原会话',
    requiresAction: needs ? true : complete ? false : null,
    pendingApprovalCount: approvals || (complete ? 0 : null),
    pendingQuestionCount: questions || (complete ? 0 : null),
    pendingDetailsComplete: complete,
    pendingApprovals,
    pendingQuestions,
  };
}

export type ConversationAttention = ReturnType<typeof conversationAttention>;

export function desktopAttention(
  raw: unknown,
  threadId: string,
  live: boolean,
  waiting = false,
  asyncCount = 0,
) {
  const approvals: PendingApproval[] = [];
  const questions: PendingQuestion[] = [];
  let known = live && Array.isArray(raw);
  for (const item of Array.isArray(raw) ? raw : []) {
    if (
      !record(item) ||
      typeof item.id !== 'string' ||
      !item.id ||
      typeof item.turnId !== 'string' ||
      !item.turnId ||
      (item.threadId !== undefined && item.threadId !== threadId)
    ) {
      known = false;
      continue;
    }
    const base = { requestId: item.id, turnId: item.turnId };
    if (item.kind === 'question') {
      const fields = parseQuestions(item.questions, 'id');
      if (!fields.length) known = false;
      questions.push({
        ...base,
        async: item.interactionMode === 'async',
        questionCount: fields.length,
        questions: fields,
      });
    } else if (item.kind === 'approval' || item.kind === 'permission') {
      const decisions = Array.isArray(item.decisions)
        ? item.decisions.filter((v): v is string => typeof v === 'string')
        : [];
      const labels = item.decisionLabels;
      approvals.push({
        ...base,
        decisions,
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.detail === 'string' ? { detail: item.detail } : {}),
        ...(record(labels)
          ? {
              decisionLabels: Object.fromEntries(
                decisions
                  .filter((d) => typeof labels[d] === 'string')
                  .map((d) => [d, String(labels[d])]),
              ),
            }
          : {}),
      });
    } else known = false;
  }
  return conversationAttention(approvals, questions, known, waiting, asyncCount);
}

export type Answers = Record<string, string[]>;
export type AnswerInput = { text: string } | { answers: Answers };

export function resolveAnswers(request: PendingQuestion, input: AnswerInput): Answers {
  const questions = request.questions;
  if (!questions.length || ('text' in input && questions.length !== 1))
    throw actionError('INVALID_ANSWERS', '多题请用 --answers-json 按题目 ID 提交全部回答');
  const answers = 'text' in input ? { [questions[0]!.id]: [input.text] } : input.answers;
  if (Object.keys(answers).length !== questions.length) throw actionError('INVALID_ANSWERS');
  for (const q of questions) {
    const values = answers[q.id];
    if (
      !Object.hasOwn(answers, q.id) ||
      !Array.isArray(values) ||
      !values.length ||
      values.some((v) => typeof v !== 'string' || !v.trim())
    )
      throw actionError('INVALID_ANSWERS');
    const selected = values.filter((v) => q.options.some((o) => o.label === v));
    if (
      (q.multiple === false && selected.length > 1) ||
      (q.custom === false && selected.length !== values.length)
    )
      throw actionError('INVALID_ANSWERS', '回答不符合此问题的选项规则');
  }
  return answers;
}

export function matchRequest<T extends { requestId: string; turnId?: string }>(
  items: T[],
  requestId: string,
  turnId: string,
): T {
  const matches = items.filter((i) => i.requestId === requestId && i.turnId === turnId);
  if (matches.length !== 1)
    throw actionError('REQUEST_NOT_PENDING', '该轮请求已变化或类型不符，请重新查询 status');
  return matches[0]!;
}

export function listAttention(state: unknown, count?: number, waiting = false) {
  const blocked = waiting || state === 'waiting-for-approval' || state === 'waiting_for_approval';
  if (!blocked && !count) return {};
  return {
    attention:
      '🔴 ' +
      [blocked && '等待审批或回答', count && `待回答 ${count} 组异步问题`]
        .filter(Boolean)
        .join(' · '),
    requiresAction: true,
  };
}
