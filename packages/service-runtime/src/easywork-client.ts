import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { WebSocket, type RawData } from 'ws';
import { machineRuntimeTargetKey } from '@codex-manage/protocol';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from './host-lifecycle.js';
import {
  assertSafePrivateRead,
  type EasyWorkBindingRecord,
  type EasyWorkTargetRecord,
  type UnifiedPeerEntry,
  type UnifiedPeerRegistry,
} from './peer-registry.js';
import {
  actionError,
  conversationAttention,
  listAttention,
  matchRequest,
  parseQuestions,
  resolveAnswers,
  type PendingApproval,
  type PendingQuestion,
} from './conversation-attention.js';
import { responseIntent, unknownResponse, type ResponseOptions } from './conversation-response.js';
import { pinnedPeerHttpsRequest } from './peer-transport.js';
import {
  filterConversations,
  normalizeConversationFilters,
  normalizeIsoTimestamp,
  type ConversationListFilterOptions,
} from './conversation-filter.js';

export type EasyWorkPermissionMode = 'allow_all' | 'confirm_high_risk' | 'confirm_every_operation';

export type EasyWorkApprovalDecision = 'approve' | 'allow_once' | 'allow_for_session' | 'deny';

export type EasyWorkSendMode = 'auto' | 'next-turn' | 'queue' | 'steer';

const HOST_EASYWORK_PERMISSION_MODE: EasyWorkPermissionMode = 'allow_all';
const EASYWORK_PERMISSION_MODES: readonly EasyWorkPermissionMode[] = [
  'allow_all',
  'confirm_high_risk',
  'confirm_every_operation',
];
const EASYWORK_SEND_MODES: readonly EasyWorkSendMode[] = ['auto', 'next-turn', 'queue', 'steer'];
const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_EASYWORK_MESSAGE_BYTES = 8 * 1024;
const MAX_DESCRIPTOR_BYTES = 32_768;

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export interface EasyWorkHostDescriptor {
  version: 1;
  name: string;
  publicKey: string;
  target: EasyWorkTargetRecord;
  fingerprint: string;
  endpoints: string[];
  connectionMode?: string;
  offerId?: string;
  expiresAt?: string;
  tlsPeerFingerprint: string;
  peerCertPem: string;
  endpointUsed: string;
}

export interface EasyWorkLanPairingOffer {
  endpoints: string[];
  fingerprint: string;
  publicKey: string;
  target: EasyWorkTargetRecord;
  offerId: string;
  pairingCode: string;
  expiresAt: string;
  connectionMode?: string;
}

export interface EasyWorkPairResult {
  peer: UnifiedPeerEntry;
  binding: EasyWorkBindingRecord;
  endpointUsed: string;
  capabilities: string[];
  state?: Record<string, unknown>;
}

export interface EasyWorkRemoteError extends Error {
  code: string;
  remoteCode?: string;
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseEasyWorkTarget(raw: unknown): EasyWorkTargetRecord | null {
  if (!isObjectRecord(raw)) return null;
  const account = raw.account;
  if (
    !isObjectRecord(account) ||
    typeof account.authority !== 'string' ||
    !account.authority.trim() ||
    typeof account.subject !== 'string' ||
    !account.subject.trim()
  ) {
    return null;
  }
  if (
    typeof raw.desktopDeviceId !== 'string' ||
    !raw.desktopDeviceId.trim() ||
    typeof raw.workspaceId !== 'string' ||
    !raw.workspaceId.trim() ||
    typeof raw.runtimeId !== 'string' ||
    !raw.runtimeId.trim()
  ) {
    return null;
  }
  return {
    account: {
      authority: account.authority.trim(),
      subject: account.subject.trim(),
    },
    desktopDeviceId: raw.desktopDeviceId.trim(),
    workspaceId: raw.workspaceId.trim(),
    runtimeId: raw.runtimeId.trim(),
  };
}

function sameEasyWorkTarget(a: EasyWorkTargetRecord, b: EasyWorkTargetRecord): boolean {
  return (
    a.desktopDeviceId === b.desktopDeviceId &&
    a.workspaceId === b.workspaceId &&
    a.runtimeId === b.runtimeId &&
    a.account.authority === b.account.authority &&
    a.account.subject === b.account.subject
  );
}

function isAllowedEasyWorkHostAddress(address: string, allowLoopback = false): boolean {
  const host = address.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const kind = isIP(host);
  if (kind === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 127) return allowLoopback;
    if (a === 10) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
    return false;
  }
  if (kind === 6) {
    const lower = host.toLowerCase();
    if (lower === '::1') return allowLoopback;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    return false;
  }
  return host.endsWith('.ts.net') || host.endsWith('.local');
}

function classifyEasyWorkRouteKind(endpoint: string): 'lan' | 'tailscale' {
  try {
    const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host.endsWith('.ts.net') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) {
      return 'tailscale';
    }
  } catch {
    /* default lan */
  }
  return 'lan';
}

function hasEncodedPayload(text: string): boolean {
  return (
    /data:[^\s,]*;base64,/i.test(text) ||
    [...text.matchAll(/[A-Za-z0-9+/_-]{32,}={0,2}(?:\s+[A-Za-z0-9+/_-]{32,}={0,2})*/g)].some(
      ([block]) => block.replace(/\s/g, '').length >= 256,
    )
  );
}

function validateEasyWorkMessageText(text: string): string {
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
  if (Buffer.byteLength(text, 'utf8') > MAX_EASYWORK_MESSAGE_BYTES) {
    throw Object.assign(new Error('TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER'), {
      code: 'TASK_TEXT_TOO_LARGE_USE_FILE_TRANSFER',
    });
  }
  return text;
}

export function generateEasyWorkX25519Keypair(): {
  privateKeyBase64Url: string;
  publicKeyBase64Url: string;
} {
  const pair = generateKeyPairSync('x25519');
  const privDer = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
  const pubDer = pair.publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateKeyBase64Url: privDer.subarray(-32).toString('base64url'),
    publicKeyBase64Url: pubDer.subarray(-32).toString('base64url'),
  };
}

