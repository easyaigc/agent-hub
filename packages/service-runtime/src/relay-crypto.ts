import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  X509Certificate,
  constants as cryptoConstants,
  type KeyObject,
} from 'node:crypto';
import {
  assertStrongRoomSecret,
  buildHostRegisterSignInput,
  buildOuterFrameAad,
  buildRoomAdmitSignInput,
  buildRoomIdInput,
  buildTunnelTranscript,
  decodeInnerFrame,
  encodeInnerFrame,
  encodeTlv,
  packOuterEncryptedFrame,
  RELAY_MAX_TUNNEL_SEQ,
  RELAY_PROTOCOL_VERSION,
  RELAY_TIMESTAMP_SKEW_MS,
  uint64be,
  unpackOuterEncryptedFrame,
  utf8Bytes,
  type RelayDirection,
  type RelayInnerFrame,
  type RelayMachineTarget,
  type RelayRole,
} from '@codex-manage/protocol';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export interface DerivedRelayRoomKeys {
  roomAdmitPrivKey: KeyObject;
  roomAdmitPub32: Buffer;
  roomId: string;
  roomE2eePsk32: Buffer;
}

export function sha256Bytes(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

export function computeRoomIdFromPublicKey(
  canonicalOrigin: string,
  roomAdmitPub32: Uint8Array,
): string {
  const input = buildRoomIdInput(canonicalOrigin, roomAdmitPub32);
  return sha256Bytes(input).toString('base64url');
}

export function deriveRelayRoomKeys(
  roomSecret: string,
  canonicalOrigin: string,
): DerivedRelayRoomKeys {
  const validatedSecret = assertStrongRoomSecret(roomSecret);
  const secretBytes = Buffer.from(validatedSecret, 'utf8');
  const seed = Buffer.from(
    hkdfSync(
      'sha256',
      secretBytes,
      Buffer.from(canonicalOrigin, 'utf8'),
      Buffer.from('agent-hub-relay-room-admit-ed25519-v1', 'utf8'),
      32,
    ),
  );
  const roomAdmitPrivKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubSpki = createPublicKey(roomAdmitPrivKey).export({
    format: 'der',
    type: 'spki',
  }) as Buffer;
  const roomAdmitPub32 = Buffer.from(pubSpki.subarray(-32));
  const roomId = computeRoomIdFromPublicKey(canonicalOrigin, roomAdmitPub32);
  const roomE2eePsk32 = Buffer.from(
    hkdfSync(
      'sha256',
      secretBytes,
      Buffer.from(roomId, 'utf8'),
      Buffer.from('agent-hub-relay-room-e2ee-psk-v1', 'utf8'),
      32,
    ),
  );
  return {
    roomAdmitPrivKey,
    roomAdmitPub32,
    roomId,
    roomE2eePsk32,
  };
}

export function generateStrongRoomSecret(): string {
  return randomBytes(24).toString('base64url');
}

export function signRoomAdmission(
  roomAdmitPrivKey: KeyObject,
  params: {
    challenge32: Uint8Array;
    wsConnId16: Uint8Array;
    canonicalOrigin: string;
    roomId: string;
    role: RelayRole;
    timestampMs: number;
  },
): Buffer {
  const msg = buildRoomAdmitSignInput(params);
  return cryptoSign(null, Buffer.from(msg), roomAdmitPrivKey);
}

export function verifyRoomAdmission(params: {
  roomAdmitPub32: Uint8Array;
  challenge32: Uint8Array;
  wsConnId16: Uint8Array;
  canonicalOrigin: string;
  roomId: string;
  fixedRole: RelayRole;
  timestampMs: number;
  signature64: Uint8Array;
  nowMs?: number;
}): { ok: true } | { ok: false; reason: string } {
  if (params.roomAdmitPub32.byteLength !== 32) {
    return { ok: false, reason: 'INVALID_ROOM_PUBLIC_KEY' };
  }
  if (params.signature64.byteLength !== 64) {
    return { ok: false, reason: 'INVALID_ROOM_SIGNATURE_LENGTH' };
  }
  const now = params.nowMs ?? Date.now();
  if (
    !Number.isSafeInteger(params.timestampMs) ||
    Math.abs(now - params.timestampMs) > RELAY_TIMESTAMP_SKEW_MS
  ) {
    return { ok: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
  }
  const expectedRoomId = computeRoomIdFromPublicKey(params.canonicalOrigin, params.roomAdmitPub32);
  if (expectedRoomId !== params.roomId) {
    return { ok: false, reason: 'ROOM_ID_ANCHOR_MISMATCH' };
  }
  const pubKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(params.roomAdmitPub32)]),
    format: 'der',
    type: 'spki',
  });
  const msg = buildRoomAdmitSignInput({
    challenge32: params.challenge32,
    wsConnId16: params.wsConnId16,
    canonicalOrigin: params.canonicalOrigin,
    roomId: params.roomId,
    role: params.fixedRole,
    timestampMs: params.timestampMs,
  });
  const valid = cryptoVerify(null, Buffer.from(msg), pubKey, Buffer.from(params.signature64));
  return valid ? { ok: true } : { ok: false, reason: 'ROOM_SIGNATURE_INVALID' };
}

