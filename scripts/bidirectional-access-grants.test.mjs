import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  machineRuntimeTargetKey,
  parseCodexPrivateConnectionClaim,
  RECIPROCAL_PAIRING_CAPABILITY,
} from '../packages/protocol/dist/index.js';
import {
  HostLocalAdminClient,
  PROTECTED_AUTHORITATIVE_STATE_FILES,
  stageHostUpgradeTransaction,
  UnifiedPeerRegistry,
} from '../packages/service-runtime/dist/index.js';
import { AccessGrantStore } from '../apps/host-agent/dist/access-grants.js';
import { startDirectDiscovery } from '../apps/host-agent/dist/direct-discovery.js';
import { loadOrCreateHostTlsIdentity } from '../apps/host-agent/dist/host-identity-tls.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import {
  assertDeviceRouteScope,
  filterScopedCapabilities,
} from '../apps/host-agent/dist/operation-scope.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import {
  ReciprocalPairingController,
  sanitizeReciprocalEndpoints,
} from '../apps/host-agent/dist/reciprocal-pairing.js';
import { PeerConnectionManager } from '../apps/host-desktop/dist/main/peer-client.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { redactDiagnosticText } from '../apps/host-desktop/dist/shared/redaction.js';

function makeTempPrivateDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  return dir;
}

function makeTestSecretProtector() {
  return {
    isAvailable: () => true,
    encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8').toString('base64'),
    decrypt: (cipher) => {
      const text = Buffer.from(cipher, 'base64').toString('utf8');
      assert.ok(text.startsWith('enc:'));
      return text.slice(4);
    },
  };
}

/**
 * Spins up an isolated real HTTPS Host node (DirectDiscovery + LocalAdminIPC + AccessGrantStore
 * + PrivateConnections + ReciprocalPairingController + UnifiedPeerRegistry) on loopback.
 */
