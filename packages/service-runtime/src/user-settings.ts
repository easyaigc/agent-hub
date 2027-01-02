import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from './host-lifecycle.js';
import { assertSafePrivateRead, resolveAgentHubConfigDir } from './peer-registry.js';

export const USER_SETTINGS_FILENAME = 'user-settings-v1.json';
export const USER_SETTINGS_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MODEL_AGENTS = ['antigravity', 'codex', 'easywork'] as const;

export type DefaultModelAgentId = (typeof DEFAULT_MODEL_AGENTS)[number];

export interface AgentDefaultModelConfig {
  model: string | null;
  effort: string | null;
}

export interface DefaultModelsSettings {
  antigravity: AgentDefaultModelConfig;
  codex: AgentDefaultModelConfig;
  easywork: AgentDefaultModelConfig;
}

export interface FileTransferUserSettings {
  receiveDirectory: string | null;
}

export interface UserSettingsV1 {
  schemaVersion: typeof USER_SETTINGS_SCHEMA_VERSION;
  updatedAt: string;
  defaultModels: DefaultModelsSettings;
  fileTransfer: FileTransferUserSettings;
}

export interface AgentDefaultModelPatch {
  model?: string | null;
  effort?: string | null;
}

export interface FileTransferUserSettingsPatch {
  receiveDirectory?: string | null;
}

export interface UpdateUserSettingsInput {
  defaultModels?: Partial<Record<DefaultModelAgentId, AgentDefaultModelPatch>>;
  fileTransfer?: FileTransferUserSettingsPatch;
}

export function resolveDefaultFileTransferDirectory(homeDir?: string): string {
  return resolve(join(homeDir ?? homedir(), 'Downloads', 'Agent Hub'));
}

export interface UserSettingsStoreOptions {
  configDir?: string;
  settingsPath?: string;
  /** Optional Windows DACL hooks for testing and custom environments. */
  assertWindowsPrivatePath?: (targetPath: string, isDirectory: boolean) => void;
  protectWindowsPrivatePath?: (targetPath: string, isDirectory: boolean) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function tryLstat(targetPath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

const WINDOWS_BROAD_ACCESS_PATTERN =
  /(?:^|\s)(?:BUILTIN\\Users|Everyone|NT AUTHORITY\\Authenticated Users|\\Users|S-1-1-0|S-1-5-11|S-1-5-32-545)\s*:/i;

const WINDOWS_SID_PATTERN = /^S-\d+-\d+(?:-\d+)+$/;
let cachedWindowsUserSid: string | null | undefined;

export function parseWhoamiUserSidCsv(csvLine: string): string | null {
  const trimmed = csvLine.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(',').map((segment) => segment.trim().replace(/^"|"$/g, ''));
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const candidate = parts[i];
    if (candidate && WINDOWS_SID_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function resolveCurrentWindowsUserPrincipal(): string | null {
  if (cachedWindowsUserSid === undefined) {
    try {
      const output = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5_000,
      });
      cachedWindowsUserSid = parseWhoamiUserSidCsv(output);
    } catch {
      cachedWindowsUserSid = null;
    }
  }
  if (cachedWindowsUserSid) {
    return `*${cachedWindowsUserSid}`;
  }
  const username = process.env.USERNAME?.trim();
  return username || null;
}

function defaultAssertWindowsPrivatePath(targetPath: string): void {
  if (process.platform !== 'win32') return;
  const output = execFileSync('icacls', [targetPath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5_000,
  });
  if (WINDOWS_BROAD_ACCESS_PATTERN.test(output)) {
    throw Object.assign(new Error(`UNSAFE_PRIVATE_PERMISSIONS: ${targetPath}`), {
      code: 'UNSAFE_PRIVATE_PERMISSIONS',
    });
  }
}

export function buildWindowsPrivateIcaclsArgs(
  targetPath: string,
  principal: string,
  isDirectory: boolean,
): string[] {
  const perm = isDirectory ? '(OI)(CI)(F)' : '(F)';
  return [
    targetPath,
    '/inheritance:r',
    '/grant:r',
    `${principal}:${perm}`,
    '/grant:r',
    `*S-1-5-18:${perm}`,
    '/grant:r',
    `*S-1-5-32-544:${perm}`,
  ];
}

function defaultProtectWindowsPrivatePath(targetPath: string, isDirectory: boolean): void {
  if (process.platform !== 'win32') return;
  const principal = resolveCurrentWindowsUserPrincipal();
  if (!principal) {
    throw Object.assign(new Error(`UNSAFE_PRIVATE_PERMISSIONS: unable to resolve Windows user`), {
      code: 'UNSAFE_PRIVATE_PERMISSIONS',
    });
  }
  execFileSync('icacls', buildWindowsPrivateIcaclsArgs(targetPath, principal, isDirectory), {
    stdio: 'pipe',
    windowsHide: true,
    timeout: 5_000,
  });
}

function normalizeOptionalSettingString(
  value: unknown,
  fieldName: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw Object.assign(new Error(`INVALID_USER_SETTINGS: ${fieldName} must be a string or null`), {
      code: 'INVALID_USER_SETTINGS',
    });
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw Object.assign(
      new Error(`INVALID_USER_SETTINGS: ${fieldName} exceeds maximum length (${maxLength})`),
      { code: 'INVALID_USER_SETTINGS' },
    );
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw Object.assign(
        new Error(`INVALID_USER_SETTINGS: ${fieldName} contains control characters`),
        { code: 'INVALID_USER_SETTINGS' },
      );
    }
  }
  return trimmed;
}

