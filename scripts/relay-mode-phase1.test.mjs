import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import dgram from 'node:dgram';
import {
  chmodSync,
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { gzipSync } from 'node:zlib';
import {
  buildHostRegisterSignInput,
  canonicalRelayOrigin,
  classifyRelayRoute,
  codexPrivateConnectionContext,
  encodeCanonicalCaps,
  encodeInnerFrame,
  encodeRelayTargetBytes,
  formatRelayInviteUri,
  machineRuntimeTargetKey,
  normalizeCanonicalPath,
  parseRelayInviteUri,
  RELAY_AUTHENTICATED_ROUTES,
  RELAY_FRAME_FLAGS,
  RELAY_INNER_FRAME_TYPE,
  RELAY_UNAUTHENTICATED_ROUTES,
  relayRouteRequestBodyPolicy,
} from '../packages/protocol/dist/index.js';
import {
  buildNextPersistedNetworkConfig,
  computeX25519SharedSecret,
  deriveRelayRoomKeys,
  deriveRelayTunnelKeys,
  executeAuthenticatedPeerRequest,
  filterL3aDirectCandidates,
  generateEphemeralX25519,
  generateStrongRoomSecret,
  pinnedPeerHttpsRequest,
  HostLocalAdminClient,
  RelayAeadChannel,
  RelayRoomClient,
  runAgentHubCli,
  SharedNetworkConfigStore,
  SharedNetworkVault,
  signRoomAdmission,
  signWithHostPrivateKey,
  summarizeNetworkConfig,
  transferPeerFile,
  UnifiedPeerRegistry,
  verifyRoomAdmission,
} from '../packages/service-runtime/dist/index.js';
import { startRelayGateway } from '../apps/relay-gateway/dist/gateway-server.js';
import { loadOrCreateHostTlsIdentity } from '../apps/host-agent/dist/host-identity-tls.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { AccessGrantStore } from '../apps/host-agent/dist/access-grants.js';
import { HostRelayConnector } from '../apps/host-agent/dist/relay-connector.js';
import { sendReadJSON } from '../apps/host-agent/dist/read-json.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { HostRelayConfigStore } from '../apps/host-agent/dist/relay-config.js';
import { ResumableUploads } from '../apps/host-agent/dist/resumable-uploads.js';
import { FileTransfers } from '../apps/host-agent/dist/file-transfers.js';

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function generateSelfSignedCert(dir, cn = 'Test Host') {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('/usr/bin/openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '30',
    '-subj',
    `/CN=${cn}`,
  ]);
  chmodSync(keyPath, 0o600);
  chmodSync(certPath, 0o600);
  return {
    keyPath,
    certPath,
    keyPem: readFileSync(keyPath, 'utf8'),
    certPem: readFileSync(certPath, 'utf8'),
  };
}

