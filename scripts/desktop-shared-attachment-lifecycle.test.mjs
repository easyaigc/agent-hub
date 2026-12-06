import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DesktopSharedControl } from '../packages/codex-adapter/dist/desktop-shared-control.js';
import { CodexRejection } from '../packages/codex-adapter/dist/runtime.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await tick();
  }
  assert(check(), 'lifecycle operation did not settle');
}
function fixture(t) {
  const id = randomUUID();
  const calls = [];
  let status = 'idle';
  let releaseGate;
  let releaseError;
  let inspectionGate;
  let loaded = true;
  let inspections = 0;
  const client = {
    onEvent() {},
    onRequest() {},
    onDisconnect() {},
    async connect() {},
    close() {},
    respond() {},
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/loaded/list') return { data: loaded ? [id] : [] };
      if (method === 'thread/read')
        return { thread: { id, status: { type: status }, historyMode: 'paginated' } };
      if (method === 'thread/turns/list')
        return { data: [{ id: 'turn', status: status === 'active' ? 'inProgress' : 'completed' }] };
      if (method === 'thread/items/list') return { data: [] };
      if (method === 'thread/resume') return { thread: { id } };
      if (method === 'turn/start') {
        status = 'active';
        return { turn: { id: 'turn', status: 'inProgress' } };
      }
      if (method === 'thread/settings/update') return {};
      if (method === 'thread/unsubscribe') {
        if (releaseGate) await releaseGate;
        if (releaseError) throw releaseError;
        return { status: 'unsubscribed' };
      }
      throw new Error('Unexpected method ' + method);
    },
  };
  const transport = new DesktopSharedControl('ws://127.0.0.1:12345', '/isolated/official-cli', {
    client,
    inspectService: async () => {
      inspections++;
      if (inspectionGate) await inspectionGate;
      return 'same-verified-owner';
    },
  });
  t.after(() => transport.close());
  return {
    id,
    client,
    transport,
    calls,
    releases: () => calls.filter((c) => c.method === 'thread/unsubscribe').length,
    setStatus: (value) => {
      status = value;
    },
    setReleaseGate: (value) => {
      releaseGate = value;
    },
    setReleaseError: (value) => {
      releaseError = value;
    },
    setInspectionGate: (value) => {
      inspectionGate = value;
    },
    setLoaded: (value) => {
      loaded = value;
    },
    inspections: () => inspections,
    settings: () =>
      transport.command(id, 'thread-follower-update-thread-settings', {
        settings: { model: 'existing-model' },
      }),
    start: () =>
      transport.command(id, 'thread-follower-start-turn', {
        turnStart: { request: { input: [{ type: 'text', text: 'synthetic' }] } },
      }),
    completed: () => {
      status = 'idle';
      client.onEvent('turn/completed', { threadId: id, turn: { id: 'turn', status: 'completed' } });
    },
  };
}

test('idle settings commands release only our exact thread subscription without replacing MCP config', async (t) => {
  const f = fixture(t);
  await f.transport.connect();
  await f.settings();
  await until(() => f.releases() === 1);
  await tick();
  assert.deepEqual(f.calls.find((c) => c.method === 'thread/unsubscribe').params, {
    threadId: f.id,
  });
  assert.deepEqual(f.calls.find((c) => c.method === 'thread/resume').params, {
    threadId: f.id,
    excludeTurns: true,
  });
  await f.settings();
  await until(() => f.releases() === 2);
  assert.equal(f.calls.filter((c) => c.method === 'thread/resume').length, 2);
  assert.equal(
    f.calls.some((c) => c.method === 'thread/stop' || c.method === 'config/mcpServer/reload'),
    false,
  );
});

test('a running turn retains its subscription until authoritative completion and idle read', async (t) => {
  const f = fixture(t);
  await f.transport.connect();
  await f.start();
  await f.transport.follow(f.id, 1500, true);
  await tick();
  assert.equal(f.releases(), 0);
  f.completed();
  await until(() => f.releases() === 1);
  assert.equal(f.calls.filter((c) => c.method === 'turn/start').length, 1);
});

test('idle release waits for pending command ownership and an in-flight release fences reacquisition', async (t) => {
  const f = fixture(t);
  let release;
  f.setReleaseGate(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await f.transport.connect();
  await f.settings();
  await until(() => f.releases() === 1);
  const sending = f.start();
  await tick();
  assert.equal(
    f.calls.some((c) => c.method === 'turn/start'),
    false,
  );
  release();
  await sending;
  assert.equal(f.calls.filter((c) => c.method === 'thread/resume').length, 2);
  await f.transport.follow(f.id, 1500, true);
  await tick();
  assert.equal(f.releases(), 1);
});

test('a pending approval prevents idle release and completion never replays the model input', async (t) => {
  const f = fixture(t);
  await f.transport.connect();
  await f.start();
  f.client.onRequest('approval', 'item/commandExecution/requestApproval', {
    threadId: f.id,
    turnId: 'turn',
  });
  f.completed();
  await f.transport.follow(f.id, 1500, true);
  await tick();
  assert.equal(f.releases(), 0);
  f.client.onEvent('serverRequest/resolved', { threadId: f.id, requestId: 'approval' });
  await f.transport.follow(f.id, 1500, true);
  await until(() => f.releases() === 1);
  assert.equal(f.calls.filter((c) => c.method === 'turn/start').length, 1);
});

test('unknown unsubscribe outcomes preserve attachment for reconciliation; unsupported old engines retain chat', async (t) => {
  const f = fixture(t);
  f.setReleaseError(new Error('isolated lost unsubscribe result'));
  await f.transport.connect();
  await f.settings();
  await until(() => f.releases() >= 1);
  await tick();
  const beforeUnsupported = f.releases();
  f.setReleaseError(new CodexRejection('unsupported', -32601));
  await f.transport.follow(f.id, 1500, true);
  await until(() => f.releases() > beforeUnsupported);
  await tick();
  const afterUnsupported = f.releases();
  await f.settings();
  await tick();
  assert.equal(f.releases(), afterUnsupported);
  assert.equal(f.transport.ready, true);
  assert.equal(f.calls.filter((c) => c.method === 'thread/resume').length, 2);
});

test('close fences a queued command behind release without writing to a replacement connection', async (t) => {
  const f = fixture(t);
  let release;
  f.setReleaseGate(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  await f.transport.connect();
  await f.settings();
  await until(() => f.releases() === 1);
  const sending = f.start();
  f.transport.close();
  await f.transport.connect();
  release();
  await assert.rejects(sending, /connection changed/i);
  assert.equal(
    f.calls.some((c) => c.method === 'turn/start'),
    false,
  );
});
