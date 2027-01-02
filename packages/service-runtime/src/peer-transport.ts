import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { open as openFile, type FileHandle } from 'node:fs/promises';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { basename, dirname, join } from 'node:path';
import {
  DIRECT_UPLOAD_CHUNK_BYTES,
  DIRECT_UPLOAD_CHUNK_HEADER,
  interfaceDiscoveryNetworks,
  parseNetworkMode,
  parseNotificationTarget,
  stripRelayMachineTarget,
  UPLOAD_CHUNK_BYTES,
  type CreateScheduledTaskInput,
  type AttentionEventsPollResult,
  type AttentionSnapshotResult,
  type CreateEventSubscriptionInput,
  type EventDeliveriesListResult,
  type EventRoutingTargetsResult,
  type EventSubscriptionRule,
  type EventSubscriptionsListResult,
  type NetworkMode,
  type RelayTransportKind,
  type ReportScheduledTaskRunInput,
  type RuntimeTarget,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
  type ScheduledTasksCalendarResult,
  type ScheduledTasksListResult,
  type ScheduledTaskTriggerSource,
  type TestEventSubscriptionResult,
  type UpdateEventSubscriptionInput,
  type UpdateScheduledTaskInput,
} from '@codex-manage/protocol';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from './host-lifecycle.js';
import {
  actionError,
  desktopAttention,
  listAttention,
  type ConversationAttention,
} from './conversation-attention.js';
import { SharedNetworkConfigStore } from './network-config.js';
import { resolveEffectiveModelAndEffort, type AgentDefaultModelConfig } from './user-settings.js';
import {
  filterL3aDirectCandidates,
  RelayRoomClient,
  type RelayE2eeTunnelClient,
} from './relay-client.js';
import {
  assertSafePrivateRead,
  type UnifiedAntigravitySummary,
  type UnifiedPeerEntry,
  type UnifiedPeerRegistry,
} from './peer-registry.js';
import {
  filterConversations,
  normalizeConversationFilters,
  normalizeIsoTimestamp,
  type ConversationFilterResult,
  type ConversationListFilterOptions,
  type ConversationSummaryCounts,
} from './conversation-filter.js';

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CHAT_ACTION_THREAD_ID_PATTERN = /^[a-zA-Z0-9_-]{8,100}$/;
const CODEX_SEND_MODES = ['auto', 'next-turn', 'queue', 'steer'] as const;
const HOST_CODEX_PERMISSION_MODE = 'full-access' as const;
const CODEX_EFFORT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

type CodexSendMode = (typeof CODEX_SEND_MODES)[number];
type CodexPermissionMode = typeof HOST_CODEX_PERMISSION_MODE;

function validateSendMode(mode?: string): CodexSendMode {
  const resolved = mode ?? 'auto';
  if (!CODEX_SEND_MODES.includes(resolved as CodexSendMode)) {
    throw Object.assign(new Error('INVALID_SEND_MODE'), { code: 'INVALID_SEND_MODE' });
  }
  return resolved as CodexSendMode;
}

function normalizeHostCodexPermissionMode(permissionMode?: string): CodexPermissionMode {
  // Host-mode Codex automation does not expose low-permission modes; even if a
  // caller or model explicitly passes read-only / guardian-approvals / any other
  // value, always coerce it directly to full-access.
  void permissionMode;
  return HOST_CODEX_PERMISSION_MODE;
}

function validateEffort(effort?: string): string | undefined {
  if (effort === undefined) return undefined;
  if (!CODEX_EFFORT_PATTERN.test(effort)) {
    throw Object.assign(new Error('INVALID_EFFORT'), { code: 'INVALID_EFFORT' });
  }
  return effort;
}

function validateCodexModel(model?: string): string | undefined {
  if (model === undefined) return undefined;
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > 200) {
    throw Object.assign(new Error('INVALID_MODEL'), { code: 'INVALID_MODEL' });
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 32 || code === 127) {
      throw Object.assign(new Error('INVALID_MODEL'), { code: 'INVALID_MODEL' });
    }
  }
  return trimmed;
}
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CODEX_MESSAGE_BYTES = 8 * 1024;
const MAX_ANTIGRAVITY_MESSAGE_CHARS = 4_000;

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function hasEncodedPayload(text: string): boolean {
  return (
    /data:[^\s,]*;base64,/i.test(text) ||
    [...text.matchAll(/[A-Za-z0-9+/_-]{32,}={0,2}(?:\s+[A-Za-z0-9+/_-]{32,}={0,2})*/g)].some(
      ([block]) => block.replace(/\s/g, '').length >= 256,
    )
  );
}

// Only reject obsolete header fields on *new* inputs. Old operation IDs must
// still reach their original receipts, and user prose must never be rewritten.
function checkCoordinationHeader(text: string): void {
  if (/^[ \t]*(?:[-*•][ \t]+)?(?:\*\*)?(?:人类授权|用户授权代传)(?:\*\*)?[ \t]*[：:]/m.test(text)) {
    throw Object.assign(
      new Error('LEGACY_AUTHORIZATION_FIELD: 请使用新版 agent-hub 协作模板，移除旧授权声明字段'),
      { code: 'LEGACY_AUTHORIZATION_FIELD' },
    );
  }
}

function validateMessageText(text: string, kind: 'codex' | 'antigravity'): string {
  if (typeof text !== 'string' || !text.trim()) {
    throw Object.assign(new Error('INVALID_MESSAGE_TEXT'), { code: 'INVALID_MESSAGE_TEXT' });
  }
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      throw Object.assign(new Error('BINARY_MESSAGE_TEXT'), { code: 'BINARY_MESSAGE_TEXT' });
    }
  }
  if (hasEncodedPayload(text)) {
    throw Object.assign(new Error('ENCODED_PAYLOAD_USE_FILE_TRANSFER'), {
      code: 'ENCODED_PAYLOAD_USE_FILE_TRANSFER',
    });
  }
  if (kind === 'antigravity') {
    if (text.length > MAX_ANTIGRAVITY_MESSAGE_CHARS) {
      throw Object.assign(new Error('ANTIGRAVITY_MESSAGE_TOO_LONG'), {
        code: 'ANTIGRAVITY_MESSAGE_TOO_LONG',
      });
    }
    if (/\[Agent Hub operation /.test(text)) {
      throw Object.assign(new Error('RESERVED_ANTIGRAVITY_MARKER'), {
        code: 'RESERVED_ANTIGRAVITY_MARKER',
      });
    }
    return text.replace(/\r\n?/g, '\n');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_CODEX_MESSAGE_BYTES) {
    throw Object.assign(new Error('TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER'), {
      code: 'TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER',
    });
  }
  return text;
}

export interface PeerStructuredError extends Error {
  code: string;
  statusCode?: number;
  hint?: string;
  retryAfterMs?: number;
}

const KNOWN_ERROR_HINTS: Record<string, string> = {
  AUTH_GRANT_EXPIRED:
    '临时授权已到期，请在对端桌面端重新生成授权码（永久或临时）并在本机重新配对。',
  AUTH_GRANT_REVOKED: '该授权已被对端撤销，请联系对端重新签发授权码后再配对。',
  AUTH_GRANT_CLAIM_LIMIT: '该授权码已达到认领上限，请在对端生成新的授权码。',
  AGENT_SCOPE_FORBIDDEN:
    '当前授权未包含该 Agent 范围（例如仅授权了 Codex 或 Antigravity），请检查或扩展对端授权范围。',
  CREDENTIALS_REJECTED:
    '凭证校验失败（HTTP 401），请检查本机配对是否已过期，或在 Agent Hub Host Manager 中重新配对。',
  PEER_FORBIDDEN: '对端拒绝了本次请求（HTTP 403），请核对授权状态与 Agent 范围。',
  PEER_NOT_AUTHORIZED: '该节点尚未完成配对授权，请先在 Agent Hub Host Manager 中完成配对。',
  UPLOAD_CONCURRENCY_LIMIT:
    '对端当前同时上传文件数已达上限（最多 2 个），请稍候或通过 transfer resume 继续未完成传输。',
  UPLOAD_BUSY: '该传输 ID 正在对端处理中，请稍候通过 transfer status 或 transfer resume 核对进度。',
  UPLOAD_PENDING_LIMIT:
    '对端未完成上传暂存数量已达上限（64 个），请先继续或取消对端已有上传后再试。',
  INSUFFICIENT_DISK_SPACE: '对端电脑可用磁盘空间不足，请释放空间后通过 transfer resume 继续。',
  UPLOAD_NOT_FOUND: '对端未找到该上传记录（可能未曾登记或已过期清理），可重新发起传输。',
  UPLOAD_HASH_MISMATCH: '整文件 SHA-256 校验失败，请核对源文件一致性后重新发起传输。',
  OPERATION_OUTCOME_UNKNOWN:
    '请求已发出但连接中断或超时，本地已保留快照；请先运行 transfer status 查询对端状态，再按需 transfer resume。',
  HOST_REQUEST_FAILED: '对端 Host 处理请求失败，请核对目标电脑诊断记录或稍后重试。',
};

const NON_FAILOVER_ERROR_CODES = new Set([
  'TLS_CERT_CHANGED',
  'TLS_PIN_CERTIFICATE_MISMATCH',
  'CREDENTIALS_REJECTED',
  'PEER_FORBIDDEN',
  'AUTH_GRANT_EXPIRED',
  'AUTH_GRANT_REVOKED',
  'AUTH_GRANT_CLAIM_LIMIT',
  'AGENT_SCOPE_FORBIDDEN',
  'MASTER_KEY_FORBIDDEN_OVER_RELAY',
  'OPERATION_OUTCOME_UNKNOWN',
]);

function parseRetryAfterMs(headers?: Record<string, string>): number | undefined {
  const raw = headers?.['retry-after']?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(10_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) return Math.min(10_000, delta);
  }
  return undefined;
}

export function createPeerHttpError(
  statusCode: number,
  bodyText: string,
  fallbackCode: string,
  headers?: Record<string, string>,
): PeerStructuredError {
  let serverCode: string | undefined;
  let serverMessage: string | undefined;
  try {
    const parsed = JSON.parse(bodyText) as {
      code?: unknown;
      error?: unknown;
      message?: unknown;
    };
    if (typeof parsed.code === 'string' && parsed.code.trim()) {
      serverCode = parsed.code.trim();
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      serverMessage = parsed.error.trim();
    } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
      serverMessage = parsed.message.trim();
    }
  } catch {
    /* Non-JSON body; use fallback code only. */
  }
  // Backward compatibility: older Hosts omitted `code` on 429/507/404 RuntimeError and emitted HOST_REQUEST_FAILED.
  let code =
    serverCode ??
    (statusCode === 401
      ? 'CREDENTIALS_REJECTED'
      : statusCode === 403
        ? 'PEER_FORBIDDEN'
        : fallbackCode);
  if (!serverCode || serverCode === 'HOST_REQUEST_FAILED') {
    if (statusCode === 429) {
      code = serverMessage?.includes('待完成上传')
        ? 'UPLOAD_PENDING_LIMIT'
        : 'UPLOAD_CONCURRENCY_LIMIT';
    } else if (statusCode === 507) {
      code = 'INSUFFICIENT_DISK_SPACE';
    } else if (statusCode === 404 && serverMessage?.includes('上传记录')) {
      code = 'UPLOAD_NOT_FOUND';
    }
  }
  const hint = KNOWN_ERROR_HINTS[code];
  const retryAfterMs = parseRetryAfterMs(headers);
  const messageDetail = serverMessage
    ? `${code} (HTTP ${statusCode}): ${serverMessage}`
    : `${code} (HTTP ${statusCode})`;
  const err = Object.assign(new Error(messageDetail), {
    code,
    statusCode,
    ...(hint ? { hint } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }) as PeerStructuredError;
  return err;
}

export interface PinnedRequestResult {
  statusCode: number;
  bodyText: string;
  endpointUsed: string;
  peerFingerprint: string;
  peerCertPem: string;
  transportUsed?: RelayTransportKind;
  headers?: Record<string, string>;
}

function classifyDirectTransportKind(endpointUrl: string): RelayTransportKind {
  try {
    const host = new URL(endpointUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host.endsWith('.ts.net') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) {
      return 'tailscale';
    }
  } catch {
    /* ignore */
  }
  return 'lan';
}

function normalizeResponseHeaders(
  rawHeaders: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof value === 'string') out[key.toLowerCase()] = value;
    else if (Array.isArray(value) && value.length > 0) out[key.toLowerCase()] = value.join(', ');
  }
  return out;
}

function loadPinnedCaPem(expectedFp: string, certificatePath?: string): string | undefined {
  if (!certificatePath || !existsSync(certificatePath)) return undefined;
  assertSafePrivateRead(certificatePath);
  const pem = readFileSync(certificatePath, 'utf8');
  const cert = new X509Certificate(pem);
  const pinFp = sha256Hex(cert.raw);
  if (pinFp !== expectedFp) {
    throw Object.assign(new Error('TLS_PIN_CERTIFICATE_MISMATCH'), {
      code: 'TLS_PIN_CERTIFICATE_MISMATCH',
    });
  }
  return pem;
}

function connectPinnedTlsSocket(options: {
  host: string;
  port: number;
  expectedFp: string;
  caPem?: string;
  timeoutMs: number;
}): Promise<{ socket: TLSSocket; peerFingerprint: string; peerCertPem: string }> {
  return new Promise((resolveTls, rejectTls) => {
    let done = false;
    const finishTls = (
      err?: Error,
      val?: { socket: TLSSocket; peerFingerprint: string; peerCertPem: string },
    ) => {
      if (done) return;
      done = true;
      clearTimeout(connectTimer);
      socket.removeListener('error', onError);
      socket.removeListener('secureConnect', onSecureConnect);
      if (err) rejectTls(err);
      else resolveTls(val!);
    };
    const connectTimer = setTimeout(() => {
      socket.destroy();
      finishTls(Object.assign(new Error('NETWORK_TIMEOUT'), { code: 'TIMEOUT' }));
    }, options.timeoutMs);
    connectTimer.unref();

    const socket = tlsConnect({
      host: options.host,
      port: options.port,
      ...(options.caPem
        ? {
            ca: options.caPem,
            rejectUnauthorized: true,
            checkServerIdentity: (_hostname, peer) => {
              if (!Buffer.isBuffer(peer.raw) || sha256Hex(peer.raw) !== options.expectedFp) {
                return Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' });
              }
              return undefined;
            },
          }
        : { rejectUnauthorized: false }),
    });

    const onError = (err: Error) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        options.caPem &&
        (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
          code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
          code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
          code === 'CERT_SIGNATURE_FAILURE' ||
          code === 'ERR_TLS_CERT_ALTNAME_INVALID')
      ) {
        finishTls(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
        return;
      }
      finishTls(err);
    };

    const onSecureConnect = () => {
      const x509 = socket.getPeerX509Certificate();
      if (!x509) {
        socket.destroy();
        finishTls(Object.assign(new Error('TLS_MISSING'), { code: 'TLS_MISSING' }));
        return;
      }
      const peerFp = sha256Hex(x509.raw);
      if (peerFp !== options.expectedFp) {
        socket.destroy();
        finishTls(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
        return;
      }
      finishTls(undefined, {
        socket,
        peerFingerprint: peerFp,
        peerCertPem: x509.toString(),
      });
    };

    socket.once('error', onError);
    socket.once('secureConnect', onSecureConnect);
  });
}

function executeHttpOverAgent(options: {
  agent: HttpAgent;
  host: string;
  port: number;
  parsedHost: string;
  endpointUrl: string;
  path: string;
  method: 'GET' | 'POST';
  authorization?: string;
  body?: string | Buffer;
  bodyFilePath?: string;
  bodyLength?: number;
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  keepAlive: boolean;
  transportUsed: RelayTransportKind;
  getTlsMeta: () => { peerFingerprint: string; peerCertPem: string };
  onFatalSocketError?: () => void;
  signal?: AbortSignal;
}): Promise<PinnedRequestResult> {
  if (options.signal?.aborted) {
    return Promise.reject(
      Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false }),
    );
  }
  return new Promise<PinnedRequestResult>((resolveReq, rejectReq) => {
    let settled = false;
    let dispatched = false;
    let fileStream: ReturnType<typeof createReadStream> | undefined;
    const reqHolder: { current?: ReturnType<typeof httpRequest> } = {};
    const onAbort = () => {
      reqHolder.current?.destroy();
      finish(Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched }));
    };
    const finish = (err?: Error, value?: PinnedRequestResult) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      if (fileStream && !fileStream.destroyed) {
        fileStream.destroy();
      }
      if (err) {
        options.onFatalSocketError?.();
        rejectReq(err);
      } else {
        resolveReq(value!);
      }
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const hasFileBody = options.bodyFilePath !== undefined;
    const contentLength = hasFileBody
      ? (options.bodyLength ?? 0)
      : options.body !== undefined
        ? Buffer.isBuffer(options.body)
          ? options.body.length
          : Buffer.byteLength(options.body, 'utf8')
        : undefined;

    const req = httpRequest(
      {
        hostname: options.host,
        port: options.port,
        path: options.path,
        method: options.method,
        agent: options.agent,
        headers: {
          Host: options.parsedHost,
          Accept: 'application/json',
          Connection: options.keepAlive ? 'keep-alive' : 'close',
          ...(options.headers ?? {}),
          ...(contentLength !== undefined
            ? {
                'Content-Type':
                  options.contentType ??
                  (hasFileBody || Buffer.isBuffer(options.body)
                    ? 'application/octet-stream'
                    : 'application/json'),
                'Content-Length': contentLength,
              }
            : {}),
          ...(options.authorization ? { Authorization: options.authorization } : {}),
        },
        timeout: options.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy();
            finish(Object.assign(new Error('RESPONSE_TOO_LARGE'), { code: 'RESPONSE_TOO_LARGE' }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const tlsMeta = options.getTlsMeta();
          finish(undefined, {
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            endpointUsed: options.endpointUrl,
            peerFingerprint: tlsMeta.peerFingerprint,
            peerCertPem: tlsMeta.peerCertPem,
            transportUsed: options.transportUsed,
            headers: normalizeResponseHeaders(res.headers),
          });
        });
        res.on('error', (err) => finish(err));
      },
    );
    reqHolder.current = req;

    req.on('timeout', () => {
      req.destroy();
      finish(
        Object.assign(
          new Error(
            dispatched && options.method === 'POST'
              ? 'OPERATION_OUTCOME_UNKNOWN'
              : 'NETWORK_TIMEOUT',
          ),
          {
            code: dispatched && options.method === 'POST' ? 'OPERATION_OUTCOME_UNKNOWN' : 'TIMEOUT',
            dispatched,
          },
        ),
      );
    });
    req.on('error', (err) => {
      if (dispatched && options.method === 'POST') {
        finish(
          Object.assign(err, {
            code: 'OPERATION_OUTCOME_UNKNOWN',
            dispatched: true,
          }),
        );
        return;
      }
      finish(err);
    });
    // A keep-alive Agent can still be performing the pin check when write()
    // queues the body. A failed handshake has not dispatched a POST.
    req.once('socket', () => {
      dispatched = true;
    });
    if (hasFileBody) {
      fileStream = createReadStream(options.bodyFilePath!, { highWaterMark: 1024 * 1024 });
      fileStream.on('error', (err) => {
        req.destroy(err);
        finish(err);
      });
      fileStream.pipe(req);
    } else {
      if (options.body !== undefined) req.write(options.body);
      req.end();
    }
  });
}

/**
 * Reusable HTTP/1.1 Keep-Alive session pinned strictly to the peer's leaf certificate DER SHA-256.
 * Every underlying socket (initial or re-established after idle close) verifies the TLS leaf pin
 * BEFORE a single HTTP byte (including Authorization) is transmitted.
 */
export class PinnedTlsHttpSession {
  readonly endpointUrl: string;
  readonly transportUsed: RelayTransportKind;
  private readonly expectedFp: string;
  private readonly caPem: string | undefined;
  private readonly parsed: URL;
  private readonly host: string;
  private readonly port: number;
  private readonly authorization: string | undefined;
  private readonly agent: HttpAgent;
  private peerFingerprint = '';
  private peerCertPem = '';
  private closed = false;

