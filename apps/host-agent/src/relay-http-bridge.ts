import { EventEmitter } from 'node:events';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import { Readable, Writable } from 'node:stream';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import {
  RELAY_FRAME_FLAGS,
  RELAY_INNER_FRAME_TYPE,
  RELAY_MAX_INNER_PAYLOAD_BYTES,
  RELAY_STREAM_WINDOW_BYTES,
  type RelayAbortReason,
  type RelayInnerFrame,
  type RelayRouteBodyPolicy,
} from '@codex-manage/protocol';

const gzipAsync = promisify(zlib.gzip);
export const HOST_SUPPORTS_ZSTD =
  typeof zlib.zstdCompress === 'function' && typeof zlib.createZstdDecompress === 'function';
const zstdCompressAsync = HOST_SUPPORTS_ZSTD ? promisify(zlib.zstdCompress) : null;
const RESPONSE_COMPRESSION_BUDGET_MS = 250;

const INCOMPRESSIBLE_MEDIA_PREFIXES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'video/',
  'audio/',
  'application/zip',
  'application/gzip',
  'application/zstd',
  'application/pdf',
  'application/octet-stream',
];

export function isCompressibleContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const lower = contentType.toLowerCase();
  if (INCOMPRESSIBLE_MEDIA_PREFIXES.some((prefix) => lower.startsWith(prefix))) return false;
  return (
    lower.includes('application/json') ||
    lower.startsWith('text/') ||
    lower.includes('+json') ||
    lower.includes('javascript')
  );
}

export interface StreamCreditSink {
  sendFrame: (frame: RelayInnerFrame) => void;
  consumeSendWindow: (streamId: number, uncompressedBytes: number, onReady: () => void) => void;
  refundRecvWindow: (streamId: number, bytes: number, sessionOnly: boolean) => void;
  abortStream: (streamId: number, reason: RelayAbortReason) => void;
}

class IsolatedVirtualSocket extends EventEmitter {
  remoteAddress = '127.0.0.1';
  destroyed = false;
  private readonly onDestroy: () => void;

  constructor(onDestroy: () => void) {
    super();
    this.onDestroy = onDestroy;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.onDestroy();
    this.emit('close', false);
    return this;
  }

  setTimeout(_ms: number, _cb?: () => void): this {
    return this;
  }
}

/**
 * Full streaming virtual IncomingMessage for Relay/P2P requests.
 * Implements `complete`, `setTimeout`, isolated per-stream `socket`, streaming decompression-bomb caps,
 * and single-shot session credit settlement on abort/cancel.
 */
export class RelayStreamIncomingMessage extends Readable {
  readonly streamId: number;
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly httpVersion = '1.1';
  readonly httpVersionMajor = 1;
  readonly httpVersionMinor = 1;
  readonly socket: IsolatedVirtualSocket;
  complete = false;
  aborted = false;

  private readonly bodyPolicy: RelayRouteBodyPolicy;
  private readonly sink: StreamCreditSink;
  private readonly onCleanup: () => void;
  private decompressor:
    ReturnType<typeof zlib.createGunzip> | ReturnType<typeof zlib.createZstdDecompress> | null =
    null;
  private decompressedTotal = 0;
  private unconsumedBytes = 0;
  private settled = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private idleTimeoutMs = 0;
  private idleCallback: (() => void) | undefined;
  private endedFromPeer = false;

