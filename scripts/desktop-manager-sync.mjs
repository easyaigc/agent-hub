import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { privateStateNativeDiagnostics } from '../packages/codex-adapter/dist/desktop-private-state-native.js';
import {
  isWindowsScriptBlocked,
  windowsHostScriptArgs,
} from '../packages/codex-adapter/dist/windows-process.js';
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
  writeHostLifecycleIntent,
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
    execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalValue(value[key]);
    }
    return out;
  }
  return value;
}

function isValidHostPlist(def, serviceLabel, stateDir) {
  const env = def?.EnvironmentVariables;
  return Boolean(
    def &&
    typeof def === 'object' &&
    def.Label === serviceLabel &&
    env?.HOST_AGENT_STATE_DIR === stateDir &&
    Array.isArray(def.ProgramArguments) &&
    def.ProgramArguments.length === 2 &&
    typeof def.ProgramArguments[0] === 'string' &&
    isAbsolute(def.ProgramArguments[0]) &&
    typeof def.ProgramArguments[1] === 'string' &&
    isAbsolute(def.ProgramArguments[1]) &&
    basename(def.ProgramArguments[1]) === 'runtime-entry.js' &&
    env.CODEX_RUNTIME_MODE === 'desktop-runtime' &&
    (def.WorkingDirectory === undefined ||
      (typeof def.WorkingDirectory === 'string' && isAbsolute(def.WorkingDirectory))),
  );
}

function plistsDifferOnlyInProgram(a, b) {
  const sameNodeOrBothNode =
    a.ProgramArguments[0] === b.ProgramArguments[0] ||
    (/^node$/i.test(basename(a.ProgramArguments[0])) &&
      /^node$/i.test(basename(b.ProgramArguments[0])));
  if (!sameNodeOrBothNode) return false;
  const strip = (def) =>
    JSON.stringify(
      canonicalValue({ ...def, ProgramArguments: undefined, WorkingDirectory: undefined }),
    );
  return strip(a) === strip(b);
}

async function hostMatches(snap, program) {
  if (!snap.localAdminEndpoint) return false;
  try {
    const health = await new HostLocalAdminClient(snap.localAdminEndpoint).health();
    const expectedDir = hostDist(program);
    const dirMatches =
      process.platform === 'win32'
        ? resolve(health.runtimeDirectory).toLowerCase() === resolve(expectedDir).toLowerCase()
        : health.runtimeDirectory === expectedDir;
    return health.hostId === snap.hostId && dirMatches && (!snap.pid || health.pid === snap.pid);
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
  for (const file of files) {
    if (existsSync(file)) checkOwned(file);
  }
  let original =
    files.find((f) => existsSync(f)) ??
    (action === 'install' && existsSync(retained) ? retained : undefined);
  if (original === retained) checkOwned(original);
  if (existsSync(join(stateDir, 'runtime.json')) && !snap.hostId)
    throw new Error('HOST_ID_UNCONFIRMED');
  let definition = null;
  let divergentRegistration = false;
  let previousPrivate = null;
  let previousLogin = null;
  if (files.every((f) => existsSync(f)) && digest(privateFile) !== digest(login)) {
    let privateDef;
    let loginDef;
    try {
      privateDef = plist(privateFile);
      loginDef = plist(login);
    } catch {
      throw new Error('HOST_REGISTRATION_CONFLICT');
    }
    if (
      !isValidHostPlist(privateDef, serviceLabel, stateDir) ||
      !isValidHostPlist(loginDef, serviceLabel, stateDir) ||
      !plistsDifferOnlyInProgram(privateDef, loginDef)
    )
      throw new Error('HOST_REGISTRATION_CONFLICT');
    // Legacy CLI upgrades could update ~/Library/LaunchAgents without updating
    // the private copy (or vice versa). Align safely to the active launchd
    // registration when every non-program field is strictly identical.
    divergentRegistration = true;
    previousPrivate = readFileSync(privateFile, 'utf8');
    previousLogin = readFileSync(login, 'utf8');
    if (snap.programPath && loginDef.ProgramArguments[1] === snap.programPath) {
      original = login;
      definition = loginDef;
    } else if (snap.programPath && privateDef.ProgramArguments[1] === snap.programPath) {
      original = privateFile;
      definition = privateDef;
    } else if (existsSync(loginDef.ProgramArguments[1])) {
      original = login;
      definition = loginDef;
    } else {
      original = privateFile;
      definition = privateDef;
    }
  } else if (original) {
    try {
      definition = plist(original);
    } catch {
      throw new Error('HOST_REGISTRATION_CONFLICT');
    }
  }
  const env = definition?.EnvironmentVariables;
  if (definition && (!isValidHostPlist(definition, serviceLabel, stateDir) || !snap.hostId))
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
  if (!reloadProgram && !divergentRegistration && action === 'sync') {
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
      if (divergentRegistration) {
        if (previousPrivate !== null) writeAtomicPrivateFile(privateFile, previousPrivate);
        if (previousLogin !== null && existsSync(login))
          writeAtomicPrivateFile(login, previousLogin);
      }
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

function childErrorText(error) {
  return [error?.stderr, error?.stdout, error?.message]
    .map((value) => (Buffer.isBuffer(value) ? value.toString('utf8') : value))
    .filter((value) => typeof value === 'string')
    .join('\n');
}

export function extractSyncErrorCode(error) {
  const isCode = (value) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(value);
  const text = childErrorText(error);
  if (isWindowsScriptBlocked(text)) return 'WINDOWS_SCRIPT_EXECUTION_BLOCKED';
  if (
    error?.code === 'WINDOWS_PRIVATE_STATE_UNAVAILABLE' &&
    privateStateNativeDiagnostics.failures.includes(error.nativeFailure)
  )
    return 'WINDOWS_PRIVATE_STATE_' + error.nativeFailure.replaceAll('-', '_').toUpperCase();
  if (isCode(error?.message)) return error.message;
  if (isCode(error?.code)) return error.code;
  const matched = text.match(
    /\b((?:(?:UNSAFE_|UNPROTECTED_|SHARED_)?(?:HOST|WINDOWS)|BRIDGE|MANAGED|SHARED_TASK|LIFECYCLE|UPGRADE)_[A-Z0-9_]{2,70})\b/,
  );
  if (matched) return matched[1];
  return 'HOST_MANAGER_SYNC_FAILED';
}

// The protected child exits nonzero after emitting its structured receipt.
// Only forward known step names and numeric status, never paths or command lines.
export function syncFailure(error) {
  const text = childErrorText(error);
  const code = extractSyncErrorCode(error);
  const script =
    /\b(windows-host-bootstrap-dirs|windows-host-regular-route|windows-host-regular-upgrade-task|windows-host-task|private-state)(?:\.ps1\b|(?="))/i
      .exec(text)?.[1]
      ?.toLowerCase();
  const status = Number.isInteger(error?.status) ? error.status : undefined;
  return { ok: false, code, script, status };
}

// Older, already verified protected programs don't pass a process policy to
// their own PowerShell helpers. Limit the compatibility setting to this child.
function protectedChildEnvironment() {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          ![
            'PSMODULEPATH',
            'PSEXECUTIONPOLICYPREFERENCE',
            'AGENT_HUB_WINDOWS_HELPER_EXE',
            'AGENT_HUB_WINDOWS_LAUNCHER_EXE',
          ].includes(key.toUpperCase()),
      ),
    ),
    PSExecutionPolicyPreference: 'RemoteSigned',
    NODE_OPTIONS: '',
    NODE_PATH: '',
    CODEX_MANAGE_WINDOWS_NATIVE_STORAGE: 'profile-v1',
  };
}

// Stream only fixed progress identifiers. Bound captured diagnostics without
// execFile's timeout or maxBuffer kill while a transaction owns a live Host.
export async function defaultRunProtectedUpgrade(
  programDir,
  args,
  progress = () => {},
  launch = spawn,
) {
  const node = join(programDir, 'bin/node.exe');
  const script = join(programDir, 'scripts/windows-host-regular-upgrade.mjs');
  if (!existsSync(node) || !existsSync(script))
    throw new Error('WINDOWS_PROTECTED_UPGRADER_MISSING');
  const extra = args[0] === 'prepare' ? ['--managed'] : [];
  const child = launch(node, [script, ...args, ...extra], {
    cwd: programDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: protectedChildEnvironment(),
  });
  return new Promise((resolveResult, reject) => {
    let stdout = '',
      stderr = '',
      pending = '',
      overflow = false;
    const limit = 1024 * 1024;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > limit) overflow = true;
      else if (!overflow) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-limit);
      const parts = (pending + chunk).split(/\r?\n/);
      pending = parts.pop().slice(-128);
      for (const line of parts) {
        const match = /^AH_SYNC:(switch|health)$/.exec(line);
        if (match) progress(match[1]);
      }
    });
    child.once('error', reject);
    child.once('close', (status) => {
      if (status !== 0) {
        const code = extractSyncErrorCode({ stderr });
        reject(Object.assign(new Error(code), { status, stderr }));
        return;
      }
      try {
        if (overflow) throw new Error('HOST_UPGRADE_OUTPUT_INVALID');
        const line = stdout.trim().split(/\r?\n/).at(-1);
        if (!line) throw new Error('HOST_UPGRADE_NO_OUTPUT');
        resolveResult(JSON.parse(line));
      } catch (error) {
        reject(error);
      }
    });
  });
}

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function windowsSystemPowerShell() {
  return join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
}