function parseStoredAgentDefaultModel(raw: unknown): AgentDefaultModelConfig {
  if (!isPlainObject(raw)) {
    return { model: null, effort: null };
  }
  const model =
    typeof raw.model === 'string' && raw.model.trim()
      ? normalizeOptionalSettingString(raw.model, 'model', 200)
      : null;
  const effort =
    typeof raw.effort === 'string' && raw.effort.trim()
      ? normalizeOptionalSettingString(raw.effort, 'effort', 64)
      : null;
  return { model, effort };
}

function parseStoredFileTransferSettings(raw: unknown): FileTransferUserSettings {
  if (!isPlainObject(raw)) {
    return { receiveDirectory: null };
  }
  const receiveDirectory =
    typeof raw.receiveDirectory === 'string' && raw.receiveDirectory.trim()
      ? normalizeOptionalSettingString(raw.receiveDirectory, 'fileTransfer.receiveDirectory', 1024)
      : null;
  return { receiveDirectory };
}

/**
 * Returns default user settings with ZERO hardcoded model IDs.
 * Every agent defaults to `{ model: null, effort: null }` (follow target terminal default).
 */
export function defaultUserSettings(): UserSettingsV1 {
  return {
    schemaVersion: USER_SETTINGS_SCHEMA_VERSION,
    updatedAt: new Date(0).toISOString(),
    defaultModels: {
      antigravity: { model: null, effort: null },
      codex: { model: null, effort: null },
      easywork: { model: null, effort: null },
    },
    fileTransfer: {
      receiveDirectory: null,
    },
  };
}

/**
 * Resolves effective model & effort for NEW session/task creation according to strict priority:
 *   explicit CLI/UI argument > saved user settings default > target terminal native default (omitted).
 *
 * Rules:
 * - If caller passes explicit `--model` (including empty string), it always wins over saved default model.
 * - If caller passes explicit `--effort` (including empty string), it always wins over saved default effort.
 * - If caller passes explicit `--model` WITHOUT `--effort`:
 *     - if the explicit model matches the saved default model, inherit saved default effort;
 *     - if the explicit model differs from the saved default model, do NOT inject unrelated saved effort.
 * - If `requireModelForEffort` is true (e.g. Antigravity), never inject saved default effort
 *   when no model is resolved.
 */
