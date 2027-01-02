import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeNextScheduledRunAt,
  expandUpcomingTaskOccurrences,
  isTerminalScheduledRunStatus,
  normalizeScheduleSpec,
  parseCreateScheduledTaskInput,
  parseReportScheduledTaskRunInput,
  parseUpdateScheduledTaskInput,
  SCHEDULED_TASK_DEFAULT_IDLE_WARN_MINUTES,
  SCHEDULED_TASK_DEFAULT_SLOT_MINUTES,
  SCHEDULED_TASK_DEFAULT_TIMEOUT_MINUTES,
  SCHEDULED_TASKS_SCHEMA_VERSION,
  type CreateScheduledTaskInput,
  type ReportScheduledTaskRunInput,
  type ScheduledTaskCalendarBlock,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
  type ScheduledTaskSessionMode,
  type ScheduledTasksCalendarResult,
  type ScheduledTasksListResult,
  type ScheduledTaskTriggerSource,
  type UpdateScheduledTaskInput,
} from '@codex-manage/protocol';
import {
  makePrivateDirectorySync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  RuntimeError,
} from '@codex-manage/codex-adapter';

const MAX_RUNS_PER_TASK = 100;
const MISSED_RUN_GRACE_MS = 30 * 60_000;
const ROLLING_AVG_WINDOW = 5;
const DEFAULT_DISPATCH_RETRY_BACKOFF_MS = [5_000, 10_000, 15_000, 30_000] as const;
const DEFAULT_DISPATCH_RETRY_MAX_WINDOW_MS = 10 * 60_000;
const DEFAULT_DISPATCH_RETRY_MAX_ATTEMPTS = 25;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEEKDAY_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;

export interface ScheduledDispatchResult {
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'retry_pending';
  threadId?: string | null;
  conversationId?: string | null;
  turnId?: string | null;
  dispatchReceiptId?: string | null;
  dispatchViaDesktopCreation?: boolean;
  sessionTitle?: string | null;
  startedAt?: string;
  finishedAt?: string;
  summary?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  /** Optional hint (ms) before the next bounded retry when state === 'retry_pending'. */
  retryAfterMs?: number;
}

export interface ScheduledUpstreamStatus {
  phase: 'queued' | 'running' | 'idle' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  /** True only when the upstream terminal/completed status was verified against this exact run's receipt/operationId. */
  exactOperationMatch?: boolean;
  startedAt?: string;
  finishedAt?: string;
  hasPendingApproval?: boolean;
  threadId?: string | null;
  conversationId?: string | null;
  turnId?: string | null;
  summary?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface ScheduledTaskRunDispatchSnapshot {
  sessionMode: ScheduledTaskSessionMode;
  projectId: string | null;
  targetThreadId: string | null;
  model: string | null;
  effort: string | null;
  sessionTitle: string;
  renderedPrompt: string;
}

export interface ScheduledTaskDispatcher {
  dispatch(params: {
    task: ScheduledTaskRecord;
    run: ScheduledTaskRunRecord;
    renderedPrompt: string;
  }): Promise<ScheduledDispatchResult>;
  inspectRun?(params: {
    task: ScheduledTaskRecord;
    run: ScheduledTaskRunRecord;
    renderedPrompt?: string;
  }): Promise<ScheduledUpstreamStatus | null>;
  /** Best-effort upstream queue cancellation. Return true when confirmed cancelled or no longer queued; false to keep queueCancelPending=true for retry. */
  cancelQueuedRun?(params: {
    task: ScheduledTaskRecord;
    run: ScheduledTaskRunRecord;
  }): Promise<boolean | void>;
  archiveSession?(params: {
    task: ScheduledTaskRecord;
    run: ScheduledTaskRunRecord;
  }): Promise<void>;
}

interface PersistedTasksFile {
  version: typeof SCHEDULED_TASKS_SCHEMA_VERSION;
  tasks: ScheduledTaskRecord[];
  createOpIndex: Record<string, string>;
}

interface PersistedRunsFile {
  version: typeof SCHEDULED_TASKS_SCHEMA_VERSION;
  runs: ScheduledTaskRunRecord[];
  runOpIndex: Record<string, string>;
  /** Internal frozen dispatch snapshots kept out of public ScheduledTaskRunRecord responses to prevent 16 KiB CLI payload bloat. */
  dispatchSnapshots?: Record<string, ScheduledTaskRunDispatchSnapshot>;
}

function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  if (process.platform === 'win32') {
    protectWindowsStateFile(tmp);
  }
  renameSync(tmp, filePath);
}

function safeReadJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function renderScheduledPromptWithContext(
  task: ScheduledTaskRecord,
  run: ScheduledTaskRunRecord,
  now: Date,
): string {
  const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const timeStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const weekdayStr = WEEKDAY_ZH[now.getDay()] ?? '';
  const expandedBody = task.prompt
    .replaceAll('{{date}}', dateStr)
    .replaceAll('{date}', dateStr)
    .replaceAll('{{time}}', timeStr)
    .replaceAll('{time}', timeStr)
    .replaceAll('{{weekday}}', weekdayStr)
    .replaceAll('{weekday}', weekdayStr)
    .replaceAll('{{host}}', task.hostName)
    .replaceAll('{hostName}', task.hostName)
    .replaceAll('{{taskName}}', task.name)
    .replaceAll('{scheduleName}', task.name);

  const modeHint =
    task.completionMode === 'explicit'
      ? '严格显式收口（explicit）：任务全部完成前请勿省略结单命令；若等待跨机/后台回调请先汇报 --status waiting，真正完成后必须调用 --status succeeded 或 failed。'
      : '混合自动收口（auto）：单轮直接完成可自动收口；若涉及跨机异步派发或等待后台回调，请先调用 --status waiting 防止本轮结束误判结单，最终完成后调用 --status succeeded|failed 汇报一句话结论。';

  return [
    `[定时任务触发｜scheduleId: ${task.id}｜runId: ${run.runId}｜任务: ${task.name}｜收口模式: ${task.completionMode}]`,
    `- ${modeHint}`,
    `- 进度/结单命令：agent-hub schedule report --run-id ${run.runId} --status waiting|succeeded|failed --summary "<一句话结论>"`,
    '',
    expandedBody,
  ].join('\n');
}

export interface ScheduledTaskEngineOptions {
  directory: string;
  hostId: string;
  hostName: string;
  dispatcher: ScheduledTaskDispatcher;
  tickIntervalMs?: number;
  dispatchRetryBackoffMs?: readonly number[];
  dispatchRetryMaxWindowMs?: number;
  dispatchRetryMaxAttempts?: number;
  now?: () => Date;
  autoStart?: boolean;
}

export class ScheduledTaskEngine {
  private readonly tasksFile: string;
  private readonly runsFile: string;
  private readonly nowFn: () => Date;
  private readonly tickIntervalMs: number;
  private readonly dispatchRetryBackoffMs: readonly number[];
  private readonly dispatchRetryMaxWindowMs: number;
  private readonly dispatchRetryMaxAttempts: number;
  private tasks = new Map<string, ScheduledTaskRecord>();
  private createOpIndex = new Map<string, string>();
  private runsById = new Map<string, ScheduledTaskRunRecord>();
  private runOpIndex = new Map<string, string>();
  private dispatchSnapshots = new Map<string, ScheduledTaskRunDispatchSnapshot>();
  private dispatchingRunIds = new Set<string>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private reconciling = false;
  private closed = false;

