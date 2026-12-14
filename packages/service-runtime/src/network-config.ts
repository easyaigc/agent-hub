import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertStrongRoomSecret,
  canonicalRelayOrigin,
  parseNetworkMode,
  type NetworkMode,
  type RelayRuntimeConfigSummary,
} from '@codex-manage/protocol';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from './host-lifecycle.js';
import { assertSafePrivateRead, resolveAgentHubConfigDir } from './peer-registry.js';
import { deriveRelayRoomKeys } from './relay-crypto.js';

export const NETWORK_VAULT_KEY_FILENAME = 'network-vault-v1.key';
export const NETWORK_CONFIG_FILENAME = 'network-config-v1.json';
export const NETWORK_CONFIG_TX_FILENAME = 'network-config-tx-v1.json';

export interface EncryptedSecretEnvelope {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
}

export interface PersistedNetworkConfigV1 {
  schemaVersion: 1;
  configRevision: number;
  networkMode: NetworkMode;
  relayUrl: string | null;
  roomId: string | null;
  roomSecretEnc?: EncryptedSecretEnvelope;
  accessTokenEnc?: EncryptedSecretEnvelope;
  p2pEnabled: boolean;
  allowLoopbackHttp?: boolean;
  allowPrivateHttps?: boolean;
  updatedAt: string;
}

export interface ResolvedNetworkConfig {
  configRevision: number;
  networkMode: NetworkMode;
  relayUrl: string | null;
  roomId: string | null;
  roomSecret: string | null;
  accessToken: string | null;
  p2pEnabled: boolean;
  allowLoopbackHttp: boolean;
  allowPrivateHttps: boolean;
  updatedAt: string;
}

export interface PersistedNetworkConfigTxV1 {
  schemaVersion: 1;
  txId: string;
  targetRevision: number;
  previousRoomId: string | null;
  stage: 'preparing' | 'host_committed' | 'completed';
  desired: PersistedNetworkConfigV1;
  updatedAt: string;
}

export interface UpdateNetworkConfigInput {
  expectedRevision: number;
  networkMode: NetworkMode;
  relayUrl?: string | null;
  roomSecret?: string | null;
  accessToken?: string | null;
  p2pEnabled?: boolean;
  allowLoopbackHttp?: boolean;
  allowPrivateHttps?: boolean;
}

function vaultKeyPath(configDir: string): string {
  return join(configDir, NETWORK_VAULT_KEY_FILENAME);
}

function hasAnyEncryptedSecrets(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  return Boolean(rec.roomSecretEnc || rec.accessTokenEnc);
}

function fileHasExistingCiphertext(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    assertSafePrivateRead(filePath, false);
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (hasAnyEncryptedSecrets(parsed)) return true;
    if (
      parsed &&
      typeof parsed === 'object' &&
      'desired' in parsed &&
      hasAnyEncryptedSecrets((parsed as { desired?: unknown }).desired)
    ) {
      return true;
    }
    return false;
  } catch {
    // Unreadable/corrupted state file MUST also block silent key regeneration.
    return true;
  }
}

/**
 * Shared non-Electron secret vault bound to `~/.config/agent-hub/network-vault-v1.key`.
 * Never touches Electron's `userData/manager-state/.local-vault.key`.
 * Refuses to regenerate a missing or corrupted key whenever encrypted config files exist.
 */
export class SharedNetworkVault {
  readonly configDir: string;
  readonly keyFilePath: string;
  private readonly protectedFiles: readonly string[];

  constructor(options: { configDir?: string; extraProtectedFiles?: readonly string[] } = {}) {
    this.configDir = resolveAgentHubConfigDir(options.configDir);
    this.keyFilePath = vaultKeyPath(this.configDir);
    this.protectedFiles = [
      join(this.configDir, NETWORK_CONFIG_FILENAME),
      join(this.configDir, NETWORK_CONFIG_TX_FILENAME),
      ...(options.extraProtectedFiles ?? []),
    ];
  }

  private readValidKeyOrThrow(): Buffer {
    assertSafePrivateRead(this.keyFilePath, false);
    const raw = readFileSync(this.keyFilePath, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(raw)) {
      throw Object.assign(
        new Error(
          `NETWORK_VAULT_KEY_CORRUPTED: ${this.keyFilePath} is invalid; refusing to overwrite existing secrets`,
        ),
        { code: 'NETWORK_VAULT_KEY_CORRUPTED' },
      );
    }
    return Buffer.from(raw, 'hex');
  }