  constructor(options: {
    streamId: number;
    method: string;
    url: string;
    headers: Record<string, string>;
    endStream: boolean;
    bodyPolicy: RelayRouteBodyPolicy;
    sink: StreamCreditSink;
    onCleanup: () => void;
  }) {
    super({ highWaterMark: RELAY_STREAM_WINDOW_BYTES });
    this.streamId = options.streamId;
    this.method = options.method.toUpperCase();
    this.url = options.url;
    // Strip Accept-Encoding so runtime-server/read-json.ts does not double-compress inside the tunnel.
    const normalizedHeaders: IncomingHttpHeaders = {};
    for (const [k, v] of Object.entries(options.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'accept-encoding') continue;
      normalizedHeaders[lower] = v;
    }
    this.headers = normalizedHeaders;
    this.bodyPolicy = options.bodyPolicy;
    this.sink = options.sink;
    this.onCleanup = options.onCleanup;
    this.socket = new IsolatedVirtualSocket(() => {
      this.abortFromLocal('REVOKED');
    });

    if (options.endStream) {
      this.endedFromPeer = true;
      this.complete = true;
      this.push(null);
    }
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.idleTimeoutMs > 0 && !this.settled && !this.complete) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        this.idleCallback?.();
        this.emit('timeout');
      }, this.idleTimeoutMs);
      this.idleTimer.unref();
    }
  }

  setTimeout(msecs: number, callback?: () => void): this {
    this.idleTimeoutMs = msecs;
    this.idleCallback = callback;
    this.touchIdleTimer();
    return this;
  }

  private settleSessionCreditOnce(): void {
    if (this.settled) return;
    this.settled = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.decompressor) {
      try {
        this.decompressor.destroy();
      } catch {
        /* ignore */
      }
      this.decompressor = null;
    }
    if (this.unconsumedBytes > 0) {
      const refund = this.unconsumedBytes;
      this.unconsumedBytes = 0;
      // Single-shot refund of unconsumed bytes to session window (streamId = 0).
      this.sink.refundRecvWindow(this.streamId, refund, true);
    }
    this.onCleanup();
  }

  override _read(_size: number): void {
    // Credit refunds occur as chunks are read by downstream consumers via emit('data') / push tracking.
  }

  private pushUncompressedChunk(chunk: Buffer): boolean {
    this.decompressedTotal += chunk.byteLength;
    if (
      this.bodyPolicy.maxDecompressedBytes !== null &&
      this.decompressedTotal > this.bodyPolicy.maxDecompressedBytes
    ) {
      this.abortFromLocal('BODY_TOO_LARGE');
      return false;
    }
    this.unconsumedBytes += chunk.byteLength;
    const ok = this.push(chunk);
    // Downstream buffered; refund immediately if flowing, or track until consumed.
    if (ok && this.unconsumedBytes > 0) {
      const refund = this.unconsumedBytes;
      this.unconsumedBytes = 0;
      this.sink.refundRecvWindow(this.streamId, refund, false);
    }
    return true;
  }

  pushPeerBodyFrame(payload: Uint8Array, flags: number): void {
    const isEnd = (flags & RELAY_FRAME_FLAGS.END_STREAM) !== 0;
    const isGzip = (flags & RELAY_FRAME_FLAGS.COMPRESSED_GZIP) !== 0;
    const isZstd = (flags & RELAY_FRAME_FLAGS.COMPRESSED_ZSTD) !== 0;

    if (this.settled || this.endedFromPeer) {
      // Late frame after stream close/abort: settle session credit immediately so session window never leaks.
      if (payload.byteLength > 0) {
        this.sink.refundRecvWindow(this.streamId, payload.byteLength, true);
      }
      return;
    }
    this.touchIdleTimer();

    if ((isGzip || isZstd) && !this.bodyPolicy.allowCompression) {
      this.abortFromLocal('PROTOCOL_ERROR');
      return;
    }

    const buf = Buffer.from(payload);
    if (isGzip || isZstd) {
      if (!this.decompressor) {
        if (isZstd && !HOST_SUPPORTS_ZSTD) {
          this.abortFromLocal('PROTOCOL_ERROR');
          return;
        }
        this.decompressor = isZstd ? zlib.createZstdDecompress() : zlib.createGunzip();
        this.decompressor.on('data', (chunk: Buffer) => {
          if (this.settled) return;
          this.pushUncompressedChunk(chunk);
        });
        this.decompressor.on('error', () => {
          this.abortFromLocal('PROTOCOL_ERROR');
        });
        this.decompressor.on('end', () => {
          if (this.settled) return;
          this.endedFromPeer = true;
          this.complete = true;
          if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
          }
          this.push(null);
        });
      }
      if (buf.byteLength > 0) this.decompressor.write(buf);
      if (isEnd) this.decompressor.end();
      return;
    }

    if (buf.byteLength > 0 && !this.pushUncompressedChunk(buf)) {
      return;
    }
    if (isEnd) {
      this.endedFromPeer = true;
      this.complete = true;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
      }
      this.push(null);
    }
  }

  abortFromPeer(_reason: RelayAbortReason): void {
    if (this.settled) return;
    this.aborted = true;
    this.settleSessionCreditOnce();
    this.emit('aborted');
    if (!this.destroyed) {
      this.destroy();
    }
  }

  abortFromLocal(reason: RelayAbortReason): void {
    if (this.settled) return;
    this.aborted = true;
    this.sink.abortStream(this.streamId, reason);
    this.settleSessionCreditOnce();
    this.emit('aborted');
    if (!this.destroyed) {
      this.destroy(Object.assign(new Error(reason), { code: reason }));
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.settleSessionCreditOnce();
    callback(error);
  }
}

/**
 * Full streaming virtual ServerResponse for Relay/P2P responses.
 * Supports `writeHead`, `setHeader`, streaming backpressure via `STREAM_WINDOW`,
 * optional safe body compression (never compresses headers), and idempotent cleanup.
 */
export class RelayStreamServerResponse extends Writable {
  readonly streamId: number;
  statusCode = 200;
  statusMessage = 'OK';
  headersSent = false;