test('Phase 1.1: protocol invariants, golden crypto vectors, strict seq continuity, and 90-route allowlist', () => {
  // Canonical origin & invite URI
  assert.equal(canonicalRelayOrigin('HTTPS://Relay.Example.COM:443/'), 'https://relay.example.com');
  assert.throws(() => canonicalRelayOrigin('http://relay.example.com'));
  assert.throws(() => canonicalRelayOrigin('https://user:pass@relay.example.com'));
  assert.throws(() => canonicalRelayOrigin('https://127.0.0.1:8790'));
  assert.equal(
    canonicalRelayOrigin('http://127.0.0.1:8790', { allowLoopbackHttp: true }),
    'http://127.0.0.1:8790',
  );

  const secret = generateStrongRoomSecret();
  const uri = formatRelayInviteUri({
    relayUrl: 'https://relay.example.com',
    roomSecret: secret,
    accessToken: 'tok-1234567890',
  });
  const parsedUri = parseRelayInviteUri(uri);
  assert.equal(parsedUri.relayUrl, 'https://relay.example.com');
  assert.equal(parsedUri.roomSecret, secret);
  assert.equal(parsedUri.accessToken, 'tok-1234567890');
  assert.throws(() =>
    formatRelayInviteUri({ relayUrl: 'https://relay.example.com', roomSecret: 'short' }),
  );
  assert.throws(() =>
    formatRelayInviteUri({
      relayUrl: 'https://relay.example.com',
      roomSecret: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    }),
  );

  // Deterministic Ed25519 room derivation & role/anchor checks
  const origin = 'https://relay.example.com';
  const k1 = deriveRelayRoomKeys(secret, origin);
  const k2 = deriveRelayRoomKeys(secret, origin);
  assert.equal(k1.roomId, k2.roomId);
  assert.deepEqual(k1.roomAdmitPub32, k2.roomAdmitPub32);
  assert.deepEqual(k1.roomE2eePsk32, k2.roomE2eePsk32);

  const challenge = randomBytes(32);
  const wsConnId = randomBytes(16);
  const ts = Date.now();
  const clientSig = signRoomAdmission(k1.roomAdmitPrivKey, {
    challenge32: challenge,
    wsConnId16: wsConnId,
    canonicalOrigin: origin,
    roomId: k1.roomId,
    role: 'client',
    timestampMs: ts,
  });
  assert.equal(
    verifyRoomAdmission({
      roomAdmitPub32: k1.roomAdmitPub32,
      challenge32: challenge,
      wsConnId16: wsConnId,
      canonicalOrigin: origin,
      roomId: k1.roomId,
      fixedRole: 'client',
      timestampMs: ts,
      signature64: clientSig,
      nowMs: ts,
    }).ok,
    true,
  );
  // Wrong fixed role rejected
  assert.equal(
    verifyRoomAdmission({
      roomAdmitPub32: k1.roomAdmitPub32,
      challenge32: challenge,
      wsConnId16: wsConnId,
      canonicalOrigin: origin,
      roomId: k1.roomId,
      fixedRole: 'host',
      timestampMs: ts,
      signature64: clientSig,
      nowMs: ts,
    }).ok,
    false,
  );
  // Wrong roomId anchor rejected
  assert.equal(
    verifyRoomAdmission({
      roomAdmitPub32: k1.roomAdmitPub32,
      challenge32: challenge,
      wsConnId16: wsConnId,
      canonicalOrigin: origin,
      roomId: 'wrong-room-id',
      fixedRole: 'client',
      timestampMs: ts,
      signature64: clientSig,
      nowMs: ts,
    }).ok,
    false,
  );

  // Strict seq === lastSeq + 1 (no skips, no replays)
  const target = {
    agentId: 'codex',
    hostId: 'h1',
    workspaceId: 'w1',
    runtimeId: 'desktop-runtime',
  };
  assert.ok(encodeRelayTargetBytes(target).byteLength > 0);
  assert.deepEqual(encodeCanonicalCaps(['b', 'a', 'a']), encodeCanonicalCaps(['a', 'b']));
  const cEph = generateEphemeralX25519();
  const hEph = generateEphemeralX25519();
  assert.throws(() =>
    computeX25519SharedSecret(cEph.privateKey, cEph.publicKey32, cEph.publicKey32),
  );
  const shared = computeX25519SharedSecret(cEph.privateKey, cEph.publicKey32, hEph.publicKey32);
  const tid = randomBytes(16);
  const derived = deriveRelayTunnelKeys({
    canonicalOrigin: origin,
    roomId: k1.roomId,
    roomE2eePsk32: k1.roomE2eePsk32,
    target,
    relayTunnelId16: tid,
    clientEphPub32: cEph.publicKey32,
    clientNonce16: randomBytes(16),
    hostEphPub32: hEph.publicKey32,
    hostNonce16: randomBytes(16),
    hostCertFingerprintHex: 'a'.repeat(64),
    clientCaps: ['enc:gzip'],
    hostCaps: ['enc:gzip'],
    x25519SharedSecret32: shared,
  });
  const cChan = new RelayAeadChannel({ relayTunnelId16: tid, role: 'client', keys: derived });
  const hChan = new RelayAeadChannel({ relayTunnelId16: tid, role: 'host', keys: derived });

  const p1 = cChan.encryptInnerFrame({
    frameType: RELAY_INNER_FRAME_TYPE.PING_PONG,
    flags: RELAY_FRAME_FLAGS.NONE,
    streamId: 0,
    payload: Buffer.from('p1'),
  });
  const p2 = cChan.encryptInnerFrame({
    frameType: RELAY_INNER_FRAME_TYPE.PING_PONG,
    flags: RELAY_FRAME_FLAGS.NONE,
    streamId: 0,
    payload: Buffer.from('p2'),
  });
  // Skipping seq=1 must immediately fail
  assert.throws(() => hChan.decryptOuterPacket(p2), /RELAY_SEQ_DISCONTINUITY/);
  assert.equal(hChan.decryptOuterPacket(p1).seq, 1n);
  // Replaying seq=1 must fail
  assert.throws(() => hChan.decryptOuterPacket(p1), /RELAY_SEQ_DISCONTINUITY/);
  assert.equal(hChan.decryptOuterPacket(p2).seq, 2n);

  // Exact 100 authenticated method+path pairs & bidirectional checks
  assert.equal(RELAY_AUTHENTICATED_ROUTES.size, 100);
  assert.equal(RELAY_UNAUTHENTICATED_ROUTES.size, 2);
  assert.equal(
    RELAY_AUTHENTICATED_ROUTES.has('POST /v1/private-connections/reciprocal/prepare'),
    true,
  );
  assert.equal(
    RELAY_AUTHENTICATED_ROUTES.has('POST /v1/private-connections/reciprocal/complete'),
    true,
  );
  assert.equal(
    classifyRelayRoute('POST', '/v1/private-connections/reciprocal/prepare', {
      authenticated: false,
      transport: 'relay',
      networkMode: 'relay',
    }).allowed,
    false,
  );
  assert.equal(
    classifyRelayRoute('POST', '/v1/private-connections/reciprocal/prepare', {
      authenticated: true,
      transport: 'relay',
      networkMode: 'relay',
    }).allowed,
    true,
  );
  assert.deepEqual(
    relayRouteRequestBodyPolicy('POST', '/v1/private-connections/reciprocal/prepare'),
    { maxDecompressedBytes: 4096, allowCompression: false },
  );
  assert.deepEqual(
    relayRouteRequestBodyPolicy('POST', '/v1/private-connections/reciprocal/complete'),
    { maxDecompressedBytes: 24_576, allowCompression: false },
  );
  assert.equal(RELAY_AUTHENTICATED_ROUTES.has('GET /v1/threads/fork'), true);
  assert.equal(
    RELAY_AUTHENTICATED_ROUTES.has('GET /v1/notifications/recovery-v2/capabilities'),
    true,
  );
  assert.equal(RELAY_AUTHENTICATED_ROUTES.has('GET /v1/notifications/recovery-v2/feed'), true);
  assert.equal(RELAY_AUTHENTICATED_ROUTES.has('POST /v1/desktop/suggestion-observations'), false);
  assert.equal(RELAY_AUTHENTICATED_ROUTES.has('HEAD /v1/antigravity/attachments'), false);
  assert.equal(RELAY_AUTHENTICATED_ROUTES.has('DELETE /v1/antigravity/attachments/resolve'), false);
  assert.equal(RELAY_AUTHENTICATED_ROUTES.has('HEAD /v1/attachments'), true);
  assert.equal(RELAY_AUTHENTICATED_ROUTES.has('DELETE /v1/attachments/resolve'), true);

  // Route classification & body limits
  assert.equal(
    classifyRelayRoute('GET', '/host', {
      authenticated: false,
      transport: 'relay',
      networkMode: 'relay',
    }).allowed,
    false,
  );
  assert.equal(
    classifyRelayRoute('GET', '/discovery/peers', {
      authenticated: true,
      transport: 'relay',
      networkMode: 'hybrid',
    }).allowed,
    false,
  );
  const mgmt = classifyRelayRoute('POST', '/v1/private-connections/revoke', {
    authenticated: true,
    transport: 'relay',
    networkMode: 'hybrid',
  });
  assert.equal(mgmt.allowed, false);
  assert.equal(mgmt.code, 'RELAY_MANAGEMENT_FORBIDDEN');
  const topoRelay = classifyRelayRoute('GET', '/v1/discovery/networks', {
    authenticated: true,
    transport: 'relay',
    networkMode: 'relay',
  });
  assert.equal(topoRelay.allowed, false);
  assert.equal(topoRelay.code, 'RELAY_TOPOLOGY_DISABLED');
  assert.equal(
    classifyRelayRoute('GET', '/v1/discovery/networks', {
      authenticated: true,
      transport: 'relay',
      networkMode: 'hybrid',
    }).allowed,
    true,
  );
  assert.equal(
    classifyRelayRoute('GET', '/relay-host', {
      authenticated: false,
      transport: 'p2p',
      networkMode: 'hybrid',
    }).allowed,
    false,
  );

  assert.deepEqual(relayRouteRequestBodyPolicy('POST', '/v1/uploads'), {
    maxDecompressedBytes: 8192,
    allowCompression: true,
  });
  assert.deepEqual(relayRouteRequestBodyPolicy('POST', '/v1/antigravity'), {
    maxDecompressedBytes: 16384,
    allowCompression: true,
  });
  assert.deepEqual(relayRouteRequestBodyPolicy('POST', '/v1/file-transfers/content'), {
    maxDecompressedBytes: null,
    allowCompression: false,
  });
  assert.deepEqual(relayRouteRequestBodyPolicy('POST', '/v1/antigravity/attachments'), {
    maxDecompressedBytes: 20 * 1024 * 1024,
    allowCompression: false,
  });
  assert.throws(() => normalizeCanonicalPath('/v1/../etc/passwd'));
  assert.throws(() =>
    encodeInnerFrame({ frameType: 0x02, flags: 0, streamId: 1, payload: new Uint8Array(65530) }),
  );
});

