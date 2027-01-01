import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  buildMacOsSwapHelperScript,
  HostDesktopUpdater,
} from '../apps/host-desktop/dist/main/updater.js';
import {
  createStandaloneRescueUpdater,
  RendererReadiness,
  RescueSession,
  resolveFallbackReleaseUrl,
  runMainProcessRescueUpdateFlow,
} from '../apps/host-desktop/dist/main/rescue-update.js';
import {
  fetchPeerScheduledTasks,
  UnifiedPeerRegistry,
} from '../packages/service-runtime/dist/index.js';

function makeAvailableState(overrides = {}) {
  return {
    status: 'available',
    currentVersion: '0.1.34',
    channel: 'stable',
    feedConfigured: true,
    installReady: false,
    stagedFileVerified: false,
    available: {
      version: '0.1.35',
      tag: 'v0.1.35',
      channel: 'stable',
      sequence: 100,
      publishedAt: '2026-12-31T00:00:00.000Z',
      expiresAt: '2027-01-30T00:00:00.000Z',
      releaseNotes: 'Rescue fix release',
      deliveryMode: 'in_app',
      releasePageUrl:
        'https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.35/index.html',
    },
    ...overrides,
  };
}

test('runMainProcessRescueUpdateFlow downloads and installs available in-app update on primary action', async () => {
  const calls = [];
  const availableState = makeAvailableState();
  const downloadedState = makeAvailableState({
    status: 'downloaded',
    installReady: true,
    stagedFileVerified: true,
  });

  const outcome = await runMainProcessRescueUpdateFlow({
    reason: 'renderer-gone',
    errorDetail: 'reason=crashed (exitCode=11)',
    currentVersion: '0.1.34',
    updater: {
      getState: () => ({
        status: 'idle',
        currentVersion: '0.1.34',
        channel: 'stable',
        feedConfigured: true,
        installReady: false,
        stagedFileVerified: false,
      }),
      checkForUpdates: async () => {
        calls.push('check');
        return availableState;
      },
      downloadUpdate: async () => {
        calls.push('download');
        return downloadedState;
      },
      installDownloadedUpdate: async () => {
        calls.push('install');
        return { accepted: true, state: { ...downloadedState, status: 'installing' } };
      },
    },
    showDialog: async (req) => {
      calls.push(`dialog:${req.buttons[0]}`);
      assert.match(req.message, /v0\.1\.35/);
      return { response: 0 };
    },
    openExternalUrl: async () => {
      calls.push('openExternal');
    },
    reloadWindow: () => {
      calls.push('reload');
    },
  });

  assert.equal(outcome, 'installed');
  assert.deepEqual(calls, ['check', 'dialog:立即下载并更新至 v0.1.35', 'download', 'install']);
});

test('runMainProcessRescueUpdateFlow installs immediately when update is already downloaded', async () => {
  const calls = [];
  const downloadedState = makeAvailableState({
    status: 'downloaded',
    installReady: true,
    stagedFileVerified: true,
  });

  const outcome = await runMainProcessRescueUpdateFlow({
    reason: 'startup-error',
    errorDetail: 'corrupted manager-state json',
    currentVersion: '0.1.34',
    updater: {
      getState: () => downloadedState,
      checkForUpdates: async () => {
        calls.push('check');
        return downloadedState;
      },
      downloadUpdate: async () => {
        calls.push('download');
        return downloadedState;
      },
      installDownloadedUpdate: async () => {
        calls.push('install');
        return { accepted: true, state: { ...downloadedState, status: 'installing' } };
      },
    },
    showDialog: async (req) => {
      calls.push(`dialog:${req.buttons[0]}`);
      return { response: 0 };
    },
    openExternalUrl: async () => {},
  });

  assert.equal(outcome, 'installed');
  assert.deepEqual(calls, ['dialog:立即重启并更新至 v0.1.35', 'install']);
});

test('native fallback opens the disclosed trusted page after download failure without a second prompt', async () => {
  const openedUrls = [];
  let dialogCount = 0;
  const availableState = makeAvailableState();

  const outcome = await runMainProcessRescueUpdateFlow({
    reason: 'load-failed',
    errorDetail: 'ERR_FILE_NOT_FOUND (-6)',
    currentVersion: '0.1.34',
    updater: {
      getState: () => availableState,
      checkForUpdates: async () => availableState,
      downloadUpdate: async () => {
        throw new Error('network reset');
      },
      installDownloadedUpdate: async () => ({ accepted: false, state: availableState }),
    },
    showDialog: async () => {
      dialogCount += 1;
      return { response: 0 };
    },
    openExternalUrl: async (url) => {
      openedUrls.push(url);
    },
  });

  assert.equal(outcome, 'install-failed');
  assert.equal(dialogCount, 1);
  assert.deepEqual(openedUrls, [
    'https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.35/index.html',
  ]);
});

