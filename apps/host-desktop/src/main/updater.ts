import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  appendFileSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { basename, dirname, join, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import {
  acquireAtomicSwapLock,
  acquireSwapMutexAsync,
  compareSemver,
  DESKTOP_UPDATE_CACHE_DIRNAME,
  DESKTOP_UPDATE_TRANSACTION_FILENAME,
  ensurePrivateDirectory,
  inspectPendingMacOsSelfBundleRollback,
  isSafeAssetArchiveFilename,
  normalizeAbsoluteSafePath,
  readSwapLockOwner,
  reconcileDesktopUpdateTransaction,
  recoverInterruptedMacOsSwap,
  releaseAtomicSwapLock,
  ReleaseManifestVerificationError,
  resetCorruptedDesktopUpdateRecords,
  resolveWindowsManagerHelper,
  selectAutoUpdateAsset,
  SWAP_LOCK_FILENAME_SUFFIX,
  SWAP_MUTEX_FILENAME_SUFFIX,
  validatePersistedTransactionRecord,
  verifySignedReleaseManifest,
  writeAtomicPrivateFile,
  type HostReleaseManifestPayload,
  type ReleaseManifestAsset,
  type SignedHostReleaseManifest,
  type TrustAnchorKey,
} from '@codex-manage/service-runtime';
export { DESKTOP_UPDATE_TRANSACTION_FILENAME, recoverInterruptedMacOsSwap };
import type {
  DesktopUpdateAvailableDto,
  DesktopUpdateRecoveryResultDto,
  DesktopUpdateStateDto,
  DesktopUpdateTransactionNoticeDto,
} from '../shared/ipc-contract.js';
import { redactDiagnosticText } from '../shared/redaction.js';
import {
  buildTrustedReleasePageUrl,
  PRODUCTION_ALLOWED_RELEASE_HOSTS,
} from './release-trust-config.js';

export const EXPECTED_MACOS_BUNDLE_ID = 'com.bcai.agenthub.hostmanager';
export const DESKTOP_UPDATE_DIAGNOSTIC_LOG_FILENAME = 'update-diagnostics.log';
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_REDIRECTS = 3;
const MAX_DIAGNOSTIC_LOG_BYTES = 256 * 1024;
const DIAGNOSTIC_TAIL_BYTES = 64 * 1024;
const DEFAULT_CLEANUP_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
const DEFAULT_WIN_INSTALLER_EARLY_EXIT_OBSERVE_MS = 600;
const DEFAULT_GC_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_GC_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_GC_KEEP_RECENT_ARCHIVES = 3;
const DIAGNOSTIC_KEY_ERROR_RE =
  /\b(?:ERROR|WARN|FAILED|FATAL|TIMEOUT|EXCEPTION|ROLLBACK|CLEANUP_FAILED|WIN_INSTALLER_)\b|失败|异常|未完成|超时|拒绝/i;

export function classifyWindowsOsErrorHint(code?: string): string {
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return '目录或文件权限不足，或被安全软件实时防护拦截';
    case 'EBUSY':
    case 'ETXTBSY':
      return '目标文件正被旧进程或安全软件占用';
    case 'ENOSPC':
      return '目标磁盘可用空间不足';
    case 'ENAMETOOLONG':
      return '目标路径长度超过系统限制';
    case 'ENOENT':
      return '安装程序文件或目标目录不存在（可能已被清理或隔离）';
    default:
      return '';
  }
}

/**
 * Segment-boundary path overlap check (never raw substring match):
 * returns true if pathA equals pathB or either is a descendant of the other.
 */
export function pathsOverlapStrict(pathA: string, pathB: string, caseInsensitive = false): boolean {
  const normalize = (raw: string): string => {
    let p = raw.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
    if (p.length > 1 && !/^[a-zA-Z]:\/$/.test(p)) {
      p = p.replace(/\/+$/, '');
    }
    return p;
  };
  let a = normalize(pathA);
  let b = normalize(pathB);
  if (!a || !b) return false;
  if (caseInsensitive || /^[a-zA-Z]:/.test(a) || /^[a-zA-Z]:/.test(b)) {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  if (a === b) return true;
  const aPrefix = a.endsWith('/') ? a : `${a}/`;
  const bPrefix = b.endsWith('/') ? b : `${b}/`;
  return a.startsWith(bPrefix) || b.startsWith(aPrefix);
}

export interface DirectoryWriteProbeResult {
  ok: boolean;
  code?: string;
  phase?: 'create' | 'rename' | 'delete';
}

/**
 * Performs a real create -> rename -> delete probe inside `dirPath` to verify that ACLs,
 * read-only policies, and AV rename hooks will not break atomic replacement or Squirrel install.
 */
export function probeDirectoryWriteRenameDelete(dirPath: string): DirectoryWriteProbeResult {
  const token = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const tmpPath = join(dirPath, `.agent-hub-write-probe-${token}.tmp`);
  const renPath = join(dirPath, `.agent-hub-write-probe-${token}.ren`);
  let phase: 'create' | 'rename' | 'delete' = 'create';
  try {
    writeFileSync(tmpPath, 'ok', { flag: 'wx', mode: 0o600 });
    phase = 'rename';
    renameSync(tmpPath, renPath);
    phase = 'delete';
    unlinkSync(renPath);
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'EIO';
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* Best-effort cleanup. */
    }
    try {
      rmSync(renPath, { force: true });
    } catch {
      /* Best-effort cleanup. */
    }
    return { ok: false, code, phase };
  }
}

export interface WindowsPeInspectionResult {
  ok: boolean;
  reason?:
    'missing' | 'not-a-regular-file' | 'empty-or-truncated' | 'invalid-pe-header' | 'unreadable';
  sizeBytes?: number;
}

/**
 * Lightweight Windows PE executable preflight check before invoking Setup.exe:
 * rejects missing, symlinked, truncated, or AV-emptied files lacking the `MZ` magic header.
 */
export function inspectWindowsPeExecutable(filePath: string): WindowsPeInspectionResult {
  if (!existsSync(filePath)) return { ok: false, reason: 'missing' };
  let fd: number | undefined;
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) return { ok: false, reason: 'not-a-regular-file' };
    if (lst.size < 64) return { ok: false, reason: 'empty-or-truncated', sizeBytes: lst.size };
    fd = openSync(filePath, 'r');
    const header = Buffer.alloc(2);
    const bytesRead = readSync(fd, header, 0, 2, 0);
    if (bytesRead < 2 || header[0] !== 0x4d || header[1] !== 0x5a) {
      return { ok: false, reason: 'invalid-pe-header', sizeBytes: lst.size };
    }
    return { ok: true, sizeBytes: lst.size };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Ignore close error. */
      }
    }
  }
}

export interface DiagnosticLogTailSummary {
  label: string;
  path: string;
  recentLines: string[];
  keyErrorLine?: string;
}

/**
 * Safely reads the tail (up to 64 KiB) of a UTF-8 or Windows UTF-16LE BOM log file
 * and returns redacted recent lines plus the most recent error/warning line.
 */
export function readDiagnosticLogTailLines(
  filePath: string,
  maxLines = 10,
): { recentLines: string[]; keyErrorLine?: string } | null {
  if (!existsSync(filePath)) return null;
  let fd: number | undefined;
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink() || lst.size === 0) return null;
    fd = openSync(filePath, 'r');
    const totalBytes = lst.size;
    const headerLen = Math.min(2, totalBytes);
    const header = Buffer.alloc(headerLen);
    if (headerLen > 0) readSync(fd, header, 0, headerLen, 0);
    const isUtf16Le = headerLen >= 2 && header[0] === 0xff && header[1] === 0xfe;
    let offset = Math.max(0, totalBytes - DIAGNOSTIC_TAIL_BYTES);
    if (isUtf16Le && offset < 2) offset = Math.min(2, totalBytes);
    if (isUtf16Le && offset % 2 === 1 && offset + 1 <= totalBytes) offset += 1;
    const length = Math.max(0, totalBytes - offset);
    if (length === 0) return null;
    const buf = Buffer.alloc(length);
    const readCount = readSync(fd, buf, 0, length, offset);
    const slice = buf.subarray(0, readCount);
    const rawText = (isUtf16Le ? slice.toString('utf16le') : slice.toString('utf8')).replace(
      /^\uFEFF/,
      '',
    );
    const lines = rawText
      .split(/\r?\n/)
      .map((line) => redactDiagnosticText(line.trim()))
      .filter((line) => line.length > 0);
    if (lines.length === 0) return null;
    const recentLines = lines.slice(-maxLines);
    const keyErrorLine =
      [...lines].reverse().find((line) => DIAGNOSTIC_KEY_ERROR_RE.test(line)) ?? recentLines.at(-1);
    return { recentLines, ...(keyErrorLine ? { keyErrorLine } : {}) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Ignore close error. */
      }
    }
  }
}

export function collectDesktopUpdateDiagnosticLogs(
  updatesDir: string,
  options: { platform?: NodeJS.Platform; windowsLocalAppDataDir?: string } = {},
): DiagnosticLogTailSummary[] {
  const platform = options.platform ?? process.platform;
  const results: DiagnosticLogTailSummary[] = [];
  const mainLog = join(updatesDir, DESKTOP_UPDATE_DIAGNOSTIC_LOG_FILENAME);
  const mainTail = readDiagnosticLogTailLines(mainLog, 8);
  if (mainTail) {
    results.push({ label: '桌面更新阶段日志', path: mainLog, ...mainTail });
  }
  if (platform === 'win32') {
    const localAppData = options.windowsLocalAppDataDir ?? process.env.LOCALAPPDATA ?? '';
    if (localAppData) {
      const squirrelCandidates = [
        join(localAppData, 'AgentHubHostManager', 'SquirrelSetup.log'),
        join(localAppData, 'SquirrelTemp', 'SquirrelSetup.log'),
      ];
      for (const candidate of squirrelCandidates) {
        const tail = readDiagnosticLogTailLines(candidate, 8);
        if (tail) {
          results.push({ label: 'Windows Squirrel 安装日志', path: candidate, ...tail });
          break;
        }
      }
    }
  }
  return results;
}

export interface DesktopUpdateTransactionRecord {
  version: 1;
  transactionId: string;
  stage: 'installer-launch-requested' | 'succeeded' | 'failed' | 'outcome-unknown';
  fromVersion: string;
  targetVersion: string;
  assetFilename: string;
  assetSha256: string;
  prevBackupPath?: string;
  expectedAppBundlePath?: string;
  createdAt: string;
  updatedAt: string;
  noticeAcknowledgedAt?: string;
  errorMessage?: string;
}

export interface InstallEnvironmentPreflight {
  canInstallInPlace: boolean;
  code?:
    | 'MACOS_APP_TRANSLOCATED'
    | 'MACOS_READ_ONLY_VOLUME'
    | 'MACOS_DIR_NOT_WRITABLE'
    | 'MACOS_APP_PATH_MISSING'
    | 'WINDOWS_DIR_NOT_WRITABLE'
    | 'WINDOWS_UPDATE_DIR_OVERLAP'
    | 'UNSUPPORTED_ASSET_KIND';
  reason?: string;
}

function inspectDirWriteAccess(
  dirPath: string,
): 'writable' | 'read-only-fs' | 'permission-denied' | 'not-found' | 'probe-failed' {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return 'writable';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EROFS') return 'read-only-fs';
    if (code === 'ENOENT') return 'not-found';
    if (code === 'EACCES' || code === 'EPERM') return 'permission-denied';
    return 'probe-failed';
  }
}

export function inspectMacOsInstallEnvironment(
  appBundlePath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  options: {
    checkDirWritable?: (dirPath: string) => boolean;
    checkReadOnlyMount?: (targetPath: string) => boolean;
  } = {},
): InstallEnvironmentPreflight {
  if (platform !== 'darwin' || !appBundlePath) {
    return { canInstallInPlace: true };
  }
  const normalized = appBundlePath.replaceAll('\\', '/');
  if (normalized.includes('/AppTranslocation/')) {
    return {
      canInstallInPlace: false,
      code: 'MACOS_APP_TRANSLOCATED',
      reason:
        '当前应用正运行在 macOS App Translocation 隔离路径，请先将应用移入「应用程序」文件夹并重新打开后再使用应用内更新。',
    };
  }
  const parentDir = dirname(appBundlePath);
  if (options.checkReadOnlyMount) {
    if (options.checkReadOnlyMount(parentDir)) {
      return {
        canInstallInPlace: false,
        code: 'MACOS_READ_ONLY_VOLUME',
        reason:
          '当前应用位于只读卷（例如已挂载的 DMG 磁盘映像），请先拖入「应用程序」文件夹并重新打开后再更新。',
      };
    }
    if (options.checkDirWritable && !options.checkDirWritable(parentDir)) {
      return {
        canInstallInPlace: false,
        code: 'MACOS_DIR_NOT_WRITABLE',
        reason:
          '当前应用所在目录缺少写入权限，请使用受信发布页提供的手动安装包覆盖安装或移至当前用户可写目录。',
      };
    }
    return { canInstallInPlace: true };
  }
  const access = inspectDirWriteAccess(parentDir);
  if (access === 'read-only-fs') {
    return {
      canInstallInPlace: false,
      code: 'MACOS_READ_ONLY_VOLUME',
      reason:
        '当前应用位于只读卷（例如已挂载的 DMG 磁盘映像），请先拖入「应用程序」文件夹并重新打开后再更新。',
    };
  }
  if (access === 'not-found') {
    return {
      canInstallInPlace: false,
      code: 'MACOS_APP_PATH_MISSING',
      reason: '未找到当前应用所在安装目录，无法执行应用内替换，请前往发布页手动重新安装。',
    };
  }
  if (access === 'permission-denied' || access === 'probe-failed') {
    return {
      canInstallInPlace: false,
      code: 'MACOS_DIR_NOT_WRITABLE',
      reason:
        access === 'probe-failed'
          ? '无法核实当前应用目录写入权限，请前往发布页使用手动安装包升级。'
          : '当前应用所在目录缺少写入权限，请使用受信发布页提供的手动安装包覆盖安装或移至当前用户可写目录。',
    };
  }
  if (options.checkDirWritable && !options.checkDirWritable(parentDir)) {
    return {
      canInstallInPlace: false,
      code: 'MACOS_DIR_NOT_WRITABLE',
      reason:
        '当前应用所在目录缺少写入权限，请使用受信发布页提供的手动安装包覆盖安装或移至当前用户可写目录。',
    };
  }
  return { canInstallInPlace: true };
}

export function inspectWindowsInstallEnvironment(
  updatesDir: string,
  platform: NodeJS.Platform = process.platform,
  options: {
    windowsLocalAppDataDir?: string;
    checkDirWritable?: (dirPath: string) => boolean;
    probeDir?: (dirPath: string) => DirectoryWriteProbeResult;
  } = {},
): InstallEnvironmentPreflight {
  if (platform !== 'win32') {
    return { canInstallInPlace: true };
  }
  const localAppData =
    options.windowsLocalAppDataDir ??
    (process.platform === 'win32' ? (process.env.LOCALAPPDATA ?? '') : '');
  if (!localAppData) {
    return { canInstallInPlace: true };
  }
  const squirrelRoot = join(localAppData, 'AgentHubHostManager');
  if (pathsOverlapStrict(updatesDir, squirrelRoot, true)) {
    return {
      canInstallInPlace: false,
      code: 'WINDOWS_UPDATE_DIR_OVERLAP',
      reason:
        '更新暂存目录与 Windows 应用安装目录存在重叠，为避免升级过程自锁或误删文件，请改为通过受信发布页手动安装。',
    };
  }
  const probeTarget = existsSync(squirrelRoot) ? squirrelRoot : localAppData;
  if (options.checkDirWritable && !options.checkDirWritable(probeTarget)) {
    return {
      canInstallInPlace: false,
      code: 'WINDOWS_DIR_NOT_WRITABLE',
      reason:
        'Windows 应用安装目录缺少写入权限，请检查目录权限或安全软件拦截后改用受信发布页手动安装。',
    };
  }
  const probe = (options.probeDir ?? probeDirectoryWriteRenameDelete)(probeTarget);
  if (!probe.ok) {
    const hint = classifyWindowsOsErrorHint(probe.code);
    return {
      canInstallInPlace: false,
      code: 'WINDOWS_DIR_NOT_WRITABLE',
      reason: `Windows 应用安装目录不可写或无法原子改名（${probe.phase ?? 'probe'}/${probe.code ?? 'EIO'}${hint ? `：${hint}` : ''}），请检查目录权限或安全软件拦截后改用受信发布页手动安装。`,
    };
  }
  return { canInstallInPlace: true };
}

export interface HostDesktopUpdaterOptions {
  currentVersion: string;
  channel: 'stable' | 'beta';
  stateDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  appBundlePath?: string;
  feedUrl?: string;
  trustAnchors?: readonly TrustAnchorKey[];
  allowedHostnames?: readonly string[];
  /** Test-only PEM CA certificate for isolated local HTTPS release server tests. */
  testCaCertPem?: string | Buffer;
  /** Shared persistent sequence floor getter/setter so auto-updater & manual downloads share one floor. */
  minAcceptedSequence?: number;
  getMinAcceptedSequence?: () => number;
  getMinSecurityVersion?: () => string;
  getPersistedMinSecurityVersion?: () => string | undefined;
  isSequencePersistenceUncertain?: () => boolean;
  confirmSequencePersistence?: () => boolean;
  minSecurityVersion?: string;
  /** Enforce strict OS code signature verification (true in packaged production builds). */
  requireSignedBundle?: boolean;
  /** Defer transaction reconciliation until confirmAppReadyForReconciliation() is called after mainWindow loads. */
  deferReconciliation?: boolean;
  onSequenceAdvanced?: (sequence: number, minSecurityVersion?: string) => void;
  onDiagnostic?: (entry: {
    scope: string;
    stage: string;
    level: 'info' | 'warn' | 'error';
    message: string;
  }) => void;
  onStateChanged?: (state: DesktopUpdateStateDto) => void;
  /** Override available disk space check for deterministic tests. */
  getAvailableDiskBytes?: (dirPath: string) => number;
  /** Override directory writability / read-only mount checks for deterministic tests. */
  checkDirWritable?: (dirPath: string) => boolean;
  checkReadOnlyMount?: (targetPath: string) => boolean;
  /** Override macOS archive verification for non-macOS / mock unit tests. */
  verifyStagedPackageOverride?: (context: {
    platform: NodeJS.Platform;
    stagedFilePath: string;
    asset: ReleaseManifestAsset;
    targetVersion: string;
  }) => Promise<void>;
  /** Override installer launch for deterministic tests without killing test runner process. */
  executeInstall?: (context: {
    platform: NodeJS.Platform;
    stagedFilePath: string;
    asset: ReleaseManifestAsset;
    targetVersion: string;
    appBundlePath?: string;
    transactionPath: string;
    prevBackupPath?: string;
  }) => Promise<void>;
  /** Override manifest loader when feed is injected directly from local test file. */
  loadManifestOverride?: () => Promise<SignedHostReleaseManifest>;
  /** Optional hook to quit Electron cleanly right after confirming the detached updater handoff started. */
  requestAppQuit?: () => void;
  /** Override bounded backoff delays (ms) for auto-retrying transient Windows post-update cleanup locks. */
  cleanupRetryDelaysMs?: readonly number[];
  /** Override early-exit observation window (ms) after spawning Windows Setup.exe (default 600ms). */
  windowsInstallerEarlyExitObserveMs?: number;
  /** Override LOCALAPPDATA path for Windows target-volume disk preflight & Squirrel log diagnostics. */
  windowsLocalAppDataDir?: string;
}

function sha256File(filePath: string): string {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function defaultAvailableDiskBytes(dirPath: string): number {
  const target = existsSync(dirPath) ? dirPath : dirname(dirPath);
  const stats = statfsSync(target);
  return Number(stats.bavail) * Number(stats.bsize);
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ENETDOWN',
  'ECONNABORTED',
  'NETWORK_ERROR',
  'DOWNLOAD_NETWORK_ERROR',
  'HTTP_408',
  'HTTP_429',
  'HTTP_500',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
]);

const NON_TRUST_LOCAL_ERROR_CODES = new Set([
  'ABORTED',
  'CLEANUP_FAILED',
  'FEED_NOT_CONFIGURED',
  'NO_UPDATE_AVAILABLE',
  'MANUAL_INSTALL_REQUIRED',
  'INSTALL_BLOCKED',
  'INSUFFICIENT_DISK_SPACE',
  'INSUFFICIENT_TARGET_DISK_SPACE',
  'MACOS_APP_TRANSLOCATED',
  'MACOS_READ_ONLY_VOLUME',
  'MACOS_DIR_NOT_WRITABLE',
  'MACOS_APP_PATH_MISSING',
  'WINDOWS_DIR_NOT_WRITABLE',
  'WINDOWS_UPDATE_DIR_OVERLAP',
  'UNSUPPORTED_ASSET_KIND',
  'ASSET_INTEGRITY_MISMATCH',
  'ASSET_SIZE_EXCEEDED',
  'INVALID_ARCHIVE',
  'INVALID_APP_METADATA',
  'MISSING_EXECUTABLE',
  'BUNDLE_ID_MISMATCH',
  'VERSION_MISMATCH',
  'CODESIGN_INVALID',
  'CODESIGN_IDENTITY_MISMATCH',
  'AUTHENTICODE_CHECK_FAILED',
  'AUTHENTICODE_INVALID',
  'AUTHENTICODE_IDENTITY_MISMATCH',
  'SIGNATURE_IDENTITY_REQUIRED',
  'STAGED_FILE_MODIFIED',
  'APP_BUNDLE_NOT_FOUND',
  'SWAP_IN_PROGRESS',
  'INSTALL_LAUNCH_FAILED',
  'WIN_SPAWN_FAILED',
  'WIN_INSTALLER_CORRUPTED',
  'WIN_INSTALLER_EARLY_EXIT',
]);

/**
 * Default-closed trust classification:
 * Only an explicit finite allowlist of pure network/HTTP errors are treated as transient.
 * Every unknown TLS/X.509 error (including Node's catch-all `UNSPECIFIED`) defaults to `trust`
 * and invalidates cached candidates immediately!
 */
function isTrustFailureCode(code: string): boolean {
  if (TRANSIENT_NETWORK_CODES.has(code)) return false;
  if (NON_TRUST_LOCAL_ERROR_CODES.has(code)) return false;
  return true;
}

/**
 * Validates an already-extracted macOS .app directory strictly inside `extractRoot`:
 * - Rejects symlinks for `.app` root, `Contents`, `Contents/MacOS`, and `CFBundleExecutable`.
 * - Verifies `realpath` containment inside `extractRoot` and `realAppRoot`.
 * - Enforces exact Bundle ID, exact version, executable permission, and leaf codesign identity.
 */
