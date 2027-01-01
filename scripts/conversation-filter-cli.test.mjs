import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  canonicalizeConversationState,
  detectConversationAttentionSignals,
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
  assert.throws(() => normalizeConversationFilters({ pinned: 'maybe' }), /Invalid --pinned/);
  assert.throws(() => normalizeConversationFilters({ state: 'bogus' }), /Invalid --state/);

  assert.equal(normalizeConversationFilters({}).pinned, 'all');
  assert.equal(normalizeConversationFilters({ pinned: 'pinned' }).pinned, 'pinned');
  assert.equal(normalizeConversationFilters({ pinned: 'unpinned' }).pinned, 'unpinned');
  assert.equal(normalizeConversationFilters({ pinned: 'true' }).pinned, 'pinned');
  assert.equal(normalizeConversationFilters({ pinned: 'false' }).pinned, 'unpinned');
  assert.equal(normalizeConversationFilters({}).sort, 'source');
  assert.equal(normalizeConversationFilters({ within: '24h', nowMs }).sort, 'updated');
  assert.equal(
    normalizeConversationFilters({ within: '24h', timeField: 'created', nowMs }).sort,
    'created',
  );
  assert.equal(normalizeConversationFilters({ sort: 'updated' }).sort, 'updated');
  assert.throws(() => normalizeConversationFilters({ sort: 'title' }), /Invalid --sort/);

  assert.deepEqual(
    detectConversationAttentionSignals('<decision>NOTIFY</decision> 免费额度为 0，即将到期'),
    ['notify_decision', 'auth_or_quota'],
  );
  assert.deepEqual(detectConversationAttentionSignals('主站每日发布进入 hold，401 认证失败'), [
    'hold_or_blocked',
    'auth_or_quota',
    'error_or_failed',
  ]);
  assert.deepEqual(
    detectConversationAttentionSignals('All 15 tests passed, 0 failed, 0 errors, 无异常'),
    [],
  );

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
      pinned: true,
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
  assert.equal(activeOnly.summary.pinnedCount, 1);

  // Pinned / unpinned filter
  const pinnedOnly = filterConversations(
    rows,
    (r) => r,
    normalizeConversationFilters({ pinned: 'pinned', nowMs }),
  );
  assert.deepEqual(
    pinnedOnly.items.map((r) => r.id),
    ['c1'],
  );
  assert.equal(pinnedOnly.summary.pinnedCount, 1);
  assert.equal(pinnedOnly.appliedFilters.pinned, 'pinned');

  const unpinnedOnly = filterConversations(
    rows,
    (r) => r,
    normalizeConversationFilters({ pinned: 'unpinned', nowMs }),
  );
  assert.deepEqual(
    unpinnedOnly.items.map((r) => r.id),
    ['c2', 'c4', 'c5'],
  );
  assert.equal(unpinnedOnly.summary.pinnedCount, 0);
  assert.equal(unpinnedOnly.appliedFilters.pinned, 'unpinned');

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
      pinned: true,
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
  let codexLegacyNoSidebar = false;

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
          ...(codexLegacyNoSidebar
            ? {}
            : {
                sidebar: {
                  version: 1,
                  pinned: [
                    { kind: 'thread', id: 'codex-1' },
                    { kind: 'project', id: 'p1' },
                  ],
                  recentThreadIds: ['codex-4', 'codex-3'],
                  projectIds: ['p2'],
                  projectThreadIds: {},
                },
              }),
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
          sidebar: {
            version: 1,
            pinned: [
              { kind: 'thread', id: '11111111-1111-4111-8111-111111111111' },
              { kind: 'thread', id: '33333333-3333-4333-8333-333333333333' },
            ],
          },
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
    assert.equal(codexDefault.json.threads[0].pinned, true);
    assert.equal(codexDefault.json.threads[1].pinned, undefined);
    assert.equal(codexDefault.json.projects[0].pinned, true);
    assert.equal(codexDefault.json.projects[1].pinned, undefined);
    assert.equal(codexDefault.json.summary.runningCount, 1);
    assert.equal(codexDefault.json.summary.failedCount, 1);
    assert.equal(codexDefault.json.summary.pinnedCount, 1);
    assert.equal(codexDefault.json.appliedFilters.archived, 'active');

    // 1b. Codex --pinned pinned / unpinned
    const codexPinned = await runCliJson(
      ['codex', 'workspace', '--peer', 'Filter Host', '--pinned', 'pinned', '--threads-only'],
      configDir,
    );
    assert.equal(codexPinned.exitCode, 0);
    assert.deepEqual(
      codexPinned.json.threads.map((t) => t.id),
      ['codex-1'],
    );
    assert.equal(codexPinned.json.threads[0].pinned, true);
    assert.equal(codexPinned.json.summary.pinnedCount, 1);
    assert.equal(codexPinned.json.appliedFilters.pinned, 'pinned');

    const codexUnpinned = await runCliJson(
      ['codex', 'workspace', '--peer', 'Filter Host', '--pinned', 'unpinned', '--threads-only'],
      configDir,
    );
    assert.equal(codexUnpinned.exitCode, 0);
    assert.deepEqual(
      codexUnpinned.json.threads.map((t) => t.id),
      ['codex-3', 'codex-4'],
    );
    assert.equal(codexUnpinned.json.summary.pinnedCount, 0);

    // 1c. Legacy Codex Host omitting sidebar reports pinnedSupportedBySource: false honestly
    codexLegacyNoSidebar = true;
    const codexNoSidebar = await runCliJson(
      ['codex', 'workspace', '--peer', 'Filter Host', '--pinned', 'pinned'],
      configDir,
    );
    assert.equal(codexNoSidebar.exitCode, 0);
    assert.equal(codexNoSidebar.json.threads.length, 0);
    assert.equal(codexNoSidebar.json.pinnedSupportedBySource, false);
    assert.match(codexNoSidebar.json.note, /sidebar\.pinned/);
    codexLegacyNoSidebar = false;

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

    // 8. Antigravity --pinned pinned / unpinned combines row.pinned + sidebar.pinned across pages
    const agyPinned = await runCliJson(
      ['antigravity', 'list', '--peer', 'Filter Host', '--pinned', 'pinned'],
      configDir,
    );
    assert.equal(agyPinned.exitCode, 0);
    assert.deepEqual(
      agyPinned.json.conversations.map((c) => c.id),
      ['11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333'],
    );
    assert.equal(agyPinned.json.summary.pinnedCount, 2);
    assert.equal(agyPinned.json.appliedFilters.pinned, 'pinned');

    const agyUnpinned = await runCliJson(
      ['antigravity', 'list', '--peer', 'Filter Host', '--pinned', 'unpinned'],
      configDir,
    );
    assert.equal(agyUnpinned.exitCode, 0);
    assert.deepEqual(
      agyUnpinned.json.conversations.map((c) => c.id),
      ['22222222-2222-4222-8222-222222222222'],
    );
    assert.equal(agyUnpinned.json.summary.pinnedCount, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(certDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('agent-hub audit sorts newest updates past top-20, penetrates idle NOTIFY/hold threads, checks schedules, and stays under 16 KiB', async () => {
  const certDir = makeTempDir('audit-cli-cert-');
  const configDir = makeTempDir('audit-cli-cfg-');
  const { cert, key, fingerprint } = makeSelfSignedCert(certDir, 'Audit-CLI-Host');
  const hostKey = randomBytes(24).toString('base64url');
  const hostId = 'audit-host-1';
  const now = Date.now();
  const isoAgo = (minutes) => new Date(now - minutes * 60_000).toISOString();

  // Put 22 older idle threads BEFORE the 3 recently-updated threads to prove source-order top-20 truncation is defeated!
  const oldFillerThreads = Array.from({ length: 22 }, (_, i) => ({
    id: `codex-old-${i}`,
    title: `Old Thread ${i}`,
    projectId: 'p-main',
    state: 'idle',
    archived: false,
    updatedAt: isoAgo(60 * 24 * (5 + i)),
    createdAt: isoAgo(60 * 24 * (6 + i)),
  }));
  const codexThreads = [
    ...oldFillerThreads,
    {
      id: 'codex-notify-cdn',
      title: '添加阿里云证书自动续签',
      projectId: 'p-devops',
      state: 'idle',
      archived: false,
      updatedAt: isoAgo(45),
      createdAt: isoAgo(60 * 24 * 90),
    },
    {
      id: 'codex-hold-release',
      title: 'EasyAI 每日生产发布',
      projectId: 'p-main',
      state: 'idle',
      archived: false,
      updatedAt: isoAgo(180),
      createdAt: isoAgo(60 * 24 * 30),
    },
    {
      id: 'codex-clean-recent',
      title: '七牛 CDN SSL 证书续签检查',
      projectId: 'p-devops',
      state: 'idle',
      archived: false,
      updatedAt: isoAgo(30),
      createdAt: isoAgo(60 * 24 * 10),
    },
  ];

  const codexHistories = {
    'codex-notify-cdn': [
      {
        role: 'assistant',
        text: '<decision>NOTIFY</decision> aigc-cdn 证书即将到期，阿里云个人免费额度为 0，需要人工干预。',
      },
    ],
    'codex-hold-release': [
      {
        role: 'assistant',
        text: '今日主站发布进入 hold 状态：easyai-git-auth 返回 401，暂未发版。',
      },
    ],
    'codex-clean-recent': [
      {
        role: 'assistant',
        text: '七牛 CDN 4 个域名检查通过，0 failed，无异常。',
      },
    ],
  };

  const server = createHttpsServer({ cert, key }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${hostKey}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/workspace') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          name: 'Audit Host',
          projects: [
            { id: 'p-main', name: 'easyai-main' },
            { id: 'p-devops', name: 'dev-ops' },
          ],
          sidebar: {
            version: 1,
            pinned: [{ kind: 'thread', id: 'codex-notify-cdn' }],
            recentThreadIds: [],
            projectIds: [],
            projectThreadIds: {},
          },
          threads: codexThreads,
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/history') {
      const threadId = url.searchParams.get('threadId') ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ready: true,
          state: 'idle',
          turnId: null,
          messages: codexHistories[threadId] ?? [],
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/antigravity/conversations') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          version: 2,
          hostId,
          mode: 'machine-v2',
          ready: true,
          updatedAt: new Date(now).toISOString(),
          conversations: [
            {
              id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              title: 'Running Build Task',
              runState: 'RUN_STATE_RUNNING',
              updateTime: isoAgo(5),
              createTime: isoAgo(60),
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/scheduled-tasks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          hostName: 'Audit Host',
          engineState: 'running',
          unattendedMode: true,
          checkedAt: new Date(now).toISOString(),
          summary: {
            total: 2,
            enabled: 2,
            running: 0,
            waiting: 0,
            paused: 0,
            failed: 0,
            idleUnreported: 1,
          },
          tasks: [
            {
              id: 'sched-1',
              hostId,
              hostName: 'Audit Host',
              name: '阿里云 CDN 续签',
              agent: 'codex',
              projectId: 'p-devops',
              sessionMode: 'reuse',
              threadId: 'codex-notify-cdn',
              schedule: { kind: 'daily', humanSummary: '每日 17:00' },
              prompt: 'check',
              onBusy: 'queue',
              onMissed: 'skip',
              completionMode: 'explicit',
              idleWarnMinutes: 15,
              timeoutMinutes: 60,
              enabled: true,
              createdAt: isoAgo(6000),
              updatedAt: isoAgo(45),
              nextRunAt: isoAgo(-600),
              averageDurationMs: 12000,
              lastRun: {
                runId: 'run-1',
                scheduleId: 'sched-1',
                operationId: 'op-1',
                hostId,
                agent: 'codex',
                triggerSource: 'schedule',
                completionMode: 'explicit',
                status: 'idle_unreported',
                scheduledAt: isoAgo(46),
                updatedAt: isoAgo(45),
                threadId: 'codex-notify-cdn',
                summary: '额度为 0，续签受阻',
              },
            },
            {
              id: 'sched-2',
              hostId,
              hostName: 'Audit Host',
              name: '日常巡检',
              agent: 'codex',
              projectId: 'p-devops',
              sessionMode: 'reuse',
              threadId: 'codex-clean-recent',
              schedule: { kind: 'daily', humanSummary: '每日 09:00' },
              prompt: 'check',
              onBusy: 'queue',
              onMissed: 'skip',
              completionMode: 'auto',
              idleWarnMinutes: 15,
              timeoutMinutes: 60,
              enabled: true,
              createdAt: isoAgo(6000),
              updatedAt: isoAgo(30),
              nextRunAt: isoAgo(-600),
              averageDurationMs: 8000,
              lastRun: {
                runId: 'run-2',
                scheduleId: 'sched-2',
                operationId: 'op-2',
                hostId,
                agent: 'codex',
                triggerSource: 'schedule',
                completionMode: 'auto',
                status: 'succeeded',
                scheduledAt: isoAgo(31),
                updatedAt: isoAgo(30),
                threadId: 'codex-clean-recent',
                summary: '全部正常，0 failed',
              },
            },
          ],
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
        name: 'Audit Host',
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
          phase: 'running',
          conversationCount: 1,
        },
      },
      { deviceToken: hostKey },
    );

    // 1. Verify --within 24h auto-sorts updatedAt desc even when buried past index 20!
    const sortedRes = await runCliJson(
      ['codex', 'workspace', '--peer', 'Audit Host', '--within', '24h', '--threads-only'],
      configDir,
    );
    assert.equal(sortedRes.exitCode, 0);
    assert.deepEqual(
      sortedRes.json.threads.map((t) => t.id),
      ['codex-clean-recent', 'codex-notify-cdn', 'codex-hold-release'],
    );
    assert.equal(sortedRes.json.appliedFilters.sort, 'updated');

    // 2. Verify agent-hub audit catches both hidden idle blockers + running AGY + attention schedule
    const auditRes = await runCliJson(
      ['audit', '--peer', 'Audit Host', '--within', '24h'],
      configDir,
    );
    assert.equal(auditRes.exitCode, 0);
    assert.equal(auditRes.json.operation, 'audit');
    assert.ok(Buffer.byteLength(auditRes.raw, 'utf8') <= 16 * 1024);

    const attnById = new Map(auditRes.json.attentionItems.map((item) => [item.id, item]));
    assert.equal(auditRes.json.attentionCount, 3);
    assert.equal(attnById.get('codex-notify-cdn')?.severity, 'high');
    assert.equal(attnById.get('codex-notify-cdn')?.pinned, true);
    assert.ok(attnById.get('codex-notify-cdn')?.reasons.includes('notify_decision'));
    assert.ok(attnById.get('codex-notify-cdn')?.reasons.includes('auth_or_quota'));
    assert.equal(attnById.get('codex-hold-release')?.severity, 'high');
    assert.ok(attnById.get('codex-hold-release')?.reasons.includes('hold_or_blocked'));
    assert.equal(attnById.get('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')?.severity, 'active');

    // Clean recent idle thread goes to recentChecked, not attentionItems
    assert.equal(attnById.has('codex-clean-recent'), false);
    assert.deepEqual(
      auditRes.json.recentChecked.map((r) => r.id),
      ['codex-clean-recent'],
    );

    // Schedules check flags sched-1 only
    assert.equal(auditRes.json.schedules.checked, true);
    assert.equal(auditRes.json.schedules.attentionCount, 1);
    assert.equal(auditRes.json.schedules.attentionTasks[0].id, 'sched-1');

    // Coverage is completely honest
    assert.equal(auditRes.json.coverage.codex.totalCatalog, 25);
    assert.equal(auditRes.json.coverage.codex.recentMatched, 3);
    assert.equal(auditRes.json.coverage.codex.inspectedIdleCount, 3);
    assert.equal(auditRes.json.coverage.codex.uninspectedIdleCount, 0);

    // A question may still be actionable after a turn completed outside the time filter.
    codexThreads[0].pendingAsyncQuestionCount = 2;
    const pending = await runCliJson(
      ['codex', 'workspace', '--peer', hostId, '--state', 'pending'],
      configDir,
    );
    assert.deepEqual(
      pending.json.threads.map((t) => t.id),
      ['codex-old-0'],
    );
    assert.match(pending.json.threads[0].attention, /待回答 2/);
    const outstanding = await runCliJson(
      ['audit', '--peer', hostId, '--within', '24h', '--inspect-idle', '0'],
      configDir,
    );
    const idle = outstanding.json.attentionItems.find((item) => item.id === 'codex-old-0');
    assert.equal(idle.state, 'idle');
    assert.ok(idle.reasons.includes('waiting_for_question'));
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(certDir, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('single-conversation attention, replies and decisions use the exact request and never replay uncertain submissions', async (t) => {
  const dir = makeTempDir('conversation-requests-');
  const { cert, key, fingerprint } = makeSelfSignedCert(dir, 'CLI-test');
  const hostId = 'cli-test-host';
  const deviceToken = randomBytes(24).toString('hex');
  const target = { agentId: 'codex', hostId, workspaceId: hostId, runtimeId: 'desktop-runtime' };
  const agTarget = {
    ...target,
    agentId: 'antigravity',
    workspaceId: 'a'.repeat(64),
    runtimeId: 'b'.repeat(64),
  };
  const threadId = randomUUID(),
    turnId = randomUUID(),
    approvalId = randomUUID(),
    questionId = randomUUID();
  const identify = (id) => ['--turn-id', turnId, '--request-id', id];
  const approval = {
    threadId,
    turnId,
    id: approvalId,
    kind: 'approval',
    title: '测试审批',
    detail: '工具说明 ' + deviceToken,
    decisions: ['accept', 'decline'],
    decisionLabels: { accept: '允许一次', decline: '拒绝', acceptAlways: '始终允许' },
  };
  const question = {
    threadId,
    turnId,
    id: questionId,
    kind: 'question',
    interactionMode: 'async',
    questions: [
      {
        id: 'q0',
        question: '请选择',
        options: [{ label: '选项 A', description: '说明' }],
        custom: true,
      },
    ],
  };
  const runtime = {
    state: 'waiting-for-approval',
    turnId,
    canControl: true,
    approvals: [approval, question],
  };
  const history = {
    hostId,
    threadId,
    ready: true,
    runtime,
    messages: Array.from({ length: 20 }, (_, i) => ({
      role: 'assistant',
      text: '文'.repeat(2100) + i,
    })),
  };
  const agHistory = {
    hostId,
    target: agTarget,
    conversationId: threadId,
    runState: 'RUN_STATE_RUNNING',
    approvals: [
      { ...approval, kind: 'permission', decisions: ['approve', 'deny'] },
      { ...question, interactionMode: undefined },
    ],
    messages: [],
  };
  const posts = [];
  let receipt,
    fail = false;
  const server = createHttpsServer({ cert, key }, async (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    assert.equal(req.headers.authorization, 'Bearer ' + deviceToken);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/v1/history') {
      assert.equal(req.headers['x-agent-hub-approvals'], 'mcp-v1');
      assert.equal(url.searchParams.get('threadId'), threadId);
      return res.end(JSON.stringify(history));
    }
    if (url.pathname === '/v1/antigravity/history') return res.end(JSON.stringify(agHistory));
    if (url.pathname === '/v1/antigravity/approvals' && req.method === 'GET') {
      assert.equal(url.searchParams.get('operationId'), receipt.operationId);
      assert.deepEqual(JSON.parse(url.searchParams.get('target')), agTarget);
      return res.end(JSON.stringify(receipt));
    }
    assert.equal(req.method, 'POST');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks));
    posts.push(data);
    assert.equal(data.hostId, hostId);
    assert.equal(data.turnId, turnId);
    assert.equal(data.threadId, threadId);
    if (url.pathname === '/v1/approvals') {
      assert.deepEqual(JSON.parse(url.searchParams.get('target')), target);
      if (fail) return res.destroy();
      return res.end(JSON.stringify({ ok: true }));
    }
    assert.equal(url.pathname, '/v1/antigravity/approvals');
    assert.equal(url.searchParams.get('hostId'), hostId);
    assert.deepEqual(data.target, agTarget);
    receipt = {
      version: 1,
      threadId,
      turnId,
      target: agTarget,
      approvalId: data.approvalId,
      operationId: data.operationId,
      phase: 'pending',
      ok: false,
    };
    return res.end(JSON.stringify(receipt));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  new UnifiedPeerRegistry(dir).upsertPeer(
    {
      id: JSON.stringify(Object.values(target)),
      name: hostId,
      agentId: 'codex',
      hostId,
      target,
      fingerprint,
      routes: [
        { kind: 'lan', endpoint: 'https://127.0.0.1:' + server.address().port, active: true },
      ],
      authKind: 'device-token-v1',
      authorizationStatus: 'authorized',
      supportsAntigravity: true,
    },
    { deviceToken },
  );
  const run = (agent, cmd, ...args) =>
    runCliJson(
      [
        agent,
        cmd,
        '--peer',
        hostId,
        agent === 'codex' ? '--thread-id' : '--conversation-id',
        threadId,
        ...args,
      ],
      dir,
    );
  const codex = (...args) => run('codex', ...args);
  const ag = (...args) => run('antigravity', ...args);

  const status = await codex('status');
  assert.equal(status.exitCode, 0, status.raw);
  assert.equal(Object.keys(status.json)[0], 'attention');
  assert.match(status.json.attention, /🔴.*待审批 1.*待回答 1/);
  assert.equal(status.json.pendingQuestions[0].questions[0].options[0].label, '选项 A');
  assert.equal(status.json.pendingApprovals[0].decisionLabels.acceptAlways, undefined);
  assert.ok(!status.raw.includes(deviceToken));
  assert.equal(status.json.messages, undefined);
  const originalDetail = approval.detail;
  approval.detail = '超长工具说明'.repeat(5000);
  const overflow = await codex('status');
  assert.equal(overflow.json.requiresAction, true);
  assert.equal(overflow.json.pendingDetailsComplete, false);
  assert.equal(overflow.json.pendingApprovals[0].requestId, approvalId);
  assert.ok(Buffer.byteLength(overflow.raw) <= 16384);
  approval.detail = originalDetail;
  const large = await codex('history', '--limit', '20');
  assert.ok(Buffer.byteLength(large.raw) <= 16384);
  assert.equal(large.json.requiresAction, true);
  assert.equal(large.json.messagesCapped, true);
  assert.ok(large.json.messages.at(-1).text.endsWith('19'));
  assert.equal((await codex('approve', ...identify(questionId))).exitCode, 1);
  assert.equal(
    (await codex('approve', ...identify(approvalId), '--decision', 'acceptAlways')).exitCode,
    1,
  );
  assert.equal(
    (await codex('answer', '--turn-id', 'stale', '--request-id', questionId, '--text', 'yes'))
      .exitCode,
    1,
  );
  assert.equal(
    (await codex('answer', ...identify(questionId), '--answers-json', '{"wrong":["yes"]}'))
      .exitCode,
    1,
  );
  assert.equal(posts.length, 0);
  assert.equal((await codex('approve', ...identify(approvalId))).json.ok, true);
  assert.equal(posts.at(-1).decision, 'accept');
  assert.equal((await codex('deny', ...identify(approvalId))).json.ok, true);
  assert.equal(posts.at(-1).decision, 'decline');
  runtime.approvals = [question];
  runtime.state = 'idle';
  runtime.turnId = null;
  const idle = await codex('approvals');
  assert.equal(idle.json.pendingApprovalCount, 0);
  assert.equal(idle.json.pendingQuestionCount, 1);
  assert.equal(idle.json.pendingQuestions[0].turnId, turnId);
  assert.equal((await codex('answer', ...identify(questionId), '--text', '继续')).json.ok, true);
  assert.deepEqual(posts.at(-1).answers, { q0: ['继续'] });
  assert.equal(posts.at(-1).decision, '');
  runtime.state = 'waiting-for-approval';
  delete question.interactionMode;
  question.questions = [...question.questions, { id: 'q1', question: '第二题' }];
  const sync = await codex('status');
  assert.equal(sync.json.pendingApprovalCount, 0);
  assert.equal(sync.json.pendingQuestions[0].questionCount, 2);
  assert.equal((await codex('answer', ...identify(questionId), '--text', '继续')).exitCode, 1);
  fail = true;
  const uncertain = await codex(
    'answer',
    ...identify(questionId),
    '--answers-json',
    '{"q0":["A"],"q1":["B"]}',
  );
  assert.equal(uncertain.exitCode, 2);
  assert.equal(posts.length, 4);
  assert.deepEqual(posts.at(-1).answers, { q0: ['A'], q1: ['B'] });
  runtime.approvals = [];
  runtime.state = 'idle';
  assert.equal((await codex('status')).json.requiresAction, false);
  runtime.canControl = false;
  assert.equal((await codex('status')).json.requiresAction, null);
  delete runtime.approvals;
  runtime.state = 'waiting-for-approval';
  assert.match((await codex('history')).json.attention, /等待审批或回答/);

  const agStatus = await ag('status');
  assert.equal(agStatus.json.pendingApprovalCount, 1);
  assert.equal(agStatus.json.pendingQuestionCount, 1);
  const op = randomUUID();
  const answerArgs = ['answer', ...identify(questionId), '--text', '选项 A', '--operation-id', op];
  const submitted = await ag(...answerArgs);
  assert.equal(submitted.exitCode, 2, submitted.raw);
  assert.equal(submitted.json.phase, 'pending');
  assert.deepEqual(posts.at(-1).answers, { q0: ['选项 A'] });
  assert.equal(posts.at(-1).decision, '');
  receipt.phase = 'confirmed';
  receipt.ok = true;
  agHistory.approvals.pop();
  assert.equal((await ag('approval-status', '--operation-id', op)).json.ok, true);
  assert.equal((await ag(...answerArgs)).json.ok, true);
  assert.equal(
    (await ag('deny', ...identify(approvalId), '--operation-id', op)).json.error,
    'OPERATION_ID_CONFLICT',
  );
  assert.equal(posts.length, 5);
  await ag('deny', ...identify(approvalId));
  assert.equal(posts.at(-1).decision, 'deny');
  const generated = await ag('approve', ...identify(approvalId));
  assert.equal(posts.at(-1).decision, 'approve');
  receipt.phase = 'rejected';
  const queried = await ag(
    'approve',
    ...identify(approvalId),
    '--operation-id',
    generated.json.operationId,
  );
  assert.equal(queried.exitCode, 1);
  assert.equal(queried.json.phase, 'rejected');
  assert.equal(posts.length, 7);
  delete agHistory.approvals;
  assert.equal((await ag('status')).json.requiresAction, null);
});
