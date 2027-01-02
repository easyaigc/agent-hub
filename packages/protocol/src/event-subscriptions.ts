export const ATTENTION_STREAM_CAPABILITY = 'attention-stream:v1' as const;
export const EVENT_SUBSCRIPTIONS_CAPABILITY = 'event-subscriptions:v1' as const;
export const EVENT_SUBSCRIPTIONS_SCHEMA_VERSION = 1 as const;

export const EVENT_SUBSCRIPTION_MAX_RULES = 64;
export const EVENT_SUBSCRIPTION_MAX_NAME_CHARS = 120;
export const EVENT_SUBSCRIPTION_MAX_DESCRIPTION_CHARS = 400;
export const EVENT_SUBSCRIPTION_MAX_TEMPLATE_BYTES = 2 * 1024;
export const EVENT_SUBSCRIPTION_MAX_EXCLUDE_THREADS = 128;
export const EVENT_SUBSCRIPTION_MAX_EXCLUDE_PATTERNS = 32;
export const EVENT_SUBSCRIPTION_MAX_PROJECT_IDS = 64;
export const EVENT_SUBSCRIPTION_MAX_HOSTS = 64;
export const EVENT_SUBSCRIPTION_MAX_DELIVERIES_PER_RULE = 100;
export const EVENT_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS = 1_500;
export const EVENT_SUBSCRIPTION_DEFAULT_COOLDOWN_MS = 0;
export const EVENT_SUBSCRIPTION_DEFAULT_MAX_BATCH_SIZE = 10;
export const EVENT_SUBSCRIPTION_DEFAULT_RATE_LIMIT_PER_5M = 20;
export const EVENT_SUBSCRIPTION_MAX_WAIT_MS = 25_000;

export const hubEventAgents = ['codex', 'antigravity', 'easywork'] as const;
export type HubEventAgent = (typeof hubEventAgents)[number];

export const hubEventCategories = ['attention', 'lifecycle', 'schedule', 'system'] as const;
export type HubEventCategory = (typeof hubEventCategories)[number];

export const statefulHubEventTypes = [
  'approval',
  'question',
  'plan',
  'uncertain',
  'paused',
] as const;
export type StatefulHubEventType = (typeof statefulHubEventTypes)[number];

export const oneShotHubEventTypes = ['failed', 'completed', 'interrupted'] as const;
export type OneShotHubEventType = (typeof oneShotHubEventTypes)[number];

export const builtInHubEventTypes = [...statefulHubEventTypes, ...oneShotHubEventTypes] as const;
export type BuiltInHubEventType = (typeof builtInHubEventTypes)[number];

export const DEFAULT_SUBSCRIBED_EVENT_TYPES: readonly BuiltInHubEventType[] = [
  'approval',
  'question',
  'plan',
];

/** Built-in canonical event types plus extensible namespaced types (e.g. 'schedule.failed'). */
export type HubEventType = BuiltInHubEventType | `${string}.${string}`;

export const hubEventPhases = ['opened', 'updated', 'resolved', 'occurred'] as const;
export type HubEventPhase = (typeof hubEventPhases)[number];

export const DEFAULT_SUBSCRIBED_PHASES: readonly HubEventPhase[] = ['opened', 'occurred'];

export const eventDeliveryModes = ['steer', 'queue', 'next-turn'] as const;
export type EventDeliveryMode = (typeof eventDeliveryModes)[number];

export const eventHandlerSessionModes = ['existing', 'new'] as const;
export type EventHandlerSessionMode = (typeof eventHandlerSessionModes)[number];

export const steerUnavailablePolicies = ['queue', 'next-turn', 'fail'] as const;
export type SteerUnavailablePolicy = (typeof steerUnavailablePolicies)[number];

export interface HubEventSource {
  hostId: string;
  hostName: string;
  agent: HubEventAgent;
  projectId: string | null;
  projectName?: string;
  threadId: string;
  threadTitle: string;
  turnId?: string;
  requestId?: string;
  planId?: string;
  operationId?: string;
  /** Set when the source turn was initiated by an Agent Hub event-engine delivery (cross-host loop fence). */
  triggeredByEventEngine?: boolean;
}

export interface HubEventQuestionItem {
  id: string;
  question: string;
  options: readonly { label: string; description?: string }[];
  multiple?: boolean;
  custom?: boolean;
  isSecret?: boolean;
}

export interface HubEventPayload {
  summary?: string;
  title?: string;
  /** Redacted, bounded preview (<= 512 chars). */
  detail?: string;
  decisions?: readonly string[];
  decisionLabels?: Readonly<Record<string, string>>;
  asyncQuestion?: boolean;
  questions?: readonly HubEventQuestionItem[];
  /** Explicit flag indicating sensitive content was redacted at source. */
  containsSecret?: boolean;
  errorCode?: string;
}

