import { useState } from 'react';
import type { DesktopUpdateStateDto } from '../../shared/ipc-contract.js';

interface Props {
  updateState: DesktopUpdateStateDto | null;
  dismissedVersion: string | null;
  installPending: boolean;
  hasActiveReconciledNotice: boolean;
  onDownloadAndInstall: () => Promise<void>;
  onInstallUpdate: () => Promise<void>;
  onCancelUpdate: () => Promise<void>;
  onOpenManualUrl: (url: string) => Promise<void>;
  onDismissVersion: (version: string) => void;
}

/**
 * Early startup update prompt inspired by EasyWork's startup rescue update mode:
 * Surfaces available/ready updates immediately at the top of the app (even during initial loading
 * or when local Host setup has issues) so users can update to a fixed version before hitting later failures.
 */
export function EarlyStartupUpdatePrompt({
  updateState,
  dismissedVersion,
  installPending,
  hasActiveReconciledNotice,
  onDownloadAndInstall,
  onInstallUpdate,
  onCancelUpdate,
  onOpenManualUrl,
  onDismissVersion,
}: Props) {
  const [downloadAndInstallPending, setDownloadAndInstallPending] = useState(false);

  if (!updateState || hasActiveReconciledNotice) return null;

  const { status, available, installReady, progress } = updateState;
  if (!available) return null;
  if (dismissedVersion === available.version && status !== 'installing') return null;

  const isReadyToInstall = status === 'downloaded' && installReady;
  const isAvailableInApp = status === 'available' && available.deliveryMode === 'in_app';
  const isManualOnly =
    (status === 'available' || status === 'downloaded') && available.deliveryMode === 'manual_only';
  const isDownloading = status === 'downloading' || status === 'canceling';
  const isVerifying = status === 'verifying';
  const isInstalling = status === 'installing';

  if (
    !isReadyToInstall &&
    !isAvailableInApp &&
    !isManualOnly &&
    !isDownloading &&
    !isVerifying &&
    !isInstalling
  ) {
    return null;
  }

  const percent = Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0)));
  const manualUrl =
    available.releasePageUrl ?? updateState.releasePageUrl ?? updateState.manualFallbackUrl;
  const busy = installPending || downloadAndInstallPending || isInstalling;

  const handleOneClickDownloadAndInstall = async () => {
    if (busy) return;
    setDownloadAndInstallPending(true);
    try {
      await onDownloadAndInstall();
    } finally {
      setDownloadAndInstallPending(false);
    }
  };

  return (
    <section
      className="early-update-bar"
      data-testid="early-startup-update-prompt"
      role="status"
      aria-live="polite"
    >
      <div className="early-update-copy">
        <div className="early-update-title">
          {isInstalling
            ? `正在重启并更新至 v${available.version}…`
            : isReadyToInstall
              ? `新版本 v${available.version} 已就绪，可立即重启更新`
              : isVerifying
                ? `正在校验新版本 v${available.version} 签名与完整性…`
                : isDownloading
                  ? status === 'canceling'
                    ? `正在取消 v${available.version} 下载…`
                    : `正在后台下载新版本 v${available.version}（${percent}%）`
                  : isManualOnly
                    ? `发现新版本 v${available.version}（当前环境需手动安装）`
                    : `发现新版本 v${available.version}（当前 v${updateState.currentVersion}）`}
        </div>
        <div className="early-update-subtitle">
          {isManualOnly
            ? '前往受信发布页下载最新安装包覆盖安装，独立 Host 后台服务与已配对授权不受影响。'
            : '建议尽早升级以获取最新修复；更新仅替换桌面管理器窗口，独立 Host 后台服务保持运行。'}
        </div>
        {isDownloading && (
          <div
            className="update-progress-track early-update-progress"
            role="progressbar"
            aria-label="新版本下载进度"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="update-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        )}
      </div>

      <div className="early-update-actions">
        {isReadyToInstall && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            data-early-action="install-update"
            disabled={busy}
            onClick={() => void onInstallUpdate()}
          >
            {busy ? '正在准备更新…' : `立即重启更新至 v${available.version}`}
          </button>
        )}
        {isAvailableInApp && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            data-early-action="download-and-install"
            disabled={busy}
            onClick={() => void handleOneClickDownloadAndInstall()}
          >
            {downloadAndInstallPending ? '正在下载…' : `立即下载并更新 v${available.version}`}
          </button>
        )}
        {isManualOnly && manualUrl && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            data-early-action="open-release"
            onClick={() => void onOpenManualUrl(manualUrl)}
          >
            前往受信发布页
          </button>
        )}
        {status === 'downloading' && (
          <button
            type="button"
            className="btn btn-sm"
            data-early-action="cancel-download"
            onClick={() => void onCancelUpdate()}
          >
            取消下载
          </button>
        )}
        {!isInstalling && (
          <button
            type="button"
            className="btn btn-sm"
            data-early-action="dismiss-early-update"
            onClick={() => onDismissVersion(available.version)}
          >
            稍后提醒
          </button>
        )}
      </div>
    </section>
  );
}
