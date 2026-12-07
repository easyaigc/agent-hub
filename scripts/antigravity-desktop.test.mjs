import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';
import {
  localBinding,
  operationPath,
  putObject,
  prompt,
  commands,
} from '../apps/host-agent/dist/antigravity/bridge.js';
import { makePrivateDirectorySync } from '../packages/codex-adapter/dist/index.js';

test('a lost Antigravity POST response is recovered by the original ID after restart', async () => {
  const root = join(tmpdir(), 'agent-hub-antigravity-test-' + randomUUID());
  makePrivateDirectorySync(root);
  const dataRoot = join(root, 'antigravity');
  const conversationId = randomUUID();
  const operationId = randomUUID();
  const workspace = join(root, 'workspace');
  const directory = join(root, 'state');
  const config = join(root, 'binding.json');
  const reports = [];
  const publisher = {
    hasSubscribers: true,
    observe(events) {
      for (const event of events) reports.push(event);
    },
  };
  const parent = {
    agentId: 'codex',
    hostId: 'host-test',
    workspaceId: 'workspace',
    runtimeId: 'runtime',
  };
  let bridge;
  let server;

  const waitFor = async (predicate) => {
    for (let i = 0; i < 25; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    assert.fail('Timed out waiting for Antigravity test event');
  };
  async function start() {
    bridge = antigravityDesktop(config, parent, publisher);
    server = createServer((req, res) => {
      void (async () => {
        try {
          const url = new URL(req.url, 'http://localhost');
          const value = await bridge.respond(req, url, async (input) => {
            const chunks = [];
            for await (const part of input) chunks.push(part);
            return Buffer.concat(chunks);
          });
          if (req.headers['x-test-drop'] === '1') {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        } catch (error) {
          res.writeHead(error.status ?? 500).end(error.message);
        }
      })();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return new URL('/v1/antigravity?hostId=host-test', `http://127.0.0.1:${server.address().port}`);
  }
  async function stop() {
    bridge?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      server = undefined;
    }
  }

  try {
    putObject(config, { conversationId, workspace, dataRoot, directory });
    makePrivateDirectorySync(workspace);
    const binding = localBinding(config);
    putObject(join(directory, 'heartbeat.json'), { conversationId, startedAt: Date.now() });
    putObject(join(directory, 'observation.json'), { phase: 'idle', observedAt: Date.now() });
    let url = await start();
    const { target } = await (await fetch(url)).json();
    const original = {
      version: 1,
      hostId: parent.hostId,
      target,
      conversationId,
      operationId,
      text: 'Original message',
    };
    await assert.rejects(
      new Promise((resolve, reject) => {
        const wire = request(url, { method: 'POST', headers: { 'x-test-drop': '1' } }, resolve);
        wire.on('error', reject);
        wire.end(JSON.stringify(original));
      }),
    );
    const command = commands(binding)[0];
    assert.equal(command.operationId, operationId);
    const operation = operationPath(binding, operationId);
    mkdirSync(join(operation, 'claim'));
    putObject(join(operation, 'dispatch.json'), { ok: true });
    await stop();

    url = await start();
    const query = new URL(url);
    query.searchParams.set('operationId', operationId);
    const before = await (await fetch(query)).json();
    assert.equal(before.operations[0].state, 'submitting');
    const retry = await fetch(url, { method: 'POST', body: JSON.stringify(original) });
    assert.equal((await retry.json()).acceptedAt, command.acceptedAt);
    assert.equal(commands(binding).length, 1);
    assert.equal(
      (
        await fetch(url, {
          method: 'POST',
          body: JSON.stringify({ ...original, text: 'Different' }),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await fetch(url, {
          method: 'POST',
          body: JSON.stringify({ ...original, conversationId: randomUUID() }),
        })
      ).status,
      409,
    );

    const logs = join(dataRoot, 'brain', conversationId, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    const transcriptPath = join(logs, 'transcript_full.jsonl');
    writeFileSync(
      transcriptPath,
      [
        { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: prompt(command) },
        { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Exactly one reply' },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
    const hook = (id) =>
      spawnSync(process.execPath, ['apps/host-agent/dist/antigravity/hook-entry.js', config], {
        input: JSON.stringify({
          conversationId: id,
          workspacePaths: [workspace],
          transcriptPath,
          hookEventName: 'Stop',
          fullyIdle: true,
          terminationReason: 'NO_TOOL_CALL',
        }),
        encoding: 'utf8',
        windowsHide: true,
      });
    assert.equal(hook(randomUUID()).status, 0);
    assert.equal((await (await fetch(query)).json()).operations[0].state, 'submitting');
    assert.equal(hook(conversationId).stdout, '{"decision":"stop"}');
    const after = await (await fetch(query)).json();
    assert.equal(after.operations[0].state, 'completed');
    assert.equal(after.operations[0].completion.reply, 'Exactly one reply');
    await waitFor(() => reports.length === 1);
    assert.equal(reports[0].operationId, operationId);
    assert.equal(reports[0].kind, 'completed');
    assert.equal(reports[0].runId, 'antigravity-' + operationId);
    assert.equal(reports[0].threadId, undefined);
    await stop();
    await start();
    await new Promise((resolve) => setTimeout(resolve, 1650));
    assert.equal(reports.length, 1);
  } finally {
    await stop();
    // The test owns only the exact UUID-named root it created, always under the OS temp root.
    const owned = relative(resolve(tmpdir()), resolve(root));
    assert.match(owned, /^agent-hub-antigravity-test-[a-f0-9-]{36}$/);
    rmSync(root, { recursive: true, force: true });
  }
});