export function resolveEffectiveModelAndEffort(
  configured: AgentDefaultModelConfig | undefined,
  explicit: { model?: string; effort?: string },
  options: { requireModelForEffort?: boolean } = {},
): { model?: string; effort?: string } {
  const hasExplicitModel = explicit.model !== undefined;
  const hasExplicitEffort = explicit.effort !== undefined;
  const explicitModelTrimmed = hasExplicitModel ? explicit.model!.trim() : undefined;
  const defaultModel = configured?.model?.trim() || undefined;
  const defaultEffort = configured?.effort?.trim() || undefined;

  const model = hasExplicitModel ? explicit.model : defaultModel;
  let effort: string | undefined;

  if (hasExplicitEffort) {
    effort = explicit.effort;
  } else if (!hasExplicitModel) {
    effort = defaultEffort;
  } else if (defaultModel !== undefined && explicitModelTrimmed === defaultModel) {
    effort = defaultEffort;
  }

  if (options.requireModelForEffort && (!model || !model.trim()) && !hasExplicitEffort) {
    effort = undefined;
  }

  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

/**
 * Shared cross-platform private user settings store persisted at
 * `~/.config/agent-hub/user-settings-v1.json` (Windows: `%USERPROFILE%\.config\agent-hub\user-settings-v1.json`).
 * Uses 0600 atomic private writes, checks directory & file symlinks (including dangling symlinks) via `lstat`,
 * verifies Windows private DACL when applicable, and preserves unknown extension fields across updates.
 */
export class UserSettingsStore {
  readonly configDir: string;
  readonly settingsPath: string;
  private readonly assertWinAcl: (targetPath: string, isDirectory: boolean) => void;
  private readonly protectWinAcl: (targetPath: string, isDirectory: boolean) => void;

  constructor(options: UserSettingsStoreOptions = {}) {
    this.configDir = resolveAgentHubConfigDir(options.configDir);
    this.settingsPath = options.settingsPath ?? join(this.configDir, USER_SETTINGS_FILENAME);
    this.assertWinAcl =
      options.assertWindowsPrivatePath ??
      ((p) => {
        defaultAssertWindowsPrivatePath(p);
      });
    this.protectWinAcl =
      options.protectWindowsPrivatePath ??
      ((p, isDirectory) => {
        defaultProtectWindowsPrivatePath(p, isDirectory);
      });
  }

  private assertConfigDirShapeIfPresent(): boolean {
    const dirStat = tryLstat(this.configDir);
    if (!dirStat) return false;
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw Object.assign(new Error(`UNSAFE_PRIVATE_PATH: ${this.configDir}`), {
        code: 'UNSAFE_PRIVATE_PATH',
      });
    }
    return true;
  }

  private readRawRecord(): Record<string, unknown> | null {
    if (!this.assertConfigDirShapeIfPresent()) return null;
    // Use lstatSync directly instead of existsSync so dangling symlinks are detected and rejected,
    // while an empty/uninitialized configDir without user-settings-v1.json is allowed to initialize.
    const fileStat = tryLstat(this.settingsPath);
    if (!fileStat) return null;
    assertSafePrivateRead(this.configDir, true);
    this.assertWinAcl(this.configDir, true);
    assertSafePrivateRead(this.settingsPath, false);
    this.assertWinAcl(this.settingsPath, false);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8'));
    } catch {
      throw Object.assign(
        new Error(`INVALID_USER_SETTINGS: ${this.settingsPath} is not valid JSON`),
        { code: 'INVALID_USER_SETTINGS' },
      );
    }
    if (!isPlainObject(parsed)) {
      throw Object.assign(new Error(`INVALID_USER_SETTINGS: root must be a JSON object`), {
        code: 'INVALID_USER_SETTINGS',
      });
    }
    if (
      parsed.schemaVersion !== undefined &&
      parsed.schemaVersion !== USER_SETTINGS_SCHEMA_VERSION
    ) {
      throw Object.assign(
        new Error(
          `UNSUPPORTED_USER_SETTINGS_SCHEMA: expected ${USER_SETTINGS_SCHEMA_VERSION}, got ${String(parsed.schemaVersion)}`,
        ),
        { code: 'UNSUPPORTED_USER_SETTINGS_SCHEMA' },
      );
    }
    return parsed;
  }

  read(): UserSettingsV1 {
    const raw = this.readRawRecord();
    if (!raw) return defaultUserSettings();
    const rawDefaultModels = isPlainObject(raw.defaultModels) ? raw.defaultModels : {};
    return {
      schemaVersion: USER_SETTINGS_SCHEMA_VERSION,
      updatedAt:
        typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
          ? raw.updatedAt
          : new Date(0).toISOString(),
      defaultModels: {
        antigravity: parseStoredAgentDefaultModel(rawDefaultModels.antigravity),
        codex: parseStoredAgentDefaultModel(rawDefaultModels.codex),
        easywork: parseStoredAgentDefaultModel(rawDefaultModels.easywork),
      },
      fileTransfer: parseStoredFileTransferSettings(raw.fileTransfer),
    };
  }

  update(input: UpdateUserSettingsInput): UserSettingsV1 {
    if (!isPlainObject(input)) {
      throw Object.assign(new Error('INVALID_USER_SETTINGS: update input must be an object'), {
        code: 'INVALID_USER_SETTINGS',
      });
    }
    const existingRaw = this.readRawRecord() ?? {};
    const existingDefaultModels = isPlainObject(existingRaw.defaultModels)
      ? existingRaw.defaultModels
      : {};
    const patchDefaultModels = input.defaultModels;
    if (patchDefaultModels !== undefined && !isPlainObject(patchDefaultModels)) {
      throw Object.assign(new Error('INVALID_USER_SETTINGS: defaultModels must be an object'), {
        code: 'INVALID_USER_SETTINGS',
      });
    }

    const nextDefaultModelsRaw: Record<string, unknown> = { ...existingDefaultModels };
    for (const agent of DEFAULT_MODEL_AGENTS) {
      const existingAgentRaw = isPlainObject(existingDefaultModels[agent])
        ? existingDefaultModels[agent]
        : {};
      const current = parseStoredAgentDefaultModel(existingAgentRaw);
      const agentPatch = patchDefaultModels?.[agent];
      if (agentPatch !== undefined && !isPlainObject(agentPatch)) {
        throw Object.assign(
          new Error(`INVALID_USER_SETTINGS: defaultModels.${agent} must be an object`),
          { code: 'INVALID_USER_SETTINGS' },
        );
      }
      const nextModel =
        agentPatch && Object.hasOwn(agentPatch, 'model')
          ? normalizeOptionalSettingString(agentPatch.model, `defaultModels.${agent}.model`, 200)
          : current.model;
      const nextEffort =
        agentPatch && Object.hasOwn(agentPatch, 'effort')
          ? normalizeOptionalSettingString(agentPatch.effort, `defaultModels.${agent}.effort`, 64)
          : current.effort;

      nextDefaultModelsRaw[agent] = {
        ...existingAgentRaw,
        model: nextModel,
        effort: nextEffort,
      };
    }

    const existingFileTransferRaw = isPlainObject(existingRaw.fileTransfer)
      ? existingRaw.fileTransfer
      : {};
    const currentFileTransfer = parseStoredFileTransferSettings(existingFileTransferRaw);
    const patchFileTransfer = input.fileTransfer;
    if (patchFileTransfer !== undefined && !isPlainObject(patchFileTransfer)) {
      throw Object.assign(new Error('INVALID_USER_SETTINGS: fileTransfer must be an object'), {
        code: 'INVALID_USER_SETTINGS',
      });
    }
    const nextReceiveDirectory =
      patchFileTransfer && Object.hasOwn(patchFileTransfer, 'receiveDirectory')
        ? normalizeOptionalSettingString(
            patchFileTransfer.receiveDirectory,
            'fileTransfer.receiveDirectory',
            1024,
          )
        : currentFileTransfer.receiveDirectory;
    const nextFileTransferRaw: Record<string, unknown> = {
      ...existingFileTransferRaw,
      receiveDirectory: nextReceiveDirectory,
    };

    const updatedAt = new Date().toISOString();
    const nextRaw: Record<string, unknown> = {
      ...existingRaw,
      schemaVersion: USER_SETTINGS_SCHEMA_VERSION,
      updatedAt,
      defaultModels: nextDefaultModelsRaw,
      fileTransfer: nextFileTransferRaw,
    };

    this.assertConfigDirShapeIfPresent();
    ensurePrivateDirectory(this.configDir);
    this.protectWinAcl(this.configDir, true);
    this.assertWinAcl(this.configDir, true);
    writeAtomicPrivateFile(this.settingsPath, JSON.stringify(nextRaw, null, 2) + '\n', {
      beforeRename: (tempPath) => {
        this.protectWinAcl(tempPath, false);
        this.assertWinAcl(tempPath, false);
      },
    });

    return {
      schemaVersion: USER_SETTINGS_SCHEMA_VERSION,
      updatedAt,
      defaultModels: {
        antigravity: parseStoredAgentDefaultModel(nextDefaultModelsRaw.antigravity),
        codex: parseStoredAgentDefaultModel(nextDefaultModelsRaw.codex),
        easywork: parseStoredAgentDefaultModel(nextDefaultModelsRaw.easywork),
      },
      fileTransfer: parseStoredFileTransferSettings(nextFileTransferRaw),
    };
  }
}
