import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DesktopUpdateStateDto } from '../shared/ipc-contract.js';
import {
  PRODUCTION_ALLOWED_RELEASE_HOSTS,
  PRODUCTION_LATEST_DOWNLOAD_URLS,
  PRODUCTION_RELEASE_BASE_URL,
  PRODUCTION_RELEASE_FEED_URL,
  PRODUCTION_TRUST_ANCHORS,
} from './release-trust-config.js';
import { HostDesktopUpdater } from './updater.js';

export type RescueUpdateReason = 'startup-error' | 'renderer-gone' | 'load-failed';

export interface RescueUpdaterLike {
  getState(): DesktopUpdateStateDto | Promise<DesktopUpdateStateDto>;
  checkForUpdates(): Promise<DesktopUpdateStateDto>;
  downloadUpdate(): Promise<DesktopUpdateStateDto>;
  installDownloadedUpdate(): Promise<{ accepted: boolean; state: DesktopUpdateStateDto }>;
}

export interface RescueDialogRequest {
  type: 'warning' | 'error' | 'info';
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
}

export interface RescueDialogResponse {
  response: number;
}

export interface MainProcessRescueUpdateOptions {
  readonly reason: RescueUpdateReason;
  readonly errorDetail?: string;
  readonly currentVersion: string;
  readonly updater: RescueUpdaterLike;
  readonly showDialog: (options: RescueDialogRequest) => Promise<RescueDialogResponse>;
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly reloadWindow?: () => void;
  readonly quitApp?: () => void;
  readonly checkTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
}

export type RescueUpdateOutcome =
  'installed' | 'opened-release-page' | 'reloaded' | 'dismissed' | 'install-failed';

export function resolveFallbackReleaseUrl(
  state: DesktopUpdateStateDto | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  const fromState =
    state?.available?.releasePageUrl ?? state?.releasePageUrl ?? state?.manualFallbackUrl;
  if (fromState) return fromState;
  if (platform === 'darwin') return PRODUCTION_LATEST_DOWNLOAD_URLS['darwin-arm64'];
  if (platform === 'win32') return PRODUCTION_LATEST_DOWNLOAD_URLS['win32-x64'];
  return PRODUCTION_RELEASE_BASE_URL;
}

export function createStandaloneRescueUpdater(options: {
  readonly currentVersion: string;
  readonly stateDir?: string;
  readonly appBundlePath?: string;
  readonly requireSignedBundle?: boolean;
  readonly requestAppQuit?: () => void;
}): HostDesktopUpdater {
  const defaultStateDir = join(
    homedir(),
    '.local',
    'share',
    'codex-host-connect',
    'assets',
    'codex-manage',
    '.local',
    'desktop-runtime',
  );
  return new HostDesktopUpdater({
    currentVersion: options.currentVersion,
    channel: 'stable',
    stateDir: options.stateDir ?? defaultStateDir,
    feedUrl: PRODUCTION_RELEASE_FEED_URL,
    allowedHostnames: [...PRODUCTION_ALLOWED_RELEASE_HOSTS],
    trustAnchors: PRODUCTION_TRUST_ANCHORS,
    requireSignedBundle: options.requireSignedBundle ?? true,
    deferReconciliation: true,
    ...(options.appBundlePath ? { appBundlePath: options.appBundlePath } : {}),
    ...(options.requestAppQuit ? { requestAppQuit: options.requestAppQuit } : {}),
  });
}

