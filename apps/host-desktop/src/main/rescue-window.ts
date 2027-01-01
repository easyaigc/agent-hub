import { BrowserWindow, clipboard, dialog, nativeTheme, shell } from 'electron';
import { resolve } from 'node:path';
import {
  IPC_CHANNELS,
  type DesktopUpdateStateDto,
  type RendererSurface,
  type RescueAction,
  type RescueView,
} from '../shared/ipc-contract.js';
import {
  RendererReadiness,
  RescueSession,
  runMainProcessRescueUpdateFlow,
  type RescueUpdaterLike,
  type RescueUpdateReason,
} from './rescue-update.js';

const page =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'\">" +
  '<title>Agent Hub Host Manager · 启动救援</title></head><body class="rescue-screen rescue-standalone"></body></html>';

// Scope listeners to the specific WebContents and its current top frame, never to a global channel.
function bindSurface(
  win: BrowserWindow,
  surface: (value: RendererSurface) => void,
  action: (value: RescueAction) => void,
) {
  const contents = win.webContents;
  contents.ipc.on(IPC_CHANNELS.rendererSurface, (event, value) => {
    if (
      event.senderFrame === contents.mainFrame &&
      (value === 'app' || value === 'rescue' || value === 'failed')
    )
      surface(value);
  });
  contents.ipc.on(IPC_CHANNELS.rescueAction, (event, value) => {
    if (event.senderFrame === contents.mainFrame && typeof value === 'string')
      action(value as RescueAction);
  });
}

interface Options {
  currentVersion: string;
  updater: RescueUpdaterLike;
  openDirectory: () => Promise<boolean>;
  quitApp: () => void;
  isQuitting: () => boolean;
  confirmReady: () => void;
  disabled?: boolean;
}

/** One session survives a switch from React recovery to the independent window. */
export class RescueWindows {
  readonly readiness: RendererReadiness;
  private main: BrowserWindow | undefined;
  private light: BrowserWindow | undefined;
  private target: BrowserWindow | undefined;
  private session: RescueSession | undefined;
  private reason: RescueUpdateReason = 'startup-error';
  private mode: 'app' | 'inline' | 'light' | 'native' = 'app';
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private resumeThrottling = false;
  private readonly renderer = resolve(import.meta.dirname, '../renderer/index.html');

