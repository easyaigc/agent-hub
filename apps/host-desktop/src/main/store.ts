import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compareSemver,
  ensurePrivateDirectory,
  resolveWindowsManagerHelper,
  writeAtomicPrivateFile,
} from '@codex-manage/service-runtime';
import type {
  DesktopToolIdDto,
  DiagnosticEntryDto,
  InboundBindingViewDto,
  PeerComputerDto,
  PeerRelayRouteDto,
  PeerRouteDto,
  ToolboxRecentToolEntryDto,
  ToolboxStateDto,
} from '../shared/ipc-contract.js';
import { isKnownDesktopToolId } from '../shared/toolbox-registry.js';
import { redactDiagnosticText } from '../shared/redaction.js';

export interface SecretProtector {
  isAvailable: () => boolean;
  encrypt: (plainUtf8: string) => string;
  decrypt: (cipherBase64: string) => string;
}

/** Protect the complete existing store before parsing JSON or opening the vault.
 * Keep this outside load()'s corruption handling. Unsafe state must stop startup.
 */
function prepareManagerState(directory: string): void {
  if (process.platform !== 'win32') return ensurePrivateDirectory(directory);
  const helper = resolveWindowsManagerHelper([join(import.meta.dirname, '..', 'windows-native')]);
  if (!helper) throw new Error('UNSAFE_WINDOWS_PRIVATE_STATE:manager-helper-missing');
  const result = execFileSync(helper, ['private-state', 'protect-manager-state', directory], {
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
    timeout: 2_000,
  });
  if (result.trim() !== 'PRIVATE_STATE_OK') {
    throw new Error('UNSAFE_WINDOWS_PRIVATE_STATE:manager-verification');
  }
}

/**
 * Strictly-private local AES-256-GCM secret protector backed by a `0600` (POSIX) / single-user DACL
 * key file in `storeDir`, avoiding macOS Keychain authorization popups during autonomous Agent/CLI use.
 */
function createPrivateFileSecretProtector(storeDir: string): SecretProtector {
  const keyPath = join(storeDir, '.local-vault.key');
  const getKey = (create = false): Buffer => {
    if (process.platform === 'win32') prepareManagerState(storeDir);
    try {
      const raw = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64');
      if (raw.length === 32) return raw;
      throw new Error('本机安全存储密钥损坏，已保留原文件');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!create) throw new Error('找不到本机安全存储密钥');
    const generated = randomBytes(32);
    writeAtomicPrivateFile(keyPath, generated.toString('base64') + '\n');
    return generated;
  };
  return {
    isAvailable: () => true,
    encrypt: (plainUtf8: string) => {
      const key = getKey(true);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(plainUtf8, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, encrypted]).toString('base64');
    },
    decrypt: (cipherBase64: string) => {
      const key = getKey();
      const raw = Buffer.from(cipherBase64, 'base64');
      if (raw.length < 28) throw new Error('Invalid local vault ciphertext');
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const body = raw.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    },
  };
}

export interface StoredPeerSecret {
  /** Protected base64 ciphertext via Electron safeStorage */
  x25519PrivateKeyPemEnc?: string;
  x25519PublicKeyBase64Url?: string;
  deviceTokenEnc?: string;
}

export interface StoredPeerRecord {
  id: string;
  agentId: 'codex' | 'easywork';
  name: string;
  alias?: string;
  target: PeerComputerDto['target'];
  connectionMode: PeerComputerDto['connectionMode'];
  fingerprint: string;
  trustedFingerprint?: string;
  certificateChanged: boolean;
  routes: PeerRouteDto[];
  relayRoute?: PeerRelayRouteDto;
  discoveryStatus: PeerComputerDto['discoveryStatus'];
  reachabilityStatus: PeerComputerDto['reachabilityStatus'];
  connectionStatus: PeerComputerDto['connectionStatus'];
  authorizationStatus: PeerComputerDto['authorizationStatus'];
  devicePublicKeySha256?: string;
  pendingClaim?: PeerComputerDto['pendingClaim'];
  capabilities: string[];
  authorizationMeta?: PeerComputerDto['authorizationMeta'];
  /** Monotonic credential timestamp (updated ONLY when device token/keypair changes, never on 401 verify). */
  credentialUpdatedAt?: string;
  lastVerifiedAt?: string;
  lastError?: string;
  lastErrorCode?: string;
  secrets: StoredPeerSecret;
}

