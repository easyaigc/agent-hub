export const SCHEDULED_TASKS_CAPABILITY = 'scheduled-tasks:v1' as const;
export const SCHEDULED_TASKS_SCHEMA_VERSION = 1 as const;
export const SCHEDULED_TASK_MAX_PROMPT_BYTES = 8 * 1024;
export const SCHEDULED_TASK_MAX_NAME_CHARS = 160;
export const SCHEDULED_TASK_MAX_SUMMARY_CHARS = 600;
export const SCHEDULED_TASK_DEFAULT_IDLE_WARN_MINUTES = 15;
export const SCHEDULED_TASK_DEFAULT_TIMEOUT_MINUTES = 60;
export const SCHEDULED_TASK_DEFAULT_SLOT_MINUTES = 25;

export type ScheduledTaskAgent = 'codex' | 'antigravity' | 'easywork';
export type ScheduledTaskScheduleKind =
  'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval' | 'once' | 'cron';
export type ScheduledTaskSessionMode = 'new-archive' | 'new-keep' | 'reuse';
export type ScheduledTaskBusyPolicy = 'queue' | 'new-session' | 'skip';
export type ScheduledTaskMissedPolicy = 'skip' | 'run-once';
export type ScheduledTaskCompletionMode = 'auto' | 'explicit';
export type ScheduledTaskTriggerSource =
  'schedule' | 'manual' | 'cli' | 'mobile' | 'missed_recovery';

export type ScheduledTaskRunStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'idle_unreported'
  | 'skipped';

export type ScheduledTaskDurationSource =
  'measured' | 'live' | 'historical_avg' | 'estimated' | 'default_slot';

export interface ScheduledTaskScheduleSpec {
  kind: ScheduledTaskScheduleKind;
  /** Standard 5-field cron (min hour dom month dow) for recurring schedules, or empty for once/interval. */
  cron: string;
  /** IANA timezone or local offset label (default system local). */
  timezone: string;
  /** HH:MM in 24-hour clock for daily/weekdays/weekly/monthly/once. */
  timeHHMM?: string;
  /** 0 (Sun) - 6 (Sat) for weekly. */
  weekday?: number;
  /** 1 - 31 for monthly. */
  dayOfMonth?: number;
  /** Minutes between triggers for interval mode (5 .. 10080). */
  intervalMinutes?: number;
  /** ISO-8601 timestamp for one-shot schedules. */
  onceAt?: string;
  /** Human readable Chinese/short schedule summary. */
  humanSummary: string;
}

export interface ScheduledTaskRunRecord {
  runId: string;
  scheduleId: string;
  operationId: string;
  hostId: string;
  agent: ScheduledTaskAgent;
  triggerSource: ScheduledTaskTriggerSource;
  completionMode: ScheduledTaskCompletionMode;
  status: ScheduledTaskRunStatus;
  scheduledAt: string;
  queuedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  durationSource?: 'measured' | 'live' | 'estimated';
  reportedByAgent?: boolean;
  threadId?: string | null;
  conversationId?: string | null;
  turnId?: string | null;
  sessionTitle?: string | null;
  summary?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  lastUpstreamIdleAt?: string | null;
  updatedAt: string;
}

export interface ScheduledTaskRecord {
  id: string;
  hostId: string;
  hostName: string;
  name: string;
  agent: ScheduledTaskAgent;
  projectId: string | null;
  sessionMode: ScheduledTaskSessionMode;
  threadId: string | null;
  model?: string | null;
  effort?: string | null;
  schedule: ScheduledTaskScheduleSpec;
  prompt: string;
  onBusy: ScheduledTaskBusyPolicy;
  onMissed: ScheduledTaskMissedPolicy;
  completionMode: ScheduledTaskCompletionMode;
  idleWarnMinutes: number;
  timeoutMinutes: number;
  /** Optional user-specified planned/calendar duration in minutes (1..1440); null/omitted uses historical avg or default slot. */
  estimatedDurationMinutes?: number | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  /** Rolling average duration (ms) of up to the last 5 succeeded runs; null if never succeeded. */
  averageDurationMs: number | null;
  lastRun: ScheduledTaskRunRecord | null;
}

