import { directParentCatalog, verifyOfficialChild, snapshotLineagePage } from './parent-lineage.js';
import { diagnosticEvent } from './diagnostic-events.js';
import { retireMetadataProcess } from './metadata-process.js';
import { withWindowsProcessCreationAsync } from './windows-process.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createJsonLineReader } from './json-lines.js';
import { dirname, isAbsolute, normalize, sep } from 'node:path';
import type { ClientType, WorkspaceSidebar } from '@codex-manage/protocol';
import { isoTimestamp, renderItem, turnCompletedAt, type RenderItem } from './runtime.js';
import { DesktopSidebar, desktopPinnedSection } from './desktop-sidebar.js';
import { historyIdentity } from './desktop-history-identity.js';
import { isDesktopHistoryCursor } from './desktop-history-cursor.js';
import { desktopTitle } from './desktop-title.js';

export const codexClientType: ClientType = { id: 'codex', name: 'Codex' };

/** Internal metadata-only selector, evaluated after the previous reader has fully closed. */
export type HistoryExecutableResolver = (currentExecutable: string) => string | Promise<string>;

const readerFailures = {
  resolve: [
    'CODEX_READER_EXECUTABLE_RESOLUTION_FAILED',
    'Codex metadata executable resolution failed',
  ],
  spawn: ['CODEX_READER_SPAWN_FAILED', 'Codex executable unavailable'],
  shutdown: ['CODEX_READER_EXIT_UNCONFIRMED', 'Previous metadata reader exit unconfirmed'],
  closed: ['CODEX_READER_CLOSED', 'Reader closed'],
} as const;
const readerOsCodes = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOEXEC',
  'EINVAL',
  'E2BIG',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'EAGAIN',
  'EPIPE',
  'ECONNRESET',
  'ETIMEDOUT',
]);
function readerFailure(stage: keyof typeof readerFailures, error?: unknown): Error {
  const rawCode =
    error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const osCode = typeof rawCode === 'string' && readerOsCodes.has(rawCode) ? rawCode : 'UNKNOWN';
  const [code, message] = readerFailures[stage];
  // Only bounded classifications cross the reader boundary, never raw errors or causes.
  return Object.assign(new Error(message), {
    name: `CodexMetadataReader_${stage}_${osCode}`,
    code,
    role: 'metadata-reader',
    stage,
    osCode,
  });
}

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Codex response');
  return value as RecordValue;
};
const string = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('Invalid Codex string');
  return value;
};
const array = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error('Invalid Codex list');
  return value;
};
const cursor = (value: unknown): string | null => (value == null ? null : string(value));
const directoryKey = (path: string): string => {
  const key = normalize(path).replace(process.platform === 'win32' ? /[\\/]+$/ : /\/+$/, '') || sep;
  return process.platform === 'win32' ? key.toLowerCase() : key;
};

export interface ReadProject {
  id: string;
  hostId: string;
  name: string;
  roots: string[];
  desktopVisibility?: 'pending' | 'unknown';
}
export interface ReadThread {
  id: string;
  hostId: string;
  projectId: string | null;
  projectIds?: string[];
  title: string;
  state: 'unknown';
  archived?: boolean;
  updatedAt?: string;
  createdAt?: string;
}
export type ReadMessage = Omit<RenderItem, 'paths'>;
type LatestTurn = { id: string; status: string; completedAt?: string };

function latestTurnEvidence(raw: unknown): LatestTurn | undefined {
  if (raw == null) return;
  const turn = object(raw);
  if (typeof turn.id !== 'string' || typeof turn.status !== 'string') return;
  const completedAt = turnCompletedAt(turn);
  return { id: turn.id, status: turn.status, ...(completedAt ? { completedAt } : {}) };
}

export interface ReadTurnEvidence {
  id: string;
  status: string;
  acceptedMessageIds: string[];
  acceptedMessageHashes: Record<string, string>;
}
export interface ReadWorkspace {
  hostId: string;
  name: string;
  connectionMode: 'history-only';
  clientType: ClientType;
  projects: ReadProject[];
  threads: ReadThread[];
  pinnedThreadIds?: string[];
  sidebar?: WorkspaceSidebar;
  nextProjectCursor: string | null;
  nextThreadCursor: string | null;
  /** Internal adapter evidence; DesktopWorkspaceView never spreads this into HTTP. */
  desktopCatalog?: {
    profile: string;
    fingerprint: string;
    nativeProjects: ReadProject[];
    pendingDeletionIds: ReadonlySet<string>;
  };
}