export interface DesktopManagerPersistedState {
  hostStateDir?: string;
  hostAutoInstallSuppressed?: boolean;
  version: 1;
  peers: Record<string, StoredPeerRecord>;
  inboundAliases: Record<string, string>;
  grantCiphertexts?: Record<string, string>;
  lastInboundSnapshot: {
    checkedAt: string | null;
    bindings: InboundBindingViewDto[];
    legacyNotice?: string;
  };
  manifestPolicy: {
    channel: 'stable' | 'beta';
    minAcceptedSequence: number;
    minSecurityVersion?: string;
  };
  toolbox?: {
    recentTools: ToolboxRecentToolEntryDto[];
    pinnedTools?: DesktopToolIdDto[];
    pinToolboxToOverview?: boolean;
    lastFileTransferPeerId?: string;
  };
  diagnostics: DiagnosticEntryDto[];
}

const MAX_DIAGNOSTICS = 200;

function defaultState(): DesktopManagerPersistedState {
  return {
    version: 1,
    peers: {},
    inboundAliases: {},
    lastInboundSnapshot: {
      checkedAt: null,
      bindings: [],
    },
    manifestPolicy: {
      channel: 'stable',
      minAcceptedSequence: 1,
    },
    diagnostics: [],
  };
}

/**
 * Atomic versioned desktop manager store.
 * Sensitive secrets (X25519 private keys & device tokens) are encrypted with
 * Electron safeStorage (Keychain on macOS, DPAPI on Windows) and committed
 * atomically alongside the target's metadata.
 */
export class DesktopManagerStore {
  private readonly filePath: string;
  private state: DesktopManagerPersistedState;
  private corruptedBackupNote?: string;
  private sequencePersistenceUncertain = false;

  constructor(
    private readonly directory: string,
    private readonly secrets: SecretProtector = createPrivateFileSecretProtector(directory),
    private readonly grantProtector: SecretProtector = secrets,
  ) {
    prepareManagerState(directory);
    this.filePath = join(directory, 'desktop-manager-state-v1.json');
    this.state = this.load();
  }

