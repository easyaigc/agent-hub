// Only project allowlisted facts. Native errors can include the full HTTP exchange.
import { record } from './interaction.js';
import { uuid } from './bridge.js';

export const unknownFailure = 'Antigravity 任务失败。请在电脑端查看错误详情。';

function parseRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return record(value) ? value : {};
}

function resetHint(timestamp: unknown, message: string, createdAt?: string) {
  const iso =
    typeof timestamp === 'string' ? timestamp : /resets at ([\dT:.+-]+Z)/i.exec(message)?.[1];
  let time = iso && /^\d{4}-\d\d-\d\dT/.test(iso) ? Date.parse(iso) : NaN;
  if (!Number.isFinite(time) && createdAt) {
    const match =
      /resets? in\s+(?:(\d+)\s*h(?:ours?)?\s*)?(?:(\d+)\s*m(?:inutes?)?\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:econds?)?)?/i.exec(
        message,
      );
    if (match && (match[1] || match[2] || match[3])) {
      const seconds =
        Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
      time = Date.parse(createdAt) + seconds * 1000;
    }
  }
  if (!Number.isFinite(new Date(time).getTime())) return '';
  const local = new Date(time);
  const offset = -local.getTimezoneOffset();
  const clock = new Date(time + offset * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const zone =
    Math.floor(Math.abs(offset) / 60) + ':' + String(Math.abs(offset) % 60).padStart(2, '0');
  return `，预计 ${clock}（UTC${offset >= 0 ? '+' : '-'}${zone}）重置`;
}

function modelName(value: unknown) {
  return typeof value === 'string' && /^[\w.-]{1,96}$/.test(value) ? value : 'Antigravity';
}

export function quotaWarning(body: string) {
  const model = modelName(/^\[quota\]\s+model\s+([\w.-]+)/i.exec(body)?.[1]);
  const remaining = /(\d{1,3}(?:\.\d+)?%) remaining/i.exec(body)?.[1];
  return `${model} ${remaining ? '额度仅剩 ' + remaining : '额度提醒'}${resetHint(undefined, body)}。`;
}

export function failureText(
  message: unknown,
  code?: unknown,
  createdAt?: string,
  info?: Record<string, unknown>,
): string {
  const text = typeof message === 'string' ? message : '';
  const metadata = parseRecord(info?.metadata);
  const reason = info?.reason;
  const status = typeof code === 'number' || typeof code === 'string' ? String(code) : '';
  const model = modelName(metadata.model);
  // A five-hour delay until reset alone does not identify the quota window.
  const fiveHourWindow =
    /\b5[- ]?hours?\s+(?:usage |rolling )?(?:quota|limit|window)|(?:5|五)\s*小时\s*(?:额度|限额|上限|窗口)/i.test(
      text,
    );
  if (
    reason === 'QUOTA_EXHAUSTED' ||
    (fiveHourWindow && /reached|exceeded|exhausted|已达|达到|用尽|耗尽|不足|超出/i.test(text)) ||
    /quota (?:limit |has been )?(?:reached|exceeded|exhausted)|(?:reached|exceeded|exhausted)[^\n]{0,60}quota|quota_exhausted|(?:额度|配额)(?:不足|已用尽|耗尽)|(?:5|五)\s*小时\s*(?:额度|限额|上限)/i.test(
      text,
    )
  ) {
    const window = fiveHourWindow ? '5 小时' : '';
    const reset = resetHint(
      metadata.quotaResetTimeStamp ?? metadata.quotaResetTimestamp,
      text,
      createdAt,
    );
    return `${model} ${window}额度已用尽${reset}。请在额度恢复后再试。`;
  }
  if (reason === 'MODEL_CAPACITY_EXHAUSTED' || /capacity|overloaded|model is busy/i.test(text))
    return `${model} 当前繁忙，请稍后再试。`;
  if (status === '429' || /rate.limit|too many requests|resource.?exhausted/i.test(text))
    return '请求受限，请稍后再试。';
  if (status === '401' || /unauthenticated|sign in|login required|token expired/i.test(text))
    return '登录已失效，请在电脑端重新登录 Antigravity。';
  if (status === '403' || /permission.denied|forbidden|not authorized/i.test(text))
    return '没有访问权限，请在电脑端检查账号和模型权限。';
  if (
    /context (?:length|window)|too many tokens|prompt (?:is )?too long|context_length_exceeded/i.test(
      text,
    )
  )
    return '上下文过长，请精简输入或新建对话。';
  if (status === '413' || /payload too large|request too large/i.test(text))
    return '请求内容过大，请减少输入或附件。';
  if (status === '404' || /model.*(?:not found|unavailable|not supported)/i.test(text))
    return '请求的资源或模型不可用，请在电脑端检查。';
  if (status === '408' || status === '504' || /timed? ?out|deadline.exceeded/i.test(text))
    return '请求超时，请检查电脑网络或服务状态。';
  if (
    /network|connection|broken pipe|EOF|ENOTFOUND|ECONN|dial tcp|TLS handshake|stream reading/i.test(
      text,
    )
  )
    return '电脑与模型服务的连接异常，请检查网络。';
  if (/^5\d\d$/.test(status) || /internal error|service unavailable/i.test(text))
    return '模型服务暂时异常，请稍后再试。';
  if (status === '400' || /invalid.argument/i.test(text))
    return '模型服务拒绝了请求，请检查输入和模型设置。';
  return /^[45]\d\d$/.test(status)
    ? `Antigravity 请求失败（HTTP ${status}），请在电脑端查看详情。`
    : unknownFailure;
}

