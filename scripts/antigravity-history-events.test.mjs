import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  accept,
  ANTIGRAVITY_HISTORY_CAPABILITY,
  localBinding,
  readConversationHistory,
  readSubagentConversationHistory,
} from '../apps/host-agent/dist/antigravity/bridge.js';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { failureText, terminalFailure } from '../apps/host-agent/dist/antigravity/run-errors.js';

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
        created_at: '2026-12-25T05:00:00Z',
        content: 'Truncated... [truncated]',
        truncated_fields: ['content'],
      },
      {
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-25T05:01:00Z',
        content: 'System notice\n\n[Agent Hub operation aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa]',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-25T05:02:00Z',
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
        created_at: '2026-12-25T05:03:00Z',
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
    assert.equal(full.messages[0].createdAt, '2026-12-25T05:00:00.000Z');
    assert.equal(full.messages[1].text, 'System notice');
    assert.equal(full.messages[1].createdAt, '2026-12-25T05:01:00.000Z');
    assert.equal(full.messages[2].createdAt, '2026-12-25T05:02:00.000Z');
    assert.equal(full.messages[3].text, '[run_command] pnpm check');
    assert.equal(full.messages[4].createdAt, '2026-12-25T05:03:00.000Z');
    assert.ok(full.messages[5].createdAt);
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

  let tasks = [
    { conversationId: convNewer, task: { title: 'private task body' } },
    { conversationId: convNewer },
    { conversationId: '66666666-0000-4000-8000-111111111111' },
  ];
  const lastModifiedTime = '2026-12-11T23:12:17Z';
  const lsServer = createHttpServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/exa.language_server_pb.LanguageServerService/ListBackgroundTasks')
      return res.end(JSON.stringify(tasks.length ? { tasks } : {}));
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories')
      return res.end(
        JSON.stringify({
          trajectorySummaries: {
            [convNewer]: { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 4, lastModifiedTime },
            [convOlder]: { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0, lastModifiedTime },
          },
        }),
      );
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
        return (
          snap.conversations?.length === 2 &&
          snap.projects?.length === 1 &&
          snap.conversations[0]?.backgroundTaskCount === 2
        );
      } catch {
        return false;
      }
    });

    const convSnap = JSON.parse(readFileSync(join(bridgeDir, 'conversations.json'), 'utf8'));
    assert.equal(convSnap.conversations[0].id, convNewer);
    assert.equal(convSnap.conversations[1].id, convOlder);
    assert.equal(convSnap.projects[0].id, projectId);
    assert.equal(convSnap.projects[0].name, 'codex-manage');
    assert.equal(convSnap.conversations[0].lastActivityAt, lastModifiedTime);
    assert.equal(convSnap.conversations[1].lastActivityAt, undefined);
    assert.equal(convSnap.conversations[1].backgroundTaskCount, undefined);
    assert.doesNotMatch(JSON.stringify(convSnap), /private task body/);
    const history = readConversationHistory(localBinding(bindingFile), convNewer);
    assert.equal(history.backgroundTaskCount, 2);
    assert.equal(history.runState, 'RUN_STATE_IDLE');
    assert.equal(history.turnInProgress, false);
    assert.equal(history.activeTurnId, undefined);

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
    assert.equal(updated.events[0].backgroundTaskCount, 2);
    tasks = [];
    const done = await router.respond(
      { method: 'GET', headers: {} },
      new URL(
        `http://127.0.0.1/v1/antigravity/events?hostId=${hostId}&conversationId=${convNewer}&after=${encodeURIComponent(updated.cursor)}`,
      ),
      async () => Buffer.alloc(0),
    );
    assert.equal(done.events.length, 1, 'task-only changes wake the long poll');
    assert.equal(done.events[0].backgroundTaskCount, undefined);
    assert.equal(done.events[0].lastActivityAt, lastModifiedTime);
    assert.equal(done.events[0].turnInProgress, false);
  } finally {
    router?.close();
    sidecarProc?.kill('SIGTERM');
    lsServer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity history folds internal runtime SYSTEM_MESSAGE notifications, unwraps envelopes, and preserves genuine Agent Hub system messages', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-folding-unit-'));
  const dataRoot = join(root, 'data');
  const bridgeDir = join(root, 'bridge');
  const bindingFile = join(root, 'binding.json');
  const convId = '44444444-4444-4444-8444-444444444444';
  const subagentId = '55555555-5555-4555-8555-555555555555';
  const agHubOpId = '66666666-6666-4666-8666-666666666666';

  try {
    const logsDir = join(dataRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(bridgeDir, { recursive: true });
    writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
    writePrivateJson(join(bridgeDir, 'conversations.json'), {
      updatedAt: Date.now(),
      conversations: [
        {
          id: convId,
          title: 'Folding Audit',
          runState: 'RUN_STATE_RUNNING',
          updateTime: '2026-12-18T08:40:43Z',
        },
      ],
    });

    const hugeBgLog = '=== RUN TestSomething\n--- PASS: TestSomething (0.01s)\n'.repeat(200);
    const compactSteps = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content:
          'Comments on artifact URI: file:///tmp/plan.md\n\nThe user has approved this document.\n\n\n<USER_REQUEST>\n\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-18T16:40:00+08:00.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel changed\n</USER_SETTINGS_CHANGE>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        thinking: 'Line 1 of thinking\nLine 2 detailed reasoning',
        tool_calls: [
          { name: 'read_file', args: { Path: '/tmp/a.go' } },
          { name: 'search_web', args: { query: 'go test flags' } },
          { name: 'edit_file', args: { Path: '/tmp/a.go' } },
        ],
      },
      {
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:37:38Z sender=44444444-4444-4444-8444-444444444444/task-479 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 120s: go test ./...\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        truncated_fields: ['content'],
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:40:43Z sender=44444444-4444-4444-8444-444444444444/task-479 priority=MESSAGE_PRIORITY_HIGH content=Task "44444444-4444-4444-8444-444444444444/task-479" finished with result:\nCommand exited with code 1.\nCommand output:\nFAIL pkg/foo',
      },
      {
        step_index: 4,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:41:00Z sender=${subagentId} priority=MESSAGE_PRIORITY_HIGH content=COMPLETED / subagent summary\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 5,
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:41:01Z sender=system priority=MESSAGE_PRIORITY_LOW content=[BROWSER_HOST_FACTS subagent=55555555-5555-4555-8555-555555555555] visited_origins: http://127.0.0.1\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 6,
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[board] the latest message is #12 (you have read up to #11).\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 7,
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[quota] model gemini-4-neon-high is low on quota (15% remaining)\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 8,
        type: 'GENERIC',
        status: 'DONE',
        content: 'read output',
      },
      {
        step_index: 9,
        type: 'PLANNER_RESPONSE',
        content:
          '正在回收临时目录。\nuser\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:41:10Z sender=44444444-4444-4444-8444-444444444444/task-480 priority=MESSAGE_PRIORITY_HIGH content=Task "44444444-4444-4444-8444-444444444444/task-480" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 10,
        type: 'GENERIC',
        status: 'ERROR',
        content:
          'Created At: 2026-12-18T08:41:11Z\nCompleted At: 2026-12-18T08:41:12Z\nEncountered error in step execution: file does not exist',
      },
      {
        step_index: 11,
        type: 'SYSTEM_MESSAGE',
        truncated_fields: ['content'],
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:41:20Z sender=system priority=MESSAGE_PRIORITY_HIGH content=来自：MacBook 128G／Codex 截断预览...',
      },
      {
        step_index: 12,
        type: 'SYSTEM_MESSAGE',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:41:30Z sender=44444444-4444-4444-8444-444444444444/task-499 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 30s: pnpm check\n</SYSTEM_MESSAGE>',
      },
    ];
    const fullSteps = [
      {
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:40:43Z sender=44444444-4444-4444-8444-444444444444/task-479 priority=MESSAGE_PRIORITY_HIGH content=Task "44444444-4444-4444-8444-444444444444/task-479" finished with result:\nCommand exited with code 1.\n${hugeBgLog}\nSHOULD_NOT_BE_HYDRATED_MARKER\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 11,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T08:41:20Z sender=system priority=MESSAGE_PRIORITY_HIGH content=来自：MacBook 128G／Codex 完整跨机回传内容\n\n[Agent Hub operation ${agHubOpId}]\n</SYSTEM_MESSAGE>`,
      },
    ];
    writeJsonl(join(logsDir, 'transcript.jsonl'), compactSteps);
    writeJsonl(join(logsDir, 'transcript_full.jsonl'), fullSteps);

    const binding = localBinding(bindingFile);
    const history = readConversationHistory(binding, convId);

    // 1. User approval prefix preserved, raw XML metadata completely stripped
    const userMsg = history.messages.find((m) => m.id === 'agy-user-0');
    assert.ok(userMsg);
    assert.ok(userMsg.text.includes('The user has approved this document.'));
    assert.ok(!userMsg.text.includes('<USER_REQUEST>'));
    assert.ok(!userMsg.text.includes('<ADDITIONAL_METADATA>'));
    assert.ok(!userMsg.text.includes('<USER_SETTINGS_CHANGE>'));

    // 2. Tool kinds & thinking detail
    const thinkMsg = history.messages.find((m) => m.id === 'agy-think-1');
    assert.equal(thinkMsg?.text, 'Line 1 of thinking');
    assert.ok(thinkMsg?.detail?.includes('Line 2 detailed reasoning'));
    assert.equal(history.messages.find((m) => m.id === 'agy-tool-1-0')?.kind, 'tool'); // read_file is NOT fileChange
    assert.equal(history.messages.find((m) => m.id === 'agy-tool-1-1')?.kind, 'webSearch');
    assert.equal(history.messages.find((m) => m.id === 'agy-tool-1-2')?.kind, 'fileChange');
    // Internal runtime SYSTEM_MESSAGE between tool_calls and GENERIC must NOT break pending tool pairing
    assert.equal(history.messages.find((m) => m.id === 'agy-tool-1-0')?.detail, 'read output');

    // 3. All internal runtime SYSTEM_MESSAGEs projected as collapsible role:'tool'
    const bgRunningHist = history.messages.find((m) => m.id === 'agy-rt-2');
    assert.equal(bgRunningHist?.role, 'tool');
    assert.equal(bgRunningHist?.kind, 'commandExecution');
    assert.equal(bgRunningHist?.status, 'completed'); // historical still-running must NOT stay inProgress
    assert.ok(bgRunningHist?.text.includes('后台命令运行中 (120s)'));

    const bgFinished = history.messages.find((m) => m.id === 'agy-rt-3');
    assert.equal(bgFinished?.role, 'tool');
    assert.equal(bgFinished?.kind, 'commandExecution');
    assert.equal(bgFinished?.status, 'failed');
    assert.ok(bgFinished?.text.includes('退出码 1'));
    assert.ok(bgFinished?.text.includes('task-479'));
    // Must skip hydrating giant runtime log from transcript_full.jsonl
    assert.ok(!bgFinished?.detail?.includes('SHOULD_NOT_BE_HYDRATED_MARKER'));

    const subagentNotice = history.messages.find((m) => m.id === 'agy-rt-4');
    assert.equal(subagentNotice?.role, 'tool');
    assert.equal(subagentNotice?.kind, 'tool');
    assert.ok(subagentNotice?.text.startsWith('[子 Agent 通知]'));

    const browserFacts = history.messages.find((m) => m.id === 'agy-rt-5');
    assert.equal(browserFacts?.role, 'tool');
    assert.equal(browserFacts?.kind, 'tool');
    assert.ok(browserFacts?.text.includes('浏览器状态'));

    const boardNotice = history.messages.find((m) => m.id === 'agy-rt-6');
    assert.equal(boardNotice?.role, 'tool');
    assert.ok(boardNotice?.text.startsWith('[协作通知]'));

    const quotaNotice = history.messages.find((m) => m.id === 'agy-rt-7');
    assert.equal(quotaNotice?.role, 'assistant');
    assert.equal(quotaNotice?.kind, 'systemMessage');
    assert.match(quotaNotice.text, /gemini-4-neon-high.*15%/);

    // 4. Embedded <SYSTEM_MESSAGE> spliced inside PLANNER_RESPONSE split cleanly
    const assistantMsg = history.messages.find((m) => m.id === 'agy-msg-9');
    assert.equal(assistantMsg?.role, 'assistant');
    assert.equal(assistantMsg?.text, '正在回收临时目录。');
    const embeddedRt = history.messages.find((m) => m.id === 'agy-rt-9-emb-0');
    assert.equal(embeddedRt?.role, 'tool');
    assert.equal(embeddedRt?.kind, 'commandExecution');
    assert.equal(embeddedRt?.status, 'completed');
    assert.ok(embeddedRt?.text.includes('task-480'));

    // 5. Unmatched GENERIC error folded as role:'tool', kind:'tool', status:'failed' (not uncollapsed 'error')
    const unmatchedErr = history.messages.find((m) => m.id === 'agy-err-10');
    assert.equal(unmatchedErr?.role, 'tool');
    assert.equal(unmatchedErr?.kind, 'tool');
    assert.equal(unmatchedErr?.status, 'failed');
    assert.ok(unmatchedErr?.text.includes('file does not exist'));

    // 6. Genuine truncated Agent Hub asUser:false SYSTEM_MESSAGE IS hydrated, unwrapped, and op-tag stripped
    const genuineSys = history.messages.find((m) => m.id === `agy-sys-${agHubOpId}`);
    assert.equal(genuineSys?.role, 'assistant');
    assert.equal(genuineSys?.kind, 'systemMessage');
    assert.equal(genuineSys?.text, '来自：MacBook 128G／Codex 完整跨机回传内容');
    assert.ok(!genuineSys?.text.includes('<SYSTEM_MESSAGE>'));
    assert.ok(!genuineSys?.text.includes('[Agent Hub operation'));

    // 7. Live tail background command still running stays inProgress, and activeTurnId stays bound to step 11 (not step 12)
    const liveTail = history.messages.find((m) => m.id === 'agy-rt-12');
    assert.equal(liveTail?.role, 'tool');
    assert.equal(liveTail?.kind, 'commandExecution');
    assert.equal(liveTail?.status, 'inProgress');
    assert.equal(history.activeTurnId, `agy-turn-${convId.slice(0, 8)}-11`);

    // 8. Zero uncollapsed <SYSTEM_MESSAGE> noise remains in assistant/user bubbles
    const uncollapsedLeaks = history.messages.filter(
      (m) => m.role !== 'tool' && m.text.includes('<SYSTEM_MESSAGE>'),
    );
    assert.equal(uncollapsedLeaks.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity aligns invoke_subagent, swarm workers, async run_command, update_steps, and CHECKPOINT to native App interactions', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-native-align-'));
  const dataRoot = join(root, 'data');
  const bridgeDir = join(root, 'bridge');
  const bindingFile = join(root, 'binding.json');
  const convId = '77777777-7777-4777-8777-777777777777';
  const browserChildId = '88888888-8888-4888-8888-888888888888';
  const swarmChildId = '99999999-9999-4999-8999-999999999999';

  try {
    const parentLogs = join(dataRoot, 'brain', convId, '.system_generated', 'logs');
    const browserChildLogs = join(dataRoot, 'brain', browserChildId, '.system_generated', 'logs');
    const swarmChildLogs = join(dataRoot, 'brain', swarmChildId, '.system_generated', 'logs');
    mkdirSync(parentLogs, { recursive: true });
    mkdirSync(browserChildLogs, { recursive: true });
    mkdirSync(swarmChildLogs, { recursive: true });
    mkdirSync(bridgeDir, { recursive: true });
    writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
    writePrivateJson(join(bridgeDir, 'conversations.json'), {
      updatedAt: Date.now(),
      conversations: [
        {
          id: convId,
          title: 'Native Alignment Test',
          runState: 'RUN_STATE_RUNNING',
          updateTime: '2026-12-19T02:00:00Z',
        },
      ],
    });

    writeJsonl(join(browserChildLogs, 'transcript.jsonl'), [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T02:00:01Z sender=${convId} priority=MESSAGE_PRIORITY_HIGH content=Verify home page\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Verified with 0 console errors' },
    ]);
    writeJsonl(join(swarmChildLogs, 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', content: 'Review architecture' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'Architecture review done' },
    ]);

    writeJsonl(join(parentLogs, 'transcript.jsonl'), [
      {
        step_index: 0,
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nRun full audit\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: 'Inspect UI', status: 'in_progress' },
                { title: 'Run tests', status: 'pending' },
              ]),
            },
          },
          {
            name: 'invoke_subagent',
            args: {
              Role: '"Gateway Web UI Verifier"',
              TypeName: '"browser"',
              Prompt: '"Check http://127.0.0.1:5189/"',
            },
          },
          {
            name: 'swarm',
            args: {
              action: '"add"',
              name: '"carbon-reviewer"',
              brief: '"Review the architecture carefully"',
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: '"go test ./..."',
            },
          },
        ],
      },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'OK' },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        content: `Created the following subagent:\n{"conversationId":"${browserChildId}"}`,
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'DONE',
        content: `{"status":"added","name":"carbon-reviewer","conversation_id":"${swarmChildId}"}`,
      },
      {
        step_index: 5,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${convId}/task-5`,
      },
      {
        step_index: 6,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T02:00:10Z sender=system priority=MESSAGE_PRIORITY_LOW content=[BROWSER_HOST_FACTS subagent=${browserChildId}] visited_origins: http://127.0.0.1:5189\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 7,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T02:00:11Z sender=${browserChildId} priority=MESSAGE_PRIORITY_HIGH content=COMPLETED / Verified 0 errors\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 8,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T02:00:15Z sender=${convId}/task-5 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 30s: go test ./...\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 9,
        type: 'SYSTEM_MESSAGE',
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T02:00:25Z sender=${convId}/task-5 priority=MESSAGE_PRIORITY_HIGH content=Task "${convId}/task-5" finished with result:\nCommand exited with code 1.\nFAIL pkg/wallet\n</SYSTEM_MESSAGE>`,
      },
      { step_index: 10, type: 'CHECKPOINT', content: '# Resuming from a compaction' },
      {
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'swarm', args: { action: '"kill"', name: '"carbon-reviewer"' } }],
      },
      {
        step_index: 12,
        type: 'GENERIC',
        status: 'DONE',
        content: '{"status":"killed","name":"carbon-reviewer"}',
      },
    ]);

    const binding = localBinding(bindingFile);
    const history = readConversationHistory(binding, convId);

    // 1. JSON-encoded update_steps properly populates native plan
    assert.deepEqual(history.plan, [
      { step: 'Inspect UI', status: 'inProgress' },
      { step: 'Run tests', status: 'pending' },
    ]);

    // 2. invoke_subagent unquoted, merged BROWSER_HOST_FACTS + reply into the SAME subAgent card (no duplicate rows!)
    const browserSub = history.messages.find((m) => m.id === 'agy-subagent-1-1');
    assert.equal(browserSub?.kind, 'subAgent');
    assert.equal(browserSub?.text, 'Gateway Web UI Verifier');
    assert.equal(browserSub?.status, 'completed');
    assert.ok(browserSub?.detail?.includes('BROWSER_HOST_FACTS'));
    assert.ok(browserSub?.detail?.includes('Verified 0 errors'));
    assert.ok(!history.messages.some((m) => m.id === 'agy-rt-6' || m.id === 'agy-rt-7'));

    // 3. swarm add projected as native subAgent, linked to child transcript, and killed -> interrupted
    const swarmSub = history.messages.find((m) => m.id === 'agy-subagent-1-2');
    assert.equal(swarmSub?.kind, 'subAgent');
    assert.equal(swarmSub?.text, 'carbon-reviewer');
    assert.equal(swarmSub?.status, 'interrupted');

    const browserDrill = readSubagentConversationHistory(binding, convId, 'agy-subagent-1-1');
    assert.equal(browserDrill.childId, browserChildId);
    assert.equal(browserDrill.messages.length, 2);
    assert.equal(browserDrill.messages[0].role, 'user');
    assert.equal(browserDrill.messages[0].kind, 'userMessage');
    assert.equal(browserDrill.messages[0].text, 'Verify home page');
    const swarmDrill = readSubagentConversationHistory(binding, convId, 'agy-subagent-1-2');
    assert.equal(swarmDrill.childId, swarmChildId);
    assert.equal(swarmDrill.children[0].status, 'interrupted');
    assert.equal(swarmDrill.messages.length, 2);

    // 4. Async run_command merged heartbeat + exit-1 completion directly into original commandExecution item
    const bgCmd = history.messages.find((m) => m.id === 'agy-tool-1-3');
    assert.equal(bgCmd?.kind, 'commandExecution');
    assert.equal(bgCmd?.text, '[run_command] go test ./...');
    assert.equal(bgCmd?.status, 'failed');
    assert.ok(bgCmd?.detail?.includes('FAIL pkg/wallet'));
    assert.ok(!history.messages.some((m) => m.id === 'agy-rt-8' || m.id === 'agy-rt-9'));

    // 5. CHECKPOINT mapped to native contextCompaction
    const compact = history.messages.find((m) => m.id === 'agy-compact-10');
    assert.equal(compact?.role, 'tool');
    assert.equal(compact?.kind, 'contextCompaction');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('slow or failed desktop list waits a full minute after completion and preserves a concurrent change', async (t) => {
  const { DirectoryRefresh } =
    await import('../apps/host-agent/dist/antigravity/conversation-sync.js');
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let reads = 0;
  let finish;
  const refresh = new DirectoryRefresh(async () => {
    reads += 1;
    if (reads === 1)
      await new Promise((resolve) => {
        finish = resolve;
      });
    if (reads === 2) throw new Error('desktop unavailable');
  });
  const first = refresh.tick();
  t.mock.timers.tick(70_000);
  await refresh.tick();
  assert.equal(reads, 1);
  finish();
  await first;
  for (let i = 1; i < 24; i++) {
    t.mock.timers.tick(2_500);
    await refresh.tick();
  }
  assert.equal(reads, 1);
  t.mock.timers.tick(2_500);
  await assert.rejects(refresh.tick(), /desktop unavailable/);
  t.mock.timers.tick(2_500);
  await refresh.tick();
  assert.equal(reads, 2);
  const changed = refresh.tick(true);
  await refresh.tick(true);
  await refresh.tick(true);
  await changed;
  await refresh.tick();
  await refresh.tick();
  assert.equal(reads, 4);
});

test('queue and reconciliation coalesce busy reads, but never dispatch on shared, stale or wrong-thread idle', async (t) => {
  const { ConversationProbes } =
    await import('../apps/host-agent/dist/antigravity/conversation-sync.js');
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let reads = 0;
  let state = 'RUN_STATE_RUNNING';
  const checks = new ConversationProbes(async (id) => {
    reads++;
    return { id: id === 'other' ? 'wrong' : id, state: { runState: state } };
  });
  await checks.get('same');
  for (let i = 0; i < 7; i++) {
    t.mock.timers.tick(350);
    await checks.get('same');
  }
  assert.equal(reads, 1);
  state = 'RUN_STATE_IDLE';
  t.mock.timers.tick(50);
  const idle = checks.get('same');
  assert.equal(await checks.get('same'), undefined);
  assert.equal((await idle).state.runState, 'RUN_STATE_IDLE');
  state = 'RUN_STATE_RUNNING';
  assert.equal((await checks.get('same')).state.runState, 'RUN_STATE_RUNNING');
  state = 'RUN_STATE_IDLE';
  assert.equal(await checks.get('other'), undefined);
  assert.equal(reads, 4);
});

test('a failed later page keeps the last complete sidebar while a changed transcript receives targeted status', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sync-pages-'));
  const dataRoot = join(root, 'data');
  const bridgeDir = join(root, 'bridge');
  const bindingFile = join(root, 'binding.json');
  const id = 'aaaaaaaa-1111-4111-8111-111111111111';
  const logs = join(dataRoot, 'brain', id, '.system_generated', 'logs');
  const file = join(bridgeDir, 'conversations.json');
  let lists = 0,
    gets = 0;
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.url.endsWith('/ListConversations')) {
      lists++;
      if (body.pageToken) {
        res.writeHead(503);
        res.end('{}');
        return;
      }
      res.end(JSON.stringify({ conversations: [], nextPageToken: 'page-two' }));
      return;
    }
    if (req.url.endsWith('/GetConversation')) {
      gets++;
      res.end(
        JSON.stringify({ id: body.conversationId, state: { runState: 'RUN_STATE_RUNNING' } }),
      );
      return;
    }
    res.end('{}');
  });
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exit;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(logs, { recursive: true });
  mkdirSync(bridgeDir, { mode: 0o700 });
  writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
  writePrivateJson(file, {
    updatedAt: 1,
    conversations: [{ id, title: 'Previous title', pinned: true, runState: 'RUN_STATE_IDLE' }],
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  child = spawn(
    process.execPath,
    [resolve('apps/host-agent/dist/antigravity/sidecar-entry.js'), bindingFile],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_DISABLE_AUTO_HOOK: '1',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:' + server.address().port,
        ANTIGRAVITY_CSRF_TOKEN: 'fixture',
      },
      stdio: 'ignore',
    },
  );
  await waitFor(() => lists === 2);
  await new Promise((resolve) => setTimeout(resolve, 2900));
  assert.equal(JSON.parse(readFileSync(file)).conversations[0].title, 'Previous title');
  assert.equal(gets, 0);
  writeJsonl(join(logs, 'transcript.jsonl'), [{ type: 'USER_INPUT', content: 'test' }]);
  await waitFor(
    () => JSON.parse(readFileSync(file)).conversations[0]?.runState === 'RUN_STATE_RUNNING',
  );
  const current = JSON.parse(readFileSync(file)).conversations[0];
  assert.equal(current.pinned, true);
  assert.equal(current.title, 'Previous title');
  assert.equal(lists, 2);
  assert.equal(gets, 1);
});

function quotaTrajectory(conversationId, operationId) {
  const trajectoryId = randomUUID();
  const metadata = (stepIndex) => ({
    createdAt: '2026-01-01T10:00:00Z',
    sourceTrajectoryStepInfo: { cascadeId: conversationId, trajectoryId, stepIndex },
  });
  return {
    steps: [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        metadata: metadata(4),
        userInput: { userResponse: 'hello\n\n[Agent Hub operation ' + operationId + ']' },
      },
      {
        type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata: metadata(5),
        errorMessage: {
          effect: 'ERROR_EFFECT_TERMINAL',
          shouldShowUser: true,
          error: {
            userErrorMessage: 'Individual quota reached. Resets in 21m7s.',
            fullError: 'Headers: private-debug-data',
            errorCode: 429,
            rpcErrorDetails: [
              JSON.stringify({
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'QUOTA_EXHAUSTED',
                metadata: { model: 'gemini-test', quotaResetTimeStamp: '2026-01-01T10:21:09Z' },
              }),
            ],
          },
        },
      },
    ],
  };
}

test('a bare failed Stop becomes a single turn failure and original receipt update, without replaying or replacing the completion', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-failed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'bridge'),
    dataRoot = join(root, 'data'),
    file = join(root, 'binding.json');
  const conversationId = randomUUID(),
    operationId = randomUUID();
  writePrivateJson(file, { mode: 'machine-v2', directory, dataRoot });
  const binding = localBinding(file);
  const published = [];
  const router = antigravityDesktop(
    file,
    { agentId: 'codex', hostId: 'h', workspaceId: 'w', runtimeId: 'r' },
    { hasSubscribers: true, observe: (events) => published.push(...events) },
  );
  t.after(() => router.close());
  const get = (suffix) =>
    router.respond(
      { method: 'GET', headers: {} },
      new URL('http://localhost/v1/antigravity' + suffix),
      async () => Buffer.alloc(0),
    );
  const history = () => get('/history?hostId=h&conversationId=' + conversationId);
  const query = async () => (await get('?hostId=h&operationId=' + operationId)).operations[0];
  const events = '/events?hostId=h&conversationId=' + conversationId;
  const dir = join(directory, 'operations', operationId);
  mkdirSync(join(dir, 'claim'), { recursive: true });
  writePrivateJson(join(dir, 'command.json'), {
    operationId,
    conversationId,
    text: 'hello',
    asUser: true,
    acceptedAt: new Date().toISOString(),
  });
  const logs = join(dataRoot, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const transcriptPath = join(logs, 'transcript.jsonl');
  const native = quotaTrajectory(conversationId, operationId);
  const input = {
    step_index: 4,
    type: 'USER_INPUT',
    content: native.steps[0].userInput.userResponse,
  };
  writeJsonl(transcriptPath, [input]);
  execFileSync(process.execPath, ['apps/host-agent/dist/antigravity/hook-entry.js', file], {
    input: JSON.stringify({
      hookEventName: 'Stop',
      conversationId,
      transcriptPath,
      fullyIdle: true,
      terminationReason: 'ERROR',
    }),
  });
  const original = readFileSync(join(dir, 'completion.json'), 'utf8');
  assert.equal((await query()).state, 'failed');
  const before = (await history()).messages.at(-1);
  assert.equal(before.kind, 'turnFailure');
  assert.match(before.text, /任务失败/);
  const initial = await get(events);
  const reads = [];
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url.endsWith('/GetCascadeTrajectorySteps')) {
      reads.push(JSON.parse(Buffer.concat(chunks)));
      // A new, very long turn was appended after the failed one.
      res.write(JSON.stringify(native).slice(0, -2));
      res.end(
        ',{"type":"CORTEX_STEP_TYPE_USER_INPUT","later":"' + 'x'.repeat(3 * 1024 * 1024) + '"}]}',
      );
      return;
    }
    res.end(req.url.endsWith('/ListConversations') ? '{"conversations":[]}' : '{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(
    process.execPath,
    ['apps/host-agent/dist/antigravity/sidecar-entry.js', file],
    {
      env: {
        ...process.env,
        ANTIGRAVITY_DISABLE_AUTO_HOOK: '1',
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:' + server.address().port,
        ANTIGRAVITY_CSRF_TOKEN: 'fixture',
      },
      stdio: 'ignore',
    },
  );
  try {
    await waitFor(() =>
      readConversationHistory(binding, conversationId).messages.at(-1)?.text.includes('额度已用尽'),
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exit;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  const update = await get(events + '&after=' + encodeURIComponent(initial.cursor));
  assert.equal(update.events[0].type, 'history.updated');
  const after = (await history()).messages;
  assert.equal(after.length, 2);
  assert.equal(after[1].id, before.id);
  assert.match(after[1].text, /gemini-test.*额度已用尽.*:09.*重置/);
  assert.doesNotMatch(JSON.stringify(after), /private-debug-data|Headers|5 小时/);
  assert.equal((await query()).completion.error, after[1].text);
  assert.equal(readFileSync(join(dir, 'completion.json'), 'utf8'), original);
  writeJsonl(transcriptPath, [
    input,
    { type: 'USER_INPUT', step_index: 6, content: 'new' },
    {
      type: 'ERROR_MESSAGE',
      step_index: 7,
      status: 'DONE',
      error: 'stream reading error: unexpected EOF private-debug-data',
      error_code: 2,
    },
    { type: 'PLANNER_RESPONSE', step_index: 8, content: 'recovered' },
  ]);
  const recovered = await history();
  assert.deepEqual(
    recovered.messages.map((m) => m.kind),
    ['userMessage', 'turnFailure', 'userMessage', 'error', 'agentMessage'],
  );
  assert.match(recovered.messages[3].text, /连接异常/);
  assert.doesNotMatch(JSON.stringify(recovered), /private-debug-data/);
  assert.deepEqual(readdirSync(join(directory, 'failure-lookups')), []);
  assert.deepEqual(reads, [{ cascadeId: conversationId, stepOffset: 4 }]);
  writeJsonl(transcriptPath, [
    input,
    { step_index: 6, type: 'USER_INPUT', content: 'stop this turn' },
    {
      step_index: 7,
      type: 'SYSTEM_MESSAGE',
      content: '[Agent Hub] The user explicitly stopped the previous turn.',
    },
    { step_index: 8, type: 'ERROR_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', content: '' },
  ]);
  const stopped = await history();
  assert.deepEqual(
    stopped.messages.map((m) => m.kind),
    ['userMessage', 'turnFailure', 'userMessage', 'systemMessage'],
  );
  assert.match(stopped.messages.at(-1).text, /停止/);
  await waitFor(() => published.length === 1);
  assert.equal(published[0].kind, 'failed');
  assert.equal(published[0].taskSummary, after[1].text);
});

async function* nativeSteps(value) {
  yield Buffer.from(JSON.stringify(value));
}

test('an old turn failure survives a multi-megabyte trajectory and stops before the next input', async () => {
  const anchor = { conversationId: randomUUID(), operationId: randomUUID(), stepIndex: 4 };
  const native = quotaTrajectory(anchor.conversationId, anchor.operationId);
  native.steps[0].userInput.userResponse =
    '测试 } ] { " \\ ' + native.steps[0].userInput.userResponse;
  const head = Buffer.from(JSON.stringify(native).slice(0, -2));
  let readTail = false;
  async function* body() {
    for (const byte of head) yield Uint8Array.of(byte);
    readTail = true;
    yield Buffer.from(',{"later":"' + 'x'.repeat(3 * 1024 * 1024) + '"}]}');
  }
  assert.match(await terminalFailure(body(), anchor), /额度已用尽/);
  assert.equal(readTail, false);
  assert.equal(await terminalFailure(nativeSteps({ other: native }), anchor), undefined);
  const middle = {
    ...native.steps[1],
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    content: 'x'.repeat(1100000),
  };
  native.steps.splice(1, 0, middle, middle);
  assert.match(await terminalFailure(nativeSteps(native), anchor), /额度已用尽/);
});

test('terminal diagnostics reject a different conversation, operation, trajectory, new input, hidden or recoverable error', async () => {
  const anchor = { conversationId: randomUUID(), operationId: randomUUID(), stepIndex: 4 };
  const native = () => quotaTrajectory(anchor.conversationId, anchor.operationId);
  for (const change of [
    (v) => {
      v.steps[1].metadata.sourceTrajectoryStepInfo.cascadeId = randomUUID();
    },
    (v) => {
      v.steps[0].userInput.userResponse = 'unrelated';
    },
    (v) => {
      v.steps[1].metadata.sourceTrajectoryStepInfo.trajectoryId = randomUUID();
    },
    (v) =>
      v.steps.splice(1, 0, {
        ...v.steps[0],
        metadata: v.steps[1].metadata,
        userInput: { userResponse: 'new' },
      }),
    (v) => {
      v.steps[1].errorMessage.shouldShowUser = false;
    },
    (v) => {
      v.steps[1].errorMessage.effect = 'ERROR_EFFECT_RETRY';
    },
  ]) {
    const v = native();
    change(v);
    assert.equal(await terminalFailure(nativeSteps(v), anchor), undefined);
  }
});

test('quota windows, throttling, capacity, login, permissions, input and network errors remain distinct', () => {
  const quota = failureText('5-hour quota exceeded. Resets in 21m7s.', 429, '2026-01-01T10:00:00Z');
  assert.match(quota, /5 小时额度已用尽.*:07.*重置/);
  assert.match(failureText('已达到五小时上限'), /5 小时额度已用尽/);
  assert.match(
    failureText(
      '5-hour usage limit reached. Resets in 21 minutes 7 seconds.',
      429,
      '2026-01-01T10:00:00Z',
    ),
    /5 小时额度已用尽.*:07.*重置/,
  );
  const delayOnly = failureText(
    'Individual quota reached. Resets in 5 hours.',
    429,
    '2026-01-01T10:00:00Z',
  );
  assert.match(delayOnly, /额度已用尽.*重置/);
  assert.doesNotMatch(delayOnly, /5 小时额度/);
  for (const [message, code, expected] of [
    ['Too many requests', 429, /请求受限/],
    ['capacity exhausted', 429, /繁忙/],
    ['', 401, /登录/],
    ['', 403, /权限/],
    ['', 413, /过大/],
    ['context length exceeded', 400, /上下文/],
    ['TLS handshake timeout', 2, /超时/],
    ['unexpected EOF', 2, /网络/],
    ['', 503, /服务暂时异常/],
    ['unclassified', 2, /电脑端查看/],
  ]) {
    const text = failureText(message + ' private-debug-data', code);
    assert.match(text, expected);
    assert.doesNotMatch(text, /额度已用尽|private-debug-data/);
  }
});
