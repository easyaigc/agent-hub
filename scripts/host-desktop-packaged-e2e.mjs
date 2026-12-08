import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import {
  canonicalReleaseManifestBytes,
  DESKTOP_UPDATE_CACHE_DIRNAME,
  DESKTOP_UPDATE_TRANSACTION_FILENAME,
  HostLocalAdminClient,
  SWAP_LOCK_FILENAME_SUFFIX,
  writeHostLifecycleIntent,
} from '../packages/service-runtime/dist/index.js';

const worktreeRoot = resolve(import.meta.dirname, '..');
const outDir = process.argv[2] ?? join(worktreeRoot, '.local', 'host-desktop-packaged-e2e');
mkdirSync(outDir, { recursive: true });

const packagedSourceApp = join(
  worktreeRoot,
  'apps/host-desktop/out/Agent Hub Host Manager-darwin-arm64/Agent Hub Host Manager.app',
);
if (!existsSync(packagedSourceApp)) {
  throw new Error(
    `Packaged app not found at ${packagedSourceApp}. Run package-desktop.mjs --make first.`,
  );
}

const hostRuntimeEntry = join(worktreeRoot, 'apps/host-agent/dist/runtime-entry.js');
if (!existsSync(hostRuntimeEntry)) {
  throw new Error(`Host Agent runtime entry not found at ${hostRuntimeEntry}.`);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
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
  const certPem = readFileSync(certPath, 'utf8');
  const fingerprint256 = new X509Certificate(certPem).fingerprint256;
  return {
    keyPath,
    certPath,
    key: readFileSync(keyPath, 'utf8'),
    cert: certPem,
    fingerprint256,
  };
}

function readBundleVersion(appPath) {
  return execFileSync(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleShortVersionString', 'raw', join(appPath, 'Contents', 'Info.plist')],
    { encoding: 'utf8' },
  ).trim();
}

