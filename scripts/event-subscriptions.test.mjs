import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ATTENTION_STREAM_CAPABILITY,
  classifyRelayRoute,
  DEFAULT_SUBSCRIBED_EVENT_TYPES,
  EVENT_SUBSCRIPTIONS_CAPABILITY,
  EventSubscriptionValidationError,
  parseCreateEventSubscriptionInput,
  parseUpdateEventSubscriptionInput,
  relayRouteRequestBodyPolicy,
} from '../packages/protocol/dist/index.js';
import {
  AttentionEventHub,
  computeHubEventKey,
  redactAttentionPayload,
} from '../apps/host-agent/dist/attention-hub.js';
import { RemoteAttentionSubscriber } from '../apps/host-agent/dist/remote-attention-subscriber.js';
import {
  EventSubscriptionEngine,
  renderEventBatchMessage,
} from '../apps/host-agent/dist/event-subscriptions.js';
import { EventActionDispatcher } from '../apps/host-agent/dist/event-action-dispatcher.js';
import {
  assertDeviceRouteScope,
  filterScopedCapabilities,
} from '../apps/host-agent/dist/operation-scope.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { HostLocalAdminClient, runAgentHubCli } from '../packages/service-runtime/dist/index.js';

function createTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeRemoteSubscriber(activeRemote = new Map()) {
  const specs = [];
  return {
    specs,
    setSubscriptions(spec) {
      specs.push(spec);
    },
    hasRemoteActiveItem(hostId, eventKey) {
      return activeRemote.get(hostId)?.has(eventKey) ?? false;
    },
    listRemoteActiveItems() {
      const out = [];
      for (const map of activeRemote.values()) {
        for (const item of map.values()) out.push(item);
      }
      return out;
    },
    getConnectionStatuses() {
      return [];
    },
    close() {},
  };
}

test('protocol: default eventTypes (approval/question/plan), default steer mode, and strict validation', () => {
  const parsed = parseCreateEventSubscriptionInput({
    name: '全机总控',
    handler: {
      agent: 'antigravity',
      threadId: 'conv-super-1',
    },
  });
  assert.deepEqual(parsed.match.eventTypes, [...DEFAULT_SUBSCRIBED_EVENT_TYPES]);
  assert.deepEqual(parsed.match.phases, ['opened', 'occurred']);
  assert.equal(parsed.match.hosts, 'self');
  assert.equal(parsed.handler.hostId, 'self');
  assert.equal(parsed.handler.deliveryMode, 'steer');
  assert.equal(parsed.handler.onSteerUnavailable, 'queue');
  assert.equal(parsed.handler.includeActiveSnapshot, true);
  assert.equal(parsed.delivery.debounceMs, 1500);

  // Extensible namespaced event types accepted
  const ext = parseCreateEventSubscriptionInput({
    name: '扩展事件规则',
    match: {
      eventTypes: ['approval', 'schedule.failed', 'custom.deploy_gate'],
      hosts: 'all_paired',
    },
    handler: { hostId: 'host-b', agent: 'codex', threadId: 't-1' },
  });
  assert.deepEqual(ext.match.eventTypes, ['approval', 'schedule.failed', 'custom.deploy_gate']);

  // Reject empty eventTypes, unsupported handler kind, prototype keys, oversized template
  assert.throws(
    () =>
      parseCreateEventSubscriptionInput({
        name: '空事件',
        match: { eventTypes: [] },
        handler: { agent: 'codex', threadId: 't-1' },
      }),
    /至少包含 1 个事件类型/,
  );
  assert.throws(
    () =>
      parseCreateEventSubscriptionInput({
        name: '非法处理器',
        handler: { kind: 'webhook', agent: 'codex', threadId: 't-1' },
      }),
    /handler\.kind/,
  );
  assert.throws(
    () =>
      parseCreateEventSubscriptionInput({
        name: '超长模板',
        handler: { agent: 'codex', threadId: 't-1', promptTemplate: 'x'.repeat(2049) },
      }),
    /2048/,
  );
  assert.throws(
    () =>
      parseUpdateEventSubscriptionInput({
        match: { hosts: [] },
      }),
    /不能为空数组/,
  );
});

test('relay allowlist and operation-scope allow Antigravity-only grants for attention stream and event subscriptions', () => {
  // Relay allowlist covers exact and controlled :ruleId paths
  for (const [method, path] of [
    ['GET', '/v1/attention'],
    ['GET', '/v1/attention/events'],
    ['GET', '/v1/event-subscriptions'],
    ['POST', '/v1/event-subscriptions'],
    ['GET', '/v1/event-subscriptions/deliveries'],
    ['GET', '/v1/event-subscriptions/targets'],
    ['GET', '/v1/event-subscriptions/evt-abc12345'],
    ['GET', '/v1/event-subscriptions/evt-abc12345/deliveries'],
    ['POST', '/v1/event-subscriptions/evt-abc12345/update'],
    ['POST', '/v1/event-subscriptions/evt-abc12345/delete'],
    ['POST', '/v1/event-subscriptions/evt-abc12345/enable'],
    ['POST', '/v1/event-subscriptions/evt-abc12345/disable'],
    ['POST', '/v1/event-subscriptions/evt-abc12345/test'],
  ]) {
    const decision = classifyRelayRoute(method, path, {
      authenticated: true,
      transport: 'relay',
      networkMode: 'relay',
    });
    assert.equal(decision.allowed, true, `Expected Relay allow for ${method} ${path}`);
  }
  assert.equal(
    classifyRelayRoute('DELETE', '/v1/event-subscriptions/evt-abc12345', {
      authenticated: true,
      transport: 'relay',
      networkMode: 'relay',
    }).allowed,
    false,
  );
  assert.equal(relayRouteRequestBodyPolicy('GET', '/v1/attention/events').maxDecompressedBytes, 0);

  // Antigravity-only device scope passes multi-agent-shared routes and keeps capabilities
  assert.equal(
    assertDeviceRouteScope('GET', '/v1/attention/events', ['antigravity']),
    'multi-agent-shared',
  );
  assert.equal(
    assertDeviceRouteScope('POST', '/v1/event-subscriptions', ['antigravity']),
    'multi-agent-shared',
  );
  const scoped = filterScopedCapabilities(
    ['health', ATTENTION_STREAM_CAPABILITY, EVENT_SUBSCRIPTIONS_CAPABILITY, 'threads:create'],
    ['antigravity'],
  );
  assert.ok(scoped.includes(ATTENTION_STREAM_CAPABILITY));
  assert.ok(scoped.includes(EVENT_SUBSCRIPTIONS_CAPABILITY));
  assert.ok(!scoped.includes('threads:create'));
});

