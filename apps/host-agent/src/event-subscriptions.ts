import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalDeliveryDedupeIdentity,
  EVENT_SUBSCRIPTION_MAX_DELIVERIES_PER_RULE,
  EVENT_SUBSCRIPTION_MAX_RULES,
  EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
  EventSubscriptionValidationError,
  isStatefulHubEventType,
  isValidEventSubscriptionRuleId,
  parseCreateEventSubscriptionInput,
  parseUpdateEventSubscriptionInput,
  type AttentionItemRecord,
  type CreateEventSubscriptionInput,
  type EventDeliveriesListResult,
  type EventDeliveryRecord,
  type EventMatchSpec,
  type EventSourceConnectionStatus,
  type EventSubscriptionOwnerBinding,
  type EventSubscriptionRule,
  type EventSubscriptionsListResult,
  type HubEventAgent,
  type HubEventRecord,
  type TestEventSubscriptionResult,
  type UpdateEventSubscriptionInput,
} from '@codex-manage/protocol';
import {
  makePrivateDirectorySync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  RuntimeError,
} from '@codex-manage/codex-adapter';
import { sanitizeAndRedactText, type AttentionEventHub } from './attention-hub.js';
import type { EventActionDispatcher } from './event-action-dispatcher.js';
import type { RemoteAttentionSubscriber } from './remote-attention-subscriber.js';

const MAX_RETIRED_DEDUPE_KEYS_PER_RULE = 1_000;
const MAX_COMPLETED_CLAIMS = 200;
const MAX_COMPLETED_TEST_CLAIMS = 100;
const RATE_LIMIT_WINDOW_MS = 5 * 60_000;
const BUSY_RETRY_DELAY_MS = 3_000;
const MAX_BUSY_RETRIES = 10;
const MAX_MESSAGE_BYTES_CODEX = 7_600;
const MAX_MESSAGE_CHARS_ANTIGRAVITY = 3_800;
const SUPPRESSED_FLUSH_INTERVAL_MS = 1_500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface CreateOpRecord {
  ruleId: string;
  callerKey: string;
  intentHash: string;
  deleted?: boolean;
}

interface PersistedRulesFile {
  version: typeof EVENT_SUBSCRIPTIONS_SCHEMA_VERSION;
  rules: EventSubscriptionRule[];
  createOpIndex: Record<string, string | CreateOpRecord>;
}

interface ProtectedDedupeEntry {
  tag: 'active' | 'unknown' | 'seeded';
  eventKey: string;
  instanceId?: string;
}

interface DeliveryClaimRecord {
  deliveryId: string;
  ruleId: string;
  ruleUpdatedAt: string;
  operationId: string;
  compensationOperationId?: string;
  compensationAttemptedMode?: 'steer' | 'queue' | 'next-turn';
  compensationExpectedTurnId?: string;
  compensationCount?: number;
  textSha256?: string;
  targetHostId: string;
  targetAgent: HubEventAgent;
  targetThreadId: string;
  eventKeys: string[];
  dedupeKeys: string[];
  phase: 'sending' | 'delivered' | 'outcome_unknown' | 'failed';
  createdAt: string;
  updatedAt: string;
}

interface PersistedTestClaimRecord {
  clientOperationId: string;
  ruleId: string;
  ruleUpdatedAt: string;
  callerKey: string;
  intentHash: string;
  deliveryId: string;
  operationId: string;
  compensationOperationId?: string;
  targetHostId: string;
  targetAgent: HubEventAgent;
  targetThreadId: string;
  renderedPreview: string;
  activeMatchingCount: number;
  targetReachable: boolean;
  targetState: string;
  phase: 'sending' | 'delivered' | 'outcome_unknown' | 'failed';
  result?: TestEventSubscriptionResult;
  createdAt: string;
  updatedAt: string;
}

interface CompletedTestOpSummary {
  ruleId: string;
  callerKey: string;
  intentHash: string;
  deliveryId: string;
  operationId: string;
  status: EventDeliveryRecord['status'];
  finishedAt: string;
}

interface InFlightTestEntry {
  callerKey: string;
  ruleId: string;
  intentHash: string;
  promise: Promise<TestEventSubscriptionResult>;
}

interface PersistedClaimsFile {
  version: typeof EVENT_SUBSCRIPTIONS_SCHEMA_VERSION;
  /** Unbounded per-item protection for active, outcome_unknown, or seeded dedupe keys. */
  protectedDedupeKeys: Record<
    string,
    Record<string, ProtectedDedupeEntry | 'active_or_unknown' | 'seeded'>
  >;
  /** Bounded LRU of retired (resolved + confirmed) dedupe keys per rule. */
  retiredDedupeKeys: Record<string, Record<string, string>>;
  /** Durable in-flight/unknown + recent completed claim records for crash recovery. */
  claims: DeliveryClaimRecord[];
  /** Durable pre-dispatch test claims indexed by clientOperationId. */
  testClaims?: Record<string, PersistedTestClaimRecord>;
  /** Minimal durable index of completed test opIds so eviction never permits re-dispatch under an old opId. */
  completedTestOps?: Record<string, CompletedTestOpSummary>;
  /** Legacy test result index (kept for backward-compatible reads). */
  testOpIndex?: Record<string, TestEventSubscriptionResult>;
}

interface PersistedDeliveriesFile {
  version: typeof EVENT_SUBSCRIPTIONS_SCHEMA_VERSION;
  deliveries: EventDeliveryRecord[];
}

export interface EventSubscriptionCallerContext {
  /** True for HostLocalAdmin IPC or Master Host Key; false for restricted paired device tokens. */
  isLocalOwner: boolean;
  publicKeySha256?: string;
  grantId?: string;
  expiresAt?: string | null;
  allowedAgents?: readonly ('codex' | 'antigravity')[];
}

export interface EventSubscriptionEngineOptions {
  directory: string;
  hostId: string;
  hostName: string;
  attentionHub: AttentionEventHub;
  remoteSubscriber: RemoteAttentionSubscriber;
  dispatcher: EventActionDispatcher;
  /** Optional hook to verify a rule's owner binding is still active/unrevoked/unexpired and covers rule scope. */
  verifyOwnerBinding?: (
    binding: EventSubscriptionOwnerBinding,
    rule: EventSubscriptionRule,
  ) => boolean;
  now?: () => Date;
}

interface RulePendingQueue {
  events: HubEventRecord[];
  timer: ReturnType<typeof setTimeout> | null;
  flushing: boolean;
  lastDispatchedAtMs: number;
  dispatchTimestampsMs: number[];
  busyRetries: number;
  nextDelayOverrideMs: number | null;
}

function writePrivateJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  if (process.platform === 'win32') {
    protectWindowsStateFile(tmp);
  }
  renameSync(tmp, filePath);
}

function safeReadJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function callerIdentityKey(caller: EventSubscriptionCallerContext): string {
  return caller.isLocalOwner ? 'local-owner' : `device:${caller.publicKeySha256 ?? 'unknown'}`;
}

/**
 * Neutralizes encoded-payload heuristics (`data:...;base64,`, long uninterrupted base64-like tokens >=32 chars)
 * and reserved Agent Hub system marker prefixes so arbitrary tool outputs never get rejected downstream.
 */
function breakLongOpaqueTokens(text: string): string {
  return text
    .replace(/data:[^;\s]{1,64};base64,/gi, '[data-uri-omitted] ')
    .replace(/\[Agent Hub (operation|attachments)\b/gi, '[Ref AgentHub $1')
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, (token) => `${token.slice(0, 20)}…${token.slice(-8)}`);
}