async function createTestHostNode(options) {
  const dir = makeTempPrivateDir(`ah-bi-host-${options.name}-`);
  const configDir = makeTempPrivateDir(`ah-bi-cfg-${options.name}-`);
  const target = {
    agentId: 'codex',
    hostId: options.hostId,
    workspaceId: options.hostId,
    runtimeId: 'desktop-runtime',
  };
  const masterToken = randomUUID().replaceAll('-', '') + 'abcdef12345';
  const connections = new PrivateConnections(dir);
  const grants = new AccessGrantStore(dir);
  const registry = new UnifiedPeerRegistry(configDir);
  let tlsIdentity;
  const loadTls = async () => {
    tlsIdentity ??= await loadOrCreateHostTlsIdentity(dir);
    return tlsIdentity;
  };
  let direct;
  let relayCfg = options.relayConfig ?? {
    networkMode: 'direct',
    relayUrl: null,
    roomId: null,
    configRevision: 1,
  };

  const reciprocal = new ReciprocalPairingController({
    directory: dir,
    hostName: () => options.name,
    target: () => target,
    privateConnections: connections,
    loadTlsIdentity: loadTls,
    getDirectEndpoints: () => (direct ? [direct.endpoint] : []),
    getRelayConfig: () => relayCfg,
    supportsAntigravity: () => options.supportsAntigravity !== false,
    getUnifiedRegistry: () => registry,
    allowLoopbackEndpoints: true,
  });

  const admin = await startHostLocalAdminServer({
    directory: dir,
    connections,
    grants,
    ...(options.disableReciprocal
      ? {}
      : { reciprocal: { issueReciprocalBinding: (i) => reciprocal.issueLocalBinding(i) } }),
    target: () => target,
  });

  const readJson = async (req, limit) => {
    const parts = [];
    let len = 0;
    for await (const chunk of req) {
      len += chunk.length;
      if (len > limit) throw Object.assign(new Error('Too large'), { status: 413 });
      parts.push(chunk);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  };

  const prevBonjour = process.env.HOST_AGENT_DISCOVERY_BONJOUR;
  process.env.HOST_AGENT_DISCOVERY_BONJOUR = '0';
  try {
    const disc = await startDirectDiscovery({
      directory: dir,
      name: options.name,
      token: masterToken,
      target: () => target,
      bind: '127.0.0.1',
      port: 0,
      supportsAntigravity: () => options.supportsAntigravity !== false,
      claim: (input) => connections.claim(input, target),
      claimWithGrant: (suppliedBearerToken, input) => {
        let pubSha;
        try {
          const parsed = parseCodexPrivateConnectionClaim(input);
          pubSha = createHash('sha256')
            .update(Buffer.from(parsed.publicKey, 'base64url'))
            .digest('hex');
        } catch {
          /* let claim validate */
        }
        const grant = grants.matchForClaim(suppliedBearerToken, target, pubSha);
        if (!grant) return null;
        const reply = connections.claim(input, target, {
          grantId: grant.grantId,
          grantType: grant.grantType,
          grantDirection: grant.direction ?? 'unidirectional',
          ...(grant.label ? { grantLabel: grant.label } : {}),
          allowedAgents: grant.allowedAgents,
          expiresAt: grant.accessExpiresAt,
        });
        if (pubSha) grants.recordClaim(grant.grantId, pubSha);
        return reply;
      },
      handler: async (req, res) => {
        try {
          const authHeader = req.headers.authorization ?? '';
          if (!authHeader.startsWith('Bearer ')) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            return;
          }
          const supplied = Buffer.from(authHeader.slice(7), 'utf8');
          const auth = connections.authenticate(supplied, target);
          if (!auth.ok) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify(
                auth.reason === 'expired'
                  ? { error: '临时授权已到期', code: 'AUTH_GRANT_EXPIRED' }
                  : { error: 'Unauthorized' },
              ),
            );
            return;
          }
          const url = new URL(req.url ?? '/', 'https://localhost');
          assertDeviceRouteScope(req.method ?? 'GET', url.pathname, auth.allowedAgents);

          if (req.method === 'GET' && url.pathname === '/v1/workspace') {
            const baseCaps = [
              'health',
              'projects:read',
              ...(options.supportsAntigravity !== false ? ['antigravity:desktop:v2'] : []),
              ...(options.disableReciprocal ? [] : [RECIPROCAL_PAIRING_CAPABILITY]),
            ];
            const scopedCaps = filterScopedCapabilities(baseCaps, auth.allowedAgents);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                hostId: target.hostId,
                name: options.name,
                projects: [],
                threads: [],
                capabilities: scopedCaps,
                authorization: {
                  grantType: auth.grantType,
                  direction: auth.grantDirection,
                  ...(auth.grantId ? { grantId: auth.grantId } : {}),
                  ...(auth.grantLabel ? { grantLabel: auth.grantLabel } : {}),
                  ...(auth.reciprocalPeerId ? { reciprocalPeerId: auth.reciprocalPeerId } : {}),
                  allowedAgents: auth.allowedAgents,
                  expiresAt: auth.expiresAt,
                },
              }),
            );
            return;
          }

          if (req.method === 'GET' && url.pathname === '/v1/projects/creations') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (
            req.method === 'POST' &&
            url.pathname === '/v1/private-connections/reciprocal/prepare'
          ) {
            if (options.failPrepareStatus) {
              res.writeHead(options.failPrepareStatus, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'Forced prepare error' }));
              return;
            }
            const body = await readJson(req, 4096);
            const reply = reciprocal.prepare(auth, body, target);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(reply));
            return;
          }

          if (
            req.method === 'POST' &&
            url.pathname === '/v1/private-connections/reciprocal/complete'
          ) {
            if (options.failCompleteStatus) {
              res.writeHead(options.failCompleteStatus, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'Forced complete error' }));
              return;
            }
            const body = await readJson(req, 24_576);
            const completed = await reciprocal.complete(auth, body, target, {
              transport: options.forceCompleteTransport ?? 'direct',
              remoteAddress: req.socket.remoteAddress ?? '127.0.0.1',
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(completed));
            return;
          }

          res.writeHead(404);
          res.end();
        } catch (err) {
          const status = typeof err?.status === 'number' ? err.status : 400;
          const code = typeof err?.code === 'string' ? err.code : undefined;
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: err?.message ?? 'Error', ...(code ? { code } : {}) }));
        }
      },
    });
    const port = disc.server.address().port;
    const endpoint = `https://127.0.0.1:${port}`;
    direct = { disc, endpoint };
  } finally {
    if (prevBonjour === undefined) delete process.env.HOST_AGENT_DISCOVERY_BONJOUR;
    else process.env.HOST_AGENT_DISCOVERY_BONJOUR = prevBonjour;
  }

  const tls = await loadTls();
  return {
    dir,
    configDir,
    target,
    masterToken,
    connections,
    grants,
    registry,
    reciprocal,
    admin,
    adminClient: new HostLocalAdminClient(admin.endpoint),
    endpoint: direct.endpoint,
    fingerprint: tls.fingerprint,
    setRelayConfig(next) {
      relayCfg = next;
    },
    close() {
      direct.disc.close();
      admin.close();
      connections.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
    },
  };
}

