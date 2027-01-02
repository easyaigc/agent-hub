import {
  computeNextScheduledRunAt,
  describeCronExpression,
  normalizeScheduleSpec,
  type CreateScheduledTaskInput,
  type ScheduledTaskScheduleSpec,
} from '@codex-manage/protocol';

export const WEEK_DAYS = [1, 2, 3, 4, 5, 6, 0] as const;
export const DAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];

export type Frequency = 'daily' | 'weekdays' | 'weekly' | 'once' | 'custom';
export interface FrequencyDraft {
  frequency: Frequency;
  time: string;
  date: string;
  weekdays: number[];
  customKind: 'cron' | 'interval';
  cron: string;
  interval: string;
  timezone: string;
}

const two = (v: number) => String(v).padStart(2, '0');

export function frequencyDraft(
  date: Date,
  schedule?: ScheduledTaskScheduleSpec,
  fromSlot = false,
): FrequencyDraft {
  const at = schedule?.onceAt ? new Date(schedule.onceAt) : date;
  const cron = schedule?.cron || '0 9 * * *';
  // Only promote fixed, unambiguous times. Preserve all other expressions verbatim.
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7](?:,[0-7])*)$/.exec(cron);
  const dow = match?.[3];
  let frequency: Frequency = 'daily';
  if (schedule?.kind === 'once' || fromSlot) frequency = 'once';
  else if (schedule?.kind === 'interval' || !dow) frequency = 'custom';
  else if (dow === '1-5') frequency = 'weekdays';
  else if (dow !== '*') frequency = 'weekly';
  const selected =
    frequency === 'weekly' && dow ? dow.split(',').map((n) => Number(n) % 7) : [at.getDay()];
  return {
    frequency,
    date: at.getFullYear() + '-' + two(at.getMonth() + 1) + '-' + two(at.getDate()),
    time:
      frequency === 'once'
        ? two(at.getHours()) + ':' + two(at.getMinutes())
        : (schedule?.timeHHMM ??
          (match ? two(Number(match[2])) + ':' + two(Number(match[1])) : '09:00')),
    weekdays: WEEK_DAYS.filter((d) => selected.includes(d)),
    customKind: schedule?.kind === 'interval' ? 'interval' : 'cron',
    cron,
    interval: String(schedule?.intervalMinutes ?? 30),
    timezone: schedule?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  };
}

export function scheduleFromDraft(d: FrequencyDraft): CreateScheduledTaskInput['schedule'] {
  const { frequency, time, timezone, weekdays } = d;
  if (frequency === 'custom') {
    return d.customKind === 'cron'
      ? { kind: 'cron', cron: d.cron.trim(), timezone }
      : { kind: 'interval', intervalMinutes: Number(d.interval), timezone };
  }
  if (!time) throw new Error('请选择执行时间');
  if (frequency === 'once') {
    const at = new Date(d.date + 'T' + time);
    if (!Number.isFinite(at.getTime())) throw new Error('请选择单次执行日期和时间');
    return { kind: 'once', onceAt: at.toISOString(), timezone };
  }
  if (frequency === 'weekly') {
    if (!weekdays.length) throw new Error('请至少选择一个执行日');
    if (weekdays.length > 1) {
      const [hours, minutes] = time.split(':').map(Number);
      return { kind: 'cron', cron: minutes + ' ' + hours + ' * * ' + weekdays.join(','), timezone };
    }
    return { kind: 'weekly', timeHHMM: time, weekday: weekdays[0]!, timezone };
  }
  return { kind: frequency, timeHHMM: time, timezone };
}

export function scheduleChanged(initial: FrequencyDraft, current: FrequencyDraft) {
  if (initial.frequency !== current.frequency) return true;
  switch (current.frequency) {
    case 'custom':
      return (
        initial.customKind !== current.customKind ||
        (current.customKind === 'cron'
          ? current.cron.trim() !== initial.cron
          : Number(current.interval) !== Number(initial.interval))
      );
    case 'once':
      return initial.date !== current.date || initial.time !== current.time;
    case 'weekly':
      return initial.time !== current.time || initial.weekdays.join() !== current.weekdays.join();
    default:
      return initial.time !== current.time;
  }
}

export function scheduleLabel(spec: ScheduledTaskScheduleSpec): string {
  if (spec.kind === 'cron' && spec.cron) {
    return describeCronExpression(spec.cron);
  }
  if (spec.humanSummary.startsWith('Cron (') && spec.cron) {
    return describeCronExpression(spec.cron);
  }
  return spec.humanSummary;
}

export function formatScheduleSummaryText(summary: string): string {
  const match = /^Cron \((.+)\)$/.exec(summary.trim());
  if (!match) return summary;
  return describeCronExpression(match[1]!);
}

export function previewSchedule(draft: FrequencyDraft, now: Date, anchor?: string) {
  const input = scheduleFromDraft(draft);
  const spec = normalizeScheduleSpec(input);
  return computeNextScheduledRunAt(spec, now, anchor ? { anchorMs: Date.parse(anchor) } : {});
}
