import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  makePrivateDirectorySync,
  protectWindowsStateDirectory,
} from '../packages/codex-adapter/dist/index.js';

import {
  antigravityDesktop,
  deriveAntigravityTarget,
} from '../apps/host-agent/dist/antigravity/routes.js';
import {
  ANTIGRAVITY_HOOK_NAME,
  ANTIGRAVITY_QUEUE_CAPABILITY,
  ANTIGRAVITY_QUEUE_SOURCE,
  ANTIGRAVITY_STEER_CAPABILITY,
  ANTIGRAVITY_STOP_CAPABILITY,
  ensureAntigravityHookConfigured,
  hooksConfigPath,
  isAntigravityHookConfigured,
  localBinding,
  putObject,
} from '../apps/host-agent/dist/antigravity/bridge.js';
import {
  assertDeviceRouteScope,
  classifyRuntimeRoute,
  filterScopedCapabilities,
} from '../apps/host-agent/dist/operation-scope.js';
import { NotificationPublisher } from '../packages/notification-runtime/dist/index.js';

function makeBindingFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-queue-test-'));
  const cleanups = [];
  const onCleanup = (fn) => cleanups.push(fn);
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch {
        /* best-effort cleanup */
      }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const bridgeDir = join(root, 'bridge');
  const privateDir = join(root, 'private');
  const dataRoot = join(root, 'antigravity');
  const projectConfigRoot = join(root, 'config', 'projects');
  makePrivateDirectorySync(bridgeDir);
  protectWindowsStateDirectory(bridgeDir);
  makePrivateDirectorySync(privateDir);
  protectWindowsStateDirectory(privateDir);
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(projectConfigRoot, { recursive: true, mode: 0o700 });
  const bindingFile = join(privateDir, 'binding.json');
  putObject(bindingFile, {
    mode: 'machine-v2',
    directory: bridgeDir,
    dataRoot,
    projectConfigRoot,
  });
  // Write a fresh heartbeat so sidecarReady(binding) is true
  putObject(join(bridgeDir, 'heartbeat.json'), {
    mode: 'machine-v2',
    startedAt: Date.now(),
    hasConversationService: true,
  });
  return { root, bridgeDir, dataRoot, projectConfigRoot, bindingFile, onCleanup };
}

async function callRoute(desktop, method, pathAndQuery, bodyObj) {
  const url = new URL(`http://127.0.0.1${pathAndQuery}`);
  const payload = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj));
  const req = { method, headers: {} };
  return await desktop.respond(req, url, async () => payload);
}

function writeConversationSnapshot(bridgeDir, conversations) {
  putObject(join(bridgeDir, 'conversations.json'), {
    updatedAt: Date.now(),
    conversations,
  });
}

function writeTranscript(dataRoot, conversationId, steps) {
  const logsDir = join(dataRoot, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
    'utf8',
  );
}

test('route scope classifies queue/stop routes as antigravity and never leaks antigravity capabilities to codex-only scope', () => {
  for (const path of [
    '/v1/antigravity/stop',
    '/v1/antigravity/queue/cancel',
    '/v1/antigravity/queue/execute',
  ]) {
    assert.equal(classifyRuntimeRoute('POST', path), 'antigravity');
    assert.equal(assertDeviceRouteScope('POST', path, ['antigravity']), 'antigravity');
    assert.throws(
      () => assertDeviceRouteScope('POST', path, ['codex']),
      /AGENT_SCOPE_FORBIDDEN|未开放/,
    );
  }
  const caps = [
    'health',
    'reply',
    ANTIGRAVITY_QUEUE_CAPABILITY,
    ANTIGRAVITY_STEER_CAPABILITY,
    ANTIGRAVITY_STOP_CAPABILITY,
  ];
  const codexOnly = filterScopedCapabilities(caps, ['codex']);
  assert.ok(!codexOnly.includes(ANTIGRAVITY_QUEUE_CAPABILITY));
  assert.ok(!codexOnly.includes(ANTIGRAVITY_STEER_CAPABILITY));
  assert.ok(!codexOnly.includes(ANTIGRAVITY_STOP_CAPABILITY));

  const agyOnly = filterScopedCapabilities(caps, ['antigravity']);
  assert.ok(agyOnly.includes(ANTIGRAVITY_QUEUE_CAPABILITY));
  assert.ok(agyOnly.includes(ANTIGRAVITY_STEER_CAPABILITY));
  assert.ok(agyOnly.includes(ANTIGRAVITY_STOP_CAPABILITY));
});

