import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { regularHostScriptArgs } from './windows-host-regular-recovery.mjs';
import { sharedDesktopEnvironment } from './desktop-shared-environment.mjs';
import {
  bootstrapProtectedDirs,
  syncFailure,
  extractSyncErrorCode,
  macSync,
  publishProtectedWindowsProgram,
  synchronizeAntigravity,
  windowsSync,
} from './desktop-manager-sync.mjs';
import {
  buildMacOsHostPlist,
  DEFAULT_MACOS_HOST_LABEL,
  inspectHostInstallation,
} from '../packages/service-runtime/dist/index.js';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'manager-sync-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const program = join(home, 'Managed Program');
  const stateDir = join(home, 'host');
  const binding = join(home, '.config/agent-hub/antigravity-machine-v2.json');
  const file = join(home, '.gemini/config/sidecars/agent-hub-machine-v2/sidecar.json');
  const hooks = join(home, '.gemini/config/hooks.json');
  const old = join(home, 'old/dist');
  const dist = join(program, 'apps/host-agent/dist');
  const node = process.execPath;
  const hostId = randomUUID();
  const put = (p, value) => {
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  };
  const get = (p) => JSON.parse(readFileSync(p, 'utf8'));
  put(binding, { mode: 'machine-v2', directory: join(home, 'spool') });
  put(join(stateDir, 'runtime.json'), { hostId, receipts: [{ state: 'pending' }] });
  for (const dir of [old, dist]) {
    put(join(dir, 'runtime-entry.js'), '');
    put(join(dir, 'antigravity/sidecar-entry.js'), '');
    put(join(dir, 'antigravity/hook-entry.js'), '');
  }
  put(file, {
    command: node,
    args: [join(old, 'antigravity/sidecar-entry.js'), binding],
    display_name: 'custom',
    restart_policy: 'always',
  });
  const command =
    '"' + node + '" "' + join(old, 'antigravity/hook-entry.js') + '" "' + binding + '"';
  put(hooks, {
    user: { enabled: true },
    'agent-hub-antigravity': { enabled: true, Stop: [{ command, timeout: 12 }] },
  });
  return { home, stateDir, hostId, binding, file, hooks, program, dist, node, old, put, get };
}

test('Manager migrates the registered Sidecar and matching Hook, keeps other hooks and detaches on service removal', (t) => {
  const f = fixture(t);
  const before = readFileSync(f.binding);
  synchronizeAntigravity(f);
  const expected = join(f.dist, 'antigravity/sidecar-entry.js');
  assert.deepEqual(f.get(f.file).args, [expected, f.binding]);
  assert.equal(f.get(f.file).display_name, 'custom');
  const stop = f.get(f.hooks)['agent-hub-antigravity'].Stop[0];
  assert.ok(stop.command.includes(join(f.dist, 'antigravity/hook-entry.js')));
  assert.equal(stop.timeout, 12);
  synchronizeAntigravity(f);
  synchronizeAntigravity({ ...f, uninstall: true });
  assert.ok(!existsSync(f.file));
  assert.deepEqual(f.get(f.hooks), { user: { enabled: true } });
  synchronizeAntigravity(f);
  assert.equal(f.get(f.file).display_name, 'custom');
  assert.deepEqual(readFileSync(f.binding), before);
});

test('Manager refuses a registration belonging to another binding before changing any hook', (t) => {
  const f = fixture(t);
  const different = f.get(f.file);
  different.args[1] = join(f.home, 'other.json');
  f.put(f.file, different);
  const hooks = readFileSync(f.hooks);
  assert.throws(() => synchronizeAntigravity(f), /BRIDGE_CONFIG_CONFLICT/);
  assert.deepEqual(f.get(f.file), different);
  assert.deepEqual(readFileSync(f.hooks), hooks);
});

test('Upgrade holds only orphaned requests of a pre-management Sidecar and never overwrites claims or results', (t) => {
  const f = fixture(t);
  f.put(f.get(f.file).args[0], 'async function dispatch() {} // heartbeat.json');
  const spool = f.get(f.binding).directory;
  const dirs = [];
  for (const type of ['thread-creations', 'chat-actions']) {
    for (const state of ['pending', 'claim', 'result.json', 'other-host']) {
      const id = randomUUID();
      const dir = join(spool, type, id);
      const request = {
        clientOperationId: id,
        hostId: state === 'other-host' ? randomUUID() : f.hostId,
      };
      f.put(join(dir, 'request.json'), request);
      if (state === 'claim' || state === 'result.json') f.put(join(dir, state), {});
      dirs.push({ dir, request, state });
    }
  }
  synchronizeAntigravity(f);
  for (const { dir, request, state } of dirs) {
    assert.deepEqual(f.get(join(dir, 'request.json')), request);
    assert.equal(existsSync(join(dir, 'migration-hold')), state === 'pending');
  }
});

