import { useEffect } from 'react';
import type { AgentInstallStateDto, InstallableAgentId } from '../../shared/ipc-contract.js';
import { AntigravityIcon, CodexIcon, EasyWorkIcon } from './BrandIcons.js';

interface Props {
  agentId: InstallableAgentId;
  state: AgentInstallStateDto;
  onResolve: (agentId: InstallableAgentId) => void;
  onStartInstall: (agentId: InstallableAgentId) => void;
  onCancelInstall: (agentId: InstallableAgentId) => void;
  onOpenInstallerFile: (agentId: InstallableAgentId) => void;
  onOpenOfficialPage: (agentId: InstallableAgentId) => void;
  onRefreshInstallation: () => void;
  onProceedToSetup?: (agentId: InstallableAgentId) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function agentDescription(agentId: InstallableAgentId): string {
  if (agentId === 'easywork') {
    return '下载官方 EasyWork 桌面安装包并自动打开，安装后即可自动接入本机与局域网协作。';
  }
  if (agentId === 'antigravity') {
    return '下载官方 Antigravity 桌面客户端安装包并自动打开，支持整机免建会话接入。';
  }
  return '下载官方 ChatGPT / Codex 桌面客户端安装包并自动打开。';
}

export function AgentInstallModal({
  agentId,
  state,
  onResolve,
  onStartInstall,
  onCancelInstall,
  onOpenInstallerFile,
  onOpenOfficialPage,
  onRefreshInstallation,
  onProceedToSetup,
  onClose,
}: Props) {
  useEffect(() => {
    if (state.phase === 'idle' && !state.filename) {
      onResolve(agentId);
    }
  }, [agentId, state.phase, state.filename, onResolve]);

  const icon =
    agentId === 'codex' ? (
      <CodexIcon size={40} />
    ) : agentId === 'antigravity' ? (
      <AntigravityIcon size={40} />
    ) : (
      <EasyWorkIcon size={40} />
    );

  const isBusy = state.phase === 'downloading' || state.phase === 'verifying';

  return (
    <div className="modal-backdrop" onClick={() => !isBusy && onClose()}>
      <div
        className="modal-card"
        style={{ maxWidth: 460 }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={`安装 ${state.displayName}`}
      >
        <div className="modal-scroll">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
            {icon}
            <div style={{ minWidth: 0 }}>
              <h2 className="modal-title" style={{ marginBottom: 2 }}>
                安装 {state.displayName}
              </h2>
              <div className="cell-sub">
                {state.platformLabel}
                {state.version ? ` · v${state.version}` : ''}
                {state.sizeBytes ? ` · ${formatBytes(state.sizeBytes)}` : ''}
              </div>
            </div>
          </div>

          <p className="modal-desc" style={{ marginBottom: 12 }}>
            {agentDescription(agentId)}
          </p>

          {state.phase === 'resolving' && (
            <div className="update-panel-box">
              <div className="cell-sub">正在获取官方最新版本信息...</div>
            </div>
          )}

          {(state.phase === 'downloading' || state.phase === 'verifying') && (
            <div className="update-panel-box">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  fontSize: 12,
                  fontWeight: 550,
                }}
              >
                <span>
                  {state.phase === 'verifying'
                    ? '正在校验安装包完整性...'
                    : `正在下载 ${state.filename ?? state.displayName}...`}
                </span>
                <span>{state.percent}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${state.percent}%` }} />
              </div>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 11,
                  color: 'var(--text-muted)',
                }}
              >
                <span>
                  {formatBytes(state.transferredBytes)}
                  {state.totalBytes > 0 ? ` / ${formatBytes(state.totalBytes)}` : ''}
                </span>
                <span>
                  {state.bytesPerSecond > 0 ? `${formatBytes(state.bytesPerSecond)}/s` : ''}
                </span>
              </div>
            </div>
          )}

          {state.phase === 'completed' && (
            <div className="banner banner-success" style={{ marginBottom: 10 }}>
              <div>
                <strong>下载完成并已打开安装包</strong>
                <div style={{ marginTop: 2 }}>
                  已保存至「下载/{state.savedFilename ?? state.filename}
                  」。完成安装后可点击下方刷新检测状态。
                </div>
              </div>
            </div>
          )}

          {state.phase === 'error' && state.errorMessage && (
            <div className="banner banner-danger" style={{ marginBottom: 10 }}>
              <div>
                <strong>下载未能完成</strong>
                <div style={{ marginTop: 2 }}>{state.errorMessage}</div>
              </div>
            </div>
          )}

          <div
            className="modal-footer"
            style={{ justifyContent: 'space-between', alignItems: 'center' }}
          >
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onOpenOfficialPage(agentId)}
            >
              官网下载页
            </button>
            <div style={{ display: 'flex', gap: 8 }}>
              {isBusy ? (
                <button type="button" className="btn" onClick={() => onCancelInstall(agentId)}>
                  取消下载
                </button>
              ) : (
                <button type="button" className="btn" onClick={onClose}>
                  关闭
                </button>
              )}

              {state.phase === 'completed' ? (
                <>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => onOpenInstallerFile(agentId)}
                  >
                    打开安装包
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      onRefreshInstallation();
                      onClose();
                    }}
                  >
                    刷新状态
                  </button>
                  {onProceedToSetup && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid="agent-install-next-setup-btn"
                      onClick={() => {
                        onRefreshInstallation();
                        onProceedToSetup(agentId);
                      }}
                    >
                      已安装，去一键配置
                    </button>
                  )}
                </>
              ) : !isBusy ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={state.phase === 'resolving'}
                  data-testid="confirm-agent-install-btn"
                  onClick={() => onStartInstall(agentId)}
                >
                  {state.supportsDirectDownload ? '立即安装' : '前往官网下载'}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