export function x25519PrivateKeyFromRaw(rawBase64Url: string) {
  const raw = Buffer.from(rawBase64Url, 'base64url');
  if (raw.length !== 32) {
    throw Object.assign(new Error('INVALID_EASYWORK_PRIVATE_KEY'), {
      code: 'INVALID_EASYWORK_CREDENTIAL',
    });
  }
  return createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function x25519PublicKeyFromRaw(rawBase64Url: string) {
  const raw = Buffer.from(rawBase64Url, 'base64url');
  if (raw.length !== 32) {
    throw Object.assign(new Error('INVALID_EASYWORK_PUBLIC_KEY'), {
      code: 'INVALID_EASYWORK_CREDENTIAL',
    });
  }
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Byte-for-byte implementation of EasyWork's encrypted channel envelope crypto
 * (matches EasyWorkTransport.swift & scripts/mobile/easywork-crypto-vector.mjs).
 */
export class EasyWorkEnvelopeCrypto {
  readonly binding: EasyWorkBindingRecord;
  readonly sessionId: string;
  readonly outboundKey: Buffer;
  readonly inboundKey: Buffer;
  readonly confirmation: string;

  constructor(privateKeyBase64Url: string, binding: EasyWorkBindingRecord, sessionId?: string) {
    if (binding.status !== 'active') {
      throw Object.assign(new Error('EASYWORK_BINDING_INACTIVE'), {
        code: 'EASYWORK_BINDING_INACTIVE',
      });
    }
    const privKey = x25519PrivateKeyFromRaw(privateKeyBase64Url);
    const derivedPub = createPublicKey(privKey)
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('base64url');
    if (derivedPub !== binding.mobilePublicKey) {
      throw Object.assign(new Error('EASYWORK_KEYPAIR_BINDING_MISMATCH'), {
        code: 'INVALID_EASYWORK_CREDENTIAL',
      });
    }
    const desktopPub = x25519PublicKeyFromRaw(binding.desktopPublicKey);
    const secret = diffieHellman({ privateKey: privKey, publicKey: desktopPub });
    const salt = `easyai-remote:${binding.bindingId}`;
    this.outboundKey = Buffer.from(hkdfSync('sha256', secret, salt, 'v1:mobile-to-desktop', 32));
    this.inboundKey = Buffer.from(hkdfSync('sha256', secret, salt, 'v1:desktop-to-mobile', 32));
    this.confirmation = Buffer.from(
      hkdfSync('sha256', secret, binding.bindingId, 'easyai-remote:key-confirmation:v1', 16),
    ).toString('base64url');
    this.binding = binding;
    this.sessionId = sessionId ?? randomUUID();
  }

  private buildAad(header: {
    bindingId: string;
    senderDeviceId: string;
    senderSessionId?: string;
    recipientDeviceId: string;
    sequence: number;
    sentAt: string;
  }): Buffer {
    const fields: unknown[] = [1, header.bindingId, header.senderDeviceId];
    if (header.senderSessionId) fields.push(header.senderSessionId);
    fields.push(header.recipientDeviceId, header.sequence, header.sentAt);
    return Buffer.from(JSON.stringify(fields), 'utf8');
  }

  seal(payload: Record<string, unknown>, sequence: number): string {
    const sentAt = new Date().toISOString();
    const header = {
      version: 1,
      bindingId: this.binding.bindingId,
      senderDeviceId: this.binding.mobileDeviceId,
      senderSessionId: this.sessionId,
      recipientDeviceId: this.binding.desktopDeviceId,
      sequence,
      sentAt,
    };
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.outboundKey, nonce);
    cipher.setAAD(this.buildAad(header));
    const ct = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return JSON.stringify({
      ...header,
      nonce: nonce.toString('base64url'),
      ciphertext: ct.toString('base64url'),
    });
  }

  open(rawJson: string): {
    payload: Record<string, unknown>;
    sessionKey: string;
    sequence: number;
  } {
    const env = JSON.parse(rawJson) as Record<string, unknown>;
    const seq = env.sequence;
    if (
      env.version !== 1 ||
      env.bindingId !== this.binding.bindingId ||
      env.senderDeviceId !== this.binding.desktopDeviceId ||
      env.recipientDeviceId !== this.binding.mobileDeviceId ||
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq <= 0 ||
      typeof env.sentAt !== 'string' ||
      !env.sentAt ||
      typeof env.nonce !== 'string' ||
      typeof env.ciphertext !== 'string'
    ) {
      throw Object.assign(new Error('EASYWORK_ENVELOPE_HEADER_INVALID'), {
        code: 'EASYWORK_PROTOCOL_ERROR',
      });
    }
    const senderSessionId =
      typeof env.senderSessionId === 'string' && env.senderSessionId
        ? env.senderSessionId
        : undefined;
    const nonce = Buffer.from(env.nonce, 'base64url');
    const combined = Buffer.from(env.ciphertext, 'base64url');
    if (nonce.length !== 12 || combined.length < 16) {
      throw Object.assign(new Error('EASYWORK_ENVELOPE_CIPHERTEXT_INVALID'), {
        code: 'EASYWORK_PROTOCOL_ERROR',
      });
    }
    const decipher = createDecipheriv('aes-256-gcm', this.inboundKey, nonce);
    decipher.setAAD(
      this.buildAad({
        bindingId: env.bindingId,
        senderDeviceId: env.senderDeviceId,
        ...(senderSessionId ? { senderSessionId } : {}),
        recipientDeviceId: env.recipientDeviceId,
        sequence: seq,
        sentAt: env.sentAt,
      }),
    );
    decipher.setAuthTag(combined.subarray(combined.length - 16));
    const plain = Buffer.concat([
      decipher.update(combined.subarray(0, combined.length - 16)),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(plain) as unknown;
    if (!isObjectRecord(parsed)) {
      throw Object.assign(new Error('EASYWORK_PAYLOAD_NOT_OBJECT'), {
        code: 'EASYWORK_PROTOCOL_ERROR',
      });
    }
    return {
      payload: parsed,
      sessionKey: `${this.binding.bindingId}:${senderSessionId ?? 'legacy'}`,
      sequence: seq,
    };
  }
}

export function parseEasyWorkPairingUri(
  uri: string,
  allowLoopback = false,
): EasyWorkLanPairingOffer {
  const trimmed = uri.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('INVALID_EASYWORK_PAIRING_URI'), {
      code: 'INVALID_EASYWORK_PAIRING_URI',
    });
  }
  if (parsed.protocol !== 'easywork-host:' || parsed.hostname !== 'pair') {
    throw Object.assign(new Error('INVALID_EASYWORK_PAIRING_URI: expected easywork-host://pair'), {
      code: 'INVALID_EASYWORK_PAIRING_URI',
    });
  }
  const encoded = parsed.searchParams.get('descriptor');
  if (!encoded) {
    throw Object.assign(new Error('INVALID_EASYWORK_PAIRING_URI: missing descriptor'), {
      code: 'INVALID_EASYWORK_PAIRING_URI',
    });
  }
  const decodedBuf = Buffer.from(encoded, 'base64url');
  if (decodedBuf.length === 0 || decodedBuf.length > 16_384) {
    throw Object.assign(new Error('INVALID_EASYWORK_PAIRING_URI: descriptor size invalid'), {
      code: 'INVALID_EASYWORK_PAIRING_URI',
    });
  }
  const raw = JSON.parse(decodedBuf.toString('utf8')) as Record<string, unknown>;
  const target = parseEasyWorkTarget(raw.target);
  const endpoints = Array.isArray(raw.endpoints)
    ? raw.endpoints.filter((e): e is string => typeof e === 'string' && e.startsWith('https://'))
    : [];
  if (
    !target ||
    endpoints.length === 0 ||
    endpoints.length > 32 ||
    typeof raw.fingerprint !== 'string' ||
    !/^[a-fA-F0-9]{64}$/.test(raw.fingerprint) ||
    typeof raw.publicKey !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(raw.publicKey) ||
    typeof raw.offerId !== 'string' ||
    !raw.offerId.trim() ||
    typeof raw.pairingCode !== 'string' ||
    !/^[0-9]{6}$/.test(raw.pairingCode) ||
    typeof raw.expiresAt !== 'string'
  ) {
    throw Object.assign(new Error('INVALID_EASYWORK_PAIRING_URI: malformed offer payload'), {
      code: 'INVALID_EASYWORK_PAIRING_URI',
    });
  }
  for (const ep of endpoints) {
    const epUrl = new URL(ep);
    if (!isAllowedEasyWorkHostAddress(epUrl.hostname, allowLoopback)) {
      throw Object.assign(new Error(`DISALLOWED_EASYWORK_ENDPOINT: ${ep}`), {
        code: 'DISALLOWED_ADDRESS',
      });
    }
  }
  return {
    endpoints,
    fingerprint: raw.fingerprint.toLowerCase(),
    publicKey: raw.publicKey,
    target,
    offerId: raw.offerId.trim(),
    pairingCode: raw.pairingCode,
    expiresAt: raw.expiresAt,
    ...(typeof raw.connectionMode === 'string' ? { connectionMode: raw.connectionMode } : {}),
  };
}

/**
 * Probes GET /host on an EasyWork built-in Host (:4319), verifying that the declared
 * fingerprint matches the real leaf TLS certificate SHA-256.
 */
export async function probeEasyWorkHostDescriptor(
  endpointUrl: string,
  options: { allowLoopback?: boolean; timeoutMs?: number } = {},
): Promise<EasyWorkHostDescriptor> {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('HTTPS_ENDPOINT_REQUIRED'), { code: 'HTTPS_REQUIRED' });
  }
  if (!isAllowedEasyWorkHostAddress(parsed.hostname, options.allowLoopback ?? false)) {
    throw Object.assign(new Error(`DISALLOWED_ADDRESS: ${parsed.hostname}`), {
      code: 'DISALLOWED_ADDRESS',
    });
  }
  const timeoutMs = options.timeoutMs ?? 5_000;
  return await new Promise<EasyWorkHostDescriptor>((resolveProbe, rejectProbe) => {
    let settled = false;
    const finish = (err?: Error, val?: EasyWorkHostDescriptor) => {
      if (settled) return;
      settled = true;
      if (err) rejectProbe(err);
      else resolveProbe(val!);
    };

    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port ? Number(parsed.port) : 443,
        path: '/host',
        method: 'GET',
        agent: false,
        rejectUnauthorized: false,
        headers: {
          Accept: 'application/json',
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          req.destroy();
          finish(
            Object.assign(new Error(`EASYWORK_HOST_PROBE_HTTP_${res.statusCode ?? 0}`), {
              code: 'HTTP_ERROR',
            }),
          );
          return;
        }
        const tlsSocket = res.socket as TLSSocket;
        const x509 =
          tlsSocket.getPeerX509Certificate?.() ??
          (() => {
            const rawCert = tlsSocket.getPeerCertificate?.(false)?.raw;
            return rawCert ? new X509Certificate(rawCert) : undefined;
          })();
        if (!x509) {
          req.destroy();
          finish(Object.assign(new Error('MISSING_TLS_CERT'), { code: 'MISSING_TLS_CERT' }));
          return;
        }
        const tlsPeerFingerprint = sha256Hex(x509.raw);
        const peerCertPem = x509.toString();
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_DESCRIPTOR_BYTES) {
            req.destroy();
            finish(
              Object.assign(new Error('DESCRIPTOR_TOO_LARGE'), { code: 'DESCRIPTOR_TOO_LARGE' }),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
              string,
              unknown
            >;
            const target = parseEasyWorkTarget(raw.target);
            if (
              raw.version !== 1 ||
              !target ||
              typeof raw.fingerprint !== 'string' ||
              typeof raw.publicKey !== 'string' ||
              !/^[A-Za-z0-9_-]{43}$/.test(raw.publicKey)
            ) {
              throw Object.assign(new Error('INVALID_EASYWORK_DESCRIPTOR'), {
                code: 'INVALID_DESCRIPTOR',
              });
            }
            if (raw.fingerprint.toLowerCase() !== tlsPeerFingerprint) {
              throw Object.assign(new Error('TLS_FINGERPRINT_SPOOF'), {
                code: 'TLS_FINGERPRINT_SPOOF',
              });
            }
            const name =
              typeof raw.name === 'string' && raw.name.trim()
                ? raw.name.trim()
                : `EasyWork (${parsed.hostname})`;
            const endpoints = Array.isArray(raw.endpoints)
              ? raw.endpoints.filter(
                  (ep): ep is string => typeof ep === 'string' && ep.startsWith('https://'),
                )
              : [];
            const endpointUsed = `${parsed.protocol}//${parsed.host}`;
            finish(undefined, {
              version: 1,
              name,
              publicKey: raw.publicKey,
              target,
              fingerprint: tlsPeerFingerprint,
              endpoints: endpoints.length > 0 ? endpoints : [endpointUsed],
              ...(typeof raw.connectionMode === 'string'
                ? { connectionMode: raw.connectionMode }
                : {}),
              ...(typeof raw.offerId === 'string' ? { offerId: raw.offerId } : {}),
              ...(typeof raw.expiresAt === 'string' ? { expiresAt: raw.expiresAt } : {}),
              tlsPeerFingerprint,
              peerCertPem,
              endpointUsed,
            });
          } catch (error) {
            finish(error instanceof Error ? error : new Error('INVALID_EASYWORK_DESCRIPTOR'));
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(Object.assign(new Error('EASYWORK_PROBE_TIMEOUT'), { code: 'TIMEOUT' }));
    });
    req.on('error', (err) => finish(err));
    req.end();
  });
}

function validateReturnedBinding(
  raw: unknown,
  expected: {
    target: EasyWorkTargetRecord;
    desktopPublicKey: string;
    mobileDeviceId: string;
    mobilePublicKey: string;
  },
): EasyWorkBindingRecord {
  if (!isObjectRecord(raw)) {
    throw Object.assign(new Error('INVALID_EASYWORK_BINDING'), { code: 'INVALID_RESPONSE' });
  }
  const target = parseEasyWorkTarget(raw.target);
  if (
    typeof raw.bindingId !== 'string' ||
    !raw.bindingId.trim() ||
    !target ||
    !sameEasyWorkTarget(target, expected.target) ||
    raw.desktopDeviceId !== expected.target.desktopDeviceId ||
    raw.desktopPublicKey !== expected.desktopPublicKey ||
    raw.mobileDeviceId !== expected.mobileDeviceId ||
    raw.mobilePublicKey !== expected.mobilePublicKey ||
    raw.status !== 'active'
  ) {
    throw Object.assign(new Error('EASYWORK_BINDING_MISMATCH'), { code: 'TARGET_MISMATCH' });
  }
  return {
    bindingId: raw.bindingId.trim(),
    account: target.account,
    desktopDeviceId: target.desktopDeviceId,
    mobileDeviceId: expected.mobileDeviceId,
    desktopPublicKey: expected.desktopPublicKey,
    mobilePublicKey: expected.mobilePublicKey,
    target,
    status: 'active',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    ...(typeof raw.confirmedAt === 'string' ? { confirmedAt: raw.confirmedAt } : {}),
  };
}

