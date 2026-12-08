import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import {
  canonicalReleaseManifestBytes,
  DESKTOP_UPDATE_TRANSACTION_FILENAME,
  SWAP_LOCK_FILENAME_SUFFIX,
  writeHostLifecycleIntent,
} from '../packages/service-runtime/dist/index.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';

const worktreeRoot = resolve(import.meta.dirname, '..');
const captureOutDir =
  process.argv[2] ?? join(worktreeRoot, '.local', 'host-desktop-updater-visual-acceptance');
mkdirSync(captureOutDir, { recursive: true });
const runStartedAtMs = Date.now();
const EXPECTED_VISUAL_PNGS = [
  '01-overview.png',
  '03-local-service.png',
  '03b-local-service-diagnostics.png',
  '04-lan-discovery.png',
  '06-authorization.png',
  '07-downloads.png',
  '08-update-available-downloads.png',
  '08b-update-available-topbar.png',
  '08c-update-downloading-progress.png',
  '09-update-downloaded-ready.png',
  '09b-update-ready-topbar.png',
  '09c-update-ready-focused.png',
  '10-update-error-recovery.png',
  '10b-update-pending-recovery.png',
];
const preExistingArtifacts = readdirSync(captureOutDir).filter((f) => {
  const lower = f.toLowerCase();
  return lower.endsWith('.png') || lower === 'opened-urls.json';
});
if (preExistingArtifacts.length > 0) {
  throw new Error(
    `Capture output directory ${captureOutDir} must not contain pre-existing PNGs or opened-urls.json: ${preExistingArtifacts.join(', ')}`,
  );
}

const workDir = mkdtempSync(join(tmpdir(), 'host-desktop-upd-visual-'));
chmodSync(workDir, 0o700);
const hostStateDir = join(workDir, 'local-host-state');
const storeDir = join(workDir, 'manager-store');
const tlsDir = join(workDir, 'release-tls');
for (const d of [hostStateDir, storeDir, tlsDir, join(hostStateDir, 'direct-discovery')]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}

function makeTlsCert(dir) {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    '/usr/bin/openssl',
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
      '2',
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
    keyPath,
    certPath,
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  };
}

/** Builds a real macOS .app ZIP archive AND real mountable DMG (with executable & valid Info.plist). */
function createRealUpdateAppArtifacts(dir, version) {
  const stageRoot = join(dir, `app-stage-${version}`);
  const appPath = join(stageRoot, 'Agent Hub Host Manager.app');
  const contentsDir = join(appPath, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  mkdirSync(macosDir, { recursive: true });
  writeFileSync(
    join(contentsDir, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.bcai.agenthub.hostmanager</string>
  <key>CFBundleName</key>
  <string>Agent Hub Host Manager</string>
  <key>CFBundleExecutable</key>
  <string>AgentHubHostManager</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
</dict>
</plist>
`,
    'utf8',
  );
  const execBin = join(macosDir, 'AgentHubHostManager');
  writeFileSync(execBin, `#!/bin/sh\necho "Agent Hub Host Manager v${version}"\n`, {
    mode: 0o755,
  });
  chmodSync(execBin, 0o755);

  const zipPath = join(dir, `AgentHubHostManager-${version}-arm64.zip`);
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, zipPath], {
    stdio: 'ignore',
  });
  const zipBuf = readFileSync(zipPath);

  const dmgOutPath = join(dir, `AgentHubHostManager-${version}-arm64.dmg`);
  execFileSync(
    '/usr/bin/hdiutil',
    [
      'create',
      '-fs',
      'HFS+',
      '-volname',
      `Agent Hub Host Manager ${version}`,
      '-srcfolder',
      stageRoot,
      '-ov',
      '-format',
      'UDZO',
      dmgOutPath,
    ],
    { stdio: 'ignore' },
  );
  const dmgBuf = readFileSync(dmgOutPath);
  rmSync(stageRoot, { recursive: true, force: true });
  return {
    zip: {
      buf: zipBuf,
      sizeBytes: zipBuf.length,
      sha256: createHash('sha256').update(zipBuf).digest('hex'),
    },
    dmg: {
      buf: dmgBuf,
      sizeBytes: dmgBuf.length,
      sha256: createHash('sha256').update(dmgBuf).digest('hex'),
    },
  };
}

