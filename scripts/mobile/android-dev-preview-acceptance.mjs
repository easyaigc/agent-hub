import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { DevPreviews } from '../../packages/dev-preview/dist/index.js';
import { installAndroidApkIfNeeded } from './android-install-if-needed.mjs';

const devPreviewRequire = createRequire(
  new URL('../../packages/dev-preview/package.json', import.meta.url),
);
const { WebSocketServer } = devPreviewRequire('ws');

const serial = process.env.ANDROID_SERIAL || '';
assert(/^emulator-[0-9]{4,5}$/.test(serial), `Set ANDROID_SERIAL=emulator-... (got "${serial}")`);

const toolchain = JSON.parse(readFileSync('.local/mobile-toolchain.json', 'utf8'));
const adb = resolve(toolchain.androidSdk, 'platform-tools/adb');
const pkg = 'com.easyai.agenthub.android.acceptance';

function shaHex(seed) {
  return createHash('sha256').update(seed).digest('hex');
}

const authToken = 'f76-host-secret-' + randomUUID();
const hostId = 'host-f76-' + randomUUID();
const workspaceId = shaHex('ws-' + hostId);
const runtimeId = shaHex('rt-' + hostId);
const threadId = randomUUID();
const target = { agentId: 'codex', hostId, workspaceId, runtimeId };

// Live state observed by the real desktop DEV server & real DevPreviews engine.
const state = {
  homeLoads: 0,
  subpageLoads: 0,
  apiPosts: 0,
  wsAcks: 0,
  credentialLeaked: false,
  failNextDelete: false,
  activeLeaseIds: new Set(),
  lastCreatedLeaseId: '',
  lastClosedLeaseId: '',
  lastFailedDeleteLeaseId: '',
  devServerAlive: true,
};

// 1. Start a real local HTTP + API + WebSocket DEV server on 127.0.0.1.
const devServer = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (
    req.headers.cookie?.includes('__agent_hub_preview') ||
    req.headers.authorization?.includes(authToken)
  ) {
    state.credentialLeaked = true;
  }
  if (url.pathname === '/') {
    state.homeLoads += 1;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>F76 Dev Preview</title></head>
<body>
  <h1 id="status">DEV_PREVIEW_HOME_OK</h1>
  <script>
    (async () => {
      try {
        await fetch('/api/ping', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cookie: document.cookie || '' })
        });
      } catch (e) {}
      try {
        const ws = new WebSocket('ws://' + location.host + '/ws');
        ws.onmessage = (ev) => {
          if (ev.data === 'WS_HMR_TICK_1') ws.send('WS_CLIENT_ACK');
        };
      } catch (e) {}
    })();
  </script>
</body>
</html>`);
    return;
  }
  if (url.pathname === '/api/ping' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (body.includes('__agent_hub_preview') || body.includes(authToken)) {
        state.credentialLeaked = true;
      }
      state.apiPosts += 1;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, count: state.apiPosts }));
    });
    return;
  }
  if (url.pathname === '/subpage') {
    state.subpageLoads += 1;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>F76 Subpage</title></head>
<body>
  <h1>SUBPAGE_${url.searchParams.get('step') || 'none'}</h1>
  <a id="ext" href="https://example.com/blocked">External</a>
  <script>
    setTimeout(() => {
      document.getElementById('ext').click();
    }, 250);
  </script>
</body>
</html>`);
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

const devWs = new WebSocketServer({ noServer: true });
devServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  devWs.handleUpgrade(req, socket, head, (ws) => {
    ws.on('message', (data) => {
      if (data.toString('utf8') === 'WS_CLIENT_ACK') {
        state.wsAcks += 1;
      }
    });
    ws.send('WS_HMR_TICK_1');
  });
});

await new Promise((resolveListen) => devServer.listen(0, '127.0.0.1', resolveListen));
const devPort = devServer.address().port;

// 2. Start a Host HTTP+WS server backed by the REAL @codex-manage/dev-preview DevPreviews engine.
const devPreviews = new DevPreviews({
  target: () => target,
  authorize: (req) => {
    if (req.headers.authorization !== `Bearer ${authToken}`) {
      const err = new Error('Unauthorized');
      err.status = 401;
      throw err;
    }
    return req.headers.authorization;
  },
  scope: async (tid) => {
    if (tid !== threadId) {
      const err = new Error('Thread not found');
      err.status = 404;
      throw err;
    }
  },
  identity: async (port) => `local-dev-pid-${port}-${process.pid}`,
});

const hostServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  console.log(`[f76-host] ${req.method} ${url.pathname}${url.search}`);
  try {
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          hostId,
          mode: 'desktop-runtime',
          target,
          capabilities: ['health', 'workspace', 'history', 'preview:http:v1'],
        }),
      );
      return;
    }
    if (req.headers.authorization !== `Bearer ${authToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    if (url.pathname === '/v1/dev-previews') {
      if (req.method === 'DELETE' && state.failNextDelete) {
        state.failNextDelete = false;
        const chunks = [];
        for await (const c of req) chunks.push(c);
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          state.lastFailedDeleteLeaseId = String(parsed.id || '');
        } catch {
          state.lastFailedDeleteLeaseId = '';
        }
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Simulated transient close error' }));
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks);
      const parsedBody = JSON.parse(rawBody.toString('utf8'));
      // Re-inject buffered body for DevPreviews.control by calling create/revoke directly.
      let result;
      if (req.method === 'POST') {
        result = await devPreviews.create(parsedBody, req.headers.authorization);
        state.activeLeaseIds.add(result.id);
        state.lastCreatedLeaseId = result.id;
      } else if (req.method === 'DELETE') {
        result = devPreviews.revoke(
          String(parsedBody.id),
          parsedBody.target,
          String(parsedBody.threadId),
          req.headers.authorization,
        );
        state.activeLeaseIds.delete(result.id);
        state.lastClosedLeaseId = result.id;
      } else {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }
    if (url.pathname === '/v1/workspace') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          name: 'F76 Dev Host',
          connectionMode: 'desktop-runtime',
          readTarget: target,
          nextProjectCursor: null,
          nextThreadCursor: null,
          agentConnectionState: { runtimeConnected: true },
          capabilities: ['health', 'workspace', 'history', 'preview:http:v1'],
          projects: [
            {
              id: 'proj-f76',
              hostId,
              name: 'f76-demo',
              roots: ['/tmp/f76-demo'],
            },
          ],
          threads: [
            {
              id: threadId,
              hostId,
              projectId: 'proj-f76',
              title: 'F76 Dev Preview Session',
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
          threadId,
          hostId,
          readTarget: target,
          messages: [
            {
              id: 'dev-link-msg',
              role: 'assistant',
              kind: 'agentMessage',
              text: `[打开本地开发服务](http://localhost:${devPort}/subpage?step=2)`,
              status: 'completed',
              files: [],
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

devPreviews.attach(hostServer);
await new Promise((resolveListen) => hostServer.listen(0, '127.0.0.1', resolveListen));
const hostPort = hostServer.address().port;

// 3. Tiny admin observation server so the Android test can query real desktop server state.
const adminServer = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        homeLoads: state.homeLoads,
        subpageLoads: state.subpageLoads,
        apiPosts: state.apiPosts,
        wsAcks: state.wsAcks,
        credentialLeaked: state.credentialLeaked,
        activeLeases: state.activeLeaseIds.size,
        lastCreatedLeaseId: state.lastCreatedLeaseId,
        lastClosedLeaseId: state.lastClosedLeaseId,
        lastFailedDeleteLeaseId: state.lastFailedDeleteLeaseId,
        devServerAlive: Boolean(devServer.listening),
        devPreviewHttpCount: devPreviews.counters.http,
        devPreviewUpgradeCount: devPreviews.counters.upgrades,
        devPreviewDeniedCount: devPreviews.counters.denied,
      }),
    );
    return;
  }
  if (url.pathname === '/config' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (typeof parsed.failNextDelete === 'boolean') {
        state.failNextDelete = parsed.failNextDelete;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolveListen) => adminServer.listen(0, '127.0.0.1', resolveListen));
const adminPort = adminServer.address().port;

const reversedPorts = [hostPort, adminPort];
try {
  // Build acceptance APK + test APK using the fixed isolated package (com.easyai.agenthub.android.acceptance).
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
    'com.agenthub.android.DevServicePreviewAcceptanceTest#devServicePreviewEndToEnd',
    '-e',
    'devPreviewAcceptance',
    '1',
    '-e',
    'devPreviewEndpoint',
    `http://127.0.0.1:${hostPort}`,
    '-e',
    'devPreviewToken',
    authToken,
    '-e',
    'devPreviewDevPort',
    String(devPort),
    '-e',
    'devPreviewAdminUrl',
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
      if (code === 0 && buf.includes('OK (1 test)')) resolveOut(buf);
      else rejectOut(new Error(`Instrumentation failed (code=${code})`));
    });
  });

  assert(output.includes('OK (1 test)'));
  assert.equal(state.activeLeaseIds.size, 0, 'All Host dev preview leases must be revoked');
  assert.equal(
    state.credentialLeaked,
    false,
    'No Host credential or preview cookie may leak to WebView JS',
  );
  assert(
    devPreviews.counters.http >= 3,
    `Expected >= 3 forwarded HTTP requests, got ${devPreviews.counters.http}`,
  );
  assert(
    devPreviews.counters.upgrades >= 1,
    `Expected >= 1 forwarded WS upgrade, got ${devPreviews.counters.upgrades}`,
  );
  assert.equal(devServer.listening, true, 'Desktop dev server must remain alive');

  console.log(
    '\nF76_ANDROID_ACCEPTANCE_PASS',
    JSON.stringify(
      {
        serial,
        package: pkg,
        homeLoads: state.homeLoads,
        subpageLoads: state.subpageLoads,
        apiPosts: state.apiPosts,
        wsAcks: state.wsAcks,
        devPreviewHttpCount: devPreviews.counters.http,
        devPreviewUpgradeCount: devPreviews.counters.upgrades,
        devPreviewDeniedCount: devPreviews.counters.denied,
        activeLeases: state.activeLeaseIds.size,
        devServerAlive: devServer.listening,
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
      // Ignore cleanup errors when adb reverse was not active.
    }
  }
  devPreviews.close();
  devWs.close();
  devServer.close();
  hostServer.close();
  adminServer.close();
}
