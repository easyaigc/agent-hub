import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyRelayRoute } from '../packages/protocol/dist/relay-transport.js';
import { assertDeviceRouteScope } from '../apps/host-agent/dist/operation-scope.js';
import { putObject, readObject } from '../apps/host-agent/dist/antigravity/bridge.js';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';
import { InteractionWorker } from '../apps/host-agent/dist/antigravity/interaction-worker.js';
import {
  completed,
  interaction,
  waiting,
} from '../apps/host-agent/dist/antigravity/interaction.js';
import { interactionSequence } from './mobile/antigravity-approval-fixture.mjs';

const path = '/v1/antigravity/approvals';
const parent = {
  agentId: 'codex',
  hostId: 'host-test',
  workspaceId: 'workspace',
  runtimeId: 'runtime',
};
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-approval-'));
  const bindingFile = join(root, 'binding.json');
  const directory = join(root, 'bridge');
  const dataRoot = join(root, 'data');
  mkdirSync(dataRoot, { mode: 0o700 });
  putObject(bindingFile, { mode: 'machine-v2', directory, dataRoot });
  const open = () => antigravityDesktop(bindingFile, parent, { hasSubscribers: false });
  let host = open();
  t.after(() => {
    host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const id = randomUUID();
  const { binding, target } = host;
  const owner = Date.now();
  const beat = (handlers = ['approvals'], startedAt = owner) =>
    putObject(join(directory, 'heartbeat.json'), {
      mode: 'machine-v2',
      hasConversationService: true,
      startedAt,
      handlers,
    });
  beat();
  putObject(join(directory, 'conversations.json'), {
    updatedAt: owner,
    conversations: [{ id, runState: 'RUN_STATE_RUNNING' }],
  });
  const call = (name, query = {}, body) =>
    host.respond(
      { method: body ? 'POST' : 'GET', headers: {} },
      new URL(
        'http://localhost/v1/antigravity/' +
          name +
          '?' +
          new URLSearchParams({ hostId: parent.hostId, ...query }),
      ),
      async () => Buffer.from(JSON.stringify(body)),
    );
  const history = () => call('history', { conversationId: id });
  const events = (after) => call('events', { conversationId: id, ...(after ? { after } : {}) });
  const mock = interactionSequence(id);
  mock.start(() => {});
  let sends = 0,
    reads = 0;
  const port = {
    running: async () => true,
    read: async () => {
      reads++;
      return mock.read();
    },
    send: async (payload) => {
      sends++;
      return mock.send(payload);
    },
  };
  const worker = new InteractionWorker(binding, owner, port);
  const observe = () => worker.observe(id, true, String(mock.index), () => 0);
  const payload = async () => {
    const [card] = (await history()).approvals;
    return {
      version: 1,
      hostId: target.hostId,
      target,
      threadId: id,
      turnId: card.turnId,
      approvalId: card.id,
      operationId: randomUUID(),
      decision: card.kind === 'question' ? '' : 'deny',
      answers: card.kind === 'question' ? { q0: ['AH-BLUE'] } : {},
    };
  };
  return {
    id,
    owner,
    directory,
    bindingFile,
    target,
    beat,
    history,
    events,
    observe,
    payload,
    worker,
    port,
    binding,
    mock,
    counts: () => [sends, reads],
    restart() {
      host.close();
      host = open();
    },
    caps: () => host.capabilities,
    post: (input) => call('approvals', {}, input),
    status: (op, threadId = id) =>
      call('approvals', { threadId, operationId: op, target: JSON.stringify(target) }),
  };
}
test('permission scope and relay policy isolate writes and status reads', () => {
  for (const method of ['GET', 'POST']) {
    assert.equal(assertDeviceRouteScope(method, path, ['antigravity']), 'antigravity');
    assert.throws(() => assertDeviceRouteScope(method, path, ['codex']));
    for (const authenticated of [true, false])
      assert.equal(
        classifyRelayRoute(method, path, {
          authenticated,
          networkMode: 'relay',
          transport: 'relay',
        }).allowed,
        authenticated,
      );
  }
  assert.throws(() => assertDeviceRouteScope('POST', '/v1/approvals', ['antigravity']));
});
test('history, cursor and decisions follow the original interaction, including disconnect and restart', async (t) => {
  const f = setup(t);
  f.beat(['chat-actions']);
  assert(!f.caps().includes('antigravity:approvals:v1'));
  assert.equal((await f.history()).approvals, undefined);
  f.beat();
  assert(f.caps().includes('antigravity:approvals:v1'));
  const before = await f.events();
  await f.observe();
  await f.observe();
  assert.deepEqual(f.counts(), [0, 1]);
  const event = await f.events(before.cursor);
  const history = await f.history();
  assert.deepEqual(event.events[0].approvals, history.approvals);
  assert.equal(history.approvals[0].kind, 'question');
  assert.equal(history.runState, 'RUN_STATE_RUNNING');
  assert.equal(JSON.stringify(history.approvals).includes('requestedInteraction'), false);
  const q = await f.payload();
  for (const changes of [
    { target: parent },
    { target: { ...q.target, runtimeId: 'another' } },
    { turnId: randomUUID() },
    { approvalId: randomUUID() },
    { threadId: randomUUID() },
    { operationId: '../../x' },
    { decision: 'approve' },
    { answers: { q0: ['AH-BLUE', 'AH-GREEN'] } },
    { answers: { other: ['AH-BLUE'] } },
    { answers: { q0: ['   '] } },
    { scope: 'all' },
  ]) {
    await assert.rejects(f.post({ ...q, ...changes }), (e) => [400, 409].includes(e.status));
  }
  const dropped = f.post(q);
  const same = f.post(q);
  await assert.rejects(f.post({ ...q, operationId: randomUUID() }), { status: 409 });
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all([f.worker.dispatch(), f.worker.dispatch()]);
  assert.equal((await dropped).phase, 'confirmed');
  assert.equal((await same).ok, true);
  f.restart();
  assert.equal((await f.status(q.operationId)).ok, true);
  await assert.rejects(f.status(q.operationId, randomUUID()), { status: 404 });
  assert.equal((await f.post(q)).ok, true);
  await assert.rejects(f.post({ ...q, answers: { q0: ['AH-GREEN'] } }), { status: 409 });
  assert.equal(f.counts()[0], 1);
  await f.observe();
  assert.equal((await f.events(event.cursor)).events[0].approvals[0].kind, 'permission');
  const p = await f.payload();
  await assert.rejects(f.post({ ...p, decision: 'acceptForSession' }), { status: 400 });
  const denied = f.post(p);
  await new Promise((resolve) => setImmediate(resolve));
  await f.worker.dispatch();
  assert.equal((await denied).phase, 'confirmed');
  assert.deepEqual((await f.history()).approvals, []);
  assert.equal(f.counts()[0], 2);
  f.mock.verify();
});
test('desktop decision wins before claim, and claimed writes are only reconciled after restart', async (t) => {
  const f = setup(t);
  await f.observe();
  const q = await f.payload();
  const submitted = f.post(q);
  await new Promise((resolve) => setImmediate(resolve));
  const dir = join(f.directory, 'approvals', q.operationId);
  const file = join(dir, 'intent.json');
  const intent = readObject(file);
  assert(intent);
  mkdirSync(join(dir, 'claim'));
  const slot = join(f.directory, 'approval-queue', q.approvalId);
  putObject(slot, { ...intent, createdAt: Date.now() - 20000 });
  await f.worker.dispatch();
  assert.equal((await submitted).phase, 'outcome-unknown');
  f.restart();
  assert.equal((await f.post(q)).ok, false);
  assert.equal(f.counts()[0], 0);
  assert.deepEqual(readdirSync(join(f.directory, 'approval-queue')), [q.approvalId]);
  await assert.rejects(f.post({ ...q, operationId: randomUUID() }), { status: 409 });
  // Simulate a late upstream completion with no second write from this worker.
  await f.mock.send({ cascadeId: f.id, interaction: interaction(intent.item, q) });
  putObject(join(dir, 'result.json'), { phase: 'outcome-unknown', at: Date.now() - 5000 });
  await new InteractionWorker(f.binding, f.owner, f.port).dispatch();
  assert.equal((await f.status(q.operationId)).phase, 'confirmed');
  assert.deepEqual(readdirSync(join(f.directory, 'approval-queue')), []);
  assert.equal(f.counts()[0], 0);
  const g = setup(t);
  await g.observe();
  const stale = await g.payload();
  const result = g.post(stale);
  g.port.read = async () => ({ steps: [] });
  await new Promise((resolve) => setImmediate(resolve));
  await g.worker.dispatch();
  assert.equal((await result).phase, 'rejected');
  assert.equal(g.counts()[0], 0);
  assert.equal(existsSync(join(g.directory, 'approvals', stale.operationId, 'claim')), false);
  // A definitive rejection before claim releases the slot for a fresh manual choice.
  assert.equal((await g.post(stale)).phase, 'rejected');
  g.port.read = g.mock.read;
  const retry = g.post({ ...stale, operationId: randomUUID() });
  await new Promise((resolve) => setImmediate(resolve));
  await g.worker.dispatch();
  assert.equal((await retry).phase, 'confirmed');
  assert.equal(g.counts()[0], 1);
  g.beat(['approvals'], g.owner + 1);
  assert.deepEqual((await g.history()).approvals, []);
});
test('mobile text is lossless, unknown interactions stay on the desktop, false may be omitted in proto JSON', () => {
  const id = randomUUID(),
    sequence = interactionSequence(id);
  sequence.start(() => {});
  const s = sequence.current();
  const q = s.requestedInteraction.askQuestion.questions[0];
  q.isMultiSelect = true;
  const item = waiting(id, s);
  const answer = { decision: '', answers: { q0: ['AH-BLUE', 'AH-GREEN', '  Other\n '] } };
  const payload = interaction(item, answer);
  assert.deepEqual(payload.askQuestion.responses[0].selectedOptionIds, ['1', '2']);
  assert.equal(payload.askQuestion.responses[0].writeInResponse, '  Other\n ');
  assert(!waiting(randomUUID(), s));
  assert(!waiting(id, { ...s, status: 'CORTEX_STEP_STATUS_DONE' }));
  assert(!waiting(id, { ...s, requestedInteraction: { unknownAction: {} } }));
  q.options[1].text = q.options[0].text;
  assert(!waiting(id, s));
  const resource = { action: 'command', target: 'printf test' };
  const step = {
    ...s,
    type: 'CORTEX_STEP_TYPE_GENERIC',
    requestedInteraction: { permission: { resource } },
  };
  const permission = waiting(id, step);
  const deny = { decision: 'deny', answers: {} };
  const response = interaction(permission, deny);
  delete response.permission.allow;
  const entry = { request: step.requestedInteraction, response };
  const result = {
    steps: [{ ...step, status: 'CORTEX_STEP_STATUS_ERROR', completedInteractions: [entry] }],
  };
  assert(completed(permission, deny, result));
  assert(!completed(permission, { ...deny, decision: 'approve' }, result));
  const repeat = waiting(id, { ...step, completedInteractions: [entry] });
  assert(!completed(repeat, deny, result));
  const other = { ...entry, request: { permission: { resource, reason: 'another request' } } };
  result.steps[0].completedInteractions.push(other);
  assert(!completed(repeat, deny, result));
  result.steps[0].completedInteractions[1] = entry;
  assert(completed(repeat, deny, result));
  response.permission.scope = 'PERMISSION_SCOPE_WORKSPACE';
  assert(!completed(permission, deny, result));
  step.requestedInteraction.permission.onceCoversTask = true;
  assert(!waiting(id, step));
});

test('a competing worker never resubmits and a late scan cannot resurrect an idle conversation', async (t) => {
  const f = setup(t);
  const old = Promise.withResolvers();
  f.port.read = async () => old.promise;
  const scan = f.observe();
  await f.worker.observe(f.id, false, '', () => 0);
  old.resolve(await f.mock.read());
  await scan;
  assert.deepEqual((await f.history()).approvals, []);
  f.port.read = f.mock.read;
  await f.observe();
  const q = await f.payload();
  const pending = f.post(q);
  await new Promise((resolve) => setImmediate(resolve));
  const contender = new InteractionWorker(f.binding, f.owner, f.port);
  await Promise.all([f.worker.dispatch(), contender.dispatch()]);
  assert.equal(f.counts()[0], 1);
  assert.equal((await pending).phase, 'confirmed');
});

test('production Sidecar discovers a running interaction and verifies a dropped desktop ACK without another write', async (t) => {
  const f = setup(t);
  const csrf = randomUUID();
  const native = interactionSequence(f.id);
  native.start(() => {});
  const conversation = { id: f.id, state: { runState: 'RUN_STATE_RUNNING' } };
  const idle = { id: randomUUID(), state: { runState: 'RUN_STATE_IDLE' } };
  const conversationService = '/product.v1.ConversationService/';
  const ls = '/exa.language_server_pb.LanguageServerService/';
  const writes = [],
    reads = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.method !== 'POST' || req.headers['x-antigravity-csrf-token'] !== csrf) {
      res.writeHead(403);
      res.end();
      return;
    }
    switch (req.url) {
      case conversationService + 'ListConversations':
        return res.end(JSON.stringify({ conversations: [idle, conversation] }));
      case conversationService + 'GetConversation':
        return res.end(JSON.stringify(body.conversationId === f.id ? conversation : idle));
      case ls + 'GetCascadeTrajectorySteps':
        reads.push(body);
        return res.end(JSON.stringify(await native.read()));
      case ls + 'HandleCascadeUserInteraction':
        writes.push(body);
        await native.send(body);
        res.destroy();
        return;
      default:
        res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(
    process.execPath,
    ['apps/host-agent/dist/antigravity/sidecar-entry.js', f.bindingFile],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_DISABLE_AUTO_HOOK: '1',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:' + server.address().port,
        ANTIGRAVITY_CSRF_TOKEN: csrf,
      },
      stdio: 'ignore',
    },
  );
  try {
    const deadline = Date.now() + 15000;
    while (!(await f.history()).approvals?.length && Date.now() < deadline) await delay(100);
    const op = await f.payload();
    assert.equal((await f.post(op)).phase, 'confirmed');
    assert.equal((await f.status(op.operationId)).ok, true);
    assert.equal((await f.post(op)).ok, true);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].interaction.askQuestion.responses[0].selectedOptionIds, ['1']);
    assert(reads.length >= 3);
    assert(reads.every((r) => r.cascadeId === f.id));
    assert.equal(reads.at(-1).stepOffset, 2);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill('SIGTERM');
      await stopped;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
