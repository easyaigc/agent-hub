import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import { WebSocket, type RawData } from 'ws';
import {
  decodeUtf8Strict,
  interfaceDiscoveryNetworks,
  machineRuntimeTargetKey,
  normalizeCanonicalPath,
  parseRelayHostDescriptor,
  parseRelayHostPresence,
  parseRelayMachineTarget,
  RELAY_FRAME_FLAGS,
  RELAY_INNER_FRAME_TYPE,
  RELAY_MAX_INNER_PAYLOAD_BYTES,
  RELAY_MAX_RESPONSE_JSON_BYTES,
  RELAY_SESSION_WINDOW_BYTES,
  RELAY_STREAM_WINDOW_BYTES,
  relayOriginToWsUrl,
  relayRouteRequestBodyPolicy,
  stripRelayMachineTarget,
  type RelayHostDescriptor,
  type RelayHostPresence,
  type RelayInnerFrame,
  type RelayMachineTarget,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  computeX25519SharedSecret,
  deriveRelayRoomKeys,
  deriveRelayTunnelKeys,
  extractLeafCertificateFingerprintHex,
  generateEphemeralX25519,
  RelayAeadChannel,
  signRoomAdmission,
  verifyMacEqual,
  verifyWithHostCertPem,
  type DerivedRelayRoomKeys,
} from './relay-crypto.js';
import type { ResolvedNetworkConfig } from './network-config.js';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const HAS_NATIVE_ZSTD =
  typeof zlib.zstdCompress === 'function' && typeof zlib.zstdDecompress === 'function';
const zstdCompressAsync = HAS_NATIVE_ZSTD ? promisify(zlib.zstdCompress) : null;
const zstdDecompressAsync = HAS_NATIVE_ZSTD ? promisify(zlib.zstdDecompress) : null;

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function decodeB64Url(value: unknown, expectedBytes?: number): Buffer | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const buf = Buffer.from(value, 'base64url');
  if (expectedBytes !== undefined && buf.byteLength !== expectedBytes) return null;
  return buf;
}

export interface RelayHttpRequestOptions {
  method: 'GET' | 'POST' | 'HEAD' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  allowConditionalCache?: boolean;
  cacheScopeKey?: string;
  signal?: AbortSignal;
}

export interface RelayHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
  bodyText: string;
  fromCache304: boolean;
  dispatched: boolean;
}

interface PendingClientStream {
  streamId: number;
  dispatched: boolean;
  sendWindow: number;
  statusCode: number | null;
  headers: Record<string, string>;
  bodyChunks: Buffer[];
  totalCompressedBytes: number;
  compressionFlag: number;
  unconsumedBytes: number;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
  resolve: (res: RelayHttpResponse) => void;
  reject: (err: Error) => void;
}

interface CachedEtagEntry {
  etag: string;
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

/**
 * End-to-end encrypted Relay tunnel client (implements handshake, bidirectional Finished MAC,
 * optional TUNNEL_AUTH, multiplexed binary HTTP frames, uncompressed-byte windowing,
 * single-shot credit settlement on cancel, decompression-bomb caps, and strict pre-dispatch/dispatched boundary).
 */
export class RelayE2eeTunnelClient {
  readonly relayTunnelId16: Buffer;
  readonly relayTunnelIdHex: string;
  readonly hostCertPem: string;
  readonly hostFingerprint: string;
  readonly hostTarget: RelayMachineTarget;
  readonly negotiatedEncoding: 'zstd' | 'gzip' | 'identity';
  private readonly channel: RelayAeadChannel;
  private readonly sendBinary: (packet: Buffer) => void;
  private readonly sendCloseControl: (code: string) => void;
  private readonly streams = new Map<number, PendingClientStream>();
  private readonly etagCache = new Map<string, CachedEtagEntry>();
  private nextStreamId = 1;
  private sessionSendWindow = RELAY_SESSION_WINDOW_BYTES;
  private windowWaiters: { streamId: number; bytes: number; onReady: () => void }[] = [];
  private authResolver: {
    resolve: (res: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  } | null = null;
  private p2pSignalResolver: {
    resolve: (res: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  } | null = null;
  private closed = false;

  constructor(params: {
    relayTunnelId16: Buffer;
    hostCertPem: string;
    hostFingerprint: string;
    hostTarget: RelayMachineTarget;
    negotiatedEncoding: 'zstd' | 'gzip' | 'identity';
    channel: RelayAeadChannel;
    sendBinary: (packet: Buffer) => void;
    sendCloseControl: (code: string) => void;
  }) {
    this.relayTunnelId16 = params.relayTunnelId16;
    this.relayTunnelIdHex = params.relayTunnelId16.toString('hex');
    this.hostCertPem = params.hostCertPem;
    this.hostFingerprint = params.hostFingerprint;
    this.hostTarget = params.hostTarget;
    this.negotiatedEncoding = params.negotiatedEncoding;
    this.channel = params.channel;
    this.sendBinary = params.sendBinary;
    this.sendCloseControl = params.sendCloseControl;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  sendFinished(clientFinished32: Buffer): void {
    this.sendEncrypted({
      frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_FINISHED,
      flags: RELAY_FRAME_FLAGS.END_STREAM,
      streamId: 0,
      payload: Buffer.from(
        JSON.stringify({ clientFinished: clientFinished32.toString('base64url') }),
        'utf8',
      ),
    });
  }

  async authenticateDevice(
    deviceToken: string,
    target: RuntimeTarget,
    timeoutMs = 10_000,
  ): Promise<{
    publicKeySha256: string;
    grantType: string;
    allowedAgents: string[];
    expiresAt: string | null;
  }> {
    if (this.closed) {
      throw Object.assign(new Error('RELAY_TUNNEL_CLOSED'), { code: 'RELAY_TUNNEL_CLOSED' });
    }
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.authResolver) {
          this.authResolver = null;
          reject(Object.assign(new Error('TUNNEL_AUTH_TIMEOUT'), { code: 'TUNNEL_AUTH_TIMEOUT' }));
        }
      }, timeoutMs);
      timer.unref();
      this.authResolver = {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.sendEncrypted({
        frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: 0,
        payload: Buffer.from(
          JSON.stringify({ deviceToken, target: stripRelayMachineTarget(target) }),
          'utf8',
        ),
      });
    });

