import type { CreateScheduledTaskInput, ScheduledTaskScheduleSpec } from '@codex-manage/protocol';

export const MINUTES_PER_DAY = 24 * 60;
export const CLICK_SLOT_STEP_MINUTES = 30;
export const DRAG_SNAP_MINUTES = 15;
export const MIN_DRAG_DURATION_MINUTES = 15;
export const DEFAULT_DRAFT_DURATION_MINUTES = 30;
export const MAX_ESTIMATED_DURATION_MINUTES = 1440;

export type TimelineDragMode = 'create' | 'move' | 'resize-top' | 'resize-bottom';

export interface TimelineDragComputeInput {
  mode: TimelineDragMode;
  /** Unsnapped pointer position in minutes from midnight at pointer-down (or slot anchor for 'create'). */
  anchorMinutes: number;
  /** Initial block start in minutes from midnight (0..1425). */
  initialStartMinutes: number;
  /** Initial block duration in minutes. */
  initialDurationMinutes: number;
  /** Current unsnapped pointer position in minutes from midnight. */
  pointerMinutes: number;
  snapMinutes?: number;
  minDurationMinutes?: number;
}

export interface TimelineSlotRange {
  startMinutes: number;
  durationMinutes: number;
}

export interface SelectedScheduledTaskRef {
  hostKey: string;
  scheduleId: string;
  blockId?: string;
}

export interface CalendarBlockSelectionTarget {
  hostKey: string;
  scheduleId: string;
  blockId: string;
}

export interface ShiftedCalendarBlockTarget {
  hostKey: string;
  scheduleId: string;
  previousBlockId: string;
  expectedStartMs: number;
}

export interface CalendarBlockSnapshotLike {
  hostKey: string;
  block: {
    blockId: string;
    scheduleId: string;
    kind: 'run' | 'upcoming';
    startAt: string;
  };
}

export function isCalendarBlockSelected(
  selected: SelectedScheduledTaskRef | null,
  block: CalendarBlockSelectionTarget,
): boolean {
  if (!selected?.blockId) return false;
  return (
    selected.hostKey === block.hostKey &&
    selected.scheduleId === block.scheduleId &&
    selected.blockId === block.blockId
  );
}

/**
 * Re-binds a calendar-block selection after dragging (`move` / `resize-top`) shifts an upcoming
 * block's start timestamp and therefore changes its backend `up:<scheduleId>:<startMs>` blockId.
 * Preserves unrelated selections untouched if the user clicked elsewhere while the update ran.
 */
export function rebindShiftedCalendarSelection(
  selected: SelectedScheduledTaskRef | null,
  shifted: ShiftedCalendarBlockTarget,
  refreshedBlocks: readonly CalendarBlockSnapshotLike[] | null,
  toleranceMs = 60_000,
): SelectedScheduledTaskRef | null {
  if (
    !isCalendarBlockSelected(selected, {
      hostKey: shifted.hostKey,
      scheduleId: shifted.scheduleId,
      blockId: shifted.previousBlockId,
    })
  ) {
    return selected;
  }

  let bestBlockId: string | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  if (refreshedBlocks) {
    for (const entry of refreshedBlocks) {
      if (
        entry.hostKey !== shifted.hostKey ||
        entry.block.scheduleId !== shifted.scheduleId ||
        entry.block.kind !== 'upcoming'
      ) {
        continue;
      }
      const startMs = Date.parse(entry.block.startAt);
      if (!Number.isFinite(startMs)) continue;
      const diff = Math.abs(startMs - shifted.expectedStartMs);
      if (diff <= toleranceMs && diff < bestDiff) {
        bestDiff = diff;
        bestBlockId = entry.block.blockId;
      }
    }
  }

  return bestBlockId
    ? { hostKey: shifted.hostKey, scheduleId: shifted.scheduleId, blockId: bestBlockId }
    : { hostKey: shifted.hostKey, scheduleId: shifted.scheduleId };
}

/**
 * Reconciles cached same-slot peer blocks against the latest live calendar blocks, tasks, and
 * active block selection. Drops moved/deleted stale entries, returns up-to-date snapshots for
 * surviving peers, and hides the cluster if the active selection no longer belongs to it.
 */
export function reconcileSlotPeerBlocks<
  T extends { hostKey: string; block: { blockId: string; scheduleId: string } },
