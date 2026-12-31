import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  stat,
  utimes,
  symlink,
  chmod,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import {
  safeDiagnostic,
  diagnosticEvent,
} from '../packages/codex-adapter/dist/diagnostic-events.js';
import {
  startRuntimeDiagnostics,
  appendRuntimeDiagnostic,
} from '../packages/codex-adapter/dist/runtime-diagnostics.js';
import { DesktopRuntime } from '../packages/codex-adapter/dist/desktop-ipc.js';
import { DesktopSharedControl } from '../packages/codex-adapter/dist/desktop-shared-control.js';
import { startRuntimeServer } from '../apps/host-agent/dist/runtime-server.js';
import {
  makePrivateDirectorySync,
  writePrivateFileSync,
} from '../packages/codex-adapter/dist/desktop-platform.js';

// Resolve the Host's real ESM copy. A deployed bundle can contain a distinct
// node_modules Adapter alongside its nominal source/compiled tree.
const adapterResolution = spawnSync(
  process.execPath,
  [
    '--experimental-import-meta-resolve',
    '--input-type=module',
    '--eval',
    'process.stdout.write(import.meta.resolve("@codex-manage/codex-adapter",process.argv[1]));',
    new URL('../apps/host-agent/dist/runtime-server.js', import.meta.url).href,
  ],
  { encoding: 'utf8', timeout: 5000, windowsHide: true },
);
assert.equal(adapterResolution.status, 0, adapterResolution.stderr);
const { RuntimeSession, RuntimeError } = await import(
  new URL('./runtime-session.js', adapterResolution.stdout.trim()).href
);

async function until(read, predicate, ms = process.platform === 'win32' ? 35_000 : 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    let value;
    try {
      value = await read();
    } catch {
      /* Asynchronous writer may not have created its file yet. */
    }
    if (predicate(value)) return value;
    assert(Date.now() < deadline, 'Timed out waiting for actual asynchronous evidence');
    await delay(20);
  }
}
test('schema drops secrets, arbitrary routes, errors, query, stderr and stacks', () => {
  const secret = 'Bearer private-secret';
  const result = safeDiagnostic({
    scope: 'http',
    route: '/v1/private-secret',
    status: 503,
    requestId: randomUUID(),
    authorization: secret,
    query: secret,
    body: secret,
    stderr: secret,
    stack: secret,
    path: secret,
  });
  assert.equal(result.route, '/other');
  assert.equal(result.status, 503);
  assert(!JSON.stringify(result).includes('private-secret'));
});

test('fingerprint I/O failure marks diagnostics failed without throwing into Host startup', () => {
  const original = fs.readdirSync;
  fs.readdirSync = () => {
    throw Object.assign(new Error('fixture'), { code: 'EIO' });
  };
  syncBuiltinESMExports();
  try {
    const logger = startRuntimeDiagnostics('/unused', randomUUID());
    assert.equal(logger.status().failed, true);
    assert.equal(logger.fingerprint, 'unavailable');
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
});

test('multiple loaded diagnostic module copies retain one process dispatcher', async () => {
  const before = process.listenerCount('workerMessage');
  const module = new URL('../packages/codex-adapter/dist/diagnostic-events.js', import.meta.url);
  for (let i = 0; i < 20; i++) await import(module.href + '?copy=' + i);
  assert.equal(process.listenerCount('workerMessage'), before);
});

test('real eval caller starts a nonrecursive diagnostic writer', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-eval-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const module = new URL('../packages/codex-adapter/dist/runtime-diagnostics.js', import.meta.url)
    .href;
  const script = `import {startRuntimeDiagnostics} from ${JSON.stringify(module)};import {existsSync} from 'node:fs';const log=startRuntimeDiagnostics(${JSON.stringify(directory)},'11111111-1111-4111-8111-111111111111');const deadline=Date.now()+5000;while(!existsSync(${JSON.stringify(join(directory, 'diagnostics/errors.jsonl'))})){if(log.status().failed||Date.now()>deadline)throw Error('Diagnostic worker startup failed');await new Promise(resolve=>setTimeout(resolve,20));}await log.close();`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.equal(result.status, 0, result.stderr);
});

