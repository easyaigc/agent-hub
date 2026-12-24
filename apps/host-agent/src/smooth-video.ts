import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { RuntimeError } from '@codex-manage/codex-adapter';

const STANDARD_FFMPEG_PATHS = [
  'ffmpeg',
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
];

let cachedProbeKey: string | undefined;
let cachedFfmpegPath: string | null = null;

function canRunFfmpeg(candidate: string): boolean {
  try {
    execFileSync(candidate, ['-version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves an executable `ffmpeg` binary for smooth preview transcoding.
 * Returns `null` when smooth preview is disabled or `ffmpeg` is unavailable.
 */
export function resolveSmoothFfmpegPath(): string | null {
  if (process.env.HOST_AGENT_ATTACHMENT_SMOOTH_PREVIEW === '0') {
    return null;
  }
  const explicit = process.env.HOST_AGENT_FFMPEG?.trim() ?? '';
  const probeKey = `${process.env.HOST_AGENT_ATTACHMENT_SMOOTH_PREVIEW ?? ''}\0${explicit}\0${process.env.PATH ?? ''}`;
  if (cachedProbeKey === probeKey) {
    return cachedFfmpegPath;
  }
  let resolved: string | null = null;
  if (explicit) {
    resolved = canRunFfmpeg(explicit) ? explicit : null;
  } else {
    for (const candidate of STANDARD_FFMPEG_PATHS) {
      if (canRunFfmpeg(candidate)) {
        resolved = candidate;
        break;
      }
    }
  }
  cachedProbeKey = probeKey;
  cachedFfmpegPath = resolved;
  return resolved;
}

/**
 * Transcodes a verified private source video into a low-bitrate fast-start H.264/AAC MP4
 * for weak-network mobile smooth preview. Never reads from mutable external paths directly.
 */
export async function transcodeSmoothVideo(options: {
  sourcePath: string;
  outputPath: string;
  signal: AbortSignal;
}): Promise<{ sizeBytes: number; sha256: string }> {
  const ffmpeg = resolveSmoothFfmpegPath();
  if (!ffmpeg) {
    throw new RuntimeError(501, '此电脑未安装视频转码组件，暂不支持流畅预览');
  }
  options.signal.throwIfAborted();

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-i',
    options.sourcePath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-vf',
    "scale='if(gte(iw,ih),min(854,iw),-2)':'if(gte(iw,ih),-2,min(854,ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2",
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '29',
    '-maxrate',
    '520k',
    '-bufsize',
    '900k',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-keyint_min',
    '30',
    '-sc_threshold',
    '0',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-ac',
    '2',
    '-f',
    'mp4',
    '-movflags',
    '+faststart',
    options.outputPath,
  ];

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });

      const onAbort = () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore kill errors if process already exited.
        }
        rejectPromise(options.signal.reason ?? new RuntimeError(410, '视频读取已取消'));
      };
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });

      child.on('error', (error) => {
        options.signal.removeEventListener('abort', onAbort);
        rejectPromise(new RuntimeError(500, `流畅视频转码失败: ${error.message}`));
      });

      child.on('close', (code) => {
        options.signal.removeEventListener('abort', onAbort);
        if (options.signal.aborted) {
          rejectPromise(options.signal.reason ?? new RuntimeError(410, '视频读取已取消'));
          return;
        }
        if (code !== 0) {
          const detail = stderr.trim().split('\n').pop()?.trim();
          rejectPromise(
            new RuntimeError(
              422,
              detail ? `视频暂不支持流畅转码（${detail.slice(0, 120)}）` : '视频暂不支持流畅转码',
            ),
          );
          return;
        }
        resolvePromise();
      });
    });

    options.signal.throwIfAborted();
    const info = await stat(options.outputPath);
    if (!info.isFile() || info.size <= 0) {
      throw new RuntimeError(500, '流畅视频生成结果无效');
    }
    const sha256 = await new Promise<string>((resolveHash, rejectHash) => {
      const hash = createHash('sha256');
      const stream = createReadStream(options.outputPath);
      const onAbort = () => {
        stream.destroy();
        rejectHash(options.signal.reason ?? new RuntimeError(410, '视频读取已取消'));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', (error) => {
        options.signal.removeEventListener('abort', onAbort);
        rejectHash(error);
      });
      stream.on('end', () => {
        options.signal.removeEventListener('abort', onAbort);
        resolveHash(hash.digest('hex'));
      });
    });
    return { sizeBytes: info.size, sha256 };
  } catch (error) {
    await rm(options.outputPath, { force: true }).catch(() => {});
    throw error;
  }
}