function verifyExtractedMacOsAppBundle(
  extractRoot: string,
  targetVersion: string,
  asset: ReleaseManifestAsset,
  requireSignedBundle: boolean,
  expectedAppName = 'Agent Hub Host Manager.app',
): string {
  const realExtractRoot = realpathSync(extractRoot);
  let extractedApp = join(extractRoot, expectedAppName);
  if (!existsSync(extractedApp)) {
    const topApps = readdirSync(extractRoot).filter((entry) => entry.endsWith('.app'));
    if (topApps.length === 1 && topApps[0]) {
      extractedApp = join(extractRoot, topApps[0]);
    }
  }
  if (!existsSync(extractedApp) || !lstatSync(extractedApp).isDirectory()) {
    throw Object.assign(
      new Error('更新归档内缺少有效的真实 .app 应用包目录（拒绝符号链接），已拒绝安装'),
      {
        code: 'INVALID_ARCHIVE',
      },
    );
  }
  const realAppRoot = realpathSync(extractedApp);
  if (!realAppRoot.startsWith(`${realExtractRoot}${sep}`)) {
    throw Object.assign(new Error('更新应用包路径越界本次解包目录，已拒绝安装'), {
      code: 'INVALID_ARCHIVE',
    });
  }

  const contentsDir = join(extractedApp, 'Contents');
  const macosDir = join(contentsDir, 'MacOS');
  const plistPath = join(contentsDir, 'Info.plist');
  if (
    !existsSync(contentsDir) ||
    !lstatSync(contentsDir).isDirectory() ||
    !existsSync(plistPath) ||
    !lstatSync(plistPath).isFile()
  ) {
    throw Object.assign(new Error('更新应用包缺少合法的 Contents/Info.plist 元数据，已拒绝安装'), {
      code: 'INVALID_APP_METADATA',
    });
  }

  let plist: {
    CFBundleIdentifier?: unknown;
    CFBundleShortVersionString?: unknown;
    CFBundleExecutable?: unknown;
  };
  try {
    plist = JSON.parse(
      execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], {
        encoding: 'utf8',
        timeout: 15_000,
      }),
    ) as {
      CFBundleIdentifier?: unknown;
      CFBundleShortVersionString?: unknown;
      CFBundleExecutable?: unknown;
    };
  } catch {
    throw Object.assign(new Error('无法解析更新应用包 Info.plist，已拒绝安装'), {
      code: 'INVALID_APP_METADATA',
    });
  }

  if (plist.CFBundleIdentifier !== EXPECTED_MACOS_BUNDLE_ID) {
    throw Object.assign(new Error('更新包 Bundle ID 与当前应用不一致，已中止替换'), {
      code: 'BUNDLE_ID_MISMATCH',
    });
  }

  if (
    typeof plist.CFBundleShortVersionString !== 'string' ||
    plist.CFBundleShortVersionString.trim() !== targetVersion
  ) {
    throw Object.assign(new Error('更新包内部版本号缺失或与签名清单不一致，已中止替换'), {
      code: 'VERSION_MISMATCH',
    });
  }

  if (
    typeof plist.CFBundleExecutable !== 'string' ||
    plist.CFBundleExecutable.trim().length === 0 ||
    plist.CFBundleExecutable.includes('/') ||
    plist.CFBundleExecutable.includes('..') ||
    !existsSync(macosDir) ||
    !lstatSync(macosDir).isDirectory()
  ) {
    throw Object.assign(
      new Error('更新应用包缺少有效的 CFBundleExecutable 可执行声明，已拒绝安装'),
      {
        code: 'MISSING_EXECUTABLE',
      },
    );
  }
  const execFullPath = join(macosDir, plist.CFBundleExecutable);
  if (!existsSync(execFullPath) || !lstatSync(execFullPath).isFile()) {
    throw Object.assign(new Error('更新应用包缺少包内常规主程序文件（拒绝符号链接），已拒绝安装'), {
      code: 'MISSING_EXECUTABLE',
    });
  }
  const realExecPath = realpathSync(execFullPath);
  if (!realExecPath.startsWith(`${realAppRoot}${sep}`)) {
    throw Object.assign(new Error('更新应用包主程序路径越界应用包目录，已拒绝安装'), {
      code: 'MISSING_EXECUTABLE',
    });
  }
  try {
    accessSync(realExecPath, fsConstants.X_OK);
  } catch {
    throw Object.assign(new Error('更新应用包主程序缺少可执行权限，已拒绝安装'), {
      code: 'MISSING_EXECUTABLE',
    });
  }

  if (requireSignedBundle && !asset.signatureIdentity) {
    throw Object.assign(new Error('正式版更新清单缺少 macOS 代码签名主体声明，已拒绝自动安装'), {
      code: 'SIGNATURE_IDENTITY_REQUIRED',
    });
  }

  if (asset.signatureIdentity) {
    try {
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', extractedApp], {
        stdio: 'ignore',
        timeout: 30_000,
      });
    } catch {
      throw Object.assign(new Error('更新应用包 macOS 代码签名校验未通过，已中止替换'), {
        code: 'CODESIGN_INVALID',
      });
    }
    const sigCheck = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=2', extractedApp], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    const sigLines = `${sigCheck.stdout ?? ''}\n${sigCheck.stderr ?? ''}`
      .split('\n')
      .map((line) => line.trim());
    // Strictly check the FIRST Authority= line (leaf signer certificate, never intermediate/root CA)
    const leafAuthority = sigLines.find((line) => line.startsWith('Authority='));
    if (sigCheck.status !== 0 || leafAuthority !== `Authority=${asset.signatureIdentity}`) {
      throw Object.assign(new Error('更新应用包叶证书签名主体与发布清单声明不一致，已中止替换'), {
        code: 'CODESIGN_IDENTITY_MISMATCH',
      });
    }
  }
  return extractedApp;
}

/**
 * Verifies a staged macOS ZIP archive BEFORE offering "Restart & Install".
 */
export function verifyMacOsStagedZipArchive(
  zipPath: string,
  targetVersion: string,
  asset: ReleaseManifestAsset,
  requireSignedBundle: boolean,
  tempBaseDir: string,
  expectedAppName = 'Agent Hub Host Manager.app',
): void {
  const probeRoot = join(tempBaseDir, `.verify-${randomUUID()}`);
  mkdirSync(probeRoot, { recursive: true, mode: 0o700 });
  try {
    try {
      execFileSync('/usr/bin/ditto', ['-x', '-k', zipPath, probeRoot], {
        stdio: 'ignore',
        timeout: 60_000,
      });
    } catch {
      throw Object.assign(new Error('下载文件不是有效的 macOS ZIP 更新归档，已拒绝安装'), {
        code: 'INVALID_ARCHIVE',
      });
    }
    verifyExtractedMacOsAppBundle(
      probeRoot,
      targetVersion,
      asset,
      requireSignedBundle,
      expectedAppName,
    );
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

interface WindowsAuthenticodeVerdict {
  Status?: string;
  StatusCode?: number;
  Subject?: string;
  SimpleName?: string;
  SignatureType?: string;
}

export function parseWindowsAuthenticodeVerificationOutput(
  raw: string,
): WindowsAuthenticodeVerdict {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  // Native helper emits UTF-8 JSON. PowerShell emits ASCII base64-encoded UTF-8 JSON.
  const json = trimmed.startsWith('{') ? trimmed : Buffer.from(trimmed, 'base64').toString('utf8');
  return JSON.parse(json) as WindowsAuthenticodeVerdict;
}

// Child errors include command lines, paths and arbitrary stderr. Only project known categories.
function authenticodeExecutionFailure(cause: unknown): string {
  const { code, killed, stderr } = cause as {
    code?: string | number;
    killed?: boolean;
    stderr?: string;
  };
  let reason = 'execution-error';
  if (typeof code === 'number') reason = `exit=${code}`;
  else if (killed) reason = 'timeout';
  else if (
    code &&
    /^(ENOENT|EACCES|EPERM|EBUSY|ETIMEDOUT|ENOEXEC|ERR_CHILD_PROCESS_STDIO_MAXBUFFER)$/.test(code)
  ) {
    reason = code;
  }
  const summary = stderr?.match(
    /^(UNSAFE_WINDOWS_PRIVATE_STATE:ArgumentException|AUTHENTICODE_SERIALIZE_ERROR|USAGE|CommandNotFoundException)\b/m,
  )?.[1];
  return `${reason} stderr=${summary ?? (stderr ? 'redacted' : 'empty')}`;
}

async function runWindowsPowerShellAuthenticode(
  exePath: string,
  signal?: AbortSignal,
): Promise<string> {
  const powershell = win32.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe',
  );
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::ASCII',
    'Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1"',
    'Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1"',
    '$sig = Get-AuthenticodeSignature -LiteralPath $env:AGENT_HUB_VERIFY_SETUP_PATH',
    "$json = [PSCustomObject]@{ Status = [string]$sig.Status; SignatureType = [string]$sig.SignatureType; Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { '' }; SimpleName = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) } else { '' } } | ConvertTo-Json -Compress",
    '[Console]::WriteLine([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json)))',
  ].join('; ');
  // Avoid inherited PS7 module paths and keep the literal installer path out of script source.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !['PSMODULEPATH', 'AGENT_HUB_VERIFY_SETUP_PATH'].includes(name.toUpperCase()),
    ),
  );
  env.AGENT_HUB_VERIFY_SETUP_PATH = exePath;
  const { stdout } = await promisify(execFile)(
    powershell,
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { env, encoding: 'utf8', windowsHide: true, timeout: 20_000, ...(signal ? { signal } : {}) },
  );
  return stdout;
}

function readAuthenticodeVerdict(stdout: string): WindowsAuthenticodeVerdict | undefined {
  try {
    return parseWindowsAuthenticodeVerificationOutput(stdout);
  } catch {
    return undefined;
  }
}

function assertWindowsAuthenticodeVerdict(
  parsed: WindowsAuthenticodeVerdict | undefined,
  identity: string,
  verifier: 'native' | 'PowerShell',
): void {
  if (!parsed) {
    throw Object.assign(new Error(`${verifier} Authenticode 核验输出格式无效，已中止安装`), {
      code: 'AUTHENTICODE_CHECK_FAILED',
    });
  }
  if (typeof parsed.Status !== 'string' || !parsed.Status) {
    throw Object.assign(new Error(`${verifier} 未返回 Windows 签名状态，已中止安装`), {
      code: 'AUTHENTICODE_CHECK_FAILED',
    });
  }
  // Get-AuthenticodeSignature may prefer a catalog signature. Require the embedded signer
  // used by the native verifier, and never retry an explicit negative verdict.
  if (
    parsed.Status !== 'Valid' ||
    (parsed.StatusCode !== undefined && parsed.StatusCode !== 0) ||
    (verifier === 'PowerShell' && parsed.SignatureType !== 'Authenticode')
  ) {
    const status =
      /^(NotSigned|NotTrusted|UnknownError|HashMismatch|Expired|Revoked|NotSupportedFileFormat|Incompatible)$/.test(
        parsed.Status,
      )
        ? parsed.Status
        : 'Invalid';
    throw Object.assign(
      new Error(`Windows 安装包 Authenticode 签名无效（${verifier} ${status}）`),
      {
        code: 'AUTHENTICODE_INVALID',
      },
    );
  }
  const subject = typeof parsed.Subject === 'string' ? parsed.Subject.trim() : '';
  const simpleName = typeof parsed.SimpleName === 'string' ? parsed.SimpleName.trim() : '';
  if (subject !== identity && simpleName !== identity) {
    throw Object.assign(new Error('Windows 安装包签名证书主体与发布清单声明不一致，已中止安装'), {
      code: 'AUTHENTICODE_IDENTITY_MISMATCH',
    });
  }
}

/**
 * Generates the detached macOS post-exit swap & readiness-verified rollback script.
 * - Single-owner commit/rollback: ONLY this helper moves/deletes .prev during the swap window,
 *   using native `/usr/bin/plutil` structured JSON field extraction to verify exact transactionId + stage.
 * - Loss-proof rollback: moves broken target aside (`$TARGET.failed`) BEFORE restoring `$PREV -> $TARGET`,
 *   and only removes `$TARGET.failed` AFTER `$PREV -> $TARGET` succeeds!
 */
/**
 * Generates a standalone zero-dependency POSIX shell recovery tool persisted OUTSIDE `.app`
 * inside `<hostStateDir>/desktop-updates/recover-swap.sh`.
 * Handles missing `.app`, unconfirmed new `.app` left in place, AND already-committed transactions;
 * releases lock ONLY after terminal tx state is safely written!
 */
