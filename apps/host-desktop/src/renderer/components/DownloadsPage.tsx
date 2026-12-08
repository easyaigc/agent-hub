import { useEffect, useRef, useState } from 'react';
import type { DesktopUpdateStateDto, DownloadsSnapshotDto } from '../../shared/ipc-contract.js';
import { formatUserVisibleError } from '../../shared/redaction.js';
import { FingerprintGroups } from './HostDetailDrawer.js';

interface Props {
  downloads: DownloadsSnapshotDto | null;
  updateState: DesktopUpdateStateDto | null;
  focusUpdateRequest?: number;
  onOpenReleaseUrl: (url: string) => void;
  onCheckUpdates: () => void;
  onDownloadUpdate: () => void;
  onCancelUpdate: () => void;
  onInstallUpdate: () => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${Math.max(0, Math.round(bytes))} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function formatSpeed(bytesPerSecond: number): string {
  if (bytesPerSecond <= 0) return '';
  if (bytesPerSecond < 1024 * 1024) {
    return `${Math.round(bytesPerSecond / 1024)} KB/s`;
  }
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

function updateStatusPill(state: DesktopUpdateStateDto): { label: string; className: string } {
  switch (state.status) {
    case 'checking':
      return { label: '正在检查更新…', className: 'pill-neutral' };
    case 'up_to_date':
      return { label: '已是最新版本', className: 'pill-success' };
    case 'available':
      if (state.available?.deliveryMode === 'unsupported_platform') {
        return {
          label: `新版本 v${state.available.version}（暂无当前平台包）`,
          className: 'pill-neutral',
        };
      }
      if (state.available?.deliveryMode === 'manual_only') {
        return {
          label: `新版本 v${state.available.version}（需手动安装）`,
          className: 'pill-warn',
        };
      }
      return {
        label: `发现新版本 v${state.available?.version ?? ''}`,
        className: 'pill-warn',
      };
    case 'downloading':
      return {
        label: `下载中 ${Math.round(state.progress?.percent ?? 0)}%`,
        className: 'pill-neutral',
      };
    case 'canceling':
      return { label: '正在取消并清理…', className: 'pill-neutral' };
    case 'verifying':
      return { label: '正在校验摘要与签名…', className: 'pill-neutral' };
    case 'downloaded':
      return state.installReady
        ? { label: '校验通过，待重启安装', className: 'pill-success' }
        : { label: '已下载，需手动安装', className: 'pill-warn' };
    case 'installing':
      return { label: '正在启动安装…', className: 'pill-neutral' };
    case 'error':
      return { label: '更新异常', className: 'pill-danger' };
    default:
      return { label: state.feedConfigured ? '待检查' : '未配置信任锚', className: 'pill-neutral' };
  }
}

export function DownloadsPage({
  downloads,
  updateState,
  focusUpdateRequest = 0,
  onOpenReleaseUrl,
  onCheckUpdates,
  onDownloadUpdate,
  onCancelUpdate,
  onInstallUpdate,
}: Props) {
  const [copyFeedback, setCopyFeedback] = useState<{ id: string; ok: boolean } | null>(null);
  const [readyHeadingFocused, setReadyHeadingFocused] = useState(false);
  const readyHeadingRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focusUpdateRequest > 0 && readyHeadingRef.current) {
      readyHeadingRef.current.scrollIntoView({ behavior: 'auto', block: 'center' });
      readyHeadingRef.current.focus({ preventScroll: true });
      setReadyHeadingFocused(true);
    }
  }, [focusUpdateRequest]);

  if (!downloads) {
    return <div className="empty-state">正在核验发布清单与资产签名...</div>;
  }

  const copySha = async (assetId: string, sha256: string) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(sha256);
      setCopyFeedback({ id: assetId, ok: true });
    } catch {
      setCopyFeedback({ id: assetId, ok: false });
    }
    setTimeout(() => {
      setCopyFeedback((prev) => (prev?.id === assetId ? null : prev));
    }, 1800);
  };

  const checkDisabled =
    !updateState ||
    updateState.status === 'checking' ||
    updateState.status === 'downloading' ||
    updateState.status === 'canceling' ||
    updateState.status === 'verifying' ||
    updateState.status === 'installing';

  const statusPill = updateState ? updateStatusPill(updateState) : null;
  const percent = Math.min(100, Math.max(0, Math.round(updateState?.progress?.percent ?? 0)));

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">下载与更新</h1>
          <p className="page-subtitle">
            通过 Ed25519
            信任锚公钥核验签名发布清单；支持应用内检查、下载与完整性/包体校验，并由用户手动确认重启安装，不静默强制重启。
          </p>
        </div>
        <span className={`pill ${downloads.manifestVerified ? 'pill-success' : 'pill-warn'}`}>
          {downloads.manifestVerified
            ? `清单验签通过 · #${downloads.manifestSequence}`
            : downloads.manifestTag}
        </span>
      </div>

      {/* Desktop Manager Auto-Update Card */}
      {updateState && (
        <div className="card" data-section="auto-update" aria-live="polite">
          <div className="card-header">
            <div>
              <h2 className="card-title">桌面管理器自动更新</h2>
              <div className="card-subtitle">
                当前版本 <span className="mono">v{updateState.currentVersion}</span>（
                {updateState.channel}）
                {updateState.checkedAt
                  ? ` · 上次检查 ${new Date(updateState.checkedAt).toLocaleTimeString()}`
                  : ''}
              </div>
            </div>
            <div className="header-actions">
              {statusPill && (
                <span className={`pill ${statusPill.className}`}>{statusPill.label}</span>
              )}
              {updateState.status !== 'error' && (
                <button
                  type="button"
                  data-action="check-updates"
                  className={`btn btn-sm ${
                    updateState.reconciledNotice &&
                    updateState.reconciledNotice.outcome !== 'succeeded' &&
                    !downloads.manifestVerified
                      ? 'btn-primary'
                      : ''
                  }`}
                  disabled={checkDisabled}
                  onClick={onCheckUpdates}
                >
                  {updateState.status === 'checking' ? '检查中…' : '检查更新'}
                </button>
              )}
            </div>
          </div>

          {updateState.reconciledNotice && (
            <div
              className={`banner ${
                updateState.reconciledNotice.outcome === 'succeeded'
                  ? 'banner-success'
                  : 'banner-warn'
              }`}
              data-banner="reconciled-notice"
            >
              <div>
                <strong>
                  {updateState.reconciledNotice.outcome === 'succeeded'
                    ? `已完成升级（v${updateState.reconciledNotice.fromVersion} → v${updateState.reconciledNotice.targetVersion}）`
                    : '上次更新未能完成'}
                </strong>
                <div>{updateState.reconciledNotice.message}</div>
              </div>
            </div>
          )}

          {updateState.status === 'idle' && !updateState.feedConfigured && (
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              当前预发布本地构建尚未内置正式发布信任锚公钥；正式签发发布密钥后将自动启用在线检查，并保持应用内校验与手动发布页回退一致。
            </div>
          )}

          {updateState.status === 'up_to_date' && (
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              当前桌面管理器已是最新版本 <span className="mono">v{updateState.currentVersion}</span>
              ，本机 Host 后台服务继续独立运行。
            </div>
          )}

          {updateState.status === 'available' && updateState.available && (
            <div className="update-panel-box" data-update-panel="available">
              <div className="cell-primary">
                可更新至 v{updateState.available.version}（{updateState.available.tag}）
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                {updateState.available.releaseNotes}
              </div>
              {updateState.available.assetFilename &&
                typeof updateState.available.assetSizeBytes === 'number' && (
                  <div className="cell-sub" style={{ marginTop: 6 }}>
                    更新包：<span className="mono">{updateState.available.assetFilename}</span> ·{' '}
                    {formatSize(updateState.available.assetSizeBytes)}
                  </div>
                )}

              {updateState.available.deliveryMode !== 'in_app' &&
                updateState.installBlockedReason && (
                  <div className="banner banner-warn" style={{ marginTop: 10, marginBottom: 4 }}>
                    <div>
                      <strong>
                        {updateState.available.deliveryMode === 'unsupported_platform'
                          ? '当前平台暂无适用安装包'
                          : '当前环境需通过手动安装包升级'}
                      </strong>
                      <div>{updateState.installBlockedReason}</div>
                    </div>
                  </div>
                )}

              <div className="update-actions-row">
                <span className="cell-sub" style={{ margin: 0 }}>
                  仅更新桌面管理器外壳，本机 Host 后台服务继续运行且保留全部配置与授权。
                </span>
                <div className="row-actions">
                  {updateState.available.deliveryMode === 'in_app' ? (
                    <button
                      type="button"
                      data-action="download-update"
                      className="btn btn-primary"
                      onClick={onDownloadUpdate}
                    >
                      下载更新
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-action="open-release-page"
                      className="btn btn-primary"
                      onClick={() => onOpenReleaseUrl(updateState.available!.releasePageUrl)}
                    >
                      前往发布页
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {(updateState.status === 'downloading' ||
            updateState.status === 'canceling' ||
            updateState.status === 'verifying') &&
            updateState.available && (
              <div className="update-panel-box" data-update-panel="downloading">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    fontSize: 12,
                  }}
                >
                  <span className="cell-primary">
                    {updateState.status === 'canceling'
                      ? '正在取消下载并确认清理临时文件…'
                      : updateState.status === 'verifying'
                        ? `正在核验 v${updateState.available.version} 摘要与包体元数据…`
                        : `正在下载 v${updateState.available.version}…`}
                  </span>
                  <span className="mono">
                    {updateState.progress
                      ? `${percent}% · ${formatSize(updateState.progress.transferredBytes)} / ${formatSize(updateState.progress.totalBytes)}${
                          updateState.progress.bytesPerSecond > 0
                            ? ` · ${formatSpeed(updateState.progress.bytesPerSecond)}`
                            : ''
                        }`
                      : '准备中…'}
                  </span>
                </div>
                <div
                  className="progress-track"
                  role="progressbar"
                  aria-label="更新包下载进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                >
                  <div
                    className="progress-fill"
                    style={{ width: `${Math.min(100, Math.max(2, percent))}%` }}
                  />
                </div>
                <div className="update-actions-row">
                  <span className="cell-sub" style={{ margin: 0 }}>
                    下载完成后将自动核对精确文件大小、SHA-256（64 个十六进制字符）与应用包签名。
                  </span>
                  <button
                    type="button"
                    data-action="cancel-update"
                    className="btn btn-sm"
                    disabled={updateState.status !== 'downloading'}
                    onClick={onCancelUpdate}
                  >
                    {updateState.status === 'canceling' ? '取消中…' : '取消下载'}
                  </button>
                </div>
              </div>
            )}

          {updateState.status === 'downloaded' && updateState.available && (
            <div className="update-panel-box" data-update-panel="downloaded">
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <div
                  ref={readyHeadingRef}
                  data-focus-target="update-ready-heading"
                  tabIndex={-1}
                  onFocus={() => setReadyHeadingFocused(true)}
                  onBlur={() => setReadyHeadingFocused(false)}
                  className={`cell-primary update-focus-heading${readyHeadingFocused ? ' is-focused' : ''}`}
                >
                  v{updateState.available.version} 已完成 SHA-256 与应用包核验，可重启安装
                </div>
                <span className="pill pill-success">完整性与包体校验通过</span>
              </div>
              {updateState.available.assetFilename &&
                typeof updateState.available.assetSizeBytes === 'number' && (
                  <div className="cell-sub" style={{ marginTop: 4 }}>
                    <span className="mono">{updateState.available.assetFilename}</span> ·{' '}
                    {formatSize(updateState.available.assetSizeBytes)}
                  </div>
                )}
              {!updateState.installReady && updateState.installBlockedReason && (
                <div className="banner banner-warn" style={{ marginTop: 10, marginBottom: 4 }}>
                  <div>
                    <strong>当前运行位置暂不支持应用内自动替换</strong>
                    <div>{updateState.installBlockedReason}</div>
                  </div>
                </div>
              )}
              <div className="update-actions-row">
                <span className="cell-sub" style={{ margin: 0 }}>
                  重启安装仅替换桌面管理器应用包，本机 Host 后台服务与授权记录不受影响。
                </span>
                <div className="row-actions">
                  {updateState.installReady ? (
                    <button
                      type="button"
                      data-action="install-update"
                      className="btn btn-success"
                      onClick={onInstallUpdate}
                    >
                      重启并安装 v{updateState.available.version}
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-action="manual-fallback-update"
                      className="btn btn-primary"
                      onClick={() => onOpenReleaseUrl(updateState.available!.releasePageUrl)}
                    >
                      前往发布页
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {updateState.status === 'installing' && (
            <div className="banner banner-info" style={{ marginTop: 8, marginBottom: 0 }}>
              <div>
                <strong>正在启动签名更新并退出桌面窗口</strong>
                <div>本机 Host 后台服务继续运行，安装完成后将自动重新打开桌面管理器。</div>
              </div>
            </div>
          )}

          {updateState.status === 'error' && (
            <div
              className="banner banner-danger"
              style={{ marginTop: 8, marginBottom: 0 }}
              data-update-panel="error"
            >
              <div style={{ flex: 1 }}>
                <strong>
                  自动更新失败{updateState.errorCode ? `（${updateState.errorCode}）` : ''}
                </strong>
                <div>{formatUserVisibleError(updateState.errorMessage, '检查或下载更新失败')}</div>
                <div className="row-actions" style={{ justifyContent: 'flex-start', marginTop: 8 }}>
                  <button
                    type="button"
                    data-action="retry-check-update"
                    className="btn btn-sm"
                    onClick={onCheckUpdates}
                  >
                    重试检查
                  </button>
                  {updateState.errorKind !== 'trust' &&
                    updateState.available?.deliveryMode === 'in_app' && (
                      <button
                        type="button"
                        data-action="retry-download-update"
                        className="btn btn-sm"
                        onClick={onDownloadUpdate}
                      >
                        重新下载
                      </button>
                    )}
                  {updateState.errorKind !== 'trust' && updateState.releasePageUrl && (
                    <button
                      type="button"
                      data-action="error-manual-fallback"
                      className="btn btn-sm"
                      onClick={() => onOpenReleaseUrl(updateState.releasePageUrl!)}
                    >
                      前往发布页
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {downloads.verificationError && (
        <div className="banner banner-warn">
          <div>
            <strong>发布清单尚未通过验签</strong>
            <div>{downloads.verificationError}</div>
          </div>
        </div>
      )}

      {/* Release Manifest Summary */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">
              {downloads.manifestVerified ? '最近验签发布状态' : '当前发布状态'}：
              {downloads.manifestTag}（{downloads.channel}）
            </h2>
            <div className="card-subtitle">
              信任锚公钥 <span className="mono">{downloads.manifestKeyId}</span>
              {downloads.expiresAt
                ? ` · 有效期至 ${new Date(downloads.expiresAt).toLocaleDateString()}`
                : ''}
              {downloads.lastVerifiedAt
                ? ` · 最后核验 ${new Date(downloads.lastVerifiedAt).toLocaleTimeString()}`
                : ''}
            </div>
          </div>
          {downloads.manifestVerified && downloads.releasePageUrl && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onOpenReleaseUrl(downloads.releasePageUrl!)}
            >
              前往发布页
            </button>
          )}
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{downloads.releaseNotes}</div>
      </div>

      {/* Verified Platform Assets */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">受支持平台安装包与 Host 冻结接入包</h2>
            <div className="card-subtitle">
              首批交付目标为 Apple Silicon macOS 与原生 x64 Windows；下载前核对完整 SHA-256（64
              个十六进制字符）摘要。
            </div>
          </div>
        </div>

        {!downloads.manifestVerified || downloads.assets.length === 0 ? (
          <div className="empty-state">
            仅在发布清单通过信任锚签名验证后显示受信下载入口与完整 SHA-256 校验值。
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>产物</th>
                <th>平台 / 架构</th>
                <th>大小</th>
                <th>完整 SHA-256 校验</th>
                <th style={{ textAlign: 'right' }}>获取</th>
              </tr>
            </thead>
            <tbody>
              {downloads.assets.map((asset) => (
                <tr key={asset.id}>
                  <td>
                    <div className="cell-primary">
                      {asset.label}{' '}
                      {asset.currentPlatformMatch && (
                        <span className="pill pill-success" style={{ marginLeft: 4 }}>
                          当前平台
                        </span>
                      )}
                    </div>
                    <div className="mono cell-sub">{asset.filename}</div>
                  </td>
                  <td>
                    {asset.platform === 'darwin' ? 'macOS' : 'Windows'} · {asset.arch}
                  </td>
                  <td>{formatSize(asset.sizeBytes)}</td>
                  <td style={{ maxWidth: 280 }}>
                    <FingerprintGroups fingerprint={asset.sha256} />
                  </td>
                  <td>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void copySha(asset.id, asset.sha256)}
                      >
                        {copyFeedback?.id === asset.id
                          ? copyFeedback.ok
                            ? '已复制'
                            : '复制失败'
                          : '复制摘要'}
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${asset.currentPlatformMatch ? 'btn-primary' : ''}`}
                        onClick={() => onOpenReleaseUrl(asset.url)}
                      >
                        在浏览器下载安装包
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Host Bundle & Safe Rollback Boundary */}
      <div className="card">
        <div className="card-header">
          <h2 className="card-title">Host 更新与受控回退边界</h2>
          <span
            className={`pill ${downloads.hostBundleStatus.installed ? 'pill-success' : 'pill-neutral'}`}
          >
            {downloads.hostBundleStatus.installed
              ? downloads.hostBundleStatus.currentVersion === '版本待核对'
                ? '本机 Host · 版本待核对'
                : `本机 Host v${downloads.hostBundleStatus.currentVersion}`
              : '未安装 Host'}
          </span>
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
          {downloads.hostBundleStatus.rollbackNote}。卸载桌面管理器外壳时保留独立 Host
          与其签名责任身份。
        </div>
      </div>
    </div>
  );
}