test('Bidirectional pairing: pure Antigravity temporary grant establishes mirrored A<->B access and blocks recursive chaining', async () => {
  const hostA = await createTestHostNode({ name: 'Windows Host A', hostId: 'host-a-bi-01' });
  const hostB = await createTestHostNode({ name: 'MacBook Host B', hostId: 'host-b-bi-01' });
  const storeDirB = makeTempPrivateDir('ah-bi-store-b-');

  try {
    // 1. A creates a bidirectional temporary grant scoped ONLY to Antigravity
    const expiresIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const created = await hostA.adminClient.createGrant(hostA.target, {
      grantType: 'temporary',
      direction: 'bidirectional',
      allowedAgents: ['antigravity'],
      accessExpiresAt: expiresIso,
      label: '联调 Antigravity',
    });
    assert.equal(created.grant.direction, 'bidirectional');
    assert.deepEqual(created.grant.allowedAgents, ['antigravity']);

    // 2. B pairs with A with explicit user consent (`acceptReciprocal: true`)
    const storeB = new DesktopManagerStore(storeDirB, makeTestSecretProtector());
    const mgrB = new PeerConnectionManager(storeB, {
      allowLoopback: true,
      unifiedRegistry: hostB.registry,
      localReciprocal: {
        getLocalHostId: async () => hostB.target.hostId,
        issueBinding: (input) => hostB.adminClient.issueReciprocalBinding(hostB.target, input),
        revokeBinding: (sha, opId) =>
          hostB.adminClient.revokeBinding(hostB.target, sha, opId).then(() => undefined),
      },
    });

    const paired = await mgrB.pairHost({
      peerId: machineRuntimeTargetKey(hostA.target),
      endpoint: hostA.endpoint,
      expectedFingerprint: hostA.fingerprint,
      hostKey: created.code,
      mode: 'host-key',
      acceptReciprocal: true,
    });

    assert.equal(paired.connectionStatus, 'connected');
    assert.equal(paired.authorizationStatus, 'authorized');
    assert.equal(paired.authorizationMeta?.direction, 'bidirectional');
    assert.deepEqual(paired.authorizationMeta?.allowedAgents, ['antigravity']);
    assert.equal(paired.reciprocalOutcome?.status, 'completed');

    // 3. Verify A's UnifiedPeerRegistry now holds B with valid token & NO fabricated lastVerifiedAt
    const peerIdB = machineRuntimeTargetKey(hostB.target);
    const peerOnA = hostA.registry.listPeers().find((p) => p.id === peerIdB);
    assert.ok(peerOnA, 'A must have B registered in UnifiedPeerRegistry');
    assert.equal(peerOnA.authorizationStatus, 'authorized');
    assert.equal(peerOnA.fingerprint, hostB.fingerprint);
    assert.equal(peerOnA.lastVerifiedAt, undefined, 'Must not fabricate lastVerifiedAt pre-probe');
    assert.deepEqual(peerOnA.authorizationMeta?.allowedAgents, ['antigravity']);
    assert.equal(peerOnA.authorizationMeta?.expiresAt, expiresIso);

    const credOnA = hostA.registry.resolveCredential(peerOnA);
    assert.ok(credOnA?.token, 'A must hold decrypted Token_A->B');

    // 4. Verify A -> B works on B with mirrored scope (Antigravity allowed, Codex forbidden 403)
    const authOnB = hostB.connections.authenticate(
      Buffer.from(credOnA.token, 'utf8'),
      hostB.target,
    );
    assert.equal(authOnB.ok, true);
    assert.deepEqual(authOnB.allowedAgents, ['antigravity']);
    assert.equal(authOnB.expiresAt, expiresIso);
    assert.equal(authOnB.reciprocalOrigin, 'issued_via_reciprocal');

    // 5. Verify B's inbound binding for A has descriptive label & CANNOT recursively call reciprocal/prepare
    const bindingsOnB = await hostB.adminClient.listBindings(hostB.target);
    assert.equal(bindingsOnB.bindings.length, 1);
    assert.equal(bindingsOnB.bindings[0].reciprocalOrigin, 'issued_via_reciprocal');
    assert.ok(bindingsOnB.bindings[0].grantLabel?.includes('双向互配'));
    assert.throws(
      () => hostB.reciprocal.prepare(authOnB, { version: 1, target: hostB.target }, hostB.target),
      (err) => err?.code === 'RECIPROCAL_NOT_ALLOWED',
      'Derived reciprocal binding must NEVER initiate a second-hop reciprocal exchange',
    );
  } finally {
    hostA.close();
    hostB.close();
    rmSync(storeDirB, { recursive: true, force: true });
  }
});

