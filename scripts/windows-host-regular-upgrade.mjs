import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPrivateFile,
  makePrivateDirectorySync,
  openPrivateFileSync,
  writePrivateFileSync,
  closeWindowsPrivateStateBackend,
} from '../packages/codex-adapter/dist/desktop-platform.js';
import { verifyRegularRuntime } from './windows-host-regular-runtime.mjs';
import { planRegularUpgrade } from './windows-host-regular-upgrade-plan.mjs';
import { withoutRetiredWindowsResponses } from './windows-host-environment.mjs';
import { retireWindowsResponsesUrl } from './windows-response-suggestions-config.mjs';
import {
  regularHostScriptArgs,
  regularPowerShellEnvironment,
} from './windows-host-regular-recovery.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const anchor = join(homedir(), '.config/agent-hub/windows-host-v1');
const pointer = join(anchor, 'current.json');
const operations = join(anchor, 'upgrades');
const lock = join(operations, 'active.json');
const hash = (v) => createHash('sha256').update(v).digest('hex');
const fail = (code) => {
  throw new Error(code);
};
const json = (value) => JSON.stringify(value) + '\n';
const sha = (path) => hash(readFileSync(path));
function readPrivate(path, maximum = 2 * 1024 * 1024) {
  assertPrivateFile(path);
  const before = lstatSync(path, { bigint: true });
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.size > BigInt(maximum) ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino
    )
      fail('HOST_UPGRADE_FILE_REJECTED');
    // Bound allocation and reads on the retained file, even while the running
    // Host publishes a new state. Never turn a growing file into an unbounded read.
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) fail('HOST_UPGRADE_CONCURRENT_CHANGE');
      offset += count;
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, offset)) fail('HOST_UPGRADE_CONCURRENT_CHANGE');
    const after = fstatSync(fd, { bigint: true });
    assertPrivateFile(path);
    const current = lstatSync(path, { bigint: true });
    if (
      after.size !== stat.size ||
      after.mtimeNs !== stat.mtimeNs ||
      after.ctimeNs !== stat.ctimeNs ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino
    )
      fail('HOST_UPGRADE_CONCURRENT_CHANGE');
    return bytes;
  } finally {
    closeSync(fd);
  }
}
export function assertUpgradeRuntimeIdentity(file, hostId) {
  // Runtime state contains conversation/cache metadata and is legitimately much
  // larger than a configuration or receipt. Keep their 2 MiB limit unchanged.
  const state = JSON.parse(readPrivate(file, 64 * 1024 * 1024));
  if (!state || state.hostId !== hostId) fail('HOST_UPGRADE_HOST_CHANGED');
}
// One budget per child, checked only at read-only boundaries. Do not put a
// wall-clock kill timer around the process that owns the stop/switch receipts.
export function upgradeCheckpoint(phase, now = () => performance.now(), budgetMs = 20 * 60_000) {
  const deadline = now() + budgetMs;
  return () => {
    if (now() >= deadline) fail('HOST_UPGRADE_' + phase.toUpperCase() + '_TIMEOUT');
  };
}

export function upgradeScriptTimeout(script, args) {
  // Task mutation and atomic file replacement must return their own outcome.
  if (
    script.endsWith('response-config-replace.ps1') ||
    (args[0] === '-Action' && ['stop', 'apply', 'start', 'start-old', 'restore'].includes(args[1]))
  )
    return 0;
  return 180_000;
}