export function bootstrapProtectedDirs(source, instanceId, run = execFileSync) {
  const script = join(source, 'scripts/windows-host-bootstrap-dirs.ps1');
  if (!existsSync(script)) throw new Error('WINDOWS_BOOTSTRAP_SCRIPT_MISSING');
  const args = [...windowsHostScriptArgs, script];
  if (instanceId) args.push('-InstanceId', instanceId);
  const output = run(windowsSystemPowerShell(), args, {
    encoding: 'utf8',
    stdio: 'pipe',
    env: Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'),
    ),
    windowsHide: true,
    timeout: 45_000,
    maxBuffer: 16384,
  }).trim();
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new Error('WINDOWS_BOOTSTRAP_NO_OUTPUT');
  return JSON.parse(lines.at(-1));
}

function defaultRunProtectedSelf(programDir, payload) {
  const node = join(programDir, 'bin/node.exe');
  const script = join(programDir, 'scripts/desktop-manager-sync.mjs');
  if (!existsSync(node) || !existsSync(script)) throw new Error('WINDOWS_PROTECTED_SYNC_MISSING');
  const output = execFileSync(node, [script], {
    cwd: programDir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180_000,
    maxBuffer: 1024 * 1024,
    stdio: 'pipe',
    env: protectedChildEnvironment(),
  });
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw new Error('WINDOWS_PROTECTED_SYNC_NO_OUTPUT');
  const parsed = JSON.parse(lines.at(-1));
  if (!parsed.ok) throw new Error(parsed.code ?? 'HOST_MANAGER_SYNC_FAILED');
  return parsed.receipt;
}

function detectReusableWindowsInstance(home, preferredStateDir) {
  const tryRuntimeFile = (dir) => {
    const rtPath = join(dir, 'runtime.json');
    if (!existsSync(rtPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(rtPath, 'utf8'));
      if (typeof parsed?.hostId === 'string' && UUID_RE.test(parsed.hostId)) {
        return { hostId: parsed.hostId, stateDir: dir };
      }
    } catch {
      /* Ignore unreadable runtime.json. */
    }
    return null;
  };
  if (preferredStateDir) {
    const found = tryRuntimeFile(preferredStateDir);
    if (found) return found;
  }
  const instancesDir = join(home, '.config/agent-hub/windows-host-v1/instances');
  if (existsSync(instancesDir)) {
    try {
      for (const entry of readdirSync(instancesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
        const dir = join(instancesDir, entry.name);
        const found = tryRuntimeFile(dir);
        if (found && found.hostId === entry.name) return found;
      }
    } catch {
      /* Ignore unreadable instances dir. */
    }
  }
  return null;
}

function renameDirectoryWithRetry(fromDir, toDir) {
  let renamed = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(fromDir, toDir);
      renamed = true;
      break;
    } catch (renameErr) {
      if (
        process.platform !== 'win32' ||
        !['EPERM', 'EBUSY', 'EACCES'].includes(renameErr?.code) ||
        attempt === 5
      )
        throw renameErr;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1));
    }
  }
  if (!renamed) throw new Error('HOST_RUNTIME_PUBLISH_FAILED');
}

