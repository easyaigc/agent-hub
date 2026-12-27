import { interactionSequence } from './antigravity-approval-fixture.mjs';
import {
  approval,
  interaction,
  waiting,
} from '../../apps/host-agent/dist/antigravity/interaction.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { installAndroidApkIfNeeded } from './android-install-if-needed.mjs';

function readBody(req, limit = 128 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        rejectBody(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

function shaHex(seed) {
  let out = '';
  while (out.length < 64) {
    out += Buffer.from(seed + out).toString('hex');
  }
  return out.slice(0, 64).replace(/[^a-f0-9]/g, 'a');
}

const serial = process.env.ANDROID_SERIAL || '';
const allowPhysical = process.env.ALLOW_PHYSICAL_ANDROID === '1';
assert(
  /^emulator-[0-9]{4,5}$/.test(serial) || (allowPhysical && /^[A-Za-z0-9._:-]+$/.test(serial)),
  `Set ANDROID_SERIAL=emulator-... (or ALLOW_PHYSICAL_ANDROID=1 with authorized serial, got "${serial}")`,
);

const toolchain = JSON.parse(readFileSync('.local/mobile-toolchain.json', 'utf8'));
const adb = resolve(toolchain.androidSdk, 'platform-tools/adb');
const pkg = 'com.easyai.agenthub.android.acceptance';

const authToken = 'agy-acceptance-token-' + randomUUID();
const hostId = 'host-agy-' + randomUUID();
const legacyHostId = 'host-agy-legacy-' + randomUUID();
const workspaceId = shaHex('ws-' + hostId);
const runtimeIdCodex = shaHex('codex-' + hostId);
const runtimeIdAgy = shaHex('agy-' + hostId);
const legacyWorkspaceId = shaHex('ws-' + legacyHostId);
const legacyRuntimeIdCodex = shaHex('codex-' + legacyHostId);
const legacyRuntimeIdAgy = shaHex('agy-' + legacyHostId);

const codexTarget = {
  agentId: 'codex',
  hostId,
  workspaceId,
  runtimeId: runtimeIdCodex,
};
const agyTarget = {
  agentId: 'antigravity',
  hostId,
  workspaceId,
  runtimeId: runtimeIdAgy,
};
const legacyCodexTarget = {
  agentId: 'codex',
  hostId: legacyHostId,
  workspaceId: legacyWorkspaceId,
  runtimeId: legacyRuntimeIdCodex,
};
const legacyAgyTarget = {
  agentId: 'antigravity',
  hostId: legacyHostId,
  workspaceId: legacyWorkspaceId,
  runtimeId: legacyRuntimeIdAgy,
};

const projectAlpha = 'proj-alpha';
const projectBeta = 'proj-beta';
const convAlpha = randomUUID();
const convBeta = randomUUID();
const convGamma = randomUUID();
const legacyConv = randomUUID();
const codexThreadId = randomUUID();

const conversations = [
  {
    id: convAlpha,
    title: 'Alpha Task',
    summary: 'Inspecting alpha state',
    projectId: projectAlpha,
    runState: 'RUN_STATE_IDLE',
    archived: false,
    updateTime: new Date().toISOString(),
  },
  {
    id: convBeta,
    title: 'Beta Task',
    summary: 'Shared chat target',
    projectId: projectBeta,
    runState: 'RUN_STATE_IDLE',
    archived: false,
    updateTime: new Date(Date.now() - 10_000).toISOString(),
  },
  {
    id: convGamma,
    title: 'Gamma Running Queue',
    summary: 'Running queue steer stop task',
    projectId: projectBeta,
    runState: 'RUN_STATE_RUNNING',
    archived: false,
    updateTime: new Date(Date.now() - 5_000).toISOString(),
  },
];

const histories = {
  [convAlpha]: [
    ...Array.from({ length: 177 }, (_, index) => ({
      id: `alpha-hist-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      kind: index % 2 === 0 ? 'userMessage' : 'agentMessage',
      text: `Alpha history item ${index}`,
      status: 'completed',
      files: [],
    })),
    {
      id: 'alpha-sys-0',
      role: 'assistant',
      kind: 'systemMessage',
      text: 'System instruction header',
      status: 'completed',
      files: [],
    },
    {
      id: 'alpha-u-1',
      role: 'user',
      kind: 'userMessage',
      text: 'Existing alpha prompt',
      status: 'completed',
      files: [],
    },
    {
      id: 'alpha-a-2',
      role: 'assistant',
      kind: 'agentMessage',
      text: 'Existing alpha reply',
      status: 'completed',
      files: [],
    },
  ],
  [convBeta]: [
    {
      id: 'beta-u-1',
      role: 'user',
      kind: 'userMessage',
      text: 'Existing beta prompt',
      status: 'completed',
      files: [],
    },
    {
      id: 'beta-a-2',
      role: 'assistant',
      kind: 'agentMessage',
      text: 'Existing beta reply',
      status: 'completed',
      files: [],
    },
  ],
  [convGamma]: [
    {
      id: 'gamma-u-0',
      role: 'user',
      kind: 'userMessage',
      text: 'Long running desktop task',
      status: 'completed',
      files: [],
    },
  ],
};

const versions = { [convAlpha]: 1, [convBeta]: 1, [convGamma]: 1 };
const activeTurns = { [convGamma]: `agy-turn-${convGamma.slice(0, 8)}-0` };
const queuedByConv = { [convGamma]: [] };
const waiters = new Set();
const questions = interactionSequence(convBeta);
function currentApproval() {
  const active = questions.current();
  if (!active) return null;
  const { runId, ...card } = approval(waiting(convBeta, active), agyTarget);
  return { ...card, turnId: runId };
}
const operations = [];
const recorded = {
  paths: [],
  antigravityPosts: [],
  queueCancels: [],
  queueExecutes: [],
  stops: [],
  legacyHistory404Count: 0,
};

function notifyWaiters(convId) {
  for (const w of waiters) {
    if (w.convId === convId) w.wake();
  }
}

const hostServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/evidence') {
    if (req.headers.authorization !== `Bearer ${authToken}`) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(recorded));
    return;
  }

  if (req.headers.authorization !== `Bearer ${authToken}`) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  recorded.paths.push(url.pathname);
  console.log(
    `[agy-host ${new Date().toISOString().slice(11, 23)}] ${req.method} ${url.pathname}${url.search}`,
  );

  if (req.method === 'GET' && url.pathname === '/v1/workspace') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId,
        name: 'Isolated DEV Mac',
        connectionMode: 'desktop-runtime',
        projects: [
          { id: 'codex-proj', hostId, name: 'codex-manage', roots: ['/tmp/codex-manage'] },
        ],
        threads: [
          {
            id: codexThreadId,
            hostId,
            projectId: 'codex-proj',
            title: 'Codex Regression',
            state: 'idle',
          },
        ],
        nextProjectCursor: null,
        nextThreadCursor: null,
        capabilities: [
          'reply',
          'events',
          'commands:target-bound:v1',
          'antigravity:desktop:v1',
          'antigravity:desktop:v2',
          'antigravity:history:v1',
          'antigravity:queue:v1',
          'antigravity:steer:v1',
          'antigravity:stop:v1',
        ],
        readTarget: codexTarget,
        agentConnectionState: { runtimeConnected: true },
      }),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/history') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId,
        threadId: codexThreadId,
        readTarget: codexTarget,
        messages: [
          {
            id: 'codex-u-1',
            role: 'user',
            kind: 'userMessage',
            text: 'Codex regression prompt',
            status: 'completed',
            files: [],
          },
          {
            id: 'codex-a-1',
            role: 'assistant',
            kind: 'agentMessage',
            text: 'Codex regression reply',
            status: 'completed',
            files: [],
          },
        ],
        nextCursor: null,
        runtime: {
          state: 'idle',
          turnId: null,
          plan: [],
          error: null,
          approvals: [],
          receipts: [],
          canControl: true,
        },
        epoch: 'codex-epoch-1',
        cursor: 1,
      }),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/events') {
    const reqEpoch = url.searchParams.get('epoch') ?? '';
    const reqAfter = Number(url.searchParams.get('after') ?? '0');
    if (reqEpoch !== 'codex-epoch-1' || reqAfter < 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          epoch: 'codex-epoch-1',
          cursor: 1,
          reset: true,
          ready: true,
          events: [],
        }),
      );
      return;
    }
    await new Promise((r) => {
      const t = setTimeout(r, 8_000);
      res.on('close', () => {
        clearTimeout(t);
        r();
      });
    });
    if (!res.writableEnded) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          epoch: 'codex-epoch-1',
          cursor: 1,
          reset: false,
          ready: true,
          events: [],
        }),
      );
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/antigravity') {
    const opFilter = url.searchParams.get('operationId')?.toLowerCase();
    const list = opFilter
      ? operations.filter((o) => o.operationId.toLowerCase() === opFilter)
      : operations.slice(0, 8);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: 1,
        mode: 'machine-v2',
        capabilities: [
          'antigravity:desktop:v1',
          'antigravity:desktop:v2',
          'antigravity:history:v1',
          'generation-settings',
          'antigravity:write:v3',
          'antigravity:effort:v1',
          'antigravity:approvals:v1',
          'antigravity:queue:v1',
          'antigravity:steer:v1',
          'antigravity:stop:v1',
        ],
        target: agyTarget,
        conversationId: null,
        ready: true,
        phase: 'idle',
        pending: false,
        operations: list,
      }),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/antigravity/models') {
    assert.equal(url.searchParams.get('hostId'), hostId);
    assert.deepEqual(JSON.parse(url.searchParams.get('target')), agyTarget);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        models: [{ id: 'flash', name: 'Gemini Flash', isDefault: true, supportedEfforts: [] }],
        effortModels: [
          {
            id: 'gemini-4-carbon',
            name: 'Gemini Carbon',
            isDefault: false,
            supportedEfforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
      }),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/antigravity/conversations') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: 2,
        hostId,
        target: agyTarget,
        mode: 'machine-v2',
        ready: true,
        projects: [
          { id: projectAlpha, name: 'Alpha Workspace', path: '/tmp/alpha' },
          { id: projectBeta, name: 'Beta Workspace', path: '/tmp/beta' },
        ],
        conversations,
      }),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/antigravity/history') {
    assert.equal(
      url.searchParams.get('hostId'),
      hostId,
      'hostId required on /v1/antigravity/history',
    );
    const convId = url.searchParams.get('conversationId') ?? '';
    const conv = conversations.find((c) => c.id === convId);
    const allMessages = histories[convId] ?? [];
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit') ?? '80') || 80));
    const cursorParam = url.searchParams.get('cursor');
    const end = cursorParam
      ? Math.max(0, Math.min(allMessages.length, Number(cursorParam) || 0))
      : allMessages.length;
    const start = Math.max(0, end - limit);
    const messages = allMessages.slice(start, end);
    const nextCursor = start > 0 ? String(start) : null;
    if (cursorParam && convId === convAlpha) {
      recorded.earlierHistoryPages = (recorded.earlierHistoryPages ?? 0) + 1;
    }
    const receipts = (queuedByConv[convId] ?? []).map((item) => ({
      hostId,
      threadId: convId,
      clientMessageId: item.operationId,
      state: 'queued',
      turnId: null,
      error: null,
      text: item.text,
      attachmentIds: [],
      queueSource: 'antigravity-sidecar',
      queuePresent: true,
      canExecuteNow: true,
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: 1,
        hostId,
        target: agyTarget,
        conversationId: convId,
        messages,
        nextCursor,
        turnInProgress: conv?.runState === 'RUN_STATE_RUNNING',
        activeTurnId: conv?.runState === 'RUN_STATE_RUNNING' ? (activeTurns[convId] ?? null) : null,
        receipts,
        approvals: convId === convBeta && questions.current() ? [currentApproval()] : [],
        runState: conv?.runState ?? 'RUN_STATE_IDLE',
      }),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/antigravity/events') {
    assert.equal(
      url.searchParams.get('hostId'),
      hostId,
      'hostId required on /v1/antigravity/events',
    );
    const convId = url.searchParams.get('conversationId') ?? '';
    const after = url.searchParams.get('after');
    let cur = String(versions[convId] ?? 1);
    if (after && after === cur) {
      await new Promise((resolveWait) => {
        const entry = {
          convId,
          wake: () => {
            clearTimeout(timer);
            waiters.delete(entry);
            resolveWait();
          },
        };
        const timer = setTimeout(() => {
          waiters.delete(entry);
          resolveWait();
        }, 12_000);
        waiters.add(entry);
        res.on('close', () => entry.wake());
      });
      cur = String(versions[convId] ?? 1);
    }
    const changed = Boolean(after && cur !== after);
    const conv = conversations.find((c) => c.id === convId);
    if (!res.writableEnded) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 1,
          hostId,
          cursor: cur,
          events: changed
            ? [
                {
                  type: 'history.updated',
                  conversationId: convId,
                  turnInProgress: conv?.runState === 'RUN_STATE_RUNNING',
                  runState: conv?.runState ?? 'RUN_STATE_IDLE',
                },
              ]
            : [],
        }),
      );
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/antigravity/approvals') {
    const body = JSON.parse((await readBody(req)).toString('utf8'));
    const { target, threadId, operationId, approvalId, turnId } = body;
    assert.deepEqual(target, agyTarget);
    assert.equal(threadId, convBeta);
    assert.equal(approvalId, currentApproval().id);
    assert.equal(turnId, currentApproval().turnId);
    await questions.send({
      cascadeId: convBeta,
      interaction: interaction(waiting(convBeta, questions.current()), body),
    });
    versions[convBeta]++;
    notifyWaiters(convBeta);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: 1,
        target,
        threadId,
        operationId,
        approvalId,
        turnId,
        phase: 'confirmed',
        ok: true,
      }),
    );
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/antigravity/queue/cancel') {
    const body = JSON.parse((await readBody(req)).toString('utf8'));
    recorded.queueCancels.push(body);
    const convId = body.threadId;
    const opId = String(body.clientMessageId ?? '').toLowerCase();
    queuedByConv[convId] = (queuedByConv[convId] ?? []).filter((q) => q.operationId !== opId);
    const opRec = operations.find((o) => o.operationId.toLowerCase() === opId);
    if (opRec) {
      opRec.state = 'cancelled';
      opRec.queuePresent = false;
      opRec.canExecuteNow = false;
    }
    versions[convId] = (versions[convId] ?? 1) + 1;
    notifyWaiters(convId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/antigravity/queue/execute') {
    const body = JSON.parse((await readBody(req)).toString('utf8'));
    recorded.queueExecutes.push(body);
    const convId = body.threadId;
    const opId = String(body.clientMessageId ?? '').toLowerCase();
    const list = queuedByConv[convId] ?? [];
    const targetItem = list.find((q) => q.operationId === opId);
    queuedByConv[convId] = list.filter((q) => q.operationId !== opId);
    const opRec = operations.find((o) => o.operationId.toLowerCase() === opId);
    if (opRec) {
      opRec.state = 'running';
      opRec.queuePresent = false;
      opRec.canExecuteNow = false;
    }
    const msgList = histories[convId] ?? (histories[convId] = []);
    if (targetItem) {
      msgList.push({
        id: `agy-user-${opId}`,
        role: 'user',
        kind: 'userMessage',
        text: targetItem.text,
        status: 'completed',
        files: [],
      });
    }
    msgList.push({
      id: `agy-steer-reply-${opId}`,
      role: 'assistant',
      kind: 'agentMessage',
      text: 'Antigravity promoted steer reply',
      status: 'completed',
      files: [],
    });
    activeTurns[convId] = opId;
    versions[convId] = (versions[convId] ?? 1) + 1;
    notifyWaiters(convId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/antigravity/stop') {
    const body = JSON.parse((await readBody(req)).toString('utf8'));
    recorded.stops.push(body);
    const convId = body.threadId;
    const conv = conversations.find((c) => c.id === convId);
    if (conv) conv.runState = 'RUN_STATE_IDLE';
    const msgList = histories[convId] ?? (histories[convId] = []);
    msgList.push({
      id: `agy-stop-${Date.now()}`,
      role: 'assistant',
      kind: 'systemMessage',
      text: '已从手机端请求停止当前任务',
      status: 'completed',
      files: [],
    });
    versions[convId] = (versions[convId] ?? 1) + 1;
    notifyWaiters(convId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pending: true }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/antigravity') {
    const raw = (await readBody(req)).toString('utf8');
    const body = JSON.parse(raw);
    recorded.antigravityPosts.push(body);
    if (recorded.antigravityPosts.length === 1) {
      assert.equal(body.version, 3);
      assert.deepEqual(body.target, agyTarget);
      assert.equal(body.model, 'gemini-4-carbon');
      assert.equal(body.effort, 'high');
      console.log(
        'Verified Antigravity user POST with Gemini Carbon / high on the selected target.',
      );
    }
    const convId = body.conversationId;
    const opId = String(body.operationId).toLowerCase();
    if (body.mode === 'queue') {
      const list = queuedByConv[convId] ?? (queuedByConv[convId] = []);
      if (!list.some((q) => q.operationId === opId)) {
        list.push({ operationId: opId, text: body.text });
      }
      const queuedRec = {
        operationId: opId,
        conversationId: convId,
        state: 'queued',
        queueSource: 'antigravity-sidecar',
        queuePresent: true,
        canExecuteNow: true,
        text: body.text,
        attachmentIds: [],
        completion: null,
      };
      if (!operations.some((o) => o.operationId.toLowerCase() === opId)) {
        operations.unshift(queuedRec);
      }
      versions[convId] = (versions[convId] ?? 1) + 1;
      notifyWaiters(convId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(queuedRec));
      return;
    }
    const opRecord = {
      operationId: opId,
      conversationId: convId,
      state: 'running',
      completion: null,
    };
    operations.unshift(opRecord);
    const conv = conversations.find((c) => c.id === convId);
    if (conv) conv.runState = 'RUN_STATE_RUNNING';

    const msgList = histories[convId] ?? (histories[convId] = []);
    msgList.push({
      id: `user-${opId}`,
      role: body.asUser === true ? 'user' : 'assistant',
      kind: body.asUser === true ? 'userMessage' : 'systemMessage',
      text: body.text,
      status: 'completed',
      files: [],
    });
    versions[convId] = (versions[convId] ?? 1) + 1;
    notifyWaiters(convId);

    const replyToCommand = () => {
      const reply =
        convId === convBeta ? 'Antigravity beta live reply' : 'Antigravity alpha live reply';
      msgList.push({
        id: `reply-${opId}`,
        role: 'assistant',
        kind: 'agentMessage',
        text: reply,
        status: 'completed',
        files: [],
      });
      if (conv) conv.runState = 'RUN_STATE_IDLE';
      opRecord.state = 'completed';
      opRecord.completion = { outcome: 'completed', reply, finishedAt: new Date().toISOString() };
      versions[convId] = (versions[convId] ?? 1) + 1;
      notifyWaiters(convId);
    };
    if (convId === convBeta && questions.index === -1) questions.start(replyToCommand);
    else setTimeout(replyToCommand, 450);

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        operationId: opId,
        conversationId: convId,
        state: 'accepted',
      }),
    );
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

const legacyServer = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.headers.authorization !== `Bearer ${authToken}`) {
    res.writeHead(401).end();
    return;
  }
  if (url.pathname === '/v1/workspace') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId: legacyHostId,
        name: 'Legacy Antigravity Mac',
        connectionMode: 'desktop-runtime',
        projects: [],
        threads: [],
        nextProjectCursor: null,
        nextThreadCursor: null,
        capabilities: ['reply', 'antigravity:desktop:v1'],
        readTarget: legacyCodexTarget,
        agentConnectionState: { runtimeConnected: true },
      }),
    );
    return;
  }
  if (url.pathname === '/v1/antigravity') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: 1,
        mode: 'bound-v1',
        capabilities: ['antigravity:desktop:v1'],
        target: legacyAgyTarget,
        conversationId: legacyConv,
        ready: true,
        phase: 'idle',
        pending: false,
        operations: [
          {
            operationId: randomUUID(),
            conversationId: legacyConv,
            state: 'completed',
            completion: { outcome: 'completed', reply: 'Legacy cached completion reply' },
          },
        ],
      }),
    );
    return;
  }
  if (url.pathname === '/v1/antigravity/history') {
    recorded.legacyHistory404Count += 1;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not supported on legacy host' }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

let port1;
let port2;
try {
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => legacyServer.listen(0, '127.0.0.1', r));
  port1 = hostServer.address().port;
  port2 = legacyServer.address().port;

  execFileSync(adb, ['-s', serial, 'reverse', `tcp:${port1}`, `tcp:${port1}`]);
  execFileSync(adb, ['-s', serial, 'reverse', `tcp:${port2}`, `tcp:${port2}`]);

  const apk = '.build/native/android/outputs/apk/debug/android-debug.apk';
  const testApk =
    '.build/native/android/outputs/apk/androidTest/debug/android-debug-androidTest.apk';
  await installAndroidApkIfNeeded({ adb, serial, packageName: pkg, apk, allowPhysical });
  await installAndroidApkIfNeeded({
    adb,
    serial,
    packageName: `${pkg}.test`,
    apk: testApk,
    allowPhysical,
  });
  execFileSync(adb, ['-s', serial, 'shell', 'pm', 'clear', pkg], { stdio: 'inherit' });

  const instrArgs = [
    '-s',
    serial,
    'shell',
    'am',
    'instrument',
    '-w',
    '-r',
    '-e',
    'class',
    'com.agenthub.android.AntigravitySharedChatAcceptanceTest',
    '-e',
    'antigravitySharedChatAcceptance',
    '1',
    '-e',
    'antigravityEndpoint',
    `http://127.0.0.1:${port1}`,
    '-e',
    'antigravityLegacyEndpoint',
    `http://127.0.0.1:${port2}`,
    '-e',
    'antigravityToken',
    authToken,
    '-e',
    'antigravityHostId',
    hostId,
    '-e',
    'antigravityLegacyHostId',
    legacyHostId,
    '-e',
    'antigravityConvAlpha',
    convAlpha,
    '-e',
    'antigravityConvBeta',
    convBeta,
    '-e',
    'antigravityConvGamma',
    convGamma,
    '-e',
    'antigravityLegacyConv',
    legacyConv,
    '-e',
    'antigravityProjectAlpha',
    projectAlpha,
    '-e',
    'antigravityProjectBeta',
    projectBeta,
    '-e',
    'antigravityCodexThreadId',
    codexThreadId,
    '-e',
    'antigravityEvidenceUrl',
    `http://127.0.0.1:${port1}/evidence`,
    `${pkg}.test/androidx.test.runner.AndroidJUnitRunner`,
  ];

  const child = spawn(adb, instrArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const s of [child.stdout, child.stderr]) {
    s.on('data', (chunk) => {
      const str = chunk.toString();
      output += str;
      process.stdout.write(str);
    });
  }
  const code = await new Promise((resolveCode) => child.on('close', resolveCode));
  assert.equal(code, 0, `am instrument exited with ${code}`);
  assert(output.includes('OK (1 test)'), 'Expected AndroidJUnitRunner OK (1 test)');
  assert(recorded.antigravityPosts.length >= 4);
  assert.equal(recorded.antigravityPosts[0].asUser, true);
  assert.equal('effort' in recorded.antigravityPosts[1], false);
  assert.equal('asUser' in recorded.antigravityPosts[1], false);
  assert(
    recorded.antigravityPosts.some((p) => p.conversationId === convGamma && p.mode === 'queue'),
    'Expected queued post on convGamma',
  );
  assert(
    recorded.queueCancels.some((c) => c.threadId === convGamma),
    'Expected /v1/antigravity/queue/cancel on convGamma',
  );
  assert(
    recorded.queueExecutes.some((e) => e.threadId === convGamma),
    'Expected /v1/antigravity/queue/execute on convGamma',
  );
  assert(
    recorded.stops.some((s) => s.threadId === convGamma),
    'Expected /v1/antigravity/stop on convGamma',
  );
  assert(
    (recorded.earlierHistoryPages ?? 0) >= 2,
    `Expected at least 2 remote earlier-history pages for convAlpha, got ${recorded.earlierHistoryPages ?? 0}`,
  );
  questions.verify();
  assert(recorded.legacyHistory404Count >= 1, 'Expected legacy 404 history fallback to run');
  console.log('\nPASS: Android Antigravity shared chat + queue/steer/stop acceptance verified.', {
    earlierHistoryPages: recorded.earlierHistoryPages,
  });
} finally {
  if (port1) {
    try {
      execFileSync(adb, ['-s', serial, 'reverse', '--remove', `tcp:${port1}`]);
    } catch {
      /* ignore */
    }
  }
  if (port2) {
    try {
      execFileSync(adb, ['-s', serial, 'reverse', '--remove', `tcp:${port2}`]);
    } catch {
      /* ignore */
    }
  }
  await new Promise((r) => hostServer.close(r));
  await new Promise((r) => legacyServer.close(r));
}