function ps(script, args, root = repository, environment = {}) {
  return execFileSync(
    join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    [...regularHostScriptArgs, join(root, script), ...args],
    {
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
      timeout: upgradeScriptTimeout(script, args),
      maxBuffer: 16384,
      env: { ...regularPowerShellEnvironment(process.env), ...environment },
    },
  );
}
function task(action, directory) {
  const planPath = join(directory, 'plan.json');
  const planBytes = readPrivate(planPath);
  const plan = JSON.parse(planBytes);
  const lockValue = JSON.parse(readPrivate(lock));
  if (lockValue.operationId !== plan.operationId || lockValue.planSha256 !== hash(planBytes))
    fail('HOST_UPGRADE_PLAN_CHANGED');
  const snapshot = join(directory, 'task.json');
  const expectedSnapshot =
    action === 'snapshot'
      ? undefined
      : JSON.parse(readPrivate(join(directory, 'snapshot.json'))).snapshotSha256;
  return JSON.parse(
    ps(
      'scripts/windows-host-regular-upgrade-task.ps1',
      [
        '-Action',
        action,
        '-PlanPath',
        planPath,
        '-PlanSha256',
        lockValue.planSha256,
        '-SnapshotPath',
        snapshot,
        ...(action === 'snapshot' ? [] : ['-SnapshotSha256', expectedSnapshot]),
      ],
      plan.newRoute.program,
      { CODEX_MANAGE_WINDOWS_NATIVE_STORAGE: 'profile-v1' },
    ),
  );
}
function stop(action) {
  const root = dirname(dirname(action.worker));
  verifyRegularRuntime(root, root.split(/[\\/]/).at(-1));
  return JSON.parse(
    ps(
      'scripts/windows-host-task.ps1',
      [
        '-Action',
        'stop',
        '-NodePath',
        action.node,
        '-LauncherPath',
        action.launcher,
        '-WorkerPath',
        action.worker,
        '-ConfigPath',
        action.configuration,
      ],
      root,
    ),
  );
}
function receipt(directory, phase, extra = {}) {
  writePrivateFileSync(
    join(directory, phase + '.json'),
    json({ phase, at: new Date().toISOString(), ...extra }),
    { flag: 'wx', flush: true },
  );
}
function checkDigest(path, expected) {
  if (hash(readPrivate(path)) !== expected) fail('HOST_UPGRADE_CONCURRENT_CHANGE');
}
// File.Replace is atomic publication, with optimistic before/backup/after fences.
// It is NOT a kernel compare-and-swap against a noncooperating writer.
export function replaceUpgradeFile({ target, bytes, expected, directory, name }, run = ps) {
  checkDigest(target, expected);
  const prepared = join(directory, name + '.prepared');
  const backup = join(directory, name + '.backup');
  if (existsSync(prepared) || existsSync(backup)) fail('HOST_UPGRADE_REPLACEMENT_EXISTS');
  writePrivateFileSync(prepared, bytes, { flag: 'wx', flush: true });
  const result = JSON.parse(
    run('packages/codex-adapter/windows/response-config-replace.ps1', [
      '-Target',
      target,
      '-Prepared',
      prepared,
      '-Backup',
      backup,
      '-Expected',
      expected,
    ]),
  );
  if (result.replacedSha256 !== expected || sha(backup) !== expected || sha(target) !== hash(bytes))
    fail('HOST_UPGRADE_REPLACEMENT_UNCERTAIN');
  assertPrivateFile(target);
  assertPrivateFile(backup);
  return hash(bytes);
}
export function publishUpgradeRuntime(source, expected, destination, staging) {
  return publishVerifiedSource(
    source,
    expected,
    destination,
    staging,
    verifyRegularRuntime(source, expected),
  );
}

// Only callers in this module can reuse a just-verified source. The destination
// inventory, bytes and each private file still require independent verification.
function publishVerifiedSource(source, expected, destination, staging, manifest) {
  if (existsSync(destination)) {
    verifyRegularRuntime(destination, expected);
    for (const name of [...Object.keys(manifest.files), 'runtime-manifest.json'])
      assertPrivateFile(join(destination, name));
    return manifest;
  }
  if (existsSync(staging)) fail('HOST_UPGRADE_STAGING_EXISTS');
  makePrivateDirectorySync(staging);
  const directories = new Set([staging]);
  for (const name of [...Object.keys(manifest.files), 'runtime-manifest.json']) {
    const target = join(staging, name);
    if (!directories.has(dirname(target))) {
      makePrivateDirectorySync(dirname(target));
      directories.add(dirname(target));
    }
    writePrivateFileSync(target, readFileSync(join(source, name)), { flag: 'wx' });
  }
  verifyRegularRuntime(staging, expected);
  // Both siblings have private, non-reparse parents created/checked natively.
  makePrivateDirectorySync(dirname(destination));
  renameSync(staging, destination);
  verifyRegularRuntime(destination, expected);
  return manifest;
}
const bundledLauncher = 'bin/agent-hub-win-launcher.exe';