test('non-destructive hook configuration preserves other hooks and toggles steer/stop capabilities dynamically', async (t) => {
  const { bindingFile, onCleanup } = makeBindingFixture(t);
  const binding = localBinding(bindingFile);
  const parentTarget = {
    agentId: 'codex',
    hostId: 'host-agy-queue-1',
    workspaceId: 'ws-1',
    runtimeId: 'rt-1',
  };
  const target = deriveAntigravityTarget(bindingFile, parentTarget);
  const notifications = new NotificationPublisher({
    target,
    statePath: join(binding.directory, 'notif.json'),
  });
  const desktop = antigravityDesktop(bindingFile, parentTarget, notifications);
  onCleanup(() => desktop.close());

  // Without hooks.json: queue is advertised, steer & stop are NOT.
  assert.ok(desktop.capabilities.includes(ANTIGRAVITY_QUEUE_CAPABILITY));
  assert.ok(!desktop.capabilities.includes(ANTIGRAVITY_STEER_CAPABILITY));
  assert.ok(!desktop.capabilities.includes(ANTIGRAVITY_STOP_CAPABILITY));

  // Pre-seed another user hook in hooks.json
  const hooksFile = hooksConfigPath(binding);
  assert.ok(hooksFile);
  writeFileSync(
    hooksFile,
    JSON.stringify({
      'custom-user-hook': {
        enabled: true,
        Stop: [{ type: 'command', command: 'echo ok' }],
      },
    }),
    'utf8',
  );

  const hookEntry = resolve('apps/host-agent/dist/antigravity/hook-entry.js');
  assert.equal(ensureAntigravityHookConfigured(binding, hookEntry, bindingFile), true);
  assert.equal(isAntigravityHookConfigured(binding), true);

  // Preserves unrelated user hooks
  const merged = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.deepEqual(merged['custom-user-hook'], {
    enabled: true,
    Stop: [{ type: 'command', command: 'echo ok' }],
  });
  assert.ok(merged[ANTIGRAVITY_HOOK_NAME]?.PreInvocation?.length === 1);
  assert.ok(merged[ANTIGRAVITY_HOOK_NAME]?.PostInvocation?.length === 1);
  assert.ok(merged[ANTIGRAVITY_HOOK_NAME]?.Stop?.length === 1);

  // Now steer & stop capabilities are dynamically advertised without restarting desktop handle!
  assert.ok(desktop.capabilities.includes(ANTIGRAVITY_STEER_CAPABILITY));
  assert.ok(desktop.capabilities.includes(ANTIGRAVITY_STOP_CAPABILITY));

  // Refuses symlinked hooks.json without following outside config directory
  const outsideFile = join(binding.directory, 'outside-hooks.json');
  writeFileSync(outsideFile, '{"untouched":true}', 'utf8');
  unlinkSync(hooksFile);
  try {
    symlinkSync(outsideFile, hooksFile);
    assert.equal(ensureAntigravityHookConfigured(binding, hookEntry, bindingFile), false);
    assert.equal(isAntigravityHookConfigured(binding), false);
    assert.equal(readFileSync(outsideFile, 'utf8'), '{"untouched":true}');
  } catch (err) {
    // Windows without Developer Mode may reject file symlink creation with EPERM; ignore only that setup error.
    if (err?.code !== 'EPERM') throw err;
  }
});

