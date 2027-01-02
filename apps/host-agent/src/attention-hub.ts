import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalHubEventIdentity,
  EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
  EVENT_SUBSCRIPTION_MAX_WAIT_MS,
  isStatefulHubEventType,
  type AttentionEventsPollResult,
  type AttentionItemRecord,
  type AttentionSnapshotResult,
  type HubEventAgent,
  type HubEventCategory,
  type HubEventPayload,
  type HubEventPhase,
  type HubEventQuestionItem,
  type HubEventRecord,
  type HubEventSource,
  type HubEventType,
  type StatefulHubEventType,
} from '@codex-manage/protocol';
import {
  makePrivateDirectorySync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  RuntimeError,
} from '@codex-manage/codex-adapter';

const RING_BUFFER_SIZE = 512;
const MAX_WAITERS = 32;
const MAX_DETAIL_CHARS = 512;
const MAX_TITLE_CHARS = 160;
const MAX_SUMMARY_CHARS = 300;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bah(?:p|t|grant)_[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
  /((?:--?(?:token|password|passwd|secret|api[-_]?key|auth[-_]?token)|[A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|PRIVATE_KEY|TOKEN))\s*[=:]\s*)(['"]?)([^\s'"`]+)\2/gi,
];

function stripControlAndBidiChars(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const isCtrl =
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    const isBidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    out += isCtrl || isBidi ? ' ' : input[i]!;
  }
  return out;
}

export function sanitizeAndRedactText(
  raw: string | undefined,
  maxChars: number,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = stripControlAndBidiChars(raw).trim();
  if (!cleaned) return undefined;
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, (...args: unknown[]) => {
      const full = String(args[0] ?? '');
      // Preserve key prefix for URL userinfo and env/flag assignments
      if (full.includes('://') && typeof args[1] === 'string' && typeof args[3] === 'string') {
        return `${args[1]}[REDACTED]${args[3]}`;
      }
      if (
        typeof args[1] === 'string' &&
        typeof args[2] === 'string' &&
        typeof args[3] === 'string'
      ) {
        return `${args[1]}${args[2]}[REDACTED]${args[2]}`;
      }
      return '[REDACTED]';
    });
  }
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function redactAttentionPayload(payload: HubEventPayload): HubEventPayload {
  const rawQuestions = payload.questions ?? [];
  const hasSecretQuestion =
    payload.containsSecret === true || rawQuestions.some((q) => q.isSecret === true);
  const questions: HubEventQuestionItem[] | undefined =
    rawQuestions.length > 0
      ? rawQuestions.slice(0, 16).map((q) => {
          const isSec = q.isSecret === true;
          return {
            id: q.id,
            question: sanitizeAndRedactText(q.question, 240) ?? '需要输入信息',
            options: isSec
              ? []
              : q.options.slice(0, 16).map((o) => {
                  const desc = o.description
                    ? sanitizeAndRedactText(o.description, 160)
                    : undefined;
                  return {
                    label: sanitizeAndRedactText(o.label, 120) ?? '',
                    ...(desc ? { description: desc } : {}),
                  };
                }),
            ...(q.multiple !== undefined ? { multiple: q.multiple } : {}),
            ...(q.custom !== undefined ? { custom: q.custom } : {}),
            ...(isSec ? { isSecret: true } : {}),
          };
        })
      : undefined;

  const summary = hasSecretQuestion
    ? '包含敏感输入项，请勿在聊天中传递凭据，须由用户在原会话填写'
    : sanitizeAndRedactText(payload.summary, MAX_SUMMARY_CHARS);
  const title = sanitizeAndRedactText(payload.title, MAX_TITLE_CHARS);
  const detail = hasSecretQuestion
    ? '[敏感内容已隐藏，请于原会话核对]'
    : sanitizeAndRedactText(payload.detail, MAX_DETAIL_CHARS);

  return {
    ...(summary ? { summary } : {}),
    ...(title ? { title } : {}),
    ...(detail ? { detail } : {}),
    ...(payload.decisions?.length ? { decisions: payload.decisions.slice(0, 16) } : {}),
    ...(payload.decisionLabels ? { decisionLabels: payload.decisionLabels } : {}),
    ...(payload.asyncQuestion ? { asyncQuestion: true } : {}),
    ...(questions ? { questions } : {}),
    ...(hasSecretQuestion ? { containsSecret: true } : {}),
    ...(payload.errorCode ? { errorCode: payload.errorCode.slice(0, 64) } : {}),
  };
}

