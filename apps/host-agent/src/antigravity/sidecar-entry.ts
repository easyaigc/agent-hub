import { InteractionWorker } from './interaction-worker.js';
import { failureAnchor, isStopNotice, trajectoryOffset } from './bridge.js';
import { FailureObserver } from './failure-observer.js';
import { failureText, terminalFailure, type FailureAnchor } from './run-errors.js';
import { ConversationProbes, DirectoryRefresh, statusIntervalMs } from './conversation-sync.js';
import { projectEffortModels, resolveVariant, type EffortModel } from './model-catalog.js';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  chatActionPath,
  chatActionRecords,
  clearStopRequest,
  commands,
  compareDispatchPriority,
  ensureAntigravityHookConfigured,
  localBinding,
  observation,
  operationPath,
  prompt,
  putObject,
  readConversationsSnapshot,
  readObject,
  readStopRequest,
  readTranscriptSteps,
  receipt,
  resolvedCommandConversationId,
  threadCreationPath,
  threadCreations,
  uuid,
  type AntigravityConversationSummary,
  type ConversationsSnapshot,
  type AntigravityProjectSummary,
} from './bridge.js';
import {
  dedupeRoots,
  mergeProjectCatalogs,
  readProjectConfigCatalog,
  uriToLocalPath,
} from './project-catalog.js';

const config = process.argv[2];
if (
  !config ||
  (!process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR && !process.env.ANTIGRAVITY_LS_ADDRESS)
) {
  throw new Error('Start this worker from the Antigravity desktop as a sidecar');
}
const binding = localBinding(config);
const run = promisify(execFile);

const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
const hasConversationService = Boolean(lsAddress && csrfToken);

// On Windows the official bat only forwards argv to language_server.exe agentapi.
// Validate that layout and invoke argv directly so shell syntax in a message is data.
function launcher() {
  if (process.platform !== 'win32') {
    const localBin = join(binding.dataRoot, 'bin', 'agentapi');
    return { file: existsSync(localBin) ? localBin : 'agentapi', args: [] };
  }
  const path = join(binding.dataRoot, 'bin', 'agentapi.bat');
  const match = /^@echo off\r?\n"([^"\r\n]+[\\/]language_server\.exe)" agentapi %\*\s*$/i.exec(
    readFileSync(path, 'utf8'),
  );
  if (!match?.[1] || !isAbsolute(match[1])) throw new Error('Unrecognized Antigravity launcher');
  return { file: match[1], args: ['agentapi'] };
}
const api = launcher();
const startedAt = Date.now();
if (binding.mode === 'machine-v2' && process.env.ANTIGRAVITY_DISABLE_AUTO_HOOK !== '1') {
  const hookScript = join(dirname(fileURLToPath(import.meta.url)), 'hook-entry.js');
  if (existsSync(hookScript)) {
    ensureAntigravityHookConfigured(binding, hookScript, config);
  }
}

async function callDesktopService<T>(
  method:
    | 'ListBackgroundTasks'
    | 'GetAllCascadeTrajectories'
    | 'GetCascadeTrajectorySteps'
    | 'HandleCascadeUserInteraction'
    | 'GetAvailableModels'
    | 'ListConversations'
    | 'GetConversation'
    | 'CreateConversation'
    | 'UpdateConversation',
  payload: Record<string, unknown>,
  timeoutMs = 10_000,
  readBody?: (body: AsyncIterable<Uint8Array>) => Promise<T | undefined>,
): Promise<T | undefined> {
  if (!lsAddress || !csrfToken) return undefined;
  const service =
    method === 'ListBackgroundTasks' ||
    method === 'GetAllCascadeTrajectories' ||
    method === 'GetAvailableModels' ||
    method === 'GetCascadeTrajectorySteps' ||
    method === 'HandleCascadeUserInteraction'
      ? 'exa.language_server_pb.LanguageServerService'
      : 'product.v1.ConversationService';
  const parsed = new URL(`http://${lsAddress}/${service}/${method}`);
  const body = JSON.stringify(payload);
  return await new Promise<T | undefined>((resolveReq) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (readBody && res.statusCode === 200) {
          void readBody(res).then(resolveReq, () => resolveReq(undefined));
          return;
        }
        res.on('error', () => resolveReq(undefined));
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          if (size > 2 * 1024 * 1024 || (res.statusCode ?? 0) !== 200) {
            resolveReq(undefined);
            return;
          }
          try {
            resolveReq(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch {
            resolveReq(undefined);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolveReq(undefined);
    });
    req.on('error', () => resolveReq(undefined));
    req.write(body);
    req.end();
  });
}

interface RawConversation {
  id?: string;
  metadata?: { createTime?: string; projectId?: string };
  annotations?: {
    title?: string;
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    conversationGroupId?: string;
  };
  state?: { summary?: string; runState?: string; updateTime?: string };
}