  loadKeyForRead(): Buffer {
    if (!existsSync(this.keyFilePath)) {
      throw Object.assign(
        new Error(`NETWORK_VAULT_KEY_MISSING: ${this.keyFilePath} does not exist`),
        { code: 'NETWORK_VAULT_KEY_MISSING' },
      );
    }
    return this.readValidKeyOrThrow();
  }

  loadOrInitializeKeyForWrite(): Buffer {
    ensurePrivateDirectory(this.configDir);
    if (existsSync(this.keyFilePath)) {
      return this.readValidKeyOrThrow();
    }
    for (const file of this.protectedFiles) {
      if (fileHasExistingCiphertext(file)) {
        throw Object.assign(
          new Error(
            `NETWORK_VAULT_KEY_MISSING_WITH_EXISTING_CIPHERTEXT: refusing to regenerate ${this.keyFilePath} while ${file} exists`,
          ),
          { code: 'NETWORK_VAULT_KEY_MISSING_WITH_EXISTING_CIPHERTEXT' },
        );
      }
    }
    const keyBytes = randomBytes(32);
    const hex = keyBytes.toString('hex') + '\n';
    try {
      const fd = openSync(this.keyFilePath, 'wx', 0o600);
      try {
        writeSync(fd, hex, undefined, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return keyBytes;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return this.readValidKeyOrThrow();
      }
      throw err;
    }
  }

  encryptSecret(plaintext: string, aadContext: string): EncryptedSecretEnvelope {
    const key = this.loadOrInitializeKeyForWrite();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`agent-hub-network-vault-v1|${aadContext}`, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      ct: ct.toString('base64url'),
    };
  }

  decryptSecret(envelope: EncryptedSecretEnvelope, aadContext: string): string {
    if (
      !envelope ||
      envelope.v !== 1 ||
      typeof envelope.iv !== 'string' ||
      typeof envelope.tag !== 'string' ||
      typeof envelope.ct !== 'string'
    ) {
      throw Object.assign(new Error('INVALID_VAULT_ENVELOPE'), { code: 'INVALID_VAULT_ENVELOPE' });
    }
    const key = this.loadKeyForRead();
    const iv = Buffer.from(envelope.iv, 'base64url');
    const tag = Buffer.from(envelope.tag, 'base64url');
    const ct = Buffer.from(envelope.ct, 'base64url');
    if (iv.byteLength !== 12 || tag.byteLength !== 16) {
      throw Object.assign(new Error('INVALID_VAULT_ENVELOPE'), { code: 'INVALID_VAULT_ENVELOPE' });
    }
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`agent-hub-network-vault-v1|${aadContext}`, 'utf8'));
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch {
      throw Object.assign(new Error('NETWORK_VAULT_DECRYPT_FAILED'), {
        code: 'NETWORK_VAULT_DECRYPT_FAILED',
      });
    }
  }
}

export function defaultNetworkConfig(): ResolvedNetworkConfig {
  return {
    configRevision: 0,
    networkMode: 'direct',
    relayUrl: null,
    roomId: null,
    roomSecret: null,
    accessToken: null,
    p2pEnabled: false,
    allowLoopbackHttp: false,
    allowPrivateHttps: false,
    updatedAt: new Date(0).toISOString(),
  };
}

export function summarizeNetworkConfig(config: ResolvedNetworkConfig): RelayRuntimeConfigSummary {
  return {
    configRevision: config.configRevision,
    networkMode: config.networkMode,
    relayUrl: config.relayUrl,
    roomId: config.roomId,
    hasRoomSecret: Boolean(config.roomSecret),
    hasAccessToken: Boolean(config.accessToken),
    p2pEnabled: config.p2pEnabled,
    updatedAt: config.updatedAt,
  };
}

