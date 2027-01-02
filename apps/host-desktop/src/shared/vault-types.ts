export type VaultItemCategory = 'web' | 'app' | 'secret';

export type ImportFormat =
  'auto' | 'chrome-csv' | 'bitwarden-json' | 'bitwarden-csv' | '1password-csv';

export type VaultUrlMatchMode =
  'origin' | 'base-domain' | 'host' | 'starts-with' | 'exact' | 'never';

export interface VaultUrlRule {
  url: string;
  matchMode: VaultUrlMatchMode;
}

export interface VaultAppBinding {
  platform: 'darwin' | 'win32';
  /** macOS bundle identifier (e.g. com.premiumsoft.NavicatPremium) or Windows exe name (e.g. Navicat.exe) */
  appIdentifier: string;
  displayName: string;
  windowTitleContains?: string | undefined;
}

export interface InstalledLocalAppOption {
  platform: 'darwin' | 'win32';
  /** macOS bundle identifier (e.g. com.premiumsoft.NavicatPremium) or Windows exe name (e.g. Navicat.exe) */
  appIdentifier: string;
  /** User-facing app name shown in selector (e.g. Navicat Premium, WeChat) */
  displayName: string;
  /** Optional local filesystem path to .app / .exe */
  appPath?: string | undefined;
}

export type VaultCliAccessPolicy = 'deny' | 'ask' | 'allow';

export type VaultItemAgentAccess = 'inherit' | 'deny' | 'ask' | 'allow-blind' | 'allow-all';

export type VaultCliActionKind =
  | 'status'
  | 'list'
  | 'get'
  | 'audit'
  | 'create'
  | 'update'
  | 'delete'
  | 'fill-web'
  | 'type'
  | 'run'
  | 'pipe';

export interface VaultCliSettings {
  /** Master switch for local agent-hub tools vault CLI access */
  enabled: boolean;
  /** Default policy for blind credential delivery (fill-web / type) */
  blindFillPolicy: VaultCliAccessPolicy;
  /** Default policy for controlled subprocess injection (run / pipe) */
  processInjectionPolicy: VaultCliAccessPolicy;
  /** Policy for CLI creating new vault items */
  createPolicy: VaultCliAccessPolicy;
  /** Policy for CLI modifying/soft-deleting existing items (URL/App binding changes always require ask) */
  modifyPolicy: VaultCliAccessPolicy;
  /** Timed approval cache duration in minutes (0 = always ask once) */
  sessionApprovalMinutes: 0 | 5 | 15 | 60;
  /** Whether CLI --wait-unlock may prompt the desktop unlock window when locked */
  allowPromptUnlock: boolean;
  /** Whether CLI list/get may query non-secret platform & account metadata while vault is locked */
  allowLockedMetadataList: boolean;
}

export interface VaultCliCatalogUrlOrigin {
  origin: string;
  matchMode: VaultUrlMatchMode;
}

/**
 * Strict non-secret catalog summary exposed to CLI list/get (both unlocked and locked).
 * NEVER includes password, totpSecret, notes, passwordHistory, or autoTypeSequence.
 */
export interface VaultCliCatalogItem {
  id: string;
  category: VaultItemCategory;
  title: string;
  favorite: boolean;
  username: string;
  hasPassword: boolean;
  hasTotp: boolean;
  hasNotes: boolean;
  urlOrigins: VaultCliCatalogUrlOrigin[];
  apps: VaultAppBinding[];
  tags: string[];
  agentAccess: VaultItemAgentAccess;
  effectiveBlindAccess: VaultCliAccessPolicy;
  effectiveProcessAccess: VaultCliAccessPolicy;
  updatedAt: string;
  lastUsedAt?: string | undefined;
}

export interface VaultCliLockedIndexV1 {
  version: 1;
  vaultId: string;
  revision: number;
  updatedAt: string;
  hiddenDeniedCount: number;
  items: VaultCliCatalogItem[];
}