test('durable queue submission, history receipts projection, atomic cancel, hook steer/promote injection, and soft-stop', async (t) => {
  const { bridgeDir, dataRoot, bindingFile, onCleanup } = makeBindingFixture(t);
  const binding = localBinding(bindingFile);
  const hookEntry = resolve('apps/host-agent/dist/antigravity/hook-entry.js');
  assert.equal(ensureAntigravityHookConfigured(binding, hookEntry, bindingFile), true);

  const parentTarget = {
    agentId: 'codex',
    hostId: 'host-agy-queue-2',
    workspaceId: 'ws-2',
    runtimeId: 'rt-2',
  };
  const target = deriveAntigravityTarget(bindingFile, parentTarget);
  const notifications = new NotificationPublisher({
    target,
    statePath: join(binding.directory, 'notif.json'),
  });
  const desktop = antigravityDesktop(bindingFile, parentTarget, notifications);
  onCleanup(() => desktop.close());

  const convId = randomUUID();
  writeConversationSnapshot(bridgeDir, [
    {
      id: convId,
      title: 'Queue Test',
      runState: 'RUN_STATE_RUNNING',
      updateTime: '2026-12-13T08:00:00Z',
    },
  ]);
  writeTranscript(dataRoot, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      content:
        '<USER_REQUEST>\nInitial desktop task\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>',
    },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '' },
  ]);

  const initialHistory = await callRoute(
    desktop,
    'GET',
    `/v1/antigravity/history?hostId=${parentTarget.hostId}&conversationId=${convId}`,
  );
  assert.equal(initialHistory.turnInProgress, true);
  assert.equal(initialHistory.activeTurnId, `agy-turn-${convId.slice(0, 8)}-0`);
  // Unwrapped <USER_REQUEST>
  assert.equal(initialHistory.messages[0].text, 'Initial desktop task');

  // 1. Submit 2 queued messages while running
  const q1 = randomUUID();
  const q2 = randomUUID();
  const r1 = await callRoute(desktop, 'POST', `/v1/antigravity?hostId=${parentTarget.hostId}`, {
    version: 3,
    hostId: parentTarget.hostId,
    target,
    action: 'send',
    conversationId: convId,
    asUser: true,
    mode: 'queue',
    expectedTurnId: initialHistory.activeTurnId,
    operationId: q1,
    text: 'Queued task 1',
  });
  assert.equal(r1.state, 'queued');
  assert.equal(r1.queueSource, ANTIGRAVITY_QUEUE_SOURCE);
  assert.equal(r1.queuePresent, true);
  assert.equal(r1.canExecuteNow, true);

  const r2 = await callRoute(desktop, 'POST', `/v1/antigravity?hostId=${parentTarget.hostId}`, {
    version: 3,
    hostId: parentTarget.hostId,
    target,
    action: 'send',
    conversationId: convId,
    asUser: true,
    mode: 'queue',
    expectedTurnId: initialHistory.activeTurnId,
    operationId: q2,
    text: 'Queued task 2',
  });
  assert.equal(r2.state, 'queued');

  // Queued items appear ONLY in receipts[], never as fake sent messages in messages[]
  const histWithQueue = await callRoute(
    desktop,
    'GET',
    `/v1/antigravity/history?hostId=${parentTarget.hostId}&conversationId=${convId}`,
  );
  assert.equal(histWithQueue.messages.length, 1);
  assert.deepEqual(
    histWithQueue.receipts.map((r) => r.clientMessageId),
    [q1, q2],
  );
  assert.equal(histWithQueue.receipts[0].queueSource, ANTIGRAVITY_QUEUE_SOURCE);

  // 2. Atomically cancel q1 (idempotent on second call)
  const cancelRes1 = await callRoute(
    desktop,
    'POST',
    `/v1/antigravity/queue/cancel?hostId=${parentTarget.hostId}`,
    { hostId: parentTarget.hostId, target, threadId: convId, clientMessageId: q1 },
  );
  assert.equal(cancelRes1.ok, true);
  assert.equal(cancelRes1.receipt.state, 'cancelled');
  const cancelRes2 = await callRoute(
    desktop,
    'POST',
    `/v1/antigravity/queue/cancel?hostId=${parentTarget.hostId}`,
    { hostId: parentTarget.hostId, target, threadId: convId, clientMessageId: q1 },
  );
  assert.equal(cancelRes2.ok, true);

  // 3. Promote q2 via /v1/antigravity/queue/execute
  const promoRes = await callRoute(
    desktop,
    'POST',
    `/v1/antigravity/queue/execute?hostId=${parentTarget.hostId}`,
    {
      hostId: parentTarget.hostId,
      target,
      threadId: convId,
      clientMessageId: q2,
      expectedTurnId: initialHistory.activeTurnId,
    },
  );
  assert.equal(promoRes.ok, true);

  // Simulate official Antigravity PreInvocation hook firing mid-turn (invocationNum: 1)
  const preRes = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      initialNumSteps: 2,
    }),
    encoding: 'utf8',
  });
  assert.equal(preRes.status, 0);
  const preOut = JSON.parse(preRes.stdout);
  assert.equal(preOut.injectSteps?.length, 1);
  assert.ok(preOut.injectSteps[0].userMessage.includes('Queued task 2'));
  assert.ok(preOut.injectSteps[0].userMessage.includes(`[Agent Hub operation ${q2}]`));

  // Once claimed by PreInvocation, cancelling q2 MUST fail with 409!
  await assert.rejects(
    () =>
      callRoute(desktop, 'POST', `/v1/antigravity/queue/cancel?hostId=${parentTarget.hostId}`, {
        hostId: parentTarget.hostId,
        target,
        threadId: convId,
        clientMessageId: q2,
      }),
    (err) => err.status === 409,
  );

  // Second PreInvocation must NOT re-inject q2!
  const preRes2 = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'PreInvocation',
      invocationNum: 2,
      initialNumSteps: 4,
    }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(preRes2.stdout), {});

  // 4. Request soft-stop during running turn
  const currentHist = await callRoute(
    desktop,
    'GET',
    `/v1/antigravity/history?hostId=${parentTarget.hostId}&conversationId=${convId}`,
  );
  const stopRes = await callRoute(
    desktop,
    'POST',
    `/v1/antigravity/stop?hostId=${parentTarget.hostId}`,
    {
      hostId: parentTarget.hostId,
      target,
      threadId: convId,
      turnId: currentHist.activeTurnId,
    },
  );
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.pending, true);

  // Hook consumes stop on PostInvocation and returns terminationBehavior: 'terminate'
  const postStop = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'PostInvocation',
      invocationNum: 2,
    }),
    encoding: 'utf8',
  });
  assert.equal(postStop.status, 0);
  const postOut = JSON.parse(postStop.stdout);
  assert.equal(postOut.terminationBehavior, 'terminate');
  assert.ok(postOut.injectSteps?.some((s) => s.systemMessage?.systemMessage?.includes('stopped')));
  assert.ok(postOut.injectSteps?.some((s) => s.errorMessage?.userMessage));

  // Official Stop hook fires with TERMINAL_CUSTOM_HOOK -> clears stop request & settles q2 as interrupted
  const stopHook = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'Stop',
      fullyIdle: true,
      terminationReason: 'TERMINAL_CUSTOM_HOOK',
    }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(stopHook.stdout), { decision: 'stop' });

  const q2Status = await callRoute(
    desktop,
    'GET',
    `/v1/antigravity?hostId=${parentTarget.hostId}&operationId=${q2}`,
  );
  assert.equal(q2Status.operations[0].state, 'interrupted');

  // Next turn's PreInvocation MUST NOT be terminated by the previous stop request!
  const nextTurnPre = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'PreInvocation',
      invocationNum: 0,
    }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(nextTurnPre.stdout), {});

  // 5. Steer when conversation is IDLE MUST fail with 409
  writeConversationSnapshot(bridgeDir, [
    {
      id: convId,
      title: 'Queue Test',
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-12-13T08:05:00Z',
    },
  ]);
  await assert.rejects(
    () =>
      callRoute(desktop, 'POST', `/v1/antigravity?hostId=${parentTarget.hostId}`, {
        version: 3,
        hostId: parentTarget.hostId,
        target,
        action: 'send',
        conversationId: convId,
        asUser: true,
        mode: 'steer',
        operationId: randomUUID(),
        text: 'Steer while idle',
      }),
    (err) => err.status === 409,
  );
});

