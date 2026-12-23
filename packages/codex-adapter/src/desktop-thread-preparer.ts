import { retireMetadataProcess } from './metadata-process.js';
import { withWindowsProcessCreation } from './windows-process.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createJsonLineReader } from './json-lines.js';
import { isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';
import { BeforeDesktopSubmit } from './desktop-creation.js';
import { object, list, string, type WireObject } from './runtime.js';

// This transport deliberately has no generic public RPC or execution methods.
const systemEnvironment = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'ComSpec',
  'COMSPEC',
  'SystemDrive',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
];
const allowed = new Set(['initialize', 'thread/start', 'thread/name/set', 'thread/read']);
const managementAllowed = new Set([
  'initialize',
  'project/list',
  'project/create',
  'thread/list',
  'project/delete',
  'thread/archive',
]);
const forkAllowed = new Set(['initialize', 'thread/fork', 'thread/name/set', 'thread/read']);
const queueAllowed = new Set([
  'initialize',
  'thread/queue/add',
  'thread/queue/list',
  'thread/queue/delete',
]);
const validThreadId = (id: string) => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
export interface EmptyThreadTarget {
  cwd: string;
  projectId: string | null;
  title: string;
}
export interface PreparationObserver {
  starting(pid: number): void;
  identified(threadId: string): void;
  materialized(): void;
  exited(code: number | null): void;
}

/** Internal trusted CLI selection, re-evaluated for each new metadata process. */
export type MetadataExecutable = string | (() => string);
const metadataExecutablePath = (value: MetadataExecutable): string => {
  const path = typeof value === 'function' ? value() : value;
  if (typeof value === 'function' && !isAbsolute(path))
    throw new BeforeDesktopSubmit('元数据准备需要本机固定的官方 CLI');
  return path;
};

export const METADATA_RPC_TIMEOUT_MS = 20_000;
export const METADATA_PREPARE_RPC_TIMEOUT_MS = 45_000;
export const METADATA_PREPARE_CLOSE_TIMEOUT_MS = 45_000;
const METADATA_DEFAULT_CLOSE_TIMEOUT_MS = 12_000;

export class MetadataPreparationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