export function computeHubEventKey(
  source: Pick<
    HubEventSource,
    'hostId' | 'agent' | 'threadId' | 'turnId' | 'requestId' | 'planId' | 'operationId'
  >,
  type: string,
): string {
  return createHash('sha256').update(canonicalHubEventIdentity(source, type)).digest('hex');
}

interface PersistedActiveItemMeta {
  openedAt: string;
  instanceId: string;
  transitionSeq: number;
}

interface PersistedActiveTimestamps {
  version: 1;
  timestamps?: Record<string, string>;
  items?: Record<string, PersistedActiveItemMeta>;
  transitionCounters?: Record<string, number>;
}

interface PendingWaiter {
  after: number;
  allowedAgents: ReadonlySet<HubEventAgent> | null;
  resolve: (result: AttentionEventsPollResult) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

export interface AttentionEventHubOptions {
  directory: string;
  hostId: string;
  hostName: string;
  now?: () => Date;
  refreshSourcesOnce?: () => Promise<void>;
}

export interface ReconcileAttentionItemInput {
  type: StatefulHubEventType;
  source: Omit<HubEventSource, 'hostId' | 'hostName'>;
  payload: HubEventPayload;
}

function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  if (process.platform === 'win32') {
    protectWindowsStateFile(tmp);
  }
  renameSync(tmp, filePath);
}

/**
 * Host-local real-time Attention Registry and Long-Poll Event Bus.
 * Tracks active stateful attention items (approval/question/plan/uncertain/paused)
 * and emits canonical HubEventRecord transitions to in-process subscribers and remote long-pollers.
 */