test('real writer rotates, expires, suppresses floods, preserves privacy and private permissions', async (t) => {
  const directory = join(tmpdir(), 'reconnect-diagnostics-' + randomUUID());
  makePrivateDirectorySync(directory);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'diagnostics');
  makePrivateDirectorySync(root);
  const file = join(root, 'errors.jsonl');
  writePrivateFileSync(file, Buffer.alloc(2 * 1024 * 1024, 32), { mode: 0o600 });
  writePrivateFileSync(file + '.2', 'expired', { mode: 0o600 });
  await utimes(file + '.2', new Date(0), new Date(0));
  const hostId = randomUUID();
  const logger = startRuntimeDiagnostics(directory, hostId);
  try {
    const requestId = randomUUID();
    appendRuntimeDiagnostic(
      directory,
      {
        scope: 'http',
        hostId,
        requestId,
        status: 503,
        code: 'HOST_STATE_SAVE_FAILED',
        route: '/v1/replies',
        ready: true,
        bridge: true,
        reader: true,
      },
      { message: 'SECRET_BODY', stderr: 'SECRET_STDERR', stack: 'SECRET_STACK' },
    );
    const log = await until(
      () => readFile(file, 'utf8'),
      (v) => v?.includes(requestId),
    );
    assert(!log.includes('SECRET'));
    assert.match(log, /HOST_STATE_SAVE_FAILED/);
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o077, 0);
      assert.equal((await stat(root)).mode & 0o077, 0);
    }
    assert.equal((await stat(file + '.1')).size, 2 * 1024 * 1024);
    await assert.rejects(stat(file + '.2'), { code: 'ENOENT' });
    const start = performance.now();
    for (let i = 0; i < 10000; i++)
      diagnosticEvent({ scope: 'flood', stage: 'bounded', body: 'SECRET' });
    assert(
      performance.now() - start < 1000,
      'Flood ingestion must not wait on disk/permission helper',
    );
    assert(logger.status().pending <= 64);
    assert(logger.status().dropped > 0);
    assert(logger.recent().length <= 64);
    assert((await stat(file)).size <= 2 * 1024 * 1024);
    const errorId = randomUUID();
    appendRuntimeDiagnostic(
      directory,
      {
        scope: 'http',
        hostId,
        requestId: errorId,
        status: 503,
        code: 'HOST_STATE_SAVE_FAILED',
        route: '/v1/replies',
      },
      {},
    );
    const afterFlood = await until(
      () => readFile(file, 'utf8'),
      (value) => value?.includes(errorId),
    );
    assert(afterFlood.includes(errorId), 'HTTP diagnostic ID must survive ordinary event floods');
    assert(logger.status().pending <= 64);
  } finally {
    await logger.close();
  }
});

test(
  'writer rejects a pre-existing public log without appending diagnostic bytes',
  {
    skip:
      process.platform === 'win32'
        ? 'POSIX mode fixture; Windows OWNER/DACL has native tests'
        : false,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'diagnostic-permissions-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await mkdir(join(directory, 'diagnostics'), { mode: 0o700 });
    const file = join(directory, 'diagnostics/errors.jsonl');
    await writeFile(file, 'original-evidence', { mode: 0o644 });
    // Creation mode is filtered by inherited umask; establish the actual public fixture.
    await chmod(file, 0o644);
    assert.equal((await stat(file)).mode & 0o777, 0o644);
    const logger = startRuntimeDiagnostics(directory, randomUUID());
    try {
      await until(
        () => logger.status(),
        (value) => value?.failed,
      );
      assert.equal(await readFile(file, 'utf8'), 'original-evidence');
    } finally {
      await logger.close();
    }
  },
);

test('writer refuses a symlink destination without modifying its target or blocking requests', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'diagnostic-refusal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'outside');
  await mkdir(target, { mode: 0o700 });
  try {
    await symlink(target, join(directory, 'diagnostics'));
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      t.skip('Windows current user cannot create the symlink fixture; no privilege expansion');
      return;
    }
    throw error;
  }
  const logger = startRuntimeDiagnostics(directory, randomUUID());
  try {
    diagnosticEvent({ scope: 'http', status: 503 });
    await until(
      () => logger.status(),
      (v) => v?.dropped > 0,
    );
    await assert.rejects(stat(join(target, 'errors.jsonl')), { code: 'ENOENT' });
  } finally {
    await logger.close();
  }
});