export interface HubEventRecord {
  version: typeof EVENT_SUBSCRIPTIONS_SCHEMA_VERSION;
  eventKey: string;
  /** Stable per-open instance identity (immutable across updates, rotates only after resolved + re-opened). */
  instanceId?: string;
  seq: number;
  epoch: string;
  /** Monotonic transition counter for this eventKey (distinguishes updates and persisted across source restart). */
  transitionSeq: number;
  category: HubEventCategory;
  type: HubEventType;
  phase: HubEventPhase;
  occurredAt: string;
  source: HubEventSource;
  payload: HubEventPayload;
}

export interface AttentionItemRecord {
  eventKey: string;
  /** Stable per-open instance identity persisted on source Host. */
  instanceId?: string;
  type: StatefulHubEventType;
  openedAt: string;
  updatedAt: string;
  transitionSeq: number;
  source: HubEventSource;
  payload: HubEventPayload;
}

export interface AttentionSnapshotResult {
  version: typeof EVENT_SUBSCRIPTIONS_SCHEMA_VERSION;
  hostId: string;
  hostName: string;
  epoch: string;
  seq: number;
  checkedAt: string;
  agentsCovered: readonly HubEventAgent[];
  /** Per-agent observation health ('live' | 'initializing' | 'unavailable'). */
  agentStates?: Partial<Record<HubEventAgent, 'live' | 'initializing' | 'unavailable'>>;
  items: readonly AttentionItemRecord[];
}

export interface AttentionEventsPollResult {
  version: typeof EVENT_SUBSCRIPTIONS_SCHEMA_VERSION;
  hostId: string;
  hostName: string;
  epoch: string;
  seq: number;
  resyncRequired: boolean;
  /** True if ring buffer overflowed before caller's cursor and one-shot events in the gap could not be replayed. */
  historyGap?: boolean;
  /** Per-agent observation health on resync so remote subscribers freeze non-live agents instead of emitting false resolved. */
  agentStates?: Partial<Record<HubEventAgent, 'live' | 'initializing' | 'unavailable'>>;
  events: readonly HubEventRecord[];
  snapshot?: readonly AttentionItemRecord[];
}

export interface EventMatchSpec {
  eventTypes: readonly HubEventType[];
  phases: readonly HubEventPhase[];
  hosts: 'self' | 'all_paired' | readonly string[];
  agents: readonly HubEventAgent[];
  projectIds?: readonly string[];
  excludeThreadIds?: readonly string[];
  excludeTitlePatterns?: readonly string[];
  /** Default false: events originating from any enabled rule's handler thread or event-engine turns are suppressed. */
  allowChainingFromHandlers?: boolean;
}

export interface ConversationEventHandlerSpec {
  kind: 'conversation';
  /** 'existing' (default): target a specific threadId; 'new': create a new conversation per batch. */
  sessionMode?: EventHandlerSessionMode;
  /** 'self' or exact target hostId (cross-host supervisor supported). */
  hostId: string;
  agent: HubEventAgent;
  /** Required when sessionMode is 'existing' (or omitted); empty string when sessionMode is 'new'. */
  threadId: string;
  threadTitleHint?: string;
  projectIdHint?: string | null;
  /** Default 'steer': steer if running, next-turn if idle. */
  deliveryMode: EventDeliveryMode;
  /** Fallback when target is running & steer is unavailable. Default 'queue'. */
  onSteerUnavailable: SteerUnavailablePolicy;
  /** Optional custom instruction prefix (<= 2 KiB UTF-8). */
  promptTemplate?: string;
  /** Attach compact summary of active attention items intersecting this rule's match scope. Default true. */
  includeActiveSnapshot: boolean;
}

export type EventHandlerSpec = ConversationEventHandlerSpec;

export interface EventDeliveryPolicy {
  debounceMs: number;
  cooldownMs: number;
  maxBatchSize: number;
  maxDispatchesPer5Min: number;
}

export interface EventSubscriptionOwnerBinding {
  publicKeySha256: string;
  grantId?: string;
  expiresAt?: string | null;
}

export interface EventSubscriptionRule {
  id: string;
  hostId: string;
  hostName: string;
  name: string;
  description?: string;
  enabled: boolean;
  match: EventMatchSpec;
  handler: EventHandlerSpec;
  delivery: EventDeliveryPolicy;
  /** Null when created by local owner (Local Admin IPC or Master Host Key). */
  ownerBinding?: EventSubscriptionOwnerBinding | null;
  createdAt: string;
  updatedAt: string;
  /** Updated whenever a rule transitions from disabled -> enabled (used for remote snapshot baseline seeding). */
  enabledAt?: string;
  lastDelivery?: EventDeliveryRecord | null;
}

export type EventDeliveryStatus =
  | 'delivered'
  | 'suppressed_self_loop'
  | 'suppressed_chain_loop'
  | 'suppressed_resolved'
  | 'suppressed_duplicate'
  | 'suppressed_owner_revoked'
  | 'rate_limited'
  | 'target_unavailable'
  | 'failed'
  | 'outcome_unknown';