export async function publishProtectedWindowsProgram(
  source,
  manifest,
  targetProgram,
  verifyFn,
  { privateFsProgram, privateFs } = {},
) {
  const names = [...Object.keys(manifest.files), 'runtime-manifest.json'];
  let ownedPrivateFs = null;
  const previousStorage = process.env.CODEX_MANAGE_WINDOWS_NATIVE_STORAGE;
  const previousPolicy = process.env.PSExecutionPolicyPreference;
  const previousHelperExe = process.env.AGENT_HUB_WINDOWS_HELPER_EXE;
  try {
    let fsOps = privateFs ?? null;
    if (
      !fsOps &&
      process.platform === 'win32' &&
      (privateFsProgram || manifest.files['bin/agent-hub-win-helper.exe'])
    ) {
      process.env.CODEX_MANAGE_WINDOWS_NATIVE_STORAGE = 'profile-v1';
      process.env.PSExecutionPolicyPreference = 'RemoteSigned';
      const stagedHelper = join(source, 'bin/agent-hub-win-helper.exe');
      // An installed adapter must use the verified candidate's fixed serve channel,
      // even when an older Manager left a helper override in its environment.
      if (manifest.files['bin/agent-hub-win-helper.exe']) {
        if (digest(stagedHelper) !== manifest.files['bin/agent-hub-win-helper.exe'].sha256)
          throw new Error('HOST_RUNTIME_FILE_CHANGED');
        process.env.AGENT_HUB_WINDOWS_HELPER_EXE = stagedHelper;
      } else delete process.env.AGENT_HUB_WINDOWS_HELPER_EXE;
      ownedPrivateFs = await import(
        pathToFileURL(
          join(privateFsProgram ?? source, 'packages/codex-adapter/dist/desktop-platform.js'),
        ).href
      );
      fsOps = ownedPrivateFs;
    }

    let replaceUnprotectedTarget = false;
    if (existsSync(targetProgram)) {
      verifyFn(targetProgram, manifest.expectedSha);
      if (!fsOps?.assertPrivateFile) return;
      let allPrivate = true;
      for (const name of names) {
        try {
          fsOps.assertPrivateFile(join(targetProgram, ...name.split('/')));
        } catch {
          allPrivate = false;
          break;
        }
      }
      if (allPrivate) return;
      // Never touch the active current.program; only replace an inert, already-verified
      // target directory whose files had inherited DACLs from an older publisher.
      if (
        privateFsProgram &&
        resolve(targetProgram).toLowerCase() === resolve(privateFsProgram).toLowerCase()
      ) {
        throw new Error('UNSAFE_WINDOWS_PRIVATE_STATE');
      }
      replaceUnprotectedTarget = true;
    }

    const programsDir = dirname(targetProgram);
    const stageDir = join(programsDir, `.stage-${randomUUID()}`);
    const makeDir = fsOps?.makePrivateDirectorySync
      ? (dir) => fsOps.makePrivateDirectorySync(dir)
      : (dir) => mkdirSync(dir, { recursive: true });
    const writeFile = fsOps?.writePrivateFileSync
      ? (dst, bytes) => fsOps.writePrivateFileSync(dst, bytes, { flag: 'wx' })
      : (dst, bytes) => writeFileSync(dst, bytes, { flag: 'wx' });

    makeDir(stageDir);
    const createdDirs = new Set([stageDir]);
    let retiredDir = null;
    try {
      for (const name of names) {
        const srcPath = join(source, ...name.split('/'));
        const dstPath = join(stageDir, ...name.split('/'));
        const parent = dirname(dstPath);
        if (!createdDirs.has(parent)) {
          makeDir(parent);
          createdDirs.add(parent);
        }
        writeFile(dstPath, readFileSync(srcPath));
      }
      verifyFn(stageDir, manifest.expectedSha);
      // Close the private-state native worker before renaming so no lingering handles remain.
      ownedPrivateFs?.closeWindowsPrivateStateBackend?.();
      ownedPrivateFs = null;
      if (replaceUnprotectedTarget) {
        retiredDir = join(programsDir, `.retire-${randomUUID()}`);
        renameDirectoryWithRetry(targetProgram, retiredDir);
      }
      renameDirectoryWithRetry(stageDir, targetProgram);
      if (retiredDir) {
        try {
          rmSync(retiredDir, { recursive: true, force: true });
        } catch {
          /* Best-effort cleanup of retired unprotected duplicate. */
        }
      }
    } catch (error) {
      if (retiredDir && existsSync(retiredDir) && !existsSync(targetProgram)) {
        try {
          renameDirectoryWithRetry(retiredDir, targetProgram);
        } catch {
          /* Preserve retired directory if restore fails. */
        }
      }
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        /* Best-effort cleanup of incomplete staging directory. */
      }
      throw error;
    }
  } finally {
    try {
      ownedPrivateFs?.closeWindowsPrivateStateBackend?.();
    } catch {
      /* Best-effort backend shutdown. */
    }
    if (previousStorage === undefined) delete process.env.CODEX_MANAGE_WINDOWS_NATIVE_STORAGE;
    else process.env.CODEX_MANAGE_WINDOWS_NATIVE_STORAGE = previousStorage;
    if (previousPolicy === undefined) delete process.env.PSExecutionPolicyPreference;
    else process.env.PSExecutionPolicyPreference = previousPolicy;
    if (previousHelperExe === undefined) delete process.env.AGENT_HUB_WINDOWS_HELPER_EXE;
    else process.env.AGENT_HUB_WINDOWS_HELPER_EXE = previousHelperExe;
  }
}

