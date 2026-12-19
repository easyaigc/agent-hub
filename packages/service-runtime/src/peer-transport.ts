import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
} from 'node:fs';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { basename, join } from 'node:path';
import {
  parseNetworkMode,
  stripRelayMachineTarget,
  type NetworkMode,
  type RelayTransportKind,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from './host-lifecycle.js';
import { SharedNetworkConfigStore } from './network-config.js';
import { RelayRoomClient } from './relay-client.js';
import {
  assertSafePrivateRead,
  type UnifiedAntigravitySummary,
  type UnifiedPeerEntry,
  type UnifiedPeerRegistry,
} from './peer-registry.js';

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CHAT_ACTION_THREAD_ID_PATTERN = /^[a-zA-Z0-9_-]{8,100}$/;
const CODEX_SEND_MODES = ['auto', 'next-turn', 'queue', 'steer'] as const;
const HOST_CODEX_PERMISSION_MODE = 'full-access' as const;
const CODEX_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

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
  if (!CODEX_EFFORTS.includes(effort as (typeof CODEX_EFFORTS)[number])) {
    throw Object.assign(new Error('INVALID_EFFORT'), { code: 'INVALID_EFFORT' });
  }
  return effort;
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
}

const KNOWN_AUTH_ERROR_HINTS: Record<string, string> = {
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

export function createPeerHttpError(
  statusCode: number,
  bodyText: string,
  fallbackCode: string,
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
  const code =
    serverCode ??
    (statusCode === 401
      ? 'CREDENTIALS_REJECTED'
      : statusCode === 403
        ? 'PEER_FORBIDDEN'
        : fallbackCode);
  const hint = KNOWN_AUTH_ERROR_HINTS[code];
  const err = Object.assign(new Error(serverMessage ? `${code}: ${serverMessage}` : code), {
    code,
    statusCode,
    ...(hint ? { hint } : {}),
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
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<PinnedRequestResult> {
  const expectedFp = options.expectedFingerprint.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedFp)) {
    throw Object.assign(new Error('MISSING_OR_INVALID_TLS_FINGERPRINT'), {
      code: 'INVALID_TLS_PIN',
    });
  }

  let caPem: string | undefined;
  if (options.certificatePath && existsSync(options.certificatePath)) {
    assertSafePrivateRead(options.certificatePath);
    const pem = readFileSync(options.certificatePath, 'utf8');
    const cert = new X509Certificate(pem);
    const pinFp = sha256Hex(cert.raw);
    if (pinFp !== expectedFp) {
      throw Object.assign(new Error('TLS_PIN_CERTIFICATE_MISMATCH'), {
        code: 'TLS_PIN_CERTIFICATE_MISMATCH',
      });
    }
    caPem = pem;
  }

  const parsed = new URL(options.endpointUrl);
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('HTTPS_ENDPOINT_REQUIRED'), { code: 'HTTPS_REQUIRED' });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : 443;
  const timeoutMs = options.timeoutMs ?? 10_000;

  // Step 1: Establish TLS and strictly verify leaf DER SHA-256 BEFORE writing ANY HTTP bytes.
  const verified = await new Promise<{
    socket: TLSSocket;
    peerFingerprint: string;
    peerCertPem: string;
  }>((resolveTls, rejectTls) => {
    let done = false;
    const finishTls = (
      err?: Error,
      val?: { socket: TLSSocket; peerFingerprint: string; peerCertPem: string },
    ) => {
      if (done) return;
      done = true;
      clearTimeout(connectTimer);
      if (err) rejectTls(err);
      else resolveTls(val!);
    };
    const connectTimer = setTimeout(() => {
      socket.destroy();
      finishTls(Object.assign(new Error('NETWORK_TIMEOUT'), { code: 'TIMEOUT' }));
    }, timeoutMs);
    connectTimer.unref();

    const socket = tlsConnect({
      host,
      port,
      ...(caPem
        ? {
            ca: caPem,
            rejectUnauthorized: true,
            checkServerIdentity: (_hostname, peer) => {
              if (!Buffer.isBuffer(peer.raw) || sha256Hex(peer.raw) !== expectedFp) {
                return Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' });
              }
              return undefined;
            },
          }
        : { rejectUnauthorized: false }),
    });

    socket.once('error', (err) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        caPem &&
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
    });

    socket.once('secureConnect', () => {
      const x509 = socket.getPeerX509Certificate();
      if (!x509) {
        socket.destroy();
        finishTls(Object.assign(new Error('TLS_MISSING'), { code: 'TLS_MISSING' }));
        return;
      }
      const peerFp = sha256Hex(x509.raw);
      if (peerFp !== expectedFp) {
        socket.destroy();
        finishTls(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
        return;
      }
      finishTls(undefined, {
        socket,
        peerFingerprint: peerFp,
        peerCertPem: x509.toString(),
      });
    });
  });

  // Step 2: Only after leaf DER pin verified, write HTTP over that exact verified TLS socket.
  return await new Promise<PinnedRequestResult>((resolveReq, rejectReq) => {
    let settled = false;
    let dispatched = false;
    const finish = (err?: Error, value?: PinnedRequestResult) => {
      if (settled) return;
      settled = true;
      if (err) {
        if (!verified.socket.destroyed) verified.socket.destroy();
        rejectReq(err);
      } else {
        resolveReq(value!);
      }
    };

    // Single-use agent bound strictly to THIS already pin-verified TLSSocket (never reconnects silently).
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

    const req = httpRequest(
      {
        hostname: host,
        port,
        path: options.path,
        method: options.method,
        agent: oneShotAgent,
        headers: {
          Host: parsed.host,
          Accept: 'application/json',
          Connection: 'close',
          ...(options.headers ?? {}),
          ...(options.body !== undefined
            ? {
                'Content-Type':
                  options.contentType ??
                  (Buffer.isBuffer(options.body) ? 'application/octet-stream' : 'application/json'),
                'Content-Length': Buffer.isBuffer(options.body)
                  ? options.body.length
                  : Buffer.byteLength(options.body, 'utf8'),
              }
            : {}),
          ...(options.authorization ? { Authorization: options.authorization } : {}),
        },
        timeout: timeoutMs,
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
          finish(undefined, {
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            endpointUsed: `${parsed.protocol}//${parsed.host}`,
            peerFingerprint: verified.peerFingerprint,
            peerCertPem: verified.peerCertPem,
            transportUsed: classifyDirectTransportKind(options.endpointUrl),
          });
        });
        res.on('error', (err) => finish(err));
      },
    );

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
    dispatched = true;
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function orderedPeerEndpoints(peer: UnifiedPeerEntry): string[] {
  const rank = (kind: string, active: boolean) => {
    if (active) return 0;
    if (kind === 'lan') return 1;
    if (kind === 'tailscale') return 2;
    if (kind === 'bonjour') return 3;
    return 4;
  };
  const sorted = [...peer.routes].sort((a, b) => rank(a.kind, a.active) - rank(b.kind, b.active));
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
  },
): Promise<PinnedRequestResult> {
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
    contentType?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    allowRouteFailover?: boolean;
    networkMode?: NetworkMode;
  },
): Promise<{ result: PinnedRequestResult; authKind: 'device-token-v1' | 'legacy-client-key' }> {
  const cred = registry.resolveCredential(peer);
  if (!cred) {
    throw Object.assign(new Error(`PEER_NOT_AUTHORIZED: ${peer.name} (${peer.target.hostId})`), {
      code: 'PEER_NOT_AUTHORIZED',
      hint: KNOWN_AUTH_ERROR_HINTS.PEER_NOT_AUTHORIZED,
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

  const endpoints = orderedPeerEndpoints(peer);
  if (endpoints.length === 0) {
    if (effectiveMode === 'hybrid') {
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
        ...(options.contentType ? { contentType: options.contentType } : {}),
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (result.statusCode === 401 || result.statusCode === 403) {
        throw createPeerHttpError(
          result.statusCode,
          result.bodyText,
          result.statusCode === 401 ? 'CREDENTIALS_REJECTED' : 'PEER_FORBIDDEN',
        );
      }
      return { result, authKind: cred.authKind };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const wasDispatched = Boolean((error as { dispatched?: unknown })?.dispatched);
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
  archived: boolean;
  summary?: string;
  projectId?: string;
  createTime?: string;
  updateTime?: string;
}

export interface AntigravityConversationsResponse {
  version: 2;
  hostId: string;
  mode: 'machine-v2' | 'bound-v1';
  ready: boolean;
  updatedAt: string | null;
  conversations: AntigravityConversationSummary[];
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
    model?: string;
    effort?: string;
    resolvedModel?: string;
    conversationId: string | null;
    acceptedAt: string;
    state: string;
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

export async function probeUnifiedPeer(
  registry: UnifiedPeerRegistry,
  selector: string,
): Promise<{
  peer: UnifiedPeerEntry;
  endpointUsed: string;
  authKind: 'device-token-v1' | 'legacy-client-key';
  capabilities: string[];
  antigravity?: AntigravityStatusResponse;
}> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const { result, authKind } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/workspace',
    method: 'GET',
    timeoutMs: 8_000,
  });
  if (result.statusCode !== 200) {
    throw Object.assign(new Error(`WORKSPACE_HTTP_${result.statusCode}`), {
      code: `HTTP_${result.statusCode}`,
    });
  }
  const parsed = JSON.parse(result.bodyText) as {
    host?: { hostId?: unknown; name?: unknown };
    hostId?: unknown;
    capabilities?: unknown;
  };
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
      antigravity = JSON.parse(agyRes.result.bodyText) as AntigravityStatusResponse;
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

  const now = new Date().toISOString();
  const certPath = registry.saveCertificatePem(peer.target.hostId, result.peerCertPem);
  const updated = registry.upsertPeer({
    ...peer,
    capabilities,
    ...(hasAntigravityCapability ? { supportsAntigravity: true } : {}),
    ...(antigravitySummary ? { antigravity: antigravitySummary } : {}),
    certificatePath: certPath,
    trustedFingerprint: result.peerFingerprint,
    fingerprint: result.peerFingerprint,
    certificateChanged: false,
    authorizationStatus: 'authorized',
    authKind,
    lastVerifiedAt: now,
    routes: peer.routes.map((r) => ({
      ...r,
      active: r.endpoint === result.endpointUsed,
      ...(r.endpoint === result.endpointUsed ? { lastVerifiedAt: now } : {}),
    })),
  });

  return {
    peer: updated,
    endpointUsed: result.endpointUsed,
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
  options: { limit?: number } = {},
): Promise<{
  peerId: string;
  hostId: string;
  name: string;
  endpointUsed: string;
  mode: 'machine-v2' | 'bound-v1';
  ready: boolean;
  updatedAt: string | null;
  conversations: AntigravityConversationSummary[];
}> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const qs = new URLSearchParams({ hostId: peer.target.hostId });
  if (options.limit !== undefined) {
    const clamped = Math.max(1, Math.min(100, Math.floor(options.limit)));
    qs.set('limit', String(clamped));
  }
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
  return {
    peerId: peer.id,
    hostId: peer.target.hostId,
    name: peer.name,
    endpointUsed: result.endpointUsed,
    mode: data.mode,
    ready: data.ready,
    updatedAt: data.updatedAt,
    conversations: Array.isArray(data.conversations) ? data.conversations : [],
  };
}

// Only these Host guards precede intake. An incomplete intake or ID collision
// can belong to an already dispatched command, even if GET has no receipt yet.
function isBusyRejection(body: string): boolean {
  try {
    const { error } = JSON.parse(body);
    return (
      error === 'An earlier operation on this Antigravity conversation is pending' ||
      error === 'An earlier Antigravity operation is still pending' ||
      error === 'Antigravity desktop is not ready for a new message' ||
      error === 'Antigravity sidecar is not ready'
    );
  } catch {
    return false;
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
  createdAt: string;
  submitted: boolean;
  lastState?: string;
}

export async function sendPeerAntigravityMessage(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    operationId?: string;
    mode?: 'auto' | 'next-turn' | 'queue';
    action?: 'send' | 'create';
    conversationId?: string;
    title?: string;
    model?: string;
    effort?: string;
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
  const effort = options.effort?.toLowerCase();
  if (
    effort !== undefined &&
    (!options.model ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(options.model) ||
      !/^[a-z][a-z0-9_]{0,23}$/.test(effort) ||
      options.asUser === false)
  ) {
    throw Object.assign(new Error('Use --model <id> --effort <level> with create or user send'), {
      code: 'INVALID_ARGUMENT',
    });
  }
  const normalizedText = validateMessageText(options.text, 'antigravity');
  const textSha = sha256Hex(normalizedText);
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `antigravity-${operationId}.json`);

  const mode = options.mode ?? 'auto';
  const intentSha256 = sha256Hex(
    JSON.stringify([
      options.action,
      requestedConversationId,
      options.title,
      options.model,
      options.projectId,
      options.action === 'send' ? (options.asUser ?? true) : options.asUser,
      mode,
      textSha,
      // Do not change the fingerprint of pre-effort requests.
      ...(effort !== undefined ? [effort] : []),
    ]),
  );
  let ledger: AntigravityLedgerRecord | undefined;
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as AntigravityLedgerRecord;
    if (
      ledger.operationId !== operationId ||
      (effort !== undefined && !ledger.intentSha256) ||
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
    const selected = groups.find((group) => group.id === options.model);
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
  let resolvedAction: 'send' | 'create';
  let targetConversationId: string | null;
  let payload: string;

  if (isV2) {
    resolvedAction = options.action ?? (requestedConversationId ? 'send' : 'create');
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
    payload = JSON.stringify({
      ...(effort !== undefined
        ? { version: 3, target: fresh.status.target, effort }
        : { version: 2 }),
      hostId: peer.target.hostId,
      action: resolvedAction,
      ...(resolvedAction === 'send' && canQueue && mode !== 'next-turn' ? { mode: 'queue' } : {}),
      ...(targetConversationId ? { conversationId: targetConversationId } : {}),
      ...(options.title ? { title: options.title } : {}),
      ...(options.model ? { model: options.model } : {}),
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
    if (result.statusCode === 409 && isBusyRejection(result.bodyText)) {
      writeAtomicPrivateFile(
        ledgerPath,
        // Keep submitted=true as the replay fence for older CLI versions.
        JSON.stringify({ ...nextLedger, lastState: 'rejected-busy' }, null, 2) + '\n',
      );
      throw Object.assign(new Error(`ANTIGRAVITY_REJECTED_BUSY operationId=${operationId}`), {
        code: 'ANTIGRAVITY_REJECTED_BUSY',
      });
    }
    throw Object.assign(new Error(`ANTIGRAVITY_POST_HTTP_${result.statusCode}`), {
      code: `ANTIGRAVITY_HTTP_${result.statusCode}`,
    });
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

export async function fetchPeerCodexWorkspace(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { limit?: number; offset?: number } = {},
): Promise<{
  hostId: string;
  name: string;
  endpointUsed: string;
  totalProjects: number;
  totalThreads: number;
  projects: Array<{ id: string; name: string }>;
  threads: Array<{ id: string; title: string; projectId: string | null; state: string }>;
}> {
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });
  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/workspace',
    method: 'GET',
    timeoutMs: 10_000,
  });
  if (result.statusCode !== 200) {
    throw Object.assign(new Error(`WORKSPACE_HTTP_${result.statusCode}`), {
      code: `HTTP_${result.statusCode}`,
    });
  }
  const data = JSON.parse(result.bodyText) as {
    projects?: Array<{ id?: unknown; name?: unknown }>;
    threads?: Array<{
      id?: unknown;
      title?: unknown;
      projectId?: unknown;
      state?: unknown;
      archived?: unknown;
    }>;
  };
  const limit = Math.max(1, Math.min(50, options.limit ?? 20));
  const offset = Math.max(0, options.offset ?? 0);
  const projects = (data.projects ?? [])
    .filter((p) => typeof p.id === 'string' && typeof p.name === 'string')
    .map((p) => ({ id: p.id as string, name: p.name as string }));
  const threads = (data.threads ?? [])
    .filter((t) => typeof t.id === 'string' && t.archived !== true)
    .map((t) => ({
      id: t.id as string,
      title: typeof t.title === 'string' ? t.title : '',
      projectId: typeof t.projectId === 'string' ? t.projectId : null,
      state: typeof t.state === 'string' ? t.state : 'unknown',
    }));
  return {
    hostId: peer.target.hostId,
    name: peer.name,
    endpointUsed: result.endpointUsed,
    totalProjects: projects.length,
    totalThreads: threads.length,
    projects: projects.slice(offset, offset + limit),
    threads: threads.slice(offset, offset + limit),
  };
}

export async function fetchPeerCodexHistory(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: { threadId: string; limit?: number },
): Promise<{
  hostId: string;
  threadId: string;
  endpointUsed: string;
  ready: boolean;
  state: string;
  turnId: string | null;
  messages: Array<{ role: string; text: string }>;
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
    throw Object.assign(new Error(`HISTORY_HTTP_${result.statusCode}`), {
      code: `HTTP_${result.statusCode}`,
    });
  }
  const data = JSON.parse(result.bodyText) as {
    ready?: unknown;
    runtime?: { state?: unknown; turnId?: unknown };
    messages?: Array<{ role?: unknown; text?: unknown }>;
  };
  const limit = Math.max(1, Math.min(20, options.limit ?? 5));
  const rawMsgs = Array.isArray(data.messages) ? data.messages : [];
  const messages = rawMsgs.slice(-limit).map((m) => ({
    role: typeof m.role === 'string' ? m.role : 'unknown',
    text: typeof m.text === 'string' ? m.text.slice(0, 3_000) : '',
  }));
  return {
    hostId: peer.target.hostId,
    threadId: options.threadId,
    endpointUsed: result.endpointUsed,
    ready: data.ready === true,
    state: typeof data.runtime?.state === 'string' ? data.runtime.state : 'unknown',
    turnId: typeof data.runtime?.turnId === 'string' ? data.runtime.turnId : null,
    messages,
  };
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
    effort?: string;
    permissionMode?: string;
  },
): Promise<{
  operationId: string;
  hostId: string;
  threadId: string;
  endpointUsed: string;
  reusedExisting: boolean;
  result: Record<string, unknown>;
}> {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const mode = validateSendMode(options.mode);
  const hasPermissionModeArg = options.permissionMode !== undefined;
  const explicitEffort = validateEffort(options.effort);
  const expectedTurnId = options.expectedTurnId?.trim();
  if (mode === 'steer') {
    if (!expectedTurnId) {
      throw Object.assign(new Error('EXPECTED_TURN_ID_REQUIRED'), {
        code: 'EXPECTED_TURN_ID_REQUIRED',
      });
    }
    if (explicitEffort !== undefined || hasPermissionModeArg) {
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
      effort?: string;
      expectedTurnId?: string;
    };
    if (
      saved.hostId !== peer.target.hostId ||
      saved.threadId !== options.threadId ||
      saved.textSha256 !== textSha ||
      (saved.requestedMode !== undefined && saved.requestedMode !== mode) ||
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
    return {
      operationId,
      hostId: peer.target.hostId,
      threadId: options.threadId,
      endpointUsed: receiptRes.result.endpointUsed,
      reusedExisting: true,
      result: JSON.parse(receiptRes.result.bodyText) as Record<string, unknown>,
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
    ...(resolvedMode !== 'steer' && explicitEffort ? { effort: explicitEffort } : {}),
    ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
  };

  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/replies',
    method: 'POST',
    body: JSON.stringify(bodyObj),
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw createPeerHttpError(result.statusCode, result.bodyText, `HTTP_${result.statusCode}`);
  }
  return {
    operationId,
    hostId: peer.target.hostId,
    threadId: options.threadId,
    endpointUsed: result.endpointUsed,
    reusedExisting: false,
    result: JSON.parse(result.bodyText) as Record<string, unknown>,
  };
}

export async function createPeerCodexThread(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    projectId?: string | null;
    operationId?: string;
    text: string;
    effort?: string;
    permissionMode?: string;
  },
): Promise<{
  operationId: string;
  hostId: string;
  projectId: string | null;
  endpointUsed: string;
  reusedExisting: boolean;
  result: Record<string, unknown>;
}> {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const explicitEffort = validateEffort(options.effort);
  const normalizedText = validateMessageText(options.text, 'codex');
  const textSha = sha256Hex(normalizedText);
  const projectId = options.projectId?.trim() ? options.projectId.trim() : null;
  const peer = registry.resolvePeer(selector, { agentId: 'codex' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `codex-create-${operationId}.json`);
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      projectId: string | null;
      textSha256: string;
      permissionMode?: string;
      effort?: string;
    };
    if (
      saved.hostId !== peer.target.hostId ||
      saved.projectId !== projectId ||
      saved.textSha256 !== textSha ||
      (explicitEffort !== undefined &&
        saved.effort !== undefined &&
        saved.effort !== explicitEffort)
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
    const status = await fetchPeerCodexCreationStatus(registry, selector, { operationId });
    return {
      operationId,
      hostId: peer.target.hostId,
      projectId,
      endpointUsed: status.endpointUsed,
      reusedExisting: true,
      result: status.result,
    };
  }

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
        ...(explicitEffort ? { effort: explicitEffort } : {}),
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
    ...(explicitEffort ? { effort: explicitEffort } : {}),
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
  if (preparedData.phase !== 'prepared') {
    return {
      operationId,
      hostId: peer.target.hostId,
      projectId,
      endpointUsed: prepared.result.endpointUsed,
      reusedExisting: false,
      result: preparedData,
    };
  }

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
  return {
    operationId,
    hostId: peer.target.hostId,
    projectId,
    endpointUsed: submitted.result.endpointUsed,
    reusedExisting: false,
    result: JSON.parse(submitted.result.bodyText) as Record<string, unknown>,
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
    timeoutMs: 10_000,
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

interface SavedFileTransferIntent {
  version: 1;
  /** Fixed at intent creation so legacy intents NEVER cross-protocol resubmit to /v1/uploads. */
  protocol?: 'legacy-file-transfer-v1' | 'resumable-upload-v1';
  target?: RuntimeTarget;
  maxChunkBytes?: number;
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

function readChunkSlice(filePath: string, offset: number, length: number): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const n = readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return total === length ? buf : buf.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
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

export async function transferPeerFile(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: {
    action: 'send' | 'status' | 'resume';
    operationId?: string;
    filePath?: string;
    mediaType?: string;
  },
): Promise<{
  operation: 'send' | 'status' | 'resume';
  hostId: string;
  operationId: string;
  endpointUsed: string;
  status: string;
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
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) {
      throw Object.assign(new Error('REGULAR_SOURCE_FILE_REQUIRED'), {
        code: 'REGULAR_SOURCE_FILE_REQUIRED',
      });
    }
    const bytes = readFileSync(options.filePath);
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
    let negotiatedMaxChunkBytes = 256 * 1024;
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
          negotiatedMaxChunkBytes = Math.min(cap.maxChunkBytes, 256 * 1024);
        }
      }
    } catch {
      /* Older Host without /v1/uploads/capabilities falls back cleanly to legacy-file-transfer-v1. */
    }
    saved = {
      version: 1,
      protocol: negotiatedProtocol,
      target: cleanTarget,
      ...(negotiatedProtocol === 'resumable-upload-v1'
        ? { maxChunkBytes: negotiatedMaxChunkBytes }
        : {}),
      manifest: {
        hostId: peer.target.hostId,
        id: operationId,
        name,
        mediaType,
        sizeBytes: bytes.length,
        sha256: sha256Hex(bytes),
      },
      createdAt: new Date().toISOString(),
    };
    writeAtomicPrivateFile(contentPath, bytes);
    writeAtomicPrivateFile(intentPath, JSON.stringify(saved, null, 2) + '\n');
    createdHere = true;
  } else if (action === 'send' && options.filePath) {
    const bytes = readFileSync(options.filePath);
    if (
      sha256Hex(bytes) !== saved.manifest.sha256 ||
      bytes.length !== saved.manifest.sizeBytes ||
      basename(options.filePath) !== saved.manifest.name ||
      (options.mediaType && options.mediaType !== saved.manifest.mediaType)
    ) {
      throw Object.assign(new Error('TRANSFER_INTENT_IMMUTABLE'), {
        code: 'TRANSFER_INTENT_IMMUTABLE',
      });
    }
  }

  const finalize = (status: string, endpointUsed: string, receipt?: Record<string, unknown>) => {
    const out = {
      operation: action,
      hostId: peer.target.hostId,
      operationId,
      endpointUsed,
      status,
      ...(receipt ? { receipt } : {}),
    };
    writeAtomicPrivateFile(
      receiptPath,
      JSON.stringify({ ...out, checkedAt: new Date().toISOString() }, null, 2) + '\n',
    );
    if ((receipt?.phase === 'completed' || status === 'completed') && existsSync(contentPath)) {
      rmSync(contentPath, { force: true });
    }
    return out;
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

    const queryUploadStatus = async () => {
      const res = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/uploads?${baseQs()}`,
        method: 'GET',
        timeoutMs: 12_000,
      });
      if (res.result.statusCode === 404) {
        return {
          receipt: null as Record<string, unknown> | null,
          endpointUsed: res.result.endpointUsed,
        };
      }
      if (res.result.statusCode !== 200) {
        throw createPeerHttpError(
          res.result.statusCode,
          res.result.bodyText,
          `HTTP_${res.result.statusCode}`,
        );
      }
      return {
        receipt: JSON.parse(res.result.bodyText) as Record<string, unknown>,
        endpointUsed: res.result.endpointUsed,
      };
    };

    const reconcileVerifyingViaFileTransfers = async (endpointFallback: string) => {
      const ftQs = new URLSearchParams({
        hostId: peer.target.hostId,
        target: targetParam,
        id: operationId,
      }).toString();
      const ftRes = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/file-transfers?${ftQs}`,
        method: 'GET',
        timeoutMs: 12_000,
      });
      if (ftRes.result.statusCode === 200) {
        const ftReceipt = JSON.parse(ftRes.result.bodyText) as Record<string, unknown>;
        if (
          ftReceipt.phase === 'completed' &&
          ftReceipt.sha256 === saved.manifest.sha256 &&
          ftReceipt.sizeBytes === saved.manifest.sizeBytes
        ) {
          return finalize('completed', ftRes.result.endpointUsed, ftReceipt);
        }
      }
      return finalize('outcome-unknown', endpointFallback);
    };

    let { receipt: uploadReceipt, endpointUsed } = await queryUploadStatus();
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
        return await reconcileVerifyingViaFileTransfers(endpointUsed);
      }
      if (action === 'status' || (action === 'send' && !createdHere)) {
        return finalize(phase, endpointUsed, uploadReceipt);
      }
    } else if (action === 'status' || (action === 'send' && !createdHere)) {
      return finalize('not-found', endpointUsed);
    }

    assertSafePrivateRead(contentPath);
    const stat = lstatSync(contentPath);
    if (stat.size !== saved.manifest.sizeBytes) {
      throw Object.assign(new Error('SAVED_CONTENT_CHANGED'), { code: 'SAVED_CONTENT_CHANGED' });
    }

    if (!uploadReceipt) {
      const prepQs = new URLSearchParams({
        hostId: peer.target.hostId,
        target: targetParam,
      }).toString();
      const prepRes = await executeAuthenticatedPeerRequest(registry, peer, {
        path: `/v1/uploads?${prepQs}`,
        method: 'POST',
        body: JSON.stringify({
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
        }),
        timeoutMs: 20_000,
      });
      if (prepRes.result.statusCode !== 200) {
        throw createPeerHttpError(
          prepRes.result.statusCode,
          prepRes.result.bodyText,
          `HTTP_${prepRes.result.statusCode}`,
        );
      }
      uploadReceipt = JSON.parse(prepRes.result.bodyText) as Record<string, unknown>;
      endpointUsed = prepRes.result.endpointUsed;
    }

    const maxChunk = Math.min(saved.maxChunkBytes ?? 256 * 1024, 256 * 1024);
    let committedBytes =
      typeof uploadReceipt.committedBytes === 'number' ? uploadReceipt.committedBytes : 0;
    const busyDelays = [500, 1000, 2000, 2000, 2000];

    while (committedBytes < saved.manifest.sizeBytes) {
      const chunkLen = Math.min(maxChunk, saved.manifest.sizeBytes - committedBytes);
      const chunkBytes = readChunkSlice(contentPath, committedBytes, chunkLen);
      const chunkSha = sha256Hex(chunkBytes);
      let chunkCommitted = false;

      for (let attempt = 0; attempt <= busyDelays.length; attempt++) {
        const chunkRes = await executeAuthenticatedPeerRequest(registry, peer, {
          path: `/v1/uploads/chunk?${baseQs({ offset: String(committedBytes) })}`,
          method: 'POST',
          body: chunkBytes,
          contentType: 'application/octet-stream',
          headers: { 'x-content-sha256': chunkSha },
          timeoutMs: 40_000,
        });
        endpointUsed = chunkRes.result.endpointUsed;
        if (chunkRes.result.statusCode === 200) {
          const updated = JSON.parse(chunkRes.result.bodyText) as Record<string, unknown>;
          committedBytes =
            typeof updated.committedBytes === 'number'
              ? updated.committedBytes
              : committedBytes + chunkBytes.byteLength;
          chunkCommitted = true;
          break;
        }
        if (chunkRes.result.statusCode === 409) {
          let errCode: string | undefined;
          try {
            const parsedErr = JSON.parse(chunkRes.result.bodyText) as { code?: unknown };
            if (typeof parsedErr.code === 'string') errCode = parsedErr.code;
          } catch {
            /* ignore */
          }
          if (errCode === 'UPLOAD_BUSY' && attempt < busyDelays.length) {
            await sleepMs(busyDelays[attempt]!);
            const polled = await queryUploadStatus();
            endpointUsed = polled.endpointUsed;
            if (polled.receipt) {
              const p =
                typeof polled.receipt.phase === 'string' ? polled.receipt.phase : 'uploading';
              if (p === 'completed') {
                return finalize(
                  'completed',
                  endpointUsed,
                  (polled.receipt.result as Record<string, unknown> | undefined) ?? polled.receipt,
                );
              }
              if (p === 'verifying') {
                return await reconcileVerifyingViaFileTransfers(endpointUsed);
              }
              if (p === 'cancelled' || p === 'failed') {
                return finalize(p, endpointUsed, polled.receipt);
              }
              if (typeof polled.receipt.committedBytes === 'number') {
                committedBytes = polled.receipt.committedBytes;
                if (committedBytes >= saved.manifest.sizeBytes) {
                  chunkCommitted = true;
                  break;
                }
              }
            }
            continue;
          }
        }
        throw createPeerHttpError(
          chunkRes.result.statusCode,
          chunkRes.result.bodyText,
          `HTTP_${chunkRes.result.statusCode}`,
        );
      }
      if (!chunkCommitted) {
        return finalize('outcome-unknown', endpointUsed);
      }
    }

    const completeRes = await executeAuthenticatedPeerRequest(registry, peer, {
      path: `/v1/uploads/complete?${baseQs()}`,
      method: 'POST',
      timeoutMs: 30_000,
    });
    if (completeRes.result.statusCode !== 200) {
      throw createPeerHttpError(
        completeRes.result.statusCode,
        completeRes.result.bodyText,
        `HTTP_${completeRes.result.statusCode}`,
      );
    }
    const completed = JSON.parse(completeRes.result.bodyText) as Record<string, unknown>;
    const finalPhase = typeof completed.phase === 'string' ? completed.phase : 'completed';
    if (finalPhase === 'verifying') {
      return await reconcileVerifyingViaFileTransfers(completeRes.result.endpointUsed);
    }
    return finalize(
      finalPhase,
      completeRes.result.endpointUsed,
      (completed.result as Record<string, unknown> | undefined) ?? completed,
    );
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
  const contentBytes = readFileSync(contentPath);
  if (
    contentBytes.length !== saved.manifest.sizeBytes ||
    sha256Hex(contentBytes) !== saved.manifest.sha256
  ) {
    throw Object.assign(new Error('SAVED_CONTENT_CHANGED'), { code: 'SAVED_CONTENT_CHANGED' });
  }

  if (!existingReceipt) {
    const prepRes = await executeAuthenticatedPeerRequest(registry, peer, {
      path: '/v1/file-transfers',
      method: 'POST',
      body: JSON.stringify(saved.manifest),
      timeoutMs: 20_000,
    });
    if (prepRes.result.statusCode !== 200) {
      throw createPeerHttpError(
        prepRes.result.statusCode,
        prepRes.result.bodyText,
        `HTTP_${prepRes.result.statusCode}`,
      );
    }
    existingReceipt = JSON.parse(prepRes.result.bodyText) as Record<string, unknown>;
    if (existingReceipt.phase === 'completed') {
      return finalize('completed', prepRes.result.endpointUsed, existingReceipt);
    }
  }

  const uploadRes = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/file-transfers/content?${queryQs}`,
    method: 'POST',
    body: contentBytes,
    contentType: 'application/octet-stream',
    timeoutMs: 55_000,
  });
  if (uploadRes.result.statusCode !== 200) {
    throw createPeerHttpError(
      uploadRes.result.statusCode,
      uploadRes.result.bodyText,
      `HTTP_${uploadRes.result.statusCode}`,
    );
  }
  const completedReceipt = JSON.parse(uploadRes.result.bodyText) as Record<string, unknown>;
  return finalize(
    typeof completedReceipt.phase === 'string' ? completedReceipt.phase : 'completed',
    uploadRes.result.endpointUsed,
    completedReceipt,
  );
}
