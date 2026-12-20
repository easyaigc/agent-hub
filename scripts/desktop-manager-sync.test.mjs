import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
import { macSync, synchronizeAntigravity } from './desktop-manager-sync.mjs';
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
