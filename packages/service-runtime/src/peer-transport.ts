import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import type { RuntimeTarget } from '@codex-manage/protocol';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from './host-lifecycle.js';
import {
  assertSafePrivateRead,
  type UnifiedAntigravitySummary,
  type UnifiedPeerEntry,
  type UnifiedPeerRegistry,
} from './peer-registry.js';

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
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

export interface PinnedRequestResult {
  statusCode: number;
  bodyText: string;
  endpointUsed: string;
  peerFingerprint: string;
  peerCertPem: string;
}

/**
 * Performs a single HTTPS request pinned strictly to the peer's expected leaf certificate SHA-256
 * (and optional PEM certificate pin). Never disables certificate fingerprint verification.
 */
export async function pinnedPeerHttpsRequest(options: {
  endpointUrl: string;
  path: string;
  method: 'GET' | 'POST';
  expectedFingerprint: string;
  certificatePath?: string;
  authorization?: string;
  body?: string;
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
    const pinFp = cert.fingerprint256.replaceAll(':', '').toLowerCase();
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
  const timeoutMs = options.timeoutMs ?? 10_000;

  return await new Promise<PinnedRequestResult>((resolveReq, rejectReq) => {
    let settled = false;
    const finish = (err?: Error, value?: PinnedRequestResult) => {
      if (settled) return;
      settled = true;
      if (err) rejectReq(err);
      else resolveReq(value!);
    };

    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port ? Number(parsed.port) : 443,
        path: options.path,
        method: options.method,
        agent: false,
        ...(caPem
          ? {
              ca: caPem,
              rejectUnauthorized: true,
              checkServerIdentity: (_hostname, peer) => {
                if (!Buffer.isBuffer(peer.raw) || sha256Hex(peer.raw) !== expectedFp) {
                  return Object.assign(new Error('TLS_CERT_CHANGED'), {
                    code: 'TLS_CERT_CHANGED',
                  });
                }
                return undefined;
              },
            }
          : { rejectUnauthorized: false }),
        headers: {
          Accept: 'application/json',
          Connection: 'close',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.authorization ? { Authorization: options.authorization } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const tlsSocket = res.socket as {
          getPeerX509Certificate?: () => X509Certificate | undefined;
          getPeerCertificate?: (detailed?: boolean) => { raw?: Buffer };
        };
        const x509 =
          tlsSocket.getPeerX509Certificate?.() ??
          (() => {
            const rawCert = tlsSocket.getPeerCertificate?.(false)?.raw;
            return rawCert ? new X509Certificate(rawCert) : undefined;
          })();
        if (!x509) {
          req.destroy();
          finish(Object.assign(new Error('TLS_MISSING'), { code: 'TLS_MISSING' }));
          return;
        }
        const peerFp = x509.fingerprint256.replaceAll(':', '').toLowerCase();
        if (peerFp !== expectedFp) {
          req.destroy();
          finish(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
          return;
        }
        const peerCertPem = x509.toString();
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
            peerFingerprint: peerFp,
            peerCertPem,
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(Object.assign(new Error('NETWORK_TIMEOUT'), { code: 'TIMEOUT' }));
    });
    req.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        caPem &&
        (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
          code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
          code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
          code === 'CERT_SIGNATURE_FAILURE' ||
          code === 'ERR_TLS_CERT_ALTNAME_INVALID')
      ) {
        finish(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
        return;
      }
      finish(err);
    });
    if (options.body) req.write(options.body);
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

/**
 * Executes an authenticated pinned HTTPS request against a unified peer with automatic
 * multi-route failover (LAN -> Tailscale) for idempotent reads or initial connect failures.
 * Never retries across routes on auth errors (401/403) or TLS pin mismatches.
 */
export async function executeAuthenticatedPeerRequest(
  registry: UnifiedPeerRegistry,
  peer: UnifiedPeerEntry,
  options: {
    path: string;
    method: 'GET' | 'POST';
    body?: string;
    timeoutMs?: number;
    allowRouteFailover?: boolean;
  },
): Promise<{ result: PinnedRequestResult; authKind: 'device-token-v1' | 'legacy-client-key' }> {
  const cred = registry.resolveCredential(peer);
  if (!cred) {
    throw Object.assign(new Error(`PEER_NOT_AUTHORIZED: ${peer.name} (${peer.target.hostId})`), {
      code: 'PEER_NOT_AUTHORIZED',
    });
  }
  const expectedFingerprint = peer.trustedFingerprint ?? peer.fingerprint;
  if (!expectedFingerprint) {
    throw Object.assign(new Error(`PEER_MISSING_TLS_PIN: ${peer.name}`), {
      code: 'INVALID_TLS_PIN',
    });
  }
  const endpoints = orderedPeerEndpoints(peer);
  if (endpoints.length === 0) {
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
        ...(options.body ? { body: options.body } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (result.statusCode === 401) {
        throw Object.assign(new Error('CREDENTIALS_REJECTED_401'), {
          code: 'CREDENTIALS_REJECTED',
          statusCode: 401,
        });
      }
      if (result.statusCode === 403) {
        throw Object.assign(new Error('PEER_FORBIDDEN_403'), {
          code: 'PEER_FORBIDDEN',
          statusCode: 403,
        });
      }
      return { result, authKind: cred.authKind };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // Never fail over on TLS mismatch or credential rejection!
      if (
        code === 'TLS_CERT_CHANGED' ||
        code === 'TLS_PIN_CERTIFICATE_MISMATCH' ||
        code === 'CREDENTIALS_REJECTED' ||
        code === 'PEER_FORBIDDEN'
      ) {
        throw error;
      }
      // For POST mutations, only fail over if connection failed strictly BEFORE transmitting.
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
    conversationId: string | null;
    acceptedAt: string;
    state: string;
    completion?: {
      outcome: 'completed' | 'failed' | 'interrupted';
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
  const peer = registry.resolvePeer(selector);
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
  const peer = registry.resolvePeer(selector);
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
  return {
    peerId: peer.id,
    hostId: peer.target.hostId,
    name: peer.name,
    endpointUsed: result.endpointUsed,
    status,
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
  const peer = registry.resolvePeer(selector);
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

interface AntigravityLedgerRecord {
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
    action?: 'send' | 'create';
    conversationId?: string;
    title?: string;
    model?: string;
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
  const normalizedText = validateMessageText(options.text, 'antigravity');
  const textSha = sha256Hex(normalizedText);
  const peer = registry.resolvePeer(selector);

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `antigravity-${operationId}.json`);

  let ledger: AntigravityLedgerRecord | undefined;
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as AntigravityLedgerRecord;
    if (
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
    if (ledger.submitted) {
      throw Object.assign(new Error('ANTIGRAVITY_OPERATION_OUTCOME_UNKNOWN'), {
        code: 'OPERATION_OUTCOME_UNKNOWN',
      });
    }
  }

  // Fetch fresh Antigravity binding to verify mode, target & conversationId before POST
  const fresh = await fetchPeerAntigravityStatus(registry, selector);
  if (!fresh.status.target) {
    throw Object.assign(new Error('ANTIGRAVITY_BINDING_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_BINDING_UNAVAILABLE',
    });
  }

  const isV2 = fresh.status.mode === 'machine-v2';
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
    payload = JSON.stringify({
      version: 2,
      hostId: peer.target.hostId,
      action: resolvedAction,
      ...(targetConversationId ? { conversationId: targetConversationId } : {}),
      ...(options.title ? { title: options.title } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      ...(options.asUser !== undefined ? { asUser: options.asUser } : {}),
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

  const nextLedger: AntigravityLedgerRecord = {
    version: 1,
    kind: 'antigravity-send',
    operationId,
    hostId: peer.target.hostId,
    action: resolvedAction,
    conversationId: targetConversationId,
    target: fresh.status.target,
    textSha256: textSha,
    createdAt: new Date().toISOString(),
    submitted: true,
  };
  writeAtomicPrivateFile(ledgerPath, JSON.stringify(nextLedger, null, 2) + '\n');

  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: `/v1/antigravity?hostId=${encodeURIComponent(peer.target.hostId)}`,
    method: 'POST',
    body: payload,
    timeoutMs: 12_000,
    allowRouteFailover: true,
  });

  if (result.statusCode !== 200) {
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
  const peer = registry.resolvePeer(selector);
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
  const peer = registry.resolvePeer(selector);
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
    permissionMode?: 'read-only' | 'guardian-approvals' | 'full-access';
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
  const mode = options.mode ?? 'auto';
  const normalizedText = validateMessageText(options.text, 'codex');
  const textSha = sha256Hex(normalizedText);
  const peer = registry.resolvePeer(selector);

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `codex-send-${operationId}.json`);
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      threadId: string;
      textSha256: string;
    };
    if (
      saved.hostId !== peer.target.hostId ||
      saved.threadId !== options.threadId ||
      saved.textSha256 !== textSha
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
        mode: resolvedMode,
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
    ...(resolvedMode === 'steer' && options.expectedTurnId
      ? { expectedTurnId: options.expectedTurnId }
      : {}),
    ...(resolvedMode !== 'steer'
      ? {
          effort: options.effort ?? 'xhigh',
          permissionMode: options.permissionMode ?? 'full-access',
        }
      : {}),
  };

  const { result } = await executeAuthenticatedPeerRequest(registry, peer, {
    path: '/v1/replies',
    method: 'POST',
    body: JSON.stringify(bodyObj),
    timeoutMs: 12_000,
  });
  if (result.statusCode !== 200) {
    throw Object.assign(new Error(`CODEX_SEND_HTTP_${result.statusCode}`), {
      code: `HTTP_${result.statusCode}`,
    });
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
