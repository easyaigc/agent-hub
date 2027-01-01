import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPrivateFile,
  inspectWindowsCli,
  windowsPowerShellEnvironment,
  makePrivateDirectorySync,
  writePrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  windowsHostLauncherConfiguration,
} from '../packages/codex-adapter/dist/desktop-platform.js';
import {
  windowsHostScriptArgs,
  withWindowsProcessCreation,
} from '../packages/codex-adapter/dist/windows-process.js';

import {
  defaultWindowsSharedServiceConfigPath,
  discoverInstalledWindowsCodex,
  verifyWindowsDesktopSharedService,
} from '../packages/codex-adapter/dist/windows-shared-service.js';
import { inspectWindowsInstallation } from './windows-desktop-recovery.mjs';
import { applyProtectedHostEnvironment } from './windows-host-regular-layout.mjs';
import { routeRegularService } from './windows-host-regular-installed.mjs';
import { withoutRetiredWindowsResponses } from './windows-host-environment.mjs';
import { retireWindowsResponsesUrl } from './windows-response-suggestions-config.mjs';

if (process.platform !== 'win32') throw new Error('Use this service on native Windows');
const action = process.argv[2] ?? 'status';
if (!['preflight', 'start', 'stop', 'status', 'restart'].includes(action))
  throw new Error('Use preflight/start/stop/status/restart');
const repository = resolve(fileURLToPath(new URL('..', import.meta.url)));
const protectedDeployment = applyProtectedHostEnvironment(repository);
const regular = routeRegularService(repository, action);
if (protectedDeployment && !regular) throw new Error('Protected Host is not activated');
const directory = regular ? regular.state : join(repository, '.local/desktop-runtime');
const jobConfig = regular ? regular.configuration : join(directory, 'windows-host.json');
const desktopConfig = join(directory, 'windows-desktop.json');
const taskNode = protectedDeployment ? join(repository, 'bin/node.exe') : process.execPath;
if (regular) {
  assertPrivateFile(jobConfig);
  assertPrivateFile(join(directory, 'runtime.json'));
  const state = JSON.parse(readFileSync(join(directory, 'runtime.json'), 'utf8'));
  const config = JSON.parse(readFileSync(jobConfig, 'utf8'));
  if (
    state.hostId !== regular.hostId ||
    resolve(config.environment.HOST_AGENT_STATE_DIR).toLowerCase() !==
      resolve(directory).toLowerCase()
  )
    throw new Error('Regular Host identity changed');
}
const powershell = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32/WindowsPowerShell/v1.0/powershell.exe',
);
// Management must verify the configured transport before changing files or the Task.
// A shared executor does not own the legacy desktop IPC pipe.
async function inspectVerifiedSharedService(
  sharedUrl,
  sharedConfigPath,
  expectedTokenFile,
  configuredExecutable,
) {
  const shared = await verifyWindowsDesktopSharedService(sharedUrl, sharedConfigPath);
  const installed = discoverInstalledWindowsCodex(undefined, {
    configuredExecutable,
  });
  const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
  if (
    !same(installed.desktopExecutable, shared.desktopIdentity.executable) ||
    !same(installed.archivePath, shared.archivePath) ||
    installed.desktopSha256 !== shared.desktopIdentity.executableSha256 ||
    installed.cliSha256 !== shared.owner.executorSha256 ||
    inspectWindowsCli(shared.executable).sha256 !== installed.cliSha256 ||
    installed.asarSha256 !== shared.asarSha256 ||
    (expectedTokenFile && !same(expectedTokenFile, shared.tokenFile))
  )
    throw new Error('Shared desktop installation identity changed');
  return {
    identity: shared.desktopIdentity,
    archivePath: installed.archivePath,
    archive: { version: installed.desktopVersion },
    executable: shared.executable,
    sharedEnvironment: {
      CODEX_SHARED_SERVER_URL: sharedUrl,
      CODEX_SHARED_SERVER_TOKEN_FILE: shared.tokenFile,
      CODEX_WINDOWS_SHARED_SERVICE_CONFIG: sharedConfigPath,
    },
  };
}