  constructor(private readonly options: ScheduledTaskEngineOptions) {
    makePrivateDirectorySync(options.directory);
    if (process.platform === 'win32') {
      protectWindowsStateDirectory(options.directory);
    }
    this.tasksFile = join(options.directory, 'scheduled-tasks-v1.json');
    this.runsFile = join(options.directory, 'scheduled-task-runs-v1.json');
    this.nowFn = options.now ?? (() => new Date());
    this.tickIntervalMs = options.tickIntervalMs ?? 5_000;
    this.dispatchRetryBackoffMs =
      options.dispatchRetryBackoffMs && options.dispatchRetryBackoffMs.length > 0
        ? options.dispatchRetryBackoffMs
        : DEFAULT_DISPATCH_RETRY_BACKOFF_MS;
    this.dispatchRetryMaxWindowMs =
      options.dispatchRetryMaxWindowMs ?? DEFAULT_DISPATCH_RETRY_MAX_WINDOW_MS;
    this.dispatchRetryMaxAttempts =
      options.dispatchRetryMaxAttempts ?? DEFAULT_DISPATCH_RETRY_MAX_ATTEMPTS;
    this.loadFromDisk();
    if (options.autoStart !== false) {
      this.start();
    }
  }

  private loadFromDisk(): void {
    const taskDoc = safeReadJson<PersistedTasksFile>(this.tasksFile);
    if (taskDoc && Array.isArray(taskDoc.tasks)) {
      for (const task of taskDoc.tasks) {
        if (task && typeof task.id === 'string') {
          this.tasks.set(task.id, task);
        }
      }
      if (taskDoc.createOpIndex && typeof taskDoc.createOpIndex === 'object') {
        for (const [k, v] of Object.entries(taskDoc.createOpIndex)) {
          if (typeof v === 'string') this.createOpIndex.set(k, v);
        }
      }
    }
    const runDoc = safeReadJson<PersistedRunsFile>(this.runsFile);
    if (runDoc && Array.isArray(runDoc.runs)) {
      for (const run of runDoc.runs) {
        if (run && typeof run.runId === 'string') {
          this.runsById.set(run.runId, run);
          if (typeof run.operationId === 'string' && run.operationId) {
            this.runOpIndex.set(run.operationId.toLowerCase(), run.runId);
          }
        }
      }
      if (runDoc.runOpIndex && typeof runDoc.runOpIndex === 'object') {
        for (const [k, v] of Object.entries(runDoc.runOpIndex)) {
          if (typeof v === 'string' && this.runsById.has(v)) {
            this.runOpIndex.set(k.toLowerCase(), v);
          }
        }
      }
      if (runDoc.dispatchSnapshots && typeof runDoc.dispatchSnapshots === 'object') {
        for (const [runId, snap] of Object.entries(runDoc.dispatchSnapshots)) {
          if (this.runsById.has(runId) && snap && typeof snap === 'object') {
            this.dispatchSnapshots.set(runId, snap);
          }
        }
      }
    }
    this.refreshAllTaskRollups();
  }

  private persistTasks(): void {
    const doc: PersistedTasksFile = {
      version: SCHEDULED_TASKS_SCHEMA_VERSION,
      tasks: [...this.tasks.values()],
      createOpIndex: Object.fromEntries(this.createOpIndex.entries()),
    };
    writePrivateJsonAtomic(this.tasksFile, doc);
  }

  private persistRuns(): void {
    // Prune per-task runs to MAX_RUNS_PER_TASK (newest first)
    const grouped = new Map<string, ScheduledTaskRunRecord[]>();
    for (const run of this.runsById.values()) {
      const list = grouped.get(run.scheduleId) ?? [];
      list.push(run);
      grouped.set(run.scheduleId, list);
    }
    const kept: ScheduledTaskRunRecord[] = [];
    const keptIds = new Set<string>();
    for (const list of grouped.values()) {
      list.sort((a, b) => Date.parse(b.scheduledAt) - Date.parse(a.scheduledAt));
      for (const item of list.slice(0, MAX_RUNS_PER_TASK)) {
        kept.push(item);
        keptIds.add(item.runId);
      }
    }
    this.runsById = new Map(kept.map((r) => [r.runId, r]));
    for (const [opId, runId] of this.runOpIndex.entries()) {
      if (!keptIds.has(runId)) this.runOpIndex.delete(opId);
    }
    for (const runId of this.dispatchSnapshots.keys()) {
      if (!keptIds.has(runId)) this.dispatchSnapshots.delete(runId);
    }
    const doc: PersistedRunsFile = {
      version: SCHEDULED_TASKS_SCHEMA_VERSION,
      runs: kept,
      runOpIndex: Object.fromEntries(this.runOpIndex.entries()),
      ...(this.dispatchSnapshots.size > 0
        ? { dispatchSnapshots: Object.fromEntries(this.dispatchSnapshots.entries()) }
        : {}),
    };
    writePrivateJsonAtomic(this.runsFile, doc);
  }

  private runsForTask(scheduleId: string): ScheduledTaskRunRecord[] {
    return [...this.runsById.values()]
      .filter((r) => r.scheduleId === scheduleId)
      .sort((a, b) => Date.parse(b.scheduledAt) - Date.parse(a.scheduledAt));
  }

  private refreshTaskRollup(scheduleId: string): void {
    const task = this.tasks.get(scheduleId);
    if (!task) return;
    const taskRuns = this.runsForTask(scheduleId);
    task.lastRun = taskRuns[0] ?? null;
    const succeededDurations = taskRuns
      .filter(
        (r) => r.status === 'succeeded' && typeof r.durationMs === 'number' && r.durationMs > 0,
      )
      .slice(0, ROLLING_AVG_WINDOW)
      .map((r) => r.durationMs!);
    task.averageDurationMs =
      succeededDurations.length > 0
        ? Math.round(succeededDurations.reduce((a, b) => a + b, 0) / succeededDurations.length)
        : null;
  }

  private refreshAllTaskRollups(): void {
    for (const id of this.tasks.keys()) {
      this.refreshTaskRollup(id);
    }
  }