  private parseStrictPersistedState(raw: string): DesktopManagerPersistedState {
    const parsed = JSON.parse(raw) as Partial<DesktopManagerPersistedState>;
    if (
      parsed.version !== 1 ||
      !parsed.peers ||
      typeof parsed.peers !== 'object' ||
      Array.isArray(parsed.peers)
    ) {
      throw new Error('Unsupported desktop manager state schema version');
    }
    const seq = parsed.manifestPolicy?.minAcceptedSequence;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
      throw new Error('Invalid persisted manifestPolicy.minAcceptedSequence');
    }
    const channel = parsed.manifestPolicy?.channel;
    if (channel !== 'stable' && channel !== 'beta') {
      throw new Error('Invalid persisted manifestPolicy.channel');
    }
    let minSecurityVersion: string | undefined;
    if (parsed.manifestPolicy?.minSecurityVersion !== undefined) {
      if (typeof parsed.manifestPolicy.minSecurityVersion !== 'string') {
        throw new Error('Invalid persisted manifestPolicy.minSecurityVersion');
      }
      // Validate strict semver syntax (throws if malformed)
      compareSemver(parsed.manifestPolicy.minSecurityVersion, '0.0.0');
      minSecurityVersion = parsed.manifestPolicy.minSecurityVersion.trim();
    }
    const rawToolbox = parsed.toolbox;
    const recentTools: ToolboxRecentToolEntryDto[] = [];
    if (rawToolbox && typeof rawToolbox === 'object' && Array.isArray(rawToolbox.recentTools)) {
      for (const entry of rawToolbox.recentTools) {
        if (
          entry &&
          typeof entry === 'object' &&
          isKnownDesktopToolId(entry.toolId) &&
          typeof entry.lastUsedAt === 'string' &&
          Number.isFinite(Date.parse(entry.lastUsedAt))
        ) {
          recentTools.push({
            toolId: entry.toolId,
            lastUsedAt: entry.lastUsedAt,
            useCount:
              typeof entry.useCount === 'number' &&
              Number.isInteger(entry.useCount) &&
              entry.useCount > 0
                ? entry.useCount
                : 1,
          });
        }
      }
    }
    const pinnedTools: DesktopToolIdDto[] = [];
    if (rawToolbox && typeof rawToolbox === 'object' && Array.isArray(rawToolbox.pinnedTools)) {
      for (const toolId of rawToolbox.pinnedTools) {
        if (isKnownDesktopToolId(toolId) && !pinnedTools.includes(toolId)) {
          pinnedTools.push(toolId);
        }
      }
    }
    const pinToolboxToOverview =
      rawToolbox && typeof rawToolbox === 'object' && rawToolbox.pinToolboxToOverview === true;
    const lastFileTransferPeerId =
      rawToolbox &&
      typeof rawToolbox === 'object' &&
      typeof rawToolbox.lastFileTransferPeerId === 'string' &&
      rawToolbox.lastFileTransferPeerId.trim()
        ? rawToolbox.lastFileTransferPeerId.trim()
        : undefined;
    return {
      version: 1,
      ...(typeof parsed.hostStateDir === 'string' ? { hostStateDir: parsed.hostStateDir } : {}),
      ...(parsed.hostAutoInstallSuppressed === true ? { hostAutoInstallSuppressed: true } : {}),
      peers: parsed.peers,
      grantCiphertexts: parsed.grantCiphertexts ?? {},
      inboundAliases: parsed.inboundAliases ?? {},
      lastInboundSnapshot: parsed.lastInboundSnapshot ?? { checkedAt: null, bindings: [] },
      manifestPolicy: {
        channel,
        minAcceptedSequence: seq,
        ...(minSecurityVersion ? { minSecurityVersion } : {}),
      },
      ...(recentTools.length > 0 ||
      pinnedTools.length > 0 ||
      pinToolboxToOverview ||
      lastFileTransferPeerId
        ? {
            toolbox: {
              recentTools,
              ...(pinnedTools.length > 0 ? { pinnedTools } : {}),
              ...(pinToolboxToOverview ? { pinToolboxToOverview: true } : {}),
              ...(lastFileTransferPeerId ? { lastFileTransferPeerId } : {}),
            },
          }
        : {}),
      diagnostics: Array.isArray(parsed.diagnostics)
        ? parsed.diagnostics.slice(0, MAX_DIAGNOSTICS)
        : [],
    };
  }

  private load(): DesktopManagerPersistedState {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return defaultState();
      }
      this.corruptedBackupNote =
        error instanceof Error ? redactDiagnosticText(error.message) : '状态文件不可读';
      this.sequencePersistenceUncertain = true;
      return defaultState();
    }
    try {
      return this.parseStrictPersistedState(raw);
    } catch (error) {
      // Preserve corrupted file on disk and freeze anti-replay candidate publication until floor is confirmed!
      this.corruptedBackupNote =
        error instanceof Error ? redactDiagnosticText(error.message) : '状态文件损坏';
      this.sequencePersistenceUncertain = true;
      return defaultState();
    }
  }

  private persist(): void {
    if (this.corruptedBackupNote) {
      // Do not overwrite an unrecovered corrupted state file automatically.
      throw new Error(
        `本机配置状态文件存在异常（${this.corruptedBackupNote}），已保留原文件现场，请先备份或重置后再写入`,
      );
    }
    if (this.sequencePersistenceUncertain) {
      throw new Error('防重放序号落盘状态待确认，已暂停全量写入以避免覆盖更高的已落盘下限');
    }
    writeAtomicPrivateFile(this.filePath, JSON.stringify(this.state, null, 2) + '\n');
  }

  getHostStateDir() {
    return this.state.hostStateDir;
  }

  rememberHostStateDir(directory: string) {
    if (this.state.hostStateDir === directory) return;
    this.state.hostStateDir = directory;
    this.persist();
  }

  isHostAutoInstallSuppressed(): boolean {
    return this.state.hostAutoInstallSuppressed === true;
  }

  setHostAutoInstallSuppressed(suppressed: boolean): void {
    const next = suppressed ? true : undefined;
    if (this.state.hostAutoInstallSuppressed === next) return;
    if (next) {
      this.state.hostAutoInstallSuppressed = true;
    } else {
      delete this.state.hostAutoInstallSuppressed;
    }
    this.persist();
  }

  getCorruptedNote(): string | undefined {
    return this.corruptedBackupNote;
  }

  protectSecret(plain: string): string {
    if (!this.secrets.isAvailable()) {
      throw Object.assign(new Error('操作系统安全凭据存储当前已锁定或不可用，已暂停敏感写入'), {
        code: 'SAFE_STORAGE_UNAVAILABLE',
      });
    }
    return this.secrets.encrypt(plain);
  }

  revealSecret(cipherBase64: string | undefined): string | null {
    if (!cipherBase64) return null;
    if (!this.secrets.isAvailable()) {
      throw Object.assign(new Error('操作系统安全凭据存储已锁定，原密文已保留，请解锁后重试'), {
        code: 'SAFE_STORAGE_LOCKED',
      });
    }
    return this.secrets.decrypt(cipherBase64);
  }

  hasGrantCode(key: string): boolean {
    return typeof this.state.grantCiphertexts?.[key] === 'string';
  }

  saveGrantCode(key: string, code: string): boolean {
    const previous = this.state.grantCiphertexts ?? {};
    try {
      if (!this.grantProtector.isAvailable()) return false;
      const plaintext = JSON.stringify({ key, code });
      const encrypted = this.grantProtector.encrypt(plaintext);
      if (!encrypted || encrypted.includes(code)) return false;
      this.state.grantCiphertexts = { ...previous, [key]: encrypted };
      this.persist();
      return true;
    } catch {
      // The Host has already issued the code. Never repeat issuance on a vault failure.
      this.state.grantCiphertexts = previous;
      return false;
    }
  }

  copyGrantCode(key: string, prefix: string, copy: (value: string) => void): void {
    const encrypted = this.state.grantCiphertexts?.[key];
    if (!encrypted)
      throw new Error('此授权码未在本机加密保存，无法恢复。可新建授权码，原有绑定仍有效。');
    try {
      if (!this.grantProtector.isAvailable()) throw new Error();
      const entry = JSON.parse(this.grantProtector.decrypt(encrypted));
      if (
        entry.key !== key ||
        typeof entry.code !== 'string' ||
        !/^ah[pt]_[A-Za-z0-9_-]{32}$/.test(entry.code) ||
        !entry.code.startsWith(prefix)
      )
        throw new Error();
      copy(entry.code);
    } catch {
      throw new Error('无法复制授权码。请检查本机安全存储和剪贴板，若密钥已丢失请新建授权码。');
    }
  }

  forgetGrantCodes(keys: readonly string[]): void {
    const all = this.state.grantCiphertexts;
    if (!all || !keys.some((key) => Object.hasOwn(all, key))) return;
    for (const key of keys) delete all[key];
    try {
      this.persist();
    } catch {
      // Authoritative revocation always takes precedence. Retry cleanup on the next load.
    }
  }

  listPeers(): StoredPeerRecord[] {
    return Object.values(this.state.peers);
  }

  getPeer(id: string): StoredPeerRecord | undefined {
    return this.state.peers[id];
  }

  upsertPeer(record: StoredPeerRecord): StoredPeerRecord {
    this.state.peers[record.id] = record;
    this.persist();
    return record;
  }

  removePeer(id: string): boolean {
    if (!this.state.peers[id]) return false;
    delete this.state.peers[id];
    this.persist();
    return true;
  }

  toPeerDto(record: StoredPeerRecord): PeerComputerDto {
    return {
      id: record.id,
      agentId: record.agentId,
      name: record.name,
      ...(record.alias ? { alias: record.alias } : {}),
      target: record.target,
      connectionMode: record.connectionMode,
      fingerprint: record.fingerprint,
      ...(record.trustedFingerprint ? { trustedFingerprint: record.trustedFingerprint } : {}),
      certificateChanged: record.certificateChanged,
      routes: record.routes,
      ...(record.relayRoute ? { relayRoute: record.relayRoute } : {}),
      discoveryStatus: record.discoveryStatus,
      reachabilityStatus: record.reachabilityStatus,
      connectionStatus: record.connectionStatus,
      authorizationStatus: record.authorizationStatus,
      ...(record.devicePublicKeySha256
        ? { devicePublicKeySha256: record.devicePublicKeySha256 }
        : {}),
      ...(record.pendingClaim ? { pendingClaim: record.pendingClaim } : {}),
      capabilities: record.capabilities,
      ...(record.authorizationMeta ? { authorizationMeta: record.authorizationMeta } : {}),
      ...(record.lastVerifiedAt ? { lastVerifiedAt: record.lastVerifiedAt } : {}),
      ...(record.lastError ? { lastError: redactDiagnosticText(record.lastError) } : {}),
      ...(record.lastErrorCode ? { lastErrorCode: record.lastErrorCode } : {}),
    };
  }

  getInboundAliases(): Record<string, string> {
    return { ...this.state.inboundAliases };
  }

  setInboundAlias(publicKeySha256: string, alias: string): void {
    const trimmed = alias.trim().slice(0, 64);
    if (!trimmed) delete this.state.inboundAliases[publicKeySha256];
    else this.state.inboundAliases[publicKeySha256] = trimmed;
    this.persist();
  }

  saveLastInboundSnapshot(snapshot: {
    checkedAt: string | null;
    bindings: InboundBindingViewDto[];
    legacyNotice?: string;
  }): void {
    this.state.lastInboundSnapshot = snapshot;
    this.persist();
  }

  getLastInboundSnapshot(): DesktopManagerPersistedState['lastInboundSnapshot'] {
    return this.state.lastInboundSnapshot;
  }

  getManifestPolicy(): DesktopManagerPersistedState['manifestPolicy'] {
    return { ...this.state.manifestPolicy };
  }

  private readStrictPersistedState(): DesktopManagerPersistedState | null {
    try {
      if (process.platform === 'win32') prepareManagerState(this.directory);
      const raw = readFileSync(this.filePath, 'utf8');
      return this.parseStrictPersistedState(raw);
    } catch {
      return null;
    }
  }

  isSequencePersistenceUncertain(): boolean {
    return this.sequencePersistenceUncertain;
  }

  private static maxSemver(a?: string, b?: string): string | undefined {
    if (!a) return b;
    if (!b) return a;
    return compareSemver(a, b) >= 0 ? a : b;
  }

  confirmPersistedSequenceFloor(): boolean {
    if (!this.sequencePersistenceUncertain) return true;
    const strictState = this.readStrictPersistedState();
    if (!strictState) return false;
    const mergedMinSec = DesktopManagerStore.maxSemver(
      this.state.manifestPolicy.minSecurityVersion,
      strictState.manifestPolicy.minSecurityVersion,
    );
    this.state = {
      ...strictState,
      manifestPolicy: {
        channel: strictState.manifestPolicy.channel,
        minAcceptedSequence: Math.max(
          this.state.manifestPolicy.minAcceptedSequence,
          strictState.manifestPolicy.minAcceptedSequence,
        ),
        ...(mergedMinSec ? { minSecurityVersion: mergedMinSec } : {}),
      },
    };
    delete this.corruptedBackupNote;
    this.sequencePersistenceUncertain = false;
    return true;
  }

  updateMinAcceptedSequence(seq: number, candidateMinSecurityVersion?: string): void {
    const prevSeq = this.state.manifestPolicy.minAcceptedSequence;
    const prevMinSec = this.state.manifestPolicy.minSecurityVersion;
    const nextSeq = Math.max(prevSeq, seq);
    const nextMinSec = candidateMinSecurityVersion
      ? DesktopManagerStore.maxSemver(prevMinSec, candidateMinSecurityVersion)
      : prevMinSec;
    if (nextSeq > prevSeq || nextMinSec !== prevMinSec) {
      this.state.manifestPolicy.minAcceptedSequence = nextSeq;
      if (nextMinSec) {
        this.state.manifestPolicy.minSecurityVersion = nextMinSec;
      }
      try {
        this.persist();
        this.sequencePersistenceUncertain = false;
      } catch (error) {
        const strictState = this.readStrictPersistedState();
        if (strictState) {
          this.state.manifestPolicy.minAcceptedSequence = Math.max(
            prevSeq,
            strictState.manifestPolicy.minAcceptedSequence,
          );
          const restoredMinSec = DesktopManagerStore.maxSemver(
            prevMinSec,
            strictState.manifestPolicy.minSecurityVersion,
          );
          if (restoredMinSec) {
            this.state.manifestPolicy.minSecurityVersion = restoredMinSec;
          } else {
            delete this.state.manifestPolicy.minSecurityVersion;
          }
          this.sequencePersistenceUncertain = false;
        } else {
          // Disk state could not be strictly confirmed: freeze all full-store writes (including diagnostics)
          // so a later write can NEVER clobber a potentially higher already-committed floor!
          this.state.manifestPolicy.minAcceptedSequence = prevSeq;
          if (prevMinSec) {
            this.state.manifestPolicy.minSecurityVersion = prevMinSec;
          } else {
            delete this.state.manifestPolicy.minSecurityVersion;
          }
          this.sequencePersistenceUncertain = true;
        }
        throw error;
      }
    }
  }

  addDiagnostic(entry: Omit<DiagnosticEntryDto, 'id' | 'timestamp'>): DiagnosticEntryDto {
    const safe: DiagnosticEntryDto = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      scope: entry.scope,
      stage: entry.stage,
      level: entry.level,
      message: redactDiagnosticText(entry.message),
      ...(entry.targetHostId ? { targetHostId: entry.targetHostId } : {}),
      ...(entry.operationId ? { operationId: entry.operationId } : {}),
    };
    this.state.diagnostics = [safe, ...this.state.diagnostics].slice(0, MAX_DIAGNOSTICS);
    try {
      this.persist();
    } catch {
      /* Diagnostics must not throw when storage is locked/corrupted. */
    }
    return safe;
  }

  getToolboxState(): ToolboxStateDto {
    const tb = this.state.toolbox;
    return {
      recentTools: tb ? [...tb.recentTools] : [],
      pinnedTools: tb?.pinnedTools ? [...tb.pinnedTools] : [],
      pinToolboxToOverview: tb?.pinToolboxToOverview === true,
      ...(tb?.lastFileTransferPeerId ? { lastFileTransferPeerId: tb.lastFileTransferPeerId } : {}),
    };
  }

  toggleToolPin(toolId: DesktopToolIdDto): ToolboxStateDto {
    const prevPinned = this.state.toolbox?.pinnedTools ?? [];
    const nextPinned = prevPinned.includes(toolId)
      ? prevPinned.filter((id) => id !== toolId)
      : [...prevPinned, toolId];
    this.state.toolbox = {
      ...(this.state.toolbox ?? { recentTools: [] }),
      pinnedTools: nextPinned,
    };
    try {
      this.persist();
    } catch {
      /* Non-fatal UI preference update. */
    }
    return this.getToolboxState();
  }

  setToolboxPinnedToOverview(pinned: boolean): ToolboxStateDto {
    this.state.toolbox = {
      ...(this.state.toolbox ?? { recentTools: [] }),
      pinToolboxToOverview: Boolean(pinned),
    };
    try {
      this.persist();
    } catch {
      /* Non-fatal UI preference update. */
    }
    return this.getToolboxState();
  }

  recordToolUsage(toolId: DesktopToolIdDto): ToolboxStateDto {
    const now = new Date().toISOString();
    const prev = this.state.toolbox?.recentTools ?? [];
    const existing = prev.find((item) => item.toolId === toolId);
    const nextEntry: ToolboxRecentToolEntryDto = {
      toolId,
      lastUsedAt: now,
      useCount: (existing?.useCount ?? 0) + 1,
    };
    const nextList = [nextEntry, ...prev.filter((item) => item.toolId !== toolId)].slice(0, 16);
    this.state.toolbox = {
      ...(this.state.toolbox ?? { recentTools: [] }),
      recentTools: nextList,
    };
    try {
      this.persist();
    } catch {
      /* Tool usage telemetry must not fail UX if storage is locked. */
    }
    return this.getToolboxState();
  }

  setLastFileTransferPeerId(peerId: string): void {
    const trimmed = peerId.trim();
    if (!trimmed) return;
    if (this.state.toolbox?.lastFileTransferPeerId === trimmed) return;
    this.state.toolbox = {
      ...(this.state.toolbox ?? { recentTools: [] }),
      lastFileTransferPeerId: trimmed,
    };
    try {
      this.persist();
    } catch {
      /* Non-fatal preference update. */
    }
  }

  getDiagnostics(): readonly DiagnosticEntryDto[] {
    return this.state.diagnostics;
  }

  exportRedactedDiagnostics(): { filename: string; count: number; bytes: number } {
    const exportsDir = join(this.directory, 'diagnostic-exports');
    ensurePrivateDirectory(exportsDir);
    const stamp = new Date()
      .toISOString()
      .replaceAll(':', '-')
      .replace(/\.\d+Z$/, 'Z');
    const filename = `host-manager-diagnostics-${stamp}.json`;
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      redacted: true,
      entries: this.state.diagnostics.map((entry) => ({
        ...entry,
        message: redactDiagnosticText(entry.message),
      })),
    };
    const content = JSON.stringify(payload, null, 2) + '\n';
    writeAtomicPrivateFile(join(exportsDir, filename), content);
    return {
      filename,
      count: payload.entries.length,
      bytes: Buffer.byteLength(content, 'utf8'),
    };
  }
}
