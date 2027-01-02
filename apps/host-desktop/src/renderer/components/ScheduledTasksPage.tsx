import { NoticeDialog } from './NoticeDialog.js';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  ScheduledTaskAgent,
  ScheduledTaskDurationSource,
  ScheduledTaskRunRecord,
  ScheduledTaskRunStatus,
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
  DEFAULT_SCHEDULED_TASK_HOST_FILTER,
  groupScheduledTasksByHost,
  matchesScheduledTaskHostFilter,
  mergeHostScopedScheduledItems,
  mergeScheduledTaskHosts,
  scheduledTaskBadgeHostName,
  scheduledTaskHostLabel,
  shouldAutoRecoverLocalScheduledHost,
  shouldShowScheduledTaskHostNotice,
} from '../../shared/scheduled-task-host.js';
import {
  buildShiftedSchedulePatch,
  canShiftScheduleStartTime,
  computeTimelineDragRange,
  DEFAULT_DRAFT_DURATION_MINUTES,
  filterTasksForSelectedDay,
  formatMinutesDuration,
  formatMinutesHHMM,
  formatSelectedDayAutomationHeading,
  isCalendarBlockSelected,
  isPastLocalDay,
  MAX_ESTIMATED_DURATION_MINUTES,
  MIN_DRAG_DURATION_MINUTES,
  MINUTES_PER_DAY,
  rebindShiftedCalendarSelection,
  reconcileSlotPeerBlocks,
  resolveClickedSlotMinutes,
  yPxToRawMinutes,
  type SelectedScheduledTaskRef,
  type TimelineDragMode,
} from '../../shared/scheduled-task-timeline.js';
import { AntigravityIcon, CodexIcon, EasyWorkIcon } from './BrandIcons.js';
import { ScheduledTaskEditor, type TaskEditorTarget } from './ScheduledTaskEditor.js';
import { AGENT_META, ScheduleIcon } from './ScheduledTaskVisuals.js';
import { formatScheduleSummaryText, scheduleLabel } from '../../shared/scheduled-task-frequency.js';
import {
  applyRangeSelection,
  completionModeDetailLabel,
  completionModeHint,
  completionModeLabel,
  cycleColumnSort,
  DEFAULT_SCHEDULED_TASK_SORT,
  parseSortValue,
  SCHEDULED_TASK_SORT_PRESETS,
  scheduledTaskSelectionKey,
  sortScheduledTasks,
  sortStateToValue,
  summarizeBatchSelection,
  type ScheduledTaskSortState,
  type SortableColumnKey,
} from '../../shared/scheduled-task-list.js';

type CalendarMode = 'day' | 'week' | 'month' | 'list';
type ListStatusFilter = 'all' | 'enabled' | 'active' | 'paused' | 'attention';
type InspectorTab = 'detail' | 'latest' | 'history';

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
}

interface ExistingDragPreview {
  hostKey: string;
  blockId: string;
  startMinutes: number;
  durationMinutes: number;
}

interface ActiveTimelineDrag {
  target: 'empty' | 'existing';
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

const DAY_HOUR_HEIGHT = 84;
const WEEK_HOUR_HEIGHT = 54;
const MIN_CARD_PX = 20;
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
function renderAgentBrandIcon(agent: ScheduledTaskAgent, size = 13) {
  if (agent === 'codex') return <CodexIcon size={size} />;
  if (agent === 'easywork') return <EasyWorkIcon size={size} />;
  return <AntigravityIcon size={size} />;
}

const MAX_CACHED_CALENDARS = 12;

// Keep the latest scheduled-task snapshots across tab unmounts so returning to the page paints immediately.
const scheduledTasksPageCache: {
  hosts: readonly ScheduledTaskHostSummaryDto[] | null;
  tasks: readonly DesktopScheduledTaskDto[] | null;
  calendarByKey: Map<string, readonly DesktopScheduledTaskCalendarBlockDto[]>;
  defaultModels: DefaultModelsSettingsDto | null;
  modelCatalogs: AgentModelCatalogsSnapshotDto | null;
} = {
  hosts: null,
  tasks: null,
  calendarByKey: new Map(),
  defaultModels: null,
  modelCatalogs: null,
};

function putCachedCalendar(
  key: string,
  blocks: readonly DesktopScheduledTaskCalendarBlockDto[],
): void {
  if (scheduledTasksPageCache.calendarByKey.has(key)) {
    scheduledTasksPageCache.calendarByKey.delete(key);
  }
  scheduledTasksPageCache.calendarByKey.set(key, blocks);
  while (scheduledTasksPageCache.calendarByKey.size > MAX_CACHED_CALENDARS) {
    const oldest = scheduledTasksPageCache.calendarByKey.keys().next().value;
    if (oldest === undefined) break;
    scheduledTasksPageCache.calendarByKey.delete(oldest);
  }
}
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

function showConfirmDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('[data-confirm-cancel]')?.focus();
  return () => dialog.close();
}

// Close while the dialog is still mounted so native focus restoration can reach the list.
function showListDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  dialog.querySelector<HTMLButtonElement>('.sched-subtab.active')?.focus();
  return () => dialog.close();
}

function LatestRunDetails({ name, run }: { name: string; run: ScheduledTaskRunRecord }) {
  const status = statusLabelAndTone(run.status);
  return (
    <div className="sched-detail">
      <div className="sched-between">
        <span className={`sched-status-pill tone-${status.tone}`}>{status.label}</span>
        <strong className="sched-list-ellipsis">{name}</strong>
        <span className="sched-run-time">
          {formatDateTimeShort(run.startedAt ?? run.scheduledAt)} · 耗时{' '}
          {formatDurationMs(run.durationMs)}
        </span>
      </div>
      {run.errorMessage && (
        <div className="sched-content">
          <strong>错误信息</strong>
          <p>{run.errorMessage}</p>
        </div>
      )}
      {run.summary && run.summary !== run.errorMessage && (
        <div className="sched-content">
          <strong>执行摘要</strong>
          <p>{run.summary}</p>
        </div>
      )}
    </div>
  );
}