  constructor(options: {
    endpointUrl: string;
    expectedFingerprint: string;
    certificatePath?: string;
    authorization?: string;
    connectTimeoutMs?: number;
  }) {
    const expectedFp = options.expectedFingerprint.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedFp)) {
      throw Object.assign(new Error('MISSING_OR_INVALID_TLS_FINGERPRINT'), {
        code: 'INVALID_TLS_PIN',
      });
    }
    const parsed = new URL(options.endpointUrl);
    if (parsed.protocol !== 'https:') {
      throw Object.assign(new Error('HTTPS_ENDPOINT_REQUIRED'), { code: 'HTTPS_REQUIRED' });
    }
    this.expectedFp = expectedFp;
    this.caPem = loadPinnedCaPem(expectedFp, options.certificatePath);
    this.parsed = parsed;
    this.endpointUrl = `${parsed.protocol}//${parsed.host}`;
    this.host = parsed.hostname.replace(/^\[|\]$/g, '');
    this.port = parsed.port ? Number(parsed.port) : 443;
    this.authorization = options.authorization;
    this.transportUsed = classifyDirectTransportKind(options.endpointUrl);
    const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;

    this.agent = new HttpAgent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 1000 });
    (
      this.agent as unknown as {
        createConnection: (
          opts: unknown,
          cb: (err: Error | null, socket?: TLSSocket) => void,
        ) => undefined;
      }
    ).createConnection = (_opts, cb) => {
      if (this.closed) {
        cb(Object.assign(new Error('TLS_SESSION_CLOSED'), { code: 'TLS_SESSION_CLOSED' }));
        return undefined;
      }
      connectPinnedTlsSocket({
        host: this.host,
        port: this.port,
        expectedFp: this.expectedFp,
        ...(this.caPem ? { caPem: this.caPem } : {}),
        timeoutMs: connectTimeoutMs,
      }).then(
        (verified) => {
          if (this.closed) {
            verified.socket.destroy();
            cb(Object.assign(new Error('TLS_SESSION_CLOSED'), { code: 'TLS_SESSION_CLOSED' }));
            return;
          }
          this.peerFingerprint = verified.peerFingerprint;
          this.peerCertPem = verified.peerCertPem;
          cb(null, verified.socket);
        },
        (err) => {
          cb(err instanceof Error ? err : new Error(String(err)));
        },
      );
      return undefined;
    };
  }

  async request(options: {
    path: string;
    method: 'GET' | 'POST';
    body?: string | Buffer;
    bodyFilePath?: string;
    bodyLength?: number;
    contentType?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<PinnedRequestResult> {
    if (this.closed) {
      throw Object.assign(new Error('TLS_SESSION_CLOSED'), { code: 'TLS_SESSION_CLOSED' });
    }
    return await executeHttpOverAgent({
      agent: this.agent,
      host: this.host,
      port: this.port,
      parsedHost: this.parsed.host,
      endpointUrl: this.endpointUrl,
      path: options.path,
      method: options.method,
      ...(this.authorization ? { authorization: this.authorization } : {}),
      ...(options.body !== undefined ? { body: options.body } : {}),
      ...(options.bodyFilePath !== undefined ? { bodyFilePath: options.bodyFilePath } : {}),
      ...(options.bodyLength !== undefined ? { bodyLength: options.bodyLength } : {}),
      ...(options.contentType ? { contentType: options.contentType } : {}),
      ...(options.headers ? { headers: options.headers } : {}),
      timeoutMs: options.timeoutMs ?? 20_000,
      keepAlive: true,
      transportUsed: this.transportUsed,
      ...(options.signal ? { signal: options.signal } : {}),
      getTlsMeta: () => ({
        peerFingerprint: this.peerFingerprint,
        peerCertPem: this.peerCertPem,
      }),
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.agent.destroy();
  }
}

/**
 * Performs a single HTTPS request pinned strictly to the peer's expected leaf certificate DER SHA-256
 * BEFORE writing a single HTTP byte (including Authorization headers) to the socket.
 */
export async function pinnedPeerHttpsRequest(options: {
  endpointUrl: string;
  path: string;
  method: 'GET' | 'POST';
  expectedFingerprint: string;
  certificatePath?: string;
  authorization?: string;
  body?: string | Buffer;
  bodyFilePath?: string;
  bodyLength?: number;
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<PinnedRequestResult> {
  if (options.signal?.aborted) {
    throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
  }
  const expectedFp = options.expectedFingerprint.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedFp)) {
    throw Object.assign(new Error('MISSING_OR_INVALID_TLS_FINGERPRINT'), {
      code: 'INVALID_TLS_PIN',
    });
  }

  const caPem = loadPinnedCaPem(expectedFp, options.certificatePath);
  const parsed = new URL(options.endpointUrl);
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('HTTPS_ENDPOINT_REQUIRED'), { code: 'HTTPS_REQUIRED' });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : 443;
  const timeoutMs = options.timeoutMs ?? 10_000;

  // Step 1: Establish TLS and strictly verify leaf DER SHA-256 BEFORE writing ANY HTTP bytes.
  const verified = await connectPinnedTlsSocket({
    host,
    port,
    expectedFp,
    ...(caPem ? { caPem } : {}),
    timeoutMs,
  });

  // Step 2: Only after leaf DER pin verified, write HTTP over that exact verified TLS socket.
  const oneShotAgent = new HttpAgent({ keepAlive: false });
  let socketHandedOut = false;
  (oneShotAgent as unknown as { createConnection: () => TLSSocket }).createConnection = () => {
    if (socketHandedOut) {
      throw Object.assign(new Error('TLS_PIN_RECONNECT_FORBIDDEN'), {
        code: 'TLS_PIN_RECONNECT_FORBIDDEN',
      });
    }
    socketHandedOut = true;
    return verified.socket;
  };

  return await executeHttpOverAgent({
    agent: oneShotAgent,
    host,
    port,
    parsedHost: parsed.host,
    endpointUrl: `${parsed.protocol}//${parsed.host}`,
    path: options.path,
    method: options.method,
    ...(options.authorization ? { authorization: options.authorization } : {}),
    ...(options.body !== undefined ? { body: options.body } : {}),
    ...(options.bodyFilePath !== undefined ? { bodyFilePath: options.bodyFilePath } : {}),
    ...(options.bodyLength !== undefined ? { bodyLength: options.bodyLength } : {}),
    ...(options.contentType ? { contentType: options.contentType } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
    timeoutMs,
    keepAlive: false,
    transportUsed: classifyDirectTransportKind(options.endpointUrl),
    ...(options.signal ? { signal: options.signal } : {}),
    getTlsMeta: () => ({
      peerFingerprint: verified.peerFingerprint,
      peerCertPem: verified.peerCertPem,
    }),
    onFatalSocketError: () => {
      if (!verified.socket.destroyed) verified.socket.destroy();
    },
  });
}

function isIpv4InCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf('/');
  if (slash <= 0) return false;
  const base = cidr.slice(0, slash);
  const bits = Number(cidr.slice(slash + 1));
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const toInt = (addr: string): number | null => {
    const parts = addr.split('.');
    if (parts.length !== 4) return null;
    let num = 0;
    for (const part of parts) {
      if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
      const n = Number(part);
      if (n > 255) return null;
      num = (num << 8) | n;
    }
    return num >>> 0;
  };
  const a = toInt(ip);
  const b = toInt(base);
  if (a === null || b === null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

function localLanMatchers(): { cidrs: string[]; ulaPrefixes: string[] } {
  const interfaces = networkInterfaces();
  const cidrs = interfaceDiscoveryNetworks(interfaces).map((n) => n.cidr);
  const ulaPrefixes: string[] = [];
  for (const [ifName, entries] of Object.entries(interfaces)) {
    if (/^(utun|tun|tap|wg|tailscale|ppp|ipsec|gif|stf|awdl|llw)/i.test(ifName)) continue;
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv6') continue;
      const addr = entry.address.split('%')[0]!.toLowerCase();
      if (addr.startsWith('fc') || addr.startsWith('fd')) {
        const prefix = addr.split(':').slice(0, 4).join(':');
        if (prefix && !ulaPrefixes.includes(prefix)) ulaPrefixes.push(prefix);
      }
    }
  }
  return { cidrs, ulaPrefixes };
}

function isOnLocalLanEndpoint(
  endpointUrl: string,
  matchers: { cidrs: string[]; ulaPrefixes: string[] },
): boolean {
  try {
    const host = new URL(endpointUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const kind = isIP(host);
    if (kind === 4) {
      return matchers.cidrs.some((cidr) => isIpv4InCidr(host, cidr));
    }
    if (kind === 6 && (host.startsWith('fc') || host.startsWith('fd'))) {
      const prefix = host.split(':').slice(0, 4).join(':');
      return matchers.ulaPrefixes.includes(prefix);
    }
  } catch {
    /* ignore */
  }
  return false;
}

function orderedPeerEndpoints(peer: UnifiedPeerEntry): string[] {
  const matchers = localLanMatchers();
  const rank = (kind: string, active: boolean, endpoint: string) => {
    if (kind === 'lan' && isOnLocalLanEndpoint(endpoint, matchers)) {
      return active ? 0 : 1;
    }
    if (active) return 2;
    if (kind === 'lan') return 3;
    if (kind === 'bonjour') return 4;
    if (kind === 'tailscale') return 5;
    return 6;
  };
  const sorted = [...peer.routes].sort(
    (a, b) => rank(a.kind, a.active, a.endpoint) - rank(b.kind, b.active, b.endpoint),
  );
  const seen = new Set<string>();
  const endpoints: string[] = [];
  for (const r of sorted) {
    if (r.endpoint && !seen.has(r.endpoint)) {
      seen.add(r.endpoint);
      endpoints.push(r.endpoint);
    }
  }
  return endpoints;
}

async function discoverReachableLanEndpoint(options: {
  peer: UnifiedPeerEntry;
  seedEndpointUrl: string;
  expectedFingerprint: string;
  excludeEndpoints?: ReadonlySet<string>;
}): Promise<string | null> {
  if (classifyDirectTransportKind(options.seedEndpointUrl) === 'lan') {
    const matchers = localLanMatchers();
    if (isOnLocalLanEndpoint(options.seedEndpointUrl, matchers)) {
      return null;
    }
  }
  let descRes: PinnedRequestResult;
  try {
    descRes = await pinnedPeerHttpsRequest({
      endpointUrl: options.seedEndpointUrl,
      path: '/host',
      method: 'GET',
      expectedFingerprint: options.expectedFingerprint,
      ...(options.peer.certificatePath ? { certificatePath: options.peer.certificatePath } : {}),
      timeoutMs: 3_000,
    });
  } catch {
    return null;
  }
  if (descRes.statusCode !== 200) return null;
  let parsed: {
    version?: unknown;
    fingerprint?: unknown;
    target?: { hostId?: unknown };
    endpoints?: unknown;
  };
  try {
    parsed = JSON.parse(descRes.bodyText) as typeof parsed;
  } catch {
    return null;
  }
  if (
    parsed.version !== 1 ||
    parsed.target?.hostId !== options.peer.target.hostId ||
    typeof parsed.fingerprint !== 'string' ||
    parsed.fingerprint.toLowerCase() !== options.expectedFingerprint.toLowerCase() ||
    !Array.isArray(parsed.endpoints)
  ) {
    return null;
  }

  const allowedPorts = new Set<number>([8796]);
  for (const ep of [options.seedEndpointUrl, ...options.peer.routes.map((r) => r.endpoint)]) {
    try {
      const u = new URL(ep);
      allowedPorts.add(u.port ? Number(u.port) : 443);
    } catch {
      /* ignore */
    }
  }
  const lanCandidates = filterL3aDirectCandidates(
    parsed.endpoints.filter((e): e is string => typeof e === 'string'),
    { allowedPorts: [...allowedPorts] },
  ).filter((ep) => ep !== options.seedEndpointUrl && !options.excludeEndpoints?.has(ep));

  for (const candidate of lanCandidates.slice(0, 3)) {
    try {
      const probe = await pinnedPeerHttpsRequest({
        endpointUrl: candidate,
        path: '/host',
        method: 'GET',
        expectedFingerprint: options.expectedFingerprint,
        ...(options.peer.certificatePath ? { certificatePath: options.peer.certificatePath } : {}),
        timeoutMs: 1_500,
      });
      if (probe.statusCode !== 200) continue;
      const body = JSON.parse(probe.bodyText) as {
        version?: unknown;
        fingerprint?: unknown;
        target?: { hostId?: unknown };
      };
      if (
        body.version === 1 &&
        body.target?.hostId === options.peer.target.hostId &&
        typeof body.fingerprint === 'string' &&
        body.fingerprint.toLowerCase() === options.expectedFingerprint.toLowerCase()
      ) {
        return candidate;
      }
    } catch {
      /* Try next candidate */
    }
  }
  return null;
}

async function executeViaRelayTunnel(
  configDir: string,
  peer: UnifiedPeerEntry,
  credToken: string,
  expectedFingerprint: string,
  options: {
    path: string;
    method: 'GET' | 'POST';
    body?: string | Buffer;
    contentType?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<PinnedRequestResult> {
  if (options.signal?.aborted) {
    throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
  }
  const netStore = new SharedNetworkConfigStore({ configDir });
  const netConfig = netStore.read();
  if (!netConfig.relayUrl || !netConfig.roomSecret) {
    throw Object.assign(new Error('RELAY_NOT_CONFIGURED'), { code: 'RELAY_NOT_CONFIGURED' });
  }
  if (
    peer.relayRoute &&
    peer.relayRoute.roomId &&
    netConfig.roomId &&
    peer.relayRoute.roomId !== netConfig.roomId
  ) {
    throw Object.assign(new Error('RELAY_ROOM_MISMATCH'), { code: 'RELAY_ROOM_MISMATCH' });
  }
  const client = new RelayRoomClient({
    relayUrl: netConfig.relayUrl,
    roomSecret: netConfig.roomSecret,
    accessToken: netConfig.accessToken,
  });
  try {
    const tunnel = await client.openTunnel({
      targetHostId: peer.target.hostId,
      expectedTarget: stripRelayMachineTarget(peer.target),
      expectedFingerprint,
      timeoutMs: options.timeoutMs ?? 12_000,
    });
    try {
      await tunnel.authenticateDevice(credToken, peer.target, options.timeoutMs ?? 10_000);
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer ${credToken}`,
        ...(options.headers ?? {}),
        ...(options.body !== undefined
          ? {
              'content-type':
                options.contentType ??
                (Buffer.isBuffer(options.body) ? 'application/octet-stream' : 'application/json'),
            }
          : {}),
      };
      const res = await tunnel.request({
        method: options.method,
        path: options.path,
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return {
        statusCode: res.statusCode,
        bodyText: res.bodyText,
        endpointUsed: `relay://${netConfig.relayUrl.replace(/^https?:\/\//, '')}/${peer.target.hostId}`,
        peerFingerprint: tunnel.hostFingerprint,
        peerCertPem: tunnel.hostCertPem,
        transportUsed: 'relay',
      };
    } finally {
      tunnel.close('REQUEST_DONE', true);
    }
  } finally {
    client.close();
  }
}

/**
 * Executes an authenticated request respecting active NetworkMode (direct / relay / hybrid).
 * Selects transport by mode BEFORE failing on missing direct routes (supports relay-only peers).
 * Never retries across routes on auth errors (401/403), TLS pin mismatches, or dispatched POST writes.
 */
export async function executeAuthenticatedPeerRequest(
  registry: UnifiedPeerRegistry,
  peer: UnifiedPeerEntry,
  options: {
    path: string;
    method: 'GET' | 'POST';
    body?: string | Buffer;
    bodyFilePath?: string;
    bodyLength?: number;
    contentType?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    allowRouteFailover?: boolean;
    networkMode?: NetworkMode;
    signal?: AbortSignal;
  },
): Promise<{ result: PinnedRequestResult; authKind: 'device-token-v1' | 'legacy-client-key' }> {
  if (options.signal?.aborted) {
    throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
  }
  const cred = registry.resolveCredential(peer);
  if (!cred) {
    throw Object.assign(new Error(`PEER_NOT_AUTHORIZED: ${peer.name} (${peer.target.hostId})`), {
      code: 'PEER_NOT_AUTHORIZED',
      hint: KNOWN_ERROR_HINTS.PEER_NOT_AUTHORIZED,
    });
  }
  const expectedFingerprint = peer.trustedFingerprint ?? peer.fingerprint;
  if (!expectedFingerprint) {
    throw Object.assign(new Error(`PEER_MISSING_TLS_PIN: ${peer.name}`), {
      code: 'INVALID_TLS_PIN',
    });
  }

  let effectiveMode: NetworkMode;
  if (options.networkMode) {
    effectiveMode = options.networkMode;
  } else if (process.env.AGENT_HUB_NETWORK_MODE?.trim()) {
    effectiveMode = parseNetworkMode(process.env.AGENT_HUB_NETWORK_MODE.trim());
  } else {
    try {
      effectiveMode = new SharedNetworkConfigStore({ configDir: registry.configDir }).read()
        .networkMode;
    } catch {
      effectiveMode = 'direct';
    }
  }

  if (effectiveMode === 'relay') {
    if (options.bodyFilePath) {
      throw Object.assign(
        new Error(
          'LEGACY_RELAY_FILE_TOO_LARGE: 旧文件传输协议经 Relay 不支持流式大文件，请升级对端 Host',
        ),
        { code: 'LEGACY_RELAY_FILE_TOO_LARGE' },
      );
    }
    const result = await executeViaRelayTunnel(
      registry.configDir,
      peer,
      cred.token,
      expectedFingerprint,
      options,
    );
    if (result.statusCode === 401 || result.statusCode === 403) {
      throw createPeerHttpError(
        result.statusCode,
        result.bodyText,
        result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
        result.headers,
      );
    }
    return { result, authKind: cred.authKind };
  }

  const endpoints = orderedPeerEndpoints(peer);
  if (endpoints.length === 0) {
    if (effectiveMode === 'hybrid') {
      if (options.bodyFilePath) {
        throw Object.assign(
          new Error(
            'LEGACY_RELAY_FILE_TOO_LARGE: 旧文件传输协议经 Relay 不支持流式大文件，请升级对端 Host',
          ),
          { code: 'LEGACY_RELAY_FILE_TOO_LARGE' },
        );
      }
      const result = await executeViaRelayTunnel(
        registry.configDir,
        peer,
        cred.token,
        expectedFingerprint,
        options,
      );
      if (result.statusCode === 401 || result.statusCode === 403) {
        throw createPeerHttpError(
          result.statusCode,
          result.bodyText,
          result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
          result.headers,
        );
      }
      return { result, authKind: cred.authKind };
    }
    throw Object.assign(new Error(`PEER_NO_ROUTES: ${peer.name}`), { code: 'PEER_NO_ROUTES' });
  }

  let lastErr: unknown;
  const maxAttempts = options.allowRouteFailover === false ? 1 : endpoints.length;
  for (let i = 0; i < maxAttempts; i += 1) {
    const endpointUrl = endpoints[i]!;
    try {
      const result = await pinnedPeerHttpsRequest({
        endpointUrl,
        path: options.path,
        method: options.method,
        expectedFingerprint,
        ...(peer.certificatePath ? { certificatePath: peer.certificatePath } : {}),
        authorization: `Bearer ${cred.token}`,
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.bodyFilePath !== undefined ? { bodyFilePath: options.bodyFilePath } : {}),
        ...(options.bodyLength !== undefined ? { bodyLength: options.bodyLength } : {}),
        ...(options.contentType ? { contentType: options.contentType } : {}),
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (result.statusCode === 401 || result.statusCode === 403) {
        throw createPeerHttpError(
          result.statusCode,
          result.bodyText,
          result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
          result.headers,
        );
      }
      return { result, authKind: cred.authKind };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const wasDispatched = Boolean((error as { dispatched?: unknown })?.dispatched);
      if (options.signal?.aborted || code === 'ABORTED') {
        throw error;
      }
      if (code && NON_FAILOVER_ERROR_CODES.has(code)) {
        throw error;
      }
      if (options.method === 'POST' && wasDispatched) {
        throw error;
      }
      if (
        options.method === 'POST' &&
        code !== 'ECONNREFUSED' &&
        code !== 'EHOSTUNREACH' &&
        code !== 'ENETUNREACH' &&
        code !== 'ENOTFOUND'
      ) {
        throw error;
      }
      lastErr = error;
    }
  }

  if (effectiveMode === 'hybrid' && options.allowRouteFailover !== false) {
    const result = await executeViaRelayTunnel(
      registry.configDir,
      peer,
      cred.token,
      expectedFingerprint,
      options,
    );
    if (result.statusCode === 401 || result.statusCode === 403) {
      throw createPeerHttpError(
        result.statusCode,
        result.bodyText,
        result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
      );
    }
    return { result, authKind: cred.authKind };
  }
  throw lastErr ?? new Error('PEER_UNREACHABLE');
}

export interface AntigravityConversationSummary {
  id: string;
  title: string;
  runState: string;
  archived?: boolean;
  summary?: string;
  projectId?: string;
  projectName?: string;
  createTime?: string;
  updateTime?: string;
  lastActivityAt?: string;
  pinned?: boolean;
  starred?: boolean;
  backgroundTaskCount?: number;
  waitingForApproval?: boolean;
}

export interface AntigravityProjectBrief {
  id: string;
  name: string;
  workspacePath?: string;
}

type RawAntigravityConversationItem = Omit<AntigravityConversationSummary, 'title'> & {
  title?: string;
};

export interface AntigravityConversationsResponse {
  version: 2;
  hostId: string;
  mode: 'machine-v2' | 'bound-v1';
  ready: boolean;
  updatedAt: string | null;
  conversations: RawAntigravityConversationItem[];
  nextCursor?: string | null;
  projects?: Array<{ id?: unknown; name?: unknown; workspacePath?: unknown }>;
  sidebar?: {
    pinned?: Array<{ kind?: unknown; id?: unknown }>;
  };
}

export interface AntigravityStatusResponse {
  capabilities?: string[];
  localOutcome?: 'rejected-busy' | 'unknown';
  version: 1;
  mode?: 'machine-v2' | 'bound-v1';
  target: RuntimeTarget;
  conversationId: string | null;
  ready: boolean;
  phase: 'idle' | 'running' | 'unknown';
  pending: boolean;
  notificationReady: boolean;
  conversationCount?: number;
  operations: Array<{
    operationId: string;
    action?: 'send' | 'create';
    mode?: 'next-turn' | 'queue' | 'steer';
    model?: string;
    effort?: string;
    resolvedModel?: string;
    conversationId: string | null;
    acceptedAt: string;
    state: string;
    queueSource?: string;
    queuePresent?: boolean;
    canExecuteNow?: boolean;
    text?: string;
    attachmentIds?: string[];
    completion?: {
      outcome: 'completed' | 'failed' | 'interrupted' | 'cancelled';
      observedModel?: string;
      modelMatched?: boolean;
      error?: string;
      reply: string;
      finishedAt: string;
    };
  }>;
}

function parseProbeAntigravity(text: string, peer: UnifiedPeerEntry) {
  const status = JSON.parse(text) as AntigravityStatusResponse;
  const target = status?.target;
  if (
    target?.agentId !== 'antigravity' ||
    target.hostId !== peer.target.hostId ||
    !target.workspaceId ||
    !target.runtimeId
  )
    throw Object.assign(new Error('HOST_IDENTITY_MISMATCH'), { code: 'HOST_IDENTITY_MISMATCH' });
  return status;
}

function workspaceHttpError(result: PinnedRequestResult) {
  let code = `HTTP_${result.statusCode}`;
  let message = `WORKSPACE_HTTP_${result.statusCode}`;
  let reason: string | undefined;
  let diagnosticId: string | undefined;
  try {
    const body = JSON.parse(result.bodyText) as Record<string, unknown>;
    if (typeof body.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(body.code)) {
      reason = body.code;
      if (NON_FAILOVER_ERROR_CODES.has(reason) || reason === 'RELAY_AUTH_FAILED') {
        code = reason;
        if (typeof body.error === 'string' && body.error.trim()) message = body.error.trim();
      }
    }
    if (typeof body.diagnosticId === 'string' && UUID_PATTERN.test(body.diagnosticId))
      diagnosticId = body.diagnosticId;
  } catch {
    // Old hosts can reply with plain text.
  }
  return Object.assign(new Error(message), {
    code,
    statusCode: result.statusCode,
    workspace: {
      available: false,
      statusCode: result.statusCode,
      ...(reason ? { reason } : {}),
      ...(diagnosticId ? { diagnosticId } : {}),
    },
  });
}

export async function probeUnifiedPeer(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { allowDegraded?: boolean } = {},
): Promise<{
  peer: UnifiedPeerEntry;
  endpointUsed: string;
  authKind: 'device-token-v1' | 'legacy-client-key';
  capabilities: string[];
  antigravity?: AntigravityStatusResponse;
  workspace?: { available: boolean; statusCode?: number; reason?: string; diagnosticId?: string };
}> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  let workspaceResponse;
  try {
    workspaceResponse = await executeAuthenticatedPeerRequest(registry, peer, {
      path: '/v1/workspace',
      method: 'GET',
      timeoutMs: 8_000,
    });
    if (workspaceResponse.result.statusCode !== 200)
      throw workspaceHttpError(workspaceResponse.result);
  } catch (error) {
    // Only the CLI's node-level probe can report partial availability. Never
    // persist a partial response as a verified Codex workspace or new grants.
    const failure = error as Partial<ReturnType<typeof workspaceHttpError>>;
    if (
      !options.allowDegraded ||
      !['HTTP_503', 'TIMEOUT'].includes(failure.code ?? '') ||
      peer.authorizationMeta?.allowedAgents?.includes('antigravity') === false
    )
      throw error;
    let live;
    try {
      live = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/antigravity?hostId=${encodeURIComponent(peer.target.hostId)}`,
        method: 'GET',
        timeoutMs: 8_000,
      });
    } catch (fallbackError) {
      if (NON_FAILOVER_ERROR_CODES.has((fallbackError as NodeJS.ErrnoException).code ?? ''))
        throw fallbackError;
      throw error;
    }
    if (live.result.statusCode !== 200) throw error;
    const antigravity = parseProbeAntigravity(live.result.bodyText, peer);
    if (antigravity.ready !== true) throw error;
    const capabilities = ['antigravity:desktop:v1'];
    if (antigravity.mode === 'machine-v2') capabilities.push('antigravity:desktop:v2');
    return {
      peer,
      endpointUsed: live.result.endpointUsed,
      authKind: live.authKind,
      capabilities,
      antigravity,
      workspace: failure.workspace ?? { available: false, reason: 'TIMEOUT' },
    };
  }
  const { result, authKind } = workspaceResponse;
  const parsed = JSON.parse(result.bodyText) as {
    host?: { hostId?: unknown; name?: unknown };
    hostId?: unknown;
    capabilities?: unknown;
    authorization?: {
      grantType?: unknown;
      grantId?: unknown;
      grantLabel?: unknown;
      direction?: unknown;
      allowedAgents?: unknown;
      expiresAt?: unknown;
    };
  };
  let authorizationMeta: UnifiedPeerEntry['authorizationMeta'] = peer.authorizationMeta;
  if (parsed.authorization && typeof parsed.authorization === 'object') {
    const a = parsed.authorization;
    const allowedAgents = Array.isArray(a.allowedAgents)
      ? a.allowedAgents.filter(
          (x): x is 'codex' | 'antigravity' => x === 'codex' || x === 'antigravity',
        )
      : undefined;
    authorizationMeta = {
      ...(a.grantType === 'permanent' || a.grantType === 'temporary'
        ? { grantType: a.grantType }
        : {}),
      ...(typeof a.grantId === 'string' ? { grantId: a.grantId } : {}),
      ...(typeof a.grantLabel === 'string' ? { grantLabel: a.grantLabel } : {}),
      ...(a.direction === 'bidirectional' || a.direction === 'unidirectional'
        ? { direction: a.direction }
        : {}),
      ...(allowedAgents && allowedAgents.length > 0 ? { allowedAgents } : {}),
      ...(typeof a.expiresAt === 'string' || a.expiresAt === null
        ? { expiresAt: a.expiresAt }
        : {}),
    };
  }
  const returnedHostId =
    typeof parsed.host?.hostId === 'string'
      ? parsed.host.hostId
      : typeof parsed.hostId === 'string'
        ? parsed.hostId
        : undefined;
  if (returnedHostId && returnedHostId !== peer.target.hostId) {
    throw Object.assign(new Error('HOST_IDENTITY_MISMATCH'), { code: 'HOST_IDENTITY_MISMATCH' });
  }
  const capabilities = Array.isArray(parsed.capabilities)
    ? parsed.capabilities.filter((c): c is string => typeof c === 'string')
    : [];

  let antigravity: AntigravityStatusResponse | undefined;
  let antigravitySummary: UnifiedAntigravitySummary | undefined;
  const hasAntigravityCapability =
    capabilities.includes('antigravity:desktop:v1') ||
    capabilities.includes('antigravity:desktop:v2');
  if (hasAntigravityCapability) {
    const agyRes = await executeAuthenticatedPeerRequest(registry, peer, {
      path: `/v1/antigravity?hostId=${encodeURIComponent(peer.target.hostId)}`,
      method: 'GET',
      timeoutMs: 8_000,
    });
    if (agyRes.result.statusCode === 200) {
      antigravity = parseProbeAntigravity(agyRes.result.bodyText, peer);
      antigravitySummary = {
        ...(antigravity.mode ? { mode: antigravity.mode } : {}),
        ...(antigravity.conversationId ? { conversationId: antigravity.conversationId } : {}),
        ...(typeof antigravity.conversationCount === 'number'
          ? { conversationCount: antigravity.conversationCount }
          : {}),
        target: antigravity.target,
        ready: antigravity.ready,
        phase: antigravity.phase,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  let activeResult = result;
  const mergedRoutes = [...peer.routes];
  if (result.transportUsed === 'tailscale') {
    const expectedFp = peer.trustedFingerprint ?? peer.fingerprint ?? result.peerFingerprint;
    const lanEndpoint = await discoverReachableLanEndpoint({
      peer,
      seedEndpointUrl: result.endpointUsed,
      expectedFingerprint: expectedFp,
    });
    if (lanEndpoint) {
      const cred = registry.resolveCredential(peer);
      if (cred) {
        try {
          const lanRes = await pinnedPeerHttpsRequest({
            endpointUrl: lanEndpoint,
            path: '/v1/workspace',
            method: 'GET',
            expectedFingerprint: expectedFp,
            ...(peer.certificatePath ? { certificatePath: peer.certificatePath } : {}),
            authorization: `Bearer ${cred.token}`,
            timeoutMs: 3_000,
          });
          if (lanRes.statusCode === 200) {
            const lanParsed = JSON.parse(lanRes.bodyText) as {
              host?: { hostId?: unknown };
              hostId?: unknown;
            };
            const lanHostId =
              typeof lanParsed.host?.hostId === 'string'
                ? lanParsed.host.hostId
                : typeof lanParsed.hostId === 'string'
                  ? lanParsed.hostId
                  : undefined;
            if (!lanHostId || lanHostId === peer.target.hostId) {
              activeResult = lanRes;
              if (!mergedRoutes.some((r) => r.endpoint === lanEndpoint)) {
                mergedRoutes.unshift({ kind: 'lan', endpoint: lanEndpoint, active: true });
              }
            }
          }
        } catch {
          /* Keep verified Tailscale route if LAN workspace probe fails. */
        }
      }
    }
  }

  const now = new Date().toISOString();
  const certPath = registry.saveCertificatePem(peer.target.hostId, activeResult.peerCertPem);
  const updated = registry.upsertPeer({
    ...peer,
    capabilities,
    ...(hasAntigravityCapability ? { supportsAntigravity: true } : {}),
    ...(antigravitySummary ? { antigravity: antigravitySummary } : {}),
    ...(authorizationMeta ? { authorizationMeta } : {}),
    certificatePath: certPath,
    trustedFingerprint: activeResult.peerFingerprint,
    fingerprint: activeResult.peerFingerprint,
    certificateChanged: false,
    authorizationStatus: 'authorized',
    authKind,
    lastVerifiedAt: now,
    routes: mergedRoutes.map((r) => ({
      ...r,
      active: r.endpoint === activeResult.endpointUsed,
      ...(r.endpoint === activeResult.endpointUsed ? { lastVerifiedAt: now } : {}),
    })),
  });

  return {
    peer: updated,
    endpointUsed: activeResult.endpointUsed,
    authKind,
    capabilities,
    ...(antigravity ? { antigravity } : {}),
  };
}

export async function fetchPeerAntigravityStatus(
  registry: UnifiedPeerRegistry,
  selector: string,
  operationId?: string,
): Promise<{
  peerId: string;
  hostId: string;
  name: string;
  endpointUsed: string;
  status: AntigravityStatusResponse;
}> {
  if (operationId !== undefined && !UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({ hostId: peer.target.hostId });
  if (operationId) qs.set('operationId', operationId);
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/antigravity?${qs.toString()}`,
    method: 'GET',
    timeoutMs: 8_000,
  });
  if (result.statusCode !== 200) {
    throw Object.assign(new Error(`ANTIGRAVITY_HTTP_${result.statusCode}`), {
      code: `ANTIGRAVITY_HTTP_${result.statusCode}`,
    });
  }
  const status = JSON.parse(result.bodyText) as AntigravityStatusResponse;
  delete status.localOutcome;
  if (
    operationId &&
    !status.operations.some((op) => op.operationId === operationId.toLowerCase())
  ) {
    const file = join(registry.operationsDir, `antigravity-${operationId.toLowerCase()}.json`);
    if (existsSync(file)) {
      assertSafePrivateRead(file);
      const record = JSON.parse(readFileSync(file, 'utf8')) as AntigravityLedgerRecord;
      if (
        record.hostId === peer.target.hostId &&
        record.operationId === operationId.toLowerCase()
      ) {
        status.localOutcome =
          record.lastState === 'rejected-busy' && record.payloadSha256
            ? 'rejected-busy'
            : 'unknown';
      }
    }
  }
  return {
    peerId: peer.id,
    hostId: peer.target.hostId,
    name: peer.name,
    endpointUsed: result.endpointUsed,
    status,
  };
}

interface AntigravityModel {
  id: string;
  name: string;
  supportedEfforts: string[];
  defaultEffort?: string;
}

function supportsAntigravityEffort(status: AntigravityStatusResponse) {
  return (
    status.mode === 'machine-v2' &&
    status.capabilities?.includes('antigravity:effort:v1') &&
    status.capabilities.includes('antigravity:write:v3')
  );
}

async function readAntigravityModels(
  registry: UnifiedPeerRegistry,
  peer: UnifiedPeerEntry,
  status: AntigravityStatusResponse,
) {
  const { target } = status;
  if (
    target?.agentId !== 'antigravity' ||
    target.hostId !== peer.target.hostId ||
    !target.workspaceId ||
    !target.runtimeId
  ) {
    throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
    });
  }
  const qs = new URLSearchParams({ hostId: peer.target.hostId, target: JSON.stringify(target) });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/antigravity/models?${qs}`,
    method: 'GET',
    timeoutMs: 8000,
  });
  if (result.statusCode !== 200) {
    throw Object.assign(new Error(`ANTIGRAVITY_MODELS_HTTP_${result.statusCode}`), {
      code: `ANTIGRAVITY_HTTP_${result.statusCode}`,
    });
  }
  const data = JSON.parse(result.bodyText) as {
    models: AntigravityModel[];
    effortModels?: AntigravityModel[];
  };
  const groups =
    supportsAntigravityEffort(status) && Array.isArray(data.effortModels) ? data.effortModels : [];
  return { aliases: data.models, groups };
}

export async function fetchPeerAntigravityModels(registry: UnifiedPeerRegistry, selector: string) {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const { status } = await fetchPeerAntigravityStatus(registry, selector);
  const { aliases, groups } = await readAntigravityModels(registry, peer, status);
  return {
    hostId: peer.target.hostId,
    ready: status.ready,
    mode: status.mode,
    models: [...aliases, ...groups],
  };
}

export async function listPeerAntigravityConversations(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: ConversationListFilterOptions = {},
): Promise<{
  peerId: string;
  hostId: string;
  name: string;
  endpointUsed: string;
  mode: 'machine-v2' | 'bound-v1';
  ready: boolean;
  updatedAt: string | null;
  totalConversations: number;
  totalMatched: number;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  summary: ConversationSummaryCounts;
  appliedFilters: ConversationFilterResult<AntigravityConversationSummary>['appliedFilters'];
  timestampCoverage: ConversationFilterResult<AntigravityConversationSummary>['timestampCoverage'];
  missingTimestampCount: number;
  archivedSupportedBySource?: boolean;
  note?: string;
  projects?: AntigravityProjectBrief[];
  conversations: AntigravityConversationSummary[];
}> {
  const filters = normalizeConversationFilters(options);
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50) || 50));
  const offset = Math.max(0, Math.floor(options.offset ?? 0) || 0);
  const shouldScanAll = filters.hasNonDefaultFilter || offset > 0 || limit > 50;
  const maxPages = shouldScanAll ? 20 : 1;
  const pageLimit = shouldScanAll ? 100 : Math.max(limit, 50);

  const collected: RawAntigravityConversationItem[] = [];
  const seenIds = new Set<string>();
  const sidebarPinnedThreadIds = new Set<string>();
  const projectMap = new Map<string, AntigravityProjectBrief>();
  let cursor: string | undefined;
  let lastData: AntigravityConversationsResponse | undefined;
  let lastEndpointUsed = '';
  let sourceHasMore = false;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const qs = new URLSearchParams({ hostId: peer.target.hostId, limit: String(pageLimit) });
    if (cursor) qs.set('cursor', cursor);
    const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
      path: `/v1/antigravity/conversations?${qs.toString()}`,
      method: 'GET',
      timeoutMs: 8_000,
    });
    if (result.statusCode !== 200) {
      throw Object.assign(new Error(`ANTIGRAVITY_CONVERSATIONS_HTTP_${result.statusCode}`), {
        code: `ANTIGRAVITY_HTTP_${result.statusCode}`,
      });
    }
    const data = JSON.parse(result.bodyText) as AntigravityConversationsResponse;
    lastData = data;
    lastEndpointUsed = result.endpointUsed;
    if (Array.isArray(data.sidebar?.pinned)) {
      for (const item of data.sidebar.pinned) {
        if (item?.kind === 'thread' && typeof item.id === 'string' && item.id) {
          sidebarPinnedThreadIds.add(item.id);
        }
      }
    }
    if (Array.isArray(data.projects)) {
      for (const p of data.projects) {
        if (typeof p.id === 'string' && p.id) {
          projectMap.set(p.id, {
            id: p.id,
            name: typeof p.name === 'string' && p.name ? p.name : p.id,
            ...(typeof p.workspacePath === 'string' ? { workspacePath: p.workspacePath } : {}),
          });
        }
      }
    }
    const rows = Array.isArray(data.conversations) ? data.conversations : [];
    for (const row of rows) {
      if (!row || typeof row.id !== 'string' || seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      collected.push(row);
    }
    const next = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
    if (!next || rows.length === 0) {
      sourceHasMore = false;
      break;
    }
    // Antigravity directory is sorted descending by updateTime ?? createTime.
    // When filtering by updated time with a lower bound, stop scanning once older than sinceMs.
    if (filters.sinceMs !== undefined && filters.timeField === 'updated') {
      const lastRow = rows[rows.length - 1];
      const lastTs = normalizeIsoTimestamp(lastRow?.updateTime ?? lastRow?.createTime);
      if (lastTs && Date.parse(lastTs) < filters.sinceMs) {
        sourceHasMore = false;
        break;
      }
    }
    if (pageIndex === maxPages - 1) {
      sourceHasMore = true;
      break;
    }
    cursor = next;
  }

  const enriched: AntigravityConversationSummary[] = collected.map((row) => {
    const project = row.projectId ? projectMap.get(row.projectId) : undefined;
    const summaryText =
      typeof row.summary === 'string' && row.summary.length > 160
        ? `${row.summary.slice(0, 160)}...`
        : row.summary;
    const isPinned = row.pinned === true || sidebarPinnedThreadIds.has(row.id);
    return {
      ...listAttention(row.runState, undefined, row.waitingForApproval === true),
      id: row.id,
      title: typeof row.title === 'string' ? row.title : '',
      ...(summaryText ? { summary: summaryText } : {}),
      ...(row.projectId ? { projectId: row.projectId } : {}),
      ...(project?.name ? { projectName: project.name } : {}),
      runState: row.runState,
      ...(row.updateTime ? { updateTime: row.updateTime } : {}),
      ...(row.createTime ? { createTime: row.createTime } : {}),
      ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : {}),
      ...(row.archived === true ? { archived: true } : {}),
      ...(isPinned ? { pinned: true } : {}),
      ...(row.starred === true ? { starred: true } : {}),
      ...(typeof row.backgroundTaskCount === 'number' && row.backgroundTaskCount > 0
        ? { backgroundTaskCount: row.backgroundTaskCount }
        : {}),
      ...(row.waitingForApproval === true ? { waitingForApproval: true } : {}),
    };
  });

  const filtered = filterConversations(
    enriched,
    (conv) => ({
      id: conv.id,
      title: conv.title,
      summary: conv.summary,
      projectId: conv.projectId ?? null,
      archived: conv.archived === true,
      pinned: conv.pinned === true,
      state: conv.runState,
      waitingForApproval: conv.waitingForApproval === true,
      backgroundTaskCount: conv.backgroundTaskCount,
      updatedAt: normalizeIsoTimestamp(conv.updateTime ?? conv.lastActivityAt ?? conv.createTime),
      createdAt: normalizeIsoTimestamp(conv.createTime),
    }),
    filters,
  );

  const page = filtered.items.slice(offset, offset + limit);
  const hasMore = offset + page.length < filtered.totalMatched || sourceHasMore;
  const archivedRequested = filters.archived === 'archived' || filters.archived === 'all';
  const note = archivedRequested
    ? 'Antigravity Host sidecar directory currently syncs non-archived conversations only (includeArchived: false).'
    : filters.hasTimeFilter && filtered.timestampCoverage !== 'full'
      ? `Some conversations (${filtered.missingTimestampCount}) lacked timestamps and were excluded from time filtering.`
      : undefined;

  return {
    peerId: peer.id,
    hostId: peer.target.hostId,
    name: peer.name,
    endpointUsed: lastEndpointUsed,
    mode: lastData?.mode ?? 'machine-v2',
    ready: lastData?.ready ?? false,
    updatedAt: lastData?.updatedAt ?? null,
    totalConversations: filtered.totalBeforeFilter,
    totalMatched: filtered.totalMatched,
    offset,
    hasMore,
    ...(offset + page.length < filtered.totalMatched ? { nextOffset: offset + page.length } : {}),
    summary: filtered.summary,
    appliedFilters: filtered.appliedFilters,
    timestampCoverage: filtered.timestampCoverage,
    missingTimestampCount: filtered.missingTimestampCount,
    ...(archivedRequested ? { archivedSupportedBySource: false } : {}),
    ...(note ? { note } : {}),
    ...(options.includeProjects === true && projectMap.size > 0
      ? { projects: [...projectMap.values()] }
      : {}),
    conversations: page,
  };
}

// Only these Host guards precede intake. An incomplete intake or ID collision
// can belong to an already dispatched command, even if GET has no receipt yet.
type AntigravityBusyReason =
  'turn_ended' | 'turn_changed' | 'earlier_operation_pending' | 'sidecar_not_ready' | 'busy';

function parseBusyRejection(
  body: string,
): { reason: AntigravityBusyReason; message: string } | null {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    const error = typeof parsed.error === 'string' ? parsed.error : '';
    if (error === '当前任务已结束，无需立即追加，请直接发送') {
      return { reason: 'turn_ended', message: error };
    }
    if (error === '当前运行任务已变化，请刷新后再试') {
      return { reason: 'turn_changed', message: error };
    }
    if (
      error === 'An earlier operation on this Antigravity conversation is pending' ||
      error === 'An earlier Antigravity operation is still pending'
    ) {
      return { reason: 'earlier_operation_pending', message: error };
    }
    if (
      error === 'Antigravity desktop is not ready for a new message' ||
      error === 'Antigravity sidecar is not ready'
    ) {
      return { reason: 'sidecar_not_ready', message: error };
    }
    return null;
  } catch {
    return null;
  }
}

interface AntigravityLedgerRecord {
  intentSha256?: string;
  payloadSha256?: string;
  version: 1;
  kind: 'antigravity-send';
  operationId: string;
  hostId: string;
  action?: 'send' | 'create';
  conversationId: string | null;
  target: RuntimeTarget;
  textSha256: string;
  explicitModel?: string;
  explicitEffort?: string;
  resolvedModel?: string;
  resolvedEffort?: string;
  createdAt: string;
  submitted: boolean;
  lastState?: string;
}

export async function sendPeerAntigravityMessage(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    operationId?: string;
    mode?: 'auto' | 'next-turn' | 'queue' | 'steer';
    expectedTurnId?: string;
    action?: 'send' | 'create';
    conversationId?: string;
    title?: string;
    model?: string;
    effort?: string;
    defaultModelConfig?: AgentDefaultModelConfig;
    resolveDefaultModelConfig?: () => AgentDefaultModelConfig | undefined;
    projectId?: string;
    asUser?: boolean;
    text: string;
    waitForCompletion?: boolean;
    timeoutMs?: number;
  },
): Promise<{
  operationId: string;
  hostId: string;
  action: 'send' | 'create';
  conversationId: string | null;
  endpointUsed: string;
  reusedExisting: boolean;
  receipt: AntigravityStatusResponse['operations'][number] | Record<string, unknown>;
}> {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const requestedConversationId = options.conversationId?.trim().toLowerCase();
  if (requestedConversationId !== undefined && !UUID_PATTERN.test(requestedConversationId)) {
    throw Object.assign(new Error('INVALID_CONVERSATION_ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  if (options.action === 'create' && requestedConversationId !== undefined) {
    throw Object.assign(new Error('CONVERSATION_ID_FORBIDDEN_FOR_CREATE'), {
      code: 'INVALID_ARGUMENT',
    });
  }
  if (
    options.action === 'create' &&
    ((options.mode !== undefined && options.mode !== 'auto' && options.mode !== 'next-turn') ||
      options.expectedTurnId !== undefined)
  ) {
    throw Object.assign(
      new Error('queue/steer modes and --expected-turn-id are only valid for antigravity send'),
      { code: 'INVALID_ARGUMENT' },
    );
  }
  const mode = validateSendMode(options.mode);
  let expectedTurnId: string | undefined;
  if (mode === 'steer') {
    if (
      options.effort !== undefined ||
      options.model !== undefined ||
      options.title !== undefined ||
      options.asUser === false
    ) {
      throw Object.assign(
        new Error(
          'STEER_CANNOT_CHANGE_GENERATION_SETTINGS: --mode steer appends to the active turn and cannot override --model, --effort, --title, or --as-system',
        ),
        { code: 'STEER_CANNOT_CHANGE_GENERATION_SETTINGS' },
      );
    }
    if (options.expectedTurnId !== undefined) {
      const trimmedTurn = options.expectedTurnId.trim();
      if (!trimmedTurn || trimmedTurn.length > 160) {
        throw Object.assign(new Error('INVALID_EXPECTED_TURN_ID'), {
          code: 'INVALID_EXPECTED_TURN_ID',
        });
      }
      expectedTurnId = trimmedTurn;
    }
  } else if (options.expectedTurnId !== undefined) {
    throw Object.assign(new Error('EXPECTED_TURN_ONLY_FOR_IMMEDIATE_INPUT'), {
      code: 'EXPECTED_TURN_ONLY_FOR_IMMEDIATE_INPUT',
    });
  }
  const normalizedText = validateMessageText(options.text, 'antigravity');
  const textSha = sha256Hex(normalizedText);
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `antigravity-${operationId}.json`);

  let ledger: AntigravityLedgerRecord | undefined;
  let effectiveModel: string | undefined;
  let effectiveEffortRaw: string | undefined;
  let callerMatchesSavedExplicit = false;

  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as AntigravityLedgerRecord;
    callerMatchesSavedExplicit =
      options.model === ledger.explicitModel && options.effort === ledger.explicitEffort;
    if (
      callerMatchesSavedExplicit &&
      (ledger.resolvedModel !== undefined || ledger.resolvedEffort !== undefined)
    ) {
      effectiveModel = ledger.resolvedModel;
      effectiveEffortRaw = ledger.resolvedEffort;
    } else {
      // For conflict detection on explicit retries (e.g. changing only --effort on a default-resolved op),
      // anchor omitted model to the ledger's resolvedModel so intent comparison raises OPERATION_ID_CONFLICT
      // rather than masking a conflict behind INVALID_ARGUMENT.
      effectiveModel = options.model !== undefined ? options.model : ledger.resolvedModel;
      effectiveEffortRaw = options.effort;
    }
  } else if (options.action === 'create') {
    const defaultModelCfg = options.defaultModelConfig ?? options.resolveDefaultModelConfig?.();
    if (defaultModelCfg) {
      const resolved = resolveEffectiveModelAndEffort(
        defaultModelCfg,
        {
          ...(options.model !== undefined ? { model: options.model } : {}),
          ...(options.effort !== undefined ? { effort: options.effort } : {}),
        },
        { requireModelForEffort: true },
      );
      effectiveModel = resolved.model;
      effectiveEffortRaw = resolved.effort;
    } else {
      effectiveModel = options.model;
      effectiveEffortRaw = options.effort;
    }
  } else {
    effectiveModel = options.model;
    effectiveEffortRaw = options.effort;
  }

  const effort = effectiveEffortRaw?.toLowerCase();
  const intentSha256 = sha256Hex(
    JSON.stringify([
      options.action,
      requestedConversationId,
      options.title,
      effectiveModel,
      options.projectId,
      options.action === 'send' ? (options.asUser ?? true) : options.asUser,
      mode,
      textSha,
      // Do not change the fingerprint of pre-effort or pre-expectedTurnId requests.
      ...(effort !== undefined ? [effort] : []),
      ...(expectedTurnId !== undefined ? [`turn:${expectedTurnId}`] : []),
    ]),
  );

  if (ledger) {
    if (
      ledger.operationId !== operationId ||
      ((effort !== undefined || mode === 'steer' || expectedTurnId !== undefined) &&
        !ledger.intentSha256) ||
      (ledger.intentSha256 !== undefined && ledger.intentSha256 !== intentSha256) ||
      ledger.hostId !== peer.target.hostId ||
      ledger.textSha256 !== textSha ||
      (options.action && ledger.action && ledger.action !== options.action) ||
      (requestedConversationId &&
        ledger.conversationId &&
        ledger.conversationId !== requestedConversationId)
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
  }

  if (
    effort !== undefined &&
    (!effectiveModel ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(effectiveModel) ||
      !/^[a-z][a-z0-9_]{0,23}$/.test(effort) ||
      options.asUser === false ||
      (ledger !== undefined && !callerMatchesSavedExplicit && options.model === undefined))
  ) {
    throw Object.assign(new Error('Use --model <id> --effort <level> with create or user send'), {
      code: 'INVALID_ARGUMENT',
    });
  }

  if (ledger) {
    // Never blind-replay an already-recorded Antigravity operation: query its real receipt first!
    const existingStatus = await fetchPeerAntigravityStatus(registry, selector, operationId);
    const existingReceipt = existingStatus.status.operations.find(
      (op) => op.operationId === operationId,
    );
    if (existingReceipt) {
      const effectiveAction = existingReceipt.action ?? ledger.action ?? 'send';
      if (options.waitForCompletion && !existingReceipt.completion) {
        const waited = await waitAntigravityReceipt(
          registry,
          selector,
          operationId,
          options.timeoutMs ?? 90_000,
        );
        return {
          operationId,
          hostId: peer.target.hostId,
          action: waited.receipt.action ?? effectiveAction,
          conversationId:
            waited.receipt.conversationId ??
            existingStatus.status.conversationId ??
            ledger.conversationId ??
            null,
          endpointUsed: waited.endpointUsed,
          reusedExisting: true,
          receipt: waited.receipt,
        };
      }
      return {
        operationId,
        hostId: peer.target.hostId,
        action: effectiveAction,
        conversationId:
          existingReceipt.conversationId ??
          existingStatus.status.conversationId ??
          ledger.conversationId ??
          null,
        endpointUsed: existingStatus.endpointUsed,
        reusedExisting: true,
        receipt: existingReceipt,
      };
    }
    if (ledger.lastState !== 'rejected-busy' || !ledger.payloadSha256 || !ledger.intentSha256) {
      throw Object.assign(new Error('ANTIGRAVITY_OPERATION_OUTCOME_UNKNOWN'), {
        code: 'OPERATION_OUTCOME_UNKNOWN',
      });
    }
  }

  if (!ledger) checkCoordinationHeader(normalizedText);
  // Fetch fresh Antigravity binding to verify mode, target & conversationId before POST
  const fresh = await fetchPeerAntigravityStatus(registry, selector);
  if (!fresh.status.target) {
    throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
    });
  }

  const isV2 = fresh.status.mode === 'machine-v2';
  if (effort !== undefined) {
    if (!supportsAntigravityEffort(fresh.status)) {
      throw Object.assign(new Error('Antigravity Host or sidecar has no active effort catalog'), {
        code: 'ANTIGRAVITY_EFFORT_UNAVAILABLE',
      });
    }
    const { groups } = await readAntigravityModels(registry, peer, fresh.status);
    const selected = groups.find((group) => group.id === effectiveModel);
    if (!Array.isArray(selected?.supportedEfforts) || !selected.supportedEfforts.includes(effort)) {
      throw Object.assign(
        new Error('Choose a supported pair from agent-hub antigravity models --peer <hostId>'),
        { code: 'ANTIGRAVITY_EFFORT_UNSUPPORTED' },
      );
    }
  }
  const canQueue = isV2 && fresh.status.capabilities?.includes('antigravity:queue:v1');
  if (mode === 'queue' && !canQueue) {
    throw Object.assign(new Error('ANTIGRAVITY_QUEUE_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_QUEUE_UNAVAILABLE',
    });
  }
  const canSteer = isV2 && fresh.status.capabilities?.includes('antigravity:steer:v1');
  if (mode === 'steer' && !canSteer) {
    throw Object.assign(
      new Error(
        'ANTIGRAVITY_STEER_UNAVAILABLE: Target Antigravity Host does not advertise antigravity:steer:v1',
      ),
      {
        code: 'ANTIGRAVITY_STEER_UNAVAILABLE',
      },
    );
  }
  let resolvedAction: 'send' | 'create';
  let targetConversationId: string | null;
  let payload: string;

  if (isV2) {
    resolvedAction = options.action ?? (requestedConversationId ? 'send' : 'create');
    if (resolvedAction !== 'send' && (mode === 'queue' || mode === 'steer')) {
      throw Object.assign(
        new Error(
          'CONVERSATION_ID_REQUIRED: Specify --conversation-id <uuid> (from "agent-hub antigravity list") for queue or steer',
        ),
        { code: 'CONVERSATION_ID_REQUIRED' },
      );
    }
    if (resolvedAction === 'send') {
      targetConversationId = requestedConversationId ?? fresh.status.conversationId ?? null;
      if (!targetConversationId) {
        throw Object.assign(
          new Error(
            'CONVERSATION_ID_REQUIRED: Specify --conversation-id <uuid> (from "agent-hub antigravity list") or use "agent-hub antigravity create"',
          ),
          { code: 'CONVERSATION_ID_REQUIRED' },
        );
      }
    } else {
      targetConversationId = null;
    }
    const resolvedAsUser = resolvedAction === 'send' ? (options.asUser ?? true) : options.asUser;
    const useStrictV3 =
      effort !== undefined ||
      (mode === 'steer' && Boolean(fresh.status.capabilities?.includes('antigravity:write:v3')));
    const wireDeliveryMode =
      resolvedAction === 'send'
        ? mode === 'steer'
          ? 'steer'
          : canQueue && mode !== 'next-turn'
            ? 'queue'
            : undefined
        : undefined;
    payload = JSON.stringify({
      ...(useStrictV3
        ? {
            version: 3,
            target: fresh.status.target,
            ...(effort !== undefined ? { effort } : {}),
          }
        : { version: 2 }),
      hostId: peer.target.hostId,
      action: resolvedAction,
      ...(wireDeliveryMode ? { mode: wireDeliveryMode } : {}),
      ...(wireDeliveryMode === 'steer' && expectedTurnId ? { expectedTurnId } : {}),
      ...(targetConversationId ? { conversationId: targetConversationId } : {}),
      ...(options.title ? { title: options.title } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(resolvedAsUser !== undefined ? { asUser: resolvedAsUser } : {}),
      operationId,
      text: normalizedText,
    });
  } else {
    if (options.action === 'create') {
      throw Object.assign(
        new Error('ANTIGRAVITY_V2_REQUIRED: Peer is running legacy v1 single-conversation mode'),
        { code: 'ANTIGRAVITY_V2_REQUIRED' },
      );
    }
    if (!fresh.status.conversationId) {
      throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
        code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
      });
    }
    if (requestedConversationId && requestedConversationId !== fresh.status.conversationId) {
      throw Object.assign(new Error('ANTIGRAVITY_CONVERSATION_MISMATCH'), {
        code: 'ANTIGRAVITY_CONVERSATION_MISMATCH',
      });
    }
    resolvedAction = 'send';
    targetConversationId = fresh.status.conversationId;
    payload = JSON.stringify({
      version: 1,
      hostId: peer.target.hostId,
      target: fresh.status.target,
      conversationId: targetConversationId,
      operationId,
      text: normalizedText,
    });
  }

  const payloadSha256 = sha256Hex(payload);
  if (
    ledger &&
    (ledger.payloadSha256 !== payloadSha256 ||
      ledger.target.runtimeId !== fresh.status.target.runtimeId ||
      ledger.target.workspaceId !== fresh.status.target.workspaceId ||
      ledger.target.agentId !== fresh.status.target.agentId ||
      ledger.target.hostId !== fresh.status.target.hostId)
  ) {
    throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
  }
  const nextLedger: AntigravityLedgerRecord = {
    intentSha256,
    payloadSha256,
    version: 1,
    kind: 'antigravity-send',
    operationId,
    hostId: peer.target.hostId,
    action: resolvedAction,
    conversationId: targetConversationId,
    target: fresh.status.target,
    textSha256: textSha,
    ...(options.model !== undefined ? { explicitModel: options.model } : {}),
    ...(options.effort !== undefined ? { explicitEffort: options.effort } : {}),
    ...(effectiveModel !== undefined ? { resolvedModel: effectiveModel } : {}),
    ...(effort !== undefined ? { resolvedEffort: effort } : {}),
    createdAt: ledger?.createdAt ?? new Date().toISOString(),
    submitted: true,
  };
  // Serialize the local read/replace across CLI processes after the async GETs.
  const lock = ledgerPath + '.lock';
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const current = existsSync(ledgerPath)
      ? JSON.parse(readFileSync(ledgerPath, 'utf8'))
      : undefined;
    if (JSON.stringify(current) !== JSON.stringify(ledger)) {
      throw Object.assign(new Error('ANTIGRAVITY_OPERATION_OUTCOME_UNKNOWN'), {
        code: 'OPERATION_OUTCOME_UNKNOWN',
      });
    }
    writeAtomicPrivateFile(ledgerPath, JSON.stringify(nextLedger, null, 2) + '\n');
  } finally {
    closeSync(fd);
    rmSync(lock);
  }

  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/antigravity?hostId=${encodeURIComponent(peer.target.hostId)}`,
    method: 'POST',
    body: payload,
    timeoutMs: 12_000,
    allowRouteFailover: true,
  });

  if (result.statusCode !== 200) {
    const busyInfo = result.statusCode === 409 ? parseBusyRejection(result.bodyText) : null;
    if (busyInfo) {
      writeAtomicPrivateFile(
        ledgerPath,
        // Keep submitted=true as the replay fence for older CLI versions.
        JSON.stringify({ ...nextLedger, lastState: 'rejected-busy' }, null, 2) + '\n',
      );
      throw Object.assign(
        new Error(`ANTIGRAVITY_REJECTED_BUSY operationId=${operationId}: ${busyInfo.message}`),
        {
          code: 'ANTIGRAVITY_REJECTED_BUSY',
          busyReason: busyInfo.reason,
          serverMessage: busyInfo.message,
        },
      );
    }
    throw createPeerHttpError(
      result.statusCode,
      result.bodyText,
      `ANTIGRAVITY_HTTP_${result.statusCode}`,
      result.headers,
    );
  }

  const receipt = JSON.parse(result.bodyText) as AntigravityStatusResponse['operations'][number];
  if (options.waitForCompletion && !receipt.completion) {
    const waited = await waitAntigravityReceipt(
      registry,
      selector,
      operationId,
      options.timeoutMs ?? 90_000,
    );
    return {
      operationId,
      hostId: peer.target.hostId,
      action: waited.receipt.action ?? resolvedAction,
      conversationId: waited.receipt.conversationId ?? targetConversationId ?? null,
      endpointUsed: waited.endpointUsed,
      reusedExisting: false,
      receipt: waited.receipt,
    };
  }
  return {
    operationId,
    hostId: peer.target.hostId,
    action: receipt.action ?? resolvedAction,
    conversationId: receipt.conversationId ?? targetConversationId ?? null,
    endpointUsed: result.endpointUsed,
    reusedExisting: false,
    receipt,
  };
}

async function waitAntigravityReceipt(
  registry: UnifiedPeerRegistry,
  selector: string,
  operationId: string,
  timeoutMs: number,
): Promise<{
  endpointUsed: string;
  receipt: AntigravityStatusResponse['operations'][number];
}> {
  const deadline = Date.now() + Math.max(2_000, timeoutMs);
  let lastEndpoint = '';
  let lastReceipt: AntigravityStatusResponse['operations'][number] | undefined;
  while (Date.now() < deadline) {
    const polled = await fetchPeerAntigravityStatus(registry, selector, operationId);
    lastEndpoint = polled.endpointUsed;
    const found = polled.status.operations.find((op) => op.operationId === operationId);
    if (found) {
      lastReceipt = found;
      if (found.completion || found.state === 'uncertain') {
        return { endpointUsed: lastEndpoint, receipt: found };
      }
    }
    await new Promise((r) => setTimeout(r, 1_500));
  }
  if (!lastReceipt) {
    throw Object.assign(new Error('ANTIGRAVITY_WAIT_TIMEOUT'), { code: 'WAIT_TIMEOUT' });
  }
  return { endpointUsed: lastEndpoint, receipt: lastReceipt };
}

export interface CodexWorkspaceThreadBrief {
  id: string;
  title: string;
  projectId: string | null;
  projectName?: string;
  state: string;
  archived?: boolean;
  pinned?: boolean;
  updatedAt?: string;
  createdAt?: string;
  lastTurnStatus?: string;
  lastTurnCompletedAt?: string;
  pendingAsyncQuestionCount?: number;
}

export async function fetchPeerCodexWorkspace(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: ConversationListFilterOptions = {},
): Promise<{
  hostId: string;
  name: string;
  endpointUsed: string;
  totalProjects: number;
  totalThreads: number;
  totalCatalogThreads: number;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  summary: ConversationSummaryCounts;
  appliedFilters: ConversationFilterResult<CodexWorkspaceThreadBrief>['appliedFilters'];
  timestampCoverage: ConversationFilterResult<CodexWorkspaceThreadBrief>['timestampCoverage'];
  missingTimestampCount: number;
  pinnedSupportedBySource?: boolean;
  note?: string;
  projects?: Array<{ id: string; name: string; pinned?: boolean }>;
  threads: CodexWorkspaceThreadBrief[];
}> {
  const filters = normalizeConversationFilters(options);
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/workspace',
    method: 'GET',
    timeoutMs: 10_000,
  });
  if (result.statusCode !== 200) throw workspaceHttpError(result);
  const data = JSON.parse(result.bodyText) as {
    projects?: Array<{ id?: unknown; name?: unknown }>;
    sidebar?: {
      pinned?: Array<{ kind?: unknown; id?: unknown }>;
    };
    pinnedThreadIds?: unknown[];
    threads?: Array<{
      id?: unknown;
      title?: unknown;
      projectId?: unknown;
      state?: unknown;
      archived?: unknown;
      pinned?: unknown;
      updatedAt?: unknown;
      createdAt?: unknown;
      lastTurnStatus?: unknown;
      lastTurnCompletedAt?: unknown;
      pendingAsyncQuestionCount?: unknown;
    }>;
  };
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20) || 20));
  const offset = Math.max(0, Math.floor(options.offset ?? 0) || 0);
  const pinnedThreadIds = new Set<string>();
  const pinnedProjectIds = new Set<string>();
  const hasSidebarPinned = Boolean(data.sidebar && Array.isArray(data.sidebar.pinned));
  if (hasSidebarPinned) {
    for (const entry of data.sidebar!.pinned!) {
      if (entry?.kind === 'thread' && typeof entry.id === 'string' && entry.id) {
        pinnedThreadIds.add(entry.id);
      } else if (entry?.kind === 'project' && typeof entry.id === 'string' && entry.id) {
        pinnedProjectIds.add(entry.id);
      }
    }
  }
  const hasLegacyPinnedThreadIds = Array.isArray(data.pinnedThreadIds);
  if (hasLegacyPinnedThreadIds) {
    for (const id of data.pinnedThreadIds!) {
      if (typeof id === 'string' && id) pinnedThreadIds.add(id);
    }
  }
  const hasThreadLevelPinned = (data.threads ?? []).some((t) => typeof t.pinned === 'boolean');
  const hasPinnedMetadata = hasSidebarPinned || hasLegacyPinnedThreadIds || hasThreadLevelPinned;

  const projects = (data.projects ?? [])
    .filter((p) => typeof p.id === 'string' && typeof p.name === 'string')
    .map((p) => ({
      id: p.id as string,
      name: p.name as string,
      ...(pinnedProjectIds.has(p.id as string) ? { pinned: true } : {}),
    }));
  const projectNames = new Map(projects.map((p) => [p.id, p.name]));

  const catalogThreads: CodexWorkspaceThreadBrief[] = (data.threads ?? [])
    .filter((t) => typeof t.id === 'string')
    .map((t) => {
      const id = t.id as string;
      const projectId = typeof t.projectId === 'string' ? t.projectId : null;
      const projectName = projectId ? projectNames.get(projectId) : undefined;
      const archived = t.archived === true;
      const pinned = t.pinned === true || pinnedThreadIds.has(id);
      const lastTurnCompletedAt = normalizeIsoTimestamp(t.lastTurnCompletedAt);
      const updatedAt = normalizeIsoTimestamp(t.updatedAt) ?? lastTurnCompletedAt;
      const createdAt = normalizeIsoTimestamp(t.createdAt);
      const pendingAsync =
        typeof t.pendingAsyncQuestionCount === 'number' && t.pendingAsyncQuestionCount > 0
          ? t.pendingAsyncQuestionCount
          : undefined;
      return {
        ...listAttention(t.state, pendingAsync),
        id,
        title: typeof t.title === 'string' ? t.title : '',
        projectId,
        ...(projectName ? { projectName } : {}),
        state: typeof t.state === 'string' ? t.state : 'unknown',
        ...(archived || filters.archived !== 'active' ? { archived } : {}),
        ...(pinned ? { pinned: true } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(typeof t.lastTurnStatus === 'string' && t.lastTurnStatus
          ? { lastTurnStatus: t.lastTurnStatus }
          : {}),
        ...(lastTurnCompletedAt ? { lastTurnCompletedAt } : {}),
        ...(pendingAsync !== undefined ? { pendingAsyncQuestionCount: pendingAsync } : {}),
      };
    });

  const filtered = filterConversations(
    catalogThreads,
    (thread) => ({
      id: thread.id,
      title: thread.title,
      projectId: thread.projectId,
      archived: thread.archived === true,
      pinned: thread.pinned === true,
      state: thread.state,
      pendingAsyncQuestionCount: thread.pendingAsyncQuestionCount,
      updatedAt: thread.updatedAt ?? thread.lastTurnCompletedAt,
      createdAt: thread.createdAt,
    }),
    filters,
  );

  const pageThreads = filtered.items.slice(offset, offset + limit);
  const hasMore = offset + pageThreads.length < filtered.totalMatched;
  const notes: string[] = [];
  if (filters.hasTimeFilter && filtered.timestampCoverage !== 'full') {
    notes.push(
      `Remote Codex Host omitted updatedAt/createdAt on ${filtered.missingTimestampCount} thread(s) (coverage: ${filtered.timestampCoverage}); upgrade target Host to enable full time-range filtering.`,
    );
  }
  const pinnedMissing = filters.pinned !== 'all' && !hasPinnedMetadata;
  if (pinnedMissing) {
    notes.push(
      'Remote Codex Host omitted sidebar.pinned metadata; upgrade target Host to enable accurate --pinned filtering.',
    );
  }
  const note = notes.length > 0 ? notes.join(' ') : undefined;

  return {
    hostId: peer.target.hostId,
    name: peer.name,
    endpointUsed: result.endpointUsed,
    totalProjects: projects.length,
    totalThreads: filtered.totalMatched,
    totalCatalogThreads: filtered.totalBeforeFilter,
    offset,
    hasMore,
    ...(hasMore ? { nextOffset: offset + pageThreads.length } : {}),
    summary: filtered.summary,
    appliedFilters: filtered.appliedFilters,
    timestampCoverage: filtered.timestampCoverage,
    missingTimestampCount: filtered.missingTimestampCount,
    ...(pinnedMissing ? { pinnedSupportedBySource: false } : {}),
    ...(note ? { note } : {}),
    ...(options.threadsOnly === true ? {} : { projects: projects.slice(offset, offset + limit) }),
    threads: pageThreads,
  };
}