test('automatic Duplex cancellation reproduces legacy ABORT_ERR and all four fixed close paths retire', () => {
  const module = new URL('../packages/codex-adapter/dist/desktop-platform.js', import.meta.url)
    .href;
  const legacy = `import {spawn} from 'node:child_process';import {Duplex} from 'node:stream';const child=spawn(process.execPath,['-e','process.stdin.resume()']);const stream=Duplex.from({readable:child.stdout,writable:child.stdin});stream.on('close',()=>child.kill());child.on('exit',()=>stream.destroy());child.on('error',()=>stream.destroy());stream.destroy();`;
  const before = spawnSync(process.execPath, ['--input-type=module', '-e', legacy], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(before.status, 0, 'Legacy early close must expose the real regression');
  assert.match(before.stderr, /ABORT_ERR/);
  for (const action of [
    'stream.destroy()',
    'child.stdin.destroy()',
    'child.stdout.destroy()',
    'child.kill()',
  ]) {
    const script = `import {spawn} from 'node:child_process';import {windowsDesktopBridgeStream} from ${JSON.stringify(module)};const child=spawn(process.execPath,['-e','process.stdin.resume()']);const stream=windowsDesktopBridgeStream(child);const closed=new Promise(resolve=>child.once('close',resolve));${action};await closed;`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.status, 0, action + ': ' + result.stderr);
  }
});

test(
  'runtime coalesces concurrent recovery and explicit close isolates late reader completion',
  {
    skip:
      process.platform === 'win32'
        ? 'This fixture uses Mac IPC setup; Windows native recovery remains separately unverified'
        : false,
  },
  async () => {
    const runtime = new DesktopRuntime({ mode: 'desktop-runtime' }, randomUUID(), 'fixture');
    let release, started;
    const readerStarted = new Promise((resolve) => {
      started = resolve;
    });
    let calls = 0,
      ipc = 0;
    runtime.reader.connect = () => {
      calls++;
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    runtime.ipc.connect = async () => {
      ipc++;
    };
    const first = runtime.connect(),
      second = runtime.connect();
    assert.equal(first, second);
    // Discovery is now shared asynchronously. Keep the late-reader race causal,
    // rather than requiring reader startup before connect() returns its Promise.
    await readerStarted;
    assert.equal(calls, 1);
    runtime.close();
    release();
    await assert.rejects(first, /closed/);
    assert.equal(ipc, 0);
    assert.equal(runtime.ready, false);
    await assert.rejects(runtime.connect(), /closed/);
  },
);

test(
  'an unavailable shared fallback allows the original local transport on the next attempt',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const runtime = new DesktopRuntime(
      { mode: 'desktop-runtime', sharedWebsocketUrl: 'ws://127.0.0.1:1' },
      randomUUID(),
      'fixture',
    );
    const native = runtime.ipc;
    const original = DesktopSharedControl.prototype.connect;
    const unavailable = new Error('Fixture shared owner unavailable');
    let attempts = 0;
    native.connect = async () => {
      if (++attempts === 1)
        throw Object.assign(new Error('Fixture socket missing'), { code: 'ENOENT' });
      native.ready = true;
    };
    runtime.installation.resolve = async () => ({
      executable: process.execPath,
      generation: 'fixture',
    });
    runtime.reader.configureExecutable = async () => {};
    runtime.reader.connect = async () => {};
    DesktopSharedControl.prototype.connect = async () => {
      throw unavailable;
    };
    t.after(() => {
      DesktopSharedControl.prototype.connect = original;
      runtime.close();
    });
    await assert.rejects(runtime.connect(), (error) => error === unavailable);
    assert.strictEqual(runtime.ipc, native);
    await runtime.connect();
    assert.equal(attempts, 2);
    assert.equal(native.ready, true);
  },
);