for (const scenario of [
  'running',
  'delayed-bootout',
  'stopped',
  'failed-health',
  'failed-bootstrap',
]) {
  test(
    'macOS managed Host adoption preserves identity, launch preference and original registration on failure: ' +
      scenario,
    { skip: process.platform !== 'darwin' },
    async (t) => {
      const f = fixture(t);
      const { home, stateDir, old, program, dist, hostId } = f;
      const loginAgentsDir = join(home, 'Library/LaunchAgents');
      const login = join(loginAgentsDir, DEFAULT_MACOS_HOST_LABEL + '.plist');
      const privateFile = join(stateDir, 'host-agent.plist');
      const original = buildMacOsHostPlist({
        serviceLabel: DEFAULT_MACOS_HOST_LABEL,
        nodePath: f.node,
        entryPath: join(old, 'runtime-entry.js'),
        workingDirectory: old,
        stateDir,
        hostName: 'Existing Host',
        httpPort: 18790,
        antigravityBindingFile: f.binding,
        homeDir: home,
      });
      f.put(privateFile, original);
      let loaded = scenario !== 'stopped';
      let removing = false;
      if (loaded) f.put(login, original);
      const calls = [];
      const launchctl = {
        plutilJson: (path) =>
          JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path])),
        run: ([action]) => {
          if (action === 'print') {
            if (removing) {
              removing = false;
              loaded = false;
              return 'state = terminating\npid = 333\n';
            }
            if (!loaded) throw new Error('not loaded');
            return 'state = running\npid = 333\n';
          }
          calls.push(action);
          if (action === 'bootout') {
            removing = scenario === 'delayed-bootout';
            loaded = removing;
          }
          if (action === 'bootstrap') {
            if (
              scenario === 'failed-bootstrap' &&
              calls.filter((a) => a === 'bootstrap').length === 1
            )
              throw new Error('failed-bootstrap');
            loaded = true;
          }
          return '';
        },
      };
      const inspect = () =>
        inspectHostInstallation({ homeDir: home, stateDir, loginAgentsDir, launchctl });
      const deps = {
        home,
        launchctl,
        confirm: async (dir, p, id) => {
          assert.deepEqual([dir, p, id], [stateDir, program, hostId]);
          if (scenario === 'failed-health') throw new Error('failed-health');
        },
        matches: async (snap) => snap.programPath === join(dist, 'runtime-entry.js'),
      };
      const sync = () => macSync({ stateDir, action: 'sync' }, program, inspect(), deps);
      if (scenario.startsWith('failed')) {
        await assert.rejects(sync(), new RegExp(scenario));
        assert.equal(readFileSync(privateFile, 'utf8'), original);
        assert.equal(readFileSync(login, 'utf8'), original);
        assert.ok(loaded);
        assert.equal(f.get(f.file).args[0], join(old, 'antigravity/sidecar-entry.js'));
      } else {
        await sync();
        const next = inspect();
        assert.equal(next.programPath, join(dist, 'runtime-entry.js'));
        assert.equal(next.hostId, hostId);
        assert.equal(next.httpPort, 18790);
        assert.equal(next.running, scenario !== 'stopped');
        assert.equal(existsSync(login), scenario !== 'stopped');
        if (scenario === 'delayed-bootout')
          assert.deepEqual(calls, ['bootout', 'enable', 'bootstrap']);
        assert.equal(f.get(f.file).args[0], join(dist, 'antigravity/sidecar-entry.js'));
        const count = calls.length;
        await sync();
        assert.equal(calls.length, count);
        if (scenario === 'running') {
          await macSync(
            { stateDir, action: 'uninstall', purgeState: false },
            program,
            inspect(),
            deps,
          );
          assert.equal(inspect().installed, false);
          assert.ok(!existsSync(f.file));
          await macSync(
            { stateDir, action: 'install', loginAutostartPreference: false },
            program,
            inspect(),
            deps,
          );
          assert.equal(inspect().hostId, hostId);
          assert.equal(inspect().httpPort, 18790);
          assert.equal(inspect().programPath, join(dist, 'runtime-entry.js'));
          assert.equal(f.get(f.file).args[0], join(dist, 'antigravity/sidecar-entry.js'));
          assert.equal(existsSync(login), false);
        }
      }
      assert.deepEqual(f.get(join(stateDir, 'runtime.json')), {
        hostId,
        receipts: [{ state: 'pending' }],
      });
    },
  );
}

test(
  'macOS manager repairs an older independent shared login even when Host adoption is blocked',
  { skip: process.platform !== 'darwin' || process.env.SHELL !== '/bin/zsh' },
  async (t) => {
    const f = fixture(t);
    const home = realpathSync(f.home);
    const launchctl = {
      run([action, key, value]) {
        if (action === 'setenv') vars.set(key, value);
        if (action === 'getenv') return vars.get(key) ?? '';
        if (action === 'print' && !vars.size) throw new Error('Not registered');
        return '';
      },
    };
    const vars = new Map();
    f.put(join(f.program, 'packages/codex-adapter/dist/desktop-shared-launcher.js'), '');
    const shared = sharedDesktopEnvironment({ home, run: launchctl.run });
    const profile = join(home, '.zlogin');
    shared.install({
      program: f.program,
      executable: process.execPath,
      url: 'ws://127.0.0.1:57443',
    });
    unlinkSync(profile);
    const label = DEFAULT_MACOS_HOST_LABEL + '.plist';
    f.put(join(home, 'Library/LaunchAgents', label), 'conflicting');
    f.put(join(f.stateDir, 'host-agent.plist'), 'original');
    await assert.rejects(
      macSync(
        { stateDir: f.stateDir, action: 'sync' },
        f.program,
        { hostId: f.hostId },
        { home, launchctl },
      ),
      /HOST_REGISTRATION_CONFLICT/,
    );
    assert.equal(shared.status().loginRecovery, 'installed');
    assert.equal(readFileSync(join(f.stateDir, 'host-agent.plist'), 'utf8'), 'original');
  },
);

test(
  'macOS manager reconciles dual plists that differ only in program path and working directory, while still rejecting env conflicts',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const f = fixture(t);
    const { home, stateDir, old, program, dist, hostId } = f;
    const loginAgentsDir = join(home, 'Library/LaunchAgents');
    const login = join(loginAgentsDir, DEFAULT_MACOS_HOST_LABEL + '.plist');
    const privateFile = join(stateDir, 'host-agent.plist');
    const legacy = join(home, 'legacy-1216/dist');
    f.put(join(legacy, 'runtime-entry.js'), '');
    const privatePlist = buildMacOsHostPlist({
      serviceLabel: DEFAULT_MACOS_HOST_LABEL,
      nodePath: f.node,
      entryPath: join(old, 'runtime-entry.js'),
      workingDirectory: old,
      stateDir,
      hostName: 'Mini Host',
      httpPort: 18796,
      antigravityBindingFile: f.binding,
      homeDir: home,
    });
    const loginPlist = buildMacOsHostPlist({
      serviceLabel: DEFAULT_MACOS_HOST_LABEL,
      nodePath: f.node,
      entryPath: join(legacy, 'runtime-entry.js'),
      workingDirectory: legacy,
      stateDir,
      hostName: 'Mini Host',
      httpPort: 18796,
      antigravityBindingFile: f.binding,
      homeDir: home,
    });
    const conflictPortPlist = buildMacOsHostPlist({
      serviceLabel: DEFAULT_MACOS_HOST_LABEL,
      nodePath: f.node,
      entryPath: join(legacy, 'runtime-entry.js'),
      workingDirectory: legacy,
      stateDir,
      hostName: 'Mini Host',
      httpPort: 18799,
      antigravityBindingFile: f.binding,
      homeDir: home,
    });
    let loaded = true;
    const launchctl = {
      plutilJson: (path) =>
        JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path])),
      run: ([action]) => {
        if (action === 'print') {
          if (!loaded) throw new Error('not loaded');
          return 'state = running\npid = 444\n';
        }
        if (action === 'bootout') loaded = false;
        if (action === 'bootstrap') loaded = true;
        return '';
      },
    };
    const inspect = () =>
      inspectHostInstallation({ homeDir: home, stateDir, loginAgentsDir, launchctl });

    // Real config conflict (different httpPort) must still be refused.
    f.put(privateFile, privatePlist);
    f.put(login, conflictPortPlist);
    await assert.rejects(
      macSync({ stateDir, action: 'sync' }, program, inspect(), {
        home,
        launchctl,
        confirm: async () => {},
        matches: async () => false,
      }),
      /HOST_REGISTRATION_CONFLICT/,
    );
    assert.equal(readFileSync(privateFile, 'utf8'), privatePlist);
    assert.equal(readFileSync(login, 'utf8'), conflictPortPlist);

    // Program-path-only drift must roll back both original plists on failure.
    f.put(login, loginPlist);
    await assert.rejects(
      macSync({ stateDir, action: 'sync' }, program, inspect(), {
        home,
        launchctl,
        confirm: async () => {
          throw new Error('failed-health');
        },
        matches: async () => false,
      }),
      /failed-health/,
    );
    assert.equal(readFileSync(privateFile, 'utf8'), privatePlist);
    assert.equal(readFileSync(login, 'utf8'), loginPlist);

    // Program-path-only drift reconciles cleanly and aligns both plists to the new program.
    await macSync({ stateDir, action: 'sync' }, program, inspect(), {
      home,
      launchctl,
      confirm: async (dir, p, id) => {
        assert.deepEqual([dir, p, id], [stateDir, program, hostId]);
      },
      matches: async (snap) => snap.programPath === join(dist, 'runtime-entry.js'),
    });
    const next = inspect();
    assert.equal(next.programPath, join(dist, 'runtime-entry.js'));
    assert.equal(next.httpPort, 18796);
    assert.equal(readFileSync(privateFile, 'utf8'), readFileSync(login, 'utf8'));
    assert.equal(f.get(f.file).args[0], join(dist, 'antigravity/sidecar-entry.js'));
  },
);