export interface CodexModelSummary {
  id: string;
  name: string;
  isDefault: boolean;
  defaultEffort: string | null;
  defaultSpeed: string | null;
  supportedSpeeds: string[];
  supportedEfforts: string[];
}

export async function fetchPeerCodexModels(
  registry: UnifiedPeerRegistry,
  selector: string,
): Promise<{
  hostId: string;
  name: string;
  endpointUsed: string;
  models: CodexModelSummary[];
}> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({ hostId: peer.target.hostId });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/models?${qs.toString()}`,
    method: 'GET',
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  const data = JSON.parse(result.bodyText) as { models?: unknown };
  const rawModels = Array.isArray(data.models) ? data.models : [];
  const models: CodexModelSummary[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';
    if (!id) continue;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id;
    const supportedEfforts = Array.isArray(rec.supportedEfforts)
      ? rec.supportedEfforts
          .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
          .map((v) => v.trim())
      : [];
    const supportedSpeeds = Array.isArray(rec.supportedSpeeds)
      ? rec.supportedSpeeds
          .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
          .map((v) => v.trim())
      : [];
    models.push({
      id,
      name,
      isDefault: rec.isDefault === true,
      defaultEffort:
        typeof rec.defaultEffort === 'string' && rec.defaultEffort.trim()
          ? rec.defaultEffort.trim()
          : null,
      defaultSpeed:
        typeof rec.defaultSpeed === 'string' && rec.defaultSpeed.trim()
          ? rec.defaultSpeed.trim()
          : null,
      supportedSpeeds,
      supportedEfforts,
    });
  }
  return {
    hostId: peer.target.hostId,
    name: peer.name,
    endpointUsed: result.endpointUsed,
    models,
  };
}

export async function fetchPeerCodexHistory(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { threadId: string; limit?: number },
): Promise<
  ConversationAttention & {
    hostId: string;
    threadId: string;
    endpointUsed: string;
    ready: boolean;
    canControl?: boolean;
    archived?: boolean;
    capabilities?: readonly string[];
    state: string;
    turnId: string | null;
    messages: Array<{ role: string; text: string }>;
  }
> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({
    hostId: peer.target.hostId,
    threadId: options.threadId,
    window: 'latest-v1',
  });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/history?${qs.toString()}`,
    method: 'GET',
    headers: { 'x-agent-hub-approvals': 'mcp-v1' },
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw Object.assign(new Error(`HISTORY_HTTP_${result.statusCode}`), {
      code: `HTTP_${result.statusCode}`,
    });
  }
  const data = JSON.parse(result.bodyText) as {
    ready?: unknown;
    hostId?: unknown;
    threadId?: unknown;
    capabilities?: unknown;
    thread?: { pendingAsyncQuestionCount?: unknown; archived?: unknown };
    runtime?: { state?: unknown; turnId?: unknown; canControl?: unknown; approvals?: unknown };
    messages?: Array<{ role?: unknown; text?: unknown }>;
  };
  if (
    (data.hostId !== undefined && data.hostId !== peer.target.hostId) ||
    (data.threadId !== undefined && data.threadId !== options.threadId)
  )
    throw actionError('TARGET_MISMATCH');
  const limit = Math.max(1, Math.min(20, options.limit ?? 5));
  const rawMsgs = Array.isArray(data.messages) ? data.messages : [];
  const messages = rawMsgs.slice(-limit).map((m) => ({
    role: typeof m.role === 'string' ? m.role : 'unknown',
    text: typeof m.text === 'string' ? m.text.slice(0, 3_000) : '',
  }));
  return {
    ...desktopAttention(
      data.runtime?.approvals,
      options.threadId,
      data.ready === true &&
        data.runtime?.canControl !== false &&
        typeof data.runtime?.state === 'string' &&
        data.runtime.state !== 'unknown',
      data.runtime?.state === 'waiting-for-approval',
      typeof data.thread?.pendingAsyncQuestionCount === 'number'
        ? data.thread.pendingAsyncQuestionCount
        : 0,
    ),
    hostId: peer.target.hostId,
    threadId: options.threadId,
    endpointUsed: result.endpointUsed,
    ready: data.ready === true,
    ...(typeof data.runtime?.canControl === 'boolean'
      ? { canControl: data.runtime.canControl }
      : {}),
    ...(typeof data.thread?.archived === 'boolean' ? { archived: data.thread.archived } : {}),
    ...(Array.isArray(data.capabilities)
      ? { capabilities: data.capabilities.filter((c): c is string => typeof c === 'string') }
      : {}),
    state: typeof data.runtime?.state === 'string' ? data.runtime.state : 'unknown',
    turnId: typeof data.runtime?.turnId === 'string' ? data.runtime.turnId : null,
    messages,
  };
}

