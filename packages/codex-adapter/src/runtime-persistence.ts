import { Worker } from 'node:worker_threads';
import { beginCpuStage } from './cpu-stages.js';
import { PersistenceSnapshots } from './persistence-snapshots.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
  lstatSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { unlink as unlinkFile } from 'node:fs/promises';
import {
  makePrivateDirectorySync,
  openPrivateFileSync,
  openPrivateFile,
  writePrivateFileSync,
  renamePrivateFileSync,
  assertPrivateFile,
  assertPrivateFileAsync,
  protectWindowsStateFile,
  protectWindowsStateFileAsync,
} from './desktop-platform.js';
import { runtimeFailure } from './runtime-diagnostics.js';
import { machineRuntimeTargetKey, parseNotificationTarget } from '@codex-manage/protocol';

interface CachedThread {
  id: string;
  messages: unknown[];
}
interface HistoryBody {
  current?: WeakRef<unknown[]>;
  dirty?: unknown[];
  fallback?: unknown[];
  restore?: (messages: unknown[]) => void;
  bytes: number;
}
const historyResidentBytes = 64 * 1024 * 1024;
const historyResidentThreads = 16;

interface RuntimeState {
  hostId: string;
  threads: CachedThread[];
}
export class RuntimePersistenceError extends Error {
  constructor(
    readonly stage: string,
    cause: unknown,
  ) {
    super('Runtime state could not be persisted', { cause });
  }
}
interface PersistenceOptions {
  protect?: typeof protectWindowsStateFile;
  protectAsync?: typeof protectWindowsStateFileAsync;
  rename?: typeof renameSync;
  retryDelays?: readonly number[];
  cooldownMs?: number;
  report?: typeof runtimeFailure;
  fsync?: typeof fsyncSync;
  platform?: NodeJS.Platform;
  lazyHistory?: boolean;
}

/** An operator-supplied, private handoff. It is never accepted through HTTP. */
export interface ReplyLedgerCheckpoint {
  version: 2;
  kind: 'reply-ledger-fenced-handoff-v2';
  target: unknown;
  oldPid: number;
  newPid: number;
  ledgerSha256: string;
  fenceFile: string;
  fenceSha256: string;
  operations: { threadId: string; clientMessageId: string; fingerprint: string }[];
}

const digest = (bytes: string | Buffer) => {
  const end = beginCpuStage('persistence.sha256');
  try {
    return createHash('sha256').update(bytes).digest('hex');
  } finally {
    end?.();
  }
};
function serialize(value: unknown): string {
  const end = beginCpuStage('persistence.serialize');
  try {
    return JSON.stringify(value);
  } finally {
    end?.();
  }
}
function targetKey(value: unknown): string {
  try {
    return machineRuntimeTargetKey(parseNotificationTarget(value));
  } catch {
    throw new Error('Invalid reply handoff target');
  }
}
const operationKey = (value: ReplyLedgerCheckpoint['operations'][number]) =>
  JSON.stringify([value.threadId, value.clientMessageId, value.fingerprint]);
const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

function privateBytes(file: string): Buffer {
  const info = lstatSync(file);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (process.platform !== 'win32' && ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()))
  )
    throw new Error('Reply handoff must be a private regular file owned by this user');
  // Windows checkpoints remain unavailable until a directory-flush proof is implemented.
  return readFileSync(file);
}

type EncodedState = { bytes: Uint8Array; hash: string };
class StateEncoder {
  private worker: Worker | undefined;
  private sequence = 0;
  private readonly pending = new Map<
    number,
    { resolve(value: EncodedState): void; reject(error: Error): void }
  >();

  encode(value: unknown): Promise<EncodedState> {
    if (!this.worker) {
      const worker = (this.worker = new Worker(
        new URL('./runtime-state-encoder.js', import.meta.url),
        { execArgv: [] },
      ));
      worker.on('message', (reply: EncodedState & { id: number }) => {
        if (worker !== this.worker) return;
        this.pending.get(reply.id)?.resolve(reply);
        this.pending.delete(reply.id);
        if (!this.pending.size) worker.unref();
      });
      const failed = () => {
        if (this.worker === worker) this.close();
      };
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.unref();
    }
    const id = ++this.sequence;
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      worker.postMessage({ id, value });
      this.pending.set(id, { resolve, reject });
      worker.ref();
    });
  }

  close() {
    const worker = this.worker;
    this.worker = undefined;
    if (worker) void worker.terminate();
    for (const work of this.pending.values()) work.reject(new Error('State encoder closed'));
    this.pending.clear();
  }
}

function fileStamp(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return (
    stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':')
  );
}

