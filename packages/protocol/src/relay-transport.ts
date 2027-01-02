import type { RuntimeTarget } from './agent-management.js';
import { notificationObject, parseNotificationTarget } from './notifications.js';

export const RELAY_PROTOCOL_VERSION = 1 as const;
export const RELAY_FRAME_HEADER_BYTES = 10 as const;
export const RELAY_OUTER_AAD_BYTES = 27 as const;
export const RELAY_GCM_TAG_BYTES = 16 as const;
export const RELAY_MAX_INNER_FRAME_BYTES = 65_536 as const;
export const RELAY_MAX_INNER_PAYLOAD_BYTES = RELAY_MAX_INNER_FRAME_BYTES - RELAY_FRAME_HEADER_BYTES;
export const RELAY_SESSION_WINDOW_BYTES = 2 * 1024 * 1024;
export const RELAY_STREAM_WINDOW_BYTES = 512 * 1024;
export const RELAY_MAX_TUNNEL_SEQ = 2 ** 28;
export const RELAY_MAX_RESPONSE_JSON_BYTES = 16 * 1024 * 1024;
export const RELAY_MIN_ROOM_SECRET_BYTES = 16 as const;
export const RELAY_MAX_DISPLAY_NAME_BYTES = 64 as const;
export const RELAY_TIMESTAMP_SKEW_MS = 120_000 as const;

export type NetworkMode = 'direct' | 'relay' | 'hybrid';
export type RelayRole = 'host' | 'client';
export type RelayDirection = 'c2h' | 'h2c';
export type RelayTransportKind = 'lan' | 'tailscale' | 'p2p' | 'relay';

export const RELAY_INNER_FRAME_TYPE = {
  HTTP_REQ_HEAD: 0x01,
  HTTP_REQ_BODY: 0x02,
  HTTP_RES_HEAD: 0x03,
  HTTP_RES_BODY: 0x04,
  STREAM_WINDOW: 0x05,
  STREAM_ABORT: 0x06,
  P2P_SIGNAL: 0x07,
  PING_PONG: 0x08,
  TUNNEL_AUTH: 0x09,
  TUNNEL_FINISHED: 0x0a,
} as const;

export type RelayInnerFrameType =
  (typeof RELAY_INNER_FRAME_TYPE)[keyof typeof RELAY_INNER_FRAME_TYPE];

export const RELAY_FRAME_FLAGS = {
  NONE: 0x00,
  END_STREAM: 0x01,
  COMPRESSED_GZIP: 0x02,
  COMPRESSED_ZSTD: 0x04,
  PONG: 0x08,
} as const;

export type RelayAbortReason =
  | 'CLIENT_ABORT'
  | 'TIMEOUT'
  | 'REVOKED'
  | 'BODY_TOO_LARGE'
  | 'IDENTITY_MISMATCH'
  | 'PROTOCOL_ERROR'
  | 'BACKPRESSURE';

export type RelayErrorCode =
  | 'RELAY_UNREACHABLE'
  | 'RELAY_AUTH_FAILED'
  | 'RELAY_ROOM_REQUIRED'
  | 'RELAY_ROOM_MISMATCH'
  | 'RELAY_PEER_OFFLINE'
  | 'HOST_IDENTITY_CONFLICT'
  | 'RELAY_HANDSHAKE_FAILED'
  | 'RELAY_RATE_LIMITED'
  | 'TUNNEL_BACKPRESSURE_CLOSED'
  | 'RELAY_TOPOLOGY_DISABLED'
  | 'RELAY_MANAGEMENT_FORBIDDEN'
  | 'P2P_DISABLED'
  | 'P2P_FALLBACK_RELAY'
  | 'OPERATION_OUTCOME_UNKNOWN'
  | 'TLS_CERT_CHANGED'
  | 'UPLOAD_BUSY';

export interface RelayMachineTarget {
  agentId: string;
  hostId: string;
  workspaceId: string;
  runtimeId: string;
}

export interface RelayHostPresence {
  hostId: string;
  target: RelayMachineTarget;
  displayName: string;
  platform: 'darwin' | 'win32' | 'linux' | 'unknown';
  fingerprint: string;
  supportsAntigravity: boolean;
  protocolVersion: typeof RELAY_PROTOCOL_VERSION;
  connectionEpoch: number;
  onlineSince: string;
}

export interface RelayHostDescriptor {
  version: 1;
  agentId: 'codex';
  name: string;
  platform: 'darwin' | 'win32' | 'linux' | 'unknown';
  target: RelayMachineTarget;
  fingerprint: string;
  connectionMode: 'host-key';
  supportsAntigravity: boolean;
}

export interface RelayPeerRoute {
  relayUrl: string;
  roomId: string;
  configRevision: number;
  lastVerifiedAt?: string;
  lastTransportUsed?: RelayTransportKind;
  active: boolean;
}

export interface RelayRuntimeConfigSummary {
  configRevision: number;
  networkMode: NetworkMode;
  relayUrl: string | null;
  roomId: string | null;
  hasRoomSecret: boolean;
  hasAccessToken: boolean;
  p2pEnabled: boolean;
  updatedAt: string;
}

export type RelayConnectionState =
  'disabled' | 'connecting' | 'authenticating' | 'online' | 'reconnecting' | 'error';

