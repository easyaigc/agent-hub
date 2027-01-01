import { useEffect, useRef } from 'react';
import type { DesktopUpdateStateDto } from '../../shared/ipc-contract.js';
import { SidebarIcon } from './SidebarIcon.js';

export interface SidebarUpdateProps {
  updateState: DesktopUpdateStateDto | null;
  focusUpdateRequest: number;
  installPending: boolean;
  recoveryPending: boolean;
  onShowUpdate: () => void;
  onCheckUpdate: () => void;
  onDownloadUpdate: () => void;
  onCancelUpdate: () => void;
  onInstallUpdate: () => void;
  onOpenManualUrl: (url: string) => void;
}

export function SidebarUpdateControl({
  updateState,
  focusUpdateRequest,
  installPending,
  recoveryPending,
  onShowVersion,
  onShowUpdate,
  onCheckUpdate,
  onDownloadUpdate,
  onCancelUpdate,
  onInstallUpdate,
  onOpenManualUrl,
}: SidebarUpdateProps & { onShowVersion: () => void }) {
  const installButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (focusUpdateRequest > 0) installButton.current?.focus();
  }, [focusUpdateRequest]);

  const status = updateState?.status ?? 'idle';
  const available = updateState?.available;
  const ready = status === 'downloaded' && updateState?.installReady && available;
  const downloading = status === 'downloading' || status === 'canceling';
  const percent = Math.max(0, Math.min(100, Math.round(updateState?.progress?.percent ?? 0)));
  const manualUrl =
    available?.releasePageUrl ?? updateState?.releasePageUrl ?? updateState?.manualFallbackUrl;
  const canDownload = status === 'available' && available?.deliveryMode === 'in_app';
  const manual =
    !ready &&
    (status === 'available' || status === 'downloaded') &&
    available &&
    available.deliveryMode !== 'in_app' &&
    manualUrl;
  const checkLabel =
    status === 'up_to_date' ? '已是最新' : status === 'error' ? '重新检查' : '检查更新';

  return (
    <>
      <div
        className="sidebar-version-row"
        data-update-panel={status === 'canceling' ? 'downloading' : status}
      >
        <button
          type="button"
          className="sidebar-version"
          onClick={
            available && (downloading || status === 'verifying' || canDownload || manual || ready)
              ? onShowUpdate
              : onShowVersion
          }
          title="桌面管理器版本与更新"
        >
          <SidebarIcon name="tag" />
          {updateState ? 'v' + updateState.currentVersion : '读取中…'}
        </button>
        {status === 'checking' ? (
          <span role="status">检查中…</span>
        ) : status === 'verifying' ? (
          <span role="status">校验中…</span>
        ) : canDownload ? (
          <button
            type="button"
            className="sidebar-update-link"
            data-action="download-update"
            onClick={onDownloadUpdate}
          >
            下载 v{available.version}
          </button>
        ) : manual ? (
          <button
            type="button"
            className="sidebar-update-link"
            onClick={() => onOpenManualUrl(manual)}
          >
            查看 v{available.version}
          </button>
        ) : (
          !ready &&
          !downloading &&
          status !== 'installing' && (
            <button
              type="button"
              data-action="check-updates"
              disabled={recoveryPending}
              title={updateState?.errorMessage ?? updateState?.installBlockedReason ?? '检查更新'}
              onClick={onCheckUpdate}
            >
              {checkLabel}
            </button>
          )
        )}
      </div>
      {status === 'error' && manualUrl && (
        <button
          type="button"
          className="sidebar-update-link"
          data-action="error-manual-fallback"
          onClick={() => onOpenManualUrl(manualUrl)}
        >
          前往发布页
        </button>
      )}
      {ready && (
        <button
          ref={installButton}
          type="button"
          className="sidebar-update-install"
          data-action="install-update"
          disabled={installPending}
          onClick={onInstallUpdate}
        >
          {installPending ? '正在准备更新…' : `重启并更新至 v${ready.version}`}
        </button>
      )}
      {status === 'installing' && (
        <div className="sidebar-update-note" role="status">
          正在交接更新，退出后安装…
        </div>
      )}
      {downloading && (
        <div className="sidebar-download">
          <div className="sidebar-download-row">
            <button type="button" onClick={onShowUpdate} title="查看下载进度">
              {status === 'canceling' ? '正在取消…' : `下载中 · ${percent}%`}
            </button>
            {status === 'downloading' && (
              <button type="button" data-action="cancel-update" onClick={onCancelUpdate}>
                取消
              </button>
            )}
          </div>
          <div
            className="update-progress-track"
            role="progressbar"
            aria-label="更新下载进度"
            aria-valuenow={percent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="update-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        </div>
      )}
    </>
  );
}
