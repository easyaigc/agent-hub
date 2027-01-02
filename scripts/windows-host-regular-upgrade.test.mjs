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
  buildInterruptedReceipt,
  configurationMatchesUpgradedPlan,
  probeUpgradeHealth,
  publishUpgradeRuntime,
  reconcileRegularUpgrade,
  replaceUpgradeFile,
  rollbackRegularUpgrade,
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
  for (const action of ['stop', 'apply', 'restore', 'start', 'start-old', 'enable-old']) {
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

test('buildInterruptedReceipt preserves exitCode, stage, real code and stderr tail instead of truncating command prefix', () => {
  const longCmdPrefix =
    'Command failed: C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe ' +
    '-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File ' +
    'C:\\Users\\example\\.config\\agent-hub\\windows-host-v1\\programs\\' +
    'a'.repeat(64) +
    '\\scripts\\windows-host-task.ps1 -Action stop\n';
  const taskStderr =
    'WINDOWS_HOST_TASK_REJECTED HOST_PROCESS_QUERY_FAILED elapsedMs=5211 processQueries=1 ownerChecks=0\r\n';
  const err = Object.assign(new Error(longCmdPrefix + taskStderr), {
    status: 1,
    stderr: taskStderr,
  });
  const receipt = buildInterruptedReceipt(err, 'stop');
  assert.equal(receipt.stage, 'stop');
  assert.equal(receipt.code, 'HOST_PROCESS_QUERY_FAILED');
  assert.equal(receipt.exitCode, 1);
  assert.match(receipt.stderrTail, /WINDOWS_HOST_TASK_REJECTED HOST_PROCESS_QUERY_FAILED/);
  assert.ok(!receipt.stderrTail.includes('Command failed:'));

  // Structured JSON stderr from windows-host-regular-upgrade-task.ps1
  const jsonStderr =
    '{"status":"rejected","code":"UPGRADE_TASK_NOT_STOPPED","errorType":"System.Exception","hresult":"0x80131501"}\n';
  const taskErr = Object.assign(new Error(longCmdPrefix + jsonStderr), {
    status: 1,
    stderr: Buffer.from(jsonStderr, 'utf8'),
  });
  const taskReceipt = buildInterruptedReceipt(taskErr, 'task-apply');
  assert.equal(taskReceipt.stage, 'task-apply');
  assert.equal(taskReceipt.code, 'UPGRADE_TASK_NOT_STOPPED');
  assert.equal(taskReceipt.exitCode, 1);
  assert.match(taskReceipt.stderrTail, /UPGRADE_TASK_NOT_STOPPED/);

  // Long stderr retains the trailing 512 chars where the root error sits.
  const longStderr = 'noise '.repeat(200) + 'WINDOWS_HOST_TASK_REJECTED HOST_COMMAND_TIMEOUT';
  const longReceipt = buildInterruptedReceipt(
    Object.assign(new Error(longCmdPrefix), { status: 1, stderr: longStderr }),
    'stop',
  );
  assert.equal(longReceipt.code, 'HOST_COMMAND_TIMEOUT');
  assert.equal(longReceipt.stderrTail.length, 512);
  assert.ok(longReceipt.stderrTail.endsWith('HOST_COMMAND_TIMEOUT'));

  // UNAVAILABLE fallback uses WINDOWS_HOST_TASK_REJECTED rather than UNAVAILABLE.
  const unavailReceipt = buildInterruptedReceipt(
    Object.assign(new Error(longCmdPrefix), {
      status: 1,
      stderr: 'WINDOWS_HOST_TASK_REJECTED UNAVAILABLE elapsedMs=40 processQueries=0 ownerChecks=0',
    }),
    'stop',
  );
  assert.equal(unavailReceipt.code, 'WINDOWS_HOST_TASK_REJECTED');

  // Plain JS error without stderr/exitCode keeps stage and code cleanly.
  const healthReceipt = buildInterruptedReceipt(new Error('HOST_UPGRADE_HEALTH_TIMEOUT'), 'health');
  assert.deepEqual(healthReceipt, { stage: 'health', code: 'HOST_UPGRADE_HEALTH_TIMEOUT' });

  // Non-empty unstructured stderr still extracts code from message and redacts bearer/grant tokens.
  const redactedReceipt = buildInterruptedReceipt(
    Object.assign(new Error(longCmdPrefix + 'HOST_UPGRADE_TASK_CHANGED'), {
      status: 1,
      stderr: 'unexpected failure Authorization: Bearer secret123 token=aht_abc-123',
    }),
    'task-apply',
  );
  assert.equal(redactedReceipt.code, 'HOST_UPGRADE_TASK_CHANGED');
  assert.ok(!redactedReceipt.stderrTail.includes('secret123'));
  assert.ok(!redactedReceipt.stderrTail.includes('aht_abc-123'));
  assert.match(redactedReceipt.stderrTail, /\[REDACTED\]/);
});

test('reconcileRegularUpgrade safely recovers stop-intent -> interrupted when old Host is intact and rejects unsafe states', async () => {
  const base = resolve('.local/upgrade-stop-reconcile-' + randomUUID());
  const opsDir = join(base, 'upgrades');
  const lockPath = join(opsDir, 'active.json');
  const pointerPath = join(base, 'current.json');
  const configPath = join(base, 'windows-host.json');
  const opId = randomUUID();
  const hostId = randomUUID();
  const opDir = join(opsDir, opId);
  const oldRoute = {
    format: 'windows-host-regular-installation-v1',
    hostId,
    runtimeSha256: '1'.repeat(64),
    program: join(base, 'programs', '1'.repeat(64)),
    state: join(base, 'state'),
    configuration: configPath,
  };
  const newRoute = {
    ...oldRoute,
    operationId: opId,
    runtimeSha256: '2'.repeat(64),
    program: join(base, 'programs', '2'.repeat(64)),
  };
  const oldConfiguration = {
    environment: {
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      HOST_AGENT_STATE_DIR: join(base, 'state'),
      HOST_AGENT_PORT: '8794',
    },
  };
  const oldPointerBytes = JSON.stringify(oldRoute) + '\n';
  const oldConfigBytes = JSON.stringify(oldConfiguration) + '\n';
  const plan = {
    operationId: opId,
    expectedCurrentSha256: digest(oldPointerBytes),
    expectedConfigurationSha256: digest(oldConfigBytes),
    oldRoute,
    newRoute,
    oldConfiguration,
    newConfiguration: oldConfiguration,
  };
  const readPlain = (p) => readFileSync(p);

  try {
    makePrivateDirectorySync(opDir);
    writePrivateFileSync(pointerPath, oldPointerBytes);
    writePrivateFileSync(configPath, oldConfigBytes);
    writePrivateFileSync(join(opDir, 'original-pointer.json'), oldPointerBytes);
    writePrivateFileSync(join(opDir, 'original-configuration.json'), oldConfigBytes);
    writePrivateFileSync(join(opDir, 'snapshot.json'), JSON.stringify({ enabled: true }) + '\n');
    writePrivateFileSync(join(opDir, 'prepared.json'), '{}\n');
    writePrivateFileSync(join(opDir, 'stop-intent.json'), '{}\n');
    writePrivateFileSync(
      join(opDir, 'interrupted.json'),
      JSON.stringify({ stage: 'stop', code: 'HOST_PROCESS_QUERY_FAILED', exitCode: 1 }) + '\n',
    );
    writePrivateFileSync(
      lockPath,
      JSON.stringify({
        operationId: opId,
        planSha256: '0'.repeat(64),
        pointerSha256: plan.expectedCurrentSha256,
        configuration: configPath,
        configurationSha256: plan.expectedConfigurationSha256,
        pid: 999999,
      }) + '\n',
    );

    // 1. Exact ThinkPad scenario: old Task disabled after stop failure, single live old instance + healthy -> re-enable & release
    const taskCalls = [];
    const written = [];
    let released = false;
    const recovered = await reconcileRegularUpgrade({
      lockPath,
      operationsDir: opsDir,
      pointerPath,
      readPrivateFile: readPlain,
      loadOperation: () => ({ directory: opDir, plan }),
      verifyRuntime: (prog, sha) => {
        assert.equal(prog, oldRoute.program);
        assert.equal(sha, oldRoute.runtimeSha256);
      },
      runTask: (action) => {
        taskCalls.push(action);
        if (action === 'status')
          return { route: 'old', enabled: false, running: true, instances: 1 };
        if (action === 'enable-old')
          return { route: 'old', enabled: true, running: true, instances: 1 };
        throw new Error('UNEXPECTED_ACTION:' + action);
      },
      checkHealth: async (p) => {
        assert.equal(p.newConfiguration.environment.HOST_AGENT_PORT, '8794');
        return { hostId, connectionMode: 'desktop-runtime' };
      },
      writeReceipt: (_dir, phase, extra) => written.push({ phase, extra }),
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
    assert.deepEqual(taskCalls, ['status', 'enable-old']);
    assert.equal(released, true);
    assert.equal(recovered.status, 'reconciled-aborted-stop');
    assert.equal(recovered.runtimeSha256, oldRoute.runtimeSha256);
    assert.equal(recovered.taskReenabled, true);
    assert.equal(written[0].phase, 'reconciled-aborted-stop');
    assert.equal(written[0].extra.taskReenabled, true);

    // 2. Already enabled by fixed windows-host-task.ps1 -> still calls enable-old to confirm old lineage & readback, taskReenabled=false
    const calls2 = [];
    const recoveredAlreadyEnabled = await reconcileRegularUpgrade({
      lockPath,
      operationsDir: opsDir,
      pointerPath,
      readPrivateFile: readPlain,
      loadOperation: () => ({ directory: opDir, plan }),
      verifyRuntime: () => {},
      runTask: (action) => {
        calls2.push(action);
        return { route: 'old', enabled: true, running: true, instances: 1 };
      },
      checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
      writeReceipt: () => {},
      releaseLock: () => ({ operationId: opId, directory: opDir, hostId }),
    });
    assert.deepEqual(calls2, ['status', 'enable-old']);
    assert.equal(recoveredAlreadyEnabled.status, 'reconciled-aborted-stop');
    assert.equal(recoveredAlreadyEnabled.taskReenabled, false);

    // 3. Refuse when unhealthy, not running, duplicate instances, enable-old unconfirmed, or wrong route
    for (const [label, overrides] of [
      [
        'unhealthy-old-host',
        {
          runTask: () => ({ route: 'old', enabled: false, running: true, instances: 1 }),
          checkHealth: async () => {
            throw new Error('HOST_UPGRADE_HEALTH_TIMEOUT');
          },
        },
      ],
      [
        'task-not-running',
        {
          runTask: () => ({ route: 'old', enabled: false, running: false, instances: 0 }),
          checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
        },
      ],
      [
        'duplicate-instances',
        {
          runTask: () => ({ route: 'old', enabled: false, running: true, instances: 2 }),
          checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
        },
      ],
      [
        'enable-old-stopped-after-write',
        {
          runTask: (a) =>
            a === 'status'
              ? { route: 'old', enabled: false, running: true, instances: 1 }
              : { route: 'old', enabled: true, running: false, instances: 0 },
          checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
        },
      ],
      [
        'wrong-route',
        {
          runTask: () => ({ route: 'new', enabled: false, running: true, instances: 1 }),
          checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
        },
      ],
      [
        'concurrent-pointer-drift-during-health',
        {
          runTask: (a) => {
            if (a === 'enable-old') assert.fail('must not call enable-old after pointer drift');
            return { route: 'old', enabled: true, running: true, instances: 1 };
          },
          checkHealth: async () => {
            writePrivateFileSync(pointerPath, JSON.stringify(newRoute) + '\n');
            return { hostId, connectionMode: 'desktop-runtime' };
          },
        },
      ],
    ]) {
      writePrivateFileSync(pointerPath, oldPointerBytes);
      await assert.rejects(
        reconcileRegularUpgrade({
          lockPath,
          operationsDir: opsDir,
          pointerPath,
          readPrivateFile: readPlain,
          loadOperation: () => ({ directory: opDir, plan }),
          verifyRuntime: () => {},
          writeReceipt: () => assert.fail(label + ' must not write receipt'),
          releaseLock: () => assert.fail(label + ' must not release lock'),
          ...overrides,
        }),
        /HOST_UPGRADE_RECONCILE_REQUIRED/,
      );
    }
    writePrivateFileSync(pointerPath, oldPointerBytes);

    // 4. Strict config digest: unswitched oldConfiguration rejects even CODEX_EXECUTABLE mutation
    writePrivateFileSync(
      configPath,
      JSON.stringify({
        environment: { ...oldConfiguration.environment, CODEX_EXECUTABLE: 'C:\\evil\\Codex.exe' },
      }) + '\n',
    );
    await assert.rejects(
      reconcileRegularUpgrade({
        lockPath,
        operationsDir: opsDir,
        pointerPath,
        readPrivateFile: readPlain,
        loadOperation: () => ({ directory: opDir, plan }),
        verifyRuntime: () => {},
        runTask: () => ({ route: 'old', enabled: true, running: true, instances: 1 }),
        checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
      }),
      /HOST_UPGRADE_RECONCILE_REQUIRED/,
    );
    writePrivateFileSync(configPath, oldConfigBytes);

    // 5. Refuse if original snapshot had enabled=false (never re-enable originally disabled task)
    writePrivateFileSync(join(opDir, 'snapshot.json'), JSON.stringify({ enabled: false }) + '\n');
    await assert.rejects(
      reconcileRegularUpgrade({
        lockPath,
        operationsDir: opsDir,
        pointerPath,
        readPrivateFile: readPlain,
        loadOperation: () => ({ directory: opDir, plan }),
        verifyRuntime: () => {},
        runTask: () => ({ route: 'old', enabled: false, running: true, instances: 1 }),
        checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
        writeReceipt: () => assert.fail('must not write receipt'),
        releaseLock: () => assert.fail('must not release lock'),
      }),
      /HOST_UPGRADE_RECONCILE_REQUIRED/,
    );
    writePrivateFileSync(join(opDir, 'snapshot.json'), JSON.stringify({ enabled: true }) + '\n');

    // 6. rollbackRegularUpgrade: backup digest check, live rollback-intent lock guard,
    // concurrent pointer drift & lock loss guards, in-place resume, and dead-instance start-old resume
    writePrivateFileSync(join(opDir, 'original-pointer.json'), '{"corrupted":true}\n');
    await assert.rejects(
      rollbackRegularUpgrade(opDir, {
        loadOperation: () => ({ directory: opDir, plan }),
        lockPath,
        pointerPath,
        readPrivateFile: readPlain,
        runTask: () => ({ route: 'old', enabled: false, running: true, instances: 1 }),
        retireResponses: async () => {},
        writeReceipt: () => assert.fail('must not write rollback-intent on corrupted backup'),
      }),
      /HOST_UPGRADE_ROLLBACK_POINTER_BACKUP_CHANGED/,
    );
    writePrivateFileSync(join(opDir, 'original-pointer.json'), oldPointerBytes);
    // Live concurrent rollback-intent holder -> refuse HOST_UPGRADE_LOCK_BUSY
    writePrivateFileSync(
      join(opDir, 'rollback-intent.json'),
      JSON.stringify({ pid: 777777 }) + '\n',
    );
    await assert.rejects(
      rollbackRegularUpgrade(opDir, {
        loadOperation: () => ({ directory: opDir, plan }),
        lockPath,
        pointerPath,
        readPrivateFile: readPlain,
        processAlive: () => true,
      }),
      /HOST_UPGRADE_LOCK_BUSY/,
    );
    // Concurrent pointer drift during rollback health check -> must not enable-old or release lock
    await assert.rejects(
      rollbackRegularUpgrade(opDir, {
        loadOperation: () => ({ directory: opDir, plan }),
        lockPath,
        pointerPath,
        readPrivateFile: readPlain,
        processAlive: () => false,
        runTask: (a) => {
          if (a === 'enable-old') assert.fail('must not call enable-old after pointer drift');
          return { route: 'old', enabled: false, running: true, instances: 1 };
        },
        retireResponses: async () => {},
        checkHealth: async () => {
          writePrivateFileSync(pointerPath, JSON.stringify(newRoute) + '\n');
          return { hostId, connectionMode: 'desktop-runtime' };
        },
        releaseLock: () => assert.fail('must not release lock after drift'),
      }),
      /HOST_UPGRADE_ROLLBACK_CONFLICT/,
    );
    writePrivateFileSync(pointerPath, oldPointerBytes);
    // Concurrent completion (lock removed during health failure) -> must not call stopHost
    await assert.rejects(
      rollbackRegularUpgrade(opDir, {
        loadOperation: () => ({ directory: opDir, plan }),
        lockPath,
        pointerPath,
        readPrivateFile: readPlain,
        processAlive: () => false,
        runTask: () => ({ route: 'old', enabled: false, running: true, instances: 1 }),
        retireResponses: async () => {},
        checkHealth: async () => {
          rmSync(lockPath);
          throw new Error('HOST_UPGRADE_HEALTH_TIMEOUT');
        },
        stopHost: () => assert.fail('must not stopHost after lock disappeared'),
      }),
      /HOST_UPGRADE_LOCK_CHANGED/,
    );
    writePrivateFileSync(
      lockPath,
      JSON.stringify({
        operationId: opId,
        planSha256: '0'.repeat(64),
        pointerSha256: plan.expectedCurrentSha256,
        configuration: configPath,
        configurationSha256: plan.expectedConfigurationSha256,
        pid: 999999,
      }) + '\n',
    );
    // Dead rollback-intent when old Host is still healthy -> in-place enable-old recovery
    const rbReceipts = [];
    const rbRes = await rollbackRegularUpgrade(opDir, {
      loadOperation: () => ({ directory: opDir, plan }),
      lockPath,
      pointerPath,
      readPrivateFile: readPlain,
      processAlive: () => false,
      runTask: (a) =>
        a === 'status'
          ? { route: 'old', enabled: false, running: true, instances: 1 }
          : { route: 'old', enabled: true, running: true, instances: 1 },
      retireResponses: async () => {},
      checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
      stopHost: () => assert.fail('pre-stop rollback must not recursively invoke stopHost'),
      writeReceipt: (_d, phase, extra) => rbReceipts.push({ phase, extra }),
      releaseLock: () => ({ operationId: opId, directory: opDir, hostId }),
    });
    assert.equal(rbRes.status, 'rolled-back');
    assert.equal(rbRes.runtimeSha256, oldRoute.runtimeSha256);
    assert.equal(rbReceipts.length, 1);
    assert.equal(rbReceipts[0].phase, 'rolled-back');
    assert.equal(rbReceipts[0].extra.preservedRunningOldHost, true);
    // Dead rollback-intent when disabled old Host subsequently exited (instances=0) -> controlled start-old recovery
    const startOldCalls = [];
    const rbDeadRes = await rollbackRegularUpgrade(opDir, {
      loadOperation: () => ({ directory: opDir, plan }),
      lockPath,
      pointerPath,
      readPrivateFile: readPlain,
      processAlive: () => false,
      runTask: (a) => {
        startOldCalls.push(a);
        return { route: 'old', enabled: false, running: false, instances: 0 };
      },
      retireResponses: async () => {},
      stopHost: () => startOldCalls.push('stopHost'),
      checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
      writeReceipt: () => {},
      releaseLock: () => ({ operationId: opId, directory: opDir, hostId }),
    });
    assert.equal(rbDeadRes.status, 'rolled-back');
    assert.deepEqual(startOldCalls, ['status', 'stopHost', 'start-old']);

    // 7. Refuse reconcile if stopped.json exists (mid-switch)
    rmSync(join(opDir, 'rollback-intent.json'));
    writePrivateFileSync(join(opDir, 'stopped.json'), '{}\n');
    await assert.rejects(
      reconcileRegularUpgrade({
        lockPath,
        operationsDir: opsDir,
        pointerPath,
        readPrivateFile: readPlain,
        loadOperation: () => ({ directory: opDir, plan }),
        verifyRuntime: () => {},
        runTask: () => ({ route: 'old', enabled: true, running: true, instances: 1 }),
        checkHealth: async () => ({ hostId, connectionMode: 'desktop-runtime' }),
      }),
      /HOST_UPGRADE_RECONCILE_REQUIRED/,
    );
  } finally {
    closeWindowsPrivateStateBackend();
    rmSync(base, { recursive: true, force: true });
  }
});
