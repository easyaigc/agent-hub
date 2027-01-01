import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

export const WINDOWS_SHARED_DESKTOP_TASK_NAME = 'CodexManage Shared Desktop Service';
const ENV_KEY = 'CODEX_APP_SERVER_WS_URL';

const powerShellExe = () =>
  join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );

function runPowerShell(command, timeout = 15_000) {
  return execFileSync(powerShellExe(), ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    env: windowsPowerShellEnvironment(),
  }).trim();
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
  return runPowerShell(
    `[Environment]::GetEnvironmentVariable('${name.replaceAll("'", "''")}', 'User')`,
  );
}

function setUserEnvironmentValue(name, value) {
  const safeName = name.replaceAll("'", "''");
  const setCmd =
    value === null
      ? `[Environment]::SetEnvironmentVariable('${safeName}', $null, 'User')`
      : `[Environment]::SetEnvironmentVariable('${safeName}', '${value.replaceAll("'", "''")}', 'User')`;
  runPowerShell(`
$ErrorActionPreference = 'Stop'
${setCmd}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentHubEnvBroadcast {
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
}
'@
$out = [UIntPtr]::Zero
[void][AgentHubEnvBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$out)
`);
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
if ($null -eq $existing) {
  $principal = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
  $null = Register-ScheduledTask -TaskName '${q(taskName)}' -Action $action -Principal $principal -Trigger @($loginTrigger, $recoveryTrigger) -Settings $settings
} else {
  $null = Set-ScheduledTask -TaskName '${q(taskName)}' -Action $action -Trigger @($loginTrigger, $recoveryTrigger) -Settings $settings
}
$null = Enable-ScheduledTask -TaskName '${q(taskName)}'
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
} = {}) {
  const stateDir = resolve(state);
  const configFile = join(stateDir, 'config.json');
  const ownerFile = join(stateDir, 'service-owner.json');
  const tokenFile = join(stateDir, 'upstream-ws-token');

  function readConfig() {
    if (!existsSync(configFile)) return null;
    assertPrivateFile(configFile);
    return JSON.parse(readFileSync(configFile, 'utf8'));
  }

  return {
    // Change only the foreground user's existing shared-service action. Retain its
    // principal, triggers, launcher, user environment, ports and running owner.
    retargetProgram(program) {
      if (!readConfig()) return { installed: false };
      const task = getTaskStatus(taskName);
      if (!task.installed) return { installed: false };
      const script = join(program, 'scripts/windows-shared-desktop-service.mjs');
      const node = join(program, 'bin/node.exe');
      const args = /^("[^"]+" )?"([^"]+)" "([^"]+)"$/.exec(task.arguments ?? '');
      if (
        !args ||
        !/[\\/]scripts[\\/]windows-shared-desktop-service\.mjs$/i.test(args[2]) ||
        resolve(args[3]).toLowerCase() !== configFile.toLowerCase() ||
        !existsSync(script) ||
        !existsSync(node)
      )
        throw new Error('SHARED_TASK_CONFLICT');
      const execute = args[1] ? task.execute : node;
      const argumentsString =
        (args[1] ? '"' + node + '" ' : '') + '"' + script + '" "' + configFile + '"';
      if (task.execute === execute && task.arguments === argumentsString)
        return { installed: true, changed: false };
      const q = (v) => v.replaceAll("'", "''");
      runPowerShell(`
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskPath '\\' -TaskName '${q(taskName)}'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$owner = $task.Principal.UserId
if ($owner -ne $sid) { $owner = ([System.Security.Principal.NTAccount]$owner).Translate([System.Security.Principal.SecurityIdentifier]).Value }
if ($owner -ne $sid -or $task.Principal.RunLevel -ne 'Limited' -or $task.Actions.Count -ne 1 -or $task.Actions[0].Execute -cne '${q(task.execute)}' -or $task.Actions[0].Arguments -cne '${q(task.arguments)}') { throw 'SHARED_TASK_CONFLICT' }
$action = New-ScheduledTaskAction -Execute '${q(execute)}' -Argument '${q(argumentsString)}' -WorkingDirectory '${q(join(program, 'scripts'))}'
$null = Set-ScheduledTask -TaskPath '\\' -TaskName '${q(taskName)}' -Action $action
`);
      const after = getTaskStatus(taskName);
      if (
        after.execute !== execute ||
        after.arguments !== argumentsString ||
        after.enabled !== task.enabled
      )
        throw new Error('SHARED_TASK_NOT_CONFIRMED');
      return { installed: true, changed: true };
    },
    install({
      program = fileURLToPath(new URL('..', import.meta.url)),
      node,
      launcher,
      proxyPort = 18794,
      upstreamPort = 18795,
      codexHome = join(homedir(), '.codex'),
      configuredCliExecutable,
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

      const installed = discoverInstalledWindowsCodex(undefined, {
        configuredExecutable: configuredCliExecutable,
      });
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
        ...(configuredCliExecutable && !/[\\/]windowsapps[\\/]/i.test(configuredCliExecutable)
          ? { configuredCliExecutable: resolve(configuredCliExecutable) }
          : {}),
      };
      const hadConfigBefore = existsSync(configFile);
      writePrivateAtomic(configFile, JSON.stringify(configRecord, null, 2) + '\n');

      // Register the Scheduled Task BEFORE setting User CODEX_APP_SERVER_WS_URL so a
      // task registration failure never leaves a broken desktop WS URL behind.
      try {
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

        if (setUserEnv) {
          const currentEnv = getUserEnvironmentValue(ENV_KEY);
          if (currentEnv && currentEnv !== proxyUrl && !forceUserEnv)
            throw new Error(
              `Preserve existing ${ENV_KEY}=${currentEnv}; pass --force-user-env to overwrite`,
            );
          setUserEnvironmentValue(ENV_KEY, proxyUrl);
        }
      } catch (error) {
        if (!hadConfigBefore && existsSync(configFile)) {
          try {
            unlinkSync(configFile);
          } catch {
            /* best effort cleanup of newly created config */
          }
        }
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
        userEnvConfigured: setUserEnv ? getUserEnvironmentValue(ENV_KEY) === proxyUrl : false,
        taskRegistered: registerScheduledTask ? getTaskStatus(taskName).installed : false,
        desktopProcessesStarted: 0,
      };
    },

    enableUserEnv({ forceUserEnv = false } = {}) {
      const config = readConfig();
      if (!config?.proxyUrl) throw new Error('Shared desktop service is not installed');
      const currentEnv = getUserEnvironmentValue(ENV_KEY);
      if (currentEnv && currentEnv !== config.proxyUrl && !forceUserEnv) {
        throw new Error(
          `Preserve existing ${ENV_KEY}=${currentEnv}; pass --force-user-env to overwrite`,
        );
      }
      setUserEnvironmentValue(ENV_KEY, config.proxyUrl);
      return {
        proxyUrl: config.proxyUrl,
        userEnvConfigured: getUserEnvironmentValue(ENV_KEY) === config.proxyUrl,
      };
    },

    clearUserEnv() {
      const config = readConfig();
      const currentEnv = getUserEnvironmentValue(ENV_KEY);
      if (config && currentEnv === config.proxyUrl) {
        setUserEnvironmentValue(ENV_KEY, null);
      }
      return { userEnvCleared: !getUserEnvironmentValue(ENV_KEY) };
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
      const userEnv = getUserEnvironmentValue(ENV_KEY);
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
        futureLaunchEnvironmentReady: Boolean(config && userEnv === config.proxyUrl),
        task,
        live,
        liveError,
      };
    },

    disable({ removeConfig = false, clearUserEnv = true } = {}) {
      const config = readConfig();
      stopServiceProcesses(ownerFile, taskName);
      const safeName = taskName.replaceAll("'", "''");
      runPowerShell(`
$ErrorActionPreference = 'Stop'
$task = Get-ScheduledTask -TaskName '${safeName}' -ErrorAction SilentlyContinue
if ($null -ne $task) { Unregister-ScheduledTask -TaskName '${safeName}' -Confirm:$false }
`);
      if (clearUserEnv) {
        const currentEnv = getUserEnvironmentValue(ENV_KEY);
        if (config && currentEnv === config.proxyUrl) {
          setUserEnvironmentValue(ENV_KEY, null);
        }
      }
      if (removeConfig && existsSync(configFile)) {
        try {
          unlinkSync(configFile);
        } catch {
          /* best effort cleanup */
        }
      }
      return {
        disabled: true,
        userEnvCleared: !getUserEnvironmentValue(ENV_KEY),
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