/** Command recovery is durable immediately; replaceable history never sits on its write path. */
export class RuntimePersistence<State extends RuntimeState> {
  private readonly encoder = new StateEncoder();
  private barriers = Promise.resolve();
  private pendingSave: { state: State; requestedAt: number; work: Promise<void> } | undefined;
  private lastBarrier: { state: State; version: number } | undefined;
  private readonly snapshots = new PersistenceSnapshots();
  private backgroundNoopSeen = false;
  private snapshotIneligibleHead: string | undefined;
  private readonly historyDirectory: string;
  private readonly pending = new Map<string, CachedThread>();
  private readonly references = new Map<string, unknown[]>();
  private readonly historyBodies = new WeakMap<CachedThread, HistoryBody>();
  private readonly residentHistory = new Map<HistoryBody, unknown[]>();
  private residentHistoryBytes = 0;
  private timer: NodeJS.Timeout | undefined;
  private historyDueAt = 0;
  private continuation: NodeJS.Immediate | undefined;
  private hostId = '';
  private closed = false;
  private backgroundTimer: NodeJS.Timeout | undefined;
  private backgroundDueAt = 0;
  private backgroundHolds = 0;
  private backgroundState: (() => State) | undefined;
  private backgroundVersion = 0;
  private writeVersion = 0;
  private backgroundTask: Promise<void> | undefined;
  private historyTask: Promise<void> | undefined;
  private readonly historyVersions = new Map<string, number>();
  private readonly publicationWaiters = new Set<() => void>();
  private backgroundAttempt = 0;
  private backgroundRetryAfter = 0;
  private readonly failures = new Map<string, { attempt: number; after: number }>();
  private readonly delays: readonly number[];
  private writer?: { pid: number; nonce: string; target: unknown; ledgerId: string };
  private ledgerHead: string | undefined;
  private loadedHead: string | undefined;
  private durableHead: string | undefined;
  private checkpoint: ReplyLedgerCheckpoint | undefined;
  private writerFile: string;

  constructor(
    private readonly file: string,
    directory: string,
    private readonly options: PersistenceOptions = {},
  ) {
    this.delays = options.retryDelays ?? [200, 500, 1500, 5000];
    if (!this.delays.length || this.delays.some((delay) => !Number.isFinite(delay) || delay < 0))
      throw new Error('Invalid persistence retry delays');
    if (
      options.cooldownMs !== undefined &&
      (!Number.isFinite(options.cooldownMs) || options.cooldownMs < 1)
    )
      throw new Error('Invalid persistence cooldown');
    // Windows v1 caches may have the token's Administrators default owner.
    // Keep their bytes/owner untouched; rebuild replaceable history only through
    // the ordinary read-only source into a new User-owned namespace. Command
    // receipts/writer leases remain at their original paths.
    this.historyDirectory = join(
      directory,
      process.platform === 'win32' ? 'runtime-history-v2' : 'runtime-history-v1',
    );
    this.writerFile = join(directory, 'reply-writer-v2.json');
    makePrivateDirectorySync(this.historyDirectory);
  }

  private historyFile(id: string): string {
    const digest = createHash('sha256')
      .update(this.hostId + '\0' + id)
      .digest('hex');
    return join(this.historyDirectory, digest + '.json');
  }

  private atomicWrite(
    file: string,
    value: unknown,
    durable = false,
    replaceable = false,
    snapshotKey?: string,
  ): void {
    const temporary = file + '.' + randomUUID() + '.tmp';
    let owned = false;
    let published = false;
    let stage = 'serialize';
    try {
      const prepareStateSnapshot =
        this.backgroundNoopSeen && this.snapshotIneligibleHead !== this.durableHead;
      const snapshot =
        snapshotKey && (snapshotKey !== 'state' || prepareStateSnapshot)
          ? this.snapshots.capture(value)
          : undefined;
      const json = serialize(value);
      // Keep one immutable encoding and digest for this candidate only. Actual
      // ledger reads and writer checks still happen independently on every save.
      // A one-shot history write already has Node's native string write path;
      // reserve a shared Buffer for candidates that also need a content digest.
      const bytes =
        (this.options.platform ?? process.platform) === 'darwin' &&
        (file === this.file || snapshot !== undefined)
          ? Buffer.from(json, 'utf8')
          : json;
      let candidateHash: string | undefined;
      const hashCandidate = () => (candidateHash ??= digest(bytes));
      if (
        replaceable &&
        durable &&
        file === this.file &&
        this.writer &&
        this.durableHead !== undefined &&
        this.ledgerHead === this.durableHead &&
        hashCandidate() === this.durableHead
      ) {
        // saveState already rechecked the real writer nonce and complete file
        // bytes. Also retain the current private-file boundary before a no-op.
        assertPrivateFile(file);
        if (snapshotKey === 'state') {
          this.backgroundNoopSeen = true;
          if (prepareStateSnapshot && !snapshot) this.snapshotIneligibleHead = this.durableHead;
          this.snapshots.remember(snapshotKey, file, snapshot, this.durableHead);
        }
        return;
      }
      // Capture before dependency callbacks can mutate the live input. Only
      // background history uses this; command/read/close barriers stay unchanged.
      const snapshotHash = snapshotKey !== 'state' && snapshot ? hashCandidate() : '';
      if (file === this.file) {
        this.backgroundNoopSeen = false;
        this.snapshotIneligibleHead = undefined;
      }
      // Any failed new write invalidates cached durability, even if its bytes
      // equal the last save (including a publish followed by fsync failure).
      if (file === this.file) this.durableHead = undefined;
      stage = 'write';
      // Exclusive creation prevents cleanup from ever unlinking somebody else's file.
      writePrivateFileSync(temporary, '', { mode: 0o600, flag: 'wx' });
      owned = true;
      writePrivateFileSync(temporary, bytes);
      stage = 'protect';
      (this.options.protect ?? protectWindowsStateFile)(temporary);
      if (durable) {
        stage = 'file-fsync';
        // Windows FlushFileBuffers requires a writable handle. Reopening the
        // owned temporary file read-only makes fsync fail with EPERM there.
        const fd = openSync(temporary, 'r+');
        try {
          (this.options.fsync ?? fsyncSync)(fd);
        } finally {
          closeSync(fd);
        }
      }
      stage = 'publish';
      (this.options.rename ?? renamePrivateFileSync)(temporary, file);
      published = true;
      if (file === this.file) this.ledgerHead = hashCandidate();
      if (durable && (this.options.platform ?? process.platform) !== 'win32') {
        stage = 'directory-fsync';
        const fd = openSync(dirname(file), 'r');
        try {
          (this.options.fsync ?? fsyncSync)(fd);
        } finally {
          closeSync(fd);
        }
      }
      if (file === this.file && durable) this.durableHead = hashCandidate();
      if (snapshotKey && snapshotKey !== 'state')
        this.snapshots.remember(snapshotKey, file, snapshot, snapshotHash);
    } catch (error) {
      throw new RuntimePersistenceError(stage, error);
    } finally {
      if (owned && !published) {
        try {
          unlinkSync(temporary);
        } catch (error) {
          this.report('temporary-cleanup', new RuntimePersistenceError('cleanup', error));
        }
      }
    }
  }