export interface RelayRuntimeStatus {
  configRevision: number;
  networkMode: NetworkMode;
  connectionState: RelayConnectionState;
  relayUrl: string | null;
  roomId: string | null;
  connectionEpoch: number;
  activeAuthenticatedTunnels: number;
  activeUnauthenticatedTunnels: number;
  activeP2pChannels: number;
  lastConnectedAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  checkedAt: string;
}

export interface RelayInviteConfig {
  version: 1;
  relayUrl: string;
  roomSecret: string;
  accessToken?: string;
}

/** Pure ES strict UTF-8 encoder (no DOM/Node TextEncoder dependency). */
export function utf8Bytes(value: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    let codePoint = value.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      if (i + 1 >= value.length) throw new Error('Unpaired high surrogate in UTF-8 input');
      const low = value.charCodeAt(++i);
      if (low < 0xdc00 || low > 0xdfff) throw new Error('Invalid surrogate pair in UTF-8 input');
      codePoint = ((codePoint - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      throw new Error('Unpaired low surrogate in UTF-8 input');
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/** Pure ES strict UTF-8 decoder (rejects overlong, surrogate, and truncated sequences). */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.byteLength) {
    const b0 = bytes[i++]!;
    if (b0 <= 0x7f) {
      out += String.fromCharCode(b0);
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i >= bytes.byteLength) throw new Error('Truncated UTF-8');
      const b1 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80) throw new Error('Invalid UTF-8 continuation');
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 1 >= bytes.byteLength) throw new Error('Truncated UTF-8');
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) throw new Error('Invalid UTF-8');
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) throw new Error('Invalid UTF-8 codepoint');
      out += String.fromCharCode(cp);
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 2 >= bytes.byteLength) throw new Error('Truncated UTF-8');
      const b1 = bytes[i++]!;
      const b2 = bytes[i++]!;
      const b3 = bytes[i++]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new Error('Invalid UTF-8');
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) throw new Error('Invalid UTF-8 codepoint');
      const adjusted = cp - 0x10000;
      out += String.fromCharCode(0xd800 | (adjusted >> 10), 0xdc00 | (adjusted & 0x3ff));
    } else {
      throw new Error('Invalid UTF-8 leading byte');
    }
  }
  return out;
}

