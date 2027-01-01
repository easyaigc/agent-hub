import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, truncateSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  makePrivateDirectorySync,
  writePrivateFileSync,
  closeWindowsPrivateStateBackend,
} from '../packages/codex-adapter/dist/desktop-platform.js';
import {
  assertUpgradeRuntimeIdentity,
  configurationMatchesUpgradedPlan,
  probeUpgradeHealth,
  publishUpgradeRuntime,
  reconcileRegularUpgrade,
  replaceUpgradeFile,
} from './windows-host-regular-upgrade.mjs';
const digest = (b) => createHash('sha256').update(b).digest('hex');

test('large runtime state preserves identity checks and does not widen configuration budgets', () => {
  const base = resolve('.local/upgrade-state-fixture-' + randomUUID());
  const file = join(base, 'runtime.json');
  const hostId = randomUUID();
  try {
    makePrivateDirectorySync(base);
    const bytes = JSON.stringify({ hostId, cache: 'x'.repeat(3 * 1024 * 1024) });
    writePrivateFileSync(file, bytes, { flag: 'wx' });
    assertUpgradeRuntimeIdentity(file, hostId);
    assert.throws(
      () => assertUpgradeRuntimeIdentity(file, randomUUID()),
      /HOST_UPGRADE_HOST_CHANGED/,
    );
    assert.throws(
      () =>
        replaceUpgradeFile(
          { target: file, bytes: '{}', expected: digest(bytes), directory: base, name: 'large' },
          () => assert.fail('oversized configuration must not be replaced'),
        ),
      /HOST_UPGRADE_FILE_REJECTED/,
    );
    assert.equal(existsSync(join(base, 'large.prepared')), false);
    truncateSync(file, 64 * 1024 * 1024 + 1);
    assert.throws(() => assertUpgradeRuntimeIdentity(file, hostId), /HOST_UPGRADE_FILE_REJECTED/);
  } finally {
    closeWindowsPrivateStateBackend();
    rmSync(base, { recursive: true });
  }
});

test('publishes a closed private runtime, reuses verified bytes and rejects a changed artifact', () => {
  const base = resolve('.local/upgrade-fixture-' + randomUUID());
  const source = join(base, 'source'),
    destination = join(base, 'program'),
    staging = join(base, 'staging');
  try {
    makePrivateDirectorySync(source);
    const files = {};
    for (const name of [
      'bin/node.exe',
      'scripts/windows-desktop-worker.mjs',
      'apps/host-agent/dist/runtime-entry.js',
    ]) {
      const path = join(source, name),
        bytes = Buffer.from('fixture:' + name);
      makePrivateDirectorySync(resolve(path, '..'));
      writePrivateFileSync(path, bytes, { flag: 'wx' });
      files[name] = { bytes: bytes.length, sha256: digest(bytes) };
    }
    const manifest = Buffer.from(
      JSON.stringify({
        format: 'windows-host-regular-runtime-v1',
        sourceCommit: '1'.repeat(40),
        files,
      }),
    );
    writePrivateFileSync(join(source, 'runtime-manifest.json'), manifest, { flag: 'wx' });
    const sha = digest(manifest);
    publishUpgradeRuntime(source, sha, destination, staging);
    assert.equal(existsSync(staging), false);
    assert.deepEqual(readFileSync(join(destination, 'runtime-manifest.json')), manifest);
    assert.deepEqual(publishUpgradeRuntime(source, sha, destination, staging).files, files);
    writePrivateFileSync(join(source, 'bin/node.exe'), 'changed');
    assert.throws(
      () => publishUpgradeRuntime(source, sha, destination, staging),
      /HOST_RUNTIME_FILE_CHANGED/,
    );
    assert.equal(readFileSync(join(destination, 'bin/node.exe'), 'utf8'), 'fixture:bin/node.exe');
  } finally {
    closeWindowsPrivateStateBackend();
    rmSync(base, { recursive: true });
  }
});

