import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_SUBSCRIBED_EVENT_TYPES,
  type CreateEventSubscriptionInput,
  type EventDeliveryMode,
  type EventHandlerSessionMode,
  type EventRoutingConversationOption,
  type EventRoutingHostOption,
  type EventRoutingTargetsResult,
  type EventSubscriptionRule,
  type HubEventAgent,
  type SteerUnavailablePolicy,
  type UpdateEventSubscriptionInput,
} from '@codex-manage/protocol';
import type { DesktopEventSubscriptionHostSummaryDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { AppDialog } from './AppDialog.js';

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

const CONV_STATE_LABELS: Record<string, string> = {
  running: '运行中',
  idle: '空闲',
  'waiting-for-approval': '待审批',
  failed: '异常',
  RUNNING: '运行中',
  IDLE: '空闲',
};

export interface EventRulePreset {
  id: string;
  name: string;
  description: string;
  eventTypes: readonly string[];
  sourceHostMode: 'self' | 'all_paired';
  sourceAgents: readonly HubEventAgent[];
  sessionMode: EventHandlerSessionMode;
  deliveryMode?: EventDeliveryMode;
  requiresLocalOwner?: boolean;
}

interface EventRuleEditorProps {
  ownerHostKey: string;
  targets: EventRoutingTargetsResult | null;
  fallbackHosts?: readonly DesktopEventSubscriptionHostSummaryDto[] | undefined;
  editingRule: EventSubscriptionRule | null;
  presetDraft?: EventRulePreset | null;
  saving: boolean;
  onCancel: () => void;
  onSubmitCreate: (input: CreateEventSubscriptionInput) => Promise<void>;
  onSubmitUpdate: (ruleId: string, patch: UpdateEventSubscriptionInput) => Promise<void>;
}

function sortConversations(
  list: readonly EventRoutingConversationOption[],
): EventRoutingConversationOption[] {
  return [...list].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    return a.title.localeCompare(b.title);
  });
}

