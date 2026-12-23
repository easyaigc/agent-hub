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
import { sharedDesktopEnvironment } from './desktop-shared-environment.mjs';
import {
  extractSyncErrorCode,
  macSync,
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

test('Windows manager sync delegates prepare/apply to protected current.program and loads shared env from active.program', async (t) => {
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
      runProtectedUpgrade: async (programDir, args) => {
        calls.push({ programDir, args });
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

  assert.deepEqual(calls, [
    {
      programDir: oldProgram,
      args: ['prepare', stagedSource, newSha, launcherPath, launcherSha],
    },
    {
      programDir: oldProgram,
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
  assert.equal(extractSyncErrorCode(new Error('something unexpected')), 'HOST_MANAGER_SYNC_FAILED');
});
