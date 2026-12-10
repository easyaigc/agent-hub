import { useEffect, useRef, useState } from 'react';
import type { DesktopUpdateStateDto } from '../../shared/ipc-contract.js';

interface Props {
  updateState: DesktopUpdateStateDto | null;
  focusUpdateRequest?: number;
  onInstallUpdate: () => void;
  onOpenManualUrl: (url: string) => void;
}

export function SidebarUpdateControl({
  updateState,
  focusUpdateRequest = 0,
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

  if (status === 'installing') {
    return (
      <div role="status" className="sidebar-version-text">
        正在重启更新…
      </div>
    );
  }

  if (updateState?.available?.deliveryMode === 'manual_only' && manualUrl) {
    return (
      <button type="button" className="sidebar-link-btn" onClick={() => onOpenManualUrl(manualUrl)}>
        查看 v{updateState.available.version}
      </button>
    );
  }

  return <span className="sidebar-version-text">v{version}</span>;
}
