export type ArchivedFilterMode = 'active' | 'archived' | 'all';
export type PinnedFilterMode = 'all' | 'pinned' | 'unpinned';
export type TimeFilterField = 'updated' | 'created';
export type ConversationSortMode = 'source' | 'updated' | 'created';

export interface ConversationListFilterOptions {
  archived?: ArchivedFilterMode | string | undefined;
  pinned?: PinnedFilterMode | string | undefined;
  within?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  timeField?: TimeFilterField | string | undefined;
  sort?: ConversationSortMode | string | undefined;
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
  pinned: PinnedFilterMode;
  timeField: TimeFilterField;
  sort: ConversationSortMode;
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
  pinned?: boolean | undefined;
  state?: string | undefined;
  waitingForApproval?: boolean | undefined;
  pendingAsyncQuestionCount?: number | undefined;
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
  pinnedCount: number;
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
    pinned?: PinnedFilterMode;
    sort?: ConversationSortMode;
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
const VALID_PINNED_MODES = new Set<PinnedFilterMode>(['all', 'pinned', 'unpinned']);
const VALID_TIME_FIELDS = new Set<TimeFilterField>(['updated', 'created']);
const VALID_SORT_MODES = new Set<ConversationSortMode>(['source', 'updated', 'created']);
const VALID_STATE_FILTERS = new Set([
  'active',
  'running',
  'idle',
  'cancelling',
  'waiting-for-approval',
  'approval',
  'pending',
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

  const pinnedInput = (options.pinned ?? 'all').trim().toLowerCase();
  const pinnedRaw = (
    pinnedInput === 'true' ? 'pinned' : pinnedInput === 'false' ? 'unpinned' : pinnedInput
  ) as PinnedFilterMode;
  if (!VALID_PINNED_MODES.has(pinnedRaw)) {
    throw invalidArgument(
      `Invalid --pinned value "${options.pinned}": expected all, pinned, or unpinned`,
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
          `Invalid --state value "${part}": expected active, pending, running, idle, cancelling, waiting-for-approval, failed, paused, interrupted, cancelled, or unknown`,
        );
      }
    }
    states = [...new Set(normalizedStates)];
  }

  const hasTimeFilter = sinceMs !== undefined || untilMs !== undefined;
  let sortMode: ConversationSortMode;
  if (options.sort !== undefined) {
    const sortRaw = options.sort.trim().toLowerCase() as ConversationSortMode;
    if (!VALID_SORT_MODES.has(sortRaw)) {
      throw invalidArgument(
        `Invalid --sort value "${options.sort}": expected source, updated, or created`,
      );
    }
    sortMode = sortRaw;
  } else {
    sortMode = hasTimeFilter ? timeFieldRaw : 'source';
  }

  const hasNonDefaultFilter =
    archivedRaw !== 'active' ||
    pinnedRaw !== 'all' ||
    sortMode !== 'source' ||
    hasTimeFilter ||
    projectId !== undefined ||
    states !== undefined ||
    query !== undefined;

  return {
    archived: archivedRaw,
    pinned: pinnedRaw,
    timeField: timeFieldRaw,
    sort: sortMode,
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
    if (wanted === 'pending') {
      if (canonical === 'waiting-for-approval' || (candidate.pendingAsyncQuestionCount ?? 0) > 0)
        return true;
    } else if (wanted === 'active') {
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
    if (filters.pinned === 'pinned' && candidate.pinned !== true) {
      return false;
    }
    if (filters.pinned === 'unpinned' && candidate.pinned === true) {
      return false;
    }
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

  if (filters.sort !== 'source' && matched.length > 1) {
    const getSortMs = (candidate: ConversationFilterCandidate): number => {
      const rawTs =
        filters.sort === 'created'
          ? candidate.createdAt
          : (candidate.updatedAt ?? candidate.createdAt);
      const parsed = rawTs ? Date.parse(rawTs) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
    };
    matched.sort((a, b) => getSortMs(b.candidate) - getSortMs(a.candidate));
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
    pinnedCount: 0,
    backgroundTaskThreadsCount: 0,
  };
  for (const { candidate } of matched) {
    if (candidate.archived === true) summary.archivedCount += 1;
    if (candidate.pinned === true) summary.pinnedCount += 1;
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
      ...(filters.pinned !== 'all' ? { pinned: filters.pinned } : {}),
      ...(filters.sort !== 'source' ? { sort: filters.sort } : {}),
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

const ATTENTION_SIGNAL_RULES: ReadonlyArray<{ signal: string; pattern: RegExp }> = [
  {
    signal: 'notify_decision',
    pattern: /<decision>\s*NOTIFY\s*<\/decision>|inbox[-_ ]?item/i,
  },
  {
    signal: 'hold_or_blocked',
    pattern: /\b(?:hold|blocked|stalled|on hold)\b|受阻|阻塞|卡点|暂停发布|未发版|挂起/i,
  },
  {
    signal: 'auth_or_quota',
    pattern:
      /\b(?:401|403|unauthorized|quota|rate[- ]?limit)\b|额度为\s*0|免费额度|配额不足|配额耗尽|认证失败|授权失败|续签失败|续签受阻|即将到期|已到期|token.{0,12}(?:失效|过期)/i,
  },
  {
    signal: 'needs_user_action',
    pattern:
      /请拍板|人工干预|需人工|需要你|请登录|请确认|手动领取|manual\s+(?:action|login|intervention)/i,
  },
  {
    signal: 'error_or_failed',
    pattern: /\b(?:failed|exception|fatal|timeout|timed out)\b|执行失败|失败|报错|异常|超时/i,
  },
];

const BENIGN_NEGATION_PATTERN =
  /\b(?:0\s*(?:failed|errors?|exceptions?)|fail(?:ed)?\s*[:=]?\s*0|errors?\s*[:=]?\s*0|no\s+(?:errors?|failures?))\b|无异常|未失败|无失败|0\s*失败|0\s*异常|0\s*报错/gi;

export function detectConversationAttentionSignals(text: string): string[] {
  if (!text || !text.trim()) return [];
  const signals: string[] = [];
  const sanitizedForError = text.replace(BENIGN_NEGATION_PATTERN, ' ');
  for (const rule of ATTENTION_SIGNAL_RULES) {
    const target = rule.signal === 'error_or_failed' ? sanitizedForError : text;
    if (rule.pattern.test(target)) {
      signals.push(rule.signal);
    }
  }
  return signals;
}
