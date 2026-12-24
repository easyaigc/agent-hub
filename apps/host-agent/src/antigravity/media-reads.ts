import { constants, type BigIntStats } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  RuntimeError,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
} from '@codex-manage/codex-adapter';
import {
  ATTACHMENT_READ_CHUNK_BYTES,
  AttachmentRangeError,
  attachmentReadRange,
  type AttachmentReadQuality,
  type AttachmentReadState,
} from '@codex-manage/protocol';
import type { AntigravityAttachments, AntigravityPublicAttachment } from './attachments.js';
import { resolveSmoothFfmpegPath, transcodeSmoothVideo } from '../smooth-video.js';

type Entry = {
  id: string;
  scope: string;
  threadId: string;
  sourceId: string;
  quality: AttachmentReadQuality;
  expires: number;
  controller: AbortController;
  work: Promise<void>;
  done: boolean;
  active: number;
  reads: Set<Promise<void>>;
  file?: AntigravityPublicAttachment;
  filePath?: string;
  ownedSmoothPath?: string | undefined;
  stamp?: string;
  assertCurrent?: () => Promise<void>;
  error?: unknown;
};

const O_NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const lifetime = 10 * 60_000;
const stamp = (value: BigIntStats) =>
  [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs, value.birthtimeNs].join(':');