test('Windows manager sync publishes new protected program, reconciles interrupted locks, then runs prepare/apply from newProgram', async (t) => {
  const f = fixture(t);
  const oldSha = '1'.repeat(64);
  const newSha = '2'.repeat(64);
  const anchor = join(f.home, '.config/agent-hub/windows-host-v1');
  const oldProgram = join(anchor, 'programs', oldSha);
  const newProgram = join(anchor, 'programs', newSha);
  const stagedSource = join(f.home, '.local/share/agent-hub/manager-runtimes', 'a'.repeat(64));
  const pointer = join(anchor, 'current.json');
  const configPath = join(anchor, 'instances', f.hostId, 'windows-host.json');
  const launcherPath = join(
    f.home,
    '.config/agent-hub/windows-native-v1/native-helpers',
    'b'.repeat(64),
    'host-launcher.exe',
  );
  const launcherSha = 'c'.repeat(64);
  const opDir = join(anchor, 'upgrades', randomUUID());

  f.put(configPath, {
    environment: { HOST_ANTIGRAVITY_BINDING_FILE: f.binding },
  });
  const writePointer = (sha, prog) => {
    const content = JSON.stringify({
      format: 'windows-host-regular-installation-v1',
      hostId: f.hostId,
      state: f.stateDir,
      configuration: configPath,
      runtimeSha256: sha,
      program: prog,
    });
    f.put(pointer, content);
    return createHash('sha256').update(content).digest('hex');
  };
  let pointerSha = writePointer(oldSha, oldProgram);
  let activeRouteProgram = oldProgram;
  let activeRouteSha = oldSha;

  const calls = [];
  const published = [];
  let sharedLoadedFrom = null;
  let retargetedTo = null;
  let antigravityArgs = null;
  let confirmedArgs = null;

  await windowsSync(
    { stateDir: f.stateDir, action: 'sync', windowsRuntimeSha256: newSha },
    stagedSource,
    { hostId: f.hostId, running: true, intent: { desiredListening: true } },
    {
      home: f.home,
      verifyRuntime: (src, expected) => {
        assert.equal(src, stagedSource);
        assert.equal(expected, newSha);
        return { files: {}, sourceCommit: 'd'.repeat(40) };
      },
      readRoute: (src) => {
        assert.equal(src, stagedSource);
        return {
          pointer,
          route: {
            hostId: f.hostId,
            program: activeRouteProgram,
            runtimeSha256: activeRouteSha,
            pointerSha256: pointerSha,
          },
        };
      },
      queryLauncherPath: () => launcherPath,
      hashFile: (p) => {
        assert.equal(p, launcherPath);
        return launcherSha;
      },
      publishProgram: (src, manifest, target, _verify, opts) => {
        published.push({
          src,
          expectedSha: manifest.expectedSha,
          target,
          privateFsProgram: opts?.privateFsProgram,
        });
      },
      runProtectedUpgrade: async (programDir, args) => {
        calls.push({ programDir, args });
        if (args[0] === 'reconcile') {
          return { status: 'reconciled-healthy', hostId: f.hostId };
        }
        if (args[0] === 'prepare') {
          return { directory: opDir, runtimeSha256: newSha };
        }
        if (args[0] === 'apply') {
          activeRouteProgram = newProgram;
          activeRouteSha = newSha;
          pointerSha = writePointer(newSha, newProgram);
          return { status: 'healthy', runtimeSha256: newSha };
        }
        throw new Error('UNEXPECTED_ACTION');
      },
      loadSharedDesktopEnvironment: async (prog) => {
        sharedLoadedFrom = prog;
        return {
          retargetProgram: (target) => {
            retargetedTo = target;
          },
        };
      },
      syncAntigravity: (args) => {
        antigravityArgs = args;
      },
      confirm: async (stateDir, prog, hostId) => {
        confirmedArgs = { stateDir, prog, hostId };
      },
    },
  );

  assert.deepEqual(published, [
    { src: stagedSource, expectedSha: newSha, target: newProgram, privateFsProgram: oldProgram },
  ]);
  assert.deepEqual(calls, [
    {
      programDir: newProgram,
      args: ['reconcile'],
    },
    {
      programDir: newProgram,
      args: ['prepare', stagedSource, newSha, launcherPath, launcherSha],
    },
    {
      programDir: newProgram,
      args: ['apply', opDir],
    },
  ]);
  assert.equal(sharedLoadedFrom, newProgram);
  assert.equal(retargetedTo, newProgram);
  assert.deepEqual(antigravityArgs, {
    program: newProgram,
    node: join(newProgram, 'bin/node.exe'),
    binding: f.binding,
    hostId: f.hostId,
  });
  assert.deepEqual(confirmedArgs, {
    stateDir: f.stateDir,
    prog: newProgram,
    hostId: f.hostId,
  });

  // Same runtime version with leftover upgrades/active.json still runs reconcile.
  const leftoverLock = join(anchor, 'upgrades', 'active.json');
  f.put(leftoverLock, { operationId: randomUUID() });
  calls.length = 0;
  await windowsSync(
    { stateDir: f.stateDir, action: 'sync', windowsRuntimeSha256: newSha },
    stagedSource,
    { hostId: f.hostId, running: true, intent: { desiredListening: true } },
    {
      home: f.home,
      verifyRuntime: () => ({ files: {}, sourceCommit: 'd'.repeat(40) }),
      readRoute: () => ({
        pointer,
        route: {
          hostId: f.hostId,
          program: newProgram,
          runtimeSha256: newSha,
          pointerSha256: pointerSha,
        },
      }),
      runProtectedUpgrade: async (programDir, args) => {
        calls.push({ programDir, args });
        return { status: 'reconciled-healthy' };
      },
      loadSharedDesktopEnvironment: async () => ({ retargetProgram() {} }),
      syncAntigravity() {},
      confirm: async () => {},
    },
  );
  assert.deepEqual(calls, [{ programDir: newProgram, args: ['reconcile'] }]);
});