  constructor(private readonly options: Options) {
    this.readiness = new RendererReadiness(options.confirmReady);
  }
  update(state: DesktopUpdateStateDto) {
    this.session?.update(state);
  }
  focus() {
    if (this.mode === 'light' && this.light && this.target === this.light) {
      if (this.light.isMinimized()) this.light.restore();
      this.light.show();
      this.light.focus();
    }
    return this.mode === 'light' || this.mode === 'native';
  }
  private arm(fail: () => void) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(fail, 8000);
  }
  private reset() {
    clearTimeout(this.watchdog);
    this.session?.dispose();
    this.session = undefined;
    this.target = undefined;
    this.mode = 'app';
    this.light?.destroy();
    this.light = undefined;
    this.readiness.resetDocument();
  }
  private load() {
    const win = this.main;
    if (!win || win.isDestroyed()) return;
    this.reset();
    this.arm(() => this.fail('load-failed'));
    void win.loadFile(this.renderer).catch((error) => {
      if (error?.code !== 'ERR_ABORTED') this.fail('load-failed');
    });
  }
  private restoreThrottling() {
    if (this.resumeThrottling && this.main && !this.main.isDestroyed()) {
      this.resumeThrottling = false;
      this.main.webContents.setBackgroundThrottling(true);
    }
  }
  bind(win: BrowserWindow) {
    this.main = win;
    const wc = win.webContents;
    // A replacement renderer inherits the hidden window's suspended frame
    // callbacks. Resume it after navigation swaps processes, until first paint.
    wc.on('did-finish-load', () => {
      if (this.mode === 'app' && !win.isVisible() && wc.getBackgroundThrottling()) {
        this.resumeThrottling = true;
        wc.setBackgroundThrottling(false);
      }
    });
    wc.on('did-start-navigation', (event) => {
      if (
        !event.isMainFrame ||
        event.isSameDocument ||
        this.mode === 'light' ||
        this.mode === 'native'
      )
        return;
      this.reset();
      this.arm(() => this.fail('load-failed'));
    });
    wc.on('render-process-gone', (_event, details) => {
      if (details.reason !== 'clean-exit') this.fail('renderer-gone', details.exitCode);
    });
    wc.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) this.fail('load-failed', code);
    });
    wc.on('preload-error', () => this.fail('load-failed'));
    bindSurface(
      win,
      (surface) => {
        if (this.mode === 'light' || this.mode === 'native') return;
        clearTimeout(this.watchdog);
        try {
          this.readiness.surface(surface);
        } catch {
          this.fail('startup-error');
          return;
        }
        if (surface === 'failed') {
          this.fail('load-failed');
          return;
        }
        if (surface === 'rescue') {
          this.mode = 'inline';
          this.target = win;
          this.begin('render-error');
        }
        if (this.mode === 'app' || this.mode === 'inline') win.show();
        this.restoreThrottling();
      },
      (action) => {
        if (this.mode === 'inline') void this.session?.act(action);
      },
    );
    this.load();
  }
  private begin(reason: RescueUpdateReason, failureCode?: number) {
    if (this.session) {
      this.draw(this.session.view);
      return;
    }
    this.session = new RescueSession({
      ...this.options,
      reason,
      platform: process.platform,
      ...(failureCode !== undefined ? { failureCode } : {}),
      ...(this.main ? { reloadWindow: () => this.load() } : {}),
      copy: (text) => clipboard.writeText(text),
      openExternalUrl: (url) => shell.openExternal(url),
      onChange: (view) => this.draw(view),
    });
    void this.session.start();
  }
  private draw(view: RescueView) {
    if (!this.target || this.options.isQuitting()) return;
    try {
      this.target.webContents.send(IPC_CHANNELS.rescueView, view);
    } catch {
      if (this.mode === 'inline') this.fail('load-failed');
      else this.native();
    }
  }
  fail(reason: RescueUpdateReason, failureCode?: number) {
    if (
      this.options.disabled ||
      this.options.isQuitting() ||
      this.mode === 'light' ||
      this.mode === 'native'
    )
      return;
    this.reason = reason;
    this.readiness.surface('failed');
    this.restoreThrottling();
    this.mode = 'light';
    this.target = undefined;
    if (this.main && !this.main.isDestroyed()) this.main.hide();
    this.begin(reason, failureCode);
    const fallback = () => this.native();
    this.arm(fallback);
    try {
      const win = new BrowserWindow({
        title: 'Agent Hub Host Manager · 启动救援',
        width: 620,
        height: 580,
        minWidth: 410,
        minHeight: 400,
        show: false,
        autoHideMenuBar: true,
        backgroundColor: nativeTheme.shouldUseDarkColors ? '#18181b' : '#f5f5f7',
        webPreferences: {
          preload: resolve(import.meta.dirname, '../../dist-preload/preload/rescue.cjs'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          webviewTag: false,
        },
      });
      this.light = win;
      const failWindow = () => {
        if (this.light === win) fallback();
      };
      win.setMenu(null);
      const wc = win.webContents;
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (event) => event.preventDefault());
      wc.on('will-attach-webview', (event) => event.preventDefault());
      wc.on('preload-error', failWindow);
      wc.on('render-process-gone', failWindow);
      wc.on('did-fail-load', failWindow);
      win.on('unresponsive', failWindow);
      win.on('closed', () => {
        if (this.light === win && this.mode === 'light' && !this.options.isQuitting()) {
          this.session?.dispose();
          clearTimeout(this.watchdog);
          this.options.quitApp();
        }
      });
      bindSurface(
        win,
        (surface) => {
          if (this.light !== win || this.mode !== 'light') return;
          if (surface !== 'rescue') {
            fallback();
            return;
          }
          clearTimeout(this.watchdog);
          this.target = win;
          if (this.session) this.draw(this.session.view);
          if (!win.isDestroyed()) win.show();
        },
        (action) => {
          if (this.target === win) void this.session?.act(action);
        },
      );
      void win
        .loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page))
        .catch(failWindow);
    } catch {
      fallback();
    }
  }
  private native() {
    // Claim the transition synchronously before destroying the window: close, load
    // rejection, timeout and process-gone can all arrive for one failed document.
    if (this.mode !== 'light' || this.options.isQuitting()) return;
    this.mode = 'native';
    clearTimeout(this.watchdog);
    this.target = undefined;
    this.session?.dispose();
    this.light?.destroy();
    this.light = undefined;
    void runMainProcessRescueUpdateFlow(
      {
        ...this.options,
        reason: this.reason,
        platform: process.platform,
        ...(this.main ? { reloadWindow: () => this.load() } : {}),
        showDialog: (request) => dialog.showMessageBox(request),
        openExternalUrl: (url) => shell.openExternal(url),
      },
      this.session,
    )
      .catch(() => undefined)
      .then((outcome) => {
        if (this.mode === 'native' && !this.options.isQuitting() && outcome !== 'installed')
          this.options.quitApp();
      });
  }
}
