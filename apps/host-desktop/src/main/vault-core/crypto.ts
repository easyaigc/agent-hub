import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
} from 'node:crypto';
import type {
  VaultEnvelopeV1,
  VaultKdfParamsScrypt,
  VaultPayloadV1,
} from '../../shared/vault-types.js';

export const VAULT_SCRYPT_DEFAULT_N = 32768; // 32 MiB memory-hard (N=2^15, r=8, p=1)
export const VAULT_SCRYPT_DEFAULT_R = 8;
export const VAULT_SCRYPT_DEFAULT_P = 1;
export const VAULT_SCRYPT_MAXMEM = 128 * 1024 * 1024; // 128 MiB cap to guard against DoS envelopes
export const VAULT_KEY_LENGTH = 32;
export const VAULT_SALT_LENGTH = 32;
export const VAULT_IV_LENGTH = 12;
export const VAULT_TAG_LENGTH = 16;

const HKDF_INFO_VAULT_ENCRYPTION = Buffer.from('agent-hub-vault-v1:encryption', 'utf8');

export class VaultCryptoError extends Error {
  readonly code:
    | 'INVALID_ENVELOPE'
    | 'UNSUPPORTED_KDF'
    | 'INVALID_KDF_PARAMS'
    | 'AUTH_FAILED'
    | 'INVALID_PAYLOAD';

  constructor(
    code:
      | 'INVALID_ENVELOPE'
      | 'UNSUPPORTED_KDF'
      | 'INVALID_KDF_PARAMS'
      | 'AUTH_FAILED'
      | 'INVALID_PAYLOAD',
    message: string,
  ) {
    super(message);
    this.name = 'VaultCryptoError';
    this.code = code;
  }
}

export function wipeBuffer(buf: Buffer | Uint8Array | null | undefined): void {
  if (!buf) return;
  buf.fill(0);
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function validateKdfParams(kdf: unknown): VaultKdfParamsScrypt {
  if (!kdf || typeof kdf !== 'object') {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Missing KDF parameters');
  }
  const obj = kdf as Record<string, unknown>;
  if (obj.algorithm !== 'scrypt') {
    throw new VaultCryptoError('UNSUPPORTED_KDF', 'Unsupported KDF algorithm');
  }
  const N = Number(obj.N);
  const r = Number(obj.r);
  const p = Number(obj.p);
  const dkLen = Number(obj.dkLen);
  if (!isPowerOfTwo(N) || N < 16384 || N > 131072) {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Scrypt N parameter out of allowed bounds');
  }
  if (!Number.isInteger(r) || r < 8 || r > 16) {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Scrypt r parameter out of allowed bounds');
  }
  if (!Number.isInteger(p) || p < 1 || p > 4) {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Scrypt p parameter out of allowed bounds');
  }
  if (dkLen !== VAULT_KEY_LENGTH) {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Invalid derived key length');
  }
  if (typeof obj.salt !== 'string' || obj.salt.length === 0) {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Missing KDF salt');
  }
  const saltBuf = Buffer.from(obj.salt, 'base64');
  if (saltBuf.length !== VAULT_SALT_LENGTH) {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Invalid KDF salt length');
  }
  // Ensure 128 * N * r stays within our explicit maxmem bound (with headroom)
  if (128 * N * r >= VAULT_SCRYPT_MAXMEM) {
    throw new VaultCryptoError(
      'INVALID_KDF_PARAMS',
      'Scrypt memory requirement exceeds safe limit',
    );
  }
  return {
    algorithm: 'scrypt',
    N,
    r,
    p,
    dkLen,
    salt: saltBuf.toString('base64'),
  };
}

export function createDefaultKdfParams(): VaultKdfParamsScrypt {
  return {
    algorithm: 'scrypt',
    N: VAULT_SCRYPT_DEFAULT_N,
    r: VAULT_SCRYPT_DEFAULT_R,
    p: VAULT_SCRYPT_DEFAULT_P,
    dkLen: VAULT_KEY_LENGTH,
    salt: randomBytes(VAULT_SALT_LENGTH).toString('base64'),
  };
}

export async function deriveVaultKey(
  masterPassword: string,
  kdfInput: VaultKdfParamsScrypt,
): Promise<Buffer> {
  const kdf = validateKdfParams(kdfInput);
  const salt = Buffer.from(kdf.salt, 'base64');
  const passwordBuf = Buffer.from(masterPassword, 'utf8');
  try {
    const masterKey = await new Promise<Buffer>((resolve, reject) => {
      scryptCallback(
        passwordBuf,
        salt,
        kdf.dkLen,
        {
          N: kdf.N,
          r: kdf.r,
          p: kdf.p,
          maxmem: VAULT_SCRYPT_MAXMEM,
        },
        (err, derived) => {
          if (err) {
            reject(err);
            return;
          }
          resolve(derived);
        },
      );
    });
    try {
      const subkey = hkdfSync(
        'sha256',
        masterKey,
        salt,
        HKDF_INFO_VAULT_ENCRYPTION,
        VAULT_KEY_LENGTH,
      );
      return Buffer.from(subkey);
    } finally {
      wipeBuffer(masterKey);
    }
  } finally {
    wipeBuffer(passwordBuf);
  }
}

export function buildCanonicalAad(header: {
  version: 1;
  vaultId: string;
  revision: number;
  kdf: VaultKdfParamsScrypt;
  cipher: 'aes-256-gcm';
}): Buffer {
  const canonical = [
    'ahvault',
    String(header.version),
    header.vaultId,
    String(header.revision),
    header.cipher,
    header.kdf.algorithm,
    String(header.kdf.N),
    String(header.kdf.r),
    String(header.kdf.p),
    String(header.kdf.dkLen),
    header.kdf.salt,
  ].join('|');
  return Buffer.from(canonical, 'utf8');
}

export function encryptVaultPayloadWithKey(params: {
  payload: VaultPayloadV1;
  vaultKey: Buffer;
  kdf: VaultKdfParamsScrypt;
  revision: number;
  updatedAt?: string;
}): VaultEnvelopeV1 {
  if (params.vaultKey.length !== VAULT_KEY_LENGTH) {
    throw new VaultCryptoError('INVALID_KDF_PARAMS', 'Vault key must be 32 bytes');
  }
  const validatedKdf = validateKdfParams(params.kdf);
  const revision = Number.isInteger(params.revision) && params.revision >= 1 ? params.revision : 1;
  const vaultId = params.payload.vaultId || randomUUID();
  const updatedAt = params.updatedAt ?? new Date().toISOString();
  const iv = randomBytes(VAULT_IV_LENGTH);
  const aad = buildCanonicalAad({
    version: 1,
    vaultId,
    revision,
    kdf: validatedKdf,
    cipher: 'aes-256-gcm',
  });

  const plainBuf = Buffer.from(JSON.stringify(params.payload), 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', params.vaultKey, iv, {
      authTagLength: VAULT_TAG_LENGTH,
    });
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      format: 'ahvault',
      version: 1,
      vaultId,
      revision,
      updatedAt,
      kdf: validatedKdf,
      cipher: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    };
  } finally {
    wipeBuffer(plainBuf);
  }
}