export function EventRuleEditor({
  ownerHostKey,
  targets,
  fallbackHosts,
  editingRule,
  presetDraft,
  saving,
  onCancel,
  onSubmitCreate,
  onSubmitUpdate,
}: EventRuleEditorProps) {
  const isRemoteManagedHost = ownerHostKey !== 'local';
  const hostOptions = useMemo<EventRoutingHostOption[]>(() => {
    const merged: EventRoutingHostOption[] = [];
    const seen = new Set<string>();
    const addHost = (h: EventRoutingHostOption) => {
      const key = h.isLocal ? '__local__' : h.hostId;
      if (!key || seen.has(key)) return;
      seen.add(key);
      merged.push(h);
    };
    for (const h of targets?.hosts ?? []) {
      addHost(h);
    }
    for (const h of fallbackHosts ?? []) {
      if (!h.hostId && !h.isLocal) continue;
      addHost({
        hostId: h.hostId || 'self',
        name: h.hostName,
        isLocal: h.isLocal,
        agents: isRemoteManagedHost
          ? (['codex', 'antigravity'] as const)
          : (['codex', 'antigravity', 'easywork'] as const),
        supportsAttentionStream: h.supported,
        authorizationStatus: h.reachable ? 'authorized' : 'unknown',
      });
    }
    return merged;
  }, [targets, fallbackHosts, isRemoteManagedHost]);

  const localHostMeta = hostOptions.find((h) => h.isLocal) ?? hostOptions[0];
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

  const initialEventTypes = editingRule
    ? [...editingRule.match.eventTypes]
    : presetDraft
      ? [...presetDraft.eventTypes]
      : [...DEFAULT_SUBSCRIBED_EVENT_TYPES];

  const [name, setName] = useState(editingRule?.name ?? presetDraft?.name ?? '');
  const [description, setDescription] = useState(
    editingRule?.description ?? presetDraft?.description ?? '',
  );
  const [enabled, setEnabled] = useState(editingRule?.enabled ?? true);

  const [eventTypes, setEventTypes] = useState<string[]>(initialEventTypes);
  const [showExtraEvents, setShowExtraEvents] = useState(
    Boolean(initialEventTypes.some((t) => EXTRA_EVENT_TYPES.some((extra) => extra.id === t))),
  );
  const initialIncludeResolved = Boolean(editingRule?.match.phases.includes('resolved'));
  const [includeResolved, setIncludeResolved] = useState(initialIncludeResolved);

  const initialHostMode: 'self' | 'all_paired' | 'custom' = editingRule
    ? editingRule.match.hosts === 'self'
      ? 'self'
      : editingRule.match.hosts === 'all_paired'
        ? 'all_paired'
        : 'custom'
    : presetDraft && !isRemoteManagedHost
      ? presetDraft.sourceHostMode
      : 'self';
  const [sourceHostMode, setSourceHostMode] = useState<'self' | 'all_paired' | 'custom'>(
    isRemoteManagedHost && !editingRule ? 'self' : initialHostMode,
  );
  const [selectedSourceHosts, setSelectedSourceHosts] = useState<string[]>(
    Array.isArray(editingRule?.match.hosts) ? [...editingRule.match.hosts] : ['self'],
  );
  const [sourceAgents, setSourceAgents] = useState<HubEventAgent[]>(
    editingRule ? [...editingRule.match.agents] : presetDraft ? [...presetDraft.sourceAgents] : [],
  );
  const [excludeTitles, setExcludeTitles] = useState(
    editingRule?.match.excludeTitlePatterns?.join(', ') ?? '',
  );

  const [sessionMode, setSessionMode] = useState<EventHandlerSessionMode>(
    editingRule?.handler.sessionMode ?? presetDraft?.sessionMode ?? 'existing',
  );
  const [targetHostId, setTargetHostId] = useState(editingRule?.handler.hostId ?? 'self');
  const selectedTargetHostMeta =
    targetHostId === 'self' ? localHostMeta : hostOptions.find((h) => h.hostId === targetHostId);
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
    editingRule?.handler.deliveryMode ?? presetDraft?.deliveryMode ?? 'steer',
  );
  const [onSteerUnavailable, setOnSteerUnavailable] = useState<SteerUnavailablePolicy>(
    editingRule?.handler.onSteerUnavailable ?? 'queue',
  );
  const [debounceMs, setDebounceMs] = useState(editingRule?.delivery.debounceMs ?? 1500);
  const [includeActiveSnapshot, setIncludeActiveSnapshot] = useState(
    editingRule?.handler.includeActiveSnapshot ?? true,
  );
  const [promptTemplate, setPromptTemplate] = useState(editingRule?.handler.promptTemplate ?? '');
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Searchable conversation combobox state
  const [conversations, setConversations] = useState<readonly EventRoutingConversationOption[]>([]);
  const [loadingConversations, setLoadingConversations] = useState(false);
  const [convSearch, setConvSearch] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const pickerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (sessionMode !== 'existing') {
      setConversations([]);
      setLoadingConversations(false);
      return;
    }
    // Instant prefill from already-loaded local targets cache to avoid waiting on slow EasyWork probes
    if (
      (targetHostId === 'self' || (targets?.hostId && targetHostId === targets.hostId)) &&
      targets?.localConversations
    ) {
      setConversations(
        sortConversations(targets.localConversations.filter((c) => c.agent === targetAgent)),
      );
      setLoadingConversations(false);
      return;
    }
    let active = true;
    setLoadingConversations(true);
    window.hostDesktop
      .listEventTargetConversations({
        ownerHostKey,
        targetHostId,
        agent: targetAgent,
      })
      .then((list) => {
        if (active) setConversations(sortConversations(list));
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
  }, [ownerHostKey, targetHostId, targetAgent, sessionMode, targets]);

  // When opened from an existing-conversation preset, focus the conversation search box immediately.
  useEffect(() => {
    if (presetDraft && sessionMode === 'existing') {
      const timer = window.setTimeout(() => {
        searchInputRef.current?.focus();
        setPickerOpen(true);
      }, 40);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [presetDraft, sessionMode]);

  // Close conversation dropdown on outside click
  useEffect(() => {
    if (!pickerOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [pickerOpen]);

  const filteredConversations = useMemo(() => {
    const q = convSearch.trim().toLowerCase();
    if (!q) return conversations.slice(0, 60);
    return conversations
      .filter((c) => {
        const hay = `${c.title} ${c.projectName ?? ''} ${c.id}`.toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 60);
  }, [conversations, convSearch]);

  const selectedConversation = useMemo(
    () => conversations.find((c) => c.id === targetThreadId) ?? null,
    [conversations, targetThreadId],
  );

  const trimmedSearch = convSearch.trim();
  const showManualIdOption =
    Boolean(trimmedSearch) &&
    !conversations.some((c) => c.id.toLowerCase() === trimmedSearch.toLowerCase());
  const totalDropdownItems = filteredConversations.length + (showManualIdOption ? 1 : 0);

  useEffect(() => {
    setHighlightIdx(0);
  }, [convSearch, targetHostId, targetAgent]);

  const advancedCustomCount = useMemo(() => {
    let n = 0;
    if (sessionMode === 'existing' && deliveryMode !== 'steer') n++;
    if (sessionMode === 'existing' && onSteerUnavailable !== 'queue') n++;
    if (sessionMode === 'new' && targetThreadTitleHint.trim()) n++;
    if (debounceMs !== 1500) n++;
    if (excludeTitles.trim()) n++;
    if (!includeActiveSnapshot) n++;
    if (includeResolved) n++;
    if (description.trim() && !presetDraft) n++;
    if (promptTemplate.trim()) n++;
    return n;
  }, [
    sessionMode,
    deliveryMode,
    onSteerUnavailable,
    targetThreadTitleHint,
    debounceMs,
    excludeTitles,
    includeActiveSnapshot,
    includeResolved,
    description,
    presetDraft,
    promptTemplate,
  ]);

  const selectConversation = (conv: EventRoutingConversationOption) => {
    setTargetThreadId(conv.id);
    setTargetThreadTitleHint(conv.title);
    setConvSearch('');
    setPickerOpen(false);
    setFormError(null);
  };

  const applyManualThreadId = (rawId: string) => {
    const clean = rawId.trim();
    if (!clean) return;
    setTargetThreadId(clean);
    const matched = conversations.find((c) => c.id === clean);
    setTargetThreadTitleHint(matched?.title ?? '');
    setConvSearch('');
    setPickerOpen(false);
    setFormError(null);
  };

  const toggleEventType = (id: string) => {
    setEventTypes((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const isHostSelected = (h: EventRoutingHostOption): boolean => {
    const key = h.isLocal ? 'self' : h.hostId;
    return selectedSourceHosts.includes(key) || selectedSourceHosts.includes(h.hostId);
  };

  const toggleSourceHost = (h: EventRoutingHostOption) => {
    const key = h.isLocal ? 'self' : h.hostId;
    setSelectedSourceHosts((prev) => {
      const already = prev.includes(key) || prev.includes(h.hostId);
      if (already) {
        return prev.filter((item) => item !== key && item !== h.hostId);
      }
      return [...prev, key];
    });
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
    const effectiveThreadId =
      sessionMode === 'new' ? '' : targetThreadId.trim() || convSearch.trim();
    if (sessionMode === 'existing' && !effectiveThreadId) {
      setFormError('请选择或输入目标对话');
      searchInputRef.current?.focus();
      setPickerOpen(true);
      return;
    }

    const hostsSpec: 'self' | 'all_paired' | string[] =
      sourceHostMode === 'self'
        ? 'self'
        : sourceHostMode === 'all_paired'
          ? 'all_paired'
          : selectedSourceHosts;
    // Preserve custom CLI phases (`updated`, `resolved`-only, etc.) on edit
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

    const matchedConv =
      sessionMode === 'existing' ? conversations.find((c) => c.id === effectiveThreadId) : null;
    const titleHint =
      sessionMode === 'new'
        ? targetThreadTitleHint.trim()
        : (matchedConv?.title ?? targetThreadTitleHint.trim());

    try {
      const needsSessionModeOnUpdate =
        sessionMode === 'new' || editingRule?.handler.sessionMode === 'new';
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
            ...(needsSessionModeOnUpdate ? { sessionMode } : {}),
            hostId: targetHostId,
            agent: targetAgent,
            threadId: effectiveThreadId,
            threadTitleHint: titleHint,
            deliveryMode,
            onSteerUnavailable,
            includeActiveSnapshot,
            promptTemplate: promptTemplate.trim(),
          },
          delivery: {
            debounceMs: Math.max(0, Math.min(30_000, Math.floor(debounceMs || 0))),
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
            ...(sessionMode === 'new' ? { sessionMode: 'new' } : {}),
            hostId: targetHostId,
            agent: targetAgent,
            ...(sessionMode === 'existing' ? { threadId: effectiveThreadId } : {}),
            ...(titleHint ? { threadTitleHint: titleHint } : {}),
            deliveryMode,
            onSteerUnavailable,
            includeActiveSnapshot,
            ...(promptTemplate.trim() ? { promptTemplate: promptTemplate.trim() } : {}),
          },
          delivery: {
            debounceMs: Math.max(0, Math.min(30_000, Math.floor(debounceMs || 0))),
          },
        });
      }
    } catch (err) {
      const msg = formatUserVisibleError(err, '保存规则失败');
      if (msg.includes('sessionMode')) {
        setFormError(
          '当前运行中的 Host 版本暂不支持「新建对话」模式，请升级 Host 后再试，或先改选「指定目标对话」。',
        );
      } else {
        setFormError(msg);
      }
    }
  };

  const selectedCustomHostCount = hostOptions.filter((h) => isHostSelected(h)).length;

  return (
    <AppDialog
      title={
        editingRule ? '编辑事件订阅规则' : presetDraft ? '启用预设事件规则' : '新建事件订阅规则'
      }
      subtitle={
        presetDraft ? '已预填常用监听条件，关联目标对话或选择新建对话后即可启用' : undefined
      }
      size="md"
      busy={saving}
      error={formError}
      onClose={onCancel}
      onSubmit={(e) => void handleSubmit(e)}
      testId="event-rule-editor-dialog"
      footerLeft={
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 7, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={enabled}
            disabled={saving}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span>保存后立即启用</span>
        </label>
      }
      footerActions={
        <>
          <button type="button" className="btn" onClick={onCancel} disabled={saving}>
            取消
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? '保存中…' : editingRule ? '保存修改' : enabled ? '创建并启用' : '创建规则'}
          </button>
        </>
      }
    >
      <div className="event-editor-form">
        <label className="event-editor-field">
          <span className="event-editor-label">规则名称</span>
          <input
            type="text"
            className="input"
            placeholder="例如：本机审批与提问实时提醒"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            required
          />
        </label>

        {/* 1. 订阅哪些事件 */}
        <div className="event-editor-section">
          <div className="event-editor-section-head">
            <span className="event-editor-label">1. 订阅事件</span>
            <button
              type="button"
              className="event-link-toggle"
              onClick={() => setShowExtraEvents((v) => !v)}
            >
              {showExtraEvents ? '收起更多事件' : '+ 更多事件（失败 / 完成…）'}
            </button>
          </div>
          <div className="event-chip-group">
            {PRIMARY_EVENT_TYPES.map((item) => {
              const active = eventTypes.includes(item.id);
              return (
                <label
                  key={item.id}
                  className={`event-chip${active ? ' is-active' : ''}`}
                  title={item.desc}
                >
                  <input
                    type="checkbox"
                    checked={active}
                    onChange={() => toggleEventType(item.id)}
                  />
                  <span>{item.label}</span>
                </label>
              );
            })}
          </div>
          {showExtraEvents && (
            <div className="event-chip-group">
              {EXTRA_EVENT_TYPES.map((item) => {
                const active = eventTypes.includes(item.id);
                return (
                  <label
                    key={item.id}
                    className={`event-chip${active ? ' is-active' : ''}`}
                    title={item.desc}
                  >
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={() => toggleEventType(item.id)}
                    />
                    <span>{item.label}</span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        {/* 2. 监听哪些来源 */}
        <div className="event-editor-section">
          <span className="event-editor-label">2. 监听来源</span>
          <div className="event-segments" role="group" aria-label="监听设备范围">
            {(
              [
                ['self', '仅当前托管机'],
                ['all_paired', '全部已配对设备'],
                ['custom', '自定义设备'],
              ] as const
            ).map(([val, label]) => {
              const disabled = isRemoteManagedHost && val !== 'self';
              return (
                <button
                  key={val}
                  type="button"
                  aria-pressed={sourceHostMode === val}
                  disabled={disabled}
                  title={
                    disabled
                      ? '远程受限管理视角仅支持配置该托管机本机规则（防跨机代发）'
                      : undefined
                  }
                  onClick={() => setSourceHostMode(val)}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {sourceHostMode === 'custom' && (
            <div className="event-custom-hosts-box">
              <div className="event-editor-section-head">
                <span className="event-editor-hint">
                  勾选监听设备（已选 {selectedCustomHostCount} / {hostOptions.length} 台）
                </span>
                {hostOptions.length > 1 && (
                  <button
                    type="button"
                    className="event-link-toggle"
                    onClick={() => {
                      if (selectedCustomHostCount >= hostOptions.length) {
                        setSelectedSourceHosts(['self']);
                      } else {
                        setSelectedSourceHosts(
                          hostOptions.map((h) => (h.isLocal ? 'self' : h.hostId)),
                        );
                      }
                    }}
                  >
                    {selectedCustomHostCount >= hostOptions.length ? '仅选本机' : '全选全部设备'}
                  </button>
                )}
              </div>
              {hostOptions.length === 0 ? (
                <div className="event-editor-hint">正在加载可用设备列表…</div>
              ) : (
                <div className="event-chip-group">
                  {hostOptions.map((h) => {
                    const checked = isHostSelected(h);
                    return (
                      <label
                        key={h.isLocal ? 'self' : h.hostId}
                        className={`event-chip${checked ? ' is-active' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSourceHost(h)}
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
            </div>
          )}

          <div className="event-chip-group">
            <span className="event-editor-hint">客户端（不勾即全部）：</span>
            {availableAgentOptions.map((a) => {
              const active = sourceAgents.includes(a.id);
              return (
                <label key={a.id} className={`event-chip${active ? ' is-active' : ''}`}>
                  <input
                    type="checkbox"
                    checked={active}
                    onChange={() => toggleSourceAgent(a.id)}
                  />
                  <span>{a.label}</span>
                </label>
              );
            })}
          </div>
        </div>

        {/* 3. 交给谁处理 */}
        <div className="event-editor-section">
          <span className="event-editor-label">3. 交给谁处理</span>

          <div className="event-segments" role="group" aria-label="处理对话模式">
            <button
              type="button"
              aria-pressed={sessionMode === 'existing'}
              onClick={() => {
                setSessionMode('existing');
                setFormError(null);
              }}
            >
              指定目标对话
            </button>
            <button
              type="button"
              aria-pressed={sessionMode === 'new'}
              onClick={() => {
                setSessionMode('new');
                setPickerOpen(false);
                setFormError(null);
              }}
            >
              新建对话
            </button>
          </div>

          <div className="event-editor-grid2">
            <label className="event-editor-field">
              <span className="event-editor-hint">目标设备</span>
              <select
                className="input"
                value={targetHostId}
                onChange={(e) => {
                  const nextHostId = e.target.value;
                  setTargetHostId(nextHostId);
                  const nextMeta =
                    nextHostId === 'self'
                      ? localHostMeta
                      : hostOptions.find((h) => h.hostId === nextHostId);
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
                  setConvSearch('');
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

            <label className="event-editor-field">
              <span className="event-editor-hint">目标客户端</span>
              <select
                className="input"
                value={targetAgent}
                onChange={(e) => {
                  setTargetAgent(e.target.value as HubEventAgent);
                  setTargetThreadId('');
                  setTargetThreadTitleHint('');
                  setConvSearch('');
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

          {sessionMode === 'existing' ? (
            <div className="event-editor-field" ref={pickerRef}>
              <div className="event-editor-section-head">
                <span className="event-editor-hint">目标对话（支持搜索标题、项目或粘贴 ID）</span>
                <span className="event-editor-hint">
                  {loadingConversations ? '加载活跃对话…' : `共 ${conversations.length} 个活跃对话`}
                </span>
              </div>

              {targetThreadId && (
                <div className="event-conv-selected-bar">
                  <div className="event-conv-selected-meta">
                    <span className="event-conv-selected-title">
                      {selectedConversation?.pinned ? '📌 ' : ''}
                      {selectedConversation?.title || targetThreadTitleHint || '已手动指定会话 ID'}
                    </span>
                    {selectedConversation?.projectName && (
                      <span className="pill pill-neutral">{selectedConversation.projectName}</span>
                    )}
                    <span className="event-conv-selected-id">
                      {targetThreadId.length > 14
                        ? `${targetThreadId.slice(0, 12)}…`
                        : targetThreadId}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="event-link-toggle"
                    onClick={() => {
                      setTargetThreadId('');
                      setTargetThreadTitleHint('');
                      setPickerOpen(true);
                      searchInputRef.current?.focus();
                    }}
                  >
                    清除
                  </button>
                </div>
              )}

              <div className="event-conv-picker">
                <div className="event-conv-input-wrap">
                  <span className="event-conv-search-icon" aria-hidden="true">
                    <svg
                      width="14"
                      height="14"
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
                    ref={searchInputRef}
                    type="text"
                    className="input event-conv-input"
                    role="combobox"
                    aria-expanded={pickerOpen}
                    aria-autocomplete="list"
                    aria-label="搜索目标对话"
                    placeholder={
                      targetThreadId
                        ? '输入关键词更换对话，或粘贴新会话 ID…'
                        : '搜索对话标题、项目名，或直接粘贴会话 ID…'
                    }
                    value={convSearch}
                    onFocus={() => setPickerOpen(true)}
                    onChange={(e) => {
                      setConvSearch(e.target.value);
                      setPickerOpen(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && pickerOpen) {
                        e.preventDefault();
                        e.stopPropagation();
                        setPickerOpen(false);
                        return;
                      }
                      if (!pickerOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                        setPickerOpen(true);
                        return;
                      }
                      if (e.key === 'ArrowDown' && totalDropdownItems > 0) {
                        e.preventDefault();
                        setHighlightIdx((i) => (i + 1) % totalDropdownItems);
                      } else if (e.key === 'ArrowUp' && totalDropdownItems > 0) {
                        e.preventDefault();
                        setHighlightIdx((i) => (i - 1 + totalDropdownItems) % totalDropdownItems);
                      } else if (e.key === 'Enter' && pickerOpen && totalDropdownItems > 0) {
                        e.preventDefault();
                        if (highlightIdx < filteredConversations.length) {
                          const pick = filteredConversations[highlightIdx];
                          if (pick) selectConversation(pick);
                        } else if (showManualIdOption) {
                          applyManualThreadId(trimmedSearch);
                        }
                      }
                    }}
                  />
                  {convSearch && (
                    <button
                      type="button"
                      className="event-conv-clear"
                      aria-label="清空搜索"
                      onClick={() => {
                        setConvSearch('');
                        searchInputRef.current?.focus();
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>

                {pickerOpen && (
                  <div className="event-conv-dropdown" role="listbox" aria-label="可选活跃对话">
                    {loadingConversations ? (
                      <div className="event-conv-empty">正在加载未归档对话列表…</div>
                    ) : filteredConversations.length === 0 && !showManualIdOption ? (
                      <div className="event-conv-empty">
                        暂无匹配的活跃对话，可直接粘贴 threadId / conversationId
                      </div>
                    ) : (
                      <>
                        {filteredConversations.map((c, idx) => {
                          const isSelected = c.id === targetThreadId;
                          const isHighlighted = idx === highlightIdx;
                          const stateLabel = CONV_STATE_LABELS[c.state] ?? c.state;
                          return (
                            <button
                              key={c.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              className={`event-conv-option${isSelected ? ' is-selected' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
                              onMouseEnter={() => setHighlightIdx(idx)}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => selectConversation(c)}
                            >
                              <div className="event-conv-option-top">
                                <span className="event-conv-option-title">
                                  {c.pinned ? '📌 ' : ''}
                                  {c.title}
                                </span>
                                <span className="event-conv-selected-id">{c.id.slice(0, 10)}</span>
                              </div>
                              <div className="event-conv-option-sub">
                                {c.projectName && <span>{c.projectName}</span>}
                                {c.projectName && <span>·</span>}
                                <span>{stateLabel}</span>
                              </div>
                            </button>
                          );
                        })}
                        {showManualIdOption && (
                          <button
                            type="button"
                            role="option"
                            aria-selected={false}
                            className={`event-conv-option${highlightIdx === filteredConversations.length ? ' is-highlighted' : ''}`}
                            onMouseEnter={() => setHighlightIdx(filteredConversations.length)}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => applyManualThreadId(trimmedSearch)}
                          >
                            <div className="event-conv-option-top">
                              <span className="event-conv-option-title">
                                使用手动输入的会话 ID：{trimmedSearch}
                              </span>
                            </div>
                            <div className="event-conv-option-sub">
                              <span>
                                适用于未出现在当前活跃列表中的指定 threadId / conversationId
                              </span>
                            </div>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="event-new-session-note">
              每次规则触发时，将在目标设备和客户端上自动新建一个独立对话处理本次事件，无需提前绑定会话。
            </div>
          )}
        </div>

        {/* 高级配置（默认折叠） */}
        <div className="event-advanced-box">
          <button
            type="button"
            className="event-advanced-toggle"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <span>高级配置</span>
            <span className="event-advanced-summary">
              {advancedCustomCount > 0
                ? `已自定义 ${advancedCustomCount} 项`
                : '投递模式、防抖、排除词、快照、备注与附加指引'}
            </span>
            <svg
              className="event-advanced-chevron"
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m4 6 4 4 4-4" />
            </svg>
          </button>

          {showAdvanced && (
            <div className="event-advanced-body">
              {sessionMode === 'existing' ? (
                <div className="event-editor-grid2">
                  <label className="event-editor-field">
                    <span className="event-editor-hint">投递模式</span>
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

                  <label className="event-editor-field">
                    <span className="event-editor-hint">Steer 不可用时</span>
                    <select
                      className="input"
                      value={onSteerUnavailable}
                      onChange={(e) =>
                        setOnSteerUnavailable(e.target.value as SteerUnavailablePolicy)
                      }
                    >
                      <option value="queue">降级为 Queue 排队</option>
                      <option value="next-turn">等待空闲再投</option>
                      <option value="fail">记录失败不降级</option>
                    </select>
                  </label>
                </div>
              ) : (
                <label className="event-editor-field">
                  <span className="event-editor-hint">新对话标题前缀（可选）</span>
                  <input
                    type="text"
                    className="input"
                    placeholder={`默认：[事件] ${name.trim() || '规则名称'}`}
                    value={targetThreadTitleHint}
                    onChange={(e) => setTargetThreadTitleHint(e.target.value)}
                    maxLength={160}
                  />
                </label>
              )}

              <div className="event-editor-grid2">
                <label className="event-editor-field">
                  <span className="event-editor-hint">合并防抖（毫秒）</span>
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

                <label className="event-editor-field">
                  <span className="event-editor-hint">排除对话标题关键字（逗号分隔）</span>
                  <input
                    type="text"
                    className="input"
                    placeholder="例如：总控, 测试会话"
                    value={excludeTitles}
                    onChange={(e) => setExcludeTitles(e.target.value)}
                  />
                </label>
              </div>

              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={includeActiveSnapshot}
                  onChange={(e) => setIncludeActiveSnapshot(e.target.checked)}
                />
                <span className="event-editor-hint" style={{ color: 'var(--text-primary)' }}>
                  投递时附带当前监听范围的活跃待办汇总快照
                </span>
              </label>

              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={includeResolved}
                  onChange={(e) => setIncludeResolved(e.target.checked)}
                />
                <span className="event-editor-hint" style={{ color: 'var(--text-primary)' }}>
                  待办消解时也通知（默认静默更新状态板）
                </span>
              </label>

              <label className="event-editor-field">
                <span className="event-editor-hint">备注说明（可选）</span>
                <input
                  type="text"
                  className="input"
                  placeholder="简要说明这条规则的职责范围"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  maxLength={400}
                />
              </label>

              <label className="event-editor-field">
                <span className="event-editor-hint">自定义附加指引（可选，≤ 2 KiB）</span>
                <textarea
                  className="input"
                  rows={2}
                  placeholder="例如：命中自动放行范围请直接处理，涉及高危生产变更请立刻向我汇报"
                  value={promptTemplate}
                  onChange={(e) => setPromptTemplate(e.target.value)}
                />
              </label>
            </div>
          )}
        </div>
      </div>
    </AppDialog>
  );
}
