import { useEffect, useState } from 'react';
import {
  DEFAULT_SUBSCRIBED_EVENT_TYPES,
  type CreateEventSubscriptionInput,
  type EventDeliveryMode,
  type EventRoutingConversationOption,
  type EventRoutingTargetsResult,
  type EventSubscriptionRule,
  type HubEventAgent,
  type SteerUnavailablePolicy,
  type UpdateEventSubscriptionInput,
} from '@codex-manage/protocol';

const PRIMARY_EVENT_TYPES = [
  { id: 'approval', label: '审批请求', desc: '命令执行、文件修改或工具权限审批' },
  { id: 'question', label: '提问等待', desc: '同步或异步需要回答的问题' },
  { id: 'plan', label: '待确认计划', desc: 'Codex 生成执行计划等待确认' },
] as const;

const EXTRA_EVENT_TYPES = [
  { id: 'failed', label: '任务失败', desc: '对话运行轮次异常失败' },
  { id: 'uncertain', label: '结果未知', desc: '提交消息结果未确认，需人工核对' },
  { id: 'completed', label: '任务完成', desc: '运行轮次正常结束' },
  { id: 'paused', label: '任务暂停', desc: '运行状态进入暂停' },
  { id: 'interrupted', label: '任务中断', desc: '运行轮次被取消或中断' },
] as const;

const AGENT_OPTIONS: readonly { id: HubEventAgent; label: string }[] = [
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'easywork', label: 'EasyWork' },
];

interface EventRuleEditorProps {
  ownerHostKey: string;
  targets: EventRoutingTargetsResult | null;
  editingRule: EventSubscriptionRule | null;
  saving: boolean;
  onCancel: () => void;
  onSubmitCreate: (input: CreateEventSubscriptionInput) => Promise<void>;
  onSubmitUpdate: (ruleId: string, patch: UpdateEventSubscriptionInput) => Promise<void>;
}

