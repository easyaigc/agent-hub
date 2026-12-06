import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertPrivateFile,
  makePrivateDirectorySync,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  renamePrivateFileSync,
  windowsPowerShellEnvironment,
} from '../packages/codex-adapter/dist/desktop-platform.js';
import {
  defaultWindowsSharedServiceDirectory,
  discoverInstalledWindowsCodex,
  verifyWindowsDesktopSharedService,
} from '../packages/codex-adapter/dist/windows-shared-service.js';
import {
  SHARED_DESKTOP_ENV_KEY,
  applySharedDesktopEnvironment,
  planSharedDesktopEnvironment,
  restoreSharedDesktopEnvironment,
  validateSharedDesktopEnvironmentPlan,
} from './windows-shared-desktop-migration.mjs';

export const WINDOWS_SHARED_DESKTOP_TASK_NAME = 'CodexManage Shared Desktop Service';
const ENV_KEY = SHARED_DESKTOP_ENV_KEY;

const powerShellExe = () =>
  join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );

function runPowerShell(command, timeout = 15_000) {
  return execFileSync(
    powerShellExe(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
    {
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env: windowsPowerShellEnvironment(),
    },
  ).trim();
}

function writePrivateAtomic(filePath, content) {
  const temporary = filePath + '.' + randomUUID() + '.tmp';
  let owned = false;
  try {
    const fd = openPrivateFileSync(temporary, 'wx', 0o600);
    owned = true;
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    protectWindowsStateFile(temporary);
    renamePrivateFileSync(temporary, filePath);
    owned = false;
  } finally {
    if (owned) {
      try {
        unlinkSync(temporary);
      } catch {
        /* ignore */
      }
    }
  }
}

function getUserEnvironmentValue(name) {
  try {
    return execFileSync(
      powerShellExe(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        fileURLToPath(new URL('./windows-shared-desktop-user-environment.ps1', import.meta.url)),
        '-Action',
        'Get',
        '-Name',
        name,
      ],
      {
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
        env: windowsPowerShellEnvironment(),
        stdio: 'pipe',
      },
    );
  } catch {
    throw new Error('SHARED_USER_ENV_READ_FAILED');
  }
}

function setUserEnvironmentValue(name, value, stateDir) {
  // Local paths can contain Unicode. Values stay in a private UTF-8 file, never
  // interpolated into PowerShell source or exposed on a process command line.
  const input = join(stateDir, 'environment-write-' + randomUUID() + '.json');
  try {
    writePrivateAtomic(input, JSON.stringify({ value }));
    execFileSync(
      powerShellExe(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        fileURLToPath(new URL('./windows-shared-desktop-user-environment.ps1', import.meta.url)),
        '-Name',
        name,
        '-ValueFile',
        input,
      ],
      {
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
        env: windowsPowerShellEnvironment(),
        stdio: 'pipe',
      },
    );
  } catch {
    throw new Error('SHARED_USER_ENV_WRITE_FAILED');
  } finally {
    if (existsSync(input)) unlinkSync(input);
  }
}

function getTaskStatus(taskName = WINDOWS_SHARED_DESKTOP_TASK_NAME) {
  const safeName = taskName.replaceAll("'", "''");
  const out = runPowerShell(`
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName '${safeName}' -ErrorAction SilentlyContinue
if ($null -eq $task) {
  @{ installed = $false; state = $null; enabled = $false; execute = $null; arguments = $null } | ConvertTo-Json -Compress
} else {
  @{
    installed = $true
    state = [string]$task.State
    enabled = [bool]$task.Settings.Enabled
    execute = if ($task.Actions.Count -gt 0) { [string]$task.Actions[0].Execute } else { $null }
    arguments = if ($task.Actions.Count -gt 0) { [string]$task.Actions[0].Arguments } else { $null }
  } | ConvertTo-Json -Compress
}
`);
  return JSON.parse(out);
}

function registerTask({ taskName, executePath, argumentsString, workingDirectory }) {
  const q = (v) => v.replaceAll("'", "''");
  runPowerShell(`
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$loginTrigger = New-ScheduledTaskTrigger -AtLogOn -User $sid
$recoveryTrigger = New-ScheduledTaskTrigger -Once -At ([datetime]::Now.AddMinutes(1)) -RepetitionInterval ([TimeSpan]::FromMinutes(1))
$recoveryTrigger.Repetition.StopAtDurationEnd = $false
$settings = New-ScheduledTaskSettingsSet -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval ([TimeSpan]::FromMinutes(1)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$action = New-ScheduledTaskAction -Execute '${q(executePath)}' -Argument '${q(argumentsString)}' -WorkingDirectory '${q(workingDirectory)}'
$existing = Get-ScheduledTask -TaskName '${q(taskName)}' -ErrorAction SilentlyContinue
$previousXml = if ($null -ne $existing) { Export-ScheduledTask -TaskName '${q(taskName)}' } else { $null }
try {
if ($null -eq $existing) {
  $principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
  $null = Register-ScheduledTask -TaskName '${q(taskName)}' -Action $action -Principal $principal -Trigger @($loginTrigger, $recoveryTrigger) -Settings $settings
} else {
  $null = Set-ScheduledTask -TaskName '${q(taskName)}' -Action $action -Trigger @($loginTrigger, $recoveryTrigger) -Settings $settings
}
$null = Enable-ScheduledTask -TaskName '${q(taskName)}'
} catch {
  $originalFailure = $_
  if ($null -ne $previousXml) {
    $null = Register-ScheduledTask -TaskName '${q(taskName)}' -Xml $previousXml -Force
  } else {
    $task = Get-ScheduledTask -TaskName '${q(taskName)}' -ErrorAction SilentlyContinue
    if ($null -ne $task) { Unregister-ScheduledTask -TaskName '${q(taskName)}' -Confirm:$false }
  }
  throw $originalFailure
}
`);
}

function stopServiceProcesses(ownerFile, taskName = WINDOWS_SHARED_DESKTOP_TASK_NAME) {
  const safeName = taskName.replaceAll("'", "''");
  runPowerShell(`
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName '${safeName}' -ErrorAction SilentlyContinue
if ($null -ne $task) {
  $null = Disable-ScheduledTask -TaskName '${safeName}'
  if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName '${safeName}' -ErrorAction SilentlyContinue }
}
exit 0
`);
  if (existsSync(ownerFile)) {
    try {
      assertPrivateFile(ownerFile);
      const owner = JSON.parse(readFileSync(ownerFile, 'utf8'));
      const pids = [owner.proxyPid, owner.executorPid].filter(
        (pid) => Number.isSafeInteger(pid) && pid > 1,
      );
      for (const pid of pids) {
        try {
          process.kill(pid);
        } catch {
          /* already exited */
        }
      }
    } catch {
      /* ignore invalid owner record during stop */
    }
  }
}

export async function windowsSharedDesktopEnvironment({
  state = defaultWindowsSharedServiceDirectory(),
  taskName = WINDOWS_SHARED_DESKTOP_TASK_NAME,
  environment,
} = {}) {
  const stateDir = resolve(state);
  const configFile = join(stateDir, 'config.json');
  const ownerFile = join(stateDir, 'service-owner.json');
  const tokenFile = join(stateDir, 'upstream-ws-token');
  const migrationFile = join(stateDir, 'environment-migration.json');
  const userEnvironment = environment ?? {
    get: getUserEnvironmentValue,
    set: (name, value) => setUserEnvironmentValue(name, value, stateDir),
  };

  function readPrivateText(path) {
    assertPrivateFile(path);
    if (statSync(path).size > 1024 * 1024) throw new Error('SHARED_ENV_FILE_TOO_LARGE');
    const text = readFileSync(path, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('SHARED_ENV_FILE_TOO_LARGE');
    return text;
  }

  function readMigration() {
    if (!existsSync(migrationFile)) return null;
    const record = JSON.parse(readPrivateText(migrationFile));
    if (
      record.format !== 'agent-hub-windows-shared-environment-v1' ||
      !['prepared', 'applied', 'disabled', 'failed'].includes(record.phase) ||
      !(record.configurationBefore === null || typeof record.configurationBefore === 'string') ||
      typeof record.installedConfiguration !== 'string'
    )
      throw new Error('SHARED_ENV_INVALID_JOURNAL');
    validateSharedDesktopEnvironmentPlan(record.plan);
    return record;
  }

  function saveMigration(record) {
    writePrivateAtomic(migrationFile, JSON.stringify(record, null, 2) + '\n');
  }

  function restoreConfiguration(record) {
    if (existsSync(configFile) && readPrivateText(configFile) === record.installedConfiguration) {
      if (record.configurationBefore === null) unlinkSync(configFile);
      else writePrivateAtomic(configFile, record.configurationBefore);
      return true;
    }
    return false;
  }

  function prepareMigration(proxyUrl, installedConfiguration, forceUserEnv) {
    if (userEnvironment.get('CODEX_APP_SERVER_FORCE_CLI') === '1')
      throw new Error('SHARED_ENV_PRESERVE_FORCE_CLI');
    const existing = readMigration();
    if (existing && existing.phase !== 'disabled') {
      if (existing.plan.installed[ENV_KEY] !== proxyUrl)
        throw new Error('SHARED_ENV_DISABLE_BEFORE_CHANGING_ROUTE');
      // Keep the original predecessor across repeated installs. Replacing this
      // with the current proxy route would destroy the rollback information.
      return { ...existing, installedConfiguration };
    }
    const current = Object.fromEntries(
      [ENV_KEY, 'CODEX_CLI_PATH', 'CODEX_APP_SERVER_FORCE_CLI'].map((name) => [
        name,
        userEnvironment.get(name),
      ]),
    );
    const expectedLauncher = join(stateDir, 'launcher.exe');
    let legacy;
    if (
      current.CODEX_CLI_PATH &&
      resolve(current.CODEX_CLI_PATH).toLowerCase() === expectedLauncher.toLowerCase()
    ) {
      const manifest = JSON.parse(readPrivateText(join(stateDir, 'installation.json')));
      assertPrivateFile(expectedLauncher);
      if (statSync(expectedLauncher).size > 16 * 1024 * 1024)
        throw new Error('SHARED_ENV_LEGACY_LAUNCHER_TOO_LARGE');
      legacy = {
        manifest,
        expectedLauncher,
        launcherSha256: createHash('sha256').update(readFileSync(expectedLauncher)).digest('hex'),
      };
    }
    return {
      format: 'agent-hub-windows-shared-environment-v1',
      phase: 'prepared',
      plan: planSharedDesktopEnvironment({ proxyUrl, current, legacy, forceUserEnv }),
      configurationBefore: existsSync(configFile) ? readPrivateText(configFile) : null,
      installedConfiguration,
    };
  }

  function readConfig() {
    if (!existsSync(configFile)) return null;
    assertPrivateFile(configFile);
    return JSON.parse(readFileSync(configFile, 'utf8'));
  }

  return {
    install({
      program = fileURLToPath(new URL('..', import.meta.url)),
      node,
      launcher,
      proxyPort = 18794,
      upstreamPort = 18795,
      codexHome = join(homedir(), '.codex'),
      setUserEnv = true,
      registerScheduledTask = true,
      forceUserEnv = false,
    } = {}) {
      const programDir = resolve(program);
      const serviceScript = join(programDir, 'scripts', 'windows-shared-desktop-service.mjs');
      if (!existsSync(serviceScript))
        throw new Error(`Shared desktop service script missing: ${serviceScript}`);
      const packagedNode = join(programDir, 'bin', 'node.exe');
      const nodeExecutable = resolve(
        node ?? (existsSync(packagedNode) ? packagedNode : process.execPath),
      );
      if (!existsSync(nodeExecutable))
        throw new Error(`Node executable missing: ${nodeExecutable}`);

      const installed = discoverInstalledWindowsCodex();
      makePrivateDirectorySync(stateDir);
      protectWindowsStateDirectory(stateDir);

      const proxyUrl = `ws://127.0.0.1:${proxyPort}`;
      const upstreamUrl = `ws://127.0.0.1:${upstreamPort}`;
      const configRecord = {
        schemaVersion: 1,
        proxyUrl,
        upstreamUrl,
        tokenFile,
        ownerFile,
        codexHome: resolve(codexHome),
      };
      const installedConfiguration = JSON.stringify(configRecord, null, 2) + '\n';
      const priorMigration = setUserEnv ? readMigration() : null;
      const migration = setUserEnv
        ? prepareMigration(proxyUrl, installedConfiguration, forceUserEnv)
        : null;
      const previousConfiguration = existsSync(configFile) ? readPrivateText(configFile) : null;
      if (
        !setUserEnv &&
        previousConfiguration &&
        JSON.parse(previousConfiguration).format === 'agent-hub-windows-shared-v1'
      )
        throw new Error('SHARED_ENV_LEGACY_REQUIRES_MIGRATION');
      // Persist recovery information before either configuration or registry
      // mutation. All validation above is read-only with respect to both.
      if (migration) saveMigration({ ...migration, phase: 'prepared' });
      let environmentUndo;
      try {
        writePrivateAtomic(configFile, installedConfiguration);
        if (migration)
          environmentUndo = applySharedDesktopEnvironment(migration.plan, userEnvironment);
        if (migration) saveMigration({ ...migration, phase: 'applied' });
        if (registerScheduledTask) {
          const serviceArgs = `"${serviceScript}" "${configFile}"`;
          const executePath = launcher ? resolve(launcher) : nodeExecutable;
          const argumentsString = launcher ? `"${nodeExecutable}" ${serviceArgs}` : serviceArgs;
          registerTask({
            taskName,
            executePath,
            argumentsString,
            workingDirectory: join(programDir, 'scripts'),
          });
        }
      } catch (error) {
        if (environmentUndo) restoreSharedDesktopEnvironment(environmentUndo, userEnvironment);
        if (existsSync(configFile) && readPrivateText(configFile) === installedConfiguration) {
          if (previousConfiguration === null) unlinkSync(configFile);
          else writePrivateAtomic(configFile, previousConfiguration);
        }
        if (migration) saveMigration(priorMigration ?? { ...migration, phase: 'prepared' });
        throw error;
      }

      return {
        installed: true,
        stateDir,
        configFile,
        proxyUrl,
        upstreamUrl,
        tokenFile,
        desktopVersion: installed.desktopVersion,
        desktopExecutable: installed.desktopExecutable,
        cliExecutable: installed.cliExecutable,
        userEnvConfigured: setUserEnv ? userEnvironment.get(ENV_KEY) === proxyUrl : false,
        legacyCliMigrated: Boolean(
          migration && Object.hasOwn(migration.plan.installed, 'CODEX_CLI_PATH'),
        ),
        taskRegistered: registerScheduledTask ? getTaskStatus(taskName).installed : false,
        desktopProcessesStarted: 0,
      };
    },

    async start() {
      const config = readConfig();
      if (!config) throw new Error('Shared desktop service is not installed');
      const safeName = taskName.replaceAll("'", "''");
      runPowerShell(`
$ErrorActionPreference = 'Stop'
$null = Enable-ScheduledTask -TaskName '${safeName}'
if ((Get-ScheduledTask -TaskName '${safeName}').State -ne 'Running') {
  Start-ScheduledTask -TaskName '${safeName}'
}
`);
      const deadline = Date.now() + 20_000;
      let lastError = null;
      while (Date.now() < deadline) {
        try {
          const verified = await verifyWindowsDesktopSharedService(config.upstreamUrl, configFile);
          return {
            started: true,
            proxyUrl: config.proxyUrl,
            upstreamUrl: config.upstreamUrl,
            executorPid: verified.owner.executorPid,
            proxyPid: verified.owner.proxyPid,
            desktopVersion: verified.version,
          };
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          await new Promise((done) => setTimeout(done, 400));
        }
      }
      throw new Error(`Shared desktop service did not verify in time: ${lastError}`);
    },

    stop() {
      stopServiceProcesses(ownerFile, taskName);
      return { stopped: true, task: getTaskStatus(taskName) };
    },

    async status() {
      const config = readConfig();
      const userEnv = userEnvironment.get(ENV_KEY);
      const task = getTaskStatus(taskName);
      let live = null;
      let liveError = null;
      if (config) {
        try {
          const verified = await verifyWindowsDesktopSharedService(config.upstreamUrl, configFile);
          live = {
            verified: true,
            proxyPid: verified.owner.proxyPid,
            executorPid: verified.owner.executorPid,
            desktopVersion: verified.version,
            executable: verified.executable,
            identityHash: verified.identityHash,
          };
        } catch (error) {
          liveError = error instanceof Error ? error.message : String(error);
        }
      }
      return {
        installed: Boolean(config),
        configFile,
        config,
        userEnv: userEnv || null,
        futureLaunchEnvironmentReady: Boolean(
          config &&
          userEnv === config.proxyUrl &&
          userEnvironment.get('CODEX_APP_SERVER_FORCE_CLI') !== '1',
        ),
        task,
        live,
        liveError,
      };
    },

    disable() {
      const config = readConfig();
      stopServiceProcesses(ownerFile, taskName);
      const safeName = taskName.replaceAll("'", "''");
      runPowerShell(`
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName '${safeName}' -ErrorAction SilentlyContinue
if ($null -ne $task) { Unregister-ScheduledTask -TaskName '${safeName}' -Confirm:$false }
exit 0
`);
      const migration = readMigration();
      let migrationRestored = false;
      if (migration && migration.phase !== 'disabled') {
        const restored = restoreSharedDesktopEnvironment(migration.plan, userEnvironment);
        if (restored.preserved.length === 0) {
          migrationRestored = restoreConfiguration(migration);
          saveMigration({ ...migration, phase: 'disabled' });
        }
      } else if (!migration && config && userEnvironment.get(ENV_KEY) === config.proxyUrl) {
        userEnvironment.set(ENV_KEY, null);
      }
      return {
        disabled: true,
        userEnvCleared: !userEnvironment.get(ENV_KEY),
        migrationRestored,
        task: getTaskStatus(taskName),
      };
    },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values, positionals } = parseArgs({
    options: {
      state: { type: 'string' },
      program: { type: 'string' },
      node: { type: 'string' },
      launcher: { type: 'string' },
      'proxy-port': { type: 'string' },
      'upstream-port': { type: 'string' },
      'codex-home': { type: 'string' },
      'no-user-env': { type: 'boolean', default: false },
      'no-task': { type: 'boolean', default: false },
      'force-user-env': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const action = positionals[0] ?? 'status';
  const env = await windowsSharedDesktopEnvironment({ state: values.state });
  let result;
  if (action === 'install') {
    result = env.install({
      program: values.program,
      node: values.node,
      launcher: values.launcher,
      proxyPort: values['proxy-port'] ? Number(values['proxy-port']) : 18794,
      upstreamPort: values['upstream-port'] ? Number(values['upstream-port']) : 18795,
      codexHome: values['codex-home'],
      setUserEnv: !values['no-user-env'],
      registerScheduledTask: !values['no-task'],
      forceUserEnv: values['force-user-env'],
    });
  } else if (action === 'start') {
    result = await env.start();
  } else if (action === 'stop') {
    result = env.stop();
  } else if (action === 'status') {
    result = await env.status();
  } else if (action === 'disable') {
    result = env.disable();
  } else {
    throw new Error(`Unsupported action: ${action}`);
  }
  console.log(JSON.stringify(result, null, 2));
}
