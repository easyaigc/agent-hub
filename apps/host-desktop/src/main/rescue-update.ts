import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  DesktopUpdateStateDto,
  RendererSurface,
  RescueView,
  RescueAction,
} from '../shared/ipc-contract.js';
import {
  PRODUCTION_ALLOWED_RELEASE_HOSTS,
  PRODUCTION_RELEASE_TAG_BASE_URL,
  PRODUCTION_LATEST_DOWNLOAD_URLS,
  PRODUCTION_RELEASE_BASE_URL,
  PRODUCTION_RELEASE_FEED_URL,
  PRODUCTION_TRUST_ANCHORS,
} from './release-trust-config.js';
import { HostDesktopUpdater } from './updater.js';

export type RescueUpdateReason = 'startup-error' | 'renderer-gone' | 'load-failed' | 'render-error';

export interface RescueUpdaterLike {
  getState(): DesktopUpdateStateDto | Promise<DesktopUpdateStateDto>;
  checkForUpdates(): Promise<DesktopUpdateStateDto>;
  cancelDownload?(): Promise<DesktopUpdateStateDto>;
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
  readonly failureCode?: number;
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
  // Never pass arbitrary updater or renderer strings to the OS URL handler.
  const page = state?.available?.releasePageUrl ?? state?.releasePageUrl;
  if (
    page?.startsWith(PRODUCTION_RELEASE_TAG_BASE_URL) &&
    /^v?\d+\.\d+\.\d+(?:[-.][\w.-]+)?\/index\.html$/.test(
      page.slice(PRODUCTION_RELEASE_TAG_BASE_URL.length),
    )
  )
    return page;
  if (platform === 'darwin') return PRODUCTION_LATEST_DOWNLOAD_URLS['darwin-arm64'];
  if (platform === 'win32') return PRODUCTION_LATEST_DOWNLOAD_URLS['win32-x64'];
  return PRODUCTION_RELEASE_BASE_URL;
}

export function createStandaloneRescueUpdater(options: {
  readonly currentVersion: string;
  readonly stateDir?: string;
  readonly appBundlePath?: string;
  readonly requireSignedBundle?: boolean;
  readonly onStateChanged?: (state: DesktopUpdateStateDto) => void;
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
    ...(options.onStateChanged ? { onStateChanged: options.onStateChanged } : {}),
    ...(options.appBundlePath ? { appBundlePath: options.appBundlePath } : {}),
    ...(options.requestAppQuit ? { requestAppQuit: options.requestAppQuit } : {}),
  });
}

/** Paint and bootstrap may arrive in either order. A failed document can never confirm a swap. */
export class RendererReadiness {
  private painted = false;
  private bootstrapped = false;
  private failed = false;
  private confirmed = false;
  constructor(private readonly confirm: () => void) {}
  resetDocument() {
    this.painted = this.bootstrapped = this.failed = false;
  }
  surface(surface: RendererSurface) {
    if (surface !== 'app') this.failed = true;
    else this.painted = true;
    this.tryConfirm();
  }
  bootstrap() {
    this.bootstrapped = true;
    this.tryConfirm();
    return this.confirmed && !this.failed;
  }
  private tryConfirm() {
    if (!this.failed && this.painted && this.bootstrapped && !this.confirmed) {
      this.confirm();
      this.confirmed = true;
    }
  }
}

const headings = {
  'startup-error': '管理器未能启动',
  'renderer-gone': '管理器界面意外关闭',
  'load-failed': '管理器界面未能加载',
  'render-error': '管理器界面遇到问题',
};
function version(value?: string) {
  return value && /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|preview)\.\d+)?$/.test(value)
    ? 'v' + value
    : '未知版本';
}
function verified(state?: DesktopUpdateStateDto) {
  return (
    state?.status === 'downloaded' &&
    state.installReady &&
    state.stagedFileVerified &&
    state.available?.deliveryMode === 'in_app'
  );
}
function matchesSelection(
  state: DesktopUpdateStateDto | undefined,
  target: DesktopUpdateStateDto['available'],
) {
  return (
    verified(state) &&
    target &&
    state?.available?.version === target.version &&
    state.available.sequence === target.sequence &&
    state.available.assetSha256 === target.assetSha256
  );
}
function releaseLabel(url: string) {
  return url.endsWith('.exe') || url.endsWith('.dmg') ? '下载安装包' : '查看发布页';
}