test('replacement fences reject stale input before write and preserve actual backup on conflict', () => {
  const base = resolve('.local/upgrade-fixture-' + randomUUID());
  const target = join(base, 'target.json');
  try {
    makePrivateDirectorySync(base);
    writePrivateFileSync(target, 'old', { flag: 'wx' });
    assert.throws(
      () =>
        replaceUpgradeFile(
          { target, bytes: 'new', expected: digest('stale'), directory: base, name: 'stale' },
          () => assert.fail('must not invoke native replace'),
        ),
      /HOST_UPGRADE_CONCURRENT_CHANGE/,
    );
    assert.equal(existsSync(join(base, 'stale.prepared')), false);
    const conflict = (_script, args) => {
      const backup = args[args.indexOf('-Backup') + 1];
      writePrivateFileSync(backup, 'concurrent', { flag: 'wx' });
      writePrivateFileSync(target, 'new');
      return JSON.stringify({ replacedSha256: digest('concurrent') });
    };
    assert.throws(
      () =>
        replaceUpgradeFile(
          { target, bytes: 'new', expected: digest('old'), directory: base, name: 'race' },
          conflict,
        ),
      /HOST_UPGRADE_REPLACEMENT_UNCERTAIN/,
    );
    assert.equal(readFileSync(join(base, 'race.backup'), 'utf8'), 'concurrent');
  } finally {
    closeWindowsPrivateStateBackend();
    rmSync(base, { recursive: true });
  }
});

test('probeUpgradeHealth falls back to /v1/connection-routes when /v1/workspace is warming up or slow', async () => {
  const hostId = randomUUID();
  const plan = {
    oldRoute: { hostId, state: '/tmp/unused' },
    newConfiguration: { environment: { HOST_AGENT_PORT: '8794' } },
  };
  const calls = [];
  const res = await probeUpgradeHealth(plan, {
    readToken: () => 'test-token',
    deadlineMs: 3000,
    pollIntervalMs: 10,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/v1/workspace')) {
        return { ok: false, status: 503, json: async () => ({ error: 'warming up' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: 1,
          target: { hostId, runtimeId: 'desktop-runtime' },
          httpsEndpoints: [],
        }),
      };
    },
  });
  assert.deepEqual(res, { hostId, connectionMode: 'desktop-runtime' });
  assert.equal(calls.length, 2);
  assert.match(calls[1], /\/v1\/connection-routes\?hostId=/);

  // Mismatched identity on fallback route must still fail with HOST_UPGRADE_HEALTH_IDENTITY.
  await assert.rejects(
    probeUpgradeHealth(plan, {
      readToken: () => 'test-token',
      deadlineMs: 60,
      pollIntervalMs: 10,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/workspace')) throw new Error('AbortError');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: 1,
            target: { hostId: randomUUID(), runtimeId: 'desktop-runtime' },
          }),
        };
      },
    }),
    /HOST_UPGRADE_HEALTH_IDENTITY/,
  );
});