export type VaultCliLockedCatalogUnavailableReason =
  | 'not_initialized'
  | 'cli_disabled'
  | 'disabled_by_policy'
  | 'not_synced_yet'
  | 'stale_or_mismatched'
  | 'invalid_permissions'
  | 'corrupted';

export type VaultCliLockedCatalogResult =
  | {
      available: true;
      vaultId: string;
      revision: number;
      updatedAt: string;
      hiddenDeniedCount: number;
      items: VaultCliCatalogItem[];
    }
  | {
      available: false;
      reason: VaultCliLockedCatalogUnavailableReason;
    };

export interface VaultCliAuditEntry {
  id: string;
  timestamp: string;
  action: VaultCliActionKind;
  itemId?: string | undefined;
  itemTitle?: string | undefined;
  targetScope?: string | undefined;
  decision: 'allowed' | 'approved-once' | 'approved-session' | 'denied';
  outcome: 'ok' | 'partial' | 'failed' | 'cancelled' | 'denied';
  errorCode?: string | undefined;
}

export interface VaultPasswordHistoryEntry {
  password: string;
  changedAt: string;
}

export interface VaultItemRecord {
  id: string;
  category: VaultItemCategory;
  title: string;
  favorite: boolean;
  username: string;
  password: string;
  totpSecret?: string | undefined;
  urls: VaultUrlRule[];
  apps: VaultAppBinding[];
  /** Default: '{USERNAME}{TAB}{PASSWORD}' (never auto-submits Enter unless explicitly configured) */
  autoTypeSequence: string;
  notes: string;
  tags: string[];
  /** Per-item Agent/CLI access override (undefined treated as 'inherit') */
  agentAccess?: VaultItemAgentAccess | undefined;
  passwordHistory: VaultPasswordHistoryEntry[];
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string | undefined;
  deletedAt?: string | undefined;
}

/**
 * Masked summary safe to send to renderer lists and browser extension dropdowns.
 * NEVER includes plaintext password, totpSecret, or passwordHistory.
 */
export interface VaultItemSummary {
  id: string;
  category: VaultItemCategory;
  title: string;
  favorite: boolean;
  username: string;
  hasPassword: boolean;
  hasTotp: boolean;
  urls: VaultUrlRule[];
  apps: VaultAppBinding[];
  autoTypeSequence: string;
  notesPreview: string;
  tags: string[];
  agentAccess: VaultItemAgentAccess;
  effectiveBlindAccess: VaultCliAccessPolicy;
  effectiveProcessAccess: VaultCliAccessPolicy;
  passwordHistoryCount: number;
  strengthScore: 0 | 1 | 2 | 3 | 4;
  strengthLabel: '极弱' | '偏弱' | '一般' | '强' | '极强';
  isWeak: boolean;
  isReused: boolean;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string | undefined;
  deletedAt?: string | undefined;
}

export interface VaultKdfParamsScrypt {
  algorithm: 'scrypt';
  N: number;
  r: number;
  p: number;
  dkLen: number;
  /** base64 encoded 32-byte random salt */
  salt: string;
}

export interface VaultEnvelopeV1 {
  format: 'ahvault';
  version: 1;
  vaultId: string;
  revision: number;
  updatedAt: string;
  kdf: VaultKdfParamsScrypt;
  cipher: 'aes-256-gcm';
  /** base64 encoded 12-byte random IV */
  iv: string;
  /** base64 encoded 16-byte GCM Auth Tag */
  tag: string;
  /** base64 encoded ciphertext */
  ciphertext: string;
}

export interface VaultSettings {
  autoLockMinutes: number; // 0 = only on sleep/lock-screen/manual
  lockOnSystemSleep: boolean;
  clipboardClearSeconds: number; // 15 | 30 | 60
  contentProtectionEnabled: boolean;
  sessionTouchIdEnabled: boolean;
  quickFillShortcut: string;
  defaultAutoTypeSequence: string;
  cli?: VaultCliSettings | undefined;
}

