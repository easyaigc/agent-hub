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
}

export interface VaultPayloadV1 {
  schemaVersion: 1;
  vaultId: string;
  createdAt: string;
  updatedAt: string;
  settings: VaultSettings;
  items: VaultItemRecord[];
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

export const DEFAULT_VAULT_SETTINGS: VaultSettings = {
  autoLockMinutes: 15,
  lockOnSystemSleep: true,
  clipboardClearSeconds: 30,
  contentProtectionEnabled: true,
  sessionTouchIdEnabled: true,
  quickFillShortcut: 'CommandOrControl+Shift+\\',
  defaultAutoTypeSequence: DEFAULT_AUTO_TYPE_SEQUENCE,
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
