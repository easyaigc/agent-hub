import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { createRequire } from 'node:module';

const nodeRequire = createRequire(import.meta.url);
function getElectronModule(): typeof import('electron') | null {
  if (!process.versions.electron) return null;
  try {
    return nodeRequire('electron') as typeof import('electron');
  } catch {
    return null;
  }
}
import { ensurePrivateDirectory, writeAtomicPrivateFile } from '@codex-manage/service-runtime';
import {
  createDefaultKdfParams,
  DEFAULT_AUTO_TYPE_SEQUENCE,
  DEFAULT_PASSPHRASE_OPTIONS,
  DEFAULT_RANDOM_PASSWORD_OPTIONS,
  DEFAULT_VAULT_SETTINGS,
  decryptVaultEnvelopeWithPassword,
  deriveVaultKey,
  encryptVaultPayloadWithKey,
  estimatePasswordStrength,
  generatePassphrase,
  generateRandomPassword,
  generateTotpCode,
  importVaultData,
  isItemVisibleToCli,
  isValidVaultCliAccessPolicy,
  isValidVaultItemAgentAccess,
  isValidVaultItemCategory,
  isValidVaultUrlMatchMode,
  matchVaultItemsForApp,
  matchVaultItemsForOrigin,
  normalizeVaultCliSettings,
  normalizeVaultSettings,
  parseVaultEnvelope,
  resolveEffectiveBlindAccess,
  resolveEffectiveProcessAccess,
  sanitizeUrlOriginForCli,
  summarizeVaultItems,
  wipeBuffer,
  type FrontmostAppContext,
  type ImportFormat,
  type PassphraseOptions,
  type PasswordStrengthResult,
  type RandomPasswordOptions,
  type TotpCodeResult,
  type VaultAppBinding,
  type VaultCliAuditEntry,
  type VaultCliCatalogItem,
  type VaultCliCatalogUrlOrigin,
  type VaultCliLockedCatalogResult,
  type VaultCliLockedIndexV1,
  type VaultCliSettings,
  type VaultEnvelopeV1,
  type VaultItemAgentAccess,
  type VaultItemPatchInput,
  type VaultItemRecord,
  type VaultKdfParamsScrypt,
  type VaultPayloadV1,
  type VaultSettings,
} from './vault-core/index.js';
import type {
  QuickFillContextDto,
  QuickFillExecuteInputDto,
  QuickFillExecuteResultDto,
  VaultAutofillStatusDto,
  VaultClipboardStatusDto,
  VaultCopyFieldKind,
  VaultImportResultDto,
  VaultRevealedSecretDto,
  VaultSnapshotDto,
  VaultUpsertItemInputDto,
} from '../shared/ipc-contract.js';
import {
  buildAutoTypeSteps,
  resolveAutofillHelperPath,
  VaultAutofillBridge,
} from './vault-autofill-bridge.js';
import {
  VaultCliServer,
  type VaultCliApprovalDecision,
  type VaultCliApprovalPromptRequest,
} from './vault-cli-server.js';
import {
  getBrowserManifestTargets,
  resolveExtensionBundleDir,
  resolveStableNmProxyPath,
  VaultNativeMessagingServer,
} from './vault-nm-server.js';

export interface VaultServiceOptions {
  stateDir: string;
  configDir: string;
  onStateChanged?: (snapshot: VaultSnapshotDto) => void;
  onQuickFillShortcutChanged?: (shortcut: string) => boolean;
  onContentProtectionChanged?: (enabled: boolean) => void;
  getParentWindow?: () => BrowserWindow | null;
  requestUnlockUi?: () => void;
  allowTestEnvOverrides?: boolean;
  cliApprovalPrompter?: (req: VaultCliApprovalPromptRequest) => Promise<VaultCliApprovalDecision>;
}

const VAULT_FILENAME = 'vault-v1.ahvault';
const CLI_GATE_FILENAME = 'vault-cli-gate.json';
const CLI_INDEX_FILENAME = 'vault-cli-index.json';
const MAX_CLI_AUDIT_ENTRIES = 200;
const MAX_LOCKED_AUDIT_ENTRIES = 50;

export function buildCliCatalogItem(
  item: VaultItemRecord,
  cliSettings: VaultCliSettings,
): VaultCliCatalogItem {
  const agentAccess: VaultItemAgentAccess = isValidVaultItemAgentAccess(item.agentAccess)
    ? item.agentAccess
    : 'inherit';
  return {
    id: item.id,
    category: item.category,
    title: item.title,
    favorite: Boolean(item.favorite),
    username: item.username,
    hasPassword: item.password.length > 0,
    hasTotp: Boolean(item.totpSecret && item.totpSecret.trim().length > 0),
    hasNotes: item.notes.trim().length > 0,
    urlOrigins: item.urls.map((u) => ({
      origin: sanitizeUrlOriginForCli(u.url),
      matchMode: isValidVaultUrlMatchMode(u.matchMode) ? u.matchMode : 'origin',
    })),
    apps: item.apps.map((a) => ({
      platform: a.platform === 'win32' ? 'win32' : 'darwin',
      appIdentifier: a.appIdentifier,
      displayName: a.displayName,
      ...(a.windowTitleContains ? { windowTitleContains: a.windowTitleContains } : {}),
    })),
    tags: [...item.tags],
    agentAccess,
    effectiveBlindAccess: resolveEffectiveBlindAccess(agentAccess, cliSettings),
    effectiveProcessAccess: resolveEffectiveProcessAccess(agentAccess, cliSettings),
    updatedAt: item.updatedAt,
    ...(item.lastUsedAt ? { lastUsedAt: item.lastUsedAt } : {}),
  };
}

function sanitizeParsedCatalogItem(raw: unknown): VaultCliCatalogItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== 'string' ||
    !obj.id.trim() ||
    !isValidVaultItemCategory(obj.category) ||
    typeof obj.title !== 'string' ||
    typeof obj.username !== 'string' ||
    typeof obj.updatedAt !== 'string'
  ) {
    return null;
  }
  const agentAccess: VaultItemAgentAccess = isValidVaultItemAgentAccess(obj.agentAccess)
    ? obj.agentAccess
    : 'inherit';
  // Defense-in-depth: never expose deny items even if an index file was tampered with
  if (agentAccess === 'deny') return null;

  const urlOrigins: VaultCliCatalogUrlOrigin[] = Array.isArray(obj.urlOrigins)
    ? obj.urlOrigins
        .filter((u): u is Record<string, unknown> => Boolean(u && typeof u === 'object'))
        .map((u) => ({
          origin: typeof u.origin === 'string' ? sanitizeUrlOriginForCli(u.origin) : '',
          matchMode: isValidVaultUrlMatchMode(u.matchMode) ? u.matchMode : 'origin',
        }))
        .filter((u) => u.origin.length > 0)
    : [];

  const apps: VaultAppBinding[] = Array.isArray(obj.apps)
    ? obj.apps
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
        .map((a) => ({
          platform: a.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
          appIdentifier: typeof a.appIdentifier === 'string' ? a.appIdentifier.trim() : '',
          displayName:
            typeof a.displayName === 'string' && a.displayName.trim()
              ? a.displayName.trim()
              : typeof a.appIdentifier === 'string'
                ? a.appIdentifier.trim()
                : '',
          ...(typeof a.windowTitleContains === 'string' && a.windowTitleContains.trim()
            ? { windowTitleContains: a.windowTitleContains.trim() }
            : {}),
        }))
        .filter((a) => a.appIdentifier.length > 0)
    : [];

  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];

  return {
    id: obj.id,
    category: obj.category,
    title: obj.title,
    favorite: Boolean(obj.favorite),
    username: obj.username,
    hasPassword: Boolean(obj.hasPassword),
    hasTotp: Boolean(obj.hasTotp),
    hasNotes: Boolean(obj.hasNotes),
    urlOrigins,
    apps,
    tags,
    agentAccess,
    effectiveBlindAccess: isValidVaultCliAccessPolicy(obj.effectiveBlindAccess)
      ? obj.effectiveBlindAccess
      : 'ask',
    effectiveProcessAccess: isValidVaultCliAccessPolicy(obj.effectiveProcessAccess)
      ? obj.effectiveProcessAccess
      : 'ask',
    updatedAt: obj.updatedAt,
    ...(typeof obj.lastUsedAt === 'string' && obj.lastUsedAt ? { lastUsedAt: obj.lastUsedAt } : {}),
  };
}