test('extractSyncErrorCode preserves structured error codes and child stderr codes', () => {
  assert.equal(
    extractSyncErrorCode(new Error('HOST_REGISTRATION_CONFLICT')),
    'HOST_REGISTRATION_CONFLICT',
  );
  assert.equal(
    extractSyncErrorCode(
      Object.assign(new Error('Windows helper failed'), {
        code: 'WINDOWS_PRIVATE_STATE_UNAVAILABLE',
      }),
    ),
    'WINDOWS_PRIVATE_STATE_UNAVAILABLE',
  );
  assert.equal(
    extractSyncErrorCode(
      Object.assign(new Error('Command failed'), {
        stderr: 'Error: HOST_UPGRADE_LAUNCHER_CHANGE_UNSUPPORTED\n    at prepareRegularUpgrade',
      }),
    ),
    'HOST_UPGRADE_LAUNCHER_CHANGE_UNSUPPORTED',
  );
  assert.equal(
    extractSyncErrorCode(
      Object.assign(new Error('Command failed'), {
        stderr: 'UNSAFE_WINDOWS_PRIVATE_STATE\nWINDOWS_PRIVATE_STATE_BOOTSTRAP:private-bootstrap',
      }),
    ),
    'UNSAFE_WINDOWS_PRIVATE_STATE',
  );
  assert.equal(
    extractSyncErrorCode(
      Object.assign(new Error('Command failed'), {
        stderr: 'Error: HOST_UPGRADE_LOCK_EXISTS\n    at prepareRegularUpgrade',
      }),
    ),
    'HOST_UPGRADE_LOCK_EXISTS',
  );
  assert.equal(
    extractSyncErrorCode(
      Object.assign(new Error('Command failed'), {
        stderr: '{"status":"rejected","code":"UPGRADE_RUNTIME_LISTENER_REJECTED"}',
      }),
    ),
    'UPGRADE_RUNTIME_LISTENER_REJECTED',
  );
  assert.equal(extractSyncErrorCode(new Error('something unexpected')), 'HOST_MANAGER_SYNC_FAILED');
});

test('Windows fresh install publishes verified runtime into protected programs dir and delegates activation', async (t) => {
  const f = fixture(t);
  const runtimeSha = '3'.repeat(64);
  const stagedSource = join(f.home, '.local/share/agent-hub/manager-runtimes', '4'.repeat(64));
  const sampleRel = 'apps/host-agent/dist/runtime-entry.js';
  f.put(join(stagedSource, sampleRel), 'export const ok = true;\n');
  f.put(
    join(stagedSource, 'runtime-manifest.json'),
    JSON.stringify({ format: 'windows-host-regular-runtime-v1', files: { [sampleRel]: {} } }),
  );

  const bootstrapCalls = [];
  const delegatedCalls = [];
  const receipt = await windowsSync(
    {
      stateDir: join(f.home, '.local/share/agent-hub/host-runtime'),
      action: 'install',
      loginAutostartPreference: true,
      hostName: 'Test Win PC',
      windowsRuntimeSha256: runtimeSha,
    },
    stagedSource,
    { installed: false, running: false, hostId: null, intent: { desiredListening: false } },
    {
      home: f.home,
      verifyRuntime: (_dir, sha) => {
        assert.equal(sha, runtimeSha);
        return { files: { [sampleRel]: { bytes: 24, sha256: '0'.repeat(64) } } };
      },
      readRoute: () => undefined,
      bootstrapDirs: (src, instanceId) => {
        bootstrapCalls.push({ src, instanceId });
        mkdirSync(join(f.home, '.config/agent-hub/windows-host-v1/programs'), { recursive: true });
        mkdirSync(join(f.home, '.config/agent-hub/windows-host-v1/instances', instanceId), {
          recursive: true,
        });
        return { ok: true };
      },
      runProtectedSelf: (programDir, payload) => {
        delegatedCalls.push({ programDir, payload });
        return {
          version: 1,
          operationId: 'win-install-1',
          kind: 'install',
          state: 'confirmed',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          desiredListening: true,
          loginAutostartPreference: true,
        };
      },
    },
  );

  const expectedProgram = join(f.home, '.config/agent-hub/windows-host-v1/programs', runtimeSha);
  assert.equal(receipt.kind, 'install');
  assert.equal(bootstrapCalls.length, 1);
  assert.equal(bootstrapCalls[0].src, stagedSource);
  assert.match(bootstrapCalls[0].instanceId, /^[a-f0-9-]{36}$/);
  assert.equal(readFileSync(join(expectedProgram, sampleRel), 'utf8'), 'export const ok = true;\n');
  assert.equal(delegatedCalls.length, 1);
  assert.equal(delegatedCalls[0].programDir, expectedProgram);
  assert.equal(delegatedCalls[0].payload.action, 'windows-bootstrap-activate');
  assert.equal(delegatedCalls[0].payload.hostId, bootstrapCalls[0].instanceId);
  assert.equal(delegatedCalls[0].payload.loginAutostartPreference, true);
  assert.equal(delegatedCalls[0].payload.hostName, 'Test Win PC');

  // Reinstall with preserved instance state reuses existing hostId & stateDir.
  const preservedHostId = bootstrapCalls[0].instanceId;
  const preservedStateDir = join(
    f.home,
    '.config/agent-hub/windows-host-v1/instances',
    preservedHostId,
  );
  f.put(join(preservedStateDir, 'runtime.json'), { hostId: preservedHostId });
  delegatedCalls.length = 0;
  await windowsSync(
    {
      stateDir: join(f.home, '.local/share/agent-hub/host-runtime'),
      action: 'install',
      loginAutostartPreference: true,
      windowsRuntimeSha256: runtimeSha,
    },
    stagedSource,
    { installed: false, running: false, hostId: null, intent: { desiredListening: false } },
    {
      home: f.home,
      verifyRuntime: () => ({ files: { [sampleRel]: { bytes: 24, sha256: '0'.repeat(64) } } }),
      readRoute: () => undefined,
      bootstrapDirs: () => ({ ok: true }),
      runProtectedSelf: (programDir, payload) => {
        delegatedCalls.push({ programDir, payload });
        return { version: 1, operationId: 'win-reinstall-1', kind: 'install', state: 'confirmed' };
      },
    },
  );
  assert.equal(delegatedCalls[0].payload.hostId, preservedHostId);
  assert.equal(delegatedCalls[0].payload.stateDir, preservedStateDir);
});

