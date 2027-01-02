import { BrowserWindow, globalShortcut, ipcMain, screen } from 'electron';
import { resolve } from 'node:path';
import { QUICK_FILL_IPC_CHANNELS, type QuickFillExecuteInputDto } from '../shared/ipc-contract.js';
import type { VaultService } from './vault-service.js';

/**
 * Isolated frameless Quick Fill overlay window for native desktop App autofill.
 * Uses its own minimal preload (`preload/quick-fill.cjs`) and dedicated IPC guard
 * strictly bound to `quickFillWindow.webContents.mainFrame` — NEVER shares mainWindow IPC!
 */
export class QuickFillWindowController {
  private win: BrowserWindow | null = null;
  private registeredShortcut: string | null = null;
  private ipcRegistered = false;

  constructor(private readonly vaultService: VaultService) {}

  registerIpc(): void {
    if (this.ipcRegistered) return;
    this.ipcRegistered = true;

    const handleQf = <Args extends unknown[], Result>(
      channel: string,
      fn: (...args: Args) => Promise<Result>,
    ) => {
      ipcMain.handle(channel, async (event, ...args) => {
        if (!this.win || this.win.isDestroyed() || event.sender !== this.win.webContents) {
          throw new Error('Unauthorized QuickFill IPC sender');
        }
        if (event.senderFrame !== this.win.webContents.mainFrame) {
          throw new Error('Unauthorized QuickFill IPC frame');
        }
        return await fn(...(args as Args));
      });
    };

    handleQf(QUICK_FILL_IPC_CHANNELS.getContext, async () => {
      return this.vaultService.getQuickFillContext();
    });

    handleQf(QUICK_FILL_IPC_CHANNELS.unlockWithPassword, async (masterPassword: string) => {
      await this.vaultService.unlock(String(masterPassword ?? ''));
      return this.vaultService.getQuickFillContext();
    });

    handleQf(QUICK_FILL_IPC_CHANNELS.unlockWithBiometric, async () => {
      await this.vaultService.unlockWithSessionBiometric();
      return this.vaultService.getQuickFillContext();
    });

    handleQf(QUICK_FILL_IPC_CHANNELS.execute, async (input: QuickFillExecuteInputDto) => {
      return await this.vaultService.executeQuickFill(input, () => {
        this.hide();
      });
    });

    handleQf(QUICK_FILL_IPC_CHANNELS.dismiss, async () => {
      this.hide();
    });
  }

  registerShortcut(accelerator: string): boolean {
    this.unregisterShortcut();
    if (!accelerator || !accelerator.trim()) return false;
    try {
      const ok = globalShortcut.register(accelerator, () => {
        void this.trigger();
      });
      if (ok) {
        this.registeredShortcut = accelerator;
      }
      this.vaultService.setQuickFillRegistered(ok);
      return ok;
    } catch {
      this.vaultService.setQuickFillRegistered(false);
      return false;
    }
  }

  unregisterShortcut(): void {
    if (this.registeredShortcut) {
      try {
        globalShortcut.unregister(this.registeredShortcut);
      } catch {
        // Ignore on shutdown
      }
      this.registeredShortcut = null;
    }
    this.vaultService.setQuickFillRegistered(false);
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) {
      return this.win;
    }

    const preloadPath = resolve(import.meta.dirname, '../../dist-preload/preload/quick-fill.cjs');
    const win = new BrowserWindow({
      width: 520,
      height: 390,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      transparent: false,
      backgroundColor: '#ffffff',
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      webPreferences: {
        preload: preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
      },
    });

    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.setAlwaysOnTop(true, 'floating');

    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-attach-webview', (event) => event.preventDefault());

    win.on('blur', () => {
      if (win.isVisible()) {
        win.hide();
      }
    });

    const html = buildQuickFillHtml();
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    this.win = win;
    return win;
  }

  async trigger(): Promise<void> {
    // Capture frontmost application BEFORE showing Quick Fill panel!
    await this.vaultService.captureFrontmostContext();
    const win = this.ensureWindow();
    const ctx = this.vaultService.getQuickFillContext();

    const cursorPoint = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint);
    const x = Math.round(display.workArea.x + (display.workArea.width - 520) / 2);
    const y = Math.round(display.workArea.y + Math.min(130, display.workArea.height * 0.16));
    win.setPosition(x, y, false);

    if (win.webContents.isLoading()) {
      await new Promise<void>((r) => win.webContents.once('did-finish-load', () => r()));
    }
    win.webContents.send(QUICK_FILL_IPC_CHANNELS.onContextUpdated, ctx);
    win.show();
    win.focus();
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  destroy(): void {
    this.unregisterShortcut();
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }
}

function buildQuickFillHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<title>密码箱快速回填</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'PingFang SC', 'Segoe UI', sans-serif; background: #fff; color: #1d1d1f; font-size: 13px; overflow: hidden; user-select: none; }
  .shell { display: flex; flex-direction: column; height: 100vh; border: 1px solid rgba(0,0,0,0.12); }
  .top { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid rgba(0,0,0,0.08); }
  .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: #eef6ff; color: #0062c4; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: none; }
  .search { flex: 1; border: none; outline: none; font-size: 13px; color: #1d1d1f; background: transparent; }
  .list { flex: 1; overflow-y: auto; padding: 6px; }
  .row { width: 100%; text-align: left; border: 1px solid transparent; background: transparent; border-radius: 8px; padding: 7px 9px; cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .row:hover, .row.active { background: #eef6ff; border-color: rgba(0,113,227,0.3); }
  .row-main { min-width: 0; flex: 1; }
  .row-title { font-weight: 600; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: flex; align-items: center; gap: 6px; }
  .row-sub { font-size: 11.5px; color: #6e6e73; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
  .tag { font-size: 10.5px; padding: 1px 5px; border-radius: 4px; background: #eaf7ee; color: #16803c; font-weight: 500; }
  .btn-sm { font-size: 11px; padding: 3px 7px; border-radius: 6px; border: 1px solid rgba(0,0,0,0.14); background: #fff; color: #1d1d1f; cursor: pointer; }
  .btn-sm:hover { border-color: #0071e3; color: #0062c4; }
  .btn-primary { background: #0071e3; color: #fff; border-color: #0071e3; }
  .lock-box { padding: 28px 20px; text-align: center; }
  .lock-input { width: 100%; max-width: 260px; padding: 7px 10px; border-radius: 8px; border: 1px solid rgba(0,0,0,0.18); margin: 10px 0; font-size: 13px; }
  .err { color: #b42318; font-size: 12px; margin-top: 6px; }
  .foot { padding: 7px 12px; background: #f5f5f7; border-top: 1px solid rgba(0,0,0,0.08); font-size: 11.5px; color: #6e6e73; display: flex; justify-content: space-between; align-items: center; }
</style>
</head>
<body>
<div class="shell">
  <div class="top">
    <input id="q" class="search" type="text" placeholder="搜索账号并按回车自动回填..." autofocus />
    <span id="ctx-badge" class="badge">当前窗口</span>
  </div>
  <div id="body" class="list"></div>
  <div class="foot">
    <span id="status-text">↑↓ 选择 · ↵ 回填 · Esc 关闭</span>
    <button id="btn-close" type="button" class="btn-sm">关闭</button>
  </div>
</div>
<script>
let ctx = null;
let selectedIdx = 0;
let filtered = [];

function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function render() {
  const body = document.getElementById('body');
  const badge = document.getElementById('ctx-badge');
  if (!ctx) return;
  const appLabel = ctx.frontmost && (ctx.frontmost.appName || ctx.frontmost.appIdentifier)
    ? (ctx.frontmost.appName || ctx.frontmost.appIdentifier)
    : '未识别前景应用';
  badge.textContent = appLabel;

  if (!ctx.initialized) {
    body.innerHTML = '<div class="lock-box"><div style="font-weight:600">密码箱尚未初始化</div><div style="color:#6e6e73;margin-top:6px">请先在桌面管理器工具箱中创建主密码。</div></div>';
    return;
  }
  if (ctx.locked) {
    body.innerHTML = '<div class="lock-box">'
      + '<div style="font-weight:600;margin-bottom:6px">密码箱已锁定</div>'
      + (ctx.canBiometricReunlock ? '<button id="qf-bio" class="btn-sm btn-primary" style="padding:6px 14px;margin-bottom:8px">Touch ID 快捷解锁</button><br/>' : '')
      + '<input id="qf-mp" class="lock-input" type="password" placeholder="输入主密码并按回车解锁" />'
      + '<div id="qf-err" class="err"></div>'
      + '</div>';
    const bio = document.getElementById('qf-bio');
    if (bio) bio.onclick = async () => {
      try { ctx = await window.hostDesktopQuickFill.unlockWithBiometric(); render(); }
      catch (e) { document.getElementById('qf-err').textContent = e.message || '解锁失败'; }
    };
    const mp = document.getElementById('qf-mp');
    if (mp) {
      mp.focus();
      mp.onkeydown = async (e) => {
        if (e.key === 'Enter') {
          try { ctx = await window.hostDesktopQuickFill.unlockWithPassword(mp.value); render(); document.getElementById('q').focus(); }
          catch (err) { document.getElementById('qf-err').textContent = err.message || '主密码错误'; }
        }
      };
    }
    return;
  }

  const query = document.getElementById('q').value.trim().toLowerCase();
  const matchedSet = new Set(ctx.matchedIds || []);
  filtered = (ctx.items || []).filter((it) => !it.deletedAt).filter((it) => {
    if (!query) return true;
    return [it.title, it.username, ...(it.urls||[]).map(u=>u.url), ...(it.apps||[]).map(a=>a.appIdentifier)].join(' ').toLowerCase().includes(query);
  }).sort((a, b) => (matchedSet.has(b.id) ? 1 : 0) - (matchedSet.has(a.id) ? 1 : 0));

  if (selectedIdx >= filtered.length) selectedIdx = Math.max(0, filtered.length - 1);
  if (filtered.length === 0) {
    body.innerHTML = '<div class="lock-box" style="color:#6e6e73">没有匹配的密码条目</div>';
    return;
  }
  body.innerHTML = filtered.map((it, i) => '<div class="row ' + (i === selectedIdx ? 'active' : '') + '" data-idx="' + i + '">'
    + '<div class="row-main">'
    + '<div class="row-title">' + esc(it.title) + (matchedSet.has(it.id) ? '<span class="tag">匹配当前 App</span>' : '') + '</div>'
    + '<div class="row-sub">' + esc(it.username || '无用户名') + '</div>'
    + '</div>'
    + '<div style="display:flex;gap:4px;flex:none">'
    + '<button type="button" class="btn-sm btn-primary" data-act="sequence" data-id="' + esc(it.id) + '">回填</button>'
    + '<button type="button" class="btn-sm" data-act="copy-password" data-id="' + esc(it.id) + '">复制密码</button>'
    + '</div>'
    + '</div>').join('');

  body.querySelectorAll('[data-act]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      void runFill(btn.getAttribute('data-id'), btn.getAttribute('data-act'));
    };
  });
  body.querySelectorAll('.row').forEach((row) => {
    row.onclick = () => {
      selectedIdx = Number(row.getAttribute('data-idx'));
      const it = filtered[selectedIdx];
      if (it) void runFill(it.id, 'sequence');
    };
  });
}

async function runFill(itemId, mode) {
  const res = await window.hostDesktopQuickFill.execute({ itemId, mode });
  if (!res.ok) {
    document.getElementById('status-text').textContent = res.message || '回填未完成';
  }
}

document.getElementById('q').addEventListener('input', () => { selectedIdx = 0; render(); });
document.getElementById('btn-close').onclick = () => void window.hostDesktopQuickFill.dismiss();
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { void window.hostDesktopQuickFill.dismiss(); return; }
  if (!ctx || ctx.locked) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); selectedIdx = Math.min(filtered.length - 1, selectedIdx + 1); render(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); selectedIdx = Math.max(0, selectedIdx - 1); render(); }
  else if (e.key === 'Enter' && filtered[selectedIdx]) { e.preventDefault(); void runFill(filtered[selectedIdx].id, 'sequence'); }
});

window.hostDesktopQuickFill.onContextUpdated((next) => {
  ctx = next;
  selectedIdx = 0;
  document.getElementById('q').value = '';
  render();
  if (!next.locked) setTimeout(() => document.getElementById('q').focus(), 20);
});
void window.hostDesktopQuickFill.getContext().then((next) => { ctx = next; render(); });
</script>
</body>
</html>`;
}