test('sidecar dispatches queued items in FIFO + promoted priority order on RUN_STATE_IDLE and skips cancelled items', async (t) => {
  const { root, bridgeDir, dataRoot, bindingFile, onCleanup } = makeBindingFixture(t);
  const convId = randomUUID();
  let convState = 'RUN_STATE_RUNNING';
  const dispatchedCalls = [];

  // Fake agentapi launcher recording every send-message invocation as one JSON line.
  // On Windows, sidecar-entry.ts validates bin/agentapi.bat pointing to a real language_server.exe
  // and invokes `<language_server.exe> agentapi <args...>` directly (no shell).
  const binDir = join(dataRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const logFile = join(root, 'agentapi-calls.jsonl');
  const fakeAgentApi = join(binDir, 'agentapi');
  writeFileSync(
    fakeAgentApi,
    `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const fakeLsExe = join(binDir, 'language_server.exe');
    copyFileSync(process.execPath, fakeLsExe);
    writeFileSync(
      join(binDir, 'agentapi.bat'),
      `@echo off\r\n"${fakeLsExe}" agentapi %*\r\n`,
      'utf8',
    );
  } else {
    chmodSync(fakeAgentApi, 0o755);
  }

  // Mock product.v1.ConversationService HTTP server
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            conversations: [
              {
                id: convId,
                annotations: { title: 'Sidecar Queue Test' },
                state: { runState: convState, updateTime: '2026-12-13T08:10:00Z' },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: convId,
            annotations: { title: 'Sidecar Queue Test' },
            state: { runState: convState, updateTime: '2026-12-13T08:10:00Z' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  onCleanup(async () => {
    await new Promise((r) => server.close(() => r()));
  });
  const addr = server.address();
  const lsAddress = `127.0.0.1:${addr.port}`;

  let sidecarStderr = '';
  const sidecar = spawn(
    process.execPath,
    [resolve('apps/host-agent/dist/antigravity/sidecar-entry.js'), bindingFile],
    {
      cwd: binDir,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  sidecar.stderr?.on('data', (chunk) => {
    sidecarStderr += String(chunk);
  });
  onCleanup(async () => {
    if (sidecar.exitCode === null && sidecar.signalCode === null) {
      const closed = new Promise((resolveExit) => {
        sidecar.once('close', () => resolveExit());
      });
      sidecar.kill('SIGTERM');
      await Promise.race([closed, new Promise((r) => setTimeout(r, 3_000))]);
      if (sidecar.exitCode === null && sidecar.signalCode === null) {
        sidecar.kill('SIGKILL');
        await Promise.race([closed, new Promise((r) => setTimeout(r, 2_000))]);
      }
    }
  });

  // Wait for sidecar to auto-configure isolated hooks.json & sync conversations
  const binding = localBinding(bindingFile);
  for (let i = 0; i < 40; i += 1) {
    if (isAntigravityHookConfigured(binding) && existsSync(join(bridgeDir, 'conversations.json'))) {
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(
    isAntigravityHookConfigured(binding),
    true,
    `sidecar auto-configured hooks.json (stderr: ${sidecarStderr.trim() || 'none'})`,
  );

  const parentTarget = {
    agentId: 'codex',
    hostId: 'host-agy-sidecar-q',
    workspaceId: 'ws-q',
    runtimeId: 'rt-q',
  };
  const target = deriveAntigravityTarget(bindingFile, parentTarget);
  const notifications = new NotificationPublisher({
    target,
    statePath: join(binding.directory, 'notif.json'),
  });
  const desktop = antigravityDesktop(bindingFile, parentTarget, notifications);
  onCleanup(() => desktop.close());

  // Queue 3 items while RUNNING: cancel #2, promote #3 -> order on IDLE must be #3 then #1, NEVER #2
  const op1 = randomUUID();
  const op2 = randomUUID();
  const op3 = randomUUID();
  for (const [opId, txt] of [
    [op1, 'FIFO_ITEM_1'],
    [op2, 'CANCELLED_ITEM_2'],
    [op3, 'PROMOTED_ITEM_3'],
  ]) {
    await callRoute(desktop, 'POST', `/v1/antigravity?hostId=${parentTarget.hostId}`, {
      version: 3,
      hostId: parentTarget.hostId,
      target,
      action: 'send',
      conversationId: convId,
      asUser: true,
      mode: 'queue',
      operationId: opId,
      text: txt,
    });
  }
  await callRoute(desktop, 'POST', `/v1/antigravity/queue/cancel?hostId=${parentTarget.hostId}`, {
    hostId: parentTarget.hostId,
    target,
    threadId: convId,
    clientMessageId: op2,
  });
  await callRoute(desktop, 'POST', `/v1/antigravity/queue/execute?hostId=${parentTarget.hostId}`, {
    hostId: parentTarget.hostId,
    target,
    threadId: convId,
    clientMessageId: op3,
  });

  // Still RUNNING -> zero agentapi calls
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(existsSync(logFile), false);

  // Transition to IDLE -> sidecar dispatches op3 first!
  convState = 'RUN_STATE_IDLE';
  for (let i = 0; i < 40; i += 1) {
    if (existsSync(logFile)) {
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
      if (lines.length >= 2) {
        dispatchedCalls.push(...lines);
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(dispatchedCalls.length, 2);
  assert.ok(dispatchedCalls[0].includes('PROMOTED_ITEM_3'));
  assert.ok(dispatchedCalls[1].includes('FIFO_ITEM_1'));
  assert.ok(!dispatchedCalls.some((l) => l.includes('CANCELLED_ITEM_2')));
});