/**
 * Establishes a pre-HTTP pinned TLS socket BEFORE passing it to WebSocket so zero
 * WebSocket Upgrade bytes are written unless the leaf certificate DER SHA-256 matches.
 */
async function connectPinnedTlsSocket(options: {
  endpointUrl: string;
  expectedFingerprint: string;
  certificatePath?: string;
  timeoutMs?: number;
}): Promise<{ socket: TLSSocket; peerFingerprint: string; peerCertPem: string }> {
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
    if (sha256Hex(cert.raw) !== expectedFp) {
      throw Object.assign(new Error('TLS_PIN_CERTIFICATE_MISMATCH'), {
        code: 'TLS_PIN_CERTIFICATE_MISMATCH',
      });
    }
    caPem = pem;
  }
  const parsed = new URL(options.endpointUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : 443;
  const timeoutMs = options.timeoutMs ?? 8_000;

  return await new Promise((resolveTls, rejectTls) => {
    let done = false;
    const finish = (
      err?: Error,
      val?: { socket: TLSSocket; peerFingerprint: string; peerCertPem: string },
    ) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) rejectTls(err);
      else resolveTls(val!);
    };
    const timer = setTimeout(() => {
      socket.destroy();
      finish(Object.assign(new Error('NETWORK_TIMEOUT'), { code: 'TIMEOUT' }));
    }, timeoutMs);
    timer.unref();

    const socket = tlsConnect({
      host,
      port,
      ...(caPem
        ? {
            ca: caPem,
            // EasyWork pins an end-entity certificate, not a CA. Electron's TLS
            // stack needs explicit leaf trust even when Node accepts the same PEM.
            allowPartialTrustChain: true,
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
        finish(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
        return;
      }
      finish(err);
    });

    socket.once('secureConnect', () => {
      const x509 = socket.getPeerX509Certificate();
      if (!x509) {
        socket.destroy();
        finish(Object.assign(new Error('TLS_MISSING'), { code: 'TLS_MISSING' }));
        return;
      }
      const peerFingerprint = sha256Hex(x509.raw);
      if (peerFingerprint !== expectedFp) {
        socket.destroy();
        finish(Object.assign(new Error('TLS_CERT_CHANGED'), { code: 'TLS_CERT_CHANGED' }));
        return;
      }
      finish(undefined, { socket, peerFingerprint, peerCertPem: x509.toString() });
    });
  });
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Native EasyWork WSS `/channel` client with strict pre-upgrade TLS pinning,
 * X25519 + HKDF-SHA256 + AES-256-GCM envelope encryption, key confirmation,
 * sequence replay protection, and v2 protocol request/response correlation.
 */
export class EasyWorkNativeChannel {
  private readonly ws: WebSocket;
  private readonly crypto: EasyWorkEnvelopeCrypto;
  private sequence = 1;
  private keyConfirmed = false;
  private closed = false;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly seenBySession = new Map<string, { highest: number; window: Set<number> }>();
  private handshakeResolve?: () => void;
  private handshakeReject?: (err: Error) => void;

  private constructor(ws: WebSocket, crypto: EasyWorkEnvelopeCrypto) {
    this.ws = ws;
    this.crypto = crypto;
  }

  get target(): EasyWorkTargetRecord {
    return this.crypto.binding.target;
  }

  get binding(): EasyWorkBindingRecord {
    return this.crypto.binding;
  }

  static async connect(options: {
    endpointUrl: string;
    expectedFingerprint: string;
    certificatePath?: string;
    privateKeyBase64Url: string;
    binding: EasyWorkBindingRecord;
    timeoutMs?: number;
  }): Promise<EasyWorkNativeChannel> {
    const timeoutMs = options.timeoutMs ?? 8_000;
    const crypto = new EasyWorkEnvelopeCrypto(options.privateKeyBase64Url, options.binding);
    const verifiedTls = await connectPinnedTlsSocket({
      endpointUrl: options.endpointUrl,
      expectedFingerprint: options.expectedFingerprint,
      ...(options.certificatePath ? { certificatePath: options.certificatePath } : {}),
      timeoutMs,
    });

    const parsed = new URL(options.endpointUrl);
    const wssUrl = new URL(
      `/channel?bindingId=${encodeURIComponent(options.binding.bindingId)}`,
      `wss://${parsed.host}`,
    );

    const oneShotAgent = new HttpsAgent({ keepAlive: false });
    let consumed = false;
    (oneShotAgent as unknown as { createConnection: () => TLSSocket }).createConnection = () => {
      if (consumed) {
        throw new Error('ONE_SHOT_TLS_AGENT_REUSED');
      }
      consumed = true;
      return verifiedTls.socket;
    };

    const ws = new WebSocket(wssUrl.toString(), {
      agent: oneShotAgent,
      handshakeTimeout: timeoutMs,
      maxPayload: 32 * 1024 * 1024,
    });

    const channel = new EasyWorkNativeChannel(ws, crypto);
    try {
      await channel.openAndConfirm(timeoutMs);
      return channel;
    } catch (error) {
      channel.close();
      throw error;
    }
  }

  private async openAndConfirm(timeoutMs: number): Promise<void> {
    await new Promise<void>((resolveOpen, rejectOpen) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectOpen(err);
        else resolveOpen();
      };
      const timer = setTimeout(() => {
        done(Object.assign(new Error('EASYWORK_HANDSHAKE_TIMEOUT'), { code: 'TIMEOUT' }));
      }, timeoutMs);
      timer.unref();

      this.handshakeResolve = () => done();
      this.handshakeReject = (err) => done(err);

      this.ws.once('open', () => {
        try {
          this.sendEncrypted({ kind: 'key-confirmation', value: this.crypto.confirmation });
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      });

      this.ws.on('message', (raw: RawData) => {
        this.handleIncoming(rawDataToString(raw));
      });

      this.ws.once('error', (err) => {
        const wrapped = Object.assign(
          err instanceof Error ? err : new Error('EASYWORK_CHANNEL_ERROR'),
          { code: (err as NodeJS.ErrnoException)?.code ?? 'EASYWORK_CHANNEL_ERROR' },
        );
        this.failAll(wrapped);
        done(wrapped);
      });

      this.ws.once('close', (code, reason) => {
        const reasonStr = reason.toString('utf8');
        const closeErr = Object.assign(
          new Error(
            code === 1008
              ? `EASYWORK_BINDING_REJECTED (${reasonStr || '1008'})`
              : `EASYWORK_CHANNEL_CLOSED (${code}${reasonStr ? `: ${reasonStr}` : ''})`,
          ),
          {
            code: code === 1008 ? 'CREDENTIALS_REJECTED' : 'EASYWORK_CHANNEL_CLOSED',
          },
        );
        this.failAll(closeErr);
        done(closeErr);
      });
    });
  }

  private sendEncrypted(payload: Record<string, unknown>): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw Object.assign(new Error('EASYWORK_CHANNEL_NOT_OPEN'), {
        code: 'EASYWORK_CHANNEL_CLOSED',
      });
    }
    const seq = this.sequence++;
    const frame = this.crypto.seal(payload, seq);
    this.ws.send(frame);
  }

  private handleIncoming(rawText: string): void {
    try {
      const { payload, sessionKey, sequence } = this.crypto.open(rawText);
      const prev = this.seenBySession.get(sessionKey) ?? { highest: 0, window: new Set<number>() };
      if (prev.window.has(sequence) || sequence <= prev.highest - 2000) {
        return;
      }
      const nextHighest = Math.max(prev.highest, sequence);
      const nextWindow = new Set<number>();
      for (const s of prev.window) {
        if (s > nextHighest - 2000) nextWindow.add(s);
      }
      nextWindow.add(sequence);
      this.seenBySession.set(sessionKey, { highest: nextHighest, window: nextWindow });

      if (payload.kind === 'key-confirmation') {
        if (payload.value !== this.crypto.confirmation) {
          const err = Object.assign(new Error('EASYWORK_KEY_CONFIRMATION_MISMATCH'), {
            code: 'TARGET_MISMATCH',
          });
          this.handshakeReject?.(err);
          this.close();
          return;
        }
        this.keyConfirmed = true;
        this.handshakeResolve?.();
        return;
      }

      if (payload.kind === 'protocol' && isObjectRecord(payload.envelope)) {
        const envelope = payload.envelope;
        if (envelope.protocolVersion !== 2) return;
        if (!this.keyConfirmed) return;
        if (envelope.kind === 'response' && typeof envelope.requestId === 'string') {
          const waiter = this.pending.get(envelope.requestId);
          if (!waiter) return;
          this.pending.delete(envelope.requestId);
          clearTimeout(waiter.timer);
          if (envelope.ok === true) {
            waiter.resolve(envelope.result);
          } else {
            const errObj = isObjectRecord(envelope.error) ? envelope.error : {};
            const remoteCode =
              typeof errObj.code === 'string' && errObj.code.trim()
                ? errObj.code.trim()
                : undefined;
            const message =
              typeof errObj.message === 'string' && errObj.message.trim()
                ? errObj.message.trim()
                : (remoteCode ?? 'EASYWORK_REQUEST_REJECTED');
            const rejection = Object.assign(new Error(message), {
              code: remoteCode ?? 'EASYWORK_REQUEST_REJECTED',
              ...(remoteCode ? { remoteCode } : {}),
            }) as EasyWorkRemoteError;
            waiter.reject(rejection);
          }
        }
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error('EASYWORK_FRAME_DECRYPT_FAILED');
      if (!this.keyConfirmed) {
        this.handshakeReject?.(err);
      }
      this.failAll(err);
      this.close();
    }
  }

  private failAll(err: Error): void {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.pending.clear();
  }

  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: { requestId?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    if (!this.keyConfirmed || this.closed) {
      throw Object.assign(new Error('EASYWORK_CHANNEL_NOT_READY'), {
        code: 'EASYWORK_CHANNEL_CLOSED',
      });
    }
    const requestId = options.requestId ?? randomUUID();
    const timeoutMs = options.timeoutMs ?? 20_000;
    return await new Promise<T>((resolveReq, rejectReq) => {
      let frameDispatched = false;
      const rejectWithStage = (err: Error) => {
        if (frameDispatched && (err as { dispatched?: boolean }).dispatched === undefined) {
          Object.assign(err, { dispatched: true });
        }
        rejectReq(err);
      };
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        rejectWithStage(
          Object.assign(new Error(`EASYWORK_REQUEST_TIMEOUT: ${method}`), {
            code: 'TIMEOUT',
            dispatched: frameDispatched,
          }),
        );
      }, timeoutMs);
      timer.unref();
      this.pending.set(requestId, {
        resolve: (val) => resolveReq(val as T),
        reject: rejectWithStage,
        timer,
      });
      try {
        this.sendEncrypted({
          kind: 'protocol',
          envelope: {
            protocolVersion: 2,
            kind: 'request',
            requestId,
            target: this.crypto.binding.target,
            method,
            params,
          },
        });
        frameDispatched = true;
      } catch (err) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close(1000);
    } catch {
      try {
        this.ws.terminate();
      } catch {
        /* ignore */
      }
    }
    this.failAll(
      Object.assign(new Error('EASYWORK_CHANNEL_CLOSED'), { code: 'EASYWORK_CHANNEL_CLOSED' }),
    );
  }
}