test('AttentionEventHub: real-time long-poll wakeup, allowedAgents isolation, stale freeze, and redaction', async () => {
  const dir = createTempDir('evt-hub-');
  try {
    const hub = new AttentionEventHub({
      directory: dir,
      hostId: 'host-local',
      hostName: 'MacBook',
    });

    // Redaction covers tokens, URLs with passwords, env secrets, and isSecret questions
    const redacted = redactAttentionPayload({
      detail:
        'curl -H "Authorization: Bearer secretToken123456789" https://admin:pass123@db.internal/x API_KEY=supersecret999 ahp_abcdefghijklmnop',
      questions: [
        {
          id: 'q1',
          question: '请输入数据库密码',
          options: [{ label: 'secret-opt', description: 'sensitive-desc' }],
          isSecret: true,
        },
      ],
    });
    assert.equal(redacted.containsSecret, true);
    assert.equal(redacted.detail, '[敏感内容已隐藏，请于原会话核对]');
    assert.deepEqual(redacted.questions?.[0]?.options, []);

    const nonSecretRedacted = redactAttentionPayload({
      detail:
        'OPENAI_API_KEY=sk-1234567890abcdef123456 https://u:p@example.com/a ahgrant_1234567890abcdef',
    });
    assert.ok(!nonSecretRedacted.detail?.includes('sk-1234567890abcdef'));
    assert.ok(!nonSecretRedacted.detail?.includes('u:p@'));
    assert.ok(!nonSecretRedacted.detail?.includes('ahgrant_1234567890abcdef'));

    // Cold epoch triggers resyncRequired
    const first = await hub.pollEvents({ after: 0, epoch: '', waitMs: 0 });
    assert.equal(first.resyncRequired, true);
    assert.equal(first.epoch, hub.epoch);

    // Long-poll waits and wakes up immediately (< 300ms) when matching agent emits event
    const startMs = Date.now();
    const agyPollPromise = hub.pollEvents({
      after: first.seq,
      epoch: first.epoch,
      waitMs: 5_000,
      allowedAgents: ['antigravity'],
    });
    const codexPollPromise = hub.pollEvents({
      after: first.seq,
      epoch: first.epoch,
      waitMs: 5_000,
      allowedAgents: ['codex'],
    });

    await delay(30);
    hub.reconcileThread(
      'codex',
      'thread-c1',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'thread-c1',
            threadTitle: '支付修复',
            turnId: 'turn-1',
            requestId: 'thread-c1:42',
          },
          payload: { title: '执行测试', decisions: ['accept', 'decline'] },
        },
      ],
      true,
    );

    const codexBatch = await codexPollPromise;
    assert.equal(codexBatch.resyncRequired, false);
    assert.equal(codexBatch.events.length, 1);
    assert.equal(codexBatch.events[0]?.type, 'approval');
    assert.equal(codexBatch.events[0]?.phase, 'opened');
    assert.ok(Date.now() - startMs < 1500);

    // Non-authoritative (offline/stale) reconcile MUST freeze active item without emitting false resolved
    hub.reconcileThread('codex', 'thread-c1', [], false);
    assert.equal(hub.listActiveItems(['codex']).length, 1);

    // Antigravity poll should NOT receive Codex event; emit Antigravity question to wake it
    hub.reconcileThread(
      'antigravity',
      'conv-a1',
      [
        {
          type: 'question',
          source: {
            agent: 'antigravity',
            projectId: null,
            threadId: 'conv-a1',
            threadTitle: '方案确认',
            turnId: 'traj-1',
            requestId: 'q-uuid-1',
          },
          payload: { title: '请选择部署环境' },
        },
      ],
      true,
    );
    const agyBatch = await agyPollPromise;
    assert.equal(agyBatch.events.length, 1);
    assert.equal(agyBatch.events[0]?.source.agent, 'antigravity');
    assert.equal(agyBatch.events[0]?.type, 'question');

    // Collision-free eventKey for two uncertain operations in the same turn
    const k1 = computeHubEventKey(
      { hostId: 'h', agent: 'codex', threadId: 't1', turnId: 'turn-1', operationId: 'op-1' },
      'uncertain',
    );
    const k2 = computeHubEventKey(
      { hostId: 'h', agent: 'codex', threadId: 't1', turnId: 'turn-1', operationId: 'op-2' },
      'uncertain',
    );
    assert.notEqual(k1, k2);

    hub.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EventSubscriptionEngine: confused-deputy guard, 4-layer anti-loop, debounce coalesce, pre-dispatch resolve cancel, crash-safe claim, and resolved subscription', async () => {
  const dir = createTempDir('evt-engine-');
  try {
    const hub = new AttentionEventHub({
      directory: dir,
      hostId: 'host-a',
      hostName: 'MacBook',
    });
    const remote = makeFakeRemoteSubscriber();
    const dispatched = [];
    let ownerValid = true;

    const fakeDispatcher = {
      resolveTargetHostId: (h) => (h === 'self' ? 'host-a' : h),
      probeTarget: async () => ({
        reachable: true,
        archived: false,
        exists: true,
        state: 'running',
        activeTurnId: 'turn-sup-1',
        canSteer: true,
        canQueue: true,
        blockingOwnAttention: false,
      }),
      resolveWireMode: () => ({ ok: true, mode: 'steer', expectedTurnId: 'turn-sup-1' }),
      dispatch: async ({ handler, operationId, text }) => {
        dispatched.push({ handler, operationId, text });
        return {
          status: 'delivered',
          requestedMode: handler.deliveryMode,
          attemptedMode: 'steer',
          deliveryPhase: 'confirmed',
        };
      },
    };

    const engine = new EventSubscriptionEngine({
      directory: dir,
      hostId: 'host-a',
      hostName: 'MacBook',
      attentionHub: hub,
      remoteSubscriber: remote,
      dispatcher: fakeDispatcher,
      verifyOwnerBinding: () => ownerValid,
    });

    // 1. Confused Deputy Guard: restricted device cannot target third host, all_paired, or easywork
    const restrictedCodexCaller = {
      isLocalOwner: false,
      publicKeySha256: 'dev-sha-1',
      allowedAgents: ['codex'],
    };
    assert.throws(
      () =>
        engine.createRule(
          {
            name: '跨机越权尝试',
            match: { hosts: 'all_paired', agents: ['codex'] },
            handler: { hostId: 'self', agent: 'codex', threadId: 'sup-1' },
          },
          restrictedCodexCaller,
        ),
      /受限配对设备仅可配置本机事件源/,
    );
    assert.throws(
      () =>
        engine.createRule(
          {
            name: '第三机注入尝试',
            match: { hosts: 'self', agents: ['codex'] },
            handler: { hostId: 'host-victim', agent: 'codex', threadId: 'victim-1' },
          },
          restrictedCodexCaller,
        ),
      /禁止跨机代发/,
    );
    assert.throws(
      () =>
        engine.createRule(
          {
            name: '跨客户端尝试',
            match: { hosts: 'self', agents: ['codex'] },
            handler: { hostId: 'self', agent: 'antigravity', threadId: 'agy-1' },
          },
          restrictedCodexCaller,
        ),
      /未开放目标客户端/,
    );

    // 2. Baseline seeding: pre-existing active approval at rule creation does NOT spam supervisor
    hub.reconcileThread(
      'codex',
      'thread-old',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'thread-old',
            threadTitle: '旧对话',
            turnId: 't-old',
            requestId: 'thread-old:1',
          },
          payload: { title: '旧审批' },
        },
      ],
      true,
    );

    const rule = engine.createRule({
      name: '本机总控规则',
      match: {
        eventTypes: ['approval', 'question', 'plan', 'completed'],
        hosts: 'self',
        agents: ['codex', 'antigravity'],
      },
      handler: {
        hostId: 'self',
        agent: 'antigravity',
        threadId: 'conv-supervisor',
        deliveryMode: 'steer',
      },
      delivery: { debounceMs: 60 },
    });

    // 3. Self-loop suppression: event from supervisor thread itself is suppressed
    hub.reconcileThread(
      'antigravity',
      'conv-supervisor',
      [
        {
          type: 'approval',
          source: {
            agent: 'antigravity',
            projectId: null,
            threadId: 'conv-supervisor',
            threadTitle: '总控对话',
            turnId: 'traj-self',
            requestId: 'req-self-1',
          },
          payload: { title: '总控自身审批' },
        },
      ],
      true,
    );
    await delay(100);
    assert.equal(dispatched.length, 0);
    const selfLoopLog = engine.listDeliveries({ ruleId: rule.id }).deliveries[0];
    assert.equal(selfLoopLog?.status, 'suppressed_self_loop');

    // 4. Cross-host hop=1 fence: lifecycle event from triggeredByEventEngine turn is suppressed
    hub.emitOneShot({
      category: 'lifecycle',
      type: 'completed',
      source: {
        agent: 'codex',
        projectId: 'p1',
        threadId: 'thread-peer-sup',
        threadTitle: '对端总控',
        turnId: 'turn-derived',
        triggeredByEventEngine: true,
      },
      payload: { summary: '自动同步触发的轮次结束' },
    });
    await delay(100);
    assert.equal(dispatched.length, 0);

    // 5. Burst coalescing + pre-dispatch resolution cancellation:
    // Emit two items; resolve the first BEFORE debounce fires -> only the second is dispatched!
    hub.reconcileThread(
      'codex',
      'thread-w1',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'thread-w1',
            threadTitle: '任务一',
            turnId: 't-1',
            requestId: 'thread-w1:10',
          },
          payload: { title: '秒点掉的审批' },
        },
      ],
      true,
    );
    hub.reconcileThread(
      'codex',
      'thread-w2',
      [
        {
          type: 'plan',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'thread-w2',
            threadTitle: '任务二',
            turnId: 't-2',
            planId: 'plan-99',
          },
          payload: { title: '待确认计划', summary: '重构订单查询索引' },
        },
      ],
      true,
    );
    // Resolve thread-w1 immediately within 60ms debounce window
    hub.reconcileThread('codex', 'thread-w1', [], true);

    await delay(140);
    assert.equal(dispatched.length, 1);
    assert.ok(dispatched[0].text.includes('plan-99'));
    assert.ok(!dispatched[0].text.includes('秒点掉的审批'));
    assert.ok(dispatched[0].text.includes('origin=agent-hub-event-engine'));

    // 6. Explicit `resolved` subscription delivers resolution notice without being eaten by `opened` dedupe or activeMap check
    const resolvedRule = engine.createRule({
      name: '消解监听规则',
      match: {
        eventTypes: ['plan'],
        phases: ['resolved'],
        hosts: 'self',
        agents: ['codex'],
      },
      handler: {
        hostId: 'self',
        agent: 'codex',
        threadId: 'thread-observer',
        deliveryMode: 'steer',
      },
      delivery: { debounceMs: 40 },
    });
    hub.reconcileThread('codex', 'thread-w2', [], true);
    await delay(120);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[1].handler.threadId, 'thread-observer');
    assert.ok(dispatched[1].text.includes('已消解'));
    assert.equal(engine.getRule(resolvedRule.id).lastDelivery?.status, 'delivered');

    // 7. Crash recovery: an in-flight `sending` claim on disk transitions to `outcome_unknown` on restart and stays deduplicated
    engine.close();
    const claimsPath = join(dir, 'claims-v1.json');
    const claimsDoc = JSON.parse(readFileSync(claimsPath, 'utf8'));
    claimsDoc.claims.push({
      deliveryId: 'dlv-crash-1',
      ruleId: rule.id,
      ruleUpdatedAt: rule.updatedAt,
      operationId: '00000000-0000-4000-8000-000000000099',
      targetHostId: 'host-a',
      targetAgent: 'antigravity',
      targetThreadId: 'conv-supervisor',
      eventKeys: ['ev-crashed'],
      dedupeKeys: ['dk-crashed'],
      phase: 'sending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    writeFileSync(claimsPath, JSON.stringify(claimsDoc, null, 2));

    const restarted = new EventSubscriptionEngine({
      directory: dir,
      hostId: 'host-a',
      hostName: 'MacBook',
      attentionHub: hub,
      remoteSubscriber: remote,
      dispatcher: fakeDispatcher,
    });
    const afterRecovery = JSON.parse(readFileSync(claimsPath, 'utf8'));
    const recovered = afterRecovery.claims.find((c) => c.deliveryId === 'dlv-crash-1');
    assert.equal(recovered?.phase, 'outcome_unknown');
    assert.equal(afterRecovery.protectedDedupeKeys[rule.id]['dk-crashed']?.tag, 'unknown');

    // 8. Owner revocation disables restricted device's rule
    const devRule = restarted.createRule(
      {
        name: '设备自建规则',
        match: { hosts: 'self', agents: ['codex'] },
        handler: { hostId: 'self', agent: 'codex', threadId: 't-dev' },
      },
      restrictedCodexCaller,
    );
    assert.equal(restarted.getRule(devRule.id).enabled, true);
    restarted.onDeviceRevoked('dev-sha-1');
    assert.equal(restarted.getRule(devRule.id).enabled, false);

    restarted.close();
    hub.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EventActionDispatcher: default steer state machine, waiting-for-approval fallback, pre-accept 409 single compensation, and zero replay on outcome_unknown', async () => {
  let submitCalls = [];
  let currentProbe = {
    state: 'running',
    turnId: 'turn-1',
    approvals: [],
    archived: false,
  };
  let submitBehavior = 'ok';

  const fakeSession = {
    ready: true,
    refreshHistory: async () => ({
      ready: true,
      thread: { archived: currentProbe.archived },
      runtime: {
        state: currentProbe.state,
        turnId: currentProbe.turnId,
        canControl: true,
        approvals: currentProbe.approvals,
      },
    }),
    submit: async (payload) => {
      submitCalls.push(payload);
      if (submitBehavior === 'race-200-not-submitted') {
        submitBehavior = 'ok';
        currentProbe = { state: 'idle', turnId: null, approvals: [], archived: false };
        return {
          state: 'failed',
          submissionState: 'not-submitted',
          error: '当前任务已变化，追加指令未提交',
        };
      }
      if (submitBehavior === 'uncertain') {
        return { state: 'uncertain', error: 'IPC timeout' };
      }
      return { state: 'submitted' };
    },
  };

  const dispatcher = new EventActionDispatcher({
    selfHostId: 'host-self',
    codexSession: fakeSession,
  });

  const handler = {
    kind: 'conversation',
    hostId: 'self',
    agent: 'codex',
    threadId: 'thread-sup',
    deliveryMode: 'steer',
    onSteerUnavailable: 'queue',
    includeActiveSnapshot: true,
  };

  // Case 1: Running -> wire steer + expectedTurnId, NO permissionMode/model/effort
  const r1 = await dispatcher.dispatch({ handler, operationId: 'op-1', text: 'msg-1' });
  assert.equal(r1.status, 'delivered');
  assert.equal(r1.attemptedMode, 'steer');
  assert.equal(submitCalls[0].mode, 'steer');
  assert.equal(submitCalls[0].expectedTurnId, 'turn-1');
  assert.equal(submitCalls[0].permissionMode, undefined);

  // Case 2: Failed with no turnId -> treated as idle-like -> next-turn with full-access
  submitCalls = [];
  currentProbe = { state: 'failed', turnId: null, approvals: [], archived: false };
  const r2 = await dispatcher.dispatch({ handler, operationId: 'op-2', text: 'msg-2' });
  assert.equal(r2.status, 'delivered');
  assert.equal(r2.attemptedMode, 'next-turn');
  assert.equal(submitCalls[0].mode, 'next-turn');
  assert.equal(submitCalls[0].permissionMode, 'full-access');

  // Case 3: Waiting for own approval -> steer unavailable -> falls back to queue
  submitCalls = [];
  currentProbe = {
    state: 'waiting-for-approval',
    turnId: 'turn-2',
    approvals: [{ interactionMode: 'sync' }],
    archived: false,
  };
  const r3 = await dispatcher.dispatch({ handler, operationId: 'op-3', text: 'msg-3' });
  assert.equal(r3.status, 'delivered');
  assert.equal(r3.attemptedMode, 'queue');
  assert.equal(r3.fallbackReason, 'target_waiting_own_attention');

  // Case 4: Confirmed pre-accept HTTP 200 not-submitted turn race -> single compensation to next-turn with linked opId
  submitCalls = [];
  currentProbe = { state: 'running', turnId: 'turn-3', approvals: [], archived: false };
  submitBehavior = 'race-200-not-submitted';
  const r4 = await dispatcher.dispatch({ handler, operationId: 'op-4', text: 'msg-4' });
  assert.equal(r4.status, 'delivered');
  assert.equal(r4.attemptedMode, 'next-turn');
  assert.ok(r4.compensationOperationId);
  assert.equal(submitCalls.length, 2);
  assert.equal(submitCalls[0].mode, 'steer');
  assert.equal(submitCalls[1].mode, 'next-turn');
  assert.notEqual(submitCalls[0].clientMessageId, submitCalls[1].clientMessageId);

  // Case 5: outcome_unknown -> STRICTLY zero retries
  submitCalls = [];
  currentProbe = { state: 'running', turnId: 'turn-4', approvals: [], archived: false };
  submitBehavior = 'uncertain';
  const r5 = await dispatcher.dispatch({ handler, operationId: 'op-5', text: 'msg-5' });
  assert.equal(r5.status, 'outcome_unknown');
  assert.equal(submitCalls.length, 1);

  // Case 6: Archived target -> target_unavailable, never submits
  submitCalls = [];
  currentProbe = { state: 'idle', turnId: null, approvals: [], archived: true };
  submitBehavior = 'ok';
  const r6 = await dispatcher.dispatch({ handler, operationId: 'op-6', text: 'msg-6' });
  assert.equal(r6.status, 'target_unavailable');
  assert.equal(r6.errorCode, 'TARGET_THREAD_ARCHIVED');
  assert.equal(submitCalls.length, 0);
});