export interface ScheduledTasksListSummary {
  total: number;
  enabled: number;
  running: number;
  waiting: number;
  paused: number;
  failed: number;
  idleUnreported: number;
}

export interface ScheduledTasksListResult {
  hostId: string;
  hostName: string;
  engineState: 'running' | 'stopped';
  unattendedMode: true;
  checkedAt: string;
  summary: ScheduledTasksListSummary;
  tasks: readonly ScheduledTaskRecord[];
}

export interface ScheduledTaskCalendarBlock {
  blockId: string;
  kind: 'run' | 'upcoming';
  scheduleId: string;
  runId?: string;
  hostId: string;
  hostName: string;
  agent: ScheduledTaskAgent;
  taskName: string;
  projectId: string | null;
  scheduleSummary: string;
  startAt: string;
  endAt: string;
  durationMs: number;
  durationSource: ScheduledTaskDurationSource;
  status: ScheduledTaskRunStatus | 'scheduled' | 'paused';
  completionMode: ScheduledTaskCompletionMode;
  enabled: boolean;
  summary: string | null;
  errorMessage: string | null;
  threadId?: string | null;
  conversationId?: string | null;
}

export interface ScheduledTasksCalendarResult {
  hostId: string;
  hostName: string;
  range: 'day' | 'week' | 'month';
  from: string;
  to: string;
  checkedAt: string;
  blocks: readonly ScheduledTaskCalendarBlock[];
}

export interface CreateScheduledTaskInput {
  clientOperationId?: string;
  name: string;
  agent: ScheduledTaskAgent;
  projectId?: string | null;
  sessionMode?: ScheduledTaskSessionMode;
  threadId?: string | null;
  model?: string | null;
  effort?: string | null;
  schedule: {
    kind?: ScheduledTaskScheduleKind;
    cron?: string;
    timezone?: string;
    timeHHMM?: string;
    weekday?: number;
    dayOfMonth?: number;
    intervalMinutes?: number;
    onceAt?: string;
  };
  prompt: string;
  onBusy?: ScheduledTaskBusyPolicy;
  onMissed?: ScheduledTaskMissedPolicy;
  completionMode?: ScheduledTaskCompletionMode;
  idleWarnMinutes?: number;
  timeoutMinutes?: number;
  estimatedDurationMinutes?: number | null;
  enabled?: boolean;
}

export interface UpdateScheduledTaskInput {
  name?: string;
  agent?: ScheduledTaskAgent;
  projectId?: string | null;
  sessionMode?: ScheduledTaskSessionMode;
  threadId?: string | null;
  model?: string | null;
  effort?: string | null;
  schedule?: CreateScheduledTaskInput['schedule'];
  prompt?: string;
  onBusy?: ScheduledTaskBusyPolicy;
  onMissed?: ScheduledTaskMissedPolicy;
  completionMode?: ScheduledTaskCompletionMode;
  idleWarnMinutes?: number;
  timeoutMinutes?: number;
  estimatedDurationMinutes?: number | null;
  enabled?: boolean;
}

export interface ReportScheduledTaskRunInput {
  runId: string;
  status: 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
  summary?: string;
  errorCode?: string;
  errorMessage?: string;
  reportedByAgent?: boolean;
}

export interface RunScheduledTaskInput {
  scheduleId: string;
  clientOperationId?: string;
  triggerSource?: ScheduledTaskTriggerSource;
}

const VALID_AGENTS = new Set<ScheduledTaskAgent>(['codex', 'antigravity', 'easywork']);
const VALID_SESSION_MODES = new Set<ScheduledTaskSessionMode>(['new-archive', 'new-keep', 'reuse']);
const VALID_BUSY = new Set<ScheduledTaskBusyPolicy>(['queue', 'new-session', 'skip']);
const VALID_MISSED = new Set<ScheduledTaskMissedPolicy>(['skip', 'run-once']);
const VALID_COMPLETION = new Set<ScheduledTaskCompletionMode>(['auto', 'explicit']);
const VALID_REPORT_STATUS = new Set(['running', 'waiting', 'succeeded', 'failed', 'cancelled']);
const WEEKDAY_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

