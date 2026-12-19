import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';
import { runAgentHubCli, UnifiedPeerRegistry } from '../packages/service-runtime/dist/index.js';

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

function writeTranscriptSteps(dataRoot, convId, steps) {
  const logsDir = join(dataRoot, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const file = join(logsDir, 'transcript.jsonl');
  const existing = (() => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  })();
  writeFileSync(file, existing + steps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
}

async function waitFor(predicate, timeoutMs = 8_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor timed out');
}

test('Antigravity v2 machine-level mode: zero-UUID binding, dynamic list/create/send, transcript reconciliation with zero Hooks, and idempotency', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'agy-v2-e2e-'));
  const spoolDir = join(workDir, 'spool');
  const dataRoot = join(workDir, 'antigravity-data');
  const certDir = join(workDir, 'cert');
  const unifiedDir = join(workDir, 'unified-config');
  mkdirSync(join(dataRoot, 'bin'), { recursive: true });
  mkdirSync(certDir, { recursive: true });

  const csrfToken = 'test-csrf-' + randomUUID();
  const existingConvId = randomUUID();
  const conversations = new Map([
    [
      existingConvId,
      {
        id: existingConvId,
        metadata: { createTime: '2026-12-08T10:00:00Z', projectId: 'proj-alpha' },
        annotations: { title: 'Existing Workspace Chat', archived: false },
        state: {
          summary: 'Ready for work',
          runState: 'RUN_STATE_IDLE',
          updateTime: '2026-12-08T10:05:00Z',
        },
      },
    ],
  ]);

  let createCallCount = 0;
  let createdModel;
  let catalogAvailable = true;
  const carbon = 'gemini-4-carbon';
  const high = carbon + '-high';
  const low = carbon + '-low';
  let incompletePosts = 0;
  let incomplete = false;

  // 1. Mock Antigravity Language Server ConversationService (Connect HTTP+JSON)
  const lsServer = createHttpServer((req, res) => {
    if (
      req.headers['x-antigravity-csrf-token'] !== csrfToken ||
      req.headers['connect-protocol-version'] !== '1'
    ) {
      res.writeHead(403);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const payload = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      res.setHeader('content-type', 'application/json');
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetAvailableModels') {
        res.end(
          JSON.stringify({
            response: catalogAvailable
              ? {
                  models: {
                    [high]: { supportsThinking: true },
                    [low]: { supportsThinking: true },
                    [carbon + '-medium']: { supportsThinking: true },
                  },
                  agentModelSorts: [{ groups: [{ modelIds: [low, high, carbon + '-xhigh'] }] }],
                  groupedModels: {
                    [carbon]: {
                      displayName: 'Gemini Carbon',
                      supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh', 'high'].map(
                        (thinkingSuffix) => ({ thinkingSuffix }),
                      ),
                    },
                  },
                }
              : {},
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200);
        res.end(JSON.stringify({ conversations: [...conversations.values()] }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const found = conversations.get(payload.conversationId);
        if (!found) {
          res.writeHead(404);
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        res.writeHead(200);
        res.end(JSON.stringify(found));
        return;
      }
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createCallCount += 1;
        createdModel = payload.model;
        const newId = randomUUID();
        const promptText = payload.prompt?.[0]?.text ?? '';
        const conv = {
          id: newId,
          metadata: {
            createTime: new Date().toISOString(),
            ...(payload.projectId ? { projectId: payload.projectId } : {}),
          },
          annotations: { title: payload.title || 'Untitled', archived: false },
          state: {
            summary: 'Processing',
            runState: 'RUN_STATE_RUNNING',
            updateTime: new Date().toISOString(),
          },
        };
        conversations.set(newId, conv);
        // Simulate Antigravity model writing transcript.jsonl and finishing shortly after
        setTimeout(() => {
          writeTranscriptSteps(dataRoot, newId, [
            {
              step_index: 0,
              source: 'USER_EXPLICIT',
              type: 'USER_INPUT',
              status: 'DONE',
              content: promptText,
            },
            {
              step_index: 1,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              model: payload.model,
              content: `Created reply for: ${payload.title || 'no-title'}`,
            },
          ]);
          conv.state.runState = 'RUN_STATE_IDLE';
          conv.state.updateTime = new Date().toISOString();
        }, 250);
        res.writeHead(200);
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  // 2. Fake `agentapi` launcher under dataRoot/bin/agentapi for send-message
  const fakeAgentApiPath = join(dataRoot, 'bin', 'agentapi');
  const sendLogFile = join(workDir, 'agentapi-sends.jsonl');
  writeFileSync(
    fakeAgentApiPath,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const sub = args[0];
const dataRoot = ${JSON.stringify(dataRoot)};
const sendLogFile = ${JSON.stringify(sendLogFile)};
if (sub === 'send-message') {
  const asUser = args.includes('--as-user');
  const positional = args.slice(1).filter((a) => !a.startsWith('--'));
  const convId = positional[0];
  const content = positional[1];
  fs.appendFileSync(sendLogFile, JSON.stringify({ sub, asUser, convId, content, model: args.find(a => a.startsWith('--model=')) }) + '\\n');
  const logsDir = path.join(dataRoot, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const file = path.join(logsDir, 'transcript.jsonl');
  const steps = [
    { step_index: 10, source: asUser ? 'USER_EXPLICIT' : 'SYSTEM', type: asUser ? 'USER_INPUT' : 'SYSTEM_MESSAGE', status: 'DONE', content },
    { step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'unexpected-fallback', content: 'Follow-up reply (asUser=' + asUser + ')' },
  ];
  fs.appendFileSync(file, steps.map((s) => JSON.stringify(s)).join('\\n') + '\\n');
  process.exit(0);
}
process.exit(1);
`,
    'utf8',
  );
  chmodSync(fakeAgentApiPath, 0o700);

  // 3. Zero-UUID machine-v2 binding file (NO conversationId, NO workspace, ZERO Hooks!)
  const bindingFile = join(workDir, 'binding-v2.json');
  writeFileSync(
    bindingFile,
    JSON.stringify({ mode: 'machine-v2', directory: spoolDir, dataRoot }, null, 2) + '\n',
    { mode: 0o600 },
  );

  const cert = makeSelfSignedCert(certDir, 'Agy-V2-Host');
  const hostId = 'host-agy-v2-test';
  const parentTarget = {
    agentId: 'codex',
    hostId,
    workspaceId: hostId,
    runtimeId: 'desktop-runtime',
  };
  const deviceToken = 'dev-token-' + randomUUID();
  const fakeNotifications = { hasSubscribers: false, observe() {} };
  const agyRouter = antigravityDesktop(bindingFile, parentTarget, fakeNotifications);
  assert.equal(agyRouter.mode, 'machine-v2');
  assert.ok(agyRouter.capabilities.includes('antigravity:desktop:v1'));
  assert.ok(agyRouter.capabilities.includes('antigravity:desktop:v2'));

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
      res.writeHead(401);
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/workspace') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          host: { hostId, name: 'V2 Test Host' },
          capabilities: ['codex:desktop:v1', ...agyRouter.capabilities],
          projects: [],
          threads: [],
        }),
      );
      return;
    }
    if (
      url.pathname === '/v1/antigravity' ||
      url.pathname === '/v1/antigravity/conversations' ||
      url.pathname === '/v1/antigravity/models'
    ) {
      try {
        if (incomplete && req.method === 'POST') {
          incompletePosts++;
          res.writeHead(409);
          res.end(JSON.stringify({ error: 'The original Antigravity intake is incomplete' }));
          return;
        }
        const result = await agyRouter.respond(req, url, readBody);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(err.status ?? 500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let sidecarProc;
  try {
    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    await new Promise((r) => hostServer.listen(0, '127.0.0.1', r));
    const lsPort = lsServer.address().port;
    const hostPort = hostServer.address().port;

    // 4. Spawn real sidecar-entry.js with LS env vars
    const sidecarEntry = resolve('apps/host-agent/dist/antigravity/sidecar-entry.js');
    sidecarProc = spawn(process.execPath, [sidecarEntry, bindingFile], {
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: csrfToken,
      },
      stdio: 'pipe',
    });

    // Register peer in unified registry
    const registry = new UnifiedPeerRegistry(unifiedDir);
    const certPath = registry.saveCertificatePem(hostId, cert.cert);
    registry.upsertPeer(
      {
        id: `codex:${hostId}`,
        agentId: 'codex',
        name: 'V2 Test Host',
        alias: 'v2-host',
        target: parentTarget,
        connectionMode: 'host-key',
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificatePath: certPath,
        certificateChanged: false,
        routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${hostPort}`, active: true }],
        capabilities: [],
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
      return { exitCode, json: JSON.parse(lines.join('\n')) };
    };

    // Wait for sidecar heartbeat + initial conversations sync
    await waitFor(async () => {
      const probe = await runCli(['probe', '--peer', 'v2-host']);
      return (
        probe.exitCode === 0 &&
        probe.json.antigravity?.ready === true &&
        probe.json.antigravity?.conversationCount === 1 &&
        agyRouter.capabilities.includes('antigravity:effort:v1')
      );
    });

    // A. Probe confirms machine-v2 with null conversationId and idle phase (zero Hooks!)
    const probeRes = await runCli(['probe', '--peer', 'v2-host']);
    assert.equal(probeRes.exitCode, 0);
    assert.equal(probeRes.json.supportsAntigravity, true);
    assert.equal(probeRes.json.antigravityV2, true);
    assert.equal(probeRes.json.antigravity.mode, 'machine-v2');
    assert.equal(probeRes.json.antigravity.conversationId, null);
    assert.equal(probeRes.json.antigravity.ready, true);
    assert.equal(probeRes.json.antigravity.phase, 'idle');
    assert.equal(probeRes.json.antigravity.conversationCount, 1);

    // B. List conversations returns existing conversation from mock LS
    const listRes = await runCli(['antigravity', 'list', '--peer', 'v2-host']);
    assert.equal(listRes.exitCode, 0);
    assert.equal(listRes.json.mode, 'machine-v2');
    assert.equal(listRes.json.count, 1);
    assert.equal(listRes.json.conversations[0].id, existingConvId);
    assert.equal(listRes.json.conversations[0].title, 'Existing Workspace Chat');

    const directory = await runCli(['antigravity', 'models', '--peer', 'v2-host']);
    assert.equal(directory.exitCode, 0, JSON.stringify(directory.json));
    assert.deepEqual(directory.json.models.find((m) => m.id === carbon).supportedEfforts, [
      'low',
      'high',
    ]);
    assert.deepEqual(directory.json.models.find((m) => m.id === 'flash').supportedEfforts, []);
    const createFlags = ['antigravity', 'create', '--peer', 'v2-host', '--text', 'test'];
    for (const flags of [
      ['--effort', 'high'],
      ['--model', carbon, '--effort', ''],
      ['--model', carbon, '--effort', 'high', '--as-system'],
    ])
      assert.equal((await runCli([...createFlags, ...flags])).json.error, 'INVALID_ARGUMENT');
    for (const id of ['flash', high, carbon]) {
      assert.equal(
        (await runCli([...createFlags, '--model', id, '--effort', 'xhigh'])).json.error,
        'ANTIGRAVITY_EFFORT_UNSUPPORTED',
      );
    }

    // C. Send without --conversation-id on machine-v2 fails explicitly (no accidental stray conv!)
    const missingConvRes = await runCli([
      'antigravity',
      'send',
      '--peer',
      'v2-host',
      '--text',
      'oops',
    ]);
    assert.equal(missingConvRes.exitCode, 1);
    assert.equal(missingConvRes.json.error, 'CONVERSATION_ID_REQUIRED');
    assert.equal(createCallCount, 0);

    // D. Dynamically create a new conversation and wait for completion (reconciled purely via transcript.jsonl!)
    const createOpId = randomUUID();
    const createRes = await runCli([
      'antigravity',
      'create',
      '--peer',
      'v2-host',
      '--operation-id',
      createOpId,
      '--title',
      'Zero UUID Task',
      '--model',
      carbon,
      '--effort',
      'High',
      '--text',
      'Hello Antigravity v2',
      '--wait',
      '--timeout-ms',
      '10000',
    ]);
    assert.equal(createRes.exitCode, 0, JSON.stringify(createRes.json));
    assert.equal(createRes.json.action, 'create');
    assert.equal(createRes.json.reusedExisting, false);
    assert.ok(createRes.json.conversationId);
    assert.notEqual(createRes.json.conversationId, existingConvId);
    assert.equal(createRes.json.receipt.completion?.outcome, 'completed');
    assert.equal(createRes.json.receipt.completion?.reply, 'Created reply for: Zero UUID Task');
    assert.equal(createCallCount, 1);
    const createdConvId = createRes.json.conversationId;
    assert.equal(createdModel, high);
    assert.equal(createRes.json.receipt.effort, 'high');
    assert.equal(createRes.json.receipt.resolvedModel, high);
    assert.equal(createRes.json.receipt.completion.observedModel, high);
    assert.equal(createRes.json.receipt.completion.modelMatched, true);
    const differentEffort = await runCli([
      'antigravity',
      'create',
      '--peer',
      'v2-host',
      '--operation-id',
      createOpId,
      '--title',
      'Zero UUID Task',
      '--text',
      'Hello Antigravity v2',
      '--model',
      carbon,
      '--effort',
      'low',
    ]);
    assert.equal(differentEffort.json.error, 'OPERATION_ID_CONFLICT');

    // E. Idempotent re-entry with same operationId returns existing receipt without second CreateConversation!
    const replayRes = await runCli([
      'antigravity',
      'create',
      '--peer',
      'v2-host',
      '--operation-id',
      createOpId,
      '--title',
      'Zero UUID Task',
      '--model',
      carbon,
      '--effort',
      'High',
      '--text',
      'Hello Antigravity v2',
      '--wait',
    ]);
    assert.equal(replayRes.exitCode, 0);
    assert.equal(replayRes.json.reusedExisting, true);
    assert.equal(replayRes.json.conversationId, createdConvId);
    assert.equal(createCallCount, 1);

    // F. Conflict rejection if same operationId is reused with different text
    const conflictRes = await runCli([
      'antigravity',
      'create',
      '--peer',
      'v2-host',
      '--operation-id',
      createOpId,
      '--text',
      'Different payload',
    ]);
    assert.equal(conflictRes.exitCode, 1);
    assert.equal(conflictRes.json.error, 'OPERATION_ID_CONFLICT');
    assert.equal(createCallCount, 1);

    // G. Send follow-up message directly to the newly created conversation (defaults to asUser=true)
    const sendRes = await runCli([
      'antigravity',
      'send',
      '--peer',
      'v2-host',
      '--conversation-id',
      createdConvId,
      '--text',
      'Continue the task',
      '--model',
      carbon,
      '--effort',
      'low',
      '--wait',
      '--timeout-ms',
      '10000',
    ]);
    assert.equal(sendRes.exitCode, 0, JSON.stringify(sendRes.json));
    assert.equal(sendRes.json.action, 'send');
    assert.equal(sendRes.json.receipt.completion.modelMatched, false);
    assert.equal(sendRes.json.receipt.completion.observedModel, 'unexpected-fallback');
    assert.equal(sendRes.json.conversationId, createdConvId);
    assert.equal(sendRes.json.receipt.completion?.outcome, 'completed');
    assert.equal(sendRes.json.receipt.completion?.reply, 'Follow-up reply (asUser=true)');

    // G2. Explicit --as-system opts into system message (asUser=false)
    const systemSendRes = await runCli([
      'antigravity',
      'send',
      '--peer',
      'v2-host',
      '--conversation-id',
      createdConvId,
      '--as-system',
      '--text',
      'System notice',
      '--wait',
      '--timeout-ms',
      '10000',
    ]);
    assert.equal(systemSendRes.exitCode, 0, JSON.stringify(systemSendRes.json));
    assert.equal(systemSendRes.json.receipt.completion?.outcome, 'completed');
    assert.equal(systemSendRes.json.receipt.completion?.reply, 'Follow-up reply (asUser=false)');

    // G3. Explicit --as-user remains accepted for backward compatibility
    const explicitUserRes = await runCli([
      'antigravity',
      'send',
      '--peer',
      'v2-host',
      '--conversation-id',
      createdConvId,
      '--as-user',
      '--text',
      'Explicit user follow-up',
      '--wait',
      '--timeout-ms',
      '10000',
    ]);
    assert.equal(explicitUserRes.exitCode, 0, JSON.stringify(explicitUserRes.json));
    assert.equal(explicitUserRes.json.receipt.completion?.outcome, 'completed');
    assert.equal(explicitUserRes.json.receipt.completion?.reply, 'Follow-up reply (asUser=true)');

    // G4. Reject conflicting --as-user and --as-system
    const conflictingModeRes = await runCli([
      'antigravity',
      'send',
      '--peer',
      'v2-host',
      '--conversation-id',
      createdConvId,
      '--as-user',
      '--as-system',
      '--text',
      'Ambiguous mode',
    ]);
    assert.equal(conflictingModeRes.exitCode, 1);
    assert.equal(conflictingModeRes.json.error, 'INVALID_ARGUMENT');

    const loggedSends = readFileSync(sendLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(loggedSends.length, 3);
    assert.equal(loggedSends[0].asUser, true);
    assert.equal(loggedSends[0].model, '--model=' + low);
    assert.equal(loggedSends[1].model, undefined);
    assert.equal(loggedSends[2].model, undefined);
    assert.equal(loggedSends[0].convId, createdConvId);
    assert.equal(loggedSends[1].asUser, false);
    assert.equal(loggedSends[1].convId, createdConvId);
    assert.equal(loggedSends[2].asUser, true);
    assert.equal(loggedSends[2].convId, createdConvId);

    // A swarm_wait coordinator is still RUNNING to ConversationService.
    const state = conversations.get(existingConvId).state;
    state.runState = 'RUN_STATE_RUNNING';
    const send = (id, ...flags) =>
      runCli([
        'antigravity',
        'send',
        '--peer',
        'v2-host',
        '--conversation-id',
        existingConvId,
        '--operation-id',
        id,
        '--text',
        'swarm_wait feedback',
        ...flags,
      ]);
    const status = (id) =>
      runCli(['antigravity', 'status', '--peer', 'v2-host', '--operation-id', id]);
    const first = randomUUID();
    const busy = randomUUID();
    const queued = randomUUID();
    assert.equal((await send(first, '--mode', 'next-turn')).json.receipt.state, 'accepted');
    assert.equal((await send(busy, '--mode', 'next-turn')).json.error, 'ANTIGRAVITY_REJECTED_BUSY');
    assert.equal((await status(busy)).json.status.localOutcome, 'rejected-busy');
    assert.equal(
      (await send(busy, '--mode', 'next-turn', '--as-system')).json.error,
      'OPERATION_ID_CONFLICT',
    );
    assert.equal((await send(queued)).json.receipt.state, 'queued');
    assert.equal((await send(queued)).json.reusedExisting, true);
    const count = () => readFileSync(sendLogFile, 'utf8').trim().split('\n').length;
    assert.equal(count(), 3);
    incomplete = true;
    const unknown = randomUUID();
    assert.equal((await send(unknown)).json.error, 'ANTIGRAVITY_HTTP_409');
    assert.equal((await status(unknown)).json.status.localOutcome, 'unknown');
    assert.equal((await send(unknown)).json.error, 'OPERATION_OUTCOME_UNKNOWN');
    assert.equal(incompletePosts, 1);
    incomplete = false;
    state.runState = 'RUN_STATE_IDLE';
    await waitFor(async () => (await status(queued)).json.status.operations[0]?.completion, 15000);
    assert.equal(count(), 5);
    const recovered = await send(busy, '--mode', 'next-turn', '--wait', '--timeout-ms', '12000');
    assert.equal(
      recovered.json.receipt?.completion?.outcome,
      'completed',
      JSON.stringify(recovered.json),
    );
    assert.equal(count(), 6);

    // Preserve a queued selection. No injection or fallback if the model disappears.
    state.runState = 'RUN_STATE_RUNNING';
    const pinned = randomUUID();
    const flags = ['--model', carbon, '--effort', 'high'];
    assert.equal(
      (await send(randomUUID(), ...flags, '--as-system')).json.error,
      'INVALID_ARGUMENT',
    );
    const accepted = await send(pinned, ...flags);
    assert.equal(accepted.json.receipt.state, 'queued');
    assert.equal(accepted.json.receipt.canExecuteNow, false);
    const direct = {
      hostId,
      target: agyRouter.target,
      version: 3,
      operationId: pinned,
      action: 'send',
      conversationId: existingConvId,
      mode: 'queue',
      asUser: true,
      text: 'swarm_wait feedback',
      model: carbon,
      effort: 'high',
    };
    const post = (input) =>
      agyRouter.respond(
        { method: 'POST' },
        new URL('https://localhost/v1/antigravity?hostId=' + hostId),
        async () => Buffer.from(JSON.stringify(input)),
      );
    await assert.rejects(post({ ...direct, effort: 'low' }), /different message/);
    for (const patch of [
      { version: 2 },
      { mode: 'steer' },
      { asUser: false },
      { effort: null },
      { model: undefined },
    ]) {
      await assert.rejects(
        post({ ...direct, operationId: randomUUID(), ...patch }),
        /Invalid Antigravity effort/,
      );
    }
    await assert.rejects(
      post({ ...direct, operationId: randomUUID(), effort: 'xhigh' }),
      /EFFORT_UNAVAILABLE/,
    );
    catalogAvailable = false;
    state.runState = 'RUN_STATE_IDLE';
    await waitFor(async () => (await status(pinned)).json.status.operations[0]?.completion);
    const failed = (await send(pinned, ...flags)).json;
    assert.equal(failed.reusedExisting, true);
    assert.equal(failed.receipt.completion.error, 'ANTIGRAVITY_EFFORT_UNAVAILABLE');
    assert.equal((await post(direct)).state, 'failed');
    assert.equal((await send(randomUUID(), ...flags)).json.error, 'ANTIGRAVITY_EFFORT_UNAVAILABLE');
    assert.equal(count(), 6);

    // H. List conversations now reflects both conversations!
    await waitFor(async () => {
      const updated = await runCli(['antigravity', 'list', '--peer', 'v2-host']);
      return updated.exitCode === 0 && updated.json.count === 2;
    });
    const listAfter = await runCli(['antigravity', 'list', '--peer', 'v2-host']);
    assert.equal(listAfter.json.count, 2);
    assert.ok(listAfter.json.conversations.some((c) => c.id === createdConvId));
  } finally {
    sidecarProc?.kill('SIGTERM');
    agyRouter.close();
    hostServer.close();
    lsServer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