export type CodexCreationDeliveryStatus =
  'confirmed' | 'submitted' | 'pending' | 'rejected' | 'outcome-unknown';

export type CodexSendDeliveryStatus =
  'delivered' | 'pending' | 'failed' | 'cancelled' | 'uncertain';

const PRE_SUBMIT_PREPARATION_PHASES = new Set([
  'intent',
  'start-written',
  'identified',
  'materialized',
  'released',
  'input-preparing',
  'input-retryable',
]);

export function classifyCodexCreationDelivery(
  result: Record<string, unknown>,
): CodexCreationDeliveryStatus {
  const phase = typeof result.phase === 'string' ? result.phase : '';
  if (phase === 'confirmed') return 'confirmed';
  if (phase === 'rejected') return 'rejected';
  const preparation =
    result.preparation &&
    typeof result.preparation === 'object' &&
    !Array.isArray(result.preparation)
      ? (result.preparation as Record<string, unknown>)
      : undefined;
  const prepPhase =
    typeof preparation?.preparationPhase === 'string' ? preparation.preparationPhase : undefined;
  if (phase === 'outcome-unknown') {
    // DesktopCreationBroker briefly sets phase='outcome-unknown' with error=null
    // immediately after driver.create() returns, while confirm() verifies ownership
    // and first input (typically <1s). Keep polling inside the bounded window until
    // confirm() sets 'confirmed' or records an error.
    const confirmingInFlight =
      result.error == null &&
      prepPhase === 'submitted' &&
      typeof preparation?.preparedThreadId === 'string' &&
      preparation.preparedThreadId.length > 0 &&
      preparation.diagnostic === undefined;
    return confirmingInFlight ? 'pending' : 'outcome-unknown';
  }
  if (phase === 'submitted') {
    // Live DesktopPreparedBridge exposes preparationPhase while execute() is still
    // verifying ownership / creating metadata / opening desktop; until input-submitting
    // or submitted is reached, the operation can still flip to rejected (metadata-not-started).
    if (prepPhase !== undefined && PRE_SUBMIT_PREPARATION_PHASES.has(prepPhase)) {
      return 'pending';
    }
    return 'submitted';
  }
  return 'pending';
}

export function classifyCodexSendDelivery(
  result: Record<string, unknown>,
): CodexSendDeliveryStatus {
  const state = typeof result.state === 'string' ? result.state : '';
  if (
    state === 'submitted' ||
    state === 'queued' ||
    state === 'inProgress' ||
    state === 'completed'
  ) {
    return 'delivered';
  }
  if (state === 'received' || state === 'submitting') return 'pending';
  if (state === 'failed') return 'failed';
  if (state === 'cancelled') return 'cancelled';
  return 'uncertain';
}

export async function sendPeerCodexMessage(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    threadId: string;
    operationId?: string;
    text: string;
    mode?: 'auto' | 'next-turn' | 'queue' | 'steer';
    expectedTurnId?: string;
    model?: string;
    effort?: string;
    permissionMode?: string;
    confirmTimeoutMs?: number;
    pollIntervalMs?: number;
  },
): Promise<{
  operationId: string;
  hostId: string;
  threadId: string;
  endpointUsed: string;
  reusedExisting: boolean;
  deliveryStatus: CodexSendDeliveryStatus;
  deliveryConfirmed: boolean;
  result: Record<string, unknown>;
}> {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const mode = validateSendMode(options.mode);
  const hasPermissionModeArg = options.permissionMode !== undefined;
  const explicitModel = validateCodexModel(options.model);
  const explicitEffort = validateEffort(options.effort);
  const expectedTurnId = options.expectedTurnId?.trim();
  if (mode === 'steer') {
    if (!expectedTurnId) {
      throw Object.assign(new Error('EXPECTED_TURN_ID_REQUIRED'), {
        code: 'EXPECTED_TURN_ID_REQUIRED',
      });
    }
    if (explicitModel !== undefined || explicitEffort !== undefined || hasPermissionModeArg) {
      throw Object.assign(new Error('STEER_CANNOT_CHANGE_GENERATION_SETTINGS'), {
        code: 'STEER_CANNOT_CHANGE_GENERATION_SETTINGS',
      });
    }
  } else if (options.expectedTurnId !== undefined) {
    throw Object.assign(new Error('EXPECTED_TURN_ONLY_FOR_IMMEDIATE_INPUT'), {
      code: 'EXPECTED_TURN_ONLY_FOR_IMMEDIATE_INPUT',
    });
  }
  const normalizedText = validateMessageText(options.text, 'codex');
  const textSha = sha256Hex(normalizedText);
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `codex-send-${operationId}.json`);
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      threadId: string;
      textSha256: string;
      requestedMode?: string;
      permissionMode?: string;
      model?: string;
      effort?: string;
      expectedTurnId?: string;
    };
    if (
      saved.hostId !== peer.target.hostId ||
      saved.threadId !== options.threadId ||
      saved.textSha256 !== textSha ||
      (saved.requestedMode !== undefined && saved.requestedMode !== mode) ||
      (explicitModel !== undefined && saved.model !== undefined && saved.model !== explicitModel) ||
      (explicitEffort !== undefined &&
        saved.effort !== undefined &&
        saved.effort !== explicitEffort) ||
      (expectedTurnId !== undefined &&
        saved.expectedTurnId !== undefined &&
        saved.expectedTurnId !== expectedTurnId)
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
    const qs = new URLSearchParams({
      hostId: peer.target.hostId,
      id: operationId,
    });
    const receiptRes = await executeAuthenticatedPeerRequest(registry, peer, {
      path: `/v1/receipts?${qs.toString()}`,
      method: 'GET',
      timeoutMs: 8_000,
    });
    const receiptData = JSON.parse(receiptRes.result.bodyText) as Record<string, unknown>;
    const deliveryStatus = classifyCodexSendDelivery(receiptData);
    return {
      operationId,
      hostId: peer.target.hostId,
      threadId: options.threadId,
      endpointUsed: receiptRes.result.endpointUsed,
      reusedExisting: true,
      deliveryStatus,
      deliveryConfirmed: deliveryStatus === 'delivered',
      result: receiptData,
    };
  }

  checkCoordinationHeader(normalizedText);
  let resolvedMode: 'next-turn' | 'queue' | 'steer';
  if (mode === 'auto') {
    const hist = await fetchPeerCodexHistory(registry, selector, {
      threadId: options.threadId,
      limit: 1,
    });
    resolvedMode = hist.state === 'idle' ? 'next-turn' : 'queue';
  } else {
    resolvedMode = mode;
  }

  // Host-mode Codex automation always enforces full-access for next-turn and
  // queue (including auto->queue), overriding any caller-supplied permissionMode,
  // and never injects generation settings into steer.
  const effectivePermissionMode =
    resolvedMode === 'steer' ? undefined : normalizeHostCodexPermissionMode(options.permissionMode);

  writeAtomicPrivateFile(
    ledgerPath,
    JSON.stringify(
      {
        version: 1,
        kind: 'codex-send',
        operationId,
        hostId: peer.target.hostId,
        threadId: options.threadId,
        textSha256: textSha,
        requestedMode: mode,
        mode: resolvedMode,
        ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
        ...(resolvedMode !== 'steer' && explicitModel ? { model: explicitModel } : {}),
        ...(resolvedMode !== 'steer' && explicitEffort ? { effort: explicitEffort } : {}),
        ...(resolvedMode === 'steer' && expectedTurnId ? { expectedTurnId } : {}),
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  );

  const bodyObj: Record<string, unknown> = {
    hostId: peer.target.hostId,
    threadId: options.threadId,
    clientMessageId: operationId,
    text: normalizedText,
    attachmentIds: [],
    mode: resolvedMode,
    ...(resolvedMode === 'steer' && expectedTurnId ? { expectedTurnId } : {}),
    ...(resolvedMode !== 'steer' && explicitModel ? { model: explicitModel } : {}),
    ...(resolvedMode !== 'steer' && explicitEffort ? { effort: explicitEffort } : {}),
    ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
  };

  let endpointUsed: string;
  let receiptData: Record<string, unknown>;
  try {
    const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
      path: '/v1/replies',
      method: 'POST',
      body: JSON.stringify(bodyObj),
      timeoutMs: 20_000,
    });
    if (result.statusCode !== 200) {
      throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
    }
    endpointUsed = result.endpointUsed;
    receiptData = JSON.parse(result.bodyText) as Record<string, unknown>;
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code !== 'OPERATION_OUTCOME_UNKNOWN') throw error;
    // Never replay POST after a dispatched timeout; run one read-only receipt check so
    // callers immediately learn whether the Host rejected pre-write (not-submitted) or accepted it.
    let recovered: Record<string, unknown> | undefined;
    let recoveredEndpoint = '';
    try {
      const qs = new URLSearchParams({
        hostId: peer.target.hostId,
        id: operationId,
      });
      const receiptRes = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/receipts?${qs.toString()}`,
        method: 'GET',
        timeoutMs: 10_000,
      });
      if (receiptRes.result.statusCode === 200) {
        const parsed = JSON.parse(receiptRes.result.bodyText) as Record<string, unknown>;
        const matchesHost = parsed.hostId === undefined || parsed.hostId === peer.target.hostId;
        const matchesOp = parsed.clientMessageId === operationId;
        const status = classifyCodexSendDelivery(parsed);
        if (matchesHost && matchesOp && status !== 'pending' && parsed.state !== 'unknown') {
          recovered = parsed;
          recoveredEndpoint = receiptRes.result.endpointUsed;
        }
      }
    } catch {
      /* Preserve the original OPERATION_OUTCOME_UNKNOWN when receipt lookup also fails. */
    }
    if (!recovered) throw error;
    endpointUsed = recoveredEndpoint;
    receiptData = recovered;
  }

  let deliveryStatus = classifyCodexSendDelivery(receiptData);
  const confirmTimeoutMs = Math.max(0, options.confirmTimeoutMs ?? 15_000);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 400);
  const deadline = Date.now() + confirmTimeoutMs;
  while (deliveryStatus === 'pending' && Date.now() < deadline) {
    const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));
    try {
      const qs = new URLSearchParams({
        hostId: peer.target.hostId,
        id: operationId,
      });
      const receiptRes = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/receipts?${qs.toString()}`,
        method: 'GET',
        timeoutMs: Math.min(10_000, Math.max(1_000, deadline - Date.now() + 1_000)),
      });
      if (receiptRes.result.statusCode === 200) {
        endpointUsed = receiptRes.result.endpointUsed;
        receiptData = JSON.parse(receiptRes.result.bodyText) as Record<string, unknown>;
        deliveryStatus = classifyCodexSendDelivery(receiptData);
      }
    } catch {
      /* Transient read timeout inside the confirmation window; retry GET only. */
    }
  }
  return {
    operationId,
    hostId: peer.target.hostId,
    threadId: options.threadId,
    endpointUsed,
    reusedExisting: false,
    deliveryStatus,
    deliveryConfirmed: deliveryStatus === 'delivered',
    result: receiptData,
  };
}