async function checkUpdateWithTimeout(
  updater: RescueUpdaterLike,
  timeoutMs: number,
): Promise<DesktopUpdateStateDto | undefined> {
  try {
    const existing = await updater.getState();
    if (existing.status === 'downloaded' && existing.installReady && existing.available) {
      return existing;
    }
    if (existing.status === 'available' && existing.available) {
      return existing;
    }
  } catch {
    /* Fall through to active check. */
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      updater.checkForUpdates().catch(async () => {
        try {
          return await updater.getState();
        } catch {
          return undefined;
        }
      }),
      new Promise<DesktopUpdateStateDto | undefined>((resolve) => {
        timer = setTimeout(() => {
          void Promise.resolve(updater.getState())
            .then((s) => resolve(s))
            .catch(() => resolve(undefined));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function describeReason(reason: RescueUpdateReason): string {
  switch (reason) {
    case 'startup-error':
      return '桌面管理器启动初始化遇到异常';
    case 'renderer-gone':
      return '桌面管理器界面进程意外退出';
    case 'load-failed':
      return '桌面管理器界面加载失败';
  }
}

/**
 * EasyWork-inspired main-process rescue update flow:
 * Even if normal startup or the renderer crashes, checks for a newer signed release
 * and lets the user update directly from a native dialog without losing local Host service or pairings.
 */
export async function runMainProcessRescueUpdateFlow(
  options: MainProcessRescueUpdateOptions,
): Promise<RescueUpdateOutcome> {
  const timeoutMs = options.checkTimeoutMs ?? 8_000;
  const state = await checkUpdateWithTimeout(options.updater, timeoutMs);
  const available = state?.available;
  const canInAppUpdate = Boolean(
    available &&
    (available.deliveryMode === 'in_app' || (state?.status === 'downloaded' && state.installReady)),
  );
  const releaseUrl = resolveFallbackReleaseUrl(state, options.platform);
  const reasonSummary = describeReason(options.reason);
  const detailLines = [
    `当前版本：v${options.currentVersion}`,
    options.platform === 'win32' && canInAppUpdate
      ? '管理器会完全退出，助手等文件释放后再启动安装器。请等待新版启动，勿重复运行安装包。'
      : undefined,
    options.errorDetail ? `故障摘要：${options.errorDetail}` : undefined,
    available
      ? `已检测到新版本 v${available.version}（独立运行的本机 Host 后台服务与设备授权在更新期间保持不变）。`
      : '未检测到可自动安装的新版本，可重新加载或前往受信发布页下载最新安装包。',
  ].filter((line): line is string => Boolean(line));

  const secondaryActionLabel = options.reloadWindow ? '重新加载界面' : '退出';

  if (canInAppUpdate && available) {
    const isDownloaded = state?.status === 'downloaded' && state.installReady;
    const primaryLabel = isDownloaded
      ? `立即重启并更新至 v${available.version}`
      : `立即下载并更新至 v${available.version}`;
    const { response } = await options.showDialog({
      type: 'warning',
      title: 'Agent Hub Host Manager 救援更新',
      message: `${reasonSummary}，可直接更新至 v${available.version} 修复`,
      detail: detailLines.join('\n'),
      buttons: [primaryLabel, '前往受信发布页', secondaryActionLabel],
      defaultId: 0,
      cancelId: 2,
    });

    if (response === 0) {
      try {
        let readyState = state;
        if (!(readyState?.status === 'downloaded' && readyState.installReady)) {
          readyState = await options.updater.downloadUpdate();
        }
        if (readyState?.status === 'downloaded' && readyState.installReady) {
          const installed = await options.updater.installDownloadedUpdate();
          if (installed.accepted) {
            return 'installed';
          }
          const failMsg = installed.state.errorMessage ?? '无法启动更新安装程序';
          await showInstallFailedFallback(options, failMsg, releaseUrl);
          return 'install-failed';
        }
        const failMsg = readyState?.errorMessage ?? '下载或校验更新包未完成';
        await showInstallFailedFallback(options, failMsg, releaseUrl);
        return 'install-failed';
      } catch (err) {
        const failMsg = err instanceof Error ? err.message : String(err);
        await showInstallFailedFallback(options, failMsg, releaseUrl);
        return 'install-failed';
      }
    }
    if (response === 1) {
      await options.openExternalUrl(releaseUrl);
      return 'opened-release-page';
    }
    if (options.reloadWindow) {
      options.reloadWindow();
      return 'reloaded';
    }
    options.quitApp?.();
    return 'dismissed';
  }

  const { response } = await options.showDialog({
    type: 'warning',
    title: 'Agent Hub Host Manager 启动救援',
    message: reasonSummary,
    detail: detailLines.join('\n'),
    buttons: [secondaryActionLabel, '前往受信发布页', '关闭'],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 0) {
    if (options.reloadWindow) {
      options.reloadWindow();
      return 'reloaded';
    }
    options.quitApp?.();
    return 'dismissed';
  }
  if (response === 1) {
    await options.openExternalUrl(releaseUrl);
    return 'opened-release-page';
  }
  return 'dismissed';
}

async function showInstallFailedFallback(
  options: MainProcessRescueUpdateOptions,
  errorMessage: string,
  releaseUrl: string,
): Promise<void> {
  const { response } = await options.showDialog({
    type: 'error',
    title: '救援更新未能自动完成',
    message: '自动更新启动失败，建议前往受信发布页手动覆盖安装',
    detail: `${errorMessage}\n\n独立运行的本机 Host 后台服务与设备授权保持不变。`,
    buttons: ['前往受信发布页', options.reloadWindow ? '重新加载界面' : '关闭'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) {
    await options.openExternalUrl(releaseUrl);
  } else if (options.reloadWindow) {
    options.reloadWindow();
  }
}
