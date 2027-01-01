import { interactionSequence } from './mobile/antigravity-approval-fixture.mjs';
import { InteractionWorker } from '../apps/host-agent/dist/antigravity/interaction-worker.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';
import {
  chatActionPath,
  chatActionRecords,
  commands,
  ensureAntigravityHookConfigured,
  localBinding,
  putObject,
  readPromoteRecord,
  readStopRequest,
  receipt,
  threadCreations,
} from '../apps/host-agent/dist/antigravity/bridge.js';
import { startDirectDiscovery } from '../apps/host-agent/dist/direct-discovery.js';
import { prepareIsolatedIOSRunner } from './mobile/isolated-ios-runner.mjs';
import { verifyIOSResultDevice } from './mobile/ios-result-device.mjs';

function writePrivateJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

function writeJsonl(file, items) {
  writeFileSync(file, items.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
}

function readBody(req, limit) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

function findSimulatorRuntimeAndType(env) {
  const raw = JSON.parse(
    execFileSync('xcrun', ['simctl', 'list', '-j', 'runtimes', 'devicetypes'], {
      encoding: 'utf8',
      env,
    }),
  );
  const runtime =
    raw.runtimes.find((r) => r.isAvailable && r.identifier.includes('iOS-26')) ??
    raw.runtimes.find((r) => r.isAvailable && r.platform === 'iOS');
  assert.ok(runtime, 'No available iOS Simulator runtime found');
  const deviceType =
    raw.devicetypes.find((d) => d.identifier.includes('iPhone-16-Pro')) ??
    raw.devicetypes.find((d) => d.name.includes('iPhone 16')) ??
    raw.devicetypes.find((d) => d.productFamily === 'iPhone');
  assert.ok(deviceType, 'No available iPhone simulator device type found');
  return { runtimeId: runtime.identifier, deviceTypeId: deviceType.identifier };
}

const developerDir =
  process.env.DEVELOPER_DIR && !process.env.DEVELOPER_DIR.includes('CommandLineTools')
    ? process.env.DEVELOPER_DIR
    : '/Applications/Xcode.app/Contents/Developer';
const env = {
  ...process.env,
  DEVELOPER_DIR: developerDir,
  GRADLE_USER_HOME: process.env.GRADLE_USER_HOME ?? resolve('.local/gradle-home'),
};

const scheduleConsent = process.argv.includes('--schedule-consent');
if (scheduleConsent)
  assert(!process.env.IOS_PHYSICAL_DEVICE_ID?.trim(), 'Consent fixture is simulator-only');
const root = mkdtempSync(join(tmpdir(), 'agy-shared-chat-acceptance-'));
const dataRoot = join(root, 'antigravity-data');
const bridgeDir = join(root, 'antigravity-bridge');
const bindingFile = join(root, 'binding.json');
const resultBundle = resolve('.local', `antigravity-shared-chat-${Date.now()}.xcresult`);

const hostId = '25d82f80-4d26-4e37-a71a-30aa3f5bd8bf';
const projectId = '290f2c50-2271-4a04-9c06-b73b2850d627';
const convAlpha = 'aaaaaaaa-1111-4111-8111-111111111111';
const convBeta = 'bbbbbbbb-2222-4222-8222-222222222222';
const convGamma = 'cccccccc-3333-4333-8333-333333333333';
const codexProjectId = '01a11523-9e46-78a3-b6ff-4ed0229efe3b';
const codexThreadId = '01a265ca-96c6-7f40-af76-0b3383a9abeb';
const authToken = 'isolated-dev-token-antigravity-shared';

const codexTarget = {
  agentId: 'codex',
  hostId,
  workspaceId: 'isolated-ws',
  runtimeId: 'desktop-runtime',
};

const recorded = {
  antigravityPosts: [],
  chatActions: [],
  createdThreads: [],
  queueCancels: [],
  queueExecutes: [],
  stops: [],
  requests: [],
  schedulePosts: [],
};

const projectConfigRoot = join(root, 'config', 'projects');
mkdirSync(join(dataRoot, 'brain', convAlpha, '.system_generated', 'logs'), { recursive: true });
mkdirSync(join(dataRoot, 'brain', convBeta, '.system_generated', 'logs'), { recursive: true });
mkdirSync(join(dataRoot, 'brain', convGamma, '.system_generated', 'logs'), { recursive: true });
mkdirSync(projectConfigRoot, { recursive: true });
mkdirSync(bridgeDir, { recursive: true });
mkdirSync(resolve('.local'), { recursive: true });

writePrivateJson(bindingFile, {
  mode: 'machine-v2',
  directory: bridgeDir,
  dataRoot,
  projectConfigRoot,
});
const owner = Date.now();
function writeHeartbeat() {
  writePrivateJson(join(bridgeDir, 'heartbeat.json'), {
    mode: 'machine-v2',
    startedAt: owner,
    hasConversationService: true,
    handlers: ['thread-creations', 'chat-actions', 'approvals'],
    effortModels: [
      {
        id: 'gemini-4-carbon',
        name: 'Gemini Carbon',
        isDefault: false,
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
    ],
  });
}
writeHeartbeat();
const heartbeatTimer = setInterval(writeHeartbeat, 3_000);
heartbeatTimer.unref();

const conversationsState = [
  {
    id: convBeta,
    title: 'Antigravity Beta',
    summary: 'Beta session ready',
    lastActivityAt: new Date(Date.now() - 2.5 * 86400_000).toISOString(),
    projectId,
    runState: 'RUN_STATE_IDLE',
    updateTime: '2026-12-12T00:01:00Z',
  },
  {
    id: convGamma,
    title: 'Antigravity Running Queue',
    summary: 'Gamma running session for queue/steer/stop',
    projectId,
    runState: 'RUN_STATE_RUNNING',
    updateTime: '2026-12-12T00:00:45Z',
  },
  {
    id: convAlpha,
    title: 'Antigravity Alpha',
    summary: 'Alpha session with existing messages',
    backgroundTaskCount: 2,
    projectId,
    runState: 'RUN_STATE_IDLE',
    updateTime: '2026-12-12T00:00:30Z',
  },
];

const emptyProjectId = randomUUID();

function syncConversationsSnapshot() {
  writePrivateJson(join(bridgeDir, 'conversations.json'), {
    updatedAt: Date.now(),
    projectCompleteness: 'full',
    conversations: conversationsState,
    projects: [
      {
        id: projectId,
        name: 'codex-manage',
        path: '/Users/easyai02/projects/codex-manage',
        roots: ['/Users/easyai02/projects/codex-manage'],
      },
      {
        id: emptyProjectId,
        name: 'docs-empty-project',
        path: '/Users/easyai02/projects/docs-empty-project',
        roots: [
          '/Users/easyai02/projects/docs-empty-project',
          '/Users/easyai02/projects/docs-extra',
        ],
      },
    ],
  });
}
syncConversationsSnapshot();

const alphaSteps = [
  ...Array.from({ length: 176 }, (_, index) => ({
    step_index: index,
    type: index % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
    source: index % 2 === 0 ? 'USER_EXPLICIT' : 'MODEL',
    content: `Alpha history item ${index}`,
  })),
  {
    step_index: 176,
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    content: 'Existing alpha prompt',
  },
  {
    step_index: 177,
    type: 'SYSTEM_MESSAGE',
    source: 'SYSTEM',
    content:
      'Existing alpha sys notice\n\n[Agent Hub operation 99999999-9999-4999-8999-999999999999]',
  },
  {
    step_index: 178,
    type: 'TOOL_CALL',
    tool_name: 'update_steps',
    arguments: JSON.stringify({
      steps: [
        { title: 'Verify Antigravity Plan', status: 'done' },
        { title: 'Check Live Reply', status: 'in_progress' },
      ],
    }),
  },
  {
    step_index: 179,
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    thinking: 'Inspecting alpha state',
    content: 'Existing alpha reply',
  },
];
const betaSteps = [
  { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Existing beta prompt' },
  { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Existing beta reply' },
];
const gammaSteps = [
  {
    step_index: 0,
    type: 'USER_INPUT',
    source: 'USER_EXPLICIT',
    content: '<USER_REQUEST>\nLong running desktop task\n</USER_REQUEST>',
  },
  { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: '' },
];
const stepsByConv = new Map([
  [convAlpha, alphaSteps],
  [convBeta, betaSteps],
  [convGamma, gammaSteps],
]);

writeJsonl(
  join(dataRoot, 'brain', convAlpha, '.system_generated', 'logs', 'transcript.jsonl'),
  alphaSteps,
);
writeJsonl(
  join(dataRoot, 'brain', convBeta, '.system_generated', 'logs', 'transcript.jsonl'),
  betaSteps,
);
writeJsonl(
  join(dataRoot, 'brain', convGamma, '.system_generated', 'logs', 'transcript.jsonl'),
  gammaSteps,
);

const binding = localBinding(bindingFile);
const hookEntry = resolve('apps/host-agent/dist/antigravity/hook-entry.js');
ensureAntigravityHookConfigured(binding, hookEntry, bindingFile);
const questions = interactionSequence(convBeta);
const approvals = new InteractionWorker(binding, owner, {
  ...questions,
  running: async (id) => id === convBeta,
});
const processedOps = new Set();
const processedCreations = new Set();
const processedActions = new Set();

// Simulated live Antigravity sidecar fulfilling accepted commands, thread creations, and chat actions
const sidecarTimer = setInterval(() => {
  void approvals.observe(convBeta, !!questions.current(), String(questions.index), () => 0);
  void approvals.dispatch();
  for (const req of threadCreations(binding)) {
    if (processedCreations.has(req.clientOperationId)) continue;
    processedCreations.add(req.clientOperationId);
    const createdId = randomUUID();
    const nowIso = new Date().toISOString();
    mkdirSync(join(dataRoot, 'brain', createdId, '.system_generated', 'logs'), {
      recursive: true,
    });
    const createdSteps = [];
    stepsByConv.set(createdId, createdSteps);
    writeJsonl(
      join(dataRoot, 'brain', createdId, '.system_generated', 'logs', 'transcript.jsonl'),
      createdSteps,
    );
    const newConv = {
      id: createdId,
      title: 'Antigravity Created',
      summary: '',
      projectId: req.projectId,
      runState: 'RUN_STATE_IDLE',
      createTime: nowIso,
      updateTime: nowIso,
    };
    conversationsState.unshift(newConv);
    syncConversationsSnapshot();
    const threadObj = {
      id: createdId,
      hostId,
      ...(req.projectId ? { projectId: req.projectId } : {}),
      title: 'Antigravity Created',
      state: 'idle',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    recorded.createdThreads.push({
      clientOperationId: req.clientOperationId,
      projectId: req.projectId,
      threadId: createdId,
    });
    putObject(join(bridgeDir, 'thread-creations', req.clientOperationId, 'result.json'), {
      phase: 'confirmed',
      conversation: threadObj,
      error: null,
    });
  }

  for (const act of chatActionRecords(binding)) {
    if (processedActions.has(act.clientOperationId)) continue;
    processedActions.add(act.clientOperationId);
    const conv = conversationsState.find((c) => c.id === act.threadId);
    if (conv) {
      if (act.action === 'pin') conv.pinned = true;
      else if (act.action === 'unpin') conv.pinned = false;
      else if (act.action === 'archive') conv.archived = true;
      else if (act.action === 'unarchive') conv.archived = false;
      else if (act.action === 'rename' && act.title) conv.title = act.title;
      conv.updateTime = new Date().toISOString();
      syncConversationsSnapshot();
    }
    recorded.chatActions.push({
      clientOperationId: act.clientOperationId,
      threadId: act.threadId,
      action: act.action,
      title: act.title ?? null,
    });
    putObject(join(chatActionPath(binding, act.clientOperationId), 'result.json'), {
      phase: 'confirmed',
      error: null,
    });
  }

  // Simulate official PreInvocation/PostInvocation/Stop hook processing on convGamma
  const gammaConv = conversationsState.find((c) => c.id === convGamma);
  if (gammaConv?.runState === 'RUN_STATE_RUNNING') {
    const stopReq = readStopRequest(binding, convGamma);
    if (stopReq && !stopReq.consumed) {
      const postOutRaw = execFileSync(process.execPath, [hookEntry, bindingFile], {
        input: JSON.stringify({
          conversationId: convGamma,
          hookEventName: 'PostInvocation',
          invocationNum: 1,
        }),
        encoding: 'utf8',
      });
      const postOut = JSON.parse(postOutRaw);
      if (postOut.terminationBehavior === 'terminate') {
        const gSteps = stepsByConv.get(convGamma);
        if (postOut.injectSteps?.[0]?.systemMessage?.systemMessage) {
          gSteps.push({
            step_index: gSteps.length,
            type: 'SYSTEM_MESSAGE',
            source: 'SYSTEM_SDK',
            content: postOut.injectSteps[0].systemMessage.systemMessage,
          });
        }
        gSteps.push({
          step_index: gSteps.length,
          type: 'ERROR_MESSAGE',
          source: 'SYSTEM_SDK',
          status: 'DONE',
          content: '',
        });
        writeJsonl(
          join(dataRoot, 'brain', convGamma, '.system_generated', 'logs', 'transcript.jsonl'),
          gSteps,
        );
        execFileSync(process.execPath, [hookEntry, bindingFile], {
          input: JSON.stringify({
            conversationId: convGamma,
            hookEventName: 'Stop',
            fullyIdle: true,
            terminationReason: 'TERMINAL_CUSTOM_HOOK',
          }),
          encoding: 'utf8',
        });
        gammaConv.runState = 'RUN_STATE_IDLE';
        gammaConv.updateTime = new Date().toISOString();
        syncConversationsSnapshot();
      }
    } else {
      const hasSteerOrPromote = commands(binding).some((cmd) => {
        if (cmd.conversationId !== convGamma) return false;
        const r = receipt(binding, cmd);
        if (r.completion || r.state === 'running' || r.state === 'submitting') return false;
        return cmd.mode === 'steer' || Boolean(readPromoteRecord(binding, cmd.operationId));
      });
      if (hasSteerOrPromote) {
        const preOutRaw = execFileSync(process.execPath, [hookEntry, bindingFile], {
          input: JSON.stringify({
            conversationId: convGamma,
            hookEventName: 'PreInvocation',
            invocationNum: 1,
          }),
          encoding: 'utf8',
        });
        const preOut = JSON.parse(preOutRaw);
        const injectedMsg = preOut.injectSteps?.[0]?.userMessage;
        if (typeof injectedMsg === 'string' && injectedMsg.length > 0) {
          const gSteps = stepsByConv.get(convGamma);
          gSteps.push({
            step_index: gSteps.length,
            type: 'USER_INPUT',
            source: 'SYSTEM_SDK',
            content: `<USER_REQUEST>\n${injectedMsg}\n</USER_REQUEST>`,
          });
          gSteps.push({
            step_index: gSteps.length,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            status: 'DONE',
            content: 'Antigravity promoted steer reply',
          });
          writeJsonl(
            join(dataRoot, 'brain', convGamma, '.system_generated', 'logs', 'transcript.jsonl'),
            gSteps,
          );
          gammaConv.updateTime = new Date().toISOString();
          syncConversationsSnapshot();
        }
      }
    }
  }

  for (const cmd of commands(binding)) {
    const rec = receipt(binding, cmd);
    if (rec.completion || processedOps.has(cmd.operationId)) continue;
    // Leave queued/steer items on running conversations to queue/hook handlers
    const conv = conversationsState.find((c) => c.id === cmd.conversationId);
    if (conv?.runState === 'RUN_STATE_RUNNING') continue;
    if (rec.state === 'queued' && conv?.runState !== 'RUN_STATE_IDLE') continue;
    processedOps.add(cmd.operationId);
    const opDir = join(bridgeDir, 'operations', cmd.operationId);
    putObject(join(opDir, 'started.json'), { at: Date.now() });
    if (conv) {
      conv.runState = 'RUN_STATE_RUNNING';
      conv.updateTime = new Date().toISOString();
      syncConversationsSnapshot();
    }
    let targetSteps = stepsByConv.get(cmd.conversationId);
    if (!targetSteps) {
      targetSteps = [];
      stepsByConv.set(cmd.conversationId, targetSteps);
    }
    targetSteps.push({
      step_index: targetSteps.length,
      type: cmd.asUser === false ? 'SYSTEM_MESSAGE' : 'USER_INPUT',
      source: cmd.asUser === false ? 'SYSTEM' : 'USER_EXPLICIT',
      content: `${cmd.text}\n\n[Agent Hub operation ${cmd.operationId}]`,
    });
    writeJsonl(
      join(dataRoot, 'brain', cmd.conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
      targetSteps,
    );
    const replyToCommand = () => {
      const reply =
        cmd.conversationId === convBeta
          ? 'Antigravity beta live reply'
          : cmd.conversationId === convAlpha
            ? 'Antigravity alpha live reply'
            : 'Antigravity created live reply';
      targetSteps.push({
        step_index: targetSteps.length,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: reply,
      });
      writeJsonl(
        join(
          dataRoot,
          'brain',
          cmd.conversationId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        ),
        targetSteps,
      );
      if (conv) {
        conv.runState = 'RUN_STATE_IDLE';
        conv.updateTime = new Date().toISOString();
        syncConversationsSnapshot();
      }
      putObject(join(opDir, 'completion.json'), {
        outcome: 'completed',
        reply,
        finishedAt: new Date().toISOString(),
      });
    };
    if (cmd.conversationId === convBeta && questions.index === -1) questions.start(replyToCommand);
    else setTimeout(replyToCommand, 650);
  }
}, 200);
sidecarTimer.unref();

const agyRouter = antigravityDesktop(bindingFile, codexTarget, {
  hasSubscribers: false,
  publish: async () => {},
});

const hostServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/fixture') {
    const port = hostServer.address().port;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        endpoint: `http://127.0.0.1:${port}`,
        token: authToken,
        hostId,
        convAlpha,
        convBeta,
        convGamma,
        projectId,
        emptyProjectId,
        codexThreadId,
        evidenceUrl: `http://127.0.0.1:${port}/evidence`,
      }),
    );
    return;
  }
  if (url.pathname === '/evidence') {
    res.setHeader('cache-control', 'no-store');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(recorded));
    return;
  }
  if (url.pathname === '/health' || url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, hostId, capabilities: ['health'] }));
    return;
  }
  if (req.headers.authorization !== `Bearer ${authToken}`) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  if (scheduleConsent && url.pathname.startsWith('/v1/scheduled-tasks')) {
    assert.equal(url.searchParams.get('hostId'), hostId);
    const now = new Date().toISOString();
    const base = { hostId, hostName: 'Synthetic Host', checkedAt: now };
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    if (req.method === 'POST') {
      const body = JSON.parse(await readBody(req, 1024 * 1024));
      recorded.schedulePosts.push({ path: url.pathname, agent: body.agent, prompt: body.prompt });
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 'Synthetic fixture rejection; no task scheduled' }));
    } else if (url.pathname === '/v1/scheduled-tasks/calendar') {
      res.end(JSON.stringify({ ...base, range: 'day', from: now, to: now, blocks: [] }));
    } else {
      res.end(
        JSON.stringify({
          ...base,
          engineState: 'running',
          summary: {
            total: 0,
            enabled: 0,
            running: 0,
            waiting: 0,
            paused: 0,
            failed: 0,
            idleUnreported: 0,
          },
          tasks: [],
        }),
      );
    }
    return;
  }

  recorded.requests.push({ method: req.method, path: url.pathname, query: url.search });
  console.log(`[acceptance-host] ${req.method} ${url.pathname}${url.search}`);

  if (url.pathname.startsWith('/v1/antigravity')) {
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const bufferedBody = async (incoming, limit) => {
      const buf = await readBody(incoming, limit);
      if (incoming.method === 'POST') {
        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          if (url.pathname === '/v1/antigravity') {
            recorded.antigravityPosts.push(parsed);
            console.log('[acceptance-host] POST /v1/antigravity body:', JSON.stringify(parsed));
          } else if (url.pathname === '/v1/antigravity/queue/cancel') {
            recorded.queueCancels.push(parsed);
          } else if (url.pathname === '/v1/antigravity/queue/execute') {
            recorded.queueExecutes.push(parsed);
          } else if (url.pathname === '/v1/antigravity/stop') {
            recorded.stops.push(parsed);
          }
        } catch {
          /* ignore */
        }
      }
      return buf;
    };
    try {
      const result = await agyRouter.respond(req, url, bufferedBody, ac.signal);
      if (url.pathname === '/v1/antigravity/history' && Array.isArray(result?.messages)) {
        if (
          url.searchParams.get('conversationId') === convAlpha &&
          url.searchParams.get('cursor')
        ) {
          recorded.earlierHistoryPages = (recorded.earlierHistoryPages ?? 0) + 1;
        }
        console.log(
          '[acceptance-host] history messages:',
          result.messages.length,
          'nextCursor:',
          result.nextCursor ?? null,
        );
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(err.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/workspace') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId,
        name: 'Isolated DEV Mac',
        connectionMode: 'desktop-runtime',
        projects: [
          { id: codexProjectId, hostId, name: 'codex-manage', roots: ['/tmp/codex-manage'] },
        ],
        threads: [
          {
            id: codexThreadId,
            hostId,
            projectId: codexProjectId,
            title: 'Codex Regression',
            state: 'idle',
          },
        ],
        nextProjectCursor: null,
        nextThreadCursor: null,
        capabilities: [
          'reply',
          'events',
          ...agyRouter.capabilities.filter((cap) => cap.startsWith('antigravity:')),
        ],
        clientType: { id: 'codex', name: 'Codex' },
        readTarget: codexTarget,
      }),
    );
    return;
  }

  const codexHistorySnapshot = {
    readTarget: codexTarget,
    hostId,
    threadId: codexThreadId,
    messages: [
      {
        id: 'codex-u-1',
        role: 'user',
        kind: 'userMessage',
        text: 'Codex regression prompt',
        files: [],
        status: 'completed',
      },
      {
        id: 'codex-a-1',
        role: 'assistant',
        kind: 'agentMessage',
        text: 'Codex regression reply',
        files: [],
        status: 'completed',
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
  };

  if (req.method === 'GET' && url.pathname === '/v1/voice/readiness') {
    const rawTarget = url.searchParams.get('target');
    if (rawTarget) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 1,
          target: agyRouter.target,
          providerId: 'antigravity-native',
          readiness: {
            hostId,
            available: false,
            reason: 'Antigravity 桌面原生听写尚未开放 Sidecar 接口，请使用手机本地听写。',
            maxBytes: 12 * 1024 * 1024,
            maxDurationMs: 300_000,
          },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId,
        available: false,
        reason: 'Isolated acceptance host',
        maxBytes: 12 * 1024 * 1024,
        maxDurationMs: 300_000,
      }),
    );
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/history') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(codexHistorySnapshot));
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
          events: [{ threadId: codexThreadId, snapshot: codexHistorySnapshot }],
        }),
      );
      return;
    }
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    await new Promise((resolveWait) => {
      const t = setTimeout(resolveWait, 15_000);
      ac.signal.addEventListener('abort', () => {
        clearTimeout(t);
        resolveWait();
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

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

const physicalDeviceId = process.env.IOS_PHYSICAL_DEVICE_ID?.trim() || '';
const runCmd = (command, args) =>
  execFileSync(command, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function listDeviceAppBundles(deviceId) {
  const appsJsonPath = join(root, `apps-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  runCmd('xcrun', [
    'devicectl',
    'device',
    'info',
    'apps',
    '--device',
    deviceId,
    '--json-output',
    appsJsonPath,
  ]);
  const parsed = JSON.parse(execFileSync('cat', [appsJsonPath], { encoding: 'utf8' }));
  return (parsed.result?.apps ?? []).map((item) => item.bundleIdentifier).filter(Boolean);
}

function uninstallAndVerify(deviceId, targetBundles) {
  const installed = new Set(listDeviceAppBundles(deviceId));
  const toRemove = targetBundles.filter((id) => id && installed.has(id));
  for (const id of toRemove) {
    console.log(`[physical-device] uninstalling ${id} from ${deviceId}`);
    runCmd('xcrun', ['devicectl', 'device', 'uninstall', 'app', '--device', deviceId, id]);
  }
  if (toRemove.length > 0) {
    const remaining = new Set(listDeviceAppBundles(deviceId));
    for (const id of toRemove) {
      assert.equal(remaining.has(id), false, `Expected ${id} to be uninstalled before proceeding`);
    }
  }
}

function runXcode(args, extraEnv = {}) {
  return new Promise((resolveCode) => {
    const child = spawn('xcodebuild', args, {
      stdio: 'inherit',
      env: { ...env, ...extraEnv },
    });
    child.on('exit', (code) => resolveCode(code ?? 1));
  });
}

async function runSimulator(port, test) {
  const fixtureUrl = `http://127.0.0.1:${port}/fixture`;
  const { runtimeId, deviceTypeId } = findSimulatorRuntimeAndType(env);
  const simName = `agy-shared-chat-${Date.now()}`;
  simId = execFileSync('xcrun', ['simctl', 'create', simName, deviceTypeId, runtimeId], {
    encoding: 'utf8',
    env,
  }).trim();
  execFileSync('xcrun', ['simctl', 'boot', simId], { stdio: 'inherit', env });

  return runXcode(
    [
      '-project',
      'apps/ios/CodexManage.xcodeproj',
      '-scheme',
      'CodexManage',
      '-destination',
      `platform=iOS Simulator,id=${simId}`,
      '-derivedDataPath',
      scheduleConsent ? '.build/consent-sim' : '.build/ios',
      '-resultBundlePath',
      resultBundle,
      'ONLY_ACTIVE_ARCH=YES',
      'CODE_SIGNING_ALLOWED=YES',
      'CODE_SIGN_IDENTITY=-',
      `-only-testing:CodexManageUITests/${test}`,
      'test',
    ],
    { TEST_RUNNER_ANTIGRAVITY_SHARED_CHAT_FIXTURE: fixtureUrl },
  );
}

let simId;
let direct;
let installedPhysicalBundleId;
let installedPhysicalRunnerBundleId;
try {
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  const port = hostServer.address().port;

  if (physicalDeviceId) {
    const detailsPath = join(root, 'device.json');
    runCmd('xcrun', [
      'devicectl',
      'device',
      'info',
      'details',
      '--device',
      physicalDeviceId,
      '--json-output',
      detailsPath,
    ]);
    const details = JSON.parse(await readFile(detailsPath, 'utf8')).result;
    assert.equal(details.hardwareProperties.reality, 'physical');
    assert.equal(details.hardwareProperties.marketingName, 'iPhone 15 Pro Max');
    assert.equal(details.connectionProperties.pairingState, 'paired');

    // Clean any leftover acceptance builds from earlier runs before installing new one.
    const existingBundles = listDeviceAppBundles(physicalDeviceId).filter((id) =>
      id.startsWith('com.easyai.agenthub.antigravitychat.'),
    );
    uninstallAndVerify(physicalDeviceId, existingBundles);

    const nonce = randomUUID().slice(0, 8);
    const bundleId = `com.easyai.agenthub.antigravitychat.${nonce}`;
    installedPhysicalBundleId = bundleId;

    const sourceDir = join(root, 'source');
    await mkdir(sourceDir, { recursive: true, mode: 0o700 });
    const tracked = runCmd('git', [
      'ls-files',
      '-co',
      '--exclude-standard',
      'apps/ios',
      'apps/android',
      'packages/mobile-core',
      'packages/protocol',
      'scripts/mobile',
      'gradle',
      'gradlew',
      'gradle.properties',
      'settings.gradle.kts',
      'build.gradle.kts',
    ])
      .trim()
      .split('\n')
      .filter(Boolean);
    for (const file of [...new Set(tracked)].sort()) {
      await mkdir(dirname(join(sourceDir, file)), { recursive: true });
      await cp(file, join(sourceDir, file));
    }
    if (existsSync('.local/mobile-toolchain.json')) {
      await mkdir(join(sourceDir, '.local'), { recursive: true });
      await cp('.local/mobile-toolchain.json', join(sourceDir, '.local/mobile-toolchain.json'));
    }
    const project = join(sourceDir, 'apps/ios/CodexManage.xcodeproj');
    const pbx = join(project, 'project.pbxproj');
    const config = JSON.parse(runCmd('plutil', ['-convert', 'json', '-o', '-', pbx]));
    for (const value of Object.values(config.objects)) {
      for (const target of Object.values(value.attributes?.TargetAttributes ?? {})) {
        target.SystemCapabilities = {};
      }
      for (const key of Object.keys(value.buildSettings ?? {})) {
        if (key.startsWith('CODE_SIGN_ENTITLEMENTS') || key.startsWith('PROVISIONING_PROFILE')) {
          delete value.buildSettings[key];
        }
      }
    }
    await writeFile(pbx, JSON.stringify(config));
    runCmd('plutil', ['-convert', 'xml1', pbx]);

    const destination = `platform=iOS,id=${physicalDeviceId}`;
    const buildCode = await runXcode([
      '-project',
      project,
      '-scheme',
      'CodexManage',
      '-destination',
      destination,
      '-derivedDataPath',
      join(root, 'derived'),
      '-parallel-testing-enabled',
      'NO',
      `NOTIFICATION_APP_BUNDLE_ID=${bundleId}`,
      'build-for-testing',
    ]);
    assert.equal(buildCode, 0, 'xcodebuild build-for-testing failed for physical device');

    const products = join(root, 'derived/Build/Products');
    const templateName = (await readdir(products)).find((name) => name.endsWith('.xctestrun'));
    assert.ok(templateName, 'Missing .xctestrun after build-for-testing');
    const runner = await prepareIsolatedIOSRunner({
      template: join(products, templateName),
      directory: join(root, 'runner'),
      expectedAppBundleId: bundleId,
    });
    installedPhysicalRunnerBundleId = runner.receipt.bundleId;

    direct = await startDirectDiscovery({
      directory: join(root, 'tls'),
      name: 'Isolated DEV Mac',
      token: authToken,
      target: () => codexTarget,
      peers: async () => [],
      handler: async (req, res) => {
        hostServer.emit('request', req, res);
      },
      port: 0,
    });
    const descriptor = direct.descriptor();
    const lanEndpoint = descriptor.endpointHints.find(
      (hint) => hint.networkKind === 'lan',
    )?.endpoint;
    assert.ok(lanEndpoint, 'Require an active LAN TLS listener for physical iPhone');
    const offer = {
      ...descriptor,
      endpoints: [lanEndpoint],
      endpointHints: descriptor.endpointHints.filter((hint) => hint.endpoint === lanEndpoint),
      token: authToken,
    };
    const pairingUri =
      'codex-host://pair?descriptor=' + Buffer.from(JSON.stringify(offer)).toString('base64url');

    const fixturePayload = {
      pairingUri,
      bundleId,
      hostId,
      convAlpha,
      convBeta,
      projectId,
      emptyProjectId,
      codexThreadId,
    };
    const xc = JSON.parse(runCmd('plutil', ['-convert', 'json', '-o', '-', runner.template]));
    const uiTarget = Object.values(xc).find((v) => v?.IsUITestBundle);
    assert.ok(uiTarget, 'Missing UI test target in xctestrun');
    uiTarget.EnvironmentVariables = {
      ...uiTarget.EnvironmentVariables,
      ANTIGRAVITY_SHARED_CHAT_FIXTURE_JSON: JSON.stringify(fixturePayload),
    };
    await writeFile(runner.template, JSON.stringify(xc), { mode: 0o600 });
    runCmd('plutil', ['-convert', 'xml1', runner.template]);

    const appPath = uiTarget.UITargetAppPath.replaceAll('__TESTROOT__', dirname(runner.template));
    const appInfo = JSON.parse(
      runCmd('plutil', ['-convert', 'json', '-o', '-', join(appPath, 'Info.plist')]),
    );
    assert.equal(appInfo.CFBundleIdentifier, bundleId);

    runCmd('xcrun', [
      'devicectl',
      'device',
      'install',
      'app',
      '--device',
      physicalDeviceId,
      '--json-output',
      join(root, 'install.json'),
      appPath,
    ]);

    const testExitCode = await runXcode([
      'test-without-building',
      '-xctestrun',
      runner.template,
      '-destination',
      destination,
      '-parallel-testing-enabled',
      'NO',
      '-collect-test-diagnostics',
      'never',
      '-resultBundlePath',
      resultBundle,
      '-only-testing:CodexManageUITests/AntigravitySharedChatUITests/testAntigravitySharedChatSwitchSendAndCodexRegression',
    ]);
    assert.equal(testExitCode, 0, 'Physical iPhone AntigravitySharedChatUITests failed');

    const summary = JSON.parse(
      runCmd('xcrun', [
        'xcresulttool',
        'get',
        'test-results',
        'summary',
        '--path',
        resultBundle,
        '--format',
        'json',
      ]),
    );
    const verifiedDevice = verifyIOSResultDevice(summary, physicalDeviceId);
    assert.equal(summary.failedTests, 0);
    assert.equal(summary.passedTests, 1);

    const matchedPost = recorded.antigravityPosts.find(
      (p) =>
        p.conversationId === convBeta &&
        typeof p.text === 'string' &&
        p.text.includes('Antigravity'),
    );
    assert.ok(matchedPost, 'Expected Host to record Antigravity send request from physical iPhone');
    assert.equal(matchedPost.version, 3);
    assert.equal(matchedPost.target?.agentId, 'antigravity');
    assert.equal(matchedPost.action, 'send');
    assert.equal(matchedPost.asUser, true);
    assert.equal(matchedPost.model, 'gemini-4-carbon');
    assert.equal(matchedPost.effort, 'high');
    assert.ok(
      recorded.chatActions.some((a) => a.threadId === convBeta && a.action === 'pin'),
      'Expected Host to record Antigravity pin action from physical iPhone',
    );
    assert.ok(
      recorded.chatActions.some(
        (a) =>
          a.threadId === convBeta &&
          a.action === 'rename' &&
          typeof a.title === 'string' &&
          a.title.toLowerCase().includes('renamed'),
      ),
      `Expected Host to record Antigravity rename action from physical iPhone; got ${JSON.stringify(recorded.chatActions)}`,
    );
    assert.ok(
      recorded.createdThreads.some((t) => t.projectId === projectId),
      'Expected Host to record Antigravity empty thread creation from physical iPhone',
    );
    const createdThread = recorded.createdThreads.find((t) => t.projectId === projectId);
    assert.ok(
      recorded.chatActions.some(
        (a) => a.threadId === createdThread.threadId && a.action === 'archive',
      ),
      'Expected Host to record Antigravity archive action from physical iPhone',
    );
    assert.ok(
      recorded.requests.some((r) => r.path === '/v1/antigravity/models'),
      'Expected Host to record /v1/antigravity/models request',
    );
    assert.ok(
      recorded.requests.some((r) => r.path === '/v1/antigravity/search-history'),
      'Expected Host to record /v1/antigravity/search-history request',
    );
    assert.ok(
      recorded.requests.some(
        (r) => r.path === '/v1/voice/readiness' && r.query.includes('target='),
      ),
      'Expected Host to record target-bound /v1/voice/readiness request',
    );

    console.log('Antigravity shared chat PHYSICAL iPhone acceptance PASSED:', {
      device: verifiedDevice,
      bundleId,
      runnerBundleId: installedPhysicalRunnerBundleId,
      transport: 'pinned-LAN-HTTPS',
      lanEndpoint,
      antigravityPosts: recorded.antigravityPosts,
      chatActions: recorded.chatActions,
      createdThreads: recorded.createdThreads,
    });
  } else if (scheduleConsent) {
    const code = await runSimulator(port, 'ScheduledTasksUITests/testScheduleConsentLoopback');
    assert.equal(code, 0, 'Scheduled task consent UI test failed');
    assert.deepEqual(recorded.schedulePosts, [
      { path: '/v1/scheduled-tasks', agent: 'antigravity', prompt: '[synthetic schedule marker]' },
    ]);
    console.log('Scheduled task consent passed: one explicit save, no scheduled execution.');
  } else {
    const testExitCode = await runSimulator(
      port,
      'AntigravitySharedChatUITests/testAntigravitySharedChatSwitchSendAndCodexRegression',
    );
    assert.equal(testExitCode, 0, 'xcodebuild AntigravitySharedChatUITests failed');
    const matchedPost = recorded.antigravityPosts.find(
      (p) =>
        p.conversationId === convBeta &&
        typeof p.text === 'string' &&
        p.text.includes('Antigravity'),
    );
    assert.ok(matchedPost, 'Expected Host to record Antigravity send request');
    assert.equal(matchedPost.version, 3);
    assert.equal(matchedPost.target?.agentId, 'antigravity');
    assert.equal(matchedPost.action, 'send');
    assert.equal(matchedPost.asUser, true);
    assert.equal(matchedPost.model, 'gemini-4-carbon');
    assert.equal(matchedPost.effort, 'high');
    assert.ok(
      recorded.chatActions.some((a) => a.threadId === convBeta && a.action === 'pin'),
      'Expected Host to record Antigravity pin action',
    );
    assert.ok(
      recorded.chatActions.some(
        (a) =>
          a.threadId === convBeta &&
          a.action === 'rename' &&
          typeof a.title === 'string' &&
          a.title.toLowerCase().includes('renamed'),
      ),
      `Expected Host to record Antigravity rename action; got ${JSON.stringify(recorded.chatActions)}`,
    );
    assert.ok(
      recorded.createdThreads.some((t) => t.projectId === projectId),
      'Expected Host to record Antigravity empty thread creation',
    );
    const createdThread = recorded.createdThreads.find((t) => t.projectId === projectId);
    assert.ok(
      recorded.chatActions.some(
        (a) => a.threadId === createdThread.threadId && a.action === 'archive',
      ),
      'Expected Host to record Antigravity archive action',
    );
    assert.ok(
      recorded.requests.some((r) => r.path === '/v1/antigravity/models'),
      'Expected Host to record /v1/antigravity/models request',
    );
    assert.ok(
      recorded.requests.some((r) => r.path === '/v1/antigravity/search-history'),
      'Expected Host to record /v1/antigravity/search-history request',
    );
    assert.ok(
      recorded.requests.some(
        (r) => r.path === '/v1/voice/readiness' && r.query.includes('target='),
      ),
      'Expected Host to record target-bound /v1/voice/readiness request',
    );
    assert.ok(
      recorded.antigravityPosts.some((p) => p.conversationId === convGamma && p.mode === 'queue'),
      `Expected Host to record Antigravity queued submission on convGamma; got ${JSON.stringify(recorded.antigravityPosts)}`,
    );
    assert.ok(
      recorded.queueCancels.some((c) => c.threadId === convGamma),
      `Expected Host to record /v1/antigravity/queue/cancel on convGamma; got ${JSON.stringify(recorded.queueCancels)}`,
    );
    assert.ok(
      recorded.queueExecutes.some((e) => e.threadId === convGamma),
      `Expected Host to record /v1/antigravity/queue/execute on convGamma; got ${JSON.stringify(recorded.queueExecutes)}`,
    );
    assert.ok(
      recorded.stops.some((s) => s.threadId === convGamma),
      `Expected Host to record /v1/antigravity/stop on convGamma; got ${JSON.stringify(recorded.stops)}`,
    );
    assert.ok(
      (recorded.earlierHistoryPages ?? 0) >= 2,
      `Expected at least 2 remote earlier-history pages for convAlpha; got ${recorded.earlierHistoryPages ?? 0}`,
    );
    questions.verify();
    console.log('Antigravity shared chat native iOS acceptance PASSED:', {
      simId,
      resultBundle,
      earlierHistoryPages: recorded.earlierHistoryPages,
      antigravityPosts: recorded.antigravityPosts,
      queueCancels: recorded.queueCancels,
      queueExecutes: recorded.queueExecutes,
      stops: recorded.stops,
      chatActions: recorded.chatActions,
      createdThreads: recorded.createdThreads,
    });
  }
} finally {
  clearInterval(heartbeatTimer);
  clearInterval(sidecarTimer);
  agyRouter.close();
  direct?.close();
  hostServer.close();
  if (physicalDeviceId) {
    try {
      uninstallAndVerify(physicalDeviceId, [
        installedPhysicalBundleId,
        installedPhysicalRunnerBundleId,
      ]);
      const finalApps = listDeviceAppBundles(physicalDeviceId);
      assert.ok(
        finalApps.includes('com.easyai.agenthub'),
        'Production com.easyai.agenthub must remain intact',
      );
      console.log(
        '[physical-device] temporary acceptance app and runner uninstalled; production intact',
      );
    } catch (cleanupErr) {
      console.error('[physical-device] cleanup warning:', cleanupErr.message);
    }
  }
  if (simId) {
    try {
      execFileSync('xcrun', ['simctl', 'shutdown', simId], { stdio: 'ignore', env });
    } catch {
      /* ignore */
    }
    try {
      execFileSync('xcrun', ['simctl', 'delete', simId], { stdio: 'ignore', env });
    } catch {
      /* ignore */
    }
  }
  if (existsSync(resultBundle)) {
    rmSync(resultBundle, { recursive: true, force: true });
  }
  rmSync(root, { recursive: true, force: true });
}