export interface EventDeliveryRecord {
  deliveryId: string;
  ruleId: string;
  operationId: string;
  /** Linked retry operationId when a confirmed pre-accept turn race triggered single compensation. */
  compensationOperationId?: string;
  status: EventDeliveryStatus;
  requestedMode: EventDeliveryMode;
  attemptedMode?: 'steer' | 'queue' | 'next-turn';
  deliveryPhase?: 'accepted' | 'confirmed' | 'rejected' | 'outcome_unknown';
  fallbackReason?: string;
  targetHostId: string;
  targetAgent: HubEventAgent;
  targetThreadId: string;
  eventKeys: readonly string[];
  eventSummary: string;
  errorCode?: string;
  errorMessage?: string;
  occurredAt: string;
  finishedAt: string;
}

export interface EventSourceConnectionStatus {
  hostId: string;
  hostName: string;
  isLocal: boolean;
  state: 'connected' | 'connecting' | 'unsupported_legacy_host' | 'unauthorized' | 'error' | 'idle';
  activeAttentionCount: number;
  lastEventAt?: string;
  lastError?: string;
}

export interface EventSubscriptionsListResult {
  version: typeof EVENT_SUBSCRIPTIONS_SCHEMA_VERSION;
  hostId: string;
  hostName: string;
  engineState: 'running' | 'stopped';
  checkedAt: string;
  sources: readonly EventSourceConnectionStatus[];
  activeAttentionCount: number;
  rules: readonly EventSubscriptionRule[];
}

export interface EventDeliveriesListResult {
  ruleId: string | null;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  deliveries: readonly EventDeliveryRecord[];
}

export interface EventRoutingConversationOption {
  agent: HubEventAgent;
  id: string;
  title: string;
  projectId: string | null;
  projectName?: string;
  state: string;
  pinned?: boolean;
  updatedAt?: string;
}

export interface EventRoutingHostOption {
  hostId: string;
  name: string;
  isLocal: boolean;
  agents: readonly HubEventAgent[];
  supportsAttentionStream?: boolean;
  authorizationStatus: string;
}

export interface EventRoutingTargetsResult {
  hostId: string;
  hostName: string;
  checkedAt: string;
  hosts: readonly EventRoutingHostOption[];
  localConversations: readonly EventRoutingConversationOption[];
}

export interface TestEventSubscriptionInput {
  ruleId: string;
  dryRun?: boolean;
  clientOperationId?: string;
}

export interface TestEventSubscriptionResult {
  ruleId: string;
  dryRun: boolean;
  clientOperationId?: string;
  targetReachable: boolean;
  targetState?: string;
  resolvedMode?: 'steer' | 'queue' | 'next-turn';
  renderedPreview: string;
  activeMatchingCount: number;
  delivery?: EventDeliveryRecord;
  errorCode?: string;
  errorMessage?: string;
}

export interface CreateEventSubscriptionInput {
  clientOperationId?: string;
  name: string;
  description?: string;
  enabled?: boolean;
  match?: {
    eventTypes?: readonly string[];
    phases?: readonly string[];
    hosts?: 'self' | 'all_paired' | readonly string[];
    agents?: readonly string[];
    projectIds?: readonly string[];
    excludeThreadIds?: readonly string[];
    excludeTitlePatterns?: readonly string[];
    allowChainingFromHandlers?: boolean;
  };
  handler: {
    kind?: 'conversation';
    sessionMode?: EventHandlerSessionMode;
    hostId?: string;
    agent: HubEventAgent;
    threadId?: string;
    threadTitleHint?: string;
    projectIdHint?: string | null;
    deliveryMode?: EventDeliveryMode;
    onSteerUnavailable?: SteerUnavailablePolicy;
    promptTemplate?: string;
    includeActiveSnapshot?: boolean;
  };
  delivery?: {
    debounceMs?: number;
    cooldownMs?: number;
    maxBatchSize?: number;
    maxDispatchesPer5Min?: number;
  };
}

export interface UpdateEventSubscriptionInput {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  match?: CreateEventSubscriptionInput['match'];
  handler?: Partial<CreateEventSubscriptionInput['handler']>;
  delivery?: CreateEventSubscriptionInput['delivery'];
}

export interface NormalizedEventSubscriptionCreate {
  clientOperationId?: string;
  name: string;
  description?: string;
  enabled: boolean;
  match: EventMatchSpec;
  handler: ConversationEventHandlerSpec;
  delivery: EventDeliveryPolicy;
}

export interface NormalizedEventSubscriptionUpdate {
  name?: string;
  description?: string | null;
  enabled?: boolean;
  match?: Partial<EventMatchSpec>;
  handler?: Partial<ConversationEventHandlerSpec>;
  delivery?: Partial<EventDeliveryPolicy>;
}