test('reconcileRegularUpgrade finalizes interrupted post-start health timeouts and refuses unsafe mid-switch states', async () => {
  const base = resolve('.local/upgrade-reconcile-fixture-' + randomUUID());
  const opsDir = join(base, 'upgrades');
  const lockPath = join(opsDir, 'active.json');
  const pointerPath = join(base, 'current.json');
  const configPath = join(base, 'windows-host.json');
  const opId = randomUUID();
  const hostId = randomUUID();
  const opDir = join(opsDir, opId);
  const newRoute = {
    format: 'windows-host-regular-installation-v1',
    hostId,
    operationId: opId,
    runtimeSha256: '2'.repeat(64),
    sourceCommit: 'a'.repeat(40),
    program: join(base, 'programs', '2'.repeat(64)),
    state: join(base, 'state'),
    configuration: configPath,
  };
  const newConfiguration = {
    environment: {
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      HOST_AGENT_STATE_DIR: join(base, 'state'),
      HOST_AGENT_PORT: '8794',
    },
  };
  const plan = {
    operationId: opId,
    oldRoute: { hostId, configuration: configPath, state: join(base, 'state') },
    newRoute,
    newConfiguration,
  };
  const readPlain = (p) => readFileSync(p);

  try {
    makePrivateDirectorySync(opDir);
    // 1. No active lock -> idle
    const idle = await reconcileRegularUpgrade({
      lockPath,
      operationsDir: opsDir,
      pointerPath,
      readPrivateFile: readPlain,
    });
    assert.deepEqual(idle, { active: false, status: 'idle' });

    const oldPointerBytes = JSON.stringify({ hostId, runtimeSha256: '1'.repeat(64) }) + '\n';
    const oldConfigBytes = JSON.stringify({ environment: { HOST_AGENT_PORT: '8794' } }) + '\n';
    writePrivateFileSync(pointerPath, oldPointerBytes);
    writePrivateFileSync(configPath, oldConfigBytes);
    writePrivateFileSync(
      lockPath,
      JSON.stringify({
        operationId: opId,
        planSha256: '0'.repeat(64),
        pointerSha256: digest(oldPointerBytes),
        configuration: configPath,
        configurationSha256: digest(oldConfigBytes),
        pid: 999999,
      }) + '\n',
    );

    // 2. Live lock holder without interrupted.json -> refuse HOST_UPGRADE_LOCK_BUSY
    await assert.rejects(
      reconcileRegularUpgrade({
        lockPath,
        operationsDir: opsDir,
        pointerPath,
        readPrivateFile: readPlain,
        processAlive: () => true,
      }),
      /HOST_UPGRADE_LOCK_BUSY/,
    );

    // 3. Dead lock holder before stop-intent with unchanged pointer/config -> abandon preparation
    let abandoned = false;
    const abandonedRes = await reconcileRegularUpgrade({
      lockPath,
      operationsDir: opsDir,
      pointerPath,
      readPrivateFile: readPlain,
      processAlive: () => false,
      abandonPreparation: () => {
        abandoned = true;
        return { active: false, status: 'abandoned-preparation' };
      },
    });
    assert.equal(abandoned, true);
    assert.equal(abandonedRes.status, 'abandoned-preparation');

    // 4. Interrupted after stop-intent before started -> refuse HOST_UPGRADE_RECONCILE_REQUIRED
    writePrivateFileSync(join(opDir, 'prepared.json'), '{}\n');
    writePrivateFileSync(join(opDir, 'stop-intent.json'), '{}\n');
    writePrivateFileSync(
      join(opDir, 'interrupted.json'),
      JSON.stringify({ code: 'HOST_UPGRADE_HEALTH_TIMEOUT' }) + '\n',
    );
    await assert.rejects(
      reconcileRegularUpgrade({
        lockPath,
        operationsDir: opsDir,
        pointerPath,
        readPrivateFile: readPlain,
        loadOperation: () => ({ directory: opDir, plan }),
        processAlive: () => true, // ignored once interrupted.json exists
      }),
      /HOST_UPGRADE_RECONCILE_REQUIRED/,
    );

    // 5. Interrupted after started (exact LAPTOP-F0OKUIVU scenario) -> verify and release lock cleanly
    for (const phase of [
      'stopped',
      'task-replaced',
      'configuration-replaced',
      'pointer-replaced',
      'run-intent',
      'started',
    ]) {
      writePrivateFileSync(join(opDir, phase + '.json'), '{}\n');
    }
    writePrivateFileSync(pointerPath, JSON.stringify(newRoute) + '\n');
    writePrivateFileSync(configPath, JSON.stringify(newConfiguration) + '\n');
    const writtenReceipts = [];
    const taskActions = [];
    let released = false;
    const reconciled = await reconcileRegularUpgrade({
      lockPath,
      operationsDir: opsDir,
      pointerPath,
      readPrivateFile: readPlain,
      loadOperation: () => ({ directory: opDir, plan }),
      verifyRuntime: (prog, sha) => {
        assert.equal(prog, newRoute.program);
        assert.equal(sha, newRoute.runtimeSha256);
      },
      runTask: (action) => {
        taskActions.push(action);
        if (action === 'status') return { route: 'new', enabled: true, running: true };
        if (action === 'verify-runtime') return { status: 'verified', listenerPid: 51492 };
        throw new Error('UNEXPECTED_TASK_ACTION:' + action);
      },
      checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
      writeReceipt: (_dir, phase, extra) => {
        writtenReceipts.push({ phase, extra });
      },
      releaseLock: () => {
        released = true;
        return {
          operationId: opId,
          directory: opDir,
          hostId,
          runtimeSha256: newRoute.runtimeSha256,
        };
      },
    });
    assert.deepEqual(taskActions, ['status', 'verify-runtime']);
    assert.deepEqual(
      writtenReceipts.map((r) => r.phase),
      ['runtime-verified', 'healthy'],
    );
    assert.equal(writtenReceipts[0].extra.reconciled, true);
    assert.equal(writtenReceipts[1].extra.reconciled, true);
    assert.equal(released, true);
    assert.equal(reconciled.status, 'reconciled-healthy');
    assert.equal(reconciled.hostId, hostId);

    // 6. Worker startup refresh updating CODEX_EXECUTABLE / CODEX_DESKTOP_VERSION (pretty-printed) is accepted,
    // while any change to HOST_AGENT_PORT, HOST_AGENT_STATE_DIR, or unexpected env keys is strictly rejected.
    const refreshedConfigBytes = Buffer.from(
      JSON.stringify(
        {
          environment: {
            ...newConfiguration.environment,
            CODEX_EXECUTABLE: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.9\\app\\Codex.exe',
            CODEX_DESKTOP_VERSION: '26.9.0',
          },
        },
        null,
        2,
      ) + '\n',
    );
    assert.equal(configurationMatchesUpgradedPlan(refreshedConfigBytes, newConfiguration), true);
    const alteredPortBytes = Buffer.from(
      JSON.stringify({
        environment: { ...newConfiguration.environment, HOST_AGENT_PORT: '9999' },
      }) + '\n',
    );
    assert.equal(configurationMatchesUpgradedPlan(alteredPortBytes, newConfiguration), false);
    const unexpectedKeyBytes = Buffer.from(
      JSON.stringify({
        environment: { ...newConfiguration.environment, EXTRA_UNEXPECTED: '1' },
      }) + '\n',
    );
    assert.equal(configurationMatchesUpgradedPlan(unexpectedKeyBytes, newConfiguration), false);
  } finally {
    closeWindowsPrivateStateBackend();
    rmSync(base, { recursive: true, force: true });
  }
});

