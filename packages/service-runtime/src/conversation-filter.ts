export type ArchivedFilterMode = 'active' | 'archived' | 'all';
export type TimeFilterField = 'updated' | 'created';

export interface ConversationListFilterOptions {
  archived?: ArchivedFilterMode | string | undefined;
  within?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  timeField?: TimeFilterField | string | undefined;
  projectId?: string | undefined;
  state?: string | undefined;
  query?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  threadsOnly?: boolean | undefined;
  includeProjects?: boolean | undefined;
  nowMs?: number | undefined;
}

export interface NormalizedConversationFilters {
  archived: ArchivedFilterMode;
  timeField: TimeFilterField;
  within?: string;
  since?: string;
  until?: string;
  sinceMs?: number;
  untilMs?: number;
  projectId?: string;
  states?: string[];
  query?: string;
  hasTimeFilter: boolean;
  hasNonDefaultFilter: boolean;
}

export interface ConversationFilterCandidate {
  id: string;
  title?: string | undefined;
  summary?: string | undefined;
  projectId?: string | null | undefined;
  archived?: boolean | undefined;
  state?: string | undefined;
  waitingForApproval?: boolean | undefined;
  backgroundTaskCount?: number | undefined;
  updatedAt?: string | undefined;
  createdAt?: string | undefined;
}

export interface ConversationSummaryCounts {
  totalMatched: number;
  runningCount: number;
  idleCount: number;
  waitingForApprovalCount: number;
  failedCount: number;
  archivedCount: number;
  backgroundTaskThreadsCount: number;
}

export interface ConversationFilterResult<T> {
  items: T[];
  totalBeforeFilter: number;
  totalAfterArchiveFilter: number;
  totalMatched: number;
  timestampCoverage: 'full' | 'partial' | 'unavailable';
  missingTimestampCount: number;
  summary: ConversationSummaryCounts;
  appliedFilters: {
    archived: ArchivedFilterMode;
    timeField?: TimeFilterField;
    within?: string;
    since?: string;
    until?: string;
    projectId?: string;
    state?: string[];
    query?: string;
  };
}

const DURATION_UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

const VALID_ARCHIVED_MODES = new Set<ArchivedFilterMode>(['active', 'archived', 'all']);
const VALID_TIME_FIELDS = new Set<TimeFilterField>(['updated', 'created']);
const VALID_STATE_FILTERS = new Set([
  'active',
  'running',
  'idle',
  'cancelling',
  'waiting-for-approval',
  'approval',
  'failed',
  'paused',
  'interrupted',
  'cancelled',
  'unknown',
]);

function invalidArgument(message: string): Error {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
}

export function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        const ms = num < 1e11 ? num * 1000 : num;
        const d = new Date(ms);
        return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
      }
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return undefined;
}

export function parseRelativeDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(m|h|d|w)$/.exec(trimmed);
  if (!match) {
    throw invalidArgument(
      `Invalid --within duration "${raw}": expected positive duration like 30m, 24h, 3d, 7d, 1w`,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2]!;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw invalidArgument(`Invalid --within duration "${raw}": amount must be positive`);
  }
  const ms = Math.round(amount * DURATION_UNIT_MS[unit]!);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw invalidArgument(`Invalid --within duration "${raw}"`);
  }
  return ms;
}

export function parseFilterTimestampMs(raw: string, bound: 'since' | 'until'): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidArgument(`--${bound} cannot be empty`);
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d =
      bound === 'since'
        ? new Date(year, month - 1, day, 0, 0, 0, 0)
        : new Date(year, month - 1, day, 23, 59, 59, 999);
    if (
      !Number.isFinite(d.getTime()) ||
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day
    ) {
      throw invalidArgument(`Invalid --${bound} calendar date "${raw}"`);
    }
    return d.getTime();
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw invalidArgument(
      `Invalid --${bound} timestamp "${raw}": expected ISO-8601 timestamp or YYYY-MM-DD`,
    );
  }
  return parsed;
}

export function canonicalizeConversationState(
  rawState: string | undefined,
  waitingForApproval?: boolean,
): string {
  if (waitingForApproval === true) return 'waiting-for-approval';
  const normalized = (rawState ?? '').trim().toLowerCase();
  if (!normalized) return 'unknown';
  if (
    normalized === 'running' ||
    normalized === 'run_state_running' ||
    normalized === 'starting' ||
    normalized === 'pending' ||
    normalized === 'queued' ||
    normalized === 'inprogress' ||
    normalized === 'in_progress'
  ) {
    return 'running';
  }
  if (normalized === 'idle' || normalized === 'run_state_idle' || normalized === 'completed') {
    return 'idle';
  }
  if (normalized === 'cancelling' || normalized === 'run_state_cancelling') {
    return 'cancelling';
  }
  if (
    normalized === 'waiting-for-approval' ||
    normalized === 'waiting_for_approval' ||
    normalized === 'approval'
  ) {
    return 'waiting-for-approval';
  }
  if (normalized === 'failed' || normalized === 'error') {
    return 'failed';
  }
  if (normalized === 'paused' || normalized === 'interrupted' || normalized === 'cancelled') {
    return normalized;
  }
  return 'unknown';
}