    if (result.ok !== true) {
      const code = typeof result.code === 'string' ? result.code : 'CREDENTIALS_REJECTED';
      throw Object.assign(new Error(code), { code });
    }
    return {
      publicKeySha256: String(result.publicKeySha256 ?? ''),
      grantType: String(result.grantType ?? 'permanent'),
      allowedAgents: Array.isArray(result.allowedAgents)
        ? result.allowedAgents.map(String)
        : ['codex', 'antigravity'],
      expiresAt: typeof result.expiresAt === 'string' ? result.expiresAt : null,
    };
  }

  async probeP2pSignal(timeoutMs = 5_000): Promise<Record<string, unknown>> {
    if (this.closed) {
      throw Object.assign(new Error('RELAY_TUNNEL_CLOSED'), { code: 'RELAY_TUNNEL_CLOSED' });
    }
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.p2pSignalResolver) {
          this.p2pSignalResolver = null;
          reject(Object.assign(new Error('P2P_SIGNAL_TIMEOUT'), { code: 'P2P_SIGNAL_TIMEOUT' }));
        }
      }, timeoutMs);
      timer.unref();
      this.p2pSignalResolver = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.sendEncrypted({
        frameType: RELAY_INNER_FRAME_TYPE.P2P_SIGNAL,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ kind: 'probe' }), 'utf8'),
      });
    });
  }

  clearConditionalCache(): void {
    this.etagCache.clear();
  }

  private sendEncrypted(frame: RelayInnerFrame): void {
    if (this.closed) {
      throw Object.assign(new Error('RELAY_TUNNEL_CLOSED'), { code: 'RELAY_TUNNEL_CLOSED' });
    }
    const packet = this.channel.encryptInnerFrame(frame);
    this.sendBinary(packet);
  }

  private flushWindowWaiters(): void {
    let progressed = true;
    while (progressed && this.windowWaiters.length > 0) {
      progressed = false;
      for (let i = 0; i < this.windowWaiters.length; i++) {
        const w = this.windowWaiters[i]!;
        const s = this.streams.get(w.streamId);
        if (!s || s.settled) {
          this.windowWaiters.splice(i, 1);
          i--;
          continue;
        }
        if (this.sessionSendWindow >= w.bytes && s.sendWindow >= w.bytes) {
          this.sessionSendWindow -= w.bytes;
          s.sendWindow -= w.bytes;
          this.windowWaiters.splice(i, 1);
          progressed = true;
          w.onReady();
          break;
        }
      }
    }
  }

  private consumeSendWindow(streamId: number, uncompressedBytes: number): Promise<void> {
    if (uncompressedBytes <= 0) return Promise.resolve();
    const s = this.streams.get(streamId);
    if (!s || s.settled) return Promise.reject(new Error('STREAM_CLOSED'));
    if (this.sessionSendWindow >= uncompressedBytes && s.sendWindow >= uncompressedBytes) {
      this.sessionSendWindow -= uncompressedBytes;
      s.sendWindow -= uncompressedBytes;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      if (this.closed || s.settled) {
        reject(new Error('STREAM_CLOSED'));
        return;
      }
      this.windowWaiters.push({ streamId, bytes: uncompressedBytes, onReady: resolve });
    });
  }

  private settleStreamCreditOnce(stream: PendingClientStream, sessionOnly: boolean): void {
    if (stream.unconsumedBytes > 0 && !this.closed) {
      const inc = Buffer.alloc(4);
      inc.writeUInt32BE(stream.unconsumedBytes, 0);
      stream.unconsumedBytes = 0;
      try {
        this.sendEncrypted({
          frameType: RELAY_INNER_FRAME_TYPE.STREAM_WINDOW,
          flags: RELAY_FRAME_FLAGS.NONE,
          streamId: 0,
          payload: inc,
        });
        if (!sessionOnly && !stream.settled) {
          this.sendEncrypted({
            frameType: RELAY_INNER_FRAME_TYPE.STREAM_WINDOW,
            flags: RELAY_FRAME_FLAGS.NONE,
            streamId: stream.streamId,
            payload: inc,
          });
        }
      } catch {
        /* tunnel closing */
      }
    }
  }

  abortStream(streamId: number, reason = 'CLIENT_ABORT'): void {
    const stream = this.streams.get(streamId);
    if (!stream || stream.settled) return;
    stream.settled = true;
    clearTimeout(stream.timer);
    this.streams.delete(streamId);
    this.settleStreamCreditOnce(stream, true);
    if (!this.closed) {
      try {
        this.sendEncrypted({
          frameType: RELAY_INNER_FRAME_TYPE.STREAM_ABORT,
          flags: RELAY_FRAME_FLAGS.END_STREAM,
          streamId,
          payload: Buffer.from(JSON.stringify({ reason }), 'utf8'),
        });
      } catch {
        /* ignore */
      }
    }
    const errCode = stream.dispatched ? 'OPERATION_OUTCOME_UNKNOWN' : reason;
    stream.reject(
      Object.assign(new Error(errCode), {
        code: errCode,
        dispatched: stream.dispatched,
      }),
    );
  }

  async request(options: RelayHttpRequestOptions): Promise<RelayHttpResponse> {
    if (this.closed) {
      throw Object.assign(new Error('RELAY_TUNNEL_CLOSED'), {
        code: 'RELAY_TUNNEL_CLOSED',
        dispatched: false,
      });
    }
    const method = options.method.toUpperCase();
    const { canonicalPath, search } = normalizeCanonicalPath(options.path);
    const bodyPolicy = relayRouteRequestBodyPolicy(method, canonicalPath);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      headers[k.toLowerCase()] = v;
    }

    let cacheKey: string | undefined;
    let cachedEntry: CachedEtagEntry | undefined;
    if (method === 'GET' && options.allowConditionalCache && options.cacheScopeKey) {
      cacheKey = `${method}|${canonicalPath}|${search}|${options.cacheScopeKey}|${this.negotiatedEncoding}`;
      cachedEntry = this.etagCache.get(cacheKey);
      headers['x-agent-hub-etag'] = '1';
      if (cachedEntry) {
        headers['if-none-match'] = cachedEntry.etag;
      }
    }

    const rawBody =
      options.body === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, 'utf8');

    let wireBody = rawBody;
    let bodyFlag: number = RELAY_FRAME_FLAGS.NONE;
    if (
      rawBody.byteLength >= 512 &&
      bodyPolicy.allowCompression &&
      this.negotiatedEncoding !== 'identity'
    ) {
      const compressed =
        this.negotiatedEncoding === 'zstd' && zstdCompressAsync
          ? await zstdCompressAsync(rawBody)
          : await gzipAsync(rawBody, { level: 6 });
      if (compressed.byteLength < rawBody.byteLength) {
        wireBody = compressed;
        bodyFlag =
          this.negotiatedEncoding === 'zstd' && zstdCompressAsync
            ? RELAY_FRAME_FLAGS.COMPRESSED_ZSTD
            : RELAY_FRAME_FLAGS.COMPRESSED_GZIP;
      }
    }

    if (options.signal?.aborted) {
      throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
    }
    const streamId = this.nextStreamId;
    this.nextStreamId += 2;
    const timeoutMs = options.timeoutMs ?? 20_000;

    return await new Promise<RelayHttpResponse>((resolve, reject) => {
      const onAbort = () => {
        this.abortStream(streamId, 'CLIENT_ABORT');
      };
      const cleanupAbort = () => {
        options.signal?.removeEventListener('abort', onAbort);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        this.abortStream(streamId, 'TIMEOUT');
      }, timeoutMs);
      timer.unref();

      const stream: PendingClientStream = {
        streamId,
        dispatched: false,
        sendWindow: RELAY_STREAM_WINDOW_BYTES,
        statusCode: null,
        headers: {},
        bodyChunks: [],
        totalCompressedBytes: 0,
        compressionFlag: 0,
        unconsumedBytes: 0,
        settled: false,
        timer,
        resolve: (res) => {
          cleanupAbort();
          if (cacheKey) {
            if (res.statusCode === 304 && cachedEntry) {
              resolve({
                statusCode: cachedEntry.statusCode,
                headers: cachedEntry.headers,
                body: cachedEntry.body,
                bodyText: cachedEntry.body.toString('utf8'),
                fromCache304: true,
                dispatched: res.dispatched,
              });
              return;
            }
            if (res.statusCode === 200 && res.headers.etag) {
              if (this.etagCache.size > 64) this.etagCache.clear();
              this.etagCache.set(cacheKey, {
                etag: res.headers.etag,
                statusCode: 200,
                headers: res.headers,
                body: res.body,
              });
            }
          }
          resolve(res);
        },
        reject: (err) => {
          cleanupAbort();
          reject(err);
        },
      };
      this.streams.set(streamId, stream);

      const headPayload = Buffer.from(
        JSON.stringify({ method, path: options.path, headers }),
        'utf8',
      );
      const hasBody = rawBody.byteLength > 0;
      try {
        // First irrevocable enqueue to the underlying AEAD send queue marks `dispatched = true`.
        stream.dispatched = true;
        this.sendEncrypted({
          frameType: RELAY_INNER_FRAME_TYPE.HTTP_REQ_HEAD,
          flags: hasBody ? RELAY_FRAME_FLAGS.NONE : RELAY_FRAME_FLAGS.END_STREAM,
          streamId,
          payload: headPayload,
        });
      } catch (err) {
        stream.settled = true;
        clearTimeout(timer);
        this.streams.delete(streamId);
        reject(
          Object.assign(err instanceof Error ? err : new Error('RELAY_SEND_FAILED'), {
            dispatched: false,
          }),
        );
        return;
      }

      if (!hasBody) return;

      void (async () => {
        let offset = 0;
        while (offset < wireBody.byteLength) {
          if (stream.settled || this.closed) return;
          const chunkLen = Math.min(RELAY_MAX_INNER_PAYLOAD_BYTES, wireBody.byteLength - offset);
          const isLast = offset + chunkLen >= wireBody.byteLength;
          const chunk = wireBody.subarray(offset, offset + chunkLen);
          offset += chunkLen;
          await this.consumeSendWindow(streamId, chunkLen);
          if (stream.settled || this.closed) return;
          this.sendEncrypted({
            frameType: RELAY_INNER_FRAME_TYPE.HTTP_REQ_BODY,
            flags: isLast ? bodyFlag | RELAY_FRAME_FLAGS.END_STREAM : bodyFlag,
            streamId,
            payload: chunk,
          });
        }
      })().catch((err) => {
        if (!stream.settled) {
          stream.settled = true;
          clearTimeout(timer);
          this.streams.delete(streamId);
          reject(
            Object.assign(err instanceof Error ? err : new Error('OPERATION_OUTCOME_UNKNOWN'), {
              code: stream.dispatched ? 'OPERATION_OUTCOME_UNKNOWN' : 'RELAY_SEND_FAILED',
              dispatched: stream.dispatched,
            }),
          );
        }
      });
    });
  }

  handleIncomingBinaryPacket(packet: Buffer): void {
    if (this.closed) return;
    let decoded;
    try {
      decoded = this.channel.decryptOuterPacket(packet);
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'RELAY_AEAD_AUTH_FAILED';
      this.close(code, true);
      return;
    }
    const { frame } = decoded;

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH && this.authResolver) {
      const resolver = this.authResolver;
      this.authResolver = null;
      try {
        resolver.resolve(JSON.parse(decodeUtf8Strict(frame.payload)) as Record<string, unknown>);
      } catch (err) {
        resolver.reject(err instanceof Error ? err : new Error('INVALID_TUNNEL_AUTH_REPLY'));
      }
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.P2P_SIGNAL && this.p2pSignalResolver) {
      const resolver = this.p2pSignalResolver;
      this.p2pSignalResolver = null;
      try {
        resolver.resolve(JSON.parse(decodeUtf8Strict(frame.payload)) as Record<string, unknown>);
      } catch (err) {
        resolver.reject(err instanceof Error ? err : new Error('INVALID_P2P_SIGNAL_REPLY'));
      }
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.STREAM_WINDOW) {
      if (frame.payload.byteLength !== 4) {
        this.close('INVALID_WINDOW_FRAME', true);
        return;
      }
      const inc = Buffer.from(frame.payload).readUInt32BE(0);
      if (frame.streamId === 0) {
        this.sessionSendWindow = Math.min(RELAY_SESSION_WINDOW_BYTES, this.sessionSendWindow + inc);
      } else {
        const s = this.streams.get(frame.streamId);
        if (s) s.sendWindow = Math.min(RELAY_STREAM_WINDOW_BYTES, s.sendWindow + inc);
      }
      this.flushWindowWaiters();
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.STREAM_ABORT) {
      const stream = this.streams.get(frame.streamId);
      if (stream && !stream.settled) {
        stream.settled = true;
        clearTimeout(stream.timer);
        this.streams.delete(frame.streamId);
        this.settleStreamCreditOnce(stream, true);
        let reason = 'STREAM_ABORTED';
        try {
          const parsed = JSON.parse(decodeUtf8Strict(frame.payload)) as { reason?: unknown };
          if (typeof parsed.reason === 'string') reason = parsed.reason;
        } catch {
          /* ignore */
        }
        stream.reject(
          Object.assign(new Error(reason), {
            code: reason,
            dispatched: stream.dispatched,
          }),
        );
      }
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.HTTP_RES_HEAD) {
      const stream = this.streams.get(frame.streamId);
      if (!stream || stream.settled) return;
      try {
        const parsed = JSON.parse(decodeUtf8Strict(frame.payload)) as {
          statusCode?: unknown;
          headers?: unknown;
        };
        stream.statusCode = typeof parsed.statusCode === 'number' ? parsed.statusCode : 500;
        if (parsed.headers && typeof parsed.headers === 'object') {
          for (const [k, v] of Object.entries(parsed.headers as Record<string, unknown>)) {
            if (typeof v === 'string') stream.headers[k.toLowerCase()] = v;
          }
        }
      } catch {
        this.abortStream(frame.streamId, 'PROTOCOL_ERROR');
        return;
      }
      if ((frame.flags & RELAY_FRAME_FLAGS.END_STREAM) !== 0) {
        this.finishResponseStream(stream);
      }
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.HTTP_RES_BODY) {
      const stream = this.streams.get(frame.streamId);
      if (!stream || stream.settled) {
        // Late response data frame: refund session credit immediately so session window never leaks.
        if (frame.payload.byteLength > 0 && !this.closed) {
          const inc = Buffer.alloc(4);
          inc.writeUInt32BE(frame.payload.byteLength, 0);
          try {
            this.sendEncrypted({
              frameType: RELAY_INNER_FRAME_TYPE.STREAM_WINDOW,
              flags: RELAY_FRAME_FLAGS.NONE,
              streamId: 0,
              payload: inc,
            });
          } catch {
            /* ignore */
          }
        }
        return;
      }
      const buf = Buffer.from(frame.payload);
      stream.totalCompressedBytes += buf.byteLength;
      if (stream.totalCompressedBytes > RELAY_MAX_RESPONSE_JSON_BYTES * 2) {
        this.abortStream(stream.streamId, 'BODY_TOO_LARGE');
        return;
      }
      if ((frame.flags & RELAY_FRAME_FLAGS.COMPRESSED_ZSTD) !== 0) {
        stream.compressionFlag = RELAY_FRAME_FLAGS.COMPRESSED_ZSTD;
      } else if ((frame.flags & RELAY_FRAME_FLAGS.COMPRESSED_GZIP) !== 0) {
        stream.compressionFlag = RELAY_FRAME_FLAGS.COMPRESSED_GZIP;
      }
      if (buf.byteLength > 0) {
        stream.bodyChunks.push(buf);
        stream.unconsumedBytes += buf.byteLength;
        this.settleStreamCreditOnce(stream, false);
      }
      if ((frame.flags & RELAY_FRAME_FLAGS.END_STREAM) !== 0) {
        this.finishResponseStream(stream);
      }
    }
  }

  private finishResponseStream(stream: PendingClientStream): void {
    if (stream.settled) return;
    stream.settled = true;
    clearTimeout(stream.timer);
    this.streams.delete(stream.streamId);

    const raw = Buffer.concat(stream.bodyChunks);
    const finalize = (body: Buffer) => {
      if (body.byteLength > RELAY_MAX_RESPONSE_JSON_BYTES) {
        stream.reject(
          Object.assign(new Error('RESPONSE_TOO_LARGE'), {
            code: 'RESPONSE_TOO_LARGE',
            dispatched: stream.dispatched,
          }),
        );
        return;
      }
      stream.resolve({
        statusCode: stream.statusCode ?? 200,
        headers: stream.headers,
        body,
        bodyText: body.toString('utf8'),
        fromCache304: false,
        dispatched: stream.dispatched,
      });
    };

    if (stream.compressionFlag === RELAY_FRAME_FLAGS.COMPRESSED_ZSTD) {
      if (!zstdDecompressAsync) {
        stream.reject(
          Object.assign(new Error('ZSTD_UNSUPPORTED'), {
            code: 'PROTOCOL_ERROR',
            dispatched: stream.dispatched,
          }),
        );
        return;
      }
      void zstdDecompressAsync(raw, { maxOutputLength: RELAY_MAX_RESPONSE_JSON_BYTES + 1 })
        .then(finalize)
        .catch(() =>
          stream.reject(
            Object.assign(new Error('BODY_TOO_LARGE'), {
              code: 'BODY_TOO_LARGE',
              dispatched: stream.dispatched,
            }),
          ),
        );
    } else if (stream.compressionFlag === RELAY_FRAME_FLAGS.COMPRESSED_GZIP) {
      void gunzipAsync(raw, { maxOutputLength: RELAY_MAX_RESPONSE_JSON_BYTES + 1 })
        .then(finalize)
        .catch(() =>
          stream.reject(
            Object.assign(new Error('BODY_TOO_LARGE'), {
              code: 'BODY_TOO_LARGE',
              dispatched: stream.dispatched,
            }),
          ),
        );
    } else {
      finalize(raw);
    }
  }

  close(code = 'CLIENT_CLOSED', notifyGateway = true): void {
    if (this.closed) return;
    this.closed = true;
    if (this.authResolver) {
      const r = this.authResolver;
      this.authResolver = null;
      r.reject(Object.assign(new Error(code), { code }));
    }
    if (this.p2pSignalResolver) {
      const r = this.p2pSignalResolver;
      this.p2pSignalResolver = null;
      r.reject(Object.assign(new Error(code), { code }));
    }
    for (const stream of this.streams.values()) {
      if (stream.settled) continue;
      stream.settled = true;
      clearTimeout(stream.timer);
      const errCode = stream.dispatched ? 'OPERATION_OUTCOME_UNKNOWN' : code;
      stream.reject(
        Object.assign(new Error(errCode), {
          code: errCode,
          dispatched: stream.dispatched,
        }),
      );
    }
    this.streams.clear();
    this.windowWaiters.length = 0;
    if (notifyGateway) {
      this.sendCloseControl(code);
    }
  }
}