export function isTerminalScheduledRunStatus(status: ScheduledTaskRunStatus): boolean {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'timed_out' ||
    status === 'skipped'
  );
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  const trimmed = field.trim();
  if (!trimmed) throw new Error('Cron 字段不能为空');
  for (const part of trimmed.split(',')) {
    const [rangeRaw, stepRaw] = part.split('/');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`无效的 Cron 步长: ${part}`);
    }
    let start = min;
    let end = max;
    if (rangeRaw && rangeRaw !== '*') {
      if (rangeRaw.includes('-')) {
        const [sRaw, eRaw] = rangeRaw.split('-');
        start = Number(sRaw);
        end = Number(eRaw);
      } else {
        start = Number(rangeRaw);
        end = stepRaw === undefined ? start : max;
      }
    }
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`无效的 Cron 范围: ${part}`);
    }
    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }
  if (result.size === 0) throw new Error(`无效的 Cron 字段: ${field}`);
  return result;
}

export interface ParsedCronExpression {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export function parseCronExpression(expr: string): ParsedCronExpression {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error('Cron 表达式必须为 5 段（分 时 日 月 周）');
  }
  const [minPart, hourPart, domPart, monthPart, dowPart] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = parseCronField(minPart, 0, 59);
  const hours = parseCronField(hourPart, 0, 23);
  const daysOfMonth = parseCronField(domPart, 1, 31);
  const months = parseCronField(monthPart, 1, 12);
  const rawDow = parseCronField(dowPart, 0, 7);
  const daysOfWeek = new Set<number>();
  for (const d of rawDow) daysOfWeek.add(d === 7 ? 0 : d);
  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: domPart.trim() === '*',
    dowWildcard: dowPart.trim() === '*',
  };
}