/**
 * Pairs with an EasyWork built-in Host (:4319) over pinned TLS using either:
 * - LAN automatic mode (`POST /connections`), or
 * - Offer + 6-digit code / `easywork-host://pair?descriptor=...` (`POST /pairing/claim`).
 * Immediately verifies encrypted WSS `/channel` key confirmation & `runtime/context`
 * and persists the binding + private key in UnifiedPeerRegistry.
 */
export async function pairEasyWorkLanHost(
  registry: UnifiedPeerRegistry,
  options: {
    endpoint?: string;
    pairingUri?: string;
    code?: string;
    expectedPeer?: { id: string; fingerprint: string };
    alias?: string;
    deviceName?: string;
    allowLoopback?: boolean;
    timeoutMs?: number;
  },
): Promise<EasyWorkPairResult> {
  const allowLoopback = options.allowLoopback ?? false;
  const offer = options.pairingUri
    ? parseEasyWorkPairingUri(options.pairingUri, allowLoopback)
    : undefined;
  const candidateEndpoints = [
    ...(options.endpoint ? [options.endpoint.trim()] : []),
    ...(offer?.endpoints ?? []),
  ].filter(Boolean);
  if (candidateEndpoints.length === 0) {
    throw Object.assign(new Error('EASYWORK_ENDPOINT_OR_PAIRING_URI_REQUIRED'), {
      code: 'ENDPOINT_REQUIRED',
    });
  }

  let descriptor: EasyWorkHostDescriptor | null = null;
  let lastProbeError: Error | null = null;
  for (const ep of candidateEndpoints) {
    try {
      const desc = await probeEasyWorkHostDescriptor(ep, {
        allowLoopback,
        timeoutMs: options.timeoutMs ?? 5_000,
      });
      if (options.expectedPeer) {
        const id = machineRuntimeTargetKey({
          agentId: 'easywork',
          hostId: desc.target.desktopDeviceId,
          workspaceId: desc.target.workspaceId,
          runtimeId: desc.target.runtimeId,
        });
        if (
          id !== options.expectedPeer.id ||
          desc.tlsPeerFingerprint !== options.expectedPeer.fingerprint
        ) {
          throw Object.assign(new Error('EasyWork 目标或证书已变化，请重新核验'), {
            code: 'TARGET_MISMATCH',
          });
        }
        if (desc.connectionMode === 'code' && !options.code) {
          throw Object.assign(new Error('请在目标 EasyWork 获取六位直连配对码'), {
            code: 'PAIRING_CODE_REQUIRED',
          });
        }
      }
      if (offer) {
        if (
          desc.tlsPeerFingerprint !== offer.fingerprint ||
          desc.publicKey !== offer.publicKey ||
          !sameEasyWorkTarget(desc.target, offer.target)
        ) {
          throw Object.assign(new Error('EASYWORK_OFFER_TARGET_MISMATCH'), {
            code: 'TARGET_MISMATCH',
          });
        }
      }
      descriptor = desc;
      break;
    } catch (err) {
      lastProbeError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (!descriptor) {
    throw (
      lastProbeError ??
      Object.assign(new Error('EASYWORK_HOST_UNREACHABLE'), { code: 'ECONNREFUSED' })
    );
  }

  const keypair = generateEasyWorkX25519Keypair();
  const mobileDeviceId = `cli-${randomUUID()}`;
  const clientName = (options.deviceName?.trim() || `Agent Hub CLI (${osHostname()})`).slice(
    0,
    100,
  );

  const explicitCode = options.code?.trim();
  const useOfferClaim = Boolean(
    explicitCode || (offer && offer.connectionMode !== 'automatic' && offer.pairingCode),
  );
  const claimPath = useOfferClaim ? '/pairing/claim' : '/connections';
  const claimCode = explicitCode ?? offer?.pairingCode;
  const claimOfferId = offer?.offerId ?? descriptor.offerId;
  if (useOfferClaim && (!claimCode || !/^[0-9]{6}$/.test(claimCode) || !claimOfferId)) {
    throw Object.assign(new Error('EASYWORK_PAIRING_CODE_OR_OFFER_MISSING'), {
      code: 'PAIRING_CODE_REQUIRED',
    });
  }

  const body = useOfferClaim
    ? JSON.stringify({
        offerId: claimOfferId,
        code: claimCode,
        mobileDeviceId,
        publicKey: keypair.publicKeyBase64Url,
        name: clientName,
      })
    : JSON.stringify({
        mobileDeviceId,
        publicKey: keypair.publicKeyBase64Url,
        name: clientName,
      });

  const pairRes = await pinnedPeerHttpsRequest({
    endpointUrl: descriptor.endpointUsed,
    path: claimPath,
    method: 'POST',
    expectedFingerprint: descriptor.tlsPeerFingerprint,
    body,
    contentType: 'application/json',
    timeoutMs: useOfferClaim ? 90_000 : (options.timeoutMs ?? 10_000),
  });
  if (pairRes.statusCode !== 200) {
    throw Object.assign(
      new Error(
        options.expectedPeer
          ? `EasyWork 配对失败（HTTP ${pairRes.statusCode}），请核对目标电脑的直连设置和配对状态`
          : `EASYWORK_PAIRING_FAILED (HTTP ${pairRes.statusCode}): ${pairRes.bodyText.slice(0, 200)}`,
      ),
      {
        code: pairRes.statusCode === 403 ? 'PAIRING_REJECTED' : 'PAIRING_FAILED',
        statusCode: pairRes.statusCode,
      },
    );
  }
  const parsedPair = JSON.parse(pairRes.bodyText) as { binding?: unknown };
  const binding = validateReturnedBinding(parsedPair.binding, {
    target: descriptor.target,
    desktopPublicKey: descriptor.publicKey,
    mobileDeviceId,
    mobilePublicKey: keypair.publicKeyBase64Url,
  });

  // Immediately verify the live encrypted WSS /channel + runtime/context before persisting.
  const channel = await EasyWorkNativeChannel.connect({
    endpointUrl: descriptor.endpointUsed,
    expectedFingerprint: descriptor.tlsPeerFingerprint,
    privateKeyBase64Url: keypair.privateKeyBase64Url,
    binding,
    timeoutMs: options.timeoutMs ?? 8_000,
  });
  let capabilities: string[] = [];
  let runtimeState: Record<string, unknown> | undefined;
  try {
    const context = (await channel.request('runtime/context', {})) as Record<string, unknown>;
    if (Array.isArray(context.capabilities)) {
      capabilities = context.capabilities.filter((c): c is string => typeof c === 'string');
    }
    if (isObjectRecord(context.state)) {
      runtimeState = context.state;
    }
  } finally {
    channel.close();
  }

  const certPath = registry.saveCertificatePem(binding.desktopDeviceId, pairRes.peerCertPem);
  const target = {
    agentId: 'easywork' as const,
    hostId: binding.desktopDeviceId,
    workspaceId: binding.target.workspaceId,
    runtimeId: binding.target.runtimeId,
  };
  const peerId = machineRuntimeTargetKey(target);
  const now = new Date().toISOString();
  const routeEndpoints = [
    descriptor.endpointUsed,
    ...descriptor.endpoints.filter((ep) => ep !== descriptor.endpointUsed),
  ];
  const savedPeer = registry.upsertPeer(
    {
      id: peerId,
      agentId: 'easywork',
      name: descriptor.name,
      ...(options.alias?.trim() ? { alias: options.alias.trim() } : {}),
      target,
      connectionMode: 'easywork-native',
      fingerprint: descriptor.tlsPeerFingerprint,
      trustedFingerprint: descriptor.tlsPeerFingerprint,
      certificatePath: certPath,
      certificateChanged: false,
      routes: routeEndpoints.map((ep, idx) => ({
        kind: classifyEasyWorkRouteKind(ep),
        endpoint: ep,
        active: idx === 0,
        ...(idx === 0 ? { lastVerifiedAt: now } : {}),
      })),
      capabilities,
      authorizationStatus: 'authorized',
      authKind: 'easywork-binding-v1',
      devicePublicKeySha256: sha256Hex(Buffer.from(keypair.publicKeyBase64Url, 'base64url')),
      lastVerifiedAt: now,
    },
    {
      easyWorkBinding: binding,
      easyWorkPrivateKeyBase64Url: keypair.privateKeyBase64Url,
      easyWorkPublicKeyBase64Url: keypair.publicKeyBase64Url,
    },
  );

  return {
    peer: savedPeer,
    binding,
    endpointUsed: descriptor.endpointUsed,
    capabilities,
    ...(runtimeState ? { state: runtimeState } : {}),
  };
}

function isEasyWorkLoopbackEndpoint(endpoint: string): boolean {
  try {
    const parsed = new URL(endpoint);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

async function withEasyWorkPeerChannel<T>(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  fn: (ctx: {
    peer: UnifiedPeerEntry;
    channel: EasyWorkNativeChannel;
    endpointUsed: string;
  }) => Promise<T>,
  options: { nonFailoverAfterConnect?: boolean; loopbackOnly?: boolean } = {},
): Promise<T> {
  const peer = registry.resolvePeer(peerSelector, { agentId: 'easywork' });
  if (peer.agentId !== 'easywork') {
    throw Object.assign(
      new Error(`PEER_NOT_EASYWORK: ${peer.name} (${peer.agentId}) is not an EasyWork peer`),
      { code: 'PEER_NOT_EASYWORK' },
    );
  }
  const cred = registry.resolveEasyWorkCredential(peer);
  if (!cred) {
    throw Object.assign(
      new Error(
        'PEER_NOT_AUTHORIZED: 缺少 EasyWork 设备绑定凭据，请先运行 agent-hub easywork pair 配对',
      ),
      { code: 'PEER_NOT_AUTHORIZED' },
    );
  }
  const expectedFp = peer.trustedFingerprint ?? peer.fingerprint;
  const candidateRoutes = options.loopbackOnly
    ? peer.routes.filter((r) => isEasyWorkLoopbackEndpoint(r.endpoint))
    : peer.routes;
  const routes = [...candidateRoutes].sort((a, b) => Number(b.active) - Number(a.active));
  if (routes.length === 0) {
    throw Object.assign(
      new Error(options.loopbackOnly ? 'PEER_NO_LOOPBACK_ROUTES' : 'PEER_NO_ROUTES'),
      { code: options.loopbackOnly ? 'PEER_NO_LOOPBACK_ROUTES' : 'PEER_NO_ROUTES' },
    );
  }

  let lastErr: Error | null = null;
  for (const route of routes) {
    let channel: EasyWorkNativeChannel | null = null;
    let connected = false;
    try {
      channel = await EasyWorkNativeChannel.connect({
        endpointUrl: route.endpoint,
        expectedFingerprint: expectedFp,
        ...(peer.certificatePath ? { certificatePath: peer.certificatePath } : {}),
        privateKeyBase64Url: cred.privateKeyBase64Url,
        binding: cred.binding,
      });
      connected = true;
      return await fn({ peer, channel, endpointUsed: route.endpoint });
    } catch (err) {
      if (connected && options.nonFailoverAfterConnect) {
        throw err;
      }
      lastErr = err instanceof Error ? err : new Error(String(err));
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        code === 'TLS_CERT_CHANGED' ||
        code === 'TLS_PIN_CERTIFICATE_MISMATCH' ||
        code === 'CREDENTIALS_REJECTED' ||
        code === 'TARGET_MISMATCH'
      ) {
        throw err;
      }
    } finally {
      channel?.close();
    }
  }
  throw lastErr ?? Object.assign(new Error('EASYWORK_HOST_UNREACHABLE'), { code: 'ECONNREFUSED' });
}

export async function probeEasyWorkPeer(registry: UnifiedPeerRegistry, peerSelector: string) {
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const context = (await channel.request('runtime/context', {})) as Record<string, unknown>;
      const capabilities = Array.isArray(context.capabilities)
        ? context.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      const now = new Date().toISOString();
      registry.upsertPeer({
        ...peer,
        capabilities,
        lastVerifiedAt: now,
        routes: peer.routes.map((r) => ({
          ...r,
          active: r.endpoint === endpointUsed,
          ...(r.endpoint === endpointUsed ? { lastVerifiedAt: now } : {}),
        })),
      });
      return {
        operation: 'probe',
        agentId: 'easywork' as const,
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        authKind: 'easywork-binding-v1' as const,
        bindingId: channel.binding.bindingId,
        target: channel.target,
        capabilityCount: capabilities.length,
        capabilities,
        ...(isObjectRecord(context.state) ? { state: context.state } : {}),
      };
    },
  );
}

export async function fetchEasyWorkWorkspace(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: ConversationListFilterOptions & { cursor?: string } = {},
) {
  const filters = normalizeConversationFilters(options);
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const context = (await channel.request('runtime/context', {})) as Record<string, unknown>;
      const capabilities = Array.isArray(context.capabilities)
        ? context.capabilities.filter((c): c is string => typeof c === 'string')
        : [];
      const projectsRes = (await channel.request('project/list', {})) as {
        projects?: Record<string, unknown>[];
      };
      const projects = (projectsRes.projects ?? []).map((p) => ({
        id: String(p.id ?? ''),
        name: String(p.name ?? '项目'),
        ...(typeof p.workspacePath === 'string' ? { workspacePath: p.workspacePath } : {}),
      }));
      const projectNames = new Map(projects.map((p) => [p.id, p.name]));

      const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 30) || 30, 100));
      const offset = Math.max(0, Math.floor(options.offset ?? 0) || 0);
      const supportsStatusParam = capabilities.includes('threads:manage');
      const useScanPagination = !options.cursor && (filters.hasNonDefaultFilter || offset > 0);
      const maxPages = useScanPagination ? 10 : 1;
      const pageLimit = useScanPagination ? 100 : limit;

      const rawThreads: Record<string, unknown>[] = [];
      const seenIds = new Set<string>();
      let cursor = options.cursor;
      let upstreamNextCursor: string | null = null;

      for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
        const threadParams: Record<string, unknown> = { limit: pageLimit };
        if (cursor) threadParams.cursor = cursor;
        if (supportsStatusParam) threadParams.status = filters.archived;
        const threadsRes = (await channel.request('thread/list', threadParams)) as {
          threads?: Record<string, unknown>[];
          nextCursor?: string | null;
        };
        const rows = threadsRes.threads ?? [];
        for (const row of rows) {
          const id = String(row.id ?? '');
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          rawThreads.push(row);
        }
        upstreamNextCursor =
          typeof threadsRes.nextCursor === 'string' && threadsRes.nextCursor
            ? threadsRes.nextCursor
            : null;
        if (!upstreamNextCursor || rows.length === 0 || pageIndex === maxPages - 1) {
          break;
        }
        cursor = upstreamNextCursor;
      }

      const hasPinnedMetadata = rawThreads.some(
        (t) =>
          typeof t.pinned === 'boolean' ||
          typeof t.isPinned === 'boolean' ||
          (t.pinnedAt !== undefined && t.pinnedAt !== null),
      );

      const mapped = rawThreads.map((t) => {
        const activeRun = isObjectRecord(t.activeRun) ? t.activeRun : null;
        const latestRun = isObjectRecord(t.latestRun) ? t.latestRun : null;
        const projectId = typeof t.projectId === 'string' ? t.projectId : null;
        const projectName = projectId ? projectNames.get(projectId) : undefined;
        const archived = Boolean(
          t.archived ?? (t.archivedAt !== undefined && t.archivedAt !== null),
        );
        const pinned =
          t.pinned === true ||
          t.isPinned === true ||
          (typeof t.pinnedAt === 'string' && t.pinnedAt.length > 0);
        const lastTurnCompletedAt = normalizeIsoTimestamp(
          t.lastTurnCompletedAt ?? latestRun?.completedAt ?? latestRun?.finishedAt,
        );
        const updatedAt =
          normalizeIsoTimestamp(t.updatedAt ?? t.lastActivityAt) ?? lastTurnCompletedAt;
        const createdAt = normalizeIsoTimestamp(t.createdAt);
        const lastTurnStatus =
          typeof t.lastTurnStatus === 'string' && t.lastTurnStatus
            ? t.lastTurnStatus
            : typeof latestRun?.status === 'string' && latestRun.status
              ? latestRun.status
              : undefined;
        const pendingAsync =
          typeof t.pendingAsyncQuestionCount === 'number' && t.pendingAsyncQuestionCount > 0
            ? t.pendingAsyncQuestionCount
            : undefined;
        return {
          ...listAttention(activeRun?.status, pendingAsync),
          id: String(t.id ?? ''),
          title: String(t.title ?? t.firstUserMessageText ?? '新对话'),
          projectId,
          ...(projectName ? { projectName } : {}),
          state: activeRun && typeof activeRun.status === 'string' ? activeRun.status : 'idle',
          ...(activeRun && typeof activeRun.id === 'string' ? { activeTurnId: activeRun.id } : {}),
          archived,
          ...(pinned ? { pinned: true } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          ...(createdAt ? { createdAt } : {}),
          ...(lastTurnStatus ? { lastTurnStatus } : {}),
          ...(lastTurnCompletedAt ? { lastTurnCompletedAt } : {}),
          ...(pendingAsync !== undefined ? { pendingAsyncQuestionCount: pendingAsync } : {}),
        };
      });

      const filtered = filterConversations(
        mapped,
        (t) => ({
          id: t.id,
          title: t.title,
          projectId: t.projectId,
          archived: t.archived,
          pinned: t.pinned === true,
          state: t.state,
          pendingAsyncQuestionCount: t.pendingAsyncQuestionCount,
          updatedAt: t.updatedAt ?? t.lastTurnCompletedAt,
          createdAt: t.createdAt,
        }),
        filters,
      );

      const pageThreads = useScanPagination
        ? filtered.items.slice(offset, offset + limit)
        : filtered.items.slice(0, limit);
      const hasMore = useScanPagination
        ? offset + pageThreads.length < filtered.totalMatched || Boolean(upstreamNextCursor)
        : Boolean(upstreamNextCursor);
      const notes: string[] = [];
      if (filters.hasTimeFilter && filtered.timestampCoverage !== 'full') {
        notes.push(
          `EasyWork omitted updatedAt/createdAt on ${filtered.missingTimestampCount} thread(s) (coverage: ${filtered.timestampCoverage}).`,
        );
      }
      const pinnedMissing = filters.pinned !== 'all' && !hasPinnedMetadata;
      if (pinnedMissing) {
        notes.push('EasyWork thread/list did not report pinned metadata.');
      }
      const note = notes.length > 0 ? notes.join(' ') : undefined;

      return {
        operation: 'easywork:workspace',
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        capabilityCount: capabilities.length,
        projectCount: projects.length,
        threadCount: pageThreads.length,
        totalMatched: filtered.totalMatched,
        offset: useScanPagination ? offset : 0,
        hasMore,
        ...(pinnedMissing ? { pinnedSupportedBySource: false } : {}),
        ...(useScanPagination && offset + pageThreads.length < filtered.totalMatched
          ? { nextOffset: offset + pageThreads.length }
          : {}),
        summary: filtered.summary,
        appliedFilters: filtered.appliedFilters,
        timestampCoverage: filtered.timestampCoverage,
        missingTimestampCount: filtered.missingTimestampCount,
        ...(note ? { note } : {}),
        ...(options.threadsOnly === true ? {} : { projects: projects.slice(0, 30) }),
        threads: pageThreads,
        ...(!useScanPagination && upstreamNextCursor ? { nextCursor: upstreamNextCursor } : {}),
      };
    },
  );
}

