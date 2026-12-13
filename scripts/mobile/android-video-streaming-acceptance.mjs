import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AttachmentReads,
  attachmentReadScope,
} from '../../apps/host-agent/dist/attachment-reads.js';
import {
  ATTACHMENT_READ_CAPABILITY,
  ATTACHMENT_READ_MODE,
  machineRuntimeTargetKey,
} from '../../packages/protocol/dist/index.js';
import { installAndroidApkIfNeeded } from './android-install-if-needed.mjs';

const serial = process.env.ANDROID_SERIAL || '';
assert(/^emulator-[0-9]{4,5}$/.test(serial), `Set ANDROID_SERIAL=emulator-... (got "${serial}")`);

const toolchain = JSON.parse(readFileSync('.local/mobile-toolchain.json', 'utf8'));
const adb = resolve(toolchain.androidSdk, 'platform-tools/adb');
const pkg = 'com.easyai.agenthub.android.acceptance';

function shaHex(seed) {
  return createHash('sha256').update(seed).digest('hex');
}

const workDir = mkdtempSync(join(tmpdir(), 'f77-video-accept-'));
const stateDir = join(workDir, 'state');
const videoPath = join(workDir, 'synthetic-demo.mp4');

// Generate a real 12-second faststart H.264/AAC MP4 (~2.5-3.5 MiB so it spans 10+ 256 KiB Range blocks).
execFileSync(
  'ffmpeg',
  [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x360:rate=30:duration=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=12',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-b:v',
    '2200k',
    '-minrate',
    '2000k',
    '-maxrate',
    '2600k',
    '-bufsize',
    '4000k',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-movflags',
    '+faststart',
    videoPath,
  ],
  { stdio: 'pipe' },
);

const videoBytes = readFileSync(videoPath);
const videoSha = createHash('sha256').update(videoBytes).digest('hex');
const videoSize = statSync(videoPath).size;
assert(
  videoSize > 1024 * 1024,
  `Expected synthetic video > 1 MiB for multi-block range streaming, got ${videoSize}`,
);

const authToken = 'f77-video-token-' + randomUUID();
const hostId = 'host-f77-stream-' + randomUUID();
const legacyHostId = 'host-f77-legacy-' + randomUUID();
const workspaceId = shaHex('ws-' + hostId);
const runtimeId = shaHex('rt-' + hostId);
const legacyWorkspaceId = shaHex('ws-' + legacyHostId);
const legacyRuntimeId = shaHex('rt-' + legacyHostId);
const threadId = randomUUID();
const legacyThreadId = randomUUID();
const attachmentId = randomUUID();
const legacyAttachmentId = randomUUID();

const streamTarget = { agentId: 'codex', hostId, workspaceId, runtimeId };
const legacyTarget = {
  agentId: 'codex',
  hostId: legacyHostId,
  workspaceId: legacyWorkspaceId,
  runtimeId: legacyRuntimeId,
};

const streamFileMeta = {
  id: attachmentId,
  name: 'synthetic-demo.mp4',
  mediaType: 'video/mp4',
  sizeBytes: videoSize,
  hostId,
  threadId,
  sha256: videoSha,
};

const legacyFileMeta = {
  id: legacyAttachmentId,
  name: 'legacy-demo.mp4',
  mediaType: 'video/mp4',
  sizeBytes: videoSize,
  hostId: legacyHostId,
  threadId: legacyThreadId,
  sha256: videoSha,
};

const metrics = {
  readIds: new Set(),
  rangeRequests: 0,
  rangeBytesServed: 0,
  maxRangeStart: 0,
  cancelRequests: 0,
  fullDownloads: 0,
  legacyFullDownloads: 0,
};

execFileSync('mkdir', ['-p', stateDir]);
const attachmentReads = new AttachmentReads(
  {
    hostId,
    readingTarget: () => streamTarget,
    prepareAttachmentRead: async (tid, sourceId, output, signal, reserve, progress) => {
      assert.equal(tid, threadId);
      assert.equal(sourceId, attachmentId);
      await reserve(videoSize);
      signal.throwIfAborted();
      await output.writeFile(videoBytes);
      progress(videoSize, videoSize);
      return {
        file: streamFileMeta,
        assertSource: async () => {
          // Synthetic source remains immutable during the test.
        },
      };
    },
  },
  stateDir,
);

const streamServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  try {
    if (url.pathname === '/healthz' || url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          hostId,
          mode: 'desktop-runtime',
          target: streamTarget,
          capabilities: ['health', 'workspace', 'history', ATTACHMENT_READ_CAPABILITY],
        }),
      );
      return;
    }
    if (req.headers.authorization !== `Bearer ${authToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    if (
      url.pathname === '/v1/attachments/resolve' &&
      url.searchParams.get('read') === ATTACHMENT_READ_MODE
    ) {
      const readId = url.searchParams.get('readId') || '';
      const tid = url.searchParams.get('threadId') || '';
      const aid = url.searchParams.get('id') || '';
      const scope = attachmentReadScope(
        machineRuntimeTargetKey(streamTarget),
        req.headers.authorization || '',
      );
      if (req.method === 'GET') {
        metrics.readIds.add(readId.toLowerCase());
        const prep = await attachmentReads.prepare(readId, scope, tid, aid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            hostId,
            readTarget: streamTarget,
            threadId: tid,
            sourceAttachmentId: aid,
            ...prep,
          }),
        );
        return;
      }
      if (req.method === 'DELETE') {
        metrics.cancelRequests += 1;
        await attachmentReads.cancel(readId, scope, tid, aid);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ readId, phase: 'cancelled' }));
        return;
      }
    }
    if (
      url.pathname === '/v1/attachments' &&
      url.searchParams.get('read') === ATTACHMENT_READ_MODE
    ) {
      const readId = url.searchParams.get('readId') || '';
      const tid = url.searchParams.get('threadId') || '';
      const aid = url.searchParams.get('id') || '';
      const scope = attachmentReadScope(
        machineRuntimeTargetKey(streamTarget),
        req.headers.authorization || '',
      );
      const rangeHeader = req.headers.range || '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      if (match) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        metrics.rangeRequests += 1;
        metrics.rangeBytesServed += end - start + 1;
        if (start > metrics.maxRangeStart) metrics.maxRangeStart = start;
      }
      await attachmentReads.serve(req, res, readId, scope, tid, aid, () => {});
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
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          name: 'F77 Range Host',
          connectionMode: 'desktop-runtime',
          readTarget: streamTarget,
          nextProjectCursor: null,
          nextThreadCursor: null,
          agentConnectionState: { runtimeConnected: true },
          capabilities: ['health', 'workspace', 'history', ATTACHMENT_READ_CAPABILITY],
          projects: [{ id: 'proj-f77', hostId, name: 'f77-video', roots: ['/tmp/f77-video'] }],
          threads: [
            {
              id: threadId,
              hostId,
              projectId: 'proj-f77',
              title: 'F77 Streaming Session',
              state: 'idle',
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/v1/history') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          threadId,
          readTarget: streamTarget,
          messages: [
            {
              id: 'video-msg',
              role: 'assistant',
              kind: 'agentMessage',
              text: `[播放合成视频](codex-attachment://open?id=${attachmentId})`,
              status: 'completed',
              files: [],
              attachments: [streamFileMeta],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  } catch (err) {
    res.writeHead(err?.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err?.message || 'Internal Error' }));
  }
});

const legacyServer = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/healthz' || url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        hostId: legacyHostId,
        mode: 'desktop-runtime',
        target: legacyTarget,
        capabilities: ['health', 'workspace', 'history'],
      }),
    );
    return;
  }
  if (req.headers.authorization !== `Bearer ${authToken}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }
  if (url.pathname === '/v1/attachments') {
    metrics.legacyFullDownloads += 1;
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(videoSize),
      'X-Content-SHA256': videoSha,
    });
    res.end(videoBytes);
    return;
  }
  if (url.pathname === '/v1/workspace') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId: legacyHostId,
        name: 'F77 Legacy Host',
        connectionMode: 'desktop-runtime',
        readTarget: legacyTarget,
        nextProjectCursor: null,
        nextThreadCursor: null,
        agentConnectionState: { runtimeConnected: true },
        capabilities: ['health', 'workspace', 'history'],
        projects: [
          {
            id: 'proj-legacy',
            hostId: legacyHostId,
            name: 'f77-legacy',
            roots: ['/tmp/f77-legacy'],
          },
        ],
        threads: [
          {
            id: legacyThreadId,
            hostId: legacyHostId,
            projectId: 'proj-legacy',
            title: 'F77 Legacy Session',
            state: 'idle',
          },
        ],
      }),
    );
    return;
  }
  if (url.pathname === '/v1/history') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId: legacyHostId,
        threadId: legacyThreadId,
        readTarget: legacyTarget,
        messages: [
          {
            id: 'legacy-video-msg',
            role: 'assistant',
            kind: 'agentMessage',
            text: `[播放旧版回退视频](codex-attachment://open?id=${legacyAttachmentId})`,
            status: 'completed',
            files: [],
            attachments: [legacyFileMeta],
          },
        ],
      }),
    );
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

