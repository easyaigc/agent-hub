import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  EasyWorkEnvelopeCrypto,
  generateEasyWorkX25519Keypair,
  runAgentHubCli,
  UnifiedPeerRegistry,
} from '../packages/service-runtime/dist/index.js';
import { probeHttpsHostDescriptor } from '../apps/host-desktop/dist/main/discovery.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { PeerConnectionManager } from '../apps/host-desktop/dist/main/peer-client.js';

const requireFromServiceRuntime = createRequire(
  new URL('../packages/service-runtime/package.json', import.meta.url),
);
const { WebSocketServer } = requireFromServiceRuntime('ws');

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function makeTempPrivateDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

function makeSelfSignedCert(dir, cn = 'EasyWork Mock Host') {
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

function deriveDesktopKeys(desktopPrivateKeyB64, mobilePublicKeyB64, bindingId) {
  const priv = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(desktopPrivateKeyB64, 'base64url')]),
    format: 'der',
    type: 'pkcs8',
  });
  const pub = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(mobilePublicKeyB64, 'base64url')]),
    format: 'der',
    type: 'spki',
  });
  const shared = diffieHellman({ privateKey: priv, publicKey: pub });
  const salt = Buffer.from(`easyai-remote:${bindingId}`, 'utf8');
  return {
    mobileToDesktopKey: Buffer.from(
      hkdfSync('sha256', shared, salt, Buffer.from('v1:mobile-to-desktop'), 32),
    ),
    desktopToMobileKey: Buffer.from(
      hkdfSync('sha256', shared, salt, Buffer.from('v1:desktop-to-mobile'), 32),
    ),
    confirmation: Buffer.from(
      hkdfSync('sha256', shared, bindingId, 'easyai-remote:key-confirmation:v1', 16),
    ).toString('base64url'),
  };
}

function desktopAad(env) {
  return Buffer.from(
    JSON.stringify([
      1,
      env.bindingId,
      env.senderDeviceId,
      ...(env.senderSessionId ? [env.senderSessionId] : []),
      env.recipientDeviceId,
      env.sequence,
      env.sentAt,
    ]),
    'utf8',
  );
}

function desktopSeal(keys, binding, desktopSessionId, sequence, payload) {
  const nonce = randomBytes(12);
  const sentAt = new Date().toISOString();
  const base = {
    version: 1,
    bindingId: binding.bindingId,
    senderDeviceId: binding.desktopDeviceId,
    senderSessionId: desktopSessionId,
    recipientDeviceId: binding.mobileDeviceId,
    sequence,
    sentAt,
  };
  const cipher = createCipheriv('aes-256-gcm', keys.desktopToMobileKey, nonce);
  cipher.setAAD(desktopAad(base));
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    ...base,
    nonce: nonce.toString('base64url'),
    ciphertext: Buffer.concat([ciphertext, tag]).toString('base64url'),
  });
}

