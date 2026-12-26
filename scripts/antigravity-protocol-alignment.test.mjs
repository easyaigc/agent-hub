import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RuntimeSession } from '../packages/codex-adapter/dist/runtime-session.js';
import { startRuntimeServer } from '../apps/host-agent/dist/runtime-server.js';
import {
  assertDeviceRouteScope,
  filterScopedCapabilities,
} from '../apps/host-agent/dist/operation-scope.js';
import {
  mergeProjectCatalogs,
  readProjectConfigCatalog,
} from '../apps/host-agent/dist/antigravity/project-catalog.js';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';
import { AntigravityTranscription } from '../apps/host-agent/dist/antigravity/transcription.js';
import {
  accept,
  localBinding,
  putObject,
  readConversationHistory,
  receipt,
  commands,
} from '../apps/host-agent/dist/antigravity/bridge.js';

function writePrivateJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

test('Batch 0: route scope enforces exact per-agent and target-bound isolation', () => {
  // Pure Antigravity grant
  assert.equal(assertDeviceRouteScope('GET', '/v1/antigravity', ['antigravity']), 'antigravity');
  assert.equal(
    assertDeviceRouteScope('GET', '/v1/workspace', ['antigravity']),
    'workspace-bootstrap',
  );
  assert.equal(assertDeviceRouteScope('GET', '/healthz', ['antigravity']), 'health-bootstrap');
  assert.equal(
    assertDeviceRouteScope('POST', '/v1/uploads', ['antigravity'], 'antigravity'),
    'target-shared',
  );
  assert.equal(
    assertDeviceRouteScope('GET', '/v1/voice/readiness', ['antigravity'], 'antigravity'),
    'target-shared',
  );
  assert.equal(
    assertDeviceRouteScope('GET', '/v1/file-transfers', ['antigravity'], 'antigravity'),
    'target-shared',
  );

  // Pure Antigravity MUST NOT access untargeted legacy routes or Codex routes
  assert.throws(() => assertDeviceRouteScope('POST', '/v1/replies', ['antigravity']), /Codex/);
  assert.throws(
    () => assertDeviceRouteScope('GET', '/v1/voice/readiness', ['antigravity']),
    /运行目标/,
  );
  assert.throws(
    () => assertDeviceRouteScope('GET', '/v1/file-transfers', ['antigravity']),
    /运行目标/,
  );
  assert.throws(
    () => assertDeviceRouteScope('POST', '/v1/uploads', ['antigravity'], 'codex'),
    /Codex/,
  );

  // Pure Codex grant MUST NOT access Antigravity routes or targets
  assert.throws(() => assertDeviceRouteScope('GET', '/v1/antigravity', ['codex']), /Antigravity/);
  assert.throws(
    () => assertDeviceRouteScope('POST', '/v1/uploads', ['codex'], 'antigravity'),
    /Antigravity/,
  );

  // Capability scoping keeps Host shared capabilities and hides Codex-only ones for pure Antigravity
  const scoped = filterScopedCapabilities(
    [
      'health',
      'reply',
      'threads:manage',
      'voice:transcribe',
      'voice:target-bound:v1',
      'files:upload',
      'files:resumable-upload-v1',
      'antigravity:desktop:v2',
      'antigravity:projects:v1',
    ],
    ['antigravity'],
  );
  assert.deepEqual(scoped, [
    'health',
    'voice:target-bound:v1',
    'files:upload',
    'files:resumable-upload-v1',
    'antigravity:desktop:v2',
    'antigravity:projects:v1',
  ]);
});

