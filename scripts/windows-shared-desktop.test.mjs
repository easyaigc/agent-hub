import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DesktopSharedControl } from '../packages/codex-adapter/dist/desktop-shared-control.js';
import { CodexRejection, CodexRuntime } from '../packages/codex-adapter/dist/runtime.js';
import {
  discoverInstalledWindowsCodex,
  resolveSpawnableWindowsCodexCli,
  verifyWindowsDesktopSharedService,
} from '../packages/codex-adapter/dist/windows-shared-service.js';
import { validateWindowsHostEnvironment } from './windows-host-environment.mjs';

const requireFromHost = createRequire(new URL('../apps/host-agent/package.json', import.meta.url));
const { WebSocket } = requireFromHost('ws');

test('windows host environment accepts shared desktop websocket keys and rejects unknown keys', () => {
  const valid = validateWindowsHostEnvironment({
    environment: {
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      CODEX_SHARED_SERVER_URL: 'ws://127.0.0.1:18795',
      CODEX_SHARED_SERVER_TOKEN_FILE: 'C:\\synthetic\\upstream-ws-token',
      CODEX_WINDOWS_SHARED_SERVICE_CONFIG: 'C:\\synthetic\\config.json',
    },
  });
  assert.equal(valid.CODEX_SHARED_SERVER_URL, 'ws://127.0.0.1:18795');
  assert.throws(
    () =>
      validateWindowsHostEnvironment({
        environment: {
          CODEX_RUNTIME_MODE: 'desktop-runtime',
          CODEX_UNSUPPORTED_KEY: '1',
        },
      }),
    /Invalid Host environment/,
  );
});

test('DesktopSharedControl handles zero-turn no-rollout attachment narrowly', async () => {
  const threadId = randomUUID();
  let turns = [];
  let resumeError = new CodexRejection('no rollout found for thread id ' + threadId, -32600);
  const calls = [];
  const client = {
    onEvent() {},
    onRequest() {},
    onDisconnect() {},
    async connect() {},
    close() {},
    respond() {},
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/loaded/list') return { data: [threadId] };
      if (method === 'thread/read') {
        return {
          thread: {
            id: threadId,
            status: { type: 'idle' },
            projectId: null,
            turns,
          },
        };
      }
      if (method === 'thread/resume') {
        if (resumeError) throw resumeError;
        return { thread: { id: threadId } };
      }
      if (method === 'turn/start') return { turn: { id: 'turn-1', status: 'inProgress' } };
      throw new Error('Unexpected method ' + method);
    },
  };

  const control = new DesktopSharedControl('ws://127.0.0.1:18795', 'C:\\synthetic\\codex.exe', {
    client,
    inspectService: async () => 'verified-win-owner',
  });

  try {
    await control.connect();
    const res = await control.command(threadId, 'thread-follower-start-turn', {
      turnStart: { request: { input: [{ type: 'text', text: 'hello' }] } },
    });
    assert.equal(res.result.turn.id, 'turn-1');
    assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1);
  } finally {
    control.close();
  }

  // Non-empty threads must NOT bypass thread/resume on no-rollout error.
  turns = [{ id: 'existing-turn', status: 'completed', items: [] }];
  const controlWithTurns = new DesktopSharedControl(
    'ws://127.0.0.1:18795',
    'C:\\synthetic\\codex.exe',
    {
      client,
      inspectService: async () => 'verified-win-owner',
    },
  );
  try {
    await controlWithTurns.connect();
    await assert.rejects(
      controlWithTurns.command(threadId, 'thread-follower-start-turn', {
        turnStart: { request: { input: [{ type: 'text', text: 'hello' }] } },
      }),
      /no rollout found/,
    );
  } finally {
    controlWithTurns.close();
  }

  // Other error codes on zero-turn threads must NOT bypass thread/resume.
  turns = [];
  resumeError = new CodexRejection('invalid params', -32602);
  const controlOtherError = new DesktopSharedControl(
    'ws://127.0.0.1:18795',
    'C:\\synthetic\\codex.exe',
    {
      client,
      inspectService: async () => 'verified-win-owner',
    },
  );
  try {
    await controlOtherError.connect();
    await assert.rejects(
      controlOtherError.command(threadId, 'thread-follower-start-turn', {
        turnStart: { request: { input: [{ type: 'text', text: 'hello' }] } },
      }),
      /invalid params/,
    );
  } finally {
    controlOtherError.close();
  }
});

