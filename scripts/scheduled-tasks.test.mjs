import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  SCHEDULED_TASK_DEFAULT_SLOT_MINUTES,
  SCHEDULED_TASKS_CAPABILITY,
  computeNextScheduledRunAt,
  parseCreateScheduledTaskInput,
  parseIntervalStringToMinutes,
  parseReportScheduledTaskRunInput,
} from '../packages/protocol/dist/index.js';
import { ScheduledTaskEngine } from '../apps/host-agent/dist/scheduled-tasks.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import { HostLocalAdminClient } from '../packages/service-runtime/dist/index.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve('apps/host-desktop/dist/companion/cli/agent-hub.mjs');

function createTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('protocol: cron, interval parsing, and strict prompt budget validation', () => {
  assert.equal(parseIntervalStringToMinutes('30m'), 30);
  assert.equal(parseIntervalStringToMinutes('2h'), 120);
  assert.equal(parseIntervalStringToMinutes('1d'), 1440);
  assert.throws(() => parseIntervalStringToMinutes('2m'), /5/);

  const parsed = parseCreateScheduledTaskInput({
    name: '工作日早报',
    agent: 'antigravity',
    schedule: { kind: 'cron', cron: '30 9 * * 1-5', timezone: 'Asia/Shanghai' },
    prompt: '汇总过去 24 小时进度',
    completionMode: 'auto',
    sessionMode: 'new-archive',
  });
  assert.equal(parsed.agent, 'antigravity');
  assert.equal(parsed.completionMode, 'auto');
  assert.equal(parsed.schedule.cron, '30 9 * * 1-5');

  const next = computeNextScheduledRunAt(parsed.schedule, new Date('2026-12-27T00:00:00Z'));
  assert.ok(next, 'expected valid next run timestamp');
  assert.ok(Date.parse(next) > Date.parse('2026-12-27T00:00:00Z'));

  // Reject prompts > 8 KiB UTF-8
  assert.throws(
    () =>
      parseCreateScheduledTaskInput({
        name: '超大提示词',
        agent: 'codex',
        schedule: { kind: 'cron', cron: '0 9 * * *' },
        prompt: '你'.repeat(3000), // 9000 UTF-8 bytes > 8192
      }),
    /8 KiB|大小|字节|exceed/i,
  );

  const report = parseReportScheduledTaskRunInput({
    runId: 'run-1',
    status: 'waiting',
    summary: '已派发至 Windows 节点，等待回传',
  });
  assert.equal(report.status, 'waiting');
});