async function checkUpdateWithTimeout(
  updater: RescueUpdaterLike,
  timeoutMs: number,
  initial: boolean,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const check = async () => {
    if (initial) {
      const existing = await Promise.resolve()
        .then(() => updater.getState())
        .catch(() => undefined);
      if (expired) return;
      if (
        existing &&
        (verified(existing) ||
          (existing.status === 'available' && existing.available) ||
          ['downloading', 'canceling', 'verifying', 'installing'].includes(existing.status))
      )
        return existing;
    }
    return updater.checkForUpdates();
  };
  try {
    return await Promise.race([
      check(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve(undefined);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type SessionOptions = Omit<MainProcessRescueUpdateOptions, 'showDialog'> & {
  copy: (text: string) => void;
  openDirectory: () => Promise<boolean>;
  onChange: (view: RescueView) => void;
};
type Failure = 'timeout' | 'check' | 'download' | 'install';

const failures: Record<Failure, string> = {
  timeout: '检查更新超时',
  check: '无法检查更新',
  download: '下载或校验失败',
  install: '未能启动安装',
};

/** Own the intent to restart in main. Background update events only change the view. */
export class RescueSession {
  private state: DesktopUpdateStateDto | undefined;
  private failure: Failure | undefined;
  private pending: 'check' | 'download' | 'install' | undefined;
  private canceling = false;
  private autoRestart = false;
  private disposed = false;
  private feedback = '';
  private readonly openedAt = new Date().toISOString();
  private readonly tools = new Set<RescueAction>();
  constructor(private readonly options: SessionOptions) {}

  private get phase(): DesktopUpdateStateDto['status'] {
    if (this.canceling) return 'canceling';
    if (this.pending === 'install') return 'installing';
    if (this.pending === 'check') return 'checking';
    if (this.failure) return 'error';
    if (this.pending === 'download' && this.state?.status !== 'verifying') return 'downloading';
    return this.state?.status ?? 'checking';
  }

  // Hand off only a settled selection. Do not restart a check/download/installation
  // if the window itself fails while the updater is already busy.
  get fallbackState() {
    if (this.pending || this.canceling || this.failure) return undefined;
    return this.state;
  }

  get view(): RescueView {
    const { currentVersion, platform, reason, reloadWindow, failureCode } = this.options;
    const s = this.state;
    const current = version(currentVersion);
    const target = version(s?.available?.version);
    const system = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : '其他';
    const label = releaseLabel(resolveFallbackReleaseUrl(s, platform));
    const actions: RescueView['actions'] = [];
    const primary = (id: RescueAction, label: string) => actions.push({ id, label, primary: true });
    const secondary = () =>
      actions.push(
        reloadWindow
          ? { id: 'reload', label: '重新加载界面' }
          : { id: 'quit', label: '退出管理器' },
      );
    const view: RescueView = {
      heading: headings[reason],
      guidance: reloadWindow
        ? '可以先重新加载界面，或通过更新修复管理器。'
        : '请尝试更新管理器，或下载最新安装包重新安装。',
      tone: 'info',
      status: '正在检查更新…',
      description: '当前版本 ' + current,
      feedback: this.feedback,
      releaseLabel: label,
      diagnostic: '',
      actions,
    };
    const phase = this.phase;
    const restartHint =
      platform === 'win32'
        ? '管理器将完全退出后启动安装器，请勿重复运行安装包。'
        : '更新时仅重启管理器。';
    switch (phase) {
      case 'checking':
        view.progress = null;
        secondary();
        break;
      case 'available':
        secondary();
        if (s?.available?.deliveryMode === 'in_app') {
          view.status = '发现新版本 ' + target;
          view.description = '当前 ' + current + ' · 下载并校验后自动重启管理器。';
          primary('download', '下载并更新');
        } else {
          view.status = '需要手动更新';
          view.description =
            s?.available?.deliveryMode === 'unsupported_platform'
              ? '当前平台暂无适用的自动更新包。'
              : '请下载适用于本机的安装包，退出管理器后安装。';
          primary('release', label);
        }
        break;
      case 'downloading': {
        const p = s?.progress;
        const known = p && p.totalBytes > 0 && Number.isFinite(p.percent);
        view.progress = known ? Math.max(0, Math.min(100, Math.round(p.percent))) : null;
        view.status =
          '正在下载 ' + target + (view.progress == null ? '' : ' · ' + view.progress + '%');
        const mb = (n: number) => (n / 1048576).toFixed(1) + ' MB';
        view.description =
          (known ? mb(p.transferredBytes) + ' / ' + mb(p.totalBytes) + ' · ' : '') +
          (p && p.bytesPerSecond > 0 ? mb(p.bytesPerSecond) + '/s · ' : '') +
          (this.autoRestart ? '校验后自动重启' : '完成后等待确认');
        if (this.options.updater.cancelDownload) actions.push({ id: 'cancel', label: '取消下载' });
        if (this.autoRestart) primary('later', '稍后重启');
        else secondary();
        break;
      }
      case 'canceling':
      case 'verifying':
        view.progress = null;
        view.status = phase === 'canceling' ? '正在取消下载…' : '正在校验更新包…';
        view.description =
          phase === 'canceling'
            ? '正在清理临时文件。'
            : this.autoRestart
              ? '校验通过后自动重启管理器。'
              : '校验通过后，确认重启即可更新。';
        if (this.autoRestart) primary('later', '稍后重启');
        break;
      case 'downloaded':
        secondary();
        if (verified(s)) {
          view.status = target + ' 已通过校验';
          view.description = restartHint;
          view.tone = 'success';
          primary('install', '重启并更新');
        } else {
          view.status = '更新包尚未通过校验';
          view.tone = 'error';
          view.description = '请重新检查更新，或从发布页手动下载。';
          primary('check', '重新检查');
        }
        break;
      case 'installing':
        view.status = '正在启动更新…';
        view.description = restartHint;
        view.progress = null;
        break;
      case 'error':
        view.tone = 'error';
        view.status =
          failures[
            this.failure ??
              (s?.errorKind === 'install' ? 'install' : s?.available ? 'download' : 'check')
          ];
        view.description =
          s?.errorKind === 'trust' || s?.errorKind === 'integrity'
            ? '无法验证更新来源或文件完整性，已停止更新。'
            : this.failure === 'install' || s?.errorKind === 'install'
              ? '请重新检查更新，或退出管理器后手动安装。'
              : s?.errorKind === 'environment'
                ? '请检查磁盘空间和安装目录权限，或手动安装。'
                : '请检查网络后重试，或手动下载安装包。';
        secondary();
        primary('check', '重新检查');
        break;
      case 'idle':
      case 'up_to_date':
        view.status = phase === 'idle' ? '尚未获取版本信息' : '暂无可用更新';
        view.description = '当前 ' + current + ' · 若问题持续，请尝试重新安装。';
        secondary();
        primary('check', '重新检查');
        break;
      default:
        view.status = '无法识别更新状态';
        view.tone = 'error';
        secondary();
        primary('check', '重新检查');
        view.diagnostic = '更新状态异常';
        return view;
    }
    // Build diagnostics from an allowlist. No raw error, log, URL, arguments or filesystem paths.
    const kind = ['trust', 'integrity', 'transient', 'environment', 'install'].find(
      (k) => k === s?.errorKind,
    );
    view.diagnostic = [
      'Agent Hub Host Manager ' + current + ' · ' + system,
      this.openedAt,
      '故障  ' + reason + (Number.isSafeInteger(failureCode) ? ' (' + failureCode + ')' : ''),
      '更新  ' + phase + (this.failure ? ' / ' + this.failure : '') + (kind ? ' / ' + kind : ''),
      ...(s?.available ? ['目标  ' + target] : []),
    ].join('\n');
    return view;
  }

  private render() {
    if (!this.disposed) this.options.onChange(this.view);
  }
  update(state: DesktopUpdateStateDto) {
    if (this.disposed) return;
    this.state = state;
    if (!this.pending) this.failure = undefined;
    this.render();
  }
  dispose() {
    this.disposed = true;
    this.autoRestart = false;
  }
  start() {
    return this.check(true);
  }
  private async check(initial: boolean) {
    if (this.pending || this.disposed) return;
    this.pending = 'check';
    this.failure = undefined;
    this.feedback = '';
    this.render();
    const previous = this.state;
    try {
      const result = await checkUpdateWithTimeout(
        this.options.updater,
        this.options.checkTimeoutMs ?? 8000,
        initial,
      );
      // A background download can start before a shared check promise settles.
      if (this.state === previous || this.state?.status === 'checking') {
        if (result) this.state = result;
        if (!result || result.status === 'checking') this.failure = 'timeout';
      }
    } catch {
      this.failure = 'check';
    } finally {
      this.pending = undefined;
      this.render();
    }
  }

  async act(action: RescueAction) {
    if (this.disposed) return;
    const opts = this.options;
    if (action === 'copy' || action === 'release' || action === 'directory') {
      if (this.tools.has(action)) return;
      this.tools.add(action);
      try {
        if (action === 'copy') {
          opts.copy(this.view.diagnostic);
          this.feedback = '已复制脱敏诊断';
        } else if (action === 'directory') {
          this.feedback = (await opts.openDirectory()) ? '已打开更新目录' : '无法打开更新目录';
        } else {
          await opts.openExternalUrl(resolveFallbackReleaseUrl(this.state, opts.platform));
          this.feedback = '已在浏览器打开';
        }
      } catch {
        this.feedback = '操作未完成，请重试';
      } finally {
        this.tools.delete(action);
        this.render();
      }
      return;
    }
    if (!this.view.actions.some((item) => item.id === action)) return;
    switch (action) {
      case 'reload':
      case 'quit':
        this.dispose();
        if (action === 'reload') opts.reloadWindow?.();
        else opts.quitApp?.();
        return;
      case 'check':
        return this.check(false);
      case 'later':
        this.autoRestart = false;
        this.feedback = '已改为确认后重启';
        this.render();
        return;
      case 'cancel':
        this.autoRestart = false;
        this.canceling = true;
        this.render();
        try {
          if (opts.updater.cancelDownload) this.state = await opts.updater.cancelDownload();
          this.feedback = this.state?.status === 'available' ? '已取消下载' : '';
        } catch {
          this.feedback = '取消未完成，请稍后重试';
        } finally {
          this.canceling = false;
          this.render();
        }
        return;
      case 'download':
      case 'install':
        if (this.pending) return;
        this.feedback = '';
        this.failure = undefined;
        try {
          if (action === 'download') {
            const target = this.state?.available;
            this.pending = 'download';
            this.autoRestart = true;
            this.render();
            this.state = await opts.updater.downloadUpdate();
            if (!this.autoRestart || this.disposed) return;
            if (!matchesSelection(this.state, target)) {
              this.failure = 'download';
              return;
            }
          }
          if (!verified(this.state)) return;
          this.pending = 'install';
          this.render();
          const result = await opts.updater.installDownloadedUpdate();
          this.state = result.accepted ? { ...result.state, status: 'installing' } : result.state;
          if (!result.accepted) this.failure = 'install';
        } catch {
          this.failure = this.pending === 'install' ? 'install' : 'download';
        } finally {
          this.autoRestart = false;
          this.pending = undefined;
          this.render();
        }
    }
  }
}

/** One decision if Chromium itself cannot display the rescue view. Never retry the dialog. */
export async function runMainProcessRescueUpdateFlow(
  options: MainProcessRescueUpdateOptions,
  previous?: RescueSession,
): Promise<RescueUpdateOutcome> {
  const state = previous
    ? previous.fallbackState
    : await checkUpdateWithTimeout(options.updater, options.checkTimeoutMs ?? 8000, true).catch(
        () => undefined,
      );
  const target = state?.available;
  const ready = verified(state);
  const canUpdate = ready || (state?.status === 'available' && target?.deliveryMode === 'in_app');
  const url = resolveFallbackReleaseUrl(state, options.platform);
  const secondary = options.reloadWindow ? '重新加载界面' : '退出管理器';
  const primary = canUpdate
    ? (ready ? '立即重启并更新至 ' : '立即下载并更新至 ') + version(target?.version)
    : secondary;
  const { response } = await options.showDialog({
    type: 'warning',
    title: 'Agent Hub Host Manager · 启动救援',
    message: headings[options.reason] + (canUpdate ? '，可更新至 ' + version(target?.version) : ''),
    detail: [
      '独立 Host 后台服务与设备配对不受影响。',
      '当前版本 ' + version(options.currentVersion),
      canUpdate && options.platform === 'win32'
        ? '管理器将完全退出后启动安装器，请勿重复运行安装包。'
        : '',
      canUpdate && url.startsWith(PRODUCTION_RELEASE_TAG_BASE_URL)
        ? '自动更新未完成时将打开官方发布页。'
        : '可手动下载最新安装包重新安装。',
    ]
      .filter(Boolean)
      .join('\n'),
    buttons: [primary, releaseLabel(url), canUpdate ? secondary : '关闭'],
    defaultId: 0,
    cancelId: 2,
  });
  if (response === 1) {
    await options.openExternalUrl(url);
    return 'opened-release-page';
  }
  if (response === 0 && canUpdate) {
    try {
      const next = ready ? state : await options.updater.downloadUpdate();
      if (
        matchesSelection(next, target) &&
        (await options.updater.installDownloadedUpdate()).accepted
      )
        return 'installed';
    } catch {
      /* Do not forward raw installer errors. */
    }
    if (url.startsWith(PRODUCTION_RELEASE_TAG_BASE_URL)) await options.openExternalUrl(url);
    return 'install-failed';
  }
  if (response === 0 || canUpdate) {
    if (options.reloadWindow) {
      options.reloadWindow();
      return 'reloaded';
    }
    options.quitApp?.();
  }
  return 'dismissed';
}
