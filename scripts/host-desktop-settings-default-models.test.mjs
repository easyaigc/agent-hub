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
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { ScheduledTaskEngine } from '../apps/host-agent/dist/scheduled-tasks.js';
import { DesktopCreationBroker } from '../packages/codex-adapter/dist/desktop-creation.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { HostDesktopServiceController } from '../apps/host-desktop/dist/main/service-controller.js';
import {
  applyAgentModelSelection,
  backfillScheduledTaskModelState,
  buildEffortSelectOptions,
  buildModelSelectOptions,
  buildSettingsUpdateInput,
  createDraftFromSettings,
  createScheduledTaskModelState,
  handleScheduledTaskAgentChange,
  handleScheduledTaskEffortInput,
  handleScheduledTaskModelInput,
  handleScheduledTaskSessionModeChange,
  isSettingsDraftDirty,
  resolveScheduledTaskPrefill,
  validateScheduledTaskModel,
  validateSettingsDraft,
} from '../apps/host-desktop/dist/shared/settings-helpers.js';
import {
  buildWindowsPrivateIcaclsArgs,
  defaultUserSettings,
  generateEasyWorkX25519Keypair,
  HostLocalAdminClient,
  parseWhoamiUserSidCsv,
  resolveEffectiveModelAndEffort,
  runAgentHubCli,
  UnifiedPeerRegistry,
  USER_SETTINGS_FILENAME,
  UserSettingsStore,
} from '../packages/service-runtime/dist/index.js';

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

function makeSelfSignedCert(dir, cn = 'Settings Test Host') {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const opensslBin =
    process.platform === 'win32'
      ? existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
        ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
        : 'openssl'
      : '/usr/bin/openssl';
  execFileSync(
    opensslBin,
    [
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
    ],
    { stdio: 'pipe' },
  );
  const cert = readFileSync(certPath, 'utf8');
  const key = readFileSync(keyPath, 'utf8');
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  return { cert, key, fingerprint };
}

function deriveEasyWorkDesktopKeys(desktopPrivateKeyB64, mobilePublicKeyB64, bindingId) {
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
      hkdfSync(
        'sha256',
        shared,
        Buffer.from(bindingId, 'utf8'),
        Buffer.from('easyai-remote:key-confirmation:v1'),
        16,
      ),
    ).toString('base64url'),
  };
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

async function runCliJson(configDir, args) {
  const lines = [];
  const exitCode = await runAgentHubCli(['--config-dir', configDir, ...args], {
    stdout: (line) => lines.push(line),
  });
  const raw = lines.join('\n').trim();
  const json = raw ? JSON.parse(raw) : null;
  return { exitCode, json, raw };
}

test('UserSettingsStore: atomic 0600 read/write, zero hardcoded defaults, unknown extension preservation, and private permission guards', () => {
  const dir = makeTempPrivateDir('user-settings-store-');
  try {
    const store = new UserSettingsStore({ configDir: dir });
    assert.equal(store.settingsPath, join(dir, USER_SETTINGS_FILENAME));

    // Missing file defaults to all nulls (no hardcoded model IDs)
    const initial = store.read();
    assert.deepEqual(initial.defaultModels, defaultUserSettings().defaultModels);
    assert.equal(initial.defaultModels.antigravity.model, null);
    assert.equal(initial.defaultModels.codex.model, null);
    assert.equal(initial.defaultModels.easywork.model, null);

    // Seed file with unknown top-level & nested extension fields
    const seeded = {
      schemaVersion: 1,
      updatedAt: '2026-12-01T00:00:00.000Z',
      futureTheme: 'system',
      experimentalFlags: { compactSidebar: true },
      defaultModels: {
        codex: {
          model: 'test-codex-old',
          effort: 'medium',
          futureSpeedHint: 'fast',
        },
        futureAgent: {
          model: 'future-model-1',
          effort: 'high',
        },
      },
    };
    writeFileSync(store.settingsPath, JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 });

    const saved = store.update({
      defaultModels: {
        codex: { model: 'test-codex-v2', effort: 'high' },
        antigravity: { model: 'test-agy-group', effort: 'max' },
      },
    });
    assert.equal(saved.defaultModels.codex.model, 'test-codex-v2');
    assert.equal(saved.defaultModels.codex.effort, 'high');
    assert.equal(saved.defaultModels.antigravity.model, 'test-agy-group');
    assert.equal(saved.defaultModels.antigravity.effort, 'max');
    assert.equal(saved.defaultModels.easywork.model, null);

    // Verify file mode is strictly 0600 on POSIX
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(store.settingsPath).mode & 0o777, 0o600);
    }

    // Verify unknown top-level & nested extension fields survived update intact
    const rawOnDisk = JSON.parse(readFileSync(store.settingsPath, 'utf8'));
    assert.equal(rawOnDisk.futureTheme, 'system');
    assert.deepEqual(rawOnDisk.experimentalFlags, { compactSidebar: true });
    assert.deepEqual(rawOnDisk.defaultModels.futureAgent, {
      model: 'future-model-1',
      effort: 'high',
    });
    assert.equal(rawOnDisk.defaultModels.codex.futureSpeedHint, 'fast');

    // Control characters rejected
    assert.throws(
      () => store.update({ defaultModels: { codex: { model: 'bad\nmodel' } } }),
      (err) => err && err.code === 'INVALID_USER_SETTINGS',
    );

    // World-readable file rejected on POSIX
    if (process.platform !== 'win32') {
      chmodSync(store.settingsPath, 0o644);
      assert.throws(
        () => store.read(),
        (err) => err && err.code === 'UNSAFE_PRIVATE_PERMISSIONS',
      );
      chmodSync(store.settingsPath, 0o600);
    }

    // Symlink target rejected (including dangling symlink and symlinked configDir!)
    const symlinkDir = makeTempPrivateDir('user-settings-symlink-');
    try {
      const linkPath = join(symlinkDir, USER_SETTINGS_FILENAME);
      symlinkSync(store.settingsPath, linkPath);
      const linkStore = new UserSettingsStore({ configDir: symlinkDir });
      assert.throws(
        () => linkStore.read(),
        (err) => err && err.code === 'UNSAFE_PRIVATE_PATH',
      );
    } finally {
      rmSync(symlinkDir, { recursive: true, force: true });
    }

    // Dangling symlink at settingsPath must be rejected on both read() and update()!
    const danglingDir = makeTempPrivateDir('user-settings-dangling-');
    try {
      const danglingPath = join(danglingDir, USER_SETTINGS_FILENAME);
      symlinkSync(join(danglingDir, 'non-existent-target.json'), danglingPath);
      const danglingStore = new UserSettingsStore({ configDir: danglingDir });
      assert.throws(
        () => danglingStore.read(),
        (err) => err && err.code === 'UNSAFE_PRIVATE_PATH',
      );
      assert.throws(
        () => danglingStore.update({ defaultModels: { codex: { model: 'm1' } } }),
        (err) => err && err.code === 'UNSAFE_PRIVATE_PATH',
      );
    } finally {
      rmSync(danglingDir, { recursive: true, force: true });
    }

    // Symlinked configDir rejected on both read() and update()
    const parentOfDirLink = makeTempPrivateDir('user-settings-dirlink-');
    try {
      const dirLink = join(parentOfDirLink, 'cfg-link');
      symlinkSync(dir, dirLink);
      const dirLinkStore = new UserSettingsStore({ configDir: dirLink });
      assert.throws(
        () => dirLinkStore.read(),
        (err) => err && err.code === 'UNSAFE_PRIVATE_PATH',
      );
      assert.throws(
        () => dirLinkStore.update({ defaultModels: { codex: { model: 'm1' } } }),
        (err) => err && err.code === 'UNSAFE_PRIVATE_PATH',
      );
    } finally {
      rmSync(parentOfDirLink, { recursive: true, force: true });
    }

    // Windows ACL assertion hook rejects broad access
    const winGuardedStore = new UserSettingsStore({
      configDir: dir,
      assertWindowsPrivatePath: (p) => {
        throw Object.assign(new Error(`UNSAFE_PRIVATE_PERMISSIONS: ${p}`), {
          code: 'UNSAFE_PRIVATE_PERMISSIONS',
        });
      },
    });
    assert.throws(
      () => winGuardedStore.read(),
      (err) => err && err.code === 'UNSAFE_PRIVATE_PERMISSIONS',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveEffectiveModelAndEffort enforces strict precedence (explicit > settings > terminal default)', () => {
  const cfg = { model: 'model-alpha', effort: 'high' };

  // Neither explicit -> inherits both from settings
  assert.deepEqual(resolveEffectiveModelAndEffort(cfg, {}), {
    model: 'model-alpha',
    effort: 'high',
  });

  // Explicit model DIFFERENT from settings -> explicit model wins, unrelated default effort NOT injected
  assert.deepEqual(resolveEffectiveModelAndEffort(cfg, { model: 'model-beta' }), {
    model: 'model-beta',
  });

  // Explicit model MATCHES settings default -> merges settings default effort
  assert.deepEqual(resolveEffectiveModelAndEffort(cfg, { model: 'model-alpha' }), {
    model: 'model-alpha',
    effort: 'high',
  });

  // Explicit model + explicit effort -> both explicit win
  assert.deepEqual(resolveEffectiveModelAndEffort(cfg, { model: 'model-alpha', effort: 'low' }), {
    model: 'model-alpha',
    effort: 'low',
  });

  // Explicit effort only (no --model) -> default model + explicit effort
  assert.deepEqual(resolveEffectiveModelAndEffort(cfg, { effort: 'low' }), {
    model: 'model-alpha',
    effort: 'low',
  });

  // Settings effort-only without model: allowed for Codex, suppressed for Antigravity
  const effortOnly = { model: null, effort: 'high' };
  assert.deepEqual(resolveEffectiveModelAndEffort(effortOnly, {}), { effort: 'high' });
  assert.deepEqual(
    resolveEffectiveModelAndEffort(effortOnly, {}, { requireModelForEffort: true }),
    {},
  );

  // Empty settings -> follows terminal native default (omits both)
  assert.deepEqual(resolveEffectiveModelAndEffort({ model: null, effort: null }, {}), {});
});

