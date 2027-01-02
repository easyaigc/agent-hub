import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AttentionSnapshotResult,
  CreateEventSubscriptionInput,
  EventDeliveryRecord,
  EventRoutingTargetsResult,
  EventSubscriptionRule,
  TestEventSubscriptionResult,
  UpdateEventSubscriptionInput,
} from '@codex-manage/protocol';
import type { DesktopEventSubscriptionsSnapshotDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { AppDialog } from './AppDialog.js';
import { EventRuleEditor, type EventRulePreset } from './EventRuleEditor.js';

interface EventSubscriptionsPageProps {
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
  onRuleCountChange?: (count: number) => void;
}

const BUILTIN_EVENT_PRESETS: readonly (EventRulePreset & {
  scopeLabel: string;
  actionPrefix: string;
  targetSlotLabel: string;
  actionSuffix?: string;
})[] = [
  {
    id: 'preset-local-attention',
    name: '本机待办同步到指定对话',
    description: '本机出现审批、提问或待确认计划时，立即交由指定的目标对话处理。',
    eventTypes: ['approval', 'question', 'plan'],
    sourceHostMode: 'self',
    sourceAgents: [],
    sessionMode: 'existing',
    deliveryMode: 'steer',
    scopeLabel: '本机',
    actionPrefix: '交由',
    targetSlotLabel: '指定目标对话',
    actionSuffix: '处理',
  },
  {
    id: 'preset-all-paired-attention',
    name: '跨机全设备待办集中处理',
    description: '本机及全部已配对设备出现审批、提问或待确认计划时，统一交由指定的目标对话处理。',
    eventTypes: ['approval', 'question', 'plan'],
    sourceHostMode: 'all_paired',
    sourceAgents: [],
    sessionMode: 'existing',
    deliveryMode: 'steer',
    requiresLocalOwner: true,
    scopeLabel: '本机 + 全部已配对设备',
    actionPrefix: '统一交由',
    targetSlotLabel: '指定目标对话',
    actionSuffix: '处理',
  },
  {
    id: 'preset-failure-new-session',
    name: '任务异常自动新建对话排查',
    description: '本机任务异常失败或提交结果未知时，自动新建独立对话跟进排查。',
    eventTypes: ['failed', 'uncertain'],
    sourceHostMode: 'self',
    sourceAgents: [],
    sessionMode: 'new',
    scopeLabel: '本机',
    actionPrefix: '自动',
    targetSlotLabel: '新建独立对话',
    actionSuffix: '排查',
  },
];

const EVENT_TYPE_LABELS: Record<string, string> = {
  approval: '审批',
  question: '提问',
  plan: '计划',
  failed: '失败',
  uncertain: '结果未知',
  completed: '完成',
  paused: '暂停',
  interrupted: '中断',
};

const EVENT_TYPE_TONE: Record<string, string> = {
  approval: 'amber',
  question: 'blue',
  plan: 'indigo',
  failed: 'rose',
  uncertain: 'orange',
  completed: 'green',
  paused: 'neutral',
  interrupted: 'neutral',
};

const SOURCE_STATE_LABELS: Record<string, [string, 'success' | 'warn' | 'danger' | 'neutral']> = {
  connected: ['实时监听中', 'success'],
  connecting: ['连接中', 'warn'],
  unsupported_legacy_host: ['旧版暂不支持', 'warn'],
  unauthorized: ['未授权', 'danger'],
  error: ['连接异常', 'danger'],
  idle: ['空闲', 'neutral'],
};

const DELIVERY_STATUS_LABELS: Record<string, [string, 'success' | 'warn' | 'danger' | 'neutral']> =
  {
    delivered: ['已投递', 'success'],
    suppressed_self_loop: ['已拦截自环', 'neutral'],
    suppressed_chain_loop: ['已拦截级联环', 'neutral'],
    suppressed_resolved: ['发前已消解', 'neutral'],
    suppressed_duplicate: ['重复已去重', 'neutral'],
    suppressed_owner_revoked: ['授权已失效', 'danger'],
    rate_limited: ['熔断限流', 'warn'],
    target_unavailable: ['目标不可用', 'danger'],
    failed: ['投递失败', 'danger'],
    outcome_unknown: ['结果未知', 'warn'],
  };

export function EventSubscriptionsPage({
  onToast,
  onRuleCountChange,
}: EventSubscriptionsPageProps) {
  const [selectedHostKey, setSelectedHostKey] = useState('local');
  const [loadedHostKey, setLoadedHostKey] = useState('local');
  const [snapshot, setSnapshot] = useState<DesktopEventSubscriptionsSnapshotDto | null>(null);
  const [targets, setTargets] = useState<EventRoutingTargetsResult | null>(null);
  const [attention, setAttention] = useState<AttentionSnapshotResult | null>(null);
  const [attentionError, setAttentionError] = useState<string | null>(null);
  const [showAttentionBoard, setShowAttentionBoard] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<EventSubscriptionRule | null>(null);
  const [presetDraft, setPresetDraft] = useState<EventRulePreset | null>(null);
  const [showUnusedPresets, setShowUnusedPresets] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'paused' | 'presets'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [deliveriesModal, setDeliveriesModal] = useState<{
    ruleName: string;
    records: readonly EventDeliveryRecord[];
  } | null>(null);
  const [testModal, setTestModal] = useState<{
    hostKey: string;
    rule: EventSubscriptionRule;
    result: TestEventSubscriptionResult;
    clientOperationId: string;
    sendingReal: boolean;
  } | null>(null);
  const loadSeqRef = useRef(0);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const activeHostKey = snapshot ? loadedHostKey : selectedHostKey;

  const refreshAttention = useCallback(async (hostKey: string, expectedSeq?: number) => {
    try {
      const attn = await window.hostDesktop.getAttentionSnapshot({
        hostKey,
        includeRemote: hostKey === 'local',
      });
      if (expectedSeq !== undefined && expectedSeq !== loadSeqRef.current) return;
      setAttention(attn);
      setAttentionError(null);
    } catch (err) {
      if (expectedSeq !== undefined && expectedSeq !== loadSeqRef.current) return;
      setAttentionError(formatUserVisibleError(err, '刷新活跃待办快照失败'));
    }
  }, []);

  const loadData = useCallback(
    async (hostKey = selectedHostKey) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      try {
        const snap = await window.hostDesktop.listEventSubscriptions({ hostKey });
        if (seq !== loadSeqRef.current) return;
        setLoadedHostKey(hostKey);
        setSnapshot(snap);
        onRuleCountChange?.(snap.result?.rules.filter((r) => r.enabled).length ?? 0);
        // Unblock page rendering immediately once rule list returns (~200ms).
        // Fetch routing targets in the background without delaying presets or rule list!
        setLoading(false);
        if (snap.result) {
          void window.hostDesktop
            .listEventRoutingTargets({ hostKey })
            .then((tgts) => {
              if (seq === loadSeqRef.current) setTargets(tgts);
            })
            .catch(() => {
              /* Fallback to snapshot.hosts inside editor */
            });
        } else {
          setTargets(null);
          setAttention(null);
          setAttentionError(null);
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setLoading(false);
        onToast(formatUserVisibleError(err, '读取事件订阅规则失败'), 'danger');
      }
    },
    [selectedHostKey, onRuleCountChange, onToast],
  );

  useEffect(() => {
    // Immediately isolate view when switching managed Host so stale rules/modals never target new Host
    setSnapshot(null);
    setTargets(null);
    setAttention(null);
    setAttentionError(null);
    setEditorOpen(false);
    setEditingRule(null);
    setPresetDraft(null);
    setTestModal(null);
    setDeliveriesModal(null);
    void loadData(selectedHostKey);
  }, [selectedHostKey, loadData]);

  useEffect(() => {
    const unsubscribe = window.hostDesktop.onStateChanged(() => {
      if (loadingRef.current) return;
      const current = snapshotRef.current;
      if (!current || current.hostKey !== 'local' || current.result) return;
      void loadData('local');
    });
    return unsubscribe;
  }, [loadData]);

  useEffect(() => {
    if (!showAttentionBoard) return;
    void refreshAttention(activeHostKey, loadSeqRef.current);
    const timer = window.setInterval(() => {
      void refreshAttention(activeHostKey, loadSeqRef.current);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [showAttentionBoard, activeHostKey, refreshAttention]);

  const handleCreate = async (input: CreateEventSubscriptionInput) => {
    const seq = loadSeqRef.current;
    const hostKey = activeHostKey;
    setSaving(true);
    try {
      await window.hostDesktop.createEventSubscription({ hostKey, input });
      if (seq !== loadSeqRef.current) return;
      setEditorOpen(false);
      setEditingRule(null);
      setPresetDraft(null);
      onToast('事件订阅规则已创建', 'success');
      await loadData(hostKey);
    } finally {
      if (seq === loadSeqRef.current) setSaving(false);
    }
  };

  const handleUpdate = async (ruleId: string, patch: UpdateEventSubscriptionInput) => {
    const seq = loadSeqRef.current;
    const hostKey = activeHostKey;
    setSaving(true);
    try {
      await window.hostDesktop.updateEventSubscription({
        hostKey,
        ruleId,
        patch,
      });
      if (seq !== loadSeqRef.current) return;
      setEditorOpen(false);
      setEditingRule(null);
      setPresetDraft(null);
      onToast('事件订阅规则已更新', 'success');
      await loadData(hostKey);
    } finally {
      if (seq === loadSeqRef.current) setSaving(false);
    }
  };

  const handleToggle = async (rule: EventSubscriptionRule) => {
    const seq = loadSeqRef.current;
    const hostKey = activeHostKey;
    try {
      await window.hostDesktop.setEventSubscriptionEnabled({
        hostKey,
        ruleId: rule.id,
        enabled: !rule.enabled,
      });
      if (seq !== loadSeqRef.current) return;
      onToast(rule.enabled ? '规则已暂停' : '规则已启用', 'success');
      await loadData(hostKey);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToast(formatUserVisibleError(err, '切换规则状态失败'), 'danger');
    }
  };

  const handleDelete = async (rule: EventSubscriptionRule) => {
    const seq = loadSeqRef.current;
    const hostKey = activeHostKey;
    try {
      await window.hostDesktop.deleteEventSubscription({
        hostKey,
        ruleId: rule.id,
      });
      if (seq !== loadSeqRef.current) return;
      onToast('规则已删除', 'success');
      await loadData(hostKey);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToast(formatUserVisibleError(err, '删除规则失败'), 'danger');
    }
  };

  const handleShowDeliveries = async (rule: EventSubscriptionRule) => {
    const seq = loadSeqRef.current;
    try {
      const res = await window.hostDesktop.listEventDeliveries({
        hostKey: activeHostKey,
        ruleId: rule.id,
        limit: 30,
      });
      if (seq !== loadSeqRef.current) return;
      setDeliveriesModal({ ruleName: rule.name, records: res.deliveries });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToast(formatUserVisibleError(err, '读取投递日志失败'), 'danger');
    }
  };

  const handleDryRunTest = async (rule: EventSubscriptionRule) => {
    const seq = loadSeqRef.current;
    const hostKey = activeHostKey;
    try {
      const result = await window.hostDesktop.testEventSubscription({
        hostKey,
        ruleId: rule.id,
        dryRun: true,
      });
      if (seq !== loadSeqRef.current) return;
      setTestModal({
        hostKey,
        rule,
        result,
        clientOperationId: crypto.randomUUID(),
        sendingReal: false,
      });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToast(formatUserVisibleError(err, '试运行预览失败'), 'danger');
    }
  };

  const handleSendRealTest = async (forceNewOp = false) => {
    if (!testModal) return;
    const seq = loadSeqRef.current;
    const opId = forceNewOp ? crypto.randomUUID() : testModal.clientOperationId;
    const targetHost = testModal.hostKey;
    const targetRule = testModal.rule;
    setTestModal((prev) => (prev ? { ...prev, clientOperationId: opId, sendingReal: true } : null));
    try {
      const result = await window.hostDesktop.testEventSubscription({
        hostKey: targetHost,
        ruleId: targetRule.id,
        dryRun: false,
        clientOperationId: opId,
      });
      if (seq !== loadSeqRef.current) return;
      // Rotate opId only after a terminal confirmed result; keep same opId on outcome_unknown for receipt lookup
      const nextOpId = result.delivery?.status === 'outcome_unknown' ? opId : crypto.randomUUID();
      setTestModal({
        hostKey: targetHost,
        rule: targetRule,
        result,
        clientOperationId: nextOpId,
        sendingReal: false,
      });
      onToast(
        result.delivery?.status === 'delivered'
          ? '测试事件已成功投递至目标对话'
          : `测试投递结果：${result.delivery?.status ?? result.errorMessage ?? '失败'}`,
        result.delivery?.status === 'delivered' ? 'success' : 'danger',
      );
      await loadData(targetHost);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      // Keep the EXACT same clientOperationId on error/timeout so retrying checks the original operation!
      setTestModal((prev) => (prev ? { ...prev, sendingReal: false } : null));
      onToast(
        formatUserVisibleError(err, '发送测试事件失败（可点重试以同一操作 ID 核对回执）'),
        'danger',
      );
    }
  };

  const hostNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of snapshot?.hosts ?? []) {
      if (h.hostId) map.set(h.hostId, h.isLocal ? `${h.hostName}（本机）` : h.hostName);
    }
    for (const h of targets?.hosts ?? []) {
      map.set(h.hostId, h.isLocal ? `${h.name}（本机）` : h.name);
    }
    return map;
  }, [snapshot?.hosts, targets?.hosts]);

  const formatHosts = (hosts: EventSubscriptionRule['match']['hosts']) => {
    if (hosts === 'self') return '仅本机';
    if (hosts === 'all_paired') return '全设备（跨机）';
    return hosts
      .map((id) => (id === 'self' ? '本机' : (hostNameById.get(id) ?? id.slice(0, 8))))
      .join('、');
  };

  const rules = snapshot?.result?.rules ?? [];
  const sources = snapshot?.result?.sources ?? [];
  const activeCount = attention?.items.length ?? snapshot?.result?.activeAttentionCount ?? 0;

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredRules = useMemo(() => {
    if (statusFilter === 'presets') return [];
    return rules.filter((rule) => {
      if (statusFilter === 'enabled' && !rule.enabled) return false;
      if (statusFilter === 'paused' && rule.enabled) return false;
      if (!normalizedQuery) return true;
      const eventLabels = rule.match.eventTypes.map((t) => EVENT_TYPE_LABELS[t] ?? t).join(' ');
      const targetText = `${rule.handler.agent} ${rule.handler.threadTitleHint ?? ''} ${rule.handler.threadId}`;
      const hay =
        `${rule.name} ${rule.description ?? ''} ${eventLabels} ${targetText}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [rules, statusFilter, normalizedQuery]);

  const availablePresets = useMemo(() => {
    if (statusFilter === 'enabled' || statusFilter === 'paused') return [];
    const existingNames = new Set(rules.map((r) => r.name.trim()));
    return BUILTIN_EVENT_PRESETS.filter((p) => {
      if (p.requiresLocalOwner && activeHostKey !== 'local') return false;
      if (existingNames.has(p.name.trim())) return false;
      if (!normalizedQuery) return true;
      const eventLabels = p.eventTypes.map((t) => EVENT_TYPE_LABELS[t] ?? t).join(' ');
      const hay = `${p.name} ${p.description} ${eventLabels}`.toLowerCase();
      return hay.includes(normalizedQuery);
    });
  }, [rules, activeHostKey, statusFilter, normalizedQuery]);

  const showPresetsExpanded =
    statusFilter === 'presets' ||
    Boolean(normalizedQuery) ||
    rules.length === 0 ||
    showUnusedPresets;

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="event-toolbar">
        <div className="event-toolbar-left">
          <select
            className="input event-toolbar-filter"
            aria-label="筛选规则状态"
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as 'all' | 'enabled' | 'paused' | 'presets')
            }
          >
            <option value="all">全部规则（{rules.length}）</option>
            <option value="enabled">运行中（{rules.filter((r) => r.enabled).length}）</option>
            <option value="paused">已暂停（{rules.filter((r) => !r.enabled).length}）</option>
            <option value="presets">预设模板（未启动）</option>
          </select>

          <div className="event-toolbar-search">
            <span className="event-conv-search-icon" aria-hidden="true">
              <svg
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              >
                <circle cx="7" cy="7" r="4.8" />
                <path d="m10.8 10.8 3 3" />
              </svg>
            </span>
            <input
              type="text"
              className="input event-toolbar-search-input"
              aria-label="搜索事件订阅规则"
              placeholder="搜索规则名称、事件或对话…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="event-conv-clear"
                aria-label="清空搜索"
                onClick={() => setSearchQuery('')}
              >
                ×
              </button>
            )}
          </div>
        </div>

        <div className="event-toolbar-right">
          <button
            type="button"
            className={`btn btn-sm${showAttentionBoard ? ' is-active' : ''}`}
            onClick={() => setShowAttentionBoard((v) => !v)}
          >
            待办（{activeCount}）
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void loadData(selectedHostKey)}
            disabled={loading}
          >
            {loading ? '刷新中…' : '刷新'}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={Boolean(snapshot?.error)}
            onClick={() => {
              setEditingRule(null);
              setPresetDraft(null);
              setEditorOpen(true);
            }}
          >
            + 新建规则
          </button>
        </div>
      </div>

      {snapshot?.error && (
        <div className="card" style={{ padding: 12 }}>
          <span className="pill pill-danger">{snapshot.error}</span>
        </div>
      )}

      {(sources.length > 0 || (snapshot?.hosts?.length ?? 0) > 1) && (
        <div className="event-status-strip">
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {sources.length > 0 && (
              <>
                <span className="pref-desc" style={{ margin: 0 }}>
                  事件源：
                </span>
                {sources.map((src) => {
                  const [label, tone] = SOURCE_STATE_LABELS[src.state] ?? [src.state, 'neutral'];
                  return (
                    <span
                      key={src.hostId}
                      className={`pill pill-${tone}`}
                      title={src.lastError ?? undefined}
                    >
                      {src.hostName}
                      {src.isLocal ? '（本机）' : ''} · {label} · 待办 {src.activeAttentionCount}
                    </span>
                  );
                })}
              </>
            )}
          </div>
          {(snapshot?.hosts?.length ?? 0) > 1 && (
            <label className="event-host-mini">
              <span className="pref-desc" style={{ margin: 0 }}>
                托管机
              </span>
              <select
                className="input event-host-mini-select"
                aria-label="切换规则托管机"
                value={selectedHostKey}
                onChange={(e) => setSelectedHostKey(e.target.value)}
              >
                {(snapshot?.hosts ?? []).map((h) => (
                  <option key={h.hostKey} value={h.hostKey}>
                    {h.hostName}
                    {h.isLocal ? '（本机）' : ''}
                    {!h.reachable ? ' · 未连接' : !h.supported ? ' · 旧版' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {showAttentionBoard && (
        <div className="card" style={{ padding: 14 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 10,
            }}
          >
            <strong>
              当前活跃待办状态板（{attention ? `${attention.items.length} 项` : '未知'}）
              {attention?.checkedAt && (
                <span className="pref-desc" style={{ marginLeft: 8, fontWeight: 400 }}>
                  更新于 {new Date(attention.checkedAt).toLocaleTimeString()} ·{' '}
                  {activeHostKey === 'local' ? '含已配对远端' : '仅当前托管机'}
                </span>
              )}
            </strong>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void refreshAttention(activeHostKey, loadSeqRef.current)}
              >
                刷新快照
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowAttentionBoard(false)}
              >
                收起
              </button>
            </div>
          </div>
          {attentionError && (
            <div className="pill pill-danger" style={{ display: 'block', marginBottom: 8 }}>
              快照读取异常（以下如存在数据可能已过期）：{attentionError}
            </div>
          )}
          {!attention ? (
            <div className="pref-desc">
              {attentionError ? '未能取得当前待办快照，请稍后刷新重试。' : '正在读取活跃待办…'}
            </div>
          ) : attention.items.length === 0 ? (
            <div className="pref-desc">当前无待处理审批、提问或待确认计划。</div>
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              {attention.items.map((item) => (
                <div
                  key={item.eventKey}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    border: '1px solid var(--border-subtle, rgba(128,128,128,0.2))',
                  }}
                >
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span className="pill pill-warn">
                      {EVENT_TYPE_LABELS[item.type] ?? item.type}
                    </span>
                    <strong>{item.source.threadTitle}</strong>
                    <span className="pref-desc" style={{ margin: 0 }}>
                      {item.source.hostName} · {item.source.agent}
                      {item.source.projectName ? ` · ${item.source.projectName}` : ''}
                    </span>
                  </div>
                  {(item.payload.summary || item.payload.detail) && (
                    <div className="pref-desc" style={{ marginTop: 4 }}>
                      {item.payload.summary || item.payload.detail}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {filteredRules.length > 0 && (
        <div style={{ display: 'grid', gap: 10 }}>
          {filteredRules.map((rule) => {
            const last = rule.lastDelivery;
            const lastBadge = last
              ? (DELIVERY_STATUS_LABELS[last.status] ?? [last.status, 'neutral'])
              : null;
            const targetHostLabel =
              rule.handler.hostId === 'self'
                ? '本机'
                : (hostNameById.get(rule.handler.hostId) ?? rule.handler.hostId.slice(0, 8));
            const isNewSession = rule.handler.sessionMode === 'new';
            return (
              <div
                key={rule.id}
                className="card"
                style={{ padding: '12px 14px', display: 'grid', gap: 6 }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 10,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong>{rule.name}</strong>
                    <span className={`pill ${rule.enabled ? 'pill-success' : 'pill-neutral'}`}>
                      {rule.enabled ? '运行中' : '已暂停'}
                    </span>
                    <span className="pill pill-neutral">
                      {isNewSession
                        ? '新建对话'
                        : rule.handler.deliveryMode === 'steer'
                          ? 'Steer'
                          : rule.handler.deliveryMode}
                    </span>
                    {lastBadge && (
                      <span
                        className={`pill pill-${lastBadge[1]}`}
                        title={last?.errorMessage ?? undefined}
                      >
                        最近：{lastBadge[0]}
                      </span>
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleToggle(rule)}
                    >
                      {rule.enabled ? '暂停' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleDryRunTest(rule)}
                    >
                      试运行
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleShowDeliveries(rule)}
                    >
                      日志
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setPresetDraft(null);
                        setEditingRule(rule);
                        setEditorOpen(true);
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleDelete(rule)}
                    >
                      删除
                    </button>
                  </div>
                </div>

                {rule.description && (
                  <div className="pref-desc" style={{ margin: 0 }}>
                    {rule.description}
                  </div>
                )}

                <div className="event-rule-flow">
                  <span className="event-flow-text">当</span>
                  <span className="event-tag event-tag--scope">
                    {formatHosts(rule.match.hosts)}
                    {rule.match.agents.length > 0 ? ` · ${rule.match.agents.join('/')}` : ''}
                  </span>
                  <span className="event-flow-text">出现</span>
                  {rule.match.eventTypes.map((t) => (
                    <span
                      key={t}
                      className={`event-tag event-tag--${EVENT_TYPE_TONE[t] ?? 'neutral'}`}
                    >
                      {EVENT_TYPE_LABELS[t] ?? t}
                    </span>
                  ))}
                  <span className="event-flow-arrow" aria-hidden="true">
                    →
                  </span>
                  <span className="event-flow-text">{isNewSession ? '自动' : '交由'}</span>
                  <span className="event-tag event-tag--target">
                    {targetHostLabel} · {rule.handler.agent} ·{' '}
                    {isNewSession
                      ? rule.handler.threadTitleHint
                        ? `新建对话（${rule.handler.threadTitleHint}）`
                        : '每次新建对话'
                      : rule.handler.threadTitleHint || rule.handler.threadId.slice(0, 12)}
                  </span>
                  <span className="event-flow-text">处理</span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!snapshot?.error && availablePresets.length > 0 && (
        <div className="event-presets-panel">
          <div className="event-presets-head">
            <div className="event-presets-title-group">
              <span className="event-presets-heading">
                {rules.length === 0 ? '预设规则' : '更多预设规则'}
              </span>
              <span className="event-presets-sub">未启动 · 关联对话即可快速启用</span>
            </div>
            {rules.length > 0 && statusFilter !== 'presets' && !normalizedQuery && (
              <button
                type="button"
                className="event-link-toggle"
                onClick={() => setShowUnusedPresets((v) => !v)}
              >
                {showPresetsExpanded ? '收起' : `展开（${availablePresets.length}）`}
              </button>
            )}
          </div>

          {showPresetsExpanded && (
            <div className="event-preset-group" role="list" aria-label="预设事件订阅规则">
              {availablePresets.map((preset) => (
                <div key={preset.id} className="event-preset-row" role="listitem">
                  <div className="event-preset-main">
                    <div className="event-preset-line1">
                      <span className="event-preset-dot" aria-hidden="true" />
                      <span className="event-preset-name">{preset.name}</span>
                      <span className="event-preset-status">未启动</span>
                    </div>
                    <div className="event-preset-flow">
                      <span className="event-flow-text">当</span>
                      <span className="event-tag event-tag--scope">{preset.scopeLabel}</span>
                      <span className="event-flow-text">出现</span>
                      {preset.eventTypes.map((t) => (
                        <span
                          key={t}
                          className={`event-tag event-tag--${EVENT_TYPE_TONE[t] ?? 'neutral'}`}
                        >
                          {EVENT_TYPE_LABELS[t] ?? t}
                        </span>
                      ))}
                      <span className="event-flow-arrow" aria-hidden="true">
                        →
                      </span>
                      <span className="event-flow-text">{preset.actionPrefix}</span>
                      <span
                        className={`event-tag ${
                          preset.sessionMode === 'new'
                            ? 'event-tag--target'
                            : 'event-tag--placeholder'
                        }`}
                      >
                        {preset.targetSlotLabel}
                      </span>
                      {preset.actionSuffix && (
                        <span className="event-flow-text">{preset.actionSuffix}</span>
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm event-preset-action"
                    disabled={Boolean(snapshot?.error)}
                    onClick={() => {
                      setEditingRule(null);
                      setPresetDraft(preset);
                      setEditorOpen(true);
                    }}
                  >
                    {preset.sessionMode === 'new' ? '配置启用' : '关联对话'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {!loading &&
        !snapshot?.error &&
        filteredRules.length === 0 &&
        availablePresets.length === 0 && (
          <div className="card" style={{ padding: 20, textAlign: 'center' }}>
            <div className="pref-desc" style={{ margin: 0 }}>
              {normalizedQuery
                ? `未找到匹配「${searchQuery.trim()}」的规则或预设`
                : '当前筛选条件下暂无规则'}
            </div>
          </div>
        )}

      {editorOpen && (
        <EventRuleEditor
          ownerHostKey={activeHostKey}
          targets={targets}
          fallbackHosts={snapshot?.hosts}
          editingRule={editingRule}
          presetDraft={presetDraft}
          saving={saving}
          onCancel={() => {
            setEditorOpen(false);
            setEditingRule(null);
            setPresetDraft(null);
          }}
          onSubmitCreate={handleCreate}
          onSubmitUpdate={handleUpdate}
        />
      )}

      {deliveriesModal && (
        <AppDialog
          title={`投递日志 · ${deliveriesModal.ruleName}`}
          subtitle={`最近 ${deliveriesModal.records.length} 条投递与拦截记录`}
          size="lg"
          onClose={() => setDeliveriesModal(null)}
          testId="event-deliveries-dialog"
          footerActions={
            <button type="button" className="btn" onClick={() => setDeliveriesModal(null)}>
              关闭
            </button>
          }
        >
          {deliveriesModal.records.length === 0 ? (
            <div className="pref-desc">暂无投递记录。</div>
          ) : (
            <div className="event-deliveries-list">
              {deliveriesModal.records.map((rec) => {
                const [label, tone] = DELIVERY_STATUS_LABELS[rec.status] ?? [rec.status, 'neutral'];
                return (
                  <div key={rec.deliveryId} className="event-delivery-item">
                    <div
                      style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
                    >
                      <span className={`pill pill-${tone}`}>{label}</span>
                      <span className="pref-desc" style={{ margin: 0 }}>
                        {new Date(rec.occurredAt).toLocaleString()}
                      </span>
                      {rec.attemptedMode && (
                        <span className="pill pill-neutral">执行: {rec.attemptedMode}</span>
                      )}
                      {rec.targetThreadId && rec.targetThreadId !== '(new)' && (
                        <span className="pill pill-neutral" title={rec.targetThreadId}>
                          会话: {rec.targetThreadId.slice(0, 10)}
                        </span>
                      )}
                      {rec.fallbackReason && (
                        <span className="pill pill-warn">{rec.fallbackReason}</span>
                      )}
                    </div>
                    <div style={{ fontSize: 13, marginTop: 4 }}>{rec.eventSummary}</div>
                    {rec.errorMessage && (
                      <div className="pref-desc" style={{ marginTop: 2 }}>
                        {rec.errorMessage}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </AppDialog>
      )}

      {testModal && (
        <AppDialog
          title={`试运行 · ${testModal.rule.name}`}
          subtitle="预览消息内容并检测目标可达性；点击右下角按钮可实际试发一条测试消息"
          size="lg"
          busy={testModal.sendingReal}
          error={testModal.result.errorMessage ?? null}
          onClose={() => setTestModal(null)}
          testId="event-test-dialog"
          footerActions={
            <>
              <button
                type="button"
                className="btn"
                disabled={testModal.sendingReal}
                onClick={() => setTestModal(null)}
              >
                关闭
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!testModal.result.targetReachable || testModal.sendingReal}
                onClick={() => void handleSendRealTest(false)}
              >
                {testModal.sendingReal
                  ? '发送中…'
                  : testModal.result.delivery?.status === 'outcome_unknown'
                    ? '核对原试发回执（不重发）'
                    : testModal.rule.handler.sessionMode === 'new'
                      ? '新建一个测试对话试发'
                      : '向目标发送一条 [测试事件]'}
              </button>
              {testModal.result.delivery?.status === 'outcome_unknown' && (
                <button
                  type="button"
                  className="btn"
                  disabled={testModal.sendingReal}
                  onClick={() => void handleSendRealTest(true)}
                >
                  使用新操作 ID 另发一次
                </button>
              )}
            </>
          }
        >
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <span
              className={`pill ${testModal.result.targetReachable ? 'pill-success' : 'pill-danger'}`}
            >
              {testModal.result.targetReachable ? '目标可达' : '目标不可达'}
            </span>
            {testModal.result.targetState && (
              <span className="pill pill-neutral">状态: {testModal.result.targetState}</span>
            )}
            {testModal.result.resolvedMode && (
              <span className="pill pill-neutral">
                预计投递模式:{' '}
                {testModal.rule.handler.sessionMode === 'new'
                  ? '新建对话'
                  : testModal.result.resolvedMode}
              </span>
            )}
            <span className="pill pill-neutral">
              当前匹配活跃待办: {testModal.result.activeMatchingCount}
            </span>
          </div>
          <pre className="event-preview-pre">{testModal.result.renderedPreview}</pre>
        </AppDialog>
      )}
    </div>
  );
}
