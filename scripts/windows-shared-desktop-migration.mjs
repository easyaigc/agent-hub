import { win32 } from 'node:path';

export const SHARED_DESKTOP_ENV_KEY = 'CODEX_APP_SERVER_WS_URL';
const CLI_KEY = 'CODEX_CLI_PATH';
const value = (v) => (v === undefined || v === '' ? null : v);
const samePath = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  win32.isAbsolute(a) &&
  win32.isAbsolute(b) &&
  win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();

/** Pure ownership decision; file ownership/digests are inspected locally by the installer. */
export function planSharedDesktopEnvironment({ proxyUrl, current, legacy, forceUserEnv = false }) {
  const url = new URL(proxyUrl);
  if (
    url.protocol !== 'ws:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  )
    throw new Error('SHARED_ENV_INVALID_PROXY');
  if (current.CODEX_APP_SERVER_FORCE_CLI === '1') throw new Error('SHARED_ENV_PRESERVE_FORCE_CLI');
  const previousWs = value(current[SHARED_DESKTOP_ENV_KEY]);
  if (previousWs && previousWs !== proxyUrl && !forceUserEnv)
    throw new Error('SHARED_ENV_PRESERVE_OTHER_WEBSOCKET');
  const plan = {
    schemaVersion: 1,
    previous: { [SHARED_DESKTOP_ENV_KEY]: previousWs },
    installed: { [SHARED_DESKTOP_ENV_KEY]: proxyUrl },
  };
  const cli = value(current[CLI_KEY]);
  if (cli && legacy && samePath(cli, legacy.expectedLauncher)) {
    const { manifest, launcherSha256 } = legacy;
    if (
      manifest?.format !== 'agent-hub-windows-shared-installation-v1' ||
      !samePath(manifest.launcher, legacy.expectedLauncher) ||
      !/^[a-f0-9]{64}$/i.test(launcherSha256 ?? '') ||
      manifest.launcherSha256?.toLowerCase() !== launcherSha256.toLowerCase() ||
      (value(manifest.previousOverride) !== null &&
        typeof manifest.previousOverride !== 'string') ||
      samePath(manifest.previousOverride, cli)
    )
      throw new Error('SHARED_ENV_LEGACY_OWNERSHIP_UNVERIFIED');
    // Rollback restores the exact prior launcher. Disabling the legacy override
    // restores its own predecessor; do not remove an unrelated tool's override.
    plan.previous[CLI_KEY] = cli;
    plan.installed[CLI_KEY] = value(manifest.previousOverride);
  }
  return plan;
}

export function validateSharedDesktopEnvironmentPlan(plan) {
  if (plan?.schemaVersion !== 1 || !plan.previous || !plan.installed)
    throw new Error('SHARED_ENV_INVALID_JOURNAL');
  const keys = Object.keys(plan.installed);
  if (
    !keys.includes(SHARED_DESKTOP_ENV_KEY) ||
    keys.length > 2 ||
    Object.keys(plan.previous).length !== keys.length ||
    keys.some(
      (key) =>
        ![SHARED_DESKTOP_ENV_KEY, CLI_KEY].includes(key) ||
        !Object.hasOwn(plan.previous, key) ||
        ![plan.previous[key], plan.installed[key]].every(
          (v) => v === null || typeof v === 'string',
        ),
    )
  )
    throw new Error('SHARED_ENV_INVALID_JOURNAL');
  planSharedDesktopEnvironment({ proxyUrl: plan.installed[SHARED_DESKTOP_ENV_KEY], current: {} });
  return plan;
}

/** Compare before writing, and compare again during rollback. Never log values. */
export function applySharedDesktopEnvironment(plan, store) {
  validateSharedDesktopEnvironmentPlan(plan);
  if (store.get('CODEX_APP_SERVER_FORCE_CLI') === '1')
    throw new Error('SHARED_ENV_PRESERVE_FORCE_CLI');
  const keys = Object.keys(plan.installed);
  const undo = { schemaVersion: 1, previous: {}, installed: { ...plan.installed } };
  for (const key of keys) {
    const current = value(store.get(key));
    if (current !== plan.previous[key] && current !== plan.installed[key])
      throw new Error('SHARED_ENV_CHANGED_SINCE_PREPARE');
    undo.previous[key] = current;
  }
  try {
    // Publish the WS route last; a partial failure cannot leave a new desktop
    // routed to the service while its legacy launcher is still selected.
    for (const key of [...keys].sort((a) => (a === SHARED_DESKTOP_ENV_KEY ? 1 : -1))) {
      const current = value(store.get(key));
      if (current !== plan.previous[key] && current !== plan.installed[key])
        throw new Error('SHARED_ENV_CHANGED_SINCE_PREPARE');
      if (current !== plan.installed[key]) store.set(key, plan.installed[key]);
      if (value(store.get(key)) !== plan.installed[key])
        throw new Error('SHARED_ENV_WRITE_NOT_CONFIRMED');
    }
  } catch (error) {
    restoreSharedDesktopEnvironment(undo, store);
    throw error;
  }
  return undo;
}

export function restoreSharedDesktopEnvironment(plan, store) {
  validateSharedDesktopEnvironmentPlan(plan);
  const ws = value(store.get(SHARED_DESKTOP_ENV_KEY));
  // The current route must still be this transaction's before/after value.
  // A later owner replacing it invalidates our authority over the CLI setting.
  if (ws !== plan.installed[SHARED_DESKTOP_ENV_KEY] && ws !== plan.previous[SHARED_DESKTOP_ENV_KEY])
    return { restored: [], preserved: Object.keys(plan.installed) };
  const result = { restored: [], preserved: [] };
  for (const key of Object.keys(plan.installed)) {
    const current = value(store.get(key));
    if (current === plan.installed[key] && current !== plan.previous[key]) {
      store.set(key, plan.previous[key]);
      if (value(store.get(key)) !== plan.previous[key])
        throw new Error('SHARED_ENV_RESTORE_NOT_CONFIRMED');
      result.restored.push(key);
    } else if (current !== plan.previous[key]) result.preserved.push(key);
  }
  return result;
}
