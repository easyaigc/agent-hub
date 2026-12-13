import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  accept,
  ANTIGRAVITY_HISTORY_CAPABILITY,
  localBinding,
  readConversationHistory,
} from '../apps/host-agent/dist/antigravity/bridge.js';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';
import { spawn } from 'node:child_process';

function writePrivateJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

function writeJsonl(file, items) {
  writeFileSync(file, items.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
}

async function waitFor(predicate, timeoutMs = 8_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

test('Antigravity history projection hydrates full text, pairs GENERIC tool outputs, includes pending ops, and paginates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-history-unit-'));
  const dataRoot = join(root, 'data');
  const bridgeDir = join(root, 'bridge');
  const bindingFile = join(root, 'binding.json');
  const hostId = 'host-agy-history';
  const convId = '11111111-1111-4111-8111-111111111111';
  const projectId = '290f2c50-2271-4a04-9c06-b73b2850d627';

  try {
    mkdirSync(join(dataRoot, 'brain', convId, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(bridgeDir, { recursive: true });
    writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
    writePrivateJson(join(bridgeDir, 'heartbeat.json'), {
      mode: 'machine-v2',
      startedAt: Date.now(),
      hasConversationService: true,
    });
    writePrivateJson(join(bridgeDir, 'conversations.json'), {
      updatedAt: Date.now(),
      conversations: [
        {
          id: convId,
          title: 'Shared Chat Conversation',
          projectId,
          runState: 'RUN_STATE_RUNNING',
          updateTime: '2026-12-12T00:00:00Z',
        },
      ],
      projects: [
        {
          id: projectId,
          name: 'codex-manage',
          path: '/tmp/workspace/codex-manage',
        },
      ],
    });

    const compactSteps = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: 'Truncated... [truncated]',
        truncated_fields: ['content'],
      },
      {
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        content: 'System notice\n\n[Agent Hub operation aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa]',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        thinking: 'Checking the repository layout',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm check' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'ERROR',
        content: 'Huge noisy raw stdout that should not appear as assistant chat',
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        content: 'Streaming final answer',
      },
    ];
    const fullSteps = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content:
          'Full user prompt from transcript_full\n\n[Agent Hub operation bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb]',
      },
    ];
    const logsDir = join(dataRoot, 'brain', convId, '.system_generated', 'logs');
    writeJsonl(join(logsDir, 'transcript.jsonl'), compactSteps);
    writeJsonl(join(logsDir, 'transcript_full.jsonl'), fullSteps);

    const binding = localBinding(bindingFile);
    const pendingOpId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    accept(binding, {
      operationId: pendingOpId,
      conversationId: convId,
      asUser: true,
      text: 'Pending follow-up message',
    });

    const full = readConversationHistory(binding, convId);
    assert.equal(full.turnInProgress, true);
    assert.equal(full.activeTurnId, pendingOpId);
    assert.equal(full.runState, 'RUN_STATE_RUNNING');
    assert.equal(full.nextCursor, undefined);

    assert.deepEqual(
      full.messages.map((m) => ({ id: m.id, role: m.role, kind: m.kind, status: m.status })),
      [
        {
          id: 'agy-user-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          role: 'user',
          kind: 'userMessage',
          status: 'completed',
        },
        {
          id: 'agy-sys-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          role: 'assistant',
          kind: 'systemMessage',
          status: 'completed',
        },
        { id: 'agy-think-2', role: 'tool', kind: 'reasoning', status: 'completed' },
        { id: 'agy-tool-2-0', role: 'tool', kind: 'commandExecution', status: 'failed' },
        { id: 'agy-msg-4', role: 'assistant', kind: 'agentMessage', status: 'inProgress' },
        { id: `agy-user-${pendingOpId}`, role: 'user', kind: 'userMessage', status: 'completed' },
      ],
    );
    assert.equal(full.messages[0].text, 'Full user prompt from transcript_full');
    assert.equal(full.messages[1].text, 'System notice');
    assert.equal(full.messages[3].text, '[run_command] pnpm check');
    assert.ok(!full.messages.some((m) => m.text.includes('Huge noisy raw stdout')));

    const page1 = readConversationHistory(binding, convId, undefined, 2);
    assert.equal(page1.messages.length, 2);
    assert.equal(page1.nextCursor, '4');
    const page2 = readConversationHistory(binding, convId, page1.nextCursor, 2);
    assert.equal(page2.messages.length, 2);
    assert.equal(page2.nextCursor, '2');
    assert.equal(page2.messages[0].id, 'agy-think-2');

    const notifications = { hasSubscribers: false, publish: async () => {} };
    const router = antigravityDesktop(
      bindingFile,
      { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' },
      notifications,
    );
    try {
      assert.ok(router.capabilities.includes(ANTIGRAVITY_HISTORY_CAPABILITY));
      const convResp = await router.respond(
        { method: 'GET', headers: {} },
        new URL(`http://127.0.0.1/v1/antigravity/conversations?hostId=${hostId}`),
        async () => Buffer.alloc(0),
      );
      assert.equal(convResp.projects?.[0]?.name, 'codex-manage');
      const histResp = await router.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://127.0.0.1/v1/antigravity/history?hostId=${hostId}&conversationId=${convId}&limit=10`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(histResp.messages.length, 6);
    } finally {
      router.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity /v1/antigravity/events wakes immediately when transcript updates and sidecar resolves project metadata', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-events-unit-'));
  const dataRoot = join(root, 'data');
  const bridgeDir = join(root, 'bridge');
  const binDir = join(dataRoot, 'bin');
  const bindingFile = join(root, 'binding.json');
  const hostId = 'host-agy-events';
  const convOlder = '22222222-2222-4222-8222-222222222222';
  const convNewer = '33333333-3333-4333-8333-333333333333';
  const projectId = '290f2c50-2271-4a04-9c06-b73b2850d627';

  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(dataRoot, 'brain', convNewer, '.system_generated', 'logs'), { recursive: true });
  mkdirSync(bridgeDir, { recursive: true });
  writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });

  // Stub agentapi handles get-conversation-metadata
  const stubAgentApi = join(binDir, 'agentapi');
  writeFileSync(
    stubAgentApi,
    `#!/usr/bin/env node
if (process.argv[2] === 'get-conversation-metadata') {
  console.log(JSON.stringify({
    response: {
      conversationMetadata: {
        metadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///tmp/demo/codex-manage' }] }
      }
    }
  }));
}
`,
    { mode: 0o755 },
  );
  chmodSync(stubAgentApi, 0o755);

  const lsServer = createHttpServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url?.endsWith('/ListConversations')) {
      res.end(
        JSON.stringify({
          conversations: [
            {
              id: convOlder,
              metadata: { projectId: 'outside-of-project', createTime: '2026-12-10T00:00:00Z' },
              annotations: { title: 'Older General Chat' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-10T01:00:00Z' },
            },
            {
              id: convNewer,
              metadata: { projectId, createTime: '2026-12-11T00:00:00Z' },
              annotations: { title: 'Newer Repo Chat' },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-12T00:00:00Z' },
            },
          ],
        }),
      );
      return;
    }
    res.end('{}');
  });

  let sidecarProc;
  let router;
  try {
    await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
    const lsPort = lsServer.address().port;
    const sidecarEntry = resolve('apps/host-agent/dist/antigravity/sidecar-entry.js');
    sidecarProc = spawn(process.execPath, [sidecarEntry, bindingFile], {
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'test-token',
      },
      stdio: 'pipe',
    });

    await waitFor(() => {
      try {
        const snap = JSON.parse(readFileSync(join(bridgeDir, 'conversations.json'), 'utf8'));
        return snap.conversations?.length === 2 && snap.projects?.length === 1;
      } catch {
        return false;
      }
    });

    const convSnap = JSON.parse(readFileSync(join(bridgeDir, 'conversations.json'), 'utf8'));
    assert.equal(convSnap.conversations[0].id, convNewer);
    assert.equal(convSnap.conversations[1].id, convOlder);
    assert.equal(convSnap.projects[0].id, projectId);
    assert.equal(convSnap.projects[0].name, 'codex-manage');

    const logsFile = join(
      dataRoot,
      'brain',
      convNewer,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    writeJsonl(logsFile, [{ step_index: 0, type: 'USER_INPUT', content: 'hi' }]);

    const notifications = { hasSubscribers: false, publish: async () => {} };
    router = antigravityDesktop(
      bindingFile,
      { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' },
      notifications,
    );

    const initial = await router.respond(
      { method: 'GET', headers: {} },
      new URL(
        `http://127.0.0.1/v1/antigravity/events?hostId=${hostId}&conversationId=${convNewer}`,
      ),
      async () => Buffer.alloc(0),
    );
    assert.ok(initial.cursor);
    assert.deepEqual(initial.events, []);

    const ac = new AbortController();
    const waitPromise = router.respond(
      { method: 'GET', headers: {} },
      new URL(
        `http://127.0.0.1/v1/antigravity/events?hostId=${hostId}&conversationId=${convNewer}&after=${encodeURIComponent(initial.cursor)}`,
      ),
      async () => Buffer.alloc(0),
      ac.signal,
    );
    setTimeout(() => {
      writeJsonl(logsFile, [
        { step_index: 0, type: 'USER_INPUT', content: 'hi' },
        { step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello back' },
      ]);
    }, 250);

    const updated = await waitPromise;
    assert.equal(updated.events.length, 1);
    assert.equal(updated.events[0].type, 'history.updated');
    assert.equal(updated.events[0].conversationId, convNewer);
    assert.notEqual(updated.cursor, initial.cursor);
  } finally {
    router?.close();
    sidecarProc?.kill('SIGTERM');
    lsServer.close();
    rmSync(root, { recursive: true, force: true });
  }
});
