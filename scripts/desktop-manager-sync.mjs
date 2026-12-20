import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  applyMacOsHostLifecycle,
  computeConfigDigest,
  DEFAULT_MACOS_HOST_LABEL,
  HOST_PROGRAM_CONFIRMATION_MS,
  HostLocalAdminClient,
  inspectHostInstallation,
  installMacOsHostRuntime,
  uninstallMacOsHostLifecycle,
  writeAtomicPrivateFile,
} from '../packages/service-runtime/dist/index.js';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const hostDist = (program) => join(program, 'apps/host-agent/dist');
const managedRegistration = 'agent-hub-machine-v2';

function checkOwned(path, directory = false) {
  const st = lstatSync(path);
  if (
    !(directory ? st.isDirectory() : st.isFile()) ||
    (process.getuid && st.uid !== process.getuid())
  )
    throw new Error('MANAGED_PATH_CONFLICT');
}

// External configuration is shared with Antigravity. Never chmod its parent or
// merge an unreadable configuration as though it were empty.
function updateJson(path, previous, next) {
  if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
  checkOwned(dirname(path), true);
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    if (previous) {
      checkOwned(path);
      if (JSON.stringify(readJson(path)) !== JSON.stringify(previous))
        throw new Error('BRIDGE_CONFIG_CHANGED');
    } else if (existsSync(path)) throw new Error('BRIDGE_CONFIG_CHANGED');
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

// The pre-management Sidecar could only dispatch ordinary messages. A handoff
// must not turn its orphaned requests into new work when Antigravity reopens.
function holdLegacyRequests(entry, spool, hostId) {
  if (!hostId || !existsSync(entry) || !existsSync(spool)) return;
  checkOwned(entry);
  const source = readFileSync(entry, 'utf8');
  if (!source.includes('function dispatch()') || !source.includes('heartbeat.json')) return;
  checkOwned(spool, true);
  for (const [name, handler] of [
    ['thread-creations', 'dispatchThreadCreations'],
    ['chat-actions', 'dispatchChatActions'],
  ]) {
    const root = join(spool, name);
    if (source.includes(handler) || !existsSync(root)) continue;
    checkOwned(root, true);
    for (const item of readdirSync(root, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const dir = join(root, item.name);
      const request = join(dir, 'request.json');
      if (
        !existsSync(request) ||
        ['result.json', 'claim', 'migration-hold'].some((f) => existsSync(join(dir, f)))
      )
        continue;
      checkOwned(dir, true);
      checkOwned(request);
      const record = readJson(request);
      if (record.clientOperationId === item.name && record.hostId === hostId)
        mkdirSync(join(dir, 'migration-hold'), { mode: 0o700 });
    }
  }
}

export function synchronizeAntigravity({
  home = homedir(),
  program,
  binding,
  node,
  hostId,
  uninstall = false,
  inspectOnly = false,
}) {
  if (!binding || !existsSync(binding)) return;
  checkOwned(binding);
  const spec = readJson(binding);
  if (!isAbsolute(spec.directory)) throw new Error('BRIDGE_CONFIG_INVALID');
  if (spec.mode !== 'machine-v2' && (spec.conversationId || spec.workspace)) return;
  const config = spec.projectConfigRoot
    ? dirname(spec.projectConfigRoot)
    : spec.dataRoot
      ? join(dirname(spec.dataRoot), 'config')
      : join(home, '.gemini/config');
  if (!isAbsolute(config)) throw new Error('BRIDGE_CONFIG_INVALID');
  const dir = join(config, 'sidecars', managedRegistration);
  const file = join(dir, 'sidecar.json');
  const retired = join(dir, 'sidecar.json.disabled-by-agent-hub');
  if (uninstall && !existsSync(file)) return;
  if (inspectOnly && !existsSync(dir)) return;
  for (const parent of [config, dirname(dir), dir]) {
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
    checkOwned(parent, true);
  }
  const current = existsSync(file) ? file : existsSync(retired) ? retired : null;
  if (current) checkOwned(current);
  const previous = current ? readJson(current) : null;
  if (
    previous &&
    (!Array.isArray(previous.args) ||
      previous.args.length !== 2 ||
      !isAbsolute(previous.args[0]) ||
      !/[\\/]antigravity[\\/]sidecar-entry\.js$/.test(previous.args[0]) ||
      !isAbsolute(previous.args[1]) ||
      resolve(previous.args[1]) !== resolve(binding) ||
      !/^node(?:\.exe)?$/i.test(basename(previous.command)))
  )
    throw new Error('BRIDGE_CONFIG_CONFLICT');
  const nextEntry = join(hostDist(program), 'antigravity/sidecar-entry.js');
  const nextHook = join(dirname(nextEntry), 'hook-entry.js');
  if (!uninstall) {
    checkOwned(nextEntry);
    checkOwned(nextHook);
  }
  if (uninstall && existsSync(retired)) throw new Error('BRIDGE_CONFIG_CONFLICT');
  if (!inspectOnly && !uninstall && previous && previous.args[0] !== nextEntry)
    holdLegacyRequests(previous.args[0], spec.directory, hostId);
  const hooksFile = join(config, 'hooks.json');
  if (existsSync(hooksFile)) {
    checkOwned(hooksFile);
    const hooks = readJson(hooksFile);
    const key = 'agent-hub-antigravity';
    const group = hooks[key];
    if (group && previous) {
      const updated = structuredClone(hooks);
      const oldHook = join(dirname(previous.args[0]), 'hook-entry.js');
      const oldCommand = '"' + previous.command + '" "' + oldHook + '" "' + binding + '"';
      const newCommand = '"' + node + '" "' + nextHook + '" "' + binding + '"';
      for (const name of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
        const entries = group[name];
        if (!Array.isArray(entries)) continue;
        updated[key][name] = entries.flatMap((item) => {
          if (item.command !== oldCommand) return [item];
          return uninstall ? [] : [{ ...item, command: newCommand }];
        });
        if (!updated[key][name].length) delete updated[key][name];
      }
      if (Object.keys(updated[key]).every((name) => name === 'enabled')) delete updated[key];
      if (!inspectOnly) updateJson(hooksFile, hooks, updated);
    }
  }
  if (inspectOnly) return;
  if (uninstall) {
    renameSync(file, retired);
    return;
  }
  const next = {
    ...(previous ?? { display_name: 'Agent Hub', restart_policy: 'always' }),
    command: node,
    args: [nextEntry, binding],
  };
  updateJson(current ?? file, previous, next);
  if (current === retired) renameSync(retired, file);
}

function plist(path) {
  return JSON.parse(
    execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path], { encoding: 'utf8' }),
  );
}