export async function fetchEasyWorkModels(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: { limit?: number } = {},
) {
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const res = (await channel.request('model/list', {})) as Record<string, unknown>;
      const rawModels = Array.isArray(res.models) ? res.models : [];
      const maxReturned =
        typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
          ? Math.floor(options.limit)
          : 60;
      const models = rawModels.slice(0, maxReturned).map((m) => {
        const obj = isObjectRecord(m) ? m : {};
        return {
          id: String(obj.id ?? ''),
          ...(typeof obj.label === 'string' ? { label: obj.label } : {}),
          ...(typeof obj.displayName === 'string' ? { displayName: obj.displayName } : {}),
          ...(typeof obj.providerId === 'string' ? { providerId: obj.providerId } : {}),
          ...(Array.isArray(obj.supportedReasoningEfforts)
            ? { supportedReasoningEfforts: obj.supportedReasoningEfforts }
            : {}),
        };
      });
      return {
        operation: 'easywork:models',
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        totalModels: rawModels.length,
        returnedModels: models.length,
        ...(typeof res.defaultModel === 'string' ? { defaultModel: res.defaultModel } : {}),
        models,
      };
    },
  );
}

function truncateCliText(value: string, maxLen: number): string {
  return value.length > maxLen ? `${value.slice(0, maxLen)}…` : value;
}