export function buildStandaloneMacOsRecoveryScript(_updatesDir?: string): string {
  return `#!/bin/sh
set -eu
umask 077
# Derive updatesDir from this script's own directory at runtime (ZERO interpolated paths in shell source!).
UPDATES_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$UPDATES_DIR" 2>/dev/null || cd /
CACHE_DIR="\${UPDATES_DIR}/${DESKTOP_UPDATE_CACHE_DIRNAME}"
TX_PATH="\${UPDATES_DIR}/${DESKTOP_UPDATE_TRANSACTION_FILENAME}"
LOCK_FILE="\${TX_PATH}${SWAP_LOCK_FILENAME_SUFFIX}"
MUTEX_FILE="\${TX_PATH}${SWAP_MUTEX_FILENAME_SUFFIX}"
COMMIT_INCOMPLETE="\${TX_PATH}.commit-incomplete"

if [ ! -f "$LOCK_FILE" ] && [ ! -f "$TX_PATH" ]; then
  echo '{"recovered":false,"restoredPrev":false,"reason":"NO_INTERRUPTED_SWAP"}'
  exit 0
fi

# Zero-wrapper OS kernel flock(2): clears FD_CLOEXEC and exec()s /bin/sh directly so this worker PID
# itself holds the kernel lock FD for its entire lifetime (PID-bound AH_SWAP_MUTEX_PID prevents child bypass!).
if [ "\${AH_SWAP_MUTEX_HELD:-}" != "$MUTEX_FILE" ] || [ "\${AH_SWAP_MUTEX_PID:-}" != "$$" ]; then
  exec /usr/bin/perl -MFcntl=:flock,F_SETFD -e '
    $^F = 1024;
    my $m = shift @ARGV;
    open(my $fh, "+>>", $m) or exit 2;
    if (!flock($fh, LOCK_EX | LOCK_NB)) {
      print qq({"recovered":false,"restoredPrev":false,"reason":"RECOVERY_IN_PROGRESS"}\n);
      exit 1;
    }
    fcntl($fh, F_SETFD, 0) or exit 3;
    $ENV{AH_SWAP_MUTEX_HELD} = $m;
    $ENV{AH_SWAP_MUTEX_PID} = $$;
    exec(@ARGV) or exit 127;
  ' "$MUTEX_FILE" /bin/sh "$0" "$@"
fi

json_escape() {
  printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'
}

is_pid_alive() {
  P="$1"
  [ -n "$P" ] && [ "$P" -gt 0 ] 2>/dev/null || return 1
  kill -0 "$P" 2>/dev/null || /bin/ps -p "$P" -o pid= >/dev/null 2>&1
}

# Strict RFC 8259 typed-JSON & whole-string path validator via built-in Perl (100% aligned with TypeScript!)
validate_recovery_json() {
  MODE="$1"
  /usr/bin/perl -MJSON::PP -MFile::Basename=dirname -MEncode=encode_utf8 -e '
    use strict;
    use warnings;
    my ($mode, $tx_path, $lock_file, $commit_marker) = @ARGV;

    # Exact RFC 8259 typed JSON parser preserving exact token types (str/num/bool/null/obj/arr)
    # even for 64-digit numbers and arbitrary Unicode > U+00FF (zero XOR dualvar quirks!).
    sub parse_typed_json {
      my ($raw) = @_;
      return undef unless defined $raw;
      return undef unless eval { JSON::PP->new->utf8(1)->decode($raw); 1 };
      my $pos = 0;
      my $len = length($raw);
      my $skip = sub { $pos += length($1) if substr($raw, $pos) =~ /\\A([ \\t\\r\\n]+)/; };
      my $parse_val;
      my $parse_str = sub {
        my $rest = substr($raw, $pos);
        return undef unless $rest =~ /\\A("(?:[^"\\\\\\x00-\\x1F]|\\\\(?:["\\\\\\/bfnrt]|u[0-9a-fA-F]{4}))*")/s;
        my $tok = $1;
        $pos += length($tok);
        my $dec = eval { JSON::PP->new->utf8(1)->decode("[$tok]")->[0] };
        return undef if $@;
        return ["str", $dec];
      };
      $parse_val = sub {
        $skip->();
        return undef if $pos >= $len;
        my $ch = substr($raw, $pos, 1);
        if ($ch eq "\\"") { return $parse_str->(); }
        if ($ch eq "{") {
          $pos++;
          $skip->();
          my %obj;
          if ($pos < $len && substr($raw, $pos, 1) eq "}") { $pos++; return ["obj", \\%obj]; }
          while (1) {
            $skip->();
            my $k = $parse_str->();
            return undef unless defined $k;
            $skip->();
            return undef unless $pos < $len && substr($raw, $pos, 1) eq ":";
            $pos++;
            my $v = $parse_val->();
            return undef unless defined $v;
            $obj{$k->[1]} = $v;
            $skip->();
            return undef if $pos >= $len;
            my $sep = substr($raw, $pos, 1);
            if ($sep eq "}") { $pos++; return ["obj", \\%obj]; }
            return undef unless $sep eq ",";
            $pos++;
          }
        }
        if ($ch eq "[") {
          $pos++;
          $skip->();
          my @arr;
          if ($pos < $len && substr($raw, $pos, 1) eq "]") { $pos++; return ["arr", \\@arr]; }
          while (1) {
            my $v = $parse_val->();
            return undef unless defined $v;
            push @arr, $v;
            $skip->();
            return undef if $pos >= $len;
            my $sep = substr($raw, $pos, 1);
            if ($sep eq "]") { $pos++; return ["arr", \\@arr]; }
            return undef unless $sep eq ",";
            $pos++;
          }
        }
        my $rest = substr($raw, $pos);
        if ($rest =~ /\\A(true|false)/) { $pos += length($1); return ["bool", $1 eq "true" ? 1 : 0]; }
        if ($rest =~ /\\Anull/) { $pos += 4; return ["null", undef]; }
        if ($rest =~ /\\A(-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/a) {
          $pos += length($1);
          return ["num", $1];
        }
        return undef;
      };
      my $root = $parse_val->();
      $skip->();
      return (defined($root) && $pos == $len) ? $root : undef;
    }

    sub read_j {
      my ($p) = @_;
      open(my $fh, "<:raw", $p) or return undef;
      local $/;
      my $raw = <$fh>;
      close($fh);
      return parse_typed_json($raw);
    }
    sub is_obj { my ($n) = @_; return ref($n) eq "ARRAY" && $n->[0] eq "obj"; }
    sub is_str { my ($n) = @_; return ref($n) eq "ARRAY" && $n->[0] eq "str"; }
    sub is_num { my ($n) = @_; return ref($n) eq "ARRAY" && $n->[0] eq "num"; }
    sub is_num_one {
      my ($n) = @_;
      return is_num($n) && (($n->[1] + 0) == 1);
    }
    sub is_pos_int {
      my ($n) = @_;
      return 0 unless is_num($n);
      my $v = $n->[1] + 0;
      return ($v >= 1 && $v <= 2147483647 && $v == int($v)) ? 1 : 0;
    }
    sub is_safe_tx {
      my ($n) = @_;
      return is_str($n) && $n->[1] =~ /\\A[A-Za-z0-9._-]+\\z/a;
    }
    sub is_valid_semver {
      my ($n) = @_;
      return is_str($n)
        && $n->[1] =~ /\\A(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?\\z/a;
    }
    sub is_valid_iso_utc {
      my ($n) = @_;
      return 0 unless is_str($n);
      return 0 unless $n->[1] =~ /\\A([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\\.[0-9]+)?Z\\z/a;
      my ($Y, $M, $D, $h, $m, $s) = (int($1), int($2), int($3), int($4), int($5), int($6));
      return 0 if $M < 1 || $M > 12 || $h > 23 || $m > 59 || $s > 59 || $D < 1;
      my @mdays = (31, (($Y % 4 == 0 && $Y % 100 != 0) || $Y % 400 == 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31);
      return $D <= $mdays[$M - 1] ? 1 : 0;
    }
    sub is_safe_asset {
      my ($n) = @_;
      return 0 unless is_str($n);
      my $v = $n->[1];
      return 0 if $v =~ /\\.\\./ || $v =~ /[\\/\\\\\\r\\n\\0]/;
      my $trimmed = $v;
      $trimmed =~ s/\\A\\s+|\\s+\\z//g;
      return 0 if $trimmed ne $v;
      return $v =~ /\\A[A-Za-z0-9._ -]+\\.(?:zip|dmg|exe)\\z/ia;
    }
    sub norm_p {
      my ($p) = @_;
      return "" unless defined($p) && !ref($p) && length($p);
      return "" if $p =~ /[\\r\\n\\0]/;
      return "" unless $p =~ m{\\A/};
      return "" if $p =~ m{(?:\\A|/)\\.\\.(?:/|\\z)};
      $p =~ s{/+}{/}g;
      $p =~ s{/\\.(?:/|\\z)}{/}g;
      $p =~ s{/+\\z}{} unless $p eq "/";
      return $p;
    }
    sub check_app_str {
      my ($app) = @_;
      my $na = norm_p($app);
      return (length($na) && $na =~ /\\.app\\z/) ? 1 : 0;
    }
    sub check_prev_str {
      my ($app, $txid, $prev) = @_;
      return 1 if !defined($prev) || $prev eq "";
      return 0 unless check_app_str($app);
      my $na = norm_p($app);
      my $np = norm_p($prev);
      my $exp = norm_p("$na.prev.$txid");
      return (length($np) && length($exp) && $np eq $exp) ? 1 : 0;
    }
    sub check_stage_str {
      my ($app, $txid, $stage) = @_;
      return 1 if !defined($stage) || $stage eq "";
      return 0 unless check_app_str($app);
      my $na = norm_p($app);
      my $ns = norm_p($stage);
      my $exp = norm_p(dirname($na) . "/.agent-hub-update-$txid");
      return (length($ns) && length($exp) && $ns eq $exp) ? 1 : 0;
    }
    sub check_commit {
      my ($txid) = @_;
      return 1 unless -f $commit_marker;
      my $mk = read_j($commit_marker);
      return is_obj($mk) && is_str($mk->[1]{transactionId}) && $mk->[1]{transactionId}[1] eq $txid;
    }
    sub validate_lock_owner {
      my ($root) = @_;
      return undef unless is_obj($root);
      my $o = $root->[1];
      return undef unless is_pos_int($o->{pid});
      return undef unless is_str($o->{lockToken}) && length($o->{lockToken}[1]) > 0;
      return undef unless is_safe_tx($o->{transactionId});
      for my $k ("target", "prev", "stage", "assetFilename") {
        if (exists $o->{$k}) {
          return undef unless is_str($o->{$k});
        }
      }
      return {
        pid => int($o->{pid}[1] + 0),
        lockToken => $o->{lockToken}[1],
        transactionId => $o->{transactionId}[1],
        target => exists($o->{target}) ? $o->{target}[1] : "",
        prev => exists($o->{prev}) ? $o->{prev}[1] : "",
        stage => exists($o->{stage}) ? $o->{stage}[1] : "",
        assetFilename => exists($o->{assetFilename}) ? $o->{assetFilename}[1] : "",
      };
    }
    sub validate_tx_schema {
      my ($root) = @_;
      return ("INVALID_TRANSACTION_IDENTITY", undef) unless is_obj($root);
      my $t = $root->[1];
      return ("INVALID_TRANSACTION_IDENTITY", undef) unless is_num_one($t->{version}) && is_safe_tx($t->{transactionId});
      my $st = $t->{stage};
      return ("INVALID_TRANSACTION_STAGE", undef) unless is_str($st) && ($st->[1] eq "installer-launch-requested" || $st->[1] eq "succeeded" || $st->[1] eq "failed" || $st->[1] eq "outcome-unknown");
      return ("INVALID_TRANSACTION_IDENTITY", undef) unless is_valid_semver($t->{fromVersion});
      return ("INVALID_TRANSACTION_IDENTITY", undef) unless is_valid_semver($t->{targetVersion});
      return ("INVALID_ASSET_FILENAME", undef) unless is_safe_asset($t->{assetFilename});
      if (exists $t->{noticeAcknowledgedAt}) {
        return ("INVALID_TRANSACTION_IDENTITY", undef) unless is_valid_iso_utc($t->{noticeAcknowledgedAt});
      }
      if (exists $t->{assetSha256}) {
        return ("INVALID_TRANSACTION_IDENTITY", undef) unless is_str($t->{assetSha256}) && $t->{assetSha256}[1] =~ /\\A[a-fA-F0-9]{64}\\z/a;
      }
      my $exp_app = undef;
      if (exists $t->{expectedAppBundlePath}) {
        return ("TARGET_APP_MISMATCH", undef) unless is_str($t->{expectedAppBundlePath}) && check_app_str($t->{expectedAppBundlePath}[1]);
        $exp_app = $t->{expectedAppBundlePath}[1];
      }
      my $prev_bp = undef;
      if (exists $t->{prevBackupPath}) {
        return ("BACKUP_PATH_UNVERIFIED", undef) unless is_str($t->{prevBackupPath}) && length($t->{prevBackupPath}[1]) && check_prev_str($exp_app, $t->{transactionId}[1], $t->{prevBackupPath}[1]);
        $prev_bp = $t->{prevBackupPath}[1];
      }
      return ("", {
        transactionId => $t->{transactionId}[1],
        stage => $st->[1],
        assetFilename => $t->{assetFilename}[1],
        expectedAppBundlePath => $exp_app,
        prevBackupPath => $prev_bp,
      });
    }
    sub fail { print $_[0] . "\\n"; exit 1; }

    if ($mode eq "lock_owner") {
      my $o = validate_lock_owner(read_j($lock_file));
      fail("INVALID_LOCK_OWNER") unless defined $o;
      printf "%.0f\\n", $o->{pid};
      exit 0;
    }
    if ($mode eq "unlocked_check") {
      my ($err) = validate_tx_schema(read_j($tx_path));
      fail($err) if $err ne "";
      exit 0;
    }
    if ($mode eq "init") {
      my $o = validate_lock_owner(read_j($lock_file));
      fail("INVALID_LOCK_OWNER") unless defined $o;
      my $txid = $o->{transactionId};
      my $anchor = $o->{target};
      if ($o->{target} ne "") {
        fail("TARGET_APP_MISMATCH") unless check_app_str($o->{target});
      }
      if (-f $tx_path) {
        my ($err, $t) = validate_tx_schema(read_j($tx_path));
        fail($err) if $err ne "";
        if ($t->{transactionId} eq $txid && defined($t->{expectedAppBundlePath}) && $t->{expectedAppBundlePath} ne "") {
          fail("TARGET_APP_MISMATCH") unless check_app_str($t->{expectedAppBundlePath});
          if ($o->{target} ne "") {
            fail("TARGET_APP_MISMATCH") unless norm_p($o->{target}) eq norm_p($t->{expectedAppBundlePath});
          }
          $anchor = $t->{expectedAppBundlePath};
        }
      }
      fail("STAGE_PATH_UNVERIFIED") unless check_stage_str($anchor, $txid, $o->{stage});
      exit 0;
    }
    if ($mode eq "rollback") {
      my $o = validate_lock_owner(read_j($lock_file));
      fail("INVALID_LOCK_OWNER") unless defined $o;
      my ($err, $t) = validate_tx_schema(read_j($tx_path));
      fail($err) if $err ne "";
      my $txid = $t->{transactionId};
      fail("TRANSACTION_ID_MISMATCH") unless $o->{transactionId} eq $txid;
      fail("TARGET_APP_MISMATCH") unless check_app_str($t->{expectedAppBundlePath}) && check_app_str($o->{target});
      my $norm_app = norm_p($t->{expectedAppBundlePath});
      fail("TARGET_APP_MISMATCH") unless norm_p($o->{target}) eq $norm_app;
      fail("BACKUP_PATH_UNVERIFIED") unless check_prev_str($norm_app, $txid, $o->{prev}) && check_prev_str($norm_app, $txid, $t->{prevBackupPath});
      fail("STAGE_PATH_UNVERIFIED") unless check_stage_str($norm_app, $txid, $o->{stage});
      fail("COMMIT_MARKER_MISMATCH") unless check_commit($txid);
      print encode_utf8($norm_app) . "\\n";
      exit 0;
    }
    if ($mode eq "succeeded_unlocked" || $mode eq "succeeded_locked") {
      my ($err, $t) = validate_tx_schema(read_j($tx_path));
      fail($err) if $err ne "";
      my $txid = $t->{transactionId};
      my $app = $t->{expectedAppBundlePath};
      fail("BACKUP_PATH_UNVERIFIED") unless check_prev_str($app, $txid, $t->{prevBackupPath});
      if ($mode eq "succeeded_locked") {
        my $o = validate_lock_owner(read_j($lock_file));
        fail("INVALID_LOCK_OWNER") unless defined $o;
        fail("TRANSACTION_ID_MISMATCH") unless $o->{transactionId} eq $txid;
        fail("BACKUP_PATH_UNVERIFIED") unless check_prev_str($app, $txid, $o->{prev});
        fail("STAGE_PATH_UNVERIFIED") unless check_stage_str($app, $txid, $o->{stage});
        if ($o->{assetFilename} ne "") {
          fail("INVALID_ASSET_FILENAME") unless is_safe_asset(["str", $o->{assetFilename}]);
          if (defined($t->{assetFilename}) && $o->{assetFilename} ne $t->{assetFilename}) {
            fail("INVALID_ASSET_FILENAME");
          }
        }
      }
      fail("COMMIT_MARKER_MISMATCH") unless check_commit($txid);
      exit 0;
    }
    fail("INVALID_MODE");
  ' "$MODE" "$TX_PATH" "$LOCK_FILE" "$COMMIT_INCOMPLETE"
}

release_my_lock() {
  CUR_TOK=$(/usr/bin/plutil -extract lockToken raw "$LOCK_FILE" 2>/dev/null || true)
  if [ "$CUR_TOK" = "$MY_TOKEN" ]; then
    rm -f "$LOCK_FILE"
  fi
}

if [ ! -f "$LOCK_FILE" ]; then
  if [ -f "$TX_PATH" ]; then
    # Validate ANY existing unlocked transaction record FIRST (never overlook missing/invalid stage or corrupted JSON!).
    if ! VAL_ERR=$(validate_recovery_json "unlocked_check"); then
      printf '{"recovered":false,"restoredPrev":false,"reason":"%s"}\n' "$(json_escape "\${VAL_ERR:-INVALID_TRANSACTION_IDENTITY}")"
      exit 1
    fi
    UL_STAGE=$(/usr/bin/plutil -extract stage raw "$TX_PATH" 2>/dev/null || true)
    UL_ACK=$(/usr/bin/plutil -extract noticeAcknowledgedAt raw "$TX_PATH" 2>/dev/null || true)
    if [ "$UL_STAGE" = "succeeded" ] && [ -z "$UL_ACK" ]; then
      if ! VAL_ERR=$(validate_recovery_json "succeeded_unlocked"); then
        printf '{"recovered":false,"restoredPrev":false,"reason":"%s"}\n' "$(json_escape "\${VAL_ERR:-INVALID_TRANSACTION_IDENTITY}")"
        exit 1
      fi
      UL_PREV=$(/usr/bin/plutil -extract prevBackupPath raw "$TX_PATH" 2>/dev/null || true)
      UL_ASSET=$(/usr/bin/plutil -extract assetFilename raw "$TX_PATH" 2>/dev/null || true)
      UL_CACHE_ZIP=""
      UL_LEGACY_ZIP=""
      if [ -n "$UL_ASSET" ]; then
        UL_CACHE_ZIP="$CACHE_DIR/$UL_ASSET"
        UL_LEGACY_ZIP="$UPDATES_DIR/$UL_ASSET"
      fi
      NEED_CLEAN=0
      [ -n "$UL_PREV" ] && [ -e "$UL_PREV" ] && NEED_CLEAN=1
      [ -n "$UL_CACHE_ZIP" ] && [ -f "$UL_CACHE_ZIP" ] && NEED_CLEAN=1
      [ -n "$UL_LEGACY_ZIP" ] && [ -f "$UL_LEGACY_ZIP" ] && NEED_CLEAN=1
      [ -f "$COMMIT_INCOMPLETE" ] && NEED_CLEAN=1
      if [ "$NEED_CLEAN" -eq 1 ]; then
        CLEANUP_OK=1
        if [ -n "$UL_PREV" ] && [ -e "$UL_PREV" ]; then
          rm -rf "$UL_PREV" || CLEANUP_OK=0
          [ -e "$UL_PREV" ] && CLEANUP_OK=0
        fi
        if [ "$CLEANUP_OK" -eq 1 ]; then
          if [ -n "$UL_CACHE_ZIP" ] && [ -f "$UL_CACHE_ZIP" ]; then
            rm -f "$UL_CACHE_ZIP" || CLEANUP_OK=0
            [ -f "$UL_CACHE_ZIP" ] && CLEANUP_OK=0
          fi
          if [ -n "$UL_LEGACY_ZIP" ] && [ -f "$UL_LEGACY_ZIP" ]; then
            rm -f "$UL_LEGACY_ZIP" || CLEANUP_OK=0
            [ -f "$UL_LEGACY_ZIP" ] && CLEANUP_OK=0
          fi
          if [ -f "$COMMIT_INCOMPLETE" ]; then
            rm -f "$COMMIT_INCOMPLETE" || CLEANUP_OK=0
            [ -f "$COMMIT_INCOMPLETE" ] && CLEANUP_OK=0
          fi
        fi
        if [ "$CLEANUP_OK" -ne 1 ]; then
          echo '{"recovered":false,"restoredPrev":false,"reason":"CLEANUP_FAILED"}'
          exit 1
        fi
        echo '{"recovered":true,"restoredPrev":false}'
        exit 0
      fi
    fi
  fi
  echo '{"recovered":false,"restoredPrev":false,"reason":"NO_INTERRUPTED_SWAP"}'
  exit 0
fi

# Validate lock owner schema FIRST with exact RFC 8259 JSON token types (1:1 parity with TypeScript readSwapLockOwner!)
# Use the canonical integer PID emitted directly by Perl (never re-parse decimal float text via plutil!).
if ! OWNER_PID=$(validate_recovery_json "lock_owner"); then
  printf '{"recovered":false,"restoredPrev":false,"reason":"%s"}\n' "$(json_escape "\${OWNER_PID:-INVALID_LOCK_OWNER}")"
  exit 1
fi

OWNER_TOKEN=$(/usr/bin/plutil -extract lockToken raw "$LOCK_FILE" 2>/dev/null || true)
OWNER_TX=$(/usr/bin/plutil -extract transactionId raw "$LOCK_FILE" 2>/dev/null || true)
OWNER_PHASE=$(/usr/bin/plutil -extract phase raw "$LOCK_FILE" 2>/dev/null || true)
OWNER_TARGET=$(/usr/bin/plutil -extract target raw "$LOCK_FILE" 2>/dev/null || true)
OWNER_PREV=$(/usr/bin/plutil -extract prev raw "$LOCK_FILE" 2>/dev/null || true)
OWNER_STAGE=$(/usr/bin/plutil -extract stage raw "$LOCK_FILE" 2>/dev/null || true)
OWNER_ASSET=$(/usr/bin/plutil -extract assetFilename raw "$LOCK_FILE" 2>/dev/null || true)

if [ -z "$OWNER_PID" ] || [ -z "$OWNER_TOKEN" ] || [ -z "$OWNER_TX" ]; then
  echo '{"recovered":false,"restoredPrev":false,"reason":"INVALID_LOCK_OWNER"}'
  exit 1
fi

if is_pid_alive "$OWNER_PID"; then
  echo '{"recovered":false,"restoredPrev":false,"reason":"SWAP_HELPER_STILL_ACTIVE"}'
  exit 1
fi

MY_TOKEN="recover-sh-$$-$(date +%s)-$OWNER_TX"
TMP_LOCK="\${LOCK_FILE}.tmp.$$"

# Install crashed in pre-swap init phase: validate stage path attribution FIRST, keep phase="init", never touch .app or .prev!
if [ "$OWNER_PHASE" = "init" ]; then
  if ! VAL_ERR=$(validate_recovery_json "init"); then
    printf '{"recovered":false,"restoredPrev":false,"reason":"%s"}\n' "$(json_escape "\${VAL_ERR:-STAGE_PATH_UNVERIFIED}")"
    exit 1
  fi
  printf '{"pid":%s,"lockToken":"%s","transactionId":"%s","phase":"init","target":"%s","prev":"%s","stage":"%s","assetFilename":"%s"}\n' \
    "$$" "$(json_escape "$MY_TOKEN")" "$(json_escape "$OWNER_TX")" "$(json_escape "$OWNER_TARGET")" "$(json_escape "$OWNER_PREV")" "$(json_escape "$OWNER_STAGE")" "$(json_escape "$OWNER_ASSET")" > "$TMP_LOCK"
  mv "$TMP_LOCK" "$LOCK_FILE"
  if [ -n "$OWNER_STAGE" ] && [ -d "$OWNER_STAGE" ]; then
    rm -rf "$OWNER_STAGE" || { echo '{"recovered":false,"restoredPrev":false,"reason":"CLEANUP_FAILED"}'; exit 1; }
    [ -d "$OWNER_STAGE" ] && { echo '{"recovered":false,"restoredPrev":false,"reason":"CLEANUP_FAILED"}'; exit 1; }
  fi
  if [ -f "$TX_PATH" ]; then
    CUR_TX_ID=$(/usr/bin/plutil -extract transactionId raw "$TX_PATH" 2>/dev/null || true)
    CUR_TX_STAGE=$(/usr/bin/plutil -extract stage raw "$TX_PATH" 2>/dev/null || true)
    if [ "$CUR_TX_ID" = "$OWNER_TX" ] && [ "$CUR_TX_STAGE" = "installer-launch-requested" ]; then
      if ! /usr/bin/plutil -replace stage -string "failed" "$TX_PATH"; then
        echo '{"recovered":false,"restoredPrev":false,"reason":"TX_WRITE_FAILED"}'
        exit 1
      fi
    fi
  fi
  release_my_lock
  echo '{"recovered":true,"restoredPrev":false}'
  exit 0
fi

if [ ! -f "$TX_PATH" ]; then
  echo '{"recovered":false,"restoredPrev":false,"reason":"TRANSACTION_MISSING"}'
  exit 1
fi

TX_ID=$(/usr/bin/plutil -extract transactionId raw "$TX_PATH" 2>/dev/null || true)
TX_STAGE=$(/usr/bin/plutil -extract stage raw "$TX_PATH" 2>/dev/null || true)
TX_ASSET=$(/usr/bin/plutil -extract assetFilename raw "$TX_PATH" 2>/dev/null || true)
if [ "$OWNER_TX" != "$TX_ID" ]; then
  echo '{"recovered":false,"restoredPrev":false,"reason":"TRANSACTION_ID_MISMATCH"}'
  exit 1
fi

if [ "$TX_STAGE" = "succeeded" ]; then
  # Validate ALL fields and path attributions FIRST before taking over or deleting ANY file/dir!
  if ! VAL_ERR=$(validate_recovery_json "succeeded_locked"); then
    printf '{"recovered":false,"restoredPrev":false,"reason":"%s"}\n' "$(json_escape "\${VAL_ERR:-BACKUP_PATH_UNVERIFIED}")"
    exit 1
  fi
  printf '{"pid":%s,"lockToken":"%s","transactionId":"%s","phase":"recovering","target":"%s","prev":"%s","stage":"%s","assetFilename":"%s"}\n' \
    "$$" "$(json_escape "$MY_TOKEN")" "$(json_escape "$OWNER_TX")" "$(json_escape "$OWNER_TARGET")" "$(json_escape "$OWNER_PREV")" "$(json_escape "$OWNER_STAGE")" "$(json_escape "$OWNER_ASSET")" > "$TMP_LOCK"
  mv "$TMP_LOCK" "$LOCK_FILE"
  TX_PREV=$(/usr/bin/plutil -extract prevBackupPath raw "$TX_PATH" 2>/dev/null || true)
  ASSET_TO_CLEAN="$OWNER_ASSET"
  [ -z "$ASSET_TO_CLEAN" ] && ASSET_TO_CLEAN="$TX_ASSET"
  CACHE_ZIP=""
  LEGACY_ZIP=""
  if [ -n "$ASSET_TO_CLEAN" ]; then
    CACHE_ZIP="$CACHE_DIR/$ASSET_TO_CLEAN"
    LEGACY_ZIP="$UPDATES_DIR/$ASSET_TO_CLEAN"
  fi
  CLEANUP_OK=1
  if [ -n "$OWNER_PREV" ] && [ -e "$OWNER_PREV" ]; then
    rm -rf "$OWNER_PREV" || CLEANUP_OK=0
    [ -e "$OWNER_PREV" ] && CLEANUP_OK=0
  fi
  if [ -n "$TX_PREV" ] && [ -e "$TX_PREV" ]; then
    rm -rf "$TX_PREV" || CLEANUP_OK=0
    [ -e "$TX_PREV" ] && CLEANUP_OK=0
  fi
  if [ -n "$OWNER_STAGE" ] && [ -d "$OWNER_STAGE" ]; then
    rm -rf "$OWNER_STAGE" || CLEANUP_OK=0
    [ -d "$OWNER_STAGE" ] && CLEANUP_OK=0
  fi
  if [ "$CLEANUP_OK" -eq 1 ]; then
    if [ -n "$CACHE_ZIP" ] && [ -f "$CACHE_ZIP" ]; then
      rm -f "$CACHE_ZIP" || CLEANUP_OK=0
      [ -f "$CACHE_ZIP" ] && CLEANUP_OK=0
    fi
    if [ -n "$LEGACY_ZIP" ] && [ -f "$LEGACY_ZIP" ]; then
      rm -f "$LEGACY_ZIP" || CLEANUP_OK=0
      [ -f "$LEGACY_ZIP" ] && CLEANUP_OK=0
    fi
    if [ -f "$COMMIT_INCOMPLETE" ]; then
      rm -f "$COMMIT_INCOMPLETE" || CLEANUP_OK=0
      [ -f "$COMMIT_INCOMPLETE" ] && CLEANUP_OK=0
    fi
  fi
  if [ "$CLEANUP_OK" -ne 1 ]; then
    echo '{"recovered":false,"restoredPrev":false,"reason":"CLEANUP_FAILED"}'
    exit 1
  fi
  release_my_lock
  echo '{"recovered":true,"restoredPrev":false}'
  exit 0
fi

# Non-succeeded rollback branch: validate target/prev/stage/stage-enum & commit marker FIRST before any mv or rm!
if ! CANON_TARGET=$(validate_recovery_json "rollback"); then
  printf '{"recovered":false,"restoredPrev":false,"reason":"%s"}\n' "$(json_escape "\${CANON_TARGET:-BACKUP_PATH_UNVERIFIED}")"
  exit 1
fi
CANON_PREV="\${CANON_TARGET}.prev.\${OWNER_TX}"
TX_FROM_VER=$(/usr/bin/plutil -extract fromVersion raw "$TX_PATH" 2>/dev/null || true)
if [ ! -e "$CANON_PREV" ]; then
  if [ ! -e "$CANON_TARGET" ]; then
    echo '{"recovered":false,"restoredPrev":false,"reason":"BACKUP_MISSING"}'
    exit 1
  fi
  INSTALLED_VER=$(/usr/bin/plutil -extract CFBundleShortVersionString raw "\${CANON_TARGET}/Contents/Info.plist" 2>/dev/null || true)
  if [ -z "$TX_FROM_VER" ] || [ -z "$INSTALLED_VER" ] || [ "$INSTALLED_VER" != "$TX_FROM_VER" ]; then
    echo '{"recovered":false,"restoredPrev":false,"reason":"UNCONFIRMED_TARGET_VERSION"}'
    exit 1
  fi
fi
printf '{"pid":%s,"lockToken":"%s","transactionId":"%s","phase":"recovering","target":"%s","prev":"%s","stage":"%s","assetFilename":"%s"}\n' \
  "$$" "$(json_escape "$MY_TOKEN")" "$(json_escape "$OWNER_TX")" "$(json_escape "$CANON_TARGET")" "$(json_escape "$CANON_PREV")" "$(json_escape "$OWNER_STAGE")" "$(json_escape "$OWNER_ASSET")" > "$TMP_LOCK"
mv "$TMP_LOCK" "$LOCK_FILE"

# Literal backslash-safe Mach-O comm prefix matching via ENVIRON (NO awk -v escape parsing!)
find_bundle_pids() {
  TARGET_DIR="$1"
  CANON_DIR=$(cd -P "$TARGET_DIR" 2>/dev/null && pwd || printf '%s' "$TARGET_DIR")
  PS_OUT=$(/bin/ps -axww -o pid=,comm= 2>/dev/null) || return 2
  printf '%s\n' "$PS_OUT" | \
  AH_P1="\${TARGET_DIR}/Contents/MacOS/" \
  AH_P2="\${TARGET_DIR}/Contents/Frameworks/" \
  AH_P3="\${CANON_DIR}/Contents/MacOS/" \
  AH_P4="\${CANON_DIR}/Contents/Frameworks/" \
  /usr/bin/awk '
    BEGIN {
      p1 = ENVIRON["AH_P1"]; p2 = ENVIRON["AH_P2"]; p3 = ENVIRON["AH_P3"]; p4 = ENVIRON["AH_P4"];
    }
    {
      pid = $1;
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "");
      if (index($0, p1) == 1 || index($0, p2) == 1 || index($0, p3) == 1 || index($0, p4) == 1) {
        print pid;
      }
    }
  '
  return 0
}

terminate_target_if_running() {
  PIDS=$(find_bundle_pids "$1") || return 1
  if [ -z "$PIDS" ]; then
    return 0
  fi
  for p in $PIDS; do kill -TERM "$p" 2>/dev/null || true; done
  w=0
  while [ "$w" -lt 20 ]; do
    PIDS=$(find_bundle_pids "$1") || return 1
    [ -z "$PIDS" ] && return 0
    sleep 0.1
    w=$((w+1))
  done
  for p in $PIDS; do kill -KILL "$p" 2>/dev/null || true; done
  w=0
  while [ "$w" -lt 10 ]; do
    PIDS=$(find_bundle_pids "$1") || return 1
    [ -z "$PIDS" ] && return 0
    sleep 0.1
    w=$((w+1))
  done
  return 1
}

RESTORED=false
if [ -e "$CANON_PREV" ]; then
  if [ ! -e "$CANON_TARGET" ]; then
    mv "$CANON_PREV" "$CANON_TARGET"
    RESTORED=true
  else
    if ! terminate_target_if_running "$CANON_TARGET"; then
      echo '{"recovered":false,"restoredPrev":false,"reason":"TARGET_APP_STILL_RUNNING"}'
      exit 1
    fi
    FAILED_ASIDE="\${CANON_TARGET}.failed.$$"
    mv "$CANON_TARGET" "$FAILED_ASIDE"
    if mv "$CANON_PREV" "$CANON_TARGET"; then
      rm -rf "$FAILED_ASIDE"
      RESTORED=true
    else
      mv "$FAILED_ASIDE" "$CANON_TARGET" || true
      exit 1
    fi
  fi
fi
if [ ! -e "$CANON_TARGET" ]; then
  echo '{"recovered":false,"restoredPrev":false,"reason":"BACKUP_MISSING"}'
  exit 1
fi
if [ -n "$OWNER_STAGE" ] && [ -d "$OWNER_STAGE" ]; then
  rm -rf "$OWNER_STAGE"
fi
if ! /usr/bin/plutil -replace stage -string "failed" "$TX_PATH"; then
  echo '{"recovered":false,"restoredPrev":true,"reason":"TX_WRITE_FAILED"}'
  exit 1
fi
rm -f "$COMMIT_INCOMPLETE"
release_my_lock
printf '{"recovered":true,"restoredPrev":%s}\n' "$RESTORED"
`;
}