export function parseVaultEnvelope(raw: unknown): VaultEnvelopeV1 {
  if (!raw || typeof raw !== 'object') {
    throw new VaultCryptoError('INVALID_ENVELOPE', 'Envelope must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== 'ahvault' || obj.version !== 1) {
    throw new VaultCryptoError('INVALID_ENVELOPE', 'Unsupported vault format or version');
  }
  if (obj.cipher !== 'aes-256-gcm') {
    throw new VaultCryptoError('INVALID_ENVELOPE', 'Unsupported vault cipher');
  }
  if (typeof obj.vaultId !== 'string' || obj.vaultId.trim().length < 8) {
    throw new VaultCryptoError('INVALID_ENVELOPE', 'Invalid vaultId');
  }
  const revision = Number(obj.revision);
  if (!Number.isInteger(revision) || revision < 1) {
    throw new VaultCryptoError('INVALID_ENVELOPE', 'Invalid vault revision');
  }
  const kdf = validateKdfParams(obj.kdf);
  if (
    typeof obj.iv !== 'string' ||
    typeof obj.tag !== 'string' ||
    typeof obj.ciphertext !== 'string'
  ) {
    throw new VaultCryptoError('INVALID_ENVELOPE', 'Missing ciphertext fields');
  }
  const ivBuf = Buffer.from(obj.iv, 'base64');
  const tagBuf = Buffer.from(obj.tag, 'base64');
  if (ivBuf.length !== VAULT_IV_LENGTH || tagBuf.length !== VAULT_TAG_LENGTH) {
    throw new VaultCryptoError('INVALID_ENVELOPE', 'Invalid IV or auth tag length');
  }
  return {
    format: 'ahvault',
    version: 1,
    vaultId: obj.vaultId,
    revision,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
    kdf,
    cipher: 'aes-256-gcm',
    iv: obj.iv,
    tag: obj.tag,
    ciphertext: obj.ciphertext,
  };
}

export function decryptVaultEnvelopeWithKey(
  envelopeInput: unknown,
  vaultKey: Buffer,
): VaultPayloadV1 {
  const envelope = parseVaultEnvelope(envelopeInput);
  if (vaultKey.length !== VAULT_KEY_LENGTH) {
    throw new VaultCryptoError('AUTH_FAILED', 'Invalid vault key length');
  }
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  const aad = buildCanonicalAad({
    version: envelope.version,
    vaultId: envelope.vaultId,
    revision: envelope.revision,
    kdf: envelope.kdf,
    cipher: envelope.cipher,
  });

  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', vaultKey, iv, {
      authTagLength: VAULT_TAG_LENGTH,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    // Auth tag is verified strictly inside decipher.final() BEFORE any JSON parsing
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new VaultCryptoError('AUTH_FAILED', '主密码错误或密码库文件已被篡改');
  }

  try {
    const parsed = JSON.parse(decrypted.toString('utf8')) as VaultPayloadV1;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== 1 ||
      !Array.isArray(parsed.items)
    ) {
      throw new VaultCryptoError('INVALID_PAYLOAD', 'Decrypted vault payload is invalid');
    }
    if (parsed.vaultId !== envelope.vaultId) {
      throw new VaultCryptoError('AUTH_FAILED', 'Vault ID mismatch between header and payload');
    }
    return parsed;
  } catch (err) {
    if (err instanceof VaultCryptoError) throw err;
    throw new VaultCryptoError('INVALID_PAYLOAD', 'Failed to parse decrypted vault payload');
  } finally {
    wipeBuffer(decrypted);
  }
}

export async function decryptVaultEnvelopeWithPassword(
  envelopeInput: unknown,
  masterPassword: string,
): Promise<{ payload: VaultPayloadV1; vaultKey: Buffer; envelope: VaultEnvelopeV1 }> {
  const envelope = parseVaultEnvelope(envelopeInput);
  const vaultKey = await deriveVaultKey(masterPassword, envelope.kdf);
  try {
    const payload = decryptVaultEnvelopeWithKey(envelope, vaultKey);
    return { payload, vaultKey, envelope };
  } catch (err) {
    wipeBuffer(vaultKey);
    throw err;
  }
}