/** Computes lowercase 64-char SHA-256 of leaf X.509 DER bytes (NEVER hashes PEM text). */
export function extractLeafCertificateFingerprintHex(certPem: string | Buffer): string {
  const x509 = new X509Certificate(certPem);
  return createHash('sha256').update(x509.raw).digest('hex');
}

function assertSupportedHostKeyType(key: KeyObject): 'rsa' | 'ec-p256' {
  if (key.asymmetricKeyType === 'rsa') {
    const modulusLength = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (modulusLength < 2048) {
      throw new Error(`Unsupported weak RSA key (${modulusLength} bits; >= 2048 required)`);
    }
    return 'rsa';
  }
  if (key.asymmetricKeyType === 'ec') {
    const namedCurve = key.asymmetricKeyDetails?.namedCurve;
    if (namedCurve !== 'prime256v1' && namedCurve !== 'P-256') {
      throw new Error(`Unsupported EC curve (${namedCurve ?? 'unknown'}; P-256 required)`);
    }
    return 'ec-p256';
  }
  throw new Error(`Unsupported Host certificate key type: ${key.asymmetricKeyType ?? 'unknown'}`);
}

/** Single-pass signature: RSASSA-PSS (SHA-256, MGF1-SHA256, salt=32) or ECDSA-P256-SHA256 (P1363 64B). */
export function signWithHostPrivateKey(
  privateKeyPem: string | Buffer,
  payloadBytes: Uint8Array,
): Buffer {
  const key = createPrivateKey(privateKeyPem);
  const kind = assertSupportedHostKeyType(key);
  if (kind === 'rsa') {
    return cryptoSign('sha256', Buffer.from(payloadBytes), {
      key,
      padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
      saltLength: 32,
    });
  }
  return cryptoSign('sha256', Buffer.from(payloadBytes), {
    key,
    dsaEncoding: 'ieee-p1363',
  });
}

export function verifyWithHostCertPem(
  certPem: string | Buffer,
  payloadBytes: Uint8Array,
  signatureBytes: Uint8Array,
): { ok: true; fingerprint: string } | { ok: false; error: string } {
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(certPem);
  } catch {
    return { ok: false, error: 'INVALID_CERTIFICATE' };
  }
  const fingerprint = createHash('sha256').update(x509.raw).digest('hex');
  let kind: 'rsa' | 'ec-p256';
  try {
    kind = assertSupportedHostKeyType(x509.publicKey);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'UNSUPPORTED_CERT_KEY' };
  }
  try {
    const ok =
      kind === 'rsa'
        ? cryptoVerify(
            'sha256',
            Buffer.from(payloadBytes),
            {
              key: x509.publicKey,
              padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
              saltLength: 32,
            },
            Buffer.from(signatureBytes),
          )
        : signatureBytes.byteLength === 64 &&
          cryptoVerify(
            'sha256',
            Buffer.from(payloadBytes),
            {
              key: x509.publicKey,
              dsaEncoding: 'ieee-p1363',
            },
            Buffer.from(signatureBytes),
          );
    return ok ? { ok: true, fingerprint } : { ok: false, error: 'HOST_SIGNATURE_INVALID' };
  } catch {
    return { ok: false, error: 'HOST_SIGNATURE_VERIFY_ERROR' };
  }
}

export function signHostRegistration(
  privateKeyPem: string | Buffer,
  params: {
    challenge32: Uint8Array;
    wsConnId16: Uint8Array;
    canonicalOrigin: string;
    roomId: string;
    target: RelayMachineTarget;
    timestampMs: number;
  },
): Buffer {
  return signWithHostPrivateKey(privateKeyPem, buildHostRegisterSignInput(params));
}

export function verifyHostRegistration(params: {
  certPem: string;
  challenge32: Uint8Array;
  wsConnId16: Uint8Array;
  canonicalOrigin: string;
  roomId: string;
  target: RelayMachineTarget;
  timestampMs: number;
  identityProof: Uint8Array;
}): { ok: true; fingerprint: string } | { ok: false; error: string } {
  return verifyWithHostCertPem(
    params.certPem,
    buildHostRegisterSignInput(params),
    params.identityProof,
  );
}

export interface EphemeralX25519Pair {
  privateKey: KeyObject;
  publicKey32: Buffer;
}

