import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  canonicalizeConversationState,
  filterConversations,
  fitItemsWithinByteBudget,
  normalizeConversationFilters,
  parseFilterTimestampMs,
  parseRelativeDurationMs,
  runAgentHubCli,
  UnifiedPeerRegistry,
} from '../packages/service-runtime/dist/index.js';
import { CodexHistoryReader } from '../packages/codex-adapter/dist/history-reader.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSelfSignedCert(dir, cn) {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '30',
      '-subj',
      `/CN=${cn}`,
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'pipe' },
  );
  const cert = readFileSync(certPath, 'utf8');
  const key = readFileSync(keyPath, 'utf8');
  const fpRaw = execFileSync(
    'openssl',
    ['x509', '-in', certPath, '-noout', '-fingerprint', '-sha256'],
    { encoding: 'utf8' },
  );
  const fingerprint = fpRaw.replace(/^.*=/, '').replaceAll(':', '').trim().toLowerCase();
  return { cert, key, fingerprint };
}

async function runCliJson(argv, configDir) {
  const lines = [];
  const exitCode = await runAgentHubCli(argv, {
    configDir,
    stdout: (line) => lines.push(line),
  });
  return {
    exitCode,
    raw: lines.join('\n'),
    json: lines.length ? JSON.parse(lines.join('\n')) : null,
  };
}

test('conversation-filter parses durations, dates, ISO timestamps, states, and rejects invalid combinations', () => {
  assert.equal(parseRelativeDurationMs('30m'), 30 * 60_000);
  assert.equal(parseRelativeDurationMs('24h'), 24 * 3_600_000);
  assert.equal(parseRelativeDurationMs('3d'), 3 * 86_400_000);
  assert.equal(parseRelativeDurationMs('1w'), 7 * 86_400_000);
  assert.throws(() => parseRelativeDurationMs('0d'), /INVALID_ARGUMENT|Invalid --within/);
  assert.throws(() => parseRelativeDurationMs('abc'), /Invalid --within/);

  const dayStart = parseFilterTimestampMs('2026-12-29', 'since');
  const dayEnd = parseFilterTimestampMs('2026-12-29', 'until');
  assert.ok(dayEnd > dayStart);
  assert.equal(dayEnd - dayStart, 86_400_000 - 1);
  assert.throws(() => parseFilterTimestampMs('2026-02-30', 'since'), /Invalid --since/);

  const nowMs = Date.parse('2027-01-01T12:00:00Z');
  const f = normalizeConversationFilters({
    within: '3d',
    state: 'RUN_STATE_RUNNING,approval,failed',
    nowMs,
  });
  assert.equal(f.archived, 'active');
  assert.equal(f.since, '2026-12-29T12:00:00.000Z');
  assert.deepEqual(f.states, ['running', 'waiting-for-approval', 'failed']);

  assert.throws(
    () => normalizeConversationFilters({ within: '3d', since: '2026-12-29' }),
    /Specify either --within or --since/,
  );
  assert.throws(
    () =>
      normalizeConversationFilters({
        since: '2027-01-02T00:00:00Z',
        until: '2027-01-01T00:00:00Z',
      }),
    /earlier than or equal/,
  );
  assert.throws(() => normalizeConversationFilters({ archived: 'deleted' }), /Invalid --archived/);
  assert.throws(() => normalizeConversationFilters({ state: 'bogus' }), /Invalid --state/);

  assert.equal(canonicalizeConversationState('RUN_STATE_RUNNING'), 'running');
  assert.equal(canonicalizeConversationState('RUN_STATE_RUNNING', true), 'waiting-for-approval');
  assert.equal(canonicalizeConversationState('RUN_STATE_IDLE'), 'idle');
});

