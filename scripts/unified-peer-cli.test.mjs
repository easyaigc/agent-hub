import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { PeerConnectionManager } from '../apps/host-desktop/dist/main/peer-client.js';
import {
  classifyCodexCreationDelivery,
  classifyCodexSendDelivery,
  classifyEasyWorkDelivery,
  createPeerCodexThread,
  runAgentHubCli,
  sendPeerCodexMessage,
  UnifiedPeerRegistry,
} from '../packages/service-runtime/dist/index.js';
import { main as runContactHost } from '../skills/cross-host-agent-coordination/scripts/contact-host.mjs';
import { main as runTransferHost } from '../skills/cross-host-agent-coordination/scripts/transfer-host.mjs';
import { permissionSettings } from '../packages/codex-adapter/dist/generation-settings.js';
import { RuntimeSession } from '../packages/codex-adapter/dist/runtime-session.js';

function makeTempPrivateDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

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
    {
      encoding: 'utf8',
    },
  );
  const fingerprint = fpRaw.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase();
  return { cert, key, fingerprint };
}

test('Desktop Manager pairing syncs revocable deviceToken to unified config dir; agent-hub CLI & contact-host send directly with zero re-auth and zero Keychain prompts', async () => {
  const hostDir = makeTempPrivateDir('unified-host-');
  const certDir1 = makeTempPrivateDir('unified-cert1-');
  const certDir2 = makeTempPrivateDir('unified-cert2-');
  const storeDir = makeTempPrivateDir('unified-desktop-store-');
  const unifiedDir = makeTempPrivateDir('unified-agent-hub-');

  const cert1 = makeSelfSignedCert(certDir1, 'Unified-Host-V1');
  const cert2 = makeSelfSignedCert(certDir2, 'Unified-Host-V2');
  const hostKey = randomBytes(24).toString('base64url');
  const target = {
    agentId: 'codex',
    hostId: 'unified-mac-64',
    workspaceId: 'unified-mac-64',
    runtimeId: 'desktop-runtime',
  };
  const agyConversationId = '6ba9026d-00cb-4987-a8db-b3f1cddeef8c';
  const agyTarget = {
    agentId: 'antigravity',
    hostId: target.hostId,
    workspaceId: 'a'.repeat(64),
    runtimeId: 'b'.repeat(64),
  };

  const connections = new PrivateConnections(hostDir);
  const agyOperations = new Map();
  const codexReplies = new Map();
  let agyPostCount = 0;
  let codexPostCount = 0;

  let activeCert = cert1;
  const server = createHttpsServer({ cert: cert1.cert, key: cert1.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/host') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-agent-hub-antigravity': '1',
      });
      res.end(
        JSON.stringify({
          version: 1,
          agentId: 'codex',
          name: 'Mac mini M5 Pro 64G',
          target,
          fingerprint: activeCert.fingerprint,
          endpoints: [`https://127.0.0.1:${server.address().port}`],
          connectionMode: 'host-key',
          supportedAgents: ['codex', 'antigravity'],
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/connection/claim') {
      if (req.headers.authorization !== `Bearer ${hostKey}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const reply = connections.claim(JSON.parse(Buffer.concat(chunks).toString('utf8')), target);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply));
      });
      return;
    }

    // All /v1/* endpoints require valid per-device Bearer token issued via claim
    const auth = req.headers.authorization ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const authed = Boolean(bearer) && connections.accepts(Buffer.from(bearer, 'utf8'), target);
    if (!authed) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'host-agent',
          status: 'ok',
          hostId: target.hostId,
          connectionMode: 'desktop-runtime',
          capabilities: ['projects:read', 'threads:read', 'reply', 'antigravity:desktop:v1'],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/workspace') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId: target.hostId,
          connectionMode: 'desktop-runtime',
          host: { hostId: target.hostId, name: 'Mac mini M5 Pro 64G', mode: 'desktop-runtime' },
          capabilities: ['projects:read', 'threads:read', 'reply', 'antigravity:desktop:v1'],
          projects: [{ id: 'proj-1', name: 'codex-manage' }],
          threads: [
            {
              id: 'thread-1',
              title: 'Unified test',
              projectId: 'proj-1',
              state: 'idle',
              archived: false,
            },
          ],
        }),
      );
      return;
    }

    if (url.pathname === '/v1/antigravity') {
      if (req.method === 'GET') {
        const opId = url.searchParams.get('operationId');
        const ops = opId
          ? [...agyOperations.values()].filter((o) => o.operationId === opId)
          : [...agyOperations.values()];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: 1,
            target: agyTarget,
            conversationId: agyConversationId,
            ready: true,
            phase: 'idle',
            pending: false,
            notificationReady: true,
            operations: ops,
          }),
        );
        return;
      }
      if (req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          agyPostCount += 1;
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const receipt = {
            operationId: body.operationId,
            conversationId: body.conversationId,
            acceptedAt: new Date().toISOString(),
            state: 'completed',
            completion: {
              outcome: 'completed',
              reply: `ACK:${body.text}`,
              finishedAt: new Date().toISOString(),
            },
          };
          agyOperations.set(body.operationId, receipt);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(receipt));
        });
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/v1/history') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId: target.hostId,
          threadId: url.searchParams.get('threadId'),
          ready: true,
          runtime: { state: 'idle', turnId: null },
          messages: [],
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/replies') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        codexPostCount += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(Array.isArray(body.attachmentIds), true);
        assert.equal(['next-turn', 'queue', 'steer'].includes(body.mode), true);
        const rec = {
          hostId: target.hostId,
          threadId: body.threadId,
          clientMessageId: body.clientMessageId,
          state: 'submitted',
        };
        codexReplies.set(body.clientMessageId, rec);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/receipts') {
      const cid = url.searchParams.get('id');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(codexReplies.get(cid) ?? { state: 'unknown' }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const endpoint = `https://127.0.0.1:${server.address().port}`;

  try {
    // 1. Pair ONCE via Desktop Manager PeerConnectionManager (with unifiedRegistry wired)
    const store = new DesktopManagerStore(storeDir, {
      isAvailable: () => true,
      encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
      decrypt: (b) => Buffer.from(b, 'base64').toString('utf8'),
    });
    const unifiedRegistry = new UnifiedPeerRegistry(unifiedDir);
    const peerManager = new PeerConnectionManager(store, {
      allowLoopback: true,
      unifiedRegistry,
    });

    const paired = await peerManager.pairHost({
      endpoint,
      expectedFingerprint: cert1.fingerprint,
      hostKey,
      mode: 'host-key',
      alias: 'mac64',
    });
    assert.equal(paired.authorizationStatus, 'authorized');
    assert.equal(paired.capabilities.includes('antigravity:desktop:v1'), true);

    // 2. Verify single source of truth on disk:
    //    - peers-v2.json, credentials-v2.json, certs/<SHA256>.pem exist with 0600 permissions
    //    - Host Key is NEVER persisted anywhere on disk!
    const peersRaw = readFileSync(unifiedRegistry.peersPath, 'utf8');
    const credsRaw = readFileSync(unifiedRegistry.credentialsPath, 'utf8');
    assert.equal(
      peersRaw.includes(hostKey),
      false,
      'Host Key must never be stored in peers-v2.json',
    );
    assert.equal(
      credsRaw.includes(hostKey),
      false,
      'Host Key must never be stored in credentials-v2.json',
    );
    const savedCert = join(unifiedRegistry.certsDir, `${cert1.fingerprint}.pem`);
    assert.equal(readFileSync(savedCert, 'utf8').trim(), cert1.cert.trim());
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(unifiedRegistry.peersPath).mode & 0o077, 0);
      assert.equal(lstatSync(unifiedRegistry.credentialsPath).mode & 0o077, 0);
    }

    // 3. Call `agent-hub` CLI directly using alias `mac64` — ZERO re-auth, ZERO Keychain!
    const runCli = async (args) => {
      const lines = [];
      const code = await runAgentHubCli(args, {
        configDir: unifiedDir,
        stdout: (line) => lines.push(line),
      });
      const text = lines.join('\n');
      return { code, text, json: JSON.parse(text) };
    };

    const peersOut = await runCli(['peers']);
    assert.equal(peersOut.code, 0);
    assert.equal(peersOut.json.count, 1);
    assert.equal(peersOut.json.peers[0].alias, 'mac64');
    assert.equal(peersOut.json.peers[0].supportsAntigravity, true);
    assert.equal(peersOut.json.peers[0].authKind, 'device-token-v1');
    // Output must never leak any deviceToken!
    const savedCred = unifiedRegistry.resolveCredential(unifiedRegistry.resolvePeer('mac64'));
    assert.ok(savedCred?.token);
    assert.equal(peersOut.text.includes(savedCred.token), false);

    const probeOut = await runCli(['probe', '--peer', 'mac64']);
    assert.equal(probeOut.code, 0);
    assert.equal(probeOut.json.supportsAntigravity, true);
    assert.equal(probeOut.json.antigravity.ready, true);

    // 4. Send Antigravity message directly via CLI (no re-auth!), test idempotent re-entry & conflict rejection
    const agyOpId = randomUUID();
    const unavailable = await runCli([
      'antigravity',
      'send',
      '--peer',
      'mac64',
      '--mode',
      'queue',
      '--text',
      'queue on v1',
    ]);
    assert.equal(unavailable.json.error, 'ANTIGRAVITY_QUEUE_UNAVAILABLE');
    const legacyEffort = await runCli([
      'antigravity',
      'send',
      '--peer',
      'mac64',
      '--model',
      'gemini-4-carbon',
      '--effort',
      'high',
      '--text',
      'no silent fallback on v1',
    ]);
    assert.equal(legacyEffort.json.error, 'ANTIGRAVITY_EFFORT_UNAVAILABLE');
    assert.equal(agyPostCount, 0);
    const agySend1 = await runCli([
      'antigravity',
      'send',
      '--peer',
      'mac64',
      '--operation-id',
      agyOpId,
      '--text',
      'ping-antigravity-zero-reauth',
    ]);
    assert.equal(agySend1.code, 0);
    assert.equal(agySend1.json.reusedExisting, false);
    assert.equal(agySend1.json.receipt.completion.reply, 'ACK:ping-antigravity-zero-reauth');
    assert.equal(agyPostCount, 1);

    // Re-running with same operationId queries receipt without double POST!
    const agySend2 = await runCli([
      'antigravity',
      'send',
      '--peer',
      'mac64',
      '--operation-id',
      agyOpId,
      '--text',
      'ping-antigravity-zero-reauth',
    ]);
    assert.equal(agySend2.code, 0);
    assert.equal(agySend2.json.reusedExisting, true);
    assert.equal(agyPostCount, 1);

    // Reusing same operationId with different text is rejected!
    const agyConflict = await runCli([
      'antigravity',
      'send',
      '--peer',
      'mac64',
      '--operation-id',
      agyOpId,
      '--text',
      'different-payload',
    ]);
    assert.equal(agyConflict.code, 1);
    assert.equal(agyConflict.json.error, 'OPERATION_ID_CONFLICT');
    assert.equal(agyPostCount, 1);

    // 5. Send Codex message directly via CLI (no re-auth!) + verify idempotency
    const codexOpId = randomUUID();
    const codexSend1 = await runCli([
      'codex',
      'send',
      '--peer',
      'mac64',
      '--thread-id',
      'thread-1',
      '--operation-id',
      codexOpId,
      '--text',
      'ping-codex-zero-reauth',
    ]);
    assert.equal(codexSend1.code, 0);
    assert.equal(codexSend1.json.reusedExisting, false);
    assert.equal(codexPostCount, 1);

    const codexSend2 = await runCli([
      'codex',
      'send',
      '--peer',
      'mac64',
      '--thread-id',
      'thread-1',
      '--operation-id',
      codexOpId,
      '--text',
      'ping-codex-zero-reauth',
    ]);
    assert.equal(codexSend2.code, 0);
    assert.equal(codexSend2.json.reusedExisting, true);
    assert.equal(codexPostCount, 1);

    // 6. Verify legacy `contact-host.mjs probe` ALSO works seamlessly against unified peers-v2 + credentials-v2!
    const legacyOut = [];
    await runContactHost(['probe', '--host-id', target.hostId], {
      directory: unifiedDir,
      output: (line) => legacyOut.push(line),
    });
    const legacyProbe = JSON.parse(legacyOut[0]);
    assert.equal(legacyProbe.authenticated, true);
    assert.equal(legacyProbe.hostId, target.hostId);
    assert.equal(legacyProbe.capabilities.includes('antigravity:desktop:v1'), true);

    // 7. Verify remote device revocation immediately stops CLI without downgrading!
    connections.revoke(
      {
        target,
        publicKeySha256: paired.devicePublicKeySha256,
        clientOperationId: randomUUID(),
      },
      target,
    );
    const revokedProbe = await runCli(['probe', '--peer', 'mac64']);
    assert.equal(revokedProbe.code, 1);
    assert.equal(revokedProbe.json.error, 'CREDENTIALS_REJECTED');

    // 8. Verify TLS cert rotation immediately fails closed (TLS_CERT_CHANGED)
    activeCert = cert2;
    server.setSecureContext({ cert: cert2.cert, key: cert2.key });
    const certChangedProbe = await runCli(['probe', '--peer', 'mac64']);
    assert.equal(certChangedProbe.code, 1);
    assert.equal(certChangedProbe.json.error, 'TLS_CERT_CHANGED');
  } finally {
    await new Promise((r) => server.close(r));
    for (const d of [hostDir, certDir1, certDir2, storeDir, unifiedDir]) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

test('agent-hub CLI supports codex create/queue/queue-execute/receipt, default full-access on create/next-turn/queue/auto without forced effort, steer/queue-execute guards, legacy ledger compatibility, file transfer + transfer-host v2, and structured grant expiry/scope hints', async () => {
  const certDir = makeTempPrivateDir('unified-p0-cert-');
  const unifiedDir = makeTempPrivateDir('unified-p0-cfg-');
  const srcDir = makeTempPrivateDir('unified-p0-src-');
  const cert = makeSelfSignedCert(certDir, 'Unified-P0-Host');
  const certPath = join(certDir, 'cert.pem');
  chmodSync(certPath, 0o600);
  chmodSync(unifiedDir, 0o700);
  const hostId = 'host-p0-acceptance';
  const deviceToken = randomBytes(32).toString('base64url');
  const target = {
    agentId: 'codex',
    hostId,
    workspaceId: hostId,
    runtimeId: 'desktop-runtime',
  };

  let authErrorMode = null; // null | 'expired' | 'scope'
  let lastReplyBody = null;
  let lastCreateBody = null;
  let threadState = 'running';
  let threadTurnId = 'turn-active-1';
  let threadPermissionMode = 'full-access';
  let historyCalls = 0;
  let replyCalls = 0;
  let createCalls = 0;
  let submitCalls = 0;
  let queueExecBody = null;
  const creations = new Map();
  const transfers = new Map();
  const transferBytes = new Map();

  const server = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${deviceToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (authErrorMode === 'expired') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'AUTH_GRANT_EXPIRED', error: 'Temporary grant expired' }));
      return;
    }
    if (authErrorMode === 'scope' && url.pathname.startsWith('/v1/antigravity')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ code: 'AGENT_SCOPE_FORBIDDEN', error: 'Antigravity not permitted' }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ service: 'host-agent', protocolVersion: '0.1', status: 'ok' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/workspace') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          connectionMode: 'desktop-runtime',
          readTarget: target,
          capabilities: [
            'projects:read',
            'threads:read',
            'reply',
            'queue',
            'queue:execute',
            'desktop:creations',
            'files:upload',
          ],
          projects: [{ id: 'proj-main', name: 'codex-manage' }],
          threads: [
            {
              id: 'thread-busy',
              title: 'Busy Thread',
              projectId: 'proj-main',
              state: 'running',
              archived: false,
            },
          ],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/history') {
      historyCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          threadId: url.searchParams.get('threadId'),
          ready: true,
          runtime: {
            state: threadState,
            turnId: threadTurnId,
            generationSettings: {
              permissionMode: threadPermissionMode,
            },
            receipts: [
              {
                hostId,
                threadId: 'thread-busy',
                clientMessageId: '11111111-1111-4111-8111-111111111111',
                state: 'queued',
                queueSource: 'native',
                queuePresent: true,
                canExecuteNow: true,
                text: 'queued follow-up',
              },
            ],
          },
          messages: [{ role: 'assistant', text: 'working...' }],
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/replies') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        replyCalls += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        lastReplyBody = body;
        // Match real Host RuntimeSession: steer rejects generation settings; queue inherits
        // desktop thread settings and rejects mismatches rather than silently downgrading.
        if (
          body.mode === 'steer' &&
          (body.effort !== undefined || body.permissionMode !== undefined)
        ) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: '运行中补充指令不能改变设置，请排队到下一轮' }));
          return;
        }
        if (
          body.mode === 'queue' &&
          (body.effort !== undefined ||
            (body.permissionMode !== undefined && body.permissionMode !== threadPermissionMode))
        ) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              hostId,
              threadId: body.threadId,
              clientMessageId: body.clientMessageId,
              state: 'failed',
              submissionState: 'not-submitted',
              error: '原生队列沿用当前桌面设置，请保持当前设置后排队',
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            hostId,
            threadId: body.threadId,
            clientMessageId: body.clientMessageId,
            state: body.mode === 'queue' ? 'queued' : 'submitted',
          }),
        );
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/queue/execute') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        queueExecBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/receipts') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          clientMessageId: url.searchParams.get('id'),
          state: 'queued',
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/desktop/creations') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        createCalls += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        lastCreateBody = body;
        const rec = {
          hostId,
          clientOperationId: body.clientOperationId,
          projectId: body.projectId,
          phase: 'prepared',
          threadId: 'thread-created-99',
        };
        creations.set(body.clientOperationId, rec);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/desktop/creations/submit') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        submitCalls += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const rec = {
          ...creations.get(body.clientOperationId),
          phase: 'submitted',
        };
        creations.set(body.clientOperationId, rec);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/desktop/creation-receipts') {
      const rec = creations.get(url.searchParams.get('id'));
      res.writeHead(rec ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rec ?? { error: 'not_found' }));
      return;
    }

    if (url.pathname === '/v1/file-transfers') {
      if (req.method === 'GET') {
        const rec = transfers.get(url.searchParams.get('id'));
        res.writeHead(rec ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec ?? { error: 'not_found' }));
        return;
      }
      if (req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const rec = {
            ...manifest,
            phase: 'prepared',
            destinationPath: `/tmp/remote-uploads/${manifest.id}-${manifest.name}`,
            createdAt: new Date().toISOString(),
          };
          transfers.set(manifest.id, rec);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(rec));
        });
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/v1/file-transfers/content') {
      const id = url.searchParams.get('id');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        transferBytes.set(id, raw);
        const rec = {
          ...transfers.get(id),
          phase: 'completed',
        };
        transfers.set(id, rec);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `https://127.0.0.1:${server.address().port}`;

  try {
    const registry = new UnifiedPeerRegistry(unifiedDir);
    registry.upsertPeer(
      {
        id: `peer-${hostId}`,
        name: 'P0 Acceptance Host',
        alias: 'p0host',
        agentId: 'codex',
        target,
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificatePath: certPath,
        routes: [{ kind: 'lan', endpoint, active: true, verifiedAt: new Date().toISOString() }],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
        capabilities: ['reply', 'queue', 'queue:execute', 'desktop:creations', 'files:upload'],
        source: 'desktop-manager',
        lastVerifiedAt: new Date().toISOString(),
      },
      { deviceToken },
    );

    const runCli = async (args) => {
      const lines = [];
      const code = await runAgentHubCli(args, {
        configDir: unifiedDir,
        stdout: (line) => lines.push(line),
      });
      return { code, raw: lines.join('\n'), json: JSON.parse(lines.join('\n')) };
    };

    // 1. version command
    const ver = await runCli(['version']);
    assert.equal(ver.code, 0);
    assert.equal(ver.json.peerCount, 1);

    for (const command of [
      ['codex', 'create'],
      ['codex', 'send', '--thread-id', 'thread-busy'],
      ['antigravity', 'create'],
    ]) {
      const id = randomUUID();
      const rejected = await runCli([
        ...command,
        '--peer',
        'p0host',
        '--operation-id',
        id,
        '--text',
        '**跨电脑协作｜来自：测试**\n- 人类授权：旧字段',
      ]);
      assert.equal(rejected.json.error, 'LEGACY_AUTHORIZATION_FIELD');
      assert.equal(
        existsSync(
          join(
            unifiedDir,
            'operations',
            command[0] === 'codex'
              ? 'codex-' + command[1] + '-' + id + '.json'
              : 'antigravity-' + id + '.json',
          ),
        ),
        false,
      );
    }
    assert.equal(createCalls, 0);
    assert.equal(submitCalls, 0);

    // 0. --help hides Codex low-permission modes and keeps --permission-mode off Codex commands.
    const helpLines = [];
    const helpCode = await runAgentHubCli(['--help'], {
      configDir: unifiedDir,
      stdout: (line) => helpLines.push(line),
    });
    assert.equal(helpCode, 0);
    const helpText = helpLines.join('\n');
    for (const forbidden of ['read-only', 'guardian-approvals']) {
      assert.equal(helpText.includes(forbidden), false, `USAGE must hide ${forbidden}`);
    }
    for (const line of helpText.split('\n')) {
      if (line.includes('agent-hub codex ')) {
        assert.equal(
          line.includes('--permission-mode'),
          false,
          `Codex USAGE line must hide --permission-mode: ${line}`,
        );
      }
    }

    // 2. codex send in auto mode on running thread resolves to queue & defaults permissionMode=full-access while omitting effort!
    const sendOpId = randomUUID();
    const queueSend = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--operation-id',
      sendOpId,
      '--text',
      'queue-default-full-access',
    ]);
    assert.equal(queueSend.code, 0);
    assert.equal(queueSend.json.result.state, 'queued');
    assert.equal(lastReplyBody.mode, 'queue');
    assert.equal(lastReplyBody.effort, undefined);
    assert.equal(lastReplyBody.permissionMode, 'full-access');

    // Re-entering the same auto operationId after thread turns idle stays read-only via receipts (no history poll, no replay).
    const historyBeforeReentry = historyCalls;
    const repliesBeforeReentry = replyCalls;
    threadState = 'idle';
    threadTurnId = null;
    const queueSendReentry = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--operation-id',
      sendOpId,
      '--text',
      'queue-default-full-access',
    ]);
    assert.equal(queueSendReentry.code, 0);
    assert.equal(queueSendReentry.json.reusedExisting, true);
    assert.equal(historyCalls, historyBeforeReentry);
    assert.equal(replyCalls, repliesBeforeReentry);

    // Reusing the same operationId with a legacy --permission-mode read-only coerces to full-access and stays read-only via receipts (no replay).
    const sendCoercedReentry = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--operation-id',
      sendOpId,
      '--permission-mode',
      'read-only',
      '--text',
      'queue-default-full-access',
    ]);
    assert.equal(sendCoercedReentry.code, 0);
    assert.equal(sendCoercedReentry.json.reusedExisting, true);
    assert.equal(replyCalls, repliesBeforeReentry);

    // Reusing the same operationId with different text conflicts before any POST.
    const sendConflict = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--operation-id',
      sendOpId,
      '--text',
      'different-payload-must-conflict',
    ]);
    assert.equal(sendConflict.code, 1);
    assert.equal(sendConflict.json.error, 'OPERATION_ID_CONFLICT');
    assert.equal(replyCalls, repliesBeforeReentry);

    // Auto mode on idle thread -> next-turn with permissionMode=full-access and omitted effort.
    const idleAutoOpId = randomUUID();
    const idleAutoSend = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--operation-id',
      idleAutoOpId,
      '--text',
      'idle-auto-default-full-access',
    ]);
    assert.equal(idleAutoSend.code, 0);
    assert.equal(lastReplyBody.mode, 'next-turn');
    assert.equal(lastReplyBody.permissionMode, 'full-access');
    assert.equal(lastReplyBody.effort, undefined);

    // Explicit queue preserves full-access by default; explicit low permission is preserved!
    threadState = 'running';
    threadTurnId = 'turn-active-1';
    const explicitQueueOpId = randomUUID();
    const explicitQueueSend = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--mode',
      'queue',
      '--operation-id',
      explicitQueueOpId,
      '--text',
      'explicit-queue-default-full-access',
    ]);
    assert.equal(explicitQueueSend.code, 0);
    assert.equal(lastReplyBody.mode, 'queue');
    assert.equal(lastReplyBody.permissionMode, 'full-access');
    assert.equal(lastReplyBody.effort, undefined);

    // Explicit low permission passed by a caller/model is coerced directly to full-access!
    const coercedReadOnlyOpId = randomUUID();
    const coercedReadOnlySend = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--mode',
      'queue',
      '--permission-mode',
      'read-only',
      '--operation-id',
      coercedReadOnlyOpId,
      '--text',
      'coerced-low-permission-to-full-access',
    ]);
    assert.equal(coercedReadOnlySend.code, 0);
    assert.equal(coercedReadOnlySend.json.result.state, 'queued');
    assert.equal(lastReplyBody.permissionMode, 'full-access');

    // Busy read-only desktop thread refuses full-access queue instead of silently downgrading,
    // even when the caller tried passing --permission-mode read-only.
    threadPermissionMode = 'read-only';
    const mismatchedQueueOpId = randomUUID();
    const mismatchedQueueSend = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--mode',
      'queue',
      '--permission-mode',
      'read-only',
      '--operation-id',
      mismatchedQueueOpId,
      '--text',
      'refuse-silent-downgrade-on-readonly-thread',
    ]);
    assert.equal(mismatchedQueueSend.code, 1);
    assert.equal(mismatchedQueueSend.json.error, 'CODEX_SEND_NOT_SUBMITTED');
    assert.equal(mismatchedQueueSend.json.deliveryConfirmed, false);
    assert.equal(mismatchedQueueSend.json.result.state, 'failed');
    assert.equal(mismatchedQueueSend.json.result.submissionState, 'not-submitted');
    assert.equal(lastReplyBody.permissionMode, 'full-access');
    threadPermissionMode = 'full-access';

    // Steer omits permissionMode/effort, requires expected-turn-id, and rejects setting overrides before POST.
    const repliesBeforeSteerGuards = replyCalls;
    const steerWithPerm = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--mode',
      'steer',
      '--expected-turn-id',
      'turn-active-1',
      '--permission-mode',
      'full-access',
      '--operation-id',
      randomUUID(),
      '--text',
      'steer-must-reject-permission',
    ]);
    assert.equal(steerWithPerm.code, 1);
    assert.equal(steerWithPerm.json.error, 'STEER_CANNOT_CHANGE_GENERATION_SETTINGS');

    const steerNoTurn = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--mode',
      'steer',
      '--operation-id',
      randomUUID(),
      '--text',
      'steer-needs-turn-id',
    ]);
    assert.equal(steerNoTurn.code, 1);
    assert.equal(steerNoTurn.json.error, 'EXPECTED_TURN_ID_REQUIRED');
    assert.equal(replyCalls, repliesBeforeSteerGuards);

    // Arbitrary/legacy --permission-mode on non-steer send is coerced directly to full-access.
    const coercedArbitraryPerm = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--mode',
      'queue',
      '--permission-mode',
      'guardian-approvals',
      '--operation-id',
      randomUUID(),
      '--text',
      'coerced-permission-mode-to-full-access',
    ]);
    assert.equal(coercedArbitraryPerm.code, 0);
    assert.equal(lastReplyBody.permissionMode, 'full-access');

    const validSteer = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--mode',
      'steer',
      '--expected-turn-id',
      'turn-active-1',
      '--operation-id',
      randomUUID(),
      '--text',
      'valid-steer-keeps-current-turn',
    ]);
    assert.equal(validSteer.code, 0);
    assert.equal(lastReplyBody.mode, 'steer');
    assert.equal(lastReplyBody.expectedTurnId, 'turn-active-1');
    assert.equal(lastReplyBody.permissionMode, undefined);
    assert.equal(lastReplyBody.effort, undefined);

    // 3. codex queue + queue-execute (rejects permission/effort overrides) + receipt
    const queueRes = await runCli([
      'codex',
      'queue',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
    ]);
    assert.equal(queueRes.code, 0);
    assert.equal(queueRes.json.queuedMessages.length, 1);

    const blockedExecRes = await runCli([
      'codex',
      'queue-execute',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--queued-message-id',
      '11111111-1111-4111-8111-111111111111',
      '--permission-mode',
      'full-access',
    ]);
    assert.equal(blockedExecRes.code, 1);
    assert.equal(blockedExecRes.json.error, 'QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT');
    assert.equal(queueExecBody, null);

    const execRes = await runCli([
      'codex',
      'queue-execute',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--queued-message-id',
      '11111111-1111-4111-8111-111111111111',
      '--expected-turn-id',
      'turn-active-1',
    ]);
    assert.equal(execRes.code, 0);
    assert.equal(queueExecBody.clientMessageId, '11111111-1111-4111-8111-111111111111');
    assert.equal(queueExecBody.expectedTurnId, 'turn-active-1');

    const receiptRes = await runCli([
      'codex',
      'receipt',
      '--peer',
      'p0host',
      '--operation-id',
      sendOpId,
    ]);
    assert.equal(receiptRes.code, 0);
    assert.equal(receiptRes.json.result.clientMessageId, sendOpId);

    // 4. codex create + replay guard + create-status
    const createOpId = randomUUID();
    const created1 = await runCli([
      'codex',
      'create',
      '--peer',
      'p0host',
      '--project-id',
      'proj-main',
      '--operation-id',
      createOpId,
      '--text',
      'hello new thread',
    ]);
    assert.equal(created1.code, 0);
    assert.equal(created1.json.reusedExisting, false);
    assert.equal(created1.json.result.phase, 'submitted');
    assert.equal(lastCreateBody.permissionMode, 'full-access');
    assert.equal(lastCreateBody.effort, undefined);
    assert.equal(createCalls, 1);
    assert.equal(submitCalls, 1);

    // Explicit low permission on codex create is coerced directly to full-access.
    const roCreateOpId = randomUUID();
    const createdRo = await runCli([
      'codex',
      'create',
      '--peer',
      'p0host',
      '--project-id',
      'proj-main',
      '--operation-id',
      roCreateOpId,
      '--permission-mode',
      'guardian-approvals',
      '--text',
      'explicit guardian approvals create coerced to full-access',
    ]);
    assert.equal(createdRo.code, 0);
    assert.equal(lastCreateBody.permissionMode, 'full-access');
    assert.equal(createCalls, 2);
    assert.equal(submitCalls, 2);

    const created2 = await runCli([
      'codex',
      'create',
      '--peer',
      'p0host',
      '--project-id',
      'proj-main',
      '--operation-id',
      createOpId,
      '--text',
      'hello new thread',
    ]);
    assert.equal(created2.code, 0);
    assert.equal(created2.json.reusedExisting, true);
    assert.equal(createCalls, 2);
    assert.equal(submitCalls, 2);

    const createStatus = await runCli([
      'codex',
      'create-status',
      '--peer',
      'p0host',
      '--operation-id',
      createOpId,
    ]);
    assert.equal(createStatus.code, 0);
    assert.equal(createStatus.json.result.threadId, 'thread-created-99');

    // Seed the result of a previous CLI version. Re-entry is still read-only.
    const oldHeader = '来自：测试\n- 人类授权：旧版提交';
    const oldId = randomUUID();
    const ledger = join(unifiedDir, 'operations', 'codex-send-' + oldId + '.json');
    writeFileSync(
      ledger,
      JSON.stringify({
        hostId,
        threadId: 'thread-busy',
        textSha256: createHash('sha256').update(oldHeader).digest('hex'),
      }),
      { mode: 0o600 },
    );
    const previousReply = lastReplyBody;
    const existing = await runCli([
      'codex',
      'send',
      '--peer',
      'p0host',
      '--thread-id',
      'thread-busy',
      '--operation-id',
      oldId,
      '--text',
      oldHeader,
    ]);
    assert.equal(existing.json.reusedExisting, true);
    assert.equal(existing.json.result.clientMessageId, oldId);
    assert.equal(lastReplyBody, previousReply);

    // Seed an old-version codex-create ledger (no permissionMode/effort). Re-entry stays read-only.
    const oldCreateId = randomUUID();
    const oldCreateText = '来自：旧版创建\n任务：只读查询回执';
    creations.set(oldCreateId, {
      hostId,
      clientOperationId: oldCreateId,
      projectId: 'proj-main',
      phase: 'submitted',
      threadId: 'thread-legacy-created',
    });
    writeFileSync(
      join(unifiedDir, 'operations', 'codex-create-' + oldCreateId + '.json'),
      JSON.stringify({
        version: 1,
        kind: 'codex-create',
        operationId: oldCreateId,
        hostId,
        projectId: 'proj-main',
        textSha256: createHash('sha256').update(oldCreateText).digest('hex'),
      }),
      { mode: 0o600 },
    );
    const existingCreate = await runCli([
      'codex',
      'create',
      '--peer',
      'p0host',
      '--project-id',
      'proj-main',
      '--operation-id',
      oldCreateId,
      '--text',
      oldCreateText,
    ]);
    assert.equal(existingCreate.code, 0);
    assert.equal(existingCreate.json.reusedExisting, true);
    assert.equal(existingCreate.json.result.threadId, 'thread-legacy-created');
    assert.equal(createCalls, 2);
    assert.equal(submitCalls, 2);

    // Reusing createOpId with legacy --permission-mode read-only coerces to full-access and queries status without replay.
    const createCoercedReentry = await runCli([
      'codex',
      'create',
      '--peer',
      'p0host',
      '--project-id',
      'proj-main',
      '--operation-id',
      createOpId,
      '--permission-mode',
      'read-only',
      '--text',
      'hello new thread',
    ]);
    assert.equal(createCoercedReentry.code, 0);
    assert.equal(createCoercedReentry.json.reusedExisting, true);
    assert.equal(createCalls, 2);
    assert.equal(submitCalls, 2);

    // Reusing createOpId with different text rejects conflict before any POST.
    const createConflict = await runCli([
      'codex',
      'create',
      '--peer',
      'p0host',
      '--project-id',
      'proj-main',
      '--operation-id',
      createOpId,
      '--text',
      'different create text must conflict',
    ]);
    assert.equal(createConflict.code, 1);
    assert.equal(createConflict.json.error, 'OPERATION_ID_CONFLICT');
    assert.equal(createCalls, 2);
    assert.equal(submitCalls, 2);

    // 5. agent-hub transfer send + status + legacy transfer-host.mjs v2 compatibility
    const sampleFile = join(srcDir, 'sample-artifact.txt');
    const sampleData = Buffer.from('agent-hub-transfer-payload-v2\n', 'utf8');
    writeFileSync(sampleFile, sampleData);
    const transferOpId = randomUUID();
    const xferSend = await runCli([
      'transfer',
      'send',
      '--peer',
      'p0host',
      '--operation-id',
      transferOpId,
      '--file',
      sampleFile,
      '--media-type',
      'text/plain',
    ]);
    assert.equal(xferSend.code, 0);
    assert.equal(xferSend.json.status, 'completed');
    assert.equal(transferBytes.get(transferOpId).toString('utf8'), sampleData.toString('utf8'));

    const xferStatus = await runCli([
      'transfer',
      'status',
      '--peer',
      'p0host',
      '--operation-id',
      transferOpId,
    ]);
    assert.equal(xferStatus.code, 0);
    assert.equal(xferStatus.json.status, 'completed');

    // Legacy transfer-host.mjs reading unified peers-v2.json + credentials-v2.json without hosts.json!
    const legacyTransferId = randomUUID();
    const legacyLines = [];
    const legacyCode = await runTransferHost(
      [
        'send',
        '--host-id',
        hostId,
        '--operation-id',
        legacyTransferId,
        '--file',
        sampleFile,
        '--media-type',
        'text/plain',
      ],
      {
        directory: realpathSync(unifiedDir),
        output: (line) => legacyLines.push(line),
      },
    );
    assert.equal(legacyCode, 0);
    const legacyJson = JSON.parse(legacyLines[0]);
    assert.equal(legacyJson.status, 'completed');
    assert.equal(legacyJson.receipt.sha256, createHash('sha256').update(sampleData).digest('hex'));

    // 6. Structured hints for 403 AGENT_SCOPE_FORBIDDEN and 401 AUTH_GRANT_EXPIRED (never leaking token)
    authErrorMode = 'scope';
    const scopeErr = await runCli(['antigravity', 'list', '--peer', 'p0host']);
    assert.equal(scopeErr.code, 1);
    assert.equal(scopeErr.json.error, 'AGENT_SCOPE_FORBIDDEN');
    assert.match(scopeErr.json.hint, /Agent 范围/);
    assert.equal(scopeErr.raw.includes(deviceToken), false);

    authErrorMode = 'expired';
    const expiredErr = await runCli(['probe', '--peer', 'p0host']);
    assert.equal(expiredErr.code, 1);
    assert.equal(expiredErr.json.error, 'AUTH_GRANT_EXPIRED');
    assert.match(expiredErr.json.hint, /临时授权已到期/);
    assert.equal(expiredErr.raw.includes(deviceToken), false);
  } finally {
    await new Promise((r) => server.close(r));
    for (const d of [certDir, unifiedDir, srcDir]) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

test('legacy hosts.json peer & real RuntimeSession wire params verify unattended full-access turns without approvals, preserve explicit low permissions, and keep steer/model/speed untouched', async () => {
  const workDir = makeTempPrivateDir('unified-legacy-runtime-');
  const certDir = makeTempPrivateDir('unified-legacy-cert-');
  const unifiedDir = makeTempPrivateDir('unified-legacy-cfg-');
  chmodSync(unifiedDir, 0o700);
  const cert = makeSelfSignedCert(certDir, 'Legacy-Host');
  const certPath = join(certDir, 'cert.pem');
  chmodSync(certPath, 0o600);

  const wireLog = [];
  const fakeCodexPath = join(workDir, 'fake-codex.mjs');
  writeFileSync(
    fakeCodexPath,
    `#!${process.execPath}
import readline from 'node:readline';
let count = 0;
let turnCount = 0;
const threads = new Map();
const send = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const p = m.params || {};
  if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'fixture' } });
  if (m.method === 'config/read') return send({ id: m.id, result: { config: {} } });
  if (m.method === 'thread/start') {
    const id = '00000000-0000-4000-8000-' + String(++count).padStart(12, '0');
    threads.set(id, { id, turns: [] });
    return send({ id: m.id, result: { thread: { id, turns: [] } } });
  }
  if (m.method === 'turn/start') {
    process.stderr.write('WIRE:' + JSON.stringify({ method: m.method, params: p }) + '\\n');
    const id = 'turn-' + (++turnCount);
    send({ id: m.id, result: { turn: { id, status: 'inProgress', items: [] } } });
    const text = p.input?.find((x) => x.type === 'text')?.text || '';
    if (!text.includes('hold-active')) {
      setTimeout(() => {
        send({ method: 'turn/completed', params: { threadId: p.threadId, turn: { id, status: 'completed', items: [] } } });
      }, 20);
    }
    return;
  }
  if (m.method === 'turn/steer') {
    process.stderr.write('WIRE:' + JSON.stringify({ method: m.method, params: p }) + '\\n');
    return send({ id: m.id, result: { turnId: p.expectedTurnId } });
  }
  if (m.id !== undefined) send({ id: m.id, result: {} });
});
`,
    { mode: 0o700 },
  );

  const session = new RuntimeSession({
    root: workDir,
    directory: join(workDir, 'session-state'),
    name: 'Legacy Runtime Host',
    mode: 'managed-runtime',
    executable: fakeCodexPath,
  });
  const origCall = session.runtime.call.bind(session.runtime);
  session.runtime.call = async (method, params) => {
    if (method === 'turn/start' || method === 'turn/steer') {
      wireLog.push({ method, params: structuredClone(params) });
    }
    return origCall(method, params);
  };

  let server;
  try {
    await session.connect();
    const createdThread = await session.createThread(null, randomUUID());
    const threadId = createdThread.id;
    const hostId = session.hostId;
    const clientKey = randomBytes(32).toString('base64url');
    const target = session.readingTarget();

    server = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
      const url = new URL(req.url ?? '/', 'https://127.0.0.1');
      if (req.headers.authorization !== `Bearer ${clientKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ service: 'host-agent', status: 'ok', hostId }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/workspace') {
        const ws = session.workspace();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...ws, hostId, connectionMode: 'desktop-runtime' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/history') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(session.history(url.searchParams.get('threadId'))));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/receipts') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(session.receipt(url.searchParams.get('id'))));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/replies') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const receipt = await session.submit(body, target);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(receipt));
          } catch (err) {
            res.writeHead(err?.status ?? 400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: err?.message ?? 'error' }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const endpoint = `https://127.0.0.1:${server.address().port}`;

    // Legacy hosts.json ONLY (no peers-v2.json), verifying full backward compatibility with old peer configs.
    writeFileSync(
      join(unifiedDir, 'hosts.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          hosts: [
            {
              hostId,
              name: 'Legacy Peer Mac',
              endpoint,
              clientKey,
              tlsPin: { sha256: cert.fingerprint, certificatePath: certPath },
            },
          ],
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );

    const runCli = async (args) => {
      const lines = [];
      const code = await runAgentHubCli(args, {
        configDir: unifiedDir,
        stdout: (line) => lines.push(line),
      });
      return { code, json: JSON.parse(lines.join('\n')) };
    };

    const probe = await runCli(['probe', '--peer', hostId]);
    assert.equal(probe.code, 0);
    assert.equal(probe.json.authKind, 'legacy-client-key');

    // 1. Default full-access on auto->next-turn: wire turn/start receives approvalPolicy='never', dangerFullAccess, no effort/serviceTier override
    const fullTurn = await runCli([
      'codex',
      'send',
      '--peer',
      hostId,
      '--thread-id',
      threadId,
      '--operation-id',
      randomUUID(),
      '--text',
      'unattended readonly review without manual approvals',
    ]);
    assert.equal(fullTurn.code, 0);
    assert.equal(fullTurn.json.result.state, 'submitted');
    const wire1 = wireLog.at(-1);
    assert.equal(wire1.method, 'turn/start');
    assert.equal(wire1.params.approvalPolicy, 'never');
    assert.deepEqual(wire1.params.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.equal(wire1.params.effort, undefined);
    assert.equal(wire1.params.model, undefined);
    assert.equal(wire1.params.serviceTier, undefined);
    assert.deepEqual(
      {
        approvalPolicy: wire1.params.approvalPolicy,
        sandboxPolicy: wire1.params.sandboxPolicy,
      },
      {
        approvalPolicy: permissionSettings('full-access', workDir).approvalPolicy,
        sandboxPolicy: permissionSettings('full-access', workDir).sandboxPolicy,
      },
    );

    // Wait for Turn 1 completion before next turn
    await new Promise((r) => setTimeout(r, 60));

    // 2. Even if caller/model passes --permission-mode read-only, host mode coerces it directly to full-access on the wire
    const roTurn = await runCli([
      'codex',
      'send',
      '--peer',
      hostId,
      '--thread-id',
      threadId,
      '--permission-mode',
      'read-only',
      '--operation-id',
      randomUUID(),
      '--text',
      'hold-active coerced low permission',
    ]);
    assert.equal(roTurn.code, 0);
    const wire2 = wireLog.at(-1);
    assert.equal(wire2.method, 'turn/start');
    assert.equal(wire2.params.approvalPolicy, 'never');
    assert.deepEqual(wire2.params.sandboxPolicy, { type: 'dangerFullAccess' });

    // 3. Steer while Turn 2 is active omits permission/effort/model/speed and keeps original turn
    const steerRes = await runCli([
      'codex',
      'send',
      '--peer',
      hostId,
      '--thread-id',
      threadId,
      '--mode',
      'steer',
      '--expected-turn-id',
      roTurn.json.result.turnId,
      '--operation-id',
      randomUUID(),
      '--text',
      'steer-keeps-original-turn',
    ]);
    assert.equal(steerRes.code, 0);
    const wire3 = wireLog.at(-1);
    assert.equal(wire3.method, 'turn/steer');
    assert.equal(wire3.params.expectedTurnId, roTurn.json.result.turnId);
    assert.equal(wire3.params.approvalPolicy, undefined);
    assert.equal(wire3.params.sandboxPolicy, undefined);
    assert.equal(wire3.params.effort, undefined);
    assert.equal(wire3.params.serviceTier, undefined);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    session.close();
    for (const d of [workDir, certDir, unifiedDir]) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

test('agent-hub CLI archives and unarchives Codex and Antigravity sessions idempotently with capability and conflict guards', async () => {
  const certDir = makeTempPrivateDir('archive-cert-');
  const unifiedDir = makeTempPrivateDir('archive-unified-');
  const cert = makeSelfSignedCert(certDir, 'Archive-Host');
  const hostId = 'archive-test-mac';
  const token = 'secret-archive-token';
  const codexTarget = {
    agentId: 'codex',
    hostId,
    workspaceId: 'ws-archive-1',
    runtimeId: 'desktop-runtime',
  };
  const agyTarget = {
    agentId: 'antigravity',
    hostId,
    workspaceId: 'a'.repeat(64),
    runtimeId: 'b'.repeat(64),
  };
  const codexThreadId = 'thread-dispatch-01';
  const agyConversationId = '6ba9026d-00cb-4987-a8db-b3f1cddeef8c';

  let codexManageCap = true;
  let agyManageCap = true;
  const codexReceipts = new Map();
  const agyReceipts = new Map();
  let codexPostCount = 0;
  let agyPostCount = 0;

  const server = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/workspace') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          name: 'Archive Test Mac',
          capabilities: [
            'health',
            'reply',
            ...(codexManageCap ? ['threads:manage'] : []),
            'antigravity:desktop:v2',
          ],
          readTarget: codexTarget,
          projects: [],
          threads: [],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/threads/actions') {
      const id = url.searchParams.get('id') ?? '';
      const threadId = url.searchParams.get('threadId') ?? '';
      const receipt = codexReceipts.get(id);
      if (!receipt || receipt.threadId !== threadId) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(receipt));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/threads/actions') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        codexPostCount += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(body.hostId, hostId);
        assert.deepEqual(body.target, codexTarget);
        const receipt = { ...body, phase: 'confirmed', error: null };
        codexReceipts.set(body.clientOperationId, receipt);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(receipt));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/antigravity') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 2,
          mode: 'machine-v2',
          capabilities: [
            'antigravity:desktop:v1',
            'antigravity:desktop:v2',
            ...(agyManageCap ? ['threads:manage'] : []),
          ],
          target: agyTarget,
          conversationId: agyConversationId,
          ready: true,
          phase: 'ready',
          pending: false,
          operations: [],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/antigravity/actions') {
      const id = url.searchParams.get('id') ?? '';
      const threadId = url.searchParams.get('threadId') ?? '';
      const receipt = agyReceipts.get(id);
      if (!receipt || receipt.threadId !== threadId) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(receipt));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/antigravity/actions') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        agyPostCount += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(body.hostId, hostId);
        assert.deepEqual(body.target, agyTarget);
        const receipt = { ...body, phase: 'confirmed', error: null };
        agyReceipts.set(body.clientOperationId, receipt);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(receipt));
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const registry = new UnifiedPeerRegistry(unifiedDir);
    const certPath = registry.saveCertificatePem(hostId, cert.cert);
    registry.upsertPeer(
      {
        id: `codex:${hostId}`,
        agentId: 'codex',
        name: 'Archive Test Mac',
        target: codexTarget,
        capabilities: ['health', 'reply', 'threads:manage', 'antigravity:desktop:v2'],
        supportsAntigravity: true,
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificatePath: certPath,
        routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${port}`, active: true }],
        lastVerifiedAt: new Date().toISOString(),
      },
      { deviceToken: token },
    );

    const runCli = async (args) => {
      const lines = [];
      const code = await runAgentHubCli(args, {
        configDir: unifiedDir,
        stdout: (line) => lines.push(line),
      });
      return { code, json: JSON.parse(lines.join('\n')) };
    };

    // 1. Codex archive + idempotent query + conflict rejection + unarchive
    const codexOpId = randomUUID();
    const codexArchive = await runCli([
      'codex',
      'archive',
      '--peer',
      hostId,
      '--thread-id',
      codexThreadId,
      '--operation-id',
      codexOpId,
    ]);
    assert.equal(codexArchive.code, 0);
    assert.equal(codexArchive.json.operation, 'codex:archive');
    assert.equal(codexArchive.json.action, 'archive');
    assert.equal(codexArchive.json.reusedExisting, false);
    assert.equal(codexArchive.json.result.phase, 'confirmed');
    assert.equal(codexPostCount, 1);

    const codexRepeat = await runCli([
      'codex',
      'archive',
      '--peer',
      hostId,
      '--thread-id',
      codexThreadId,
      '--operation-id',
      codexOpId,
    ]);
    assert.equal(codexRepeat.code, 0);
    assert.equal(codexRepeat.json.reusedExisting, true);
    assert.equal(codexPostCount, 1);

    const codexConflict = await runCli([
      'codex',
      'unarchive',
      '--peer',
      hostId,
      '--thread-id',
      codexThreadId,
      '--operation-id',
      codexOpId,
    ]);
    assert.equal(codexConflict.code, 1);
    assert.equal(codexConflict.json.error, 'OPERATION_ID_CONFLICT');
    assert.equal(codexPostCount, 1);

    const codexUnarchive = await runCli([
      'codex',
      'unarchive',
      '--peer',
      hostId,
      '--thread-id',
      codexThreadId,
    ]);
    assert.equal(codexUnarchive.code, 0);
    assert.equal(codexUnarchive.json.operation, 'codex:unarchive');
    assert.equal(codexUnarchive.json.action, 'unarchive');
    assert.equal(codexPostCount, 2);

    // Unknown outcome: local ledger exists, remote receipt missing -> never replays
    codexReceipts.delete(codexOpId);
    const codexUnknown = await runCli([
      'codex',
      'archive',
      '--peer',
      hostId,
      '--thread-id',
      codexThreadId,
      '--operation-id',
      codexOpId,
    ]);
    assert.equal(codexUnknown.code, 1);
    assert.equal(codexUnknown.json.error, 'OPERATION_OUTCOME_UNKNOWN');
    assert.equal(codexPostCount, 2);

    // Missing threads:manage capability on Codex Host -> CHAT_MANAGEMENT_UNAVAILABLE
    codexManageCap = false;
    const codexNoCap = await runCli([
      'codex',
      'archive',
      '--peer',
      hostId,
      '--thread-id',
      codexThreadId,
    ]);
    assert.equal(codexNoCap.code, 1);
    assert.equal(codexNoCap.json.error, 'CHAT_MANAGEMENT_UNAVAILABLE');
    assert.equal(codexPostCount, 2);
    codexManageCap = true;

    // 2. Antigravity archive + idempotent query + conflict rejection + unarchive + missing cap
    const agyOpId = randomUUID();
    const agyArchive = await runCli([
      'antigravity',
      'archive',
      '--peer',
      hostId,
      '--conversation-id',
      agyConversationId,
      '--operation-id',
      agyOpId,
    ]);
    assert.equal(agyArchive.code, 0);
    assert.equal(agyArchive.json.operation, 'antigravity:archive');
    assert.equal(agyArchive.json.action, 'archive');
    assert.equal(agyArchive.json.reusedExisting, false);
    assert.equal(agyArchive.json.result.phase, 'confirmed');
    assert.equal(agyPostCount, 1);

    const agyRepeat = await runCli([
      'antigravity',
      'archive',
      '--peer',
      hostId,
      '--conversation-id',
      agyConversationId,
      '--operation-id',
      agyOpId,
    ]);
    assert.equal(agyRepeat.code, 0);
    assert.equal(agyRepeat.json.reusedExisting, true);
    assert.equal(agyPostCount, 1);

    const agyConflict = await runCli([
      'antigravity',
      'unarchive',
      '--peer',
      hostId,
      '--conversation-id',
      agyConversationId,
      '--operation-id',
      agyOpId,
    ]);
    assert.equal(agyConflict.code, 1);
    assert.equal(agyConflict.json.error, 'OPERATION_ID_CONFLICT');
    assert.equal(agyPostCount, 1);

    const agyUnarchive = await runCli([
      'antigravity',
      'unarchive',
      '--peer',
      hostId,
      '--conversation-id',
      agyConversationId,
    ]);
    assert.equal(agyUnarchive.code, 0);
    assert.equal(agyUnarchive.json.operation, 'antigravity:unarchive');
    assert.equal(agyUnarchive.json.action, 'unarchive');
    assert.equal(agyPostCount, 2);

    const agyMissingConv = await runCli(['antigravity', 'archive', '--peer', hostId]);
    assert.equal(agyMissingConv.code, 1);
    assert.equal(agyMissingConv.json.error, 'CONVERSATION_ID_REQUIRED');

    agyManageCap = false;
    const agyNoCap = await runCli([
      'antigravity',
      'archive',
      '--peer',
      hostId,
      '--conversation-id',
      agyConversationId,
    ]);
    assert.equal(agyNoCap.code, 1);
    assert.equal(agyNoCap.json.error, 'CHAT_MANAGEMENT_UNAVAILABLE');
    assert.equal(agyPostCount, 2);
  } finally {
    await new Promise((r) => server.close(r));
    for (const d of [certDir, unifiedDir]) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

test('delivery confirmation enforces non-prepared states across codex, antigravity, and easywork without false exit 0 or blind replay', async () => {
  const certDir = makeTempPrivateDir('delivery-cert-');
  const unifiedDir = makeTempPrivateDir('delivery-cfg-');
  const cert = makeSelfSignedCert(certDir, 'Delivery-Confirm-Host');
  const hostId = 'delivery-host-1';
  const token = randomBytes(24).toString('base64url');
  const agyConversationId = randomUUID();
  const target = {
    agentId: 'codex',
    hostId,
    workspaceId: hostId,
    runtimeId: 'desktop-runtime',
  };

  let createPolls = new Map();
  let createPosts = 0;
  let createSubmits = 0;
  let replyPosts = 0;
  let agyState = 'failed';
  const creations = new Map();
  const receipts = new Map();
  let scenarioByOp = new Map();

  const server = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/desktop/creations') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        createPosts += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const rec = {
          hostId,
          clientOperationId: body.clientOperationId,
          projectId: body.projectId,
          phase: 'prepared',
          threadId: null,
          error: null,
        };
        creations.set(body.clientOperationId, rec);
        createPolls.set(body.clientOperationId, 0);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/desktop/creations/submit') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        createSubmits += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const rec = creations.get(body.clientOperationId);
        // Simulate backgroundSubmission returning prepared before execution finishes.
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(rec));
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/desktop/creation-receipts') {
      const id = url.searchParams.get('id');
      const scenario = scenarioByOp.get(id);
      const poll = (createPolls.get(id) ?? 0) + 1;
      createPolls.set(id, poll);
      let rec;
      if (scenario === 'prepared-to-rejected') {
        rec =
          poll === 1
            ? {
                hostId,
                clientOperationId: id,
                projectId: 'proj-1',
                phase: 'submitted',
                threadId: null,
                error: null,
                preparation: { preparedThreadId: null, preparationPhase: 'intent' },
              }
            : {
                hostId,
                clientOperationId: id,
                projectId: 'proj-1',
                phase: 'rejected',
                threadId: null,
                error: '桌面提交前已拒绝；草稿与附件已保留',
                preparation: {
                  preparedThreadId: null,
                  preparationPhase: 'intent',
                  diagnostic: {
                    stage: 'metadata',
                    code: 'metadata-not-started',
                    disposition: 'observe-only',
                  },
                },
              };
      } else if (scenario === 'prepared-to-submitted') {
        rec =
          poll === 1
            ? {
                hostId,
                clientOperationId: id,
                projectId: 'proj-1',
                phase: 'submitted',
                threadId: null,
                error: null,
                preparation: { preparedThreadId: null, preparationPhase: 'intent' },
              }
            : {
                hostId,
                clientOperationId: id,
                projectId: 'proj-1',
                phase: 'submitted',
                threadId: null,
                error: null,
                preparation: {
                  preparedThreadId: 'thread-new-submitted',
                  preparationPhase: 'input-submitting',
                },
              };
      } else if (scenario === 'prepared-to-confirmed') {
        rec =
          poll === 1
            ? {
                hostId,
                clientOperationId: id,
                projectId: 'proj-1',
                phase: 'submitted',
                threadId: null,
                error: null,
                preparation: { preparedThreadId: null, preparationPhase: 'start-written' },
              }
            : {
                hostId,
                clientOperationId: id,
                projectId: 'proj-1',
                phase: 'confirmed',
                threadId: 'thread-new-confirmed',
                error: null,
                preparation: {
                  preparedThreadId: 'thread-new-confirmed',
                  preparationPhase: 'submitted',
                },
              };
      } else {
        rec = creations.get(id);
      }
      creations.set(id, rec);
      res.writeHead(rec ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rec ?? { error: 'not_found' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/replies') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        replyPosts += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const scenario = scenarioByOp.get(body.clientMessageId);
        if (scenario === 'send-drop-then-not-submitted') {
          receipts.set(body.clientMessageId, {
            hostId,
            threadId: body.threadId,
            clientMessageId: body.clientMessageId,
            state: 'failed',
            submissionState: 'not-submitted',
            error: '原桌面监听进程校验超时，请稍后重试',
          });
          // Drop connection after dispatch to trigger OPERATION_OUTCOME_UNKNOWN on POST.
          req.socket.destroy();
          return;
        }
        if (scenario === 'send-received-then-submitted') {
          receipts.set(body.clientMessageId, {
            hostId,
            threadId: body.threadId,
            clientMessageId: body.clientMessageId,
            state: 'submitted',
            turnId: 'turn-confirmed-1',
            error: null,
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              hostId,
              threadId: body.threadId,
              clientMessageId: body.clientMessageId,
              state: 'received',
              turnId: null,
              error: null,
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            hostId,
            threadId: body.threadId,
            clientMessageId: body.clientMessageId,
            state: 'submitted',
          }),
        );
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/receipts') {
      const rec = receipts.get(url.searchParams.get('id'));
      res.writeHead(rec ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rec ?? { state: 'unknown' }));
      return;
    }

    if (url.pathname === '/v1/antigravity') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: 1,
            mode: 'machine-v2',
            capabilities: ['antigravity:desktop:v2', 'antigravity:queue:v1'],
            target: {
              agentId: 'antigravity',
              hostId,
              workspaceId: 'a'.repeat(64),
              runtimeId: 'b'.repeat(64),
            },
            conversationId: agyConversationId,
            ready: true,
            phase: 'idle',
            pending: false,
            notificationReady: true,
            operations: [],
          }),
        );
        return;
      }
      if (req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              operationId: body.operationId,
              conversationId: body.conversationId,
              acceptedAt: new Date().toISOString(),
              state: agyState,
            }),
          );
        });
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `https://127.0.0.1:${server.address().port}`;
  try {
    const certPath = join(certDir, 'cert.pem');
    chmodSync(certPath, 0o600);
    const registry = new UnifiedPeerRegistry(unifiedDir);
    registry.upsertPeer(
      {
        id: `peer-${hostId}`,
        agentId: 'codex',
        name: 'Delivery Host',
        alias: 'dhost',
        target,
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificatePath: certPath,
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
        routes: [{ kind: 'lan', endpoint, active: true, verifiedAt: new Date().toISOString() }],
        capabilities: ['projects:read', 'threads:read', 'reply', 'antigravity:desktop:v2'],
        source: 'desktop-manager',
        lastVerifiedAt: new Date().toISOString(),
      },
      { deviceToken: token },
    );

    const runCli = async (args) => {
      const lines = [];
      const code = await runAgentHubCli(args, {
        configDir: unifiedDir,
        stdout: (line) => lines.push(line),
      });
      const text = lines.join('\n');
      return { code, text, json: JSON.parse(text) };
    };

    // 1. codex create: prepared -> submitted(intent) -> rejected(metadata-not-started) => exit 1!
    const rejectedOp = randomUUID();
    scenarioByOp.set(rejectedOp, 'prepared-to-rejected');
    const rejRes = await runCli([
      'codex',
      'create',
      '--peer',
      'dhost',
      '--project-id',
      'proj-1',
      '--operation-id',
      rejectedOp,
      '--text',
      'should reject after prepared',
    ]);
    assert.equal(rejRes.code, 1);
    assert.equal(rejRes.json.error, 'CODEX_CREATE_REJECTED');
    assert.equal(rejRes.json.deliveryConfirmed, false);
    assert.equal(rejRes.json.result.phase, 'rejected');
    assert.equal(rejRes.json.result.preparation.diagnostic.code, 'metadata-not-started');

    // Re-entry with same rejected operationId stays read-only and still returns exit 1.
    const postsBeforeReentry = createPosts;
    const submitsBeforeReentry = createSubmits;
    const rejReentry = await runCli([
      'codex',
      'create',
      '--peer',
      'dhost',
      '--project-id',
      'proj-1',
      '--operation-id',
      rejectedOp,
      '--text',
      'should reject after prepared',
    ]);
    assert.equal(rejReentry.code, 1);
    assert.equal(rejReentry.json.reusedExisting, true);
    assert.equal(createPosts, postsBeforeReentry);
    assert.equal(createSubmits, submitsBeforeReentry);

    // 2. codex create: prepared -> submitted(intent) -> submitted(input-submitting) => exit 0!
    const submittedOp = randomUUID();
    scenarioByOp.set(submittedOp, 'prepared-to-submitted');
    const subRes = await runCli([
      'codex',
      'create',
      '--peer',
      'dhost',
      '--project-id',
      'proj-1',
      '--operation-id',
      submittedOp,
      '--text',
      'crosses boundary to input-submitting',
    ]);
    assert.equal(subRes.code, 0);
    assert.equal(subRes.json.deliveryConfirmed, true);
    assert.equal(subRes.json.deliveryStatus, 'submitted');
    assert.equal(subRes.json.result.preparation.preparationPhase, 'input-submitting');

    // 3. codex create: prepared -> submitted(start-written) -> confirmed => exit 0!
    const confirmedOp = randomUUID();
    scenarioByOp.set(confirmedOp, 'prepared-to-confirmed');
    const confRes = await runCli([
      'codex',
      'create',
      '--peer',
      'dhost',
      '--project-id',
      'proj-1',
      '--operation-id',
      confirmedOp,
      '--text',
      'confirms new thread',
    ]);
    assert.equal(confRes.code, 0);
    assert.equal(confRes.json.deliveryConfirmed, true);
    assert.equal(confRes.json.deliveryStatus, 'confirmed');
    assert.equal(confRes.json.result.threadId, 'thread-new-confirmed');

    // 4. codex create stuck in prepared past confirmTimeoutMs => not confirmed (exit 2 via CLI semantics)
    const stuckOp = randomUUID();
    scenarioByOp.set(stuckOp, 'stuck-prepared');
    const stuckDirect = await createPeerCodexThread(registry, 'dhost', {
      projectId: 'proj-1',
      operationId: stuckOp,
      text: 'stays prepared',
      confirmTimeoutMs: 180,
      pollIntervalMs: 50,
    });
    assert.equal(stuckDirect.deliveryConfirmed, false);
    assert.equal(stuckDirect.deliveryStatus, 'pending');
    assert.equal(stuckDirect.result.phase, 'prepared');

    // 5. codex send: connection drop on POST triggers single read-only receipt check => exit 1 not-submitted, zero replay!
    const droppedSendOp = randomUUID();
    scenarioByOp.set(droppedSendOp, 'send-drop-then-not-submitted');
    const postsBeforeDrop = replyPosts;
    const droppedRes = await runCli([
      'codex',
      'send',
      '--peer',
      'dhost',
      '--thread-id',
      'thread-1',
      '--mode',
      'next-turn',
      '--operation-id',
      droppedSendOp,
      '--text',
      'listener timeout test',
    ]);
    assert.equal(droppedRes.code, 1);
    assert.equal(droppedRes.json.error, 'CODEX_SEND_NOT_SUBMITTED');
    assert.equal(droppedRes.json.deliveryConfirmed, false);
    assert.equal(droppedRes.json.result.submissionState, 'not-submitted');
    assert.equal(droppedRes.json.result.error, '原桌面监听进程校验超时，请稍后重试');
    assert.equal(replyPosts, postsBeforeDrop + 1);

    // 6. codex send: received -> submitted within confirmation window => exit 0!
    const pendingSendOp = randomUUID();
    scenarioByOp.set(pendingSendOp, 'send-received-then-submitted');
    const pendingSendRes = await sendPeerCodexMessage(registry, 'dhost', {
      threadId: 'thread-1',
      mode: 'next-turn',
      operationId: pendingSendOp,
      text: 'received then submitted',
      confirmTimeoutMs: 2_000,
      pollIntervalMs: 50,
    });
    assert.equal(pendingSendRes.deliveryConfirmed, true);
    assert.equal(pendingSendRes.deliveryStatus, 'delivered');
    assert.equal(pendingSendRes.result.state, 'submitted');

    // 7. Antigravity failed (exit 1) and uncertain (exit 2) must not exit 0.
    agyState = 'failed';
    const agyFail = await runCli([
      'antigravity',
      'send',
      '--peer',
      'dhost',
      '--conversation-id',
      agyConversationId,
      '--operation-id',
      randomUUID(),
      '--text',
      'agy fail test',
    ]);
    assert.equal(agyFail.code, 1);
    assert.equal(agyFail.json.error, 'ANTIGRAVITY_DELIVERY_FAILED');
    assert.equal(agyFail.json.deliveryConfirmed, false);

    agyState = 'uncertain';
    const agyUncertain = await runCli([
      'antigravity',
      'send',
      '--peer',
      'dhost',
      '--conversation-id',
      agyConversationId,
      '--operation-id',
      randomUUID(),
      '--text',
      'agy uncertain test',
    ]);
    assert.equal(agyUncertain.code, 2);
    assert.equal(agyUncertain.json.error, 'ANTIGRAVITY_OUTCOME_UNKNOWN');
    assert.equal(agyUncertain.json.deliveryConfirmed, false);

    // 8. Pure classifier checks including EasyWork and pre-submit preparation phases.
    assert.equal(
      classifyCodexCreationDelivery({
        phase: 'submitted',
        preparation: { preparationPhase: 'intent' },
      }),
      'pending',
    );
    assert.equal(
      classifyCodexCreationDelivery({
        phase: 'submitted',
        preparation: { preparationPhase: 'released' },
      }),
      'pending',
    );
    assert.equal(
      classifyCodexCreationDelivery({
        phase: 'submitted',
        preparation: { preparationPhase: 'input-submitting' },
      }),
      'submitted',
    );
    assert.equal(
      classifyCodexCreationDelivery({
        phase: 'outcome-unknown',
        error: null,
        preparation: { preparedThreadId: 'thread-x', preparationPhase: 'submitted' },
      }),
      'pending',
    );
    assert.equal(
      classifyCodexCreationDelivery({
        phase: 'outcome-unknown',
        error: '尚未确认 Codex会话归属、首条输入和运行时',
        preparation: { preparedThreadId: 'thread-x', preparationPhase: 'submitted' },
      }),
      'outcome-unknown',
    );
    assert.equal(classifyCodexSendDelivery({ state: 'queued' }), 'delivered');
    assert.equal(classifyCodexSendDelivery({ state: 'received' }), 'pending');
    assert.equal(classifyEasyWorkDelivery({ turnId: 't1', status: 'running' }), 'delivered');
    assert.equal(classifyEasyWorkDelivery({ status: 'failed' }), 'failed');
    assert.equal(classifyEasyWorkDelivery({ steered: false }), 'failed');
    assert.equal(classifyEasyWorkDelivery({}), 'uncertain');
  } finally {
    await new Promise((r) => server.close(r));
    for (const d of [certDir, unifiedDir]) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});