export function generateEphemeralX25519(): EphemeralX25519Pair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    privateKey,
    publicKey32: Buffer.from(spki.subarray(-32)),
  };
}

export function computeX25519SharedSecret(
  localPrivateKey: KeyObject,
  localPublicKey32: Uint8Array,
  peerPublicKey32: Uint8Array,
): Buffer {
  if (peerPublicKey32.byteLength !== 32 || localPublicKey32.byteLength !== 32) {
    throw new Error('X25519 public key must be 32 bytes');
  }
  if (timingSafeEqual(Buffer.from(localPublicKey32), Buffer.from(peerPublicKey32))) {
    throw new Error('Peer X25519 ephemeral key must differ from local key');
  }
  const peerKey = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(peerPublicKey32)]),
    format: 'der',
    type: 'spki',
  });
  const shared = diffieHellman({ privateKey: localPrivateKey, publicKey: peerKey });
  // Reject RFC 7748 low-order all-zero shared secret.
  let nonZero = 0;
  for (let i = 0; i < shared.byteLength; i++) nonZero |= shared[i]!;
  if (nonZero === 0) {
    throw new Error('Invalid all-zero X25519 shared secret');
  }
  return shared;
}

export interface DerivedTunnelKeys {
  transcript: Uint8Array;
  transcriptHash32: Buffer;
  prk32: Buffer;
  c2hKey32: Buffer;
  c2hIv12: Buffer;
  h2cKey32: Buffer;
  h2cIv12: Buffer;
  hostFinished32: Buffer;
  clientFinished32: Buffer;
}

export function deriveRelayTunnelKeys(params: {
  canonicalOrigin: string;
  roomId: string;
  roomE2eePsk32: Uint8Array;
  target: RelayMachineTarget;
  relayTunnelId16: Uint8Array;
  clientEphPub32: Uint8Array;
  clientNonce16: Uint8Array;
  hostEphPub32: Uint8Array;
  hostNonce16: Uint8Array;
  hostCertFingerprintHex: string;
  clientCaps: readonly string[];
  hostCaps: readonly string[];
  x25519SharedSecret32: Uint8Array;
}): DerivedTunnelKeys {
  const transcript = buildTunnelTranscript({
    canonicalOrigin: params.canonicalOrigin,
    roomId: params.roomId,
    target: params.target,
    relayTunnelId16: params.relayTunnelId16,
    clientEphPub32: params.clientEphPub32,
    clientNonce16: params.clientNonce16,
    hostEphPub32: params.hostEphPub32,
    hostNonce16: params.hostNonce16,
    hostCertFingerprintHex: params.hostCertFingerprintHex,
    clientCaps: params.clientCaps,
    hostCaps: params.hostCaps,
  });
  const transcriptHash32 = sha256Bytes(transcript);
  const salt = sha256Bytes(encodeTlv(params.relayTunnelId16, params.roomE2eePsk32));
  const prk32 = createHmac('sha256', salt).update(params.x25519SharedSecret32).digest();
  const expand = (label: string, len: number): Buffer =>
    Buffer.from(
      hkdfSync(
        'sha256',
        params.x25519SharedSecret32,
        salt,
        Buffer.from(encodeTlv(utf8Bytes(label), transcriptHash32)),
        len,
      ),
    );
  const c2hKey32 = expand('c2h-key-v1', 32);
  const c2hIv12 = expand('c2h-iv-v1', 12);
  const h2cKey32 = expand('h2c-key-v1', 32);
  const h2cIv12 = expand('h2c-iv-v1', 12);
  const c2hFinKey32 = expand('c2h-fin-v1', 32);
  const h2cFinKey32 = expand('h2c-fin-v1', 32);
  const hostFinished32 = createHmac('sha256', h2cFinKey32).update(transcriptHash32).digest();
  const clientFinished32 = createHmac('sha256', c2hFinKey32).update(transcriptHash32).digest();
  return {
    transcript,
    transcriptHash32,
    prk32,
    c2hKey32,
    c2hIv12,
    h2cKey32,
    h2cIv12,
    hostFinished32,
    clientFinished32,
  };
}