export function cronMatchesDate(parsed: ParsedCronExpression, date: Date): boolean {
  if (!parsed.minutes.has(date.getMinutes())) return false;
  if (!parsed.hours.has(date.getHours())) return false;
  if (!parsed.months.has(date.getMonth() + 1)) return false;
  const domMatch = parsed.daysOfMonth.has(date.getDate());
  const dowMatch = parsed.daysOfWeek.has(date.getDay());
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

function parseTimeHHMM(raw: string): { hour: number; minute: number; normalized: string } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!m) throw new Error('触发时间格式须为 HH:MM（24 小时制）');
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error('触发时间超出有效范围（00:00–23:59）');
  }
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function normalizeScheduleSpec(
  raw: CreateScheduledTaskInput['schedule'],
): ScheduledTaskScheduleSpec {
  if (!raw || typeof raw !== 'object') {
    throw new Error('必须提供触发计划 schedule');
  }
  const timezone =
    typeof raw.timezone === 'string' && raw.timezone.trim()
      ? raw.timezone.trim().slice(0, 64)
      : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  const inferredKind: ScheduledTaskScheduleKind =
    raw.kind ??
    (raw.onceAt
      ? 'once'
      : raw.intervalMinutes !== undefined
        ? 'interval'
        : raw.cron
          ? 'cron'
          : 'daily');

  if (inferredKind === 'once') {
    if (typeof raw.onceAt !== 'string' || !Number.isFinite(Date.parse(raw.onceAt))) {
      throw new Error('单次定时必须提供合法 ISO-8601 时间 onceAt');
    }
    const iso = new Date(raw.onceAt).toISOString();
    const d = new Date(iso);
    const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return {
      kind: 'once',
      cron: '',
      timezone,
      onceAt: iso,
      timeHHMM: hhmm,
      humanSummary: `单次 ${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`,
    };
  }

  if (inferredKind === 'interval') {
    const mins = Number(raw.intervalMinutes);
    if (!Number.isInteger(mins) || mins < 5 || mins > 10_080) {
      throw new Error('固定间隔 intervalMinutes 须为 5–10080 之间的整数');
    }
    const humanSummary = mins % 60 === 0 ? `每 ${mins / 60} 小时` : `每 ${mins} 分钟`;
    return {
      kind: 'interval',
      cron: '',
      timezone,
      intervalMinutes: mins,
      humanSummary,
    };
  }

  if (inferredKind === 'cron') {
    if (typeof raw.cron !== 'string' || !raw.cron.trim()) {
      throw new Error('自定义 Cron 模式必须提供 5 段 cron 表达式');
    }
    parseCronExpression(raw.cron);
    const cron = raw.cron.trim().replace(/\s+/g, ' ');
    return {
      kind: 'cron',
      cron,
      timezone,
      humanSummary: describeCronBrief(cron),
    };
  }

  const time = parseTimeHHMM(raw.timeHHMM ?? '09:00');
  if (inferredKind === 'daily') {
    const cron = `${time.minute} ${time.hour} * * *`;
    return {
      kind: 'daily',
      cron,
      timezone,
      timeHHMM: time.normalized,
      humanSummary: `每天 ${time.normalized}`,
    };
  }
  if (inferredKind === 'weekdays') {
    const cron = `${time.minute} ${time.hour} * * 1-5`;
    return {
      kind: 'weekdays',
      cron,
      timezone,
      timeHHMM: time.normalized,
      humanSummary: `工作日 ${time.normalized}`,
    };
  }
  if (inferredKind === 'weekly') {
    const weekday = raw.weekday === undefined ? 1 : Number(raw.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      throw new Error('每周模式 weekday 须为 0–6');
    }
    const cron = `${time.minute} ${time.hour} * * ${weekday}`;
    return {
      kind: 'weekly',
      cron,
      timezone,
      timeHHMM: time.normalized,
      weekday,
      humanSummary: `每${WEEKDAY_ZH[weekday]} ${time.normalized}`,
    };
  }
  if (inferredKind === 'monthly') {
    const dayOfMonth = raw.dayOfMonth === undefined ? 1 : Number(raw.dayOfMonth);
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
      throw new Error('每月模式 dayOfMonth 须为 1–31');
    }
    const cron = `${time.minute} ${time.hour} ${dayOfMonth} * *`;
    return {
      kind: 'monthly',
      cron,
      timezone,
      timeHHMM: time.normalized,
      dayOfMonth,
      humanSummary: `每月 ${dayOfMonth} 日 ${time.normalized}`,
    };
  }
  throw new Error(`不支持的触发计划类型: ${String(inferredKind)}`);
}