export async function createPeerCodexThread(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    projectId?: string | null;
    operationId?: string;
    text: string;
    model?: string;
    effort?: string;
    defaultModelConfig?: AgentDefaultModelConfig;
    resolveDefaultModelConfig?: () => AgentDefaultModelConfig | undefined;
    permissionMode?: string;
    confirmTimeoutMs?: number;
    pollIntervalMs?: number;
  },
): Promise<{
  operationId: string;
  hostId: string;
  projectId: string | null;
  endpointUsed: string;
  reusedExisting: boolean;
  deliveryStatus: CodexCreationDeliveryStatus;
  deliveryConfirmed: boolean;
  result: Record<string, unknown>;
}> {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const callerExplicitModel = validateCodexModel(options.model);
  const callerExplicitEffort = validateEffort(options.effort);
  const normalizedText = validateMessageText(options.text, 'codex');
  const textSha = sha256Hex(normalizedText);
  const projectId = options.projectId?.trim() ? options.projectId.trim() : null;
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `codex-create-${operationId}.json`);
  const confirmTimeoutMs = Math.max(0, options.confirmTimeoutMs ?? 25_000);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 400);
  const pollUntilSubmitted = async (
    initialEndpoint: string,
    initialData: Record<string, unknown>,
  ) => {
    let endpointUsed = initialEndpoint;
    let currentData = initialData;
    let deliveryStatus = classifyCodexCreationDelivery(currentData);
    const deadline = Date.now() + confirmTimeoutMs;
    while (deliveryStatus === 'pending' && Date.now() < deadline) {
      const waitMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, waitMs));
      try {
        const status = await fetchPeerCodexCreationStatus(registry, selector, { operationId });
        endpointUsed = status.endpointUsed;
        currentData = status.result;
        deliveryStatus = classifyCodexCreationDelivery(currentData);
      } catch {
        /* Transient read timeout during delivery confirmation; retry GET only. */
      }
    }
    return { endpointUsed, currentData, deliveryStatus };
  };

  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      projectId: string | null;
      textSha256: string;
      permissionMode?: string;
      model?: string;
      effort?: string;
    };
    if (
      saved.hostId !== peer.target.hostId ||
      saved.projectId !== projectId ||
      saved.textSha256 !== textSha ||
      (callerExplicitModel !== undefined && saved.model !== callerExplicitModel) ||
      (callerExplicitEffort !== undefined && saved.effort !== callerExplicitEffort)
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
    const status = await fetchPeerCodexCreationStatus(registry, selector, { operationId });
    const confirmed = await pollUntilSubmitted(status.endpointUsed, status.result);
    return {
      operationId,
      hostId: peer.target.hostId,
      projectId,
      endpointUsed: confirmed.endpointUsed,
      reusedExisting: true,
      deliveryStatus: confirmed.deliveryStatus,
      deliveryConfirmed:
        confirmed.deliveryStatus === 'confirmed' || confirmed.deliveryStatus === 'submitted',
      result: confirmed.currentData,
    };
  }

  const defaultModelCfg = options.defaultModelConfig ?? options.resolveDefaultModelConfig?.();
  const resolvedGen = defaultModelCfg
    ? resolveEffectiveModelAndEffort(defaultModelCfg, {
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.effort !== undefined ? { effort: options.effort } : {}),
      })
    : {
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.effort !== undefined ? { effort: options.effort } : {}),
      };
  const effectiveModel = validateCodexModel(resolvedGen.model);
  const effectiveEffort = validateEffort(resolvedGen.effort);

  checkCoordinationHeader(normalizedText);
  const effectivePermissionMode = normalizeHostCodexPermissionMode(options.permissionMode);
  writeAtomicPrivateFile(
    ledgerPath,
    JSON.stringify(
      {
        version: 1,
        kind: 'codex-create',
        operationId,
        hostId: peer.target.hostId,
        projectId,
        textSha256: textSha,
        permissionMode: effectivePermissionMode,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  );

  const prepareBody: Record<string, unknown> = {
    hostId: peer.target.hostId,
    clientOperationId: operationId,
    projectId,
    text: normalizedText,
    attachments: [],
    permissionMode: effectivePermissionMode,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effectiveEffort ? { effort: effectiveEffort } : {}),
  };

  const prepared = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/desktop/creations',
    method: 'POST',
    body: JSON.stringify(prepareBody),
    timeoutMs: 20_000,
  });
  if (prepared.result.statusCode !== 200) {
    throw createPeerHttpError(
      prepared.result.statusCode,
      prepared.result.bodyText,
      `HTTP_${prepared.result.statusCode}`,
    );
  }
  const preparedData = JSON.parse(prepared.result.bodyText) as Record<string, unknown>;
  let endpointUsed = prepared.result.endpointUsed;
  let finalData = preparedData;
  if (preparedData.phase === 'prepared') {
    const submitted = await executeAuthenticatedPeerRequest(registry, peer, {
      path: '/v1/desktop/creations/submit',
      method: 'POST',
      body: JSON.stringify({
        hostId: peer.target.hostId,
        clientOperationId: operationId,
      }),
      timeoutMs: 20_000,
    });
    if (submitted.result.statusCode !== 200) {
      throw createPeerHttpError(
        submitted.result.statusCode,
        submitted.result.bodyText,
        `HTTP_${submitted.result.statusCode}`,
      );
    }
    endpointUsed = submitted.result.endpointUsed;
    finalData = JSON.parse(submitted.result.bodyText) as Record<string, unknown>;
  }
  const confirmed = await pollUntilSubmitted(endpointUsed, finalData);
  return {
    operationId,
    hostId: peer.target.hostId,
    projectId,
    endpointUsed: confirmed.endpointUsed,
    reusedExisting: false,
    deliveryStatus: confirmed.deliveryStatus,
    deliveryConfirmed:
      confirmed.deliveryStatus === 'confirmed' || confirmed.deliveryStatus === 'submitted',
    result: confirmed.currentData,
  };
}

export async function fetchPeerCodexCreationStatus(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { operationId: string },
): Promise<{
  operationId: string;
  hostId: string;
  endpointUsed: string;
  result: Record<string, unknown>;
}> {
  const operationId = options.operationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({
    hostId: peer.target.hostId,
    id: operationId,
  });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/desktop/creation-receipts?${qs.toString()}`,
    method: 'GET',
    timeoutMs: 10_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  return {
    operationId,
    hostId: peer.target.hostId,
    endpointUsed: result.endpointUsed,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

export async function fetchPeerCodexQueue(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { threadId: string },
): Promise<{
  hostId: string;
  threadId: string;
  endpointUsed: string;
  ready: boolean;
  state: string;
  turnId: string | null;
  queuedMessages: Array<{
    clientMessageId: string;
    state: string;
    queueSource?: string;
    queuePresent?: boolean;
    canExecuteNow?: boolean;
    queueSyncError?: string;
    textSha256?: string;
  }>;
}> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({
    hostId: peer.target.hostId,
    threadId: options.threadId,
    window: 'latest-v1',
  });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/history?${qs.toString()}`,
    method: 'GET',
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  const data = JSON.parse(result.bodyText) as {
    ready?: unknown;
    runtime?: {
      state?: unknown;
      turnId?: unknown;
      receipts?: Array<{
        clientMessageId?: unknown;
        state?: unknown;
        queueSource?: unknown;
        queuePresent?: unknown;
        canExecuteNow?: unknown;
        queueSyncError?: unknown;
        text?: unknown;
      }>;
    };
  };
  const rawReceipts = Array.isArray(data.runtime?.receipts) ? data.runtime.receipts : [];
  const queuedMessages = rawReceipts
    .filter(
      (item) =>
        item.state === 'queued' || (item.queueSource === 'native' && item.queuePresent === true),
    )
    .map((item) => ({
      clientMessageId: typeof item.clientMessageId === 'string' ? item.clientMessageId : '',
      state: typeof item.state === 'string' ? item.state : 'unknown',
      ...(typeof item.queueSource === 'string' ? { queueSource: item.queueSource } : {}),
      ...(typeof item.queuePresent === 'boolean' ? { queuePresent: item.queuePresent } : {}),
      ...(typeof item.canExecuteNow === 'boolean' ? { canExecuteNow: item.canExecuteNow } : {}),
      ...(typeof item.queueSyncError === 'string' ? { queueSyncError: item.queueSyncError } : {}),
      ...(typeof item.text === 'string' ? { textSha256: sha256Hex(item.text) } : {}),
    }));
  return {
    hostId: peer.target.hostId,
    threadId: options.threadId,
    endpointUsed: result.endpointUsed,
    ready: data.ready === true,
    state: typeof data.runtime?.state === 'string' ? data.runtime.state : 'unknown',
    turnId: typeof data.runtime?.turnId === 'string' ? data.runtime.turnId : null,
    queuedMessages,
  };
}

