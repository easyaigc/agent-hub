import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open as realOpen,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('private-state refusal leaves a transfer retryable without publishing or stranding scratch', async (t) => {
  const real = await import('../packages/codex-adapter/dist/index.js');
  const runningOnWindows = process.platform === 'win32';
  const reject = () =>
    Object.assign(new Error('Private storage refused'), { code: 'UNSAFE_WINDOWS_PRIVATE_STATE' });
  let refuseProtection = () => false;
  let refuseCheck = () => false;
  const adapter = t.mock.module('../packages/codex-adapter/dist/index.js', {
    namedExports: {
      RuntimeError: real.RuntimeError,
      makePrivateDirectory: runningOnWindows
        ? real.makePrivateDirectory
        : (path) => mkdir(path, { recursive: true, mode: 0o700 }),
      openPrivateFile: (...args) => real.openPrivateFile(...args),
      renamePrivateFile: (...args) => real.renamePrivateFile(...args),
      protectWindowsStateFileAsync(path) {
        if (refuseProtection(path)) throw reject();
        return real.protectWindowsStateFileAsync(path);
      },
      assertPrivateFileAsync(path) {
        if (refuseCheck(path)) throw reject();
        if (runningOnWindows || process.platform !== 'win32')
          return real.assertPrivateFileAsync(path);
      },
    },
  });
  t.after(() => adapter.restore());
  const { FileTransfers } = await import('../apps/host-agent/dist/file-transfers.js');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'transfer-private-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostId = randomUUID();
  const state = join(root, 'state');
  const destination = join(root, 'received');
  const records = join(state, 'file-transfers');
  await mkdir(state, { mode: 0o700 });
  const store = new FileTransfers(hostId, state, destination);
  const bytes = Buffer.from('fixture bytes');
  const manifest = {
    hostId,
    id: randomUUID(),
    name: 'sample.txt',
    mediaType: 'text/plain',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  async function* source() {
    yield bytes;
  }

  refuseProtection = (path) => path.startsWith(records);
  await assert.rejects(store.prepare(manifest), { code: 'UNSAFE_WINDOWS_PRIVATE_STATE' });
  assert.deepEqual(await readdir(records), []);

  refuseProtection = () => false;
  const prepared = await store.prepare(manifest);
  refuseProtection = (path) => path.endsWith('.partial');
  await assert.rejects(store.upload(manifest.id, source()), {
    code: 'UNSAFE_WINDOWS_PRIVATE_STATE',
  });
  assert.deepEqual(await readdir(join(destination, '.incoming')), []);
  assert.deepEqual(await store.status(manifest.id), prepared);

  refuseProtection = () => false;
  const completed = await store.upload(manifest.id, source());
  assert.equal(completed.phase, 'completed');
  const receiptPath = join(records, manifest.id + '.json');
  const original = JSON.stringify(prepared);
  await writeFile(receiptPath, original);
  refuseCheck = (path) => path === completed.destinationPath;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
  try {
    await assert.rejects(store.status(manifest.id), { status: 409 });
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
  assert.equal(await readFile(receiptPath, 'utf8'), original);
  assert.deepEqual(await readFile(completed.destinationPath), bytes);
});

test('scoped staging refuses owner failures before writing and uses private creation on recovery', async (t) => {
  const real = await import('../packages/codex-adapter/dist/index.js');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'scoped-private-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scope = 'a'.repeat(64);
  const scopes = join(directory, 'upload-scopes');
  const parent = join(scopes, scope);
  const staging = join(parent, 'resumable-uploads');
  let refused = parent;
  const files = [];
  const adapter = t.mock.module('../packages/codex-adapter/dist/index.js', {
    namedExports: {
      ...real,
      makePrivateDirectory(path) {
        if (path === refused)
          throw Object.assign(new Error('Owner refused'), { code: 'UNSAFE_WINDOWS_PRIVATE_STATE' });
        return real.makePrivateDirectory(path);
      },
      openPrivateFile(path, ...args) {
        files.push(path);
        return real.openPrivateFile(path, ...args);
      },
    },
  });
  t.after(() => adapter.restore());
  const { ResumableUploads } = await import('../apps/host-agent/dist/resumable-uploads.js');
  const hostId = randomUUID();
  const store = new ResumableUploads(hostId, { directory, scope }, { async validate() {} });
  const bytes = Buffer.from('retry');
  const manifest = {
    version: 1,
    hostId,
    id: randomUUID(),
    name: 'test.bin',
    mediaType: 'application/octet-stream',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    purpose: 'file-transfer',
    threadId: null,
    creationId: null,
    attachmentId: null,
  };
  await assert.rejects(store.prepare(manifest), { code: 'UNSAFE_WINDOWS_PRIVATE_STATE' });
  assert.deepEqual(await readdir(scopes), []);
  refused = staging;
  await assert.rejects(store.prepare(manifest), { code: 'UNSAFE_WINDOWS_PRIVATE_STATE' });
  assert.deepEqual(await readdir(parent), []);
  assert.deepEqual(files, []);
  refused = undefined;
  await store.prepare(manifest);
  const partial = join(staging, manifest.id + '.partial');
  await rm(partial);
  await store.chunk(manifest.id, 0, manifest.sha256, bytes);
  assert.equal(files.filter((path) => path === partial).length, 2);
  assert.equal(
    files.filter((path) => path.startsWith(join(staging, manifest.id + '.json.'))).length,
    2,
  );
  assert.deepEqual(await readFile(partial), bytes);
});

test('publishVerifiedFile opens staging handle writable on win32 so NTFS fsync never throws EPERM while preserving hard-link atomicity and ACL/inode checks', async (t) => {
  const realFsPromises = await import('node:fs/promises');
  const realAdapter = await import('../packages/codex-adapter/dist/index.js');
  const runningOnWindows = process.platform === 'win32';
  const openedStagingFlags = [];
  let syncCalls = 0;
  let protectedPaths = [];

  const fsMock = t.mock.module('node:fs/promises', {
    namedExports: {
      ...realFsPromises,
      async open(path, flags, mode) {
        const handle = await realOpen(path, flags, mode);
        if (typeof path === 'string' && path.endsWith('.partial')) {
          openedStagingFlags.push({ path, flags });
          const isNumericReadOnly =
            typeof flags === 'number' &&
            (flags & constants.O_RDWR) === 0 &&
            (flags & constants.O_WRONLY) === 0;
          const origSync = handle.sync.bind(handle);
          handle.sync = async () => {
            syncCalls += 1;
            if (process.platform === 'win32' && isNumericReadOnly) {
              throw Object.assign(new Error('EPERM: operation not permitted, fsync'), {
                code: 'EPERM',
              });
            }
            if (runningOnWindows && process.platform !== 'win32' && isNumericReadOnly) {
              return;
            }
            return origSync();
          };
        }
        return handle;
      },
    },
  });
  t.after(() => fsMock.restore());

  let refuseProtect = false;
  const adapterMock = t.mock.module('../packages/codex-adapter/dist/index.js', {
    namedExports: {
      ...realAdapter,
      makePrivateDirectory: (path) => mkdir(path, { recursive: true, mode: 0o700 }),
      openPrivateFile: (path, flags, mode) => realOpen(path, flags, mode),
      renamePrivateFile: (from, to) => realFsPromises.rename(from, to),
      protectWindowsStateFileAsync: async (path) => {
        protectedPaths.push(path);
        if (refuseProtect && path.endsWith('.partial')) {
          throw Object.assign(new Error('Private storage refused'), {
            code: 'UNSAFE_WINDOWS_PRIVATE_STATE',
          });
        }
      },
      assertPrivateFileAsync: async () => {},
    },
  });
  t.after(() => adapterMock.restore());

  const { FileTransfers } = await import(
    `../apps/host-agent/dist/file-transfers.js?win32-publish-test=${Date.now()}`
  );
  const root = await realpath(await mkdtemp(join(tmpdir(), 'transfer-win32-publish-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostId = randomUUID();
  const state = join(root, 'state');
  const destination = join(root, 'received');
  await mkdir(state, { mode: 0o700 });
  const store = new FileTransfers(hostId, state, destination);

  const bytes = Buffer.from('win32 ntfs flush-file-buffers regression payload');
  const sourcePath = join(root, 'staged-source.bin');
  await writeFile(sourcePath, bytes, { mode: 0o600 });
  const srcStat = await lstat(sourcePath, { bigint: true });

  const makeManifest = () => ({
    hostId,
    id: randomUUID(),
    name: 'win32-report.bin',
    mediaType: 'application/octet-stream',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });

  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
  try {
    // 1. win32 happy path: opens with O_RDWR, fsync succeeds (no EPERM), preserves hard-link inode & ACL protection
    const m1 = makeManifest();
    await store.prepare(m1);
    const done = await store.publishVerifiedFile(m1.id, sourcePath);
    assert.equal(done.phase, 'completed');
    assert.equal(openedStagingFlags.length, 1);
    assert.notEqual(openedStagingFlags[0].flags & constants.O_RDWR, 0);
    assert.equal(syncCalls, 1);
    assert.ok(protectedPaths.some((p) => p.endsWith(`${m1.id}.partial`)));
    const destStat = await lstat(done.destinationPath, { bigint: true });
    assert.equal(destStat.ino, srcStat.ino);
    assert.equal(destStat.dev, srcStat.dev);
    assert.deepEqual(await readFile(done.destinationPath), bytes);
    assert.deepEqual(await readdir(join(destination, '.incoming')), []);

    // 2. win32 ACL refusal still aborts without publishing or stranding .partial scratch
    const m2 = makeManifest();
    await store.prepare(m2);
    refuseProtect = true;
    await assert.rejects(store.publishVerifiedFile(m2.id, sourcePath), {
      code: 'UNSAFE_WINDOWS_PRIVATE_STATE',
    });
    assert.deepEqual(await readdir(join(destination, '.incoming')), []);
    refuseProtect = false;

    // 3. POSIX continues opening staging handle with O_RDONLY | O_NOFOLLOW (only run on non-Windows hosts
    //    because store.prepare() also executes POSIX directory fsync when process.platform !== 'win32').
    if (!runningOnWindows) {
      Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'darwin' });
      openedStagingFlags.length = 0;
      const m3 = makeManifest();
      await store.prepare(m3);
      const donePosix = await store.publishVerifiedFile(m3.id, sourcePath);
      assert.equal(donePosix.phase, 'completed');
      assert.equal(openedStagingFlags.length, 1);
      assert.equal(openedStagingFlags[0].flags & constants.O_RDWR, 0);
      assert.equal(openedStagingFlags[0].flags & constants.O_WRONLY, 0);
      if (typeof constants.O_NOFOLLOW === 'number' && constants.O_NOFOLLOW !== 0) {
        assert.notEqual(openedStagingFlags[0].flags & constants.O_NOFOLLOW, 0);
      }
    }
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});

test('publishUploadedFile opens destination writable on win32 so NTFS fsync never throws EPERM while preserving integrity checks and POSIX O_RDONLY|O_NOFOLLOW', async (t) => {
  const realFsPromises = await import('node:fs/promises');
  const realDesktopPlatform = await import('../packages/codex-adapter/dist/desktop-platform.js');
  const runningOnWindows = process.platform === 'win32';
  const openedFileFlags = [];
  let fileSyncCalls = 0;
  let dirSyncCalls = 0;
  let bumpMtimeAfterRead = false;
  const protectedDirs = [];
  const protectedFiles = [];

  const fsMock = t.mock.module('node:fs/promises', {
    namedExports: {
      ...realFsPromises,
      async open(path, flags, mode) {
        const handle = await realOpen(path, flags, mode);
        if (typeof flags === 'number') {
          openedFileFlags.push({ path, flags });
          const isNumericReadOnly =
            (flags & constants.O_RDWR) === 0 && (flags & constants.O_WRONLY) === 0;
          const origSync = handle.sync.bind(handle);
          handle.sync = async () => {
            fileSyncCalls += 1;
            if (process.platform === 'win32' && isNumericReadOnly) {
              throw Object.assign(new Error('EPERM: operation not permitted, fsync'), {
                code: 'EPERM',
              });
            }
            if (runningOnWindows && process.platform !== 'win32' && isNumericReadOnly) {
              return;
            }
            return origSync();
          };
          let statCalls = 0;
          const origStat = handle.stat.bind(handle);
          handle.stat = async (options) => {
            statCalls += 1;
            const info = await origStat(options);
            if (bumpMtimeAfterRead && statCalls === 2 && options?.bigint) {
              return { ...info, isFile: () => info.isFile(), mtimeNs: info.mtimeNs + 1n };
            }
            return info;
          };
        } else if (flags === 'r') {
          const origSync = handle.sync.bind(handle);
          handle.sync = async () => {
            dirSyncCalls += 1;
            if (runningOnWindows) return;
            return origSync();
          };
        }
        return handle;
      },
    },
  });
  t.after(() => fsMock.restore());

  const platformMock = t.mock.module('../packages/codex-adapter/dist/desktop-platform.js', {
    namedExports: {
      ...realDesktopPlatform,
      protectWindowsStateDirectory: (path) => {
        protectedDirs.push(path);
      },
      protectWindowsStateFile: (path) => {
        protectedFiles.push(path);
      },
    },
  });
  t.after(() => platformMock.restore());

  const { publishUploadedFile } = await import(
    `../packages/codex-adapter/dist/upload-publication.js?win32-upload-pub-test=${Date.now()}`
  );
  const root = await realpath(await mkdtemp(join(tmpdir(), 'upload-pub-win32-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bytes = Buffer.from('win32 ntfs upload-publication flush-file-buffers regression payload');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sourcePath = join(root, 'source.bin');
  await writeFile(sourcePath, bytes, { mode: 0o600 });
  const srcStat = await lstat(sourcePath, { bigint: true });

  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' });
  try {
    // 1. win32 happy path: opens with O_RDWR | (O_NOFOLLOW ?? 0), fsync succeeds (no EPERM), preserves hard-link inode and ACL calls
    const destDir = join(root, 'published');
    const destPath = join(destDir, 'payload.bin');
    await publishUploadedFile(sourcePath, destPath, bytes.length, sha256);
    assert.equal(openedFileFlags.length, 1);
    assert.equal(openedFileFlags[0].path, destPath);
    assert.notEqual(openedFileFlags[0].flags & constants.O_RDWR, 0);
    if (typeof constants.O_NOFOLLOW === 'number' && constants.O_NOFOLLOW !== 0) {
      assert.notEqual(openedFileFlags[0].flags & constants.O_NOFOLLOW, 0);
    }
    assert.equal(fileSyncCalls, 1);
    assert.equal(dirSyncCalls, 0);
    assert.deepEqual(protectedDirs, [destDir]);
    assert.deepEqual(protectedFiles, [destPath]);
    const destStat = await lstat(destPath, { bigint: true });
    assert.equal(destStat.ino, srcStat.ino);
    assert.equal(destStat.dev, srcStat.dev);
    assert.deepEqual(await readFile(destPath), bytes);

    // 2. win32 idempotent EEXIST replay with identical content still succeeds
    await publishUploadedFile(sourcePath, destPath, bytes.length, sha256);
    assert.equal(fileSyncCalls, 2);

    // 3. win32 integrity checks remain enforced: SHA-256 mismatch and mtimeNs drift reject before fsync
    await assert.rejects(
      publishUploadedFile(sourcePath, destPath, bytes.length, '0'.repeat(64)),
      /upload-publication-conflict/,
    );
    assert.equal(fileSyncCalls, 2);

    bumpMtimeAfterRead = true;
    await assert.rejects(
      publishUploadedFile(sourcePath, destPath, bytes.length, sha256),
      /upload-publication-conflict/,
    );
    bumpMtimeAfterRead = false;
    assert.equal(fileSyncCalls, 2);

    // 4. POSIX continues opening destination with O_RDONLY | O_NOFOLLOW and syncing directory
    if (!runningOnWindows) {
      Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'darwin' });
      openedFileFlags.length = 0;
      fileSyncCalls = 0;
      dirSyncCalls = 0;
      const posixDest = join(destDir, 'posix-payload.bin');
      await publishUploadedFile(sourcePath, posixDest, bytes.length, sha256);
      assert.equal(openedFileFlags.length, 1);
      assert.equal(openedFileFlags[0].path, posixDest);
      assert.equal(openedFileFlags[0].flags & constants.O_RDWR, 0);
      assert.equal(openedFileFlags[0].flags & constants.O_WRONLY, 0);
      if (typeof constants.O_NOFOLLOW === 'number' && constants.O_NOFOLLOW !== 0) {
        assert.notEqual(openedFileFlags[0].flags & constants.O_NOFOLLOW, 0);
      }
      assert.equal(fileSyncCalls, 1);
      assert.equal(dirSyncCalls, 1);
    }
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
  }
});
