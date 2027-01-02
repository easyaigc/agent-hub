import { useCallback, useEffect, useRef, useState } from 'react';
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
import { EventRuleEditor } from './EventRuleEditor.js';

interface EventSubscriptionsPageProps {
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
  onRuleCountChange?: (count: number) => void;
}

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
        if (snap.result) {
          const [tgtsRes, attnRes] = await Promise.allSettled([
            window.hostDesktop.listEventRoutingTargets({ hostKey }),
            window.hostDesktop.getAttentionSnapshot({
              hostKey,
              includeRemote: hostKey === 'local',
            }),
          ]);
          if (seq !== loadSeqRef.current) return;
          setTargets(tgtsRes.status === 'fulfilled' ? tgtsRes.value : null);
          if (attnRes.status === 'fulfilled') {
            setAttention(attnRes.value);
            setAttentionError(null);
          } else {
            setAttentionError(formatUserVisibleError(attnRes.reason, '读取活跃待办快照失败'));
          }
        } else {
          setTargets(null);
          setAttention(null);
          setAttentionError(null);
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        onToast(formatUserVisibleError(err, '读取事件订阅规则失败'), 'danger');
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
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

  const hostNameById = new Map<string, string>();
  for (const h of targets?.hosts ?? []) {
    hostNameById.set(h.hostId, h.isLocal ? `${h.name}（本机）` : h.name);
  }
  const formatHosts = (hosts: EventSubscriptionRule['match']['hosts']) => {
    if (hosts === 'self') return '仅当前托管机';
    if (hosts === 'all_paired') return '当前机 + 全部已配对设备';
    return hosts
      .map((id) => (id === 'self' ? '本机' : (hostNameById.get(id) ?? id.slice(0, 8))))
      .join('、');
  };

  const rules = snapshot?.result?.rules ?? [];
  const sources = snapshot?.result?.sources ?? [];
  const activeCount = attention?.items.length ?? snapshot?.result?.activeAttentionCount ?? 0;

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <div
        className="card"
        style={{
          padding: 14,
          display: 'flex',
          flexWrap: 'wrap',
          gap: 10,
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <span className="pref-desc" style={{ margin: 0 }}>
              规则托管主机
            </span>
            <select
              className="input"
              style={{ width: 'auto', minWidth: 200 }}
              value={selectedHostKey}
              onChange={(e) => setSelectedHostKey(e.target.value)}
            >
              {(snapshot?.hosts ?? []).map((h) => (
                <option key={h.hostKey} value={h.hostKey}>
                  {h.hostName}
                  {h.isLocal ? '（本机）' : ''}
                  {!h.reachable ? ' · 未连接' : !h.supported ? ' · 版本较旧' : ''}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowAttentionBoard((v) => !v)}
          >
            实时待办状态板（{activeCount}）
          </button>
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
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
            disabled={!snapshot?.result}
            onClick={() => {
              setEditingRule(null);
              setEditorOpen(true);
            }}
          >
            + 新建事件规则
          </button>
        </div>
      </div>

      {snapshot?.error && (
        <div className="card" style={{ padding: 14 }}>
          <span className="pill pill-danger">{snapshot.error}</span>
        </div>
      )}

      {sources.length > 0 && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="pref-desc" style={{ margin: 0 }}>
            事件源状态：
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

      {!loading && snapshot?.result && rules.length === 0 && (
        <div className="card" style={{ padding: 24, textAlign: 'center' }}>
          <div className="pref-label" style={{ marginBottom: 6 }}>
            尚未配置事件订阅规则
          </div>
          <div className="pref-desc" style={{ marginBottom: 14 }}>
            配置后，当本机或已配对电脑上的对话爆发审批、提问或待确认计划时，Host
            将第一时间自动同步并 Steer 唤醒指定的总控对话。
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setEditingRule(null);
              setEditorOpen(true);
            }}
          >
            + 创建第一条事件订阅规则
          </button>
        </div>
      )}

      <div style={{ display: 'grid', gap: 12 }}>
        {rules.map((rule) => {
          const last = rule.lastDelivery;
          const lastBadge = last
            ? (DELIVERY_STATUS_LABELS[last.status] ?? [last.status, 'neutral'])
            : null;
          const targetHostLabel =
            rule.handler.hostId === 'self'
              ? '当前托管机'
              : (hostNameById.get(rule.handler.hostId) ?? rule.handler.hostId.slice(0, 8));
          return (
            <div key={rule.id} className="card" style={{ padding: 14, display: 'grid', gap: 8 }}>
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
                    模式：
                    {rule.handler.deliveryMode === 'steer'
                      ? 'Steer 立即介入'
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
                    投递日志
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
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

              {rule.description && <div className="pref-desc">{rule.description}</div>}

              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 13 }}>
                <div>
                  <span className="pref-desc">订阅事件：</span>
                  {rule.match.eventTypes.map((t) => EVENT_TYPE_LABELS[t] ?? t).join('、')}
                </div>
                <div>
                  <span className="pref-desc">来源设备：</span>
                  {formatHosts(rule.match.hosts)}
                </div>
                <div>
                  <span className="pref-desc">来源客户端：</span>
                  {rule.match.agents.length === 0 ? '全部' : rule.match.agents.join('、')}
                </div>
                <div>
                  <span className="pref-desc">处理目标：</span>
                  {targetHostLabel} · {rule.handler.agent} ·{' '}
                  {rule.handler.threadTitleHint || rule.handler.threadId.slice(0, 12)}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {editorOpen && (
        <EventRuleEditor
          ownerHostKey={selectedHostKey}
          targets={targets}
          editingRule={editingRule}
          saving={saving}
          onCancel={() => {
            setEditorOpen(false);
            setEditingRule(null);
          }}
          onSubmitCreate={handleCreate}
          onSubmitUpdate={handleUpdate}
        />
      )}

      {deliveriesModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="投递日志">
          <div
            className="modal-card"
            style={{ maxWidth: 680, width: '92vw', maxHeight: '80vh', overflowY: 'auto' }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 12,
              }}
            >
              <h3 style={{ margin: 0 }}>投递日志 · {deliveriesModal.ruleName}</h3>
              <button type="button" className="btn btn-sm" onClick={() => setDeliveriesModal(null)}>
                关闭
              </button>
            </div>
            {deliveriesModal.records.length === 0 ? (
              <div className="pref-desc">暂无投递记录。</div>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {deliveriesModal.records.map((rec) => {
                  const [label, tone] = DELIVERY_STATUS_LABELS[rec.status] ?? [
                    rec.status,
                    'neutral',
                  ];
                  return (
                    <div
                      key={rec.deliveryId}
                      style={{
                        padding: 10,
                        borderRadius: 8,
                        border: '1px solid var(--border-subtle, rgba(128,128,128,0.2))',
                      }}
                    >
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
          </div>
        </div>
      )}

      {testModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="规则试运行">
          <div
            className="modal-card"
            style={{ maxWidth: 680, width: '92vw', maxHeight: '85vh', overflowY: 'auto' }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 12,
              }}
            >
              <h3 style={{ margin: 0 }}>试运行 · {testModal.rule.name}</h3>
              <button type="button" className="btn btn-sm" onClick={() => setTestModal(null)}>
                关闭
              </button>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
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
                  预计投递模式: {testModal.result.resolvedMode}
                </span>
              )}
              <span className="pill pill-neutral">
                当前匹配活跃待办: {testModal.result.activeMatchingCount}
              </span>
            </div>
            {testModal.result.errorMessage && (
              <div
                className="pill pill-danger"
                style={{ display: 'block', marginBottom: 10, padding: '6px 10px' }}
              >
                {testModal.result.errorMessage}
              </div>
            )}
            <pre
              style={{
                whiteSpace: 'pre-wrap',
                fontSize: 12,
                padding: 10,
                borderRadius: 8,
                background: 'rgba(128,128,128,0.1)',
                maxHeight: 300,
                overflowY: 'auto',
              }}
            >
              {testModal.result.renderedPreview}
            </pre>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
              <button type="button" className="btn" onClick={() => setTestModal(null)}>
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
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
