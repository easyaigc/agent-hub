import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, open, readFile, readdir, rm, realpath, lstat, link } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, extname, basename } from 'node:path';
import {
  parseFileTransferManifest,
  type FileTransferManifest,
  type FileTransferReceipt,
  type FileTransferCatalog,
} from '@codex-manage/protocol';
import {
  RuntimeError,
  makePrivateDirectory,
  openPrivateFile,
  renamePrivateFile,
  protectWindowsStateFileAsync,
  assertPrivateFileAsync,
} from '@codex-manage/codex-adapter';

const FORBIDDEN_SYSTEM_ROOTS_POSIX = [
  '/System',
  '/Library',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/private/etc',
  '/dev',
  '/proc',
  '/sys',
];

const FORBIDDEN_SYSTEM_ROOTS_WIN = ['\\windows', '\\program files', '\\program files (x86)'];

function assertAllowedTransferDirectoryPath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new RuntimeError(400, '文件保存位置必须是绝对路径', 'INVALID_TRANSFER_DIRECTORY');
  }
  const resolved = resolve(trimmed);
  if (parse(resolved).root === resolved) {
    throw new RuntimeError(
      400,
      '不能直接使用磁盘根目录作为文件保存位置',
      'INVALID_TRANSFER_DIRECTORY',
    );
  }
  if (process.platform === 'win32') {
    const lower = resolved.toLowerCase();
    for (const seg of FORBIDDEN_SYSTEM_ROOTS_WIN) {
      const idx = lower.indexOf(seg);
      if (idx >= 0 && (lower.length === idx + seg.length || lower[idx + seg.length] === '\\')) {
        throw new RuntimeError(400, '不能将系统目录设为文件保存位置', 'INVALID_TRANSFER_DIRECTORY');
      }
    }
  } else {
    for (const sysRoot of FORBIDDEN_SYSTEM_ROOTS_POSIX) {
      if (resolved === sysRoot || resolved.startsWith(sysRoot + '/')) {
        throw new RuntimeError(400, '不能将系统目录设为文件保存位置', 'INVALID_TRANSFER_DIRECTORY');
      }
    }
  }
  return resolved;
}

