import type { ScheduledTaskAgent } from '@codex-manage/protocol';
export const AGENT_META: Record<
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
const icons = {
  edit: 'm15.5 5.5 3 3M4 20l4.2-1.1L20 7.1a2.2 2.2 0 0 0-3.1-3.1L5.1 15.8 4 20Z',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 6.5V12l3.6 2',
  computer:
    'M5 5h14a1 1 0 0 1 1 1v10H4V6a1 1 0 0 1 1-1Zm-1 11-2 2.5a1 1 0 0 0 1 1.5h18a1 1 0 0 0 1-1.5L20 16',
  agent:
    'M6 7h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Zm6 0V3H9m0 9v3m6-3v3M2 12v3m20-3v3',
  timer: 'M20 14a8 8 0 1 1-16 0 8 8 0 1 1 16 0M10 2h4m-2 12 3-3m3-3 1.5-1.5',
  repeat:
    'm16 2 3.5 3.5L16 9M4 11V9a3.5 3.5 0 0 1 3.5-3.5H19M8 15l-3.5 3.5L8 22m12-9v2a3.5 3.5 0 0 1-3.5 3.5H5',
  settings:
    'M3 6h3m4 0h11M3 12h11m4 0h3M3 18h3m4 0h11M10 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  down: 'm6 9 6 6 6-6',
  lock: 'M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm1 0V7a5 5 0 0 1 10 0v3m-5 4v3',
  close: 'm6 6 12 12M18 6 6 18',
};

export function ScheduleIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={icons[name]} />
    </svg>
  );
}