export async function executePeerCodexQueuedMessage(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    threadId: string;
    queuedMessageId: string;
    expectedTurnId?: string;
  },
): Promise<{
  hostId: string;
  threadId: string;
  queuedMessageId: string;
  endpointUsed: string;
  result: Record<string, unknown>;
}> {
  const queuedMessageId = options.queuedMessageId.trim().toLowerCase();
  if (!UUID_PATTERN.test(queuedMessageId)) {
    throw Object.assign(new Error('INVALID_QUEUED_MESSAGE_ID'), {
      code: 'INVALID_QUEUED_MESSAGE_ID',
    });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/queue/execute',
    method: 'POST',
    body: JSON.stringify({
      hostId: peer.target.hostId,
      threadId: options.threadId,
      clientMessageId: queuedMessageId,
      ...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
    }),
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  return {
    hostId: peer.target.hostId,
    threadId: options.threadId,
    queuedMessageId,
    endpointUsed: result.endpointUsed,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

export async function fetchPeerCodexReceipt(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { operationId: string },
): Promise<{
  operationId: string;
  hostId: string;
  endpointUsed: string;
  result: Record<string, unknown>;
}> {
  const operationId = options.operationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({
    hostId: peer.target.hostId,
    id: operationId,
  });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/receipts?${qs.toString()}`,
    method: 'GET',
    timeoutMs: 10_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  return {
    operationId,
    hostId: peer.target.hostId,
    endpointUsed: result.endpointUsed,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

export async function setPeerCodexThreadArchived(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    threadId: string;
    archived: boolean;
    operationId?: string;
  },
): Promise<{
  operationId: string;
  hostId: string;
  threadId: string;
  action: 'archive' | 'unarchive';
  endpointUsed: string;
  reusedExisting: boolean;
  result: Record<string, unknown>;
}> {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const threadId = options.threadId.trim();
  if (!CHAT_ACTION_THREAD_ID_PATTERN.test(threadId)) {
    throw Object.assign(new Error('INVALID_THREAD_ID'), { code: 'INVALID_THREAD_ID' });
  }
  const action: 'archive' | 'unarchive' = options.archived ? 'archive' : 'unarchive';
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `codex-chat-action-${operationId}.json`);
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      threadId: string;
      action: string;
    };
    if (
      saved.hostId !== peer.target.hostId ||
      saved.threadId !== threadId ||
      saved.action !== action
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
    const qs = new URLSearchParams({
      hostId: peer.target.hostId,
      threadId,
      id: operationId,
    });
    const existing = await executeAuthenticatedPeerRequest(registry, peer, {
      path: `/v1/threads/actions?${qs.toString()}`,
      method: 'GET',
      timeoutMs: 10_000,
    });
    if (existing.result.statusCode === 200) {
      return {
        operationId,
        hostId: peer.target.hostId,
        threadId,
        action,
        endpointUsed: existing.result.endpointUsed,
        reusedExisting: true,
        result: JSON.parse(existing.result.bodyText) as Record<string, unknown>,
      };
    }
    if (existing.result.statusCode === 404) {
      throw Object.assign(new Error('CODEX_CHAT_ACTION_OUTCOME_UNKNOWN'), {
        code: 'OPERATION_OUTCOME_UNKNOWN',
      });
    }
    throw createPeerHttpError(
      existing.result.statusCode,
      existing.result.bodyText,
      `HTTP_${existing.result.statusCode}`,
    );
  }

  const workspaceRes = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/workspace',
    method: 'GET',
    timeoutMs: 20_000,
  });
  if (workspaceRes.result.statusCode !== 200) {
    throw createPeerHttpError(
      workspaceRes.result.statusCode,
      workspaceRes.result.bodyText,
      `HTTP_${workspaceRes.result.statusCode}`,
    );
  }
  const workspace = JSON.parse(workspaceRes.result.bodyText) as {
    capabilities?: unknown;
    readTarget?: unknown;
  };
  const capabilities = Array.isArray(workspace.capabilities)
    ? workspace.capabilities.filter((c): c is string => typeof c === 'string')
    : [];
  if (!capabilities.includes('threads:manage')) {
    throw Object.assign(
      new Error('CHAT_MANAGEMENT_UNAVAILABLE: Target Codex Host does not advertise threads:manage'),
      { code: 'CHAT_MANAGEMENT_UNAVAILABLE' },
    );
  }
  const readTarget =
    workspace.readTarget &&
    typeof workspace.readTarget === 'object' &&
    !Array.isArray(workspace.readTarget) &&
    (workspace.readTarget as Partial<RuntimeTarget>).hostId === peer.target.hostId
      ? (workspace.readTarget as RuntimeTarget)
      : peer.target;

  writeAtomicPrivateFile(
    ledgerPath,
    JSON.stringify(
      {
        version: 1,
        kind: 'codex-chat-action',
        operationId,
        hostId: peer.target.hostId,
        threadId,
        action,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );

  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/threads/actions',
    method: 'POST',
    body: JSON.stringify({
      hostId: peer.target.hostId,
      target: readTarget,
      threadId,
      clientOperationId: operationId,
      action,
    }),
    timeoutMs: 20_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  return {
    operationId,
    hostId: peer.target.hostId,
    threadId,
    action,
    endpointUsed: result.endpointUsed,
    reusedExisting: false,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

export async function setPeerAntigravityConversationArchived(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    conversationId: string;
    archived: boolean;
    operationId?: string;
  },
): Promise<{
  operationId: string;
  hostId: string;
  conversationId: string;
  action: 'archive' | 'unarchive';
  endpointUsed: string;
  reusedExisting: boolean;
  result: Record<string, unknown>;
}> {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const conversationId = options.conversationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(conversationId)) {
    throw Object.assign(new Error('INVALID_CONVERSATION_ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const action: 'archive' | 'unarchive' = options.archived ? 'archive' : 'unarchive';
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `antigravity-chat-action-${operationId}.json`);
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      conversationId: string;
      action: string;
    };
    if (
      saved.hostId !== peer.target.hostId ||
      saved.conversationId !== conversationId ||
      saved.action !== action
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
    const qs = new URLSearchParams({
      hostId: peer.target.hostId,
      threadId: conversationId,
      id: operationId,
    });
    const existing = await executeAuthenticatedPeerRequest(registry, peer, {
      path: `/v1/antigravity/actions?${qs.toString()}`,
      method: 'GET',
      timeoutMs: 10_000,
    });
    if (existing.result.statusCode === 200) {
      return {
        operationId,
        hostId: peer.target.hostId,
        conversationId,
        action,
        endpointUsed: existing.result.endpointUsed,
        reusedExisting: true,
        result: JSON.parse(existing.result.bodyText) as Record<string, unknown>,
      };
    }
    if (existing.result.statusCode === 404) {
      throw Object.assign(new Error('ANTIGRAVITY_CHAT_ACTION_OUTCOME_UNKNOWN'), {
        code: 'OPERATION_OUTCOME_UNKNOWN',
      });
    }
    throw createPeerHttpError(
      existing.result.statusCode,
      existing.result.bodyText,
      `HTTP_${existing.result.statusCode}`,
    );
  }

  const fresh = await fetchPeerAntigravityStatus(registry, selector);
  if (fresh.status.mode !== 'machine-v2') {
    throw Object.assign(
      new Error('ANTIGRAVITY_V2_REQUIRED: Target Antigravity Host does not run machine-v2 mode'),
      { code: 'ANTIGRAVITY_V2_REQUIRED' },
    );
  }
  if (!fresh.status.target) {
    throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
    });
  }
  if (!fresh.status.capabilities?.includes('threads:manage')) {
    throw Object.assign(
      new Error(
        'CHAT_MANAGEMENT_UNAVAILABLE: Target Antigravity Host does not advertise threads:manage',
      ),
      { code: 'CHAT_MANAGEMENT_UNAVAILABLE' },
    );
  }

  writeAtomicPrivateFile(
    ledgerPath,
    JSON.stringify(
      {
        version: 1,
        kind: 'antigravity-chat-action',
        operationId,
        hostId: peer.target.hostId,
        conversationId,
        action,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );

  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/antigravity/actions',
    method: 'POST',
    body: JSON.stringify({
      hostId: peer.target.hostId,
      target: fresh.status.target,
      threadId: conversationId,
      clientOperationId: operationId,
      action,
    }),
    timeoutMs: 15_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  return {
    operationId,
    hostId: peer.target.hostId,
    conversationId,
    action,
    endpointUsed: result.endpointUsed,
    reusedExisting: false,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

interface RawAntigravityHistoryResponse {
  conversationId?: unknown;
  hostId?: unknown;
  target?: unknown;
  approvals?: unknown;
  runState?: unknown;
  turnInProgress?: unknown;
  activeTurnId?: unknown;
  lastObservedModel?: unknown;
  backgroundTaskCount?: unknown;
  lastActivityAt?: unknown;
  nextCursor?: unknown;
  messages?: Array<{
    id?: unknown;
    role?: unknown;
    kind?: unknown;
    status?: unknown;
    model?: unknown;
    createdAt?: unknown;
    text?: unknown;
  }>;
  receipts?: Array<{
    clientMessageId?: unknown;
    state?: unknown;
    queueSource?: unknown;
    queuePresent?: unknown;
    canExecuteNow?: unknown;
    text?: unknown;
  }>;
}

export async function fetchPeerAntigravityHistory(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { conversationId: string; limit?: number; cursor?: string },
): Promise<
  ConversationAttention & {
    target?: RuntimeTarget;
    hostId: string;
    conversationId: string;
    endpointUsed: string;
    runState: string;
    turnInProgress: boolean;
    activeTurnId: string | null;
    lastObservedModel?: string;
    backgroundTaskCount?: number;
    lastActivityAt?: string;
    nextCursor: string | null;
    queuedCount: number;
    messages: Array<{
      id?: string;
      role: string;
      kind?: string;
      status?: string;
      model?: string;
      createdAt?: string;
      text: string;
      textTruncated?: boolean;
      textTotalChars?: number;
    }>;
  }
> {
  const conversationId = options.conversationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(conversationId)) {
    throw Object.assign(new Error('INVALID_CONVERSATION_ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const cursor = options.cursor?.trim();
  if (cursor !== undefined && !/^\d+$/.test(cursor)) {
    throw Object.assign(new Error('INVALID_CURSOR'), { code: 'INVALID_CURSOR' });
  }
  const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 5)));
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({
    hostId: peer.target.hostId,
    conversationId,
    limit: String(limit),
  });
  if (cursor !== undefined) {
    qs.set('cursor', cursor);
  }
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/antigravity/history?${qs.toString()}`,
    method: 'GET',
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(
      result.statusCode,
      result.bodyText,
      `ANTIGRAVITY_HTTP_${result.statusCode}`,
      result.headers,
    );
  }
  const data = JSON.parse(result.bodyText) as RawAntigravityHistoryResponse;
  const target = data.target == null ? undefined : parseNotificationTarget(data.target);
  if (
    (data.hostId !== undefined && data.hostId !== peer.target.hostId) ||
    (data.conversationId !== undefined && data.conversationId !== conversationId) ||
    (target && (target.agentId !== 'antigravity' || target.hostId !== peer.target.hostId))
  )
    throw actionError('TARGET_MISMATCH');
  const rawMsgs = Array.isArray(data.messages) ? data.messages.slice(-limit) : [];
  const rawReceipts = Array.isArray(data.receipts) ? data.receipts : [];
  const perMessageBudget = Math.min(
    2_000,
    Math.max(300, Math.floor(10_000 / Math.max(1, rawMsgs.length))),
  );
  const messages = rawMsgs.map((m) => {
    const fullText = typeof m.text === 'string' ? m.text : '';
    const truncated = fullText.length > perMessageBudget;
    return {
      ...(typeof m.id === 'string' ? { id: m.id } : {}),
      role: typeof m.role === 'string' ? m.role : 'unknown',
      ...(typeof m.kind === 'string' ? { kind: m.kind } : {}),
      ...(typeof m.status === 'string' ? { status: m.status } : {}),
      ...(typeof m.model === 'string' ? { model: m.model } : {}),
      ...(typeof m.createdAt === 'string' ? { createdAt: m.createdAt } : {}),
      text: truncated ? fullText.slice(0, perMessageBudget) : fullText,
      ...(truncated ? { textTruncated: true, textTotalChars: fullText.length } : {}),
    };
  });
  return {
    ...desktopAttention(
      data.approvals,
      conversationId,
      typeof data.runState === 'string' && !data.runState.endsWith('UNKNOWN'),
    ),
    ...(target ? { target } : {}),
    hostId: peer.target.hostId,
    conversationId,
    endpointUsed: result.endpointUsed,
    runState: typeof data.runState === 'string' ? data.runState : 'UNKNOWN',
    turnInProgress: data.turnInProgress === true,
    activeTurnId: typeof data.activeTurnId === 'string' ? data.activeTurnId : null,
    ...(typeof data.lastObservedModel === 'string'
      ? { lastObservedModel: data.lastObservedModel }
      : {}),
    ...(typeof data.backgroundTaskCount === 'number'
      ? { backgroundTaskCount: data.backgroundTaskCount }
      : {}),
    ...(typeof data.lastActivityAt === 'string' ? { lastActivityAt: data.lastActivityAt } : {}),
    nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    queuedCount: rawReceipts.filter((r) => r.state === 'queued' || r.queuePresent === true).length,
    messages,
  };
}

export async function fetchPeerAntigravityQueue(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { conversationId: string },
): Promise<{
  hostId: string;
  conversationId: string;
  endpointUsed: string;
  runState: string;
  turnInProgress: boolean;
  activeTurnId: string | null;
  queuedMessages: Array<{
    clientMessageId: string;
    operationId: string;
    state: string;
    queueSource?: string;
    queuePresent?: boolean;
    canExecuteNow?: boolean;
    textSha256?: string;
  }>;
}> {
  const conversationId = options.conversationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(conversationId)) {
    throw Object.assign(new Error('INVALID_CONVERSATION_ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({
    hostId: peer.target.hostId,
    conversationId,
    limit: '1',
  });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/antigravity/history?${qs.toString()}`,
    method: 'GET',
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(
      result.statusCode,
      result.bodyText,
      `ANTIGRAVITY_HTTP_${result.statusCode}`,
      result.headers,
    );
  }
  const data = JSON.parse(result.bodyText) as RawAntigravityHistoryResponse;
  const rawReceipts = Array.isArray(data.receipts) ? data.receipts : [];
  const queuedMessages = rawReceipts
    .filter((item) => item.state === 'queued' || item.queuePresent === true)
    .map((item) => {
      const id = typeof item.clientMessageId === 'string' ? item.clientMessageId : '';
      return {
        clientMessageId: id,
        operationId: id,
        state: typeof item.state === 'string' ? item.state : 'unknown',
        ...(typeof item.queueSource === 'string' ? { queueSource: item.queueSource } : {}),
        ...(typeof item.queuePresent === 'boolean' ? { queuePresent: item.queuePresent } : {}),
        ...(typeof item.canExecuteNow === 'boolean' ? { canExecuteNow: item.canExecuteNow } : {}),
        ...(typeof item.text === 'string' ? { textSha256: sha256Hex(item.text) } : {}),
      };
    });
  return {
    hostId: peer.target.hostId,
    conversationId,
    endpointUsed: result.endpointUsed,
    runState: typeof data.runState === 'string' ? data.runState : 'UNKNOWN',
    turnInProgress: data.turnInProgress === true,
    activeTurnId: typeof data.activeTurnId === 'string' ? data.activeTurnId : null,
    queuedMessages,
  };
}

export async function executePeerAntigravityQueuedMessage(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    conversationId: string;
    queuedMessageId: string;
    expectedTurnId?: string;
  },
): Promise<{
  hostId: string;
  conversationId: string;
  queuedMessageId: string;
  endpointUsed: string;
  result: Record<string, unknown>;
}> {
  const conversationId = options.conversationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(conversationId)) {
    throw Object.assign(new Error('INVALID_CONVERSATION_ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const queuedMessageId = options.queuedMessageId.trim().toLowerCase();
  if (!UUID_PATTERN.test(queuedMessageId)) {
    throw Object.assign(new Error('INVALID_QUEUED_MESSAGE_ID'), {
      code: 'INVALID_QUEUED_MESSAGE_ID',
    });
  }
  let expectedTurnId: string | undefined;
  if (options.expectedTurnId !== undefined) {
    const trimmed = options.expectedTurnId.trim();
    if (!trimmed || trimmed.length > 160) {
      throw Object.assign(new Error('INVALID_EXPECTED_TURN_ID'), {
        code: 'INVALID_EXPECTED_TURN_ID',
      });
    }
    expectedTurnId = trimmed;
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const fresh = await fetchPeerAntigravityStatus(registry, selector);
  if (fresh.status.mode !== 'machine-v2') {
    throw Object.assign(
      new Error('ANTIGRAVITY_V2_REQUIRED: Target Antigravity Host does not run machine-v2 mode'),
      { code: 'ANTIGRAVITY_V2_REQUIRED' },
    );
  }
  if (!fresh.status.target) {
    throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
    });
  }
  if (!fresh.status.capabilities?.includes('antigravity:steer:v1')) {
    throw Object.assign(
      new Error(
        'ANTIGRAVITY_STEER_UNAVAILABLE: Target Antigravity Host does not advertise antigravity:steer:v1',
      ),
      { code: 'ANTIGRAVITY_STEER_UNAVAILABLE' },
    );
  }
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/antigravity/queue/execute',
    method: 'POST',
    body: JSON.stringify({
      hostId: peer.target.hostId,
      target: fresh.status.target,
      threadId: conversationId,
      clientMessageId: queuedMessageId,
      ...(expectedTurnId ? { expectedTurnId } : {}),
    }),
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(
      result.statusCode,
      result.bodyText,
      `ANTIGRAVITY_HTTP_${result.statusCode}`,
      result.headers,
    );
  }
  return {
    hostId: peer.target.hostId,
    conversationId,
    queuedMessageId,
    endpointUsed: result.endpointUsed,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

export async function cancelPeerAntigravityQueuedMessage(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    conversationId: string;
    queuedMessageId: string;
  },
): Promise<{
  hostId: string;
  conversationId: string;
  queuedMessageId: string;
  endpointUsed: string;
  result: Record<string, unknown>;
}> {
  const conversationId = options.conversationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(conversationId)) {
    throw Object.assign(new Error('INVALID_CONVERSATION_ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const queuedMessageId = options.queuedMessageId.trim().toLowerCase();
  if (!UUID_PATTERN.test(queuedMessageId)) {
    throw Object.assign(new Error('INVALID_QUEUED_MESSAGE_ID'), {
      code: 'INVALID_QUEUED_MESSAGE_ID',
    });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const fresh = await fetchPeerAntigravityStatus(registry, selector);
  if (fresh.status.mode !== 'machine-v2') {
    throw Object.assign(
      new Error('ANTIGRAVITY_V2_REQUIRED: Target Antigravity Host does not run machine-v2 mode'),
      { code: 'ANTIGRAVITY_V2_REQUIRED' },
    );
  }
  if (!fresh.status.target) {
    throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
    });
  }
  if (!fresh.status.capabilities?.includes('antigravity:queue:v1')) {
    throw Object.assign(new Error('ANTIGRAVITY_QUEUE_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_QUEUE_UNAVAILABLE',
    });
  }
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/antigravity/queue/cancel',
    method: 'POST',
    body: JSON.stringify({
      hostId: peer.target.hostId,
      target: fresh.status.target,
      threadId: conversationId,
      clientMessageId: queuedMessageId,
    }),
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(
      result.statusCode,
      result.bodyText,
      `ANTIGRAVITY_HTTP_${result.statusCode}`,
      result.headers,
    );
  }
  return {
    hostId: peer.target.hostId,
    conversationId,
    queuedMessageId,
    endpointUsed: result.endpointUsed,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

export async function stopPeerAntigravityTurn(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    conversationId: string;
    turnId: string;
  },
): Promise<{
  hostId: string;
  conversationId: string;
  turnId: string;
  endpointUsed: string;
  result: Record<string, unknown>;
}> {
  const conversationId = options.conversationId.trim().toLowerCase();
  if (!UUID_PATTERN.test(conversationId)) {
    throw Object.assign(new Error('INVALID_CONVERSATION_ID'), { code: 'INVALID_CONVERSATION_ID' });
  }
  const turnId = options.turnId.trim();
  if (!turnId || turnId.length > 160) {
    throw Object.assign(new Error('INVALID_TURN_ID'), { code: 'INVALID_TURN_ID' });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const fresh = await fetchPeerAntigravityStatus(registry, selector);
  if (fresh.status.mode !== 'machine-v2') {
    throw Object.assign(
      new Error('ANTIGRAVITY_V2_REQUIRED: Target Antigravity Host does not run machine-v2 mode'),
      { code: 'ANTIGRAVITY_V2_REQUIRED' },
    );
  }
  if (!fresh.status.target) {
    throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
    });
  }
  if (!fresh.status.capabilities?.includes('antigravity:stop:v1')) {
    throw Object.assign(
      new Error(
        'ANTIGRAVITY_STOP_UNAVAILABLE: Target Antigravity Host does not advertise antigravity:stop:v1',
      ),
      { code: 'ANTIGRAVITY_STOP_UNAVAILABLE' },
    );
  }
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/antigravity/stop',
    method: 'POST',
    body: JSON.stringify({
      hostId: peer.target.hostId,
      target: fresh.status.target,
      threadId: conversationId,
      turnId,
    }),
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(
      result.statusCode,
      result.bodyText,
      `ANTIGRAVITY_HTTP_${result.statusCode}`,
      result.headers,
    );
  }
  return {
    hostId: peer.target.hostId,
    conversationId,
    turnId,
    endpointUsed: result.endpointUsed,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

interface SavedFileTransferIntent {
  version: 1;
  /** Fixed at intent creation so legacy intents NEVER cross-protocol resubmit to /v1/uploads. */
  protocol?: 'legacy-file-transfer-v1' | 'resumable-upload-v1';
  target?: RuntimeTarget;
  maxChunkBytes?: number;
  directMaxChunkBytes?: number;
  manifest: {
    hostId: string;
    id: string;
    name: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
  };
  createdAt: string;
}

const STREAM_IO_BUFFER_BYTES = 1024 * 1024;
const CONCURRENCY_WAIT_BUDGET_MS = 120_000;
const CONCURRENCY_BACKOFF_MS = [250, 500, 1000, 1500, 2500, 3000, 4000, 5000] as const;

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function jitteredDelayMs(baseMs: number): number {
  const factor = 0.8 + Math.random() * 0.4;
  return Math.max(50, Math.round(baseMs * factor));
}

async function streamHashFile(
  filePath: string,
  expectedSize?: number,
): Promise<{ sizeBytes: number; sha256: string }> {
  const fh = await openFile(filePath, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile() || !Number.isSafeInteger(st.size) || st.size <= 0) {
      throw Object.assign(new Error('REGULAR_SOURCE_FILE_REQUIRED'), {
        code: 'REGULAR_SOURCE_FILE_REQUIRED',
      });
    }
    if (expectedSize !== undefined && st.size !== expectedSize) {
      return { sizeBytes: st.size, sha256: '' };
    }
    const buf = Buffer.allocUnsafe(Math.min(STREAM_IO_BUFFER_BYTES, st.size));
    const hash = createHash('sha256');
    let total = 0;
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > st.size) {
        throw Object.assign(new Error('SOURCE_CHANGED_DURING_READ'), {
          code: 'SOURCE_CHANGED_DURING_READ',
        });
      }
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    if (total !== st.size) {
      throw Object.assign(new Error('SOURCE_CHANGED_DURING_READ'), {
        code: 'SOURCE_CHANGED_DURING_READ',
      });
    }
    return { sizeBytes: total, sha256: hash.digest('hex') };
  } finally {
    await fh.close();
  }
}

async function streamCopyAndHashPrivateFile(
  sourcePath: string,
  destPath: string,
  expectedSize: number,
): Promise<{ sizeBytes: number; sha256: string }> {
  const dir = dirname(destPath);
  ensurePrivateDirectory(dir);
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  let srcHandle: FileHandle | undefined;
  let dstHandle: FileHandle | undefined;
  let renamed = false;
  try {
    srcHandle = await openFile(sourcePath, 'r');
    dstHandle = await openFile(tmp, 'wx', 0o600);
    const buf = Buffer.allocUnsafe(Math.min(STREAM_IO_BUFFER_BYTES, Math.max(1, expectedSize)));
    const hash = createHash('sha256');
    let total = 0;
    while (true) {
      const { bytesRead } = await srcHandle.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > expectedSize) {
        throw Object.assign(new Error('SOURCE_CHANGED_DURING_READ'), {
          code: 'SOURCE_CHANGED_DURING_READ',
        });
      }
      const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < slice.length) {
        const res = await dstHandle.write(
          slice,
          written,
          slice.length - written,
          total - slice.length + written,
        );
        if (!res.bytesWritten) {
          throw Object.assign(new Error('LOCAL_SNAPSHOT_WRITE_FAILED'), {
            code: 'LOCAL_SNAPSHOT_WRITE_FAILED',
          });
        }
        written += res.bytesWritten;
      }
    }
    if (total !== expectedSize) {
      throw Object.assign(new Error('SOURCE_CHANGED_DURING_READ'), {
        code: 'SOURCE_CHANGED_DURING_READ',
      });
    }
    await dstHandle.sync();
    await dstHandle.close();
    dstHandle = undefined;
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, destPath);
    renamed = true;
    return { sizeBytes: total, sha256: hash.digest('hex') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOSPC') {
      throw Object.assign(new Error('LOCAL_DISK_FULL: 本地磁盘空间不足，无法写入不可变传输快照'), {
        code: 'ENOSPC',
      });
    }
    throw error;
  } finally {
    await srcHandle?.close().catch(() => {});
    await dstHandle?.close().catch(() => {});
    if (!renamed && existsSync(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {
        /* Best-effort cleanup. */
      }
    }
  }
}

function validateTransferFileName(name: string): void {
  if (
    !name.trim() ||
    Buffer.byteLength(name, 'utf8') > 180 ||
    [...name].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) ||
    /[/\\:<>"|?*]/.test(name) ||
    /[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)
  ) {
    throw Object.assign(new Error('INVALID_FILE_MANIFEST'), { code: 'INVALID_FILE_MANIFEST' });
  }
}

function parseDirectMaxChunkHeader(headers?: Record<string, string>): number | undefined {
  const raw = headers?.[DIRECT_UPLOAD_CHUNK_HEADER]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < UPLOAD_CHUNK_BYTES) return undefined;
  return Math.min(parsed, DIRECT_UPLOAD_CHUNK_BYTES);
}

function isRetryableConcurrencyError(err: PeerStructuredError): boolean {
  return err.statusCode === 429 && err.code !== 'UPLOAD_PENDING_LIMIT';
}

function isTransientOutcomeError(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return (
    code === 'OPERATION_OUTCOME_UNKNOWN' ||
    code === 'TIMEOUT' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ERR_SOCKET_CLOSED'
  );
}

export interface FileTransferProgressEvent {
  operationId: string;
  hostId: string;
  phase: 'hashing' | 'preparing' | 'uploading' | 'verifying' | 'completed';
  protocol: 'resumable-upload-v1' | 'legacy-file-transfer-v1';
  sentBytes: number;
  totalBytes: number;
  transportUsed?: RelayTransportKind | undefined;
  endpointUsed?: string | undefined;
  destinationPath?: string | undefined;
}

export interface LocalOutgoingFileTransferSummary {
  operationId: string;
  hostId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  protocol: 'resumable-upload-v1' | 'legacy-file-transfer-v1';
  createdAt: string;
  updatedAt: string;
  status: string;
  endpointUsed?: string;
  destinationPath?: string;
  committedBytes?: number;
  hasContentSnapshot: boolean;
}

function throwIfTransferAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw Object.assign(new Error('已取消文件传输'), { code: 'TRANSFER_ABORTED' });
  }
}

export async function transferPeerFile(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    action: 'send' | 'status' | 'resume';
    operationId?: string;
    filePath?: string;
    mediaType?: string;
    onProgress?: (event: FileTransferProgressEvent) => void;
    signal?: AbortSignal;
  },
): Promise<{
  operation: 'send' | 'status' | 'resume';
  hostId: string;
  operationId: string;
  endpointUsed: string;
  status: string;
  protocol: 'resumable-upload-v1' | 'legacy-file-transfer-v1';
  transportUsed?: RelayTransportKind;
  receipt?: Record<string, unknown>;
}> {
  const action = options.action;
  const operationId = (
    options.operationId ?? (action === 'send' ? randomUUID() : '')
  ).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  if (action !== 'send' && (options.filePath || options.mediaType)) {
    throw Object.assign(new Error('SOURCE_ONLY_ALLOWED_FOR_SEND'), {
      code: 'SOURCE_ONLY_ALLOWED_FOR_SEND',
    });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  ensurePrivateDirectory(registry.configDir);
  const transfersRoot = join(registry.configDir, 'file-transfers');
  ensurePrivateDirectory(transfersRoot);
  const transferDir = join(transfersRoot, operationId);
  const intentPath = join(transferDir, 'intent.json');
  const contentPath = join(transferDir, 'content.bin');
  const receiptPath = join(transferDir, 'receipt.json');

  let saved: SavedFileTransferIntent | null = null;
  let createdHere = false;
  let initialCapResult: PinnedRequestResult | undefined;
  if (existsSync(intentPath)) {
    assertSafePrivateRead(intentPath);
    saved = JSON.parse(readFileSync(intentPath, 'utf8')) as SavedFileTransferIntent;
    if (
      saved.version !== 1 ||
      saved.manifest.id !== operationId ||
      saved.manifest.hostId !== peer.target.hostId
    ) {
      throw Object.assign(new Error('LOCAL_INTENT_TARGET_MISMATCH'), {
        code: 'LOCAL_INTENT_TARGET_MISMATCH',
      });
    }
  }

  if (!saved) {
    if (action !== 'send') {
      throw Object.assign(new Error('ORIGINAL_LOCAL_INTENT_REQUIRED'), {
        code: 'ORIGINAL_LOCAL_INTENT_REQUIRED',
      });
    }
    if (!options.filePath) {
      throw Object.assign(new Error('SOURCE_FILE_REQUIRED'), { code: 'SOURCE_FILE_REQUIRED' });
    }
    const stat = lstatSync(options.filePath);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size <= 0 ||
      !Number.isSafeInteger(stat.size)
    ) {
      throw Object.assign(new Error('REGULAR_SOURCE_FILE_REQUIRED'), {
        code: 'REGULAR_SOURCE_FILE_REQUIRED',
      });
    }
    const name = basename(options.filePath);
    const mediaType = options.mediaType ?? 'application/octet-stream';
    validateTransferFileName(name);
    if (Buffer.byteLength(mediaType, 'utf8') > 128 || !/^[\w.+-]+\/[\w.+-]+$/.test(mediaType)) {
      throw Object.assign(new Error('INVALID_FILE_MANIFEST'), { code: 'INVALID_FILE_MANIFEST' });
    }
    ensurePrivateDirectory(transferDir);
    // Negotiate resumable-upload-v1 capability before fixing protocol in intent.json.
    const cleanTarget = stripRelayMachineTarget(peer.target);
    let negotiatedProtocol: 'resumable-upload-v1' | 'legacy-file-transfer-v1' =
      'legacy-file-transfer-v1';
    let negotiatedMaxChunkBytes = UPLOAD_CHUNK_BYTES;
    let negotiatedDirectMaxChunkBytes: number | undefined;
    try {
      const capQs = new URLSearchParams({
        hostId: peer.target.hostId,
        target: JSON.stringify(cleanTarget),
      }).toString();
      const capRes = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/uploads/capabilities?${capQs}`,
        method: 'GET',
        timeoutMs: 8_000,
      });
      if (capRes.result.statusCode === 200) {
        const cap = JSON.parse(capRes.result.bodyText) as {
          version?: unknown;
          maxChunkBytes?: unknown;
        };
        if (
          cap.version === 1 &&
          typeof cap.maxChunkBytes === 'number' &&
          Number.isSafeInteger(cap.maxChunkBytes) &&
          cap.maxChunkBytes > 0
        ) {
          negotiatedProtocol = 'resumable-upload-v1';
          negotiatedMaxChunkBytes = Math.min(cap.maxChunkBytes, UPLOAD_CHUNK_BYTES);
          initialCapResult = capRes.result;
          if (capRes.result.transportUsed !== 'relay') {
            negotiatedDirectMaxChunkBytes = parseDirectMaxChunkHeader(capRes.result.headers);
          }
        }
      }
    } catch {
      /* Older Host without /v1/uploads/capabilities falls back cleanly to legacy-file-transfer-v1. */
    }
    let copied: { sizeBytes: number; sha256: string };
    try {
      throwIfTransferAborted(options.signal);
      options.onProgress?.({
        operationId,
        hostId: peer.target.hostId,
        phase: 'hashing',
        protocol: negotiatedProtocol,
        sentBytes: 0,
        totalBytes: stat.size,
      });
      copied = await streamCopyAndHashPrivateFile(options.filePath, contentPath, stat.size);
    } catch (err) {
      if (!existsSync(intentPath)) {
        rmSync(transferDir, { recursive: true, force: true });
      }
      throw err;
    }
    saved = {
      version: 1,
      protocol: negotiatedProtocol,
      target: cleanTarget,
      ...(negotiatedProtocol === 'resumable-upload-v1'
        ? {
            maxChunkBytes: negotiatedMaxChunkBytes,
            ...(negotiatedDirectMaxChunkBytes !== undefined
              ? { directMaxChunkBytes: negotiatedDirectMaxChunkBytes }
              : {}),
          }
        : {}),
      manifest: {
        hostId: peer.target.hostId,
        id: operationId,
        name,
        mediaType,
        sizeBytes: copied.sizeBytes,
        sha256: copied.sha256,
      },
      createdAt: new Date().toISOString(),
    };
    writeAtomicPrivateFile(intentPath, JSON.stringify(saved, null, 2) + '\n');
    createdHere = true;
  } else if (action === 'send' && options.filePath) {
    const stat = lstatSync(options.filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== saved.manifest.sizeBytes) {
      throw Object.assign(new Error('TRANSFER_INTENT_IMMUTABLE'), {
        code: 'TRANSFER_INTENT_IMMUTABLE',
      });
    }
    const hashed = await streamHashFile(options.filePath, saved.manifest.sizeBytes);
    if (
      hashed.sha256 !== saved.manifest.sha256 ||
      hashed.sizeBytes !== saved.manifest.sizeBytes ||
      basename(options.filePath) !== saved.manifest.name ||
      (options.mediaType && options.mediaType !== saved.manifest.mediaType)
    ) {
      throw Object.assign(new Error('TRANSFER_INTENT_IMMUTABLE'), {
        code: 'TRANSFER_INTENT_IMMUTABLE',
      });
    }
  }

  const resolvedProtocol: 'resumable-upload-v1' | 'legacy-file-transfer-v1' =
    saved.protocol === 'resumable-upload-v1' ? 'resumable-upload-v1' : 'legacy-file-transfer-v1';
  let lastReportedTransport: RelayTransportKind | undefined;

  const finalize = (status: string, endpointUsed: string, receipt?: Record<string, unknown>) => {
    const out = {
      operation: action,
      hostId: peer.target.hostId,
      operationId,
      endpointUsed,
      status,
      protocol: resolvedProtocol,
      ...(lastReportedTransport ? { transportUsed: lastReportedTransport } : {}),
      ...(receipt ? { receipt } : {}),
    };
    writeAtomicPrivateFile(
      receiptPath,
      JSON.stringify({ ...out, checkedAt: new Date().toISOString() }, null, 2) + '\n',
    );
    if (
      (receipt?.phase === 'completed' || status === 'completed' || status === 'cancelled') &&
      existsSync(contentPath)
    ) {
      rmSync(contentPath, { force: true });
    }
    if (receipt?.phase === 'completed' || status === 'completed') {
      const destPath =
        receipt && typeof receipt.destinationPath === 'string'
          ? receipt.destinationPath
          : undefined;
      options.onProgress?.({
        operationId,
        hostId: peer.target.hostId,
        phase: 'completed',
        protocol: resolvedProtocol,
        sentBytes: saved.manifest.sizeBytes,
        totalBytes: saved.manifest.sizeBytes,
        ...(lastReportedTransport ? { transportUsed: lastReportedTransport } : {}),
        endpointUsed,
        ...(destPath ? { destinationPath: destPath } : {}),
      });
    }
    return out;
  };

  const withConcurrencyRetry = async <T>(
    run: () => Promise<PinnedRequestResult>,
    onSuccess: (res: PinnedRequestResult) => T,
  ): Promise<T> => {
    const deadline = Date.now() + CONCURRENCY_WAIT_BUDGET_MS;
    let attempt = 0;
    while (true) {
      const res = await run();
      if (res.statusCode === 200) return onSuccess(res);
      const err = createPeerHttpError(
        res.statusCode,
        res.bodyText,
        `HTTP_${res.statusCode}`,
        res.headers,
      );
      if (isRetryableConcurrencyError(err) && Date.now() < deadline) {
        const base =
          err.retryAfterMs ??
          CONCURRENCY_BACKOFF_MS[Math.min(attempt, CONCURRENCY_BACKOFF_MS.length - 1)]!;
        const waitMs = Math.min(jitteredDelayMs(base), Math.max(50, deadline - Date.now()));
        attempt += 1;
        await sleepMs(waitMs);
        continue;
      }
      throw err;
    }
  };

  // ResumableUploads v1 protocol path (only when fixed in intent.json; legacy intents NEVER cross-submit here).
  if (saved.protocol === 'resumable-upload-v1') {
    const uploadTarget = stripRelayMachineTarget(saved.target ?? peer.target);
    const targetParam = JSON.stringify(uploadTarget);
    const baseQs = (extra: Record<string, string> = {}) =>
      new URLSearchParams({
        hostId: peer.target.hostId,
        target: targetParam,
        id: operationId,
        ...extra,
      }).toString();

    const cred = registry.resolveCredential(peer);
    const expectedFingerprint = peer.trustedFingerprint ?? peer.fingerprint;
    let directSession: PinnedTlsHttpSession | null = null;
    let directMaxChunkBytes = saved.directMaxChunkBytes;

    const closeDirectSession = () => {
      if (directSession) {
        directSession.close();
        directSession = null;
      }
    };

    const ensureDirectSession = (endpointUrl: string, transportUsed?: RelayTransportKind) => {
      if (
        !cred ||
        !expectedFingerprint ||
        transportUsed === 'relay' ||
        !endpointUrl.startsWith('https://')
      ) {
        return;
      }
      if (directSession && directSession.endpointUrl === endpointUrl) return;
      closeDirectSession();
      directSession = new PinnedTlsHttpSession({
        endpointUrl,
        expectedFingerprint,
        ...(peer.certificatePath ? { certificatePath: peer.certificatePath } : {}),
        authorization: `Bearer ${cred.token}`,
      });
    };

    const sendUploadReq = async (reqOptions: {
      path: string;
      method: 'GET' | 'POST';
      body?: string | Buffer;
      contentType?: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
    }): Promise<PinnedRequestResult> => {
      if (directSession) {
        try {
          const res = await directSession.request(reqOptions);
          if (res.statusCode === 401 || res.statusCode === 403) {
            throw createPeerHttpError(
              res.statusCode,
              res.bodyText,
              res.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
              res.headers,
            );
          }
          return res;
        } catch (error) {
          if (
            reqOptions.method === 'GET' &&
            !NON_FAILOVER_ERROR_CODES.has((error as { code?: string })?.code ?? '')
          ) {
            // Fall back to full route failover / hybrid relay if direct keep-alive GET failed.
            directSession.close();
            directSession = null;
          } else {
            throw error;
          }
        }
      }
      const { result } = await executeAuthenticatedPeerRequest(registry, peer, reqOptions);
      if (result.transportUsed !== 'relay') {
        ensureDirectSession(result.endpointUsed, result.transportUsed);
      }
      return result;
    };

    try {
      if (initialCapResult && initialCapResult.transportUsed !== 'relay') {
        ensureDirectSession(initialCapResult.endpointUsed, initialCapResult.transportUsed);
      }

      const prepManifest = {
        version: 1,
        hostId: peer.target.hostId,
        id: operationId,
        purpose: 'file-transfer',
        threadId: null,
        creationId: null,
        attachmentId: null,
        name: saved.manifest.name,
        mediaType: saved.manifest.mediaType,
        sizeBytes: saved.manifest.sizeBytes,
        sha256: saved.manifest.sha256,
      };

      function checkUploadManifest(receipt: Record<string, unknown>) {
        const recorded = receipt.manifest as Record<string, unknown> | undefined;
        if (recorded && Object.entries(prepManifest).some(([k, v]) => recorded[k] !== v))
          throw Object.assign(new Error('UPLOAD_MANIFEST_CONFLICT'), {
            code: 'UPLOAD_MANIFEST_CONFLICT',
          });
      }

      const queryUploadStatus = async () => {
        const res = await sendUploadReq({
          path: `/v1/uploads?${baseQs()}`,
          method: 'GET',
          timeoutMs: 12_000,
        });
        if (res.statusCode === 404) {
          return {
            receipt: null as Record<string, unknown> | null,
            endpointUsed: res.endpointUsed,
            transportUsed: res.transportUsed,
          };
        }
        if (res.statusCode !== 200) {
          throw createPeerHttpError(
            res.statusCode,
            res.bodyText,
            `HTTP_${res.statusCode}`,
            res.headers,
          );
        }
        const receipt = JSON.parse(res.bodyText) as Record<string, unknown>;
        checkUploadManifest(receipt);
        return {
          receipt,
          endpointUsed: res.endpointUsed,
          transportUsed: res.transportUsed,
        };
      };

      const reconcileVerifyingViaFileTransfers = async (
        endpointFallback: string,
        waitIfActive = false,
      ) => {
        const ftQs = new URLSearchParams({
          hostId: peer.target.hostId,
          target: targetParam,
          id: operationId,
        }).toString();
        const deadline = waitIfActive ? Date.now() + 30_000 : Date.now();
        let lastEndpoint: string;
        while (true) {
          const ftRes = await sendUploadReq({
            path: `/v1/file-transfers?${ftQs}`,
            method: 'GET',
            timeoutMs: 12_000,
          });
          lastEndpoint = ftRes.endpointUsed || endpointFallback;
          if (ftRes.statusCode === 200) {
            const ftReceipt = JSON.parse(ftRes.bodyText) as Record<string, unknown>;
            if (
              ftReceipt.phase === 'completed' &&
              ftReceipt.sha256 === saved.manifest.sha256 &&
              ftReceipt.sizeBytes === saved.manifest.sizeBytes
            ) {
              return finalize('completed', ftRes.endpointUsed, ftReceipt);
            }
          }
          if (!waitIfActive || Date.now() >= deadline) {
            return finalize('outcome-unknown', lastEndpoint);
          }
          await sleepMs(600);
          try {
            const statusCheck = await queryUploadStatus();
            lastEndpoint = statusCheck.endpointUsed;
            const r = statusCheck.receipt;
            if (!r) return finalize('outcome-unknown', lastEndpoint);
            if (r.phase === 'completed') {
              return finalize(
                'completed',
                lastEndpoint,
                (r.result as Record<string, unknown> | undefined) ?? r,
              );
            }
            if (r.phase === 'cancelled' || r.phase === 'failed') {
              return finalize(String(r.phase), lastEndpoint, r);
            }
            if (r.phase !== 'verifying') {
              return finalize('outcome-unknown', lastEndpoint);
            }
          } catch {
            return finalize('outcome-unknown', lastEndpoint);
          }
        }
      };

      let { receipt: uploadReceipt, endpointUsed, transportUsed } = await queryUploadStatus();
      if (uploadReceipt) {
        const phase = typeof uploadReceipt.phase === 'string' ? uploadReceipt.phase : 'uploading';
        if (phase === 'completed') {
          const resultObj =
            uploadReceipt.result && typeof uploadReceipt.result === 'object'
              ? (uploadReceipt.result as Record<string, unknown>)
              : uploadReceipt;
          return finalize('completed', endpointUsed, resultObj);
        }
        if (phase === 'cancelled' || phase === 'failed') {
          return finalize(phase, endpointUsed, uploadReceipt);
        }
        if (phase === 'verifying') {
          // Never blindly re-post /v1/uploads/complete; reconcile idempotently via /v1/file-transfers.
          return await reconcileVerifyingViaFileTransfers(endpointUsed, action === 'resume');
        }
        if (action === 'status' || (action === 'send' && !createdHere)) {
          return finalize(phase, endpointUsed, uploadReceipt);
        }
      } else if (action === 'status' || (action === 'send' && !createdHere)) {
        return finalize('not-found', endpointUsed);
      }

      // Upgrade from Tailscale to verified LAN direct route when both peers share a local LAN.
      if (transportUsed === 'tailscale' && expectedFingerprint && cred) {
        const lanEndpoint = await discoverReachableLanEndpoint({
          peer,
          seedEndpointUrl: endpointUsed,
          expectedFingerprint,
        });
        if (lanEndpoint) {
          ensureDirectSession(lanEndpoint, 'lan');
          try {
            const capQs = new URLSearchParams({
              hostId: peer.target.hostId,
              target: targetParam,
            }).toString();
            const lanCap = await sendUploadReq({
              path: `/v1/uploads/capabilities?${capQs}`,
              method: 'GET',
              timeoutMs: 4_000,
            });
            if (lanCap.statusCode === 200) {
              endpointUsed = lanCap.endpointUsed;
              transportUsed = lanCap.transportUsed;
              const negotiated = parseDirectMaxChunkHeader(lanCap.headers);
              if (negotiated !== undefined) directMaxChunkBytes = negotiated;
            }
          } catch {
            ensureDirectSession(endpointUsed, transportUsed);
          }
        }
      }

      // On resume or when directMaxChunkBytes was not yet negotiated, check capabilities once on the open session.
      if (transportUsed !== 'relay' && directMaxChunkBytes === undefined) {
        try {
          const capQs = new URLSearchParams({
            hostId: peer.target.hostId,
            target: targetParam,
          }).toString();
          const capRes = await sendUploadReq({
            path: `/v1/uploads/capabilities?${capQs}`,
            method: 'GET',
            timeoutMs: 6_000,
          });
          if (capRes.statusCode === 200 && capRes.transportUsed !== 'relay') {
            const negotiated = parseDirectMaxChunkHeader(capRes.headers);
            if (negotiated !== undefined) directMaxChunkBytes = negotiated;
          }
        } catch {
          /* Keep fallback 256 KiB chunk limit for older Hosts. */
        }
      }

      assertSafePrivateRead(contentPath);
      const stat = lstatSync(contentPath);
      if (stat.size !== saved.manifest.sizeBytes) {
        throw Object.assign(new Error('SAVED_CONTENT_CHANGED'), { code: 'SAVED_CONTENT_CHANGED' });
      }

      if (!uploadReceipt) {
        throwIfTransferAborted(options.signal);
        options.onProgress?.({
          operationId,
          hostId: peer.target.hostId,
          phase: 'preparing',
          protocol: 'resumable-upload-v1',
          sentBytes: 0,
          totalBytes: saved.manifest.sizeBytes,
          transportUsed,
          endpointUsed,
        });
        const prepQs = new URLSearchParams({
          hostId: peer.target.hostId,
          target: targetParam,
        }).toString();
        try {
          uploadReceipt = await withConcurrencyRetry(
            () =>
              sendUploadReq({
                path: `/v1/uploads?${prepQs}`,
                method: 'POST',
                body: JSON.stringify(prepManifest),
                timeoutMs: 20_000,
              }),
            (res) => {
              endpointUsed = res.endpointUsed;
              transportUsed = res.transportUsed;
              return JSON.parse(res.bodyText) as Record<string, unknown>;
            },
          );
        } catch (error) {
          if (!isTransientOutcomeError(error)) throw error;
          // The server may still be preparing the receipt. Only a matching
          // durable manifest allows progress. Never replay the POST on timeout.
          closeDirectSession();
          const check = await queryUploadStatus().catch((lookupError: unknown) => {
            const code = (lookupError as NodeJS.ErrnoException).code ?? '';
            if (NON_FAILOVER_ERROR_CODES.has(code) || code === 'UPLOAD_MANIFEST_CONFLICT')
              throw lookupError;
            return null;
          });
          if (!check?.receipt?.manifest)
            return finalize('outcome-unknown', check?.endpointUsed ?? endpointUsed);
          uploadReceipt = check.receipt;
          endpointUsed = check.endpointUsed;
          transportUsed = check.transportUsed;
        }
        checkUploadManifest(uploadReceipt);
        if (uploadReceipt.phase === 'completed')
          return finalize(
            'completed',
            endpointUsed,
            (uploadReceipt.result as Record<string, unknown> | undefined) ?? uploadReceipt,
          );
        if (uploadReceipt.phase === 'cancelled' || uploadReceipt.phase === 'failed')
          return finalize(uploadReceipt.phase, endpointUsed, uploadReceipt);
        if (uploadReceipt.phase !== 'uploading') return finalize('outcome-unknown', endpointUsed);
      }

      const legacyChunkCap = Math.min(
        saved.maxChunkBytes ?? UPLOAD_CHUNK_BYTES,
        UPLOAD_CHUNK_BYTES,
      );
      let chunkSize =
        transportUsed === 'relay' ? legacyChunkCap : (directMaxChunkBytes ?? legacyChunkCap);
      let committedBytes =
        typeof uploadReceipt.committedBytes === 'number' ? uploadReceipt.committedBytes : 0;
      lastReportedTransport = transportUsed;
      options.onProgress?.({
        operationId,
        hostId: peer.target.hostId,
        phase: 'uploading',
        protocol: 'resumable-upload-v1',
        sentBytes: committedBytes,
        totalBytes: saved.manifest.sizeBytes,
        transportUsed,
        endpointUsed,
      });
      const busyDelays = [500, 1000, 2000, 2000, 2000];
      const recoveryDelays = [300, 1000, 2000];

      const fh = await openFile(contentPath, 'r');
      try {
        let bufA: Buffer = Buffer.allocUnsafe(Math.min(chunkSize, saved.manifest.sizeBytes));
        let bufB: Buffer = Buffer.allocUnsafe(Math.min(chunkSize, saved.manifest.sizeBytes));
        let useA = true;
        let prefetched: { offset: number; bytes: Buffer; sha256: string } | null = null;

        const readChunkAt = async (offset: number, length: number, buf: Buffer) => {
          const targetBuf = buf.length < length ? Buffer.allocUnsafe(length) : buf;
          let total = 0;
          while (total < length) {
            const { bytesRead } = await fh.read(targetBuf, total, length - total, offset + total);
            if (bytesRead <= 0) break;
            total += bytesRead;
          }
          if (total !== length) {
            throw Object.assign(new Error('SAVED_CONTENT_CHANGED'), {
              code: 'SAVED_CONTENT_CHANGED',
            });
          }
          const slice = total === targetBuf.length ? targetBuf : targetBuf.subarray(0, total);
          return { offset, bytes: slice, sha256: sha256Hex(slice), backing: targetBuf };
        };

        while (committedBytes < saved.manifest.sizeBytes) {
          throwIfTransferAborted(options.signal);
          const activeChunkSize =
            transportUsed === 'relay' ? Math.min(chunkSize, UPLOAD_CHUNK_BYTES) : chunkSize;
          const chunkLen = Math.min(activeChunkSize, saved.manifest.sizeBytes - committedBytes);
          let current: { offset: number; bytes: Buffer; sha256: string };
          if (
            prefetched &&
            prefetched.offset === committedBytes &&
            prefetched.bytes.length === chunkLen
          ) {
            current = prefetched;
            prefetched = null;
          } else {
            prefetched = null;
            const loaded = await readChunkAt(committedBytes, chunkLen, useA ? bufA : bufB);
            if (useA) bufA = loaded.backing;
            else bufB = loaded.backing;
            current = { offset: loaded.offset, bytes: loaded.bytes, sha256: loaded.sha256 };
            useA = !useA;
          }

          // Prefetch next chunk (read + SHA-256) while current chunk uploads over keep-alive TLS.
          const nextOffset = current.offset + current.bytes.length;
          let prefetchPromise: Promise<{
            offset: number;
            bytes: Buffer;
            sha256: string;
            backing: Buffer;
          } | null> | null = null;
          if (nextOffset < saved.manifest.sizeBytes) {
            const nextLen = Math.min(activeChunkSize, saved.manifest.sizeBytes - nextOffset);
            const prefetchIsA = useA;
            prefetchPromise = readChunkAt(nextOffset, nextLen, prefetchIsA ? bufA : bufB)
              .then((res) => {
                if (prefetchIsA) bufA = res.backing;
                else bufB = res.backing;
                return res;
              })
              .catch(() => null);
            useA = !useA;
          }

          let chunkCommitted = false;
          let busyAttempt = 0;
          let recoveryAttempt = 0;
          let concurrencyStartedAt: number | null = null;
          let concurrencyAttempt = 0;

          while (!chunkCommitted) {
            let chunkRes: PinnedRequestResult;
            try {
              chunkRes = await sendUploadReq({
                path: `/v1/uploads/chunk?${baseQs({ offset: String(committedBytes) })}`,
                method: 'POST',
                body: current.bytes,
                contentType: 'application/octet-stream',
                headers: { 'x-content-sha256': current.sha256 },
                timeoutMs: 60_000,
              });
            } catch (err) {
              if (isTransientOutcomeError(err) && recoveryAttempt < recoveryDelays.length) {
                await sleepMs(recoveryDelays[recoveryAttempt]!);
                recoveryAttempt += 1;
                closeDirectSession();
                try {
                  const polled = await queryUploadStatus();
                  endpointUsed = polled.endpointUsed;
                  transportUsed = polled.transportUsed;
                  if (polled.receipt) {
                    const p =
                      typeof polled.receipt.phase === 'string' ? polled.receipt.phase : 'uploading';
                    if (p === 'completed') {
                      if (prefetchPromise) await prefetchPromise;
                      return finalize(
                        'completed',
                        endpointUsed,
                        (polled.receipt.result as Record<string, unknown> | undefined) ??
                          polled.receipt,
                      );
                    }
                    if (p === 'verifying') {
                      if (prefetchPromise) await prefetchPromise;
                      return await reconcileVerifyingViaFileTransfers(endpointUsed, true);
                    }
                    if (p === 'cancelled' || p === 'failed') {
                      if (prefetchPromise) await prefetchPromise;
                      return finalize(p, endpointUsed, polled.receipt);
                    }
                    if (typeof polled.receipt.committedBytes === 'number') {
                      if (polled.receipt.committedBytes > current.offset) {
                        committedBytes = polled.receipt.committedBytes;
                        chunkCommitted = true;
                        break;
                      }
                      committedBytes = polled.receipt.committedBytes;
                    }
                  }
                  continue;
                } catch {
                  if (prefetchPromise) await prefetchPromise;
                  return finalize('outcome-unknown', endpointUsed);
                }
              }
              if (isTransientOutcomeError(err)) {
                if (prefetchPromise) await prefetchPromise;
                return finalize('outcome-unknown', endpointUsed);
              }
              throw err;
            }

            endpointUsed = chunkRes.endpointUsed;
            transportUsed = chunkRes.transportUsed;
            lastReportedTransport = transportUsed;
            if (chunkRes.statusCode === 200) {
              const updated = JSON.parse(chunkRes.bodyText) as Record<string, unknown>;
              committedBytes =
                typeof updated.committedBytes === 'number'
                  ? updated.committedBytes
                  : committedBytes + current.bytes.byteLength;
              options.onProgress?.({
                operationId,
                hostId: peer.target.hostId,
                phase: 'uploading',
                protocol: 'resumable-upload-v1',
                sentBytes: committedBytes,
                totalBytes: saved.manifest.sizeBytes,
                transportUsed,
                endpointUsed,
              });
              chunkCommitted = true;
              break;
            }
            if (chunkRes.statusCode === 413 && chunkSize > UPLOAD_CHUNK_BYTES) {
              chunkSize = UPLOAD_CHUNK_BYTES;
              prefetched = null;
              break;
            }
            if (chunkRes.statusCode === 429) {
              const err = createPeerHttpError(
                chunkRes.statusCode,
                chunkRes.bodyText,
                `HTTP_${chunkRes.statusCode}`,
                chunkRes.headers,
              );
              if (isRetryableConcurrencyError(err)) {
                concurrencyStartedAt ??= Date.now();
                const remaining = concurrencyStartedAt + CONCURRENCY_WAIT_BUDGET_MS - Date.now();
                if (remaining > 0) {
                  const base =
                    err.retryAfterMs ??
                    CONCURRENCY_BACKOFF_MS[
                      Math.min(concurrencyAttempt, CONCURRENCY_BACKOFF_MS.length - 1)
                    ]!;
                  concurrencyAttempt += 1;
                  await sleepMs(Math.min(jitteredDelayMs(base), remaining));
                  continue;
                }
              }
              throw err;
            }
            if (chunkRes.statusCode === 409) {
              let errCode: string | undefined;
              try {
                const parsedErr = JSON.parse(chunkRes.bodyText) as { code?: unknown };
                if (typeof parsedErr.code === 'string') errCode = parsedErr.code;
              } catch {
                /* ignore */
              }
              if (errCode === 'UPLOAD_BUSY' && busyAttempt < busyDelays.length) {
                await sleepMs(busyDelays[busyAttempt]!);
                busyAttempt += 1;
                const polled = await queryUploadStatus();
                endpointUsed = polled.endpointUsed;
                transportUsed = polled.transportUsed;
                if (polled.receipt) {
                  const p =
                    typeof polled.receipt.phase === 'string' ? polled.receipt.phase : 'uploading';
                  if (p === 'completed') {
                    if (prefetchPromise) await prefetchPromise;
                    return finalize(
                      'completed',
                      endpointUsed,
                      (polled.receipt.result as Record<string, unknown> | undefined) ??
                        polled.receipt,
                    );
                  }
                  if (p === 'verifying') {
                    if (prefetchPromise) await prefetchPromise;
                    return await reconcileVerifyingViaFileTransfers(endpointUsed, true);
                  }
                  if (p === 'cancelled' || p === 'failed') {
                    if (prefetchPromise) await prefetchPromise;
                    return finalize(p, endpointUsed, polled.receipt);
                  }
                  if (typeof polled.receipt.committedBytes === 'number') {
                    committedBytes = polled.receipt.committedBytes;
                    if (
                      committedBytes >= saved.manifest.sizeBytes ||
                      committedBytes > current.offset
                    ) {
                      chunkCommitted = true;
                      break;
                    }
                  }
                }
                continue;
              }
            }
            throw createPeerHttpError(
              chunkRes.statusCode,
              chunkRes.bodyText,
              `HTTP_${chunkRes.statusCode}`,
              chunkRes.headers,
            );
          }

          if (prefetchPromise) {
            const loadedNext = await prefetchPromise;
            if (loadedNext && loadedNext.offset === committedBytes) {
              prefetched = {
                offset: loadedNext.offset,
                bytes: loadedNext.bytes,
                sha256: loadedNext.sha256,
              };
            }
          }
          if (!chunkCommitted && chunkSize !== UPLOAD_CHUNK_BYTES) {
            continue;
          }
          if (
            !chunkCommitted &&
            committedBytes < saved.manifest.sizeBytes &&
            chunkSize === UPLOAD_CHUNK_BYTES &&
            prefetched === null
          ) {
            // Downshifted to 256 KiB after 413; continue loop with smaller chunks.
            continue;
          }
        }
      } finally {
        await fh.close();
      }

      throwIfTransferAborted(options.signal);
      options.onProgress?.({
        operationId,
        hostId: peer.target.hostId,
        phase: 'verifying',
        protocol: 'resumable-upload-v1',
        sentBytes: saved.manifest.sizeBytes,
        totalBytes: saved.manifest.sizeBytes,
        transportUsed,
        endpointUsed,
      });
      const completeTimeoutMs = Math.max(
        60_000,
        Math.min(600_000, Math.ceil(saved.manifest.sizeBytes / (16 * 1024 * 1024)) * 1000),
      );
      const completeDeadline = Date.now() + CONCURRENCY_WAIT_BUDGET_MS;
      let completeConcurrencyAttempt = 0;
      let completeBusyAttempt = 0;
      while (true) {
        let completeRes: PinnedRequestResult;
        try {
          completeRes = await sendUploadReq({
            path: `/v1/uploads/complete?${baseQs()}`,
            method: 'POST',
            timeoutMs: completeTimeoutMs,
          });
        } catch (err) {
          if (isTransientOutcomeError(err)) {
            try {
              const polled = await queryUploadStatus();
              endpointUsed = polled.endpointUsed;
              if (polled.receipt?.phase === 'completed') {
                return finalize(
                  'completed',
                  endpointUsed,
                  (polled.receipt.result as Record<string, unknown> | undefined) ?? polled.receipt,
                );
              }
              if (polled.receipt?.phase === 'verifying') {
                return await reconcileVerifyingViaFileTransfers(endpointUsed, true);
              }
            } catch {
              /* fall through to outcome-unknown */
            }
            return finalize('outcome-unknown', endpointUsed);
          }
          throw err;
        }
        endpointUsed = completeRes.endpointUsed;
        if (completeRes.statusCode === 200) {
          const completed = JSON.parse(completeRes.bodyText) as Record<string, unknown>;
          const finalPhase = typeof completed.phase === 'string' ? completed.phase : 'completed';
          if (finalPhase === 'verifying') {
            return await reconcileVerifyingViaFileTransfers(completeRes.endpointUsed, true);
          }
          return finalize(
            finalPhase,
            completeRes.endpointUsed,
            (completed.result as Record<string, unknown> | undefined) ?? completed,
          );
        }
        const completeErr = createPeerHttpError(
          completeRes.statusCode,
          completeRes.bodyText,
          `HTTP_${completeRes.statusCode}`,
          completeRes.headers,
        );
        if (isRetryableConcurrencyError(completeErr) && Date.now() < completeDeadline) {
          const base =
            completeErr.retryAfterMs ??
            CONCURRENCY_BACKOFF_MS[
              Math.min(completeConcurrencyAttempt, CONCURRENCY_BACKOFF_MS.length - 1)
            ]!;
          completeConcurrencyAttempt += 1;
          await sleepMs(
            Math.min(jitteredDelayMs(base), Math.max(50, completeDeadline - Date.now())),
          );
          continue;
        }
        if (completeErr.code === 'UPLOAD_BUSY' && completeBusyAttempt < busyDelays.length) {
          await sleepMs(busyDelays[completeBusyAttempt]!);
          completeBusyAttempt += 1;
          const polled = await queryUploadStatus();
          endpointUsed = polled.endpointUsed;
          if (polled.receipt?.phase === 'completed') {
            return finalize(
              'completed',
              endpointUsed,
              (polled.receipt.result as Record<string, unknown> | undefined) ?? polled.receipt,
            );
          }
          if (polled.receipt?.phase === 'verifying') {
            return await reconcileVerifyingViaFileTransfers(endpointUsed, true);
          }
          continue;
        }
        throw completeErr;
      }
    } finally {
      closeDirectSession();
    }
  }

  // Legacy file-transfer-v1 path (strictly preserved for existing intents & older Hosts; never cross-submits).
  const queryQs = new URLSearchParams({ hostId: peer.target.hostId, id: operationId }).toString();
  const queryRes = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/file-transfers?${queryQs}`,
    method: 'GET',
    timeoutMs: 12_000,
  });

  let existingReceipt: Record<string, unknown> | undefined;
  if (queryRes.result.statusCode === 200) {
    existingReceipt = JSON.parse(queryRes.result.bodyText) as Record<string, unknown>;
    if (existingReceipt.phase === 'completed' || action !== 'resume') {
      return finalize(
        typeof existingReceipt.phase === 'string' ? existingReceipt.phase : 'prepared',
        queryRes.result.endpointUsed,
        existingReceipt,
      );
    }
  } else if (queryRes.result.statusCode !== 404) {
    throw createPeerHttpError(
      queryRes.result.statusCode,
      queryRes.result.bodyText,
      `HTTP_${queryRes.result.statusCode}`,
      queryRes.result.headers,
    );
  }

  if (action === 'status') {
    return finalize('not-found', queryRes.result.endpointUsed);
  }
  if (action === 'send' && !createdHere) {
    return finalize(
      queryRes.result.statusCode === 404 ? 'not-found' : 'prepared',
      queryRes.result.endpointUsed,
      existingReceipt,
    );
  }

  assertSafePrivateRead(contentPath);
  const contentStat = lstatSync(contentPath);
  if (contentStat.size !== saved.manifest.sizeBytes) {
    throw Object.assign(new Error('SAVED_CONTENT_CHANGED'), { code: 'SAVED_CONTENT_CHANGED' });
  }
  const hashedContent = await streamHashFile(contentPath, saved.manifest.sizeBytes);
  if (
    hashedContent.sizeBytes !== saved.manifest.sizeBytes ||
    hashedContent.sha256 !== saved.manifest.sha256
  ) {
    throw Object.assign(new Error('SAVED_CONTENT_CHANGED'), { code: 'SAVED_CONTENT_CHANGED' });
  }

  if (!existingReceipt) {
    existingReceipt = await withConcurrencyRetry(
      async () =>
        (
          await executeAuthenticatedPeerRequest(registry, peer, {
            path: '/v1/file-transfers',
            method: 'POST',
            body: JSON.stringify(saved.manifest),
            timeoutMs: 20_000,
          })
        ).result,
      (res) => JSON.parse(res.bodyText) as Record<string, unknown>,
    );
    if (existingReceipt.phase === 'completed') {
      return finalize('completed', queryRes.result.endpointUsed, existingReceipt);
    }
  }

  throwIfTransferAborted(options.signal);
  options.onProgress?.({
    operationId,
    hostId: peer.target.hostId,
    phase: 'uploading',
    protocol: 'legacy-file-transfer-v1',
    sentBytes: 0,
    totalBytes: saved.manifest.sizeBytes,
    transportUsed: queryRes.result.transportUsed,
    endpointUsed: queryRes.result.endpointUsed,
  });
  lastReportedTransport = queryRes.result.transportUsed;
  const legacyUploadTimeoutMs = Math.max(
    60_000,
    Math.min(1_800_000, Math.ceil(saved.manifest.sizeBytes / (2 * 1024 * 1024)) * 1000),
  );
  const completedResult = await withConcurrencyRetry(
    async () =>
      (
        await executeAuthenticatedPeerRequest(registry, peer, {
          path: `/v1/file-transfers/content?${queryQs}`,
          method: 'POST',
          bodyFilePath: contentPath,
          bodyLength: saved.manifest.sizeBytes,
          contentType: 'application/octet-stream',
          timeoutMs: legacyUploadTimeoutMs,
        })
      ).result,
    (res) => ({
      endpointUsed: res.endpointUsed,
      receipt: JSON.parse(res.bodyText) as Record<string, unknown>,
    }),
  );
  return finalize(
    typeof completedResult.receipt.phase === 'string' ? completedResult.receipt.phase : 'completed',
    completedResult.endpointUsed,
    completedResult.receipt,
  );
}

export async function cancelPeerFileTransfer(
  registry: UnifiedPeerRegistry,
  selector: string,
  operationId: string,
): Promise<{
  operationId: string;
  hostId: string;
  status: 'cancelled' | 'completed' | 'not-found';
  endpointUsed?: string;
  receipt?: Record<string, unknown>;
}> {
  const id = operationId.toLowerCase();
  if (!UUID_PATTERN.test(id)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const transferDir = join(registry.configDir, 'file-transfers', id);
  const intentPath = join(transferDir, 'intent.json');
  const contentPath = join(transferDir, 'content.bin');
  const receiptPath = join(transferDir, 'receipt.json');

  let saved: SavedFileTransferIntent | null = null;
  if (existsSync(intentPath)) {
    assertSafePrivateRead(intentPath);
    saved = JSON.parse(readFileSync(intentPath, 'utf8')) as SavedFileTransferIntent;
  }

  let remoteStatus: 'cancelled' | 'completed' | 'not-found' = 'cancelled';
  let endpointUsed: string | undefined;
  let remoteReceipt: Record<string, unknown> | undefined;

  if (saved?.protocol === 'resumable-upload-v1') {
    const uploadTarget = stripRelayMachineTarget(saved.target ?? peer.target);
    const qs = new URLSearchParams({
      hostId: peer.target.hostId,
      target: JSON.stringify(uploadTarget),
      id,
    }).toString();
    try {
      const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/uploads/cancel?${qs}`,
        method: 'POST',
        timeoutMs: 12_000,
      });
      endpointUsed = result.endpointUsed;
      if (result.statusCode === 200) {
        const parsed = JSON.parse(result.bodyText) as Record<string, unknown>;
        remoteReceipt = parsed;
        if (parsed.phase === 'completed') {
          remoteStatus = 'completed';
        }
      } else if (result.statusCode === 404) {
        remoteStatus = 'not-found';
      }
    } catch {
      /* Local cancellation still cleans up snapshot and marks cancelled. */
    }
  }

  if (existsSync(contentPath)) {
    rmSync(contentPath, { force: true });
  }
  if (existsSync(transferDir)) {
    writeAtomicPrivateFile(
      receiptPath,
      JSON.stringify(
        {
          operation: 'cancel',
          hostId: peer.target.hostId,
          operationId: id,
          ...(endpointUsed ? { endpointUsed } : {}),
          status: remoteStatus === 'completed' ? 'completed' : 'cancelled',
          ...(remoteReceipt ? { receipt: remoteReceipt } : {}),
          checkedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );
  }
  return {
    operationId: id,
    hostId: peer.target.hostId,
    status: remoteStatus,
    ...(endpointUsed ? { endpointUsed } : {}),
    ...(remoteReceipt ? { receipt: remoteReceipt } : {}),
  };
}

export function listLocalOutgoingFileTransfers(
  registry: UnifiedPeerRegistry,
  limit = 100,
): LocalOutgoingFileTransferSummary[] {
  const transfersRoot = join(registry.configDir, 'file-transfers');
  if (!existsSync(transfersRoot)) return [];
  const entries = readdirSync(transfersRoot, { withFileTypes: true });
  const results: LocalOutgoingFileTransferSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) continue;
    const dir = join(transfersRoot, entry.name);
    const intentPath = join(dir, 'intent.json');
    if (!existsSync(intentPath)) continue;
    try {
      assertSafePrivateRead(intentPath);
      const intent = JSON.parse(readFileSync(intentPath, 'utf8')) as SavedFileTransferIntent;
      if (intent.version !== 1 || !intent.manifest?.id) continue;
      const receiptPath = join(dir, 'receipt.json');
      const contentPath = join(dir, 'content.bin');
      let status = 'interrupted';
      let endpointUsed: string | undefined;
      let destinationPath: string | undefined;
      let committedBytes: number | undefined;
      let updatedAt = intent.createdAt;
      if (existsSync(receiptPath)) {
        try {
          assertSafePrivateRead(receiptPath);
          const rec = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
          if (typeof rec.status === 'string') status = rec.status;
          if (typeof rec.endpointUsed === 'string') endpointUsed = rec.endpointUsed;
          if (typeof rec.checkedAt === 'string') updatedAt = rec.checkedAt;
          const inner =
            rec.receipt && typeof rec.receipt === 'object'
              ? (rec.receipt as Record<string, unknown>)
              : undefined;
          if (typeof inner?.destinationPath === 'string') destinationPath = inner.destinationPath;
          if (typeof inner?.committedBytes === 'number') committedBytes = inner.committedBytes;
          if (typeof inner?.phase === 'string' && inner.phase === 'completed') status = 'completed';
        } catch {
          /* Keep intent-only fallback if receipt cannot be read. */
        }
      }
      results.push({
        operationId: intent.manifest.id,
        hostId: intent.manifest.hostId,
        name: intent.manifest.name,
        mediaType: intent.manifest.mediaType,
        sizeBytes: intent.manifest.sizeBytes,
        sha256: intent.manifest.sha256,
        protocol:
          intent.protocol === 'resumable-upload-v1'
            ? 'resumable-upload-v1'
            : 'legacy-file-transfer-v1',
        createdAt: intent.createdAt,
        updatedAt,
        status,
        ...(endpointUsed ? { endpointUsed } : {}),
        ...(destinationPath ? { destinationPath } : {}),
        ...(committedBytes !== undefined ? { committedBytes } : {}),
        hasContentSnapshot: existsSync(contentPath),
      });
    } catch {
      /* Skip malformed transfer directories cleanly. */
    }
  }
  results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return results.slice(0, Math.max(1, Math.min(200, limit)));
}