export function buildMacOsSwapHelperScript(): string {
  return `#!/bin/sh
set -eu
umask 077
cd /
PID="$1"
TARGET="$2"
NEW_APP="$3"
PREV="$4"
STAGE="$5"
TX_PATH="$6"
TX_ID="$7"
LAUNCH_MODE="\${8:-open}"
WAIT_TICKS="\${9:-300}"
TARGET_VERSION="\${10:-}"
STAGED_ZIP="\${11:-}"
LOCK_FILE="\${TX_PATH}${SWAP_LOCK_FILENAME_SUFFIX}"
MUTEX_FILE="\${TX_PATH}${SWAP_MUTEX_FILENAME_SUFFIX}"
COMMIT_INCOMPLETE="\${TX_PATH}.commit-incomplete"
READY_FILE="$(dirname "$TX_PATH")/ready-\${TX_ID}.json"
KEEP_LOCK_FOR_RECOVERY=0

# Zero-wrapper OS kernel flock(2): duplicates lock onto FD 9 (FD_CLOEXEC=0) and exec()s /bin/sh directly
# so the helper PID itself holds FD 9 for its entire lifetime (PID-bound AH_SWAP_MUTEX_PID prevents child bypass!),
# while launched app children close FD 9 (9>&-) AND unset AH_SWAP_MUTEX_HELD / AH_SWAP_MUTEX_PID!
if [ "\${AH_SWAP_MUTEX_HELD:-}" != "$MUTEX_FILE" ] || [ "\${AH_SWAP_MUTEX_PID:-}" != "$$" ]; then
  exec /usr/bin/perl -MPOSIX=dup2 -MFcntl=:flock,F_SETFD -e '
    $^F = 1024;
    my $m = shift @ARGV;
    open(my $fh, "+>>", $m) or exit 2;
    my $got = 0;
    for (1..50) {
      if (flock($fh, LOCK_EX | LOCK_NB)) { $got = 1; last; }
      select(undef, undef, undef, 0.1);
    }
    exit 75 unless $got;
    defined(dup2(fileno($fh), 9)) or exit 3;
    close($fh);
    open(my $fd9, "<&=", 9) or exit 3;
    fcntl($fd9, F_SETFD, 0) or exit 3;
    $ENV{AH_SWAP_MUTEX_HELD} = $m;
    $ENV{AH_SWAP_MUTEX_PID} = $$;
    exec(@ARGV) or exit 127;
  ' "$MUTEX_FILE" /bin/sh "$0" "$@"
fi

json_escape() {
  printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'
}

MY_TOKEN="helper-$$-$(date +%s)-$TX_ID"
ASSET_BASE=""
if [ -n "$STAGED_ZIP" ]; then
  ASSET_BASE=$(basename "$STAGED_ZIP")
fi
OWNER_TMP="\${LOCK_FILE}.tmp.$$"
printf '{"pid":%s,"lockToken":"%s","transactionId":"%s","phase":"swapping","target":"%s","prev":"%s","stage":"%s","assetFilename":"%s"}\n' \
  "$$" "$(json_escape "$MY_TOKEN")" "$(json_escape "$TX_ID")" "$(json_escape "$TARGET")" "$(json_escape "$PREV")" "$(json_escape "$STAGE")" "$(json_escape "$ASSET_BASE")" > "$OWNER_TMP"

# Under kernel flock(2): acquire new lock OR inherit handoff from exact exiting installer PID & TX_ID!
if ln "$OWNER_TMP" "$LOCK_FILE" 2>/dev/null; then
  rm -f "$OWNER_TMP"
else
  EXISTING_TX=$(/usr/bin/plutil -extract transactionId raw "$LOCK_FILE" 2>/dev/null || true)
  EXISTING_PID=$(/usr/bin/plutil -extract pid raw "$LOCK_FILE" 2>/dev/null || true)
  EXISTING_PHASE=$(/usr/bin/plutil -extract phase raw "$LOCK_FILE" 2>/dev/null || true)
  if [ "$EXISTING_TX" != "$TX_ID" ] || [ "$EXISTING_PID" != "$PID" ] || { [ "$EXISTING_PHASE" != "handoff" ] && [ "$EXISTING_PHASE" != "init" ]; }; then
    rm -f "$OWNER_TMP"
    rm -rf "$STAGE"
    exit 1
  fi
  mv "$OWNER_TMP" "$LOCK_FILE"
fi

cleanup_lock() {
  if [ "$KEEP_LOCK_FOR_RECOVERY" -ne 1 ]; then
    CUR_TOK=$(/usr/bin/plutil -extract lockToken raw "$LOCK_FILE" 2>/dev/null || true)
    if [ "$CUR_TOK" = "$MY_TOKEN" ]; then
      rm -f "$LOCK_FILE" 2>/dev/null || true
    fi
  fi
}
trap cleanup_lock EXIT

write_tx_stage() {
  NEW_STAGE="$1"
  if [ ! -f "$TX_PATH" ]; then
    return 1
  fi
  CUR_ID=$(/usr/bin/plutil -extract transactionId raw "$TX_PATH" 2>/dev/null || true)
  if [ "$CUR_ID" != "$TX_ID" ]; then
    return 1
  fi
  /usr/bin/plutil -replace stage -string "$NEW_STAGE" "$TX_PATH"
}

i=0
while [ "$PID" -gt 0 ] && kill -0 "$PID" 2>/dev/null && [ "$i" -lt 100 ]; do
  sleep 0.1
  i=$((i+1))
done
if [ "$PID" -gt 0 ] && kill -0 "$PID" 2>/dev/null; then
  write_tx_stage "failed" || KEEP_LOCK_FOR_RECOVERY=1
  rm -rf "$STAGE"
  exit 1
fi

# Verify disk tx matches exact TX_ID and no unrecovered backup exists BEFORE moving any .app!
DISK_TX_ID=$(/usr/bin/plutil -extract transactionId raw "$TX_PATH" 2>/dev/null || true)
if [ "$DISK_TX_ID" != "$TX_ID" ] || [ -f "$COMMIT_INCOMPLETE" ]; then
  rm -rf "$STAGE"
  exit 1
fi

if [ -e "$PREV" ]; then
  # Refuse to overwrite an existing unrecovered backup!
  rm -rf "$STAGE"
  exit 1
fi
if ! mv "$TARGET" "$PREV"; then
  write_tx_stage "failed" || KEEP_LOCK_FOR_RECOVERY=1
  rm -rf "$STAGE"
  exit 1
fi
if ! mv "$NEW_APP" "$TARGET"; then
  if ! mv "$PREV" "$TARGET"; then
    # Target is STILL missing and .prev is unrecovered: preserve lock, .prev, and original pending tx for recovery!
    KEEP_LOCK_FOR_RECOVERY=1
    rm -rf "$STAGE"
    exit 1
  fi
  write_tx_stage "failed" || KEEP_LOCK_FOR_RECOVERY=1
  rm -rf "$STAGE"
  exit 1
fi

# Literal backslash-safe Mach-O comm prefix matching via ENVIRON (NO awk -v escape parsing!)
find_matching_pids() {
  TARGET_DIR="$1"
  CANON_DIR=$(cd -P "$TARGET_DIR" 2>/dev/null && pwd || printf '%s' "$TARGET_DIR")
  PS_OUT=$(/bin/ps -axww -o pid=,comm= 2>/dev/null) || return 2
  printf '%s\n' "$PS_OUT" | \
  AH_P1="\${TARGET_DIR}/Contents/MacOS/" \
  AH_P2="\${TARGET_DIR}/Contents/Frameworks/" \
  AH_P3="\${CANON_DIR}/Contents/MacOS/" \
  AH_P4="\${CANON_DIR}/Contents/Frameworks/" \
  /usr/bin/awk '
    BEGIN {
      p1 = ENVIRON["AH_P1"]; p2 = ENVIRON["AH_P2"]; p3 = ENVIRON["AH_P3"]; p4 = ENVIRON["AH_P4"];
    }
    {
      pid = $1;
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "");
      if (index($0, p1) == 1 || index($0, p2) == 1 || index($0, p3) == 1 || index($0, p4) == 1) {
        print pid;
      }
    }
  '
  return 0
}

terminate_new_app_and_wait() {
  PIDS=$(find_matching_pids "$TARGET") || return 1
  if [ -n "$PIDS" ]; then
    for p in $PIDS; do kill -TERM "$p" 2>/dev/null || true; done
  fi
  w=0
  while [ "$w" -lt 20 ]; do
    PIDS=$(find_matching_pids "$TARGET") || return 1
    if [ -z "$PIDS" ]; then
      return 0
    fi
    sleep 0.1
    w=$((w+1))
  done
  for p in $PIDS; do kill -KILL "$p" 2>/dev/null || true; done
  w=0
  while [ "$w" -lt 10 ]; do
    PIDS=$(find_matching_pids "$TARGET") || return 1
    if [ -z "$PIDS" ]; then
      return 0
    fi
    sleep 0.1
    w=$((w+1))
  done
  return 1
}

rollback() {
  if ! terminate_new_app_and_wait; then
    KEEP_LOCK_FOR_RECOVERY=1
    rm -f "$READY_FILE"
    rm -rf "$STAGE"
    return 1
  fi
  FAILED_COPY="\${TARGET}.failed.$$"
  if [ -e "$TARGET" ] && [ -e "$PREV" ]; then
    if mv "$TARGET" "$FAILED_COPY"; then
      if mv "$PREV" "$TARGET"; then
        rm -rf "$FAILED_COPY"
      else
        mv "$FAILED_COPY" "$TARGET" || true
        KEEP_LOCK_FOR_RECOVERY=1
      fi
    else
      KEEP_LOCK_FOR_RECOVERY=1
    fi
  elif [ ! -e "$TARGET" ] && [ -e "$PREV" ]; then
    if ! mv "$PREV" "$TARGET"; then
      KEEP_LOCK_FOR_RECOVERY=1
    fi
  fi
  if [ "$KEEP_LOCK_FOR_RECOVERY" -ne 1 ]; then
    write_tx_stage "failed" || KEEP_LOCK_FOR_RECOVERY=1
  fi
  rm -f "$READY_FILE"
  rm -rf "$STAGE"
  if [ "$KEEP_LOCK_FOR_RECOVERY" -ne 1 ] && [ "$LAUNCH_MODE" = "open" ]; then
    /usr/bin/env -u AH_SWAP_MUTEX_HELD -u AH_SWAP_MUTEX_PID open -n "$TARGET" 9>&- || true
  fi
}

is_ready_signal_valid() {
  if [ ! -f "$READY_FILE" ]; then
    return 1
  fi
  SIG_ID=$(/usr/bin/plutil -extract transactionId raw "$READY_FILE" 2>/dev/null || true)
  SIG_VER=$(/usr/bin/plutil -extract version raw "$READY_FILE" 2>/dev/null || true)
  SIG_APP=$(/usr/bin/plutil -extract appBundlePath raw "$READY_FILE" 2>/dev/null || true)
  if [ "$SIG_ID" != "$TX_ID" ]; then
    return 1
  fi
  if [ -n "$TARGET_VERSION" ] && [ "$SIG_VER" != "$TARGET_VERSION" ]; then
    return 1
  fi
  if [ "$LAUNCH_MODE" = "open" ] && [ "$SIG_APP" != "$TARGET" ]; then
    return 1
  fi
  return 0
}

if [ "$LAUNCH_MODE" = "open" ]; then
  if ! /usr/bin/env -u AH_SWAP_MUTEX_HELD -u AH_SWAP_MUTEX_PID open -n "$TARGET" 9>&-; then
    rollback || true
    exit 1
  fi
else
  /usr/bin/env -u AH_SWAP_MUTEX_HELD -u AH_SWAP_MUTEX_PID "$TARGET/Contents/MacOS/AgentHubHostManager" "$READY_FILE" "$TX_ID" >/dev/null 2>&1 9>&- &
  LAUNCHED_PID=$!
fi

t=0
confirmed=0
while [ "$t" -lt "$WAIT_TICKS" ]; do
  if is_ready_signal_valid; then
    confirmed=1
    break
  fi
  sleep 0.1
  t=$((t+1))
done

if [ "$confirmed" -ne 1 ]; then
  if [ "$LAUNCH_MODE" != "open" ] && [ -n "\${LAUNCHED_PID:-}" ]; then
    kill -TERM "$LAUNCHED_PID" 2>/dev/null || true
    w=0
    while kill -0 "$LAUNCHED_PID" 2>/dev/null && [ "$w" -lt 10 ]; do
      sleep 0.1
      w=$((w+1))
    done
    if kill -0 "$LAUNCHED_PID" 2>/dev/null; then
      kill -KILL "$LAUNCHED_PID" 2>/dev/null || true
      sleep 0.1
    fi
  fi
  rollback || true
  exit 1
fi

# Single-owner commit: if writing terminal "succeeded" OR cleaning .prev/ZIP/stage fails, KEEP lock for recovery!
if ! write_tx_stage "succeeded"; then
  KEEP_LOCK_FOR_RECOVERY=1
  printf '{"transactionId":"%s","reason":"TX_STAGE_WRITE_FAILED"}\n' "$(json_escape "$TX_ID")" > "$COMMIT_INCOMPLETE" 2>/dev/null || true
  exit 1
fi
rm -f "$READY_FILE" "$COMMIT_INCOMPLETE" || true
CLEANUP_FAILED=0
if [ -e "$PREV" ]; then
  rm -rf "$PREV" || CLEANUP_FAILED=1
  [ -e "$PREV" ] && CLEANUP_FAILED=1
fi
if [ -d "$STAGE" ]; then
  rm -rf "$STAGE" || CLEANUP_FAILED=1
  [ -d "$STAGE" ] && CLEANUP_FAILED=1
fi
if [ "$CLEANUP_FAILED" -eq 0 ] && [ -n "$STAGED_ZIP" ] && [ -f "$STAGED_ZIP" ]; then
  rm -f "$STAGED_ZIP" || CLEANUP_FAILED=1
  [ -f "$STAGED_ZIP" ] && CLEANUP_FAILED=1
fi
if [ "$CLEANUP_FAILED" -ne 0 ]; then
  KEEP_LOCK_FOR_RECOVERY=1
  exit 1
fi
exit 0
`;
}

/**
 * Simple, hardened desktop auto-updater for Agent Hub Host Manager (§6.4).
 * - Shares one Ed25519 signed release manifest & persistent anti-replay policy with manual downloads.
 * - Separates download SHA-256 integrity from OS installability & archive/signature validation.
 * - Never auto-restarts silently; user explicitly reviews and triggers Restart & Install.
 * - Never stops or modifies the independent Host Agent background service, TLS cert, or bindings.
 */
export class HostDesktopUpdater {
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly updatesDir: string;
  private readonly cacheDir: string;
  private readonly transactionPath: string;
  private readonly allowedHosts: Set<string>;
  private readonly requireSignedBundle: boolean;
  private localMinSequence: number;
  private localPersistedMinSecurityVersion?: string;
  private localMinSecurityVersion?: string;
  private state: DesktopUpdateStateDto;
  private verifiedPayload: HostReleaseManifestPayload | null = null;
  private verifiedKeyId: string | null = null;
  private verifiedAtIso: string | null = null;
  private selectedAsset: ReleaseManifestAsset | null = null;
  private manualFallbackAsset: ReleaseManifestAsset | null = null;
  private stagedFilePath: string | null = null;
  private activePartPath: string | null = null;
  private activeCheckPromise: Promise<DesktopUpdateStateDto> | null = null;
  private activeDownloadPromise: Promise<DesktopUpdateStateDto> | null = null;
  private installInProgress = false;
  private recoveryInProgress = false;
  private downloadAbortController: AbortController | null = null;
  private backgroundTimer: ReturnType<typeof setInterval> | null = null;
  private lastBackgroundCheckAt = 0;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileTrackedTxId: string | null = null;
  private reconcileDeadlineMs: number | null = null;
  private reconcileReadySentTxId: string | null = null;
  private cleanupRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private cleanupRetryAttempt = 0;
  private readonly diagnosticLogPath: string;