export function buildNextPersistedNetworkConfig(
  current: ResolvedNetworkConfig,
  input: UpdateNetworkConfigInput,
  vault: SharedNetworkVault,
  aadScope: string,
): { persisted: PersistedNetworkConfigV1; resolved: ResolvedNetworkConfig } {
  if (input.expectedRevision !== current.configRevision) {
    throw Object.assign(
      new Error(
        `CONFIG_REVISION_CONFLICT: expected ${input.expectedRevision}, actual ${current.configRevision}`,
      ),
      { code: 'CONFIG_REVISION_CONFLICT', status: 409 },
    );
  }
  const networkMode = parseNetworkMode(input.networkMode);
  const allowLoopbackHttp = input.allowLoopbackHttp ?? current.allowLoopbackHttp;
  const allowPrivateHttps = input.allowPrivateHttps ?? current.allowPrivateHttps;
  const relayUrl =
    input.relayUrl !== undefined
      ? input.relayUrl === null
        ? null
        : canonicalRelayOrigin(input.relayUrl, { allowLoopbackHttp, allowPrivateHttps })
      : current.relayUrl;
  const roomSecret =
    input.roomSecret !== undefined
      ? input.roomSecret === null
        ? null
        : assertStrongRoomSecret(input.roomSecret)
      : current.roomSecret;
  const accessToken =
    input.accessToken !== undefined
      ? input.accessToken === null
        ? null
        : input.accessToken.trim() || null
      : current.accessToken;
  const p2pEnabled = input.p2pEnabled ?? current.p2pEnabled;

  if (networkMode !== 'direct') {
    if (!relayUrl) {
      throw Object.assign(new Error('RELAY_URL_REQUIRED'), {
        code: 'RELAY_URL_REQUIRED',
        status: 400,
      });
    }
    if (!roomSecret) {
      throw Object.assign(new Error('RELAY_ROOM_REQUIRED'), {
        code: 'RELAY_ROOM_REQUIRED',
        status: 400,
      });
    }
  }

  const roomId = relayUrl && roomSecret ? deriveRelayRoomKeys(roomSecret, relayUrl).roomId : null;
  const nextRevision = current.configRevision + 1;
  const updatedAt = new Date().toISOString();

  const persisted: PersistedNetworkConfigV1 = {
    schemaVersion: 1,
    configRevision: nextRevision,
    networkMode,
    relayUrl,
    roomId,
    ...(roomSecret
      ? { roomSecretEnc: vault.encryptSecret(roomSecret, `${aadScope}|roomSecret`) }
      : {}),
    ...(accessToken
      ? { accessTokenEnc: vault.encryptSecret(accessToken, `${aadScope}|accessToken`) }
      : {}),
    p2pEnabled,
    ...(allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
    ...(allowPrivateHttps ? { allowPrivateHttps: true } : {}),
    updatedAt,
  };

  const resolved: ResolvedNetworkConfig = {
    configRevision: nextRevision,
    networkMode,
    relayUrl,
    roomId,
    roomSecret,
    accessToken,
    p2pEnabled,
    allowLoopbackHttp,
    allowPrivateHttps,
    updatedAt,
  };
  return { persisted, resolved };
}

export function resolvePersistedNetworkConfig(
  persisted: PersistedNetworkConfigV1,
  vault: SharedNetworkVault,
  aadScope: string,
): ResolvedNetworkConfig {
  if (!persisted || persisted.schemaVersion !== 1) {
    throw new Error('Unsupported network config schemaVersion');
  }
  const networkMode = parseNetworkMode(persisted.networkMode);
  const allowLoopbackHttp = Boolean(persisted.allowLoopbackHttp);
  const allowPrivateHttps = Boolean(persisted.allowPrivateHttps);
  const relayUrl =
    persisted.relayUrl === null
      ? null
      : canonicalRelayOrigin(persisted.relayUrl, { allowLoopbackHttp, allowPrivateHttps });
  const roomSecret = persisted.roomSecretEnc
    ? assertStrongRoomSecret(vault.decryptSecret(persisted.roomSecretEnc, `${aadScope}|roomSecret`))
    : null;
  const accessToken = persisted.accessTokenEnc
    ? vault.decryptSecret(persisted.accessTokenEnc, `${aadScope}|accessToken`)
    : null;
  const roomId = relayUrl && roomSecret ? deriveRelayRoomKeys(roomSecret, relayUrl).roomId : null;
  return {
    configRevision: persisted.configRevision,
    networkMode,
    relayUrl,
    roomId,
    roomSecret,
    accessToken,
    p2pEnabled: Boolean(persisted.p2pEnabled),
    allowLoopbackHttp,
    allowPrivateHttps,
    updatedAt: persisted.updatedAt,
  };
}

/**
 * Shared client-side network config store (`~/.config/agent-hub/network-config-v1.json`)
 * with CAS revision checking and crash-recovery transaction log (`network-config-tx-v1.json`).
 */
export class SharedNetworkConfigStore {
  readonly configDir: string;
  readonly configPath: string;
  readonly txPath: string;
  readonly vault: SharedNetworkVault;
  private readonly aadScope: string;

  constructor(
    options: {
      configDir?: string;
      configPath?: string;
      txPath?: string;
      aadScope?: string;
      extraProtectedFiles?: readonly string[];
    } = {},
  ) {
    this.configDir = resolveAgentHubConfigDir(options.configDir);
    this.configPath = options.configPath ?? join(this.configDir, NETWORK_CONFIG_FILENAME);
    this.txPath = options.txPath ?? join(this.configDir, NETWORK_CONFIG_TX_FILENAME);
    this.aadScope = options.aadScope ?? 'client-network-config-v1';
    this.vault = new SharedNetworkVault({
      configDir: this.configDir,
      extraProtectedFiles: [this.configPath, this.txPath, ...(options.extraProtectedFiles ?? [])],
    });
  }

  read(): ResolvedNetworkConfig {
    if (!existsSync(this.configPath)) return defaultNetworkConfig();
    assertSafePrivateRead(this.configPath, false);
    const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as PersistedNetworkConfigV1;
    return resolvePersistedNetworkConfig(parsed, this.vault, this.aadScope);
  }

  readPendingTransaction(): PersistedNetworkConfigTxV1 | null {
    if (!existsSync(this.txPath)) return null;
    assertSafePrivateRead(this.txPath, false);
    const parsed = JSON.parse(readFileSync(this.txPath, 'utf8')) as PersistedNetworkConfigTxV1;
    if (!parsed || parsed.schemaVersion !== 1) {
      throw new Error('Corrupted network-config transaction file');
    }
    return parsed;
  }

  /** Reconciles an interrupted two-file commit where Host already committed before crash. */
  reconcilePendingTransaction(): { reconciled: boolean; config: ResolvedNetworkConfig } {
    const tx = this.readPendingTransaction();
    const current = this.read();
    if (!tx || tx.stage === 'completed') {
      return { reconciled: false, config: current };
    }
    if (tx.stage === 'host_committed' && tx.targetRevision > current.configRevision) {
      ensurePrivateDirectory(this.configDir);
      writeAtomicPrivateFile(this.configPath, JSON.stringify(tx.desired, null, 2) + '\n');
      const doneTx: PersistedNetworkConfigTxV1 = {
        ...tx,
        stage: 'completed',
        updatedAt: new Date().toISOString(),
      };
      writeAtomicPrivateFile(this.txPath, JSON.stringify(doneTx, null, 2) + '\n');
      return {
        reconciled: true,
        config: resolvePersistedNetworkConfig(tx.desired, this.vault, this.aadScope),
      };
    }
    return { reconciled: false, config: current };
  }

  update(input: UpdateNetworkConfigInput): ResolvedNetworkConfig {
    const current = this.read();
    const { persisted, resolved } = buildNextPersistedNetworkConfig(
      current,
      input,
      this.vault,
      this.aadScope,
    );
    ensurePrivateDirectory(this.configDir);
    writeAtomicPrivateFile(this.configPath, JSON.stringify(persisted, null, 2) + '\n');
    return resolved;
  }

  /**
   * Two-phase commit helper for coordinating Host `relay-config-v1.json` + client `network-config-v1.json`.
   * Never writes plaintext secrets into `network-config-tx-v1.json`.
   */
  async commitCoordinated(
    input: UpdateNetworkConfigInput,
    commitHost: (next: ResolvedNetworkConfig) => Promise<void>,
  ): Promise<ResolvedNetworkConfig> {
    const current = this.read();
    const { persisted, resolved } = buildNextPersistedNetworkConfig(
      current,
      input,
      this.vault,
      this.aadScope,
    );
    const tx: PersistedNetworkConfigTxV1 = {
      schemaVersion: 1,
      txId: randomBytes(16).toString('hex'),
      targetRevision: resolved.configRevision,
      previousRoomId: current.roomId,
      stage: 'preparing',
      desired: persisted,
      updatedAt: new Date().toISOString(),
    };
    ensurePrivateDirectory(this.configDir);
    writeAtomicPrivateFile(this.txPath, JSON.stringify(tx, null, 2) + '\n');
    await commitHost(resolved);
    writeAtomicPrivateFile(
      this.txPath,
      JSON.stringify(
        { ...tx, stage: 'host_committed', updatedAt: new Date().toISOString() },
        null,
        2,
      ) + '\n',
    );
    writeAtomicPrivateFile(this.configPath, JSON.stringify(persisted, null, 2) + '\n');
    writeAtomicPrivateFile(
      this.txPath,
      JSON.stringify({ ...tx, stage: 'completed', updatedAt: new Date().toISOString() }, null, 2) +
        '\n',
    );
    return resolved;
  }

  collectKnownSecrets(): string[] {
    try {
      const cfg = this.read();
      const secrets: string[] = [];
      if (cfg.roomSecret) secrets.push(cfg.roomSecret);
      if (cfg.accessToken) secrets.push(cfg.accessToken);
      return secrets;
    } catch {
      return [];
    }
  }
}