interface PendingTunnelOpen {
  clientReqId: string;
  targetHostId: string;
  expectedTarget?: RelayMachineTarget | undefined;
  expectedFingerprint?: string | undefined;
  clientEph: ReturnType<typeof generateEphemeralX25519>;
  clientNonce16: Buffer;
  clientCaps: string[];
  timer: ReturnType<typeof setTimeout>;
  resolve: (tunnel: RelayE2eeTunnelClient) => void;
  reject: (err: Error) => void;
}

/**
 * Room-scoped Relay WebSocket client used by CLI, Desktop Manager, and tests.
 */
export class RelayRoomClient {
  readonly relayUrl: string;
  readonly roomKeys: DerivedRelayRoomKeys;
  private readonly accessToken: string | null;
  private ws: WebSocket | null = null;
  private admitted = false;
  private peers = new Map<string, RelayHostPresence>();
  private readonly pendingOpens = new Map<string, PendingTunnelOpen>();
  private readonly tunnels = new Map<string, RelayE2eeTunnelClient>();
  private closed = false;

  constructor(options: { relayUrl: string; roomSecret: string; accessToken?: string | null }) {
    this.relayUrl = options.relayUrl;
    this.roomKeys = deriveRelayRoomKeys(options.roomSecret, options.relayUrl);
    this.accessToken = options.accessToken ?? null;
  }

