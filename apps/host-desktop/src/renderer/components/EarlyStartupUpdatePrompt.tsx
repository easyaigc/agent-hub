import { useRef, useState } from 'react';
import { NoticeDialog } from './NoticeDialog.js';
import type { DesktopUpdateStateDto } from '../../shared/ipc-contract.js';

interface Props {
  updateState: DesktopUpdateStateDto | null;
  dismissedVersion: string | null;
  installPending: boolean;
  hasActiveReconciledNotice: boolean;
  onDownload: () => Promise<DesktopUpdateStateDto | undefined>;
  onInstallUpdate: () => Promise<void>;
  onCancelUpdate: () => Promise<void>;
  onOpenManualUrl: (url: string) => Promise<void>;
  onDismissVersion: (version: string) => void;
}

export function EarlyStartupUpdatePrompt({
  updateState,
  dismissedVersion,
  installPending,
  hasActiveReconciledNotice,
  onDownload,
  onInstallUpdate,
  onCancelUpdate,
  onOpenManualUrl,
  onDismissVersion,
}: Props) {
  const autoInstall = useRef(false);
  const [pending, setPending] = useState(false);

  if (!updateState || hasActiveReconciledNotice) return null;

  const { status, available, installReady, progress } = updateState;
  if (!available) return null;
  if (dismissedVersion === available.version && status !== 'installing') return null;

  const isReadyToInstall = status === 'downloaded' && installReady;
  const isAvailableInApp = status === 'available' && available.deliveryMode === 'in_app';
  const isManualOnly =
    (status === 'available' || status === 'downloaded') && available.deliveryMode !== 'in_app';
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
  const dismiss = () => {
    autoInstall.current = false;
    setPending(false);
    onDismissVersion(available.version);
  };

  const downloadAndInstall = async () => {
    if (pending || installPending) return;
    autoInstall.current = true;
    setPending(true);
    try {
      const result = await onDownload();
      if (
        autoInstall.current &&
        result?.available?.version === available.version &&
        result.status === 'downloaded' &&
        result.installReady
      )
        await onInstallUpdate();
    } finally {
      autoInstall.current = false;
      setPending(false);
    }
  };
  const title = isInstalling
    ? '正在重启管理器'
    : isReadyToInstall
      ? '更新已就绪'
      : isVerifying
        ? '正在校验更新包'
        : status === 'canceling'
          ? '正在取消下载'
          : isDownloading
            ? '正在下载更新'
            : '发现新版本';

  return (
    <NoticeDialog
      testId="early-startup-update-prompt"
      title={title}
      badge={'v' + available.version}
      onDismiss={dismiss}
      closable={!isInstalling}
      actions={
        <>
          {status === 'downloading' && (
            <button
              type="button"
              className="btn"
              data-early-action="cancel-download"
              onClick={() => {
                autoInstall.current = false;
                void onCancelUpdate();
              }}
            >
              取消下载
            </button>
          )}
          {!isInstalling && (
            <button
              type="button"
              className={isDownloading || isVerifying ? 'btn btn-primary' : 'btn'}
              data-early-action="dismiss-early-update"
              onClick={dismiss}
            >
              {status === 'downloading'
                ? '在后台下载'
                : isVerifying
                  ? '稍后重启'
                  : status === 'canceling'
                    ? '关闭'
                    : '稍后提醒'}
            </button>
          )}
          {isReadyToInstall && (
            <button
              type="button"
              className="btn btn-primary"
              data-early-action="install-update"
              disabled={pending || installPending}
              onClick={() => void onInstallUpdate()}
            >
              重启并更新
            </button>
          )}
          {isAvailableInApp && (
            <button
              type="button"
              className="btn btn-primary"
              data-early-action="download-and-install"
              disabled={pending || installPending}
              onClick={() => void downloadAndInstall()}
            >
              {pending ? '正在准备…' : '下载并更新'}
            </button>
          )}
          {isManualOnly && manualUrl && (
            <button
              type="button"
              className="btn btn-primary"
              data-early-action="open-release"
              onClick={() => void onOpenManualUrl(manualUrl)}
            >
              前往发布页
            </button>
          )}
        </>
      }
    >
      <div aria-live="polite">
        {isInstalling
          ? '管理器退出后将开始安装，请稍候。'
          : isReadyToInstall
            ? '更新包已通过校验，重启管理器后生效。'
            : status === 'canceling'
              ? '正在停止下载，请稍候。'
              : isDownloading || isVerifying
                ? pending
                  ? '校验通过后将自动重启管理器。转到后台可稍后重启。'
                  : isVerifying
                    ? '正在核对签名与完整性，完成后可重启管理器。'
                    : '下载完成后会自动校验，你可以稍后重启管理器。'
                : isManualOnly
                  ? '请从受信发布页下载安装包，手动完成更新。'
                  : '当前版本 v' + updateState.currentVersion + ' · 校验通过后自动重启管理器。'}
      </div>
      {isDownloading && (
        <div className="notice-meter">
          <div
            className="update-progress-track"
            role="progressbar"
            aria-label="新版本下载进度"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="update-progress-fill" style={{ width: percent + '%' }} />
          </div>
          <span>{percent}%</span>
        </div>
      )}
      {(isReadyToInstall || isAvailableInApp) && available.releaseNotes && (
        <details>
          <summary>查看更新说明</summary>
          <div className="notice-notes">{available.releaseNotes}</div>
        </details>
      )}
    </NoticeDialog>
  );
}