test('filterConversations enforces default non-archived, time windows, project/state/query filters, and honest timestampCoverage', () => {
  const nowMs = Date.parse('2027-01-01T12:00:00Z');
  const rows = [
    {
      id: 'c1',
      title: 'PM Control Running',
      projectId: 'p-pm',
      archived: false,
      state: 'RUN_STATE_RUNNING',
      updatedAt: '2027-01-01T10:00:00Z',
      createdAt: '2026-12-30T08:00:00Z',
    },
    {
      id: 'c2',
      title: 'Old Idle Task',
      projectId: 'p-pm',
      archived: false,
      state: 'idle',
      updatedAt: '2026-12-20T10:00:00Z',
      createdAt: '2026-12-19T10:00:00Z',
    },
    {
      id: 'c3',
      title: 'Archived Recent Task',
      projectId: 'p-pm',
      archived: true,
      state: 'idle',
      updatedAt: '2027-01-01T09:00:00Z',
      createdAt: '2027-01-01T08:00:00Z',
    },
    {
      id: 'c4',
      title: 'Projectless Waiting',
      projectId: null,
      archived: false,
      state: 'RUN_STATE_RUNNING',
      waitingForApproval: true,
      updatedAt: '2026-12-31T10:00:00Z',
      createdAt: '2026-12-31T09:00:00Z',
    },
    {
      id: 'c5',
      title: 'Legacy No Timestamp',
      projectId: 'p-other',
      archived: false,
      state: 'unknown',
    },
  ];

  // Default excludes archived
  const activeOnly = filterConversations(rows, (r) => r, normalizeConversationFilters({ nowMs }));
  assert.deepEqual(
    activeOnly.items.map((r) => r.id),
    ['c1', 'c2', 'c4', 'c5'],
  );
  assert.equal(activeOnly.summary.runningCount, 1);
  assert.equal(activeOnly.summary.waitingForApprovalCount, 1);
  assert.equal(activeOnly.summary.idleCount, 1);

  // Archived only
  const archivedOnly = filterConversations(
    rows,
    (r) => r,
    normalizeConversationFilters({ archived: 'archived', nowMs }),
  );
  assert.deepEqual(
    archivedOnly.items.map((r) => r.id),
    ['c3'],
  );
  assert.equal(archivedOnly.summary.archivedCount, 1);

  // Last 3 days excludes old + missing timestamp, and reports partial coverage
  const last3d = filterConversations(
    rows,
    (r) => r,
    normalizeConversationFilters({ within: '3d', nowMs }),
  );
  assert.deepEqual(
    last3d.items.map((r) => r.id),
    ['c1', 'c4'],
  );
  assert.equal(last3d.timestampCoverage, 'partial');
  assert.equal(last3d.missingTimestampCount, 1);

  // Active state alias matches running + waiting-for-approval
  const activeStates = filterConversations(
    rows,
    (r) => r,
    normalizeConversationFilters({ state: 'active', nowMs }),
  );
  assert.deepEqual(
    activeStates.items.map((r) => r.id),
    ['c1', 'c4'],
  );

  // Projectless filter
  const projectless = filterConversations(
    rows,
    (r) => r,
    normalizeConversationFilters({ projectId: 'none', nowMs }),
  );
  assert.deepEqual(
    projectless.items.map((r) => r.id),
    ['c4'],
  );

  // Budget capping trims cleanly
  const big = Array.from({ length: 40 }, (_, i) => ({
    id: `t-${i}`,
    title: 'x'.repeat(600),
  }));
  const fitted = fitItemsWithinByteBudget(
    big,
    (items, budgetCapped) => ({ items, budgetCapped }),
    4096,
  );
  assert.equal(fitted.budgetCapped, true);
  assert.ok(fitted.pageItems.length >= 1 && fitted.pageItems.length < big.length);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted.payload), 'utf8') <= 4096);
});