async function hostMatches(snap, program) {
  if (!snap.localAdminEndpoint) return false;
  try {
    const health = await new HostLocalAdminClient(snap.localAdminEndpoint).health();
    return (
      health.hostId === snap.hostId &&
      health.runtimeDirectory === hostDist(program) &&
      (!snap.pid || health.pid === snap.pid)
    );
  } catch {
    return false;
  }
}

async function verifyStarted(stateDir, program, hostId) {
  const deadline = Date.now() + HOST_PROGRAM_CONFIRMATION_MS;
  do {
    const snap = inspectHostInstallation({ stateDir });
    if (snap.hostId === hostId && (await hostMatches(snap, program))) return;
    await delay(300);
  } while (Date.now() < deadline);
  throw new Error('HOST_PROGRAM_NOT_CONFIRMED');
}

export async function macSync(
  options,
  program,
  snap,
  {
    home = homedir(),
    launchctl,
    confirm = verifyStarted,
    matches = hostMatches,
    reportShared = () => {},
  } = {},
) {
  const { stateDir, action } = options;
  // The shared environment owns its own registration. Even a Host with
  // divergent legacy plists can safely repair this independent login path.
  if (action === 'sync' || action === 'install') {
    const { sharedDesktopEnvironment } = await import('./desktop-shared-environment.mjs');
    sharedDesktopEnvironment({ home, run: launchctl?.run?.bind(launchctl) }).ensureLoginRecovery();
  }
  const serviceLabel = DEFAULT_MACOS_HOST_LABEL;
  const privateFile = join(stateDir, 'host-agent.plist');
  const loginAgentsDir = join(home, 'Library/LaunchAgents');
  const lifecycle = { stateDir, loginAgentsDir, launchctl, homeDir: home };
  const login = join(loginAgentsDir, serviceLabel + '.plist');
  const files = [privateFile, login];
  const before = computeConfigDigest(files);
  const retained = join(stateDir, 'host-agent.plist.disabled-by-agent-hub');
  const original =
    files.find((f) => existsSync(f)) ??
    (action === 'install' && existsSync(retained) ? retained : undefined);
  if (original) checkOwned(original);
  if (existsSync(join(stateDir, 'runtime.json')) && !snap.hostId)
    throw new Error('HOST_ID_UNCONFIRMED');
  if (files.every((f) => existsSync(f)) && digest(privateFile) !== digest(login))
    throw new Error('HOST_REGISTRATION_CONFLICT');
  const definition = original ? plist(original) : null;
  const env = definition?.EnvironmentVariables;
  if (
    definition &&
    (definition.Label !== serviceLabel ||
      env?.HOST_AGENT_STATE_DIR !== stateDir ||
      definition.ProgramArguments?.length !== 2 ||
      basename(definition.ProgramArguments[1]) !== 'runtime-entry.js' ||
      env.CODEX_RUNTIME_MODE !== 'desktop-runtime' ||
      !snap.hostId)
  )
    throw new Error('HOST_REGISTRATION_CONFLICT');
  const node =
    definition && existsSync(definition.ProgramArguments[0])
      ? definition.ProgramArguments[0]
      : process.execPath;
  const binding =
    env?.HOST_ANTIGRAVITY_BINDING_FILE ??
    join(home, '.config/agent-hub/antigravity-machine-v2.json');
  const bridge = { program, node, binding, home, hostId: snap.hostId };
  synchronizeAntigravity({ ...bridge, inspectOnly: true });
  if (action === 'uninstall') {
    if (!original) throw new Error('HOST_REGISTRATION_CONFLICT');
    if (!options.purgeState) writeAtomicPrivateFile(retained, readFileSync(original));
    synchronizeAntigravity({ ...bridge, uninstall: true });
    try {
      return uninstallMacOsHostLifecycle({ ...lifecycle, purgeState: options.purgeState }).receipt;
    } catch (error) {
      if (existsSync(privateFile)) synchronizeAntigravity(bridge);
      throw error;
    }
  }
  if (!definition) {
    if (snap.installed || action !== 'install') throw new Error('HOST_REGISTRATION_CONFLICT');
    const installed = installMacOsHostRuntime({
      ...lifecycle,
      managedProgramDir: program,
      nodePath: node,
      loginAutostartPreference: options.loginAutostartPreference,
      hostName: options.hostName,
    });
    const fresh = inspectHostInstallation({ ...lifecycle });
    if (!fresh.hostId) throw new Error('HOST_ID_UNCONFIRMED');
    await confirm(stateDir, program, fresh.hostId);
    synchronizeAntigravity(bridge);
    return installed.receipt;
  }
  const desiredListening = action === 'install' || snap.intent.desiredListening;
  const loginAutostartPreference =
    action === 'install' ? options.loginAutostartPreference : snap.intent.loginAutostartPreference;
  const entry = join(hostDist(program), 'runtime-entry.js');
  const previousEntry = definition.ProgramArguments[1];
  const changeBinding = !env.HOST_ANTIGRAVITY_BINDING_FILE && existsSync(binding);
  if (changeBinding) env.HOST_ANTIGRAVITY_BINDING_FILE = binding;
  const reloadProgram =
    definition.ProgramArguments[0] !== node ||
    previousEntry !== entry ||
    changeBinding ||
    (desiredListening && !(await matches(snap, program)));
  const { desktopRuntimeBundleStatus, upgradeDesktopRuntime } =
    await import('./desktop-runtime-upgrade.mjs');
  const hasShared = Boolean(
    env.CODEX_SHARED_SERVER_URL || env.CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG,
  );
  const sharedStatus = hasShared
    ? desktopRuntimeBundleStatus({ entryPath: entry, environment: env })
    : undefined;
  const upgradeShared = hasShared && !sharedStatus.componentsConfiguredTogether;
  const migrateShared = () => {
    if (hasShared)
      reportShared(
        upgradeShared ? upgradeDesktopRuntime({ program, environment: env }) : sharedStatus,
      );
  };
  if (!reloadProgram && action === 'sync') {
    migrateShared();
    synchronizeAntigravity(bridge);
    return;
  }
  const previous = readFileSync(original, 'utf8');
  definition.ProgramArguments = [node, entry];
  definition.WorkingDirectory = program;
  const plistContent = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '--', '-'], {
    input: JSON.stringify(definition),
    encoding: 'utf8',
  });
  let applied;
  try {
    applied = applyMacOsHostLifecycle({
      ...lifecycle,
      desiredListening,
      loginAutostartPreference,
      expectedConfigDigest: before,
      plistContent,
      reloadProgram,
    });
    if (desiredListening) await confirm(stateDir, program, snap.hostId);
    migrateShared();
    synchronizeAntigravity(bridge);
    return applied.receipt;
  } catch (error) {
    // A failed bootstrap may have written the plist before it could return a receipt.
    // Only restore our own exact bytes, never overwrite a newer registration.
    const ours =
      existsSync(privateFile) &&
      readFileSync(privateFile, 'utf8') === plistContent &&
      (!existsSync(login) || readFileSync(login, 'utf8') === plistContent);
    if (ours && original === retained) {
      uninstallMacOsHostLifecycle({ ...lifecycle, purgeState: false });
    } else if (
      ours &&
      previousEntry !== entry &&
      existsSync(previousEntry) &&
      error.code !== 'LIFECYCLE_CONFLICT'
    ) {
      applyMacOsHostLifecycle({
        ...lifecycle,
        desiredListening: snap.intent.desiredListening,
        loginAutostartPreference: snap.intent.loginAutostartPreference,
        expectedConfigDigest: applied?.receipt.afterDigest ?? computeConfigDigest(files),
        plistContent: previous,
        reloadProgram: true,
      });
      if (
        upgradeShared &&
        desktopRuntimeBundleStatus({ entryPath: entry, environment: env })
          .componentsConfiguredTogether
      ) {
        upgradeDesktopRuntime({
          program: dirname(dirname(dirname(dirname(previousEntry)))),
          environment: env,
        });
      }
    }
    throw error;
  }
}

