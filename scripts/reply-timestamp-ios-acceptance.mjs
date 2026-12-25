import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { antigravityDesktop } from '../apps/host-agent/dist/antigravity/routes.js';

function writePrivateJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

function writeJsonl(file, items) {
  writeFileSync(file, items.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
}

function formatExpected24h(date, now) {
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return hhmm;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${hhmm}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${hhmm}`;
  }
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${hhmm}`;
}

function findSimulatorRuntimeAndType(env) {
  const raw = JSON.parse(
    execFileSync('xcrun', ['simctl', 'list', '-j', 'runtimes', 'devicetypes'], {
      encoding: 'utf8',
      env,
    }),
  );
  const runtime =
    raw.runtimes.find((r) => r.isAvailable && r.platform === 'iOS') ??
    raw.runtimes.find((r) => r.isAvailable && r.identifier.includes('iOS'));
  assert.ok(runtime, 'No available iOS Simulator runtime found');
  const deviceType =
    raw.devicetypes.find((d) => d.identifier.includes('iPhone-16-Pro')) ??
    raw.devicetypes.find((d) => d.productFamily === 'iPhone');
  assert.ok(deviceType, 'No available iPhone simulator device type found');
  return { runtimeId: runtime.identifier, deviceTypeId: deviceType.identifier };
}

const developerDir =
  process.env.DEVELOPER_DIR && !process.env.DEVELOPER_DIR.includes('CommandLineTools')
    ? process.env.DEVELOPER_DIR
    : '/Applications/Xcode.app/Contents/Developer';
const env = {
  ...process.env,
  DEVELOPER_DIR: developerDir,
  GRADLE_USER_HOME: process.env.GRADLE_USER_HOME ?? resolve('.local/gradle-home'),
};

const root = mkdtempSync(join(tmpdir(), 'reply-timestamp-ios-acceptance-'));
const dataRoot = join(root, 'antigravity-data');
const bridgeDir = join(root, 'antigravity-bridge');
const bindingFile = join(root, 'binding.json');
const resultBundle = resolve('.local', `reply-timestamp-ios-${Date.now()}.xcresult`);
const screenshotDir = process.env.REPLY_TIMESTAMP_SCREENSHOT_DIR ?? '';
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

const hostId = '25d82f80-4d26-4e37-a71a-30aa3f5bd8bf';
const projectId = '290f2c50-2271-4a04-9c06-b73b2850d627';
const convAlpha = 'aaaaaaaa-1111-4111-8111-111111111111';
const codexProjectId = '01a11523-9e46-78a3-b6ff-4ed0229efe3b';
const codexThreadId = '01a265ca-96c6-7f40-af76-0b3383a9abeb';
const authToken = 'isolated-reply-timestamp-token';

const codexTarget = {
  agentId: 'codex',
  hostId,
  workspaceId: 'isolated-ws',
  runtimeId: 'desktop-runtime',
};

mkdirSync(join(dataRoot, 'brain', convAlpha, '.system_generated', 'logs'), { recursive: true });
mkdirSync(bridgeDir, { recursive: true });
mkdirSync(resolve('.local'), { recursive: true });

writePrivateJson(bindingFile, {
  mode: 'machine-v2',
  directory: bridgeDir,
  dataRoot,
});
writePrivateJson(join(bridgeDir, 'heartbeat.json'), {
  mode: 'machine-v2',
  startedAt: Date.now(),
  hasConversationService: true,
});

const olderDate = new Date('2026-10-15T14:05:00Z');
let fixtureNow = new Date();
let twoHoursAgo = new Date(fixtureNow.getTime() - 2 * 60 * 60 * 1000);
let fiveMinAgo = new Date(fixtureNow.getTime() - 5 * 60 * 1000 - 15 * 1000);
let twelveMinAgo = new Date(fixtureNow.getTime() - 12 * 60 * 1000 - 15 * 1000);
let expectedCodexOlder = formatExpected24h(olderDate, fixtureNow);
let expectedCodex2h = formatExpected24h(twoHoursAgo, fixtureNow);
let expectedAgy2h = formatExpected24h(twoHoursAgo, fixtureNow);

function writeDynamicFixtures(nowDate) {
  fixtureNow = nowDate;
  twoHoursAgo = new Date(nowDate.getTime() - 2 * 60 * 60 * 1000);
  fiveMinAgo = new Date(nowDate.getTime() - 5 * 60 * 1000 - 2 * 1000);
  twelveMinAgo = new Date(nowDate.getTime() - 12 * 60 * 1000 - 2 * 1000);
  const justNow = new Date(nowDate.getTime() + 20 * 1000);
  expectedCodexOlder = formatExpected24h(olderDate, nowDate);
  expectedCodex2h = formatExpected24h(twoHoursAgo, nowDate);
  expectedAgy2h = formatExpected24h(twoHoursAgo, nowDate);

  writePrivateJson(join(bridgeDir, 'conversations.json'), {
    updatedAt: Date.now(),
    projectCompleteness: 'full',
    conversations: [
      {
        id: convAlpha,
        title: 'Antigravity Timestamp Check',
        summary: 'Timestamp test conversation',
        projectId,
        runState: 'RUN_STATE_IDLE',
        updateTime: nowDate.toISOString(),
      },
    ],
    projects: [
      {
        id: projectId,
        name: 'codex-manage',
        path: '/tmp/codex-manage',
        roots: ['/tmp/codex-manage'],
      },
    ],
  });

  writeJsonl(join(dataRoot, 'brain', convAlpha, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: twoHoursAgo.toISOString(),
      content: 'Antigravity 2h prompt',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: twoHoursAgo.toISOString(),
      content: 'Antigravity 2h reply (24h time)',
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: twelveMinAgo.toISOString(),
      content: 'Antigravity 12m prompt',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: twelveMinAgo.toISOString(),
      content: 'Antigravity 12m reply (relative minutes)',
    },
    {
      step_index: 4,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: justNow.toISOString(),
      content: 'Antigravity just-now prompt',
    },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      created_at: justNow.toISOString(),
      content: 'Antigravity just-now reply',
    },
  ]);
}
writeDynamicFixtures(new Date());

