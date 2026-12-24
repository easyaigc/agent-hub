// Synthetic auxiliary evidence only: real Node children, no real Codex or Host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DesktopPreparedBridge } from '../packages/codex-adapter/dist/desktop-prepared-bridge.js';
import {
  BeforeDesktopSubmit,
  DesktopCreationBroker,
} from '../packages/codex-adapter/dist/desktop-creation.js';
import { DesktopCommandNotSubmitted } from '../packages/codex-adapter/dist/desktop-ipc.js';
import {
  DESKTOP_SHARED_LISTENER_TIMEOUT,
  DesktopSharedControl,
} from '../packages/codex-adapter/dist/desktop-shared-control.js';
import {
  METADATA_PREPARE_CLOSE_TIMEOUT_MS,
  METADATA_PREPARE_RPC_TIMEOUT_MS,
} from '../packages/codex-adapter/dist/desktop-thread-preparer.js';

const originalTimeout = globalThis.setTimeout;

async function withFixture(mode, run) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-prep-diag-'));
  const home = join(dir, 'home');
  const cwd = join(dir, 'cwd');
  const journal = join(dir, 'journal');
  const config = join(dir, 'bridge.json');
  const cli = join(dir, 'cli.mjs');
  const hostId = randomUUID();
  const projectId = randomUUID();
  const threadId = randomUUID();
  await mkdir(home);
  await mkdir(cwd);
  await writeFile(config, JSON.stringify({ hostId }), { mode: 0o600 });
  await writeFile(
    cli,
    `#!${process.execPath}
import { createInterface } from 'node:readline';
const mode = ${JSON.stringify(mode)};
const threadId = ${JSON.stringify(threadId)};
const projectId = ${JSON.stringify(projectId)};
const cwd = ${JSON.stringify(cwd)};
let metadata = { id: threadId, projectId, cwd, turns: [] };
process.stdin.on('end', () => {
  if (mode === 'hang-exit' || mode === 'slow-exit-ok') {
    if (mode === 'slow-exit-ok') setTimeout(() => process.exit(0), 250);
    return;
  }
  if (mode === 'exit-nonzero') process.exit(42);
  process.exit(0);
});
process.on('SIGTERM', () => {
  if (mode === 'hang-exit' || mode === 'hang-start') return;
  process.exit(null);
});
createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === 'initialize' && mode === 'init-fail') {
    process.stdout.write(JSON.stringify({ id: req.id, error: { code: -32000, message: 'boom' } }) + '\\n');
    return;
  }
  if (req.method === 'thread/start' && mode === 'hang-start') return;
  if (req.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: req.id, result: { thread: metadata } }) + '\\n');
    return;
  }
  if (req.method === 'thread/name/set') {
    process.stdout.write(JSON.stringify({ id: req.id, result: {} }) + '\\n');
    return;
  }
  if (req.method === 'thread/read') {
    const readThread = mode === 'read-mismatch' ? { ...metadata, turns: [{ id: 't1' }] } : metadata;
    process.stdout.write(JSON.stringify({ id: req.id, result: { thread: readThread } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, result: {} }) + '\\n');
});
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  await chmod(cli, 0o700);
  let inputs = 0;
  let opens = 0;
  const runtime = {
    version: 'fixture',
    ready: true,
    desktopAvailable: async () => true,
    ipc: {
      follow: async () => ({ id: threadId, hostId: 'local', turns: [], workspaceKind: 'project' }),
      hasOwner: () => true,
      state: () => ({ id: threadId, hostId: 'local', turns: [], workspaceKind: 'project' }),
    },
    reader: {
      read: async () => ({ thread: { id: threadId, projectId, cwd, turns: [] } }),
    },
  };
  const bridge = new DesktopPreparedBridge(
    config,
    hostId,
    runtime,
    journal,
    cli,
    home,
    async () => {
      inputs++;
    },
    undefined,
    async () => {
      opens++;
    },
  );
  const operationId = randomUUID();
  const plan = {
    hostId,
    clientOperationId: operationId,
    projectId,
    directory: cwd,
    text: 'diagnostic test',
    attachments: [],
    files: [],
    receiptPath: join(dir, 'receipt.json'),
  };
  const readRecord = async () =>
    JSON.parse(await readFile(join(journal, operationId + '.json'), 'utf8'));
  const seenPrepareTimeouts = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === METADATA_PREPARE_RPC_TIMEOUT_MS || ms === METADATA_PREPARE_CLOSE_TIMEOUT_MS) {
      seenPrepareTimeouts.push(ms);
      if (mode === 'hang-start' || mode === 'hang-exit') return originalTimeout(fn, 120, ...args);
    }
    return originalTimeout(fn, ms, ...args);
  };
  try {
    await bridge.refresh();
    await run({
      bridge,
      plan,
      threadId,
      readRecord,
      seenPrepareTimeouts,
      counts: () => ({ inputs, opens }),
    });
  } finally {
    globalThis.setTimeout = originalTimeout;
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('synthetic: prepare RPC and close timeouts use 45s headroom and classify exact failures', async () => {
  assert.equal(METADATA_PREPARE_RPC_TIMEOUT_MS, 45_000);
  assert.equal(METADATA_PREPARE_CLOSE_TIMEOUT_MS, 45_000);

  await withFixture(
    'slow-exit-ok',
    async ({ bridge, plan, threadId, readRecord, seenPrepareTimeouts, counts }) => {
      assert.equal(await bridge.create(plan), threadId);
      assert.ok(seenPrepareTimeouts.includes(METADATA_PREPARE_RPC_TIMEOUT_MS));
      assert.ok(seenPrepareTimeouts.includes(METADATA_PREPARE_CLOSE_TIMEOUT_MS));
      const record = await readRecord();
      assert.equal(record.phase, 'submitted');
      assert.equal(record.exitCode, 0);
      assert.deepEqual(counts(), { inputs: 1, opens: 0 });
    },
  );

  await withFixture('hang-exit', async ({ bridge, plan, readRecord, counts }) => {
    await assert.rejects(() => bridge.create(plan), /未能确认准备进程正常退出/);
    const record = await readRecord();
    assert.equal(record.phase, 'materialized');
    assert.equal(record.exitCode, null);
    assert.deepEqual(record.diagnostic, {
      stage: 'metadata',
      code: 'metadata-exit-timeout',
      disposition: 'observe-only',
    });
    assert.deepEqual(counts(), { inputs: 0, opens: 0 });
  });

  await withFixture('hang-start', async ({ bridge, plan, readRecord, counts }) => {
    await assert.rejects(() => bridge.create(plan), /空会话元数据准备结果待确认/);
    const record = await readRecord();
    assert.equal(record.phase, 'start-written');
    assert.equal(record.threadId, null);
    assert.deepEqual(record.diagnostic, {
      stage: 'metadata',
      code: 'metadata-start-timeout',
      disposition: 'observe-only',
    });
    assert.deepEqual(counts(), { inputs: 0, opens: 0 });
  });

  await withFixture('exit-nonzero', async ({ bridge, plan, readRecord, counts }) => {
    await assert.rejects(() => bridge.create(plan), /准备进程未正常退出/);
    const record = await readRecord();
    assert.equal(record.phase, 'materialized');
    assert.equal(record.exitCode, 42);
    assert.deepEqual(record.diagnostic, {
      stage: 'metadata',
      code: 'metadata-exit-nonzero',
      disposition: 'observe-only',
    });
    assert.deepEqual(counts(), { inputs: 0, opens: 0 });
  });

  await withFixture('read-mismatch', async ({ bridge, plan, readRecord, counts }) => {
    await assert.rejects(() => bridge.create(plan), /准备结果必须为空会话且与目标一致/);
    const record = await readRecord();
    assert.equal(record.phase, 'identified');
    assert.deepEqual(record.diagnostic, {
      stage: 'metadata',
      code: 'metadata-read-mismatch',
      disposition: 'observe-only',
    });
    assert.deepEqual(counts(), { inputs: 0, opens: 0 });
  });

  await withFixture('init-fail', async ({ bridge, plan, readRecord, counts }) => {
    await assert.rejects(() => bridge.create(plan), BeforeDesktopSubmit);
    const record = await readRecord();
    assert.equal(record.phase, 'intent');
    assert.deepEqual(record.diagnostic, {
      stage: 'metadata',
      code: 'metadata-not-started',
      disposition: 'observe-only',
    });
    assert.deepEqual(counts(), { inputs: 0, opens: 0 });
  });
});

test('synthetic: shared desktop preparation avoids throwaway CLI spawns and enforces strict failure boundaries', async () => {
  const runSharedCase = async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-shared-prep-'));
    const home = join(dir, 'home');
    const cwd = join(dir, 'cwd');
    const journal = join(dir, 'journal');
    const config = join(dir, 'bridge.json');
    const hostId = randomUUID();
    const projectId = randomUUID();
    const threadId = randomUUID();
    const spawnMarker = join(dir, 'cli-spawned.flag');
    const cli = join(dir, 'must-not-spawn.mjs');
    await mkdir(home);
    await mkdir(cwd);
    await writeFile(config, JSON.stringify({ hostId }), { mode: 0o600 });
    await writeFile(
      cli,
      `#!${process.execPath}
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(spawnMarker)}, 'spawned');
process.exit(99);
`,
      { mode: 0o700 },
    );
    await chmod(cli, 0o700);
    const rpcCalls = [];
    let verifyCount = 0;
    let threadCreated = false;
    let namedTitle = '';
    const shared = new DesktopSharedControl('ws://127.0.0.1:12345', cli, {
      supportsSharedPreparation: true,
      inspectService: async () => {
        verifyCount++;
        if (mode === 'pre-write-verify-fail' && verifyCount >= 3) {
          throw new Error('Original desktop owner changed');
        }
        if (mode === 'pre-write-listener-timeout' && verifyCount >= 3) {
          throw Object.assign(
            new DesktopCommandNotSubmitted('原桌面监听进程校验超时，请稍后重试'),
            {
              listenerProbeFailure: DESKTOP_SHARED_LISTENER_TIMEOUT,
            },
          );
        }
        if (mode === 'pre-write-listener-timeout-recover' && verifyCount === 3) {
          throw Object.assign(
            new DesktopCommandNotSubmitted('原桌面进程归属校验超时，请稍后重试'),
            {
              listenerProbeFailure: DESKTOP_SHARED_LISTENER_TIMEOUT,
            },
          );
        }
        return 'verified-shared-desktop';
      },
      client: {
        async connect() {},
        close() {},
        onEvent() {},
        onRequest() {},
        onDisconnect() {},
        respond() {},
        async call(method, params, beforeWrite) {
          rpcCalls.push(method);
          if (method === 'thread/start') {
            beforeWrite?.();
            if (mode === 'start-timeout') {
              throw new Error('Codex request outcome uncertain');
            }
            threadCreated = true;
            return {
              thread: {
                id: threadId,
                projectId: params.projectId ?? null,
                cwd: params.cwd,
                turns: [],
                status: { type: 'idle' },
              },
            };
          }
          if (method === 'thread/name/set') {
            namedTitle = params.name;
            return {};
          }
          if (method === 'thread/read') {
            return {
              thread: {
                id: threadId,
                projectId,
                cwd,
                name: namedTitle,
                turns: mode === 'read-mismatch' ? [{ id: 'unexpected-turn' }] : [],
                status: { type: 'idle' },
              },
            };
          }
          if (method === 'thread/loaded/list') {
            return { data: threadCreated ? [threadId] : [] };
          }
          throw new Error('Unexpected shared method ' + method);
        },
      },
    });
    let inputs = 0;
    let opens = 0;
    const runtime = {
      version: 'fixture',
      ready: true,
      desktopAvailable: async () => true,
      ipc: shared,
      reader: {
        read: async () => ({
          thread: { id: threadId, projectId, cwd, name: namedTitle, turns: [] },
        }),
      },
    };
    const bridge = new DesktopPreparedBridge(
      config,
      hostId,
      runtime,
      journal,
      cli,
      home,
      async () => {
        inputs++;
      },
      undefined,
      async () => {
        opens++;
      },
    );
    const cliWasSpawned = async () =>
      await readFile(spawnMarker, 'utf8')
        .then(() => true)
        .catch(() => false);
    const operationId = randomUUID();
    const plan = {
      hostId,
      clientOperationId: operationId,
      projectId,
      directory: cwd,
      text: 'Shared preparation test',
      attachments: [],
      files: [],
      receiptPath: join(dir, 'receipt.json'),
    };
    const readRecord = async () =>
      JSON.parse(await readFile(join(journal, operationId + '.json'), 'utf8'));
    try {
      await shared.connect();
      await bridge.refresh();
      return await {
        ok: async () => {
          assert.equal(await bridge.create(plan), threadId);
          assert.equal(await bridge.create(plan), threadId);
          assert.equal(await bridge.reconcile(plan), threadId);
          const record = await readRecord();
          assert.equal(record.preparedVia, 'shared-desktop');
          assert.equal(record.phase, 'submitted');
          assert.equal(record.exitCode, 0);
          assert.equal(record.pid, null);
          assert.equal(await cliWasSpawned(), false);
          assert.equal(inputs, 1);
          assert.equal(opens, 0);
          assert.equal(rpcCalls.filter((m) => m === 'thread/start').length, 1);
        },
        'pre-write-verify-fail': async () => {
          await assert.rejects(() => bridge.create(plan), BeforeDesktopSubmit);
          const record = await readRecord();
          assert.equal(record.preparedVia, 'shared-desktop');
          assert.equal(record.phase, 'intent');
          assert.deepEqual(record.diagnostic, {
            stage: 'metadata',
            code: 'metadata-not-started',
            disposition: 'observe-only',
          });
          assert.equal(rpcCalls.includes('thread/start'), false);
          assert.equal(await cliWasSpawned(), false);
          assert.equal(inputs, 0);
        },
        'pre-write-listener-timeout': async () => {
          await assert.rejects(
            () => bridge.create(plan),
            (error) =>
              error instanceof BeforeDesktopSubmit &&
              error.reasonCode === 'metadata-listener-timeout',
          );
          const record = await readRecord();
          assert.equal(record.preparedVia, 'shared-desktop');
          assert.equal(record.phase, 'intent');
          assert.deepEqual(record.diagnostic, {
            stage: 'metadata',
            code: 'metadata-listener-timeout',
            disposition: 'observe-only',
          });
          assert.equal(verifyCount, 5);
          assert.equal(rpcCalls.includes('thread/start'), false);
          assert.equal(await cliWasSpawned(), false);
          assert.equal(inputs, 0);
        },
        'pre-write-listener-timeout-recover': async () => {
          assert.equal(await bridge.create(plan), threadId);
          const record = await readRecord();
          assert.equal(record.preparedVia, 'shared-desktop');
          assert.equal(record.phase, 'submitted');
          assert.equal(rpcCalls.filter((m) => m === 'thread/start').length, 1);
          assert.equal(inputs, 1);
        },
        'start-timeout': async () => {
          await assert.rejects(() => bridge.create(plan), /空会话元数据准备结果待确认/);
          const record = await readRecord();
          assert.equal(record.preparedVia, 'shared-desktop');
          assert.equal(record.phase, 'start-written');
          assert.equal(record.threadId, null);
          assert.deepEqual(record.diagnostic, {
            stage: 'metadata',
            code: 'metadata-start-timeout',
            disposition: 'observe-only',
          });
          assert.equal(await cliWasSpawned(), false);
          assert.equal(inputs, 0);
        },
        'read-mismatch': async () => {
          await assert.rejects(() => bridge.create(plan), /准备结果必须为空会话且与目标一致/);
          const record = await readRecord();
          assert.equal(record.preparedVia, 'shared-desktop');
          assert.equal(record.phase, 'identified');
          assert.equal(record.threadId, threadId);
          assert.deepEqual(record.diagnostic, {
            stage: 'metadata',
            code: 'metadata-read-mismatch',
            disposition: 'observe-only',
          });
          assert.equal(await cliWasSpawned(), false);
          assert.equal(inputs, 0);
        },
      }[mode]();
    } finally {
      bridge.close();
      shared.close();
      await rm(dir, { recursive: true, force: true });
    }
  };

  for (const mode of [
    'ok',
    'pre-write-verify-fail',
    'pre-write-listener-timeout',
    'pre-write-listener-timeout-recover',
    'start-timeout',
    'read-mismatch',
  ]) {
    await runSharedCase(mode);
  }
});

test('DesktopCreationBroker compacts stale existingThreadIds and exposes live in-flight observation + listener-timeout rejection text', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-broker-compact-'));
  const hostId = randomUUID();
  const projectId = randomUUID();
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  let releaseInFlight;
  let inFlightPhase = 'intent';
  const driver = {
    available: true,
    reason: null,
    independentTargets: true,
    async create(plan) {
      if (plan.text === 'in-flight') {
        await new Promise((resolve) => {
          releaseInFlight = resolve;
        });
        throw new BeforeDesktopSubmit('原 Codex 桌面归属校验超时', 'metadata-listener-timeout');
      }
      return randomUUID();
    },
    observe(plan) {
      if (plan.text === 'in-flight') {
        return { preparedThreadId: null, preparationPhase: inFlightPhase };
      }
      return undefined;
    },
  };
  const broker = new DesktopCreationBroker(dir, hostId, driver, async () => true);
  try {
    const sampleExisting = Array.from({ length: 10 }, () => randomUUID());
    const ids = [];
    for (let i = 0; i < 28; i++) {
      const id = `op-confirmed-${String(i).padStart(2, '0')}`;
      ids.push(id);
      broker.prepare(
        { hostId, clientOperationId: id, projectId, text: `msg-${i}`, attachments: [] },
        { hostId, projectId, directory: cwd, existingThreadIds: sampleExisting },
      );
      const done = await broker.submit(id, false);
      assert.equal(done.phase, 'confirmed');
    }
    const persisted = JSON.parse(await readFile(join(dir, 'creations.json'), 'utf8'));
    assert.deepEqual(persisted[ids[0]].existingThreadIds, []);
    assert.deepEqual(persisted[ids[2]].existingThreadIds, []);
    assert.equal(persisted[ids[3]].existingThreadIds.length, 10);
    assert.equal(persisted[ids[27]].existingThreadIds.length, 10);

    // Live in-flight inspect() exposes preparation phase before execute() completes,
    // and listener-timeout rejection persists the accurate error message.
    const inflightId = 'op-inflight-001';
    broker.prepare(
      { hostId, clientOperationId: inflightId, projectId, text: 'in-flight', attachments: [] },
      { hostId, projectId, directory: cwd, existingThreadIds: sampleExisting },
    );
    const bg = await broker.submit(inflightId, true);
    assert.equal(bg.phase, 'prepared');
    await new Promise((r) => setImmediate(r));
    inFlightPhase = 'start-written';
    const live = await broker.inspect(inflightId);
    assert.equal(live.phase, 'submitted');
    assert.equal(live.preparation?.preparationPhase, 'start-written');
    releaseInFlight();
    await new Promise((r) => setTimeout(r, 20));
    const settled = await broker.inspect(inflightId);
    assert.equal(settled.phase, 'rejected');
    assert.equal(settled.error, '原桌面归属校验超时，提交前已拒绝；草稿与附件已保留');
  } finally {
    broker.close();
    await rm(dir, { recursive: true, force: true });
  }
});