test('desktop Host stays online before first owner connection and recovers in the same boot', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'desktop-cold-start-'));
  const token = randomUUID();
  const saved = { ...process.env };
  const original = RuntimeSession.prototype.connect;
  let online = false;
  let ready = false;
  let attempts = 0;
  RuntimeSession.prototype.connect = function (options) {
    this.reconnectDelay = 30;
    Object.defineProperty(this.runtime, 'ready', { get: () => ready });
    this.runtime.connect = async () => {
      attempts++;
      if (!online) {
        this.runtime.onDisconnect();
        throw Object.assign(new Error('Fixture owner unavailable'), { code: 'ECONNREFUSED' });
      }
      ready = true;
    };
    return original.call(this, options);
  };
  Object.assign(process.env, {
    CODEX_RUNTIME_MODE: 'desktop-runtime',
    HOST_AGENT_STATE_DIR: directory,
    HOST_AGENT_ROOT: directory,
    HOST_AGENT_TOKEN: token,
    HOST_AGENT_PORT: '0',
    HOST_AGENT_DISCOVERY: '0',
  });
  let service;
  t.after(async () => {
    RuntimeSession.prototype.connect = original;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    service?.close();
    await service?.diagnostics.close();
    await rm(directory, { recursive: true, force: true });
  });
  service = await startRuntimeServer();
  const endpoint = `http://127.0.0.1:${service.server.address().port}/healthz`;
  const health = async () => {
    const response = await fetch(endpoint, { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await health();
  assert.equal(first.status, 'degraded');
  assert.equal(first.runtime.ready, false);
  assert.deepEqual(service.session.capabilities, []);
  assert.throws(() => service.session.requireReady(), { code: 'CODEX_RUNTIME_DISCONNECTED' });
  await until(
    () => attempts,
    (count) => count >= 3,
  );
  assert.equal(service.session.reconnectRequiresReset, false);
  online = true;
  const recovered = await until(health, (value) => value?.runtime.ready);
  assert.equal(recovered.diagnostics.bootId, first.diagnostics.bootId);
  assert.equal(service.session.connectedOnce, true);
  assert(service.session.capabilities.includes('reply'));
});

test('real HTTP distinguishes persistence, disconnected and owner 503; live 200 reports runtime false', async () => {
  const directory = join(tmpdir(), 'diagnostic-http-' + randomUUID());
  makePrivateDirectorySync(directory);
  const token = 'private-http-test-token-never-logged-0123456789';
  const saved = { ...process.env };
  const original = RuntimeSession.prototype.connect;
  RuntimeSession.prototype.connect = async () => {};
  Object.assign(process.env, {
    CODEX_RUNTIME_MODE: 'desktop-runtime',
    HOST_AGENT_STATE_DIR: directory,
    HOST_AGENT_ROOT: directory,
    HOST_AGENT_TOKEN: token,
    HOST_AGENT_PORT: '0',
    HOST_AGENT_DISCOVERY: '0',
  });
  let service;
  let completed = false;
  try {
    service = await startRuntimeServer();
    const endpoint = `http://127.0.0.1:${service.server.address().port}`;
    const request = (path) =>
      fetch(endpoint + path, { headers: { Authorization: 'Bearer ' + token } });
    const unauthorized = await fetch(endpoint + '/healthz?secret=NEVER_LOG_QUERY');
    assert.equal(unauthorized.status, 401);
    const rejected = await unauthorized.json();
    const authLog = await until(
      () => readFile(join(directory, 'diagnostics/errors.jsonl'), 'utf8'),
      (value) => {
        const status = service.diagnostics.status();
        assert.equal(
          status.failed,
          false,
          'HTTP diagnostic writer failed: ' + JSON.stringify(status),
        );
        return value?.includes(rejected.requestId);
      },
    );
    const authRow = authLog
      .trim()
      .split('\n')
      .map(JSON.parse)
      .find((row) => row.requestId === rejected.requestId);
    assert.equal(authRow.route, '/healthz');
    assert(!authLog.includes('NEVER_LOG_QUERY'));
    const health = await request('/healthz');
    assert.equal(health.status, 200);
    const state = await health.json();
    assert.equal(state.runtime.ready, false);
    assert.equal(state.runtime.bridge, false);
    assert.equal(state.runtime.reader, false);
    const threadId = 'cursor-thread';
    service.session.state.threads.push({
      id: threadId,
      hostId: service.session.hostId,
      projectId: null,
      title: 'synthetic',
      state: 'unknown',
      turnId: null,
      plan: [],
      error: null,
      messages: Array.from({ length: 240 }, (_, n) => ({
        id: 'item-' + n,
        role: 'assistant',
        kind: 'message',
        text: 'synthetic ' + n,
        status: 'completed',
        attachments: [],
      })),
    });
    const firstPage = service.session.history(threadId, true);
    assert(firstPage.nextCursor.startsWith('desktop-page-v1:'));
    let nativeCalls = 0;
    service.session.openNow = async () => {
      nativeCalls++;
      throw Object.assign(new Error('Codex rejected the read request'), {
        code: -32600,
        rpcMethod: 'thread/items/list',
        rpcClassification: 'metadata-read-rejected',
        params: { secret: 'NEVER_LOG_RPC_PAYLOAD' },
      });
    };
    const history = (thread, cursor, window) =>
      '/v1/history?' +
      new URLSearchParams({
        hostId: service.session.hostId,
        threadId: thread,
        cursor,
        ...(window ? { window: 'latest-v1' } : {}),
      });
    const withFlagResponse = await request(history(threadId, firstPage.nextCursor, true));
    const noFlagResponse = await request(history(threadId, firstPage.nextCursor, false));
    assert.equal(withFlagResponse.status, 200);
    assert.equal(noFlagResponse.status, 200);
    const withFlag = await withFlagResponse.json(),
      noFlag = await noFlagResponse.json();
    assert.deepEqual(noFlag.messages, withFlag.messages);
    assert.equal(noFlag.nextCursor, withFlag.nextCursor);
    assert.equal(noFlag.historyWindow.kind, 'earlier');
    assert.equal(noFlag.messages.length, 100);
    const cursorFor = (host, thread, anchor) =>
      'desktop-page-v1:' +
      Buffer.from(JSON.stringify([host, thread, anchor])).toString('base64url');
    for (const [thread, cursor, status, code] of [
      [threadId, 'desktop-page-v1:!invalid', 400, 'HOST_HISTORY_CURSOR_INVALID'],
      [
        threadId,
        cursorFor('other-host', threadId, 'item-140'),
        409,
        'HOST_HISTORY_CURSOR_TARGET_MISMATCH',
      ],
      ['other-thread', firstPage.nextCursor, 409, 'HOST_HISTORY_CURSOR_TARGET_MISMATCH'],
      [
        'cold-thread',
        cursorFor(service.session.hostId, 'cold-thread', 'item-140'),
        409,
        'HOST_HISTORY_CURSOR_EXPIRED',
      ],
      [
        threadId,
        cursorFor(service.session.hostId, threadId, 'evicted-anchor'),
        409,
        'HOST_HISTORY_CURSOR_EXPIRED',
      ],
    ]) {
      const response = await request(history(thread, cursor, false));
      assert.equal(response.status, status);
      assert.equal((await response.json()).code, code);
    }
    assert.equal(nativeCalls, 0, 'Reserved Host cursors never enter native opening over HTTP');
    const nativeRejected = await request(history(threadId, 'opaque-native-cursor', false));
    assert.equal(nativeRejected.status, 502);
    const nativeBody = await nativeRejected.json();
    const nativeLog = await until(
      () => readFile(join(directory, 'diagnostics/errors.jsonl'), 'utf8'),
      (v) => v?.includes(nativeBody.requestId),
    );
    const nativeRow = nativeLog
      .trim()
      .split('\n')
      .map(JSON.parse)
      .find((v) => v.requestId === nativeBody.requestId);
    assert.equal(nativeRow.nativeCode, -32600);
    assert.equal(nativeRow.rpcMethod, 'thread/items/list');
    assert.equal(nativeRow.rpcClassification, 'metadata-read-rejected');
    assert(!nativeLog.includes('NEVER_LOG_RPC_PAYLOAD'));
    assert(!nativeLog.includes(firstPage.nextCursor));
    const cases = [
      ['HOST_STATE_SAVE_FAILED', 'Host 状态保存失败'],
      ['CODEX_RUNTIME_DISCONNECTED', 'Codex 运行时未连接'],
      ['DESKTOP_OWNER_CHANGED', '原 owner 已变化'],
      ['SUGGESTION_READ_BUSY', '原桌面建议读取忙碌'],
    ];
    for (const [code, message] of cases) {
      service.session.refreshDesktopCreationAvailability = async () => {
        throw new RuntimeError(503, message, code);
      };
      const response = await request('/healthz?secret=NEVER_LOG_QUERY');
      const body = await response.json();
      assert.equal(response.status, 503);
      assert.equal(body.code, code);
      assert.equal(body.error, message);
      assert.equal(body.requestId, response.headers.get('x-agent-hub-diagnostic-id'));
      const content = await until(
        () => readFile(join(directory, 'diagnostics/errors.jsonl'), 'utf8'),
        (v) => v?.includes(body.requestId),
      );
      const row = content
        .trim()
        .split('\n')
        .map(JSON.parse)
        .find((row) => row.requestId === body.requestId);
      assert.equal(row.code, code);
      assert.equal(row.ready, false);
      assert.equal(row.route, '/healthz');
      assert(!content.includes(token) && !content.includes('NEVER_LOG_QUERY'));
    }
    completed = true;
  } finally {
    if (!completed && service)
      console.error(
        JSON.stringify({
          diagnosticFixtureFailure: true,
          directory,
          status: service.diagnostics.status(),
          recent: service.diagnostics.recent(),
        }),
      );
    service?.close();
    RuntimeSession.prototype.connect = original;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await service?.diagnostics.close();
    if (completed) await rm(directory, { recursive: true, force: true });
  }
});

test(
  'lineage HTTP admission binds one complete target and rejects target changes after await',
  { concurrency: false, timeout: 15_000 },
  async () => {
    const directory = join(tmpdir(), 'lineage-http-' + randomUUID());
    makePrivateDirectorySync(directory);
    const saved = { ...process.env };
    const originalConnect = RuntimeSession.prototype.connect;
    const token = randomUUID() + randomUUID();
    let service;
    let releaseBody;
    let pending;
    let completed = false;
    try {
      // Reuse this file's real Host HTTP harness, never a desktop/CLI connection.
      // The controlled page boundary tests admission only, not official-child proof.
      for (const key of Object.keys(process.env))
        if (
          key.startsWith('CODEX_') ||
          key.startsWith('HOST_AGENT_') ||
          key.startsWith('HOST_NOTIFICATION_')
        )
          delete process.env[key];
      const codexHome = join(directory, 'codex-home');
      makePrivateDirectorySync(codexHome);
      Object.assign(process.env, {
        CODEX_RUNTIME_MODE: 'managed-runtime',
        CODEX_HOME: codexHome,
        CODEX_EXECUTABLE: join(directory, 'never-executed'),
        HOST_AGENT_STATE_DIR: directory,
        HOST_AGENT_ROOT: directory,
        HOST_AGENT_TRANSFER_DIR: join(directory, 'downloads'),
        HOST_AGENT_TOKEN: token,
        HOST_AGENT_BIND: '127.0.0.1',
        HOST_AGENT_PORT: '0',
        HOST_AGENT_DISCOVERY: '0',
      });
      RuntimeSession.prototype.connect = async () => {};
      service = await startRuntimeServer();
      const target = { ...service.session.readingTarget() };
      let currentTarget = target;
      service.session.readingTarget = () => currentTarget;
      Object.defineProperty(service.session, 'capabilities', {
        value: ['subagents:history:parent-lineage:v1'],
        configurable: true,
      });
      const calls = [];
      let deferBody = false;
      const bodyGate = new Promise((resolve) => {
        releaseBody = resolve;
      });
      let entered = false;
      const page = {
        version: 2,
        association: 'parent-thread-lineage',
        source: 'saved-history',
        hostId: target.hostId,
        threadId: 'parent',
        messageId: 'card',
        childId: 'child',
        messages: [],
        nextCursor: null,
        children: [],
        readTarget: target,
      };
      service.session.subagentHistoryPage = async (...args) => {
        calls.push(args);
        if (deferBody) {
          entered = true;
          await bodyGate;
        }
        return page;
      };
      const query = () =>
        new URLSearchParams({
          hostId: target.hostId,
          threadId: 'parent',
          messageId: 'card',
          childId: 'child',
          association: 'parent-thread-lineage',
          target: JSON.stringify(target),
        });
      const endpoint = `http://127.0.0.1:${service.server.address().port}`;
      const request = (params) =>
        fetch(endpoint + '/v1/subagents/history?' + params, {
          headers: { Authorization: 'Bearer ' + token },
          signal: AbortSignal.timeout(5000),
        });
      const invalid = [];
      const missing = query();
      missing.delete('target');
      invalid.push([missing, 409]);
      const incomplete = query();
      const { runtimeId, ...partialTarget } = target;
      incomplete.set('target', JSON.stringify(partialTarget));
      invalid.push([incomplete, 400]);
      for (const field of ['agentId', 'hostId', 'workspaceId', 'runtimeId']) {
        const wrong = query();
        wrong.set('target', JSON.stringify({ ...target, [field]: 'foreign-' + target[field] }));
        invalid.push([wrong, 409]);
      }
      for (const field of ['association', 'target']) {
        const duplicate = query();
        duplicate.append(field, duplicate.get(field));
        invalid.push([duplicate, 400]);
      }
      for (const [params, status] of invalid) {
        const response = await request(params);
        const body = await response.json();
        assert.equal(response.status, status);
        assert.equal(body.version, undefined);
        assert.equal(calls.length, 0, 'invalid query must not reach the page boundary');
      }
      const accepted = await request(query());
      assert.equal(accepted.status, 200);
      assert.deepEqual(await accepted.json(), page);
      assert.deepEqual(calls, [['parent', 'card', 'child', undefined, 'parent-thread-lineage']]);

      deferBody = true;
      // Attach both fulfillment/rejection handlers immediately; always release/drain below.
      pending = request(query()).then(
        (response) => ({ response }),
        (error) => ({ error }),
      );
      await until(() => entered, Boolean, 1000);
      currentTarget = { ...target, runtimeId: runtimeId + '-changed' };
      releaseBody();
      const late = await pending;
      assert.ifError(late.error);
      assert.equal(late.response.status, 409);
      const rejected = await late.response.json();
      assert.equal(rejected.version, undefined, 'stale child page must not be published');
      assert.equal(rejected.messages, undefined);
      assert.equal(rejected.childId, undefined);
      assert.equal(rejected.readTarget, undefined);
      assert.deepEqual(calls, [
        ['parent', 'card', 'child', undefined, 'parent-thread-lineage'],
        ['parent', 'card', 'child', undefined, 'parent-thread-lineage'],
      ]);
      currentTarget = target;
      completed = true;
    } finally {
      releaseBody?.();
      await pending;
      try {
        if (service) {
          const closed = service.server.listening
            ? new Promise((resolve) => service.server.once('close', resolve))
            : Promise.resolve();
          try {
            service.close();
          } finally {
            await closed;
            await service.diagnostics.close();
          }
        }
      } finally {
        RuntimeSession.prototype.connect = originalConnect;
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
        if (completed) await rm(directory, { recursive: true, force: true });
      }
    }
  },
);

test('upload diagnostics name only fixed routes and redact identifiers and query strings', () => {
  for (const suffix of ['', '/capabilities', '/chunk', '/complete', '/cancel']) {
    const route = '/v1/uploads' + suffix;
    assert.deepEqual(safeDiagnostic({ route, method: 'POST', body: 'private' }), {
      route,
      method: 'POST',
    });
  }
  for (const route of [
    '/v1/uploads?id=private',
    '/v1/uploads/private',
    '/v1/uploads/chunk?offset=20',
  ])
    assert.equal(safeDiagnostic({ route }).route, '/other');
});