async function windowsSync(options, source, snap) {
  const { verifyManagerRuntime } = await import('./windows-host-regular-runtime.mjs');
  verifyManagerRuntime(source, options.windowsRuntimeSha256);
  const { readRegularServiceRoute } = await import('./windows-host-regular-installed.mjs');
  const readCurrent = () => {
    const installation = readRegularServiceRoute(source);
    if (!installation) throw new Error('WINDOWS_PROTECTED_INSTALL_REQUIRED');
    const { route, pointer } = installation;
    const bytes = readFileSync(pointer);
    if (createHash('sha256').update(bytes).digest('hex') !== route.pointerSha256)
      throw new Error('HOST_REGISTRATION_CONFLICT');
    const info = JSON.parse(bytes);
    if (
      resolve(info.configuration).toLowerCase() !==
      join(dirname(pointer), 'instances', route.hostId, 'windows-host.json').toLowerCase()
    )
      throw new Error('HOST_REGISTRATION_CONFLICT');
    return info;
  };
  const current = readCurrent();
  if (
    current.format !== 'windows-host-regular-installation-v1' ||
    current.hostId !== snap.hostId ||
    resolve(current.state) !== resolve(options.stateDir)
  )
    throw new Error('HOST_REGISTRATION_CONFLICT');
  if (current.runtimeSha256 !== options.windowsRuntimeSha256) {
    if (!snap.running || !snap.intent.desiredListening) throw new Error('WINDOWS_HOST_STOPPED');
    const { prepareRegularUpgrade, applyRegularUpgrade } =
      await import('./windows-host-regular-upgrade.mjs');
    const launcherPath = execFileSync(
      join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$s=New-Object -ComObject Schedule.Service;$s.Connect();$a=$s.GetFolder('\\').GetTask('CodexManage Host Agent').Definition.Actions;if($a.Count -ne 1){exit 1};[Console]::OutputEncoding=[Text.Encoding]::UTF8;$a.Item(1).Path",
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    if (basename(launcherPath).toLowerCase() !== 'host-launcher.exe')
      throw new Error('WINDOWS_LAUNCHER_INVALID');
    const plan = prepareRegularUpgrade({
      source,
      runtimeSha256: options.windowsRuntimeSha256,
      launcherPath,
      launcherSha256: digest(launcherPath),
    });
    await applyRegularUpgrade(plan.directory);
  }
  const active = readCurrent();
  if (active.runtimeSha256 !== options.windowsRuntimeSha256 || active.hostId !== current.hostId)
    throw new Error('HOST_PROGRAM_NOT_CONFIRMED');
  const { windowsSharedDesktopEnvironment } =
    await import('./windows-shared-desktop-environment.mjs');
  const shared = await windowsSharedDesktopEnvironment();
  shared.retargetProgram(active.program);
  const binding =
    readJson(active.configuration).environment.HOST_ANTIGRAVITY_BINDING_FILE ??
    join(homedir(), '.config/agent-hub/antigravity-machine-v2/antigravity-machine-v2.json');
  synchronizeAntigravity({
    program: active.program,
    node: join(active.program, 'bin/node.exe'),
    binding,
    hostId: active.hostId,
  });
  if (snap.running) await verifyStarted(options.stateDir, active.program, snap.hostId);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const program = realpathSync(join(import.meta.dirname, '..'));
  try {
    const options = JSON.parse(readFileSync(0, 'utf8'));
    const snap = inspectHostInstallation({ stateDir: options.stateDir });
    if (!['sync', 'install', 'uninstall'].includes(options.action))
      throw new Error('INVALID_ACTION');
    let reopenCodex = false;
    const receipt =
      process.platform === 'win32'
        ? await windowsSync(options, program, snap)
        : await macSync(options, program, snap, {
            reportShared: (status) => {
              reopenCodex = status.normalDesktopReopenRequired === true;
            },
          });
    console.log(JSON.stringify({ ok: true, receipt, reopenCodex }));
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error.message) ? error.message : 'HOST_MANAGER_SYNC_FAILED';
    console.log(JSON.stringify({ ok: false, code }));
    process.exitCode = 1;
  }
}