/**
 * Main-process zero-knowledge Password Vault service.
 * Security invariants:
 * - Master key & decrypted payload NEVER leave Electron Main process.
 * - List summaries NEVER include plaintext passwords or TOTP secrets.
 * - Session Touch ID re-unlock uses a RAM-only ephemeral wrapping key (NEVER written to disk or macOS Keychain).
 * - Cold start always requires the Master Password.
 * - Every lock increments `lockGeneration`, invalidating any in-flight async operations.
 */
export class VaultService {
  readonly vaultFilePath: string;
  readonly cliGateFilePath: string;
  readonly cliIndexFilePath: string;
  readonly autofillBridge = new VaultAutofillBridge();
  readonly nmServer: VaultNativeMessagingServer;
  readonly cliServer: VaultCliServer;

  private unlockedPayload: VaultPayloadV1 | null = null;
  private activeVaultKey: Buffer | null = null;
  private activeKdf: VaultKdfParamsScrypt | null = null;
  private activeRevision = 0;

  // RAM-only session Touch ID state (never persisted to disk or Keychain)
  private sessionWrapKey: Buffer | null = null;
  private sessionWrappedVaultKey: { iv: Buffer; tag: Buffer; ciphertext: Buffer } | null = null;

  private lockGeneration = 0;
  private policyVersion = 1;
  private autoLockTimer: NodeJS.Timeout | null = null;
  private quickFillRegistered = false;
  private lastAccessibilityTrusted: boolean | null = null;

  private clipboardTimer: NodeJS.Timeout | null = null;
  private clipboardToken: number | null = null;
  private clipboardFallbackHash: string | null = null;
  private clipboardStatus: VaultClipboardStatusDto = { active: false };

  private lastFrontmostContext: FrontmostAppContext | null = null;
  private sleepHandlersBound = false;

  private cliApprovals = new Map<
    string,
    { expiresAtMs: number; vaultId: string; lockGeneration: number; policyVersion: number }
  >();
  private lockedCliAudit: VaultCliAuditEntry[] = [];
  private lockListeners = new Set<() => void>();
  private unlockListeners = new Set<() => void>();

  constructor(private readonly options: VaultServiceOptions) {
    this.vaultFilePath = join(options.stateDir, VAULT_FILENAME);
    this.cliGateFilePath = join(options.stateDir, CLI_GATE_FILENAME);
    this.cliIndexFilePath = join(options.stateDir, CLI_INDEX_FILENAME);
    this.nmServer = new VaultNativeMessagingServer(options.configDir, {
      getLockStatus: () => ({
        initialized: this.isInitialized(),
        locked: this.isLocked(),
      }),
      queryForOrigin: (origin) => this.queryBrowserMatches(origin),
      requestFillCredentials: (params) => this.fulfillBrowserFill(params),
      saveFromBrowser: (params) => this.saveCredentialFromBrowser(params),
      generateStrongPassword: () => generateRandomPassword(DEFAULT_RANDOM_PASSWORD_OPTIONS),
      onPairingsChanged: () => this.emitChanged(),
    });
    this.cliServer = new VaultCliServer({
      configDir: options.configDir,
      vaultService: this,
      allowTestEnvOverrides: options.allowTestEnvOverrides,
      getParentWindow: options.getParentWindow,
      requestUnlockUi: options.requestUnlockUi,
      approvalPrompter: options.cliApprovalPrompter,
    });
  }

  async start(): Promise<void> {
    this.bindPowerMonitor();
    try {
      await this.nmServer.start();
    } catch {
      // Non-fatal if another instance holds the bridge socket
    }
    try {
      await this.cliServer.start();
    } catch {
      // Non-fatal if another instance holds the CLI bridge socket
    }
    const front = await this.autofillBridge.inspectFrontmostApp().catch(() => null);
    if (front && typeof front.accessibilityTrusted === 'boolean') {
      this.lastAccessibilityTrusted = front.accessibilityTrusted;
    }
  }

  async stop(): Promise<void> {
    this.lock(true);
    this.clearClipboardTimerOnly();
    await this.cliServer.stop();
    await this.nmServer.stop();
  }

  onLock(listener: () => void): () => void {
    this.lockListeners.add(listener);
    return () => {
      this.lockListeners.delete(listener);
    };
  }

  onUnlock(listener: () => void): () => void {
    this.unlockListeners.add(listener);
    return () => {
      this.unlockListeners.delete(listener);
    };
  }

  getLockGeneration(): number {
    return this.lockGeneration;
  }

  getPolicyVersion(): number {
    return this.policyVersion;
  }

  getVaultId(): string | null {
    return this.unlockedPayload?.vaultId ?? null;
  }

  getCliSettings(): VaultCliSettings {
    return normalizeVaultCliSettings(this.unlockedPayload?.settings?.cli);
  }