export function normalizeConversationFilters(
  options: ConversationListFilterOptions = {},
): NormalizedConversationFilters {
  const archivedRaw = (options.archived ?? 'active').trim().toLowerCase() as ArchivedFilterMode;
  if (!VALID_ARCHIVED_MODES.has(archivedRaw)) {
    throw invalidArgument(
      `Invalid --archived value "${options.archived}": expected active, archived, or all`,
    );
  }

  const timeFieldRaw = (options.timeField ?? 'updated').trim().toLowerCase() as TimeFilterField;
  if (!VALID_TIME_FIELDS.has(timeFieldRaw)) {
    throw invalidArgument(
      `Invalid --time-field value "${options.timeField}": expected updated or created`,
    );
  }

  if (options.within !== undefined && options.since !== undefined) {
    throw invalidArgument('Specify either --within or --since, not both');
  }

  const nowMs = options.nowMs ?? Date.now();
  let sinceMs: number | undefined;
  let untilMs: number | undefined;
  let withinNormalized: string | undefined;

  if (options.within !== undefined) {
    const durationMs = parseRelativeDurationMs(options.within);
    withinNormalized = options.within.trim().toLowerCase();
    sinceMs = nowMs - durationMs;
  }
  if (options.since !== undefined) {
    sinceMs = parseFilterTimestampMs(options.since, 'since');
  }
  if (options.until !== undefined) {
    untilMs = parseFilterTimestampMs(options.until, 'until');
  }
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    throw invalidArgument('--since / --within start time must be earlier than or equal to --until');
  }

  const projectId = options.projectId?.trim() || undefined;
  const query = options.query?.trim() || undefined;

  let states: string[] | undefined;
  if (options.state !== undefined) {
    const parts = options.state
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length === 0) {
      throw invalidArgument('--state cannot be empty');
    }
    const normalizedStates: string[] = [];
    for (const part of parts) {
      if (part === 'active') {
        normalizedStates.push('active');
      } else if (part === 'approval') {
        normalizedStates.push('waiting-for-approval');
      } else if (VALID_STATE_FILTERS.has(part)) {
        normalizedStates.push(part);
      } else if (part.startsWith('run_state_')) {
        normalizedStates.push(canonicalizeConversationState(part));
      } else {
        throw invalidArgument(
          `Invalid --state value "${part}": expected active, running, idle, cancelling, waiting-for-approval, failed, paused, interrupted, cancelled, or unknown`,
        );
      }
    }
    states = [...new Set(normalizedStates)];
  }

  const hasTimeFilter = sinceMs !== undefined || untilMs !== undefined;
  const hasNonDefaultFilter =
    archivedRaw !== 'active' ||
    hasTimeFilter ||
    projectId !== undefined ||
    states !== undefined ||
    query !== undefined;

  return {
    archived: archivedRaw,
    timeField: timeFieldRaw,
    ...(withinNormalized ? { within: withinNormalized } : {}),
    ...(sinceMs !== undefined ? { since: new Date(sinceMs).toISOString(), sinceMs } : {}),
    ...(untilMs !== undefined ? { until: new Date(untilMs).toISOString(), untilMs } : {}),
    ...(projectId ? { projectId } : {}),
    ...(states ? { states } : {}),
    ...(query ? { query } : {}),
    hasTimeFilter,
    hasNonDefaultFilter,
  };
}

function matchesProjectFilter(
  candidateProjectId: string | null | undefined,
  filterProjectId: string,
): boolean {
  const lowered = filterProjectId.toLowerCase();
  if (lowered === 'none' || lowered === 'unassigned' || lowered === 'outside-of-project') {
    return !candidateProjectId || candidateProjectId === 'outside-of-project';
  }
  return candidateProjectId === filterProjectId;
}

function matchesStateFilter(
  candidate: ConversationFilterCandidate,
  states: readonly string[],
): boolean {
  const canonical = canonicalizeConversationState(candidate.state, candidate.waitingForApproval);
  for (const wanted of states) {
    if (wanted === 'active') {
      if (
        canonical === 'running' ||
        canonical === 'cancelling' ||
        canonical === 'waiting-for-approval' ||
        (candidate.backgroundTaskCount ?? 0) > 0
      ) {
        return true;
      }
    } else if (wanted === canonical) {
      return true;
    } else if (
      wanted === 'running' &&
      candidate.waitingForApproval === true &&
      canonicalizeConversationState(candidate.state, false) === 'running'
    ) {
      return true;
    }
  }
  return false;
}