const adminServer = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        distinctReadIds: metrics.readIds.size,
        rangeRequests: metrics.rangeRequests,
        rangeBytesServed: metrics.rangeBytesServed,
        maxRangeStart: metrics.maxRangeStart,
        cancelRequests: metrics.cancelRequests,
        fullDownloads: metrics.fullDownloads,
        legacyFullDownloads: metrics.legacyFullDownloads,
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

await new Promise((r) => streamServer.listen(0, '127.0.0.1', r));
await new Promise((r) => legacyServer.listen(0, '127.0.0.1', r));
await new Promise((r) => adminServer.listen(0, '127.0.0.1', r));
const streamPort = streamServer.address().port;
const legacyPort = legacyServer.address().port;
const adminPort = adminServer.address().port;
const reversedPorts = [streamPort, legacyPort, adminPort];

try {
  execFileSync(
    './gradlew',
    [
      '--no-daemon',
      '--console=plain',
      '-PagentHubAcceptance=true',
      ':android:assembleDebug',
      ':android:assembleDebugAndroidTest',
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        JAVA_HOME: toolchain.javaHome,
        ANDROID_HOME: toolchain.androidSdk,
      },
    },
  );

  const appApk = resolve('.build/native/android/outputs/apk/debug/android-debug.apk');
  const testApk = resolve(
    '.build/native/android/outputs/apk/androidTest/debug/android-debug-androidTest.apk',
  );
  await installAndroidApkIfNeeded({ adb, serial, packageName: pkg, apk: appApk });
  await installAndroidApkIfNeeded({ adb, serial, packageName: `${pkg}.test`, apk: testApk });
  execFileSync(adb, ['-s', serial, 'shell', 'pm', 'clear', pkg], { stdio: 'inherit' });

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
    'com.agenthub.android.NativeVideoPlaybackUnitTest,com.agenthub.android.NativeVideoPlaybackAcceptanceTest#streamingRangePlaybackSeekFullscreenCancelAndLegacyFallback',
    '-e',
    'videoStreamingAcceptance',
    '1',
    '-e',
    'videoStreamEndpoint',
    `http://127.0.0.1:${streamPort}`,
    '-e',
    'videoLegacyEndpoint',
    `http://127.0.0.1:${legacyPort}`,
    '-e',
    'videoToken',
    authToken,
    '-e',
    'videoAdminUrl',
    `http://127.0.0.1:${adminPort}`,
    '-e',
    'videoSizeBytes',
    String(videoSize),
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
      if (code === 0 && buf.includes('OK (3 tests)')) resolveOut(buf);
      else rejectOut(new Error(`Instrumentation failed (code=${code})`));
    });
  });

  assert(output.includes('OK (3 tests)'));
  assert(metrics.rangeRequests >= 2, 'Expected multiple range-v1 reads');
  assert(metrics.maxRangeStart > videoSize / 2, 'Expected seek to trigger high-offset range read');
  assert(metrics.cancelRequests >= 1, 'Expected exit cancel request');
  assert.equal(metrics.fullDownloads, 0, 'Streaming host must not fall back to full download');
  assert(metrics.legacyFullDownloads >= 1, 'Legacy host must fall back to complete download');

  console.log(
    '\nF77_ANDROID_ACCEPTANCE_PASS',
    JSON.stringify(
      {
        serial,
        package: pkg,
        videoSizeBytes: videoSize,
        distinctReadIds: metrics.readIds.size,
        rangeRequests: metrics.rangeRequests,
        rangeBytesServed: metrics.rangeBytesServed,
        maxRangeStart: metrics.maxRangeStart,
        cancelRequests: metrics.cancelRequests,
        fullDownloads: metrics.fullDownloads,
        legacyFullDownloads: metrics.legacyFullDownloads,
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
  streamServer.close();
  legacyServer.close();
  adminServer.close();
  rmSync(workDir, { recursive: true, force: true });
}