// 1. Setup isolated Local Host state & Local Admin IPC
const localTls = makeTlsCert(join(hostStateDir, 'direct-discovery'));
const localTarget = {
  agentId: 'codex',
  hostId: 'mac-mini-m4-pro-local-01',
  workspaceId: 'ws-default',
  runtimeId: 'desktop-runtime',
};
writeFileSync(
  join(hostStateDir, 'runtime.json'),
  JSON.stringify({ hostId: localTarget.hostId }) + '\n',
  { mode: 0o600 },
);
writeFileSync(
  join(hostStateDir, 'direct-discovery', 'bonjour-state.json'),
  JSON.stringify({ phase: 'announced-local', port: 8795 }),
  { mode: 0o600 },
);
writeFileSync(
  join(hostStateDir, 'host-agent.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.codexmanage.host.acceptance</string>
<key>ProgramArguments</key><array><string>${process.execPath}</string><string>${join(worktreeRoot, 'apps/host-agent/dist/runtime-entry.js')}</string></array>
<key>EnvironmentVariables</key><dict>
<key>HOST_AGENT_NAME</key><string>Mac Mini M4 Pro 24G</string>
<key>HOST_AGENT_PORT</key><string>8794</string>
<key>HOST_AGENT_DISCOVERY_PORT</key><string>8795</string>
<key>HOST_AGENT_HTTPS_ENDPOINTS</key><string>["https://mac-mini-m4.tail8a21.ts.net"]</string>
<key>HOST_RESPONSES_PROXY_ENABLED</key><string>1</string>
<key>HOST_RESPONSES_PROXY_PORT</key><string>8797</string>
</dict></dict></plist>`,
  { mode: 0o600 },
);
writeHostLifecycleIntent(hostStateDir, {
  desiredListening: true,
  loginAutostartPreference: true,
  updatedBy: 'desktop-manager',
});
const localConnections = new PrivateConnections(hostStateDir);
const localAdmin = await startHostLocalAdminServer({
  directory: hostStateDir,
  connections: localConnections,
  target: () => localTarget,
});
new DesktopManagerStore(storeDir);

// 2. Setup REAL local HTTPS Update Release Server with real Ed25519 signature & REAL macOS .app ZIP
const releaseTls = makeTlsCert(tlsDir);
const edKey = generateKeyPairSync('ed25519');
const lockSha256 = createHash('sha256')
  .update(readFileSync(join(worktreeRoot, 'pnpm-lock.yaml')))
  .digest('hex');

const v011Artifacts = createRealUpdateAppArtifacts(workDir, '0.1.1');
const v011Zip = v011Artifacts.zip;

const dmgPath = join(
  worktreeRoot,
  'apps/host-desktop/out/make/dmg/arm64/Agent Hub Host Manager-0.1.0-arm64.dmg',
);
const dmgBytes = existsSync(dmgPath) ? readFileSync(dmgPath) : v011Artifacts.dmg.buf;
const dmgSha256 = createHash('sha256').update(dmgBytes).digest('hex');
const dmgSize = existsSync(dmgPath) ? statSync(dmgPath).size : v011Artifacts.dmg.sizeBytes;

const v011ManualPkgBuf = v011Artifacts.dmg.buf;
const v011ManualPkgSha = v011Artifacts.dmg.sha256;

function signManifest(payload) {
  return {
    keyId: 'bcai-release-ed25519-2026',
    algorithm: 'ed25519',
    payload,
    signatureBase64: sign(null, canonicalReleaseManifestBytes(payload), edKey.privateKey).toString(
      'base64',
    ),
  };
}

let manifestRequests = 0;
let zipRequests = 0;
let releaseBaseUrl = '';
const releaseServer = createHttpsServer(
  { key: releaseTls.key, cert: releaseTls.cert },
  (req, res) => {
    if (req.url === '/manifest-v1.json') {
      manifestRequests += 1;
      if (manifestRequests >= 2) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('service temporarily unavailable');
        return;
      }
      const payload = {
        version: 1,
        tag: 'v0.1.1',
        channel: 'stable',
        sequence: 14,
        minSecurityVersion: '0.1.0',
        appVersion: '0.1.1',
        publishedAt: '2026-12-07T08:30:00Z',
        expiresAt: '2027-06-07T08:30:00Z',
        frozenInputs: {
          mainCommit: 'bdc0752b5438386e97c3ed95d525ee3798784167',
          pnpmLockSha256: lockSha256,
          hostConnectZipSha256: createHash('sha256')
            .update('host-connect-zip-v0.1.1')
            .digest('hex'),
        },
        compatibility: {
          minHostProtocolVersion: '0.1',
          supportedOs: ['darwin-arm64', 'win32-x64'],
        },
        releaseNotes:
          '新增简单安全的应用内自动更新（Ed25519 验签、SHA-256 与应用包元数据校验、App Translocation 防护与重启事务核对），并确保更新期间本机 Host 后台服务持续在线。',
        assets: [
          {
            id: 'macos-arm64-zip',
            platform: 'darwin',
            arch: 'arm64',
            kind: 'darwin-zip',
            filename: 'AgentHubHostManager-0.1.1-arm64.zip',
            url: `${releaseBaseUrl}/assets/AgentHubHostManager-0.1.1-arm64.zip`,
            sizeBytes: v011Zip.sizeBytes,
            sha256: v011Zip.sha256,
          },
          {
            id: 'macos-arm64-dmg',
            platform: 'darwin',
            arch: 'arm64',
            kind: 'dmg',
            filename: 'AgentHubHostManager-0.1.1-arm64.dmg',
            url: `${releaseBaseUrl}/assets/AgentHubHostManager-0.1.1-arm64.dmg`,
            sizeBytes: v011ManualPkgBuf.length,
            sha256: v011ManualPkgSha,
          },
        ],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signManifest(payload)));
      return;
    }
    if (req.url === '/assets/AgentHubHostManager-0.1.1-arm64.zip') {
      zipRequests += 1;
      res.writeHead(200, { 'Content-Length': String(v011Zip.sizeBytes) });
      if (zipRequests === 1) {
        // Throttled first download so real Electron UI displays progress bar, transferred size/speed, and Cancel button!
        const chunkSize = Math.max(256, Math.floor(v011Zip.buf.length / 20));
        let offset = 0;
        const timer = setInterval(() => {
          if (res.destroyed || req.destroyed) {
            clearInterval(timer);
            return;
          }
          const end = Math.min(offset + chunkSize, v011Zip.buf.length);
          res.write(v011Zip.buf.subarray(offset, end));
          offset = end;
          if (offset >= v011Zip.buf.length) {
            clearInterval(timer);
            res.end();
          }
        }, 120);
        res.once('close', () => clearInterval(timer));
        return;
      }
      res.end(v011Zip.buf);
      return;
    }
    if (req.url === '/assets/AgentHubHostManager-0.1.1-arm64.dmg') {
      res.writeHead(200, { 'Content-Length': String(v011ManualPkgBuf.length) });
      res.end(v011ManualPkgBuf);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  },
);
await new Promise((r) => releaseServer.listen(0, '127.0.0.1', r));
const addr = releaseServer.address();
const port = typeof addr === 'object' && addr ? addr.port : 0;
releaseBaseUrl = `https://127.0.0.1:${port}`;

// Also prepare signed manifest file for the initial v0.1.0 Downloads card
const currentManifestPath = join(workDir, 'signed-release-manifest.json');
const trustAnchorsPath = join(workDir, 'trust-anchors.json');
writeFileSync(
  currentManifestPath,
  JSON.stringify(
    signManifest({
      version: 1,
      tag: 'v0.1.0',
      channel: 'stable',
      sequence: 12,
      minSecurityVersion: '0.1.0',
      appVersion: '0.1.0',
      publishedAt: '2026-12-07T07:50:00Z',
      expiresAt: '2027-06-07T07:50:00Z',
      frozenInputs: {
        mainCommit: 'bdc0752b5438386e97c3ed95d525ee3798784167',
        pnpmLockSha256: lockSha256,
        hostConnectZipSha256: createHash('sha256').update('host-connect-zip-v0.1.0').digest('hex'),
      },
      compatibility: {
        minHostProtocolVersion: '0.1',
        supportedOs: ['darwin-arm64', 'win32-x64'],
      },
      releaseNotes:
        '已验证 Apple Silicon macOS 候选版本；支持本机监听启停、四态登录自启、Bonjour 发现、v1 X25519 配对、入站撤销与应用内自动更新。',
      assets: [
        {
          id: 'macos-arm64-dmg',
          platform: 'darwin',
          arch: 'arm64',
          kind: 'dmg',
          filename: 'Agent Hub Host Manager-0.1.0-arm64.dmg',
          url: 'https://github.com/easyaigc/agent-hub/releases/download/v0.1.0/AgentHubHostManager-0.1.0-arm64.dmg',
          sizeBytes: dmgSize,
          sha256: dmgSha256,
        },
      ],
    }),
    null,
    2,
  ),
  { mode: 0o600 },
);
writeFileSync(
  trustAnchorsPath,
  JSON.stringify(
    [
      {
        keyId: 'bcai-release-ed25519-2026',
        publicKeyPem: edKey.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      },
    ],
    null,
    2,
  ),
  { mode: 0o600 },
);

const electronBin = join(worktreeRoot, 'apps/host-desktop/node_modules/.bin/electron');
const appDir = join(worktreeRoot, 'apps/host-desktop');

try {
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(electronBin, [appDir], {
      stdio: 'inherit',
      env: {
        ...process.env,
        HOST_DESKTOP_STATE_DIR: hostStateDir,
        HOST_DESKTOP_STORE_DIR: storeDir,
        HOST_DESKTOP_LOCAL_ADMIN_ENDPOINT: localAdmin.endpoint,
        HOST_DESKTOP_ALLOW_LOOPBACK: '1',
        HOST_DESKTOP_ACCEPTANCE_CAPTURE_DIR: captureOutDir,
        HOST_DESKTOP_ACCEPTANCE_UPDATE_SCENARIO: '1',
        HOST_DESKTOP_RELEASE_MANIFEST_FILE: currentManifestPath,
        HOST_DESKTOP_TRUST_ANCHORS_FILE: trustAnchorsPath,
        HOST_DESKTOP_UPDATE_FEED_URL: `${releaseBaseUrl}/manifest-v1.json`,
        HOST_DESKTOP_UPDATE_ALLOWED_HOSTS: '127.0.0.1,github.com',
        HOST_DESKTOP_UPDATE_CA_FILE: releaseTls.certPath,
      },
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error('Electron auto-update visual capture timed out'));
    }, 40_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun();
      else rejectRun(new Error(`Electron exited with code ${code}`));
    });
  });

  // 3. Second real Electron boot simulating a dead swap helper lock -> auto-displays pending recovery notice!
  const updatesDir = join(hostStateDir, 'desktop-updates');
  mkdirSync(updatesDir, { recursive: true, mode: 0o700 });
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  writeFileSync(
    txPath,
    JSON.stringify(
      {
        version: 1,
        transactionId: 'tx-visual-dead-helper',
        stage: 'installer-launch-requested',
        fromVersion: '0.1.0',
        targetVersion: '0.1.1',
        assetFilename: 'AgentHubHostManager-0.1.1-arm64.zip',
        assetSha256: v011Zip.sha256,
        prevBackupPath: join(workDir, 'Agent Hub Host Manager.app.prev.tx-visual-dead-helper'),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
  writeFileSync(
    `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`,
    JSON.stringify(
      {
        pid: 999999,
        lockToken: 'dead-visual-tok',
        transactionId: 'tx-visual-dead-helper',
        phase: 'swapping',
        target: join(workDir, 'Agent Hub Host Manager.app'),
        prev: join(workDir, 'Agent Hub Host Manager.app.prev.tx-visual-dead-helper'),
        stage: '',
        assetFilename: 'AgentHubHostManager-0.1.1-arm64.zip',
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(electronBin, [appDir], {
      stdio: 'inherit',
      env: {
        ...process.env,
        HOST_DESKTOP_STATE_DIR: hostStateDir,
        HOST_DESKTOP_STORE_DIR: storeDir,
        HOST_DESKTOP_LOCAL_ADMIN_ENDPOINT: localAdmin.endpoint,
        HOST_DESKTOP_ALLOW_LOOPBACK: '1',
        HOST_DESKTOP_ACCEPTANCE_CAPTURE_DIR: captureOutDir,
        HOST_DESKTOP_ACCEPTANCE_PENDING_RECOVERY_ONLY: '1',
        HOST_DESKTOP_RELEASE_MANIFEST_FILE: currentManifestPath,
        HOST_DESKTOP_TRUST_ANCHORS_FILE: trustAnchorsPath,
        HOST_DESKTOP_UPDATE_FEED_URL: `${releaseBaseUrl}/manifest-v1.json`,
        HOST_DESKTOP_UPDATE_ALLOWED_HOSTS: '127.0.0.1,github.com',
        HOST_DESKTOP_UPDATE_CA_FILE: releaseTls.certPath,
      },
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error('Electron pending-recovery visual capture timed out'));
    }, 30_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun();
      else rejectRun(new Error(`Electron pending-recovery exited with code ${code}`));
    });
  });

  const openedUrlsFile = join(captureOutDir, 'opened-urls.json');
  if (!existsSync(openedUrlsFile)) {
    throw new Error(
      'Expected manual fallback button click to create opened-urls.json during this run',
    );
  }
  if (statSync(openedUrlsFile).mtimeMs < runStartedAtMs - 1000) {
    throw new Error('opened-urls.json appears older than current run start');
  }
  const openedUrlsData = JSON.parse(readFileSync(openedUrlsFile, 'utf8'));
  if (!Array.isArray(openedUrlsData.openedUrls) || openedUrlsData.openedUrls.length === 0) {
    throw new Error('Expected manual fallback button click to record a verified HTTPS release URL');
  }

  const manifest = EXPECTED_VISUAL_PNGS.map((file) => {
    const abs = join(captureOutDir, file);
    if (!existsSync(abs)) {
      throw new Error(`Expected screenshot ${file} was not produced by this run`);
    }
    const st = statSync(abs);
    if (st.mtimeMs < runStartedAtMs - 1000) {
      throw new Error(`Screenshot ${file} appears older than current run start`);
    }
    const bytes = readFileSync(abs);
    return {
      file,
      path: abs,
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
  const readyPng = manifest.find((m) => m.file === '09-update-downloaded-ready.png');
  const focusedPng = manifest.find((m) => m.file === '09c-update-ready-focused.png');
  if (!readyPng || !focusedPng || readyPng.sha256 === focusedPng.sha256) {
    throw new Error(
      'Expected 09c-update-ready-focused.png to render a visible focus distinction from 09-update-downloaded-ready.png',
    );
  }
  writeFileSync(
    join(captureOutDir, 'screenshots-manifest.json'),
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        ...(process.env.HOST_DESKTOP_EVIDENCE_BUILD_FINGERPRINT
          ? { buildFingerprint: process.env.HOST_DESKTOP_EVIDENCE_BUILD_FINGERPRINT }
          : {}),
        ...(process.env.HOST_DESKTOP_EVIDENCE_RUN_ID
          ? { runId: process.env.HOST_DESKTOP_EVIDENCE_RUN_ID }
          : {}),
        releaseFeedUrl: `${releaseBaseUrl}/manifest-v1.json`,
        localTlsCertPath: Boolean(localTls.cert),
        v010PackagedDmgSource: existsSync(dmgPath)
          ? 'apps/host-desktop/out/make/dmg/arm64/Agent Hub Host Manager-0.1.0-arm64.dmg'
          : 'synthetic-fallback',
        v010PackagedDmgSha256: dmgSha256,
        v011SyntheticTestZipSha256: v011Zip.sha256,
        v011SyntheticTestDmgSha256: v011ManualPkgSha,
        manualFallbackHandoffVerification:
          '回退按钮与受信 URL 交接已验证（验收模式通过生产控制器校验后交接至测试回调，未实际拉起系统浏览器）',
        verifiedManualFallbackUrls: openedUrlsData.openedUrls,
        screenshots: manifest,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(JSON.stringify({ ok: true, count: manifest.length, screenshots: manifest }, null, 2));
} finally {
  localAdmin.close();
  releaseServer.close();
  rmSync(workDir, { recursive: true, force: true });
}
