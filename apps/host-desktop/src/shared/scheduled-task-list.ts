import {
  parseCronExpression,
  type ScheduledTaskCompletionMode,
  type ScheduledTaskRunStatus,
  type ScheduledTaskScheduleSpec,
} from '@codex-manage/protocol';
import type { DesktopScheduledTaskDto } from './ipc-contract.js';
import { scheduleLabel } from './scheduled-task-frequency.js';

export type ScheduledTaskSortKey =
  | 'default'
  | 'enabled'
  | 'name'
  | 'target'
  | 'schedule'
  | 'duration'
  | 'nextRun'
  | 'status'
  | 'createdAt';

export type SortDirection = 'asc' | 'desc';

export interface ScheduledTaskSortState {
  key: ScheduledTaskSortKey;
  direction: SortDirection;
}

export const DEFAULT_SCHEDULED_TASK_SORT: ScheduledTaskSortState = {
  key: 'default',
  direction: 'asc',
};

export interface ScheduledTaskSortPreset {
  value: string;
  label: string;
  state: ScheduledTaskSortState;
}

export const SCHEDULED_TASK_SORT_PRESETS: readonly ScheduledTaskSortPreset[] = [
  {
    value: 'default:asc',
    label: '默认（启用优先）',
    state: { key: 'default', direction: 'asc' },
  },
  {
    value: 'nextRun:asc',
    label: '下次触发（近→远）',
    state: { key: 'nextRun', direction: 'asc' },
  },
  {
    value: 'nextRun:desc',
    label: '下次触发（远→近）',
    state: { key: 'nextRun', direction: 'desc' },
  },
  {
    value: 'name:asc',
    label: '任务名称（A→Z）',
    state: { key: 'name', direction: 'asc' },
  },
  {
    value: 'name:desc',
    label: '任务名称（Z→A）',
    state: { key: 'name', direction: 'desc' },
  },
  {
    value: 'target:asc',
    label: '执行目标（Agent / 电脑）',
    state: { key: 'target', direction: 'asc' },
  },
  {
    value: 'schedule:asc',
    label: '触发频率（高频→低频）',
    state: { key: 'schedule', direction: 'asc' },
  },
  {
    value: 'schedule:desc',
    label: '触发频率（低频→高频）',
    state: { key: 'schedule', direction: 'desc' },
  },
  {
    value: 'duration:desc',
    label: '实测耗时（长→短）',
    state: { key: 'duration', direction: 'desc' },
  },
  {
    value: 'duration:asc',
    label: '实测耗时（短→长）',
    state: { key: 'duration', direction: 'asc' },
  },
  {
    value: 'status:asc',
    label: '最近状态（异常优先）',
    state: { key: 'status', direction: 'asc' },
  },
  {
    value: 'createdAt:desc',
    label: '创建时间（新→旧）',
    state: { key: 'createdAt', direction: 'desc' },
  },
  {
    value: 'createdAt:asc',
    label: '创建时间（旧→新）',
    state: { key: 'createdAt', direction: 'asc' },
  },
  {
    value: 'enabled:desc',
    label: '启停状态（已暂停优先）',
    state: { key: 'enabled', direction: 'desc' },
  },
] as const;

export type SortableColumnKey =
  'enabled' | 'name' | 'target' | 'schedule' | 'duration' | 'nextRun' | 'status';

const COLUMN_DEFAULT_DIRECTION: Record<SortableColumnKey, SortDirection> = {
  enabled: 'asc',
  name: 'asc',
  target: 'asc',
  schedule: 'asc',
  duration: 'desc',
  nextRun: 'asc',
  status: 'asc',
};

export function sortStateToValue(state: ScheduledTaskSortState): string {
  if (state.key === 'default') return 'default:asc';
  if (state.key === 'enabled' && state.direction === 'asc') return 'default:asc';
  return `${state.key}:${state.direction}`;
}

