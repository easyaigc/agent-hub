import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  X509Certificate,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import {
  acquireLifecycleLock,
  applyMacOsHostLifecycle,
  canonicalReleaseManifestBytes,
  executeHostUpgradeWithSafeRollback,
  HostLocalAdminClient,
  inspectHostInstallation,
  installMacOsHostRuntime,
  LegacyHostAdminUnavailableError,
  readHostLifecycleIntent,
  readLifecycleOperation,
  resolveHostAutostartPlan,
  stageHostUpgradeTransaction,
  UnifiedPeerRegistry,
  uninstallMacOsHostLifecycle,
  verifySignedReleaseManifest,
} from '../packages/service-runtime/dist/index.js';
import {
  buildComputerLists,
  buildPeerAgentRows,
  directPairingMethod,
  groupComputerPeers,
} from '../apps/host-desktop/dist/shared/peer-groups.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import {
  isAllowedPrivateHostAddress,
  probeHttpsHostDescriptor,
} from '../apps/host-desktop/dist/main/discovery.js';
import { PeerConnectionManager } from '../apps/host-desktop/dist/main/peer-client.js';
import {
  redactDiagnosticText,
  sanitizeDiagnosticRecord,
} from '../apps/host-desktop/dist/shared/redaction.js';

function makeTempPrivateDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function makeSelfSignedCert(dir, cn = 'Agent Hub Test Host') {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const opensslBin =
    process.platform === 'win32'
      ? existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
        ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
        : 'openssl'
      : '/usr/bin/openssl';
  execFileSync(opensslBin, [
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
    '10',
    '-subj',
    `/CN=${cn}`,
  ]);
  const cert = readFileSync(certPath);
  const key = readFileSync(keyPath);
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  return { cert, key, fingerprint, certPath, keyPath };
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

function makeDeviceKeypair() {
  const pair = generateKeyPairSync('x25519');
  const pub = pair.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64url');
  const sha = createHash('sha256').update(Buffer.from(pub, 'base64url')).digest('hex');
  return { pub, sha };
}

test('Local Admin IPC lists sanitized bindings, revokes single device, evicts only revoked channel, and detects legacy Host', async () => {
  const dir = makeTempPrivateDir('host-admin-ipc-');
  try {
    const target = {
      agentId: 'codex',
      hostId: 'host-ipc-test-1',
      workspaceId: 'ws-default',
      runtimeId: 'desktop-runtime',
    };
    const connections = new PrivateConnections(dir);
    const devA = makeDeviceKeypair();
    const devB = makeDeviceKeypair();
    connections.claim({ version: 1, target, publicKey: devA.pub }, target);
    connections.claim({ version: 1, target, publicKey: devB.pub }, target);

    const evicted = [];
    connections.onRevoked((sha) => evicted.push(sha));

    const server = await startHostLocalAdminServer({
      directory: dir,
      connections,
      target: () => target,
    });

    try {
      const client = new HostLocalAdminClient(server.endpoint);
      const health = await client.health();
      assert.equal(health.protocolVersion, 1);
      assert.equal(health.hostId, target.hostId);
      assert.equal(health.pid, process.pid);

      const listBefore = await client.listBindings(target);
      assert.equal(listBefore.bindings.length, 2);
      // Verify zero credential leakage
      for (const b of listBefore.bindings) {
        assert.equal('token' in b, false);
        assert.equal('publicKey' in b, false);
        assert.equal(b.revoked, false);
      }

      const opId = randomUUID();
      const receipt = await client.revokeBinding(target, devA.sha, opId);
      assert.equal(receipt.state, 'confirmed');
      assert.equal(receipt.binding.publicKeySha256, devA.sha);
      assert.equal(receipt.binding.revoked, true);
      assert.deepEqual(evicted, [devA.sha]);

      // Query receipt by original operation ID
      const queried = await client.getRevokeReceipt(target, opId);
      assert.equal(queried.state, 'confirmed');
      assert.equal(queried.clientOperationId, opId);

      // Reusing same opId with different target device must fail 409
      await assert.rejects(() => client.revokeBinding(target, devB.sha, opId), /输入已改变/);

      // Device B remains active while Device A is revoked
      const statusB = await client.getBinding(target, devB.sha);
      assert.equal(statusB.revoked, false);
      const statusA = await client.getBinding(target, devA.sha);
      assert.equal(statusA.revoked, true);

      // Insecure socket permissions (0644) must be rejected by client
      chmodSync(server.endpoint, 0o644);
      await assert.rejects(() => client.health(), /权限不符合安全要求/);
      chmodSync(server.endpoint, 0o600);
    } finally {
      server.close();
    }

    // Missing socket reports legacy Host unavailability explicitly
    const legacyClient = new HostLocalAdminClient(join(dir, 'nonexistent.sock'));
    await assert.rejects(
      () => legacyClient.health(),
      (err) =>
        err instanceof LegacyHostAdminUnavailableError &&
        err.message.includes('此 Host 版本不提供本机授权列表'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Host lifecycle 4-state matrix (listening x autostart), exclusive write lock, and operation receipt', () => {
  const dir = makeTempPrivateDir('host-lifecycle-4state-');
  const loginDir = makeTempPrivateDir('host-login-agents-');
  try {
    // Plan table checks for all 4 combinations
    assert.equal(resolveHostAutostartPlan(true, true).mode, 'system-managed-autostart');
    assert.equal(resolveHostAutostartPlan(true, false).mode, 'session-only');
    assert.equal(resolveHostAutostartPlan(false, true).mode, 'stopped-autostart-suspended');
    assert.equal(resolveHostAutostartPlan(false, false).mode, 'stopped');

    const label = 'com.codexmanage.host.test-4state';
    const privatePlist = join(dir, 'host-agent.plist');
    const loginPlist = join(loginDir, `${label}.plist`);
    const samplePlist =
      '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>test</string></dict></plist>';
    writeFileSync(privatePlist, samplePlist, { mode: 0o600 });

    let loaded = false;
    const calls = [];
    const fakeLaunchctl = {
      run: (args) => {
        calls.push([...args]);
        if (args[0] === 'print') {
          if (!loaded) throw new Error('Could not find service');
          return 'state = running\npid = 42424\n';
        }
        if (args[0] === 'bootstrap') loaded = true;
        if (args[0] === 'bootout') loaded = false;
        return '';
      },
      plutilJson: () => ({
        ProgramArguments: ['/usr/local/bin/node', '/app/runtime-entry.js'],
        EnvironmentVariables: { HOST_AGENT_NAME: 'Test Mac', HOST_AGENT_PORT: '8794' },
      }),
    };

    // State 1: listening=true, autostart=true -> login plist written & bootstrapped
    const r1 = applyMacOsHostLifecycle({
      stateDir: dir,
      serviceLabel: label,
      loginAgentsDir: loginDir,
      desiredListening: true,
      loginAutostartPreference: true,
      launchctl: fakeLaunchctl,
    });
    assert.equal(r1.receipt.state, 'confirmed');
    assert.equal(existsSync(loginPlist), true);
    assert.equal(loaded, true);

    // State 2: listening=true, autostart=false (session-only) -> login plist removed, job stays/loads from private plist
    loaded = false;
    const r2 = applyMacOsHostLifecycle({
      stateDir: dir,
      serviceLabel: label,
      loginAgentsDir: loginDir,
      desiredListening: true,
      loginAutostartPreference: false,
      launchctl: fakeLaunchctl,
    });
    assert.equal(r2.plan.mode, 'session-only');
    assert.equal(existsSync(loginPlist), false);
    assert.equal(loaded, true);
    assert.ok(calls.some((c) => c[0] === 'bootstrap' && c[2] === privatePlist));

    // State 3: listening=false, autostart=true -> stopped, login plist removed, autostart preference PRESERVED
    const r3 = applyMacOsHostLifecycle({
      stateDir: dir,
      serviceLabel: label,
      loginAgentsDir: loginDir,
      desiredListening: false,
      loginAutostartPreference: true,
      launchctl: fakeLaunchctl,
    });
    assert.equal(r3.plan.mode, 'stopped-autostart-suspended');
    assert.equal(existsSync(loginPlist), false);
    assert.equal(loaded, false);
    const persistedIntent = readHostLifecycleIntent(dir);
    assert.equal(persistedIntent?.desiredListening, false);
    assert.equal(persistedIntent?.loginAutostartPreference, true);

    // Operation receipt is durably queryable by original ID
    const storedReceipt = readLifecycleOperation(dir, r3.receipt.operationId);
    assert.equal(storedReceipt?.state, 'confirmed');

    // Exclusive lock prevents concurrent writers while active
    const lock = acquireLifecycleLock(dir, 'op-lock-1', 'desktop-manager');
    try {
      assert.throws(
        () => acquireLifecycleLock(dir, 'op-lock-2', 'cli'),
        (err) => err.code === 'LIFECYCLE_LOCK_BUSY',
      );
    } finally {
      lock.release();
    }

    // Incomplete TLS certificate detection sets state to needs_attention
    const ddDir = join(dir, 'direct-discovery');
    execFileSync('/bin/mkdir', ['-p', ddDir]);
    writeFileSync(join(ddDir, 'cert.pem'), 'partial-only', { mode: 0o600 });
    const inspected = inspectHostInstallation({
      stateDir: dir,
      serviceLabel: label,
      loginAgentsDir: loginDir,
      platform: 'darwin',
      launchctl: fakeLaunchctl,
    });
    assert.equal(inspected.certificateStatus, 'incomplete');
    assert.equal(inspected.state, 'needs_attention');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(loginDir, { recursive: true, force: true });
  }
});

test('Upgrade rollback restores ONLY program/config pointers and preserves concurrent revocation & receipt', () => {
  const dir = makeTempPrivateDir('host-upgrade-rollback-');
  try {
    const target = {
      agentId: 'codex',
      hostId: 'host-rollback-1',
      workspaceId: 'ws-default',
      runtimeId: 'desktop-runtime',
    };
    const plistPath = join(dir, 'host-agent.plist');
    writeFileSync(plistPath, '<plist>OLD-PROGRAM-V1</plist>', { mode: 0o600 });

    // Authoritative PrivateConnections with 2 paired devices
    const connections = new PrivateConnections(dir);
    const devA = makeDeviceKeypair();
    const devB = makeDeviceKeypair();
    connections.claim({ version: 1, target, publicKey: devA.pub }, target);
    connections.claim({ version: 1, target, publicKey: devB.pub }, target);

    // Refuses to include authoritative security state in rollback transaction
    assert.throws(
      () =>
        stageHostUpgradeTransaction({
          stateDir: dir,
          fromProgramPath: '/opt/v1',
          toProgramPath: '/opt/v2',
          managedRelativeFiles: ['host-agent.plist', 'private-connections-v1.json'],
        }),
      /Refusing to include authoritative state file/,
    );

    // Stage upgrade ONLY on managed config pointer
    const tx = stageHostUpgradeTransaction({
      stateDir: dir,
      fromProgramPath: '/opt/v1',
      toProgramPath: '/opt/v2',
      managedRelativeFiles: ['host-agent.plist'],
    });

    // AFTER staging upgrade, revoke Device A and persist receipt!
    const revokeOpId = randomUUID();
    const revokeReceipt = connections.revoke(
      { target, publicKeySha256: devA.sha, clientOperationId: revokeOpId },
      target,
    );
    assert.equal(revokeReceipt.state, 'confirmed');

    // Execute upgrade switch and inject verification failure -> triggers safe rollback!
    const outcome = executeHostUpgradeWithSafeRollback({
      stateDir: dir,
      transaction: tx,
      applyManagedWrites: () => {
        writeFileSync(plistPath, '<plist>NEW-PROGRAM-V2</plist>', { mode: 0o600 });
      },
      verifySwitchedHost: () => {
        throw new Error('Injected switch healthcheck failure');
      },
    });

    assert.equal(outcome.status, 'rolled_back');
    assert.equal(readFileSync(plistPath, 'utf8'), '<plist>OLD-PROGRAM-V1</plist>');

    // Reload PrivateConnections from disk after rollback:
    // Device A MUST STILL be revoked, receipt MUST STILL be queryable, Device B MUST STILL be active!
    const reloaded = new PrivateConnections(dir);
    assert.equal(reloaded.status({ target, publicKeySha256: devA.sha }, target).revoked, true);
    assert.equal(reloaded.status({ target, publicKeySha256: devB.sha }, target).revoked, false);
    const receiptAfterRollback = reloaded.operation(
      { target, clientOperationId: revokeOpId },
      target,
    );
    assert.equal(receiptAfterRollback.state, 'confirmed');
    assert.equal(receiptAfterRollback.clientOperationId, revokeOpId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTPS discovery, v1 X25519 Host Key pairing, no-downgrade, cert-change detection, and lost-response recovery', async () => {
  const hostDir = makeTempPrivateDir('host-peer-server-');
  const certDir1 = makeTempPrivateDir('host-peer-cert1-');
  const certDir2 = makeTempPrivateDir('host-peer-cert2-');
  const storeDir = makeTempPrivateDir('host-desktop-store-');

  try {
    // Private address filter validation
    assert.equal(isAllowedPrivateHostAddress('192.168.1.50', false), true);
    assert.equal(isAllowedPrivateHostAddress('10.0.0.5', false), true);
    assert.equal(isAllowedPrivateHostAddress('100.80.1.2', false), true);
    assert.equal(isAllowedPrivateHostAddress('8.8.8.8', false), false);
    assert.equal(isAllowedPrivateHostAddress('127.0.0.1', false), false);
    assert.equal(isAllowedPrivateHostAddress('127.0.0.1', true), true);

    const cert1 = makeSelfSignedCert(certDir1, 'Host-V1');
    const hostKey = randomBytes(24).toString('base64url');
    const target = {
      agentId: 'codex',
      hostId: 'remote-mac-001',
      workspaceId: 'ws-main',
      runtimeId: 'desktop-runtime',
    };
    const connections = new PrivateConnections(hostDir);
    let dropNextClaimResponse = false;

    const server = createHttpsServer({ cert: cert1.cert, key: cert1.key }, (req, res) => {
      if (req.method === 'GET' && req.url === '/host') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: 1,
            agentId: 'codex',
            name: 'Peer Mac Studio',
            target,
            fingerprint: cert1.fingerprint,
            endpoints: [`https://127.0.0.1:${server.address().port}`],
            connectionMode: 'host-key',
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/connection/claim') {
        if (req.headers.authorization !== `Bearer ${hostKey}`) {
          res.writeHead(401);
          res.end();
          return;
        }
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const reply = connections.claim(
            JSON.parse(Buffer.concat(chunks).toString('utf8')),
            target,
          );
          if (dropNextClaimResponse) {
            dropNextClaimResponse = false;
            // Host already persisted binding, but network drops response before client receives it!
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(reply));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/workspace') {
        const supplied = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
        if (!connections.accepts(supplied, target)) {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ capabilities: ['threads:manage', 'files:upload', 'local-admin:v1'] }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const endpoint = `https://127.0.0.1:${port}`;

    try {
      // Probe extracts real TLS fingerprint
      const probed = await probeHttpsHostDescriptor(endpoint, { allowLoopback: true });
      assert.equal(probed.tlsPeerFingerprint, cert1.fingerprint);
      assert.equal(probed.connectionMode, 'host-key');

      const store = new DesktopManagerStore(storeDir, makeTestSecretProtector());
      const manager = new PeerConnectionManager(store, { allowLoopback: true });

      // Must reject downgrade to automatic mode
      await assert.rejects(
        () =>
          manager.pairHost({
            peerId: 'unused',
            endpoint,
            expectedFingerprint: cert1.fingerprint,
            mode: 'automatic',
          }),
        (err) => err.code === 'DOWNGRADE_FORBIDDEN',
      );

      // Must reject wrong Host Key
      await assert.rejects(
        () =>
          manager.pairHost({
            peerId: 'unused',
            endpoint,
            expectedFingerprint: cert1.fingerprint,
            hostKey: 'wrong-key-value',
            mode: 'host-key',
          }),
        (err) => err.code === 'HOST_KEY_REJECTED',
      );

      // Simulate lost response on first valid claim -> recovers with SAME public key!
      dropNextClaimResponse = true;
      await assert.rejects(() =>
        manager.pairHost({
          peerId: 'unused',
          endpoint,
          expectedFingerprint: cert1.fingerprint,
          hostKey,
          mode: 'host-key',
        }),
      );
      const pendingPeer = store.listPeers()[0];
      assert.ok(pendingPeer?.devicePublicKeySha256);
      const originalPubSha = pendingPeer.devicePublicKeySha256;

      // Recover pending claim with Host Key -> reuses exact same public key & succeeds!
      const paired = await manager.recoverPendingClaim(pendingPeer.id, hostKey);
      assert.equal(paired.devicePublicKeySha256, originalPubSha);
      assert.equal(paired.connectionStatus, 'connected');
      assert.equal(paired.authorizationStatus, 'authorized');
      assert.ok(paired.capabilities.includes('threads:manage'));
      // Host still has ONLY 1 binding (idempotent recovery, zero duplicate keys)
      assert.equal(connections.list(target).length, 1);

      // Disconnect preserves credentials; verifyPeer reconnects cleanly
      const disconnected = manager.closePeerConnection(paired.id);
      assert.equal(disconnected.connectionStatus, 'disconnected');
      const reconnected = await manager.verifyPeer(paired.id);
      assert.equal(reconnected.connectionStatus, 'connected');
      assert.equal(reconnected.authorizationStatus, 'authorized');

      // Rotate server TLS cert -> verifyPeer detects TLS_CERT_CHANGED & disables route!
      const cert2 = makeSelfSignedCert(certDir2, 'Host-V2-Rotated');
      server.setSecureContext({ cert: cert2.cert, key: cert2.key });
      const afterCertChange = await manager.verifyPeer(paired.id);
      assert.equal(afterCertChange.certificateChanged, true);
      assert.equal(afterCertChange.reachabilityStatus, 'tls_mismatch');
      assert.equal(afterCertChange.routes[0]?.active, false);
    } finally {
      server.close();
    }
  } finally {
    rmSync(hostDir, { recursive: true, force: true });
    rmSync(certDir1, { recursive: true, force: true });
    rmSync(certDir2, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('Signed Release Manifest verification rejects tamper, expiry, wrong channel, replay downgrade, untrusted URL, and supports key rotation', () => {
  const key1 = generateKeyPairSync('ed25519');
  const key2 = generateKeyPairSync('ed25519');
  const pub1Pem = key1.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const pub2Pem = key2.publicKey.export({ format: 'pem', type: 'spki' }).toString();

  const payload = {
    version: 1,
    tag: 'v0.1.0',
    channel: 'stable',
    sequence: 10,
    minSecurityVersion: '0.1.0',
    appVersion: '0.1.0',
    publishedAt: '2026-12-07T00:00:00Z',
    expiresAt: '2027-01-07T00:00:00Z',
    frozenInputs: {
      mainCommit: 'bdc0752b5438386e97c3ed95d525ee3798784167',
      pnpmLockSha256: 'a'.repeat(64),
      hostConnectZipSha256: 'b'.repeat(64),
    },
    compatibility: {
      minHostProtocolVersion: '0.1',
      supportedOs: ['darwin-arm64', 'win32-x64'],
    },
    releaseNotes: 'Initial verified release',
    assets: [
      {
        id: 'macos-arm64-dmg',
        platform: 'darwin',
        arch: 'arm64',
        kind: 'dmg',
        filename: 'AgentHubHostManager-0.1.0-arm64.dmg',
        url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.0/AgentHubHostManager-0.1.0-arm64.dmg',
        sizeBytes: 98_000_000,
        sha256: 'c'.repeat(64),
      },
    ],
  };

  const makeSigned = (p, keyId, privKey) => ({
    keyId,
    algorithm: 'ed25519',
    payload: p,
    signatureBase64: sign(null, canonicalReleaseManifestBytes(p), privKey).toString('base64'),
  });

  const policy = {
    trustAnchors: [
      { keyId: 'key-2026-v1', publicKeyPem: pub1Pem, validUntil: '2027-03-01T00:00:00Z' },
      { keyId: 'key-2026-v2', publicKeyPem: pub2Pem, validFrom: '2026-12-01T00:00:00Z' },
    ],
    expectedChannel: 'stable',
    minAcceptedSequence: 5,
    minSecurityVersion: '0.1.0',
    nowMs: Date.parse('2026-12-07T12:00:00Z'),
  };

  // Valid key-1 & rotated key-2 both succeed during overlap window
  const ok1 = verifySignedReleaseManifest(
    makeSigned(payload, 'key-2026-v1', key1.privateKey),
    policy,
  );
  assert.equal(ok1.sequence, 10);
  const ok2 = verifySignedReleaseManifest(
    makeSigned(payload, 'key-2026-v2', key2.privateKey),
    policy,
  );
  assert.equal(ok2.tag, 'v0.1.0');

  // Tampered payload rejected
  const tampered = makeSigned(payload, 'key-2026-v1', key1.privateKey);
  tampered.payload = { ...payload, releaseNotes: 'Tampered!' };
  assert.throws(
    () => verifySignedReleaseManifest(tampered, policy),
    (e) => e.code === 'INVALID_SIGNATURE',
  );

  // Expired manifest rejected
  assert.throws(
    () =>
      verifySignedReleaseManifest(makeSigned(payload, 'key-2026-v1', key1.privateKey), {
        ...policy,
        nowMs: Date.parse('2027-02-01T00:00:00Z'),
      }),
    (e) => e.code === 'EXPIRED',
  );

  // Replay downgrade rejected
  assert.throws(
    () =>
      verifySignedReleaseManifest(
        makeSigned({ ...payload, sequence: 4 }, 'key-2026-v1', key1.privateKey),
        policy,
      ),
    (e) => e.code === 'REPLAY_DOWNGRADE',
  );

  // Wrong channel rejected
  assert.throws(
    () =>
      verifySignedReleaseManifest(
        makeSigned({ ...payload, channel: 'beta' }, 'key-2026-v1', key1.privateKey),
        policy,
      ),
    (e) => e.code === 'WRONG_CHANNEL',
  );

  // Untrusted asset URL rejected
  const evilPayload = {
    ...payload,
    assets: [{ ...payload.assets[0], url: 'https://evil.example.com/payload.dmg' }],
  };
  assert.throws(
    () =>
      verifySignedReleaseManifest(makeSigned(evilPayload, 'key-2026-v1', key1.privateKey), policy),
    (e) => e.code === 'UNTRUSTED_ASSET_URL',
  );

  // All-zero placeholder SHA-256 must be rejected even if validly signed
  const zeroDigestPayload = {
    ...payload,
    assets: [{ ...payload.assets[0], sha256: '0'.repeat(64) }],
  };
  assert.throws(
    () =>
      verifySignedReleaseManifest(
        makeSigned(zeroDigestPayload, 'key-2026-v1', key1.privateKey),
        policy,
      ),
    (e) => e.code === 'INVALID_ASSET_DIGEST',
  );

  // Non-Ed25519 key (e.g. Ed448) must be rejected when algorithm is ed25519
  const ed448 = generateKeyPairSync('ed448');
  const ed448PubPem = ed448.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const ed448Signed = makeSigned(payload, 'key-ed448', ed448.privateKey);
  assert.throws(
    () =>
      verifySignedReleaseManifest(ed448Signed, {
        ...policy,
        trustAnchors: [{ keyId: 'key-ed448', publicKeyPem: ed448PubPem }],
      }),
    (e) => e.code === 'INVALID_SIGNATURE',
  );
});

test('Diagnostic redaction strips Bearer tokens, private keys, QR payloads, Host Keys, and local POSIX/Windows paths (including spaces and parentheses)', () => {
  const dirty =
    'Authorization: Bearer superSecretToken1234567890 at /Users/alice/Project Folder (2026)/secret-app and /tmp/demo-project/file and /opt/demo/cfg and C:\\work\\demo project\\secret.key and C:/Test Folder/probe.txt qr=agenthub://pair?k=abc123 -----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----';
  const cleaned = redactDiagnosticText(dirty);
  assert.equal(cleaned.includes('superSecretToken'), false);
  assert.equal(cleaned.includes('/Users/alice'), false);
  assert.equal(cleaned.includes('Project Folder'), false);
  assert.equal(cleaned.includes('2026'), false);
  assert.equal(cleaned.includes('/tmp/demo-project'), false);
  assert.equal(cleaned.includes('/opt/demo'), false);
  assert.equal(cleaned.includes('C:\\work'), false);
  assert.equal(cleaned.includes('C:/Test Folder'), false);
  assert.equal(cleaned.includes('probe.txt'), false);
  assert.equal(cleaned.includes('agenthub://pair'), false);
  assert.equal(cleaned.includes('BEGIN PRIVATE KEY'), false);

  const exportDir = makeTempPrivateDir('host-diag-export-');
  try {
    const store = new DesktopManagerStore(exportDir, makeTestSecretProtector());
    const samples = [
      'C:/Test Folder/probe.txt',
      '/workspace/Project (Dev)/trace.txt',
      '/Users/test/Project (Dev, QA)/trace.txt',
      '/data (Team, QA)/secret.log',
      '/团队/项目/secret.log',
      '/workspace',
      '/host',
      '/host/private.log',
      '/v1/private.log',
    ];
    for (const sample of samples) {
      store.addDiagnostic({
        scope: 'test',
        stage: 'export',
        level: 'info',
        message: `opened ${sample}`,
      });
    }
    const exported = store.exportRedactedDiagnostics();
    assert.equal(exported.count, samples.length);
    const written = JSON.parse(
      readFileSync(join(exportDir, 'diagnostic-exports', exported.filename), 'utf8'),
    );
    assert.equal(written.redacted, true);
    assert.equal(written.entries.length, samples.length);
    for (const entry of written.entries) {
      assert.equal(entry.message, 'opened [REDACTED]');
    }
    // Preserve prose slashes and HTTPS URLs cleanly — including mixed path + URL lines!
    assert.equal(
      redactDiagnosticText('Windows / LAPTOP-01 via https://192.168.1.5:8795/host'),
      'Windows / LAPTOP-01 via https://192.168.1.5:8795/host',
    );
    assert.equal(
      redactDiagnosticText('opened /workspace via https://example.test/v1/status'),
      'opened [REDACTED] via https://example.test/v1/status',
    );
    assert.equal(
      redactDiagnosticText('仅允许使用 HTTPS 地址探测 Host，请将地址改为以 https:// 开头'),
      '仅允许使用 HTTPS 地址探测 Host，请将地址改为以 https:// 开头',
    );
    assert.equal(
      redactDiagnosticText('opened C:/work/file.log via https://example.test/v1/status'),
      'opened [REDACTED] via https://example.test/v1/status',
    );
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
  }

  const safeRecord = sanitizeDiagnosticRecord({
    scope: 'pairing',
    hostKey: 'top-secret-key-9999',
    easyWorkCode: '123456',
    token: 'secret-token-1234',
    status: 200,
  });
  assert.equal(safeRecord.hostKey, '[REDACTED]');
  assert.equal(safeRecord.easyWorkCode, '[REDACTED]');
  assert.equal(safeRecord.token, '[REDACTED]');
  assert.equal(safeRecord.status, 200);
});

test('Direct discovery advertises Antigravity support on /host and probeHttpsHostDescriptor recognizes it', async () => {
  const { startDirectDiscovery } = await import('../apps/host-agent/dist/direct-discovery.js');
  const prevBonjour = process.env.HOST_AGENT_DISCOVERY_BONJOUR;
  process.env.HOST_AGENT_DISCOVERY_BONJOUR = '0';
  const dir = makeTempPrivateDir('host-agy-adv-');
  const target = {
    agentId: 'codex',
    hostId: 'agy-host-001',
    workspaceId: 'ws-agy',
    runtimeId: 'desktop-runtime',
  };
  let antigravityReady = true;
  let direct;
  try {
    direct = await startDirectDiscovery({
      directory: dir,
      name: 'Antigravity Test Mac',
      token: 'test-token-1234567890',
      target: () => target,
      handler: async (_req, res) => {
        res.writeHead(404);
        res.end();
      },
      supportsAntigravity: () => antigravityReady,
      port: 0,
      bind: '127.0.0.1',
    });
    const port = direct.server.address().port;
    const probedWithAgy = await probeHttpsHostDescriptor(`https://127.0.0.1:${port}`, {
      allowLoopback: true,
    });
    assert.equal(probedWithAgy.supportsAntigravity, true);
    assert.equal(probedWithAgy.target.hostId, target.hostId);

    const { HostDesktopServiceController } =
      await import('../apps/host-desktop/dist/main/service-controller.js');
    writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ hostId: target.hostId }), {
      mode: 0o600,
    });
    const store = new DesktopManagerStore(join(dir, 'store'), { allowPlaintextFallback: true });
    const controller = new HostDesktopServiceController(store, {
      hostStateDir: dir,
      unifiedConfigDir: join(dir, 'unified'),
      allowLoopbackDiscovery: true,
    });
    const local = await controller.probeManualHost(`https://127.0.0.1:${port}`);
    assert.equal(local.isLocalMachine, true);
    assert.equal(local.supportsAntigravity, true);
    assert.equal(local.authorizationStatus, 'unpaired');
    assert.deepEqual(store.listPeers(), []);
    assert.deepEqual(buildComputerLists([local], [local]), {
      localPeers: [local],
      overviewGroups: [],
      discoveryGroups: [],
    });

    antigravityReady = false;
    const probedWithoutAgy = await probeHttpsHostDescriptor(`https://127.0.0.1:${port}`, {
      allowLoopback: true,
    });
    assert.equal(probedWithoutAgy.supportsAntigravity, undefined);
  } finally {
    if (direct) await direct.close();
    if (prevBonjour === undefined) delete process.env.HOST_AGENT_DISCOVERY_BONJOUR;
    else process.env.HOST_AGENT_DISCOVERY_BONJOUR = prevBonjour;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Unified peers require live verification and a workspace 503 keeps only independently verified Antigravity online', async () => {
  const { startDirectDiscovery } = await import('../apps/host-agent/dist/direct-discovery.js');
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const prevBonjour = process.env.HOST_AGENT_DISCOVERY_BONJOUR;
  process.env.HOST_AGENT_DISCOVERY_BONJOUR = '0';

  const unifiedDir = makeTempPrivateDir('host-unified-live-');
  const storeDir = makeTempPrivateDir('host-desktop-live-store-');
  const hostRuntimeDir = makeTempPrivateDir('host-desktop-live-host-');
  const liveToken = 'live-test-token-abcdef123456';
  const liveHostId = 'live-unified-host-001';
  let workspaceAvailable = true;
  let antigravityHost = liveHostId;
  let statusReads = 0;
  const missingPinHostId = 'legacy-missing-pin-002';
  const liveTarget = {
    agentId: 'codex',
    hostId: liveHostId,
    workspaceId: liveHostId,
    runtimeId: 'desktop-runtime',
  };

  let direct;
  try {
    direct = await startDirectDiscovery({
      directory: hostRuntimeDir,
      name: 'Live Verified Mac',
      token: liveToken,
      target: () => liveTarget,
      handler: async (req, res) => {
        if (req.url === '/v1/antigravity?hostId=' + liveHostId) {
          statusReads++;
          assert.equal(req.headers.authorization, `Bearer ${liveToken}`);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              version: 1,
              mode: 'machine-v2',
              ready: true,
              phase: 'idle',
              target: { ...liveTarget, hostId: antigravityHost, agentId: 'antigravity' },
            }),
          );
          return;
        }
        if (req.url === '/v1/workspace') {
          if (req.headers.authorization !== `Bearer ${liveToken}`) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
            return;
          }
          if (!workspaceAvailable) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'CODEX_RUNTIME_DISCONNECTED' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              host: { id: liveHostId, name: 'Live Verified Mac' },
              capabilities: ['health', 'projects:read', 'antigravity:desktop:v2'],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
      port: 0,
      bind: '127.0.0.1',
    });
    const port = direct.server.address().port;
    const probed = await probeHttpsHostDescriptor(`https://127.0.0.1:${port}`, {
      allowLoopback: true,
    });

    // Seed legacy hosts.json with:
    // (1) a live pinned Host, and
    // (2) an outdated temporary entry lacking tlsPin (matching Windows DEV bug report)
    writeFileSync(
      join(unifiedDir, 'hosts.json'),
      JSON.stringify({
        schemaVersion: 1,
        hosts: [
          {
            hostId: liveHostId,
            name: 'Live Verified Mac',
            endpoint: `https://127.0.0.1:${port}`,
            clientKey: liveToken,
            tlsPin: { sha256: probed.tlsPeerFingerprint },
          },
          {
            hostId: missingPinHostId,
            name: 'Windows DEV — legacy missing pin',
            endpoint: 'https://nonexistent.tail.invalid:8443',
            clientKey: 'legacy-unused-key-12345',
            temporaryTaskConnection: true,
          },
        ],
      }),
      { mode: 0o600 },
    );

    const store = new DesktopManagerStore(storeDir, { allowPlaintextFallback: true });
    const controller = new HostDesktopServiceController(store, {
      hostStateDir: hostRuntimeDir,
      unifiedConfigDir: unifiedDir,
      allowLoopbackDiscovery: true,
    });

    // Before live verification:
    // - Missing-pin legacy entry is immediately flagged config_invalid (never connected!)
    // - Valid pinned entry starts disconnected + unknown until live check runs
    const before = await controller.getPeersSnapshot();
    const missingBefore = before.peers.find((p) => p.target.hostId === missingPinHostId);
    const liveBefore = before.peers.find((p) => p.target.hostId === liveHostId);
    assert.ok(missingBefore && liveBefore);
    assert.equal(missingBefore.connectionStatus, 'error');
    assert.equal(missingBefore.reachabilityStatus, 'config_invalid');
    assert.equal(missingBefore.lastErrorCode, 'INVALID_TLS_PIN');
    assert.equal(liveBefore.connectionStatus, 'disconnected');
    assert.equal(liveBefore.reachabilityStatus, 'unknown');

    // Verifying the missing-pin entry preserves config_invalid + clear diagnostic error
    const missingAfter = await controller.verifyPeer(missingBefore.id);
    assert.equal(missingAfter.connectionStatus, 'error');
    assert.equal(missingAfter.reachabilityStatus, 'config_invalid');
    assert.equal(missingAfter.lastErrorCode, 'INVALID_TLS_PIN');
    assert.ok(missingAfter.lastError && missingAfter.lastError.includes('TLS'));

    // Verifying the live pinned peer transitions it to connected + reachable
    const liveAfter = await controller.verifyPeer(liveBefore.id);
    assert.equal(liveAfter.connectionStatus, 'connected');
    assert.equal(liveAfter.reachabilityStatus, 'reachable');
    assert.equal(liveAfter.lastError, undefined);

    // Subsequent snapshot preserves both states accurately and sorts connected peer ahead
    const afterSnap = await controller.getPeersSnapshot();
    assert.equal(afterSnap.peers[0]?.target.hostId, liveHostId);
    assert.equal(afterSnap.peers[0]?.connectionStatus, 'connected');
    const persistedMissing = afterSnap.peers.find((p) => p.target.hostId === missingPinHostId);
    assert.equal(persistedMissing?.connectionStatus, 'error');
    assert.equal(persistedMissing?.reachabilityStatus, 'config_invalid');
    assert.equal(persistedMissing?.lastErrorCode, 'INVALID_TLS_PIN');

    const { resolvePeerRowPresentation, isPeerAgentLiveConnected } =
      await import('../apps/host-desktop/dist/shared/peer-status.js');
    workspaceAvailable = false;
    const readsBeforeFailure = statusReads;
    const degraded = await controller.verifyPeer(liveBefore.id);
    assert.equal(statusReads, readsBeforeFailure + 1);
    assert.equal(degraded.reachabilityStatus, 'reachable');
    assert.equal(degraded.connectionStatus, 'error');
    assert.equal(resolvePeerRowPresentation(degraded, 'codex').statusLabel, '未接通');
    assert.equal(resolvePeerRowPresentation(degraded, 'codex').statusCls, 'pill-neutral');
    assert.equal(resolvePeerRowPresentation(degraded, 'codex').avatarTone, 'connected');
    assert.equal(resolvePeerRowPresentation(degraded, 'codex').actionKind, 'reconnect');
    assert.equal(resolvePeerRowPresentation(degraded, 'antigravity').statusLabel, '已连接');
    assert.equal(isPeerAgentLiveConnected(degraded, 'antigravity'), true);
    assert.equal(
      isPeerAgentLiveConnected({ ...degraded, certificateChanged: true }, 'antigravity'),
      false,
    );
    assert.equal(
      isPeerAgentLiveConnected(
        { ...degraded, connectionStatus: 'disconnected', lastErrorCode: 'USER_DISCONNECTED' },
        'antigravity',
      ),
      false,
    );

    // A stale saved success or a reply from another machine cannot keep the row green.
    antigravityHost = 'wrong-host';
    const unverified = await controller.verifyPeer(liveBefore.id);
    assert.equal(unverified.antigravity, undefined);
    assert.equal(resolvePeerRowPresentation(unverified, 'antigravity').statusLabel, '未核验');
    assert.equal(resolvePeerRowPresentation(unverified, 'codex').statusLabel, '工作区不可用');
    assert.equal(resolvePeerRowPresentation(unverified, 'codex').statusCls, 'pill-warn');
    assert.equal(resolvePeerRowPresentation(unverified, 'codex').avatarTone, 'pending');
    antigravityHost = liveHostId;
    await controller.getPeerAntigravityStatus(liveBefore.id);
    const refreshed = (await controller.getPeersSnapshot()).peers.find(
      (p) => p.id === liveBefore.id,
    );
    assert.equal(resolvePeerRowPresentation(refreshed, 'antigravity').statusLabel, '已连接');
    assert.equal(resolvePeerRowPresentation(refreshed, 'codex').statusLabel, '未接通');
    assert.equal(resolvePeerRowPresentation(refreshed, 'codex').avatarTone, 'connected');
    workspaceAvailable = true;
    const restored = await controller.verifyPeer(liveBefore.id);
    assert.equal(resolvePeerRowPresentation(restored, 'codex').statusLabel, '已连接');
    assert.equal(restored.lastErrorCode, undefined);

    // User disconnect marks USER_DISCONNECTED (distinct from offline)
    const closedLive = await controller.closePeerConnection(liveBefore.id);
    assert.equal(closedLive.connectionStatus, 'disconnected');
    assert.equal(closedLive.lastErrorCode, 'USER_DISCONNECTED');

    // Removing the legacy missing-pin entry permanently dismisses it without corrupting hosts.json
    const forgot = await controller.forgetPeer(missingBefore.id);
    assert.equal(forgot.removed, true);
    const afterForget = await controller.getPeersSnapshot();
    assert.equal(
      afterForget.peers.some((p) => p.target.hostId === missingPinHostId),
      false,
    );
    const legacyStillOnDisk = JSON.parse(readFileSync(join(unifiedDir, 'hosts.json'), 'utf8'));
    assert.equal(legacyStillOnDisk.hosts.length, 2);

    // Even if a peer previously had supportsAntigravity=false and /v1/workspace returns 503,
    // verifyPeer must still probe /v1/antigravity and promote Antigravity to ready instead of staying unverified.
    workspaceAvailable = false;
    antigravityHost = liveHostId;
    const freshStoreDir = mkdtempSync(join(tmpdir(), 'agent-hub-mgr-agy-discover-'));
    try {
      const freshStore = new DesktopManagerStore(freshStoreDir, { allowPlaintextFallback: true });
      const freshController = new HostDesktopServiceController(freshStore, {
        hostStateDir: hostRuntimeDir,
        unifiedConfigDir: unifiedDir,
        allowLoopbackDiscovery: true,
      });
      const existingPeer = freshController['unifiedRegistry']
        ?.listPeers()
        .find((p) => p.target.hostId === liveHostId);
      if (existingPeer) {
        const { antigravity: _removedAgy, ...withoutAgy } = existingPeer;
        freshController['unifiedRegistry']?.upsertPeer({
          ...withoutAgy,
          supportsAntigravity: false,
        });
      }
      const readsBefore = statusReads;
      const verified = await freshController.verifyPeer(liveBefore.id);
      assert.equal(statusReads, readsBefore + 1);
      assert.equal(verified.supportsAntigravity, true);
      assert.equal(verified.antigravity?.ready, true);
      assert.equal(resolvePeerRowPresentation(verified, 'antigravity').statusLabel, '已连接');
      assert.equal(resolvePeerRowPresentation(verified, 'codex').statusLabel, '未接通');
      assert.equal(resolvePeerRowPresentation(verified, 'codex').avatarTone, 'connected');

      // Closing or forgetting the peer must invalidate live Antigravity verification cache.
      await freshController.closePeerConnection(liveBefore.id);
      assert.equal(freshController['verifiedAntigravityLive'].has(liveBefore.id), false);
    } finally {
      rmSync(freshStoreDir, { recursive: true, force: true });
    }
  } finally {
    if (direct) await direct.close();
    if (prevBonjour === undefined) delete process.env.HOST_AGENT_DISCOVERY_BONJOUR;
    else process.env.HOST_AGENT_DISCOVERY_BONJOUR = prevBonjour;
    rmSync(unifiedDir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
    rmSync(hostRuntimeDir, { recursive: true, force: true });
  }
});

test('resolvePeerRowPresentation covers all 8 peer states, multi-agent linkage, and inline button verbs', async () => {
  const { resolvePeerRowPresentation } =
    await import('../apps/host-desktop/dist/shared/peer-status.js');
  const basePeer = {
    id: '["codex","h1","h1","desktop-runtime"]',
    agentId: 'codex',
    name: 'Test Machine',
    target: { agentId: 'codex', hostId: 'h1', workspaceId: 'h1', runtimeId: 'desktop-runtime' },
    connectionMode: 'host-key',
    fingerprint: 'a'.repeat(64),
    trustedFingerprint: 'a'.repeat(64),
    certificateChanged: false,
    routes: [{ kind: 'lan', endpoint: 'https://192.168.8.10:8796', active: true }],
    discoveryStatus: 'saved',
    reachabilityStatus: 'reachable',
    connectionStatus: 'connected',
    authorizationStatus: 'authorized',
    capabilities: ['health'],
    supportsAntigravity: true,
    antigravity: { mode: 'machine-v2', ready: true, phase: 'idle', conversationCount: 2 },
  };

  // 1. Connected (Codex + Antigravity ready vs not started)
  assert.deepEqual(buildPeerAgentRows(basePeer), [['codex'], ['antigravity']]);
  assert.deepEqual(
    buildPeerAgentRows({ ...basePeer, authorizationMeta: { allowedAgents: ['antigravity'] } }),
    [['antigravity']],
  );
  const connCodex = resolvePeerRowPresentation(basePeer, 'codex');
  assert.equal(connCodex.statusLabel, '已连接');
  assert.equal(connCodex.avatarTone, 'connected');
  assert.equal(connCodex.actionKind, 'verify');
  assert.equal(connCodex.actionLabel, '核验');

  const connAgyReady = resolvePeerRowPresentation(basePeer, 'antigravity');
  assert.equal(connAgyReady.statusLabel, '已连接');
  assert.equal(connAgyReady.actionKind, 'verify');

  const connAgyNotStarted = resolvePeerRowPresentation(
    { ...basePeer, antigravity: { mode: 'machine-v2', ready: false, phase: 'unknown' } },
    'antigravity',
  );
  assert.equal(connAgyNotStarted.statusLabel, '未启动');
  assert.equal(connAgyNotStarted.actionKind, 'verify');

  // 2. Unpaired (discovered online)
  const discovered = {
    ...basePeer,
    authorizationStatus: 'unpaired',
    connectionStatus: 'disconnected',
  };
  assert.deepEqual(buildPeerAgentRows(discovered), [['codex', 'antigravity']]);
  assert.deepEqual(buildPeerAgentRows({ ...discovered, agentId: 'easywork' }), [['easywork']]);
  assert.deepEqual(buildPeerAgentRows({ ...discovered, certificateChanged: true }), [
    ['codex'],
    ['antigravity'],
  ]);
  const unpaired = resolvePeerRowPresentation(discovered, 'codex');
  assert.equal(unpaired.statusLabel, '未配对');
  assert.equal(unpaired.avatarTone, 'offline');
  assert.equal(unpaired.actionKind, 'pair');
  assert.equal(unpaired.actionLabel, '配对');

  // 3. Pending pairing recovery
  const pending = resolvePeerRowPresentation(
    { ...basePeer, authorizationStatus: 'pending_verification', connectionStatus: 'disconnected' },
    'codex',
  );
  assert.equal(pending.statusLabel, '待核对');
  assert.equal(pending.avatarTone, 'pending');
  assert.equal(pending.actionKind, 'recover');
  assert.equal(pending.actionLabel, '继续配对');

  // 4. Offline (both Codex and Antigravity rows synchronize to 已离线 + 重连)
  const offlinePeer = {
    ...basePeer,
    reachabilityStatus: 'unreachable',
    connectionStatus: 'disconnected',
  };
  const offlineCodex = resolvePeerRowPresentation(offlinePeer, 'codex');
  assert.equal(offlineCodex.statusLabel, '已离线');
  assert.equal(offlineCodex.avatarTone, 'offline');
  assert.equal(offlineCodex.actionKind, 'reconnect');
  assert.equal(offlineCodex.actionLabel, '重连');

  const offlineAgy = resolvePeerRowPresentation(offlinePeer, 'antigravity');
  assert.equal(offlineAgy.statusLabel, '已离线');
  assert.equal(offlineAgy.actionKind, 'reconnect');

  const reconnectingFeedback = resolvePeerRowPresentation(offlinePeer, 'codex', {
    verifyState: { phase: 'fail', verb: 'reconnect' },
  });
  assert.equal(reconnectingFeedback.actionLabel, '仍离线');

  // 5. User disconnected
  const userDisc = resolvePeerRowPresentation(
    {
      ...basePeer,
      connectionStatus: 'disconnected',
      reachabilityStatus: 'reachable',
      lastErrorCode: 'USER_DISCONNECTED',
    },
    'codex',
  );
  assert.equal(userDisc.statusLabel, '已断开');
  assert.equal(userDisc.avatarTone, 'offline');
  assert.equal(userDisc.actionKind, 'reconnect');
  assert.equal(userDisc.actionLabel, '重连');

  // 6. Auth rejected & TLS cert changed -> 重新配对
  const authRejected = resolvePeerRowPresentation(
    { ...basePeer, authorizationStatus: 'credentials_rejected', connectionStatus: 'disconnected' },
    'codex',
  );
  assert.equal(authRejected.statusLabel, '授权失效');
  assert.equal(authRejected.avatarTone, 'pending');
  assert.equal(authRejected.actionKind, 'repair');
  assert.equal(authRejected.actionLabel, '重新配对');

  const certChanged = resolvePeerRowPresentation(
    { ...basePeer, certificateChanged: true, reachabilityStatus: 'tls_mismatch' },
    'codex',
  );
  assert.equal(certChanged.statusLabel, '证书已变');
  assert.equal(certChanged.avatarTone, 'pending');
  assert.equal(certChanged.actionKind, 'repair');
  assert.equal(certChanged.actionLabel, '重新配对');

  // 7. Config invalid (missing TLS pin) -> 配置失效 + 移除
  const configInvalid = resolvePeerRowPresentation(
    {
      ...basePeer,
      fingerprint: '',
      trustedFingerprint: undefined,
      reachabilityStatus: 'config_invalid',
      connectionStatus: 'error',
    },
    'codex',
  );
  assert.equal(configInvalid.statusLabel, '配置失效');
  assert.equal(configInvalid.avatarTone, 'pending');
  assert.equal(configInvalid.actionKind, 'remove');
  assert.equal(configInvalid.actionLabel, '移除');

  // 8. Checking on startup -> 检测中 + disabled button
  const checking = resolvePeerRowPresentation(
    { ...basePeer, connectionStatus: 'disconnected', reachabilityStatus: 'unknown' },
    'codex',
    { checking: true },
  );
  assert.equal(checking.statusLabel, '检测中');
  assert.equal(checking.avatarTone, 'pending');
  assert.equal(checking.actionKind, 'checking');
  assert.equal(checking.actionDisabled, true);
});

test('Blank-state macOS Host fresh install -> keep-state uninstall -> reinstall -> purge-state uninstall preserves or purges identity cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'host-blank-lifecycle-'));
  const stateDir = join(root, 'state');
  const loginAgentsDir = join(root, 'LaunchAgents');
  const bundleSrcDir = join(root, 'host-runtime-src');
  mkdirSync(join(bundleSrcDir, 'dist'), { recursive: true });
  writeFileSync(join(bundleSrcDir, 'dist', 'runtime-entry.js'), 'console.log("stub");\n');

  let loaded = false;
  const calls = [];
  const fakeLaunchctl = {
    run: (args) => {
      calls.push(args.join(' '));
      if (args[0] === 'print') {
        if (!loaded) throw new Error('not loaded');
        return 'state = running\npid = 4242\n';
      }
      if (args[0] === 'bootstrap') {
        loaded = true;
        return '';
      }
      if (args[0] === 'bootout') {
        loaded = false;
        return '';
      }
      return '';
    },
    plutilJson: () => ({
      EnvironmentVariables: { HOST_AGENT_NAME: 'Blank Mac Test', HOST_AGENT_PORT: '8794' },
      ProgramArguments: [
        process.execPath,
        join(stateDir, 'runtime-bundle', 'dist', 'runtime-entry.js'),
      ],
    }),
  };

  try {
    // 0. True blank state
    const blank = inspectHostInstallation({
      stateDir,
      loginAgentsDir,
      platform: 'darwin',
      launchctl: fakeLaunchctl,
    });
    assert.equal(blank.installed, false);
    assert.equal(blank.state, 'uninstalled');

    // 1. Fresh install from blank state
    const installed = installMacOsHostRuntime({
      stateDir,
      loginAgentsDir,
      hostName: 'Blank Mac Test',
      loginAutostartPreference: true,
      runtimeBundleSourceDir: bundleSrcDir,
      nodePath: process.execPath,
      launchctl: fakeLaunchctl,
    });
    assert.equal(installed.action, 'fresh-install');
    assert.equal(installed.receipt.kind, 'install');
    assert.equal(installed.receipt.state, 'confirmed');
    assert.equal(existsSync(join(stateDir, 'runtime-bundle', 'dist', 'runtime-entry.js')), true);
    assert.equal(existsSync(join(stateDir, 'host-agent.plist')), true);
    assert.equal(existsSync(join(loginAgentsDir, 'com.codexmanage.host.desktop.plist')), true);
    assert.equal(existsSync(join(stateDir, 'runtime.json')), true);
    assert.equal(existsSync(join(stateDir, 'prepared-bridge.json')), true);
    const createdRuntime = JSON.parse(readFileSync(join(stateDir, 'runtime.json'), 'utf8'));
    const createdBridge = JSON.parse(readFileSync(join(stateDir, 'prepared-bridge.json'), 'utf8'));
    assert.equal(createdBridge.hostId, createdRuntime.hostId);
    const createdPlist = readFileSync(join(stateDir, 'host-agent.plist'), 'utf8');
    assert.equal(createdPlist.includes('CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG'), true);

    const afterInstall = inspectHostInstallation({
      stateDir,
      loginAgentsDir,
      platform: 'darwin',
      launchctl: fakeLaunchctl,
    });
    assert.equal(afterInstall.installed, true);
    assert.equal(afterInstall.running, true);
    assert.equal(afterInstall.hostId, createdRuntime.hostId);

    // 2. Uninstall service ONLY (preserve identity)
    const keepUninstall = uninstallMacOsHostLifecycle({
      stateDir,
      loginAgentsDir,
      purgeState: false,
      launchctl: fakeLaunchctl,
    });
    assert.equal(keepUninstall.receipt.kind, 'uninstall');
    assert.equal(keepUninstall.receipt.state, 'confirmed');
    assert.equal(existsSync(join(stateDir, 'host-agent.plist')), false);
    assert.equal(existsSync(join(loginAgentsDir, 'com.codexmanage.host.desktop.plist')), false);
    assert.equal(existsSync(join(stateDir, 'runtime.json')), true);

    const afterKeepUninstall = inspectHostInstallation({
      stateDir,
      loginAgentsDir,
      platform: 'darwin',
      launchctl: fakeLaunchctl,
    });
    assert.equal(afterKeepUninstall.installed, false);
    assert.equal(afterKeepUninstall.state, 'uninstalled');
    assert.equal(afterKeepUninstall.hostId, createdRuntime.hostId);

    // 3. Reinstall preserves hostId!
    const reinstalled = installMacOsHostRuntime({
      stateDir,
      loginAgentsDir,
      hostName: 'Blank Mac Test',
      loginAutostartPreference: true,
      runtimeBundleSourceDir: bundleSrcDir,
      nodePath: process.execPath,
      launchctl: fakeLaunchctl,
    });
    assert.equal(reinstalled.receipt.state, 'confirmed');
    assert.equal(
      inspectHostInstallation({
        stateDir,
        loginAgentsDir,
        platform: 'darwin',
        launchctl: fakeLaunchctl,
      }).hostId,
      createdRuntime.hostId,
    );

    // 4. Purge-state uninstall returns to 100% blank state
    const purgeUninstall = uninstallMacOsHostLifecycle({
      stateDir,
      loginAgentsDir,
      purgeState: true,
      launchctl: fakeLaunchctl,
    });
    assert.equal(purgeUninstall.receipt.state, 'confirmed');
    assert.equal(existsSync(stateDir), false);
    const afterPurge = inspectHostInstallation({
      stateDir,
      loginAgentsDir,
      platform: 'darwin',
      launchctl: fakeLaunchctl,
    });
    assert.equal(afterPurge.installed, false);
    assert.equal(afterPurge.state, 'uninstalled');
    assert.equal(afterPurge.hostId, null);
    assert.ok(calls.some((c) => c.startsWith('bootout ')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installation snapshot reports the installed Host package independently from the manager', async (t) => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const dir = makeTempPrivateDir('host-desktop-version-');
  try {
    const store = new DesktopManagerStore(join(dir, 'store'), { allowPlaintextFallback: true });
    const controller = new HostDesktopServiceController(store, {
      hostStateDir: dir,
      unifiedConfigDir: join(dir, 'unified'),
      appVersion: '9.0.0',
    });
    const programPath = join(dir, 'dist', 'runtime-entry.js');
    mkdirSync(join(dir, 'dist'));
    writeFileSync(programPath, '');
    const pkg = join(dir, 'package.json');
    const snapshot = {
      programPath,
      installed: true,
      running: false,
      state: 'stopped',
      autostartPlan: { mode: 'stopped' },
      readiness: { easyWork: { detected: false } },
      warnings: [],
    };
    t.mock.method(controller, 'inspectRawAsync', async () => snapshot);
    t.mock.method(controller, 'probeLocalEasyWorkListening', async () => ({ listening: false }));
    const read = async () => (await controller.inspectInstallation(true)).hostVersion;
    assert.equal(await read(), null);
    writeFileSync(pkg, JSON.stringify({ name: 'other', version: '8.1.0' }));
    assert.equal(await read(), null);
    writeFileSync(pkg, JSON.stringify({ name: '@codex-manage/host-agent', version: '1.2.3' }));
    assert.equal(await read(), '1.2.3');
    snapshot.installed = false;
    assert.equal(await read(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getAgentSetupGuide returns unified one-click setup guides for Codex, Antigravity, and EasyWork', async () => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const storeDir = makeTempPrivateDir('host-desktop-setup-store-');
  const unifiedDir = makeTempPrivateDir('host-desktop-setup-unified-');
  const hostStateDir = makeTempPrivateDir('host-desktop-setup-host-');
  try {
    const store = new DesktopManagerStore(storeDir, { allowPlaintextFallback: true });
    const controller = new HostDesktopServiceController(store, {
      hostStateDir,
      unifiedConfigDir: unifiedDir,
    });

    const codexGuide = await controller.getAgentSetupGuide('codex');
    assert.equal(codexGuide.agentId, 'codex');
    assert.equal(codexGuide.displayName, 'Codex');
    assert.equal(codexGuide.targetAppName, 'Codex');
    assert.ok(['not_installed', 'needs_config', 'ready'].includes(codexGuide.stage));
    assert.ok(codexGuide.agentPrompt.includes('agent-hub'));
    assert.match(codexGuide.agentPrompt, /管理本机服务无需配对/);
    assert.ok(codexGuide.checks.length >= 3);
    assert.ok(codexGuide.steps.length >= 3);

    const agyGuide = await controller.getAgentSetupGuide('antigravity');
    const legacyAgyGuide = await controller.getAntigravityGuide();
    assert.equal(agyGuide.agentId, 'antigravity');
    assert.equal(agyGuide.displayName, 'Antigravity');
    assert.equal(agyGuide.agentPrompt, legacyAgyGuide.agentPrompt);
    assert.equal(agyGuide.installed, legacyAgyGuide.installed);
    assert.equal(agyGuide.configured, legacyAgyGuide.configured);
    assert.equal(agyGuide.ready, legacyAgyGuide.sidecarReady);
    assert.ok(agyGuide.agentPrompt.includes('machine-v2'));
    assert.ok(agyGuide.checks.length >= 3);

    const ewGuide = await controller.getAgentSetupGuide('easywork');
    assert.equal(ewGuide.agentId, 'easywork');
    assert.equal(ewGuide.displayName, 'EasyWork');
    assert.equal(ewGuide.targetAppName, 'EasyWork');
    assert.ok(['not_installed', 'needs_config', 'ready'].includes(ewGuide.stage));
    assert.ok(ewGuide.agentPrompt.includes('EasyWork'));
    assert.match(ewGuide.steps.join(' '), /授权管理 → 本机连接/);
    assert.ok(ewGuide.checks.length >= 2);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
    rmSync(unifiedDir, { recursive: true, force: true });
    rmSync(hostStateDir, { recursive: true, force: true });
  }
});

test('Windows Host inspection detects windows-host-v1 current.json, Scheduled Task, Named Pipe, and all 3 Windows clients', async () => {
  const { detectExistingWindowsHostStateDir, inspectHostInstallation } =
    await import('../packages/service-runtime/dist/host-lifecycle.js');
  const root = makeTempPrivateDir('win-host-inspect-');
  const homeDir = join(root, 'home');
  const localAppDataDir = join(root, 'localappdata');
  const stateDir = join(root, 'state');
  const hostId = 'feba17ab-d91c-41eb-8dcb-0b1da3386eab';
  const programDir = join(homeDir, '.config/agent-hub/windows-host-v1/programs', 'a'.repeat(64));
  const instanceDir = join(homeDir, '.config/agent-hub/windows-host-v1/instances', hostId);
  const agySpoolDir = join(root, 'agy-spool');

  try {
    mkdirSync(join(programDir, 'bin'), { recursive: true });
    mkdirSync(instanceDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(agySpoolDir, { recursive: true });
    mkdirSync(join(localAppDataDir, 'Packages', 'OpenAI.Codex_2p2nqsd0c76g0'), {
      recursive: true,
    });
    mkdirSync(join(localAppDataDir, 'Programs', 'antigravity'), { recursive: true });
    mkdirSync(join(localAppDataDir, 'Programs', 'EasyWork'), { recursive: true });
    writeFileSync(join(localAppDataDir, 'Programs', 'antigravity', 'Antigravity.exe'), '');
    writeFileSync(join(localAppDataDir, 'Programs', 'EasyWork', 'EasyWork.exe'), '');
    writeFileSync(join(programDir, 'bin', 'node.exe'), '');
    writeFileSync(join(stateDir, 'runtime.json'), JSON.stringify({ hostId }));

    const agyBindingFile = join(
      homeDir,
      '.config/agent-hub/antigravity-machine-v2/antigravity-machine-v2.json',
    );
    mkdirSync(join(homeDir, '.config/agent-hub/antigravity-machine-v2'), { recursive: true });
    writeFileSync(agyBindingFile, JSON.stringify({ mode: 'machine-v2', directory: agySpoolDir }));
    writeFileSync(join(agySpoolDir, 'heartbeat.json'), JSON.stringify({ ok: true }));

    const instanceConfigPath = join(instanceDir, 'windows-host.json');
    writeFileSync(
      instanceConfigPath,
      JSON.stringify({
        environment: {
          HOST_AGENT_STATE_DIR: stateDir,
          HOST_AGENT_PORT: '8794',
          HOST_AGENT_DISCOVERY_PORT: '8796',
          HOST_AGENT_NAME: 'Windows / LAPTOP-F0OKUIVU',
          HOST_ANTIGRAVITY_BINDING_FILE: agyBindingFile,
        },
      }),
    );
    writeFileSync(
      join(homeDir, '.config/agent-hub/windows-host-v1/current.json'),
      JSON.stringify({
        format: 'windows-host-regular-installation-v1',
        hostId,
        program: programDir,
        state: stateDir,
        configuration: instanceConfigPath,
      }),
    );

    assert.equal(detectExistingWindowsHostStateDir(homeDir), stateDir);

    const snap = inspectHostInstallation({
      stateDir,
      platform: 'win32',
      homeDir,
      localAppDataDir,
      windowsTaskInspector: () => ({ installed: true, running: true, enabled: true, pid: 4728 }),
    });
    assert.equal(snap.installed, true);
    assert.equal(snap.running, true);
    assert.equal(snap.state, 'listening');
    assert.equal(snap.hostId, hostId);
    assert.equal(snap.hostName, 'Windows / LAPTOP-F0OKUIVU');
    assert.equal(snap.httpPort, 8794);
    assert.equal(snap.discoveryPort, 8796);
    assert.equal(snap.loginAutostartRegistered, true);
    assert.equal(snap.localAdminAvailable, true);
    assert.equal(
      snap.localAdminEndpoint,
      '\\\\.\\pipe\\agent-hub-host-admin-fc51bfbe588bf2ac64671d33',
    );
    assert.equal(snap.readiness.codexDesktop.ready, true);
    assert.equal(snap.readiness.easyWork.detected, true);
    assert.equal(snap.readiness.antigravity.installed, true);
    assert.equal(snap.readiness.antigravity.configured, true);
    assert.equal(snap.readiness.antigravity.sidecarReady, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows schtasks parser handles localized Running/Disabled/Ready outputs and inspectHostInstallationAsync resolves non-blockingly', async () => {
  const {
    inspectHostInstallationAsync,
    parseWindowsSchtasksListBuffer,
    parseWindowsSchtasksListOutput,
  } = await import('../packages/service-runtime/dist/host-lifecycle.js');

  assert.deepEqual(
    parseWindowsSchtasksListOutput('TaskName: \\CodexManage Host Agent\nStatus: Running\n'),
    { recognized: true, running: true, enabled: true },
  );
  assert.deepEqual(
    parseWindowsSchtasksListOutput('任务名: \\CodexManage Host Agent\n模式: 正在运行\n'),
    { recognized: true, running: true, enabled: true },
  );
  assert.deepEqual(
    parseWindowsSchtasksListOutput('任务名: \\CodexManage Host Agent\n状态: 已禁用\n'),
    { recognized: true, running: false, enabled: false },
  );
  assert.deepEqual(
    parseWindowsSchtasksListBuffer(Buffer.from('TaskName: \\Test\nStatus: Ready\n', 'utf8')),
    { recognized: true, running: false, enabled: true },
  );

  const root = makeTempPrivateDir('win-async-inspect-');
  try {
    const snap = await inspectHostInstallationAsync({
      stateDir: join(root, 'state'),
      platform: 'win32',
      homeDir: root,
      localAppDataDir: join(root, 'localappdata'),
      windowsTaskInspector: () => ({ installed: true, running: true, enabled: true }),
    });
    assert.equal(snap.installed, true);
    assert.equal(snap.running, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EasyWork local LAN direct probe marks Manager readiness & setup guide as ready instead of needs_config', async () => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const storeDir = makeTempPrivateDir('host-desktop-ew-store-');
  const unifiedDir = makeTempPrivateDir('host-desktop-ew-unified-');
  const hostStateDir = makeTempPrivateDir('host-desktop-ew-host-');
  try {
    const store = new DesktopManagerStore(storeDir, { allowPlaintextFallback: true });
    const controller = new HostDesktopServiceController(store, {
      hostStateDir,
      unifiedConfigDir: unifiedDir,
      probeLocalEasyWork: async () => ({
        listening: true,
        endpoint: 'https://192.168.8.126:4319',
        name: 'EasyWork Test PC',
      }),
    });

    const install = await controller.inspectInstallation(true);
    assert.equal(install.readiness.easyWork.detected, true);
    assert.equal(install.readiness.easyWork.lanListening, true);
    assert.equal(install.readiness.easyWork.endpoint, 'https://192.168.8.126:4319');
    assert.ok(install.readiness.easyWork.detail.includes('192.168.8.126:4319'));

    const guide = await controller.getAgentSetupGuide('easywork');
    assert.equal(guide.installed, true);
    assert.equal(guide.configured, true);
    assert.equal(guide.ready, true);
    assert.equal(guide.stage, 'ready');
    assert.equal(guide.statusLabel, '已开启直连');
    assert.equal(guide.checks[1]?.ok, true);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
    rmSync(unifiedDir, { recursive: true, force: true });
    rmSync(hostStateDir, { recursive: true, force: true });
  }
});

test('PeerConnectionManager preserves easywork agentId/connectionMode on automatic pairing and verifies via /host', async () => {
  const dir = makeTempPrivateDir('host-desktop-ew-pair-');
  const certInfo = makeSelfSignedCert(dir, 'EasyWork Local Test');
  const desktopDeviceId = `device-${randomUUID()}`;
  const workspaceId = 'workspace-test-001';
  let workspaceHits = 0;
  let hostHits = 0;
  const server = createHttpsServer({ key: certInfo.key, cert: certInfo.cert }, (req, res) => {
    if (req.url === '/host') {
      hostHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 1,
          name: 'EasyWork Test Machine',
          target: {
            desktopDeviceId,
            workspaceId,
            runtimeId: 'local',
          },
          fingerprint: certInfo.fingerprint,
          endpoints: [],
          connectionMode: 'automatic',
        }),
      );
      return;
    }
    if (req.url === '/v1/workspace') {
      workspaceHits += 1;
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const endpoint = `https://127.0.0.1:${port}`;
    const store = new DesktopManagerStore(join(dir, 'store'), {
      allowPlaintextFallback: true,
    });
    const manager = new PeerConnectionManager(store, { allowLoopback: true });

    const desc = await probeHttpsHostDescriptor(endpoint, { allowLoopback: true });
    assert.equal(desc.agentId, 'easywork');
    assert.equal(desc.connectionMode, 'easywork-native');

    const { HostDesktopServiceController } =
      await import('../apps/host-desktop/dist/main/service-controller.js');
    const peerId = JSON.stringify(['easywork', desktopDeviceId, workspaceId, 'local']);
    const controller = new HostDesktopServiceController(store, {
      hostStateDir: join(dir, 'host'),
      unifiedConfigDir: join(dir, 'unified'),
      allowLoopbackDiscovery: true,
      probeLocalEasyWork: async () => ({
        listening: true,
        endpoint,
        peerId,
        fingerprint: certInfo.fingerprint,
      }),
    });
    const local = await controller.probeManualHost(endpoint);
    assert.equal(local.isLocalMachine, true);
    assert.equal(local.authorizationStatus, 'unpaired');
    assert.deepEqual(store.listPeers(), []);

    const paired = await manager.pairHost({
      peerId,
      endpoint,
      expectedFingerprint: certInfo.fingerprint,
      outOfBandVerified: true,
      mode: 'automatic',
    });
    assert.equal(paired.agentId, 'easywork');
    assert.equal(paired.target.agentId, 'easywork');
    assert.equal(paired.connectionMode, 'easywork-native');
    assert.equal(paired.authorizationStatus, 'authorized');
    assert.equal(paired.connectionStatus, 'connected');

    const verified = await manager.verifyPeer(paired.id);
    assert.equal(verified.agentId, 'easywork');
    assert.equal(verified.connectionStatus, 'connected');
    assert.equal(verified.reachabilityStatus, 'reachable');
    assert.equal(workspaceHits, 0);
    assert.ok(hostHits >= 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Group verified Codex and EasyWork by computer without sharing identity, authorization or pairing method', () => {
  const codex = {
    id: 'a',
    agentId: 'codex',
    name: 'Desk',
    connectionMode: 'host-key',
    supportsAntigravity: true,
    authorizationStatus: 'authorized',
    routes: [{ endpoint: 'https://192.168.1.7:8796', lastVerifiedAt: 'now', active: true }],
  };
  const easywork = {
    id: 'b',
    agentId: 'easywork',
    name: 'EW',
    connectionMode: 'easywork-native',
    authorizationStatus: 'unpaired',
    routes: [{ endpoint: 'https://192.168.1.7:4319', lastVerifiedAt: 'now', active: true }],
  };
  const groups = groupComputerPeers([easywork, codex]);
  assert.deepEqual(groups, [[codex, easywork]]);
  assert.equal(directPairingMethod(groups[0][0], 'direct'), 'host-key');
  assert.equal(directPairingMethod(groups[0][1], 'direct'), 'automatic');
  assert.equal(
    directPairingMethod({ ...easywork, easyWorkPairing: 'code' }, 'direct'),
    'easywork-code',
  );
  assert.equal(directPairingMethod(easywork, 'relay'), 'host-key');
  assert.equal(
    groupComputerPeers([
      codex,
      {
        ...easywork,
        name: codex.name,
        routes: [{ ...easywork.routes[0], lastVerifiedAt: undefined }],
      },
    ]).length,
    2,
  );
  assert.equal(groupComputerPeers([codex, easywork, { ...codex, id: 'other' }]).length, 3);
  assert.equal(groupComputerPeers([codex, { ...easywork, certificateChanged: true }]).length, 2);
  assert.equal(
    groupComputerPeers([
      { ...codex, isLocalMachine: true },
      { ...easywork, isLocalMachine: true, routes: [] },
    ]).length,
    1,
  );
});

test('Overview and discovery count only other computers and keep optional local bindings separate', () => {
  const local = {
    id: 'local',
    name: 'Desk',
    agentId: 'codex',
    isLocalMachine: true,
    supportsAntigravity: true,
    authorizationStatus: 'authorized',
    discoveryStatus: 'saved',
    fingerprint: 'a'.repeat(64),
    routes: [],
  };
  const localEW = { ...local, id: 'local-ew', agentId: 'easywork', fingerprint: 'b'.repeat(64) };
  const remote = {
    ...local,
    id: 'remote',
    isLocalMachine: false,
    authorizationStatus: 'unpaired',
    discoveryStatus: 'discovered',
    fingerprint: 'c'.repeat(64),
    routes: [{ endpoint: 'https://192.168.1.7:8796', lastVerifiedAt: 'now' }],
  };
  const remoteEW = {
    ...remote,
    id: 'remote-ew',
    agentId: 'easywork',
    routes: [{ endpoint: 'https://192.168.1.7:4319', lastVerifiedAt: 'now' }],
  };
  const saved = { ...local, id: 'saved', isLocalMachine: false };
  const lists = buildComputerLists(
    [local, localEW, remote, remoteEW, saved],
    [local, { ...localEW, isLocalMachine: false }, remote, remoteEW],
  );
  assert.deepEqual(lists.localPeers, [local, localEW]);
  assert.deepEqual(lists.overviewGroups, [[remote, remoteEW], [saved]]);
  assert.deepEqual(lists.discoveryGroups, [[remote, remoteEW]]);
  assert.equal(lists.discoveryGroups[0][0].authorizationStatus, 'unpaired');
  const changed = { ...localEW, isLocalMachine: false, fingerprint: 'd'.repeat(64) };
  assert.deepEqual(buildComputerLists([localEW], [changed]).discoveryGroups, [[changed]]);
});

test('Legacy EasyWork uses the real target and the current local address, never a synthetic Codex peer or a legacy Bearer', async () => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const dir = makeTempPrivateDir('host-desktop-legacy-ew-');
  try {
    const target = {
      agentId: 'easywork',
      hostId: 'device-1',
      workspaceId: 'w-1',
      runtimeId: 'local',
    };
    const peerId = JSON.stringify(['easywork', 'device-1', 'w-1', 'local']);
    const fingerprint = 'f'.repeat(64);
    const endpoint = 'https://192.168.1.9:4319';
    writeFileSync(
      join(dir, 'hosts.json'),
      JSON.stringify({
        schemaVersion: 1,
        hosts: [
          {
            name: 'old',
            ...target,
            target,
            endpoint: 'https://192.168.2.10:4319',
            tlsPin: { sha256: fingerprint },
            clientKey: 'not-a-device-binding',
          },
        ],
      }),
      { mode: 0o600 },
    );
    const registry = new UnifiedPeerRegistry(dir);
    const [entry] = registry.listPeers();
    assert.equal(entry.id, peerId);
    assert.equal(entry.authorizationStatus, 'unpaired');
    assert.equal(registry.resolveCredential(entry), null);
    const controller = new HostDesktopServiceController(
      new DesktopManagerStore(join(dir, 'store'), { allowPlaintextFallback: true }),
      {
        hostStateDir: join(dir, 'host'),
        unifiedConfigDir: dir,
        probeLocalEasyWork: async () => ({ listening: true, endpoint, peerId, fingerprint }),
      },
    );
    const { peers } = await controller.getPeersSnapshot();
    assert.equal(peers.length, 1);
    assert.equal(peers[0].isLocalMachine, true);
    assert.equal(peers[0].connectionMode, 'easywork-native');
    assert.equal(peers[0].routes.find((r) => r.active).endpoint, endpoint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Local Codex peer still groups with same-machine EasyWork by verified IP even when EasyWork loopback flag is absent', () => {
  const localCodex = {
    id: 'local-codex',
    agentId: 'codex',
    name: 'MacBook 128G',
    isLocalMachine: true,
    connectionMode: 'host-key',
    supportsAntigravity: true,
    discoveryStatus: 'saved',
    connectionStatus: 'connected',
    authorizationStatus: 'authorized',
    fingerprint: 'a'.repeat(64),
    routes: [
      { endpoint: 'https://192.168.8.201:8796', lastVerifiedAt: 'now', active: true },
      { endpoint: 'https://100.96.0.3:8796', lastVerifiedAt: 'now', active: false },
    ],
  };
  const localEasyWorkWithoutFlag = {
    id: 'local-easywork',
    agentId: 'easywork',
    name: 'EasyWork MacBook',
    isLocalMachine: false,
    connectionMode: 'easywork-native',
    discoveryStatus: 'saved',
    connectionStatus: 'connected',
    authorizationStatus: 'authorized',
    fingerprint: 'b'.repeat(64),
    routes: [{ endpoint: 'https://192.168.8.201:4319', lastVerifiedAt: 'now', active: true }],
  };
  const groups = groupComputerPeers([localEasyWorkWithoutFlag, localCodex]);
  assert.deepEqual(groups, [[localCodex, localEasyWorkWithoutFlag]]);

  // Still refuses to group when a third runtime shares the same IP
  const thirdPeer = {
    ...localCodex,
    id: 'other-codex',
    isLocalMachine: false,
  };
  assert.equal(groupComputerPeers([localCodex, localEasyWorkWithoutFlag, thirdPeer]).length, 3);
  const peers = [localCodex, localEasyWorkWithoutFlag, thirdPeer];
  const lists = buildComputerLists(peers, peers);
  assert.deepEqual(lists.overviewGroups, [[localEasyWorkWithoutFlag], [thirdPeer]]);
  assert.deepEqual(lists.discoveryGroups, lists.overviewGroups);
});

test('HostDesktopServiceController remembers loopback-verified local EasyWork across transient probe timeouts and preserves unified routes', async () => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const dir = makeTempPrivateDir('host-desktop-local-ew-sticky-');
  try {
    const target = {
      agentId: 'easywork',
      hostId: 'device-sticky-1',
      workspaceId: 'ws-sticky-1',
      runtimeId: 'local',
    };
    const peerId = JSON.stringify(['easywork', 'device-sticky-1', 'ws-sticky-1', 'local']);
    const fingerprint = 'c'.repeat(64);
    const registry = new UnifiedPeerRegistry(dir);
    registry.upsertPeer({
      id: peerId,
      agentId: 'easywork',
      name: 'EasyWork Local',
      target,
      connectionMode: 'easywork-native',
      fingerprint,
      trustedFingerprint: fingerprint,
      certificateChanged: false,
      routes: [
        {
          kind: 'lan',
          endpoint: 'https://192.168.8.201:4319',
          active: true,
          lastVerifiedAt: 'now',
        },
        { kind: 'tailscale', endpoint: 'https://100.96.0.3:4319', active: false },
      ],
      capabilities: ['history'],
      authorizationStatus: 'authorized',
      authKind: 'easywork-binding-v1',
    });
    const store = new DesktopManagerStore(join(dir, 'store'), { allowPlaintextFallback: true });
    store.upsertPeer({
      id: peerId,
      agentId: 'easywork',
      name: 'EasyWork Local',
      target,
      connectionMode: 'easywork-native',
      fingerprint,
      trustedFingerprint: fingerprint,
      certificateChanged: false,
      routes: [
        {
          kind: 'lan',
          endpoint: 'https://192.168.8.201:4319',
          active: true,
          lastVerifiedAt: 'now',
        },
      ],
      discoveryStatus: 'saved',
      reachabilityStatus: 'reachable',
      connectionStatus: 'connected',
      authorizationStatus: 'authorized',
      capabilities: ['history'],
      secrets: {},
    });

    let listening = true;
    const controller = new HostDesktopServiceController(store, {
      hostStateDir: join(dir, 'host'),
      unifiedConfigDir: dir,
      probeLocalEasyWork: async () =>
        listening
          ? { listening: true, endpoint: 'https://192.168.8.201:4319', peerId, fingerprint }
          : { listening: false, endpoint: null },
    });

    const snap1 = await controller.getPeersSnapshot();
    const ew1 = snap1.peers.find((p) => p.id === peerId);
    assert.equal(ew1.isLocalMachine, true);
    assert.ok(ew1.routes.some((r) => r.endpoint === 'https://100.96.0.3:4319'));

    // Simulate transient loopback probe failure (e.g. EasyWork busy > timeout)
    listening = false;
    controller.invalidateInstallationCache();
    const snap2 = await controller.getPeersSnapshot();
    const ew2 = snap2.peers.find((p) => p.id === peerId);
    assert.equal(ew2.isLocalMachine, true);
    const inst2 = await controller.inspectInstallation(true);
    assert.equal(inst2.readiness.easyWork.lanListening, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Local Codex verifyPeer awaits in-flight managed runtime reload and retries transient post-reload ECONNREFUSED', async () => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const dir = makeTempPrivateDir('host-desktop-sync-verify-race-');
  try {
    const hostStateDir = join(dir, 'host');
    mkdirSync(hostStateDir, { recursive: true, mode: 0o700 });
    const hostId = '11111111-2222-4333-8444-555555555555';
    writeFileSync(join(hostStateDir, 'runtime.json'), JSON.stringify({ hostId }), { mode: 0o600 });
    writeFileSync(
      join(hostStateDir, 'host-agent.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict/></plist>\n',
      { mode: 0o600 },
    );

    const target = {
      agentId: 'codex',
      hostId,
      workspaceId: hostId,
      runtimeId: 'desktop-runtime',
    };
    const peerId = JSON.stringify(['codex', hostId, hostId, 'desktop-runtime']);
    const fingerprint = 'd'.repeat(64);
    const registry = new UnifiedPeerRegistry(dir);
    registry.upsertPeer(
      {
        id: peerId,
        agentId: 'codex',
        name: 'Local MacBook',
        target,
        connectionMode: 'host-key',
        fingerprint,
        trustedFingerprint: fingerprint,
        certificateChanged: false,
        routes: [{ kind: 'tailscale', endpoint: 'https://100.96.0.3:8796', active: true }],
        capabilities: ['antigravity:desktop:v2'],
        supportsAntigravity: true,
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
      },
      { deviceToken: 't'.repeat(43) },
    );

    const store = new DesktopManagerStore(join(dir, 'store'), { allowPlaintextFallback: true });
    let releaseSync;
    const syncGate = new Promise((resolve) => {
      releaseSync = resolve;
    });
    let syncDone = false;
    let probeCalls = 0;

    const controller = new HostDesktopServiceController(store, {
      hostStateDir,
      unifiedConfigDir: dir,
      managedRuntimeSource: join(dir, 'runtime-src'),
      localPostSyncRetryDelayMs: 20,
      localPostSyncRetryTimeoutMs: 1_500,
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
      runManagedProgram: async () => {
        await syncGate;
        syncDone = true;
        return {
          version: 1,
          operationId: 'op-reload-1',
          kind: 'start',
          state: 'confirmed',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          desiredListening: true,
          loginAutostartPreference: true,
        };
      },
      probeUnifiedPeer: async () => {
        probeCalls += 1;
        // Must not probe while programSync is still in flight
        assert.equal(syncDone, true);
        // Simulate HTTPS :8796 binding ~40ms after localAdminEndpoint health confirmed
        if (probeCalls <= 2) {
          throw Object.assign(new Error('connect ECONNREFUSED 100.96.0.3:8796'), {
            code: 'ECONNREFUSED',
          });
        }
        return { ok: true };
      },
    });

    const syncPromise = controller.reconcileInstalledProgram();
    const verifyPromise = controller.verifyPeer(peerId);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(probeCalls, 0);
    releaseSync();

    const [_, verified] = await Promise.all([syncPromise, verifyPromise]);
    assert.equal(verified.connectionStatus, 'connected');
    assert.equal(verified.reachabilityStatus, 'reachable');
    assert.equal(probeCalls >= 3, true);
    assert.equal(
      store.getDiagnostics().some((d) => d.scope === 'peer-verify' && d.targetHostId === hostId),
      false,
    );

    // Non-transient TLS mismatch must not be retried
    let mismatchCalls = 0;
    const mismatchController = new HostDesktopServiceController(store, {
      hostStateDir,
      unifiedConfigDir: dir,
      managedRuntimeSource: join(dir, 'runtime-src'),
      localPostSyncRetryDelayMs: 10,
      localPostSyncRetryTimeoutMs: 500,
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
      runManagedProgram: async () => undefined,
      probeUnifiedPeer: async () => {
        mismatchCalls += 1;
        throw Object.assign(new Error('TLS cert changed'), { code: 'TLS_CERT_CHANGED' });
      },
    });
    await mismatchController.reconcileInstalledProgram();
    const failedPeer = await mismatchController.verifyPeer(peerId);
    assert.equal(mismatchCalls, 1);
    assert.equal(failedPeer.reachabilityStatus, 'tls_mismatch');

    // If local peer failed before programSync reloaded the Host, reconcileInstalledProgram auto-recovers it
    let recoverProbes = 0;
    let shouldFailProbe = true;
    const recoverController = new HostDesktopServiceController(store, {
      hostStateDir,
      unifiedConfigDir: dir,
      managedRuntimeSource: join(dir, 'runtime-src'),
      localPostSyncRetryDelayMs: 10,
      localPostSyncRetryTimeoutMs: 500,
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
      runManagedProgram: async () => {
        shouldFailProbe = false;
        return {
          version: 1,
          operationId: 'op-reload-2',
          kind: 'start',
          state: 'confirmed',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          desiredListening: true,
          loginAutostartPreference: true,
        };
      },
      probeUnifiedPeer: async () => {
        recoverProbes += 1;
        if (shouldFailProbe) {
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        }
        return { ok: true };
      },
    });
    const beforeSync = await recoverController.verifyPeer(peerId);
    assert.equal(beforeSync.connectionStatus, 'disconnected');
    await recoverController.reconcileInstalledProgram();
    // Wait briefly for post-sync background re-verify to complete
    const recoverDeadline = Date.now() + 1_500;
    let afterSync = (await recoverController.getPeersSnapshot()).peers.find((p) => p.id === peerId);
    while (afterSync?.connectionStatus !== 'connected' && Date.now() < recoverDeadline) {
      await new Promise((r) => setTimeout(r, 20));
      afterSync = (await recoverController.getPeersSnapshot()).peers.find((p) => p.id === peerId);
    }
    assert.equal(afterSync?.connectionStatus, 'connected');
    assert.equal(recoverProbes >= 2, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconcileInstalledProgram auto-installs uninstalled Host by default and respects manual uninstall suppression', async () => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const dir = makeTempPrivateDir('agent-hub-auto-install-');
  try {
    const store = new DesktopManagerStore(join(dir, 'store'), {
      isAvailable: () => true,
      encrypt: (v) => Buffer.from(v).toString('base64'),
      decrypt: (v) => Buffer.from(v, 'base64').toString('utf8'),
    });
    const hostStateDir = join(dir, 'host-state');
    mkdirSync(hostStateDir, { recursive: true, mode: 0o700 });
    const actions = [];
    let releaseInstall;
    const installGate = new Promise((r) => {
      releaseInstall = r;
    });

    const controller = new HostDesktopServiceController(store, {
      hostStateDir,
      homeDir: dir,
      serviceLabel: 'com.codexmanage.test.auto-install',
      loginAgentsDir: join(dir, 'LaunchAgents'),
      windowsTaskName: 'AgentHubTestAutoInstallTask',
      unifiedConfigDir: dir,
      managedRuntimeSource: join(dir, 'runtime-src'),
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
      runManagedProgram: async (_source, _ver, _stateDir, _node, action) => {
        actions.push(action);
        if (action.action === 'install' && actions.length === 1) {
          await installGate;
        }
        const now = new Date().toISOString();
        return {
          version: 1,
          operationId: `op-${actions.length}`,
          kind: action.action === 'uninstall' ? 'uninstall' : 'install',
          state: 'confirmed',
          startedAt: now,
          updatedAt: now,
          finishedAt: now,
          desiredListening: action.action !== 'uninstall',
          loginAutostartPreference: action.action !== 'uninstall',
        };
      },
    });

    const reconcilePromise = controller.reconcileInstalledProgram();
    await new Promise((r) => setTimeout(r, 40));
    // While auto-install is running on an uninstalled Host, UI receives 'configuring' state.
    const duringInstall = await controller.inspectInstallation(true);
    assert.equal(duringInstall.state, 'configuring');
    releaseInstall();
    await reconcilePromise;

    assert.equal(actions.length, 1);
    assert.equal(actions[0].action, 'install');
    assert.equal(actions[0].loginAutostartPreference, true);

    // After manual uninstall, auto-install must stay suppressed on subsequent launches.
    await controller.uninstallHost({ purgeState: false });
    assert.equal(store.isHostAutoInstallSuppressed(), true);
    const countBefore = actions.length;
    await controller.reconcileInstalledProgram();
    assert.equal(actions.length, countBefore);

    // Explicit reinstall clears the suppression flag.
    store.setHostAutoInstallSuppressed(true);
    const manualInstallController = new HostDesktopServiceController(store, {
      hostStateDir,
      unifiedConfigDir: dir,
      localAdminEndpointOverride: join(dir, 'unused.sock'),
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
    });
    await manualInstallController.applyInstall({ loginAutostartPreference: true });
    assert.equal(store.isHostAutoInstallSuppressed(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Host install fallback carries only the platform, version and safe reason; task-running alone is not readiness', async () => {
  const { hostInstallRecovery, hostInstallationReady } =
    await import('../apps/host-desktop/dist/shared/host-install.js');
  const failure = hostInstallRecovery(
    'win32',
    '0.1.30',
    new Error(
      "Error invoking remote method 'applyInstall': Error: Host 程序同步未完成，windows-host-bootstrap-dirs.ps1，退出码 1（WINDOWS_SCRIPT_EXECUTION_BLOCKED）",
    ),
  );
  assert.equal(failure.code, 'WINDOWS_SCRIPT_EXECUTION_BLOCKED');
  assert.match(failure.detail, /Windows 拦截/);
  assert.match(failure.prompt, /Windows.*v0\.1\.30.*WINDOWS_SCRIPT_EXECUTION_BLOCKED/);
  assert.match(failure.prompt, /不要绕过组策略/);
  assert.match(failure.prompt, /Host ID、证书/);
  const unknown = hostInstallRecovery(
    'darwin',
    '1.0.0\nunsafe-version',
    new Error('C:\\private\\x token=private-value https://private.invalid'),
  );
  assert.match(unknown.prompt, /LaunchAgent/);
  assert.doesNotMatch(unknown.prompt, /unsafe-version|private|windows-host-v1/);
  const snap = { installed: true, running: true, hostId: 'fixture', localAdminAvailable: false };
  assert.equal(hostInstallationReady(snap), false);
  assert.equal(hostInstallationReady({ ...snap, localAdminAvailable: true }), true);
});

test('HostDesktopServiceController auto-syncs companion CLI and SKILL on startup/upgrade and newly added client roots while coalescing concurrent calls', async () => {
  const { HostDesktopServiceController } =
    await import('../apps/host-desktop/dist/main/service-controller.js');
  const dir = makeTempPrivateDir('agent-hub-companion-autosync-');
  const companionSrc = join(import.meta.dirname, '../apps/host-desktop/dist/companion');
  try {
    const fakeHome = join(dir, 'home');
    mkdirSync(fakeHome, { recursive: true });
    const store = new DesktopManagerStore(join(dir, 'store'), makeTestSecretProtector());
    const controller = new HostDesktopServiceController(store, {
      hostStateDir: join(dir, 'host-state'),
      homeDir: fakeHome,
      companionSourceDir: companionSrc,
      autoSyncCompanion: true,
      unifiedConfigDir: join(dir, 'unified'),
      localAdminEndpointOverride: join(dir, 'unused.sock'),
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
    });

    // Coalesced concurrent installCompanion calls run cleanly and sync CLI + agents/codex/antigravity
    const [r1, r2] = await Promise.all([
      controller.syncCompanionIfNeeded(),
      controller.installCompanion(),
    ]);
    assert.ok(r1);
    assert.equal(r1.changedCli, true);
    assert.equal(r2.status.needsSync, false);
    assert.equal(await controller.syncCompanionIfNeeded(), null);

    // When user later installs Claude Code (~/.claude appears) and Desktop Manager resumes background checks,
    // companion SKILL is automatically synced into ~/.claude/skills/agent-hub without manual intervention.
    mkdirSync(join(fakeHome, '.claude'), { recursive: true });
    const beforeResume = await controller.getCompanionStatus();
    assert.equal(beforeResume.needsSync, true);
    assert.equal(beforeResume.canAutoSync, true);

    controller.resumeBackgroundUpdateChecks();
    const deadline = Date.now() + 2_000;
    let afterResume = await controller.getCompanionStatus();
    while (afterResume.needsSync && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
      afterResume = await controller.getCompanionStatus();
    }
    assert.equal(afterResume.needsSync, false);
    assert.equal(existsSync(join(fakeHome, '.claude', 'skills', 'agent-hub', 'SKILL.md')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