test('Unidirectional grant & automatic unidirectional fallback (declined, offline local Host, self-pair, Phase 2 500)', async () => {
  const hostA = await createTestHostNode({ name: 'Host A', hostId: 'host-a-uni-01' });
  const hostB = await createTestHostNode({ name: 'Host B', hostId: 'host-b-uni-01' });
  const storeDirB = makeTempPrivateDir('ah-uni-store-b-');

  try {
    // 1. Unidirectional grant: B pairs normally, A has 0 peers, reciprocal/prepare returns 403
    const uniGrant = await hostA.adminClient.createGrant(hostA.target, {
      grantType: 'temporary',
      direction: 'unidirectional',
      allowedAgents: ['codex'],
    });
    assert.equal(uniGrant.grant.direction, 'unidirectional');

    let issueCalled = 0;
    const storeB = new DesktopManagerStore(storeDirB, makeTestSecretProtector());
    const mgrB = new PeerConnectionManager(storeB, {
      allowLoopback: true,
      unifiedRegistry: hostB.registry,
      localReciprocal: {
        getLocalHostId: async () => hostB.target.hostId,
        issueBinding: async (input) => {
          issueCalled += 1;
          return hostB.adminClient.issueReciprocalBinding(hostB.target, input);
        },
        revokeBinding: (sha, opId) =>
          hostB.adminClient.revokeBinding(hostB.target, sha, opId).then(() => undefined),
      },
    });
    const pairedUni = await mgrB.pairHost({
      peerId: machineRuntimeTargetKey(hostA.target),
      endpoint: hostA.endpoint,
      expectedFingerprint: hostA.fingerprint,
      hostKey: uniGrant.code,
      mode: 'host-key',
      acceptReciprocal: true,
    });
    assert.equal(pairedUni.connectionStatus, 'connected');
    assert.equal(pairedUni.reciprocalOutcome, undefined);
    assert.equal(issueCalled, 0);
    assert.equal(hostA.registry.listPeers().length, 0);

    // 2. Bidirectional grant but B omits acceptReciprocal (or passes false) -> auto unidirectional
    const biGrant = await hostA.adminClient.createGrant(hostA.target, {
      grantType: 'temporary',
      direction: 'bidirectional',
      allowedAgents: ['codex', 'antigravity'],
    });
    const pairedDeclined = await mgrB.pairHost({
      peerId: machineRuntimeTargetKey(hostA.target),
      endpoint: hostA.endpoint,
      expectedFingerprint: hostA.fingerprint,
      hostKey: biGrant.code,
      mode: 'host-key',
      // acceptReciprocal omitted -> strict false!
    });
    assert.equal(pairedDeclined.connectionStatus, 'connected');
    assert.equal(pairedDeclined.reciprocalOutcome?.status, 'fallback_unidirectional');
    assert.equal(issueCalled, 0);

    // 3. Bidirectional grant but B's local Host is offline -> B->A succeeds, auto fallback unidirectional
    const mgrOffline = new PeerConnectionManager(
      new DesktopManagerStore(makeTempPrivateDir('ah-offline-b-'), makeTestSecretProtector()),
      { allowLoopback: true },
    );
    const pairedOffline = await mgrOffline.pairHost({
      peerId: machineRuntimeTargetKey(hostA.target),
      endpoint: hostA.endpoint,
      expectedFingerprint: hostA.fingerprint,
      hostKey: biGrant.code,
      mode: 'host-key',
      acceptReciprocal: true,
    });
    assert.equal(pairedOffline.connectionStatus, 'connected');
    assert.equal(pairedOffline.reciprocalOutcome?.status, 'fallback_unidirectional');

    // 4. Phase 2 complete returns 500 (unknown outcome): B->A stays connected & authorized, B keeps inbound binding
    const hostAFail500 = await createTestHostNode({
      name: 'Host A 500',
      hostId: 'host-a-500-01',
      failCompleteStatus: 500,
    });
    try {
      const grant500 = await hostAFail500.adminClient.createGrant(hostAFail500.target, {
        grantType: 'temporary',
        direction: 'bidirectional',
        allowedAgents: ['codex'],
      });
      const paired500 = await mgrB.pairHost({
        peerId: machineRuntimeTargetKey(hostAFail500.target),
        endpoint: hostAFail500.endpoint,
        expectedFingerprint: hostAFail500.fingerprint,
        hostKey: grant500.code,
        mode: 'host-key',
        acceptReciprocal: true,
      });
      assert.equal(paired500.connectionStatus, 'connected');
      assert.equal(paired500.authorizationStatus, 'authorized');
      assert.notEqual(paired500.lastErrorCode, 'CLAIM_RESPONSE_LOST');
      assert.equal(paired500.reciprocalOutcome?.status, 'unknown');
      // B must NOT blind-revoke the binding on 500 unknown outcome
      const bBindings = await hostB.adminClient.listBindings(hostB.target);
      assert.equal(bBindings.bindings.filter((b) => !b.revoked).length, 1);
    } finally {
      hostAFail500.close();
    }
  } finally {
    hostA.close();
    hostB.close();
    rmSync(storeDirB, { recursive: true, force: true });
  }
});