function waitForFile(filePath, timeoutMs) {
  return new Promise((resolveWait, rejectWait) => {
    const start = Date.now();
    const tick = () => {
      if (existsSync(filePath)) {
        resolveWait(JSON.parse(readFileSync(filePath, 'utf8')));
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        rejectWait(new Error(`Timed out waiting for ${filePath} after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 200);
    };
    tick();
  });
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

/** Spawns a REAL independent apps/host-agent runtime process on an ephemeral HTTPS port + Local Admin socket. */
async function startIsolatedHostAgentProcess({
  stateDir,
  tlsCertPath,
  tlsKeyPath,
  localAdminEndpoint,
}) {
  const child = spawn(process.execPath, [hostRuntimeEntry], {
    cwd: worktreeRoot,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      HOST_AGENT_STATE_DIR: stateDir,
      HOST_AGENT_NAME: 'Packaged E2E Real Host',
      HOST_AGENT_BIND: '127.0.0.1',
      HOST_AGENT_PORT: '0',
      HOST_AGENT_TLS_CERT: tlsCertPath,
      HOST_AGENT_TLS_KEY: tlsKeyPath,
      HOST_AGENT_DISCOVERY: '0',
      HOST_AGENT_LOCAL_ADMIN: '1',
      HOST_AGENT_LOCAL_ADMIN_ENDPOINT: localAdminEndpoint,
      HOST_RESPONSES_PROXY_ENABLED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  const startup = await new Promise((resolveStart, rejectStart) => {
    const timer = setTimeout(() => {
      rejectStart(new Error(`Timed out waiting for Host Agent startup. stderr=${stderrBuf}`));
    }, 15_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      for (const line of stdoutBuf.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.service === 'host-agent' && parsed.address?.port) {
            clearTimeout(timer);
            resolveStart({ port: parsed.address.port, pid: child.pid });
            return;
          }
        } catch {
          /* wait for full line */
        }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectStart(new Error(`Host Agent exited early with code ${code}: ${stderrBuf}`));
    });
  });

  const stop = async () => {
    if (child.exitCode !== null) return;
    await new Promise((resolveStop) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, 3_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolveStop();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolveStop();
      }
    });
  };

  return { child, pid: startup.pid, port: startup.port, stop };
}

/** Sends a real HTTPS GET /healthz with Bearer token and verifies the live peer X.509 certificate fingerprint. */
function probeHostHttpsHealthz({ port, caCertPem, bearerToken }) {
  return new Promise((resolveProbe, rejectProbe) => {
    const req = httpsRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/healthz',
        method: 'GET',
        agent: false,
        ca: caCertPem,
        rejectUnauthorized: true,
        headers: {
          Authorization: `Bearer ${bearerToken}`,
        },
        timeout: 6_000,
      },
      (res) => {
        const peerCert = res.socket.getPeerX509Certificate?.();
        const peerFingerprint256 = peerCert?.fingerprint256 ?? null;
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          raw += c;
        });
        res.on('end', () => {
          let jsonBody = null;
          try {
            jsonBody = JSON.parse(raw);
          } catch {
            /* ignore */
          }
          resolveProbe({
            status: res.statusCode ?? 0,
            peerFingerprint256,
            body: jsonBody,
          });
        });
      },
    );
    req.on('error', rejectProbe);
    req.on('timeout', () => {
      req.destroy(new Error('HTTPS /healthz probe timed out'));
    });
    req.end();
  });
}

const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'ah-pkg-e2e-')));
chmodSync(workDir, 0o700);
const hostStateDir = join(workDir, 'host-state');
const storeDir = join(workDir, 'manager-store');
const appsDir = join(workDir, 'Apps');
const tlsDir = join(workDir, 'release-tls');
const receiptsDir = join(workDir, 'receipts');
for (const d of [
  hostStateDir,
  storeDir,
  appsDir,
  tlsDir,
  receiptsDir,
  join(hostStateDir, 'direct-discovery'),
]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}

// 1. Provision isolated TLS cert + real Host Agent runtime process
const hostTls = makeTlsCert(join(hostStateDir, 'direct-discovery'));
// Keep Unix socket path well under macOS 104-byte sockaddr_un.sun_path limit (mode 0o700, cleaned in finally).
const sockDir = join('/tmp', `ah-e2e-${randomUUID().slice(0, 8)}`);
mkdirSync(sockDir, { recursive: true, mode: 0o700 });
chmodSync(sockDir, 0o700);
const localAdminEndpoint = join(sockDir, 'a.sock');
writeHostLifecycleIntent(hostStateDir, {
  desiredListening: true,
  loginAutostartPreference: true,
  updatedBy: 'desktop-manager',
});

// Bootstrap once to discover the exact authoritative RuntimeSession target & persist host-agent.plist
const bootHost = await startIsolatedHostAgentProcess({
  stateDir: hostStateDir,
  tlsCertPath: hostTls.certPath,
  tlsKeyPath: hostTls.keyPath,
  localAdminEndpoint,
});
const bootAdminClient = new HostLocalAdminClient(localAdminEndpoint);
const bootHealth = await bootAdminClient.health();
const realTarget = bootHealth.target;
await bootHost.stop();

// Claim two REAL X25519 paired devices against the exact authoritative RuntimeTarget
const seedConnections = new PrivateConnections(hostStateDir);
const devActive = makeDeviceKeypair();
const devRevoked = makeDeviceKeypair();
seedConnections.claim({ version: 1, target: realTarget, publicKey: devActive.pub }, realTarget);
seedConnections.claim({ version: 1, target: realTarget, publicKey: devRevoked.pub }, realTarget);
const privateConnectionsPath = join(hostStateDir, 'private-connections-v1.json');
const seededBindings = JSON.parse(readFileSync(privateConnectionsPath, 'utf8')).bindings;
const devActiveToken = seededBindings[0]?.token;
const devRevokedToken = seededBindings[1]?.token;
assert.ok(devActiveToken && devRevokedToken, 'Real paired device bearer tokens must be issued');

// Start the SINGLE LONG-LIVED REAL independent Host Agent OS process!
const realHost = await startIsolatedHostAgentProcess({
  stateDir: hostStateDir,
  tlsCertPath: hostTls.certPath,
  tlsKeyPath: hostTls.keyPath,
  localAdminEndpoint,
});
assert.notEqual(
  realHost.pid,
  process.pid,
  'Host Agent MUST run as an independent OS child process',
);

writeFileSync(
  join(hostStateDir, 'host-agent.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.codexmanage.host.pkg-e2e</string>
<key>ProgramArguments</key><array><string>${process.execPath}</string><string>${hostRuntimeEntry}</string></array>
<key>EnvironmentVariables</key><dict>
<key>HOST_AGENT_NAME</key><string>Packaged E2E Real Host</string>
<key>HOST_AGENT_PORT</key><string>${realHost.port}</string>
</dict></dict></plist>`,
  { mode: 0o600 },
);

const adminClient = new HostLocalAdminClient(localAdminEndpoint);
const revokeOpId = randomUUID();
const initialRevokeReceipt = await adminClient.revokeBinding(
  realTarget,
  devRevoked.sha,
  revokeOpId,
);
assert.equal(initialRevokeReceipt.state, 'confirmed');
const initialConnectionsSha = sha256(readFileSync(privateConnectionsPath));

// Baseline verification against the live real Host Agent OS process!
const baselineHealth = await adminClient.health();
assert.equal(baselineHealth.pid, realHost.pid);
const baselineActiveHttps = await probeHostHttpsHealthz({
  port: realHost.port,
  caCertPem: hostTls.cert,
  bearerToken: devActiveToken,
});
assert.equal(
  baselineActiveHttps.status,
  200,
  'Active paired device must be authorized on live HTTPS /healthz',
);
assert.equal(baselineActiveHttps.peerFingerprint256, hostTls.fingerprint256);
const hostBootId = baselineActiveHttps.body?.diagnostics?.bootId;
assert.ok(hostBootId, 'Real Host Agent /healthz must report diagnostics.bootId');

const baselineRevokedHttps = await probeHostHttpsHealthz({
  port: realHost.port,
  caCertPem: hostTls.cert,
  bearerToken: devRevokedToken,
});
assert.equal(
  baselineRevokedHttps.status,
  401,
  'Revoked device MUST be denied (401) on live HTTPS /healthz',
);

// Continuous multi-dimensional probing of the REAL independent Host Agent OS process across swap & rollback!
let adminProbesOk = 0;
let adminProbesFailed = 0;
let activeHttpsOk = 0;
let activeHttpsFailed = 0;
let revokedHttpsDenied = 0;
let revokedHttpsFailed = 0;
let tlsFingerprintMismatchCount = 0;
let bootIdMismatchCount = 0;
let probingActive = true;
const inFlightProbes = new Set();
const trackProbe = (promise) => {
  inFlightProbes.add(promise);
  void promise.finally(() => {
    inFlightProbes.delete(promise);
  });
};

const probeTimer = setInterval(() => {
  if (!probingActive) return;
  trackProbe(
    adminClient
      .health()
      .then((h) => {
        if (h.pid === realHost.pid && h.hostId === realTarget.hostId) adminProbesOk += 1;
        else adminProbesFailed += 1;
      })
      .catch(() => {
        adminProbesFailed += 1;
      }),
  );
  trackProbe(
    probeHostHttpsHealthz({
      port: realHost.port,
      caCertPem: hostTls.cert,
      bearerToken: devActiveToken,
    })
      .then((res) => {
        if (res.peerFingerprint256 !== hostTls.fingerprint256) tlsFingerprintMismatchCount += 1;
        if (res.body?.diagnostics?.bootId !== hostBootId) bootIdMismatchCount += 1;
        if (
          res.status === 200 &&
          res.peerFingerprint256 === hostTls.fingerprint256 &&
          res.body?.diagnostics?.bootId === hostBootId
        ) {
          activeHttpsOk += 1;
        } else {
          activeHttpsFailed += 1;
        }
      })
      .catch(() => {
        activeHttpsFailed += 1;
      }),
  );
  trackProbe(
    probeHostHttpsHealthz({
      port: realHost.port,
      caCertPem: hostTls.cert,
      bearerToken: devRevokedToken,
    })
      .then((res) => {
        if (res.status === 401) revokedHttpsDenied += 1;
        else revokedHttpsFailed += 1;
      })
      .catch(() => {
        revokedHttpsFailed += 1;
      }),
  );
}, 300);

// 2. Setup local HTTPS release server with real Ed25519 trust material
const releaseTls = makeTlsCert(tlsDir);
const edKey = generateKeyPairSync('ed25519');
const publicKeyPem = edKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const lockSha256 = sha256(readFileSync(join(worktreeRoot, 'pnpm-lock.yaml')));
const modeFile = join(workDir, 'e2e-mode.json');

let activeRelease = 'v0.1.1';
let releaseBaseUrl = '';
const zipAssets = new Map();

function signManifest(payload) {
  return {
    keyId: 'bcai-prerelease-e2e-ed25519',
    algorithm: 'ed25519',
    payload,
    signatureBase64: sign(null, canonicalReleaseManifestBytes(payload), edKey.privateKey).toString(
      'base64',
    ),
  };
}

const releaseServer = createHttpsServer(
  { key: releaseTls.key, cert: releaseTls.cert },
  (req, res) => {
    if (req.url === '/manifest-v1.json') {
      const info = zipAssets.get(activeRelease);
      if (!info) {
        res.writeHead(404);
        res.end('no release');
        return;
      }
      const payload = {
        version: 1,
        tag: activeRelease,
        channel: 'stable',
        sequence: info.sequence,
        minSecurityVersion: '0.1.0',
        appVersion: info.version,
        publishedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        frozenInputs: {
          mainCommit: 'bdc0752b5438386e97c3ed95d525ee3798784167',
          pnpmLockSha256: lockSha256,
          hostConnectZipSha256: '3'.repeat(64),
        },
        compatibility: {
          minHostProtocolVersion: '0.1',
          supportedOs: ['darwin-arm64', 'win32-x64'],
        },
        releaseNotes: `Packaged E2E candidate ${activeRelease}`,
        assets: [
          {
            id: 'macos-arm64-zip',
            platform: 'darwin',
            arch: 'arm64',
            kind: 'darwin-zip',
            filename: info.filename,
            url: `${releaseBaseUrl}/assets/${encodeURIComponent(info.filename)}`,
            sizeBytes: info.buf.length,
            sha256: info.sha256,
          },
        ],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signManifest(payload)));
      return;
    }
    for (const info of zipAssets.values()) {
      if (req.url === `/assets/${encodeURIComponent(info.filename)}`) {
        res.writeHead(200, { 'Content-Length': String(info.buf.length) });
        res.end(info.buf);
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  },
);

await new Promise((r) => releaseServer.listen(0, '127.0.0.1', r));
const addr = releaseServer.address();
const releasePort = typeof addr === 'object' && addr ? addr.port : 0;
releaseBaseUrl = `https://127.0.0.1:${releasePort}`;

const prereleaseConfig = {
  hostStateDir,
  storeDir,
  localAdminEndpoint,
  feedUrl: `${releaseBaseUrl}/manifest-v1.json`,
  allowedHostnames: ['127.0.0.1'],
  trustAnchors: [{ keyId: 'bcai-prerelease-e2e-ed25519', publicKeyPem }],
  testCaCertPem: releaseTls.cert,
  modeFile,
};

const asarPkgDir = readdirSync(join(worktreeRoot, 'node_modules', '.pnpm'))
  .filter((name) => name.startsWith('@electron+asar@'))
  .sort()
  .at(-1);
if (!asarPkgDir) {
  throw new Error('Could not locate @electron/asar in node_modules/.pnpm');
}
const asarCliPath = join(
  worktreeRoot,
  'node_modules',
  '.pnpm',
  asarPkgDir,
  'node_modules',
  '@electron',
  'asar',
  'bin',
  'asar.mjs',
);

function configureAppBundleCopy(appPath, version) {
  execFileSync('/usr/bin/plutil', [
    '-replace',
    'CFBundleShortVersionString',
    '-string',
    version,
    join(appPath, 'Contents', 'Info.plist'),
  ]);
  execFileSync('/usr/bin/plutil', [
    '-replace',
    'CFBundleVersion',
    '-string',
    version,
    join(appPath, 'Contents', 'Info.plist'),
  ]);
  const asarPath = join(appPath, 'Contents', 'Resources', 'app.asar');
  if (version !== '0.1.0' && existsSync(asarPath)) {
    const asarTmp = join(workDir, `asar-repack-${version}-${randomUUID()}`);
    execFileSync(process.execPath, [asarCliPath, 'extract', asarPath, asarTmp], {
      stdio: 'ignore',
    });
    const pkgPath = join(asarTmp, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkg.version = version;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    execFileSync(process.execPath, [asarCliPath, 'pack', asarTmp, asarPath], { stdio: 'ignore' });
    rmSync(asarTmp, { recursive: true, force: true });
  }
  writeFileSync(
    join(appPath, 'Contents', 'Resources', 'prerelease-e2e-config.json'),
    JSON.stringify(prereleaseConfig, null, 2) + '\n',
    { mode: 0o600 },
  );
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '-s', '-', appPath], { stdio: 'ignore' });
}

try {
  // 3. Prepare REAL packaged v0.1.0 target app, REAL packaged v0.1.1 ZIP, and broken v0.1.2 ZIP
  const targetApp = join(appsDir, 'Agent Hub Host Manager.app');
  execFileSync('/bin/cp', ['-R', packagedSourceApp, targetApp]);
  configureAppBundleCopy(targetApp, '0.1.0');

  const v011Stage = join(workDir, 'stage-v011');
  mkdirSync(v011Stage, { recursive: true });
  const v011App = join(v011Stage, 'Agent Hub Host Manager.app');
  execFileSync('/bin/cp', ['-R', packagedSourceApp, v011App]);
  configureAppBundleCopy(v011App, '0.1.1');
  const v011ZipName = 'Agent Hub Host Manager-darwin-arm64-0.1.1.zip';
  const v011ZipPath = join(workDir, v011ZipName);
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', v011App, v011ZipPath], {
    stdio: 'ignore',
  });
  const v011ZipBuf = readFileSync(v011ZipPath);
  zipAssets.set('v0.1.1', {
    version: '0.1.1',
    sequence: 14,
    filename: v011ZipName,
    buf: v011ZipBuf,
    sha256: sha256(v011ZipBuf),
  });
  rmSync(v011Stage, { recursive: true, force: true });

  const v012Stage = join(workDir, 'stage-v012');
  const v012App = join(v012Stage, 'Agent Hub Host Manager.app');
  mkdirSync(join(v012App, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(
    join(v012App, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.bcai.agenthub.hostmanager</string>
  <key>CFBundleName</key><string>Agent Hub Host Manager</string>
  <key>CFBundleExecutable</key><string>AgentHubHostManager</string>
  <key>CFBundleShortVersionString</key><string>0.1.2</string>
  <key>CFBundleVersion</key><string>0.1.2</string>
</dict></plist>\n`,
  );
  const v012Bin = join(v012App, 'Contents', 'MacOS', 'AgentHubHostManager');
  copyFileSync('/usr/bin/true', v012Bin);
  chmodSync(v012Bin, 0o755);
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '-s', '-', v012App], { stdio: 'ignore' });
  const v012ZipName = 'Agent Hub Host Manager-darwin-arm64-0.1.2.zip';
  const v012ZipPath = join(workDir, v012ZipName);
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', v012App, v012ZipPath], {
    stdio: 'ignore',
  });
  const v012ZipBuf = readFileSync(v012ZipPath);
  zipAssets.set('v0.1.2', {
    version: '0.1.2',
    sequence: 15,
    filename: v012ZipName,
    buf: v012ZipBuf,
    sha256: sha256(v012ZipBuf),
  });
  rmSync(v012Stage, { recursive: true, force: true });

  // =========================================================================
  // PHASE 1: Real packaged v0.1.0 -> v0.1.1 upgrade via real apply-swap.sh + open -n!
  // =========================================================================
  const upgradeReqPath = join(receiptsDir, 'upgrade-requested.json');
  const upgradeDonePath = join(receiptsDir, 'upgrade-reconciled.json');
  const upgradeShotPath = join(outDir, '11-packaged-upgraded-v011.png');
  writeFileSync(
    modeFile,
    JSON.stringify(
      {
        action: 'upgrade',
        receiptPath: upgradeReqPath,
        nextMode: {
          action: 'reconcile',
          receiptPath: upgradeDonePath,
          screenshotPath: upgradeShotPath,
        },
      },
      null,
      2,
    ) + '\n',
  );
  execFileSync('/usr/bin/open', ['-n', targetApp]);
  const upgradeReq = await waitForFile(upgradeReqPath, 35_000);
  const upgradeDone = await waitForFile(upgradeDonePath, 45_000);

  assert.equal(upgradeReq.isPackaged, true);
  assert.equal(upgradeReq.appVersion, '0.1.0');
  assert.equal(upgradeReq.updateState?.status, 'downloaded');
  assert.equal(upgradeReq.updateState?.stagedFileVerified, true);
  assert.equal(
    upgradeReq.updateState?.stagedFileSha256,
    zipAssets.get('v0.1.1').sha256,
    'Running packaged app independently computed stagedFileSha256 MUST equal the built v0.1.1 ZIP SHA-256',
  );
  assert.equal(
    upgradeReq.updateState?.available?.assetSha256,
    zipAssets.get('v0.1.1').sha256,
    'Running packaged app manifest available.assetSha256 MUST equal the built v0.1.1 ZIP SHA-256',
  );
  assert.equal(upgradeDone.isPackaged, true);
  assert.equal(upgradeDone.appVersion, '0.1.1');
  assert.equal(upgradeDone.reconciledNotice?.outcome, 'succeeded');
  assert.equal(upgradeDone.persistedTransaction?.stage, 'succeeded');
  assert.equal(
    upgradeDone.persistedTransaction?.assetSha256,
    zipAssets.get('v0.1.1').sha256,
    'Persisted upgrade transaction assetSha256 MUST equal the signed manifest & repacked v0.1.1 ZIP SHA-256',
  );
  assert.ok(upgradeDone.persistedTransaction?.transactionId);
  assert.ok(upgradeDone.persistedTransaction?.noticeAcknowledgedAt);
  assert.equal(readBundleVersion(targetApp), '0.1.1');
  const txIdUpgrade = upgradeDone.persistedTransaction.transactionId;
  assert.equal(existsSync(`${targetApp}.prev.${txIdUpgrade}`), false);
  assert.equal(
    existsSync(join(hostStateDir, 'desktop-updates', DESKTOP_UPDATE_CACHE_DIRNAME, v011ZipName)),
    false,
  );
  assert.equal(
    existsSync(
      join(
        hostStateDir,
        'desktop-updates',
        `${DESKTOP_UPDATE_TRANSACTION_FILENAME}${SWAP_LOCK_FILENAME_SUFFIX}`,
      ),
    ),
    false,
  );
  assert.equal(upgradeDone.localHost?.localAdminAvailable, true);
  assert.equal(upgradeDone.inboundBindingsCount, 2);

  await new Promise((r) => setTimeout(r, 1500));

  // =========================================================================
  // PHASE 2: Real packaged v0.1.1 -> broken v0.1.2 automatic rollback -> v0.1.1!
  // =========================================================================
  activeRelease = 'v0.1.2';
  const rbReqPath = join(receiptsDir, 'rollback-requested.json');
  const rbDonePath = join(receiptsDir, 'rollback-reconciled.json');
  const rbShotPath = join(outDir, '12-packaged-rollback-v011.png');
  writeFileSync(
    modeFile,
    JSON.stringify(
      {
        action: 'upgrade',
        receiptPath: rbReqPath,
        nextMode: {
          action: 'reconcile',
          receiptPath: rbDonePath,
          screenshotPath: rbShotPath,
        },
      },
      null,
      2,
    ) + '\n',
  );
  execFileSync('/usr/bin/open', ['-n', targetApp]);
  const rbReq = await waitForFile(rbReqPath, 35_000);
  const rbDone = await waitForFile(rbDonePath, 60_000);

  assert.equal(rbReq.isPackaged, true);
  assert.equal(rbReq.appVersion, '0.1.1');
  assert.equal(rbReq.updateState?.status, 'downloaded');
  assert.equal(rbReq.updateState?.stagedFileVerified, true);
  assert.equal(
    rbReq.updateState?.stagedFileSha256,
    zipAssets.get('v0.1.2').sha256,
    'Running packaged app independently computed stagedFileSha256 MUST equal the built v0.1.2 ZIP SHA-256',
  );
  assert.equal(
    rbReq.updateState?.available?.assetSha256,
    zipAssets.get('v0.1.2').sha256,
    'Running packaged app manifest available.assetSha256 MUST equal the built v0.1.2 ZIP SHA-256',
  );
  assert.equal(rbDone.isPackaged, true);
  assert.equal(rbDone.appVersion, '0.1.1');
  assert.equal(rbDone.reconciledNotice?.outcome, 'failed');
  assert.equal(rbDone.persistedTransaction?.stage, 'failed');
  assert.equal(
    rbDone.persistedTransaction?.assetSha256,
    zipAssets.get('v0.1.2').sha256,
    'Persisted rollback transaction assetSha256 MUST equal the signed manifest & broken v0.1.2 ZIP SHA-256',
  );
  assert.ok(rbDone.persistedTransaction?.noticeAcknowledgedAt);
  assert.equal(readBundleVersion(targetApp), '0.1.1');
  const txIdRollback = rbDone.persistedTransaction.transactionId;
  assert.notEqual(txIdRollback, txIdUpgrade);
  assert.equal(existsSync(`${targetApp}.prev.${txIdRollback}`), false);
  assert.equal(rbDone.localHost?.localAdminAvailable, true);
  assert.equal(rbDone.inboundBindingsCount, 2);

  // Stop background probing, drain all in-flight probes cleanly, and run final post-transition verification!
  probingActive = false;
  clearInterval(probeTimer);
  await Promise.allSettled([...inFlightProbes]);
  assert.equal(
    realHost.child.exitCode,
    null,
    'Real Host Agent OS process must NEVER have exited/restarted',
  );

  const finalHealth = await adminClient.health();
  assert.equal(finalHealth.pid, realHost.pid);
  const finalActiveHttps = await probeHostHttpsHealthz({
    port: realHost.port,
    caCertPem: hostTls.cert,
    bearerToken: devActiveToken,
  });
  assert.equal(finalActiveHttps.status, 200);
  assert.equal(finalActiveHttps.peerFingerprint256, hostTls.fingerprint256);
  assert.equal(finalActiveHttps.body?.diagnostics?.bootId, hostBootId);
  const finalRevokedHttps = await probeHostHttpsHealthz({
    port: realHost.port,
    caCertPem: hostTls.cert,
    bearerToken: devRevokedToken,
  });
  assert.equal(finalRevokedHttps.status, 401);

  const finalConnectionsSha = sha256(readFileSync(privateConnectionsPath));
  assert.equal(finalConnectionsSha, initialConnectionsSha);
  const receiptAfter = await adminClient.getRevokeReceipt(realTarget, revokeOpId);
  assert.equal(receiptAfter.state, 'confirmed');
  const activeAfter = await adminClient.getBinding(realTarget, devActive.sha);
  assert.equal(activeAfter.revoked, false);
  const revokedAfter = await adminClient.getBinding(realTarget, devRevoked.sha);
  assert.equal(revokedAfter.revoked, true);

  assert.ok(adminProbesOk >= 20, `Expected >=20 Local Admin probes, got ${adminProbesOk}`);
  assert.equal(adminProbesFailed, 0);
  assert.ok(
    activeHttpsOk >= 20,
    `Expected >=20 live active-device HTTPS 200 probes, got ${activeHttpsOk}`,
  );
  assert.equal(activeHttpsFailed, 0);
  assert.ok(
    revokedHttpsDenied >= 20,
    `Expected >=20 live revoked-device HTTPS 401 probes, got ${revokedHttpsDenied}`,
  );
  assert.equal(revokedHttpsFailed, 0);
  assert.equal(tlsFingerprintMismatchCount, 0);
  assert.equal(bootIdMismatchCount, 0);

  const summary = {
    ok: true,
    verifiedAt: new Date().toISOString(),
    ...(process.env.HOST_DESKTOP_EVIDENCE_BUILD_FINGERPRINT
      ? { buildFingerprint: process.env.HOST_DESKTOP_EVIDENCE_BUILD_FINGERPRINT }
      : {}),
    ...(process.env.HOST_DESKTOP_EVIDENCE_RUN_ID
      ? { runId: process.env.HOST_DESKTOP_EVIDENCE_RUN_ID }
      : {}),
    packagedSourceApp:
      'apps/host-desktop/out/Agent Hub Host Manager-darwin-arm64/Agent Hub Host Manager.app',
    packagedSourceAppAsarSha256: sha256(
      readFileSync(join(packagedSourceApp, 'Contents', 'Resources', 'app.asar')),
    ),
    packagedSourceAppBinarySha256: sha256(
      readFileSync(join(packagedSourceApp, 'Contents', 'MacOS', 'AgentHubHostManager')),
    ),
    fixtureDigests: {
      v011RepackedZipFilename: v011ZipName,
      v011RepackedZipSha256: zipAssets.get('v0.1.1').sha256,
      v011RepackedZipSizeBytes: zipAssets.get('v0.1.1').buf.length,
      v012BrokenZipFilename: v012ZipName,
      v012BrokenZipSha256: zipAssets.get('v0.1.2').sha256,
      v012BrokenZipSizeBytes: zipAssets.get('v0.1.2').buf.length,
      hostAgentRuntimeEntrySha256: sha256(readFileSync(hostRuntimeEntry)),
    },
    upgrade: {
      fromVersion: upgradeReq.appVersion,
      toVersion: upgradeDone.appVersion,
      isPackaged: upgradeDone.isPackaged,
      transactionId: txIdUpgrade,
      packagedAppStagedFileVerified: upgradeReq.updateState?.stagedFileVerified === true,
      manifestExpectedAssetSha256: upgradeReq.updateState?.available?.assetSha256,
      packagedAppObservedDownloadSha256: upgradeReq.updateState?.stagedFileSha256,
      persistedTransactionAssetSha256: upgradeDone.persistedTransaction?.assetSha256,
      reconciledOutcome: upgradeDone.reconciledNotice?.outcome,
      renderedNoticeText: upgradeDone.renderedNoticeText,
      screenshot: {
        file: '11-packaged-upgraded-v011.png',
        sha256: sha256(readFileSync(upgradeShotPath)),
      },
    },
    interruptedRollback: {
      fromVersion: rbReq.appVersion,
      attemptedBrokenVersion: '0.1.2',
      restoredVersion: rbDone.appVersion,
      isPackaged: rbDone.isPackaged,
      transactionId: txIdRollback,
      packagedAppStagedFileVerified: rbReq.updateState?.stagedFileVerified === true,
      manifestExpectedAssetSha256: rbReq.updateState?.available?.assetSha256,
      packagedAppObservedDownloadSha256: rbReq.updateState?.stagedFileSha256,
      persistedTransactionAssetSha256: rbDone.persistedTransaction?.assetSha256,
      reconciledOutcome: rbDone.reconciledNotice?.outcome,
      renderedNoticeText: rbDone.renderedNoticeText,
      screenshot: {
        file: '12-packaged-rollback-v011.png',
        sha256: sha256(readFileSync(rbShotPath)),
      },
    },
    independentHostRuntimeContinuity: {
      hostRuntimeEntry: 'apps/host-agent/dist/runtime-entry.js',
      harnessPid: process.pid,
      hostAgentOsPid: realHost.pid,
      hostAgentPidUnchanged:
        baselineHealth.pid === realHost.pid && finalHealth.pid === realHost.pid,
      hostAgentBootId: hostBootId,
      hostAgentBootIdUnchanged:
        bootIdMismatchCount === 0 && finalActiveHttps.body?.diagnostics?.bootId === hostBootId,
      hostAgentHttpsPort: realHost.port,
      liveTlsPeerFingerprintSha256: hostTls.fingerprint256,
      tlsFingerprintUnchanged:
        tlsFingerprintMismatchCount === 0 &&
        finalActiveHttps.peerFingerprint256 === hostTls.fingerprint256,
      hostId: realTarget.hostId,
      continuousLocalAdminProbesOk: adminProbesOk,
      continuousLocalAdminProbesFailed: adminProbesFailed,
      continuousActiveDeviceHttps200Ok: activeHttpsOk,
      continuousActiveDeviceHttpsFailed: activeHttpsFailed,
      continuousRevokedDeviceHttps401Ok: revokedHttpsDenied,
      continuousRevokedDeviceHttpsFailed: revokedHttpsFailed,
      privateConnectionsSha256Before: initialConnectionsSha,
      privateConnectionsSha256After: finalConnectionsSha,
      activeDevicePreserved: !activeAfter.revoked,
      revokedDeviceAndReceiptPreserved: revokedAfter.revoked && receiptAfter.state === 'confirmed',
      inboundBindingsPreserved: rbDone.inboundBindingsCount,
    },
  };
  writeFileSync(join(outDir, 'packaged-e2e-receipt.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
} finally {
  probingActive = false;
  clearInterval(probeTimer);
  await realHost.stop();
  releaseServer.close();
  rmSync(workDir, { recursive: true, force: true });
  rmSync(sockDir, { recursive: true, force: true });
}