test(
  'Windows shared desktop service authenticates upstream token, rejects non-ChatGPT proxy peers, and verifies identity',
  { skip: process.platform !== 'win32' },
  async () => {
    const { startWindowsSharedDesktopService } =
      await import('./windows-shared-desktop-service.mjs');
    const root = mkdtempSync(join(tmpdir(), 'agent-hub-win-shared-test-'));
    const stateDir = join(root, 'state');
    const codexHome = join(root, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    const proxyPort = 28794;
    const upstreamPort = 28795;

    const service = await startWindowsSharedDesktopService({
      stateDir,
      proxyPort,
      upstreamPort,
      codexHome,
      restartExecutor: false,
    });

    try {
      // 1. Live service identity verification passes
      const verified = await verifyWindowsDesktopSharedService(
        service.upstreamUrl,
        service.configFile,
      );
      assert.equal(verified.owner.executorPid, service.executorPid);
      assert.equal(verified.owner.proxyPid, process.pid);
      assert.match(verified.identityHash, /^[a-f0-9]{64}$/);
      assert.ok(verified.version.length > 0);

      // 2. Upstream rejects unauthenticated WS connection
      await assert.rejects(
        new Promise((resolveConn, rejectConn) => {
          const ws = new WebSocket(service.upstreamUrl + '/');
          ws.once('open', () => {
            ws.close();
            resolveConn();
          });
          ws.once('error', rejectConn);
          ws.once('unexpected-response', (_req, res) =>
            rejectConn(new Error(`HTTP ${res.statusCode}`)),
          );
        }),
        /HTTP 401|HTTP 403|Unexpected server response/,
      );

      // 3. Peer-auth proxy rejects node.exe (non-ChatGPT.exe) with 403
      await assert.rejects(
        new Promise((resolveConn, rejectConn) => {
          const ws = new WebSocket(service.proxyUrl + '/');
          ws.once('open', () => {
            ws.close();
            resolveConn();
          });
          ws.once('error', rejectConn);
          ws.once('unexpected-response', (_req, res) =>
            rejectConn(new Error(`HTTP ${res.statusCode}`)),
          );
        }),
        /HTTP 403|403/,
      );

      // 4. CodexRuntime connects cleanly using capability-token file
      const runtime = new CodexRuntime({
        mode: 'shared-runtime',
        sharedWebsocketUrl: service.upstreamUrl,
        sharedWebsocketTokenFile: service.tokenFile,
      });
      try {
        await runtime.connect();
        const started = await runtime.call('thread/start', {
          cwd: root,
          ephemeral: false,
        });
        const newThreadId = started.thread.id;
        assert.match(newThreadId, /^[a-f0-9-]{36}$/i);

        // 5. DesktopSharedControl verifies Windows service and observes loaded thread
        const control = new DesktopSharedControl(service.upstreamUrl, verified.executable, {
          sharedWebsocketTokenFile: service.tokenFile,
          windowsSharedServiceConfig: service.configFile,
        });
        try {
          await control.connect();
          const state = await control.follow(newThreadId, 1500, true);
          assert.equal(state?.id, newThreadId);
          assert.equal(control.hasOwner(newThreadId), true);
        } finally {
          control.close();
        }
      } finally {
        runtime.close();
      }
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    }
  },
);

test(
  'Windows shared desktop service rolls over executor when MSIX package updates on peer upgrade or idle binary removal',
  { skip: process.platform !== 'win32' },
  async () => {
    const { startWindowsSharedDesktopService } =
      await import('./windows-shared-desktop-service.mjs');
    const realInstalled = discoverInstalledWindowsCodex();
    const nodeSha256 = createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
    const root = mkdtempSync(join(tmpdir(), 'agent-hub-win-shared-rollover-'));

    // 1. Peer upgrade rollover: cached desktop binary is missing after MSIX upgrade,
    //    updated peer connects, service rolls over executor and upgrades WS transparently.
    {
      const stateDir = join(root, 'state-peer');
      const codexHome = join(root, 'codex-home-peer');
      mkdirSync(codexHome, { recursive: true });
      const initialPkg = {
        ...realInstalled,
        desktopExecutable: join(root, 'removed-old-msix', 'ChatGPT.exe'),
        desktopSha256: '0'.repeat(64),
        desktopVersion: '26.1201.00001',
        asarSha256: '1'.repeat(64),
      };
      const updatedPkg = {
        ...realInstalled,
        desktopExecutable: process.execPath,
        desktopSha256: nodeSha256,
        desktopVersion: '26.1209.99999',
        asarSha256: '2'.repeat(64),
      };
      let currentPkg = initialPkg;

      const service = await startWindowsSharedDesktopService({
        stateDir,
        proxyPort: 28796,
        upstreamPort: 28797,
        codexHome,
        restartExecutor: false,
        packageCheckIntervalMs: 0,
        discoverPackage: () => currentPkg,
      });

      try {
        const initialExecutorPid = service.executorPid;
        assert.ok(initialExecutorPid && initialExecutorPid > 1);

        // Simulate MSIX package update before the new desktop connects.
        currentPkg = updatedPkg;

        await new Promise((resolveConn, rejectConn) => {
          const ws = new WebSocket(service.proxyUrl + '/');
          const timer = setTimeout(() => {
            ws.terminate();
            rejectConn(new Error('peer rollover websocket timeout'));
          }, 15_000);
          ws.once('open', () => {
            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                  clientInfo: { name: 'codex_rollover_test', version: '0.1.0' },
                  capabilities: { experimentalApi: true },
                },
              }),
            );
          });
          ws.on('message', (data) => {
            const msg = JSON.parse(data.toString('utf8'));
            if (msg.id === 1 && msg.result) {
              clearTimeout(timer);
              ws.close();
              resolveConn();
            }
          });
          ws.once('error', (error) => {
            clearTimeout(timer);
            rejectConn(error);
          });
          ws.once('unexpected-response', (_req, res) => {
            clearTimeout(timer);
            rejectConn(new Error(`Unexpected HTTP ${res.statusCode}`));
          });
        });

        assert.notEqual(service.executorPid, initialExecutorPid);
        const verified = await verifyWindowsDesktopSharedService(
          service.upstreamUrl,
          service.configFile,
        );
        assert.equal(verified.owner.executorPid, service.executorPid);
        assert.equal(verified.version, '26.1209.99999');
        assert.equal(verified.owner.desktopSha256, nodeSha256);
      } finally {
        await service.stop();
      }
    }

    // 2. Idle background rollover: old desktop binary disappears on disk while no
    //    desktop client is attached; service detects removal and rolls over automatically.
    {
      const stateDir = join(root, 'state-idle');
      const codexHome = join(root, 'codex-home-idle');
      mkdirSync(codexHome, { recursive: true });
      const oldDesktopFile = join(root, 'stale-desktop.exe');
      writeFileSync(oldDesktopFile, 'stale-placeholder');
      const oldSha256 = createHash('sha256').update('stale-placeholder').digest('hex');

      const initialPkg = {
        ...realInstalled,
        desktopExecutable: oldDesktopFile,
        desktopSha256: oldSha256,
        desktopVersion: '26.1201.00002',
        asarSha256: '3'.repeat(64),
      };
      let currentPkg = initialPkg;

      const service = await startWindowsSharedDesktopService({
        stateDir,
        proxyPort: 28798,
        upstreamPort: 28799,
        codexHome,
        restartExecutor: false,
        packageCheckIntervalMs: 100,
        discoverPackage: () => currentPkg,
      });

      try {
        const initialExecutorPid = service.executorPid;
        assert.ok(initialExecutorPid && initialExecutorPid > 1);

        // Simulate MSIX removing the old package and activating the real installed one.
        currentPkg = realInstalled;
        unlinkSync(oldDesktopFile);

        const deadline = Date.now() + 20_000;
        let rolled = false;
        while (Date.now() < deadline) {
          if (service.executorPid && service.executorPid !== initialExecutorPid) {
            try {
              const verified = await verifyWindowsDesktopSharedService(
                service.upstreamUrl,
                service.configFile,
              );
              if (
                verified.owner.executorPid === service.executorPid &&
                verified.owner.desktopSha256 === realInstalled.desktopSha256
              ) {
                rolled = true;
                break;
              }
            } catch {
              /* wait for rollover owner record publication */
            }
          }
          await new Promise((done) => setTimeout(done, 150));
        }
        assert.equal(rolled, true, 'idle watcher should roll over when old package disappears');
      } finally {
        await service.stop();
      }
    }

    await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  },
);

