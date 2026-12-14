import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { machineRuntimeTargetKey } from '../packages/protocol/dist/index.js';
import { summarizeNetworkConfig } from '../packages/service-runtime/dist/index.js';
import { startRelayGateway } from '../apps/relay-gateway/dist/gateway-server.js';
import { loadOrCreateHostTlsIdentity } from '../apps/host-agent/dist/host-identity-tls.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { AccessGrantStore } from '../apps/host-agent/dist/access-grants.js';
import { HostRelayConnector } from '../apps/host-agent/dist/relay-connector.js';
import { HostRelayConfigStore } from '../apps/host-agent/dist/relay-config.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { HostDesktopServiceController } from '../apps/host-desktop/dist/main/service-controller.js';
import {
  isPeerConfigInvalid,
  resolvePeerRowPresentation,
} from '../apps/host-desktop/dist/shared/peer-status.js';
import { redactDiagnosticText } from '../apps/host-desktop/dist/shared/redaction.js';

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function plaintextProtector() {
  return {
    isAvailable: () => true,
    encrypt: (s) => Buffer.from(s, 'utf8').toString('base64'),
    decrypt: (c) => Buffer.from(c, 'base64').toString('utf8'),
  };
}

test('Phase 2: Desktop Manager tri-mode coordinated commit, ahrelay invite export/import, pure-relay E2EE discovery/pairing/verification, hybrid fallback, and multi-target isolation', async () => {
  const workDir = makeTempDir('relay-phase2-desktop-');
  const hostAStateDir = join(workDir, 'host-a-state');
  const desktopAStoreDir = join(workDir, 'desktop-a-store');
  const desktopAUnifiedDir = join(workDir, 'desktop-a-unified');
  const desktopBStoreDir = join(workDir, 'desktop-b-store');
  const desktopBUnifiedDir = join(workDir, 'desktop-b-unified');
  const accessToken = 'phase2-gateway-token-987654321';

  const gateway = await startRelayGateway({
    bindAddress: '127.0.0.1',
    port: 0,
    allowLoopbackHttp: true,
    accessTokens: [accessToken],
    stun: { enabled: false },
  });

  try {
    // 1. Bring up Host A (TLS identity + PrivateConnections + AccessGrants + HostRelayConnector + LocalAdminIPC)
    const hostATls = await loadOrCreateHostTlsIdentity(hostAStateDir);
    const hostAId = randomUUID();
    const hostATarget = {
      agentId: 'codex',
      hostId: hostAId,
      workspaceId: hostAId,
      runtimeId: 'desktop-runtime',
    };
    writeFileSync(join(hostAStateDir, 'host-id'), `${hostAId}\n`, { mode: 0o600 });

    const privateConnectionsA = new PrivateConnections(hostAStateDir);
    const accessGrantsA = new AccessGrantStore(hostAStateDir);
    const createdGrantA = accessGrantsA.create(
      { grantType: 'permanent', allowedAgents: ['codex', 'antigravity'], label: 'Desktop B Relay' },
      hostATarget,
    );
    const hostARelayStore = new HostRelayConfigStore({
      stateDirectory: hostAStateDir,
      configDir: desktopAUnifiedDir,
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
    privateConnectionsA.onRevoked((sha) => {
      for (const fn of activeChannels.get(sha) ?? []) fn();
      activeChannels.delete(sha);
    });

    const connectorA = new HostRelayConnector(
      {
        name: 'Desktop A Studio',
        tlsIdentity: hostATls,
        target: () => hostATarget,
        supportsAntigravity: () => true,
        authenticateDevice: (supplied, t) => privateConnectionsA.authenticate(supplied, t),
        trackDeviceChannel,
        claimDispatcher: {
          masterToken: randomBytes(32).toString('base64url'),
          claim: (input) => privateConnectionsA.claim(input, hostATarget),
          claimWithGrant: (supplied, input) => {
            const grant = accessGrantsA.matchForClaim(supplied, hostATarget);
            if (!grant) return null;
            return privateConnectionsA.claim(input, hostATarget, {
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
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                hostId: hostAId,
                name: 'Desktop A Studio',
                projects: [],
                threads: [],
                capabilities: ['health', 'antigravity:desktop:v2', 'files:resumable-upload-v1'],
                authorization: {
                  grantType: 'permanent',
                  grantId: createdGrantA.grant.grantId,
                  grantLabel: 'Desktop B Relay',
                  allowedAgents: ['codex', 'antigravity'],
                  expiresAt: null,
                },
              }),
            );
            return;
          }
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'not_found' }));
        },
      },
      hostARelayStore.read(),
    );

    const adminServerA = await startHostLocalAdminServer({
      directory: hostAStateDir,
      connections: privateConnectionsA,
      grants: accessGrantsA,
      target: () => hostATarget,
      relay: {
        getConfig: () => summarizeNetworkConfig(hostARelayStore.read()),
        setConfig: async (input) => {
          const next = hostARelayStore.update(input);
          await connectorA.applyConfig(next);
          return {
            persistedRevision: next.configRevision,
            config: summarizeNetworkConfig(next),
            status: connectorA.status(),
          };
        },
        getStatus: () => connectorA.status(),
      },
    });

    try {
      // 2. Desktop A controller coordinates dual-file update (client + live Host A via Local Admin IPC)
      const storeA = new DesktopManagerStore(desktopAStoreDir, plaintextProtector());
      const controllerA = new HostDesktopServiceController(storeA, {
        hostStateDir: hostAStateDir,
        unifiedConfigDir: desktopAUnifiedDir,
        localAdminEndpointOverride: adminServerA.endpoint,
        allowLoopbackDiscovery: true,
      });

      const snapA0 = await controllerA.getNetworkModeSnapshot();
      assert.equal(snapA0.config.networkMode, 'direct');
      assert.equal(snapA0.hostSynced, true);
      assert.equal(snapA0.p2pGateStatus, 'disabled_pending_gate');

      const { roomSecret } = await controllerA.generateRelayRoomSecret();
      const snapA1 = await controllerA.updateNetworkMode({
        expectedRevision: 0,
        networkMode: 'relay',
        relayUrl: gateway.canonicalOrigin,
        roomSecret,
        accessToken,
        allowLoopbackHttp: true,
      });
      assert.equal(snapA1.config.networkMode, 'relay');
      assert.equal(snapA1.config.configRevision, 1);
      assert.equal(snapA1.hostSynced, true);

      // Wait for Host A to connect online in the room
      let hostOnline = false;
      for (let i = 0; i < 40; i++) {
        const s = await controllerA.getNetworkModeSnapshot();
        if (s.hostStatus?.connectionState === 'online') {
          hostOnline = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(
        hostOnline,
        true,
        'Host A must connect online to Relay Gateway after updateNetworkMode',
      );

      // Export ahrelay://v1 invite URI & confirm redaction strips it from diagnostics
      const exported = await controllerA.exportRelayInviteUri();
      assert.ok(exported.inviteUri.startsWith('ahrelay://v1?'));
      assert.equal(exported.hasAccessToken, true);
      const redacted = redactDiagnosticText(`Invite link: ${exported.inviteUri} copied`);
      assert.equal(redacted.includes(roomSecret), false);
      assert.equal(redacted.includes(accessToken), false);
      assert.match(redacted, /\[REDACTED\]/);

      // 3. Desktop B imports Desktop A's invite URI, tests connection, discovers Host A purely over Relay
      const storeB = new DesktopManagerStore(desktopBStoreDir, plaintextProtector());
      const controllerB = new HostDesktopServiceController(storeB, {
        hostStateDir: join(workDir, 'host-b-uninstalled'),
        unifiedConfigDir: desktopBUnifiedDir,
        allowLoopbackDiscovery: true,
      });

      const parsedInvite = await controllerB.parseRelayInviteUriInput(exported.inviteUri);
      assert.equal(parsedInvite.relayUrl, gateway.canonicalOrigin);
      assert.equal(parsedInvite.roomSecret, roomSecret);
      assert.equal(parsedInvite.accessToken, accessToken);

      const snapB1 = await controllerB.updateNetworkMode({
        expectedRevision: 0,
        networkMode: 'relay',
        inviteUri: exported.inviteUri,
        allowLoopbackHttp: true,
      });
      assert.equal(snapB1.config.networkMode, 'relay');
      assert.equal(snapB1.config.roomId, exported.roomId);

      // Test Relay connectivity probe
      const testRes = await controllerB.testRelayConnection();
      assert.equal(testRes.ok, true);
      assert.equal(testRes.onlinePeerCount, 1);

      // Discover Host A purely over Relay (zero LAN routes!)
      const discB = await controllerB.discoverHosts({ durationMs: 2_000 });
      assert.equal(discB.candidates.length, 1);
      const candA = discB.candidates[0];
      assert.equal(candA.target.hostId, hostAId);
      assert.equal(candA.routes.length, 0);
      assert.equal(candA.relayRoute?.active, true);
      assert.equal(candA.relayRoute?.roomId, exported.roomId);
      assert.equal(candA.supportsAntigravity, true);

      // 4. Out-of-band fingerprint verification gate MUST reject unverified relay first-pairing
      await assert.rejects(
        () =>
          controllerB.pairHost({
            peerId: candA.id,
            transport: 'relay',
            expectedFingerprint: candA.fingerprint,
            outOfBandVerified: false,
            hostKey: createdGrantA.code,
            mode: 'host-key',
          }),
        (err) => err?.code === 'OUT_OF_BAND_VERIFICATION_REQUIRED',
      );

      // 5. Pair Desktop B -> Desktop A purely over E2EE Relay with out-of-band confirmation
      const pairedA = await controllerB.pairHost({
        peerId: candA.id,
        transport: 'relay',
        expectedFingerprint: candA.fingerprint,
        outOfBandVerified: true,
        hostKey: createdGrantA.code,
        mode: 'host-key',
        alias: 'Remote Studio',
      });
      assert.equal(pairedA.authorizationStatus, 'authorized');
      assert.equal(pairedA.connectionStatus, 'connected');
      assert.equal(pairedA.routes.length, 0);
      assert.equal(pairedA.relayRoute?.active, true);
      assert.equal(
        isPeerConfigInvalid(pairedA),
        false,
        'Pure-relay peer must NOT be flagged config_invalid',
      );

      const rowPres = resolvePeerRowPresentation(pairedA, 'codex');
      assert.equal(rowPres.statusLabel, '已连接');

      // Disconnect & reconnect over Relay
      const disconnectedA = await controllerB.closePeerConnection(pairedA.id);
      assert.equal(disconnectedA.connectionStatus, 'disconnected');
      assert.equal(disconnectedA.lastErrorCode, 'USER_DISCONNECTED');

      const reconnectedA = await controllerB.verifyPeer(pairedA.id);
      assert.equal(reconnectedA.connectionStatus, 'connected');
      assert.equal(reconnectedA.reachabilityStatus, 'reachable');

      // 6. Hybrid mode automatic fallback when unreachable LAN route exists alongside active relayRoute
      const storedRecord = storeB.getPeer(pairedA.id);
      assert.ok(storedRecord);
      storedRecord.routes = [
        { kind: 'lan', endpoint: 'https://127.0.0.1:1', active: true }, // Dead direct endpoint
      ];
      storeB.upsertPeer(storedRecord);

      await controllerB.updateNetworkMode({
        expectedRevision: 1,
        networkMode: 'hybrid',
        allowLoopbackHttp: true,
      });
      const hybridVerified = await controllerB.verifyPeer(pairedA.id);
      assert.equal(
        hybridVerified.connectionStatus,
        'connected',
        'Hybrid mode must fall back cleanly to Relay when direct route is unreachable',
      );

      // 7. Switching to a DIFFERENT room clears old room discovery candidates immediately
      const { roomSecret: otherRoomSecret } = await controllerB.generateRelayRoomSecret();
      await controllerB.updateNetworkMode({
        expectedRevision: 2,
        networkMode: 'relay',
        relayUrl: gateway.canonicalOrigin,
        roomSecret: otherRoomSecret,
        accessToken,
        allowLoopbackHttp: true,
      });
      const snapAfterSwitch = await controllerB.getPeersSnapshot();
      assert.equal(
        snapAfterSwitch.discovery.candidates.length,
        0,
        'Old room discovery candidates must be cleared immediately on room switch',
      );

      // 8. P1-9: Two peers sharing the same hostId but different workspaceId remain strictly isolated
      const sharedHostId = randomUUID();
      const target1 = {
        agentId: 'codex',
        hostId: sharedHostId,
        workspaceId: 'ws-alpha',
        runtimeId: 'desktop-runtime',
      };
      const target2 = {
        agentId: 'codex',
        hostId: sharedHostId,
        workspaceId: 'ws-beta',
        runtimeId: 'desktop-runtime',
      };
      const id1 = machineRuntimeTargetKey(target1);
      const id2 = machineRuntimeTargetKey(target2);
      storeB.upsertPeer({
        id: id1,
        agentId: 'codex',
        name: 'Shared Host WS Alpha',
        target: target1,
        connectionMode: 'host-key',
        fingerprint: hostATls.fingerprint,
        trustedFingerprint: hostATls.fingerprint,
        certificateChanged: false,
        routes: [],
        relayRoute: {
          relayUrl: gateway.canonicalOrigin,
          roomId: exported.roomId,
          configRevision: 1,
          active: true,
        },
        discoveryStatus: 'saved',
        reachabilityStatus: 'unknown',
        connectionStatus: 'disconnected',
        authorizationStatus: 'authorized',
        capabilities: [],
        secrets: {},
      });
      storeB.upsertPeer({
        id: id2,
        agentId: 'codex',
        name: 'Shared Host WS Beta',
        target: target2,
        connectionMode: 'host-key',
        fingerprint: hostATls.fingerprint,
        trustedFingerprint: hostATls.fingerprint,
        certificateChanged: false,
        routes: [],
        relayRoute: {
          relayUrl: gateway.canonicalOrigin,
          roomId: exported.roomId,
          configRevision: 1,
          active: true,
        },
        discoveryStatus: 'saved',
        reachabilityStatus: 'unknown',
        connectionStatus: 'disconnected',
        authorizationStatus: 'authorized',
        capabilities: [],
        secrets: {},
      });
      const multiSnap = await controllerB.getPeersSnapshot();
      assert.ok(multiSnap.peers.some((p) => p.id === id1));
      assert.ok(multiSnap.peers.some((p) => p.id === id2));
    } finally {
      adminServerA.close();
      connectorA.close();
      privateConnectionsA.close();
    }
  } finally {
    await gateway.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