test('Windows incomplete installation, retry, set-lifecycle and uninstall reuse the protected current.program', async (t) => {
  const f = fixture(t);
  const runtimeSha = '5'.repeat(64);
  const anchor = join(f.home, '.config/agent-hub/windows-host-v1');
  const currentProgram = join(anchor, 'programs', runtimeSha);
  const stagedSource = join(f.home, '.local/share/agent-hub/manager-runtimes', '6'.repeat(64));
  const pointer = join(anchor, 'current.json');
  const configPath = join(anchor, 'instances', f.hostId, 'windows-host.json');
  const pointerContent = JSON.stringify({
    format: 'windows-host-regular-installation-v1',
    hostId: f.hostId,
    state: f.stateDir,
    configuration: configPath,
    runtimeSha256: runtimeSha,
    program: currentProgram,
  });
  f.put(pointer, pointerContent);
  f.put(configPath, JSON.stringify({ environment: {} }));
  const pointerSha = createHash('sha256').update(pointerContent).digest('hex');

  const delegated = [];
  const deps = {
    home: f.home,
    verifyRuntime: () => ({ files: {} }),
    loadSharedDesktopEnvironment: () => ({ retargetProgram() {} }),
    syncAntigravity() {},
    confirm: async () => {
      throw new Error('HOST_PROGRAM_NOT_CONFIRMED');
    },
    bootstrapDirs: () => assert.fail('must not replace a partially installed Host'),
    readRoute: () => ({
      pointer,
      route: {
        hostId: f.hostId,
        program: currentProgram,
        runtimeSha256: runtimeSha,
        pointerSha256: pointerSha,
      },
    }),
    runProtectedSelf: (programDir, payload) => {
      delegated.push({ programDir, payload });
      return { version: 1, operationId: 'op-1', kind: 'stop', state: 'confirmed' };
    },
  };

  const existing = { hostId: f.hostId, running: false, intent: { desiredListening: true } };
  const options = { stateDir: f.stateDir, windowsRuntimeSha256: runtimeSha };
  await assert.rejects(
    windowsSync({ ...options, action: 'sync' }, stagedSource, existing, deps),
    /HOST_PROGRAM_NOT_CONFIRMED/,
  );
  await windowsSync(
    { ...options, action: 'sync' },
    stagedSource,
    { ...existing, intent: { desiredListening: false } },
    deps,
  );
  assert.deepEqual(delegated, []);
  await windowsSync({ ...options, action: 'install' }, stagedSource, existing, deps);
  assert.deepEqual(delegated.splice(0), [
    {
      programDir: currentProgram,
      payload: {
        action: 'windows-lifecycle-apply',
        desiredListening: true,
        loginAutostartPreference: true,
      },
    },
  ]);
  assert.equal(readFileSync(pointer, 'utf8'), pointerContent);

  await windowsSync(
    {
      stateDir: f.stateDir,
      action: 'set-lifecycle',
      desiredListening: false,
      loginAutostartPreference: false,
      windowsRuntimeSha256: runtimeSha,
    },
    stagedSource,
    { hostId: f.hostId, running: true, intent: { desiredListening: true } },
    deps,
  );
  await windowsSync(
    {
      stateDir: f.stateDir,
      action: 'uninstall',
      purgeState: false,
      windowsRuntimeSha256: runtimeSha,
    },
    stagedSource,
    { hostId: f.hostId, running: false, intent: { desiredListening: false } },
    deps,
  );

  assert.deepEqual(delegated, [
    {
      programDir: currentProgram,
      payload: {
        action: 'windows-lifecycle-apply',
        desiredListening: false,
        loginAutostartPreference: false,
      },
    },
    {
      programDir: currentProgram,
      payload: {
        action: 'windows-uninstall-apply',
        purgeState: false,
      },
    },
  ]);
});