async function runWindowsHostTaskFromProtectedProgram(
  programDir,
  configPath,
  action,
  loginAutostart,
) {
  const { windowsHostLauncherConfiguration, windowsPowerShellEnvironment } = await import(
    pathToFileURL(join(programDir, 'packages/codex-adapter/dist/desktop-platform.js')).href
  );
  const { withWindowsProcessCreation } = await import(
    pathToFileURL(join(programDir, 'packages/codex-adapter/dist/windows-process.js')).href
  );
  const launcher = windowsHostLauncherConfiguration();
  const commandBudgetMs = ['stop', 'restart', 'uninstall'].includes(action) ? 45_000 : 25_000;
  const output = withWindowsProcessCreation(commandBudgetMs + 15_000, (timeout) =>
    execFileSync(
      windowsSystemPowerShell(),
      [
        ...windowsHostScriptArgs,
        join(programDir, 'scripts/windows-host-task.ps1'),
        '-Action',
        action,
        '-NodePath',
        join(programDir, 'bin/node.exe'),
        '-LauncherPath',
        launcher.executable,
        '-LauncherRootsBase64',
        Buffer.from(JSON.stringify(launcher.roots)).toString('base64'),
        '-WorkerPath',
        join(programDir, 'scripts/windows-desktop-worker.mjs'),
        '-ConfigPath',
        configPath,
        '-CommandBudgetMs',
        String(commandBudgetMs),
        '-LoginAutostart',
        loginAutostart ? 'true' : 'false',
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
  return JSON.parse(output.trim());
}

function isLoopbackWebsocketUrl(value) {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'ws:' &&
      ['127.0.0.1', '[::1]'].includes(url.hostname) &&
      Boolean(url.port) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/**
 * Ensure modern MSIX OpenAI.Codex (26.1218+, CODEX_APP_SERVER_WS_URL without legacy
 * \\.\pipe\codex-ipc) is automatically wired to Windows shared desktop service during
 * bootstrap, sync/upgrade, or service start — with zero manual CLI steps.
 */
export async function ensureWindowsSharedDesktopWiring({
  program,
  stateDir,
  configPath,
  environment,
  sharedEnv,
  inspectLegacy,
  discoverInstalled,
  sharedConfigPathOverride,
  assertPrivateFileFn,
} = {}) {
  const desktopPlatformMod = await import(
    pathToFileURL(join(program, 'packages/codex-adapter/dist/desktop-platform.js')).href
  );
  const checkPrivate = assertPrivateFileFn ?? desktopPlatformMod.assertPrivateFile;
  let existingEnv = environment;
  if (!existingEnv) {
    if (configPath && existsSync(configPath)) {
      checkPrivate(configPath);
      existingEnv = readJson(configPath).environment ?? {};
    } else {
      existingEnv = {};
    }
  }
  const customSharedConfigPath =
    sharedConfigPathOverride ?? existingEnv.CODEX_WINDOWS_SHARED_SERVICE_CONFIG ?? null;
  const loadShared = async () =>
    sharedEnv ??
    (await (
      await import(
        pathToFileURL(join(program, 'scripts/windows-shared-desktop-environment.mjs')).href
      )
    ).windowsSharedDesktopEnvironment(
      customSharedConfigPath ? { stateDir: dirname(customSharedConfigPath) } : {},
    ));

  const parsePort = (wsUrl, fallback) => {
    try {
      const p = Number(new URL(wsUrl).port);
      return Number.isSafeInteger(p) && p >= 1024 && p <= 65535 ? p : fallback;
    } catch {
      return fallback;
    }
  };
  const sharedServiceMod =
    !discoverInstalled || !customSharedConfigPath
      ? await import(
          pathToFileURL(join(program, 'packages/codex-adapter/dist/windows-shared-service.js')).href
        )
      : null;
  const resolveSharedConfigPath = () =>
    customSharedConfigPath ?? sharedServiceMod.defaultWindowsSharedServiceConfigPath();

  if (existingEnv.CODEX_SHARED_SERVER_URL) {
    try {
      const shared = await loadShared();
      const statusBefore = await shared.status?.().catch(() => null);
      const cfgPath = resolveSharedConfigPath();
      let existingSharedCfg = null;
      if (cfgPath && existsSync(cfgPath)) {
        checkPrivate(cfgPath);
        existingSharedCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      }
      if (
        statusBefore?.userEnv &&
        existingSharedCfg?.proxyUrl &&
        statusBefore.userEnv !== existingSharedCfg.proxyUrl
      ) {
        return {
          wired: false,
          started: false,
          conflict: 'USER_WS_URL_CONFLICT',
          environment: existingEnv,
        };
      }
      if (statusBefore?.task?.installed === false && existingSharedCfg) {
        const nodeExe = join(program, 'bin', 'node.exe');
        shared.install({
          program,
          node: existsSync(nodeExe) ? nodeExe : process.execPath,
          proxyPort: parsePort(existingSharedCfg.proxyUrl, 18794),
          upstreamPort: parsePort(existingSharedCfg.upstreamUrl, 18795),
          ...(existingSharedCfg.codexHome ? { codexHome: existingSharedCfg.codexHome } : {}),
          ...(existingSharedCfg.configuredCliExecutable
            ? { configuredCliExecutable: existingSharedCfg.configuredCliExecutable }
            : existingEnv.CODEX_EXECUTABLE &&
                !/[\\/]windowsapps[\\/]/i.test(existingEnv.CODEX_EXECUTABLE)
              ? { configuredCliExecutable: existingEnv.CODEX_EXECUTABLE }
              : {}),
          setUserEnv: false,
          registerScheduledTask: true,
        });
      }
      await shared.start();
      return { wired: false, started: true, environment: existingEnv };
    } catch {
      return { wired: false, started: false, environment: existingEnv };
    }
  }

  let legacyOk = false;
  try {
    const checkLegacy = inspectLegacy ?? desktopPlatformMod.inspectWindowsInstallation;
    checkLegacy(existingEnv.CODEX_EXECUTABLE);
    legacyOk = true;
  } catch {
    /* Legacy \\.\pipe\codex-ipc unavailable; fall through to modern MSIX shared desktop. */
  }
  if (legacyOk) return { wired: false, started: false, environment: existingEnv };

  const sharedConfigPath = resolveSharedConfigPath();
  const preExistingConfig = existsSync(sharedConfigPath);
  let preExistingSharedCfg = null;
  if (preExistingConfig) {
    checkPrivate(sharedConfigPath);
    preExistingSharedCfg = JSON.parse(readFileSync(sharedConfigPath, 'utf8'));
    if (
      typeof preExistingSharedCfg?.proxyUrl !== 'string' ||
      !isLoopbackWebsocketUrl(preExistingSharedCfg.proxyUrl) ||
      typeof preExistingSharedCfg?.upstreamUrl !== 'string' ||
      !isLoopbackWebsocketUrl(preExistingSharedCfg.upstreamUrl)
    ) {
      return { wired: false, started: false, environment: existingEnv };
    }
  }

  const discover = discoverInstalled ?? sharedServiceMod.discoverInstalledWindowsCodex;
  const installed = discover(undefined, {
    configuredExecutable:
      preExistingSharedCfg?.configuredCliExecutable ?? existingEnv.CODEX_EXECUTABLE,
  });
  // Never install CODEX_APP_SERVER_WS_URL if no spawnable staged/configured CLI outside
  // WindowsApps exists yet: otherwise first-launch ChatGPT.exe inherits WS_URL, skips local
  // staging, and deadlocks against a non-spawnable EPERM executor.
  if (/[\\/]windowsapps[\\/]/i.test(installed.cliExecutable)) {
    return { wired: false, started: false, environment: existingEnv };
  }

  const shared = await loadShared();
  const targetProxyPort = preExistingSharedCfg
    ? parsePort(preExistingSharedCfg.proxyUrl, 18794)
    : 18794;
  const targetUpstreamPort = preExistingSharedCfg
    ? parsePort(preExistingSharedCfg.upstreamUrl, 18795)
    : 18795;
  const expectedProxyUrl = preExistingSharedCfg?.proxyUrl ?? `ws://127.0.0.1:${targetProxyPort}`;
  const statusBefore = await shared.status?.().catch(() => null);
  // Preserve any distinct existing user CODEX_APP_SERVER_WS_URL proxy; never wire Host
  // to a different upstream that ChatGPT.exe will not connect to.
  if (statusBefore?.userEnv && statusBefore.userEnv !== expectedProxyUrl) {
    return {
      wired: false,
      started: false,
      conflict: 'USER_WS_URL_CONFLICT',
      environment: existingEnv,
    };
  }
  const taskMissing = statusBefore?.task?.installed === false;
  let installedByUs = false;
  let taskRegisteredByUs = false;
  let userEnvSetByUs = false;

  const rollbackChanges = () => {
    try {
      if (installedByUs) {
        shared.disable?.({ removeConfig: true, clearUserEnv: userEnvSetByUs });
      } else if (taskRegisteredByUs) {
        shared.disable?.({ removeConfig: false, clearUserEnv: userEnvSetByUs });
      } else if (userEnvSetByUs) {
        shared.clearUserEnv?.();
      }
    } catch {
      /* Best-effort rollback of our own changes only. */
    }
  };

  try {
    if (!preExistingConfig || taskMissing) {
      const nodeExe = join(program, 'bin', 'node.exe');
      const configuredCli =
        preExistingSharedCfg?.configuredCliExecutable ??
        (existingEnv.CODEX_EXECUTABLE &&
        !/[\\/]windowsapps[\\/]/i.test(existingEnv.CODEX_EXECUTABLE)
          ? existingEnv.CODEX_EXECUTABLE
          : undefined);
      shared.install({
        program,
        node: existsSync(nodeExe) ? nodeExe : process.execPath,
        proxyPort: targetProxyPort,
        upstreamPort: targetUpstreamPort,
        ...(preExistingSharedCfg?.codexHome ? { codexHome: preExistingSharedCfg.codexHome } : {}),
        ...(configuredCli ? { configuredCliExecutable: configuredCli } : {}),
        setUserEnv: false,
        registerScheduledTask: true,
      });
      installedByUs = !preExistingConfig;
      taskRegisteredByUs = true;
    }
    if (!existsSync(sharedConfigPath)) {
      rollbackChanges();
      return { wired: false, started: false, environment: existingEnv };
    }
    checkPrivate(sharedConfigPath);
    const sharedCfg = JSON.parse(readFileSync(sharedConfigPath, 'utf8'));
    if (
      typeof sharedCfg?.proxyUrl !== 'string' ||
      !isLoopbackWebsocketUrl(sharedCfg.proxyUrl) ||
      typeof sharedCfg?.upstreamUrl !== 'string' ||
      !isLoopbackWebsocketUrl(sharedCfg.upstreamUrl) ||
      typeof sharedCfg?.tokenFile !== 'string' ||
      !sharedCfg.tokenFile
    ) {
      rollbackChanges();
      return { wired: false, started: false, environment: existingEnv };
    }

    // Verify the shared desktop service actually starts and passes live identity checks
    // BEFORE publishing User CODEX_APP_SERVER_WS_URL or mutating windows-host.json.
    await shared.start();
    if (existsSync(sharedCfg.tokenFile)) {
      checkPrivate(sharedCfg.tokenFile);
    }

    if (statusBefore?.userEnv !== sharedCfg.proxyUrl) {
      if (typeof shared.enableUserEnv === 'function') {
        const envRes = shared.enableUserEnv({ forceUserEnv: false });
        if (!envRes?.userEnvConfigured) {
          rollbackChanges();
          return { wired: false, started: false, environment: existingEnv };
        }
        userEnvSetByUs = true;
      } else if (statusBefore) {
        const nodeExe = join(program, 'bin', 'node.exe');
        const envRes = shared.install({
          program,
          node: existsSync(nodeExe) ? nodeExe : process.execPath,
          proxyPort: targetProxyPort,
          upstreamPort: targetUpstreamPort,
          ...(sharedCfg.codexHome ? { codexHome: sharedCfg.codexHome } : {}),
          setUserEnv: true,
          registerScheduledTask: false,
        });
        if (!envRes?.userEnvConfigured) {
          rollbackChanges();
          return { wired: false, started: false, environment: existingEnv };
        }
        userEnvSetByUs = true;
      }
    }

    const desktopConfigPath =
      existingEnv.CODEX_DESKTOP_WINDOWS_CONFIG || join(stateDir, 'windows-desktop.json');
    desktopPlatformMod.writePrivateFileSync(
      desktopConfigPath,
      JSON.stringify(
        {
          executable: installed.desktopExecutable,
          archive: installed.archivePath,
          desktopVersion: installed.desktopVersion,
          validationOnly: false,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );
    desktopPlatformMod.protectWindowsStateFile(desktopConfigPath);

    const nextEnv = {
      ...existingEnv,
      CODEX_SHARED_SERVER_URL: sharedCfg.upstreamUrl,
      CODEX_SHARED_SERVER_TOKEN_FILE: sharedCfg.tokenFile,
      CODEX_WINDOWS_SHARED_SERVICE_CONFIG: sharedConfigPath,
      CODEX_DESKTOP_WINDOWS_CONFIG: desktopConfigPath,
      CODEX_EXECUTABLE: installed.cliExecutable,
      CODEX_DESKTOP_VERSION: installed.desktopVersion,
    };
    if (configPath && existsSync(configPath)) {
      checkPrivate(configPath);
      const cfgDoc = readJson(configPath);
      const restartMarker = join(stateDir, '.shared-wiring-restart-pending');
      try {
        writeFileSync(restartMarker, '1\n', { mode: 0o600 });
      } catch {
        /* Best-effort restart marker. */
      }
      desktopPlatformMod.writePrivateFileSync(
        configPath,
        JSON.stringify({ ...cfgDoc, environment: nextEnv }, null, 2) + '\n',
        { mode: 0o600 },
      );
      desktopPlatformMod.protectWindowsStateFile(configPath);
    }
    return { wired: true, started: true, environment: nextEnv };
  } catch {
    rollbackChanges();
    return { wired: false, started: false, environment: existingEnv };
  }
}

export async function windowsBootstrapActivate(
  options,
  program,
  { home = homedir(), confirm = verifyStarted, syncAntigravity = synchronizeAntigravity } = {},
) {
  const { protectedHostProgram } = await import('./windows-host-regular-layout.mjs');
  if (!protectedHostProgram(program, home)) throw new Error('UNSAFE_HOST_BOOTSTRAP_SOURCE');
  const { verifyManagerRuntime } = await import('./windows-host-regular-runtime.mjs');
  const manifest = verifyManagerRuntime(program, options.windowsRuntimeSha256);

  const platformMod = await import(
    pathToFileURL(join(program, 'packages/codex-adapter/dist/desktop-platform.js')).href
  );
  const {
    makePrivateDirectorySync,
    protectWindowsStateDirectory,
    protectWindowsStateFile,
    writePrivateFileSync,
    inspectWindowsInstallation,
    closeWindowsPrivateStateBackend,
  } = platformMod;

  const anchor = join(home, '.config/agent-hub/windows-host-v1');
  const hostId = options.hostId;
  if (!UUID_RE.test(hostId ?? '')) throw new Error('HOST_INSTALL_ID_INVALID');
  const instanceDir = join(anchor, 'instances', hostId);
  const stateDir = options.stateDir ? resolve(options.stateDir) : instanceDir;
  const configPath = join(instanceDir, 'windows-host.json');
  const pointerPath = join(anchor, 'current.json');
  const loginAutostartPreference = options.loginAutostartPreference !== false;
  const startedAt = new Date().toISOString();

  try {
    makePrivateDirectorySync(instanceDir);
    protectWindowsStateDirectory(instanceDir);
    if (resolve(stateDir).toLowerCase() !== resolve(instanceDir).toLowerCase()) {
      makePrivateDirectorySync(stateDir);
      protectWindowsStateDirectory(stateDir);
    }

    const runtimeJsonPath = join(stateDir, 'runtime.json');
    if (!existsSync(runtimeJsonPath)) {
      writePrivateFileSync(
        runtimeJsonPath,
        JSON.stringify(
          {
            hostId,
            projects: [],
            threads: [],
            attachments: [],
            receipts: [],
            creations: {},
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      );
      protectWindowsStateFile(runtimeJsonPath);
    } else {
      const existingRuntime = JSON.parse(readFileSync(runtimeJsonPath, 'utf8'));
      if (existingRuntime?.hostId !== hostId) throw new Error('HOST_ID_UNCONFIRMED');
    }

    let previousConfig = {};
    let previousEnv = {};
    if (existsSync(configPath)) {
      try {
        previousConfig = JSON.parse(readFileSync(configPath, 'utf8'));
        previousEnv = previousConfig.environment ?? {};
      } catch {
        previousConfig = {};
        previousEnv = {};
      }
    }

    const environment = {
      ...previousEnv,
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      CODEX_MANAGE_WINDOWS_NATIVE_STORAGE: 'profile-v1',
      CODEX_DESKTOP_SUGGESTION_OBSERVER: '0',
      CODEX_DESKTOP_TRACE_RETENTION: '0',
      HOST_AGENT_STATE_DIR: stateDir,
      HOST_AGENT_ROOT: previousEnv.HOST_AGENT_ROOT || home,
      HOST_AGENT_NAME: options.hostName?.trim() || previousEnv.HOST_AGENT_NAME || hostname(),
      HOST_AGENT_PORT: previousEnv.HOST_AGENT_PORT || '8794',
    };
    delete environment.CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG;

    // Best-effort Codex desktop discovery: if legacy \\.\pipe\codex-ipc is active,
    // wire legacy desktop config; if legacy pipe is absent while modern MSIX
    // OpenAI.Codex (26.1218+) is installed, seamlessly wire Windows shared desktop.
    if (!environment.CODEX_SHARED_SERVER_URL && !environment.CODEX_DESKTOP_WINDOWS_CONFIG) {
      let wiredLegacy = false;
      try {
        const inspected = inspectWindowsInstallation(environment.CODEX_EXECUTABLE);
        const desktopConfigPath = join(stateDir, 'windows-desktop.json');
        writePrivateFileSync(
          desktopConfigPath,
          JSON.stringify(
            {
              executable: inspected.identity.executable,
              archive: inspected.archivePath,
              desktopVersion: inspected.archive.version,
              validationOnly: false,
            },
            null,
            2,
          ) + '\n',
          { mode: 0o600 },
        );
        protectWindowsStateFile(desktopConfigPath);
        environment.CODEX_DESKTOP_WINDOWS_CONFIG = desktopConfigPath;
        environment.CODEX_EXECUTABLE = inspected.executable;
        environment.CODEX_DESKTOP_VERSION = inspected.archive.version;
        wiredLegacy = true;
      } catch {
        /* Legacy codex-ipc pipe unavailable; try modern MSIX shared desktop next. */
      }
      if (!wiredLegacy) {
        try {
          const wired = await ensureWindowsSharedDesktopWiring({
            program,
            stateDir,
            environment,
          });
          if (wired.wired) Object.assign(environment, wired.environment);
        } catch {
          /* Codex desktop not installed yet; standalone Host remains fully operational. */
        }
      }
    }

    if (!environment.HOST_ANTIGRAVITY_BINDING_FILE) {
      const agyCandidates = [
        join(home, '.config/agent-hub/antigravity-machine-v2/antigravity-machine-v2.json'),
        join(home, '.config/agent-hub/antigravity-machine-v2.json'),
      ];
      const existingAgy = agyCandidates.find((p) => existsSync(p));
      if (existingAgy) environment.HOST_ANTIGRAVITY_BINDING_FILE = existingAgy;
    }

    writePrivateFileSync(
      configPath,
      JSON.stringify({ ...previousConfig, environment }, null, 2) + '\n',
      { mode: 0o600 },
    );
    protectWindowsStateFile(configPath);

    const pointerDoc = {
      format: 'windows-host-regular-installation-v1',
      hostId,
      operationId: randomUUID(),
      runtimeSha256: options.windowsRuntimeSha256,
      sourceCommit: manifest.sourceCommit,
      program,
      state: stateDir,
      configuration: configPath,
    };
    writePrivateFileSync(pointerPath, JSON.stringify(pointerDoc, null, 2) + '\n', {
      mode: 0o600,
    });
    protectWindowsStateFile(pointerPath);

    const { readRegularServiceRoute } = await import('./windows-host-regular-installed.mjs');
    const verifiedRoute = readRegularServiceRoute(program);
    if (!verifiedRoute || verifiedRoute.route.hostId !== hostId)
      throw new Error('HOST_REGISTRATION_CONFLICT');

    writeHostLifecycleIntent(stateDir, {
      desiredListening: true,
      loginAutostartPreference,
      updatedBy: 'desktop-manager',
    });

    await runWindowsHostTaskFromProtectedProgram(
      program,
      configPath,
      'start',
      loginAutostartPreference,
    );

    const binding =
      environment.HOST_ANTIGRAVITY_BINDING_FILE ??
      join(home, '.config/agent-hub/antigravity-machine-v2/antigravity-machine-v2.json');
    try {
      syncAntigravity({
        program,
        node: join(program, 'bin/node.exe'),
        binding,
        hostId,
      });
    } catch {
      /* Antigravity binding is optional on clean installs. */
    }

    await confirm(stateDir, program, hostId);
    const finishedAt = new Date().toISOString();
    return {
      version: 1,
      operationId: `install-${Date.now()}`,
      kind: 'install',
      state: 'confirmed',
      startedAt,
      updatedAt: finishedAt,
      finishedAt,
      desiredListening: true,
      loginAutostartPreference,
    };
  } finally {
    closeWindowsPrivateStateBackend();
  }
}

export async function windowsLifecycleApply(
  options,
  program,
  { home = homedir(), confirm = verifyStarted } = {},
) {
  const { protectedHostProgram } = await import('./windows-host-regular-layout.mjs');
  if (!protectedHostProgram(program, home)) throw new Error('UNSAFE_HOST_BOOTSTRAP_SOURCE');
  const { readRegularServiceRoute } = await import('./windows-host-regular-installed.mjs');
  const installation = readRegularServiceRoute(program);
  if (!installation) throw new Error('WINDOWS_PROTECTED_INSTALL_REQUIRED');
  const info = JSON.parse(readFileSync(installation.pointer, 'utf8'));
  const desiredListening = Boolean(options.desiredListening);
  const loginAutostartPreference = Boolean(options.loginAutostartPreference);
  const startedAt = new Date().toISOString();
  const { closeWindowsPrivateStateBackend } = await import(
    pathToFileURL(join(program, 'packages/codex-adapter/dist/desktop-platform.js')).href
  );

  try {
    writeHostLifecycleIntent(info.state, {
      desiredListening,
      loginAutostartPreference,
      updatedBy: 'desktop-manager',
    });
    if (desiredListening) {
      let newlyWired = false;
      try {
        const wired = await ensureWindowsSharedDesktopWiring({
          program: info.program,
          stateDir: info.state,
          configPath: info.configuration,
        });
        newlyWired = Boolean(wired?.wired);
      } catch {
        /* Standalone Windows Host without Codex still starts cleanly. */
      }
      const restartMarker = join(info.state, '.shared-wiring-restart-pending');
      const needsRestart = newlyWired || Boolean(options.forceRestart) || existsSync(restartMarker);
      await runWindowsHostTaskFromProtectedProgram(
        info.program,
        info.configuration,
        needsRestart ? 'restart' : 'start',
        loginAutostartPreference,
      );
      if (existsSync(restartMarker)) {
        try {
          unlinkSync(restartMarker);
        } catch {
          /* best effort */
        }
      }
      await confirm(info.state, info.program, info.hostId);
    } else {
      await runWindowsHostTaskFromProtectedProgram(
        info.program,
        info.configuration,
        'stop',
        loginAutostartPreference,
      );
    }
    const finishedAt = new Date().toISOString();
    return {
      version: 1,
      operationId: `lifecycle-${Date.now()}`,
      kind: desiredListening ? 'start' : 'stop',
      state: 'confirmed',
      startedAt,
      updatedAt: finishedAt,
      finishedAt,
      desiredListening,
      loginAutostartPreference,
    };
  } finally {
    closeWindowsPrivateStateBackend();
  }
}

export async function windowsUninstallApply(
  options,
  program,
  { home = homedir(), syncAntigravity = synchronizeAntigravity } = {},
) {
  const { protectedHostProgram } = await import('./windows-host-regular-layout.mjs');
  if (!protectedHostProgram(program, home)) throw new Error('UNSAFE_HOST_BOOTSTRAP_SOURCE');
  const { readRegularServiceRoute } = await import('./windows-host-regular-installed.mjs');
  const installation = readRegularServiceRoute(program);
  if (!installation) throw new Error('WINDOWS_PROTECTED_INSTALL_REQUIRED');
  const info = JSON.parse(readFileSync(installation.pointer, 'utf8'));
  const purgeState = Boolean(options.purgeState);
  const startedAt = new Date().toISOString();
  const { closeWindowsPrivateStateBackend } = await import(
    pathToFileURL(join(program, 'packages/codex-adapter/dist/desktop-platform.js')).href
  );

  try {
    await runWindowsHostTaskFromProtectedProgram(
      info.program,
      info.configuration,
      'uninstall',
      false,
    );
    try {
      const cfg = existsSync(info.configuration) ? readJson(info.configuration) : null;
      const binding =
        cfg?.environment?.HOST_ANTIGRAVITY_BINDING_FILE ??
        join(home, '.config/agent-hub/antigravity-machine-v2/antigravity-machine-v2.json');
      syncAntigravity({
        program: info.program,
        node: join(info.program, 'bin/node.exe'),
        binding,
        hostId: info.hostId,
        uninstall: true,
      });
    } catch {
      /* Antigravity sidecar cleanup is best-effort during uninstall. */
    }
    if (existsSync(installation.pointer)) {
      unlinkSync(installation.pointer);
    }
    if (purgeState) {
      if (info.state && existsSync(info.state)) {
        rmSync(info.state, { recursive: true, force: true });
      }
      const instanceDir = dirname(info.configuration);
      if (existsSync(instanceDir)) {
        rmSync(instanceDir, { recursive: true, force: true });
      }
    } else if (info.state && existsSync(info.state)) {
      writeHostLifecycleIntent(info.state, {
        desiredListening: false,
        loginAutostartPreference: false,
        updatedBy: 'desktop-manager',
      });
    }
    const finishedAt = new Date().toISOString();
    return {
      version: 1,
      operationId: `uninstall-${Date.now()}`,
      kind: 'uninstall',
      state: 'confirmed',
      startedAt,
      updatedAt: finishedAt,
      finishedAt,
      desiredListening: false,
      loginAutostartPreference: false,
    };
  } finally {
    closeWindowsPrivateStateBackend();
  }
}

export async function windowsFreshInstall(
  options,
  source,
  {
    verifyRuntime,
    bootstrapDirs = bootstrapProtectedDirs,
    runProtectedSelf = defaultRunProtectedSelf,
    home = homedir(),
  } = {},
) {
  const verify =
    verifyRuntime ?? (await import('./windows-host-regular-runtime.mjs')).verifyManagerRuntime;
  const manifest = verify(source, options.windowsRuntimeSha256);
  const reusable = detectReusableWindowsInstance(home, options.stateDir);
  const hostId = reusable?.hostId ?? randomUUID();
  const anchor = join(home, '.config/agent-hub/windows-host-v1');
  const stateDir = reusable?.stateDir ?? join(anchor, 'instances', hostId);
  const targetProgram = join(anchor, 'programs', options.windowsRuntimeSha256);

  bootstrapDirs(source, hostId);
  await publishProtectedWindowsProgram(
    source,
    { ...manifest, expectedSha: options.windowsRuntimeSha256 },
    targetProgram,
    verify,
  );

  return runProtectedSelf(targetProgram, {
    action: 'windows-bootstrap-activate',
    hostId,
    stateDir,
    hostName: options.hostName,
    loginAutostartPreference: options.loginAutostartPreference !== false,
    windowsRuntimeSha256: options.windowsRuntimeSha256,
  });
}

export async function windowsSync(
  options,
  source,
  snap,
  {
    verifyRuntime,
    readRoute,
    queryLauncherPath,
    hashFile = digest,
    publishProgram = publishProtectedWindowsProgram,
    runProtectedUpgrade = defaultRunProtectedUpgrade,
    progress = () => {},
    bootstrapDirs = bootstrapProtectedDirs,
    runProtectedSelf = defaultRunProtectedSelf,
    loadSharedDesktopEnvironment,
    syncAntigravity = synchronizeAntigravity,
    confirm = verifyStarted,
    home = homedir(),
  } = {},
) {
  const verify =
    verifyRuntime ?? (await import('./windows-host-regular-runtime.mjs')).verifyManagerRuntime;
  progress('verify');
  const manifest = verify(source, options.windowsRuntimeSha256);
  const readRouteFn =
    readRoute ?? (await import('./windows-host-regular-installed.mjs')).readRegularServiceRoute;

  const existingInstallation = readRouteFn(source);
  if (!existingInstallation) {
    if (options.action === 'install') {
      return windowsFreshInstall(options, source, {
        verifyRuntime: verify,
        bootstrapDirs,
        runProtectedSelf,
        home,
      });
    }
    throw new Error('WINDOWS_PROTECTED_INSTALL_REQUIRED');
  }

  const readCurrent = () => {
    const installation = readRouteFn(source);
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

  if (options.action === 'set-lifecycle') {
    return runProtectedSelf(current.program, {
      action: 'windows-lifecycle-apply',
      desiredListening: Boolean(options.desiredListening),
      loginAutostartPreference: Boolean(options.loginAutostartPreference),
    });
  }
  if (options.action === 'uninstall') {
    return runProtectedSelf(current.program, {
      action: 'windows-uninstall-apply',
      purgeState: Boolean(options.purgeState),
    });
  }

  if (
    current.format !== 'windows-host-regular-installation-v1' ||
    current.hostId !== snap.hostId ||
    resolve(current.state).toLowerCase() !== resolve(options.stateDir).toLowerCase()
  )
    throw new Error('HOST_REGISTRATION_CONFLICT');
  if (current.runtimeSha256 !== options.windowsRuntimeSha256) {
    if (!snap.running || !snap.intent.desiredListening) {
      if (options.action === 'install') {
        // Bring stopped protected Host online first or publish fresh runtime cleanly.
        await runProtectedSelf(current.program, {
          action: 'windows-lifecycle-apply',
          desiredListening: true,
          loginAutostartPreference: options.loginAutostartPreference !== false,
        });
      } else {
        throw new Error('WINDOWS_HOST_STOPPED');
      }
    }
    const launcherPath = queryLauncherPath
      ? queryLauncherPath()
      : execFileSync(
          windowsSystemPowerShell(),
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "$s=New-Object -ComObject Schedule.Service;$s.Connect();$a=$s.GetFolder('\\').GetTask('CodexManage Host Agent').Definition.Actions;if($a.Count -ne 1){exit 1};[Console]::OutputEncoding=[Text.Encoding]::UTF8;$a.Item(1).Path",
          ],
          { encoding: 'utf8', windowsHide: true },
        ).trim();
    const launcherBase = basename(launcherPath).toLowerCase();
    if (launcherBase !== 'host-launcher.exe' && launcherBase !== 'agent-hub-win-launcher.exe')
      throw new Error('WINDOWS_LAUNCHER_INVALID');
    const targetProgram = join(dirname(current.program), options.windowsRuntimeSha256);
    // Publish the verified staged source into ~/.config/agent-hub/windows-host-v1/programs/<newSha>
    // first so reconcile/prepare/apply run from the new protected program (satisfying profile-v1
    // Assert-HostBootstrapSource while healing interrupted locks left by older Host versions).
    progress('publish');
    await publishProgram(
      source,
      { ...(manifest ?? {}), expectedSha: options.windowsRuntimeSha256 },
      targetProgram,
      verify,
      { privateFsProgram: current.program },
    );
    progress('reconcile');
    await runProtectedUpgrade(targetProgram, ['reconcile'], progress);
    progress('prepare');
    const plan = await runProtectedUpgrade(
      targetProgram,
      ['prepare', source, options.windowsRuntimeSha256, launcherPath, hashFile(launcherPath)],
      progress,
    );
    if (!plan?.directory || plan.runtimeSha256 !== options.windowsRuntimeSha256)
      throw new Error('HOST_UPGRADE_PLAN_INVALID');
    progress('apply');
    await runProtectedUpgrade(targetProgram, ['apply', plan.directory], progress);
  } else {
    const upgradesLockPath = join(dirname(dirname(current.program)), 'upgrades', 'active.json');
    if (existsSync(upgradesLockPath)) {
      progress('reconcile');
      await runProtectedUpgrade(current.program, ['reconcile'], progress);
    }
  }
  progress('confirm');
  const active = readCurrent();
  if (active.runtimeSha256 !== options.windowsRuntimeSha256 || active.hostId !== current.hostId)
    throw new Error('HOST_PROGRAM_NOT_CONFIRMED');
  // Load windows-shared-desktop-environment from active.program (inside
  // ~/.config/agent-hub/) so assertPrivateFile satisfies profile-v1 bootstrap.
  let sharedWiredHostConfig = false;
  const shouldStartService =
    options.action === 'install' || snap.running || snap.intent.desiredListening;
  const activeCfgEnv =
    typeof active.configuration === 'string' && existsSync(active.configuration)
      ? (readJson(active.configuration).environment ?? {})
      : {};
  const binding =
    activeCfgEnv.HOST_ANTIGRAVITY_BINDING_FILE ??
    join(home, '.config/agent-hub/antigravity-machine-v2/antigravity-machine-v2.json');
  syncAntigravity({
    program: active.program,
    node: join(active.program, 'bin/node.exe'),
    binding,
    hostId: active.hostId,
  });
  try {
    const customSharedCfgPath = activeCfgEnv.CODEX_WINDOWS_SHARED_SERVICE_CONFIG ?? null;
    const shared = loadSharedDesktopEnvironment
      ? await loadSharedDesktopEnvironment(active.program)
      : await (
          await import(
            pathToFileURL(join(active.program, 'scripts/windows-shared-desktop-environment.mjs'))
              .href
          )
        ).windowsSharedDesktopEnvironment(
          customSharedCfgPath ? { stateDir: dirname(customSharedCfgPath) } : {},
        );
    shared.retargetProgram(active.program);
    // Preserve explicit stop intent: only wire/start shared desktop when the service
    // is running or desiredListening is true (or during install).
    if (
      shouldStartService &&
      typeof active.configuration === 'string' &&
      existsSync(active.configuration)
    ) {
      const wired = await ensureWindowsSharedDesktopWiring({
        program: active.program,
        stateDir: active.state,
        configPath: active.configuration,
        sharedEnv: shared,
      });
      sharedWiredHostConfig = Boolean(wired.wired);
    }
  } catch {
    /* Standalone Windows Host without shared desktop environment still syncs cleanly. */
  }
  const restartMarker = join(active.state, '.shared-wiring-restart-pending');
  const needsRestart = sharedWiredHostConfig || existsSync(restartMarker);
  if (options.action === 'install') {
    return runProtectedSelf(active.program, {
      action: 'windows-lifecycle-apply',
      desiredListening: true,
      loginAutostartPreference: options.loginAutostartPreference !== false,
      ...(needsRestart ? { forceRestart: true } : {}),
    });
  }
  // If sync newly wired CODEX_SHARED_SERVER_URL into windows-host.json while the Host is
  // supposed to be listening, perform a controlled restart so the running worker adopts it.
  if (needsRestart && (snap.running || snap.intent.desiredListening)) {
    await runWindowsHostTaskFromProtectedProgram(
      active.program,
      active.configuration,
      'restart',
      Boolean(snap.intent.loginAutostartPreference),
    );
    if (existsSync(restartMarker)) {
      try {
        unlinkSync(restartMarker);
      } catch {
        /* best effort */
      }
    }
  }
  // current.json and the listening intent are published before Task registration.
  // A configuration alone must not hide a failed start after Manager relaunch.
  if (snap.running || snap.intent.desiredListening)
    await confirm(options.stateDir, active.program, snap.hostId);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const program = realpathSync(join(import.meta.dirname, '..'));
  process.stderr.on('error', () => {}); // progress is best effort when the Manager exits
  try {
    const options = JSON.parse(readFileSync(0, 'utf8'));
    if (process.platform === 'win32' && options.action === 'windows-bootstrap-activate') {
      const receipt = await windowsBootstrapActivate(options, program);
      console.log(JSON.stringify({ ok: true, receipt, reopenCodex: false }));
    } else if (process.platform === 'win32' && options.action === 'windows-lifecycle-apply') {
      const receipt = await windowsLifecycleApply(options, program);
      console.log(JSON.stringify({ ok: true, receipt, reopenCodex: false }));
    } else if (process.platform === 'win32' && options.action === 'windows-uninstall-apply') {
      const receipt = await windowsUninstallApply(options, program);
      console.log(JSON.stringify({ ok: true, receipt, reopenCodex: false }));
    } else {
      const snap = inspectHostInstallation({ stateDir: options.stateDir });
      if (!['sync', 'install', 'set-lifecycle', 'uninstall'].includes(options.action))
        throw new Error('INVALID_ACTION');
      let reopenCodex = false;
      const receipt =
        process.platform === 'win32'
          ? await windowsSync(options, program, snap, {
              progress: (stage) => process.stderr.write('AH_SYNC:' + stage + '\n'),
            })
          : await macSync(options, program, snap, {
              reportShared: (status) => {
                reopenCodex = status.normalDesktopReopenRequired === true;
              },
            });
      console.log(JSON.stringify({ ok: true, receipt, reopenCodex }));
    }
  } catch (error) {
    console.log(JSON.stringify(syncFailure(error)));
    process.exitCode = 1;
  }
}
