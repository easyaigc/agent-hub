import { Component, type ErrorInfo, type ReactNode } from 'react';
import type { DesktopUpdateStateDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  errorMessage: string;
  updateState: DesktopUpdateStateDto | null;
  busyAction: 'check' | 'download' | 'install' | null;
  actionError: string | null;
}

/**
 * Top-level React ErrorBoundary with embedded rescue update controls:
 * If the main UI ever crashes during startup or runtime, keeps an independent recovery surface
 * alive so the user can check, download, and install a fixed release directly.
 */
export class UpdateRescueBoundary extends Component<Props, State> {
  private unsubscribeUpdate: (() => void) | null = null;

  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      errorMessage: '',
      updateState: null,
      busyAction: null,
      actionError: null,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return {
      hasError: true,
      errorMessage: formatUserVisibleError(error, '界面渲染发生未预期异常'),
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    this.startRescueUpdateProbe();
  }

  override componentWillUnmount(): void {
    this.unsubscribeUpdate?.();
    this.unsubscribeUpdate = null;
  }

  private startRescueUpdateProbe(): void {
    const api = typeof window !== 'undefined' ? window.hostDesktop : undefined;
    if (!api) return;
    if (!this.unsubscribeUpdate) {
      this.unsubscribeUpdate = api.onUpdateStateChanged((nextState) => {
        this.setState({ updateState: nextState });
      });
    }
    this.setState({ busyAction: 'check', actionError: null });
    void api
      .getUpdateState()
      .then((snapshot) => {
        this.setState({ updateState: snapshot });
        if (snapshot.status === 'downloaded' && snapshot.installReady) {
          return snapshot;
        }
        return api.checkForUpdates();
      })
      .then((checked) => {
        this.setState({ updateState: checked, busyAction: null });
      })
      .catch((err) => {
        this.setState({
          busyAction: null,
          actionError: formatUserVisibleError(err, '自动检查修复版本失败'),
        });
      });
  }

  private handleRecheck = async (): Promise<void> => {
    const api = window.hostDesktop;
    if (!api || this.state.busyAction) return;
    this.setState({ busyAction: 'check', actionError: null });
    try {
      const next = await api.checkForUpdates();
      this.setState({ updateState: next, busyAction: null });
    } catch (err) {
      this.setState({
        busyAction: null,
        actionError: formatUserVisibleError(err, '检查更新失败'),
      });
    }
  };

  private handleDownloadAndInstall = async (): Promise<void> => {
    const api = window.hostDesktop;
    if (!api || this.state.busyAction) return;
    this.setState({ actionError: null });
    try {
      let current = this.state.updateState;
      if (!(current?.status === 'downloaded' && current.installReady)) {
        this.setState({ busyAction: 'download' });
        current = await api.downloadUpdate();
        this.setState({ updateState: current });
      }
      if (current?.status === 'downloaded' && current.installReady) {
        this.setState({ busyAction: 'install' });
        const res = await api.installDownloadedUpdate();
        this.setState({ updateState: res.state, busyAction: null });
        if (!res.accepted) {
          this.setState({
            actionError: res.state.errorMessage ?? '无法启动自动更新，请前往发布页手动安装',
          });
        }
        return;
      }
      this.setState({
        busyAction: null,
        actionError: current?.errorMessage ?? '下载更新未完成，请重试或前往发布页手动安装',
      });
    } catch (err) {
      this.setState({
        busyAction: null,
        actionError: formatUserVisibleError(err, '更新安装失败'),
      });
    }
  };