  start(): void {
    if (this.closed || this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.tickTimer.unref?.();
    // Initial non-blocking reconciliation for any runs left active before Host restart.
    void this.reconcileActiveRuns();
  }

  close(): void {
    this.closed = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  listTasks(): ScheduledTasksListResult {
    const now = this.nowFn();
    const list = [...this.tasks.values()].sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    let enabled = 0;
    let running = 0;
    let waiting = 0;
    let paused = 0;
    let failed = 0;
    let idleUnreported = 0;
    for (const t of list) {
      if (t.enabled) enabled++;
      else paused++;
      const st = t.lastRun?.status;
      if (st === 'running' || st === 'queued') running++;
      else if (st === 'waiting') waiting++;
      else if (st === 'idle_unreported') idleUnreported++;
      else if (st === 'failed' || st === 'timed_out') failed++;
    }
    return {
      hostId: this.options.hostId,
      hostName: this.options.hostName,
      engineState: this.closed ? 'stopped' : 'running',
      unattendedMode: true,
      checkedAt: now.toISOString(),
      summary: {
        total: list.length,
        enabled,
        running,
        waiting,
        paused,
        failed,
        idleUnreported,
      },
      tasks: list,
    };
  }

  getTask(scheduleId: string): ScheduledTaskRecord {
    const task = this.tasks.get(scheduleId);
    if (!task) throw new RuntimeError(404, '未找到指定定时任务', 'SCHEDULED_TASK_NOT_FOUND');
    return task;
  }

  createTask(rawInput: CreateScheduledTaskInput): ScheduledTaskRecord {
    const input = parseCreateScheduledTaskInput(rawInput);
    if (input.clientOperationId) {
      const existingId = this.createOpIndex.get(input.clientOperationId);
      if (existingId && this.tasks.has(existingId)) {
        return this.tasks.get(existingId)!;
      }
    }
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const schedule = normalizeScheduleSpec(input.schedule);
    const enabled = input.enabled ?? true;
    const nextRunAt = enabled
      ? computeNextScheduledRunAt(schedule, now, { anchorMs: now.getTime() })
      : null;
    const record: ScheduledTaskRecord = {
      id: `sch-${randomUUID().slice(0, 12)}`,
      hostId: this.options.hostId,
      hostName: this.options.hostName,
      name: input.name,
      agent: input.agent,
      projectId: input.projectId ?? null,
      sessionMode: input.sessionMode ?? 'new-archive',
      threadId: input.threadId ?? null,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      schedule,
      prompt: input.prompt,
      onBusy: input.onBusy ?? 'queue',
      onMissed: input.onMissed ?? 'skip',
      completionMode: input.completionMode ?? 'auto',
      idleWarnMinutes: input.idleWarnMinutes ?? SCHEDULED_TASK_DEFAULT_IDLE_WARN_MINUTES,
      timeoutMinutes: input.timeoutMinutes ?? SCHEDULED_TASK_DEFAULT_TIMEOUT_MINUTES,
      ...(typeof input.estimatedDurationMinutes === 'number'
        ? { estimatedDurationMinutes: input.estimatedDurationMinutes }
        : {}),
      enabled,
      createdAt: nowIso,
      updatedAt: nowIso,
      nextRunAt,
      averageDurationMs: null,
      lastRun: null,
    };
    this.tasks.set(record.id, record);
    if (input.clientOperationId) {
      this.createOpIndex.set(input.clientOperationId, record.id);
    }
    this.persistTasks();
    return record;
  }

  updateTask(scheduleId: string, rawPatch: UpdateScheduledTaskInput): ScheduledTaskRecord {
    const existing = this.getTask(scheduleId);
    const patch = parseUpdateScheduledTaskInput(rawPatch);
    const now = this.nowFn();
    const nextAgent = patch.agent ?? existing.agent;
    const agentChanged = nextAgent !== existing.agent;
    const nextSessionMode = patch.sessionMode ?? existing.sessionMode;
    const nextThreadId = patch.threadId !== undefined ? patch.threadId : existing.threadId;
    if (nextSessionMode === 'reuse' && !nextThreadId) {
      throw new RuntimeError(400, '续聊已有会话模式（reuse）必须提供会话 ID', 'THREAD_ID_REQUIRED');
    }
    const nextSchedule = patch.schedule ? normalizeScheduleSpec(patch.schedule) : existing.schedule;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const enteringReuse = existing.sessionMode !== 'reuse' && nextSessionMode === 'reuse';
    const nextModel =
      patch.model !== undefined
        ? patch.model
        : enteringReuse || agentChanged
          ? null
          : (existing.model ?? null);
    const modelChanged = nextModel !== (existing.model ?? null);
    const nextEffort =
      patch.effort !== undefined
        ? patch.effort
        : enteringReuse || agentChanged || modelChanged
          ? null
          : (existing.effort ?? null);
    const updated: ScheduledTaskRecord = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      agent: nextAgent,
      ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
      sessionMode: nextSessionMode,
      threadId: nextThreadId,
      model: nextModel,
      effort: nextEffort,
      schedule: nextSchedule,
      ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      ...(patch.onBusy !== undefined ? { onBusy: patch.onBusy } : {}),
      ...(patch.onMissed !== undefined ? { onMissed: patch.onMissed } : {}),
      ...(patch.completionMode !== undefined ? { completionMode: patch.completionMode } : {}),
      ...(patch.idleWarnMinutes !== undefined ? { idleWarnMinutes: patch.idleWarnMinutes } : {}),
      ...(patch.timeoutMinutes !== undefined ? { timeoutMinutes: patch.timeoutMinutes } : {}),
      ...(patch.estimatedDurationMinutes !== undefined
        ? { estimatedDurationMinutes: patch.estimatedDurationMinutes }
        : {}),
      enabled: nextEnabled,
      updatedAt: now.toISOString(),
      nextRunAt: nextEnabled
        ? computeNextScheduledRunAt(nextSchedule, now, {
            anchorMs: Date.parse(existing.createdAt) || now.getTime(),
          })
        : null,
    };
    this.tasks.set(scheduleId, updated);
    this.persistTasks();
    return updated;
  }

  setTaskEnabled(scheduleId: string, enabled: boolean): ScheduledTaskRecord {
    return this.updateTask(scheduleId, { enabled });
  }

  deleteTask(scheduleId: string): { deleted: boolean; scheduleId: string } {
    this.getTask(scheduleId);
    this.tasks.delete(scheduleId);
    for (const [runId, run] of this.runsById.entries()) {
      if (run.scheduleId === scheduleId) {
        this.runsById.delete(runId);
        this.dispatchSnapshots.delete(runId);
      }
    }
    this.persistTasks();
    this.persistRuns();
    return { deleted: true, scheduleId };
  }

  listRuns(
    scheduleId: string,
    limit = 20,
  ): { scheduleId: string; runs: readonly ScheduledTaskRunRecord[] } {
    this.getTask(scheduleId);
    const bounded = Math.max(1, Math.min(100, limit));
    return {
      scheduleId,
      runs: this.runsForTask(scheduleId).slice(0, bounded),
    };
  }

  private hasActiveRun(scheduleId: string): boolean {
    for (const r of this.runsById.values()) {
      if (
        r.scheduleId === scheduleId &&
        (!isTerminalScheduledRunStatus(r.status) || r.queueCancelPending === true)
      ) {
        return true;
      }
    }
    return false;
  }

  async runTaskNow(params: {
    scheduleId: string;
    clientOperationId?: string;
    triggerSource?: ScheduledTaskTriggerSource;
    scheduledAtIso?: string;
  }): Promise<ScheduledTaskRunRecord> {
    const task = this.getTask(params.scheduleId);
    let normalizedOpId: string | undefined;
    if (params.clientOperationId !== undefined) {
      const trimmed = params.clientOperationId.trim();
      if (!UUID_PATTERN.test(trimmed)) {
        throw new RuntimeError(400, 'clientOperationId 须为有效 UUID', 'INVALID_OPERATION_ID');
      }
      normalizedOpId = trimmed.toLowerCase();
      const existingRunId = this.runOpIndex.get(normalizedOpId);
      if (existingRunId && this.runsById.has(existingRunId)) {
        const existingRun = this.runsById.get(existingRunId)!;
        if (existingRun.scheduleId !== task.id) {
          throw new RuntimeError(
            409,
            'clientOperationId 已绑定其他定时任务，拒绝复用',
            'OPERATION_ID_CONFLICT',
          );
        }
        return existingRun;
      }
    }
    if (this.hasActiveRun(task.id)) {
      throw new RuntimeError(
        409,
        '该定时任务已有运行中、等待回调或待确认撤销队列的轮次，并发保护已阻止重复触发',
        'SCHEDULED_TASK_ALREADY_RUNNING',
      );
    }
    return await this.executeDispatch(
      task,
      params.triggerSource ?? 'manual',
      normalizedOpId ?? randomUUID(),
      params.scheduledAtIso,
    );
  }

  private async executeDispatch(
    task: ScheduledTaskRecord,
    triggerSource: ScheduledTaskTriggerSource,
    operationId: string,
    scheduledAtIso?: string,
  ): Promise<ScheduledTaskRunRecord> {
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const canonicalOpId = operationId.toLowerCase();
    const sessionTitle = `[定时] ${task.name}`;
    const targetThreadId = task.sessionMode === 'reuse' ? (task.threadId ?? null) : null;
    const run: ScheduledTaskRunRecord = {
      runId: `run-${randomUUID().slice(0, 12)}`,
      scheduleId: task.id,
      operationId: canonicalOpId,
      hostId: this.options.hostId,
      agent: task.agent,
      triggerSource,
      completionMode: task.completionMode,
      status: 'running',
      scheduledAt: scheduledAtIso ?? nowIso,
      startedAt: nowIso,
      promptRenderedAt: nowIso,
      dispatchPending: false,
      dispatchAttempts: 1,
      nextDispatchRetryAt: null,
      durationSource: 'live',
      threadId: targetThreadId,
      conversationId: task.agent === 'antigravity' ? targetThreadId : null,
      sessionTitle,
      summary: null,
      errorCode: null,
      errorMessage: null,
      lastUpstreamIdleAt: null,
      updatedAt: nowIso,
    };
    const renderedPrompt = renderScheduledPromptWithContext(task, run, now);
    this.dispatchSnapshots.set(run.runId, {
      sessionMode: task.sessionMode,
      projectId: task.projectId ?? null,
      targetThreadId,
      model: task.model ?? null,
      effort: task.effort ?? null,
      sessionTitle,
      renderedPrompt,
    });

    this.runsById.set(run.runId, run);
    this.runOpIndex.set(canonicalOpId, run.runId);
    this.refreshTaskRollup(task.id);
    this.persistRuns();
    this.persistTasks();

    await this.attemptDispatch(task, run);
    return run;
  }

  private frozenTaskForRun(
    task: ScheduledTaskRecord,
    run: ScheduledTaskRunRecord,
  ): { effectiveTask: ScheduledTaskRecord; renderedPrompt: string } {
    const snap = this.dispatchSnapshots.get(run.runId);
    if (snap) {
      return {
        effectiveTask: {
          ...task,
          agent: run.agent,
          sessionMode: snap.sessionMode,
          projectId: snap.projectId,
          threadId: snap.targetThreadId,
          model: snap.model,
          effort: snap.effort,
          completionMode: run.completionMode,
        },
        renderedPrompt: snap.renderedPrompt,
      };
    }
    const renderDate = new Date(run.promptRenderedAt ?? run.scheduledAt);
    return {
      effectiveTask: {
        ...task,
        agent: run.agent,
        completionMode: run.completionMode,
      },
      renderedPrompt: renderScheduledPromptWithContext(
        task,
        run,
        Number.isFinite(renderDate.getTime()) ? renderDate : this.nowFn(),
      ),
    };
  }

  private async tryCancelUpstreamQueue(
    task: ScheduledTaskRecord,
    run: ScheduledTaskRunRecord,
  ): Promise<boolean> {
    if (!this.options.dispatcher.cancelQueuedRun) return true;
    const { effectiveTask } = this.frozenTaskForRun(task, run);
    try {
      const confirmed = await this.options.dispatcher.cancelQueuedRun({
        task: effectiveTask,
        run,
      });
      return confirmed !== false;
    } catch {
      return false;
    }
  }

  private async attemptDispatch(
    task: ScheduledTaskRecord,
    run: ScheduledTaskRunRecord,
  ): Promise<void> {
    if (this.dispatchingRunIds.has(run.runId) || isTerminalScheduledRunStatus(run.status)) {
      return;
    }
    this.dispatchingRunIds.add(run.runId);
    try {
      // Live hard deadline check before issuing any retry attempt.
      const preNow = this.nowFn();
      const preNowMs = preNow.getTime();
      const preNowIso = preNow.toISOString();
      const originMs = Date.parse(run.promptRenderedAt ?? run.queuedAt ?? run.scheduledAt);
      const timeoutMs = task.timeoutMinutes * 60_000;
      const maxWindowMs = Math.min(this.dispatchRetryMaxWindowMs, timeoutMs);
      if (Number.isFinite(originMs)) {
        if (preNowMs - originMs >= timeoutMs) {
          await this.sealRun(task, run, {
            status: 'timed_out',
            finishedAt: preNowIso,
            errorCode: 'SCHEDULED_RUN_TIMEOUT',
            errorMessage: `超过单次超时上限（${task.timeoutMinutes} 分钟）未收到终态结单`,
            summary: `执行超时（>${task.timeoutMinutes} 分钟）`,
            reportedByAgent: false,
          });
          return;
        }
        if ((run.dispatchAttempts ?? 1) > 1 && preNowMs - originMs >= maxWindowMs) {
          const reason = run.errorMessage ?? '目标会话/服务持续忙碌，超过重试窗口仍未投递';
          await this.sealRun(task, run, {
            status: 'failed',
            finishedAt: preNowIso,
            errorCode: run.errorCode ?? 'DISPATCH_RETRY_EXHAUSTED',
            errorMessage: reason,
            summary: reason,
            reportedByAgent: false,
          });
          return;
        }
      }

      // Crash-safety write-ahead barrier: persist dispatchPending=false BEFORE invoking
      // upstream dispatch so a crash mid-call never auto-replays an unknown in-flight input.
      if (run.dispatchPending || run.nextDispatchRetryAt) {
        run.dispatchPending = false;
        run.nextDispatchRetryAt = null;
        this.persistRuns();
      }

      const { effectiveTask, renderedPrompt } = this.frozenTaskForRun(task, run);
      const res = await this.options.dispatcher.dispatch({
        task: effectiveTask,
        run,
        renderedPrompt,
      });
      // If the run was manually sealed or task deleted while dispatch was awaiting, stop here.
      // However, if a late 'queued' admission arrived after local cancellation/timeout,
      // cancel the upstream queued item (and mark queueCancelPending if unconfirmed) so it
      // cannot later fire alongside the next scheduled cycle.
      if (!this.tasks.has(task.id) || !this.runsById.has(run.runId)) {
        return;
      }
      if (isTerminalScheduledRunStatus(run.status)) {
        if (res.state === 'queued' && (run.status === 'cancelled' || run.status === 'timed_out')) {
          run.threadId = res.threadId ?? run.threadId ?? null;
          run.conversationId = res.conversationId ?? run.conversationId ?? null;
          if (res.dispatchReceiptId !== undefined) run.dispatchReceiptId = res.dispatchReceiptId;
          const confirmed = await this.tryCancelUpstreamQueue(task, run);
          if (!confirmed) {
            run.queueCancelPending = true;
          } else {
            delete run.queueCancelPending;
          }
          this.refreshTaskRollup(task.id);
          this.persistRuns();
          this.persistTasks();
        }
        return;
      }

      const after = this.nowFn();
      const afterMs = after.getTime();
      const afterIso = after.toISOString();
      run.threadId = res.threadId ?? run.threadId ?? null;
      run.conversationId = res.conversationId ?? run.conversationId ?? null;
      run.turnId = res.turnId ?? run.turnId ?? null;
      if (res.dispatchReceiptId !== undefined) run.dispatchReceiptId = res.dispatchReceiptId;
      if (res.dispatchViaDesktopCreation !== undefined) {
        run.dispatchViaDesktopCreation = res.dispatchViaDesktopCreation;
      }
      run.sessionTitle = res.sessionTitle ?? run.sessionTitle ?? null;

      if (res.state === 'retry_pending') {
        const attempts = run.dispatchAttempts ?? 1;
        const elapsedMs = Number.isFinite(originMs) ? Math.max(0, afterMs - originMs) : 0;
        if (attempts >= this.dispatchRetryMaxAttempts || elapsedMs >= maxWindowMs) {
          const reason = res.errorMessage ?? '目标会话/服务持续忙碌，超过重试窗口仍未投递';
          await this.sealRun(task, run, {
            status: 'failed',
            finishedAt: afterIso,
            errorCode: res.errorCode ?? 'DISPATCH_RETRY_EXHAUSTED',
            errorMessage: reason,
            summary: reason,
            reportedByAgent: false,
          });
        } else {
          const backoffIdx = Math.min(attempts - 1, this.dispatchRetryBackoffMs.length - 1);
          const requestedDelay =
            typeof res.retryAfterMs === 'number' && res.retryAfterMs > 0
              ? res.retryAfterMs
              : this.dispatchRetryBackoffMs[backoffIdx]!;
          const remainingMs = Math.max(1_000, maxWindowMs - elapsedMs);
          const delayMs = Math.min(requestedDelay, remainingMs);
          run.status = 'queued';
          run.queuedAt = run.queuedAt ?? afterIso;
          delete run.startedAt;
          run.dispatchPending = true;
          run.nextDispatchRetryAt = new Date(afterMs + delayMs).toISOString();
          run.errorCode = res.errorCode ?? null;
          run.errorMessage = res.errorMessage ?? null;
          run.summary = res.summary ?? '目标会话/服务暂忙，等待自动重试投递';
          run.updatedAt = afterIso;
        }
      } else {
        delete run.dispatchPending;
        delete run.nextDispatchRetryAt;
        if (res.state === 'queued') {
          run.status = 'queued';
          run.queuedAt = run.queuedAt ?? afterIso;
          delete run.startedAt;
          run.errorCode = null;
          run.errorMessage = null;
          run.summary = res.summary ?? null;
        } else if (res.state === 'running') {
          run.status = 'running';
          run.startedAt = res.startedAt ?? run.startedAt ?? afterIso;
          run.errorCode = null;
          run.errorMessage = null;
          run.summary = res.summary ?? null;
        } else if (res.state === 'cancelled') {
          await this.sealRun(task, run, {
            status: 'cancelled',
            finishedAt: res.finishedAt ?? afterIso,
            errorCode: res.errorCode ?? 'UPSTREAM_CANCELLED',
            errorMessage: res.errorMessage ?? '上游执行已取消或中断',
            summary: res.summary ?? res.errorMessage ?? '上游执行已取消或中断',
            reportedByAgent: false,
          });
        } else if (res.state === 'succeeded') {
          if (run.completionMode === 'explicit') {
            // Explicit mode never seals immediately from dispatch response; wait for agent report.
            run.status = 'running';
            run.startedAt = res.startedAt ?? run.startedAt ?? afterIso;
            run.lastUpstreamIdleAt = res.finishedAt ?? afterIso;
            run.errorCode = null;
            run.errorMessage = null;
            run.summary = res.summary ?? null;
          } else {
            await this.sealRun(task, run, {
              status: 'succeeded',
              finishedAt: res.finishedAt ?? afterIso,
              summary: res.summary ?? '定时任务自动执行完成',
              errorCode: null,
              errorMessage: null,
              reportedByAgent: false,
            });
          }
        } else if (res.state === 'failed') {
          await this.sealRun(task, run, {
            status: 'failed',
            finishedAt: res.finishedAt ?? afterIso,
            errorCode: res.errorCode ?? 'DISPATCH_FAILED',
            errorMessage: res.errorMessage ?? '投递执行失败',
            summary: res.errorMessage ?? '投递执行失败',
            reportedByAgent: false,
          });
        }
        run.updatedAt = afterIso;
      }
    } catch (err) {
      if (
        !this.tasks.has(task.id) ||
        !this.runsById.has(run.runId) ||
        isTerminalScheduledRunStatus(run.status)
      ) {
        return;
      }
      const errObj = err as { code?: string; message?: string };
      await this.sealRun(task, run, {
        status: 'failed',
        finishedAt: this.nowFn().toISOString(),
        errorCode: typeof errObj?.code === 'string' ? errObj.code : 'DISPATCH_ERROR',
        errorMessage: errObj?.message || String(err),
        summary: errObj?.message || String(err),
        reportedByAgent: false,
      });
    } finally {
      this.dispatchingRunIds.delete(run.runId);
    }

    if (this.tasks.has(task.id) && this.runsById.has(run.runId)) {
      this.refreshTaskRollup(task.id);
      this.persistRuns();
      this.persistTasks();
    }
  }

  async reportRun(rawReport: ReportScheduledTaskRunInput): Promise<ScheduledTaskRunRecord> {
    const report = parseReportScheduledTaskRunInput(rawReport);
    const run = this.runsById.get(report.runId);
    if (!run) {
      throw new RuntimeError(404, '未找到对应的定时任务运行记录', 'SCHEDULED_RUN_NOT_FOUND');
    }
    const task = this.tasks.get(run.scheduleId);
    if (!task) {
      throw new RuntimeError(404, '关联的定时任务已不存在', 'SCHEDULED_TASK_NOT_FOUND');
    }

    // Already terminal: idempotent return without overwriting terminal timestamps.
    if (isTerminalScheduledRunStatus(run.status)) {
      return run;
    }

    const nowIso = this.nowFn().toISOString();
    if (report.status === 'running' || report.status === 'waiting') {
      run.status = report.status;
      delete run.dispatchPending;
      delete run.nextDispatchRetryAt;
      if (!run.startedAt) run.startedAt = nowIso;
      if (report.summary !== undefined) run.summary = report.summary;
      run.reportedByAgent = report.reportedByAgent ?? true;
      run.lastUpstreamIdleAt = null;
      run.updatedAt = nowIso;
      this.refreshTaskRollup(task.id);
      this.persistRuns();
      this.persistTasks();
      return run;
    }

    await this.sealRun(task, run, {
      status: report.status,
      finishedAt: nowIso,
      ...(report.summary !== undefined ? { summary: report.summary } : {}),
      ...(report.errorCode !== undefined ? { errorCode: report.errorCode } : {}),
      ...(report.errorMessage !== undefined ? { errorMessage: report.errorMessage } : {}),
      reportedByAgent: report.reportedByAgent ?? true,
    });
    this.refreshTaskRollup(task.id);
    this.persistRuns();
    this.persistTasks();
    return run;
  }

  private async sealRun(
    task: ScheduledTaskRecord,
    run: ScheduledTaskRunRecord,
    outcome: {
      status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'skipped';
      finishedAt: string;
      summary?: string | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      reportedByAgent?: boolean;
      durationPrecision?: 'measured' | 'estimated';
    },
  ): Promise<void> {
    const wasUpstreamQueued = run.status === 'queued' && !run.dispatchPending;
    run.status = outcome.status;
    delete run.dispatchPending;
    delete run.nextDispatchRetryAt;
    run.finishedAt = outcome.finishedAt;
    const startMs = Date.parse(run.startedAt ?? run.queuedAt ?? run.scheduledAt);
    const endMs = Date.parse(outcome.finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      run.durationMs = Math.max(1000, endMs - startMs);
      run.durationSource = outcome.durationPrecision ?? 'measured';
    }
    if (outcome.summary !== undefined) run.summary = outcome.summary;
    if (outcome.errorCode !== undefined) run.errorCode = outcome.errorCode;
    if (outcome.errorMessage !== undefined) run.errorMessage = outcome.errorMessage;
    if (outcome.reportedByAgent !== undefined) run.reportedByAgent = outcome.reportedByAgent;
    run.updatedAt = outcome.finishedAt;

    // Best-effort upstream queue cancellation when a queued run is manually cancelled
    // or timed out locally, tracking queueCancelPending=true until upstream confirms so
    // a stale queued item cannot fire alongside the next cycle.
    if (
      wasUpstreamQueued &&
      (outcome.status === 'cancelled' || outcome.status === 'timed_out') &&
      this.options.dispatcher.cancelQueuedRun
    ) {
      const confirmed = await this.tryCancelUpstreamQueue(task, run);
      if (!confirmed) {
        run.queueCancelPending = true;
      } else {
        delete run.queueCancelPending;
      }
    }

    // Auto-archive temporary session ONLY after terminal seal and ONLY based on this
    // run's frozen sessionMode (never archive a reused thread if the task was later edited).
    const frozenSnap = this.dispatchSnapshots.get(run.runId);
    const frozenSessionMode = frozenSnap?.sessionMode ?? task.sessionMode;
    if (
      outcome.status === 'succeeded' &&
      frozenSessionMode === 'new-archive' &&
      this.options.dispatcher.archiveSession &&
      (run.threadId || run.conversationId)
    ) {
      try {
        const { effectiveTask } = this.frozenTaskForRun(task, run);
        await this.options.dispatcher.archiveSession({ task: effectiveTask, run });
      } catch {
        /* Best-effort session archive must never overturn a confirmed succeeded run. */
      }
    }
  }

  async reconcileActiveRuns(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    let changed = false;

    try {
      for (const run of [...this.runsById.values()]) {
        if (this.dispatchingRunIds.has(run.runId)) continue;
        const task = this.tasks.get(run.scheduleId);
        if (!task) continue;

        if (isTerminalScheduledRunStatus(run.status)) {
          // Retry unconfirmed upstream queue cancellation until confirmed, preventing
          // a subsequent scheduled cycle from running concurrently with a stale queued item.
          if (run.queueCancelPending === true) {
            const confirmed = await this.tryCancelUpstreamQueue(task, run);
            if (confirmed) {
              delete run.queueCancelPending;
              run.updatedAt = this.nowFn().toISOString();
              changed = true;
            }
          }
          continue;
        }

        const now = this.nowFn();
        const nowMs = now.getTime();
        const nowIso = now.toISOString();

        // 1. Hard timeout guard (evaluated against this run's immutable origin & live clock)
        const originMs = Date.parse(
          run.promptRenderedAt ?? run.startedAt ?? run.queuedAt ?? run.scheduledAt,
        );
        const timeoutMs = task.timeoutMinutes * 60_000;
        if (Number.isFinite(originMs) && nowMs - originMs >= timeoutMs) {
          await this.sealRun(task, run, {
            status: 'timed_out',
            finishedAt: nowIso,
            errorCode: 'SCHEDULED_RUN_TIMEOUT',
            errorMessage: `超过单次超时上限（${task.timeoutMinutes} 分钟）未收到终态结单`,
            summary: `执行超时（>${task.timeoutMinutes} 分钟）`,
            reportedByAgent: false,
          });
          changed = true;
          continue;
        }

        // 1.5 Bounded retry ONLY for runs with a confirmed pre-intake rejection (dispatchPending === true).
        // Skip generic inspectRun while dispatchPending so an idle reused thread is never
        // falsely sealed as completed before our message was actually submitted.
        if (run.dispatchPending === true) {
          const maxWindowMs = Math.min(this.dispatchRetryMaxWindowMs, timeoutMs);
          if (Number.isFinite(originMs) && nowMs - originMs >= maxWindowMs) {
            const reason = run.errorMessage ?? '目标会话/服务持续忙碌，超过重试窗口仍未投递';
            await this.sealRun(task, run, {
              status: 'failed',
              finishedAt: nowIso,
              errorCode: run.errorCode ?? 'DISPATCH_RETRY_EXHAUSTED',
              errorMessage: reason,
              summary: reason,
              reportedByAgent: false,
            });
            changed = true;
            continue;
          }
          const nextRetryMs = run.nextDispatchRetryAt ? Date.parse(run.nextDispatchRetryAt) : 0;
          if (!Number.isFinite(nextRetryMs) || nowMs >= nextRetryMs) {
            run.dispatchAttempts = (run.dispatchAttempts ?? 1) + 1;
            await this.attemptDispatch(task, run);
            changed = true;
          }
          continue;
        }

        // 2. Inspect upstream live/receipt state (read-only, never replays!)
        if (this.options.dispatcher.inspectRun) {
          let upstream: ScheduledUpstreamStatus | null;
          try {
            const { effectiveTask, renderedPrompt } = this.frozenTaskForRun(task, run);
            upstream = await this.options.dispatcher.inspectRun({
              task: effectiveTask,
              run,
              renderedPrompt,
            });
          } catch {
            upstream = null;
          }
          // Re-verify live state after async inspectRun: reportRun(), deleteTask(), or
          // a concurrent dispatch may have sealed/mutated this run while awaiting.
          if (
            !this.tasks.has(task.id) ||
            !this.runsById.has(run.runId) ||
            isTerminalScheduledRunStatus(run.status) ||
            this.dispatchingRunIds.has(run.runId)
          ) {
            continue;
          }
          if (upstream) {
            const postNow = this.nowFn();
            const postNowMs = postNow.getTime();
            const postNowIso = postNow.toISOString();
            const minFinishMs = Date.parse(run.startedAt ?? run.queuedAt ?? run.scheduledAt);
            const rawFinishMs = upstream.finishedAt ? Date.parse(upstream.finishedAt) : NaN;
            const safeFinishedAt =
              Number.isFinite(rawFinishMs) &&
              (!Number.isFinite(minFinishMs) || rawFinishMs >= minFinishMs)
                ? upstream.finishedAt!
                : undefined;

            if (upstream.threadId && !run.threadId) {
              run.threadId = upstream.threadId;
              changed = true;
            }
            if (upstream.conversationId && !run.conversationId) {
              run.conversationId = upstream.conversationId;
              changed = true;
            }
            if (upstream.turnId && !run.turnId) {
              run.turnId = upstream.turnId;
              changed = true;
            }
            if (run.status === 'running' && upstream.phase === 'queued') {
              // Crash recovery: upstream actually queued this run before local status persisted.
              run.status = 'queued';
              run.queuedAt = run.queuedAt ?? run.startedAt ?? postNowIso;
              delete run.startedAt;
              run.updatedAt = postNowIso;
              changed = true;
            } else if (run.status === 'queued' && upstream.phase === 'running') {
              run.status = 'running';
              run.startedAt = upstream.startedAt ?? postNowIso;
              run.updatedAt = postNowIso;
              changed = true;
            } else if (upstream.phase === 'failed' || upstream.phase === 'cancelled') {
              await this.sealRun(task, run, {
                status: upstream.phase,
                finishedAt: safeFinishedAt ?? postNowIso,
                errorCode:
                  upstream.errorCode ??
                  (upstream.phase === 'cancelled' ? 'UPSTREAM_CANCELLED' : 'UPSTREAM_FAILED'),
                errorMessage: upstream.errorMessage ?? '上游执行异常终止',
                summary: upstream.summary ?? upstream.errorMessage ?? '上游执行异常终止',
                reportedByAgent: false,
              });
              changed = true;
              continue;
            } else if (upstream.phase === 'completed' || upstream.phase === 'idle') {
              // Hybrid Completion Logic:
              // - In 'auto' mode AND NOT explicitly declared 'waiting' AND no pending approval:
              //   - running -> auto-seal on completed/idle
              //   - queued -> auto-seal ONLY when upstream confirmed exact operation completion
              //     (e.g. fast Antigravity/Codex queued turn finished between 5s ticks or across restart)
              // - In 'explicit' mode OR explicitly 'waiting' -> record idle time and alert if exceeds idleWarnMinutes!
              const exactQueuedCompletion =
                run.status === 'queued' &&
                upstream.phase === 'completed' &&
                upstream.exactOperationMatch === true;
              if (
                run.completionMode === 'auto' &&
                !upstream.hasPendingApproval &&
                (run.status === 'running' || exactQueuedCompletion)
              ) {
                await this.sealRun(task, run, {
                  status: 'succeeded',
                  finishedAt: safeFinishedAt ?? postNowIso,
                  summary: upstream.summary ?? '单轮自动执行完成',
                  reportedByAgent: false,
                  durationPrecision: safeFinishedAt ? 'measured' : 'estimated',
                });
                changed = true;
                continue;
              } else if (
                !upstream.hasPendingApproval &&
                (run.status !== 'queued' || exactQueuedCompletion)
              ) {
                if (exactQueuedCompletion) {
                  run.status = 'running';
                  run.startedAt = run.startedAt ?? run.queuedAt ?? run.scheduledAt;
                }
                if (!run.lastUpstreamIdleAt) {
                  run.lastUpstreamIdleAt = safeFinishedAt ?? postNowIso;
                  run.updatedAt = postNowIso;
                  changed = true;
                }
                const idleMs = postNowMs - Date.parse(run.lastUpstreamIdleAt);
                if (idleMs >= task.idleWarnMinutes * 60_000 && run.status !== 'idle_unreported') {
                  run.status = 'idle_unreported';
                  run.summary = `会话已空闲超过 ${task.idleWarnMinutes} 分钟但尚未收到 agent-hub schedule report 结单回报`;
                  run.updatedAt = postNowIso;
                  changed = true;
                }
              }
            } else if (upstream.phase === 'running' && run.lastUpstreamIdleAt) {
              // Multi-turn woke up again (e.g., cross-host callback arrived)! Clear idle warning cleanly.
              run.lastUpstreamIdleAt = null;
              if (run.status === 'idle_unreported') run.status = 'running';
              run.updatedAt = postNowIso;
              changed = true;
            }
          }
        }
      }
    } finally {
      this.reconciling = false;
    }

    if (changed) {
      this.refreshAllTaskRollups();
      this.persistRuns();
      this.persistTasks();
    }
  }

  async tick(): Promise<void> {
    if (this.closed || this.ticking) return;
    this.ticking = true;
    try {
      await this.reconcileActiveRuns();
      const now = this.nowFn();
      const nowMs = now.getTime();
      let tasksMutated = false;

      for (const task of this.tasks.values()) {
        if (!task.enabled || !task.nextRunAt) continue;
        const dueMs = Date.parse(task.nextRunAt);
        if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

        const overdueMs = nowMs - dueMs;
        const scheduledAtIso = task.nextRunAt;

        // Advance nextRunAt BEFORE dispatching so we never double-fire on slow dispatch.
        if (task.schedule.kind === 'once') {
          task.nextRunAt = null;
          task.enabled = false;
        } else {
          task.nextRunAt = computeNextScheduledRunAt(task.schedule, now, {
            anchorMs: Date.parse(task.createdAt) || nowMs,
          });
        }
        task.updatedAt = now.toISOString();
        tasksMutated = true;

        // Missed trigger handling (e.g. computer slept past scheduled time)
        if (overdueMs > 120_000) {
          if (task.onMissed === 'skip' || overdueMs > MISSED_RUN_GRACE_MS) {
            const skipRun: ScheduledTaskRunRecord = {
              runId: `run-${randomUUID().slice(0, 12)}`,
              scheduleId: task.id,
              operationId: randomUUID(),
              hostId: this.options.hostId,
              agent: task.agent,
              triggerSource: 'missed_recovery',
              completionMode: task.completionMode,
              status: 'skipped',
              scheduledAt: scheduledAtIso,
              finishedAt: now.toISOString(),
              summary: '电脑休眠或服务停止错过触发窗口，已按策略跳过本次',
              errorCode: 'MISSED_TRIGGER_SKIPPED',
              errorMessage: null,
              updatedAt: now.toISOString(),
            };
            this.runsById.set(skipRun.runId, skipRun);
            this.refreshTaskRollup(task.id);
            this.persistRuns();
            continue;
          }
        }

        // Concurrency protection: do not stack if previous run is still active
        if (this.hasActiveRun(task.id)) {
          const skipRun: ScheduledTaskRunRecord = {
            runId: `run-${randomUUID().slice(0, 12)}`,
            scheduleId: task.id,
            operationId: randomUUID(),
            hostId: this.options.hostId,
            agent: task.agent,
            triggerSource: 'schedule',
            completionMode: task.completionMode,
            status: 'skipped',
            scheduledAt: scheduledAtIso,
            finishedAt: now.toISOString(),
            summary: '上一次触发仍在运行或等待回调，并发保护已跳过本次',
            errorCode: 'CONCURRENCY_SKIPPED',
            errorMessage: null,
            updatedAt: now.toISOString(),
          };
          this.runsById.set(skipRun.runId, skipRun);
          this.refreshTaskRollup(task.id);
          this.persistRuns();
          continue;
        }

        const triggerSource: ScheduledTaskTriggerSource =
          overdueMs > 120_000 ? 'missed_recovery' : 'schedule';
        await this.executeDispatch(task, triggerSource, randomUUID(), scheduledAtIso);
      }

      if (tasksMutated) {
        this.persistTasks();
      }
    } finally {
      this.ticking = false;
    }
  }

  getCalendar(params: {
    range: 'day' | 'week' | 'month';
    date?: string;
    includePaused?: boolean;
  }): ScheduledTasksCalendarResult {
    const now = this.nowFn();
    const nowMs = now.getTime();
    const anchor =
      params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date)
        ? new Date(`${params.date}T00:00:00`)
        : new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const includePaused = params.includePaused ?? true;

    let rangeStart: Date;
    let rangeEnd: Date;
    if (params.range === 'day') {
      rangeStart = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), 0, 0, 0, 0);
      rangeEnd = new Date(
        anchor.getFullYear(),
        anchor.getMonth(),
        anchor.getDate(),
        23,
        59,
        59,
        999,
      );
    } else if (params.range === 'week') {
      const sun = new Date(
        anchor.getFullYear(),
        anchor.getMonth(),
        anchor.getDate() - anchor.getDay(),
      );
      rangeStart = new Date(sun.getFullYear(), sun.getMonth(), sun.getDate(), 0, 0, 0, 0);
      rangeEnd = new Date(sun.getFullYear(), sun.getMonth(), sun.getDate() + 6, 23, 59, 59, 999);
    } else {
      const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      const start = new Date(first.getFullYear(), first.getMonth(), 1 - first.getDay());
      rangeStart = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, 0, 0, 0);
      rangeEnd = new Date(
        start.getFullYear(),
        start.getMonth(),
        start.getDate() + 41,
        23,
        59,
        59,
        999,
      );
    }

    const fromMs = rangeStart.getTime();
    const toMs = rangeEnd.getTime();
    const blocks: ScheduledTaskCalendarBlock[] = [];
    const coveredMinuteKeys = new Set<string>();

    // 1. Historical & Live Runs (Real measured / live-growing durations!)
    for (const run of this.runsById.values()) {
      const task = this.tasks.get(run.scheduleId);
      if (!task) continue;
      if (!includePaused && !task.enabled && isTerminalScheduledRunStatus(run.status)) continue;
      const startIso = run.startedAt ?? run.scheduledAt;
      const startMs = Date.parse(startIso);
      if (!Number.isFinite(startMs) || startMs < fromMs || startMs > toMs) continue;

      const isActive = !isTerminalScheduledRunStatus(run.status);
      const durationMs = isActive
        ? Math.max(60_000, nowMs - startMs)
        : Math.max(1000, run.durationMs ?? 60_000);
      const endIso = isActive
        ? new Date(Math.max(nowMs, startMs + 60_000)).toISOString()
        : (run.finishedAt ?? new Date(startMs + durationMs).toISOString());

      const minuteBucket = Math.floor(Date.parse(run.scheduledAt) / 60_000);
      coveredMinuteKeys.add(`${task.id}:${minuteBucket}`);

      blocks.push({
        blockId: `run:${run.runId}`,
        kind: 'run',
        scheduleId: task.id,
        runId: run.runId,
        hostId: this.options.hostId,
        hostName: this.options.hostName,
        agent: task.agent,
        taskName: task.name,
        projectId: task.projectId,
        scheduleSummary: task.schedule.humanSummary,
        startAt: startIso,
        endAt: endIso,
        durationMs,
        durationSource: isActive ? 'live' : 'measured',
        status: run.status,
        completionMode: run.completionMode,
        enabled: task.enabled,
        summary: run.summary ?? null,
        errorMessage: run.errorMessage ?? null,
        threadId: run.threadId ?? null,
        conversationId: run.conversationId ?? null,
      });
    }

    // 2. Upcoming Planned Triggers (Auto-derived from rolling 5-run average OR default single-line slot!)
    // High-frequency interval tasks (<= 60m) are surfaced in the dedicated top "高频" strip rather than
    // flooding every 30-minute row across Day/Week/Month timelines.
    const upcomingStart = new Date(Math.max(fromMs, nowMs));
    for (const task of this.tasks.values()) {
      if (!task.enabled && !includePaused) continue;
      if (toMs < nowMs) continue;
      if (task.schedule.kind === 'interval' && (task.schedule.intervalMinutes ?? 60) <= 60) {
        continue;
      }
      const occurrences = expandUpcomingTaskOccurrences(task, upcomingStart, rangeEnd, 90);
      const hasEstimated =
        typeof task.estimatedDurationMinutes === 'number' && task.estimatedDurationMinutes > 0;
      const hasAvg = typeof task.averageDurationMs === 'number' && task.averageDurationMs > 0;
      const durationMs = hasEstimated
        ? task.estimatedDurationMinutes! * 60_000
        : hasAvg
          ? task.averageDurationMs!
          : SCHEDULED_TASK_DEFAULT_SLOT_MINUTES * 60_000;
      const durationSource = hasEstimated
        ? ('estimated' as const)
        : hasAvg
          ? ('historical_avg' as const)
          : ('default_slot' as const);

      for (const iso of occurrences) {
        const startMs = Date.parse(iso);
        const minuteBucket = Math.floor(startMs / 60_000);
        if (coveredMinuteKeys.has(`${task.id}:${minuteBucket}`)) continue;
        blocks.push({
          blockId: `up:${task.id}:${startMs}`,
          kind: 'upcoming',
          scheduleId: task.id,
          hostId: this.options.hostId,
          hostName: this.options.hostName,
          agent: task.agent,
          taskName: task.name,
          projectId: task.projectId,
          scheduleSummary: task.schedule.humanSummary,
          startAt: iso,
          endAt: new Date(startMs + durationMs).toISOString(),
          durationMs,
          durationSource,
          status: task.enabled ? 'scheduled' : 'paused',
          completionMode: task.completionMode,
          enabled: task.enabled,
          summary: task.lastRun?.summary ?? null,
          errorMessage: null,
        });
      }
    }

    blocks.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
    return {
      hostId: this.options.hostId,
      hostName: this.options.hostName,
      range: params.range,
      from: rangeStart.toISOString(),
      to: rangeEnd.toISOString(),
      checkedAt: now.toISOString(),
      blocks,
    };
  }
}