export class MetadataConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: WireObject) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private nextId = 0;
  private startupTimeout = 20_000;
  private readonly exited: Promise<number | null>;
  private stopping = false;
  private closed = false;
  private retiring: Promise<void> | undefined;
  private closing: Promise<number | null> | undefined;
  constructor(
    executable: MetadataExecutable,
    home: string,
    cwd: string,
    private readonly purpose: 'empty' | 'fork' | 'management' | 'queue' = 'empty',
  ) {
    const env = Object.fromEntries(
      systemEnvironment.flatMap((key) =>
        process.env[key] === undefined ? [] : [[key, process.env[key]!]],
      ),
    );
    env.CODEX_HOME = home;
    this.child = withWindowsProcessCreation(20000, (remaining) => {
      this.startupTimeout = remaining;
      return spawn(metadataExecutablePath(executable), ['app-server', '--stdio'], {
        windowsHide: true,
        cwd,
        env,
        stdio: 'pipe',
      });
    });
    this.child.stderr.resume();
    this.exited = new Promise((done) =>
      this.child.once('close', (code) => {
        this.closed = true;
        done(code);
      }),
    );
    this.child.once('error', () => this.fail(new Error('官方元数据准备进程未能启动')));
    this.child.once('exit', () => this.fail(new Error('官方元数据准备连接已退出')));
    const broken = () => {
      this.fail(new Error('官方元数据准备传输已关闭'));
      if (!this.stopping) this.abort();
    };
    this.child.stdin.on('error', broken);
    this.child.stdout.on('error', broken);
    this.child.stderr.on('error', broken);
    this.child.stdout.once('end', broken);
    createJsonLineReader({ input: this.child.stdout })
      .on('error', broken)
      .on('line', (line) => {
        try {
          const response = object(JSON.parse(line));
          const request = this.pending.get(Number(response.id));
          if (!request) return;
          clearTimeout(request.timer);
          this.pending.delete(Number(response.id));
          if (response.error)
            request.reject(
              new MetadataRejection(
                '官方 API 拒绝元数据准备请求',
                string(object(response.error).message).includes('already has an active writer')
                  ? 'active-writer'
                  : object(response.error).code === -32601
                    ? 'unsupported-method'
                    : undefined,
              ),
            );
          else request.resolve(object(response.result));
        } catch {
          broken();
        }
      });
  }
  get pid(): number | undefined {
    return this.child.pid;
  }
  private fail(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
  }
  async initialize(): Promise<void> {
    await this.rpc('initialize', {
      clientInfo: { name: 'codex_manage_empty_metadata', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    this.child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  }
  rpc(method: string, params: WireObject, beforeWrite?: () => void): Promise<WireObject> {
    if (
      !(
        this.purpose === 'queue'
          ? queueAllowed
          : this.purpose === 'management'
            ? managementAllowed
            : this.purpose === 'fork'
              ? forkAllowed
              : allowed
      ).has(method)
    )
      throw new Error('只允许对应的会话元数据操作');
    if (!this.ready) return Promise.reject(new Error('官方元数据连接已关闭'));
    const id = ++this.nextId;
    const rpcTimeout =
      method === 'initialize'
        ? this.startupTimeout
        : this.purpose === 'empty' || this.purpose === 'fork'
          ? METADATA_PREPARE_RPC_TIMEOUT_MS
          : METADATA_RPC_TIMEOUT_MS;
    const timeoutCode =
      method === 'initialize'
        ? 'metadata-init-timeout'
        : method === 'thread/start'
          ? 'metadata-start-timeout'
          : method === 'thread/fork'
            ? 'metadata-fork-timeout'
            : method === 'thread/name/set'
              ? 'metadata-name-timeout'
              : method === 'thread/read'
                ? 'metadata-read-timeout'
                : 'metadata-unconfirmed';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new MetadataPreparationError('空会话元数据准备结果待确认', timeoutCode));
        this.abort();
      }, rpcTimeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        beforeWrite?.();
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
        return;
      }
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', (error) => {
        if (error) {
          this.fail(new Error('空会话元数据准备写入失败'));
          this.abort();
        }
      });
    });
  }
  get ready(): boolean {
    return !this.stopping && this.child.exitCode === null && this.child.signalCode === null;
  }
  close(): Promise<number | null> {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.fail(new Error('官方元数据连接已关闭'));
    this.child.stdin.end();
    this.closing = this.finishClose();
    return this.closing;
  }
  private async finishClose(): Promise<number | null> {
    const closeTimeout =
      this.purpose === 'empty' || this.purpose === 'fork'
        ? METADATA_PREPARE_CLOSE_TIMEOUT_MS
        : METADATA_DEFAULT_CLOSE_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.abort();
            // Forced retirement must never authorize original-desktop takeover.
            reject(
              new MetadataPreparationError(
                '未能确认准备进程正常退出，禁止桌面接管',
                'metadata-exit-timeout',
              ),
            );
          }, closeTimeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  /** Failure retirement is shared with the queue replacement/exit barrier. */
  retire(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.abort();
    return this.retiring!;
  }
  abort(): void {
    this.stopping = true;
    this.fail(new Error('官方元数据连接已关闭'));
    this.retiring ??= retireMetadataProcess(this.child, this.exited);
    // Keep the rejecting barrier available to callers; a fire-and-forget close is safe too.
    void this.retiring.catch(() => {});
  }
}

export class MetadataRejection extends Error {
  constructor(
    message: string,
    readonly reason: 'active-writer' | 'unsupported-method' | undefined = undefined,
  ) {
    super(message);
  }
}
export interface ForkMetadataTarget {
  sourceThreadId: string;
  turnId: string;
  cwd: string;
  title: string;
  model?: string;
  effort?: string | null;
}

