// Synthetic auxiliary evidence only: exercises Antigravity spool filtering without touching real Antigravity state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  chatActionRecords,
  commands,
  threadCreations,
} from '../apps/host-agent/dist/antigravity/bridge.js';

test('synthetic: Antigravity spool queries skip settled records and populate settled cache', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ag-spool-filter-'));
  const opsRoot = join(dir, 'operations');
  const tcRoot = join(dir, 'thread-creations');
  const caRoot = join(dir, 'chat-actions');
  await mkdir(opsRoot, { recursive: true });
  await mkdir(tcRoot, { recursive: true });
  await mkdir(caRoot, { recursive: true });
  const binding = {
    mode: 'machine-v2',
    directory: dir,
    dataRoot: dir,
    projectConfigRoot: dir,
  };

  const settledOp = randomUUID();
  const claimedOp = randomUUID();
  const pendingOp = randomUUID();
  const settledTc = randomUUID();
  const pendingTc = randomUUID();
  const settledCa = randomUUID();
  const pendingCa = randomUUID();

  try {
    // 1. Settled operation: intentionally invalid command.json to prove it is never read when skipped.
    await mkdir(join(opsRoot, settledOp), { recursive: true });
    await writeFile(join(opsRoot, settledOp, 'completion.json'), '{"outcome":"completed"}');
    await writeFile(join(opsRoot, settledOp, 'command.json'), '{not-read');
    await mkdir(join(opsRoot, `${settledOp}.intake`), { recursive: true });

    // 2. Claimed but not completed operation.
    await mkdir(join(opsRoot, claimedOp, 'claim'), { recursive: true });
    await writeFile(
      join(opsRoot, claimedOp, 'command.json'),
      JSON.stringify({
        operationId: claimedOp,
        action: 'send',
        conversationId: randomUUID(),
        text: 'claimed',
        acceptedAt: '2026-12-23T00:00:01.000Z',
        queueSeq: 1,
      }),
    );

    // 3. Pending unclaimed operation.
    await mkdir(join(opsRoot, pendingOp), { recursive: true });
    await writeFile(
      join(opsRoot, pendingOp, 'command.json'),
      JSON.stringify({
        operationId: pendingOp,
        action: 'send',
        conversationId: randomUUID(),
        text: 'pending',
        acceptedAt: '2026-12-23T00:00:02.000Z',
        queueSeq: 2,
      }),
    );

    const settledIds = new Set();
    const active = commands(binding, {
      activeOnly: true,
      excludeIds: settledIds,
      onSettled: (id) => settledIds.add(id),
    });
    assert.deepEqual(
      active.map((c) => c.operationId),
      [claimedOp, pendingOp],
    );
    assert.equal(settledIds.has(settledOp), true);
    assert.equal(settledIds.has(claimedOp), false);

    const unclaimed = commands(binding, {
      unclaimedOnly: true,
      excludeIds: settledIds,
      onSettled: (id) => settledIds.add(id),
    });
    assert.deepEqual(
      unclaimed.map((c) => c.operationId),
      [pendingOp],
    );

    // Thread creations
    await mkdir(join(tcRoot, settledTc), { recursive: true });
    await writeFile(join(tcRoot, settledTc, 'result.json'), '{"phase":"confirmed"}');
    await mkdir(join(tcRoot, pendingTc), { recursive: true });
    await writeFile(
      join(tcRoot, pendingTc, 'request.json'),
      JSON.stringify({
        clientOperationId: pendingTc,
        hostId: randomUUID(),
        targetKey: 't',
        projectId: null,
        acceptedAt: '2026-12-23T00:00:01.000Z',
      }),
    );
    const settledTcIds = new Set();
    assert.deepEqual(
      threadCreations(binding, {
        pendingOnly: true,
        excludeIds: settledTcIds,
        onSettled: (id) => settledTcIds.add(id),
      }).map((r) => r.clientOperationId),
      [pendingTc],
    );
    assert.equal(settledTcIds.has(settledTc), true);

    // Chat actions
    await mkdir(join(caRoot, settledCa), { recursive: true });
    await writeFile(join(caRoot, settledCa, 'result.json'), '{"phase":"confirmed"}');
    await mkdir(join(caRoot, pendingCa), { recursive: true });
    await writeFile(
      join(caRoot, pendingCa, 'request.json'),
      JSON.stringify({
        clientOperationId: pendingCa,
        hostId: randomUUID(),
        target: {},
        threadId: randomUUID(),
        action: 'pin',
        acceptedAt: '2026-12-23T00:00:01.000Z',
      }),
    );
    const settledCaIds = new Set();
    assert.deepEqual(
      chatActionRecords(binding, {
        pendingOnly: true,
        excludeIds: settledCaIds,
        onSettled: (id) => settledCaIds.add(id),
      }).map((r) => r.clientOperationId),
      [pendingCa],
    );
    assert.equal(settledCaIds.has(settledCa), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
