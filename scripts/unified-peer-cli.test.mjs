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
import { runAgentHubCli, UnifiedPeerRegistry } from '../packages/service-runtime/dist/index.js';
import { main as runContactHost } from '../skills/cross-host-agent-coordination/scripts/contact-host.mjs';
import { main as runTransferHost } from '../skills/cross-host-agent-coordination/scripts/transfer-host.mjs';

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
    //    - peers-v2.json, credentials-v2.json, certs/<hostId>.pem exist with 0600 permissions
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
    assert.equal(existsSync(join(unifiedRegistry.certsDir, `${target.hostId}.pem`)), true);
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

test('agent-hub CLI supports codex create/queue/queue-execute/receipt, smart queue send without forced effort/permission, file transfer + transfer-host v2, and structured grant expiry/scope hints', async () => {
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
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          threadId: url.searchParams.get('threadId'),
          ready: true,
          runtime: {
            state: 'running',
            turnId: 'turn-active-1',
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
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        lastReplyBody = body;
        // Real Host rejects queue replies carrying effort/permissionMode
        if (
          body.mode === 'queue' &&
          (body.effort !== undefined || body.permissionMode !== undefined)
        ) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: '原生队列沿用当前桌面设置，请保持当前设置后排队' }));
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

    // 2. codex send in auto mode on running thread resolves to queue & omits effort/permissionMode!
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
      'queue-without-overriding-settings',
    ]);
    assert.equal(queueSend.code, 0);
    assert.equal(lastReplyBody.mode, 'queue');
    assert.equal(lastReplyBody.effort, undefined);
    assert.equal(lastReplyBody.permissionMode, undefined);

    // 3. codex queue + queue-execute + receipt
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
    assert.equal(createCalls, 1);
    assert.equal(submitCalls, 1);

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
    assert.equal(createCalls, 1);
    assert.equal(submitCalls, 1);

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