  getLockedCliGate(): {
    enabled: boolean;
    allowPromptUnlock: boolean;
    allowLockedMetadataList: boolean;
  } {
    if (!this.isLocked() && this.unlockedPayload) {
      const cli = this.getCliSettings();
      return {
        enabled: cli.enabled,
        allowPromptUnlock: cli.allowPromptUnlock,
        allowLockedMetadataList: cli.allowLockedMetadataList,
      };
    }
    try {
      if (!existsSync(this.cliGateFilePath)) {
        // Conservative default when gate file is absent: CLI enabled, locked catalog allowed if synced,
        // do not auto-popup unlock until verified
        return { enabled: true, allowPromptUnlock: false, allowLockedMetadataList: true };
      }
      const parsed = JSON.parse(readFileSync(this.cliGateFilePath, 'utf8')) as {
        enabled?: unknown;
        allowPromptUnlock?: unknown;
        allowLockedMetadataList?: unknown;
      };
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
        allowPromptUnlock:
          typeof parsed.allowPromptUnlock === 'boolean' ? parsed.allowPromptUnlock : false,
        allowLockedMetadataList:
          typeof parsed.allowLockedMetadataList === 'boolean'
            ? parsed.allowLockedMetadataList
            : true,
      };
    } catch {
      return { enabled: true, allowPromptUnlock: false, allowLockedMetadataList: true };
    }
  }

  private removeLockedCliIndexFile(): void {
    try {
      if (existsSync(this.cliIndexFilePath)) {
        unlinkSync(this.cliIndexFilePath);
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  private syncLockedCliArtifacts(): void {
    if (!this.unlockedPayload) return;
    const cli = this.getCliSettings();
    try {
      ensurePrivateDirectory(this.options.stateDir);
      writeAtomicPrivateFile(
        this.cliGateFilePath,
        JSON.stringify(
          {
            version: 1,
            enabled: Boolean(cli.enabled),
            allowPromptUnlock: Boolean(cli.allowPromptUnlock),
            allowLockedMetadataList: Boolean(cli.allowLockedMetadataList),
          },
          null,
          2,
        ) + '\n',
      );
    } catch {
      // Non-fatal; encrypted vault remains authoritative once unlocked
    }

    if (!cli.enabled || !cli.allowLockedMetadataList) {
      this.removeLockedCliIndexFile();
      return;
    }

    try {
      const allActive = this.unlockedPayload.items.filter((i) => !i.deletedAt);
      const visible = allActive.filter((i) => isItemVisibleToCli(i, cli));
      const indexDoc: VaultCliLockedIndexV1 = {
        version: 1,
        vaultId: this.unlockedPayload.vaultId,
        revision: this.activeRevision,
        updatedAt: this.unlockedPayload.updatedAt,
        hiddenDeniedCount: allActive.length - visible.length,
        items: visible.map((i) => buildCliCatalogItem(i, cli)),
      };
      ensurePrivateDirectory(this.options.stateDir);
      writeAtomicPrivateFile(this.cliIndexFilePath, JSON.stringify(indexDoc, null, 2) + '\n');
    } catch {
      // Non-fatal; stale/missing index is detected by vaultId+revision check on read
    }
  }

  /**
   * Reads the non-secret CLI metadata index when the vault is locked.
   * Verifies private file permissions (POSIX 0600, non-symlink) and matches the
   * unencrypted header (vaultId + revision) of vault-v1.ahvault to prevent stale reads.
   */
  getLockedCliCatalog(): VaultCliLockedCatalogResult {
    if (!this.isInitialized()) {
      return { available: false, reason: 'not_initialized' };
    }
    const gate = this.getLockedCliGate();
    if (!gate.enabled) {
      return { available: false, reason: 'cli_disabled' };
    }
    if (!gate.allowLockedMetadataList) {
      return { available: false, reason: 'disabled_by_policy' };
    }
    if (!existsSync(this.cliIndexFilePath)) {
      return { available: false, reason: 'not_synced_yet' };
    }
    if (process.platform !== 'win32') {
      try {
        const st = lstatSync(this.cliIndexFilePath);
        const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
        if (
          !st.isFile() ||
          st.isSymbolicLink() ||
          (uid >= 0 && st.uid !== uid) ||
          (st.mode & 0o077) !== 0
        ) {
          return { available: false, reason: 'invalid_permissions' };
        }
      } catch {
        return { available: false, reason: 'invalid_permissions' };
      }
    }

    let envelope: VaultEnvelopeV1;
    try {
      envelope = this.readEnvelopeFromDisk();
    } catch {
      return { available: false, reason: 'corrupted' };
    }

    try {
      const parsed = JSON.parse(
        readFileSync(this.cliIndexFilePath, 'utf8'),
      ) as Partial<VaultCliLockedIndexV1>;
      if (
        !parsed ||
        parsed.version !== 1 ||
        typeof parsed.vaultId !== 'string' ||
        !Number.isInteger(parsed.revision) ||
        !Array.isArray(parsed.items)
      ) {
        return { available: false, reason: 'corrupted' };
      }
      if (parsed.vaultId !== envelope.vaultId || parsed.revision !== envelope.revision) {
        return { available: false, reason: 'stale_or_mismatched' };
      }
      const items: VaultCliCatalogItem[] = [];
      for (const rawItem of parsed.items) {
        const clean = sanitizeParsedCatalogItem(rawItem);
        if (clean) items.push(clean);
      }
      const hiddenDeniedCount =
        typeof parsed.hiddenDeniedCount === 'number' &&
        Number.isInteger(parsed.hiddenDeniedCount) &&
        parsed.hiddenDeniedCount >= 0
          ? parsed.hiddenDeniedCount
          : 0;
      return {
        available: true,
        vaultId: parsed.vaultId,
        revision: parsed.revision,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : envelope.updatedAt,
        hiddenDeniedCount,
        items,
      };
    } catch {
      return { available: false, reason: 'corrupted' };
    }
  }

  getUnlockedItemsReadOnly(): readonly VaultItemRecord[] {
    return this.unlockedPayload?.items ?? [];
  }

  getUnlockedItemByIdReadOnly(itemId: string): VaultItemRecord | undefined {
    return this.unlockedPayload?.items.find((i) => i.id === itemId);
  }

  buildCliApprovalCacheKey(action: string, parts: readonly string[]): string {
    return [
      this.unlockedPayload?.vaultId ?? 'none',
      String(this.lockGeneration),
      String(this.policyVersion),
      action,
      ...parts,
    ].join('\u001f');
  }

  hasValidCliApproval(cacheKey: string): boolean {
    const entry = this.cliApprovals.get(cacheKey);
    if (!entry) return false;
    if (
      Date.now() > entry.expiresAtMs ||
      entry.vaultId !== (this.unlockedPayload?.vaultId ?? '') ||
      entry.lockGeneration !== this.lockGeneration ||
      entry.policyVersion !== this.policyVersion
    ) {
      this.cliApprovals.delete(cacheKey);
      return false;
    }
    return true;
  }

  grantCliApproval(cacheKey: string, minutes: number): void {
    if (!this.unlockedPayload || minutes <= 0) return;
    this.cliApprovals.set(cacheKey, {
      expiresAtMs: Date.now() + minutes * 60 * 1000,
      vaultId: this.unlockedPayload.vaultId,
      lockGeneration: this.lockGeneration,
      policyVersion: this.policyVersion,
    });
    this.emitChanged();
  }

  getActiveCliApprovalsCount(): number {
    const now = Date.now();
    let count = 0;
    for (const [k, v] of this.cliApprovals.entries()) {
      if (
        now > v.expiresAtMs ||
        v.vaultId !== (this.unlockedPayload?.vaultId ?? '') ||
        v.lockGeneration !== this.lockGeneration ||
        v.policyVersion !== this.policyVersion
      ) {
        this.cliApprovals.delete(k);
      } else {
        count += 1;
      }
    }
    return count;
  }

  clearCliApprovals(): VaultSnapshotDto {
    this.cliApprovals.clear();
    this.policyVersion += 1;
    this.emitChanged();
    return this.getSnapshot();
  }

  getCliAuditEntries(): readonly VaultCliAuditEntry[] {
    if (!this.isLocked() && this.unlockedPayload) {
      return this.unlockedPayload.cliAudit ?? [];
    }
    return this.lockedCliAudit;
  }

  recordCliAudit(input: Omit<VaultCliAuditEntry, 'id' | 'timestamp'>): void {
    const entry: VaultCliAuditEntry = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...input,
    };
    if (!this.isLocked() && this.unlockedPayload) {
      try {
        this.commitUnlockedMutation((draft) => {
          const prev = Array.isArray(draft.cliAudit) ? draft.cliAudit : [];
          draft.cliAudit = [entry, ...prev].slice(0, MAX_CLI_AUDIT_ENTRIES);
        });
      } catch {
        // Non-fatal if audit disk persistence fails
      }
      return;
    }
    this.lockedCliAudit = [entry, ...this.lockedCliAudit].slice(0, MAX_LOCKED_AUDIT_ENTRIES);
  }

  touchItemLastUsed(itemId: string): void {
    if (this.isLocked() || !this.unlockedPayload) return;
    this.commitUnlockedMutation((draft) => {
      const target = draft.items.find((i) => i.id === itemId && !i.deletedAt);
      if (target) {
        target.lastUsedAt = new Date().toISOString();
      }
    });
  }

  setQuickFillRegistered(registered: boolean): void {
    this.quickFillRegistered = registered;
  }

  private bindPowerMonitor(): void {
    if (this.sleepHandlersBound) return;
    this.sleepHandlersBound = true;
    const onSystemLockOrSleep = () => {
      const settings = this.getEffectiveSettings();
      if (settings.lockOnSystemSleep && !this.isLocked()) {
        // Hard-lock on sleep/lock-screen: clear session Touch ID RAM key too
        this.lock(true);
      }
    };
    try {
      const electron = getElectronModule();
      electron?.powerMonitor?.on('suspend', onSystemLockOrSleep);
      electron?.powerMonitor?.on('lock-screen', onSystemLockOrSleep);
    } catch {
      // powerMonitor may not be available in headless unit tests
    }
  }

  isInitialized(): boolean {
    try {
      return existsSync(this.vaultFilePath) && statSync(this.vaultFilePath).isFile();
    } catch {
      return false;
    }
  }

  isLocked(): boolean {
    return !this.unlockedPayload || !this.activeVaultKey;
  }

  private isBiometricSupported(): boolean {
    if (process.platform !== 'darwin') return false;
    try {
      return Boolean(getElectronModule()?.systemPreferences?.canPromptTouchID?.());
    } catch {
      return false;
    }
  }

  private canBiometricReunlock(): boolean {
    return (
      this.isInitialized() &&
      this.isLocked() &&
      this.isBiometricSupported() &&
      this.sessionWrapKey !== null &&
      this.sessionWrappedVaultKey !== null
    );
  }

  private getEffectiveSettings(): VaultSettings {
    return normalizeVaultSettings(this.unlockedPayload?.settings ?? DEFAULT_VAULT_SETTINGS);
  }

  private resetAutoLockTimer(): void {
    if (this.autoLockTimer) {
      clearTimeout(this.autoLockTimer);
      this.autoLockTimer = null;
    }
    if (this.isLocked()) return;
    const minutes = this.getEffectiveSettings().autoLockMinutes;
    if (minutes > 0) {
      this.autoLockTimer = setTimeout(
        () => {
          this.lock(false);
        },
        minutes * 60 * 1000,
      );
      this.autoLockTimer.unref?.();
    }
  }

  private emitChanged(): void {
    this.options.onStateChanged?.(this.getSnapshot());
  }

  private readEnvelopeFromDisk(): VaultEnvelopeV1 {
    const raw = JSON.parse(readFileSync(this.vaultFilePath, 'utf8')) as unknown;
    return parseVaultEnvelope(raw);
  }

  private persistUnlockedVault(): void {
    if (!this.unlockedPayload || !this.activeVaultKey || !this.activeKdf) {
      throw new Error('VAULT_LOCKED');
    }
    ensurePrivateDirectory(this.options.stateDir);
    const now = new Date().toISOString();
    const nextRevision = this.activeRevision + 1;
    const candidatePayload: VaultPayloadV1 = {
      ...this.unlockedPayload,
      updatedAt: now,
    };
    const envelope = encryptVaultPayloadWithKey({
      payload: candidatePayload,
      vaultKey: this.activeVaultKey,
      kdf: this.activeKdf,
      revision: nextRevision,
      updatedAt: now,
    });
    writeAtomicPrivateFile(this.vaultFilePath, JSON.stringify(envelope, null, 2) + '\n');
    this.unlockedPayload.updatedAt = now;
    this.activeRevision = nextRevision;
    this.syncLockedCliArtifacts();
  }

  /**
   * Transactional mutation: clones unlocked payload, applies mutation to draft,
   * encrypts & atomically writes to disk FIRST, and only publishes to memory + UI on success.
   */
  private commitUnlockedMutation<T>(mutator: (draft: VaultPayloadV1) => T): T {
    if (!this.unlockedPayload || !this.activeVaultKey || !this.activeKdf) {
      throw new Error('VAULT_LOCKED');
    }
    const draft = structuredClone(this.unlockedPayload);
    const result = mutator(draft);
    ensurePrivateDirectory(this.options.stateDir);
    const now = new Date().toISOString();
    draft.updatedAt = now;
    const nextRevision = this.activeRevision + 1;
    const envelope = encryptVaultPayloadWithKey({
      payload: draft,
      vaultKey: this.activeVaultKey,
      kdf: this.activeKdf,
      revision: nextRevision,
      updatedAt: now,
    });
    writeAtomicPrivateFile(this.vaultFilePath, JSON.stringify(envelope, null, 2) + '\n');
    this.unlockedPayload = draft;
    this.activeRevision = nextRevision;
    this.syncLockedCliArtifacts();
    this.emitChanged();
    return result;
  }

  private refreshSessionBiometricKey(vaultKey: Buffer, settings: VaultSettings): void {
    this.clearSessionBiometricKey();
    if (!settings.sessionTouchIdEnabled || !this.isBiometricSupported()) {
      return;
    }
    const wrapKey = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', wrapKey, iv);
    const ciphertext = Buffer.concat([cipher.update(vaultKey), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.sessionWrapKey = wrapKey;
    this.sessionWrappedVaultKey = { iv, tag, ciphertext };
  }

  private clearSessionBiometricKey(): void {
    wipeBuffer(this.sessionWrapKey);
    this.sessionWrapKey = null;
    if (this.sessionWrappedVaultKey) {
      wipeBuffer(this.sessionWrappedVaultKey.iv);
      wipeBuffer(this.sessionWrappedVaultKey.tag);
      wipeBuffer(this.sessionWrappedVaultKey.ciphertext);
      this.sessionWrappedVaultKey = null;
    }
  }

  getAutofillStatus(): VaultAutofillStatusDto {
    const stableProxy = resolveStableNmProxyPath();
    return {
      platform:
        process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'win32' : 'other',
      helperAvailable: resolveAutofillHelperPath() !== null,
      accessibilityTrusted: process.platform === 'darwin' ? this.lastAccessibilityTrusted : null,
      quickFillShortcut: this.getEffectiveSettings().quickFillShortcut,
      quickFillRegistered: this.quickFillRegistered,
      nmProxyInstalled: existsSync(stableProxy),
      nmProxyPath: existsSync(stableProxy) ? stableProxy : null,
      extensionDirPath: resolveExtensionBundleDir(),
      browsers: getBrowserManifestTargets(),
      pairedClients: this.nmServer.listPairedClients(),
      pendingPairingCode: this.nmServer.getPendingPairingCode(),
    };
  }

  async refreshAutofillStatus(): Promise<VaultAutofillStatusDto> {
    if (process.platform === 'darwin') {
      const front = await this.autofillBridge.inspectFrontmostApp().catch(() => null);
      if (front && typeof front.accessibilityTrusted === 'boolean') {
        this.lastAccessibilityTrusted = front.accessibilityTrusted;
      }
    }
    return this.getAutofillStatus();
  }

  getSnapshot(): VaultSnapshotDto {
    const initialized = this.isInitialized();
    const locked = this.isLocked();
    const settings = this.getEffectiveSettings();
    const cliStatus = {
      running: this.cliServer.isRunning(),
      endpoint: this.cliServer.endpoint,
      activeApprovalsCount: this.getActiveCliApprovalsCount(),
    };

    if (locked || !this.unlockedPayload) {
      const gate = this.getLockedCliGate();
      return {
        initialized,
        locked: true,
        canBiometricReunlock: this.canBiometricReunlock(),
        biometricSupported: this.isBiometricSupported(),
        vaultFileLabel: '~/.config/agent-hub/desktop-manager/vault-v1.ahvault',
        itemCount: 0,
        settings: {
          ...settings,
          cli: {
            ...normalizeVaultCliSettings(settings.cli),
            enabled: gate.enabled,
            allowPromptUnlock: gate.allowPromptUnlock,
            allowLockedMetadataList: gate.allowLockedMetadataList,
          },
        },
        items: [],
        health: { totalActive: 0, weakIds: [], reusedIds: [], staleIds: [] },
        clipboard: this.clipboardStatus,
        autofill: this.getAutofillStatus(),
        cliStatus,
        recentCliAudit: this.lockedCliAudit.slice(0, 30),
      };
    }

    const cliSettings = this.getCliSettings();
    const { summaries, health } = summarizeVaultItems(
      this.unlockedPayload.items,
      Date.now(),
      cliSettings,
    );
    return {
      initialized: true,
      locked: false,
      canBiometricReunlock: false,
      biometricSupported: this.isBiometricSupported(),
      vaultFileLabel: '~/.config/agent-hub/desktop-manager/vault-v1.ahvault',
      itemCount: summaries.filter((s) => !s.deletedAt).length,
      settings,
      items: summaries,
      health,
      clipboard: this.clipboardStatus,
      autofill: this.getAutofillStatus(),
      cliStatus,
      recentCliAudit: (this.unlockedPayload.cliAudit ?? []).slice(0, 30),
    };
  }

  async initialize(masterPassword: string): Promise<VaultSnapshotDto> {
    if (this.isInitialized()) {
      throw new Error('密码箱已初始化，请直接解锁');
    }
    if (typeof masterPassword !== 'string' || masterPassword.length < 8) {
      throw new Error('主密码长度至少需要 8 位');
    }
    const genAtStart = this.lockGeneration;
    const kdf = createDefaultKdfParams();
    const vaultKey = await deriveVaultKey(masterPassword, kdf);
    if (genAtStart !== this.lockGeneration) {
      wipeBuffer(vaultKey);
      throw new Error('操作已取消');
    }
    const now = new Date().toISOString();
    const payload: VaultPayloadV1 = {
      schemaVersion: 1,
      vaultId: randomUUID(),
      createdAt: now,
      updatedAt: now,
      settings: normalizeVaultSettings(DEFAULT_VAULT_SETTINGS),
      items: [],
      cliAudit: [],
    };
    this.unlockedPayload = payload;
    this.activeVaultKey = vaultKey;
    this.activeKdf = kdf;
    this.activeRevision = 0;
    this.persistUnlockedVault();
    this.refreshSessionBiometricKey(vaultKey, payload.settings);
    this.resetAutoLockTimer();
    this.options.onContentProtectionChanged?.(payload.settings.contentProtectionEnabled);
    this.emitChanged();
    for (const l of this.unlockListeners) l();
    return this.getSnapshot();
  }

  async unlock(masterPassword: string): Promise<VaultSnapshotDto> {
    if (!this.isInitialized()) {
      throw new Error('密码箱尚未初始化，请先创建主密码');
    }
    if (typeof masterPassword !== 'string' || masterPassword.length === 0) {
      throw new Error('请输入主密码');
    }
    const genAtStart = this.lockGeneration;
    const envelope = this.readEnvelopeFromDisk();
    const { payload, vaultKey } = await decryptVaultEnvelopeWithPassword(envelope, masterPassword);
    if (genAtStart !== this.lockGeneration) {
      wipeBuffer(vaultKey);
      throw new Error('解锁已因锁定操作中止');
    }
    wipeBuffer(this.activeVaultKey);
    payload.settings = normalizeVaultSettings(payload.settings);
    if (!Array.isArray(payload.cliAudit)) payload.cliAudit = [];
    this.unlockedPayload = payload;
    this.activeVaultKey = vaultKey;
    this.activeKdf = envelope.kdf;
    this.activeRevision = envelope.revision;
    this.syncLockedCliArtifacts();
    this.refreshSessionBiometricKey(vaultKey, payload.settings);
    this.resetAutoLockTimer();
    this.options.onContentProtectionChanged?.(payload.settings.contentProtectionEnabled);
    this.emitChanged();
    for (const l of this.unlockListeners) l();
    return this.getSnapshot();
  }

  async unlockWithSessionBiometric(): Promise<VaultSnapshotDto> {
    if (!this.canBiometricReunlock() || !this.sessionWrapKey || !this.sessionWrappedVaultKey) {
      throw new Error('当前会话无法使用生物识别快捷解锁，请输入主密码');
    }
    const genAtStart = this.lockGeneration;
    const electron = getElectronModule();
    if (!electron?.systemPreferences?.promptTouchID) {
      throw new Error('当前环境不支持生物识别解锁');
    }
    await electron.systemPreferences.promptTouchID('解锁 Agent Hub 密码箱');
    if (
      genAtStart !== this.lockGeneration ||
      !this.sessionWrapKey ||
      !this.sessionWrappedVaultKey
    ) {
      throw new Error('生物识别解锁已失效，请输入主密码');
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.sessionWrapKey,
      this.sessionWrappedVaultKey.iv,
    );
    decipher.setAuthTag(this.sessionWrappedVaultKey.tag);
    const vaultKey = Buffer.concat([
      decipher.update(this.sessionWrappedVaultKey.ciphertext),
      decipher.final(),
    ]);
    try {
      const envelope = this.readEnvelopeFromDisk();
      const { decryptVaultEnvelopeWithKey } = await import('./vault-core/index.js');
      const payload = decryptVaultEnvelopeWithKey(envelope, vaultKey);
      payload.settings = normalizeVaultSettings(payload.settings);
      if (!Array.isArray(payload.cliAudit)) payload.cliAudit = [];
      this.unlockedPayload = payload;
      this.activeVaultKey = vaultKey;
      this.activeKdf = envelope.kdf;
      this.activeRevision = envelope.revision;
      this.syncLockedCliArtifacts();
      this.resetAutoLockTimer();
      this.options.onContentProtectionChanged?.(payload.settings.contentProtectionEnabled);
      this.emitChanged();
      for (const l of this.unlockListeners) l();
      return this.getSnapshot();
    } catch (err) {
      wipeBuffer(vaultKey);
      this.clearSessionBiometricKey();
      throw err;
    }
  }

  lock(clearSessionBiometric = false): VaultSnapshotDto {
    this.lockGeneration += 1;
    this.policyVersion += 1;
    this.cliApprovals.clear();
    if (this.autoLockTimer) {
      clearTimeout(this.autoLockTimer);
      this.autoLockTimer = null;
    }
    wipeBuffer(this.activeVaultKey);
    this.activeVaultKey = null;
    this.unlockedPayload = null;
    if (clearSessionBiometric) {
      this.clearSessionBiometricKey();
    }
    for (const l of this.lockListeners) {
      try {
        l();
      } catch {
        // Ignore
      }
    }
    this.options.onContentProtectionChanged?.(false);
    this.emitChanged();
    return this.getSnapshot();
  }

  async changeMasterPassword(
    currentMasterPassword: string,
    newMasterPassword: string,
  ): Promise<VaultSnapshotDto> {
    if (this.isLocked() || !this.unlockedPayload) {
      throw new Error('请先解锁密码箱');
    }
    if (typeof newMasterPassword !== 'string' || newMasterPassword.length < 8) {
      throw new Error('新主密码长度至少需要 8 位');
    }
    // Verify current master password against current disk envelope
    const envelope = this.readEnvelopeFromDisk();
    const { vaultKey: verifiedKey } = await decryptVaultEnvelopeWithPassword(
      envelope,
      currentMasterPassword,
    );
    wipeBuffer(verifiedKey);

    const newKdf = createDefaultKdfParams();
    const newVaultKey = await deriveVaultKey(newMasterPassword, newKdf);
    wipeBuffer(this.activeVaultKey);
    this.activeVaultKey = newVaultKey;
    this.activeKdf = newKdf;
    this.clearSessionBiometricKey();
    this.persistUnlockedVault();
    this.refreshSessionBiometricKey(newVaultKey, this.unlockedPayload.settings);
    this.resetAutoLockTimer();
    this.emitChanged();
    return this.getSnapshot();
  }

  private requireUnlocked(): VaultPayloadV1 {
    if (this.isLocked() || !this.unlockedPayload) {
      throw new Error('密码箱已锁定，请先解锁');
    }
    this.resetAutoLockTimer();
    return this.unlockedPayload;
  }

  upsertItem(input: VaultUpsertItemInputDto): { itemId: string; snapshot: VaultSnapshotDto } {
    const payload = this.requireUnlocked();
    const title = input.title.trim();
    if (!title) {
      throw new Error('请填写条目名称');
    }
    const now = new Date().toISOString();
    const cleanUrls = (input.urls ?? [])
      .map((u) => ({ url: u.url.trim(), matchMode: u.matchMode || 'origin' }))
      .filter((u) => u.url.length > 0);
    const cleanApps = (input.apps ?? [])
      .map((a) => ({
        platform: a.platform,
        appIdentifier: a.appIdentifier.trim(),
        displayName: (a.displayName || a.appIdentifier).trim(),
        windowTitleContains: a.windowTitleContains?.trim() || undefined,
      }))
      .filter((a) => a.appIdentifier.length > 0);
    const autoTypeSequence =
      (input.autoTypeSequence ?? payload.settings.defaultAutoTypeSequence).trim() ||
      DEFAULT_AUTO_TYPE_SEQUENCE;

    if (input.id) {
      const updatedId = this.commitUnlockedMutation((draft) => {
        const existing = draft.items.find((it) => it.id === input.id);
        if (!existing) {
          throw new Error('未找到要编辑的条目');
        }
        if (existing.password && existing.password !== input.password) {
          existing.passwordHistory = [
            { password: existing.password, changedAt: now },
            ...existing.passwordHistory,
          ].slice(0, 20);
        }
        existing.category = input.category;
        existing.title = title;
        existing.favorite = input.favorite ?? existing.favorite;
        existing.username = input.username.trim();
        existing.password = input.password;
        existing.totpSecret = input.totpSecret?.trim() || undefined;
        existing.urls = cleanUrls;
        existing.apps = cleanApps;
        existing.autoTypeSequence = autoTypeSequence;
        existing.notes = (input.notes ?? '').trim();
        existing.tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
        existing.agentAccess =
          input.agentAccess !== undefined && isValidVaultItemAgentAccess(input.agentAccess)
            ? input.agentAccess
            : (existing.agentAccess ?? 'inherit');
        existing.updatedAt = now;
        return existing.id;
      });
      this.policyVersion += 1;
      this.cliApprovals.clear();
      return { itemId: updatedId, snapshot: this.getSnapshot() };
    }

    const createdId = this.commitUnlockedMutation((draft) => {
      const created: VaultItemRecord = {
        id: randomUUID(),
        category: input.category,
        title,
        favorite: Boolean(input.favorite),
        username: input.username.trim(),
        password: input.password,
        totpSecret: input.totpSecret?.trim() || undefined,
        urls: cleanUrls,
        apps: cleanApps,
        autoTypeSequence,
        notes: (input.notes ?? '').trim(),
        tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
        agentAccess:
          input.agentAccess !== undefined && isValidVaultItemAgentAccess(input.agentAccess)
            ? input.agentAccess
            : 'inherit',
        passwordHistory: [],
        createdAt: now,
        updatedAt: now,
      };
      draft.items.unshift(created);
      return created.id;
    });
    return { itemId: createdId, snapshot: this.getSnapshot() };
  }

  /**
   * Lossless incremental item patch: preserves all omitted fields (multi-URL, multi-App, tags, history, agentAccess).
   * Atomically writes to disk BEFORE updating memory or notifying listeners.
   */
  patchItem(
    patch: VaultItemPatchInput,
    options?: { expectedUpdatedAt?: string },
  ): { itemId: string; generated: boolean; snapshot: VaultSnapshotDto } {
    this.requireUnlocked();
    const now = new Date().toISOString();
    let generated = false;

    const itemId = this.commitUnlockedMutation((draft) => {
      const existing = draft.items.find((it) => it.id === patch.id);
      if (!existing || existing.deletedAt) {
        throw Object.assign(new Error('未找到要更新的条目'), { code: 'ITEM_NOT_FOUND' });
      }
      if (options?.expectedUpdatedAt && existing.updatedAt !== options.expectedUpdatedAt) {
        throw Object.assign(new Error('条目在等待确认期间已被其他操作修改，请重试'), {
          code: 'ITEM_CONCURRENT_MODIFIED',
        });
      }
      if (patch.title !== undefined) {
        const cleanTitle = patch.title.trim();
        if (!cleanTitle) throw new Error('条目名称不能为空');
        existing.title = cleanTitle;
      }
      if (patch.category !== undefined) existing.category = patch.category;
      if (patch.favorite !== undefined) existing.favorite = Boolean(patch.favorite);
      if (patch.username !== undefined) existing.username = patch.username.trim();
      if (patch.generatePassword) {
        const nextPwd = this.generatePassword(
          patch.generatePassword === true ? undefined : patch.generatePassword,
        ).password;
        if (existing.password && existing.password !== nextPwd) {
          existing.passwordHistory = [
            { password: existing.password, changedAt: now },
            ...existing.passwordHistory,
          ].slice(0, 20);
        }
        existing.password = nextPwd;
        generated = true;
      } else if (patch.password !== undefined) {
        if (existing.password && existing.password !== patch.password) {
          existing.passwordHistory = [
            { password: existing.password, changedAt: now },
            ...existing.passwordHistory,
          ].slice(0, 20);
        }
        existing.password = patch.password;
      }
      if (patch.totpSecret === null) {
        existing.totpSecret = undefined;
      } else if (patch.totpSecret !== undefined) {
        existing.totpSecret = patch.totpSecret.trim() || undefined;
      }
      if (patch.urls !== undefined) {
        existing.urls = patch.urls
          .map((u) => ({ url: u.url.trim(), matchMode: u.matchMode || 'origin' }))
          .filter((u) => u.url.length > 0);
      }
      if (patch.apps !== undefined) {
        existing.apps = patch.apps
          .map((a) => ({
            platform: a.platform,
            appIdentifier: a.appIdentifier.trim(),
            displayName: (a.displayName || a.appIdentifier).trim(),
            windowTitleContains: a.windowTitleContains?.trim() || undefined,
          }))
          .filter((a) => a.appIdentifier.length > 0);
      }
      if (patch.autoTypeSequence !== undefined) {
        existing.autoTypeSequence = patch.autoTypeSequence.trim() || DEFAULT_AUTO_TYPE_SEQUENCE;
      }
      if (patch.notes === null) {
        existing.notes = '';
      } else if (patch.notes !== undefined) {
        existing.notes = patch.notes;
      }
      if (patch.tags !== undefined) {
        existing.tags = patch.tags.map((t) => t.trim()).filter(Boolean);
      }
      if (patch.agentAccess !== undefined) {
        if (!isValidVaultItemAgentAccess(patch.agentAccess)) {
          throw new Error('无效的 Agent 访问权限配置');
        }
        existing.agentAccess = patch.agentAccess;
      }
      existing.updatedAt = now;
      return existing.id;
    });

    this.policyVersion += 1;
    this.cliApprovals.clear();
    return { itemId, generated, snapshot: this.getSnapshot() };
  }

  setItemAgentAccess(itemId: string, agentAccess: VaultItemAgentAccess): VaultSnapshotDto {
    if (!isValidVaultItemAgentAccess(agentAccess)) {
      throw new Error('无效的 Agent 访问权限');
    }
    this.patchItem({ id: itemId, agentAccess });
    return this.getSnapshot();
  }

  deleteItem(itemId: string): VaultSnapshotDto {
    const payload = this.requireUnlocked();
    const item = payload.items.find((i) => i.id === itemId);
    if (!item) throw new Error('未找到对应条目');
    item.deletedAt = new Date().toISOString();
    this.persistUnlockedVault();
    this.emitChanged();
    return this.getSnapshot();
  }

  restoreItem(itemId: string): VaultSnapshotDto {
    const payload = this.requireUnlocked();
    const item = payload.items.find((i) => i.id === itemId);
    if (!item) throw new Error('未找到对应条目');
    delete item.deletedAt;
    this.persistUnlockedVault();
    this.emitChanged();
    return this.getSnapshot();
  }

  purgeItem(itemId: string): VaultSnapshotDto {
    const payload = this.requireUnlocked();
    const idx = payload.items.findIndex((i) => i.id === itemId);
    if (idx === -1) throw new Error('未找到对应条目');
    payload.items.splice(idx, 1);
    this.persistUnlockedVault();
    this.emitChanged();
    return this.getSnapshot();
  }

  toggleFavorite(itemId: string): VaultSnapshotDto {
    const payload = this.requireUnlocked();
    const item = payload.items.find((i) => i.id === itemId);
    if (!item) throw new Error('未找到对应条目');
    item.favorite = !item.favorite;
    this.persistUnlockedVault();
    this.emitChanged();
    return this.getSnapshot();
  }

  revealSecret(itemId: string): VaultRevealedSecretDto {
    const payload = this.requireUnlocked();
    const item = payload.items.find((i) => i.id === itemId);
    if (!item) throw new Error('未找到对应条目');
    return {
      id: item.id,
      password: item.password,
      totpSecret: item.totpSecret,
      notes: item.notes,
      passwordHistory: item.passwordHistory,
    };
  }

  getTotp(itemId: string): TotpCodeResult | null {
    const payload = this.requireUnlocked();
    const item = payload.items.find((i) => i.id === itemId && !i.deletedAt);
    if (!item || !item.totpSecret) return null;
    return generateTotpCode(item.totpSecret);
  }

  private clearClipboardTimerOnly(): void {
    if (this.clipboardTimer) {
      clearTimeout(this.clipboardTimer);
      this.clipboardTimer = null;
    }
    this.clipboardToken = null;
    this.clipboardFallbackHash = null;
    this.clipboardStatus = { active: false };
  }

  async copySecretDirect(
    secretText: string,
    label: string,
    isSecret: boolean,
  ): Promise<VaultClipboardStatusDto> {
    this.clearClipboardTimerOnly();
    const clearSeconds = this.getEffectiveSettings().clipboardClearSeconds || 30;

    if (isSecret) {
      const helperRes = await this.autofillBridge.copyConcealed(secretText);
      if (helperRes.ok && typeof helperRes.token === 'number') {
        this.clipboardToken = helperRes.token;
      } else {
        getElectronModule()?.clipboard?.writeText(secretText);
        const { createHash } = await import('node:crypto');
        this.clipboardFallbackHash = createHash('sha256').update(secretText, 'utf8').digest('hex');
      }
      const expiresAt = new Date(Date.now() + clearSeconds * 1000).toISOString();
      this.clipboardStatus = { active: true, label, expiresAt };
      this.clipboardTimer = setTimeout(() => {
        void this.clearClipboardNow();
      }, clearSeconds * 1000);
      this.clipboardTimer.unref?.();
      this.emitChanged();
      return this.clipboardStatus;
    }

    getElectronModule()?.clipboard?.writeText(secretText);
    return { active: false };
  }

  async copyFieldByItemId(
    itemId: string,
    field: VaultCopyFieldKind,
  ): Promise<{ copied: boolean; clipboard: VaultClipboardStatusDto }> {
    const payload = this.requireUnlocked();
    const item = payload.items.find((i) => i.id === itemId && !i.deletedAt);
    if (!item) throw new Error('未找到对应条目');

    if (field === 'username') {
      if (!item.username) return { copied: false, clipboard: this.clipboardStatus };
      const status = await this.copySecretDirect(item.username, '用户名', false);
      return { copied: true, clipboard: status };
    }
    if (field === 'password') {
      if (!item.password) return { copied: false, clipboard: this.clipboardStatus };
      item.lastUsedAt = new Date().toISOString();
      this.persistUnlockedVault();
      const status = await this.copySecretDirect(item.password, '密码', true);
      return { copied: true, clipboard: status };
    }
    if (!item.totpSecret) return { copied: false, clipboard: this.clipboardStatus };
    const totp = generateTotpCode(item.totpSecret);
    const status = await this.copySecretDirect(totp.code, '6 位验证码', true);
    return { copied: true, clipboard: status };
  }

  async clearClipboardNow(): Promise<VaultClipboardStatusDto> {
    const token = this.clipboardToken;
    const fallbackHash = this.clipboardFallbackHash;
    this.clearClipboardTimerOnly();

    if (typeof token === 'number') {
      await this.autofillBridge.clearClipboardIfMatch(token).catch(() => false);
    } else if (fallbackHash) {
      const { createHash } = await import('node:crypto');
      const clip = getElectronModule()?.clipboard;
      const current = clip ? await Promise.resolve(clip.readText()) : '';
      const currentHash = createHash('sha256').update(current, 'utf8').digest('hex');
      if (currentHash === fallbackHash) {
        clip?.clear();
      }
    }
    this.emitChanged();
    return this.clipboardStatus;
  }

  generatePassword(options?: Partial<RandomPasswordOptions>): {
    password: string;
    strength: PasswordStrengthResult;
  } {
    const merged: RandomPasswordOptions = {
      ...DEFAULT_RANDOM_PASSWORD_OPTIONS,
      ...(options ?? {}),
    };
    const password = generateRandomPassword(merged);
    return { password, strength: estimatePasswordStrength(password) };
  }

  generatePassphrase(options?: Partial<PassphraseOptions>): {
    password: string;
    strength: PasswordStrengthResult;
  } {
    const merged: PassphraseOptions = {
      ...DEFAULT_PASSPHRASE_OPTIONS,
      ...(options ?? {}),
    };
    const password = generatePassphrase(merged);
    return { password, strength: estimatePasswordStrength(password) };
  }

  estimateStrength(password: string): PasswordStrengthResult {
    return estimatePasswordStrength(password);
  }

  updateSettings(partial: Partial<VaultSettings>): VaultSnapshotDto {
    const payload = this.requireUnlocked();
    const prevShortcut = payload.settings.quickFillShortcut;
    const mergedCli =
      partial.cli !== undefined
        ? normalizeVaultCliSettings({
            ...normalizeVaultCliSettings(payload.settings.cli),
            ...partial.cli,
          })
        : normalizeVaultCliSettings(payload.settings.cli);
    const next: VaultSettings = normalizeVaultSettings({
      ...payload.settings,
      ...partial,
      cli: mergedCli,
    });
    if (
      partial.autoLockMinutes !== undefined &&
      (partial.autoLockMinutes < 0 || partial.autoLockMinutes > 240)
    ) {
      throw new Error('自动锁定时间范围无效');
    }
    this.commitUnlockedMutation((draft) => {
      draft.settings = next;
    });
    this.policyVersion += 1;
    this.cliApprovals.clear();
    if (this.activeVaultKey) {
      this.refreshSessionBiometricKey(this.activeVaultKey, next);
    }
    this.resetAutoLockTimer();
    this.options.onContentProtectionChanged?.(next.contentProtectionEnabled);
    if (next.quickFillShortcut !== prevShortcut) {
      const ok = this.options.onQuickFillShortcutChanged?.(next.quickFillShortcut);
      if (typeof ok === 'boolean') this.quickFillRegistered = ok;
    }
    this.emitChanged();
    return this.getSnapshot();
  }

  importFromText(rawText: string, format: ImportFormat = 'auto'): VaultImportResultDto {
    const payload = this.requireUnlocked();
    const result = importVaultData(rawText, format);
    if (result.items.length > 0) {
      payload.items = [...result.items, ...payload.items];
      this.persistUnlockedVault();
      this.emitChanged();
    }
    return {
      detectedFormat: result.detectedFormat,
      importedCount: result.items.length,
      skipped: result.skipped,
      snapshot: this.getSnapshot(),
    };
  }

  exportEncryptedBackupToPath(destinationPath: string): { path: string; revision: number } {
    if (!this.isInitialized()) {
      throw new Error('密码箱尚未初始化');
    }
    const envelope = this.readEnvelopeFromDisk();
    writeAtomicPrivateFile(destinationPath, JSON.stringify(envelope, null, 2) + '\n');
    return { path: destinationPath, revision: envelope.revision };
  }

  async restoreEncryptedBackupFromPath(
    sourcePath: string,
    backupMasterPassword: string,
  ): Promise<VaultSnapshotDto> {
    const raw = JSON.parse(readFileSync(sourcePath, 'utf8')) as unknown;
    const envelope = parseVaultEnvelope(raw);
    const { payload, vaultKey } = await decryptVaultEnvelopeWithPassword(
      envelope,
      backupMasterPassword,
    );
    ensurePrivateDirectory(this.options.stateDir);
    writeAtomicPrivateFile(this.vaultFilePath, JSON.stringify(envelope, null, 2) + '\n');
    wipeBuffer(this.activeVaultKey);
    payload.settings = normalizeVaultSettings(payload.settings);
    if (!Array.isArray(payload.cliAudit)) payload.cliAudit = [];
    this.unlockedPayload = payload;
    this.activeVaultKey = vaultKey;
    this.activeKdf = envelope.kdf;
    this.activeRevision = envelope.revision;
    this.policyVersion += 1;
    this.cliApprovals.clear();
    this.syncLockedCliArtifacts();
    this.refreshSessionBiometricKey(vaultKey, payload.settings);
    this.resetAutoLockTimer();
    this.emitChanged();
    for (const l of this.unlockListeners) l();
    return this.getSnapshot();
  }

  // ==================== QUICK FILL (NATIVE APP AUTOFILL) ====================

  async captureFrontmostContext(): Promise<FrontmostAppContext | null> {
    const ctx = await this.autofillBridge.inspectFrontmostApp();
    if (ctx && typeof ctx.accessibilityTrusted === 'boolean') {
      this.lastAccessibilityTrusted = ctx.accessibilityTrusted;
    }
    this.lastFrontmostContext = ctx;
    return ctx;
  }

  getQuickFillContext(): QuickFillContextDto {
    const initialized = this.isInitialized();
    const locked = this.isLocked();
    if (locked || !this.unlockedPayload) {
      return {
        initialized,
        locked: true,
        canBiometricReunlock: this.canBiometricReunlock(),
        frontmost: this.lastFrontmostContext,
        matchedIds: [],
        items: [],
      };
    }
    const activeItems = this.unlockedPayload.items.filter((i) => !i.deletedAt);
    const matched = this.lastFrontmostContext
      ? matchVaultItemsForApp(activeItems, this.lastFrontmostContext)
      : [];
    const { summaries } = summarizeVaultItems(activeItems, Date.now(), this.getCliSettings());
    return {
      initialized: true,
      locked: false,
      canBiometricReunlock: false,
      frontmost: this.lastFrontmostContext,
      matchedIds: matched.map((m) => m.id),
      items: summaries,
    };
  }

  async executeQuickFill(
    input: QuickFillExecuteInputDto,
    hideWindowFirst: () => void,
  ): Promise<QuickFillExecuteResultDto> {
    const genAtStart = this.lockGeneration;
    if (this.isLocked() || !this.unlockedPayload) {
      return { ok: false, errorCode: 'VAULT_LOCKED', message: '密码箱已锁定' };
    }
    const item = this.unlockedPayload.items.find((i) => i.id === input.itemId && !i.deletedAt);
    if (!item) {
      return { ok: false, errorCode: 'ITEM_NOT_FOUND', message: '未找到所选密码条目' };
    }

    if (input.mode === 'copy-password') {
      hideWindowFirst();
      await this.copyFieldByItemId(item.id, 'password');
      return { ok: true, fallbackCopied: true, message: '已安全复制密码（30 秒后自动清空）' };
    }

    const target = this.lastFrontmostContext;
    if (!target || target.pid <= 0) {
      return {
        ok: false,
        errorCode: 'NO_TARGET_WINDOW',
        message: '未识别到目标应用窗口，请点「复制密码」或切到目标应用后重试',
      };
    }

    const steps = buildAutoTypeSteps(item, input.mode);
    hideWindowFirst();

    if (genAtStart !== this.lockGeneration) {
      return { ok: false, errorCode: 'VAULT_LOCKED', message: '回填已取消（密码箱已锁定）' };
    }

    const res = await this.autofillBridge.executeTypeSequence(target, steps);
    if (res.ok) {
      if (!this.isLocked() && this.unlockedPayload) {
        item.lastUsedAt = new Date().toISOString();
        this.persistUnlockedVault();
        this.emitChanged();
      }
      return { ok: true, message: `已自动回填至 ${target.appName || target.appIdentifier}` };
    }

    // Per Dual Review P0-4: NEVER blind-retry or silently copy unless user explicitly chooses copy
    return {
      ok: false,
      errorCode: res.errorCode,
      message: res.message || '自动回填未完成，请在密码箱中手动安全复制',
    };
  }

  // ==================== BROWSER EXTENSION (NATIVE MESSAGING) ====================

  private queryBrowserMatches(origin: string) {
    if (this.isLocked() || !this.unlockedPayload) return null;
    const result = matchVaultItemsForOrigin(this.unlockedPayload.items, origin);
    if (!result) return null;
    return {
      normalizedOrigin: result.normalizedOrigin,
      exactMatches: result.exactMatches.map((i) => ({
        id: i.id,
        title: i.title,
        username: i.username,
        hasTotp: Boolean(i.totpSecret),
      })),
      recommendedMatches: result.recommendedMatches.map((i) => ({
        id: i.id,
        title: i.title,
        username: i.username,
        hasTotp: Boolean(i.totpSecret),
      })),
    };
  }

  private fulfillBrowserFill(params: { itemId: string; origin: string; includeTotp?: boolean }): {
    ok: boolean;
    errorCode?: string | undefined;
    username?: string | undefined;
    password?: string | undefined;
    totpCode?: string | undefined;
  } {
    if (this.isLocked() || !this.unlockedPayload) {
      return { ok: false, errorCode: 'VAULT_LOCKED' };
    }
    const matched = matchVaultItemsForOrigin(this.unlockedPayload.items, params.origin);
    if (!matched) {
      return { ok: false, errorCode: 'UNSAFE_ORIGIN' };
    }
    const allowed = [...matched.exactMatches, ...matched.recommendedMatches];
    const item = allowed.find((i) => i.id === params.itemId);
    if (!item) {
      return { ok: false, errorCode: 'ORIGIN_MISMATCH' };
    }
    let totpCode: string | undefined;
    if (params.includeTotp && item.totpSecret) {
      totpCode = generateTotpCode(item.totpSecret).code;
    }
    item.lastUsedAt = new Date().toISOString();
    this.persistUnlockedVault();
    this.resetAutoLockTimer();
    return {
      ok: true,
      username: item.username,
      password: item.password,
      totpCode,
    };
  }

  private async saveCredentialFromBrowser(params: {
    origin: string;
    title: string;
    username: string;
    password: string;
  }): Promise<{ ok: boolean; itemId?: string; updated?: boolean; errorCode?: string }> {
    if (this.isLocked() || !this.unlockedPayload) {
      return { ok: false, errorCode: 'VAULT_LOCKED' };
    }
    const matched = matchVaultItemsForOrigin(this.unlockedPayload.items, params.origin);
    if (!matched) {
      return { ok: false, errorCode: 'UNSAFE_ORIGIN' };
    }
    const existing = matched.exactMatches.find(
      (i) => i.username.toLowerCase() === params.username.trim().toLowerCase(),
    );
    if (existing) {
      const { itemId } = this.upsertItem({
        id: existing.id,
        category: existing.category,
        title: existing.title,
        favorite: existing.favorite,
        username: existing.username,
        password: params.password,
        totpSecret: existing.totpSecret,
        urls: existing.urls,
        apps: existing.apps,
        autoTypeSequence: existing.autoTypeSequence,
        notes: existing.notes,
        tags: existing.tags,
        agentAccess: existing.agentAccess,
      });
      return { ok: true, itemId, updated: true };
    }
    const hostname = new URL(matched.normalizedOrigin).hostname;
    const { itemId } = this.upsertItem({
      category: 'web',
      title: params.title.trim() || hostname,
      username: params.username.trim(),
      password: params.password,
      urls: [{ url: matched.normalizedOrigin, matchMode: 'origin' }],
      apps: [],
    });
    return { ok: true, itemId, updated: false };
  }
}
