import './windows-hidden-spawn-guard.mjs';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  unlinkSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { superviseWorker, workerRecoveryState } from './host-worker-supervisor.mjs';
import { installWindowsPrivateStateFixture } from './fixtures/windows-private-state-boundary.mjs';

// Actual discovery, archive parsing and atomic publication. Only OS identity APIs
// are stubbed; this is not Windows signature/DACL/desktop acceptance.
const directory = mkdtempSync(join(tmpdir(), 'windows-recovery-'));
const permissions = installWindowsPrivateStateFixture(
  directory,
  new URL('../packages/codex-adapter/dist/desktop-platform.js', import.meta.url),
);
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const originalExec = childProcess.execFileSync;
const originalEnv = {
  SystemRoot: process.env.SystemRoot,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  PSModulePath: process.env.PSModulePath,
};
const originalEnvHash = createHash('sha256').update(JSON.stringify(originalEnv)).digest('hex');
const restoreEnvironment = () => {
  for (const [key, value] of Object.entries(originalEnv))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
};
let supervisor;
let closePrivateState;
try {
  const { discoverWindowsDesktopCli, refreshWindowsHostConfiguration } =
    await import('./windows-desktop-recovery.mjs');
  const { inspectWindowsPipe, loadWindowsDesktop, closeWindowsPrivateStateBackend } =
    await import('../packages/codex-adapter/dist/desktop-platform.js');
  closePrivateState = closeWindowsPrivateStateBackend;
  const owner = join(directory, 'installed/Codex.exe');
  const cli = join(directory, 'user/OpenAI/Codex/bin/e78bad9887fa50cf/codex.exe');
  const desktopPath = join(directory, 'windows-desktop.json');
  const hostPath = join(directory, 'windows-host.json');
  mkdirSync(join(directory, 'installed/resources'), { recursive: true });
  mkdirSync(join(directory, 'user/OpenAI/Codex/bin/e78bad9887fa50cf'), { recursive: true });
  writeFileSync(owner, 'synthetic desktop');
  writeFileSync(cli, 'synthetic cli');
  const info = Buffer.from(JSON.stringify({ version: 'future-metadata' }));
  const module = Buffer.from(
    'win32 codex-ipc ipc.sock {"thread-stream-state-changed":11,"thread-follower-start-turn":2,"thread-follower-interrupt-turn":4}',
  );
  const tree = {
    files: {
      'package.json': { offset: '0', size: info.length },
      '.vite': {
        files: {
          build: { files: { 'ipc.js': { offset: String(info.length), size: module.length } } },
        },
      },
    },
  };
  const json = Buffer.from(JSON.stringify(tree));
  const headerSize = 8 + Math.ceil(json.length / 4) * 4;
  const header = Buffer.alloc(8 + headerSize);
  header.writeUInt32LE(headerSize, 4);
  header.writeUInt32LE(json.length, 12);
  json.copy(header, 16);
  writeFileSync(
    join(directory, 'installed/resources/app.asar'),
    Buffer.concat([header, info, module]),
  );
  const identity = {
    pid: 1234,
    startedAtUnixMs: Date.now() - 60_000,
    executable: owner,
    executableSha256: 'a'.repeat(64),
    sameUser: true,
    sameSession: true,
  };
  let failure;
  let validCli = true;
  const cliHashes = new Map();
  const calls = [];
  process.env.SystemRoot = join(directory, 'system');
  process.env.LOCALAPPDATA = join(directory, 'user');
  process.env.PSModulePath = 'synthetic-ps7';
  mkdirSync(join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319'), {
    recursive: true,
  });
  writeFileSync(
    join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    'synthetic compiler',
  );
  Object.defineProperty(process, 'platform', { value: 'win32' });
  childProcess.execFileSync = (file, args, options) => {
    calls.push(args);
    if (file.endsWith('powershell.exe'))
      assert(!Object.keys(options.env).some((key) => key.toUpperCase() === 'PSMODULEPATH'));
    if (file.endsWith('csc.exe')) {
      writeFileSync(args.find((v) => v.startsWith('/out:')).slice(5), 'synthetic helper');
      return '';
    }
    if (args.includes('inspect')) {
      if (failure) throw Object.assign(new Error('private error'), { stderr: failure + '\n' });
      return JSON.stringify(identity);
    }
    if (args.some((v) => v.endsWith('desktop-cli.ps1'))) {
      if (!validCli)
        throw Object.assign(new Error('private CLI identity error'), {
          stderr: 'WINDOWS_CLI_REJECTED\n',
        });
      const path = args[args.indexOf('-Path') + 1];
      return JSON.stringify({
        sha256: cliHashes.get(path) ?? (args.includes(cli) ? 'b'.repeat(64) : 'c'.repeat(64)),
      });
    }
    throw new Error('Unexpected OS call');
  };
  syncBuiltinESMExports();
  const desktop = {
    executable: 'missing-old-desktop',
    validationOnly: true,
    verification: 'historical-report',
    custom: 'preserved',
  };
  const configuration = {
    custom: 'preserved',
    environment: {
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      CODEX_EXECUTABLE: 'missing-cli',
      CODEX_DESKTOP_WINDOWS_CONFIG: desktopPath,
      CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG: 'preserved-prepared',
      HOST_AGENT_ROOT: 'preserved-root',
      HOST_AGENT_PORT: '8794',
    },
  };
  writeFileSync(desktopPath, JSON.stringify(desktop));
  writeFileSync(hostPath, JSON.stringify(configuration));
  const refreshed = refreshWindowsHostConfiguration(hostPath);
  assert(refreshed.changed);
  assert.equal(refreshed.configuration.environment.CODEX_EXECUTABLE, cli);
  assert.equal(refreshed.configuration.environment.CODEX_DESKTOP_VERSION, 'future-metadata');
  for (const key of ['CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG', 'HOST_AGENT_ROOT', 'HOST_AGENT_PORT'])
    assert.equal(refreshed.configuration.environment[key], configuration.environment[key]);
  assert.equal(refreshed.configuration.custom, configuration.custom);
  const resultDesktop = JSON.parse(readFileSync(desktopPath));
  assert.equal(resultDesktop.validationOnly, true);
  assert.equal(resultDesktop.verification, desktop.verification);
  assert.equal(resultDesktop.custom, desktop.custom);
  assert(!refreshWindowsHostConfiguration(hostPath).changed, 'Repeated startup is idempotent');
  // Reproduce the live worker's stale startup paths after a desktop update.
  // The ordinary strict inspector still rejects them. Runtime reconnection
  // resolves the current native owner without rewriting any private state.
  writeFileSync(desktopPath, JSON.stringify({ ...desktop, archive: 'missing-old-archive' }));
  const staleBytes = readFileSync(desktopPath);
  assert.throws(() => loadWindowsDesktop(desktopPath, 'host'), /Wrong Windows desktop/);
  const live = loadWindowsDesktop(desktopPath, 'host', { executable: 'missing-cli' });
  assert.equal(live.identity.executable, owner);
  assert.equal(live.executable, cli);
  assert.equal(live.archive.version, 'future-metadata');
  assert.deepEqual(readFileSync(desktopPath), staleBytes);
  assert.deepEqual(
    readFileSync(hostPath),
    Buffer.from(JSON.stringify(refreshed.configuration, null, 2) + '\n'),
  );
  // The shared runtime coordinator must also recover independently of IPC.
  // Only OS trust APIs above are replaced; discovery/cache/generation are real.
  const { DesktopInstallation } =
    await import('../packages/codex-adapter/dist/desktop-installation.js');
  // Exercise the default worker boundary too. A synchronous OS inspection
  // cannot complete until the Host event loop acknowledges it has started.
  const workerFixture = join(directory, 'inspection');
  mkdirSync(workerFixture);
  writeFileSync(join(workerFixture, 'package.json'), '{"type":"module"}');
  for (const file of [
    'desktop-installation.js',
    'desktop-installation-worker.js',
    'windows-process.js',
  ])
    copyFileSync(
      new URL('../packages/codex-adapter/dist/' + file, import.meta.url),
      join(workerFixture, file),
    );
  writeFileSync(
    join(workerFixture, 'windows-shared-service.js'),
    'export function verifyWindowsDesktopSharedService() { throw Error() } export function isWindowsSharedProbeTimeout() {return false}',
  );
  writeFileSync(
    join(workerFixture, 'desktop-platform.js'),
    `
    import { isMainThread } from 'node:worker_threads';
    import { getWindowsProcessGate } from './windows-process.js';
    Object.defineProperty(process, 'platform', {value:'win32'});
    let signal;
    export function readMacDesktopVersion() { throw Error() }
    export function loadWindowsDesktop(control) {
      if (isMainThread || getWindowsProcessGate().byteLength !== 4) throw Error();
      signal = new Int32Array(control);
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
      if (Atomics.wait(signal, 0, 1, 5000) === 'timed-out') throw Error();
      throw Object.assign(Error(), {code: 'WINDOWS_CLI_NOT_FOUND'});
    }
    export function closeWindowsPrivateStateBackend() { Atomics.store(signal, 0, 3); }
  `,
  );
  const { DesktopInstallation: IsolatedInstallation } = await import(
    pathToFileURL(join(workerFixture, 'desktop-installation.js'))
  );
  const inspectionSignal = new Int32Array(new SharedArrayBuffer(4));
  const inspecting = new IsolatedInstallation(
    { windowsDesktopConfig: inspectionSignal.buffer },
    'host',
  ).resolve();
  const rejected = assert.rejects(inspecting, { code: 'WINDOWS_CLI_NOT_FOUND' });
  await Atomics.waitAsync(inspectionSignal, 0, 0, 5000).value;
  assert.equal(Atomics.exchange(inspectionSignal, 0, 2), 1);
  Atomics.notify(inspectionSignal, 0);
  await rejected;
  assert.equal(
    Atomics.load(inspectionSignal, 0),
    3,
    'Worker closes its private helper before discovery settles',
  );
  const originalNow = Date.now;
  let clock = originalNow();
  const originalCli = readFileSync(cli);
  const migratedCli = join(directory, 'installed/resources/codex.exe');
  try {
    Date.now = () => clock;
    const coordinator = new DesktopInstallation(
      { windowsDesktopConfig: desktopPath, executable: 'missing-cli' },
      'host',
      // OS stubs above belong to this isolate. Exercise the same loader here.
      async (...args) => loadWindowsDesktop(...args),
    );
    const beforeDiscovery = calls.filter((args) => args.includes('inspect')).length;
    const snapshots = await Promise.all(Array.from({ length: 12 }, () => coordinator.resolve()));
    assert(
      snapshots.every((value) => value === snapshots[0]),
      'Concurrent independent readers share one discovery',
    );
    assert.equal(calls.filter((args) => args.includes('inspect')).length, beforeDiscovery + 1);
    assert.equal(snapshots[0].executable, cli);
    unlinkSync(cli);
    writeFileSync(migratedCli, 'synthetic current bundled cli');
    const migrated = await coordinator.resolve();
    assert.equal(
      migrated.executable,
      migratedCli,
      'A missing cached CLI invalidates even the success TTL',
    );
    assert.notEqual(migrated.generation, snapshots[0].generation);
    clock += 1100;
    identity.pid++;
    const reopened = await coordinator.resolve(true);
    assert.notEqual(
      reopened.generation,
      migrated.generation,
      'Same-path desktop reopen changes metadata generation',
    );
    const inspectedBeforeReplacement = calls.filter((args) => args.includes('inspect')).length;
    writeFileSync(migratedCli, 'synthetic same-path changed CLI bytes');
    const samePathReplacement = await coordinator.resolve();
    assert.notEqual(samePathReplacement.generation, reopened.generation);
    assert.equal(
      calls.filter((args) => args.includes('inspect')).length,
      inspectedBeforeReplacement + 1,
      'Same-path file replacement invalidates trust even within the one-second discovery floor',
    );
    identity.pid--;
    validCli = false;
    clock += 1100;
    await assert.rejects(
      coordinator.resolve(true),
      (error) => error.code === 'WINDOWS_CLI_NOT_FOUND',
    );
    assert.equal(coordinator.available, false);
    const failedCalls = calls.length;
    await assert.rejects(
      coordinator.resolve(true),
      (error) => error.code === 'WINDOWS_CLI_NOT_FOUND',
    );
    assert.equal(calls.length, failedCalls, 'Even forced requests respect failure backoff');
    validCli = true;
    clock += 1001;
    assert.equal((await coordinator.resolve()).executable, migratedCli);
    assert.equal(coordinator.available, true);
    assert.deepEqual(
      readFileSync(desktopPath),
      staleBytes,
      'Live recovery never rewrites private startup configuration',
    );
  } finally {
    Date.now = originalNow;
    validCli = true;
    if (existsSync(migratedCli)) unlinkSync(migratedCli);
    writeFileSync(cli, originalCli);
  }
  for (const property of ['sameUser', 'sameSession']) {
    identity[property] = false;
    assert.throws(() => loadWindowsDesktop(desktopPath, 'host', { executable: cli }), /identity/);
    identity[property] = true;
  }
  validCli = false;
  assert.throws(
    () => loadWindowsDesktop(desktopPath, 'host', { executable: cli }),
    (error) => error.code === 'WINDOWS_CLI_NOT_FOUND',
  );
  validCli = true;
  assert.deepEqual(readFileSync(desktopPath), staleBytes);
  refreshWindowsHostConfiguration(hostPath);

  const before = readFileSync(hostPath);
  const desktopBefore = readFileSync(desktopPath);
  for (const reason of ['WINDOWS_DESKTOP_NOT_RUNNING', 'WINDOWS_POWERSHELL_MODULE_UNAVAILABLE']) {
    failure = reason;
    assert.throws(
      () => refreshWindowsHostConfiguration(hostPath),
      (error) => error.code === reason,
    );
    assert.deepEqual(readFileSync(hostPath), before);
    assert.deepEqual(readFileSync(desktopPath), desktopBefore);
  }
  failure = undefined;
  validCli = false;
  assert.throws(
    () => refreshWindowsHostConfiguration(hostPath),
    (error) => error.code === 'WINDOWS_CLI_NOT_FOUND',
  );
  assert.deepEqual(readFileSync(hostPath), before);
  validCli = true;
  const second = join(directory, 'user/OpenAI/Codex/bin/abcdef0123456789');
  mkdirSync(second);
  writeFileSync(join(second, 'codex.exe'), 'different synthetic payload');
  assert.throws(
    () => discoverWindowsDesktopCli(identity, 'missing-cli'),
    (error) => error.code === 'WINDOWS_CLI_AMBIGUOUS',
  );
  assert.equal(
    discoverWindowsDesktopCli(identity, cli),
    cli,
    'A valid configured CLI survives old cached payloads',
  );
  assert(!refreshWindowsHostConfiguration(hostPath).changed);
  const startedAtUnixMs = identity.startedAtUnixMs;
  const bundledCli = join(directory, 'installed/resources/codex.exe');
  writeFileSync(bundledCli, 'synthetic Store payload');
  cliHashes.set(join(second, 'codex.exe'), 'd'.repeat(64));
  try {
    // A configured older staged payload must not beat the current bundle.
    assert.equal(discoverWindowsDesktopCli(identity, cli), bundledCli);
    cliHashes.set(cli, 'c'.repeat(64));
    assert.equal(
      discoverWindowsDesktopCli(identity, 'missing-cli'),
      cli,
      'Prefer a staged copy of the same bundled payload without launching the Store binary',
    );
    assert.equal(discoverWindowsDesktopCli(identity, cli), cli);
    const otherCli = join(second, 'codex.exe');
    cliHashes.set(otherCli, 'c'.repeat(64));
    assert.equal(discoverWindowsDesktopCli(identity, otherCli), otherCli);
    cliHashes.set(otherCli, 'd'.repeat(64));
    assert.equal(
      discoverWindowsDesktopCli(identity, otherCli),
      cli,
      'A configured staged copy with different bytes cannot override a matching copy',
    );
    const looseCli = join(directory, 'codex.exe');
    writeFileSync(looseCli, 'synthetic loose payload');
    assert.equal(
      discoverWindowsDesktopCli(identity, looseCli),
      cli,
      'Even matching bytes outside the official staging paths do not gain preference',
    );
    const otherBundleDirectory = join(directory, 'installed/bin');
    mkdirSync(otherBundleDirectory);
    const otherBundle = join(otherBundleDirectory, 'codex.exe');
    writeFileSync(otherBundle, 'other bundled payload');
    cliHashes.set(otherBundle, 'd'.repeat(64));
    assert.throws(
      () => discoverWindowsDesktopCli(identity, cli),
      (error) => error.code === 'WINDOWS_CLI_AMBIGUOUS',
      'A matching staged copy must not resolve an ambiguous desktop bundle',
    );
    assert.equal(discoverWindowsDesktopCli(identity, bundledCli), cli);
  } finally {
    cliHashes.clear();
    unlinkSync(bundledCli);
  }
  for (const invalid of [undefined, 0, Date.now() + 60_000]) {
    identity.startedAtUnixMs = invalid;
    assert.throws(() => inspectWindowsPipe(), /Invalid Windows desktop identity/);
  }
  identity.startedAtUnixMs = startedAtUnixMs;
  identity.sameUser = false;
  assert.throws(() => inspectWindowsPipe(), /Invalid Windows desktop identity/);
  assert.equal(process.env.PSModulePath, 'synthetic-ps7', 'Parent environment preserved');
  assert(!readdirSync(directory).some((name) => name.endsWith('.tmp')));
  assert(
    calls.every((args) => !args.includes('app-server')),
    'Discovery never executes CLI or model input',
  );
  assert(permissions.calls.some((call) => call.action === 'check' && call.path === hostPath));
  assert(
    permissions.calls.some((call) => call.action === 'protect-file' && call.path.endsWith('.tmp')),
    'Atomic publication must still cross the private-file boundary',
  );
  Object.defineProperty(process, 'platform', originalPlatform);
  childProcess.execFileSync = originalExec;
  syncBuiltinESMExports();
  restoreEnvironment();

  // A real Node HTTP child hangs, then degrades, then recovers. Probe transitions
  // never kill a live worker, and stop prevents further probes or launches.
  const child = join(directory, 'http-child.mjs');
  const marker = join(directory, 'port');
  const environmentProof = join(directory, 'child-environment-sha256');
  const control = join(directory, 'health-control');
  writeFileSync(control, 'http-unhealthy');
  writeFileSync(
    child,
    `import {createServer} from 'node:http'; import {writeFileSync,readFileSync} from 'node:fs'; import {createHash} from 'node:crypto';
const environment={SystemRoot:process.env.SystemRoot,LOCALAPPDATA:process.env.LOCALAPPDATA,PSModulePath:process.env.PSModulePath};
writeFileSync(${JSON.stringify(environmentProof)},createHash('sha256').update(JSON.stringify(environment)).digest('hex'));
const server=createServer((_req,res)=>{ const state=readFileSync(${JSON.stringify(control)},'utf8'); if(state!=='http-unhealthy')res.end(JSON.stringify({state})); }); server.listen(0,'127.0.0.1',()=>writeFileSync(${JSON.stringify(marker)},String(server.address().port)));
process.on('message',()=>{server.closeAllConnections();server.close(()=>process.exit(0));}); process.once('disconnect',()=>process.exit(1));`,
  );
  let probeState = 'http-unhealthy';
  let probeCount = 0;
  let actualHttpTimeouts = 0;
  const reports = [];
  supervisor = superviseWorker({
    executable: process.execPath,
    args: [child],
    report: (entry) => reports.push(entry),
    probeIntervalMs: 10,
    probe: async () => {
      probeCount++;
      if (!existsSync(marker)) throw Error('starting');
      const port = readFileSync(marker, 'utf8');
      try {
        return (
          await (
            await fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(100) })
          ).json()
        ).state;
      } catch (error) {
        if (error.name === 'TimeoutError') actualHttpTimeouts++;
        throw error;
      }
    },
  });
  const childFailure = (reason, entry) =>
    new Error(
      `${reason}: ${JSON.stringify({
        exitCode: entry?.exitCode ?? null,
        signal: entry?.signal ?? null,
        spawnCode: entry?.code ?? null,
        markerPresent: existsSync(marker),
        probeCount,
        actualHttpTimeouts,
        starts: reports.filter((v) => v.event === 'started').length,
        states: [...new Set(reports.map((v) => v.state).filter(Boolean))],
      })}`,
    );
  const until = async (condition) => {
    for (let i = 0; i < 200; i++) {
      const exited = reports.find((v) => v.event === 'exited');
      if (exited) throw childFailure('Recovery fixture child exited', exited);
      const spawnFailure = reports.find((v) => v.event === 'spawn-failure');
      if (spawnFailure) throw childFailure('Recovery fixture child spawn failed', spawnFailure);
      if (condition()) return;
      await delay(10);
    }
    throw childFailure('Recovery fixture timed out');
  };
  await until(
    () =>
      existsSync(marker) &&
      actualHttpTimeouts > 0 &&
      reports.some((v) => v.state === 'http-unhealthy'),
  );
  assert.equal(
    readFileSync(environmentProof, 'utf8'),
    originalEnvHash,
    'Real HTTP child must inherit the original system environment',
  );
  probeState = 'persistence-degraded';
  writeFileSync(control, probeState);
  await until(() => reports.some((v) => v.state === probeState));
  probeState = 'runtime-degraded';
  writeFileSync(control, probeState);
  await until(() => reports.some((v) => v.state === probeState));
  probeState = 'healthy';
  writeFileSync(control, probeState);
  await until(() => reports.some((v) => v.state === probeState));
  assert.equal(reports.filter((v) => v.event === 'started').length, 1);
  assert.equal(reports.filter((v) => v.event === 'exited').length, 0);
  await supervisor.stop();
  const stopped = probeCount;
  await delay(50);
  assert.equal(probeCount, stopped);
  assert.equal(
    workerRecoveryState('uncaught', 'WINDOWS_DESKTOP_NOT_RUNNING'),
    'desktop-not-running',
  );
  assert.equal(
    workerRecoveryState('uncaught', 'WINDOWS_CLI_NOT_FOUND'),
    'configuration-refresh-required',
  );
  assert.equal(workerRecoveryState('history-save', 'ENOSPC'), 'persistence-degraded');
  console.log(
    JSON.stringify({
      result: 'passed',
      evidence: 'OS identity fixture plus isolated real Node child; not Windows acceptance',
      hashedCliDiscovery: true,
      startupRefreshPreservesConfiguration: true,
      liveWorkerNeverKilledForHealth: true,
      originalChildEnvironment: true,
      actualHttpTimeouts,
    }),
  );
} finally {
  await supervisor?.stop();
  closePrivateState?.();
  permissions.restore();
  Object.defineProperty(process, 'platform', originalPlatform);
  childProcess.execFileSync = originalExec;
  syncBuiltinESMExports();
  restoreEnvironment();
  rmSync(directory, { recursive: true, force: true });
}