  /** Acquires one writer before any command save. A stale file never proves absence. */
  acquireReplyWriter(target: unknown, checkpointFile?: string): void {
    const raw = existsSync(this.file) ? readFileSync(this.file) : undefined;
    this.ledgerHead = raw ? digest(raw) : undefined;
    if (this.ledgerHead !== this.loadedHead)
      throw new Error('Reply ledger changed during restoration');
    const prior = raw ? JSON.parse(raw.toString('utf8')).replyLedger : undefined;
    let checkpoint: ReplyLedgerCheckpoint | undefined;
    if (checkpointFile) {
      checkpoint = JSON.parse(privateBytes(checkpointFile).toString('utf8'));
      if (
        !checkpoint ||
        checkpoint.version !== 2 ||
        checkpoint.kind !== 'reply-ledger-fenced-handoff-v2' ||
        checkpoint.newPid !== process.pid ||
        !Number.isSafeInteger(checkpoint.oldPid) ||
        checkpoint.oldPid <= 0 ||
        checkpoint.oldPid === process.pid ||
        !gone(checkpoint.oldPid) ||
        !raw ||
        checkpoint.ledgerSha256 !== this.ledgerHead ||
        targetKey(checkpoint.target) !== targetKey(target) ||
        !Array.isArray(checkpoint.operations) ||
        !checkpoint.operations.length ||
        checkpoint.operations.some(
          (v) =>
            !v ||
            typeof v.threadId !== 'string' ||
            !v.threadId ||
            typeof v.clientMessageId !== 'string' ||
            !v.clientMessageId ||
            v.clientMessageId.length > 128 ||
            !/^[a-f0-9]{64}$/.test(v.fingerprint),
        ) ||
        new Set(checkpoint.operations.map((v) => v.clientMessageId)).size !==
          checkpoint.operations.length
      )
        throw new Error('Invalid or unfenced reply ledger checkpoint');
      const fenceBytes = privateBytes(checkpoint.fenceFile);
      if (digest(fenceBytes) !== checkpoint.fenceSha256)
        throw new Error('Reply fence SHA mismatch');
      const fence = JSON.parse(fenceBytes.toString('utf8'));
      if (
        fence.version !== 2 ||
        fence.oldPid !== checkpoint.oldPid ||
        fence.ledgerSha256 !== this.ledgerHead ||
        targetKey(fence.target) !== targetKey(target)
      )
        throw new Error('Reply fence target mismatch');
      if (
        prior &&
        (prior.version !== 2 ||
          prior.contract !== 'fsync-before-model-v2' ||
          typeof prior.writerNonce !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(prior.writerNonce) ||
          typeof prior.ledgerId !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(prior.ledgerId) ||
          prior.writerPid !== checkpoint.oldPid ||
          targetKey(prior.target) !== targetKey(target) ||
          fence.writerNonce !== prior.writerNonce ||
          fence.ledgerId !== prior.ledgerId)
      )
        throw new Error('Incompatible reply ledger continuity');
      if (prior && fence.kind === 'closed-reply-writer-v2') {
        // A normal v2 boot cannot retroactively bless an unproved legacy/missing ledger.
        // Carry only the explicit scopes actually validated by its private predecessor handoff.
        if (
          resolve(checkpoint.fenceFile) !==
            resolve(join(dirname(this.file), 'reply-writer-closed-v2.json')) ||
          !Array.isArray(fence.absenceOperations) ||
          checkpoint.operations.some(
            (operation) =>
              !fence.absenceOperations.some(
                (covered: ReplyLedgerCheckpoint['operations'][number]) =>
                  covered.threadId === operation.threadId &&
                  covered.clientMessageId === operation.clientMessageId &&
                  covered.fingerprint === operation.fingerprint,
              ),
          )
        )
          throw new Error(
            'Reply close fence has no audited historical coverage for this operation',
          );
      } else {
        // This private operator attestation establishes the missing historical boundary;
        // validating hashes is not an automatic semantic audit of legacy code or logs.
        if (
          fence.kind !== 'operator-audited-legacy-fence-v2' ||
          fence.version !== 2 ||
          fence.boundary !== 'receipt-before-model-write-no-deletion' ||
          fence.singleWriter !== true ||
          !Array.isArray(fence.operations) ||
          JSON.stringify(fence.operations.map(operationKey)) !==
            JSON.stringify(checkpoint.operations.map(operationKey)) ||
          !Array.isArray(fence.sourceFiles) ||
          !fence.sourceFiles.length ||
          !Array.isArray(fence.logFiles) ||
          !fence.logFiles.length
        )
          throw new Error('Legacy reply ledger requires a scoped operator boundary audit');
        for (const artifact of [...fence.sourceFiles, ...fence.logFiles])
          if (
            !artifact ||
            !/^[a-f0-9]{64}$/.test(artifact.sha256) ||
            digest(privateBytes(artifact.file)) !== artifact.sha256
          )
            throw new Error('Legacy reply fence artifact SHA mismatch');
      }
    }
    // Serialize stale-lock replacement too; checking a dead PID then unlinking without
    // this guard lets two successors delete each other's freshly acquired lease.
    const recoveryFile = this.writerFile + '.acquiring';
    const guard = openPrivateFileSync(recoveryFile, 'wx', 0o600);
    try {
      if ((existsSync(this.file) ? digest(readFileSync(this.file)) : undefined) !== this.ledgerHead)
        throw new Error('Reply ledger changed before writer acquisition');
      if (existsSync(this.writerFile)) {
        const owner = JSON.parse(privateBytes(this.writerFile).toString('utf8'));
        if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !gone(owner.pid))
          throw new Error('Reply ledger already has a live or unverified writer');
        if (
          checkpoint &&
          (owner.pid !== checkpoint.oldPid || (prior && owner.nonce !== prior.writerNonce))
        )
          throw new Error('Reply checkpoint does not cover the last writer lease');
        unlinkSync(this.writerFile);
      }
      const writer = {
        pid: process.pid,
        nonce: randomUUID(),
        target,
        ledgerId:
          prior?.version === 2 && typeof prior.ledgerId === 'string'
            ? prior.ledgerId
            : randomUUID(),
      };
      writePrivateFileSync(this.writerFile, JSON.stringify(writer), { flag: 'wx', mode: 0o600 });
      protectWindowsStateFile(this.writerFile);
      this.writer = writer;
      this.checkpoint = checkpoint;
    } finally {
      closeSync(guard);
      unlinkSync(recoveryFile);
    }
  }

  private assertReplyWriter(): void {
    if (!this.writer) return; // Standalone history-cache fixtures do not own execution.
    const owner = JSON.parse(readFileSync(this.writerFile, 'utf8'));
    const head = existsSync(this.file) ? digest(readFileSync(this.file)) : undefined;
    if (owner.nonce !== this.writer.nonce || owner.pid !== process.pid || head !== this.ledgerHead)
      throw new RuntimePersistenceError('writer-continuity', undefined);
  }

  replyAbsence(threadId: string, clientMessageId: string, target: unknown) {
    this.assertReplyWriter();
    if (
      this.closed ||
      !this.writer ||
      (this.options.platform ?? process.platform) === 'win32' ||
      targetKey(this.writer.target) !== targetKey(target)
    )
      return undefined;
    const operation = this.checkpoint?.operations.find(
      (v) => v.threadId === threadId && v.clientMessageId === clientMessageId,
    );
    return operation
      ? {
          kind: 'operator-fenced-checkpoint-v2' as const,
          fingerprint: operation.fingerprint,
          oldPid: this.checkpoint!.oldPid,
          newPid: process.pid,
          ledgerSha256: this.checkpoint!.ledgerSha256,
          fenceSha256: this.checkpoint!.fenceSha256,
          ledgerId: this.writer.ledgerId,
        }
      : undefined;
  }

  replyCheckpointIntent(clientMessageId: string) {
    return this.checkpoint?.operations.find((value) => value.clientMessageId === clientMessageId);
  }

  private report(scope: string, error: unknown, attempt?: number): void {
    try {
      (this.options.report ?? runtimeFailure)(scope, error, attempt);
    } catch {
      // Diagnostics never change write success or retry semantics.
    }
  }

  get status() {
    return {
      backgroundSave: !this.backgroundState
        ? 'idle'
        : this.backgroundAttempt >= this.delays.length
          ? 'stalled'
          : this.backgroundAttempt
            ? 'retrying'
            : 'pending',
      backgroundAttempt: this.backgroundAttempt,
      backgroundRetryAt: this.backgroundRetryAfter || undefined,
      historyPending: this.pending.size,
      historyRetrying: this.failures.size,
      historyStalled: [...this.failures.values()].filter(
        (value) => value.attempt >= this.delays.length,
      ).length,
      commandDurability:
        (this.options.platform ?? process.platform) === 'win32'
          ? 'file-flush-only-unproven'
          : 'file-and-directory-fsync',
    };
  }

  schedule(state: () => State): void {
    if (this.closed) return;
    this.backgroundState = state;
    this.backgroundVersion++;
    if (this.backgroundTimer || this.backgroundTask) return;
    const cooling = this.backgroundAttempt >= this.delays.length;
    const delay = cooling
      ? Math.max(1, this.backgroundRetryAfter - Date.now())
      : this.delays[this.backgroundAttempt]!;
    this.backgroundDueAt ||= Date.now() + delay;
    if (this.backgroundHolds) return;
    this.backgroundTimer = setTimeout(
      () => {
        this.backgroundTimer = undefined;
        if (this.closed || this.backgroundHolds || !this.backgroundState) return;
        this.backgroundDueAt = 0;
        if (cooling) {
          this.backgroundAttempt = 0;
          this.backgroundRetryAfter = 0;
        }
        if ((this.options.platform ?? process.platform) === 'win32') {
          this.backgroundTask = this.saveBackgroundAsync().finally(() => {
            this.backgroundTask = undefined;
            if (!this.closed && this.backgroundState) this.schedule(this.backgroundState);
          });
          return;
        }
        try {
          this.saveState(this.backgroundState(), true, true);
        } catch (error) {
          this.report('background-save', error, ++this.backgroundAttempt);
          if (this.backgroundAttempt >= this.delays.length)
            this.backgroundRetryAfter = Date.now() + (this.options.cooldownMs ?? 60_000);
          this.schedule(this.backgroundState);
        }
      },
      Math.max(0, this.backgroundDueAt - Date.now()),
    );
  }

  /** Defer only scheduled cache writes; explicit save/read/close barriers still run. */
  deferBackground(): () => void {
    if (this.closed) return () => {};
    this.backgroundHolds++;
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    if (this.timer) clearTimeout(this.timer);
    if (this.continuation) clearImmediate(this.continuation);
    this.backgroundTimer = undefined;
    this.timer = undefined;
    this.continuation = undefined;
    this.historyDueAt = 0;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.backgroundHolds--;
      if (this.closed || this.backgroundHolds) return;
      this.wakePublications();
      if (this.backgroundState) this.schedule(this.backgroundState);
      this.scheduleHistory();
    };
  }

  private wakePublications(): void {
    for (const wake of this.publicationWaiters) wake();
    this.publicationWaiters.clear();
  }

  private async publicationAllowed(current: () => boolean): Promise<boolean> {
    while (!this.closed && this.backgroundHolds)
      await new Promise<void>((resolve) => this.publicationWaiters.add(resolve));
    return !this.closed && current();
  }

  // Verify the complete ledger without a synchronous 20 MiB read and hash.
  // Check the pathname stamp again in the same turn as the nonce and rename.
  private async writerFenceAsync() {
    if (!this.writer) return () => {};
    const stamp = fileStamp(this.file);
    const head = this.ledgerHead;
    if (stamp !== undefined) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(this.file, { highWaterMark: 1024 * 1024 }))
        hash.update(chunk);
      if (hash.digest('hex') !== head)
        throw new RuntimePersistenceError('writer-continuity', undefined);
    } else if (head !== undefined)
      throw new RuntimePersistenceError('writer-continuity', undefined);
    return () => {
      const owner = JSON.parse(readFileSync(this.writerFile, 'utf8'));
      if (
        owner.nonce !== this.writer?.nonce ||
        owner.pid !== process.pid ||
        head !== this.ledgerHead ||
        fileStamp(this.file) !== stamp
      )
        throw new RuntimePersistenceError('writer-continuity', undefined);
    };
  }

  /** Windows only. Explicit saves can bypass a hold, never a newer writer. */
  private async atomicWriteBackground(
    file: string,
    value: unknown,
    durable: boolean,
    current: () => boolean,
    explicit = false,
  ): Promise<boolean> {
    const temporary = file + '.' + randomUUID() + '.tmp';
    let owned = false;
    let published = false;
    let stage = 'serialize';
    let handle: Awaited<ReturnType<typeof openPrivateFile>> | undefined;
    try {
      const ledger = file === this.file;
      const { bytes, hash } = await this.encoder.encode(value);
      if (this.closed || !current()) return false;
      const unchanged =
        ledger && this.writer && this.ledgerHead === hash && this.durableHead === hash;
      if (!unchanged) {
        stage = 'write';
        handle = await openPrivateFile(temporary, 'wx', 0o600);
        owned = true;
        await handle.writeFile(bytes);
        stage = 'protect';
        if (this.options.protectAsync) await this.options.protectAsync(temporary);
        else if (this.options.protect) this.options.protect(temporary);
        else await protectWindowsStateFileAsync(temporary);
        if (durable) {
          stage = 'file-fsync';
          if (this.options.fsync) this.options.fsync(handle.fd);
          else await handle.sync();
        }
        await handle.close();
        handle = undefined;
      }
      stage = 'publish';
      for (;;) {
        if (!explicit && !(await this.publicationAllowed(current))) return false;
        if (this.closed || !current()) return false;
        const fence = ledger ? await this.writerFenceAsync() : undefined;
        // No native synchronous ACL calls at publication. Check both paths,
        // then recheck identity, generation, holds and writer without yielding.
        const source = unchanged ? undefined : fileStamp(temporary);
        const target = fileStamp(file);
        if (!unchanged) await assertPrivateFileAsync(temporary);
        if (target !== undefined) await assertPrivateFileAsync(file);
        if (this.closed || !current()) return false;
        if (!explicit && this.backgroundHolds) continue;
        fence?.();
        if ((!unchanged && fileStamp(temporary) !== source) || fileStamp(file) !== target)
          throw new RuntimePersistenceError('publication-identity', undefined);
        if (unchanged) return true;
        (this.options.rename ?? renameSync)(temporary, file);
        published = true;
        if (ledger) this.ledgerHead = this.durableHead = hash;
        return true;
      }
    } catch (error) {
      throw new RuntimePersistenceError(stage, error);
    } finally {
      await handle?.close().catch(() => {});
      if (owned && !published) {
        try {
          await unlinkFile(temporary);
        } catch (error) {
          this.report('temporary-cleanup', new RuntimePersistenceError('cleanup', error));
        }
      }
    }
  }

  /** Awaitable durable barrier for Windows reads and attachment updates. A
   * synchronous command or close always wins over an in-flight snapshot. */
  saveAsync(state: State): Promise<void> {
    if ((this.options.platform ?? process.platform) !== 'win32') {
      this.save(state);
      return Promise.resolve();
    }
    const requestedAt = this.writeVersion;
    if (this.pendingSave?.state === state && this.pendingSave.requestedAt === requestedAt)
      return this.pendingSave.work;
    const work = this.barriers.then(async () => {
      if (this.pendingSave?.work === work) this.pendingSave = undefined;
      const superseded = () => {
        // An intervening synchronous command already flushed this exact live
        // session. Never resubmit a detached older state over a successor.
        if (
          this.closed ||
          this.lastBarrier?.state !== state ||
          this.lastBarrier.version !== this.writeVersion
        )
          throw new RuntimePersistenceError('superseded', undefined);
      };
      if (this.closed) throw new RuntimePersistenceError('closed', undefined);
      if (this.lastBarrier && this.lastBarrier.version > requestedAt) return superseded();
      const release = this.deferBackground();
      try {
        const version = ++this.writeVersion;
        const current = () => this.writeVersion === version;
        this.hostId = state.hostId;
        const threads = state.threads.slice();
        try {
          if (
            !(await this.atomicWriteBackground(
              this.file,
              this.persistedState(state),
              true,
              current,
              true,
            ))
          )
            return superseded();
        } catch (error) {
          if (!current()) return superseded();
          throw error;
        }
        if (current()) this.trackHistoryReferences(threads);
      } finally {
        release();
      }
    });
    this.pendingSave = { state, requestedAt, work };
    this.barriers = work.catch(() => {});
    return work;
  }

  private async saveBackgroundAsync(): Promise<void> {
    const version = this.backgroundVersion;
    const writeVersion = this.writeVersion;
    const current = () => version === this.backgroundVersion && writeVersion === this.writeVersion;
    try {
      const state = this.backgroundState!();
      this.hostId = state.hostId;
      const threads = this.options.lazyHistory
        ? state.threads.slice()
        : state.threads.map(({ id, messages }) => ({ id, messages }));
      if (
        !(await this.atomicWriteBackground(this.file, this.persistedState(state), true, current)) ||
        !current()
      )
        return;
      this.trackHistoryReferences(threads);
      this.backgroundState = undefined;
      this.backgroundAttempt = 0;
      this.backgroundRetryAfter = 0;
    } catch (error) {
      if (this.closed || !current()) return;
      this.report('background-save', error, ++this.backgroundAttempt);
      if (this.backgroundAttempt >= this.delays.length)
        this.backgroundRetryAfter = Date.now() + (this.options.cooldownMs ?? 60_000);
    }
  }

  /** Wait for owned temporary I/O cleanup; does not flush or execute a command. */
  async settleBackground(): Promise<void> {
    await Promise.allSettled([this.backgroundTask, this.historyTask, this.barriers]);
  }

  load(restore?: (messages: unknown[]) => void): State | undefined {
    if (!existsSync(this.file)) return undefined;
    const bytes = readFileSync(this.file);
    this.loadedHead = digest(bytes);
    const state = JSON.parse(bytes.toString('utf8')) as State & {
      historyCacheVersion?: number;
    };
    this.hostId = state.hostId;
    if (state.historyCacheVersion !== undefined && state.historyCacheVersion !== 1)
      throw new Error('Unsupported runtime history cache version');
    for (const thread of state.threads) {
      if (state.historyCacheVersion === 1) {
        if (this.options.lazyHistory) {
          this.installHistoryBody(thread, {
            bytes: 0,
            ...(thread.messages?.length ? { fallback: thread.messages } : {}),
            ...(restore ? { restore } : {}),
          });
          continue;
        }
        const messages = this.readHistoryBody(thread.id);
        if (messages) thread.messages = messages;
      } else {
        // Complete migration before replacing the legacy file. On failure the
        // original full state is still recoverable and the next start retries.
        this.writeHistory(thread);
      }
      this.references.set(thread.id, thread.messages);
    }
    return state;
  }

  private readHistoryBody(threadId: string): unknown[] | undefined {
    try {
      const cache = JSON.parse(readFileSync(this.historyFile(threadId), 'utf8'));
      if (
        cache.version === 1 &&
        cache.hostId === this.hostId &&
        cache.threadId === threadId &&
        Array.isArray(cache.messages)
      )
        return cache.messages;
    } catch {
      // Cache loss cannot discard command receipts or grant desktop control.
    }
    return undefined;
  }

  /** Inspect only resident content when processing catalog-wide transitions. */
  residentMessages<T>(
    thread: { id: string; messages: T[] },
    restoreWhenCold?: (messages: unknown[]) => void,
  ): T[] | undefined {
    const body = this.historyBodies.get(thread);
    if (!body) return thread.messages;
    const messages = body.dirty ?? body.current?.deref();
    if (restoreWhenCold) body.restore = restoreWhenCold;
    return messages as T[] | undefined;
  }

  private releaseResident(body: HistoryBody): void {
    if (this.residentHistory.delete(body)) this.residentHistoryBytes -= body.bytes;
  }

  private rememberResident(body: HistoryBody, messages: unknown[]): void {
    this.releaseResident(body);
    if (!body.bytes || body.bytes > historyResidentBytes) return;
    this.residentHistory.set(body, messages);
    this.residentHistoryBytes += body.bytes;
    while (
      this.residentHistory.size > historyResidentThreads ||
      this.residentHistoryBytes > historyResidentBytes
    )
      this.releaseResident(this.residentHistory.keys().next().value!);
  }

  private historySize(threadId: string): number {
    try {
      return lstatSync(this.historyFile(threadId)).size;
    } catch {
      return 0;
    }
  }

  private installHistoryBody(thread: CachedThread, body: HistoryBody): void {
    this.historyBodies.set(thread, body);
    Object.defineProperty(thread, 'messages', {
      enumerable: true,
      configurable: true,
      get: () => {
        if (body.dirty) return body.dirty;
        let messages = body.current?.deref();
        if (!messages) {
          const cached = this.readHistoryBody(thread.id);
          if (cached) delete body.fallback;
          messages = cached ?? body.fallback ?? [];
          body.restore?.(messages);
          body.current = new WeakRef(messages);
          body.bytes = this.historySize(thread.id);
        }
        this.rememberResident(body, messages);
        return messages;
      },
      set: (messages: unknown[]) => {
        if ((body.dirty ?? body.current?.deref()) === messages) return;
        body.dirty = messages;
        this.dirty(thread);
      },
    });
  }

  private historyPublished(thread: CachedThread): void {
    if (!this.options.lazyHistory) return;
    const messages = thread.messages;
    const body = this.historyBodies.get(thread) ?? { bytes: 0 };
    if (!this.historyBodies.has(thread)) this.installHistoryBody(thread, body);
    this.releaseResident(body);
    delete body.dirty;
    delete body.fallback;
    delete body.restore;
    body.current = new WeakRef(messages);
    body.bytes = this.historySize(thread.id);
    this.references.delete(thread.id);
    this.rememberResident(body, messages);
  }

  private trackHistoryReferences(threads: readonly CachedThread[]): void {
    for (const thread of threads) {
      if (this.historyBodies.has(thread)) continue;
      if (this.references.get(thread.id) !== thread.messages) this.dirty(thread);
      this.references.set(thread.id, thread.messages);
    }
  }

  save(state: State): void {
    this.saveState(state, false);
  }

  /** Reads retain the same synchronous durability for every changed state. */
  saveRead(state: State): void {
    this.saveState(state, true);
  }

  /** Independent display provenance survives older writers rewriting runtime metadata. */
  loadProjectVisibility(): unknown {
    const file = join(dirname(this.file), 'project-visibility-v1.json');
    try {
      assertPrivateFile(file);
      return JSON.parse(privateBytes(file).toString('utf8')) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  saveProjectVisibility(value: unknown): void {
    if (this.closed) throw new RuntimePersistenceError('closed', undefined);
    this.assertReplyWriter();
    this.atomicWrite(join(dirname(this.file), 'project-visibility-v1.json'), value, true);
  }

  historyMetadata<T extends CachedThread>(thread: T): Omit<T, 'messages'> {
    // Destructuring/spreading a lazy body would hydrate it on every catalog or save.
    const keys = Object.keys(thread) as (keyof T)[];
    return Object.fromEntries(
      keys.filter((key) => key !== 'messages').map((key) => [key, thread[key]]),
    ) as Omit<T, 'messages'>;
  }

  private persistedState(state: State) {
    return {
      ...state,
      ...(this.writer
        ? {
            replyLedger: {
              version: 2,
              contract:
                (this.options.platform ?? process.platform) === 'win32'
                  ? 'file-flush-only'
                  : 'fsync-before-model-v2',
              target: this.writer.target,
              ledgerId: this.writer.ledgerId,
              writerPid: this.writer.pid,
              writerNonce: this.writer.nonce,
            },
          }
        : {}),
      historyCacheVersion: 1,
      threads: state.threads.map((thread) => ({ ...this.historyMetadata(thread), messages: [] })),
    };
  }

  private saveState(state: State, replaceable: boolean, background = false): void {
    const endCpuStage = beginCpuStage('persistence.save');
    try {
      if (!background) {
        this.backgroundNoopSeen = false;
        this.snapshotIneligibleHead = undefined;
      }
      if (this.closed) throw new RuntimePersistenceError('closed', undefined);
      this.writeVersion++;
      this.hostId = state.hostId;
      this.assertReplyWriter();
      const metadata = this.persistedState(state);
      const reuse = background && (this.options.platform ?? process.platform) === 'darwin';
      if (
        reuse &&
        this.writer &&
        this.durableHead !== undefined &&
        this.ledgerHead === this.durableHead &&
        this.snapshots.matches('state', metadata, this.file)
      ) {
        // No publication occurred: the original entry ledger/nonce check and
        // current private file/identity still apply; no readback of an own write.
        assertPrivateFile(this.file);
        beginCpuStage('persistence.state.reuse')?.();
      } else {
        if (this.snapshots.has('state')) this.backgroundNoopSeen = false;
        this.snapshots.forget('state');
        this.atomicWrite(this.file, metadata, true, replaceable, reuse ? 'state' : undefined);
        // Windows has already hashed the exact bytes supplied to the atomic
        // replacement. The next save independently revalidates the full head.
        if ((this.options.platform ?? process.platform) !== 'win32')
          this.ledgerHead = digest(readFileSync(this.file));
      }
      this.trackHistoryReferences(state.threads);
      if (!background && (this.options.platform ?? process.platform) === 'win32')
        this.lastBarrier = { state, version: this.writeVersion };
      if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
      this.backgroundTimer = undefined;
      this.backgroundDueAt = 0;
      this.backgroundState = undefined;
      this.backgroundAttempt = 0;
      this.backgroundRetryAfter = 0;
    } finally {
      endCpuStage?.();
    }
  }

  dirty(thread: CachedThread): void {
    if (this.closed) return;
    const body = this.historyBodies.get(thread);
    if (body) {
      const messages = body.dirty ?? body.current?.deref();
      if (!messages) return;
      body.dirty = messages;
      this.releaseResident(body);
    } else if (
      !thread.messages.length &&
      !this.references.get(thread.id)?.length &&
      !this.pending.has(thread.id)
    ) {
      return;
    }
    this.historyVersions.set(thread.id, (this.historyVersions.get(thread.id) ?? 0) + 1);
    this.pending.set(thread.id, thread);
    this.scheduleHistory(1000);
  }

  private scheduleHistory(delay = 0): void {
    if (
      this.closed ||
      this.backgroundHolds ||
      this.historyTask ||
      this.continuation ||
      !this.pending.size
    )
      return;
    const earliest = Math.min(
      ...[...this.pending.keys()].map((id) => this.failures.get(id)?.after ?? 0),
    );
    const dueAt = Math.max(Date.now() + delay, earliest);
    if (this.timer && this.historyDueAt <= dueAt) return;
    if (this.timer) clearTimeout(this.timer);
    this.historyDueAt = dueAt;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.drainOne();
      },
      Math.max(0, dueAt - Date.now()),
    );
  }

  private writeHistory(thread: CachedThread, background = false): void {
    const file = this.historyFile(thread.id);
    const value = {
      version: 1,
      hostId: this.hostId,
      threadId: thread.id,
      messages: thread.messages,
    };
    // A known history snapshot can remain exact when unrelated metadata changes.
    // Still only capture new snapshots after a stable background ledger, avoiding
    // repeated allocation on genuinely changing history and metadata.
    const key =
      background && (this.options.platform ?? process.platform) === 'darwin'
        ? 'history:' + file
        : undefined;
    if (key && this.snapshots.matches(key, value, file, true)) {
      beginCpuStage('persistence.history.reuse')?.();
      return;
    }
    if (key) this.snapshots.forget(key);
    this.atomicWrite(file, value, false, false, this.backgroundNoopSeen ? key : undefined);
  }

  private drainOne(): void {
    this.continuation = undefined;
    if (this.closed || this.backgroundHolds) return;
    const next = [...this.pending.entries()].find(([id]) => {
      const failure = this.failures.get(id);
      return !failure || failure.after <= Date.now();
    });
    if (!next) return this.scheduleHistory();
    const [id, thread] = next;
    if ((this.options.platform ?? process.platform) === 'win32') {
      this.historyTask = this.writeHistoryBackground(id, thread).finally(() => {
        this.historyTask = undefined;
        if (!this.closed) this.scheduleHistory();
      });
      return;
    }
    try {
      this.writeHistory(thread, true);
      this.historyPublished(thread);
      this.pending.delete(id);
      this.historyVersions.delete(id);
      this.failures.delete(id);
    } catch (error) {
      const prior = this.failures.get(id)?.attempt ?? 0;
      const attempt = (prior >= this.delays.length ? 0 : prior) + 1;
      this.failures.set(id, {
        attempt,
        after: Date.now() + (this.delays[attempt] ?? this.options.cooldownMs ?? 60_000),
      });
      this.report('history-save', error, attempt);
      // A failed item joins the back of the queue, including after cooldown.
      this.pending.delete(id);
      this.pending.set(id, thread);
    }
    // Give IPC, approvals and sends a turn between different history files.
    if (this.pending.size) this.continuation = setImmediate(() => this.drainOne());
  }

  private async writeHistoryBackground(id: string, thread: CachedThread): Promise<void> {
    const version = this.historyVersions.get(id);
    const current = () => version === this.historyVersions.get(id);
    try {
      const published = await this.atomicWriteBackground(
        this.historyFile(id),
        {
          version: 1,
          hostId: this.hostId,
          threadId: id,
          messages: thread.messages,
        },
        false,
        current,
      );
      if (!published || !current()) return;
      this.historyPublished(thread);
      this.pending.delete(id);
      this.historyVersions.delete(id);
      this.failures.delete(id);
    } catch (error) {
      if (this.closed || !current()) return;
      const prior = this.failures.get(id)?.attempt ?? 0;
      const attempt = (prior >= this.delays.length ? 0 : prior) + 1;
      this.failures.set(id, {
        attempt,
        after: Date.now() + (this.delays[attempt] ?? this.options.cooldownMs ?? 60_000),
      });
      this.report('history-save', error, attempt);
      // Preserve the latest pending object, including changes during I/O.
      const latest = this.pending.get(id);
      if (latest) {
        this.pending.delete(id);
        this.pending.set(id, latest);
      }
    }
  }

  close(replyWorkFenced = false): void {
    if (this.closed) return;
    this.closed = true;
    this.encoder.close();
    this.lastBarrier = undefined;
    this.snapshots.clear();
    this.writeVersion++;
    this.wakePublications();
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer);
    this.backgroundTimer = undefined;
    this.backgroundState = undefined;
    if (this.timer) clearTimeout(this.timer);
    if (this.continuation) clearImmediate(this.continuation);
    this.timer = undefined;
    this.continuation = undefined;
    let failure: unknown;
    for (const thread of this.pending.values()) {
      try {
        this.writeHistory(thread);
      } catch (error) {
        failure ??= error;
        this.report('history-close', error);
      }
    }
    this.pending.clear();
    this.residentHistory.clear();
    this.residentHistoryBytes = 0;
    this.historyVersions.clear();
    this.failures.clear();
    if (this.writer) {
      try {
        this.assertReplyWriter();
        // Only Session.close may attest that all reply continuations are fenced.
        if (replyWorkFenced)
          this.atomicWrite(
            join(dirname(this.file), 'reply-writer-closed-v2.json'),
            {
              version: 2,
              kind: 'closed-reply-writer-v2',
              oldPid: this.writer.pid,
              target: this.writer.target,
              writerNonce: this.writer.nonce,
              ledgerId: this.writer.ledgerId,
              ledgerSha256: this.ledgerHead,
              absenceOperations: this.checkpoint?.operations ?? [],
            },
            true,
          );
        unlinkSync(this.writerFile);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }
}