function describeCronBrief(cron: string): string {
  const parts = cron.split(' ');
  const [m, h, dom, mon, dow] = parts;
  if (m && h && dom === '*' && mon === '*' && dow === '*' && /^\d+$/.test(m) && /^\d+$/.test(h)) {
    return `每天 ${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
  }
  if (m && h && dom === '*' && mon === '*' && dow === '1-5' && /^\d+$/.test(m) && /^\d+$/.test(h)) {
    return `工作日 ${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
  }
  return `Cron (${cron})`;
}

/**
 * Compute next scheduled trigger strictly after `fromDate` (inclusive only if exact minute match
 * and `inclusive` is true). Returns ISO string or null for expired one-shot tasks.
 */
export function computeNextScheduledRunAt(
  spec: ScheduledTaskScheduleSpec,
  fromDate: Date = new Date(),
  options: { anchorMs?: number; inclusive?: boolean } = {},
): string | null {
  const fromMs = fromDate.getTime();
  if (spec.kind === 'once') {
    if (!spec.onceAt) return null;
    const targetMs = Date.parse(spec.onceAt);
    if (!Number.isFinite(targetMs)) return null;
    if (options.inclusive ? targetMs >= fromMs : targetMs > fromMs) {
      return new Date(targetMs).toISOString();
    }
    return null;
  }

  if (spec.kind === 'interval') {
    const stepMs = (spec.intervalMinutes ?? 60) * 60_000;
    const anchor = options.anchorMs ?? fromMs;
    if (anchor > fromMs) return new Date(anchor).toISOString();
    const elapsed = fromMs - anchor;
    const steps = options.inclusive
      ? Math.ceil(elapsed / stepMs)
      : Math.floor(elapsed / stepMs) + 1;
    return new Date(anchor + Math.max(1, steps) * stepMs).toISOString();
  }

  const parsed = parseCronExpression(spec.cron);
  const cursor = new Date(fromMs);
  cursor.setSeconds(0, 0);
  if (!options.inclusive || cursor.getTime() <= fromMs) {
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  // Search up to 366 days ahead (527,040 minutes) with fast day/hour skipping.
  const limitMs = fromMs + 366 * 24 * 60 * 60_000;
  while (cursor.getTime() <= limitMs) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = parsed.daysOfMonth.has(cursor.getDate());
    const dowMatch = parsed.daysOfWeek.has(cursor.getDay());
    const dayOk =
      !parsed.domWildcard && !parsed.dowWildcard ? domMatch || dowMatch : domMatch && dowMatch;
    if (!dayOk) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!parsed.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.toISOString();
  }
  return null;
}

/** Expand upcoming occurrences for a task inside [rangeStart, rangeEnd] (bounded to maxCount). */
export function expandUpcomingTaskOccurrences(
  task: ScheduledTaskRecord,
  rangeStart: Date,
  rangeEnd: Date,
  maxCount = 200,
): string[] {
  const out: string[] = [];
  const startMs = rangeStart.getTime();
  const endMs = rangeEnd.getTime();
  if (endMs < startMs) return out;
  const anchorMs = Date.parse(task.createdAt) || startMs;
  let cursor = new Date(startMs - 1000);
  for (let i = 0; i < maxCount; i++) {
    const nextIso = computeNextScheduledRunAt(task.schedule, cursor, { anchorMs });
    if (!nextIso) break;
    const nextMs = Date.parse(nextIso);
    if (nextMs > endMs) break;
    out.push(nextIso);
    cursor = new Date(nextMs);
  }
  return out;
}

export function parseCreateScheduledTaskInput(raw: unknown): CreateScheduledTaskInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('无效定时任务请求体');
  }
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || name.length > SCHEDULED_TASK_MAX_NAME_CHARS) {
    throw new Error(`任务名称必填且不超过 ${SCHEDULED_TASK_MAX_NAME_CHARS} 字符`);
  }
  const agent = obj.agent as ScheduledTaskAgent;
  if (!VALID_AGENTS.has(agent)) {
    throw new Error('目标 Agent 必须为 codex、antigravity 或 easywork');
  }
  const prompt = typeof obj.prompt === 'string' ? obj.prompt.trim() : '';
  if (!prompt || utf8ByteLength(prompt) > SCHEDULED_TASK_MAX_PROMPT_BYTES) {
    throw new Error('任务指令必填且不超过 8 KiB UTF-8');
  }
  const sessionMode = (obj.sessionMode ?? 'new-archive') as ScheduledTaskSessionMode;
  if (!VALID_SESSION_MODES.has(sessionMode)) {
    throw new Error('sessionMode 须为 new-archive、new-keep 或 reuse');
  }
  const onBusy = (obj.onBusy ?? 'queue') as ScheduledTaskBusyPolicy;
  if (!VALID_BUSY.has(onBusy)) throw new Error('onBusy 须为 queue、new-session 或 skip');
  const onMissed = (obj.onMissed ?? 'skip') as ScheduledTaskMissedPolicy;
  if (!VALID_MISSED.has(onMissed)) throw new Error('onMissed 须为 skip 或 run-once');
  const completionMode = (obj.completionMode ?? 'auto') as ScheduledTaskCompletionMode;
  if (!VALID_COMPLETION.has(completionMode)) {
    throw new Error('completionMode 须为 auto 或 explicit');
  }

  const idleWarnMinutes =
    obj.idleWarnMinutes === undefined
      ? SCHEDULED_TASK_DEFAULT_IDLE_WARN_MINUTES
      : Number(obj.idleWarnMinutes);
  if (!Number.isInteger(idleWarnMinutes) || idleWarnMinutes < 1 || idleWarnMinutes > 1440) {
    throw new Error('idleWarnMinutes 须为 1–1440 的整数');
  }
  let estimatedDurationMinutes: number | undefined;
  if (obj.estimatedDurationMinutes !== undefined && obj.estimatedDurationMinutes !== null) {
    const v = Number(obj.estimatedDurationMinutes);
    if (!Number.isInteger(v) || v < 1 || v > 1440) {
      throw new Error('estimatedDurationMinutes 须为 1–1440 的整数');
    }
    estimatedDurationMinutes = v;
  }
  const timeoutMinutes =
    obj.timeoutMinutes === undefined
      ? Math.max(SCHEDULED_TASK_DEFAULT_TIMEOUT_MINUTES, estimatedDurationMinutes ?? 0)
      : Number(obj.timeoutMinutes);
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 1440) {
    throw new Error('timeoutMinutes 须为 1–1440 的整数');
  }

  const schedule = normalizeScheduleSpec(obj.schedule as CreateScheduledTaskInput['schedule']);
  const threadId =
    typeof obj.threadId === 'string' && obj.threadId.trim() ? obj.threadId.trim() : null;
  if (sessionMode === 'reuse' && !threadId) {
    throw new Error('续聊已有会话模式（reuse）必须提供 threadId / conversationId');
  }

  return {
    ...(typeof obj.clientOperationId === 'string' && obj.clientOperationId.trim()
      ? { clientOperationId: obj.clientOperationId.trim() }
      : {}),
    name,
    agent,
    projectId:
      typeof obj.projectId === 'string' && obj.projectId.trim() ? obj.projectId.trim() : null,
    sessionMode,
    threadId,
    ...(typeof obj.model === 'string' && obj.model.trim() ? { model: obj.model.trim() } : {}),
    ...(typeof obj.effort === 'string' && obj.effort.trim() ? { effort: obj.effort.trim() } : {}),
    schedule,
    prompt,
    onBusy,
    onMissed,
    completionMode,
    idleWarnMinutes,
    timeoutMinutes,
    ...(estimatedDurationMinutes !== undefined ? { estimatedDurationMinutes } : {}),
    enabled: obj.enabled === undefined ? true : Boolean(obj.enabled),
  };
}

