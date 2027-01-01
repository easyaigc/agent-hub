import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { createHash, generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import {
  canonicalReleaseManifestBytes,
  readSwapLockOwner,
  SWAP_LOCK_FILENAME_SUFFIX,
} from '../packages/service-runtime/dist/index.js';
import {
  HostDesktopUpdater,
  DESKTOP_UPDATE_TRANSACTION_FILENAME,
} from '../apps/host-desktop/dist/main/updater.js';
import {
  handoffFailure,
  handoffWindowsUpdate,
} from '../apps/host-desktop/dist/main/windows-update-handoff.js';

function fixture(t, mode = 'normal') {
  const root = mkdtempSync(join(tmpdir(), 'manager-handoff-'));
  const helper = join(
    root,
    'app-0.1.40',
    'resources',
    'windows-native',
    'agent-hub-win-helper.exe',
  );
  mkdirSync(dirname(helper), { recursive: true });
  writeFileSync(helper, 'signed bundled helper');
  const original = childProcess.spawn;
  const prior = process.resourcesPath;
  process.resourcesPath = dirname(dirname(helper));
  t.after(() => {
    if (prior === undefined) delete process.resourcesPath;
    else process.resourcesPath = prior;
    childProcess.spawn = original;
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  });
  const updatesDir = join(root, 'desktop-updates');
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockPath = txPath + SWAP_LOCK_FILENAME_SUFFIX;
  const bytes = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]);
  const filename = 'Agent-Hub-Host-Manager-0.1.41-win32-x64-Setup.exe';
  const asset = {
    id: 'win32-x64-setup',
    platform: 'win32',
    arch: 'x64',
    kind: 'setup-exe',
    filename,
    url: 'https://example.test/' + filename,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    signatureIdentity: 'test publisher',
    sizeBytes: bytes.length,
  };
  const setup = join(updatesDir, 'cache', filename);
  const payload = {
    version: 1,
    tag: 'v0.1.41',
    channel: 'stable',
    sequence: 42,
    minSecurityVersion: '0.1.0',
    appVersion: '0.1.41',
    publishedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    frozenInputs: {
      mainCommit: 'a'.repeat(40),
      pnpmLockSha256: 'b'.repeat(64),
      hostConnectZipSha256: 'c'.repeat(64),
    },
    compatibility: { minHostProtocolVersion: '0.1', supportedOs: ['win32-x64'] },
    releaseNotes: 'test',
    assets: [asset],
  };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signed = {
    payload,
    algorithm: 'ed25519',
    keyId: 'test',
    signatureBase64: sign(null, canonicalReleaseManifestBytes(payload), privateKey).toString(
      'base64',
    ),
  };
  const events = [];
  const options = {
    currentVersion: '0.1.40',
    channel: 'stable',
    stateDir: root,
    platform: 'win32',
    arch: 'x64',
    windowsLocalAppDataDir: root,
    allowedHostnames: ['example.test'],
    feedUrl: 'https://example.test/feed.json',
    trustAnchors: [
      { keyId: 'test', publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) },
    ],
    loadManifestOverride: async () => signed,
    requestAppQuit: () => events.push('quit'),
  };
  const updater = new HostDesktopUpdater(options);
  writeFileSync(setup, bytes);
  updater.verifyWindowsAuthenticodeSignature = async (file) => {
    if (file === setup) {
      events.push('verify-setup');
      return;
    }
    assert.equal(dirname(file), dirname(setup));
    assert.deepEqual(readFileSync(file), readFileSync(helper));
    events.push('verify-helper');
    if (mode === 'tamper') writeFileSync(file, 'changed');
    if (mode === 'bad-signer') throw new Error('wrong signer');
  };
  childProcess.spawn = (file, args, opts) => {
    if (file === '/usr/bin/perl') return original(file, args, opts);
    assert.equal(dirname(file), dirname(setup));
    assert.match(basename(file), /^win-handoff-[a-f0-9-]+\.exe$/);
    assert.deepEqual(args, ['update-handoff']);
    assert.equal(opts.cwd, updatesDir);
    assert.equal(opts.detached, true);
    events.push('helper');
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      pid: 123456,
      unref() {},
    });
    child.stdin.on('data', (buf) => {
      if (buf.toString() === 'GO\n') {
        events.push('go');
        return;
      }
      const input = JSON.parse(buf.toString());
      const owner = readSwapLockOwner(lockPath);
      assert.equal(owner.pid, child.pid);
      assert.equal(input.parentPid, process.pid);
      assert.equal(input.lockToken, owner.lockToken);
      assert.equal(input.transactionId, owner.transactionId);
      assert.equal(input.sha256, asset.sha256);
      assert.equal(input.publisher, asset.signatureIdentity);
      assert.equal(input.size, bytes.length);
      if (mode === 'silent') return;
      if (mode === 'exit') {
        child.emit('exit', 1);
        return;
      }
      if (mode === 'replaced')
        writeFileSync(lockPath, JSON.stringify({ ...owner, lockToken: 'other-transaction' }));
      child.stdout.write('REA');
      setImmediate(() =>
        child.stdout.write('DY ' + (mode === 'wrong' ? randomUUID() : input.transactionId) + '\n'),
      );
    });
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  syncBuiltinESMExports();
  return { root, updater, options, events, txPath, lockPath, updatesDir, setup, asset, helper };
}