  async connect(timeoutMs = 10_000): Promise<RelayHostPresence[]> {
    if (this.ws && this.admitted && this.ws.readyState === WebSocket.OPEN) {
      return [...this.peers.values()];
    }
    const wsUrl = relayOriginToWsUrl(this.relayUrl, '/relay/v1/client');
    const headers: Record<string, string> = {};
    if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;

    return await new Promise<RelayHostPresence[]>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error, list?: RelayHostPresence[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(list ?? []);
      };
      const timer = setTimeout(() => {
        this.close();
        done(Object.assign(new Error('RELAY_CONNECT_TIMEOUT'), { code: 'RELAY_UNREACHABLE' }));
      }, timeoutMs);
      timer.unref();

      const ws = new WebSocket(wsUrl, { headers, handshakeTimeout: timeoutMs });
      this.ws = ws;

      ws.on('error', (err) => {
        done(
          Object.assign(new Error(`RELAY_UNREACHABLE: ${err.message}`), {
            code: 'RELAY_UNREACHABLE',
          }),
        );
      });

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf.toString('utf8') || `WS_CLOSED_${code}`;
        this.admitted = false;
        for (const p of this.pendingOpens.values()) {
          clearTimeout(p.timer);
          p.reject(Object.assign(new Error(reason), { code: reason }));
        }
        this.pendingOpens.clear();
        for (const t of this.tunnels.values()) {
          t.close(reason, false);
        }
        this.tunnels.clear();
        done(Object.assign(new Error(reason), { code: 'RELAY_UNREACHABLE' }));
      });

      ws.on('message', (data, isBinary) => {
        const buf = rawDataToBuffer(data);
        if (isBinary) {
          if (buf.byteLength < 27 + 16) return;
          const tunnelIdHex = buf.subarray(1, 17).toString('hex');
          const tunnel = this.tunnels.get(tunnelIdHex);
          tunnel?.handleIncomingBinaryPacket(buf);
          return;
        }
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'challenge') {
          const challenge32 = decodeB64Url(msg.challenge, 32);
          const wsConnId16 = decodeB64Url(msg.wsConnId, 16);
          if (!challenge32 || !wsConnId16) {
            ws.close();
            done(Object.assign(new Error('INVALID_CHALLENGE'), { code: 'RELAY_AUTH_FAILED' }));
            return;
          }
          const timestampMs = Date.now();
          const roomAdmitSig = signRoomAdmission(this.roomKeys.roomAdmitPrivKey, {
            challenge32,
            wsConnId16,
            canonicalOrigin: this.relayUrl,
            roomId: this.roomKeys.roomId,
            role: 'client',
            timestampMs,
          });
          ws.send(
            JSON.stringify({
              type: 'client_admit',
              roomId: this.roomKeys.roomId,
              roomAdmitPub: this.roomKeys.roomAdmitPub32.toString('base64url'),
              timestampMs,
              roomAdmitSig: roomAdmitSig.toString('base64url'),
            }),
          );
          return;
        }
        if (msg.type === 'error') {
          const code = typeof msg.code === 'string' ? msg.code : 'RELAY_AUTH_FAILED';
          done(Object.assign(new Error(String(msg.message ?? code)), { code }));
          return;
        }
        if (msg.type === 'admitted') {
          this.admitted = true;
          return;
        }
        if (msg.type === 'peer_list') {
          this.peers.clear();
          if (Array.isArray(msg.peers)) {
            for (const rawPeer of msg.peers) {
              try {
                const parsed = parseRelayHostPresence(rawPeer);
                this.peers.set(parsed.hostId, parsed);
              } catch {
                /* Skip malformed peer presence entries. */
              }
            }
          }
          done(undefined, [...this.peers.values()]);
          return;
        }
        if (msg.type === 'peer_online') {
          try {
            const parsed = parseRelayHostPresence(msg.peer);
            this.peers.set(parsed.hostId, parsed);
          } catch {
            /* ignore */
          }
          return;
        }
        if (msg.type === 'peer_offline' && typeof msg.hostId === 'string') {
          this.peers.delete(msg.hostId);
          return;
        }
        if (msg.type === 'tunnel_accept') {
          this.handleTunnelAccept(msg);
          return;
        }
        if (msg.type === 'tunnel_reject') {
          const clientReqId = typeof msg.clientReqId === 'string' ? msg.clientReqId : '';
          const pending = this.pendingOpens.get(clientReqId);
          if (pending) {
            this.pendingOpens.delete(clientReqId);
            clearTimeout(pending.timer);
            const code = typeof msg.code === 'string' ? msg.code : 'RELAY_HANDSHAKE_FAILED';
            pending.reject(Object.assign(new Error(code), { code }));
          }
          return;
        }
        if (msg.type === 'tunnel_close') {
          const tid = decodeB64Url(msg.relayTunnelId, 16);
          if (tid) {
            const hex = tid.toString('hex');
            const t = this.tunnels.get(hex);
            if (t) {
              this.tunnels.delete(hex);
              t.close(typeof msg.code === 'string' ? msg.code : 'PEER_CLOSED', false);
            }
          }
        }
      });
    });
  }

  listOnlinePeers(): RelayHostPresence[] {
    return [...this.peers.values()];
  }

  async openTunnel(options: {
    targetHostId: string;
    expectedTarget?: RelayMachineTarget;
    expectedFingerprint?: string;
    clientCaps?: string[];
    timeoutMs?: number;
  }): Promise<RelayE2eeTunnelClient> {
    if (!this.ws || !this.admitted || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect(options.timeoutMs ?? 10_000);
    }
    const clientReqId = randomBytes(12).toString('base64url');
    const clientEph = generateEphemeralX25519();
    const clientNonce16 = randomBytes(16);
    const clientCaps =
      options.clientCaps ??
      (HAS_NATIVE_ZSTD ? ['enc:zstd', 'enc:gzip', 'relay-e2ee:v1'] : ['enc:gzip', 'relay-e2ee:v1']);
    const timeoutMs = options.timeoutMs ?? 12_000;

    return await new Promise<RelayE2eeTunnelClient>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingOpens.delete(clientReqId);
        reject(
          Object.assign(new Error('RELAY_HANDSHAKE_TIMEOUT'), { code: 'RELAY_HANDSHAKE_FAILED' }),
        );
      }, timeoutMs);
      timer.unref();
      this.pendingOpens.set(clientReqId, {
        clientReqId,
        targetHostId: options.targetHostId,
        expectedTarget: options.expectedTarget,
        expectedFingerprint: options.expectedFingerprint?.toLowerCase(),
        clientEph,
        clientNonce16,
        clientCaps,
        timer,
        resolve,
        reject,
      });
      this.ws!.send(
        JSON.stringify({
          type: 'tunnel_open',
          clientReqId,
          targetHostId: options.targetHostId,
          clientEphPub: clientEph.publicKey32.toString('base64url'),
          clientNonce: clientNonce16.toString('base64url'),
          clientCaps,
        }),
      );
    });
  }

  private handleTunnelAccept(msg: Record<string, unknown>): void {
    const clientReqId = typeof msg.clientReqId === 'string' ? msg.clientReqId : '';
    const pending = this.pendingOpens.get(clientReqId);
    if (!pending) return;
    this.pendingOpens.delete(clientReqId);
    clearTimeout(pending.timer);

    const relayTunnelId16 = decodeB64Url(msg.relayTunnelId, 16);
    const hostEphPub32 = decodeB64Url(msg.hostEphPub, 32);
    const hostNonce16 = decodeB64Url(msg.hostNonce, 16);
    const hostSig = decodeB64Url(msg.hostSig);
    const hostFinished32 = decodeB64Url(msg.hostFinished, 32);
    const certPem = typeof msg.certPem === 'string' ? msg.certPem : '';
    const hostCaps = Array.isArray(msg.hostCaps)
      ? msg.hostCaps.filter((c): c is string => typeof c === 'string')
      : [];

    if (
      !relayTunnelId16 ||
      !hostEphPub32 ||
      !hostNonce16 ||
      !hostSig ||
      !hostFinished32 ||
      !certPem
    ) {
      pending.reject(
        Object.assign(new Error('MALFORMED_TUNNEL_ACCEPT'), { code: 'RELAY_HANDSHAKE_FAILED' }),
      );
      return;
    }

    let target: RelayMachineTarget;
    let certFp: string;
    try {
      target = parseRelayMachineTarget(msg.target);
      certFp = extractLeafCertificateFingerprintHex(certPem);
    } catch {
      pending.reject(
        Object.assign(new Error('INVALID_HOST_CERT_OR_TARGET'), {
          code: 'RELAY_HANDSHAKE_FAILED',
        }),
      );
      return;
    }

    if (target.hostId !== pending.targetHostId) {
      pending.reject(Object.assign(new Error('TARGET_MISMATCH'), { code: 'TARGET_MISMATCH' }));
      return;
    }
    if (
      pending.expectedTarget &&
      machineRuntimeTargetKey(target) !== machineRuntimeTargetKey(pending.expectedTarget)
    ) {
      pending.reject(Object.assign(new Error('TARGET_MISMATCH'), { code: 'TARGET_MISMATCH' }));
      return;
    }
    if (pending.expectedFingerprint && certFp !== pending.expectedFingerprint) {
      pending.reject(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
      return;
    }

    let derived;
    try {
      const sharedSecret = computeX25519SharedSecret(
        pending.clientEph.privateKey,
        pending.clientEph.publicKey32,
        hostEphPub32,
      );
      derived = deriveRelayTunnelKeys({
        canonicalOrigin: this.relayUrl,
        roomId: this.roomKeys.roomId,
        roomE2eePsk32: this.roomKeys.roomE2eePsk32,
        target,
        relayTunnelId16,
        clientEphPub32: pending.clientEph.publicKey32,
        clientNonce16: pending.clientNonce16,
        hostEphPub32,
        hostNonce16,
        hostCertFingerprintHex: certFp,
        clientCaps: pending.clientCaps,
        hostCaps,
        x25519SharedSecret32: sharedSecret,
      });
    } catch {
      pending.reject(
        Object.assign(new Error('ECDH_OR_KDF_FAILED'), { code: 'RELAY_HANDSHAKE_FAILED' }),
      );
      return;
    }

    const sigCheck = verifyWithHostCertPem(certPem, derived.transcript, hostSig);
    if (!sigCheck.ok || sigCheck.fingerprint !== certFp) {
      pending.reject(
        Object.assign(new Error('HOST_SIG_INVALID'), { code: 'RELAY_HANDSHAKE_FAILED' }),
      );
      return;
    }
    if (!verifyMacEqual(derived.hostFinished32, hostFinished32)) {
      pending.reject(
        Object.assign(new Error('HOST_FINISHED_INVALID'), { code: 'RELAY_HANDSHAKE_FAILED' }),
      );
      return;
    }

    const negotiatedEncoding: 'zstd' | 'gzip' | 'identity' =
      HAS_NATIVE_ZSTD && hostCaps.includes('enc:zstd')
        ? 'zstd'
        : hostCaps.includes('enc:gzip')
          ? 'gzip'
          : 'identity';

    const channel = new RelayAeadChannel({
      relayTunnelId16,
      role: 'client',
      keys: derived,
    });
    const tunnel = new RelayE2eeTunnelClient({
      relayTunnelId16,
      hostCertPem: certPem,
      hostFingerprint: certFp,
      hostTarget: target,
      negotiatedEncoding,
      channel,
      sendBinary: (packet) => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(packet, { binary: true });
        }
      },
      sendCloseControl: (code) => {
        this.tunnels.delete(tunnel.relayTunnelIdHex);
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(
            JSON.stringify({
              type: 'tunnel_close',
              relayTunnelId: relayTunnelId16.toString('base64url'),
              code,
            }),
          );
        }
      },
    });
    this.tunnels.set(tunnel.relayTunnelIdHex, tunnel);
    tunnel.sendFinished(derived.clientFinished32);
    pending.resolve(tunnel);
  }

  async fetchRelayHostDescriptor(options: {
    targetHostId: string;
    expectedFingerprint?: string;
    timeoutMs?: number;
  }): Promise<RelayHostDescriptor> {
    const tunnel = await this.openTunnel({
      targetHostId: options.targetHostId,
      ...(options.expectedFingerprint ? { expectedFingerprint: options.expectedFingerprint } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    });
    try {
      const res = await tunnel.request({
        method: 'GET',
        path: '/relay-host',
        timeoutMs: options.timeoutMs ?? 8_000,
      });
      if (res.statusCode !== 200) {
        throw Object.assign(new Error(`HTTP_${res.statusCode}`), {
          code: `HTTP_${res.statusCode}`,
        });
      }
      return parseRelayHostDescriptor(JSON.parse(res.bodyText));
    } finally {
      tunnel.close('DESCRIPTOR_DONE', true);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.tunnels.values()) {
      t.close('ROOM_CLIENT_CLOSED', false);
    }
    this.tunnels.clear();
    for (const p of this.pendingOpens.values()) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error('ROOM_CLIENT_CLOSED'), { code: 'ROOM_CLIENT_CLOSED' }));
    }
    this.pendingOpens.clear();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.removeAllListeners();
        old.on('error', () => {});
        if (old.readyState === WebSocket.CONNECTING) {
          old.terminate();
        } else if (old.readyState === WebSocket.OPEN) {
          old.close();
        }
      } catch {
        /* ignore */
      }
    }
  }
}

