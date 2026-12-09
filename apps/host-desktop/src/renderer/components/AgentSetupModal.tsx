import { useCallback, useEffect, useState } from 'react';
import type { AgentSetupGuideDto, InstallableAgentId } from '../../shared/ipc-contract.js';
import { AntigravityIcon, CodexIcon, EasyWorkIcon } from './BrandIcons.js';

interface Props {
  agentId: InstallableAgentId;
  onCopyPrompt: (text: string) => Promise<void>;
  onOpenInstalledAgentApp: (agentId: InstallableAgentId) => Promise<void>;
  onOpenAgentInstall: (agentId: InstallableAgentId) => void;
  onSyncCompanion: () => Promise<void>;
  onOpenInstallHost: () => void;
  onRefreshAll: () => Promise<void>;
  onClose: () => void;
}

export function AgentSetupModal({
  agentId,
  onCopyPrompt,
  onOpenInstalledAgentApp,
  onOpenAgentInstall,
  onSyncCompanion,
  onOpenInstallHost,
  onRefreshAll,
  onClose,
}: Props) {
  const [guide, setGuide] = useState<AgentSetupGuideDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedMode, setCopiedMode] = useState<'copy' | 'copy_open' | null>(null);
  const [busyAction, setBusyAction] = useState<'refresh' | 'sync' | null>(null);

  const loadGuide = useCallback(async () => {
    setError(null);
    try {
      const next = await window.hostDesktop.getAgentSetupGuide(agentId);
      setGuide(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取配置指引失败');
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    setLoading(true);
    void loadGuide();
  }, [loadGuide]);

  const handleRefresh = async () => {
    setBusyAction('refresh');
    try {
      await onRefreshAll();
      await loadGuide();
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncCompanion = async () => {
    setBusyAction('sync');
    try {
      await onSyncCompanion();
      await loadGuide();
    } finally {
      setBusyAction(null);
    }
  };

  const handleCopyOnly = async () => {
    if (!guide) return;
    await onCopyPrompt(guide.agentPrompt);
    setCopiedMode('copy');
    setTimeout(() => setCopiedMode((prev) => (prev === 'copy' ? null : prev)), 2200);
  };

  const handleCopyAndOpen = async () => {
    if (!guide) return;
    await onCopyPrompt(guide.agentPrompt);
    setCopiedMode('copy_open');
    setTimeout(() => setCopiedMode((prev) => (prev === 'copy_open' ? null : prev)), 2500);
    await onOpenInstalledAgentApp(agentId);
  };

  const icon =
    agentId === 'codex' ? (
      <CodexIcon size={38} />
    ) : agentId === 'antigravity' ? (
      <AntigravityIcon size={38} />
    ) : (
      <EasyWorkIcon size={38} />
    );

  const activeStep = !guide ? 1 : !guide.installed ? 1 : !guide.ready ? 2 : 3;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card setup-modal-card"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={`一键配置 ${guide?.displayName ?? agentId}`}
        data-testid={`agent-setup-modal-${agentId}`}
      >
        <div className="modal-scroll">
          <div className="setup-modal-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
              {icon}
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 className="modal-title" style={{ margin: 0 }}>
                    一键配置 {guide?.displayName ?? agentId}
                  </h2>
                  {guide && (
                    <span
                      className={`pill ${
                        guide.ready
                          ? 'pill-success'
                          : guide.installed
                            ? 'pill-warn'
                            : 'pill-neutral'
                      }`}
                    >
                      {guide.statusLabel}
                    </span>
                  )}
                </div>
                <div className="cell-sub" style={{ marginTop: 3 }}>
                  {guide?.summary ?? '正在检测本机客户端与接入状态...'}
                </div>
              </div>
            </div>
          </div>

          {/* 3-Step Visual Journey */}
          <div className="setup-steps-bar" aria-label="接入步骤">
            <div
              className={`setup-step-item ${guide?.installed ? 'is-done' : activeStep === 1 ? 'is-active' : ''}`}
            >
              <span className="setup-step-num">{guide?.installed ? '✓' : '1'}</span>
              <span>下载安装</span>
            </div>
            <span className="setup-step-arrow">→</span>
            <div
              className={`setup-step-item ${guide?.ready ? 'is-done' : activeStep === 2 ? 'is-active' : ''}`}
            >
              <span className="setup-step-num">{guide?.ready ? '✓' : '2'}</span>
              <span>复制配置提示词</span>
            </div>
            <span className="setup-step-arrow">→</span>
            <div className={`setup-step-item ${guide?.ready ? 'is-done' : ''}`}>
              <span className="setup-step-num">{guide?.ready ? '✓' : '3'}</span>
              <span>粘贴到 {guide?.targetAppName ?? agentId} 完成接入</span>
            </div>
          </div>

          {error && (
            <div className="banner banner-danger" style={{ marginBottom: 10 }}>
              <div>{error}</div>
            </div>
          )}

          {loading || !guide ? (
            <div className="empty-state" style={{ padding: '24px 0' }}>
              正在读取配置提示词与环境检测结果...
            </div>
          ) : (
            <>
              {/* Live Readiness Checks */}
              <div className="setup-check-list">
                {guide.checks.map((chk) => (
                  <div key={chk.label} className="setup-check-row">
                    <div className="setup-check-info">
                      <span className={`dot ${chk.ok ? 'dot-success' : 'dot-warn'}`} />
                      <div style={{ minWidth: 0 }}>
                        <div className="setup-check-label">{chk.label}</div>
                        <div className="setup-check-detail">{chk.detail}</div>
                      </div>
                    </div>
                    {!chk.ok && chk.action === 'sync_companion' && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyAction === 'sync'}
                        onClick={() => void handleSyncCompanion()}
                      >
                        {busyAction === 'sync' ? '同步中...' : '同步 CLI / SKILL'}
                      </button>
                    )}
                    {!chk.ok && chk.action === 'install_host' && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => {
                          onClose();
                          onOpenInstallHost();
                        }}
                      >
                        安装 / 启用 Host
                      </button>
                    )}
                  </div>
                ))}
              </div>

              {/* Actionable Copy-Paste Prompt */}
              <div className="setup-prompt-section">
                <div className="setup-prompt-header">
                  <div>
                    <div className="setup-prompt-title">{guide.promptTitle}</div>
                    <div className="setup-prompt-hint">
                      点击下方按钮复制后，直接粘贴发送到{' '}
                      {agentId === 'codex' ? 'Codex' : `${guide.targetAppName}（或 Codex）`}
                      对话框中执行即可。
                    </div>
                  </div>
                </div>
                <pre className="setup-prompt-pre" data-testid="agent-setup-prompt-text">
                  {guide.agentPrompt}
                </pre>
              </div>
            </>
          )}

          <div
            className="modal-footer"
            style={{
              justifyContent: 'space-between',
              alignItems: 'center',
              marginTop: 12,
              flexWrap: 'nowrap',
            }}
          >
            <button
              type="button"
              className="btn btn-sm"
              disabled={busyAction === 'refresh'}
              data-testid="agent-setup-refresh-btn"
              onClick={() => void handleRefresh()}
            >
              {busyAction === 'refresh' ? '检测中...' : '刷新检测'}
            </button>
            <div
              style={{
                display: 'flex',
                gap: 8,
                flexWrap: 'nowrap',
                justifyContent: 'flex-end',
                flexShrink: 0,
              }}
            >
              <button type="button" className="btn" onClick={onClose}>
                关闭
              </button>
              {guide && (
                <button
                  type="button"
                  className="btn"
                  data-testid="agent-setup-copy-btn"
                  onClick={() => void handleCopyOnly()}
                >
                  {copiedMode === 'copy' ? '已复制' : '仅复制提示词'}
                </button>
              )}
              {guide && !guide.installed ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="agent-setup-go-install-btn"
                  onClick={() => {
                    onClose();
                    onOpenAgentInstall(agentId);
                  }}
                >
                  去下载安装 {guide.displayName}
                </button>
              ) : guide ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="agent-setup-copy-open-btn"
                  onClick={() => void handleCopyAndOpen()}
                >
                  {copiedMode === 'copy_open'
                    ? `已复制，正在打开 ${guide.targetAppName}...`
                    : `复制并打开 ${guide.targetAppName}`}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
