import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { clipboard, powerMonitor, systemPreferences } from 'electron';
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
  matchVaultItemsForApp,
  matchVaultItemsForOrigin,
  parseVaultEnvelope,
  summarizeVaultItems,
  wipeBuffer,
  type FrontmostAppContext,
  type ImportFormat,
  type PassphraseOptions,
  type PasswordStrengthResult,
  type RandomPasswordOptions,
  type TotpCodeResult,
  type VaultEnvelopeV1,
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
}

const VAULT_FILENAME = 'vault-v1.ahvault';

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
  readonly autofillBridge = new VaultAutofillBridge();
  readonly nmServer: VaultNativeMessagingServer;

  private unlockedPayload: VaultPayloadV1 | null = null;
  private activeVaultKey: Buffer | null = null;
  private activeKdf: VaultKdfParamsScrypt | null = null;
  private activeRevision = 0;

  // RAM-only session Touch ID state (never persisted to disk or Keychain)
  private sessionWrapKey: Buffer | null = null;
  private sessionWrappedVaultKey: { iv: Buffer; tag: Buffer; ciphertext: Buffer } | null = null;

  private lockGeneration = 0;
  private autoLockTimer: NodeJS.Timeout | null = null;
  private quickFillRegistered = false;
  private lastAccessibilityTrusted: boolean | null = null;

  private clipboardTimer: NodeJS.Timeout | null = null;
  private clipboardToken: number | null = null;
  private clipboardFallbackHash: string | null = null;
  private clipboardStatus: VaultClipboardStatusDto = { active: false };

  private lastFrontmostContext: FrontmostAppContext | null = null;
  private sleepHandlersBound = false;

  constructor(private readonly options: VaultServiceOptions) {
    this.vaultFilePath = join(options.stateDir, VAULT_FILENAME);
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
  }

  async start(): Promise<void> {
    this.bindPowerMonitor();
    try {
      await this.nmServer.start();
    } catch {
      // Non-fatal if another instance holds the bridge socket
    }
    const front = await this.autofillBridge.inspectFrontmostApp().catch(() => null);
    if (front && typeof front.accessibilityTrusted === 'boolean') {
      this.lastAccessibilityTrusted = front.accessibilityTrusted;
    }
  }

  async stop(): Promise<void> {
    this.lock(true);
    this.clearClipboardTimerOnly();
    await this.nmServer.stop();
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
      powerMonitor.on('suspend', onSystemLockOrSleep);
      powerMonitor.on('lock-screen', onSystemLockOrSleep);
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
      return Boolean(systemPreferences.canPromptTouchID?.());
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
    return this.unlockedPayload?.settings ?? DEFAULT_VAULT_SETTINGS;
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
    this.unlockedPayload.updatedAt = now;
    this.activeRevision += 1;
    const envelope = encryptVaultPayloadWithKey({
      payload: this.unlockedPayload,
      vaultKey: this.activeVaultKey,
      kdf: this.activeKdf,
      revision: this.activeRevision,
      updatedAt: now,
    });
    writeAtomicPrivateFile(this.vaultFilePath, JSON.stringify(envelope, null, 2) + '\n');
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

    if (locked || !this.unlockedPayload) {
      return {
        initialized,
        locked: true,
        canBiometricReunlock: this.canBiometricReunlock(),
        biometricSupported: this.isBiometricSupported(),
        vaultFileLabel: '~/.config/agent-hub/desktop-manager/vault-v1.ahvault',
        itemCount: 0,
        settings,
        items: [],
        health: { totalActive: 0, weakIds: [], reusedIds: [], staleIds: [] },
        clipboard: this.clipboardStatus,
        autofill: this.getAutofillStatus(),
      };
    }

    const { summaries, health } = summarizeVaultItems(this.unlockedPayload.items);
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
      settings: { ...DEFAULT_VAULT_SETTINGS },
      items: [],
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
    this.unlockedPayload = payload;
    this.activeVaultKey = vaultKey;
    this.activeKdf = envelope.kdf;
    this.activeRevision = envelope.revision;
    this.refreshSessionBiometricKey(vaultKey, payload.settings);
    this.resetAutoLockTimer();
    this.options.onContentProtectionChanged?.(payload.settings.contentProtectionEnabled);
    this.emitChanged();
    return this.getSnapshot();
  }

  async unlockWithSessionBiometric(): Promise<VaultSnapshotDto> {
    if (!this.canBiometricReunlock() || !this.sessionWrapKey || !this.sessionWrappedVaultKey) {
      throw new Error('当前会话无法使用生物识别快捷解锁，请输入主密码');
    }
    const genAtStart = this.lockGeneration;
    await systemPreferences.promptTouchID('解锁 Agent Hub 密码箱');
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
      this.unlockedPayload = payload;
      this.activeVaultKey = vaultKey;
      this.activeKdf = envelope.kdf;
      this.activeRevision = envelope.revision;
      this.resetAutoLockTimer();
      this.options.onContentProtectionChanged?.(payload.settings.contentProtectionEnabled);
      this.emitChanged();
      return this.getSnapshot();
    } catch (err) {
      wipeBuffer(vaultKey);
      this.clearSessionBiometricKey();
      throw err;
    }
  }

  lock(clearSessionBiometric = false): VaultSnapshotDto {
    this.lockGeneration += 1;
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
      const existing = payload.items.find((it) => it.id === input.id);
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
      existing.updatedAt = now;
      this.persistUnlockedVault();
      this.emitChanged();
      return { itemId: existing.id, snapshot: this.getSnapshot() };
    }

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
      passwordHistory: [],
      createdAt: now,
      updatedAt: now,
    };
    payload.items.unshift(created);
    this.persistUnlockedVault();
    this.emitChanged();
    return { itemId: created.id, snapshot: this.getSnapshot() };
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
        clipboard.writeText(secretText);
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

    clipboard.writeText(secretText);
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
      const current = await Promise.resolve(clipboard.readText());
      const currentHash = createHash('sha256').update(current, 'utf8').digest('hex');
      if (currentHash === fallbackHash) {
        clipboard.clear();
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
    const next: VaultSettings = {
      ...payload.settings,
      ...partial,
    };
    if (next.autoLockMinutes < 0 || next.autoLockMinutes > 240) {
      throw new Error('自动锁定时间范围无效');
    }
    if (![15, 30, 60].includes(next.clipboardClearSeconds)) {
      next.clipboardClearSeconds = 30;
    }
    payload.settings = next;
    this.persistUnlockedVault();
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
    this.unlockedPayload = payload;
    this.activeVaultKey = vaultKey;
    this.activeKdf = envelope.kdf;
    this.activeRevision = envelope.revision;
    this.refreshSessionBiometricKey(vaultKey, payload.settings);
    this.resetAutoLockTimer();
    this.emitChanged();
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
    const { summaries } = summarizeVaultItems(activeItems);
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
      hideWindowFirst();
      return {
        ok: false,
        errorCode: 'NO_TARGET_WINDOW',
        message: '未识别到有效的前景应用窗口，请手动复制使用',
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