export function encodeEasyWorkApprovalRequestId(input: {
  threadId: string;
  runId: string;
  toolCallId: string;
  operationId: string;
  requestHash: string;
}): string {
  const payload = Buffer.from(
    JSON.stringify({
      threadId: input.threadId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      operationId: input.operationId,
      requestHash: input.requestHash,
    }),
    'utf8',
  ).toString('base64url');
  return `approval.${payload}`;
}

function extractEasyWorkActiveTurn(
  snapshot: Record<string, unknown> | null,
): { id: string | null; status: string } | null {
  const activeRun = snapshot && isObjectRecord(snapshot.activeRun) ? snapshot.activeRun : null;
  if (!activeRun) return null;
  const id =
    typeof activeRun.runId === 'string' && activeRun.runId.trim()
      ? activeRun.runId
      : typeof activeRun.id === 'string' && activeRun.id.trim()
        ? activeRun.id
        : null;
  const status = typeof activeRun.status === 'string' ? activeRun.status : 'unknown';
  return { id, status };
}

function normalizeEasyWorkTargetSummary(raw: unknown): Record<string, unknown> | undefined {
  if (!isObjectRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') {
      out[k] = truncateCliText(v, 400);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizePendingPermissionConfirmation(
  raw: unknown,
): (PendingApproval & Record<string, unknown>) | null {
  if (!isObjectRecord(raw)) return null;
  const threadId = typeof raw.threadId === 'string' ? raw.threadId : '';
  const runId = typeof raw.runId === 'string' ? raw.runId : '';
  const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId : '';
  const operationId = typeof raw.operationId === 'string' ? raw.operationId : '';
  const requestHash = typeof raw.requestHash === 'string' ? raw.requestHash : '';
  const explicitRequestId =
    typeof raw.serverRequestId === 'string' && raw.serverRequestId.startsWith('approval.')
      ? raw.serverRequestId
      : null;
  const serverRequestId =
    explicitRequestId ??
    (threadId && runId && toolCallId && operationId && requestHash
      ? encodeEasyWorkApprovalRequestId({
          threadId,
          runId,
          toolCallId,
          operationId,
          requestHash,
        })
      : null);
  if (!serverRequestId) return null;

  const argsSummary = Array.isArray(raw.argsSummary)
    ? raw.argsSummary.slice(0, 12).map((item) => {
        if (!isObjectRecord(item)) return item;
        const entry: Record<string, unknown> = {};
        if (typeof item.label === 'string') entry.label = truncateCliText(item.label, 120);
        if (typeof item.key === 'string') entry.argName = truncateCliText(item.key, 120);
        if (typeof item.value === 'string') entry.value = truncateCliText(item.value, 300);
        return entry;
      })
    : undefined;
  const target = normalizeEasyWorkTargetSummary(raw.target);

  return {
    requestId: serverRequestId,
    ...(runId ? { turnId: runId } : {}),
    serverRequestId,
    ...(threadId ? { threadId } : {}),
    ...(runId ? { runId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(operationId ? { operationId } : {}),
    ...(requestHash ? { requestHash } : {}),
    ...(typeof raw.permissionKey === 'string' ? { permissionKey: raw.permissionKey } : {}),
    ...(typeof raw.title === 'string' ? { title: truncateCliText(raw.title, 240) } : {}),
    ...(typeof raw.canonicalTarget === 'string'
      ? { canonicalTarget: truncateCliText(raw.canonicalTarget, 400) }
      : {}),
    ...(typeof raw.mode === 'string' ? { mode: raw.mode } : {}),
    ...(typeof raw.effectiveRisk === 'string' ? { effectiveRisk: raw.effectiveRisk } : {}),
    ...(typeof raw.defaultRisk === 'string' ? { defaultRisk: raw.defaultRisk } : {}),
    ...(typeof raw.riskSource === 'string' ? { riskSource: raw.riskSource } : {}),
    ...(typeof raw.approvalScopePolicy === 'string'
      ? { approvalScopePolicy: raw.approvalScopePolicy }
      : {}),
    ...(target ? { target } : {}),
    ...(argsSummary && argsSummary.length > 0 ? { argsSummary } : {}),
  };
}

function easyWorkAttention(snapshot: Record<string, unknown> | null, threadId: string) {
  if (
    (isObjectRecord(snapshot?.thread) &&
      snapshot.thread.id !== undefined &&
      snapshot.thread.id !== threadId) ||
    (snapshot?.threadId !== undefined && snapshot.threadId !== threadId)
  )
    throw actionError('TARGET_MISMATCH');
  const permission = snapshot?.pendingPermissionConfirmation;
  const pendingApproval = normalizePendingPermissionConfirmation(permission);
  if (pendingApproval?.threadId && pendingApproval.threadId !== threadId)
    throw actionError('TARGET_MISMATCH');
  const states = snapshot?.questionStates;
  const current = snapshot?.pendingQuestion;
  const rows = Array.isArray(states)
    ? states.filter((r) => isObjectRecord(r) && r.status === 'pending' && r.async === true)
    : [];
  // On recent hosts questionStates is authoritative for async requests, even when empty.
  if (isObjectRecord(current) && (current.async !== true || !Array.isArray(states)))
    rows.unshift(current);
  const questions: PendingQuestion[] = [];
  let known =
    snapshot !== null &&
    [
      'thread',
      'activeRun',
      'pendingQuestion',
      'pendingPermissionConfirmation',
      'questionStates',
    ].some((key) => Object.hasOwn(snapshot, key)) &&
    (!permission || !!pendingApproval) &&
    (states == null || Array.isArray(states)) &&
    (current == null || isObjectRecord(current));
  for (const row of rows) {
    if (!isObjectRecord(row) || (row.threadId !== undefined && row.threadId !== threadId))
      throw actionError('TARGET_MISMATCH');
    if (typeof row.toolCallId !== 'string' || !row.toolCallId) {
      known = false;
      continue;
    }
    const runId = typeof row.runId === 'string' ? row.runId : undefined;
    const sessionId = typeof row.sessionId === 'string' ? row.sessionId : undefined;
    if (!runId || !sessionId) known = false;
    const fields = parseQuestions(row.questions, 'header');
    if (!fields.length) known = false;
    questions.push({
      requestId: row.toolCallId,
      serverRequestId: row.toolCallId,
      threadId,
      ...(runId ? { turnId: runId, runId } : {}),
      ...(sessionId ? { sessionId } : {}),
      async: row.async === true,
      questions: fields,
      questionCount: fields.length,
    });
  }
  const activeTurn = extractEasyWorkActiveTurn(snapshot);
  const terminal = isObjectRecord(snapshot?.latestRun) ? snapshot.latestRun.status : null;
  const paused = isObjectRecord(snapshot?.runControl) && snapshot.runControl.phase === 'paused';
  const settled =
    typeof terminal === 'string' && ['failed', 'cancelled', 'interrupted'].includes(terminal)
      ? terminal
      : known
        ? 'idle'
        : 'unknown';
  const state =
    permission || questions.some((q) => !q.async)
      ? 'waiting-for-approval'
      : paused
        ? 'paused'
        : (activeTurn?.status ?? settled);
  const attention = conversationAttention(
    pendingApproval ? [pendingApproval] : [],
    questions,
    known,
    activeTurn?.status === 'waiting-for-approval' ||
      !!(permission && !pendingApproval) ||
      rows.length > questions.length,
    typeof snapshot?.pendingAsyncQuestionCount === 'number'
      ? snapshot.pendingAsyncQuestionCount
      : 0,
  );
  return {
    ...attention,
    pendingApproval,
    waitingForQuestion: !!attention.pendingQuestionCount,
    ...(questions.length ? { pendingQuestion: questions[0] } : {}),
    ...(activeTurn ? { activeTurn } : {}),
    state,
  };
}

async function readEasyWorkSnapshot(channel: EasyWorkNativeChannel, threadId: string) {
  const raw = await channel.request<Record<string, unknown>>('thread/read', { threadId });
  return isObjectRecord(raw.snapshot) ? raw.snapshot : raw;
}

export async function fetchEasyWorkHistory(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: { threadId: string; limit?: number; before?: string; loopbackOnly?: boolean },
) {
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const limit = Math.max(1, Math.min(options.limit ?? 20, 60));
      const params: Record<string, unknown> = { threadId: options.threadId, limit };
      if (options.before) params.before = options.before;
      const res = (await channel.request('thread/history', params)) as Record<string, unknown>;
      const snapshot = isObjectRecord(res.snapshot) ? res.snapshot : null;
      const rawMessages = Array.isArray(res.messages)
        ? res.messages
        : snapshot && Array.isArray(snapshot.messages)
          ? snapshot.messages
          : [];
      const messages = rawMessages.slice(-limit).map((m) => {
        const obj = isObjectRecord(m) ? m : {};
        const parts = Array.isArray(obj.content) ? obj.content : [];
        const textParts: string[] = [];
        for (const part of parts) {
          if (!isObjectRecord(part)) continue;
          const data = isObjectRecord(part.data) ? part.data : part;
          if (part.type === 'text' && typeof data.text === 'string') {
            textParts.push(data.text);
          }
        }
        const text = textParts.join('\n');
        return {
          id: String(obj.id ?? ''),
          role: String(obj.role ?? 'assistant'),
          ...(typeof obj.status === 'string' ? { status: obj.status } : {}),
          ...(typeof obj.sourceRunId === 'string' ? { runId: obj.sourceRunId } : {}),
          text: text.length > 1000 ? `${text.slice(0, 1000)}…` : text,
        };
      });
      // Older history pages can omit the current snapshot. Preserve the page
      // when a legacy host cannot supply a separate live read.
      const current =
        snapshot && !options.before
          ? snapshot
          : await readEasyWorkSnapshot(channel, options.threadId).catch(() => null);
      return {
        ...easyWorkAttention(current, options.threadId),
        operation: 'easywork:history',
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId: options.threadId,
        messageCount: messages.length,
        messages,
        ...(typeof res.nextCursor === 'string' ? { nextCursor: res.nextCursor } : {}),
      };
    },
    ...(options.loopbackOnly ? [{ loopbackOnly: true }] : []),
  );
}

export async function fetchEasyWorkApprovals(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: { threadId: string },
) {
  const threadId = options.threadId.trim();
  if (!threadId) {
    throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
  }
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const snapshot = await readEasyWorkSnapshot(channel, threadId);
      return {
        ...easyWorkAttention(snapshot, threadId),
        operation: 'easywork:approvals',
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId,
      };
    },
  );
}