  constructor(private readonly options: HostDesktopUpdaterOptions) {
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.updatesDir = join(resolve(options.stateDir), 'desktop-updates');
    this.cacheDir = join(this.updatesDir, DESKTOP_UPDATE_CACHE_DIRNAME);
    ensurePrivateDirectory(this.updatesDir);
    ensurePrivateDirectory(this.cacheDir);
    if (this.platform === 'darwin') {
      const recoveryScriptPath = join(this.updatesDir, 'recover-swap.sh');
      try {
        writeAtomicPrivateFile(
          recoveryScriptPath,
          buildStandaloneMacOsRecoveryScript(this.updatesDir),
        );
        chmodSync(recoveryScriptPath, 0o700);
      } catch {
        /* Best-effort standalone recovery script refresh. */
      }
    }
    this.transactionPath = join(this.updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
    this.diagnosticLogPath = join(this.updatesDir, DESKTOP_UPDATE_DIAGNOSTIC_LOG_FILENAME);
    this.allowedHosts = new Set(options.allowedHostnames ?? [...PRODUCTION_ALLOWED_RELEASE_HOSTS]);
    this.requireSignedBundle = options.requireSignedBundle ?? false;
    this.localMinSequence = options.minAcceptedSequence ?? 1;
    if (options.minSecurityVersion) {
      this.localMinSecurityVersion = options.minSecurityVersion;
    }

    const feedConfigured = Boolean(
      (options.feedUrl || options.loadManifestOverride) &&
      options.trustAnchors &&
      options.trustAnchors.length > 0,
    );
    const reconciled = options.deferReconciliation ? undefined : this.reconcilePendingTransaction();
    this.state = {
      status: 'idle',
      currentVersion: options.currentVersion,
      channel: options.channel,
      feedConfigured,
      installReady: false,
      stagedFileVerified: false,
      ...(reconciled ? { reconciledNotice: reconciled } : {}),
    };
  }

  /**
   * Called after the desktop app's controller & main window finish initializing,
   * so transaction reconciliation and .prev cleanup happen only after real readiness.
   */
  confirmAppReadyForReconciliation(): DesktopUpdateTransactionNoticeDto | undefined {
    const notice = this.reconcilePendingTransaction();
    if (notice) {
      if (
        this.platform === 'win32' &&
        notice.recoveryKind === 'cleanup-pending' &&
        notice.reasonCode === 'CLEANUP_FAILED'
      ) {
        // On Windows, Squirrel Setup.exe or AV scanners often hold the staged .exe briefly
        // right after launching the new version. Retry cleanup silently in the background before
        // surfacing a persistent warning banner.
        if (this.scheduleCleanupPendingRetry(notice)) {
          return notice;
        }
      }
      this.emit({ reconciledNotice: notice });
      if (notice.outcome === 'succeeded') {
        this.runSafeUpdateArtifactGc();
      }
    } else {
      this.runSafeUpdateArtifactGc();
    }
    return notice;
  }

  /**
   * Safe fail-closed TTL garbage collection for expired cached installers and old archived
   * record directories. Only runs when no install/download/recovery is active and no swap lock,
   * incomplete commit marker, or pending/invalid transaction exists.
   */
  runSafeUpdateArtifactGc(gcOptions?: {
    nowMs?: number;
    cacheTtlMs?: number;
    archiveTtlMs?: number;
    keepRecentArchives?: number;
  }): {
    skippedReason?: string;
    deletedCacheFiles: string[];
    deletedArchiveDirs: string[];
  } {
    const deletedCacheFiles: string[] = [];
    const deletedArchiveDirs: string[] = [];
    if (
      this.installInProgress ||
      this.recoveryInProgress ||
      this.activeDownloadPromise ||
      this.state.status === 'downloading' ||
      this.state.status === 'verifying' ||
      this.state.status === 'installing' ||
      this.state.status === 'canceling'
    ) {
      return { skippedReason: 'operation-active', deletedCacheFiles, deletedArchiveDirs };
    }
    if (existsSync(`${this.transactionPath}${SWAP_LOCK_FILENAME_SUFFIX}`)) {
      return { skippedReason: 'swap-lock-present', deletedCacheFiles, deletedArchiveDirs };
    }
    if (existsSync(`${this.transactionPath}.commit-incomplete`)) {
      return { skippedReason: 'commit-incomplete', deletedCacheFiles, deletedArchiveDirs };
    }

    const protectedNames = new Set<string>();
    if (this.stagedFilePath) protectedNames.add(basename(this.stagedFilePath));
    if (this.selectedAsset?.filename) protectedNames.add(this.selectedAsset.filename);

    if (existsSync(this.transactionPath)) {
      let tx: Partial<DesktopUpdateTransactionRecord>;
      try {
        tx = JSON.parse(
          readFileSync(this.transactionPath, 'utf8'),
        ) as Partial<DesktopUpdateTransactionRecord>;
      } catch {
        return { skippedReason: 'transaction-invalid', deletedCacheFiles, deletedArchiveDirs };
      }
      const checked = validatePersistedTransactionRecord(tx);
      if (!checked.ok) {
        return { skippedReason: 'transaction-invalid', deletedCacheFiles, deletedArchiveDirs };
      }
      if (
        tx.stage === 'installer-launch-requested' ||
        tx.stage === 'outcome-unknown' ||
        (tx.stage === 'succeeded' && !tx.noticeAcknowledgedAt)
      ) {
        return { skippedReason: 'transaction-pending', deletedCacheFiles, deletedArchiveDirs };
      }
      if (typeof tx.assetFilename === 'string' && tx.assetFilename) {
        protectedNames.add(tx.assetFilename);
      }
    }

    const nowMs = gcOptions?.nowMs ?? Date.now();
    const cacheTtlMs = gcOptions?.cacheTtlMs ?? DEFAULT_GC_CACHE_TTL_MS;
    const archiveTtlMs = gcOptions?.archiveTtlMs ?? DEFAULT_GC_ARCHIVE_TTL_MS;
    const keepRecentArchives = Math.max(
      0,
      gcOptions?.keepRecentArchives ?? DEFAULT_GC_KEEP_RECENT_ARCHIVES,
    );

    if (existsSync(this.cacheDir)) {
      try {
        for (const entry of readdirSync(this.cacheDir)) {
          if (protectedNames.has(entry)) continue;
          if (!/\.(?:part|zip|exe|dmg)$/i.test(entry)) continue;
          const entryPath = join(this.cacheDir, entry);
          try {
            const st = lstatSync(entryPath);
            if (!st.isFile() || st.isSymbolicLink()) continue;
            if (nowMs - st.mtimeMs >= cacheTtlMs) {
              rmSync(entryPath, { force: true });
              deletedCacheFiles.push(entry);
            }
          } catch {
            /* Best-effort cache GC only. */
          }
        }
      } catch {
        /* Best-effort cache GC only. */
      }
    }

    if (existsSync(this.updatesDir)) {
      try {
        const archiveEntries: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
        for (const entry of readdirSync(this.updatesDir)) {
          if (!entry.startsWith('archived-records-')) continue;
          const fullPath = join(this.updatesDir, entry);
          try {
            const st = lstatSync(fullPath);
            if (!st.isDirectory() || st.isSymbolicLink()) continue;
            archiveEntries.push({ name: entry, fullPath, mtimeMs: st.mtimeMs });
          } catch {
            /* Skip unreadable entry. */
          }
        }
        archiveEntries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
        for (const candidate of archiveEntries.slice(keepRecentArchives)) {
          if (nowMs - candidate.mtimeMs < archiveTtlMs) continue;
          try {
            rmSync(candidate.fullPath, { recursive: true, force: true });
            deletedArchiveDirs.push(candidate.name);
          } catch {
            /* Best-effort archive GC only. */
          }
        }
      } catch {
        /* Best-effort archive GC only. */
      }
    }

    if (deletedCacheFiles.length > 0 || deletedArchiveDirs.length > 0) {
      this.log(
        'info',
        'gc',
        `已自动清理过期更新缓存 ${deletedCacheFiles.length} 个、旧归档目录 ${deletedArchiveDirs.length} 个`,
      );
    }
    return { deletedCacheFiles, deletedArchiveDirs };
  }

  private cancelCleanupRetryTimer(): void {
    if (this.cleanupRetryTimer) {
      clearTimeout(this.cleanupRetryTimer);
      this.cleanupRetryTimer = null;
    }
    this.cleanupRetryAttempt = 0;
  }

  private scheduleCleanupPendingRetry(lastNotice: DesktopUpdateTransactionNoticeDto): boolean {
    const delays = this.options.cleanupRetryDelaysMs ?? DEFAULT_CLEANUP_RETRY_DELAYS_MS;
    const delayMs = delays[this.cleanupRetryAttempt];
    if (delayMs === undefined) {
      this.cleanupRetryAttempt = 0;
      return false;
    }
    if (this.cleanupRetryTimer) return true;
    const attemptNo = this.cleanupRetryAttempt + 1;
    this.cleanupRetryAttempt = attemptNo;
    this.log(
      'info',
      'reconcile',
      `检测到暂存安装包短时占用，将在 ${delayMs}ms 后自动重试清理（第 ${attemptNo}/${delays.length} 次）`,
    );
    this.cleanupRetryTimer = setTimeout(() => {
      this.cleanupRetryTimer = null;
      const nextNotice = this.reconcilePendingTransaction();
      if (!nextNotice) {
        this.cleanupRetryAttempt = 0;
        if (this.state.reconciledNotice?.recoveryKind === 'cleanup-pending') {
          delete this.state.reconciledNotice;
          this.emit({});
        }
        this.runSafeUpdateArtifactGc();
        return;
      }
      if (
        nextNotice.recoveryKind === 'cleanup-pending' &&
        nextNotice.reasonCode === 'CLEANUP_FAILED'
      ) {
        if (!this.scheduleCleanupPendingRetry(nextNotice)) {
          this.log('warn', 'reconcile', `自动重试清理暂存更新文件仍未成功：${nextNotice.message}`);
          this.emit({ reconciledNotice: nextNotice });
        }
        return;
      }
      this.cleanupRetryAttempt = 0;
      this.emit({ reconciledNotice: nextNotice });
      if (nextNotice.outcome === 'succeeded') {
        this.runSafeUpdateArtifactGc();
      }
    }, delayMs);
    this.cleanupRetryTimer.unref();
    // Ensure lastNotice is kept referenced for clarity; emitted only after retries exhaust.
    void lastNotice;
    return true;
  }

  getUpdatesDir(): string {
    return this.updatesDir;
  }

  /**
   * Builds a safe, self-contained troubleshooting prompt that users can copy with one click
   * into an Agent app (Codex / Antigravity / EasyWork / Claude Code) when one-click recovery
   * cannot automatically clear the update issue.
   */
  buildRecoveryAgentPrompt(context?: { lastErrorMessage?: string; reasonCode?: string }): string {
    const notice = this.state.reconciledNotice;
    const isWindows = this.platform === 'win32';
    const osLabel = isWindows
      ? `Windows (${this.arch})`
      : this.platform === 'darwin'
        ? `macOS (${this.arch})`
        : `${this.platform} (${this.arch})`;
    const reasonCode = context?.reasonCode ?? notice?.reasonCode ?? this.state.errorCode;
    const recoveryKind =
      notice?.recoveryKind ??
      (notice?.outcome === 'failed' ? 'retry-update' : 'interrupted-recovery');
    const kindLabel =
      recoveryKind === 'cleanup-pending'
        ? '新版本已启动，但旧版本备份或暂存文件清理未完成'
        : recoveryKind === 'metadata-invalid'
          ? '更新事务记录异常或路径归属校验未通过'
          : recoveryKind === 'retry-update'
            ? '上次自动更新未能完成'
            : '上次更新中断或事务状态未完成确认';

    const txPath = this.transactionPath;
    const lockPath = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
    const commitIncompletePath = `${txPath}.commit-incomplete`;
    const recoveryScriptPath = join(this.updatesDir, 'recover-swap.sh');

    const observedFiles: string[] = [];
    if (existsSync(txPath)) observedFiles.push(DESKTOP_UPDATE_TRANSACTION_FILENAME);
    if (existsSync(lockPath)) {
      observedFiles.push(`${DESKTOP_UPDATE_TRANSACTION_FILENAME}${SWAP_LOCK_FILENAME_SUFFIX}`);
    }
    if (existsSync(commitIncompletePath)) {
      observedFiles.push(`${DESKTOP_UPDATE_TRANSACTION_FILENAME}.commit-incomplete`);
    }
    if (!isWindows && existsSync(recoveryScriptPath)) {
      observedFiles.push('recover-swap.sh');
    }
    if (existsSync(this.cacheDir)) {
      try {
        for (const entry of readdirSync(this.cacheDir).slice(0, 8)) {
          observedFiles.push(`${DESKTOP_UPDATE_CACHE_DIRNAME}/${entry}`);
        }
      } catch {
        /* Best-effort listing only. */
      }
    }

    const lastError = redactDiagnosticText(
      context?.lastErrorMessage ?? this.state.errorMessage ?? notice?.message ?? '',
    ).trim();

    const envLines = [
      `- 操作系统：${osLabel}`,
      `- 当前运行版本：v${this.options.currentVersion}${
        notice && notice.fromVersion && notice.targetVersion
          ? `（更新事务：v${notice.fromVersion} → v${notice.targetVersion}）`
          : ''
      }`,
      `- 异常类型：${kindLabel}${reasonCode ? `（${reasonCode}）` : ''}`,
      ...(lastError ? [`- 应用内反馈：${lastError}`] : []),
      `- 更新目录：${this.updatesDir}`,
      ...(!isWindows && this.options.appBundlePath
        ? [`- 应用包路径：${this.options.appBundlePath}`]
        : []),
      `- 更新目录当前文件：${observedFiles.length > 0 ? observedFiles.join('、') : '未检测到残留记录文件'}`,
    ];

    const stepLines: string[] = [];
    if (recoveryKind === 'cleanup-pending') {
      if (isWindows) {
        stepLines.push(
          '1. 检查更新目录中的 `desktop-update-transaction-v1.json` 与 `cache/` 下的残留安装程序，排查是否仍有后台安装进程（如 `Setup.exe` / `Update.exe`）、杀毒软件或文件权限占用该文件。',
          '2. 在确认没有更新安装进程正在运行后，解除文件占用或修复目录写权限，安全清理本次事务对应的暂存安装包，并将 `desktop-update-transaction-v1.json` 核对收尾（或清理完后由我在桌面管理器点击「重试清理」）。',
        );
      } else {
        stepLines.push(
          '1. 检查更新目录中的 `desktop-update-transaction-v1.json`、`.swap-lock.json` 以及应用包所在目录的权限和 `.prev.*` 旧版本备份，排查清理失败的原因（权限不足、只读卷或文件被占用）。',
          '2. 确认无活跃换包进程后，修复权限并安全清理本次事务对应的旧备份/暂存包（可运行更新目录中的 `recover-swap.sh` 或确认后由我在桌面管理器点击「重试清理」）。',
        );
      }
    } else if (recoveryKind === 'metadata-invalid') {
      stepLines.push(
        '1. 只读检查更新目录中的 `desktop-update-transaction-v1.json`、`.swap-lock.json` 与 `.commit-incomplete`，定位格式损坏或路径校验不通过的具体字段；切勿根据损坏记录盲目删除外部路径。',
        '2. 核实当前已安装的桌面管理器版本与应用完整性正常后，将异常记录文件备份归档到更新目录的子文件夹中，解除对后续更新的拦截。',
      );
    } else if (recoveryKind === 'retry-update') {
      stepLines.push(
        '1. 排查上次自动更新未能完成的原因（如目录写权限、磁盘空间、安装包校验/签名、杀毒软件拦截或网络访问异常）。',
        '2. 修复环境阻塞项后，指导我在桌面管理器重新点击「重新检查更新」，或通过受信发布页手动安装对应版本。',
      );
    } else if (isWindows) {
      stepLines.push(
        '1. 检查更新目录中的 `desktop-update-transaction-v1.json` 与 `.swap-lock.json`，确认是否有仍在运行的安装进程。',
        '2. 若无活跃更新进程，安全清理失效的锁文件或残留暂存安装包并核对当前版本状态，使桌面管理器可以正常检查后续更新。',
      );
    } else {
      stepLines.push(
        '1. 检查更新目录中的 `desktop-update-transaction-v1.json`、`.swap-lock.json`（确认记录的 PID 是否仍在运行）及应用同级的 `.prev.*` 备份。',
        '2. 确认无活跃换包进程后，运行更新目录内的 `recover-swap.sh`（或 Host CLI `recover-desktop-update`）安全完成恢复或清理。',
      );
    }

    stepLines.push(
      '3. 严禁修改、重置或删除本机独立运行的 Agent Hub Host 后台服务配置、TLS 证书、主机身份或已配对的设备授权。',
      '4. 处理完成后，请简明告诉我根因、已执行的操作，以及我回到「Agent Hub Host 桌面管理器」后应点击的下一步操作。',
    );

    const diagLogs = collectDesktopUpdateDiagnosticLogs(this.updatesDir, {
      platform: this.platform,
      ...(this.options.windowsLocalAppDataDir
        ? { windowsLocalAppDataDir: this.options.windowsLocalAppDataDir }
        : {}),
    });
    const diagLogLines: string[] = [];
    for (const src of diagLogs) {
      diagLogLines.push(`- ${src.label}（${src.path}）：`);
      if (src.keyErrorLine) {
        diagLogLines.push(`  关键错误行：${src.keyErrorLine}`);
      }
      for (const line of src.recentLines.slice(-5)) {
        diagLogLines.push(`  ${line}`);
      }
    }

    return [
      '请帮我排查并解决本机「Agent Hub Host 桌面管理器」无法一键完成的更新异常：',
      '',
      '【环境与现场信息】',
      ...envLines,
      ...(diagLogLines.length > 0 ? ['', '【最近更新诊断日志（已脱敏）】', ...diagLogLines] : []),
      '',
      '【请按以下步骤安全处理】',
      ...stepLines,
    ].join('\n');
  }

  private formatRecoveryGuidance(actionLabel: '立即清理' | '一键修复' | '重置更新记录'): string {
    if (this.platform === 'darwin') {
      return `请点击「${actionLabel}」处理（若应用无法打开，可运行 desktop-updates/recover-swap.sh 或 Host CLI recover-desktop-update）。`;
    }
    return `请点击「${actionLabel}」自动处理，或打开更新目录检查后重试。`;
  }

  private buildPendingHelperTimeoutNotice(
    fromVersion: string,
    targetVersion: string,
  ): DesktopUpdateTransactionNoticeDto {
    return {
      outcome: 'outcome-unknown',
      recoveryKind: 'interrupted-recovery',
      reasonCode: 'SWAP_HELPER_TIMEOUT',
      fromVersion,
      targetVersion,
      observedAt: new Date().toISOString(),
      message: `上次从 v${fromVersion} 更新至 v${targetVersion} 的换包助手在限定时间内未完成终态落盘，已保留原版本备份与事务锁；${this.formatRecoveryGuidance('一键修复')}`,
    };
  }

  /**
   * Single-point deadline check & follow-up scheduler: returns `true` when a follow-up poll
   * is active/scheduled, or `false` when the fixed per-transaction deadline has been reached
   * (so callers IMMEDIATELY return the timeout notice with ZERO double-check clock gap!).
   */
  private scheduleReconcileFollowUp(txId: string): boolean {
    if (this.reconcileTrackedTxId !== txId) {
      this.reconcileTrackedTxId = txId;
      this.reconcileDeadlineMs = Date.now() + 4_000;
    }
    if (this.reconcileDeadlineMs !== null && Date.now() >= this.reconcileDeadlineMs) {
      return false;
    }
    if (this.reconcileFollowUpTimer) return true;
    this.reconcileFollowUpTimer = setTimeout(() => {
      this.reconcileFollowUpTimer = null;
      // ALWAYS run one final non-blocking reconcile FIRST before timing out:
      // if succeeded is already readable, emit succeeded; only if still busy/live at deadline,
      // reconcilePendingTransaction() hits scheduleReconcileFollowUp() === false and returns timeoutNotice!
      const notice = this.reconcilePendingTransaction();
      if (notice) {
        this.reconcileDeadlineMs = null;
        this.reconcileTrackedTxId = null;
        this.emit({ reconciledNotice: notice });
      }
    }, 200);
    this.reconcileFollowUpTimer.unref();
    return true;
  }

  private hasUnrecoveredPrevBackup(appBundlePath?: string): boolean {
    if (this.platform !== 'darwin' || !appBundlePath) return false;
    const parentDir = dirname(appBundlePath);
    const prevPrefix = `${basename(appBundlePath)}.prev`;
    if (!existsSync(parentDir)) return false;
    try {
      for (const entry of readdirSync(parentDir)) {
        if (entry === prevPrefix || entry.startsWith(`${prevPrefix}.`)) {
          return true;
        }
      }
    } catch {
      return true;
    }
    return false;
  }

  private isLockOwnerAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }

  private getCurrentMinSequence(): number {
    const shared = this.options.getMinAcceptedSequence?.();
    if (typeof shared === 'number' && shared > this.localMinSequence) {
      this.localMinSequence = shared;
    }
    return this.localMinSequence;
  }

  private getCurrentPersistedMinSecurityVersion(): string | undefined {
    const shared = this.options.getPersistedMinSecurityVersion?.();
    if (
      shared &&
      (!this.localPersistedMinSecurityVersion ||
        compareSemver(shared, this.localPersistedMinSecurityVersion) > 0)
    ) {
      this.localPersistedMinSecurityVersion = shared;
    }
    return this.localPersistedMinSecurityVersion;
  }

  private getCurrentMinSecurityVersion(): string | undefined {
    const shared = this.options.getMinSecurityVersion?.();
    if (
      shared &&
      (!this.localMinSecurityVersion || compareSemver(shared, this.localMinSecurityVersion) > 0)
    ) {
      this.localMinSecurityVersion = shared;
    }
    const persisted = this.getCurrentPersistedMinSecurityVersion();
    if (
      persisted &&
      (!this.localMinSecurityVersion || compareSemver(persisted, this.localMinSecurityVersion) > 0)
    ) {
      this.localMinSecurityVersion = persisted;
    }
    return this.localMinSecurityVersion;
  }

  getState(): DesktopUpdateStateDto {
    return { ...this.state };
  }

  private isPersistenceUncertain(): boolean {
    if (!this.options.isSequencePersistenceUncertain?.()) return false;
    if (this.options.confirmSequencePersistence?.()) return false;
    this.invalidateVerifiedCandidate();
    return true;
  }

  /**
   * Returns the currently cached Ed25519-verified manifest ONLY if it has NOT expired
   * and the persistent anti-replay sequence floor is confirmed.
   */
  getVerifiedManifest(): {
    keyId: string;
    payload: HostReleaseManifestPayload;
    verifiedAt: string;
    selectedAsset: ReleaseManifestAsset | null;
  } | null {
    if (this.isPersistenceUncertain()) return null;
    if (!this.verifiedPayload || !this.verifiedKeyId || !this.verifiedAtIso) return null;
    const minSec = this.getCurrentMinSecurityVersion();
    if (
      Date.parse(this.verifiedPayload.expiresAt) <= Date.now() ||
      this.verifiedPayload.sequence < this.getCurrentMinSequence() ||
      (minSec && compareSemver(this.verifiedPayload.appVersion, minSec) < 0)
    ) {
      this.invalidateVerifiedCandidate();
      return null;
    }
    return {
      keyId: this.verifiedKeyId,
      payload: this.verifiedPayload,
      verifiedAt: this.verifiedAtIso,
      selectedAsset: this.selectedAsset,
    };
  }

  private invalidateVerifiedCandidate(): void {
    this.verifiedPayload = null;
    this.verifiedKeyId = null;
    this.verifiedAtIso = null;
    this.selectedAsset = null;
    this.manualFallbackAsset = null;
    this.stagedFilePath = null;
    delete this.state.available;
    delete this.state.lastVerifiedAt;
    delete this.state.releasePageUrl;
    delete this.state.manualFallbackUrl;
    delete this.state.installBlockedReason;
    delete this.state.progress;
    delete this.state.stagedFileSha256;
  }

  private emit(next: Partial<DesktopUpdateStateDto>): DesktopUpdateStateDto {
    this.state = { ...this.state, ...next };
    if (next.status === 'error' && next.stagedFileVerified === undefined) {
      this.state.stagedFileVerified = false;
    }
    if (
      this.state.stagedFileVerified === false ||
      (next.status === 'error' && next.stagedFileSha256 === undefined)
    ) {
      delete this.state.stagedFileSha256;
    }
    this.options.onStateChanged?.(this.getState());
    return this.getState();
  }