export function filterConversations<T>(
  items: readonly T[],
  extract: (item: T) => ConversationFilterCandidate,
  filters: NormalizedConversationFilters,
): ConversationFilterResult<T> {
  const totalBeforeFilter = items.length;

  const afterArchive: Array<{ item: T; candidate: ConversationFilterCandidate }> = [];
  for (const item of items) {
    const candidate = extract(item);
    const isArchived = candidate.archived === true;
    if (filters.archived === 'active' && isArchived) continue;
    if (filters.archived === 'archived' && !isArchived) continue;
    afterArchive.push({ item, candidate });
  }
  const totalAfterArchiveFilter = afterArchive.length;

  const queryLower = filters.query?.toLowerCase();
  const afterMetadata = afterArchive.filter(({ candidate }) => {
    if (filters.projectId && !matchesProjectFilter(candidate.projectId, filters.projectId)) {
      return false;
    }
    if (filters.states && !matchesStateFilter(candidate, filters.states)) {
      return false;
    }
    if (queryLower) {
      const hay =
        `${candidate.title ?? ''}\n${candidate.summary ?? ''}\n${candidate.id}`.toLowerCase();
      if (!hay.includes(queryLower)) return false;
    }
    return true;
  });

  let withTimestampCount = 0;
  let missingTimestampCount = 0;
  const matched: Array<{ item: T; candidate: ConversationFilterCandidate }> = [];

  for (const entry of afterMetadata) {
    const rawTs =
      filters.timeField === 'created'
        ? entry.candidate.createdAt
        : (entry.candidate.updatedAt ?? entry.candidate.createdAt);
    const parsedMs = rawTs ? Date.parse(rawTs) : Number.NaN;
    const hasTs = Number.isFinite(parsedMs);
    if (hasTs) withTimestampCount += 1;
    else missingTimestampCount += 1;

    if (filters.hasTimeFilter) {
      if (!hasTs) continue;
      if (filters.sinceMs !== undefined && parsedMs < filters.sinceMs) continue;
      if (filters.untilMs !== undefined && parsedMs > filters.untilMs) continue;
    }
    matched.push(entry);
  }

  const timestampCoverage: 'full' | 'partial' | 'unavailable' =
    afterMetadata.length === 0 || missingTimestampCount === 0
      ? 'full'
      : withTimestampCount === 0
        ? 'unavailable'
        : 'partial';

  const summary: ConversationSummaryCounts = {
    totalMatched: matched.length,
    runningCount: 0,
    idleCount: 0,
    waitingForApprovalCount: 0,
    failedCount: 0,
    archivedCount: 0,
    backgroundTaskThreadsCount: 0,
  };
  for (const { candidate } of matched) {
    if (candidate.archived === true) summary.archivedCount += 1;
    if ((candidate.backgroundTaskCount ?? 0) > 0) summary.backgroundTaskThreadsCount += 1;
    const st = canonicalizeConversationState(candidate.state, candidate.waitingForApproval);
    if (st === 'waiting-for-approval') summary.waitingForApprovalCount += 1;
    else if (st === 'running' || st === 'cancelling') summary.runningCount += 1;
    else if (st === 'idle') summary.idleCount += 1;
    else if (st === 'failed') summary.failedCount += 1;
  }

  return {
    items: matched.map((m) => m.item),
    totalBeforeFilter,
    totalAfterArchiveFilter,
    totalMatched: matched.length,
    timestampCoverage,
    missingTimestampCount,
    summary,
    appliedFilters: {
      archived: filters.archived,
      ...(filters.hasTimeFilter ? { timeField: filters.timeField } : {}),
      ...(filters.within ? { within: filters.within } : {}),
      ...(filters.since ? { since: filters.since } : {}),
      ...(filters.until ? { until: filters.until } : {}),
      ...(filters.projectId ? { projectId: filters.projectId } : {}),
      ...(filters.states ? { state: filters.states } : {}),
      ...(filters.query ? { query: filters.query } : {}),
    },
  };
}

export function fitItemsWithinByteBudget<T>(
  items: readonly T[],
  buildPayload: (pageItems: T[], budgetCapped: boolean) => Record<string, unknown>,
  maxBytes = 15_800,
): { pageItems: T[]; budgetCapped: boolean; payload: Record<string, unknown> } {
  const fullPayload = buildPayload([...items], false);
  if (Buffer.byteLength(JSON.stringify(fullPayload), 'utf8') <= maxBytes) {
    return { pageItems: [...items], budgetCapped: false, payload: fullPayload };
  }
  const fitted: T[] = [];
  for (const item of items) {
    const tentative = [...fitted, item];
    const probe = buildPayload(tentative, true);
    if (fitted.length > 0 && Buffer.byteLength(JSON.stringify(probe), 'utf8') > maxBytes) {
      break;
    }
    fitted.push(item);
  }
  const capped = fitted.length < items.length;
  return {
    pageItems: fitted,
    budgetCapped: capped,
    payload: buildPayload(fitted, capped),
  };
}