>(
  slotPeers: readonly T[],
  liveBlocks: readonly T[],
  liveTaskKeys: ReadonlySet<string>,
  selected: SelectedScheduledTaskRef | null,
): T[] {
  if (slotPeers.length === 0 || !selected?.blockId) return [];
  const liveByKey = new Map<string, T>();
  for (const entry of liveBlocks) {
    liveByKey.set(`${entry.hostKey}:${entry.block.blockId}`, entry);
  }
  const next: T[] = [];
  let containsSelected = false;
  for (const peer of slotPeers) {
    if (!liveTaskKeys.has(`${peer.hostKey}:${peer.block.scheduleId}`)) continue;
    const fresh = liveByKey.get(`${peer.hostKey}:${peer.block.blockId}`);
    if (!fresh) continue;
    next.push(fresh);
    if (
      isCalendarBlockSelected(selected, {
        hostKey: fresh.hostKey,
        scheduleId: fresh.block.scheduleId,
        blockId: fresh.block.blockId,
      })
    ) {
      containsSelected = true;
    }
  }
  return containsSelected ? next : [];
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function resolveClickedSlotMinutes(
  hour: number,
  offsetYInHour: number,
  hourHeight: number,
): number {
  const safeHour = clamp(Math.floor(hour), 0, 23);
  const halfMinute = hourHeight > 0 && offsetYInHour >= hourHeight / 2 ? 30 : 0;
  return safeHour * 60 + halfMinute;
}

export function yPxToRawMinutes(yPx: number, hourHeight: number): number {
  if (hourHeight <= 0) return 0;
  return clamp((yPx / hourHeight) * 60, 0, MINUTES_PER_DAY);
}

export function snapMinutes(
  minutes: number,
  stepMinutes = DRAG_SNAP_MINUTES,
  rounding: 'round' | 'floor' | 'ceil' = 'round',
): number {
  const step = Math.max(1, stepMinutes);
  const ratio = minutes / step;
  const snapped =
    rounding === 'floor'
      ? Math.floor(ratio) * step
      : rounding === 'ceil'
        ? Math.ceil(ratio) * step
        : Math.round(ratio) * step;
  return clamp(snapped, 0, MINUTES_PER_DAY);
}

export function computeTimelineDragRange(input: TimelineDragComputeInput): TimelineSlotRange {
  const snap = Math.max(1, input.snapMinutes ?? DRAG_SNAP_MINUTES);
  const minDur = Math.max(snap, input.minDurationMinutes ?? MIN_DRAG_DURATION_MINUTES);

  if (input.mode === 'create') {
    const anchor = clamp(Math.round(input.anchorMinutes), 0, MINUTES_PER_DAY - minDur);
    const snappedPointer = snapMinutes(input.pointerMinutes, snap, 'round');
    if (snappedPointer >= anchor) {
      const end = clamp(Math.max(anchor + minDur, snappedPointer), minDur, MINUTES_PER_DAY);
      return { startMinutes: anchor, durationMinutes: end - anchor };
    }
    const anchorEnd = clamp(anchor + CLICK_SLOT_STEP_MINUTES, minDur, MINUTES_PER_DAY);
    const start = clamp(snappedPointer, 0, anchorEnd - minDur);
    return { startMinutes: start, durationMinutes: anchorEnd - start };
  }

  const delta = input.pointerMinutes - input.anchorMinutes;

  if (input.mode === 'resize-bottom') {
    const start = clamp(Math.round(input.initialStartMinutes), 0, MINUTES_PER_DAY - minDur);
    const rawEnd = start + input.initialDurationMinutes + delta;
    const snappedEnd = snapMinutes(rawEnd, snap, 'round');
    const end = clamp(snappedEnd, start + minDur, MINUTES_PER_DAY);
    return { startMinutes: start, durationMinutes: end - start };
  }

  if (input.mode === 'resize-top') {
    const fixedEnd = clamp(
      Math.round(input.initialStartMinutes + input.initialDurationMinutes),
      minDur,
      MINUTES_PER_DAY,
    );
    const rawStart = input.initialStartMinutes + delta;
    const snappedStart = snapMinutes(rawStart, snap, 'round');
    const start = clamp(snappedStart, 0, fixedEnd - minDur);
    return { startMinutes: start, durationMinutes: fixedEnd - start };
  }

  // 'move'
  const dur = clamp(Math.round(input.initialDurationMinutes), minDur, MINUTES_PER_DAY);
  const rawStart = input.initialStartMinutes + delta;
  const snappedStart = snapMinutes(rawStart, snap, 'round');
  const start = clamp(snappedStart, 0, MINUTES_PER_DAY - dur);
  return { startMinutes: start, durationMinutes: dur };
}

export function formatMinutesHHMM(totalMinutes: number): string {
  const safe = clamp(Math.round(totalMinutes), 0, MINUTES_PER_DAY);
  if (safe === MINUTES_PER_DAY) return '24:00';
  const hr = Math.floor(safe / 60);
  const min = safe % 60;
  return `${pad2(hr)}:${pad2(min)}`;
}

export function formatMinutesDuration(minutes: number): string {
  const safe = Math.max(1, Math.round(minutes));
  if (safe < 60) return `${safe}m`;
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

export function relaxTimeoutForEstimatedDuration(
  currentTimeoutMinutes: number,
  estimatedDurationMinutes: number | null | undefined,
): number {
  const current = clamp(Math.round(currentTimeoutMinutes || 60), 1, MAX_ESTIMATED_DURATION_MINUTES);
  if (
    typeof estimatedDurationMinutes !== 'number' ||
    !Number.isFinite(estimatedDurationMinutes) ||
    estimatedDurationMinutes <= 0
  ) {
    return current;
  }
  return clamp(
    Math.max(current, Math.round(estimatedDurationMinutes)),
    1,
    MAX_ESTIMATED_DURATION_MINUTES,
  );
}

export function parseCronStartMinutes(cron: string): number | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minPart = parts[0]!;
  const hrPart = parts[1]!;
  if (!/^\d{1,2}$/.test(minPart) || !/^\d{1,2}$/.test(hrPart)) return null;
  const minute = Number(minPart);
  const hour = Number(hrPart);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;
  return hour * 60 + minute;
}

export function updateCronStartTime(cron: string, startMinutes: number): string {
  const safe = clamp(Math.round(startMinutes), 0, MINUTES_PER_DAY - 1);
  const hr = Math.floor(safe / 60);
  const min = safe % 60;
  const parts = cron.trim().split(/\s+/);
  if (parts.length === 5) {
    return `${min} ${hr} ${parts[2]} ${parts[3]} ${parts[4]}`;
  }
  return `${min} ${hr} * * *`;
}

export function updateDatetimeLocalTime(
  onceLocal: string,
  fallbackDate: Date,
  startMinutes: number,
): string {
  const safe = clamp(Math.round(startMinutes), 0, MINUTES_PER_DAY - 1);
  const hr = Math.floor(safe / 60);
  const min = safe % 60;
  const datePrefixMatch = /^(\d{4}-\d{2}-\d{2})T/.exec(onceLocal.trim());
  const datePrefix = datePrefixMatch
    ? datePrefixMatch[1]!
    : `${fallbackDate.getFullYear()}-${pad2(fallbackDate.getMonth() + 1)}-${pad2(fallbackDate.getDate())}`;
  return `${datePrefix}T${pad2(hr)}:${pad2(min)}`;
}

export function canShiftScheduleStartTime(schedule: { kind: string; cron?: string }): boolean {
  if (schedule.kind === 'once') return true;
  if (schedule.kind === 'interval') return false;
  if (
    schedule.kind === 'daily' ||
    schedule.kind === 'weekdays' ||
    schedule.kind === 'weekly' ||
    schedule.kind === 'monthly'
  ) {
    return true;
  }
  if (schedule.kind === 'cron' && typeof schedule.cron === 'string') {
    return parseCronStartMinutes(schedule.cron) !== null;
  }
  return false;
}

export function buildShiftedSchedulePatch(
  schedule: ScheduledTaskScheduleSpec,
  blockStartDate: Date,
  originalStartMinutes: number,
  nextStartMinutes: number,
): CreateScheduledTaskInput['schedule'] | null {
  if (!canShiftScheduleStartTime(schedule)) return null;
  const clampedNext = clamp(Math.round(nextStartMinutes), 0, MINUTES_PER_DAY - 1);

  if (schedule.kind === 'once') {
    const hr = Math.floor(clampedNext / 60);
    const min = clampedNext % 60;
    const nextDate = new Date(
      blockStartDate.getFullYear(),
      blockStartDate.getMonth(),
      blockStartDate.getDate(),
      hr,
      min,
      0,
      0,
    );
    return {
      kind: 'once',
      onceAt: nextDate.toISOString(),
      ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
    };
  }

  const parsedCronMinutes = parseCronStartMinutes(schedule.cron);
  const delta = Math.round(nextStartMinutes) - Math.round(originalStartMinutes);
  const targetMinutes =
    parsedCronMinutes !== null
      ? clamp(parsedCronMinutes + delta, 0, MINUTES_PER_DAY - 1)
      : clampedNext;
  const hhmm = formatMinutesHHMM(targetMinutes);

  if (schedule.kind === 'daily') {
    return {
      kind: 'daily',
      timeHHMM: hhmm,
      ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
    };
  }
  if (schedule.kind === 'weekdays') {
    return {
      kind: 'weekdays',
      timeHHMM: hhmm,
      ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
    };
  }
  if (schedule.kind === 'weekly') {
    return {
      kind: 'weekly',
      timeHHMM: hhmm,
      ...(schedule.weekday !== undefined ? { weekday: schedule.weekday } : {}),
      ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
    };
  }
  if (schedule.kind === 'monthly') {
    return {
      kind: 'monthly',
      timeHHMM: hhmm,
      ...(schedule.dayOfMonth !== undefined ? { dayOfMonth: schedule.dayOfMonth } : {}),
      ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
    };
  }
  if (schedule.kind === 'cron') {
    return {
      kind: 'cron',
      cron: updateCronStartTime(schedule.cron, targetMinutes),
      ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
    };
  }
  return null;
}
