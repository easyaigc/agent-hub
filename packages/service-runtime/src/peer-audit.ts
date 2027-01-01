import {
  canonicalizeConversationState,
  detectConversationAttentionSignals,
  normalizeConversationFilters,
  type PinnedFilterMode,
} from './conversation-filter.js';
import { fetchEasyWorkHistory, fetchEasyWorkWorkspace } from './easywork-client.js';
import { type UnifiedPeerRegistry } from './peer-registry.js';
import {
  fetchPeerAntigravityHistory,
  fetchPeerCodexHistory,
  fetchPeerCodexWorkspace,
  fetchPeerScheduledTasks,
  listPeerAntigravityConversations,
} from './peer-transport.js';

export type AuditAgentKind = 'codex' | 'antigravity' | 'easywork';

export interface PeerAuditOptions {
  agents?: string[] | undefined;
  within?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  timeField?: 'updated' | 'created' | string | undefined;
  pinned?: PinnedFilterMode | string | undefined;
  projectId?: string | undefined;
  query?: string | undefined;
  inspectIdle?: number | undefined;
  includeSchedules?: boolean | undefined;
  nowMs?: number | undefined;
}

export interface PeerAuditAttentionItem {
  agent: AuditAgentKind;
  id: string;
  title: string;
  projectId: string | null;
  projectName?: string;
  state: string;
  pinned?: boolean;
  updatedAt?: string;
  severity: 'high' | 'medium' | 'active';
  reasons: string[];
  latestReplyPreview?: string;
  inspectionError?: string;
}

export interface PeerAuditRecentCheckedItem {
  agent: AuditAgentKind;
  id: string;
  title: string;
  projectName?: string;
  state: string;
  pinned?: boolean;
  updatedAt?: string;
  inspected: boolean;
}

export interface PeerAuditAgentCoverage {
  checked: boolean;
  error?: string;
  totalCatalog?: number;
  recentMatched: number;
  activeCount: number;
  pinnedCount: number;
  inspectedIdleCount: number;
  uninspectedIdleCount: number;
  timestampCoverage?: 'full' | 'partial' | 'unavailable';
  pinnedSupportedBySource?: boolean;
  note?: string;
}

export interface PeerAuditScheduleAttention {
  id: string;
  name: string;
  agent: string;
  enabled: boolean;
  lastStatus: string;
  lastUpdatedAt?: string;
  threadId?: string | null;
  conversationId?: string | null;
  reasons: string[];
  summary?: string;
}

export interface PeerAuditResult {
  hostId: string;
  name: string;
  window: {
    within?: string;
    since?: string;
    until?: string;
    timeField: 'updated' | 'created';
  };
  agentsRequested: AuditAgentKind[];
  coverage: Partial<Record<AuditAgentKind, PeerAuditAgentCoverage>>;
  schedules: {
    checked: boolean;
    reason?: string;
    total?: number;
    enabled?: number;
    attentionCount: number;
    attentionTasks: PeerAuditScheduleAttention[];
  };
  attentionCount: number;
  attentionItems: PeerAuditAttentionItem[];
  recentChecked: PeerAuditRecentCheckedItem[];
}

interface UnifiedAuditRow {
  agent: AuditAgentKind;
  id: string;
  title: string;
  projectId: string | null;
  projectName?: string;
  state: string;
  canonicalState: string;
  waitingForApproval?: boolean;
  pendingAsyncQuestionCount?: number;
  backgroundTaskCount?: number;
  pinned?: boolean;
  updatedAt?: string;
}

const VALID_AUDIT_AGENTS = new Set<AuditAgentKind>(['codex', 'antigravity', 'easywork']);

