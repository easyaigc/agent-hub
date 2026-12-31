import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  makePrivateDirectorySync,
  protectWindowsStateDirectory,
} from '../packages/codex-adapter/dist/index.js';
import { runAgentHubCli, UnifiedPeerRegistry } from '../packages/service-runtime/dist/index.js';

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

function makeSelfSignedCert(dir, cn) {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '30',
      '-subj',
      `/CN=${cn}`,
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'pipe' },
  );
  const cert = readFileSync(certPath, 'utf8');
  const key = readFileSync(keyPath, 'utf8');
  const fpRaw = execFileSync(
    'openssl',
    ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'],
    { encoding: 'utf8' },
  );
  const fingerprint = fpRaw.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase();
  return { cert, key, fingerprint };
}

test('agent-hub antigravity CLI exposes history, --mode steer, queue, queue-execute, queue-cancel, stop, ledger idempotency, and 16KiB bounded status', async (t) => {
  const { root, bridgeDir, dataRoot, bindingFile, onCleanup } = makeBindingFixture(t);
  const binding = localBinding(bindingFile);
  const hookEntry = resolve('apps/host-agent/dist/antigravity/hook-entry.js');

  const hostId = 'host-agy-cli-steer';
  const parentTarget = {
    agentId: 'codex',
    hostId,
    workspaceId: 'ws-cli-steer',
    runtimeId: 'rt-cli-steer',
  };
  const target = deriveAntigravityTarget(bindingFile, parentTarget);
  const notifications = new NotificationPublisher({
    target,
    statePath: join(binding.directory, 'notif.json'),
  });
  const desktop = antigravityDesktop(bindingFile, parentTarget, notifications);
  onCleanup(() => desktop.close());

  const certDir = join(root, 'cert');
  const unifiedDir = join(root, 'unified-cfg');
  mkdirSync(certDir, { recursive: true, mode: 0o700 });
  const cert = makeSelfSignedCert(certDir, 'Agy-CLI-Steer');
  const deviceToken = 'token-' + randomUUID();
  let sendPostCount = 0;

  const readBody = async (req, limit) => {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) throw new Error('BODY_TOO_LARGE');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };

  const hostServer = createHttpsServer({ cert: cert.cert, key: cert.key }, async (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${deviceToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (url.pathname === '/v1/antigravity' && req.method === 'POST') {
      sendPostCount += 1;
    }
    if (url.pathname === '/v1/antigravity' || url.pathname.startsWith('/v1/antigravity/')) {
      try {
        const payload = await desktop.respond(req, url, readBody);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      } catch (err) {
        res.writeHead(err.status ?? 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
  onCleanup(async () => {
    await new Promise((r) => hostServer.close(() => r()));
  });
  const hostPort = hostServer.address().port;

  const registry = new UnifiedPeerRegistry(unifiedDir);
  const certPath = registry.saveCertificatePem(hostId, cert.cert);
  registry.upsertPeer(
    {
      id: `codex:${hostId}`,
      agentId: 'codex',
      name: 'CLI Steer Host',
      alias: 'steer-host',
      target: parentTarget,
      fingerprint: cert.fingerprint,
      trustedFingerprint: cert.fingerprint,
      certificatePath: certPath,
      certificateChanged: false,
      routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${hostPort}`, active: true }],
      capabilities: ['antigravity:desktop:v2'],
      supportsAntigravity: true,
      authorizationStatus: 'authorized',
      authKind: 'device-token-v1',
      updatedAt: new Date().toISOString(),
    },
    { deviceToken },
  );

  const runCli = async (args) => {
    const lines = [];
    const exitCode = await runAgentHubCli(['--config-dir', unifiedDir, ...args], {
      stdout: (line) => lines.push(line),
    });
    const raw = lines.join('\n');
    return { exitCode, raw, json: raw.startsWith('{') ? JSON.parse(raw) : null };
  };

  // Help output exposes --mode auto|queue|next-turn|steer and new subcommands
  const helpRes = await runCli(['--help']);
  assert.equal(helpRes.exitCode, 0);
  assert.ok(helpRes.raw.includes('--mode auto|queue|next-turn|steer'));
  assert.ok(helpRes.raw.includes('agent-hub antigravity history'));
  assert.ok(helpRes.raw.includes('agent-hub antigravity queue-execute'));
  assert.ok(helpRes.raw.includes('agent-hub antigravity queue-cancel'));
  assert.ok(helpRes.raw.includes('agent-hub antigravity stop'));

  const convId = randomUUID();
  writeConversationSnapshot(bridgeDir, [
    {
      id: convId,
      title: 'CLI Steer Active Chat',
      runState: 'RUN_STATE_RUNNING',
      updateTime: '2026-12-31T14:00:00Z',
    },
  ]);
  writeTranscript(dataRoot, convId, [
    {
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      content: '<USER_REQUEST>\nAudit gateway state\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      content: 'Scanning files...',
    },
  ]);

  // 1. Before hooks.json is configured, steer / queue-execute / stop fail cleanly with capability errors
  const noHookSteer = await runCli([
    'antigravity',
    'send',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--mode',
    'steer',
    '--text',
    'Should fail before hook ready',
  ]);
  assert.equal(noHookSteer.exitCode, 1);
  assert.equal(noHookSteer.json.error, 'ANTIGRAVITY_STEER_UNAVAILABLE');
  assert.equal(sendPostCount, 0);

  const noHookStop = await runCli([
    'antigravity',
    'stop',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--turn-id',
    'turn-0',
  ]);
  assert.equal(noHookStop.exitCode, 1);
  assert.equal(noHookStop.json.error, 'ANTIGRAVITY_STOP_UNAVAILABLE');

  // Enable official hook
  assert.equal(ensureAntigravityHookConfigured(binding, hookEntry, bindingFile), true);

  // 2. Parameter validation guards on steer and queue-execute
  for (const extraFlags of [
    ['--model', 'flash'],
    ['--model', 'gemini-4-carbon', '--effort', 'high'],
    ['--title', 'Disallowed Title'],
    ['--as-system'],
  ]) {
    const rejected = await runCli([
      'antigravity',
      'send',
      '--peer',
      'steer-host',
      '--conversation-id',
      convId,
      '--mode',
      'steer',
      '--text',
      'Invalid override',
      ...extraFlags,
    ]);
    assert.equal(rejected.exitCode, 1);
    assert.equal(rejected.json.error, 'STEER_CANNOT_CHANGE_GENERATION_SETTINGS');
  }
  const unexpectedTurnOnQueue = await runCli([
    'antigravity',
    'send',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--mode',
    'queue',
    '--expected-turn-id',
    'turn-x',
    '--text',
    'Queue must not pass expected-turn-id in CLI',
  ]);
  assert.equal(unexpectedTurnOnQueue.exitCode, 1);
  assert.equal(unexpectedTurnOnQueue.json.error, 'EXPECTED_TURN_ONLY_FOR_IMMEDIATE_INPUT');

  const invalidQueueExec = await runCli([
    'antigravity',
    'queue-execute',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--queued-message-id',
    randomUUID(),
    '--text',
    'Forbidden new text',
  ]);
  assert.equal(invalidQueueExec.exitCode, 1);
  assert.equal(invalidQueueExec.json.error, 'QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT');
  assert.equal(sendPostCount, 0);

  // 3. Read conversation history to get activeTurnId, then steer with expectedTurnId
  const histRes = await runCli([
    'antigravity',
    'history',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--limit',
    '5',
  ]);
  assert.equal(histRes.exitCode, 0);
  assert.equal(histRes.json.operation, 'antigravity:history');
  assert.equal(histRes.json.turnInProgress, true);
  assert.equal(histRes.json.runState, 'RUN_STATE_RUNNING');
  assert.equal(histRes.json.activeTurnId, `agy-turn-${convId.slice(0, 8)}-0`);
  assert.equal(histRes.json.messages[0].text, 'Audit gateway state');

  // Stale expectedTurnId surfaces Host 409 diagnostic message
  const staleSteer = await runCli([
    'antigravity',
    'send',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--mode',
    'steer',
    '--expected-turn-id',
    'stale-turn-id',
    '--text',
    'Should reject stale turn',
  ]);
  assert.equal(staleSteer.exitCode, 1);
  assert.equal(staleSteer.json.error, 'ANTIGRAVITY_HTTP_409');
  assert.match(staleSteer.json.message, /当前运行任务已变化/);
  assert.equal(sendPostCount, 1);

  // Matching expectedTurnId succeeds, records immutable ledger, and injects on PreInvocation
  const steerOpId = randomUUID();
  const steerRes = await runCli([
    'antigravity',
    'send',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--operation-id',
    steerOpId,
    '--mode',
    'steer',
    '--expected-turn-id',
    histRes.json.activeTurnId,
    '--text',
    'Use read-only worktree path B immediately',
  ]);
  assert.equal(steerRes.exitCode, 0, JSON.stringify(steerRes.json));
  assert.equal(steerRes.json.deliveryConfirmed, true);
  assert.equal(steerRes.json.reusedExisting, false);
  assert.equal(steerRes.json.receipt.mode, 'steer');
  assert.equal(steerRes.json.receipt.state, 'accepted');
  assert.equal(sendPostCount, 2);

  // Idempotent re-entry with same operationId does NOT repost
  const steerRepeat = await runCli([
    'antigravity',
    'send',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--operation-id',
    steerOpId,
    '--mode',
    'steer',
    '--expected-turn-id',
    histRes.json.activeTurnId,
    '--text',
    'Use read-only worktree path B immediately',
  ]);
  assert.equal(steerRepeat.exitCode, 0);
  assert.equal(steerRepeat.json.reusedExisting, true);
  assert.equal(sendPostCount, 2);

  // Reusing same operationId with different expectedTurnId or mode triggers OPERATION_ID_CONFLICT
  const steerTurnConflict = await runCli([
    'antigravity',
    'send',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--operation-id',
    steerOpId,
    '--mode',
    'steer',
    '--expected-turn-id',
    'different-turn-id',
    '--text',
    'Use read-only worktree path B immediately',
  ]);
  assert.equal(steerTurnConflict.exitCode, 1);
  assert.equal(steerTurnConflict.json.error, 'OPERATION_ID_CONFLICT');
  assert.equal(sendPostCount, 2);

  // Real PreInvocation hook claims and injects steerOpId -> status transitions to running
  const preSteer = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'PreInvocation',
      invocationNum: 1,
    }),
    encoding: 'utf8',
  });
  assert.equal(preSteer.status, 0);
  const preSteerJson = JSON.parse(preSteer.stdout);
  assert.ok(
    preSteerJson.injectSteps?.[0]?.userMessage?.includes(
      'Use read-only worktree path B immediately',
    ),
  );
  const steerStatusAfterHook = await runCli([
    'antigravity',
    'status',
    '--peer',
    'steer-host',
    '--operation-id',
    steerOpId,
  ]);
  assert.equal(steerStatusAfterHook.exitCode, 0);
  assert.equal(steerStatusAfterHook.json.status.operations[0].state, 'running');

  // 4. Queue two items, inspect via `antigravity queue`, cancel #1, promote #2 via `queue-execute`, and soft-stop
  const q1 = randomUUID();
  const q2 = randomUUID();
  for (const [id, msg] of [
    [q1, 'Queued follow-up 1'],
    [q2, 'Queued follow-up 2'],
  ]) {
    const qRes = await runCli([
      'antigravity',
      'send',
      '--peer',
      'steer-host',
      '--conversation-id',
      convId,
      '--operation-id',
      id,
      '--mode',
      'queue',
      '--text',
      msg,
    ]);
    assert.equal(qRes.exitCode, 0);
    assert.equal(qRes.json.receipt.state, 'queued');
  }

  const queueList = await runCli([
    'antigravity',
    'queue',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
  ]);
  assert.equal(queueList.exitCode, 0);
  assert.deepEqual(
    queueList.json.queuedMessages.map((m) => m.clientMessageId),
    [q1, q2],
  );
  assert.equal(queueList.json.queuedMessages[0].canExecuteNow, true);

  const cancelQ1 = await runCli([
    'antigravity',
    'queue-cancel',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--queued-message-id',
    q1,
  ]);
  assert.equal(cancelQ1.exitCode, 0);
  assert.equal(cancelQ1.json.result.ok, true);
  assert.equal(cancelQ1.json.result.receipt.state, 'cancelled');

  const currentHist = await runCli([
    'antigravity',
    'history',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
  ]);
  const promoteQ2 = await runCli([
    'antigravity',
    'queue-execute',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--queued-message-id',
    q2,
    '--expected-turn-id',
    currentHist.json.activeTurnId,
  ]);
  assert.equal(promoteQ2.exitCode, 0);
  assert.equal(promoteQ2.json.result.ok, true);

  const prePromote = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'PreInvocation',
      invocationNum: 2,
    }),
    encoding: 'utf8',
  });
  assert.ok(
    JSON.parse(prePromote.stdout).injectSteps?.[0]?.userMessage?.includes('Queued follow-up 2'),
  );

  const histBeforeStop = await runCli([
    'antigravity',
    'history',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
  ]);
  const stopCliRes = await runCli([
    'antigravity',
    'stop',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--turn-id',
    histBeforeStop.json.activeTurnId,
  ]);
  assert.equal(stopCliRes.exitCode, 0);
  assert.equal(stopCliRes.json.result.ok, true);
  assert.equal(stopCliRes.json.result.pending, true);

  // Settle all active operations and transition to IDLE -> steer when idle fails with 409
  const postStop = spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'PostInvocation',
      invocationNum: 2,
    }),
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(postStop.stdout).terminationBehavior, 'terminate');
  spawnSync(process.execPath, [hookEntry, bindingFile], {
    input: JSON.stringify({
      conversationId: convId,
      hookEventName: 'Stop',
      fullyIdle: true,
      terminationReason: 'TERMINAL_CUSTOM_HOOK',
    }),
    encoding: 'utf8',
  });
  writeConversationSnapshot(bridgeDir, [
    {
      id: convId,
      title: 'CLI Steer Active Chat',
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-12-31T14:05:00Z',
    },
  ]);

  const idleSteer = await runCli([
    'antigravity',
    'send',
    '--peer',
    'steer-host',
    '--conversation-id',
    convId,
    '--mode',
    'steer',
    '--text',
    'Steer on idle chat',
  ]);
  assert.equal(idleSteer.exitCode, 1);
  assert.equal(idleSteer.json.error, 'ANTIGRAVITY_HTTP_409');
  assert.match(idleSteer.json.message, /当前任务已结束/);

  // 5. 8 completed operations with 12,000-char replies stay within 16KiB CLI output budget
  const largeReply = 'R'.repeat(12_000);
  let lastLargeOpId = '';
  for (let i = 0; i < 8; i += 1) {
    const id = randomUUID();
    lastLargeOpId = id;
    const opDir = join(bridgeDir, 'operations', id);
    mkdirSync(opDir, { recursive: true, mode: 0o700 });
    putObject(join(opDir, 'command.json'), {
      operationId: id,
      action: 'send',
      conversationId: convId,
      text: 'T'.repeat(2_500),
      acceptedAt: new Date(Date.now() + i * 1000).toISOString(),
      queueSeq: 100 + i,
    });
    putObject(join(opDir, 'completion.json'), {
      outcome: 'completed',
      reply: largeReply,
      finishedAt: new Date(Date.now() + i * 1000 + 500).toISOString(),
    });
  }

  const summaryStatus = await runCli(['antigravity', 'status', '--peer', 'steer-host']);
  assert.equal(summaryStatus.exitCode, 0);
  assert.ok(Buffer.byteLength(summaryStatus.raw, 'utf8') <= 16 * 1024);
  assert.equal(summaryStatus.json.status.operations.length, 8);
  assert.equal(summaryStatus.json.status.operations[0].completion.replyTruncated, true);
  assert.equal(summaryStatus.json.status.operations[0].completion.replyTotalChars, 12_000);

  const singleStatus = await runCli([
    'antigravity',
    'status',
    '--peer',
    'steer-host',
    '--operation-id',
    lastLargeOpId,
  ]);
  assert.equal(singleStatus.exitCode, 0);
  assert.ok(Buffer.byteLength(singleStatus.raw, 'utf8') <= 16 * 1024);
  assert.equal(singleStatus.json.status.operations[0].completion.reply.length, 8_000);
  assert.equal(singleStatus.json.status.operations[0].completion.replyTruncated, true);
});