test('engine: auto hybrid completion, waiting upgrade, explicit idle_unreported, timeout, persistence & calendar projection', async () => {
  const dir = createTempDir('scheduled-tasks-engine-');
  try {
    let nowMs = Date.parse('2026-12-27T09:00:00.000Z');
    const nowFn = () => new Date(nowMs);
    const dispatched = [];
    const archived = [];
    let upstreamTurnState = 'running';

    const dispatcher = {
      async dispatch(req) {
        dispatched.push(req);
        return {
          state: 'running',
          threadId: `thread-${dispatched.length}`,
          conversationId: req.task.agent === 'antigravity' ? `conv-${dispatched.length}` : null,
          turnId: `turn-${dispatched.length}`,
          sessionTitle: req.task.name,
        };
      },
      async inspectRun() {
        if (upstreamTurnState === 'idle') {
          return { phase: 'idle', summary: '上游轮次已自然结束' };
        }
        return { phase: 'running' };
      },
      async archiveSession(req) {
        archived.push(req);
      },
    };

    const engine = new ScheduledTaskEngine({
      directory: dir,
      hostId: 'host-test-01',
      hostName: 'Test-Mac',
      dispatcher,
      now: nowFn,
      autoStart: false,
    });

    // 1. Auto mode ordinary single-turn task: seals on upstream idle, measures duration, archives session
    const taskAuto = engine.createTask({
      name: '每日构建巡检',
      agent: 'codex',
      schedule: { kind: 'cron', cron: '0 9 * * *', timezone: 'UTC' },
      prompt: '检查 {date} 在 {hostName} 的构建状态',
      sessionMode: 'new-archive',
      completionMode: 'auto',
    });
    assert.equal(taskAuto.averageDurationMs, null);

    // Before first run: calendar upcoming block should use default_slot (25m)
    const calBefore = engine.getCalendar({ range: 'day', date: '2026-12-28' });
    const upcomingBefore = calBefore.blocks.find((b) => b.scheduleId === taskAuto.id);
    assert.ok(upcomingBefore, 'expected upcoming calendar block');
    assert.equal(upcomingBefore.durationSource, 'default_slot');
    assert.equal(upcomingBefore.durationMs, SCHEDULED_TASK_DEFAULT_SLOT_MINUTES * 60_000);

    // Trigger manually with idempotent clientOperationId
    const opId = '11111111-1111-4111-8111-111111111111';
    const run1 = await engine.runTaskNow({ scheduleId: taskAuto.id, clientOperationId: opId });
    const run1Dup = await engine.runTaskNow({ scheduleId: taskAuto.id, clientOperationId: opId });
    assert.equal(run1Dup.runId, run1.runId, 'idempotent clientOperationId must not duplicate run');
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0].renderedPrompt, /\[定时任务触发/);
    assert.match(dispatched[0].renderedPrompt, /agent-hub schedule report/);
    assert.match(dispatched[0].renderedPrompt, /Test-Mac/);

    // Advance 12 minutes; run is still running -> calendar block should be 'live'
    nowMs += 12 * 60_000;
    const calLive = engine.getCalendar({ range: 'day', date: '2026-12-27' });
    const liveBlock = calLive.blocks.find((b) => b.runId === run1.runId);
    assert.ok(liveBlock);
    assert.equal(liveBlock.durationSource, 'live');
    assert.equal(liveBlock.durationMs, 12 * 60_000);

    // Upstream becomes idle -> auto mode seals & archives!
    upstreamTurnState = 'idle';
    await engine.reconcileActiveRuns();
    const afterRun1 = engine.getTask(taskAuto.id);
    assert.equal(afterRun1.lastRun?.status, 'succeeded');
    assert.equal(afterRun1.lastRun?.durationMs, 12 * 60_000);
    assert.equal(afterRun1.averageDurationMs, 12 * 60_000);
    assert.equal(archived.length, 1);

    // Calendar for tomorrow should now use historical_avg (12m)!
    const calAfter = engine.getCalendar({ range: 'day', date: '2026-12-28' });
    const upcomingAfter = calAfter.blocks.find((b) => b.scheduleId === taskAuto.id);
    assert.ok(upcomingAfter);
    assert.equal(upcomingAfter.durationSource, 'historical_avg');
    assert.equal(upcomingAfter.durationMs, 12 * 60_000);

    // 2. Auto mode upgraded to 'waiting' via agent report: upstream idle must NOT prematurely seal/archive
    upstreamTurnState = 'running';
    const run2 = await engine.runTaskNow({ scheduleId: taskAuto.id, triggerSource: 'manual' });
    await engine.reportRun({
      runId: run2.runId,
      status: 'waiting',
      summary: '已派发跨机任务，等待对端回传',
      reportedByAgent: true,
    });
    nowMs += 5 * 60_000;
    upstreamTurnState = 'idle';
    await engine.reconcileActiveRuns();
    const midRun2 = engine.getTask(taskAuto.id);
    assert.equal(midRun2.lastRun?.status, 'waiting', 'waiting run must stay open on upstream idle');
    assert.equal(archived.length, 1, 'must NOT archive while waiting');

    // Now agent explicitly reports succeeded -> seals & archives!
    nowMs += 15 * 60_000;
    const sealedRun2 = await engine.reportRun({
      runId: run2.runId,
      status: 'succeeded',
      summary: '跨机验收完成并已汇总',
      reportedByAgent: true,
    });
    assert.equal(sealedRun2.status, 'succeeded');
    assert.equal(sealedRun2.durationMs, 20 * 60_000);
    assert.equal(archived.length, 2, 'must archive after explicit succeeded seal');
    assert.equal(engine.getTask(taskAuto.id).averageDurationMs, 16 * 60_000); // avg(12m, 20m) = 16m

    // 3. Explicit mode: ignores upstream idle -> marks idle_unreported after idleWarnMinutes -> seals on report
    const taskExplicit = engine.createTask({
      name: '跨机多轮发版验收',
      agent: 'antigravity',
      schedule: { kind: 'cron', cron: '0 14 * * *', timezone: 'UTC' },
      prompt: '执行多机验收并汇报',
      sessionMode: 'new-keep',
      completionMode: 'explicit',
      idleWarnMinutes: 10,
      timeoutMinutes: 45,
    });
    upstreamTurnState = 'idle';
    const run3 = await engine.runTaskNow({ scheduleId: taskExplicit.id });
    assert.ok(run3.runId);
    await engine.reconcileActiveRuns(); // records lastUpstreamIdleAt
    assert.equal(engine.getTask(taskExplicit.id).lastRun?.status, 'running');
    nowMs += 11 * 60_000;
    await engine.reconcileActiveRuns();
    assert.equal(
      engine.getTask(taskExplicit.id).lastRun?.status,
      'idle_unreported',
      'explicit mode must flag idle_unreported after idleWarnMinutes',
    );
    // Timeout cap test
    nowMs += 40 * 60_000; // total 51m > 45m timeoutMinutes
    await engine.reconcileActiveRuns();
    assert.equal(
      engine.getTask(taskExplicit.id).lastRun?.status,
      'timed_out',
      'explicit mode must hard-cap at timeoutMinutes',
    );

    // 4. Restart persistence: reload engine from disk without replaying inputs
    const reloaded = new ScheduledTaskEngine({
      directory: dir,
      hostId: 'host-test-01',
      hostName: 'Test-Mac',
      dispatcher,
      now: nowFn,
      autoStart: false,
    });
    const list = reloaded.listTasks();
    assert.equal(list.tasks.length, 2);
    assert.equal(reloaded.getTask(taskAuto.id).averageDurationMs, 16 * 60_000);
    assert.equal(dispatched.length, 3, 'reloading from disk must never replay past runs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end: Host Local Admin IPC + real agent-hub schedule CLI lifecycle', async () => {
  const dir = createTempDir('scheduled-tasks-cli-');
  const hostTarget = {
    agentId: 'codex',
    hostId: 'host-cli-test',
    workspaceId: 'ws-local',
    runtimeId: 'rt-local',
  };
  const connections = new PrivateConnections(dir);
  const engine = new ScheduledTaskEngine({
    directory: join(dir, 'schedules'),
    hostId: hostTarget.hostId,
    hostName: 'CLI-Test-Host',
    dispatcher: {
      async dispatch(req) {
        return {
          state: 'running',
          threadId: 'thr-cli-1',
          conversationId: 'conv-cli-1',
          turnId: 'turn-cli-1',
          sessionTitle: req.task.name,
        };
      },
    },
    autoStart: false,
  });

  const adminServer = await startHostLocalAdminServer({
    directory: dir,
    connections,
    target: () => hostTarget,
    scheduledTasks: engine,
  });

  const runCli = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      env: {
        ...process.env,
        HOST_AGENT_LOCAL_ADMIN_ENDPOINT: adminServer.endpoint,
      },
    });
    return JSON.parse(stdout.trim());
  };

  try {
    // Health advertises scheduled-tasks:v1
    const client = new HostLocalAdminClient(adminServer.endpoint, 5_000);
    const health = await client.health();
    assert.ok(health.capabilities.includes(SCHEDULED_TASKS_CAPABILITY));

    // Create
    const created = await runCli([
      'schedule',
      'create',
      '--name',
      'CLI 巡检任务',
      '--agent',
      'antigravity',
      '--cron',
      '0 10 * * *',
      '--completion-mode',
      'explicit',
      '--prompt',
      '检查服务状态并汇报',
    ]);
    assert.equal(created.operation, 'schedule:create');
    const scheduleId = created.task.id;
    assert.ok(scheduleId);

    // List
    const listed = await runCli(['schedule', 'list']);
    assert.equal(listed.operation, 'schedule:list');
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0].id, scheduleId);

    // Calendar
    const cal = await runCli(['schedule', 'calendar', '--range', 'day']);
    assert.equal(cal.operation, 'schedule:calendar');
    assert.ok(Array.isArray(cal.blocks));

    // Run now
    const runRes = await runCli(['schedule', 'run', '--id', scheduleId]);
    assert.equal(runRes.operation, 'schedule:run');
    const runId = runRes.run.runId;
    assert.equal(runRes.run.status, 'running');

    // Report waiting then succeeded
    const waitingRes = await runCli([
      'schedule',
      'report',
      '--run-id',
      runId,
      '--status',
      'waiting',
      '--summary',
      '等待子任务完成',
    ]);
    assert.equal(waitingRes.run.status, 'waiting');

    const doneRes = await runCli([
      'schedule',
      'report',
      '--run-id',
      runId,
      '--status',
      'succeeded',
      '--summary',
      '全部服务正常',
    ]);
    assert.equal(doneRes.run.status, 'succeeded');

    // Runs history
    const runsRes = await runCli(['schedule', 'runs', '--id', scheduleId]);
    assert.equal(runsRes.runs.length, 1);
    assert.equal(runsRes.runs[0].summary, '全部服务正常');

    // Disable -> Enable -> Delete
    const dis = await runCli(['schedule', 'disable', '--id', scheduleId]);
    assert.equal(dis.task.enabled, false);
    const ena = await runCli(['schedule', 'enable', '--id', scheduleId]);
    assert.equal(ena.task.enabled, true);
    const del = await runCli(['schedule', 'delete', '--id', scheduleId]);
    assert.equal(del.deleted, true);

    const listedAfter = await runCli(['schedule', 'list']);
    assert.equal(listedAfter.tasks.length, 0);
  } finally {
    await adminServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