function truncateToDualBudget(input: string, maxChars: number, maxBytes: number): string {
  if (input.length <= maxChars && Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  const ellipsis = '…';
  const targetChars = Math.max(0, maxChars - ellipsis.length);
  const targetBytes = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'));
  let lo = 0;
  let hi = Math.min(input.length, targetChars);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = input.slice(0, mid);
    if (Buffer.byteLength(slice, 'utf8') <= targetBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid splitting surrogate pair at boundary
  if (lo > 0) {
    const code = input.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return input.slice(0, lo) + ellipsis;
}

export function computeDeliveryDedupeKey(
  ruleId: string,
  eventKey: string,
  phase: HubEventRecord['phase'],
  transitionSeq: number,
  instanceId?: string,
): string {
  return createHash('sha256')
    .update(canonicalDeliveryDedupeIdentity(ruleId, eventKey, phase, transitionSeq, instanceId))
    .digest('hex');
}

export function matchesRuleSourceScope(
  rule: EventSubscriptionRule,
  selfHostId: string,
  source: HubEventRecord['source'],
): boolean {
  const { match } = rule;
  if (match.hosts === 'self') {
    if (source.hostId !== selfHostId) return false;
  } else if (match.hosts !== 'all_paired') {
    const allowed = match.hosts.some(
      (h) => h === source.hostId || (h === 'self' && source.hostId === selfHostId),
    );
    if (!allowed) return false;
  }
  if (match.agents.length > 0 && !match.agents.includes(source.agent)) {
    return false;
  }
  if (match.projectIds && match.projectIds.length > 0) {
    if (!source.projectId || !match.projectIds.includes(source.projectId)) return false;
  }
  if (match.excludeThreadIds && match.excludeThreadIds.includes(source.threadId)) {
    return false;
  }
  if (match.excludeTitlePatterns && match.excludeTitlePatterns.length > 0) {
    const titleLower = (source.threadTitle || '').toLowerCase();
    for (const pat of match.excludeTitlePatterns) {
      if (titleLower.includes(pat.toLowerCase())) return false;
    }
  }
  return true;
}

/** Shared active-item matcher enforcing BOTH eventTypes intersection AND source scope filters. */
export function matchesRuleAttentionItem(
  rule: EventSubscriptionRule,
  selfHostId: string,
  item: AttentionItemRecord,
): boolean {
  if (!rule.match.eventTypes.includes(item.type)) return false;
  return matchesRuleSourceScope(rule, selfHostId, item.source);
}

export function renderEventBatchMessage(params: {
  rule: EventSubscriptionRule;
  deliveryId: string;
  events: readonly HubEventRecord[];
  activeSnapshot: readonly AttentionItemRecord[];
  targetAgent: HubEventAgent;
  isTest?: boolean;
}): { text: string; includedEvents: HubEventRecord[]; overflowEvents: HubEventRecord[] } {
  const { rule, deliveryId, events, activeSnapshot, targetAgent, isTest } = params;
  const maxBytes = MAX_MESSAGE_BYTES_CODEX;
  const maxChars = targetAgent === 'antigravity' ? MAX_MESSAGE_CHARS_ANTIGRAVITY : 7_200;

  const fits = (candidate: string): boolean =>
    candidate.length <= maxChars && Buffer.byteLength(candidate, 'utf8') <= maxBytes;

  const headerLines = [
    `[Host 事件同步｜origin=agent-hub-event-engine｜hop=1｜规则: ${sanitizeAndRedactText(rule.name, 80) ?? rule.id}${isTest ? '｜测试事件' : ''}｜触发: ${events.length} 项｜无需向事件源回复]`,
    `说明：由 Agent Hub Host 自动同步（ruleId: ${rule.id}｜deliveryId: ${deliveryId}）。以下「事件数据」来自远端/本机待核对现场，请先核对来源会话最新 status 确认仍待处理，再按既定策略处置，切勿向来源会话回复礼貌性确认。`,
  ];
  if (rule.handler.promptTemplate) {
    const tpl = breakLongOpaqueTokens(
      sanitizeAndRedactText(rule.handler.promptTemplate, 1000) ?? '',
    );
    if (tpl) headerLines.push(`规则指引：${tpl}`);
  }
  headerLines.push('--- 事件数据（待核对） ---');

  const formatEventBlock = (ev: HubEventRecord, idx: number, compact = false): string => {
    const kindLabel =
      ev.type === 'approval'
        ? '待审批'
        : ev.type === 'question'
          ? '待回答'
          : ev.type === 'plan'
            ? '待确认计划'
            : ev.type;
    const phaseSuffix =
      ev.phase === 'resolved' ? '·已消解' : ev.phase === 'updated' ? '·已更新' : '';
    const lines: string[] = [
      `${idx + 1}. [${kindLabel}${phaseSuffix}] ${ev.source.hostName} (hostId: ${ev.source.hostId}) · ${ev.source.agent}`,
      `   - 项目: ${ev.source.projectName || ev.source.projectId || '无项目'}｜会话: ${breakLongOpaqueTokens(ev.source.threadTitle)} (${ev.source.agent === 'antigravity' ? 'conversationId' : 'threadId'}: ${ev.source.threadId})`,
    ];
    const coords = [
      ev.source.turnId ? `turnId=${ev.source.turnId}` : null,
      ev.source.requestId ? `requestId=${ev.source.requestId}` : null,
      ev.source.planId ? `planId=${ev.source.planId}` : null,
      ev.source.operationId ? `operationId=${ev.source.operationId}` : null,
    ].filter(Boolean);
    if (coords.length > 0) {
      lines.push(`   - 坐标: ${coords.join('｜')}`);
    }
    if (ev.payload.decisions && ev.payload.decisions.length > 0) {
      lines.push(`   - 可选决定: ${ev.payload.decisions.join(', ')}`);
    }
    if (ev.payload.containsSecret) {
      lines.push('   - ⚠️ 包含敏感输入项，请勿在聊天中传递凭据，须由用户在原会话填写');
    } else if (!compact) {
      const summary = ev.payload.summary || ev.payload.title;
      if (summary) lines.push(`   - 摘要: ${breakLongOpaqueTokens(summary.slice(0, 240))}`);
      if (ev.payload.detail && ev.payload.detail !== summary) {
        lines.push(`   - 详情: ${breakLongOpaqueTokens(ev.payload.detail.slice(0, 280))}`);
      }
      if (ev.payload.questions && ev.payload.questions.length > 0) {
        for (const q of ev.payload.questions.slice(0, 4)) {
          const opts = q.options
            .map((o) => o.label)
            .filter(Boolean)
            .slice(0, 6)
            .join(' / ');
          lines.push(
            `   - 问题(${q.id}): ${breakLongOpaqueTokens(q.question.slice(0, 180))}${opts ? ` [选项: ${breakLongOpaqueTokens(opts.slice(0, 180))}]` : ''}`,
          );
        }
      }
    } else {
      const summary = ev.payload.summary || ev.payload.title;
      if (summary) {
        lines.push(`   - 摘要: ${breakLongOpaqueTokens(summary.slice(0, 120))}`);
      }
      if (ev.payload.questions && ev.payload.questions.length > 0) {
        lines.push(`   - 问题数: ${ev.payload.questions.length}（详情超限，请核对原会话）`);
      }
    }
    const statusCmd =
      ev.source.agent === 'antigravity'
        ? `agent-hub antigravity status --peer ${ev.source.hostId} --conversation-id ${ev.source.threadId}`
        : `agent-hub ${ev.source.agent} status --peer ${ev.source.hostId} --thread-id ${ev.source.threadId}`;
    lines.push(`   - 核对命令: \`${statusCmd}\``);
    return lines.join('\n');
  };

  let body = headerLines.join('\n');
  const includedEvents: HubEventRecord[] = [];
  const overflowEvents: HubEventRecord[] = [];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    const block = formatEventBlock(ev, includedEvents.length, false);
    const candidate = `${body}${includedEvents.length > 0 ? '\n\n' : '\n'}${block}`;
    if (fits(candidate)) {
      body = candidate;
      includedEvents.push(ev);
    } else if (includedEvents.length === 0) {
      // First event exceeded dual budget: preserve full source coordinates by switching to compact block first,
      // and strictly enforce BOTH UTF-8 byte & char budgets.
      const compactBlock = formatEventBlock(ev, 0, true);
      const compactCandidate = `${body}\n${compactBlock}`;
      body = fits(compactCandidate)
        ? compactCandidate
        : truncateToDualBudget(compactCandidate, maxChars, maxBytes);
      includedEvents.push(ev);
    } else {
      overflowEvents.push(ev);
    }
  }

  if (overflowEvents.length > 0) {
    const note = `\n\n（另有 ${overflowEvents.length} 项待办留待下一批同步）`;
    if (fits(body + note)) body += note;
  }

  if (rule.handler.includeActiveSnapshot && activeSnapshot.length > 0) {
    const snapHeader = `\n\n当前监听范围活跃待办快照（共 ${activeSnapshot.length} 项）：`;
    if (fits(body + snapHeader)) {
      let snapSection = snapHeader;
      for (const item of activeSnapshot.slice(0, 8)) {
        const line = `\n- [${item.type}] ${item.source.hostName} / ${item.source.agent} / ${breakLongOpaqueTokens(item.source.threadTitle)} (${item.source.requestId || item.source.planId || item.source.threadId})`;
        if (!fits(body + snapSection + line)) break;
        snapSection += line;
      }
      body += snapSection;
    }
  }

  if (!fits(body)) {
    body = truncateToDualBudget(body, maxChars, maxBytes);
  }

  return { text: body, includedEvents, overflowEvents };
}

/**
 * Core Event Subscription & Cross-Host Routing Rule Engine.
 * Enforces owner authorization, 4-layer anti-loop, crash-safe pre-dispatch claim persistence,
 * burst coalescing with pre-dispatch resolution checks, and default `steer` dispatch.
 */
export class EventSubscriptionEngine {
  private readonly rulesFile: string;
  private readonly claimsFile: string;
  private readonly deliveriesFile: string;
  private readonly nowFn: () => Date;
  private readonly rules = new Map<string, EventSubscriptionRule>();
  private readonly createOpIndex = new Map<string, CreateOpRecord>();
  private readonly protectedDedupeKeys = new Map<string, Map<string, ProtectedDedupeEntry>>();
  private readonly retiredDedupeKeys = new Map<string, Map<string, string>>();
  private claims: DeliveryClaimRecord[] = [];
  private readonly testClaims = new Map<string, PersistedTestClaimRecord>();
  private readonly completedTestOps = new Map<string, CompletedTestOpSummary>();
  private readonly inFlightTests = new Map<string, InFlightTestEntry>();
  private deliveries: EventDeliveryRecord[] = [];
  private readonly queues = new Map<string, RulePendingQueue>();
  private suppressedFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribeLocal: () => void;
  private closed = false;

  constructor(private readonly options: EventSubscriptionEngineOptions) {
    makePrivateDirectorySync(options.directory);
    if (process.platform === 'win32') {
      protectWindowsStateDirectory(options.directory);
    }
    this.rulesFile = join(options.directory, 'rules-v1.json');
    this.claimsFile = join(options.directory, 'claims-v1.json');
    this.deliveriesFile = join(options.directory, 'deliveries-v1.json');
    this.nowFn = options.now ?? (() => new Date());

    this.loadFromDisk();
    this.recoverInterruptedClaimsOnBoot();
    this.unsubscribeLocal = options.attentionHub.onEvent((event) => {
      this.handleIncomingEvent(event);
    });
    this.syncRemoteSubscriptions();
  }

  private loadFromDisk(): void {
    const ruleDoc = safeReadJson<PersistedRulesFile>(this.rulesFile);
    if (ruleDoc && Array.isArray(ruleDoc.rules)) {
      for (const rule of ruleDoc.rules) {
        if (rule && typeof rule.id === 'string') {
          this.rules.set(rule.id, rule);
        }
      }
      if (ruleDoc.createOpIndex && typeof ruleDoc.createOpIndex === 'object') {
        for (const [k, v] of Object.entries(ruleDoc.createOpIndex)) {
          if (typeof v === 'string') {
            this.createOpIndex.set(k, { ruleId: v, callerKey: 'legacy', intentHash: '' });
          } else if (v && typeof v === 'object' && typeof v.ruleId === 'string') {
            this.createOpIndex.set(k, v);
          }
        }
      }
    }

    const claimDoc = safeReadJson<PersistedClaimsFile>(this.claimsFile);
    if (claimDoc) {
      if (Array.isArray(claimDoc.claims)) {
        this.claims = claimDoc.claims;
      }
      const eventKeyByDedupe = new Map<string, string>();
      for (const c of this.claims) {
        for (let i = 0; i < c.dedupeKeys.length; i++) {
          const dk = c.dedupeKeys[i];
          const ek = c.eventKeys[i];
          if (dk && ek) eventKeyByDedupe.set(dk, ek);
        }
      }
      if (claimDoc.protectedDedupeKeys && typeof claimDoc.protectedDedupeKeys === 'object') {
        for (const [ruleId, entries] of Object.entries(claimDoc.protectedDedupeKeys)) {
          if (!entries || typeof entries !== 'object') continue;
          const map = new Map<string, ProtectedDedupeEntry>();
          for (const [k, v] of Object.entries(entries)) {
            if (typeof v === 'string') {
              // Backward-compatible migration from legacy string tags
              map.set(k, {
                tag: v === 'seeded' ? 'seeded' : 'unknown',
                eventKey: eventKeyByDedupe.get(k) ?? '',
              });
            } else if (
              v &&
              typeof v === 'object' &&
              (v.tag === 'active' || v.tag === 'unknown' || v.tag === 'seeded')
            ) {
              map.set(k, {
                tag: v.tag,
                eventKey: typeof v.eventKey === 'string' ? v.eventKey : '',
                ...(typeof v.instanceId === 'string' ? { instanceId: v.instanceId } : {}),
              });
            }
          }
          this.protectedDedupeKeys.set(ruleId, map);
        }
      }
      if (claimDoc.retiredDedupeKeys && typeof claimDoc.retiredDedupeKeys === 'object') {
        for (const [ruleId, entries] of Object.entries(claimDoc.retiredDedupeKeys)) {
          if (!entries || typeof entries !== 'object') continue;
          const map = new Map<string, string>();
          for (const [k, v] of Object.entries(entries)) {
            if (typeof v === 'string') map.set(k, v);
          }
          this.retiredDedupeKeys.set(ruleId, map);
        }
      }
      if (claimDoc.testClaims && typeof claimDoc.testClaims === 'object') {
        for (const [k, v] of Object.entries(claimDoc.testClaims)) {
          if (v && typeof v === 'object' && typeof v.ruleId === 'string') {
            this.testClaims.set(k, v);
          }
        }
      }
      if (claimDoc.completedTestOps && typeof claimDoc.completedTestOps === 'object') {
        for (const [k, v] of Object.entries(claimDoc.completedTestOps)) {
          if (v && typeof v === 'object' && typeof v.ruleId === 'string') {
            this.completedTestOps.set(k, v);
          }
        }
      }
      if (claimDoc.testOpIndex && typeof claimDoc.testOpIndex === 'object') {
        for (const [k, v] of Object.entries(claimDoc.testOpIndex)) {
          if (v && typeof v === 'object' && !this.testClaims.has(k)) {
            this.testClaims.set(k, {
              clientOperationId: k,
              ruleId: v.ruleId,
              ruleUpdatedAt: '',
              callerKey: 'legacy',
              intentHash: '',
              deliveryId: v.delivery?.deliveryId ?? `dlv-test-${k.slice(0, 10)}`,
              operationId: v.delivery?.operationId ?? k,
              targetHostId: v.delivery?.targetHostId ?? this.options.hostId,
              targetAgent: v.delivery?.targetAgent ?? 'codex',
              targetThreadId: v.delivery?.targetThreadId ?? '',
              renderedPreview: v.renderedPreview,
              activeMatchingCount: v.activeMatchingCount,
              targetReachable: v.targetReachable,
              targetState: v.targetState ?? 'unknown',
              phase:
                v.delivery?.status === 'outcome_unknown'
                  ? 'outcome_unknown'
                  : v.delivery?.status === 'delivered'
                    ? 'delivered'
                    : 'failed',
              result: v,
              createdAt: v.delivery?.occurredAt ?? this.nowFn().toISOString(),
              updatedAt: v.delivery?.finishedAt ?? this.nowFn().toISOString(),
            });
          }
        }
      }
    }

    const delDoc = safeReadJson<PersistedDeliveriesFile>(this.deliveriesFile);
    if (delDoc && Array.isArray(delDoc.deliveries)) {
      this.deliveries = delDoc.deliveries;
    }
    this.refreshAllRuleLastDeliveries();
  }

  private recoverInterruptedClaimsOnBoot(): void {
    const nowIso = this.nowFn().toISOString();
    let changed = false;
    for (const claim of this.claims) {
      if (claim.phase === 'sending') {
        // Never blindly replay a pre-crash in-flight write: seal as outcome_unknown & keep keys protected.
        claim.phase = 'outcome_unknown';
        claim.updatedAt = nowIso;
        for (let i = 0; i < claim.dedupeKeys.length; i++) {
          const dk = claim.dedupeKeys[i]!;
          const ek = claim.eventKeys[i] ?? '';
          const existing = this.protectedDedupeKeys.get(claim.ruleId)?.get(dk);
          this.markDedupeProtected(claim.ruleId, dk, {
            tag: 'unknown',
            eventKey: existing?.eventKey || ek,
            ...(existing?.instanceId ? { instanceId: existing.instanceId } : {}),
          });
        }
        changed = true;
      }
    }
    for (const tc of this.testClaims.values()) {
      if (tc.phase === 'sending') {
        tc.phase = 'outcome_unknown';
        tc.updatedAt = nowIso;
        const unknownDelivery: EventDeliveryRecord = {
          deliveryId: tc.deliveryId,
          ruleId: tc.ruleId,
          operationId: tc.operationId,
          ...(tc.compensationOperationId
            ? { compensationOperationId: tc.compensationOperationId }
            : {}),
          status: 'outcome_unknown',
          requestedMode: 'steer',
          deliveryPhase: 'outcome_unknown',
          targetHostId: tc.targetHostId,
          targetAgent: tc.targetAgent,
          targetThreadId: tc.targetThreadId,
          eventKeys: [`test-${tc.clientOperationId.slice(0, 12)}`],
          eventSummary: '[测试事件] 进程重启前发送未决',
          errorCode: 'TEST_INTERRUPTED_OUTCOME_UNKNOWN',
          errorMessage: '发送过程中 Host 重启，结果未知，严禁自动重放',
          occurredAt: tc.createdAt,
          finishedAt: nowIso,
        };
        tc.result = {
          ruleId: tc.ruleId,
          dryRun: false,
          clientOperationId: tc.clientOperationId,
          targetReachable: tc.targetReachable,
          targetState: tc.targetState,
          renderedPreview: tc.renderedPreview,
          activeMatchingCount: tc.activeMatchingCount,
          delivery: unknownDelivery,
          errorCode: unknownDelivery.errorCode!,
          errorMessage: unknownDelivery.errorMessage!,
        };
        changed = true;
      }
    }
    if (changed) {
      this.persistClaims();
    }
  }

  private persistRules(): void {
    const doc: PersistedRulesFile = {
      version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
      rules: [...this.rules.values()],
      createOpIndex: Object.fromEntries(this.createOpIndex.entries()),
    };
    writePrivateJsonAtomic(this.rulesFile, doc);
  }

  private buildCompactedClaimsCandidate(): DeliveryClaimRecord[] {
    // Pure candidate snapshot (does NOT mutate this.claims until disk write succeeds!)
    const durablePending: DeliveryClaimRecord[] = [];
    const completed: DeliveryClaimRecord[] = [];
    for (const c of this.claims) {
      if (c.phase === 'sending' || c.phase === 'outcome_unknown') {
        durablePending.push(c);
      } else {
        completed.push(c);
      }
    }
    return [...durablePending, ...completed.slice(-MAX_COMPLETED_CLAIMS)];
  }

  private buildCompactedTestClaimsCandidate(): {
    entries: [string, PersistedTestClaimRecord][];
    evictedCompleted: [string, CompletedTestOpSummary][];
  } {
    const durable: [string, PersistedTestClaimRecord][] = [];
    const completed: [string, PersistedTestClaimRecord][] = [];
    for (const entry of this.testClaims.entries()) {
      if (entry[1].phase === 'sending' || entry[1].phase === 'outcome_unknown') {
        durable.push(entry);
      } else {
        completed.push(entry);
      }
    }
    const overflowCount = Math.max(0, completed.length - MAX_COMPLETED_TEST_CLAIMS);
    const evictedCompleted: [string, CompletedTestOpSummary][] = completed
      .slice(0, overflowCount)
      .map(([k, tc]) => [
        k,
        {
          ruleId: tc.ruleId,
          callerKey: tc.callerKey,
          intentHash: tc.intentHash,
          deliveryId: tc.deliveryId,
          operationId: tc.operationId,
          status:
            tc.result?.delivery?.status ?? (tc.phase === 'delivered' ? 'delivered' : 'failed'),
          finishedAt: tc.updatedAt,
        },
      ]);
    const entries = [...durable, ...completed.slice(-MAX_COMPLETED_TEST_CLAIMS)];
    return { entries, evictedCompleted };
  }

  private persistClaims(): void {
    const protectedObj: Record<string, Record<string, ProtectedDedupeEntry>> = {};
    for (const [ruleId, map] of this.protectedDedupeKeys.entries()) {
      if (!this.rules.has(ruleId)) continue;
      protectedObj[ruleId] = Object.fromEntries(map.entries());
    }
    const retiredObj: Record<string, Record<string, string>> = {};
    const retiredCompacted = new Map<string, Map<string, string>>();
    for (const [ruleId, map] of this.retiredDedupeKeys.entries()) {
      if (!this.rules.has(ruleId)) continue;
      const entries = [...map.entries()].sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]));
      const bounded = entries.slice(0, MAX_RETIRED_DEDUPE_KEYS_PER_RULE);
      if (entries.length > MAX_RETIRED_DEDUPE_KEYS_PER_RULE) {
        retiredCompacted.set(ruleId, new Map(bounded));
      }
      retiredObj[ruleId] = Object.fromEntries(bounded);
    }
    const claimsCandidate = this.buildCompactedClaimsCandidate();
    const testCandidate = this.buildCompactedTestClaimsCandidate();
    const completedTestOpsCandidate = new Map(this.completedTestOps);
    for (const [k, summary] of testCandidate.evictedCompleted) {
      completedTestOpsCandidate.set(k, summary);
    }
    const doc: PersistedClaimsFile = {
      version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
      protectedDedupeKeys: protectedObj,
      retiredDedupeKeys: retiredObj,
      claims: claimsCandidate,
      testClaims: Object.fromEntries(testCandidate.entries),
      completedTestOps: Object.fromEntries(completedTestOpsCandidate.entries()),
    };
    // Transactional: write to disk FIRST, commit in-memory compaction ONLY after rename succeeds!
    writePrivateJsonAtomic(this.claimsFile, doc);
    this.claims = claimsCandidate;
    for (const [ruleId, boundedMap] of retiredCompacted.entries()) {
      this.retiredDedupeKeys.set(ruleId, boundedMap);
    }
    if (testCandidate.evictedCompleted.length > 0) {
      for (const [k, summary] of testCandidate.evictedCompleted) {
        this.completedTestOps.set(k, summary);
      }
      this.testClaims.clear();
      for (const [k, v] of testCandidate.entries) this.testClaims.set(k, v);
    }
  }

  private persistDeliveriesNow(): void {
    const grouped = new Map<string, EventDeliveryRecord[]>();
    for (const d of this.deliveries) {
      const list = grouped.get(d.ruleId) ?? [];
      list.push(d);
      grouped.set(d.ruleId, list);
    }
    const kept: EventDeliveryRecord[] = [];
    for (const list of grouped.values()) {
      list.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
      kept.push(...list.slice(0, EVENT_SUBSCRIPTION_MAX_DELIVERIES_PER_RULE));
    }
    kept.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    this.deliveries = kept;
    writePrivateJsonAtomic(this.deliveriesFile, {
      version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
      deliveries: kept,
    } satisfies PersistedDeliveriesFile);
  }

  private scheduleDeliveriesPersist(): void {
    if (this.closed || this.suppressedFlushTimer) return;
    this.suppressedFlushTimer = setTimeout(() => {
      this.suppressedFlushTimer = null;
      try {
        this.persistDeliveriesNow();
      } catch {
        /* best-effort */
      }
    }, SUPPRESSED_FLUSH_INTERVAL_MS);
    this.suppressedFlushTimer.unref?.();
  }

  private refreshAllRuleLastDeliveries(): void {
    for (const rule of this.rules.values()) {
      const latest = this.deliveries
        .filter((d) => d.ruleId === rule.id)
        .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0];
      rule.lastDelivery = latest ?? null;
    }
  }

  private markDedupeProtected(
    ruleId: string,
    dedupeKey: string,
    entry: ProtectedDedupeEntry,
  ): void {
    let map = this.protectedDedupeKeys.get(ruleId);
    if (!map) {
      map = new Map();
      this.protectedDedupeKeys.set(ruleId, map);
    }
    map.set(dedupeKey, entry);
  }

  private addRetiredDedupeKey(ruleId: string, dedupeKey: string, nowIso: string): void {
    let retired = this.retiredDedupeKeys.get(ruleId);
    if (!retired) {
      retired = new Map();
      this.retiredDedupeKeys.set(ruleId, retired);
    }
    retired.set(dedupeKey, nowIso);
  }

  private isDedupeSeen(ruleId: string, dedupeKey: string): boolean {
    if (this.protectedDedupeKeys.get(ruleId)?.has(dedupeKey)) return true;
    if (this.retiredDedupeKeys.get(ruleId)?.has(dedupeKey)) return true;
    return false;
  }

  private hasProtectedUnknownForEventKey(
    ruleId: string,
    eventKey: string,
    instanceId?: string,
  ): boolean {
    const prot = this.protectedDedupeKeys.get(ruleId);
    if (prot) {
      for (const entry of prot.values()) {
        if (entry.tag !== 'unknown' || entry.eventKey !== eventKey) continue;
        // Astra P1-14: If both old unknown entry and incoming event carry distinct instanceIds
        // (i.e. genuinely resolved and re-opened), do NOT suppress the new open instance.
        if (instanceId && entry.instanceId && entry.instanceId !== instanceId) continue;
        return true;
      }
    }
    if (!instanceId) {
      return this.claims.some(
        (c) =>
          c.ruleId === ruleId &&
          (c.phase === 'sending' || c.phase === 'outcome_unknown') &&
          c.eventKeys.includes(eventKey),
      );
    }
    return false;
  }

  private hasAnyProtectedActiveOrSeededForEventKey(
    ruleId: string,
    eventKey: string,
    instanceId?: string,
  ): boolean {
    const prot = this.protectedDedupeKeys.get(ruleId);
    if (!prot) return false;
    for (const entry of prot.values()) {
      if (entry.eventKey !== eventKey) continue;
      if (instanceId && entry.instanceId && entry.instanceId !== instanceId) continue;
      return true;
    }
    return false;
  }

  /**
   * Retires ONLY the specific resolved item's active/seeded dedupe keys,
   * NEVER disturbing sibling items in the same batch and NEVER retiring `unknown` entries.
   */
  private retireDedupeKeysForResolvedEvent(eventKey: string, instanceId?: string): void {
    const nowIso = this.nowFn().toISOString();
    let changed = false;
    for (const rule of this.rules.values()) {
      const prot = this.protectedDedupeKeys.get(rule.id);
      if (!prot) continue;
      for (const [dk, entry] of [...prot.entries()]) {
        if (entry.eventKey !== eventKey) continue;
        if (entry.tag === 'unknown') continue; // NEVER retire outcome_unknown / sending!
        if (instanceId && entry.instanceId && entry.instanceId !== instanceId) continue;
        prot.delete(dk);
        if (entry.tag === 'active') {
          this.addRetiredDedupeKey(rule.id, dk, nowIso);
        }
        changed = true;
      }
    }
    if (changed) {
      try {
        this.persistClaims();
      } catch {
        /* best-effort on resolution retirement */
      }
    }
  }

  private seedActiveBaselineForRule(rule: EventSubscriptionRule): void {
    const allActive = this.collectAllActiveItems();
    let changed = false;
    for (const item of allActive) {
      if (!matchesRuleSourceScope(rule, this.options.hostId, item.source)) continue;
      const dk = computeDeliveryDedupeKey(
        rule.id,
        item.eventKey,
        'opened',
        item.transitionSeq,
        item.instanceId,
      );
      if (!this.isDedupeSeen(rule.id, dk)) {
        this.markDedupeProtected(rule.id, dk, {
          tag: 'seeded',
          eventKey: item.eventKey,
          ...(item.instanceId ? { instanceId: item.instanceId } : {}),
        });
        changed = true;
      }
    }
    if (changed) {
      this.persistClaims();
    }
  }

  private assertCallerCanManageRule(
    caller: EventSubscriptionCallerContext,
    ruleSpec: { match: EventMatchSpec; handler: EventSubscriptionRule['handler'] },
    existingOwner?: EventSubscriptionOwnerBinding | null,
  ): void {
    if (caller.isLocalOwner) return;
    if (!caller.publicKeySha256) {
      throw new RuntimeError(403, '缺少已认证设备身份', 'AGENT_SCOPE_FORBIDDEN');
    }
    if (existingOwner && existingOwner.publicKeySha256 !== caller.publicKeySha256) {
      throw new RuntimeError(403, '无权修改其他设备创建的事件订阅规则', 'RULE_OWNER_MISMATCH');
    }
    if (existingOwner === null) {
      throw new RuntimeError(
        403,
        '受限配对设备无权修改本机所有者创建的规则',
        'RULE_OWNER_MISMATCH',
      );
    }
    // Prevent Confused Deputy: restricted devices may ONLY manage self -> self rules without easywork.
    const selfOnlyHosts =
      ruleSpec.match.hosts === 'self' ||
      (Array.isArray(ruleSpec.match.hosts) &&
        ruleSpec.match.hosts.length > 0 &&
        ruleSpec.match.hosts.every((h) => h === 'self' || h === this.options.hostId));
    if (!selfOnlyHosts) {
      throw new RuntimeError(
        403,
        '受限配对设备仅可配置本机事件源（match.hosts 须为 self），禁止委托订阅第三方主机',
        'AGENT_SCOPE_FORBIDDEN',
      );
    }
    const targetHostId =
      ruleSpec.handler.hostId === 'self' ? this.options.hostId : ruleSpec.handler.hostId;
    if (targetHostId !== this.options.hostId) {
      throw new RuntimeError(
        403,
        '受限配对设备仅可配置本机处理目标（handler.hostId 须为 self），禁止跨机代发',
        'AGENT_SCOPE_FORBIDDEN',
      );
    }
    const allowed = new Set(caller.allowedAgents ?? []);
    if (ruleSpec.handler.agent === 'easywork' || !allowed.has(ruleSpec.handler.agent)) {
      throw new RuntimeError(
        403,
        `当前设备授权未开放目标客户端 ${ruleSpec.handler.agent}`,
        'AGENT_SCOPE_FORBIDDEN',
      );
    }
    if (ruleSpec.match.agents.length === 0) {
      if (!allowed.has('codex') || !allowed.has('antigravity')) {
        throw new RuntimeError(
          403,
          '受限设备授权仅覆盖部分客户端，match.agents 必须显式限定在授权范围内',
          'AGENT_SCOPE_FORBIDDEN',
        );
      }
    } else {
      for (const a of ruleSpec.match.agents) {
        if (a === 'easywork' || !allowed.has(a)) {
          throw new RuntimeError(403, `当前设备授权未开放监听客户端 ${a}`, 'AGENT_SCOPE_FORBIDDEN');
        }
      }
    }
  }

  private assertCallerCanReadRule(
    caller: EventSubscriptionCallerContext,
    rule: EventSubscriptionRule,
  ): boolean {
    if (caller.isLocalOwner) return true;
    if (!caller.publicKeySha256) return false;
    // Always enforce current device scope (even for own rules after grant scope downgrade)
    const allowed = new Set(caller.allowedAgents ?? []);
    const selfOnly =
      (rule.match.hosts === 'self' ||
        (Array.isArray(rule.match.hosts) &&
          rule.match.hosts.every((h) => h === 'self' || h === this.options.hostId))) &&
      (rule.handler.hostId === 'self' || rule.handler.hostId === this.options.hostId);
    if (!selfOnly) return false;
    if (rule.handler.agent === 'easywork' || !allowed.has(rule.handler.agent)) return false;
    if (rule.match.agents.length === 0) return allowed.has('codex') && allowed.has('antigravity');
    return rule.match.agents.every((a) => a !== 'easywork' && allowed.has(a));
  }

  private isRuleOwnerValid(rule: EventSubscriptionRule): boolean {
    if (!rule.ownerBinding || !this.options.verifyOwnerBinding) return true;
    try {
      return this.options.verifyOwnerBinding(rule.ownerBinding, rule);
    } catch {
      return false;
    }
  }

  needsLocalObservation(agent: HubEventAgent): boolean {
    for (const rule of this.rules.values()) {
      if (!rule.enabled) continue;
      if (!this.isRuleOwnerValid(rule)) continue;
      const watchesLocal =
        rule.match.hosts === 'self' ||
        rule.match.hosts === 'all_paired' ||
        rule.match.hosts.includes('self') ||
        rule.match.hosts.includes(this.options.hostId);
      if (!watchesLocal) continue;
      if (rule.match.agents.length === 0 || rule.match.agents.includes(agent)) {
        return true;
      }
    }
    return false;
  }

  syncRemoteSubscriptions(): void {
    let allPaired = false;
    const explicitHostIds = new Set<string>();
    for (const rule of this.rules.values()) {
      if (!rule.enabled) continue;
      if (!this.isRuleOwnerValid(rule)) continue;
      if (rule.match.hosts === 'all_paired') {
        allPaired = true;
      } else if (Array.isArray(rule.match.hosts)) {
        for (const h of rule.match.hosts) {
          if (h !== 'self' && h !== this.options.hostId) {
            explicitHostIds.add(h);
          }
        }
      }
    }
    this.options.remoteSubscriber.setSubscriptions({ allPaired, explicitHostIds });
  }

  onDeviceRevoked(publicKeySha256: string): void {
    const prevEnabled = new Map<string, { enabled: boolean; updatedAt: string }>();
    const nowIso = this.nowFn().toISOString();
    for (const rule of this.rules.values()) {
      if (rule.ownerBinding?.publicKeySha256 === publicKeySha256) {
        this.clearRulePendingQueue(rule.id);
        if (rule.enabled) {
          prevEnabled.set(rule.id, { enabled: rule.enabled, updatedAt: rule.updatedAt });
          rule.enabled = false;
          rule.updatedAt = nowIso;
        }
      }
    }
    if (prevEnabled.size > 0) {
      try {
        this.persistRules();
      } catch {
        // Keep disabled in memory for fail-closed revocation safety even if disk write fails
      }
      this.syncRemoteSubscriptions();
    }
  }

  private clearRulePendingQueue(ruleId: string): void {
    const q = this.queues.get(ruleId);
    if (!q) return;
    if (q.timer) {
      clearTimeout(q.timer);
      q.timer = null;
    }
    q.events = [];
    q.busyRetries = 0;
    q.nextDelayOverrideMs = null;
  }

  listRules(
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): EventSubscriptionsListResult {
    const visibleRules = [...this.rules.values()]
      .filter((r) => this.assertCallerCanReadRule(caller, r))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

    const localItems = this.options.attentionHub.listActiveItems(
      caller.isLocalOwner ? null : (caller.allowedAgents ?? []),
    );
    const sources: EventSourceConnectionStatus[] = [
      {
        hostId: this.options.hostId,
        hostName: this.options.hostName,
        isLocal: true,
        state: 'connected',
        activeAttentionCount: localItems.length,
      },
      ...(caller.isLocalOwner ? this.options.remoteSubscriber.getConnectionStatuses() : []),
    ];
    const remoteCount = caller.isLocalOwner
      ? this.options.remoteSubscriber.listRemoteActiveItems().length
      : 0;

    return {
      version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
      hostId: this.options.hostId,
      hostName: this.options.hostName,
      engineState: this.closed ? 'stopped' : 'running',
      checkedAt: this.nowFn().toISOString(),
      sources,
      activeAttentionCount: localItems.length + remoteCount,
      rules: visibleRules,
    };
  }

  getRule(
    ruleId: string,
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): EventSubscriptionRule {
    if (!isValidEventSubscriptionRuleId(ruleId)) {
      throw new RuntimeError(400, '无效的规则 ID', 'INVALID_RULE_ID');
    }
    const rule = this.rules.get(ruleId);
    if (!rule) {
      throw new RuntimeError(404, '未找到指定的事件订阅规则', 'EVENT_SUBSCRIPTION_NOT_FOUND');
    }
    if (!this.assertCallerCanReadRule(caller, rule)) {
      throw new RuntimeError(403, '无权访问该事件订阅规则', 'AGENT_SCOPE_FORBIDDEN');
    }
    return rule;
  }

  createRule(
    rawInput: CreateEventSubscriptionInput,
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): EventSubscriptionRule {
    let input: ReturnType<typeof parseCreateEventSubscriptionInput>;
    try {
      input = parseCreateEventSubscriptionInput(rawInput);
    } catch (err) {
      if (err instanceof EventSubscriptionValidationError) {
        throw new RuntimeError(400, err.message, err.code);
      }
      throw err;
    }

    const callerKey = callerIdentityKey(caller);
    const intentHash = sha256Hex(
      JSON.stringify({
        name: input.name,
        description: input.description ?? null,
        enabled: input.enabled,
        match: input.match,
        handler: input.handler,
        delivery: input.delivery,
      }),
    );

    if (input.clientOperationId) {
      const existingOp = this.createOpIndex.get(input.clientOperationId);
      if (existingOp) {
        if (existingOp.callerKey !== 'legacy' && existingOp.callerKey !== callerKey) {
          throw new RuntimeError(
            409,
            'clientOperationId 已被其他调用方占用',
            'OPERATION_ID_CONFLICT',
          );
        }
        if (existingOp.intentHash && existingOp.intentHash !== intentHash) {
          throw new RuntimeError(
            409,
            '相同 clientOperationId 不允许绑定不同规则参数，请更换新的操作 ID',
            'OPERATION_ID_CONFLICT',
          );
        }
        if (existingOp.deleted || !this.rules.has(existingOp.ruleId)) {
          throw new RuntimeError(
            409,
            '该 clientOperationId 对应的规则已删除，禁止重复创建，请使用新的操作 ID',
            'OPERATION_ID_CONFLICT',
          );
        }
        return this.getRule(existingOp.ruleId, caller);
      }
    }
    if (this.rules.size >= EVENT_SUBSCRIPTION_MAX_RULES) {
      throw new RuntimeError(
        409,
        `事件订阅规则数量已达上限（${EVENT_SUBSCRIPTION_MAX_RULES} 条）`,
        'EVENT_SUBSCRIPTION_LIMIT_REACHED',
      );
    }
    this.assertCallerCanManageRule(caller, { match: input.match, handler: input.handler });
    const nowIso = this.nowFn().toISOString();
    const ownerBinding: EventSubscriptionOwnerBinding | null = caller.isLocalOwner
      ? null
      : {
          publicKeySha256: caller.publicKeySha256!,
          ...(caller.grantId ? { grantId: caller.grantId } : {}),
          expiresAt: caller.expiresAt ?? null,
        };
    const rule: EventSubscriptionRule = {
      id: `evt-${randomUUID().slice(0, 12)}`,
      hostId: this.options.hostId,
      hostName: this.options.hostName,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      enabled: input.enabled,
      match: input.match,
      handler: input.handler,
      delivery: input.delivery,
      ownerBinding,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(input.enabled ? { enabledAt: nowIso } : {}),
      lastDelivery: null,
    };

    // Transactional disk-before-publish: roll back in-memory maps if persistRules fails
    this.rules.set(rule.id, rule);
    if (input.clientOperationId) {
      this.createOpIndex.set(input.clientOperationId, {
        ruleId: rule.id,
        callerKey,
        intentHash,
      });
    }
    try {
      this.persistRules();
    } catch (err) {
      this.rules.delete(rule.id);
      if (input.clientOperationId) this.createOpIndex.delete(input.clientOperationId);
      throw err;
    }

    if (rule.enabled) {
      try {
        this.seedActiveBaselineForRule(rule);
      } catch {
        /* best-effort baseline seed */
      }
    }
    this.syncRemoteSubscriptions();
    return rule;
  }

  updateRule(
    ruleId: string,
    rawPatch: UpdateEventSubscriptionInput,
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): EventSubscriptionRule {
    const existing = this.getRule(ruleId, caller);
    let patch: ReturnType<typeof parseUpdateEventSubscriptionInput>;
    try {
      patch = parseUpdateEventSubscriptionInput(rawPatch);
    } catch (err) {
      if (err instanceof EventSubscriptionValidationError) {
        throw new RuntimeError(400, err.message, err.code);
      }
      throw err;
    }
    const nextMatch: EventMatchSpec = {
      ...existing.match,
      ...(patch.match ?? {}),
    };
    const nextHandler: EventSubscriptionRule['handler'] = {
      ...existing.handler,
      ...(patch.handler ?? {}),
    };
    if (nextHandler.sessionMode === 'new') {
      nextHandler.threadId = '';
    } else if (!nextHandler.threadId?.trim()) {
      throw new RuntimeError(
        400,
        '指定目标对话模式下 handler.threadId 不能为空',
        'INVALID_EVENT_SUBSCRIPTION_INPUT',
      );
    }
    if (patch.handler?.promptTemplate === '') {
      delete nextHandler.promptTemplate;
    }
    const nextDelivery = {
      ...existing.delivery,
      ...(patch.delivery ?? {}),
    };
    this.assertCallerCanManageRule(
      caller,
      { match: nextMatch, handler: nextHandler },
      existing.ownerBinding ?? null,
    );

    const nowIso = this.nowFn().toISOString();
    const wasDisabled = !existing.enabled;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const updated: EventSubscriptionRule = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description === null
        ? {}
        : patch.description !== undefined
          ? { description: patch.description }
          : existing.description
            ? { description: existing.description }
            : {}),
      enabled: nextEnabled,
      match: nextMatch,
      handler: nextHandler,
      delivery: nextDelivery,
      updatedAt: nowIso,
      ...(wasDisabled && nextEnabled
        ? { enabledAt: nowIso }
        : existing.enabledAt
          ? { enabledAt: existing.enabledAt }
          : {}),
    };
    if (patch.description === null) {
      delete updated.description;
    }

    // Transactional disk-before-publish
    this.rules.set(ruleId, updated);
    try {
      this.persistRules();
    } catch (err) {
      this.rules.set(ruleId, existing);
      throw err;
    }

    this.clearRulePendingQueue(ruleId);
    if (wasDisabled && nextEnabled) {
      try {
        this.seedActiveBaselineForRule(updated);
      } catch {
        /* best-effort baseline seed */
      }
    }
    this.syncRemoteSubscriptions();
    return updated;
  }

  setRuleEnabled(
    ruleId: string,
    enabled: boolean,
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): EventSubscriptionRule {
    return this.updateRule(ruleId, { enabled }, caller);
  }

  deleteRule(
    ruleId: string,
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): { deleted: boolean; ruleId: string } {
    const existing = this.getRule(ruleId, caller);
    this.assertCallerCanManageRule(
      caller,
      { match: existing.match, handler: existing.handler },
      existing.ownerBinding ?? null,
    );

    // Mark createOpIndex tombstones before persisting
    const touchedOps: [string, CreateOpRecord][] = [];
    for (const [opId, rec] of this.createOpIndex.entries()) {
      if (rec.ruleId === ruleId && !rec.deleted) {
        touchedOps.push([opId, { ...rec }]);
        this.createOpIndex.set(opId, { ...rec, deleted: true });
      }
    }

    this.rules.delete(ruleId);
    try {
      this.persistRules();
    } catch (err) {
      this.rules.set(ruleId, existing);
      for (const [opId, prev] of touchedOps) this.createOpIndex.set(opId, prev);
      throw err;
    }

    this.clearRulePendingQueue(ruleId);
    this.queues.delete(ruleId);
    this.protectedDedupeKeys.delete(ruleId);
    this.retiredDedupeKeys.delete(ruleId);
    this.deliveries = this.deliveries.filter((d) => d.ruleId !== ruleId);
    try {
      this.persistClaims();
    } catch {
      /* best-effort cleanup */
    }
    try {
      this.persistDeliveriesNow();
    } catch {
      /* best-effort cleanup */
    }
    this.syncRemoteSubscriptions();
    return { deleted: true, ruleId };
  }

  listDeliveries(
    options: { ruleId?: string; limit?: number; offset?: number } = {},
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): EventDeliveriesListResult {
    const visibleRuleIds = new Set(
      [...this.rules.values()]
        .filter((r) => this.assertCallerCanReadRule(caller, r))
        .map((r) => r.id),
    );
    if (options.ruleId && !visibleRuleIds.has(options.ruleId)) {
      if (this.rules.has(options.ruleId)) {
        throw new RuntimeError(403, '无权查看该规则的投递记录', 'AGENT_SCOPE_FORBIDDEN');
      }
      throw new RuntimeError(404, '未找到指定规则', 'EVENT_SUBSCRIPTION_NOT_FOUND');
    }
    const filtered = this.deliveries
      .filter(
        (d) => visibleRuleIds.has(d.ruleId) && (!options.ruleId || d.ruleId === options.ruleId),
      )
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.max(1, Math.min(100, options.limit ?? 20));
    const page = filtered.slice(offset, offset + limit);
    return {
      ruleId: options.ruleId ?? null,
      total: filtered.length,
      offset,
      limit,
      hasMore: offset + page.length < filtered.length,
      deliveries: page,
    };
  }

  async testRule(
    ruleId: string,
    options: { dryRun?: boolean; clientOperationId?: string } = {},
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): Promise<TestEventSubscriptionResult> {
    const rule = this.getRule(ruleId, caller);
    this.assertCallerCanManageRule(
      caller,
      { match: rule.match, handler: rule.handler },
      rule.ownerBinding ?? null,
    );
    const dryRun = options.dryRun !== false;
    const rawOpId = options.clientOperationId?.trim();
    if (rawOpId !== undefined && !UUID_RE.test(rawOpId)) {
      throw new RuntimeError(400, 'clientOperationId 必须为标准 UUID 格式', 'INVALID_OPERATION_ID');
    }

    const opId = rawOpId ? rawOpId.toLowerCase() : randomUUID();
    const callerKey = callerIdentityKey(caller);
    const targetHostId = this.options.dispatcher.resolveTargetHostId(rule.handler.hostId);

    // Deterministic sample event & deliveryId bound to (ruleId, opId) so retries produce identical payload sha256
    const deterministicSeed = sha256Hex(`event-test:${ruleId}:${opId}`);
    const deliveryId = `dlv-test-${deterministicSeed.slice(0, 10)}`;
    const sampleEvent: HubEventRecord = {
      version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
      eventKey: `test-${deterministicSeed.slice(10, 22)}`,
      instanceId: `test-inst-${deterministicSeed.slice(22, 34)}`,
      seq: 0,
      epoch: 'event-test',
      transitionSeq: 1,
      category: 'attention',
      type: rule.match.eventTypes[0] ?? 'approval',
      phase: 'opened',
      occurredAt: rule.updatedAt,
      source: {
        hostId: this.options.hostId,
        hostName: this.options.hostName,
        agent: rule.match.agents[0] ?? 'codex',
        projectId: null,
        threadId: 'test-sample-thread',
        threadTitle: '事件路由试运行样本',
        requestId: 'test-req-1',
      },
      payload: {
        title: '事件订阅试运行验证消息',
        summary: '这是一条由事件订阅规则触发的测试验证消息，请忽略且无需执行任何操作。',
        decisions: ['accept', 'decline'],
      },
    };

    const matchingActive = this.collectAllActiveItems().filter((item) =>
      matchesRuleAttentionItem(rule, this.options.hostId, item),
    );
    const rendered = renderEventBatchMessage({
      rule,
      deliveryId,
      events: [sampleEvent],
      activeSnapshot: matchingActive,
      targetAgent: rule.handler.agent,
      isTest: true,
    });

    if (dryRun) {
      const probe = await this.options.dispatcher.probeTarget(rule.handler);
      const plan = this.options.dispatcher.resolveWireMode(rule.handler, probe);
      return {
        ruleId,
        dryRun: true,
        ...(rawOpId ? { clientOperationId: opId } : {}),
        targetReachable: probe.reachable && !probe.archived && probe.exists,
        targetState: probe.state,
        ...(plan.ok ? { resolvedMode: plan.mode } : {}),
        renderedPreview: rendered.text,
        activeMatchingCount: matchingActive.length,
        ...(!plan.ok ? { errorCode: plan.errorCode, errorMessage: plan.errorMessage } : {}),
      };
    }

    // Real test send (`dryRun: false`):
    // 1. Compute intentHash synchronously BEFORE any await.
    // 2. Check existing persisted testClaim & coalesce concurrent calls with same opId.
    const intentHash = sha256Hex(
      JSON.stringify({
        ruleId,
        ruleUpdatedAt: rule.updatedAt,
        targetHostId,
        sessionMode: rule.handler.sessionMode ?? 'existing',
        targetAgent: rule.handler.agent,
        targetThreadId: rule.handler.threadId,
        deliveryMode: rule.handler.deliveryMode,
      }),
    );

    const existingClaim = this.testClaims.get(opId);
    if (existingClaim) {
      if (existingClaim.callerKey !== 'legacy' && existingClaim.callerKey !== callerKey) {
        throw new RuntimeError(409, '该测试操作 ID 已被其他调用方使用', 'OPERATION_ID_CONFLICT');
      }
      if (
        existingClaim.ruleId !== ruleId ||
        (existingClaim.intentHash && existingClaim.intentHash !== intentHash)
      ) {
        throw new RuntimeError(
          409,
          '相同 clientOperationId 对应的规则或目标配置已变化，请使用新的操作 ID',
          'OPERATION_ID_CONFLICT',
        );
      }
      const inFlight = this.inFlightTests.get(opId);
      if (inFlight) return await inFlight.promise;
      if (existingClaim.result) return existingClaim.result;
    }

    const evictedSummary = this.completedTestOps.get(opId);
    if (evictedSummary) {
      if (evictedSummary.callerKey !== 'legacy' && evictedSummary.callerKey !== callerKey) {
        throw new RuntimeError(409, '该测试操作 ID 已被其他调用方使用', 'OPERATION_ID_CONFLICT');
      }
      if (
        evictedSummary.ruleId !== ruleId ||
        (evictedSummary.intentHash && evictedSummary.intentHash !== intentHash)
      ) {
        throw new RuntimeError(
          409,
          '相同 clientOperationId 已用于其他规则或意图，请使用新的操作 ID',
          'OPERATION_ID_CONFLICT',
        );
      }
      return {
        ruleId,
        dryRun: false,
        clientOperationId: opId,
        targetReachable: true,
        targetState: 'unknown',
        renderedPreview: rendered.text,
        activeMatchingCount: matchingActive.length,
        delivery: {
          deliveryId: evictedSummary.deliveryId,
          ruleId: evictedSummary.ruleId,
          operationId: evictedSummary.operationId,
          status: evictedSummary.status,
          requestedMode: rule.handler.deliveryMode,
          targetHostId,
          targetAgent: rule.handler.agent,
          targetThreadId: rule.handler.threadId,
          eventKeys: [sampleEvent.eventKey],
          eventSummary: '[测试事件] 历史已完成操作回执（不重发）',
          occurredAt: evictedSummary.finishedAt,
          finishedAt: evictedSummary.finishedAt,
        },
      };
    }

    const inFlightExisting = this.inFlightTests.get(opId);
    if (inFlightExisting) {
      if (
        inFlightExisting.callerKey !== callerKey ||
        inFlightExisting.ruleId !== ruleId ||
        inFlightExisting.intentHash !== intentHash
      ) {
        throw new RuntimeError(
          409,
          '相同 clientOperationId 正在执行其他规则或目标的试发，请更换操作 ID',
          'OPERATION_ID_CONFLICT',
        );
      }
      return await inFlightExisting.promise;
    }

    // Synchronously register in-flight entry (with caller/rule/intent binding) BEFORE first await
    const runPromise = (async (): Promise<TestEventSubscriptionResult> => {
      const probe = await this.options.dispatcher.probeTarget(rule.handler);
      const startedAt = this.nowFn().toISOString();
      const claim: PersistedTestClaimRecord = {
        clientOperationId: opId,
        ruleId,
        ruleUpdatedAt: rule.updatedAt,
        callerKey,
        intentHash,
        deliveryId,
        operationId: opId,
        targetHostId,
        targetAgent: rule.handler.agent,
        targetThreadId: rule.handler.threadId,
        renderedPreview: rendered.text,
        activeMatchingCount: matchingActive.length,
        targetReachable: probe.reachable && !probe.archived && probe.exists,
        targetState: probe.state,
        phase: 'sending',
        createdAt: startedAt,
        updatedAt: startedAt,
      };
      this.testClaims.set(opId, claim);
      try {
        this.persistClaims();
      } catch (err) {
        this.testClaims.delete(opId);
        throw new RuntimeError(
          500,
          `测试投递前认领落盘失败: ${err instanceof Error ? err.message : String(err)}`,
          'CLAIM_PERSIST_FAILED',
        );
      }

      const dispatchRes = await this.options.dispatcher.dispatch({
        handler: rule.handler,
        operationId: opId,
        text: rendered.text,
        ruleName: rule.name,
        precomputedProbe: probe,
        onBeforeCompensation: (info) => {
          claim.compensationOperationId = info.compensationOperationId;
          claim.updatedAt = this.nowFn().toISOString();
          this.persistClaims();
        },
      });
      const finishedAt = this.nowFn().toISOString();
      const record: EventDeliveryRecord = {
        deliveryId,
        ruleId,
        operationId: opId,
        ...(dispatchRes.compensationOperationId
          ? { compensationOperationId: dispatchRes.compensationOperationId }
          : {}),
        status: dispatchRes.status,
        requestedMode: dispatchRes.requestedMode,
        ...(dispatchRes.attemptedMode ? { attemptedMode: dispatchRes.attemptedMode } : {}),
        ...(dispatchRes.deliveryPhase ? { deliveryPhase: dispatchRes.deliveryPhase } : {}),
        ...(dispatchRes.fallbackReason ? { fallbackReason: dispatchRes.fallbackReason } : {}),
        targetHostId,
        targetAgent: rule.handler.agent,
        targetThreadId:
          dispatchRes.createdThreadId ||
          rule.handler.threadId ||
          (rule.handler.sessionMode === 'new' ? '(new)' : ''),
        eventKeys: [sampleEvent.eventKey],
        eventSummary: '[测试事件] 试运行投递',
        ...(dispatchRes.errorCode ? { errorCode: dispatchRes.errorCode } : {}),
        ...(dispatchRes.errorMessage ? { errorMessage: dispatchRes.errorMessage } : {}),
        occurredAt: startedAt,
        finishedAt,
      };
      this.recordDelivery(record, true);
      const out: TestEventSubscriptionResult = {
        ruleId,
        dryRun: false,
        clientOperationId: opId,
        targetReachable: probe.reachable && !probe.archived && probe.exists,
        targetState: probe.state,
        ...(dispatchRes.attemptedMode ? { resolvedMode: dispatchRes.attemptedMode } : {}),
        renderedPreview: rendered.text,
        activeMatchingCount: matchingActive.length,
        delivery: record,
        ...(dispatchRes.errorCode ? { errorCode: dispatchRes.errorCode } : {}),
        ...(dispatchRes.errorMessage ? { errorMessage: dispatchRes.errorMessage } : {}),
      };
      claim.phase =
        dispatchRes.status === 'delivered'
          ? 'delivered'
          : dispatchRes.status === 'outcome_unknown'
            ? 'outcome_unknown'
            : 'failed';
      claim.result = out;
      if (dispatchRes.createdThreadId) {
        claim.targetThreadId = dispatchRes.createdThreadId;
      }
      claim.updatedAt = finishedAt;
      try {
        this.persistClaims();
      } catch {
        /* keep original pre-dispatch claim on disk; never swallow result */
      }
      return out;
    })();

    this.inFlightTests.set(opId, { callerKey, ruleId, intentHash, promise: runPromise });
    try {
      return await runPromise;
    } finally {
      this.inFlightTests.delete(opId);
    }
  }

  /** Called by RemoteAttentionSubscriber on snapshot sync / resync. */
  handleRemoteSnapshotReconciled(params: {
    hostId: string;
    isInitialSync: boolean;
    items: readonly AttentionItemRecord[];
    newlyOpened: readonly AttentionItemRecord[];
    resolvedItems?: readonly AttentionItemRecord[];
  }): void {
    const nowIso = this.nowFn().toISOString();

    // Post-initial resync: retire items that vanished from remote snapshot and notify `resolved` subscribers
    if (!params.isInitialSync && Array.isArray(params.resolvedItems)) {
      for (const item of params.resolvedItems) {
        this.retireDedupeKeysForResolvedEvent(item.eventKey, item.instanceId);
        const resolvedEv: HubEventRecord = {
          version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
          eventKey: item.eventKey,
          ...(item.instanceId ? { instanceId: item.instanceId } : {}),
          seq: 0,
          epoch: 'remote-resync',
          transitionSeq: (item.transitionSeq ?? 1) + 1,
          category: 'attention',
          type: item.type,
          phase: 'resolved',
          occurredAt: nowIso,
          source: item.source,
          payload: item.payload,
        };
        for (const rule of this.rules.values()) {
          if (!rule.enabled) continue;
          if (!rule.match.phases.includes('resolved')) continue;
          this.evaluateRuleForEvent(rule, resolvedEv);
        }
      }
    }

    let claimsDirty = false;
    for (const item of params.newlyOpened) {
      const ev: HubEventRecord = {
        version: EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
        eventKey: item.eventKey,
        ...(item.instanceId ? { instanceId: item.instanceId } : {}),
        seq: 0,
        epoch: 'remote-resync',
        transitionSeq: item.transitionSeq ?? 1,
        category: 'attention',
        type: item.type,
        phase: 'opened',
        occurredAt: item.openedAt || nowIso,
        source: item.source,
        payload: item.payload,
      };
      if (params.isInitialSync) {
        for (const rule of this.rules.values()) {
          if (!rule.enabled) continue;
          if (!matchesRuleSourceScope(rule, this.options.hostId, ev.source)) continue;
          const dk = computeDeliveryDedupeKey(
            rule.id,
            ev.eventKey,
            ev.phase,
            ev.transitionSeq,
            ev.instanceId,
          );
          // P0-01: Never synthesize a second `opened` if this exact instance is already seen OR
          // if an active/unknown claim already exists for this eventKey (handles legacy source snapshots without instanceId).
          if (
            this.isDedupeSeen(rule.id, dk) ||
            this.hasProtectedUnknownForEventKey(rule.id, ev.eventKey, ev.instanceId) ||
            this.hasAnyProtectedActiveOrSeededForEventKey(rule.id, ev.eventKey, ev.instanceId)
          ) {
            continue;
          }
          const itemMs = Date.parse(item.openedAt);
          const baselineMs = Date.parse(rule.enabledAt ?? rule.createdAt);
          if (Number.isFinite(itemMs) && Number.isFinite(baselineMs) && itemMs < baselineMs) {
            this.markDedupeProtected(rule.id, dk, {
              tag: 'seeded',
              eventKey: ev.eventKey,
              ...(ev.instanceId ? { instanceId: ev.instanceId } : {}),
            });
            claimsDirty = true;
          } else {
            this.evaluateRuleForEvent(rule, ev);
          }
        }
      } else {
        this.handleIncomingEvent(ev);
      }
    }
    if (claimsDirty) {
      try {
        this.persistClaims();
      } catch {
        /* best-effort baseline persist */
      }
    }
  }

  handleIncomingEvent(event: HubEventRecord): void {
    if (this.closed) return;
    if (event.phase === 'resolved') {
      this.retireDedupeKeysForResolvedEvent(event.eventKey, event.instanceId);
    }
    for (const rule of this.rules.values()) {
      if (!rule.enabled) continue;
      this.evaluateRuleForEvent(rule, event);
    }
  }

  private collectEnabledHandlerCoords(): Set<string> {
    const coords = new Set<string>();
    for (const rule of this.rules.values()) {
      if (!rule.enabled) continue;
      if (rule.handler.sessionMode === 'new' || !rule.handler.threadId) continue;
      const targetHostId = this.options.dispatcher.resolveTargetHostId(rule.handler.hostId);
      coords.add(JSON.stringify([targetHostId, rule.handler.agent, rule.handler.threadId]));
    }
    return coords;
  }

  private evaluateRuleForEvent(rule: EventSubscriptionRule, event: HubEventRecord): void {
    if (!rule.match.eventTypes.includes(event.type)) return;
    if (!rule.match.phases.includes(event.phase)) return;
    if (!matchesRuleSourceScope(rule, this.options.hostId, event.source)) return;

    // Continuous owner authorization check (including live scope & expiry) before enqueueing
    if (!this.isRuleOwnerValid(rule)) {
      this.recordSuppressedDelivery(
        rule,
        [event],
        'suppressed_owner_revoked',
        '规则所有者授权已失效、过期或越出当前客户端范围',
      );
      return;
    }

    // Layer 1 anti-loop: absolute self-loop block (cannot be disabled)
    const targetHostId = this.options.dispatcher.resolveTargetHostId(rule.handler.hostId);
    if (
      rule.handler.sessionMode !== 'new' &&
      rule.handler.threadId &&
      event.source.hostId === targetHostId &&
      event.source.agent === rule.handler.agent &&
      event.source.threadId === rule.handler.threadId
    ) {
      this.recordSuppressedDelivery(
        rule,
        [event],
        'suppressed_self_loop',
        '已拦截目标总控对话自身事件',
      );
      return;
    }

    // Layer 2 anti-loop: same-host handler auto-exclusion + cross-host hop=1 fence (applies to ALL event types!)
    if (!rule.match.allowChainingFromHandlers) {
      const sourceCoord = JSON.stringify([
        event.source.hostId,
        event.source.agent,
        event.source.threadId,
      ]);
      if (this.collectEnabledHandlerCoords().has(sourceCoord)) {
        this.recordSuppressedDelivery(
          rule,
          [event],
          'suppressed_chain_loop',
          '已拦截来自其他已启用总控处理对话的事件，防止多规则级联循环',
        );
        return;
      }
      if (event.source.triggeredByEventEngine === true) {
        this.recordSuppressedDelivery(
          rule,
          [event],
          'suppressed_chain_loop',
          '已拦截事件引擎触发轮次衍生的事件（hop=1 跨机防乒乓）',
        );
        return;
      }
    }

    // Layer 3 anti-loop: persistent per-open-instance / phase deduplication
    const dedupeKey = computeDeliveryDedupeKey(
      rule.id,
      event.eventKey,
      event.phase,
      event.transitionSeq,
      event.instanceId,
    );
    if (this.isDedupeSeen(rule.id, dedupeKey)) {
      return;
    }
    if (
      event.phase === 'opened' &&
      this.hasProtectedUnknownForEventKey(rule.id, event.eventKey, event.instanceId)
    ) {
      return;
    }

    let queue = this.queues.get(rule.id);
    if (!queue) {
      queue = {
        events: [],
        timer: null,
        flushing: false,
        lastDispatchedAtMs: 0,
        dispatchTimestampsMs: [],
        busyRetries: 0,
        nextDelayOverrideMs: null,
      };
      this.queues.set(rule.id, queue);
    }

    // Avoid duplicating the exact same dedupeKey inside the pending debounce batch
    const alreadyQueued = queue.events.some(
      (e) =>
        computeDeliveryDedupeKey(rule.id, e.eventKey, e.phase, e.transitionSeq, e.instanceId) ===
        dedupeKey,
    );
    if (alreadyQueued) return;

    queue.events.push(event);
    this.scheduleQueueFlush(rule, queue);
  }

  private scheduleQueueFlush(rule: EventSubscriptionRule, queue: RulePendingQueue): void {
    if (this.closed || queue.flushing || queue.events.length === 0) return;
    if (queue.timer) return; // bounded max-wait: do not reset indefinitely under burst
    const nowMs = this.nowFn().getTime();
    const cooldownRemaining = Math.max(
      0,
      rule.delivery.cooldownMs - (nowMs - queue.lastDispatchedAtMs),
    );
    const delayMs =
      queue.nextDelayOverrideMs !== null
        ? Math.max(queue.nextDelayOverrideMs, cooldownRemaining)
        : Math.max(rule.delivery.debounceMs, cooldownRemaining);
    queue.nextDelayOverrideMs = null;
    queue.timer = setTimeout(() => {
      queue.timer = null;
      void this.flushRuleQueue(rule.id).catch(() => {
        /* Top-level safety net: flushRuleQueue handles persistence/dispatch errors internally */
      });
    }, delayMs);
    queue.timer.unref?.();
  }

  private isEventStillActive(event: HubEventRecord): boolean {
    if (event.source.hostId === this.options.hostId) {
      return this.options.attentionHub.hasActiveItem(event.eventKey, event.instanceId);
    }
    return this.options.remoteSubscriber.hasRemoteActiveItem(
      event.source.hostId,
      event.eventKey,
      event.instanceId,
    );
  }

  private collectAllActiveItems(): AttentionItemRecord[] {
    return [
      ...this.options.attentionHub.listActiveItems(),
      ...this.options.remoteSubscriber.listRemoteActiveItems(),
    ];
  }

  private async flushRuleQueue(ruleId: string): Promise<void> {
    if (this.closed) return;
    const rule = this.rules.get(ruleId);
    const queue = this.queues.get(ruleId);
    if (!rule || !rule.enabled || !queue || queue.flushing || queue.events.length === 0) return;

    // Re-verify owner binding right before dispatch
    if (!this.isRuleOwnerValid(rule)) {
      const dropped = queue.events.splice(0, queue.events.length);
      this.recordSuppressedDelivery(
        rule,
        dropped,
        'suppressed_owner_revoked',
        '规则所有者授权已失效或越出当前客户端范围',
      );
      return;
    }

    queue.flushing = true;
    try {
      // Take up to maxBatchSize events
      const rawBatch = queue.events.splice(0, rule.delivery.maxBatchSize);
      const liveBatch: HubEventRecord[] = [];
      const resolvedBatch: HubEventRecord[] = [];

      for (const ev of rawBatch) {
        const dk = computeDeliveryDedupeKey(
          rule.id,
          ev.eventKey,
          ev.phase,
          ev.transitionSeq,
          ev.instanceId,
        );
        if (this.isDedupeSeen(rule.id, dk)) continue;
        if (
          ev.phase === 'opened' &&
          this.hasProtectedUnknownForEventKey(rule.id, ev.eventKey, ev.instanceId)
        ) {
          continue;
        }
        // Existence check applies ONLY to stateful opened/updated events (never cancels resolved/occurred!)
        if (
          (ev.phase === 'opened' || ev.phase === 'updated') &&
          isStatefulHubEventType(ev.type) &&
          !this.isEventStillActive(ev)
        ) {
          resolvedBatch.push(ev);
          continue;
        }
        liveBatch.push(ev);
      }

      if (resolvedBatch.length > 0) {
        this.recordSuppressedDelivery(
          rule,
          resolvedBatch,
          'suppressed_resolved',
          '合并窗口内待办已消解，自动撤销通知',
        );
      }

      if (liveBatch.length === 0) {
        queue.busyRetries = 0;
        return;
      }

      // Layer 4 anti-loop: rolling 5-minute circuit breaker (re-queue with deferred retry at window release)
      const nowMs = this.nowFn().getTime();
      queue.dispatchTimestampsMs = queue.dispatchTimestampsMs.filter(
        (ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS,
      );
      if (queue.dispatchTimestampsMs.length >= rule.delivery.maxDispatchesPer5Min) {
        const oldestTs = queue.dispatchTimestampsMs[0] ?? nowMs;
        const waitMs = Math.max(1_000, oldestTs + RATE_LIMIT_WINDOW_MS - nowMs + 250);
        const maxQueued = Math.max(rule.delivery.maxBatchSize * 4, 200);
        const combined = [...liveBatch, ...queue.events];
        queue.events = combined.slice(0, maxQueued);
        const droppedOverflow = combined.slice(maxQueued);
        queue.nextDelayOverrideMs = waitMs;
        this.recordSuppressedDelivery(
          rule,
          droppedOverflow.length > 0 ? [...liveBatch, ...droppedOverflow] : liveBatch,
          'rate_limited',
          droppedOverflow.length > 0
            ? `触发 5 分钟熔断上限（${rule.delivery.maxDispatchesPer5Min} 次），保留 ${queue.events.length} 项待窗口释放后投递，超出队列上限放弃 ${droppedOverflow.length} 项`
            : `触发 5 分钟熔断上限（${rule.delivery.maxDispatchesPer5Min} 次），已暂缓并将在窗口释放后复核投递`,
        );
        return;
      }

      // Pre-write target probe BEFORE creating sending claim or burning rate limit!
      // Enables clean bounded wait-for-idle retry when policy is `next-turn` and target is busy.
      const preProbe = await this.options.dispatcher.probeTarget(rule.handler);

      // Astra P1-13: Re-validate rule liveness, version, owner authorization, and stateful event
      // liveness AFTER async probeTarget returns and BEFORE claiming/dispatching!
      const freshRule = this.rules.get(ruleId);
      if (this.closed || !freshRule || !freshRule.enabled || !this.isRuleOwnerValid(freshRule)) {
        return;
      }
      if (freshRule.updatedAt !== rule.updatedAt) {
        // Rule config or target changed while probing: re-queue still-valid events for next flush under new rule
        const stillRelevant = liveBatch.filter(
          (ev) =>
            freshRule.match.eventTypes.includes(ev.type) &&
            freshRule.match.phases.includes(ev.phase) &&
            matchesRuleSourceScope(freshRule, this.options.hostId, ev.source),
        );
        if (stillRelevant.length > 0) {
          queue.events.unshift(...stillRelevant);
        }
        return;
      }
      const postProbeLive: HubEventRecord[] = [];
      const postProbeResolved: HubEventRecord[] = [];
      for (const ev of liveBatch) {
        if (
          (ev.phase === 'opened' || ev.phase === 'updated') &&
          isStatefulHubEventType(ev.type) &&
          !this.isEventStillActive(ev)
        ) {
          postProbeResolved.push(ev);
          continue;
        }
        postProbeLive.push(ev);
      }
      if (postProbeResolved.length > 0) {
        this.recordSuppressedDelivery(
          freshRule,
          postProbeResolved,
          'suppressed_resolved',
          '探测目标期间待办已消解，自动撤销通知',
        );
      }
      if (postProbeLive.length === 0) {
        queue.busyRetries = 0;
        return;
      }
      liveBatch.splice(0, liveBatch.length, ...postProbeLive);

      const prePlan = this.options.dispatcher.resolveWireMode(freshRule.handler, preProbe);
      if (!prePlan.ok) {
        if (
          prePlan.errorCode === 'TARGET_BUSY' &&
          (rule.handler.deliveryMode === 'next-turn' ||
            rule.handler.onSteerUnavailable === 'next-turn')
        ) {
          if (queue.busyRetries < MAX_BUSY_RETRIES) {
            queue.busyRetries += 1;
            queue.events.unshift(...liveBatch);
            queue.nextDelayOverrideMs = BUSY_RETRY_DELAY_MS;
            return;
          }
          queue.busyRetries = 0;
        }
        const nowIso = this.nowFn().toISOString();
        this.recordDelivery(
          {
            deliveryId: `dlv-${randomUUID().slice(0, 12)}`,
            ruleId: rule.id,
            operationId: 'precheck-rejected',
            status: prePlan.status,
            requestedMode: rule.handler.deliveryMode,
            deliveryPhase: 'rejected',
            targetHostId: this.options.dispatcher.resolveTargetHostId(rule.handler.hostId),
            targetAgent: rule.handler.agent,
            targetThreadId: rule.handler.threadId,
            eventKeys: liveBatch.map((e) => e.eventKey),
            eventSummary: this.summarizeEvents(liveBatch),
            errorCode:
              prePlan.errorCode === 'TARGET_BUSY' ? 'TARGET_BUSY_TIMEOUT' : prePlan.errorCode,
            errorMessage: prePlan.errorMessage,
            occurredAt: nowIso,
            finishedAt: nowIso,
          },
          true,
        );
        return;
      }
      queue.busyRetries = 0;

      const deliveryId = `dlv-${randomUUID().slice(0, 12)}`;
      const operationId = randomUUID();
      const targetHostId = this.options.dispatcher.resolveTargetHostId(rule.handler.hostId);

      // Snapshot strictly intersected with this rule's eventTypes AND source scope
      const scopedSnapshot = rule.handler.includeActiveSnapshot
        ? this.collectAllActiveItems().filter((item) =>
            matchesRuleAttentionItem(rule, this.options.hostId, item),
          )
        : [];

      const rendered = renderEventBatchMessage({
        rule,
        deliveryId,
        events: liveBatch,
        activeSnapshot: scopedSnapshot,
        targetAgent: rule.handler.agent,
      });

      // Put any byte/char-budget overflow events back at the head of queue for next batch
      if (rendered.overflowEvents.length > 0) {
        queue.events.unshift(...rendered.overflowEvents);
      }

      const includedEvents = rendered.includedEvents;
      const includedEventKeys = includedEvents.map((e) => e.eventKey);
      const includedDedupeKeys = includedEvents.map((e) =>
        computeDeliveryDedupeKey(rule.id, e.eventKey, e.phase, e.transitionSeq, e.instanceId),
      );
      const textSha256 = sha256Hex(rendered.text);

      // P0-03: Persist pre-dispatch claim ATOMICALLY BEFORE writing any network/IPC byte.
      // Roll back BOTH `this.claims` AND `this.protectedDedupeKeys` if disk write fails!
      const startedAt = this.nowFn().toISOString();
      const claim: DeliveryClaimRecord = {
        deliveryId,
        ruleId: rule.id,
        ruleUpdatedAt: rule.updatedAt,
        operationId,
        textSha256,
        targetHostId,
        targetAgent: rule.handler.agent,
        targetThreadId:
          rule.handler.threadId || (rule.handler.sessionMode === 'new' ? '(new)' : ''),
        eventKeys: includedEventKeys,
        dedupeKeys: includedDedupeKeys,
        phase: 'sending',
        createdAt: startedAt,
        updatedAt: startedAt,
      };
      const prevProtectedSnapshot = new Map<string, ProtectedDedupeEntry | undefined>();
      const existingProt = this.protectedDedupeKeys.get(rule.id);
      for (let i = 0; i < includedDedupeKeys.length; i++) {
        const dk = includedDedupeKeys[i]!;
        const ev = includedEvents[i]!;
        prevProtectedSnapshot.set(dk, existingProt?.get(dk));
        this.markDedupeProtected(rule.id, dk, {
          tag: 'unknown',
          eventKey: ev.eventKey,
          ...(ev.instanceId ? { instanceId: ev.instanceId } : {}),
        });
      }
      this.claims.push(claim);
      try {
        this.persistClaims();
      } catch (err) {
        // Persist failed: abort BEFORE sending and cleanly roll back exact claim & protectedDedupeKeys!
        const exactIdx = this.claims.indexOf(claim);
        if (exactIdx >= 0) this.claims.splice(exactIdx, 1);
        const prot = this.protectedDedupeKeys.get(rule.id);
        if (prot) {
          for (const [dk, prev] of prevProtectedSnapshot.entries()) {
            if (prev) prot.set(dk, prev);
            else prot.delete(dk);
          }
        }
        this.recordDelivery(
          {
            deliveryId,
            ruleId: rule.id,
            operationId,
            status: 'failed',
            requestedMode: rule.handler.deliveryMode,
            deliveryPhase: 'rejected',
            targetHostId,
            targetAgent: rule.handler.agent,
            targetThreadId: rule.handler.threadId,
            eventKeys: includedEventKeys,
            eventSummary: this.summarizeEvents(includedEvents),
            errorCode: 'CLAIM_PERSIST_FAILED',
            errorMessage: err instanceof Error ? err.message : String(err),
            occurredAt: startedAt,
            finishedAt: this.nowFn().toISOString(),
          },
          false,
        );
        return;
      }

      const dispatchRes = await this.options.dispatcher.dispatch({
        handler: rule.handler,
        operationId,
        text: rendered.text,
        ruleName: rule.name,
        precomputedProbe: preProbe,
        onBeforeCompensation: (info) => {
          // Astra P1-02 & P1-13: Verify rule still enabled/unchanged and atomically persist
          // compensation operationId BEFORE issuing the second write!
          const curRule = this.rules.get(rule.id);
          if (
            this.closed ||
            !curRule ||
            !curRule.enabled ||
            curRule.updatedAt !== rule.updatedAt ||
            !this.isRuleOwnerValid(curRule)
          ) {
            throw new Error('RULE_CHANGED_BEFORE_COMPENSATION');
          }
          if ((claim.compensationCount ?? 0) >= 1) {
            throw new Error('COMPENSATION_LIMIT_EXCEEDED');
          }
          claim.compensationOperationId = info.compensationOperationId;
          claim.compensationAttemptedMode = info.attemptedMode;
          if (info.expectedTurnId) {
            claim.compensationExpectedTurnId = info.expectedTurnId;
          }
          claim.compensationCount = 1;
          claim.updatedAt = this.nowFn().toISOString();
          this.persistClaims();
        },
      });

      const finishedAt = this.nowFn().toISOString();
      queue.lastDispatchedAtMs = this.nowFn().getTime();
      queue.dispatchTimestampsMs.push(queue.lastDispatchedAtMs);

      if (dispatchRes.status === 'delivered') {
        claim.phase = 'delivered';
        const prot = this.protectedDedupeKeys.get(rule.id);
        for (let i = 0; i < includedDedupeKeys.length; i++) {
          const dk = includedDedupeKeys[i]!;
          const ev = includedEvents[i]!;
          const isStatefulActive =
            (ev.phase === 'opened' || ev.phase === 'updated') && isStatefulHubEventType(ev.type);
          // Astra P1-07: If stateful item resolved WHILE in-flight, retire immediately instead of
          // reviving an orphan `active` entry in protectedDedupeKeys!
          if (isStatefulActive && this.isEventStillActive(ev)) {
            this.markDedupeProtected(rule.id, dk, {
              tag: 'active',
              eventKey: ev.eventKey,
              ...(ev.instanceId ? { instanceId: ev.instanceId } : {}),
            });
          } else {
            prot?.delete(dk);
            this.addRetiredDedupeKey(rule.id, dk, finishedAt);
          }
        }
      } else if (dispatchRes.status === 'outcome_unknown') {
        claim.phase = 'outcome_unknown';
        // Keep all keys as `tag: 'unknown'` indefinitely (never retired, never evicted)
      } else {
        // Confirmed rejected / target unavailable BEFORE submission: release dedupe protection
        claim.phase = 'failed';
        const prot = this.protectedDedupeKeys.get(rule.id);
        if (prot) {
          for (const dk of includedDedupeKeys) prot.delete(dk);
        }
      }
      if (dispatchRes.createdThreadId) {
        claim.targetThreadId = dispatchRes.createdThreadId;
      }
      claim.updatedAt = finishedAt;
      try {
        this.persistClaims();
      } catch {
        // Post-dispatch persist failure must NEVER cause unhandledRejection or re-dispatch;
        // disk retains pre-dispatch `sending` claim so boot recovery safely seals as `outcome_unknown`.
      }

      const deliveryRecord: EventDeliveryRecord = {
        deliveryId,
        ruleId: rule.id,
        operationId,
        ...(dispatchRes.compensationOperationId
          ? { compensationOperationId: dispatchRes.compensationOperationId }
          : {}),
        status: dispatchRes.status,
        requestedMode: dispatchRes.requestedMode,
        ...(dispatchRes.attemptedMode ? { attemptedMode: dispatchRes.attemptedMode } : {}),
        ...(dispatchRes.deliveryPhase ? { deliveryPhase: dispatchRes.deliveryPhase } : {}),
        ...(dispatchRes.fallbackReason ? { fallbackReason: dispatchRes.fallbackReason } : {}),
        targetHostId,
        targetAgent: rule.handler.agent,
        targetThreadId:
          dispatchRes.createdThreadId ||
          rule.handler.threadId ||
          (rule.handler.sessionMode === 'new' ? '(new)' : ''),
        eventKeys: includedEventKeys,
        eventSummary: this.summarizeEvents(includedEvents),
        ...(dispatchRes.errorCode ? { errorCode: dispatchRes.errorCode } : {}),
        ...(dispatchRes.errorMessage ? { errorMessage: dispatchRes.errorMessage } : {}),
        occurredAt: startedAt,
        finishedAt,
      };
      this.recordDelivery(deliveryRecord, true);
    } finally {
      queue.flushing = false;
      const latestRule = this.rules.get(ruleId);
      if (latestRule && latestRule.enabled && queue.events.length > 0 && !this.closed) {
        this.scheduleQueueFlush(latestRule, queue);
      }
    }
  }

  private summarizeEvents(events: readonly HubEventRecord[]): string {
    const parts = events
      .slice(0, 3)
      .map((e) => `[${e.type}] ${e.source.hostName}/${e.source.agent}/${e.source.threadTitle}`);
    const suffix = events.length > 3 ? ` 等 ${events.length} 项` : '';
    return `${parts.join('；')}${suffix}`.slice(0, 480);
  }

  private recordSuppressedDelivery(
    rule: EventSubscriptionRule,
    events: readonly HubEventRecord[],
    status:
      | 'suppressed_self_loop'
      | 'suppressed_chain_loop'
      | 'suppressed_resolved'
      | 'suppressed_duplicate'
      | 'suppressed_owner_revoked'
      | 'rate_limited',
    reason: string,
  ): void {
    const nowIso = this.nowFn().toISOString();
    this.recordDelivery(
      {
        deliveryId: `dlv-${randomUUID().slice(0, 12)}`,
        ruleId: rule.id,
        operationId: 'suppressed',
        status,
        requestedMode: rule.handler.deliveryMode,
        targetHostId: this.options.dispatcher.resolveTargetHostId(rule.handler.hostId),
        targetAgent: rule.handler.agent,
        targetThreadId: rule.handler.threadId,
        eventKeys: events.map((e) => e.eventKey),
        eventSummary: this.summarizeEvents(events),
        errorMessage: reason,
        occurredAt: nowIso,
        finishedAt: nowIso,
      },
      false,
    );
  }

  private recordDelivery(record: EventDeliveryRecord, immediatePersist: boolean): void {
    this.deliveries.unshift(record);
    const rule = this.rules.get(record.ruleId);
    if (rule) {
      rule.lastDelivery = record;
    }
    if (immediatePersist) {
      try {
        this.persistDeliveriesNow();
      } catch {
        /* best-effort */
      }
    } else {
      this.scheduleDeliveriesPersist();
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribeLocal();
    for (const q of this.queues.values()) {
      if (q.timer) {
        clearTimeout(q.timer);
        q.timer = null;
      }
    }
    this.queues.clear();
    if (this.suppressedFlushTimer) {
      clearTimeout(this.suppressedFlushTimer);
      this.suppressedFlushTimer = null;
    }
    try {
      this.persistDeliveriesNow();
    } catch {
      /* ignore on shutdown */
    }
  }
}