  private readonly headerMap = new Map<string, { name: string; value: string | string[] }>();
  private readonly sink: StreamCreditSink;
  private readonly negotiatedEncoding: 'zstd' | 'gzip' | 'identity';
  private readonly onCleanup: () => void;
  private cleanedUp = false;
  private headFlushed = false;
  private bufferedForSmallCompression: Buffer[] | null = null;
  private bufferedBytes = 0;

  constructor(options: {
    streamId: number;
    sink: StreamCreditSink;
    negotiatedEncoding: 'zstd' | 'gzip' | 'identity';
    onCleanup: () => void;
  }) {
    super({ highWaterMark: RELAY_STREAM_WINDOW_BYTES });
    this.streamId = options.streamId;
    this.sink = options.sink;
    this.negotiatedEncoding = options.negotiatedEncoding;
    this.onCleanup = options.onCleanup;
  }

  setHeader(name: string, value: number | string | readonly string[]): this {
    if (this.headersSent) return this;
    const normalized = Array.isArray(value) ? value.map(String) : String(value);
    this.headerMap.set(name.toLowerCase(), { name: name.toLowerCase(), value: normalized });
    return this;
  }

  getHeader(name: string): string | string[] | undefined {
    return this.headerMap.get(name.toLowerCase())?.value;
  }

  hasHeader(name: string): boolean {
    return this.headerMap.has(name.toLowerCase());
  }

  removeHeader(name: string): void {
    if (this.headersSent) return;
    this.headerMap.delete(name.toLowerCase());
  }

