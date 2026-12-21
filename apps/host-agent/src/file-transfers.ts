import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, readFile, readdir, rm, realpath, lstat, link } from 'node:fs/promises';
import { join, resolve, extname, basename } from 'node:path';
import {
  parseFileTransferManifest,
  type FileTransferManifest,
  type FileTransferReceipt,
  type FileTransferCatalog,
} from '@codex-manage/protocol';
import {
  RuntimeError,
  makePrivateDirectorySync,
  openPrivateFile,
  renamePrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  assertPrivateFile,
} from '@codex-manage/codex-adapter';

/** Host-owned, fixed destination. This service never submits an Agent command. */
export class FileTransfers {
  private readonly records: string;
  private readonly active = new Set<string>();
  constructor(
    private readonly hostId: string,
    stateDirectory: string,
    readonly destinationDirectory: string,
  ) {
    this.records = join(stateDirectory, 'file-transfers');
  }
  private async directory(path: string) {
    try {
      makePrivateDirectorySync(path);
      if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== resolve(path))
        throw new RuntimeError(
          409,
          '文件接收目录已变化或包含符号链接，请在电脑上检查',
          'TRANSFER_DESTINATION_UNSAFE',
        );
      protectWindowsStateDirectory(path);
    } catch (error) {
      // Windows can reject a reparse point before the portable lstat check.
      // Keep that refusal and the same transfer-level conflict contract.
      if ((error as { code?: string }).code === 'UNSAFE_WINDOWS_PRIVATE_STATE')
        throw Object.assign(
          new RuntimeError(
            409,
            '文件接收目录已变化或包含符号链接，请在电脑上检查',
            'TRANSFER_DESTINATION_UNSAFE',
          ),
          { cause: error },
        );
      throw error;
    }
  }
  private recordPath(id: string) {
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
      throw new RuntimeError(400, '无效传输 ID', 'INVALID_TRANSFER_ID');
    return join(this.records, id + '.json');
  }
  private destination(manifest: FileTransferManifest) {
    const extension = extname(manifest.name);
    // Stable unique names avoid replacing existing files, including after a lost response.
    return join(
      this.destinationDirectory,
      `${basename(manifest.name, extension)} (${manifest.id})${extension}`,
    );
  }
  private async save(receipt: FileTransferReceipt) {
    await this.directory(this.records);
    const destination = this.recordPath(receipt.id),
      temporary = destination + '.' + randomUUID();
    const file = await openPrivateFile(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify(receipt));
        await file.sync();
      } finally {
        await file.close();
      }
      protectWindowsStateFile(temporary);
      renamePrivateFileSync(temporary, destination);
      await this.syncDirectory(this.records);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  private async syncDirectory(path: string) {
    if (process.platform === 'win32') return;
    const directory = await open(path, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  private manifest(input: unknown) {
    let value;
    try {
      value = parseFileTransferManifest(input);
    } catch (error) {
      throw new RuntimeError(400, (error as Error).message, 'INVALID_FILE_MANIFEST');
    }
    if (value.hostId !== this.hostId)
      throw new RuntimeError(403, '电脑身份不一致', 'HOST_IDENTITY_MISMATCH');
    return value;
  }
  private async read(id: string): Promise<FileTransferReceipt> {
    const path = this.recordPath(id);
    try {
      assertPrivateFile(path);
      const receipt = JSON.parse(await readFile(path, 'utf8')) as FileTransferReceipt;
      const { phase, destinationPath, createdAt, ...manifest } = receipt;
      this.manifest(manifest);
      if (
        !['prepared', 'completed'].includes(phase) ||
        destinationPath !== this.destination(manifest) ||
        !Number.isFinite(Date.parse(createdAt))
      )
        throw new Error('Invalid transfer receipt');
      return receipt;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new RuntimeError(404, '传输记录不存在', 'TRANSFER_NOT_FOUND');
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError(
        409,
        '传输记录无法读取，请在电脑上检查',
        'TRANSFER_RECEIPT_UNREADABLE',
      );
    }
  }
  async catalog(): Promise<FileTransferCatalog> {
    await this.directory(this.records);
    const files: FileTransferReceipt[] = [];
    for (const name of await readdir(this.records)) {
      if (!name.endsWith('.json')) continue;
      files.push(await this.status(name.slice(0, -5)));
    }
    files.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      hostId: this.hostId,
      destinationDirectory: this.destinationDirectory,
      maxFileBytes: null,
      files,
    };
  }
  async prepare(input: unknown): Promise<FileTransferReceipt> {
    const manifest = this.manifest(input);
    return this.exclusive(manifest.id, async () => {
      try {
        const previous = await this.read(manifest.id);
        if (
          Object.entries(manifest).some(
            ([key, value]) => previous[key as keyof FileTransferManifest] !== value,
          )
        )
          throw new RuntimeError(
            409,
            '同一传输 ID 的文件内容不能改变',
            'TRANSFER_MANIFEST_CONFLICT',
          );
        return await this.reconcile(previous);
      } catch (error) {
        if (!(error instanceof RuntimeError) || error.status !== 404) throw error;
      }
      await this.directory(this.destinationDirectory);
      const receipt: FileTransferReceipt = {
        ...manifest,
        phase: 'prepared',
        destinationPath: this.destination(manifest),
        createdAt: new Date().toISOString(),
      };
      await this.save(receipt);
      return receipt;
    });
  }
  private async verify(receipt: FileTransferReceipt): Promise<boolean> {
    await this.directory(this.destinationDirectory);
    let file;
    let checked;
    try {
      checked = await lstat(receipt.destinationPath, { bigint: true });
      if (
        !checked.isFile() ||
        (await realpath(receipt.destinationPath)) !== receipt.destinationPath
      )
        throw new RuntimeError(409, '电脑上的接收文件已改变');
      // Crash recovery only adopts a file that still satisfies the same
      // Windows owner and DACL contract as a newly published file.
      if (process.platform === 'win32') assertPrivateFile(receipt.destinationPath);
      file = await open(receipt.destinationPath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      if ((error as { code?: string }).code === 'UNSAFE_WINDOWS_PRIVATE_STATE')
        throw Object.assign(new RuntimeError(409, '电脑上的接收文件权限已变化'), { cause: error });
      throw error;
    }
    try {
      const before = await file.stat({ bigint: true });
      if (
        before.ino !== checked.ino ||
        before.dev !== checked.dev ||
        before.ctimeNs !== checked.ctimeNs ||
        before.size !== BigInt(receipt.sizeBytes)
      )
        throw new RuntimeError(409, '电脑上的接收文件已改变');
      const hash = createHash('sha256');
      for await (const chunk of file.createReadStream({
        autoClose: false,
        highWaterMark: 1024 * 1024,
      }))
        hash.update(chunk);
      const after = await file.stat({ bigint: true });
      const path = await lstat(receipt.destinationPath, { bigint: true });
      if (
        hash.digest('hex') !== receipt.sha256 ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs ||
        path.ino !== after.ino ||
        path.dev !== after.dev ||
        !path.isFile()
      )
        throw new RuntimeError(409, '电脑上的接收文件已改变');
      return true;
    } finally {
      await file.close();
    }
  }
  private async reconcile(receipt: FileTransferReceipt) {
    // Completion records delivery at that time. Moving/editing a received file must
    // not break the catalog or cause the original upload to run again.
    if (receipt.phase === 'completed') return receipt;
    if (await this.verify(receipt)) {
      receipt.phase = 'completed';
      await this.save(receipt);
    }
    return receipt;
  }
  async status(id: string) {
    // A GET does not wait on an in-flight upload or replay any bytes.
    const receipt = await this.read(id);
    return this.active.has(id) ? receipt : this.reconcile(receipt);
  }
  private async exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    if (this.active.has(id))
      throw new RuntimeError(409, '此文件正在上传，请查询原传输结果', 'UPLOAD_BUSY');
    if (this.active.size >= 2)
      throw new RuntimeError(429, '同时最多上传两个文件，请稍后重试', 'UPLOAD_CONCURRENCY_LIMIT');
    this.active.add(id);
    try {
      return await action();
    } finally {
      this.active.delete(id);
    }
  }
  /** Publishes an already whole-file-SHA256-verified private file via same-volume hard link with stream fallback. */
  async publishVerifiedFile(id: string, sourcePath: string): Promise<FileTransferReceipt> {
    this.recordPath(id);
    return this.exclusive(id, async () => {
      const receipt = await this.reconcile(await this.read(id));
      if (receipt.phase === 'completed') return receipt;
      await this.directory(this.records);
      await this.directory(this.destinationDirectory);
      const stagingDirectory = join(this.destinationDirectory, '.incoming');
      await this.directory(stagingDirectory);
      const staging = join(stagingDirectory, id + '.partial');
      await rm(staging, { force: true });

      assertPrivateFile(sourcePath);
      const srcStat = await lstat(sourcePath, { bigint: true });
      if (
        !srcStat.isFile() ||
        srcStat.isSymbolicLink() ||
        srcStat.size !== BigInt(receipt.sizeBytes)
      )
        throw new RuntimeError(409, '上传暂存文件已变化', 'UPLOAD_STAGING_CHANGED');

      let linkedSameVolume = false;
      try {
        await link(sourcePath, staging);
        linkedSameVolume = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EACCES') throw error;
      }

      if (linkedSameVolume) {
        try {
          const stagedHandle = await open(staging, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const stagedStat = await stagedHandle.stat({ bigint: true });
            if (
              stagedStat.ino !== srcStat.ino ||
              stagedStat.dev !== srcStat.dev ||
              stagedStat.size !== BigInt(receipt.sizeBytes)
            )
              throw new RuntimeError(409, '上传暂存文件已变化', 'UPLOAD_STAGING_CHANGED');
            await stagedHandle.sync();
          } finally {
            await stagedHandle.close();
          }
          protectWindowsStateFile(staging);
          await this.directory(this.destinationDirectory);
          await this.directory(stagingDirectory);
          try {
            await link(staging, receipt.destinationPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (!(await this.verify(receipt)))
              throw new RuntimeError(409, '接收位置已被占用', 'TRANSFER_DESTINATION_OCCUPIED');
          }
          await this.syncDirectory(this.destinationDirectory);
          receipt.phase = 'completed';
          await this.save(receipt);
          return receipt;
        } finally {
          await rm(staging, { force: true });
        }
      }

      return await this.streamStageAndPublish(
        receipt,
        stagingDirectory,
        staging,
        createReadStream(sourcePath, { highWaterMark: 1024 * 1024 }),
      );
    });
  }
  private async streamStageAndPublish(
    receipt: FileTransferReceipt,
    stagingDirectory: string,
    staging: string,
    source: AsyncIterable<Buffer>,
  ): Promise<FileTransferReceipt> {
    const file = await openPrivateFile(staging, 'wx', 0o600);
    try {
      protectWindowsStateFile(staging);
      let size = 0;
      const hash = createHash('sha256');
      for await (const chunk of source) {
        size += chunk.length;
        if (size > receipt.sizeBytes)
          throw new RuntimeError(413, '上传大小超过文件清单', 'TRANSFER_PAYLOAD_TOO_LARGE');
        hash.update(chunk);
        await file.writeFile(chunk);
      }
      if (size !== receipt.sizeBytes || hash.digest('hex') !== receipt.sha256)
        throw new RuntimeError(400, '上传文件大小或完整性校验失败', 'TRANSFER_HASH_MISMATCH');
      await file.sync();
      await file.close();
      await this.directory(this.destinationDirectory);
      await this.directory(stagingDirectory);
      try {
        await link(staging, receipt.destinationPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!(await this.verify(receipt)))
          throw new RuntimeError(409, '接收位置已被占用', 'TRANSFER_DESTINATION_OCCUPIED');
      }
      await this.syncDirectory(this.destinationDirectory);
      receipt.phase = 'completed';
      await this.save(receipt);
      return receipt;
    } finally {
      await file.close();
      await rm(staging, { force: true });
    }
  }
  async upload(id: string, source: AsyncIterable<Buffer>): Promise<FileTransferReceipt> {
    this.recordPath(id);
    return this.exclusive(id, async () => {
      const receipt = await this.reconcile(await this.read(id));
      if (receipt.phase === 'completed') return receipt;
      await this.directory(this.records);
      await this.directory(this.destinationDirectory);
      // Stage on the destination volume so publishing by exclusive hard link is atomic.
      const stagingDirectory = join(this.destinationDirectory, '.incoming');
      await this.directory(stagingDirectory);
      const staging = join(stagingDirectory, id + '.partial');
      await rm(staging, { force: true });
      return await this.streamStageAndPublish(receipt, stagingDirectory, staging, source);
    });
  }
}