export function parseSortValue(value: string): ScheduledTaskSortState {
  const preset = SCHEDULED_TASK_SORT_PRESETS.find((item) => item.value === value);
  if (preset) return preset.state;
  const [rawKey, rawDir] = value.split(':');
  const direction: SortDirection = rawDir === 'desc' ? 'desc' : 'asc';
  switch (rawKey) {
    case 'enabled':
    case 'name':
    case 'target':
    case 'schedule':
    case 'duration':
    case 'nextRun':
    case 'status':
    case 'createdAt':
      return { key: rawKey, direction };
    default:
      return DEFAULT_SCHEDULED_TASK_SORT;
  }
}

export function cycleColumnSort(
  current: ScheduledTaskSortState,
  column: SortableColumnKey,
): ScheduledTaskSortState {
  if (column === 'enabled' && current.key === 'default') {
    return { key: 'enabled', direction: 'desc' };
  }
  const defaultDir = COLUMN_DEFAULT_DIRECTION[column];
  if (current.key !== column) {
    return { key: column, direction: defaultDir };
  }
  if (current.direction === defaultDir) {
    return { key: column, direction: defaultDir === 'asc' ? 'desc' : 'asc' };
  }
  return DEFAULT_SCHEDULED_TASK_SORT;
}

export function completionModeLabel(mode: ScheduledTaskCompletionMode): string {
  return mode === 'explicit' ? '需主动汇报' : '自动结束';
}

export function completionModeDetailLabel(mode: ScheduledTaskCompletionMode): string {
  return mode === 'explicit' ? '需主动汇报（适合多轮/跨机长任务）' : '自动结束（执行完自动结单）';
}

export function completionModeHint(mode: ScheduledTaskCompletionMode): string {
  return mode === 'explicit'
    ? '需等待 Agent 主动上报结果或人工确认后才标记完成'
    : '单轮执行完成后自动结束；若任务声明等待中则继续等待汇报';
}