  writeHead(
    statusCode: number,
    statusMessageOrHeaders?: string | OutgoingHttpHeaders,
    maybeHeaders?: OutgoingHttpHeaders,
  ): this {
    if (this.headersSent) return this;
    this.statusCode = statusCode;
    const headers =
      typeof statusMessageOrHeaders === 'string'
        ? ((this.statusMessage = statusMessageOrHeaders), maybeHeaders)
        : statusMessageOrHeaders;
    if (headers) {
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined) this.setHeader(k, v as string | number | readonly string[]);
      }
    }
    this.headersSent = true;
    return this;
  }

  flushHeaders(): void {
    this.ensureHeadSent(false);
  }

  private serializedHeaders(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [lower, entry] of this.headerMap) {
      if (lower === 'content-encoding' || lower === 'content-length') continue;
      out[lower] = Array.isArray(entry.value) ? entry.value.join(', ') : entry.value;
    }
    return out;
  }

  private ensureHeadSent(endStream: boolean): void {
    if (this.headFlushed) return;
    this.headFlushed = true;
    this.headersSent = true;
    const headJson = Buffer.from(
      JSON.stringify({
        statusCode: this.statusCode,
        headers: this.serializedHeaders(),
      }),
      'utf8',
    );
    this.sink.sendFrame({
      frameType: RELAY_INNER_FRAME_TYPE.HTTP_RES_HEAD,
      flags: endStream ? RELAY_FRAME_FLAGS.END_STREAM : RELAY_FRAME_FLAGS.NONE,
      streamId: this.streamId,
      payload: headJson,
    });
  }

  private sendBodyChunks(
    rawBytes: Buffer,
    _uncompressedLen: number,
    flags: number,
    done: (err?: Error | null) => void,
  ): void {
    if (this.destroyed || this.cleanedUp) {
      done();
      return;
    }
    const isEnd = (flags & RELAY_FRAME_FLAGS.END_STREAM) !== 0;
    const baseFlags = flags & ~RELAY_FRAME_FLAGS.END_STREAM;
    if (rawBytes.byteLength === 0) {
      if (isEnd) {
        this.sink.sendFrame({
          frameType: RELAY_INNER_FRAME_TYPE.HTTP_RES_BODY,
          flags: RELAY_FRAME_FLAGS.END_STREAM,
          streamId: this.streamId,
          payload: new Uint8Array(0),
        });
      }
      done();
      return;
    }
    let offset = 0;
    const sendNext = () => {
      if (this.destroyed || this.cleanedUp) {
        done();
        return;
      }
      const chunkLen = Math.min(RELAY_MAX_INNER_PAYLOAD_BYTES, rawBytes.byteLength - offset);
      const isLast = offset + chunkLen >= rawBytes.byteLength;
      const chunk = rawBytes.subarray(offset, offset + chunkLen);
      offset += chunkLen;

      // Charge exact wire payload bytes (<= 65519 B < 256 KiB stream window) to match
      // peer STREAM_WINDOW refunds 1:1 and prevent deadlock on high-ratio compressed payloads.
      this.sink.consumeSendWindow(this.streamId, chunkLen, () => {
        if (this.destroyed || this.cleanedUp) {
          done();
          return;
        }
        this.sink.sendFrame({
          frameType: RELAY_INNER_FRAME_TYPE.HTTP_RES_BODY,
          flags: isLast && isEnd ? baseFlags | RELAY_FRAME_FLAGS.END_STREAM : baseFlags,
          streamId: this.streamId,
          payload: chunk,
        });
        if (isLast) done();
        else sendNext();
      });
    };
    sendNext();
  }

  private async compressWithBudget(bytes: Buffer): Promise<{ bytes: Buffer; flag: number } | null> {
    if (this.negotiatedEncoding === 'identity' || bytes.byteLength < 512) return null;
    const contentType = this.getHeader('content-type');
    const ctStr = Array.isArray(contentType) ? contentType[0] : contentType;
    if (!isCompressibleContentType(ctStr)) return null;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const job =
      this.negotiatedEncoding === 'zstd' && zstdCompressAsync
        ? zstdCompressAsync(bytes).then(
            (out) => ({ bytes: out, flag: RELAY_FRAME_FLAGS.COMPRESSED_ZSTD }),
            () => null,
          )
        : gzipAsync(bytes, { level: 6 }).then(
            (out) => ({ bytes: out, flag: RELAY_FRAME_FLAGS.COMPRESSED_GZIP }),
            () => null,
          );
    const budget = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), RESPONSE_COMPRESSION_BUDGET_MS);
      timer.unref();
    });
    const res = await Promise.race([job, budget]);
    if (timer) clearTimeout(timer);
    if (!res || res.bytes.byteLength >= bytes.byteLength) return null;
    return res;
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.destroyed || this.cleanedUp) {
      callback();
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    const contentType = this.getHeader('content-type');
    const ctStr = Array.isArray(contentType) ? contentType[0] : contentType;

    // Buffer modest compressible JSON/text responses up to 1 MiB to compress cleanly in one pass;
    // larger responses or binary streams flush immediately with true backpressure.
    if (
      !this.headFlushed &&
      this.negotiatedEncoding !== 'identity' &&
      isCompressibleContentType(ctStr) &&
      this.bufferedBytes + buf.byteLength <= 1024 * 1024
    ) {
      if (!this.bufferedForSmallCompression) this.bufferedForSmallCompression = [];
      this.bufferedForSmallCompression.push(buf);
      this.bufferedBytes += buf.byteLength;
      callback();
      return;
    }

    this.ensureHeadSent(false);
    if (this.bufferedForSmallCompression) {
      const prior = Buffer.concat(this.bufferedForSmallCompression);
      this.bufferedForSmallCompression = null;
      this.bufferedBytes = 0;
      const combined = Buffer.concat([prior, buf]);
      this.sendBodyChunks(combined, combined.byteLength, RELAY_FRAME_FLAGS.NONE, callback);
      return;
    }
    this.sendBodyChunks(buf, buf.byteLength, RELAY_FRAME_FLAGS.NONE, callback);
  }

  override _final(callback: (error?: Error | null) => void): void {
    if (this.destroyed || this.cleanedUp) {
      callback();
      return;
    }
    if (this.bufferedForSmallCompression) {
      const plain = Buffer.concat(this.bufferedForSmallCompression);
      this.bufferedForSmallCompression = null;
      this.bufferedBytes = 0;
      this.ensureHeadSent(false);
      void this.compressWithBudget(plain).then((compressed) => {
        if (this.destroyed || this.cleanedUp) {
          callback();
          return;
        }
        const payload = compressed ? compressed.bytes : plain;
        const flag = compressed ? compressed.flag : RELAY_FRAME_FLAGS.NONE;
        this.sendBodyChunks(
          payload,
          plain.byteLength,
          flag | RELAY_FRAME_FLAGS.END_STREAM,
          (err) => {
            this.cleanupOnce();
            callback(err);
          },
        );
      });
      return;
    }

    if (!this.headFlushed) {
      this.ensureHeadSent(true);
      this.cleanupOnce();
      callback();
      return;
    }

    this.sendBodyChunks(Buffer.alloc(0), 0, RELAY_FRAME_FLAGS.END_STREAM, (err) => {
      this.cleanupOnce();
      callback(err);
    });
  }

  abortFromPeer(): void {
    if (this.cleanedUp) return;
    this.cleanupOnce();
    if (!this.destroyed) {
      this.destroy();
    }
  }

  private cleanupOnce(): void {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    this.onCleanup();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.cleanupOnce();
    callback(error);
  }
}

export function asNodeHttpPair(
  req: RelayStreamIncomingMessage,
  res: RelayStreamServerResponse,
): { request: IncomingMessage; response: ServerResponse } {
  return {
    request: req as unknown as IncomingMessage,
    response: res as unknown as ServerResponse,
  };
}
