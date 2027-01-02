import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  SCHEDULED_TASK_DEFAULT_SLOT_MINUTES,
  SCHEDULED_TASKS_CAPABILITY,
  computeNextScheduledRunAt,
  describeCronExpression,
  normalizeScheduleSpec,
  parseCreateScheduledTaskInput,
  parseIntervalStringToMinutes,
  parseReportScheduledTaskRunInput,
  parseUpdateScheduledTaskInput,
} from '../packages/protocol/dist/index.js';
import {
  buildShiftedSchedulePatch,
  canShiftScheduleStartTime,
  computeTimelineDragRange,
  filterTasksForSelectedDay,
  formatMinutesHHMM,
  formatSelectedDayAutomationHeading,
  hasCronOccurrenceInTimeZoneRange,
  isCalendarBlockSelected,
  isPastLocalDay,
  parseCronStartMinutes,
  rebindShiftedCalendarSelection,
  reconcileSlotPeerBlocks,
  relaxTimeoutForEstimatedDuration,
  resolveAdjacentRemoteCalendarDates,
  resolveClickedSlotMinutes,
  updateCronStartTime,
  updateDatetimeLocalTime,
} from '../apps/host-desktop/dist/shared/scheduled-task-timeline.js';
import {
  formatScheduleSummaryText,
  frequencyDraft,
  previewSchedule,
  scheduleChanged,
  scheduleFromDraft,
  scheduleLabel,
} from '../apps/host-desktop/dist/shared/scheduled-task-frequency.js';
import {
  DEFAULT_SCHEDULED_TASK_SORT,
  applyRangeSelection,
  completionModeDetailLabel,
  completionModeHint,
  completionModeLabel,
  cycleColumnSort,
  parseSortValue,
  scheduledTaskSelectionKey,
  sortScheduledTasks,
  sortStateToValue,
  summarizeBatchSelection,
} from '../apps/host-desktop/dist/shared/scheduled-task-list.js';
import {
  DEFAULT_SCHEDULED_TASK_HOST_FILTER,
  groupScheduledTasksByHost,
  matchesScheduledTaskHostFilter,
  mergeHostScopedScheduledItems,
  mergeScheduledTaskHosts,
  scheduledTaskBadgeHostName,
  scheduledTaskHostLabel,
  shouldAutoRecoverLocalScheduledHost,
  shouldShowScheduledTaskHostNotice,
} from '../apps/host-desktop/dist/shared/scheduled-task-host.js';
import { DesktopManagerStore } from '../apps/host-desktop/dist/main/store.js';
import { HostDesktopServiceController } from '../apps/host-desktop/dist/main/service-controller.js';
import { ScheduledTaskEngine } from '../apps/host-agent/dist/scheduled-tasks.js';
import { startHostLocalAdminServer } from '../apps/host-agent/dist/local-admin-ipc.js';
import { PrivateConnections } from '../apps/host-agent/dist/private-connections.js';
import {
  HostLocalAdminClient,
  UnifiedPeerRegistry,
} from '../packages/service-runtime/dist/index.js';

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve('apps/host-desktop/dist/companion/cli/agent-hub.mjs');

function createTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('desktop shows disconnected peers only in selectors and keeps actionable Host notices', () => {
  const peer = { hostName: 'Laptop', isLocal: false, reachable: true, supported: true };
  const offline = { ...peer, reachable: false, error: 'connect ETIMEDOUT' };
  const older = { ...peer, hostName: 'Legacy', supported: false };
  const stopped = { ...offline, hostName: 'Desktop', isLocal: true, supported: false };
  const hosts = [peer, offline, { ...offline, supported: false }, older, stopped];

  assert.deepEqual(hosts.filter(shouldShowScheduledTaskHostNotice), [older, stopped]);
  assert.equal(scheduledTaskHostLabel(offline), 'Laptop（未连接）');
  assert.equal(scheduledTaskHostLabel({ ...offline, supported: false }), 'Laptop（未连接）');
  assert.equal(scheduledTaskHostLabel(older), 'Legacy（版本较旧）');
  assert.equal(scheduledTaskHostLabel(peer), 'Laptop');
});

test('desktop presets round-trip through the Host and preview the next eligible day', () => {
  const friday = new Date(2027, 0, 8, 9, 30);
  const draft = frequencyDraft(friday);
  assert.equal(previewSchedule(draft, friday), new Date(2027, 0, 9, 9).toISOString());
  const work = { ...draft, frequency: 'weekdays', time: '09:30' };
  assert.equal(previewSchedule(work, friday), new Date(2027, 0, 11, 9, 30).toISOString());
  const weekly = { ...work, frequency: 'weekly', weekdays: [1, 3, 0] };
  const spec = normalizeScheduleSpec(scheduleFromDraft(weekly));
  assert.equal(spec.cron, '30 9 * * 1,3,0');
  assert.equal(scheduleLabel(spec), '每周一、三、日 09:30');
  assert.deepEqual(frequencyDraft(friday, spec).weekdays, [1, 3, 0]);
  assert.equal(previewSchedule(weekly, friday), new Date(2027, 0, 10, 9, 30).toISOString());
  assert.equal(normalizeScheduleSpec(scheduleFromDraft({ ...weekly, weekdays: [0] })).weekday, 0);
  assert.throws(() => scheduleFromDraft({ ...weekly, weekdays: [] }), /执行日/);
});

test('desktop editing keeps existing custom rules, one-shot precision and interval anchor', () => {
  const now = new Date(2027, 0, 8, 10, 16);
  for (const [raw, frequency] of [
    [{ kind: 'cron', cron: '0 7 * * *' }, 'daily'],
    [{ kind: 'cron', cron: '45 18 * * 1-5' }, 'weekdays'],
    [{ kind: 'cron', cron: '15 4 * * 7' }, 'weekly'],
    [{ kind: 'cron', cron: '*/15 8-18 * * 1-5' }, 'custom'],
    [{ kind: 'monthly', dayOfMonth: 2, timeHHMM: '18:00' }, 'custom'],
    [{ kind: 'once', onceAt: '2027-02-02T11:30:59.234Z' }, 'once'],
    [{ kind: 'interval', intervalMinutes: 40 }, 'custom'],
  ]) {
    const spec = normalizeScheduleSpec({ ...raw, timezone: 'Europe/London' });
    const draft = frequencyDraft(now, spec);
    assert.equal(draft.frequency, frequency);
    assert.equal(scheduleChanged(draft, { ...draft }), false);
    assert.equal(scheduleFromDraft(draft).timezone, spec.timezone);
    if (spec.kind === 'interval')
      assert.equal(
        previewSchedule(draft, now, new Date(2027, 0, 8, 10).toISOString()),
        new Date(2027, 0, 8, 10, 40).toISOString(),
      );
    else if (frequency === 'custom') assert.equal(scheduleFromDraft(draft).cron, spec.cron);
    else assert.equal(scheduleChanged(draft, { ...draft, time: '22:52' }), true);
  }
  const slot = frequencyDraft(now, undefined, true);
  assert.equal(scheduleFromDraft(slot).onceAt, now.toISOString());
  assert.equal(previewSchedule(slot, now), null);
});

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