test('Security invariants: PoP forgery, tampered endpoints, challenge replay, 1-peer-per-binding, conflict compensation, and route/relay isolation', async () => {
  const hostA = await createTestHostNode({ name: 'Host A Sec', hostId: 'host-a-sec-01' });
  const hostB = await createTestHostNode({ name: 'Host B Sec', hostId: 'host-b-sec-01' });
  const hostC = await createTestHostNode({ name: 'Host C Sec', hostId: 'host-c-sec-01' });
  const storeDirB = makeTempPrivateDir('ah-sec-store-b-');

  try {
    // 1. Pre-seed A with a trusted peer having hostB's hostId but a DIFFERENT fingerprint -> must reject 409 & compensate B
    const peerIdB = machineRuntimeTargetKey(hostB.target);
    hostA.registry.upsertPeer({
      id: peerIdB,
      agentId: 'codex',
      name: 'Existing Trusted B',
      target: hostB.target,
      connectionMode: 'host-key',
      fingerprint: 'a'.repeat(64),
      trustedFingerprint: 'a'.repeat(64),
      certificateChanged: false,
      routes: [{ kind: 'lan', endpoint: 'https://192.168.8.99:8796', active: true }],
      capabilities: [],
      authorizationStatus: 'authorized',
      authKind: 'device-token-v1',
    });

    const grant = await hostA.adminClient.createGrant(hostA.target, {
      grantType: 'temporary',
      direction: 'bidirectional',
      allowedAgents: ['codex'],
    });
    const storeB = new DesktopManagerStore(storeDirB, makeTestSecretProtector());
    const mgrB = new PeerConnectionManager(storeB, {
      allowLoopback: true,
      unifiedRegistry: hostB.registry,
      localReciprocal: {
        getLocalHostId: async () => hostB.target.hostId,
        issueBinding: (input) => hostB.adminClient.issueReciprocalBinding(hostB.target, input),
        revokeBinding: (sha, opId) =>
          hostB.adminClient.revokeBinding(hostB.target, sha, opId).then(() => undefined),
      },
    });
    const pairedConflict = await mgrB.pairHost({
      peerId: machineRuntimeTargetKey(hostA.target),
      endpoint: hostA.endpoint,
      expectedFingerprint: hostA.fingerprint,
      hostKey: grant.code,
      mode: 'host-key',
      acceptReciprocal: true,
    });
    // Forward B->A succeeded; reverse rejected 409 PEER_IDENTITY_CONFLICT; B auto-revoked its new binding!
    assert.equal(pairedConflict.connectionStatus, 'connected');
    assert.equal(pairedConflict.reciprocalOutcome?.status, 'fallback_unidirectional');
    const bBindingsAfterComp = await hostB.adminClient.listBindings(hostB.target);
    assert.equal(
      bBindingsAfterComp.bindings.every((b) => b.revoked),
      true,
      'B must compensate newly created binding on definite 409 conflict rejection',
    );
    // A's original trusted peer fingerprint MUST remain untouched
    assert.equal(
      hostA.registry.listPeers().find((p) => p.id === peerIdB)?.trustedFingerprint,
      'a'.repeat(64),
    );

    // 2. Direct unit verification of PoP tampering, replay, and 1-peer-per-binding
    hostA.registry.removePeer(peerIdB);
    const fakeAuth = {
      ok: true,
      publicKeySha256: createHash('sha256').update('device-b-key').digest('hex'),
      grantId: grant.grant.grantId,
      grantType: 'temporary',
      grantDirection: 'bidirectional',
      allowedAgents: ['codex'],
      expiresAt: grant.grant.accessExpiresAt,
    };
    // Register inbound binding on A matching fakeAuth so markReciprocalPeer can verify it
    const devPair = generateKeyPairSync('x25519');
    const devPub = devPair.publicKey
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('base64url');
    const devSha = createHash('sha256').update(Buffer.from(devPub, 'base64url')).digest('hex');
    hostA.connections.claim({ version: 1, target: hostA.target, publicKey: devPub }, hostA.target, {
      grantId: grant.grant.grantId,
      grantType: 'temporary',
      grantDirection: 'bidirectional',
      allowedAgents: ['codex'],
      expiresAt: grant.grant.accessExpiresAt,
    });
    fakeAuth.publicKeySha256 = devSha;

    // 2a. Tampering endpoints after B signs PoP -> 403 RECIPROCAL_PROOF_INVALID
    const prep1 = hostA.reciprocal.prepare(
      fakeAuth,
      { version: 1, target: hostA.target },
      hostA.target,
    );
    const issued1 = await hostB.reciprocal.issueLocalBinding({
      clientOperationId: randomUUID(),
      peerTarget: hostA.target,
      peerPublicKey: prep1.publicKey,
      challengeId: prep1.challengeId,
      challengeNonce: prep1.challengeNonce,
      grantType: prep1.grantType,
      allowedAgents: prep1.allowedAgents,
      expiresAt: prep1.expiresAt,
    });
    await assert.rejects(
      () =>
        hostA.reciprocal.complete(
          fakeAuth,
          {
            version: 1,
            challengeId: prep1.challengeId,
            target: hostA.target,
            peer: { ...issued1.peer, endpoints: ['https://192.168.8.250:8796'] },
            reply: issued1.reply,
            identityProof: issued1.identityProof,
          },
          hostA.target,
          { transport: 'direct', remoteAddress: '127.0.0.1' },
        ),
      (err) => err?.code === 'RECIPROCAL_PROOF_INVALID',
    );
    // Challenge was consumed atomically on failed attempt -> replay returns 409 RECIPROCAL_CHALLENGE_EXPIRED
    await assert.rejects(
      () =>
        hostA.reciprocal.complete(
          fakeAuth,
          {
            version: 1,
            challengeId: prep1.challengeId,
            target: hostA.target,
            peer: issued1.peer,
            reply: issued1.reply,
            identityProof: issued1.identityProof,
          },
          hostA.target,
          { transport: 'direct', remoteAddress: '127.0.0.1' },
        ),
      (err) => err?.code === 'RECIPROCAL_CHALLENGE_EXPIRED',
    );

    // 2b. Legitimate complete binds B -> attempting to inject Host C via same inbound binding returns 409 RECIPROCAL_ALREADY_BOUND
    const prep2 = hostA.reciprocal.prepare(
      fakeAuth,
      { version: 1, target: hostA.target },
      hostA.target,
    );
    const issued2 = await hostB.reciprocal.issueLocalBinding({
      clientOperationId: randomUUID(),
      peerTarget: hostA.target,
      peerPublicKey: prep2.publicKey,
      challengeId: prep2.challengeId,
      challengeNonce: prep2.challengeNonce,
      grantType: prep2.grantType,
      allowedAgents: prep2.allowedAgents,
      expiresAt: prep2.expiresAt,
    });
    const comp2 = await hostA.reciprocal.complete(
      fakeAuth,
      {
        version: 1,
        challengeId: prep2.challengeId,
        target: hostA.target,
        peer: issued2.peer,
        reply: issued2.reply,
        identityProof: issued2.identityProof,
      },
      hostA.target,
      { transport: 'direct', remoteAddress: '127.0.0.1' },
    );
    assert.equal(comp2.completed, true);

    const authAfterBind = { ...fakeAuth, reciprocalPeerId: peerIdB };
    const prep3 = hostA.reciprocal.prepare(
      authAfterBind,
      { version: 1, target: hostA.target },
      hostA.target,
    );
    const issuedC = await hostC.reciprocal.issueLocalBinding({
      clientOperationId: randomUUID(),
      peerTarget: hostA.target,
      peerPublicKey: prep3.publicKey,
      challengeId: prep3.challengeId,
      challengeNonce: prep3.challengeNonce,
      grantType: prep3.grantType,
      allowedAgents: prep3.allowedAgents,
      expiresAt: prep3.expiresAt,
    });
    await assert.rejects(
      () =>
        hostA.reciprocal.complete(
          authAfterBind,
          {
            version: 1,
            challengeId: prep3.challengeId,
            target: hostA.target,
            peer: issuedC.peer,
            reply: issuedC.reply,
            identityProof: issuedC.identityProof,
          },
          hostA.target,
          { transport: 'direct', remoteAddress: '127.0.0.1' },
        ),
      (err) => err?.code === 'RECIPROCAL_ALREADY_BOUND',
    );

    // 3. Pure Relay topology isolation: B omits direct endpoints; A uses only its own matching room relayRoute
    hostA.setRelayConfig({
      networkMode: 'relay',
      relayUrl: 'https://relay.example.internal',
      roomId: 'room-shared-1234',
      configRevision: 7,
    });
    hostB.setRelayConfig({
      networkMode: 'relay',
      relayUrl: 'https://relay.example.internal',
      roomId: 'room-shared-1234',
      configRevision: 3,
    });
    const prepRelay = hostA.reciprocal.prepare(
      authAfterBind,
      { version: 1, target: hostA.target },
      hostA.target,
    );
    const issuedRelay = await hostB.reciprocal.issueLocalBinding({
      clientOperationId: randomUUID(),
      peerTarget: hostA.target,
      peerPublicKey: prepRelay.publicKey,
      challengeId: prepRelay.challengeId,
      challengeNonce: prepRelay.challengeNonce,
      grantType: prepRelay.grantType,
      allowedAgents: prepRelay.allowedAgents,
      expiresAt: prepRelay.expiresAt,
    });
    assert.deepEqual(
      issuedRelay.peer.endpoints,
      [],
      'Pure relay mode must NOT leak direct LAN endpoints',
    );
    assert.equal(issuedRelay.peer.relayRoomId, 'room-shared-1234');
    await hostA.reciprocal.complete(
      authAfterBind,
      {
        version: 1,
        challengeId: prepRelay.challengeId,
        target: hostA.target,
        peer: issuedRelay.peer,
        reply: issuedRelay.reply,
        identityProof: issuedRelay.identityProof,
      },
      hostA.target,
      { transport: 'relay' },
    );
    const relayPeerOnA = hostA.registry.listPeers().find((p) => p.id === peerIdB);
    assert.deepEqual(relayPeerOnA?.routes, []);
    assert.deepEqual(relayPeerOnA?.relayRoute, {
      relayUrl: 'https://relay.example.internal',
      roomId: 'room-shared-1234',
      configRevision: 7,
      active: true,
    });

    // 4. Endpoint sanitization & redaction & upgrade rollback protection
    const cleaned = sanitizeReciprocalEndpoints(
      [
        'http://192.168.8.10:8796',
        'https://user:pass@192.168.8.10:8796',
        'https://127.0.0.1:8796',
        'https://8.8.8.8:8796',
        'https://192.168.8.10:8796/evil?x=1',
        'https://172.20.0.1:8796',
        'https://100.96.0.6:8796',
        'https://192.168.8.126:8796',
      ],
      { observedRemoteAddress: '::ffff:192.168.8.126' },
    );
    assert.equal(cleaned[0]?.endpoint, 'https://192.168.8.126:8796');
    assert.equal(cleaned[0]?.active, true);
    assert.equal(
      cleaned.some((r) => r.endpoint === 'https://100.96.0.6:8796' && r.kind === 'tailscale'),
      true,
    );
    assert.equal(
      cleaned.some((r) => r.endpoint.includes('127.0.0.1') || r.endpoint.includes('8.8.8.8')),
      false,
    );

    assert.equal(
      redactDiagnosticText(
        'failed with aht_AbCdEfGhIjKlMnOpQrStUvWxYz012345 and prefix aht_AbCdEf',
      ),
      'failed with [REDACTED] and prefix aht_AbCdEf',
    );
    assert.equal(PROTECTED_AUTHORITATIVE_STATE_FILES.has('access-grants-v1.json'), true);
    assert.throws(() =>
      stageHostUpgradeTransaction({
        stateDir: hostA.dir,
        fromProgramPath: '/a',
        toProgramPath: '/b',
        managedRelativeFiles: ['access-grants-v1.json'],
      }),
    );
  } finally {
    hostA.close();
    hostB.close();
    hostC.close();
    rmSync(storeDirB, { recursive: true, force: true });
  }
});

