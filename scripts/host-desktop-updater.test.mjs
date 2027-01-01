import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import {
  inspectHostInstallation,
  inspectWindowsScheduledTaskAsync,
} from '../packages/service-runtime/dist/host-lifecycle.js';
import {
  acquireSwapMutexAsync,
  canonicalReleaseManifestBytes,
  compareSemver,
  DESKTOP_UPDATE_CACHE_DIRNAME,
  isSafeAssetArchiveFilename,
  reconcileDesktopUpdateTransaction,
  selectAutoUpdateAsset,
  SWAP_LOCK_FILENAME_SUFFIX,
  SWAP_MUTEX_FILENAME_SUFFIX,
  verifySignedReleaseManifest,
} from '../packages/service-runtime/dist/release-manifest.js';
import { HostDesktopServiceController } from '../apps/host-desktop/dist/main/service-controller.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { handleWindowsSquirrelEvents } from '../apps/host-desktop/dist/main/squirrel-events.js';
import {
  buildMacOsSwapHelperScript,
  DESKTOP_UPDATE_TRANSACTION_FILENAME,
  EXPECTED_MACOS_BUNDLE_ID,
  HostDesktopUpdater,
  inspectMacOsInstallEnvironment,
  recoverInterruptedMacOsSwap,
} from '../apps/host-desktop/dist/main/updater.js';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function generateLocalTlsCert(dir) {
  const keyPath = join(dir, 'server-key.pem');
  const certPath = join(dir, 'server-cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '2',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  };
}

function buildManifestPayload({
  appVersion = '0.1.1',
  tag = `v${appVersion}`,
  channel = 'stable',
  sequence = 5,
  releaseNotes = '测试自动更新版本',
  expiresAt = new Date(Date.now() + 86_400_000).toISOString(),
  assets,
}) {
  return {
    version: 1,
    tag,
    channel,
    sequence,
    minSecurityVersion: '0.1.0',
    appVersion,
    publishedAt: new Date().toISOString(),
    expiresAt,
    frozenInputs: {
      mainCommit: 'bdc0752b5438386e97c3ed95d525ee3798784167',
      pnpmLockSha256: '1'.repeat(64),
      hostConnectZipSha256: '2'.repeat(64),
    },
    compatibility: {
      minHostProtocolVersion: '1',
      supportedOs: ['darwin-arm64', 'win32-x64'],
    },
    releaseNotes,
    assets,
  };
}

function createSignedManifest(payload, keyId, privateKey) {
  const canonical = canonicalReleaseManifestBytes(payload);
  const sig = sign(null, canonical, privateKey).toString('base64');
  return {
    keyId,
    algorithm: 'ed25519',
    payload,
    signatureBase64: sig,
  };
}

function createMockMacAppZip(
  workDir,
  {
    bundleId = EXPECTED_MACOS_BUNDLE_ID,
    version = '0.1.1',
    omitVersion = false,
    omitExecutable = false,
    appName = 'Agent Hub Host Manager.app',
  },
) {
  const stageDir = join(workDir, `zip-src-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const appPath = join(stageDir, appName);
  const contentsDir = join(appPath, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  mkdirSync(macosDir, { recursive: true });
  const versionXml = omitVersion
    ? ''
    : `  <key>CFBundleShortVersionString</key>\n  <string>${version}</string>\n`;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${bundleId}</string>
  <key>CFBundleExecutable</key>
  <string>AgentHubHostManager</string>
${versionXml}</dict>
</plist>
`;
  writeFileSync(join(contentsDir, 'Info.plist'), plist, 'utf8');
  if (!omitExecutable) {
    const execPath = join(macosDir, 'AgentHubHostManager');
    writeFileSync(execPath, `#!/bin/sh\necho "v${version}"\n`, { mode: 0o755 });
    chmodSync(execPath, 0o755);
  }
  writeFileSync(join(contentsDir, 'payload.bin'), Buffer.alloc(64 * 1024, 0x42));

  const zipPath = join(workDir, `update-${version}-${Math.random().toString(16).slice(2)}.zip`);
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, zipPath], {
    stdio: 'ignore',
  });
  const buf = readFileSync(zipPath);
  rmSync(stageDir, { recursive: true, force: true });
  return { zipPath, buf, sha: sha256(buf) };
}

async function startTestReleaseServer(tls, routes) {
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const urlPath = req.url ?? '/';
    const handler = routes.get(urlPath);
    if (!handler) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    handler(req, res);
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    server,
    baseUrl: `https://127.0.0.1:${port}`,
    close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
  };
}

test('Windows manager isolates Authenticode and scheduled tasks from legacy helper overrides', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ah-win-verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, 'resources');
  const bundled = join(resources, 'windows-native', 'agent-hub-win-helper.exe');
  const legacy = join(root, 'private-state.exe');
  const external = join(root, 'agent-hub-win-helper.exe');
  mkdirSync(join(resources, 'windows-native'), { recursive: true });
  for (const path of [bundled, legacy, external]) writeFileSync(path, 'fixture');

  const bytes = Buffer.from('fixture setup');
  const tls = generateLocalTlsCert(root);
  const server = await startTestReleaseServer(
    tls,
    new Map([['/Setup.exe', (_req, res) => res.end(bytes)]]),
  );
  t.after(() => server.close());
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const asset = {
    id: 'win-exe',
    platform: 'win32',
    arch: 'x64',
    kind: 'setup-exe',
    filename: 'Setup.exe',
    url: server.baseUrl + '/Setup.exe',
    sizeBytes: bytes.length,
    sha256: sha256(bytes),
    signatureIdentity: '测试发布者',
  };
  const manifest = createSignedManifest(
    buildManifestPayload({ assets: [asset] }),
    'test',
    privateKey,
  );
  const valid = { Status: 'Valid', SimpleName: asset.signatureIdentity };
  const nativeFailure = Object.assign(new Error('private data'), {
    code: 1,
    stderr: 'UNSAFE_WINDOWS_PRIVATE_STATE:ArgumentException\n' + legacy + ' secret-value',
  });
  const calls = [];
  let nativeReply;
  let psReply;
  const original = { execFile: childProcess.execFile, execFileSync: childProcess.execFileSync };
  const oldResources = process.resourcesPath;
  const oldHelper = process.env.AGENT_HUB_WINDOWS_HELPER_EXE;
  t.after(() => {
    Object.assign(childProcess, original);
    syncBuiltinESMExports();
    if (oldResources === undefined) delete process.resourcesPath;
    else process.resourcesPath = oldResources;
    if (oldHelper === undefined) delete process.env.AGENT_HUB_WINDOWS_HELPER_EXE;
    else process.env.AGENT_HUB_WINDOWS_HELPER_EXE = oldHelper;
  });
  process.resourcesPath = resources;
  process.env.AGENT_HUB_WINDOWS_HELPER_EXE = legacy;
  const taskQuery = (file, args) => {
    calls.push([file, args]);
    if (file !== bundled) throw nativeFailure;
    return '{"installed":true,"running":true,"enabled":true}';
  };
  childProcess.execFileSync = taskQuery;
  childProcess.execFile = (file, args, _options, callback) => callback(null, taskQuery(file, args));
  childProcess.execFile[promisify.custom] = async (file, args, options) => {
    calls.push([file, args, options]);
    if (file === bundled) return { stdout: await nativeReply(options) };
    if (file.endsWith('powershell.exe')) {
      return { stdout: Buffer.from(JSON.stringify(await psReply())).toString('base64') };
    }
    throw nativeFailure;
  };
  syncBuiltinESMExports();

  let updater;
  let stateDir;
  t.beforeEach(() => {
    calls.length = 0;
    process.env.AGENT_HUB_WINDOWS_HELPER_EXE = legacy;
    nativeReply = () => JSON.stringify(valid);
    psReply = () => ({ ...valid, SignatureType: 'Authenticode' });
    stateDir = mkdtempSync(join(root, 'state-'));
    updater = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir,
      platform: 'win32',
      arch: 'x64',
      requireSignedBundle: true,
      windowsLocalAppDataDir: root,
      trustAnchors: [
        {
          keyId: 'test',
          publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        },
      ],
      loadManifestOverride: async () => manifest,
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
    });
  });
  const download = async () => {
    assert.equal((await updater.checkForUpdates()).status, 'available');
    return updater.downloadUpdate();
  };
  const log = () =>
    readFileSync(join(stateDir, 'desktop-updates', 'update-diagnostics.log'), 'utf8');

  await t.test('both task inspection paths run only the packaged task-query', async () => {
    const name = 'fixture';
    const snapshot = inspectHostInstallation({
      stateDir,
      homeDir: root,
      platform: 'win32',
      windowsTaskName: name,
    });
    assert.equal(snapshot.loginAutostartRegistered, true);
    assert.equal((await inspectWindowsScheduledTaskAsync(name)).running, true);
    assert.deepEqual(calls, [
      [bundled, ['task-query', name]],
      [bundled, ['task-query', name]],
    ]);
  });
  await t.test(
    'download, cache reuse and pre-launch recheck ignore even a matching external basename',
    async () => {
      assert.equal((await download()).installReady, true);
      assert.match(log(), /已忽略 AGENT_HUB_WINDOWS_HELPER_EXE/);
      assert.ok(!log().includes(root));
      process.env.AGENT_HUB_WINDOWS_HELPER_EXE = external;
      assert.equal((await updater.checkForUpdates()).installReady, true);
      nativeReply = () => JSON.stringify({ ...valid, SimpleName: 'other' });
      const result = await updater.installDownloadedUpdate();
      assert.equal(result.accepted, false);
      assert.equal(result.state.errorCode, 'AUTHENTICODE_IDENTITY_MISMATCH');
      assert.deepEqual(
        calls.map(([file, args]) => [file, args[0]]),
        Array(3).fill([bundled, 'verify-authenticode']),
      );
    },
  );
  await t.test(
    'native command failure uses system PowerShell and records only safe diagnostics',
    async () => {
      nativeReply = () => {
        throw nativeFailure;
      };
      assert.equal((await download()).installReady, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[0][0], bundled);
      assert.match(calls[1][0], /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
      assert.match(calls[1][1].at(-1), /Get-AuthenticodeSignature -LiteralPath/);
      assert.equal(calls[1][2].env.AGENT_HUB_VERIFY_SETUP_PATH, calls[0][1][1]);
      assert.ok(!calls[1][1].at(-1).includes(root));
      assert.match(log(), /exit=1.*UNSAFE_WINDOWS_PRIVATE_STATE:ArgumentException/);
      assert.match(log(), /PowerShell/);
      assert.doesNotMatch(log(), /secret-value|private data|ah-win-verify-/);
    },
  );
  await t.test('native trust rejection never tries a more permissive verifier', async () => {
    nativeReply = () => JSON.stringify({ Status: 'HashMismatch' });
    assert.equal((await download()).errorCode, 'AUTHENTICODE_INVALID');
    assert.equal(calls.length, 1);
  });
  await t.test('a nonzero exit cannot override an explicit native rejection', async () => {
    nativeReply = () => {
      throw Object.assign(new Error(), { code: 1, stdout: '{"Status":"Revoked"}' });
    };
    assert.equal((await download()).errorCode, 'AUTHENTICODE_INVALID');
    assert.equal(calls.length, 1);
  });
  await t.test(
    'unsupported command usage and timeout both recover via an independent check',
    async () => {
      nativeReply = () => 'USAGE: agent-hub-win-helper <serve|--version>';
      assert.equal((await download()).installReady, true);
      nativeReply = () => {
        throw Object.assign(new Error(), { killed: true });
      };
      assert.equal((await updater.checkForUpdates()).installReady, true);
      assert.match(log(), /timeout/);
      assert.equal(calls.filter(([file]) => file.endsWith('powershell.exe')).length, 2);
    },
  );
  await t.test('malformed native output cannot be treated as a valid verdict', async () => {
    nativeReply = () => '{broken';
    assert.equal((await download()).errorCode, 'AUTHENTICODE_CHECK_FAILED');
    assert.equal(calls.length, 1);
  });
  await t.test('cancellation during native verification does not launch PowerShell', async () => {
    nativeReply = ({ signal }) => {
      void updater.cancelDownload();
      signal.throwIfAborted();
    };
    assert.equal((await download()).status, 'available');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], bundled);
  });
  rmSync(bundled);
  await t.test(
    'a linked helper is skipped even if its target has the expected name',
    { skip: process.platform === 'win32' },
    async () => {
      symlinkSync(external, bundled);
      try {
        assert.equal((await download()).installReady, true);
        assert.equal(calls.length, 1);
        assert.match(calls[0][0], /powershell\.exe$/i);
      } finally {
        rmSync(bundled);
      }
    },
  );
  for (const [reason, reply, errorCode] of [
    ['untrusted', { Status: 'NotTrusted' }, 'AUTHENTICODE_INVALID'],
    ['catalog', { ...valid, SignatureType: 'Catalog' }, 'AUTHENTICODE_INVALID'],
    [
      'wrong signer',
      { Status: 'Valid', SignatureType: 'Authenticode', Subject: 'CN=other' },
      'AUTHENTICODE_IDENTITY_MISMATCH',
    ],
    ['no verdict', {}, 'AUTHENTICODE_CHECK_FAILED'],
    ['execution failure', nativeFailure, 'AUTHENTICODE_CHECK_FAILED'],
  ]) {
    await t.test('missing bundle rejects PowerShell ' + reason, async () => {
      psReply = () => {
        if (reply instanceof Error) throw reply;
        return reply;
      };
      const state = await download();
      assert.equal(state.installReady, false);
      assert.equal(state.errorCode, errorCode);
      assert.equal(calls.length, 1);
      assert.match(calls[0][0], /powershell\.exe$/i);
      assert.doesNotMatch(log(), /secret-value|private data|ah-win-verify-/);
    });
  }
});

test('compareSemver & selectAutoUpdateAsset strictly separate macOS darwin-zip from DMG manual fallback', () => {
  assert.equal(compareSemver('0.1.1', '0.1.0'), 1);
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('0.1.0-beta.1', '0.1.0'), -1);
  assert.equal(compareSemver('v1.2.0', '1.1.9'), 1);

  const dmgOnlyPayload = buildManifestPayload({
    appVersion: '0.1.1',
    assets: [
      {
        id: 'mac-dmg',
        platform: 'darwin',
        arch: 'arm64',
        kind: 'dmg',
        filename: 'app.dmg',
        url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.1/app.dmg',
        sizeBytes: 1000,
        sha256: 'a'.repeat(64),
      },
    ],
  });
  // DMG-only release MUST NOT be selected as an auto-installable macOS update asset
  assert.equal(selectAutoUpdateAsset(dmgOnlyPayload, 'darwin', 'arm64').asset, null);
  assert.equal(
    selectAutoUpdateAsset(dmgOnlyPayload, 'darwin', 'arm64').manualFallbackAsset?.id,
    'mac-dmg',
  );

  const fullPayload = buildManifestPayload({
    appVersion: '0.1.1',
    assets: [
      ...dmgOnlyPayload.assets,
      {
        id: 'mac-zip',
        platform: 'darwin',
        arch: 'arm64',
        kind: 'darwin-zip',
        filename: 'app.zip',
        url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.1/app.zip',
        sizeBytes: 900,
        sha256: 'b'.repeat(64),
      },
      {
        id: 'win-exe',
        platform: 'win32',
        arch: 'x64',
        kind: 'setup-exe',
        filename: 'Setup.exe',
        url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.1/Setup.exe',
        sizeBytes: 1200,
        sha256: 'c'.repeat(64),
      },
    ],
  });
  assert.equal(selectAutoUpdateAsset(fullPayload, 'darwin', 'arm64').asset?.id, 'mac-zip');
  assert.equal(
    selectAutoUpdateAsset(fullPayload, 'darwin', 'arm64').manualFallbackAsset?.id,
    'mac-dmg',
  );
  assert.equal(selectAutoUpdateAsset(fullPayload, 'win32', 'x64').asset?.id, 'win-exe');
  assert.equal(selectAutoUpdateAsset(fullPayload, 'linux', 'x64').asset, null);
});

test('full local HTTPS auto-update E2E with real macOS .app ZIP, Host preservation, and .prev backup cleanup after boot reconcile', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ah-upd-e2e-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const tls = generateLocalTlsCert(workDir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const validZip = createMockMacAppZip(workDir, { version: '0.1.1' });

  const routes = new Map();
  let serverRef;
  routes.set('/manifest-v1.json', (_req, res) => {
    const manifestPayload = buildManifestPayload({
      appVersion: '0.1.1',
      sequence: 5,
      releaseNotes: '修复自动更新体验与局域网发现稳定性',
      assets: [
        {
          id: 'mac-arm64-zip',
          platform: 'darwin',
          arch: 'arm64',
          kind: 'darwin-zip',
          filename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
          url: `${serverRef.baseUrl}/assets/AgentHubHostManager-0.1.1-arm64.zip`,
          sizeBytes: validZip.buf.length,
          sha256: validZip.sha,
        },
        {
          id: 'mac-arm64-dmg',
          platform: 'darwin',
          arch: 'arm64',
          kind: 'dmg',
          filename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.dmg',
          url: `${serverRef.baseUrl}/assets/AgentHubHostManager-0.1.1-arm64.dmg`,
          sizeBytes: validZip.buf.length,
          sha256: validZip.sha,
        },
      ],
    });
    const signed = createSignedManifest(manifestPayload, 'release-key-2026', privateKey);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
    res.end(gzipSync(JSON.stringify(signed)));
  });
  let downloads = 0;
  routes.set('/assets/AgentHubHostManager-0.1.1-arm64.zip', (_req, res) => {
    downloads++;
    res.writeHead(200, { 'Content-Length': String(validZip.buf.length) });
    res.end(validZip.buf);
  });

  serverRef = await startTestReleaseServer(tls, routes);
  t.after(() => serverRef.close());

  const stateDir = join(workDir, 'state');
  mkdirSync(stateDir, { recursive: true });
  const appBundlePath = join(workDir, 'Agent Hub Host Manager.app');
  mkdirSync(join(appBundlePath, 'Contents'), { recursive: true });

  // Simulate independent Host state files that MUST NEVER be touched by desktop updates
  const privateConnectionsPath = join(stateDir, 'private-connections-v1.json');
  const revocationReceiptsPath = join(stateDir, 'revocation-receipts-v1.json');
  writeFileSync(privateConnectionsPath, '{"bindings":[{"id":"keep-me"}]}\n');
  writeFileSync(revocationReceiptsPath, '{"receipts":[{"id":"rev-1"}]}\n');

  let sharedSequence = 1;
  let installInvoked = false;
  let quitRequested = false;
  const seenStatuses = [];

  const updater = new HostDesktopUpdater({
    currentVersion: '0.1.0',
    channel: 'stable',
    stateDir,
    platform: 'darwin',
    arch: 'arm64',
    appBundlePath,
    feedUrl: `${serverRef.baseUrl}/manifest-v1.json`,
    trustAnchors: [{ keyId: 'release-key-2026', publicKeyPem }],
    allowedHostnames: ['127.0.0.1'],
    testCaCertPem: tls.cert,
    getMinAcceptedSequence: () => sharedSequence,
    onSequenceAdvanced: (seq) => {
      sharedSequence = seq;
    },
    onStateChanged: (s) => seenStatuses.push(s.status),
    getAvailableDiskBytes: () => 500 * 1024 * 1024,
    executeInstall: async (ctx) => {
      installInvoked = true;
      assert.equal(ctx.targetVersion, '0.1.1');
      assert.equal(existsSync(ctx.stagedFilePath), true);
      // Simulate apply-swap.sh preserving .prev backup until new version boots
      assert.ok(ctx.prevBackupPath);
      mkdirSync(ctx.prevBackupPath, { recursive: true });
      writeFileSync(join(ctx.prevBackupPath, 'old-marker.txt'), 'v0.1.0');
    },
    requestAppQuit: () => {
      quitRequested = true;
    },
  });

  const [downloaded, concurrent] = await Promise.all([
    updater.checkAndDownloadUpdate(),
    updater.checkAndDownloadUpdate(),
  ]);
  assert.equal(concurrent.status, 'downloaded');
  assert.equal(downloads, 1);
  assert.equal(downloaded.available?.deliveryMode, 'in_app');
  assert.equal(downloaded.available?.version, '0.1.1');
  assert.equal(sharedSequence, 5);
  assert.equal(installInvoked, false);
  assert.equal(quitRequested, false);
  assert.equal(downloaded.status, 'downloaded');
  assert.equal(downloaded.installReady, true);
  assert.equal(downloaded.stagedFileVerified, true);
  assert.equal(
    existsSync(
      join(
        stateDir,
        'desktop-updates',
        DESKTOP_UPDATE_CACHE_DIRNAME,
        'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
      ),
    ),
    true,
    'downloaded archive with spaces MUST be stored in isolated desktop-updates/cache/',
  );
  assert.equal(
    existsSync(join(stateDir, 'desktop-updates', 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip')),
    false,
    'archive MUST NOT be written directly into desktop-updates/ control directory',
  );
  assert.ok(seenStatuses.includes('downloading'));
  assert.ok(seenStatuses.includes('verifying'));

  // Re-checking reuses already-verified staged archive cleanly
  const rechecked = await updater.checkAndDownloadUpdate();
  assert.equal(downloads, 1);
  assert.equal(rechecked.status, 'downloaded');
  assert.equal(rechecked.stagedFileVerified, true);

  const installRes = await updater.installDownloadedUpdate();
  assert.equal(installRes.accepted, true);
  assert.equal(installInvoked, true);
  assert.equal(quitRequested, true);

  const txPath = join(stateDir, 'desktop-updates', DESKTOP_UPDATE_TRANSACTION_FILENAME);
  assert.equal(existsSync(txPath), true);
  const txBefore = JSON.parse(readFileSync(txPath, 'utf8'));
  assert.equal(txBefore.stage, 'installer-launch-requested');
  const prevBackupPath = txBefore.prevBackupPath;
  assert.ok(
    prevBackupPath?.startsWith(`${appBundlePath}.prev.`),
    'backup path must be bound to txId',
  );
  assert.equal(
    existsSync(prevBackupPath),
    true,
    '.prev backup MUST remain on disk until new app boots',
  );

  // Verify independent Host state files were completely untouched
  assert.equal(readFileSync(privateConnectionsPath, 'utf8'), '{"bindings":[{"id":"keep-me"}]}\n');
  assert.equal(readFileSync(revocationReceiptsPath, 'utf8'), '{"receipts":[{"id":"rev-1"}]}\n');

  // Startup reconciliation on new version v0.1.1 marks succeeded AND cleans up both staged archive and .prev backup
  const nextLaunchUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.1',
    channel: 'stable',
    stateDir,
    platform: 'darwin',
    arch: 'arm64',
    appBundlePath,
    feedUrl: `${serverRef.baseUrl}/manifest-v1.json`,
    trustAnchors: [{ keyId: 'release-key-2026', publicKeyPem }],
    allowedHostnames: ['127.0.0.1'],
    testCaCertPem: tls.cert,
  });
  const nextState = nextLaunchUpdater.getState();
  assert.equal(nextState.reconciledNotice?.outcome, 'succeeded');
  assert.equal(
    existsSync(
      join(
        stateDir,
        'desktop-updates',
        DESKTOP_UPDATE_CACHE_DIRNAME,
        'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
      ),
    ),
    false,
  );
  assert.equal(existsSync(prevBackupPath), false, '.prev backup cleaned after confirmed boot');

  // Startup reconciliation when version stayed v0.1.0 reports honest failure
  writeFileSync(txPath, JSON.stringify(txBefore, null, 2));
  const failedLaunchUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.0',
    channel: 'stable',
    stateDir,
    platform: 'darwin',
    arch: 'arm64',
    appBundlePath,
    feedUrl: `${serverRef.baseUrl}/manifest-v1.json`,
    trustAnchors: [{ keyId: 'release-key-2026', publicKeyPem }],
    allowedHostnames: ['127.0.0.1'],
    testCaCertPem: tls.cert,
  });
  assert.equal(failedLaunchUpdater.getState().reconciledNotice?.outcome, 'failed');
});