test('CodexHistoryReader preserves updatedAt and createdAt from thread/list in ISO-8601', async () => {
  const dir = makeTempDir('codex-history-ts-');
  const scriptPath = join(dir, 'mock-codex.mjs');
  const recencySec = Math.floor(Date.parse('2027-01-01T08:00:00Z') / 1000);
  const createdSec = Math.floor(Date.parse('2026-12-30T06:00:00Z') / 1000);
  writeFileSync(
    scriptPath,
    `#!${process.execPath}
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  let result = {};
  if (req.method === 'initialize') result = { userAgent: 'mock' };
  else if (req.method === 'project/list') result = { data: [{ id: 'p1', name: 'Proj', roots: [{ path: '/repo' }] }], nextCursor: null };
  else if (req.method === 'thread/list') {
    result = {
      data: [
        {
          id: 'thr-1',
          projectId: 'p1',
          name: 'Recent Thread',
          preview: '',
          recencyAt: ${recencySec},
          updatedAt: ${recencySec - 60},
          createdAt: ${createdSec},
        },
      ],
      nextCursor: null,
    };
  }
  process.stdout.write(JSON.stringify({ id: req.id, result }) + '\\n');
});
`,
    { mode: 0o755 },
  );
  const reader = new CodexHistoryReader('host-ts', 'Mock', scriptPath, join(dir, 'state.json'));
  try {
    await reader.connect();
    const ws = await reader.workspace();
    assert.equal(ws.threads.length, 1);
    assert.equal(ws.threads[0].updatedAt, '2027-01-01T08:00:00.000Z');
    assert.equal(ws.threads[0].createdAt, '2026-12-30T06:00:00.000Z');
  } finally {
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent-hub CLI filters codex workspace & antigravity list by archived, time window, project, state, query, and stays under 16 KiB', async () => {
  const certDir = makeTempDir('filter-cli-cert-');
  const configDir = makeTempDir('filter-cli-cfg-');
  const { cert, key, fingerprint } = makeSelfSignedCert(certDir, 'Filter-CLI-Host');
  const hostKey = randomBytes(24).toString('base64url');
  const hostId = 'filter-host-1';
  const now = Date.now();
  const isoAgo = (hours) => new Date(now - hours * 3_600_000).toISOString();

  const agyConversations = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'PM Control Active',
      summary: 'Global patrol',
      projectId: 'proj-pm',
      runState: 'RUN_STATE_RUNNING',
      updateTime: isoAgo(2),
      createTime: isoAgo(20),
      backgroundTaskCount: 1,
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Recent Idle EasyWork',
      summary: 'Fix permissions',
      projectId: 'proj-ew',
      runState: 'RUN_STATE_IDLE',
      updateTime: isoAgo(48),
      createTime: isoAgo(60),
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Old Week+ Chat',
      summary: 'Very old work',
      projectId: 'proj-pm',
      runState: 'RUN_STATE_IDLE',
      updateTime: isoAgo(24 * 10),
      createTime: isoAgo(24 * 11),
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      title: 'Stale Archived Entry',
      summary: 'Should be hidden by default',
      projectId: 'proj-pm',
      runState: 'RUN_STATE_IDLE',
      archived: true,
      updateTime: isoAgo(1),
      createTime: isoAgo(2),
    },
  ];

  let agyPageRequests = 0;
  let codexLegacyNoTimestamps = false;

  const server = createHttpsServer({ cert, key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${hostKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/workspace') {
      const threads = [
        {
          id: 'codex-1',
          title: 'Active Recent Codex Task',
          projectId: 'p1',
          state: 'running',
          archived: false,
          ...(codexLegacyNoTimestamps ? {} : { updatedAt: isoAgo(3), createdAt: isoAgo(24) }),
        },
        {
          id: 'codex-2',
          title: 'Archived Recent Codex Task',
          projectId: 'p1',
          state: 'idle',
          archived: true,
          ...(codexLegacyNoTimestamps ? {} : { updatedAt: isoAgo(1), createdAt: isoAgo(5) }),
        },
        {
          id: 'codex-3',
          title: 'Old Codex Thread',
          projectId: 'p2',
          state: 'idle',
          archived: false,
          ...(codexLegacyNoTimestamps
            ? {}
            : { updatedAt: isoAgo(24 * 12), createdAt: isoAgo(24 * 15) }),
        },
        {
          id: 'codex-4',
          title: 'Failed Recent Task',
          projectId: null,
          state: 'failed',
          archived: false,
          ...(codexLegacyNoTimestamps ? {} : { updatedAt: isoAgo(36), createdAt: isoAgo(40) }),
        },
      ];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          name: 'Filter Host',
          projects: [
            { id: 'p1', name: 'agent-hub-app' },
            { id: 'p2', name: 'easyai-backend' },
          ],
          threads,
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/antigravity/conversations') {
      agyPageRequests += 1;
      const cursor = Number(url.searchParams.get('cursor') ?? '0');
      // Force 2-item pages to exercise multi-page scanning and early stop!
      const page = agyConversations.slice(cursor, cursor + 2);
      const nextCursor =
        cursor + page.length < agyConversations.length ? String(cursor + page.length) : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 2,
          hostId,
          mode: 'machine-v2',
          ready: true,
          updatedAt: new Date(now).toISOString(),
          projects: [
            { id: 'proj-pm', name: 'projects-manage' },
            { id: 'proj-ew', name: 'easyai-desktop' },
          ],
          conversations: page,
          ...(nextCursor ? { nextCursor } : {}),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const registry = new UnifiedPeerRegistry(configDir);
    const target = { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' };
    registry.upsertPeer(
      {
        id: JSON.stringify(['codex', hostId, hostId, 'desktop-runtime']),
        hostId,
        name: 'Filter Host',
        agentId: 'codex',
        fingerprint,
        target,
        routes: [{ kind: 'lan', endpoint: `https://127.0.0.1:${port}`, active: true }],
        authKind: 'device-token-v1',
        authorizationStatus: 'authorized',
        supportsAntigravity: true,
        antigravity: {
          mode: 'machine-v2',
          ready: true,
          phase: 'idle',
          conversationCount: agyConversations.length,
        },
      },
      { deviceToken: hostKey },
    );

    // 1. Codex default = non-archived only, includes projectName + updatedAt + summary
    const codexDefault = await runCliJson(
      ['codex', 'workspace', '--peer', 'Filter Host'],
      configDir,
    );
    assert.equal(codexDefault.exitCode, 0);
    assert.deepEqual(
      codexDefault.json.threads.map((t) => t.id),
      ['codex-1', 'codex-3', 'codex-4'],
    );
    assert.equal(codexDefault.json.threads[0].projectName, 'agent-hub-app');
    assert.equal(codexDefault.json.summary.runningCount, 1);
    assert.equal(codexDefault.json.summary.failedCount, 1);
    assert.equal(codexDefault.json.appliedFilters.archived, 'active');

    // 2. Codex --archived archived
    const codexArchived = await runCliJson(
      ['codex', 'workspace', '--peer', 'Filter Host', '--archived', 'archived', '--threads-only'],
      configDir,
    );
    assert.equal(codexArchived.exitCode, 0);
    assert.deepEqual(
      codexArchived.json.threads.map((t) => t.id),
      ['codex-2'],
    );
    assert.equal(codexArchived.json.projects, undefined);

    // 3. Codex --within 3d --state running,failed
    const codex3d = await runCliJson(
      [
        'codex',
        'workspace',
        '--peer',
        'Filter Host',
        '--within',
        '3d',
        '--state',
        'running,failed',
      ],
      configDir,
    );
    assert.equal(codex3d.exitCode, 0);
    assert.deepEqual(
      codex3d.json.threads.map((t) => t.id),
      ['codex-1', 'codex-4'],
    );
    assert.equal(codex3d.json.timestampCoverage, 'full');

    // 4. Old Codex Host without timestamps reports unavailable coverage honestly
    codexLegacyNoTimestamps = true;
    const codexLegacy = await runCliJson(
      ['codex', 'workspace', '--peer', 'Filter Host', '--within', '3d'],
      configDir,
    );
    assert.equal(codexLegacy.exitCode, 0);
    assert.equal(codexLegacy.json.threads.length, 0);
    assert.equal(codexLegacy.json.timestampCoverage, 'unavailable');
    assert.equal(codexLegacy.json.missingTimestampCount, 3);
    assert.match(codexLegacy.json.note, /omitted updatedAt\/createdAt/);
    codexLegacyNoTimestamps = false;

    // 5. Antigravity list --within 3d --include-projects scans pages, excludes archived & old, resolves projectName
    agyPageRequests = 0;
    const agy3d = await runCliJson(
      ['antigravity', 'list', '--peer', 'Filter Host', '--within', '3d', '--include-projects'],
      configDir,
    );
    assert.equal(agy3d.exitCode, 0);
    assert.deepEqual(
      agy3d.json.conversations.map((c) => c.id),
      ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'],
    );
    assert.equal(agy3d.json.conversations[0].projectName, 'projects-manage');
    assert.equal(agy3d.json.projects.length, 2);
    assert.equal(agy3d.json.summary.runningCount, 1);
    assert.equal(agy3d.json.summary.backgroundTaskThreadsCount, 1);
    assert.ok(agyPageRequests >= 2);

    // 6. Antigravity --query + --state active
    const agyActive = await runCliJson(
      ['antigravity', 'list', '--peer', 'Filter Host', '--state', 'active', '--query', 'patrol'],
      configDir,
    );
    assert.equal(agyActive.exitCode, 0);
    assert.deepEqual(
      agyActive.json.conversations.map((c) => c.id),
      ['11111111-1111-4111-8111-111111111111'],
    );

    // 7. Antigravity --archived archived honestly notes sidecar limitation
    const agyArch = await runCliJson(
      ['antigravity', 'list', '--peer', 'Filter Host', '--archived', 'archived'],
      configDir,
    );
    assert.equal(agyArch.exitCode, 0);
    assert.equal(agyArch.json.archivedSupportedBySource, false);
    assert.match(agyArch.json.note, /includeArchived: false/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(certDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});