async function inspectServiceInstallation() {
  let saved = {};
  if (existsSync(jobConfig)) {
    assertPrivateFile(jobConfig);
    saved = JSON.parse(readFileSync(jobConfig, 'utf8')).environment ?? {};
  }
  const configuredExecutable = process.env.CODEX_EXECUTABLE || saved.CODEX_EXECUTABLE;
  if (!Object.hasOwn(saved, 'CODEX_SHARED_SERVER_URL')) {
    try {
      return inspectWindowsInstallation(configuredExecutable);
    } catch (legacyError) {
      const sharedConfigPath =
        saved.CODEX_WINDOWS_SHARED_SERVICE_CONFIG || defaultWindowsSharedServiceConfigPath();
      if (!existsSync(sharedConfigPath)) throw legacyError;
      assertPrivateFile(sharedConfigPath);
      const sharedConfig = JSON.parse(readFileSync(sharedConfigPath, 'utf8'));
      if (typeof sharedConfig?.upstreamUrl !== 'string' || !sharedConfig.upstreamUrl)
        throw legacyError;
      return inspectVerifiedSharedService(
        sharedConfig.upstreamUrl,
        sharedConfigPath,
        undefined,
        configuredExecutable,
      );
    }
  }
  if (saved.CODEX_RUNTIME_MODE !== 'desktop-runtime' || !saved.CODEX_SHARED_SERVER_URL)
    throw new Error('Invalid shared desktop mode');
  const sharedConfigPath =
    saved.CODEX_WINDOWS_SHARED_SERVICE_CONFIG || defaultWindowsSharedServiceConfigPath();
  return inspectVerifiedSharedService(
    saved.CODEX_SHARED_SERVER_URL,
    sharedConfigPath,
    saved.CODEX_SHARED_SERVER_TOKEN_FILE,
    configuredExecutable,
  );
}
if (['preflight', 'start', 'restart'].includes(action)) {
  const { identity, archivePath, archive, executable, sharedEnvironment } =
    await inspectServiceInstallation();
  if (action === 'preflight') {
    console.log(
      JSON.stringify(
        {
          status: 'passed',
          platform: 'win32',
          desktopVersion: archive.version,
          versionPolicy: 'metadata-only',
          ...identity,
          cli: executable,
          productionVerified: false,
          acceptancePolicy: 'report-only',
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }
  makePrivateDirectorySync(directory);
  protectWindowsStateDirectory(directory);
  let desktop;
  if (existsSync(desktopConfig)) {
    assertPrivateFile(desktopConfig);
    desktop = JSON.parse(readFileSync(desktopConfig, 'utf8'));
    if (desktop.executable.toLowerCase() !== identity.executable.toLowerCase())
      console.warn('桌面安装已变化，使用已核对身份的实际安装继续；旧验收结果需复验。');
  } else {
    desktop = {
      executable: identity.executable,
      archive: archivePath,
      desktopVersion: archive.version,
    };
  }
  if (desktop.validationOnly)
    console.warn('已解除旧版 Windows 专用验收聊天限制，已有聊天按实际 owner 开放控制。');
  desktop.executable = identity.executable;
  desktop.archive = archivePath;
  desktop.validationOnly = false;
  // A test target is optional and only used by the acceptance script.
  if (process.env.DESKTOP_WINDOWS_TEST_THREAD_ID)
    desktop.validationThreadId = process.env.DESKTOP_WINDOWS_TEST_THREAD_ID;
  let previousConfiguration = {};
  let previous = {};
  if (existsSync(jobConfig)) {
    assertPrivateFile(jobConfig);
    previousConfiguration = JSON.parse(readFileSync(jobConfig, 'utf8'));
    await retireWindowsResponsesUrl(previousConfiguration.environment);
    previous = withoutRetiredWindowsResponses(previousConfiguration.environment);
  }
  // Compatibility default cwd only; original desktop projects own their paths.
  const root = process.env.HOST_AGENT_ROOT ?? previous.HOST_AGENT_ROOT ?? process.cwd();
  const environment = {
    ...previous,
    ...(sharedEnvironment ?? {}),
    CODEX_RUNTIME_MODE: 'desktop-runtime',
    CODEX_DESKTOP_VERSION: archive.version,
    CODEX_EXECUTABLE: executable,
    CODEX_DESKTOP_WINDOWS_CONFIG: desktopConfig,
    HOST_AGENT_ROOT: resolve(root),
    HOST_AGENT_STATE_DIR: directory,
    HOST_AGENT_NAME:
      process.env.HOST_AGENT_NAME ??
      (previous.HOST_AGENT_NAME === 'Windows Codex · 原桌面'
        ? '本机 Windows'
        : previous.HOST_AGENT_NAME) ??
      '本机 Windows',
    HOST_AGENT_PORT: process.env.HOST_AGENT_PORT ?? previous.HOST_AGENT_PORT ?? '8794',
  };
  if (process.env.HOST_NOTIFICATION_RELAY_URL !== undefined)
    environment.HOST_NOTIFICATION_RELAY_URL = process.env.HOST_NOTIFICATION_RELAY_URL;
  for (const key of [
    'HOST_AGENT_DISCOVERY',
    'HOST_AGENT_DISCOVERY_BIND',
    'HOST_AGENT_DISCOVERY_PORT',
    'HOST_AGENT_DISCOVERY_TLS_CERT',
    'HOST_AGENT_DISCOVERY_TLS_KEY',
    'HOST_AGENT_OPENSSL',
    'HOST_AGENT_HTTPS_ENDPOINTS',
    'HOST_RESPONSES_PROXY_ENABLED',
    'HOST_RESPONSES_PROXY_BIND',
    'HOST_RESPONSES_PROXY_PORT',
    'HOST_RESPONSES_PROXY_STATE_DIR',
    'HOST_RESPONSES_PROXY_TOKEN_FILE',
    'HOST_RESPONSES_PROXY_TLS_CERT',
    'HOST_RESPONSES_PROXY_TLS_KEY',
    'HOST_RESPONSES_PROXY_MODELS',
    'HOST_RESPONSES_PROXY_MAX_BYTES',
    'HOST_RESPONSES_PROXY_CONCURRENCY',
    'HOST_RESPONSES_PROXY_TIMEOUT_MS',
    'HOST_RESPONSES_PROXY_IMAGE_MODELS',
    'HOST_RESPONSES_PROXY_IMAGE_MAX_BYTES',
    'HOST_RESPONSES_PROXY_IMAGE_CONCURRENCY',
    'HOST_RESPONSES_PROXY_IMAGE_TIMEOUT_MS',
    'CODEX_DESKTOP_SUGGESTION_OBSERVER',
    'CODEX_DESKTOP_SUGGESTION_TRACE_ROOT',
    'CODEX_DESKTOP_TRACE_RETENTION',
    'CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG',
  ]) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  if (process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE !== undefined)
    environment.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE = process.env
      .HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE
      ? resolve(process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE)
      : '';
  if (process.env.CODEX_DESKTOP_CONTROLLER_CONFIG)
    environment.CODEX_DESKTOP_CONTROLLER_CONFIG = resolve(
      process.env.CODEX_DESKTOP_CONTROLLER_CONFIG,
    );
  if (process.env.CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG)
    environment.CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG = resolve(
      process.env.CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG,
    );
  if (protectedDeployment) {
    environment.CODEX_MANAGE_WINDOWS_NATIVE_STORAGE = 'profile-v1';
    environment.CODEX_DESKTOP_SUGGESTION_OBSERVER = '0';
    environment.CODEX_DESKTOP_TRACE_RETENTION = '0';
    delete environment.CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG;
  }
  writePrivateFileSync(desktopConfig, JSON.stringify(desktop, null, 2) + '\n', { mode: 0o600 });
  writePrivateFileSync(
    jobConfig,
    JSON.stringify({ ...previousConfiguration, environment }, null, 2) + '\n',
    { mode: 0o600 },
  );
  protectWindowsStateFile(desktopConfig);
  protectWindowsStateFile(jobConfig);
}
// The task enforces a total deadline; reserve time for PowerShell startup,
// one in-flight native operation and reporting an explicit failure.
const commandBudgetMs = ['stop', 'restart'].includes(action) ? 45_000 : 20_000;
const launcher = windowsHostLauncherConfiguration();
const result = withWindowsProcessCreation(commandBudgetMs + 15_000, (timeout) =>
  execFileSync(
    powershell,
    [
      ...windowsHostScriptArgs,
      join(repository, 'scripts/windows-host-task.ps1'),
      '-Action',
      action,
      '-NodePath',
      taskNode,
      '-LauncherPath',
      launcher.executable,
      '-LauncherRootsBase64',
      Buffer.from(JSON.stringify(launcher.roots)).toString('base64'),
      '-WorkerPath',
      join(repository, 'scripts/windows-desktop-worker.mjs'),
      '-ConfigPath',
      jobConfig,
      '-CommandBudgetMs',
      String(commandBudgetMs),
    ],
    {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout,
      windowsHide: true,
      env: windowsPowerShellEnvironment(),
    },
  ),
);
console.log(result.trim());