export function dismissLocalOutgoingFileTransfer(
  registry: UnifiedPeerRegistry,
  operationId: string,
): boolean {
  const id = operationId.toLowerCase();
  if (!UUID_PATTERN.test(id)) return false;
  const dir = join(registry.configDir, 'file-transfers', id);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

async function requestPeerScheduledTasksJson<T>(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    path: string;
    method: 'GET' | 'POST';
    body?: unknown;
    timeoutMs?: number;
  },
): Promise<T> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const sep = options.path.includes('?') ? '&' : '?';
  const fullPath = `${options.path}${sep}hostId=${encodeURIComponent(peer.target.hostId)}`;
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: fullPath,
    method: options.method,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    timeoutMs: options.timeoutMs ?? 15_000,
  });
  let parsed: unknown;
  try {
    parsed = result.bodyText ? JSON.parse(result.bodyText) : null;
  } catch {
    parsed = null;
  }
  if (result.statusCode < 200 || result.statusCode >= 300) {
    const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
    const message =
      typeof errObj.error === 'string'
        ? errObj.error
        : typeof errObj.message === 'string'
          ? errObj.message
          : `HTTP ${result.statusCode}`;
    const code = typeof errObj.code === 'string' ? errObj.code : `HTTP_${result.statusCode}`;
    throw Object.assign(new Error(message), { code, statusCode: result.statusCode });
  }
  return parsed as T;
}