test('only the exact installed launcher gets the signed inventory check, never state or replacement binaries', async () => {
  const { verifyUpgradeLaunchers } = await import('./windows-host-regular-upgrade.mjs');
  const file = 'bin/agent-hub-win-launcher.exe';
  const route = (key) => ({
    program: resolve('programs', key.repeat(64)),
    runtimeSha256: key.repeat(64),
  });
  const action = (route) => ({
    launcher: join(route.program, file),
    launcherSha256: digest(route.runtimeSha256),
  });
  const oldRoute = route('a'),
    newRoute = route('b');
  const plan = { oldRoute, newRoute, oldAction: action(oldRoute), newAction: action(newRoute) };
  const privateChecks = [],
    signatures = [];
  const deps = {
    verify: (path, id) => {
      assert.equal(path, resolve('programs', id));
      return { files: { [file]: { sha256: digest(id) } } };
    },
    privateDigest: (path) => {
      privateChecks.push(path);
      if (path !== plan.newAction.launcher) throw new Error('NOT_PRIVATE');
    },
    validate: (id, sha, installed) => {
      signatures.push([id, installed]);
      return sha;
    },
  };
  verifyUpgradeLaunchers(plan, deps);
  assert.deepEqual(privateChecks, [plan.newAction.launcher]);
  assert.deepEqual(signatures, [
    [oldRoute.runtimeSha256, true],
    [newRoute.runtimeSha256, false],
  ]);
  for (const key of ['oldAction', 'newAction']) {
    assert.throws(
      () =>
        verifyUpgradeLaunchers(
          { ...plan, [key]: { ...plan[key], launcherSha256: '0'.repeat(64) } },
          deps,
        ),
      /LAUNCHER_CHANGED/,
    );
    assert.throws(
      () =>
        verifyUpgradeLaunchers(
          {
            ...plan,
            [key]: {
              ...plan[key],
              launcher: resolve('another', 'bin', 'agent-hub-win-launcher.exe'),
            },
          },
          deps,
        ),
      /NOT_PRIVATE|PATH_CHANGED/,
    );
  }
  assert.throws(
    () => verifyUpgradeLaunchers(plan, { ...deps, validate: () => '' }),
    /LAUNCHER_CHANGED/,
  );
  assert.throws(
    () =>
      verifyUpgradeLaunchers(plan, {
        ...deps,
        privateDigest: () => {
          throw new Error('BAD_ACL');
        },
      }),
    /BAD_ACL/,
  );
  assert.throws(
    () => verifyUpgradeLaunchers({ ...plan, newAction: plan.oldAction }, deps),
    /NOT_PRIVATE/,
  );
});

test('slow upgrades use independent cooperative checkpoints before mutation, never a switch timer', async () => {
  const { upgradeCheckpoint, upgradeScriptTimeout } =
    await import('./windows-host-regular-upgrade.mjs');
  let now = 0;
  for (const phase of ['prepare', 'apply', 'reconcile']) {
    const check = upgradeCheckpoint(phase, () => now);
    now += 10 * 60_000;
    assert.doesNotThrow(check);
    now += 10 * 60_000;
    assert.throws(check, new RegExp('HOST_UPGRADE_' + phase.toUpperCase() + '_TIMEOUT'));
  }
  for (const action of ['stop', 'apply', 'restore', 'start', 'start-old']) {
    assert.equal(
      upgradeScriptTimeout('scripts/windows-host-regular-upgrade-task.ps1', ['-Action', action]),
      0,
    );
  }
  assert.equal(
    upgradeScriptTimeout('packages/codex-adapter/windows/response-config-replace.ps1', []),
    0,
  );
  for (const action of ['snapshot', 'status', 'verify-runtime']) {
    assert(
      upgradeScriptTimeout('scripts/windows-host-regular-upgrade-task.ps1', ['-Action', action]) >
        60_000,
    );
  }
});