test('CLI codex models, codex --model passthrough, create default model injection, and existing-session send/steer/queue-execute protection', async () => {
  const certDir = makeTempPrivateDir('settings-cli-cert-');
  const configDir = makeTempPrivateDir('settings-cli-cfg-');
  const cert = makeSelfSignedCert(certDir, 'Codex-Agy-Mock');
  const hostId = 'host-settings-test-1';
  const deviceToken = `ahd_${randomBytes(16).toString('hex')}`;
  const agyConvId = randomUUID();
  const captured = {
    codexModelsHits: 0,
    codexCreates: [],
    codexReplies: [],
    agyPosts: [],
  };

  const server = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${deviceToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'CREDENTIALS_REJECTED', error: 'unauthorized' }));
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};

      if (req.method === 'GET' && url.pathname === '/v1/models') {
        captured.codexModelsHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                id: 'test-codex-alpha',
                name: 'Test Codex Alpha',
                isDefault: true,
                defaultEffort: 'medium',
                defaultSpeed: 'standard',
                supportedSpeeds: ['standard', 'fast'],
                supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
              },
              {
                id: 'test-codex-beta',
                name: 'Test Codex Beta',
                isDefault: false,
                defaultEffort: 'high',
                defaultSpeed: 'standard',
                supportedSpeeds: ['standard'],
                supportedEfforts: ['medium', 'high'],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/desktop/creations') {
        captured.codexCreates.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            phase: 'confirmed',
            threadId: 'thread-created-001',
            clientOperationId: body.clientOperationId,
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/history') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ready: true,
            runtime: { state: 'idle', turnId: null },
            messages: [],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/replies') {
        captured.codexReplies.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            state: 'submitted',
            clientMessageId: body.clientMessageId,
            threadId: body.threadId,
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/antigravity') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            mode: 'machine-v2',
            ready: true,
            phase: 'idle',
            pending: 0,
            conversationId: agyConvId,
            target: {
              agentId: 'antigravity',
              hostId,
              workspaceId: hostId,
              runtimeId: 'antigravity-sidecar',
            },
            capabilities: [
              'antigravity:desktop:v2',
              'antigravity:write:v3',
              'antigravity:effort:v1',
              'antigravity:queue:v1',
              'antigravity:steer:v1',
            ],
            operations: [],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/antigravity/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [{ id: 'flash', name: 'Flash', isDefault: true, supportedEfforts: [] }],
            effortModels: [
              {
                id: 'test-agy-alpha',
                name: 'Test AGY Alpha',
                isDefault: false,
                defaultEffort: 'medium',
                supportedEfforts: ['low', 'medium', 'high'],
              },
              {
                id: 'test-agy-beta',
                name: 'Test AGY Beta',
                isDefault: false,
                defaultEffort: 'high',
                supportedEfforts: ['medium', 'high'],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/antigravity') {
        // Faithfully enforce bridge.ts:3044-3048: effortModels MUST specify effort!
        if ((body.model === 'test-agy-alpha' || body.model === 'test-agy-beta') && !body.effort) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '请选择该模型支持的推理强度' }));
          return;
        }
        captured.agyPosts.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            operationId: body.operationId,
            action: body.action,
            state: 'accepted',
            conversationId: body.conversationId ?? agyConvId,
          }),
        );
        return;
      }

      if (
        req.method === 'GET' &&
        (url.pathname === '/v1/desktop/creations' ||
          url.pathname === '/v1/desktop/creation-receipts')
      ) {
        const opId = url.searchParams.get('id');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            phase: 'confirmed',
            threadId: 'thread-created-reused',
            clientOperationId: opId,
          }),
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `unexpected route ${req.method} ${url.pathname}` }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const endpoint = `https://127.0.0.1:${port}`;

  try {
    const registry = new UnifiedPeerRegistry(configDir);
    const peerId = `codex:${hostId}`;
    registry.upsertPeer(
      {
        id: peerId,
        agentId: 'codex',
        name: 'MockBox',
        target: {
          agentId: 'codex',
          hostId,
          workspaceId: hostId,
          runtimeId: 'desktop-runtime',
        },
        connectionMode: 'host-key',
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificateChanged: false,
        routes: [{ kind: 'manual', endpoint, active: true }],
        supportsAntigravity: true,
        capabilities: ['models:read', 'antigravity:desktop:v2'],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
        updatedAt: new Date().toISOString(),
      },
      { deviceToken },
    );

    // 1. agent-hub codex models
    const modelsRes = await runCliJson(configDir, ['codex', 'models', '--peer', hostId]);
    assert.equal(modelsRes.exitCode, 0);
    assert.equal(modelsRes.json.operation, 'codex:models');
    assert.equal(modelsRes.json.models.length, 2);
    assert.equal(modelsRes.json.models[0].id, 'test-codex-alpha');
    assert.deepEqual(modelsRes.json.models[0].supportedEfforts, ['low', 'medium', 'high', 'xhigh']);

    // 2. Without user-settings-v1.json, codex create omits model & effort (backward compatible)
    const createDefaultRes = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--text',
      'hello default',
    ]);
    assert.equal(createDefaultRes.exitCode, 0);
    assert.equal(captured.codexCreates.length, 1);
    assert.equal('model' in captured.codexCreates[0], false);
    assert.equal('effort' in captured.codexCreates[0], false);

    // 3. Configure user-settings-v1.json for Codex & Antigravity
    const settingsStore = new UserSettingsStore({ configDir });
    settingsStore.update({
      defaultModels: {
        codex: { model: 'test-codex-alpha', effort: 'xhigh' },
        antigravity: { model: 'test-agy-alpha', effort: 'high' },
      },
    });

    // 4. codex create without flags -> injects settings default model + effort
    const createInjectedRes = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--text',
      'hello injected',
    ]);
    assert.equal(createInjectedRes.exitCode, 0);
    assert.equal(captured.codexCreates[1].model, 'test-codex-alpha');
    assert.equal(captured.codexCreates[1].effort, 'xhigh');

    // 5. codex create with DIFFERENT explicit --model -> explicit wins, unrelated default effort omitted
    const createOverrideRes = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--model',
      'test-codex-beta',
      '--text',
      'hello explicit model',
    ]);
    assert.equal(createOverrideRes.exitCode, 0);
    assert.equal(captured.codexCreates[2].model, 'test-codex-beta');
    assert.equal('effort' in captured.codexCreates[2], false);

    // 6. codex create with SAME explicit --model & no --effort -> merges default effort
    const createSameModelRes = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--model',
      'test-codex-alpha',
      '--text',
      'hello same model',
    ]);
    assert.equal(createSameModelRes.exitCode, 0);
    assert.equal(captured.codexCreates[3].model, 'test-codex-alpha');
    assert.equal(captured.codexCreates[3].effort, 'xhigh');

    // 7. codex create with explicit --effort only (including newer dynamic effort like 'persistent')
    const createExplicitEffortRes = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--effort',
      'persistent',
      '--text',
      'hello explicit effort',
    ]);
    assert.equal(createExplicitEffortRes.exitCode, 0);
    assert.equal(captured.codexCreates[4].model, 'test-codex-alpha');
    assert.equal(captured.codexCreates[4].effort, 'persistent');

    const createInvalidEffortRes = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--effort',
      'BAD EFFORT',
      '--text',
      'hello bad effort',
    ]);
    assert.equal(createInvalidEffortRes.exitCode, 1);
    assert.equal(createInvalidEffortRes.json.error, 'INVALID_EFFORT');

    // 8. EXISTING SESSION PROTECTION: codex send without --model MUST NOT inject settings default!
    const sendNoFlags = await runCliJson(configDir, [
      'codex',
      'send',
      '--peer',
      hostId,
      '--thread-id',
      'thread-existing-001',
      '--mode',
      'next-turn',
      '--text',
      'follow up without override',
    ]);
    assert.equal(sendNoFlags.exitCode, 0);
    assert.equal('model' in captured.codexReplies[0], false);
    assert.equal('effort' in captured.codexReplies[0], false);

    // 9. codex send WITH explicit --model passes through
    const sendExplicitModel = await runCliJson(configDir, [
      'codex',
      'send',
      '--peer',
      hostId,
      '--thread-id',
      'thread-existing-001',
      '--mode',
      'next-turn',
      '--model',
      'test-codex-beta',
      '--effort',
      'high',
      '--text',
      'follow up with explicit model',
    ]);
    assert.equal(sendExplicitModel.exitCode, 0);
    assert.equal(captured.codexReplies[1].model, 'test-codex-beta');
    assert.equal(captured.codexReplies[1].effort, 'high');

    // 10. codex send --mode steer MUST NOT inject defaults, and MUST reject explicit --model
    const steerNoFlags = await runCliJson(configDir, [
      'codex',
      'send',
      '--peer',
      hostId,
      '--thread-id',
      'thread-existing-001',
      '--mode',
      'steer',
      '--expected-turn-id',
      'turn-active-1',
      '--text',
      'steer active turn',
    ]);
    assert.equal(steerNoFlags.exitCode, 0);
    assert.equal('model' in captured.codexReplies[2], false);
    assert.equal('effort' in captured.codexReplies[2], false);

    const steerWithModel = await runCliJson(configDir, [
      'codex',
      'send',
      '--peer',
      hostId,
      '--thread-id',
      'thread-existing-001',
      '--mode',
      'steer',
      '--expected-turn-id',
      'turn-active-1',
      '--model',
      'test-codex-beta',
      '--text',
      'forbidden steer model',
    ]);
    assert.equal(steerWithModel.exitCode, 1);
    assert.equal(steerWithModel.json.error, 'STEER_CANNOT_CHANGE_GENERATION_SETTINGS');

    // 11. codex queue-execute MUST reject --model
    const qeWithModel = await runCliJson(configDir, [
      'codex',
      'queue-execute',
      '--peer',
      hostId,
      '--thread-id',
      'thread-existing-001',
      '--queued-message-id',
      randomUUID(),
      '--model',
      'test-codex-beta',
    ]);
    assert.equal(qeWithModel.exitCode, 1);
    assert.equal(qeWithModel.json.error, 'QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT');

    // 12. Antigravity create injects default model + effort; explicit alias ('flash') overrides without effort
    const agyCreateDefault = await runCliJson(configDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--text',
      'agy default create',
    ]);
    assert.equal(agyCreateDefault.exitCode, 0);
    assert.equal(captured.agyPosts[0].model, 'test-agy-alpha');
    assert.equal(captured.agyPosts[0].effort, 'high');

    // Explicit alias without effort succeeds and does NOT inherit test-agy-alpha's effort
    const agyCreateOverride = await runCliJson(configDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--model',
      'flash',
      '--text',
      'agy explicit model',
    ]);
    assert.equal(agyCreateOverride.exitCode, 0);
    assert.equal(captured.agyPosts[1].model, 'flash');
    assert.equal('effort' in captured.agyPosts[1], false);

    // Explicit effortModel with explicit effort succeeds
    const agyCreateEffortOverride = await runCliJson(configDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--model',
      'test-agy-beta',
      '--effort',
      'medium',
      '--text',
      'agy explicit effort model',
    ]);
    assert.equal(agyCreateEffortOverride.exitCode, 0);
    assert.equal(captured.agyPosts[2].model, 'test-agy-beta');
    assert.equal(captured.agyPosts[2].effort, 'medium');

    // 13. Antigravity send & steer MUST NOT inject default model/effort, and steer rejects empty --model ""
    const agySendDefault = await runCliJson(configDir, [
      'antigravity',
      'send',
      '--peer',
      hostId,
      '--conversation-id',
      agyConvId,
      '--mode',
      'next-turn',
      '--text',
      'agy follow up',
    ]);
    assert.equal(agySendDefault.exitCode, 0);
    assert.equal('model' in captured.agyPosts[3], false);
    assert.equal('effort' in captured.agyPosts[3], false);

    const agySteerDefault = await runCliJson(configDir, [
      'antigravity',
      'send',
      '--peer',
      hostId,
      '--conversation-id',
      agyConvId,
      '--mode',
      'steer',
      '--text',
      'agy steer follow up',
    ]);
    assert.equal(agySteerDefault.exitCode, 0);
    assert.equal('model' in captured.agyPosts[4], false);
    assert.equal('effort' in captured.agyPosts[4], false);

    const agySteerEmptyModel = await runCliJson(configDir, [
      'antigravity',
      'send',
      '--peer',
      hostId,
      '--conversation-id',
      agyConvId,
      '--mode',
      'steer',
      '--model',
      '',
      '--text',
      'agy steer empty model',
    ]);
    assert.equal(agySteerEmptyModel.exitCode, 1);
    assert.equal(agySteerEmptyModel.json.error, 'STEER_CANNOT_CHANGE_GENERATION_SETTINGS');

    // 14. Idempotent --operation-id re-entry after changing settings MUST query receipt read-only (0 replay, 0 conflict!)
    const idempCodexOp = randomUUID();
    const codexCountBefore = captured.codexCreates.length;
    const codexFirst = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      idempCodexOp,
      '--text',
      'idempotent codex create',
    ]);
    assert.equal(codexFirst.exitCode, 0);
    assert.equal(captured.codexCreates.length, codexCountBefore + 1);
    assert.equal(captured.codexCreates.at(-1).model, 'test-codex-alpha');

    // Change user-settings-v1.json to a different Codex model, then re-run identical command with same operationId
    settingsStore.update({
      defaultModels: {
        codex: { model: 'test-codex-beta', effort: 'medium' },
      },
    });
    const codexRetry = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      idempCodexOp,
      '--text',
      'idempotent codex create',
    ]);
    assert.equal(codexRetry.exitCode, 0);
    assert.equal(codexRetry.json.reusedExisting, true);
    assert.equal(captured.codexCreates.length, codexCountBefore + 1); // ZERO replay!

    // Explicit conflicting --model on same operationId MUST still fail with OPERATION_ID_CONFLICT
    const codexConflict = await runCliJson(configDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      idempCodexOp,
      '--model',
      'test-codex-beta',
      '--text',
      'idempotent codex create',
    ]);
    assert.equal(codexConflict.exitCode, 1);
    assert.equal(codexConflict.json.error, 'OPERATION_ID_CONFLICT');

    // 15. Antigravity idempotent re-entry after settings change (and legacy ledger without model)
    const idempAgyOp = randomUUID();
    const agyCountBefore = captured.agyPosts.length;
    const agyFirst = await runCliJson(configDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      idempAgyOp,
      '--text',
      'idempotent agy create',
    ]);
    assert.equal(agyFirst.exitCode, 0);
    assert.equal(captured.agyPosts.length, agyCountBefore + 1);

    // Change Antigravity settings default; re-running same op checks status (not OPERATION_ID_CONFLICT)
    settingsStore.update({
      defaultModels: {
        antigravity: { model: 'test-agy-beta', effort: 'medium' },
      },
    });
    const agyRetry = await runCliJson(configDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      idempAgyOp,
      '--text',
      'idempotent agy create',
    ]);
    // Mock GET /v1/antigravity returns operations:[], so read-only lookup surfaces OPERATION_OUTCOME_UNKNOWN (NOT OPERATION_ID_CONFLICT and 0 POST replay!)
    assert.equal(agyRetry.json.error, 'OPERATION_OUTCOME_UNKNOWN');
    assert.equal(captured.agyPosts.length, agyCountBefore + 1);

    // Explicit conflicting --model on same Antigravity op still rejects OPERATION_ID_CONFLICT
    const agyConflict = await runCliJson(configDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      idempAgyOp,
      '--model',
      'flash',
      '--text',
      'idempotent agy create',
    ]);
    assert.equal(agyConflict.exitCode, 1);
    assert.equal(agyConflict.json.error, 'OPERATION_ID_CONFLICT');
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(certDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('EasyWork CLI create injects default model/effort while send & steer never inject and steer rejects --model', async () => {
  const certDir = makeTempPrivateDir('settings-ew-cert-');
  const configDir = makeTempPrivateDir('settings-ew-cfg-');
  const cert = makeSelfSignedCert(certDir, 'EasyWork-Settings-Mock');
  const desktopKeys = generateEasyWorkX25519Keypair();
  const mobileKeys = generateEasyWorkX25519Keypair();
  const bindingId = `ew-bind-${randomUUID().slice(0, 8)}`;
  const desktopDeviceId = 'ew-desktop-settings-1';
  const mobileDeviceId = 'ew-mobile-settings-1';
  const target = {
    account: { authority: 'local', subject: 'test-user' },
    desktopDeviceId,
    workspaceId: 'ew-ws-1',
    runtimeId: 'ew-rt-1',
  };
  const binding = {
    bindingId,
    account: target.account,
    desktopDeviceId,
    mobileDeviceId,
    desktopPublicKey: desktopKeys.publicKeyBase64Url,
    mobilePublicKey: mobileKeys.publicKeyBase64Url,
    target,
    status: 'active',
    createdAt: new Date().toISOString(),
  };

  const keys = deriveEasyWorkDesktopKeys(
    desktopKeys.privateKeyBase64Url,
    mobileKeys.publicKeyBase64Url,
    bindingId,
  );

  const capturedStarts = [];
  const server = createHttpsServer({ cert: cert.cert, key: cert.key }, (_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: '/channel' });

  wss.on('connection', (ws) => {
    let seq = 0;
    const sendEncrypted = (payload) => {
      seq += 1;
      const sentAt = new Date().toISOString();
      const header = {
        version: 1,
        bindingId,
        senderDeviceId: desktopDeviceId,
        senderSessionId: 'ew-server-session',
        recipientDeviceId: mobileDeviceId,
        sequence: seq,
        sentAt,
      };
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keys.desktopToMobileKey, nonce);
      cipher.setAAD(
        Buffer.from(
          JSON.stringify([
            1,
            header.bindingId,
            header.senderDeviceId,
            header.senderSessionId,
            header.recipientDeviceId,
            header.sequence,
            header.sentAt,
          ]),
          'utf8',
        ),
      );
      const ct = Buffer.concat([
        cipher.update(JSON.stringify(payload), 'utf8'),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      ws.send(
        JSON.stringify({
          ...header,
          nonce: nonce.toString('base64url'),
          ciphertext: ct.toString('base64url'),
        }),
      );
    };

    ws.on('message', (raw) => {
      const env = JSON.parse(raw.toString('utf8'));
      const nonce = Buffer.from(env.nonce, 'base64url');
      const combined = Buffer.from(env.ciphertext, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', keys.mobileToDesktopKey, nonce);
      const aadFields = [1, env.bindingId, env.senderDeviceId];
      if (env.senderSessionId) aadFields.push(env.senderSessionId);
      aadFields.push(env.recipientDeviceId, env.sequence, env.sentAt);
      decipher.setAAD(Buffer.from(JSON.stringify(aadFields), 'utf8'));
      decipher.setAuthTag(combined.subarray(combined.length - 16));
      const plain = Buffer.concat([
        decipher.update(combined.subarray(0, combined.length - 16)),
        decipher.final(),
      ]).toString('utf8');
      const msg = JSON.parse(plain);

      if (msg.kind === 'key-confirmation') {
        assert.equal(msg.value, keys.confirmation);
        sendEncrypted({ kind: 'key-confirmation', value: keys.confirmation });
        return;
      }

      if (msg.kind === 'protocol' && msg.envelope?.kind === 'request') {
        const { requestId, method, params } = msg.envelope;
        let result = {};
        if (method === 'runtime/context') {
          result = {
            capabilities: ['model/list', 'thread/create', 'turn/start', 'turn/steer'],
            state: { online: true, workspaceReady: true },
          };
        } else if (method === 'model/list') {
          result = {
            defaultModel: 'test-ew-alpha',
            models: [
              {
                id: 'test-ew-alpha',
                displayName: 'Test EasyWork Alpha',
                providerId: 'test-provider',
                supportedReasoningEfforts: ['low', 'medium', 'high'],
              },
              {
                id: 'test-ew-beta',
                displayName: 'Test EasyWork Beta',
                providerId: 'test-provider',
                supportedReasoningEfforts: ['medium'],
              },
            ],
          };
        } else if (method === 'thread/create') {
          result = { thread: { id: 'ew-thread-1', projectId: null } };
        } else if (method === 'turn/start') {
          capturedStarts.push(params);
          result = { status: 'running', turnId: 'ew-turn-1' };
        } else if (method === 'turn/steer') {
          result = { steered: true, turnId: params.turnId };
        }
        sendEncrypted({
          kind: 'protocol',
          envelope: {
            protocolVersion: 2,
            kind: 'response',
            requestId,
            ok: true,
            result,
          },
        });
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const endpoint = `https://127.0.0.1:${port}`;

  try {
    const registry = new UnifiedPeerRegistry(configDir);
    const peerId = `easywork:${desktopDeviceId}`;
    registry.upsertPeer(
      {
        id: peerId,
        agentId: 'easywork',
        name: 'EasyWorkMock',
        target: {
          agentId: 'easywork',
          hostId: desktopDeviceId,
          workspaceId: target.workspaceId,
          runtimeId: target.runtimeId,
        },
        connectionMode: 'easywork-native',
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificateChanged: false,
        routes: [{ kind: 'manual', endpoint, active: true }],
        capabilities: ['models:read'],
        authorizationStatus: 'authorized',
        authKind: 'easywork-binding-v1',
        updatedAt: new Date().toISOString(),
      },
      {
        easyWorkBinding: binding,
        easyWorkPrivateKeyBase64Url: mobileKeys.privateKeyBase64Url,
        easyWorkPublicKeyBase64Url: mobileKeys.publicKeyBase64Url,
      },
    );

    new UserSettingsStore({ configDir }).update({
      defaultModels: {
        easywork: { model: 'test-ew-alpha', effort: 'high' },
      },
    });

    // 1. easywork create without flags injects default model & effort
    const createInjected = await runCliJson(configDir, [
      'easywork',
      'create',
      '--peer',
      desktopDeviceId,
      '--text',
      'ew hello default',
    ]);
    assert.equal(createInjected.exitCode, 0);
    assert.equal(capturedStarts[0].settings.model, 'test-ew-alpha');
    assert.equal(capturedStarts[0].settings.effort, 'high');

    // 2. easywork create with different explicit --model overrides without injecting unrelated effort
    const createExplicit = await runCliJson(configDir, [
      'easywork',
      'create',
      '--peer',
      desktopDeviceId,
      '--model',
      'test-ew-beta',
      '--text',
      'ew hello explicit',
    ]);
    assert.equal(createExplicit.exitCode, 0);
    assert.equal(capturedStarts[1].settings.model, 'test-ew-beta');
    assert.equal('effort' in capturedStarts[1].settings, false);

    // 3. easywork send without flags NEVER injects settings defaults
    const sendNoFlags = await runCliJson(configDir, [
      'easywork',
      'send',
      '--peer',
      desktopDeviceId,
      '--thread-id',
      'ew-thread-1',
      '--mode',
      'next-turn',
      '--text',
      'ew follow up',
    ]);
    assert.equal(sendNoFlags.exitCode, 0);
    assert.equal('model' in capturedStarts[2].settings, false);
    assert.equal('effort' in capturedStarts[2].settings, false);

    // 4. easywork send --mode steer forbids --model
    const badSteer = await runCliJson(configDir, [
      'easywork',
      'send',
      '--peer',
      desktopDeviceId,
      '--thread-id',
      'ew-thread-1',
      '--mode',
      'steer',
      '--expected-turn-id',
      'ew-turn-1',
      '--model',
      'test-ew-beta',
      '--text',
      'forbidden steer model',
    ]);
    assert.equal(badSteer.exitCode, 1);
    assert.equal(badSteer.json.error, 'STEER_OVERRIDE_FORBIDDEN');
  } finally {
    wss.close();
    await new Promise((r) => server.close(r));
    rmSync(certDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('Local Admin listModels, schedule create default model injection, and HostDesktopServiceController settings/catalog APIs (online & offline)', async () => {
  const hostDir = makeTempPrivateDir('settings-admin-host-');
  const storeDir = makeTempPrivateDir('settings-admin-store-');
  const configDir = makeTempPrivateDir('settings-admin-cfg-');

  const target = {
    agentId: 'codex',
    hostId: 'local-settings-host',
    workspaceId: 'local-settings-host',
    runtimeId: 'desktop-runtime',
  };
  const connections = new PrivateConnections(hostDir);
  const scheduledTasks = new ScheduledTaskEngine({
    directory: hostDir,
    hostId: target.hostId,
    hostName: 'LocalSettingsMac',
    dispatcher: {
      dispatch: async () => ({ state: 'running', threadId: 't-1' }),
    },
    autoStart: false,
  });

  let codexOnline = true;
  let agyOnline = true;
  const admin = await startHostLocalAdminServer({
    directory: hostDir,
    connections,
    scheduledTasks,
    models: {
      listModels: async () => ({
        checkedAt: new Date().toISOString(),
        codex: codexOnline
          ? {
              ready: true,
              models: [
                {
                  id: 'local-codex-1',
                  name: 'Local Codex 1',
                  isDefault: true,
                  defaultEffort: 'medium',
                  supportedEfforts: ['low', 'medium', 'high'],
                },
              ],
            }
          : { ready: false, models: [], error: 'Codex 未启动' },
        antigravity: agyOnline
          ? {
              ready: true,
              mode: 'machine-v2',
              models: [
                {
                  id: 'local-agy-1',
                  name: 'Local AGY 1',
                  isDefault: false,
                  defaultEffort: 'high',
                  supportedEfforts: ['medium', 'high'],
                },
              ],
            }
          : { ready: false, models: [], error: 'Antigravity 未启动' },
      }),
    },
    target: () => target,
  });

  const prevAdminEnv = process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT;
  process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT = admin.endpoint;

  try {
    // 1. Local admin listModels works directly
    const adminClient = new HostLocalAdminClient(admin.endpoint);
    const health = await adminClient.health();
    assert.ok(health.capabilities.includes('models:read:v1'));
    const liveModels = await adminClient.listModels(health.target);
    assert.equal(liveModels.codex.ready, true);
    assert.equal(liveModels.codex.models[0].id, 'local-codex-1');
    assert.equal(liveModels.antigravity.ready, true);
    assert.equal(liveModels.antigravity.models[0].id, 'local-agy-1');

    // 2. HostDesktopServiceController getUserSettings / updateUserSettings / listAgentModelCatalogs
    const store = new DesktopManagerStore(storeDir, makeTestSecretProtector());
    const controller = new HostDesktopServiceController(store, {
      hostStateDir: hostDir,
      unifiedConfigDir: configDir,
      allowTestOverrides: true,
    });

    const beforeSave = await controller.getUserSettings();
    assert.equal(beforeSave.settings.defaultModels.codex.model, null);

    const updated = await controller.updateUserSettings({
      defaultModels: {
        codex: { model: 'local-codex-1', effort: 'high' },
        antigravity: { model: 'local-agy-1', effort: 'high' },
      },
    });
    assert.equal(updated.settings.defaultModels.codex.model, 'local-codex-1');
    assert.equal(updated.settings.defaultModels.antigravity.effort, 'high');

    // Online catalogs pulled dynamically via local admin IPC
    const onlineCatalogs = await controller.listAgentModelCatalogs();
    assert.equal(onlineCatalogs.codex.available, true);
    assert.equal(onlineCatalogs.codex.models[0].id, 'local-codex-1');
    assert.equal(onlineCatalogs.antigravity.available, true);
    assert.equal(onlineCatalogs.antigravity.models[0].id, 'local-agy-1');
    assert.equal(onlineCatalogs.easywork.available, false);

    // Offline resilience: turning off terminals preserves saved settings untouched
    codexOnline = false;
    agyOnline = false;
    const offlineCatalogs = await controller.listAgentModelCatalogs();
    assert.equal(offlineCatalogs.codex.available, false);
    assert.equal(offlineCatalogs.antigravity.available, false);
    const afterOffline = await controller.getUserSettings();
    assert.equal(afterOffline.settings.defaultModels.codex.model, 'local-codex-1');
    assert.equal(afterOffline.settings.defaultModels.codex.effort, 'high');
    assert.equal(afterOffline.settings.defaultModels.antigravity.model, 'local-agy-1');

    // 3. agent-hub schedule create injects settings defaults for new sessions, NOT for reuse!
    const schedNew = await runCliJson(configDir, [
      'schedule',
      'create',
      '--name',
      'Daily Default Model Task',
      '--agent',
      'codex',
      '--cron',
      '0 9 * * *',
      '--text',
      'run daily summary',
    ]);
    assert.equal(schedNew.exitCode, 0);
    assert.equal(schedNew.json.task.model, 'local-codex-1');
    assert.equal(schedNew.json.task.effort, 'high');

    const schedReuse = await runCliJson(configDir, [
      'schedule',
      'create',
      '--name',
      'Reuse Thread Task',
      '--agent',
      'codex',
      '--session-mode',
      'reuse',
      '--thread-id',
      'existing-thread-42',
      '--cron',
      '0 10 * * *',
      '--text',
      'continue existing thread',
    ]);
    assert.equal(schedReuse.exitCode, 0);
    assert.equal(schedReuse.json.task.model ?? null, null);
    assert.equal(schedReuse.json.task.effort ?? null, null);

    const schedExplicit = await runCliJson(configDir, [
      'schedule',
      'create',
      '--name',
      'Explicit Model Task',
      '--agent',
      'codex',
      '--model',
      'override-codex-9',
      '--cron',
      '0 11 * * *',
      '--text',
      'run with override model',
    ]);
    assert.equal(schedExplicit.exitCode, 0);
    assert.equal(schedExplicit.json.task.model, 'override-codex-9');
    assert.equal(schedExplicit.json.task.effort ?? null, null);

    // 4. schedule update supports --model / --effort and clears model/effort when switching to reuse!
    const schedUpdatedModel = await runCliJson(configDir, [
      'schedule',
      'update',
      '--id',
      schedNew.json.task.id,
      '--model',
      'updated-codex-2',
      '--effort',
      'medium',
    ]);
    assert.equal(schedUpdatedModel.exitCode, 0);
    assert.equal(schedUpdatedModel.json.task.model, 'updated-codex-2');
    assert.equal(schedUpdatedModel.json.task.effort, 'medium');

    const schedSwitchedReuse = await runCliJson(configDir, [
      'schedule',
      'update',
      '--id',
      schedNew.json.task.id,
      '--session-mode',
      'reuse',
      '--thread-id',
      'existing-thread-99',
    ]);
    assert.equal(schedSwitchedReuse.exitCode, 0);
    assert.equal(schedSwitchedReuse.json.task.sessionMode, 'reuse');
    assert.equal(schedSwitchedReuse.json.task.model ?? null, null);
    assert.equal(schedSwitchedReuse.json.task.effort ?? null, null);
  } finally {
    if (prevAdminEnv === undefined) delete process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT;
    else process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT = prevAdminEnv;
    admin.close();
    scheduledTasks.close();
    connections.close();
    rmSync(hostDir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('Settings UI state helpers: offline preservation, effort compatibility reset, clear-to-default, and scheduled task prefill', () => {
  const saved = {
    antigravity: { model: 'saved-agy-model', effort: 'high' },
    codex: { model: 'saved-codex-model', effort: 'xhigh' },
    easywork: { model: null, effort: null },
  };
  const draft = createDraftFromSettings(saved);
  assert.equal(isSettingsDraftDirty(draft, saved), false);

  // Offline catalog preserves saved model & effort options without losing them
  const offlineCatalog = {
    agent: 'codex',
    available: false,
    sourceLabel: null,
    sourceHostId: null,
    models: [],
    checkedAt: new Date().toISOString(),
  };
  const offlineModelOpts = buildModelSelectOptions(offlineCatalog, draft.codex.model);
  assert.equal(offlineModelOpts[0].value, '');
  assert.equal(offlineModelOpts[1].value, 'saved-codex-model');
  assert.equal(offlineModelOpts[1].preserved, true);

  const offlineEffort = buildEffortSelectOptions(
    offlineCatalog,
    draft.codex.model,
    draft.codex.effort,
  );
  assert.equal(offlineEffort.preservedOffline, true);
  assert.equal(offlineEffort.options[1].value, 'xhigh');

  // Online catalog: switching to a model that does not support 'xhigh' resets effort cleanly
  const onlineCatalog = {
    agent: 'codex',
    available: true,
    sourceLabel: 'LocalHost',
    sourceHostId: 'h1',
    models: [
      {
        id: 'new-codex-a',
        name: 'New Codex A',
        isDefault: true,
        defaultEffort: 'medium',
        supportedEfforts: ['low', 'medium'],
      },
      {
        id: 'new-codex-b',
        name: 'New Codex B',
        isDefault: false,
        defaultEffort: 'high',
        supportedEfforts: ['high', 'xhigh'],
      },
    ],
    checkedAt: new Date().toISOString(),
  };

  const switchedIncompatible = applyAgentModelSelection(
    'codex',
    draft.codex,
    'new-codex-a',
    onlineCatalog,
  );
  assert.deepEqual(switchedIncompatible, { model: 'new-codex-a', effort: '' });

  const switchedCompatible = applyAgentModelSelection(
    'codex',
    draft.codex,
    'new-codex-b',
    onlineCatalog,
  );
  assert.deepEqual(switchedCompatible, { model: 'new-codex-b', effort: 'xhigh' });

  // Clear restores empty draft and serializes minimal diff patch when saved is provided!
  const clearedDraft = {
    ...draft,
    antigravity: { model: '', effort: 'high' },
    codex: { model: '', effort: '' },
  };
  assert.equal(isSettingsDraftDirty(clearedDraft, saved), true);
  const patch = buildSettingsUpdateInput(clearedDraft, saved);
  // Antigravity effort is automatically nulled when model is cleared; untouched easywork omitted!
  assert.deepEqual(patch.defaultModels.antigravity, { model: null, effort: null });
  assert.deepEqual(patch.defaultModels.codex, { model: null, effort: null });
  assert.equal('easywork' in patch.defaultModels, false);

  // Modifying ONLY easywork emits patch containing ONLY easywork (protects other agents from wipe)
  const easyWorkOnlyDraft = {
    ...draft,
    easywork: { model: 'ew-model-1', effort: 'high' },
  };
  assert.deepEqual(buildSettingsUpdateInput(easyWorkOnlyDraft, saved), {
    defaultModels: {
      easywork: { model: 'ew-model-1', effort: 'high' },
    },
  });

  // Antigravity effortModel auto-selects defaultEffort and omits empty "" option!
  const agyOnlineCatalog = {
    agent: 'antigravity',
    available: true,
    sourceLabel: 'LocalHost',
    sourceHostId: 'h1',
    models: [
      {
        id: 'agy-group-1',
        name: 'AGY Group 1',
        isDefault: false,
        defaultEffort: 'medium',
        supportedEfforts: ['low', 'medium', 'high'],
      },
      {
        id: 'flash',
        name: 'Flash Alias',
        isDefault: true,
        defaultEffort: null,
        supportedEfforts: [],
      },
    ],
    checkedAt: new Date().toISOString(),
  };
  const agySelected = applyAgentModelSelection(
    'antigravity',
    { model: '', effort: '' },
    'agy-group-1',
    agyOnlineCatalog,
  );
  assert.deepEqual(agySelected, { model: 'agy-group-1', effort: 'medium' });

  const agyEffortOpts = buildEffortSelectOptions(
    agyOnlineCatalog,
    'agy-group-1',
    'medium',
    'antigravity',
  );
  assert.equal(agyEffortOpts.requiresExplicitEffort, true);
  assert.equal(
    agyEffortOpts.options.some((o) => o.value === ''),
    false,
  );

  // validateSettingsDraft blocks Antigravity effortModel with empty effort
  assert.ok(
    validateSettingsDraft(
      {
        antigravity: { model: 'agy-group-1', effort: '' },
        codex: { model: '', effort: '' },
        easywork: { model: '', effort: '' },
      },
      {
        checkedAt: new Date().toISOString(),
        antigravity: agyOnlineCatalog,
        codex: offlineCatalog,
        easywork: offlineCatalog,
      },
    ),
  );
  assert.equal(
    validateSettingsDraft(
      {
        antigravity: { model: 'agy-group-1', effort: 'medium' },
        codex: { model: '', effort: '' },
        easywork: { model: '', effort: '' },
      },
      {
        checkedAt: new Date().toISOString(),
        antigravity: agyOnlineCatalog,
        codex: offlineCatalog,
        easywork: offlineCatalog,
      },
    ),
    null,
  );

  // Scheduled task form model/effort lifecycle (P0-1, P1-2, P1-3)
  assert.deepEqual(resolveScheduledTaskPrefill('codex', 'new-archive', saved), {
    model: 'saved-codex-model',
    effort: 'xhigh',
  });
  assert.deepEqual(resolveScheduledTaskPrefill('codex', 'reuse', saved), {
    model: '',
    effort: '',
  });

  // Async settings backfill after user clicked Create before settings loaded
  let schedState = createScheduledTaskModelState('codex', 'new-archive', null);
  assert.equal(schedState.model, '');
  schedState = backfillScheduledTaskModelState(schedState, 'codex', 'new-archive', saved);
  assert.equal(schedState.model, 'saved-codex-model');
  assert.equal(schedState.effort, 'xhigh');

  // Edit ONLY effort (leaving prefilled model), then switch to reuse -> MUST clear BOTH model & effort!
  schedState = handleScheduledTaskEffortInput(schedState, 'low');
  assert.equal(schedState.model, 'saved-codex-model');
  assert.equal(schedState.effort, 'low');
  const afterReuse = handleScheduledTaskSessionModeChange(
    schedState,
    'codex',
    'new-archive',
    'reuse',
    true,
    saved,
  );
  assert.equal(afterReuse.model, '');
  assert.equal(afterReuse.effort, '');

  // Change model from A to B while effort was prefilled -> clears stale prefilled effort!
  let schedModelEdit = createScheduledTaskModelState('codex', 'new-archive', saved);
  schedModelEdit = handleScheduledTaskModelInput(schedModelEdit, 'codex', 'manual-model-b', saved);
  assert.equal(schedModelEdit.model, 'manual-model-b');
  assert.equal(schedModelEdit.effort, '');

  // Switch agent after manual edit -> does NOT leak Codex's model onto Antigravity!
  const afterAgentSwitch = handleScheduledTaskAgentChange(
    'antigravity',
    'new-archive',
    true,
    saved,
  );
  assert.equal(afterAgentSwitch.model, 'saved-agy-model');
  assert.equal(afterAgentSwitch.effort, 'high');
});

test('codex-adapter DesktopCreationBroker accepts dynamic effort (persistent) and codex models CLI paginates 100 models within 16KiB budget', async () => {
  // 1. Real codex-adapter DesktopCreationBroker.prepare accepts dynamic effort like 'persistent'
  const brokerDir = makeTempPrivateDir('codex-broker-effort-');
  const certDir = makeTempPrivateDir('codex-models-100-cert-');
  const configDir = makeTempPrivateDir('codex-models-100-cfg-');
  const cert = makeSelfSignedCert(certDir, 'Codex-100-Models');
  const hostId = 'host-100-models';
  const deviceToken = `ahd_${randomBytes(16).toString('hex')}`;

  const bigModels = Array.from({ length: 100 }, (_, i) => ({
    id: `dynamic-codex-model-${String(i).padStart(3, '0')}`,
    name: `Dynamic Codex Model ${i} Extended Display Name`,
    isDefault: i === 0,
    defaultEffort: 'medium',
    defaultSpeed: 'standard',
    supportedSpeeds: ['standard', 'fast'],
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  }));

  const server = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: bigModels }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `https://127.0.0.1:${server.address().port}`;

  try {
    const broker = new DesktopCreationBroker(
      brokerDir,
      hostId,
      { available: true, reason: null, create: async () => 't-1' },
      async () => true,
    );
    const prepared = broker.prepare(
      {
        hostId,
        clientOperationId: randomUUID(),
        projectId: null,
        text: 'hello dynamic effort',
        attachments: [],
        model: 'dynamic-codex-model-000',
        effort: 'persistent',
        permissionMode: 'full-access',
      },
      { hostId, projectId: null, directory: null },
    );
    assert.equal(prepared.phase, 'prepared');

    assert.throws(
      () =>
        broker.prepare(
          {
            hostId,
            clientOperationId: randomUUID(),
            projectId: null,
            text: 'hello invalid effort',
            attachments: [],
            effort: 'BAD EFFORT',
            permissionMode: 'full-access',
          },
          { hostId, projectId: null, directory: null },
        ),
      /无效生成设置/,
    );

    // 2. 100 models CLI pagination stays safely under 16 KiB budget
    const registry = new UnifiedPeerRegistry(configDir);
    registry.upsertPeer(
      {
        id: `codex:${hostId}`,
        agentId: 'codex',
        name: 'BigModelBox',
        target: { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' },
        connectionMode: 'host-key',
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificateChanged: false,
        routes: [{ kind: 'manual', endpoint, active: true }],
        capabilities: ['models:read'],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
        updatedAt: new Date().toISOString(),
      },
      { deviceToken },
    );

    const page1 = await runCliJson(configDir, ['codex', 'models', '--peer', hostId]);
    assert.equal(page1.exitCode, 0);
    assert.equal(page1.json.totalModels, 100);
    assert.ok(page1.json.returnedModels > 0 && page1.json.returnedModels < 100);
    assert.equal(page1.json.hasMore, true);
    assert.equal(page1.json.nextOffset, page1.json.returnedModels);
    assert.ok(Buffer.byteLength(page1.raw, 'utf8') <= 16 * 1024);

    const page2 = await runCliJson(configDir, [
      'codex',
      'models',
      '--peer',
      hostId,
      '--offset',
      String(page1.json.nextOffset),
      '--limit',
      '10',
    ]);
    assert.equal(page2.exitCode, 0);
    assert.equal(page2.json.returnedModels, 10);
    assert.equal(
      page2.json.models[0].id,
      `dynamic-codex-model-${String(page1.json.nextOffset).padStart(3, '0')}`,
    );
    broker.close();
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(brokerDir, { recursive: true, force: true });
    rmSync(certDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('R2 regressions: Windows icacls/temp-file atomicity, offline Antigravity effort lock, scheduled task model transitions, and lazy ledger re-entry', async () => {
  // 1. Windows SID CSV parsing & icacls (OI)(CI)(F) vs (F) args
  assert.equal(
    parseWhoamiUserSidCsv('"azuread\\alice","S-1-12-1-1234567890-1234567890-1234567890-1234"'),
    'S-1-12-1-1234567890-1234567890-1234567890-1234',
  );
  assert.equal(parseWhoamiUserSidCsv('invalid'), null);
  const dirArgs = buildWindowsPrivateIcaclsArgs('C:\\cfg\\agent-hub', '*S-1-12-1-999', true);
  assert.ok(dirArgs.includes('*S-1-12-1-999:(OI)(CI)(F)'));
  assert.ok(dirArgs.includes('*S-1-5-18:(OI)(CI)(F)'));
  assert.ok(dirArgs.includes('*S-1-5-32-544:(OI)(CI)(F)'));
  const fileArgs = buildWindowsPrivateIcaclsArgs(
    'C:\\cfg\\user-settings-v1.json',
    '*S-1-12-1-999',
    false,
  );
  assert.ok(fileArgs.includes('*S-1-12-1-999:(F)'));
  assert.ok(!fileArgs.some((a) => a.includes('(OI)(CI)')));

  // 2. Empty/unhardened configDir initializes cleanly, and failed file ACL protection aborts BEFORE rename!
  const winDir = makeTempPrivateDir('user-settings-win-r2-');
  try {
    let dirProtected = false;
    let failFileProtect = false;
    const winStore = new UserSettingsStore({
      configDir: winDir,
      assertWindowsPrivatePath: (targetPath, isDir) => {
        if (isDir && !dirProtected) {
          throw Object.assign(new Error(`UNSAFE_PRIVATE_PERMISSIONS: ${targetPath}`), {
            code: 'UNSAFE_PRIVATE_PERMISSIONS',
          });
        }
      },
      protectWindowsPrivatePath: (targetPath, isDir) => {
        if (isDir) {
          dirProtected = true;
          return;
        }
        if (failFileProtect) {
          throw Object.assign(new Error(`ICACLS_FAILED: ${targetPath}`), {
            code: 'ICACLS_FAILED',
          });
        }
      },
    });
    // Empty configDir (no settings file yet) MUST allow read() & initial update()
    assert.deepEqual(winStore.read().defaultModels.codex, { model: null, effort: null });
    winStore.update({ defaultModels: { codex: { model: 'initial-codex', effort: 'high' } } });
    assert.equal(winStore.read().defaultModels.codex.model, 'initial-codex');

    // Now inject file-level protect failure -> MUST NOT replace existing file!
    failFileProtect = true;
    assert.throws(
      () =>
        winStore.update({
          defaultModels: { codex: { model: 'overwritten-codex', effort: 'low' } },
        }),
      /ICACLS_FAILED/,
    );
    assert.equal(winStore.read().defaultModels.codex.model, 'initial-codex');
    assert.equal(winStore.read().defaultModels.codex.effort, 'high');
  } finally {
    rmSync(winDir, { recursive: true, force: true });
  }

  // 3. Offline Antigravity effortModel locks effort against independent clearing
  const offlineSaved = {
    antigravity: { model: 'agy-group-1', effort: 'high' },
    codex: { model: 'codex-1', effort: 'xhigh' },
    easywork: { model: null, effort: null },
  };
  const offlineCatalog = {
    agent: 'antigravity',
    available: false,
    models: [],
    error: 'offline',
  };
  const offlineEff = buildEffortSelectOptions(
    offlineCatalog,
    'agy-group-1',
    'high',
    'antigravity',
    offlineSaved.antigravity.effort,
  );
  assert.equal(offlineEff.lockedOfflinePair, true);
  assert.equal(offlineEff.requiresExplicitEffort, true);
  assert.equal(
    offlineEff.options.some((o) => o.value === ''),
    false,
  );

  assert.ok(
    validateSettingsDraft(
      {
        antigravity: { model: 'agy-group-1', effort: '' },
        codex: { model: 'codex-1', effort: 'xhigh' },
        easywork: { model: '', effort: '' },
      },
      {
        checkedAt: new Date().toISOString(),
        antigravity: offlineCatalog,
        codex: { agent: 'codex', available: false, models: [] },
        easywork: { agent: 'easywork', available: false, models: [] },
      },
      offlineSaved,
    ),
  );
  // Clearing whole pair ("恢复终端默认") offline is allowed
  assert.equal(
    validateSettingsDraft(
      {
        antigravity: { model: '', effort: '' },
        codex: { model: 'codex-1', effort: 'xhigh' },
        easywork: { model: '', effort: '' },
      },
      {
        checkedAt: new Date().toISOString(),
        antigravity: offlineCatalog,
        codex: { agent: 'codex', available: false, models: [] },
        easywork: { agent: 'easywork', available: false, models: [] },
      },
      offlineSaved,
    ),
    null,
  );

  // 4. ScheduledTasksPage helpers: clear then re-enter default model restores effort; edit model clears stale effort
  const agyOnline = {
    agent: 'antigravity',
    available: true,
    models: [
      {
        id: 'agy-group-1',
        name: 'AGY Group 1',
        supportedEfforts: ['low', 'high'],
        defaultEffort: 'high',
      },
      { id: 'flash', name: 'Flash Alias', supportedEfforts: [] },
    ],
  };
  let createState = createScheduledTaskModelState('antigravity', 'new-archive', offlineSaved);
  assert.equal(createState.model, 'agy-group-1');
  assert.equal(createState.effort, 'high');
  createState = handleScheduledTaskModelInput(createState, 'antigravity', '', offlineSaved, {
    creating: true,
    sessionMode: 'new-archive',
    catalog: agyOnline,
  });
  assert.equal(createState.model, '');
  assert.equal(createState.effort, '');
  createState = handleScheduledTaskModelInput(
    createState,
    'antigravity',
    'agy-group-1',
    offlineSaved,
    {
      creating: true,
      sessionMode: 'new-archive',
      catalog: agyOnline,
    },
  );
  assert.equal(createState.model, 'agy-group-1');
  assert.equal(createState.effort, 'high');

  // Edit saved A/high -> change model to flash (both offline and online) clears stale high
  const editSavedState = {
    model: 'agy-group-1',
    effort: 'high',
    modelSource: 'saved',
    effortSource: 'saved',
  };
  const editToFlashOffline = handleScheduledTaskModelInput(
    editSavedState,
    'antigravity',
    'flash',
    offlineSaved,
    { creating: false, sessionMode: 'new-archive', catalog: offlineCatalog },
  );
  assert.equal(editToFlashOffline.model, 'flash');
  assert.equal(editToFlashOffline.effort, '');

  const editToFlashOnline = handleScheduledTaskModelInput(
    { ...editSavedState, effortSource: 'manual' },
    'antigravity',
    'flash',
    offlineSaved,
    { creating: false, sessionMode: 'new-archive', catalog: agyOnline },
  );
  assert.equal(editToFlashOnline.model, 'flash');
  assert.equal(editToFlashOnline.effort, '');

  // Pre-submit validation catches missing/unsupported effort on known Antigravity catalog
  assert.ok(validateScheduledTaskModel('antigravity', 'agy-group-1', '', agyOnline));
  assert.ok(validateScheduledTaskModel('antigravity', 'flash', 'high', agyOnline));
  assert.ok(validateScheduledTaskModel('antigravity', '', 'high', agyOnline));
  assert.equal(validateScheduledTaskModel('antigravity', 'agy-group-1', 'high', agyOnline), null);
  assert.equal(validateScheduledTaskModel('antigravity', 'flash', '', agyOnline), null);

  // 5. ScheduledTaskEngine.updateTask & CLI schedule update transition checks
  const schedDir = makeTempPrivateDir('sched-r2-');
  const cliConfigDir = makeTempPrivateDir('sched-cli-r2-');
  const certDir = makeTempPrivateDir('sched-cert-r2-');
  const cert = makeSelfSignedCert(certDir, 'Sched-R2-Host');
  const hostId = 'host-sched-r2';
  const deviceToken = `ahd_${randomBytes(16).toString('hex')}`;

  const engine = new ScheduledTaskEngine({
    directory: schedDir,
    hostId,
    hostName: 'SchedR2Box',
    dispatcher: {
      dispatch: async () => ({ state: 'running', threadId: 't-1' }),
    },
    autoStart: false,
  });

  // 5a. Existing reuse task with explicit A/high -> updating name or effort with --session-mode reuse preserves model!
  const reuseTask = engine.createTask({
    name: 'Existing Reuse',
    agent: 'antigravity',
    sessionMode: 'reuse',
    threadId: 'conv-reuse-1',
    model: 'agy-group-1',
    effort: 'high',
    schedule: { kind: 'interval', intervalMinutes: 30 },
    prompt: 'check',
  });
  // 5b. Existing new-archive task with A/high -> updating --model flash clears effort, updating --agent codex clears both
  const newTask = engine.createTask({
    name: 'New Archive Task',
    agent: 'antigravity',
    sessionMode: 'new-archive',
    model: 'agy-group-1',
    effort: 'high',
    schedule: { kind: 'interval', intervalMinutes: 30 },
    prompt: 'check',
  });

  const agyOps = new Map();
  const codexOps = new Map();
  const server = createHttpsServer({ cert: cert.cert, key: cert.key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (
        req.method === 'POST' &&
        url.pathname.startsWith('/v1/scheduled-tasks/') &&
        url.pathname.endsWith('/update')
      ) {
        const id = decodeURIComponent(
          url.pathname.slice('/v1/scheduled-tasks/'.length, -'/update'.length),
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(engine.updateTask(id, body)));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/scheduled-tasks/')) {
        const id = decodeURIComponent(url.pathname.slice('/v1/scheduled-tasks/'.length));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(engine.getTask(id)));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/antigravity') {
        const receipt = {
          operationId: body.operationId,
          action: body.action,
          conversationId: 'conv-agy-r2',
          state: 'accepted',
          acceptedAt: new Date().toISOString(),
          model: body.model,
          effort: body.effort,
        };
        agyOps.set(body.operationId, receipt);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(receipt));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/antigravity/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [{ id: 'flash', name: 'Flash', isDefault: true, supportedEfforts: [] }],
            effortModels: [
              {
                id: 'agy-group-1',
                name: 'AGY Group 1',
                defaultEffort: 'high',
                supportedEfforts: ['low', 'high'],
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/v1/antigravity') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            mode: 'machine-v2',
            ready: true,
            phase: 'idle',
            pending: 0,
            conversationId: 'conv-agy-r2',
            target: {
              agentId: 'antigravity',
              hostId,
              workspaceId: hostId,
              runtimeId: 'antigravity-sidecar',
            },
            capabilities: [
              'antigravity:desktop:v2',
              'antigravity:write:v3',
              'antigravity:effort:v1',
            ],
            operations: [...agyOps.values()],
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/v1/desktop/creations') {
        const op = {
          clientOperationId: body.clientOperationId,
          phase: 'confirmed',
          threadId: 'codex-thread-r2',
        };
        codexOps.set(body.clientOperationId, op);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(op));
        return;
      }
      if (
        req.method === 'GET' &&
        (url.pathname === '/v1/desktop/creations' ||
          url.pathname === '/v1/desktop/creation-receipts')
      ) {
        const opId = url.searchParams.get('id') ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(codexOps.get(opId) ?? { phase: 'confirmed', threadId: 'codex-thread-r2' }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `https://127.0.0.1:${server.address().port}`;

  try {
    const registry = new UnifiedPeerRegistry(cliConfigDir);
    registry.upsertPeer(
      {
        id: `codex:${hostId}`,
        agentId: 'codex',
        name: 'SchedR2Box',
        target: { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' },
        connectionMode: 'host-key',
        fingerprint: cert.fingerprint,
        trustedFingerprint: cert.fingerprint,
        certificateChanged: false,
        routes: [{ kind: 'manual', endpoint, active: true }],
        supportsAntigravity: true,
        capabilities: ['scheduled-tasks:v1', 'antigravity:desktop:v2'],
        authorizationStatus: 'authorized',
        authKind: 'device-token-v1',
        updatedAt: new Date().toISOString(),
      },
      { deviceToken },
    );

    // Re-stating --session-mode reuse with --name preserves A/high
    const u1 = await runCliJson(cliConfigDir, [
      'schedule',
      'update',
      '--peer',
      hostId,
      '--id',
      reuseTask.id,
      '--session-mode',
      'reuse',
      '--name',
      'Renamed Reuse',
    ]);
    assert.equal(u1.exitCode, 0);
    assert.equal(u1.json.task.model, 'agy-group-1');
    assert.equal(u1.json.task.effort, 'high');

    // Re-stating --session-mode reuse with --effort low preserves model A and updates effort -> low
    const u2 = await runCliJson(cliConfigDir, [
      'schedule',
      'update',
      '--peer',
      hostId,
      '--id',
      reuseTask.id,
      '--session-mode',
      'reuse',
      '--effort',
      'low',
    ]);
    assert.equal(u2.exitCode, 0);
    assert.equal(u2.json.task.model, 'agy-group-1');
    assert.equal(u2.json.task.effort, 'low');

    // Updating --model flash clears stale effort high
    const u3 = await runCliJson(cliConfigDir, [
      'schedule',
      'update',
      '--peer',
      hostId,
      '--id',
      newTask.id,
      '--model',
      'flash',
    ]);
    assert.equal(u3.exitCode, 0);
    assert.equal(u3.json.task.model, 'flash');
    assert.equal(u3.json.task.effort, null);

    // Updating --agent codex clears old model/effort
    engine.updateTask(newTask.id, { model: 'agy-group-1', effort: 'high' });
    const u4 = await runCliJson(cliConfigDir, [
      'schedule',
      'update',
      '--peer',
      hostId,
      '--id',
      newTask.id,
      '--agent',
      'codex',
    ]);
    assert.equal(u4.exitCode, 0);
    assert.equal(u4.json.task.agent, 'codex');
    assert.equal(u4.json.task.model, null);
    assert.equal(u4.json.task.effort, null);

    // 6. Lazy user-settings read on ledger hit + Antigravity explicit --effort conflict
    const settingsStore = new UserSettingsStore({ configDir: cliConfigDir });
    settingsStore.update({
      defaultModels: {
        antigravity: { model: 'agy-group-1', effort: 'high' },
        codex: { model: 'codex-default-1', effort: 'xhigh' },
      },
    });
    const agyOpId = randomUUID();
    const codexOpId = randomUUID();
    const agyCreate1 = await runCliJson(cliConfigDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      agyOpId,
      '--text',
      'hello agy r2',
    ]);
    assert.equal(agyCreate1.exitCode, 0, agyCreate1.raw);

    const codexCreate1 = await runCliJson(cliConfigDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      codexOpId,
      '--text',
      'hello codex r2',
    ]);
    assert.equal(codexCreate1.exitCode, 0);

    // Antigravity retry with ONLY explicit --effort low (no --model) -> OPERATION_ID_CONFLICT (not INVALID_ARGUMENT!)
    const agyConflict = await runCliJson(cliConfigDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      agyOpId,
      '--effort',
      'low',
      '--text',
      'hello agy r2',
    ]);
    assert.notEqual(agyConflict.exitCode, 0);
    assert.equal(agyConflict.json.error, 'OPERATION_ID_CONFLICT');

    // Corrupt user-settings-v1.json -> existing operation-id re-entry STILL succeeds without INVALID_USER_SETTINGS!
    writeFileSync(join(cliConfigDir, USER_SETTINGS_FILENAME), '{corrupted-json', { mode: 0o600 });
    const agyReentry = await runCliJson(cliConfigDir, [
      'antigravity',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      agyOpId,
      '--text',
      'hello agy r2',
    ]);
    assert.equal(agyReentry.exitCode, 0);
    assert.equal(agyReentry.json.reusedExisting, true);

    const codexReentry = await runCliJson(cliConfigDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      codexOpId,
      '--text',
      'hello codex r2',
    ]);
    assert.equal(codexReentry.exitCode, 0);
    assert.equal(codexReentry.json.reusedExisting, true);

    // Brand new operation-id STILL strictly rejects corrupted user-settings-v1.json!
    const freshFail = await runCliJson(cliConfigDir, [
      'codex',
      'create',
      '--peer',
      hostId,
      '--operation-id',
      randomUUID(),
      '--text',
      'fresh op',
    ]);
    assert.notEqual(freshFail.exitCode, 0);
    assert.equal(freshFail.json.error, 'INVALID_USER_SETTINGS');
  } finally {
    await new Promise((r) => server.close(r));
    engine.close?.();
    rmSync(schedDir, { recursive: true, force: true });
    rmSync(cliConfigDir, { recursive: true, force: true });
    rmSync(certDir, { recursive: true, force: true });
  }
});
