import { execFileSync, spawn } from 'node:child_process';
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
  writeHostLifecycleIntent,
} from '../packages/service-runtime/dist/index.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { PeerConnectionManager } from '../apps/host-desktop/dist/main/peer-client.js';

const worktreeRoot = resolve(import.meta.dirname, '..');
const captureOutDir =
  process.argv[2] ?? join(worktreeRoot, '.local', 'host-desktop-visual-acceptance');
mkdirSync(captureOutDir, { recursive: true });

const workDir = mkdtempSync(join(tmpdir(), 'host-desktop-live-accept-'));
chmodSync(workDir, 0o700);
const hostStateDir = join(workDir, 'local-host-state');
const storeDir = join(workDir, 'manager-store');
const peerHostDir = join(workDir, 'peer-host-state');
const peerUnpairedDir = join(workDir, 'peer-unpaired-state');
for (const d of [
  hostStateDir,
  storeDir,
  peerHostDir,
  peerUnpairedDir,
  join(hostStateDir, 'direct-discovery'),
]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}

function makeSelfSigned(dir, cn) {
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
    '10',
    '-subj',
    `/CN=${cn}`,
  ]);
  const cert = readFileSync(certPath);
  const key = readFileSync(keyPath);
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  return { cert, key, fingerprint };
}

function makeDeviceKey() {
  const pair = generateKeyPairSync('x25519');
  const pub = pair.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64url');
  const sha = createHash('sha256').update(Buffer.from(pub, 'base64url')).digest('hex');
  return { pub, sha };
}

