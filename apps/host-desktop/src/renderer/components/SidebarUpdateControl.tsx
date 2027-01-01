import { useEffect, useRef } from 'react';
import type { DesktopUpdateStateDto } from '../../shared/ipc-contract.js';

interface Props {
  updateState: DesktopUpdateStateDto | null;
  focusUpdateRequest: number;
  showDownloadProgress: boolean;
  installPending: boolean;
  onCancelUpdate: () => void;
  onInstallUpdate: () => void;
  onOpenManualUrl: (url: string) => void;
}

export function SidebarUpdateControl({
  updateState,
  focusUpdateRequest,
  showDownloadProgress,
  installPending,
  onCancelUpdate,
  onInstallUpdate,
  onOpenManualUrl,
}: Props) {
  const installButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (focusUpdateRequest > 0) installButton.current?.focus();
  }, [focusUpdateRequest]);

  const version = updateState?.currentVersion ?? '读取中…';
  const status = updateState?.status;
  const available = updateState?.available;
  const ready = status === 'downloaded' && updateState?.installReady ? available : undefined;
  const showProgress = showDownloadProgress && (status === 'downloading' || status === 'canceling');
  const percent = Math.max(0, Math.min(100, Math.round(updateState?.progress?.percent ?? 0)));
  const manualUrl =
    available?.releasePageUrl ?? updateState?.releasePageUrl ?? updateState?.manualFallbackUrl;

  return (
    <div className="sidebar-update">
      <span className="sidebar-version-text">版本：{version}</span>
      <div aria-live="polite">
        {ready && (
          <button
            ref={installButton}
            type="button"
            className="btn btn-sm btn-primary sidebar-update-install"
            data-update-panel="downloaded"
            data-action="install-update"
            disabled={installPending}
            onClick={onInstallUpdate}
          >
            {installPending ? '正在准备更新…' : `重启并更新至 v${ready.version}`}
          </button>
        )}
        {status === 'installing' && (
          <div className="sidebar-update-status">正在交接更新，退出后安装…</div>
        )}
        {showDownloadProgress && status === 'verifying' && (
          <div className="sidebar-update-status">正在校验更新…</div>
        )}
        {available?.deliveryMode === 'manual_only' && manualUrl && (
          <button
            type="button"
            className="sidebar-link-btn sidebar-update-manual"
            onClick={() => onOpenManualUrl(manualUrl)}
          >
            查看 v{available.version}
          </button>
        )}
      </div>
      {showProgress && (
        <div className="sidebar-update-card" data-update-panel="downloading">
          <div className="sidebar-update-row">
            <span className="sidebar-update-title-sm">
              {status === 'canceling'
                ? '正在取消…'
                : `下载${available ? ` v${available.version}` : ''} · ${percent}%`}
            </span>
            {status === 'downloading' && (
              <button
                type="button"
                className="sidebar-link-btn"
                data-action="cancel-update"
                onClick={onCancelUpdate}
              >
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
    </div>
  );
}
