import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Ajv from 'ajv';
import { renderItem, turnCompletedAt } from '../packages/codex-adapter/dist/runtime.js';
import { subagentHistoryMessages } from '../packages/codex-adapter/dist/subagents.js';

test('sidebar timestamps require a successful turn and prefer the turn end to its final reply', () => {
  const turn = {
    status: 'completed',
    items: [
      { type: 'agentMessage', id: 'first' },
      { type: 'agentMessage', id: 'last' },
    ],
    agentMessageCompletedAtMsById: { first: 1_766_640_000_000, last: 1_766_640_065_500 },
  };
  assert.equal(turnCompletedAt(turn), '2025-12-25T05:21:05.500Z');
  assert.equal(
    turnCompletedAt({ ...turn, completedAt: 1_766_640_120 }),
    '2025-12-25T05:22:00.000Z',
  );
  for (const status of ['failed', 'interrupted', 'inProgress', 'unknown'])
    assert.equal(turnCompletedAt({ ...turn, status }), undefined);
  assert.equal(
    turnCompletedAt({ ...turn, agentMessageCompletedAtMsById: { first: 1_766_640_000_000 } }),
    undefined,
  );
  assert.equal(turnCompletedAt({ status: 'completed', completedAt: Number.MAX_VALUE }), undefined);
  assert.equal(turnCompletedAt({ status: 'completed', updatedAt: 1_766_640_120 }), undefined);
});

test('Codex renderItem extracts normalized ISO createdAt from item timestamps', () => {
  const reply = renderItem({
    id: 'msg-1',
    type: 'agentMessage',
    text: 'done',
    startedAtMs: 1_766_640_000_000,
    completedAtMs: 1_766_640_065_500,
  });
  assert.equal(reply.createdAt, '2025-12-25T05:21:05.500Z');

  const user = renderItem({
    id: 'user-1',
    type: 'userMessage',
    content: [{ type: 'text', text: 'hello' }],
    startedAtMs: 1_766_640_000_000,
    completedAtMs: 1_766_640_001_000,
  });
  assert.equal(user.createdAt, '2025-12-25T05:20:00.000Z');

  const fromTurnSeconds = renderItem({
    id: 'msg-2',
    type: 'agentMessage',
    text: 'from turn seconds',
    completedAt: 1_766_640_065,
  });
  assert.equal(fromTurnSeconds.createdAt, '2025-12-25T05:21:05.000Z');

  const legacyWithoutTimestamp = renderItem({
    id: 'msg-legacy',
    type: 'agentMessage',
    text: 'legacy',
  });
  assert.equal('createdAt' in legacyWithoutTimestamp, false);
});

test('Codex subagentHistoryMessages propagates turn and agentMessageCompletedAtMsById timestamps', () => {
  const messages = subagentHistoryMessages([
    {
      turnId: 'turn-1',
      status: 'completed',
      startedAt: 1_766_640_000,
      completedAt: 1_766_640_120,
      agentMessageCompletedAtMsById: {
        'reply-1': 1_766_640_115_250,
      },
      items: [
        { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'go' }] },
        { id: 'reply-1', type: 'agentMessage', text: 'finished' },
      ],
    },
  ]);
  assert.equal(messages[0].createdAt, '2025-12-25T05:20:00.000Z');
  assert.equal(messages[1].createdAt, '2025-12-25T05:21:55.250Z');
});

test('Codex HTTP message schema accepts optional string, null, or omitted createdAt', () => {
  const schema = JSON.parse(
    readFileSync('packages/protocol/schemas/codex-mobile-http-v1.schema.json', 'utf8'),
  );
  const ajv = new Ajv({ allErrors: true, strictKeywords: true });
  ajv.addSchema(schema);
  const validate = ajv.getSchema(`${schema.$id}#/definitions/message`);
  assert.ok(validate);
  assert.equal(validate({ id: 'm1', role: 'assistant', text: 'hi' }), true);
  assert.equal(validate({ id: 'm2', role: 'assistant', text: 'hi', createdAt: null }), true);
  assert.equal(
    validate({ id: 'm3', role: 'assistant', text: 'hi', createdAt: '2026-12-25T05:38:47Z' }),
    true,
  );
  assert.equal(validate({ id: 'm4', role: 'assistant', text: 'hi', createdAt: 12345 }), false);
});
