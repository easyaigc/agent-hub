import { createHash } from 'node:crypto';
import { beginCpuStage } from '@codex-manage/codex-adapter';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { gzip } from 'node:zlib';

const compress = promisify(gzip);
const compressSnapshot = (bytes: Buffer) => compress(bytes, { level: 1 });
const compressionBudgetMs = 250;
let stalledCompressions = 0;

function encodingPreferences(header: string | undefined) {
  const weights = new Map<string, number>();
  for (const entry of header?.split(',') ?? []) {
    const [coding, ...parameters] = entry.trim().toLowerCase().split(';');
    const name = coding?.trim();
    const quality = parameters.find((parameter) => parameter.trim().startsWith('q='));
    const value = quality === undefined ? 1 : Number(quality.trim().slice(2));
    const weight = Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0;
    if (name) weights.set(name, weight);
  }
  return {
    gzip: (weights.get('gzip') ?? weights.get('*') ?? 0) > 0,
    identity: (weights.get('identity') ?? weights.get('*') ?? 1) > 0,
  };
}

async function optionalCompression(bytes: Buffer, compressBytes: typeof compressSnapshot) {
  if (stalledCompressions) return undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const encoded = Promise.resolve()
    .then(() => compressBytes(bytes))
    .catch(() => undefined)
    .finally(() => {
      if (timedOut) stalledCompressions--;
      clearTimeout(timer);
    });
  const budget = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      stalledCompressions++;
      resolve(undefined);
    }, compressionBudgetMs);
    timer.unref();
  });
  return Promise.race([encoded, budget]);
}

function requiredCompression(bytes: Buffer, response: ServerResponse): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./read-json-gzip-worker.js', import.meta.url), {
      workerData: bytes,
    });
    const interrupted = () => {
      void worker.terminate().catch(() => {});
      resolve(undefined);
    };
    response.once('close', interrupted);
    worker.once('message', (value: Uint8Array) => {
      resolve(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    });
    worker.once('error', reject);
    worker.once('exit', () => {
      response.off('close', interrupted);
      reject(Error('Gzip worker exited before returning the snapshot'));
    });
  });
}

export interface SendReadJSONOptions {
  compressBytes?: typeof compressSnapshot;
  /** Opt-in post-projection weak ETag (RFC 9111 private, no-cache) for selected read-only GETs. */
  conditionalEtag?: boolean;
}

/** Compress authenticated read snapshots off the event loop; wire JSON stays unchanged. */
export async function sendReadJSON(
  request: IncomingMessage,
  response: ServerResponse,
  value: unknown,
  compressOrOptions: typeof compressSnapshot | SendReadJSONOptions = compressSnapshot,
): Promise<void> {
  const compressBytes =
    typeof compressOrOptions === 'function'
      ? compressOrOptions
      : (compressOrOptions.compressBytes ?? compressSnapshot);
  const conditionalEtag =
    typeof compressOrOptions === 'function' ? false : Boolean(compressOrOptions.conditionalEtag);
  if (response.destroyed) return;
  const { gzip: supportsGzip, identity } = encodingPreferences(request.headers['accept-encoding']);
  if (!supportsGzip && !identity) {
    response.writeHead(406, { 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' });
    response.end();
    return;
  }
  const end = beginCpuStage('http.read.serialize');
  let bytes: Buffer;
  try {
    bytes = Buffer.from(JSON.stringify(value));
  } finally {
    end?.();
  }
  const wantsEtag =
    conditionalEtag &&
    (request.headers['if-none-match'] !== undefined || request.headers['x-agent-hub-etag'] === '1');
  let etag: string | undefined;
  if (wantsEtag) {
    const digest = createHash('sha256')
      .update(bytes)
      .digest()
      .subarray(0, 16)
      .toString('base64url');
    etag = `W/"${digest}"`;
    const ifNoneMatch = request.headers['if-none-match'];
    const candidates = (Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : (ifNoneMatch ?? ''))
      .split(',')
      .map((item) => item.trim());
    if (candidates.includes(etag) || candidates.includes(`"${digest}"`)) {
      response.writeHead(304, {
        'Cache-Control': 'private, no-cache',
        ETag: etag,
        'X-Content-Type-Options': 'nosniff',
        Vary: 'Accept-Encoding, Authorization',
      });
      response.end();
      return;
    }
  }
  let encoding: string | undefined;
  if (supportsGzip && (bytes.length >= 1024 || !identity)) {
    // A blocked optional encoder must not withhold or truncate the read snapshot.
    const compressed = await (identity
      ? optionalCompression(bytes, compressBytes)
      : requiredCompression(bytes, response));
    if (response.destroyed) return;
    if (compressed && (!identity || compressed.length < bytes.length)) {
      bytes = compressed;
      encoding = 'gzip';
    }
  }
  if (response.destroyed) return;
  response.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
    'Cache-Control': etag ? 'private, no-cache' : 'no-store',
    ...(etag ? { ETag: etag } : {}),
    'X-Content-Type-Options': 'nosniff',
    Vary: etag ? 'Accept-Encoding, Authorization' : 'Accept-Encoding',
    ...(encoding ? { 'Content-Encoding': encoding } : {}),
  });
  response.end(bytes);
}