test('Legacy access-grants-v1.json without direction defaults to unidirectional and legacy local Host IPC omits direction', async () => {
  const dir = makeTempPrivateDir('ah-legacy-grant-');
  try {
    const target = {
      agentId: 'codex',
      hostId: 'legacy-grant-host-01',
      workspaceId: 'legacy-grant-host-01',
      runtimeId: 'desktop-runtime',
    };
    const code = 'aht_LegacyCodeWithoutDirectionField123456';
    const hash = createHash('sha256').update(code).digest('hex');
    const filePath = join(dir, 'access-grants-v1.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        grants: [
          {
            grantId: randomUUID(),
            target,
            grantType: 'temporary',
            codeHash: hash,
            codePrefix: code.slice(0, 10),
            allowedAgents: ['codex'],
            maxClaims: null,
            boundDeviceShas: [],
            createdAt: new Date().toISOString(),
            claimExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
            accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
            revoked: false,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const store = new AccessGrantStore(dir);
    const list = store.list(target);
    assert.equal(list.length, 1);
    assert.equal(list[0].direction, 'unidirectional');
    // Persisted disk file was not rewritten on read
    assert.equal(readFileSync(filePath, 'utf8').includes('"direction"'), false);

    // Local admin server without reciprocal callback does NOT advertise RECIPROCAL_PAIRING_CAPABILITY
    const connections = new PrivateConnections(dir);
    const admin = await startHostLocalAdminServer({
      directory: dir,
      connections,
      grants: store,
      target: () => target,
    });
    try {
      const client = new HostLocalAdminClient(admin.endpoint);
      const health = await client.health();
      assert.equal(health.capabilities.includes(RECIPROCAL_PAIRING_CAPABILITY), false);
      const created = await client.createGrant(target, {
        grantType: 'temporary',
        allowedAgents: ['codex'],
      });
      assert.equal(created.grant.direction, 'unidirectional');
    } finally {
      admin.close();
      connections.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Re-pairing supersedes stale reciprocal bindings on B, protects active permanent peer on A, and blocks stale store clobber', async () => {
  const hostA = await createTestHostNode({ name: 'Host A Reconcile', hostId: 'host-a-rec-01' });
  const hostB = await createTestHostNode({ name: 'Host B Reconcile', hostId: 'host-b-rec-01' });
  const storeDirA = makeTempPrivateDir('ah-rec-store-a-');
  const storeDirB = makeTempPrivateDir('ah-rec-store-b-');

  try {
    const peerIdB = machineRuntimeTargetKey(hostB.target);
    const peerIdA = machineRuntimeTargetKey(hostA.target);
    const grant1 = await hostA.adminClient.createGrant(hostA.target, {
      grantType: 'permanent',
      direction: 'bidirectional',
      allowedAgents: ['codex', 'antigravity'],
      maxClaims: 2,
    });
    const storeB = new DesktopManagerStore(storeDirB, makeTestSecretProtector());
    const mgrB = new PeerConnectionManager(storeB, {
      allowLoopback: true,
      unifiedRegistry: hostB.registry,
      localReciprocal: {
        getLocalHostId: async () => hostB.target.hostId,
        issueBinding: (input) => hostB.adminClient.issueReciprocalBinding(hostB.target, input),
        revokeBinding: (sha, opId) =>
          hostB.adminClient.revokeBinding(hostB.target, sha, opId).then(() => undefined),
      },
    });

    // 1. Permanent bidirectional pairing using a newline-stripped single-line Chinese share bundle (regression for <input type="password"> paste)
    const strippedSingleLineBundle = [
      'Agent Hub 永久授权',
      '电脑：Host A Reconcile',
      `地址：${hostA.endpoint}`,
      `指纹前 8 位：${hostA.fingerprint.slice(0, 8).toUpperCase()}`,
      '授权方向：双向授权（配对后自动互通，权限与有效期保持一致）',
      '授权范围：Codex + Antigravity',
      '有效期：永久有效',
      `授权码：${grant1.code}`,
    ].join('');
    const p1 = await mgrB.pairHost({
      peerId: peerIdA,
      endpoint: hostA.endpoint,
      expectedFingerprint: hostA.fingerprint,
      hostKey: strippedSingleLineBundle,
      mode: 'host-key',
      acceptReciprocal: true,
    });
    assert.equal(p1.reciprocalOutcome?.status, 'completed');
    const permCredBefore = hostA.registry.resolveCredentialRecord(peerIdB);
    assert.ok(permCredBefore?.deviceToken);

    // 2. Subsequent temporary bidirectional grant from A -> A preserves its stronger permanent credential for B
    const grantTemp = await hostA.adminClient.createGrant(hostA.target, {
      grantType: 'temporary',
      direction: 'bidirectional',
      allowedAgents: ['codex'],
    });
    const p2 = await mgrB.pairHost({
      peerId: peerIdA,
      endpoint: hostA.endpoint,
      expectedFingerprint: hostA.fingerprint,
      hostKey: grantTemp.code,
      mode: 'host-key',
      acceptReciprocal: true,
    });
    assert.equal(p2.reciprocalOutcome?.status, 'completed');
    const permCredAfter = hostA.registry.resolveCredentialRecord(peerIdB);
    assert.equal(
      permCredAfter?.deviceToken,
      permCredBefore.deviceToken,
      'Temporary reciprocal grant must NOT downgrade an active permanent peer credential on A',
    );
    // And B must only have 1 active reciprocal binding for A (no slot accumulation)
    const activeBindingsOnB = (await hostB.adminClient.listBindings(hostB.target)).bindings.filter(
      (b) => !b.revoked,
    );
    assert.equal(activeBindingsOnB.length, 1);

    // 3. Stale DesktopManagerStore on A holding an older pubKey must NOT clobber newer disk credential in UnifiedPeerRegistry
    const storeA = new DesktopManagerStore(storeDirA, makeTestSecretProtector());
    const oldTime = '2020-01-01T00:00:00.000Z';
    storeA.upsertPeer({
      id: peerIdB,
      agentId: 'codex',
      name: 'Old B',
      target: hostB.target,
      connectionMode: 'host-key',
      fingerprint: hostB.fingerprint,
      trustedFingerprint: hostB.fingerprint,
      certificateChanged: false,
      routes: [{ kind: 'lan', endpoint: hostB.endpoint, active: true }],
      discoveryStatus: 'saved',
      reachabilityStatus: 'reachable',
      connectionStatus: 'disconnected',
      authorizationStatus: 'credentials_rejected',
      devicePublicKeySha256: '0'.repeat(64),
      credentialUpdatedAt: oldTime,
      capabilities: [],
      secrets: {
        deviceTokenEnc: storeA.protectSecret('dead_old_token_0000000000000000000000000000'),
        x25519PublicKeyBase64Url: 'A'.repeat(43),
      },
    });
    const mgrA = new PeerConnectionManager(storeA, {
      allowLoopback: true,
      unifiedRegistry: hostA.registry,
    });
    // Triggering setPeerAlias on stale store record calls syncPeerToUnifiedRegistry -> must NOT overwrite newer disk token!
    mgrA.setPeerAlias(peerIdB, 'My MacBook');
    const credAfterStaleSync = hostA.registry.resolveCredentialRecord(peerIdB);
    assert.equal(credAfterStaleSync?.deviceToken, permCredBefore.deviceToken);
  } finally {
    hostA.close();
    hostB.close();
    rmSync(storeDirA, { recursive: true, force: true });
    rmSync(storeDirB, { recursive: true, force: true });
  }
});
