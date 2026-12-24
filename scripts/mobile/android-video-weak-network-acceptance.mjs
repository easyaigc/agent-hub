import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer as createHTTP } from 'node:http';
import { createServer as createHTTPS } from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AttachmentReads,
  attachmentReadScope,
} from '../../apps/host-agent/dist/attachment-reads.js';
import { PrivateConnections } from '../../apps/host-agent/dist/private-connections.js';
import {
  ATTACHMENT_READ_CAPABILITY,
  ATTACHMENT_READ_MODE,
  ATTACHMENT_SMOOTH_READ_CAPABILITY,
  machineRuntimeTargetKey,
  parseAttachmentReadQuality,
} from '../../packages/protocol/dist/index.js';
import { installAndroidApkIfNeeded } from './android-install-if-needed.mjs';

const serial = process.env.ANDROID_SERIAL || '';
const physical = Boolean(serial && !serial.startsWith('emulator-'));
assert(
  serial && (!physical || process.env.ANDROID_ALLOW_PHYSICAL === '1'),
  `Set ANDROID_SERIAL (and ANDROID_ALLOW_PHYSICAL=1 for physical devices), got "${serial}"`,
);

const toolchain = JSON.parse(readFileSync('.local/mobile-toolchain.json', 'utf8'));
const adb = resolve(toolchain.androidSdk, 'platform-tools/adb');
const pkg = 'com.easyai.agenthub.android.acceptance';

function detectLanIPv4() {
  if (process.env.WEAK_VIDEO_HOST_IP) return process.env.WEAK_VIDEO_HOST_IP;
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (
        entry.family === 'IPv4' &&
        !entry.internal &&
        /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(entry.address)
      ) {
        return entry.address;
      }
    }
  }
  return '127.0.0.1';
}

const bindHost = physical ? detectLanIPv4() : '127.0.0.1';
const weakKbps = Number(process.env.WEAK_NET_KBPS || 850);
const weakRttMs = Number(process.env.WEAK_NET_RTT_MS || 220);

const workDir = mkdtempSync(join(tmpdir(), 'f77-weak-video-'));
const stateDir = join(workDir, 'state');
const tlsDir = join(workDir, 'tls');
const videoPath = join(workDir, 'high-bitrate-demo.mp4');
execFileSync('mkdir', ['-p', stateDir, tlsDir]);

// Generate a real 15s 1280x720 high-bitrate (~4.5 Mbps) H.264/AAC MP4 so original streaming
// genuinely stalls under a ~420 kbps weak link, while Host ffmpeg transcoding (~500 kbps) plays smoothly.
execFileSync(
  'ffmpeg',
  [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1280x720:rate=30:duration=15',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=15',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-b:v',
    '4200k',
    '-minrate',
    '3800k',
    '-maxrate',
    '4800k',
    '-bufsize',
    '6000k',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    videoPath,
  ],
  { stdio: 'pipe' },
);

const videoBytes = readFileSync(videoPath);
const videoSha = createHash('sha256').update(videoBytes).digest('hex');
const videoSize = statSync(videoPath).size;
assert(videoSize > 4 * 1024 * 1024, `Expected high-bitrate video > 4 MiB, got ${videoSize}`);

// Generate self-signed TLS cert with SAN matching bindHost for real Wi-Fi HTTPS transport.
execFileSync(
  '/usr/bin/openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(tlsDir, 'key.pem'),
    '-out',
    join(tlsDir, 'cert.pem'),
    '-days',
    '2',
    '-subj',
    '/CN=WeakNet Acceptance Host',
    '-addext',
    `subjectAltName=IP:${bindHost}`,
  ],
  { stdio: 'ignore' },
);
chmodSync(join(tlsDir, 'key.pem'), 0o600);
chmodSync(join(tlsDir, 'cert.pem'), 0o600);
const tlsKey = readFileSync(join(tlsDir, 'key.pem'));
const tlsCert = readFileSync(join(tlsDir, 'cert.pem'));
const fingerprint = new X509Certificate(tlsCert).fingerprint256.replaceAll(':', '').toLowerCase();

const grantCode = 'ahp_weak_video_' + randomUUID().replaceAll('-', '');
const hostId = 'host-weak-video-' + randomUUID();
const workspaceId = createHash('sha256')
  .update('ws-' + hostId)
  .digest('hex');
const runtimeId = createHash('sha256')
  .update('rt-' + hostId)
  .digest('hex');
const threadId = randomUUID();
const attachmentId = randomUUID();
const target = { agentId: 'codex', hostId, workspaceId, runtimeId };