export interface VaultPayloadV1 {
  schemaVersion: 1;
  vaultId: string;
  createdAt: string;
  updatedAt: string;
  settings: VaultSettings;
  items: VaultItemRecord[];
  cliAudit?: VaultCliAuditEntry[] | undefined;
}

export interface VaultItemPatchInput {
  id: string;
  category?: VaultItemCategory | undefined;
  title?: string | undefined;
  favorite?: boolean | undefined;
  username?: string | undefined;
  password?: string | undefined;
  generatePassword?: Partial<RandomPasswordOptions> | true | undefined;
  totpSecret?: string | null | undefined;
  urls?: VaultUrlRule[] | undefined;
  apps?: VaultAppBinding[] | undefined;
  autoTypeSequence?: string | undefined;
  notes?: string | null | undefined;
  tags?: string[] | undefined;
  agentAccess?: VaultItemAgentAccess | undefined;
}

export interface RandomPasswordOptions {
  length: number;
  uppercase: boolean;
  lowercase: boolean;
  digits: boolean;
  symbols: boolean;
  excludeAmbiguous: boolean;
}

export interface PassphraseOptions {
  wordCount: number;
  separator: string;
  capitalize: boolean;
  includeNumber: boolean;
}

export interface PasswordStrengthResult {
  score: 0 | 1 | 2 | 3 | 4;
  label: '极弱' | '偏弱' | '一般' | '强' | '极强';
  entropyBits: number;
  crackTimeLabel: string;
  warnings: string[];
}

export interface TotpCodeResult {
  code: string;
  formatted: string;
  period: number;
  remainingSeconds: number;
  issuer?: string | undefined;
  account?: string | undefined;
}

export interface FrontmostAppContext {
  platform: 'darwin' | 'win32';
  pid: number;
  appIdentifier: string;
  appName: string;
  windowTitle: string;
  hwnd?: string | undefined;
  focusedRole?: string | undefined;
  isSecureField?: boolean | undefined;
  accessibilityTrusted?: boolean | undefined;
  secureEventInput?: boolean | undefined;
  elevatedBlocked?: boolean | undefined;
}

export interface OriginMatchResult {
  normalizedOrigin: string;
  exactMatches: VaultItemRecord[];
  recommendedMatches: VaultItemRecord[];
}

export interface VaultHealthReport {
  totalActive: number;
  weakIds: string[];
  reusedIds: string[];
  staleIds: string[];
}

export const DEFAULT_AUTO_TYPE_SEQUENCE = '{USERNAME}{TAB}{PASSWORD}';

export const DEFAULT_VAULT_CLI_SETTINGS: VaultCliSettings = {
  enabled: true,
  blindFillPolicy: 'ask',
  processInjectionPolicy: 'ask',
  createPolicy: 'ask',
  modifyPolicy: 'ask',
  sessionApprovalMinutes: 15,
  allowPromptUnlock: true,
  allowLockedMetadataList: true,
};

export function isValidVaultItemCategory(value: unknown): value is VaultItemCategory {
  return value === 'web' || value === 'app' || value === 'secret';
}

export function isValidVaultUrlMatchMode(value: unknown): value is VaultUrlMatchMode {
  return (
    value === 'origin' ||
    value === 'base-domain' ||
    value === 'host' ||
    value === 'starts-with' ||
    value === 'exact' ||
    value === 'never'
  );
}

export function isValidVaultCliAccessPolicy(value: unknown): value is VaultCliAccessPolicy {
  return value === 'deny' || value === 'ask' || value === 'allow';
}

export function isValidVaultItemAgentAccess(value: unknown): value is VaultItemAgentAccess {
  return (
    value === 'inherit' ||
    value === 'deny' ||
    value === 'ask' ||
    value === 'allow-blind' ||
    value === 'allow-all'
  );
}