function desktopOpen(keys, rawText) {
  const env = JSON.parse(rawText);
  const nonce = Buffer.from(env.nonce, 'base64url');
  const combined = Buffer.from(env.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', keys.mobileToDesktopKey, nonce);
  decipher.setAAD(desktopAad(env));
  decipher.setAuthTag(combined.subarray(combined.length - 16));
  const plain = Buffer.concat([
    decipher.update(combined.subarray(0, combined.length - 16)),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString('utf8'));
}

async function startMockEasyWorkHost(dir, options = {}) {
  const certInfo = makeSelfSignedCert(dir, options.name ?? 'EasyWork Mock PC');
  const desktopKeys = generateEasyWorkX25519Keypair();
  const desktopDeviceId = options.desktopDeviceId ?? `device-${randomUUID()}`;
  const target = {
    account: { authority: 'local', subject: 'local' },
    desktopDeviceId,
    workspaceId: 'workspace-test-1',
    runtimeId: 'local',
  };
  const offerId = randomUUID();
  const pairingCode = '482913';
  const connectionMode = options.connectionMode ?? 'automatic';
  const bindings = new Map();
  const rpcCalls = [];
  let wsUpgrades = 0;
  let activeRunBusy = false;
  let pendingPermissionConfirmation = null;
  let approvalRespondOverride = null;

  const server = createHttpsServer({ cert: certInfo.cert, key: certInfo.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const addr = server.address();
      const endpoint = `https://127.0.0.1:${addr.port}`;

      if (req.method === 'GET' && url.pathname === '/host') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            version: 1,
            name: options.name ?? 'EasyWork Mock PC',
            computer: options.name ?? 'EasyWork Mock PC',
            publicKey: desktopKeys.publicKeyBase64Url,
            target,
            fingerprint: certInfo.fingerprint,
            endpoints: [endpoint],
            connectionMode,
            ...(connectionMode !== 'automatic'
              ? { offerId, expiresAt: '2099-01-01T00:00:00Z' }
              : {}),
          }),
        );
        return;
      }

      if (
        req.method === 'POST' &&
        (url.pathname === '/connections' || url.pathname === '/pairing/claim')
      ) {
        const parsed = JSON.parse(bodyStr || '{}');
        if (url.pathname === '/pairing/claim') {
          if (parsed.offerId !== offerId || parsed.code !== pairingCode) {
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'INVALID_CODE' }));
            return;
          }
        }
        const bindingId = `binding-${randomUUID()}`;
        const binding = {
          bindingId,
          account: target.account,
          desktopDeviceId,
          mobileDeviceId: parsed.mobileDeviceId,
          desktopPublicKey: desktopKeys.publicKeyBase64Url,
          mobilePublicKey: parsed.publicKey,
          target,
          status: 'active',
          createdAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString(),
        };
        bindings.set(bindingId, binding);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ binding }));
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wsUpgrades += 1;
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const bindingId = url.searchParams.get('bindingId');
    const binding = bindingId ? bindings.get(bindingId) : null;
    if (url.pathname !== '/channel' || !binding) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const keys = deriveDesktopKeys(
        desktopKeys.privateKeyBase64Url,
        binding.mobilePublicKey,
        binding.bindingId,
      );
      const desktopSessionId = `sess-${randomUUID()}`;
      let seq = 1;
      ws.on('message', (raw) => {
        const msg = desktopOpen(keys, raw.toString('utf8'));
        if (msg.kind === 'key-confirmation') {
          assert.equal(msg.value, keys.confirmation);
          ws.send(
            desktopSeal(keys, binding, desktopSessionId, seq++, {
              kind: 'key-confirmation',
              value: keys.confirmation,
            }),
          );
          return;
        }
        if (msg.kind === 'protocol' && msg.envelope?.kind === 'request') {
          const { requestId, method, params } = msg.envelope;
          rpcCalls.push({ method, params });
          let result = {};
          if (method === 'runtime/context') {
            result = {
              capabilities: [
                'runtime/context',
                'project/list',
                'thread/list',
                'model/list',
                'thread/history',
                'thread/read',
                'thread/create',
                'turn/start',
                'turn/steer',
                'turn/cancel',
                'approval/respond',
                'approvals',
                'queue/list',
                'command/status',
                ...(Array.isArray(options.extraCapabilities) ? options.extraCapabilities : []),
              ],
              state: { online: true, workspaceReady: true },
            };
          } else if (method === 'project/list') {
            result = {
              projects: [{ id: 'proj-1', name: 'Demo Repo', workspacePath: '/workspace/demo' }],
            };
          } else if (method === 'thread/list') {
            if (typeof options.threadListOverride === 'function') {
              result = options.threadListOverride(params);
            } else {
              result = {
                threads: [
                  {
                    id: 'thread-1',
                    title: 'Existing EasyWork Thread',
                    projectId: 'proj-1',
                    activeRun: activeRunBusy ? { id: 'turn-running-1', status: 'running' } : null,
                  },
                ],
              };
            }
          } else if (method === 'model/list') {
            result = {
              defaultModel: 'claude-sonnet-4-5',
              models: [
                { id: 'claude-sonnet-4-5', label: 'Claude Sonnet 4.5', providerId: 'anthropic' },
              ],
            };
          } else if (method === 'thread/history') {
            result = {
              snapshot: {
                activeRun: activeRunBusy ? { id: 'turn-running-1', status: 'running' } : null,
                ...(pendingPermissionConfirmation ? { pendingPermissionConfirmation } : {}),
                ...options.questionSnapshot,
                messages: [
                  {
                    id: 'msg-1',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'text', data: { text: 'Hello from EasyWork!' } }],
                  },
                ],
              },
            };
          } else if (method === 'thread/read') {
            result = {
              thread: { id: params.threadId, title: 'Existing EasyWork Thread' },
              activeRun: activeRunBusy ? { runId: 'turn-running-1', status: 'running' } : null,
              ...(pendingPermissionConfirmation ? { pendingPermissionConfirmation } : {}),
              ...options.questionSnapshot,
              messages: [],
            };
          } else if (method === 'serverRequest/resolve') {
            result = { accepted: true };
          } else if (method === 'approval/respond') {
            assert.equal(typeof params.threadId, 'string');
            assert.equal(typeof params.serverRequestId, 'string');
            assert.ok(params.serverRequestId.startsWith('approval.'));
            assert.ok(params.decision === 'approve' || params.decision === 'deny');
            assert.equal(typeof params.remember, 'boolean');
            if (typeof approvalRespondOverride === 'function') {
              result = approvalRespondOverride(params, requestId);
            } else {
              const scope = params.remember ? 'session' : 'once';
              const approved = params.decision === 'approve';
              result = approved
                ? {
                    accepted: true,
                    status: 'approved',
                    decisionReceipt: {
                      version: 1,
                      threadId: params.threadId,
                      runId: pendingPermissionConfirmation?.runId ?? 'turn-running-1',
                      toolCallId: pendingPermissionConfirmation?.toolCallId ?? 'tc-1',
                      operationId: pendingPermissionConfirmation?.operationId ?? 'op-1',
                      requestHash: pendingPermissionConfirmation?.requestHash ?? 'hash-1',
                      decision: 'approve',
                      approvalScope: scope,
                    },
                  }
                : {
                    denied: true,
                    status: 'denied',
                    decisionReceipt: {
                      version: 1,
                      threadId: params.threadId,
                      runId: pendingPermissionConfirmation?.runId ?? 'turn-running-1',
                      toolCallId: pendingPermissionConfirmation?.toolCallId ?? 'tc-1',
                      operationId: pendingPermissionConfirmation?.operationId ?? 'op-1',
                      requestHash: pendingPermissionConfirmation?.requestHash ?? 'hash-1',
                      decision: 'deny',
                    },
                  };
            }
          } else if (method === 'thread/create') {
            result = {
              thread: { id: 'thread-new-1', projectId: params.projectId ?? null, title: 'New' },
            };
          } else if (method === 'thread/archive') {
            result = {
              threadId: params.threadId,
              archived: Boolean(params.archived),
            };
          } else if (method === 'turn/start') {
            assert.ok(Array.isArray(params.parts) && params.parts.length > 0);
            assert.equal(params.parts[0].type, 'text');
            assert.equal(typeof params.parts[0].data?.text, 'string');
            result = {
              turnId: 'turn-started-1',
              status: params.mode === 'queue' ? 'queued' : 'running',
              acceptedMode: params.mode,
              acceptedPermissionMode: params.settings?.permissionMode,
            };
          } else if (method === 'turn/steer') {
            assert.ok(Array.isArray(params.parts) && params.parts.length > 0);
            assert.equal(params.parts[0].type, 'text');
            assert.equal(typeof params.parts[0].data?.text, 'string');
            result = { steered: true, turnId: params.turnId };
          } else if (method === 'turn/cancel') {
            result = { cancelled: true, turnId: params.turnId };
          } else if (method === 'queue/list') {
            result = { items: [{ id: 'q-1', text: 'queued prompt' }] };
          } else if (method === 'command/status') {
            result = { commandId: params.commandId, state: 'completed', ...options.commandReceipt };
          } else if (method === 'queue/status') {
            result = { messageId: params.messageId, state: 'dispatched' };
          }
          ws.send(
            desktopSeal(keys, binding, desktopSessionId, seq++, {
              kind: 'protocol',
              envelope: {
                protocolVersion: 2,
                kind: 'response',
                requestId,
                ok: true,
                result,
              },
            }),
          );
        }
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const endpoint = `https://127.0.0.1:${addr.port}`;

  return {
    endpoint,
    certInfo,
    target,
    desktopKeys,
    offerId,
    pairingCode,
    rpcCalls,
    getWsUpgrades: () => wsUpgrades,
    setBusy: (busy) => {
      activeRunBusy = busy;
    },
    setPendingApproval: (pending) => {
      pendingPermissionConfirmation = pending;
    },
    setApprovalRespondOverride: (fn) => {
      approvalRespondOverride = fn;
    },
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function runCliJson(args, configDir) {
  const lines = [];
  const exitCode = await runAgentHubCli(args, {
    configDir,
    stdout: (line) => lines.push(line),
  });
  const text = lines.join('\n');
  return { exitCode, text, json: JSON.parse(text) };
}

test('EasyWorkEnvelopeCrypto matches desktop X25519 + HKDF-SHA256 + AES-256-GCM AAD contract', () => {
  const desktop = generateEasyWorkX25519Keypair();
  const mobile = generateEasyWorkX25519Keypair();
  const binding = {
    bindingId: 'binding-crypto-test',
    account: { authority: 'local', subject: 'local' },
    desktopDeviceId: 'desktop-1',
    mobileDeviceId: 'cli-1',
    desktopPublicKey: desktop.publicKeyBase64Url,
    mobilePublicKey: mobile.publicKeyBase64Url,
    target: {
      account: { authority: 'local', subject: 'local' },
      desktopDeviceId: 'desktop-1',
      workspaceId: 'ws-1',
      runtimeId: 'local',
    },
    status: 'active',
    createdAt: '2026-12-15T00:00:00Z',
  };
  const clientCrypto = new EasyWorkEnvelopeCrypto(mobile.privateKeyBase64Url, binding);
  const desktopKeys = deriveDesktopKeys(
    desktop.privateKeyBase64Url,
    mobile.publicKeyBase64Url,
    binding.bindingId,
  );
  assert.equal(clientCrypto.confirmation, desktopKeys.confirmation);

  const clientFrame = clientCrypto.seal({ kind: 'ping', value: 42 }, 1);
  assert.deepEqual(desktopOpen(desktopKeys, clientFrame), { kind: 'ping', value: 42 });

  const serverFrame = desktopSeal(desktopKeys, binding, 'desktop-sess-1', 1, {
    kind: 'pong',
    ok: true,
  });
  const opened = clientCrypto.open(serverFrame);
  assert.deepEqual(opened.payload, { kind: 'pong', ok: true });
  assert.equal(opened.sequence, 1);
});

test('agent-hub easywork CLI full workflow: pair, probe, workspace, models, create, send, history, queue, stop, receipt & redaction', async () => {
  const dir = makeTempPrivateDir('ew-cli-test-');
  const configDir = join(dir, 'config');
  const host = await startMockEasyWorkHost(dir, { name: 'Studio-PC' });

  try {
    // 1. Pair via LAN automatic POST /connections
    const paired = await runCliJson(
      ['easywork', 'pair', '--endpoint', host.endpoint, '--alias', 'local-ew', '--allow-loopback'],
      configDir,
    );
    assert.equal(paired.exitCode, 0);
    assert.equal(paired.json.operation, 'easywork:pair');
    assert.equal(paired.json.alias, 'local-ew');
    assert.equal(paired.json.hostId, host.target.desktopDeviceId);
    assert.ok(paired.json.capabilities.includes('turn/start'));

    // Verify private key is saved in UnifiedPeerRegistry and NEVER leaked in CLI output
    const reg = new UnifiedPeerRegistry(configDir);
    const savedPeer = reg.resolvePeer('local-ew', { agentId: 'easywork' });
    const cred = reg.resolveEasyWorkCredential(savedPeer);
    assert.ok(cred?.privateKeyBase64Url);
    assert.ok(!paired.text.includes(cred.privateKeyBase64Url));

    // Also add a Codex peer with the SAME computer name ('Studio-PC') to verify agent disambiguation
    reg.upsertPeer(
      {
        id: JSON.stringify(['codex', 'codex-host-1', 'codex-host-1', 'desktop-runtime']),
        agentId: 'codex',
        name: 'Studio-PC',
        target: {
          agentId: 'codex',
          hostId: 'codex-host-1',
          workspaceId: 'codex-host-1',
          runtimeId: 'desktop-runtime',
        },
        connectionMode: 'host-key',
        fingerprint: host.certInfo.fingerprint,
        trustedFingerprint: host.certInfo.fingerprint,
        certificateChanged: false,
        routes: [{ kind: 'lan', endpoint: 'https://127.0.0.1:9999', active: true }],
        capabilities: ['workspace:read'],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
      },
      { deviceToken: 'dummy-codex-token-1234567890' },
    );

    // 2. peers lists both without leaking secrets
    const peersRes = await runCliJson(['peers'], configDir);
    assert.equal(peersRes.exitCode, 0);
    assert.equal(peersRes.json.count, 2);
    assert.ok(!peersRes.text.includes(cred.privateKeyBase64Url));

    // 3. probe disambiguates via --agent easywork when name collides
    const probeRes = await runCliJson(
      ['probe', '--peer', 'Studio-PC', '--agent', 'easywork'],
      configDir,
    );
    assert.equal(probeRes.exitCode, 0);
    assert.equal(probeRes.json.agentId, 'easywork');
    assert.equal(probeRes.json.authKind, 'easywork-binding-v1');

    // 4. workspace & models work using colliding computer name directly under `easywork` command
    const wsRes = await runCliJson(['easywork', 'workspace', '--peer', 'Studio-PC'], configDir);
    assert.equal(wsRes.exitCode, 0);
    assert.equal(wsRes.json.projectCount, 1);
    assert.equal(wsRes.json.threadCount, 1);

    const modelsRes = await runCliJson(['easywork', 'models', '--peer', 'local-ew'], configDir);
    assert.equal(modelsRes.exitCode, 0);
    assert.equal(modelsRes.json.defaultModel, 'claude-sonnet-4-5');

    // 5. create thread defaults to allow_all when omitted and preserves explicit --permission-mode
    const defaultCreateRes = await runCliJson(
      [
        'easywork',
        'create',
        '--peer',
        'local-ew',
        '--project-id',
        'proj-1',
        '--text',
        'Default allow_all summary',
      ],
      configDir,
    );
    assert.equal(defaultCreateRes.exitCode, 0);
    assert.equal(defaultCreateRes.json.turn.acceptedPermissionMode, 'allow_all');

    const createOpId = randomUUID();
    const createRes = await runCliJson(
      [
        'easywork',
        'create',
        '--peer',
        'local-ew',
        '--project-id',
        'proj-1',
        '--operation-id',
        createOpId,
        '--permission-mode',
        'confirm_every_operation',
        '--text',
        'Build release summary',
      ],
      configDir,
    );
    assert.equal(createRes.exitCode, 0);
    assert.equal(createRes.json.threadId, 'thread-new-1');
    assert.equal(createRes.json.turn.acceptedPermissionMode, 'confirm_every_operation');

    // Invalid permission mode is rejected before hitting the wire
    const badModeRes = await runCliJson(
      [
        'easywork',
        'create',
        '--peer',
        'local-ew',
        '--permission-mode',
        'read_only_invalid',
        '--text',
        'Should fail',
      ],
      configDir,
    );
    assert.equal(badModeRes.exitCode, 1);
    assert.equal(badModeRes.json.error, 'INVALID_PERMISSION_MODE');

    // 6. send --mode auto detects busy thread, switches to queue, and preserves explicit --permission-mode
    host.setBusy(true);
    const autoSendRes = await runCliJson(
      [
        'easywork',
        'send',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--mode',
        'auto',
        '--permission-mode',
        'confirm_high_risk',
        '--text',
        'Follow up while busy',
      ],
      configDir,
    );
    assert.equal(autoSendRes.exitCode, 0);
    assert.equal(autoSendRes.json.mode, 'queue');
    assert.equal(autoSendRes.json.result.acceptedMode, 'queue');
    assert.equal(autoSendRes.json.result.acceptedPermissionMode, 'confirm_high_risk');

    // 6b. remote approvals query, approve (once / session), deny, idempotency & conflict guard
    const emptyApprovals = await runCliJson(
      ['easywork', 'approvals', '--peer', 'local-ew', '--thread-id', 'thread-1'],
      configDir,
    );
    assert.equal(emptyApprovals.exitCode, 0);
    assert.equal(emptyApprovals.json.operation, 'easywork:approvals');
    assert.equal(emptyApprovals.json.pendingApprovalCount, 0);
    assert.equal(emptyApprovals.json.pendingApproval, null);
    assert.equal(emptyApprovals.json.activeTurn.id, 'turn-running-1');

    host.setPendingApproval({
      threadId: 'thread-1',
      runId: 'turn-running-1',
      toolCallId: 'tool-call-1',
      operationId: 'op-browser-1',
      permissionKey: 'browser.page_action',
      requestHash: 'a'.repeat(64),
      canonicalTarget: 'https://creator.douyin.com/creator-micro/content/upload',
      canonicalArgsHash: 'b'.repeat(64),
      title: '允许 EasyWork 执行 浏览器网页操作 吗？',
      target: {
        kind: 'browser',
        label: '上传视频',
        summary: 'latest-channels-video.mp4',
      },
      argsSummary: [{ label: '操作目标', value: 'latest-channels-video.mp4' }],
      mode: 'confirm_high_risk',
      effectiveRisk: 'high',
      defaultRisk: 'high',
      riskSource: 'host_policy',
      approvalScopePolicy: 'once_only',
    });

    const pendingApprovals = await runCliJson(
      ['easywork', 'approvals', '--peer', 'local-ew', '--thread-id', 'thread-1'],
      configDir,
    );
    assert.equal(pendingApprovals.exitCode, 0);
    assert.equal(pendingApprovals.json.pendingApprovalCount, 1);
    assert.equal(pendingApprovals.json.pendingApprovals.length, 1);
    const reqId = pendingApprovals.json.pendingApproval.requestId;
    assert.ok(reqId.startsWith('approval.'));
    assert.equal(pendingApprovals.json.pendingApproval.permissionKey, 'browser.page_action');
    assert.equal(pendingApprovals.json.pendingApproval.approvalScopePolicy, 'once_only');

    const decodedReq = JSON.parse(
      Buffer.from(reqId.slice('approval.'.length), 'base64url').toString('utf8'),
    );
    assert.deepEqual(decodedReq, {
      threadId: 'thread-1',
      runId: 'turn-running-1',
      toolCallId: 'tool-call-1',
      operationId: 'op-browser-1',
      requestHash: 'a'.repeat(64),
    });

    const approveOpId = randomUUID();
    const approveOnce = await runCliJson(
      [
        'easywork',
        'approve',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--request-id',
        reqId,
        '--operation-id',
        approveOpId,
      ],
      configDir,
    );
    assert.equal(approveOnce.exitCode, 0);
    assert.equal(approveOnce.json.operation, 'easywork:approve');
    assert.equal(approveOnce.json.decision, 'approve');
    assert.equal(approveOnce.json.remember, false);
    assert.equal(approveOnce.json.reusedExisting, false);
    assert.equal(approveOnce.json.result.accepted, true);
    assert.equal(approveOnce.json.result.decisionReceipt.approvalScope, 'once');

    // Reusing the same operationId queries command/status without replaying approval/respond
    const approvalCallsBeforeRepeat = host.rpcCalls.filter(
      (c) => c.method === 'approval/respond',
    ).length;
    const approveRepeat = await runCliJson(
      [
        'easywork',
        'approve',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--request-id',
        reqId,
        '--operation-id',
        approveOpId,
      ],
      configDir,
    );
    assert.equal(approveRepeat.exitCode, 0);
    assert.equal(approveRepeat.json.reusedExisting, true);
    assert.equal(approveRepeat.json.result.state, 'completed');
    assert.equal(
      host.rpcCalls.filter((c) => c.method === 'approval/respond').length,
      approvalCallsBeforeRepeat,
    );

    // Reusing the same operationId with a conflicting decision is rejected locally
    const approveConflict = await runCliJson(
      [
        'easywork',
        'deny',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--request-id',
        reqId,
        '--operation-id',
        approveOpId,
      ],
      configDir,
    );
    assert.equal(approveConflict.exitCode, 1);
    assert.equal(approveConflict.json.error, 'OPERATION_ID_CONFLICT');

    // Session approval (--decision allow_for_session) sets remember=true
    const approveSession = await runCliJson(
      [
        'easywork',
        'approve',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--request-id',
        reqId,
        '--decision',
        'allow_for_session',
      ],
      configDir,
    );
    assert.equal(approveSession.exitCode, 0);
    assert.equal(approveSession.json.decision, 'approve');
    assert.equal(approveSession.json.remember, true);
    assert.equal(approveSession.json.result.decisionReceipt.approvalScope, 'session');

    // Deny subcommand rejects --remember and sends decision=deny, remember=false
    const denyBadRemember = await runCliJson(
      [
        'easywork',
        'deny',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--request-id',
        reqId,
        '--remember',
      ],
      configDir,
    );
    assert.equal(denyBadRemember.exitCode, 1);
    assert.equal(denyBadRemember.json.error, 'INVALID_DECISION');

    const denyRes = await runCliJson(
      ['easywork', 'deny', '--peer', 'local-ew', '--thread-id', 'thread-1', '--request-id', reqId],
      configDir,
    );
    assert.equal(denyRes.exitCode, 0);
    assert.equal(denyRes.json.operation, 'easywork:deny');
    assert.equal(denyRes.json.decision, 'deny');
    assert.equal(denyRes.json.remember, false);
    assert.equal(denyRes.json.result.denied, true);
    assert.equal(denyRes.json.result.status, 'denied');

    // Stale approval receipt from host is returned cleanly without throwing
    host.setApprovalRespondOverride(() => ({
      accepted: false,
      status: 'stale',
      errorCode: 'approval_stale',
    }));
    const staleRes = await runCliJson(
      [
        'easywork',
        'approve',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--request-id',
        reqId,
      ],
      configDir,
    );
    assert.equal(staleRes.exitCode, 0);
    assert.equal(staleRes.json.result.status, 'stale');
    assert.equal(staleRes.json.result.errorCode, 'approval_stale');
    host.setApprovalRespondOverride(null);
    host.setPendingApproval(null);

    // 7. steer rejects --permission-mode override and succeeds without override
    const badSteer = await runCliJson(
      [
        'easywork',
        'send',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--mode',
        'steer',
        '--expected-turn-id',
        'turn-running-1',
        '--permission-mode',
        'allow_all',
        '--text',
        'Invalid steer',
      ],
      configDir,
    );
    assert.equal(badSteer.exitCode, 1);
    assert.equal(badSteer.json.error, 'STEER_OVERRIDE_FORBIDDEN');

    const steerRes = await runCliJson(
      [
        'easywork',
        'send',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--mode',
        'steer',
        '--expected-turn-id',
        'turn-running-1',
        '--text',
        'Focus on tests first',
      ],
      configDir,
    );
    assert.equal(steerRes.exitCode, 0);
    assert.equal(steerRes.json.result.steered, true);

    // 8. history, queue, stop, receipt
    const histRes = await runCliJson(
      ['easywork', 'history', '--peer', 'local-ew', '--thread-id', 'thread-1'],
      configDir,
    );
    assert.equal(histRes.exitCode, 0);
    assert.equal(histRes.json.messages[0].text, 'Hello from EasyWork!');

    const queueRes = await runCliJson(
      ['easywork', 'queue', '--peer', 'local-ew', '--thread-id', 'thread-1'],
      configDir,
    );
    assert.equal(queueRes.exitCode, 0);
    assert.equal(queueRes.json.result.items.length, 1);

    const stopRes = await runCliJson(
      [
        'easywork',
        'stop',
        '--peer',
        'local-ew',
        '--thread-id',
        'thread-1',
        '--turn-id',
        'turn-running-1',
      ],
      configDir,
    );
    assert.equal(stopRes.exitCode, 0);
    assert.equal(stopRes.json.result.cancelled, true);

    const receiptRes = await runCliJson(
      [
        'easywork',
        'receipt',
        '--peer',
        'local-ew',
        '--operation-id',
        createOpId,
        '--thread-id',
        'thread-new-1',
      ],
      configDir,
    );
    assert.equal(receiptRes.exitCode, 0);
    assert.equal(receiptRes.json.command.state, 'completed');
    assert.equal(receiptRes.json.queue.state, 'dispatched');

    // 9. TLS fingerprint mismatch aborts BEFORE WebSocket Upgrade
    const upgradesBefore = host.getWsUpgrades();
    const tamperedReg = new UnifiedPeerRegistry(configDir);
    const peerObj = tamperedReg.resolvePeer('local-ew', { agentId: 'easywork' });
    tamperedReg.upsertPeer({
      ...peerObj,
      fingerprint: '0'.repeat(64),
      trustedFingerprint: '0'.repeat(64),
      certificatePath: undefined,
    });
    const mismatchRes = await runCliJson(['probe', '--peer', 'local-ew'], configDir);
    assert.equal(mismatchRes.exitCode, 1);
    assert.equal(mismatchRes.json.error, 'TLS_CERT_CHANGED');
    assert.equal(host.getWsUpgrades(), upgradesBefore);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent-hub easywork pair supports easywork-host://pair URI + 6-digit code and Host Manager shared pairing', async () => {
  const dir = makeTempPrivateDir('ew-uri-test-');
  const configDir = join(dir, 'config');
  const host = await startMockEasyWorkHost(dir, {
    name: 'Code-Mode-PC',
    connectionMode: 'code',
  });

  try {
    const descriptorPayload = Buffer.from(
      JSON.stringify({
        endpoints: [host.endpoint],
        fingerprint: host.certInfo.fingerprint,
        publicKey: host.desktopKeys.publicKeyBase64Url,
        target: host.target,
        offerId: host.offerId,
        pairingCode: host.pairingCode,
        expiresAt: '2099-01-01T00:00:00Z',
        connectionMode: 'code',
      }),
      'utf8',
    ).toString('base64url');
    const pairingUri = `easywork-host://pair?descriptor=${descriptorPayload}`;

    const paired = await runCliJson(
      ['easywork', 'pair', '--pairing-uri', pairingUri, '--alias', 'code-ew', '--allow-loopback'],
      configDir,
    );
    assert.equal(paired.exitCode, 0);
    assert.equal(paired.json.hostId, host.target.desktopDeviceId);

    // Also verify Host Manager PeerConnectionManager shares EasyWork binding with UnifiedPeerRegistry
    const autoDir = makeTempPrivateDir('ew-hm-shared-');
    const autoHost = await startMockEasyWorkHost(autoDir, { name: 'HM-Shared-EW' });
    try {
      const store = new DesktopManagerStore(join(autoDir, 'manager-store'), {
        isAvailable: () => true,
        encrypt: (p) => Buffer.from(p, 'utf8').toString('base64'),
        decrypt: (c) => Buffer.from(c, 'base64').toString('utf8'),
      });
      const sharedRegistry = new UnifiedPeerRegistry(join(autoDir, 'unified-config'));
      const manager = new PeerConnectionManager(store, {
        allowLoopback: true,
        unifiedRegistry: sharedRegistry,
      });
      const peerId = JSON.stringify([
        'easywork',
        autoHost.target.desktopDeviceId,
        autoHost.target.workspaceId,
        autoHost.target.runtimeId,
      ]);
      const dto = await manager.pairHost({
        peerId,
        endpoint: autoHost.endpoint,
        expectedFingerprint: autoHost.certInfo.fingerprint,
        mode: 'automatic',
      });
      assert.equal(dto.agentId, 'easywork');
      assert.ok(dto.capabilities.includes('turn/start'));

      const codeTarget = await probeHttpsHostDescriptor(host.endpoint, { allowLoopback: true });
      assert.equal(codeTarget.easyWorkPairing, 'code');
      const request = {
        peerId: JSON.stringify([
          'easywork',
          host.target.desktopDeviceId,
          host.target.workspaceId,
          host.target.runtimeId,
        ]),
        endpoint: host.endpoint,
        expectedFingerprint: host.certInfo.fingerprint,
        mode: 'automatic',
      };
      const before = host.getWsUpgrades();
      await assert.rejects(manager.pairHost(request), /六位直连配对码/);
      await assert.rejects(
        manager.pairHost({ ...request, peerId, easyWorkCode: host.pairingCode }),
        { code: 'TARGET_MISMATCH' },
      );
      assert.equal(host.getWsUpgrades(), before);
      const codePaired = await manager.pairHost({ ...request, easyWorkCode: host.pairingCode });
      assert.equal(codePaired.id, request.peerId);
      assert.equal(codePaired.connectionStatus, 'connected');
      assert.equal(host.getWsUpgrades(), before + 1);

      // Immediately usable by agent-hub CLI via the SAME UnifiedPeerRegistry!
      const cliWs = await runCliJson(
        ['easywork', 'workspace', '--peer', autoHost.target.desktopDeviceId],
        sharedRegistry.configDir,
      );
      assert.equal(cliWs.exitCode, 0);
      assert.equal(cliWs.json.projectCount, 1);

      // Host Manager verifyPeer probes via live encrypted WSS /channel
      const verified = await manager.verifyPeer(peerId);
      assert.equal(verified.connectionStatus, 'connected');
      assert.ok(verified.capabilities.includes('model/list'));

      // EasyWork archive & unarchive with idempotency ledger and conflict guard
      const archiveOpId = randomUUID();
      const archived = await runCliJson(
        [
          'easywork',
          'archive',
          '--peer',
          autoHost.target.desktopDeviceId,
          '--thread-id',
          'thread-1',
          '--operation-id',
          archiveOpId,
        ],
        sharedRegistry.configDir,
      );
      assert.equal(archived.exitCode, 0);
      assert.equal(archived.json.operation, 'easywork:archive');
      assert.equal(archived.json.action, 'archive');
      assert.equal(archived.json.reusedExisting, false);
      assert.equal(archived.json.result.archived, true);
      assert.equal(autoHost.rpcCalls.filter((c) => c.method === 'thread/archive').length, 1);

      const archivedRepeat = await runCliJson(
        [
          'easywork',
          'archive',
          '--peer',
          autoHost.target.desktopDeviceId,
          '--thread-id',
          'thread-1',
          '--operation-id',
          archiveOpId,
        ],
        sharedRegistry.configDir,
      );
      assert.equal(archivedRepeat.exitCode, 0);
      assert.equal(archivedRepeat.json.reusedExisting, true);
      assert.equal(archivedRepeat.json.result.state, 'completed');
      assert.equal(autoHost.rpcCalls.filter((c) => c.method === 'thread/archive').length, 1);

      const archiveConflict = await runCliJson(
        [
          'easywork',
          'unarchive',
          '--peer',
          autoHost.target.desktopDeviceId,
          '--thread-id',
          'thread-1',
          '--operation-id',
          archiveOpId,
        ],
        sharedRegistry.configDir,
      );
      assert.equal(archiveConflict.exitCode, 1);
      assert.equal(archiveConflict.json.error, 'OPERATION_ID_CONFLICT');
      assert.equal(autoHost.rpcCalls.filter((c) => c.method === 'thread/archive').length, 1);

      const unarchived = await runCliJson(
        [
          'easywork',
          'unarchive',
          '--peer',
          autoHost.target.desktopDeviceId,
          '--thread-id',
          'thread-1',
        ],
        sharedRegistry.configDir,
      );
      assert.equal(unarchived.exitCode, 0);
      assert.equal(unarchived.json.operation, 'easywork:unarchive');
      assert.equal(unarchived.json.action, 'unarchive');
      assert.equal(unarchived.json.result.archived, false);
      assert.equal(autoHost.rpcCalls.filter((c) => c.method === 'thread/archive').length, 2);
    } finally {
      await autoHost.close();
      rmSync(autoDir, { recursive: true, force: true });
    }
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent-hub easywork workspace defaults to non-archived and supports --archived, --within, --state, --query, and --threads-only', async () => {
  const dir = makeTempPrivateDir('ew-filter-test-');
  const configDir = join(dir, 'config');
  const now = Date.now();
  const isoAgo = (hours) => new Date(now - hours * 3_600_000).toISOString();
  const allThreads = [
    {
      id: 'ew-active-recent',
      title: 'EasyWork Running Sync',
      projectId: 'proj-1',
      activeRun: { id: 'run-1', status: 'running' },
      updatedAt: isoAgo(4),
      createdAt: isoAgo(12),
      archived: false,
    },
    {
      id: 'ew-archived-recent',
      title: 'EasyWork Closed Task',
      projectId: 'proj-1',
      activeRun: null,
      updatedAt: isoAgo(2),
      createdAt: isoAgo(6),
      archived: true,
    },
    {
      id: 'ew-old-idle',
      title: 'EasyWork Old Thread',
      projectId: null,
      activeRun: null,
      updatedAt: isoAgo(24 * 10),
      createdAt: isoAgo(24 * 12),
      archived: false,
    },
  ];
  const host = await startMockEasyWorkHost(dir, {
    name: 'EasyWork Filter Host',
    extraCapabilities: ['threads:manage'],
    threadListOverride: (params) => {
      const status = params?.status ?? 'all';
      const subset =
        status === 'active'
          ? allThreads.filter((t) => !t.archived)
          : status === 'archived'
            ? allThreads.filter((t) => t.archived)
            : allThreads;
      return { threads: subset, nextCursor: null };
    },
  });

  try {
    const pairRes = await runCliJson(
      ['easywork', 'pair', '--endpoint', host.endpoint, '--alias', 'ew-filter', '--allow-loopback'],
      configDir,
    );
    assert.equal(pairRes.exitCode, 0);

    // Default excludes archived threads and passes status: "active"
    const defRes = await runCliJson(['easywork', 'workspace', '--peer', 'ew-filter'], configDir);
    assert.equal(defRes.exitCode, 0);
    assert.deepEqual(
      defRes.json.threads.map((t) => t.id),
      ['ew-active-recent', 'ew-old-idle'],
    );
    assert.equal(defRes.json.threads[0].projectName, 'Demo Repo');
    assert.equal(defRes.json.appliedFilters.archived, 'active');
    assert.equal(
      host.rpcCalls.filter((c) => c.method === 'thread/list').at(-1).params.status,
      'active',
    );

    // --within 3d + --state active + --threads-only
    const recentActive = await runCliJson(
      [
        'easywork',
        'workspace',
        '--peer',
        'ew-filter',
        '--within',
        '3d',
        '--state',
        'active',
        '--threads-only',
      ],
      configDir,
    );
    assert.equal(recentActive.exitCode, 0);
    assert.deepEqual(
      recentActive.json.threads.map((t) => t.id),
      ['ew-active-recent'],
    );
    assert.equal(recentActive.json.projects, undefined);
    assert.equal(recentActive.json.summary.runningCount, 1);

    // --archived archived passes status: "archived"
    const archRes = await runCliJson(
      ['easywork', 'workspace', '--peer', 'ew-filter', '--archived', 'archived'],
      configDir,
    );
    assert.equal(archRes.exitCode, 0);
    assert.deepEqual(
      archRes.json.threads.map((t) => t.id),
      ['ew-archived-recent'],
    );
    assert.equal(
      host.rpcCalls.filter((c) => c.method === 'thread/list').at(-1).params.status,
      'archived',
    );

    // --pinned pinned when EasyWork thread/list omits pinned metadata reports pinnedSupportedBySource: false honestly
    const pinnedUnsupported = await runCliJson(
      ['easywork', 'workspace', '--peer', 'ew-filter', '--pinned', 'pinned'],
      configDir,
    );
    assert.equal(pinnedUnsupported.exitCode, 0);
    assert.equal(pinnedUnsupported.json.threads.length, 0);
    assert.equal(pinnedUnsupported.json.pinnedSupportedBySource, false);
    assert.match(pinnedUnsupported.json.note, /pinned metadata/);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EasyWork status and history distinguish open sync/async questions and submit selected and custom answers once', async (t) => {
  const dir = makeTempPrivateDir('ew-questions-');
  const config = join(dir, 'config');
  const threadId = 'thread-1',
    runId = 'turn-1';
  const current = {
    threadId,
    runId,
    toolCallId: 'current',
    sessionId: 'session-1',
    questions: [
      {
        header: '颜色',
        question: '选一个颜色',
        custom: false,
        options: [{ label: '蓝色', description: '深蓝' }],
      },
      { header: '备注', question: '说明原因', custom: true },
    ],
  };
  const asyncQuestion = {
    ...current,
    toolCallId: 'async-call',
    async: true,
    status: 'pending',
    questions: [current.questions[1]],
  };
  const questionSnapshot = {
    pendingQuestion: current,
    questionStates: [asyncQuestion, { ...asyncQuestion, toolCallId: 'old', status: 'answered' }],
  };
  const host = await startMockEasyWorkHost(dir, {
    questionSnapshot,
    extraCapabilities: ['serverRequest/resolve'],
    commandReceipt: {
      method: 'serverRequest/resolve',
      response: { ok: true, result: { accepted: true } },
    },
  });
  t.after(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const paired = await runCliJson(
    ['easywork', 'pair', '--endpoint', host.endpoint, '--alias', 'ew', '--allow-loopback'],
    config,
  );
  assert.equal(paired.exitCode, 0);
  const run = (command, ...args) =>
    runCliJson(['easywork', command, '--peer', 'ew', '--thread-id', threadId, ...args], config);
  host.setPendingApproval({ threadId, runId, serverRequestId: 'approval.test', title: '请审批' });
  for (const command of ['status', 'approvals', 'history']) {
    const result = await run(command);
    assert.equal(result.exitCode, 0, result.text);
    assert.equal(Object.keys(result.json)[0], 'attention');
    assert.match(result.json.attention, /待审批 1.*待回答 2/);
    assert.equal(result.json.pendingQuestion.questionCount, 2);
    assert.deepEqual(
      result.json.pendingQuestions.map((q) => q.requestId),
      ['current', 'async-call'],
    );
    assert.equal(result.json.pendingQuestions[1].async, true);
    assert.equal(result.json.pendingQuestions[0].questions[0].id, '颜色');
    assert.equal(result.json.pendingQuestions[0].questions[0].options[0].label, '蓝色');
  }
  const id = ['--request-id', 'current', '--turn-id', runId];
  const posts = () => host.rpcCalls.filter((x) => x.method === 'serverRequest/resolve');
  assert.equal((await run('answer', ...id, '--text', '蓝色')).exitCode, 1);
  assert.equal(
    (await run('answer', ...id, '--answers-json', '{"颜色":["红色"],"备注":["abc"]}')).exitCode,
    1,
  );
  assert.equal(posts().length, 0);
  const operationId = randomUUID();
  const input = [
    ...id,
    '--operation-id',
    operationId,
    '--answers-json',
    '{"颜色":["蓝色"],"备注":["与图标一致"]}',
  ];
  const ok = await run('answer', ...input);
  assert.equal(ok.exitCode, 0, ok.text);
  assert.equal(ok.json.ok, true);
  assert.ok(!ok.text.includes('与图标一致'));
  assert.deepEqual(posts()[0].params, {
    threadId,
    runId,
    sessionId: current.sessionId,
    kind: 'question',
    action: 'answer',
    serverRequestId: 'current',
    answer: {
      questions: [
        { header: '颜色', selectedOptions: ['蓝色'] },
        { header: '备注', customAnswer: '与图标一致' },
      ],
    },
  });
  questionSnapshot.pendingQuestion = asyncQuestion;
  host.setPendingApproval(null);
  const one = await run('status');
  assert.equal(one.json.pendingQuestionCount, 1);
  assert.equal(one.json.pendingApprovalCount, 0);
  const older = await run('history', '--before', 'older');
  assert.equal(older.json.pendingQuestionCount, 1);
  assert.equal(host.rpcCalls.at(-1).method, 'thread/read');
  assert.equal((await run('answer', ...input)).json.reusedExisting, true);
  assert.equal(posts().length, 1);
  assert.equal(
    (await run('answer', '--turn-id', runId, '--request-id', 'async-call', '--text', '确认')).json
      .ok,
    true,
  );
  assert.equal(posts().length, 2);
  questionSnapshot.questionStates = [];
  assert.equal((await run('status')).json.requiresAction, false);
  assert.equal((await run('answer', ...id, '--text', '过期')).json.error, 'REQUEST_NOT_PENDING');
  assert.equal(posts().length, 2);
});