  private log(level: 'info' | 'warn' | 'error', stage: string, message: string): void {
    const redacted = redactDiagnosticText(message);
    this.options.onDiagnostic?.({
      scope: 'desktop-updater',
      stage,
      level,
      message: redacted,
    });
    try {
      ensurePrivateDirectory(this.updatesDir);
      if (
        existsSync(this.diagnosticLogPath) &&
        statSync(this.diagnosticLogPath).size >= MAX_DIAGNOSTIC_LOG_BYTES
      ) {
        const prevLogPath = `${this.diagnosticLogPath}.prev`;
        rmSync(prevLogPath, { force: true });
        renameSync(this.diagnosticLogPath, prevLogPath);
      }
      const line = `${new Date().toISOString()} [${level.toUpperCase()}] [v${this.options.currentVersion}] [${stage}] ${redacted}\n`;
      appendFileSync(this.diagnosticLogPath, line, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* Persistent diagnostic log writes must never block update flow. */
    }
  }

  private inspectEnvironment(): InstallEnvironmentPreflight {
    if (this.platform === 'win32') {
      return inspectWindowsInstallEnvironment(this.updatesDir, this.platform, {
        ...(this.options.windowsLocalAppDataDir
          ? { windowsLocalAppDataDir: this.options.windowsLocalAppDataDir }
          : {}),
        ...(this.options.checkDirWritable
          ? { checkDirWritable: this.options.checkDirWritable }
          : {}),
      });
    }
    return inspectMacOsInstallEnvironment(this.options.appBundlePath, this.platform, {
      ...(this.options.checkDirWritable ? { checkDirWritable: this.options.checkDirWritable } : {}),
      ...(this.options.checkReadOnlyMount
        ? { checkReadOnlyMount: this.options.checkReadOnlyMount }
        : {}),
    });
  }

  /**
   * Reconciles any pending update transaction from a previous restart:
   * - Cleans up the preserved .prev backup bundle and staged archive ONLY after confirming
   *   the new targetVersion booted cleanly for this transaction.
   * - Reports honest failure/recovery guidance if the app remained on the previous version.
   */
  reconcilePendingTransaction(): DesktopUpdateTransactionNoticeDto | undefined {
    const swapLockFile = `${this.transactionPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
    const hasTx = existsSync(this.transactionPath);
    const hasLock = existsSync(swapLockFile);
    if (!hasTx && !hasLock) return undefined;

    try {
      // Lockless non-mutating check: if a LIVE swap helper currently holds swap-lock.json,
      // send ready-${txId}.json AT MOST ONCE (only for live swapping/handoff owner matching txId,
      // strict safe transactionId, containment inside updatesDir, and verified macOS appBundlePath!)
      // and enforce a single fixed wall-clock deadline per transaction!
      if (hasTx && hasLock) {
        let tx: Partial<DesktopUpdateTransactionRecord>;
        try {
          tx = JSON.parse(
            readFileSync(this.transactionPath, 'utf8'),
          ) as Partial<DesktopUpdateTransactionRecord>;
        } catch {
          const corruptNotice: DesktopUpdateTransactionNoticeDto = {
            outcome: 'outcome-unknown',
            recoveryKind: 'metadata-invalid',
            reasonCode: 'INVALID_TRANSACTION_IDENTITY',
            fromVersion: this.options.currentVersion,
            targetVersion: this.options.currentVersion,
            observedAt: new Date().toISOString(),
            message: `更新事务记录文件损坏或无法解析，已保留原事务锁与现场；${this.formatRecoveryGuidance('重置更新记录')}`,
          };
          this.log('warn', 'reconcile', corruptNotice.message);
          return corruptNotice;
        }
        const checkedLockedTx = validatePersistedTransactionRecord(tx);
        if (!checkedLockedTx.ok) {
          const invalidTxNotice: DesktopUpdateTransactionNoticeDto = {
            outcome: 'outcome-unknown',
            recoveryKind: 'metadata-invalid',
            reasonCode: checkedLockedTx.reason,
            fromVersion:
              typeof tx.fromVersion === 'string' && tx.fromVersion
                ? tx.fromVersion
                : this.options.currentVersion,
            targetVersion:
              typeof tx.targetVersion === 'string' && tx.targetVersion
                ? tx.targetVersion
                : this.options.currentVersion,
            observedAt: new Date().toISOString(),
            message: `更新事务记录元数据校验未通过（${checkedLockedTx.reason}），已保留原现场；${this.formatRecoveryGuidance('重置更新记录')}`,
          };
          this.log('warn', 'reconcile', invalidTxNotice.message);
          return invalidTxNotice;
        }

        const validTx = checkedLockedTx.tx;
        const lockOwner = readSwapLockOwner(swapLockFile);
        const ownerAlive = lockOwner ? this.isLockOwnerAlive(lockOwner.pid) : false;

        if (ownerAlive && lockOwner) {
          const txId = validTx.transactionId;
          if (validTx.stage === 'installer-launch-requested') {
            const normExpectedApp = normalizeAbsoluteSafePath(validTx.expectedAppBundlePath);
            const normRunningApp = normalizeAbsoluteSafePath(this.options.appBundlePath);
            const normLockTarget = lockOwner.target
              ? normalizeAbsoluteSafePath(lockOwner.target)
              : null;
            const targetVerified =
              this.platform === 'darwin'
                ? Boolean(
                    normExpectedApp &&
                    normExpectedApp.endsWith('.app') &&
                    normRunningApp &&
                    normRunningApp.endsWith('.app') &&
                    normExpectedApp === normRunningApp &&
                    (!lockOwner.target || (normLockTarget && normLockTarget === normExpectedApp)),
                  )
                : !validTx.expectedAppBundlePath ||
                  Boolean(normExpectedApp && normRunningApp && normExpectedApp === normRunningApp);
            const succeeded =
              this.options.currentVersion === validTx.targetVersion && targetVerified;
            const isActiveSwapHelper =
              lockOwner.phase === 'swapping' || lockOwner.phase === 'handoff';
            if (
              succeeded &&
              isActiveSwapHelper &&
              lockOwner.transactionId === txId &&
              this.reconcileReadySentTxId !== txId
            ) {
              const readySignalPath = join(this.updatesDir, `ready-${txId}.json`);
              if (dirname(resolve(readySignalPath)) !== resolve(this.updatesDir)) {
                const containmentNotice: DesktopUpdateTransactionNoticeDto = {
                  outcome: 'outcome-unknown',
                  recoveryKind: 'metadata-invalid',
                  reasonCode: 'INVALID_TRANSACTION_IDENTITY',
                  fromVersion: validTx.fromVersion,
                  targetVersion: validTx.targetVersion,
                  observedAt: new Date().toISOString(),
                  message: `更新就绪信号路径越界保护触发（INVALID_TRANSACTION_IDENTITY），已保留原现场；${this.formatRecoveryGuidance('重置更新记录')}`,
                };
                this.log('warn', 'reconcile', containmentNotice.message);
                return containmentNotice;
              }
              writeAtomicPrivateFile(
                readySignalPath,
                JSON.stringify(
                  {
                    transactionId: txId,
                    pid: process.pid,
                    version: this.options.currentVersion,
                    ...(normRunningApp ? { appBundlePath: normRunningApp } : {}),
                    readyAt: new Date().toISOString(),
                  },
                  null,
                  2,
                ) + '\n',
              );
              this.reconcileReadySentTxId = txId;
              this.log(
                'info',
                'reconcile',
                `已向换包助手提交事务 ${txId.slice(0, 8)} 的就绪信号，等待助手落盘终态`,
              );
            }
            if (!this.scheduleReconcileFollowUp(txId)) {
              const timeoutNotice = this.buildPendingHelperTimeoutNotice(
                validTx.fromVersion,
                validTx.targetVersion,
              );
              this.log('warn', 'reconcile', timeoutNotice.message);
              return timeoutNotice;
            }
            return undefined;
          }

          if (validTx.stage === 'succeeded' && !validTx.noticeAcknowledgedAt) {
            if (!this.scheduleReconcileFollowUp(txId)) {
              const timeoutNotice = this.buildPendingHelperTimeoutNotice(
                validTx.fromVersion,
                validTx.targetVersion,
              );
              this.log('warn', 'reconcile', timeoutNotice.message);
              return timeoutNotice;
            }
            return undefined;
          }
        }
      }

      // All disk-mutating reconciliation (orphan dead init lock, dead post-commit succeeded cleanup,
      // unlocked commit & verified cleanup, and terminal acknowledgment) runs inside the EXACT SAME
      // OS kernel flock(2) mutex via zero-wrapper exec + ELECTRON_RUN_AS_NODE=1!
      const result = reconcileDesktopUpdateTransaction(this.updatesDir, {
        currentVersion: this.options.currentVersion,
        platform: this.platform,
        ...(this.options.appBundlePath ? { appBundlePath: this.options.appBundlePath } : {}),
      });
      if (result.busy) {
        // Keep polling on the same fixed wall-clock deadline when .mutex is momentarily held;
        // single-point deadline check inside scheduleReconcileFollowUp guarantees either a timer OR timeout notice!
        let busyTxId = this.reconcileTrackedTxId ?? 'pending-mutex-tx';
        let busyFrom = this.options.currentVersion;
        let busyTarget = this.options.currentVersion;
        if (existsSync(this.transactionPath)) {
          try {
            const diskTx = JSON.parse(
              readFileSync(this.transactionPath, 'utf8'),
            ) as Partial<DesktopUpdateTransactionRecord>;
            if (diskTx.transactionId) busyTxId = diskTx.transactionId;
            if (diskTx.fromVersion) busyFrom = diskTx.fromVersion;
            if (diskTx.targetVersion) busyTarget = diskTx.targetVersion;
          } catch {
            /* Fall back to tracked transaction defaults. */
          }
        }
        if (!this.scheduleReconcileFollowUp(busyTxId)) {
          const timeoutNotice = this.buildPendingHelperTimeoutNotice(busyFrom, busyTarget);
          this.log('warn', 'reconcile', timeoutNotice.message);
          return timeoutNotice;
        }
        return undefined;
      }
      if (result.notice) {
        this.reconcileDeadlineMs = null;
        this.reconcileTrackedTxId = null;
        this.log(
          result.notice.outcome === 'succeeded' ? 'info' : 'warn',
          'reconcile',
          result.notice.message,
        );
        return result.notice;
      }
      return undefined;
    } catch {
      const unexpectedNotice: DesktopUpdateTransactionNoticeDto = {
        outcome: 'outcome-unknown',
        recoveryKind: 'metadata-invalid',
        reasonCode: 'RECONCILE_UNEXPECTED_ERROR',
        fromVersion: this.options.currentVersion,
        targetVersion: this.options.currentVersion,
        observedAt: new Date().toISOString(),
        message: `更新事务核对发生意外读取异常，已保留原现场未执行删除；${this.formatRecoveryGuidance('重置更新记录')}`,
      };
      this.log('warn', 'reconcile', unexpectedNotice.message);
      return unexpectedNotice;
    }
  }

  /**
   * In-app one-click resolution entrypoint for incomplete cleanup, interrupted swaps,
   * or (when explicitly confirmed via `resetCorruptedRecord: true`) archiving corrupted metadata.
   */
  async recoverPendingUpdate(options?: {
    resetCorruptedRecord?: boolean;
  }): Promise<DesktopUpdateRecoveryResultDto> {
    if (this.recoveryInProgress) {
      return {
        resolved: false,
        reason: 'RECOVERY_IN_PROGRESS',
        message: '正在执行更新恢复，请稍候…',
        state: this.getState(),
      };
    }
    this.recoveryInProgress = true;
    this.cancelCleanupRetryTimer();
    try {
      const clearSwapBlockedError = (): Partial<DesktopUpdateStateDto> => {
        if (this.state.errorCode !== 'SWAP_IN_PROGRESS') return {};
        delete this.state.errorCode;
        delete this.state.errorKind;
        delete this.state.errorMessage;
        return {
          status: this.state.available && this.state.stagedFileVerified ? 'downloaded' : 'idle',
          installReady: Boolean(
            this.state.available &&
            this.state.available.deliveryMode === 'in_app' &&
            this.state.stagedFileVerified,
          ),
        };
      };

      if (options?.resetCorruptedRecord) {
        const resetRes = resetCorruptedDesktopUpdateRecords(this.updatesDir);
        if (!resetRes.reset) {
          const busy =
            resetRes.reason === 'SWAP_HELPER_STILL_ACTIVE' ||
            resetRes.reason === 'RECOVERY_IN_PROGRESS';
          const message = busy
            ? '后台更新进程仍在运行，请等待几秒后再试。'
            : '重置异常更新记录失败，请点击「打开更新目录」检查权限后重试，或复制提示词交由 Agent 协助处理。';
          return {
            resolved: false,
            canResetRecord: !busy,
            ...(resetRes.reason ? { reason: resetRes.reason } : {}),
            message,
            agentPrompt: this.buildRecoveryAgentPrompt({
              lastErrorMessage: message,
              ...(resetRes.reason ? { reasonCode: resetRes.reason } : {}),
            }),
            state: this.getState(),
          };
        }
        this.reconcileDeadlineMs = null;
        this.reconcileTrackedTxId = null;
        this.reconcileReadySentTxId = null;
        delete this.state.reconciledNotice;
        const state = this.emit(clearSwapBlockedError());
        this.log(
          'info',
          'recover',
          `已归档重置异常更新记录（${resetRes.archivedFiles.join(', ') || '无残留文件'}）`,
        );
        return {
          resolved: true,
          message: '已重置异常更新记录（原记录已归档保留），现在可以正常检查和安装更新。',
          state,
        };
      }

      if (this.platform === 'darwin') {
        const selfRollback = inspectPendingMacOsSelfBundleRollback(
          this.updatesDir,
          this.options.appBundlePath,
        );
        const recoveryScriptPath = join(this.updatesDir, 'recover-swap.sh');
        if (
          selfRollback.requiresDetachedSelfRollback &&
          selfRollback.targetAppPath &&
          existsSync(recoveryScriptPath)
        ) {
          const child = spawn(
            '/bin/sh',
            [
              '-c',
              'sleep 0.5; /bin/sh "$1" >/dev/null 2>&1 && /usr/bin/open -n "$2" >/dev/null 2>&1',
              '_',
              recoveryScriptPath,
              selfRollback.targetAppPath,
            ],
            { cwd: this.updatesDir, detached: true, stdio: 'ignore' },
          );
          child.unref();
          this.log('info', 'recover', '已启动独立恢复助手，准备退出当前窗口以恢复上一版本应用');
          setTimeout(() => {
            this.options.requestAppQuit?.();
          }, 250).unref();
          return {
            resolved: true,
            relaunchPending: true,
            message: '正在退出当前窗口并自动恢复上一版本应用…',
            state: this.getState(),
          };
        }
      }

      const rec = recoverInterruptedMacOsSwap(this.updatesDir);
      if (rec.reason === 'SWAP_HELPER_STILL_ACTIVE' || rec.reason === 'RECOVERY_IN_PROGRESS') {
        const message = '后台更新进程仍在运行，请等待几秒后再点击重试。';
        return {
          resolved: false,
          reason: rec.reason,
          message,
          agentPrompt: this.buildRecoveryAgentPrompt({
            lastErrorMessage: message,
            reasonCode: rec.reason,
          }),
          state: this.getState(),
        };
      }
      if (rec.reason === 'CLEANUP_FAILED') {
        const message =
          '旧版本备份或暂存安装包仍被占用或缺少权限，请关闭正在运行的安装程序后点击「重试清理」，或点击「复制提示词给 Agent 处理」。';
        return {
          resolved: false,
          reason: 'CLEANUP_FAILED',
          message,
          agentPrompt: this.buildRecoveryAgentPrompt({
            lastErrorMessage: message,
            reasonCode: 'CLEANUP_FAILED',
          }),
          state: this.getState(),
        };
      }
      const metadataInvalidReasons = new Set([
        'INVALID_TRANSACTION_IDENTITY',
        'INVALID_TRANSACTION_STAGE',
        'INVALID_LOCK_OWNER',
        'TRANSACTION_ID_MISMATCH',
        'BACKUP_PATH_UNVERIFIED',
        'STAGE_PATH_UNVERIFIED',
        'TARGET_APP_MISMATCH',
        'COMMIT_MARKER_MISMATCH',
        'INVALID_ASSET_FILENAME',
        'TRANSACTION_MISSING',
        'UNCONFIRMED_TARGET_VERSION',
        'BACKUP_MISSING',
      ]);
      if (!rec.recovered && rec.reason && metadataInvalidReasons.has(rec.reason)) {
        const notice: DesktopUpdateTransactionNoticeDto = {
          outcome: 'outcome-unknown',
          recoveryKind: 'metadata-invalid',
          reasonCode: rec.reason,
          fromVersion: this.state.reconciledNotice?.fromVersion ?? this.options.currentVersion,
          targetVersion: this.state.reconciledNotice?.targetVersion ?? this.options.currentVersion,
          observedAt: new Date().toISOString(),
          message: `更新记录异常或路径校验未通过（${rec.reason}），为保护系统文件未自动删除旧备份；${this.formatRecoveryGuidance('重置更新记录')}`,
        };
        const state = this.emit({ reconciledNotice: notice });
        const message =
          '更新记录异常或路径校验未通过，为保护系统文件未自动删除旧备份。可点击「重置更新记录」归档异常记录，或复制提示词交由 Agent 核对处理。';
        return {
          resolved: false,
          canResetRecord: true,
          reason: rec.reason,
          message,
          agentPrompt: this.buildRecoveryAgentPrompt({
            lastErrorMessage: message,
            reasonCode: rec.reason,
          }),
          state,
        };
      }

      this.reconcileDeadlineMs = null;
      this.reconcileTrackedTxId = null;
      const nextNotice = this.reconcilePendingTransaction();
      if (!nextNotice) {
        if (this.reconcileFollowUpTimer) {
          const message = '后台更新任务仍在收尾，请稍候片刻再试。';
          return {
            resolved: false,
            reason: 'SWAP_HELPER_STILL_ACTIVE',
            message,
            agentPrompt: this.buildRecoveryAgentPrompt({
              lastErrorMessage: message,
              reasonCode: 'SWAP_HELPER_STILL_ACTIVE',
            }),
            state: this.getState(),
          };
        }
        delete this.state.reconciledNotice;
        const state = this.emit(clearSwapBlockedError());
        return {
          resolved: true,
          message: '已清理遗留的更新恢复状态，现在可以正常检查和安装更新。',
          state,
        };
      }
      if (nextNotice.outcome === 'succeeded') {
        const state = this.emit({
          ...clearSwapBlockedError(),
          reconciledNotice: nextNotice,
        });
        return {
          resolved: true,
          message: `已完成更新清理，当前已稳定运行 v${this.options.currentVersion}。`,
          state,
        };
      }
      if (nextNotice.outcome === 'failed' || nextNotice.recoveryKind === 'retry-update') {
        const state = this.emit({
          ...clearSwapBlockedError(),
          reconciledNotice: nextNotice,
        });
        return {
          resolved: true,
          message: '已清理上次中断的更新状态，现在可以重新检查更新。',
          state,
        };
      }
      const state = this.emit({ reconciledNotice: nextNotice });
      return {
        resolved: false,
        canResetRecord: nextNotice.recoveryKind === 'metadata-invalid',
        ...(nextNotice.reasonCode ? { reason: nextNotice.reasonCode } : {}),
        message: nextNotice.message,
        agentPrompt: this.buildRecoveryAgentPrompt({
          lastErrorMessage: nextNotice.message,
          ...(nextNotice.reasonCode ? { reasonCode: nextNotice.reasonCode } : {}),
        }),
        state,
      };
    } finally {
      this.recoveryInProgress = false;
    }
  }

  private assertTrustedHttpsUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw Object.assign(new Error('更新地址格式无效'), { code: 'UNTRUSTED_UPDATE_URL' });
    }
    if (parsed.protocol !== 'https:') {
      throw Object.assign(new Error('拒绝非 HTTPS 的更新下载链接'), { code: 'HTTPS_REQUIRED' });
    }
    if (!this.allowedHosts.has(parsed.hostname)) {
      throw Object.assign(new Error(`拒绝不受信任的更新域名：${parsed.hostname}`), {
        code: 'UNTRUSTED_UPDATE_URL',
      });
    }
    return parsed;
  }

  private async fetchHttpsBuffer(
    rawUrl: string,
    maxBytes: number,
    redirectsLeft = MAX_REDIRECTS,
  ): Promise<Buffer> {
    const parsed = this.assertTrustedHttpsUrl(rawUrl);
    return await new Promise<Buffer>((resolveBuf, rejectBuf) => {
      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 443,
          path: parsed.pathname + parsed.search,
          method: 'GET',
          agent: false,
          rejectUnauthorized: true,
          ...(this.options.testCaCertPem ? { ca: this.options.testCaCertPem } : {}),
          headers: {
            Accept: 'application/json',
            'Accept-Encoding': 'gzip, identity',
            Connection: 'close',
          },
          timeout: 12_000,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) {
              rejectBuf(
                Object.assign(new Error('更新请求重定向次数过多'), { code: 'TOO_MANY_REDIRECTS' }),
              );
              return;
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(res.headers.location, parsed).toString();
            } catch {
              rejectBuf(
                Object.assign(new Error('更新清单重定向地址格式无效'), {
                  code: 'UNTRUSTED_UPDATE_URL',
                }),
              );
              return;
            }
            void this.fetchHttpsBuffer(nextUrl, maxBytes, redirectsLeft - 1).then(
              resolveBuf,
              rejectBuf,
            );
            return;
          }
          if (status !== 200) {
            res.resume();
            rejectBuf(
              Object.assign(new Error(`检查更新服务返回异常状态 ${status}`), {
                code: `HTTP_${status}`,
              }),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy();
              rejectBuf(
                Object.assign(new Error('更新清单体积超出限制'), { code: 'MANIFEST_TOO_LARGE' }),
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            const encoding = res.headers['content-encoding']?.trim().toLowerCase();
            if (!encoding || encoding === 'identity') {
              resolveBuf(body);
              return;
            }
            if (encoding !== 'gzip') {
              rejectBuf(
                new ReleaseManifestVerificationError('INVALID_FORMAT', '发布清单编码不受支持'),
              );
              return;
            }
            try {
              resolveBuf(gunzipSync(body, { maxOutputLength: maxBytes }));
            } catch (error) {
              const tooLarge = (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
              rejectBuf(
                tooLarge
                  ? Object.assign(new Error('解压后的发布清单体积超出限制'), {
                      code: 'MANIFEST_TOO_LARGE',
                    })
                  : new ReleaseManifestVerificationError(
                      'INVALID_FORMAT',
                      '发布清单 gzip 解压失败',
                    ),
              );
            }
          });
          res.on('error', rejectBuf);
        },
      );
      req.on('timeout', () => {
        req.destroy(
          Object.assign(new Error('检查更新连接超时，请检查网络后重试'), { code: 'ETIMEDOUT' }),
        );
      });
      req.on('error', (err) => {
        const e = err as NodeJS.ErrnoException;
        rejectBuf(
          Object.assign(
            new Error(e.code === 'ETIMEDOUT' ? e.message : '无法连接更新服务，请稍后重试'),
            {
              code: e.code ?? 'NETWORK_ERROR',
            },
          ),
        );
      });
      req.end();
    });
  }

  private async verifyWindowsAuthenticodeSignature(
    exePath: string,
    asset: ReleaseManifestAsset,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!asset.signatureIdentity) {
      if (!this.requireSignedBundle) return;
      throw Object.assign(
        new Error('正式版更新清单缺少 Windows Authenticode 签名主体声明，已拒绝安装'),
        {
          code: 'SIGNATURE_IDENTITY_REQUIRED',
        },
      );
    }
    signal?.throwIfAborted();
    const helper = resolveWindowsManagerHelper([join(import.meta.dirname, '..', 'windows-native')]);
    if (process.env.AGENT_HUB_WINDOWS_HELPER_EXE?.trim()) {
      this.log(
        'info',
        'authenticode',
        `已忽略 AGENT_HUB_WINDOWS_HELPER_EXE，本次验签使用${helper ? '随包助手' : '系统 PowerShell'}`,
      );
    }
    if (helper) {
      let stdout: string | undefined;
      try {
        ({ stdout } = await promisify(execFile)(helper, ['verify-authenticode', exePath], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15_000,
          ...(signal ? { signal } : {}),
        }));
      } catch (cause) {
        signal?.throwIfAborted();
        // A different helper version might report a trust rejection AND exit nonzero.
        // Honor such a rejection, but never accept a positive verdict from a failed process.
        const failedOutput = (cause as { stdout?: string }).stdout;
        const verdict = failedOutput && readAuthenticodeVerdict(failedOutput);
        if (verdict && verdict.Status) {
          assertWindowsAuthenticodeVerdict(verdict, asset.signatureIdentity, 'native');
        }
        this.log(
          'warn',
          'authenticode',
          `随包助手 verify-authenticode 执行失败（${authenticodeExecutionFailure(cause)}），改用 Windows PowerShell`,
        );
      }
      // The helper returns all trust decisions (including rejection) with exit code zero.
      if (stdout !== undefined) {
        if (!/^USAGE:\s*agent-hub-win-helper\b/i.test(stdout.trim())) {
          return assertWindowsAuthenticodeVerdict(
            readAuthenticodeVerdict(stdout),
            asset.signatureIdentity,
            'native',
          );
        }
        this.log(
          'warn',
          'authenticode',
          '随包助手不支持 verify-authenticode，改用 Windows PowerShell',
        );
      }
    } else {
      this.log('warn', 'authenticode', '随包验签助手缺失或不可用，改用 Windows PowerShell');
    }
    signal?.throwIfAborted();
    let stdout: string;
    try {
      stdout = await runWindowsPowerShellAuthenticode(exePath, signal);
    } catch (cause) {
      signal?.throwIfAborted();
      throw Object.assign(
        new Error(
          `Windows PowerShell 无法执行 Authenticode 核验（${authenticodeExecutionFailure(cause)}），已中止安装`,
        ),
        {
          code: 'AUTHENTICODE_CHECK_FAILED',
        },
      );
    }
    assertWindowsAuthenticodeVerdict(
      readAuthenticodeVerdict(stdout),
      asset.signatureIdentity,
      'PowerShell',
    );
    this.log('info', 'authenticode', 'Windows PowerShell 已确认安装包签名和证书主体');
  }

  private async verifyStagedPackage(
    stagedFilePath: string,
    asset: ReleaseManifestAsset,
    targetVersion: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.options.verifyStagedPackageOverride) {
      await this.options.verifyStagedPackageOverride({
        platform: this.platform,
        stagedFilePath,
        asset,
        targetVersion,
      });
      return;
    }
    if (this.platform === 'darwin') {
      if (asset.kind !== 'darwin-zip') {
        throw Object.assign(
          new Error('macOS 应用内更新仅接受已验签的 ZIP 归档，请通过发布页手动安装 DMG'),
          {
            code: 'UNSUPPORTED_ASSET_KIND',
          },
        );
      }
      verifyMacOsStagedZipArchive(
        stagedFilePath,
        targetVersion,
        asset,
        this.requireSignedBundle,
        this.updatesDir,
        this.options.appBundlePath ? basename(this.options.appBundlePath) : undefined,
      );
    } else if (this.platform === 'win32') {
      await this.verifyWindowsAuthenticodeSignature(stagedFilePath, asset, signal);
    }
  }

  async checkForUpdates(): Promise<DesktopUpdateStateDto> {
    if (
      this.installInProgress ||
      this.state.status === 'downloading' ||
      this.state.status === 'canceling' ||
      this.state.status === 'verifying' ||
      this.state.status === 'installing'
    ) {
      return this.getState();
    }
    if (this.activeCheckPromise) return await this.activeCheckPromise;
    if (
      (!this.options.feedUrl && !this.options.loadManifestOverride) ||
      !this.options.trustAnchors ||
      this.options.trustAnchors.length === 0
    ) {
      return this.emit({
        status: 'error',
        checkedAt: new Date().toISOString(),
        errorCode: 'FEED_NOT_CONFIGURED',
        errorKind: 'environment',
        errorMessage:
          '当前版本尚未内置正式发布信任锚公钥，暂不支持在线自动检查；正式发布签名后自动启用。',
      });
    }

    const run = async (): Promise<DesktopUpdateStateDto> => {
      delete this.state.errorCode;
      delete this.state.errorKind;
      delete this.state.errorMessage;
      this.emit({ status: 'checking' });

      try {
        if (this.isPersistenceUncertain()) {
          throw Object.assign(
            new Error(
              '防重放序号落盘状态尚未确认，已暂停发布或使用更新候选，请检查目录写入权限后重试',
            ),
            { code: 'SEQUENCE_PERSISTENCE_UNCERTAIN' },
          );
        }
        let signed: SignedHostReleaseManifest;
        if (this.options.loadManifestOverride) {
          signed = await this.options.loadManifestOverride();
        } else {
          const rawBuf = await this.fetchHttpsBuffer(this.options.feedUrl!, MAX_MANIFEST_BYTES);
          try {
            signed = JSON.parse(rawBuf.toString('utf8')) as SignedHostReleaseManifest;
          } catch {
            throw new ReleaseManifestVerificationError(
              'INVALID_FORMAT',
              '发布清单 JSON 解析失败，已拒绝加载',
            );
          }
        }

        const currentMinSec = this.getCurrentMinSecurityVersion();
        const verified = verifySignedReleaseManifest(signed, {
          trustAnchors: this.options.trustAnchors!,
          expectedChannel: this.options.channel,
          minAcceptedSequence: this.getCurrentMinSequence(),
          ...(currentMinSec ? { minSecurityVersion: currentMinSec } : {}),
          allowedHostnames: [...this.allowedHosts],
        });

        // If install confirmation began while check was in-flight, NEVER mutate the confirmed candidate!
        if (this.installInProgress) {
          return this.getState();
        }
        // Persist monotonic sequence AND persisted minSecurityVersion floors BEFORE publishing candidate!
        // Compare against the PERSISTED security floor (NOT running appVersion) so a legacy store with
        // no saved minSecurityVersion ALWAYS persists the verified floor even at the same sequence!
        const currentPersistedMinSec = this.getCurrentPersistedMinSecurityVersion();
        const persistedSecAdvanced =
          !currentPersistedMinSec ||
          compareSemver(verified.minSecurityVersion, currentPersistedMinSec) > 0;
        if (verified.sequence > this.localMinSequence || persistedSecAdvanced) {
          this.options.onSequenceAdvanced?.(verified.sequence, verified.minSecurityVersion);
          if (verified.sequence > this.localMinSequence) {
            this.localMinSequence = verified.sequence;
          }
          if (persistedSecAdvanced) {
            this.localPersistedMinSecurityVersion = verified.minSecurityVersion;
          }
          if (
            !this.localMinSecurityVersion ||
            compareSemver(verified.minSecurityVersion, this.localMinSecurityVersion) > 0
          ) {
            this.localMinSecurityVersion = verified.minSecurityVersion;
          }
        }
        const checkedAt = new Date().toISOString();
        this.verifiedPayload = verified;
        this.verifiedKeyId = signed.keyId;
        this.verifiedAtIso = checkedAt;

        const releasePageUrl = buildTrustedReleasePageUrl(verified.tag);
        const cmp = compareSemver(verified.appVersion, this.options.currentVersion);
        if (cmp <= 0) {
          this.selectedAsset = null;
          this.manualFallbackAsset = null;
          this.stagedFilePath = null;
          delete this.state.available;
          delete this.state.progress;
          delete this.state.installBlockedReason;
          delete this.state.manualFallbackUrl;
          return this.emit({
            status: 'up_to_date',
            checkedAt,
            lastVerifiedAt: checkedAt,
            releasePageUrl,
            installReady: false,
            stagedFileVerified: false,
          });
        }

        const { asset, manualFallbackAsset } = selectAutoUpdateAsset(
          verified,
          this.platform,
          this.arch,
        );
        const preflight = this.inspectEnvironment();

        // Distinguish: unsupported platform vs manual-only (DMG-only or translocated/read-only) vs in-app
        if (!asset && !manualFallbackAsset) {
          this.selectedAsset = null;
          this.manualFallbackAsset = null;
          this.stagedFilePath = null;
          const available: DesktopUpdateAvailableDto = {
            version: verified.appVersion,
            tag: verified.tag,
            channel: verified.channel,
            sequence: verified.sequence,
            publishedAt: verified.publishedAt,
            expiresAt: verified.expiresAt,
            releaseNotes: verified.releaseNotes,
            deliveryMode: 'unsupported_platform',
            releasePageUrl,
          };
          return this.emit({
            status: 'available',
            checkedAt,
            lastVerifiedAt: checkedAt,
            available,
            releasePageUrl,
            installReady: false,
            stagedFileVerified: false,
            installBlockedReason: `已发布新版本 v${verified.appVersion}，但当前平台（${this.platform}/${this.arch}）暂无适用安装包，请前往发布页查看。`,
          });
        }

        if (!asset || !preflight.canInstallInPlace) {
          this.selectedAsset = null;
          this.manualFallbackAsset = manualFallbackAsset;
          this.stagedFilePath = null;
          const manualAsset = manualFallbackAsset ?? asset;
          const blockedReason = !preflight.canInstallInPlace
            ? (preflight.reason ?? '当前运行位置不支持应用内自动替换，请改用手动安装包。')
            : '该版本仅提供手动安装包（DMG），暂未提供应用内自动更新归档，请通过受信发布页手动安装。';
          const available: DesktopUpdateAvailableDto = {
            version: verified.appVersion,
            tag: verified.tag,
            channel: verified.channel,
            sequence: verified.sequence,
            publishedAt: verified.publishedAt,
            expiresAt: verified.expiresAt,
            releaseNotes: verified.releaseNotes,
            deliveryMode: 'manual_only',
            ...(manualAsset
              ? {
                  assetFilename: manualAsset.filename,
                  assetKind: manualAsset.kind,
                  assetSizeBytes: manualAsset.sizeBytes,
                  assetSha256: manualAsset.sha256,
                  manualFallbackUrl: manualAsset.url,
                }
              : {}),
            releasePageUrl,
          };
          return this.emit({
            status: 'available',
            checkedAt,
            lastVerifiedAt: checkedAt,
            available,
            releasePageUrl,
            ...(manualAsset ? { manualFallbackUrl: manualAsset.url } : {}),
            installReady: false,
            stagedFileVerified: false,
            installBlockedReason: blockedReason,
          });
        }

        this.selectedAsset = asset;
        this.manualFallbackAsset = manualFallbackAsset;
        const available: DesktopUpdateAvailableDto = {
          version: verified.appVersion,
          tag: verified.tag,
          channel: verified.channel,
          sequence: verified.sequence,
          publishedAt: verified.publishedAt,
          expiresAt: verified.expiresAt,
          releaseNotes: verified.releaseNotes,
          deliveryMode: 'in_app',
          assetFilename: asset.filename,
          assetKind: asset.kind,
          assetSizeBytes: asset.sizeBytes,
          assetSha256: asset.sha256,
          releasePageUrl,
          manualFallbackUrl: (manualFallbackAsset ?? asset).url,
          ...(asset.signatureIdentity ? { signedByIdentity: asset.signatureIdentity } : {}),
        };

        // Check if this exact verified artifact was already staged in isolated cache/ AND passes archive/signature validation
        if (!isSafeAssetArchiveFilename(asset.filename)) {
          throw Object.assign(new Error(`更新包文件名不合规：${asset.filename}`), {
            code: 'INVALID_ASSET_FILENAME',
          });
        }
        const existingStaged = join(this.cacheDir, asset.filename);
        const existingDigest =
          existsSync(existingStaged) && statSync(existingStaged).size === asset.sizeBytes
            ? sha256File(existingStaged)
            : null;
        if (existingDigest && existingDigest === asset.sha256.toLowerCase()) {
          try {
            await this.verifyStagedPackage(existingStaged, asset, verified.appVersion);
            this.assertCandidateNotExpired();
            this.stagedFilePath = existingStaged;
            delete this.state.installBlockedReason;
            return this.emit({
              status: 'downloaded',
              checkedAt,
              lastVerifiedAt: checkedAt,
              available,
              releasePageUrl,
              manualFallbackUrl: (manualFallbackAsset ?? asset).url,
              installReady: true,
              stagedFileVerified: true,
              stagedFileSha256: existingDigest,
            });
          } catch (reuseErr) {
            rmSync(existingStaged, { force: true });
            const rErr = reuseErr as Error & { code?: string };
            if (rErr.code && isTrustFailureCode(rErr.code)) {
              throw reuseErr;
            }
          }
        }

        delete this.state.progress;
        delete this.state.installBlockedReason;
        this.log(
          'info',
          'check',
          `发现已验签的新版本 v${verified.appVersion}（序号 #${verified.sequence}）`,
        );
        return this.emit({
          status: 'available',
          checkedAt,
          lastVerifiedAt: checkedAt,
          available,
          releasePageUrl,
          manualFallbackUrl: (manualFallbackAsset ?? asset).url,
          installReady: false,
          stagedFileVerified: false,
        });
      } catch (error) {
        const err = error as Error & { code?: string };
        const code =
          error instanceof ReleaseManifestVerificationError
            ? error.code
            : (err.code ?? 'UPDATE_CHECK_FAILED');
        const message = redactDiagnosticText(err.message || '检查更新失败，请稍后重试');
        const trustFailure = isTrustFailureCode(code);
        this.log('warn', 'check', `检查更新未通过（${code}）：${message}`);
        if (trustFailure) {
          // Trust/policy failure MUST invalidate cached candidates so stale/expired releases cannot be used!
          this.invalidateVerifiedCandidate();
        }
        return this.emit({
          status: 'error',
          checkedAt: new Date().toISOString(),
          installReady: false,
          stagedFileVerified: false,
          errorCode: code,
          errorKind: trustFailure ? 'trust' : 'transient',
          errorMessage: message,
        });
      }
    };

    this.activeCheckPromise = run().finally(() => {
      this.activeCheckPromise = null;
    });
    return await this.activeCheckPromise;
  }

  private assertCandidateNotExpired(): void {
    if (this.isPersistenceUncertain()) {
      throw Object.assign(
        new Error('防重放序号落盘状态尚未确认，已暂停下载与安装，请检查本机配置目录权限后重试'),
        { code: 'SEQUENCE_PERSISTENCE_UNCERTAIN' },
      );
    }
    if (!this.verifiedPayload) {
      throw Object.assign(new Error('尚未通过签名清单核验，请先重新检查更新'), {
        code: 'NO_UPDATE_AVAILABLE',
      });
    }
    if (Date.parse(this.verifiedPayload.expiresAt) <= Date.now()) {
      this.invalidateVerifiedCandidate();
      throw Object.assign(new Error('缓存的更新清单已过期，请重新检查更新获取最新签名清单'), {
        code: 'CANDIDATE_EXPIRED',
      });
    }
    if (this.verifiedPayload.sequence < this.getCurrentMinSequence()) {
      this.invalidateVerifiedCandidate();
      throw Object.assign(
        new Error('缓存的更新清单序号低于当前防重放下限，已自动作废，请重新检查更新'),
        {
          code: 'REPLAY_DOWNGRADE',
        },
      );
    }
  }

  private async streamDownloadFile(
    rawUrl: string,
    partPath: string,
    expectedBytes: number,
    signal: AbortSignal,
    redirectsLeft = MAX_REDIRECTS,
  ): Promise<{ bytesWritten: number; sha256: string }> {
    const parsed = this.assertTrustedHttpsUrl(rawUrl);
    return await new Promise((resolveStream, rejectStream) => {
      let settled = false;
      const done = (err?: Error, val?: { bytesWritten: number; sha256: string }) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (err) rejectStream(err);
        else resolveStream(val!);
      };

      const fileOut = createWriteStream(partPath, { mode: 0o600 });
      const hash = createHash('sha256');
      let written = 0;
      const startedAt = Date.now();
      let lastEmit = 0;
      let handedOff = false;
      let streamFailure: Error | null = null;

      const closeAndReject = (err: Error) => {
        if (handedOff) return;
        streamFailure ??= err;
        if (fileOut.closed) {
          done(streamFailure);
        } else {
          fileOut.once('close', () => done(streamFailure ?? err));
          fileOut.destroy();
        }
      };

      const onAbort = () => {
        if (handedOff) return;
        req.destroy();
        closeAndReject(Object.assign(new Error('用户已取消更新下载'), { code: 'ABORTED' }));
      };
      if (signal.aborted) {
        closeAndReject(Object.assign(new Error('用户已取消更新下载'), { code: 'ABORTED' }));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 443,
          path: parsed.pathname + parsed.search,
          method: 'GET',
          agent: false,
          rejectUnauthorized: true,
          ...(this.options.testCaCertPem ? { ca: this.options.testCaCertPem } : {}),
          headers: { Connection: 'close' },
          timeout: 30_000,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const locationHeader = res.headers.location;
          if (status >= 300 && status < 400 && locationHeader) {
            handedOff = true;
            res.resume();
            // Detach outer abort/error ownership BEFORE delegating to redirected inner stream so ONLY
            // the active file-writing stream settles the download promise after closing its own fd!
            signal.removeEventListener('abort', onAbort);
            fileOut.close(() => {
              try {
                if (existsSync(partPath)) rmSync(partPath, { force: true });
              } catch (cleanupErr) {
                done(
                  Object.assign(
                    new Error(
                      cleanupErr instanceof Error ? cleanupErr.message : '重定向前清理临时文件失败',
                    ),
                    { code: 'CLEANUP_FAILED' },
                  ),
                );
                return;
              }
              if (redirectsLeft <= 0) {
                done(
                  Object.assign(new Error('更新下载重定向次数过多'), {
                    code: 'TOO_MANY_REDIRECTS',
                  }),
                );
                return;
              }
              let nextUrl: string;
              try {
                nextUrl = new URL(locationHeader, parsed).toString();
              } catch {
                done(
                  Object.assign(new Error('更新下载重定向地址格式无效'), {
                    code: 'UNTRUSTED_UPDATE_URL',
                  }),
                );
                return;
              }
              void this.streamDownloadFile(
                nextUrl,
                partPath,
                expectedBytes,
                signal,
                redirectsLeft - 1,
              ).then(
                (v) => done(undefined, v),
                (e: Error) => done(e),
              );
            });
            return;
          }
          if (status !== 200) {
            res.resume();
            closeAndReject(
              Object.assign(new Error(`更新包下载返回异常状态 ${status}`), {
                code: `HTTP_${status}`,
              }),
            );
            return;
          }

          res.on('data', (chunk: Buffer) => {
            if (signal.aborted) return;
            written += chunk.length;
            if (written > expectedBytes) {
              req.destroy();
              closeAndReject(
                Object.assign(new Error('下载文件超出清单声明的大小，已中止并清理临时文件'), {
                  code: 'ASSET_SIZE_EXCEEDED',
                }),
              );
              return;
            }
            hash.update(chunk);
            fileOut.write(chunk);

            const now = Date.now();
            if (now - lastEmit >= 120 || written === expectedBytes) {
              lastEmit = now;
              const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
              this.emit({
                status: 'downloading',
                progress: {
                  percent:
                    expectedBytes > 0
                      ? Math.min(99, Math.round((written / expectedBytes) * 100))
                      : 0,
                  transferredBytes: written,
                  totalBytes: expectedBytes,
                  bytesPerSecond: Math.round(written / elapsedSec),
                },
              });
            }
          });

          res.on('end', () => {
            if (handedOff || signal.aborted) return;
            const digest = hash.digest('hex');
            const finishOnClose = () => {
              if (streamFailure) {
                done(streamFailure);
                return;
              }
              if (signal.aborted) {
                done(Object.assign(new Error('用户已取消更新下载'), { code: 'ABORTED' }));
                return;
              }
              done(undefined, { bytesWritten: written, sha256: digest });
            };
            if (fileOut.closed) {
              finishOnClose();
            } else {
              fileOut.once('close', finishOnClose);
              fileOut.end();
            }
          });
          res.on('error', (err) => closeAndReject(err));
        },
      );

      fileOut.on('error', (err) => {
        if (handedOff) return;
        req.destroy();
        closeAndReject(err);
      });
      req.on('timeout', () => {
        if (handedOff) return;
        req.destroy(Object.assign(new Error('下载更新包超时，请重试'), { code: 'ETIMEDOUT' }));
      });
      req.on('error', (err) => {
        if (handedOff || signal.aborted) return;
        const e = err as NodeJS.ErrnoException;
        closeAndReject(
          Object.assign(new Error(e.code === 'ETIMEDOUT' ? e.message : '下载连接中断，请重试'), {
            code: e.code ?? 'DOWNLOAD_NETWORK_ERROR',
          }),
        );
      });
      req.end();
    });
  }

  private removePartFileStrict(partPath: string): { removed: boolean; errorMessage?: string } {
    if (!existsSync(partPath)) return { removed: true };
    try {
      unlinkSync(partPath);
      if (existsSync(partPath)) {
        return { removed: false, errorMessage: '临时更新文件未能从磁盘删除，请检查目录权限。' };
      }
      return { removed: true };
    } catch (error) {
      return {
        removed: false,
        errorMessage: redactDiagnosticText(
          error instanceof Error ? error.message : '清理临时更新文件失败',
        ),
      };
    }
  }

  async downloadUpdate(): Promise<DesktopUpdateStateDto> {
    if (this.activeDownloadPromise) return await this.activeDownloadPromise;
    if (!this.selectedAsset || !this.verifiedPayload || !this.state.available) {
      const msg = '当前没有可应用内下载的新版本，请重新检查更新';
      this.emit({
        status: 'error',
        installReady: false,
        stagedFileVerified: false,
        errorCode: 'NO_UPDATE_AVAILABLE',
        errorKind: 'transient',
        errorMessage: msg,
      });
      throw Object.assign(new Error(msg), { code: 'NO_UPDATE_AVAILABLE' });
    }
    if (this.state.available.deliveryMode !== 'in_app') {
      throw Object.assign(
        new Error(
          this.state.installBlockedReason ??
            '当前运行环境不支持应用内下载替换，请前往发布页手动安装',
        ),
        { code: 'MANUAL_INSTALL_REQUIRED' },
      );
    }

    try {
      this.assertCandidateNotExpired();
    } catch (error) {
      const err = error as Error & { code?: string };
      return this.emit({
        status: 'error',
        installReady: false,
        stagedFileVerified: false,
        errorCode: err.code ?? 'CANDIDATE_EXPIRED',
        errorKind: 'trust',
        errorMessage: redactDiagnosticText(err.message),
      });
    }

    const asset = this.selectedAsset;
    const targetVersion = this.verifiedPayload.appVersion;
    const preflight = this.inspectEnvironment();
    if (!preflight.canInstallInPlace) {
      return this.emit({
        status: 'error',
        installReady: false,
        stagedFileVerified: false,
        errorCode: preflight.code ?? 'INSTALL_BLOCKED',
        errorKind: 'environment',
        errorMessage: preflight.reason ?? '当前运行位置不支持应用内更新，请前往发布页手动安装。',
        ...(preflight.reason ? { installBlockedReason: preflight.reason } : {}),
      });
    }

    // Dual-volume disk space preflight (evaluated independently so one volume probe error never skips the other)
    const getFreeBytes = this.options.getAvailableDiskBytes ?? defaultAvailableDiskBytes;
    const requiredDownloadBytes = Math.max(Math.ceil(asset.sizeBytes * 1.5), 50 * 1024 * 1024);
    try {
      const downloadFree = getFreeBytes(this.updatesDir);
      if (downloadFree < requiredDownloadBytes) {
        const neededMb = Math.ceil(requiredDownloadBytes / (1024 * 1024));
        return this.emit({
          status: 'error',
          errorCode: 'INSUFFICIENT_DISK_SPACE',
          errorKind: 'environment',
          errorMessage: `下载目录所在磁盘可用空间不足（至少需要 ${neededMb} MB），请清理空间后重试。`,
          manualFallbackUrl: (this.manualFallbackAsset ?? asset).url,
        });
      }
    } catch {
      this.log(
        'warn',
        'preflight',
        '无法读取下载缓存目录所在磁盘剩余空间，将继续由写入错误处理兜底',
      );
    }

    if (this.platform === 'darwin' && this.options.appBundlePath) {
      const targetDir = dirname(this.options.appBundlePath);
      const requiredTargetBytes = Math.max(Math.ceil(asset.sizeBytes * 3), 100 * 1024 * 1024);
      try {
        const targetFree = getFreeBytes(targetDir);
        if (targetFree < requiredTargetBytes) {
          const neededMb = Math.ceil(requiredTargetBytes / (1024 * 1024));
          return this.emit({
            status: 'error',
            errorCode: 'INSUFFICIENT_TARGET_DISK_SPACE',
            errorKind: 'environment',
            errorMessage: `应用安装目录所在磁盘可用空间不足（解包与回退备份至少需要 ${neededMb} MB），请清理空间后重试。`,
            manualFallbackUrl: (this.manualFallbackAsset ?? asset).url,
          });
        }
      } catch {
        this.log(
          'warn',
          'preflight',
          '无法读取应用安装目录所在磁盘剩余空间，请确保目标卷具备充足空间',
        );
      }
    }

    if (this.platform === 'win32') {
      const localAppDataDir = this.options.windowsLocalAppDataDir ?? process.env.LOCALAPPDATA;
      if (localAppDataDir) {
        const requiredTargetBytes = Math.max(Math.ceil(asset.sizeBytes * 2.5), 100 * 1024 * 1024);
        try {
          const targetFree = getFreeBytes(localAppDataDir);
          if (targetFree < requiredTargetBytes) {
            const neededMb = Math.ceil(requiredTargetBytes / (1024 * 1024));
            return this.emit({
              status: 'error',
              errorCode: 'INSUFFICIENT_TARGET_DISK_SPACE',
              errorKind: 'environment',
              errorMessage: `Windows 应用安装目录所在磁盘可用空间不足（至少需要 ${neededMb} MB），请清理空间后重试。`,
              manualFallbackUrl: (this.manualFallbackAsset ?? asset).url,
            });
          }
        } catch {
          this.log(
            'warn',
            'preflight',
            '无法读取 Windows 应用安装目标卷剩余空间，将继续由安装流程校验',
          );
        }
      }
    }

    if (!isSafeAssetArchiveFilename(asset.filename)) {
      return this.emit({
        status: 'error',
        installReady: false,
        stagedFileVerified: false,
        errorCode: 'INVALID_ASSET_FILENAME',
        errorKind: 'trust',
        errorMessage: `更新包文件名不合规，已拒绝下载：${asset.filename}`,
      });
    }
    ensurePrivateDirectory(this.cacheDir);
    const finalPath = join(this.cacheDir, asset.filename);
    const partPath = `${finalPath}.${randomUUID()}.part`;
    const abortController = new AbortController();
    this.downloadAbortController = abortController;
    this.activePartPath = partPath;

    const run = async (): Promise<DesktopUpdateStateDto> => {
      delete this.state.errorCode;
      delete this.state.errorKind;
      delete this.state.errorMessage;
      this.emit({
        status: 'downloading',
        progress: {
          percent: 0,
          transferredBytes: 0,
          totalBytes: asset.sizeBytes,
          bytesPerSecond: 0,
        },
      });

      try {
        const result = await this.streamDownloadFile(
          asset.url,
          partPath,
          asset.sizeBytes,
          abortController.signal,
        );

        this.emit({
          status: 'verifying',
          progress: {
            percent: 100,
            transferredBytes: result.bytesWritten,
            totalBytes: asset.sizeBytes,
            bytesPerSecond: 0,
          },
        });

        if (
          result.bytesWritten !== asset.sizeBytes ||
          result.sha256.toLowerCase() !== asset.sha256.toLowerCase()
        ) {
          this.removePartFileStrict(partPath);
          throw Object.assign(new Error('更新包 SHA-256 校验不匹配，已自动删除损坏文件'), {
            code: 'ASSET_INTEGRITY_MISMATCH',
          });
        }

        // Rename verified file atomically, then verify OS archive / Executable / Bundle ID / Version / Signature
        renameSync(partPath, finalPath);
        try {
          await this.verifyStagedPackage(finalPath, asset, targetVersion, abortController.signal);
          abortController.signal.throwIfAborted();
          // Re-verify candidate hasn't expired during download/verification
          this.assertCandidateNotExpired();
        } catch (verifyErr) {
          rmSync(finalPath, { force: true });
          throw verifyErr;
        }

        this.stagedFilePath = finalPath;
        this.log('info', 'download', `更新包 v${targetVersion} 下载、SHA-256 与应用包校验全部通过`);
        return this.emit({
          status: 'downloaded',
          installReady: true,
          stagedFileVerified: true,
          stagedFileSha256: result.sha256,
        });
      } catch (error) {
        const err = error as Error & { code?: string };
        const cleanup = this.removePartFileStrict(partPath);
        if (err.code === 'ABORTED') {
          delete this.state.progress;
          if (!cleanup.removed) {
            return this.emit({
              status: 'error',
              installReady: false,
              stagedFileVerified: false,
              errorCode: 'CLEANUP_FAILED',
              errorKind: 'environment',
              errorMessage: cleanup.errorMessage ?? '取消下载后清理临时文件失败',
            });
          }
          this.log('info', 'download', '用户已取消更新下载并确认清理临时文件');
          return this.emit({ status: 'available', installReady: false, stagedFileVerified: false });
        }

        const code = err.code ?? 'DOWNLOAD_FAILED';
        const message = redactDiagnosticText(err.message || '下载或校验更新包失败，请重试');
        const kind = isTrustFailureCode(code)
          ? 'trust'
          : code === 'ASSET_INTEGRITY_MISMATCH' ||
              code === 'ASSET_SIZE_EXCEEDED' ||
              code === 'INVALID_ARCHIVE' ||
              code === 'INVALID_APP_METADATA' ||
              code === 'MISSING_EXECUTABLE' ||
              code === 'BUNDLE_ID_MISMATCH' ||
              code === 'VERSION_MISMATCH' ||
              code === 'CODESIGN_INVALID' ||
              code === 'CODESIGN_IDENTITY_MISMATCH' ||
              code === 'AUTHENTICODE_INVALID' ||
              code === 'AUTHENTICODE_IDENTITY_MISMATCH' ||
              code === 'SIGNATURE_IDENTITY_REQUIRED'
            ? 'integrity'
            : 'transient';
        if (kind === 'trust') {
          // Trust failure during download/verify MUST invalidate cached candidates uniformly!
          this.invalidateVerifiedCandidate();
        }
        this.log('warn', 'download', `更新下载或校验失败（${code}）：${message}`);
        return this.emit({
          status: 'error',
          installReady: false,
          stagedFileVerified: false,
          errorCode: code,
          errorKind: kind,
          errorMessage: message,
          ...(kind !== 'trust'
            ? { manualFallbackUrl: (this.manualFallbackAsset ?? asset).url }
            : {}),
        });
      } finally {
        this.downloadAbortController = null;
        this.activePartPath = null;
      }
    };

    this.activeDownloadPromise = run().finally(() => {
      this.activeDownloadPromise = null;
    });
    return await this.activeDownloadPromise;
  }

  /**
   * Cancels an active download, awaits stream closure, and confirms the temporary .part file is deleted.
   */
  async cancelDownload(): Promise<DesktopUpdateStateDto> {
    if (!this.downloadAbortController || !this.activeDownloadPromise) {
      return this.getState();
    }
    const partToVerify = this.activePartPath;
    const pending = this.activeDownloadPromise;
    this.emit({ status: 'canceling' });
    this.downloadAbortController.abort(
      Object.assign(new Error('用户已取消更新下载'), { code: 'ABORTED' }),
    );
    const settledState = await pending;
    if (partToVerify && existsSync(partToVerify)) {
      const cleanup = this.removePartFileStrict(partToVerify);
      if (!cleanup.removed) {
        return this.emit({
          status: 'error',
          installReady: false,
          stagedFileVerified: false,
          errorCode: 'CLEANUP_FAILED',
          errorKind: 'environment',
          errorMessage: cleanup.errorMessage ?? '取消下载后临时文件仍残留，请检查权限',
        });
      }
    }
    return settledState;
  }

  async installDownloadedUpdate(): Promise<{ accepted: boolean; state: DesktopUpdateStateDto }> {
    if (this.installInProgress || this.activeCheckPromise || this.activeDownloadPromise) {
      throw Object.assign(new Error('当前存在进行中的检查、下载或安装操作，请稍候完成后重试'), {
        code: 'UPDATE_BUSY',
      });
    }
    if (
      this.state.status !== 'downloaded' ||
      !this.stagedFilePath ||
      !this.selectedAsset ||
      !this.state.available ||
      !this.verifiedPayload
    ) {
      throw Object.assign(new Error('尚未准备好可安装的已验签更新包'), {
        code: 'UPDATE_NOT_READY',
      });
    }

    // Serialize install confirmation synchronously BEFORE any await, and pin an immutable snapshot
    // of the confirmed payload, asset, and staged archive path so no concurrent check can mutate it!
    this.installInProgress = true;
    const pinnedPayload = this.verifiedPayload;
    const pinnedAsset = { ...this.selectedAsset };
    const pinnedStagedFilePath = this.stagedFilePath;
    const targetVersion = this.state.available.version;
    const fallbackUrl = this.state.available.manualFallbackUrl;
    let mutexHandle: Awaited<ReturnType<typeof acquireSwapMutexAsync>> = null;
    let acquiredInstallLock = false;
    let txWritten = false;
    const txId = randomUUID();
    const prevBackupPath =
      this.platform === 'darwin' && this.options.appBundlePath
        ? `${this.options.appBundlePath}.prev.${txId}`
        : undefined;
    const tx: DesktopUpdateTransactionRecord = {
      version: 1,
      transactionId: txId,
      stage: 'installer-launch-requested',
      fromVersion: this.options.currentVersion,
      targetVersion,
      assetFilename: pinnedAsset.filename,
      assetSha256: pinnedAsset.sha256,
      ...(prevBackupPath ? { prevBackupPath } : {}),
      ...(this.options.appBundlePath ? { expectedAppBundlePath: this.options.appBundlePath } : {}),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const swapLockFile = `${this.transactionPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
    const swapMutexFile = `${this.transactionPath}${SWAP_MUTEX_FILENAME_SUFFIX}`;
    const commitIncompleteMarker = `${this.transactionPath}.commit-incomplete`;
    const installLockToken = `install-${process.pid}-${randomUUID()}`;
    const releaseInstallLock = () => {
      if (acquiredInstallLock) {
        acquiredInstallLock = false;
        releaseAtomicSwapLock(swapLockFile, installLockToken);
      }
    };

    try {
      try {
        this.assertCandidateNotExpired();
      } catch (error) {
        const err = error as Error & { code?: string };
        const state = this.emit({
          status: 'error',
          installReady: false,
          stagedFileVerified: false,
          errorCode: err.code ?? 'CANDIDATE_EXPIRED',
          errorKind: 'trust',
          errorMessage: redactDiagnosticText(err.message),
        });
        return { accepted: false, state };
      }

      const preflight = this.inspectEnvironment();
      if (!preflight.canInstallInPlace) {
        const state = this.emit({
          status: 'error',
          installReady: false,
          errorCode: preflight.code ?? 'INSTALL_BLOCKED',
          errorKind: 'environment',
          errorMessage: preflight.reason ?? '当前运行路径不支持应用内替换，请改用手动安装包。',
          ...(preflight.reason ? { installBlockedReason: preflight.reason } : {}),
          ...(fallbackUrl ? { manualFallbackUrl: fallbackUrl } : {}),
        });
        return { accepted: false, state };
      }

      // Acquire OS kernel flock(2) mutex FIRST before inspecting existing tx/backups, revalidating archive,
      // acquiring swap-lock.json, or persisting the new transaction!
      mutexHandle = await acquireSwapMutexAsync(swapMutexFile);
      if (!mutexHandle) {
        const state = this.emit({
          status: 'error',
          installReady: false,
          errorCode: 'SWAP_IN_PROGRESS',
          errorKind: 'install',
          errorMessage: '已有更新换包或恢复流程正在运行，请稍候完成后再重试。',
          ...(fallbackUrl ? { manualFallbackUrl: fallbackUrl } : {}),
        });
        return { accepted: false, state };
      }

      // Under the swap mutex: refuse to overwrite ANY malformed, invalid-schema, pending,
      // OR unacknowledged terminal record (including unacknowledged outcome-unknown or failed)!
      if (existsSync(this.transactionPath)) {
        let unresolved = false;
        try {
          const rawExisting = JSON.parse(readFileSync(this.transactionPath, 'utf8')) as unknown;
          const validatedExisting = validatePersistedTransactionRecord(rawExisting);
          if (
            !validatedExisting.ok ||
            validatedExisting.tx.stage === 'installer-launch-requested' ||
            !validatedExisting.tx.noticeAcknowledgedAt
          ) {
            unresolved = true;
          }
        } catch {
          unresolved = true;
        }
        if (unresolved) {
          const prevNotice = this.state.reconciledNotice;
          const refreshedNotice: DesktopUpdateTransactionNoticeDto = {
            outcome: 'outcome-unknown',
            recoveryKind: prevNotice?.recoveryKind ?? 'interrupted-recovery',
            ...(prevNotice?.reasonCode ? { reasonCode: prevNotice.reasonCode } : {}),
            fromVersion: prevNotice?.fromVersion ?? this.options.currentVersion,
            targetVersion: prevNotice?.targetVersion ?? this.options.currentVersion,
            observedAt: new Date().toISOString(),
            message:
              prevNotice?.message ??
              `检测到未完成、未确认或格式异常的历史更新事务记录，已保留原记录拒绝覆盖；${this.formatRecoveryGuidance('一键修复')}`,
          };
          const state = this.emit({
            status: 'error',
            installReady: false,
            errorCode: 'SWAP_IN_PROGRESS',
            errorKind: 'install',
            errorMessage: `检测到未完成、未确认或格式异常的历史更新事务记录，已保留原记录拒绝覆盖；${this.formatRecoveryGuidance('一键修复')}`,
            reconciledNotice: refreshedNotice,
            ...(fallbackUrl ? { manualFallbackUrl: fallbackUrl } : {}),
          });
          return { accepted: false, state };
        }
      }

      // Re-verify pinned candidate expiry, sequence/security floor, AND staged archive integrity UNDER the swap mutex!
      const mutexMinSec = this.getCurrentMinSecurityVersion();
      if (
        Date.parse(pinnedPayload.expiresAt) <= Date.now() ||
        pinnedPayload.sequence < this.getCurrentMinSequence() ||
        (mutexMinSec && compareSemver(pinnedPayload.appVersion, mutexMinSec) < 0)
      ) {
        this.invalidateVerifiedCandidate();
        const state = this.emit({
          status: 'error',
          installReady: false,
          stagedFileVerified: false,
          errorCode: 'CANDIDATE_EXPIRED',
          errorKind: 'trust',
          errorMessage: '已下载更新对应的签名发布清单已过期或低于最新防重放序号，请重新检查更新',
        });
        return { accepted: false, state };
      }
      if (
        !existsSync(pinnedStagedFilePath) ||
        statSync(pinnedStagedFilePath).size !== pinnedAsset.sizeBytes ||
        sha256File(pinnedStagedFilePath) !== pinnedAsset.sha256.toLowerCase()
      ) {
        try {
          rmSync(pinnedStagedFilePath, { force: true });
        } catch {
          /* Best-effort cleanup of corrupted staged file. */
        }
        this.stagedFilePath = null;
        this.log(
          'warn',
          'install',
          `暂存更新包缺失或校验不一致，已清理损坏缓存以便重新下载（${pinnedAsset.filename}）`,
        );
        const state = this.emit({
          status: 'error',
          installReady: false,
          stagedFileVerified: false,
          errorCode: 'STAGED_FILE_MODIFIED',
          errorKind: 'integrity',
          errorMessage: '暂存的更新包已缺失或内容发生变化，已自动清理缓存，请重新下载校验。',
          ...(fallbackUrl ? { manualFallbackUrl: fallbackUrl } : {}),
        });
        return { accepted: false, state };
      }

      if (
        existsSync(commitIncompleteMarker) ||
        this.hasUnrecoveredPrevBackup(this.options.appBundlePath)
      ) {
        const refreshedNotice: DesktopUpdateTransactionNoticeDto = {
          outcome: 'outcome-unknown',
          recoveryKind: 'interrupted-recovery',
          reasonCode: existsSync(commitIncompleteMarker)
            ? 'COMMIT_INCOMPLETE'
            : 'UNRECOVERED_PREV_BACKUP',
          fromVersion: this.options.currentVersion,
          targetVersion: targetVersion,
          observedAt: new Date().toISOString(),
          message: `检测到未清理的历史更新备份或未完成落盘状态；${this.formatRecoveryGuidance('一键修复')}`,
        };
        const state = this.emit({
          status: 'error',
          installReady: false,
          errorCode: 'SWAP_IN_PROGRESS',
          errorKind: 'install',
          errorMessage: `检测到未清理的历史更新备份或未完成落盘状态；${this.formatRecoveryGuidance('一键修复')}`,
          reconciledNotice: refreshedNotice,
          ...(fallbackUrl ? { manualFallbackUrl: fallbackUrl } : {}),
        });
        return { accepted: false, state };
      }

      const stageRootPath =
        this.platform === 'darwin' && this.options.appBundlePath
          ? join(dirname(this.options.appBundlePath), `.agent-hub-update-${txId}`)
          : '';
      // Persist stageRootPath in swap-lock.json BEFORE mkdirSync(stageRoot) so an extraction crash is always recoverable!
      acquiredInstallLock = acquireAtomicSwapLock(swapLockFile, {
        pid: process.pid,
        lockToken: installLockToken,
        transactionId: tx.transactionId,
        phase: 'init',
        target: this.options.appBundlePath ?? '',
        prev: prevBackupPath ?? '',
        stage: stageRootPath,
        assetFilename: tx.assetFilename,
        createdAt: tx.createdAt,
      });
      if (!acquiredInstallLock) {
        const state = this.emit({
          status: 'error',
          installReady: false,
          errorCode: 'SWAP_IN_PROGRESS',
          errorKind: 'install',
          errorMessage: '已有更新换包事务正在执行或待恢复，请稍候或先完成恢复后再重试。',
          ...(fallbackUrl ? { manualFallbackUrl: fallbackUrl } : {}),
        });
        return { accepted: false, state };
      }

      writeAtomicPrivateFile(this.transactionPath, JSON.stringify(tx, null, 2) + '\n');
      txWritten = true;
      this.emit({ status: 'installing' });

      if (this.options.executeInstall) {
        this.assertCandidateNotExpired();
        releaseInstallLock();
        await this.options.executeInstall({
          platform: this.platform,
          stagedFilePath: pinnedStagedFilePath,
          asset: pinnedAsset,
          targetVersion,
          ...(this.options.appBundlePath ? { appBundlePath: this.options.appBundlePath } : {}),
          transactionPath: this.transactionPath,
          ...(prevBackupPath ? { prevBackupPath } : {}),
        });
      } else if (this.platform === 'darwin') {
        if (!this.options.appBundlePath || !existsSync(this.options.appBundlePath)) {
          throw Object.assign(
            new Error('未定位到可替换的 .app 应用包路径，请通过受信发布页手动安装。'),
            { code: 'APP_BUNDLE_NOT_FOUND' },
          );
        }
        // Keep swapLockFile held seamlessly across handoff — apply-swap.sh inherits ownership under kernel flock!
        await this.launchMacOsStagedSwap(
          pinnedStagedFilePath,
          this.options.appBundlePath,
          pinnedAsset,
          targetVersion,
          prevBackupPath!,
          tx.transactionId,
          swapLockFile,
          installLockToken,
        );
        acquiredInstallLock = false;
      } else if (this.platform === 'win32') {
        await this.verifyWindowsAuthenticodeSignature(pinnedStagedFilePath, pinnedAsset);
        // Final expiry check right after Authenticode verification before launching Setup.exe
        this.assertCandidateNotExpired();
        await this.launchWindowsInstallerConfirmed(pinnedStagedFilePath, tx.transactionId);
        releaseInstallLock();
      }
      this.log(
        'info',
        'install',
        `[tx=${tx.transactionId.slice(0, 8)}] 已确认更新安装进程启动，准备退出桌面窗口升级至 v${targetVersion}（独立 Host 保持运行）`,
      );
      this.options.requestAppQuit?.();
      return { accepted: true, state: this.getState() };
    } catch (error) {
      const err = error as Error & { code?: string };
      const code = err.code ?? 'INSTALL_LAUNCH_FAILED';
      const trustFailure = isTrustFailureCode(code);
      if (
        code === 'WIN_INSTALLER_CORRUPTED' ||
        code === 'AUTHENTICODE_INVALID' ||
        code === 'INVALID_ARCHIVE'
      ) {
        try {
          rmSync(pinnedStagedFilePath, { force: true });
        } catch {
          /* Best-effort cleanup of corrupted installer cache. */
        }
        this.stagedFilePath = null;
      }
      this.log(
        'warn',
        'install',
        `[tx=${tx.transactionId.slice(0, 8)}] 启动更新安装失败（${code}）：${err.message || '未知错误'}`,
      );
      if (txWritten) {
        try {
          writeAtomicPrivateFile(
            this.transactionPath,
            JSON.stringify(
              {
                ...tx,
                stage: 'failed',
                updatedAt: new Date().toISOString(),
                errorMessage: redactDiagnosticText(err.message),
              },
              null,
              2,
            ) + '\n',
          );
        } catch {
          /* Still release install lock since no bundle swap was launched. */
        }
      }
      releaseInstallLock();
      const state = this.emit({
        status: 'error',
        installReady: false,
        errorCode: code,
        errorKind: trustFailure ? 'trust' : 'install',
        errorMessage: redactDiagnosticText(err.message || '启动更新安装失败，原版本保持不变'),
        ...(!trustFailure && fallbackUrl ? { manualFallbackUrl: fallbackUrl } : {}),
      });
      return { accepted: false, state };
    } finally {
      mutexHandle?.release();
      this.installInProgress = false;
    }
  }

  private async launchWindowsInstallerConfirmed(
    setupExePath: string,
    transactionId?: string,
  ): Promise<void> {
    const txTag = transactionId ? `[tx=${transactionId.slice(0, 8)}] ` : '';
    const peCheck = inspectWindowsPeExecutable(setupExePath);
    if (!peCheck.ok) {
      throw Object.assign(
        new Error(
          `${txTag}Windows 更新安装器文件不完整或已损坏（${peCheck.reason ?? 'unknown'}），请重新下载更新`,
        ),
        { code: 'WIN_INSTALLER_CORRUPTED' },
      );
    }
    const observeMs = Math.max(
      0,
      this.options.windowsInstallerEarlyExitObserveMs ??
        DEFAULT_WIN_INSTALLER_EARLY_EXIT_OBSERVE_MS,
    );
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      let settled = false;
      let observeTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (observeTimer) {
          clearTimeout(observeTimer);
          observeTimer = null;
        }
        if (err) rejectSpawn(err);
        else resolveSpawn();
      };
      const child = spawn(setupExePath, [], {
        cwd: this.updatesDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.once('error', (err) => {
        const errCode = (err as NodeJS.ErrnoException).code ?? 'WIN_SPAWN_FAILED';
        const hint = classifyWindowsOsErrorHint(errCode);
        finish(
          Object.assign(
            new Error(
              `${txTag}无法启动 Windows 更新安装器（${errCode}${hint ? `：${hint}` : ''}）：${err.message}`,
            ),
            {
              code: errCode,
            },
          ),
        );
      });
      child.once('exit', (code, signal) => {
        if (settled) return;
        if (code === 0) {
          finish();
          return;
        }
        const detail = signal ? `信号 ${signal}` : `退出码 ${code ?? 'unknown'}`;
        finish(
          Object.assign(
            new Error(
              `${txTag}Windows 更新安装器启动后立即异常退出（${detail}），可能是安全软件拦截或权限不足，原版本保持不变`,
            ),
            { code: 'WIN_INSTALLER_EARLY_EXIT' },
          ),
        );
      });
      child.once('spawn', () => {
        if (observeMs === 0) {
          child.unref();
          finish();
          return;
        }
        observeTimer = setTimeout(() => {
          child.unref();
          finish();
        }, observeMs);
        observeTimer.unref();
      });
    });
  }

  /**
   * macOS same-volume staged extraction, Bundle ID / Executable / version / strict codesign verification,
   * and detached post-exit recoverable swap:
   * - Preserves .prev backup until the new version writes `"stage":"succeeded"` for this exact transactionId.
   * - Automatically rolls back .prev -> target if move fails, `open -n` fails, OR the new version fails to
   *   confirm readiness within the readiness timeout!
   */
  private async launchMacOsStagedSwap(
    zipPath: string,
    appBundlePath: string,
    asset: ReleaseManifestAsset,
    targetVersion: string,
    prevPath: string,
    transactionId: string,
    swapLockFile: string,
    installLockToken: string,
  ): Promise<void> {
    const parentDir = dirname(appBundlePath);
    const stageRoot = join(parentDir, `.agent-hub-update-${transactionId}`);
    mkdirSync(stageRoot, { recursive: true, mode: 0o700 });
    try {
      // Single-extract validation: extract ONCE into stageRoot and validate THAT exact bundle!
      execFileSync('/usr/bin/ditto', ['-x', '-k', zipPath, stageRoot], { timeout: 60_000 });
      const extractedApp = verifyExtractedMacOsAppBundle(
        stageRoot,
        targetVersion,
        asset,
        this.requireSignedBundle,
        basename(appBundlePath),
      );
      // Final expiry check right after ditto + signature verification before spawning swap helper
      this.assertCandidateNotExpired();

      const helperScript = join(stageRoot, 'apply-swap.sh');
      writeAtomicPrivateFile(helperScript, buildMacOsSwapHelperScript());
      chmodSync(helperScript, 0o700);
      // Atomically transition lock phase from init -> handoff with stageRoot recorded before spawning helper.
      writeAtomicPrivateFile(
        swapLockFile,
        JSON.stringify(
          {
            pid: process.pid,
            lockToken: installLockToken,
            transactionId,
            phase: 'handoff',
            target: appBundlePath,
            prev: prevPath,
            stage: stageRoot,
            assetFilename: basename(zipPath),
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ) + '\n',
      );
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        const child = spawn(
          '/bin/sh',
          [
            helperScript,
            String(process.pid),
            appBundlePath,
            extractedApp,
            prevPath,
            stageRoot,
            this.transactionPath,
            transactionId,
            'open',
            '300',
            targetVersion,
            zipPath,
          ],
          { cwd: this.updatesDir, detached: true, stdio: 'ignore' },
        );
        child.once('error', (err) => rejectSpawn(err));
        child.once('spawn', () => {
          child.unref();
          resolveSpawn();
        });
      });
    } catch (error) {
      rmSync(stageRoot, { recursive: true, force: true });
      throw error;
    }
  }

  async checkAndDownloadUpdate(): Promise<DesktopUpdateStateDto> {
    this.lastBackgroundCheckAt = Date.now();
    const state = await this.checkForUpdates();
    if (state.status === 'available' && state.available?.deliveryMode === 'in_app') {
      return await this.downloadUpdate();
    }
    return state;
  }

  resumeBackgroundChecks(): void {
    if (!this.state.feedConfigured || Date.now() - this.lastBackgroundCheckAt < 15 * 60_000) {
      return;
    }
    void this.checkAndDownloadUpdate().catch(() => {});
  }

  startBackgroundChecks(intervalMs = 6 * 60 * 60 * 1000, initialDelayMs = 0): void {
    this.stopBackgroundChecks();
    if (!this.state.feedConfigured) return;
    if (initialDelayMs <= 0) {
      void this.checkAndDownloadUpdate().catch(() => {});
    } else {
      this.initialTimer = setTimeout(() => {
        void this.checkAndDownloadUpdate().catch(() => {});
      }, initialDelayMs);
      this.initialTimer.unref();
    }
    this.backgroundTimer = setInterval(() => {
      void this.checkAndDownloadUpdate().catch(() => {});
    }, intervalMs);
    this.backgroundTimer.unref();
  }

  stopBackgroundChecks(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.backgroundTimer) {
      clearInterval(this.backgroundTimer);
      this.backgroundTimer = null;
    }
    if (this.reconcileFollowUpTimer) {
      clearTimeout(this.reconcileFollowUpTimer);
      this.reconcileFollowUpTimer = null;
    }
    this.cancelCleanupRetryTimer();
  }
}