const agyRouter = antigravityDesktop(bindingFile, codexTarget, {
  hasSubscribers: false,
  publish: async () => {},
});

function buildCodexHistorySnapshot() {
  return {
    readTarget: codexTarget,
    hostId,
    threadId: codexThreadId,
    messages: [
      {
        id: 'codex-user-older',
        role: 'user',
        kind: 'userMessage',
        text: 'Codex older prompt',
        files: [],
        status: 'completed',
        runId: 'turn-older',
        createdAt: olderDate.toISOString(),
      },
      {
        id: 'codex-reply-older',
        role: 'assistant',
        kind: 'agentMessage',
        text: 'Codex older reply (MM/dd HH:mm)',
        files: [],
        status: 'completed',
        runId: 'turn-older',
        createdAt: olderDate.toISOString(),
      },
      {
        id: 'codex-user-2h',
        role: 'user',
        kind: 'userMessage',
        text: 'Codex 2h prompt',
        files: [],
        status: 'completed',
        runId: 'turn-2h',
        createdAt: twoHoursAgo.toISOString(),
      },
      {
        id: 'codex-reply-2h',
        role: 'assistant',
        kind: 'agentMessage',
        text: 'Codex 2h reply (24h HH:mm)',
        files: [],
        status: 'completed',
        runId: 'turn-2h',
        createdAt: twoHoursAgo.toISOString(),
      },
      {
        id: 'codex-user-5m',
        role: 'user',
        kind: 'userMessage',
        text: 'Codex 5m prompt',
        files: [],
        status: 'completed',
        runId: 'turn-5m',
        createdAt: fiveMinAgo.toISOString(),
      },
      {
        id: 'codex-reply-5m',
        role: 'assistant',
        kind: 'agentMessage',
        text: 'Codex 5m reply (relative minutes)',
        files: [],
        status: 'completed',
        runId: 'turn-5m',
        createdAt: fiveMinAgo.toISOString(),
      },
    ],
    nextCursor: null,
    runtime: {
      state: 'idle',
      turnId: null,
      plan: [],
      error: null,
      approvals: [],
      receipts: [],
      canControl: true,
    },
    epoch: 'codex-epoch-1',
    cursor: 1,
  };
}

const hostServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/fixture') {
    writeDynamicFixtures(new Date());
    const port = hostServer.address().port;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        endpoint: `http://127.0.0.1:${port}`,
        token: authToken,
        hostId,
        expectedCodexOlder,
        expectedCodex2h,
        expectedCodex5mZh: '5分钟前',
        expectedCodex5mEn: '5m ago',
        expectedAgy2h,
        expectedAgy12mZh: '12分钟前',
        expectedAgyJustNowZh: '刚刚',
        screenshotDir,
      }),
    );
    return;
  }
  if (url.pathname === '/health' || url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, hostId, capabilities: ['health'] }));
    return;
  }
  if (req.headers.authorization !== `Bearer ${authToken}`) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }
  if (url.pathname.startsWith('/v1/antigravity')) {
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    try {
      const result = await agyRouter.respond(req, url, async () => Buffer.alloc(0), ac.signal);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(err.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/workspace') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId,
        name: 'Timestamp Acceptance Mac',
        connectionMode: 'desktop-runtime',
        projects: [
          { id: codexProjectId, hostId, name: 'codex-manage', roots: ['/tmp/codex-manage'] },
        ],
        threads: [
          {
            id: codexThreadId,
            hostId,
            projectId: codexProjectId,
            title: 'Codex Timestamps',
            state: 'idle',
          },
        ],
        nextProjectCursor: null,
        nextThreadCursor: null,
        capabilities: [
          'reply',
          'events',
          ...agyRouter.capabilities.filter((cap) => cap.startsWith('antigravity:')),
        ],
        clientType: { id: 'codex', name: 'Codex' },
        readTarget: codexTarget,
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/history') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(buildCodexHistorySnapshot()));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/events') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId,
        epoch: 'codex-epoch-1',
        cursor: 1,
        reset: false,
        events: [],
        ready: true,
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [] }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/threads/fork-options') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        hostId,
        threadId: codexThreadId,
        supported: false,
        sameDirectory: { available: false, reason: 'fixture' },
        worktree: { available: false, reason: 'fixture' },
      }),
    );
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

let ownedSimId = null;
try {
  await new Promise((resolveListen) => hostServer.listen(0, '127.0.0.1', resolveListen));
  const port = hostServer.address().port;
  const fixtureUrl = `http://127.0.0.1:${port}/fixture`;

  let simId = process.env.IOS_SIMULATOR_ID?.trim() || '';
  if (!simId) {
    const { runtimeId, deviceTypeId } = findSimulatorRuntimeAndType(env);
    simId = execFileSync(
      'xcrun',
      ['simctl', 'create', `ReplyTimestampSim-${Date.now()}`, deviceTypeId, runtimeId],
      { encoding: 'utf8', env },
    ).trim();
    ownedSimId = simId;
    execFileSync('xcrun', ['simctl', 'boot', simId], { stdio: 'inherit', env });
    execFileSync('xcrun', ['simctl', 'bootstatus', simId, '-b'], { stdio: 'inherit', env });
  }

  const exitCode = await new Promise((resolveCode, rejectCode) => {
    const child = spawn(
      'xcodebuild',
      [
        '-project',
        'apps/ios/CodexManage.xcodeproj',
        '-scheme',
        'CodexManage',
        '-destination',
        `platform=iOS Simulator,id=${simId}`,
        '-derivedDataPath',
        '.build/ios',
        '-resultBundlePath',
        resultBundle,
        'ONLY_ACTIVE_ARCH=YES',
        'CODE_SIGNING_ALLOWED=YES',
        'CODE_SIGN_IDENTITY=-',
        '-only-testing:CodexManageUITests/AntigravitySharedChatUITests/testReplyTimestampsCodexAndAntigravity',
        'test',
      ],
      {
        stdio: 'inherit',
        env: {
          ...env,
          TEST_RUNNER_REPLY_TIMESTAMP_FIXTURE: fixtureUrl,
        },
      },
    );
    child.once('error', rejectCode);
    child.once('close', (code) => resolveCode(code ?? 1));
  });
  assert.equal(exitCode, 0, 'iOS Simulator reply timestamp UI test failed');
  console.log('iOS Simulator reply timestamp acceptance PASSED:', {
    simId,
    expectedCodexOlder,
    expectedCodex2h,
    expectedAgy2h,
  });
} finally {
  agyRouter.close();
  hostServer.close();
  if (ownedSimId) {
    try {
      execFileSync('xcrun', ['simctl', 'shutdown', ownedSimId], { stdio: 'ignore', env });
    } catch {
      /* ignore */
    }
    try {
      execFileSync('xcrun', ['simctl', 'delete', ownedSimId], { stdio: 'ignore', env });
    } catch {
      /* ignore */
    }
  }
  if (existsSync(resultBundle)) {
    rmSync(resultBundle, { recursive: true, force: true });
  }
  rmSync(root, { recursive: true, force: true });
}