test('runMainProcessRescueUpdateFlow does not hang when update check exceeds timeout', async () => {
  let reloaded = false;
  const startedAt = Date.now();
  const outcome = await runMainProcessRescueUpdateFlow({
    reason: 'renderer-gone',
    currentVersion: '0.1.34',
    checkTimeoutMs: 120,
    updater: {
      getState: () => ({
        status: 'idle',
        currentVersion: '0.1.34',
        channel: 'stable',
        feedConfigured: true,
        installReady: false,
        stagedFileVerified: false,
      }),
      checkForUpdates: () => new Promise(() => {}),
      downloadUpdate: async () => {
        throw new Error('should not download');
      },
      installDownloadedUpdate: async () => {
        throw new Error('should not install');
      },
    },
    showDialog: async (req) => {
      assert.equal(req.buttons[0], '重新加载界面');
      return { response: 0 };
    },
    openExternalUrl: async () => {},
    reloadWindow: () => {
      reloaded = true;
    },
  });

  assert.equal(outcome, 'reloaded');
  assert.equal(reloaded, true);
  assert.ok(Date.now() - startedAt < 2_000, 'rescue check must bound wait time');
});

test('createStandaloneRescueUpdater initializes without DesktopManagerStore and resolves platform fallback URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-rescue-updater-'));
  try {
    const updater = createStandaloneRescueUpdater({
      currentVersion: '0.1.34',
      stateDir: dir,
      requireSignedBundle: false,
    });
    const state = updater.getState();
    assert.equal(state.currentVersion, '0.1.34');
    assert.equal(state.feedConfigured, true);
    assert.match(resolveFallbackReleaseUrl(undefined, 'darwin'), /macos-arm64\/latest\.dmg$/);
    assert.match(resolveFallbackReleaseUrl(undefined, 'win32'), /windows-x64\/latest\.exe$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HostDesktopUpdater.startBackgroundChecks runs initial check immediately by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-early-check-'));
  let checkCalls = 0;
  try {
    const updater = new HostDesktopUpdater({
      currentVersion: '0.1.34',
      channel: 'stable',
      stateDir: dir,
      trustAnchors: [
        {
          keyId: 'test-key',
          publicKeyPem:
            '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAgCWmh00X3PApU5v9fA/hXbeYimxmg/e3M6J0+3DG3Ko=\n-----END PUBLIC KEY-----\n',
        },
      ],
      loadManifestOverride: async () => {
        checkCalls += 1;
        throw new Error('offline-test');
      },
    });
    updater.startBackgroundChecks(60_000);
    await new Promise((r) => setTimeout(r, 60));
    updater.stopBackgroundChecks();
    assert.equal(checkCalls, 1, 'initial startup check must fire immediately without 15s delay');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS swap helper defaults WAIT_TICKS to 300 (30s) and renderer refreshAll decouples listScheduledTasks from confirmRendererReady', () => {
  const script = buildMacOsSwapHelperScript();
  assert.match(script, /WAIT_TICKS="\$\{9:-300\}"/);

  const appSource = readFileSync(
    resolve(import.meta.dirname, '../apps/host-desktop/src/renderer/App.tsx'),
    'utf8',
  );
  const refreshAllMatch = appSource.match(
    /const refreshAll = useCallback\(async \(\) => \{[\s\S]*?setInitialLoading\(false\);/,
  );
  assert.ok(refreshAllMatch, 'refreshAll block should exist in App.tsx');
  assert.doesNotMatch(
    refreshAllMatch[0],
    /Promise\.allSettled\(\[[\s\S]*?listScheduledTasks\(\)/,
    'listScheduledTasks must not sit inside refreshAll Promise.allSettled blocking confirmRendererReady()',
  );
});

test('fetchPeerScheduledTasks honors explicit short timeoutMs against hanging peer sockets', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'agent-hub-peer-timeout-'));
  const blackholeServer = createNetServer(() => {
    // Intentionally accept TCP connection and never respond to simulate blackhole peer.
  });
  await new Promise((resolveListen) => blackholeServer.listen(0, '127.0.0.1', resolveListen));
  const address = blackholeServer.address();
  assert.ok(address && typeof address === 'object');

  try {
    const registry = new UnifiedPeerRegistry(configDir);
    const peerId = JSON.stringify([
      'codex',
      'blackhole-host-1',
      'blackhole-host-1',
      'desktop-runtime',
    ]);
    const peer = registry.upsertPeer(
      {
        id: peerId,
        agentId: 'codex',
        target: {
          agentId: 'codex',
          hostId: 'blackhole-host-1',
          workspaceId: 'blackhole-host-1',
          runtimeId: 'desktop-runtime',
        },
        name: 'Offline Hanging Peer',
        fingerprint: 'a'.repeat(64),
        trustedFingerprint: 'a'.repeat(64),
        authorizationStatus: 'authorized',
        routes: [
          {
            kind: 'lan',
            endpoint: `https://127.0.0.1:${address.port}`,
            active: true,
          },
        ],
      },
      { deviceToken: 'dummy-device-token' },
    );

    const startedAt = Date.now();
    await assert.rejects(
      () => fetchPeerScheduledTasks(registry, peer.id, { timeoutMs: 250 }),
      /TIMEOUT|timed out|超时/i,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 3_000,
      `expected custom timeoutMs (250ms) to fail fast, but took ${elapsedMs}ms`,
    );
  } finally {
    blackholeServer.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});

function rescueFixture(methods = {}, options = {}) {
  const available = makeAvailableState();
  const ready = makeAvailableState({
    status: 'downloaded',
    installReady: true,
    stagedFileVerified: true,
  });
  const calls = [];
  const views = [];
  const updater = {
    getState: () => available,
    checkForUpdates: async () => available,
    downloadUpdate: async () => ready,
    cancelDownload: async () => available,
    installDownloadedUpdate: async () => {
      calls.push('install');
      return { accepted: true, state: { ...ready, status: 'installing' } };
    },
    ...methods,
  };
  const settings = {
    updater,
    platform: 'darwin',
    currentVersion: '0.1.34',
    reason: 'renderer-gone',
    failureCode: 11,
    copy: (text) => calls.push(text),
    openExternalUrl: async (url) => {
      calls.push(url);
    },
    openDirectory: async () => {
      calls.push('directory');
      return true;
    },
    reloadWindow: () => calls.push('reload'),
    quitApp: () => calls.push('quit'),
    onChange: (view) => views.push(view),
    ...options,
  };
  const session = new RescueSession(settings);
  return {
    settings,
    session,
    available,
    ready,
    calls,
    views,
    actions: () => session.view.actions.map((item) => item.id),
  };
}

test('rescue state machine follows live updates, never restarts a background download and handles manual releases', async () => {
  const { session, available, ready, calls, actions, views } = rescueFixture();
  await session.start();
  assert.equal(views[0].progress, null);
  assert.deepEqual(actions(), ['reload', 'download']);
  for (const status of [
    'idle',
    'checking',
    'up_to_date',
    'available',
    'downloading',
    'canceling',
    'verifying',
    'downloaded',
    'installing',
    'error',
  ]) {
    session.update({ ...ready, status });
    assert.match(session.view.diagnostic, new RegExp('更新  ' + status));
    assert.equal(actions().includes('install'), status === 'downloaded');
    assert.equal(actions().includes('check'), ['idle', 'up_to_date', 'error'].includes(status));
  }
  session.update({ ...available, status: 'downloading' });
  assert.equal(session.view.progress, null);
  session.update({
    ...available,
    status: 'downloading',
    progress: {
      percent: 54.3,
      totalBytes: 2000000,
      transferredBytes: 1086000,
      bytesPerSecond: 1200000,
    },
  });
  assert.equal(session.view.progress, 54);
  assert.match(session.view.description, /MB\/s.*等待确认/);
  session.update(ready);
  assert.equal(calls.length, 0);
  session.update({ ...ready, stagedFileVerified: false });
  await session.act('install');
  for (const deliveryMode of ['manual_only', 'unsupported_platform']) {
    session.update({ ...available, available: { ...available.available, deliveryMode } });
    assert.deepEqual(actions(), ['reload', 'release']);
    await session.act('download');
    await session.act('install');
    await session.act('release');
  }
  assert.deepEqual(calls, [available.available.releasePageUrl, available.available.releasePageUrl]);
  session.update(ready);
  await Promise.all([session.act('install'), session.act('install')]);
  assert.equal(calls.filter((c) => c === 'install').length, 1);
  assert.match(session.view.status, /启动更新/);
  assert.doesNotMatch(JSON.stringify(session.view), /更新成功|已更新至/);
});

test('one-click update deduplicates download and install, pins release and honors later, cancel and close', async () => {
  for (const decision of ['auto', 'later', 'cancel', 'close', 'unverified', 'changed']) {
    const download = Promise.withResolvers();
    let downloads = 0,
      cancels = 0;
    const { session, ready, available, calls } = rescueFixture({
      downloadUpdate: () => {
        downloads++;
        return download.promise;
      },
      cancelDownload: async () => {
        cancels++;
        download.resolve(available);
        return available;
      },
    });
    await session.start();
    const pending = session.act('download');
    await session.act('download');
    assert.equal(downloads, 1);
    if (decision === 'cancel') {
      await Promise.all([session.act('cancel'), session.act('cancel')]);
      assert.equal(cancels, 1);
      assert.match(session.view.feedback, /已取消/);
    } else {
      session.update({ ...available, status: 'verifying' });
      if (decision === 'later') await session.act('later');
      if (decision === 'close') session.dispose();
      if (decision === 'unverified') ready.stagedFileVerified = false;
      if (decision === 'changed') ready.available.sequence++;
      download.resolve(ready);
    }
    await pending;
    assert.deepEqual(calls, decision === 'auto' ? ['install'] : []);
    if (decision === 'later') {
      assert.match(session.view.status, /已通过校验/);
      await session.act('install');
      assert.deepEqual(calls, ['install']);
    }
  }
});

test('actual installer refusal and exception show recovery, never success, including one native fallback decision', async () => {
  for (const throws of [false, true]) {
    let installs = 0;
    const { settings, session, ready, actions, calls, views } = rescueFixture(
      {
        installDownloadedUpdate: async () => {
          installs++;
          if (throws) throw Error('private installer command');
          return {
            accepted: false,
            state: { ...ready, errorKind: 'install', errorMessage: 'private installer command' },
          };
        },
      },
      { platform: 'win32' },
    );
    await session.start();
    await session.act('download');
    assert.equal(installs, 1);
    assert.equal(session.view.tone, 'error');
    assert.match(session.view.status, /未能启动安装/);
    assert.ok(actions().includes('check'));
    assert.doesNotMatch(JSON.stringify(views), /private|更新成功/);
    await session.act('check');
    assert.ok(actions().includes('download'));
    let dialogs = 0;
    const result = await runMainProcessRescueUpdateFlow({
      ...settings,
      showDialog: async (req) => {
        assert.match(req.detail, /完全退出/);
        dialogs++;
        return { response: 0 };
      },
    });
    assert.equal(result, 'install-failed');
    assert.equal(installs, 2);
    assert.equal(dialogs, 1);
    assert.deepEqual(calls, [ready.available.releasePageUrl]);
  }
});

test(
  'bounded state read and update check coalesce duplicates, allow retry and discard late results',
  { timeout: 2000 },
  async () => {
    for (const hang of ['snapshot', 'check']) {
      const slow = Promise.withResolvers();
      let reads = 0,
        checks = 0;
      const { session, available, actions } = rescueFixture(
        {
          getState: () => {
            reads++;
            return hang === 'snapshot' ? slow.promise : makeAvailableState({ status: 'idle' });
          },
          checkForUpdates: async () => {
            checks++;
            if (hang === 'check' && checks === 1) return slow.promise;
            return available;
          },
        },
        { checkTimeoutMs: 25 },
      );
      await Promise.all([session.start(), session.start(), session.act('check')]);
      assert.equal(reads, 1);
      assert.equal(checks, hang === 'snapshot' ? 0 : 1);
      assert.match(session.view.status, /超时/);
      await Promise.all([session.act('check'), session.act('check')]);
      slow.resolve({ ...available, status: 'up_to_date' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(checks, hang === 'snapshot' ? 1 : 2);
      assert.ok(actions().includes('download'));
    }
  },
);

test('only allowlisted diagnostics, fixed update directory and trusted URL leave the rescue bridge', async () => {
  const unsafe = '--password secret /Users/private C:\\private https://example.com/?token=secret';
  const { session, available, calls, views } = rescueFixture(
    {},
    { currentVersion: unsafe, errorDetail: unsafe },
  );
  await session.start();
  session.update({
    ...available,
    status: 'error',
    errorKind: 'integrity',
    errorMessage: unsafe,
    errorCode: unsafe,
    manualFallbackUrl: unsafe,
    available: {
      ...available.available,
      version: unsafe,
      releasePageUrl: available.available.releasePageUrl + '?token=secret',
    },
  });
  await session.act('copy');
  await session.act('directory', unsafe);
  await session.act('release', unsafe);
  await session.act('arbitrary-command');
  assert.equal(calls.length, 3);
  assert.equal(calls[0], session.view.diagnostic);
  assert.match(calls[0], /renderer-gone \(11\).*[\s\S]*integrity/);
  assert.equal(calls[1], 'directory');
  assert.equal(calls[2], resolveFallbackReleaseUrl(undefined, 'darwin'));
  assert.doesNotMatch(JSON.stringify([views, calls]), /private|example\.com|password|token|secret/);
});

test('render failures and late confirmations never reconcile. Only a painted and bootstrapped app can confirm once', () => {
  for (const first of ['paint', 'bootstrap']) {
    let count = 0;
    const gate = new RendererReadiness(() => count++);
    for (const failed of ['rescue', 'failed']) {
      gate.resetDocument();
      if (first === 'paint') gate.surface('app');
      else gate.bootstrap();
      gate.surface(failed);
      gate.surface('app');
      assert.equal(gate.bootstrap(), false);
      assert.equal(count, 0);
    }
    gate.resetDocument();
    if (first === 'paint') gate.surface('app');
    else gate.bootstrap();
    assert.equal(count, 0);
    gate.surface('app');
    assert.equal(gate.bootstrap(), true);
    gate.bootstrap();
    assert.equal(count, 1);
  }
});

// Exercise real window coordination without starting a second desktop manager.
test('preload, process and navigation failures race into just one native dialog with no duplicate update check', async () => {
  const fixture =
    'data:text/javascript,' +
    encodeURIComponent(`
    import { EventEmitter } from 'node:events';
    export const clipboard={}, nativeTheme={}, shell={}, dialog={};
    export class BrowserWindow extends EventEmitter {
      constructor(options){
        super();
        BrowserWindow.last=this;
        this.options=options;
        this.visible=false;
        this.webContents=Object.assign(new EventEmitter(), {
          ipc:new EventEmitter(), mainFrame:{}, setWindowOpenHandler(){},
          throttled:true,
          getBackgroundThrottling(){return this.throttled},
          setBackgroundThrottling(allowed){this.throttled=allowed}
        });
      }
      setMenu(){}
      isVisible(){return this.visible}
      isDestroyed(){return false}
      show(){this.visible=true}
      destroy(){this.emit('closed')}
      loadURL(){return Promise.reject(Error('load failed'))}
      async loadFile(){this.webContents.emit('did-finish-load')}
    }
  `);
  const hooks = registerHooks({
    resolve(name, ctx, next) {
      return name === 'electron' ? { url: fixture, shortCircuit: true } : next(name, ctx);
    },
  });
  try {
    const { RescueWindows } = await import('../apps/host-desktop/dist/main/rescue-window.js');
    const { BrowserWindow, dialog } = await import(fixture);
    let prompts = 0,
      checks = 0,
      quits = 0;
    dialog.showMessageBox = async () => {
      prompts++;
      return { response: 2 };
    };
    const { settings } = rescueFixture({
      getState: () => makeAvailableState({ status: 'idle' }),
      checkForUpdates: async () => {
        checks++;
        return makeAvailableState();
      },
    });
    const windows = new RescueWindows({
      ...settings,
      quitApp: () => {
        quits++;
      },
      isQuitting: () => quits > 0,
      confirmReady: () => assert.fail('false readiness'),
    });
    windows.fail('startup-error');
    const win = BrowserWindow.last;
    assert.ok(win.options.webPreferences.sandbox && win.options.webPreferences.contextIsolation);
    assert.equal(win.options.webPreferences.nodeIntegration, false);
    assert.match(win.options.webPreferences.preload, /rescue\.cjs$/);
    win.webContents.emit('preload-error');
    win.webContents.emit('render-process-gone');
    win.webContents.emit('did-fail-load');
    windows.fail('load-failed');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(prompts, 1);
    assert.equal(quits, 1);
    assert.equal(checks, 1);
    assert.equal(windows.readiness.bootstrap(), false);

    // Hidden windows suspend animation frames across process replacements.
    // Resume until the new top frame actually reports its surface.
    let confirmations = 0;
    const reload = new RescueWindows({
      ...settings,
      isQuitting: () => false,
      confirmReady: () => confirmations++,
    });
    const main = new BrowserWindow();
    reload.bind(main);
    const wc = main.webContents;
    assert.equal(wc.throttled, false);
    assert.equal(reload.readiness.bootstrap(), false);
    wc.ipc.emit('hostDesktop:rendererSurface', { senderFrame: {} }, 'app');
    assert.equal(main.isVisible(), false);
    assert.equal(confirmations, 0);
    wc.ipc.emit('hostDesktop:rendererSurface', { senderFrame: wc.mainFrame }, 'app');
    assert.equal(wc.throttled, true);
    assert.equal(main.isVisible(), true);
    assert.equal(confirmations, 1);
  } finally {
    hooks.deregister();
  }
});