export function EventRuleEditor({
  ownerHostKey,
  targets,
  editingRule,
  saving,
  onCancel,
  onSubmitCreate,
  onSubmitUpdate,
}: EventRuleEditorProps) {
  const isRemoteManagedHost = ownerHostKey !== 'local';
  const localHostMeta = targets?.hosts.find((h) => h.isLocal) ?? targets?.hosts[0];
  const supportedHostAgents: readonly HubEventAgent[] = localHostMeta?.agents.length
    ? isRemoteManagedHost
      ? localHostMeta.agents.filter((a) => a !== 'easywork')
      : localHostMeta.agents
    : isRemoteManagedHost
      ? (['codex', 'antigravity'] as const)
      : (['codex', 'antigravity', 'easywork'] as const);
  const availableAgentOptions = AGENT_OPTIONS.filter((a) => supportedHostAgents.includes(a.id));
  const defaultTargetAgent: HubEventAgent = supportedHostAgents.includes('antigravity')
    ? 'antigravity'
    : (supportedHostAgents[0] ?? 'codex');

  const [name, setName] = useState(editingRule?.name ?? '');
  const [description, setDescription] = useState(editingRule?.description ?? '');
  const [enabled, setEnabled] = useState(editingRule?.enabled ?? true);

  const [eventTypes, setEventTypes] = useState<string[]>(
    editingRule ? [...editingRule.match.eventTypes] : [...DEFAULT_SUBSCRIBED_EVENT_TYPES],
  );
  const [showExtraEvents, setShowExtraEvents] = useState(
    Boolean(
      editingRule?.match.eventTypes.some((t) =>
        EXTRA_EVENT_TYPES.some((extra) => extra.id === t),
      ) || editingRule?.match.phases.includes('resolved'),
    ),
  );
  const initialIncludeResolved = Boolean(editingRule?.match.phases.includes('resolved'));
  const [includeResolved, setIncludeResolved] = useState(initialIncludeResolved);

  const initialHostMode: 'self' | 'all_paired' | 'custom' = !editingRule
    ? 'self'
    : editingRule.match.hosts === 'self'
      ? 'self'
      : editingRule.match.hosts === 'all_paired'
        ? 'all_paired'
        : 'custom';
  const [sourceHostMode, setSourceHostMode] = useState<'self' | 'all_paired' | 'custom'>(
    isRemoteManagedHost && !editingRule ? 'self' : initialHostMode,
  );
  const [selectedSourceHosts, setSelectedSourceHosts] = useState<string[]>(
    Array.isArray(editingRule?.match.hosts) ? [...editingRule.match.hosts] : ['self'],
  );
  const [sourceAgents, setSourceAgents] = useState<HubEventAgent[]>(
    editingRule ? [...editingRule.match.agents] : [],
  );
  const [excludeTitles, setExcludeTitles] = useState(
    editingRule?.match.excludeTitlePatterns?.join(', ') ?? '',
  );

  const [targetHostId, setTargetHostId] = useState(editingRule?.handler.hostId ?? 'self');
  const selectedTargetHostMeta =
    targetHostId === 'self' ? localHostMeta : targets?.hosts.find((h) => h.hostId === targetHostId);
  const targetHostAgents: readonly HubEventAgent[] = selectedTargetHostMeta?.agents.length
    ? isRemoteManagedHost
      ? selectedTargetHostMeta.agents.filter((a) => a !== 'easywork')
      : selectedTargetHostMeta.agents
    : supportedHostAgents;
  const targetAgentOptions = AGENT_OPTIONS.filter((a) => targetHostAgents.includes(a.id));
  const [targetAgent, setTargetAgent] = useState<HubEventAgent>(
    editingRule?.handler.agent ?? defaultTargetAgent,
  );
  const [targetThreadId, setTargetThreadId] = useState(editingRule?.handler.threadId ?? '');
  const [targetThreadTitleHint, setTargetThreadTitleHint] = useState(
    editingRule?.handler.threadTitleHint ?? '',
  );
  const [deliveryMode, setDeliveryMode] = useState<EventDeliveryMode>(
    editingRule?.handler.deliveryMode ?? 'steer',
  );
  const [onSteerUnavailable, setOnSteerUnavailable] = useState<SteerUnavailablePolicy>(
    editingRule?.handler.onSteerUnavailable ?? 'queue',
  );
  const [debounceMs, setDebounceMs] = useState(editingRule?.delivery.debounceMs ?? 1500);
  const [includeActiveSnapshot, setIncludeActiveSnapshot] = useState(
    editingRule?.handler.includeActiveSnapshot ?? true,
  );
  const [promptTemplate, setPromptTemplate] = useState(editingRule?.handler.promptTemplate ?? '');

  const [conversations, setConversations] = useState<readonly EventRoutingConversationOption[]>([]);
  const [loadingConversations, setLoadingConversations] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingConversations(true);
    window.hostDesktop
      .listEventTargetConversations({
        ownerHostKey,
        targetHostId,
        agent: targetAgent,
      })
      .then((list) => {
        if (active) setConversations(list);
      })
      .catch(() => {
        if (active) setConversations([]);
      })
      .finally(() => {
        if (active) setLoadingConversations(false);
      });
    return () => {
      active = false;
    };
  }, [ownerHostKey, targetHostId, targetAgent]);

  const toggleEventType = (id: string) => {
    setEventTypes((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const toggleSourceHost = (hostId: string) => {
    setSelectedSourceHosts((prev) =>
      prev.includes(hostId) ? prev.filter((item) => item !== hostId) : [...prev, hostId],
    );
  };

  const toggleSourceAgent = (agent: HubEventAgent) => {
    setSourceAgents((prev) =>
      prev.includes(agent) ? prev.filter((item) => item !== agent) : [...prev, agent],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError('请填写规则名称');
      return;
    }
    if (eventTypes.length === 0) {
      setFormError('请至少选择一个订阅事件类型');
      return;
    }
    if (sourceHostMode === 'custom' && selectedSourceHosts.length === 0) {
      setFormError('自定义来源设备模式下请至少选择一台设备');
      return;
    }
    const trimmedThread = targetThreadId.trim();
    if (!trimmedThread) {
      setFormError('请选择或填写目标总控对话 ID');
      return;
    }

    const hostsSpec: 'self' | 'all_paired' | string[] =
      sourceHostMode === 'self'
        ? 'self'
        : sourceHostMode === 'all_paired'
          ? 'all_paired'
          : selectedSourceHosts;
    // Preserve custom CLI phases (`updated`, `resolved`-only, etc.) on edit!
    let nextPhases: EventSubscriptionRule['match']['phases'] | undefined;
    if (editingRule) {
      if (includeResolved !== initialIncludeResolved) {
        const preserved = editingRule.match.phases.filter((p) => p !== 'resolved');
        if (includeResolved) {
          nextPhases = [...preserved, 'resolved'];
        } else {
          nextPhases = preserved.length > 0 ? preserved : ['opened', 'occurred'];
        }
      }
    } else {
      nextPhases = includeResolved ? ['opened', 'occurred', 'resolved'] : ['opened', 'occurred'];
    }
    const parsedExcludeTitles = excludeTitles
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);

    const matchedConv = conversations.find((c) => c.id === trimmedThread);
    const titleHint = matchedConv?.title ?? targetThreadTitleHint.trim();

    try {
      if (editingRule) {
        await onSubmitUpdate(editingRule.id, {
          name: trimmedName,
          description: description.trim() || null,
          enabled,
          match: {
            eventTypes,
            ...(nextPhases ? { phases: [...nextPhases] } : {}),
            hosts: hostsSpec,
            agents: sourceAgents,
            excludeTitlePatterns: parsedExcludeTitles,
          },
          handler: {
            kind: 'conversation',
            hostId: targetHostId,
            agent: targetAgent,
            threadId: trimmedThread,
            ...(titleHint ? { threadTitleHint: titleHint } : {}),
            deliveryMode,
            onSteerUnavailable,
            includeActiveSnapshot,
            promptTemplate: promptTemplate.trim(),
          },
          delivery: {
            debounceMs: Math.max(0, Math.min(30_000, Math.floor(debounceMs))),
          },
        });
      } else {
        await onSubmitCreate({
          name: trimmedName,
          ...(description.trim() ? { description: description.trim() } : {}),
          enabled,
          match: {
            eventTypes,
            phases: [...(nextPhases ?? ['opened', 'occurred'])],
            hosts: hostsSpec,
            agents: sourceAgents,
            ...(parsedExcludeTitles.length > 0
              ? { excludeTitlePatterns: parsedExcludeTitles }
              : {}),
          },
          handler: {
            kind: 'conversation',
            hostId: targetHostId,
            agent: targetAgent,
            threadId: trimmedThread,
            ...(titleHint ? { threadTitleHint: titleHint } : {}),
            deliveryMode,
            onSteerUnavailable,
            includeActiveSnapshot,
            ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
          },
          delivery: {
            debounceMs: Math.max(0, Math.min(30_000, Math.floor(debounceMs))),
          },
        });
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const hostOptions = targets?.hosts ?? [];

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="编辑事件订阅规则">
      <form
        className="modal-card"
        style={{ maxWidth: 680, width: '92vw', maxHeight: '88vh', overflowY: 'auto' }}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div
          className="modal-header"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 14,
          }}
        >
          <h3 style={{ margin: 0 }}>{editingRule ? '编辑事件订阅规则' : '新建事件订阅规则'}</h3>
          <button type="button" className="btn btn-sm" onClick={onCancel} disabled={saving}>
            关闭
          </button>
        </div>

        {formError && (
          <div
            className="pill pill-danger"
            style={{ display: 'block', marginBottom: 12, padding: '8px 12px' }}
          >
            {formError}
          </div>
        )}

        <div style={{ display: 'grid', gap: 14 }}>
          <label style={{ display: 'grid', gap: 6 }}>
            <span className="pref-label">规则名称</span>
            <input
              type="text"
              className="input"
              placeholder="例如：全机审批与提问实时同步总控"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              required
            />
          </label>

          <label style={{ display: 'grid', gap: 6 }}>
            <span className="pref-label">备注说明（可选）</span>
            <input
              type="text"
              className="input"
              placeholder="简要说明这条规则的职责范围"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={400}
            />
          </label>

          <div className="card" style={{ padding: 12 }}>
            <div className="pref-label" style={{ marginBottom: 8 }}>
              1. 订阅哪些事件
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {PRIMARY_EVENT_TYPES.map((item) => (
                <label
                  key={item.id}
                  className="pill pill-neutral"
                  style={{
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={eventTypes.includes(item.id)}
                    onChange={() => toggleEventType(item.id)}
                  />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowExtraEvents((v) => !v)}
              >
                {showExtraEvents
                  ? '收起更多生命周期事件'
                  : '展开更多事件（失败 / 结果未知 / 完成…）'}
              </button>
            </div>
            {showExtraEvents && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                {EXTRA_EVENT_TYPES.map((item) => (
                  <label
                    key={item.id}
                    className="pill pill-neutral"
                    style={{
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={eventTypes.includes(item.id)}
                      onChange={() => toggleEventType(item.id)}
                    />
                    <span>{item.label}</span>
                  </label>
                ))}
                <label
                  className="pill pill-neutral"
                  style={{
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={includeResolved}
                    onChange={(e) => setIncludeResolved(e.target.checked)}
                  />
                  <span>待办消解时也通知（默认静默更新状态板）</span>
                </label>
              </div>
            )}
          </div>

          <div className="card" style={{ padding: 12 }}>
            <div className="pref-label" style={{ marginBottom: 8 }}>
              2. 监听哪些来源（设备 × 客户端）
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
              {(
                [
                  ['self', '仅当前托管机'],
                  ['all_paired', '当前机 + 全部已配对设备（跨机）'],
                  ['custom', '自定义多选设备'],
                ] as const
              ).map(([val, label]) => {
                const disabled = isRemoteManagedHost && val !== 'self';
                return (
                  <label
                    key={val}
                    className="pill pill-neutral"
                    title={
                      disabled
                        ? '远程受限管理视角仅支持配置该托管机本机规则（防跨机代发）'
                        : undefined
                    }
                    style={{
                      cursor: disabled ? 'not-allowed' : 'pointer',
                      opacity: disabled ? 0.5 : 1,
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <input
                      type="radio"
                      name="sourceHostMode"
                      disabled={disabled}
                      checked={sourceHostMode === val}
                      onChange={() => setSourceHostMode(val)}
                    />
                    <span>{label}</span>
                  </label>
                );
              })}
            </div>

            {sourceHostMode === 'custom' && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                {hostOptions.map((h) => {
                  const key = h.isLocal ? 'self' : h.hostId;
                  return (
                    <label
                      key={h.hostId}
                      className="pill pill-neutral"
                      style={{
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={
                          selectedSourceHosts.includes(key) ||
                          selectedSourceHosts.includes(h.hostId)
                        }
                        onChange={() => toggleSourceHost(key)}
                      />
                      <span>
                        {h.name}
                        {h.isLocal ? '（本机）' : ''}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            <div
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'center',
                flexWrap: 'wrap',
                marginBottom: 10,
              }}
            >
              <span className="pref-desc" style={{ margin: 0 }}>
                客户端过滤（不勾表示全部）：
              </span>
              {availableAgentOptions.map((a) => (
                <label
                  key={a.id}
                  className="pill pill-neutral"
                  style={{
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={sourceAgents.includes(a.id)}
                    onChange={() => toggleSourceAgent(a.id)}
                  />
                  <span>{a.label}</span>
                </label>
              ))}
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span className="pref-desc">
                排除对话标题关键字（逗号分隔，自动排除总控自身与平级总控）
              </span>
              <input
                type="text"
                className="input"
                placeholder="例如：项目管理总控, 测试会话"
                value={excludeTitles}
                onChange={(e) => setExcludeTitles(e.target.value)}
              />
            </label>
          </div>

          <div className="card" style={{ padding: 12 }}>
            <div className="pref-label" style={{ marginBottom: 8 }}>
              3. 交给谁处理（支持跨机总控，默认 Steer）
            </div>
            <div
              style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 }}
            >
              <label style={{ display: 'grid', gap: 4 }}>
                <span className="pref-desc">目标处理设备</span>
                <select
                  className="input"
                  value={targetHostId}
                  onChange={(e) => {
                    const nextHostId = e.target.value;
                    setTargetHostId(nextHostId);
                    const nextMeta =
                      nextHostId === 'self'
                        ? localHostMeta
                        : targets?.hosts.find((h) => h.hostId === nextHostId);
                    const nextAgents = nextMeta?.agents.length
                      ? isRemoteManagedHost
                        ? nextMeta.agents.filter((a) => a !== 'easywork')
                        : nextMeta.agents
                      : supportedHostAgents;
                    if (!nextAgents.includes(targetAgent) && nextAgents[0]) {
                      setTargetAgent(nextAgents[0]);
                    }
                    setTargetThreadId('');
                    setTargetThreadTitleHint('');
                  }}
                >
                  <option value="self">当前托管机（本机直投）</option>
                  {!isRemoteManagedHost &&
                    hostOptions
                      .filter((h) => !h.isLocal)
                      .map((h) => (
                        <option key={h.hostId} value={h.hostId}>
                          {h.name}（跨机）
                        </option>
                      ))}
                </select>
              </label>

              <label style={{ display: 'grid', gap: 4 }}>
                <span className="pref-desc">目标客户端</span>
                <select
                  className="input"
                  value={targetAgent}
                  onChange={(e) => {
                    setTargetAgent(e.target.value as HubEventAgent);
                    setTargetThreadId('');
                    setTargetThreadTitleHint('');
                  }}
                >
                  {targetAgentOptions.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label style={{ display: 'grid', gap: 4, marginBottom: 10 }}>
              <span className="pref-desc">
                目标总控对话{' '}
                {loadingConversations
                  ? '（正在加载未归档会话…）'
                  : `（共 ${conversations.length} 个可选，也可手动粘贴 ID）`}
              </span>
              {conversations.length > 0 && (
                <select
                  className="input"
                  value={conversations.some((c) => c.id === targetThreadId) ? targetThreadId : ''}
                  onChange={(e) => {
                    const id = e.target.value;
                    if (!id) return;
                    setTargetThreadId(id);
                    const found = conversations.find((c) => c.id === id);
                    if (found) setTargetThreadTitleHint(found.title);
                  }}
                >
                  <option value="">-- 从活跃对话列表选择 --</option>
                  {conversations.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.pinned ? '📌 ' : ''}
                      {c.title.slice(0, 64)}
                      {c.projectName ? ` · ${c.projectName}` : ''}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="text"
                className="input"
                placeholder="目标 threadId / conversationId"
                value={targetThreadId}
                onChange={(e) => setTargetThreadId(e.target.value)}
                required
              />
            </label>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr 1fr',
                gap: 10,
                marginBottom: 10,
              }}
            >
              <label style={{ display: 'grid', gap: 4 }}>
                <span className="pref-desc">投递模式</span>
                <select
                  className="input"
                  value={deliveryMode}
                  onChange={(e) => setDeliveryMode(e.target.value as EventDeliveryMode)}
                >
                  <option value="steer">Steer（默认：忙时立即插队，空闲立刻唤醒）</option>
                  <option value="queue">Queue（忙时排队，空闲立刻唤醒）</option>
                  <option value="next-turn">Next-turn（仅空闲时投递）</option>
                </select>
              </label>

              <label style={{ display: 'grid', gap: 4 }}>
                <span className="pref-desc">Steer 不可用时</span>
                <select
                  className="input"
                  value={onSteerUnavailable}
                  onChange={(e) => setOnSteerUnavailable(e.target.value as SteerUnavailablePolicy)}
                >
                  <option value="queue">降级为 Queue 排队</option>
                  <option value="fail">记录失败不降级</option>
                  <option value="next-turn">等待空闲再投</option>
                </select>
              </label>

              <label style={{ display: 'grid', gap: 4 }}>
                <span className="pref-desc">合并防抖（毫秒）</span>
                <input
                  type="number"
                  className="input"
                  min={0}
                  max={30000}
                  step={500}
                  value={debounceMs}
                  onChange={(e) => setDebounceMs(Number(e.target.value))}
                />
              </label>
            </div>

            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                marginBottom: 8,
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={includeActiveSnapshot}
                onChange={(e) => setIncludeActiveSnapshot(e.target.checked)}
              />
              <span className="pref-desc" style={{ margin: 0 }}>
                投递时附带当前监听范围的活跃待办汇总快照
              </span>
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span className="pref-desc">自定义附加指引（可选，≤ 2 KiB）</span>
              <textarea
                className="input"
                rows={2}
                placeholder="例如：命中自动放行范围请直接处理，涉及高危生产变更请立刻向我汇报"
                value={promptTemplate}
                onChange={(e) => setPromptTemplate(e.target.value)}
              />
            </label>
          </div>

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginTop: 4,
            }}
          >
            <label
              style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              <span>保存后立即启用</span>
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn" onClick={onCancel} disabled={saving}>
                取消
              </button>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? '保存中…' : editingRule ? '保存修改' : '创建规则'}
              </button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
