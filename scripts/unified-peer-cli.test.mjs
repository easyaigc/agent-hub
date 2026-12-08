import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { PeerConnectionManager } from '../apps/host-desktop/dist/main/peer-client.js';
import { runAgentHubCli, UnifiedPeerRegistry } from '../packages/service-runtime/dist/index.js';
import { main as runContactHost } from '../skills/codex-host-connect/scripts/contact-host.mjs';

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
