import assert from 'node:assert/strict';
import {
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexPrivateConnectionContext } from '../packages/protocol/dist/index.js';
import { HostLocalAdminClient } from '../packages/service-runtime/dist/index.js';
import {
  AccessGrantStore,
  DEFAULT_TEMPORARY_GRANT_TTL_MS,
} from '../apps/host-agent/dist/access-grants.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';

function makeDeviceKey() {
  const pair = generateKeyPairSync('x25519');
  const publicKey = pair.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64url');
  const publicKeySha256 = createHash('sha256')
    .update(Buffer.from(publicKey, 'base64url'))
    .digest('hex');
  return { pair, publicKey, publicKeySha256 };
}

function decryptClaimReply(reply, devicePrivateKey) {
  const context = Buffer.from(codexPrivateConnectionContext(reply.target, reply.publicKey));
  const rawEph = Buffer.from(reply.ephemeralPublicKey, 'base64url');
  const secret = diffieHellman({
    privateKey: devicePrivateKey,
    publicKey: createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), rawEph]),
      format: 'der',
      type: 'spki',
    }),
  });
  const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), context, 32));
  const nonce = Buffer.from(reply.nonce, 'base64url');
  const ct = Buffer.from(reply.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(context);
  decipher.setAuthTag(ct.subarray(ct.length - 16));
  return Buffer.concat([
    decipher.update(ct.subarray(0, ct.length - 16)),
    decipher.final(),
  ]).toString('utf8');
}