test('resident verifier correlates fresh live identities, coalesces concurrent reads and retires timed-out children', async (t) => {
  const { default: cp } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const { queryWindowsSharedServiceProcesses: query } =
    await import('../packages/codex-adapter/dist/windows-shared-service.js');
  const helper = process.env.AGENT_HUB_WINDOWS_HELPER_EXE;
  process.env.AGENT_HUB_WINDOWS_HELPER_EXE = process.execPath;
  const spawn = cp.spawn,
    children = [];
  const target = [111, 7811, 222, 7812];
  const mock = t.mock.method(cp, 'spawn', (file, args, options) => {
    assert.equal(options.windowsHide, true);
    assert.deepEqual(args, ['serve-shared', ...target.map(String)]);
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      require('node:readline').createInterface({input:process.stdin}).on('line', id => {
        if (id === '4') return;
        const row = {
          executorPid:111,proxyPid:222,executorPath:'codex.exe',proxyPath:'node.exe',
          executorStartedAtUnixMs:Number(id),proxyStartedAtUnixMs:2000,
          userSid:'fixture',sameUser:true,sameSession:id!=='3'
        };
        process.stdout.write(id+'\\t'+JSON.stringify(row)+'\\n');
      });
    `,
      ],
      options,
    );
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (helper === undefined) delete process.env.AGENT_HUB_WINDOWS_HELPER_EXE;
    else process.env.AGENT_HUB_WINDOWS_HELPER_EXE = helper;
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) {
        const closed = new Promise((done) => child.once('close', done));
        child.ref();
        child.kill();
        await closed;
      }
  });
  const replies = await Promise.all([query(...target), query(...target)]);
  assert.deepEqual(
    replies.map((v) => v.executorStartedAtUnixMs),
    [1, 1],
  );
  assert.equal((await query(...target)).executorStartedAtUnixMs, 2);
  await assert.rejects(query(...target), /ownership rejected/);
  await assert.rejects(query(...target, 60), {
    code: 'DESKTOP_SHARED_LISTENER_TIMEOUT',
    listenerProbeFailure: 'DESKTOP_SHARED_LISTENER_TIMEOUT',
  });
  assert.equal(children.length, 1);
  assert.equal((await query(...target)).executorStartedAtUnixMs, 1);
  assert.equal(children.length, 2);
});

test('Windows gate exhaustion yields the event loop and reports a coded probe timeout without spawning', async () => {
  const { queryWindowsSharedServiceProcesses: query } =
    await import('../packages/codex-adapter/dist/windows-shared-service.js');
  const { getWindowsProcessGate } =
    await import('../packages/codex-adapter/dist/windows-process.js');
  const gate = new Int32Array(getWindowsProcessGate());
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const keepAlive = setInterval(() => {}, 1000);
  let tick = false;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    Atomics.store(gate, 0, 99);
    setImmediate(() => {
      tick = true;
    });
    await assert.rejects(query(77, 4500, 88, 4501, 80), {
      code: 'DESKTOP_SHARED_LISTENER_TIMEOUT',
    });
    assert.equal(tick, true);
    assert.equal(Atomics.load(gate, 0), 99);
  } finally {
    clearInterval(keepAlive);
    Object.defineProperty(process, 'platform', platform);
    Atomics.store(gate, 0, 0);
    Atomics.notify(gate, 0);
  }
});

test('Windows connect uses discovery once, checks again after handshake, preserves reader only on transient failure', async () => {
  const { DesktopRuntime, DesktopCommandNotSubmitted } =
    await import('../packages/codex-adapter/dist/desktop-ipc.js');
  const timeout = Object.assign(new DesktopCommandNotSubmitted('deadline'), {
    code: 'DESKTOP_SHARED_LISTENER_TIMEOUT',
    listenerProbeFailure: 'DESKTOP_SHARED_LISTENER_TIMEOUT',
  });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  let inspections = 0,
    readerCloses = 0,
    owner = 'A',
    fail;
  const options = { mode: 'desktop-runtime', sharedWebsocketUrl: 'ws://127.0.0.1:7634' };
  const runtime = new DesktopRuntime(options, 'fixture', 'fixture');
  const control = new DesktopSharedControl(options.sharedWebsocketUrl, 'cli', {
    client: { async connect() {}, close() {} },
    inspectService() {
      inspections++;
      if (fail) throw fail;
      return owner;
    },
  });
  runtime.reader = {
    ready: true,
    async configureExecutable() {},
    close() {
      readerCloses++;
    },
  };
  runtime.ipc = control;
  runtime.installation = {
    available: true,
    async resolve() {
      return { executable: 'cli', sharedIdentity: 'A', generation: 'g' };
    },
  };
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    fail = timeout;
    await assert.rejects(runtime.connect(), { code: timeout.code });
    assert.equal(readerCloses, 0);
    assert.equal(inspections, 1);
    fail = undefined;
    await runtime.connect();
    assert.equal(runtime.ready, true);
    assert.equal(inspections, 2);
    const resolve = runtime.installation.resolve;
    runtime.installation.resolve = async () => {
      throw timeout;
    };
    await assert.rejects(runtime.connect(true), { code: timeout.code });
    assert.equal(runtime.ready, true);
    runtime.installation.resolve = resolve;
    control.close();
    owner = 'B';
    await assert.rejects(runtime.connect(), /owner changed/);
    assert.equal(readerCloses, 1);
    assert.equal(control.ready, false);
  } finally {
    control.close();
    Object.defineProperty(process, 'platform', platform);
  }
});

test('listener deadlines do not poison the discovery cache or apply 15s catalog backoff', async () => {
  const { DesktopInstallation } =
    await import('../packages/codex-adapter/dist/desktop-installation.js');
  const { DesktopWorkspaceView } =
    await import('../packages/codex-adapter/dist/desktop-workspace-view.js');
  const timeout = Object.assign(new Error('deadline'), { code: 'DESKTOP_SHARED_LISTENER_TIMEOUT' });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const view = new DesktopWorkspaceView({ hostId: 'fixture' }, 'fixture', 'cli', 'fixture');
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    let calls = 0;
    const installation = new DesktopInstallation(
      { windowsDesktopConfig: 'fixture' },
      'fixture',
      async () => {
        if (++calls <= 5) throw timeout;
        throw new Error('real owner rejection');
      },
    );
    for (let i = 0; i < 5; i++) {
      await assert.rejects(installation.resolve(), { code: timeout.code });
      assert.equal(installation.available, true);
    }
    assert.equal(calls, 5);
    await assert.rejects(installation.resolve(), /owner rejection/);
    await assert.rejects(installation.resolve(), /owner rejection/);
    assert.equal(installation.available, false);
    assert.equal(calls, 6);
    let attempts = 0;
    view.session.connectDesktopReader = async () => {
      attempts++;
      throw timeout;
    };
    for (let i = 0; i < 5; i++) {
      await assert.rejects(view.workspace(), { code: timeout.code, status: 503 });
      assert.equal(view.status.retryAfterMs, 0);
    }
    assert.equal(attempts, 5);
  } finally {
    view.close();
    Object.defineProperty(process, 'platform', platform);
  }
});

function buildMinimalAsar(files) {
  const tree = { files: {} };
  const chunks = [];
  let offset = 0;
  const insert = (relPath, content) => {
    const buf = Buffer.from(content, 'utf8');
    const parts = relPath.split('/');
    let cur = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      cur.files[seg] ??= { files: {} };
      cur = cur.files[seg];
    }
    cur.files[parts.at(-1)] = { offset: String(offset), size: buf.length };
    chunks.push(buf);
    offset += buf.length;
  };
  for (const [k, v] of Object.entries(files)) insert(k, v);
  const jsonBuf = Buffer.from(JSON.stringify(tree), 'utf8');
  const paddedLen = Math.ceil(jsonBuf.length / 4) * 4;
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(paddedLen - jsonBuf.length)]);
  const headerSize = 8 + jsonPadded.length;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerSize, 4);
  prefix.writeUInt32LE(headerSize - 4, 8);
  prefix.writeUInt32LE(jsonBuf.length, 12);
  return Buffer.concat([prefix, jsonPadded, ...chunks]);
}

test('discoverInstalledWindowsCodex prefers matching official staged codex.exe over WindowsApps MSIX binary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-hub-win-msix-staged-'));
  try {
    const windowsApps = join(root, 'WindowsApps');
    const pkgDir = join(windowsApps, 'OpenAI.Codex_26.1218.0.0_x64__2p2nqsd0c76g0');
    const resDir = join(pkgDir, 'app', 'resources');
    mkdirSync(resDir, { recursive: true });
    writeFileSync(join(pkgDir, 'app', 'ChatGPT.exe'), 'fake-desktop-exe');
    const cliPayload = 'official-codex-cli-payload-26.1218';
    const bundledCli = join(resDir, 'codex.exe');
    writeFileSync(bundledCli, cliPayload);
    const cliSha256 = createHash('sha256').update(cliPayload).digest('hex');
    writeFileSync(
      join(resDir, 'app.asar'),
      buildMinimalAsar({
        'package.json': JSON.stringify({ version: '26.1218.0' }),
        '.vite/build/main.js': 'const wsUrl = process.env.CODEX_APP_SERVER_WS_URL;',
      }),
    );

    const localAppData = join(root, 'LocalAppData');
    const stagedBin = join(localAppData, 'OpenAI', 'Codex', 'bin');
    const mismatchDir = join(stagedBin, '00000000');
    const matchDir = join(stagedBin, 'a1b2c3d4e5f6');
    mkdirSync(mismatchDir, { recursive: true });
    mkdirSync(matchDir, { recursive: true });
    writeFileSync(join(mismatchDir, 'codex.exe'), 'stale-different-version');
    const matchingStaged = join(matchDir, 'codex.exe');
    writeFileSync(matchingStaged, cliPayload);

    // 1. Automatically picks the matching staged copy instead of WindowsApps\...\codex.exe
    //    while preserving desktopExecutable pointing to MSIX WindowsApps\...\app\ChatGPT.exe
    //    for strict isAllowedPeer() verification.
    const discovered = discoverInstalledWindowsCodex(windowsApps, {
      localAppDataDir: localAppData,
      configuredExecutable: '',
    });
    assert.equal(discovered.desktopVersion, '26.1218.0');
    assert.equal(discovered.desktopExecutable, join(pkgDir, 'app', 'ChatGPT.exe'));
    assert.equal(discovered.cliExecutable, realpathSync.native(matchingStaged));
    assert.equal(discovered.cliSha256, cliSha256);

    // 2. Explicit CODEX_EXECUTABLE pointing into WindowsApps still yields to the spawnable staged copy
    const avoidWindowsApps = discoverInstalledWindowsCodex(windowsApps, {
      localAppDataDir: localAppData,
      configuredExecutable: bundledCli,
    });
    assert.equal(avoidWindowsApps.cliExecutable, realpathSync.native(matchingStaged));

    // 3. Explicit non-WindowsApps CODEX_EXECUTABLE with matching SHA-256 is honored
    const customCli = join(root, 'custom-codex.exe');
    writeFileSync(customCli, cliPayload);
    const explicitMatch = discoverInstalledWindowsCodex(windowsApps, {
      localAppDataDir: localAppData,
      configuredExecutable: customCli,
    });
    assert.equal(explicitMatch.cliExecutable, realpathSync.native(customCli));

    // 3b. Explicit non-WindowsApps CODEX_EXECUTABLE with MISMATCHED SHA-256 is rejected
    const untrustedCli = join(root, 'untrusted-codex.exe');
    writeFileSync(untrustedCli, 'arbitrary-untrusted-binary');
    const emptyForUntrusted = join(root, 'EmptyForUntrusted');
    mkdirSync(emptyForUntrusted, { recursive: true });
    const rejectedUntrusted = discoverInstalledWindowsCodex(windowsApps, {
      localAppDataDir: emptyForUntrusted,
      configuredExecutable: untrustedCli,
    });
    assert.equal(rejectedUntrusted.cliExecutable, bundledCli);
    assert.equal(rejectedUntrusted.cliSha256, cliSha256);

    // 4. Symlinked staged candidate is rejected and falls back safely
    const symlinkLocal = join(root, 'SymlinkLocalAppData');
    const symlinkBin = join(symlinkLocal, 'OpenAI', 'Codex', 'bin', 'deadbeef');
    mkdirSync(symlinkBin, { recursive: true });
    try {
      symlinkSync(customCli, join(symlinkBin, 'codex.exe'));
      const resolved = resolveSpawnableWindowsCodexCli(bundledCli, cliSha256, {
        localAppDataDir: symlinkLocal,
        configuredExecutable: '',
      });
      assert.equal(resolved.cliExecutable, bundledCli);
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }

    // 5. Fallback to bundled path when no staged copy exists
    const emptyLocal = join(root, 'EmptyLocalAppData');
    mkdirSync(emptyLocal, { recursive: true });
    const fallback = discoverInstalledWindowsCodex(windowsApps, {
      localAppDataDir: emptyLocal,
      configuredExecutable: '',
    });
    assert.equal(fallback.cliExecutable, bundledCli);
    assert.equal(fallback.cliSha256, cliSha256);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