export function verifyMacEqual(expected: Uint8Array, actual: Uint8Array): boolean {
  if (expected.byteLength !== actual.byteLength) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function xorIvWithSeq(baseIv12: Uint8Array, seq: bigint): Buffer {
  const out = Buffer.from(baseIv12);
  const seqBytes = uint64be(seq);
  for (let i = 0; i < 8; i++) {
    out[4 + i] = out[4 + i]! ^ seqBytes[i]!;
  }
  return out;
}

export class RelayAeadChannel {
  private readonly relayTunnelId16: Buffer;
  private readonly sendDir: RelayDirection;
  private readonly recvDir: RelayDirection;
  private readonly sendKey: Buffer;
  private readonly sendIv: Buffer;
  private readonly recvKey: Buffer;
  private readonly recvIv: Buffer;
  private sendSeq = 0n;
  private lastRecvSeq = 0n;

  constructor(params: {
    relayTunnelId16: Uint8Array;
    role: RelayRole;
    keys: Pick<DerivedTunnelKeys, 'c2hKey32' | 'c2hIv12' | 'h2cKey32' | 'h2cIv12'>;
  }) {
    if (params.relayTunnelId16.byteLength !== 16) {
      throw new Error('relayTunnelId must be 16 bytes');
    }
    this.relayTunnelId16 = Buffer.from(params.relayTunnelId16);
    if (params.role === 'client') {
      this.sendDir = 'c2h';
      this.recvDir = 'h2c';
      this.sendKey = Buffer.from(params.keys.c2hKey32);
      this.sendIv = Buffer.from(params.keys.c2hIv12);
      this.recvKey = Buffer.from(params.keys.h2cKey32);
      this.recvIv = Buffer.from(params.keys.h2cIv12);
    } else {
      this.sendDir = 'h2c';
      this.recvDir = 'c2h';
      this.sendKey = Buffer.from(params.keys.h2cKey32);
      this.sendIv = Buffer.from(params.keys.h2cIv12);
      this.recvKey = Buffer.from(params.keys.c2hKey32);
      this.recvIv = Buffer.from(params.keys.c2hIv12);
    }
  }

  get currentSendSeq(): bigint {
    return this.sendSeq;
  }

  get currentRecvSeq(): bigint {
    return this.lastRecvSeq;
  }

  needsRollover(): boolean {
    return this.sendSeq >= BigInt(RELAY_MAX_TUNNEL_SEQ);
  }

  encryptInnerFrame(frame: RelayInnerFrame, outerFlags = 0): Buffer {
    const nextSeq = this.sendSeq + 1n;
    if (nextSeq > BigInt(RELAY_MAX_TUNNEL_SEQ)) {
      throw Object.assign(new Error('RELAY_TUNNEL_SEQ_EXHAUSTED'), {
        code: 'RELAY_TUNNEL_SEQ_EXHAUSTED',
      });
    }
    const plaintext = encodeInnerFrame(frame);
    const aad27 = buildOuterFrameAad({
      version: RELAY_PROTOCOL_VERSION,
      relayTunnelId16: this.relayTunnelId16,
      direction: this.sendDir,
      seq: nextSeq,
      flags: outerFlags,
    });
    const nonce = xorIvWithSeq(this.sendIv, nextSeq);
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, nonce);
    cipher.setAAD(Buffer.from(aad27));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag16 = cipher.getAuthTag();
    this.sendSeq = nextSeq;
    return Buffer.from(packOuterEncryptedFrame(aad27, ciphertext, authTag16));
  }

  decryptOuterPacket(packet: Uint8Array): {
    frame: RelayInnerFrame;
    seq: bigint;
    outerFlags: number;
  } {
    const unpacked = unpackOuterEncryptedFrame(packet);
    if (!timingSafeEqual(Buffer.from(unpacked.relayTunnelId16), this.relayTunnelId16)) {
      throw Object.assign(new Error('RELAY_TUNNEL_ID_MISMATCH'), {
        code: 'RELAY_TUNNEL_ID_MISMATCH',
      });
    }
    if (unpacked.direction !== this.recvDir) {
      throw Object.assign(new Error('RELAY_DIRECTION_MISMATCH'), {
        code: 'RELAY_DIRECTION_MISMATCH',
      });
    }
    const expectedSeq = this.lastRecvSeq + 1n;
    if (unpacked.seq !== expectedSeq) {
      throw Object.assign(
        new Error(`RELAY_SEQ_DISCONTINUITY: expected ${expectedSeq}, got ${unpacked.seq}`),
        { code: 'RELAY_SEQ_DISCONTINUITY' },
      );
    }
    const nonce = xorIvWithSeq(this.recvIv, unpacked.seq);
    const decipher = createDecipheriv('aes-256-gcm', this.recvKey, nonce);
    decipher.setAAD(Buffer.from(unpacked.aad27));
    decipher.setAuthTag(Buffer.from(unpacked.authTag16));
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(unpacked.ciphertext), decipher.final()]);
    } catch {
      throw Object.assign(new Error('RELAY_AEAD_AUTH_FAILED'), {
        code: 'RELAY_AEAD_AUTH_FAILED',
      });
    }
    this.lastRecvSeq = expectedSeq;
    return {
      frame: decodeInnerFrame(plaintext),
      seq: unpacked.seq,
      outerFlags: unpacked.flags,
    };
  }
}
