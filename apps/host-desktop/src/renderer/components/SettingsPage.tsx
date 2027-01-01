import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type {
  AgentModelCatalogsSnapshotDto,
  LocalInstallationDto,
  CompanionStatusDto,
  DesktopUpdateStateDto,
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

import type { SettingsSection } from './Sidebar.js';
import { SidebarIcon } from './SidebarIcon.js';
import { cliStatus, cliVersion, hostVersion, serviceStatus } from './component-versions.js';
import { NoticeDialog } from './NoticeDialog.js';

interface SettingsPageProps {
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  installation: LocalInstallationDto | null;
  companion: CompanionStatusDto | null;
  update: DesktopUpdateStateDto | null;
  busyAction: string | null;
  onToggleListening: (value: boolean) => void;
  onToggleAutostart: (value: boolean) => void;
  onCheck: () => void;
  onShowUpdate: () => void;
  onToast: (text: string, tone?: 'success' | 'danger' | 'neutral') => void;
}

function Row({
  label,
  description,
  children,
}: {
  label: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="pref-row">
      <div>
        <div className="pref-label">{label}</div>
        {description && <div className="pref-desc">{description}</div>}
      </div>
      {children}
    </div>
  );
}

const agentNames = { antigravity: 'Antigravity', codex: 'Codex', easywork: 'EasyWork' };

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

export function SettingsPage({
  section,
  onSection,
  installation,
  companion,
  update,
  busyAction,
  onToggleAutostart,
  onToggleListening,
  onCheck,
  onShowUpdate,
  onToast,
}: SettingsPageProps) {
  const [snapshot, setSnapshot] = useState<UserSettingsSnapshotDto | null>(null);
  const [draft, setDraft] = useState<DefaultModelsDraft>(() => createDraftFromSettings(null));
  const [catalogs, setCatalogs] = useState<AgentModelCatalogsSnapshotDto | null>(null);
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [loadingCatalogs, setLoadingCatalogs] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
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
      setSaveError(errText);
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
      setSaveError(formatUserVisibleError(err, '保存设置失败'));
    } finally {
      setSaving(false);
    }
  };

  const listening = Boolean(installation?.intent.desiredListening);
  const autostart = Boolean(installation?.intent.loginAutostartPreference);
  const hostState = installation ? serviceStatus[installation.state][0] : '读取中';
  const hasUpdate =
    update?.available &&
    (update.status === 'available' ||
      update.status === 'downloading' ||
      update.status === 'canceling' ||
      update.status === 'verifying' ||
      update.status === 'installing' ||
      (update.status === 'downloaded' &&
        (update.installReady || update.available.deliveryMode !== 'in_app')));

  return (
    <div className="settings-page" data-page="settings" data-settings-section={section}>
      {section === 'general' && (
        <>
          <section>
            <h2>常规</h2>
            <Row
              label="本机监听服务"
              description="允许已授权的设备连接本机。关闭窗口后，服务仍会在后台运行。"
            >
              <button
                type="button"
                role="switch"
                aria-checked={listening}
                aria-label="本机监听服务"
                disabled={!installation?.installed || busyAction !== null}
                className={'switch' + (listening ? ' checked' : '')}
                onClick={() => onToggleListening(!listening)}
              />
            </Row>
            <Row
              label="登录时自动启动 Host"
              description="下次登录系统时启动本机服务，当前会话保持不变。"
            >
              <button
                type="button"
                role="switch"
                aria-checked={autostart}
                aria-label="登录时自动启动 Host"
                disabled={!installation?.installed || busyAction !== null}
                className={'switch' + (autostart ? ' checked' : '')}
                onClick={() => onToggleAutostart(!autostart)}
              />
            </Row>
            <Row label="版本与更新" description="查看桌面管理器、Host 和 CLI 的版本及运行状态。">
              <button type="button" className="pref-link" onClick={() => onSection('updates')}>
                {update ? 'v' + update.currentVersion : '查看'}
                <SidebarIcon name="next" />
              </button>
            </Row>
          </section>
          <section>
            <h2>派单偏好</h2>
            <Row label="默认模型" description="为新建会话和定时任务选择各终端的模型与推理强度。">
              <button type="button" className="pref-link" onClick={() => onSection('models')}>
                管理
                <SidebarIcon name="next" />
              </button>
            </Row>
            <Row label="生效规则" description="了解命令参数、派单偏好和终端默认设置的优先级。">
              <button type="button" className="pref-link" onClick={() => onSection('rules')}>
                查看
                <SidebarIcon name="next" />
              </button>
            </Row>
            {snapshot && (
              <Row label="配置文件" description="仅当前用户可读写，保存时保留其他配置。">
                <code className="pref-file">{snapshot.settingsFileLabel}</code>
              </Row>
            )}
          </section>
        </>
      )}
      {section === 'updates' && (
        <>
          <section>
            <h2>版本与更新</h2>
            <Row
              label="桌面管理器"
              description={
                update
                  ? 'Agent Hub Host · ' + (update.channel === 'beta' ? '测试版' : '稳定版')
                  : '正在读取版本信息'
              }
            >
              <span className="pref-value">{update && 'v' + update.currentVersion}</span>
            </Row>
            <Row
              label={update?.status === 'up_to_date' ? '已是最新版本' : '软件更新'}
              description={
                update?.checkedAt
                  ? '上次检查于 ' + new Date(update.checkedAt).toLocaleString()
                  : '应用启动后自动检查更新。'
              }
            >
              <button
                type="button"
                className="pref-button"
                disabled={update?.status === 'checking'}
                onClick={hasUpdate ? onShowUpdate : onCheck}
              >
                {update?.status === 'checking' ? '正在检查…' : hasUpdate ? '查看更新' : '检查更新'}
              </button>
            </Row>
          </section>
          <section>
            <h2>本机组件</h2>
            <Row
              label="Host"
              description={
                hostState +
                (installation?.installed
                  ? ' · ' + installation.hostName + ':' + installation.httpPort
                  : '')
              }
            >
              <span className="pref-value">{hostVersion(installation)}</span>
            </Row>
            <Row
              label="Agent Hub CLI"
              description={
                cliStatus(companion) +
                (companion?.bundledVersion && !companion.cli.upToDate
                  ? ' · 随应用提供 v' + companion.bundledVersion
                  : '')
              }
            >
              <span className="pref-value">{cliVersion(companion)}</span>
            </Row>
          </section>
        </>
      )}
      {section === 'models' && (
        <div data-section="default-models-settings">
          <div className="pref-toolbar">
            <h2>默认模型</h2>
            <button
              type="button"
              className="pref-button"
              data-action="refresh-model-catalogs"
              disabled={loadingCatalogs || saving}
              onClick={() => void refreshModelCatalogs(true)}
            >
              {loadingCatalogs ? '正在刷新…' : '刷新目录'}
            </button>
            <button
              type="button"
              className="pref-button"
              data-action="reset-user-settings"
              disabled={!dirty || saving}
              onClick={handleResetDraft}
            >
              撤销更改
            </button>
            <button
              type="button"
              className="pref-button primary"
              data-action="save-user-settings"
              disabled={!dirty || saving}
              onClick={() => void handleSave()}
            >
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
          {saveError && (
            <NoticeDialog title="暂时无法保存" onDismiss={() => setSaveError(null)}>
              {saveError}
            </NoticeDialog>
          )}
          {loadingSettings && !snapshot && <p>正在读取设置…</p>}
          {loadError && (
            <>
              <button type="button" className="pref-button" onClick={() => void loadUserSettings()}>
                重试读取设置
              </button>
              <NoticeDialog
                title="无法读取设置文件"
                actions={
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void loadUserSettings()}
                  >
                    重试读取
                  </button>
                }
              >
                <div data-banner="settings-load-error">{loadError}</div>已暂停编辑以保护现有配置。
              </NoticeDialog>
            </>
          )}
          {hasValidSnapshot && (
            <>
              {SETTINGS_AGENT_IDS.map((agent) => {
                const name = agentNames[agent];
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
                  <section key={agent} data-agent-setting={agent}>
                    <div className="pref-agent">
                      {renderAgentIcon(agent)}
                      <h3>{name}</h3>
                      <span title={catalog?.error ?? catalog?.sourceLabel ?? undefined}>
                        {loadingCatalogs && !catalog
                          ? '正在刷新…'
                          : catalog?.available
                            ? '在线 · ' + catalog.models.length + ' 个模型'
                            : '终端离线 · 已保留配置'}
                      </span>
                      <button
                        type="button"
                        data-action={'clear-default-model-' + agent}
                        className="pref-button"
                        disabled={!hasAnyValue || saving}
                        onClick={() => handleRestoreTerminalDefault(agent)}
                      >
                        恢复终端默认
                      </button>
                    </div>
                    <Row
                      label={<label htmlFor={'default-model-' + agent}>默认模型</label>}
                      description={
                        !catalog?.available && (savedCfg?.model || savedCfg?.effort) ? (
                          <span data-offline-preserved={agent}>
                            已保存 {savedCfg.model || '终端默认'} · {savedCfg.effort || '模型默认'}
                            ，终端上线后可刷新目录。
                          </span>
                        ) : !catalog?.available && catalog?.error ? (
                          catalog.error
                        ) : (
                          '用于新建 ' + name + ' 会话和定时任务。'
                        )
                      }
                    >
                      <select
                        id={'default-model-' + agent}
                        data-field={'default-model-' + agent}
                        disabled={saving}
                        value={agentDraft.model}
                        onChange={(e) => handleModelChange(agent, e.target.value)}
                      >
                        {modelOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </Row>
                    <Row
                      label={<label htmlFor={'default-effort-' + agent}>推理强度</label>}
                      description={effortHint ?? '未指定时沿用目标终端的推理设置。'}
                    >
                      <select
                        id={'default-effort-' + agent}
                        data-field={'default-effort-' + agent}
                        value={agentDraft.effort}
                        disabled={effortDisabled || saving}
                        onChange={(e) => handleEffortChange(agent, e.target.value)}
                      >
                        {effortState.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </Row>
                  </section>
                );
              })}
            </>
          )}
        </div>
      )}
      {section === 'rules' && (
        <section data-section="settings-scope-info">
          <h2>生效规则</h2>
          <Row
            label="新建会话与定时任务"
            description="优先采用命令中明确指定的参数，其次采用这里设置的默认值，最后沿用目标终端的默认值。"
          />
          <Row
            label="推理强度"
            description="如果只传入 --model，且模型与这里的默认模型一致，系统会补充已设置的推理强度。显式传入的 --effort 始终优先。"
          />
          <Row
            label="已有会话"
            description="续聊时省略 --model 会保留当前模型。即时追加、执行排队消息，以及复用会话的定时任务，均保留已有会话的设置。"
          />
        </section>
      )}
    </div>
  );
}
