import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DesktopSharedControl } from '../packages/codex-adapter/dist/desktop-shared-control.js';
import { CodexRejection, CodexRuntime } from '../packages/codex-adapter/dist/runtime.js';
import { verifyWindowsDesktopSharedService } from '../packages/codex-adapter/dist/windows-shared-service.js';
import { validateWindowsHostEnvironment } from './windows-host-environment.mjs';

const requireFromHost = createRequire(new URL('../apps/host-agent/package.json', import.meta.url));
const { WebSocket } = requireFromHost('ws');

test('windows host environment accepts shared desktop websocket keys and rejects unknown keys', () => {
  const valid = validateWindowsHostEnvironment({
    environment: {
      CODEX_RUNTIME_MODE: 'desktop-runtime',
      CODEX_SHARED_SERVER_URL: 'ws://127.0.0.1:18795',
      CODEX_SHARED_SERVER_TOKEN_FILE: 'C:\\synthetic\\upstream-ws-token',
      CODEX_WINDOWS_SHARED_SERVICE_CONFIG: 'C:\\synthetic\\config.json',
    },
  });
  assert.equal(valid.CODEX_SHARED_SERVER_URL, 'ws://127.0.0.1:18795');
  assert.throws(
    () =>
      validateWindowsHostEnvironment({
        environment: {
          CODEX_RUNTIME_MODE: 'desktop-runtime',
          CODEX_UNSUPPORTED_KEY: '1',
        },
      }),
    /Invalid Host environment/,
  );
});

test('DesktopSharedControl handles zero-turn no-rollout attachment narrowly', async () => {
  const threadId = randomUUID();
  let turns = [];
  let resumeError = new CodexRejection('no rollout found for thread id ' + threadId, -32600);
  const calls = [];
  const client = {
    onEvent() {},
    onRequest() {},
    onDisconnect() {},
    async connect() {},
    close() {},
    respond() {},
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/loaded/list') return { data: [threadId] };
      if (method === 'thread/read') {
        return {
          thread: {
            id: threadId,
            status: { type: 'idle' },
            projectId: null,
            turns,
          },
        };
      }
      if (method === 'thread/resume') {
        if (resumeError) throw resumeError;
        return { thread: { id: threadId } };
      }
      if (method === 'turn/start') return { turn: { id: 'turn-1', status: 'inProgress' } };
      throw new Error('Unexpected method ' + method);
    },
  };

  const control = new DesktopSharedControl('ws://127.0.0.1:18795', 'C:\\synthetic\\codex.exe', {
    client,
    inspectService: async () => 'verified-win-owner',
  });

  try {
    await control.connect();
    const res = await control.command(threadId, 'thread-follower-start-turn', {
      turnStart: { request: { input: [{ type: 'text', text: 'hello' }] } },
    });
    assert.equal(res.result.turn.id, 'turn-1');
    assert.equal(calls.filter((c) => c.method === 'turn/start').length, 1);
  } finally {
    control.close();
  }

  // Non-empty threads must NOT bypass thread/resume on no-rollout error.
  turns = [{ id: 'existing-turn', status: 'completed', items: [] }];
  const controlWithTurns = new DesktopSharedControl(
    'ws://127.0.0.1:18795',
    'C:\\synthetic\\codex.exe',
    {
      client,
      inspectService: async () => 'verified-win-owner',
    },
  );
  try {
    await controlWithTurns.connect();
    await assert.rejects(
      controlWithTurns.command(threadId, 'thread-follower-start-turn', {
        turnStart: { request: { input: [{ type: 'text', text: 'hello' }] } },
      }),
      /no rollout found/,
    );
  } finally {
    controlWithTurns.close();
  }

  // Other error codes on zero-turn threads must NOT bypass thread/resume.
  turns = [];
  resumeError = new CodexRejection('invalid params', -32602);
  const controlOtherError = new DesktopSharedControl(
    'ws://127.0.0.1:18795',
    'C:\\synthetic\\codex.exe',
    {
      client,
      inspectService: async () => 'verified-win-owner',
    },
  );
  try {
    await controlOtherError.connect();
    await assert.rejects(
      controlOtherError.command(threadId, 'thread-follower-start-turn', {
        turnStart: { request: { input: [{ type: 'text', text: 'hello' }] } },
      }),
      /invalid params/,
    );
  } finally {
    controlOtherError.close();
  }
});

test(
  'Windows shared desktop service authenticates upstream token, rejects non-ChatGPT proxy peers, and verifies identity',
  { skip: process.platform !== 'win32' },
  async () => {
    const { startWindowsSharedDesktopService } =
      await import('./windows-shared-desktop-service.mjs');
    const root = mkdtempSync(join(tmpdir(), 'agent-hub-win-shared-test-'));
    const stateDir = join(root, 'state');
    const codexHome = join(root, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    const proxyPort = 28794;
    const upstreamPort = 28795;

    const service = await startWindowsSharedDesktopService({
      stateDir,
      proxyPort,
      upstreamPort,
      codexHome,
      restartExecutor: false,
    });

    try {
      // 1. Live service identity verification passes
      const verified = await verifyWindowsDesktopSharedService(
        service.upstreamUrl,
        service.configFile,
      );
      assert.equal(verified.owner.executorPid, service.executorPid);
      assert.equal(verified.owner.proxyPid, process.pid);
      assert.match(verified.identityHash, /^[a-f0-9]{64}$/);
      assert.ok(verified.version.length > 0);

      // 2. Upstream rejects unauthenticated WS connection
      await assert.rejects(
        new Promise((resolveConn, rejectConn) => {
          const ws = new WebSocket(service.upstreamUrl + '/');
          ws.once('open', () => {
            ws.close();
            resolveConn();
          });
          ws.once('error', rejectConn);
          ws.once('unexpected-response', (_req, res) =>
            rejectConn(new Error(`HTTP ${res.statusCode}`)),
          );
        }),
        /HTTP 401|HTTP 403|Unexpected server response/,
      );

      // 3. Peer-auth proxy rejects node.exe (non-ChatGPT.exe) with 403
      await assert.rejects(
        new Promise((resolveConn, rejectConn) => {
          const ws = new WebSocket(service.proxyUrl + '/');
          ws.once('open', () => {
            ws.close();
            resolveConn();
          });
          ws.once('error', rejectConn);
          ws.once('unexpected-response', (_req, res) =>
            rejectConn(new Error(`HTTP ${res.statusCode}`)),
          );
        }),
        /HTTP 403|403/,
      );

      // 4. CodexRuntime connects cleanly using capability-token file
      const runtime = new CodexRuntime({
        mode: 'shared-runtime',
        sharedWebsocketUrl: service.upstreamUrl,
        sharedWebsocketTokenFile: service.tokenFile,
      });
      try {
        await runtime.connect();
        const started = await runtime.call('thread/start', {
          cwd: root,
          ephemeral: false,
        });
        const newThreadId = started.thread.id;
        assert.match(newThreadId, /^[a-f0-9-]{36}$/i);

        // 5. DesktopSharedControl verifies Windows service and observes loaded thread
        const control = new DesktopSharedControl(service.upstreamUrl, verified.executable, {
          sharedWebsocketTokenFile: service.tokenFile,
          windowsSharedServiceConfig: service.configFile,
        });
        try {
          await control.connect();
          const state = await control.follow(newThreadId, 1500, true);
          assert.equal(state?.id, newThreadId);
          assert.equal(control.hasOwner(newThreadId), true);
        } finally {
          control.close();
        }
      } finally {
        runtime.close();
      }
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    }
  },
);