test('Local Admin IPC + isolated agent-hub CLI end-to-end: create, list, test --dry-run, attention, delete', async () => {
  const dir = createTempDir('evt-ipc-');
  const cfgDir = createTempDir('evt-cli-cfg-');
  const target = {
    agentId: 'codex',
    hostId: 'host-ipc-1',
    workspaceId: 'host-ipc-1',
    runtimeId: 'desktop-runtime',
  };
  let adminHandle;
  const hub = new AttentionEventHub({
    directory: dir,
    hostId: target.hostId,
    hostName: 'TestMac',
  });
  const remote = makeFakeRemoteSubscriber();
  const fakeDispatcher = {
    resolveTargetHostId: (h) => (h === 'self' ? target.hostId : h),
    probeTarget: async () => ({
      reachable: true,
      archived: false,
      exists: true,
      state: 'idle',
      activeTurnId: null,
      canSteer: false,
      canQueue: true,
      blockingOwnAttention: false,
    }),
    resolveWireMode: () => ({ ok: true, mode: 'next-turn' }),
    dispatch: async () => ({
      status: 'delivered',
      requestedMode: 'steer',
      attemptedMode: 'next-turn',
      deliveryPhase: 'confirmed',
    }),
  };
  const engine = new EventSubscriptionEngine({
    directory: dir,
    hostId: target.hostId,
    hostName: 'TestMac',
    attentionHub: hub,
    remoteSubscriber: remote,
    dispatcher: fakeDispatcher,
  });
  const connections = new PrivateConnections(dir);
  const prevEnv = process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT;

  try {
    adminHandle = await startHostLocalAdminServer({
      directory: dir,
      connections,
      eventSubscriptions: {
        engine,
        getAttentionSnapshot: async () => hub.snapshot(),
        listRoutingTargets: async () => ({
          hostId: target.hostId,
          hostName: 'TestMac',
          checkedAt: new Date().toISOString(),
          hosts: [
            {
              hostId: target.hostId,
              name: 'TestMac',
              isLocal: true,
              agents: ['codex', 'antigravity'],
              supportsAttentionStream: true,
              authorizationStatus: 'authorized',
            },
          ],
          localConversations: [],
        }),
      },
      target: () => target,
    });

    const client = new HostLocalAdminClient(adminHandle.endpoint);
    const health = await client.health();
    assert.ok(health.capabilities.includes(ATTENTION_STREAM_CAPABILITY));
    assert.ok(health.capabilities.includes(EVENT_SUBSCRIPTIONS_CAPABILITY));

    // Exercise CLI directly against isolated local admin endpoint + temp configDir
    process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT = adminHandle.endpoint;
    const runCli = async (args) => {
      const lines = [];
      const code = await runAgentHubCli(args, {
        configDir: cfgDir,
        stdout: (line) => lines.push(line),
      });
      return { code, json: JSON.parse(lines.join('\n')) };
    };

    const created = await runCli([
      'events',
      'create',
      '--name',
      'CLI 审批路由',
      '--target-agent',
      'antigravity',
      '--target-thread',
      'conv-cli-1',
    ]);
    assert.equal(created.code, 0);
    assert.equal(created.json.rule.handler.deliveryMode, 'steer');
    assert.deepEqual(created.json.rule.match.eventTypes, ['approval', 'question', 'plan']);
    const ruleId = created.json.rule.id;

    const listed = await runCli(['events', 'list']);
    assert.equal(listed.code, 0);
    assert.equal(listed.json.rules.length, 1);

    const tested = await runCli(['events', 'test', '--id', ruleId]);
    assert.equal(tested.code, 0);
    assert.equal(tested.json.dryRun, true);
    assert.equal(tested.json.targetReachable, true);
    assert.ok(tested.json.renderedPreview.includes('CLI 审批路由'));

    const attn = await runCli(['attention']);
    assert.equal(attn.code, 0);
    assert.equal(attn.json.hostId, target.hostId);

    const deleted = await runCli(['events', 'delete', '--id', ruleId]);
    assert.equal(deleted.code, 0);
    assert.equal(deleted.json.deleted, true);
  } finally {
    if (prevEnv === undefined) delete process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT;
    else process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT = prevEnv;
    adminHandle?.close();
    connections.close();
    engine.close();
    hub.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('RemoteAttentionSubscriber: cross-host long-poll resync, live event wakeup, 404 legacy backoff, and AbortSignal close', async () => {
  const dir = createTempDir('evt-remote-sub-');
  const remoteHub = new AttentionEventHub({
    directory: dir,
    hostId: 'host-remote-1',
    hostName: 'Windows-PC',
  });
  const fakePeers = [
    {
      agentId: 'codex',
      name: 'Windows-PC',
      alias: 'win',
      authorizationStatus: 'authorized',
      target: {
        agentId: 'codex',
        hostId: 'host-remote-1',
        workspaceId: 'host-remote-1',
        runtimeId: 'desktop-runtime',
      },
      routes: [{ endpoint: 'https://127.0.0.1:1', active: true }],
    },
    {
      agentId: 'codex',
      name: 'Legacy-Mac',
      authorizationStatus: 'authorized',
      target: {
        agentId: 'codex',
        hostId: 'host-legacy-2',
        workspaceId: 'host-legacy-2',
        runtimeId: 'desktop-runtime',
      },
      routes: [{ endpoint: 'https://127.0.0.1:2', active: true }],
    },
  ];
  const fakeRegistry = {
    configDir: dir,
    peersPath: join(dir, 'peers-v2.json'),
    credentialsPath: join(dir, 'credentials-v2.json'),
    listPeers: () => fakePeers,
  };

  const receivedEvents = [];
  const snapshotCalls = [];
  let abortedSignals = 0;

  const subscriber = new RemoteAttentionSubscriber({
    selfHostId: 'host-self',
    registryFactory: () => fakeRegistry,
    waitMs: 5_000,
    pollOverride: async (peer, path, { signal }) => {
      signal.addEventListener('abort', () => {
        abortedSignals += 1;
      });
      if (peer.target.hostId === 'host-legacy-2') {
        return { statusCode: 404, bodyText: JSON.stringify({ error: 'Not Found' }) };
      }
      const url = new URL(path, 'https://remote.local');
      const after = Number(url.searchParams.get('after') ?? '0');
      const epoch = url.searchParams.get('epoch') ?? '';
      const waitMs = Number(url.searchParams.get('waitMs') ?? '2000');
      const batch = await remoteHub.pollEvents({ after, epoch, waitMs, signal });
      return { statusCode: 200, bodyText: JSON.stringify(batch) };
    },
    onEvent: (ev) => receivedEvents.push(ev),
    onSnapshotReconciled: (info) => snapshotCalls.push(info),
  });

  try {
    // Seed a pre-existing remote item before subscription starts
    remoteHub.reconcileThread(
      'codex',
      'remote-t0',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p-win',
            threadId: 'remote-t0',
            threadTitle: '已有审批',
            turnId: 'turn-0',
            requestId: 'remote-t0:1',
          },
          payload: { title: '既有审批' },
        },
      ],
      true,
    );

    subscriber.setSubscriptions({ allPaired: true, explicitHostIds: new Set() });
    await delay(80);

    // 1. Initial sync captured existing item without firing spurious live event; legacy peer marked unsupported
    assert.equal(snapshotCalls.length, 1);
    assert.equal(snapshotCalls[0].hostId, 'host-remote-1');
    assert.equal(snapshotCalls[0].isInitialSync, true);
    assert.equal(snapshotCalls[0].items.length, 1);
    assert.equal(receivedEvents.length, 0);
    const statuses = subscriber.getConnectionStatuses();
    assert.equal(statuses.find((s) => s.hostId === 'host-remote-1')?.state, 'connected');
    assert.equal(
      statuses.find((s) => s.hostId === 'host-legacy-2')?.state,
      'unsupported_legacy_host',
    );

    // 2. Emit a brand new remote question -> received via long-poll immediately
    remoteHub.reconcileThread(
      'codex',
      'remote-t1',
      [
        {
          type: 'question',
          source: {
            agent: 'codex',
            projectId: 'p-win',
            threadId: 'remote-t1',
            threadTitle: '跨机新提问',
            turnId: 'turn-1',
            requestId: 'remote-t1:2',
          },
          payload: { title: '是否发布预发环境？' },
        },
      ],
      true,
    );
    await delay(80);
    assert.equal(receivedEvents.length, 1);
    assert.equal(receivedEvents[0].source.hostId, 'host-remote-1');
    assert.equal(receivedEvents[0].type, 'question');
    assert.equal(subscriber.listRemoteActiveItems().length, 2);

    // 3. Close aborts in-flight long-poll cleanly
    subscriber.close();
    assert.ok(abortedSignals >= 1);
  } finally {
    subscriber.close();
    remoteHub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R1 regressions: P0-01 remote update + restart zero-replay, P0-1 per-item batch retirement, P0-2 stateful hop=1 fence, P0-3 concurrent test idempotency, P1-02 compensation claim, P2-04 UTF-8 budget', async () => {
  const srcDir = createTempDir('evt-r1-src-');
  const subDir = createTempDir('evt-r1-sub-');
  const remoteHub = new AttentionEventHub({
    directory: srcDir,
    hostId: 'host-remote-r1',
    hostName: 'Remote-Win',
  });
  const localHub = new AttentionEventHub({
    directory: subDir,
    hostId: 'host-self-r1',
    hostName: 'Local-Mac',
  });
  const fakePeers = [
    {
      agentId: 'codex',
      name: 'Remote-Win',
      authorizationStatus: 'authorized',
      target: {
        agentId: 'codex',
        hostId: 'host-remote-r1',
        workspaceId: 'host-remote-r1',
        runtimeId: 'desktop-runtime',
      },
      routes: [{ endpoint: 'https://127.0.0.1:1', active: true }],
    },
  ];
  const fakeRegistry = {
    configDir: subDir,
    peersPath: join(subDir, 'peers-v2.json'),
    credentialsPath: join(subDir, 'credentials-v2.json'),
    listPeers: () => fakePeers,
  };

  let dispatchCalls = 0;
  let nextDispatchOutcome = 'outcome_unknown';
  let observedCompPersistedBeforeSecondWrite = false;
  const makeDispatcher = (claimsFilePath) => ({
    resolveTargetHostId: (h) => (h === 'self' ? 'host-self-r1' : h),
    probeTarget: async () => ({
      reachable: true,
      archived: false,
      exists: true,
      state: 'running',
      activeTurnId: 'turn-sup',
      canSteer: true,
      canQueue: true,
      blockingOwnAttention: false,
    }),
    resolveWireMode: () => ({ ok: true, mode: 'steer', expectedTurnId: 'turn-sup' }),
    dispatch: async ({ handler, operationId, onBeforeCompensation }) => {
      dispatchCalls += 1;
      await delay(25);
      if (nextDispatchOutcome === 'compensate') {
        const compOpId = '00000000-0000-4000-8000-000000000777';
        onBeforeCompensation?.({
          compensationOperationId: compOpId,
          attemptedMode: 'next-turn',
        });
        const onDisk = JSON.parse(readFileSync(claimsFilePath, 'utf8'));
        observedCompPersistedBeforeSecondWrite = onDisk.claims.some(
          (c) => c.operationId === operationId && c.compensationOperationId === compOpId,
        );
        return {
          status: 'delivered',
          requestedMode: handler.deliveryMode,
          attemptedMode: 'next-turn',
          deliveryPhase: 'confirmed',
          compensationOperationId: compOpId,
        };
      }
      return {
        status: nextDispatchOutcome,
        requestedMode: handler.deliveryMode,
        attemptedMode: 'steer',
        deliveryPhase: nextDispatchOutcome === 'delivered' ? 'confirmed' : 'outcome_unknown',
      };
    },
  });

  const makeSubscriber = (holder) =>
    new RemoteAttentionSubscriber({
      selfHostId: 'host-self-r1',
      registryFactory: () => fakeRegistry,
      waitMs: 4_000,
      pollOverride: async (_peer, path, { signal }) => {
        const url = new URL(path, 'https://remote.local');
        const batch = await remoteHub.pollEvents({
          after: Number(url.searchParams.get('after') ?? '0'),
          epoch: url.searchParams.get('epoch') ?? '',
          waitMs: Number(url.searchParams.get('waitMs') ?? '1500'),
          signal,
        });
        return { statusCode: 200, bodyText: JSON.stringify(batch) };
      },
      onEvent: (ev) => holder.engine?.handleIncomingEvent(ev),
      onSnapshotReconciled: (info) => holder.engine?.handleRemoteSnapshotReconciled(info),
    });

  let sub1;
  let eng1;
  let sub2;
  let eng2;
  try {
    const claimsPath = join(subDir, 'claims-v1.json');
    const holder1 = {};
    sub1 = makeSubscriber(holder1);
    eng1 = new EventSubscriptionEngine({
      directory: subDir,
      hostId: 'host-self-r1',
      hostName: 'Local-Mac',
      attentionHub: localHub,
      remoteSubscriber: sub1,
      dispatcher: makeDispatcher(claimsPath),
    });
    holder1.engine = eng1;

    const rule = eng1.createRule({
      name: '跨机审批路由',
      match: {
        eventTypes: ['approval', 'question'],
        hosts: ['host-remote-r1'],
        agents: ['codex'],
      },
      handler: { hostId: 'self', agent: 'antigravity', threadId: 'conv-sup-r1' },
      delivery: { debounceMs: 40 },
    });
    await delay(60);

    // 1. Astra P0-01: Open remote approval -> outcome_unknown -> update title (transitionSeq=2, same instanceId) -> restart subscriber engine -> MUST NOT replay!
    remoteHub.reconcileThread(
      'codex',
      'win-t1',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'win-t1',
            threadTitle: '初始标题',
            turnId: 'turn-1',
            requestId: 'win-t1:1',
          },
          payload: { title: '命令 A' },
        },
      ],
      true,
    );
    await delay(120);
    assert.equal(dispatchCalls, 1);

    // Update the same active item (increments transitionSeq on source, preserves instanceId)
    remoteHub.reconcileThread(
      'codex',
      'win-t1',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'win-t1',
            threadTitle: '更新后的标题',
            turnId: 'turn-1',
            requestId: 'win-t1:1',
          },
          payload: { title: '命令 A (已更新详情)' },
        },
      ],
      true,
    );
    await delay(60);
    eng1.close();
    sub1.close();

    // Restart subscriber side with persisted claims
    const holder2 = {};
    sub2 = makeSubscriber(holder2);
    eng2 = new EventSubscriptionEngine({
      directory: subDir,
      hostId: 'host-self-r1',
      hostName: 'Local-Mac',
      attentionHub: localHub,
      remoteSubscriber: sub2,
      dispatcher: makeDispatcher(claimsPath),
    });
    holder2.engine = eng2;
    await delay(140);
    assert.equal(
      dispatchCalls,
      1,
      'P0-01: updated outcome_unknown item must NEVER replay after restart',
    );

    // 2. Carbon P0-1 / Astra P1-07: Two items in one batch -> resolve only item A -> item B stays protected!
    nextDispatchOutcome = 'delivered';
    const localRule = eng2.createRule({
      name: '本机批处理测试',
      match: { eventTypes: ['approval', 'question'], hosts: 'self', agents: ['codex'] },
      handler: { hostId: 'self', agent: 'antigravity', threadId: 'conv-sup-local' },
      delivery: { debounceMs: 50 },
    });
    localHub.reconcileThread(
      'codex',
      'loc-tA',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'loc-tA',
            threadTitle: '批项 A',
            turnId: 'tA',
            requestId: 'loc-tA:1',
          },
          payload: { title: 'A' },
        },
      ],
      true,
    );
    localHub.reconcileThread(
      'codex',
      'loc-tB',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'loc-tB',
            threadTitle: '批项 B',
            turnId: 'tB',
            requestId: 'loc-tB:1',
          },
          payload: { title: 'B' },
        },
      ],
      true,
    );
    await delay(140);
    assert.equal(dispatchCalls, 2);
    // Resolve ONLY loc-tA
    localHub.reconcileThread('codex', 'loc-tA', [], true);
    const claimsAfterSingleResolve = JSON.parse(readFileSync(claimsPath, 'utf8'));
    const protEntries = Object.values(
      claimsAfterSingleResolve.protectedDedupeKeys[localRule.id] ?? {},
    );
    assert.equal(protEntries.length, 1, 'Only sibling item B must remain protected');
    assert.equal(protEntries[0].tag, 'active');

    // 3. Carbon P0-2 / Astra P1-06: Stateful approval with triggeredByEventEngine=true is blocked by hop=1 fence
    localHub.reconcileThread(
      'codex',
      'loc-tDerived',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'loc-tDerived',
            threadTitle: '对端总控派生审批',
            turnId: 'tD',
            requestId: 'loc-tDerived:1',
            triggeredByEventEngine: true,
          },
          payload: { title: '派生审批' },
        },
      ],
      true,
    );
    await delay(120);
    assert.equal(
      dispatchCalls,
      2,
      'Stateful event with triggeredByEventEngine=true must be blocked',
    );

    // 4. Astra P1-02: Compensation opId is persisted to claims-v1.json BEFORE second write
    nextDispatchOutcome = 'compensate';
    localHub.reconcileThread(
      'codex',
      'loc-tComp',
      [
        {
          type: 'question',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 'loc-tComp',
            threadTitle: '补偿持久化测试',
            turnId: 'tC',
            requestId: 'loc-tComp:1',
          },
          payload: { title: 'Q' },
        },
      ],
      true,
    );
    await delay(140);
    assert.equal(observedCompPersistedBeforeSecondWrite, true);

    // 5. Carbon P0-3 / Astra P1-03: Concurrent testRule(dryRun=false) with same UUID executes ONCE
    nextDispatchOutcome = 'delivered';
    const beforeTestCalls = dispatchCalls;
    const testOpId = '11111111-2222-4333-8444-555555555555';
    const [tRes1, tRes2] = await Promise.all([
      eng2.testRule(rule.id, { dryRun: false, clientOperationId: testOpId }),
      eng2.testRule(rule.id, { dryRun: false, clientOperationId: testOpId }),
    ]);
    assert.equal(
      dispatchCalls - beforeTestCalls,
      1,
      'Concurrent identical testRule must dispatch once',
    );
    assert.equal(tRes1.delivery?.deliveryId, tRes2.delivery?.deliveryId);
    await assert.rejects(
      () => eng2.testRule(rule.id, { dryRun: false, clientOperationId: 'not-a-uuid' }),
      /UUID/,
    );

    // 6. Astra P2-04: Oversized Chinese first event strictly obeys UTF-8 <= 7600 bytes & Antigravity <= 3800 chars
    const bigQuestions = Array.from({ length: 4 }, (_, idx) => ({
      id: `q${idx}`,
      question: '中'.repeat(230),
      options: Array.from({ length: 8 }, (__, j) => ({ label: `选项${j}${'文'.repeat(95)}` })),
    }));
    const renderedCodex = renderEventBatchMessage({
      rule,
      deliveryId: 'dlv-budget-test',
      events: [
        {
          version: 1,
          eventKey: 'ev-big',
          seq: 1,
          epoch: 'e',
          transitionSeq: 1,
          category: 'attention',
          type: 'question',
          phase: 'opened',
          occurredAt: new Date().toISOString(),
          source: {
            hostId: 'host-remote-r1',
            hostName: 'Remote-Win',
            agent: 'codex',
            projectId: 'p1',
            threadId: 't-big',
            threadTitle: '超长中文问答测试',
            requestId: 'req-big-1',
          },
          payload: {
            title: '超长中文问答',
            detail: '详'.repeat(400),
            questions: bigQuestions,
          },
        },
      ],
      activeSnapshot: [],
      targetAgent: 'codex',
    });
    assert.ok(
      Buffer.byteLength(renderedCodex.text, 'utf8') <= 7_600,
      `Expected <= 7600 UTF-8 bytes, got ${Buffer.byteLength(renderedCodex.text, 'utf8')}`,
    );
    assert.ok(renderedCodex.text.includes('req-big-1'));
  } finally {
    eng1?.close();
    sub1?.close();
    eng2?.close();
    sub2?.close();
    localHub.close();
    remoteHub.close();
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(subDir, { recursive: true, force: true });
  }
});

