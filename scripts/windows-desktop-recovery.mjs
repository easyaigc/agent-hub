import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  assertPrivateFile,
  inspectWindowsInstallation,
  writePrivateFileSync,
  renamePrivateFileSync,
  protectWindowsStateFile,
} from '../packages/codex-adapter/dist/desktop-platform.js';
import {
  defaultWindowsSharedServiceConfigPath,
  verifyWindowsDesktopSharedService,
} from '../packages/codex-adapter/dist/windows-shared-service.js';

const failure = (code) =>
  Object.assign(new Error('Windows desktop configuration unavailable'), { code });
const readPrivate = (file) => {
  assertPrivateFile(file);
  return JSON.parse(readFileSync(file, 'utf8'));
};

// Startup and runtime reconnection use the same bounded native trust checks.
export {
  discoverWindowsDesktopCli,
  inspectWindowsInstallation,
} from '../packages/codex-adapter/dist/desktop-platform.js';

function publishPrivate(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  let owned = false;
  try {
    writePrivateFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    owned = true;
    protectWindowsStateFile(temporary);
    renamePrivateFileSync(temporary, file);
    owned = false;
  } finally {
    if (owned) unlinkSync(temporary);
  }
}

/** Called only before a worker owns runtime state or accepts commands. */
export function refreshWindowsHostConfiguration(file, { persist = true } = {}) {
  const configuration = readPrivate(file);
  const environment = configuration.environment;
  if (
    environment?.CODEX_RUNTIME_MODE !== 'desktop-runtime' ||
    typeof environment.CODEX_DESKTOP_WINDOWS_CONFIG !== 'string'
  )
    throw failure('WINDOWS_HOST_CONFIG_INVALID');
  const desktopPath = environment.CODEX_DESKTOP_WINDOWS_CONFIG;
  const desktop = readPrivate(desktopPath);
  const installed = inspectWindowsInstallation(environment.CODEX_EXECUTABLE);
  const refreshedDesktop = {
    ...desktop,
    executable: installed.identity.executable,
    archive: installed.archivePath,
    desktopVersion: installed.archive.version,
  };
  const refreshed = {
    ...configuration,
    environment: {
      ...environment,
      CODEX_EXECUTABLE: installed.executable,
      CODEX_DESKTOP_VERSION: installed.archive.version,
    },
  };
  const desktopChanged = JSON.stringify(desktop) !== JSON.stringify(refreshedDesktop);
  const hostChanged = JSON.stringify(configuration) !== JSON.stringify(refreshed);
  // Publish the desktop first. An interrupted pair is repaired idempotently on
  // the next startup, before any model input or runtime state writer exists.
  if (persist && desktopChanged) publishPrivate(desktopPath, refreshedDesktop);
  if (persist && hostChanged) publishPrivate(file, refreshed);
  return { configuration: refreshed, changed: persist ? desktopChanged || hostChanged : false };
}

function isRegularUpgradeLockActive() {
  return existsSync(join(homedir(), '.config/agent-hub/windows-host-v1/upgrades/active.json'));
}

async function adoptVerifiedWindowsSharedService(
  file,
  configuration,
  environment,
  sharedConfigPath = environment.CODEX_WINDOWS_SHARED_SERVICE_CONFIG ||
    defaultWindowsSharedServiceConfigPath(),
  { persist = !isRegularUpgradeLockActive() } = {},
) {
  if (!sharedConfigPath || !existsSync(sharedConfigPath)) return null;
  let sharedConfig;
  try {
    sharedConfig = readPrivate(sharedConfigPath);
  } catch {
    return null;
  }
  if (typeof sharedConfig?.upstreamUrl !== 'string' || !sharedConfig.upstreamUrl) return null;
  const userWsUrl = process.env.CODEX_APP_SERVER_WS_URL?.trim();
  if (userWsUrl && sharedConfig.proxyUrl && userWsUrl !== sharedConfig.proxyUrl) return null;
  let verified;
  try {
    verified = await verifyWindowsDesktopSharedService(sharedConfig.upstreamUrl, sharedConfigPath);
  } catch {
    return null;
  }
  let desktopChanged = false;
  if (persist && typeof environment.CODEX_DESKTOP_WINDOWS_CONFIG === 'string') {
    try {
      const desktopPath = environment.CODEX_DESKTOP_WINDOWS_CONFIG;
      const desktop = existsSync(desktopPath) ? readPrivate(desktopPath) : {};
      const refreshedDesktop = {
        ...desktop,
        executable: verified.desktopIdentity.executable,
        archive: verified.archivePath,
        desktopVersion: verified.version,
      };
      if (JSON.stringify(desktop) !== JSON.stringify(refreshedDesktop)) {
        publishPrivate(desktopPath, refreshedDesktop);
        desktopChanged = true;
      }
    } catch {
      /* Preserve optional legacy desktop metadata file if absent. */
    }
  }
  const refreshed = {
    ...configuration,
    environment: {
      ...environment,
      CODEX_SHARED_SERVER_URL: sharedConfig.upstreamUrl,
      CODEX_SHARED_SERVER_TOKEN_FILE: verified.tokenFile,
      CODEX_WINDOWS_SHARED_SERVICE_CONFIG: sharedConfigPath,
      CODEX_EXECUTABLE: verified.executable,
      CODEX_DESKTOP_VERSION: verified.version,
    },
  };
  const hostChanged = JSON.stringify(configuration) !== JSON.stringify(refreshed);
  if (persist && hostChanged) publishPrivate(file, refreshed);
  return { configuration: refreshed, changed: persist ? desktopChanged || hostChanged : false };
}