// The sole inherited-ACL exception is the exact signed executable identified
// by the installed route and its verified inventory. Never change ACLs or owners.
export function verifyUpgradeLaunchers(
  plan,
  {
    verify = verifyRegularRuntime,
    privateDigest = checkDigest,
    validate = (runtime, digest, installed) =>
      ps('scripts/windows-host-regular-launcher.ps1', [
        '-Runtime',
        runtime,
        '-Digest',
        digest,
        ...(installed ? ['-Installed'] : []),
      ]).trim(),
  } = {},
) {
  const { oldRoute, oldAction, newRoute, newAction } = plan;
  const matches = (route, action) =>
    join(route.program, bundledLauncher).toLowerCase() === action.launcher.toLowerCase();
  function signed(route, action, installed) {
    if (!matches(route, action)) fail('HOST_UPGRADE_LAUNCHER_PATH_CHANGED');
    const manifest = verify(route.program, route.runtimeSha256);
    const expected = manifest.files[bundledLauncher]?.sha256;
    if (
      !expected ||
      expected !== action.launcherSha256 ||
      validate(route.runtimeSha256, expected, installed) !== expected
    )
      fail('HOST_UPGRADE_LAUNCHER_CHANGED');
  }
  if (oldAction.launcher === newAction.launcher) {
    // Preserve legacy C# launchers and plans created by older upgraders.
    privateDigest(oldAction.launcher, oldAction.launcherSha256);
    return;
  }
  if (basename(oldAction.launcher).toLowerCase() === 'agent-hub-win-launcher.exe') {
    const oldProgram = matches(oldRoute, oldAction)
      ? oldRoute
      : (() => {
          const program = dirname(dirname(oldAction.launcher));
          const runtimeSha256 = basename(program);
          if (
            dirname(program).toLowerCase() !== dirname(oldRoute.program).toLowerCase() ||
            !/^[a-f0-9]{64}$/.test(runtimeSha256)
          )
            fail('HOST_UPGRADE_LAUNCHER_PATH_CHANGED');
          return { program, runtimeSha256 };
        })();
    signed(oldProgram, oldAction, true);
  } else {
    privateDigest(oldAction.launcher, oldAction.launcherSha256);
  }
  privateDigest(newAction.launcher, newAction.launcherSha256);
  signed(newRoute, newAction, false);
}

function load(directory) {
  directory = resolve(directory);
  const name = directory.slice(operations.length + 1);
  if (
    dirname(directory).toLowerCase() !== operations.toLowerCase() ||
    !/^[a-f0-9-]{36}$/.test(name)
  )
    fail('HOST_UPGRADE_OPERATION_REJECTED');
  const planBytes = readPrivate(join(directory, 'plan.json'));
  const plan = JSON.parse(planBytes);
  const lockValue = JSON.parse(readPrivate(lock));
  if (
    plan.operationId !== name ||
    lockValue.operationId !== name ||
    lockValue.planSha256 !== hash(planBytes)
  )
    fail('HOST_UPGRADE_LOCK_CHANGED');
  // Reconstruct the immutable plan rather than trusting paths from a receipt.
  const checked = planRegularUpgrade({
    operationId: plan.operationId,
    profile: homedir(),
    current: plan.oldRoute,
    expectedCurrentSha256: plan.expectedCurrentSha256,
    desiredRuntimeSha256: plan.newRoute.runtimeSha256,
    desiredSourceCommit: plan.newRoute.sourceCommit,
    configuration: plan.oldConfiguration,
    launcherPath: plan.oldAction.launcher,
    launcherSha256: plan.oldAction.launcherSha256,
    desiredLauncherSha256:
      plan.newAction.launcher === plan.oldAction.launcher
        ? undefined
        : plan.newAction.launcherSha256,
  });
  // An already prepared legacy operation can be inspected or rolled back. Only
  // its retired setting can differ from the reconstructed configuration.
  const storedConfiguration = {
    ...plan.newConfiguration,
    environment: withoutRetiredWindowsResponses(plan.newConfiguration.environment),
  };
  for (const key of Object.keys(checked)) {
    const stored = key === 'newConfiguration' ? storedConfiguration : plan[key];
    if (json(checked[key]) !== json(stored)) fail('HOST_UPGRADE_PLAN_CHANGED');
  }
  verifyUpgradeLaunchers(checked);
  return { directory, plan };
}
function release(directory, plan) {
  if (JSON.parse(readPrivate(lock)).operationId !== plan.operationId)
    fail('HOST_UPGRADE_LOCK_CHANGED');
  unlinkSync(lock);
  return {
    operationId: plan.operationId,
    directory,
    hostId: plan.oldRoute.hostId,
    runtimeSha256: plan.newRoute.runtimeSha256,
  };
}
export function inspectUpgradePreparation(abandon = false) {
  if (!existsSync(lock)) return { active: false };
  const value = JSON.parse(readPrivate(lock));
  if (!/^[a-f0-9-]{36}$/.test(value.operationId ?? '')) fail('HOST_UPGRADE_LOCK_CHANGED');
  const directory = join(operations, value.operationId);
  const phases = [
    'plan',
    'task',
    'snapshot',
    'prepared',
    'stop-intent',
    'stopped',
    'task-replaced',
    'configuration-replaced',
    'pointer-replaced',
    'run-intent',
    'started',
    'healthy',
    'interrupted',
  ];
  const present = phases.filter((name) => existsSync(join(directory, name + '.json')));
  const result = {
    active: true,
    operationId: value.operationId,
    directory,
    present,
    pointerUnchanged: hash(readPrivate(pointer)) === value.pointerSha256,
    configurationUnchanged: hash(readPrivate(value.configuration)) === value.configurationSha256,
  };
  if (abandon) {
    // Preparation only publishes unused code and reads the Task. Once the stop
    // intent exists, reconcile/rollback is required; never replay an operation.
    if (
      present.includes('stop-intent') ||
      !result.pointerUnchanged ||
      !result.configurationUnchanged
    )
      fail('HOST_UPGRADE_ABANDON_REJECTED');
    makePrivateDirectorySync(directory);
    receipt(directory, 'abandoned-preparation', { operationId: value.operationId });
    if (JSON.parse(readPrivate(lock)).operationId !== value.operationId)
      fail('HOST_UPGRADE_LOCK_CHANGED');
    unlinkSync(lock);
    return { ...result, active: false, status: 'abandoned-preparation', preservedArtifacts: true };
  }
  return result;
}
export function assertUpgradeLauncherSourceCompatibility({
  bundled,
  source,
  currentProgram,
  hashFile = sha,
}) {
  // Bundled signed launchers (agent-hub-win-launcher.exe) are independently verified via manifest,
  // SHA-256, Authenticode, and ACL on both roots; only legacy locally compiled host-launcher.exe
  // depends on the launcher/compilation/recovery C# sources (task helpers bind to `source`).
  if (bundled) return;
  for (const name of [
    'host-launcher.cs',
    'private-state-compilation.cs',
    'private-state-recovery.cs',
  ]) {
    const relative = join('packages/codex-adapter/windows', name);
    if (hashFile(join(source, relative)) !== hashFile(join(currentProgram, relative))) {
      fail('HOST_UPGRADE_LAUNCHER_CHANGE_UNSUPPORTED');
    }
  }
}