export async function answerEasyWorkQuestion(
  registry: UnifiedPeerRegistry,
  selector: string,
  options: ResponseOptions,
) {
  const { threadId, turnId, requestId } = options;
  const peer = registry.resolvePeer(selector, { agentId: 'easywork' });
  const intent = responseIntent(registry, peer.target, options);
  const { operationId } = intent;
  const base = {
    operation: 'easywork:answer',
    hostId: peer.target.hostId,
    threadId,
    turnId,
    requestId,
    operationId,
  };
  return await withEasyWorkPeerChannel(registry, peer.id, async ({ channel }) => {
    async function receipt() {
      const command = await channel.request<Record<string, unknown>>('command/status', {
        commandId: operationId,
      });
      if (!isObjectRecord(command)) return { ...base, ...unknownResponse(operationId) };
      if (
        (command.commandId ?? command.operationId ?? operationId) !== operationId ||
        (command.threadId !== undefined && command.threadId !== threadId) ||
        (command.method && command.method !== 'serverRequest/resolve')
      )
        throw actionError('RECEIPT_MISMATCH');
      const response = isObjectRecord(command.response) ? command.response : null;
      const result = isObjectRecord(response?.result) ? response.result : null;
      if (result?.threadId !== undefined && result.threadId !== threadId)
        throw actionError('RECEIPT_MISMATCH');
      const ok =
        command.state === 'completed' && response?.ok === true && result?.accepted === true;
      return {
        ...base,
        reusedExisting: true,
        ok,
        phase: ok
          ? 'confirmed'
          : command.state === 'failed' || response?.ok === false || result?.accepted === false
            ? 'rejected'
            : 'outcome-unknown',
      };
    }
    if (intent.existing()) return receipt();
    const { pendingQuestions } = easyWorkAttention(
      await readEasyWorkSnapshot(channel, threadId),
      threadId,
    );
    const question = matchRequest(pendingQuestions, requestId, turnId);
    if (!question.sessionId) throw actionError('REQUEST_NOT_PENDING');
    if (!options.input) throw actionError('INVALID_ANSWERS');
    const answers = resolveAnswers(question, options.input);
    const questions = question.questions.map((q) => {
      const values = answers[q.id]!;
      const labels = new Set(q.options.map((o) => o.label));
      const selectedOptions = values.filter((v) => labels.has(v));
      if (!q.multiple && selectedOptions.length > 1) throw actionError('INVALID_ANSWERS');
      const customAnswer = values.filter((v) => !labels.has(v)).join('\n');
      return {
        header: q.id,
        ...(selectedOptions.length ? { selectedOptions } : {}),
        ...(customAnswer ? { customAnswer } : {}),
      };
    });
    if (!intent.reserve()) return receipt();
    try {
      const result = await channel.request<Record<string, unknown>>(
        'serverRequest/resolve',
        {
          threadId,
          kind: 'question',
          action: 'answer',
          serverRequestId: requestId,
          sessionId: question.sessionId,
          runId: turnId,
          answer: { questions },
        },
        { requestId: operationId },
      );
      return {
        ...base,
        ok: result.accepted === true,
        phase:
          result.accepted === true
            ? 'confirmed'
            : result.accepted === false
              ? 'rejected'
              : 'outcome-unknown',
      };
    } catch (err) {
      if ((err as EasyWorkRemoteError).remoteCode)
        return {
          ...base,
          phase: 'rejected',
          ok: false,
          error: (err as EasyWorkRemoteError).remoteCode,
        };
      return { ...base, ...unknownResponse(operationId) };
    }
  });
}

function parseEasyWorkApprovalDecision(
  decision?: string,
  rememberFlag = false,
): { decision: 'approve' | 'deny'; remember: boolean } {
  const normalized = (decision ?? 'approve').trim().toLowerCase();
  if (normalized === 'approve') {
    return { decision: 'approve', remember: rememberFlag };
  }
  if (normalized === 'allow_once') {
    if (rememberFlag) {
      throw Object.assign(
        new Error('INVALID_DECISION: allow_once cannot be combined with --remember'),
        {
          code: 'INVALID_DECISION',
        },
      );
    }
    return { decision: 'approve', remember: false };
  }
  if (normalized === 'allow_for_session') {
    return { decision: 'approve', remember: true };
  }
  if (normalized === 'deny') {
    if (rememberFlag) {
      throw Object.assign(new Error('INVALID_DECISION: deny cannot be combined with --remember'), {
        code: 'INVALID_DECISION',
      });
    }
    return { decision: 'deny', remember: false };
  }
  throw Object.assign(
    new Error('INVALID_DECISION: expected approve, allow_once, allow_for_session, or deny'),
    { code: 'INVALID_DECISION' },
  );
}

export async function respondEasyWorkApproval(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: {
    threadId: string;
    requestId: string;
    decision?: string;
    remember?: boolean;
    operationId?: string;
  },
) {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const threadId = options.threadId.trim();
  if (!threadId) {
    throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
  }
  const requestId = options.requestId.trim();
  if (!requestId) {
    throw Object.assign(new Error('--request-id is required'), { code: 'REQUEST_ID_REQUIRED' });
  }
  if (!requestId.startsWith('approval.')) {
    throw Object.assign(
      new Error(
        'INVALID_REQUEST_ID: expected EasyWork approval request id starting with "approval."',
      ),
      { code: 'INVALID_REQUEST_ID' },
    );
  }
  const resolvedDecision = parseEasyWorkApprovalDecision(
    options.decision,
    options.remember === true,
  );
  const operation =
    resolvedDecision.decision === 'deny'
      ? ('easywork:deny' as const)
      : ('easywork:approve' as const);
  const resolvedPeer = registry.resolvePeer(peerSelector, { agentId: 'easywork' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `easywork-approval-${operationId}.json`);
  let reusedExisting = false;
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      threadId: string;
      serverRequestId: string;
      decision: string;
      remember: boolean;
    };
    if (
      saved.hostId !== resolvedPeer.target.hostId ||
      saved.threadId !== threadId ||
      saved.serverRequestId !== requestId ||
      saved.decision !== resolvedDecision.decision ||
      saved.remember !== resolvedDecision.remember
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
    reusedExisting = true;
  }

  return await withEasyWorkPeerChannel(
    registry,
    resolvedPeer.id,
    async ({ peer, channel, endpointUsed }) => {
      if (reusedExisting) {
        const command = (await channel.request('command/status', {
          commandId: operationId,
        })) as Record<string, unknown>;
        if (!isObjectRecord(command) || command.state === undefined || command.state === null) {
          throw Object.assign(new Error('EASYWORK_APPROVAL_OUTCOME_UNKNOWN'), {
            code: 'OPERATION_OUTCOME_UNKNOWN',
          });
        }
        return {
          operation,
          operationId,
          hostId: peer.target.hostId,
          name: peer.name,
          endpointUsed,
          threadId,
          requestId,
          decision: resolvedDecision.decision,
          remember: resolvedDecision.remember,
          reusedExisting: true,
          result: command,
        };
      }

      writeAtomicPrivateFile(
        ledgerPath,
        JSON.stringify(
          {
            version: 1,
            kind: 'easywork-approval',
            operationId,
            hostId: peer.target.hostId,
            threadId,
            serverRequestId: requestId,
            decision: resolvedDecision.decision,
            remember: resolvedDecision.remember,
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ),
      );

      const result = await channel.request(
        'approval/respond',
        {
          threadId,
          serverRequestId: requestId,
          decision: resolvedDecision.decision,
          remember: resolvedDecision.remember,
        },
        { requestId: operationId },
      );
      return {
        operation,
        operationId,
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId,
        requestId,
        decision: resolvedDecision.decision,
        remember: resolvedDecision.remember,
        reusedExisting: false,
        result,
      };
    },
  );
}

function normalizeHostEasyWorkPermissionMode(permissionMode?: string): EasyWorkPermissionMode {
  if (permissionMode === undefined || permissionMode.trim() === '') {
    return HOST_EASYWORK_PERMISSION_MODE;
  }
  const normalized = permissionMode.trim() as EasyWorkPermissionMode;
  if (!EASYWORK_PERMISSION_MODES.includes(normalized)) {
    throw Object.assign(
      new Error(`INVALID_PERMISSION_MODE: expected one of ${EASYWORK_PERMISSION_MODES.join(', ')}`),
      { code: 'INVALID_PERMISSION_MODE' },
    );
  }
  return normalized;
}

function validateEasyWorkSendMode(mode?: string): EasyWorkSendMode {
  const resolved = mode ?? 'next-turn';
  if (!EASYWORK_SEND_MODES.includes(resolved as EasyWorkSendMode)) {
    throw Object.assign(new Error('INVALID_SEND_MODE'), { code: 'INVALID_SEND_MODE' });
  }
  return resolved as EasyWorkSendMode;
}

export type EasyWorkDeliveryStatus = 'delivered' | 'failed' | 'uncertain';

export function classifyEasyWorkDelivery(result: unknown): EasyWorkDeliveryStatus {
  if (!isObjectRecord(result)) return 'uncertain';
  const status = typeof result.status === 'string' ? result.status.toLowerCase() : '';
  if (
    status === 'failed' ||
    status === 'rejected' ||
    status === 'error' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    result.rejected === true ||
    result.ok === false ||
    result.steered === false
  ) {
    return 'failed';
  }
  if (status === 'uncertain' || status === 'unknown') return 'uncertain';
  if (
    status === 'queued' ||
    status === 'running' ||
    status === 'submitted' ||
    status === 'inprogress' ||
    status === 'completed' ||
    status === 'accepted' ||
    status === 'dispatched' ||
    result.steered === true ||
    result.queued === true ||
    (typeof result.turnId === 'string' && result.turnId.length > 0) ||
    (typeof result.messageId === 'string' && result.messageId.length > 0) ||
    (typeof result.commandId === 'string' && result.commandId.length > 0)
  ) {
    return 'delivered';
  }
  return 'uncertain';
}

export async function createEasyWorkThread(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: {
    projectId?: string;
    text?: string;
    operationId?: string;
    permissionMode?: string;
    model?: string;
    effort?: string;
    loopbackOnly?: boolean;
  },
) {
  const operationId = options.operationId ?? randomUUID();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const validatedText =
    options.text !== undefined ? validateEasyWorkMessageText(options.text) : undefined;
  const resolvedPermissionMode = normalizeHostEasyWorkPermissionMode(options.permissionMode);

  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const createParams: Record<string, unknown> = {
        clientRequestId: operationId,
        ...(options.projectId ? { projectId: options.projectId } : {}),
      };
      const created = (await channel.request('thread/create', createParams, {
        requestId: operationId,
      })) as Record<string, unknown>;
      const thread = isObjectRecord(created.thread) ? created.thread : {};
      const threadId = typeof thread.id === 'string' ? thread.id : '';
      if (!threadId) {
        throw Object.assign(new Error('EASYWORK_CREATE_THREAD_MISSING_ID'), {
          code: 'INVALID_RESPONSE',
        });
      }

      let turnResult: Record<string, unknown> | undefined;
      let sendOperationId: string | undefined;
      if (validatedText !== undefined) {
        sendOperationId = randomUUID();
        const settings: Record<string, unknown> = {
          permissionMode: resolvedPermissionMode,
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
        };
        const startParams: Record<string, unknown> = {
          threadId,
          clientRequestId: sendOperationId,
          parts: [{ type: 'text', data: { text: validatedText } }],
          mode: 'next-turn',
          settings,
        };
        turnResult = (await channel.request('turn/start', startParams, {
          requestId: sendOperationId,
        })) as Record<string, unknown>;
      }

      const deliveryStatus: EasyWorkDeliveryStatus =
        validatedText !== undefined ? classifyEasyWorkDelivery(turnResult) : 'delivered';
      return {
        operation: 'easywork:create',
        operationId,
        ...(sendOperationId ? { sendOperationId } : {}),
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId,
        projectId:
          typeof thread.projectId === 'string' ? thread.projectId : (options.projectId ?? null),
        deliveryStatus,
        deliveryConfirmed: deliveryStatus === 'delivered',
        ...(turnResult ? { turn: turnResult } : {}),
      };
    },
    { nonFailoverAfterConnect: true, ...(options.loopbackOnly ? { loopbackOnly: true } : {}) },
  );
}