export function ScheduledTasksPage({ onToast, onTaskCountChange }: ScheduledTasksPageProps) {
  const [mode, setMode] = useState<CalendarMode>('day');
  const [selectedDate, setSelectedDate] = useState<Date>(() => startOfDayLocal(new Date()));
  const [nowTick, setNowTick] = useState<Date>(() => new Date());
  const [hostFilter, setHostFilter] = useState<string>(DEFAULT_SCHEDULED_TASK_HOST_FILTER);
  const [agentFilters, setAgentFilters] = useState<Record<ScheduledTaskAgent, boolean>>({
    antigravity: true,
    codex: true,
    easywork: true,
  });
  const [showPaused, setShowPaused] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [listStatusFilter, setListStatusFilter] = useState<ListStatusFilter>('all');
  const [listSort, setListSort] = useState<ScheduledTaskSortState>(DEFAULT_SCHEDULED_TASK_SORT);
  const [selectedTaskKeys, setSelectedTaskKeys] = useState<Set<string>>(() => new Set());
  const lastSelectedKeyRef = useRef<string | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const [batchBusy, setBatchBusy] = useState<'enable' | 'pause' | 'delete' | null>(null);
  const [confirmBatchDeleteEntries, setConfirmBatchDeleteEntries] = useState<
    readonly DesktopScheduledTaskDto[] | null
  >(null);

  const initialCalKey = `day:${localDayKey(selectedDate)}`;
  const [hosts, setHosts] = useState<readonly ScheduledTaskHostSummaryDto[]>(
    () => scheduledTasksPageCache.hosts ?? [],
  );
  const [tasks, setTasks] = useState<readonly DesktopScheduledTaskDto[]>(
    () => scheduledTasksPageCache.tasks ?? [],
  );
  const [calendarBlocks, setCalendarBlocks] = useState<
    readonly DesktopScheduledTaskCalendarBlockDto[]
  >(() => scheduledTasksPageCache.calendarByKey.get(initialCalKey) ?? []);
  const [calendarBlocksKey, setCalendarBlocksKey] = useState<string | null>(() =>
    scheduledTasksPageCache.calendarByKey.has(initialCalKey) ? initialCalKey : null,
  );
  const [calendarSnapshotComplete, setCalendarSnapshotComplete] = useState<boolean>(() =>
    scheduledTasksPageCache.calendarByKey.has(initialCalKey),
  );
  const [calendarLoadFailed, setCalendarLoadFailed] = useState<boolean>(false);
  const [tasksRefreshing, setTasksRefreshing] = useState<boolean>(false);
  const [hasFreshHosts, setHasFreshHosts] = useState<boolean>(false);
  const [calendarRefreshing, setCalendarRefreshing] = useState<boolean>(false);
  const [hasCalendarReady, setHasCalendarReady] = useState<boolean>(() =>
    scheduledTasksPageCache.calendarByKey.has(initialCalKey),
  );
  const [editor, setEditor] = useState<TaskEditorTarget | null>(null);
  const drawerTimer = useRef<number | undefined>(undefined);
  const tasksRequestId = useRef(0);
  const calendarRequestId = useRef(0);
  const calendarBlocksKeyRef = useRef<string | null>(calendarBlocksKey);
  calendarBlocksKeyRef.current = calendarBlocksKey;
  const calendarSnapshotCompleteRef = useRef<boolean>(calendarSnapshotComplete);
  calendarSnapshotCompleteRef.current = calendarSnapshotComplete;
  const hostMutationVersionsRef = useRef<Map<string, number>>(new Map());
  const hasLoadedTasksRef = useRef<boolean>(scheduledTasksPageCache.tasks !== null);
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const tasksRefreshingRef = useRef(false);
  const localRecoveryInFlightRef = useRef(false);
  const pendingLocalRecoveryRef = useRef(false);
  const timeline = useRef<HTMLDivElement>(null);

  const [selectedTaskRef, setSelectedTaskRef] = useState<SelectedScheduledTaskRef | null>(null);
  const [slotPeerBlocks, setSlotPeerBlocks] = useState<
    readonly DesktopScheduledTaskCalendarBlockDto[]
  >([]);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('detail');
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [draftSlot, setDraftSlot] = useState<DraftSlotState | null>(null);
  const [existingDragPreview, setExistingDragPreview] = useState<ExistingDragPreview | null>(null);
  const activeDragRef = useRef<ActiveTimelineDrag | null>(null);
  const [defaultModels, setDefaultModels] = useState<DefaultModelsSettingsDto | null>(
    () => scheduledTasksPageCache.defaultModels,
  );
  const [modelCatalogs, setModelCatalogs] = useState<AgentModelCatalogsSnapshotDto | null>(
    () => scheduledTasksPageCache.modelCatalogs,
  );
  const [runs, setRuns] = useState<readonly ScheduledTaskRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState<boolean>(false);
  const [hoveredCard, setHoveredCard] = useState<{
    entry: DesktopScheduledTaskCalendarBlockDto;
    x: number;
    y: number;
  } | null>(null);

  const loading = tasksRefreshing || calendarRefreshing;
  const calendarRangeKind: 'day' | 'week' | 'month' =
    mode === 'week' ? 'week' : mode === 'month' ? 'month' : 'day';
  const selectedDateKey = localDayKey(selectedDate);
  const activeCalendarKey = `${calendarRangeKind}:${selectedDateKey}`;
  const activeCalendarKeyRef = useRef(activeCalendarKey);
  activeCalendarKeyRef.current = activeCalendarKey;

  const bumpHostMutationVersions = useCallback((keys: readonly (string | undefined)[]) => {
    for (const key of keys) {
      if (!key) continue;
      hostMutationVersionsRef.current.set(key, (hostMutationVersionsRef.current.get(key) ?? 0) + 1);
    }
  }, []);

  const loadTasks = useCallback(
    async (options?: { force?: boolean; progressiveLocal?: boolean }) => {
      const request = ++tasksRequestId.current;
      const startHostVersions = new Map(hostMutationVersionsRef.current);
      const force = options?.force === true;
      let fullApplied = false;
      tasksRefreshingRef.current = true;
      setTasksRefreshing(true);

      // On cold open, paint local tasks immediately (~10ms) while all remote hosts finish in parallel.
      const shouldFastLocal = options?.progressiveLocal === true && !scheduledTasksPageCache.tasks;
      if (shouldFastLocal) {
        void window.hostDesktop
          .listScheduledTasks({ hostKey: 'local' })
          .then((localRes) => {
            if (request !== tasksRequestId.current || fullApplied) return;
            const localMutated = [
              'local',
              ...localRes.hosts.flatMap((h) => [h.hostKey, h.hostId]),
            ].some(
              (key) =>
                (hostMutationVersionsRef.current.get(key) ?? 0) > (startHostVersions.get(key) ?? 0),
            );
            if (localMutated) return;
            setHosts((prev) => mergeScheduledTaskHosts(prev, localRes.hosts, false));
            setHasFreshHosts(true);
            setTasks((prev) =>
              mergeHostScopedScheduledItems(
                prev,
                localRes.tasks,
                localRes.hosts.flatMap((h) => [h.hostKey, h.hostId]),
                false,
              ),
            );
          })
          .catch(() => {
            /* Full request below reports errors if needed. */
          });
      }

      try {
        const tasksRes = await window.hostDesktop.listScheduledTasks(
          force ? { force: true } : undefined,
        );
        if (request !== tasksRequestId.current) return;
        fullApplied = true;
        const mutatedHostKeys = new Set<string>();
        for (const [key, version] of hostMutationVersionsRef.current.entries()) {
          if (version > (startHostVersions.get(key) ?? 0)) {
            mutatedHostKeys.add(key);
          }
        }
        if (!shouldAutoRecoverLocalScheduledHost(tasksRes.hosts)) {
          scheduledTasksPageCache.hosts = tasksRes.hosts;
        }
        setHosts(tasksRes.hosts);
        setHasFreshHosts(true);
        hasLoadedTasksRef.current = true;
        if (mutatedHostKeys.size === 0) {
          scheduledTasksPageCache.tasks = tasksRes.tasks;
          setTasks(tasksRes.tasks);
        } else {
          setTasks((prev) => {
            const isMutated = (item: { hostKey: string; hostId: string }) =>
              mutatedHostKeys.has(item.hostKey) || mutatedHostKeys.has(item.hostId);
            const next = [
              ...prev.filter((item) => isMutated(item)),
              ...tasksRes.tasks.filter((item) => !isMutated(item)),
            ];
            scheduledTasksPageCache.tasks = next;
            return next;
          });
        }
        setHostFilter((current) => {
          if (
            current === 'all' ||
            tasksRes.hosts.some((h) => matchesScheduledTaskHostFilter(h.hostKey, h.hostId, current))
          ) {
            return current;
          }
          return tasksRes.hosts.some((h) => h.isLocal) ? DEFAULT_SCHEDULED_TASK_HOST_FILTER : 'all';
        });
      } catch (err) {
        if (request === tasksRequestId.current)
          onToast(formatUserVisibleError(err, '读取定时任务失败'), 'danger');
      } finally {
        if (request === tasksRequestId.current) {
          tasksRefreshingRef.current = false;
          setTasksRefreshing(false);
        }
      }
    },
    [onTaskCountChange, onToast],
  );

  const loadCalendar = useCallback(
    async (
      range: 'day' | 'week' | 'month',
      dateKey: string,
      options?: { force?: boolean; progressiveLocal?: boolean },
    ) => {
      const request = ++calendarRequestId.current;
      const startHostVersions = new Map(hostMutationVersionsRef.current);
      const force = options?.force === true;
      const calKey = `${range}:${dateKey}`;
      const cached = scheduledTasksPageCache.calendarByKey.get(calKey);
      let fullApplied = false;

      setCalendarLoadFailed(false);
      if (cached) {
        setCalendarBlocks(cached);
        setCalendarBlocksKey(calKey);
        calendarBlocksKeyRef.current = calKey;
        setCalendarSnapshotComplete(true);
        calendarSnapshotCompleteRef.current = true;
        setHasCalendarReady(true);
      } else {
        setCalendarSnapshotComplete(false);
        calendarSnapshotCompleteRef.current = false;
      }
      setCalendarRefreshing(true);

      const shouldFastLocal = options?.progressiveLocal === true && !cached;
      if (shouldFastLocal) {
        void window.hostDesktop
          .getScheduledTaskCalendar({
            hostKey: 'local',
            range,
            date: dateKey,
            includePaused: true,
          })
          .then((localCal) => {
            if (request !== calendarRequestId.current || fullApplied) return;
            const localMutated = [
              'local',
              ...localCal.hosts.flatMap((h) => [h.hostKey, h.hostId]),
            ].some(
              (key) =>
                (hostMutationVersionsRef.current.get(key) ?? 0) > (startHostVersions.get(key) ?? 0),
            );
            if (localMutated) return;
            setCalendarBlocks(localCal.blocks);
            setCalendarBlocksKey(calKey);
            calendarBlocksKeyRef.current = calKey;
            setHasCalendarReady(true);
          })
          .catch(() => {
            /* Full request below handles errors. */
          });
      }

      try {
        const calRes = await window.hostDesktop.getScheduledTaskCalendar({
          range,
          date: dateKey,
          includePaused: true,
          ...(force ? { force: true } : {}),
        });
        if (request !== calendarRequestId.current) return;
        fullApplied = true;
        const mutatedHostKeys = new Set<string>();
        for (const [key, version] of hostMutationVersionsRef.current.entries()) {
          if (version > (startHostVersions.get(key) ?? 0)) {
            mutatedHostKeys.add(key);
          }
        }
        if (mutatedHostKeys.size === 0) {
          putCachedCalendar(calKey, calRes.blocks);
          setCalendarBlocks(calRes.blocks);
        } else {
          setCalendarBlocks((prev) => {
            const base = calendarBlocksKeyRef.current === calKey ? prev : [];
            const isMutated = (item: { hostKey: string; hostId: string }) =>
              mutatedHostKeys.has(item.hostKey) || mutatedHostKeys.has(item.hostId);
            const next = [
              ...base.filter((item) => isMutated(item)),
              ...calRes.blocks.filter((item) => !isMutated(item)),
            ];
            putCachedCalendar(calKey, next);
            return next;
          });
        }
        setCalendarBlocksKey(calKey);
        calendarBlocksKeyRef.current = calKey;
        setCalendarSnapshotComplete(true);
        calendarSnapshotCompleteRef.current = true;
        setCalendarLoadFailed(false);
        setHasCalendarReady(true);
      } catch (err) {
        if (request === calendarRequestId.current) {
          setCalendarLoadFailed(true);
          setCalendarSnapshotComplete(true);
          calendarSnapshotCompleteRef.current = true;
          if (calendarBlocksKeyRef.current !== calKey) {
            setCalendarBlocks([]);
            setCalendarBlocksKey(calKey);
            calendarBlocksKeyRef.current = calKey;
          }
          onToast(formatUserVisibleError(err, '读取定时任务日历失败'), 'danger');
        }
      } finally {
        if (request === calendarRequestId.current) setCalendarRefreshing(false);
      }
    },
    [onToast],
  );

  const refreshSingleHost = useCallback(
    async (
      targetHostKey: string,
      options?: { includeCalendar?: boolean; invalidateOtherDates?: boolean },
    ) => {
      const includeCalendar = options?.includeCalendar ?? mode !== 'list';
      if (options?.invalidateOtherDates) {
        scheduledTasksPageCache.calendarByKey.clear();
      }
      const calKey = activeCalendarKeyRef.current;
      const [calRange, calDate] = calKey.split(':') as ['day' | 'week' | 'month', string];
      try {
        const [tasksRes, calRes] = await Promise.all([
          window.hostDesktop.listScheduledTasks({ hostKey: targetHostKey, force: true }),
          includeCalendar
            ? window.hostDesktop.getScheduledTaskCalendar({
                hostKey: targetHostKey,
                range: calRange,
                date: calDate,
                includePaused: true,
                force: true,
              })
            : Promise.resolve(null),
        ]);
        const scopeKeys = [targetHostKey, ...tasksRes.hosts.flatMap((h) => [h.hostKey, h.hostId])];
        bumpHostMutationVersions(scopeKeys);
        setHosts((prev) => {
          const next = mergeScheduledTaskHosts(prev, tasksRes.hosts, false);
          if (!shouldAutoRecoverLocalScheduledHost(next)) {
            scheduledTasksPageCache.hosts = next;
          }
          return next;
        });
        setHasFreshHosts(true);
        hasLoadedTasksRef.current = true;
        setTasks((prev) => {
          const next = mergeHostScopedScheduledItems(prev, tasksRes.tasks, scopeKeys, false);
          scheduledTasksPageCache.tasks = next;
          return next;
        });
        if (calRes && activeCalendarKeyRef.current === calKey) {
          setCalendarBlocks((prev) => {
            const base = calendarBlocksKeyRef.current === calKey ? prev : [];
            const next = mergeHostScopedScheduledItems(base, calRes.blocks, scopeKeys, false);
            if (calendarSnapshotCompleteRef.current) {
              putCachedCalendar(calKey, next);
            }
            return next;
          });
          setCalendarBlocksKey(calKey);
          calendarBlocksKeyRef.current = calKey;
          setHasCalendarReady(true);
        }
        return calRes?.blocks ?? null;
      } catch (err) {
        onToast(formatUserVisibleError(err, '刷新定时任务失败'), 'danger');
        return null;
      }
    },
    [bumpHostMutationVersions, mode, onTaskCountChange, onToast],
  );

  const refreshData = useCallback(
    async (force = false) => {
      if (force) {
        scheduledTasksPageCache.calendarByKey.clear();
      }
      await Promise.all([
        loadTasks({ force, progressiveLocal: !force }),
        ...(mode !== 'list'
          ? [loadCalendar(calendarRangeKind, selectedDateKey, { force, progressiveLocal: !force })]
          : []),
      ]);
    },
    [calendarRangeKind, loadCalendar, loadTasks, mode, selectedDateKey],
  );

  useEffect(() => {
    void loadTasks({ progressiveLocal: true });
  }, [loadTasks]);

  useEffect(() => {
    if (!hasLoadedTasksRef.current) return;
    onTaskCountChange?.(tasks.filter((entry) => entry.task.enabled).length);
  }, [onTaskCountChange, tasks]);

  useEffect(() => {
    const triggerLocalRecovery = () => {
      if (localRecoveryInFlightRef.current) return;
      if (tasksRefreshingRef.current) {
        pendingLocalRecoveryRef.current = true;
        return;
      }
      if (!shouldAutoRecoverLocalScheduledHost(hostsRef.current)) return;
      localRecoveryInFlightRef.current = true;
      void refreshSingleHost('local', { includeCalendar: mode !== 'list' }).finally(() => {
        localRecoveryInFlightRef.current = false;
      });
    };
    const unsubscribe = window.hostDesktop.onStateChanged(() => {
      triggerLocalRecovery();
    });
    return unsubscribe;
  }, [mode, refreshSingleHost]);

  useEffect(() => {
    if (tasksRefreshing || !pendingLocalRecoveryRef.current) return;
    pendingLocalRecoveryRef.current = false;
    if (localRecoveryInFlightRef.current) return;
    if (!shouldAutoRecoverLocalScheduledHost(hostsRef.current)) return;
    localRecoveryInFlightRef.current = true;
    void refreshSingleHost('local', { includeCalendar: mode !== 'list' }).finally(() => {
      localRecoveryInFlightRef.current = false;
    });
  }, [mode, refreshSingleHost, tasksRefreshing]);

  useEffect(() => {
    if (mode === 'list') return;
    void loadCalendar(calendarRangeKind, selectedDateKey, { progressiveLocal: true });
  }, [calendarRangeKind, loadCalendar, mode, selectedDateKey]);

  // Lazy-load model catalogs only when opening the create/edit modal to avoid stalling page entry.
  useEffect(() => {
    if (!editor) return;
    let active = true;
    if (!defaultModels) {
      void window.hostDesktop
        .getUserSettings()
        .then((snap) => {
          scheduledTasksPageCache.defaultModels = snap.settings.defaultModels;
          if (active) setDefaultModels(snap.settings.defaultModels);
        })
        .catch(() => {
          /* Non-blocking default model prefill load. */
        });
    }
    if (!modelCatalogs) {
      void window.hostDesktop
        .listAgentModelCatalogs()
        .then((cats) => {
          scheduledTasksPageCache.modelCatalogs = cats;
          if (active) setModelCatalogs(cats);
        })
        .catch(() => {
          /* Non-blocking live model catalog load for scheduled task validation. */
        });
    }
    return () => {
      active = false;
    };
  }, [defaultModels, editor, modelCatalogs]);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowTick(new Date());
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  const todayKey = localDayKey(nowTick);
  const prevTodayKeyRef = useRef(todayKey);
  useEffect(() => {
    if (prevTodayKeyRef.current === todayKey) return;
    prevTodayKeyRef.current = todayKey;
    scheduledTasksPageCache.calendarByKey.clear();
    if (mode !== 'list') {
      void loadCalendar(calendarRangeKind, selectedDateKey, { force: true });
    }
  }, [calendarRangeKind, loadCalendar, mode, selectedDateKey, todayKey]);

  const selectedEntry = useMemo(() => {
    if (!selectedTaskRef) return null;
    return (
      tasks.find(
        (t) => t.hostKey === selectedTaskRef.hostKey && t.task.id === selectedTaskRef.scheduleId,
      ) ?? null
    );
  }, [selectedTaskRef, tasks]);

  useEffect(() => {
    let current = true;
    setRuns([]);
    setRunsLoading(Boolean(selectedEntry));
    if (selectedEntry) {
      void window.hostDesktop
        .listScheduledTaskRuns({
          hostKey: selectedEntry.hostKey,
          scheduleId: selectedEntry.task.id,
          limit: 30,
        })
        .then((result) => {
          if (current) setRuns(result.runs);
        })
        .catch(() => {
          if (current) setRuns([]);
        })
        .finally(() => {
          if (current) setRunsLoading(false);
        });
    }
    return () => {
      current = false;
    };
  }, [selectedEntry]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const hostScopedTasks = useMemo(() => {
    return tasks.filter((entry) =>
      matchesScheduledTaskHostFilter(entry.hostKey, entry.hostId, hostFilter),
    );
  }, [hostFilter, tasks]);

  const filteredTasks = useMemo(() => {
    return hostScopedTasks.filter((entry) => {
      if (!agentFilters[entry.task.agent]) return false;
      if (!showPaused && !entry.task.enabled) return false;
      if (normalizedQuery) {
        const hay =
          `${entry.task.name} ${entry.task.prompt} ${entry.hostName} ${entry.task.agent}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) return false;
      }
      return true;
    });
  }, [agentFilters, hostScopedTasks, normalizedQuery, showPaused]);

  const activeDateCalendarBlocks = useMemo(
    () => (calendarBlocksKey === activeCalendarKey ? calendarBlocks : []),
    [activeCalendarKey, calendarBlocks, calendarBlocksKey],
  );

  const filteredCalendarBlocks = useMemo(() => {
    return activeDateCalendarBlocks.filter((entry) => {
      if (!matchesScheduledTaskHostFilter(entry.hostKey, entry.hostId, hostFilter)) return false;
      if (!agentFilters[entry.block.agent]) return false;
      if (!showPaused && !entry.block.enabled) return false;
      if (normalizedQuery) {
        const hay =
          `${entry.block.taskName} ${entry.block.scheduleSummary} ${entry.block.summary ?? ''} ${entry.block.errorMessage ?? ''} ${entry.hostName} ${entry.block.agent}`.toLowerCase();
        if (!hay.includes(normalizedQuery)) return false;
      }
      return true;
    });
  }, [activeDateCalendarBlocks, agentFilters, hostFilter, normalizedQuery, showPaused]);

  const attentionCount = useMemo(
    () => hostScopedTasks.filter((t) => isAttentionStatus(t.task.lastRun?.status)).length,
    [hostScopedTasks],
  );

  const showHostContext = hostFilter === 'all';

  const listFilteredTasks = useMemo(() => {
    const filtered = filteredTasks.filter((entry) => {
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
    return sortScheduledTasks(filtered, listSort);
  }, [filteredTasks, listSort, listStatusFilter]);

  const dayPanelCandidates = useMemo(() => {
    if (!normalizedQuery) return filteredTasks;
    const dayStartMs = startOfDayLocal(selectedDate).getTime();
    const dayEndMs = dayStartMs + 24 * 60 * 60 * 1000 - 1;
    const matchedRunTaskKeys = new Set<string>();
    for (const entry of activeDateCalendarBlocks) {
      if (entry.block.kind !== 'run') continue;
      const startMs = Date.parse(entry.block.startAt);
      if (!Number.isFinite(startMs) || startMs < dayStartMs || startMs > dayEndMs) continue;
      const hay =
        `${entry.block.taskName} ${entry.block.scheduleSummary} ${entry.block.summary ?? ''} ${entry.block.errorMessage ?? ''} ${entry.hostName} ${entry.block.agent}`.toLowerCase();
      if (hay.includes(normalizedQuery)) {
        matchedRunTaskKeys.add(`${entry.hostKey}:${entry.block.scheduleId}`);
      }
    }
    return hostScopedTasks.filter((entry) => {
      if (!agentFilters[entry.task.agent]) return false;
      if (!showPaused && !entry.task.enabled) return false;
      const hay =
        `${entry.task.name} ${entry.task.prompt} ${entry.hostName} ${entry.task.agent}`.toLowerCase();
      return (
        hay.includes(normalizedQuery) || matchedRunTaskKeys.has(`${entry.hostKey}:${entry.task.id}`)
      );
    });
  }, [
    activeDateCalendarBlocks,
    agentFilters,
    filteredTasks,
    hostScopedTasks,
    normalizedQuery,
    selectedDate,
    showPaused,
  ]);

  const dayPanelTasks = useMemo(
    () =>
      filterTasksForSelectedDay(
        dayPanelCandidates,
        activeDateCalendarBlocks,
        selectedDate,
        nowTick,
      ),
    [activeDateCalendarBlocks, dayPanelCandidates, nowTick, selectedDate],
  );

  const dayPanelLoading =
    mode === 'day' &&
    calendarRefreshing &&
    (calendarBlocksKey !== activeCalendarKey ||
      (!calendarSnapshotComplete && hostFilter !== 'local'));

  const sortedDayPanelTasks = useMemo(
    () => sortScheduledTasks(dayPanelTasks, DEFAULT_SCHEDULED_TASK_SORT),
    [dayPanelTasks],
  );

  const groupedDayPanelTasks = useMemo(
    () => groupScheduledTasksByHost(sortedDayPanelTasks),
    [sortedDayPanelTasks],
  );

  const dayPanelTitle = useMemo(
    () => formatSelectedDayAutomationHeading(selectedDate, nowTick),
    [nowTick, selectedDate],
  );

  const dayPanelIsPast = useMemo(
    () => isPastLocalDay(selectedDate, nowTick),
    [nowTick, selectedDate],
  );

  const batchSelection = useMemo(
    () => summarizeBatchSelection(listFilteredTasks, selectedTaskKeys),
    [listFilteredTasks, selectedTaskKeys],
  );

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = batchSelection.someVisibleSelected;
    }
  }, [batchSelection.someVisibleSelected]);

  useEffect(() => {
    const visibleKeys = new Set(listFilteredTasks.map(scheduledTaskSelectionKey));
    setSelectedTaskKeys((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (visibleKeys.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [listFilteredTasks]);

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

  useEffect(() => () => window.clearTimeout(drawerTimer.current), [mode]);

  const openCreateMode = useCallback(
    (date: Date, startMinutes?: number, duration?: number) => {
      window.clearTimeout(drawerTimer.current);
      const at = new Date(date);
      if (startMinutes !== undefined) at.setHours(0, startMinutes, 0, 0);
      setHoveredCard(null);
      setEditor({
        hostKey: defaultCreateHostKey,
        date: at,
        fromSlot: startMinutes !== undefined,
        ...(duration !== undefined ? { duration } : {}),
      });
    },
    [defaultCreateHostKey],
  );

  const openTaskInspector = useCallback(
    (
      hostKey: string,
      scheduleId: string,
      peersInSlot: readonly DesktopScheduledTaskCalendarBlockDto[] = [],
      tab: InspectorTab = 'detail',
      blockId?: string,
    ) => {
      setSelectedTaskRef(blockId ? { hostKey, scheduleId, blockId } : { hostKey, scheduleId });
      setSlotPeerBlocks(peersInSlot);
      setInspectorTab(tab);
      // Let the second click reach the same card before the drawer covers the calendar.
      if (mode !== 'day') {
        window.clearTimeout(drawerTimer.current);
        drawerTimer.current = window.setTimeout(() => {
          setHoveredCard(null);
          setDrawerOpen(true);
        }, 350);
      }
    },
    [mode],
  );

  const editTask = (hostKey: string, scheduleId: string) => {
    window.clearTimeout(drawerTimer.current);
    const entry = tasksByKey.get(hostKey + ':' + scheduleId);
    if (!entry) {
      onToast('找不到该任务，请刷新后重试', 'danger');
      return;
    }
    setHoveredCard(null);
    setEditor({ entry, hostKey, date: selectedDate });
  };

  const handleSaved = (saved: DesktopScheduledTaskDto) => {
    const creating = !editor?.entry;
    setEditor(null);
    scheduledTasksPageCache.calendarByKey.clear();
    bumpHostMutationVersions([saved.hostKey, saved.hostId]);
    hasLoadedTasksRef.current = true;
    setTasks((prev) => {
      const next = [
        ...prev.filter((t) => t.hostKey !== saved.hostKey || t.task.id !== saved.task.id),
        saved,
      ];
      scheduledTasksPageCache.tasks = next;
      return next;
    });
    setSlotPeerBlocks([]);
    setSelectedTaskRef({ hostKey: saved.hostKey, scheduleId: saved.task.id });
    setInspectorTab('detail');
    setDrawerOpen(mode !== 'day');
    onToast((creating ? '已创建' : '已保存') + '定时任务「' + saved.task.name + '」');
    const switchHost = hostFilter !== 'all' && hostFilter !== saved.hostKey;
    if (switchHost) setHostFilter(saved.hostKey);
    const next = saved.task.nextRunAt ? new Date(saved.task.nextRunAt) : null;
    const switchDate =
      next &&
      mode !== 'list' &&
      (creating || saved.task.schedule.kind === 'once') &&
      !isSameLocalDay(next, selectedDate);
    if (switchDate) setSelectedDate(startOfDayLocal(next));
    void refreshSingleHost(saved.hostKey, {
      includeCalendar: !switchDate && mode !== 'list',
      invalidateOtherDates: true,
    });
    if (
      next &&
      mode === 'day' &&
      timeline.current &&
      (switchDate || isSameLocalDay(next, selectedDate))
    ) {
      timeline.current.scrollTop = Math.max(
        0,
        (next.getHours() + next.getMinutes() / 60) * DAY_HOUR_HEIGHT - 60,
      );
    }
  };

  const commitExistingCardDrag = useCallback(
    async (
      taskEntry: DesktopScheduledTaskDto,
      draggedEntry: DesktopScheduledTaskCalendarBlockDto,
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
        } else if (!durationChanged) {
          onToast('该跨日时间调整请双击打开编辑弹窗修改执行规则', 'neutral');
          return;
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
        const refreshedBlocks = await refreshSingleHost(taskEntry.hostKey, {
          invalidateOtherDates: true,
        });
        if (startChanged) {
          const originalStartMs = Date.parse(draggedEntry.block.startAt);
          const expectedStartMs = Number.isFinite(originalStartMs)
            ? originalStartMs +
              (Math.round(nextStartMinutes) - Math.round(originalStartMinutes)) * 60_000
            : new Date(
                blockStartDate.getFullYear(),
                blockStartDate.getMonth(),
                blockStartDate.getDate(),
                Math.floor(Math.round(nextStartMinutes) / 60),
                Math.round(nextStartMinutes) % 60,
                0,
                0,
              ).getTime();
          const shiftedTarget = {
            hostKey: draggedEntry.hostKey,
            scheduleId: draggedEntry.block.scheduleId,
            previousBlockId: draggedEntry.block.blockId,
            expectedStartMs,
          };
          setSelectedTaskRef((prev) =>
            rebindShiftedCalendarSelection(prev, shiftedTarget, refreshedBlocks),
          );
        }
      } catch (err) {
        onToast(formatUserVisibleError(err, '调整定时任务时间失败'), 'danger');
      }
    },
    [onToast, refreshSingleHost],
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
      const threshold = 6;
      if (!drag.moved && Math.abs(e.clientY - drag.startClientY) < threshold) {
        return;
      }
      if (!drag.moved) {
        drag.moved = true;
        setHoveredCard(null);
        setBodyDragCursor(drag);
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
        setDraftSlot({
          date: drag.dayDate,
          startMinutes: next.startMinutes,
          durationMinutes: next.durationMinutes,
        });
      } else if (drag.target === 'existing' && drag.existingEntry) {
        setExistingDragPreview({
          hostKey: drag.existingEntry.hostKey,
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
      setDraftSlot(null);
      setExistingDragPreview(null);

      if (cancelled) return;

      if (drag.target === 'empty') {
        openCreateMode(
          drag.dayDate,
          drag.currentStartMinutes,
          drag.moved ? drag.currentDurationMinutes : undefined,
        );
      } else if (drag.target === 'existing' && drag.existingEntry) {
        if (!drag.moved) {
          openTaskInspector(
            drag.existingEntry.hostKey,
            drag.existingEntry.block.scheduleId,
            drag.peersInSlot ?? [],
            'detail',
            drag.existingEntry.block.blockId,
          );
        } else if (drag.existingTask) {
          void commitExistingCardDrag(
            drag.existingTask,
            drag.existingEntry,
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
  }, [commitExistingCardDrag, openCreateMode, openTaskInspector]);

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
        openTaskInspector(hostKey, block.scheduleId, peersInSlot, 'detail', block.blockId);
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

  const handleToggleEnabled = async (entry: DesktopScheduledTaskDto, enabled: boolean) => {
    try {
      await window.hostDesktop.setScheduledTaskEnabled({
        hostKey: entry.hostKey,
        scheduleId: entry.task.id,
        enabled,
      });
      onToast(enabled ? `已启用「${entry.task.name}」` : `已暂停「${entry.task.name}」`);
      await refreshSingleHost(entry.hostKey, { invalidateOtherDates: true });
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
      await refreshSingleHost(entry.hostKey, { invalidateOtherDates: true });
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
      if (
        selectedTaskRef?.scheduleId === entry.task.id &&
        selectedTaskRef.hostKey === entry.hostKey
      ) {
        setSelectedTaskRef(null);
        setSlotPeerBlocks([]);
        setDrawerOpen(false);
      }
      onToast(`已删除定时任务「${entry.task.name}」`);
      await refreshSingleHost(entry.hostKey, { invalidateOtherDates: true });
    } catch (err) {
      onToast(formatUserVisibleError(err, '删除失败'), 'danger');
    }
  };

  const handleToggleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedTaskKeys(new Set(listFilteredTasks.map(scheduledTaskSelectionKey)));
    } else {
      setSelectedTaskKeys(new Set());
      lastSelectedKeyRef.current = null;
    }
  };

  const handleToggleRowSelect = (
    entry: DesktopScheduledTaskDto,
    checked: boolean,
    shiftKey: boolean,
  ) => {
    const key = scheduledTaskSelectionKey(entry);
    setSelectedTaskKeys((prev) => {
      if (shiftKey && lastSelectedKeyRef.current) {
        return applyRangeSelection(
          listFilteredTasks,
          prev,
          lastSelectedKeyRef.current,
          key,
          checked,
        );
      }
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
    lastSelectedKeyRef.current = key;
  };

  const handleClearSelection = () => {
    setSelectedTaskKeys(new Set());
    lastSelectedKeyRef.current = null;
  };

  const handleBatchSetEnabled = async (enabled: boolean) => {
    const targets = enabled ? batchSelection.canEnableEntries : batchSelection.canPauseEntries;
    if (targets.length === 0 || batchBusy) return;
    setBatchBusy(enabled ? 'enable' : 'pause');
    try {
      const results = await Promise.allSettled(
        targets.map((entry) =>
          window.hostDesktop.setScheduledTaskEnabled({
            hostKey: entry.hostKey,
            scheduleId: entry.task.id,
            enabled,
          }),
        ),
      );
      const succeeded = results.filter((r) => r.status === 'fulfilled').length;
      const failed = results.length - succeeded;
      const verb = enabled ? '启用' : '停用';
      if (failed === 0) {
        onToast(`已批量${verb} ${succeeded} 个定时任务`, 'success');
      } else if (succeeded === 0) {
        const firstRejected = results.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected',
        );
        onToast(formatUserVisibleError(firstRejected?.reason, `批量${verb}失败`), 'danger');
      } else {
        onToast(`已${verb} ${succeeded} 个定时任务，${failed} 个失败`, 'danger');
      }
      handleClearSelection();
      await refreshData(true);
    } finally {
      setBatchBusy(null);
    }
  };

  const handleConfirmBatchDelete = async () => {
    const targets = confirmBatchDeleteEntries;
    if (!targets || targets.length === 0 || batchBusy) return;
    setBatchBusy('delete');
    try {
      const results = await Promise.allSettled(
        targets.map((entry) =>
          window.hostDesktop.deleteScheduledTask({
            hostKey: entry.hostKey,
            scheduleId: entry.task.id,
          }),
        ),
      );
      const deletedKeys = new Set<string>();
      targets.forEach((entry, idx) => {
        if (results[idx]?.status === 'fulfilled') {
          deletedKeys.add(scheduledTaskSelectionKey(entry));
        }
      });
      if (
        selectedTaskRef &&
        deletedKeys.has(`${selectedTaskRef.hostKey}:${selectedTaskRef.scheduleId}`)
      ) {
        setSelectedTaskRef(null);
        setSlotPeerBlocks([]);
        setDrawerOpen(false);
      }
      const succeeded = deletedKeys.size;
      const failed = results.length - succeeded;
      if (failed === 0) {
        onToast(`已批量删除 ${succeeded} 个定时任务`, 'success');
      } else if (succeeded === 0) {
        const firstRejected = results.find(
          (r): r is PromiseRejectedResult => r.status === 'rejected',
        );
        onToast(formatUserVisibleError(firstRejected?.reason, '批量删除失败'), 'danger');
      } else {
        onToast(`已删除 ${succeeded} 个定时任务，${failed} 个失败`, 'danger');
      }
      setConfirmBatchDeleteEntries(null);
      handleClearSelection();
      await refreshData(true);
    } finally {
      setBatchBusy(null);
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
      await refreshSingleHost(entry.hostKey, { invalidateOtherDates: true });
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

  // Place the first task in view once, without resetting the user's scroll on refresh.
  const positionedTimeline = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = timeline.current;
    if (!el || !hasCalendarReady || el === positionedTimeline.current) return;
    positionedTimeline.current = el;
    if (!el.scrollTop && !activeDragRef.current) {
      el.scrollTop = Math.max(
        0,
        (dayLayout.cards[0]?.topPx ?? 9 * DAY_HOUR_HEIGHT) - DAY_HOUR_HEIGHT,
      );
    }
  }, [hasCalendarReady, dayLayout, mode]);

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
    const hostTag = showHostContext ? (
      <span
        className={`sched-card-host-tag${isLocal ? ' is-local' : ' is-remote'}`}
        title={isLocal ? `${hostName}（本机）` : hostName}
      >
        {scheduledTaskBadgeHostName(isLocal, hostName)}
      </span>
    ) : null;

    if (mode === 'day' && block.kind === 'upcoming' && block.status === 'scheduled') {
      const task = tasksByKey.get(card.entry.hostKey + ':' + block.scheduleId)?.task;
      const repeat = task && task.schedule.kind !== 'once';
      const summary = task
        ? scheduleLabel(task.schedule)
        : formatScheduleSummaryText(block.scheduleSummary);
      return (
        <>
          <div className="sched-card-line1">
            {h < 48 && <span className="sched-card-time">{startStr}</span>}
            <span className="sched-card-title">{block.taskName}</span>
            {card.totalCols === 1 && (
              <span className="sched-card-frequency">
                <ScheduleIcon name={repeat ? 'repeat' : 'clock'} />
                {repeat ? summary.replace(/ \d\d:\d\d$/, '') : '仅一次'}
              </span>
            )}
            <span className="sched-card-right-meta">
              {hostTag}
              <span className="sched-card-agent-icon" title={meta.label}>
                {renderAgentBrandIcon(block.agent, 13)}
              </span>
            </span>
          </div>
          {h >= 48 && (
            <div className="sched-card-line2">
              {startStr} – {endStr} · {meta.label} · {isLocal ? '本机' : hostName}
            </div>
          )}
        </>
      );
    }

    if (h < 32) {
      return (
        <div className="sched-card-line1">
          <span className="sched-card-time">{startStr}</span>
          <span className="sched-card-title">{block.taskName}</span>
          {isActiveStatus(block.status) && <span className="sched-live-dot" />}
          {override ? (
            <span className="sched-card-agent-mini" style={{ color: meta.color }}>
              {durStr}
            </span>
          ) : (
            <span className="sched-card-right-meta">
              {hostTag}
              <span className="sched-card-agent-icon" title={meta.label}>
                {renderAgentBrandIcon(block.agent, 13)}
              </span>
            </span>
          )}
        </div>
      );
    }
    if (h < 58) {
      return (
        <>
          <div className="sched-card-line1">
            <span className="sched-card-title">{block.taskName}</span>
            <span className="sched-card-right-meta">
              {hostTag}
              <span className="sched-card-agent-icon" title={meta.label}>
                {renderAgentBrandIcon(block.agent, 14)}
              </span>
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
            <span className="sched-card-right-meta">
              {hostTag}
              <span className={`sched-status-mini tone-${st.tone}`}>{st.label}</span>
            </span>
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
            <span>{completionModeLabel(block.completionMode)}</span>
          </div>
        </>
      );
    }
    return (
      <>
        <div className="sched-card-line1">
          <span className="sched-card-title">{block.taskName}</span>
          <span className="sched-card-right-meta">
            {hostTag}
            <span className={`sched-status-mini tone-${st.tone}`}>{st.label}</span>
          </span>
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
          <span>{completionModeLabel(block.completionMode)}</span>
        </div>
        <div className="sched-card-line4">
          {block.errorMessage || block.summary || formatScheduleSummaryText(block.scheduleSummary)}
        </div>
      </>
    );
  };

  const hostsWithNotice = hasFreshHosts ? hosts.filter(shouldShowScheduledTaskHostNotice) : [];
  const visibleSlotPeerBlocks = useMemo(() => {
    const liveTaskKeys = new Set(tasksByKey.keys());
    return reconcileSlotPeerBlocks(
      slotPeerBlocks,
      filteredCalendarBlocks,
      liveTaskKeys,
      selectedTaskRef,
    );
  }, [filteredCalendarBlocks, selectedTaskRef, slotPeerBlocks, tasksByKey]);

  const renderInspectorPanel = (isDrawer: boolean) => {
    const activeEntry = selectedEntry;
    const task = activeEntry?.task;
    const latest = mode === 'list' ? task?.lastRun : null;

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

        {!isDrawer && (
          <details className="sched-highfreq-panel" open>
            <summary className="sched-highfreq-summary">
              <ScheduleIcon name="clock" />
              <span className="sched-highfreq-title">{dayPanelTitle}</span>
              <span
                className="sched-highfreq-count"
                title={
                  dayPanelLoading && dayPanelTasks.length === 0
                    ? `${dayPanelTitle}：正在读取当日记录`
                    : calendarLoadFailed && dayPanelTasks.length === 0
                      ? `${dayPanelTitle}：当日记录读取失败`
                      : dayPanelIsPast
                        ? `${dayPanelTitle}：当日有执行记录的自动化 ${dayPanelTasks.length} 项`
                        : `${dayPanelTitle}：当天生效的自动化 ${dayPanelTasks.length} 项（含当日已执行与计划触发的启用任务）`
                }
              >
                {dayPanelLoading && dayPanelTasks.length === 0
                  ? '加载中…'
                  : calendarLoadFailed && dayPanelTasks.length === 0
                    ? '读取失败'
                    : `${dayPanelTasks.length} 项`}
              </span>
            </summary>
            <div className="sched-highfreq-list">
              {dayPanelTasks.length === 0 ? (
                <div className="sched-highfreq-empty">
                  {dayPanelLoading
                    ? '加载当日记录中...'
                    : calendarLoadFailed
                      ? '当日记录读取失败，请点击刷新重试'
                      : dayPanelIsPast
                        ? '当日暂无执行记录'
                        : '当日暂无生效自动化'}
                </div>
              ) : showHostContext ? (
                groupedDayPanelTasks.map((group) => (
                  <div key={group.hostKey} className="sched-highfreq-group">
                    <div
                      className={`sched-highfreq-group-header${group.isLocal ? ' is-local' : ' is-remote'}`}
                    >
                      <span className="sched-highfreq-group-label">{group.label}</span>
                      <span className="sched-highfreq-group-count">{group.items.length} 项</span>
                    </div>
                    {group.items.map((entry) => {
                      const active =
                        selectedTaskRef?.scheduleId === entry.task.id &&
                        selectedTaskRef.hostKey === entry.hostKey;
                      return (
                        <button
                          key={`${entry.hostKey}-${entry.task.id}`}
                          type="button"
                          className={`sched-highfreq-row${active ? ' active' : ''}${entry.task.enabled ? '' : ' is-paused'}`}
                          title={`${entry.task.name} · ${entry.isLocal ? '本机' : entry.hostName} · ${scheduleLabel(entry.task.schedule)}`}
                          onClick={() => openTaskInspector(entry.hostKey, entry.task.id)}
                          onDoubleClick={() => editTask(entry.hostKey, entry.task.id)}
                        >
                          <span
                            className="sched-highfreq-icon"
                            title={AGENT_META[entry.task.agent].label}
                          >
                            {renderAgentBrandIcon(entry.task.agent, 14)}
                          </span>
                          <span className="sched-highfreq-name">{entry.task.name}</span>
                          <span className="sched-highfreq-freq">
                            {scheduleLabel(entry.task.schedule)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))
              ) : (
                sortedDayPanelTasks.map((entry) => {
                  const active =
                    selectedTaskRef?.scheduleId === entry.task.id &&
                    selectedTaskRef.hostKey === entry.hostKey;
                  return (
                    <button
                      key={`${entry.hostKey}-${entry.task.id}`}
                      type="button"
                      className={`sched-highfreq-row${active ? ' active' : ''}${entry.task.enabled ? '' : ' is-paused'}`}
                      title={`${entry.task.name} · ${scheduleLabel(entry.task.schedule)}`}
                      onClick={() => openTaskInspector(entry.hostKey, entry.task.id)}
                      onDoubleClick={() => editTask(entry.hostKey, entry.task.id)}
                    >
                      <span
                        className="sched-highfreq-icon"
                        title={AGENT_META[entry.task.agent].label}
                      >
                        {renderAgentBrandIcon(entry.task.agent, 14)}
                      </span>
                      <span className="sched-highfreq-name">{entry.task.name}</span>
                      <span className="sched-highfreq-freq">
                        {scheduleLabel(entry.task.schedule)}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </details>
        )}

        <div
          className="sched-inspector-body"
          key={activeEntry ? activeEntry.hostKey + ':' + activeEntry.task.id : 'empty'}
        >
          <div className="sched-inspector-top">
            <div className="sched-inspector-tabs">
              <button
                type="button"
                className={`sched-subtab${inspectorTab === 'detail' ? ' active' : ''}`}
                onClick={() => setInspectorTab('detail')}
              >
                任务详情
              </button>
              {latest && (
                <button
                  type="button"
                  className={`sched-subtab${inspectorTab === 'latest' ? ' active' : ''}`}
                  onClick={() => setInspectorTab('latest')}
                >
                  最近执行
                </button>
              )}
              <button
                type="button"
                className={`sched-subtab${inspectorTab === 'history' ? ' active' : ''}`}
                onClick={() => setInspectorTab('history')}
              >
                执行历史{runs.length > 0 ? ' (' + runs.length + ')' : ''}
              </button>
            </div>
            {activeEntry && (
              <button
                className="sched-link sched-edit"
                type="button"
                onClick={() => editTask(activeEntry.hostKey, activeEntry.task.id)}
              >
                <ScheduleIcon name="edit" />
                编辑
              </button>
            )}
            {isDrawer && (
              <button
                type="button"
                className="sched-icon-btn"
                title="关闭"
                onClick={() => {
                  setDrawerOpen(false);
                }}
              >
                ✕
              </button>
            )}
          </div>

          {activeEntry && visibleSlotPeerBlocks.length > 1 && (
            <div className="sched-slot-switcher">
              <div className="sched-slot-switcher-label">
                同时间段任务 ({visibleSlotPeerBlocks.length})
              </div>
              <div className="sched-slot-pills">
                {visibleSlotPeerBlocks.map((peer) => {
                  const active = isCalendarBlockSelected(selectedTaskRef, {
                    hostKey: peer.hostKey,
                    scheduleId: peer.block.scheduleId,
                    blockId: peer.block.blockId,
                  });
                  const meta = AGENT_META[peer.block.agent];
                  const peerHostLabel = peer.isLocal ? '本机' : peer.hostName;
                  return (
                    <button
                      key={`${peer.hostKey}:${peer.block.blockId}`}
                      type="button"
                      aria-pressed={active}
                      title={`${formatTimeHHMM(new Date(peer.block.startAt))} ${peer.block.taskName} · ${peerHostLabel}`}
                      className={`sched-slot-pill${active ? ' active' : ''}`}
                      style={{ borderLeftColor: meta.color }}
                      onClick={() => {
                        setSelectedTaskRef({
                          hostKey: peer.hostKey,
                          scheduleId: peer.block.scheduleId,
                          blockId: peer.block.blockId,
                        });
                        setInspectorTab('detail');
                      }}
                      onDoubleClick={() => editTask(peer.hostKey, peer.block.scheduleId)}
                    >
                      <span>{formatTimeHHMM(new Date(peer.block.startAt))}</span>
                      <span>{peer.block.taskName}</span>
                      {showHostContext && (
                        <span
                          className={`sched-card-host-tag${peer.isLocal ? ' is-local' : ' is-remote'}`}
                        >
                          {scheduledTaskBadgeHostName(peer.isLocal, peer.hostName)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {!activeEntry || !task ? (
            <div className="sched-inspector-empty">
              <div className="sched-empty-title">选择一个任务或点击空白时间格</div>
              <div className="sched-empty-desc">
                单击任务查看详情和执行历史，双击任务进行编辑。点击或拖选日历空白时段即可新建任务。
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => openCreateMode(selectedDate)}
              >
                + 新建定时任务
              </button>
            </div>
          ) : inspectorTab === 'latest' && latest ? (
            <LatestRunDetails name={task.name} run={latest} />
          ) : inspectorTab !== 'history' ? (
            <div className="sched-detail">
              <div
                onDoubleClick={
                  mode === 'list' ? undefined : () => editTask(activeEntry.hostKey, task.id)
                }
              >
                <div className="sched-between sched-heading">
                  <h3>{task.name}</h3>
                  <span
                    className={'sched-status-pill tone-' + (task.enabled ? 'success' : 'neutral')}
                  >
                    {task.enabled ? '● 已启用' : '已暂停'}
                  </span>
                </div>
                <dl>
                  <dt>
                    <ScheduleIcon name="clock" />
                    下次执行
                  </dt>
                  <dd className="sched-next">
                    {task.enabled
                      ? task.nextRunAt
                        ? formatDateTimeShort(task.nextRunAt)
                        : '暂无后续执行'
                      : '已暂停'}
                  </dd>
                  <dt>
                    <ScheduleIcon name="repeat" />
                    执行频率
                  </dt>
                  <dd>{scheduleLabel(task.schedule)}</dd>
                </dl>
                <div className="sched-content">
                  <strong>任务内容</strong>
                  <p>{task.prompt}</p>
                </div>
                <dl>
                  <dt>
                    <ScheduleIcon name="computer" />
                    执行电脑
                  </dt>
                  <dd>
                    {activeEntry.hostName}
                    {activeEntry.isLocal ? '（本机）' : ''}
                  </dd>
                  <dt>
                    <ScheduleIcon name="agent" />
                    执行 Agent
                  </dt>
                  <dd>
                    <span
                      className="sched-dot"
                      style={{ background: AGENT_META[task.agent].color }}
                    />{' '}
                    {AGENT_META[task.agent].label}
                  </dd>
                  <dt>
                    <ScheduleIcon name="timer" />
                    预计时长
                  </dt>
                  <dd>
                    {task.estimatedDurationMinutes
                      ? task.estimatedDurationMinutes + ' 分钟'
                      : '自动估算'}
                    {task.averageDurationMs
                      ? ' · 均值 ' + formatDurationMs(task.averageDurationMs)
                      : ''}
                  </dd>
                  {latest && (
                    <>
                      <dt>上次耗时</dt>
                      <dd>{formatDurationMs(latest.durationMs)}</dd>
                    </>
                  )}
                </dl>
              </div>
              <details>
                <summary className="sched-disclosure">
                  <ScheduleIcon name="settings" />
                  更多配置
                  <ScheduleIcon name="down" />
                </summary>
                <dl>
                  <dt>会话策略</dt>
                  <dd>
                    {
                      {
                        'new-archive': '每次新建并完结归档',
                        'new-keep': '每次新建并保留',
                        reuse: '复用指定会话',
                      }[task.sessionMode]
                    }
                  </dd>
                  {task.sessionMode === 'reuse' && (
                    <>
                      <dt>目标会话</dt>
                      <dd>{task.threadId}</dd>
                    </>
                  )}
                  <dt>完成判定</dt>
                  <dd title={completionModeHint(task.completionMode)}>
                    {completionModeDetailLabel(task.completionMode)}
                  </dd>
                  <dt>模型</dt>
                  <dd>{task.model || '跟随终端默认'}</dd>
                  <dt>推理强度</dt>
                  <dd>{task.effort || '跟随模型默认'}</dd>
                  <dt>未汇报提醒</dt>
                  <dd>{task.idleWarnMinutes} 分钟</dd>
                  <dt>超时上限</dt>
                  <dd>{task.timeoutMinutes} 分钟</dd>
                  <dt>时区</dt>
                  <dd>{task.schedule.timezone}</dd>
                  {task.schedule.cron && (
                    <>
                      <dt>Cron</dt>
                      <dd className="mono">{task.schedule.cron}</dd>
                    </>
                  )}
                </dl>
              </details>
              <div className="sched-task-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleRunNow(activeEntry)}
                >
                  立即执行
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleToggleEnabled(activeEntry, !task.enabled)}
                >
                  {task.enabled ? '暂停' : '启用'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  title="复制 agent-hub CLI 命令"
                  onClick={() => void handleCopyCli(activeEntry)}
                >
                  复制 CLI
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() => void handleDeleteTask(activeEntry)}
                >
                  删除
                </button>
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
                        <span>· {completionModeLabel(run.completionMode)}</span>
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
            onChange={(e) => {
              const next = e.target.value;
              setHostFilter(next);
              if (next !== 'all') {
                const targetHost = hosts.find((h) =>
                  matchesScheduledTaskHostFilter(h.hostKey, h.hostId, next),
                );
                if (targetHost && !targetHost.reachable) {
                  void refreshSingleHost(next);
                }
              }
            }}
          >
            {!hosts.some((h) => h.hostKey === DEFAULT_SCHEDULED_TASK_HOST_FILTER) && (
              <option value={DEFAULT_SCHEDULED_TASK_HOST_FILTER}>本机</option>
            )}
            {hosts.map((h) => (
              <option key={h.hostKey} value={h.hostKey}>
                {scheduledTaskHostLabel(h)}
              </option>
            ))}
            <option value="all">全部电脑 ({hosts.length || 1})</option>
          </select>
        </div>

        {hostsWithNotice.length > 0 && (
          <NoticeDialog
            title="部分电脑无法使用定时任务"
            key={hostsWithNotice.map((h) => h.hostKey).join('|')}
          >
            {hostsWithNotice.map((h) => (
              <div key={h.hostKey}>
                <strong>{h.hostName}</strong> · {h.error || '暂不支持定时任务'}
              </div>
            ))}
          </NoticeDialog>
        )}
        <div className="sched-view-pill" role="tablist" aria-label="视图切换">
          {(
            [
              ['day', '日'],
              ['week', '周'],
              ['month', '月'],
              ['list', `列表 (${hostScopedTasks.length})`],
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
            onClick={() => void refreshData(true)}
          >
            {loading ? '刷新中' : '刷新'}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary sched-new"
            title="新建定时任务"
            data-testid="sched-create-btn"
            onClick={() => openCreateMode(selectedDate)}
          >
            ＋ 新建任务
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
        <div className="sched-filter-hint">单击查看详情，双击编辑任务</div>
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

              <div className="sched-timeline-scroll" ref={timeline}>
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

                  {draftSlot && isSameLocalDay(draftSlot.date, selectedDate) && (
                    <div
                      className="sched-draft-block is-dragging"
                      data-testid="sched-draft-block"
                      style={{
                        top: (draftSlot.startMinutes / 60) * DAY_HOUR_HEIGHT + 1,
                        height: Math.max(
                          MIN_CARD_PX,
                          (draftSlot.durationMinutes / 60) * DAY_HOUR_HEIGHT - 2,
                        ),
                      }}
                    >
                      <div className="sched-card-line1">
                        {formatMinutesHHMM(draftSlot.startMinutes)}–
                        {formatMinutesHHMM(draftSlot.startMinutes + draftSlot.durationMinutes)} ·{' '}
                        {formatMinutesDuration(draftSlot.durationMinutes)}
                      </div>
                    </div>
                  )}

                  <div className="sched-events-layer">
                    {dayLayout.cards
                      .filter((c) => !c.hiddenByOverflow)
                      .map((card) => {
                        const { block, hostKey } = card.entry;
                        const meta = AGENT_META[block.agent];
                        const isSelected = isCalendarBlockSelected(selectedTaskRef, {
                          hostKey,
                          scheduleId: block.scheduleId,
                          blockId: block.blockId,
                        });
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
                          existingDragPreview?.hostKey === hostKey &&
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
                            key={`${hostKey}:${block.blockId}`}
                            role="button"
                            tabIndex={0}
                            aria-pressed={isSelected}
                            className={`sched-event-card${isSelected ? ' is-selected' : ''}${block.enabled ? '' : ' is-paused'}${hasAttn ? ' is-attention' : ''}${isUpcoming ? ' is-resizable' : ''}${preview ? ' is-dragging' : ''}`}
                            style={{
                              top: displayTopPx,
                              height: displayHeightPx,
                              left: `calc(${leftPct}% + 2px)`,
                              width: `calc(${widthPct}% - 4px)`,
                              borderLeftColor: meta.color,
                              backgroundColor: !hasAttn && block.enabled ? meta.softBg : undefined,
                              color: meta.color,
                              boxShadow: isSelected ? '0 0 0 1.5px ' + meta.color : undefined,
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
                            onDoubleClick={() => editTask(hostKey, block.scheduleId)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                openTaskInspector(
                                  hostKey,
                                  block.scheduleId,
                                  peerGroup,
                                  'detail',
                                  block.blockId,
                                );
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
                          openTaskInspector(
                            first.hostKey,
                            first.block.scheduleId,
                            chip.entries,
                            'detail',
                            first.block.blockId,
                          );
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
                      {draftSlot && isSameLocalDay(draftSlot.date, day) && (
                        <div
                          className="sched-draft-block is-dragging is-week"
                          data-testid="sched-draft-block"
                          style={{
                            top: (draftSlot.startMinutes / 60) * WEEK_HOUR_HEIGHT + 1,
                            height: Math.max(
                              MIN_CARD_PX,
                              (draftSlot.durationMinutes / 60) * WEEK_HOUR_HEIGHT - 2,
                            ),
                          }}
                        >
                          <div className="sched-card-line1">
                            {formatMinutesHHMM(draftSlot.startMinutes)}–
                            {formatMinutesHHMM(draftSlot.startMinutes + draftSlot.durationMinutes)}{' '}
                            · {formatMinutesDuration(draftSlot.durationMinutes)}
                          </div>
                        </div>
                      )}
                      {cards
                        .filter((c) => !c.hiddenByOverflow)
                        .map((card) => {
                          const { block, hostKey } = card.entry;
                          const meta = AGENT_META[block.agent];
                          const isSelected = isCalendarBlockSelected(selectedTaskRef, {
                            hostKey,
                            scheduleId: block.scheduleId,
                            blockId: block.blockId,
                          });
                          const widthPct = 100 / card.totalCols;
                          const leftPct = card.col * widthPct;
                          const peerGroup =
                            overflowChips.find((o) => o.key === card.overflowGroupKey)?.entries ??
                            cards
                              .filter((x) => x.overflowGroupKey === card.overflowGroupKey)
                              .map((x) => x.entry);
                          const taskEntry = tasksByKey.get(`${hostKey}:${block.scheduleId}`);
                          const isUpcoming = block.kind === 'upcoming' && Boolean(taskEntry);
                          const canShift =
                            isUpcoming && taskEntry
                              ? canShiftScheduleStartTime(taskEntry.task.schedule)
                              : false;
                          const preview =
                            existingDragPreview?.hostKey === hostKey &&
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
                              key={`${hostKey}:${block.blockId}`}
                              role="button"
                              tabIndex={0}
                              aria-pressed={isSelected}
                              className={`sched-event-card${isSelected ? ' is-selected' : ''}${block.enabled ? '' : ' is-paused'}${isUpcoming ? ' is-resizable' : ''}${preview ? ' is-dragging' : ''}`}
                              style={{
                                top: displayTopPx,
                                height: displayHeightPx,
                                left: `calc(${leftPct}% + 1px)`,
                                width: `calc(${widthPct}% - 2px)`,
                                borderLeftColor: meta.color,
                                boxShadow: isSelected ? '0 0 0 1.5px ' + meta.color : undefined,
                              }}
                              onPointerDown={(e) =>
                                startExistingCardPointerDown(
                                  e,
                                  card,
                                  day,
                                  'move',
                                  WEEK_HOUR_HEIGHT,
                                  '.sched-week-col',
                                  peerGroup,
                                )
                              }
                              onDoubleClick={() => editTask(hostKey, block.scheduleId)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  openTaskInspector(
                                    hostKey,
                                    block.scheduleId,
                                    peerGroup,
                                    'detail',
                                    block.blockId,
                                  );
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
                                      day,
                                      'resize-bottom',
                                      WEEK_HOUR_HEIGHT,
                                      '.sched-week-col',
                                      peerGroup,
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
                            openTaskInspector(
                              first.hostKey,
                              first.block.scheduleId,
                              chip.entries,
                              'detail',
                              first.block.blockId,
                            );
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
                        const isSelected = isCalendarBlockSelected(selectedTaskRef, {
                          hostKey: entry.hostKey,
                          scheduleId: entry.block.scheduleId,
                          blockId: entry.block.blockId,
                        });
                        return (
                          <button
                            key={`${entry.hostKey}:${entry.block.blockId}`}
                            type="button"
                            aria-pressed={isSelected}
                            className={`sched-month-strip${entry.block.enabled ? '' : ' is-paused'}`}
                            style={{ borderLeftColor: meta.color }}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              editTask(entry.hostKey, entry.block.scheduleId);
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              openTaskInspector(
                                entry.hostKey,
                                entry.block.scheduleId,
                                list,
                                'detail',
                                entry.block.blockId,
                              );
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
                            {showHostContext && (
                              <span
                                className={`sched-card-host-tag sched-strip-host${entry.isLocal ? ' is-local' : ' is-remote'}`}
                                title={entry.isLocal ? `${entry.hostName}（本机）` : entry.hostName}
                              >
                                {scheduledTaskBadgeHostName(entry.isLocal, entry.hostName)}
                              </span>
                            )}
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
              <div className="sched-list-filter-pills" role="group" aria-label="按状态筛选">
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

              <div className="sched-list-manage-bar">
                {batchSelection.selectedCount > 0 && (
                  <span className="sched-batch-count" aria-live="polite">
                    已选 {batchSelection.selectedCount} 项
                    <button
                      type="button"
                      className="sched-batch-clear"
                      disabled={batchBusy !== null}
                      onClick={handleClearSelection}
                    >
                      取消
                    </button>
                  </span>
                )}
                <div className="sched-batch-actions" role="group" aria-label="批量管理">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={batchBusy !== null || batchSelection.canEnableEntries.length === 0}
                    title={
                      batchSelection.canEnableEntries.length > 0
                        ? `启用已选中的 ${batchSelection.canEnableEntries.length} 个已暂停任务`
                        : '请先勾选已暂停的任务'
                    }
                    onClick={() => void handleBatchSetEnabled(true)}
                  >
                    {batchBusy === 'enable'
                      ? '启用中…'
                      : batchSelection.canEnableEntries.length > 0
                        ? `批量启用 (${batchSelection.canEnableEntries.length})`
                        : '批量启用'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={batchBusy !== null || batchSelection.canPauseEntries.length === 0}
                    title={
                      batchSelection.canPauseEntries.length > 0
                        ? `停用已选中的 ${batchSelection.canPauseEntries.length} 个已启用任务`
                        : '请先勾选已启用的任务'
                    }
                    onClick={() => void handleBatchSetEnabled(false)}
                  >
                    {batchBusy === 'pause'
                      ? '停用中…'
                      : batchSelection.canPauseEntries.length > 0
                        ? `批量停用 (${batchSelection.canPauseEntries.length})`
                        : '批量停用'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={batchBusy !== null || batchSelection.selectedCount === 0}
                    title={
                      batchSelection.selectedCount > 0
                        ? `删除已选中的 ${batchSelection.selectedCount} 个任务`
                        : '请先勾选要删除的任务'
                    }
                    onClick={() => setConfirmBatchDeleteEntries(batchSelection.visibleSelected)}
                  >
                    {batchBusy === 'delete'
                      ? '删除中…'
                      : batchSelection.selectedCount > 0
                        ? `批量删除 (${batchSelection.selectedCount})`
                        : '批量删除'}
                  </button>
                </div>
                <span className="sched-list-bar-divider" aria-hidden="true" />
                <label className="sched-sort-control">
                  <span>排序</span>
                  <select
                    aria-label="排序方式"
                    value={sortStateToValue(listSort)}
                    onChange={(e) => setListSort(parseSortValue(e.target.value))}
                  >
                    {SCHEDULED_TASK_SORT_PRESETS.map((preset) => (
                      <option key={preset.value} value={preset.value}>
                        {preset.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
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
                  <colgroup>
                    <col className="sched-col-select" />
                    <col className="sched-col-toggle" />
                    <col className="sched-col-task" />
                    <col className="sched-col-target" />
                    <col className="sched-col-frequency" />
                    <col className="sched-col-duration" />
                    <col className="sched-col-next" />
                    <col className="sched-col-status" />
                    <col className="sched-col-summary" />
                    <col className="sched-col-actions" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="sched-th-select">
                        <input
                          ref={selectAllRef}
                          type="checkbox"
                          checked={batchSelection.allVisibleSelected}
                          aria-label="全选当前列表任务"
                          title={
                            batchSelection.allVisibleSelected
                              ? '取消全选'
                              : '全选当前列表任务（按住 Shift 可连续多选）'
                          }
                          onChange={(e) => handleToggleSelectAll(e.target.checked)}
                        />
                      </th>
                      {(
                        [
                          ['enabled', '启停', 'sched-th-center'],
                          ['name', '任务名称 / 目标', ''],
                          ['target', 'Agent / 电脑', ''],
                          ['schedule', '触发周期', ''],
                          ['duration', '实测耗时', ''],
                          ['nextRun', '下次触发', ''],
                          ['status', '状态', ''],
                        ] as readonly [SortableColumnKey, string, string][]
                      ).map(([colKey, colLabel, thClass]) => {
                        const isActive =
                          listSort.key === colKey ||
                          (colKey === 'enabled' && listSort.key === 'default');
                        const activeDir =
                          listSort.key === 'default' && colKey === 'enabled'
                            ? 'asc'
                            : listSort.direction;
                        const ariaSort: 'ascending' | 'descending' | 'none' = isActive
                          ? activeDir === 'asc'
                            ? 'ascending'
                            : 'descending'
                          : 'none';
                        return (
                          <th key={colKey} aria-sort={ariaSort} className={thClass || undefined}>
                            <button
                              type="button"
                              className={`sched-sort-th-btn${isActive ? ' is-active' : ''}`}
                              title={`按「${colLabel}」排序`}
                              onClick={() => setListSort((prev) => cycleColumnSort(prev, colKey))}
                            >
                              <span>{colLabel}</span>
                              <span className="sched-sort-indicator" aria-hidden="true">
                                {isActive ? (activeDir === 'asc' ? '↑' : '↓') : '⇅'}
                              </span>
                            </button>
                          </th>
                        );
                      })}
                      <th>最近摘要</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {listFilteredTasks.map((entry) => {
                      const { task } = entry;
                      const selectionKey = scheduledTaskSelectionKey(entry);
                      const isSelected = selectedTaskKeys.has(selectionKey);
                      const meta = AGENT_META[task.agent];
                      const result = task.lastRun?.errorMessage || task.lastRun?.summary;
                      const hostLabel = scheduledTaskBadgeHostName(entry.isLocal, entry.hostName);
                      const hostTitle = entry.isLocal
                        ? `${entry.hostName}（本机）`
                        : entry.hostName;
                      const st = task.lastRun?.status
                        ? statusLabelAndTone(task.lastRun.status)
                        : task.enabled
                          ? { label: '待首次触发', tone: 'neutral' as const }
                          : { label: '已暂停', tone: 'neutral' as const };
                      return (
                        <tr
                          key={`${entry.hostKey}-${task.id}`}
                          className={`${task.enabled ? '' : 'is-paused'}${isSelected ? ' is-selected' : ''}`.trim()}
                          onClick={() => openTaskInspector(entry.hostKey, task.id)}
                          onDoubleClick={(e) => {
                            if (
                              !(e.target as HTMLElement).closest(
                                'button:not(.sched-list-preview),input,td:nth-child(1),td:nth-child(2),td:last-child',
                              )
                            ) {
                              editTask(entry.hostKey, task.id);
                            }
                          }}
                        >
                          <td className="sched-td-select" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={isSelected}
                              aria-label={`选择 ${task.name}`}
                              onChange={(e) =>
                                handleToggleRowSelect(
                                  entry,
                                  e.target.checked,
                                  Boolean((e.nativeEvent as MouseEvent).shiftKey),
                                )
                              }
                            />
                          </td>
                          <td className="sched-td-toggle" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={task.enabled}
                              aria-label={`${task.enabled ? '停用' : '启用'} ${task.name}`}
                              title={task.enabled ? '已启用，点击暂停' : '已暂停，点击启用'}
                              className={`switch sched-switch${task.enabled ? ' checked' : ''}`}
                              onClick={() => void handleToggleEnabled(entry, !task.enabled)}
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="sched-list-preview"
                              aria-haspopup="dialog"
                              aria-label={`查看任务详情：${task.name}`}
                            >
                              <strong
                                className="sched-list-title sched-list-ellipsis"
                                title={task.name}
                              >
                                {task.name}
                              </strong>
                              <span
                                className="sched-list-sub sched-list-ellipsis"
                                title={task.prompt}
                              >
                                {task.prompt}
                              </span>
                            </button>
                          </td>
                          <td>
                            <div className="sched-list-agent-row" title={meta.label}>
                              <span className="sched-list-agent-icon">
                                {renderAgentBrandIcon(task.agent, 13)}
                              </span>
                              <span className="sched-list-agent-label sched-list-ellipsis">
                                <span className="sched-agent-full">{meta.label}</span>
                                <span className="sched-agent-short">{meta.short}</span>
                              </span>
                            </div>
                            <div
                              className={`sched-list-sub sched-list-ellipsis sched-list-host-text${entry.isLocal ? ' is-local' : ' is-remote'}`}
                              title={hostTitle}
                            >
                              {hostLabel}
                            </div>
                          </td>
                          <td
                            title={task.schedule.cron ? `Cron: ${task.schedule.cron}` : undefined}
                          >
                            <div className="sched-list-ellipsis">
                              {scheduleLabel(task.schedule)}
                            </div>
                            <div
                              className="sched-list-sub sched-list-ellipsis"
                              title={completionModeHint(task.completionMode)}
                            >
                              {completionModeLabel(task.completionMode)}
                            </div>
                          </td>
                          <td>
                            <div className="sched-list-ellipsis">
                              均值 {formatDurationMs(task.averageDurationMs)}
                            </div>
                            <div className="sched-list-sub sched-list-ellipsis">
                              上次 {formatDurationMs(task.lastRun?.durationMs)}
                            </div>
                          </td>
                          <td>
                            <div className="sched-list-ellipsis">
                              {task.enabled ? formatDateTimeShort(task.nextRunAt) : '已暂停'}
                            </div>
                          </td>
                          <td className="sched-td-status">
                            <span className={`sched-status-pill tone-${st.tone}`}>{st.label}</span>
                          </td>
                          <td>
                            {result && task.lastRun ? (
                              <button
                                type="button"
                                className="sched-list-preview"
                                aria-haspopup="dialog"
                                aria-label={`查看最近执行摘要：${task.name}`}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openTaskInspector(entry.hostKey, task.id, [], 'latest');
                                }}
                              >
                                <span
                                  className={`sched-list-summary-clamp${task.lastRun.errorMessage ? ' is-error' : ''}`}
                                  title={result}
                                >
                                  {result}
                                </span>
                              </button>
                            ) : (
                              <span className="sched-list-summary-empty">—</span>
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
                                onClick={() => editTask(entry.hostKey, task.id)}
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

      {confirmBatchDeleteEntries && confirmBatchDeleteEntries.length > 0 && (
        <dialog
          className="sched-confirm-dialog"
          ref={showConfirmDialog}
          aria-labelledby="sched-batch-delete-title"
          onCancel={(event) => {
            event.preventDefault();
            if (!batchBusy) setConfirmBatchDeleteEntries(null);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget && !batchBusy) {
              setConfirmBatchDeleteEntries(null);
            }
          }}
        >
          <div className="sched-confirm-head">
            <h3 id="sched-batch-delete-title">确认批量删除定时任务</h3>
          </div>
          <div className="sched-confirm-body">
            <p>
              确定要删除选中的 <strong>{confirmBatchDeleteEntries.length}</strong> 个定时任务吗？
              删除后将立即停止后续调度，且无法恢复。
            </p>
            <ul className="sched-confirm-list">
              {confirmBatchDeleteEntries.slice(0, 5).map((entry) => (
                <li key={scheduledTaskSelectionKey(entry)}>
                  <span className="sched-list-ellipsis">{entry.task.name}</span>
                  <span className="sched-confirm-host">
                    {entry.isLocal ? '本机' : entry.hostName}
                  </span>
                </li>
              ))}
              {confirmBatchDeleteEntries.length > 5 && (
                <li className="sched-confirm-more">
                  等共 {confirmBatchDeleteEntries.length} 个定时任务
                </li>
              )}
            </ul>
          </div>
          <div className="sched-confirm-actions">
            <button
              type="button"
              className="btn"
              data-confirm-cancel=""
              disabled={batchBusy === 'delete'}
              onClick={() => setConfirmBatchDeleteEntries(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger sched-confirm-danger"
              disabled={batchBusy === 'delete'}
              onClick={() => void handleConfirmBatchDelete()}
            >
              {batchBusy === 'delete'
                ? '删除中…'
                : `确认删除 (${confirmBatchDeleteEntries.length})`}
            </button>
          </div>
        </dialog>
      )}

      {mode === 'list' && drawerOpen && (
        <dialog
          className="sched-list-dialog"
          ref={showListDialog}
          aria-label="定时任务详情"
          onCancel={() => setDrawerOpen(false)}
          onClick={(event) => {
            if (event.target === event.currentTarget) setDrawerOpen(false);
          }}
        >
          {renderInspectorPanel(true)}
        </dialog>
      )}
      {(mode === 'week' || mode === 'month') && drawerOpen && (
        <div
          className="sched-drawer-backdrop"
          onClick={() => {
            setDrawerOpen(false);
          }}
        >
          <div className="sched-drawer-panel" onClick={(e) => e.stopPropagation()}>
            {renderInspectorPanel(true)}
          </div>
        </div>
      )}

      {editor && (
        <ScheduledTaskEditor
          target={editor}
          hosts={hosts}
          defaultModels={defaultModels}
          modelCatalogs={modelCatalogs}
          now={nowTick}
          onClose={() => setEditor(null)}
          onSaved={handleSaved}
        />
      )}
      {!editor &&
        hoveredCard &&
        !(
          mode === 'day' &&
          isCalendarBlockSelected(selectedTaskRef, {
            hostKey: hoveredCard.entry.hostKey,
            scheduleId: hoveredCard.entry.block.scheduleId,
            blockId: hoveredCard.entry.block.blockId,
          })
        ) && (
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
                  formatScheduleSummaryText(hoveredCard.entry.block.scheduleSummary)}
              </div>
            )}
          </div>
        )}
    </div>
  );
}