const fileMeta = {
  id: attachmentId,
  name: 'high-bitrate-demo.mp4',
  mediaType: 'video/mp4',
  sizeBytes: videoSize,
  hostId,
  threadId,
  sha256: videoSha,
};

const metrics = {
  originalPrepares: 0,
  smoothPrepares: 0,
  originalRangeRequests: 0,
  smoothRangeRequests: 0,
  totalRangeRequests: 0,
  cancelRequests: 0,
  fullDownloads: 0,
  seenReadQualities: new Map(),
};

const issuer = new PrivateConnections(stateDir);
const attachmentReads = new AttachmentReads(
  {
    hostId,
    readingTarget: () => target,
    prepareAttachmentRead: async (tid, sourceId, output, signal, reserve, progress) => {
      assert.equal(tid, threadId);
      assert.equal(sourceId, attachmentId);
      await reserve(videoSize);
      signal.throwIfAborted();
      await output.writeFile(videoBytes);
      progress(videoSize, videoSize);
      return {
        file: fileMeta,
        assertSource: async () => {},
      };
    },
  },
  stateDir,
);

let hostEndpoint = '';

// Paced HTTPS wrapper: injects RTT delay and throttles Range bytes to weakKbps so original 4.5 Mbps
// video genuinely stalls, triggering automatic fallback to Host-transcoded smooth preview.
function createThrottledResponse(res, rttMs, kbps) {
  const bytesPerMs = (kbps * 1000) / 8 / 1000;
  let closed = false;
  res.on('close', () => {
    closed = true;
  });
  return {
    async sendRangeBuffer(statusCode, headers, buffer) {
      await delay(rttMs);
      if (closed || res.destroyed) return;
      res.writeHead(statusCode, headers);
      const chunkSize = 8 * 1024;
      let offset = 0;
      const started = performance.now();
      while (offset < buffer.length && !closed && !res.destroyed) {
        const end = Math.min(buffer.length, offset + chunkSize);
        res.write(buffer.subarray(offset, end));
        offset = end;
        const expectedElapsed = offset / bytesPerMs;
        const actualElapsed = performance.now() - started;
        if (expectedElapsed > actualElapsed + 5) {
          await delay(expectedElapsed - actualElapsed);
        }
      }
      if (!closed && !res.destroyed) res.end();
    },
  };
}