export class AttentionEventHub {
  readonly hostId: string;
  readonly hostName: string;
  readonly epoch: string;
  private readonly nowFn: () => Date;
  private readonly timestampsFile: string;
  private seq = 0;
  private readonly activeMap = new Map<string, AttentionItemRecord>();
  private readonly firstObservedAt = new Map<string, string>();
  private readonly activeInstanceIds = new Map<string, string>();
  /** Restored + active persisted metadata kept intact across cold/empty restarts until authoritatively resolved. */
  private readonly persistedItems = new Map<string, PersistedActiveItemMeta>();
  private readonly transitionCounters = new Map<string, number>();
  private readonly ring: HubEventRecord[] = [];
  private readonly waiters = new Set<PendingWaiter>();
  private readonly listeners = new Set<(event: HubEventRecord) => void>();
  private readonly agentStates: Partial<
    Record<HubEventAgent, 'live' | 'initializing' | 'unavailable'>
  > = {};
  private refreshPromise: Promise<void> | null = null;
  private lastRefreshAt = 0;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly options: AttentionEventHubOptions) {
    this.hostId = options.hostId;
    this.hostName = options.hostName;
    this.epoch = randomUUID();
    this.nowFn = options.now ?? (() => new Date());
    makePrivateDirectorySync(options.directory);
    if (process.platform === 'win32') {
      protectWindowsStateDirectory(options.directory);
    }
    this.timestampsFile = join(options.directory, 'attention-active-v1.json');
    this.loadPersistedTimestamps();
  }

  private loadPersistedTimestamps(): void {
    if (!existsSync(this.timestampsFile)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.timestampsFile, 'utf8'),
      ) as PersistedActiveTimestamps;
      if (parsed?.version !== 1) return;
      if (parsed.timestamps && typeof parsed.timestamps === 'object') {
        for (const [k, v] of Object.entries(parsed.timestamps)) {
          if (typeof v === 'string' && Number.isFinite(Date.parse(v))) {
            this.firstObservedAt.set(k, v);
          }
        }
      }
      if (parsed.items && typeof parsed.items === 'object') {
        for (const [k, meta] of Object.entries(parsed.items)) {
          if (!meta || typeof meta !== 'object') continue;
          if (typeof meta.openedAt === 'string' && Number.isFinite(Date.parse(meta.openedAt))) {
            this.firstObservedAt.set(k, meta.openedAt);
          }
          if (typeof meta.instanceId === 'string' && meta.instanceId.trim()) {
            this.activeInstanceIds.set(k, meta.instanceId.trim());
          }
          if (
            typeof meta.transitionSeq === 'number' &&
            Number.isSafeInteger(meta.transitionSeq) &&
            meta.transitionSeq > 0
          ) {
            this.transitionCounters.set(
              k,
              Math.max(this.transitionCounters.get(k) ?? 0, meta.transitionSeq),
            );
          }
          if (
            typeof meta.openedAt === 'string' &&
            typeof meta.instanceId === 'string' &&
            meta.instanceId.trim()
          ) {
            this.persistedItems.set(k, {
              openedAt: meta.openedAt,
              instanceId: meta.instanceId.trim(),
              transitionSeq:
                typeof meta.transitionSeq === 'number' && meta.transitionSeq > 0
                  ? meta.transitionSeq
                  : 1,
            });
          }
        }
      }
      if (parsed.transitionCounters && typeof parsed.transitionCounters === 'object') {
        for (const [k, n] of Object.entries(parsed.transitionCounters)) {
          if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
            this.transitionCounters.set(k, Math.max(this.transitionCounters.get(k) ?? 0, n));
          }
        }
      }
    } catch {
      /* Ignore corrupt persisted timestamp hint; active state rebuilds from live sources. */
    }
  }

  private schedulePersistTimestamps(): void {
    if (this.closed || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushTimestampsNow();
    }, 1_000);
    this.persistTimer.unref?.();
  }

  private flushTimestampsNow(): void {
    try {
      const timestamps: Record<string, string> = {};
      const items: Record<string, PersistedActiveItemMeta> = {};
      // Preserve un-observed restored entries so an empty/unavailable cold restart NEVER wipes
      // persisted instanceIds before the owning agent authoritatively reconciles them.
      for (const [k, meta] of this.persistedItems.entries()) {
        timestamps[k] = meta.openedAt;
        items[k] = meta;
      }
      for (const [k, item] of this.activeMap.entries()) {
        const meta: PersistedActiveItemMeta = {
          openedAt: item.openedAt,
          instanceId: item.instanceId ?? this.activeInstanceIds.get(k) ?? randomUUID(),
          transitionSeq: item.transitionSeq,
        };
        this.persistedItems.set(k, meta);
        timestamps[k] = meta.openedAt;
        items[k] = meta;
      }
      // Keep bounded monotonic transition counters across source restarts so update/re-open
      // transitionSeq never wraps back to 1.
      const countersEntries = [...this.transitionCounters.entries()].slice(-1000);
      const transitionCounters: Record<string, number> = {};
      for (const [k, v] of countersEntries) {
        transitionCounters[k] = v;
      }
      writePrivateJsonAtomic(this.timestampsFile, {
        version: 1,
        timestamps,
        items,
        transitionCounters,
      } satisfies PersistedActiveTimestamps);
    } catch {
      /* Best-effort timestamp persistence */
    }
  }

  setAgentState(agent: HubEventAgent, state: 'live' | 'initializing' | 'unavailable'): void {
    this.agentStates[agent] = state;
  }

  /** True only when external remote long-pollers are actively waiting on this hub. */
  hasWaiters(): boolean {
    return this.waiters.size > 0;
  }

  hasConsumers(): boolean {
    return this.waiters.size > 0 || this.listeners.size > 0;
  }

  onEvent(listener: (event: HubEventRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get currentSeq(): number {
    return this.seq;
  }

  async ensureFreshSnapshot(): Promise<void> {
    if (!this.options.refreshSourcesOnce) return;
    if (Date.now() - this.lastRefreshAt < 1_000) return;
    if (!this.refreshPromise) {
      this.refreshPromise = this.options
        .refreshSourcesOnce()
        .catch(() => {})
        .finally(() => {
          this.lastRefreshAt = Date.now();
          this.refreshPromise = null;
        });
    }
    await this.refreshPromise;
  }

  private normalizeSource(raw: Omit<HubEventSource, 'hostId' | 'hostName'>): HubEventSource {
    const cleanProjectName = raw.projectName
      ? sanitizeAndRedactText(raw.projectName, 120)
      : undefined;
    return {
      hostId: this.hostId,
      hostName: sanitizeAndRedactText(this.hostName, 120) ?? this.hostId,
      agent: raw.agent,
      projectId: raw.projectId ?? null,
      ...(cleanProjectName ? { projectName: cleanProjectName } : {}),
      threadId: raw.threadId,
      threadTitle: sanitizeAndRedactText(raw.threadTitle, MAX_TITLE_CHARS) ?? raw.threadId,
      ...(raw.turnId ? { turnId: raw.turnId } : {}),
      ...(raw.requestId ? { requestId: raw.requestId } : {}),
      ...(raw.planId ? { planId: raw.planId } : {}),
      ...(raw.operationId ? { operationId: raw.operationId } : {}),
      ...(raw.triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
    };
  }

  private emitRecord(params: {
    eventKey: string;
    instanceId?: string;
    transitionSeq: number;
    category: HubEventCategory;
    type: HubEventType;
    phase: HubEventPhase;
    source: HubEventSource;
    payload: HubEventPayload;
    occurredAt?: string;
  }): HubEventRecord {
    const record: HubEventRecord = {
      version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
      eventKey: params.eventKey,
      ...(params.instanceId ? { instanceId: params.instanceId } : {}),
      seq: ++this.seq,
      epoch: this.epoch,
      transitionSeq: params.transitionSeq,
      category: params.category,
      type: params.type,
      phase: params.phase,
      occurredAt: params.occurredAt ?? this.nowFn().toISOString(),
      source: params.source,
      payload: params.payload,
    };
    this.ring.push(record);
    if (this.ring.length > RING_BUFFER_SIZE) {
      this.ring.splice(0, this.ring.length - RING_BUFFER_SIZE);
    }
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        /* Listener failure must never disrupt event hub */
      }
    }
    this.wakeWaiters(record);
    return record;
  }

  private wakeWaiters(latestEvent: HubEventRecord): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.allowedAgents && !waiter.allowedAgents.has(latestEvent.source.agent)) {
        continue;
      }
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      const events = this.ring.filter(
        (ev) =>
          ev.seq > waiter.after &&
          (!waiter.allowedAgents || waiter.allowedAgents.has(ev.source.agent)),
      );
      waiter.resolve({
        version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
        hostId: this.hostId,
        hostName: this.hostName,
        epoch: this.epoch,
        seq: this.seq,
        resyncRequired: false,
        events,
      });
    }
  }

  /**
   * Reconcile the authoritative active set for one thread of one agent.
   * When `authoritative === false` (e.g. IPC offline or snapshot stale > 15s), freezes existing
   * active items without emitting false `resolved` transitions.
   */
  reconcileThread(
    agent: HubEventAgent,
    threadId: string,
    items: readonly ReconcileAttentionItemInput[],
    authoritative: boolean,
  ): void {
    if (!threadId || !authoritative) return;
    const nowIso = this.nowFn().toISOString();
    const seenKeys = new Set<string>();
    let mapChanged = false;

    for (const input of items) {
      if (!isStatefulHubEventType(input.type)) continue;
      const source = this.normalizeSource({ ...input.source, agent, threadId });
      const payload = redactAttentionPayload(input.payload);
      const eventKey = computeHubEventKey(source, input.type);
      seenKeys.add(eventKey);

      const existing = this.activeMap.get(eventKey);
      if (!existing) {
        const openedAt = this.firstObservedAt.get(eventKey) ?? nowIso;
        this.firstObservedAt.set(eventKey, openedAt);
        const restoredInstanceId = this.activeInstanceIds.get(eventKey);
        const instanceId = restoredInstanceId ?? randomUUID();
        this.activeInstanceIds.set(eventKey, instanceId);
        const prevCounter = this.transitionCounters.get(eventKey) ?? 0;
        const transitionSeq = restoredInstanceId && prevCounter > 0 ? prevCounter : prevCounter + 1;
        this.transitionCounters.set(eventKey, transitionSeq);
        const item: AttentionItemRecord = {
          eventKey,
          instanceId,
          type: input.type,
          openedAt,
          updatedAt: nowIso,
          transitionSeq,
          source,
          payload,
        };
        this.activeMap.set(eventKey, item);
        this.persistedItems.set(eventKey, { openedAt, instanceId, transitionSeq });
        mapChanged = true;
        // Persist instanceId synchronously BEFORE emitting so debounceMs=0 or immediate crash
        // NEVER loses the newly allocated instance identity.
        this.flushTimestampsNow();
        this.emitRecord({
          eventKey,
          instanceId,
          transitionSeq,
          category: 'attention',
          type: input.type,
          phase: 'opened',
          source,
          payload,
          occurredAt: nowIso,
        });
      } else {
        const prevSig = JSON.stringify([existing.source.threadTitle, existing.payload]);
        const nextSig = JSON.stringify([source.threadTitle, payload]);
        if (prevSig !== nextSig) {
          const transitionSeq =
            (this.transitionCounters.get(eventKey) ?? existing.transitionSeq) + 1;
          this.transitionCounters.set(eventKey, transitionSeq);
          const instanceId =
            existing.instanceId ?? this.activeInstanceIds.get(eventKey) ?? randomUUID();
          this.activeInstanceIds.set(eventKey, instanceId);
          const updated: AttentionItemRecord = {
            ...existing,
            instanceId,
            updatedAt: nowIso,
            transitionSeq,
            source,
            payload,
          };
          this.activeMap.set(eventKey, updated);
          this.persistedItems.set(eventKey, {
            openedAt: updated.openedAt,
            instanceId,
            transitionSeq,
          });
          mapChanged = true;
          this.emitRecord({
            eventKey,
            instanceId,
            transitionSeq,
            category: 'attention',
            type: input.type,
            phase: 'updated',
            source,
            payload,
            occurredAt: nowIso,
          });
        }
      }
    }

    for (const [key, existing] of [...this.activeMap.entries()]) {
      if (existing.source.agent !== agent || existing.source.threadId !== threadId) continue;
      if (seenKeys.has(key)) continue;
      this.activeMap.delete(key);
      this.firstObservedAt.delete(key);
      this.activeInstanceIds.delete(key);
      this.persistedItems.delete(key);
      mapChanged = true;
      const transitionSeq = (this.transitionCounters.get(key) ?? existing.transitionSeq) + 1;
      this.transitionCounters.set(key, transitionSeq);
      this.emitRecord({
        eventKey: key,
        ...(existing.instanceId ? { instanceId: existing.instanceId } : {}),
        transitionSeq,
        category: 'attention',
        type: existing.type,
        phase: 'resolved',
        source: existing.source,
        payload: existing.payload,
        occurredAt: nowIso,
      });
    }

    // Also clear any restored-but-never-reopened persisted item for this authoritatively reconciled thread
    const threadPrefix = JSON.stringify([this.hostId, agent, threadId]);
    const threadPrefixNeedle = threadPrefix.slice(0, -1); // `[hostId,agent,threadId`
    for (const persistedKey of [...this.persistedItems.keys()]) {
      if (seenKeys.has(persistedKey) || this.activeMap.has(persistedKey)) continue;
      // Only remove if authoritative empty reconcile proved this thread has no active items
      if (items.length === 0 && persistedKey.startsWith(threadPrefixNeedle)) {
        this.persistedItems.delete(persistedKey);
        this.activeInstanceIds.delete(persistedKey);
        this.firstObservedAt.delete(persistedKey);
        mapChanged = true;
      }
    }

    if (mapChanged) {
      this.schedulePersistTimestamps();
    }
  }

  /**
   * Reconcile an entire agent's active items when full authoritative thread coverage is available.
   * Threads listed in `staleThreadIds` are frozen and never falsely resolved.
   */
  reconcileAgentSnapshot(
    agent: HubEventAgent,
    items: readonly ReconcileAttentionItemInput[],
    options: { authoritative: boolean; staleThreadIds?: ReadonlySet<string> },
  ): void {
    if (!options.authoritative) return;
    const byThread = new Map<string, ReconcileAttentionItemInput[]>();
    for (const item of items) {
      if (!item.source.threadId) continue;
      const list = byThread.get(item.source.threadId) ?? [];
      list.push(item);
      byThread.set(item.source.threadId, list);
    }
    const existingThreads = new Set<string>();
    for (const active of this.activeMap.values()) {
      if (active.source.agent === agent) {
        existingThreads.add(active.source.threadId);
      }
    }
    const allThreads = new Set([...byThread.keys(), ...existingThreads]);
    for (const threadId of allThreads) {
      if (options.staleThreadIds?.has(threadId)) continue;
      this.reconcileThread(agent, threadId, byThread.get(threadId) ?? [], true);
    }
  }

  /** Emit a one-shot lifecycle or extensible namespaced event (failed/completed/interrupted/custom). */
  emitOneShot(params: {
    category?: HubEventCategory;
    type: HubEventType;
    source: Omit<HubEventSource, 'hostId' | 'hostName'>;
    payload: HubEventPayload;
    occurredAt?: string;
  }): HubEventRecord {
    const source = this.normalizeSource(params.source);
    const payload = redactAttentionPayload(params.payload);
    const eventKey = computeHubEventKey(source, params.type);
    const transitionSeq = (this.transitionCounters.get(eventKey) ?? 0) + 1;
    this.transitionCounters.set(eventKey, transitionSeq);
    return this.emitRecord({
      eventKey,
      transitionSeq,
      category: params.category ?? 'lifecycle',
      type: params.type,
      phase: 'occurred',
      source,
      payload,
      ...(params.occurredAt ? { occurredAt: params.occurredAt } : {}),
    });
  }

  hasActiveItem(eventKey: string, instanceId?: string): boolean {
    const active = this.activeMap.get(eventKey);
    if (!active) return false;
    if (instanceId && active.instanceId && active.instanceId !== instanceId) return false;
    return true;
  }

  listActiveItems(allowedAgents?: readonly HubEventAgent[] | null): AttentionItemRecord[] {
    const allowSet = allowedAgents ? new Set(allowedAgents) : null;
    const out: AttentionItemRecord[] = [];
    for (const item of this.activeMap.values()) {
      if (allowSet && !allowSet.has(item.source.agent)) continue;
      out.push(item);
    }
    out.sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt));
    return out;
  }

  snapshot(allowedAgents?: readonly HubEventAgent[] | null): AttentionSnapshotResult {
    const items = this.listActiveItems(allowedAgents);
    const agentsCovered: HubEventAgent[] = allowedAgents
      ? [...allowedAgents]
      : (['codex', 'antigravity'] as HubEventAgent[]);
    return {
      version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
      hostId: this.hostId,
      hostName: this.hostName,
      epoch: this.epoch,
      seq: this.seq,
      checkedAt: this.nowFn().toISOString(),
      agentsCovered,
      agentStates: { ...this.agentStates },
      items,
    };
  }

  async pollEvents(params: {
    after: number;
    epoch: string;
    waitMs: number;
    includeSnapshot?: boolean;
    allowedAgents?: readonly HubEventAgent[] | null;
    signal?: AbortSignal;
  }): Promise<AttentionEventsPollResult> {
    if (!Number.isSafeInteger(params.after) || params.after < 0) {
      throw new RuntimeError(400, '无效事件游标 after', 'INVALID_CURSOR');
    }
    const waitMs = Math.max(
      0,
      Math.min(EVENT_SUBSCRIPTION_MAX_WAIT_MS, Math.floor(params.waitMs || 0)),
    );
    const allowSet = params.allowedAgents ? new Set(params.allowedAgents) : null;
    const oldestBufferedSeq = this.ring.length > 0 ? this.ring[0]!.seq : this.seq + 1;

    const epochMismatch = !params.epoch || params.epoch !== this.epoch;
    const futureCursor = !epochMismatch && params.after > this.seq;
    const behindBuffer =
      !epochMismatch && this.ring.length > 0 && params.after < oldestBufferedSeq - 1;

    if (epochMismatch || futureCursor || behindBuffer) {
      await this.ensureFreshSnapshot();
      return {
        version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
        hostId: this.hostId,
        hostName: this.hostName,
        epoch: this.epoch,
        seq: this.seq,
        resyncRequired: true,
        ...(behindBuffer ? { historyGap: true } : {}),
        agentStates: { ...this.agentStates },
        events: [],
        snapshot: this.listActiveItems(params.allowedAgents),
      };
    }

    const immediate = this.ring.filter(
      (ev) => ev.seq > params.after && (!allowSet || allowSet.has(ev.source.agent)),
    );
    if (immediate.length > 0 || waitMs === 0 || this.closed || params.signal?.aborted) {
      return {
        version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
        hostId: this.hostId,
        hostName: this.hostName,
        epoch: this.epoch,
        seq: this.seq,
        resyncRequired: false,
        events: immediate,
        ...(params.includeSnapshot ? { snapshot: this.listActiveItems(params.allowedAgents) } : {}),
      };
    }

    if (this.waiters.size >= MAX_WAITERS) {
      throw new RuntimeError(
        429,
        '当前事件流监听连接数已达上限，请稍后重试',
        'ATTENTION_STREAM_BUSY',
      );
    }

    return await new Promise<AttentionEventsPollResult>((resolve) => {
      const waiter: PendingWaiter = {
        after: params.after,
        allowedAgents: allowSet,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          waiter.cleanupAbort?.();
          resolve({
            version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
            hostId: this.hostId,
            hostName: this.hostName,
            epoch: this.epoch,
            seq: this.seq,
            resyncRequired: false,
            events: [],
          });
        }, waitMs),
      };
      waiter.timer.unref?.();

      if (params.signal) {
        const onAbort = () => {
          if (!this.waiters.has(waiter)) return;
          this.waiters.delete(waiter);
          clearTimeout(waiter.timer);
          resolve({
            version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
            hostId: this.hostId,
            hostName: this.hostName,
            epoch: this.epoch,
            seq: this.seq,
            resyncRequired: false,
            events: [],
          });
        };
        params.signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanupAbort = () => {
          params.signal?.removeEventListener('abort', onAbort);
        };
      }

      this.waiters.add(waiter);
    });
  }

  close(): void {
    this.closed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.flushTimestampsNow();
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort?.();
      waiter.resolve({
        version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
        hostId: this.hostId,
        hostName: this.hostName,
        epoch: this.epoch,
        seq: this.seq,
        resyncRequired: false,
        events: [],
      });
    }
  }
}