/** Zero-copy, size-unlimited verified range streaming for Antigravity attachments. */
export class AntigravityMediaReads {
  private entries = new Map<string, Entry>();
  private inFlight = new Set<Promise<void>>();
  private smoothDirectory: Promise<string> | undefined;
  private preparing = 0;
  private closed = false;
  private closing: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly attachments: AntigravityAttachments,
    private readonly stateDirectory?: string,
  ) {
    this.timer = setInterval(() => {
      for (const entry of this.entries.values()) {
        if (entry.expires <= Date.now()) {
          entry.controller.abort(new RuntimeError(410, '视频读取已过期，请重新打开'));
          void this.retire(entry).catch(() => {});
        }
      }
    }, 30_000);
    this.timer.unref();
  }

  private entry(id: string, scope: string, threadId: string, sourceId: string): Entry {
    const entry = this.entries.get(id.toLowerCase());
    if (!entry || this.closed || entry.expires <= Date.now()) {
      throw new RuntimeError(410, '视频读取已过期，请重新打开');
    }
    if (entry.scope !== scope || entry.threadId !== threadId || entry.sourceId !== sourceId) {
      throw new RuntimeError(403, '视频读取不属于当前目标或资源');
    }
    if (entry.error) throw entry.error;
    entry.controller.signal.throwIfAborted();
    return entry;
  }

  private async smoothRoot(): Promise<string> {
    if (!this.stateDirectory) {
      throw new RuntimeError(501, '此电脑未配置流畅视频缓存目录');
    }
    if (!this.smoothDirectory) {
      this.smoothDirectory = (async () => {
        const parent = await realpath(this.stateDirectory!);
        const base = join(parent, 'antigravity-smooth-reads');
        try {
          await mkdir(base, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const info = await lstat(base);
        if (
          !info.isDirectory() ||
          info.isSymbolicLink() ||
          (await realpath(base)) !== resolve(base) ||
          (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
        ) {
          throw new RuntimeError(403, '视频缓存目录不满足私有目录要求');
        }
        protectWindowsStateDirectory(base);
        const run = await mkdtemp(join(base, 'run-'));
        protectWindowsStateDirectory(run);
        return run;
      })();
    }
    return this.smoothDirectory;
  }

  private async retire(entry: Entry): Promise<void> {
    if (!entry.done || entry.active > 0) return;
    if (entry.ownedSmoothPath) {
      await rm(entry.ownedSmoothPath, { force: true }).catch(() => {});
      entry.ownedSmoothPath = undefined;
    }
    if (entry.expires <= Date.now() || this.closed) {
      this.entries.delete(entry.id);
    }
  }

  async prepare(
    id: string,
    scope: string,
    threadId: string,
    sourceId: string,
    quality: AttachmentReadQuality = 'original',
  ): Promise<AttachmentReadState> {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
      throw new RuntimeError(400, '视频读取标识无效');
    }
    id = id.toLowerCase();
    if (!this.entries.has(id)) {
      if (quality === 'smooth' && (!this.stateDirectory || !resolveSmoothFfmpegPath())) {
        throw new RuntimeError(501, '此电脑未安装视频转码组件，暂不支持流畅预览');
      }
      const live = [...this.entries.values()].filter(
        (value) => !value.error && !value.controller.signal.aborted,
      ).length;
      if (this.closed || live >= 16 || this.entries.size >= 256 || this.preparing >= 4) {
        throw new RuntimeError(503, '视频准备繁忙，请稍后重试');
      }
      const entry: Entry = {
        id,
        scope,
        threadId,
        sourceId,
        quality,
        expires: Date.now() + lifetime,
        controller: new AbortController(),
        work: Promise.resolve(),
        done: false,
        active: 0,
        reads: new Set(),
      };
      this.entries.set(id, entry);
      this.preparing++;
      entry.work = this.build(entry).catch((error) => {
        entry.error = error;
      });
    }
    const entry = this.entry(id, scope, threadId, sourceId);
    if (entry.quality !== quality) {
      throw new RuntimeError(409, '视频读取画质与当前标识不一致');
    }
    if (!entry.done) {
      // Wait briefly so cached or fast metadata inspections resolve in a single round-trip.
      await Promise.race([
        entry.work,
        new Promise<void>((done) => {
          const t = setTimeout(done, 150);
          t.unref?.();
        }),
      ]);
      this.entry(id, scope, threadId, sourceId);
    }
    if (entry.assertCurrent) await entry.assertCurrent();
    return {
      version: 1,
      readId: id,
      quality: entry.quality,
      expiresAt: new Date(entry.expires).toISOString(),
      remainingSeconds: Math.max(0, Math.floor((entry.expires - Date.now()) / 1000)),
      ...(entry.file
        ? {
            phase: 'ready',
            attachment: entry.file,
            etag: `"${entry.file.sha256}"`,
          }
        : { phase: 'preparing', preparedBytes: 0, totalBytes: null }),
    };
  }

  private async build(entry: Entry): Promise<void> {
    let smoothTmpPath: string | undefined;
    try {
      entry.controller.signal.throwIfAborted();
      const opened = await this.attachments.openVerifiedAttachment(entry.threadId, entry.sourceId);
      try {
        entry.controller.signal.throwIfAborted();
        if (entry.quality === 'smooth') {
          const root = await this.smoothRoot();
          const finalPath = join(root, entry.id + '.snapshot');
          smoothTmpPath = join(root, entry.id + '.smooth.mp4');
          const signal = AbortSignal.any([entry.controller.signal, AbortSignal.timeout(120_000)]);
          const smoothResult = await transcodeSmoothVideo({
            sourcePath: opened.filePath,
            outputPath: smoothTmpPath,
            signal,
          });
          entry.controller.signal.throwIfAborted();
          await rename(smoothTmpPath, finalPath);
          smoothTmpPath = undefined;
          entry.ownedSmoothPath = finalPath;
          if (process.platform !== 'win32') await chmod(finalPath, 0o400);
          const smoothHandle = await open(finalPath, constants.O_RDONLY | O_NOFOLLOW_FLAG);
          try {
            entry.stamp = stamp(await smoothHandle.stat({ bigint: true }));
          } finally {
            await smoothHandle.close();
          }
          protectWindowsStateFile(finalPath);
          entry.file = {
            ...opened.record,
            mediaType: 'video/mp4',
            sizeBytes: smoothResult.sizeBytes,
            sha256: smoothResult.sha256,
          };
          entry.filePath = finalPath;
          entry.assertCurrent = opened.assertCurrent;
        } else {
          entry.file = opened.record;
          entry.filePath = opened.filePath;
          entry.stamp = opened.stamp;
          entry.assertCurrent = opened.assertCurrent;
        }
      } finally {
        await opened.handle.close();
      }
    } finally {
      if (smoothTmpPath) await rm(smoothTmpPath, { force: true }).catch(() => {});
      entry.done = true;
      this.preparing--;
      if (entry.error || entry.controller.signal.aborted) {
        await this.retire(entry);
      }
    }
  }

  async cancel(id: string, scope: string, threadId: string, sourceId: string): Promise<void> {
    const entry = this.entries.get(id.toLowerCase());
    if (this.closed) throw new RuntimeError(410, '视频读取已过期，请重新打开');
    if (!entry) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
        throw new RuntimeError(400, '视频读取标识无效');
      }
      if (this.entries.size >= 256) throw new RuntimeError(503, '视频准备繁忙，请稍后重试');
      const controller = new AbortController();
      controller.abort(new RuntimeError(410, '视频读取已取消'));
      this.entries.set(id.toLowerCase(), {
        id: id.toLowerCase(),
        scope,
        threadId,
        sourceId,
        quality: 'original',
        expires: Date.now() + lifetime,
        controller,
        work: Promise.resolve(),
        done: true,
        active: 0,
        reads: new Set(),
      });
      throw new RuntimeError(410, '视频读取已过期，请重新打开');
    }
    if (entry.scope !== scope || entry.threadId !== threadId || entry.sourceId !== sourceId) {
      throw new RuntimeError(403, '视频读取不属于当前目标或资源');
    }
    entry.controller.abort(new RuntimeError(410, '视频读取已取消'));
    await entry.work;
    await Promise.allSettled([...entry.reads]);
    await this.retire(entry);
  }

  serve(
    request: IncomingMessage,
    response: ServerResponse,
    id: string,
    scope: string,
    threadId: string,
    sourceId: string,
    assertTarget: () => void,
  ): Promise<void> {
    const work = this.read(request, response, id, scope, threadId, sourceId, assertTarget);
    this.inFlight.add(work);
    const entry = this.entries.get(id.toLowerCase());
    entry?.reads.add(work);
    void work.finally(() => this.inFlight.delete(work)).catch(() => {});
    void work.finally(() => entry?.reads.delete(work)).catch(() => {});
    return work;
  }

  private async read(
    request: IncomingMessage,
    response: ServerResponse,
    id: string,
    scope: string,
    threadId: string,
    sourceId: string,
    assertTarget: () => void,
  ): Promise<void> {
    const entry = this.entry(id, scope, threadId, sourceId);
    if (!entry.file || !entry.filePath || !entry.assertCurrent) {
      throw new RuntimeError(409, '视频仍在准备，请查询同一读取标识');
    }
    if ([...this.entries.values()].reduce((sum, value) => sum + value.active, 0) >= 8) {
      throw new RuntimeError(503, '视频读取繁忙，请稍后重试');
    }
    entry.active++;
    let descriptor: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const file = entry.file;
      const etag = `"${file.sha256}"`;
      if (request.headers['if-range'] !== undefined) {
        throw new RuntimeError(400, '固定版本视频读取只接受 If-Match');
      }
      if (!request.headers['if-match']) {
        throw new RuntimeError(428, '视频读取必须指定固定版本');
      }
      if (request.headers['if-match'] !== etag) {
        throw new RuntimeError(412, '视频版本不匹配，请重新打开');
      }
      await entry.assertCurrent();
      entry.controller.signal.throwIfAborted();
      let range;
      try {
        range =
          request.method === 'HEAD'
            ? null
            : attachmentReadRange(request.headers.range, file.sizeBytes);
      } catch (error) {
        if (!(error instanceof AttachmentRangeError)) throw error;
        if (error.status === 416) response.setHeader('Content-Range', `bytes */${file.sizeBytes}`);
        throw new RuntimeError(error.status, error.message);
      }
      descriptor = await open(entry.filePath, constants.O_RDONLY | O_NOFOLLOW_FLAG);
      if (stamp(await descriptor.stat({ bigint: true })) !== entry.stamp) {
        throw new RuntimeError(409, '视频源文件已变化，请重新打开');
      }
      entry.controller.signal.throwIfAborted();
      assertTarget();
      response.writeHead(range ? 206 : 200, {
        'Content-Type': file.mediaType,
        'Content-Length': range ? range.end - range.start + 1 : file.sizeBytes,
        ...(range
          ? { 'Content-Range': `bytes ${range.start}-${range.end}/${file.sizeBytes}` }
          : {}),
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (!range) {
        response.end();
        return;
      }
      const targetGuard = new Transform({
        highWaterMark: ATTACHMENT_READ_CHUNK_BYTES,
        transform(bytes, _encoding, done) {
          try {
            assertTarget();
            done(null, bytes);
          } catch (error) {
            done(error as Error);
          }
        },
      });
      await pipeline(
        descriptor.createReadStream({
          start: range.start,
          end: range.end,
          autoClose: false,
          highWaterMark: ATTACHMENT_READ_CHUNK_BYTES,
        }),
        targetGuard,
        response,
        { signal: entry.controller.signal },
      );
    } finally {
      try {
        await descriptor?.close();
      } finally {
        entry.active--;
        if (entry.controller.signal.aborted || this.closed) {
          await this.retire(entry);
        }
      }
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.timer);
    for (const entry of this.entries.values()) {
      entry.controller.abort();
    }
    this.closing = (async () => {
      await Promise.allSettled([...this.entries.values()].map((entry) => entry.work));
      await Promise.allSettled([...this.inFlight]);
      for (const entry of this.entries.values()) {
        await this.retire(entry);
      }
      if (this.smoothDirectory) {
        const dir = await this.smoothDirectory;
        if (!(await lstat(dir)).isSymbolicLink() && (await realpath(dir)) === dir) {
          await rm(dir, { recursive: true }).catch(() => {});
        }
      }
    })();
    return this.closing;
  }
}
