import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, rm, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DIRECT_UPLOAD_CHUNK_BYTES,
  parseUploadManifest,
  UPLOAD_CHUNK_BYTES,
  type UploadManifest,
  type UploadReceipt,
} from '@codex-manage/protocol';
import {
  RuntimeError,
  assertPrivateDirectoryAsync,
  assertPrivateFileAsync,
  makePrivateDirectory,
  openPrivateFile,
  renamePrivateFile,
  protectWindowsStateFileAsync,
} from '@codex-manage/codex-adapter';

// Only relinquish a slot while waiting for read-only work. Once a receipt
// write starts it owns the slot through publication, even on disconnect.
async function cancellable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** Owns bytes only. Publication callbacks are idempotent; never execute model input. */
export class ResumableUploads {
  private readonly directories: string[];
  private readonly root: string;
  private readonly active = new Set<string>();
  // Terminal IDs never become pending again. This is only a scan hint: direct
  // reads (including retries) still verify the actual private receipt.
  private readonly finished = new Set<string>();
  private admission = Promise.resolve();
  constructor(
    private readonly hostId: string,
    stateDirectory: string | { directory: string; scope: string },
    private readonly destination: {
      validate(manifest: UploadManifest): Promise<void>;
      complete(manifest: UploadManifest, path: string): Promise<Record<string, unknown>>;
    },
  ) {
    if (typeof stateDirectory === 'string') {
      this.root = join(stateDirectory, 'resumable-uploads');
      this.directories = [this.root];
    } else {
      if (!/^[a-f0-9]{64}$/.test(stateDirectory.scope)) throw new Error('Invalid upload scope');
      const scopes = join(stateDirectory.directory, 'upload-scopes');
      const scope = join(scopes, stateDirectory.scope);
      this.root = join(scope, 'resumable-uploads');
      this.directories = [scopes, scope, this.root];
    }
  }
  private paths(id: string) {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
      throw new RuntimeError(400, '无效上传 ID', 'INVALID_UPLOAD_ID');
    return { record: join(this.root, id + '.json'), bytes: join(this.root, id + '.partial') };
  }
  private async directory() {
    // Native recursive creation treats existing ancestors as namespace only.
    // Validate each owned component before descending into it.
    for (const path of this.directories) {
      await makePrivateDirectory(path);
      const value = await lstat(path);
      if (!value.isDirectory() || value.isSymbolicLink())
        throw new RuntimeError(409, '上传暂存目录无效', 'UPLOAD_STAGING_INVALID');
    }
  }
  private async syncDirectory() {
    if (process.platform === 'win32') return;
    const file = await open(this.root, 'r');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
  private async save(receipt: UploadReceipt) {
    const path = this.paths(receipt.manifest.id).record;
    const temporary = path + '.' + randomUUID();
    const file = await openPrivateFile(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(receipt));
        await file.sync();
      } finally {
        await file.close();
      }
      await protectWindowsStateFileAsync(temporary);
      await renamePrivateFile(temporary, path);
      await this.syncDirectory();
      if (receipt.phase === 'completed' || receipt.phase === 'cancelled')
        this.finished.add(receipt.manifest.id);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  private async read(id: string): Promise<UploadReceipt> {
    const path = this.paths(id).record;
    try {
      if (process.platform === 'win32')
        for (const directory of this.directories) await assertPrivateDirectoryAsync(directory);
      await assertPrivateFileAsync(path);
      const value = JSON.parse(await readFile(path, 'utf8')) as UploadReceipt;
      const manifest = parseUploadManifest(value.manifest);
      if (
        manifest.id !== id ||
        manifest.hostId !== this.hostId ||
        value.version !== 1 ||
        !['uploading', 'verifying', 'completed', 'cancelled'].includes(value.phase) ||
        !Number.isSafeInteger(value.committedBytes) ||
        value.committedBytes < 0 ||
        value.committedBytes > manifest.sizeBytes ||
        !Number.isFinite(Date.parse(value.createdAt)) ||
        !Number.isFinite(Date.parse(value.updatedAt)) ||
        value.maxChunkBytes !== UPLOAD_CHUNK_BYTES
      )
        throw new Error('invalid-upload-record');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new RuntimeError(404, '上传记录不存在', 'UPLOAD_NOT_FOUND');
      if (
        error instanceof RuntimeError ||
        (error as NodeJS.ErrnoException).code === 'UNSAFE_WINDOWS_PRIVATE_STATE'
      )
        throw error;
      throw new RuntimeError(409, '上传记录无法读取，请保留原文件', 'UPLOAD_RECEIPT_UNREADABLE');
    }
  }
  private async exclusive<T>(id: string, action: () => Promise<T>) {
    this.paths(id);
    if (this.active.has(id))
      throw new RuntimeError(409, '原上传正在处理中，请先查询进度', 'UPLOAD_BUSY');
    if (this.active.size >= 2)
      throw new RuntimeError(429, '同时最多上传两个文件，请稍后重试', 'UPLOAD_CONCURRENCY_LIMIT');
    this.active.add(id);
    try {
      return await action();
    } finally {
      this.active.delete(id);
    }
  }
  private expired(receipt: UploadReceipt) {
    return (
      (receipt.phase === 'uploading' || receipt.phase === 'verifying') &&
      !receipt.publicationStarted &&
      Date.now() - Date.parse(receipt.updatedAt) > 7 * 86400_000
    );
  }

  /** The caller holds this upload's exclusive slot. */
  private async expire(receipt: UploadReceipt) {
    if (this.expired(receipt)) {
      receipt.phase = 'cancelled';
      receipt.reason = 'expired';
      await this.save(receipt);
      await rm(this.paths(receipt.manifest.id).bytes, { force: true });
    }
    return receipt;
  }
  // Reservation is read-only. Even a zero-offset receipt without a partial
  // consumes a slot after a crash. Maintenance never runs under admission.
  private async scan(signal?: AbortSignal, prune = false) {
    const names = new Set(await readdir(this.root));
    let pending = 0,
      reserved = 0n;
    for (const name of names) {
      signal?.throwIfAborted();
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      const partial = names.has(id + '.partial');
      if (this.finished.has(id) && !partial) continue;
      const receipt = await this.read(id);
      if (receipt.phase === 'completed' || receipt.phase === 'cancelled') {
        this.finished.add(id);
        if (prune && partial && !this.active.has(id))
          await rm(this.paths(id).bytes, { force: true });
        continue;
      }
      if (prune && this.expired(receipt) && !this.active.has(id)) {
        // Until the cancellation is durable admission must still reserve space.
        // A chunk may have refreshed the receipt since the directory scan.
        if (this.active.size < 2)
          await this.exclusive(id, async () => this.expire(await this.read(id)));
        continue;
      }
      pending++;
      reserved += BigInt(receipt.manifest.sizeBytes - receipt.committedBytes);
      if (receipt.manifest.purpose === 'file-transfer')
        reserved += BigInt(receipt.manifest.sizeBytes);
    }
    return { pending, reserved };
  }
  private maintenance: Promise<void> | undefined;
  prune() {
    return (this.maintenance ??= this.directory()
      .then(() => this.scan(undefined, true))
      .then(() => {})
      .finally(() => {
        this.maintenance = undefined;
      }));
  }

  /** Serialize only new reservations, never status, chunks, publication or workspace reads. */
  private async admit<T>(action: () => Promise<T>, signal?: AbortSignal) {
    const predecessor = this.admission;
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    this.admission = predecessor.then(() => promise);
    try {
      await cancellable(predecessor, signal);
      signal?.throwIfAborted();
      return await action();
    } finally {
      resolve();
    }
  }
  async prepare(input: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let manifest: UploadManifest;
    try {
      manifest = parseUploadManifest(input);
    } catch (error) {
      throw new RuntimeError(400, (error as Error).message, 'INVALID_UPLOAD_MANIFEST');
    }
    if (manifest.hostId !== this.hostId)
      throw new RuntimeError(403, '电脑身份不一致', 'HOST_IDENTITY_MISMATCH');
    return this.exclusive(manifest.id, async () => {
      await cancellable(this.directory(), signal);
      signal?.throwIfAborted();
      try {
        const previous = await cancellable(this.read(manifest.id), signal);
        signal?.throwIfAborted();
        if (
          Object.keys(manifest).some(
            (key) =>
              manifest[key as keyof UploadManifest] !==
              previous.manifest[key as keyof UploadManifest],
          )
        )
          throw new RuntimeError(
            409,
            '同一上传 ID 的文件和目标不能改变',
            'UPLOAD_MANIFEST_CONFLICT',
          );
        return await this.expire(previous);
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.status !== 404) throw error;
      }
      signal?.throwIfAborted();
      await cancellable(this.destination.validate(manifest), signal);
      return this.admit(async () => {
        const { pending, reserved } = await cancellable(this.scan(signal), signal);
        signal?.throwIfAborted();
        if (pending >= 64)
          throw new RuntimeError(
            429,
            '待完成上传过多，请先继续或取消已有上传',
            'UPLOAD_PENDING_LIMIT',
          );
        const space = await cancellable(statfs(this.root, { bigint: true }), signal);
        const required =
          BigInt(manifest.sizeBytes) * (manifest.purpose === 'file-transfer' ? 2n : 1n);
        if (required + reserved + 32n * 1024n * 1024n > space.bavail * space.bsize)
          throw new RuntimeError(
            507,
            '电脑可用空间不足，请释放空间后继续上传',
            'INSUFFICIENT_DISK_SPACE',
          );
        try {
          await cancellable(lstat(this.paths(manifest.id).bytes), signal);
          throw new RuntimeError(409, '存在未登记上传文件，请保留原记录', 'UPLOAD_ORPHAN_STAGING');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        signal?.throwIfAborted();
        const now = new Date().toISOString();
        const receipt: UploadReceipt = {
          version: 1,
          manifest,
          phase: 'uploading',
          committedBytes: 0,
          maxChunkBytes: UPLOAD_CHUNK_BYTES,
          createdAt: now,
          updatedAt: now,
          result: null,
        };
        // Persist identity before creating bytes; a zero-offset record can recover a missing empty file.
        await this.save(receipt);
        const file = await openPrivateFile(this.paths(manifest.id).bytes, 'wx', 0o600);
        try {
          await file.sync();
        } finally {
          await file.close();
        }
        await protectWindowsStateFileAsync(this.paths(manifest.id).bytes);
        await this.syncDirectory();
        return receipt;
      }, signal);
    });
  }
  async status(id: string) {
    return this.read(id);
  }
  async chunk(
    id: string,
    offset: number,
    sha256: string,
    bytes: Buffer,
    maxAllowedChunkBytes = UPLOAD_CHUNK_BYTES,
  ) {
    const chunkCap = Math.max(
      UPLOAD_CHUNK_BYTES,
      Math.min(DIRECT_UPLOAD_CHUNK_BYTES, maxAllowedChunkBytes),
    );
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !bytes.length ||
      bytes.length > chunkCap
    )
      throw new RuntimeError(400, '上传分块无效', 'INVALID_UPLOAD_CHUNK');
    if (createHash('sha256').update(bytes).digest('hex') !== sha256)
      throw new RuntimeError(400, '上传分块完整性校验失败', 'UPLOAD_CHUNK_HASH_MISMATCH');
    return this.exclusive(id, async () => {
      const receipt = await this.read(id);
      if (receipt.phase !== 'uploading')
        throw new RuntimeError(409, '上传已结束，请查询原回执', 'UPLOAD_ALREADY_FINISHED');
      await this.destination.validate(receipt.manifest);
      if (offset > receipt.committedBytes || offset + bytes.length > receipt.manifest.sizeBytes)
        throw new RuntimeError(
          409,
          '上传位置不一致，请查询电脑已保存的位置',
          'UPLOAD_OFFSET_MISMATCH',
        );
      const path = this.paths(id).bytes;
      try {
        await assertPrivateFileAsync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || receipt.committedBytes !== 0)
          throw error;
        const empty = await openPrivateFile(path, 'wx', 0o600);
        try {
          await empty.sync();
        } finally {
          await empty.close();
        }
        await protectWindowsStateFileAsync(path);
      }
      const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size < receipt.committedBytes)
          throw new RuntimeError(409, '上传暂存文件已变化', 'UPLOAD_STAGING_CHANGED');
        if (offset < receipt.committedBytes) {
          if (offset + bytes.length > receipt.committedBytes)
            throw new RuntimeError(409, '上传分块与已保存位置重叠', 'UPLOAD_CHUNK_OVERLAP');
          const existing = Buffer.alloc(bytes.length);
          const result = await file.read(existing, 0, existing.length, offset);
          if (result.bytesRead !== bytes.length || !existing.equals(bytes))
            throw new RuntimeError(409, '同一上传位置的内容不能改变', 'UPLOAD_CHUNK_CONFLICT');
          return receipt;
        }
        // A crash may leave an unacknowledged tail. Only the durable ledger is authoritative.
        if (stat.size !== receipt.committedBytes) {
          await file.truncate(receipt.committedBytes);
        }
        let written = 0;
        while (written < bytes.length) {
          const next = await file.write(bytes, written, bytes.length - written, offset + written);
          if (!next.bytesWritten)
            throw new RuntimeError(502, '无法保存上传分块', 'UPLOAD_WRITE_FAILED');
          written += next.bytesWritten;
        }
        await file.sync();
        receipt.committedBytes += bytes.length;
        receipt.updatedAt = new Date().toISOString();
        await this.save(receipt);
        return receipt;
      } finally {
        await file.close();
      }
    });
  }
  async complete(id: string) {
    return this.exclusive(id, async () => {
      const receipt = await this.read(id);
      if (receipt.phase === 'completed') return receipt;
      if (receipt.phase === 'cancelled')
        throw new RuntimeError(409, '上传已取消', 'UPLOAD_CANCELLED');
      if (receipt.committedBytes !== receipt.manifest.sizeBytes)
        throw new RuntimeError(409, '文件尚未上传完整', 'UPLOAD_INCOMPLETE');
      await this.destination.validate(receipt.manifest);
      receipt.phase = 'verifying';
      await this.save(receipt);
      const path = this.paths(id).bytes;
      await assertPrivateFileAsync(path);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if ((await file.stat()).size !== receipt.committedBytes)
          throw new RuntimeError(409, '上传暂存文件长度已变化', 'UPLOAD_STAGING_CHANGED');
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({
          autoClose: false,
          highWaterMark: 1024 * 1024,
        }))
          hash.update(chunk);
        if (hash.digest('hex') !== receipt.manifest.sha256) {
          if (!receipt.publicationStarted) {
            receipt.phase = 'uploading';
            await this.save(receipt);
          }
          throw new RuntimeError(
            400,
            '文件完整性校验失败，请取消后重新选择',
            'UPLOAD_HASH_MISMATCH',
          );
        }
      } finally {
        await file.close();
      }
      // This callback must reconcile a crash after publication, before saving this receipt.
      receipt.publicationStarted = true;
      await this.save(receipt);
      receipt.result = await this.destination.complete(receipt.manifest, path);
      receipt.phase = 'completed';
      receipt.updatedAt = new Date().toISOString();
      await this.save(receipt);
      await rm(path, { force: true });
      return receipt;
    });
  }
  async cancel(id: string) {
    return this.exclusive(id, async () => {
      const receipt = await this.read(id);
      if (receipt.phase === 'completed' || receipt.phase === 'cancelled') return receipt;
      if (receipt.phase === 'verifying' && receipt.publicationStarted)
        throw new RuntimeError(
          409,
          '正在确认接收结果，请先查询原上传',
          'UPLOAD_PUBLICATION_IN_PROGRESS',
        );
      receipt.phase = 'cancelled';
      receipt.updatedAt = new Date().toISOString();
      await this.save(receipt);
      await rm(this.paths(id).bytes, { force: true });
      return receipt;
    });
  }
}
