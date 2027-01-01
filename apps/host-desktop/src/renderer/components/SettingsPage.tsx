import { useCallback, useEffect, useState } from 'react';
import type {
  AgentModelCatalogsSnapshotDto,
  DefaultModelAgentId,
  UserSettingsSnapshotDto,
} from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import {
  applyAgentModelSelection,
  buildEffortSelectOptions,
  buildModelSelectOptions,
  buildSettingsUpdateInput,
  createDraftFromSettings,
  isSettingsDraftDirty,
  SETTINGS_AGENT_IDS,
  validateSettingsDraft,
  type DefaultModelsDraft,
} from '../../shared/settings-helpers.js';
import { AntigravityIcon, CodexIcon, EasyWorkIcon } from './BrandIcons.js';

interface SettingsPageProps {
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
}

const AGENT_DISPLAY_META: Record<
  DefaultModelAgentId,
  {
    label: string;
    desc: string;
    cliCommandHint: string;
  }
> = {
  antigravity: {
    label: 'Antigravity',
    desc: '作用于 agent-hub antigravity create 及新建定时任务（默认不覆盖已有会话）',
    cliCommandHint: 'agent-hub antigravity models',
  },
  codex: {
    label: 'Codex',
    desc: '作用于 agent-hub codex create 及新建定时任务（默认不覆盖已有会话）',
    cliCommandHint: 'agent-hub codex models',
  },
  easywork: {
    label: 'EasyWork',
    desc: '作用于 agent-hub easywork create 及新建定时任务（默认不覆盖已有会话）',
    cliCommandHint: 'agent-hub easywork models',
  },
};

function renderAgentIcon(agent: DefaultModelAgentId) {
  switch (agent) {
    case 'antigravity':
      return <AntigravityIcon size={20} />;
    case 'codex':
      return <CodexIcon size={20} />;
    case 'easywork':
      return <EasyWorkIcon size={20} />;
  }
}