function toSummary(raw: RawConversation): AntigravityConversationSummary | null {
  if (!raw.id || !uuid(raw.id)) return null;
  const rs = raw.state?.runState;
  const runState: AntigravityConversationSummary['runState'] =
    rs === 'RUN_STATE_IDLE' || rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING'
      ? rs
      : 'UNKNOWN';
  return {
    id: raw.id,
    ...(raw.annotations?.title ? { title: raw.annotations.title } : {}),
    ...(raw.state?.summary ? { summary: raw.state.summary.slice(0, 240) } : {}),
    ...(raw.metadata?.projectId ? { projectId: raw.metadata.projectId } : {}),
    runState,
    ...(raw.state?.updateTime ? { updateTime: raw.state.updateTime } : {}),
    ...(raw.metadata?.createTime ? { createTime: raw.metadata.createTime } : {}),
    ...(raw.annotations?.archived === true ? { archived: true } : {}),
    ...(raw.annotations?.pinned === true ? { pinned: true } : {}),
    ...(raw.annotations?.starred === true ? { starred: true } : {}),
    ...(raw.annotations?.conversationGroupId
      ? { conversationGroupId: raw.annotations.conversationGroupId }
      : {}),
  };
}

let effortModels: EffortModel[] = [];
let refreshingModels: Promise<EffortModel[]> | undefined;
function refreshModels(): Promise<EffortModel[]> {
  if (binding.mode !== 'machine-v2' || !hasConversationService) return Promise.resolve([]);
  refreshingModels ??= callDesktopService('GetAvailableModels', {}, 5000)
    .then(projectEffortModels)
    .catch(() => [])
    .then((models) => {
      effortModels = models;
      heartbeat();
      return models;
    })
    .finally(() => {
      refreshingModels = undefined;
    });
  return refreshingModels;
}

const readTrajectory = (cascadeId: string, stepOffset: number) =>
  callDesktopService('GetCascadeTrajectorySteps', { cascadeId, stepOffset }, 3000);
const readFailure = (anchor: FailureAnchor) =>
  callDesktopService<string>(
    'GetCascadeTrajectorySteps',
    { cascadeId: anchor.conversationId, stepOffset: anchor.stepIndex },
    3000,
    (body) => terminalFailure(body, anchor),
  );
const failures = hasConversationService ? new FailureObserver(binding, readFailure) : undefined;
const interactions =
  binding.mode === 'machine-v2' && hasConversationService
    ? new InteractionWorker(binding, startedAt, {
        read: readTrajectory,
        send: (body) => callDesktopService('HandleCascadeUserInteraction', body, 4000),
        running: async (conversationId) => {
          const raw = await callDesktopService<RawConversation>(
            'GetConversation',
            { conversationId },
            3000,
          );
          return (
            raw?.id === conversationId &&
            !raw.annotations?.archived &&
            raw.state?.runState === 'RUN_STATE_RUNNING'
          );
        },
      })
    : undefined;
const heartbeat = () =>
  putObject(join(binding.directory, 'heartbeat.json'), {
    mode: binding.mode,
    ...(binding.conversationId ? { conversationId: binding.conversationId } : {}),
    startedAt,
    hasConversationService,
    entryPath: fileURLToPath(import.meta.url),
    ...(effortModels.length ? { effortModels } : {}),
    handlers: hasConversationService
      ? ['thread-creations', 'chat-actions', 'failures', ...(interactions ? ['approvals'] : [])]
      : [],
  });

const projectCacheFile = join(binding.directory, 'projects-cache.json');
const projectCache = new Map<string, AntigravityProjectSummary>();
const failedProjectLookups = new Map<string, number>();
const PROJECT_FAILURE_TTL_MS = 60_000;

const initialSnapshot = readConversationsSnapshot(binding);
for (const existing of [
  ...(readObject<{ projects?: AntigravityProjectSummary[] }>(projectCacheFile)?.projects ?? []),
  ...(initialSnapshot.projects ?? []),
]) {
  if (existing.id && existing.name) projectCache.set(existing.id, existing);
}

function saveProjectCache() {
  try {
    putObject(projectCacheFile, {
      updatedAt: Date.now(),
      projects: [...projectCache.values()],
    });
  } catch {
    // Non-fatal cache persistence error.
  }
}