/** Dedicated metadata reader. Never loads, resumes, starts or submits a turn. */
export class CodexHistoryReader {
  private process: ChildProcessWithoutNullStreams | undefined;
  private processClosed: Promise<void> = Promise.resolve();
  private retiring: Promise<void> | undefined;
  private nextId = 0;
  private initialized = false;
  private startupTimeout = 15000;
  private connecting: Promise<void> | undefined;
  private lifecycle: Promise<void> = Promise.resolve();
  private closeGeneration = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
      method: string;
    }
  >();
  private knownThreads = new Set<string>();
  private knownProjects = new Map<string, ReadProject>();
  private canonicalProjectThreads = new Set<string>();
  private sidebar: DesktopSidebar | undefined;
  private sidebarRecency: RecordValue[] = [];
  private executableGeneration: string | undefined;
  onDisconnect: () => void = () => {};

  constructor(
    private readonly hostId: string,
    private readonly name: string,
    private executable = 'codex',
    private readonly desktopStatePath?: string,
    private readonly executableResolver?: HistoryExecutableResolver,
  ) {}
  get ready(): boolean {
    return this.initialized && this.process?.exitCode === null && !this.process.killed;
  }

  /** Never replace a metadata subprocess until its exit and stdio close are confirmed. */
  configureExecutable(executable: string, generation?: string): Promise<void> {
    // Serialize explicit configuration with in-flight resolution and startup too.
    this.connecting = undefined;
    const work = this.lifecycle.then(async () => {
      if (executable === this.executable && generation === this.executableGeneration) return;
      await this.closeAndWait();
      this.executable = executable;
      this.executableGeneration = generation;
    });
    this.lifecycle = work.catch(() => {});
    return work;
  }

  private async closeAndWait(): Promise<void> {
    const child = this.process;
    if (!child) return;
    this.stop();
    try {
      // A deadline failure blocks replacement until the original stdio close;
      // a later confirmed close must still allow an explicit recovery.
      await Promise.race([this.processClosed, this.retiring]);
    } catch {
      throw readerFailure('shutdown');
    }
    if (this.process === child) this.process = undefined;
  }

  connect(): Promise<void> {
    if (this.connecting) return this.connecting;
    const generation = this.closeGeneration;
    const work = this.lifecycle
      .then(() => this.start(generation))
      .finally(() => {
        if (this.connecting === work) this.connecting = undefined;
      });
    this.connecting = work;
    this.lifecycle = work.catch(() => {});
    return work;
  }

  private async start(generation: number): Promise<void> {
    const assertOpen = () => {
      if (generation !== this.closeGeneration) throw readerFailure('closed');
    };
    assertOpen();
    if (this.ready) return;
    await this.closeAndWait();
    assertOpen();
    let executable = this.executable;
    if (this.executableResolver) {
      try {
        executable = await this.executableResolver(executable);
        if (typeof executable !== 'string' || !executable) throw readerFailure('resolve');
      } catch (error) {
        throw readerFailure('resolve', error);
      }
    }
    assertOpen();
    const creation: { child?: ChildProcessWithoutNullStreams } = {};
    let spawnFailure: Error | undefined;
    try {
      await withWindowsProcessCreationAsync(15000, (remaining) => {
        assertOpen();
        this.startupTimeout = remaining;
        creation.child = spawn(executable, ['app-server', '--stdio'], {
          windowsHide: true,
          stdio: 'pipe',
          env: {
            ...process.env,
            ...(this.desktopStatePath ? { CODEX_HOME: dirname(this.desktopStatePath) } : {}),
          },
        });
      });
    } catch (error) {
      spawnFailure = readerFailure('spawn', error);
    }
    const child = creation.child;
    if (!child) throw spawnFailure ?? readerFailure('spawn');
    // No await between publishing the selected executable and its child/exit barrier.
    this.executable = executable;
    this.process = child;
    diagnosticEvent({ scope: 'history-reader', stage: 'spawned', pid: child.pid });
    this.retiring = undefined;
    this.processClosed = new Promise((resolve) => child.once('close', resolve));
    // Stderr may contain machine-specific data; consume it without publishing it.
    child.stderr.resume();
    const transportClosed = () => {
      if (this.process !== child) return;
      diagnosticEvent({ scope: 'history-reader', stage: 'transport-closed', pid: child.pid });
      this.fail(new Error('Reader transport closed'));
      this.stop();
    };
    // A live metadata process can close only its input. A write callback alone
    // does not consume the stream's subsequent error event (for example EPIPE).
    child.stdin.on('error', transportClosed);
    child.stdout.on('error', transportClosed);
    child.stdout.once('end', transportClosed);
    child.stderr.on('error', transportClosed);
    const lines = createJsonLineReader({ input: child.stdout });
    lines.on('error', transportClosed);
    lines.on('line', (line) => {
      try {
        const message = object(JSON.parse(line));
        if (typeof message.id !== 'number') return;
        const request = this.pending.get(message.id);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(message.id);
        if (message.error) {
          const code =
            typeof message.error === 'object' && !Array.isArray(message.error)
              ? (message.error as RecordValue).code
              : undefined;
          // Keep the numeric wire reason for narrow feature compatibility, never the raw payload.
          request.reject(
            Object.assign(new Error('Codex rejected the read request'), {
              ...(typeof code === 'number' && Number.isSafeInteger(code) ? { code } : {}),
              rpcMethod: request.method,
              rpcClassification: 'metadata-read-rejected',
            }),
          );
        } else request.resolve(message.result);
      } catch {
        this.fail(
          Object.assign(new Error('Invalid Codex transport'), { code: 'CODEX_READER_PROTOCOL' }),
        );
      }
    });
    child.once('error', (error) => {
      if (this.process === child) this.fail(readerFailure('spawn', error));
    });
    child.once('exit', (exitCode) => {
      diagnosticEvent({ scope: 'history-reader', stage: 'exit', pid: child.pid, exitCode });
      if (this.process === child) this.fail(new Error('Codex reader disconnected'));
    });
    try {
      // Even a gate failure after spawn must retain and retire its actual child.
      if (spawnFailure) throw spawnFailure;
      assertOpen();
      await this.rpc('initialize', {
        clientInfo: {
          name: 'codex_manage_history',
          title: 'Codex Manage History',
          version: '0.1.0',
        },
        capabilities: { experimentalApi: true },
      });
      assertOpen();
      if (this.process !== child || child.killed || child.exitCode !== null)
        throw readerFailure('closed');
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
      this.initialized = true;
    } catch (error) {
      // A rejected initialize can leave a live child behind. Retry only after close.
      await this.closeAndWait();
      throw error;
    }
  }

  private fail(error: Error): void {
    const wasReady = this.initialized;
    this.initialized = false;
    if (!('code' in error)) Object.assign(error, { code: 'CODEX_READER_DISCONNECTED' });
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    this.pending.clear();
    if (wasReady) this.onDisconnect();
  }

  private rpc(method: string, params: RecordValue): Promise<unknown> {
    if (isDesktopHistoryCursor(params.cursor))
      return Promise.reject(
        Object.assign(new Error('Host history cursor cannot enter Codex RPC'), {
          code: 'CODEX_READER_HOST_CURSOR',
          status: 400,
        }),
      );
    if (
      ![
        'initialize',
        'project/list',
        'thread/list',
        'thread/read',
        'thread/items/list',
        'thread/turns/list',
        'model/list',
        'config/read',
        'account/read',
        'account/rateLimits/read',
      ].includes(method)
    )
      throw new Error('Read-only method required');
    const child = this.process;
    if (!child || child.killed || child.exitCode !== null)
      return Promise.reject(new Error('Reader unavailable'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          const error = Object.assign(new Error('Codex read timed out'), {
            code: 'CODEX_READER_TIMEOUT',
            rpcMethod: method,
            rpcClassification: 'metadata-read-timeout',
          });
          this.pending.delete(id);
          reject(error);
          // A live but unresponsive metadata process must not keep desktop
          // readiness true forever. Only read requests exist on this channel.
          if (this.process === child) {
            this.fail(error);
            this.stop();
          }
        },
        method === 'initialize' ? this.startupTimeout : 15000,
      );
      this.pending.set(id, { resolve, reject, timer, method });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n', (error) => {
        if (error) {
          clearTimeout(timer);
          const failure = Object.assign(new Error('Reader write failed'), {
            code: 'CODEX_READER_WRITE_FAILED',
          });
          this.pending.delete(id);
          reject(failure);
          if (this.process === child) {
            this.fail(failure);
            this.stop();
          }
        }
      });
    });
  }

  /** Metadata only; callers cannot use this reader to execute or resume a task. */
  async read(method: string, params: RecordValue): Promise<RecordValue> {
    if (!this.ready || method === 'initialize')
      throw Object.assign(new Error('Reader unavailable'), { code: 'CODEX_READER_DISCONNECTED' });
    return object(await this.rpc(method, params));
  }
  /** Real subprocess/lifecycle fence. Catalog refreshes and clocks do not retire a read. */
  captureReadContext(): () => void {
    const process = this.process,
      generation = this.closeGeneration;
    const assertCurrent = () => {
      if (!this.ready || this.process !== process || this.closeGeneration !== generation)
        throw new Error('Official history reader context changed');
    };
    assertCurrent();
    return assertCurrent;
  }
  async parentLineageChildren(parent: string): Promise<string[]> {
    const current = this.captureReadContext();
    const page = await this.read('thread/list', {
      limit: 100,
      parentThreadId: parent,
      sourceKinds: ['subAgentThreadSpawn'],
      modelProviders: [],
      useStateDbOnly: true,
    });
    current();
    return directParentCatalog(page, parent);
  }

  /** Called only after the desktop IPC validates an exact live owner snapshot. */
  registerOwnerThread(threadId: string): void {
    this.knownThreads.add(threadId);
  }

  /** Only for IDs returned by the official desktop catalog, including archived history. */
  registerCatalogThread(threadId: string): void {
    this.knownThreads.add(threadId);
  }

  hasDesktopAssignment(threadId: string): boolean {
    return (
      this.canonicalProjectThreads.has(threadId) || this.sidebar?.assignment(threadId) !== undefined
    );
  }

  /** Complete metadata snapshot so sparse projects and removed chats stay accurate. */
  async desktopWorkspace(
    confirmedCreatedIds: ReadonlySet<string> = new Set(),
    resolveProjects?: (catalog: ReadWorkspace) => ReadProject[],
  ): Promise<ReadWorkspace> {
    return this.readDesktopWorkspace(confirmedCreatedIds, true, resolveProjects);
  }

  private async readDesktopWorkspace(
    confirmedCreatedIds: ReadonlySet<string>,
    retryChangedDisplay: boolean,
    resolveProjects?: (catalog: ReadWorkspace) => ReadProject[],
  ): Promise<ReadWorkspace> {
    const sidebar = this.desktopStatePath ? new DesktopSidebar(this.desktopStatePath) : undefined;
    const pages = async (method: string, params: RecordValue): Promise<unknown[]> => {
      const rows: unknown[] = [];
      const seen = new Set<string>();
      let next: string | null = null;
      do {
        const page = object(
          await this.rpc(method, { ...params, ...(next ? { cursor: next } : {}) }),
        );
        rows.push(...array(page.data));
        next = cursor(page.nextCursor);
        if (next && seen.has(next)) throw new Error('Repeated Codex metadata cursor');
        if (next) seen.add(next);
      } while (next);
      return rows;
    };
    const [projects, threads, archived, pinned] = await Promise.all([
      pages('project/list', { limit: 100 }),
      pages('thread/list', {
        limit: 100,
        sortKey: 'recency_at',
        modelProviders: [],
        useStateDbOnly: true,
      }).catch((error: unknown) => {
        // Older official servers sort by updated_at when recency is unsupported.
        // A rejected read is safe to query again; transport failures still fail.
        if (!(error instanceof Error) || error.message !== 'Codex rejected the read request')
          throw error;
        return pages('thread/list', {
          limit: 100,
          sortKey: 'updated_at',
          modelProviders: [],
          useStateDbOnly: true,
        });
      }),
      pages('thread/list', {
        limit: 100,
        modelProviders: [],
        useStateDbOnly: true,
        archived: true,
      }),
      pages('thread/list', {
        limit: 100,
        modelProviders: [],
        useStateDbOnly: true,
        sectionId: desktopPinnedSection,
        sortKey: 'section_position',
        sortDirection: 'asc',
      }),
    ]);
    const latestSidebar = this.desktopStatePath
      ? new DesktopSidebar(this.desktopStatePath)
      : undefined;
    if (sidebar?.fingerprint !== latestSidebar?.fingerprint) {
      if (retryChangedDisplay)
        return this.readDesktopWorkspace(confirmedCreatedIds, false, resolveProjects);
      throw Object.assign(new Error('Desktop display catalog changed during collection'), {
        code: 'DESKTOP_CATALOG_CHANGED',
      });
    }
    this.sidebar = latestSidebar;
    this.knownProjects.clear();
    this.canonicalProjectThreads.clear();
    let evidence: ReadWorkspace['desktopCatalog'];
    let resolvedProjects: ReadProject[] | undefined;
    let result: ReadWorkspace;
    try {
      if (latestSidebar?.hasProjectCatalog) {
        const nativeProjects = this.mapProjects({ data: projects });
        evidence = {
          profile: dirname(this.desktopStatePath!),
          fingerprint: latestSidebar.fingerprint,
          nativeProjects,
          pendingDeletionIds: latestSidebar.pendingProjectDeletionIds(),
        };
        const current = latestSidebar.projects(nativeProjects, confirmedCreatedIds);
        if (resolveProjects)
          resolvedProjects = resolveProjects({
            hostId: this.hostId,
            name: this.name,
            connectionMode: 'history-only',
            clientType: codexClientType,
            projects: current,
            threads: [],
            nextProjectCursor: null,
            nextThreadCursor: null,
            desktopCatalog: evidence,
          });
      }
      result = this.mapWorkspace(
        { data: projects },
        { data: [...threads, ...archived] },
        confirmedCreatedIds,
        resolvedProjects,
      );
    } catch (error) {
      if (
        retryChangedDisplay &&
        (error as { code?: string }).code === 'DESKTOP_PROJECT_METADATA_INCOMPLETE'
      )
        return this.readDesktopWorkspace(confirmedCreatedIds, false, resolveProjects);
      throw error;
    }
    const archivedIds = new Set(archived.map((v) => string(object(v).id)));
    result.threads = result.threads.map((v) => ({ ...v, archived: archivedIds.has(v.id) }));
    result.pinnedThreadIds = pinned.map((v) => string(object(v).id));
    if (latestSidebar) {
      this.sidebarRecency = threads.map((value) => {
        const row = object(value);
        return {
          id: row.id,
          recencyAt: row.recencyAt,
          updatedAt: row.updatedAt,
          createdAt: row.createdAt,
        };
      });
      result.sidebar = latestSidebar.presentation(
        result.projects,
        result.threads,
        result.pinnedThreadIds,
        this.sidebarRecency,
      );
      if (evidence) result.desktopCatalog = evidence;
    }
    return result;
  }

  desktopSidebar(
    projects: ReadProject[],
    catalog: Pick<ReadWorkspace, 'pinnedThreadIds'> & {
      threads: Parameters<DesktopSidebar['presentation']>[1];
    },
  ): WorkspaceSidebar | undefined {
    return this.sidebar?.presentation(
      projects,
      catalog.threads,
      catalog.pinnedThreadIds ?? [],
      this.sidebarRecency,
    );
  }

  async workspace(projectCursor?: string, threadCursor?: string): Promise<ReadWorkspace> {
    if (!projectCursor && !threadCursor) this.knownProjects.clear();
    const [projectResult, threadResult] = await Promise.all([
      this.rpc('project/list', { limit: 100, ...(projectCursor ? { cursor: projectCursor } : {}) }),
      this.rpc('thread/list', {
        limit: 100,
        sortKey: 'updated_at',
        modelProviders: [],
        useStateDbOnly: true,
        ...(threadCursor ? { cursor: threadCursor } : {}),
      }),
    ]);
    return this.mapWorkspace(object(projectResult), object(threadResult));
  }

  private mapWorkspace(
    p: RecordValue,
    t: RecordValue,
    confirmedCreatedIds: ReadonlySet<string> = new Set(),
    resolvedProjects?: ReadProject[],
  ): ReadWorkspace {
    const sourceProjects = this.mapProjects(p);
    const projects =
      resolvedProjects ??
      this.sidebar?.projects(sourceProjects, confirmedCreatedIds) ??
      sourceProjects;
    for (const project of projects) this.knownProjects.set(project.id, project);
    const threads: ReadThread[] = array(t.data).map((value) => {
      const row = object(value);
      const id = string(row.id);
      this.knownThreads.add(id);
      const updatedAt = isoTimestamp(row.recencyAt) ?? isoTimestamp(row.updatedAt);
      const createdAt = isoTimestamp(row.createdAt);
      return {
        id,
        hostId: this.hostId,
        ...this.projectsForThread(row),
        title:
          desktopTitle(
            typeof row.name === 'string' && row.name ? row.name : string(row.preview).slice(0, 120),
          ) || '未命名对话',
        state: 'unknown',
        ...(updatedAt ? { updatedAt } : {}),
        ...(createdAt ? { createdAt } : {}),
      };
    });
    return {
      hostId: this.hostId,
      name: this.name,
      connectionMode: 'history-only',
      clientType: codexClientType,
      projects,
      threads,
      ...(this.sidebar ? { pinnedThreadIds: this.sidebar.pinnedThreadIds() } : {}),
      nextProjectCursor: cursor(p.nextCursor),
      nextThreadCursor: cursor(t.nextCursor),
    };
  }

  private mapProjects(p: RecordValue): ReadProject[] {
    return array(p.data).map((value) => {
      const row = object(value);
      return {
        id: string(row.id),
        hostId: this.hostId,
        name: string(row.name),
        roots: array(row.roots).map((root) => string(object(root).path)),
      };
    });
  }

  private projectsForThread(row: RecordValue): { projectId: string | null; projectIds: string[] } {
    const desktopAssignment = this.sidebar?.assignment(string(row.id));
    if (desktopAssignment !== undefined) {
      const projectId =
        desktopAssignment && this.knownProjects.has(desktopAssignment) ? desktopAssignment : null;
      return { projectId, projectIds: projectId ? [projectId] : [] };
    }
    const assignment = cursor(row.projectId);
    if (assignment) {
      this.canonicalProjectThreads.add(string(row.id));
      return { projectId: assignment, projectIds: [assignment] };
    }
    if (this.sidebar?.hasProjectCatalog) {
      const projectId = this.sidebar.projectForDirectory(string(row.id), row.cwd, [
        ...this.knownProjects.values(),
      ]);
      return { projectId, projectIds: projectId ? [projectId] : [] };
    }
    // Legacy desktop threads may only have cwd. Infer display grouping without
    // writing a canonical assignment or treating descendants as the same project.
    if (typeof row.cwd !== 'string' || !isAbsolute(row.cwd))
      return { projectId: null, projectIds: [] };
    const directory = directoryKey(row.cwd);
    const matches = [...this.knownProjects.values()].filter((project) =>
      project.roots.some((root) => isAbsolute(root) && directoryKey(root) === directory),
    );
    return {
      projectId: matches.length === 1 ? matches[0]!.id : null,
      projectIds: matches.map((project) => project.id),
    };
  }

  private turnEvidence(rawTurns: unknown[]): ReadTurnEvidence[] {
    return rawTurns.flatMap((value) => {
      const turn = object(value);
      if (typeof turn.id !== 'string' || typeof turn.status !== 'string') return [];
      return [
        {
          id: string(turn.id),
          status: string(turn.status),
          acceptedMessageIds: array(turn.items).flatMap((value) => {
            const item = object(value);
            const id =
              item.type === 'userMessage'
                ? item.clientId
                : item.type === 'steeringUserMessage' && item.status === 'accepted'
                  ? item.clientUserMessageId
                  : null;
            return typeof id === 'string' && id ? [id] : [];
          }),
          acceptedMessageHashes: Object.fromEntries(
            array(turn.items).flatMap((value) => {
              const item = object(value);
              const id =
                item.type === 'userMessage'
                  ? item.clientId
                  : item.type === 'steeringUserMessage' && item.status === 'accepted'
                    ? item.clientUserMessageId
                    : null;
              const input = item.type === 'userMessage' ? item.content : item.input;
              if (typeof id !== 'string' || !id || !Array.isArray(input)) return [];
              const content = input.map(object);
              if (content.some((v) => v.type !== 'text' || typeof v.text !== 'string')) return [];
              return [
                [
                  id,
                  createHash('sha256')
                    .update(content.map((v) => v.text).join('\n\n'))
                    .digest('hex'),
                ],
              ];
            }),
          ),
        },
      ];
    });
  }
  /** Persisted positive input evidence only; never resumes the original owner. */
  async receiptEvidence(threadId: string): Promise<ReadTurnEvidence[]> {
    if (!this.knownThreads.has(threadId)) throw new Error('Thread not in this host workspace');
    const response = object(await this.rpc('thread/read', { threadId, includeTurns: true }));
    const thread = object(response.thread);
    if (thread.id !== threadId) throw new Error('Receipt evidence target mismatch');
    return this.turnEvidence(array(thread.turns));
  }

  /** Bounded status-only reconciliation for receipts whose acceptance is already durable. */
  async receiptTurnEvidence(threadId: string, turnIds: string[]): Promise<ReadTurnEvidence[]> {
    if (!this.knownThreads.has(threadId)) throw new Error('Thread not in this host workspace');
    const wanted = new Set(turnIds.slice(0, 100));
    if (!wanted.size) return [];
    const metadata = object(await this.rpc('thread/read', { threadId, includeTurns: false }));
    const thread = object(metadata.thread);
    if (thread.id !== threadId) throw new Error('Receipt evidence target mismatch');
    // Storage layout is not an API capability. The same status-only method can
    // serve legacy threads; only an explicit unsupported method ends this read.
    const turns: ReadTurnEvidence[] = [];
    const seen = new Set<string>();
    let next: string | null = null;
    for (let page = 0; page < 4; page++) {
      let result: RecordValue;
      try {
        result = object(
          await this.rpc('thread/turns/list', {
            threadId,
            limit: 100,
            sortDirection: 'desc',
            itemsView: 'notLoaded',
            ...(next ? { cursor: next } : {}),
          }),
        );
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === -32601) return [];
        throw error;
      }
      for (const value of array(result.data)) {
        const turn = object(value);
        if (
          typeof turn.id === 'string' &&
          typeof turn.status === 'string' &&
          wanted.delete(turn.id)
        )
          turns.push({
            id: turn.id,
            status: turn.status,
            acceptedMessageIds: [],
            acceptedMessageHashes: {},
          });
      }
      if (!wanted.size) break;
      next = cursor(result.nextCursor);
      if (!next) break;
      if (seen.has(next)) throw new Error('Repeated Codex receipt evidence cursor');
      seen.add(next);
    }
    // notLoaded summaries intentionally omit items (or carry null). They can
    // settle an already accepted turn, never infer acceptance of an unknown input.
    return turns.reverse();
  }

  async history(
    threadId: string,
    pageCursor?: string,
    fullDetails = false,
    // Private adapter side channel. Source paths never enter a history response.
    localImages?: (messageId: string, paths: readonly string[]) => void,
    // Internal opt-in only; selected-child metadata is checked before any body RPC.
    lineage?: { expectedParentId: string; historyMode?: string; assertCurrent?: () => void },
  ): Promise<{
    hostId: string;
    threadId: string;
    messages: ReadMessage[];
    nextCursor: string | null;
    turns: ReadTurnEvidence[];
    latestTurn?: LatestTurn;
    directory?: string;
    historyMode?: string;
  }> {
    if (isDesktopHistoryCursor(pageCursor))
      throw Object.assign(new Error('Host history cursor cannot enter Codex RPC'), {
        code: 'CODEX_READER_HOST_CURSOR',
        status: 400,
      });
    if (!lineage && !this.knownThreads.has(threadId))
      throw new Error('Thread not in this host workspace');
    const readerCurrent = lineage ? this.captureReadContext() : () => {};
    const current = () => {
      readerCurrent();
      lineage?.assertCurrent?.();
    };
    current();
    const metadata = object(await this.rpc('thread/read', { threadId, includeTurns: false }));
    const thread = object(metadata.thread);
    if (thread.id !== threadId) throw new Error('History target mismatch');
    current();
    if (lineage) {
      verifyOfficialChild(thread, threadId, lineage.expectedParentId);
      if (
        lineage.historyMode &&
        lineage.historyMode !== (thread.historyMode === 'paginated' ? 'paginated' : 'snapshot')
      )
        throw new Error('Official history source changed');
    }
    let latestTurn: LatestTurn | undefined;
    let items: unknown[],
      turns: ReadTurnEvidence[] = [],
      nextCursor: string | null = null;
    if (thread.historyMode === 'paginated') {
      const result = object(
        await this.rpc('thread/items/list', {
          threadId,
          sortDirection: 'desc',
          limit: lineage ? 1 : 100,
          ...(pageCursor ? { cursor: pageCursor } : {}),
        }),
      );
      current();
      if (lineage && array(result.data).length > 1)
        throw new Error('Official page exceeded requested limit');
      if (
        lineage &&
        array(result.data).some((entry) => {
          const row = object(entry),
            item = object(row.item);
          return (
            typeof row.turnId !== 'string' ||
            !row.turnId ||
            row.turnId.length > 512 ||
            typeof item.id !== 'string' ||
            !item.id ||
            item.id.length > 512
          );
        })
      )
        throw new Error('Official item identity unavailable');
      items = array(result.data)
        .reverse()
        .map((entry) => {
          const row = object(entry);
          const item = object(row.item);
          return {
            ...(row.startedAtMs !== undefined ? { startedAtMs: row.startedAtMs } : {}),
            ...(row.completedAtMs !== undefined ? { completedAtMs: row.completedAtMs } : {}),
            ...item,
            runId: row.turnId,
          };
        });
      nextCursor = cursor(result.nextCursor);
      if (lineage && nextCursor !== null && (!nextCursor || nextCursor === pageCursor))
        throw new Error('Official history cursor did not advance');
      if (!pageCursor && !lineage) {
        try {
          // Summary excludes tool bodies. A persisted terminal turn is useful
          // read evidence even when this chat has no complete desktop stream.
          const page = object(
            await this.rpc('thread/turns/list', {
              threadId,
              limit: 1,
              sortDirection: 'desc',
              itemsView: 'notLoaded',
            }),
          );
          latestTurn = latestTurnEvidence(array(page.data)[0]);
        } catch {
          // Older readers may lack turn summaries. History remains readable;
          // without positive evidence its runtime status remains unknown.
        }
      }
    } else {
      const result = object(await this.rpc('thread/read', { threadId, includeTurns: true }));
      current();
      if (lineage) {
        const bodyThread = object(result.thread);
        verifyOfficialChild(bodyThread, threadId, lineage.expectedParentId);
        if (
          (bodyThread.historyMode === 'paginated' ? 'paginated' : 'snapshot') !==
          (thread.historyMode === 'paginated' ? 'paginated' : 'snapshot')
        )
          throw new Error('Official history source changed');
      }
      const rawTurns = array(object(result.thread).turns);
      turns = this.turnEvidence(rawTurns);
      if (!pageCursor) latestTurn = latestTurnEvidence(rawTurns.at(-1));
      items = rawTurns.flatMap((rawTurn) => {
        const turn = object(rawTurn);
        return array(turn.items).map((item) => ({
          ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
          ...(turn.completedAt !== undefined ? { completedAt: turn.completedAt } : {}),
          ...object(item),
          runId: turn.id,
        }));
      });
    }
    const messages: ReadMessage[] = [];
    for (const value of items) {
      const item = object(value);
      if (
        lineage &&
        (typeof item.id !== 'string' ||
          !item.id ||
          item.id.length > 512 ||
          typeof item.runId !== 'string' ||
          !item.runId ||
          item.runId.length > 512)
      )
        throw new Error('Official item or Turn identity unavailable');
      if (['todo-list', 'planImplementation'].includes(string(item.type))) continue;
      const { paths, ...message } = renderItem(item, fullDetails ? Infinity : 200_000);
      message.files = paths
        .map((path) => path.replace(/\\/g, '/').split('/').at(-1)!)
        .filter(Boolean);
      const sourceId = message.id;
      message.id = historyIdentity(sourceId, message.runId);
      if (message.kind === 'reasoning' && !message.text) continue;
      if (item.type === 'userMessage') {
        const content = array(item.content).map(object);
        const imagePaths = content.flatMap((input) =>
          input.type === 'localImage' &&
          typeof input.path === 'string' &&
          input.path.length <= 8192 &&
          isAbsolute(input.path)
            ? [input.path]
            : [],
        );
        if (imagePaths.length) localImages?.(message.id, imagePaths);
        message.files = [
          ...new Set([
            ...message.files,
            ...content
              .filter((input) => input.type !== 'text')
              .map((input) =>
                typeof input.name === 'string'
                  ? input.name
                  : input.type === 'localImage' && typeof input.path === 'string'
                    ? input.path.replace(/\\/g, '/').split('/').at(-1) || '历史附件'
                    : typeof input.url === 'string' && !input.url.startsWith('data:')
                      ? input.url.split('/').at(-1)!
                      : '历史附件',
              ),
          ]),
        ];
      }
      messages.push(message);
    }
    current();
    const bounded =
      lineage && thread.historyMode !== 'paginated'
        ? snapshotLineagePage(messages, pageCursor)
        : { messages, nextCursor };
    if (lineage && Buffer.byteLength(JSON.stringify(bounded.messages)) > 1024 * 1024)
      throw new Error('Official history page exceeds the bounded window');
    return {
      hostId: this.hostId,
      threadId,
      messages: bounded.messages,
      nextCursor: bounded.nextCursor,
      turns,
      ...(latestTurn ? { latestTurn } : {}),
      ...(typeof thread.cwd === 'string' && isAbsolute(thread.cwd)
        ? { directory: thread.cwd }
        : {}),
      ...(typeof thread.historyMode === 'string' ? { historyMode: thread.historyMode } : {}),
    };
  }

  close(): void {
    this.closeGeneration++;
    this.stop();
  }

  private stop(): void {
    this.fail(readerFailure('closed'));
    if (this.process) {
      this.retiring ??= retireMetadataProcess(this.process, this.processClosed);
      void this.retiring.catch(() => {});
    }
  }
}