function compactPreview(text: string, maxChars = 160): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1)}…`;
}

function extractLatestReplyText(messages: ReadonlyArray<{ role?: string; text?: string }>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (
      m &&
      typeof m.text === 'string' &&
      m.text.trim() &&
      (m.role === 'assistant' || m.role === 'model')
    ) {
      return m.text;
    }
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && typeof m.text === 'string' && m.text.trim()) {
      return m.text;
    }
  }
  return '';
}

function isAlwaysAttention(row: UnifiedAuditRow): boolean {
  return (
    row.canonicalState === 'running' ||
    row.canonicalState === 'cancelling' ||
    row.canonicalState === 'waiting-for-approval' ||
    row.canonicalState === 'failed' ||
    (row.pendingAsyncQuestionCount ?? 0) > 0 ||
    row.waitingForApproval === true ||
    (row.backgroundTaskCount ?? 0) > 0
  );
}

function classifySeverity(
  row: UnifiedAuditRow,
  signals: readonly string[],
): 'high' | 'medium' | 'active' {
  if (
    row.canonicalState === 'failed' ||
    signals.includes('notify_decision') ||
    signals.includes('hold_or_blocked') ||
    signals.includes('auth_or_quota')
  ) {
    return 'high';
  }
  if (
    row.canonicalState === 'waiting-for-approval' ||
    (row.pendingAsyncQuestionCount ?? 0) > 0 ||
    row.waitingForApproval === true ||
    signals.includes('waiting_for_question') ||
    signals.includes('waiting_for_approval') ||
    signals.includes('needs_user_action') ||
    signals.includes('error_or_failed')
  ) {
    return 'medium';
  }
  return 'active';
}

function severityRank(severity: 'high' | 'medium' | 'active'): number {
  if (severity === 'high') return 0;
  if (severity === 'medium') return 1;
  return 2;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx;
        nextIdx += 1;
        results[idx] = await fn(items[idx]!);
      }
    }),
  );
  return results;
}

function resolveAuditAgents(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  explicitAgents?: string[],
): { hostId: string; name: string; agents: AuditAgentKind[]; isEasyWorkOnly: boolean } {
  if (explicitAgents && explicitAgents.length > 0) {
    const parsed: AuditAgentKind[] = [];
    for (const raw of explicitAgents) {
      const a = raw.trim().toLowerCase() as AuditAgentKind;
      if (!VALID_AUDIT_AGENTS.has(a)) {
        throw Object.assign(
          new Error(`Invalid --agents entry "${raw}": expected codex, antigravity, or easywork`),
          { code: 'INVALID_ARGUMENT' },
        );
      }
      if (!parsed.includes(a)) parsed.push(a);
    }
    const preferredAgent = parsed.length === 1 && parsed[0] === 'easywork' ? 'easywork' : 'codex';
    const peer = registry.resolvePeer(peerSelector, { agentId: preferredAgent });
    return {
      hostId: peer.target.hostId,
      name: peer.name,
      agents: parsed,
      isEasyWorkOnly: parsed.length === 1 && parsed[0] === 'easywork',
    };
  }

  const peer = registry.resolvePeer(peerSelector);
  if (peer.agentId === 'easywork') {
    return {
      hostId: peer.target.hostId,
      name: peer.name,
      agents: ['easywork'],
      isEasyWorkOnly: true,
    };
  }
  const hasAntigravity =
    peer.supportsAntigravity === true ||
    peer.capabilities.includes('antigravity:desktop:v1') ||
    peer.capabilities.includes('antigravity:desktop:v2');
  return {
    hostId: peer.target.hostId,
    name: peer.name,
    agents: hasAntigravity ? ['codex', 'antigravity'] : ['codex'],
    isEasyWorkOnly: false,
  };
}

export async function auditPeerHost(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: PeerAuditOptions = {},
): Promise<PeerAuditResult> {
  const effectiveWithin =
    options.within === undefined && options.since === undefined ? '24h' : options.within;
  const normalizedFilters = normalizeConversationFilters({
    archived: 'active',
    ...(effectiveWithin !== undefined ? { within: effectiveWithin } : {}),
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.until !== undefined ? { until: options.until } : {}),
    ...(options.timeField !== undefined ? { timeField: options.timeField } : {}),
    ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.query !== undefined ? { query: options.query } : {}),
    sort: 'updated',
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });

  const inspectIdleRaw = options.inspectIdle ?? 8;
  if (!Number.isFinite(inspectIdleRaw) || inspectIdleRaw < 0) {
    throw Object.assign(new Error('Invalid --inspect-idle: expected a non-negative integer'), {
      code: 'INVALID_ARGUMENT',
    });
  }
  const inspectIdleLimit = Math.min(20, Math.floor(inspectIdleRaw));

  const target = resolveAuditAgents(registry, peerSelector, options.agents);
  const coverage: Partial<Record<AuditAgentKind, PeerAuditAgentCoverage>> = {};
  const attentionItems: PeerAuditAttentionItem[] = [];
  const recentChecked: PeerAuditRecentCheckedItem[] = [];

  const listFilterOpts = {
    archived: 'active' as const,
    ...(effectiveWithin !== undefined ? { within: effectiveWithin } : {}),
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.until !== undefined ? { until: options.until } : {}),
    ...(options.timeField !== undefined ? { timeField: options.timeField } : {}),
    ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.query !== undefined ? { query: options.query } : {}),
    sort: 'updated' as const,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  };

  const activeFilterOpts = {
    archived: 'active' as const,
    state: 'active,failed,pending',
    ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.query !== undefined ? { query: options.query } : {}),
    sort: 'updated' as const,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  };

  const auditOneAgent = async (agent: AuditAgentKind): Promise<void> => {
    try {
      const mergedMap = new Map<string, UnifiedAuditRow>();
      let totalCatalog: number | undefined;
      let recentMatched = 0;
      let pinnedCount = 0;
      let timestampCoverage: 'full' | 'partial' | 'unavailable' | undefined;
      let pinnedSupportedBySource: boolean | undefined;
      let note: string | undefined;

      if (agent === 'codex') {
        const [recentRes, activeRes] = await Promise.all([
          fetchPeerCodexWorkspace(registry, peerSelector, {
            ...listFilterOpts,
            limit: 50,
            threadsOnly: true,
          }),
          fetchPeerCodexWorkspace(registry, peerSelector, {
            ...activeFilterOpts,
            limit: 50,
            threadsOnly: true,
          }),
        ]);
        totalCatalog = recentRes.totalCatalogThreads;
        recentMatched = recentRes.totalThreads;
        pinnedCount = recentRes.summary.pinnedCount;
        timestampCoverage = recentRes.timestampCoverage;
        pinnedSupportedBySource = recentRes.pinnedSupportedBySource;
        note = recentRes.note;
        for (const t of [...activeRes.threads, ...recentRes.threads]) {
          if (mergedMap.has(t.id)) continue;
          mergedMap.set(t.id, {
            agent: 'codex',
            id: t.id,
            title: t.title,
            projectId: t.projectId,
            ...(t.projectName ? { projectName: t.projectName } : {}),
            state: t.state,
            canonicalState: canonicalizeConversationState(t.state),
            ...(t.pendingAsyncQuestionCount
              ? { pendingAsyncQuestionCount: t.pendingAsyncQuestionCount }
              : {}),
            ...(t.pinned === true ? { pinned: true } : {}),
            ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
          });
        }
      } else if (agent === 'antigravity') {
        const [recentRes, activeRes] = await Promise.all([
          listPeerAntigravityConversations(registry, peerSelector, {
            ...listFilterOpts,
            limit: 50,
          }),
          listPeerAntigravityConversations(registry, peerSelector, {
            ...activeFilterOpts,
            limit: 50,
          }),
        ]);
        totalCatalog = recentRes.totalConversations;
        recentMatched = recentRes.totalMatched;
        pinnedCount = recentRes.summary.pinnedCount;
        timestampCoverage = recentRes.timestampCoverage;
        note = recentRes.note;
        for (const c of [...activeRes.conversations, ...recentRes.conversations]) {
          if (mergedMap.has(c.id)) continue;
          mergedMap.set(c.id, {
            agent: 'antigravity',
            id: c.id,
            title: c.title,
            projectId: c.projectId ?? null,
            ...(c.projectName ? { projectName: c.projectName } : {}),
            state: c.runState,
            canonicalState: canonicalizeConversationState(c.runState, c.waitingForApproval),
            ...(c.waitingForApproval === true ? { waitingForApproval: true } : {}),
            ...(typeof c.backgroundTaskCount === 'number' && c.backgroundTaskCount > 0
              ? { backgroundTaskCount: c.backgroundTaskCount }
              : {}),
            ...(c.pinned === true ? { pinned: true } : {}),
            ...(c.updateTime || c.lastActivityAt || c.createTime
              ? { updatedAt: c.updateTime ?? c.lastActivityAt ?? c.createTime }
              : {}),
          });
        }
      } else {
        const [recentRes, activeRes] = await Promise.all([
          fetchEasyWorkWorkspace(registry, peerSelector, {
            ...listFilterOpts,
            limit: 50,
            threadsOnly: true,
          }),
          fetchEasyWorkWorkspace(registry, peerSelector, {
            ...activeFilterOpts,
            limit: 50,
            threadsOnly: true,
          }),
        ]);
        recentMatched = recentRes.totalMatched;
        pinnedCount = recentRes.summary.pinnedCount;
        timestampCoverage = recentRes.timestampCoverage;
        pinnedSupportedBySource = recentRes.pinnedSupportedBySource;
        note = recentRes.note;
        for (const t of [...activeRes.threads, ...recentRes.threads]) {
          if (mergedMap.has(t.id)) continue;
          mergedMap.set(t.id, {
            agent: 'easywork',
            id: t.id,
            title: t.title,
            projectId: t.projectId,
            ...(t.projectName ? { projectName: t.projectName } : {}),
            state: t.state,
            canonicalState: canonicalizeConversationState(t.state),
            ...(t.pendingAsyncQuestionCount
              ? { pendingAsyncQuestionCount: t.pendingAsyncQuestionCount }
              : {}),
            ...(t.pinned === true ? { pinned: true } : {}),
            ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
          });
        }
      }

      const allRows = [...mergedMap.values()].sort((a, b) => {
        const ta = a.updatedAt ? Date.parse(a.updatedAt) : Number.NEGATIVE_INFINITY;
        const tb = b.updatedAt ? Date.parse(b.updatedAt) : Number.NEGATIVE_INFINITY;
        return tb - ta;
      });

      const alwaysRows = allRows.filter(isAlwaysAttention);
      const idleCandidates = allRows.filter((r) => !isAlwaysAttention(r));
      const idleToInspect = idleCandidates.slice(0, inspectIdleLimit);
      const failedToInspect = alwaysRows.filter((r) => r.canonicalState === 'failed');
      const inspectTargets = [...failedToInspect, ...idleToInspect];

      const inspectedMap = new Map<
        string,
        { preview?: string; signals: string[]; error?: string }
      >();

      await runWithConcurrency(inspectTargets, 4, async (row) => {
        try {
          const opts = { threadId: row.id, limit: 2 };
          const hist =
            row.agent === 'antigravity'
              ? await fetchPeerAntigravityHistory(registry, peerSelector, {
                  conversationId: row.id,
                  limit: 2,
                })
              : row.agent === 'codex'
                ? await fetchPeerCodexHistory(registry, peerSelector, opts)
                : await fetchEasyWorkHistory(registry, peerSelector, opts);
          const latestText = extractLatestReplyText(hist.messages);
          const signals = detectConversationAttentionSignals(latestText);
          if (hist.pendingQuestionCount) signals.push('waiting_for_question');
          if (hist.pendingApprovalCount) signals.push('waiting_for_approval');
          inspectedMap.set(row.id, {
            ...(latestText ? { preview: compactPreview(latestText) } : {}),
            signals,
          });
        } catch (err) {
          inspectedMap.set(row.id, {
            signals: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });

      for (const row of alwaysRows) {
        const inspected = inspectedMap.get(row.id);
        const signals = inspected?.signals ?? [];
        const reasons: string[] = [];
        if (row.canonicalState === 'failed') reasons.push('state:failed');
        else if (row.canonicalState === 'waiting-for-approval' || row.waitingForApproval)
          reasons.push('waiting_for_approval');
        else if (row.canonicalState === 'running' || row.canonicalState === 'cancelling')
          reasons.push(`state:${row.canonicalState}`);
        if (row.pendingAsyncQuestionCount) reasons.push('waiting_for_question');
        if ((row.backgroundTaskCount ?? 0) > 0) {
          reasons.push(`background_tasks:${row.backgroundTaskCount}`);
        }
        for (const sig of signals) {
          if (!reasons.includes(sig)) reasons.push(sig);
        }
        attentionItems.push({
          agent: row.agent,
          id: row.id,
          title: row.title,
          projectId: row.projectId,
          ...(row.projectName ? { projectName: row.projectName } : {}),
          state: row.canonicalState,
          ...(row.pinned === true ? { pinned: true } : {}),
          ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
          severity: classifySeverity(row, signals),
          reasons,
          ...(inspected?.preview ? { latestReplyPreview: inspected.preview } : {}),
          ...(inspected?.error ? { inspectionError: inspected.error } : {}),
        });
      }

      for (const row of idleToInspect) {
        const inspected = inspectedMap.get(row.id);
        const signals = inspected?.signals ?? [];
        if (signals.length > 0) {
          attentionItems.push({
            agent: row.agent,
            id: row.id,
            title: row.title,
            projectId: row.projectId,
            ...(row.projectName ? { projectName: row.projectName } : {}),
            state: row.canonicalState,
            ...(row.pinned === true ? { pinned: true } : {}),
            ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
            severity: classifySeverity(row, signals),
            reasons: signals,
            ...(inspected?.preview ? { latestReplyPreview: inspected.preview } : {}),
          });
        } else {
          recentChecked.push({
            agent: row.agent,
            id: row.id,
            title: row.title,
            ...(row.projectName ? { projectName: row.projectName } : {}),
            state: row.canonicalState,
            ...(row.pinned === true ? { pinned: true } : {}),
            ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
            inspected: !inspected?.error,
          });
        }
      }

      coverage[agent] = {
        checked: true,
        ...(totalCatalog !== undefined ? { totalCatalog } : {}),
        recentMatched,
        activeCount: alwaysRows.length,
        pinnedCount,
        inspectedIdleCount: idleToInspect.length,
        uninspectedIdleCount: Math.max(0, idleCandidates.length - idleToInspect.length),
        ...(timestampCoverage ? { timestampCoverage } : {}),
        ...(pinnedSupportedBySource !== undefined ? { pinnedSupportedBySource } : {}),
        ...(note ? { note } : {}),
      };
    } catch (err) {
      coverage[agent] = {
        checked: false,
        error: err instanceof Error ? err.message : String(err),
        recentMatched: 0,
        activeCount: 0,
        pinnedCount: 0,
        inspectedIdleCount: 0,
        uninspectedIdleCount: 0,
      };
    }
  };

  let schedulesResult: PeerAuditResult['schedules'] = {
    checked: false,
    reason: 'disabled',
    attentionCount: 0,
    attentionTasks: [],
  };

  const auditSchedules = async (): Promise<void> => {
    if (options.includeSchedules === false) return;
    if (target.isEasyWorkOnly) {
      schedulesResult = {
        checked: false,
        reason: 'easywork-only peer has no host scheduled-tasks endpoint',
        attentionCount: 0,
        attentionTasks: [],
      };
      return;
    }
    try {
      const list = await fetchPeerScheduledTasks(registry, peerSelector, { timeoutMs: 6_000 });
      const attentionTasks: PeerAuditScheduleAttention[] = [];
      for (const task of list.tasks) {
        const lastRun = task.lastRun;
        if (!lastRun) continue;
        const reasons: string[] = [];
        if (
          lastRun.status === 'failed' ||
          lastRun.status === 'idle_unreported' ||
          lastRun.status === 'timed_out' ||
          lastRun.status === 'waiting' ||
          lastRun.status === 'running'
        ) {
          reasons.push(`schedule_status:${lastRun.status}`);
        }
        const summaryText = [lastRun.summary, lastRun.errorCode, lastRun.errorMessage]
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .join(' | ');
        for (const sig of detectConversationAttentionSignals(summaryText)) {
          if (!reasons.includes(sig)) reasons.push(sig);
        }
        if (reasons.length > 0) {
          attentionTasks.push({
            id: task.id,
            name: task.name,
            agent: task.agent,
            enabled: task.enabled,
            lastStatus: lastRun.status,
            ...(lastRun.updatedAt ? { lastUpdatedAt: lastRun.updatedAt } : {}),
            ...(lastRun.threadId ? { threadId: lastRun.threadId } : {}),
            ...(lastRun.conversationId ? { conversationId: lastRun.conversationId } : {}),
            reasons,
            ...(summaryText ? { summary: compactPreview(summaryText, 140) } : {}),
          });
        }
      }
      schedulesResult = {
        checked: true,
        total: list.summary.total,
        enabled: list.summary.enabled,
        attentionCount: attentionTasks.length,
        attentionTasks,
      };
    } catch (err) {
      schedulesResult = {
        checked: false,
        reason: err instanceof Error ? err.message : String(err),
        attentionCount: 0,
        attentionTasks: [],
      };
    }
  };

  await Promise.all([...target.agents.map((a) => auditOneAgent(a)), auditSchedules()]);

  attentionItems.sort((a, b) => {
    const rankDiff = severityRank(a.severity) - severityRank(b.severity);
    if (rankDiff !== 0) return rankDiff;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : Number.NEGATIVE_INFINITY;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : Number.NEGATIVE_INFINITY;
    return tb - ta;
  });

  recentChecked.sort((a, b) => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : Number.NEGATIVE_INFINITY;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : Number.NEGATIVE_INFINITY;
    return tb - ta;
  });

  return {
    hostId: target.hostId,
    name: target.name,
    window: {
      ...(normalizedFilters.within ? { within: normalizedFilters.within } : {}),
      ...(normalizedFilters.since ? { since: normalizedFilters.since } : {}),
      ...(normalizedFilters.until ? { until: normalizedFilters.until } : {}),
      timeField: normalizedFilters.timeField,
    },
    agentsRequested: target.agents,
    coverage,
    schedules: schedulesResult,
    attentionCount: attentionItems.length,
    attentionItems,
    recentChecked,
  };
}