export function parseUpdateScheduledTaskInput(raw: unknown): UpdateScheduledTaskInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('无效更新定时任务请求体');
  }
  const obj = raw as Record<string, unknown>;
  const out: UpdateScheduledTaskInput = {};
  if (obj.name !== undefined) {
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name || name.length > SCHEDULED_TASK_MAX_NAME_CHARS) {
      throw new Error(`任务名称必填且不超过 ${SCHEDULED_TASK_MAX_NAME_CHARS} 字符`);
    }
    out.name = name;
  }
  if (obj.agent !== undefined) {
    if (!VALID_AGENTS.has(obj.agent as ScheduledTaskAgent)) {
      throw new Error('目标 Agent 必须为 codex、antigravity 或 easywork');
    }
    out.agent = obj.agent as ScheduledTaskAgent;
  }
  if (obj.projectId !== undefined) {
    out.projectId =
      typeof obj.projectId === 'string' && obj.projectId.trim() ? obj.projectId.trim() : null;
  }
  if (obj.sessionMode !== undefined) {
    if (!VALID_SESSION_MODES.has(obj.sessionMode as ScheduledTaskSessionMode)) {
      throw new Error('sessionMode 无效');
    }
    out.sessionMode = obj.sessionMode as ScheduledTaskSessionMode;
  }
  if (obj.threadId !== undefined) {
    out.threadId =
      typeof obj.threadId === 'string' && obj.threadId.trim() ? obj.threadId.trim() : null;
  }
  if (obj.model !== undefined) {
    out.model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null;
  }
  if (obj.effort !== undefined) {
    out.effort = typeof obj.effort === 'string' && obj.effort.trim() ? obj.effort.trim() : null;
  }
  if (obj.schedule !== undefined) {
    out.schedule = normalizeScheduleSpec(obj.schedule as CreateScheduledTaskInput['schedule']);
  }
  if (obj.prompt !== undefined) {
    const prompt = typeof obj.prompt === 'string' ? obj.prompt.trim() : '';
    if (!prompt || utf8ByteLength(prompt) > SCHEDULED_TASK_MAX_PROMPT_BYTES) {
      throw new Error('任务指令必填且不超过 8 KiB UTF-8');
    }
    out.prompt = prompt;
  }
  if (obj.onBusy !== undefined) {
    if (!VALID_BUSY.has(obj.onBusy as ScheduledTaskBusyPolicy)) throw new Error('onBusy 无效');
    out.onBusy = obj.onBusy as ScheduledTaskBusyPolicy;
  }
  if (obj.onMissed !== undefined) {
    if (!VALID_MISSED.has(obj.onMissed as ScheduledTaskMissedPolicy))
      throw new Error('onMissed 无效');
    out.onMissed = obj.onMissed as ScheduledTaskMissedPolicy;
  }
  if (obj.completionMode !== undefined) {
    if (!VALID_COMPLETION.has(obj.completionMode as ScheduledTaskCompletionMode)) {
      throw new Error('completionMode 无效');
    }
    out.completionMode = obj.completionMode as ScheduledTaskCompletionMode;
  }
  if (obj.idleWarnMinutes !== undefined) {
    const v = Number(obj.idleWarnMinutes);
    if (!Number.isInteger(v) || v < 1 || v > 1440) throw new Error('idleWarnMinutes 无效');
    out.idleWarnMinutes = v;
  }
  if (obj.timeoutMinutes !== undefined) {
    const v = Number(obj.timeoutMinutes);
    if (!Number.isInteger(v) || v < 1 || v > 1440) throw new Error('timeoutMinutes 无效');
    out.timeoutMinutes = v;
  }
  if (obj.estimatedDurationMinutes !== undefined) {
    if (obj.estimatedDurationMinutes === null) {
      out.estimatedDurationMinutes = null;
    } else {
      const v = Number(obj.estimatedDurationMinutes);
      if (!Number.isInteger(v) || v < 1 || v > 1440) {
        throw new Error('estimatedDurationMinutes 无效');
      }
      out.estimatedDurationMinutes = v;
    }
  }
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== 'boolean') throw new Error('enabled 须为布尔值');
    out.enabled = obj.enabled;
  }
  return out;
}