test('Batch 1A: project catalog reads config projects with multi-roots, filters sidecar/symlinks, and preserves empty projects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-proj-catalog-'));
  try {
    const projConfigDir = join(dir, 'projects');
    mkdirSync(projConfigDir, { recursive: true, mode: 0o700 });

    const repoDir = join(dir, 'codex-manage');
    const spacedDir = join(dir, 'projects manage 中文');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(spacedDir, { recursive: true });

    const p1 = randomUUID();
    const p2 = randomUUID();
    const pSidecar = randomUUID();
    const pMismatched = randomUUID();

    // gitFolder project (empty, zero conversations)
    writeFileSync(
      join(projConfigDir, `${p1}.json`),
      JSON.stringify({
        id: p1,
        name: 'codex-manage',
        isWorkspaceOnly: false,
        permissionGrants: { secret: 'must-not-export' },
        settings: { private: true },
        projectResources: {
          resources: [{ gitFolder: { folderUri: pathToFileURL(repoDir).href } }],
        },
      }),
    );

    // Multi-root project with spaces & Chinese + remote URI ignored
    writeFileSync(
      join(projConfigDir, `${p2}.json`),
      JSON.stringify({
        id: p2,
        name: '多根项目',
        projectResources: {
          resources: [
            { folderUri: pathToFileURL(spacedDir).href },
            { folderUri: 'ssh://remote-host/opt/app' },
            { folderUri: pathToFileURL(repoDir).href },
          ],
        },
      }),
    );

    // Internal sidecar project -> MUST be filtered out
    writeFileSync(
      join(projConfigDir, `${pSidecar}.json`),
      JSON.stringify({
        id: pSidecar,
        name: 'Internal Sidecar',
        sidecar: { enabled: true },
        projectResources: { resources: [] },
      }),
    );

    // Mismatched ID -> MUST be ignored
    writeFileSync(
      join(projConfigDir, `${pMismatched}.json`),
      JSON.stringify({
        id: randomUUID(),
        name: 'Spoofed ID',
        projectResources: { resources: [] },
      }),
    );

    // Symlink -> MUST be ignored
    const outsideFile = join(dir, 'outside.json');
    const pSymlink = randomUUID();
    writeFileSync(outsideFile, JSON.stringify({ id: pSymlink, name: 'Symlinked' }));
    symlinkSync(outsideFile, join(projConfigDir, `${pSymlink}.json`));

    const catalog = readProjectConfigCatalog(projConfigDir);
    assert.equal(catalog.completeness, 'full');
    assert.equal(catalog.projects.length, 2);

    const found1 = catalog.projects.find((p) => p.id === p1);
    const found2 = catalog.projects.find((p) => p.id === p2);
    assert.ok(found1);
    assert.equal(found1.name, 'codex-manage');
    assert.deepEqual(found1.roots, [repoDir]);
    assert.equal('permissionGrants' in found1, false);
    assert.equal('settings' in found1, false);

    assert.ok(found2);
    assert.equal(found2.name, '多根项目');
    assert.deepEqual(found2.roots, [spacedDir, repoDir]);

    // Merge with conversation-only fallback project
    const pConvOnly = randomUUID();
    const merged = mergeProjectCatalogs(catalog.projects, [
      { id: pConvOnly, name: 'FromConv', path: '/tmp/from-conv', roots: ['/tmp/from-conv'] },
    ]);
    assert.equal(merged.length, 3);
    assert.ok(merged.some((p) => p.id === pConvOnly && p.name === 'FromConv'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 0 + 1B + 1C: strict v3 write fingerprint, controlled attachment staging/publishing/history projection, and native voice boundary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-proto-align-'));
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity');
    const projConfigDir = join(dir, 'projects-config');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    mkdirSync(projConfigDir, { recursive: true, mode: 0o700 });

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, {
      mode: 'machine-v2',
      directory: bridgeDir,
      dataRoot,
      projectConfigRoot: projConfigDir,
    });

    // Seed live heartbeat + conversations snapshot + empty project config
    putObject(join(bridgeDir, 'heartbeat.json'), {
      mode: 'machine-v2',
      startedAt: Date.now(),
      hasConversationService: true,
    });
    const convA = randomUUID();
    const convB = randomUUID();
    const emptyProjId = randomUUID();
    writeFileSync(
      join(projConfigDir, `${emptyProjId}.json`),
      JSON.stringify({
        id: emptyProjId,
        name: 'Empty Real Project',
        projectResources: { resources: [{ folderUri: pathToFileURL(dir).href }] },
      }),
    );
    putObject(join(bridgeDir, 'conversations.json'), {
      updatedAt: Date.now(),
      conversations: [
        {
          id: convA,
          title: 'Pinned Conv',
          projectId: emptyProjId,
          runState: 'RUN_STATE_IDLE',
          pinned: true,
          updateTime: '2026-12-12T10:00:00Z',
        },
        {
          id: convB,
          title: 'Second Conv',
          runState: 'RUN_STATE_IDLE',
          updateTime: '2026-12-12T09:00:00Z',
        },
      ],
    });

    const hostId = randomUUID();
    const parentTarget = {
      agentId: 'codex',
      hostId,
      workspaceId: hostId,
      runtimeId: 'desktop-runtime',
    };
    const fakeNotifications = {
      hasSubscribers: false,
      observe() {},
    };
    const agy = antigravityDesktop(bindingFile, parentTarget, fakeNotifications);
    try {
      // Legacy Sidecars can list chats and send messages but do not drain the new queues.
      assert.equal(agy.ready(), true);
      assert.ok(!agy.capabilities.includes('threads:create'));
      assert.ok(!agy.capabilities.includes('threads:manage'));
      const clientOperationId = randomUUID();
      await assert.rejects(
        agy.respond(
          { method: 'POST', headers: {} },
          new URL('http://localhost/v1/antigravity/threads'),
          async () =>
            Buffer.from(JSON.stringify({ hostId, projectId: emptyProjId, clientOperationId })),
        ),
        /Host Manager/,
      );
      assert.ok(!existsSync(join(bridgeDir, 'thread-creations', clientOperationId)));
      const hb = {
        mode: 'machine-v2',
        startedAt: Date.now(),
        hasConversationService: true,
        handlers: ['thread-creations'],
      };
      putObject(join(bridgeDir, 'heartbeat.json'), hb);
      assert.ok(agy.capabilities.includes('threads:create'));
      assert.ok(!agy.capabilities.includes('threads:manage'));
      putObject(join(bridgeDir, 'heartbeat.json'), { ...hb, hasConversationService: false });
      assert.ok(!agy.capabilities.includes('threads:create'));
      putObject(join(bridgeDir, 'heartbeat.json'), {
        ...hb,
        handlers: ['thread-creations', 'chat-actions'],
      });
      assert.ok(agy.capabilities.includes('threads:manage'));

      // 1) GET /v1/antigravity/conversations pagination + projects + sidebar
      const page1 = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(`http://localhost/v1/antigravity/conversations?hostId=${hostId}&limit=1`),
        async () => Buffer.alloc(0),
      );
      assert.equal(page1.conversations.length, 1);
      assert.equal(page1.nextCursor, '1');
      assert.equal(page1.projectCompleteness, 'full');
      assert.ok(
        page1.projects.some((p) => p.id === emptyProjId && p.name === 'Empty Real Project'),
      );
      assert.deepEqual(page1.sidebar.pinned, [{ kind: 'thread', id: convA }]);

      // 2) Upload attachment for convA
      const fileBytes = Buffer.from('hello-antigravity-attachment-2026');
      const fileSha = createHash('sha256').update(fileBytes).digest('hex');
      const uploaded = await agy.respond(
        {
          method: 'POST',
          headers: {
            'content-type': 'text/plain',
            'x-content-sha256': fileSha,
          },
        },
        new URL(
          `http://localhost/v1/antigravity/attachments?hostId=${hostId}&threadId=${convA}&name=notes.txt`,
        ),
        async () => fileBytes,
      );
      assert.equal(uploaded.threadId, convA);
      assert.equal(uploaded.sha256, fileSha);
      assert.equal(uploaded.name, 'notes.txt');

      // Cross-conversation attachment misuse MUST fail
      const opBad = randomUUID();
      await assert.rejects(
        () =>
          agy.respond(
            { method: 'POST', headers: {} },
            new URL(`http://localhost/v1/antigravity?hostId=${hostId}`),
            async () =>
              Buffer.from(
                JSON.stringify({
                  version: 3,
                  hostId,
                  target: agy.target,
                  action: 'send',
                  conversationId: convB,
                  operationId: opBad,
                  asUser: true,
                  attachmentIds: [uploaded.id],
                  text: 'try hijack',
                }),
              ),
          ),
        /不属于当前 Antigravity 会话/,
      );

      // 3) Strict v3 send with attachment -> publishes into conversation scratch + persists immutable command
      const opGood = randomUUID();
      const rec = await agy.respond(
        { method: 'POST', headers: {} },
        new URL(`http://localhost/v1/antigravity?hostId=${hostId}`),
        async () =>
          Buffer.from(
            JSON.stringify({
              version: 3,
              hostId,
              target: agy.target,
              action: 'send',
              conversationId: convA,
              operationId: opGood,
              asUser: true,
              model: 'pro',
              attachmentIds: [uploaded.id],
              text: 'Please read notes',
            }),
          ),
      );
      assert.equal(rec.state, 'accepted');

      // Same operationId with changed model -> 409 fingerprint mismatch!
      await assert.rejects(
        () =>
          agy.respond(
            { method: 'POST', headers: {} },
            new URL(`http://localhost/v1/antigravity?hostId=${hostId}`),
            async () =>
              Buffer.from(
                JSON.stringify({
                  version: 3,
                  hostId,
                  target: agy.target,
                  action: 'send',
                  conversationId: convA,
                  operationId: opGood,
                  asUser: true,
                  model: 'flash',
                  attachmentIds: [uploaded.id],
                  text: 'Please read notes',
                }),
              ),
          ),
        /Operation ID already belongs to a different message/,
      );

      // Verify published copy exists under brain/<convA>/scratch/mobile-attachments/<id>/
      const publishedPath = join(
        dataRoot,
        'brain',
        convA,
        'scratch',
        'mobile-attachments',
        uploaded.id,
        `${uploaded.id}.txt`,
      );
      assert.equal(existsSync(publishedPath), true);
      assert.equal(readFileSync(publishedPath, 'utf8'), 'hello-antigravity-attachment-2026');

      // Verify readConversationHistory strips ONLY verified attachment block and projects attachments[]
      const binding = localBinding(bindingFile);
      const savedCmd = commands(binding).find((c) => c.operationId === opGood);
      assert.equal(savedCmd?.attachmentBlock, `[附件] notes.txt: ${realpathSync(publishedPath)}`);
      const logsDir = join(dataRoot, 'brain', convA, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            content: `Please read notes\n\n${savedCmd.attachmentBlock}\n\n[Agent Hub operation ${opGood}]`,
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            source: 'MODEL',
            status: 'DONE',
            model: 'gemini-4-neon',
            content: 'I read notes.txt.',
          }),
          JSON.stringify({
            step_index: 2,
            type: 'USER_INPUT',
            content: `${savedCmd.attachmentBlock}\n\n[Agent Hub operation ${opGood}]`,
          }),
          JSON.stringify({
            step_index: 3,
            type: 'USER_INPUT',
            content: `Legacy text\n\n[Agent Hub attachments ${opGood}]\nThe user attached the following local files:\n- {"name":"notes.txt"}\n[/Agent Hub attachments]\n\n[Agent Hub operation ${opGood}]`,
          }),
        ].join('\n') + '\n',
      );

      const history = readConversationHistory(binding, convA);
      assert.equal(history.messages.length, 4);
      assert.equal(history.messages[0].text, 'Please read notes');
      assert.deepEqual(history.messages[0].files, ['notes.txt']);
      assert.equal(history.messages[0].attachments?.[0]?.id, uploaded.id);
      assert.equal(history.messages[1].model, 'gemini-4-neon');
      assert.equal(history.messages[2].text, '');
      assert.deepEqual(history.messages[2].files, ['notes.txt']);
      assert.equal(history.messages[3].text, 'Legacy text');
      assert.deepEqual(history.messages[3].files, ['notes.txt']);

      // 4) Verified download check
      const downloaded = agy.attachments.readVerifiedAttachmentBytes(convA, uploaded.id);
      assert.equal(downloaded.bytes.toString('utf8'), 'hello-antigravity-attachment-2026');

      // 5) Native voice transcription boundary
      const transcriber = new AntigravityTranscription();
      const readiness = await transcriber.readiness();
      assert.equal(readiness.available, false);
      assert.equal(readiness.principal, null);
      await assert.rejects(() => transcriber.transcribe(), /尚未开放/);
    } finally {
      agy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 0 sidecar safety: failed CreateConversation does NOT fall back to CLI new-conversation and reconciler does not misattribute across turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sidecar-safety-'));
  let mockLs;
  let sidecar;
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity');
    const binDir = join(dataRoot, 'bin');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true, mode: 0o700 });

    const cliInvocationsFile = join(dir, 'cli-invocations.log');
    const fakeAgentApi = join(binDir, 'agentapi');
    writeFileSync(
      fakeAgentApi,
      `#!/bin/sh\necho "$@" >> "${cliInvocationsFile}"\necho "00000000-0000-0000-0000-000000000000"\n`,
      { mode: 0o755 },
    );
    chmodSync(fakeAgentApi, 0o755);

    const convCross = randomUUID();
    const opCross = randomUUID();
    const opCreate = randomUUID();

    // Transcript where opCross has NO reply, followed by a LATER user input and its reply!
    const logsDir = join(dataRoot, 'brain', convCross, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: `First turn\n\n[Agent Hub operation ${opCross}]`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          content: 'Second independent desktop turn',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          content: 'Reply to second turn ONLY',
        }),
      ].join('\n') + '\n',
    );

    mockLs = createServer((req, res) => {
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        // Simulate upstream failure/unknown -> MUST NOT trigger CLI new-conversation fallback
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'simulated upstream outage' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            conversations: [
              {
                id: convCross,
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-12T10:00:00Z' },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: convCross, state: { runState: 'RUN_STATE_IDLE' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const port = mockLs.address().port;

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, {
      mode: 'machine-v2',
      directory: bridgeDir,
      dataRoot,
    });
    const binding = localBinding(bindingFile);

    // Seed an already-claimed opCross waiting for reconciliation
    const crossDir = join(bridgeDir, 'operations', opCross);
    mkdirSync(join(crossDir, 'claim'), { recursive: true, mode: 0o700 });
    putObject(join(crossDir, 'command.json'), {
      operationId: opCross,
      action: 'send',
      conversationId: convCross,
      text: 'First turn',
      acceptedAt: new Date().toISOString(),
    });

    // Seed a create command whose CreateConversation HTTP call will return 503
    const createDir = join(bridgeDir, 'operations', opCreate);
    mkdirSync(createDir, { recursive: true, mode: 0o700 });
    putObject(join(createDir, 'command.json'), {
      operationId: opCreate,
      action: 'create',
      projectId: randomUUID(),
      text: 'Create once only',
      acceptedAt: new Date().toISOString(),
    });

    sidecar = spawn(
      process.execPath,
      [resolve('apps/host-agent/dist/antigravity/sidecar-entry.js'), bindingFile],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
        },
        stdio: 'ignore',
      },
    );

    // Wait for dispatch & reconcile ticks
    await new Promise((r) => setTimeout(r, 1800));

    // 1) Verify CreateConversation 503 became uncertain and NEVER called CLI agentapi new-conversation!
    const createCmd = commands(binding).find((c) => c.operationId === opCreate);
    assert.ok(createCmd);
    const createRec = receipt(binding, createCmd);
    assert.equal(createRec.state, 'uncertain');
    assert.equal(
      existsSync(cliInvocationsFile),
      false,
      'CLI new-conversation must NOT be invoked after CreateConversation failed',
    );

    // 2) Verify opCross settled cleanly without attributing the second turn's PLANNER_RESPONSE!
    assert.equal(existsSync(join(crossDir, 'completion.json')), true);
    const crossCompletion = JSON.parse(readFileSync(join(crossDir, 'completion.json'), 'utf8'));
    assert.equal(crossCompletion.outcome, 'interrupted');
    assert.equal(
      crossCompletion.reply,
      '',
      'Must NOT attribute a later turn reply to an earlier operation',
    );
  } finally {
    sidecar?.kill('SIGKILL');
    mockLs?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Regression: mid-turn internal runtime <SYSTEM_MESSAGE> does NOT truncate Antigravity reply attribution or cause HTTP 409 deadlock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-midturn-sys-'));
  let mockLs;
  let sidecar;
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity');
    const convId = randomUUID();
    const opId = randomUUID();
    const logsDir = join(dataRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });

    // Simulate a real turn where a background task notification injects an internal
    // runtime SYSTEM_MESSAGE before the final PLANNER_RESPONSE text.
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: `Windows callback\n\n[Agent Hub operation ${opId}]`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          content: '',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          status: 'DONE',
          content:
            'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Task canceled.',
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          content: 'Final reply after mid-turn system notice',
        }),
      ].join('\n') + '\n',
    );

    mockLs = createServer((req, res) => {
      if (req.url === '/product.v1.ConversationService/ListConversations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            conversations: [
              {
                id: convId,
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-13T00:50:00Z' },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: convId, state: { runState: 'RUN_STATE_IDLE' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const port = mockLs.address().port;

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
    localBinding(bindingFile);

    const opDir = join(bridgeDir, 'operations', opId);
    mkdirSync(join(opDir, 'claim'), { recursive: true, mode: 0o700 });
    putObject(join(opDir, 'command.json'), {
      operationId: opId,
      action: 'send',
      conversationId: convId,
      text: 'Windows callback',
      acceptedAt: new Date().toISOString(),
    });

    sidecar = spawn(
      process.execPath,
      [resolve('apps/host-agent/dist/antigravity/sidecar-entry.js'), bindingFile],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
        },
        stdio: 'ignore',
      },
    );

    await new Promise((r) => setTimeout(r, 1500));
    const completion = JSON.parse(readFileSync(join(opDir, 'completion.json'), 'utf8'));
    assert.equal(completion.outcome, 'completed');
    assert.equal(completion.reply, 'Final reply after mid-turn system notice');
  } finally {
    sidecar?.kill('SIGKILL');
    mockLs?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 2A + 2B: empty thread creation, chat actions (pin/rename/archive + delete blocked), models, independent read-state, and scoped notifications', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-batch2-'));
  let mockLs;
  let sidecar;
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });

    const createdId = randomUUID();
    const projId = randomUUID();
    const updateCalls = [];
    const createPayloads = [];

    mockLs = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (req.url === '/product.v1.ConversationService/CreateConversation') {
          createPayloads.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversation: {
                id: createdId,
                metadata: { projectId: body.projectId ?? 'outside-of-project' },
                annotations: { title: 'New Empty Chat' },
                state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-12T15:00:00Z' },
              },
            }),
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/UpdateConversation') {
          updateCalls.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: body.conversationId,
              annotations: body.annotations,
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-12T15:01:00Z' },
            }),
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations: [
                {
                  id: createdId,
                  metadata: { projectId: projId },
                  annotations: { title: 'Renamed Chat', pinned: true },
                  state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-12T15:01:00Z' },
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const port = mockLs.address().port;

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, {
      mode: 'machine-v2',
      directory: bridgeDir,
      dataRoot,
    });

    sidecar = spawn(
      process.execPath,
      [resolve('apps/host-agent/dist/antigravity/sidecar-entry.js'), bindingFile],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
        },
        stdio: 'ignore',
      },
    );
    await new Promise((r) => setTimeout(r, 600));

    const hostId = randomUUID();
    const parentTarget = {
      agentId: 'codex',
      hostId,
      workspaceId: hostId,
      runtimeId: 'desktop-runtime',
    };
    const observedEvents = [];
    const fakeNotifications = {
      hasSubscribers: true,
      observe(events, threadId) {
        observedEvents.push({ events, threadId });
      },
    };
    const agy = antigravityDesktop(bindingFile, parentTarget, fakeNotifications);
    try {
      // 1) Models endpoint
      const modelsRes = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(`http://localhost/v1/antigravity/models?hostId=${hostId}`),
        async () => Buffer.alloc(0),
      );
      assert.equal(modelsRes.models.length, 3);
      assert.equal(modelsRes.models[0].id, 'flash');
      assert.deepEqual(modelsRes.models[0].supportedEfforts, []);

      // 2) Create empty thread in project
      const createOp = 'create-op-' + randomUUID().slice(0, 8);
      const created = await agy.respond(
        { method: 'POST', headers: {} },
        new URL(`http://localhost/v1/antigravity/threads?hostId=${hostId}`),
        async () =>
          Buffer.from(
            JSON.stringify({
              hostId,
              target: agy.target,
              projectId: projId,
              clientOperationId: createOp,
            }),
          ),
      );
      assert.equal(created.phase, 'confirmed');
      assert.equal(created.conversation.id, createdId);
      assert.equal(created.conversation.projectId, projId);
      assert.equal(createPayloads.length, 1);
      assert.equal('prompt' in createPayloads[0], false);

      // Same operationId with different projectId -> 409!
      await assert.rejects(
        () =>
          agy.respond(
            { method: 'POST', headers: {} },
            new URL(`http://localhost/v1/antigravity/threads?hostId=${hostId}`),
            async () =>
              Buffer.from(
                JSON.stringify({
                  hostId,
                  target: agy.target,
                  projectId: null,
                  clientOperationId: createOp,
                }),
              ),
          ),
        /同一新建操作 ID/,
      );

      // 3) Chat actions: rename & pin (partial annotations only), delete blocked (403)
      const renameOp = 'rename-op-' + randomUUID().slice(0, 8);
      const renameRec = await agy.respond(
        { method: 'POST', headers: {} },
        new URL(`http://localhost/v1/antigravity/actions?hostId=${hostId}`),
        async () =>
          Buffer.from(
            JSON.stringify({
              hostId,
              target: agy.target,
              threadId: createdId,
              clientOperationId: renameOp,
              action: 'rename',
              title: 'Renamed Chat',
            }),
          ),
      );
      assert.equal(renameRec.phase, 'confirmed');
      assert.deepEqual(updateCalls[0], {
        conversationId: createdId,
        annotations: { title: 'Renamed Chat' },
      });

      const deleteOp = 'delete-op-' + randomUUID().slice(0, 8);
      await assert.rejects(
        () =>
          agy.respond(
            { method: 'POST', headers: {} },
            new URL(`http://localhost/v1/antigravity/actions?hostId=${hostId}`),
            async () =>
              Buffer.from(
                JSON.stringify({
                  hostId,
                  target: agy.target,
                  threadId: createdId,
                  clientOperationId: deleteOp,
                  action: 'delete',
                }),
              ),
          ),
        /永久删除/,
      );

      // 4) Independent read-state across two readers
      const logsDir = join(dataRoot, 'brain', createdId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(
        join(logsDir, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          content: 'Assistant reply v1',
        }) + '\n',
      );
      const readerA = 'a'.repeat(64);
      const readerB = 'b'.repeat(64);
      const histA = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/history?hostId=${hostId}&conversationId=${createdId}&readerId=${readerA}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(histA.readState.latest.revision, 1);
      assert.equal(histA.readState.read, undefined);

      const ack = await agy.respond(
        { method: 'POST', headers: {} },
        new URL(`http://localhost/v1/antigravity/read?hostId=${hostId}`),
        async () =>
          Buffer.from(
            JSON.stringify({
              hostId,
              target: agy.target,
              threadId: createdId,
              readerId: readerA,
              position: histA.readState.latest,
            }),
          ),
      );
      assert.equal(ack.hostId, hostId);
      assert.equal(ack.read.revision, 1);

      // Reader B remains unread while Reader A is read
      const convsB = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/conversations?hostId=${hostId}&readerId=${readerB}`,
        ),
        async () => Buffer.alloc(0),
      );
      const cB = convsB.conversations.find((c) => c.id === createdId);
      assert.equal(cB?.readState?.latest?.revision, 1);
      assert.equal(cB?.readState?.read, undefined);

      // Future revision MUST be rejected (409)
      await assert.rejects(
        () =>
          agy.respond(
            { method: 'POST', headers: {} },
            new URL(`http://localhost/v1/antigravity/read?hostId=${hostId}`),
            async () =>
              Buffer.from(
                JSON.stringify({
                  hostId,
                  target: agy.target,
                  threadId: createdId,
                  readerId: readerA,
                  position: { ...histA.readState.latest, revision: 99 },
                }),
              ),
          ),
        /does not match observed/,
      );
    } finally {
      agy.close();
    }
  } finally {
    sidecar?.kill('SIGKILL');
    mockLs?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 3A: >2MiB transcript pagination, search-history, update_steps plan, subagent drilldown, and allowlisted message/document links', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-batch3a-'));
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity');
    const projectRoot = join(dir, 'my-project');
    const outsideDir = join(dir, 'outside-reports');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    mkdirSync(join(projectRoot, '.git'), { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    const convId = randomUUID();
    const childConvId = randomUUID();
    const unrelatedConvId = randomUUID();
    const projId = randomUUID();

    // Seed project files and artifact files
    const artifactFile = join(dataRoot, 'brain', convId, 'report.md');
    const linkedDocFile = join(dataRoot, 'brain', convId, 'details.txt');
    const projFile = join(projectRoot, 'README.md');
    const envFile = join(projectRoot, '.env');
    const gitConfigFile = join(projectRoot, '.git', 'config');
    const outsideReportFile = join(outsideDir, 'outside-report.md');
    const outsideDetailFile = join(outsideDir, 'outside-detail.txt');
    const outsideUnmentionedFile = join(outsideDir, 'unmentioned-secret.txt');
    const outsideSymlinkFile = join(outsideDir, 'symlink-note.txt');
    const otherBrainFile = join(dataRoot, 'brain', unrelatedConvId, 'private.md');
    mkdirSync(join(dataRoot, 'brain', convId, '.system_generated', 'logs'), {
      recursive: true,
      mode: 0o700,
    });
    mkdirSync(join(dataRoot, 'brain', childConvId, '.system_generated', 'logs'), {
      recursive: true,
      mode: 0o700,
    });
    mkdirSync(join(dataRoot, 'brain', unrelatedConvId, '.system_generated', 'logs'), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(linkedDocFile, 'Linked details payload 1234567890');
    writeFileSync(artifactFile, 'See [details](./details.txt) for more info.');
    writeFileSync(projFile, '# Project README');
    writeFileSync(envFile, 'SECRET_KEY=do-not-expose');
    writeFileSync(gitConfigFile, '[core]');
    writeFileSync(outsideDetailFile, 'outside-detail-payload');
    writeFileSync(outsideReportFile, 'Outside report: [detail](./outside-detail.txt)\n');
    writeFileSync(outsideUnmentionedFile, 'outside-secret');
    symlinkSync(outsideUnmentionedFile, outsideSymlinkFile);
    writeFileSync(otherBrainFile, '# Other Conversation Private');

    // Create a >2.2 MiB transcript to prove we read beyond the old 2 MiB tail wall
    const lines = [];
    lines.push(
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: 'VERY_EARLY_NEEDLE_BEFORE_2MB',
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        content: `User pasted file://${outsideUnmentionedFile}`,
      }),
    );
    const padChunk = 'x'.repeat(24 * 1024);
    for (let i = 2; i <= 101; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          content: `filler-turn-${i} ${padChunk}`,
        }),
      );
    }
    const baseStep = 102;
    lines.push(
      JSON.stringify({
        step_index: baseStep,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: 'Inspect files', status: 'done' },
                { title: 'Run tests', status: 'in_progress' },
                { title: 'Ship build', status: 'pending' },
              ],
            },
          },
          {
            name: 'run_command',
            args: { CommandLine: 'pnpm test' },
          },
          {
            name: 'invoke_subagent',
            args: { Role: 'Protocol Auditor', TypeName: 'research', Prompt: 'Audit schema' },
          },
        ],
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: baseStep + 1,
        type: 'GENERIC',
        status: 'DONE',
        content: 'OK',
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: baseStep + 2,
        type: 'GENERIC',
        status: 'DONE',
        content:
          'All tests passed. inline blob: data:image/png;base64,' + 'A'.repeat(200) + ' done.',
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: baseStep + 3,
        type: 'GENERIC',
        status: 'DONE',
        content: `Subagent launched conversationId=${childConvId}`,
      }),
    );
    lines.push(
      JSON.stringify({
        step_index: baseStep + 4,
        type: 'PLANNER_RESPONSE',
        content: `Report ready: file://${artifactFile} and file://${projFile} and file://${outsideReportFile} (blocked refs: file://${envFile} file://${gitConfigFile} file://${outsideSymlinkFile} file://${otherBrainFile} file://${join(dataRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')})`,
      }),
    );
    const transcriptPath = join(
      dataRoot,
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    writeFileSync(transcriptPath, lines.join('\n') + '\n');
    assert.ok(
      statSync(transcriptPath).size > 2.2 * 1024 * 1024,
      'fixture transcript should exceed 2.2 MiB',
    );

    // Child subagent transcript
    writeFileSync(
      join(dataRoot, 'brain', childConvId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Audit schema' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Schema verified OK' }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(dataRoot, 'brain', unrelatedConvId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: 'Private other thread' }) +
        '\n',
    );

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
    localBinding(bindingFile);
    putObject(join(bridgeDir, 'heartbeat.json'), {
      mode: 'machine-v2',
      startedAt: Date.now(),
      hasConversationService: true,
    });
    putObject(join(bridgeDir, 'conversations.json'), {
      updatedAt: Date.now(),
      projectCompleteness: 'full',
      projects: [{ id: projId, name: 'my-project', path: projectRoot, roots: [projectRoot] }],
      conversations: [
        { id: convId, title: 'Big Thread', projectId: projId, runState: 'RUN_STATE_IDLE' },
      ],
    });

    const hostId = randomUUID();
    const parentTarget = {
      agentId: 'codex',
      hostId,
      workspaceId: 'ws',
      runtimeId: 'rt',
    };
    const agy = antigravityDesktop(bindingFile, parentTarget, {
      hasSubscribers: false,
      observe() {},
    });
    try {
      assert.ok(agy.capabilities.includes('subagents:history'));

      // 1) Page through search-history all the way back to step 0 (>2.2 MiB back!)
      const allMessages = [];
      let cursor = undefined;
      let latestPlan = undefined;
      for (let guard = 0; guard < 20; guard += 1) {
        const qs = new URLSearchParams({
          hostId,
          conversationId: convId,
          target: JSON.stringify(agy.target),
          ...(cursor ? { cursor } : {}),
        });
        const page = await agy.respond(
          { method: 'GET', headers: {} },
          new URL(`http://localhost/v1/antigravity/search-history?${qs}`),
          async () => Buffer.alloc(0),
        );
        if (!latestPlan && page.plan) latestPlan = page.plan;
        allMessages.unshift(...page.messages);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      assert.ok(
        allMessages.some((m) => m.text === 'VERY_EARLY_NEEDLE_BEFORE_2MB'),
        'Must reach early message beyond 2 MiB via search-history pagination',
      );
      assert.deepEqual(latestPlan, [
        { step: 'Inspect files', status: 'completed' },
        { step: 'Run tests', status: 'inProgress' },
        { step: 'Ship build', status: 'pending' },
      ]);

      // 2) Verify GENERIC tool detail scrubbed data URI
      const cmdMsg = allMessages.find((m) => m.kind === 'commandExecution');
      assert.ok(
        cmdMsg?.detail?.includes('[data-uri omitted]'),
        'Data URI must be scrubbed from tool detail',
      );

      // 3) Verify subagent drilldown works for linked child and rejects arbitrary unrelated UUID
      const subMsg = allMessages.find((m) => m.kind === 'subAgent');
      assert.ok(subMsg);
      assert.equal(subMsg.text, 'Protocol Auditor');
      const subPage = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/subagents/history?hostId=${hostId}&threadId=${convId}&messageId=${encodeURIComponent(subMsg.id)}&target=${encodeURIComponent(JSON.stringify(agy.target))}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(subPage.childId, childConvId);
      assert.equal(subPage.messages.length, 2);
      assert.equal(subPage.messages[1].text, 'Schema verified OK');

      await assert.rejects(
        () =>
          agy.respond(
            { method: 'GET', headers: {} },
            new URL(
              `http://localhost/v1/antigravity/subagents/history?hostId=${hostId}&threadId=${convId}&messageId=${encodeURIComponent(subMsg.id)}&childId=${unrelatedConvId}`,
            ),
            async () => Buffer.alloc(0),
          ),
        /不属于当前消息/,
      );

      // 4) Verify allowlisted message link & document link resolution + security denials
      const finalMsg = allMessages.find(
        (m) => m.kind === 'agentMessage' && m.text.includes('Report ready:'),
      );
      assert.ok(finalMsg);
      const resolvedArt = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=${encodeURIComponent(finalMsg.id)}&reference=${encodeURIComponent('file://' + artifactFile)}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedArt.attachment.name, 'report.md');
      assert.equal(resolvedArt.readTarget.agentId, 'antigravity');

      const resolvedProj = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=${encodeURIComponent(finalMsg.id)}&reference=${encodeURIComponent('file://' + projFile)}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedProj.attachment.name, 'README.md');

      // Document link relative to report.md -> ./details.txt
      const resolvedDocLink = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-document-link?hostId=${hostId}&threadId=${convId}&sourceAttachmentId=${resolvedArt.attachment.id}&sourceSha256=${resolvedArt.attachment.sha256}&reference=${encodeURIComponent('./details.txt')}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedDocLink.attachment.name, 'details.txt');

      // Explicit assistant-message link to an ordinary file outside projectRoots & brain -> ALLOWED & pinned
      const resolvedOutsideReport = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=${encodeURIComponent(finalMsg.id)}&reference=${encodeURIComponent('file://' + outsideReportFile)}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedOutsideReport.attachment.name, 'outside-report.md');

      // Relative link inside the authorized outside markdown report -> ALLOWED within same dir
      const resolvedOutsideDetail = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-document-link?hostId=${hostId}&threadId=${convId}&sourceAttachmentId=${resolvedOutsideReport.attachment.id}&sourceSha256=${resolvedOutsideReport.attachment.sha256}&reference=${encodeURIComponent('./outside-detail.txt')}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedOutsideDetail.attachment.name, 'outside-detail.txt');

      // User message cannot authorize outside files
      const userMsg = allMessages.find((m) => m.role === 'user' && m.text.includes('User pasted'));
      assert.ok(userMsg);
      await assert.rejects(
        () =>
          agy.respond(
            { method: 'GET', headers: {} },
            new URL(
              `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=${encodeURIComponent(userMsg.id)}&reference=${encodeURIComponent('file://' + outsideUnmentionedFile)}`,
            ),
            async () => Buffer.alloc(0),
          ),
        (err) => err?.status === 403,
      );

      // Security denials: .env, .git/config, symlink, unmentioned file, other conversation brain, .system_generated logs
      for (const blockedPath of [
        envFile,
        gitConfigFile,
        outsideSymlinkFile,
        outsideUnmentionedFile,
        otherBrainFile,
        join(dataRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
      ]) {
        await assert.rejects(
          () =>
            agy.respond(
              { method: 'GET', headers: {} },
              new URL(
                `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=${encodeURIComponent(finalMsg.id)}&reference=${encodeURIComponent('file://' + blockedPath)}`,
              ),
              async () => Buffer.alloc(0),
            ),
          (err) => err?.status === 403,
          `Blocked path ${blockedPath} must return 403`,
        );
      }
    } finally {
      agy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity message & document links support encoded Chinese/spaces, plain paths, relative paths, escapes and visualization directives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-link-encoding-'));
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity-data');
    const projectRoot = join(dir, 'AI 商业落地全栈');
    const outsideDir = join(dir, 'outside');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    mkdirSync(join(projectRoot, 'B站 截图'), { recursive: true, mode: 0o700 });
    mkdirSync(outsideDir, { recursive: true, mode: 0o700 });

    const convId = randomUUID();
    const projId = randomUUID();
    const brainDir = join(dataRoot, 'brain', convId);
    mkdirSync(join(brainDir, '.system_generated', 'logs'), { recursive: true, mode: 0o700 });

    const chineseDoc = join(projectRoot, 'B站投稿信息-v4.md');
    const chineseSubDoc = join(projectRoot, 'B站 截图', 'EP01-server-time.jpg');
    const escapedFile = join(projectRoot, 'shot(1)_ok.jpg');
    const ledgerFile = join(projectRoot, '运营台账.json');
    const brainNote = join(brainDir, 'walkthrough.md');
    const chartHtml = join(brainDir, '数据 看板.html');
    const unmentionedFile = join(projectRoot, 'not-linked.txt');
    const codeOnlyFile = join(projectRoot, 'code-only.txt');
    const outsideFile = join(outsideDir, 'outside-note.txt');

    writeFileSync(
      chineseDoc,
      '参考截图 [EP01-server-time.jpg](<./B站 截图/EP01-server-time.jpg>)\n',
    );
    writeFileSync(chineseSubDoc, 'fake-jpg-bytes');
    writeFileSync(escapedFile, 'fake-escaped-jpg');
    writeFileSync(ledgerFile, '{"status":"ok"}');
    writeFileSync(brainNote, '# Walkthrough');
    writeFileSync(chartHtml, '<html><body>chart</body></html>');
    writeFileSync(unmentionedFile, 'should not resolve');
    writeFileSync(codeOnlyFile, 'inside code span only');
    writeFileSync(outsideFile, 'outside secret');

    const mixedFileUrl =
      'file://' + projectRoot.replace(/ /g, '%20') + '/B站%20截图/EP01-server-time.jpg';
    const messageContent = [
      `1. 普通中文绝对路径：[B站投稿信息-v4.md](<${chineseDoc}>)`,
      `2. 混合编码 file://：[EP01-server-time.jpg](${mixedFileUrl}#L1-L2)`,
      `3. Markdown 转义字符：[shot](<${projectRoot}/shot\\(1\\)\\_ok.jpg>)`,
      `4. 相对项目路径：[运营台账.json](./运营台账.json)`,
      `5. 相对 brain 产物路径：[walkthrough.md](walkthrough.md#overview)`,
      `6. 单斜杠 file:/：[note](file:${brainNote.replace(/ /g, '%20')})`,
      `7. 可视化指令：visualize${JSON.stringify({ path: chartHtml })}`,
      `8. 代码块内不应放行：\`[code](<${codeOnlyFile}>)\` \`file://${codeOnlyFile.replace(/ /g, '%20')}\``,
      `9. 越权相对路径：[outside](../outside/outside-note.txt)`,
    ].join('\n');

    writeFileSync(
      join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        content: messageContent,
      }) + '\n',
    );

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
    putObject(join(bridgeDir, 'heartbeat.json'), {
      mode: 'machine-v2',
      startedAt: Date.now(),
      hasConversationService: true,
    });
    putObject(join(bridgeDir, 'conversations.json'), {
      updatedAt: Date.now(),
      projectCompleteness: 'full',
      projects: [{ id: projId, name: 'AI 商业落地全栈', path: projectRoot, roots: [projectRoot] }],
      conversations: [
        { id: convId, title: 'B站投稿测试', projectId: projId, runState: 'RUN_STATE_IDLE' },
      ],
    });

    const hostId = randomUUID();
    const parentTarget = {
      agentId: 'codex',
      hostId,
      workspaceId: 'ws',
      runtimeId: 'rt',
    };
    const agy = antigravityDesktop(bindingFile, parentTarget, {
      hasSubscribers: false,
      observe() {},
    });
    try {
      const resolveMsg = (reference) =>
        agy.respond(
          { method: 'GET', headers: {} },
          new URL(
            `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=agy-msg-0&reference=${encodeURIComponent(reference)}`,
          ),
          async () => Buffer.alloc(0),
        );

      // 1) Plain path percent-encoded by iOS AttributedString(markdown:)
      const resolvedChineseDoc = await resolveMsg(encodeURI(chineseDoc));
      assert.equal(resolvedChineseDoc.attachment.name, 'B站投稿信息-v4.md');

      // 2) Mixed-encoded file:// URL fully encoded by iOS
      const resolvedMixed = await resolveMsg(encodeURI(`file://${chineseSubDoc}#L1-L2`));
      assert.equal(resolvedMixed.attachment.name, 'EP01-server-time.jpg');

      // 3) Markdown-escaped characters unescaped by iOS
      const resolvedEscaped = await resolveMsg(encodeURI(escapedFile));
      assert.equal(resolvedEscaped.attachment.name, 'shot(1)_ok.jpg');

      // 4) Relative path with Chinese characters percent-encoded by iOS
      const resolvedLedger = await resolveMsg('./' + encodeURIComponent('运营台账.json'));
      assert.equal(resolvedLedger.attachment.name, '运营台账.json');

      // 5) Relative artifact path in conversation brain dir with section anchor
      const resolvedBrainNote = await resolveMsg('walkthrough.md#overview');
      assert.equal(resolvedBrainNote.attachment.name, 'walkthrough.md');

      // 6) Single-slash file:/ URL
      const resolvedSingleSlash = await resolveMsg('file:' + encodeURI(brainNote));
      assert.equal(resolvedSingleSlash.attachment.name, 'walkthrough.md');

      // 7) Visualization directive rewritten on mobile to percent-encoded path
      const resolvedChart = await resolveMsg(encodeURI(chartHtml));
      assert.equal(resolvedChart.attachment.name, '数据 看板.html');

      // 8) Document-relative link with Chinese + spaces percent-encoded by iOS
      const resolvedDocLink = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-document-link?hostId=${hostId}&threadId=${convId}&sourceAttachmentId=${resolvedChineseDoc.attachment.id}&sourceSha256=${resolvedChineseDoc.attachment.sha256}&reference=${encodeURIComponent('./' + encodeURI('B站 截图/EP01-server-time.jpg'))}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedDocLink.attachment.name, 'EP01-server-time.jpg');

      // 9) Security denials: unmentioned file, code-span-only link, and relative traversal outside root
      await assert.rejects(
        () => resolveMsg(encodeURI(unmentionedFile)),
        (err) => err?.status === 403 && /消息正文未包含该文件链接/.test(err.message),
      );
      await assert.rejects(
        () => resolveMsg(encodeURI(codeOnlyFile)),
        (err) => err?.status === 403 && /消息正文未包含该文件链接/.test(err.message),
      );
      await assert.rejects(
        () => resolveMsg('../outside/outside-note.txt'),
        (err) => err?.status === 403 && /受控目录/.test(err.message),
      );

      // 10) Explicit assistant link with spaces & Chinese outside projectRoots (e.g. external SSD) + canonical target pinning
      const externalOutDir = join(dir, 'Samsung SSD', '自媒体项目产出');
      mkdirSync(externalOutDir, { recursive: true, mode: 0o700 });
      const externalPng = join(externalOutDir, 'readback-published-20261215.png');
      const externalHeic = join(externalOutDir, 'photo 20261225.heic');
      const externalRedirectDir = join(dir, 'Samsung SSD', 'redirected');
      mkdirSync(externalRedirectDir, { recursive: true, mode: 0o700 });
      writeFileSync(externalPng, 'png-bytes-123');
      writeFileSync(externalHeic, 'heic-bytes-123');
      const externalUrl = 'file://' + encodeURI(externalPng);
      const externalText = `回读截图：[readback-published-20261215.png](${externalUrl})\n<img src="${externalHeic}" alt="HEIC" />`;
      writeFileSync(
        join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', content: messageContent }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: externalText }),
        ].join('\n') + '\n',
      );
      const resolvedExternal = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=agy-msg-1&reference=${encodeURIComponent(externalUrl)}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedExternal.attachment.name, 'readback-published-20261215.png');

      const resolvedHtmlHeic = await agy.respond(
        { method: 'GET', headers: {} },
        new URL(
          `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=agy-msg-1&reference=${encodeURIComponent(externalHeic)}`,
        ),
        async () => Buffer.alloc(0),
      );
      assert.equal(resolvedHtmlHeic.attachment.name, 'photo 20261225.heic');
      assert.equal(resolvedHtmlHeic.attachment.mediaType, 'image/heic');

      // Replacing canonical target directory via symlink after pinning must be rejected
      rmSync(externalOutDir, { recursive: true, force: true });
      symlinkSync(externalRedirectDir, externalOutDir);
      writeFileSync(join(externalRedirectDir, 'readback-published-20261215.png'), 'tampered');
      await assert.rejects(
        () =>
          agy.respond(
            { method: 'GET', headers: {} },
            new URL(
              `http://localhost/v1/antigravity/attachments/resolve-link?hostId=${hostId}&threadId=${convId}&messageId=agy-msg-1&reference=${encodeURIComponent(externalUrl)}`,
            ),
            async () => Buffer.alloc(0),
          ),
        (err) => err?.status === 403 && /真实目标已变化/.test(err.message),
      );
    } finally {
      agy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'antigravity supports unlimited-size message link resolution and zero-copy range-v1 streaming preview',
  { timeout: 90_000 },
  async (t) => {
    const root = await realpath(mkdtempSync(join(tmpdir(), 'agy-range-streaming-')));
    const previousConnect = RuntimeSession.prototype.connect;
    const previousEnvironment = { ...process.env };
    RuntimeSession.prototype.connect = async function () {};
    let service;
    t.after(async () => {
      if (service) {
        await service.attachmentReads.close();
        service.close();
      }
      RuntimeSession.prototype.connect = previousConnect;
      for (const key of Object.keys(process.env)) {
        if (!(key in previousEnvironment)) delete process.env[key];
      }
      Object.assign(process.env, previousEnvironment);
      rmSync(root, { recursive: true, force: true });
    });

    const bridgeDir = join(root, 'agy-bridge');
    const dataRoot = join(root, 'agy-data');
    const externalDir = join(root, 'SSD', 'production-ep01');
    const stateDir = join(root, 'host-state');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    mkdirSync(externalDir, { recursive: true, mode: 0o700 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });

    const convId = randomUUID();
    const brainLogs = join(dataRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(brainLogs, { recursive: true, mode: 0o700 });

    // 1) Real >20 MiB video file
    const mediumSize = 24 * 1024 * 1024 + 13;
    const mediumPath = join(externalDir, '样片-24MiB.mp4');
    {
      const handle = await open(mediumPath, 'wx', 0o600);
      try {
        const block = Buffer.alloc(1024 * 1024, 0x3b);
        let remaining = mediumSize;
        while (remaining > 0) {
          const piece = block.subarray(0, Math.min(block.length, remaining));
          await handle.write(piece);
          remaining -= piece.length;
        }
      } finally {
        await handle.close();
      }
    }

    // 2) >2 GiB sparse video file (proves no 20 MiB or 2 GiB cap and zero disk copy)
    const hugeSize = 2 * 1024 ** 3 + 4096;
    const hugePath = join(externalDir, '样片-2GiB+.mp4');
    {
      const fd = openSync(hugePath, 'wx', 0o600);
      try {
        ftruncateSync(fd, hugeSize);
        writeSync(fd, Buffer.from('TAIL-MARKER-2G'), 0, 14, hugeSize - 14);
      } finally {
        closeSync(fd);
      }
    }

    writeFileSync(
      join(brainLogs, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        content: [
          `成片 1：[样片-24MiB.mp4](<${mediumPath}>)`,
          `成片 2：[样片-2GiB+.mp4](<${hugePath}>)`,
        ].join('\n'),
      }) + '\n',
    );

    const bindingFile = join(root, 'agy-binding.json');
    writePrivateJson(bindingFile, { mode: 'machine-v2', directory: bridgeDir, dataRoot });
    putObject(join(bridgeDir, 'heartbeat.json'), {
      mode: 'machine-v2',
      startedAt: Date.now(),
      hasConversationService: true,
    });
    putObject(join(bridgeDir, 'conversations.json'), {
      updatedAt: Date.now(),
      conversations: [{ id: convId, title: 'Video Streaming', runState: 'RUN_STATE_IDLE' }],
    });

    const token = randomUUID() + randomUUID();
    Object.assign(process.env, {
      CODEX_RUNTIME_MODE: 'managed-runtime',
      HOST_AGENT_BIND: '127.0.0.1',
      HOST_AGENT_PORT: '0',
      HOST_AGENT_STATE_DIR: stateDir,
      HOST_AGENT_ROOT: root,
      HOST_AGENT_TOKEN: token,
      HOST_AGENT_TRANSFER_DIR: join(root, 'downloads'),
      HOST_AGENT_DISCOVERY: '0',
      HOST_AGENT_DISCOVERY_BONJOUR: '0',
      HOST_AGENT_ATTACHMENT_RANGE_READ: '1',
      HOST_ANTIGRAVITY_BINDING_FILE: bindingFile,
    });
    service = await startRuntimeServer();
    const endpoint = `http://127.0.0.1:${service.server.address().port}`;
    const authed = (pathAndQuery, options = {}) =>
      fetch(endpoint + pathAndQuery, {
        ...options,
        headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) },
        signal: AbortSignal.timeout(15_000),
      });

    // Capability advertised in /healthz and scoped cleanly to antigravity only
    const health = await (await authed('/healthz')).json();
    assert.ok(health.capabilities.includes('antigravity:attachments:range-read:v1'));
    assert.ok(
      filterScopedCapabilities(health.capabilities, ['antigravity']).includes(
        'antigravity:attachments:range-read:v1',
      ),
    );
    assert.ok(
      !filterScopedCapabilities(health.capabilities, ['codex']).includes(
        'antigravity:attachments:range-read:v1',
      ),
    );

    const agySnap = await (await authed(`/v1/antigravity?hostId=${service.session.hostId}`)).json();
    const targetParam = JSON.stringify(agySnap.target);

    // Resolve >20 MiB link without 413 and without copying into staging
    const resolveMedium = await authed(
      `/v1/antigravity/attachments/resolve-link?` +
        new URLSearchParams({
          hostId: service.session.hostId,
          threadId: convId,
          messageId: 'agy-msg-0',
          reference: encodeURI(mediumPath),
          target: targetParam,
        }),
    );
    assert.equal(resolveMedium.status, 200);
    const mediumResolved = await resolveMedium.json();
    assert.equal(mediumResolved.attachment.sizeBytes, mediumSize);
    const stagedMeta = JSON.parse(
      readFileSync(
        join(bridgeDir, 'attachments-staging', mediumResolved.attachment.id, 'meta.json'),
        'utf8',
      ),
    );
    assert.equal(stagedMeta.stagedPath, undefined);
    assert.equal(stagedMeta.originPath, mediumPath);

    // Prepare range-v1 on >20 MiB file
    const readId = randomUUID();
    const rangeParams = new URLSearchParams({
      hostId: service.session.hostId,
      target: targetParam,
      threadId: convId,
      id: mediumResolved.attachment.id,
      read: 'range-v1',
      readId,
    });
    const prepResp = await authed(`/v1/antigravity/attachments/resolve?${rangeParams}`);
    assert.equal(prepResp.status, 200);
    const prep = await prepResp.json();
    assert.equal(prep.phase, 'ready');
    assert.equal(prep.etag, `"${mediumResolved.attachment.sha256}"`);

    // 206 partial read + HEAD + strict error checks
    const rangeResp = await authed(`/v1/antigravity/attachments?${rangeParams}`, {
      headers: { 'If-Match': prep.etag, Range: 'bytes=0-1023' },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('content-range'), `bytes 0-1023/${mediumSize}`);
    assert.deepEqual(Buffer.from(await rangeResp.arrayBuffer()), Buffer.alloc(1024, 0x3b));

    const headResp = await authed(`/v1/antigravity/attachments?${rangeParams}`, {
      method: 'HEAD',
      headers: { 'If-Match': prep.etag },
    });
    assert.equal(headResp.status, 200);
    assert.equal(headResp.headers.get('content-length'), String(mediumSize));

    assert.equal(
      (
        await authed(`/v1/antigravity/attachments?${rangeParams}`, {
          headers: { Range: 'bytes=0-15' },
        })
      ).status,
      428,
    );
    assert.equal(
      (
        await authed(`/v1/antigravity/attachments?${rangeParams}`, {
          headers: { 'If-Match': '"wrong"', Range: 'bytes=0-15' },
        })
      ).status,
      412,
    );
    assert.equal(
      (
        await authed(`/v1/antigravity/attachments?${rangeParams}`, {
          headers: { 'If-Match': prep.etag, 'If-Range': prep.etag, Range: 'bytes=0-15' },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await authed(`/v1/antigravity/attachments?${rangeParams}`, {
          headers: { 'If-Match': prep.etag, Range: `bytes=${mediumSize}-` },
        })
      ).status,
      416,
    );

    // Direct GET (without range-v1) also streams >20 MiB without crashing
    const directDownload = await authed(
      `/v1/antigravity/attachments?` +
        new URLSearchParams({
          hostId: service.session.hostId,
          threadId: convId,
          id: mediumResolved.attachment.id,
          target: targetParam,
        }),
    );
    assert.equal(directDownload.status, 200);
    assert.equal(directDownload.headers.get('content-length'), String(mediumSize));
    const dlHash = createHash('sha256');
    for await (const chunk of directDownload.body) dlHash.update(chunk);
    assert.equal(dlHash.digest('hex'), mediumResolved.attachment.sha256);

    // Cancel range-v1 lease -> subsequent poll/read returns 410
    const cancelResp = await authed(`/v1/antigravity/attachments/resolve?${rangeParams}`, {
      method: 'DELETE',
    });
    assert.equal(cancelResp.status, 200);
    assert.equal((await authed(`/v1/antigravity/attachments/resolve?${rangeParams}`)).status, 410);

    // Resolve and range-stream >2 GiB sparse file (no 2 GiB cap!)
    const resolveHuge = await authed(
      `/v1/antigravity/attachments/resolve-link?` +
        new URLSearchParams({
          hostId: service.session.hostId,
          threadId: convId,
          messageId: 'agy-msg-0',
          reference: encodeURI(hugePath),
          target: targetParam,
        }),
    );
    assert.equal(resolveHuge.status, 200);
    const hugeResolved = await resolveHuge.json();
    assert.equal(hugeResolved.attachment.sizeBytes, hugeSize);

    const hugeReadId = randomUUID();
    const hugeParams = new URLSearchParams({
      hostId: service.session.hostId,
      target: targetParam,
      threadId: convId,
      id: hugeResolved.attachment.id,
      read: 'range-v1',
      readId: hugeReadId,
    });
    const hugePrep = await (
      await authed(`/v1/antigravity/attachments/resolve?${hugeParams}`)
    ).json();
    assert.equal(hugePrep.phase, 'ready');
    const tailResp = await authed(`/v1/antigravity/attachments?${hugeParams}`, {
      headers: { 'If-Match': hugePrep.etag, Range: `bytes=${hugeSize - 14}-${hugeSize - 1}` },
    });
    assert.equal(tailResp.status, 206);
    assert.equal(Buffer.from(await tailResp.arrayBuffer()).toString('utf8'), 'TAIL-MARKER-2G');

    // Mutating source file invalidates active range-v1 session (409)
    const fd = openSync(hugePath, 'r+');
    try {
      writeSync(fd, Buffer.from('CHANGED'), 0, 7, hugeSize - 14);
    } finally {
      closeSync(fd);
    }
    const afterMutate = await authed(`/v1/antigravity/attachments?${hugeParams}`, {
      headers: { 'If-Match': hugePrep.etag, Range: 'bytes=0-15' },
    });
    assert.equal(afterMutate.status, 409);

    // Chat attachment upload (POST /v1/antigravity/attachments) retains its 20 MiB limit
    const tooLargeUpload = Buffer.alloc(20 * 1024 * 1024 + 1, 0x61);
    const uploadResp = await authed(
      `/v1/antigravity/attachments?` +
        new URLSearchParams({
          hostId: service.session.hostId,
          threadId: convId,
          name: 'too-large.bin',
          target: targetParam,
        }),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-content-sha256': createHash('sha256').update(tooLargeUpload).digest('hex'),
        },
        body: tooLargeUpload,
      },
    );
    assert.equal(uploadResp.status, 413);
  },
);