/** Official metadata preparation only. No turn, resume, tool or history-file write. */
export class DesktopThreadPreparer {
  private closed = false;
  private readonly connections = new Set<MetadataConnection>();
  constructor(
    private readonly executable: MetadataExecutable,
    private readonly home: string,
  ) {
    if (!isAbsolute(metadataExecutablePath(executable)) || !isAbsolute(home))
      throw new Error('空会话准备需要本机固定的官方 CLI 与 Codex 目录');
  }
  async prepare(target: EmptyThreadTarget, observer: PreparationObserver): Promise<string> {
    if (this.closed) throw new BeforeDesktopSubmit('空会话准备器已关闭');
    const cwd = realpathSync(target.cwd);
    const client = new MetadataConnection(this.executable, this.home, cwd);
    this.connections.add(client);
    let startWritten = false;
    let resultId: string | undefined;
    let failure: unknown;
    try {
      try {
        await client.initialize();
      } catch {
        throw new BeforeDesktopSubmit('官方空会话准备未开始');
      }
      if (!client.pid) throw new BeforeDesktopSubmit('官方空会话准备未开始');
      // Persist before the non-idempotent request can leave this process.
      observer.starting(client.pid);
      startWritten = true;
      const response = await client.rpc('thread/start', {
        cwd,
        ...(target.projectId ? { projectId: target.projectId } : {}),
        ephemeral: false,
        historyMode: 'legacy',
      });
      const thread = object(response.thread);
      resultId = string(thread.id);
      if (!validThreadId(resultId))
        throw new MetadataPreparationError('官方创建结果没有准确会话 ID', 'metadata-invalid-id');
      observer.identified(resultId);
      await client.rpc('thread/name/set', { threadId: resultId, name: target.title });
      const persisted = object(
        (
          await client.rpc('thread/read', {
            threadId: resultId,
            includeTurns: true,
          })
        ).thread,
      );
      if (
        persisted.id !== resultId ||
        (persisted.projectId ?? null) !== target.projectId ||
        typeof persisted.cwd !== 'string' ||
        realpathSync(persisted.cwd) !== cwd ||
        !Array.isArray(persisted.turns) ||
        list(persisted.turns).length !== 0
      )
        throw new MetadataPreparationError(
          '准备结果必须为空会话且与目标一致',
          'metadata-read-mismatch',
        );
      observer.materialized();
    } catch (error) {
      failure =
        !startWritten && !(error instanceof BeforeDesktopSubmit)
          ? new BeforeDesktopSubmit('官方空会话准备未开始')
          : error;
    }
    let code: number | null;
    try {
      code = await client.close();
    } finally {
      this.connections.delete(client);
    }
    observer.exited(code);
    if (!startWritten && failure instanceof BeforeDesktopSubmit) throw failure;
    if (failure instanceof MetadataPreparationError) throw failure;
    if (code !== 0)
      throw new MetadataPreparationError(
        '准备进程未正常退出，禁止桌面接管',
        'metadata-exit-nonzero',
      );
    if (failure) throw failure;
    return resultId!;
  }
  /** Copies an exact completed prefix through the official API, without a turn or resume. */
  async fork(target: ForkMetadataTarget, observer: PreparationObserver): Promise<string> {
    if (this.closed) throw new BeforeDesktopSubmit('会话准备器已关闭');
    if (!validThreadId(target.sourceThreadId) || !target.turnId.trim())
      throw new BeforeDesktopSubmit('分支源对话或任务轮次无效');
    const cwd = realpathSync(target.cwd);
    const client = new MetadataConnection(this.executable, this.home, cwd, 'fork');
    this.connections.add(client);
    let written = false;
    let resultId: string | undefined;
    let failure: unknown;
    try {
      await client.initialize();
      if (!client.pid) throw new BeforeDesktopSubmit('分支准备进程未开始');
      observer.starting(client.pid);
      written = true;
      const response = await client.rpc('thread/fork', {
        threadId: target.sourceThreadId,
        lastTurnId: target.turnId,
        cwd,
        ephemeral: false,
        excludeTurns: true,
        threadSource: 'user',
        ...(target.model ? { model: target.model } : {}),
        ...(target.effort ? { config: { model_reasoning_effort: target.effort } } : {}),
      });
      const thread = object(response.thread);
      resultId = string(thread.id);
      if (!validThreadId(resultId) || resultId === target.sourceThreadId)
        throw new MetadataPreparationError('分支结果没有准确的新对话 ID', 'metadata-invalid-id');
      observer.identified(resultId);
      await client.rpc('thread/name/set', { threadId: resultId, name: target.title });
      const persisted = object(
        (await client.rpc('thread/read', { threadId: resultId, includeTurns: false })).thread,
      );
      if (
        persisted.id !== resultId ||
        persisted.forkedFromId !== target.sourceThreadId ||
        typeof persisted.cwd !== 'string' ||
        realpathSync(persisted.cwd) !== cwd ||
        persisted.ephemeral === true
      )
        throw new MetadataPreparationError(
          '分支元数据与源对话或目录不一致',
          'metadata-read-mismatch',
        );
      observer.materialized();
    } catch (error) {
      failure =
        !written && !(error instanceof BeforeDesktopSubmit)
          ? new BeforeDesktopSubmit('分支尚未提交到官方 API')
          : error;
    }
    let code: number | null;
    try {
      code = await client.close();
    } finally {
      this.connections.delete(client);
    }
    observer.exited(code);
    if (failure instanceof MetadataPreparationError) throw failure;
    if (code !== 0)
      throw new MetadataPreparationError(
        '准备进程未正常退出，禁止桌面接管',
        'metadata-exit-nonzero',
      );
    if (failure) throw failure;
    return resultId!;
  }
  close(): void {
    this.closed = true;
    for (const client of this.connections) client.abort();
  }
}
