import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  CreateScheduledTaskInput,
  ScheduledTaskAgent,
  ScheduledTaskBusyPolicy,
  ScheduledTaskCompletionMode,
  ScheduledTaskDurationSource,
  ScheduledTaskMissedPolicy,
  ScheduledTaskRunRecord,
  ScheduledTaskRunStatus,
  ScheduledTaskSessionMode,
  UpdateScheduledTaskInput,
} from '@codex-manage/protocol';
import type {
  AgentModelCatalogsSnapshotDto,
  DefaultModelsSettingsDto,
  DesktopScheduledTaskCalendarBlockDto,
  DesktopScheduledTaskDto,
  ScheduledTaskHostSummaryDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import {
  buildShiftedSchedulePatch,
  canShiftScheduleStartTime,
  computeTimelineDragRange,
  DEFAULT_DRAFT_DURATION_MINUTES,
  formatMinutesDuration,
  formatMinutesHHMM,
  MAX_ESTIMATED_DURATION_MINUTES,
  MIN_DRAG_DURATION_MINUTES,
  MINUTES_PER_DAY,
  parseCronStartMinutes,
  relaxTimeoutForEstimatedDuration,
  resolveClickedSlotMinutes,
  updateCronStartTime,
  updateDatetimeLocalTime,
  yPxToRawMinutes,
  type TimelineDragMode,
} from '../../shared/scheduled-task-timeline.js';
import {
  backfillScheduledTaskModelState,
  createScheduledTaskModelState,
  handleScheduledTaskAgentChange,
  handleScheduledTaskEffortInput,
  handleScheduledTaskModelInput,
  handleScheduledTaskSessionModeChange,
  validateScheduledTaskModel,
  type ScheduledTaskFieldSource,
} from '../../shared/settings-helpers.js';

type CalendarMode = 'day' | 'week' | 'month' | 'list';
type ListStatusFilter = 'all' | 'enabled' | 'active' | 'paused' | 'attention';
type InspectorTab = 'config' | 'history';

interface ScheduledTasksPageProps {
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
  onTaskCountChange?: (count: number) => void;
}

interface PositionedCalendarCard {
  entry: DesktopScheduledTaskCalendarBlockDto;
  startMinute: number;
  endMinute: number;
  topPx: number;
  heightPx: number;
  col: number;
  totalCols: number;
  hiddenByOverflow: boolean;
  overflowGroupKey: string;
}

interface OverflowChip {
  key: string;
  startMinute: number;
  topPx: number;
  hiddenCount: number;
  entries: DesktopScheduledTaskCalendarBlockDto[];
}

interface DraftSlotState {
  date: Date;
  startMinutes: number;
  durationMinutes: number;
  durationCustomized: boolean;
}

interface ExistingDragPreview {
  blockId: string;
  startMinutes: number;
  durationMinutes: number;
}

interface ActiveTimelineDrag {
  target: 'empty' | 'draft' | 'existing';
  dragMode: TimelineDragMode;
  dayDate: Date;
  hourHeight: number;
  containerEl: HTMLElement;
  startClientY: number;
  anchorMinutes: number;
  initialStartMinutes: number;
  initialDurationMinutes: number;
  currentStartMinutes: number;
  currentDurationMinutes: number;
  moved: boolean;
  existingEntry?: DesktopScheduledTaskCalendarBlockDto;
  existingTask?: DesktopScheduledTaskDto;
  peersInSlot?: readonly DesktopScheduledTaskCalendarBlockDto[];
}

interface TaskFormState {
  hostKey: string;
  name: string;
  agent: ScheduledTaskAgent;
  scheduleKind: 'cron' | 'interval' | 'once';
  cron: string;
  intervalMinutes: number;
  onceLocal: string;
  timezone: string;
  sessionMode: ScheduledTaskSessionMode;
  threadId: string;
  projectId: string;
  model: string;
  effort: string;
  completionMode: ScheduledTaskCompletionMode;
  idleWarnMinutes: number;
  timeoutMinutes: number;
  estimatedDurationMinutes: string;
  onMissed: ScheduledTaskMissedPolicy;
  onBusy: ScheduledTaskBusyPolicy;
  prompt: string;
}

const DAY_HOUR_HEIGHT = 60;
const WEEK_HOUR_HEIGHT = 54;
const MIN_CARD_PX = 26;
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const AGENT_META: Record<
  ScheduledTaskAgent,
  { label: string; short: string; color: string; softBg: string; border: string }
> = {
  antigravity: {
    label: 'Antigravity',
    short: 'AGY',
    color: '#5856d6',
    softBg: 'rgba(88, 86, 214, 0.11)',
    border: 'rgba(88, 86, 214, 0.28)',
  },
  codex: {
    label: 'Codex',
    short: 'CDX',
    color: '#0071e3',
    softBg: 'rgba(0, 113, 227, 0.11)',
    border: 'rgba(0, 113, 227, 0.28)',
  },
  easywork: {
    label: 'EasyWork',
    short: 'EW',
    color: '#1b8a4b',
    softBg: 'rgba(27, 138, 75, 0.11)',
    border: 'rgba(27, 138, 75, 0.28)',
  },
};

function startOfDayLocal(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function addDays(date: Date, delta: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + delta);
  return next;
}

function startOfWeekSun(date: Date): Date {
  const d = startOfDayLocal(date);
  return addDays(d, -d.getDay());
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatTimeHHMM(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatDateTimeShort(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getMonth() + 1}/${d.getDate()} ${formatTimeHHMM(d)}`;
}

function formatDurationMs(ms?: number | null): string {
  if (!ms || ms <= 0) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

function statusLabelAndTone(status: ScheduledTaskRunStatus | 'scheduled' | 'paused'): {
  label: string;
  tone: 'neutral' | 'running' | 'success' | 'warn' | 'danger';
} {
  switch (status) {
    case 'running':
      return { label: '执行中', tone: 'running' };
    case 'waiting':
      return { label: '等待回执', tone: 'running' };
    case 'queued':
      return { label: '排队中', tone: 'running' };
    case 'succeeded':
      return { label: '已完成', tone: 'success' };
    case 'idle_unreported':
      return { label: '静默未汇报', tone: 'warn' };
    case 'timed_out':
      return { label: '已超时', tone: 'danger' };
    case 'failed':
      return { label: '失败', tone: 'danger' };
    case 'cancelled':
      return { label: '已取消', tone: 'neutral' };
    case 'skipped':
      return { label: '已跳过', tone: 'neutral' };
    case 'paused':
      return { label: '已暂停', tone: 'neutral' };
    case 'scheduled':
    default:
      return { label: '计划触发', tone: 'neutral' };
  }
}

function durationSourceTag(source: ScheduledTaskDurationSource): string {
  switch (source) {
    case 'measured':
      return '实测耗时';
    case 'live':
      return '实时增长';
    case 'historical_avg':
      return '历史均值';
    case 'estimated':
      return '预计时长';
    case 'default_slot':
    default:
      return '默认槽位';
  }
}

function isAttentionStatus(status?: ScheduledTaskRunStatus | 'scheduled' | 'paused'): boolean {
  return status === 'failed' || status === 'idle_unreported' || status === 'timed_out';
}

function isActiveStatus(status?: ScheduledTaskRunStatus | 'scheduled' | 'paused'): boolean {
  return status === 'running' || status === 'waiting' || status === 'queued';
}

function toDatetimeLocalValue(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function defaultNextHalfHourMinutes(now = new Date()): number {
  const next = Math.ceil((now.getHours() * 60 + now.getMinutes() + 1) / 30) * 30;
  return Math.min(23 * 60 + 30, Math.max(0, next));
}

function makeDefaultForm(
  hostKey: string,
  initialDate?: Date,
  initialStartMinutes?: number,
  initialEstimatedMinutes?: number | null,
): TaskFormState {
  const base = initialDate ? new Date(initialDate) : new Date();
  const startMin =
    typeof initialStartMinutes === 'number'
      ? Math.max(0, Math.min(MINUTES_PER_DAY - 1, Math.round(initialStartMinutes)))
      : defaultNextHalfHourMinutes(base);
  const hr = Math.floor(startMin / 60);
  const min = startMin % 60;
  base.setHours(hr, min, 0, 0);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const estValid =
    typeof initialEstimatedMinutes === 'number' &&
    Number.isFinite(initialEstimatedMinutes) &&
    initialEstimatedMinutes > 0
      ? Math.min(MAX_ESTIMATED_DURATION_MINUTES, Math.round(initialEstimatedMinutes))
      : null;
  return {
    hostKey,
    name: '',
    agent: 'antigravity',
    scheduleKind: 'cron',
    cron: `${min} ${hr} * * *`,
    intervalMinutes: 30,
    onceLocal: toDatetimeLocalValue(base),
    timezone: tz,
    sessionMode: 'new-archive',
    threadId: '',
    projectId: '',
    model: '',
    effort: '',
    completionMode: 'auto',
    idleWarnMinutes: 15,
    timeoutMinutes: relaxTimeoutForEstimatedDuration(60, estValid),
    estimatedDurationMinutes: estValid !== null ? String(estValid) : '',
    onMissed: 'skip',
    onBusy: 'queue',
    prompt: '',
  };
}

function taskToForm(entry: DesktopScheduledTaskDto): TaskFormState {
  const { task } = entry;
  const tz =
    task.schedule.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const baseDate = task.schedule.onceAt ? new Date(task.schedule.onceAt) : new Date();
  const scheduleKind: 'cron' | 'interval' | 'once' =
    task.schedule.kind === 'interval'
      ? 'interval'
      : task.schedule.kind === 'once'
        ? 'once'
        : 'cron';
  return {
    hostKey: entry.hostKey,
    name: task.name,
    agent: task.agent,
    scheduleKind,
    cron: task.schedule.cron || '0 9 * * *',
    intervalMinutes: task.schedule.intervalMinutes ?? 30,
    onceLocal: toDatetimeLocalValue(Number.isNaN(baseDate.getTime()) ? new Date() : baseDate),
    timezone: tz,
    sessionMode: task.sessionMode,
    threadId: task.threadId ?? '',
    projectId: task.projectId ?? '',
    model: task.model ?? '',
    effort: task.effort ?? '',
    completionMode: task.completionMode,
    idleWarnMinutes: task.idleWarnMinutes,
    timeoutMinutes: task.timeoutMinutes,
    estimatedDurationMinutes:
      typeof task.estimatedDurationMinutes === 'number' && task.estimatedDurationMinutes > 0
        ? String(task.estimatedDurationMinutes)
        : '',
    onMissed: task.onMissed,
    onBusy: task.onBusy,
    prompt: task.prompt,
  };
}

function buildScheduleFromForm(form: TaskFormState): CreateScheduledTaskInput['schedule'] {
  const timezone = form.timezone.trim() || undefined;
  if (form.scheduleKind === 'cron') {
    return {
      kind: 'cron',
      cron: form.cron.trim(),
      ...(timezone ? { timezone } : {}),
    };
  }
  if (form.scheduleKind === 'interval') {
    return {
      kind: 'interval',
      intervalMinutes: Math.max(5, Math.round(Number(form.intervalMinutes) || 30)),
      ...(timezone ? { timezone } : {}),
    };
  }
  const d = new Date(form.onceLocal);
  if (Number.isNaN(d.getTime())) {
    throw new Error('请选择有效的单次触发时间');
  }
  return {
    kind: 'once',
    onceAt: d.toISOString(),
    ...(timezone ? { timezone } : {}),
  };
}

function layoutDayCards(
  entries: DesktopScheduledTaskCalendarBlockDto[],
  dayDate: Date,
  hourHeight: number,
  maxVisibleCols: number,
): { cards: PositionedCalendarCard[]; overflowChips: OverflowChip[] } {
  const dayStartMs = startOfDayLocal(dayDate).getTime();
  const dayEndMs = dayStartMs + 24 * 60 * 60 * 1000;

  interface RawItem {
    entry: DesktopScheduledTaskCalendarBlockDto;
    startMinute: number;
    endMinute: number;
    topPx: number;
    heightPx: number;
    visualEndMinute: number;
  }

  const raw: RawItem[] = [];
  for (const entry of entries) {
    const sMs = Date.parse(entry.block.startAt);
    const eMs = Date.parse(entry.block.endAt);
    if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) continue;
    if (eMs <= dayStartMs || sMs >= dayEndMs) continue;
    const clampedStart = Math.max(dayStartMs, sMs);
    const clampedEnd = Math.min(dayEndMs, Math.max(clampedStart + 60_000, eMs));
    const startMinute = (clampedStart - dayStartMs) / 60_000;
    const endMinute = (clampedEnd - dayStartMs) / 60_000;
    const topPx = (startMinute / 60) * hourHeight;
    const naturalHeight = ((endMinute - startMinute) / 60) * hourHeight;
    const heightPx = Math.max(MIN_CARD_PX, naturalHeight);
    const visualEndMinute = startMinute + (heightPx / hourHeight) * 60;
    raw.push({ entry, startMinute, endMinute, topPx, heightPx, visualEndMinute });
  }

  raw.sort((a, b) => a.startMinute - b.startMinute || b.heightPx - a.heightPx);

  const clusters: RawItem[][] = [];
  let currentCluster: RawItem[] = [];
  let clusterEnd = -1;
  for (const item of raw) {
    if (currentCluster.length === 0 || item.startMinute < clusterEnd) {
      currentCluster.push(item);
      clusterEnd = Math.max(clusterEnd, item.visualEndMinute);
    } else {
      clusters.push(currentCluster);
      currentCluster = [item];
      clusterEnd = item.visualEndMinute;
    }
  }
  if (currentCluster.length > 0) clusters.push(currentCluster);

  const cards: PositionedCalendarCard[] = [];
  const overflowChips: OverflowChip[] = [];

  for (let cIdx = 0; cIdx < clusters.length; cIdx++) {
    const cluster = clusters[cIdx]!;
    const colEnds: number[] = [];
    const assigned: Array<{ item: RawItem; col: number }> = [];
    for (const item of cluster) {
      let placed = -1;
      for (let i = 0; i < colEnds.length; i++) {
        if (colEnds[i]! <= item.startMinute + 0.5) {
          placed = i;
          break;
        }
      }
      if (placed === -1) {
        placed = colEnds.length;
        colEnds.push(item.visualEndMinute);
      } else {
        colEnds[placed] = item.visualEndMinute;
      }
      assigned.push({ item, col: placed });
    }
    const rawCols = colEnds.length;
    const hasOverflow = rawCols > maxVisibleCols;
    const visibleCols = hasOverflow ? maxVisibleCols : rawCols;
    const groupKey = `${localDayKey(dayDate)}-cluster-${cIdx}`;

    const hiddenEntries: DesktopScheduledTaskCalendarBlockDto[] = [];
    for (const { item, col } of assigned) {
      const hidden = hasOverflow && col >= maxVisibleCols;
      if (hidden) hiddenEntries.push(item.entry);
      cards.push({
        entry: item.entry,
        startMinute: item.startMinute,
        endMinute: item.endMinute,
        topPx: item.topPx,
        heightPx: item.heightPx,
        col: hidden ? maxVisibleCols - 1 : col,
        totalCols: visibleCols,
        hiddenByOverflow: hidden,
        overflowGroupKey: groupKey,
      });
    }

    if (hiddenEntries.length > 0) {
      const first = cluster[0]!;
      overflowChips.push({
        key: groupKey,
        startMinute: first.startMinute,
        topPx: first.topPx,
        hiddenCount: hiddenEntries.length,
        entries: cluster.map((x) => x.entry),
      });
    }
  }

  return { cards, overflowChips };
}

function buildMiniMonthCells(anchor: Date): Array<{ date: Date; inMonth: boolean }> {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const start = addDays(first, -first.getDay());
  return Array.from({ length: 42 }, (_, idx) => {
    const d = addDays(start, idx);
    return { date: d, inMonth: d.getMonth() === anchor.getMonth() };
  });
}

function buildCliSnippet(entry: DesktopScheduledTaskDto): string {
  const peerFlag = entry.isLocal ? '' : ` --peer ${JSON.stringify(entry.hostName)}`;
  return `agent-hub schedule run${peerFlag} --id ${entry.task.id}`;
}

export function ScheduledTasksPage({ onToast, onTaskCountChange }: ScheduledTasksPageProps) {
  const [mode, setMode] = useState<CalendarMode>('day');
  const [selectedDate, setSelectedDate] = useState<Date>(() => startOfDayLocal(new Date()));
  const [nowTick, setNowTick] = useState<Date>(() => new Date());
  const [hostFilter, setHostFilter] = useState<string>('all');
  const [agentFilters, setAgentFilters] = useState<Record<ScheduledTaskAgent, boolean>>({
    antigravity: true,
    codex: true,
    easywork: true,
  });
  const [showPaused, setShowPaused] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [listStatusFilter, setListStatusFilter] = useState<ListStatusFilter>('all');

  const [hosts, setHosts] = useState<readonly ScheduledTaskHostSummaryDto[]>([]);
  const [tasks, setTasks] = useState<readonly DesktopScheduledTaskDto[]>([]);
  const [calendarBlocks, setCalendarBlocks] = useState<
    readonly DesktopScheduledTaskCalendarBlockDto[]
  >([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);

  const [selectedTaskRef, setSelectedTaskRef] = useState<{
    hostKey: string;
    scheduleId: string;
  } | null>(null);
  const [slotPeerBlocks, setSlotPeerBlocks] = useState<
    readonly DesktopScheduledTaskCalendarBlockDto[]
  >([]);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('config');
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [creating, setCreating] = useState<boolean>(false);
  const [draftSlot, setDraftSlot] = useState<DraftSlotState | null>(null);
  const [existingDragPreview, setExistingDragPreview] = useState<ExistingDragPreview | null>(null);
  const [isDraftDragging, setIsDraftDragging] = useState<boolean>(false);
  const activeDragRef = useRef<ActiveTimelineDrag | null>(null);
  const [form, setForm] = useState<TaskFormState>(() => makeDefaultForm('local'));
  const [defaultModels, setDefaultModels] = useState<DefaultModelsSettingsDto | null>(null);
  const [modelCatalogs, setModelCatalogs] = useState<AgentModelCatalogsSnapshotDto | null>(null);
  const [modelSource, setModelSource] = useState<ScheduledTaskFieldSource>('prefill');
  const [effortSource, setEffortSource] = useState<ScheduledTaskFieldSource>('prefill');
  const [runs, setRuns] = useState<readonly ScheduledTaskRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState<boolean>(false);
  const [hoveredCard, setHoveredCard] = useState<{
    entry: DesktopScheduledTaskCalendarBlockDto;
    x: number;
    y: number;
  } | null>(null);

  const calendarRangeKind: 'day' | 'week' | 'month' =
    mode === 'week' ? 'week' : mode === 'month' || mode === 'list' ? 'month' : 'day';

  const refreshData = useCallback(async () => {
    setLoading(true);
    try {
      const [tasksRes, calRes] = await Promise.all([
        window.hostDesktop.listScheduledTasks({
          ...(hostFilter !== 'all' ? { hostKey: hostFilter } : {}),
        }),
        window.hostDesktop.getScheduledTaskCalendar({
          ...(hostFilter !== 'all' ? { hostKey: hostFilter } : {}),
          range: calendarRangeKind,
          date: localDayKey(selectedDate),
          includePaused: showPaused,
        }),
      ]);
      setHosts(tasksRes.hosts);
      setTasks(tasksRes.tasks);
      setCalendarBlocks(calRes.blocks);
      onTaskCountChange?.(tasksRes.tasks.length);
    } catch (err) {
      onToast(formatUserVisibleError(err, '读取定时任务失败'), 'danger');
    } finally {
      setLoading(false);
    }
  }, [calendarRangeKind, hostFilter, onTaskCountChange, onToast, selectedDate, showPaused]);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  useEffect(() => {
    void window.hostDesktop
      .getUserSettings()
      .then((snap) => setDefaultModels(snap.settings.defaultModels))
      .catch(() => {
        /* Non-blocking default model prefill load. */
      });
    void window.hostDesktop
      .listAgentModelCatalogs()
      .then((cats) => setModelCatalogs(cats))
      .catch(() => {
        /* Non-blocking live model catalog load for scheduled task validation. */
      });
  }, []);

  // If user clicked Create before getUserSettings() finished, backfill untouched prefill fields.
  useEffect(() => {
    if (!creating || !defaultModels) return;
    setForm((prev) => {
      const next = backfillScheduledTaskModelState(
        {
          model: prev.model,
          effort: prev.effort,
          modelSource,
          effortSource,
        },
        prev.agent,
        prev.sessionMode,
        defaultModels,
      );
      if (next.model === prev.model && next.effort === prev.effort) return prev;
      return { ...prev, model: next.model, effort: next.effort };
    });
  }, [creating, defaultModels, effortSource, modelSource]);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowTick(new Date());
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  const selectedEntry = useMemo(() => {
    if (!selectedTaskRef) return null;
    return (
      tasks.find(
        (t) => t.hostKey === selectedTaskRef.hostKey && t.task.id === selectedTaskRef.scheduleId,
      ) ?? null
    );
  }, [selectedTaskRef, tasks]);

  useEffect(() => {
    if (creating) return;
    if (selectedEntry) {
      setForm(taskToForm(selectedEntry));
    }
  }, [creating, selectedEntry]);

  const refreshRuns = useCallback(async () => {
    if (!selectedEntry) {
      setRuns([]);
      return;
    }
    setRunsLoading(true);
    try {
      const res = await window.hostDesktop.listScheduledTaskRuns({
        hostKey: selectedEntry.hostKey,
        scheduleId: selectedEntry.task.id,
        limit: 30,
      });
      setRuns(res.runs);
    } catch {
      setRuns([]);
    } finally {
      setRunsLoading(false);
    }
  }, [selectedEntry]);

  useEffect(() => {
    if (selectedEntry && !creating) {
      void refreshRuns();
    }
  }, [creating, refreshRuns, selectedEntry]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredTasks = useMemo(() => {
    return tasks.filter((entry) => {
      if (!agentFilters[entry.task.agent]) return false;
      if (!showPaused && !entry.task.enabled) return false;
      if (normalizedQuery) {
        const hay =
          `${entry.task.name} ${entry.task.prompt} ${entry.hostName} ${entry.task.agent}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) return false;
      }
      return true;
    });
  }, [agentFilters, normalizedQuery, showPaused, tasks]);

  const filteredCalendarBlocks = useMemo(() => {
    return calendarBlocks.filter((entry) => {
      if (!agentFilters[entry.block.agent]) return false;
      if (!showPaused && !entry.block.enabled) return false;
      if (normalizedQuery) {
        const hay =
          `${entry.block.taskName} ${entry.block.scheduleSummary} ${entry.block.summary ?? ''} ${entry.hostName} ${entry.block.agent}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) return false;
      }
      return true;
    });
  }, [agentFilters, calendarBlocks, normalizedQuery, showPaused]);

  const filteredHighFreq = useMemo(() => {
    return filteredTasks.filter((entry) => entry.task.schedule.kind === 'interval');
  }, [filteredTasks]);

  const attentionCount = useMemo(
    () => tasks.filter((t) => isAttentionStatus(t.task.lastRun?.status)).length,
    [tasks],
  );

  const listFilteredTasks = useMemo(() => {
    return filteredTasks.filter((entry) => {
      switch (listStatusFilter) {
        case 'enabled':
          return entry.task.enabled;
        case 'active':
          return isActiveStatus(entry.task.lastRun?.status);
        case 'paused':
          return !entry.task.enabled;
        case 'attention':
          return isAttentionStatus(entry.task.lastRun?.status);
        case 'all':
        default:
          return true;
      }
    });
  }, [filteredTasks, listStatusFilter]);

  const defaultCreateHostKey = useMemo(() => {
    if (hostFilter !== 'all') return hostFilter;
    const supported = hosts.find((h) => h.supported && h.reachable);
    return supported?.hostKey ?? 'local';
  }, [hostFilter, hosts]);

  const tasksByKey = useMemo(() => {
    const map = new Map<string, DesktopScheduledTaskDto>();
    for (const entry of tasks) {
      map.set(`${entry.hostKey}:${entry.task.id}`, entry);
    }
    return map;
  }, [tasks]);

  const openCreateMode = useCallback(
    (
      date?: Date,
      startMinutes?: number,
      options?: {
        durationMinutes?: number;
        durationCustomized?: boolean;
        keepFormValues?: boolean;
        openDrawerIfNeeded?: boolean;
      },
    ) => {
      const targetDate = startOfDayLocal(date ?? selectedDate);
      const targetStartMinutes =
        typeof startMinutes === 'number'
          ? Math.max(0, Math.min(MINUTES_PER_DAY - 1, Math.round(startMinutes)))
          : defaultNextHalfHourMinutes();
      const preserveExistingDuration = Boolean(
        options?.keepFormValues &&
        creating &&
        !options?.durationCustomized &&
        draftSlot?.durationCustomized,
      );
      const durationCustomized = Boolean(options?.durationCustomized) || preserveExistingDuration;
      const requestedDuration =
        typeof options?.durationMinutes === 'number' && options.durationMinutes > 0
          ? options.durationMinutes
          : preserveExistingDuration && draftSlot
            ? draftSlot.durationMinutes
            : DEFAULT_DRAFT_DURATION_MINUTES;
      const durationMinutes = Math.max(
        MIN_DRAG_DURATION_MINUTES,
        Math.min(MINUTES_PER_DAY - targetStartMinutes, Math.round(requestedDuration)),
      );
      const estimatedForForm = durationCustomized ? durationMinutes : null;

      setCreating(true);
      setSelectedTaskRef(null);
      setSlotPeerBlocks([]);
      setDraftSlot({
        date: targetDate,
        startMinutes: targetStartMinutes,
        durationMinutes,
        durationCustomized,
      });

      if (options?.keepFormValues && creating) {
        setForm((prev) => ({
          ...prev,
          cron: updateCronStartTime(prev.cron, targetStartMinutes),
          onceLocal: updateDatetimeLocalTime(prev.onceLocal, targetDate, targetStartMinutes),
          estimatedDurationMinutes: estimatedForForm !== null ? String(estimatedForForm) : '',
          timeoutMinutes: relaxTimeoutForEstimatedDuration(prev.timeoutMinutes, estimatedForForm),
        }));
      } else {
        const baseForm = makeDefaultForm(
          defaultCreateHostKey,
          targetDate,
          targetStartMinutes,
          estimatedForForm,
        );
        const modelState = createScheduledTaskModelState(
          baseForm.agent,
          baseForm.sessionMode,
          defaultModels,
        );
        setForm({
          ...baseForm,
          model: modelState.model,
          effort: modelState.effort,
        });
        setModelSource(modelState.modelSource);
        setEffortSource(modelState.effortSource);
      }

      setInspectorTab('config');
      if (mode !== 'day' && options?.openDrawerIfNeeded !== false) {
        setDrawerOpen(true);
      }
    },
    [creating, defaultCreateHostKey, defaultModels, draftSlot, mode, selectedDate],
  );

  const openTaskInspector = useCallback(
    (
      hostKey: string,
      scheduleId: string,
      peersInSlot: readonly DesktopScheduledTaskCalendarBlockDto[] = [],
    ) => {
      setCreating(false);
      setDraftSlot(null);
      setModelSource('saved');
      setEffortSource('saved');
      setSelectedTaskRef({ hostKey, scheduleId });
      setSlotPeerBlocks(peersInSlot);
      setInspectorTab('config');
      if (mode !== 'day') setDrawerOpen(true);
    },
    [mode],
  );

  const applyDraftSlotUpdate = useCallback(
    (
      dayDate: Date,
      nextStartMinutes: number,
      nextDurationMinutes: number,
      customizeDuration: boolean,
    ) => {
      setDraftSlot((prev) => ({
        date: startOfDayLocal(dayDate),
        startMinutes: nextStartMinutes,
        durationMinutes: nextDurationMinutes,
        durationCustomized: customizeDuration ? true : (prev?.durationCustomized ?? false),
      }));
      setForm((prev) => ({
        ...prev,
        cron: updateCronStartTime(prev.cron, nextStartMinutes),
        onceLocal: updateDatetimeLocalTime(prev.onceLocal, dayDate, nextStartMinutes),
        ...(customizeDuration
          ? {
              estimatedDurationMinutes: String(nextDurationMinutes),
              timeoutMinutes: relaxTimeoutForEstimatedDuration(
                prev.timeoutMinutes,
                nextDurationMinutes,
              ),
            }
          : {}),
      }));
    },
    [],
  );

  const commitExistingCardDrag = useCallback(
    async (
      taskEntry: DesktopScheduledTaskDto,
      blockStartDate: Date,
      originalStartMinutes: number,
      originalDurationMinutes: number,
      nextStartMinutes: number,
      nextDurationMinutes: number,
      dragMode: TimelineDragMode,
    ) => {
      const startChanged =
        (dragMode === 'move' || dragMode === 'resize-top') &&
        Math.round(nextStartMinutes) !== Math.round(originalStartMinutes);
      const durationChanged =
        (dragMode === 'resize-top' || dragMode === 'resize-bottom') &&
        (Math.round(nextDurationMinutes) !== Math.round(originalDurationMinutes) ||
          taskEntry.task.estimatedDurationMinutes == null);
      if (!startChanged && !durationChanged) return;

      const input: UpdateScheduledTaskInput = {};
      if (startChanged) {
        const nextSchedule = buildShiftedSchedulePatch(
          taskEntry.task.schedule,
          blockStartDate,
          originalStartMinutes,
          nextStartMinutes,
        );
        if (nextSchedule) {
          input.schedule = nextSchedule;
        }
      }
      let relaxedTimeout: number | null = null;
      if (durationChanged) {
        const clampedDuration = Math.max(
          MIN_DRAG_DURATION_MINUTES,
          Math.min(MAX_ESTIMATED_DURATION_MINUTES, Math.round(nextDurationMinutes)),
        );
        input.estimatedDurationMinutes = clampedDuration;
        if (clampedDuration > taskEntry.task.timeoutMinutes) {
          input.timeoutMinutes = clampedDuration;
          relaxedTimeout = clampedDuration;
        }
      }
      if (!input.schedule && input.estimatedDurationMinutes === undefined) return;

      setSaving(true);
      try {
        await window.hostDesktop.updateScheduledTask({
          hostKey: taskEntry.hostKey,
          scheduleId: taskEntry.task.id,
          input,
        });
        const endMinutes = Math.min(MINUTES_PER_DAY, nextStartMinutes + nextDurationMinutes);
        const timeSummary = `${formatMinutesHHMM(nextStartMinutes)}–${formatMinutesHHMM(endMinutes)}（${formatMinutesDuration(nextDurationMinutes)}）`;
        const timeoutNote =
          relaxedTimeout !== null ? `，超时封顶已自动放宽至 ${relaxedTimeout} 分钟` : '';
        onToast(`已调整「${taskEntry.task.name}」：${timeSummary}${timeoutNote}`);
        await refreshData();
      } catch (err) {
        onToast(formatUserVisibleError(err, '调整定时任务时间失败'), 'danger');
      } finally {
        setSaving(false);
      }
    },
    [onToast, refreshData],
  );

  useEffect(() => {
    const setBodyDragCursor = (drag: ActiveTimelineDrag | null) => {
      document.body.classList.remove('sched-dragging-ns', 'sched-dragging-move');
      if (!drag) return;
      if (drag.dragMode === 'move') {
        document.body.classList.add('sched-dragging-move');
      } else {
        document.body.classList.add('sched-dragging-ns');
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const drag = activeDragRef.current;
      if (!drag) return;
      const threshold = drag.target === 'draft' ? 3 : 6;
      if (!drag.moved && Math.abs(e.clientY - drag.startClientY) < threshold) {
        return;
      }
      if (!drag.moved) {
        drag.moved = true;
        setHoveredCard(null);
        setBodyDragCursor(drag);
        if (drag.target === 'draft' || drag.target === 'empty') {
          setIsDraftDragging(true);
        }
      }

      const rect = drag.containerEl.getBoundingClientRect();
      const pointerMinutes = yPxToRawMinutes(e.clientY - rect.top, drag.hourHeight);
      const next = computeTimelineDragRange({
        mode: drag.dragMode,
        anchorMinutes: drag.anchorMinutes,
        initialStartMinutes: drag.initialStartMinutes,
        initialDurationMinutes: drag.initialDurationMinutes,
        pointerMinutes,
      });
      drag.currentStartMinutes = next.startMinutes;
      drag.currentDurationMinutes = next.durationMinutes;

      if (drag.target === 'empty') {
        if (!creating) {
          openCreateMode(drag.dayDate, next.startMinutes, {
            durationMinutes: next.durationMinutes,
            durationCustomized: true,
            keepFormValues: false,
            openDrawerIfNeeded: false,
          });
        } else {
          applyDraftSlotUpdate(drag.dayDate, next.startMinutes, next.durationMinutes, true);
        }
      } else if (drag.target === 'draft') {
        const customizeDuration =
          drag.dragMode === 'resize-top' || drag.dragMode === 'resize-bottom';
        applyDraftSlotUpdate(
          drag.dayDate,
          next.startMinutes,
          next.durationMinutes,
          customizeDuration,
        );
      } else if (drag.target === 'existing' && drag.existingEntry) {
        setExistingDragPreview({
          blockId: drag.existingEntry.block.blockId,
          startMinutes: next.startMinutes,
          durationMinutes: next.durationMinutes,
        });
      }
    };

    const finishDrag = (cancelled: boolean) => {
      const drag = activeDragRef.current;
      if (!drag) return;
      activeDragRef.current = null;
      setBodyDragCursor(null);
      setIsDraftDragging(false);
      setExistingDragPreview(null);

      if (cancelled) return;

      if (drag.target === 'empty') {
        if (!drag.moved) {
          openCreateMode(drag.dayDate, drag.initialStartMinutes, {
            keepFormValues: creating,
          });
        } else {
          openCreateMode(drag.dayDate, drag.currentStartMinutes, {
            durationMinutes: drag.currentDurationMinutes,
            durationCustomized: true,
            keepFormValues: true,
          });
        }
      } else if (drag.target === 'existing' && drag.existingEntry) {
        if (!drag.moved) {
          openTaskInspector(
            drag.existingEntry.hostKey,
            drag.existingEntry.block.scheduleId,
            drag.peersInSlot ?? [],
          );
        } else if (drag.existingTask) {
          void commitExistingCardDrag(
            drag.existingTask,
            drag.dayDate,
            drag.initialStartMinutes,
            drag.initialDurationMinutes,
            drag.currentStartMinutes,
            drag.currentDurationMinutes,
            drag.dragMode,
          );
        }
      }
    };

    const handlePointerUp = () => finishDrag(false);
    const handlePointerCancel = () => finishDrag(true);

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      document.body.classList.remove('sched-dragging-ns', 'sched-dragging-move');
    };
  }, [applyDraftSlotUpdate, commitExistingCardDrag, creating, openCreateMode, openTaskInspector]);

  const startEmptySlotPointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    dayDate: Date,
    hr: number,
    hourHeight: number,
    containerSelector: string,
  ) => {
    if (e.button !== 0) return;
    const rowRect = e.currentTarget.getBoundingClientRect();
    const containerEl = e.currentTarget.closest(containerSelector) as HTMLElement | null;
    if (!containerEl) return;
    const offsetYInHour = e.clientY - rowRect.top;
    const clickedSlotMinutes = resolveClickedSlotMinutes(hr, offsetYInHour, hourHeight);
    activeDragRef.current = {
      target: 'empty',
      dragMode: 'create',
      dayDate: startOfDayLocal(dayDate),
      hourHeight,
      containerEl,
      startClientY: e.clientY,
      anchorMinutes: clickedSlotMinutes,
      initialStartMinutes: clickedSlotMinutes,
      initialDurationMinutes: DEFAULT_DRAFT_DURATION_MINUTES,
      currentStartMinutes: clickedSlotMinutes,
      currentDurationMinutes: DEFAULT_DRAFT_DURATION_MINUTES,
      moved: false,
    };
  };

  const startDraftPointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    dragMode: 'move' | 'resize-top' | 'resize-bottom',
    hourHeight: number,
    containerSelector: string,
  ) => {
    if (e.button !== 0 || !draftSlot) return;
    e.stopPropagation();
    const containerEl = e.currentTarget.closest(containerSelector) as HTMLElement | null;
    if (!containerEl) return;
    const rect = containerEl.getBoundingClientRect();
    const anchorMinutes = yPxToRawMinutes(e.clientY - rect.top, hourHeight);
    activeDragRef.current = {
      target: 'draft',
      dragMode,
      dayDate: draftSlot.date,
      hourHeight,
      containerEl,
      startClientY: e.clientY,
      anchorMinutes,
      initialStartMinutes: draftSlot.startMinutes,
      initialDurationMinutes: draftSlot.durationMinutes,
      currentStartMinutes: draftSlot.startMinutes,
      currentDurationMinutes: draftSlot.durationMinutes,
      moved: false,
    };
  };

  const startExistingCardPointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    card: PositionedCalendarCard,
    dayDate: Date,
    dragMode: 'move' | 'resize-top' | 'resize-bottom',
    hourHeight: number,
    containerSelector: string,
    peersInSlot: readonly DesktopScheduledTaskCalendarBlockDto[],
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const { block, hostKey } = card.entry;
    const taskEntry = tasksByKey.get(`${hostKey}:${block.scheduleId}`);
    const isUpcoming = block.kind === 'upcoming' && Boolean(taskEntry);
    const canShift =
      isUpcoming && taskEntry ? canShiftScheduleStartTime(taskEntry.task.schedule) : false;

    if (!isUpcoming || ((dragMode === 'move' || dragMode === 'resize-top') && !canShift)) {
      if (dragMode === 'move') {
        openTaskInspector(hostKey, block.scheduleId, peersInSlot);
      }
      return;
    }

    const containerEl = e.currentTarget.closest(containerSelector) as HTMLElement | null;
    if (!containerEl || !taskEntry) return;
    const rect = containerEl.getBoundingClientRect();
    const anchorMinutes = yPxToRawMinutes(e.clientY - rect.top, hourHeight);
    const initialStartMinutes = Math.round(card.startMinute);
    const initialDurationMinutes = Math.max(
      MIN_DRAG_DURATION_MINUTES,
      Math.round(card.endMinute - card.startMinute),
    );
    activeDragRef.current = {
      target: 'existing',
      dragMode,
      dayDate: startOfDayLocal(dayDate),
      hourHeight,
      containerEl,
      startClientY: e.clientY,
      anchorMinutes,
      initialStartMinutes,
      initialDurationMinutes,
      currentStartMinutes: initialStartMinutes,
      currentDurationMinutes: initialDurationMinutes,
      moved: false,
      existingEntry: card.entry,
      existingTask: taskEntry,
      peersInSlot,
    };
  };

  const handleSaveForm = async () => {
    if (!form.name.trim()) {
      onToast('请填写定时任务名称', 'danger');
      return;
    }
    if (!form.prompt.trim()) {
      onToast('请填写发送给 Agent 的提示词', 'danger');
      return;
    }
    const rawEstimated = form.estimatedDurationMinutes.trim();
    let parsedEstimated: number | null = null;
    if (rawEstimated !== '') {
      const n = Number(rawEstimated);
      if (!Number.isInteger(n) || n < 1 || n > MAX_ESTIMATED_DURATION_MINUTES) {
        onToast(`预计时长须为 1–${MAX_ESTIMATED_DURATION_MINUTES} 的整数（分钟）`, 'danger');
        return;
      }
      parsedEstimated = n;
    }
    const modelError = validateScheduledTaskModel(
      form.agent,
      form.model,
      form.effort,
      modelCatalogs?.[form.agent],
    );
    if (modelError) {
      onToast(modelError, 'danger');
      return;
    }
    const effectiveTimeoutMinutes = relaxTimeoutForEstimatedDuration(
      Math.max(1, Number(form.timeoutMinutes) || 60),
      parsedEstimated,
    );
    setSaving(true);
    try {
      const schedule = buildScheduleFromForm(form);
      if (creating) {
        const input: CreateScheduledTaskInput = {
          name: form.name.trim(),
          agent: form.agent,
          schedule,
          prompt: form.prompt.trim(),
          sessionMode: form.sessionMode,
          ...(form.threadId.trim() ? { threadId: form.threadId.trim() } : {}),
          ...(form.projectId.trim() ? { projectId: form.projectId.trim() } : {}),
          ...(form.model.trim() ? { model: form.model.trim() } : {}),
          ...(form.effort.trim() ? { effort: form.effort.trim() } : {}),
          completionMode: form.completionMode,
          idleWarnMinutes: Math.max(1, Number(form.idleWarnMinutes) || 15),
          timeoutMinutes: effectiveTimeoutMinutes,
          ...(parsedEstimated !== null ? { estimatedDurationMinutes: parsedEstimated } : {}),
          onMissed: form.onMissed,
          onBusy: form.onBusy,
        };
        const created = await window.hostDesktop.createScheduledTask({
          hostKey: form.hostKey,
          input,
        });
        setCreating(false);
        setDraftSlot(null);
        setSelectedTaskRef({ hostKey: created.hostKey, scheduleId: created.task.id });
        onToast(`已创建定时任务「${created.task.name}」`);
      } else if (selectedEntry) {
        const shouldSendEstimated =
          parsedEstimated !== null || selectedEntry.task.estimatedDurationMinutes != null;
        const input: UpdateScheduledTaskInput = {
          name: form.name.trim(),
          agent: form.agent,
          schedule,
          prompt: form.prompt.trim(),
          sessionMode: form.sessionMode,
          threadId: form.threadId.trim() ? form.threadId.trim() : null,
          projectId: form.projectId.trim() ? form.projectId.trim() : null,
          model: form.model.trim() ? form.model.trim() : null,
          effort: form.effort.trim() ? form.effort.trim() : null,
          completionMode: form.completionMode,
          idleWarnMinutes: Math.max(1, Number(form.idleWarnMinutes) || 15),
          timeoutMinutes: effectiveTimeoutMinutes,
          ...(shouldSendEstimated ? { estimatedDurationMinutes: parsedEstimated } : {}),
          onMissed: form.onMissed,
          onBusy: form.onBusy,
        };
        await window.hostDesktop.updateScheduledTask({
          hostKey: selectedEntry.hostKey,
          scheduleId: selectedEntry.task.id,
          input,
        });
        onToast(`已保存定时任务「${form.name.trim()}」`);
      }
      await refreshData();
    } catch (err) {
      onToast(formatUserVisibleError(err, '保存定时任务失败'), 'danger');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (entry: DesktopScheduledTaskDto, enabled: boolean) => {
    try {
      await window.hostDesktop.setScheduledTaskEnabled({
        hostKey: entry.hostKey,
        scheduleId: entry.task.id,
        enabled,
      });
      onToast(enabled ? `已启用「${entry.task.name}」` : `已暂停「${entry.task.name}」`);
      await refreshData();
    } catch (err) {
      onToast(formatUserVisibleError(err, '切换状态失败'), 'danger');
    }
  };

  const handleRunNow = async (entry: DesktopScheduledTaskDto) => {
    try {
      const run = await window.hostDesktop.runScheduledTask({
        hostKey: entry.hostKey,
        scheduleId: entry.task.id,
        triggerSource: 'manual',
      });
      onToast(
        run.status === 'failed'
          ? `触发失败：${run.errorMessage ?? '未知错误'}`
          : `已立即派发「${entry.task.name}」`,
        run.status === 'failed' ? 'danger' : 'success',
      );
      await refreshData();
      if (selectedEntry?.task.id === entry.task.id) {
        await refreshRuns();
      }
    } catch (err) {
      onToast(formatUserVisibleError(err, '触发执行失败'), 'danger');
    }
  };

  const handleDeleteTask = async (entry: DesktopScheduledTaskDto) => {
    try {
      await window.hostDesktop.deleteScheduledTask({
        hostKey: entry.hostKey,
        scheduleId: entry.task.id,
      });
      if (selectedTaskRef?.scheduleId === entry.task.id) {
        setSelectedTaskRef(null);
        setDrawerOpen(false);
      }
      onToast(`已删除定时任务「${entry.task.name}」`);
      await refreshData();
    } catch (err) {
      onToast(formatUserVisibleError(err, '删除失败'), 'danger');
    }
  };

  const handleManualReport = async (
    entry: DesktopScheduledTaskDto,
    run: ScheduledTaskRunRecord,
    status: 'succeeded' | 'failed' | 'cancelled',
  ) => {
    try {
      await window.hostDesktop.reportScheduledTaskRun({
        hostKey: entry.hostKey,
        report: {
          runId: run.runId,
          status,
          summary:
            status === 'succeeded'
              ? '已由用户在桌面管理器确认完成'
              : status === 'cancelled'
                ? '已由用户在桌面管理器取消'
                : '已由用户在桌面管理器标记失败',
          reportedByAgent: false,
        },
      });
      onToast('已更新运行收口状态');
      await refreshData();
      await refreshRuns();
    } catch (err) {
      onToast(formatUserVisibleError(err, '更新收口状态失败'), 'danger');
    }
  };

  const handleCopyCli = async (entry: DesktopScheduledTaskDto) => {
    try {
      await window.hostDesktop.copyTextToClipboard(buildCliSnippet(entry));
      onToast('已复制 CLI 命令');
    } catch {
      onToast('复制失败', 'danger');
    }
  };

  const navigatePeriod = (delta: number) => {
    if (mode === 'day') {
      setSelectedDate((d) => addDays(d, delta));
    } else if (mode === 'week') {
      setSelectedDate((d) => addDays(d, delta * 7));
    } else {
      setSelectedDate((d) => new Date(d.getFullYear(), d.getMonth() + delta, 1));
    }
  };

  const dayLayout = useMemo(
    () => layoutDayCards(filteredCalendarBlocks, selectedDate, DAY_HOUR_HEIGHT, 3),
    [filteredCalendarBlocks, selectedDate],
  );

  const weekDays = useMemo(() => {
    const start = startOfWeekSun(selectedDate);
    return Array.from({ length: 7 }, (_, i) => addDays(start, i));
  }, [selectedDate]);

  const weekLayouts = useMemo(
    () =>
      weekDays.map((day) => ({
        day,
        ...layoutDayCards(filteredCalendarBlocks, day, WEEK_HOUR_HEIGHT, 2),
      })),
    [filteredCalendarBlocks, weekDays],
  );

  const monthCells = useMemo(() => buildMiniMonthCells(selectedDate), [selectedDate]);
  const blocksByDayKey = useMemo(() => {
    const map = new Map<string, DesktopScheduledTaskCalendarBlockDto[]>();
    for (const entry of filteredCalendarBlocks) {
      const d = new Date(entry.block.startAt);
      if (Number.isNaN(d.getTime())) continue;
      const key = localDayKey(d);
      const list = map.get(key) ?? [];
      list.push(entry);
      map.set(key, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Date.parse(a.block.startAt) - Date.parse(b.block.startAt));
    }
    return map;
  }, [filteredCalendarBlocks]);

  const nowMinutes = nowTick.getHours() * 60 + nowTick.getMinutes();

  const renderCardInner = (
    card: PositionedCalendarCard,
    override?: { startMinutes: number; durationMinutes: number; heightPx: number },
  ) => {
    const { block, hostName, isLocal } = card.entry;
    const meta = AGENT_META[block.agent];
    const startStr = override
      ? formatMinutesHHMM(override.startMinutes)
      : formatTimeHHMM(new Date(block.startAt));
    const endStr = override
      ? formatMinutesHHMM(
          Math.min(MINUTES_PER_DAY, override.startMinutes + override.durationMinutes),
        )
      : formatTimeHHMM(new Date(block.endAt));
    const durStr = override
      ? formatMinutesDuration(override.durationMinutes)
      : formatDurationMs(block.durationMs);
    const sourceLabel = override ? '预计时长' : durationSourceTag(block.durationSource);
    const st = statusLabelAndTone(block.status);
    const h = override ? override.heightPx : card.heightPx;

    if (h < 32) {
      return (
        <div className="sched-card-line1">
          <span className="sched-card-time">{startStr}</span>
          <span className="sched-card-title">{block.taskName}</span>
          {isActiveStatus(block.status) && <span className="sched-live-dot" />}
          <span className="sched-card-agent-mini" style={{ color: meta.color }}>
            {override ? durStr : meta.short}
          </span>
        </div>
      );
    }
    if (h < 58) {
      return (
        <>
          <div className="sched-card-line1">
            <span className="sched-card-title">{block.taskName}</span>
            <span className="sched-card-agent-mini" style={{ color: meta.color }}>
              {meta.short}
            </span>
          </div>
          <div className="sched-card-line2">
            <span>
              {startStr}–{endStr} · {durStr}
            </span>
            <span className={`sched-status-mini tone-${st.tone}`}>{st.label}</span>
          </div>
        </>
      );
    }
    if (h < 86) {
      return (
        <>
          <div className="sched-card-line1">
            <span className="sched-card-title">{block.taskName}</span>
            <span className={`sched-status-mini tone-${st.tone}`}>{st.label}</span>
          </div>
          <div className="sched-card-line2">
            <span>
              {startStr}–{endStr} · {durStr} ({sourceLabel})
            </span>
          </div>
          <div className="sched-card-line3">
            <span>{meta.label}</span>
            <span>·</span>
            <span>{isLocal ? '本机' : hostName}</span>
            <span>·</span>
            <span>{block.completionMode === 'explicit' ? '显式收口' : '混合收口'}</span>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="sched-card-line1">
          <span className="sched-card-title">{block.taskName}</span>
          <span className={`sched-status-mini tone-${st.tone}`}>{st.label}</span>
        </div>
        <div className="sched-card-line2">
          <span>
            {startStr}–{endStr} · {durStr} ({sourceLabel})
          </span>
        </div>
        <div className="sched-card-line3">
          <span>{meta.label}</span>
          <span>·</span>
          <span>{isLocal ? '本机' : hostName}</span>
          <span>·</span>
          <span>{block.completionMode === 'explicit' ? '显式收口' : '混合收口'}</span>
        </div>
        <div className="sched-card-line4">
          {block.errorMessage || block.summary || block.scheduleSummary}
        </div>
      </>
    );
  };

  const renderInspectorPanel = (isDrawer: boolean) => {
    const activeEntry = creating ? null : selectedEntry;
    const unsupportedHosts = hosts.filter((h) => !h.supported || !h.reachable);

    return (
      <div className={`sched-inspector${isDrawer ? ' is-drawer' : ''}`}>
        {!isDrawer && (
          <div className="sched-mini-cal">
            <div className="sched-mini-cal-header">
              <span className="sched-mini-cal-month">
                {selectedDate.getFullYear()}年{selectedDate.getMonth() + 1}月
              </span>
              <div className="sched-mini-cal-nav">
                <button
                  type="button"
                  className="sched-icon-btn"
                  title="上一天"
                  onClick={() => navigatePeriod(-1)}
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="sched-today-btn"
                  onClick={() => setSelectedDate(startOfDayLocal(new Date()))}
                >
                  今天
                </button>
                <button
                  type="button"
                  className="sched-icon-btn"
                  title="下一天"
                  onClick={() => navigatePeriod(1)}
                >
                  ›
                </button>
              </div>
            </div>
            <div className="sched-mini-weekdays">
              {['日', '一', '二', '三', '四', '五', '六'].map((w) => (
                <span key={w}>{w}</span>
              ))}
            </div>
            <div className="sched-mini-grid">
              {monthCells.map((cell) => {
                const isToday = isSameLocalDay(cell.date, nowTick);
                const isSelected = isSameLocalDay(cell.date, selectedDate);
                const hasItems = (blocksByDayKey.get(localDayKey(cell.date))?.length ?? 0) > 0;
                return (
                  <button
                    key={cell.date.toISOString()}
                    type="button"
                    className={`sched-mini-day${cell.inMonth ? '' : ' is-out'}${isToday ? ' is-today' : ''}${isSelected ? ' is-selected' : ''}`}
                    onClick={() => setSelectedDate(startOfDayLocal(cell.date))}
                  >
                    <span>{cell.date.getDate()}</span>
                    {hasItems && <i className="sched-mini-dot" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="sched-inspector-body">
          <div className="sched-inspector-top">
            <div className="sched-inspector-tabs">
              {creating ? (
                <span className="sched-inspector-heading">新建定时任务</span>
              ) : (
                <>
                  <button
                    type="button"
                    className={`sched-subtab${inspectorTab === 'config' ? ' active' : ''}`}
                    onClick={() => setInspectorTab('config')}
                  >
                    任务配置
                  </button>
                  <button
                    type="button"
                    className={`sched-subtab${inspectorTab === 'history' ? ' active' : ''}`}
                    onClick={() => setInspectorTab('history')}
                  >
                    执行历史 ({runs.length})
                  </button>
                </>
              )}
            </div>
            {isDrawer && (
              <button
                type="button"
                className="sched-icon-btn"
                title="关闭"
                onClick={() => {
                  setDrawerOpen(false);
                  setCreating(false);
                  setDraftSlot(null);
                }}
              >
                ✕
              </button>
            )}
          </div>

          {!creating && slotPeerBlocks.length > 1 && (
            <div className="sched-slot-switcher">
              <div className="sched-slot-switcher-label">
                同时间段任务 ({slotPeerBlocks.length})
              </div>
              <div className="sched-slot-pills">
                {slotPeerBlocks.map((peer) => {
                  const active =
                    selectedTaskRef?.scheduleId === peer.block.scheduleId &&
                    selectedTaskRef?.hostKey === peer.hostKey;
                  const meta = AGENT_META[peer.block.agent];
                  return (
                    <button
                      key={peer.block.blockId}
                      type="button"
                      className={`sched-slot-pill${active ? ' active' : ''}`}
                      style={{ borderLeftColor: meta.color }}
                      onClick={() =>
                        setSelectedTaskRef({
                          hostKey: peer.hostKey,
                          scheduleId: peer.block.scheduleId,
                        })
                      }
                    >
                      <span>{formatTimeHHMM(new Date(peer.block.startAt))}</span>
                      <span>{peer.block.taskName}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {!creating && !activeEntry ? (
            <div className="sched-inspector-empty">
              <div className="sched-empty-title">选择一个任务或点击空白时间格</div>
              <div className="sched-empty-desc">
                点击左侧任意定时任务块查看配置与历史实测耗时，或直接点击空白时间格快速创建后台定时任务。
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => openCreateMode(selectedDate)}
              >
                + 新建定时任务
              </button>
              {unsupportedHosts.length > 0 && (
                <div className="sched-host-warn-box">
                  {unsupportedHosts.map((h) => (
                    <div key={h.hostKey}>
                      <strong>{h.hostName}</strong>：{h.error || '暂不支持定时任务'}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : creating || inspectorTab === 'config' ? (
            <div className="sched-form">
              {activeEntry && (
                <div className="sched-task-meta-bar">
                  <label className="sched-inline-switch">
                    <input
                      type="checkbox"
                      checked={activeEntry.task.enabled}
                      onChange={(e) => void handleToggleEnabled(activeEntry, e.target.checked)}
                    />
                    <span>{activeEntry.task.enabled ? '已启用' : '已暂停'}</span>
                  </label>
                  <span className="sched-meta-chip">
                    均值耗时 {formatDurationMs(activeEntry.task.averageDurationMs)}
                  </span>
                  <span className="sched-meta-chip">
                    下次 {formatDateTimeShort(activeEntry.task.nextRunAt)}
                  </span>
                </div>
              )}

              <div className="sched-field">
                <label>执行电脑（Host）</label>
                <select
                  value={form.hostKey}
                  disabled={!creating}
                  onChange={(e) => setForm((prev) => ({ ...prev, hostKey: e.target.value }))}
                >
                  {hosts.length === 0 ? (
                    <option value="local">本机 Host</option>
                  ) : (
                    hosts.map((h) => (
                      <option key={h.hostKey} value={h.hostKey} disabled={!h.supported}>
                        {h.isLocal ? `${h.hostName}（本机）` : h.hostName}
                        {!h.supported ? '（版本较旧）' : !h.reachable ? '（离线）' : ''}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="sched-field">
                <label>任务名称</label>
                <input
                  type="text"
                  placeholder="例如：每日早报汇总 / 巡检构建"
                  value={form.name}
                  onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                />
              </div>

              <div className="sched-field">
                <label>执行 Agent</label>
                <div className="sched-segmented-3">
                  {(['antigravity', 'codex', 'easywork'] as const).map((ak) => (
                    <button
                      key={ak}
                      type="button"
                      className={`sched-seg-btn${form.agent === ak ? ' active' : ''}`}
                      style={
                        form.agent === ak
                          ? { borderColor: AGENT_META[ak].color, color: AGENT_META[ak].color }
                          : undefined
                      }
                      onClick={() => {
                        if (form.agent === ak) return;
                        const nextState = handleScheduledTaskAgentChange(
                          ak,
                          form.sessionMode,
                          creating,
                          defaultModels,
                        );
                        setModelSource(nextState.modelSource);
                        setEffortSource(nextState.effortSource);
                        setForm((prev) => ({
                          ...prev,
                          agent: ak,
                          model: nextState.model,
                          effort: nextState.effort,
                        }));
                      }}
                    >
                      <span
                        className="sched-dot"
                        style={{ backgroundColor: AGENT_META[ak].color }}
                      />
                      {AGENT_META[ak].label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="sched-field">
                <label>触发周期（可在左侧日历点选整点/半点，或拖边框调整时长）</label>
                <div className="sched-segmented-3">
                  {(
                    [
                      ['cron', 'Cron 计划'],
                      ['interval', '固定间隔'],
                      ['once', '单次执行'],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      className={`sched-seg-btn${form.scheduleKind === k ? ' active' : ''}`}
                      onClick={() => setForm((prev) => ({ ...prev, scheduleKind: k }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {form.scheduleKind === 'cron' && (
                  <>
                    <input
                      type="text"
                      className="mono"
                      placeholder="分 时 日 月 周，例如 30 9 * * 1-5"
                      value={form.cron}
                      onChange={(e) => {
                        const nextCron = e.target.value;
                        setForm((prev) => ({ ...prev, cron: nextCron }));
                        if (creating) {
                          const parsedMin = parseCronStartMinutes(nextCron);
                          if (parsedMin !== null) {
                            setDraftSlot((prev) =>
                              prev
                                ? { ...prev, startMinutes: parsedMin }
                                : {
                                    date: startOfDayLocal(selectedDate),
                                    startMinutes: parsedMin,
                                    durationMinutes: DEFAULT_DRAFT_DURATION_MINUTES,
                                    durationCustomized: false,
                                  },
                            );
                          }
                        }
                      }}
                    />
                    <div className="sched-preset-row">
                      {(
                        [
                          ['每天 09:00', '0 9 * * *'],
                          ['工作日 09:30', '30 9 * * 1-5'],
                          ['每周五 18:00', '0 18 * * 5'],
                        ] as const
                      ).map(([label, expr]) => (
                        <button
                          key={expr}
                          type="button"
                          className="sched-chip-btn"
                          onClick={() => {
                            setForm((prev) => ({ ...prev, cron: expr }));
                            if (creating) {
                              const parsedMin = parseCronStartMinutes(expr);
                              if (parsedMin !== null) {
                                setDraftSlot((prev) =>
                                  prev
                                    ? { ...prev, startMinutes: parsedMin }
                                    : {
                                        date: startOfDayLocal(selectedDate),
                                        startMinutes: parsedMin,
                                        durationMinutes: DEFAULT_DRAFT_DURATION_MINUTES,
                                        durationCustomized: false,
                                      },
                                );
                              }
                            }
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {form.scheduleKind === 'interval' && (
                  <div className="sched-inline-row">
                    <span>每隔</span>
                    <input
                      type="number"
                      min={5}
                      max={10080}
                      style={{ width: 84 }}
                      value={form.intervalMinutes}
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          intervalMinutes: Math.max(5, Number(e.target.value) || 5),
                        }))
                      }
                    />
                    <span>分钟执行一次</span>
                  </div>
                )}

                {form.scheduleKind === 'once' && (
                  <input
                    type="datetime-local"
                    value={form.onceLocal}
                    onChange={(e) => {
                      const nextOnce = e.target.value;
                      setForm((prev) => ({ ...prev, onceLocal: nextOnce }));
                      if (creating) {
                        const d = new Date(nextOnce);
                        if (!Number.isNaN(d.getTime())) {
                          const startMin = d.getHours() * 60 + d.getMinutes();
                          setDraftSlot((prev) => ({
                            date: startOfDayLocal(d),
                            startMinutes: startMin,
                            durationMinutes:
                              prev?.durationMinutes ?? DEFAULT_DRAFT_DURATION_MINUTES,
                            durationCustomized: prev?.durationCustomized ?? false,
                          }));
                        }
                      }
                    }}
                  />
                )}
              </div>

              <div className="sched-field-grid2">
                <div className="sched-field">
                  <label>会话策略</label>
                  <select
                    value={form.sessionMode}
                    onChange={(e) => {
                      const nextMode = e.target.value as ScheduledTaskSessionMode;
                      const nextState = handleScheduledTaskSessionModeChange(
                        {
                          model: form.model,
                          effort: form.effort,
                          modelSource,
                          effortSource,
                        },
                        form.agent,
                        form.sessionMode,
                        nextMode,
                        creating,
                        defaultModels,
                      );
                      setModelSource(nextState.modelSource);
                      setEffortSource(nextState.effortSource);
                      setForm((prev) => ({
                        ...prev,
                        sessionMode: nextMode,
                        model: nextState.model,
                        effort: nextState.effort,
                      }));
                    }}
                  >
                    <option value="new-archive">每次新建并完结归档</option>
                    <option value="new-keep">每次新建并保留</option>
                    <option value="reuse">复用指定会话</option>
                  </select>
                </div>

                <div className="sched-field">
                  <label>任务收口模式</label>
                  <select
                    value={form.completionMode}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        completionMode: e.target.value as ScheduledTaskCompletionMode,
                      }))
                    }
                  >
                    <option value="auto">混合自动（推荐）</option>
                    <option value="explicit">显式回执（长/跨机任务）</option>
                  </select>
                </div>
              </div>

              {form.sessionMode === 'reuse' && (
                <div className="sched-field">
                  <label>目标会话 ID（threadId / conversationId）</label>
                  <input
                    type="text"
                    className="mono"
                    placeholder="填写已有会话 ID"
                    value={form.threadId}
                    onChange={(e) => setForm((prev) => ({ ...prev, threadId: e.target.value }))}
                  />
                </div>
              )}

              <div className="sched-field">
                <label>预计时长（分，可选；留空自动按历史均值/默认槽位）</label>
                <div className="sched-inline-row">
                  <input
                    type="number"
                    min={1}
                    max={MAX_ESTIMATED_DURATION_MINUTES}
                    step={15}
                    placeholder="自动（默认25分）"
                    value={form.estimatedDurationMinutes}
                    onChange={(e) => {
                      const raw = e.target.value;
                      const parsed = raw.trim() === '' ? null : Number(raw);
                      const validPositive =
                        parsed !== null &&
                        Number.isFinite(parsed) &&
                        parsed >= 1 &&
                        parsed <= MAX_ESTIMATED_DURATION_MINUTES
                          ? Math.round(parsed)
                          : null;
                      setForm((prev) => ({
                        ...prev,
                        estimatedDurationMinutes: raw,
                        timeoutMinutes: relaxTimeoutForEstimatedDuration(
                          prev.timeoutMinutes,
                          validPositive,
                        ),
                      }));
                      if (creating) {
                        setDraftSlot((prev) => {
                          if (!prev) return prev;
                          if (raw.trim() === '') {
                            return {
                              ...prev,
                              durationMinutes: DEFAULT_DRAFT_DURATION_MINUTES,
                              durationCustomized: false,
                            };
                          }
                          if (validPositive !== null) {
                            return {
                              ...prev,
                              durationMinutes: Math.min(
                                MINUTES_PER_DAY - prev.startMinutes,
                                validPositive,
                              ),
                              durationCustomized: true,
                            };
                          }
                          return prev;
                        });
                      }
                    }}
                  />
                  {form.estimatedDurationMinutes.trim() !== '' && (
                    <button
                      type="button"
                      className="sched-chip-btn"
                      onClick={() => {
                        setForm((prev) => ({ ...prev, estimatedDurationMinutes: '' }));
                        if (creating) {
                          setDraftSlot((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  durationMinutes: DEFAULT_DRAFT_DURATION_MINUTES,
                                  durationCustomized: false,
                                }
                              : prev,
                          );
                        }
                      }}
                    >
                      恢复自动
                    </button>
                  )}
                </div>
              </div>

              <div className="sched-field-grid2">
                <div className="sched-field">
                  <label>静默未汇报提醒（分）</label>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={form.idleWarnMinutes}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        idleWarnMinutes: Math.max(1, Number(e.target.value) || 15),
                      }))
                    }
                  />
                </div>
                <div className="sched-field">
                  <label>最大超时封顶（分）</label>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    value={form.timeoutMinutes}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        timeoutMinutes: Math.max(1, Number(e.target.value) || 60),
                      }))
                    }
                  />
                </div>
              </div>

              <div className="sched-field-grid2">
                <div className="sched-field">
                  <label>模型（可选，留空跟随终端默认）</label>
                  <input
                    type="text"
                    className="mono"
                    data-field="sched-model"
                    placeholder="跟随目标终端默认"
                    value={form.model}
                    onChange={(e) => {
                      const nextState = handleScheduledTaskModelInput(
                        {
                          model: form.model,
                          effort: form.effort,
                          modelSource,
                          effortSource,
                        },
                        form.agent,
                        e.target.value,
                        defaultModels,
                        {
                          creating,
                          sessionMode: form.sessionMode,
                          catalog: modelCatalogs?.[form.agent] ?? null,
                        },
                      );
                      setModelSource(nextState.modelSource);
                      setEffortSource(nextState.effortSource);
                      setForm((prev) => ({
                        ...prev,
                        model: nextState.model,
                        effort: nextState.effort,
                      }));
                    }}
                  />
                </div>
                <div className="sched-field">
                  <label>推理强度（可选）</label>
                  <input
                    type="text"
                    className="mono"
                    data-field="sched-effort"
                    placeholder="跟随模型默认"
                    value={form.effort}
                    onChange={(e) => {
                      const nextState = handleScheduledTaskEffortInput(
                        {
                          model: form.model,
                          effort: form.effort,
                          modelSource,
                          effortSource,
                        },
                        e.target.value,
                      );
                      setEffortSource(nextState.effortSource);
                      setForm((prev) => ({ ...prev, effort: nextState.effort }));
                    }}
                  />
                </div>
              </div>

              <div className="sched-field">
                <label>
                  提示词内容（支持 {'{date}'} {'{time}'} {'{hostName}'}）
                </label>
                <textarea
                  rows={4}
                  placeholder="到点后 Host 后台自动发送给目标 Agent（免手动点击启动）..."
                  value={form.prompt}
                  onChange={(e) => setForm((prev) => ({ ...prev, prompt: e.target.value }))}
                />
              </div>

              <div className="sched-form-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={saving}
                  onClick={() => void handleSaveForm()}
                >
                  {saving ? '保存中...' : creating ? '创建任务' : '保存更改'}
                </button>
                {creating ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setCreating(false);
                      setDraftSlot(null);
                      if (isDrawer) setDrawerOpen(false);
                    }}
                  >
                    取消
                  </button>
                ) : (
                  activeEntry && (
                    <>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleRunNow(activeEntry)}
                      >
                        立即执行
                      </button>
                      <button
                        type="button"
                        className="btn"
                        title="复制 agent-hub CLI 命令"
                        onClick={() => void handleCopyCli(activeEntry)}
                      >
                        CLI
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => void handleDeleteTask(activeEntry)}
                      >
                        删除
                      </button>
                    </>
                  )
                )}
              </div>
            </div>
          ) : (
            <div className="sched-history-list">
              {runsLoading ? (
                <div className="sched-empty-desc">加载执行记录中...</div>
              ) : runs.length === 0 ? (
                <div className="sched-empty-desc">
                  尚无执行记录。点击「立即执行」可立即验证后台派发。
                </div>
              ) : (
                runs.map((run) => {
                  const st = statusLabelAndTone(run.status);
                  const canManualClose =
                    run.status === 'running' ||
                    run.status === 'waiting' ||
                    run.status === 'idle_unreported';
                  const startRef = run.startedAt ?? run.scheduledAt;
                  return (
                    <div key={run.runId} className="sched-run-row">
                      <div className="sched-run-top">
                        <span className={`sched-status-pill tone-${st.tone}`}>{st.label}</span>
                        <span className="sched-run-time">
                          {formatDateTimeShort(startRef)}
                          {run.finishedAt ? ` → ${formatTimeHHMM(new Date(run.finishedAt))}` : ''}
                        </span>
                        <span className="sched-run-dur">
                          {run.durationMs
                            ? formatDurationMs(run.durationMs)
                            : canManualClose
                              ? formatDurationMs(Date.now() - Date.parse(startRef))
                              : '—'}
                        </span>
                      </div>
                      <div className="sched-run-meta">
                        <span>{run.triggerSource === 'manual' ? '手动触发' : '定时触发'}</span>
                        <span>· {run.completionMode === 'explicit' ? '显式收口' : '混合收口'}</span>
                        {run.reportedByAgent && <span>· Agent 已回报</span>}
                      </div>
                      {(run.summary || run.errorMessage) && (
                        <div className={`sched-run-summary${run.errorMessage ? ' is-error' : ''}`}>
                          {run.errorMessage || run.summary}
                        </div>
                      )}
                      {canManualClose && activeEntry && (
                        <div className="sched-run-actions">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleManualReport(activeEntry, run, 'succeeded')}
                          >
                            标记已完成
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleManualReport(activeEntry, run, 'failed')}
                          >
                            标记失败
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="sched-root" data-testid="scheduled-tasks-page">
      <div className="sched-toolbar">
        <div className="sched-toolbar-left">
          <button
            type="button"
            className="sched-circle-btn"
            title="新建定时任务"
            data-testid="sched-create-btn"
            onClick={() => openCreateMode(selectedDate)}
          >
            +
          </button>
          <button
            type="button"
            className={`sched-circle-btn${attentionCount > 0 ? ' has-alert' : ''}`}
            title={attentionCount > 0 ? `${attentionCount} 个异常或待确认任务` : '无异常任务'}
            onClick={() => {
              setMode('list');
              setListStatusFilter(attentionCount > 0 ? 'attention' : 'all');
            }}
          >
            !{attentionCount > 0 && <span className="sched-alert-count">{attentionCount}</span>}
          </button>
          <select
            className="sched-host-select"
            value={hostFilter}
            aria-label="筛选电脑"
            onChange={(e) => setHostFilter(e.target.value)}
          >
            <option value="all">全部电脑 ({hosts.length || 1})</option>
            {hosts.map((h) => (
              <option key={h.hostKey} value={h.hostKey}>
                {h.isLocal ? `${h.hostName}（本机）` : h.hostName}
              </option>
            ))}
          </select>
        </div>

        <div className="sched-view-pill" role="tablist" aria-label="视图切换">
          {(
            [
              ['day', '日'],
              ['week', '周'],
              ['month', '月'],
              ['list', `列表 (${tasks.length})`],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={mode === v}
              className={`sched-view-pill-btn${mode === v ? ' active' : ''}`}
              onClick={() => setMode(v)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="sched-toolbar-right">
          <input
            type="search"
            className="sched-search-input"
            placeholder="搜索定时任务..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={loading}
            onClick={() => void refreshData()}
          >
            {loading ? '刷新中' : '刷新'}
          </button>
        </div>
      </div>

      <div className="sched-filter-strip">
        <div className="sched-filter-checks">
          {(['antigravity', 'codex', 'easywork'] as const).map((ak) => {
            const meta = AGENT_META[ak];
            return (
              <label key={ak} className="sched-agent-check">
                <input
                  type="checkbox"
                  checked={agentFilters[ak]}
                  onChange={(e) => setAgentFilters((prev) => ({ ...prev, [ak]: e.target.checked }))}
                />
                <span className="sched-check-swatch" style={{ backgroundColor: meta.color }} />
                <span>{meta.label}</span>
              </label>
            );
          })}
          <label className="sched-agent-check sched-paused-toggle">
            <input
              type="checkbox"
              checked={showPaused}
              onChange={(e) => setShowPaused(e.target.checked)}
            />
            <span>显示已暂停</span>
          </label>
        </div>
        <div className="sched-filter-hint">Host 后台守护执行 · 关窗不断 · 免手动点启动</div>
      </div>

      <div className="sched-workspace">
        {mode === 'day' && (
          <div className="sched-day-split">
            <div className="sched-day-main">
              <div className="sched-day-header">
                <div>
                  <div className="sched-day-title">
                    {selectedDate.getFullYear()}年{selectedDate.getMonth() + 1}月
                    {selectedDate.getDate()}日
                  </div>
                  <div className="sched-day-sub">
                    {WEEKDAY_LABELS[selectedDate.getDay()]}
                    {isSameLocalDay(selectedDate, nowTick) ? ' · 今天' : ''}
                  </div>
                </div>
                <div className="sched-day-nav">
                  <button
                    type="button"
                    className="sched-icon-btn"
                    onClick={() => navigatePeriod(-1)}
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    className="sched-today-btn"
                    onClick={() => setSelectedDate(startOfDayLocal(new Date()))}
                  >
                    今天
                  </button>
                  <button
                    type="button"
                    className="sched-icon-btn"
                    onClick={() => navigatePeriod(1)}
                  >
                    ›
                  </button>
                </div>
              </div>

              <div className="sched-highfreq-strip">
                <span className="sched-highfreq-label">高频</span>
                <div className="sched-highfreq-items">
                  {filteredHighFreq.length === 0 ? (
                    <span className="sched-highfreq-empty">无间隔高频任务</span>
                  ) : (
                    filteredHighFreq.map((hf) => {
                      const meta = AGENT_META[hf.task.agent];
                      const active = selectedTaskRef?.scheduleId === hf.task.id;
                      return (
                        <button
                          key={`${hf.hostKey}-${hf.task.id}`}
                          type="button"
                          className={`sched-highfreq-pill${active ? ' active' : ''}${hf.task.enabled ? '' : ' is-paused'}`}
                          style={{
                            borderLeftColor: meta.color,
                            backgroundColor: meta.softBg,
                          }}
                          onClick={() => openTaskInspector(hf.hostKey, hf.task.id)}
                        >
                          <strong>{hf.task.name}</strong>
                          <span>{hf.task.schedule.humanSummary}</span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="sched-timeline-scroll">
                <div className="sched-timeline-canvas" style={{ height: 24 * DAY_HOUR_HEIGHT }}>
                  {HOURS.map((hr) => (
                    <div
                      key={hr}
                      className="sched-hour-row"
                      style={{ top: hr * DAY_HOUR_HEIGHT, height: DAY_HOUR_HEIGHT }}
                      onPointerDown={(e) =>
                        startEmptySlotPointerDown(
                          e,
                          selectedDate,
                          hr,
                          DAY_HOUR_HEIGHT,
                          '.sched-timeline-canvas',
                        )
                      }
                    >
                      <span className="sched-hour-label">{pad2(hr)}:00</span>
                      <div className="sched-hour-line">
                        <div className="sched-hour-half is-top" title={`${pad2(hr)}:00`} />
                        <div className="sched-hour-half is-bottom" title={`${pad2(hr)}:30`}>
                          <span className="sched-half-hover-label">{pad2(hr)}:30</span>
                        </div>
                      </div>
                    </div>
                  ))}

                  {isSameLocalDay(selectedDate, nowTick) && (
                    <div
                      className="sched-now-line"
                      style={{ top: (nowMinutes / 60) * DAY_HOUR_HEIGHT }}
                    >
                      <span className="sched-now-dot" />
                      <span className="sched-now-bar" />
                    </div>
                  )}

                  {creating &&
                    draftSlot &&
                    isSameLocalDay(draftSlot.date, selectedDate) &&
                    (() => {
                      const topPx = (draftSlot.startMinutes / 60) * DAY_HOUR_HEIGHT + 1;
                      const heightPx = Math.max(
                        MIN_CARD_PX,
                        (draftSlot.durationMinutes / 60) * DAY_HOUR_HEIGHT - 2,
                      );
                      const startLabel = formatMinutesHHMM(draftSlot.startMinutes);
                      const endLabel = formatMinutesHHMM(
                        Math.min(
                          MINUTES_PER_DAY,
                          draftSlot.startMinutes + draftSlot.durationMinutes,
                        ),
                      );
                      const durLabel = formatMinutesDuration(draftSlot.durationMinutes);
                      return (
                        <div
                          className={`sched-draft-block${isDraftDragging ? ' is-dragging' : ''}`}
                          data-testid="sched-draft-block"
                          style={{
                            top: topPx,
                            height: heightPx,
                            borderLeftColor: AGENT_META[form.agent].color,
                          }}
                          onPointerDown={(e) =>
                            startDraftPointerDown(
                              e,
                              'move',
                              DAY_HOUR_HEIGHT,
                              '.sched-timeline-canvas',
                            )
                          }
                        >
                          <div
                            className="sched-resize-handle is-top"
                            title="拖动上边缘调整开始时间与时长"
                            onPointerDown={(e) =>
                              startDraftPointerDown(
                                e,
                                'resize-top',
                                DAY_HOUR_HEIGHT,
                                '.sched-timeline-canvas',
                              )
                            }
                          />
                          <div className="sched-card-line1">
                            <span className="sched-card-time">
                              {draftSlot.durationCustomized
                                ? `${startLabel}–${endLabel}`
                                : startLabel}
                            </span>
                            <span className="sched-card-title">
                              {form.name.trim() || '新建定时任务'}
                            </span>
                            <span className="sched-card-agent-mini">
                              {draftSlot.durationCustomized ? `${durLabel} · 预计时长` : '默认槽位'}
                            </span>
                          </div>
                          {heightPx >= 44 && (
                            <div className="sched-card-line2">
                              <span>
                                {draftSlot.durationCustomized
                                  ? `拖拽上下边缘可调整时长（上限 ${form.timeoutMinutes}m）`
                                  : '拖拽上下边缘调整时长，拖拽框体移动开始时间'}
                              </span>
                            </div>
                          )}
                          <div
                            className="sched-resize-handle is-bottom"
                            title="拖动下边缘调整预计时长"
                            onPointerDown={(e) =>
                              startDraftPointerDown(
                                e,
                                'resize-bottom',
                                DAY_HOUR_HEIGHT,
                                '.sched-timeline-canvas',
                              )
                            }
                          />
                        </div>
                      );
                    })()}

                  <div className="sched-events-layer">
                    {dayLayout.cards
                      .filter((c) => !c.hiddenByOverflow)
                      .map((card) => {
                        const { block, hostKey } = card.entry;
                        const meta = AGENT_META[block.agent];
                        const isSelected =
                          !creating &&
                          selectedTaskRef?.scheduleId === block.scheduleId &&
                          selectedTaskRef?.hostKey === hostKey;
                        const widthPct = 100 / card.totalCols;
                        const leftPct = card.col * widthPct;
                        const peerGroup =
                          dayLayout.overflowChips.find((o) => o.key === card.overflowGroupKey)
                            ?.entries ??
                          dayLayout.cards
                            .filter((x) => x.overflowGroupKey === card.overflowGroupKey)
                            .map((x) => x.entry);
                        const hasAttn = isAttentionStatus(block.status);
                        const taskEntry = tasksByKey.get(`${hostKey}:${block.scheduleId}`);
                        const isUpcoming = block.kind === 'upcoming' && Boolean(taskEntry);
                        const canShift =
                          isUpcoming && taskEntry
                            ? canShiftScheduleStartTime(taskEntry.task.schedule)
                            : false;
                        const preview =
                          existingDragPreview?.blockId === block.blockId
                            ? existingDragPreview
                            : null;
                        const displayTopPx = preview
                          ? (preview.startMinutes / 60) * DAY_HOUR_HEIGHT + 1
                          : card.topPx + 1;
                        const displayHeightPx = preview
                          ? Math.max(
                              MIN_CARD_PX,
                              (preview.durationMinutes / 60) * DAY_HOUR_HEIGHT - 2,
                            )
                          : Math.max(MIN_CARD_PX, card.heightPx - 2);
                        return (
                          <div
                            key={block.blockId}
                            role="button"
                            tabIndex={0}
                            className={`sched-event-card${isSelected ? ' is-selected' : ''}${block.enabled ? '' : ' is-paused'}${hasAttn ? ' is-attention' : ''}${isUpcoming ? ' is-resizable' : ''}${preview ? ' is-dragging' : ''}`}
                            style={{
                              top: displayTopPx,
                              height: displayHeightPx,
                              left: `calc(${leftPct}% + 2px)`,
                              width: `calc(${widthPct}% - 4px)`,
                              borderLeftColor: meta.color,
                              backgroundColor: isSelected ? meta.softBg : undefined,
                            }}
                            onPointerDown={(e) =>
                              startExistingCardPointerDown(
                                e,
                                card,
                                selectedDate,
                                'move',
                                DAY_HOUR_HEIGHT,
                                '.sched-timeline-canvas',
                                peerGroup,
                              )
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                openTaskInspector(hostKey, block.scheduleId, peerGroup);
                              }
                            }}
                            onMouseEnter={(e) => {
                              if (activeDragRef.current) return;
                              setHoveredCard({
                                entry: card.entry,
                                x: e.clientX,
                                y: e.clientY,
                              });
                            }}
                            onMouseMove={(e) => {
                              if (activeDragRef.current) return;
                              setHoveredCard({
                                entry: card.entry,
                                x: e.clientX,
                                y: e.clientY,
                              });
                            }}
                            onMouseLeave={() => setHoveredCard(null)}
                          >
                            {canShift && (
                              <div
                                className="sched-resize-handle is-top"
                                title="拖动上边缘调整开始时间与时长"
                                onPointerDown={(e) =>
                                  startExistingCardPointerDown(
                                    e,
                                    card,
                                    selectedDate,
                                    'resize-top',
                                    DAY_HOUR_HEIGHT,
                                    '.sched-timeline-canvas',
                                    peerGroup,
                                  )
                                }
                              />
                            )}
                            {renderCardInner(
                              card,
                              preview
                                ? {
                                    startMinutes: preview.startMinutes,
                                    durationMinutes: preview.durationMinutes,
                                    heightPx: displayHeightPx,
                                  }
                                : undefined,
                            )}
                            {isUpcoming && (
                              <div
                                className="sched-resize-handle is-bottom"
                                title="拖动下边缘调整预计时长"
                                onPointerDown={(e) =>
                                  startExistingCardPointerDown(
                                    e,
                                    card,
                                    selectedDate,
                                    'resize-bottom',
                                    DAY_HOUR_HEIGHT,
                                    '.sched-timeline-canvas',
                                    peerGroup,
                                  )
                                }
                              />
                            )}
                          </div>
                        );
                      })}

                    {dayLayout.overflowChips.map((chip) => (
                      <button
                        key={chip.key}
                        type="button"
                        className="sched-overflow-chip"
                        style={{ top: chip.topPx + 2 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          const first = chip.entries[0]!;
                          openTaskInspector(first.hostKey, first.block.scheduleId, chip.entries);
                        }}
                      >
                        +{chip.hiddenCount}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {renderInspectorPanel(false)}
          </div>
        )}

        {mode === 'week' && (
          <div className="sched-week-wrap">
            <div className="sched-week-topbar">
              <div className="sched-day-title">
                {weekDays[0]!.getFullYear()}年{weekDays[0]!.getMonth() + 1}月
                {weekDays[0]!.getDate()}日 – {weekDays[6]!.getMonth() + 1}月{weekDays[6]!.getDate()}
                日
              </div>
              <div className="sched-day-nav">
                <button type="button" className="sched-icon-btn" onClick={() => navigatePeriod(-1)}>
                  ‹
                </button>
                <button
                  type="button"
                  className="sched-today-btn"
                  onClick={() => setSelectedDate(startOfDayLocal(new Date()))}
                >
                  本周
                </button>
                <button type="button" className="sched-icon-btn" onClick={() => navigatePeriod(1)}>
                  ›
                </button>
              </div>
            </div>

            <div className="sched-week-header-row">
              <div className="sched-week-gutter" />
              {weekDays.map((day) => {
                const isToday = isSameLocalDay(day, nowTick);
                const isWeekend = day.getDay() === 0 || day.getDay() === 6;
                return (
                  <button
                    key={day.toISOString()}
                    type="button"
                    className={`sched-week-day-head${isToday ? ' is-today' : ''}${isWeekend ? ' is-weekend' : ''}`}
                    onClick={() => {
                      setSelectedDate(day);
                      setMode('day');
                    }}
                  >
                    <span>{WEEKDAY_LABELS[day.getDay()]}</span>
                    <strong className={isToday ? 'sched-today-circle' : ''}>{day.getDate()}</strong>
                  </button>
                );
              })}
            </div>

            <div className="sched-timeline-scroll">
              <div className="sched-week-grid" style={{ height: 24 * WEEK_HOUR_HEIGHT }}>
                <div className="sched-week-time-col">
                  {HOURS.map((hr) => (
                    <div
                      key={hr}
                      className="sched-week-hour-tick"
                      style={{ top: hr * WEEK_HOUR_HEIGHT }}
                    >
                      {pad2(hr)}:00
                    </div>
                  ))}
                </div>
                {weekLayouts.map(({ day, cards, overflowChips }) => {
                  const isToday = isSameLocalDay(day, nowTick);
                  const isWeekend = day.getDay() === 0 || day.getDay() === 6;
                  return (
                    <div
                      key={day.toISOString()}
                      className={`sched-week-col${isWeekend ? ' is-weekend' : ''}`}
                    >
                      {HOURS.map((hr) => (
                        <div
                          key={hr}
                          className="sched-week-cell"
                          style={{ top: hr * WEEK_HOUR_HEIGHT, height: WEEK_HOUR_HEIGHT }}
                          onPointerDown={(e) =>
                            startEmptySlotPointerDown(
                              e,
                              day,
                              hr,
                              WEEK_HOUR_HEIGHT,
                              '.sched-week-col',
                            )
                          }
                        >
                          <div className="sched-hour-half is-top" title={`${pad2(hr)}:00`} />
                          <div className="sched-hour-half is-bottom" title={`${pad2(hr)}:30`} />
                        </div>
                      ))}
                      {isToday && (
                        <div
                          className="sched-now-line"
                          style={{ top: (nowMinutes / 60) * WEEK_HOUR_HEIGHT, left: 0 }}
                        >
                          <span className="sched-now-dot" />
                          <span className="sched-now-bar" />
                        </div>
                      )}
                      {creating &&
                        draftSlot &&
                        isSameLocalDay(draftSlot.date, day) &&
                        (() => {
                          const topPx = (draftSlot.startMinutes / 60) * WEEK_HOUR_HEIGHT + 1;
                          const heightPx = Math.max(
                            MIN_CARD_PX,
                            (draftSlot.durationMinutes / 60) * WEEK_HOUR_HEIGHT - 2,
                          );
                          const startLabel = formatMinutesHHMM(draftSlot.startMinutes);
                          const durLabel = formatMinutesDuration(draftSlot.durationMinutes);
                          return (
                            <div
                              className={`sched-draft-block is-week${isDraftDragging ? ' is-dragging' : ''}`}
                              style={{
                                top: topPx,
                                height: heightPx,
                                borderLeftColor: AGENT_META[form.agent].color,
                              }}
                              onPointerDown={(e) =>
                                startDraftPointerDown(
                                  e,
                                  'move',
                                  WEEK_HOUR_HEIGHT,
                                  '.sched-week-col',
                                )
                              }
                            >
                              <div
                                className="sched-resize-handle is-top"
                                title="拖动上边缘调整开始时间与时长"
                                onPointerDown={(e) =>
                                  startDraftPointerDown(
                                    e,
                                    'resize-top',
                                    WEEK_HOUR_HEIGHT,
                                    '.sched-week-col',
                                  )
                                }
                              />
                              <div className="sched-card-line1">
                                <span className="sched-card-time">{startLabel}</span>
                                <span className="sched-card-title">
                                  {form.name.trim() || '新建定时任务'}
                                </span>
                                {draftSlot.durationCustomized && (
                                  <span className="sched-card-agent-mini">{durLabel}</span>
                                )}
                              </div>
                              <div
                                className="sched-resize-handle is-bottom"
                                title="拖动下边缘调整预计时长"
                                onPointerDown={(e) =>
                                  startDraftPointerDown(
                                    e,
                                    'resize-bottom',
                                    WEEK_HOUR_HEIGHT,
                                    '.sched-week-col',
                                  )
                                }
                              />
                            </div>
                          );
                        })()}
                      {cards
                        .filter((c) => !c.hiddenByOverflow)
                        .map((card) => {
                          const { block, hostKey } = card.entry;
                          const meta = AGENT_META[block.agent];
                          const widthPct = 100 / card.totalCols;
                          const leftPct = card.col * widthPct;
                          const taskEntry = tasksByKey.get(`${hostKey}:${block.scheduleId}`);
                          const isUpcoming = block.kind === 'upcoming' && Boolean(taskEntry);
                          const canShift =
                            isUpcoming && taskEntry
                              ? canShiftScheduleStartTime(taskEntry.task.schedule)
                              : false;
                          const preview =
                            existingDragPreview?.blockId === block.blockId
                              ? existingDragPreview
                              : null;
                          const displayTopPx = preview
                            ? (preview.startMinutes / 60) * WEEK_HOUR_HEIGHT + 1
                            : card.topPx + 1;
                          const displayHeightPx = preview
                            ? Math.max(
                                MIN_CARD_PX,
                                (preview.durationMinutes / 60) * WEEK_HOUR_HEIGHT - 2,
                              )
                            : Math.max(MIN_CARD_PX, card.heightPx - 2);
                          return (
                            <div
                              key={block.blockId}
                              role="button"
                              tabIndex={0}
                              className={`sched-event-card${block.enabled ? '' : ' is-paused'}${isUpcoming ? ' is-resizable' : ''}${preview ? ' is-dragging' : ''}`}
                              style={{
                                top: displayTopPx,
                                height: displayHeightPx,
                                left: `calc(${leftPct}% + 1px)`,
                                width: `calc(${widthPct}% - 2px)`,
                                borderLeftColor: meta.color,
                              }}
                              onPointerDown={(e) =>
                                startExistingCardPointerDown(
                                  e,
                                  card,
                                  day,
                                  'move',
                                  WEEK_HOUR_HEIGHT,
                                  '.sched-week-col',
                                  [],
                                )
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  openTaskInspector(hostKey, block.scheduleId);
                                }
                              }}
                              onMouseEnter={(e) => {
                                if (activeDragRef.current) return;
                                setHoveredCard({
                                  entry: card.entry,
                                  x: e.clientX,
                                  y: e.clientY,
                                });
                              }}
                              onMouseLeave={() => setHoveredCard(null)}
                            >
                              {canShift && (
                                <div
                                  className="sched-resize-handle is-top"
                                  title="拖动上边缘调整开始时间与时长"
                                  onPointerDown={(e) =>
                                    startExistingCardPointerDown(
                                      e,
                                      card,
                                      day,
                                      'resize-top',
                                      WEEK_HOUR_HEIGHT,
                                      '.sched-week-col',
                                      [],
                                    )
                                  }
                                />
                              )}
                              {renderCardInner(
                                card,
                                preview
                                  ? {
                                      startMinutes: preview.startMinutes,
                                      durationMinutes: preview.durationMinutes,
                                      heightPx: displayHeightPx,
                                    }
                                  : undefined,
                              )}
                              {isUpcoming && (
                                <div
                                  className="sched-resize-handle is-bottom"
                                  title="拖动下边缘调整预计时长"
                                  onPointerDown={(e) =>
                                    startExistingCardPointerDown(
                                      e,
                                      card,
                                      day,
                                      'resize-bottom',
                                      WEEK_HOUR_HEIGHT,
                                      '.sched-week-col',
                                      [],
                                    )
                                  }
                                />
                              )}
                            </div>
                          );
                        })}
                      {overflowChips.map((chip) => (
                        <button
                          key={chip.key}
                          type="button"
                          className="sched-overflow-chip"
                          style={{ top: chip.topPx + 2 }}
                          onClick={(e) => {
                            e.stopPropagation();
                            const first = chip.entries[0]!;
                            openTaskInspector(first.hostKey, first.block.scheduleId, chip.entries);
                          }}
                        >
                          +{chip.hiddenCount}
                        </button>
                      ))}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {mode === 'month' && (
          <div className="sched-month-wrap">
            <div className="sched-week-topbar">
              <div className="sched-day-title">
                {selectedDate.getFullYear()}年{selectedDate.getMonth() + 1}月
              </div>
              <div className="sched-day-nav">
                <button type="button" className="sched-icon-btn" onClick={() => navigatePeriod(-1)}>
                  ‹
                </button>
                <button
                  type="button"
                  className="sched-today-btn"
                  onClick={() => setSelectedDate(startOfDayLocal(new Date()))}
                >
                  本月
                </button>
                <button type="button" className="sched-icon-btn" onClick={() => navigatePeriod(1)}>
                  ›
                </button>
              </div>
            </div>
            <div className="sched-month-weekdays">
              {WEEKDAY_LABELS.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <div className="sched-month-grid">
              {monthCells.map((cell) => {
                const key = localDayKey(cell.date);
                const list = blocksByDayKey.get(key) ?? [];
                const isToday = isSameLocalDay(cell.date, nowTick);
                const isWeekend = cell.date.getDay() === 0 || cell.date.getDay() === 6;
                return (
                  <div
                    key={key}
                    className={`sched-month-cell${cell.inMonth ? '' : ' is-out'}${isWeekend ? ' is-weekend' : ''}`}
                    onClick={() => {
                      setSelectedDate(startOfDayLocal(cell.date));
                      setMode('day');
                    }}
                  >
                    <div className="sched-month-day-num">
                      <span className={isToday ? 'sched-today-circle' : ''}>
                        {cell.date.getDate()}
                      </span>
                    </div>
                    <div className="sched-month-strips">
                      {list.slice(0, 4).map((entry) => {
                        const meta = AGENT_META[entry.block.agent];
                        return (
                          <button
                            key={entry.block.blockId}
                            type="button"
                            className={`sched-month-strip${entry.block.enabled ? '' : ' is-paused'}`}
                            style={{ borderLeftColor: meta.color }}
                            onClick={(e) => {
                              e.stopPropagation();
                              openTaskInspector(entry.hostKey, entry.block.scheduleId, list);
                            }}
                            onMouseEnter={(e) =>
                              setHoveredCard({ entry, x: e.clientX, y: e.clientY })
                            }
                            onMouseLeave={() => setHoveredCard(null)}
                          >
                            <span className="sched-strip-time">
                              {formatTimeHHMM(new Date(entry.block.startAt))}
                            </span>
                            <span className="sched-strip-name">{entry.block.taskName}</span>
                          </button>
                        );
                      })}
                      {list.length > 4 && (
                        <div className="sched-month-more">+{list.length - 4} 更多</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {mode === 'list' && (
          <div className="sched-list-wrap">
            <div className="sched-list-filters">
              {(
                [
                  ['all', `全部 (${filteredTasks.length})`],
                  ['enabled', `已启用 (${filteredTasks.filter((t) => t.task.enabled).length})`],
                  [
                    'active',
                    `执行中 (${filteredTasks.filter((t) => isActiveStatus(t.task.lastRun?.status)).length})`,
                  ],
                  ['paused', `已暂停 (${filteredTasks.filter((t) => !t.task.enabled).length})`],
                  [
                    'attention',
                    `异常与待确认 (${filteredTasks.filter((t) => isAttentionStatus(t.task.lastRun?.status)).length})`,
                  ],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`sched-filter-pill${listStatusFilter === k ? ' active' : ''}`}
                  onClick={() => setListStatusFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            {listFilteredTasks.length === 0 ? (
              <div className="sched-list-empty">
                <div className="sched-empty-title">当前筛选下没有定时任务</div>
                <div className="sched-empty-desc">
                  点击左上角「+」新建由 Host 后台守护执行的定时任务，支持 Antigravity、Codex 和
                  EasyWork。
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => openCreateMode(selectedDate)}
                >
                  + 新建定时任务
                </button>
              </div>
            ) : (
              <div className="sched-list-table-wrap">
                <table className="sched-list-table">
                  <thead>
                    <tr>
                      <th style={{ width: 52 }}>启停</th>
                      <th>任务名称 / 目标</th>
                      <th>触发周期</th>
                      <th>实测耗时</th>
                      <th>下次触发</th>
                      <th>最近状态与摘要</th>
                      <th style={{ width: 150, textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {listFilteredTasks.map((entry) => {
                      const { task } = entry;
                      const meta = AGENT_META[task.agent];
                      const st = task.lastRun?.status
                        ? statusLabelAndTone(task.lastRun.status)
                        : task.enabled
                          ? { label: '待首次触发', tone: 'neutral' as const }
                          : { label: '已暂停', tone: 'neutral' as const };
                      return (
                        <tr
                          key={`${entry.hostKey}-${task.id}`}
                          className={task.enabled ? '' : 'is-paused'}
                          onClick={() => openTaskInspector(entry.hostKey, task.id)}
                        >
                          <td onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={task.enabled}
                              aria-label={`切换 ${task.name}`}
                              onChange={(e) => void handleToggleEnabled(entry, e.target.checked)}
                            />
                          </td>
                          <td>
                            <div className="sched-list-name-row">
                              <span className="sched-dot" style={{ backgroundColor: meta.color }} />
                              <strong>{task.name}</strong>
                              <span className="sched-meta-chip">{meta.label}</span>
                              <span className="sched-meta-chip">
                                {entry.isLocal ? '本机' : entry.hostName}
                              </span>
                            </div>
                            <div className="sched-list-prompt">{task.prompt}</div>
                          </td>
                          <td>
                            <div>{task.schedule.humanSummary}</div>
                            <div className="sched-list-sub">
                              {task.completionMode === 'explicit' ? '显式收口' : '混合收口'}
                            </div>
                          </td>
                          <td>
                            <div>均值 {formatDurationMs(task.averageDurationMs)}</div>
                            <div className="sched-list-sub">
                              上次 {formatDurationMs(task.lastRun?.durationMs)}
                            </div>
                          </td>
                          <td>{task.enabled ? formatDateTimeShort(task.nextRunAt) : '已暂停'}</td>
                          <td>
                            <span className={`sched-status-pill tone-${st.tone}`}>{st.label}</span>
                            {(task.lastRun?.errorMessage || task.lastRun?.summary) && (
                              <div className="sched-list-sub" style={{ marginTop: 3 }}>
                                {task.lastRun?.errorMessage || task.lastRun?.summary}
                              </div>
                            )}
                          </td>
                          <td style={{ textAlign: 'right' }} onClick={(e) => e.stopPropagation()}>
                            <div className="sched-row-actions">
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => void handleRunNow(entry)}
                              >
                                执行
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => openTaskInspector(entry.hostKey, task.id)}
                              >
                                编辑
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {mode !== 'day' && drawerOpen && (
        <div
          className="sched-drawer-backdrop"
          onClick={() => {
            setDrawerOpen(false);
            setCreating(false);
            setDraftSlot(null);
          }}
        >
          <div className="sched-drawer-panel" onClick={(e) => e.stopPropagation()}>
            {renderInspectorPanel(true)}
          </div>
        </div>
      )}

      {hoveredCard && (
        <div
          className="sched-hover-popover"
          style={{
            left: Math.min(window.innerWidth - 290, hoveredCard.x + 14),
            top: Math.min(window.innerHeight - 170, hoveredCard.y + 14),
          }}
        >
          <div className="sched-popover-title">
            <span
              className="sched-dot"
              style={{ backgroundColor: AGENT_META[hoveredCard.entry.block.agent].color }}
            />
            <strong>{hoveredCard.entry.block.taskName}</strong>
          </div>
          <div className="sched-popover-meta">
            <span>{AGENT_META[hoveredCard.entry.block.agent].label}</span>
            <span>·</span>
            <span>{hoveredCard.entry.isLocal ? '本机' : hoveredCard.entry.hostName}</span>
            <span>·</span>
            <span>{statusLabelAndTone(hoveredCard.entry.block.status).label}</span>
          </div>
          <div className="sched-popover-time">
            {formatTimeHHMM(new Date(hoveredCard.entry.block.startAt))} –{' '}
            {formatTimeHHMM(new Date(hoveredCard.entry.block.endAt))}（
            {formatDurationMs(hoveredCard.entry.block.durationMs)} ·{' '}
            {durationSourceTag(hoveredCard.entry.block.durationSource)}）
          </div>
          {(hoveredCard.entry.block.errorMessage ||
            hoveredCard.entry.block.summary ||
            hoveredCard.entry.block.scheduleSummary) && (
            <div className="sched-popover-desc">
              {hoveredCard.entry.block.errorMessage ||
                hoveredCard.entry.block.summary ||
                hoveredCard.entry.block.scheduleSummary}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