test('Regression: Antigravity reconciler settles tool-only turns without text reply across restart/idle and running next-turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-reconcile-restart-'));
  let mockLs;
  let sidecar;
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });

    const convRestartIdle = randomUUID();
    const opRestartIdle = randomUUID();
    const convNextRunning = randomUUID();
    const opNextRunning = randomUUID();

    // 1) Conversation where steer/send ran tools (PLANNER_RESPONSE with empty content + GENERIC),
    // then stopped (e.g. quota/account switch/restart) without any text reply or ERROR_MESSAGE.
    const logsRestart = join(dataRoot, 'brain', convRestartIdle, '.system_generated', 'logs');
    mkdirSync(logsRestart, { recursive: true });
    writeFileSync(
      join(logsRestart, 'transcript.jsonl'),
      [
        {
          step_index: 0,
          type: 'USER_INPUT',
          source: 'SYSTEM_SDK',
          status: 'DONE',
          content: `Run task\n\n[Agent Hub operation ${opRestartIdle}]`,
        },
        { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '' },
        { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'tool output' },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
    );

    // 2) Conversation where an earlier operation had no text reply and the user already started
    // a subsequent desktop turn (`继续`), so the conversation is currently RUN_STATE_RUNNING.
    const logsNext = join(dataRoot, 'brain', convNextRunning, '.system_generated', 'logs');
    mkdirSync(logsNext, { recursive: true });
    writeFileSync(
      join(logsNext, 'transcript.jsonl'),
      [
        {
          step_index: 0,
          type: 'USER_INPUT',
          source: 'SYSTEM_SDK',
          status: 'DONE',
          content: `Initial turn\n\n[Agent Hub operation ${opNextRunning}]`,
        },
        { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '' },
        { step_index: 2, type: 'GENERIC', source: 'MODEL', status: 'DONE', content: 'tool output' },
        {
          step_index: 3,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          content: '<USER_REQUEST>\n继续\n</USER_REQUEST>',
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
    );

    mockLs = createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/product.v1.ConversationService/ListConversations') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              conversations: [
                {
                  id: convRestartIdle,
                  state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-26T14:35:00Z' },
                },
                {
                  id: convNextRunning,
                  state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-26T14:40:00Z' },
                },
              ],
            }),
          );
          return;
        }
        if (req.url === '/product.v1.ConversationService/GetConversation') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const runState =
            body.conversationId === convNextRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: body.conversationId, state: { runState } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
    const port = mockLs.address().port;

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, {
      mode: 'machine-v2',
      directory: bridgeDir,
      dataRoot,
    });
    const binding = localBinding(bindingFile);

    // Seed opRestartIdle claimed BEFORE sidecar started (simulating restart / account switch)
    const pastDate = new Date(Date.now() - 60_000);
    const restartOpDir = join(bridgeDir, 'operations', opRestartIdle);
    const restartClaimDir = join(restartOpDir, 'claim');
    mkdirSync(restartClaimDir, { recursive: true, mode: 0o700 });
    utimesSync(restartClaimDir, pastDate, pastDate);
    putObject(join(restartOpDir, 'command.json'), {
      operationId: opRestartIdle,
      action: 'send',
      conversationId: convRestartIdle,
      mode: 'steer',
      text: 'Steered turn before restart',
      acceptedAt: pastDate.toISOString(),
    });
    putObject(join(restartOpDir, 'started.json'), { at: pastDate.getTime() });

    // Seed opNextRunning claimed right now while next turn is RUN_STATE_RUNNING
    const nextOpDir = join(bridgeDir, 'operations', opNextRunning);
    mkdirSync(join(nextOpDir, 'claim'), { recursive: true, mode: 0o700 });
    putObject(join(nextOpDir, 'command.json'), {
      operationId: opNextRunning,
      action: 'send',
      conversationId: convNextRunning,
      mode: 'steer',
      text: 'Steered turn before next turn',
      acceptedAt: new Date().toISOString(),
    });
    putObject(join(nextOpDir, 'started.json'), { at: Date.now() });

    sidecar = spawn(
      process.execPath,
      [resolve('apps/host-agent/dist/antigravity/sidecar-entry.js'), bindingFile],
      {
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
          ANTIGRAVITY_DISABLE_AUTO_HOOK: '1',
        },
        stdio: 'ignore',
      },
    );

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (
        existsSync(join(restartOpDir, 'completion.json')) &&
        existsSync(join(nextOpDir, 'completion.json'))
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    assert.equal(existsSync(join(restartOpDir, 'completion.json')), true);
    const restartCompletion = JSON.parse(
      readFileSync(join(restartOpDir, 'completion.json'), 'utf8'),
    );
    assert.equal(restartCompletion.outcome, 'interrupted');
    assert.equal(restartCompletion.reply, '');

    assert.equal(existsSync(join(nextOpDir, 'completion.json')), true);
    const nextCompletion = JSON.parse(readFileSync(join(nextOpDir, 'completion.json'), 'utf8'));
    assert.equal(nextCompletion.outcome, 'completed');
    assert.equal(nextCompletion.reply, '');

    // Follow-up next-turn send on convRestartIdle must succeed (no 409 deadlock!)
    const followUpId = randomUUID();
    const followUpReceipt = accept(binding, {
      operationId: followUpId,
      action: 'send',
      conversationId: convRestartIdle,
      mode: 'next-turn',
      text: 'New turn after restart and account switch',
    });
    assert.equal(followUpReceipt.state, 'accepted');
  } finally {
    sidecar?.kill('SIGKILL');
    mockLs?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Regression: Antigravity accept() does not deadlock next-turn sends on uncertain or dead-process started operations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-uncertain-unblock-'));
  try {
    const bridgeDir = join(dir, 'bridge');
    const dataRoot = join(dir, 'antigravity');
    mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });

    const bindingFile = join(dir, 'binding.json');
    writePrivateJson(bindingFile, {
      mode: 'machine-v2',
      directory: bridgeDir,
      dataRoot,
    });
    const binding = localBinding(bindingFile);

    const sidecarStartedAt = Date.now() - 20_000;
    putObject(join(bridgeDir, 'heartbeat.json'), {
      mode: 'machine-v2',
      startedAt: sidecarStartedAt,
      hasConversationService: true,
    });

    const convId = randomUUID();
    // 1) Failed dispatch (uncertain)
    const failedDispatchId = randomUUID();
    const failedDir = join(bridgeDir, 'operations', failedDispatchId);
    mkdirSync(join(failedDir, 'claim'), { recursive: true, mode: 0o700 });
    putObject(join(failedDir, 'command.json'), {
      operationId: failedDispatchId,
      action: 'send',
      conversationId: convId,
      mode: 'queue',
      text: 'Failed dispatch',
      acceptedAt: new Date(sidecarStartedAt - 60_000).toISOString(),
    });
    putObject(join(failedDir, 'dispatch.json'), { ok: false });

    // 2) Started in a dead sidecar before restart (>10s ago) and never entered transcript
    const orphanedStartedId = randomUUID();
    const orphanDir = join(bridgeDir, 'operations', orphanedStartedId);
    mkdirSync(join(orphanDir, 'claim'), { recursive: true, mode: 0o700 });
    putObject(join(orphanDir, 'command.json'), {
      operationId: orphanedStartedId,
      action: 'send',
      conversationId: convId,
      mode: 'steer',
      text: 'Orphaned started turn',
      acceptedAt: new Date(sidecarStartedAt - 30_000).toISOString(),
    });
    putObject(join(orphanDir, 'started.json'), { at: sidecarStartedAt - 25_000 });

    const [failedCmd, orphanCmd] = commands(binding);
    assert.equal(receipt(binding, failedCmd).state, 'uncertain');
    assert.equal(receipt(binding, orphanCmd).state, 'uncertain');

    // Sending a fresh next-turn message must NOT throw 409!
    const freshId = randomUUID();
    const freshReceipt = accept(binding, {
      operationId: freshId,
      action: 'send',
      conversationId: convId,
      mode: 'next-turn',
      text: 'Fresh next-turn message',
    });
    assert.equal(freshReceipt.state, 'accepted');

    // Active submitting/running operation still guards next-turn with 409
    assert.throws(
      () =>
        accept(binding, {
          operationId: randomUUID(),
          action: 'send',
          conversationId: convId,
          mode: 'next-turn',
          text: 'Duplicate while active',
        }),
      (err) => err.status === 409 && err.message.includes('pending'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
