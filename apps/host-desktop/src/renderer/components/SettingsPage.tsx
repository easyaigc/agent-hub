import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type {
  AgentModelCatalogsSnapshotDto,
  LocalInstallationDto,
  CompanionStatusDto,
  DesktopUpdateStateDto,
  DefaultModelAgentId,
  FileTransferSettingsSnapshotDto,
  UserSettingsSnapshotDto,
  VaultSnapshotDto,
} from '../../shared/ipc-contract.js';
import type { VaultCliAccessPolicy } from '../../shared/vault-types.js';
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
  vaultSnapshot?: VaultSnapshotDto | null;
  onVaultSnapshotChange?: (next: VaultSnapshotDto) => void;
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
  vaultSnapshot,
  onVaultSnapshotChange,
}: SettingsPageProps) {
  const [snapshot, setSnapshot] = useState<UserSettingsSnapshotDto | null>(null);
  const [draft, setDraft] = useState<DefaultModelsDraft>(() => createDraftFromSettings(null));
  const [catalogs, setCatalogs] = useState<AgentModelCatalogsSnapshotDto | null>(null);
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [loadingCatalogs, setLoadingCatalogs] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [transferSettings, setTransferSettings] = useState<FileTransferSettingsSnapshotDto | null>(
    null,
  );
  const [savingTransferDir, setSavingTransferDir] = useState(false);
  const [transferDirError, setTransferDirError] = useState<string | null>(null);
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [customExtId, setCustomExtId] = useState('');
  const [pairingCodeInfo, setPairingCodeInfo] = useState<{
    code: string;
    expiresAt: string;
  } | null>(null);

  const refreshVaultAutofill = useCallback(async () => {
    try {
      await window.hostDesktop.vaultGetAutofillStatus();
      const snap = await window.hostDesktop.vaultGetSnapshot();
      onVaultSnapshotChange?.(snap);
      if (snap.autofill.pendingPairingCode) {
        setPairingCodeInfo(snap.autofill.pendingPairingCode);
      }
    } catch {
      // Non-fatal
    }
  }, [onVaultSnapshotChange]);

  useEffect(() => {
    if (section === 'passwordVault') {
      void refreshVaultAutofill();
    }
  }, [section, refreshVaultAutofill]);

  const loadTransferSettings = useCallback(async () => {
    try {
      const next = await window.hostDesktop.getFileTransferSettings();
      setTransferSettings(next);
    } catch {
      /* Non-blocking initial read; user can retry in File Transfer settings. */
    }
  }, []);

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
    void loadTransferSettings();
  }, [loadUserSettings, refreshModelCatalogs, loadTransferSettings]);

  const handlePickTransferDirectory = async () => {
    if (savingTransferDir) return;
    try {
      const picked = await window.hostDesktop.pickFileTransferDirectory();
      if (picked.canceled || !picked.directoryPath) return;
      setSavingTransferDir(true);
      const updated = await window.hostDesktop.updateFileTransferSettings({
        receiveDirectory: picked.directoryPath,
      });
      setTransferSettings(updated);
      onToast(
        updated.hostSynced
          ? '本地保存位置已更新，本机 Host 已即时生效'
          : (updated.syncNote ?? '已保存文件接收目录设置'),
      );
    } catch (err) {
      setTransferDirError(formatUserVisibleError(err, '更改本地文件保存位置失败'));
    } finally {
      setSavingTransferDir(false);
    }
  };

  const handleResetTransferDirectory = async () => {
    if (savingTransferDir) return;
    setSavingTransferDir(true);
    try {
      const updated = await window.hostDesktop.updateFileTransferSettings({
        receiveDirectory: null,
      });
      setTransferSettings(updated);
      onToast(
        updated.hostSynced ? '已恢复默认保存位置，本机 Host 已即时生效' : '已恢复默认保存位置设置',
      );
    } catch (err) {
      setTransferDirError(formatUserVisibleError(err, '恢复默认保存位置失败'));
    } finally {
      setSavingTransferDir(false);
    }
  };

  const handleOpenTransferDirectory = async () => {
    if (!transferSettings?.effectiveDirectory) return;
    try {
      const res = await window.hostDesktop.openLocalTransferPath({
        targetPath: transferSettings.effectiveDirectory,
        revealInFolder: false,
      });
      if (!res.opened && res.message) {
        onToast(res.message, 'neutral');
      }
    } catch (err) {
      onToast(formatUserVisibleError(err, '打开保存目录失败'), 'danger');
    }
  };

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
            <Row
              label="文件互传保存位置"
              description={
                transferSettings
                  ? `当前保存至 ${transferSettings.effectiveDirectory}`
                  : '设置其他电脑或手机发来文件的默认保存文件夹。'
              }
            >
              <button
                type="button"
                className="pref-link"
                data-action="open-file-transfer-settings"
                onClick={() => onSection('fileTransfer')}
              >
                管理
                <SidebarIcon name="next" />
              </button>
            </Row>
            <Row
              label="密码箱安全与自动回填"
              description="管理自动锁定、防截屏、本地 App 快捷键与浏览器扩展连接。"
            >
              <button
                type="button"
                className="pref-link"
                data-action="open-vault-settings-shortcut"
                onClick={() => onSection('passwordVault')}
              >
                管理
                <SidebarIcon name="next" />
              </button>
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
      {section === 'fileTransfer' && (
        <div data-section="file-transfer-settings">
          <section>
            <h2>文件互传</h2>
            <Row
              label="本地文件保存位置"
              description="其他电脑或手机发送到本机的文件，将自动保存到此文件夹。"
            >
              {transferSettings && (
                <span
                  className={`pill ${
                    transferSettings.overriddenByEnv
                      ? 'pill-warn'
                      : transferSettings.hostSupported && transferSettings.hostSynced
                        ? 'pill-success'
                        : 'pill-neutral'
                  }`}
                >
                  {transferSettings.overriddenByEnv
                    ? '环境变量覆盖'
                    : transferSettings.hostSupported && transferSettings.hostSynced
                      ? '已即时生效'
                      : transferSettings.hostRunning && !transferSettings.hostSupported
                        ? '旧版 Host'
                        : '待 Host 启动生效'}
                </span>
              )}
            </Row>
            <div className="pref-dir-box">
              <code className="pref-dir-path" data-testid="transfer-save-dir-path">
                {transferSettings?.effectiveDirectory ?? '正在读取…'}
              </code>
              {transferSettings?.syncNote && (
                <div className="pref-desc" style={{ marginTop: 6 }}>
                  {transferSettings.syncNote}
                </div>
              )}
              {transferSettings?.error && (
                <div className="pref-desc" style={{ marginTop: 6, color: 'var(--danger)' }}>
                  {transferSettings.error}
                </div>
              )}
              <div className="pref-dir-actions">
                <button
                  type="button"
                  className="pref-button primary"
                  data-action="change-transfer-dir"
                  disabled={
                    savingTransferDir || !transferSettings || transferSettings.overriddenByEnv
                  }
                  onClick={() => void handlePickTransferDirectory()}
                >
                  {savingTransferDir ? '保存中…' : '更改文件夹…'}
                </button>
                <button
                  type="button"
                  className="pref-button"
                  data-action="open-transfer-dir-settings"
                  disabled={!transferSettings}
                  onClick={() => void handleOpenTransferDirectory()}
                >
                  打开文件夹
                </button>
                <button
                  type="button"
                  className="pref-button"
                  data-action="reset-transfer-dir"
                  disabled={
                    savingTransferDir ||
                    !transferSettings ||
                    transferSettings.overriddenByEnv ||
                    transferSettings.configuredDirectory === null
                  }
                  onClick={() => void handleResetTransferDirectory()}
                >
                  恢复默认
                </button>
              </div>
            </div>
          </section>
          <section>
            <h2>说明</h2>
            <Row
              label="热更新生效"
              description="更改文件夹后会即时同步到正在运行的本机 Host，无需重启服务；历史已接收文件与正在进行的传输不受影响。"
            />
            <Row
              label="防覆盖命名"
              description="为避免覆盖已有同名文件，接收到的文件会自动在扩展名前附加唯一传输编号。"
            />
          </section>
          {transferDirError && (
            <NoticeDialog
              title="无法更改保存位置"
              onDismiss={() => setTransferDirError(null)}
              testId="transfer-dir-error-dialog"
            >
              {transferDirError}
            </NoticeDialog>
          )}
        </div>
      )}
      {section === 'passwordVault' && (
        <div data-section="password-vault-settings">
          <section>
            <h2>密码箱安全策略</h2>
            <Row
              label="自动锁定时间"
              description="无操作超过设定时长后自动清空内存密钥并锁定密码箱。"
            >
              <select
                value={String(vaultSnapshot?.settings.autoLockMinutes ?? 15)}
                disabled={!vaultSnapshot || vaultSnapshot.locked || vaultBusy}
                onChange={(e) => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({ autoLockMinutes: Number(e.target.value) })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新自动锁定时间');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                <option value="5">5 分钟</option>
                <option value="15">15 分钟（推荐）</option>
                <option value="30">30 分钟</option>
                <option value="0">仅休眠/锁屏或手动锁定</option>
              </select>
            </Row>
            <Row
              label="剪贴板自动清除"
              description="安全复制密码或 2FA 验证码后，按系统序列号校验归属并定时清空。"
            >
              <select
                value={String(vaultSnapshot?.settings.clipboardClearSeconds ?? 30)}
                disabled={!vaultSnapshot || vaultSnapshot.locked || vaultBusy}
                onChange={(e) => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({ clipboardClearSeconds: Number(e.target.value) })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新剪贴板清除时长');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                <option value="15">15 秒</option>
                <option value="30">30 秒（推荐）</option>
                <option value="60">60 秒</option>
              </select>
            </Row>
            <Row
              label="查看密码箱时开启防截屏保护"
              description="尽力启用系统窗口防截屏标记（macOS NSWindowSharingNone / Windows WDA_EXCLUDEFROMCAPTURE）。"
            >
              <input
                type="checkbox"
                checked={Boolean(vaultSnapshot?.settings.contentProtectionEnabled ?? true)}
                disabled={!vaultSnapshot || vaultSnapshot.locked || vaultBusy}
                onChange={(e) => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({ contentProtectionEnabled: e.target.checked })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast(
                        e.target.checked ? '已开启防截屏保护' : '已关闭防截屏保护',
                        'neutral',
                      );
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              />
            </Row>
            {vaultSnapshot?.biometricSupported && (
              <Row
                label="同会话 Touch ID 快捷再解锁"
                description="冷启动仍要求主密码；解锁后在当前会话内存保留临时包装密钥（永不写盘或 Keychain）。"
              >
                <input
                  type="checkbox"
                  checked={Boolean(vaultSnapshot.settings.sessionTouchIdEnabled)}
                  disabled={vaultSnapshot.locked || vaultBusy}
                  onChange={(e) => {
                    setVaultBusy(true);
                    void window.hostDesktop
                      .vaultUpdateSettings({ sessionTouchIdEnabled: e.target.checked })
                      .then((next) => {
                        onVaultSnapshotChange?.(next);
                        onToast('已更新生物识别设置');
                      })
                      .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                      .finally(() => setVaultBusy(false));
                  }}
                />
              </Row>
            )}
          </section>

          <section data-section="password-vault-cli-settings">
            <h2>CLI 与 Agent 访问策略（agent-hub tools vault）</h2>
            <Row
              label="启用本机 CLI 访问"
              description="允许同机 agent-hub tools vault 通过私有加密 IPC 访问密码箱（主密钥与明文不离开桌面主进程）。"
            >
              <input
                type="checkbox"
                data-testid="vault-cli-enabled"
                checked={Boolean(vaultSnapshot?.settings.cli?.enabled ?? true)}
                disabled={!vaultSnapshot || vaultSnapshot.locked || vaultBusy}
                onChange={(e) => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...(vaultSnapshot?.settings.cli ?? {
                          enabled: true,
                          blindFillPolicy: 'ask',
                          processInjectionPolicy: 'ask',
                          createPolicy: 'ask',
                          modifyPolicy: 'ask',
                          sessionApprovalMinutes: 15,
                          allowPromptUnlock: true,
                          allowLockedMetadataList: true,
                        }),
                        enabled: e.target.checked,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast(
                        e.target.checked ? '已开启密码箱 CLI 访问' : '已关闭密码箱 CLI 访问',
                        'neutral',
                      );
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              />
            </Row>
            <Row
              label="浏览器直填 / 原生盲打默认策略"
              description="控制 fill-web（Chrome DevTools 零上下文直填）与 type（原生应用盲打）的全局默认策略，可在单条密码中覆盖。"
            >
              <select
                data-testid="vault-cli-blind-policy"
                value={vaultSnapshot?.settings.cli?.blindFillPolicy ?? 'ask'}
                disabled={
                  !vaultSnapshot ||
                  vaultSnapshot.locked ||
                  vaultBusy ||
                  !(vaultSnapshot.settings.cli?.enabled ?? true)
                }
                onChange={(e) => {
                  const val = e.target.value as VaultCliAccessPolicy;
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...vaultSnapshot!.settings.cli!,
                        blindFillPolicy: val,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新盲填默认权限策略');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                <option value="ask">每次弹窗确认（推荐）</option>
                <option value="allow">解锁后直接允许</option>
                <option value="deny">默认禁止（仅单条白名单可用）</option>
              </select>
            </Row>
            <Row
              label="受控命令注入默认策略（run / pipe）"
              description="控制由主进程启动子进程并注入环境变量或 stdin（流式脱敏）的策略；独立于网页直填策略，防脚本外发风险。"
            >
              <select
                data-testid="vault-cli-process-policy"
                value={vaultSnapshot?.settings.cli?.processInjectionPolicy ?? 'ask'}
                disabled={
                  !vaultSnapshot ||
                  vaultSnapshot.locked ||
                  vaultBusy ||
                  !(vaultSnapshot.settings.cli?.enabled ?? true)
                }
                onChange={(e) => {
                  const val = e.target.value as VaultCliAccessPolicy;
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...vaultSnapshot!.settings.cli!,
                        processInjectionPolicy: val,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新受控命令注入策略');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                <option value="ask">每次弹窗确认（推荐）</option>
                <option value="deny">默认禁止</option>
                <option value="allow">解锁后直接允许（高风险）</option>
              </select>
            </Row>
            <Row
              label="CLI 新建密码条目策略（create）"
              description="允许 Agent 注册新平台或重置密码时通过 --generate 直接生成并加密写入密码箱。"
            >
              <select
                data-testid="vault-cli-create-policy"
                value={vaultSnapshot?.settings.cli?.createPolicy ?? 'ask'}
                disabled={
                  !vaultSnapshot ||
                  vaultSnapshot.locked ||
                  vaultBusy ||
                  !(vaultSnapshot.settings.cli?.enabled ?? true)
                }
                onChange={(e) => {
                  const val = e.target.value as VaultCliAccessPolicy;
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...vaultSnapshot!.settings.cli!,
                        createPolicy: val,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新 CLI 新建条目策略');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                <option value="ask">每次弹窗确认（推荐）</option>
                <option value="allow">解锁后直接允许</option>
                <option value="deny">禁止新建（只读）</option>
              </select>
            </Row>
            <Row
              label="CLI 更新/移入回收站策略（update / delete）"
              description="修改存量条目的 URL/App 目标绑定始终额外弹出确认，且 CLI 禁止提权或永久销毁。"
            >
              <select
                data-testid="vault-cli-modify-policy"
                value={vaultSnapshot?.settings.cli?.modifyPolicy ?? 'ask'}
                disabled={
                  !vaultSnapshot ||
                  vaultSnapshot.locked ||
                  vaultBusy ||
                  !(vaultSnapshot.settings.cli?.enabled ?? true)
                }
                onChange={(e) => {
                  const val = e.target.value as VaultCliAccessPolicy;
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...vaultSnapshot!.settings.cli!,
                        modifyPolicy: val,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新 CLI 修改条目策略');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                <option value="ask">每次弹窗确认（推荐）</option>
                <option value="allow">解锁后允许普通字段更新</option>
                <option value="deny">禁止修改与删除</option>
              </select>
            </Row>
            <Row
              label="确认后临时放行时长"
              description="弹窗选择「允许 XX 分钟」后对同一目标的短时放行窗口；锁定密码箱或修改策略会立即清空。"
            >
              <select
                data-testid="vault-cli-approval-minutes"
                value={String(vaultSnapshot?.settings.cli?.sessionApprovalMinutes ?? 15)}
                disabled={
                  !vaultSnapshot ||
                  vaultSnapshot.locked ||
                  vaultBusy ||
                  !(vaultSnapshot.settings.cli?.enabled ?? true)
                }
                onChange={(e) => {
                  const val = Number(e.target.value) as 0 | 5 | 15 | 60;
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...vaultSnapshot!.settings.cli!,
                        sessionApprovalMinutes: val,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新临时放行时长');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                <option value="0">永不缓存（每次必确认）</option>
                <option value="5">5 分钟</option>
                <option value="15">15 分钟（推荐）</option>
                <option value="60">60 分钟</option>
              </select>
            </Row>
            <Row
              label="锁定时允许 --wait-unlock 唤起解锁窗"
              description="关闭后，密码箱锁定期间 CLI 无法弹出桌面解锁窗，必须先手动解锁。"
            >
              <input
                type="checkbox"
                data-testid="vault-cli-prompt-unlock"
                checked={Boolean(vaultSnapshot?.settings.cli?.allowPromptUnlock ?? true)}
                disabled={!vaultSnapshot || vaultSnapshot.locked || vaultBusy}
                onChange={(e) => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...vaultSnapshot!.settings.cli!,
                        allowPromptUnlock: e.target.checked,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已更新锁定唤起设置');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              />
            </Row>
            <Row
              label="锁定时允许 CLI 查询平台与账号目录（list / get）"
              description="开启后，密码箱未解锁时 Agent 也可通过 list / get 查询可见条目的平台、网址来源、应用与账号名以便判断（永不含密码、2FA 密钥、备注或拒绝访问的条目）；关闭后将立即清除本地目录索引。"
            >
              <input
                type="checkbox"
                data-testid="vault-cli-locked-metadata-list"
                checked={Boolean(vaultSnapshot?.settings.cli?.allowLockedMetadataList ?? true)}
                disabled={
                  !vaultSnapshot ||
                  vaultSnapshot.locked ||
                  vaultBusy ||
                  !(vaultSnapshot.settings.cli?.enabled ?? true)
                }
                onChange={(e) => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultUpdateSettings({
                      cli: {
                        ...vaultSnapshot!.settings.cli!,
                        allowLockedMetadataList: e.target.checked,
                      },
                    })
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast(
                        e.target.checked
                          ? '已允许锁定时查询平台与账号目录'
                          : '已关闭锁定目录查询并清除本地索引',
                        'neutral',
                      );
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '保存设置失败')))
                    .finally(() => setVaultBusy(false));
                }}
              />
            </Row>
            <Row
              label="CLI 通道状态与临时授权"
              description={
                vaultSnapshot?.cliStatus.running
                  ? `本机加密通道运行中 · 当前有效临时放行 ${vaultSnapshot.cliStatus.activeApprovalsCount} 项`
                  : '本机 CLI 通道未就绪'
              }
            >
              <button
                type="button"
                className="pref-button"
                data-testid="vault-cli-clear-approvals"
                disabled={
                  !vaultSnapshot ||
                  vaultSnapshot.locked ||
                  vaultBusy ||
                  vaultSnapshot.cliStatus.activeApprovalsCount === 0
                }
                onClick={() => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultClearCliApprovals()
                    .then((next) => {
                      onVaultSnapshotChange?.(next);
                      onToast('已清除全部 CLI 临时放行授权', 'neutral');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '清除失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                清除临时放行
              </button>
            </Row>
            {vaultSnapshot && vaultSnapshot.recentCliAudit.length > 0 && (
              <div className="pref-dir-box" data-testid="vault-cli-audit-list">
                <div className="pref-desc" style={{ marginBottom: 6 }}>
                  近期 CLI 访问审计（共 {vaultSnapshot.recentCliAudit.length} 条，随加密库保存）：
                </div>
                {vaultSnapshot.recentCliAudit.slice(0, 8).map((ev) => (
                  <div
                    key={ev.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 8,
                      fontSize: 12,
                      padding: '3px 0',
                      borderBottom: '1px solid var(--border-subtle)',
                    }}
                  >
                    <span>
                      <code>{ev.action}</code> · {ev.itemTitle || ev.targetScope || '—'}
                    </span>
                    <span className="muted">
                      {ev.decision} / {ev.outcome} · {ev.timestamp.slice(11, 19)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <h2>本地 App 自动回填（Quick Fill）</h2>
            <Row
              label="全局唤起快捷键"
              description="在任意本地应用登录框按下后弹出 Quick Fill 浮窗，核对目标后回车安全键入。"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <code className="pref-file" style={{ whiteSpace: 'nowrap' }}>
                  {(vaultSnapshot?.autofill.quickFillShortcut ?? 'CommandOrControl+Shift+\\')
                    .replace(
                      'CommandOrControl',
                      window.hostDesktop.platform === 'darwin' ? '⌘' : 'Ctrl',
                    )
                    .replace('Shift', window.hostDesktop.platform === 'darwin' ? '⇧' : 'Shift')}
                </code>
                <span
                  className={`pill ${vaultSnapshot?.autofill.quickFillRegistered ? 'pill-success' : 'pill-warn'}`}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  {vaultSnapshot?.autofill.quickFillRegistered ? '已注册' : '未注册'}
                </span>
              </div>
            </Row>
            {window.hostDesktop.platform === 'darwin' && (
              <Row
                label="macOS 辅助功能权限"
                description="用于读取前景窗口与安全键入 Unicode 文本；未授权时自动降级为手动安全复制。"
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span
                    className={`pill ${vaultSnapshot?.autofill.accessibilityTrusted ? 'pill-success' : 'pill-warn'}`}
                  >
                    {vaultSnapshot?.autofill.accessibilityTrusted ? '已授权' : '待开启'}
                  </span>
                  <button
                    type="button"
                    className="pref-button"
                    onClick={() =>
                      void window.hostDesktop
                        .vaultOpenAccessibilitySettings()
                        .then((res) => onToast(res.message, res.opened ? 'success' : 'neutral'))
                    }
                  >
                    打开系统设置
                  </button>
                </div>
              </Row>
            )}
          </section>

          <section>
            <h2>网站自动回填（浏览器扩展 · Native Messaging）</h2>
            <Row
              label="原生通道代理"
              description="通过浏览器 Native Messaging 私有通道连接桌面端，绝不开放 localhost HTTP 端口。"
            >
              <span
                className={`pill ${vaultSnapshot?.autofill.nmProxyInstalled ? 'pill-success' : 'pill-neutral'}`}
              >
                {vaultSnapshot?.autofill.nmProxyInstalled ? '代理已安装' : '尚未注册'}
              </span>
            </Row>
            <div className="pref-dir-box">
              <div className="pref-desc" style={{ marginBottom: 6 }}>
                扩展源码目录（可在 Chrome / Edge 扩展页加载已解压扩展）：
              </div>
              <code className="pref-dir-path">
                {vaultSnapshot?.autofill.extensionDirPath ?? 'apps/vault-browser-extension'}
              </code>
              <div
                style={{
                  marginTop: 8,
                  display: 'flex',
                  gap: 8,
                  flexWrap: 'wrap',
                  alignItems: 'center',
                }}
              >
                <input
                  type="text"
                  className="vault-input"
                  style={{ maxWidth: 260 }}
                  placeholder="可选：额外 Chromium 扩展 ID（32位小写）"
                  value={customExtId}
                  onChange={(e) => setCustomExtId(e.target.value)}
                />
                <button
                  type="button"
                  className="pref-button primary"
                  data-action="register-vault-nm"
                  disabled={vaultBusy}
                  onClick={() => {
                    setVaultBusy(true);
                    const extras = customExtId.trim() ? [customExtId.trim()] : [];
                    void window.hostDesktop
                      .vaultRegisterNativeMessaging(extras)
                      .then((res) => {
                        onVaultSnapshotChange?.(res.snapshot);
                        onToast('已安装稳定路径原生代理并注册浏览器清单');
                      })
                      .catch((err) =>
                        setVaultError(formatUserVisibleError(err, '注册 Native Messaging 失败')),
                      )
                      .finally(() => setVaultBusy(false));
                  }}
                >
                  注册 / 修复浏览器通道
                </button>
                <button
                  type="button"
                  className="pref-button"
                  disabled={vaultBusy}
                  onClick={() => {
                    setVaultBusy(true);
                    void window.hostDesktop
                      .vaultUnregisterNativeMessaging()
                      .then((res) => {
                        onVaultSnapshotChange?.(res.snapshot);
                        onToast('已清理浏览器 Native Messaging 清单', 'neutral');
                      })
                      .catch((err) => setVaultError(formatUserVisibleError(err, '清理失败')))
                      .finally(() => setVaultBusy(false));
                  }}
                >
                  清理注册
                </button>
              </div>
              {vaultSnapshot && vaultSnapshot.autofill.browsers.length > 0 && (
                <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {vaultSnapshot.autofill.browsers.map((b) => (
                    <span
                      key={b.browserId}
                      className={`pill ${b.registered ? 'pill-success' : 'pill-neutral'}`}
                    >
                      {b.label}：{b.registered ? '已注册' : '未注册'}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <Row
              label="浏览器扩展双向配对"
              description="生成一次性 6 位配对码，在浏览器扩展弹窗内输入完成 X25519 端到端加密配对。"
            >
              <button
                type="button"
                className="pref-button"
                data-action="create-vault-pairing-code"
                onClick={() => {
                  void window.hostDesktop
                    .vaultCreatePairingCode()
                    .then((res) => {
                      setPairingCodeInfo({ code: res.code, expiresAt: res.expiresAt });
                      onVaultSnapshotChange?.(res.snapshot);
                      onToast('已生成 6 位配对码（3 分钟内有效）');
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '生成配对码失败')));
                }}
              >
                生成 6 位配对码
              </button>
            </Row>
            {pairingCodeInfo && (
              <div className="pref-dir-box" data-testid="vault-pairing-code-box">
                <div className="pref-desc">请在浏览器扩展中输入以下配对码（3 分钟内有效）：</div>
                <div
                  style={{
                    fontSize: 22,
                    fontWeight: 700,
                    letterSpacing: 4,
                    marginTop: 4,
                    fontFamily: 'monospace',
                  }}
                >
                  {pairingCodeInfo.code}
                </div>
              </div>
            )}
            {vaultSnapshot && vaultSnapshot.autofill.pairedClients.length > 0 && (
              <div className="pref-dir-box">
                <div className="pref-desc" style={{ marginBottom: 6 }}>
                  已配对的浏览器扩展（{vaultSnapshot.autofill.pairedClients.length}）：
                </div>
                {vaultSnapshot.autofill.pairedClients.map((client) => (
                  <div
                    key={client.clientId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '4px 0',
                      fontSize: 12,
                    }}
                  >
                    <span>
                      {client.browserName} · <code>{client.clientId.slice(0, 8)}</code>
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void window.hostDesktop
                          .vaultRevokeBrowserClient(client.clientId)
                          .then((next) => {
                            onVaultSnapshotChange?.(next);
                            onToast('已撤销该浏览器扩展配对', 'neutral');
                          })
                      }
                    >
                      撤销
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <h2>导入与加密备份</h2>
            <Row
              label="导入已有密码"
              description="支持 Chrome / Edge CSV、Bitwarden JSON/CSV、1Password CSV 自动识别导入。"
            >
              <button
                type="button"
                className="pref-button"
                disabled={!vaultSnapshot || vaultSnapshot.locked || vaultBusy}
                onClick={() => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultImportFromFile('auto')
                    .then((res) => {
                      if (!res.canceled) {
                        onVaultSnapshotChange?.(res.snapshot);
                        onToast(
                          `已导入 ${res.importedCount} 条密码（格式：${res.detectedFormat}）`,
                        );
                      }
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '导入失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                导入 CSV / JSON…
              </button>
            </Row>
            <Row
              label="导出加密备份 (.ahvault)"
              description="导出经当前主密码 AES-256-GCM 加密的完整离线备份文件。"
            >
              <button
                type="button"
                className="pref-button primary"
                disabled={!vaultSnapshot?.initialized || vaultBusy}
                onClick={() => {
                  setVaultBusy(true);
                  void window.hostDesktop
                    .vaultExportEncryptedBackup()
                    .then((res) => {
                      if (!res.canceled) {
                        onToast('已导出加密备份文件');
                      }
                    })
                    .catch((err) => setVaultError(formatUserVisibleError(err, '导出备份失败')))
                    .finally(() => setVaultBusy(false));
                }}
              >
                导出加密备份…
              </button>
            </Row>
          </section>
          {vaultError && (
            <NoticeDialog
              title="密码箱设置提示"
              onDismiss={() => setVaultError(null)}
              testId="vault-settings-error-dialog"
            >
              {vaultError}
            </NoticeDialog>
          )}
        </div>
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