const server = createHTTPS({ key: tlsKey, cert: tlsCert }, async (req, res) => {
  const url = new URL(req.url || '/', 'https://localhost');
  const sendJson = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  try {
    if (req.method === 'GET' && url.pathname === '/host') {
      sendJson(200, {
        version: 1,
        agentId: 'codex',
        name: 'WeakNet Video Host',
        target,
        fingerprint,
        endpoints: [hostEndpoint],
        endpointHints: [{ endpoint: hostEndpoint, networkKind: 'lan' }],
        connectionMode: 'host-key',
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/connection/claim') {
      if (req.headers.authorization !== `Bearer ${grantCode}`) {
        sendJson(401, { error: 'Unauthorized claim' });
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const reply = issuer.claim(input, target);
      sendJson(200, reply);
      return;
    }

    if (url.pathname === '/healthz' || url.pathname === '/health') {
      sendJson(200, {
        ok: true,
        hostId,
        mode: 'desktop-runtime',
        target,
        capabilities: [
          'health',
          'workspace',
          'history',
          ATTACHMENT_READ_CAPABILITY,
          ATTACHMENT_SMOOTH_READ_CAPABILITY,
        ],
      });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!bearer || !issuer.accepts(Buffer.from(bearer), target)) {
      sendJson(401, { error: 'Unauthorized' });
      return;
    }

    if (
      url.pathname === '/v1/attachments/resolve' &&
      url.searchParams.get('read') === ATTACHMENT_READ_MODE
    ) {
      const readId = (url.searchParams.get('readId') || '').toLowerCase();
      const tid = url.searchParams.get('threadId') || '';
      const aid = url.searchParams.get('id') || '';
      const quality = parseAttachmentReadQuality(url.searchParams.get('quality'));
      const scope = attachmentReadScope(machineRuntimeTargetKey(target), authHeader);

      if (req.method === 'GET') {
        await delay(weakRttMs);
        if (!metrics.seenReadQualities.has(readId)) {
          metrics.seenReadQualities.set(readId, quality);
          if (quality === 'smooth') metrics.smoothPrepares += 1;
          else metrics.originalPrepares += 1;
          console.log(`[weak-host] resolve quality=${quality} readId=${readId}`);
        }
        const prep = await attachmentReads.prepare(readId, scope, tid, aid, quality);
        sendJson(200, {
          hostId,
          readTarget: target,
          threadId: tid,
          sourceAttachmentId: aid,
          ...prep,
        });
        return;
      }
      if (req.method === 'DELETE') {
        metrics.cancelRequests += 1;
        await attachmentReads.cancel(readId, scope, tid, aid);
        sendJson(200, { readId, phase: 'cancelled' });
        return;
      }
    }

    if (
      url.pathname === '/v1/attachments' &&
      url.searchParams.get('read') === ATTACHMENT_READ_MODE
    ) {
      const readId = (url.searchParams.get('readId') || '').toLowerCase();
      const tid = url.searchParams.get('threadId') || '';
      const aid = url.searchParams.get('id') || '';
      const quality = parseAttachmentReadQuality(url.searchParams.get('quality'));
      const scope = attachmentReadScope(machineRuntimeTargetKey(target), authHeader);
      metrics.totalRangeRequests += 1;
      if (quality === 'smooth') metrics.smoothRangeRequests += 1;
      else metrics.originalRangeRequests += 1;
      console.log(
        `[weak-host] range quality=${quality} range=${req.headers.range || ''} readId=${readId}`,
      );

      // Capture AttachmentReads response headers + body so we can shape it with weakKbps + weakRttMs.
      let capturedStatus = 200;
      const capturedHeaders = {};
      const capturedChunks = [];
      const fakeRes = new Writable({
        write(chunk, _encoding, callback) {
          capturedChunks.push(Buffer.from(chunk));
          callback();
        },
      });
      fakeRes.setHeader = (k, v) => {
        capturedHeaders[k] = v;
      };
      fakeRes.writeHead = (status, headers = {}) => {
        capturedStatus = status;
        Object.assign(capturedHeaders, headers);
        return fakeRes;
      };
      await attachmentReads.serve(req, fakeRes, readId, scope, tid, aid, () => {});
      const payload = Buffer.concat(capturedChunks);
      await createThrottledResponse(res, weakRttMs, weakKbps).sendRangeBuffer(
        capturedStatus,
        capturedHeaders,
        payload,
      );
      return;
    }

    if (url.pathname === '/v1/attachments') {
      metrics.fullDownloads += 1;
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(videoSize),
        'X-Content-SHA256': videoSha,
      });
      res.end(videoBytes);
      return;
    }

    if (url.pathname === '/v1/workspace') {
      sendJson(200, {
        hostId,
        name: 'WeakNet Video Host',
        connectionMode: 'desktop-runtime',
        readTarget: target,
        nextProjectCursor: null,
        nextThreadCursor: null,
        agentConnectionState: { runtimeConnected: true },
        capabilities: [
          'health',
          'workspace',
          'history',
          ATTACHMENT_READ_CAPABILITY,
          ATTACHMENT_SMOOTH_READ_CAPABILITY,
        ],
        projects: [{ id: 'proj-weak', hostId, name: 'weak-video', roots: ['/tmp/weak-video'] }],
        threads: [
          {
            id: threadId,
            hostId,
            projectId: 'proj-weak',
            title: 'WeakNet Video Session',
            state: 'idle',
          },
        ],
      });
      return;
    }

    if (url.pathname === '/v1/history') {
      sendJson(200, {
        hostId,
        threadId,
        readTarget: target,
        messages: [
          {
            id: 'weak-video-msg',
            role: 'assistant',
            kind: 'agentMessage',
            text: `[弱网视频预览测试](codex-attachment://open?id=${attachmentId})`,
            status: 'completed',
            files: [],
            attachments: [fileMeta],
          },
        ],
      });
      return;
    }

    sendJson(404, { error: 'Not Found' });
  } catch (err) {
    if (!res.headersSent) {
      sendJson(err?.status || 500, { error: err?.message || 'Internal Error' });
    }
  }
});

const adminServer = createHTTP((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        originalPrepares: metrics.originalPrepares,
        smoothPrepares: metrics.smoothPrepares,
        originalRangeRequests: metrics.originalRangeRequests,
        smoothRangeRequests: metrics.smoothRangeRequests,
        totalRangeRequests: metrics.totalRangeRequests,
        cancelRequests: metrics.cancelRequests,
        fullDownloads: metrics.fullDownloads,
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

await new Promise((r) => server.listen(0, bindHost, r));
await new Promise((r) => adminServer.listen(0, '127.0.0.1', r));
const hostPort = server.address().port;
const adminPort = adminServer.address().port;
hostEndpoint = `https://${bindHost}:${hostPort}`;
const reversedPorts = physical ? [adminPort] : [adminPort];

try {
  execFileSync(
    'node',
    [
      'scripts/mobile/gradle.mjs',
      '-PagentHubAcceptance=true',
      ':android:assembleDebug',
      ':android:assembleDebugAndroidTest',
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        KOTLIN_NATIVE_HOME:
          process.env.KOTLIN_NATIVE_HOME ||
          '/Users/easyai03/.konan/kotlin-native-prebuilt-macos-aarch64-2.4.21',
      },
    },
  );

  const appApk = resolve('.build/native/android/outputs/apk/debug/android-debug.apk');
  const testApk = resolve(
    '.build/native/android/outputs/apk/androidTest/debug/android-debug-androidTest.apk',
  );
  await installAndroidApkIfNeeded({
    adb,
    serial,
    packageName: pkg,
    apk: appApk,
    allowPhysical: physical,
  });
  await installAndroidApkIfNeeded({
    adb,
    serial,
    packageName: `${pkg}.test`,
    apk: testApk,
    allowPhysical: physical,
  });
  execFileSync(adb, ['-s', serial, 'shell', 'pm', 'clear', pkg], { stdio: 'inherit' });
  execFileSync(adb, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], {
    stdio: 'ignore',
  });

  for (const port of reversedPorts) {
    execFileSync(adb, ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`], {
      stdio: 'inherit',
    });
  }

  const instArgs = [
    '-s',
    serial,
    'shell',
    'am',
    'instrument',
    '-w',
    '-r',
    '-e',
    'class',
    'com.agenthub.android.NativeVideoPlaybackUnitTest,com.agenthub.android.NativeVideoPlaybackAcceptanceTest#weakNetworkAutoSmoothFallbackAndManualQualitySwitch',
    '-e',
    'videoStreamingAcceptance',
    '1',
    '-e',
    'nativeForeground',
    '1',
    '-e',
    'weakVideoEndpoint',
    hostEndpoint,
    '-e',
    'weakVideoSecret',
    grantCode,
    '-e',
    'weakVideoFingerprintPrefix',
    fingerprint.slice(0, 12),
    '-e',
    'weakVideoAdminUrl',
    `http://127.0.0.1:${adminPort}`,
    `${pkg}.test/androidx.test.runner.AndroidJUnitRunner`,
  ];

  const output = await new Promise((resolveOut, rejectOut) => {
    const child = spawn(adb, instArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      process.stdout.write(d);
      buf += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      process.stderr.write(d);
      buf += d.toString('utf8');
    });
    child.on('exit', (code) => {
      if (code === 0 && buf.includes('OK (4 tests)')) resolveOut(buf);
      else rejectOut(new Error(`Instrumentation failed (code=${code})`));
    });
  });

  assert(output.includes('OK (4 tests)'));
  assert(metrics.originalPrepares >= 2, 'Expected initial and manual original prepares');
  assert(metrics.smoothPrepares >= 2, 'Expected auto and manual smooth prepares');
  assert(metrics.smoothRangeRequests >= 1, 'Expected smooth range requests');
  assert(metrics.cancelRequests >= 2, 'Expected readId cancellations on quality switch and exit');
  assert.equal(metrics.fullDownloads, 0, 'Must not fall back to full download');

  console.log(
    '\nF77_WEAK_NETWORK_REAL_DEVICE_PASS',
    JSON.stringify(
      {
        serial,
        physical,
        hostEndpoint,
        weakKbps,
        weakRttMs,
        originalVideoBytes: videoSize,
        originalPrepares: metrics.originalPrepares,
        smoothPrepares: metrics.smoothPrepares,
        originalRangeRequests: metrics.originalRangeRequests,
        smoothRangeRequests: metrics.smoothRangeRequests,
        cancelRequests: metrics.cancelRequests,
        fullDownloads: metrics.fullDownloads,
      },
      null,
      2,
    ),
  );
} finally {
  for (const port of reversedPorts) {
    try {
      execFileSync(adb, ['-s', serial, 'reverse', '--remove', `tcp:${port}`], { stdio: 'ignore' });
    } catch {
      // Ignore cleanup errors.
    }
  }
  await attachmentReads.close();
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  server.close();
  adminServer.closeIdleConnections?.();
  adminServer.closeAllConnections?.();
  adminServer.close();
  rmSync(workDir, { recursive: true, force: true });
}