const VALID_AGENTS = new Set<string>(hubEventAgents);
const VALID_BUILTIN_TYPES = new Set<string>(builtInHubEventTypes);
const VALID_STATEFUL_TYPES = new Set<string>(statefulHubEventTypes);
const VALID_PHASES = new Set<string>(hubEventPhases);
const VALID_DELIVERY_MODES = new Set<string>(eventDeliveryModes);
const VALID_HANDLER_SESSION_MODES = new Set<string>(eventHandlerSessionModes);
const VALID_STEER_POLICIES = new Set<string>(steerUnavailablePolicies);
const NAMESPACED_EVENT_TYPE_RE = /^[a-z][a-z0-9_]{1,24}\.[a-z][a-z0-9_.-]{1,40}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RULE_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function assertPlainObject(
  value: unknown,
  allowedKeys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`无效${label}`);
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key) || !allowedKeys.includes(key)) {
      throw new Error(`${label}包含不支持的字段: ${key}`);
    }
  }
  return obj;
}

function assertCleanIdentifier(value: unknown, label: string, maxLen = 256): string {
  if (typeof value !== 'string') throw new Error(`${label}必须为字符串`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || FORBIDDEN_KEYS.has(trimmed)) {
    throw new Error(`${label}无效`);
  }
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) throw new Error(`${label}包含非法控制字符`);
  }
  return trimmed;
}

export function isValidEventSubscriptionRuleId(id: string): boolean {
  return RULE_ID_RE.test(id) && !FORBIDDEN_KEYS.has(id);
}

export function isStatefulHubEventType(type: string): type is StatefulHubEventType {
  return VALID_STATEFUL_TYPES.has(type);
}

export function isValidHubEventType(type: unknown): type is HubEventType {
  return (
    typeof type === 'string' &&
    (VALID_BUILTIN_TYPES.has(type) || NAMESPACED_EVENT_TYPE_RE.test(type))
  );
}

/**
 * Pure canonical identity serialization for eventKey hashing (SHA-256 computed in host runtime).
 * Includes full tuple so concurrent uncertain/request items in the same turn never collide.
 */
export function canonicalHubEventIdentity(
  source: Pick<
    HubEventSource,
    'hostId' | 'agent' | 'threadId' | 'turnId' | 'requestId' | 'planId' | 'operationId'
  >,
  type: string,
): string {
  return JSON.stringify([
    source.hostId,
    source.agent,
    source.threadId,
    type,
    source.turnId ?? null,
    source.requestId ?? source.planId ?? null,
    source.operationId ?? null,
  ]);
}

export class EventSubscriptionValidationError extends Error {
  readonly status = 400;
  readonly code = 'INVALID_EVENT_SUBSCRIPTION_INPUT';
  constructor(message: string) {
    super(message);
    this.name = 'EventSubscriptionValidationError';
  }
}

/**
 * Pure canonical delivery deduplication identity per rule, phase, and open-instance / transition.
 * For `opened` and `resolved`, binds to stable `instanceId` (immutable across `updated` transitions)
 * so remote snapshot resyncs after an item update NEVER synthesize a fresh `opened` dedupe key.
 */
export function canonicalDeliveryDedupeIdentity(
  ruleId: string,
  eventKey: string,
  phase: HubEventPhase,
  transitionSeq: number,
  instanceId?: string,
): string {
  if (phase === 'opened' || phase === 'resolved') {
    return JSON.stringify([ruleId, eventKey, phase, instanceId ?? transitionSeq]);
  }
  if (phase === 'updated' && instanceId) {
    return JSON.stringify([ruleId, eventKey, phase, instanceId, transitionSeq]);
  }
  return JSON.stringify([ruleId, eventKey, phase, transitionSeq]);
}