function parseIsoMs(iso?: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function compareZh(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' });
}

function compareNullableNumbers(
  a: number | null,
  b: number | null,
  direction: SortDirection,
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return direction === 'asc' ? a - b : b - a;
}

const STATUS_PRIORITY: Record<ScheduledTaskRunStatus, number> = {
  failed: 0,
  timed_out: 1,
  idle_unreported: 2,
  running: 3,
  waiting: 4,
  queued: 5,
  succeeded: 6,
  cancelled: 7,
  skipped: 8,
};

function statusRank(entry: DesktopScheduledTaskDto): number {
  const st = entry.task.lastRun?.status;
  if (st) return STATUS_PRIORITY[st] ?? 8;
  return entry.task.enabled ? 9 : 10;
}

export function estimateScheduleCadenceMinutes(spec: ScheduledTaskScheduleSpec): number {
  switch (spec.kind) {
    case 'interval':
      return spec.intervalMinutes ?? 60;
    case 'daily':
      return 1440;
    case 'weekdays':
      return (1440 * 7) / 5;
    case 'weekly':
      return 1440 * 7;
    case 'monthly':
      return 1440 * 30;
    case 'once':
      return Number.MAX_SAFE_INTEGER - 1;
    case 'cron': {
      try {
        const parsed = parseCronExpression(spec.cron);
        const triggersPerDay = Math.max(1, parsed.hours.size * parsed.minutes.size);
        const monthFraction = parsed.months.size / 12;
        let daysPerYear: number;
        if (parsed.domWildcard && parsed.dowWildcard) {
          daysPerYear = 365 * monthFraction;
        } else if (!parsed.domWildcard && parsed.dowWildcard) {
          daysPerYear = parsed.daysOfMonth.size * parsed.months.size;
        } else if (parsed.domWildcard && !parsed.dowWildcard) {
          daysPerYear = (parsed.daysOfWeek.size / 7) * 365 * monthFraction;
        } else {
          daysPerYear = Math.min(
            365,
            parsed.daysOfMonth.size * parsed.months.size +
              (parsed.daysOfWeek.size / 7) * 365 * monthFraction,
          );
        }
        const triggersPerYear = Math.max(0.01, triggersPerDay * Math.max(0.01, daysPerYear));
        return (365 * 1440) / triggersPerYear;
      } catch {
        return Number.MAX_SAFE_INTEGER;
      }
    }
    default:
      return Number.MAX_SAFE_INTEGER;
  }
}

function compareDefaultTieBreak(a: DesktopScheduledTaskDto, b: DesktopScheduledTaskDto): number {
  const createdDiff = (parseIsoMs(b.task.createdAt) ?? 0) - (parseIsoMs(a.task.createdAt) ?? 0);
  if (createdDiff !== 0) return createdDiff;
  const nameDiff = compareZh(a.task.name, b.task.name);
  if (nameDiff !== 0) return nameDiff;
  const hostDiff = compareZh(a.hostName, b.hostName);
  if (hostDiff !== 0) return hostDiff;
  return a.task.id.localeCompare(b.task.id);
}

function compareEnabledFirst(a: DesktopScheduledTaskDto, b: DesktopScheduledTaskDto): number {
  if (a.task.enabled !== b.task.enabled) {
    return a.task.enabled ? -1 : 1;
  }
  if (a.task.enabled) {
    const nextDiff = compareNullableNumbers(
      parseIsoMs(a.task.nextRunAt),
      parseIsoMs(b.task.nextRunAt),
      'asc',
    );
    if (nextDiff !== 0) return nextDiff;
  }
  return compareDefaultTieBreak(a, b);
}

export function sortScheduledTasks(
  entries: readonly DesktopScheduledTaskDto[],
  sort: ScheduledTaskSortState = DEFAULT_SCHEDULED_TASK_SORT,
): DesktopScheduledTaskDto[] {
  const list = [...entries];
  const dirSign = sort.direction === 'asc' ? 1 : -1;

  list.sort((a, b) => {
    switch (sort.key) {
      case 'default':
        return compareEnabledFirst(a, b);
      case 'enabled': {
        if (a.task.enabled !== b.task.enabled) {
          return (a.task.enabled ? -1 : 1) * dirSign;
        }
        return compareEnabledFirst(a, b);
      }
      case 'name': {
        const diff = compareZh(a.task.name, b.task.name) * dirSign;
        if (diff !== 0) return diff;
        return compareEnabledFirst(a, b);
      }
      case 'target': {
        const agentDiff = compareZh(a.task.agent, b.task.agent) * dirSign;
        if (agentDiff !== 0) return agentDiff;
        if (a.isLocal !== b.isLocal) {
          return (a.isLocal ? -1 : 1) * dirSign;
        }
        const hostDiff = compareZh(a.hostName, b.hostName) * dirSign;
        if (hostDiff !== 0) return hostDiff;
        return compareEnabledFirst(a, b);
      }
      case 'schedule': {
        const cadenceDiff =
          (estimateScheduleCadenceMinutes(a.task.schedule) -
            estimateScheduleCadenceMinutes(b.task.schedule)) *
          dirSign;
        if (Math.abs(cadenceDiff) > 0.01) return cadenceDiff;
        const labelDiff =
          compareZh(scheduleLabel(a.task.schedule), scheduleLabel(b.task.schedule)) * dirSign;
        if (labelDiff !== 0) return labelDiff;
        return compareEnabledFirst(a, b);
      }
      case 'duration': {
        const aDur = a.task.averageDurationMs ?? a.task.lastRun?.durationMs ?? null;
        const bDur = b.task.averageDurationMs ?? b.task.lastRun?.durationMs ?? null;
        const diff = compareNullableNumbers(
          aDur && aDur > 0 ? aDur : null,
          bDur && bDur > 0 ? bDur : null,
          sort.direction,
        );
        if (diff !== 0) return diff;
        return compareEnabledFirst(a, b);
      }
      case 'nextRun': {
        const aNext = a.task.enabled ? parseIsoMs(a.task.nextRunAt) : null;
        const bNext = b.task.enabled ? parseIsoMs(b.task.nextRunAt) : null;
        const diff = compareNullableNumbers(aNext, bNext, sort.direction);
        if (diff !== 0) return diff;
        return compareEnabledFirst(a, b);
      }
      case 'status': {
        const rankDiff = (statusRank(a) - statusRank(b)) * dirSign;
        if (rankDiff !== 0) return rankDiff;
        const aRunMs = parseIsoMs(a.task.lastRun?.startedAt ?? a.task.lastRun?.scheduledAt);
        const bRunMs = parseIsoMs(b.task.lastRun?.startedAt ?? b.task.lastRun?.scheduledAt);
        const runDiff = compareNullableNumbers(aRunMs, bRunMs, 'desc');
        if (runDiff !== 0) return runDiff;
        return compareEnabledFirst(a, b);
      }
      case 'createdAt': {
        const diff = compareNullableNumbers(
          parseIsoMs(a.task.createdAt),
          parseIsoMs(b.task.createdAt),
          sort.direction,
        );
        if (diff !== 0) return diff;
        return compareDefaultTieBreak(a, b);
      }
      default:
        return compareEnabledFirst(a, b);
    }
  });

  return list;
}

export function scheduledTaskSelectionKey(
  entry: Pick<DesktopScheduledTaskDto, 'hostKey' | 'task'>,
): string {
  return `${entry.hostKey}:${entry.task.id}`;
}

export interface BatchSelectionSummary {
  visibleSelected: DesktopScheduledTaskDto[];
  selectedCount: number;
  canEnableEntries: DesktopScheduledTaskDto[];
  canPauseEntries: DesktopScheduledTaskDto[];
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
}

export function summarizeBatchSelection(
  visibleEntries: readonly DesktopScheduledTaskDto[],
  selectedKeys: ReadonlySet<string>,
): BatchSelectionSummary {
  const visibleSelected: DesktopScheduledTaskDto[] = [];
  const canEnableEntries: DesktopScheduledTaskDto[] = [];
  const canPauseEntries: DesktopScheduledTaskDto[] = [];
  for (const entry of visibleEntries) {
    if (!selectedKeys.has(scheduledTaskSelectionKey(entry))) continue;
    visibleSelected.push(entry);
    if (entry.task.enabled) canPauseEntries.push(entry);
    else canEnableEntries.push(entry);
  }
  const selectedCount = visibleSelected.length;
  const allVisibleSelected = visibleEntries.length > 0 && selectedCount === visibleEntries.length;
  const someVisibleSelected = selectedCount > 0 && !allVisibleSelected;
  return {
    visibleSelected,
    selectedCount,
    canEnableEntries,
    canPauseEntries,
    allVisibleSelected,
    someVisibleSelected,
  };
}

export function applyRangeSelection(
  visibleEntries: readonly DesktopScheduledTaskDto[],
  currentSelected: ReadonlySet<string>,
  anchorKey: string | null,
  targetKey: string,
  checked: boolean,
): Set<string> {
  const next = new Set(currentSelected);
  if (!anchorKey) {
    if (checked) next.add(targetKey);
    else next.delete(targetKey);
    return next;
  }
  const keys = visibleEntries.map(scheduledTaskSelectionKey);
  const startIdx = keys.indexOf(anchorKey);
  const endIdx = keys.indexOf(targetKey);
  if (startIdx === -1 || endIdx === -1) {
    if (checked) next.add(targetKey);
    else next.delete(targetKey);
    return next;
  }
  const [from, to] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
  for (let i = from; i <= to; i++) {
    const key = keys[i]!;
    if (checked) next.add(key);
    else next.delete(key);
  }
  return next;
}