test('protocol & engine: optional estimatedDurationMinutes persists, relaxes default timeout, and projects upcoming calendar blocks', async () => {
  const created90 = parseCreateScheduledTaskInput({
    name: '长耗时任务',
    agent: 'codex',
    schedule: { kind: 'cron', cron: '30 10 * * *', timezone: 'UTC' },
    prompt: '执行 90 分钟任务',
    estimatedDurationMinutes: 90,
  });
  assert.equal(created90.estimatedDurationMinutes, 90);
  assert.equal(
    created90.timeoutMinutes,
    90,
    'default timeout should relax to >= estimatedDurationMinutes',
  );

  const created30 = parseCreateScheduledTaskInput({
    name: '短耗时任务',
    agent: 'codex',
    schedule: { kind: 'cron', cron: '30 10 * * *', timezone: 'UTC' },
    prompt: '执行 30 分钟任务',
    estimatedDurationMinutes: 30,
  });
  assert.equal(created30.estimatedDurationMinutes, 30);
  assert.equal(created30.timeoutMinutes, 60, 'default timeout must not tighten below 60');

  assert.throws(
    () =>
      parseCreateScheduledTaskInput({
        name: '非法时长',
        agent: 'codex',
        schedule: { kind: 'cron', cron: '0 10 * * *' },
        prompt: 'test',
        estimatedDurationMinutes: 0,
      }),
    /estimatedDurationMinutes/,
  );

  const patchClear = parseUpdateScheduledTaskInput({ estimatedDurationMinutes: null });
  assert.equal(patchClear.estimatedDurationMinutes, null);

  const dir = createTempDir('scheduled-tasks-est-duration-');
  try {
    const nowFn = () => new Date('2026-12-27T08:00:00.000Z');
    const dispatcher = {
      async dispatch() {
        return { state: 'running', threadId: 't-1', turnId: 'u-1', sessionTitle: 'test' };
      },
      async inspectRun() {
        return { phase: 'idle', summary: 'ok' };
      },
      async archiveSession() {},
    };

    const engine = new ScheduledTaskEngine({
      directory: dir,
      hostId: 'host-est-1',
      hostName: 'Est-Mac',
      dispatcher,
      now: nowFn,
      autoStart: false,
    });

    const task = engine.createTask({
      name: '半点启动可调时长任务',
      agent: 'antigravity',
      schedule: { kind: 'cron', cron: '30 10 * * *', timezone: 'UTC' },
      prompt: '检查状态',
      estimatedDurationMinutes: 90,
    });
    assert.equal(task.estimatedDurationMinutes, 90);
    assert.equal(task.timeoutMinutes, 90);

    const cal1 = engine.getCalendar({ range: 'day', date: '2026-12-28' });
    const block1 = cal1.blocks.find((b) => b.scheduleId === task.id);
    assert.ok(block1);
    assert.equal(block1.durationSource, 'estimated');
    assert.equal(block1.durationMs, 90 * 60_000);
    assert.equal(new Date(block1.startAt).getHours(), 10);
    assert.equal(new Date(block1.startAt).getMinutes(), 30);

    // Update estimated duration down to 45m while preserving timeoutMinutes = 90
    const updated = engine.updateTask(task.id, { estimatedDurationMinutes: 45 });
    assert.equal(updated.estimatedDurationMinutes, 45);
    assert.equal(updated.timeoutMinutes, 90);

    // Reload from disk and verify persistence
    const reloaded = new ScheduledTaskEngine({
      directory: dir,
      hostId: 'host-est-1',
      hostName: 'Est-Mac',
      dispatcher,
      now: nowFn,
      autoStart: false,
    });
    const cal2 = reloaded.getCalendar({ range: 'day', date: '2026-12-28' });
    const block2 = cal2.blocks.find((b) => b.scheduleId === task.id);
    assert.ok(block2);
    assert.equal(block2.durationSource, 'estimated');
    assert.equal(block2.durationMs, 45 * 60_000);

    // Clear estimatedDurationMinutes -> falls back to default_slot
    reloaded.updateTask(task.id, { estimatedDurationMinutes: null });
    const cal3 = reloaded.getCalendar({ range: 'day', date: '2026-12-28' });
    const block3 = cal3.blocks.find((b) => b.scheduleId === task.id);
    assert.ok(block3);
    assert.equal(block3.durationSource, 'default_slot');
    assert.equal(block3.durationMs, SCHEDULED_TASK_DEFAULT_SLOT_MINUTES * 60_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop timeline helpers: half-hour clicks, drag create/resize/move, timeout relaxation, and schedule shifting', () => {
  // Half-hour click detection (Day height 60px & Week height 54px)
  assert.equal(resolveClickedSlotMinutes(10, 10, 60), 10 * 60);
  assert.equal(resolveClickedSlotMinutes(10, 29, 60), 10 * 60);
  assert.equal(resolveClickedSlotMinutes(10, 30, 60), 10 * 60 + 30);
  assert.equal(resolveClickedSlotMinutes(10, 55, 60), 10 * 60 + 30);
  assert.equal(resolveClickedSlotMinutes(9, 26, 54), 9 * 60);
  assert.equal(resolveClickedSlotMinutes(9, 27, 54), 9 * 60 + 30);

  // Drag-to-create downward from 10:30 to 12:00 -> 90m
  assert.deepEqual(
    computeTimelineDragRange({
      mode: 'create',
      anchorMinutes: 630,
      initialStartMinutes: 630,
      initialDurationMinutes: 30,
      pointerMinutes: 722,
    }),
    { startMinutes: 630, durationMinutes: 90 },
  );

  // Drag-to-create upward from 10:30 (anchor end 11:00) to 09:30 -> 90m
  assert.deepEqual(
    computeTimelineDragRange({
      mode: 'create',
      anchorMinutes: 630,
      initialStartMinutes: 630,
      initialDurationMinutes: 30,
      pointerMinutes: 572,
    }),
    { startMinutes: 570, durationMinutes: 90 },
  );

  // Bottom handle resize from 10:30 (30m) down +60m -> 90m, and clamp min 15m
  assert.deepEqual(
    computeTimelineDragRange({
      mode: 'resize-bottom',
      anchorMinutes: 658,
      initialStartMinutes: 630,
      initialDurationMinutes: 30,
      pointerMinutes: 718,
    }),
    { startMinutes: 630, durationMinutes: 90 },
  );
  assert.deepEqual(
    computeTimelineDragRange({
      mode: 'resize-bottom',
      anchorMinutes: 660,
      initialStartMinutes: 630,
      initialDurationMinutes: 30,
      pointerMinutes: 600,
    }),
    { startMinutes: 630, durationMinutes: 15 },
  );

  // Top handle resize from 10:30 (60m, end 11:30) up -30m -> 10:00 (90m, end 11:30)
  assert.deepEqual(
    computeTimelineDragRange({
      mode: 'resize-top',
      anchorMinutes: 632,
      initialStartMinutes: 630,
      initialDurationMinutes: 60,
      pointerMinutes: 602,
    }),
    { startMinutes: 600, durationMinutes: 90 },
  );

  // Move block vertically preserving duration
  assert.deepEqual(
    computeTimelineDragRange({
      mode: 'move',
      anchorMinutes: 615,
      initialStartMinutes: 600,
      initialDurationMinutes: 45,
      pointerMinutes: 645,
    }),
    { startMinutes: 630, durationMinutes: 45 },
  );

  // Timeout relaxation: relaxes up, never tightens down
  assert.equal(relaxTimeoutForEstimatedDuration(60, 90), 90);
  assert.equal(relaxTimeoutForEstimatedDuration(90, 45), 90);
  assert.equal(relaxTimeoutForEstimatedDuration(60, 30), 60);
  assert.equal(relaxTimeoutForEstimatedDuration(60, null), 60);

  // Cron & datetime-local time helpers
  assert.equal(parseCronStartMinutes('30 10 * * 1-5'), 630);
  assert.equal(parseCronStartMinutes('0 */2 * * *'), null);
  assert.equal(updateCronStartTime('0 9 * * 1-5', 630), '30 10 * * 1-5');
  assert.equal(formatMinutesHHMM(630), '10:30');
  assert.equal(formatMinutesHHMM(1440), '24:00');
  assert.equal(
    updateDatetimeLocalTime('2027-01-01T09:00', new Date(2027, 0, 1), 630),
    '2027-01-01T10:30',
  );

  // Schedule shift eligibility & patch building
  assert.equal(canShiftScheduleStartTime({ kind: 'cron', cron: '0 9 * * 1-5' }), true);
  assert.equal(canShiftScheduleStartTime({ kind: 'cron', cron: '0 */2 * * *' }), false);
  assert.equal(canShiftScheduleStartTime({ kind: 'interval' }), false);
  assert.equal(canShiftScheduleStartTime({ kind: 'once' }), true);

  const shiftedWeekdays = buildShiftedSchedulePatch(
    {
      kind: 'weekdays',
      cron: '0 9 * * 1-5',
      timezone: 'Asia/Shanghai',
      timeHHMM: '09:00',
      humanSummary: '工作日 09:00',
    },
    new Date(2027, 0, 1),
    9 * 60,
    10 * 60 + 30,
  );
  assert.deepEqual(shiftedWeekdays, {
    kind: 'weekdays',
    timeHHMM: '10:30',
    timezone: 'Asia/Shanghai',
  });

  // Calendar block selection matches only the clicked block instance, not all occurrences of a recurring schedule
  const selectedBlock = {
    hostKey: 'local',
    scheduleId: 'sched-recurring',
    blockId: 'up:sched-recurring:1798866900000',
  };
  assert.equal(
    isCalendarBlockSelected(selectedBlock, {
      hostKey: 'local',
      scheduleId: 'sched-recurring',
      blockId: 'up:sched-recurring:1798866900000',
    }),
    true,
  );
  assert.equal(
    isCalendarBlockSelected(selectedBlock, {
      hostKey: 'local',
      scheduleId: 'sched-recurring',
      blockId: 'up:sched-recurring:1798868700000',
    }),
    false,
  );
  assert.equal(
    isCalendarBlockSelected(selectedBlock, {
      hostKey: 'peer-1',
      scheduleId: 'sched-recurring',
      blockId: 'up:sched-recurring:1798866900000',
    }),
    false,
  );
  assert.equal(
    isCalendarBlockSelected(selectedBlock, {
      hostKey: 'local',
      scheduleId: 'sched-other',
      blockId: 'up:sched-recurring:1798866900000',
    }),
    false,
  );
  assert.equal(
    isCalendarBlockSelected(
      { hostKey: 'local', scheduleId: 'sched-recurring' },
      {
        hostKey: 'local',
        scheduleId: 'sched-recurring',
        blockId: 'up:sched-recurring:1798866900000',
      },
    ),
    false,
  );
  assert.equal(
    isCalendarBlockSelected(null, {
      hostKey: 'local',
      scheduleId: 'sched-recurring',
      blockId: 'up:sched-recurring:1798866900000',
    }),
    false,
  );

  // Re-binding selection after drag-shift preserves highlight on moved upcoming block,
  // avoids overwriting a user click that happened mid-flight, and falls back when block disappears
  const oldStartMs = Date.parse('2027-01-02T09:00:00.000Z');
  const newStartMs = Date.parse('2027-01-02T10:00:00.000Z');
  const nextDayMs = Date.parse('2027-01-03T10:00:00.000Z');
  const refreshedWeekBlocks = [
    {
      hostKey: 'local',
      block: {
        blockId: `up:sched-daily:${newStartMs}`,
        scheduleId: 'sched-daily',
        kind: 'upcoming',
        startAt: new Date(newStartMs).toISOString(),
      },
    },
    {
      hostKey: 'local',
      block: {
        blockId: `up:sched-daily:${nextDayMs}`,
        scheduleId: 'sched-daily',
        kind: 'upcoming',
        startAt: new Date(nextDayMs).toISOString(),
      },
    },
  ];
  assert.deepEqual(
    rebindShiftedCalendarSelection(
      { hostKey: 'local', scheduleId: 'sched-daily', blockId: `up:sched-daily:${oldStartMs}` },
      {
        hostKey: 'local',
        scheduleId: 'sched-daily',
        previousBlockId: `up:sched-daily:${oldStartMs}`,
        expectedStartMs: newStartMs,
      },
      refreshedWeekBlocks,
    ),
    { hostKey: 'local', scheduleId: 'sched-daily', blockId: `up:sched-daily:${newStartMs}` },
  );
  const unrelatedSelection = {
    hostKey: 'local',
    scheduleId: 'sched-other',
    blockId: `up:sched-other:${oldStartMs}`,
  };
  assert.equal(
    rebindShiftedCalendarSelection(
      unrelatedSelection,
      {
        hostKey: 'local',
        scheduleId: 'sched-daily',
        previousBlockId: `up:sched-daily:${oldStartMs}`,
        expectedStartMs: newStartMs,
      },
      refreshedWeekBlocks,
    ),
    unrelatedSelection,
  );
  assert.deepEqual(
    rebindShiftedCalendarSelection(
      { hostKey: 'local', scheduleId: 'sched-daily', blockId: `up:sched-daily:${oldStartMs}` },
      {
        hostKey: 'local',
        scheduleId: 'sched-daily',
        previousBlockId: `up:sched-daily:${oldStartMs}`,
        expectedStartMs: Date.parse('2027-01-02T01:00:00.000Z'),
      },
      refreshedWeekBlocks,
    ),
    { hostKey: 'local', scheduleId: 'sched-daily' },
  );

  // Reconciling same-slot peer blocks drops deleted/moved-away blocks, refreshes surviving peers,
  // and clears the cluster if the active selection moved out of the slot
  const peerA = { hostKey: 'local', block: { blockId: 'up:a:100', scheduleId: 'a' }, v: 1 };
  const peerB = { hostKey: 'local', block: { blockId: 'up:b:100', scheduleId: 'b' }, v: 1 };
  const peerC = { hostKey: 'peer-1', block: { blockId: 'up:c:100', scheduleId: 'c' }, v: 1 };
  const liveB = { hostKey: 'local', block: { blockId: 'up:b:100', scheduleId: 'b' }, v: 2 };
  const liveC = { hostKey: 'peer-1', block: { blockId: 'up:c:100', scheduleId: 'c' }, v: 2 };
  assert.deepEqual(
    reconcileSlotPeerBlocks(
      [peerA, peerB, peerC],
      [liveB, liveC],
      new Set(['local:b', 'peer-1:c']),
      { hostKey: 'local', scheduleId: 'b', blockId: 'up:b:100' },
    ),
    [liveB, liveC],
  );
  assert.deepEqual(
    reconcileSlotPeerBlocks([peerA, peerB, peerC], [liveB, liveC], new Set(['local:b']), {
      hostKey: 'local',
      scheduleId: 'b',
      blockId: 'up:b:100',
    }),
    [liveB],
  );
  assert.deepEqual(
    reconcileSlotPeerBlocks(
      [peerA, peerB, peerC],
      [liveB, liveC],
      new Set(['local:a', 'local:b', 'peer-1:c']),
      { hostKey: 'local', scheduleId: 'a', blockId: 'up:a:200' },
    ),
    [],
  );
  assert.deepEqual(
    reconcileSlotPeerBlocks([peerA, peerB], [liveB], new Set(['local:a', 'local:b']), {
      hostKey: 'local',
      scheduleId: 'a',
    }),
    [],
  );
});

test('desktop scheduled-task host helpers preserve all devices when merging single-host refreshes and filtering client-side', () => {
  const local = {
    hostKey: 'local',
    hostId: 'host-local',
    hostName: 'MacBook Pro',
    isLocal: true,
    supported: true,
    reachable: true,
  };
  const m4 = {
    hostKey: 'peer-m4',
    hostId: 'host-m4',
    hostName: 'Mac Mini M4 Pro 24G',
    isLocal: false,
    supported: true,
    reachable: true,
  };
  const offline = {
    hostKey: 'peer-off',
    hostId: 'host-off',
    hostName: 'Offline Mini',
    isLocal: false,
    supported: true,
    reachable: false,
    error: 'NETWORK_TIMEOUT',
  };

  assert.equal(DEFAULT_SCHEDULED_TASK_HOST_FILTER, 'local');
  assert.equal(scheduledTaskBadgeHostName(true, 'MacBook Pro'), '本机');
  assert.equal(scheduledTaskBadgeHostName(false, 'Mac Mini M4 Pro 24G'), 'Mac Mini M4 Pro 24G');

  const grouped = groupScheduledTasksByHost([
    {
      hostKey: 'peer-m4',
      hostId: 'host-m4',
      hostName: 'Mac Mini M4 Pro 24G',
      isLocal: false,
      id: 'r1',
    },
    { hostKey: 'local', hostId: 'host-local', hostName: 'MacBook Pro', isLocal: true, id: 'l1' },
    { hostKey: 'peer-win', hostId: 'host-win', hostName: 'Windows', isLocal: false, id: 'r2' },
    {
      hostKey: 'peer-m4',
      hostId: 'host-m4',
      hostName: 'Mac Mini M4 Pro 24G',
      isLocal: false,
      id: 'r3',
    },
  ]);
  assert.deepEqual(
    grouped.map((g) => [g.hostKey, g.isLocal, g.items.map((x) => x.id)]),
    [
      ['local', true, ['l1']],
      ['peer-m4', false, ['r1', 'r3']],
      ['peer-win', false, ['r2']],
    ],
  );

  assert.equal(matchesScheduledTaskHostFilter('peer-m4', 'host-m4', 'all'), true);
  assert.equal(matchesScheduledTaskHostFilter('peer-m4', 'host-m4', 'peer-m4'), true);
  assert.equal(matchesScheduledTaskHostFilter('peer-m4', 'host-m4', 'host-m4'), true);
  assert.equal(matchesScheduledTaskHostFilter('peer-m4', 'host-m4', 'local'), false);

  // Partial update for a single peer must keep every other device selectable in the dropdown.
  const wokeOffline = { ...offline, reachable: true, error: undefined };
  const mergedHosts = mergeScheduledTaskHosts([local, m4, offline], [wokeOffline], false);
  assert.equal(mergedHosts.length, 3);
  assert.deepEqual(
    mergedHosts.map((h) => [h.hostKey, h.reachable]),
    [
      ['local', true],
      ['peer-m4', true],
      ['peer-off', true],
    ],
  );

  // Partial local-first arrival before remote hosts places local first cleanly.
  const localFirst = mergeScheduledTaskHosts([m4], [local], false);
  assert.deepEqual(
    localFirst.map((h) => h.hostKey),
    ['local', 'peer-m4'],
  );

  // Full replace removes forgotten hosts.
  const replaced = mergeScheduledTaskHosts([local, m4, offline], [local, m4], true);
  assert.deepEqual(
    replaced.map((h) => h.hostKey),
    ['local', 'peer-m4'],
  );

  // Merging single-host tasks replaces only that host's items and retains all other hosts' items.
  const existingTasks = [
    { hostKey: 'local', hostId: 'host-local', id: 't1' },
    { hostKey: 'peer-m4', hostId: 'host-m4', id: 't2' },
    { hostKey: 'peer-off', hostId: 'host-off', id: 't3' },
  ];
  const mergedTasks = mergeHostScopedScheduledItems(
    existingTasks,
    [{ hostKey: 'peer-m4', hostId: 'host-m4', id: 't2-new' }],
    ['peer-m4', 'host-m4'],
    false,
  );
  assert.deepEqual(
    mergedTasks.map((t) => t.id),
    ['t1', 't3', 't2-new'],
  );
});

test('service-controller bounds hanging remote peers, skips known-offline peers on bulk reads, and re-probes on force/targeted reads', async () => {
  const dir = createTempDir('scheduled-tasks-controller-');
  const unifiedDir = join(dir, 'unified');
  const storeDir = join(dir, 'store');
  const hostStateDir = join(dir, 'host-state');

  const registry = new UnifiedPeerRegistry(unifiedDir);
  const peerOnlineId = JSON.stringify(['codex', 'host-online', 'host-online', 'desktop-runtime']);
  const peerOfflineId = JSON.stringify([
    'codex',
    'host-offline',
    'host-offline',
    'desktop-runtime',
  ]);
  const basePeer = (id, hostId, name) => ({
    id,
    name,
    agentId: 'codex',
    target: {
      agentId: 'codex',
      hostId,
      workspaceId: hostId,
      runtimeId: 'desktop-runtime',
    },
    routes: [{ kind: 'lan', endpoint: 'https://192.0.2.10:8796', active: true }],
    capabilities: [],
    authorizationStatus: 'authorized',
    trustedFingerprint: 'ab'.repeat(32),
    fingerprint: 'ab'.repeat(32),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  registry.upsertPeer(basePeer(peerOnlineId, 'host-online', 'Online Mac'));
  registry.upsertPeer(basePeer(peerOfflineId, 'host-offline', 'Offline Mac'));

  let offlineRecovered = false;
  let onlineListCalls = 0;
  let offlineListCalls = 0;
  let offlineCalCalls = 0;

  const store = new DesktopManagerStore(storeDir);
  const controller = new HostDesktopServiceController(store, {
    hostStateDir,
    unifiedConfigDir: unifiedDir,
    remoteScheduledTasksReadTimeoutMs: 120,
    fetchPeerScheduledTasks: async (_reg, selector) => {
      if (selector === peerOnlineId) {
        onlineListCalls += 1;
        return {
          hostId: 'host-online',
          hostName: 'Online Mac',
          engineState: 'running',
          unattendedMode: true,
          checkedAt: new Date().toISOString(),
          summary: {
            total: 0,
            enabled: 0,
            running: 0,
            waiting: 0,
            paused: 0,
            failed: 0,
            idleUnreported: 0,
          },
          tasks: [],
        };
      }
      offlineListCalls += 1;
      if (!offlineRecovered) {
        // Simulate a dead multi-route peer that would otherwise hang for 10-25s.
        return await new Promise(() => {});
      }
      return {
        hostId: 'host-offline',
        hostName: 'Offline Mac',
        engineState: 'running',
        unattendedMode: true,
        checkedAt: new Date().toISOString(),
        summary: {
          total: 0,
          enabled: 0,
          running: 0,
          waiting: 0,
          paused: 0,
          failed: 0,
          idleUnreported: 0,
        },
        tasks: [],
      };
    },
    fetchPeerScheduledTaskCalendar: async (_reg, selector) => {
      const sameTzFrom = new Date(2027, 0, 2, 0, 0, 0, 0).toISOString();
      const sameTzTo = new Date(2027, 0, 2, 23, 59, 59, 999).toISOString();
      if (selector === peerOnlineId) {
        return {
          hostId: 'host-online',
          hostName: 'Online Mac',
          range: 'day',
          from: sameTzFrom,
          to: sameTzTo,
          checkedAt: new Date().toISOString(),
          blocks: [],
        };
      }
      offlineCalCalls += 1;
      if (!offlineRecovered) {
        return await new Promise(() => {});
      }
      return {
        hostId: 'host-offline',
        hostName: 'Offline Mac',
        range: 'day',
        from: sameTzFrom,
        to: sameTzTo,
        checkedAt: new Date().toISOString(),
        blocks: [],
      };
    },
  });

  try {
    // 1. First bulk read caps hanging offline peer at ~120ms and returns all hosts cleanly.
    const t0 = Date.now();
    const first = await controller.listScheduledTasks();
    const elapsed1 = Date.now() - t0;
    assert.ok(elapsed1 < 1000, `expected bounded deadline, got ${elapsed1}ms`);
    assert.equal(onlineListCalls, 1);
    assert.equal(offlineListCalls, 1);
    const offlineHost1 = first.hosts.find((h) => h.hostKey === peerOfflineId);
    assert.ok(offlineHost1);
    assert.equal(offlineHost1.reachable, false);

    // 2. Immediate follow-up calendar & list reads fast-skip the failed offline peer (0 network calls!).
    const t1 = Date.now();
    const cal = await controller.getScheduledTaskCalendar({ range: 'day', date: '2027-01-02' });
    const second = await controller.listScheduledTasks();
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 < 250, `expected instant fast-skip, got ${elapsed2}ms`);
    assert.equal(offlineCalCalls, 0, 'offline peer must be fast-skipped during cooldown');
    assert.equal(offlineListCalls, 1, 'offline peer must not be re-dialed during cooldown');
    assert.equal(cal.hosts.find((h) => h.hostKey === peerOfflineId)?.reachable, false);
    assert.equal(second.hosts.find((h) => h.hostKey === peerOfflineId)?.reachable, false);

    // 3. Peer recovers: explicit force refresh (or targeting that single peer) wakes it up!
    offlineRecovered = true;
    const forced = await controller.listScheduledTasks({ force: true });
    assert.equal(offlineListCalls, 2);
    assert.equal(forced.hosts.find((h) => h.hostKey === peerOfflineId)?.reachable, true);

    // 4. Subsequent non-forced bulk reads now include the recovered peer again.
    const afterRecovery = await controller.getScheduledTaskCalendar({
      range: 'day',
      date: '2027-01-02',
    });
    assert.equal(offlineCalCalls, 1);
    assert.equal(afterRecovery.hosts.find((h) => h.hostKey === peerOfflineId)?.reachable, true);

    // 5. User-disconnected peer is skipped even on bulk force refresh, while single-host target still probes.
    await controller.closePeerConnection(peerOfflineId);
    const bulkForceAfterDisconnect = await controller.listScheduledTasks({ force: true });
    assert.equal(offlineListCalls, 2, 'bulk force must respect USER_DISCONNECTED');
    assert.equal(
      bulkForceAfterDisconnect.hosts.find((h) => h.hostKey === peerOfflineId)?.reachable,
      false,
    );
    const targetedAfterDisconnect = await controller.listScheduledTasks({ hostKey: peerOfflineId });
    assert.equal(offlineListCalls, 3, 'explicit single-host select should probe that peer');
    assert.equal(targetedAfterDisconnect.hosts[0]?.reachable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cron expressions render into user-friendly Chinese descriptions', () => {
  assert.equal(describeCronExpression('0 9 1 * *'), '每月 1 日 09:00');
  assert.equal(describeCronExpression('0 9 1,15 * *'), '每月 1、15 日 09:00');
  assert.equal(describeCronExpression('0 9 1 1 *'), '每年 1 月 1 日 09:00');
  assert.equal(describeCronExpression('0 9 1 */3 *'), '每 3 个月 1 日 09:00');
  assert.equal(describeCronExpression('0 5 * * *'), '每天 05:00');
  assert.equal(describeCronExpression('30 9 * * 1-5'), '工作日 09:30');
  assert.equal(describeCronExpression('0 10 * * 0,6'), '周末 10:00');
  assert.equal(describeCronExpression('30 9 * * 1,3,0'), '每周一、三、日 09:30');
  assert.equal(describeCronExpression('0 */6 * * *'), '每 6 小时');
  assert.equal(describeCronExpression('15 */2 * * *'), '每 2 小时（:15）');
  assert.equal(describeCronExpression('*/15 * * * *'), '每 15 分钟');
  assert.equal(describeCronExpression('*/15 8-18 * * 1-5'), '工作日 08:00–18:59 每 15 分钟');
  assert.equal(describeCronExpression('0 8,20 * * *'), '每天 08:00、20:00');
  assert.equal(describeCronExpression('0 9-17/2 * * 1-5'), '工作日 09:00–17:00 每 2 小时');
  // Complex dom + dow OR semantics remain explicit Cron fallback
  assert.equal(describeCronExpression('0 9 15 * 1'), 'Cron (0 9 15 * 1)');

  // Persisted legacy tasks with humanSummary='Cron (...)' are also humanized on display
  assert.equal(
    scheduleLabel({
      kind: 'cron',
      cron: '0 9 1 * *',
      timezone: 'Asia/Shanghai',
      humanSummary: 'Cron (0 9 1 * *)',
    }),
    '每月 1 日 09:00',
  );
  assert.equal(formatScheduleSummaryText('Cron (0 9 1 * *)'), '每月 1 日 09:00');
  assert.equal(formatScheduleSummaryText('每天 05:00'), '每天 05:00');
});

test('desktop list sorting defaults to enabled-first, supports all columns, friendly mode copy and batch selection', () => {
  const makeEntry = (id, overrides = {}) => ({
    hostKey: overrides.hostKey ?? 'local',
    hostId: overrides.hostId ?? 'host-local',
    hostName: overrides.hostName ?? '本机',
    isLocal: overrides.isLocal ?? true,
    task: {
      id,
      name: overrides.name ?? id,
      agent: overrides.agent ?? 'codex',
      enabled: overrides.enabled ?? true,
      schedule:
        overrides.schedule ??
        normalizeScheduleSpec({ kind: 'daily', timeHHMM: '09:00', timezone: 'Asia/Shanghai' }),
      prompt: 'test',
      sessionMode: 'new-archive',
      completionMode: overrides.completionMode ?? 'auto',
      idleWarnMinutes: 15,
      timeoutMinutes: 60,
      onMissed: 'skip',
      onBusy: 'queue',
      createdAt: overrides.createdAt ?? '2027-01-01T00:00:00.000Z',
      updatedAt: overrides.createdAt ?? '2027-01-01T00:00:00.000Z',
      nextRunAt: overrides.nextRunAt ?? null,
      averageDurationMs: overrides.averageDurationMs ?? null,
      lastRun: overrides.lastRun ?? null,
    },
  });

  const entries = [
    makeEntry('paused-new', {
      name: 'EasyAI 每日生产发布',
      enabled: false,
      createdAt: '2027-01-02T05:00:00.000Z',
      schedule: normalizeScheduleSpec({ kind: 'daily', timeHHMM: '03:00' }),
    }),
    makeEntry('enabled-monthly', {
      name: '腾讯云 COS CDN 证书自动续签',
      enabled: true,
      createdAt: '2027-01-01T01:00:00.000Z',
      nextRunAt: '2027-02-01T01:00:00.000Z',
      averageDurationMs: 180_000,
      schedule: normalizeScheduleSpec({ kind: 'cron', cron: '0 9 1 * *' }),
      lastRun: { status: 'succeeded', startedAt: '2027-01-01T01:00:00.000Z', durationMs: 180_000 },
    }),
    makeEntry('enabled-daily', {
      name: '每日检查并发布 Agent Hub iOS 更新',
      enabled: true,
      createdAt: '2027-01-01T02:00:00.000Z',
      nextRunAt: '2027-01-02T18:00:00.000Z',
      averageDurationMs: 600_000,
      schedule: normalizeScheduleSpec({ kind: 'daily', timeHHMM: '02:00' }),
      lastRun: { status: 'failed', startedAt: '2027-01-02T01:00:00.000Z', durationMs: 600_000 },
    }),
    makeEntry('paused-interval', {
      name: 'EasyAI 每6小时分钟巡检',
      enabled: false,
      createdAt: '2027-01-01T03:00:00.000Z',
      schedule: normalizeScheduleSpec({ kind: 'interval', intervalMinutes: 360 }),
    }),
  ];

  // Default sort: enabled first (soonest nextRunAt first), then paused (newest createdAt first)
  assert.deepEqual(
    sortScheduledTasks(entries, DEFAULT_SCHEDULED_TASK_SORT).map((e) => e.task.id),
    ['enabled-daily', 'enabled-monthly', 'paused-new', 'paused-interval'],
  );

  // Clicking 'enabled' column from default flips straight to paused-first, then resets to default
  const pausedFirst = cycleColumnSort(DEFAULT_SCHEDULED_TASK_SORT, 'enabled');
  assert.deepEqual(pausedFirst, { key: 'enabled', direction: 'desc' });
  assert.deepEqual(
    sortScheduledTasks(entries, pausedFirst)
      .map((e) => e.task.id)
      .slice(0, 2),
    ['paused-new', 'paused-interval'],
  );
  assert.deepEqual(cycleColumnSort(pausedFirst, 'enabled'), DEFAULT_SCHEDULED_TASK_SORT);

  // Next run asc/desc always keeps paused/null tasks at the end
  assert.deepEqual(
    sortScheduledTasks(entries, { key: 'nextRun', direction: 'desc' }).map((e) => e.task.id),
    ['enabled-monthly', 'enabled-daily', 'paused-new', 'paused-interval'],
  );

  // Duration desc/asc always keeps tasks without measured duration at the end
  assert.deepEqual(
    sortScheduledTasks(entries, { key: 'duration', direction: 'desc' })
      .map((e) => e.task.id)
      .slice(0, 2),
    ['enabled-daily', 'enabled-monthly'],
  );
  assert.deepEqual(
    sortScheduledTasks(entries, { key: 'duration', direction: 'asc' })
      .map((e) => e.task.id)
      .slice(0, 2),
    ['enabled-monthly', 'enabled-daily'],
  );

  // Schedule cadence asc: 6h interval -> daily -> monthly
  assert.equal(
    sortScheduledTasks(entries, { key: 'schedule', direction: 'asc' })[0].task.id,
    'paused-interval',
  );
  assert.equal(
    sortScheduledTasks(entries, { key: 'schedule', direction: 'desc' })[0].task.id,
    'enabled-monthly',
  );

  // Status priority asc: failed -> succeeded -> paused
  assert.equal(
    sortScheduledTasks(entries, { key: 'status', direction: 'asc' })[0].task.id,
    'enabled-daily',
  );

  // Target sorting groups by agent then local-first hostName
  const targetEntries = [
    makeEntry('ew-remote', {
      agent: 'easywork',
      hostKey: 'peer-2',
      hostName: 'ThinkPad',
      isLocal: false,
    }),
    makeEntry('agy-remote', {
      agent: 'antigravity',
      hostKey: 'peer-1',
      hostName: 'Mac Mini 24',
      isLocal: false,
    }),
    makeEntry('agy-local', {
      agent: 'antigravity',
      hostKey: 'local',
      hostName: 'Mac Studio',
      isLocal: true,
    }),
    makeEntry('cdx-local', {
      agent: 'codex',
      hostKey: 'local',
      hostName: 'Mac Studio',
      isLocal: true,
    }),
  ];
  assert.deepEqual(
    sortScheduledTasks(targetEntries, { key: 'target', direction: 'asc' }).map((e) => e.task.id),
    ['agy-local', 'agy-remote', 'cdx-local', 'ew-remote'],
  );
  assert.deepEqual(parseSortValue('target:asc'), { key: 'target', direction: 'asc' });
  assert.deepEqual(cycleColumnSort(DEFAULT_SCHEDULED_TASK_SORT, 'target'), {
    key: 'target',
    direction: 'asc',
  });

  // Sort dropdown value round-trip
  assert.equal(sortStateToValue(DEFAULT_SCHEDULED_TASK_SORT), 'default:asc');
  assert.deepEqual(parseSortValue('duration:desc'), { key: 'duration', direction: 'desc' });

  // Plain-language completion mode labels (no opaque jargon)
  assert.equal(completionModeLabel('auto'), '自动结束');
  assert.equal(completionModeLabel('explicit'), '需主动汇报');
  assert.doesNotMatch(completionModeDetailLabel('auto'), /混合收口|显式收口/);
  assert.doesNotMatch(completionModeHint('explicit'), /混合收口|显式收口/);

  // Batch selection summary & Shift+Click range selection
  const sorted = sortScheduledTasks(entries, DEFAULT_SCHEDULED_TASK_SORT);
  const k0 = scheduledTaskSelectionKey(sorted[0]);
  const k2 = scheduledTaskSelectionKey(sorted[2]);
  const ranged = applyRangeSelection(sorted, new Set([k0]), k0, k2, true);
  assert.equal(ranged.size, 3);
  const summary = summarizeBatchSelection(sorted, ranged);
  assert.equal(summary.selectedCount, 3);
  assert.equal(summary.canPauseEntries.length, 2);
  assert.equal(summary.canEnableEntries.length, 1);
  assert.equal(summary.allVisibleSelected, false);
  assert.equal(summary.someVisibleSelected, true);
});

test('desktop scheduled-task helpers suppress modal during local sync and flag auto-recovery', () => {
  const syncingLocal = {
    hostKey: 'local',
    hostId: 'host-local',
    hostName: 'wangbo 的 MacBook Pro',
    isLocal: true,
    supported: true,
    reachable: false,
    syncing: true,
    error: '本机 Host 正在同步更新，稍后将自动刷新',
  };
  const stoppedLocal = {
    hostKey: 'local',
    hostId: 'host-local',
    hostName: 'wangbo 的 MacBook Pro',
    isLocal: true,
    supported: true,
    reachable: false,
    error: '本机 Host 未运行',
  };
  const healthyLocal = {
    hostKey: 'local',
    hostId: 'host-local',
    hostName: 'wangbo 的 MacBook Pro',
    isLocal: true,
    supported: true,
    reachable: true,
  };

  assert.equal(shouldShowScheduledTaskHostNotice(syncingLocal), false);
  assert.equal(scheduledTaskHostLabel(syncingLocal), 'wangbo 的 MacBook Pro（本机）（正在同步）');
  assert.equal(shouldAutoRecoverLocalScheduledHost([syncingLocal]), true);
  assert.equal(shouldShowScheduledTaskHostNotice(stoppedLocal), true);
  assert.equal(shouldAutoRecoverLocalScheduledHost([stoppedLocal]), true);
  assert.equal(shouldShowScheduledTaskHostNotice(healthyLocal), false);
  assert.equal(shouldAutoRecoverLocalScheduledHost([healthyLocal]), false);
});

test('desktop local scheduled tasks & event subscriptions wait across post-update programSync and never leak inbound legacy copy', async () => {
  const dir = createTempDir('sched-post-update-sync-');
  const hostStateDir = join(dir, 'host-state');
  mkdirSync(hostStateDir, { recursive: true, mode: 0o700 });
  const sockDir = mkdtempSync(join('/tmp', 'ah-sched-sync-'));
  chmodSync(sockDir, 0o700);
  const sockPath = join(sockDir, 'a.sock');
  const hostId = '11111111-2222-4333-8444-555555555556';
  writeFileSync(join(hostStateDir, 'runtime.json'), JSON.stringify({ hostId }), { mode: 0o600 });
  writeFileSync(
    join(hostStateDir, 'host-agent.plist'),
    '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict/></plist>\n',
    { mode: 0o600 },
  );
  const hostTarget = {
    hostId,
    hostName: 'wangbo 的 MacBook Pro',
    platform: process.platform,
    arch: process.arch,
    agentId: 'codex',
    workspaceId: hostId,
    runtimeId: 'desktop-runtime',
  };

  let adminServer = null;
  try {
    const connections = new PrivateConnections(join(dir, 'connections'));
    const engine = new ScheduledTaskEngine({
      directory: join(dir, 'schedules'),
      hostId,
      hostName: hostTarget.hostName,
      dispatcher: {
        async dispatch() {
          return {
            state: 'running',
            threadId: 'thr-1',
            conversationId: null,
            turnId: 'turn-1',
            sessionTitle: 'test',
          };
        },
      },
      autoStart: false,
    });
    engine.createTask({
      name: '升级后自动巡检',
      agent: 'codex',
      schedule: { kind: 'daily', timeHHMM: '09:00', timezone: 'Asia/Shanghai' },
      prompt: '检查状态',
    });

    const store = new DesktopManagerStore(join(dir, 'store'), { allowPlaintextFallback: true });
    let releaseSync;
    const syncGate = new Promise((resolveGate) => {
      releaseSync = resolveGate;
    });

    const controller = new HostDesktopServiceController(store, {
      hostStateDir,
      serviceLabel: 'com.codexmanage.test.sched-sync',
      loginAgentsDir: join(dir, 'launch-agents'),
      unifiedConfigDir: dir,
      managedRuntimeSource: join(dir, 'runtime-src'),
      localAdminEndpointOverride: sockPath,
      localPostSyncRetryDelayMs: 30,
      localPostSyncRetryTimeoutMs: 1_500,
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
      runManagedProgram: async () => {
        await syncGate;
        // Simulate Host finishing restart and binding local-admin socket ~60ms AFTER programSync returns
        setTimeout(() => {
          void startHostLocalAdminServer({
            directory: sockDir,
            endpoint: sockPath,
            connections,
            target: () => hostTarget,
            scheduledTasks: engine,
          }).then((srv) => {
            adminServer = srv;
          });
        }, 60);
        return {
          version: 1,
          operationId: 'op-sync-1',
          kind: 'start',
          state: 'confirmed',
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          desiredListening: true,
          loginAutostartPreference: true,
        };
      },
    });

    // 1. Start post-update programSync while local-admin socket is still absent (old Host stopped).
    const syncPromise = controller.reconcileInstalledProgram();

    // Non-blocking startup probes (inbound/grants) must NOT stall confirmRendererReady or flash legacy notice while syncing.
    const inboundDuringSync = await controller.listInboundBindings();
    assert.equal(inboundDuringSync.supported, true);
    assert.equal(inboundDuringSync.legacyNotice, undefined);
    const grantsDuringSync = await controller.listAccessGrants();
    assert.equal(grantsDuringSync.supported, true);
    assert.equal(grantsDuringSync.legacyNotice, undefined);

    // 2. Scheduled tasks & calendar called mid-sync wait cleanly for sync + delayed socket bind.
    const listPromise = controller.listScheduledTasks();
    const calPromise = controller.getScheduledTaskCalendar({ range: 'day', date: '2027-01-02' });
    await new Promise((r) => setTimeout(r, 40));
    releaseSync();

    const [, listRes, calRes] = await Promise.all([syncPromise, listPromise, calPromise]);
    const localHost = listRes.hosts.find((h) => h.isLocal);
    assert.ok(localHost);
    assert.equal(localHost.reachable, true);
    assert.equal(localHost.supported, true);
    assert.equal(localHost.error, undefined);
    assert.equal(listRes.tasks.length, 1);
    assert.equal(listRes.tasks[0].task.name, '升级后自动巡检');
    assert.equal(calRes.hosts.find((h) => h.isLocal)?.reachable, true);

    // 3. When local Host is genuinely stopped (no active sync and socket absent), report "本机 Host 未运行"
    //    instead of leaking "此 Host 版本不提供本机授权列表".
    await adminServer?.close();
    adminServer = null;
    const stoppedController = new HostDesktopServiceController(store, {
      hostStateDir,
      serviceLabel: 'com.codexmanage.test.sched-stopped',
      loginAgentsDir: join(dir, 'launch-agents'),
      unifiedConfigDir: dir,
      localAdminEndpointOverride: sockPath,
      localPostSyncRetryDelayMs: 20,
      localPostSyncRetryTimeoutMs: 120,
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
    });
    const stoppedRes = await stoppedController.listScheduledTasks();
    const stoppedLocal = stoppedRes.hosts.find((h) => h.isLocal);
    assert.ok(stoppedLocal);
    assert.equal(stoppedLocal.reachable, false);
    assert.equal(stoppedLocal.supported, true);
    assert.equal(stoppedLocal.error, '本机 Host 未运行');
    assert.doesNotMatch(stoppedLocal.error ?? '', /不提供本机授权列表/);

    const stoppedEvents = await stoppedController.listEventSubscriptions({ hostKey: 'local' });
    assert.equal(stoppedEvents.error, '本机 Host 未运行');
    assert.equal(stoppedEvents.hosts.find((h) => h.isLocal)?.supported, true);

    // 4. If programSync exceeds the bounded wait window, return syncing=true so UI never pops an error modal.
    let releaseSlowSync;
    const slowSyncGate = new Promise((resolveGate) => {
      releaseSlowSync = resolveGate;
    });
    const slowController = new HostDesktopServiceController(store, {
      hostStateDir,
      serviceLabel: 'com.codexmanage.test.sched-slow-sync',
      loginAgentsDir: join(dir, 'launch-agents'),
      unifiedConfigDir: dir,
      managedRuntimeSource: join(dir, 'runtime-src'),
      localAdminEndpointOverride: sockPath,
      localPostSyncRetryDelayMs: 20,
      localPostSyncRetryTimeoutMs: 100,
      probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
      runManagedProgram: async () => {
        await slowSyncGate;
        return undefined;
      },
    });
    const slowSyncPromise = slowController.reconcileInstalledProgram();
    const syncingRes = await slowController.listScheduledTasks();
    const syncingLocal = syncingRes.hosts.find((h) => h.isLocal);
    assert.ok(syncingLocal);
    assert.equal(syncingLocal.syncing, true);
    assert.equal(shouldShowScheduledTaskHostNotice(syncingLocal), false);
    assert.equal(shouldAutoRecoverLocalScheduledHost(syncingRes.hosts), true);
    assert.doesNotMatch(syncingLocal.error ?? '', /不提供本机授权列表/);
    releaseSlowSync();
    await slowSyncPromise;
  } finally {
    await adminServer?.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(sockDir, { recursive: true, force: true });
  }
});

test('desktop selected-day automation panel helper links tasks and headings to the chosen date', () => {
  const now = new Date(2027, 0, 2, 19, 30, 0, 0); // Sat Jan 2, 2027 19:30 local
  const today = new Date(2027, 0, 2, 0, 0, 0, 0);
  const yesterday = new Date(2027, 0, 1, 0, 0, 0, 0);
  const prevYear = new Date(2026, 11, 31, 0, 0, 0, 0);
  const sunday = new Date(2027, 0, 3, 0, 0, 0, 0);
  const monday = new Date(2027, 0, 4, 0, 0, 0, 0);
  const jan9 = new Date(2027, 0, 9, 0, 0, 0, 0);

  assert.equal(isPastLocalDay(today, now), false);
  assert.equal(isPastLocalDay(jan9, now), false);
  assert.equal(isPastLocalDay(yesterday, now), true);

  assert.equal(formatSelectedDayAutomationHeading(today, now), '今日自动化');
  assert.equal(formatSelectedDayAutomationHeading(jan9, now), '1月9日 自动化');
  assert.equal(formatSelectedDayAutomationHeading(prevYear, now), '2026年12月31日 自动化');

  const makeEntry = (id, schedule, overrides = {}) => ({
    hostKey: overrides.hostKey ?? 'local',
    isLocal: overrides.isLocal ?? true,
    task: {
      id,
      name: overrides.name ?? id,
      agent: 'antigravity',
      prompt: 'check',
      schedule: normalizeScheduleSpec(schedule),
      enabled: overrides.enabled ?? true,
      completionMode: 'hybrid',
      sessionMode: 'new-archive',
      idleWarnMinutes: 15,
      timeoutMinutes: 60,
      onMissed: 'skip',
      createdAt: overrides.createdAt ?? new Date(2027, 0, 1, 8, 0, 0, 0).toISOString(),
      updatedAt: new Date(2027, 0, 1, 8, 0, 0, 0).toISOString(),
      nextRunAt: overrides.nextRunAt ?? null,
      lastRun: overrides.lastRun ?? null,
    },
  });

  const interval30 = makeEntry('interval-30m', { kind: 'interval', intervalMinutes: 30 });
  const daily09RanToday = makeEntry(
    'daily-09-ran-today',
    { kind: 'daily', timeHHMM: '09:00' },
    {
      nextRunAt: new Date(2027, 0, 3, 9, 0, 0, 0).toISOString(),
      lastRun: {
        runId: 'run-daily-09',
        scheduleId: 'daily-09-ran-today',
        operationId: 'op-1',
        hostId: 'host-local',
        agent: 'antigravity',
        triggerSource: 'schedule',
        completionMode: 'hybrid',
        status: 'succeeded',
        scheduledAt: new Date(2027, 0, 2, 9, 0, 0, 0).toISOString(),
        startedAt: new Date(2027, 0, 2, 9, 0, 0, 0).toISOString(),
        finishedAt: new Date(2027, 0, 2, 9, 5, 0, 0).toISOString(),
        updatedAt: new Date(2027, 0, 2, 9, 5, 0, 0).toISOString(),
      },
    },
  );
  // Created after 09:00 today with no run today -> must NOT appear on today, MUST appear on future days.
  const daily09CreatedLate = makeEntry(
    'daily-09-created-late',
    { kind: 'daily', timeHHMM: '09:00' },
    {
      createdAt: new Date(2027, 0, 2, 19, 30, 0, 0).toISOString(),
      nextRunAt: new Date(2027, 0, 3, 9, 0, 0, 0).toISOString(),
    },
  );
  // Newly created 12h interval at 15:00 today -> first trigger is tomorrow 03:00 (not creation time!).
  const interval12hNew = makeEntry(
    'interval-12h-new',
    { kind: 'interval', intervalMinutes: 720 },
    {
      createdAt: new Date(2027, 0, 2, 15, 0, 0, 0).toISOString(),
      nextRunAt: null,
    },
  );
  // Newly created 30m interval at 23:50 today -> first trigger is tomorrow 00:20, not today.
  const lateNightNow = new Date(2027, 0, 2, 23, 50, 0, 0);
  const interval30LateNight = makeEntry(
    'interval-30m-late',
    { kind: 'interval', intervalMinutes: 30 },
    {
      createdAt: lateNightNow.toISOString(),
      nextRunAt: new Date(2027, 0, 3, 0, 20, 0, 0).toISOString(),
    },
  );
  // Past one-shot today that never ran -> must NOT appear on today.
  const expiredOnceToday = makeEntry('expired-once-today', {
    kind: 'once',
    onceAt: new Date(2027, 0, 2, 9, 0, 0, 0).toISOString(),
  });
  const daily21Later = makeEntry(
    'daily-21-later',
    { kind: 'daily', timeHHMM: '21:00' },
    { nextRunAt: new Date(2027, 0, 2, 21, 0, 0, 0).toISOString() },
  );
  const weekdays09 = makeEntry('weekdays-09', { kind: 'weekdays', timeHHMM: '09:00' });
  const onceJan9 = makeEntry('once-jan9', {
    kind: 'once',
    onceAt: new Date(2027, 0, 9, 10, 0, 0, 0).toISOString(),
  });
  const pausedDaily = makeEntry(
    'paused-daily',
    { kind: 'daily', timeHHMM: '11:00' },
    { enabled: false },
  );
  const completedOnceToday = makeEntry(
    'completed-once-today',
    { kind: 'once', onceAt: new Date(2027, 0, 2, 14, 0, 0, 0).toISOString() },
    { enabled: false },
  );
  const invalidCron = {
    hostKey: 'local',
    isLocal: true,
    task: {
      ...daily21Later.task,
      id: 'invalid-cron',
      nextRunAt: null,
      schedule: { kind: 'cron', cron: 'bad cron', timezone: 'Asia/Shanghai', humanSummary: 'bad' },
    },
  };

  const allEntries = [
    interval30,
    daily09RanToday,
    daily09CreatedLate,
    interval12hNew,
    expiredOnceToday,
    daily21Later,
    weekdays09,
    onceJan9,
    pausedDaily,
    completedOnceToday,
    invalidCron,
  ];

  const todayBlocks = [
    {
      hostKey: 'local',
      block: {
        scheduleId: 'completed-once-today',
        kind: 'run',
        startAt: new Date(2027, 0, 2, 14, 0, 0, 0).toISOString(),
        endAt: new Date(2027, 0, 2, 14, 10, 0, 0).toISOString(),
      },
    },
  ];
  // Sat Jan 2 19:30: includes 30m interval, daily that ran at 09:00, daily scheduled at 21:00, and
  // completed once that ran today; excludes late-created daily 09:00, newly created 12h interval
  // (first run tomorrow 03:00), expired un-run once, weekday-only, Jan 9 once, paused, and bad cron.
  assert.deepEqual(
    filterTasksForSelectedDay(allEntries, todayBlocks, today, now).map((e) => e.task.id),
    ['interval-30m', 'daily-09-ran-today', 'daily-21-later', 'completed-once-today'],
  );

  // Late-night 23:50 creation of 30m interval: not on Jan 2, yes on Jan 3.
  assert.deepEqual(
    filterTasksForSelectedDay([interval30LateNight], [], today, lateNightNow).map((e) => e.task.id),
    [],
  );
  assert.deepEqual(
    filterTasksForSelectedDay([interval30LateNight], [], sunday, lateNightNow).map(
      (e) => e.task.id,
    ),
    ['interval-30m-late'],
  );

  // Cross-midnight upcoming block starting Sat 23:50 and ending Sun 00:15 must NOT bleed into Sun.
  const satLateOnce = makeEntry('sat-late-once', {
    kind: 'once',
    onceAt: new Date(2027, 0, 2, 23, 50, 0, 0).toISOString(),
  });
  const satLateBlock = [
    {
      hostKey: 'local',
      block: {
        scheduleId: 'sat-late-once',
        kind: 'upcoming',
        startAt: new Date(2027, 0, 2, 23, 50, 0, 0).toISOString(),
        endAt: new Date(2027, 0, 3, 0, 15, 0, 0).toISOString(),
      },
    },
  ];
  assert.deepEqual(
    filterTasksForSelectedDay([satLateOnce], satLateBlock, today, now).map((e) => e.task.id),
    ['sat-late-once'],
  );
  assert.deepEqual(
    filterTasksForSelectedDay([satLateOnce], satLateBlock, sunday, now).map((e) => e.task.id),
    [],
  );

  // Mon Jan 4: includes weekday-only task and daily tasks, excludes Jan 9 once and completed-today once.
  assert.deepEqual(
    filterTasksForSelectedDay(allEntries, [], monday, now).map((e) => e.task.id),
    [
      'interval-30m',
      'daily-09-ran-today',
      'daily-09-created-late',
      'interval-12h-new',
      'daily-21-later',
      'weekdays-09',
    ],
  );

  // Sat Jan 9: includes Jan 9 one-shot task, excludes weekday-only and paused tasks.
  assert.deepEqual(
    filterTasksForSelectedDay(allEntries, [], jan9, now).map((e) => e.task.id),
    [
      'interval-30m',
      'daily-09-ran-today',
      'daily-09-created-late',
      'interval-12h-new',
      'daily-21-later',
      'once-jan9',
    ],
  );

  // Cross-timezone remote host: remote weekly cron trusts remote Host calendar projection/nextRunAt
  // instead of re-evaluating remote cron in the client's local timezone, while remote intervals still work.
  const monEarlyLocal = new Date(2027, 0, 4, 4, 0, 0, 0).toISOString();
  const remoteWeekly = makeEntry(
    'remote-weekly-sun-utc',
    { kind: 'weekly', weekday: 0, timeHHMM: '20:00', timezone: 'UTC' },
    { hostKey: 'peer-utc', isLocal: false, nextRunAt: monEarlyLocal },
  );
  const remoteInterval = makeEntry(
    'remote-interval-30m',
    { kind: 'interval', intervalMinutes: 30 },
    { hostKey: 'peer-utc', isLocal: false },
  );
  const remoteUpcomingBlock = [
    {
      hostKey: 'peer-utc',
      block: {
        scheduleId: 'remote-weekly-sun-utc',
        kind: 'upcoming',
        startAt: monEarlyLocal,
        endAt: new Date(Date.parse(monEarlyLocal) + 25 * 60_000).toISOString(),
      },
    },
  ];
  assert.deepEqual(
    filterTasksForSelectedDay([remoteWeekly, remoteInterval], remoteUpcomingBlock, sunday, now).map(
      (e) => e.task.id,
    ),
    ['remote-interval-30m'],
  );
  assert.deepEqual(
    filterTasksForSelectedDay([remoteWeekly, remoteInterval], remoteUpcomingBlock, monday, now).map(
      (e) => e.task.id,
    ),
    ['remote-weekly-sun-utc', 'remote-interval-30m'],
  );

  // Cross-timezone remote host: remote weekly cron wraps weekday cleanly on cross-midnight drag,
  // while weekdays/monthly/custom cron return null instead of silently clamping to 23:59.
  assert.deepEqual(
    buildShiftedSchedulePatch(
      {
        kind: 'weekly',
        cron: '30 23 * * 0',
        timezone: 'UTC',
        timeHHMM: '23:30',
        weekday: 0,
        humanSummary: '每周日 23:30',
      },
      new Date(2027, 0, 4),
      7 * 60 + 30,
      9 * 60 + 30,
    ),
    {
      kind: 'weekly',
      timeHHMM: '01:30',
      weekday: 1,
      timezone: 'UTC',
    },
  );
  assert.equal(
    buildShiftedSchedulePatch(
      {
        kind: 'weekdays',
        cron: '30 23 * * 1-5',
        timezone: 'UTC',
        timeHHMM: '23:30',
        humanSummary: '工作日 23:30',
      },
      new Date(2027, 0, 4),
      7 * 60 + 30,
      9 * 60 + 30,
    ),
    null,
  );

  // Remote high-frequency cron (e.g. */10 * * * 0 in UTC) that exceeds Host's 90-block projection cap
  // still matches the client's local day window via IANA timezone evaluation.
  const shanghaiJan4Start = Date.parse('2027-01-03T16:00:00.000Z');
  const shanghaiJan4End = Date.parse('2027-01-04T15:59:59.999Z');
  assert.equal(
    hasCronOccurrenceInTimeZoneRange('*/10 * * * 0', 'UTC', shanghaiJan4Start, shanghaiJan4End),
    true,
  );
  assert.equal(
    hasCronOccurrenceInTimeZoneRange(
      '0 20 * * 0',
      'UTC',
      Date.parse('2027-01-02T16:00:00.000Z'),
      Date.parse('2027-01-03T15:59:59.999Z'),
    ),
    false,
  );

  // Stale upcoming block or createdAt-projected interval block MUST NOT override authoritative nextRunAt > dayEndMs.
  const editedDailyNowTomorrow = makeEntry(
    'edited-daily-tomorrow',
    { kind: 'daily', timeHHMM: '09:00' },
    {
      nextRunAt: new Date(2027, 0, 3, 9, 0, 0, 0).toISOString(),
    },
  );
  const staleUpcomingBlock = [
    {
      hostKey: 'local',
      block: {
        scheduleId: 'edited-daily-tomorrow',
        kind: 'upcoming',
        startAt: new Date(2027, 0, 2, 15, 0, 0, 0).toISOString(),
        endAt: new Date(2027, 0, 2, 15, 25, 0, 0).toISOString(),
      },
    },
  ];
  assert.deepEqual(
    filterTasksForSelectedDay([editedDailyNowTomorrow], staleUpcomingBlock, today, now).map(
      (e) => e.task.id,
    ),
    [],
  );
  const interval120LateNight = makeEntry(
    'interval-120m-late',
    { kind: 'interval', intervalMinutes: 120 },
    {
      createdAt: lateNightNow.toISOString(),
      nextRunAt: new Date(2027, 0, 3, 1, 50, 0, 0).toISOString(),
    },
  );
  const bogusCreatedAtUpcoming = [
    {
      hostKey: 'local',
      block: {
        scheduleId: 'interval-120m-late',
        kind: 'upcoming',
        startAt: lateNightNow.toISOString(),
        endAt: new Date(lateNightNow.getTime() + 25 * 60_000).toISOString(),
      },
    },
  ];
  assert.deepEqual(
    filterTasksForSelectedDay(
      [interval120LateNight],
      bogusCreatedAtUpcoming,
      today,
      lateNightNow,
    ).map((e) => e.task.id),
    [],
  );

  // Adjacent remote date calculation triggers extra fetches ONLY when remote window does not cover local day.
  const localJan4Start = new Date(2027, 0, 4, 0, 0, 0, 0).toISOString();
  const localJan4End = new Date(2027, 0, 4, 23, 59, 59, 999).toISOString();
  assert.deepEqual(
    resolveAdjacentRemoteCalendarDates('day', '2027-01-04', localJan4Start, localJan4End),
    [],
  );
  const behindFrom = new Date(
    new Date(2027, 0, 4, 0, 0, 0, 0).getTime() + 8 * 3600_000,
  ).toISOString();
  const behindTo = new Date(
    new Date(2027, 0, 4, 23, 59, 59, 999).getTime() + 8 * 3600_000,
  ).toISOString();
  assert.deepEqual(resolveAdjacentRemoteCalendarDates('day', '2027-01-04', behindFrom, behindTo), [
    '2027-01-03',
  ]);
  const aheadFrom = new Date(
    new Date(2027, 0, 4, 0, 0, 0, 0).getTime() - 8 * 3600_000,
  ).toISOString();
  const aheadTo = new Date(
    new Date(2027, 0, 4, 23, 59, 59, 999).getTime() - 8 * 3600_000,
  ).toISOString();
  assert.deepEqual(resolveAdjacentRemoteCalendarDates('day', '2027-01-04', aheadFrom, aheadTo), [
    '2027-01-05',
  ]);

  // Past day (Jan 1): only includes tasks that actually had a run block on Jan 1.
  const yesterdayBlocks = [
    {
      hostKey: 'local',
      block: {
        scheduleId: 'paused-daily',
        kind: 'run',
        startAt: new Date(2027, 0, 1, 11, 0, 0, 0).toISOString(),
        endAt: new Date(2027, 0, 1, 11, 5, 0, 0).toISOString(),
      },
    },
  ];
  assert.deepEqual(
    filterTasksForSelectedDay(allEntries, yesterdayBlocks, yesterday, now).map((e) => e.task.id),
    ['paused-daily'],
  );
  assert.deepEqual(
    filterTasksForSelectedDay(allEntries, [], yesterday, now).map((e) => e.task.id),
    [],
  );
});

test('service-controller merges adjacent remote calendar day when remote timezone window does not cover local day', async () => {
  const dir = createTempDir('scheduled-tasks-cross-tz-');
  const unifiedDir = join(dir, 'unified');
  const store = new DesktopManagerStore(join(dir, 'store'));
  const registry = new UnifiedPeerRegistry(unifiedDir);
  const peerUtcId = JSON.stringify(['codex', 'host-utc', 'host-utc', 'desktop-runtime']);
  registry.upsertPeer({
    id: peerUtcId,
    agentId: 'codex',
    name: 'UTC Server',
    target: {
      agentId: 'codex',
      hostId: 'host-utc',
      workspaceId: 'host-utc',
      runtimeId: 'desktop-runtime',
    },
    routes: [{ kind: 'lan', endpoint: 'https://192.0.2.99:8796', active: true }],
    capabilities: [],
    authorizationStatus: 'authorized',
    trustedFingerprint: 'cd'.repeat(32),
    fingerprint: 'cd'.repeat(32),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const requestedDates = [];
  const localJan4StartMs = new Date(2027, 0, 4, 0, 0, 0, 0).getTime();
  const localJan4EndMs = new Date(2027, 0, 4, 23, 59, 59, 999).getTime();
  // Simulate a remote peer 8 hours behind local time: its "2027-01-04" starts at local 08:00,
  // so local 04:00 lives on the remote peer's "2027-01-03" day response.
  const crossTzEventStart = new Date(localJan4StartMs + 4 * 3600_000).toISOString();
  const crossTzEventEnd = new Date(localJan4StartMs + 4 * 3600_000 + 25 * 60_000).toISOString();
  const sameDayEventStart = new Date(localJan4StartMs + 12 * 3600_000).toISOString();
  const sameDayEventEnd = new Date(localJan4StartMs + 12 * 3600_000 + 25 * 60_000).toISOString();

  const controller = new HostDesktopServiceController(store, {
    hostStateDir: join(dir, 'host-state'),
    serviceLabel: 'com.codexmanage.test.cross-tz',
    loginAgentsDir: join(dir, 'launch-agents'),
    unifiedConfigDir: unifiedDir,
    probeLocalEasyWork: async () => ({ listening: false, endpoint: null }),
    fetchPeerScheduledTaskCalendar: async (_reg, _selector, params) => {
      requestedDates.push(params.date);
      if (params.date === '2027-01-04') {
        return {
          hostId: 'host-utc',
          hostName: 'UTC Server',
          range: 'day',
          from: new Date(localJan4StartMs + 8 * 3600_000).toISOString(),
          to: new Date(localJan4EndMs + 8 * 3600_000).toISOString(),
          checkedAt: new Date().toISOString(),
          blocks: [
            {
              blockId: 'up:sched-midday:1',
              kind: 'upcoming',
              scheduleId: 'sched-midday',
              hostId: 'host-utc',
              hostName: 'UTC Server',
              agent: 'codex',
              taskName: 'Midday Remote',
              scheduleSummary: '每天 04:00',
              startAt: sameDayEventStart,
              endAt: sameDayEventEnd,
              durationMs: 25 * 60_000,
              durationSource: 'default_slot',
              status: 'scheduled',
              completionMode: 'hybrid',
              enabled: true,
              summary: null,
              errorMessage: null,
            },
          ],
        };
      }
      return {
        hostId: 'host-utc',
        hostName: 'UTC Server',
        range: 'day',
        from: new Date(localJan4StartMs - 16 * 3600_000).toISOString(),
        to: new Date(localJan4EndMs - 16 * 3600_000).toISOString(),
        checkedAt: new Date().toISOString(),
        blocks: [
          {
            blockId: 'up:sched-early:1',
            kind: 'upcoming',
            scheduleId: 'sched-early',
            hostId: 'host-utc',
            hostName: 'UTC Server',
            agent: 'codex',
            taskName: 'Weekly Sunday UTC',
            scheduleSummary: '每周日 20:00',
            startAt: crossTzEventStart,
            endAt: crossTzEventEnd,
            durationMs: 25 * 60_000,
            durationSource: 'default_slot',
            status: 'scheduled',
            completionMode: 'hybrid',
            enabled: true,
            summary: null,
            errorMessage: null,
          },
          // Duplicate blockId to confirm deduplication
          {
            blockId: 'up:sched-midday:1',
            kind: 'upcoming',
            scheduleId: 'sched-midday',
            hostId: 'host-utc',
            hostName: 'UTC Server',
            agent: 'codex',
            taskName: 'Midday Remote',
            scheduleSummary: '每天 04:00',
            startAt: sameDayEventStart,
            endAt: sameDayEventEnd,
            durationMs: 25 * 60_000,
            durationSource: 'default_slot',
            status: 'scheduled',
            completionMode: 'hybrid',
            enabled: true,
            summary: null,
            errorMessage: null,
          },
        ],
      };
    },
  });

  try {
    const snap = await controller.getScheduledTaskCalendar({
      hostKey: peerUtcId,
      range: 'day',
      date: '2027-01-04',
    });
    assert.deepEqual(requestedDates, ['2027-01-04', '2027-01-03']);
    assert.deepEqual(
      snap.blocks.map((entry) => entry.block.blockId),
      ['up:sched-early:1', 'up:sched-midday:1'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