export function SettingsPage({ onToast }: SettingsPageProps) {
  const [snapshot, setSnapshot] = useState<UserSettingsSnapshotDto | null>(null);
  const [draft, setDraft] = useState<DefaultModelsDraft>(() => createDraftFromSettings(null));
  const [catalogs, setCatalogs] = useState<AgentModelCatalogsSnapshotDto | null>(null);
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [loadingCatalogs, setLoadingCatalogs] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadUserSettings = useCallback(async () => {
    setLoadingSettings(true);
    setLoadError(null);
    try {
      const next = await window.hostDesktop.getUserSettings();
      setSnapshot(next);
      setDraft(createDraftFromSettings(next.settings.defaultModels));
    } catch (err) {
      setSnapshot(null);
      setLoadError(formatUserVisibleError(err, '读取用户设置失败'));
    } finally {
      setLoadingSettings(false);
    }
  }, []);

  const refreshModelCatalogs = useCallback(
    async (notify = false) => {
      setLoadingCatalogs(true);
      try {
        const next = await window.hostDesktop.listAgentModelCatalogs();
        setCatalogs(next);
        if (notify) {
          const onlineCount = SETTINGS_AGENT_IDS.filter((id) => next[id].available).length;
          onToast(
            onlineCount > 0
              ? `已刷新模型目录（${onlineCount}/3 类终端在线）`
              : '未检测到在线终端，已保留现有已保存配置',
            onlineCount > 0 ? 'success' : 'neutral',
          );
        }
      } catch (err) {
        if (notify) {
          onToast(formatUserVisibleError(err, '刷新模型目录失败'), 'danger');
        }
      } finally {
        setLoadingCatalogs(false);
      }
    },
    [onToast],
  );

  useEffect(() => {
    void loadUserSettings();
    void refreshModelCatalogs(false);
  }, [loadUserSettings, refreshModelCatalogs]);

  const hasValidSnapshot = Boolean(snapshot && !loadError);
  const dirty = hasValidSnapshot && isSettingsDraftDirty(draft, snapshot?.settings.defaultModels);
  const validationError = hasValidSnapshot
    ? validateSettingsDraft(draft, catalogs, snapshot?.settings.defaultModels)
    : null;

  const handleModelChange = (agent: DefaultModelAgentId, nextModel: string) => {
    if (!hasValidSnapshot) return;
    const catalog = catalogs?.[agent];
    setDraft((prev) => ({
      ...prev,
      [agent]: applyAgentModelSelection(agent, prev[agent], nextModel, catalog),
    }));
  };

  const handleEffortChange = (agent: DefaultModelAgentId, nextEffort: string) => {
    if (!hasValidSnapshot) return;
    setDraft((prev) => ({
      ...prev,
      [agent]: {
        ...prev[agent],
        effort: nextEffort,
      },
    }));
  };

  const handleRestoreTerminalDefault = (agent: DefaultModelAgentId) => {
    if (!hasValidSnapshot) return;
    setDraft((prev) => ({
      ...prev,
      [agent]: { model: '', effort: '' },
    }));
  };

  const handleResetDraft = () => {
    if (!snapshot) return;
    setDraft(createDraftFromSettings(snapshot.settings.defaultModels));
  };

  const handleSave = async () => {
    if (!snapshot || loadError) return;
    const errText = validateSettingsDraft(draft, catalogs, snapshot.settings.defaultModels);
    if (errText) {
      onToast(errText, 'danger');
      return;
    }
    setSaving(true);
    try {
      const patch = buildSettingsUpdateInput(draft, snapshot.settings.defaultModels);
      const updated = await window.hostDesktop.updateUserSettings(patch);
      setSnapshot(updated);
      setDraft(createDraftFromSettings(updated.settings.defaultModels));
      onToast('已保存默认模型设置，CLI 与定时任务即时生效');
    } catch (err) {
      onToast(formatUserVisibleError(err, '保存设置失败'), 'danger');
    } finally {
      setSaving(false);
    }
  };

  if (loadingSettings && !snapshot && !loadError) {
    return <div className="empty-state">正在读取用户设置...</div>;
  }

  return (
    <div className="settings-page" data-page="settings">
      {loadError && (
        <div className="banner banner-danger" role="alert" data-banner="settings-load-error">
          <div>
            <strong>无法读取设置文件（已暂停编辑以保护现有配置）</strong>
            <div>{loadError}</div>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => void loadUserSettings()}>
            重试读取
          </button>
        </div>
      )}

      {/* Primary Section: Default Models per Target Agent Terminal */}
      {hasValidSnapshot && (
        <section className="card" data-section="default-models-settings">
          <div className="card-header">
            <div>
              <h2 className="card-title">新建派单默认模型</h2>
              <div className="card-subtitle">
                为 Antigravity、Codex、EasyWork 分别指定新建会话时的默认模型与推理强度。
                所有模型选项均从在线终端实时拉取，未配置时跟随目标终端自身默认。
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              <button
                type="button"
                className="btn btn-sm"
                data-action="refresh-model-catalogs"
                disabled={loadingCatalogs}
                onClick={() => void refreshModelCatalogs(true)}
              >
                {loadingCatalogs ? '刷新目录中...' : '刷新模型目录'}
              </button>
            </div>
          </div>

          <div className="settings-agent-list">
            {SETTINGS_AGENT_IDS.map((agent) => {
              const meta = AGENT_DISPLAY_META[agent];
              const catalog = catalogs?.[agent];
              const agentDraft = draft[agent];
              const savedCfg = snapshot?.settings.defaultModels[agent];
              const modelOptions = buildModelSelectOptions(catalog, agentDraft.model);
              const effortState = buildEffortSelectOptions(
                catalog,
                agentDraft.model,
                agentDraft.effort,
                agent,
                savedCfg?.effort,
              );
              const hasAnyValue = Boolean(agentDraft.model.trim() || agentDraft.effort.trim());
              const effortDisabled =
                (agent === 'antigravity' && !agentDraft.model.trim()) ||
                (Boolean(catalog?.available) &&
                  !effortState.hasCatalogEfforts &&
                  !effortState.preservedOffline);

              const effortHint =
                agent === 'antigravity' && !agentDraft.model.trim()
                  ? '请先选择具体模型后再设置推理强度'
                  : effortState.lockedOfflinePair
                    ? '终端当前离线，已保留原模型与推理强度配对（如需清空请点击“恢复终端默认”）'
                    : effortState.requiresExplicitEffort && !agentDraft.effort.trim()
                      ? '该模型需要选择一个支持的推理强度后才能保存'
                      : catalog?.available &&
                          agentDraft.model.trim() &&
                          !effortState.hasCatalogEfforts &&
                          !effortState.preservedOffline
                        ? '所选模型当前未声明独立推理强度档位'
                        : !catalog?.available && agentDraft.effort.trim()
                          ? '终端当前离线，已完整保留原推理强度配置'
                          : null;

              return (
                <div key={agent} className="settings-agent-card" data-agent-setting={agent}>
                  <div className="settings-agent-header">
                    <div className="settings-agent-title-row">
                      {renderAgentIcon(agent)}
                      <div>
                        <div className="settings-agent-name">{meta.label}</div>
                        <div className="settings-agent-desc">{meta.desc}</div>
                      </div>
                    </div>
                    <div className="settings-agent-status-actions">
                      {loadingCatalogs && !catalog ? (
                        <span className="pill pill-neutral">正在拉取模型目录...</span>
                      ) : catalog?.available ? (
                        <span className="pill pill-success">
                          在线目录 · {catalog.sourceLabel ?? '已连接'}（{catalog.models.length}）
                        </span>
                      ) : (
                        <span className="pill pill-neutral" title={catalog?.error}>
                          终端离线或未就绪 · 已保留配置
                        </span>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        data-action={`clear-default-model-${agent}`}
                        disabled={!hasAnyValue}
                        onClick={() => handleRestoreTerminalDefault(agent)}
                      >
                        恢复终端默认
                      </button>
                    </div>
                  </div>

                  <div className="settings-agent-controls">
                    <div className="settings-field">
                      <label htmlFor={`default-model-${agent}`}>默认模型（Model）</label>
                      <select
                        id={`default-model-${agent}`}
                        data-field={`default-model-${agent}`}
                        value={agentDraft.model}
                        onChange={(e) => handleModelChange(agent, e.target.value)}
                      >
                        {modelOptions.map((opt) => (
                          <option key={opt.value || '__default__'} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="settings-field">
                      <label htmlFor={`default-effort-${agent}`}>默认推理强度（Effort）</label>
                      <select
                        id={`default-effort-${agent}`}
                        data-field={`default-effort-${agent}`}
                        value={agentDraft.effort}
                        disabled={effortDisabled}
                        onChange={(e) => handleEffortChange(agent, e.target.value)}
                      >
                        {effortState.options.map((opt) => (
                          <option key={opt.value || '__default__'} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      {effortHint && <div className="settings-field-hint">{effortHint}</div>}
                    </div>
                  </div>

                  {!catalog?.available && (savedCfg?.model || savedCfg?.effort) && (
                    <div className="settings-offline-note" data-offline-preserved={agent}>
                      <span>
                        已保存配置：模型{' '}
                        <code className="mono">{savedCfg.model ?? '跟随终端默认'}</code>
                        {' · '}推理强度{' '}
                        <code className="mono">{savedCfg.effort ?? '跟随模型默认'}</code>
                        （离线期间不会丢失，启动对应终端后可点击“刷新模型目录”切换其他模型）
                      </span>
                    </div>
                  )}

                  {!catalog?.available &&
                    catalog?.error &&
                    !savedCfg?.model &&
                    !savedCfg?.effort && (
                      <div className="settings-offline-note">
                        <span>{catalog.error}</span>
                      </div>
                    )}
                </div>
              );
            })}
          </div>

          {validationError && (
            <div className="banner banner-warn" style={{ marginTop: 12 }}>
              <div>{validationError}</div>
            </div>
          )}

          <div className="settings-footer-bar">
            <div className="settings-file-meta">
              <span>配置文件：</span>
              <code className="mono">
                {snapshot?.settingsFileLabel ?? '~/.config/agent-hub/user-settings-v1.json'}
              </code>
              <span>（0600 私有权限，保留未知扩展字段）</span>
            </div>
            <div className="settings-footer-actions">
              {dirty && (
                <button
                  type="button"
                  className="btn btn-sm"
                  data-action="reset-user-settings"
                  disabled={saving}
                  onClick={handleResetDraft}
                >
                  撤销未保存修改
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-action="save-user-settings"
                disabled={!hasValidSnapshot || !dirty || saving || Boolean(validationError)}
                onClick={() => void handleSave()}
              >
                {saving ? '保存中...' : '保存设置'}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Secondary Section: Precedence, Safety Boundaries & Future Extensibility */}
      <section className="card" data-section="settings-scope-info">
        <div className="card-header">
          <div>
            <h2 className="card-title">生效优先级与会话保护边界</h2>
            <div className="card-subtitle">
              明确 CLI 跨机派单、桌面定时任务与已有进行中会话的参数合并规则。
            </div>
          </div>
          <span className="pill pill-neutral">安全边界</span>
        </div>

        <div className="settings-rules-grid">
          <div className="settings-rule-item">
            <div className="settings-rule-title">1. 三级优先级</div>
            <div className="settings-rule-desc">
              <strong>显式参数 &gt; 设置页默认 &gt; 目标终端原生默认</strong>。执行{' '}
              <code className="mono">create</code> 或新建定时任务时，若显式传入{' '}
              <code className="mono">--model</code> / <code className="mono">--effort</code>{' '}
              始终以显式参数为准；仅传入与设置页一致的 <code className="mono">--model</code> 且省略{' '}
              <code className="mono">--effort</code> 时自动合并设置页默认推理强度。
            </div>
          </div>
          <div className="settings-rule-item">
            <div className="settings-rule-title">2. 已有会话零篡改</div>
            <div className="settings-rule-desc">
              对已有会话执行 <code className="mono">send</code>（省略{' '}
              <code className="mono">--model</code> 时沿用会话当前模型）、
              <code className="mono">--mode steer</code> 与{' '}
              <code className="mono">queue-execute</code>，以及复用已有会话的定时任务，
              <strong>绝不注入</strong>设置页默认模型覆盖。
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