export function uint32be(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`Invalid uint32 value: ${value}`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

export function uint64be(value: number | bigint): Uint8Array {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  if (big < 0n || big > 0xffff_ffff_ffff_ffffn) {
    throw new Error(`Invalid uint64 value: ${value}`);
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, big, false);
  return out;
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Canonical length-prefixed TLV: concat(uint32be(byteLen(f_i)) || f_i). */
export function encodeTlv(...fields: readonly (Uint8Array | string)[]): Uint8Array {
  const encoded: Uint8Array[] = [];
  for (const field of fields) {
    const raw = typeof field === 'string' ? utf8Bytes(field) : field;
    encoded.push(uint32be(raw.byteLength), raw);
  }
  return concatBytes(...encoded);
}

export function hexToFixedBytes(hex: string, expectedBytes: number): Uint8Array {
  const pattern = new RegExp(`^[a-f0-9]{${expectedBytes * 2}}$`);
  if (typeof hex !== 'string' || !pattern.test(hex)) {
    throw new Error(`Expected ${expectedBytes * 2}-char lowercase hex`);
  }
  const out = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHexLower(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function fingerprintHexToBytes(fingerprintHex: string): Uint8Array {
  return hexToFixedBytes(fingerprintHex, 32);
}

export function parseNetworkMode(value: unknown): NetworkMode {
  if (value === 'direct' || value === 'relay' || value === 'hybrid') return value;
  throw new Error('Invalid network mode (expected direct | relay | hybrid)');
}

function isIpv4Literal(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local')) return true;
  const v4 = isIpv4Literal(bare);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (bare.includes(':')) {
    if (
      bare === '::1' ||
      bare === '::' ||
      bare.startsWith('fc') ||
      bare.startsWith('fd') ||
      bare.startsWith('fe80:') ||
      bare.startsWith('::ffff:127.') ||
      bare.startsWith('::ffff:10.') ||
      bare.startsWith('::ffff:192.168.') ||
      bare.startsWith('::ffff:169.254.')
    ) {
      return true;
    }
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return bare === '127.0.0.1' || bare === '::1' || bare === 'localhost';
}

export function canonicalRelayOrigin(
  rawUrl: string,
  options: {
    allowLoopbackHttp?: boolean | undefined;
    allowPrivateHttps?: boolean | undefined;
  } = {},
): string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 512) {
    throw new Error('Invalid relay URL length');
  }
  const trimmed = rawUrl.trim();
  const match = /^(https?):\/\/([^/?#@]+)(\/?)$/i.exec(trimmed);
  if (!match) {
    throw new Error(
      'Relay URL must be a plain https:// origin without credentials, path, or query',
    );
  }
  const protocol = match[1]!.toLowerCase() + ':';
  const authority = match[2]!;
  let hostname: string;
  let portStr = '';
  if (authority.startsWith('[')) {
    const endBracket = authority.indexOf(']');
    if (endBracket === -1) throw new Error('Invalid IPv6 host in relay URL');
    hostname = authority.slice(0, endBracket + 1).toLowerCase();
    const rest = authority.slice(endBracket + 1);
    if (rest) {
      if (!/^:[0-9]{1,5}$/.test(rest)) throw new Error('Invalid port in relay URL');
      portStr = rest.slice(1);
    }
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon !== -1) {
      hostname = authority.slice(0, colon).toLowerCase();
      portStr = authority.slice(colon + 1);
      if (!/^[0-9]{1,5}$/.test(portStr)) throw new Error('Invalid port in relay URL');
    } else {
      hostname = authority.toLowerCase();
    }
  }
  if (!hostname || /\s/.test(hostname)) throw new Error('Relay URL missing valid hostname');
  if (portStr) {
    const portNum = Number(portStr);
    if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error('Invalid relay URL port');
    }
  }

  if (protocol === 'http:') {
    if (!options.allowLoopbackHttp || !isLoopbackHost(hostname)) {
      throw new Error('Relay URL must use https://');
    }
  } else if (protocol !== 'https:') {
    throw new Error('Relay URL must use https://');
  }

  if (
    !options.allowPrivateHttps &&
    !options.allowLoopbackHttp &&
    isPrivateOrLoopbackHost(hostname)
  ) {
    throw new Error('Relay URL must not point to private or loopback address');
  }

  const defaultPort = protocol === 'https:' ? '443' : '80';
  const portPart = portStr && portStr !== defaultPort ? `:${portStr}` : '';
  return `${protocol}//${hostname}${portPart}`;
}

export function relayOriginToWsUrl(
  canonicalOrigin: string,
  path: '/relay/v1/host' | '/relay/v1/client',
): string {
  if (canonicalOrigin.startsWith('https://')) {
    return `wss://${canonicalOrigin.slice('https://'.length)}${path}`;
  }
  if (canonicalOrigin.startsWith('http://')) {
    return `ws://${canonicalOrigin.slice('http://'.length)}${path}`;
  }
  throw new Error('Invalid canonical relay origin');
}

export function assertStrongRoomSecret(secret: string): string {
  if (typeof secret !== 'string') throw new Error('Room secret is required');
  const trimmed = secret.trim();
  const bytes = utf8Bytes(trimmed);
  if (bytes.byteLength < RELAY_MIN_ROOM_SECRET_BYTES || bytes.byteLength > 256) {
    throw new Error(
      `Room secret must be between ${RELAY_MIN_ROOM_SECRET_BYTES} and 256 UTF-8 bytes`,
    );
  }
  // Reject trivial repeated-character low-entropy strings.
  const uniqueBytes = new Set(bytes);
  if (uniqueBytes.size < 6) {
    throw new Error('Room secret entropy is too low');
  }
  return trimmed;
}

export function formatRelayInviteUri(input: {
  relayUrl: string;
  roomSecret: string;
  accessToken?: string | undefined;
  allowLoopbackHttp?: boolean | undefined;
  allowPrivateHttps?: boolean | undefined;
}): string {
  const origin = canonicalRelayOrigin(input.relayUrl, {
    allowLoopbackHttp: input.allowLoopbackHttp,
    allowPrivateHttps: input.allowPrivateHttps,
  });
  const secret = assertStrongRoomSecret(input.roomSecret);
  const parts = [`relay=${encodeURIComponent(origin)}`, `room=${encodeURIComponent(secret)}`];
  if (input.accessToken?.trim()) {
    parts.push(`token=${encodeURIComponent(input.accessToken.trim())}`);
  }
  return `ahrelay://v1?${parts.join('&')}`;
}

export function parseRelayInviteUri(
  uri: string,
  options: {
    allowLoopbackHttp?: boolean | undefined;
    allowPrivateHttps?: boolean | undefined;
  } = {},
): RelayInviteConfig {
  if (typeof uri !== 'string' || !uri.startsWith('ahrelay://v1?')) {
    throw new Error('Invalid relay invite URI');
  }
  if (uri.length > 2048) throw new Error('Relay invite URI too large');
  const query = uri.slice('ahrelay://v1?'.length);
  const seen = new Map<string, string>();
  for (const part of query.split('&')) {
    if (!part) throw new Error('Empty relay invite URI parameter');
    const eq = part.indexOf('=');
    if (eq <= 0) throw new Error('Malformed relay invite URI parameter');
    const key = decodeURIComponent(part.slice(0, eq));
    const value = decodeURIComponent(part.slice(eq + 1));
    if (!['relay', 'room', 'token'].includes(key) || seen.has(key)) {
      throw new Error('Invalid relay invite URI parameter');
    }
    seen.set(key, value);
  }
  const relayRaw = seen.get('relay') ?? '';
  const roomRaw = seen.get('room') ?? '';
  const tokenRaw = seen.get('token');
  const relayUrl = canonicalRelayOrigin(relayRaw, options);
  const roomSecret = assertStrongRoomSecret(roomRaw);
  if (tokenRaw !== undefined && (tokenRaw.length < 8 || tokenRaw.length > 512)) {
    throw new Error('Invalid relay access token length');
  }
  return {
    version: 1,
    relayUrl,
    roomSecret,
    ...(tokenRaw !== undefined ? { accessToken: tokenRaw } : {}),
  };
}

export function encodeRelayTargetBytes(target: RelayMachineTarget): Uint8Array {
  return encodeTlv(target.agentId, target.hostId, target.workspaceId, target.runtimeId);
}

export function encodeCanonicalCaps(caps: readonly string[]): Uint8Array {
  const unique = [...new Set(caps)];
  unique.sort((a, b) => {
    const ab = utf8Bytes(a);
    const bb = utf8Bytes(b);
    const len = Math.min(ab.byteLength, bb.byteLength);
    for (let i = 0; i < len; i++) {
      if (ab[i]! !== bb[i]!) return ab[i]! - bb[i]!;
    }
    return ab.byteLength - bb.byteLength;
  });
  return encodeTlv(uint32be(unique.length), ...unique);
}

export function buildRoomIdInput(canonicalOrigin: string, roomAdmitPub32: Uint8Array): Uint8Array {
  if (roomAdmitPub32.byteLength !== 32) throw new Error('roomAdmitPub must be 32 bytes');
  return encodeTlv('agent-hub-relay-room-id-v1', canonicalOrigin, roomAdmitPub32);
}

export function buildRoomAdmitSignInput(params: {
  challenge32: Uint8Array;
  wsConnId16: Uint8Array;
  canonicalOrigin: string;
  roomId: string;
  role: RelayRole;
  timestampMs: number;
}): Uint8Array {
  if (params.challenge32.byteLength !== 32) throw new Error('challenge must be 32 bytes');
  if (params.wsConnId16.byteLength !== 16) throw new Error('wsConnId must be 16 bytes');
  return encodeTlv(
    'agent-hub-relay-admit-v1',
    params.challenge32,
    params.wsConnId16,
    params.canonicalOrigin,
    params.roomId,
    params.role,
    uint64be(params.timestampMs),
  );
}

export function buildHostRegisterSignInput(params: {
  challenge32: Uint8Array;
  wsConnId16: Uint8Array;
  canonicalOrigin: string;
  roomId: string;
  target: RelayMachineTarget;
  timestampMs: number;
}): Uint8Array {
  if (params.challenge32.byteLength !== 32) throw new Error('challenge must be 32 bytes');
  if (params.wsConnId16.byteLength !== 16) throw new Error('wsConnId must be 16 bytes');
  return encodeTlv(
    'agent-hub-relay-host-register-v1',
    params.challenge32,
    params.wsConnId16,
    params.canonicalOrigin,
    params.roomId,
    encodeRelayTargetBytes(params.target),
    uint64be(params.timestampMs),
  );
}

export function buildTunnelTranscript(params: {
  canonicalOrigin: string;
  roomId: string;
  target: RelayMachineTarget;
  relayTunnelId16: Uint8Array;
  clientEphPub32: Uint8Array;
  clientNonce16: Uint8Array;
  hostEphPub32: Uint8Array;
  hostNonce16: Uint8Array;
  hostCertFingerprintHex: string;
  clientCaps: readonly string[];
  hostCaps: readonly string[];
}): Uint8Array {
  if (params.relayTunnelId16.byteLength !== 16) throw new Error('relayTunnelId must be 16 bytes');
  if (params.clientEphPub32.byteLength !== 32) throw new Error('clientEphPub must be 32 bytes');
  if (params.clientNonce16.byteLength !== 16) throw new Error('clientNonce must be 16 bytes');
  if (params.hostEphPub32.byteLength !== 32) throw new Error('hostEphPub must be 32 bytes');
  if (params.hostNonce16.byteLength !== 16) throw new Error('hostNonce must be 16 bytes');
  return encodeTlv(
    'agent-hub-relay-e2ee-v1',
    params.canonicalOrigin,
    params.roomId,
    encodeRelayTargetBytes(params.target),
    params.relayTunnelId16,
    params.clientEphPub32,
    params.clientNonce16,
    params.hostEphPub32,
    params.hostNonce16,
    fingerprintHexToBytes(params.hostCertFingerprintHex),
    encodeCanonicalCaps(params.clientCaps),
    encodeCanonicalCaps(params.hostCaps),
  );
}

export function buildOuterFrameAad(params: {
  version?: number;
  relayTunnelId16: Uint8Array;
  direction: RelayDirection;
  seq: number | bigint;
  flags?: number;
}): Uint8Array {
  const version = params.version ?? RELAY_PROTOCOL_VERSION;
  const flags = params.flags ?? 0;
  if (version !== RELAY_PROTOCOL_VERSION) throw new Error('Unsupported outer frame version');
  if (params.relayTunnelId16.byteLength !== 16) throw new Error('relayTunnelId must be 16 bytes');
  if (flags < 0 || flags > 0xff) throw new Error('Invalid outer frame flags');
  const seqBig = typeof params.seq === 'bigint' ? params.seq : BigInt(params.seq);
  if (seqBig < 1n) throw new Error('Outer frame seq must be >= 1');
  const aad = new Uint8Array(RELAY_OUTER_AAD_BYTES);
  aad[0] = version;
  aad.set(params.relayTunnelId16, 1);
  aad[17] = params.direction === 'c2h' ? 0x01 : 0x02;
  aad.set(uint64be(seqBig), 18);
  aad[26] = flags;
  return aad;
}

export interface UnpackedOuterEncryptedFrame {
  version: number;
  relayTunnelId16: Uint8Array;
  direction: RelayDirection;
  seq: bigint;
  flags: number;
  aad27: Uint8Array;
  ciphertext: Uint8Array;
  authTag16: Uint8Array;
}

export function packOuterEncryptedFrame(
  aad27: Uint8Array,
  ciphertext: Uint8Array,
  authTag16: Uint8Array,
): Uint8Array {
  if (aad27.byteLength !== RELAY_OUTER_AAD_BYTES) throw new Error('AAD must be 27 bytes');
  if (authTag16.byteLength !== RELAY_GCM_TAG_BYTES) throw new Error('Auth tag must be 16 bytes');
  return concatBytes(aad27, ciphertext, authTag16);
}

export function unpackOuterEncryptedFrame(packet: Uint8Array): UnpackedOuterEncryptedFrame {
  if (packet.byteLength < RELAY_OUTER_AAD_BYTES + RELAY_GCM_TAG_BYTES) {
    throw new Error('Outer encrypted frame too short');
  }
  const aad27 = packet.subarray(0, RELAY_OUTER_AAD_BYTES);
  const version = aad27[0]!;
  if (version !== RELAY_PROTOCOL_VERSION) {
    throw new Error(`Unsupported outer frame version: ${version}`);
  }
  const dirByte = aad27[17]!;
  if (dirByte !== 0x01 && dirByte !== 0x02) {
    throw new Error(`Invalid outer frame direction: ${dirByte}`);
  }
  const seq = new DataView(aad27.buffer, aad27.byteOffset + 18, 8).getBigUint64(0, false);
  if (seq < 1n) throw new Error('Outer frame seq must be >= 1');
  const authTagStart = packet.byteLength - RELAY_GCM_TAG_BYTES;
  return {
    version,
    relayTunnelId16: aad27.subarray(1, 17),
    direction: dirByte === 0x01 ? 'c2h' : 'h2c',
    seq,
    flags: aad27[26]!,
    aad27,
    ciphertext: packet.subarray(RELAY_OUTER_AAD_BYTES, authTagStart),
    authTag16: packet.subarray(authTagStart),
  };
}

export interface RelayInnerFrame {
  frameType: RelayInnerFrameType;
  flags: number;
  streamId: number;
  payload: Uint8Array;
}

const VALID_FRAME_TYPES = new Set<number>(Object.values(RELAY_INNER_FRAME_TYPE));

export function encodeInnerFrame(frame: RelayInnerFrame): Uint8Array {
  if (!VALID_FRAME_TYPES.has(frame.frameType)) {
    throw new Error(`Invalid inner frame type: ${frame.frameType}`);
  }
  if (frame.flags < 0 || frame.flags > 0xff) throw new Error('Invalid inner frame flags');
  if (!Number.isSafeInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffff_ffff) {
    throw new Error('Invalid streamId');
  }
  if (frame.payload.byteLength > RELAY_MAX_INNER_PAYLOAD_BYTES) {
    throw new Error('Inner frame exceeds 64 KiB limit');
  }
  const out = new Uint8Array(RELAY_FRAME_HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = frame.frameType;
  out[1] = frame.flags;
  view.setUint32(2, frame.streamId, false);
  view.setUint32(6, frame.payload.byteLength, false);
  out.set(frame.payload, RELAY_FRAME_HEADER_BYTES);
  return out;
}

export function decodeInnerFrame(bytes: Uint8Array): RelayInnerFrame {
  if (
    bytes.byteLength < RELAY_FRAME_HEADER_BYTES ||
    bytes.byteLength > RELAY_MAX_INNER_FRAME_BYTES
  ) {
    throw new Error('Invalid inner frame size');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frameType = bytes[0]!;
  if (!VALID_FRAME_TYPES.has(frameType)) {
    throw new Error(`Unknown inner frame type: ${frameType}`);
  }
  const flags = bytes[1]!;
  const streamId = view.getUint32(2, false);
  const payloadLen = view.getUint32(6, false);
  if (RELAY_FRAME_HEADER_BYTES + payloadLen !== bytes.byteLength) {
    throw new Error('Inner frame payload length mismatch');
  }
  return {
    frameType: frameType as RelayInnerFrameType,
    flags,
    streamId,
    payload: bytes.subarray(RELAY_FRAME_HEADER_BYTES),
  };
}

export function isRelayDataFrame(frameType: RelayInnerFrameType): boolean {
  return (
    frameType === RELAY_INNER_FRAME_TYPE.HTTP_REQ_BODY ||
    frameType === RELAY_INNER_FRAME_TYPE.HTTP_RES_BODY
  );
}

/** Shared exact Method + Canonical Path route allowlist (100 authenticated + 2 unauthenticated, plus controlled event-subscription item paths). */
export const RELAY_UNAUTHENTICATED_ROUTES = new Set<string>([
  'GET /relay-host',
  'POST /connection/claim',
]);

export const RELAY_HYBRID_TOPOLOGY_ROUTES = new Set<string>([
  'GET /v1/connection-routes',
  'GET /v1/discovery/peers',
  'GET /v1/discovery/networks',
]);

export const RELAY_FORBIDDEN_MANAGEMENT_ROUTES = new Set<string>([
  'GET /v1/private-connections/status',
  'POST /v1/private-connections/revoke',
]);

export const RELAY_AUTHENTICATED_ROUTES = new Set<string>([
  // Health & bootstrap (5)
  'GET /healthz',
  'GET /v1/workspace',
  'GET /v1/models',
  'GET /v1/usage',
  'GET /v1/receipts',
  // Workspace & projects (6)
  'GET /v1/workspace-management',
  'POST /v1/workspace-management',
  'GET /v1/projects/creations',
  'POST /v1/projects',
  'GET /v1/project-git',
  'GET /v1/project-git/files',
  // Codex threads, history, events & control (18)
  'GET /v1/history',
  'GET /v1/events',
  'GET /v1/subagents/history',
  'GET /v1/threads/search-history',
  'POST /v1/threads',
  'GET /v1/threads/actions',
  'POST /v1/threads/actions',
  'POST /v1/threads/read',
  'GET /v1/threads/fork-options',
  'GET /v1/threads/fork',
  'POST /v1/threads/fork',
  'GET /v1/threads/next-turn-suggestion',
  'POST /v1/replies',
  'GET /v1/replies/status',
  'POST /v1/stop',
  'POST /v1/queue/cancel',
  'POST /v1/queue/execute',
  'POST /v1/approvals',
  // Desktop creations & open (11)
  'POST /v1/desktop/open',
  'GET /v1/desktop/open-status',
  'POST /v1/desktop/creations',
  'GET /v1/desktop/creations',
  'POST /v1/desktop/creations/submit',
  'POST /v1/desktop/creations/detach',
  'GET /v1/desktop/creation-status',
  'GET /v1/desktop/creation-receipts',
  'POST /v1/desktop/creation-attachments',
  'GET /v1/desktop/suggestion-observations',
  'GET /v1/desktop/composer-suggestion',
  // Codex attachments (7)
  'GET /v1/attachments',
  'HEAD /v1/attachments',
  'POST /v1/attachments',
  'GET /v1/attachments/resolve',
  'DELETE /v1/attachments/resolve',
  'GET /v1/attachments/resolve-link',
  'GET /v1/attachments/resolve-document-link',
  // Uploads, file transfers, voice & notifications (22)
  'GET /v1/uploads/capabilities',
  'POST /v1/uploads',
  'GET /v1/uploads',
  'POST /v1/uploads/chunk',
  'POST /v1/uploads/complete',
  'POST /v1/uploads/cancel',
  'GET /v1/file-transfers',
  'POST /v1/file-transfers',
  'POST /v1/file-transfers/content',
  'GET /v1/voice/readiness',
  'POST /v1/voice/transcriptions',
  'GET /v1/voice/transcriptions',
  'POST /v1/voice/transcriptions/audio',
  'POST /v1/notifications/register',
  'POST /v1/notifications/unregister',
  'POST /v1/notifications/preferences',
  'GET /v1/notifications/status',
  'GET /v1/notifications/events',
  'GET /v1/notifications/recovery-v2/capabilities',
  'GET /v1/notifications/recovery-v2/feed',
  'GET /v1/notifications/recovery-v2/operations',
  'POST /v1/notifications/recovery-v2/operations',
  // Antigravity exact routes (18)
  'GET /v1/antigravity',
  'POST /v1/antigravity',
  'GET /v1/antigravity/conversations',
  'GET /v1/antigravity/history',
  'GET /v1/antigravity/search-history',
  'GET /v1/antigravity/subagents/history',
  'GET /v1/antigravity/events',
  'GET /v1/antigravity/threads',
  'POST /v1/antigravity/threads',
  'GET /v1/antigravity/actions',
  'POST /v1/antigravity/actions',
  'GET /v1/antigravity/approvals',
  'POST /v1/antigravity/approvals',
  'GET /v1/antigravity/models',
  'POST /v1/antigravity/read',
  'GET /v1/antigravity/attachments',
  'POST /v1/antigravity/attachments',
  'GET /v1/antigravity/attachments/resolve',
  'GET /v1/antigravity/attachments/resolve-link',
  'GET /v1/antigravity/attachments/resolve-document-link',
  // Reciprocal bidirectional pairing routes (2)
  'POST /v1/private-connections/reciprocal/prepare',
  'POST /v1/private-connections/reciprocal/complete',
  // Hybrid topology routes (3)
  'GET /v1/connection-routes',
  'GET /v1/discovery/peers',
  'GET /v1/discovery/networks',
  // Attention stream & event subscriptions (6 exact + controlled :ruleId subpaths)
  'GET /v1/attention',
  'GET /v1/attention/events',
  'GET /v1/event-subscriptions',
  'POST /v1/event-subscriptions',
  'GET /v1/event-subscriptions/deliveries',
  'GET /v1/event-subscriptions/targets',
]);

const RELAY_EVENT_SUBSCRIPTION_GET_RE =
  /^\/v1\/event-subscriptions\/[a-zA-Z0-9_-]{4,64}(?:\/deliveries)?$/;
const RELAY_EVENT_SUBSCRIPTION_POST_RE =
  /^\/v1\/event-subscriptions\/[a-zA-Z0-9_-]{4,64}\/(?:update|delete|enable|disable|test)$/;

export interface RelayRouteBodyPolicy {
  /** null means streaming limit governed by manifest & Host catalog.maxFileBytes */
  maxDecompressedBytes: number | null;
  allowCompression: boolean;
}

const DEFAULT_JSON_POST_LIMIT = 150_000;
const ANTIGRAVITY_JSON_POST_LIMIT = 16_384;
const ATTACHMENT_BINARY_LIMIT = 20 * 1024 * 1024;
const VOICE_AUDIO_LIMIT = 12 * 1024 * 1024;
const UPLOAD_CHUNK_LIMIT = 256 * 1024;

export function relayRouteRequestBodyPolicy(
  method: string,
  canonicalPath: string,
): RelayRouteBodyPolicy {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'DELETE') {
    return { maxDecompressedBytes: 0, allowCompression: false };
  }
  const key = `${m} ${canonicalPath}`;
  if (key === 'POST /connection/claim') {
    return { maxDecompressedBytes: 8192, allowCompression: false };
  }
  if (key === 'POST /v1/private-connections/reciprocal/prepare') {
    return { maxDecompressedBytes: 4096, allowCompression: false };
  }
  if (key === 'POST /v1/private-connections/reciprocal/complete') {
    return { maxDecompressedBytes: 24_576, allowCompression: false };
  }
  if (key === 'POST /v1/uploads') {
    return { maxDecompressedBytes: 8192, allowCompression: true };
  }
  if (key === 'POST /v1/uploads/chunk') {
    return { maxDecompressedBytes: UPLOAD_CHUNK_LIMIT, allowCompression: false };
  }
  if (key === 'POST /v1/file-transfers/content') {
    return { maxDecompressedBytes: null, allowCompression: false };
  }
  if (key === 'POST /v1/voice/transcriptions/audio') {
    return { maxDecompressedBytes: VOICE_AUDIO_LIMIT, allowCompression: false };
  }
  if (
    key === 'POST /v1/attachments' ||
    key === 'POST /v1/desktop/creation-attachments' ||
    key === 'POST /v1/antigravity/attachments'
  ) {
    return { maxDecompressedBytes: ATTACHMENT_BINARY_LIMIT, allowCompression: false };
  }
  if (
    key === 'POST /v1/antigravity' ||
    key === 'POST /v1/antigravity/threads' ||
    key === 'POST /v1/antigravity/actions' ||
    key === 'POST /v1/antigravity/approvals' ||
    key === 'POST /v1/antigravity/read'
  ) {
    return { maxDecompressedBytes: ANTIGRAVITY_JSON_POST_LIMIT, allowCompression: true };
  }
  if (key === 'POST /v1/notifications/recovery-v2/operations') {
    return { maxDecompressedBytes: 300_000, allowCompression: true };
  }
  return { maxDecompressedBytes: DEFAULT_JSON_POST_LIMIT, allowCompression: true };
}

export function normalizeCanonicalPath(rawPathWithQuery: string): {
  canonicalPath: string;
  search: string;
} {
  if (
    typeof rawPathWithQuery !== 'string' ||
    !rawPathWithQuery.startsWith('/') ||
    rawPathWithQuery.length > 8192
  ) {
    throw new Error('Invalid request path');
  }
  for (let i = 0; i < rawPathWithQuery.length; i++) {
    const c = rawPathWithQuery.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) throw new Error('Control character in path');
  }
  const qIndex = rawPathWithQuery.indexOf('?');
  const pathname = qIndex === -1 ? rawPathWithQuery : rawPathWithQuery.slice(0, qIndex);
  const search = qIndex === -1 ? '' : rawPathWithQuery.slice(qIndex);
  if (pathname.includes('//') || pathname.includes('\\')) {
    throw new Error('Non-canonical path');
  }
  const segments = pathname.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') throw new Error('Dot-segment not allowed in path');
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    throw new Error('Invalid percent-encoding in path');
  }
  if (
    decodedPath !== pathname &&
    (decodedPath.includes('..') || decodedPath.includes('//') || decodedPath.includes('\\'))
  ) {
    throw new Error('Encoded path traversal rejected');
  }
  return { canonicalPath: pathname, search };
}

export type RelayRouteDecision =
  | { allowed: true; bodyPolicy: RelayRouteBodyPolicy }
  | { allowed: false; status: number; code: string; message: string };

export function classifyRelayRoute(
  method: string,
  canonicalPath: string,
  context: {
    authenticated: boolean;
    transport: 'relay' | 'p2p';
    networkMode: NetworkMode;
  },
): RelayRouteDecision {
  const m = method.toUpperCase();
  const key = `${m} ${canonicalPath}`;

  if (canonicalPath === '/host' || canonicalPath === '/discovery/peers') {
    return {
      allowed: false,
      status: 404,
      code: 'NOT_FOUND',
      message: 'Route unavailable over relay',
    };
  }
  if (RELAY_FORBIDDEN_MANAGEMENT_ROUTES.has(key)) {
    return {
      allowed: false,
      status: 403,
      code: 'RELAY_MANAGEMENT_FORBIDDEN',
      message: 'Private connection management routes are forbidden over relay',
    };
  }
  if (canonicalPath.startsWith('/v1/dev-previews')) {
    return {
      allowed: false,
      status: 403,
      code: 'DEV_PREVIEW_FORBIDDEN_OVER_RELAY',
      message: 'Dev previews are not enabled over relay',
    };
  }

  if (!context.authenticated) {
    if (context.transport === 'p2p') {
      return {
        allowed: false,
        status: 403,
        code: 'P2P_AUTH_REQUIRED',
        message: 'P2P requires authenticated tunnel',
      };
    }
    if (RELAY_UNAUTHENTICATED_ROUTES.has(key)) {
      return { allowed: true, bodyPolicy: relayRouteRequestBodyPolicy(m, canonicalPath) };
    }
    return {
      allowed: false,
      status: 401,
      code: 'TUNNEL_AUTH_REQUIRED',
      message: 'Tunnel authentication required',
    };
  }

  if (RELAY_HYBRID_TOPOLOGY_ROUTES.has(key) && context.networkMode === 'relay') {
    return {
      allowed: false,
      status: 403,
      code: 'RELAY_TOPOLOGY_DISABLED',
      message: 'Direct topology routes are disabled in pure relay mode',
    };
  }

  if (
    RELAY_AUTHENTICATED_ROUTES.has(key) ||
    (m === 'GET' && RELAY_EVENT_SUBSCRIPTION_GET_RE.test(canonicalPath)) ||
    (m === 'POST' && RELAY_EVENT_SUBSCRIPTION_POST_RE.test(canonicalPath))
  ) {
    return { allowed: true, bodyPolicy: relayRouteRequestBodyPolicy(m, canonicalPath) };
  }

  return { allowed: false, status: 404, code: 'ROUTE_NOT_ALLOWED', message: 'Route not allowed' };
}

export function stripRelayMachineTarget(target: RuntimeTarget): RelayMachineTarget {
  return {
    agentId: target.agentId,
    hostId: target.hostId,
    workspaceId: target.workspaceId,
    runtimeId: target.runtimeId,
  };
}

export function parseRelayMachineTarget(value: unknown): RelayMachineTarget {
  const row = notificationObject(value, ['agentId', 'hostId', 'workspaceId', 'runtimeId']);
  const parsed = parseNotificationTarget({
    agentId: row.agentId,
    hostId: row.hostId,
    workspaceId: row.workspaceId,
    runtimeId: row.runtimeId,
  });
  return stripRelayMachineTarget(parsed);
}

export function parseRelayHostPresence(value: unknown): RelayHostPresence {
  const row = notificationObject(value, [
    'hostId',
    'target',
    'displayName',
    'platform',
    'fingerprint',
    'supportsAntigravity',
    'protocolVersion',
    'connectionEpoch',
    'onlineSince',
  ]);
  const target = parseRelayMachineTarget(row.target);
  if (typeof row.hostId !== 'string' || row.hostId !== target.hostId) {
    throw new Error('Presence hostId mismatch');
  }
  if (
    typeof row.displayName !== 'string' ||
    !row.displayName.trim() ||
    utf8Bytes(row.displayName).byteLength > RELAY_MAX_DISPLAY_NAME_BYTES
  ) {
    throw new Error('Invalid presence displayName');
  }
  if (
    row.platform !== 'darwin' &&
    row.platform !== 'win32' &&
    row.platform !== 'linux' &&
    row.platform !== 'unknown'
  ) {
    throw new Error('Invalid presence platform');
  }
  if (typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint)) {
    throw new Error('Invalid presence fingerprint');
  }
  if (typeof row.supportsAntigravity !== 'boolean') {
    throw new Error('Invalid supportsAntigravity');
  }
  if (row.protocolVersion !== RELAY_PROTOCOL_VERSION) {
    throw new Error('Unsupported relay protocolVersion');
  }
  if (
    typeof row.connectionEpoch !== 'number' ||
    !Number.isSafeInteger(row.connectionEpoch) ||
    row.connectionEpoch < 1
  ) {
    throw new Error('Invalid connectionEpoch');
  }
  if (typeof row.onlineSince !== 'string' || !Number.isFinite(Date.parse(row.onlineSince))) {
    throw new Error('Invalid onlineSince');
  }
  return {
    hostId: row.hostId,
    target,
    displayName: row.displayName,
    platform: row.platform,
    fingerprint: row.fingerprint,
    supportsAntigravity: row.supportsAntigravity,
    protocolVersion: RELAY_PROTOCOL_VERSION,
    connectionEpoch: row.connectionEpoch,
    onlineSince: row.onlineSince,
  };
}

export function parseRelayHostDescriptor(value: unknown): RelayHostDescriptor {
  const row = notificationObject(value, [
    'version',
    'agentId',
    'name',
    'platform',
    'target',
    'fingerprint',
    'connectionMode',
    'supportsAntigravity',
  ]);
  const target = parseRelayMachineTarget(row.target);
  if (row.version !== 1 || row.agentId !== 'codex' || row.connectionMode !== 'host-key') {
    throw new Error('Invalid relay host descriptor');
  }
  if (
    typeof row.name !== 'string' ||
    !row.name.trim() ||
    utf8Bytes(row.name).byteLength > RELAY_MAX_DISPLAY_NAME_BYTES
  ) {
    throw new Error('Invalid relay host descriptor name');
  }
  if (
    row.platform !== 'darwin' &&
    row.platform !== 'win32' &&
    row.platform !== 'linux' &&
    row.platform !== 'unknown'
  ) {
    throw new Error('Invalid relay host descriptor platform');
  }
  if (typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint)) {
    throw new Error('Invalid relay host descriptor fingerprint');
  }
  if (typeof row.supportsAntigravity !== 'boolean') {
    throw new Error('Invalid relay host descriptor supportsAntigravity');
  }
  return {
    version: 1,
    agentId: 'codex',
    name: row.name,
    platform: row.platform,
    target,
    fingerprint: row.fingerprint,
    connectionMode: 'host-key',
    supportsAntigravity: row.supportsAntigravity,
  };
}