export interface FailureAnchor {
  conversationId: string;
  stepIndex: number;
  operationId?: string;
  createdAt?: string;
}

// GetCascadeTrajectorySteps returns everything from stepOffset to the present.
// Read complete objects from its top-level steps array, releasing each as we go.
// Returning from the consumer closes the HTTP body before later turns are read.
async function* trajectorySteps(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let cursor = 0;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let first = true;
  let inArray = false;
  const maxStepBytes = 2 * 1024 * 1024;
  for await (const bytes of chunks) {
    pending += decoder.decode(bytes, { stream: true });
    if (!inArray) {
      const bracket = pending.indexOf('[');
      if (bracket < 0) {
        if (pending.length > maxStepBytes) return;
        continue;
      }
      if (!/^\s*\{\s*"steps"\s*:\s*$/.test(pending.slice(0, bracket))) return;
      inArray = true;
      pending = pending.slice(bracket + 1);
    }
    while (cursor < pending.length) {
      const ch = pending[cursor++];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (depth === 0) {
        if (ch === ']') return;
        if (ch !== '{') continue;
        const delimiter = pending.slice(0, cursor - 1).trim();
        if (delimiter !== (first ? '' : ',')) return;
        first = false;
        pending = pending.slice(cursor - 1);
        cursor = 1;
        depth = 1;
      } else if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        const json = pending.slice(0, cursor);
        if (Buffer.byteLength(json) > maxStepBytes) return;
        const step: unknown = JSON.parse(json);
        if (!record(step)) return;
        yield step;
        pending = pending.slice(cursor);
        cursor = 0;
      }
    }
    if (pending.length > maxStepBytes) return;
  }
}

// Require the actual input in the same trajectory. An error on a later turn,
// even immediately after an empty reply, must never be assigned to this input.
export async function terminalFailure(
  chunks: AsyncIterable<Uint8Array>,
  anchor: FailureAnchor,
): Promise<string | undefined> {
  let trajectory: string | undefined;
  for await (const step of trajectorySteps(chunks)) {
    const meta = parseRecord(step.metadata);
    const source = parseRecord(meta.sourceTrajectoryStepInfo);
    const index = source.stepIndex ?? 0;
    if (
      source.cascadeId !== anchor.conversationId ||
      !uuid(source.trajectoryId) ||
      typeof index !== 'number' ||
      !Number.isSafeInteger(index) ||
      index < anchor.stepIndex
    )
      return;
    const user = step.type === 'CORTEX_STEP_TYPE_USER_INPUT';
    const system = step.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE';
    const content = user
      ? parseRecord(step.userInput).userResponse
      : parseRecord(step.systemMessage).systemMessage;
    const marker =
      typeof content === 'string'
        ? /\[Agent Hub operation ([a-f0-9-]{36})\]\s*$/.exec(content)?.[1]
        : undefined;
    if (!trajectory) {
      if (index !== anchor.stepIndex || (!user && !system) || anchor.operationId !== marker) return;
      if (
        !anchor.operationId &&
        (!anchor.createdAt ||
          typeof meta.createdAt !== 'string' ||
          Math.floor(Date.parse(meta.createdAt) / 1000) !==
            Math.floor(Date.parse(anchor.createdAt) / 1000))
      )
        return;
      trajectory = source.trajectoryId;
      continue;
    }
    if (
      trajectory !== source.trajectoryId ||
      index <= anchor.stepIndex ||
      user ||
      (system && marker)
    )
      return;
    if (step.type !== 'CORTEX_STEP_TYPE_ERROR_MESSAGE') continue;
    if (
      step.status &&
      step.status !== 'CORTEX_STEP_STATUS_DONE' &&
      step.status !== 'CORTEX_STEP_STATUS_ERROR'
    )
      continue;
    const native = parseRecord(step.errorMessage);
    if (native.effect !== 'ERROR_EFFECT_TERMINAL' || native.shouldShowUser === false) continue;
    const error = parseRecord(native.error);
    const details = parseRecord(parseRecord(error.details).error).details;
    const info = [error.rpcErrorDetails, details]
      .flatMap((list) => (Array.isArray(list) ? list : []))
      .map(parseRecord)
      .find((item) => item['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo');
    return failureText(
      error.userErrorMessage ?? native.userMessage,
      error.errorCode,
      typeof meta.createdAt === 'string' ? meta.createdAt : undefined,
      info,
    );
  }
}