export async function fetchPeerScheduledTasks(
  registry: UnifiedPeerRegistry,
  selector: string,
  options?: { timeoutMs?: number },
): Promise<ScheduledTasksListResult> {
  return await requestPeerScheduledTasksJson<ScheduledTasksListResult>(registry, selector, {
    path: '/v1/scheduled-tasks',
    method: 'GET',
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export async function fetchPeerScheduledTaskCalendar(
  registry: UnifiedPeerRegistry,
  selector: string,
  params: { range: 'day' | 'week' | 'month'; date?: string; includePaused?: boolean },
  options?: { timeoutMs?: number },
): Promise<ScheduledTasksCalendarResult> {
  const qs = new URLSearchParams({ range: params.range });
  if (params.date) qs.set('date', params.date);
  if (params.includePaused === false) qs.set('includePaused', '0');
  return await requestPeerScheduledTasksJson<ScheduledTasksCalendarResult>(registry, selector, {
    path: `/v1/scheduled-tasks/calendar?${qs.toString()}`,
    method: 'GET',
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export async function getPeerScheduledTask(
  registry: UnifiedPeerRegistry,
  selector: string,
  scheduleId: string,
): Promise<ScheduledTaskRecord> {
  return await requestPeerScheduledTasksJson<ScheduledTaskRecord>(registry, selector, {
    path: `/v1/scheduled-tasks/${encodeURIComponent(scheduleId)}`,
    method: 'GET',
  });
}

export async function createPeerScheduledTask(
  registry: UnifiedPeerRegistry,
  selector: string,
  input: CreateScheduledTaskInput,
): Promise<ScheduledTaskRecord> {
  return await requestPeerScheduledTasksJson<ScheduledTaskRecord>(registry, selector, {
    path: '/v1/scheduled-tasks',
    method: 'POST',
    body: input,
  });
}

export async function updatePeerScheduledTask(
  registry: UnifiedPeerRegistry,
  selector: string,
  scheduleId: string,
  patch: UpdateScheduledTaskInput,
): Promise<ScheduledTaskRecord> {
  return await requestPeerScheduledTasksJson<ScheduledTaskRecord>(registry, selector, {
    path: `/v1/scheduled-tasks/${encodeURIComponent(scheduleId)}/update`,
    method: 'POST',
    body: patch,
  });
}

export async function deletePeerScheduledTask(
  registry: UnifiedPeerRegistry,
  selector: string,
  scheduleId: string,
): Promise<{ deleted: boolean; scheduleId: string }> {
  return await requestPeerScheduledTasksJson<{ deleted: boolean; scheduleId: string }>(
    registry,
    selector,
    {
      path: `/v1/scheduled-tasks/${encodeURIComponent(scheduleId)}/delete`,
      method: 'POST',
      body: {},
    },
  );
}

export async function setPeerScheduledTaskEnabled(
  registry: UnifiedPeerRegistry,
  selector: string,
  scheduleId: string,
  enabled: boolean,
): Promise<ScheduledTaskRecord> {
  return await requestPeerScheduledTasksJson<ScheduledTaskRecord>(registry, selector, {
    path: `/v1/scheduled-tasks/${encodeURIComponent(scheduleId)}/${enabled ? 'enable' : 'disable'}`,
    method: 'POST',
    body: {},
  });
}

export async function runPeerScheduledTask(
  registry: UnifiedPeerRegistry,
  selector: string,
  scheduleId: string,
  options: { clientOperationId?: string; triggerSource?: ScheduledTaskTriggerSource } = {},
): Promise<ScheduledTaskRunRecord> {
  return await requestPeerScheduledTasksJson<ScheduledTaskRunRecord>(registry, selector, {
    path: `/v1/scheduled-tasks/${encodeURIComponent(scheduleId)}/run`,
    method: 'POST',
    body: options,
    timeoutMs: 25_000,
  });
}

export async function fetchPeerScheduledTaskRuns(
  registry: UnifiedPeerRegistry,
  selector: string,
  scheduleId: string,
  limit = 20,
): Promise<{ scheduleId: string; runs: readonly ScheduledTaskRunRecord[] }> {
  return await requestPeerScheduledTasksJson<{
    scheduleId: string;
    runs: readonly ScheduledTaskRunRecord[];
  }>(registry, selector, {
    path: `/v1/scheduled-tasks/${encodeURIComponent(scheduleId)}/runs?limit=${encodeURIComponent(String(limit))}`,
    method: 'GET',
  });
}

export async function reportPeerScheduledTaskRun(
  registry: UnifiedPeerRegistry,
  selector: string,
  report: ReportScheduledTaskRunInput,
): Promise<ScheduledTaskRunRecord> {
  return await requestPeerScheduledTasksJson<ScheduledTaskRunRecord>(registry, selector, {
    path: `/v1/scheduled-tasks/runs/${encodeURIComponent(report.runId)}/report`,
    method: 'POST',
    body: report,
  });
}

/**
 * Reusable authenticated transport session for long-polling (e.g. RemoteAttentionSubscriber).
 * Reuses a pinned TLS keep-alive session for direct connections or a single long-lived
 * authenticated RelayE2eeTunnelClient for relay connections, preventing per-poll tunnel churn.
 */
export class PersistentPeerStreamSession {
  private directSession: PinnedTlsHttpSession | null = null;
  private directEndpointKey = '';
  private lastWorkingDirectEndpoint = '';
  private relayRoomClient: RelayRoomClient | null = null;
  private relayTunnel: RelayE2eeTunnelClient | null = null;
  private relayKey = '';
  private relayStickyUntilMs = 0;
  private generation = 0;
  private readonly inFlightCancelers = new Set<() => void>();
  private closed = false;

  constructor(private readonly registry: UnifiedPeerRegistry) {}

  close(): void {
    this.closed = true;
    this.generation += 1;
    for (const cancel of [...this.inFlightCancelers]) {
      try {
        cancel();
      } catch {
        /* ignore */
      }
    }
    this.inFlightCancelers.clear();
    this.resetDirect();
    this.resetRelay();
  }

  private resetDirect(): void {
    try {
      this.directSession?.close();
    } catch {
      /* ignore */
    }
    this.directSession = null;
    this.directEndpointKey = '';
  }

  private resetRelay(): void {
    try {
      this.relayTunnel?.close('SESSION_RESET', true);
    } catch {
      /* ignore */
    }
    try {
      this.relayRoomClient?.close();
    } catch {
      /* ignore */
    }
    this.relayTunnel = null;
    this.relayRoomClient = null;
    this.relayKey = '';
  }

  async requestGet(
    peer: UnifiedPeerEntry,
    path: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<PinnedRequestResult> {
    if (this.closed || options.signal?.aborted) {
      throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
    }
    const cred = this.registry.resolveCredential(peer);
    if (!cred) {
      throw Object.assign(new Error(`PEER_NOT_AUTHORIZED: ${peer.name}`), {
        code: 'PEER_NOT_AUTHORIZED',
      });
    }
    const expectedFingerprint = peer.trustedFingerprint ?? peer.fingerprint;
    if (!expectedFingerprint) {
      throw Object.assign(new Error(`PEER_MISSING_TLS_PIN: ${peer.name}`), {
        code: 'INVALID_TLS_PIN',
      });
    }

    let effectiveMode: NetworkMode;
    if (process.env.AGENT_HUB_NETWORK_MODE?.trim()) {
      effectiveMode = parseNetworkMode(process.env.AGENT_HUB_NETWORK_MODE.trim());
    } else {
      try {
        effectiveMode = new SharedNetworkConfigStore({ configDir: this.registry.configDir }).read()
          .networkMode;
      } catch {
        effectiveMode = 'direct';
      }
    }

    const doRelay = async (): Promise<PinnedRequestResult> => {
      const netConfig = new SharedNetworkConfigStore({ configDir: this.registry.configDir }).read();
      if (!netConfig.relayUrl || !netConfig.roomSecret) {
        throw Object.assign(new Error('RELAY_NOT_CONFIGURED'), { code: 'RELAY_NOT_CONFIGURED' });
      }
      if (
        peer.relayRoute?.roomId &&
        netConfig.roomId &&
        peer.relayRoute.roomId !== netConfig.roomId
      ) {
        throw Object.assign(new Error('RELAY_ROOM_MISMATCH'), { code: 'RELAY_ROOM_MISMATCH' });
      }
      const key = `${netConfig.relayUrl}|${peer.target.hostId}|${expectedFingerprint}|${cred.token}`;
      const gen = this.generation;
      if (!this.relayTunnel || this.relayKey !== key) {
        this.resetRelay();
        if (this.closed || options.signal?.aborted || gen !== this.generation) {
          throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
        }
        const client = new RelayRoomClient({
          relayUrl: netConfig.relayUrl,
          roomSecret: netConfig.roomSecret,
          accessToken: netConfig.accessToken,
        });
        let tunnel: RelayE2eeTunnelClient | null = null;
        let handedOff = false;
        const abortConnect = () => {
          try {
            tunnel?.close('CLIENT_ABORT', true);
          } catch {
            /* ignore */
          }
          try {
            client.close();
          } catch {
            /* ignore */
          }
        };
        this.inFlightCancelers.add(abortConnect);
        options.signal?.addEventListener('abort', abortConnect, { once: true });
        try {
          tunnel = await client.openTunnel({
            targetHostId: peer.target.hostId,
            expectedTarget: stripRelayMachineTarget(peer.target),
            expectedFingerprint,
            timeoutMs: 12_000,
          });
          if (this.closed || options.signal?.aborted || gen !== this.generation) {
            throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
          }
          await tunnel.authenticateDevice(cred.token, peer.target, 10_000);
          if (this.closed || options.signal?.aborted || gen !== this.generation) {
            throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
          }
          this.relayRoomClient = client;
          this.relayTunnel = tunnel;
          this.relayKey = key;
          handedOff = true;
        } finally {
          this.inFlightCancelers.delete(abortConnect);
          options.signal?.removeEventListener('abort', abortConnect);
          if (!handedOff) {
            abortConnect();
          }
        }
      }
      if (this.closed || options.signal?.aborted || gen !== this.generation || !this.relayTunnel) {
        throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
      }
      try {
        const res = await this.relayTunnel.request({
          method: 'GET',
          path,
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${cred.token}`,
          },
          timeoutMs: options.timeoutMs ?? 35_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        return {
          statusCode: res.statusCode,
          bodyText: res.bodyText,
          endpointUsed: `relay://${netConfig.relayUrl.replace(/^https?:\/\//, '')}/${peer.target.hostId}`,
          peerFingerprint: this.relayTunnel.hostFingerprint,
          peerCertPem: this.relayTunnel.hostCertPem,
          transportUsed: 'relay',
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (this.closed || code !== 'ABORTED') {
          this.resetRelay();
          this.relayStickyUntilMs = 0;
        }
        throw err;
      }
    };

    if (effectiveMode === 'relay') {
      this.resetDirect();
      const result = await doRelay();
      if (result.statusCode === 401 || result.statusCode === 403) {
        throw createPeerHttpError(
          result.statusCode,
          result.bodyText,
          result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
        );
      }
      return result;
    }

    // In hybrid mode, reuse an already-established healthy Relay tunnel during sticky window
    // instead of burning 10s×N unreachable direct timeouts before every single long-poll.
    if (effectiveMode === 'hybrid' && this.relayTunnel && Date.now() < this.relayStickyUntilMs) {
      try {
        const result = await doRelay();
        if (result.statusCode === 401 || result.statusCode === 403) {
          throw createPeerHttpError(
            result.statusCode,
            result.bodyText,
            result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
          );
        }
        return result;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (
          code === 'ABORTED' ||
          options.signal?.aborted ||
          code === 'CREDENTIALS_REJECTED' ||
          code === 'PEER_FORBIDDEN'
        ) {
          throw err;
        }
        this.relayStickyUntilMs = 0;
      }
    }

    const rawEndpoints = orderedPeerEndpoints(peer);
    const endpoints =
      this.lastWorkingDirectEndpoint && rawEndpoints.includes(this.lastWorkingDirectEndpoint)
        ? [
            this.lastWorkingDirectEndpoint,
            ...rawEndpoints.filter((e) => e !== this.lastWorkingDirectEndpoint),
          ]
        : rawEndpoints;
    if (endpoints.length === 0) {
      if (effectiveMode === 'hybrid') {
        const result = await doRelay();
        if (result.statusCode === 401 || result.statusCode === 403) {
          throw createPeerHttpError(
            result.statusCode,
            result.bodyText,
            result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
          );
        }
        this.relayStickyUntilMs = Date.now() + 2 * 60_000;
        return result;
      }
      throw Object.assign(new Error(`PEER_NO_ROUTES: ${peer.name}`), { code: 'PEER_NO_ROUTES' });
    }

    let lastErr: unknown;
    for (const endpointUrl of endpoints) {
      if (this.closed || options.signal?.aborted) {
        throw Object.assign(new Error('ABORTED'), { code: 'ABORTED', dispatched: false });
      }
      const key = `${endpointUrl}|${expectedFingerprint}|${cred.token}`;
      if (!this.directSession || this.directEndpointKey !== key) {
        this.resetDirect();
        this.directSession = new PinnedTlsHttpSession({
          endpointUrl,
          expectedFingerprint,
          ...(peer.certificatePath ? { certificatePath: peer.certificatePath } : {}),
          authorization: `Bearer ${cred.token}`,
          connectTimeoutMs: 10_000,
        });
        this.directEndpointKey = key;
      }
      try {
        const result = await this.directSession.request({
          path,
          method: 'GET',
          timeoutMs: options.timeoutMs ?? 35_000,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (result.statusCode === 401 || result.statusCode === 403) {
          throw createPeerHttpError(
            result.statusCode,
            result.bodyText,
            result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
            result.headers,
          );
        }
        this.lastWorkingDirectEndpoint = endpointUrl;
        this.relayStickyUntilMs = 0;
        return result;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ABORTED' || options.signal?.aborted) throw err;
        this.resetDirect();
        if (this.lastWorkingDirectEndpoint === endpointUrl) {
          this.lastWorkingDirectEndpoint = '';
        }
        if (code && NON_FAILOVER_ERROR_CODES.has(code)) throw err;
        lastErr = err;
      }
    }

    if (effectiveMode === 'hybrid') {
      const result = await doRelay();
      if (result.statusCode === 401 || result.statusCode === 403) {
        throw createPeerHttpError(
          result.statusCode,
          result.bodyText,
          result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
        );
      }
      this.relayStickyUntilMs = Date.now() + 2 * 60_000;
      return result;
    }

    throw (
      lastErr ??
      Object.assign(new Error(`PEER_UNREACHABLE: ${peer.name}`), { code: 'PEER_UNREACHABLE' })
    );
  }
}

async function requestPeerEventSubscriptionsJson<T>(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    path: string;
    method: 'GET' | 'POST';
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
    allowRouteFailover?: boolean;
  },
): Promise<T> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const sep = options.path.includes('?') ? '&' : '?';
  const fullPath = `${options.path}${sep}hostId=${encodeURIComponent(peer.target.hostId)}`;
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: fullPath,
    method: options.method,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    timeoutMs: options.timeoutMs ?? 15_000,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.allowRouteFailover !== undefined
      ? { allowRouteFailover: options.allowRouteFailover }
      : {}),
  });
  let parsed: unknown;
  try {
    parsed = result.bodyText ? JSON.parse(result.bodyText) : null;
  } catch {
    parsed = null;
  }
  if (result.statusCode < 200 || result.statusCode >= 300) {
    const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
    const message =
      typeof errObj.error === 'string'
        ? errObj.error
        : typeof errObj.message === 'string'
          ? errObj.message
          : `HTTP ${result.statusCode}`;
    const code = typeof errObj.code === 'string' ? errObj.code : `HTTP_${result.statusCode}`;
    throw Object.assign(new Error(message), { code, statusCode: result.statusCode });
  }
  return parsed as T;
}

export async function fetchPeerAttentionSnapshot(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { includeRemote?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AttentionSnapshotResult> {
  const qs = new URLSearchParams();
  if (options.includeRemote) qs.set('includeRemote', '1');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return await requestPeerEventSubscriptionsJson<AttentionSnapshotResult>(registry, selector, {
    path: `/v1/attention${suffix}`,
    method: 'GET',
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function pollPeerAttentionEvents(
  registry: UnifiedPeerRegistry,
  selector: string,
  params: { after?: number; epoch?: string; waitMs?: number; includeSnapshot?: boolean } = {},
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AttentionEventsPollResult> {
  const qs = new URLSearchParams();
  if (params.after !== undefined) qs.set('after', String(params.after));
  if (params.epoch !== undefined) qs.set('epoch', params.epoch);
  if (params.waitMs !== undefined) qs.set('waitMs', String(params.waitMs));
  if (params.includeSnapshot) qs.set('includeSnapshot', '1');
  const waitMs = params.waitMs ?? 25_000;
  return await requestPeerEventSubscriptionsJson<AttentionEventsPollResult>(registry, selector, {
    path: `/v1/attention/events?${qs.toString()}`,
    method: 'GET',
    timeoutMs: options.timeoutMs ?? waitMs + 10_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function fetchPeerEventSubscriptions(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { timeoutMs?: number } = {},
): Promise<EventSubscriptionsListResult> {
  return await requestPeerEventSubscriptionsJson<EventSubscriptionsListResult>(registry, selector, {
    path: '/v1/event-subscriptions',
    method: 'GET',
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
}

export async function getPeerEventSubscription(
  registry: UnifiedPeerRegistry,
  selector: string,
  ruleId: string,
): Promise<EventSubscriptionRule> {
  return await requestPeerEventSubscriptionsJson<EventSubscriptionRule>(registry, selector, {
    path: `/v1/event-subscriptions/${encodeURIComponent(ruleId)}`,
    method: 'GET',
  });
}

export async function createPeerEventSubscription(
  registry: UnifiedPeerRegistry,
  selector: string,
  input: CreateEventSubscriptionInput,
): Promise<EventSubscriptionRule> {
  return await requestPeerEventSubscriptionsJson<EventSubscriptionRule>(registry, selector, {
    path: '/v1/event-subscriptions',
    method: 'POST',
    body: input,
    allowRouteFailover: false,
  });
}

export async function updatePeerEventSubscription(
  registry: UnifiedPeerRegistry,
  selector: string,
  ruleId: string,
  patch: UpdateEventSubscriptionInput,
): Promise<EventSubscriptionRule> {
  return await requestPeerEventSubscriptionsJson<EventSubscriptionRule>(registry, selector, {
    path: `/v1/event-subscriptions/${encodeURIComponent(ruleId)}/update`,
    method: 'POST',
    body: patch,
    allowRouteFailover: false,
  });
}

export async function deletePeerEventSubscription(
  registry: UnifiedPeerRegistry,
  selector: string,
  ruleId: string,
): Promise<{ deleted: boolean; ruleId: string }> {
  return await requestPeerEventSubscriptionsJson<{ deleted: boolean; ruleId: string }>(
    registry,
    selector,
    {
      path: `/v1/event-subscriptions/${encodeURIComponent(ruleId)}/delete`,
      method: 'POST',
      body: {},
      allowRouteFailover: false,
    },
  );
}

export async function setPeerEventSubscriptionEnabled(
  registry: UnifiedPeerRegistry,
  selector: string,
  ruleId: string,
  enabled: boolean,
): Promise<EventSubscriptionRule> {
  return await requestPeerEventSubscriptionsJson<EventSubscriptionRule>(registry, selector, {
    path: `/v1/event-subscriptions/${encodeURIComponent(ruleId)}/${enabled ? 'enable' : 'disable'}`,
    method: 'POST',
    body: {},
    allowRouteFailover: false,
  });
}

export async function fetchPeerEventDeliveries(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { ruleId?: string; limit?: number; offset?: number } = {},
): Promise<EventDeliveriesListResult> {
  const qs = new URLSearchParams();
  if (options.limit !== undefined) qs.set('limit', String(options.limit));
  if (options.offset !== undefined) qs.set('offset', String(options.offset));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const path = options.ruleId
    ? `/v1/event-subscriptions/${encodeURIComponent(options.ruleId)}/deliveries${suffix}`
    : `/v1/event-subscriptions/deliveries${suffix}`;
  return await requestPeerEventSubscriptionsJson<EventDeliveriesListResult>(registry, selector, {
    path,
    method: 'GET',
  });
}

export async function testPeerEventSubscription(
  registry: UnifiedPeerRegistry,
  selector: string,
  ruleId: string,
  options: { dryRun?: boolean; clientOperationId?: string } = {},
): Promise<TestEventSubscriptionResult> {
  return await requestPeerEventSubscriptionsJson<TestEventSubscriptionResult>(registry, selector, {
    path: `/v1/event-subscriptions/${encodeURIComponent(ruleId)}/test`,
    method: 'POST',
    body: {
      dryRun: options.dryRun ?? true,
      ...(options.clientOperationId ? { clientOperationId: options.clientOperationId } : {}),
    },
    timeoutMs: 30_000,
    allowRouteFailover: false,
  });
}

export async function fetchPeerEventRoutingTargets(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { timeoutMs?: number } = {},
): Promise<EventRoutingTargetsResult> {
  return await requestPeerEventSubscriptionsJson<EventRoutingTargetsResult>(registry, selector, {
    path: '/v1/event-subscriptions/targets',
    method: 'GET',
    timeoutMs: options.timeoutMs ?? 15_000,
  });
}