/** Host-owned destination with hot-reload support. This service never submits an Agent command. */
export class FileTransfers {
  private readonly records: string;
  private readonly active = new Set<string>();
  private currentDestinationDirectory: string;
  constructor(
    private readonly hostId: string,
    stateDirectory: string,
    destinationDirectory: string,
  ) {
    this.records = join(stateDirectory, 'file-transfers');
    this.currentDestinationDirectory = resolve(destinationDirectory);
  }
  get destinationDirectory(): string {
    return this.currentDestinationDirectory;
  }
  async setDestinationDirectory(nextDirectory: string): Promise<string> {
    const resolved = assertAllowedTransferDirectoryPath(nextDirectory);
    await this.ensureDestinationDirectory(resolved);
    this.currentDestinationDirectory = resolved;
    return resolved;
  }
  async checkDestinationWritable(): Promise<{ writable: boolean; error?: string }> {
    try {
      await this.ensureDestinationDirectory(this.currentDestinationDirectory);
      return { writable: true };
    } catch (error) {
      return {
        writable: false,
        error: error instanceof Error ? error.message : '文件接收目录不可写',
      };
    }
  }
  private async assertAncestorsNotSymlink(targetPath: string): Promise<void> {
    let cursor = targetPath;
    while (true) {
      try {
        const st = await lstat(cursor);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new RuntimeError(
            409,
            '文件接收目录已变化或包含符号链接，请在电脑上检查',
            'TRANSFER_DESTINATION_UNSAFE',
          );
        }
        if ((await realpath(cursor)) !== resolve(cursor)) {
          throw new RuntimeError(
            409,
            '文件接收目录已变化或包含符号链接，请在电脑上检查',
            'TRANSFER_DESTINATION_UNSAFE',
          );
        }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          const parent = dirname(cursor);
          if (parent === cursor) return;
          cursor = parent;
          continue;
        }
        throw error;
      }
    }
  }
  private async ensureDestinationDirectory(path: string): Promise<void> {
    const resolved = resolve(path);
    try {
      let existing;
      try {
        existing = await lstat(resolved);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        existing = null;
      }
      if (!existing) {
        await this.assertAncestorsNotSymlink(dirname(resolved));
        await makePrivateDirectory(resolved);
      } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new RuntimeError(
          409,
          '文件接收目录已变化或包含符号链接，请在电脑上检查',
          'TRANSFER_DESTINATION_UNSAFE',
        );
      }
      if (!(await lstat(resolved)).isDirectory() || (await realpath(resolved)) !== resolved) {
        throw new RuntimeError(
          409,
          '文件接收目录已变化或包含符号链接，请在电脑上检查',
          'TRANSFER_DESTINATION_UNSAFE',
        );
      }
      await access(resolved, constants.R_OK | constants.W_OK);
    } catch (error) {
      if ((error as { code?: string }).code === 'UNSAFE_WINDOWS_PRIVATE_STATE')
        throw Object.assign(
          new RuntimeError(
            409,
            '文件接收目录已变化或包含符号链接，请在电脑上检查',
            'TRANSFER_DESTINATION_UNSAFE',
          ),
          { cause: error },
        );
      if (error instanceof RuntimeError) throw error;
      if (
        (error as NodeJS.ErrnoException).code === 'EACCES' ||
        (error as NodeJS.ErrnoException).code === 'EPERM' ||
        (error as NodeJS.ErrnoException).code === 'EROFS'
      ) {
        throw new RuntimeError(
          403,
          '当前账号没有该目录的写入权限，请选择其他文件夹',
          'TRANSFER_DESTINATION_NOT_WRITABLE',
        );
      }
      throw error;
    }
  }
  private async directory(path: string) {
    try {
      await makePrivateDirectory(path);
      if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== resolve(path))
        throw new RuntimeError(
          409,
          '文件接收目录已变化或包含符号链接，请在电脑上检查',
          'TRANSFER_DESTINATION_UNSAFE',
        );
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
  private expectedFilename(manifest: FileTransferManifest) {
    const extension = extname(manifest.name);
    // Stable unique names avoid replacing existing files, including after a lost response.
    return `${basename(manifest.name, extension)} (${manifest.id})${extension}`;
  }
  private destination(manifest: FileTransferManifest) {
    return join(this.currentDestinationDirectory, this.expectedFilename(manifest));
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
      await protectWindowsStateFileAsync(temporary);
      await renamePrivateFile(temporary, destination);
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
      await assertPrivateFileAsync(path);
      const receipt = JSON.parse(await readFile(path, 'utf8')) as FileTransferReceipt;
      const { phase, destinationPath, createdAt, ...manifest } = receipt;
      this.manifest(manifest);
      if (
        !['prepared', 'completed'].includes(phase) ||
        typeof destinationPath !== 'string' ||
        !isAbsolute(destinationPath) ||
        resolve(destinationPath) !== destinationPath ||
        basename(destinationPath) !== this.expectedFilename(manifest) ||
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
  async listLocalReceived(
    limit = 100,
  ): Promise<Array<FileTransferReceipt & { fileExists: boolean }>> {
    await this.directory(this.records);
    const items: FileTransferReceipt[] = [];
    for (const name of await readdir(this.records)) {
      if (!name.endsWith('.json')) continue;
      try {
        items.push(await this.status(name.slice(0, -5)));
      } catch {
        /* Skip corrupted individual receipt so inbox stays readable. */
      }
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const bounded = items.slice(0, Math.max(1, Math.min(200, limit)));
    return await Promise.all(
      bounded.map(async (item) => {
        let fileExists: boolean;
        try {
          const st = await lstat(item.destinationPath);
          fileExists = st.isFile() && !st.isSymbolicLink();
        } catch {
          fileExists = false;
        }
        return { ...item, fileExists };
      }),
    );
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
      await this.ensureDestinationDirectory(this.currentDestinationDirectory);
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
    await this.ensureDestinationDirectory(dirname(receipt.destinationPath));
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
      if (process.platform === 'win32') await assertPrivateFileAsync(receipt.destinationPath);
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
      const targetDirectory = dirname(receipt.destinationPath);
      await this.directory(this.records);
      await this.ensureDestinationDirectory(targetDirectory);
      const stagingDirectory = join(targetDirectory, '.incoming');
      await this.directory(stagingDirectory);
      const staging = join(stagingDirectory, id + '.partial');
      await rm(staging, { force: true });

      await assertPrivateFileAsync(sourcePath);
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
          // On Windows NTFS, FlushFileBuffers (fsync) requires a writable handle; O_RDONLY throws EPERM.
          const openFlags =
            (process.platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY) |
            (constants.O_NOFOLLOW ?? 0);
          const stagedHandle = await open(staging, openFlags);
          try {
            const stagedStat = await stagedHandle.stat({ bigint: true });
            if (
              !stagedStat.isFile() ||
              stagedStat.ino !== srcStat.ino ||
              stagedStat.dev !== srcStat.dev ||
              stagedStat.size !== BigInt(receipt.sizeBytes)
            )
              throw new RuntimeError(409, '上传暂存文件已变化', 'UPLOAD_STAGING_CHANGED');
            await stagedHandle.sync();
          } finally {
            await stagedHandle.close();
          }
          await protectWindowsStateFileAsync(staging);
          await this.ensureDestinationDirectory(targetDirectory);
          await this.directory(stagingDirectory);
          try {
            await link(staging, receipt.destinationPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            if (!(await this.verify(receipt)))
              throw new RuntimeError(409, '接收位置已被占用', 'TRANSFER_DESTINATION_OCCUPIED');
          }
          await this.syncDirectory(targetDirectory);
          receipt.phase = 'completed';
          await this.save(receipt);
          return receipt;
        } finally {
          await rm(staging, { force: true });
        }
      }

      return await this.streamStageAndPublish(
        receipt,
        targetDirectory,
        stagingDirectory,
        staging,
        createReadStream(sourcePath, { highWaterMark: 1024 * 1024 }),
      );
    });
  }
  private async streamStageAndPublish(
    receipt: FileTransferReceipt,
    targetDirectory: string,
    stagingDirectory: string,
    staging: string,
    source: AsyncIterable<Buffer>,
  ): Promise<FileTransferReceipt> {
    const file = await openPrivateFile(staging, 'wx', 0o600);
    try {
      await protectWindowsStateFileAsync(staging);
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
      await this.ensureDestinationDirectory(targetDirectory);
      await this.directory(stagingDirectory);
      try {
        await link(staging, receipt.destinationPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!(await this.verify(receipt)))
          throw new RuntimeError(409, '接收位置已被占用', 'TRANSFER_DESTINATION_OCCUPIED');
      }
      await this.syncDirectory(targetDirectory);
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
      const targetDirectory = dirname(receipt.destinationPath);
      await this.directory(this.records);
      await this.ensureDestinationDirectory(targetDirectory);
      // Stage on the destination volume so publishing by exclusive hard link is atomic.
      const stagingDirectory = join(targetDirectory, '.incoming');
      await this.directory(stagingDirectory);
      const staging = join(stagingDirectory, id + '.partial');
      await rm(staging, { force: true });
      return await this.streamStageAndPublish(
        receipt,
        targetDirectory,
        stagingDirectory,
        staging,
        source,
      );
    });
  }
}