test('Phase 1.2 & 1.3: Relay Gateway room isolation, STUN anti-amplification, E2EE Host flow, ETag 304, window cancel refund, revocation', async () => {
  const workDir = makeTempDir('relay-phase1-e2e-');
  const hostStateDir = join(workDir, 'host-state');
  const hostStateDirRogue = join(workDir, 'rogue-host-state');
  const clientConfigDir = join(workDir, 'client-config');
  const accessToken = 'deploy-secret-token-12345678';
  const roomASecret = generateStrongRoomSecret();
  const roomBSecret = generateStrongRoomSecret();

  const gateway = await startRelayGateway({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopbackHttp: true,
    accessTokens: [accessToken],
    stun: { enabled: true, bindAddress: '127.0.0.1', port: 0, allowShortBinding: false },
  });

  try {
    // 1. Health endpoint & access token enforcement (query string forbidden, header required)
    const healthRes = await fetch(`${gateway.canonicalOrigin}/relay/v1/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.requiresAccessToken, true);
    assert.equal(healthJson.stunShortBindingAllowed, false);

    // Reject WS upgrade with query string token (using Node 24 built-in global WebSocket)
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const ws = new globalThis.WebSocket(
            `${gateway.canonicalOrigin.replace('http://', 'ws://')}/relay/v1/client?token=${accessToken}`,
          );
          ws.addEventListener('open', () => {
            ws.close();
            resolve();
          });
          ws.addEventListener('error', (err) => reject(err));
        }),
    );

    // 2. STUN strict mode: drops 20B short request, responds to >= 44B request
    const stunPort = gateway.stun.port;
    const udp = dgram.createSocket('udp4');
    try {
      const shortReq = Buffer.alloc(20);
      shortReq.writeUInt16BE(0x0001, 0);
      shortReq.writeUInt16BE(0, 2);
      shortReq.writeUInt32BE(0x2112a442, 4);
      randomBytes(12).copy(shortReq, 8);
      const shortReply = await new Promise((resolve) => {
        const t = setTimeout(() => resolve(null), 150);
        udp.once('message', (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        udp.send(shortReq, stunPort, '127.0.0.1');
      });
      assert.equal(shortReply, null, 'Short 20B STUN request must be dropped in strict mode');

      const paddedReq = Buffer.alloc(44);
      paddedReq.writeUInt16BE(0x0001, 0);
      paddedReq.writeUInt16BE(24, 2);
      paddedReq.writeUInt32BE(0x2112a442, 4);
      const txId = randomBytes(12);
      txId.copy(paddedReq, 8);
      const paddedReply = await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('STUN_TIMEOUT')), 1000);
        udp.once('message', (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        udp.send(paddedReq, stunPort, '127.0.0.1');
      });
      assert.equal(paddedReply.byteLength, 32);
      assert.equal(paddedReply.readUInt16BE(0), 0x0101);
      assert.deepEqual(paddedReply.subarray(8, 20), txId);
    } finally {
      await new Promise((r) => udp.close(() => r()));
    }

    // 3. Start real HostRelayConnector in Room A
    const hostTls = await loadOrCreateHostTlsIdentity(hostStateDir);
    const hostId = randomUUID();
    const target = {
      agentId: 'codex',
      hostId,
      workspaceId: hostId,
      runtimeId: 'desktop-runtime',
    };
    const masterToken = randomBytes(32).toString('base64url');
    const privateConnections = new PrivateConnections(hostStateDir);
    const accessGrants = new AccessGrantStore(hostStateDir);
    const createdGrant = accessGrants.create(
      { grantType: 'permanent', allowedAgents: ['codex', 'antigravity'], label: 'Relay Test' },
      target,
    );
    const activeChannels = new Map();
    const trackDeviceChannel = (sha, closeFn) => {
      let set = activeChannels.get(sha);
      if (!set) {
        set = new Set();
        activeChannels.set(sha, set);
      }
      set.add(closeFn);
      return () => set.delete(closeFn);
    };
    privateConnections.onRevoked((sha) => {
      for (const fn of activeChannels.get(sha) ?? []) fn();
      activeChannels.delete(sha);
    });

    let workspaceVersion = 1;
    const connector = new HostRelayConnector(
      {
        name: 'Test Mac Mini',
        tlsIdentity: hostTls,
        target: () => target,
        supportsAntigravity: () => true,
        authenticateDevice: (supplied, t) => privateConnections.authenticate(supplied, t),
        trackDeviceChannel,
        claimDispatcher: {
          masterToken,
          claim: (input) => privateConnections.claim(input, target),
          claimWithGrant: (supplied, input) => {
            const grant = accessGrants.matchForClaim(supplied, target);
            if (!grant) return null;
            return privateConnections.claim(input, target, {
              grantId: grant.grantId,
              grantType: grant.grantType,
              allowedAgents: grant.allowedAgents,
              expiresAt: grant.accessExpiresAt,
            });
          },
        },
        dispatchHttp: async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://localhost');
          if (req.method === 'GET' && url.pathname === '/v1/workspace') {
            await sendReadJSON(
              req,
              res,
              {
                hostId,
                name: 'Test Mac Mini',
                projects: [{ id: 'p1', name: 'Demo', version: workspaceVersion }],
                threads: [],
                capabilities: ['health', 'files:resumable-upload-v1'],
              },
              { conditionalEtag: true },
            );
            return;
          }
          if (req.method === 'GET' && url.pathname === '/v1/history') {
            // Stream a large payload for cancel-window test
            res.writeHead(200, { 'content-type': 'application/json' });
            const timer = setTimeout(() => {
              if (!res.destroyed) {
                res.end(JSON.stringify({ ok: true, padding: 'x'.repeat(2048) }));
              }
            }, 30);
            res.once('close', () => clearTimeout(timer));
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not_found' }));
        },
      },
      {
        configRevision: 1,
        networkMode: 'relay',
        relayUrl: gateway.canonicalOrigin,
        roomId: deriveRelayRoomKeys(roomASecret, gateway.canonicalOrigin).roomId,
        roomSecret: roomASecret,
        accessToken,
        p2pEnabled: false,
        allowLoopbackHttp: true,
        allowPrivateHttps: false,
        updatedAt: new Date().toISOString(),
      },
    );
    connector.start();

    // Wait for Host to register online
    for (let i = 0; i < 40; i++) {
      if (connector.status().connectionState === 'online') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(connector.status().connectionState, 'online');

    // 4. Room isolation: Room B sees 0 hosts and cannot open tunnel to Room A host
    const roomBClient = new RelayRoomClient({
      relayUrl: gateway.canonicalOrigin,
      roomSecret: roomBSecret,
      accessToken,
    });
    const roomBPeers = await roomBClient.connect();
    assert.equal(roomBPeers.length, 0);
    await assert.rejects(
      () => roomBClient.openTunnel({ targetHostId: hostId }),
      /RELAY_PEER_OFFLINE/,
    );
    roomBClient.close();

    // 5. Rogue host with same hostId & different cert is rejected with HOST_IDENTITY_CONFLICT
    const rogueTls = await loadOrCreateHostTlsIdentity(hostStateDirRogue);
    const rogueConnector = new HostRelayConnector(
      {
        name: 'Rogue Host',
        tlsIdentity: rogueTls,
        target: () => target,
        supportsAntigravity: () => false,
        authenticateDevice: () => ({ ok: false, reason: 'invalid' }),
        trackDeviceChannel: () => () => {},
        claimDispatcher: {
          masterToken: 'rogue',
          claim: () => ({}),
          claimWithGrant: () => null,
        },
        dispatchHttp: async (_req, res) => {
          res.writeHead(500);
          res.end();
        },
      },
      {
        configRevision: 1,
        networkMode: 'relay',
        relayUrl: gateway.canonicalOrigin,
        roomId: deriveRelayRoomKeys(roomASecret, gateway.canonicalOrigin).roomId,
        roomSecret: roomASecret,
        accessToken,
        p2pEnabled: false,
        allowLoopbackHttp: true,
        allowPrivateHttps: false,
        updatedAt: new Date().toISOString(),
      },
    );
    rogueConnector.start();
    for (let i = 0; i < 30; i++) {
      if (rogueConnector.status().lastErrorCode === 'HOST_IDENTITY_CONFLICT') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(rogueConnector.status().lastErrorCode, 'HOST_IDENTITY_CONFLICT');
    rogueConnector.close();

    // 6. Room A client discovers Host, reads address-free /relay-host, pairs via /connection/claim
    const roomAClient = new RelayRoomClient({
      relayUrl: gateway.canonicalOrigin,
      roomSecret: roomASecret,
      accessToken,
    });
    const peersA = await roomAClient.connect();
    assert.equal(peersA.length, 1);
    assert.equal(peersA[0].hostId, hostId);
    assert.equal(peersA[0].fingerprint, hostTls.fingerprint);
    assert.equal('endpoints' in peersA[0], false);

    const desc = await roomAClient.fetchRelayHostDescriptor({
      targetHostId: hostId,
      expectedFingerprint: hostTls.fingerprint,
    });
    assert.equal(desc.fingerprint, hostTls.fingerprint);
    assert.equal('endpoints' in desc, false);

    // Pair over E2EE tunnel with out-of-band verified expectedTarget + expectedFingerprint
    const pairTunnel = await roomAClient.openTunnel({
      targetHostId: hostId,
      expectedTarget: target,
      expectedFingerprint: hostTls.fingerprint,
    });
    // Unauthenticated /v1/workspace must be rejected
    const unauthRes = await pairTunnel.request({ method: 'GET', path: '/v1/workspace' });
    assert.equal(unauthRes.statusCode, 401);

    // Master Host Key must be forbidden in TUNNEL_AUTH
    await assert.rejects(
      () => pairTunnel.authenticateDevice(masterToken, target),
      /MASTER_KEY_FORBIDDEN_OVER_RELAY/,
    );

    // Claim revocable device token via grant code
    const clientKeys = generateKeyPairSync('x25519');
    const pubRaw = clientKeys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const pubB64 = pubRaw.toString('base64url');
    const claimRes = await pairTunnel.request({
      method: 'POST',
      path: '/connection/claim',
      headers: {
        authorization: `Bearer ${createdGrant.code}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ version: 1, target, publicKey: pubB64 }),
    });
    assert.equal(claimRes.statusCode, 200);
    const claimReply = JSON.parse(claimRes.bodyText);
    const ephRaw = Buffer.from(claimReply.ephemeralPublicKey, 'base64url');
    const sharedClaim = diffieHellman({
      privateKey: clientKeys.privateKey,
      publicKey: createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), ephRaw]),
        format: 'der',
        type: 'spki',
      }),
    });
    const ctx = Buffer.from(codexPrivateConnectionContext(claimReply.target, claimReply.publicKey));
    const claimKey = Buffer.from(hkdfSync('sha256', sharedClaim, Buffer.alloc(0), ctx, 32));
    const nonce = Buffer.from(claimReply.nonce, 'base64url');
    const combined = Buffer.from(claimReply.ciphertext, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', claimKey, nonce);
    decipher.setAAD(ctx);
    decipher.setAuthTag(combined.subarray(combined.length - 16));
    const deviceToken = Buffer.concat([
      decipher.update(combined.subarray(0, combined.length - 16)),
      decipher.final(),
    ]).toString('utf8');

    // Authenticate tunnel with issued deviceToken
    const authInfo = await pairTunnel.authenticateDevice(deviceToken, target);
    assert.equal(authInfo.grantType, 'permanent');

    // 7. L1 ETag 304 conditional cache test
    const wsRes1 = await pairTunnel.request({
      method: 'GET',
      path: '/v1/workspace',
      headers: { authorization: `Bearer ${deviceToken}` },
      allowConditionalCache: true,
      cacheScopeKey: `${machineRuntimeTargetKey(target)}|${authInfo.publicKeySha256}`,
    });
    assert.equal(wsRes1.statusCode, 200);
    assert.equal(wsRes1.fromCache304, false);
    assert.ok(wsRes1.headers.etag);
    assert.equal(wsRes1.headers['cache-control'], 'private, no-cache');

    const wsRes2 = await pairTunnel.request({
      method: 'GET',
      path: '/v1/workspace',
      headers: { authorization: `Bearer ${deviceToken}` },
      allowConditionalCache: true,
      cacheScopeKey: `${machineRuntimeTargetKey(target)}|${authInfo.publicKeySha256}`,
    });
    assert.equal(wsRes2.statusCode, 200);
    assert.equal(wsRes2.fromCache304, true);

    // Topology route forbidden in pure relay mode
    const topoRes = await pairTunnel.request({
      method: 'GET',
      path: '/v1/discovery/networks',
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(topoRes.statusCode, 403);
    assert.match(topoRes.bodyText, /RELAY_TOPOLOGY_DISABLED/);

    // P2P_SIGNAL explicitly rejected when L3b is disabled
    const p2pProbe = await pairTunnel.probeP2pSignal();
    assert.equal(p2pProbe.ok, false);
    assert.equal(p2pProbe.code, 'P2P_DISABLED');

    // 8. Repeated stream cancellations do not exhaust 2 MiB session window
    for (let i = 0; i < 6; i++) {
      const p = pairTunnel.request({
        method: 'GET',
        path: '/v1/history',
        headers: { authorization: `Bearer ${deviceToken}` },
        timeoutMs: 1,
      });
      await assert.rejects(() => p);
    }
    workspaceVersion = 2;
    const healthyAfterCancel = await pairTunnel.request({
      method: 'GET',
      path: '/v1/workspace',
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(healthyAfterCancel.statusCode, 200);
    assert.match(healthyAfterCancel.bodyText, /"version":2/);

    // 9. Relay-only peer (routes: []) works via UnifiedPeerRegistry + executeAuthenticatedPeerRequest + CLI
    const netStore = new SharedNetworkConfigStore({ configDir: clientConfigDir });
    netStore.update({
      expectedRevision: 0,
      networkMode: 'relay',
      relayUrl: gateway.canonicalOrigin,
      roomSecret: roomASecret,
      accessToken,
      allowLoopbackHttp: true,
    });
    const registry = new UnifiedPeerRegistry(clientConfigDir);
    const peerId = machineRuntimeTargetKey(target);
    registry.upsertPeer(
      {
        id: peerId,
        agentId: 'codex',
        name: 'Test Mac Mini',
        target,
        connectionMode: 'host-key',
        fingerprint: hostTls.fingerprint,
        trustedFingerprint: hostTls.fingerprint,
        certificateChanged: false,
        routes: [], // Pure relay-only peer with ZERO LAN routes!
        relayRoute: {
          relayUrl: gateway.canonicalOrigin,
          roomId: deriveRelayRoomKeys(roomASecret, gateway.canonicalOrigin).roomId,
          configRevision: 1,
          active: true,
        },
        capabilities: ['health'],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
        devicePublicKeySha256: authInfo.publicKeySha256,
      },
      { deviceToken },
    );

    const viaTransport = await executeAuthenticatedPeerRequest(
      registry,
      registry.resolvePeer(peerId),
      { path: '/v1/workspace', method: 'GET', networkMode: 'relay' },
    );
    assert.equal(viaTransport.result.statusCode, 200);
    assert.equal(viaTransport.result.transportUsed, 'relay');

    // CLI network status & relay discover redact secrets
    const cliLines = [];
    const statusCode1 = await runAgentHubCli(
      ['network', 'status', '--config-dir', clientConfigDir],
      { stdout: (line) => cliLines.push(line) },
    );
    assert.equal(statusCode1, 0);
    assert.equal(cliLines.join('\n').includes(roomASecret), false);
    assert.equal(cliLines.join('\n').includes(accessToken), false);

    const discoverLines = [];
    const statusCode2 = await runAgentHubCli(
      ['relay', 'discover', '--config-dir', clientConfigDir],
      { stdout: (line) => discoverLines.push(line) },
    );
    assert.equal(statusCode2, 0);
    const discoveredJson = JSON.parse(discoverLines.join('\n'));
    assert.equal(discoveredJson.count, 1);
    assert.equal(discoveredJson.peers[0].hostId, hostId);

    // 10. Revoking device immediately tears down authenticated relay tunnel
    privateConnections.revoke(
      {
        target,
        publicKeySha256: authInfo.publicKeySha256,
        clientOperationId: randomUUID(),
      },
      target,
    );
    for (let i = 0; i < 30; i++) {
      if (pairTunnel.isClosed) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(pairTunnel.isClosed, true);

    roomAClient.close();
    connector.close();
    privateConnections.close();
  } finally {
    await gateway.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Phase 1.4: Pre-HTTP TLS pin verification writes ZERO HTTP bytes on wrong pin + L3a SSRF filter + Vault/Registry safety', async () => {
  const workDir = makeTempDir('relay-phase1-sec-');
  try {
    // 1. Pre-HTTP TLS pin check: verify 0 HTTP bytes ever written when pin mismatches!
    const cert = generateSelfSignedCert(workDir, 'Wrong Pin Server');
    let receivedApplicationBytes = 0;
    const tlsServer = createTlsServer({ key: cert.keyPem, cert: cert.certPem }, (socket) => {
      socket.on('data', (chunk) => {
        receivedApplicationBytes += chunk.byteLength;
      });
    });
    await new Promise((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const addr = tlsServer.address();
    try {
      await assert.rejects(
        () =>
          pinnedPeerHttpsRequest({
            endpointUrl: `https://127.0.0.1:${addr.port}`,
            path: '/v1/workspace',
            method: 'GET',
            expectedFingerprint: 'f'.repeat(64),
            authorization: 'Bearer SUPER_SECRET_TOKEN_MUST_NEVER_BE_SENT',
          }),
        /TLS_CERT_CHANGED/,
      );
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        receivedApplicationBytes,
        0,
        'ZERO HTTP bytes may be written on TLS pin mismatch',
      );
    } finally {
      await new Promise((resolve) => tlsServer.close(resolve));
    }

    // 2. L3a SSRF / DNS Rebinding / port / subnet filter
    const filtered = filterL3aDirectCandidates(
      [
        'https://127.0.0.1:8796',
        'https://[::1]:8796',
        'https://[::ffff:127.0.0.1]:8796',
        'https://169.254.169.254:8796',
        'https://evil.example.com:8796',
        'https://192.168.1.50:22', // Disallowed port
        'https://192.168.1.50:8796', // Allowed same-subnet LAN
        'https://192.168.99.50:8796', // Different subnet -> rejected
        'https://100.96.0.9:8796', // Verified Tailscale peer
        'https://100.96.0.99:8796', // Unverified Tailscale IP -> rejected
      ],
      {
        allowedPorts: [8796],
        verifiedTailscalePeerIps: new Set(['100.96.0.9']),
        localInterfaces: {
          en0: [
            {
              address: '192.168.1.10',
              netmask: '255.255.255.0',
              family: 'IPv4',
              mac: 'aa:bb:cc:dd:ee:ff',
              internal: false,
              cidr: '192.168.1.10/24',
            },
          ],
          utun4: [
            {
              address: '100.96.0.4',
              netmask: '255.192.0.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: false,
              cidr: '100.96.0.4/10',
            },
          ],
        },
      },
    );
    assert.deepEqual(filtered, ['https://192.168.1.50:8796', 'https://100.96.0.9:8796']);

    // 3. SharedNetworkVault refuses to regenerate missing/corrupted key when ciphertext exists + CAS crash reconciliation
    const cfgDir = join(workDir, 'vault-test');
    const store = new SharedNetworkConfigStore({ configDir: cfgDir });
    const secret = generateStrongRoomSecret();
    const updated = store.update({
      expectedRevision: 0,
      networkMode: 'hybrid',
      relayUrl: 'https://relay.example.com',
      roomSecret: secret,
      accessToken: 'deploy-token-999999',
    });
    assert.equal(updated.configRevision, 1);
    const rawOnDisk = readFileSync(store.configPath, 'utf8');
    assert.equal(rawOnDisk.includes(secret), false, 'roomSecret must never be stored in plaintext');
    assert.equal(rawOnDisk.includes('deploy-token-999999'), false);

    // CAS mismatch rejected
    assert.throws(
      () =>
        store.update({
          expectedRevision: 0,
          networkMode: 'direct',
        }),
      /CONFIG_REVISION_CONFLICT/,
    );

    // Deleting key while encrypted config exists MUST refuse regeneration
    const keyBackup = readFileSync(store.vault.keyFilePath, 'utf8');
    unlinkSync(store.vault.keyFilePath);
    const freshVault = new SharedNetworkVault({ configDir: cfgDir });
    assert.throws(
      () => freshVault.loadOrInitializeKeyForWrite(),
      /NETWORK_VAULT_KEY_MISSING_WITH_EXISTING_CIPHERTEXT/,
    );
    // Corrupted key refuses write
    writeFileSync(store.vault.keyFilePath, 'corrupted-key\n', { mode: 0o600 });
    assert.throws(() => freshVault.loadOrInitializeKeyForWrite(), /NETWORK_VAULT_KEY_CORRUPTED/);
    // Restore valid key and verify crash-tx reconciliation
    writeFileSync(store.vault.keyFilePath, keyBackup, { mode: 0o600 });
    await store.commitCoordinated({ expectedRevision: 1, networkMode: 'relay' }, async () => {
      /* Host committed */
    });
    assert.equal(store.read().configRevision, 2);

    // 4. UnifiedPeerRegistry: exact target isolation, ambiguous bare hostId rejection, pin-scoped cert refcounting
    const regDir = join(workDir, 'registry-test');
    const reg = new UnifiedPeerRegistry(regDir);
    const sharedHostId = randomUUID();
    const t1 = {
      agentId: 'codex',
      hostId: sharedHostId,
      workspaceId: 'ws-1',
      runtimeId: 'desktop-runtime',
    };
    const t2 = {
      agentId: 'codex',
      hostId: sharedHostId,
      workspaceId: 'ws-2',
      runtimeId: 'desktop-runtime',
    };
    const certPath1 = reg.saveCertificatePem(sharedHostId, cert.certPem);
    const certPath2 = reg.saveCertificatePem(sharedHostId, cert.certPem);
    assert.equal(certPath1, certPath2);
    const fp = createHash('sha256')
      .update(new (await import('node:crypto')).X509Certificate(cert.certPem).raw)
      .digest('hex');

    reg.upsertPeer(
      {
        id: machineRuntimeTargetKey(t1),
        agentId: 'codex',
        name: 'Host WS1',
        target: t1,
        connectionMode: 'host-key',
        fingerprint: fp,
        trustedFingerprint: fp,
        certificatePath: certPath1,
        certificateChanged: false,
        routes: [],
        capabilities: [],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
      },
      { deviceToken: 'tok-ws1-1234567890' },
    );
    reg.upsertPeer(
      {
        id: machineRuntimeTargetKey(t2),
        agentId: 'codex',
        name: 'Host WS2',
        target: t2,
        connectionMode: 'host-key',
        fingerprint: fp,
        trustedFingerprint: fp,
        certificatePath: certPath2,
        certificateChanged: false,
        routes: [],
        capabilities: [],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
      },
      { deviceToken: 'tok-ws2-1234567890' },
    );

    assert.equal(reg.listPeers().length, 2);
    assert.throws(() => reg.resolvePeer(sharedHostId), /AMBIGUOUS_PEER_SELECTOR/);
    assert.equal(
      reg.resolveCredential(reg.resolvePeer(machineRuntimeTargetKey(t1)))?.token,
      'tok-ws1-1234567890',
    );
    assert.equal(
      reg.resolveCredential(reg.resolvePeer(machineRuntimeTargetKey(t2)))?.token,
      'tok-ws2-1234567890',
    );

    // Deleting ws1 MUST keep shared cert file because ws2 still references it
    assert.equal(reg.removePeer(machineRuntimeTargetKey(t1)), true);
    assert.equal(existsSync(certPath1), true);
    // Deleting ws2 now unlinks the unreferenced cert file
    assert.equal(reg.removePeer(machineRuntimeTargetKey(t2)), true);
    assert.equal(existsSync(certPath1), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Phase 1.5: Gateway admission rejection vectors, decompression bomb rejection, local-admin IPC + crash-tx recovery, resumable-upload-v1 + UPLOAD_BUSY + verifying reconciliation over Relay', async () => {
  const workDir = makeTempDir('relay-phase1-deep-');
  const hostStateDir = join(workDir, 'host-state');
  const clientConfigDir = join(workDir, 'client-config');
  const roomSecret = generateStrongRoomSecret();

  const gateway = await startRelayGateway({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopbackHttp: true,
    stun: { enabled: false },
  });

  try {
    const roomKeys = deriveRelayRoomKeys(roomSecret, gateway.canonicalOrigin);
    const hostTls = await loadOrCreateHostTlsIdentity(hostStateDir);
    const hostId = randomUUID();
    const target = {
      agentId: 'codex',
      hostId,
      workspaceId: hostId,
      runtimeId: 'desktop-runtime',
    };

    // 1. Gateway admission rejection vectors on live WS:
    // (a) missing roomAdmitPub, (b) wrong roomId, (c) wrong role, (d) challenge replay
    async function attemptRawAdmit(endpointPath, buildMsg) {
      return await new Promise((resolve, reject) => {
        const ws = new globalThis.WebSocket(
          `${gateway.canonicalOrigin.replace('http://', 'ws://')}${endpointPath}`,
        );
        let challengeMsg = null;
        let firstReply = null;
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error('ADMIT_TEST_TIMEOUT'));
        }, 3000);
        ws.addEventListener('message', (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.type === 'challenge' && !challengeMsg) {
            challengeMsg = msg;
            const toSend = buildMsg(msg);
            if (Array.isArray(toSend)) {
              for (const m of toSend) ws.send(JSON.stringify(m));
            } else {
              ws.send(JSON.stringify(toSend));
            }
            return;
          }
          if (!firstReply) {
            firstReply = msg;
            clearTimeout(timer);
            ws.close();
            resolve(msg);
          }
        });
        ws.addEventListener('close', () => {
          if (!firstReply) {
            clearTimeout(timer);
            resolve({ type: 'closed' });
          }
        });
        ws.addEventListener('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    }

    // (a) host_register missing roomAdmitPub -> rejected
    const rejMissingPub = await attemptRawAdmit('/relay/v1/host', () => ({
      type: 'host_register',
      roomId: roomKeys.roomId,
      timestampMs: Date.now(),
      roomAdmitSig: randomBytes(64).toString('base64url'),
      hostId,
      target,
      name: 'Bad Host',
      certPem: hostTls.certPem,
      fingerprint: hostTls.fingerprint,
      identityProof: randomBytes(64).toString('base64url'),
      protocolVersion: 1,
      capabilities: [],
    }));
    assert.equal(rejMissingPub.type, 'error');
    assert.equal(rejMissingPub.code, 'INVALID_ROOM_ADMISSION');

    // (b) client_admit with wrong roomId anchor -> rejected
    const rejWrongRoom = await attemptRawAdmit('/relay/v1/client', (ch) => {
      const ts = Date.now();
      const sig = signRoomAdmission(roomKeys.roomAdmitPrivKey, {
        challenge32: Buffer.from(ch.challenge, 'base64url'),
        wsConnId16: Buffer.from(ch.wsConnId, 'base64url'),
        canonicalOrigin: gateway.canonicalOrigin,
        roomId: 'wrong-room-anchor',
        role: 'client',
        timestampMs: ts,
      });
      return {
        type: 'client_admit',
        roomId: 'wrong-room-anchor',
        roomAdmitPub: roomKeys.roomAdmitPub32.toString('base64url'),
        timestampMs: ts,
        roomAdmitSig: sig.toString('base64url'),
      };
    });
    assert.equal(rejWrongRoom.type, 'error');
    assert.equal(rejWrongRoom.code, 'RELAY_AUTH_FAILED');
    assert.equal(rejWrongRoom.message, 'ROOM_ID_ANCHOR_MISMATCH');

    // (c) host_register using 'client' role signature -> rejected
    const rejWrongRole = await attemptRawAdmit('/relay/v1/host', (ch) => {
      const ts = Date.now();
      const chBuf = Buffer.from(ch.challenge, 'base64url');
      const wsBuf = Buffer.from(ch.wsConnId, 'base64url');
      const wrongRoleSig = signRoomAdmission(roomKeys.roomAdmitPrivKey, {
        challenge32: chBuf,
        wsConnId16: wsBuf,
        canonicalOrigin: gateway.canonicalOrigin,
        roomId: roomKeys.roomId,
        role: 'client', // WRONG role for /relay/v1/host
        timestampMs: ts,
      });
      const idProof = signWithHostPrivateKey(
        hostTls.keyPem,
        buildHostRegisterSignInput({
          challenge32: chBuf,
          wsConnId16: wsBuf,
          canonicalOrigin: gateway.canonicalOrigin,
          roomId: roomKeys.roomId,
          target,
          timestampMs: ts,
        }),
      );
      return {
        type: 'host_register',
        roomId: roomKeys.roomId,
        roomAdmitPub: roomKeys.roomAdmitPub32.toString('base64url'),
        timestampMs: ts,
        roomAdmitSig: wrongRoleSig.toString('base64url'),
        hostId,
        target,
        displayName: 'Wrong Role Host',
        platform: 'darwin',
        certPem: hostTls.certPem,
        fingerprint: hostTls.fingerprint,
        identityProof: idProof.toString('base64url'),
        protocolVersion: 1,
        capabilities: [],
      };
    });
    assert.equal(rejWrongRole.type, 'error');
    assert.equal(rejWrongRole.code, 'RELAY_AUTH_FAILED');
    assert.equal(rejWrongRole.message, 'ROOM_SIGNATURE_INVALID');

    // (d) Replay of challenge on same connection rejected
    const replayResult = await new Promise((resolve, reject) => {
      const ws = new globalThis.WebSocket(
        `${gateway.canonicalOrigin.replace('http://', 'ws://')}/relay/v1/client`,
      );
      let step = 0;
      let savedMsg = null;
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('REPLAY_TIMEOUT'));
      }, 3000);
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === 'challenge' && step === 0) {
          step = 1;
          const ts = Date.now();
          const sig = signRoomAdmission(roomKeys.roomAdmitPrivKey, {
            challenge32: Buffer.from(msg.challenge, 'base64url'),
            wsConnId16: Buffer.from(msg.wsConnId, 'base64url'),
            canonicalOrigin: gateway.canonicalOrigin,
            roomId: roomKeys.roomId,
            role: 'client',
            timestampMs: ts,
          });
          savedMsg = {
            type: 'client_admit',
            roomId: roomKeys.roomId,
            roomAdmitPub: roomKeys.roomAdmitPub32.toString('base64url'),
            timestampMs: ts,
            roomAdmitSig: sig.toString('base64url'),
          };
          ws.send(JSON.stringify(savedMsg));
          return;
        }
        if (msg.type === 'peer_list' && step === 1) {
          step = 2;
          // Replay exact same admit message -> must fail (already admitted / challenge consumed)
          ws.send(JSON.stringify(savedMsg));
          return;
        }
        if (step === 2) {
          clearTimeout(timer);
          ws.close();
          resolve(msg);
        }
      });
    });
    assert.equal(replayResult.type, 'error');

    // Verify rejected hosts never entered room table
    const checkRoom = new RelayRoomClient({
      relayUrl: gateway.canonicalOrigin,
      roomSecret,
    });
    const peersBefore = await checkRoom.connect();
    assert.equal(peersBefore.length, 0);
    checkRoom.close();

    // 2. Local Admin IPC (getRelayConfig / setRelayConfig / getRelayStatus) + crash-tx recovery
    const privateConnections = new PrivateConnections(hostStateDir);
    const accessGrants = new AccessGrantStore(hostStateDir);
    const hostRelayConfigStore = new HostRelayConfigStore({
      stateDirectory: hostStateDir,
      configDir: clientConfigDir,
    });
    const transferDestDir = join(workDir, 'received-files');
    const fileTransfers = new FileTransfers(hostId, hostStateDir, transferDestDir);
    const resumableUploads = new ResumableUploads(hostId, hostStateDir, {
      async validate() {},
      async complete(manifest, stagedPath) {
        const {
          version: _v,
          purpose: _p,
          threadId: _t,
          creationId: _c,
          attachmentId: _a,
          ...file
        } = manifest;
        await fileTransfers.prepare(file);
        return { ...(await fileTransfers.upload(manifest.id, createReadStream(stagedPath))) };
      },
    });
    const activeChannels = new Map();
    const trackDeviceChannel = (sha, closeFn) => {
      let set = activeChannels.get(sha);
      if (!set) {
        set = new Set();
        activeChannels.set(sha, set);
      }
      set.add(closeFn);
      return () => set.delete(closeFn);
    };

    const connector = new HostRelayConnector(
      {
        name: 'Deep Test Host',
        tlsIdentity: hostTls,
        target: () => target,
        supportsAntigravity: () => false,
        authenticateDevice: (supplied, t) => privateConnections.authenticate(supplied, t),
        trackDeviceChannel,
        claimDispatcher: {
          masterToken: randomBytes(32).toString('base64url'),
          claim: (input) => privateConnections.claim(input, target),
          claimWithGrant: () => null,
        },
        dispatchHttp: async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://localhost');
          try {
            if (req.method === 'GET' && url.pathname === '/v1/workspace') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  hostId,
                  name: 'Deep Test Host',
                  projects: [],
                  threads: [],
                  capabilities: ['health', 'files:resumable-upload-v1'],
                }),
              );
              return;
            }
            if (req.method === 'GET' && url.pathname === '/v1/uploads/capabilities') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ version: 1, target, maxChunkBytes: 256 * 1024 }));
              return;
            }
            if (req.method === 'POST' && url.pathname === '/v1/uploads') {
              const chunks = [];
              for await (const c of req) chunks.push(c);
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const result = await resumableUploads.prepare(body);
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'GET' && url.pathname === '/v1/uploads') {
              const result = await resumableUploads.status(url.searchParams.get('id') ?? '');
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && url.pathname === '/v1/uploads/chunk') {
              const chunks = [];
              for await (const c of req) chunks.push(c);
              const buf = Buffer.concat(chunks);
              const result = await resumableUploads.chunk(
                url.searchParams.get('id') ?? '',
                Number(url.searchParams.get('offset')),
                String(req.headers['x-content-sha256'] ?? ''),
                buf,
              );
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'POST' && url.pathname === '/v1/uploads/complete') {
              const result = await resumableUploads.complete(url.searchParams.get('id') ?? '');
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
              return;
            }
            if (req.method === 'GET' && url.pathname === '/v1/file-transfers') {
              const id = url.searchParams.get('id') ?? '';
              const result = await fileTransfers.status(id);
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
              return;
            }
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'not_found' }));
          } catch (err) {
            const status = typeof err?.status === 'number' ? err.status : 500;
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: err instanceof Error ? err.message : String(err),
                ...(err?.code ? { code: err.code } : {}),
              }),
            );
          }
        },
      },
      hostRelayConfigStore.read(),
    );

    const adminServer = await startHostLocalAdminServer({
      directory: hostStateDir,
      connections: privateConnections,
      grants: accessGrants,
      target: () => target,
      relay: {
        getConfig: () => summarizeNetworkConfig(hostRelayConfigStore.read()),
        setConfig: async (input) => {
          const next = hostRelayConfigStore.update(input);
          await connector.applyConfig(next);
          return {
            persistedRevision: next.configRevision,
            config: summarizeNetworkConfig(next),
            status: connector.status(),
          };
        },
        getStatus: () => connector.status(),
      },
    });

    try {
      const adminClient = new HostLocalAdminClient(adminServer.endpoint);
      const initialCfg = await adminClient.getRelayConfig(target);
      assert.equal(initialCfg.networkMode, 'direct');

      // Coordinated update via SharedNetworkConfigStore + Local Admin IPC (simulated crash-tx recovery too)
      const clientNetStore = new SharedNetworkConfigStore({ configDir: clientConfigDir });
      // First simulate a crash after Host committed revision 1 (write pending tx manually)
      const setRes = await adminClient.setRelayConfig(target, {
        expectedRevision: 0,
        networkMode: 'relay',
        relayUrl: gateway.canonicalOrigin,
        roomSecret,
        allowLoopbackHttp: true,
      });
      assert.equal(setRes.persistedRevision, 1);
      assert.equal(setRes.config.networkMode, 'relay');

      // Simulate client crash right after host committed by writing a host_committed tx file
      const { persisted: desiredPersisted } = buildNextPersistedNetworkConfig(
        clientNetStore.read(),
        {
          expectedRevision: 0,
          networkMode: 'relay',
          relayUrl: gateway.canonicalOrigin,
          roomSecret,
          allowLoopbackHttp: true,
        },
        clientNetStore.vault,
        'client-network-config-v1',
      );
      const txJson = JSON.stringify({
        schemaVersion: 1,
        txId: randomBytes(16).toString('hex'),
        targetRevision: 1,
        previousRoomId: null,
        stage: 'host_committed',
        desired: desiredPersisted,
        updatedAt: new Date().toISOString(),
      });
      assert.equal(
        txJson.includes(roomSecret),
        false,
        'tx file must never store plaintext roomSecret',
      );
      writeFileSync(join(clientConfigDir, 'network-config-tx-v1.json'), txJson, { mode: 0o600 });
      // Calling reconcilePendingTransaction() recovers host_committed tx -> revision 1!
      const rec = clientNetStore.reconcilePendingTransaction();
      assert.equal(rec.reconciled, true);
      assert.equal(rec.config.configRevision, 1);
      assert.equal(rec.config.networkMode, 'relay');
      assert.equal(clientNetStore.readPendingTransaction()?.stage, 'completed');

      // Wait for connector to come online after setRelayConfig
      for (let i = 0; i < 40; i++) {
        const st = await adminClient.getRelayStatus(target);
        if (st.connectionState === 'online') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const stOnline = await adminClient.getRelayStatus(target);
      assert.equal(stOnline.connectionState, 'online');

      // Pair a device token directly via privateConnections.claim for tunnel testing
      const cKeys = generateKeyPairSync('x25519');
      const pubB64 = cKeys.publicKey
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64url');
      const claimed = privateConnections.claim({ version: 1, target, publicKey: pubB64 }, target);
      const ephRaw = Buffer.from(claimed.ephemeralPublicKey, 'base64url');
      const sharedClaim = diffieHellman({
        privateKey: cKeys.privateKey,
        publicKey: createPublicKey({
          key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), ephRaw]),
          format: 'der',
          type: 'spki',
        }),
      });
      const ctx = Buffer.from(codexPrivateConnectionContext(claimed.target, claimed.publicKey));
      const claimKey = Buffer.from(hkdfSync('sha256', sharedClaim, Buffer.alloc(0), ctx, 32));
      const dec = createDecipheriv(
        'aes-256-gcm',
        claimKey,
        Buffer.from(claimed.nonce, 'base64url'),
      );
      dec.setAAD(ctx);
      const comb = Buffer.from(claimed.ciphertext, 'base64url');
      dec.setAuthTag(comb.subarray(comb.length - 16));
      const deviceToken = Buffer.concat([
        dec.update(comb.subarray(0, comb.length - 16)),
        dec.final(),
      ]).toString('utf8');

      // 3. Decompression bomb over Relay tunnel: small gzip payload decompressing > 8192B to POST /v1/uploads -> 413 BODY_TOO_LARGE
      const client = new RelayRoomClient({ relayUrl: gateway.canonicalOrigin, roomSecret });
      await client.connect();
      const tunnel = await client.openTunnel({
        targetHostId: hostId,
        expectedTarget: target,
        expectedFingerprint: hostTls.fingerprint,
      });
      const auth = await tunnel.authenticateDevice(deviceToken, target);
      const bombRaw = Buffer.alloc(24 * 1024, 0x41);
      const bombGzip = gzipSync(bombRaw);
      assert.ok(bombGzip.byteLength < 1024, 'Gzip bomb compressed size should be tiny');
      await assert.rejects(
        () =>
          tunnel.request({
            method: 'POST',
            path: '/v1/uploads',
            headers: {
              authorization: `Bearer ${deviceToken}`,
              'content-type': 'application/json',
            },
            body: bombRaw, // tunnel.request automatically compresses > 512B when route allows compression
          }),
        (err) => err?.code === 'BODY_TOO_LARGE',
      );
      // Sibling request on same tunnel must still succeed cleanly after bomb stream abort!
      const afterBomb = await tunnel.request({
        method: 'GET',
        path: '/v1/workspace',
        headers: { authorization: `Bearer ${deviceToken}` },
      });
      assert.equal(afterBomb.statusCode, 200);
      tunnel.close();
      client.close();

      // 4. ResumableUploads UPLOAD_BUSY error code check + full transferPeerFile over pure Relay
      const sampleFile = join(workDir, 'relay-transfer.bin');
      const sampleBytes = randomBytes(600 * 1024); // 600 KiB multi-chunk transfer
      writeFileSync(sampleFile, sampleBytes);
      const reg = new UnifiedPeerRegistry(clientConfigDir);
      const peerId = machineRuntimeTargetKey(target);
      reg.upsertPeer(
        {
          id: peerId,
          agentId: 'codex',
          name: 'Deep Test Host',
          target,
          connectionMode: 'host-key',
          fingerprint: hostTls.fingerprint,
          trustedFingerprint: hostTls.fingerprint,
          certificateChanged: false,
          routes: [],
          relayRoute: {
            relayUrl: gateway.canonicalOrigin,
            roomId: roomKeys.roomId,
            configRevision: 1,
            active: true,
          },
          capabilities: ['health', 'files:resumable-upload-v1'],
          authorizationStatus: 'authorized',
          authKind: 'device-token-v1',
          devicePublicKeySha256: auth.publicKeySha256,
        },
        { deviceToken },
      );

      const opId = randomUUID();
      const xferRes = await transferPeerFile(reg, peerId, {
        action: 'send',
        filePath: sampleFile,
        operationId: opId,
      });
      assert.equal(xferRes.status, 'completed');
      assert.equal(xferRes.receipt?.phase, 'completed');
      assert.equal(xferRes.receipt?.sha256, createHash('sha256').update(sampleBytes).digest('hex'));
      assert.equal(xferRes.receipt?.sizeBytes, sampleBytes.byteLength);

      // Re-invoking transferPeerFile with action:'status' & same opId reconciles cleanly without duplicate upload!
      const idempotentRes = await transferPeerFile(reg, peerId, {
        action: 'status',
        operationId: opId,
      });
      assert.equal(idempotentRes.status, 'completed');

      // Verify UPLOAD_BUSY 409 error code directly on ResumableUploads concurrent chunk/complete
      const slowUploads = new ResumableUploads(hostId, join(workDir, 'slow-uploads'), {
        async validate() {},
        async complete() {
          await new Promise((r) => setTimeout(r, 120));
          return { ok: true };
        },
      });
      const lockOpId = randomUUID();
      const lockBuf = randomBytes(1024);
      const lockSha = createHash('sha256').update(lockBuf).digest('hex');
      await slowUploads.prepare({
        version: 1,
        hostId,
        id: lockOpId,
        purpose: 'file-transfer',
        threadId: null,
        creationId: null,
        attachmentId: null,
        name: 'lock.bin',
        mediaType: 'application/octet-stream',
        sizeBytes: lockBuf.byteLength,
        sha256: lockSha,
      });
      await slowUploads.chunk(lockOpId, 0, lockSha, lockBuf);
      const pFirst = slowUploads.complete(lockOpId);
      await new Promise((r) => setTimeout(r, 10));
      await assert.rejects(
        () => slowUploads.chunk(lockOpId, 0, lockSha, lockBuf),
        (err) => err?.code === 'UPLOAD_BUSY' && err?.status === 409,
      );
      await pFirst;
    } finally {
      adminServer.close();
      connector.close();
      privateConnections.close();
    }
  } finally {
    await gateway.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