/** Async startup refresh supporting Windows shared desktop WebSocket mode and legacy IPC. */
export async function refreshWindowsHostConfigurationAsync(file) {
  const configuration = readPrivate(file);
  const environment = configuration.environment;
  if (environment?.CODEX_RUNTIME_MODE !== 'desktop-runtime')
    throw failure('WINDOWS_HOST_CONFIG_INVALID');
  const upgradeLockActive = isRegularUpgradeLockActive();
  if (!environment.CODEX_SHARED_SERVER_URL) {
    // Fresh standalone Windows Host installs may start before Codex desktop is installed.
    if (typeof environment.CODEX_DESKTOP_WINDOWS_CONFIG !== 'string') {
      const adopted = await adoptVerifiedWindowsSharedService(
        file,
        configuration,
        environment,
        undefined,
        { persist: !upgradeLockActive },
      );
      return adopted ?? { configuration, changed: false };
    }
    try {
      return refreshWindowsHostConfiguration(file, { persist: !upgradeLockActive });
    } catch (legacyError) {
      // Modern MSIX OpenAI.Codex (26.1218+) no longer exposes legacy \\.\pipe\codex-ipc;
      // seamlessly adopt the verified Windows shared desktop service when present.
      const adopted = await adoptVerifiedWindowsSharedService(
        file,
        configuration,
        environment,
        undefined,
        { persist: !upgradeLockActive },
      );
      if (adopted) return adopted;
      // During an active protected upgrade, allow the standalone Host HTTP server to boot
      // so upgrade health checks complete and release the lock before wiring shared desktop.
      if (upgradeLockActive) return { configuration, changed: false };
      throw legacyError;
    }
  }
  let verified;
  try {
    verified = await verifyWindowsDesktopSharedService(
      environment.CODEX_SHARED_SERVER_URL,
      environment.CODEX_WINDOWS_SHARED_SERVICE_CONFIG,
    );
  } catch {
    // Allow Host Agent to boot in degraded mode and auto-recover once the shared
    // desktop service comes online (e.g. concurrent logon tasks).
    return { configuration, changed: false };
  }
  let desktopChanged = false;
  if (!upgradeLockActive && typeof environment.CODEX_DESKTOP_WINDOWS_CONFIG === 'string') {
    try {
      const desktopPath = environment.CODEX_DESKTOP_WINDOWS_CONFIG;
      const desktop = readPrivate(desktopPath);
      const refreshedDesktop = {
        ...desktop,
        executable: verified.desktopIdentity.executable,
        archive: verified.archivePath,
        desktopVersion: verified.version,
      };
      if (JSON.stringify(desktop) !== JSON.stringify(refreshedDesktop)) {
        publishPrivate(desktopPath, refreshedDesktop);
        desktopChanged = true;
      }
    } catch {
      /* Preserve optional legacy desktop metadata file if absent. */
    }
  }
  const refreshed = {
    ...configuration,
    environment: {
      ...environment,
      CODEX_EXECUTABLE: verified.executable,
      CODEX_DESKTOP_VERSION: verified.version,
      CODEX_SHARED_SERVER_TOKEN_FILE: verified.tokenFile,
    },
  };
  const hostChanged = JSON.stringify(configuration) !== JSON.stringify(refreshed);
  if (!upgradeLockActive && hostChanged) publishPrivate(file, refreshed);
  return {
    configuration: refreshed,
    changed: upgradeLockActive ? false : desktopChanged || hostChanged,
  };
}