export function normalizeVaultCliSettings(
  raw?: Partial<VaultCliSettings> | null,
): VaultCliSettings {
  const src = raw && typeof raw === 'object' ? raw : {};
  const minutesRaw = Number(src.sessionApprovalMinutes);
  const sessionApprovalMinutes: 0 | 5 | 15 | 60 =
    minutesRaw === 0 || minutesRaw === 5 || minutesRaw === 15 || minutesRaw === 60
      ? minutesRaw
      : DEFAULT_VAULT_CLI_SETTINGS.sessionApprovalMinutes;
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_VAULT_CLI_SETTINGS.enabled,
    blindFillPolicy: isValidVaultCliAccessPolicy(src.blindFillPolicy)
      ? src.blindFillPolicy
      : DEFAULT_VAULT_CLI_SETTINGS.blindFillPolicy,
    processInjectionPolicy: isValidVaultCliAccessPolicy(src.processInjectionPolicy)
      ? src.processInjectionPolicy
      : DEFAULT_VAULT_CLI_SETTINGS.processInjectionPolicy,
    createPolicy: isValidVaultCliAccessPolicy(src.createPolicy)
      ? src.createPolicy
      : DEFAULT_VAULT_CLI_SETTINGS.createPolicy,
    modifyPolicy: isValidVaultCliAccessPolicy(src.modifyPolicy)
      ? src.modifyPolicy
      : DEFAULT_VAULT_CLI_SETTINGS.modifyPolicy,
    sessionApprovalMinutes,
    allowPromptUnlock:
      typeof src.allowPromptUnlock === 'boolean'
        ? src.allowPromptUnlock
        : DEFAULT_VAULT_CLI_SETTINGS.allowPromptUnlock,
    allowLockedMetadataList:
      typeof src.allowLockedMetadataList === 'boolean'
        ? src.allowLockedMetadataList
        : DEFAULT_VAULT_CLI_SETTINGS.allowLockedMetadataList,
  };
}

export function normalizeVaultSettings(raw?: Partial<VaultSettings> | null): VaultSettings {
  const src = raw && typeof raw === 'object' ? raw : {};
  const autoLockMinutes =
    typeof src.autoLockMinutes === 'number' &&
    Number.isFinite(src.autoLockMinutes) &&
    src.autoLockMinutes >= 0 &&
    src.autoLockMinutes <= 240
      ? src.autoLockMinutes
      : DEFAULT_VAULT_SETTINGS.autoLockMinutes;
  const clipboardClearSeconds =
    src.clipboardClearSeconds === 15 ||
    src.clipboardClearSeconds === 30 ||
    src.clipboardClearSeconds === 60
      ? src.clipboardClearSeconds
      : DEFAULT_VAULT_SETTINGS.clipboardClearSeconds;
  return {
    autoLockMinutes,
    lockOnSystemSleep:
      typeof src.lockOnSystemSleep === 'boolean'
        ? src.lockOnSystemSleep
        : DEFAULT_VAULT_SETTINGS.lockOnSystemSleep,
    clipboardClearSeconds,
    contentProtectionEnabled:
      typeof src.contentProtectionEnabled === 'boolean'
        ? src.contentProtectionEnabled
        : DEFAULT_VAULT_SETTINGS.contentProtectionEnabled,
    sessionTouchIdEnabled:
      typeof src.sessionTouchIdEnabled === 'boolean'
        ? src.sessionTouchIdEnabled
        : DEFAULT_VAULT_SETTINGS.sessionTouchIdEnabled,
    quickFillShortcut:
      typeof src.quickFillShortcut === 'string' && src.quickFillShortcut.trim().length > 0
        ? src.quickFillShortcut
        : DEFAULT_VAULT_SETTINGS.quickFillShortcut,
    defaultAutoTypeSequence:
      typeof src.defaultAutoTypeSequence === 'string' &&
      src.defaultAutoTypeSequence.trim().length > 0
        ? src.defaultAutoTypeSequence
        : DEFAULT_VAULT_SETTINGS.defaultAutoTypeSequence,
    cli: normalizeVaultCliSettings(src.cli),
  };
}