export async function sendEasyWorkMessage(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: {
    threadId: string;
    text: string;
    operationId?: string;
    mode?: string;
    expectedTurnId?: string;
    permissionMode?: string;
    model?: string;
    effort?: string;
    loopbackOnly?: boolean;
  },
) {
  const operationId = options.operationId ?? randomUUID();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const validatedText = validateEasyWorkMessageText(options.text);
  const mode = validateEasyWorkSendMode(options.mode);
  if (mode === 'steer') {
    if (!options.expectedTurnId?.trim()) {
      throw Object.assign(new Error('EXPECTED_TURN_ID_REQUIRED_FOR_STEER'), {
        code: 'EXPECTED_TURN_ID_REQUIRED',
      });
    }
    if (
      options.permissionMode !== undefined ||
      options.model !== undefined ||
      options.effort !== undefined
    ) {
      throw Object.assign(new Error('STEER_FORBIDS_PERMISSION_MODEL_OR_EFFORT_OVERRIDE'), {
        code: 'STEER_OVERRIDE_FORBIDDEN',
      });
    }
  }
  const resolvedPermissionMode =
    mode === 'steer' ? undefined : normalizeHostEasyWorkPermissionMode(options.permissionMode);

  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const parts = [{ type: 'text', data: { text: validatedText } }];
      let result: unknown;
      if (mode === 'steer') {
        result = await channel.request(
          'turn/steer',
          {
            threadId: options.threadId,
            turnId: options.expectedTurnId!.trim(),
            guidanceId: operationId,
            parts,
            message: validatedText,
          },
          { requestId: operationId },
        );
      } else {
        let resolvedMode: 'next-turn' | 'queue' = mode === 'queue' ? 'queue' : 'next-turn';
        if (mode === 'auto') {
          try {
            const hist = (await channel.request('thread/history', {
              threadId: options.threadId,
              limit: 1,
            })) as Record<string, unknown>;
            let snapshot = isObjectRecord(hist.snapshot) ? hist.snapshot : null;
            if (!snapshot) {
              try {
                const readRes = (await channel.request('thread/read', {
                  threadId: options.threadId,
                })) as Record<string, unknown>;
                snapshot = isObjectRecord(readRes.snapshot) ? readRes.snapshot : readRes;
              } catch {
                snapshot = null;
              }
            }
            const activeTurn = extractEasyWorkActiveTurn(snapshot);
            const activeStatus = activeTurn ? activeTurn.status.toLowerCase() : '';
            if (
              activeStatus &&
              activeStatus !== 'idle' &&
              activeStatus !== 'completed' &&
              activeStatus !== 'failed' &&
              activeStatus !== 'cancelled' &&
              activeStatus !== 'canceled'
            ) {
              resolvedMode = 'queue';
            }
          } catch {
            resolvedMode = 'next-turn';
          }
        }
        const settings: Record<string, unknown> = {
          permissionMode: resolvedPermissionMode,
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
        };
        result = await channel.request(
          'turn/start',
          {
            threadId: options.threadId,
            clientRequestId: operationId,
            parts,
            mode: resolvedMode,
            settings,
          },
          { requestId: operationId },
        );
        const deliveryStatus = classifyEasyWorkDelivery(result);
        return {
          operation: 'easywork:send',
          operationId,
          mode: resolvedMode,
          hostId: peer.target.hostId,
          name: peer.name,
          endpointUsed,
          threadId: options.threadId,
          deliveryStatus,
          deliveryConfirmed: deliveryStatus === 'delivered',
          result,
        };
      }
      const deliveryStatus = classifyEasyWorkDelivery(result);
      return {
        operation: 'easywork:send',
        operationId,
        mode,
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId: options.threadId,
        deliveryStatus,
        deliveryConfirmed: deliveryStatus === 'delivered',
        result,
      };
    },
    { nonFailoverAfterConnect: true, ...(options.loopbackOnly ? { loopbackOnly: true } : {}) },
  );
}

export async function stopEasyWorkTurn(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: { threadId: string; turnId: string },
) {
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const result = await channel.request('turn/cancel', {
        threadId: options.threadId,
        turnId: options.turnId,
      });
      return {
        operation: 'easywork:stop',
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId: options.threadId,
        turnId: options.turnId,
        result,
      };
    },
  );
}

export async function fetchEasyWorkQueue(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: { threadId: string },
) {
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const result = await channel.request('queue/list', { threadId: options.threadId });
      return {
        operation: 'easywork:queue',
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId: options.threadId,
        result,
      };
    },
  );
}

export async function fetchEasyWorkReceipt(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: { operationId: string; threadId?: string; loopbackOnly?: boolean },
) {
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const command = await channel.request('command/status', { commandId: options.operationId });
      let queue: unknown = undefined;
      if (options.threadId) {
        try {
          queue = await channel.request('queue/status', {
            threadId: options.threadId,
            messageId: options.operationId,
          });
        } catch {
          /* queue/status is optional when not queued. */
        }
      }
      return {
        operation: 'easywork:receipt',
        operationId: options.operationId,
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        command,
        ...(queue !== undefined ? { queue } : {}),
      };
    },
    ...(options.loopbackOnly ? [{ loopbackOnly: true }] : []),
  );
}

export async function cancelEasyWorkQueue(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: { threadId: string; messageId: string; loopbackOnly?: boolean },
) {
  return await withEasyWorkPeerChannel(
    registry,
    peerSelector,
    async ({ peer, channel, endpointUsed }) => {
      const result = await channel.request('queue/cancel', {
        threadId: options.threadId,
        messageId: options.messageId,
      });
      const cancelled = isObjectRecord(result) && (result.cancelled === true || result.ok === true);
      return {
        operation: 'easywork:queue-cancel',
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId: options.threadId,
        messageId: options.messageId,
        cancelled,
        result,
      };
    },
    { nonFailoverAfterConnect: true, ...(options.loopbackOnly ? { loopbackOnly: true } : {}) },
  );
}

export async function setEasyWorkThreadArchived(
  registry: UnifiedPeerRegistry,
  peerSelector: string,
  options: {
    threadId: string;
    archived: boolean;
    operationId?: string;
    loopbackOnly?: boolean;
  },
) {
  const operationId = (options.operationId ?? randomUUID()).toLowerCase();
  if (!UUID_PATTERN.test(operationId)) {
    throw Object.assign(new Error('INVALID_OPERATION_ID'), { code: 'INVALID_OPERATION_ID' });
  }
  const threadId = options.threadId.trim();
  if (!threadId) {
    throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
  }
  const action: 'archive' | 'unarchive' = options.archived ? 'archive' : 'unarchive';
  const operation = options.archived
    ? ('easywork:archive' as const)
    : ('easywork:unarchive' as const);
  const resolvedPeer = registry.resolvePeer(peerSelector, { agentId: 'easywork' });

  ensurePrivateDirectory(registry.configDir);
  ensurePrivateDirectory(registry.operationsDir);
  const ledgerPath = join(registry.operationsDir, `easywork-chat-action-${operationId}.json`);
  let reusedExisting = false;
  if (existsSync(ledgerPath)) {
    assertSafePrivateRead(ledgerPath);
    const saved = JSON.parse(readFileSync(ledgerPath, 'utf8')) as {
      hostId: string;
      threadId: string;
      action: string;
    };
    if (
      saved.hostId !== resolvedPeer.target.hostId ||
      saved.threadId !== threadId ||
      saved.action !== action
    ) {
      throw Object.assign(new Error('OPERATION_ID_CONFLICT'), { code: 'OPERATION_ID_CONFLICT' });
    }
    reusedExisting = true;
  }

  return await withEasyWorkPeerChannel(
    registry,
    resolvedPeer.id,
    async ({ peer, channel, endpointUsed }) => {
      if (reusedExisting) {
        const command = (await channel.request('command/status', {
          commandId: operationId,
        })) as Record<string, unknown>;
        if (!isObjectRecord(command) || command.state === undefined || command.state === null) {
          throw Object.assign(new Error('EASYWORK_CHAT_ACTION_OUTCOME_UNKNOWN'), {
            code: 'OPERATION_OUTCOME_UNKNOWN',
          });
        }
        return {
          operation,
          operationId,
          hostId: peer.target.hostId,
          name: peer.name,
          endpointUsed,
          threadId,
          action,
          reusedExisting: true,
          result: command,
        };
      }

      writeAtomicPrivateFile(
        ledgerPath,
        JSON.stringify(
          {
            version: 1,
            kind: 'easywork-chat-action',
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

      const result = await channel.request(
        'thread/archive',
        {
          threadId,
          archived: options.archived,
        },
        { requestId: operationId },
      );
      return {
        operation,
        operationId,
        hostId: peer.target.hostId,
        name: peer.name,
        endpointUsed,
        threadId,
        action,
        reusedExisting: false,
        result,
      };
    },
    ...(options.loopbackOnly ? [{ loopbackOnly: true }] : []),
  );
}