// 1. Setup real isolated Local Host state + Local Admin IPC Unix Socket
const localCert = makeSelfSigned(join(hostStateDir, 'direct-discovery'), 'Local Mac Mini M4 Pro');
const localTarget = {
  agentId: 'codex',
  hostId: 'mac-mini-m4-pro-local-01',
  workspaceId: 'ws-default',
  runtimeId: 'desktop-runtime',
};
writeFileSync(
  join(hostStateDir, 'runtime.json'),
  JSON.stringify({ hostId: localTarget.hostId }) + '\n',
  {
    mode: 0o600,
  },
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
const phone1 = makeDeviceKey();
const phone2 = makeDeviceKey();
localConnections.claim({ version: 1, target: localTarget, publicKey: phone1.pub }, localTarget);
localConnections.claim({ version: 1, target: localTarget, publicKey: phone2.pub }, localTarget);
localConnections.revoke(
  { target: localTarget, publicKeySha256: phone2.sha, clientOperationId: randomUUID() },
  localTarget,
);

const localAdmin = await startHostLocalAdminServer({
  directory: hostStateDir,
  connections: localConnections,
  target: () => localTarget,
});

// 2. Start a real live HTTPS Peer Host so Electron connects & verifies real TLS + v1 X25519!
const peerCert = makeSelfSigned(peerHostDir, 'Mac Studio Dev Peer');
const peerHostKey = randomBytes(24).toString('base64url');
const peerTarget = {
  agentId: 'codex',
  hostId: 'mac-studio-dev-peer-02',
  workspaceId: 'ws-main',
  runtimeId: 'desktop-runtime',
};
const peerConnections = new PrivateConnections(peerHostDir);
const peerServer = createHttpsServer({ cert: peerCert.cert, key: peerCert.key }, (req, res) => {
  if (req.method === 'GET' && req.url === '/host') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        version: 1,
        agentId: 'codex',
        name: 'Mac Studio 研发机',
        target: peerTarget,
        fingerprint: peerCert.fingerprint,
        endpoints: [`https://127.0.0.1:${peerServer.address().port}`],
        connectionMode: 'host-key',
      }),
    );
    return;
  }
  if (req.method === 'POST' && req.url === '/connection/claim') {
    if (req.headers.authorization !== `Bearer ${peerHostKey}`) {
      res.writeHead(401);
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const reply = peerConnections.claim(
        JSON.parse(Buffer.concat(chunks).toString('utf8')),
        peerTarget,
      );
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
    return;
  }
  if (req.method === 'GET' && req.url === '/v1/workspace') {
    const supplied = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!peerConnections.accepts(supplied, peerTarget)) {
      res.writeHead(401);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        capabilities: ['threads:manage', 'files:upload', 'voice:transcribe', 'local-admin:v1'],
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => peerServer.listen(0, '127.0.0.1', r));
const peerEndpoint = `https://127.0.0.1:${peerServer.address().port}`;

// Seed isolated manager store with:
// - 1 live paired & verified Peer (paired using REAL PeerConnectionManager v1 X25519!)
// - 1 unpaired Windows LAN peer (for inspecting the Pairing Modal)
// - Friendly local aliases for inbound devices + redacted diagnostics
const dummyProtector = {
  isAvailable: () => true,
  encrypt: (p) => Buffer.from(p, 'utf8').toString('base64'),
  decrypt: (c) => Buffer.from(c, 'base64').toString('utf8'),
};
const seedStore = new DesktopManagerStore(storeDir, dummyProtector);
const seedPeerMgr = new PeerConnectionManager(seedStore, { allowLoopback: true });
await seedPeerMgr.pairHost({
  peerId: 'seed-peer',
  endpoint: peerEndpoint,
  expectedFingerprint: peerCert.fingerprint,
  hostKey: peerHostKey,
  mode: 'host-key',
  alias: 'Mac Studio 研发机',
});
seedStore.upsertPeer({
  id: 'codex::windows-laptop-03::ws-main::desktop-runtime',
  agentId: 'codex',
  name: 'Windows / LAPTOP-F0OKUIVU',
  target: {
    agentId: 'codex',
    hostId: 'windows-laptop-03',
    workspaceId: 'ws-main',
    runtimeId: 'desktop-runtime',
  },
  connectionMode: 'host-key',
  fingerprint: '8f3b21c4e9d07a12f6c3b8e49a1d5e2f7c8b4a10d3e6f9024b6c8e1a3d5f7092',
  certificateChanged: false,
  routes: [{ kind: 'lan', endpoint: 'https://192.168.8.105:8795', active: true }],
  discoveryStatus: 'discovered',
  reachabilityStatus: 'reachable',
  connectionStatus: 'disconnected',
  authorizationStatus: 'unpaired',
  capabilities: [],
  lastVerifiedAt: new Date().toISOString(),
  secrets: {},
});
seedStore.setInboundAlias(phone1.sha, 'iPhone 15 Pro Max（主力机）');
seedStore.setInboundAlias(phone2.sha, '旧测试机（已撤销）');
seedStore.addDiagnostic({
  scope: 'local-admin-ipc',
  stage: 'connected',
  level: 'info',
  targetHostId: localTarget.hostId,
  message: '已通过私有 Unix Socket 连接本机 Host 权威授权状态',
});
seedStore.addDiagnostic({
  scope: 'discovery',
  stage: 'lan-scan',
  level: 'info',
  message: '本轮局域网扫描核验完成，已过滤无效链路本地地址与非私有网段',
});

// Build a REAL Ed25519-signed release manifest using the REAL SHA-256 of the actual built macOS DMG!
const dmgPath = join(
  worktreeRoot,
  'apps/host-desktop/out/make/dmg/arm64/Agent Hub Host Manager-0.1.0-arm64.dmg',
);
if (!existsSync(dmgPath)) {
  throw new Error(`Required macOS DMG artifact is missing: ${dmgPath}`);
}
const dmgBytes = readFileSync(dmgPath);
const dmgSha256 = createHash('sha256').update(dmgBytes).digest('hex');
const dmgSize = statSync(dmgPath).size;
const lockSha256 = createHash('sha256')
  .update(readFileSync(join(worktreeRoot, 'pnpm-lock.yaml')))
  .digest('hex');
const edKey = generateKeyPairSync('ed25519');
const manifestPayload = {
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
    '已验证 Apple Silicon macOS 候选（提供本机监听启停、四态登录自启、Bonjour/NWBrowser 发现、v1 X25519 配对与入站撤销）；Windows x64 安装包待原生 Windows 构建签名后独立列入。',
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
};
const signedManifestPath = join(workDir, 'signed-release-manifest.json');
const trustAnchorsPath = join(workDir, 'trust-anchors.json');
writeFileSync(
  signedManifestPath,
  JSON.stringify(
    {
      keyId: 'bcai-release-ed25519-2026',
      algorithm: 'ed25519',
      payload: manifestPayload,
      signatureBase64: sign(
        null,
        canonicalReleaseManifestBytes(manifestPayload),
        edKey.privateKey,
      ).toString('base64'),
    },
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

// 3. Launch REAL Electron Desktop Manager and capture real PNG screenshots of every page & modal!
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
        HOST_DESKTOP_ACCEPTANCE_PROBE_URL: peerEndpoint,
        HOST_DESKTOP_RELEASE_MANIFEST_FILE: signedManifestPath,
        HOST_DESKTOP_TRUST_ANCHORS_FILE: trustAnchorsPath,
      },
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error('Electron visual capture timed out'));
    }, 35_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun();
      else rejectRun(new Error(`Electron exited with code ${code}`));
    });
  });

  // Compute SHA-256 manifest of all captured screenshots
  const files = readdirSync(captureOutDir)
    .filter((f) => f.endsWith('.png'))
    .sort();
  const manifest = files.map((file) => {
    const abs = join(captureOutDir, file);
    const bytes = readFileSync(abs);
    return {
      file,
      path: abs,
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
  writeFileSync(
    join(captureOutDir, 'screenshots-manifest.json'),
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        localHostFingerprint: localCert.fingerprint,
        peerHostEndpoint: peerEndpoint,
        screenshots: manifest,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(JSON.stringify({ ok: true, count: manifest.length, screenshots: manifest }, null, 2));
} finally {
  localAdmin.close();
  peerServer.close();
  rmSync(workDir, { recursive: true, force: true });
}
