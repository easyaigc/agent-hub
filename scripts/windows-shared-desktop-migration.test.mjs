import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SHARED_DESKTOP_ENV_KEY as WS,
  applySharedDesktopEnvironment,
  planSharedDesktopEnvironment,
  restoreSharedDesktopEnvironment,
  validateSharedDesktopEnvironmentPlan,
} from './windows-shared-desktop-migration.mjs';

const CLI = 'CODEX_CLI_PATH';
const proxyUrl = 'ws://127.0.0.1:18794';
const expectedLauncher =
  'C:\\Users\\Example\\.config\\agent-hub\\windows-shared-desktop\\launcher.exe';
const digest = 'a'.repeat(64);
const legacy = {
  expectedLauncher,
  launcherSha256: digest,
  manifest: {
    format: 'agent-hub-windows-shared-installation-v1',
    launcher: expectedLauncher,
    launcherSha256: digest,
    previousOverride: null,
  },
};
function memoryStore(initial = {}) {
  const values = { ...initial };
  const writes = [];
  return {
    values,
    writes,
    get: (key) => values[key] ?? null,
    set(key, value) {
      writes.push(key);
      values[key] = value;
    },
  };
}

test('owned legacy CLI is migrated, unrelated values remain, and disable restores predecessor', () => {
  const store = memoryStore({ [CLI]: expectedLauncher, OTHER: 'preserve' });
  const plan = planSharedDesktopEnvironment({ proxyUrl, current: store.values, legacy });
  applySharedDesktopEnvironment(plan, store);
  assert.equal(store.get(CLI), null);
  assert.equal(store.get(WS), proxyUrl);
  assert.equal(store.get('OTHER'), 'preserve');
  assert.deepEqual(store.writes, [CLI, WS]);
  restoreSharedDesktopEnvironment(plan, store);
  assert.equal(store.get(CLI), expectedLauncher);
  assert.equal(store.get(WS), null);
});

test('unrelated executable overrides and explicit forced-CLI choices are preserved', () => {
  const store = memoryStore({ [CLI]: 'D:\\OtherTool\\codex.exe' });
  const plan = planSharedDesktopEnvironment({ proxyUrl, current: store.values, legacy });
  applySharedDesktopEnvironment(plan, store);
  assert.equal(store.get(CLI), 'D:\\OtherTool\\codex.exe');
  assert.deepEqual(store.writes, [WS]);
  assert.throws(
    () => planSharedDesktopEnvironment({ proxyUrl, current: { CODEX_APP_SERVER_FORCE_CLI: '1' } }),
    /PRESERVE_FORCE_CLI/,
  );
});

test('legacy ownership requires exact path, manifest format, and matching current digest', () => {
  for (const manifest of [
    { ...legacy.manifest, launcherSha256: 'b'.repeat(64) },
    { ...legacy.manifest, launcher: 'D:\\Unrelated\\launcher.exe' },
    { ...legacy.manifest, format: 'unknown' },
  ])
    assert.throws(
      () =>
        planSharedDesktopEnvironment({
          proxyUrl,
          current: { [CLI]: expectedLauncher },
          legacy: { ...legacy, manifest },
        }),
      /OWNERSHIP_UNVERIFIED/,
    );
});

test('partial environment write failure restores the exact before values', () => {
  const store = memoryStore({ [CLI]: expectedLauncher });
  const plan = planSharedDesktopEnvironment({ proxyUrl, current: store.values, legacy });
  const set = store.set;
  store.set = (key, value) => {
    if (key === WS && value === proxyUrl) throw new Error('injected-write-failure');
    set(key, value);
  };
  assert.throws(() => applySharedDesktopEnvironment(plan, store), /injected-write-failure/);
  assert.equal(store.get(CLI), expectedLauncher);
  assert.equal(store.get(WS), null);
});

test('reinstall rollback does not undo a previously completed migration', () => {
  const store = memoryStore({ [CLI]: expectedLauncher });
  const plan = planSharedDesktopEnvironment({ proxyUrl, current: store.values, legacy });
  applySharedDesktopEnvironment(plan, store);
  const undo = applySharedDesktopEnvironment(plan, store);
  restoreSharedDesktopEnvironment(undo, store);
  assert.equal(store.get(CLI), null);
  assert.equal(store.get(WS), proxyUrl);
});

test('recovery accepts a prepared journal after a partial write, without replacing its predecessor', () => {
  const store = memoryStore({ [CLI]: expectedLauncher });
  const plan = planSharedDesktopEnvironment({ proxyUrl, current: store.values, legacy });
  store.values[CLI] = null;
  applySharedDesktopEnvironment(JSON.parse(JSON.stringify(plan)), store);
  restoreSharedDesktopEnvironment(plan, store);
  assert.equal(store.get(CLI), expectedLauncher);
});

test('new environment owners are never overwritten by a pending migration or disable', () => {
  const store = memoryStore({ [CLI]: expectedLauncher });
  const plan = planSharedDesktopEnvironment({ proxyUrl, current: store.values, legacy });
  applySharedDesktopEnvironment(plan, store);
  store.values[WS] = 'ws://127.0.0.1:19999';
  assert.throws(() => applySharedDesktopEnvironment(plan, store), /CHANGED_SINCE_PREPARE/);
  assert.equal(restoreSharedDesktopEnvironment(plan, store).restored.length, 0);
  assert.equal(store.get(CLI), null);
  assert.equal(store.get(WS), 'ws://127.0.0.1:19999');
});

test('explicit replacement remembers the prior WebSocket route; malformed journals are rejected', () => {
  const store = memoryStore({ [WS]: 'ws://127.0.0.1:19999' });
  assert.throws(
    () => planSharedDesktopEnvironment({ proxyUrl, current: store.values }),
    /PRESERVE_OTHER_WEBSOCKET/,
  );
  const plan = planSharedDesktopEnvironment({
    proxyUrl,
    current: store.values,
    forceUserEnv: true,
  });
  applySharedDesktopEnvironment(plan, store);
  restoreSharedDesktopEnvironment(plan, store);
  assert.equal(store.get(WS), 'ws://127.0.0.1:19999');
  assert.throws(
    () =>
      validateSharedDesktopEnvironmentPlan({
        ...plan,
        previous: { ...plan.previous, SECRET: 'x' },
        installed: { ...plan.installed, SECRET: 'x' },
      }),
    /INVALID_JOURNAL/,
  );
});