function parseStringList(
  raw: unknown,
  label: string,
  maxItems: number,
  maxItemLen = 256,
): string[] {
  if (!Array.isArray(raw)) throw new Error(`${label}必须为数组`);
  if (raw.length > maxItems) throw new Error(`${label}最多 ${maxItems} 项`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = assertCleanIdentifier(item, label, maxItemLen);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function parseEventTypes(raw: unknown): HubEventType[] {
  if (raw === undefined) return [...DEFAULT_SUBSCRIBED_EVENT_TYPES];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('eventTypes 至少包含 1 个事件类型');
  }
  if (raw.length > 32) throw new Error('eventTypes 最多包含 32 项');
  const out: HubEventType[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isValidHubEventType(item)) {
      throw new Error(`不支持的事件类型: ${String(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function parseEventPhases(raw: unknown): HubEventPhase[] {
  if (raw === undefined) return [...DEFAULT_SUBSCRIBED_PHASES];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('phases 至少包含 1 个阶段');
  }
  const out: HubEventPhase[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_PHASES.has(item)) {
      throw new Error(`无效的事件阶段: ${String(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item as HubEventPhase);
    }
  }
  return out;
}

function parseMatchHosts(raw: unknown): EventMatchSpec['hosts'] {
  if (raw === undefined || raw === 'self') return 'self';
  if (raw === 'all_paired') return 'all_paired';
  const list = parseStringList(raw, 'match.hosts', EVENT_SUBSCRIPTION_MAX_HOSTS, 128);
  if (list.length === 0) throw new Error('match.hosts 不能为空数组');
  return list;
}

function parseMatchAgents(raw: unknown): HubEventAgent[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('match.agents 必须为数组');
  const out: HubEventAgent[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !VALID_AGENTS.has(item)) {
      throw new Error(`无效的客户端类型: ${String(item)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item as HubEventAgent);
    }
  }
  return out;
}

function parseMatchSpec(raw: unknown): EventMatchSpec {
  if (raw === undefined) {
    return {
      eventTypes: [...DEFAULT_SUBSCRIBED_EVENT_TYPES],
      phases: [...DEFAULT_SUBSCRIBED_PHASES],
      hosts: 'self',
      agents: [],
      allowChainingFromHandlers: false,
    };
  }
  const obj = assertPlainObject(
    raw,
    [
      'eventTypes',
      'phases',
      'hosts',
      'agents',
      'projectIds',
      'excludeThreadIds',
      'excludeTitlePatterns',
      'allowChainingFromHandlers',
    ],
    '匹配条件 match',
  );
  const projectIds =
    obj.projectIds !== undefined
      ? parseStringList(obj.projectIds, 'match.projectIds', EVENT_SUBSCRIPTION_MAX_PROJECT_IDS)
      : undefined;
  const excludeThreadIds =
    obj.excludeThreadIds !== undefined
      ? parseStringList(
          obj.excludeThreadIds,
          'match.excludeThreadIds',
          EVENT_SUBSCRIPTION_MAX_EXCLUDE_THREADS,
        )
      : undefined;
  const excludeTitlePatterns =
    obj.excludeTitlePatterns !== undefined
      ? parseStringList(
          obj.excludeTitlePatterns,
          'match.excludeTitlePatterns',
          EVENT_SUBSCRIPTION_MAX_EXCLUDE_PATTERNS,
          120,
        )
      : undefined;
  const allowChainingFromHandlers =
    obj.allowChainingFromHandlers === undefined
      ? false
      : typeof obj.allowChainingFromHandlers === 'boolean'
        ? obj.allowChainingFromHandlers
        : (() => {
            throw new Error('match.allowChainingFromHandlers 必须为布尔值');
          })();

  return {
    eventTypes: parseEventTypes(obj.eventTypes),
    phases: parseEventPhases(obj.phases),
    hosts: parseMatchHosts(obj.hosts),
    agents: parseMatchAgents(obj.agents),
    ...(projectIds && projectIds.length > 0 ? { projectIds } : {}),
    ...(excludeThreadIds && excludeThreadIds.length > 0 ? { excludeThreadIds } : {}),
    ...(excludeTitlePatterns && excludeTitlePatterns.length > 0 ? { excludeTitlePatterns } : {}),
    allowChainingFromHandlers,
  };
}

function parseHandlerSpec(raw: unknown): ConversationEventHandlerSpec {
  const obj = assertPlainObject(
    raw,
    [
      'kind',
      'sessionMode',
      'hostId',
      'agent',
      'threadId',
      'threadTitleHint',
      'projectIdHint',
      'deliveryMode',
      'onSteerUnavailable',
      'promptTemplate',
      'includeActiveSnapshot',
    ],
    '处理目标 handler',
  );
  const kind = obj.kind ?? 'conversation';
  if (kind !== 'conversation') {
    throw new Error(`当前版本仅支持 handler.kind = "conversation"，收到: ${String(kind)}`);
  }
  const rawSessionMode = obj.sessionMode ?? 'existing';
  if (typeof rawSessionMode !== 'string' || !VALID_HANDLER_SESSION_MODES.has(rawSessionMode)) {
    throw new Error('handler.sessionMode 必须为 existing 或 new');
  }
  const sessionMode = rawSessionMode as EventHandlerSessionMode;
  const hostId =
    obj.hostId === undefined ? 'self' : assertCleanIdentifier(obj.hostId, 'handler.hostId', 128);
  const agent = obj.agent;
  if (typeof agent !== 'string' || !VALID_AGENTS.has(agent)) {
    throw new Error('handler.agent 必须为 codex、antigravity 或 easywork');
  }
  const threadId =
    sessionMode === 'new' ? '' : assertCleanIdentifier(obj.threadId, 'handler.threadId', 256);
  const deliveryMode = (obj.deliveryMode ?? 'steer') as EventDeliveryMode;
  if (!VALID_DELIVERY_MODES.has(deliveryMode)) {
    throw new Error('handler.deliveryMode 必须为 steer、queue 或 next-turn');
  }
  const onSteerUnavailable = (obj.onSteerUnavailable ?? 'queue') as SteerUnavailablePolicy;
  if (!VALID_STEER_POLICIES.has(onSteerUnavailable)) {
    throw new Error('handler.onSteerUnavailable 必须为 queue、next-turn 或 fail');
  }
  let promptTemplate: string | undefined;
  if (obj.promptTemplate !== undefined && obj.promptTemplate !== null) {
    if (typeof obj.promptTemplate !== 'string') {
      throw new Error('handler.promptTemplate 必须为字符串');
    }
    const trimmed = obj.promptTemplate.trim();
    if (trimmed) {
      if (utf8ByteLength(trimmed) > EVENT_SUBSCRIPTION_MAX_TEMPLATE_BYTES) {
        throw new Error(
          `handler.promptTemplate 不能超过 ${EVENT_SUBSCRIPTION_MAX_TEMPLATE_BYTES} 字节`,
        );
      }
      promptTemplate = trimmed;
    }
  }
  const includeActiveSnapshot =
    obj.includeActiveSnapshot === undefined
      ? true
      : typeof obj.includeActiveSnapshot === 'boolean'
        ? obj.includeActiveSnapshot
        : (() => {
            throw new Error('handler.includeActiveSnapshot 必须为布尔值');
          })();

  const threadTitleHint =
    typeof obj.threadTitleHint === 'string' && obj.threadTitleHint.trim()
      ? obj.threadTitleHint.trim().slice(0, 160)
      : undefined;
  const projectIdHint =
    obj.projectIdHint === null
      ? null
      : typeof obj.projectIdHint === 'string' && obj.projectIdHint.trim()
        ? obj.projectIdHint.trim().slice(0, 128)
        : undefined;

  return {
    kind: 'conversation',
    ...(sessionMode === 'new' ? { sessionMode: 'new' as const } : {}),
    hostId,
    agent: agent as HubEventAgent,
    threadId,
    ...(threadTitleHint !== undefined ? { threadTitleHint } : {}),
    ...(projectIdHint !== undefined ? { projectIdHint } : {}),
    deliveryMode,
    onSteerUnavailable,
    ...(promptTemplate !== undefined ? { promptTemplate } : {}),
    includeActiveSnapshot,
  };
}

function parseDeliveryPolicy(raw: unknown): EventDeliveryPolicy {
  if (raw === undefined) {
    return {
      debounceMs: EVENT_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS,
      cooldownMs: EVENT_SUBSCRIPTION_DEFAULT_COOLDOWN_MS,
      maxBatchSize: EVENT_SUBSCRIPTION_DEFAULT_MAX_BATCH_SIZE,
      maxDispatchesPer5Min: EVENT_SUBSCRIPTION_DEFAULT_RATE_LIMIT_PER_5M,
    };
  }
  const obj = assertPlainObject(
    raw,
    ['debounceMs', 'cooldownMs', 'maxBatchSize', 'maxDispatchesPer5Min'],
    '投递策略 delivery',
  );
  const debounceMs =
    obj.debounceMs === undefined ? EVENT_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS : Number(obj.debounceMs);
  if (!Number.isInteger(debounceMs) || debounceMs < 0 || debounceMs > 30_000) {
    throw new Error('delivery.debounceMs 须为 0–30000 之间的整数');
  }
  const cooldownMs =
    obj.cooldownMs === undefined ? EVENT_SUBSCRIPTION_DEFAULT_COOLDOWN_MS : Number(obj.cooldownMs);
  if (!Number.isInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > 300_000) {
    throw new Error('delivery.cooldownMs 须为 0–300000 之间的整数');
  }
  const maxBatchSize =
    obj.maxBatchSize === undefined
      ? EVENT_SUBSCRIPTION_DEFAULT_MAX_BATCH_SIZE
      : Number(obj.maxBatchSize);
  if (!Number.isInteger(maxBatchSize) || maxBatchSize < 1 || maxBatchSize > 50) {
    throw new Error('delivery.maxBatchSize 须为 1–50 之间的整数');
  }
  const maxDispatchesPer5Min =
    obj.maxDispatchesPer5Min === undefined
      ? EVENT_SUBSCRIPTION_DEFAULT_RATE_LIMIT_PER_5M
      : Number(obj.maxDispatchesPer5Min);
  if (
    !Number.isInteger(maxDispatchesPer5Min) ||
    maxDispatchesPer5Min < 1 ||
    maxDispatchesPer5Min > 100
  ) {
    throw new Error('delivery.maxDispatchesPer5Min 须为 1–100 之间的整数');
  }
  return { debounceMs, cooldownMs, maxBatchSize, maxDispatchesPer5Min };
}

export function parseCreateEventSubscriptionInput(raw: unknown): NormalizedEventSubscriptionCreate {
  try {
    return parseCreateEventSubscriptionInputInner(raw);
  } catch (err) {
    if (err instanceof EventSubscriptionValidationError) throw err;
    throw new EventSubscriptionValidationError(err instanceof Error ? err.message : String(err));
  }
}

function parseCreateEventSubscriptionInputInner(raw: unknown): NormalizedEventSubscriptionCreate {
  const obj = assertPlainObject(
    raw,
    ['clientOperationId', 'name', 'description', 'enabled', 'match', 'handler', 'delivery'],
    '创建事件订阅规则请求体',
  );
  const name = assertCleanIdentifier(obj.name, '规则名称 name', EVENT_SUBSCRIPTION_MAX_NAME_CHARS);
  let description: string | undefined;
  if (obj.description !== undefined && obj.description !== null) {
    if (typeof obj.description !== 'string') throw new Error('description 必须为字符串');
    const trimmed = obj.description.trim();
    if (trimmed.length > EVENT_SUBSCRIPTION_MAX_DESCRIPTION_CHARS) {
      throw new Error(`description 最多 ${EVENT_SUBSCRIPTION_MAX_DESCRIPTION_CHARS} 字符`);
    }
    if (trimmed) description = trimmed;
  }
  const enabled =
    obj.enabled === undefined
      ? true
      : typeof obj.enabled === 'boolean'
        ? obj.enabled
        : (() => {
            throw new Error('enabled 必须为布尔值');
          })();
  const clientOperationId =
    obj.clientOperationId !== undefined
      ? assertCleanIdentifier(obj.clientOperationId, 'clientOperationId', 128)
      : undefined;

  return {
    ...(clientOperationId ? { clientOperationId } : {}),
    name,
    ...(description ? { description } : {}),
    enabled,
    match: parseMatchSpec(obj.match),
    handler: parseHandlerSpec(obj.handler),
    delivery: parseDeliveryPolicy(obj.delivery),
  };
}

export function parseUpdateEventSubscriptionInput(raw: unknown): NormalizedEventSubscriptionUpdate {
  try {
    return parseUpdateEventSubscriptionInputInner(raw);
  } catch (err) {
    if (err instanceof EventSubscriptionValidationError) throw err;
    throw new EventSubscriptionValidationError(err instanceof Error ? err.message : String(err));
  }
}

function parseUpdateEventSubscriptionInputInner(raw: unknown): NormalizedEventSubscriptionUpdate {
  const obj = assertPlainObject(
    raw,
    ['name', 'description', 'enabled', 'match', 'handler', 'delivery'],
    '更新事件订阅规则请求体',
  );
  const out: NormalizedEventSubscriptionUpdate = {};
  if (obj.name !== undefined) {
    out.name = assertCleanIdentifier(obj.name, '规则名称 name', EVENT_SUBSCRIPTION_MAX_NAME_CHARS);
  }
  if (obj.description !== undefined) {
    if (obj.description === null) {
      out.description = null;
    } else if (typeof obj.description === 'string') {
      const trimmed = obj.description.trim();
      if (trimmed.length > EVENT_SUBSCRIPTION_MAX_DESCRIPTION_CHARS) {
        throw new Error(`description 最多 ${EVENT_SUBSCRIPTION_MAX_DESCRIPTION_CHARS} 字符`);
      }
      out.description = trimmed || null;
    } else {
      throw new Error('description 必须为字符串或 null');
    }
  }
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled !== 'boolean') throw new Error('enabled 必须为布尔值');
    out.enabled = obj.enabled;
  }
  if (obj.match !== undefined) {
    const m = assertPlainObject(
      obj.match,
      [
        'eventTypes',
        'phases',
        'hosts',
        'agents',
        'projectIds',
        'excludeThreadIds',
        'excludeTitlePatterns',
        'allowChainingFromHandlers',
      ],
      '匹配条件 match',
    );
    const patchMatch: Partial<EventMatchSpec> = {};
    if (m.eventTypes !== undefined) patchMatch.eventTypes = parseEventTypes(m.eventTypes);
    if (m.phases !== undefined) patchMatch.phases = parseEventPhases(m.phases);
    if (m.hosts !== undefined) patchMatch.hosts = parseMatchHosts(m.hosts);
    if (m.agents !== undefined) patchMatch.agents = parseMatchAgents(m.agents);
    if (m.projectIds !== undefined) {
      patchMatch.projectIds = parseStringList(
        m.projectIds,
        'match.projectIds',
        EVENT_SUBSCRIPTION_MAX_PROJECT_IDS,
      );
    }
    if (m.excludeThreadIds !== undefined) {
      patchMatch.excludeThreadIds = parseStringList(
        m.excludeThreadIds,
        'match.excludeThreadIds',
        EVENT_SUBSCRIPTION_MAX_EXCLUDE_THREADS,
      );
    }
    if (m.excludeTitlePatterns !== undefined) {
      patchMatch.excludeTitlePatterns = parseStringList(
        m.excludeTitlePatterns,
        'match.excludeTitlePatterns',
        EVENT_SUBSCRIPTION_MAX_EXCLUDE_PATTERNS,
        120,
      );
    }
    if (m.allowChainingFromHandlers !== undefined) {
      if (typeof m.allowChainingFromHandlers !== 'boolean') {
        throw new Error('match.allowChainingFromHandlers 必须为布尔值');
      }
      patchMatch.allowChainingFromHandlers = m.allowChainingFromHandlers;
    }
    out.match = patchMatch;
  }
  if (obj.handler !== undefined) {
    const h = assertPlainObject(
      obj.handler,
      [
        'kind',
        'sessionMode',
        'hostId',
        'agent',
        'threadId',
        'threadTitleHint',
        'projectIdHint',
        'deliveryMode',
        'onSteerUnavailable',
        'promptTemplate',
        'includeActiveSnapshot',
      ],
      '处理目标 handler',
    );
    const patchHandler: Partial<ConversationEventHandlerSpec> = {};
    if (h.kind !== undefined && h.kind !== 'conversation') {
      throw new Error(`当前版本仅支持 handler.kind = "conversation"`);
    }
    if (h.sessionMode !== undefined) {
      if (typeof h.sessionMode !== 'string' || !VALID_HANDLER_SESSION_MODES.has(h.sessionMode)) {
        throw new Error('handler.sessionMode 必须为 existing 或 new');
      }
      patchHandler.sessionMode = h.sessionMode as EventHandlerSessionMode;
    }
    if (h.hostId !== undefined) {
      patchHandler.hostId = assertCleanIdentifier(h.hostId, 'handler.hostId', 128);
    }
    if (h.agent !== undefined) {
      if (typeof h.agent !== 'string' || !VALID_AGENTS.has(h.agent)) {
        throw new Error('handler.agent 无效');
      }
      patchHandler.agent = h.agent as HubEventAgent;
    }
    if (h.threadId !== undefined) {
      if (patchHandler.sessionMode === 'new' && (h.threadId === '' || h.threadId === null)) {
        patchHandler.threadId = '';
      } else {
        patchHandler.threadId = assertCleanIdentifier(h.threadId, 'handler.threadId', 256);
      }
    } else if (patchHandler.sessionMode === 'new') {
      patchHandler.threadId = '';
    }
    if (h.threadTitleHint !== undefined) {
      patchHandler.threadTitleHint =
        typeof h.threadTitleHint === 'string' ? h.threadTitleHint.trim().slice(0, 160) : '';
    }
    if (h.projectIdHint !== undefined) {
      patchHandler.projectIdHint =
        h.projectIdHint === null
          ? null
          : typeof h.projectIdHint === 'string'
            ? h.projectIdHint.trim().slice(0, 128) || null
            : null;
    }
    if (h.deliveryMode !== undefined) {
      if (typeof h.deliveryMode !== 'string' || !VALID_DELIVERY_MODES.has(h.deliveryMode)) {
        throw new Error('handler.deliveryMode 无效');
      }
      patchHandler.deliveryMode = h.deliveryMode as EventDeliveryMode;
    }
    if (h.onSteerUnavailable !== undefined) {
      if (
        typeof h.onSteerUnavailable !== 'string' ||
        !VALID_STEER_POLICIES.has(h.onSteerUnavailable)
      ) {
        throw new Error('handler.onSteerUnavailable 无效');
      }
      patchHandler.onSteerUnavailable = h.onSteerUnavailable as SteerUnavailablePolicy;
    }
    if (h.promptTemplate !== undefined) {
      if (h.promptTemplate === null || h.promptTemplate === '') {
        patchHandler.promptTemplate = '';
      } else if (typeof h.promptTemplate === 'string') {
        const trimmed = h.promptTemplate.trim();
        if (utf8ByteLength(trimmed) > EVENT_SUBSCRIPTION_MAX_TEMPLATE_BYTES) {
          throw new Error(
            `handler.promptTemplate 不能超过 ${EVENT_SUBSCRIPTION_MAX_TEMPLATE_BYTES} 字节`,
          );
        }
        patchHandler.promptTemplate = trimmed;
      } else {
        throw new Error('handler.promptTemplate 必须为字符串或 null');
      }
    }
    if (h.includeActiveSnapshot !== undefined) {
      if (typeof h.includeActiveSnapshot !== 'boolean') {
        throw new Error('handler.includeActiveSnapshot 必须为布尔值');
      }
      patchHandler.includeActiveSnapshot = h.includeActiveSnapshot;
    }
    out.handler = patchHandler;
  }
  if (obj.delivery !== undefined) {
    const d = assertPlainObject(
      obj.delivery,
      ['debounceMs', 'cooldownMs', 'maxBatchSize', 'maxDispatchesPer5Min'],
      '投递策略 delivery',
    );
    const patchDelivery: Partial<EventDeliveryPolicy> = {};
    if (d.debounceMs !== undefined) {
      const v = Number(d.debounceMs);
      if (!Number.isInteger(v) || v < 0 || v > 30_000) throw new Error('delivery.debounceMs 无效');
      patchDelivery.debounceMs = v;
    }
    if (d.cooldownMs !== undefined) {
      const v = Number(d.cooldownMs);
      if (!Number.isInteger(v) || v < 0 || v > 300_000) throw new Error('delivery.cooldownMs 无效');
      patchDelivery.cooldownMs = v;
    }
    if (d.maxBatchSize !== undefined) {
      const v = Number(d.maxBatchSize);
      if (!Number.isInteger(v) || v < 1 || v > 50) throw new Error('delivery.maxBatchSize 无效');
      patchDelivery.maxBatchSize = v;
    }
    if (d.maxDispatchesPer5Min !== undefined) {
      const v = Number(d.maxDispatchesPer5Min);
      if (!Number.isInteger(v) || v < 1 || v > 100) {
        throw new Error('delivery.maxDispatchesPer5Min 无效');
      }
      patchDelivery.maxDispatchesPer5Min = v;
    }
    out.delivery = patchDelivery;
  }
  return out;
}