test('Access grants: 24h default TTL, multi-device sharing, never persists plaintext, expiry eviction, extension, and revoke', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-grants-test-'));
  const target = {
    agentId: 'codex',
    hostId: 'grant-host-001',
    workspaceId: 'grant-host-001',
    runtimeId: 'desktop-runtime',
  };
  const connections = new PrivateConnections(dir);
  const grants = new AccessGrantStore(dir);
  const evicted = [];
  const unsub = connections.onRevoked((sha) => evicted.push(sha));
  const admin = await startHostLocalAdminServer({
    directory: dir,
    connections,
    grants,
    target: () => target,
  });

  try {
    const client = new HostLocalAdminClient(admin.endpoint);
    const health = await client.health();
    assert.ok(health.capabilities.includes('access-grants:v1'));

    // 1. Default temporary grant: 24h TTL + unlimited multi-device sharing (maxClaims === null)
    const beforeCreate = Date.now();
    const createdTemp = await client.createGrant(target, {
      grantType: 'temporary',
      allowedAgents: ['codex', 'antigravity'],
      label: '多设备联调',
    });
    assert.ok(createdTemp.code.startsWith('aht_'));
    assert.equal(createdTemp.grant.grantType, 'temporary');
    assert.equal(createdTemp.grant.maxClaims, null);
    assert.equal(createdTemp.grant.status, 'pending');
    assert.deepEqual(createdTemp.grant.allowedAgents, ['codex', 'antigravity']);
    const expMs = Date.parse(createdTemp.grant.accessExpiresAt);
    assert.ok(
      Math.abs(expMs - (beforeCreate + DEFAULT_TEMPORARY_GRANT_TTL_MS)) < 5_000,
      'Default temporary grant TTL must be 24 hours',
    );

    // Verify plaintext authorization code is NEVER written to disk
    const rawGrantsFile = readFileSync(join(dir, 'access-grants-v1.json'), 'utf8');
    assert.equal(rawGrantsFile.includes(createdTemp.code), false);

    // 2. Two distinct devices share the SAME temporary grant code!
    const devA = makeDeviceKey();
    const devB = makeDeviceKey();
    for (const dev of [devA, devB]) {
      const matched = grants.matchForClaim(
        Buffer.from(createdTemp.code, 'utf8'),
        target,
        dev.publicKeySha256,
      );
      assert.ok(matched);
      const reply = connections.claim({ version: 1, target, publicKey: dev.publicKey }, target, {
        grantId: matched.grantId,
        grantType: matched.grantType,
        grantLabel: matched.label,
        allowedAgents: matched.allowedAgents,
        expiresAt: matched.accessExpiresAt,
      });
      grants.recordClaim(matched.grantId, dev.publicKeySha256);
      dev.token = decryptClaimReply(reply, dev.pair.privateKey);
    }

    const listedAfterShare = await client.listGrants(target);
    const sharedSummary = listedAfterShare.grants.find(
      (g) => g.grantId === createdTemp.grant.grantId,
    );
    assert.equal(sharedSummary?.status, 'active');
    assert.equal(sharedSummary?.claimedCount, 2);

    const authA = connections.authenticate(Buffer.from(devA.token), target);
    const authB = connections.authenticate(Buffer.from(devB.token), target);
    assert.equal(authA.ok, true);
    assert.equal(authB.ok, true);

    // 3. Extend expiry via Local Admin IPC -> propagates to BOTH bound devices
    const extendedIso = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
    const extendedGrant = await client.updateGrantExpiry(
      target,
      createdTemp.grant.grantId,
      extendedIso,
    );
    assert.equal(extendedGrant.accessExpiresAt, extendedIso);
    const bindingsAfterExtend = await client.listBindings(target);
    for (const dev of [devA, devB]) {
      const b = bindingsAfterExtend.bindings.find((x) => x.publicKeySha256 === dev.publicKeySha256);
      assert.equal(b?.expiresAt, extendedIso);
      assert.equal(b?.grantType, 'temporary');
    }

    // 4. Revoke shared temporary grant -> revokes and evicts BOTH devices immediately!
    const revokedGrant = await client.revokeGrant(target, createdTemp.grant.grantId);
    assert.equal(revokedGrant.status, 'revoked');
    assert.ok(evicted.includes(devA.publicKeySha256));
    assert.ok(evicted.includes(devB.publicKeySha256));
    assert.equal(connections.authenticate(Buffer.from(devA.token), target).ok, false);
    assert.equal(connections.authenticate(Buffer.from(devB.token), target).ok, false);
    assert.throws(
      () => grants.matchForClaim(Buffer.from(createdTemp.code, 'utf8'), target),
      (err) => err?.code === 'AUTH_GRANT_REVOKED',
    );

    // 5. Short-lived temporary grant expires automatically and triggers channel eviction!
    const shortExp = new Date(Date.now() + 1_150).toISOString();
    const shortTemp = await client.createGrant(target, {
      grantType: 'temporary',
      allowedAgents: ['antigravity'],
      accessExpiresAt: shortExp,
      label: '仅 Antigravity 短时',
    });
    const devC = makeDeviceKey();
    const matchedShort = grants.matchForClaim(
      Buffer.from(shortTemp.code, 'utf8'),
      target,
      devC.publicKeySha256,
    );
    assert.ok(matchedShort);
    const replyC = connections.claim({ version: 1, target, publicKey: devC.publicKey }, target, {
      grantId: matchedShort.grantId,
      grantType: matchedShort.grantType,
      grantLabel: matchedShort.label,
      allowedAgents: matchedShort.allowedAgents,
      expiresAt: matchedShort.accessExpiresAt,
    });
    grants.recordClaim(matchedShort.grantId, devC.publicKeySha256);
    const tokenC = decryptClaimReply(replyC, devC.pair.privateKey);
    const beforeExpAuth = connections.authenticate(Buffer.from(tokenC), target);
    assert.equal(beforeExpAuth.ok, true);
    if (beforeExpAuth.ok) {
      assert.deepEqual(beforeExpAuth.allowedAgents, ['antigravity']);
    }

    // Wait past expiry -> scheduler evicts channel + authenticate returns reason: 'expired'
    await new Promise((r) => setTimeout(r, 1_350));
    assert.ok(evicted.includes(devC.publicKeySha256), 'Expiry scheduler must evict active channel');
    const afterExpAuth = connections.authenticate(Buffer.from(tokenC), target);
    assert.equal(afterExpAuth.ok, false);
    if (!afterExpAuth.ok) {
      assert.equal(afterExpAuth.reason, 'expired');
    }
    assert.equal(connections.identify(Buffer.from(tokenC), target), null);

    // 6. Single-claim permanent grant rejects second device with AUTH_GRANT_CLAIM_LIMIT
    const permGrant = await client.createGrant(target, {
      grantType: 'permanent',
      allowedAgents: ['codex'],
      maxClaims: 1,
      label: '单机永久 Codex',
    });
    assert.ok(permGrant.code.startsWith('ahp_'));
    assert.equal(permGrant.grant.accessExpiresAt, null);
    const devD = makeDeviceKey();
    const devE = makeDeviceKey();
    const mD = grants.matchForClaim(
      Buffer.from(permGrant.code, 'utf8'),
      target,
      devD.publicKeySha256,
    );
    assert.ok(mD);
    connections.claim({ version: 1, target, publicKey: devD.publicKey }, target, {
      grantId: mD.grantId,
      grantType: mD.grantType,
      allowedAgents: mD.allowedAgents,
      expiresAt: null,
    });
    grants.recordClaim(mD.grantId, devD.publicKeySha256);
    // Same device retry is idempotent
    assert.ok(
      grants.matchForClaim(Buffer.from(permGrant.code, 'utf8'), target, devD.publicKeySha256),
    );
    // Different device hits claim limit
    assert.throws(
      () => grants.matchForClaim(Buffer.from(permGrant.code, 'utf8'), target, devE.publicKeySha256),
      (err) => err?.code === 'AUTH_GRANT_CLAIM_LIMIT',
    );

    // 7. Prune removes expired & revoked grants while preserving active permanent grant
    const pruned = await client.pruneGrants(target);
    assert.equal(pruned.removedCount, 2);
    const afterPrune = await client.listGrants(target);
    assert.equal(afterPrune.grants.length, 1);
    assert.equal(afterPrune.grants[0]?.grantId, permGrant.grant.grantId);
  } finally {
    unsub();
    admin.close();
    connections.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('End-to-end HTTPS pairing with shared temporary grant, scope filtering, expiry -> 授权已到期 UI state', async () => {
  const { startDirectDiscovery } = await import('../apps/host-agent/dist/direct-discovery.js');
  const { parseCodexPrivateConnectionClaim } = await import('../packages/protocol/dist/index.js');
  const { DesktopManagerStore } = await import('../apps/host-desktop/dist/main/store.js');
  const { PeerConnectionManager } = await import('../apps/host-desktop/dist/main/peer-client.js');
  const { probeHttpsHostDescriptor } = await import('../apps/host-desktop/dist/main/discovery.js');
  const { resolvePeerRowPresentation } =
    await import('../apps/host-desktop/dist/shared/peer-status.js');

  const prevBonjour = process.env.HOST_AGENT_DISCOVERY_BONJOUR;
  process.env.HOST_AGENT_DISCOVERY_BONJOUR = '0';

  const hostDir = mkdtempSync(join(tmpdir(), 'agent-hub-e2e-host-'));
  const storeDirA = mkdtempSync(join(tmpdir(), 'agent-hub-e2e-devA-'));
  const storeDirB = mkdtempSync(join(tmpdir(), 'agent-hub-e2e-devB-'));
  const target = {
    agentId: 'codex',
    hostId: 'e2e-grant-host-001',
    workspaceId: 'e2e-grant-host-001',
    runtimeId: 'desktop-runtime',
  };
  const masterToken = 'master-host-secret-token-1234567890';
  const connections = new PrivateConnections(hostDir);
  const grants = new AccessGrantStore(hostDir);
  let direct;
  try {
    direct = await startDirectDiscovery({
      directory: hostDir,
      name: 'E2E Grant Mac',
      token: masterToken,
      target: () => target,
      supportsAntigravity: () => true,
      claim: (input) => connections.claim(input, target),
      claimWithGrant: (suppliedBearer, input) => {
        const parsed = parseCodexPrivateConnectionClaim(input);
        const pubSha = createHash('sha256')
          .update(Buffer.from(parsed.publicKey, 'base64url'))
          .digest('hex');
        const matched = grants.matchForClaim(suppliedBearer, target, pubSha);
        if (!matched) return null;
        const reply = connections.claim(input, target, {
          grantId: matched.grantId,
          grantType: matched.grantType,
          ...(matched.label ? { grantLabel: matched.label } : {}),
          allowedAgents: matched.allowedAgents,
          expiresAt: matched.accessExpiresAt,
        });
        grants.recordClaim(matched.grantId, pubSha);
        return reply;
      },
      handler: async (req, res) => {
        const supplied = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
        const auth = connections.authenticate(supplied, target);
        if (!auth.ok) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify(
              auth.reason === 'expired'
                ? { error: '临时授权已到期', code: 'AUTH_GRANT_EXPIRED' }
                : { error: 'unauthorized' },
            ),
          );
          return;
        }
        const pathname = new URL(req.url ?? '/', 'https://localhost').pathname;
        if (pathname === '/v1/antigravity' && !auth.allowedAgents.includes('antigravity')) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'forbidden', code: 'AGENT_SCOPE_FORBIDDEN' }));
          return;
        }
        if (pathname === '/v1/projects' && !auth.allowedAgents.includes('codex')) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'forbidden', code: 'AGENT_SCOPE_FORBIDDEN' }));
          return;
        }
        if (pathname === '/v1/workspace') {
          const allCaps = ['health', 'projects:read', 'antigravity:desktop:v2'];
          const scopedCaps = allCaps.filter((c) =>
            c === 'health'
              ? true
              : c.startsWith('antigravity:')
                ? auth.allowedAgents.includes('antigravity')
                : auth.allowedAgents.includes('codex'),
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              host: { id: target.hostId, name: 'E2E Grant Mac' },
              capabilities: scopedCaps,
              authorization: {
                grantType: auth.grantType,
                grantId: auth.grantId,
                grantLabel: auth.grantLabel,
                allowedAgents: auth.allowedAgents,
                expiresAt: auth.expiresAt,
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      },
      port: 0,
      bind: '127.0.0.1',
    });

    const port = direct.server.address().port;
    const endpoint = `https://127.0.0.1:${port}`;
    const probed = await probeHttpsHostDescriptor(endpoint, { allowLoopback: true });
    // Verify /host v1 JSON payload strictly conforms to codex-host-discovery-v1.schema.json (no extra keys breaking shipped iOS/Android MobileCore)
    const { readFile } = await import('node:fs/promises');
    const httpsMod = await import('node:https');
    const { default: Ajv } = await import('ajv');
    const discoverySchema = JSON.parse(
      await readFile('packages/protocol/schemas/codex-host-discovery-v1.schema.json', 'utf8'),
    );
    const validateDiscovery = new Ajv({ allErrors: true }).compile(discoverySchema);
    const rawHostDesc = await new Promise((res, rej) => {
      httpsMod
        .get(`${endpoint}/host`, { rejectUnauthorized: false }, (r) => {
          let s = '';
          r.setEncoding('utf8');
          r.on('data', (c) => (s += c));
          r.on('end', () => res(JSON.parse(s)));
        })
        .on('error', rej);
    });
    assert.equal(validateDiscovery(rawHostDesc), true, JSON.stringify(validateDiscovery.errors));
    assert.equal('platform' in rawHostDesc, false);
    assert.equal('supportedAgents' in rawHostDesc, false);

    // Issue a short-lived (1.3s) multi-device temporary grant scoped ONLY to Antigravity
    const created = grants.create(
      {
        grantType: 'temporary',
        allowedAgents: ['antigravity'],
        accessExpiresAt: new Date(Date.now() + 1_300).toISOString(),
        label: '双设备临时 Antigravity',
      },
      target,
    );
    assert.equal(created.grant.maxClaims, null);

    // TWO distinct PeerConnectionManager devices pair using the SAME temporary grant code!
    const testProtector = {
      isAvailable: () => true,
      encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
      decrypt: (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
    };
    const mgrA = new PeerConnectionManager(new DesktopManagerStore(storeDirA, testProtector), {
      allowLoopback: true,
    });
    const mgrB = new PeerConnectionManager(new DesktopManagerStore(storeDirB, testProtector), {
      allowLoopback: true,
    });

    const pairedA = await mgrA.pairHost({
      peerId: 'devA',
      endpoint,
      expectedFingerprint: probed.tlsPeerFingerprint,
      hostKey: created.code,
      mode: 'host-key',
    });
    const pairedB = await mgrB.pairHost({
      peerId: 'devB',
      endpoint,
      expectedFingerprint: probed.tlsPeerFingerprint,
      hostKey: created.code,
      mode: 'host-key',
    });

    for (const paired of [pairedA, pairedB]) {
      assert.equal(paired.connectionStatus, 'connected');
      assert.equal(paired.authorizationStatus, 'authorized');
      assert.equal(paired.authorizationMeta?.grantType, 'temporary');
      assert.deepEqual(paired.authorizationMeta?.allowedAgents, ['antigravity']);
      assert.equal(paired.capabilities.includes('antigravity:desktop:v2'), true);
      assert.equal(paired.capabilities.includes('projects:read'), false);
    }

    // Wait for expiry -> verifyPeer gets 401 AUTH_GRANT_EXPIRED -> UI shows 授权已到期 + 重新配对!
    await new Promise((r) => setTimeout(r, 1_450));
    const expiredA = await mgrA.verifyPeer(pairedA.id);
    assert.equal(expiredA.authorizationStatus, 'credentials_rejected');
    assert.equal(expiredA.lastErrorCode, 'AUTH_GRANT_EXPIRED');
    const pres = resolvePeerRowPresentation(expiredA, 'antigravity');
    assert.equal(pres.statusLabel, '授权已到期');
    assert.equal(pres.actionKind, 'repair');
    assert.equal(pres.actionLabel, '重新配对');

    // Claiming an expired grant code via POST /connection/claim must return HTTP 401 with JSON code AUTH_GRANT_EXPIRED
    const https = await import('node:https');
    const claimResp = await new Promise((resolveReq, rejectReq) => {
      const req = https.request(
        `${endpoint}/connection/claim`,
        {
          method: 'POST',
          rejectUnauthorized: false,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${created.code}`,
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolveReq({ status: res.statusCode, body }));
        },
      );
      req.on('error', rejectReq);
      req.end(
        JSON.stringify({
          version: 1,
          target,
          publicKey: Buffer.alloc(32, 7).toString('base64url'),
        }),
      );
    });
    assert.equal(claimResp.status, 401);
    const claimJson = JSON.parse(claimResp.body);
    assert.equal(claimJson.code, 'AUTH_GRANT_EXPIRED');
  } finally {
    if (direct) await direct.close();
    connections.close();
    if (prevBonjour === undefined) delete process.env.HOST_AGENT_DISCOVERY_BONJOUR;
    else process.env.HOST_AGENT_DISCOVERY_BONJOUR = prevBonjour;
    rmSync(hostDir, { recursive: true, force: true });
    rmSync(storeDirA, { recursive: true, force: true });
    rmSync(storeDirB, { recursive: true, force: true });
  }
});