export function resolveEffectiveBlindAccess(
  itemAccess: VaultItemAgentAccess | undefined,
  cliSettings: VaultCliSettings,
): VaultCliAccessPolicy {
  const mode = isValidVaultItemAgentAccess(itemAccess) ? itemAccess : 'inherit';
  if (mode === 'deny') return 'deny';
  if (mode === 'ask') return 'ask';
  if (mode === 'allow-blind' || mode === 'allow-all') return 'allow';
  return cliSettings.blindFillPolicy;
}

export function resolveEffectiveProcessAccess(
  itemAccess: VaultItemAgentAccess | undefined,
  cliSettings: VaultCliSettings,
): VaultCliAccessPolicy {
  const mode = isValidVaultItemAgentAccess(itemAccess) ? itemAccess : 'inherit';
  if (mode === 'deny') return 'deny';
  if (mode === 'ask') return 'ask';
  if (mode === 'allow-all') return 'allow';
  if (mode === 'allow-blind') {
    // allow-blind NEVER auto-allows process injection; cap at min(processInjectionPolicy, 'ask')
    return cliSettings.processInjectionPolicy === 'deny' ? 'deny' : 'ask';
  }
  return cliSettings.processInjectionPolicy;
}

export function isItemVisibleToCli(
  item: Pick<VaultItemRecord, 'deletedAt' | 'agentAccess'>,
  cliSettings: VaultCliSettings,
): boolean {
  if (item.deletedAt) return false;
  const mode = isValidVaultItemAgentAccess(item.agentAccess) ? item.agentAccess : 'inherit';
  if (mode === 'deny') return false;
  if (mode === 'inherit') {
    return !(
      cliSettings.blindFillPolicy === 'deny' && cliSettings.processInjectionPolicy === 'deny'
    );
  }
  return true;
}

export const DEFAULT_VAULT_SETTINGS: VaultSettings = {
  autoLockMinutes: 15,
  lockOnSystemSleep: true,
  clipboardClearSeconds: 30,
  contentProtectionEnabled: true,
  sessionTouchIdEnabled: true,
  quickFillShortcut: 'CommandOrControl+Shift+\\',
  defaultAutoTypeSequence: DEFAULT_AUTO_TYPE_SEQUENCE,
  cli: { ...DEFAULT_VAULT_CLI_SETTINGS },
};

export const DEFAULT_RANDOM_PASSWORD_OPTIONS: RandomPasswordOptions = {
  length: 20,
  uppercase: true,
  lowercase: true,
  digits: true,
  symbols: true,
  excludeAmbiguous: true,
};

export const DEFAULT_PASSPHRASE_OPTIONS: PassphraseOptions = {
  wordCount: 4,
  separator: '-',
  capitalize: true,
  includeNumber: true,
};

/** Formats an Electron accelerator string into a concise, platform-native shortcut label. */
export function formatQuickFillShortcutLabel(
  accelerator: string | null | undefined,
  platform: string = 'darwin',
): string {
  const raw = (accelerator || '').trim();
  if (!raw) {
    return platform === 'darwin' ? '⌘⇧\\' : 'Ctrl+Shift+\\';
  }
  const parts = raw
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (platform === 'darwin') {
    const mapMac = (token: string): string => {
      switch (token.toLowerCase()) {
        case 'commandorcontrol':
        case 'cmdorctrl':
        case 'command':
        case 'cmd':
        case 'super':
        case 'meta':
          return '⌘';
        case 'shift':
          return '⇧';
        case 'alt':
        case 'option':
          return '⌥';
        case 'control':
        case 'ctrl':
          return '⌃';
        default:
          return token.length === 1 ? token.toUpperCase() : token;
      }
    };
    return parts.map(mapMac).join('');
  }
  return parts
    .map((token) => {
      switch (token.toLowerCase()) {
        case 'commandorcontrol':
        case 'cmdorctrl':
          return 'Ctrl';
        case 'option':
          return 'Alt';
        default:
          return token;
      }
    })
    .join('+');
}