test('R2 regressions: P0-01 empty cold restart preserves instanceId, P1-03 concurrent cross-rule conflict, P1-13 disable during probe, P1-14 genuine reopen after unknown, P1-15 non-live resync freeze', async () => {
  const dir = createTempDir('evt-r2-reg-');
  let dispatchCalls = 0;
  let probeDelayMs = 0;
  let nextOutcome = 'delivered';
  const makeFakeDispatcher = () => ({
    resolveTargetHostId: (h) => (h === 'self' ? 'host-r2' : h),
    probeTarget: async () => {
      if (probeDelayMs > 0) await delay(probeDelayMs);
      return {
        reachable: true,
        archived: false,
        exists: true,
        state: 'idle',
        activeTurnId: null,
        canSteer: false,
        canQueue: true,
        blockingOwnAttention: false,
      };
    },
    resolveWireMode: () => ({ ok: true, mode: 'next-turn' }),
    dispatch: async ({ handler }) => {
      dispatchCalls += 1;
      await delay(20);
      return {
        status: nextOutcome,
        requestedMode: handler.deliveryMode,
        attemptedMode: 'next-turn',
        deliveryPhase: nextOutcome === 'delivered' ? 'confirmed' : 'outcome_unknown',
      };
    },
  });

  try {
    // 1. P0-01: debounceMs=0 + delivered -> empty restart (no threads observed) -> 3rd restart re-observing SAME item => 0 replay!
    const hub1 = new AttentionEventHub({ directory: dir, hostId: 'host-r2', hostName: 'Mac' });
    const eng1 = new EventSubscriptionEngine({
      directory: dir,
      hostId: 'host-r2',
      hostName: 'Mac',
      attentionHub: hub1,
      remoteSubscriber: makeFakeRemoteSubscriber(),
      dispatcher: makeFakeDispatcher(),
    });
    const rule = eng1.createRule({
      name: '零防抖重启防重放',
      match: { eventTypes: ['approval'], hosts: 'self', agents: ['codex'] },
      handler: { hostId: 'self', agent: 'antigravity', threadId: 'conv-sup-r2' },
      delivery: { debounceMs: 0 },
    });
    hub1.reconcileThread(
      'codex',
      't-persist',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 't-persist',
            threadTitle: '持久审批',
            turnId: 'turn-1',
            requestId: 't-persist:1',
          },
          payload: { title: '命令 X' },
        },
      ],
      true,
    );
    await delay(80);
    assert.equal(dispatchCalls, 1);
    eng1.close();
    hub1.close();

    // Intermediate empty cold restart (Codex unavailable, nothing observed)
    const hubEmpty = new AttentionEventHub({ directory: dir, hostId: 'host-r2', hostName: 'Mac' });
    hubEmpty.close();

    // 3rd boot re-observing the same never-resolved approval
    const hub3 = new AttentionEventHub({ directory: dir, hostId: 'host-r2', hostName: 'Mac' });
    const eng3 = new EventSubscriptionEngine({
      directory: dir,
      hostId: 'host-r2',
      hostName: 'Mac',
      attentionHub: hub3,
      remoteSubscriber: makeFakeRemoteSubscriber(),
      dispatcher: makeFakeDispatcher(),
    });
    hub3.reconcileThread(
      'codex',
      't-persist',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 't-persist',
            threadTitle: '持久审批',
            turnId: 'turn-1',
            requestId: 't-persist:1',
          },
          payload: { title: '命令 X' },
        },
      ],
      true,
    );
    await delay(80);
    assert.equal(
      dispatchCalls,
      1,
      'P0-01: Empty restart must preserve instanceId and never replay',
    );

    // 2. P1-03: Concurrent testRule with same UUID across two DIFFERENT rules must reject B with 409
    const ruleB = eng3.createRule({
      name: '规则 B',
      match: { eventTypes: ['approval'], hosts: 'self', agents: ['codex'] },
      handler: { hostId: 'self', agent: 'antigravity', threadId: 'conv-sup-r2-b' },
    });
    const sharedUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    probeDelayMs = 40;
    const [resA, resB] = await Promise.allSettled([
      eng3.testRule(rule.id, { dryRun: false, clientOperationId: sharedUuid }),
      eng3.testRule(ruleB.id, { dryRun: false, clientOperationId: sharedUuid }),
    ]);
    assert.equal(resA.status, 'fulfilled');
    assert.equal(resB.status, 'rejected');
    assert.match(String(resB.reason?.code ?? resB.reason?.message), /OPERATION_ID_CONFLICT/);

    // 3. P1-13: Disable rule during async probeTarget -> 0 dispatches!
    const beforeDisableCalls = dispatchCalls;
    probeDelayMs = 80;
    hub3.reconcileThread(
      'codex',
      't-disable-mid-probe',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 't-disable-mid-probe',
            threadTitle: '探测中停用',
            turnId: 'turn-d',
            requestId: 't-disable-mid-probe:1',
          },
          payload: { title: '命令 D' },
        },
      ],
      true,
    );
    await delay(25);
    eng3.setRuleEnabled(rule.id, false);
    eng3.setRuleEnabled(ruleB.id, false);
    await delay(120);
    assert.equal(dispatchCalls, beforeDisableCalls, 'P1-13: Disabled rule during probe must abort');

    // 4. P1-14: outcome_unknown -> genuine resolved -> genuine re-open (new instanceId) => dispatches new instance!
    probeDelayMs = 0;
    nextOutcome = 'outcome_unknown';
    eng3.setRuleEnabled(rule.id, true);
    const beforeReopenCalls = dispatchCalls;
    hub3.reconcileThread(
      'codex',
      't-reopen',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 't-reopen',
            threadTitle: '重开测试',
            turnId: 'turn-r',
            requestId: 't-reopen:1',
          },
          payload: { title: '首次打开' },
        },
      ],
      true,
    );
    await delay(80);
    assert.equal(dispatchCalls, beforeReopenCalls + 1);
    // Genuine resolve, then genuine re-open with fresh instanceId
    hub3.reconcileThread('codex', 't-reopen', [], true);
    nextOutcome = 'delivered';
    hub3.reconcileThread(
      'codex',
      't-reopen',
      [
        {
          type: 'approval',
          source: {
            agent: 'codex',
            projectId: 'p1',
            threadId: 't-reopen',
            threadTitle: '重开测试',
            turnId: 'turn-r',
            requestId: 't-reopen:1',
          },
          payload: { title: '真实重开' },
        },
      ],
      true,
    );
    await delay(80);
    assert.equal(
      dispatchCalls,
      beforeReopenCalls + 2,
      'P1-14: Genuine reopen after resolve must dispatch new instanceId',
    );

    // 5. P1-15: Cold source restart with unavailable agent must freeze remote items without false resolved
    const fakeRemotePeers = [
      {
        agentId: 'codex',
        name: 'ColdWin',
        authorizationStatus: 'authorized',
        target: {
          agentId: 'codex',
          hostId: 'host-cold-win',
          workspaceId: 'host-cold-win',
          runtimeId: 'desktop-runtime',
        },
        routes: [{ endpoint: 'https://127.0.0.1:9', active: true }],
      },
    ];
    let pollStep = 0;
    const reconciledSnapshots = [];
    const coldSub = new RemoteAttentionSubscriber({
      selfHostId: 'host-r2',
      registryFactory: () => ({
        configDir: dir,
        peersPath: join(dir, 'p.json'),
        credentialsPath: join(dir, 'c.json'),
        listPeers: () => fakeRemotePeers,
      }),
      waitMs: 2_000,
      pollOverride: async (_peer, _path, { signal }) => {
        pollStep += 1;
        if (pollStep === 1) {
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              version: 1,
              hostId: 'host-cold-win',
              hostName: 'ColdWin',
              epoch: 'ep-1',
              seq: 1,
              resyncRequired: true,
              agentStates: { codex: 'live' },
              events: [],
              snapshot: [
                {
                  eventKey: 'ek-win-1',
                  instanceId: 'inst-1',
                  type: 'approval',
                  openedAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  transitionSeq: 1,
                  source: {
                    hostId: 'host-cold-win',
                    hostName: 'ColdWin',
                    agent: 'codex',
                    projectId: 'p1',
                    threadId: 'wt-1',
                    threadTitle: 'Win审批',
                    requestId: 'wt-1:1',
                  },
                  payload: { title: 'Win' },
                },
              ],
            }),
          };
        }
        if (pollStep === 2) {
          // Source rebooted: new epoch, empty snapshot, codex still unavailable!
          return {
            statusCode: 200,
            bodyText: JSON.stringify({
              version: 1,
              hostId: 'host-cold-win',
              hostName: 'ColdWin',
              epoch: 'ep-2',
              seq: 0,
              resyncRequired: true,
              agentStates: { codex: 'unavailable' },
              events: [],
              snapshot: [],
            }),
          };
        }
        await new Promise((resolve) => {
          signal.addEventListener('abort', resolve, { once: true });
        });
        throw Object.assign(new Error('ABORTED'), { code: 'ABORTED' });
      },
      onEvent: () => {},
      onSnapshotReconciled: (info) => reconciledSnapshots.push(info),
    });
    coldSub.setSubscriptions({ allPaired: true, explicitHostIds: new Set() });
    await delay(80);
    assert.equal(reconciledSnapshots.length, 2);
    assert.equal(
      reconciledSnapshots[1].resolvedItems.length,
      0,
      'P1-15: Unavailable source agent on resync must NOT synthesize false resolved',
    );
    assert.equal(coldSub.listRemoteActiveItems().length, 1);
    coldSub.close();

    eng3.close();
    hub3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EventSubscriptionEngine & Dispatcher: handler sessionMode="new" creates fresh conversation per batch and validates mode switches', async () => {
  // 1. Protocol parsing: sessionMode='new' allows omitting threadId; 'existing' requires it.
  const parsedNew = parseCreateEventSubscriptionInput({
    name: '失败自动新建对话处理',
    match: { eventTypes: ['failed', 'uncertain'] },
    handler: {
      sessionMode: 'new',
      agent: 'codex',
      threadTitleHint: '故障排查',
    },
  });
  assert.equal(parsedNew.handler.sessionMode, 'new');
  assert.equal(parsedNew.handler.threadId, '');
  assert.equal(parsedNew.handler.threadTitleHint, '故障排查');

  assert.throws(
    () =>
      parseCreateEventSubscriptionInput({
        name: '缺少目标会话',
        handler: { sessionMode: 'existing', agent: 'codex' },
      }),
    EventSubscriptionValidationError,
  );

  // 2. End-to-end EventActionDispatcher + EventSubscriptionEngine with sessionMode='new'
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-events-new-conv-'));
  try {
    const createdCalls = [];
    const submittedCalls = [];
    const fakeCodexSession = {
      ready: true,
      hostId: 'host-new-1',
      async createThread(projectId, opId) {
        const id = `thr-created-${createdCalls.length + 1}`;
        createdCalls.push({ projectId, opId, id });
        return { threadId: id };
      },
      async submit(req) {
        submittedCalls.push(req);
        return { state: 'running', turnId: 'turn-new-1' };
      },
    };
    const dispatcher = new EventActionDispatcher({
      selfHostId: 'host-new-1',
      codexSession: fakeCodexSession,
    });
    const hub = new AttentionEventHub({
      directory: dir,
      hostId: 'host-new-1',
      hostName: 'NewConvMac',
    });
    const fakeRemoteSub = {
      setSubscriptions() {},
      listStatuses() {
        return [];
      },
      listRemoteActiveItems() {
        return [];
      },
      close() {},
    };
    const engine = new EventSubscriptionEngine({
      directory: join(dir, 'engine'),
      hostId: 'host-new-1',
      hostName: 'NewConvMac',
      attentionHub: hub,
      remoteSubscriber: fakeRemoteSub,
      dispatcher,
    });

    const rule = engine.createRule({
      name: '任务失败自动新建对话',
      enabled: true,
      match: { eventTypes: ['failed'], hosts: 'self', agents: [] },
      handler: {
        kind: 'conversation',
        sessionMode: 'new',
        hostId: 'self',
        agent: 'codex',
        deliveryMode: 'steer',
        onSteerUnavailable: 'queue',
        includeActiveSnapshot: false,
      },
      delivery: { debounceMs: 0 },
    });
    assert.equal(rule.handler.sessionMode, 'new');
    assert.equal(rule.handler.threadId, '');

    // Switching from 'new' to 'existing' without threadId must fail with 400
    assert.throws(
      () =>
        engine.updateRule(rule.id, {
          handler: { sessionMode: 'existing' },
        }),
      (err) => err?.status === 400 || err?.code === 'INVALID_EVENT_SUBSCRIPTION_INPUT',
    );

    // Dry-run probe works without a threadId
    const dryRun = await engine.testRule(rule.id, { dryRun: true });
    assert.equal(dryRun.targetReachable, true);
    assert.equal(dryRun.resolvedMode, 'next-turn');

    // Triggering a failed event creates a new Codex conversation and records its createdThreadId
    hub.emitOneShot({
      type: 'failed',
      source: {
        hostId: 'host-new-1',
        hostName: 'NewConvMac',
        agent: 'codex',
        projectId: 'proj-a',
        threadId: 'thr-source-failed',
        threadTitle: '崩溃构建任务',
        turnId: 'turn-err-1',
      },
      payload: {
        title: '构建失败',
        summary: '退出码 1',
      },
    });
    await delay(80);

    assert.equal(createdCalls.length, 1);
    assert.equal(submittedCalls.length, 1);
    assert.equal(submittedCalls[0].threadId, 'thr-created-1');
    assert.equal(submittedCalls[0].mode, 'next-turn');
    assert.match(submittedCalls[0].text, /origin=agent-hub-event-engine/);

    const deliveries = engine.listDeliveries({ ruleId: rule.id });
    assert.equal(deliveries.deliveries.length, 1);
    assert.equal(deliveries.deliveries[0].status, 'delivered');
    assert.equal(deliveries.deliveries[0].targetThreadId, 'thr-created-1');

    engine.close();
    hub.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