export function parseReportScheduledTaskRunInput(raw: unknown): ReportScheduledTaskRunInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('无效结单回报请求体');
  }
  const obj = raw as Record<string, unknown>;
  const runId = typeof obj.runId === 'string' ? obj.runId.trim() : '';
  if (!runId) throw new Error('缺少 runId');
  const status = typeof obj.status === 'string' ? obj.status.trim() : '';
  if (!VALID_REPORT_STATUS.has(status)) {
    throw new Error('status 须为 running、waiting、succeeded、failed 或 cancelled');
  }
  const summary =
    typeof obj.summary === 'string'
      ? obj.summary.trim().slice(0, SCHEDULED_TASK_MAX_SUMMARY_CHARS)
      : undefined;
  return {
    runId,
    status: status as ReportScheduledTaskRunInput['status'],
    ...(summary !== undefined ? { summary } : {}),
    ...(typeof obj.errorCode === 'string' && obj.errorCode.trim()
      ? { errorCode: obj.errorCode.trim().slice(0, 64) }
      : {}),
    ...(typeof obj.errorMessage === 'string' && obj.errorMessage.trim()
      ? { errorMessage: obj.errorMessage.trim().slice(0, SCHEDULED_TASK_MAX_SUMMARY_CHARS) }
      : {}),
    ...(typeof obj.reportedByAgent === 'boolean' ? { reportedByAgent: obj.reportedByAgent } : {}),
  };
}

export function parseIntervalStringToMinutes(raw: string): number {
  const m = /^(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days)$/i.exec(raw.trim());
  if (!m) {
    throw new Error('间隔格式须类似 15m、2h、1d');
  }
  const value = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  const minutes = unit.startsWith('d') ? value * 1440 : unit.startsWith('h') ? value * 60 : value;
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10_080) {
    throw new Error('固定间隔须在 5 分钟至 7 天之间');
  }
  return minutes;
}