test('pure Node.js X.509 self-signed host TLS generator produces valid cert usable by Node HTTPS', async () => {
  const { X509Certificate } = await import('node:crypto');
  const { createServer } = await import('node:https');
  const { generateSelfSignedHostTlsPem } =
    await import('../apps/host-agent/dist/host-identity-tls.js');
  const { certPem, keyPem } = generateSelfSignedHostTlsPem('Agent Hub Private Host', 3650);
  const x509 = new X509Certificate(certPem);
  assert.match(x509.subject, /CN=Agent Hub Private Host/);
  assert.equal(x509.issuer, x509.subject);
  assert.equal(x509.ca, false);
  // Confirm Node TLS server accepts the generated cert + key without OpenSSL CLI.
  const server = createServer({ cert: certPem, key: keyPem }, (_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  await new Promise((resolveClose) => server.close(resolveClose));
});

test('fresh Windows bootstrap runs only the fixed packaged script under process RemoteSigned, including paths with spaces', (t) => {
  const f = fixture(t);
  const script = join(f.program, 'scripts/windows-host-bootstrap-dirs.ps1');
  const parentPolicy = process.env.PSExecutionPolicyPreference;
  const outerArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File'];
  assert.deepEqual(
    regularHostScriptArgs,
    outerArgs,
    'standalone recovery and upgrade must use the same scope',
  );
  assert.throws(
    () => bootstrapProtectedDirs(f.program, f.hostId, () => assert.fail('missing script ran')),
    /WINDOWS_BOOTSTRAP_SCRIPT_MISSING/,
  );
  // Harmless argument echo. Never create a real protected profile or a Task.
  f.put(
    script,
    'param([string]$InstanceId)\n@{ok=$true;id=$InstanceId}|ConvertTo-Json -Compress\n',
  );
  const response = bootstrapProtectedDirs(f.program, f.hostId, (exe, args, opts) => {
    assert.match(exe, /powershell\.exe$/i);
    assert.deepEqual(args, [...outerArgs, script, '-InstanceId', f.hostId]);
    assert.equal(
      Object.keys(opts.env).some((k) => k.toUpperCase() === 'PSMODULEPATH'),
      false,
    );
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.stdio, 'pipe');
    const shell = process.platform === 'win32' ? exe : 'pwsh';
    if (process.platform !== 'win32') {
      try {
        execFileSync('which', ['pwsh'], { stdio: 'ignore' });
      } catch {
        t.diagnostic('PowerShell absent, only argv contract checked');
        return JSON.stringify({ ok: true, id: f.hostId });
      }
    }
    if (process.platform === 'win32') {
      // Reproduce the old invocation without touching CurrentUser/LocalMachine.
      const restricted = {
        ...opts,
        env: { ...opts.env, PSExecutionPolicyPreference: 'Restricted' },
      };
      const effective = execFileSync(
        shell,
        ['-NoProfile', '-NonInteractive', '-Command', 'Get-ExecutionPolicy'],
        restricted,
      ).trim();
      if (effective === 'Restricted') {
        assert.throws(
          () => execFileSync(shell, ['-NoProfile', '-NonInteractive', '-File', script], restricted),
          (error) => extractSyncErrorCode(error) === 'WINDOWS_SCRIPT_EXECUTION_BLOCKED',
        );
      } else {
        t.diagnostic('Group Policy takes precedence over the Restricted process fixture');
      }
      return execFileSync(shell, args, restricted);
    }
    return execFileSync(shell, args, opts);
  });
  assert.deepEqual(response, { ok: true, id: f.hostId });
  assert.equal(process.env.PSExecutionPolicyPreference, parentPolicy);
});

test('script policy errors survive localized and nested child failures without disclosing stderr or paths', () => {
  const blocked = 'WINDOWS_SCRIPT_EXECUTION_BLOCKED';
  const refusal = Object.assign(new Error('Command failed'), {
    status: 1,
    stderr: Buffer.from(
      'C:\\Users\\private\\windows-host-bootstrap-dirs.ps1 因为在此系统上禁止运行脚本。\n (:) [], PSSecurityException\nsecret=should-never-leak',
    ),
  });
  const failure = syncFailure(refusal);
  assert.deepEqual(failure, {
    ok: false,
    code: blocked,
    script: 'windows-host-bootstrap-dirs',
    status: 1,
  });
  assert.deepEqual(syncFailure({ status: 1, stdout: JSON.stringify(failure) }), failure);
  assert.equal(
    extractSyncErrorCode({
      stderr: 'cannot be loaded because running scripts is disabled on this system',
    }),
    blocked,
  );
  assert.equal(extractSyncErrorCode({ stderr: '在此系统上禁止运行脚本' }), blocked);
  assert.equal(
    extractSyncErrorCode({ stderr: 'CategoryInfo : SecurityError: (:) [], PSSecurityException' }),
    blocked,
  );
  assert.equal(
    extractSyncErrorCode({
      stderr:
        'CategoryInfo : SecurityError: (:) [], ParentContainsErrorRecordException\nFullyQualifiedErrorId : UnauthorizedAccess',
    }),
    blocked,
  );
  assert.equal(extractSyncErrorCode({ stderr: 'Access is denied', code: 'EACCES' }), 'EACCES');
  assert.equal(
    extractSyncErrorCode({ stderr: 'UNSAFE_HOST_BOOTSTRAP_OWNER' }),
    'UNSAFE_HOST_BOOTSTRAP_OWNER',
  );
});

test('publishProtectedWindowsProgram writes via native privateFs and replaces verified inherited-DACL duplicates', async (t) => {
  const f = fixture(t);
  const sha = '7'.repeat(64);
  const source = join(f.home, 'staged-runtime');
  const target = join(f.home, 'programs', sha);
  const sampleRel = 'apps/host-agent/dist/runtime-entry.js';
  f.put(join(source, sampleRel), 'export const ok = 1;\n');
  f.put(join(source, 'runtime-manifest.json'), JSON.stringify({ files: { [sampleRel]: {} } }));
  mkdirSync(dirname(target), { recursive: true });

  const privateDirs = [];
  const privateFiles = new Set();
  const makeFakePrivateFs = () => ({
    makePrivateDirectorySync(dir) {
      privateDirs.push(dir);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    },
    writePrivateFileSync(filePath, data) {
      writeFileSync(filePath, data, { flag: 'wx', mode: 0o600 });
      privateFiles.add(filePath);
    },
    assertPrivateFile(filePath) {
      if (!privateFiles.has(filePath)) throw new Error('UNSAFE_WINDOWS_PRIVATE_STATE');
    },
  });

  // 1. Fresh publish uses makePrivateDirectorySync + writePrivateFileSync for every file.
  const fsOps = makeFakePrivateFs();
  await publishProtectedWindowsProgram(
    source,
    { files: { [sampleRel]: {} }, expectedSha: sha },
    target,
    () => {},
    { privateFsProgram: join(f.home, 'programs', '8'.repeat(64)), privateFs: fsOps },
  );
  assert.ok(privateDirs.length >= 2);
  assert.equal(readFileSync(join(target, sampleRel), 'utf8'), 'export const ok = 1;\n');

  // 2. Existing verified target that fails assertPrivateFile (inherited DACL duplicate) is replaced
  // with a newly staged native-private copy while preserving exact verified bytes.
  privateDirs.length = 0;
  privateFiles.clear();
  await publishProtectedWindowsProgram(
    source,
    { files: { [sampleRel]: {} }, expectedSha: sha },
    target,
    () => {},
    { privateFsProgram: join(f.home, 'programs', '8'.repeat(64)), privateFs: fsOps },
  );
  assert.ok(privateDirs.length >= 2);
  assert.equal(readFileSync(join(target, sampleRel), 'utf8'), 'export const ok = 1;\n');

  // 3. Once every file in target passes assertPrivateFile, re-running is a no-op.
  privateDirs.length = 0;
  privateFiles.clear();
  privateFiles.add(join(target, ...sampleRel.split('/')));
  privateFiles.add(join(target, 'runtime-manifest.json'));
  await publishProtectedWindowsProgram(
    source,
    { files: { [sampleRel]: {} }, expectedSha: sha },
    target,
    () => {},
    { privateFsProgram: join(f.home, 'programs', '8'.repeat(64)), privateFs: fsOps },
  );
  assert.equal(privateDirs.length, 0);
});

test('private helper EOF is distinguishable without exporting paths or native messages', () => {
  const failure = syncFailure(
    Object.assign(new Error('hidden local paths'), {
      code: 'WINDOWS_PRIVATE_STATE_UNAVAILABLE',
      nativeFailure: 'stdout-eof',
    }),
  );
  assert.equal(failure.code, 'WINDOWS_PRIVATE_STATE_STDOUT_EOF');
  assert.ok(!JSON.stringify(failure).includes('hidden'));
  assert.equal(
    syncFailure({ code: 'WINDOWS_PRIVATE_STATE_UNAVAILABLE', nativeFailure: 'untrusted' }).code,
    'WINDOWS_PRIVATE_STATE_UNAVAILABLE',
  );
});

test('protected sync drains slow upgrade progress and waits for a final receipt, even after noisy stderr', async (t) => {
  const { defaultRunProtectedUpgrade } = await import('./desktop-manager-sync.mjs');
  const { spawn } = await import('node:child_process');
  const root = mkdtempSync(join(tmpdir(), 'slow-host-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'scripts'));
  writeFileSync(join(root, 'bin/node.exe'), 'dummy');
  const script = join(root, 'scripts/windows-host-regular-upgrade.mjs');
  writeFileSync(
    script,
    String.raw`
    process.stderr.write('AH_SYNC:switch\n');
    process.stderr.write('x'.repeat(1050000)+'\n');
    process.stderr.write('AH_SYNC:arbitrary\nAH_SYNC:hea');
    await new Promise(resolve=>setTimeout(resolve,80));
    process.stderr.write('lth\n');
    console.log(JSON.stringify({ok:true,phase:process.argv[2]}));
  `,
  );
  const stages = [];
  const launch = (_node, args, opts) => {
    assert.equal(opts.timeout, undefined);
    assert.equal(opts.killSignal, undefined);
    if (args[1] === 'prepare') assert.equal(args.at(-1), '--managed');
    return spawn(process.execPath, args, opts);
  };
  for (const phase of ['reconcile', 'prepare', 'apply']) {
    const result = await defaultRunProtectedUpgrade(root, [phase], (s) => stages.push(s), launch);
    assert.deepEqual(result, { ok: true, phase });
  }
  assert.deepEqual(stages, ['switch', 'health', 'switch', 'health', 'switch', 'health']);
  writeFileSync(script, "console.error('HOST_UPGRADE_PREPARE_TIMEOUT');process.exitCode=1");
  await assert.rejects(
    defaultRunProtectedUpgrade(root, ['prepare'], () => {}, launch),
    (e) => syncFailure(e).code === 'HOST_UPGRADE_PREPARE_TIMEOUT',
  );
});

test('ensureWindowsSharedDesktopWiring auto-wires modern MSIX Codex when legacy codex-ipc is absent', async (t) => {
  const { ensureWindowsSharedDesktopWiring } = await import('./desktop-manager-sync.mjs');
  const root = mkdtempSync(join(tmpdir(), 'win-msix-auto-wire-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const configPath = join(stateDir, 'windows-host.json');
  const sharedConfigPath = join(root, 'shared-config.json');
  const tokenFile = join(root, 'upstream-ws-token');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({
      environment: {
        CODEX_RUNTIME_MODE: 'desktop-runtime',
        HOST_AGENT_STATE_DIR: stateDir,
      },
    }),
    { mode: 0o600 },
  );
  const installedCalls = [];
  let startedCalls = 0;
  const fakeDesktopExe =
    'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.0_x64__abc\\app\\ChatGPT.exe';
  const fakeStagedCli = 'C:\\Users\\demo\\AppData\\Local\\OpenAI\\Codex\\bin\\deadbeef\\codex.exe';
  const fakeArchive =
    'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.0_x64__abc\\app\\resources\\app.asar';
  const result = await ensureWindowsSharedDesktopWiring({
    program: process.cwd(),
    stateDir,
    configPath,
    sharedConfigPathOverride: sharedConfigPath,
    inspectLegacy: () => {
      throw new Error('ENOENT \\\\.\\pipe\\codex-ipc');
    },
    discoverInstalled: () => ({
      desktopExecutable: fakeDesktopExe,
      desktopSha256: 'a'.repeat(64),
      cliExecutable: fakeStagedCli,
      cliSha256: 'b'.repeat(64),
      archivePath: fakeArchive,
      desktopVersion: '26.1218.0',
      asarSha256: 'c'.repeat(64),
    }),
    sharedEnv: {
      install(opts) {
        installedCalls.push(opts);
        writeFileSync(
          sharedConfigPath,
          JSON.stringify({
            schemaVersion: 1,
            proxyUrl: 'ws://127.0.0.1:18794',
            upstreamUrl: 'ws://127.0.0.1:18795',
            tokenFile,
            ownerFile: join(root, 'service-owner.json'),
          }),
          { mode: 0o600 },
        );
      },
      async start() {
        startedCalls++;
        return { started: true };
      },
    },
  });
  assert.equal(result.wired, true);
  assert.equal(result.started, true);
  assert.equal(installedCalls.length, 1);
  assert.equal(startedCalls, 1);
  const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(persisted.environment.CODEX_SHARED_SERVER_URL, 'ws://127.0.0.1:18795');
  assert.equal(persisted.environment.CODEX_SHARED_SERVER_TOKEN_FILE, tokenFile);
  assert.equal(persisted.environment.CODEX_WINDOWS_SHARED_SERVICE_CONFIG, sharedConfigPath);
  assert.equal(persisted.environment.CODEX_EXECUTABLE, fakeStagedCli);
  assert.equal(persisted.environment.CODEX_DESKTOP_VERSION, '26.1218.0');
  const desktopCfg = JSON.parse(
    readFileSync(persisted.environment.CODEX_DESKTOP_WINDOWS_CONFIG, 'utf8'),
  );
  assert.equal(desktopCfg.executable, fakeDesktopExe);
  assert.equal(desktopCfg.archive, fakeArchive);

  // If no staged CLI outside WindowsApps exists yet, do NOT install CODEX_APP_SERVER_WS_URL
  // (avoids first-launch MSIX EPERM deadlock).
  const rootNoStaged = mkdtempSync(join(tmpdir(), 'win-msix-no-staged-'));
  t.after(() => rmSync(rootNoStaged, { recursive: true, force: true }));
  let noStagedInstallCalled = 0;
  const skipped = await ensureWindowsSharedDesktopWiring({
    program: process.cwd(),
    stateDir: rootNoStaged,
    environment: { CODEX_RUNTIME_MODE: 'desktop-runtime' },
    sharedConfigPathOverride: join(rootNoStaged, 'shared-config.json'),
    inspectLegacy: () => {
      throw new Error('ENOENT');
    },
    discoverInstalled: () => ({
      desktopExecutable: fakeDesktopExe,
      desktopSha256: 'a'.repeat(64),
      cliExecutable:
        'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.0_x64__abc\\app\\resources\\codex.exe',
      cliSha256: 'b'.repeat(64),
      archivePath: fakeArchive,
      desktopVersion: '26.1218.0',
      asarSha256: 'c'.repeat(64),
    }),
    sharedEnv: {
      install() {
        noStagedInstallCalled++;
      },
      async start() {
        throw new Error('should not start');
      },
    },
  });
  assert.equal(skipped.wired, false);
  assert.equal(skipped.started, false);
  assert.equal(noStagedInstallCalled, 0);

  // If shared.start() throws on a newly installed shared service, roll back via disable()
  // and keep windows-host.json untouched.
  const rootFailStart = mkdtempSync(join(tmpdir(), 'win-msix-fail-start-'));
  t.after(() => rmSync(rootFailStart, { recursive: true, force: true }));
  const failConfigPath = join(rootFailStart, 'windows-host.json');
  const failSharedConfigPath = join(rootFailStart, 'shared-config.json');
  const initialHostJson = JSON.stringify({
    environment: { CODEX_RUNTIME_MODE: 'desktop-runtime' },
  });
  writeFileSync(failConfigPath, initialHostJson, { mode: 0o600 });
  let disabledCalls = 0;
  let disabledRemoveConfig = false;
  const failed = await ensureWindowsSharedDesktopWiring({
    program: process.cwd(),
    stateDir: rootFailStart,
    configPath: failConfigPath,
    sharedConfigPathOverride: failSharedConfigPath,
    inspectLegacy: () => {
      throw new Error('ENOENT');
    },
    discoverInstalled: () => ({
      desktopExecutable: fakeDesktopExe,
      desktopSha256: 'a'.repeat(64),
      cliExecutable: fakeStagedCli,
      cliSha256: 'b'.repeat(64),
      archivePath: fakeArchive,
      desktopVersion: '26.1218.0',
      asarSha256: 'c'.repeat(64),
    }),
    sharedEnv: {
      install() {
        writeFileSync(
          failSharedConfigPath,
          JSON.stringify({
            schemaVersion: 1,
            proxyUrl: 'ws://127.0.0.1:18794',
            upstreamUrl: 'ws://127.0.0.1:18795',
            tokenFile: join(rootFailStart, 'token'),
            ownerFile: join(rootFailStart, 'owner.json'),
          }),
          { mode: 0o600 },
        );
      },
      async start() {
        throw new Error('EPERM spawn');
      },
      disable(opts) {
        disabledCalls++;
        disabledRemoveConfig = Boolean(opts?.removeConfig);
      },
    },
  });
  assert.equal(failed.wired, false);
  assert.equal(failed.started, false);
  assert.equal(disabledCalls, 1);
  assert.equal(disabledRemoveConfig, true);
  assert.equal(readFileSync(failConfigPath, 'utf8'), initialHostJson);

  // If user already has another CODEX_APP_SERVER_WS_URL proxy configured, do NOT override or
  // wire Host to a mismatched upstream.
  let conflictInstallCalls = 0;
  const conflicted = await ensureWindowsSharedDesktopWiring({
    program: process.cwd(),
    stateDir: rootFailStart,
    configPath: failConfigPath,
    sharedConfigPathOverride: join(rootFailStart, 'conflict-shared.json'),
    inspectLegacy: () => {
      throw new Error('ENOENT');
    },
    discoverInstalled: () => ({
      desktopExecutable: fakeDesktopExe,
      desktopSha256: 'a'.repeat(64),
      cliExecutable: fakeStagedCli,
      cliSha256: 'b'.repeat(64),
      archivePath: fakeArchive,
      desktopVersion: '26.1218.0',
      asarSha256: 'c'.repeat(64),
    }),
    sharedEnv: {
      async status() {
        return { userEnv: 'ws://127.0.0.1:3456', task: { installed: false } };
      },
      install() {
        conflictInstallCalls++;
      },
      async start() {
        return { started: true };
      },
    },
  });
  assert.equal(conflicted.wired, false);
  assert.equal(conflicted.conflict, 'USER_WS_URL_CONFLICT');
  assert.equal(conflictInstallCalls, 0);

  // If pre-existing running task only gets userEnv enabled and Host config write fails,
  // rollback clears ONLY userEnv without stopping or unregistering the pre-existing task.
  const rootPreTask = mkdtempSync(join(tmpdir(), 'win-msix-pre-task-'));
  t.after(() => rmSync(rootPreTask, { recursive: true, force: true }));
  const preTaskSharedCfg = join(rootPreTask, 'shared-config.json');
  const configuredCli = 'C:\\Tools\\Codex\\codex.exe';
  writeFileSync(
    preTaskSharedCfg,
    JSON.stringify({
      schemaVersion: 1,
      proxyUrl: 'ws://127.0.0.1:19794',
      upstreamUrl: 'ws://127.0.0.1:19795',
      tokenFile: join(rootPreTask, 'token'),
      ownerFile: join(rootPreTask, 'owner.json'),
      configuredCliExecutable: configuredCli,
    }),
    { mode: 0o600 },
  );
  const badHostCfgPath = join(rootPreTask, 'bad-host.json');
  writeFileSync(badHostCfgPath, '{not-json', { mode: 0o600 });
  let preTaskDisabled = 0;
  let preTaskClearedEnv = 0;
  let seenConfiguredExe = null;
  const preTaskFailed = await ensureWindowsSharedDesktopWiring({
    program: process.cwd(),
    stateDir: rootPreTask,
    configPath: badHostCfgPath,
    environment: { CODEX_RUNTIME_MODE: 'desktop-runtime' },
    sharedConfigPathOverride: preTaskSharedCfg,
    inspectLegacy: () => {
      throw new Error('ENOENT');
    },
    discoverInstalled: (_root, opts) => {
      seenConfiguredExe = opts?.configuredExecutable ?? null;
      return {
        desktopExecutable: fakeDesktopExe,
        desktopSha256: 'a'.repeat(64),
        cliExecutable: configuredCli,
        cliSha256: 'b'.repeat(64),
        archivePath: fakeArchive,
        desktopVersion: '26.1218.0',
        asarSha256: 'c'.repeat(64),
      };
    },
    sharedEnv: {
      async status() {
        return { userEnv: null, task: { installed: true } };
      },
      async start() {
        return { started: true };
      },
      enableUserEnv() {
        return { proxyUrl: 'ws://127.0.0.1:19794', userEnvConfigured: true };
      },
      clearUserEnv() {
        preTaskClearedEnv++;
      },
      disable() {
        preTaskDisabled++;
      },
    },
  });
  assert.equal(seenConfiguredExe, configuredCli);
  assert.equal(preTaskFailed.wired, false);
  assert.equal(preTaskClearedEnv, 1);
  assert.equal(preTaskDisabled, 0);
});
