import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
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

test('runMainProcessRescueUpdateFlow falls back to trusted release page when install fails', async () => {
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
  assert.equal(dialogCount, 2);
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