export async function discoverRelayRoomPeers(
  config: ResolvedNetworkConfig,
  timeoutMs = 10_000,
): Promise<RelayHostPresence[]> {
  if (!config.relayUrl || !config.roomSecret) {
    throw Object.assign(new Error('RELAY_NOT_CONFIGURED'), { code: 'RELAY_NOT_CONFIGURED' });
  }
  const client = new RelayRoomClient({
    relayUrl: config.relayUrl,
    roomSecret: config.roomSecret,
    accessToken: config.accessToken,
  });
  try {
    return await client.connect(timeoutMs);
  } finally {
    client.close();
  }
}

function ipv4ToUint32(ip: string): number | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return null;
  return (((parts[0]! << 24) >>> 0) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function isInIpv4Cidr(ip: string, cidr: string): boolean {
  const [net, prefixStr] = cidr.split('/');
  const prefix = Number(prefixStr);
  if (!net || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipNum = ipv4ToUint32(ip);
  const netNum = ipv4ToUint32(net);
  if (ipNum === null || netNum === null) return false;
  const mask = prefix === 0 ? 0 : (0xffff_ffff << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

function isForbiddenL3aIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '').toLowerCase();
  const kind = isIP(bare);
  if (kind === 0) return true; // Reject ALL hostnames (prevents DNS rebinding).
  if (kind === 4) {
    const parts = bare.split('.').map(Number);
    const [a, b] = parts as [number, number];
    if (a === 0 || a === 127) return true; // Unspecified & loopback
    if (a === 169 && b === 254) return true; // APIPA / cloud metadata
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }
  // IPv6
  if (
    bare === '::' ||
    bare === '::1' ||
    bare.startsWith('fe80:') ||
    bare.startsWith('ff') ||
    bare.startsWith('::ffff:')
  ) {
    return true;
  }
  return false;
}

/**
 * Strict L3a direct candidate filter (anti-SSRF, anti-DNS-rebinding, per-family verification):
 * - Pure IP literals ONLY (rejects all hostnames).
 * - Explicit blocklist for loopback, APIPA, link-local, multicast, IPv4-mapped IPv6.
 * - RFC1918 IPv4 must match local real NIC CIDR via `interfaceDiscoveryNetworks`.
 * - ULA IPv6 (fc00::/7) must match a local non-tunnel ULA /64 prefix.
 * - Tailscale (100.64.0.0/10) allowed ONLY if local Tailscale NIC exists AND IP is in verified known peers.
 * - Restricts ports strictly to known Host service ports (default [8796]) and caps count at 6.
 */
export function filterL3aDirectCandidates(
  rawCandidates: readonly string[],
  options: {
    allowedPorts?: readonly number[];
    verifiedTailscalePeerIps?: ReadonlySet<string>;
    localInterfaces?: ReturnType<typeof networkInterfaces>;
  } = {},
): string[] {
  const allowedPorts = new Set(options.allowedPorts ?? [8796]);
  const interfaces = options.localInterfaces ?? networkInterfaces();
  const localLanCidrs = interfaceDiscoveryNetworks(interfaces).map((n) => n.cidr);

  const localUlaPrefixes = new Set<string>();
  let hasLocalTailscale = false;
  for (const [ifName, entries] of Object.entries(interfaces)) {
    const isTunnel = /^(utun|tun|tap|wg|tailscale|ppp|ipsec|gif|stf|awdl|llw)/i.test(ifName);
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      const addr = entry.address.split('%')[0]!.toLowerCase();
      if (entry.family === 'IPv4' && isInIpv4Cidr(addr, '100.64.0.0/10')) {
        hasLocalTailscale = true;
      }
      if (
        entry.family === 'IPv6' &&
        !isTunnel &&
        (addr.startsWith('fc') || addr.startsWith('fd'))
      ) {
        const prefix = addr.split(':').slice(0, 4).join(':');
        if (prefix) localUlaPrefixes.add(prefix);
      }
    }
  }

  const accepted: string[] = [];
  const seen = new Set<string>();
  for (const candidate of rawCandidates) {
    if (accepted.length >= 6) break;
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      continue;
    }
    if (url.pathname && url.pathname !== '/') continue;
    const port = url.port ? Number(url.port) : 443;
    if (!allowedPorts.has(port)) continue;

    const bare = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (isForbiddenL3aIp(bare)) continue;

    let permitted = false;
    const kind = isIP(bare);
    if (kind === 4) {
      if (isInIpv4Cidr(bare, '100.64.0.0/10')) {
        permitted = hasLocalTailscale && Boolean(options.verifiedTailscalePeerIps?.has(bare));
      } else {
        permitted = localLanCidrs.some((cidr) => isInIpv4Cidr(bare, cidr));
      }
    } else if (kind === 6 && (bare.startsWith('fc') || bare.startsWith('fd'))) {
      const prefix = bare.split(':').slice(0, 4).join(':');
      permitted = localUlaPrefixes.has(prefix);
    }

    if (permitted) {
      const canonical = `https://${kind === 6 ? `[${bare}]` : bare}:${port}`;
      if (!seen.has(canonical)) {
        seen.add(canonical);
        accepted.push(canonical);
      }
    }
  }
  return accepted;
}
