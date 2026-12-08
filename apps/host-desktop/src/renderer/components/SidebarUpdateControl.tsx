import { useEffect, useRef, useState } from 'react';
import type { DesktopUpdateStateDto } from '../../shared/ipc-contract.js';

interface Props {
  updateState: DesktopUpdateStateDto | null;
  focusUpdateRequest?: number;
  onCheckUpdates: () => void;
  onDownloadUpdate: () => void;
  onCancelUpdate: () => void;
  onInstallUpdate: () => void;
  onOpenManualUrl: (url: string) => void;
}

function friendlyErrorSummary(state: DesktopUpdateStateDto): string {
  switch (state.errorCode) {
    case 'FEED_NOT_CONFIGURED':
      return '当前为本地预览版';
    case 'MACOS_APP_TRANSLOCATED':
    case 'MACOS_READ_ONLY_VOLUME':
    case 'MACOS_DIR_NOT_WRITABLE':
    case 'MANUAL_INSTALL_REQUIRED':
      return '当前位置需手动安装';
    case 'INSUFFICIENT_DISK_SPACE':
    case 'INSUFFICIENT_TARGET_DISK_SPACE':
      return '磁盘空间不足';
    case 'SWAP_IN_PROGRESS':
      return '上次更新待恢复';
    default:
      return state.errorKind === 'transient' ? '网络异常，请重试' : '更新检查失败';
  }
}

export function SidebarUpdateControl({
  updateState,
  focusUpdateRequest = 0,
  onCheckUpdates,
  onDownloadUpdate,
  onCancelUpdate,
  onInstallUpdate,
  onOpenManualUrl,
}: Props) {
  const readyRef = useRef<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (focusUpdateRequest > 0 && readyRef.current) {
      readyRef.current.scrollIntoView({ behavior: 'auto', block: 'nearest' });
      readyRef.current.focus({ preventScroll: true });
      setFocused(true);
      const timer = setTimeout(() => setFocused(false), 2500);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [focusUpdateRequest]);

  const version = updateState?.currentVersion ?? '0.1.0';
  const status = updateState?.status ?? 'idle';
  const manualUrl =
    updateState?.available?.releasePageUrl ??
    updateState?.releasePageUrl ??
    updateState?.manualFallbackUrl;

  if (status === 'downloaded' && updateState?.available && updateState.installReady) {
    return (
      <div
        ref={readyRef}
        tabIndex={-1}
        data-focus-target="update-ready-heading"
        data-update-panel="downloaded"
        className={`sidebar-update-card sidebar-update-ready ${focused ? 'is-focused' : ''}`}
      >
        <div className="sidebar-update-title">
          <span className="dot dot-success" />
          <span>v{updateState.available.version} 已就绪</span>
        </div>
        <button
          type="button"
          className="btn btn-sm btn-success sidebar-update-full-btn"
          data-action="install-update"
          onClick={onInstallUpdate}
        >
          重启并更新
        </button>
        <div className="sidebar-update-hint">后台 Host 服务保持运行</div>
      </div>
    );
  }

  if (status === 'downloading' || status === 'canceling') {
    const pct = Math.max(0, Math.min(100, Math.round(updateState?.progress?.percent ?? 0)));
    return (
      <div className="sidebar-update-card" data-update-panel="downloading">
        <div className="sidebar-update-row">
          <span className="sidebar-update-title-sm">
            {status === 'canceling'
              ? '正在取消…'
              : `下载 v${updateState?.available?.version ?? ''} · ${pct}%`}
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
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="update-progress-fill" style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  }

  if (status === 'verifying' || status === 'installing') {
    return (
      <div className="sidebar-update-card" data-update-panel="downloading">
        <div className="sidebar-update-title-sm">
          {status === 'installing' ? '正在重启更新…' : '正在准备更新…'}
        </div>
      </div>
    );
  }

  if (
    (status === 'available' || (status === 'downloaded' && !updateState?.installReady)) &&
    updateState?.available
  ) {
    const canInApp = updateState.available.deliveryMode === 'in_app';
    return (
      <div className="sidebar-update-card sidebar-update-available" data-update-panel="available">
        <div className="sidebar-update-title">
          <span className="dot" style={{ background: 'var(--accent)' }} />
          <span>有新版本 v{updateState.available.version}</span>
        </div>
        {canInApp ? (
          <button
            type="button"
            className="btn btn-sm btn-primary sidebar-update-full-btn"
            data-action="download-update"
            onClick={onDownloadUpdate}
          >
            更新
          </button>
        ) : manualUrl ? (
          <button
            type="button"
            className="btn btn-sm btn-primary sidebar-update-full-btn"
            data-action="error-manual-fallback"
            onClick={() => onOpenManualUrl(manualUrl)}
          >
            前往下载
          </button>
        ) : null}
      </div>
    );
  }

  if (status === 'error' && updateState) {
    return (
      <div className="sidebar-update-card sidebar-update-error" data-update-panel="error">
        <div className="sidebar-update-title-sm">{friendlyErrorSummary(updateState)}</div>
        <div className="sidebar-update-actions">
          {updateState.errorCode !== 'FEED_NOT_CONFIGURED' && (
            <button
              type="button"
              className="btn btn-sm"
              data-action="check-updates"
              onClick={onCheckUpdates}
            >
              重试
            </button>
          )}
          {manualUrl && (
            <button
              type="button"
              className="btn btn-sm"
              data-action="error-manual-fallback"
              onClick={() => onOpenManualUrl(manualUrl)}
            >
              手动下载
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="sidebar-update-minimal">
      <span className="sidebar-version-text">
        v{version}
        {status === 'up_to_date' ? ' · 最新' : ''}
      </span>
      <button
        type="button"
        className="sidebar-link-btn"
        data-action="check-updates"
        disabled={status === 'checking'}
        onClick={onCheckUpdates}
      >
        {status === 'checking' ? '检查中…' : '检查更新'}
      </button>
    </div>
  );
}