test('failure modes: untrusted redirect, replay invalidation, dual-volume disk preflight, bad archive/missing version/codesign policy, async cancel cleanup, staged tampering', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ah-upd-fail-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const tls = generateLocalTlsCert(workDir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const validZip = createMockMacAppZip(workDir, { version: '0.1.2' });
  const noVersionZip = createMockMacAppZip(workDir, { version: '0.1.2', omitVersion: true });
  const spoofZip = createMockMacAppZip(workDir, {
    bundleId: 'com.evil.spoofed.app',
    version: '0.1.2',
  });
  const fakeNonZipBytes = Buffer.alloc(64 * 1024, 0x55);
  const corruptBytes = Buffer.alloc(validZip.buf.length, 0x99);

  let mode = 'redirect-evil';
  let serverRef;
  const routes = new Map();
  routes.set('/manifest-v1.json', (_req, res) => {
    if (mode === 'http-500') {
      res.writeHead(500);
      res.end('internal error');
      return;
    }
    if (mode === 'redirect-evil') {
      res.writeHead(302, { Location: 'https://evil.example.com/manifest-v1.json' });
      res.end();
      return;
    }
    if (mode === 'unsupported-platform') {
      const signed = createSignedManifest(
        buildManifestPayload({
          appVersion: '0.1.2',
          sequence: 10,
          assets: [
            {
              id: 'win-exe',
              platform: 'win32',
              arch: 'x64',
              kind: 'setup-exe',
              filename: 'Setup.exe',
              url: `${serverRef.baseUrl}/assets/good.zip`,
              sizeBytes: validZip.buf.length,
              sha256: validZip.sha,
            },
          ],
        }),
        'k1',
        privateKey,
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signed));
      return;
    }
    if (mode === 'dmg-only') {
      const signed = createSignedManifest(
        buildManifestPayload({
          appVersion: '0.1.2',
          sequence: 10,
          assets: [
            {
              id: 'mac-dmg',
              platform: 'darwin',
              arch: 'arm64',
              kind: 'dmg',
              filename: 'AgentHub-0.1.2.dmg',
              url: `${serverRef.baseUrl}/assets/good.zip`,
              sizeBytes: validZip.buf.length,
              sha256: validZip.sha,
            },
          ],
        }),
        'k1',
        privateKey,
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signed));
      return;
    }

    const seq = mode === 'replay-downgrade' ? 3 : 10;
    const payloadInfo =
      mode === 'non-zip'
        ? {
            url: `${serverRef.baseUrl}/assets/nonzip.zip`,
            buf: fakeNonZipBytes,
            sha: sha256(fakeNonZipBytes),
          }
        : mode === 'no-version-zip'
          ? {
              url: `${serverRef.baseUrl}/assets/noversion.zip`,
              buf: noVersionZip.buf,
              sha: noVersionZip.sha,
            }
          : mode === 'spoof-zip'
            ? { url: `${serverRef.baseUrl}/assets/spoof.zip`, buf: spoofZip.buf, sha: spoofZip.sha }
            : mode === 'corrupt-download'
              ? {
                  url: `${serverRef.baseUrl}/assets/corrupt.zip`,
                  buf: validZip.buf,
                  sha: validZip.sha,
                }
              : mode === 'slow-cancel'
                ? {
                    url: `${serverRef.baseUrl}/assets/slow.zip`,
                    buf: validZip.buf,
                    sha: validZip.sha,
                  }
                : {
                    url: `${serverRef.baseUrl}/assets/good.zip`,
                    buf: validZip.buf,
                    sha: validZip.sha,
                  };

    const signed = createSignedManifest(
      buildManifestPayload({
        appVersion: '0.1.2',
        sequence: seq,
        releaseNotes: 'failure mode check',
        assets: [
          {
            id: 'mac-zip',
            platform: 'darwin',
            arch: 'arm64',
            kind: 'darwin-zip',
            filename: 'AgentHub-0.1.2.zip',
            url: payloadInfo.url,
            sizeBytes: payloadInfo.buf.length,
            sha256: payloadInfo.sha,
          },
        ],
      }),
      'k1',
      privateKey,
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(signed));
  });
  routes.set('/assets/corrupt.zip', (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(corruptBytes.length) });
    res.end(corruptBytes);
  });
  routes.set('/assets/good.zip', (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(validZip.buf.length) });
    res.end(validZip.buf);
  });
  routes.set('/assets/nonzip.zip', (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(fakeNonZipBytes.length) });
    res.end(fakeNonZipBytes);
  });
  routes.set('/assets/noversion.zip', (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(noVersionZip.buf.length) });
    res.end(noVersionZip.buf);
  });
  routes.set('/assets/spoof.zip', (_req, res) => {
    res.writeHead(200, { 'Content-Length': String(spoofZip.buf.length) });
    res.end(spoofZip.buf);
  });
  routes.set('/assets/slow.zip', (_req, res) => {
    const firstChunk = Math.max(16, Math.floor(validZip.buf.length / 2));
    res.writeHead(200, { 'Content-Length': String(validZip.buf.length) });
    res.write(validZip.buf.subarray(0, firstChunk));
    const timer = setTimeout(() => {
      if (!res.writableEnded) res.end(validZip.buf.subarray(firstChunk));
    }, 5_000);
    res.on('close', () => clearTimeout(timer));
  });

  serverRef = await startTestReleaseServer(tls, routes);
  t.after(() => serverRef.close());

  const appTargetPath = join(workDir, 'apps-dir', 'Agent Hub Host Manager.app');
  mkdirSync(join(appTargetPath, 'Contents'), { recursive: true });

  const makeUpdater = (extra = {}) =>
    new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: join(workDir, `state-${Math.random().toString(16).slice(2)}`),
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: appTargetPath,
      feedUrl: `${serverRef.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      minAcceptedSequence: 5,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
      ...extra,
    });

  // 1. Untrusted HTTPS redirect rejected with errorKind = 'trust'
  mode = 'redirect-evil';
  const sRedirect = await makeUpdater().checkForUpdates();
  assert.equal(sRedirect.status, 'error');
  assert.equal(sRedirect.errorCode, 'UNTRUSTED_UPDATE_URL');
  assert.equal(sRedirect.errorKind, 'trust');

  // 2. HTTP 500 error handled cleanly with errorKind = 'transient'
  mode = 'http-500';
  const s500 = await makeUpdater().checkForUpdates();
  assert.equal(s500.status, 'error');
  assert.equal(s500.errorCode, 'HTTP_500');
  assert.equal(s500.errorKind, 'transient');

  // 3. Anti-replay downgrade invalidates any previously cached verified manifest!
  mode = 'good';
  const replayUpdater = makeUpdater();
  assert.equal((await replayUpdater.checkForUpdates()).status, 'available');
  assert.ok(replayUpdater.getVerifiedManifest());
  mode = 'replay-downgrade';
  const sReplay = await replayUpdater.checkForUpdates();
  assert.equal(sReplay.status, 'error');
  assert.equal(sReplay.errorCode, 'REPLAY_DOWNGRADE');
  assert.equal(sReplay.errorKind, 'trust');
  assert.equal(
    replayUpdater.getVerifiedManifest(),
    null,
    'Trust failure must invalidate cached manifest',
  );
  assert.equal(sReplay.available, undefined);

  // 4. Discovery-stage deliveryMode: unsupported_platform vs manual_only (DMG-only)
  mode = 'unsupported-platform';
  const sUnsupported = await makeUpdater().checkForUpdates();
  assert.equal(sUnsupported.status, 'available');
  assert.equal(sUnsupported.available?.deliveryMode, 'unsupported_platform');

  mode = 'dmg-only';
  const sDmgOnly = await makeUpdater().checkForUpdates();
  assert.equal(sDmgOnly.status, 'available');
  assert.equal(sDmgOnly.available?.deliveryMode, 'manual_only');
  assert.ok(sDmgOnly.installBlockedReason);

  // 5. Dual-volume disk space preflight (download volume ok, target app volume low)
  mode = 'good';
  const targetLowDiskUpdater = makeUpdater({
    getAvailableDiskBytes: (dir) =>
      dir.includes('apps-dir') ? 20 * 1024 * 1024 : 500 * 1024 * 1024,
  });
  assert.equal((await targetLowDiskUpdater.checkForUpdates()).status, 'available');
  const sTargetLow = await targetLowDiskUpdater.downloadUpdate();
  assert.equal(sTargetLow.status, 'error');
  assert.equal(sTargetLow.errorCode, 'INSUFFICIENT_TARGET_DISK_SPACE');

  // 6. Real macOS archive verification BEFORE enabling downloaded/installReady:
  if (process.platform === 'darwin') {
    // 6a. Fake non-ZIP bytes rejected as INVALID_ARCHIVE
    mode = 'non-zip';
    const nonZipUpd = makeUpdater();
    await nonZipUpd.checkForUpdates();
    const sNonZip = await nonZipUpd.downloadUpdate();
    assert.equal(sNonZip.status, 'error');
    assert.equal(sNonZip.errorCode, 'INVALID_ARCHIVE');
    assert.equal(sNonZip.installReady, false);

    // 6b. Missing CFBundleShortVersionString rejected as VERSION_MISMATCH
    mode = 'no-version-zip';
    const noVerUpd = makeUpdater();
    await noVerUpd.checkForUpdates();
    const sNoVer = await noVerUpd.downloadUpdate();
    assert.equal(sNoVer.status, 'error');
    assert.equal(sNoVer.errorCode, 'VERSION_MISMATCH');

    // 6c. Spoofed Bundle ID rejected as BUNDLE_ID_MISMATCH BEFORE installReady
    mode = 'spoof-zip';
    const spoofUpd = makeUpdater();
    await spoofUpd.checkForUpdates();
    const sSpoof = await spoofUpd.downloadUpdate();
    assert.equal(sSpoof.status, 'error');
    assert.equal(sSpoof.errorCode, 'BUNDLE_ID_MISMATCH');

    // 6d. Production mode (requireSignedBundle: true) rejects manifest lacking signatureIdentity
    mode = 'good';
    const prodSigUpd = makeUpdater({ requireSignedBundle: true });
    await prodSigUpd.checkForUpdates();
    const sProdSig = await prodSigUpd.downloadUpdate();
    assert.equal(sProdSig.status, 'error');
    assert.equal(sProdSig.errorCode, 'SIGNATURE_IDENTITY_REQUIRED');
  }

  // 7. Corrupted download SHA-256 mismatch deletes ALL .part files
  mode = 'corrupt-download';
  const corruptStateDir = join(workDir, 'state-corrupt');
  const corruptUpdater = makeUpdater({ stateDir: corruptStateDir });
  assert.equal((await corruptUpdater.checkForUpdates()).status, 'available');
  const sCorrupt = await corruptUpdater.downloadUpdate();
  assert.equal(sCorrupt.status, 'error');
  assert.equal(sCorrupt.errorCode, 'ASSET_INTEGRITY_MISMATCH');
  const corruptParts = [
    ...readdirSync(join(corruptStateDir, 'desktop-updates')),
    ...(existsSync(join(corruptStateDir, 'desktop-updates', DESKTOP_UPDATE_CACHE_DIRNAME))
      ? readdirSync(join(corruptStateDir, 'desktop-updates', DESKTOP_UPDATE_CACHE_DIRNAME))
      : []),
  ].filter((f) => f.includes('.part'));
  assert.deepEqual(corruptParts, []);

  // 8. Async cancelDownload() waits for stream close & verifies zero leftover .part files
  mode = 'slow-cancel';
  const cancelStateDir = join(workDir, 'state-cancel');
  const cancelUpdater = makeUpdater({ stateDir: cancelStateDir });
  assert.equal((await cancelUpdater.checkForUpdates()).status, 'available');
  const dlPromise = cancelUpdater.downloadUpdate();
  await new Promise((r) => setTimeout(r, 100));
  const sCanceled = await cancelUpdater.cancelDownload();
  await dlPromise;
  assert.equal(sCanceled.status, 'available');
  const leftoverParts = [
    ...readdirSync(join(cancelStateDir, 'desktop-updates')),
    ...(existsSync(join(cancelStateDir, 'desktop-updates', DESKTOP_UPDATE_CACHE_DIRNAME))
      ? readdirSync(join(cancelStateDir, 'desktop-updates', DESKTOP_UPDATE_CACHE_DIRNAME))
      : []),
  ].filter((f) => f.includes('.part'));
  assert.deepEqual(leftoverParts, []);

  mode = 'good';
  const verifying = Promise.withResolvers();
  const finishVerification = Promise.withResolvers();
  const verifyCancelStateDir = join(workDir, 'state-cancel-verification');
  const verifyCancelUpdater = makeUpdater({
    stateDir: verifyCancelStateDir,
    verifyStagedPackageOverride: async () => {
      verifying.resolve();
      await finishVerification.promise;
    },
  });
  assert.equal((await verifyCancelUpdater.checkForUpdates()).status, 'available');
  const verifyingDownload = verifyCancelUpdater.downloadUpdate();
  await verifying.promise;
  const cancelVerification = verifyCancelUpdater.cancelDownload();
  finishVerification.resolve();
  const [downloadOutcome, cancelOutcome] = await Promise.all([
    verifyingDownload,
    cancelVerification,
  ]);
  assert.equal(downloadOutcome.status, 'available');
  assert.equal(cancelOutcome.installReady, false);
  assert.deepEqual(
    readdirSync(join(verifyCancelStateDir, 'desktop-updates', DESKTOP_UPDATE_CACHE_DIRNAME)),
    [],
  );

  // 9. Staged file tampered between download and install is rejected before launch
  mode = 'good';
  const tamperStateDir = join(workDir, 'state-tamper');
  const tamperUpdater = makeUpdater({
    stateDir: tamperStateDir,
    executeInstall: async () => {
      throw new Error('should never execute install on tampered archive');
    },
  });
  await tamperUpdater.checkForUpdates();
  assert.equal((await tamperUpdater.downloadUpdate()).status, 'downloaded');
  writeFileSync(
    join(tamperStateDir, 'desktop-updates', DESKTOP_UPDATE_CACHE_DIRNAME, 'AgentHub-0.1.2.zip'),
    'tampered!',
  );
  const sTamper = await tamperUpdater.installDownloadedUpdate();
  assert.equal(sTamper.accepted, false);
  assert.equal(sTamper.state.errorCode, 'STAGED_FILE_MODIFIED');
});

test('macOS App Translocation & actual read-only mount detection (allows writable /Volumes SSD)', () => {
  const transloc = inspectMacOsInstallEnvironment(
    '/private/var/folders/xx/yy/T/AppTranslocation/ABC123/d/Agent Hub Host Manager.app',
    'darwin',
  );
  assert.equal(transloc.canInstallInPlace, false);
  assert.equal(transloc.code, 'MACOS_APP_TRANSLOCATED');

  const workDir = mkdtempSync(join(tmpdir(), 'ah-mount-check-'));
  try {
    const appPath = join(workDir, 'Agent Hub Host Manager.app');
    const roRes = inspectMacOsInstallEnvironment(appPath, 'darwin', {
      checkReadOnlyMount: () => true,
      checkDirWritable: () => true,
    });
    assert.equal(roRes.canInstallInPlace, false);
    assert.equal(roRes.code, 'MACOS_READ_ONLY_VOLUME');

    const rwRes = inspectMacOsInstallEnvironment(appPath, 'darwin', {
      checkReadOnlyMount: () => false,
      checkDirWritable: () => true,
    });
    assert.equal(rwRes.canInstallInPlace, true);

    const noWriteRes = inspectMacOsInstallEnvironment(appPath, 'darwin', {
      checkReadOnlyMount: () => false,
      checkDirWritable: () => false,
    });
    assert.equal(noWriteRes.canInstallInPlace, false);
    assert.equal(noWriteRes.code, 'MACOS_DIR_NOT_WRITABLE');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Windows Squirrel events manage only shell shortcuts and propagate non-zero exit codes', () => {
  const calls = [];
  const baseExec =
    'C:\\Users\\demo\\AppData\\Local\\AgentHubHostManager\\app-0.1.0\\AgentHubHostManager.exe';

  let companionHookCalls = 0;
  const installRes = handleWindowsSquirrelEvents({
    platform: 'win32',
    argv: [baseExec, '--squirrel-install'],
    execPath: baseExec,
    spawnUpdateExe: (exe, args) => {
      calls.push({ exe, args });
      return { status: 0 };
    },
    onInstallOrUpdate: () => {
      companionHookCalls += 1;
    },
  });
  assert.equal(installRes.handled, true);
  assert.equal(installRes.exitCode, 0);
  assert.equal(companionHookCalls, 1);
  assert.deepEqual(calls[0]?.args, ['--createShortcut', 'AgentHubHostManager.exe']);

  const uninstallRes = handleWindowsSquirrelEvents({
    platform: 'win32',
    argv: [baseExec, '--squirrel-uninstall'],
    execPath: baseExec,
    spawnUpdateExe: (exe, args) => {
      calls.push({ exe, args });
      return { status: 0 };
    },
    onInstallOrUpdate: () => {
      companionHookCalls += 1;
    },
  });
  assert.equal(uninstallRes.handled, true);
  assert.equal(uninstallRes.exitCode, 0);
  assert.equal(companionHookCalls, 1);
  assert.deepEqual(calls[1]?.args, ['--removeShortcut', 'AgentHubHostManager.exe']);

  // Non-zero exit code from Update.exe is propagated rather than silently ignored, and skips post-hook
  const failRes = handleWindowsSquirrelEvents({
    platform: 'win32',
    argv: [baseExec, '--squirrel-updated'],
    execPath: baseExec,
    spawnUpdateExe: () => ({ status: 5 }),
    onInstallOrUpdate: () => {
      companionHookCalls += 1;
    },
  });
  assert.equal(failRes.handled, true);
  assert.equal(failRes.exitCode, 5);
  assert.equal(companionHookCalls, 1);
  assert.ok(failRes.errorMessage);
});

test('security invariants: manifest minSecurityVersion enforcement, missing executable rejection, fail-closed openTrustedReleaseUrl, and REAL macOS swap + early-crash rollback', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ah-upd-hardening-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // 1. Signed manifest whose own minSecurityVersion (0.2.0) exceeds appVersion (0.1.1) MUST be rejected
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const oldSecPayload = buildManifestPayload({
    appVersion: '0.1.1',
    sequence: 5,
    assets: [],
  });
  oldSecPayload.minSecurityVersion = '0.2.0';
  const signedOldSec = createSignedManifest(oldSecPayload, 'k1', privateKey);
  assert.throws(
    () =>
      verifySignedReleaseManifest(signedOldSec, {
        trustAnchors: [{ keyId: 'k1', publicKeyPem }],
        expectedChannel: 'stable',
        minAcceptedSequence: 1,
      }),
    (err) => err.code === 'SECURITY_VERSION_TOO_OLD',
  );

  // 2. openTrustedReleaseUrl fails closed when no verified manifest is loaded (empty allowedTrustedUrls)
  const store = new DesktopManagerStore(join(workDir, 'store'));
  const controller = new HostDesktopServiceController(store, {
    hostStateDir: join(workDir, 'host-state'),
    allowTestOverrides: false,
  });
  await assert.rejects(
    () =>
      controller.openTrustedReleaseUrl(
        'https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.0/index.html',
      ),
    /不在当前已验签发布清单范围内/,
  );

  // 3. Real macOS missing-executable rejection & real apply-swap.sh success + early-crash rollback!
  if (process.platform === 'darwin') {
    const tls = generateLocalTlsCert(workDir);
    const noExecZip = createMockMacAppZip(workDir, { version: '0.1.2', omitExecutable: true });
    let serverRef;
    const routes = new Map();
    routes.set('/manifest-v1.json', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          createSignedManifest(
            buildManifestPayload({
              appVersion: '0.1.2',
              sequence: 20,
              assets: [
                {
                  id: 'mac-zip',
                  platform: 'darwin',
                  arch: 'arm64',
                  kind: 'darwin-zip',
                  filename: 'noexec.zip',
                  url: `${serverRef.baseUrl}/assets/noexec.zip`,
                  sizeBytes: noExecZip.buf.length,
                  sha256: noExecZip.sha,
                },
              ],
            }),
            'k1',
            privateKey,
          ),
        ),
      );
    });
    routes.set('/assets/noexec.zip', (_req, res) => {
      res.writeHead(200, { 'Content-Length': String(noExecZip.buf.length) });
      res.end(noExecZip.buf);
    });
    serverRef = await startTestReleaseServer(tls, routes);
    t.after(() => serverRef.close());

    const noExecUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: join(workDir, 'state-noexec'),
      platform: 'darwin',
      arch: 'arm64',
      feedUrl: `${serverRef.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
    });
    await noExecUpd.checkForUpdates();
    const sNoExec = await noExecUpd.downloadUpdate();
    assert.equal(sNoExec.status, 'error');
    assert.equal(sNoExec.errorCode, 'MISSING_EXECUTABLE');

    // 4a. Execute REAL apply-swap.sh happy path (new app writes ready-${txId}.json -> single-owner helper commits "succeeded")
    const swapDirOk = join(workDir, 'swap-ok');
    const targetAppOk = join(swapDirOk, 'Agent Hub Host Manager.app');
    const stageOk = join(swapDirOk, '.stage-ok');
    const newAppOk = join(stageOk, 'Agent Hub Host Manager.app');
    const prevOk = `${targetAppOk}.prev`;
    const txPathOk = join(swapDirOk, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    mkdirSync(join(targetAppOk, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(targetAppOk, 'Contents', 'version.txt'), '0.1.0');
    writeFileSync(
      txPathOk,
      JSON.stringify({ version: 1, transactionId: 'tx-ok-1', stage: 'installer-launch-requested' }),
    );
    mkdirSync(join(newAppOk, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(newAppOk, 'Contents', 'version.txt'), '0.1.1');
    const newBinOk = join(newAppOk, 'Contents', 'MacOS', 'AgentHubHostManager');
    writeFileSync(
      newBinOk,
      `#!/bin/sh\necho '{"transactionId":"'"$2"'","version":"0.1.1"}' > "$1"\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(newBinOk, 0o755);
    const scriptOk = join(stageOk, 'apply-swap.sh');
    writeFileSync(scriptOk, buildMacOsSwapHelperScript(), { mode: 0o700 });
    const resOk = spawnSync(
      '/bin/sh',
      [
        scriptOk,
        '0',
        targetAppOk,
        newAppOk,
        prevOk,
        stageOk,
        txPathOk,
        'tx-ok-1',
        'exec',
        '20',
        '0.1.1',
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(resOk.status, 0);
    assert.equal(readFileSync(join(targetAppOk, 'Contents', 'version.txt'), 'utf8'), '0.1.1');
    assert.equal(JSON.parse(readFileSync(txPathOk, 'utf8')).stage, 'succeeded');
    assert.equal(
      existsSync(prevOk),
      false,
      'single-owner swap helper deletes .prev ONLY after structured plutil readiness confirmation',
    );

    // 4b. Execute REAL apply-swap.sh timeout rollback WITH lingering hung process (must terminate process & restore .prev)
    const swapDirFail = join(workDir, 'swap-fail');
    const targetAppFail = join(swapDirFail, 'Agent Hub Host Manager.app');
    const stageFail = join(swapDirFail, '.stage-fail');
    const newAppFail = join(stageFail, 'Agent Hub Host Manager.app');
    const prevFail = `${targetAppFail}.prev`;
    const txPathFail = join(swapDirFail, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    mkdirSync(join(targetAppFail, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(targetAppFail, 'Contents', 'version.txt'), '0.1.0');
    writeFileSync(
      txPathFail,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-fail-1',
        stage: 'installer-launch-requested',
      }),
    );
    mkdirSync(join(newAppFail, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(newAppFail, 'Contents', 'version.txt'), '0.1.1-broken');
    const newBinFail = join(newAppFail, 'Contents', 'MacOS', 'AgentHubHostManager');
    // Simulates hung new process staying alive WITHOUT writing ready file
    writeFileSync(newBinFail, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    chmodSync(newBinFail, 0o755);
    const scriptFail = join(stageFail, 'apply-swap.sh');
    writeFileSync(scriptFail, buildMacOsSwapHelperScript(), { mode: 0o700 });
    const resFail = spawnSync(
      '/bin/sh',
      [
        scriptFail,
        '0',
        targetAppFail,
        newAppFail,
        prevFail,
        stageFail,
        txPathFail,
        'tx-fail-1',
        'exec',
        '4',
        '0.1.1',
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(resFail.status, 1, 'unconfirmed boot must exit non-zero after rollback');
    assert.equal(
      readFileSync(join(targetAppFail, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0',
      'apply-swap.sh MUST terminate lingering process & automatically roll back .prev -> .app',
    );
    assert.equal(JSON.parse(readFileSync(txPathFail, 'utf8')).stage, 'failed');
    assert.equal(existsSync(prevFail), false);

    // 4d. Mid-swap SIGKILL interruption recovery via standalone zero-dependency recover-swap.sh OUTSIDE .app (no env vars, no repo required!)
    const crashStateRoot = join(workDir, 'swap-crash-state');
    const crashUpdater = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: crashStateRoot,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.ok(crashUpdater.getState());
    const crashDir = join(crashStateRoot, 'desktop-updates');
    const standaloneRecoverySh = join(crashDir, 'recover-swap.sh');
    assert.equal(
      existsSync(standaloneRecoverySh),
      true,
      'standalone recover-swap.sh must be provisioned outside .app',
    );
    const crashTarget = join(crashStateRoot, 'Agent Hub Host Manager.app');
    const crashPrev = `${crashTarget}.prev.tx-crash-1`;
    mkdirSync(join(crashPrev, 'Contents'), { recursive: true });
    writeFileSync(join(crashPrev, 'Contents', 'version.txt'), '0.1.0-preserved');
    const crashTxPath = join(crashDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      crashTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-crash-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: crashTarget,
        prevBackupPath: crashPrev,
      }),
    );
    const crashLockFile = `${crashTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
    writeFileSync(
      crashLockFile,
      JSON.stringify({
        pid: 999999,
        lockToken: 'dead-tok-1',
        transactionId: 'tx-crash-1',
        phase: 'swapping',
        target: crashTarget,
        prev: crashPrev,
        stage: join(crashStateRoot, '.agent-hub-update-tx-crash-1'),
      }),
    );
    // Run standalone shell recovery script from /tmp with NO repo CWD and NO env overrides!
    const shRecover = spawnSync('/bin/sh', [standaloneRecoverySh], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(shRecover.status, 0);
    const recovered = JSON.parse(shRecover.stdout);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.restoredPrev, true);
    assert.equal(
      readFileSync(join(crashTarget, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-preserved',
    );
    assert.equal(existsSync(crashLockFile), false);
    assert.equal(JSON.parse(readFileSync(crashTxPath, 'utf8')).stage, 'failed');
    // Confirm idempotent no-op afterwards
    assert.equal(recoverInterruptedMacOsSwap(crashDir).recovered, false);

    // 4e. recover-swap.sh ALSO restores .prev when an unconfirmed new .app was already moved onto target
    const crashPrev2 = `${crashTarget}.prev.tx-crash-2`;
    mkdirSync(join(crashPrev2, 'Contents'), { recursive: true });
    writeFileSync(join(crashPrev2, 'Contents', 'version.txt'), '0.1.0-restored-from-unconfirmed');
    writeFileSync(join(crashTarget, 'Contents', 'version.txt'), '0.1.1-unconfirmed');
    writeFileSync(
      crashTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-crash-2',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: crashTarget,
        prevBackupPath: crashPrev2,
      }),
    );
    writeFileSync(
      crashLockFile,
      JSON.stringify({
        pid: 999999,
        lockToken: 'dead-tok-2',
        transactionId: 'tx-crash-2',
        phase: 'swapping',
        target: crashTarget,
        prev: crashPrev2,
        stage: join(crashStateRoot, '.agent-hub-update-tx-crash-2'),
      }),
    );
    const shRecover2 = spawnSync('/bin/sh', [standaloneRecoverySh], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(shRecover2.status, 0);
    assert.equal(JSON.parse(shRecover2.stdout).restoredPrev, true);
    assert.equal(
      readFileSync(join(crashTarget, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-restored-from-unconfirmed',
    );
    assert.equal(existsSync(crashLockFile), false);

    // 4f. Standalone Host CLI recover-desktop-update runs cleanly with NO HOST_AGENT_STATE_DIR (no TDZ, no GUI import)
    const cliDefault = spawnSync(
      process.execPath,
      ['scripts/desktop-service.mjs', 'recover-desktop-update'],
      {
        env: { PATH: process.env.PATH, HOME: join(workDir, 'fake-home') },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.equal(cliDefault.status, 0);
    assert.equal(JSON.parse(cliDefault.stdout).recovered, false);

    // 4g. Exact Mach-O comm matching with spaces, parentheses, AND literal backslash (`\`) in path
    // + unrelated process carrying path in argv! Assert BOTH target PID exited (ESRCH) AND unrelated PID alive!
    const parenRoot = join(workDir, 'paren\\recover (1)');
    const parenTarget = join(parenRoot, 'My (1)\\dir.app');
    const parenPrev = `${parenTarget}.prev.tx-paren-1`;
    const parenUpdatesDir = join(parenRoot, 'desktop-updates');
    mkdirSync(join(parenTarget, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(parenPrev, 'Contents'), { recursive: true });
    mkdirSync(parenUpdatesDir, { recursive: true });
    writeFileSync(join(parenPrev, 'Contents', 'version.txt'), '0.1.0-paren-prev');
    const machoBin = join(parenTarget, 'Contents', 'MacOS', 'AgentHubHostManager');
    copyFileSync('/bin/sleep', machoBin);
    chmodSync(machoBin, 0o755);
    execFileSync('/usr/bin/codesign', ['-s', '-', '--force', machoBin], { stdio: 'ignore' });
    const runningBundleProc = spawn(machoBin, ['30'], { stdio: 'ignore' });
    const unrelatedArgProc = spawn('/bin/sh', ['-c', 'sleep 30', '_', machoBin], {
      stdio: 'ignore',
    });
    t.after(() => {
      try {
        runningBundleProc.kill('SIGKILL');
      } catch {
        /* ignore already exited */
      }
      try {
        unrelatedArgProc.kill('SIGKILL');
      } catch {
        /* ignore already exited */
      }
    });
    await new Promise((r) => setTimeout(r, 150));
    const parenTxPath = join(parenUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      parenTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-paren-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: parenTarget,
        prevBackupPath: parenPrev,
      }),
    );
    writeFileSync(
      `${parenTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'dead-paren-1',
        transactionId: 'tx-paren-1',
        phase: 'swapping',
        target: parenTarget,
        prev: parenPrev,
        stage: '',
      }),
    );
    const parenRec = recoverInterruptedMacOsSwap(parenUpdatesDir);
    assert.equal(parenRec.recovered, true);
    assert.equal(parenRec.restoredPrev, true);
    assert.equal(
      readFileSync(join(parenTarget, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-paren-prev',
    );
    // Explicitly assert target Mach-O PID actually exited (ESRCH) AND unrelated argv process stayed alive!
    await new Promise((r) => setTimeout(r, 50));
    assert.throws(() => process.kill(runningBundleProc.pid, 0), { code: 'ESRCH' });
    assert.doesNotThrow(() => process.kill(unrelatedArgProc.pid, 0));

    // Also test standalone POSIX recover-swap.sh on the exact same Mach-O + backslash + parentheses + unrelated argv scenario!
    const parenUpdater = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: parenRoot,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.ok(parenUpdater.getState());
    const parenShScript = join(parenUpdatesDir, 'recover-swap.sh');
    const parenPrev2 = `${parenTarget}.prev.tx-paren-2`;
    mkdirSync(join(parenPrev2, 'Contents'), { recursive: true });
    writeFileSync(join(parenPrev2, 'Contents', 'version.txt'), '0.1.0-paren-prev-sh');
    mkdirSync(join(parenTarget, 'Contents', 'MacOS'), { recursive: true });
    copyFileSync('/bin/sleep', machoBin);
    chmodSync(machoBin, 0o755);
    execFileSync('/usr/bin/codesign', ['-s', '-', '--force', machoBin], { stdio: 'ignore' });
    const runningBundleProc2 = spawn(machoBin, ['30'], { stdio: 'ignore' });
    t.after(() => {
      try {
        runningBundleProc2.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    });
    await new Promise((r) => setTimeout(r, 150));
    writeFileSync(
      parenTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-paren-2',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: parenTarget,
        prevBackupPath: parenPrev2,
      }),
    );
    writeFileSync(
      `${parenTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'dead-paren-2',
        transactionId: 'tx-paren-2',
        phase: 'swapping',
        target: parenTarget,
        prev: parenPrev2,
        stage: '',
      }),
    );
    const parenShRes = spawnSync('/bin/sh', [parenShScript], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(parenShRes.status, 0, parenShRes.stderr);
    assert.equal(JSON.parse(parenShRes.stdout).restoredPrev, true);
    assert.equal(
      readFileSync(join(parenTarget, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-paren-prev-sh',
    );
    // Explicitly assert target Mach-O PID #2 actually exited (ESRCH) AND unrelated argv process stayed alive!
    await new Promise((r) => setTimeout(r, 50));
    assert.throws(() => process.kill(runningBundleProc2.pid, 0), { code: 'ESRCH' });
    assert.doesNotThrow(() => process.kill(unrelatedArgProc.pid, 0));
    unrelatedArgProc.kill('SIGKILL');

    // 4h. Aborted pre-swap init lock WITH pre-existing leftover .prev on disk:
    // BOTH CLI and Shell recovery MUST preserve BOTH current running .app AND old .prev without restoring old backup!
    const initStateRoot = join(workDir, 'init-crash-state');
    const initUpdater = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: initStateRoot,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.ok(initUpdater.getState());
    const initUpdatesDir = join(initStateRoot, 'desktop-updates');
    const initShScript = join(initUpdatesDir, 'recover-swap.sh');
    const initTargetApp = join(initStateRoot, 'Agent Hub Host Manager.app');
    const initOldPrev = `${initTargetApp}.prev`;
    mkdirSync(join(initTargetApp, 'Contents'), { recursive: true });
    mkdirSync(join(initOldPrev, 'Contents'), { recursive: true });
    writeFileSync(join(initTargetApp, 'Contents', 'version.txt'), '0.1.0-current-live');
    writeFileSync(join(initOldPrev, 'Contents', 'version.txt'), '0.0.9-stale-old-prev');
    const initTxPath = join(initUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      initTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'older-tx-keep',
        stage: 'succeeded',
        fromVersion: '0.0.9',
        targetVersion: '0.1.0',
        assetFilename: 'AgentHub-0.1.0.zip',
      }),
    );
    const initLockFile = `${initTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
    writeFileSync(
      initLockFile,
      JSON.stringify({
        pid: 999999,
        lockToken: 'init-crash-tok',
        transactionId: 'aborted-init-tx',
        phase: 'init',
        target: initTargetApp,
        prev: initOldPrev,
        stage: '',
      }),
    );
    const initRec = recoverInterruptedMacOsSwap(initUpdatesDir);
    assert.equal(initRec.recovered, true);
    assert.equal(initRec.restoredPrev, false);
    assert.equal(existsSync(initLockFile), false);
    assert.equal(
      readFileSync(join(initTargetApp, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-current-live',
    );
    assert.equal(
      readFileSync(join(initOldPrev, 'Contents', 'version.txt'), 'utf8'),
      '0.0.9-stale-old-prev',
    );
    assert.equal(JSON.parse(readFileSync(initTxPath, 'utf8')).transactionId, 'older-tx-keep');
    // Same check via standalone recover-swap.sh!
    writeFileSync(
      initLockFile,
      JSON.stringify({
        pid: 999999,
        lockToken: 'init-crash-tok-sh',
        transactionId: 'aborted-init-tx-2',
        phase: 'init',
        target: initTargetApp,
        prev: initOldPrev,
        stage: '',
      }),
    );
    const initShRes = spawnSync('/bin/sh', [initShScript], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(initShRes.status, 0, initShRes.stderr);
    assert.equal(JSON.parse(initShRes.stdout).recovered, true);
    assert.equal(JSON.parse(initShRes.stdout).restoredPrev, false);
    assert.equal(
      readFileSync(join(initTargetApp, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-current-live',
    );
    assert.equal(
      readFileSync(join(initOldPrev, 'Contents', 'version.txt'), 'utf8'),
      '0.0.9-stale-old-prev',
    );

    // 4i. Kernel flock(2) concurrent recovery serialization:
    // (a) While kernel mutex is held, recoverInterruptedMacOsSwap returns RECOVERY_IN_PROGRESS;
    // (b) Two concurrent recover-swap.sh processes racing on the EXACT same dead swap-lock.json:
    //     EXACTLY ONE wins and restores .prev, the other exits cleanly without touching files!
    const raceRoot = join(workDir, 'race-recover-root');
    const raceUpdater = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: raceRoot,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.ok(raceUpdater.getState());
    const raceUpdatesDir = join(raceRoot, 'desktop-updates');
    const raceShScript = join(raceUpdatesDir, 'recover-swap.sh');
    const raceTarget = join(raceRoot, 'Agent Hub Host Manager.app');
    const racePrev = `${raceTarget}.prev.tx-race-1`;
    mkdirSync(join(racePrev, 'Contents'), { recursive: true });
    writeFileSync(join(racePrev, 'Contents', 'version.txt'), '0.1.0-race-prev');
    const raceTxPath = join(raceUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      raceTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-race-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: raceTarget,
        prevBackupPath: racePrev,
      }),
    );
    const raceLockFile = `${raceTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
    writeFileSync(
      raceLockFile,
      JSON.stringify({
        pid: 999999,
        lockToken: 'race-tok-1',
        transactionId: 'tx-race-1',
        phase: 'swapping',
        target: raceTarget,
        prev: racePrev,
        stage: '',
      }),
    );
    const heldMutex = await acquireSwapMutexAsync(`${raceTxPath}${SWAP_MUTEX_FILENAME_SUFFIX}`);
    assert.ok(heldMutex, 'kernel flock mutex should be acquired');
    const blockedRec = recoverInterruptedMacOsSwap(raceUpdatesDir);
    assert.equal(blockedRec.recovered, false);
    assert.equal(blockedRec.reason, 'RECOVERY_IN_PROGRESS');
    heldMutex.release();
    await new Promise((r) => setTimeout(r, 80));

    // Now launch TWO concurrent recover-swap.sh processes at the exact same instant!
    const runShAsync = () =>
      new Promise((resolveProc) => {
        const p = spawn('/bin/sh', [raceShScript], {
          cwd: tmpdir(),
          env: { PATH: '/usr/bin:/bin' },
        });
        let out = '';
        p.stdout.setEncoding('utf8');
        p.stdout.on('data', (c) => {
          out += c;
        });
        p.once('exit', (code) => resolveProc({ code, json: JSON.parse(out.trim()) }));
      });
    const [r1, r2] = await Promise.all([runShAsync(), runShAsync()]);
    const winners = [r1, r2].filter(
      (r) => r.json.recovered === true && r.json.restoredPrev === true,
    );
    assert.equal(
      winners.length,
      1,
      `Expected EXACTLY ONE concurrent recovery winner, got: ${JSON.stringify([r1, r2])}`,
    );
    assert.equal(
      readFileSync(join(raceTarget, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-race-prev',
    );
    assert.equal(existsSync(raceLockFile), false);

    // 4m. Post-commit SIGKILL cleanup recovery + dead-helper-with-booted-new-version PID check!
    const postCommitRoot = join(workDir, 'post-commit-crash');
    const postCommitUpdates = join(postCommitRoot, 'desktop-updates');
    mkdirSync(postCommitUpdates, { recursive: true });
    const postCommitPrev = join(postCommitRoot, 'Agent Hub Host Manager.app.prev.tx-post-1');
    mkdirSync(join(postCommitPrev, 'Contents'), { recursive: true });
    const postCommitZip = join(postCommitUpdates, 'AgentHub-0.1.1.zip');
    writeFileSync(postCommitZip, 'leftover-zip');
    const postCommitTxPath = join(postCommitUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      postCommitTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-post-1',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: 'b'.repeat(64),
        expectedAppBundlePath: join(postCommitRoot, 'Agent Hub Host Manager.app'),
        prevBackupPath: postCommitPrev,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      `${postCommitTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'post-commit-dead-tok',
        transactionId: 'tx-post-1',
        phase: 'swapping',
        target: join(postCommitRoot, 'Agent Hub Host Manager.app'),
        prev: postCommitPrev,
        stage: '',
        assetFilename: 'AgentHub-0.1.1.zip',
      }),
    );
    const postCommitUpdater = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: postCommitRoot,
      platform: 'darwin',
      arch: 'arm64',
      deferReconciliation: true,
    });
    const postNotice = postCommitUpdater.reconcilePendingTransaction();
    assert.equal(postNotice?.outcome, 'succeeded');
    assert.equal(
      existsSync(postCommitPrev),
      false,
      'reconcile must finish cleaning leftover .prev on dead succeeded lock',
    );
    assert.equal(
      existsSync(postCommitZip),
      false,
      'reconcile must finish cleaning leftover ZIP on dead succeeded lock',
    );
    assert.equal(existsSync(`${postCommitTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`), false);

    // Dead helper while new version 0.1.1 ALREADY booted on installer-launch-requested:
    // MUST check dead PID FIRST, NOT write ready file, and IMMEDIATELY return recovery notice naming BOTH entrypoints!
    const deadNewRoot = join(workDir, 'dead-helper-new-booted');
    const deadNewUpdates = join(deadNewRoot, 'desktop-updates');
    mkdirSync(deadNewUpdates, { recursive: true });
    const deadNewTxPath = join(deadNewUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      deadNewTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-dead-new-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: 'c'.repeat(64),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      `${deadNewTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'dead-new-tok',
        transactionId: 'tx-dead-new-1',
        phase: 'swapping',
        target: join(deadNewRoot, 'Agent Hub Host Manager.app'),
        prev: join(deadNewRoot, 'Agent Hub Host Manager.app.prev.tx-dead-new-1'),
        stage: '',
      }),
    );
    const deadNewUpdater = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: deadNewRoot,
      platform: 'darwin',
      arch: 'arm64',
      deferReconciliation: true,
    });
    const deadNewNotice = deadNewUpdater.reconcilePendingTransaction();
    assert.equal(deadNewNotice?.outcome, 'outcome-unknown');
    assert.match(deadNewNotice?.message ?? '', /recover-swap\.sh/);
    assert.match(deadNewNotice?.message ?? '', /recover-desktop-update/);
    assert.equal(
      existsSync(join(deadNewUpdates, 'ready-tx-dead-new-1.json')),
      false,
      'MUST NOT write ready signal to a dead swap helper PID',
    );
    assert.equal(existsSync(`${deadNewTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`), true);

    // 4n. R12-P1 #1: Live helper gets ready signal AT MOST ONCE, fixed 4s deadline NEVER resets,
    // and live `recovering` phase NEVER receives ready signal!
    const liveHelperRoot = join(workDir, 'live-helper-deadline');
    const liveHelperUpdates = join(liveHelperRoot, 'desktop-updates');
    const liveTargetApp = join(liveHelperRoot, 'Agent Hub Host Manager.app');
    mkdirSync(liveHelperUpdates, { recursive: true });
    const liveTxPath = join(liveHelperUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      liveTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-live-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: 'd'.repeat(64),
        expectedAppBundlePath: liveTargetApp,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    // First test live `recovering`, missing `phase`, AND unknown `phase` owners: NONE may receive ready file!
    for (const badPhase of ['recovering', undefined, 'bogus-phase']) {
      writeFileSync(
        `${liveTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
        JSON.stringify({
          pid: process.pid,
          lockToken: `live-bad-tok-${String(badPhase)}`,
          transactionId: 'tx-live-1',
          ...(badPhase !== undefined ? { phase: badPhase } : {}),
          target: liveTargetApp,
          prev: '',
          stage: '',
        }),
      );
      const badPhaseUpd = new HostDesktopUpdater({
        currentVersion: '0.1.1',
        channel: 'stable',
        stateDir: liveHelperRoot,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: liveTargetApp,
        deferReconciliation: true,
      });
      assert.equal(badPhaseUpd.reconcilePendingTransaction(), undefined);
      assert.equal(
        existsSync(join(liveHelperUpdates, 'ready-tx-live-1.json')),
        false,
        `phase=${String(badPhase)} MUST NOT receive ready signal`,
      );
      badPhaseUpd.stopBackgroundChecks();
    }

    // Now test live `swapping` owner: writes ready ONCE, does NOT rewrite on subsequent polls, and times out after fixed 4s deadline!
    writeFileSync(
      `${liveTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: process.pid,
        lockToken: 'live-swap-tok',
        transactionId: 'tx-live-1',
        phase: 'swapping',
        target: liveTargetApp,
        prev: '',
        stage: '',
      }),
    );
    const liveSwapUpd = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: liveHelperRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: liveTargetApp,
      deferReconciliation: true,
    });
    assert.equal(liveSwapUpd.reconcilePendingTransaction(), undefined);
    const readyOncePath = join(liveHelperUpdates, 'ready-tx-live-1.json');
    assert.equal(
      existsSync(readyOncePath),
      true,
      'must write ready signal once for live swapping helper',
    );
    rmSync(readyOncePath, { force: true });
    assert.equal(liveSwapUpd.reconcilePendingTransaction(), undefined);
    assert.equal(
      existsSync(readyOncePath),
      false,
      'must NOT rewrite ready signal on repeated polls',
    );
    // Advance clock past 4s fixed deadline -> MUST return outcome-unknown recovery notice without resetting!
    const origDateNow = Date.now;
    try {
      Date.now = () => origDateNow() + 5_000;
      const timedOutNotice = liveSwapUpd.reconcilePendingTransaction();
      assert.equal(timedOutNotice?.outcome, 'outcome-unknown');
      assert.match(timedOutNotice?.message ?? '', /recover-swap\.sh/);
      assert.match(timedOutNotice?.message ?? '', /recover-desktop-update/);
    } finally {
      Date.now = origDateNow;
      liveSwapUpd.stopBackgroundChecks();
    }

    // 4o. R12-P1 #3: First-install dead `init` lock with NO tx file still surfaces recovery notice on startup!
    const orphanInitRoot = join(workDir, 'orphan-init-no-tx');
    const orphanInitUpdates = join(orphanInitRoot, 'desktop-updates');
    mkdirSync(orphanInitUpdates, { recursive: true });
    const orphanTxPath = join(orphanInitUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      `${orphanTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'orphan-init-tok',
        transactionId: 'tx-orphan-init',
        phase: 'init',
        target: join(orphanInitRoot, 'Agent Hub Host Manager.app'),
        prev: join(orphanInitRoot, 'Agent Hub Host Manager.app.prev.tx-orphan-init'),
        stage: '',
      }),
    );
    const orphanInitUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: orphanInitRoot,
      platform: 'darwin',
      arch: 'arm64',
      deferReconciliation: true,
    });
    const orphanNotice = orphanInitUpd.reconcilePendingTransaction();
    assert.equal(orphanNotice?.outcome, 'outcome-unknown');
    assert.match(orphanNotice?.message ?? '', /recover-swap\.sh/);
    assert.match(orphanNotice?.message ?? '', /recover-desktop-update/);
    assert.equal(recoverInterruptedMacOsSwap(orphanInitUpdates).recovered, true);
    assert.equal(existsSync(`${orphanTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`), false);

    // 4o-2. R13-P1 #3: Dead `init` lock alongside an OLD tx (BOTH acknowledged AND unacknowledged old `succeeded` tx)
    // MUST surface recovery notice and NEVER merge new lock paths into old tx cleanup or silently skip!
    for (const ackOld of [true, false]) {
      const mixRoot = join(workDir, `init-vs-old-tx-${ackOld ? 'ack' : 'unack'}`);
      const mixUpdates = join(mixRoot, 'desktop-updates');
      const mixNewStage = join(mixRoot, '.agent-hub-update-tx-new-aborted-init');
      mkdirSync(mixUpdates, { recursive: true });
      mkdirSync(mixNewStage, { recursive: true });
      const mixTxPath = join(mixUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      writeFileSync(
        mixTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-old-prev',
          stage: 'succeeded',
          fromVersion: '0.0.9',
          targetVersion: '0.1.0',
          assetFilename: 'AgentHub-0.1.0.zip',
          assetSha256: '1'.repeat(64),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...(ackOld ? { noticeAcknowledgedAt: new Date().toISOString() } : {}),
        }),
      );
      writeFileSync(
        `${mixTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
        JSON.stringify({
          pid: 999999,
          lockToken: 'mix-init-tok',
          transactionId: 'tx-new-aborted-init',
          phase: 'init',
          target: join(mixRoot, 'Agent Hub Host Manager.app'),
          prev: join(mixRoot, 'Agent Hub Host Manager.app.prev.tx-new-aborted-init'),
          stage: mixNewStage,
        }),
      );
      const mixUpd = new HostDesktopUpdater({
        currentVersion: '0.1.0',
        channel: 'stable',
        stateDir: mixRoot,
        platform: 'darwin',
        arch: 'arm64',
        deferReconciliation: true,
      });
      const mixNotice = mixUpd.reconcilePendingTransaction();
      assert.equal(mixNotice?.outcome, 'outcome-unknown');
      assert.match(mixNotice?.message ?? '', /recover-swap\.sh/);
      assert.match(mixNotice?.message ?? '', /recover-desktop-update/);
      assert.equal(
        existsSync(`${mixTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`),
        true,
        'must keep new init lock until recovered',
      );
      assert.equal(existsSync(mixNewStage), true, 'must not clean new init stage under old tx');
      assert.equal(JSON.parse(readFileSync(mixTxPath, 'utf8')).transactionId, 'tx-old-prev');
      mixUpd.stopBackgroundChecks();
    }

    // 4o-3. R13-P1 #1: Handoff window where swap-lock.json is already removed, tx=succeeded,
    // and .mutex is briefly still busy -> confirmAppReadyForReconciliation() keeps polling and auto-emits notice!
    const busyWinRoot = join(workDir, 'busy-mutex-handoff-window');
    const busyWinUpdates = join(busyWinRoot, 'desktop-updates');
    mkdirSync(busyWinUpdates, { recursive: true });
    const busyWinTxPath = join(busyWinUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      busyWinTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-busy-win-1',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: '2'.repeat(64),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    const busyWinMutex = await acquireSwapMutexAsync(
      `${busyWinTxPath}${SWAP_MUTEX_FILENAME_SUFFIX}`,
    );
    assert.ok(busyWinMutex);
    const busyWinUpd = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: busyWinRoot,
      platform: 'darwin',
      arch: 'arm64',
      deferReconciliation: true,
    });
    assert.equal(busyWinUpd.confirmAppReadyForReconciliation(), undefined);
    setTimeout(() => busyWinMutex.release(), 120);
    for (let i = 0; i < 20; i += 1) {
      if (busyWinUpd.getState().reconciledNotice?.outcome === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(
      busyWinUpd.getState().reconciledNotice?.outcome,
      'succeeded',
      'busy .mutex handoff MUST keep polling and automatically emit succeeded notice once released',
    );
    busyWinUpd.stopBackgroundChecks();

    // 4o-4. R14-P1 #1 & #2:
    // (a) Child process inheriting AH_SWAP_MUTEX_HELD (even with parent AH_SWAP_MUTEX_PID) CANNOT bypass flock(2)!
    // (b) Crossing the 4s deadline between clock reads (3999ms -> 4000ms) MUST immediately return timeout notice (no silent drop)!
    const inhRoot = join(workDir, 'inherited-env-and-clock-boundary');
    const inhUpdates = join(inhRoot, 'desktop-updates');
    mkdirSync(inhUpdates, { recursive: true });
    const inhTxPath = join(inhUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      inhTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-inh-1',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: '3'.repeat(64),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    const inhMutexPath = `${inhTxPath}${SWAP_MUTEX_FILENAME_SUFFIX}`;
    const inhMutex = await acquireSwapMutexAsync(inhMutexPath);
    assert.ok(inhMutex);
    try {
      // Child process with inherited AH_SWAP_MUTEX_HELD & parent PID MUST still observe { busy: true }!
      const childBypassProbe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { reconcileDesktopUpdateTransaction } from './packages/service-runtime/dist/release-manifest.js'; console.log(JSON.stringify(reconcileDesktopUpdateTransaction(${JSON.stringify(inhUpdates)}, { currentVersion: '0.1.1' })));`,
        ],
        {
          env: {
            ...process.env,
            AH_SWAP_MUTEX_HELD: inhMutexPath,
            AH_SWAP_MUTEX_PID: String(process.pid),
          },
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
      assert.equal(childBypassProbe.status, 0, childBypassProbe.stderr);
      assert.equal(
        JSON.parse(childBypassProbe.stdout.trim()).busy,
        true,
        'inherited AH_SWAP_MUTEX_HELD in child PID MUST NOT bypass kernel flock(2)',
      );

      // Clock-boundary & final-reconcile tests (R15-P1 #3):
      // (1) Crossing 4999 -> 5000ms (1ms before deadline -> at deadline) NEVER silently drops timer or notice!
      // (2) When the scheduled timer fires AT/AFTER deadline after mutex released -> final reconcile emits `succeeded`!
      // (3) When the scheduled timer fires AT/AFTER deadline while mutex is STILL busy -> emits `outcome-unknown` timeout notice!
      const boundaryUpd = new HostDesktopUpdater({
        currentVersion: '0.1.1',
        channel: 'stable',
        stateDir: inhRoot,
        platform: 'darwin',
        arch: 'arm64',
        deferReconciliation: true,
      });
      const savedNow = Date.now;
      try {
        Date.now = () => 1_000;
        assert.equal(boundaryUpd.confirmAppReadyForReconciliation(), undefined);
        boundaryUpd.stopBackgroundChecks();
        // Step clock across 4999 -> 5000: at 4999 schedules timer; when timer fires at 5000 while STILL busy -> emits outcome-unknown!
        Date.now = () => 4_999;
        assert.equal(boundaryUpd.confirmAppReadyForReconciliation(), undefined);
        Date.now = () => 5_000;
        for (let i = 0; i < 10; i += 1) {
          if (boundaryUpd.getState().reconciledNotice) break;
          await new Promise((r) => setTimeout(r, 60));
        }
        assert.equal(
          boundaryUpd.getState().reconciledNotice?.outcome,
          'outcome-unknown',
          'timer firing at deadline while STILL busy must emit timeout notice',
        );
        assert.match(boundaryUpd.getState().reconciledNotice?.message ?? '', /recover-swap\.sh/);
        assert.match(
          boundaryUpd.getState().reconciledNotice?.message ?? '',
          /recover-desktop-update/,
        );
      } finally {
        Date.now = savedNow;
        boundaryUpd.stopBackgroundChecks();
      }

      // Now verify scenario (2): timer scheduled at 4999ms, mutex releases BEFORE timer fires at 5000ms -> emits `succeeded` (NOT false timeout)!
      const finalCheckUpd = new HostDesktopUpdater({
        currentVersion: '0.1.1',
        channel: 'stable',
        stateDir: inhRoot,
        platform: 'darwin',
        arch: 'arm64',
        deferReconciliation: true,
      });
      try {
        Date.now = () => 1_000;
        assert.equal(finalCheckUpd.confirmAppReadyForReconciliation(), undefined);
        inhMutex.release();
        await new Promise((r) => setTimeout(r, 60));
        Date.now = () => 5_500;
        for (let i = 0; i < 10; i += 1) {
          if (finalCheckUpd.getState().reconciledNotice) break;
          await new Promise((r) => setTimeout(r, 60));
        }
        assert.equal(
          finalCheckUpd.getState().reconciledNotice?.outcome,
          'succeeded',
          'final reconcile at/after deadline MUST emit succeeded when tx is already readable',
        );
      } finally {
        Date.now = savedNow;
        finalCheckUpd.stopBackgroundChecks();
      }
    } finally {
      inhMutex.release();
      await new Promise((r) => setTimeout(r, 80));
    }

    // 4p. R12-P1 #2/#5 + R14-P1 #3 + R14-P2 #1:
    // Kernel mutex serialization, separate Shell & real Host CLI unlocked-succeeded cleanup with ALL 3 artifacts
    // (.prev.<txId>, staged ZIP, matching .commit-incomplete), AND strict refusal of unverified prevBackupPath!
    const failDelRoot = join(workDir, 'lockless-cleanup-fail-sh');
    const failDelUpdates = join(failDelRoot, 'desktop-updates');
    const failDelLockedParent = join(failDelRoot, 'ro-parent');
    const failDelApp = join(failDelLockedParent, 'Agent Hub Host Manager.app');
    const failDelPrev = `${failDelApp}.prev.tx-faildel`;
    mkdirSync(failDelUpdates, { recursive: true });
    mkdirSync(join(failDelPrev, 'Contents'), { recursive: true });
    const failDelZip = join(failDelUpdates, 'AgentHub-0.1.1.zip');
    writeFileSync(failDelZip, 'zip-data');
    const failDelTxPath = join(failDelUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      failDelTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-faildel',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: 'e'.repeat(64),
        expectedAppBundlePath: failDelApp,
        prevBackupPath: failDelPrev,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    // First prove reconcile yields cleanly while kernel flock mutex is held by another actor!
    const recMutex = await acquireSwapMutexAsync(`${failDelTxPath}${SWAP_MUTEX_FILENAME_SUFFIX}`);
    assert.ok(recMutex);
    const failDelUpd = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: failDelRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: failDelApp,
      deferReconciliation: true,
    });
    assert.equal(
      failDelUpd.reconcilePendingTransaction(),
      undefined,
      'reconcile must yield while kernel flock is held',
    );
    assert.equal(
      JSON.parse(readFileSync(failDelTxPath, 'utf8')).stage,
      'installer-launch-requested',
    );
    recMutex.release();
    await new Promise((r) => setTimeout(r, 80));

    // Make parent dir read-only so deleting .prev fails -> MUST NOT set noticeAcknowledgedAt!
    chmodSync(failDelLockedParent, 0o500);
    try {
      const partialNotice = failDelUpd.reconcilePendingTransaction();
      assert.equal(partialNotice?.outcome, 'outcome-unknown');
      assert.match(partialNotice?.message ?? '', /recover-swap\.sh/);
      const txAfterFail = JSON.parse(readFileSync(failDelTxPath, 'utf8'));
      assert.equal(txAfterFail.stage, 'succeeded');
      assert.equal(
        txAfterFail.noticeAcknowledgedAt,
        undefined,
        'failed cleanup MUST NOT acknowledge notice',
      );
      assert.equal(existsSync(failDelPrev), true);

      // Re-create ZIP + matching .commit-incomplete while still read-only: Shell recovery MUST honestly fail CLEANUP_FAILED!
      writeFileSync(failDelZip, 'zip-data-sh');
      writeFileSync(
        `${failDelTxPath}.commit-incomplete`,
        JSON.stringify({ transactionId: 'tx-faildel', reason: 'TX_STAGE_WRITE_FAILED' }),
      );
      const failDelSh = join(failDelUpdates, 'recover-swap.sh');
      const shStillFail = spawnSync('/bin/sh', [failDelSh], {
        cwd: tmpdir(),
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.equal(shStillFail.status, 1);
      assert.equal(JSON.parse(shStillFail.stdout).reason, 'CLEANUP_FAILED');
    } finally {
      chmodSync(failDelLockedParent, 0o700);
    }
    // Fixture A: Shell recover-swap.sh cleans ALL THREE (.prev.<txId>, ZIP, matching .commit-incomplete) once writable!
    writeFileSync(failDelZip, 'zip-data-sh-2');
    writeFileSync(
      `${failDelTxPath}.commit-incomplete`,
      JSON.stringify({ transactionId: 'tx-faildel', reason: 'TX_STAGE_WRITE_FAILED' }),
    );
    const failDelSh = join(failDelUpdates, 'recover-swap.sh');
    const shUnlockClean = spawnSync('/bin/sh', [failDelSh], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(shUnlockClean.status, 0, shUnlockClean.stderr);
    assert.equal(JSON.parse(shUnlockClean.stdout).recovered, true);
    assert.equal(
      existsSync(failDelPrev),
      false,
      'recover-swap.sh must clean unlocked unacknowledged .prev',
    );
    assert.equal(
      existsSync(failDelZip),
      false,
      'recover-swap.sh must clean unlocked unacknowledged ZIP',
    );
    assert.equal(
      existsSync(`${failDelTxPath}.commit-incomplete`),
      false,
      'recover-swap.sh must clean matching .commit-incomplete',
    );
    const retryCleanNotice = failDelUpd.reconcilePendingTransaction();
    assert.equal(retryCleanNotice?.outcome, 'succeeded');
    assert.equal(failDelUpd.reconcilePendingTransaction(), undefined);
    failDelUpd.stopBackgroundChecks();

    // Fixture B (R15-P2 #1 + R16-P2 #1): Real Host CLI `scripts/desktop-service.mjs recover-desktop-update`
    // FIRST fails honestly under read-only parent (CLEANUP_FAILED, preserving ALL 3 artifacts: .prev, cache ZIP, .commit-incomplete!),
    // THEN once writable DIRECTLY re-runs real Host CLI on the untouched failed state (NO recreating files!)
    // and cleans ALL THREE artifacts cleanly; reconcile emits succeeded ONCE!
    const cliCleanRoot = join(workDir, 'lockless-cleanup-real-cli');
    const cliCleanUpdates = join(cliCleanRoot, 'desktop-updates');
    const cliCleanCache = join(cliCleanUpdates, DESKTOP_UPDATE_CACHE_DIRNAME);
    const cliCleanLockedParent = join(cliCleanRoot, 'ro-cli-parent');
    const cliCleanApp = join(cliCleanLockedParent, 'Agent Hub Host Manager.app');
    const cliCleanPrev = `${cliCleanApp}.prev.tx-cliclean`;
    mkdirSync(cliCleanCache, { recursive: true });
    mkdirSync(join(cliCleanPrev, 'Contents'), { recursive: true });
    const cliCleanZip = join(cliCleanCache, 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip');
    writeFileSync(cliCleanZip, 'zip-cli-clean');
    const cliCleanTxPath = join(cliCleanUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      cliCleanTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-cliclean',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
        assetSha256: 'e'.repeat(64),
        expectedAppBundlePath: cliCleanApp,
        prevBackupPath: cliCleanPrev,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      `${cliCleanTxPath}.commit-incomplete`,
      JSON.stringify({ transactionId: 'tx-cliclean', reason: 'TX_STAGE_WRITE_FAILED' }),
    );
    chmodSync(cliCleanLockedParent, 0o500);
    try {
      const cliFailRes = spawnSync(
        process.execPath,
        ['scripts/desktop-service.mjs', 'recover-desktop-update'],
        {
          env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: cliCleanRoot },
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
      assert.equal(cliFailRes.status, 0, cliFailRes.stderr);
      const cliFailJson = JSON.parse(cliFailRes.stdout);
      assert.equal(cliFailJson.recovered, false);
      assert.equal(cliFailJson.reason, 'CLEANUP_FAILED');
      // Because dirs (.prev) are removed BEFORE files, ALL THREE remain untouched for direct retry!
      assert.equal(existsSync(cliCleanPrev), true);
      assert.equal(
        existsSync(cliCleanZip),
        true,
        'cache ZIP must stay untouched when .prev delete fails',
      );
      assert.equal(
        existsSync(`${cliCleanTxPath}.commit-incomplete`),
        true,
        'commit marker must stay untouched when .prev delete fails',
      );
      assert.equal(
        JSON.parse(readFileSync(cliCleanTxPath, 'utf8')).noticeAcknowledgedAt,
        undefined,
      );
    } finally {
      chmodSync(cliCleanLockedParent, 0o700);
    }
    // DIRECT re-run on untouched failed state (NO recreating ZIP or .commit-incomplete)!
    const realCliCleanRes = spawnSync(
      process.execPath,
      ['scripts/desktop-service.mjs', 'recover-desktop-update'],
      {
        env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: cliCleanRoot },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.equal(realCliCleanRes.status, 0, realCliCleanRes.stderr);
    assert.equal(JSON.parse(realCliCleanRes.stdout).recovered, true);
    assert.equal(existsSync(cliCleanPrev), false);
    assert.equal(existsSync(cliCleanZip), false);
    assert.equal(existsSync(`${cliCleanTxPath}.commit-incomplete`), false);
    const cliCleanUpd = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: cliCleanRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: cliCleanApp,
      deferReconciliation: true,
    });
    assert.equal(cliCleanUpd.reconcilePendingTransaction()?.outcome, 'succeeded');
    assert.equal(cliCleanUpd.reconcilePendingTransaction(), undefined);
    cliCleanUpd.stopBackgroundChecks();

    // Fixture B2 (R16-P2 #1): Separate fresh writable 3-artifact fixture for real Host CLI!
    const cliFreshRoot = join(workDir, 'lockless-cleanup-real-cli-fresh');
    const cliFreshUpdates = join(cliFreshRoot, 'desktop-updates');
    const cliFreshCache = join(cliFreshUpdates, DESKTOP_UPDATE_CACHE_DIRNAME);
    const cliFreshApp = join(cliFreshRoot, 'Agent Hub Host Manager.app');
    const cliFreshPrev = `${cliFreshApp}.prev.tx-clifresh`;
    mkdirSync(cliFreshCache, { recursive: true });
    mkdirSync(join(cliFreshPrev, 'Contents'), { recursive: true });
    const cliFreshZip = join(cliFreshCache, 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip');
    writeFileSync(cliFreshZip, 'zip-cli-fresh');
    const cliFreshTxPath = join(cliFreshUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      cliFreshTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-clifresh',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
        assetSha256: 'e'.repeat(64),
        expectedAppBundlePath: cliFreshApp,
        prevBackupPath: cliFreshPrev,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      `${cliFreshTxPath}.commit-incomplete`,
      JSON.stringify({ transactionId: 'tx-clifresh', reason: 'TX_STAGE_WRITE_FAILED' }),
    );
    const cliFreshRes = spawnSync(
      process.execPath,
      ['scripts/desktop-service.mjs', 'recover-desktop-update'],
      {
        env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: cliFreshRoot },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.equal(cliFreshRes.status, 0, cliFreshRes.stderr);
    assert.equal(JSON.parse(cliFreshRes.stdout).recovered, true);
    assert.equal(existsSync(cliFreshPrev), false);
    assert.equal(existsSync(cliFreshZip), false);
    assert.equal(existsSync(`${cliFreshTxPath}.commit-incomplete`), false);

    // Fixture C (R14-P1 #3 + R15-P1 #1/#2):
    // Strict all-or-nothing pre-deletion validation across Shell, Host CLI, and Auto-Reconcile:
    // (1) Tampered prevBackupPath pointing at independent Host data dir -> REFUSED (BACKUP_PATH_UNVERIFIED)
    // (2) Locked `succeeded` with VALID `.prev` but INVALID `assetFilename: "recover-swap.sh"` or external `owner.stage` ->
    //     MUST REFUSE BEFORE DELETING `.prev`, preserving `.prev`, `recover-swap.sh`, and external dir untouched!
    // (3) String `"version": "1"` rejected by Shell (`INVALID_TRANSACTION_IDENTITY`) identically to TypeScript!
    const tamperRoot = join(workDir, 'tamper-prev-boundary');
    const tamperHostDataDir = join(tamperRoot, 'host-runtime-keep');
    const tamperExternalStage = join(
      tamperRoot,
      'unrelated-parent',
      '.agent-hub-update-tx-locked-bad',
    );
    mkdirSync(tamperHostDataDir, { recursive: true });
    mkdirSync(tamperExternalStage, { recursive: true });
    writeFileSync(join(tamperHostDataDir, 'private-connections-v1.json'), '{"keep":true}');
    writeFileSync(join(tamperExternalStage, 'important.txt'), 'do-not-delete');
    const tamperApp = join(tamperRoot, 'Agent Hub Host Manager.app');
    const tamperUpd = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: tamperRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: tamperApp,
      deferReconciliation: true,
    });
    const tamperUpdates = join(tamperRoot, 'desktop-updates');
    const tamperTxPath = join(tamperUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      tamperTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-tamper-prev',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: '4'.repeat(64),
        expectedAppBundlePath: tamperApp,
        prevBackupPath: tamperHostDataDir,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    const tamperShRes = spawnSync('/bin/sh', [join(tamperUpdates, 'recover-swap.sh')], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(tamperShRes.status, 1);
    assert.equal(JSON.parse(tamperShRes.stdout).reason, 'BACKUP_PATH_UNVERIFIED');
    const tamperCliRes = recoverInterruptedMacOsSwap(tamperUpdates);
    assert.equal(tamperCliRes.recovered, false);
    assert.equal(tamperCliRes.reason, 'BACKUP_PATH_UNVERIFIED');
    const tamperReconcile = tamperUpd.reconcilePendingTransaction();
    assert.equal(tamperReconcile?.outcome, 'outcome-unknown');
    assert.match(tamperReconcile?.message ?? '', /BACKUP_PATH_UNVERIFIED/);
    assert.equal(
      readFileSync(join(tamperHostDataDir, 'private-connections-v1.json'), 'utf8'),
      '{"keep":true}',
    );

    // Subcase (2): Locked `succeeded` with valid `.prev.<txId>` + invalid `assetFilename: "recover-swap.sh"` AND external `stage`!
    const validPrevToKeep = `${tamperApp}.prev.tx-locked-bad`;
    mkdirSync(join(validPrevToKeep, 'Contents'), { recursive: true });
    writeFileSync(
      tamperTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-locked-bad',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'recover-swap.sh',
        assetSha256: '4'.repeat(64),
        expectedAppBundlePath: tamperApp,
        prevBackupPath: validPrevToKeep,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(
      `${tamperTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'locked-bad-tok',
        transactionId: 'tx-locked-bad',
        phase: 'swapping',
        target: tamperApp,
        prev: validPrevToKeep,
        stage: tamperExternalStage,
        assetFilename: 'recover-swap.sh',
      }),
    );
    const badLockedSh = spawnSync('/bin/sh', [join(tamperUpdates, 'recover-swap.sh')], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(badLockedSh.status, 1);
    assert.equal(
      existsSync(validPrevToKeep),
      true,
      'Shell MUST validate ALL fields BEFORE deleting .prev',
    );
    assert.equal(
      existsSync(join(tamperUpdates, 'recover-swap.sh')),
      true,
      'recover-swap.sh MUST NEVER be deleted as an asset',
    );
    assert.equal(
      existsSync(join(tamperExternalStage, 'important.txt')),
      true,
      'external stage dir MUST NEVER be deleted',
    );
    const badLockedCli = recoverInterruptedMacOsSwap(tamperUpdates);
    assert.equal(badLockedCli.recovered, false);
    assert.equal(existsSync(validPrevToKeep), true);
    assert.equal(existsSync(join(tamperUpdates, 'recover-swap.sh')), true);
    assert.equal(existsSync(join(tamperExternalStage, 'important.txt')), true);

    // Subcase (3): String "version": "1" rejected by Shell identically to TypeScript!
    rmSync(`${tamperTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`, { force: true });
    writeFileSync(
      tamperTxPath,
      JSON.stringify({
        version: '1',
        transactionId: 'tx-str-ver',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: tamperApp,
      }),
    );
    const strVerSh = spawnSync('/bin/sh', [join(tamperUpdates, 'recover-swap.sh')], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(strVerSh.status, 1);
    assert.equal(JSON.parse(strVerSh.stdout).reason, 'INVALID_TRANSACTION_IDENTITY');
    tamperUpd.stopBackgroundChecks();

    // 4r. R17 Comprehensive Single-Fault Parity Vectors, Safe Archive Filenames, Init/Rollback Attribution, & Bounded Timeout!
    // (1) Manifest filename validation: accepts real Forge --make filename with spaces, rejects unsafe/control names!
    assert.equal(isSafeAssetArchiveFilename('Agent Hub Host Manager-darwin-arm64-0.1.0.zip'), true);
    for (const badName of [
      'recover-swap.sh',
      'ok.zip\nbad',
      '../evil.zip',
      'bad\\file.zip',
      ' leading.zip',
      'trailing.zip ',
    ]) {
      assert.equal(
        isSafeAssetArchiveFilename(badName),
        false,
        `must reject unsafe filename: ${JSON.stringify(badName)}`,
      );
      const badNamePayload = buildManifestPayload({
        appVersion: '0.1.2',
        sequence: 10,
        assets: [
          {
            id: 'bad-asset',
            platform: 'darwin',
            arch: 'arm64',
            kind: 'darwin-zip',
            filename: badName,
            url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.2/ok.zip',
            sizeBytes: 1024,
            sha256: 'a'.repeat(64),
          },
        ],
      });
      assert.throws(
        () =>
          verifySignedReleaseManifest(createSignedManifest(badNamePayload, 'k1', privateKey), {
            trustAnchors: [{ keyId: 'k1', publicKeyPem }],
            expectedChannel: 'stable',
            minAcceptedSequence: 1,
          }),
        (err) => err.code === 'INVALID_ASSET_FILENAME',
      );
    }

    // (2) Single-fault shared vectors across Shell (recover-swap.sh), real Host CLI (desktop-service.mjs), AND Auto-Reconcile!
    const runSingleFaultVector = ({
      name,
      txRawJson,
      lockObj,
      expectedReason,
      verifyUntouched,
    }) => {
      const vecRoot = join(workDir, `r17-vec-${name}`);
      const vecApp = join(vecRoot, 'Agent Hub Host Manager.app');
      const vecUpd = new HostDesktopUpdater({
        currentVersion: '0.1.1',
        channel: 'stable',
        stateDir: vecRoot,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: vecApp,
        deferReconciliation: true,
      });
      const vecUpdates = join(vecRoot, 'desktop-updates');
      const vecTxPath = join(vecUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      const vecLockPath = `${vecTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
      const extraPaths = verifyUntouched.setup(vecRoot, vecApp, vecUpdates);
      writeFileSync(vecTxPath, txRawJson(vecApp, extraPaths));
      if (lockObj) {
        writeFileSync(vecLockPath, JSON.stringify(lockObj(vecApp, extraPaths)));
      }
      // 1) Shell recover-swap.sh
      const shOut = spawnSync('/bin/sh', [join(vecUpdates, 'recover-swap.sh')], {
        cwd: tmpdir(),
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.equal(shOut.status, 1, `Shell must refuse ${name}: ${shOut.stdout} ${shOut.stderr}`);
      assert.equal(
        JSON.parse(shOut.stdout).reason,
        expectedReason,
        `Shell reason mismatch for ${name}`,
      );
      verifyUntouched.assertIntact(vecUpdates, extraPaths);
      // 2) Real Host CLI scripts/desktop-service.mjs recover-desktop-update
      const cliOut = spawnSync(
        process.execPath,
        ['scripts/desktop-service.mjs', 'recover-desktop-update'],
        {
          env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: vecRoot },
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
      assert.equal(cliOut.status, 0, cliOut.stderr);
      const cliJson = JSON.parse(cliOut.stdout);
      assert.equal(cliJson.recovered, false, `CLI must refuse ${name}`);
      assert.equal(cliJson.reason, expectedReason, `CLI reason mismatch for ${name}`);
      verifyUntouched.assertIntact(vecUpdates, extraPaths);
      // 3) Auto-reconcile
      const recNotice = vecUpd.reconcilePendingTransaction();
      assert.equal(
        recNotice?.outcome,
        'outcome-unknown',
        `Auto-reconcile must surface outcome-unknown for ${name}`,
      );
      assert.match(recNotice?.message ?? '', new RegExp(expectedReason));
      verifyUntouched.assertIntact(vecUpdates, extraPaths);
      vecUpd.stopBackgroundChecks();
    };

    // Vector A: ONLY assetFilename = "recover-swap.sh" is invalid (prev & stage are 100% valid!)
    runSingleFaultVector({
      name: 'bad-asset-sh',
      expectedReason: 'INVALID_ASSET_FILENAME',
      txRawJson: (app, p) =>
        JSON.stringify({
          version: 1,
          transactionId: 'tx-va',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'recover-swap.sh',
          expectedAppBundlePath: app,
          prevBackupPath: p.prev,
        }),
      lockObj: (app, p) => ({
        pid: 999999,
        lockToken: 'tok-va',
        transactionId: 'tx-va',
        phase: 'swapping',
        target: app,
        prev: p.prev,
        stage: p.stage,
        assetFilename: 'recover-swap.sh',
      }),
      verifyUntouched: {
        setup: (root, app) => {
          const prev = `${app}.prev.tx-va`;
          const stage = join(root, '.agent-hub-update-tx-va');
          mkdirSync(join(prev, 'Contents'), { recursive: true });
          mkdirSync(stage, { recursive: true });
          return { prev, stage };
        },
        assertIntact: (updates, p) => {
          assert.equal(existsSync(p.prev), true);
          assert.equal(existsSync(p.stage), true);
          assert.equal(existsSync(join(updates, 'recover-swap.sh')), true);
        },
      },
    });

    // Vector B: ONLY multi-line assetFilename = "ok.zip\nevil" is invalid!
    runSingleFaultVector({
      name: 'bad-asset-newline',
      expectedReason: 'INVALID_ASSET_FILENAME',
      txRawJson: (app, p) =>
        JSON.stringify({
          version: 1,
          transactionId: 'tx-vb',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'ok.zip\nevil',
          expectedAppBundlePath: app,
          prevBackupPath: p.prev,
        }),
      lockObj: (app, p) => ({
        pid: 999999,
        lockToken: 'tok-vb',
        transactionId: 'tx-vb',
        phase: 'swapping',
        target: app,
        prev: p.prev,
        stage: p.stage,
        assetFilename: 'ok.zip\nevil',
      }),
      verifyUntouched: {
        setup: (root, app) => {
          const prev = `${app}.prev.tx-vb`;
          const stage = join(root, '.agent-hub-update-tx-vb');
          mkdirSync(join(prev, 'Contents'), { recursive: true });
          mkdirSync(stage, { recursive: true });
          return { prev, stage };
        },
        assertIntact: (_updates, p) => {
          assert.equal(existsSync(p.prev), true);
          assert.equal(existsSync(p.stage), true);
        },
      },
    });

    // Vector C: ONLY external stage is invalid (prev & assetFilename are 100% valid!)
    runSingleFaultVector({
      name: 'bad-external-stage',
      expectedReason: 'STAGE_PATH_UNVERIFIED',
      txRawJson: (app, p) =>
        JSON.stringify({
          version: 1,
          transactionId: 'tx-vc',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
          expectedAppBundlePath: app,
          prevBackupPath: p.prev,
        }),
      lockObj: (app, p) => ({
        pid: 999999,
        lockToken: 'tok-vc',
        transactionId: 'tx-vc',
        phase: 'swapping',
        target: app,
        prev: p.prev,
        stage: p.extStage,
        assetFilename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
      }),
      verifyUntouched: {
        setup: (root, app) => {
          const prev = `${app}.prev.tx-vc`;
          const extStage = join(root, 'unrelated-dir', '.agent-hub-update-tx-vc');
          mkdirSync(join(prev, 'Contents'), { recursive: true });
          mkdirSync(extStage, { recursive: true });
          writeFileSync(join(extStage, 'keep.txt'), 'keep');
          return { prev, extStage };
        },
        assertIntact: (_updates, p) => {
          assert.equal(existsSync(p.prev), true);
          assert.equal(existsSync(join(p.extStage, 'keep.txt')), true);
        },
      },
    });

    // Vector D: ONLY string "version": "1" is invalid on unlocked succeeded tx across ALL THREE paths!
    runSingleFaultVector({
      name: 'string-version-one',
      expectedReason: 'INVALID_TRANSACTION_IDENTITY',
      txRawJson: (app, p) =>
        JSON.stringify({
          version: '1',
          transactionId: 'tx-vd',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
          expectedAppBundlePath: app,
          prevBackupPath: p.prev,
        }),
      lockObj: null,
      verifyUntouched: {
        setup: (_root, app) => {
          const prev = `${app}.prev.tx-vd`;
          mkdirSync(join(prev, 'Contents'), { recursive: true });
          return { prev };
        },
        assertIntact: (_updates, p) => {
          assert.equal(existsSync(p.prev), true);
        },
      },
    });

    // (3) Numeric JSON equivalents 1.0 and 1e0 MUST be accepted identically by BOTH Shell and real Host CLI!
    for (const [label, rawVer] of [
      ['float-1-0', '1.0'],
      ['exp-1e0', '1e0'],
    ]) {
      for (const actor of ['shell', 'cli']) {
        const numRoot = join(workDir, `r17-num-${label}-${actor}`);
        const numApp = join(numRoot, 'Agent Hub Host Manager.app');
        const numUpd = new HostDesktopUpdater({
          currentVersion: '0.1.1',
          channel: 'stable',
          stateDir: numRoot,
          platform: 'darwin',
          arch: 'arm64',
          appBundlePath: numApp,
          deferReconciliation: true,
        });
        numUpd.stopBackgroundChecks();
        const numUpdates = join(numRoot, 'desktop-updates');
        const numCache = join(numUpdates, DESKTOP_UPDATE_CACHE_DIRNAME);
        mkdirSync(numCache, { recursive: true });
        const numPrev = `${numApp}.prev.tx-num-${label}`;
        mkdirSync(join(numPrev, 'Contents'), { recursive: true });
        const numZip = join(numCache, 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip');
        writeFileSync(numZip, 'num-zip');
        writeFileSync(
          join(numUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME),
          `{"version":${rawVer},"transactionId":"tx-num-${label}","stage":"succeeded","fromVersion":"0.1.0","targetVersion":"0.1.1","assetFilename":"Agent Hub Host Manager-darwin-arm64-0.1.1.zip","expectedAppBundlePath":${JSON.stringify(numApp)},"prevBackupPath":${JSON.stringify(numPrev)}}\n`,
        );
        const out =
          actor === 'shell'
            ? spawnSync('/bin/sh', [join(numUpdates, 'recover-swap.sh')], {
                cwd: tmpdir(),
                env: { PATH: '/usr/bin:/bin' },
                encoding: 'utf8',
                timeout: 10_000,
              })
            : spawnSync(
                process.execPath,
                ['scripts/desktop-service.mjs', 'recover-desktop-update'],
                {
                  env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: numRoot },
                  encoding: 'utf8',
                  timeout: 10_000,
                },
              );
        assert.equal(
          out.status,
          0,
          `${actor} must accept version:${rawVer}: ${out.stdout} ${out.stderr}`,
        );
        assert.equal(JSON.parse(out.stdout).recovered, true);
        assert.equal(existsSync(numPrev), false);
        assert.equal(existsSync(numZip), false);
      }
    }

    // (4) Mid-extraction init crash cleanup + strict refusal of invalid stage/prev in init AND rollback branches!
    for (const actor of ['shell', 'cli']) {
      const initExRoot = join(workDir, `r17-init-extract-${actor}`);
      const initExApp = join(initExRoot, 'Agent Hub Host Manager.app');
      const initExUpd = new HostDesktopUpdater({
        currentVersion: '0.1.0',
        channel: 'stable',
        stateDir: initExRoot,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: initExApp,
        deferReconciliation: true,
      });
      initExUpd.stopBackgroundChecks();
      const initExUpdates = join(initExRoot, 'desktop-updates');
      const initExTxPath = join(initExUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      const initExLockPath = `${initExTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
      const validInitStage = join(initExRoot, '.agent-hub-update-tx-init-ok');
      const badExtStage = join(initExRoot, 'outside-dir', '.agent-hub-update-tx-init-bad');
      const badPrevDir = join(initExRoot, 'host-runtime-keep');
      mkdirSync(join(initExApp, 'Contents'), { recursive: true });
      mkdirSync(validInitStage, { recursive: true });
      mkdirSync(badExtStage, { recursive: true });
      mkdirSync(badPrevDir, { recursive: true });
      writeFileSync(join(initExApp, 'Contents', 'version.txt'), '0.1.0-live');
      writeFileSync(join(badExtStage, 'keep.txt'), 'keep');
      writeFileSync(join(badPrevDir, 'keep.txt'), 'keep');

      const invokeActor = () =>
        actor === 'shell'
          ? spawnSync('/bin/sh', [join(initExUpdates, 'recover-swap.sh')], {
              cwd: tmpdir(),
              env: { PATH: '/usr/bin:/bin' },
              encoding: 'utf8',
              timeout: 10_000,
            })
          : spawnSync(process.execPath, ['scripts/desktop-service.mjs', 'recover-desktop-update'], {
              env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: initExRoot },
              encoding: 'utf8',
              timeout: 10_000,
            });

      // 4a. Valid init stage cleaned cleanly
      writeFileSync(
        initExLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-init-ok',
          transactionId: 'tx-init-ok',
          phase: 'init',
          target: initExApp,
          prev: `${initExApp}.prev.tx-init-ok`,
          stage: validInitStage,
        }),
      );
      const okInitRes = invokeActor();
      assert.equal(okInitRes.status, 0, okInitRes.stderr);
      assert.equal(JSON.parse(okInitRes.stdout).recovered, true);
      assert.equal(
        existsSync(validInitStage),
        false,
        `${actor} must clean valid mid-extraction init stage`,
      );
      assert.equal(readFileSync(join(initExApp, 'Contents', 'version.txt'), 'utf8'), '0.1.0-live');

      // 4b. External stage in init branch -> REFUSED!
      writeFileSync(
        initExLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-init-bad',
          transactionId: 'tx-init-bad',
          phase: 'init',
          target: initExApp,
          prev: `${initExApp}.prev.tx-init-bad`,
          stage: badExtStage,
        }),
      );
      const badInitRes = invokeActor();
      assert.equal(JSON.parse(badInitRes.stdout).recovered, false);
      assert.equal(JSON.parse(badInitRes.stdout).reason, 'STAGE_PATH_UNVERIFIED');
      assert.equal(existsSync(join(badExtStage, 'keep.txt')), true);

      // 4c. Bad prev in non-succeeded rollback branch -> REFUSED!
      writeFileSync(
        initExTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-rb-badprev',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: initExApp,
          prevBackupPath: `${initExApp}.prev.tx-rb-badprev`,
        }),
      );
      writeFileSync(
        initExLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-rb-badprev',
          transactionId: 'tx-rb-badprev',
          phase: 'swapping',
          target: initExApp,
          prev: badPrevDir,
          stage: '',
        }),
      );
      const badRbPrevRes = invokeActor();
      assert.equal(JSON.parse(badRbPrevRes.stdout).recovered, false);
      assert.equal(JSON.parse(badRbPrevRes.stdout).reason, 'BACKUP_PATH_UNVERIFIED');
      assert.equal(existsSync(join(badPrevDir, 'keep.txt')), true);

      // 4d. External stage in non-succeeded rollback branch -> REFUSED!
      writeFileSync(
        initExTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-rb-badstage',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: initExApp,
          prevBackupPath: `${initExApp}.prev.tx-rb-badstage`,
        }),
      );
      writeFileSync(
        initExLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-rb-badstage',
          transactionId: 'tx-rb-badstage',
          phase: 'swapping',
          target: initExApp,
          prev: `${initExApp}.prev.tx-rb-badstage`,
          stage: badExtStage,
        }),
      );
      const badRbStageRes = invokeActor();
      assert.equal(JSON.parse(badRbStageRes.stdout).recovered, false);
      assert.equal(JSON.parse(badRbStageRes.stdout).reason, 'STAGE_PATH_UNVERIFIED');
      assert.equal(existsSync(join(badExtStage, 'keep.txt')), true);

      // 4e (R17-P1 #1). Rollback with lock target outside tx.expectedAppBundlePath -> REFUSED (TARGET_APP_MISMATCH)!
      const spoofTarget = join(initExRoot, 'OtherApp.app');
      const spoofPrev = `${spoofTarget}.prev.tx-rb-spoof`;
      mkdirSync(join(spoofPrev, 'Contents'), { recursive: true });
      writeFileSync(join(spoofPrev, 'Contents', 'keep.txt'), 'keep-spoof');
      writeFileSync(
        initExTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-rb-spoof',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: initExApp,
          prevBackupPath: `${initExApp}.prev.tx-rb-spoof`,
        }),
      );
      writeFileSync(
        initExLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-rb-spoof',
          transactionId: 'tx-rb-spoof',
          phase: 'swapping',
          target: spoofTarget,
          prev: spoofPrev,
          stage: '',
        }),
      );
      const badRbTargetRes = invokeActor();
      assert.equal(JSON.parse(badRbTargetRes.stdout).recovered, false);
      assert.equal(JSON.parse(badRbTargetRes.stdout).reason, 'TARGET_APP_MISMATCH');
      assert.equal(existsSync(spoofTarget), false);
      assert.equal(existsSync(join(spoofPrev, 'Contents', 'keep.txt')), true);

      // 4f (R17-P1 #1). Rollback with relative / ".." paths MUST NOT equate "" == "" in Shell or TS!
      writeFileSync(
        initExTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-rb-rel',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: 'relative/../Agent.app',
          prevBackupPath: 'relative/../Agent.app.prev.tx-rb-rel',
        }),
      );
      writeFileSync(
        initExLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-rb-rel',
          transactionId: 'tx-rb-rel',
          phase: 'swapping',
          target: 'relative/../Agent.app',
          prev: 'relative/../Agent.app.prev.tx-rb-rel',
          stage: '',
        }),
      );
      const badRbRelRes = invokeActor();
      assert.equal(JSON.parse(badRbRelRes.stdout).recovered, false);
      assert.equal(JSON.parse(badRbRelRes.stdout).reason, 'TARGET_APP_MISMATCH');

      // 4g (R17-P1 #1). Rollback with mismatched .commit-incomplete marker -> REFUSED (COMMIT_MARKER_MISMATCH)!
      const goodRbPrev = `${initExApp}.prev.tx-rb-mk`;
      mkdirSync(join(goodRbPrev, 'Contents'), { recursive: true });
      writeFileSync(
        initExTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-rb-mk',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: initExApp,
          prevBackupPath: goodRbPrev,
        }),
      );
      writeFileSync(
        initExLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-rb-mk',
          transactionId: 'tx-rb-mk',
          phase: 'swapping',
          target: initExApp,
          prev: goodRbPrev,
          stage: '',
        }),
      );
      writeFileSync(
        `${initExTxPath}.commit-incomplete`,
        JSON.stringify({ transactionId: 'other-tx-id' }),
      );
      const badRbMkRes = invokeActor();
      assert.equal(JSON.parse(badRbMkRes.stdout).recovered, false);
      assert.equal(JSON.parse(badRbMkRes.stdout).reason, 'COMMIT_MARKER_MISMATCH');
      assert.equal(existsSync(`${initExTxPath}.commit-incomplete`), true);
      rmSync(`${initExTxPath}.commit-incomplete`, { force: true });
      rmSync(goodRbPrev, { recursive: true, force: true });
    }

    // 4s. R18 Regressions for R17-P1 #2 (readiness target & safe txId), #3 (malformed tx notice), #4 ($HOME in stateDir)!
    // (a) R17-P1 #2: Missing running/expected appBundlePath OR unsafe traversal txId MUST NEVER write ready file!
    const r18ReadyRoot = join(workDir, 'r18-ready-strict');
    const r18ReadyUpdates = join(r18ReadyRoot, 'desktop-updates');
    mkdirSync(r18ReadyUpdates, { recursive: true });
    const r18ReadyTx = join(r18ReadyUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      r18ReadyTx,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-no-target',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
      }),
    );
    writeFileSync(
      `${r18ReadyTx}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: process.pid,
        lockToken: 'tok-no-target',
        transactionId: 'tx-no-target',
        phase: 'swapping',
        target: '',
        prev: '',
        stage: '',
      }),
    );
    const noTargetUpd = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: r18ReadyRoot,
      platform: 'darwin',
      arch: 'arm64',
      deferReconciliation: true,
    });
    assert.equal(noTargetUpd.reconcilePendingTransaction(), undefined);
    assert.equal(
      existsSync(join(r18ReadyUpdates, 'ready-tx-no-target.json')),
      false,
      'macOS MUST NOT acknowledge readiness without verified expectedAppBundlePath & running appBundlePath',
    );
    noTargetUpd.stopBackgroundChecks();

    // Unsafe traversal transactionId MUST NEVER write outside updatesDir and MUST surface outcome-unknown!
    writeFileSync(
      r18ReadyTx,
      JSON.stringify({
        version: 1,
        transactionId: '../escaped-tx',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: join(r18ReadyRoot, 'Agent Hub Host Manager.app'),
      }),
    );
    writeFileSync(
      `${r18ReadyTx}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: process.pid,
        lockToken: 'tok-trav',
        transactionId: '../escaped-tx',
        phase: 'swapping',
        target: join(r18ReadyRoot, 'Agent Hub Host Manager.app'),
        prev: '',
        stage: '',
      }),
    );
    const travUpd = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: r18ReadyRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: join(r18ReadyRoot, 'Agent Hub Host Manager.app'),
      deferReconciliation: true,
    });
    const travNotice = travUpd.reconcilePendingTransaction();
    assert.equal(travNotice?.outcome, 'outcome-unknown');
    assert.match(travNotice?.message ?? '', /INVALID_TRANSACTION_IDENTITY/);
    assert.equal(existsSync(join(r18ReadyRoot, 'ready-escaped-tx.json')), false);
    travUpd.stopBackgroundChecks();

    // (b) R17-P1 #3: Malformed transaction JSON (BOTH with AND without swap-lock.json) MUST surface actionable outcome-unknown notice!
    for (const withLock of [true, false]) {
      const malRoot = join(workDir, `r18-malformed-${withLock ? 'locked' : 'unlocked'}`);
      const malUpdates = join(malRoot, 'desktop-updates');
      mkdirSync(malUpdates, { recursive: true });
      const malTx = join(malUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      writeFileSync(malTx, '{corrupted-tx-json');
      if (withLock) {
        writeFileSync(
          `${malTx}${SWAP_LOCK_FILENAME_SUFFIX}`,
          JSON.stringify({
            pid: 999999,
            lockToken: 'tok-mal',
            transactionId: 'tx-mal',
            phase: 'swapping',
            target: join(malRoot, 'Agent Hub Host Manager.app'),
            prev: '',
            stage: '',
          }),
        );
      }
      const malUpd = new HostDesktopUpdater({
        currentVersion: '0.1.0',
        channel: 'stable',
        stateDir: malRoot,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: join(malRoot, 'Agent Hub Host Manager.app'),
        deferReconciliation: true,
      });
      const malNotice = malUpd.reconcilePendingTransaction();
      assert.equal(
        malNotice?.outcome,
        'outcome-unknown',
        `malformed tx (withLock=${withLock}) must not fail silently`,
      );
      assert.match(malNotice?.message ?? '', /recover-swap\.sh/);
      assert.match(malNotice?.message ?? '', /recover-desktop-update/);
      assert.equal(
        readFileSync(malTx, 'utf8'),
        '{corrupted-tx-json',
        'malformed tx must be preserved untouched',
      );
      malUpd.stopBackgroundChecks();
    }

    // (c) R17-P1 #4: stateDir path containing literal `$HOME` / `$USER` MUST NOT be shell-expanded in recover-swap.sh!
    const dollarRoot = join(workDir, 'state-$HOME-$USER-literal');
    const dollarApp = join(dollarRoot, 'Agent Hub Host Manager.app');
    const dollarPrev = `${dollarApp}.prev.tx-dollar-1`;
    mkdirSync(join(dollarPrev, 'Contents'), { recursive: true });
    writeFileSync(join(dollarPrev, 'Contents', 'version.txt'), '0.1.0-dollar-restored');
    const dollarUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: dollarRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: dollarApp,
      deferReconciliation: true,
    });
    dollarUpd.stopBackgroundChecks();
    const dollarUpdates = join(dollarRoot, 'desktop-updates');
    const dollarTxPath = join(dollarUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      dollarTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-dollar-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: dollarApp,
        prevBackupPath: dollarPrev,
      }),
    );
    writeFileSync(
      `${dollarTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'tok-dollar',
        transactionId: 'tx-dollar-1',
        phase: 'swapping',
        target: dollarApp,
        prev: dollarPrev,
        stage: '',
      }),
    );
    const dollarShOut = spawnSync('/bin/sh', [join(dollarUpdates, 'recover-swap.sh')], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin', HOME: '/tmp/wrong-home', USER: 'wrong-user' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(dollarShOut.status, 0, dollarShOut.stderr);
    assert.equal(JSON.parse(dollarShOut.stdout).recovered, true);
    assert.equal(JSON.parse(dollarShOut.stdout).restoredPrev, true);
    assert.equal(
      readFileSync(join(dollarApp, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-dollar-restored',
    );

    // 4t. R19 Regressions for R18-P1 #1 (empty owner.prev restores canonical backup / BACKUP_MISSING),
    // R18-P1 #2 (invalid/missing stage never silent or overwritten), & R18-P1 #3 (concurrent check serialized with install)!
    for (const actor of ['shell', 'cli']) {
      const epRoot = join(workDir, `r19-empty-owner-prev-${actor}`);
      const epApp = join(epRoot, 'Agent Hub Host Manager.app');
      const epPrev = `${epApp}.prev.tx-ep-1`;
      mkdirSync(join(epPrev, 'Contents'), { recursive: true });
      writeFileSync(join(epPrev, 'Contents', 'version.txt'), '0.1.0-restored-empty-owner-prev');
      const epUpd = new HostDesktopUpdater({
        currentVersion: '0.1.0',
        channel: 'stable',
        stateDir: epRoot,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: epApp,
        deferReconciliation: true,
      });
      epUpd.stopBackgroundChecks();
      const epUpdates = join(epRoot, 'desktop-updates');
      const epTxPath = join(epUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      const epLockPath = `${epTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
      writeFileSync(
        epTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-ep-1',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: epApp,
          prevBackupPath: epPrev,
        }),
      );
      // Lock owner has EMPTY prev: "" while canonical backup exists on disk!
      writeFileSync(
        epLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-ep-1',
          transactionId: 'tx-ep-1',
          phase: 'swapping',
          target: epApp,
          prev: '',
          stage: '',
        }),
      );
      const runEp = () =>
        actor === 'shell'
          ? spawnSync('/bin/sh', [join(epUpdates, 'recover-swap.sh')], {
              cwd: tmpdir(),
              env: { PATH: '/usr/bin:/bin' },
              encoding: 'utf8',
              timeout: 10_000,
            })
          : spawnSync(process.execPath, ['scripts/desktop-service.mjs', 'recover-desktop-update'], {
              env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: epRoot },
              encoding: 'utf8',
              timeout: 10_000,
            });
      const epOut = runEp();
      assert.equal(epOut.status, 0, epOut.stderr);
      const epJson = JSON.parse(epOut.stdout);
      assert.equal(epJson.recovered, true);
      assert.equal(
        epJson.restoredPrev,
        true,
        `${actor} must restore canonical backup even when owner.prev is empty`,
      );
      assert.equal(
        readFileSync(join(epApp, 'Contents', 'version.txt'), 'utf8'),
        '0.1.0-restored-empty-owner-prev',
      );

      // When BOTH target AND canonical backup are missing -> MUST refuse with BACKUP_MISSING and keep lock!
      rmSync(epApp, { recursive: true, force: true });
      writeFileSync(
        epTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-ep-missing',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: epApp,
          prevBackupPath: `${epApp}.prev.tx-ep-missing`,
        }),
      );
      writeFileSync(
        epLockPath,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-ep-missing',
          transactionId: 'tx-ep-missing',
          phase: 'swapping',
          target: epApp,
          prev: '',
          stage: '',
        }),
      );
      const missingOut = runEp();
      const missingJson = JSON.parse(missingOut.stdout);
      assert.equal(missingJson.recovered, false);
      assert.equal(missingJson.reason, 'BACKUP_MISSING');
      assert.equal(existsSync(epLockPath), true);
    }

    // R18-P1 #2: Missing or unrecognized tx.stage NEVER disappears silently AND installDownloadedUpdate refuses to overwrite it!
    for (const badStage of [undefined, 'bogus-stage']) {
      for (const withLock of [false, true]) {
        const stRoot = join(workDir, `r19-bad-stage-${String(badStage)}-${withLock ? 'l' : 'u'}`);
        const stUpdates = join(stRoot, 'desktop-updates');
        mkdirSync(stUpdates, { recursive: true });
        const stTxPath = join(stUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
        const stPayload = {
          version: 1,
          transactionId: 'tx-bad-stage',
          ...(badStage !== undefined ? { stage: badStage } : {}),
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: join(stRoot, 'Agent Hub Host Manager.app'),
        };
        const stRaw = JSON.stringify(stPayload);
        writeFileSync(stTxPath, stRaw);
        if (withLock) {
          writeFileSync(
            `${stTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
            JSON.stringify({
              pid: 999999,
              lockToken: 'tok-st',
              transactionId: 'tx-bad-stage',
              phase: 'swapping',
              target: join(stRoot, 'Agent Hub Host Manager.app'),
              prev: '',
              stage: '',
            }),
          );
        }
        const stUpd = new HostDesktopUpdater({
          currentVersion: '0.1.0',
          channel: 'stable',
          stateDir: stRoot,
          platform: 'darwin',
          arch: 'arm64',
          appBundlePath: join(stRoot, 'Agent Hub Host Manager.app'),
          deferReconciliation: true,
        });
        const stNotice = stUpd.reconcilePendingTransaction();
        assert.equal(stNotice?.outcome, 'outcome-unknown');
        assert.match(stNotice?.message ?? '', /INVALID_TRANSACTION_STAGE/);
        assert.equal(
          readFileSync(stTxPath, 'utf8'),
          stRaw,
          'invalid-stage tx must be preserved untouched',
        );
        stUpd.stopBackgroundChecks();
      }
    }

    // R18-P1 #2 + #3: installDownloadedUpdate refuses to overwrite invalid-stage tx AND serializes concurrent checkForUpdates!
    const concRoot = join(workDir, 'r19-concurrent-install-check');
    const concApp = join(concRoot, 'Agent Hub Host Manager.app');
    mkdirSync(join(concApp, 'Contents'), { recursive: true });
    const concZip = createMockMacAppZip(workDir, { version: '0.1.2' });
    const concServer = await startTestReleaseServer(
      tls,
      new Map([
        [
          '/manifest-v1.json',
          (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify(
                createSignedManifest(
                  buildManifestPayload({
                    appVersion: '0.1.2',
                    sequence: 40,
                    assets: [
                      {
                        id: 'mac-zip',
                        platform: 'darwin',
                        arch: 'arm64',
                        kind: 'darwin-zip',
                        filename: 'Agent Hub Host Manager-darwin-arm64-0.1.2.zip',
                        url: `${concServer.baseUrl}/assets/good.zip`,
                        sizeBytes: concZip.buf.length,
                        sha256: concZip.sha,
                      },
                    ],
                  }),
                  'k1',
                  privateKey,
                ),
              ),
            );
          },
        ],
        [
          '/assets/good.zip',
          (_req, res) => {
            res.writeHead(200, { 'Content-Length': String(concZip.buf.length) });
            res.end(concZip.buf);
          },
        ],
      ]),
    );
    t.after(() => concServer.close());

    let handedOffSha = '';
    const concUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: concRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: concApp,
      feedUrl: `${concServer.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
      executeInstall: async (ctx) => {
        // Trigger a concurrent checkForUpdates() while install is running -> MUST be serialized / ignored!
        await concUpd.checkForUpdates();
        handedOffSha = ctx.asset.sha256;
      },
    });
    assert.equal((await concUpd.checkForUpdates()).status, 'available');
    assert.equal((await concUpd.downloadUpdate()).status, 'downloaded');
    // First place an invalid-stage tx on disk: installDownloadedUpdate MUST refuse without overwriting it!
    const concTxPath = join(concRoot, 'desktop-updates', DESKTOP_UPDATE_TRANSACTION_FILENAME);
    const badStageRaw = JSON.stringify({
      version: 1,
      transactionId: 'tx-keep-invalid-stage',
      stage: 'bogus-stage',
    });
    writeFileSync(concTxPath, badStageRaw);
    const blockedInstall = await concUpd.installDownloadedUpdate();
    assert.equal(blockedInstall.accepted, false);
    assert.equal(blockedInstall.state.errorCode, 'SWAP_IN_PROGRESS');
    assert.equal(
      readFileSync(concTxPath, 'utf8'),
      badStageRaw,
      'install must NOT overwrite invalid-stage tx',
    );
    // Now remove the invalid tx, re-verify downloaded state, and confirm concurrent check during install preserves pinned archive!
    rmSync(concTxPath, { force: true });
    assert.equal((await concUpd.checkForUpdates()).status, 'downloaded');
    const installPromise = concUpd.installDownloadedUpdate();
    const concurrentCheckPromise = concUpd.checkForUpdates();
    const [instRes] = await Promise.all([installPromise, concurrentCheckPromise]);
    assert.equal(instRes.accepted, true);
    assert.equal(handedOffSha, concZip.sha);
    concUpd.stopBackgroundChecks();

    // 4u. R20 Regressions for R19-P1 #1 (unconfirmed replacement / trailing slash),
    // R19-P1 #2 (unlocked & init invalid stage, unacknowledged outcome-unknown & malformed failed record),
    // and R19-P1 #3 (persistent per-channel minSecurityVersion surviving restart & rollback for BOTH in-app & manual paths)!
    const writePlistVer = (appDir, ver) => {
      mkdirSync(join(appDir, 'Contents'), { recursive: true });
      writeFileSync(
        join(appDir, 'Contents', 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${EXPECTED_MACOS_BUNDLE_ID}</string>
  <key>CFBundleShortVersionString</key><string>${ver}</string>
</dict></plist>\n`,
      );
    };

    for (const actor of ['shell', 'cli']) {
      const r20Root = join(workDir, `r20-rec-${actor}`);
      const r20App = join(r20Root, 'Agent Hub Host Manager.app');
      const r20Upd = new HostDesktopUpdater({
        currentVersion: '0.1.0',
        channel: 'stable',
        stateDir: r20Root,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: r20App,
        deferReconciliation: true,
      });
      r20Upd.stopBackgroundChecks();
      const r20Updates = join(r20Root, 'desktop-updates');
      const r20Tx = join(r20Updates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      const r20Lock = `${r20Tx}${SWAP_LOCK_FILENAME_SUFFIX}`;
      const runActor = () =>
        actor === 'shell'
          ? spawnSync('/bin/sh', [join(r20Updates, 'recover-swap.sh')], {
              cwd: tmpdir(),
              env: { PATH: '/usr/bin:/bin' },
              encoding: 'utf8',
              timeout: 10_000,
            })
          : spawnSync(process.execPath, ['scripts/desktop-service.mjs', 'recover-desktop-update'], {
              env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: r20Root },
              encoding: 'utf8',
              timeout: 10_000,
            });

      // (1a) Missing .prev while target contains unconfirmed replacement v0.1.1 -> REFUSED (UNCONFIRMED_TARGET_VERSION)!
      writePlistVer(r20App, '0.1.1');
      writeFileSync(
        r20Tx,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-r20-unconf',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: r20App,
          prevBackupPath: `${r20App}.prev.tx-r20-unconf`,
        }),
      );
      writeFileSync(
        r20Lock,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-unconf',
          transactionId: 'tx-r20-unconf',
          phase: 'swapping',
          target: r20App,
          prev: `${r20App}.prev.tx-r20-unconf`,
          stage: '',
        }),
      );
      const unconfOut = JSON.parse(runActor().stdout);
      assert.equal(unconfOut.recovered, false);
      assert.equal(unconfOut.reason, 'UNCONFIRMED_TARGET_VERSION');
      assert.equal(
        existsSync(r20Lock),
        true,
        `${actor} must preserve lock while unconfirmed replacement remains`,
      );

      // (1b) Missing .prev while target genuinely contains original fromVersion v0.1.0 -> CONFIRMED recovery!
      writePlistVer(r20App, '0.1.0');
      const confOut = JSON.parse(runActor().stdout);
      assert.equal(confOut.recovered, true);
      assert.equal(confOut.restoredPrev, false);
      assert.equal(existsSync(r20Lock), false);

      // (1c) Trailing slash in expectedAppBundlePath normalized before deriving sibling .prev.<txId>!
      rmSync(r20App, { recursive: true, force: true });
      const tsPrev = `${r20App}.prev.tx-r20-slash`;
      writePlistVer(tsPrev, '0.1.0');
      writeFileSync(join(tsPrev, 'Contents', 'marker.txt'), 'slash-restored');
      writeFileSync(
        r20Tx,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-r20-slash',
          stage: 'installer-launch-requested',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: `${r20App}/`,
          prevBackupPath: `${tsPrev}/`,
        }),
      );
      writeFileSync(
        r20Lock,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-slash',
          transactionId: 'tx-r20-slash',
          phase: 'swapping',
          target: `${r20App}/`,
          prev: '',
          stage: '',
        }),
      );
      const slashOut = JSON.parse(runActor().stdout);
      assert.equal(slashOut.recovered, true);
      assert.equal(slashOut.restoredPrev, true);
      assert.equal(readFileSync(join(r20App, 'Contents', 'marker.txt'), 'utf8'), 'slash-restored');

      // (2a) Unlocked tx with missing/invalid stage -> REFUSED (INVALID_TRANSACTION_STAGE, NOT NO_INTERRUPTED_SWAP)!
      writeFileSync(
        r20Tx,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-r20-ul-nostage',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
        }),
      );
      const ulInvalidOut = JSON.parse(runActor().stdout);
      assert.equal(ulInvalidOut.recovered, false);
      assert.equal(ulInvalidOut.reason, 'INVALID_TRANSACTION_STAGE');

      // (2b) Dead init lock alongside an invalid-stage tx -> REFUSED & preserves stage dir + lock!
      const initKeepStage = join(r20Root, '.agent-hub-update-tx-r20-init-badtx');
      mkdirSync(initKeepStage, { recursive: true });
      writeFileSync(join(initKeepStage, 'keep.txt'), 'keep');
      writeFileSync(
        r20Lock,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-init-badtx',
          transactionId: 'tx-r20-init-badtx',
          phase: 'init',
          target: r20App,
          prev: `${r20App}.prev.tx-r20-init-badtx`,
          stage: initKeepStage,
        }),
      );
      const initBadTxOut = JSON.parse(runActor().stdout);
      assert.equal(initBadTxOut.recovered, false);
      assert.equal(initBadTxOut.reason, 'INVALID_TRANSACTION_STAGE');
      assert.equal(existsSync(join(initKeepStage, 'keep.txt')), true);
      assert.equal(existsSync(r20Lock), true);
    }

    // (2c) installDownloadedUpdate refuses to overwrite unacknowledged outcome-unknown AND malformed failed record!
    const r20GuardRoot = join(workDir, 'r20-install-tx-guards');
    const r20GuardApp = join(r20GuardRoot, 'Agent Hub Host Manager.app');
    mkdirSync(join(r20GuardApp, 'Contents'), { recursive: true });
    const r20GuardUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: r20GuardRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: r20GuardApp,
      feedUrl: `${concServer.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
      executeInstall: async () => {
        throw new Error('must never overwrite unresolved/malformed historical tx');
      },
    });
    const r20GuardTxPath = join(
      r20GuardRoot,
      'desktop-updates',
      DESKTOP_UPDATE_TRANSACTION_FILENAME,
    );
    for (const [label, txObj] of [
      [
        'unack-outcome-unknown',
        {
          version: 1,
          transactionId: 'tx-unack-unk',
          stage: 'outcome-unknown',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
        },
      ],
      [
        'malformed-failed-missing-meta',
        {
          version: 1,
          transactionId: 'tx-mal-fail',
          stage: 'failed',
          noticeAcknowledgedAt: new Date().toISOString(),
        },
      ],
    ]) {
      rmSync(r20GuardTxPath, { force: true });
      const chkGuard = await r20GuardUpd.checkForUpdates();
      if (chkGuard.status === 'available') {
        assert.equal((await r20GuardUpd.downloadUpdate()).status, 'downloaded');
      } else {
        assert.equal(chkGuard.status, 'downloaded');
      }
      const rawBefore = JSON.stringify(txObj);
      writeFileSync(r20GuardTxPath, rawBefore);
      const blocked = await r20GuardUpd.installDownloadedUpdate();
      assert.equal(blocked.accepted, false, `install must refuse overwriting ${label}`);
      assert.equal(blocked.state.errorCode, 'SWAP_IN_PROGRESS');
      assert.equal(readFileSync(r20GuardTxPath, 'utf8'), rawBefore);
    }
    r20GuardUpd.stopBackgroundChecks();

    // (3) R19-P1 #3: Persistent per-channel minSecurityVersion survives restart & rollback across BOTH in-app & manual paths!
    const secFloorDir = join(workDir, 'r20-persistent-sec-floor');
    const secHostDir = join(workDir, 'r20-sec-host');
    const secStore1 = new DesktopManagerStore(secFloorDir);
    const highSecPayload = buildManifestPayload({
      appVersion: '0.1.2',
      sequence: 10,
      assets: [
        {
          id: 'mac-dmg',
          platform: 'darwin',
          arch: 'arm64',
          kind: 'dmg',
          filename: 'AgentHub-0.1.2.dmg',
          url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.2/AgentHub-0.1.2.dmg',
          sizeBytes: 1024,
          sha256: 'a'.repeat(64),
        },
      ],
    });
    highSecPayload.minSecurityVersion = '0.1.2';
    const highSecSigned = createSignedManifest(highSecPayload, 'k1', privateKey);
    const ctrlBeforeRollback = new HostDesktopServiceController(secStore1, {
      hostStateDir: secHostDir,
      appVersion: '0.1.0',
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      signedReleaseManifest: highSecSigned,
    });
    const snap1 = await ctrlBeforeRollback.getDownloadsSnapshot();
    assert.equal(snap1.manifestVerified, true);
    assert.equal(secStore1.getManifestPolicy().minSecurityVersion, '0.1.2');

    // Simulate restart after rollback to v0.1.0 with a NEW store instance reading from disk:
    // A later higher-sequence manifest (seq 11) with appVersion 0.1.1 < persisted minSecurityVersion 0.1.2
    // MUST be rejected on BOTH manual Downloads AND in-app updater checkForUpdates()!
    const secStoreAfterRestart = new DesktopManagerStore(secFloorDir);
    assert.equal(secStoreAfterRestart.getManifestPolicy().minSecurityVersion, '0.1.2');
    const downgradeAppPayload = buildManifestPayload({
      appVersion: '0.1.1',
      sequence: 11,
      assets: [
        {
          id: 'mac-dmg',
          platform: 'darwin',
          arch: 'arm64',
          kind: 'dmg',
          filename: 'AgentHub-0.1.1.dmg',
          url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.1/AgentHub-0.1.1.dmg',
          sizeBytes: 1024,
          sha256: 'b'.repeat(64),
        },
      ],
    });
    downgradeAppPayload.minSecurityVersion = '0.1.0';
    const downgradeSigned = createSignedManifest(downgradeAppPayload, 'k1', privateKey);

    const ctrlAfterRollback = new HostDesktopServiceController(secStoreAfterRestart, {
      hostStateDir: secHostDir,
      appVersion: '0.1.0',
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      signedReleaseManifest: downgradeSigned,
    });
    const manualSnapAfter = await ctrlAfterRollback.getDownloadsSnapshot();
    assert.equal(
      manualSnapAfter.manifestVerified,
      false,
      'manual downloads MUST enforce persisted minSecurityVersion after rollback',
    );
    assert.match(manualSnapAfter.verificationError ?? '', /最低安全版本|0\.1\.2/);

    const inAppCheckAfter = await ctrlAfterRollback.checkForUpdates();
    assert.equal(
      inAppCheckAfter.status,
      'error',
      'in-app updater MUST enforce persisted minSecurityVersion after rollback',
    );
    assert.equal(inAppCheckAfter.errorCode, 'SECURITY_VERSION_TOO_OLD');

    // 4v. R21 Regressions for R20-P1 #1 (JSON null tx + dead init lock),
    // R20-P1 #2 (Boolean noticeAcknowledgedAt & malformed assetSha256),
    // and R20-P1 #3 (in-app-first legacy store same-sequence security floor persistence + SemVer 2.0.0 numeric prerelease)!
    assert.equal(
      compareSemver('0.1.2-beta.10', '0.1.2-beta.2'),
      1,
      'SemVer 2.0.0: beta.10 > beta.2',
    );
    assert.equal(compareSemver('0.1.2-beta.2', '0.1.2-beta.10'), -1);
    assert.equal(
      compareSemver('0.1.2-alpha.1', '0.1.2-alpha.beta'),
      -1,
      'SemVer 2.0.0: numeric < non-numeric',
    );
    assert.equal(
      compareSemver('0.1.2-beta.2', '0.1.2-beta.2.1'),
      -1,
      'SemVer 2.0.0: longer prerelease > shorter',
    );

    for (const actor of ['shell', 'cli']) {
      const nullRoot = join(workDir, `r21-null-tx-${actor}`);
      const nullApp = join(nullRoot, 'Agent Hub Host Manager.app');
      const nullUpd = new HostDesktopUpdater({
        currentVersion: '0.1.0',
        channel: 'stable',
        stateDir: nullRoot,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: nullApp,
        deferReconciliation: true,
      });
      nullUpd.stopBackgroundChecks();
      const nullUpdates = join(nullRoot, 'desktop-updates');
      const nullTx = join(nullUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      const nullLock = `${nullTx}${SWAP_LOCK_FILENAME_SUFFIX}`;
      const nullStage = join(nullRoot, '.agent-hub-update-tx-r21-null');
      mkdirSync(nullStage, { recursive: true });
      writeFileSync(join(nullStage, 'keep.txt'), 'keep-null-stage');
      writeFileSync(nullTx, 'null\n');
      writeFileSync(
        nullLock,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-null-init',
          transactionId: 'tx-r21-null',
          phase: 'init',
          target: nullApp,
          prev: `${nullApp}.prev.tx-r21-null`,
          stage: nullStage,
        }),
      );
      const nullRes =
        actor === 'shell'
          ? spawnSync('/bin/sh', [join(nullUpdates, 'recover-swap.sh')], {
              cwd: tmpdir(),
              env: { PATH: '/usr/bin:/bin' },
              encoding: 'utf8',
              timeout: 10_000,
            })
          : spawnSync(process.execPath, ['scripts/desktop-service.mjs', 'recover-desktop-update'], {
              env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: nullRoot },
              encoding: 'utf8',
              timeout: 10_000,
            });
      const nullJson = JSON.parse(nullRes.stdout);
      assert.equal(
        nullJson.recovered,
        false,
        `${actor} must NOT clear init lock when tx file is JSON null`,
      );
      assert.equal(nullJson.reason, 'INVALID_TRANSACTION_IDENTITY');
      assert.equal(existsSync(join(nullStage, 'keep.txt')), true);
      assert.equal(existsSync(nullLock), true);
      assert.equal(readFileSync(nullTx, 'utf8'), 'null\n');

      // R20-P1 #2: Boolean noticeAcknowledgedAt & malformed assetSha256 rejected by BOTH Shell & CLI!
      rmSync(nullLock, { force: true });
      for (const badRecord of [
        {
          version: 1,
          transactionId: 'tx-r21-bool-ack',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          noticeAcknowledgedAt: true,
        },
        {
          version: 1,
          transactionId: 'tx-r21-bad-sha',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          assetSha256: 'not-a-valid-sha256',
          noticeAcknowledgedAt: new Date().toISOString(),
        },
      ]) {
        const rawBad = JSON.stringify(badRecord);
        writeFileSync(nullTx, rawBad);
        const badRecRes =
          actor === 'shell'
            ? spawnSync('/bin/sh', [join(nullUpdates, 'recover-swap.sh')], {
                cwd: tmpdir(),
                env: { PATH: '/usr/bin:/bin' },
                encoding: 'utf8',
                timeout: 10_000,
              })
            : spawnSync(
                process.execPath,
                ['scripts/desktop-service.mjs', 'recover-desktop-update'],
                {
                  env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: nullRoot },
                  encoding: 'utf8',
                  timeout: 10_000,
                },
              );
        const badRecJson = JSON.parse(badRecRes.stdout);
        assert.equal(badRecJson.recovered, false);
        assert.equal(badRecJson.reason, 'INVALID_TRANSACTION_IDENTITY');
        assert.equal(readFileSync(nullTx, 'utf8'), rawBad);
      }
    }

    // R20-P1 #2 in startup reconciliation AND installDownloadedUpdate guard:
    // Boolean noticeAcknowledgedAt and malformed assetSha256 MUST surface outcome-unknown AND block install overwrite!
    const r21MalRoot = join(workDir, 'r21-malformed-ack-sha');
    const r21MalApp = join(r21MalRoot, 'Agent Hub Host Manager.app');
    mkdirSync(join(r21MalApp, 'Contents'), { recursive: true });
    const r21MalUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: r21MalRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: r21MalApp,
      feedUrl: `${concServer.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
      deferReconciliation: true,
      executeInstall: async () => {
        throw new Error('must never overwrite malformed ack/sha record');
      },
    });
    const r21MalTx = join(r21MalRoot, 'desktop-updates', DESKTOP_UPDATE_TRANSACTION_FILENAME);
    for (const badTx of [
      {
        version: 1,
        transactionId: 'tx-r21-bool-ack-2',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        noticeAcknowledgedAt: true,
      },
      {
        version: 1,
        transactionId: 'tx-r21-bad-sha-2',
        stage: 'failed',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: 'bad-digest',
        noticeAcknowledgedAt: new Date().toISOString(),
      },
    ]) {
      rmSync(r21MalTx, { force: true });
      const chk = await r21MalUpd.checkForUpdates();
      if (chk.status === 'available')
        assert.equal((await r21MalUpd.downloadUpdate()).status, 'downloaded');
      const raw = JSON.stringify(badTx);
      writeFileSync(r21MalTx, raw);
      const notice = r21MalUpd.reconcilePendingTransaction();
      assert.equal(notice?.outcome, 'outcome-unknown');
      assert.match(notice?.message ?? '', /INVALID_TRANSACTION_IDENTITY/);
      const instBlocked = await r21MalUpd.installDownloadedUpdate();
      assert.equal(instBlocked.accepted, false);
      assert.equal(instBlocked.state.errorCode, 'SWAP_IN_PROGRESS');
      assert.equal(readFileSync(r21MalTx, 'utf8'), raw);
    }
    r21MalUpd.stopBackgroundChecks();

    // R20-P1 #3: In-app-first legacy store (same sequence, NO saved minSecurityVersion) MUST persist minSecurityVersion!
    const legacySecDir = join(workDir, 'r21-legacy-inapp-sec-floor');
    const legacySecHost = join(workDir, 'r21-legacy-sec-host');
    mkdirSync(legacySecDir, { recursive: true });
    writeFileSync(
      join(legacySecDir, 'desktop-manager-state-v1.json'),
      JSON.stringify({
        version: 1,
        peers: {},
        inboundAliases: {},
        lastInboundSnapshot: { checkedAt: null, bindings: [] },
        manifestPolicy: { channel: 'stable', minAcceptedSequence: 10 },
        diagnostics: [],
      }),
    );
    const legacyStore1 = new DesktopManagerStore(legacySecDir);
    assert.equal(legacyStore1.getManifestPolicy().minSecurityVersion, undefined);
    const sameSeqPayload = buildManifestPayload({
      appVersion: '0.1.2',
      sequence: 10,
      assets: [],
    });
    sameSeqPayload.minSecurityVersion = '0.1.2';
    const sameSeqSigned = createSignedManifest(sameSeqPayload, 'k1', privateKey);
    const legacyCtrl1 = new HostDesktopServiceController(legacyStore1, {
      hostStateDir: legacySecHost,
      appVersion: '0.1.2',
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      signedReleaseManifest: sameSeqSigned,
    });
    // Call ONLY in-app checkForUpdates() (returns up_to_date at same sequence 10!) — MUST still persist minSecurityVersion '0.1.2'!
    const inAppSameSeq = await legacyCtrl1.checkForUpdates();
    assert.equal(inAppSameSeq.status, 'up_to_date');
    assert.equal(legacyStore1.getManifestPolicy().minSecurityVersion, '0.1.2');

    // Restart after rollback to v0.1.0 -> higher-sequence manifest (seq 11) with appVersion 0.1.1 MUST be rejected!
    const legacyStore2 = new DesktopManagerStore(legacySecDir);
    assert.equal(legacyStore2.getManifestPolicy().minSecurityVersion, '0.1.2');
    const legacyCtrl2 = new HostDesktopServiceController(legacyStore2, {
      hostStateDir: legacySecHost,
      appVersion: '0.1.0',
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      signedReleaseManifest: downgradeSigned,
    });
    const postRbInApp = await legacyCtrl2.checkForUpdates();
    assert.equal(postRbInApp.status, 'error');
    assert.equal(postRbInApp.errorCode, 'SECURITY_VERSION_TOO_OLD');
    const postRbManual = await legacyCtrl2.getDownloadsSnapshot();
    assert.equal(postRbManual.manifestVerified, false);

    // 4w. R22 Regressions for R21-P1 #1 (strict JSON string type & real Gregorian UTC date parity between Perl & TS)
    // and R21-P1 #2 (BigInt arbitrary-precision SemVer 2.0.0 comparator & strict SemVer 2.0.0 grammar)!
    assert.equal(
      compareSemver('0.1.2-beta.9007199254740993', '0.1.2-beta.9007199254740992'),
      1,
      'BigInt SemVer 2.0.0 must preserve precision beyond Number.MAX_SAFE_INTEGER',
    );
    assert.equal(compareSemver('0.1.2-beta.9007199254740992', '0.1.2-beta.9007199254740993'), -1);
    assert.equal(
      compareSemver('9007199254740993.0.0', '9007199254740992.0.0'),
      1,
      'BigInt major component must preserve precision beyond 53 bits',
    );
    assert.equal(
      compareSemver('0.1.2+build.1', '0.1.2+build.2'),
      0,
      'SemVer 2.0.0 §10: +build metadata MUST be accepted and ignored for precedence',
    );
    for (const badVer of ['01.0.0', '0.01.0', '0.1.0-01', '0.1.0-beta..1', '0.1.0+']) {
      assert.throws(
        () => compareSemver(badVer, '0.1.0'),
        /版本号格式无效/,
        `SemVer 2.0.0 must reject malformed version ${badVer}`,
      );
    }
    // Verify BigInt security floor enforcement in verifySignedReleaseManifest!
    const bigIntFloorPayload = buildManifestPayload({
      appVersion: '0.1.2-beta.9007199254740992',
      sequence: 12,
      assets: [],
    });
    bigIntFloorPayload.minSecurityVersion = '0.1.0';
    const bigIntFloorSigned = createSignedManifest(bigIntFloorPayload, 'k1', privateKey);
    assert.throws(
      () =>
        verifySignedReleaseManifest(bigIntFloorSigned, {
          trustAnchors: [{ keyId: 'k1', publicKeyPem }],
          expectedChannel: 'stable',
          minAcceptedSequence: 1,
          minSecurityVersion: '0.1.2-beta.9007199254740993',
        }),
      /低于本机最低安全版本/,
    );

    // Shell (recover-swap.sh) AND Host CLI (recover-desktop-update) parity on JSON numeric transactionId,
    // impossible Gregorian UTC dates, leading-zero SemVer, and valid leap date + +build metadata!
    for (const actor of ['shell', 'cli']) {
      const r22Root = join(workDir, `r22-parity-${actor}`);
      const r22App = join(r22Root, 'Agent Hub Host Manager.app');
      const r22Upd = new HostDesktopUpdater({
        currentVersion: '0.1.0',
        channel: 'stable',
        stateDir: r22Root,
        platform: 'darwin',
        arch: 'arm64',
        appBundlePath: r22App,
        deferReconciliation: true,
      });
      r22Upd.stopBackgroundChecks();
      const r22Updates = join(r22Root, 'desktop-updates');
      const r22Tx = join(r22Updates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      const r22Lock = `${r22Tx}${SWAP_LOCK_FILENAME_SUFFIX}`;
      const runR22Actor = () =>
        actor === 'shell'
          ? spawnSync('/bin/sh', [join(r22Updates, 'recover-swap.sh')], {
              cwd: tmpdir(),
              env: { PATH: '/usr/bin:/bin' },
              encoding: 'utf8',
              timeout: 10_000,
            })
          : spawnSync(process.execPath, ['scripts/desktop-service.mjs', 'recover-desktop-update'], {
              env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: r22Root },
              encoding: 'utf8',
              timeout: 10_000,
            });

      // (a) Numeric JSON transactionId alongside dead init lock -> REFUSED identically in Shell & CLI!
      const r22Stage = join(r22Root, '.agent-hub-update-tx-r22-numid');
      mkdirSync(r22Stage, { recursive: true });
      writeFileSync(join(r22Stage, 'keep.txt'), 'keep-numid');
      const numIdTxRaw = JSON.stringify({
        version: 1,
        transactionId: 12345,
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
      });
      writeFileSync(r22Tx, numIdTxRaw);
      writeFileSync(
        r22Lock,
        JSON.stringify({
          pid: 999999,
          lockToken: 'tok-r22-numid',
          transactionId: 'tx-r22-numid',
          phase: 'init',
          target: r22App,
          prev: `${r22App}.prev.tx-r22-numid`,
          stage: r22Stage,
        }),
      );
      const numIdOut = JSON.parse(runR22Actor().stdout);
      assert.equal(numIdOut.recovered, false, `${actor} must reject numeric JSON transactionId`);
      assert.equal(numIdOut.reason, 'INVALID_TRANSACTION_IDENTITY');
      assert.equal(existsSync(join(r22Stage, 'keep.txt')), true);
      assert.equal(existsSync(r22Lock), true);
      assert.equal(readFileSync(r22Tx, 'utf8'), numIdTxRaw);
      rmSync(r22Lock, { force: true });

      // (b) Impossible UTC dates & leading-zero SemVer rejected identically by Shell & CLI!
      for (const badTx of [
        {
          version: 1,
          transactionId: 'tx-r22-bad-month',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          noticeAcknowledgedAt: '2026-13-01T00:00:00Z',
        },
        {
          version: 1,
          transactionId: 'tx-r22-bad-feb30',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          noticeAcknowledgedAt: '2026-02-30T00:00:00Z',
        },
        {
          version: 1,
          transactionId: 'tx-r22-nonleap-feb29',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          noticeAcknowledgedAt: '2026-02-29T00:00:00Z',
        },
        {
          version: 1,
          transactionId: 'tx-r22-leadzero-ver',
          stage: 'succeeded',
          fromVersion: '01.0.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
        },
      ]) {
        writeFileSync(r22Tx, JSON.stringify(badTx));
        const badOut = JSON.parse(runR22Actor().stdout);
        assert.equal(badOut.recovered, false, `${actor} must reject ${badTx.transactionId}`);
        assert.equal(badOut.reason, 'INVALID_TRANSACTION_IDENTITY');
      }

      // (c) Valid leap-year UTC date (2028-02-29) AND +build metadata accepted cleanly!
      writeFileSync(
        r22Tx,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-r22-valid-leap',
          stage: 'succeeded',
          fromVersion: '0.1.0+build.1',
          targetVersion: '0.1.1+build.42',
          assetFilename: 'AgentHub-0.1.1.zip',
          noticeAcknowledgedAt: '2028-02-29T23:59:59.123Z',
        }),
      );
      const okOut = JSON.parse(runR22Actor().stdout);
      assert.equal(okOut.recovered, false);
      assert.equal(
        okOut.reason,
        'NO_INTERRUPTED_SWAP',
        `${actor} must accept valid leap date & +build SemVer`,
      );

      // 4x. R23/R24 Regressions:
      // (1) R22-P1-01 & R23-P1-01: Invalid lock owner fields (null prev/stage, numeric target, boolean assetFilename,
      // and PID > Number.MAX_SAFE_INTEGER) across init, rollback (with real .prev backup!), AND succeeded_locked
      // MUST return INVALID_LOCK_OWNER in BOTH Shell & Host CLI while preserving tx bytes, lock bytes, backup & stage!
      // AND a live PID written as integer-valued JSON decimal (${process.pid}.0) MUST be detected as ALIVE!
      const r23Stage = join(r22Root, '.agent-hub-update-tx-r23-owner');
      const r23Prev = `${r22App}.prev.tx-r23-owner`;
      mkdirSync(r23Stage, { recursive: true });
      mkdirSync(join(r23Prev, 'Contents'), { recursive: true });
      writeFileSync(join(r23Stage, 'keep.txt'), 'keep-r23');
      writeFileSync(join(r23Prev, 'Contents', 'keep-prev.txt'), 'keep-prev');
      for (const [txStageLabel, txStageVal] of [
        ['succeeded', 'succeeded'],
        ['rollback', 'installer-launch-requested'],
      ]) {
        const txRaw = JSON.stringify({
          version: 1,
          transactionId: 'tx-r23-owner',
          stage: txStageVal,
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          expectedAppBundlePath: r22App,
          prevBackupPath: r23Prev,
        });
        writeFileSync(r22Tx, txRaw);
        for (const [caseName, lockRaw] of [
          [
            `${txStageLabel}-init-null-prev`,
            JSON.stringify({
              pid: 999999,
              lockToken: 'tok-1',
              transactionId: 'tx-r23-owner',
              phase: 'init',
              target: r22App,
              prev: null,
              stage: r23Stage,
            }),
          ],
          [
            `${txStageLabel}-swap-null-stage`,
            JSON.stringify({
              pid: 999999,
              lockToken: 'tok-2',
              transactionId: 'tx-r23-owner',
              phase: 'swapping',
              target: r22App,
              prev: r23Prev,
              stage: null,
            }),
          ],
          [
            `${txStageLabel}-numeric-target`,
            JSON.stringify({
              pid: 999999,
              lockToken: 'tok-3',
              transactionId: 'tx-r23-owner',
              phase: 'swapping',
              target: 12345,
              prev: '',
              stage: '',
            }),
          ],
          [
            `${txStageLabel}-bool-asset`,
            JSON.stringify({
              pid: 999999,
              lockToken: 'tok-4',
              transactionId: 'tx-r23-owner',
              phase: 'swapping',
              target: r22App,
              prev: r23Prev,
              stage: '',
              assetFilename: true,
            }),
          ],
          [
            `${txStageLabel}-out-of-os-pid-range`,
            `{"pid":2147483648,"lockToken":"tok-5a","transactionId":"tx-r23-owner","phase":"swapping","target":${JSON.stringify(r22App)},"prev":${JSON.stringify(r23Prev)},"stage":""}`,
          ],
          [
            `${txStageLabel}-unsafe-pid`,
            `{"pid":9007199254740992,"lockToken":"tok-5","transactionId":"tx-r23-owner","phase":"swapping","target":${JSON.stringify(r22App)},"prev":${JSON.stringify(r23Prev)},"stage":""}`,
          ],
        ]) {
          writeFileSync(r22Lock, lockRaw);
          const badOwnerRes = runR22Actor();
          const badOwnerOut = JSON.parse(badOwnerRes.stdout);
          assert.equal(badOwnerOut.recovered, false, `${actor} must reject ${caseName}`);
          assert.equal(
            badOwnerOut.reason,
            'INVALID_LOCK_OWNER',
            `${actor} must return INVALID_LOCK_OWNER for ${caseName}`,
          );
          assert.equal(
            readFileSync(r22Lock, 'utf8'),
            lockRaw,
            `${actor} must preserve exact lock bytes for ${caseName}`,
          );
          assert.equal(
            readFileSync(r22Tx, 'utf8'),
            txRaw,
            `${actor} must preserve exact tx bytes for ${caseName}`,
          );
          assert.equal(existsSync(join(r23Stage, 'keep.txt')), true);
          assert.equal(existsSync(join(r23Prev, 'Contents', 'keep-prev.txt')), true);
        }
      }
      // Live PID formatted as JSON decimal integer (${process.pid}.0) MUST be treated as ALIVE (never inactive!)
      const floatPidLock = `{"pid":${process.pid}.0,"lockToken":"tok-live-float","transactionId":"tx-r23-owner","phase":"swapping","target":${JSON.stringify(r22App)},"prev":${JSON.stringify(r23Prev)},"stage":""}`;
      writeFileSync(r22Lock, floatPidLock);
      const floatPidOut = JSON.parse(runR22Actor().stdout);
      assert.equal(floatPidOut.recovered, false);
      assert.equal(
        floatPidOut.reason,
        'SWAP_HELPER_STILL_ACTIVE',
        `${actor} must treat integer-valued JSON decimal PID (${process.pid}.0) as alive`,
      );
      assert.equal(readFileSync(r22Lock, 'utf8'), floatPidLock);
      rmSync(r22Lock, { force: true });

      // (2) R22-P1-02 & R23-P1-02: Unquoted 64-digit JSON number, Unicode (> U+00FF), AND non-ASCII Unicode digits
      // (Arabic-Indic ٠١٢ in SemVer & UTC timestamp) MUST return structured INVALID_TRANSACTION_IDENTITY in BOTH Shell & CLI!
      const raw64DigitId =
        '{"version":1,"transactionId":1111111111111111111111111111111111111111111111111111111111111111,"stage":"succeeded","fromVersion":"0.1.0","targetVersion":"0.1.1","assetFilename":"AgentHub-0.1.1.zip"}';
      writeFileSync(r22Tx, raw64DigitId);
      const res64 = runR22Actor();
      const out64 = JSON.parse(res64.stdout);
      assert.equal(
        out64.recovered,
        false,
        `${actor} must reject 64-digit JSON number transactionId`,
      );
      assert.equal(out64.reason, 'INVALID_TRANSACTION_IDENTITY');

      for (const unicodeBad of [
        {
          version: 1,
          transactionId: 'tx-r23-unicode-ver',
          stage: 'succeeded',
          fromVersion: '版本-中文-🚀',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
        },
        {
          version: 1,
          transactionId: 'tx-r23-unicode-ack',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          noticeAcknowledgedAt: '2026-12-07T00:00:00Z-中文',
        },
        {
          version: 1,
          transactionId: '事务-中文-🚀',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
        },
        {
          version: 1,
          transactionId: 'tx-r24-arabic-semver',
          stage: 'succeeded',
          fromVersion: '٠.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
        },
        {
          version: 1,
          transactionId: 'tx-r24-arabic-utc',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          noticeAcknowledgedAt: '٢٠٢٦-02-28T00:00:00Z',
        },
      ]) {
        writeFileSync(r22Tx, JSON.stringify(unicodeBad));
        const uniRes = runR22Actor();
        const uniOut = JSON.parse(uniRes.stdout);
        assert.equal(
          uniOut.recovered,
          false,
          `${actor} must return structured rejection on ${unicodeBad.transactionId}`,
        );
        assert.equal(uniOut.reason, 'INVALID_TRANSACTION_IDENTITY');
      }
    }

    // (3) R22-P1-03: verifySignedReleaseManifest MUST reject v-prefixed or whitespace-padded appVersion,
    // manifest minSecurityVersion, AND policy.minSecurityVersion!
    for (const badManifestVer of ['v0.1.1', ' 0.1.1', '0.1.1 ']) {
      const badAppVerPayload = buildManifestPayload({
        appVersion: badManifestVer,
        sequence: 13,
        assets: [],
      });
      assert.throws(
        () =>
          verifySignedReleaseManifest(createSignedManifest(badAppVerPayload, 'k1', privateKey), {
            trustAnchors: [{ keyId: 'k1', publicKeyPem }],
            expectedChannel: 'stable',
            minAcceptedSequence: 1,
          }),
        /严格 SemVer 2\.0\.0/,
      );
      const badMinSecPayload = buildManifestPayload({
        appVersion: '0.1.1',
        sequence: 13,
        assets: [],
      });
      badMinSecPayload.minSecurityVersion = badManifestVer;
      assert.throws(
        () =>
          verifySignedReleaseManifest(createSignedManifest(badMinSecPayload, 'k1', privateKey), {
            trustAnchors: [{ keyId: 'k1', publicKeyPem }],
            expectedChannel: 'stable',
            minAcceptedSequence: 1,
          }),
        /严格 SemVer 2\.0\.0/,
      );
      const okPayload = buildManifestPayload({ appVersion: '0.1.1', sequence: 13, assets: [] });
      assert.throws(
        () =>
          verifySignedReleaseManifest(createSignedManifest(okPayload, 'k1', privateKey), {
            trustAnchors: [{ keyId: 'k1', publicKeyPem }],
            expectedChannel: 'stable',
            minAcceptedSequence: 1,
            minSecurityVersion: badManifestVer,
          }),
        /本机最低安全版本格式无效/,
      );
    }

    // (4) R22-P2-01 & R23-P2-01: HostDesktopUpdater records independently computed stagedFileSha256
    // on BOTH fresh download AND disk cache reuse, AND clears both stagedFileVerified & stagedFileSha256 on ANY error!
    const r23ObsRoot = join(workDir, 'r23-observed-sha');
    const r23ObsApp = join(r23ObsRoot, 'Agent Hub Host Manager.app');
    mkdirSync(join(r23ObsApp, 'Contents'), { recursive: true });
    let obsFailLaunch = false;
    const r23ObsUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: r23ObsRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: r23ObsApp,
      feedUrl: `${concServer.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
      executeInstall: async () => {
        if (obsFailLaunch) {
          throw Object.assign(new Error('Simulated install launch error'), {
            code: 'INSTALL_LAUNCH_FAILED',
          });
        }
      },
    });
    const obsChk = await r23ObsUpd.checkForUpdates();
    assert.equal(obsChk.status, 'available');
    assert.equal(obsChk.stagedFileSha256, undefined);
    const obsDl = await r23ObsUpd.downloadUpdate();
    assert.equal(obsDl.status, 'downloaded');
    assert.equal(obsDl.stagedFileVerified, true);
    assert.equal(obsDl.stagedFileSha256, concZip.sha);
    r23ObsUpd.stopBackgroundChecks();

    // Second instance reusing already-staged cache file on disk MUST also compute & emit stagedFileSha256!
    const r23ReuseUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: r23ObsRoot,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: r23ObsApp,
      feedUrl: `${concServer.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
      executeInstall: async () => {
        throw Object.assign(new Error('Simulated install launch error'), {
          code: 'INSTALL_LAUNCH_FAILED',
        });
      },
    });
    const reuseChk = await r23ReuseUpd.checkForUpdates();
    assert.equal(reuseChk.status, 'downloaded');
    assert.equal(reuseChk.stagedFileVerified, true);
    assert.equal(reuseChk.stagedFileSha256, concZip.sha);
    // Error during install MUST clear BOTH stagedFileVerified and stagedFileSha256!
    obsFailLaunch = true;
    const errInst = await r23ReuseUpd.installDownloadedUpdate();
    assert.equal(errInst.accepted, false);
    assert.equal(errInst.state.status, 'error');
    assert.equal(errInst.state.stagedFileVerified, false);
    assert.equal(errInst.state.stagedFileSha256, undefined);
    r23ReuseUpd.stopBackgroundChecks();

    // (5) Bounded reconcileDesktopUpdateTransaction subprocess timeout returns explicit failed + outcome-unknown notice!
    const toRoot = join(workDir, 'r17-reconcile-timeout');
    const toUpdates = join(toRoot, 'desktop-updates');
    mkdirSync(toUpdates, { recursive: true });
    writeFileSync(
      join(toUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME),
      JSON.stringify({
        version: 1,
        transactionId: 'tx-timeout-1',
        stage: 'succeeded',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip',
      }),
    );
    const toRes = reconcileDesktopUpdateTransaction(toUpdates, {
      currentVersion: '0.1.1',
      timeoutMs: 1,
    });
    assert.equal(
      toRes.failed,
      true,
      'subprocess timeout MUST return failed: true (never silent empty result)',
    );
    assert.equal(toRes.notice?.outcome, 'outcome-unknown');
    assert.match(toRes.notice?.message ?? '', /recover-swap\.sh/);
    assert.match(toRes.notice?.message ?? '', /recover-desktop-update/);

    // 4q. R12-P1 #4: Real Electron binary (ELECTRON_RUN_AS_NODE=1) executes post-commit dead-helper cleanup cleanly!
    const electronRunBin = existsSync(
      'apps/host-desktop/out/Agent Hub Host Manager-darwin-arm64/Agent Hub Host Manager.app/Contents/MacOS/AgentHubHostManager',
    )
      ? 'apps/host-desktop/out/Agent Hub Host Manager-darwin-arm64/Agent Hub Host Manager.app/Contents/MacOS/AgentHubHostManager'
      : 'apps/host-desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
    if (existsSync(electronRunBin)) {
      const elecRoot = join(workDir, 'electron-post-commit');
      const elecUpdates = join(elecRoot, 'desktop-updates');
      mkdirSync(elecUpdates, { recursive: true });
      const elecPrev = join(elecRoot, 'Agent Hub Host Manager.app.prev.tx-elec-1');
      const elecStage = join(elecRoot, '.agent-hub-update-tx-elec-1');
      mkdirSync(join(elecPrev, 'Contents'), { recursive: true });
      mkdirSync(elecStage, { recursive: true });
      const elecZip = join(elecUpdates, 'AgentHub-0.1.1.zip');
      writeFileSync(elecZip, 'elec-zip');
      const elecTxPath = join(elecUpdates, DESKTOP_UPDATE_TRANSACTION_FILENAME);
      writeFileSync(
        elecTxPath,
        JSON.stringify({
          version: 1,
          transactionId: 'tx-elec-1',
          stage: 'succeeded',
          fromVersion: '0.1.0',
          targetVersion: '0.1.1',
          assetFilename: 'AgentHub-0.1.1.zip',
          assetSha256: 'f'.repeat(64),
          expectedAppBundlePath: join(elecRoot, 'Agent Hub Host Manager.app'),
          prevBackupPath: elecPrev,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
      writeFileSync(
        `${elecTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
        JSON.stringify({
          pid: 999999,
          lockToken: 'elec-dead-tok',
          transactionId: 'tx-elec-1',
          phase: 'swapping',
          target: join(elecRoot, 'Agent Hub Host Manager.app'),
          prev: elecPrev,
          stage: elecStage,
          assetFilename: 'AgentHub-0.1.1.zip',
        }),
      );
      const elecRes = spawnSync(
        electronRunBin,
        [
          '--input-type=module',
          '-e',
          `import { reconcileDesktopUpdateTransaction } from './packages/service-runtime/dist/release-manifest.js'; console.log(JSON.stringify({ first: reconcileDesktopUpdateTransaction(${JSON.stringify(elecUpdates)}, { currentVersion: '0.1.1' }), second: reconcileDesktopUpdateTransaction(${JSON.stringify(elecUpdates)}, { currentVersion: '0.1.1' }) }));`,
        ],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
      assert.equal(elecRes.status, 0, elecRes.stderr);
      const elecParsed = JSON.parse(elecRes.stdout.trim());
      assert.equal(elecParsed.first.notice?.outcome, 'succeeded');
      assert.equal(
        elecParsed.second.notice,
        undefined,
        'second call must not repeat acknowledged notice',
      );
      assert.equal(existsSync(elecPrev), false);
      assert.equal(existsSync(elecStage), false);
      assert.equal(existsSync(elecZip), false);
      assert.equal(existsSync(`${elecTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`), false);
    }

    // 4j. Double rename failure in apply-swap.sh (mv NEW->TARGET fails AND mv PREV->TARGET fails):
    // MUST preserve swap-lock.json, .prev, and installer-launch-requested tx so out-of-app recovery can restore!
    const dblRoot = join(workDir, 'double-rename-fail');
    const dblTarget = join(dblRoot, 'Agent Hub Host Manager.app');
    const dblPrev = `${dblTarget}.prev.tx-dbl-1`;
    const dblStage = join(dblRoot, '.agent-hub-update-tx-dbl-1');
    const dblNewApp = join(dblStage, 'Agent Hub Host Manager.app');
    const dblTxPath = join(dblRoot, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    const fakeBinDir = join(dblRoot, 'fake-bin');
    mkdirSync(join(dblTarget, 'Contents'), { recursive: true });
    mkdirSync(join(dblNewApp, 'Contents'), { recursive: true });
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(join(dblTarget, 'Contents', 'version.txt'), '0.1.0-dbl-orig');
    writeFileSync(
      dblTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-dbl-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: dblTarget,
        prevBackupPath: dblPrev,
      }),
    );
    const mvCounter = join(dblRoot, 'mv-count');
    writeFileSync(mvCounter, '0');
    const fakeMv = join(fakeBinDir, 'mv');
    writeFileSync(
      fakeMv,
      `#!/bin/sh
c=$(cat "${mvCounter}")
c=$((c + 1))
printf '%s' "$c" > "${mvCounter}"
if [ "$c" -eq 1 ]; then
  exec /bin/mv "$@"
fi
exit 1
`,
      { mode: 0o755 },
    );
    chmodSync(fakeMv, 0o755);
    const dblScript = join(dblStage, 'apply-swap.sh');
    writeFileSync(dblScript, buildMacOsSwapHelperScript(), { mode: 0o700 });
    const dblRes = spawnSync(
      '/bin/sh',
      [
        dblScript,
        '0',
        dblTarget,
        dblNewApp,
        dblPrev,
        dblStage,
        dblTxPath,
        'tx-dbl-1',
        'exec',
        '4',
        '0.1.1',
      ],
      { env: { PATH: `${fakeBinDir}:/usr/bin:/bin` }, encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(dblRes.status, 1);
    assert.equal(
      existsSync(`${dblTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`),
      true,
      'lock MUST stay on double rename failure',
    );
    assert.equal(existsSync(dblPrev), true, '.prev MUST stay on double rename failure');
    assert.equal(existsSync(dblTarget), false);
    assert.equal(JSON.parse(readFileSync(dblTxPath, 'utf8')).stage, 'installer-launch-requested');
    // Now out-of-app recovery takes over and restores .prev -> target cleanly!
    const dblRecover = recoverInterruptedMacOsSwap(dblRoot);
    assert.equal(dblRecover.recovered, true);
    assert.equal(dblRecover.restoredPrev, true);
    assert.equal(
      readFileSync(join(dblTarget, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-dbl-orig',
    );
    assert.equal(existsSync(`${dblTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`), false);
    assert.equal(JSON.parse(readFileSync(dblTxPath, 'utf8')).stage, 'failed');

    // 4k. Real lock-held macOS swap helper E2E: helper holds lock -> new app writes ready signal ->
    // helper commits succeeded & deletes .prev + staged ZIP -> reconcilePendingTransaction surfaces UI notice once!
    const e2eSwapState = join(workDir, 'e2e-real-helper-state');
    const e2eUpdatesDir = join(e2eSwapState, 'desktop-updates');
    mkdirSync(e2eUpdatesDir, { recursive: true });
    const e2eTarget = join(e2eSwapState, 'Agent Hub Host Manager.app');
    const e2ePrev = `${e2eTarget}.prev.tx-real-helper-1`;
    const e2eChildEnvProbe = join(e2eSwapState, 'child-env-probe.txt');
    const e2eStage = join(e2eSwapState, '.stage-e2e');
    const e2eNewApp = join(e2eStage, 'Agent Hub Host Manager.app');
    const e2eStagedZip = join(e2eUpdatesDir, 'AgentHub-0.1.1.zip');
    writeFileSync(e2eStagedZip, 'dummy-zip-payload');
    mkdirSync(join(e2eTarget, 'Contents', 'MacOS'), { recursive: true });
    mkdirSync(join(e2eNewApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(e2eTarget, 'Contents', 'version.txt'), '0.1.0');
    writeFileSync(join(e2eNewApp, 'Contents', 'version.txt'), '0.1.1');
    const e2eTxPath = join(e2eUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      e2eTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-real-helper-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        assetSha256: 'a'.repeat(64),
        prevBackupPath: e2ePrev,
        expectedAppBundlePath: e2eTarget,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    // New binary records whether mutex env vars were cleared, then sleeps briefly waiting for ready signal
    const e2eNewBin = join(e2eNewApp, 'Contents', 'MacOS', 'AgentHubHostManager');
    writeFileSync(
      e2eNewBin,
      `#!/bin/sh\nprintf '%s|%s' "\${AH_SWAP_MUTEX_HELD:-}" "\${AH_SWAP_MUTEX_PID:-}" > ${JSON.stringify(e2eChildEnvProbe)}\nsleep 2\n`,
      { mode: 0o755 },
    );
    chmodSync(e2eNewBin, 0o755);
    const e2eScript = join(e2eStage, 'apply-swap.sh');
    writeFileSync(e2eScript, buildMacOsSwapHelperScript(), { mode: 0o700 });
    const helperChild = spawn(
      '/bin/sh',
      [
        e2eScript,
        '0',
        e2eTarget,
        e2eNewApp,
        e2ePrev,
        e2eStage,
        e2eTxPath,
        'tx-real-helper-1',
        'exec',
        '50',
        '0.1.1',
        e2eStagedZip,
      ],
      { stdio: 'ignore' },
    );
    // Wait until helper acquires lock and swaps target
    for (let i = 0; i < 30; i += 1) {
      if (existsSync(`${e2eTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`) && existsSync(e2ePrev)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const bootedUpdater = new HostDesktopUpdater({
      currentVersion: '0.1.1',
      channel: 'stable',
      stateDir: e2eSwapState,
      platform: 'darwin',
      arch: 'arm64',
      appBundlePath: e2eTarget,
      deferReconciliation: true,
    });
    // While helper holds lock, reconcile writes ready signal and defers final notice
    assert.equal(bootedUpdater.reconcilePendingTransaction(), undefined);
    const helperExit = await new Promise((resolveExit) => helperChild.once('exit', resolveExit));
    assert.equal(helperExit, 0);
    assert.equal(existsSync(e2ePrev), false, 'helper must remove .prev on commit');
    assert.equal(existsSync(e2eStagedZip), false, 'helper must remove staged ZIP on commit');
    assert.equal(existsSync(`${e2eTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`), false);
    assert.equal(
      readFileSync(e2eChildEnvProbe, 'utf8'),
      '|',
      'apply-swap.sh MUST unset AH_SWAP_MUTEX_HELD and AH_SWAP_MUTEX_PID before launching new app',
    );
    // Follow-up timer or immediate reconcile surfaces the committed terminal notice ONCE!
    const finalNotice =
      bootedUpdater.getState().reconciledNotice ?? bootedUpdater.reconcilePendingTransaction();
    assert.equal(finalNotice?.outcome, 'succeeded');
    assert.equal(finalNotice?.targetVersion, '0.1.1');
    assert.equal(
      bootedUpdater.reconcilePendingTransaction(),
      undefined,
      'acknowledged notice must not repeat',
    );
    bootedUpdater.stopBackgroundChecks();

    // 4l. Isolated GUI-less frozen Host bundle runs desktop-service.mjs recover-desktop-update cleanly!
    const frozenBundleRoot = join(workDir, 'frozen-host-only-bundle');
    mkdirSync(join(frozenBundleRoot, 'scripts'), { recursive: true });
    mkdirSync(join(frozenBundleRoot, 'packages', 'service-runtime'), { recursive: true });
    mkdirSync(join(frozenBundleRoot, 'packages', 'codex-adapter'), { recursive: true });
    mkdirSync(join(frozenBundleRoot, 'packages', 'protocol'), { recursive: true });
    copyFileSync('package.json', join(frozenBundleRoot, 'package.json'));
    for (const file of readdirSync('scripts')) {
      if (file.startsWith('desktop-') && file.endsWith('.mjs')) {
        copyFileSync(join('scripts', file), join(frozenBundleRoot, 'scripts', file));
      }
    }
    cpSync(
      'packages/service-runtime/dist',
      join(frozenBundleRoot, 'packages/service-runtime/dist'),
      { recursive: true },
    );
    copyFileSync(
      'packages/service-runtime/package.json',
      join(frozenBundleRoot, 'packages/service-runtime/package.json'),
    );
    cpSync('packages/codex-adapter/dist', join(frozenBundleRoot, 'packages/codex-adapter/dist'), {
      recursive: true,
    });
    copyFileSync(
      'packages/codex-adapter/package.json',
      join(frozenBundleRoot, 'packages/codex-adapter/package.json'),
    );
    cpSync('packages/protocol/dist', join(frozenBundleRoot, 'packages/protocol/dist'), {
      recursive: true,
    });
    copyFileSync(
      'packages/protocol/package.json',
      join(frozenBundleRoot, 'packages/protocol/package.json'),
    );
    mkdirSync(join(frozenBundleRoot, 'node_modules', '@codex-manage'), { recursive: true });
    symlinkSync(
      join(frozenBundleRoot, 'packages', 'protocol'),
      join(frozenBundleRoot, 'node_modules', '@codex-manage', 'protocol'),
    );
    assert.equal(existsSync(join(frozenBundleRoot, 'apps', 'host-desktop')), false);
    const frozenStateDir = join(workDir, 'frozen-recover-state');
    const frozenUpdatesDir = join(frozenStateDir, 'desktop-updates');
    mkdirSync(frozenUpdatesDir, { recursive: true });
    const frozenTarget = join(frozenStateDir, 'Agent Hub Host Manager.app');
    const frozenPrev = `${frozenTarget}.prev.tx-frozen-1`;
    mkdirSync(join(frozenPrev, 'Contents'), { recursive: true });
    writeFileSync(join(frozenPrev, 'Contents', 'version.txt'), '0.1.0-from-frozen-host-cli');
    const frozenTxPath = join(frozenUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    writeFileSync(
      frozenTxPath,
      JSON.stringify({
        version: 1,
        transactionId: 'tx-frozen-1',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHub-0.1.1.zip',
        expectedAppBundlePath: frozenTarget,
        prevBackupPath: frozenPrev,
      }),
    );
    writeFileSync(
      `${frozenTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
      JSON.stringify({
        pid: 999999,
        lockToken: 'frozen-tok-1',
        transactionId: 'tx-frozen-1',
        phase: 'swapping',
        target: frozenTarget,
        prev: frozenPrev,
        stage: '',
      }),
    );
    const frozenCliRes = spawnSync(
      process.execPath,
      [join(frozenBundleRoot, 'scripts/desktop-service.mjs'), 'recover-desktop-update'],
      {
        cwd: frozenBundleRoot,
        env: { PATH: process.env.PATH, HOST_AGENT_STATE_DIR: frozenStateDir },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    assert.equal(frozenCliRes.status, 0, frozenCliRes.stderr);
    const frozenCliJson = JSON.parse(frozenCliRes.stdout);
    assert.equal(frozenCliJson.recovered, true);
    assert.equal(frozenCliJson.restoredPrev, true);
    assert.equal(
      readFileSync(join(frozenTarget, 'Contents', 'version.txt'), 'utf8'),
      '0.1.0-from-frozen-host-cli',
    );

    // 4c. Lock contention: if swap-lock.json is already held, a second helper aborts WITHOUT touching .app/.prev or removing the lock
    const lockFileHeld = `${txPathFail}${SWAP_LOCK_FILENAME_SUFFIX}`;
    writeFileSync(
      lockFileHeld,
      JSON.stringify({
        pid: process.pid,
        lockToken: 'other-holder-token',
        transactionId: 'tx-other',
        phase: 'swapping',
        target: targetAppFail,
        prev: prevFail,
        stage: '',
      }),
    );
    mkdirSync(prevFail, { recursive: true });
    writeFileSync(join(prevFail, 'held-prev.txt'), 'keep-me');
    const stageHeld = join(swapDirFail, '.stage-held');
    mkdirSync(stageHeld, { recursive: true });
    const scriptHeld = join(stageHeld, 'apply-swap.sh');
    writeFileSync(scriptHeld, buildMacOsSwapHelperScript(), { mode: 0o700 });
    const resHeld = spawnSync(
      '/bin/sh',
      [
        scriptHeld,
        '0',
        targetAppFail,
        join(stageHeld, 'New.app'),
        prevFail,
        stageHeld,
        txPathFail,
        'tx-held',
        'exec',
        '2',
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(resHeld.status, 1);
    assert.equal(
      existsSync(lockFileHeld),
      true,
      'contending helper MUST NOT remove existing holder lock',
    );
    assert.equal(readFileSync(join(prevFail, 'held-prev.txt'), 'utf8'), 'keep-me');
    rmSync(lockFileHeld, { force: true });
    rmSync(prevFail, { recursive: true, force: true });

    // 5. Symlink executable escaping .app is rejected as MISSING_EXECUTABLE
    const symStage = join(workDir, 'sym-stage');
    const symApp = join(symStage, 'Agent Hub Host Manager.app');
    mkdirSync(join(symApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(
      join(symApp, 'Contents', 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>${EXPECTED_MACOS_BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>AgentHubHostManager</string>
  <key>CFBundleShortVersionString</key><string>0.1.2</string>
</dict></plist>`,
    );
    symlinkSync('/bin/sh', join(symApp, 'Contents', 'MacOS', 'AgentHubHostManager'));
    const symZipPath = join(workDir, 'sym.zip');
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', symApp, symZipPath], {
      stdio: 'ignore',
    });
    const symBuf = readFileSync(symZipPath);
    const symSha = sha256(symBuf);
    const symServer = await startTestReleaseServer(
      tls,
      new Map([
        [
          '/manifest-v1.json',
          (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify(
                createSignedManifest(
                  buildManifestPayload({
                    appVersion: '0.1.2',
                    sequence: 30,
                    assets: [
                      {
                        id: 'mac-zip',
                        platform: 'darwin',
                        arch: 'arm64',
                        kind: 'darwin-zip',
                        filename: 'sym.zip',
                        url: `${symServer.baseUrl}/assets/sym.zip`,
                        sizeBytes: symBuf.length,
                        sha256: symSha,
                      },
                    ],
                  }),
                  'k1',
                  privateKey,
                ),
              ),
            );
          },
        ],
        [
          '/assets/sym.zip',
          (_req, res) => {
            res.writeHead(200, { 'Content-Length': String(symBuf.length) });
            res.end(symBuf);
          },
        ],
      ]),
    );
    t.after(() => symServer.close());
    const symUpd = new HostDesktopUpdater({
      currentVersion: '0.1.0',
      channel: 'stable',
      stateDir: join(workDir, 'state-sym'),
      platform: 'darwin',
      arch: 'arm64',
      feedUrl: `${symServer.baseUrl}/manifest-v1.json`,
      trustAnchors: [{ keyId: 'k1', publicKeyPem }],
      allowedHostnames: ['127.0.0.1'],
      testCaCertPem: tls.cert,
      getAvailableDiskBytes: () => 500 * 1024 * 1024,
    });
    await symUpd.checkForUpdates();
    const sSym = await symUpd.downloadUpdate();
    assert.equal(sSym.status, 'error');
    assert.equal(sSym.errorCode, 'MISSING_EXECUTABLE');
  }

  // 6. Store updateMinAcceptedSequence rolls back in-memory sequence if disk write fails (EISDIR)
  const roStoreDir = join(workDir, 'ro-store');
  const roStore = new DesktopManagerStore(roStoreDir);
  assert.equal(roStore.getManifestPolicy().minAcceptedSequence, 1);
  const storeFilePath = join(roStoreDir, 'desktop-manager-state-v1.json');
  rmSync(storeFilePath, { force: true });
  mkdirSync(storeFilePath, { recursive: true });
  try {
    assert.throws(() => roStore.updateMinAcceptedSequence(9));
    assert.equal(
      roStore.getManifestPolicy().minAcceptedSequence,
      1,
      'failed disk persist MUST NOT leave inflated sequence floor in memory',
    );
  } finally {
    rmSync(storeFilePath, { recursive: true, force: true });
  }

  // 7. Cold-start corrupted/unreadable state file freezes candidate publication (no downgrade to seq 1!)
  const corruptColdDir = join(workDir, 'corrupt-cold-store');
  mkdirSync(corruptColdDir, { recursive: true });
  writeFileSync(join(corruptColdDir, 'desktop-manager-state-v1.json'), '{not-valid-json');
  const corruptColdStore = new DesktopManagerStore(corruptColdDir);
  assert.equal(corruptColdStore.isSequencePersistenceUncertain(), true);
  const coldUpd = new HostDesktopUpdater({
    currentVersion: '0.1.0',
    channel: 'stable',
    stateDir: join(workDir, 'cold-upd-state'),
    platform: 'darwin',
    arch: 'arm64',
    trustAnchors: [{ keyId: 'k1', publicKeyPem }],
    loadManifestOverride: async () =>
      createSignedManifest(
        buildManifestPayload({ appVersion: '0.1.1', sequence: 1, assets: [] }),
        'k1',
        privateKey,
      ),
    isSequencePersistenceUncertain: () => corruptColdStore.isSequencePersistenceUncertain(),
    confirmSequencePersistence: () => corruptColdStore.confirmPersistedSequenceFloor(),
  });
  const coldCheck = await coldUpd.checkForUpdates();
  assert.equal(coldCheck.status, 'error');
  assert.equal(coldCheck.errorCode, 'SEQUENCE_PERSISTENCE_UNCERTAIN');
  assert.equal(coldUpd.getVerifiedManifest(), null);

  // 7b. Unsupported version: 2 state WITH valid minAcceptedSequence MUST stay frozen even after confirmPersistedSequenceFloor()!
  const v2StoreDir = join(workDir, 'v2-unsupported-store');
  mkdirSync(v2StoreDir, { recursive: true });
  writeFileSync(
    join(v2StoreDir, 'desktop-manager-state-v1.json'),
    JSON.stringify({
      version: 2,
      peers: {},
      manifestPolicy: { channel: 'stable', minAcceptedSequence: 5 },
    }),
  );
  const v2Store = new DesktopManagerStore(v2StoreDir);
  assert.equal(v2Store.isSequencePersistenceUncertain(), true);
  assert.equal(
    v2Store.confirmPersistedSequenceFloor(),
    false,
    'version: 2 state MUST NOT bypass schema validation via confirmPersistedSequenceFloor()',
  );
  assert.equal(v2Store.isSequencePersistenceUncertain(), true);
  const v2Upd = new HostDesktopUpdater({
    currentVersion: '0.1.0',
    channel: 'stable',
    stateDir: join(workDir, 'v2-upd-state'),
    platform: 'darwin',
    arch: 'arm64',
    trustAnchors: [{ keyId: 'k1', publicKeyPem }],
    loadManifestOverride: async () =>
      createSignedManifest(
        buildManifestPayload({ appVersion: '0.1.2', sequence: 6, assets: [] }),
        'k1',
        privateKey,
      ),
    isSequencePersistenceUncertain: () => v2Store.isSequencePersistenceUncertain(),
    confirmSequencePersistence: () => v2Store.confirmPersistedSequenceFloor(),
  });
  const v2Check = await v2Upd.checkForUpdates();
  assert.equal(v2Check.status, 'error');
  assert.equal(v2Check.errorCode, 'SEQUENCE_PERSISTENCE_UNCERTAIN');
  assert.equal(v2Upd.getVerifiedManifest(), null);
  // Also assert production HostDesktopServiceController rejects openTrustedReleaseUrl on version: 2 frozen store!
  const v2Ctrl = new HostDesktopServiceController(v2Store, {
    hostStateDir: join(workDir, 'v2-ctrl-host'),
    appVersion: '0.1.0',
    trustAnchors: [{ keyId: 'k1', publicKeyPem }],
    signedReleaseManifest: createSignedManifest(
      buildManifestPayload({ appVersion: '0.1.2', sequence: 6, assets: [] }),
      'k1',
      privateKey,
    ),
    openExternalUrl: async () => {
      throw new Error('should never open external url on frozen version:2 store');
    },
  });
  await assert.rejects(
    () =>
      v2Ctrl.openTrustedReleaseUrl(
        'https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.2/index.html',
      ),
    /防重放|不可用|拒绝|待确认/,
  );
});

test('in-app update recovery resolves cleanup-pending (win32), dead init lock, and safe corrupted-record reset', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'ah-desktop-inapp-recovery-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // 1. Windows cleanup-pending: staged Setup.exe initially locked/unremovable -> no macOS shell wording,
  //    in-app recoverPendingUpdate() reports CLEANUP_FAILED cleanly while locked, then cleans & acknowledges once unlocked.
  const winStateDir = join(workDir, 'win-cleanup-state');
  const winUpdatesDir = join(winStateDir, 'desktop-updates');
  const winCacheDir = join(winUpdatesDir, 'cache');
  mkdirSync(winCacheDir, { recursive: true });
  const stagedExe = join(winCacheDir, 'Agent-Hub-Host-Manager-Setup-0.1.28-x64.exe');
  writeFileSync(stagedExe, 'fake-windows-setup-bytes');
  const winTxPath = join(winUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  writeFileSync(
    winTxPath,
    JSON.stringify({
      version: 1,
      transactionId: 'tx-win-cleanup-1',
      stage: 'installer-launch-requested',
      fromVersion: '0.1.27',
      targetVersion: '0.1.28',
      assetFilename: 'Agent-Hub-Host-Manager-Setup-0.1.28-x64.exe',
      assetSha256: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  const winUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.28',
    channel: 'stable',
    stateDir: winStateDir,
    platform: 'win32',
    arch: 'x64',
    deferReconciliation: true,
  });
  t.after(() => winUpdater.stopBackgroundChecks());

  chmodSync(winCacheDir, 0o500);
  try {
    const notice = winUpdater.confirmAppReadyForReconciliation();
    assert.equal(notice?.outcome, 'outcome-unknown');
    assert.equal(notice?.recoveryKind, 'cleanup-pending');
    assert.equal(notice?.reasonCode, 'CLEANUP_FAILED');
    assert.doesNotMatch(notice?.message ?? '', /recover-swap\.sh/);
    assert.doesNotMatch(notice?.message ?? '', /recover-desktop-update/);

    const blockedRec = await winUpdater.recoverPendingUpdate();
    assert.equal(blockedRec.resolved, false);
    assert.equal(blockedRec.reason, 'CLEANUP_FAILED');
    assert.match(blockedRec.agentPrompt ?? '', /Windows \(x64\)/);
    assert.match(blockedRec.agentPrompt ?? '', /CLEANUP_FAILED/);
    assert.match(blockedRec.agentPrompt ?? '', /Agent-Hub-Host-Manager-Setup-0\.1\.28-x64\.exe/);
    assert.doesNotMatch(blockedRec.agentPrompt ?? '', /recover-swap\.sh/);
    assert.equal(existsSync(stagedExe), true);
    assert.equal(JSON.parse(readFileSync(winTxPath, 'utf8')).noticeAcknowledgedAt, undefined);
  } finally {
    chmodSync(winCacheDir, 0o700);
  }

  const resolvedRec = await winUpdater.recoverPendingUpdate();
  assert.equal(resolvedRec.resolved, true);
  assert.equal(existsSync(stagedExe), false, 'in-app recovery must delete staged Setup.exe');
  assert.equal(resolvedRec.state.reconciledNotice?.outcome, 'succeeded');
  assert.ok(
    JSON.parse(readFileSync(winTxPath, 'utf8')).noticeAcknowledgedAt,
    'acknowledged timestamp must be persisted after cleanup succeeds',
  );
  assert.equal(winUpdater.reconcilePendingTransaction(), undefined);

  // 2. Dead init swap lock -> interrupted-recovery -> one-click recoverPendingUpdate clears lock & banner.
  const initStateDir = join(workDir, 'init-lock-state');
  const initUpdatesDir = join(initStateDir, 'desktop-updates');
  mkdirSync(initUpdatesDir, { recursive: true });
  const initTxPath = join(initUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  writeFileSync(
    `${initTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
    JSON.stringify({
      pid: 999999,
      lockToken: 'dead-init-tok-inapp',
      transactionId: 'tx-dead-init-inapp',
      phase: 'init',
      target: join(initStateDir, 'Agent Hub Host Manager.app'),
      prev: '',
      stage: '',
    }),
  );
  const initUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.28',
    channel: 'stable',
    stateDir: initStateDir,
    platform: 'darwin',
    arch: 'arm64',
    deferReconciliation: true,
  });
  t.after(() => initUpdater.stopBackgroundChecks());
  const initNotice = initUpdater.confirmAppReadyForReconciliation();
  assert.equal(initNotice?.outcome, 'outcome-unknown');
  assert.equal(initNotice?.recoveryKind, 'interrupted-recovery');
  const initRes = await initUpdater.recoverPendingUpdate();
  assert.equal(initRes.resolved, true);
  assert.equal(existsSync(`${initTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`), false);
  assert.equal(initRes.state.reconciledNotice, undefined);

  // 3. Corrupted tx JSON -> metadata-invalid -> normal recover refuses with canResetRecord=true,
  //    explicit resetCorruptedRecord=true safely archives record inside updatesDir and unblocks updates.
  const corruptStateDir = join(workDir, 'corrupt-tx-state');
  const corruptUpdatesDir = join(corruptStateDir, 'desktop-updates');
  mkdirSync(corruptUpdatesDir, { recursive: true });
  const corruptTxPath = join(corruptUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  writeFileSync(corruptTxPath, '{corrupted-json');
  const externalSentinel = join(corruptStateDir, 'keep-me.txt');
  writeFileSync(externalSentinel, 'untouched');

  const openedDirs = [];
  const store = new DesktopManagerStore(join(workDir, 'ctrl-store'));
  const ctrl = new HostDesktopServiceController(store, {
    hostStateDir: corruptStateDir,
    appVersion: '0.1.28',
    deferUpdateReconciliation: true,
    openDirectoryPath: async (dirPath) => {
      openedDirs.push(dirPath);
    },
  });
  ctrl.confirmAppReadyForReconciliation();
  const initialState = await ctrl.getUpdateState();
  assert.equal(initialState.reconciledNotice?.outcome, 'outcome-unknown');
  assert.equal(initialState.reconciledNotice?.recoveryKind, 'metadata-invalid');

  const refusedRes = await ctrl.recoverPendingUpdate();
  assert.equal(refusedRes.resolved, false);
  assert.equal(refusedRes.canResetRecord, true);
  assert.match(refusedRes.agentPrompt ?? '', /INVALID_TRANSACTION_IDENTITY/);
  assert.match(refusedRes.agentPrompt ?? '', /desktop-update-transaction-v1\.json/);
  assert.equal(readFileSync(corruptTxPath, 'utf8'), '{corrupted-json');

  const promptRes = await ctrl.getUpdateRecoveryPrompt({
    reasonCode: 'INVALID_TRANSACTION_IDENTITY',
  });
  assert.match(promptRes.prompt, /Agent Hub Host 桌面管理器/);
  assert.match(promptRes.prompt, /INVALID_TRANSACTION_IDENTITY/);
  assert.match(promptRes.prompt, /严禁修改、重置或删除本机独立运行的 Agent Hub Host/);

  const openDirRes = await ctrl.openUpdateDirectory();
  assert.equal(openDirRes.opened, true);
  assert.equal(openedDirs.length, 1);
  assert.equal(openedDirs[0], corruptUpdatesDir);

  const resetRes = await ctrl.recoverPendingUpdate({ resetCorruptedRecord: true });
  assert.equal(resetRes.resolved, true);
  assert.equal(resetRes.state.reconciledNotice, undefined);
  assert.equal(existsSync(corruptTxPath), false);
  assert.equal(readFileSync(externalSentinel, 'utf8'), 'untouched');
  const archivedDirs = readdirSync(corruptUpdatesDir).filter((name) =>
    name.startsWith('archived-records-'),
  );
  assert.equal(archivedDirs.length, 1, 'corrupted tx must be archived inside desktop-updates');
  assert.equal(
    readFileSync(
      join(corruptUpdatesDir, archivedDirs[0], DESKTOP_UPDATE_TRANSACTION_FILENAME),
      'utf8',
    ),
    '{corrupted-json',
  );
  ctrl.stopBackgroundUpdateChecks();
});

test('Windows updater hardening: silent cleanup backoff, PE preflight, persistent/Squirrel UTF-16LE logs, target-volume preflight, and top-level drive path normalization', async (t) => {
  const {
    DESKTOP_UPDATE_DIAGNOSTIC_LOG_FILENAME,
    HostDesktopUpdater,
    collectDesktopUpdateDiagnosticLogs,
    inspectWindowsPeExecutable,
    readDiagnosticLogTailLines,
  } = await import('../apps/host-desktop/dist/main/updater.js');
  const { DESKTOP_UPDATE_TRANSACTION_FILENAME, normalizeAbsoluteSafePath } =
    await import('../packages/service-runtime/dist/release-manifest.js');

  const workDir = mkdtempSync(join(tmpdir(), 'agent-hub-win-hardening-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // 1. Windows drive path normalization (including top-level drive install dirs like D:\AgentHub, rejecting bare roots)
  assert.equal(normalizeAbsoluteSafePath('D:\\AgentHub'), 'd:/AgentHub');
  assert.equal(
    normalizeAbsoluteSafePath('C:\\Users\\ASUS\\AppData\\Local\\AgentHubHostManager\\'),
    'c:/Users/ASUS/AppData/Local/AgentHubHostManager',
  );
  assert.equal(normalizeAbsoluteSafePath('C:\\'), null);
  assert.equal(normalizeAbsoluteSafePath('D:/'), null);
  assert.equal(normalizeAbsoluteSafePath('C:\\AgentHub\\..\\Windows'), null);
  assert.equal(normalizeAbsoluteSafePath('C:\\foo:bar'), null);

  // 2. Windows PE executable header preflight
  const validPe = join(workDir, 'valid-setup.exe');
  const badPe = join(workDir, 'corrupted-setup.exe');
  const tinyPe = join(workDir, 'tiny-setup.exe');
  writeFileSync(validPe, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128, 0)]));
  writeFileSync(badPe, Buffer.from('not-a-pe-executable-' + 'x'.repeat(80)));
  writeFileSync(tinyPe, Buffer.from('MZshort'));
  assert.equal(inspectWindowsPeExecutable(validPe).ok, true);
  assert.equal(inspectWindowsPeExecutable(badPe).reason, 'invalid-pe-header');
  assert.equal(inspectWindowsPeExecutable(tinyPe).reason, 'empty-or-truncated');
  assert.equal(inspectWindowsPeExecutable(join(workDir, 'absent.exe')).reason, 'missing');

  // 3. Silent Windows post-update cleanup backoff retries transient Setup.exe handle locks without flashing error banner
  const backoffStateDir = join(workDir, 'win-backoff-state');
  const backoffUpdatesDir = join(backoffStateDir, 'desktop-updates');
  const backoffCacheDir = join(backoffUpdatesDir, 'cache');
  mkdirSync(backoffCacheDir, { recursive: true });
  const stagedExe = join(backoffCacheDir, 'Agent-Hub-Host-Manager-0.1.29-win32-x64-Setup.exe');
  writeFileSync(stagedExe, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(128, 1)]));
  const backoffTxPath = join(backoffUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  writeFileSync(
    backoffTxPath,
    JSON.stringify({
      version: 1,
      transactionId: 'tx-win-backoff-1',
      stage: 'installer-launch-requested',
      fromVersion: '0.1.28',
      targetVersion: '0.1.29',
      assetFilename: 'Agent-Hub-Host-Manager-0.1.29-win32-x64-Setup.exe',
      assetSha256: 'b'.repeat(64),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  const backoffUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.29',
    channel: 'stable',
    stateDir: backoffStateDir,
    platform: 'win32',
    arch: 'x64',
    deferReconciliation: true,
    cleanupRetryDelaysMs: [40, 80, 120],
  });
  t.after(() => backoffUpdater.stopBackgroundChecks());

  chmodSync(backoffCacheDir, 0o500);
  try {
    const initialNotice = backoffUpdater.confirmAppReadyForReconciliation();
    assert.equal(initialNotice?.recoveryKind, 'cleanup-pending');
    // Banner is deferred during transient retry window so user isn't flashed a false alarm
    assert.equal(backoffUpdater.getState().reconciledNotice, undefined);
    // Simulate Setup.exe releasing its file handle after 25ms
    await new Promise((r) => setTimeout(r, 25));
    chmodSync(backoffCacheDir, 0o700);
    // Wait for backoff retry to finish cleaning up automatically
    const deadline = Date.now() + 1_000;
    while (
      backoffUpdater.getState().reconciledNotice?.outcome !== 'succeeded' &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(backoffUpdater.getState().reconciledNotice?.outcome, 'succeeded');
    assert.equal(
      existsSync(stagedExe),
      false,
      'background cleanup retry must delete staged Setup.exe',
    );
    assert.ok(JSON.parse(readFileSync(backoffTxPath, 'utf8')).noticeAcknowledgedAt);
  } finally {
    chmodSync(backoffCacheDir, 0o700);
  }

  // 4. Persistent diagnostic log + Windows UTF-16LE SquirrelSetup.log collection & recovery prompt inclusion
  const mainDiagLogPath = join(backoffUpdatesDir, DESKTOP_UPDATE_DIAGNOSTIC_LOG_FILENAME);
  assert.equal(
    existsSync(mainDiagLogPath),
    true,
    'persistent update-diagnostics.log must be written',
  );
  const fakeLocalAppData = join(workDir, 'fake-localappdata');
  const squirrelDir = join(fakeLocalAppData, 'AgentHubHostManager');
  mkdirSync(squirrelDir, { recursive: true });
  const squirrelLog = join(squirrelDir, 'SquirrelSetup.log');
  const utf16Content = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(
      '2026-12-28 12:00:01> Program: Starting Squirrel Updater\r\n' +
        '2026-12-28 12:00:02> ERROR: Failed to extract package due to file lock\r\n',
      'utf16le',
    ),
  ]);
  writeFileSync(squirrelLog, utf16Content);
  const squirrelTail = readDiagnosticLogTailLines(squirrelLog, 5);
  assert.ok(squirrelTail);
  assert.match(squirrelTail.keyErrorLine ?? '', /ERROR: Failed to extract package/);
  const collected = collectDesktopUpdateDiagnosticLogs(backoffUpdatesDir, {
    platform: 'win32',
    windowsLocalAppDataDir: fakeLocalAppData,
  });
  assert.equal(collected.length, 2);

  const promptUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.29',
    channel: 'stable',
    stateDir: backoffStateDir,
    platform: 'win32',
    arch: 'x64',
    deferReconciliation: true,
    windowsLocalAppDataDir: fakeLocalAppData,
  });
  const promptText = promptUpdater.buildRecoveryAgentPrompt({
    reasonCode: 'CLEANUP_FAILED',
    lastErrorMessage: '暂存安装包仍被占用',
  });
  assert.match(promptText, /最近更新诊断日志（已脱敏）/);
  assert.match(promptText, /Windows Squirrel 安装日志/);
  assert.match(promptText, /ERROR: Failed to extract package/);

  // 5. Windows LOCALAPPDATA target-volume disk space preflight blocks download before half-written Squirrel install
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const anchor = {
    keyId: 'test-win-hardening-key',
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  const winManifestStateDir = join(workDir, 'win-disk-preflight-state');
  const winPayload = {
    version: 1,
    tag: 'v0.1.30',
    channel: 'stable',
    sequence: 100,
    minSecurityVersion: '0.1.1',
    appVersion: '0.1.30',
    publishedAt: new Date(Date.now() - 10_000).toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    frozenInputs: {
      mainCommit: 'a'.repeat(40),
      pnpmLockSha256: 'b'.repeat(64),
      taskHubBundleSha256: 'c'.repeat(64),
      hostConnectZipSha256: 'd'.repeat(64),
    },
    compatibility: { minHostProtocolVersion: '0.1', supportedOs: ['win32-x64'] },
    releaseNotes: 'test',
    assets: [
      {
        id: 'win32-x64-setup',
        platform: 'win32',
        arch: 'x64',
        kind: 'setup-exe',
        filename: 'Agent-Hub-Host-Manager-0.1.30-win32-x64-Setup.exe',
        url: 'https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/v0.1.30/Agent-Hub-Host-Manager-0.1.30-win32-x64-Setup.exe',
        sizeBytes: 200 * 1024 * 1024,
        sha256: 'e'.repeat(64),
      },
    ],
  };
  const signedWinManifest = {
    keyId: anchor.keyId,
    algorithm: 'ed25519',
    payload: winPayload,
    signatureBase64: sign(null, canonicalReleaseManifestBytes(winPayload), privateKey).toString(
      'base64',
    ),
  };
  const diskUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.29',
    channel: 'stable',
    stateDir: winManifestStateDir,
    platform: 'win32',
    arch: 'x64',
    trustAnchors: [anchor],
    allowedHostnames: ['qiniucloud.51easyai.com'],
    windowsLocalAppDataDir: fakeLocalAppData,
    loadManifestOverride: async () => signedWinManifest,
    getAvailableDiskBytes: (dirPath) =>
      dirPath === fakeLocalAppData ? 20 * 1024 * 1024 : 5 * 1024 * 1024 * 1024,
  });
  await diskUpdater.checkForUpdates();
  const dlState = await diskUpdater.downloadUpdate();
  assert.equal(dlState.status, 'error');
  assert.equal(dlState.errorCode, 'INSUFFICIENT_TARGET_DISK_SPACE');
});

test('Updater Round-2 hardening: strict path overlap, real write/rename/delete probe, Windows env preflight, CWD detachment, and safe TTL GC', async (t) => {
  const {
    HostDesktopUpdater,
    buildMacOsSwapHelperScript,
    buildStandaloneMacOsRecoveryScript,
    classifyWindowsOsErrorHint,
    inspectWindowsInstallEnvironment,
    pathsOverlapStrict,
    probeDirectoryWriteRenameDelete,
  } = await import('../apps/host-desktop/dist/main/updater.js');

  const workDir = mkdtempSync(join(tmpdir(), 'agent-hub-updater-r2-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  // 1. Segment-boundary path overlap guard (must never falsely match shared string prefixes)
  assert.equal(pathsOverlapStrict('D:\\AgentHub', 'D:\\AgentHub'), true);
  assert.equal(pathsOverlapStrict('D:\\AgentHub', 'd:/agenthub/desktop-updates'), true);
  assert.equal(
    pathsOverlapStrict(
      'C:\\Users\\A\\AppData\\Local\\AgentHubHostManager\\sub',
      'C:\\Users\\A\\AppData\\Local\\AgentHubHostManager',
    ),
    true,
  );
  assert.equal(pathsOverlapStrict('D:\\AgentHub', 'D:\\AgentHub资料'), false);
  assert.equal(pathsOverlapStrict('/Users/a/app', '/Users/a/app-backup'), false);
  assert.equal(pathsOverlapStrict('/Users/a/app', '/Users/a/app/sub'), true);

  // 2. Real create -> rename -> delete write probe & OS error classification
  const writableDir = join(workDir, 'writable-dir');
  mkdirSync(writableDir, { recursive: true });
  assert.deepEqual(probeDirectoryWriteRenameDelete(writableDir), { ok: true });
  assert.equal(readdirSync(writableDir).length, 0, 'probe must leave zero temporary files behind');

  const readOnlyDir = join(workDir, 'readonly-dir');
  mkdirSync(readOnlyDir, { recursive: true });
  chmodSync(readOnlyDir, 0o500);
  try {
    const roProbe = probeDirectoryWriteRenameDelete(readOnlyDir);
    assert.equal(roProbe.ok, false);
    assert.equal(roProbe.phase, 'create');
    assert.ok(roProbe.code === 'EACCES' || roProbe.code === 'EPERM');
    assert.match(classifyWindowsOsErrorHint(roProbe.code), /权限不足/);
  } finally {
    chmodSync(readOnlyDir, 0o700);
  }
  const missingProbe = probeDirectoryWriteRenameDelete(join(workDir, 'does-not-exist'));
  assert.equal(missingProbe.ok, false);
  assert.equal(missingProbe.code, 'ENOENT');

  // 3. Windows install environment preflight: blocks overlapping updatesDir and non-writable Squirrel target
  const localAppData = join(workDir, 'localappdata');
  const squirrelRoot = join(localAppData, 'AgentHubHostManager');
  mkdirSync(squirrelRoot, { recursive: true });
  const overlapPreflight = inspectWindowsInstallEnvironment(
    join(squirrelRoot, 'desktop-updates'),
    'win32',
    { windowsLocalAppDataDir: localAppData },
  );
  assert.equal(overlapPreflight.canInstallInPlace, false);
  assert.equal(overlapPreflight.code, 'WINDOWS_UPDATE_DIR_OVERLAP');

  const separateUpdatesDir = join(workDir, 'separate-state', 'desktop-updates');
  mkdirSync(separateUpdatesDir, { recursive: true });
  assert.equal(
    inspectWindowsInstallEnvironment(separateUpdatesDir, 'win32', {
      windowsLocalAppDataDir: localAppData,
    }).canInstallInPlace,
    true,
  );
  chmodSync(squirrelRoot, 0o500);
  try {
    const unwritablePreflight = inspectWindowsInstallEnvironment(separateUpdatesDir, 'win32', {
      windowsLocalAppDataDir: localAppData,
    });
    assert.equal(unwritablePreflight.canInstallInPlace, false);
    assert.equal(unwritablePreflight.code, 'WINDOWS_DIR_NOT_WRITABLE');
  } finally {
    chmodSync(squirrelRoot, 0o700);
  }

  // 4. macOS detached swap & recovery scripts explicitly detach CWD to avoid self-locking app bundle
  assert.match(buildMacOsSwapHelperScript(), /^cd \/$/m);
  assert.match(
    buildStandaloneMacOsRecoveryScript(),
    /^cd "\$UPDATES_DIR" 2>\/dev\/null \|\| cd \/$/m,
  );

  // 5. Safe fail-closed TTL GC for expired cached installers and old archived-records-* directories
  const gcStateDir = join(workDir, 'gc-state');
  const gcUpdater = new HostDesktopUpdater({
    currentVersion: '0.1.29',
    channel: 'stable',
    stateDir: gcStateDir,
    platform: 'win32',
    arch: 'x64',
    deferReconciliation: true,
  });
  t.after(() => gcUpdater.stopBackgroundChecks());
  const gcUpdatesDir = gcUpdater.getUpdatesDir();
  const gcCacheDir = join(gcUpdatesDir, DESKTOP_UPDATE_CACHE_DIRNAME);
  const gcTxPath = join(gcUpdatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const gcLockPath = `${gcTxPath}${SWAP_LOCK_FILENAME_SUFFIX}`;

  const oldExe = join(gcCacheDir, 'Agent-Hub-Host-Manager-0.1.25-win32-x64-Setup.exe');
  const oldPart = join(gcCacheDir, 'stale-download.exe.part');
  const freshExe = join(gcCacheDir, 'Agent-Hub-Host-Manager-0.1.29-win32-x64-Setup.exe');
  const protectedTxExe = join(gcCacheDir, 'Agent-Hub-Host-Manager-0.1.28-win32-x64-Setup.exe');
  const unrelatedNote = join(gcCacheDir, 'keep-note.txt');
  for (const p of [oldExe, oldPart, freshExe, protectedTxExe, unrelatedNote]) {
    writeFileSync(p, 'placeholder');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const twoDaysAgo = nowSec - 48 * 3600;
  const tenDaysAgo = nowSec - 10 * 24 * 3600;
  utimesSync(oldExe, twoDaysAgo, twoDaysAgo);
  utimesSync(oldPart, twoDaysAgo, twoDaysAgo);
  utimesSync(protectedTxExe, twoDaysAgo, twoDaysAgo);
  utimesSync(unrelatedNote, twoDaysAgo, twoDaysAgo);

  // Create 5 old archived-records-* dirs: GC should keep the 3 newest and delete the 2 oldest (>7d)
  const archiveNames = [
    'archived-records-1',
    'archived-records-2',
    'archived-records-3',
    'archived-records-4',
    'archived-records-5',
  ];
  for (let i = 0; i < archiveNames.length; i += 1) {
    const dirPath = join(gcUpdatesDir, archiveNames[i]);
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(join(dirPath, 'record.json'), '{}');
    const tSec = tenDaysAgo + i * 60;
    utimesSync(dirPath, tSec, tSec);
  }

  // Guard A: skips completely when swap-lock.json exists
  writeFileSync(
    gcLockPath,
    JSON.stringify({ pid: process.pid, lockToken: 'tok', transactionId: 'tx-gc-1' }),
  );
  const lockedGc = gcUpdater.runSafeUpdateArtifactGc();
  assert.equal(lockedGc.skippedReason, 'swap-lock-present');
  assert.equal(existsSync(oldExe), true);
  rmSync(gcLockPath, { force: true });

  // Guard B: skips completely when pending unacknowledged transaction exists
  writeFileSync(
    gcTxPath,
    JSON.stringify({
      version: 1,
      transactionId: 'tx-gc-pending',
      stage: 'installer-launch-requested',
      fromVersion: '0.1.28',
      targetVersion: '0.1.29',
      assetFilename: 'Agent-Hub-Host-Manager-0.1.28-win32-x64-Setup.exe',
      assetSha256: 'c'.repeat(64),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  const pendingGc = gcUpdater.runSafeUpdateArtifactGc();
  assert.equal(pendingGc.skippedReason, 'transaction-pending');
  assert.equal(existsSync(oldExe), true);

  // Transition to acknowledged succeeded tx: GC cleans expired cache & >keepRecent old archives, while protecting tx asset, fresh cache, and unrelated files
  writeFileSync(
    gcTxPath,
    JSON.stringify({
      version: 1,
      transactionId: 'tx-gc-done',
      stage: 'succeeded',
      fromVersion: '0.1.28',
      targetVersion: '0.1.29',
      assetFilename: 'Agent-Hub-Host-Manager-0.1.28-win32-x64-Setup.exe',
      assetSha256: 'c'.repeat(64),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      noticeAcknowledgedAt: new Date().toISOString(),
    }),
  );
  const cleanGc = gcUpdater.runSafeUpdateArtifactGc();
  assert.equal(cleanGc.skippedReason, undefined);
  assert.deepEqual(cleanGc.deletedCacheFiles.sort(), [
    'Agent-Hub-Host-Manager-0.1.25-win32-x64-Setup.exe',
    'stale-download.exe.part',
  ]);
  assert.deepEqual(cleanGc.deletedArchiveDirs.sort(), ['archived-records-1', 'archived-records-2']);
  assert.equal(existsSync(freshExe), true, 'fresh cache file within TTL must be preserved');
  assert.equal(existsSync(protectedTxExe), true, 'current transaction asset must be preserved');
  assert.equal(existsSync(unrelatedNote), true, 'unrelated non-installer file must be preserved');
  assert.equal(existsSync(join(gcUpdatesDir, 'archived-records-3')), true);
  assert.equal(existsSync(join(gcUpdatesDir, 'archived-records-4')), true);
  assert.equal(existsSync(join(gcUpdatesDir, 'archived-records-5')), true);
});