test('signed cached setup is not spawned by manager, lock is handed off before quit, only target boot confirms success', async (t) => {
  const { updater, events, lockPath, txPath, setup, options } = fixture(t);
  const cached = await updater.checkForUpdates();
  assert.equal(cached.status, 'downloaded', cached.errorMessage);
  const result = updater.installDownloadedUpdate();
  await assert.rejects(updater.installDownloadedUpdate(), { code: 'UPDATE_BUSY' });
  const outcome = await result;
  assert.equal(
    outcome.accepted,
    true,
    JSON.stringify([events, outcome.state.errorCode, outcome.state.errorMessage]),
  );
  assert.deepEqual(events, [
    'verify-setup',
    'verify-setup',
    'verify-helper',
    'helper',
    'go',
    'quit',
  ]);
  assert.equal(readSwapLockOwner(lockPath).pid, 123456);
  assert.equal(JSON.parse(readFileSync(txPath)).stage, 'installer-launch-requested');
  assert(existsSync(setup));
  rmSync(lockPath);
  const newer = new HostDesktopUpdater({ ...options, currentVersion: '0.1.41' });
  assert.equal(newer.getState().reconciledNotice?.outcome, 'succeeded');
  assert(!existsSync(setup));
});
for (const mode of ['bad-signer', 'tamper', 'wrong', 'exit', 'replaced']) {
  test('handoff refused without quitting or deleting verified cache: ' + mode, async (t) => {
    const { updater, events, setup, lockPath } = fixture(t, mode);
    const state = await updater.checkForUpdates();
    assert.equal(state.status, 'downloaded', state.errorMessage);
    assert.equal((await updater.installDownloadedUpdate()).accepted, false);
    assert(!events.includes('quit') && !events.includes('go'));
    assert(existsSync(setup));
    if (mode === 'replaced')
      assert.equal(readSwapLockOwner(lockPath)?.lockToken, 'other-transaction');
    else assert(!existsSync(lockPath));
  });
}
test('timeout waiting for READY is bounded and sends no commit', async (t) => {
  const { asset, helper, updatesDir, lockPath, events } = fixture(t, 'silent');
  const transactionId = randomUUID();
  const lockToken = 'test';
  writeFileSync(
    lockPath,
    JSON.stringify({
      transactionId,
      lockToken,
      pid: process.pid,
      phase: 'init',
      assetFilename: asset.filename,
    }),
  );
  await assert.rejects(
    handoffWindowsUpdate(
      {
        asset,
        helper,
        updatesDir,
        lockPath,
        transactionId,
        lockToken,
        expiresMs: Date.now() + 60000,
        verifyHelper: async () => {},
        checkPolicy: () => {},
      },
      80,
    ),
    { code: 'WIN_HANDOFF_FAILED' },
  );
  assert.deepEqual(events, ['helper']);
});
test('failure receipt is scoped to the active transaction and retry re-verifies the same cache', async (t) => {
  const { updater, setup, updatesDir, txPath, lockPath, options } = fixture(t);
  await updater.checkForUpdates();
  assert.equal((await updater.installDownloadedUpdate()).accepted, true);
  const { transactionId } = JSON.parse(readFileSync(txPath));
  const receipt = join(updatesDir, 'windows-handoff-error.json');
  writeFileSync(receipt, JSON.stringify({ transactionId, code: 'WIN_HANDOFF_TIMEOUT' }));
  assert.equal(handoffFailure(updatesDir, randomUUID()), undefined);
  rmSync(lockPath);
  const old = new HostDesktopUpdater(options);
  const notice = old.getState().reconciledNotice;
  assert.equal(notice.outcome, 'failed');
  assert.equal(notice.reasonCode, 'WIN_HANDOFF_TIMEOUT');
  assert(existsSync(setup));
  let verified = 0;
  old.verifyWindowsAuthenticodeSignature = async () => {
    verified++;
  };
  assert.equal((await old.checkForUpdates()).status, 'downloaded');
  assert.equal(verified, 1);
});

test('only recognized Host stages become visible, never stderr, paths, or raw task data', async () => {
  const { windowsSyncProgress } = await import('../apps/host-desktop/dist/main/managed-runtime.js');
  for (const stage of [
    'verify',
    'publish',
    'reconcile',
    'prepare',
    'apply',
    'switch',
    'health',
    'confirm',
  ])
    assert.ok(windowsSyncProgress('AH_SYNC:' + stage));
  for (const line of [
    'AH_SYNC:health /path',
    'AH_SYNC:other',
    'AH_SYNC:constructor',
    'arbitrary',
    'AH_SYNC:__proto__',
  ])
    assert.equal(windowsSyncProgress(line), undefined);
});