async function resolveProjectMetadata(
  projectId: string,
  sampleConversationId: string,
): Promise<AntigravityProjectSummary | undefined> {
  if (!projectId || projectId === 'outside-of-project') return undefined;
  const cached = projectCache.get(projectId);
  if (cached) return cached;
  const failedAt = failedProjectLookups.get(projectId);
  if (failedAt && Date.now() - failedAt < PROJECT_FAILURE_TTL_MS) return undefined;
  try {
    const { stdout } = await run(
      api.file,
      [...api.args, 'get-conversation-metadata', sampleConversationId],
      { timeout: 6_000, maxBuffer: 512 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      response?: {
        conversationMetadata?: {
          metadata?: {
            workspaces?: Array<{ workspaceFolderAbsoluteUri?: string }>;
            workspaceUris?: string[];
          };
        };
      };
    };
    const meta = parsed.response?.conversationMetadata?.metadata;
    const roots = dedupeRoots([
      ...(meta?.workspaces ?? []).map((ws) => uriToLocalPath(ws?.workspaceFolderAbsoluteUri)),
      ...(meta?.workspaceUris ?? []).map((uri) => uriToLocalPath(uri)),
    ]);
    if (roots.length === 0) {
      failedProjectLookups.set(projectId, Date.now());
      return undefined;
    }
    const primary = roots[0]!;
    const name = basename(primary) || primary;
    const summary: AntigravityProjectSummary = {
      id: projectId,
      name,
      path: primary,
      roots,
      source: 'conversation-metadata',
    };
    projectCache.set(projectId, summary);
    failedProjectLookups.delete(projectId);
    saveProjectCache();
    return summary;
  } catch {
    failedProjectLookups.set(projectId, Date.now());
    return undefined;
  }
}

// Read the desktop task list once per tick, not once per conversation. Only
// project counts for IDs already in the authorized directory. Task bodies,
// commands and child IDs never enter the snapshot or the mobile protocol.
let taskCounts: Map<string, number> | undefined;
let pollingTasks = false;
let lastTaskRead = 0;
async function refreshBackgroundTasks() {
  if (pollingTasks || binding.mode !== 'machine-v2') return;
  pollingTasks = true;
  try {
    const response = await callDesktopService<{ tasks?: { conversationId?: string }[] }>(
      'ListBackgroundTasks',
      {},
      3000,
    );
    // An empty protobuf list can be encoded as {}. A failed request is
    // different: keep the last observation briefly, then stop claiming it.
    if (
      response &&
      typeof response === 'object' &&
      !Array.isArray(response) &&
      (response.tasks === undefined || Array.isArray(response.tasks))
    ) {
      taskCounts = new Map();
      for (const task of response.tasks ?? []) {
        const id = task?.conversationId;
        if (id && uuid(id)) taskCounts.set(id, (taskCounts.get(id) ?? 0) + 1);
      }
      lastTaskRead = Date.now();
    } else if (Date.now() - lastTaskRead > 15000) {
      taskCounts = undefined;
    } else return;
    if (snapshot.conversations.some((c) => c.backgroundTaskCount !== taskCounts?.get(c.id)))
      publishDirectory(snapshot);
  } finally {
    pollingTasks = false;
  }
}

type TrajectorySummary = {
  status?: string;
  lastModifiedTime?: string;
  stepCount?: number;
  interrupted?: boolean;
  killed?: boolean;
};

// Historical activity comes from the last step of an idle trajectory. Editing
// a title or pin can change the directory timestamp without executing a turn.
async function readActivity() {
  if (binding.mode !== 'machine-v2') return;
  const response = await callDesktopService<{
    trajectorySummaries?: Record<string, TrajectorySummary>;
  }>('GetAllCascadeTrajectories', { excludeSubtrajectories: true }, 3000);
  return response?.trajectorySummaries;
}

let snapshot = initialSnapshot;
let lastConversationsPayload = '';
let lastConversationsWrittenAt = 0;
const signatures = new Map<string, string>();
const dirty = new Set<string>();
const refresh = new DirectoryRefresh(syncConversations);
const probes = new ConversationProbes<RawConversation>(async (conversationId) => {
  const previous = snapshot.conversations.find((c) => c.id === conversationId);
  const raw = await callDesktopService<RawConversation>('GetConversation', { conversationId });
  if (raw?.id === conversationId && raw.state?.runState) {
    const current = snapshot.conversations.find((c) => c.id === conversationId);
    const entry = toSummary(raw);
    if (current && current === previous && entry && entry.runState !== 'UNKNOWN') {
      // The detail endpoint may omit annotations and project metadata. Do not
      // replace the full directory entry with a sparse status response.
      const next = mergeState(current, entry);
      if (next !== current) {
        const conversations = snapshot.conversations.map((c) => (c === current ? next : c));
        try {
          publishDirectory({ ...snapshot, conversations });
        } catch {
          // A projection write must never block a live idle check or a receipt.
          dirty.add(conversationId);
          return raw;
        }
      }
      dirty.delete(conversationId);
      if (interactions) {
        const sig = transcriptSignature(binding.dataRoot, conversationId);
        void interactions
          .observe(
            conversationId,
            entry.runState === 'RUN_STATE_RUNNING' && !entry.archived,
            sig,
            () => trajectoryOffset(binding.dataRoot, conversationId),
          )
          .catch(() => console.warn('Antigravity interaction observation failed'));
      }
    }
  }
  return raw;
});

function mergeState(
  current: AntigravityConversationSummary,
  latest: AntigravityConversationSummary,
) {
  if (
    current.updateTime &&
    latest.updateTime &&
    Date.parse(latest.updateTime) < Date.parse(current.updateTime)
  )
    return current;
  if (
    current.runState === latest.runState &&
    (!latest.updateTime || latest.updateTime === current.updateTime) &&
    (!latest.summary || latest.summary === current.summary)
  )
    return current;
  const ended =
    (current.runState === 'RUN_STATE_RUNNING' || current.runState === 'RUN_STATE_CANCELLING') &&
    latest.runState === 'RUN_STATE_IDLE' &&
    latest.updateTime &&
    latest.updateTime !== current.updateTime &&
    Number.isFinite(Date.parse(latest.updateTime));
  const { lastActivityAt: previousActivity, ...metadata } = current;
  const activity = ended ? latest.updateTime : (latest.lastActivityAt ?? previousActivity);
  return {
    ...metadata,
    ...(latest.runState === 'RUN_STATE_IDLE' && activity ? { lastActivityAt: activity } : {}),
    runState: latest.runState,
    ...(latest.updateTime ? { updateTime: latest.updateTime } : {}),
    ...(latest.summary ? { summary: latest.summary } : {}),
  };
}

function publishDirectory({
  conversations,
  projects,
  projectCompleteness,
}: Omit<ConversationsSnapshot, 'updatedAt'>) {
  conversations = conversations.map((entry) => {
    const count = taskCounts?.get(entry.id);
    if (entry.backgroundTaskCount === count) return entry;
    const { backgroundTaskCount: _old, ...rest } = entry;
    if (!count) return rest;
    return { ...rest, backgroundTaskCount: count };
  });
  conversations.sort((a, b) => {
    const ta = Date.parse(a.updateTime ?? a.createTime ?? '') || 0;
    const tb = Date.parse(b.updateTime ?? b.createTime ?? '') || 0;
    return tb - ta || a.id.localeCompare(b.id);
  });
  const body = {
    conversations,
    ...(projects?.length ? { projects } : {}),
    ...(projectCompleteness ? { projectCompleteness } : {}),
  };
  const serialized = JSON.stringify(body);
  const now = Date.now();
  if (serialized !== lastConversationsPayload || now - lastConversationsWrittenAt >= 30_000) {
    const next = { updatedAt: now, ...body };
    putObject(join(binding.directory, 'conversations.json'), next);
    snapshot = next;
    lastConversationsPayload = serialized;
    lastConversationsWrittenAt = now;
  }
}

async function syncConversations() {
  const before = new Map(snapshot.conversations.map((c) => [c.id, c]));
  const activity = readActivity().catch(() => undefined);
  const collected = new Map<string, AntigravityConversationSummary>();
  let pageToken: string | undefined;
  const seenTokens = new Set<string>();
  for (;;) {
    const res = await callDesktopService<{
      conversations?: RawConversation[];
      nextPageToken?: string;
    }>(
      'ListConversations',
      {
        pageSize: 100,
        includeArchived: false,
        parentConversationId: '',
        ...(pageToken ? { pageToken } : {}),
      },
      60_000,
    );
    // A failed page is not the end of the directory. Keep the last complete snapshot.
    if (!res || !Array.isArray(res.conversations)) return;
    for (const raw of res.conversations) {
      const summary = toSummary(raw);
      if (!summary) return;
      collected.set(summary.id, summary);
    }
    if (res.nextPageToken !== undefined && typeof res.nextPageToken !== 'string') return;
    const next = res.nextPageToken?.trim() ?? '';
    if (!next) break;
    if (seenTokens.has(next)) return;
    seenTokens.add(next);
    pageToken = next;
  }

  const configCatalog = readProjectConfigCatalog(binding.projectConfigRoot);
  const configIds = new Set(configCatalog.projects.map((p) => p.id));
  const convProjects: AntigravityProjectSummary[] = [];
  const attemptedProjects = new Set<string>();

  for (const conv of collected.values()) {
    if (
      !conv.projectId ||
      conv.projectId === 'outside-of-project' ||
      configIds.has(conv.projectId) ||
      attemptedProjects.has(conv.projectId)
    ) {
      continue;
    }
    attemptedProjects.add(conv.projectId);
    const resolved = await resolveProjectMetadata(conv.projectId, conv.id);
    if (resolved) convProjects.push(resolved);
  }

  const projects = mergeProjectCatalogs(configCatalog.projects, convProjects);
  const summaries = await activity;
  for (const entry of collected.values()) {
    if (entry.runState !== 'RUN_STATE_IDLE') continue;
    const trajectory = summaries?.[entry.id];
    const prior = before.get(entry.id);
    if (
      trajectory?.status === 'CASCADE_RUN_STATUS_IDLE' &&
      !trajectory.interrupted &&
      !trajectory.killed &&
      (trajectory.stepCount ?? 0) > 0 &&
      trajectory.lastModifiedTime &&
      Number.isFinite(Date.parse(trajectory.lastModifiedTime))
    ) {
      entry.lastActivityAt = trajectory.lastModifiedTime;
    } else if (!trajectory && prior?.lastActivityAt && prior.updateTime === entry.updateTime) {
      entry.lastActivityAt = prior.lastActivityAt;
    }
  }
  // A status read can finish while a slow page or project lookup is in flight.
  for (const current of snapshot.conversations) {
    const listed = collected.get(current.id);
    if (listed && current !== before.get(current.id))
      collected.set(current.id, mergeState(listed, current));
  }
  publishDirectory({
    conversations: [...collected.values()],
    projects,
    projectCompleteness: configCatalog.completeness,
  });
  for (const id of signatures.keys()) {
    if (!collected.has(id)) signatures.delete(id);
  }
  for (const id of dirty) {
    if (!collected.has(id)) dirty.delete(id);
  }
  for (const id of collected.keys()) {
    if (!signatures.has(id)) signatures.set(id, transcriptSignature(binding.dataRoot, id));
  }
}

let updatingStates = false;
async function updateStates() {
  if (updatingStates) return;
  updatingStates = true;
  try {
    probes.prune();
    // Stat only the two known transcript paths. Never read conversation text
    // here or fan out a directory-wide burst of requests after startup.
    for (const { id, runState } of snapshot.conversations) {
      if (!uuid(id)) continue;
      const sig = transcriptSignature(binding.dataRoot, id);
      const previous = signatures.get(id);
      signatures.set(id, sig);
      if (previous !== undefined && previous !== sig) dirty.add(id);
      if (
        dirty.has(id) ||
        runState === 'RUN_STATE_RUNNING' ||
        runState === 'RUN_STATE_CANCELLING'
      ) {
        await probes.get(id);
      }
    }
  } finally {
    updatingStates = false;
  }
}

function refreshDirectory(changed = false) {
  if (hasConversationService) void refresh.tick(changed).catch(() => {});
}

const MAX_SETTLED_CACHE = 50_000;
const settledOperations = new Set<string>();
const settledThreadCreations = new Set<string>();
const settledChatActions = new Set<string>();
const IDLE_SETTLE_WITHOUT_REPLY_GRACE_MS = 5_000;
const lastReconcileCheck = new Map<
  string,
  {
    transcriptSig: string;
    foundBoundary: boolean;
    idleObservedSince?: number;
    checkedAt: number;
  }
>();

function rememberSettled(cache: Set<string>, id: string): void {
  if (cache.size >= MAX_SETTLED_CACHE) cache.clear();
  cache.add(id);
}

function transcriptSignature(dataRoot: string, convId: string): string {
  const logsDir = join(dataRoot, 'brain', convId, '.system_generated', 'logs');
  return ['transcript.jsonl', 'transcript_full.jsonl']
    .map((name) => {
      try {
        const st = statSync(join(logsDir, name), { throwIfNoEntry: false });
        return st ? `${st.size}:${Math.trunc(st.mtimeMs)}` : '0:0';
      } catch {
        return '0:0';
      }
    })
    .join('|');
}

const inFlightConversations = new Set<string>();
let scanningQueue = false;

async function dispatchOne(pending: ReturnType<typeof commands>[number]) {
  const action = pending.action ?? (pending.conversationId ? 'send' : 'create');
  const lockKey =
    action === 'send' ? `conv:${pending.conversationId}` : `create:${pending.operationId}`;
  if (inFlightConversations.has(lockKey)) return;

  if (binding.mode === 'bound-v1') {
    let readyToSend = observation(binding)?.phase === 'idle';
    if (!readyToSend && hasConversationService && pending.conversationId) {
      const conv = await probes.get(pending.conversationId);
      readyToSend = conv?.state?.runState === 'RUN_STATE_IDLE';
    }
    if (!readyToSend) return;
  } else if (action === 'send' && hasConversationService && pending.conversationId) {
    const stopReq = readStopRequest(binding, pending.conversationId);
    if (stopReq && !stopReq.consumed) return;
    const conv = await probes.get(pending.conversationId);
    // Only dispatch on explicitly confirmed RUN_STATE_IDLE; never submit during
    // RUNNING, CANCELLING, UNKNOWN, or failed status lookup.
    if (conv?.state?.runState !== 'RUN_STATE_IDLE') return;
    if (stopReq) clearStopRequest(binding, pending.conversationId);
  }

  inFlightConversations.add(lockKey);
  try {
    const directory = operationPath(binding, pending.operationId);
    // mkdir is the durable one-way fence shared with hook-entry and queue cancellation.
    // A process death or concurrent cancel/hook claim never enables replay.
    try {
      mkdirSync(join(directory, 'claim'), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
      throw error;
    }
    // A queued request can outlive its account's model list. Never let
    // agentapi substitute Flash for a selection we can no longer verify.
    if (pending.effort) {
      const models = await refreshModels().catch(() => []);
      const exact = resolveVariant(models, pending.modelGroup ?? '', pending.effort);
      if (!exact || exact !== pending.model) {
        putObject(join(directory, 'completion.json'), {
          outcome: 'failed',
          error: 'ANTIGRAVITY_EFFORT_UNAVAILABLE',
          reply: '',
          finishedAt: new Date().toISOString(),
        });
        return;
      }
    }
    let ok = false;
    let createdConversationId: string | undefined;

    try {
      if (action === 'create') {
        // Choose ONE transport before invocation; never fall back to CLI new-conversation
        // after calling CreateConversation, which could create a duplicate conversation.
        if (hasConversationService) {
          const created = await callDesktopService<{ conversation?: RawConversation }>(
            'CreateConversation',
            {
              ...(pending.title ? { title: pending.title } : {}),
              ...(pending.model ? { model: pending.model } : {}),
              ...(pending.projectId ? { projectId: pending.projectId } : {}),
              prompt: [{ text: prompt(pending) }],
            },
            20_000,
          );
          if (created?.conversation?.id && uuid(created.conversation.id)) {
            createdConversationId = created.conversation.id;
            putObject(join(directory, 'created.json'), { conversationId: createdConversationId });
            ok = true;
          }
        } else {
          const args = [...api.args, 'new-conversation'];
          if (pending.model) args.push(`--model=${pending.model}`);
          if (pending.title) args.push(`--title=${pending.title}`);
          args.push(prompt(pending));
          const { stdout } = await run(api.file, args, {
            windowsHide: true,
            timeout: 20_000,
            maxBuffer: 128 * 1024,
          });
          const match = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.exec(stdout);
          if (match?.[0]) {
            createdConversationId = match[0].toLowerCase();
            putObject(join(directory, 'created.json'), { conversationId: createdConversationId });
          }
          ok = true;
        }
      } else {
        const targetConv = pending.conversationId!;
        const args = [...api.args, 'send-message'];
        if (pending.asUser) {
          args.push('--as-user');
          if (pending.model) args.push(`--model=${pending.model}`);
        } else if (pending.title) {
          args.push(`--title=${pending.title}`);
        }
        args.push(targetConv, prompt(pending));
        await run(api.file, args, {
          windowsHide: true,
          timeout: 20_000,
          maxBuffer: 128 * 1024,
        });
        ok = true;
      }
    } catch {
      // The command can fail after submission. Reconciler / Hooks can still recover this receipt.
    }
    putObject(join(directory, 'dispatch.json'), {
      ok,
      ...(createdConversationId ? { conversationId: createdConversationId } : {}),
    });
    if (ok) {
      if (
        action === 'send' &&
        pending.conversationId &&
        snapshot.conversations.some((c) => c.id === pending.conversationId)
      )
        dirty.add(pending.conversationId);
      else refreshDirectory(true);
    }
  } finally {
    inFlightConversations.delete(lockKey);
  }
}

async function dispatch() {
  if (scanningQueue) return;
  scanningQueue = true;
  try {
    const pendingList = commands(binding, {
      unclaimedOnly: true,
      excludeIds: settledOperations,
      onSettled: (id) => rememberSettled(settledOperations, id),
    })
      .filter((command) => {
        const rec = receipt(binding, command);
        return !rec.completion && (rec.state === 'accepted' || rec.state === 'queued');
      })
      .sort((a, b) => compareDispatchPriority(binding, a, b));
    if (pendingList.length === 0) return;

    const seenConversations = new Set<string>();
    const candidates: typeof pendingList = [];
    for (const command of pendingList) {
      const action = command.action ?? (command.conversationId ? 'send' : 'create');
      if (action === 'send' && command.conversationId) {
        if (seenConversations.has(command.conversationId)) continue;
        seenConversations.add(command.conversationId);
      }
      candidates.push(command);
      if (candidates.length >= 4) break;
    }

    await Promise.all(candidates.map((cmd) => dispatchOne(cmd)));
  } finally {
    scanningQueue = false;
  }
}

let reconciling = false;
async function reconcileActiveOperations() {
  if (!hasConversationService || reconciling) return;
  reconciling = true;
  try {
    for (const command of commands(binding, {
      activeOnly: true,
      excludeIds: settledOperations,
      onSettled: (id) => {
        rememberSettled(settledOperations, id);
        lastReconcileCheck.delete(id);
      },
    })) {
      const directory = operationPath(binding, command.operationId);
      if (existsSync(join(directory, 'completion.json'))) {
        rememberSettled(settledOperations, command.operationId);
        lastReconcileCheck.delete(command.operationId);
        continue;
      }
      if (!existsSync(join(directory, 'claim'))) continue;
      const convId = resolvedCommandConversationId(binding, command);
      if (!convId) continue;

      const sig = transcriptSignature(binding.dataRoot, convId);
      const prevCheck = lastReconcileCheck.get(command.operationId);
      if (prevCheck && prevCheck.transcriptSig === sig && !prevCheck.foundBoundary) {
        continue;
      }
      const claimStat = statSync(join(directory, 'claim'), { throwIfNoEntry: false });
      const restartedAfterClaim = Boolean(claimStat && startedAt > claimStat.mtimeMs);
      let idleConfirmed = false;
      if (prevCheck && prevCheck.transcriptSig === sig && prevCheck.foundBoundary) {
        // Boundary already observed and transcript has not grown; only re-read
        // transcript once GetConversation confirms RUN_STATE_IDLE (immediately after
        // a sidecar restart, or after continuous idle grace for in-process stops/switches).
        const conv = await probes.get(convId);
        if (conv?.state?.runState !== 'RUN_STATE_IDLE') {
          delete prevCheck.idleObservedSince;
          prevCheck.checkedAt = Date.now();
          continue;
        }
        if (!restartedAfterClaim) {
          const now = Date.now();
          if (prevCheck.idleObservedSince === undefined) {
            prevCheck.idleObservedSince = now;
            prevCheck.checkedAt = now;
            continue;
          }
          if (now - prevCheck.idleObservedSince < IDLE_SETTLE_WITHOUT_REPLY_GRACE_MS) {
            prevCheck.checkedAt = now;
            continue;
          }
        }
        idleConfirmed = transcriptSignature(binding.dataRoot, convId) === sig;
      }

      const steps = readTranscriptSteps(binding.dataRoot, convId);
      const marker = `[Agent Hub operation ${command.operationId}]`;
      const boundary = steps.findLastIndex(
        (step) =>
          (step.type === 'SYSTEM_MESSAGE' || step.type === 'USER_INPUT') &&
          typeof step.content === 'string' &&
          step.content.includes(marker),
      );
      if (boundary < 0) {
        lastReconcileCheck.set(command.operationId, {
          transcriptSig: sig,
          foundBoundary: false,
          checkedAt: Date.now(),
        });
        continue;
      }

      const startedFile = join(directory, 'started.json');
      if (!existsSync(startedFile)) {
        putObject(startedFile, { at: Date.now() });
      }

      // Bound reply attribution strictly before the next real USER_INPUT or Agent Hub
      // operation turn so a later turn's response can never be misattributed to this
      // operation, while internal runtime <SYSTEM_MESSAGE> notifications (e.g. background
      // task completion/cancellation notices injected mid-turn) do NOT truncate the turn.
      const nextTurnOffset = steps
        .slice(boundary + 1)
        .findIndex(
          (step) =>
            step.type === 'USER_INPUT' ||
            (step.type === 'SYSTEM_MESSAGE' &&
              typeof step.content === 'string' &&
              step.content.includes('[Agent Hub operation ')),
        );
      const turnEnd = nextTurnOffset >= 0 ? boundary + 1 + nextTurnOffset : steps.length;
      const turnSteps = steps.slice(boundary + 1, turnEnd);
      const result = turnSteps.findLast(
        (step) =>
          step.type === 'PLANNER_RESPONSE' &&
          step.source === 'MODEL' &&
          step.status === 'DONE' &&
          typeof step.content === 'string' &&
          step.content.trim().length > 0,
      );
      const reply = typeof result?.content === 'string' ? result.content.slice(0, 100_000) : '';
      const stopped = turnSteps.some(isStopNotice);
      const lastError = turnSteps.findLastIndex((step) => step.type === 'ERROR_MESSAGE');
      const lastReply = result ? turnSteps.indexOf(result) : -1;
      const finalError = lastError > lastReply ? turnSteps[lastError] : undefined;

      // When a subsequent turn has already started, this operation's turn is definitively
      // over even if the conversation is currently RUN_STATE_RUNNING on the newer turn.
      const isIdle =
        nextTurnOffset >= 0 ||
        idleConfirmed ||
        (await probes.get(convId))?.state?.runState === 'RUN_STATE_IDLE';
      if (!isIdle) {
        lastReconcileCheck.set(command.operationId, {
          transcriptSig: sig,
          foundBoundary: true,
          checkedAt: Date.now(),
        });
        continue;
      }

      const staleStop = readStopRequest(binding, convId);
      if (staleStop && (staleStop.consumed || Date.now() - staleStop.requestedAt > 5_000)) {
        clearStopRequest(binding, convId);
      }

      // A Stop hook normally owns settlement. On a missed hook, check a silent
      // turn once it reaches the existing idle grace, never during live polling.
      let failure = finalError
        ? failureText(
            finalError.error ?? finalError.content,
            finalError.error_code,
            finalError.created_at,
          )
        : undefined;
      if (
        !stopped &&
        !failure &&
        !reply &&
        (nextTurnOffset >= 0 || idleConfirmed || restartedAfterClaim)
      ) {
        const input = steps[boundary];
        const anchor = input && failureAnchor(convId, input, command.operationId);
        if (anchor && anchor.stepIndex >= 0) failure = await readFailure(anchor);
      }
      if (!readObject(join(directory, 'completion.json'))) {
        if (stopped || failure) {
          putObject(join(directory, 'completion.json'), {
            outcome: stopped ? 'interrupted' : 'failed',
            ...(!stopped && failure ? { error: failure } : {}),
            reply: '',
            finishedAt: new Date().toISOString(),
          });
          rememberSettled(settledOperations, command.operationId);
          lastReconcileCheck.delete(command.operationId);
        } else if (reply) {
          putObject(join(directory, 'completion.json'), {
            outcome: 'completed',
            ...(command.effort && typeof result?.model === 'string' && result.model.trim()
              ? {
                  observedModel: result.model.trim(),
                  modelMatched: result.model.trim() === command.model,
                }
              : {}),
            reply,
            finishedAt: new Date().toISOString(),
          });
          rememberSettled(settledOperations, command.operationId);
          lastReconcileCheck.delete(command.operationId);
        } else if (nextTurnOffset >= 0) {
          // A subsequent turn has already started while this turn produced no text reply
          // (e.g. tool-only or interrupted turn). Settle cleanly so the conversation never
          // stays permanently locked with HTTP 409.
          const hadPlanner = turnSteps.some((step) => step.type === 'PLANNER_RESPONSE');
          putObject(join(directory, 'completion.json'), {
            outcome: hadPlanner ? 'completed' : 'interrupted',
            reply: '',
            finishedAt: new Date().toISOString(),
          });
          rememberSettled(settledOperations, command.operationId);
          lastReconcileCheck.delete(command.operationId);
        } else {
          // Turn reached RUN_STATE_IDLE without a text reply, ERROR_MESSAGE, or next turn
          // (e.g. quota stop, account switch, or mid-turn process restart). Settle once
          // either a restart is observed or continuous idle persists past the grace window.
          const now = Date.now();
          const idleSince =
            prevCheck &&
            prevCheck.transcriptSig === sig &&
            prevCheck.idleObservedSince !== undefined
              ? prevCheck.idleObservedSince
              : now;
          if (!restartedAfterClaim && now - idleSince < IDLE_SETTLE_WITHOUT_REPLY_GRACE_MS) {
            lastReconcileCheck.set(command.operationId, {
              transcriptSig: sig,
              foundBoundary: true,
              idleObservedSince: idleSince,
              checkedAt: now,
            });
            continue;
          }
          if (transcriptSignature(binding.dataRoot, convId) !== sig) {
            lastReconcileCheck.delete(command.operationId);
            continue;
          }
          putObject(join(directory, 'completion.json'), {
            outcome: 'interrupted',
            reply: '',
            finishedAt: new Date().toISOString(),
          });
          rememberSettled(settledOperations, command.operationId);
          lastReconcileCheck.delete(command.operationId);
        }
      }
    }
  } finally {
    reconciling = false;
  }
}

let processingThreadCreations = false;
async function dispatchThreadCreations() {
  if (!hasConversationService || processingThreadCreations) return;
  processingThreadCreations = true;
  try {
    for (const req of threadCreations(binding, {
      pendingOnly: true,
      excludeIds: settledThreadCreations,
      onSettled: (id) => rememberSettled(settledThreadCreations, id),
    })) {
      const dir = threadCreationPath(binding, req.clientOperationId);
      if (
        existsSync(join(dir, 'migration-hold')) ||
        existsSync(join(dir, 'result.json')) ||
        existsSync(join(dir, 'claim'))
      )
        continue;
      mkdirSync(join(dir, 'claim'), { mode: 0o700 });
      try {
        const res = await callDesktopService<{ conversation?: RawConversation }>(
          'CreateConversation',
          {
            ...(req.projectId ? { projectId: req.projectId } : {}),
          },
          15_000,
        );
        const created = res?.conversation;
        if (!created?.id || !uuid(created.id)) {
          putObject(join(dir, 'result.json'), {
            phase: 'outcome-unknown',
            error: 'Antigravity 新建会话未返回有效 ID，请查询原操作或刷新会话列表',
          });
          continue;
        }
        const rawProj = created.metadata?.projectId;
        const resolvedProjectId = rawProj && rawProj !== 'outside-of-project' ? rawProj : null;
        if (
          req.projectId !== null &&
          resolvedProjectId !== null &&
          resolvedProjectId !== req.projectId
        ) {
          putObject(join(dir, 'result.json'), {
            phase: 'rejected',
            error: '新建会话的项目归属与请求不一致',
          });
          continue;
        }
        const title =
          created.annotations?.title?.trim() ||
          created.state?.summary?.trim() ||
          created.id.slice(0, 8);
        putObject(join(dir, 'result.json'), {
          phase: 'confirmed',
          conversation: {
            id: created.id,
            hostId: req.hostId,
            projectId: resolvedProjectId,
            title,
            state: 'idle',
            archived: created.annotations?.archived === true,
          },
          error: null,
        });
        refreshDirectory(true);
      } catch {
        putObject(join(dir, 'result.json'), {
          phase: 'outcome-unknown',
          error: 'Antigravity 新建会话结果未知，请查询原操作',
        });
      }
    }
  } finally {
    processingThreadCreations = false;
  }
}

let processingChatActions = false;
async function dispatchChatActions() {
  if (!hasConversationService || processingChatActions) return;
  processingChatActions = true;
  try {
    for (const record of chatActionRecords(binding, {
      pendingOnly: true,
      excludeIds: settledChatActions,
      onSettled: (id) => rememberSettled(settledChatActions, id),
    })) {
      const dir = chatActionPath(binding, record.clientOperationId);
      if (
        existsSync(join(dir, 'migration-hold')) ||
        existsSync(join(dir, 'result.json')) ||
        existsSync(join(dir, 'claim'))
      )
        continue;
      mkdirSync(join(dir, 'claim'), { mode: 0o700 });
      const annotations: Record<string, unknown> =
        record.action === 'pin'
          ? { pinned: true }
          : record.action === 'unpin'
            ? { pinned: false }
            : record.action === 'archive'
              ? { archived: true }
              : record.action === 'unarchive'
                ? { archived: false }
                : { title: record.title ?? '' };
      try {
        const res = await callDesktopService<RawConversation & { conversation?: RawConversation }>(
          'UpdateConversation',
          {
            conversationId: record.threadId,
            annotations,
          },
          12_000,
        );
        const updated = res?.conversation ?? res;
        if (updated?.id === record.threadId) {
          putObject(join(dir, 'result.json'), { phase: 'confirmed', error: null });
          refreshDirectory(true);
        } else {
          putObject(join(dir, 'result.json'), {
            phase: 'outcome-unknown',
            error: 'Antigravity 未确认会话更新结果，请查询原记录',
          });
        }
      } catch {
        putObject(join(dir, 'result.json'), {
          phase: 'outcome-unknown',
          error: 'Antigravity 会话管理操作结果未知，请查询原记录',
        });
      }
    }
  } finally {
    processingChatActions = false;
  }
}

heartbeat();
void refreshModels().catch(() => {});
setInterval(() => void refreshModels().catch(() => {}), 60_000);
refreshDirectory(true);
if (hasConversationService) void refreshBackgroundTasks().catch(() => {});
setInterval(heartbeat, 4000);
if (failures)
  setInterval(
    () =>
      void failures.tick().catch(() => console.warn('Antigravity failure observation unavailable')),
    500,
  );
if (interactions)
  setInterval(
    () =>
      void interactions
        .dispatch()
        .catch(() => console.warn('Antigravity approval receipt unavailable')),
    500,
  );
if (hasConversationService) {
  setInterval(() => {
    refreshDirectory();
    void refreshBackgroundTasks().catch(() => {});
    void updateStates().catch(() => {});
  }, statusIntervalMs);
}
setInterval(() => void dispatch().catch(() => {}), 350);
setInterval(() => void dispatchThreadCreations().catch(() => {}), 350);
setInterval(() => void dispatchChatActions().catch(() => {}), 350);
setInterval(() => void reconcileActiveOperations().catch(() => {}), 1000);