  private handleOpenReleasePage = async (): Promise<void> => {
    const api = window.hostDesktop;
    const u = this.state.updateState;
    const url = u?.available?.releasePageUrl ?? u?.releasePageUrl ?? u?.manualFallbackUrl;
    if (!api || !url) return;
    try {
      await api.openTrustedReleaseUrl(url);
    } catch (err) {
      this.setState({
        actionError: formatUserVisibleError(err, '无法打开受信发布页'),
      });
    }
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { errorMessage, updateState, busyAction, actionError } = this.state;
    const available = updateState?.available;
    const readyToInstall = Boolean(
      updateState?.status === 'downloaded' && updateState.installReady && available,
    );
    const canDownload = Boolean(
      updateState?.status === 'available' && available?.deliveryMode === 'in_app',
    );
    const isDownloading = updateState?.status === 'downloading';
    const percent = Math.max(0, Math.min(100, Math.round(updateState?.progress?.percent ?? 0)));
    const manualUrl =
      available?.releasePageUrl ?? updateState?.releasePageUrl ?? updateState?.manualFallbackUrl;

    return (
      <div className="rescue-screen" data-testid="renderer-update-rescue-boundary" role="alert">
        <div className="rescue-card">
          <h1 className="rescue-title">桌面管理器界面遇到异常</h1>
          <p className="rescue-desc">
            独立运行的本机 Host
            后台服务与设备授权不受影响。可通过检查并更新至最新修复版本来恢复应用。
          </p>
          <div className="rescue-error-box">{errorMessage}</div>

          <div className="rescue-update-panel">
            <div className="rescue-update-heading">
              <strong>救援更新</strong>
              {updateState?.currentVersion && (
                <span className="rescue-version-tag">当前 v{updateState.currentVersion}</span>
              )}
            </div>

            {busyAction === 'check' || updateState?.status === 'checking' ? (
              <p className="rescue-status-text">正在检查是否有可用的修复版本…</p>
            ) : isDownloading ? (
              <div>
                <p className="rescue-status-text">
                  正在下载 v{available?.version ?? ''}（{percent}%）…
                </p>
                <div className="update-progress-track">
                  <div className="update-progress-fill" style={{ width: `${percent}%` }} />
                </div>
              </div>
            ) : readyToInstall && available ? (
              <p className="rescue-status-text">
                已检测到并校验通过新版本 <strong>v{available.version}</strong>，可直接重启更新修复。
              </p>
            ) : canDownload && available ? (
              <p className="rescue-status-text">
                发现新版本 <strong>v{available.version}</strong>，点击下方按钮立即下载并更新。
              </p>
            ) : available?.deliveryMode === 'manual_only' ? (
              <p className="rescue-status-text">
                发现新版本 <strong>v{available.version}</strong>，当前环境请前往受信发布页手动安装。
              </p>
            ) : (
              <p className="rescue-status-text">
                {updateState?.errorMessage ?? '暂未检测到更新版本，可重新检查或重新加载界面。'}
              </p>
            )}

            {actionError && <p className="rescue-action-error">{actionError}</p>}

            <div className="rescue-actions">
              {(readyToInstall || canDownload) && available && (
                <button
                  type="button"
                  className="btn btn-primary"
                  data-testid="rescue-update-install"
                  disabled={busyAction !== null || isDownloading}
                  onClick={() => void this.handleDownloadAndInstall()}
                >
                  {busyAction === 'install'
                    ? '正在重启更新…'
                    : busyAction === 'download' || isDownloading
                      ? `正在下载… ${percent}%`
                      : readyToInstall
                        ? `立即重启并更新至 v${available.version}`
                        : `下载并更新至 v${available.version}`}
                </button>
              )}
              <button
                type="button"
                className="btn"
                data-testid="rescue-recheck-update"
                disabled={busyAction !== null || isDownloading}
                onClick={() => void this.handleRecheck()}
              >
                {busyAction === 'check' ? '检查中…' : '重新检查更新'}
              </button>
              {manualUrl && (
                <button
                  type="button"
                  className="btn"
                  data-testid="rescue-open-release"
                  onClick={() => void this.handleOpenReleasePage()}
                >
                  前往受信发布页
                </button>
              )}
              <button
                type="button"
                className="btn"
                data-testid="rescue-reload-ui"
                onClick={() => window.location.reload()}
              >
                重新加载界面
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}