export function prepareRegularUpgrade({
  source,
  runtimeSha256,
  launcherPath,
  launcherSha256,
  managed = false,
}) {
  const checkpoint = upgradeCheckpoint('prepare');
  if (process.platform !== 'win32') fail('HOST_UPGRADE_WINDOWS_ONLY');
  // Official read-only route checks profile owner/DACL/source namespace before use.
  const route = JSON.parse(ps('scripts/windows-host-regular-route.ps1', []));
  const currentBytes = readPrivate(pointer);
  if (route.pointerSha256 !== hash(currentBytes)) fail('HOST_UPGRADE_ROUTE_CHANGED');
  const current = JSON.parse(currentBytes);
  const configurationBytes = readPrivate(current.configuration);
  const configuration = JSON.parse(configurationBytes);
  assertUpgradeRuntimeIdentity(join(current.state, 'runtime.json'), current.hostId);
  const manifest = verifyRegularRuntime(source, runtimeSha256);
  const installed = verifyRegularRuntime(current.program, current.runtimeSha256);
  checkpoint();
  const bundled = basename(launcherPath).toLowerCase() === 'agent-hub-win-launcher.exe';
  assertUpgradeLauncherSourceCompatibility({
    bundled,
    source,
    currentProgram: current.program,
  });
  const desiredLauncherSha256 = bundled ? manifest.files[bundledLauncher]?.sha256 : undefined;
  if (bundled && !desiredLauncherSha256) fail('HOST_UPGRADE_LAUNCHER_MISSING');
  const operationId = randomUUID();
  const plan = planRegularUpgrade({
    operationId,
    profile: homedir(),
    current,
    expectedCurrentSha256: hash(currentBytes),
    desiredRuntimeSha256: runtimeSha256,
    desiredSourceCommit: manifest.sourceCommit,
    configuration,
    launcherPath,
    launcherSha256,
    desiredLauncherSha256,
  });
  if (bundled)
    publishVerifiedSource(
      source,
      runtimeSha256,
      plan.newRoute.program,
      join(dirname(plan.newRoute.program), '.upgrade-' + operationId),
      manifest,
    );
  // Both roots were fully checked in this synchronous preparation. Recheck
  // exact launcher bytes, signatures, owner and ACLs against those inventories.
  verifyUpgradeLaunchers(plan, {
    verify: (program, digest) => {
      if (program === current.program && digest === current.runtimeSha256) return installed;
      if (program === plan.newRoute.program && digest === runtimeSha256) return manifest;
      if (
        dirname(program).toLowerCase() === dirname(current.program).toLowerCase() &&
        /^[a-f0-9]{64}$/.test(digest) &&
        basename(program) === digest
      ) {
        return verifyRegularRuntime(program, digest);
      }
      fail('HOST_UPGRADE_LAUNCHER_PATH_CHANGED');
    },
  });
  checkpoint();
  plan.expectedConfigurationSha256 = hash(configurationBytes);
  plan.taskHelperSources = Object.fromEntries(
    ['private-state.cs', 'private-state-compilation.cs', 'private-state-recovery.cs'].map(
      (name) => [name, sha(join(source, 'packages/codex-adapter/windows', name))],
    ),
  );
  makePrivateDirectorySync(operations);
  let fd;
  try {
    fd = openPrivateFileSync(lock, 'wx');
  } catch (error) {
    if (error?.code === 'EEXIST') fail('HOST_UPGRADE_LOCK_EXISTS');
    throw error;
  }
  try {
    writePrivateFileSync(
      fd,
      json({
        operationId,
        planSha256: hash(json(plan)),
        pointerSha256: hash(currentBytes),
        configuration: current.configuration,
        configurationSha256: hash(configurationBytes),
        // The manager's sync runner spans prepare AND apply. A second manager
        // may not abandon the lock in the gap between the two children.
        pid: managed ? process.ppid : process.pid,
        at: new Date().toISOString(),
      }),
      { flush: true },
    );
  } finally {
    closeSync(fd);
  }
  const directory = join(operations, operationId);
  makePrivateDirectorySync(directory);
  writePrivateFileSync(join(directory, 'plan.json'), json(plan), { flag: 'wx', flush: true });
  writePrivateFileSync(join(directory, 'original-pointer.json'), currentBytes, { flag: 'wx' });
  writePrivateFileSync(join(directory, 'original-configuration.json'), configurationBytes, {
    flag: 'wx',
  });
  if (!bundled)
    publishVerifiedSource(
      source,
      runtimeSha256,
      plan.newRoute.program,
      join(dirname(plan.newRoute.program), '.upgrade-' + operationId),
      manifest,
    );
  const snapshot = task('snapshot', directory);
  receipt(directory, 'snapshot', snapshot);
  receipt(directory, 'prepared', { runtimeSha256, sourceCommit: manifest.sourceCommit });
  return {
    directory,
    operationId,
    hostId: current.hostId,
    runtimeSha256,
    sourceCommit: manifest.sourceCommit,
  };
}
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}
export async function probeUpgradeHealth(
  plan,
  {
    fetchImpl = fetch,
    readToken = () => readPrivate(join(plan.oldRoute.state, 'access-token')).toString().trim(),
    deadlineMs = 180_000,
    workspaceTimeoutMs = 8000,
    routesTimeoutMs = 5000,
    pollIntervalMs = 1000,
  } = {},
) {
  const config = plan.newConfiguration.environment;
  const token = readToken();
  const headers = { authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:${config.HOST_AGENT_PORT}`;
  const until = Date.now() + deadlineMs;
  let last = 'HOST_UPGRADE_HEALTH_TIMEOUT';
  while (Date.now() < until) {
    let tryRoutesFallback = false;
    try {
      const res = await fetchImpl(base + '/v1/workspace', {
        headers,
        signal: AbortSignal.timeout(workspaceTimeoutMs),
      });
      if (res.status === 503) {
        // Host HTTP server is alive while workspace catalog is warming up.
        tryRoutesFallback = true;
      } else {
        const value = await res.json();
        if (
          !res.ok ||
          value.hostId !== plan.oldRoute.hostId ||
          value.connectionMode !== 'desktop-runtime'
        )
          fail('HOST_UPGRADE_HEALTH_IDENTITY');
        return { hostId: value.hostId, connectionMode: value.connectionMode };
      }
    } catch (error) {
      if (error?.message === 'HOST_UPGRADE_HEALTH_IDENTITY') {
        last = error.message;
      } else {
        tryRoutesFallback = true;
        last = error?.message ?? 'HOST_UPGRADE_HEALTH_TIMEOUT';
      }
    }
    if (tryRoutesFallback) {
      try {
        const routesRes = await fetchImpl(
          base + '/v1/connection-routes?hostId=' + encodeURIComponent(plan.oldRoute.hostId),
          {
            headers,
            signal: AbortSignal.timeout(routesTimeoutMs),
          },
        );
        if (routesRes.ok) {
          const routes = await routesRes.json();
          if (
            routes?.target?.hostId === plan.oldRoute.hostId &&
            routes?.target?.runtimeId === 'desktop-runtime'
          ) {
            return {
              hostId: routes.target.hostId,
              connectionMode: routes.target.runtimeId,
            };
          }
          last = 'HOST_UPGRADE_HEALTH_IDENTITY';
        }
      } catch {
        /* Keep polling until deadline. */
      }
    }
    await new Promise((done) => setTimeout(done, pollIntervalMs));
  }
  fail(last.startsWith('HOST_UPGRADE_') ? last : 'HOST_UPGRADE_HEALTH_TIMEOUT');
}
async function health(plan) {
  return probeUpgradeHealth(plan);
}
const WORKER_REFRESHED_CONFIG_ENV_KEYS = new Set([
  'CODEX_EXECUTABLE',
  'CODEX_DESKTOP_VERSION',
  'CODEX_SHARED_SERVER_TOKEN_FILE',
]);

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalJson(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * After `started.json`, the new worker's normal startup recovery may pretty-print
 * `windows-host.json` and refresh verified Codex Desktop metadata keys
 * (`CODEX_EXECUTABLE`, `CODEX_DESKTOP_VERSION`, `CODEX_SHARED_SERVER_TOKEN_FILE`).
 * Every other configuration field and environment variable must still match identically.
 */
export function configurationMatchesUpgradedPlan(currentConfigBytes, plannedNewConfiguration) {
  if (hash(currentConfigBytes) === hash(json(plannedNewConfiguration))) return true;
  let current;
  try {
    current = JSON.parse(
      Buffer.isBuffer(currentConfigBytes)
        ? currentConfigBytes.toString('utf8')
        : String(currentConfigBytes),
    );
  } catch {
    return false;
  }
  if (
    !current ||
    typeof current !== 'object' ||
    Array.isArray(current) ||
    !current.environment ||
    typeof current.environment !== 'object' ||
    Array.isArray(current.environment)
  )
    return false;
  const { environment: currentEnv, ...currentRest } = current;
  const { environment: plannedEnv, ...plannedRest } = plannedNewConfiguration;
  if (JSON.stringify(canonicalJson(currentRest)) !== JSON.stringify(canonicalJson(plannedRest))) {
    return false;
  }
  const allKeys = new Set([...Object.keys(currentEnv), ...Object.keys(plannedEnv)]);
  for (const key of allKeys) {
    if (currentEnv[key] === plannedEnv[key]) continue;
    if (!WORKER_REFRESHED_CONFIG_ENV_KEYS.has(key)) return false;
    if (typeof currentEnv[key] !== 'string' || !currentEnv[key].trim()) return false;
  }
  return true;
}

export async function reconcileRegularUpgrade(deps = {}) {
  const checkpoint = upgradeCheckpoint('reconcile');
  const {
    lockPath = lock,
    operationsDir = operations,
    pointerPath = pointer,
    readPrivateFile = readPrivate,
    loadOperation = load,
    abandonPreparation = () => inspectUpgradePreparation(true),
    verifyRuntime = verifyRegularRuntime,
    runTask = task,
    checkHealth = health,
    writeReceipt = receipt,
    releaseLock = release,
    processAlive = isProcessAlive,
  } = deps;
  if (!existsSync(lockPath)) return { active: false, status: 'idle' };
  const lockValue = JSON.parse(readPrivateFile(lockPath));
  if (!/^[a-f0-9-]{36}$/.test(lockValue.operationId ?? '')) fail('HOST_UPGRADE_LOCK_CHANGED');
  const directory = join(operationsDir, lockValue.operationId);
  const hasPhase = (name) => existsSync(join(directory, name + '.json'));
  // Never disturb an active upgrade process that has not recorded interruption.
  if (
    !hasPhase('interrupted') &&
    Number.isInteger(lockValue.pid) &&
    lockValue.pid > 0 &&
    lockValue.pid !== process.pid &&
    processAlive(lockValue.pid)
  ) {
    fail('HOST_UPGRADE_LOCK_BUSY');
  }
  const pointerSha = hash(readPrivateFile(pointerPath));
  const configSha = hash(readPrivateFile(lockValue.configuration));
  if (
    !hasPhase('stop-intent') &&
    pointerSha === lockValue.pointerSha256 &&
    configSha === lockValue.configurationSha256
  ) {
    return abandonPreparation();
  }
  const { plan } = loadOperation(directory);
  const requiredPhases = [
    'prepared',
    'stop-intent',
    'stopped',
    'task-replaced',
    'configuration-replaced',
    'pointer-replaced',
    'run-intent',
    'started',
  ];
  if (!requiredPhases.every(hasPhase) || hasPhase('rollback-intent') || hasPhase('rolled-back')) {
    fail('HOST_UPGRADE_RECONCILE_REQUIRED');
  }
  const expectedNewPointerSha = hash(json(plan.newRoute));
  const currentConfigBytes = readPrivateFile(plan.oldRoute.configuration);
  if (
    pointerSha !== expectedNewPointerSha ||
    !configurationMatchesUpgradedPlan(currentConfigBytes, plan.newConfiguration)
  ) {
    fail('HOST_UPGRADE_RECONCILE_REQUIRED');
  }
  verifyRuntime(plan.newRoute.program, plan.newRoute.runtimeSha256);
  checkpoint();
  const status = runTask('status', directory);
  if (status?.route !== 'new' || !status.enabled || !status.running) {
    fail('HOST_UPGRADE_RECONCILE_REQUIRED');
  }
  const result = await checkHealth(plan);
  const runtime = runTask('verify-runtime', directory);
  if (!hasPhase('runtime-verified')) {
    writeReceipt(directory, 'runtime-verified', { ...runtime, reconciled: true });
  }
  if (!hasPhase('healthy')) {
    writeReceipt(directory, 'healthy', { ...result, reconciled: true });
  }
  return { ...releaseLock(directory, plan), status: 'reconciled-healthy', ...result };
}
export async function applyRegularUpgrade(operation, progress = () => {}) {
  const checkpoint = upgradeCheckpoint('apply');
  const { directory, plan } = load(operation);
  if (
    !existsSync(join(directory, 'prepared.json')) ||
    existsSync(join(directory, 'stop-intent.json'))
  )
    fail('HOST_UPGRADE_REPLAY_REJECTED');
  if (Object.hasOwn(plan.newConfiguration.environment, 'CODEX_DESKTOP_RESPONSES_CONFIG'))
    fail('HOST_UPGRADE_RETIRED_RESPONSES_PLAN');
  checkDigest(pointer, plan.expectedCurrentSha256);
  checkDigest(plan.oldRoute.configuration, plan.expectedConfigurationSha256);
  verifyRegularRuntime(plan.newRoute.program, plan.newRoute.runtimeSha256);
  const observed = task('status', directory);
  if (observed.route !== 'old' || !observed.enabled || !observed.running)
    fail('HOST_UPGRADE_TASK_CHANGED');
  checkpoint();
  await retireWindowsResponsesUrl(plan.oldConfiguration.environment);
  progress('switch');
  receipt(directory, 'stop-intent');
  try {
    stop(plan.oldAction);
    receipt(directory, 'stopped');
    task('apply', directory);
    receipt(directory, 'task-replaced');
    replaceUpgradeFile({
      target: plan.oldRoute.configuration,
      bytes: json(plan.newConfiguration),
      expected: plan.expectedConfigurationSha256,
      directory,
      name: 'configuration',
    });
    receipt(directory, 'configuration-replaced');
    replaceUpgradeFile({
      target: pointer,
      bytes: json(plan.newRoute),
      expected: plan.expectedCurrentSha256,
      directory,
      name: 'pointer',
    });
    receipt(directory, 'pointer-replaced');
    receipt(directory, 'run-intent');
    const started = task('start', directory);
    receipt(directory, 'started', { task: started });
    progress('health');
    const result = await health(plan);
    const runtime = task('verify-runtime', directory);
    receipt(directory, 'runtime-verified', runtime);
    receipt(directory, 'healthy', result);
    return { ...release(directory, plan), status: 'healthy', ...result };
  } catch (error) {
    receipt(directory, 'interrupted', { code: error.message.slice(0, 160) });
    // No automatic replay or blind rollback. Query exact Task/route and use the
    // explicit rollback entry only when every currently owned object matches.
    throw error;
  }
}
export async function rollbackRegularUpgrade(operation) {
  const { directory, plan } = load(operation);
  if (existsSync(join(directory, 'rollback-intent.json'))) fail('HOST_UPGRADE_REPLAY_REJECTED');
  const currentPointer = hash(readPrivate(pointer));
  const currentConfig = hash(readPrivate(plan.oldRoute.configuration));
  const newPointer = hash(json(plan.newRoute)),
    newConfig = hash(json(plan.newConfiguration));
  if (
    ![plan.expectedCurrentSha256, newPointer].includes(currentPointer) ||
    ![plan.expectedConfigurationSha256, newConfig].includes(currentConfig)
  )
    fail('HOST_UPGRADE_ROLLBACK_CONFLICT');
  const status = task('status', directory);
  if (!['old', 'new'].includes(status.route)) fail('HOST_UPGRADE_ROLLBACK_TASK_CONFLICT');
  const originalConfiguration = readPrivate(join(directory, 'original-configuration.json'));
  if (hash(originalConfiguration) !== plan.expectedConfigurationSha256)
    fail('HOST_UPGRADE_ROLLBACK_CONFIG_BACKUP_CHANGED');
  const currentEnvironment =
    currentConfig === newConfig
      ? plan.newConfiguration.environment
      : plan.oldConfiguration.environment;
  await retireWindowsResponsesUrl(currentEnvironment);
  receipt(directory, 'rollback-intent');
  stop(status.route === 'new' ? plan.newAction : plan.oldAction);
  if (currentPointer === newPointer)
    replaceUpgradeFile({
      target: pointer,
      bytes: readPrivate(join(directory, 'original-pointer.json')),
      expected: newPointer,
      directory,
      name: 'rollback-pointer',
    });
  const restoredConfiguration = {
    ...plan.oldConfiguration,
    environment: withoutRetiredWindowsResponses(plan.oldConfiguration.environment),
  };
  const restoredBytes = Object.hasOwn(
    plan.oldConfiguration.environment,
    'CODEX_DESKTOP_RESPONSES_CONFIG',
  )
    ? json(restoredConfiguration)
    : originalConfiguration;
  if (currentConfig !== hash(restoredBytes))
    replaceUpgradeFile({
      target: plan.oldRoute.configuration,
      bytes: restoredBytes,
      expected: currentConfig,
      directory,
      name: 'rollback-configuration',
    });
  if (status.route === 'new') task('restore', directory);
  receipt(directory, 'rollback-run-intent');
  task('start-old', directory);
  const result = await health({ ...plan, newConfiguration: restoredConfiguration });
  receipt(directory, 'rolled-back', result);
  return { ...release(directory, plan), status: 'rolled-back' };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, ...args] = process.argv.slice(2);
    let result;
    process.stderr.on('error', () => {}); // Manager may close while the independent operation completes.
    const progress = (stage) => process.stderr.write('AH_SYNC:' + stage + '\n');
    if (
      action === 'prepare' &&
      (args.length === 4 || (args.length === 5 && args[4] === '--managed'))
    ) {
      result = prepareRegularUpgrade({
        source: resolve(args[0]),
        runtimeSha256: args[1],
        launcherPath: args[2],
        launcherSha256: args[3],
        managed: args[4] === '--managed',
      });
    } else if (action === 'inspect' && args.length === 0) result = inspectUpgradePreparation();
    else if (action === 'abandon-preparation' && args.length === 0)
      result = inspectUpgradePreparation(true);
    else if (action === 'reconcile' && args.length === 0) result = await reconcileRegularUpgrade();
    else if (action === 'apply' && args.length === 1)
      result = await applyRegularUpgrade(args[0], progress);
    else if (action === 'rollback' && args.length === 1)
      result = await rollbackRegularUpgrade(args[0]);
    else if (action === 'status' && args.length === 1) {
      const { directory, plan } = load(args[0]);
      result = {
        task: task('status', directory),
        pointerSha256: sha(pointer),
        configurationSha256: sha(plan.oldRoute.configuration),
      };
    } else fail('HOST_UPGRADE_ARGUMENTS_REJECTED');
    console.log(json(result));
  } catch (error) {
    if (error?.code === 'ETIMEDOUT') {
      const phase = process.argv[2];
      if (['prepare', 'reconcile', 'apply'].includes(phase))
        fail('HOST_UPGRADE_' + phase.toUpperCase() + '_TIMEOUT');
    }
    throw error;
  } finally {
    closeWindowsPrivateStateBackend();
  }
}
