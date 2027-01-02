import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  HOST_LIFECYCLE_INTENT_VERSION,
  type HostLifecycleIntent,
  type HostLifecycleOperationKind,
  type HostLifecycleOperationReceipt,
  type HostServiceState,
} from '@codex-manage/protocol';

export const DEFAULT_MACOS_HOST_LABEL = 'com.codexmanage.host.desktop';
export const HOST_PROGRAM_CONFIRMATION_MS = 12_000;
export const WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS = 10_000;
export const DEFAULT_WINDOWS_HOST_TASK_NAME = 'CodexManage Host Agent';
export const HOST_INTENT_FILENAME = 'host-manager-intent-v1.json';
export const HOST_LOCK_FILENAME = 'lifecycle.lock';
export const HOST_OPERATIONS_DIRNAME = 'lifecycle-operations';
export const HOST_UPGRADE_TX_FILENAME = 'upgrade-transaction-v1.json';

/** Files that MUST NEVER be overwritten or restored during an upgrade rollback. */
export const PROTECTED_AUTHORITATIVE_STATE_FILES = new Set([
  'private-connections-v1.json',
  'access-grants-v1.json',
  'runtime.json',
  'access-token',
  'host-manager-intent-v1.json',
  'relay-config-v1.json',
  'scheduled-tasks-v1.json',
  'scheduled-task-runs-v1.json',
  'direct-discovery/cert.pem',
  'direct-discovery/key.pem',
]);

export interface HostAutostartPlan {
  mode: 'system-managed-autostart' | 'session-only' | 'stopped-autostart-suspended' | 'stopped';
  desiredListening: boolean;
  loginAutostartPreference: boolean;
  sessionRunning: boolean;
  nextLoginAutostart: boolean;
  installLoginRegistration: boolean;
  bootstrapPrivateSessionJob: boolean;
  windowsTriggers: {
    logonTrigger: boolean;
    periodicRecoveryTrigger: boolean;
    startWhenAvailable: boolean;
    taskFailureRestart: boolean;
    supervisorChildRecovery: boolean;
  };
}

/**
 * Pure 4-combination policy table matching docs/design/host-desktop-manager.md §6.2.
 */
export function resolveHostAutostartPlan(
  desiredListening: boolean,
  loginAutostartPreference: boolean,
): HostAutostartPlan {
  if (desiredListening && loginAutostartPreference) {
    return {
      mode: 'system-managed-autostart',
      desiredListening: true,
      loginAutostartPreference: true,
      sessionRunning: true,
      nextLoginAutostart: true,
      installLoginRegistration: true,
      bootstrapPrivateSessionJob: false,
      windowsTriggers: {
        logonTrigger: true,
        periodicRecoveryTrigger: true,
        startWhenAvailable: true,
        taskFailureRestart: true,
        supervisorChildRecovery: true,
      },
    };
  }
  if (desiredListening && !loginAutostartPreference) {
    return {
      mode: 'session-only',
      desiredListening: true,
      loginAutostartPreference: false,
      sessionRunning: true,
      nextLoginAutostart: false,
      installLoginRegistration: false,
      bootstrapPrivateSessionJob: true,
      windowsTriggers: {
        logonTrigger: false,
        periodicRecoveryTrigger: false,
        startWhenAvailable: false,
        taskFailureRestart: false,
        supervisorChildRecovery: true,
      },
    };
  }
  if (!desiredListening && loginAutostartPreference) {
    return {
      mode: 'stopped-autostart-suspended',
      desiredListening: false,
      loginAutostartPreference: true,
      sessionRunning: false,
      nextLoginAutostart: false,
      installLoginRegistration: false,
      bootstrapPrivateSessionJob: false,
      windowsTriggers: {
        logonTrigger: false,
        periodicRecoveryTrigger: false,
        startWhenAvailable: false,
        taskFailureRestart: false,
        supervisorChildRecovery: false,
      },
    };
  }
  return {
    mode: 'stopped',
    desiredListening: false,
    loginAutostartPreference: false,
    sessionRunning: false,
    nextLoginAutostart: false,
    installLoginRegistration: false,
    bootstrapPrivateSessionJob: false,
    windowsTriggers: {
      logonTrigger: false,
      periodicRecoveryTrigger: false,
      startWhenAvailable: false,
      taskFailureRestart: false,
      supervisorChildRecovery: false,
    },
  };
}

const protectedWindowsDirs = new Set<string>();

export function buildWindowsPrivateAclPowerShellScript(isDir: boolean): string {
  const secType = isDir
    ? '[Security.AccessControl.DirectorySecurity]'
    : '[Security.AccessControl.FileSecurity]';
  const ruleArgs = isDir
    ? ",'FullControl','ContainerInherit,ObjectInherit','None','Allow'"
    : ",'FullControl','Allow'";
  const expectContainer = isDir ? '$true' : '$false';
  return [
    "$ErrorActionPreference='Stop';Set-StrictMode -Version Latest",
    'Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1" -ErrorAction Stop',
    'Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Management/Microsoft.PowerShell.Management.psd1" -ErrorAction Stop',
    '$p=$env:AGENT_HUB_ACL_TARGET;if([string]::IsNullOrWhiteSpace($p)){throw "UNSAFE_PRIVATE_PATH"}',
    `$i=Get-Item -LiteralPath $p -Force;if($i.PSIsContainer -ne ${expectContainer} -or (([int]$i.Attributes -band [int][IO.FileAttributes]::ReparsePoint) -ne 0)){throw "UNSAFE_PRIVATE_PATH"}`,
    '$u=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$allowed=@($u,"S-1-5-18","S-1-5-32-544")',
    'function Assert-Dacl($raw,[bool]$needProtected,[bool]$allowInherited){',
    '$protected=(([int]$raw.ControlFlags -band [int][Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -ne 0)',
    'if($null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0 -or ($needProtected -and !$protected)){throw "UNSAFE_PRIVATE_PERMISSIONS"}',
    '$hasUser=$false;$full=$false;$removing=$false',
    'foreach($a in $raw.DiscretionaryAcl){',
    'if($a.AceType -ne "AccessAllowed"){throw "UNSAFE_PRIVATE_PERMISSIONS"}',
    '$isInherited=(([int]$a.AceFlags -band [int][Security.AccessControl.AceFlags]::Inherited) -ne 0)',
    '$effective=(([int]$a.AceFlags -band [int][Security.AccessControl.AceFlags]::InheritOnly) -eq 0)',
    'if($a.SecurityIdentifier.Value -notin $allowed){',
    'if(!($allowInherited -and $isInherited -and !$protected -and $effective -and $a.AccessMask -ne 0 -and (([int]$a.AccessMask -band (-bnot 0x1200A9)) -eq 0))){throw "UNSAFE_PRIVATE_PERMISSIONS"}',
    '$sandbox=[Security.Principal.NTAccount]::new([Environment]::MachineName,"CodexSandboxUsers").Translate([Security.Principal.SecurityIdentifier])',
    'if(!$sandbox.Equals($a.SecurityIdentifier)){throw "UNSAFE_PRIVATE_PERMISSIONS"};$removing=$true',
    '}',
    'if($a.SecurityIdentifier.Value -ceq $u -and $effective){',
    'if(($allowInherited -and (([int]$a.AccessMask -band 0x60000) -eq 0x60000)) -or (!$allowInherited -and $a.AccessMask -ne 0)){$hasUser=$true}',
    'if(([int]$a.AccessMask -band 0x1F01FF) -eq 0x1F01FF){$full=$true}',
    '}}',
    'if(!$hasUser -or ($removing -and !$full)){throw "UNSAFE_PRIVATE_PERMISSIONS"}}',
    '$before=[Security.AccessControl.RawSecurityDescriptor]::new((Get-Acl -LiteralPath $p).GetSecurityDescriptorBinaryForm(),0)',
    '$owner=$before.Owner.Value;if($owner -notin $allowed){throw "UNSAFE_PRIVATE_PERMISSIONS"}',
    'if($owner -cne $u){Assert-Dacl $before $false $true}',
    `$acl=${secType}::new();$acl.SetAccessRuleProtection($true,$false)`,
    `foreach($s in $allowed){$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($s)${ruleArgs}))}`,
    'Set-Acl -LiteralPath $p -AclObject $acl',
    '$after=[Security.AccessControl.RawSecurityDescriptor]::new((Get-Acl -LiteralPath $p).GetSecurityDescriptorBinaryForm(),0)',
    'if($after.Owner.Value -notin $allowed){throw "UNSAFE_PRIVATE_PERMISSIONS"};Assert-Dacl $after $true $false',
  ].join(';');
}

function buildWindowsPowerShell51Env(
  sourceEnv: NodeJS.ProcessEnv,
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const skip = new Set(['PSMODULEPATH', ...Object.keys(extra).map((k) => k.toUpperCase())]);
  const kept = Object.entries(sourceEnv).filter(
    ([k, v]) => v !== undefined && !skip.has(k.toUpperCase()),
  );
  return { ...Object.fromEntries(kept), ...extra };
}

function mayHitLegacyWindowsUtf8SliceBug(targetPath: string): boolean {
  const { resourcesPath, defaultApp } = process as NodeJS.Process & {
    resourcesPath?: string;
    defaultApp?: boolean;
  };
  if (resourcesPath && !defaultApp) return false;
  const check = (p: string) =>
    Buffer.from(p, 'utf8')
      .subarray(0, 8)
      .some((b) => b >= 0x80);
  return check(targetPath) || (!isAbsolute(targetPath) && check(resolve(targetPath)));
}

export function protectWindowsPrivateEntry(
  targetPath: string,
  isDir: boolean,
  options?: {
    createDir?: boolean;
    env?: NodeJS.ProcessEnv;
    platform?: string;
    resolveHelper?: () => string | undefined;
    runExecFileSync?: typeof execFileSync;
  },
): void {
  if ((options?.platform ?? process.platform) !== 'win32') return;
  const run = options?.runExecFileSync ?? execFileSync;
  const helper = options?.resolveHelper
    ? options.resolveHelper()
    : mayHitLegacyWindowsUtf8SliceBug(targetPath)
      ? undefined
      : resolveWindowsNativeTaskHelper();
  if (helper) {
    const action = isDir ? (options?.createDir ? 'create-directory' : 'protect') : 'protect-file';
    run(helper, [action, targetPath], {
      stdio: 'pipe',
      windowsHide: true,
      timeout: WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS,
    });
    return;
  }
  const sourceEnv = options?.env ?? process.env;
  const systemRoot = sourceEnv.SystemRoot ?? sourceEnv.SYSTEMROOT ?? 'C:\\Windows';
  const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Avoid inherited PowerShell 7 PSModulePath colliding with Windows PowerShell 5.1 modules.
  const env = buildWindowsPowerShell51Env(sourceEnv, { AGENT_HUB_ACL_TARGET: targetPath });
  run(
    ps,
    ['-NoProfile', '-NonInteractive', '-Command', buildWindowsPrivateAclPowerShellScript(isDir)],
    { stdio: 'pipe', windowsHide: true, timeout: WINDOWS_NATIVE_HELPER_PROTECT_TIMEOUT_MS, env },
  );
}

function assertNotSymlink(targetPath: string, expectDir?: boolean): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw e;
  }
  if (st.isSymbolicLink() || (expectDir !== undefined && st.isDirectory() !== expectDir))
    throw Object.assign(new Error(`UNSAFE_PRIVATE_PATH: ${targetPath}`), {
      code: 'UNSAFE_PRIVATE_PATH',
    });
}

type WinHelperExecOptions = {
  resolveHelper?: () => string | undefined;
  runExecFileSync?: typeof execFileSync;
};

export function ensurePrivateDirectory(
  dirPath: string,
  options?: WinHelperExecOptions & {
    platform?: string;
    protectWindowsPrivatePath?: (p: string, isDir: boolean) => void;
  },
): void {
  const platform = options?.platform ?? process.platform;
  assertNotSymlink(dirPath, true);
  const existed = existsSync(dirPath);
  const execOpts: WinHelperExecOptions = {
    ...(options?.resolveHelper ? { resolveHelper: options.resolveHelper } : {}),
    ...(options?.runExecFileSync ? { runExecFileSync: options.runExecFileSync } : {}),
  };
  if (
    platform === 'win32' &&
    !existed &&
    !options?.protectWindowsPrivatePath &&
    (options?.resolveHelper !== undefined || !mayHitLegacyWindowsUtf8SliceBug(dirPath))
  ) {
    const helper = (options?.resolveHelper ?? resolveWindowsNativeTaskHelper)();
    if (helper) {
      protectWindowsPrivateEntry(dirPath, true, {
        ...execOpts,
        createDir: true,
        platform,
        resolveHelper: () => helper,
      });
      assertNotSymlink(dirPath, true);
      protectedWindowsDirs.add(resolve(dirPath).toLowerCase());
      return;
    }
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  assertNotSymlink(dirPath, true);
  if (platform !== 'win32') {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      /* Existing directory permissions managed by owner. */
    }
    return;
  }
  const key = resolve(dirPath).toLowerCase();
  const useCache = !options?.protectWindowsPrivatePath;
  if (!existed) protectedWindowsDirs.delete(key);
  if (!useCache || !existed || !protectedWindowsDirs.has(key)) {
    (
      options?.protectWindowsPrivatePath ??
      ((p, d) => protectWindowsPrivateEntry(p, d, { ...execOpts, platform }))
    )(dirPath, true);
    if (useCache) protectedWindowsDirs.add(key);
  }
}

const WINDOWS_ATOMIC_RENAME_RETRY_DELAYS_MS = [30, 60, 120, 240, 480] as const;

function isTransientWindowsFileLockError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function sleepSyncBriefMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeAtomicPrivateFile(
  filePath: string,
  content: string | Buffer,
  options?: WinHelperExecOptions & {
    beforeRename?: (tempPath: string) => void;
    platform?: string;
    protectWindowsPrivatePath?: (targetPath: string, isDirectory: boolean) => void;
  },
): void {
  const platform = options?.platform ?? process.platform;
  const dir = dirname(filePath);
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  let cachedHelper: string | undefined | null = null;
  const resolveHelper =
    platform === 'win32' &&
    !options?.protectWindowsPrivatePath &&
    (options?.resolveHelper !== undefined ||
      (!mayHitLegacyWindowsUtf8SliceBug(dir) && !mayHitLegacyWindowsUtf8SliceBug(tmp)))
      ? () =>
          cachedHelper === null
            ? (cachedHelper = (options?.resolveHelper ?? resolveWindowsNativeTaskHelper)())
            : cachedHelper
      : undefined;
  const sharedOpts = {
    platform,
    ...(options?.protectWindowsPrivatePath
      ? { protectWindowsPrivatePath: options.protectWindowsPrivatePath }
      : {}),
    ...(resolveHelper ? { resolveHelper } : {}),
    ...(options?.runExecFileSync ? { runExecFileSync: options.runExecFileSync } : {}),
  };
  ensurePrivateDirectory(dir, sharedOpts);
  assertNotSymlink(filePath, false);
  const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  let created = false;
  try {
    // Create an empty temp file and lock down its DACL/mode BEFORE writing any private bytes.
    const initFd = openSync(tmp, 'wx', 0o600);
    created = true;
    closeSync(initFd);
    if (platform !== 'win32') {
      chmodSync(tmp, 0o600);
    } else {
      (
        options?.protectWindowsPrivatePath ??
        ((p, d) => protectWindowsPrivateEntry(p, d, sharedOpts))
      )(tmp, false);
    }
    const fd = openSync(tmp, 'r+');
    try {
      let offset = 0;
      while (offset < data.length) {
        offset += writeSync(fd, data, offset, data.length - offset);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    options?.beforeRename?.(tmp);
    // On Windows, AV scanners or search indexers may transiently lock the target/temp file during rename.
    // Apply bounded exponential backoff retries (<1s total) before surfacing the error.
    let attempt = 0;
    for (;;) {
      try {
        renameSync(tmp, filePath);
        break;
      } catch (renameErr) {
        const delayMs =
          platform === 'win32' ? WINDOWS_ATOMIC_RENAME_RETRY_DELAYS_MS[attempt] : undefined;
        if (delayMs === undefined || !isTransientWindowsFileLockError(renameErr)) {
          throw renameErr;
        }
        attempt += 1;
        sleepSyncBriefMs(delayMs);
      }
    }
  } catch (error) {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        /* Best-effort cleanup. */
      }
    }
    throw error;
  }
}

export function readHostLifecycleIntent(stateDir: string): HostLifecycleIntent | null {
  const filePath = join(stateDir, HOST_INTENT_FILENAME);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<HostLifecycleIntent>;
    if (
      raw.version !== HOST_LIFECYCLE_INTENT_VERSION ||
      typeof raw.desiredListening !== 'boolean' ||
      typeof raw.loginAutostartPreference !== 'boolean' ||
      typeof raw.updatedAt !== 'string' ||
      (raw.updatedBy !== 'desktop-manager' && raw.updatedBy !== 'cli')
    ) {
      return null;
    }
    return raw as HostLifecycleIntent;
  } catch {
    return null;
  }
}

export function writeHostLifecycleIntent(
  stateDir: string,
  intent: Omit<HostLifecycleIntent, 'version' | 'updatedAt'> & { updatedAt?: string },
): HostLifecycleIntent {
  const full: HostLifecycleIntent = {
    version: HOST_LIFECYCLE_INTENT_VERSION,
    desiredListening: intent.desiredListening,
    loginAutostartPreference: intent.loginAutostartPreference,
    updatedAt: intent.updatedAt ?? new Date().toISOString(),
    updatedBy: intent.updatedBy,
  };
  writeAtomicPrivateFile(
    join(stateDir, HOST_INTENT_FILENAME),
    JSON.stringify(full, null, 2) + '\n',
  );
  return full;
}

export interface LifecycleLockRecord {
  pid: number;
  operationId: string;
  acquiredAt: string;
  owner: string;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function acquireLifecycleLock(
  stateDir: string,
  operationId: string,
  owner = 'desktop-manager',
  staleAfterMs = 120_000,
): { release: () => void; record: LifecycleLockRecord } {
  ensurePrivateDirectory(stateDir);
  const lockPath = join(stateDir, HOST_LOCK_FILENAME);
  const record: LifecycleLockRecord = {
    pid: process.pid,
    operationId,
    acquiredAt: new Date().toISOString(),
    owner,
  };
  const attemptAcquire = () => {
    const fd = openSync(lockPath, 'wx', 0o600);
    try {
      writeSync(fd, JSON.stringify(record) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  try {
    attemptAcquire();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let existing: Partial<LifecycleLockRecord> | undefined;
    try {
      existing = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LifecycleLockRecord>;
    } catch {
      existing = undefined;
    }
    const existingPid = typeof existing?.pid === 'number' ? existing.pid : -1;
    const ageMs = existing?.acquiredAt ? Date.now() - Date.parse(existing.acquiredAt) : Infinity;
    const alive = isProcessAlive(existingPid);
    if (alive && ageMs < staleAfterMs) {
      throw Object.assign(
        new Error(
          `检测到另一写操作正在进行（PID ${existingPid}，操作 ${existing?.operationId ?? 'unknown'}）`,
        ),
        { code: 'LIFECYCLE_LOCK_BUSY', holder: existing },
      );
    }
    // Stale lock from dead process; atomically replace.
    rmSync(lockPath, { force: true });
    attemptAcquire();
  }
  let released = false;
  return {
    record,
    release: () => {
      if (released) return;
      released = true;
      try {
        const current = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<LifecycleLockRecord>;
        if (current.operationId === operationId && current.pid === process.pid) {
          unlinkSync(lockPath);
        }
      } catch {
        /* Lock already gone or replaced. */
      }
    },
  };
}

export function saveLifecycleOperation(
  stateDir: string,
  receipt: HostLifecycleOperationReceipt,
): HostLifecycleOperationReceipt {
  const opsDir = join(stateDir, HOST_OPERATIONS_DIRNAME);
  ensurePrivateDirectory(opsDir);
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(receipt.operationId)) {
    throw new Error('Invalid lifecycle operationId');
  }
  writeAtomicPrivateFile(
    join(opsDir, `${receipt.operationId}.json`),
    JSON.stringify(receipt, null, 2) + '\n',
  );
  return receipt;
}

export function readLifecycleOperation(
  stateDir: string,
  operationId: string,
): HostLifecycleOperationReceipt | null {
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(operationId)) return null;
  const filePath = join(stateDir, HOST_OPERATIONS_DIRNAME, `${operationId}.json`);
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as HostLifecycleOperationReceipt;
  } catch {
    return null;
  }
}

export function listLifecycleOperations(
  stateDir: string,
  limit = 20,
): HostLifecycleOperationReceipt[] {
  const opsDir = join(stateDir, HOST_OPERATIONS_DIRNAME);
  if (!existsSync(opsDir)) return [];
  const files = readdirSync(opsDir).filter((name) => name.endsWith('.json'));
  const receipts: HostLifecycleOperationReceipt[] = [];
  for (const file of files) {
    try {
      receipts.push(
        JSON.parse(readFileSync(join(opsDir, file), 'utf8')) as HostLifecycleOperationReceipt,
      );
    } catch {
      /* Ignore corrupted entry during listing; keep original file on disk. */
    }
  }
  return receipts
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Math.max(1, limit));
}

export function computeConfigDigest(paths: readonly string[]): string {
  const hash = createHash('sha256');
  for (const filePath of paths) {
    hash.update(filePath);
    hash.update('\0');
    if (existsSync(filePath)) {
      const stat = lstatSync(filePath);
      if (stat.isFile()) {
        hash.update(readFileSync(filePath));
      } else {
        hash.update('<non-file>');
      }
    } else {
      hash.update('<missing>');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

export interface HostInstallationSnapshot {
  platform: NodeJS.Platform;
  arch: string;
  stateDir: string;
  serviceLabel: string;
  state: HostServiceState;
  installed: boolean;
  running: boolean;
  pid: number | null;
  hostId: string | null;
  hostName: string;
  httpPort: number;
  discoveryPort: number | null;
  discoveryFingerprint: string | null;
  certificateStatus: 'valid' | 'missing' | 'incomplete';
  localAdminEndpoint: string | null;
  localAdminAvailable: boolean;
  loginAutostartRegistered: boolean;
  intent: HostLifecycleIntent;
  autostartPlan: HostAutostartPlan;
  programPath: string | null;
  nodePath: string | null;
  httpsEndpoints: string[];
  f74ResponsesProxy: {
    enabled: boolean;
    port: number | null;
  };
  readiness: {
    codexDesktop: { ready: boolean; detail: string };
    easyWork: {
      detected: boolean;
      lanListening?: boolean;
      endpoint?: string | null;
      detail: string;
    };
    antigravity: {
      installed?: boolean;
      configured: boolean;
      sidecarReady: boolean;
      detail: string;
    };
  };
  bonjourPhase: string | null;
  warnings: string[];
  checkedAt: string;
}

export interface LaunchctlExecutor {
  run: (args: readonly string[]) => string;
  plutilJson: (plistPath: string) => Record<string, unknown>;
}

const defaultLaunchctl: LaunchctlExecutor = {
  run: (args) =>
    execFileSync('/bin/launchctl', [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  plutilJson: (plistPath) =>
    JSON.parse(
      execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], {
        encoding: 'utf8',
      }),
    ) as Record<string, unknown>,
};

export interface WindowsScheduledTaskStatus {
  installed: boolean;
  running: boolean;
  enabled: boolean;
  pid?: number | null;
}

export interface InspectHostOptions {
  stateDir: string;
  serviceLabel?: string;
  loginAgentsDir?: string;
  platform?: NodeJS.Platform;
  launchctl?: LaunchctlExecutor;
  homeDir?: string;
  localAppDataDir?: string;
  windowsTaskName?: string;
  windowsTaskInspector?: (taskName: string) => WindowsScheduledTaskStatus;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function detectExistingWindowsHostStateDir(homeDir = homedir()): string | null {
  const baseDir = join(homeDir, '.config/agent-hub/windows-host-v1');
  const current = readJsonRecordSafe(join(baseDir, 'current.json'));
  if (current) {
    if (typeof current.state === 'string' && current.state.trim() && existsSync(current.state)) {
      return current.state;
    }
    const cfgPath =
      typeof current.configuration === 'string' && current.configuration.trim()
        ? current.configuration
        : typeof current.hostId === 'string' && current.hostId.trim()
          ? join(baseDir, 'instances', current.hostId, 'windows-host.json')
          : null;
    if (cfgPath) {
      const cfg = readJsonRecordSafe(cfgPath);
      const envObj =
        (cfg?.environment as Record<string, unknown> | undefined) ??
        (cfg?.env as Record<string, unknown> | undefined);
      if (
        typeof envObj?.HOST_AGENT_STATE_DIR === 'string' &&
        envObj.HOST_AGENT_STATE_DIR.trim() &&
        existsSync(envObj.HOST_AGENT_STATE_DIR)
      ) {
        return envObj.HOST_AGENT_STATE_DIR;
      }
    }
  }
  const instancesDir = join(baseDir, 'instances');
  if (existsSync(instancesDir)) {
    try {
      for (const entry of readdirSync(instancesDir)) {
        const cfg = readJsonRecordSafe(join(instancesDir, entry, 'windows-host.json'));
        const envObj =
          (cfg?.environment as Record<string, unknown> | undefined) ??
          (cfg?.env as Record<string, unknown> | undefined);
        if (
          typeof envObj?.HOST_AGENT_STATE_DIR === 'string' &&
          envObj.HOST_AGENT_STATE_DIR.trim() &&
          existsSync(envObj.HOST_AGENT_STATE_DIR)
        ) {
          return envObj.HOST_AGENT_STATE_DIR;
        }
      }
    } catch {
      /* Best-effort instance scan. */
    }
  }
  return null;
}

export function resolveDefaultHostStateDir(
  homeDir = homedir(),
  serviceLabel = DEFAULT_MACOS_HOST_LABEL,
): string {
  if (process.env.HOST_AGENT_STATE_DIR?.trim()) {
    return process.env.HOST_AGENT_STATE_DIR.trim();
  }
  if (process.platform === 'darwin') {
    const loginPlist = join(homeDir, 'Library/LaunchAgents', `${serviceLabel}.plist`);
    if (existsSync(loginPlist)) {
      try {
        const parsed = JSON.parse(
          execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', loginPlist], {
            encoding: 'utf8',
          }),
        ) as { EnvironmentVariables?: Record<string, string> };
        const dir = parsed.EnvironmentVariables?.HOST_AGENT_STATE_DIR;
        if (dir && existsSync(dir)) return dir;
      } catch {
        /* Fall back to default state path. */
      }
    }
  }
  if (process.platform === 'win32') {
    const winStateDir = detectExistingWindowsHostStateDir(homeDir);
    if (winStateDir) return winStateDir;
  }
  return join(homeDir, '.local/share/agent-hub/host-runtime');
}

export function parseWindowsSchtasksListOutput(out: string): {
  recognized: boolean;
  running: boolean;
  enabled: boolean;
} {
  // Match localized Status field line (note: zh-CN Windows schtasks translates "Status:" as "模式:")
  const statusLine = out.match(/^(?:Status|模式|状态|狀態|状態|상태|Statut|Estado)\s*:\s*(.+)$/im);
  const statusValue = statusLine?.[1]?.trim() ?? '';
  if (!statusValue) {
    return { recognized: false, running: false, enabled: true };
  }
  const running =
    /^(?:Running|正在运行|运行中|執行中|実行中|실행 중|Wird ausgeführt|En cours|En ejecución)$/i.test(
      statusValue,
    );
  const disabled =
    /^(?:Disabled|已禁用|已停用|無効|사용 안 함|Deaktiviert|Désactivé|Deshabilitado)$/i.test(
      statusValue,
    );
  const ready =
    /^(?:Ready|就绪|准备就绪|準備就緒|準備完了|준비|Bereit|Prêt|Listo|Queued|已排队|已排隊)$/i.test(
      statusValue,
    );
  return {
    recognized: running || disabled || ready,
    running,
    enabled: !disabled,
  };
}

function decodeWindowsCommandOutputCandidates(raw: Buffer): string[] {
  const candidates: string[] = [];
  const utf8 = raw.toString('utf8');
  if (!utf8.includes('\uFFFD')) {
    candidates.push(utf8);
  }
  for (const encoding of ['gb18030', 'big5', 'shift-jis', 'euc-kr']) {
    try {
      const decoded = new TextDecoder(encoding).decode(raw);
      if (decoded && !candidates.includes(decoded)) {
        candidates.push(decoded);
      }
    } catch {
      /* Ignore unsupported codec in minimal ICU builds. */
    }
  }
  if (!candidates.includes(utf8)) {
    candidates.push(utf8);
  }
  return candidates;
}

export function parseWindowsSchtasksListBuffer(raw: Buffer): {
  recognized: boolean;
  running: boolean;
  enabled: boolean;
} {
  for (const text of decodeWindowsCommandOutputCandidates(raw)) {
    const parsed = parseWindowsSchtasksListOutput(text);
    if (parsed.recognized) return parsed;
  }
  return { recognized: false, running: false, enabled: true };
}

function parseWindowsTaskXmlEnabled(xml: string): boolean | null {
  const settingsMatch = /<Settings\b[^>]*>([\s\S]*?)<\/Settings>/i.exec(xml);
  if (!settingsMatch) return null;
  const enabledMatch = /<Enabled>\s*(true|false)\s*<\/Enabled>/i.exec(settingsMatch[1] ?? '');
  if (!enabledMatch?.[1]) {
    return true;
  }
  return enabledMatch[1].toLowerCase() === 'true';
}

function parsePowerShellTaskJson(psOut: string): WindowsScheduledTaskStatus | null {
  const trimmed = psOut.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed) as {
    installed?: boolean;
    state?: number;
    enabled?: boolean;
  };
  if (!parsed.installed) {
    return { installed: false, running: false, enabled: false };
  }
  // Windows ScheduledTask State enum: 0=Unknown, 1=Disabled, 2=Queued, 3=Ready, 4=Running
  return {
    installed: true,
    running: parsed.state === 4,
    enabled: parsed.enabled !== false && parsed.state !== 1,
  };
}

function buildPowerShellTaskQueryArgs(taskName: string): string[] {
  const escaped = taskName.replaceAll("'", "''");
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$t = Get-ScheduledTask -TaskName '${escaped}' -ErrorAction SilentlyContinue; if ($null -eq $t) { '{"installed":false}' } else { @{ installed = $true; state = [int]$t.State; enabled = [bool]$t.Settings.Enabled } | ConvertTo-Json -Compress }`,
  ];
}

/**
 * Task Scheduler and Authenticode must never execute the private-state environment override.
 * Packaged Electron uses only its own resources, even when the helper is missing.
 */
export function resolveWindowsManagerHelper(
  nonPackagedDirs: readonly string[],
): string | undefined {
  const { resourcesPath, defaultApp } = process as NodeJS.Process & {
    resourcesPath?: string;
    defaultApp?: boolean;
  };
  const directories = [
    ...(resourcesPath ? [join(resourcesPath, 'windows-native')] : []),
    ...(!resourcesPath || defaultApp ? nonPackagedDirs : []),
  ];
  for (const dir of directories) {
    try {
      // lstat rejects redirected helper directories and executables (junctions/symlinks).
      if (!isAbsolute(dir) || !lstatSync(dir).isDirectory()) continue;
      const candidate = join(dir, 'agent-hub-win-helper.exe');
      if (lstatSync(candidate).isFile()) return candidate;
    } catch {
      // Missing or inaccessible. Callers retain their platform-specific fallbacks.
    }
  }
  return undefined;
}

function regularChain(root: string, segs: readonly string[]): string | null {
  let cur = root;
  for (const seg of [null, ...segs]) {
    if (seg !== null) cur = join(cur, seg);
    try {
      if (!isAbsolute(cur) || !lstatSync(cur).isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return cur;
}

function readRegularDigest(filePath: string, max: number) {
  try {
    const st = isAbsolute(filePath) ? lstatSync(filePath) : null;
    if (!st?.isFile() || st.size > max) return null;
    const buf = readFileSync(filePath);
    const json = (): Record<string, unknown> | null => {
      try {
        const v = JSON.parse(buf.toString('utf8'));
        return v && typeof v === 'object' && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    };
    return { buf, sha256: createHash('sha256').update(buf).digest('hex'), json };
  } catch {
    return null;
  }
}

export function isWindowsCompanionCliDir(moduleDir: string): boolean {
  return /[\\/]agent-hub[\\/]companion[\\/]cli$/i.test(moduleDir.replace(/[\\/]+$/, ''));
}

function resolveWindowsHostV1HelperDirs(homeDir: string): string[] {
  const base = regularChain(homeDir, ['.config', 'agent-hub', 'windows-host-v1']);
  const programs = base ? regularChain(base, ['programs']) : null;
  const cur = base ? readRegularDigest(join(base, 'current.json'), 4096)?.json() : null;
  const sha = typeof cur?.runtimeSha256 === 'string' ? cur.runtimeSha256 : '';
  const progDir = programs ? join(programs, sha) : '';
  const norm = (p: string) =>
    p
      .trim()
      .replace(/[\\/]+$/, '')
      .replace(/\\/g, '/')
      .toLowerCase();
  if (
    !programs ||
    cur?.format !== 'windows-host-regular-installation-v1' ||
    !/^[a-f0-9]{64}$/.test(sha) ||
    typeof cur.hostId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(cur.hostId) ||
    typeof cur.program !== 'string' ||
    norm(cur.program) !== norm(resolve(progDir))
  )
    return [];
  const binDir = regularChain(progDir, ['bin']);
  const mFile = binDir
    ? readRegularDigest(join(progDir, 'runtime-manifest.json'), 2_097_152)
    : null;
  const m = mFile?.sha256 === sha ? mFile.json() : null;
  const e = (m?.files as Record<string, { bytes?: unknown; sha256?: unknown }> | undefined)?.[
    'bin/agent-hub-win-helper.exe'
  ];
  const h = binDir ? readRegularDigest(join(binDir, 'agent-hub-win-helper.exe'), 67_108_864) : null;
  if (
    !binDir ||
    m?.format !== 'windows-host-regular-runtime-v1' ||
    typeof e?.bytes !== 'number' ||
    !Number.isSafeInteger(e.bytes) ||
    e.bytes <= 0 ||
    typeof e.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(e.sha256) ||
    !h ||
    h.buf.length !== e.bytes ||
    h.sha256 !== e.sha256
  )
    return [];
  return [binDir];
}

export function resolveWindowsNativeTaskHelper(options?: {
  moduleDir?: string;
  homeDir?: string;
}): string | undefined {
  const { resourcesPath, defaultApp } = process as NodeJS.Process & {
    resourcesPath?: string;
    defaultApp?: boolean;
  };
  if (resourcesPath && !defaultApp) return resolveWindowsManagerHelper([]);
  const moduleDir = resolve(options?.moduleDir ?? import.meta.dirname);
  const relativeBins = isWindowsCompanionCliDir(moduleDir)
    ? []
    : [join(moduleDir, '..', '..', '..', 'bin'), join(moduleDir, '..', '..', '..', '..', 'bin')];
  return resolveWindowsManagerHelper([
    ...relativeBins,
    ...resolveWindowsHostV1HelperDirs(options?.homeDir ?? homedir()),
  ]);
}

export function parseNativeWindowsTaskJson(raw: string): WindowsScheduledTaskStatus | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed) as {
    installed?: boolean;
    state?: number;
    enabled?: boolean;
    running?: boolean;
  };
  if (typeof parsed.installed !== 'boolean') return null;
  if (!parsed.installed) {
    return { installed: false, running: false, enabled: false };
  }
  const running = typeof parsed.running === 'boolean' ? parsed.running : parsed.state === 4;
  const enabled =
    typeof parsed.enabled === 'boolean' ? parsed.enabled && parsed.state !== 1 : parsed.state !== 1;
  return { installed: true, running, enabled };
}

function defaultWindowsTaskInspector(taskName: string): WindowsScheduledTaskStatus {
  // Fastest & locale-independent path (~5ms): direct Win32 Task Scheduler 2.0 COM via signed helper.
  const nativeHelper = resolveWindowsNativeTaskHelper();
  if (nativeHelper) {
    try {
      const out = execFileSync(nativeHelper, ['task-query', taskName], {
        encoding: 'utf8',
        timeout: 2_500,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const parsed = parseNativeWindowsTaskJson(out);
      if (parsed) return parsed;
    } catch {
      /* Fall through to schtasks.exe / PowerShell fallback when helper is unavailable. */
    }
  }
  // Fast path (~40-60ms): schtasks.exe avoids PowerShell's 3-4s startup/CIM overhead.
  try {
    const outBuf = execFileSync('schtasks.exe', ['/Query', '/TN', taskName, '/FO', 'LIST'], {
      timeout: 2_500,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const parsed = parseWindowsSchtasksListBuffer(outBuf);
    if (parsed.recognized) {
      return { installed: true, running: parsed.running, enabled: parsed.enabled };
    }
    try {
      const xml = execFileSync('schtasks.exe', ['/Query', '/TN', taskName, '/XML'], {
        encoding: 'utf8',
        timeout: 2_500,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const xmlEnabled = parseWindowsTaskXmlEnabled(xml);
      if (xmlEnabled !== null) {
        return { installed: true, running: false, enabled: xmlEnabled };
      }
    } catch {
      /* Fall through to PowerShell fallback below. */
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null };
    if (typeof err.status === 'number' && err.status !== 0) {
      return { installed: false, running: false, enabled: false };
    }
  }
  try {
    const psOut = execFileSync('powershell.exe', buildPowerShellTaskQueryArgs(taskName), {
      encoding: 'utf8',
      timeout: 4_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const parsed = parsePowerShellTaskJson(psOut);
    if (parsed) return parsed;
  } catch {
    /* PowerShell fallback unavailable. */
  }
  return { installed: false, running: false, enabled: false };
}

function execFileBufferAsync(
  file: string,
  args: readonly string[],
  timeout: number,
): Promise<Buffer> {
  return new Promise((resolveOut, rejectOut) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'buffer',
        timeout,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) rejectOut(err);
        else resolveOut(stdout);
      },
    );
  });
}

function execFileTextAsync(
  file: string,
  args: readonly string[],
  timeout: number,
): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) rejectOut(err);
        else resolveOut(stdout);
      },
    );
  });
}

export async function inspectWindowsScheduledTaskAsync(
  taskName: string,
): Promise<WindowsScheduledTaskStatus> {
  const nativeHelper = resolveWindowsNativeTaskHelper();
  if (nativeHelper) {
    try {
      const out = await execFileTextAsync(nativeHelper, ['task-query', taskName], 2_500);
      const parsed = parseNativeWindowsTaskJson(out);
      if (parsed) return parsed;
    } catch {
      /* Fall through to schtasks.exe / PowerShell fallback. */
    }
  }
  try {
    const outBuf = await execFileBufferAsync(
      'schtasks.exe',
      ['/Query', '/TN', taskName, '/FO', 'LIST'],
      2_500,
    );
    const parsed = parseWindowsSchtasksListBuffer(outBuf);
    if (parsed.recognized) {
      return { installed: true, running: parsed.running, enabled: parsed.enabled };
    }
    try {
      const xml = await execFileTextAsync(
        'schtasks.exe',
        ['/Query', '/TN', taskName, '/XML'],
        2_500,
      );
      const xmlEnabled = parseWindowsTaskXmlEnabled(xml);
      if (xmlEnabled !== null) {
        return { installed: true, running: false, enabled: xmlEnabled };
      }
    } catch {
      /* Fall through to PowerShell fallback. */
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { code?: string | number };
    if (typeof err.code === 'number' && err.code !== 0) {
      return { installed: false, running: false, enabled: false };
    }
  }
  try {
    const psOut = await execFileTextAsync(
      'powershell.exe',
      buildPowerShellTaskQueryArgs(taskName),
      4_000,
    );
    const parsed = parsePowerShellTaskJson(psOut);
    if (parsed) return parsed;
  } catch {
    /* PowerShell fallback unavailable. */
  }
  return { installed: false, running: false, enabled: false };
}

/**
 * Non-blocking host installation inspection for desktop/UI processes:
 * resolves Windows Scheduled Task status asynchronously so the Electron main thread never stalls.
 */
export async function inspectHostInstallationAsync(
  options: InspectHostOptions,
): Promise<HostInstallationSnapshot> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' && !options.windowsTaskInspector) {
    const taskName = options.windowsTaskName ?? DEFAULT_WINDOWS_HOST_TASK_NAME;
    const taskStatus = await inspectWindowsScheduledTaskAsync(taskName);
    return inspectHostInstallation({
      ...options,
      platform,
      windowsTaskInspector: () => taskStatus,
    });
  }
  return inspectHostInstallation(options);
}

function detectWindowsCodexInstalled(
  env: Record<string, string>,
  localAppDataDir: string,
): boolean {
  if (env.CODEX_EXECUTABLE && existsSync(env.CODEX_EXECUTABLE)) return true;
  if (localAppDataDir) {
    const directCandidates = [
      join(localAppDataDir, 'Programs', 'ChatGPT', 'ChatGPT.exe'),
      join(localAppDataDir, 'Programs', 'Codex', 'Codex.exe'),
      join(localAppDataDir, 'Microsoft', 'WindowsApps', 'codex.exe'),
    ];
    if (directCandidates.some((p) => existsSync(p))) return true;
    const packagesDir = join(localAppDataDir, 'Packages');
    if (existsSync(packagesDir)) {
      try {
        if (readdirSync(packagesDir).some((entry) => /^OpenAI\.Codex_/i.test(entry))) {
          return true;
        }
      } catch {
        /* Ignore unreadable Packages dir. */
      }
    }
  }
  return false;
}

export function inspectHostInstallation(options: InspectHostOptions): HostInstallationSnapshot {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const localAppDataDir = options.localAppDataDir ?? process.env.LOCALAPPDATA ?? '';
  const stateDir = resolve(options.stateDir);
  const serviceLabel = options.serviceLabel ?? DEFAULT_MACOS_HOST_LABEL;
  const loginAgentsDir = options.loginAgentsDir ?? join(homeDir, 'Library/LaunchAgents');
  const loginPlist = join(loginAgentsDir, `${serviceLabel}.plist`);
  const privatePlist = join(stateDir, 'host-agent.plist');
  const launchctl = options.launchctl ?? defaultLaunchctl;
  const warnings: string[] = [];

  let launchInstalled = false;
  let running = false;
  let pid: number | null = null;
  let env: Record<string, string> = {};
  let programArgs: string[] = [];
  let winLoginAutostartRegistered = false;
  let winFallbackHostId: string | null = null;

  if (platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const target = `gui/${uid}/${serviceLabel}`;
    try {
      const output = launchctl.run(['print', target]);
      launchInstalled = true;
      running = /state = running/.test(output);
      const pidMatch = output.match(/\bpid = (\d+)/);
      pid = pidMatch ? Number(pidMatch[1]) : null;
    } catch {
      launchInstalled = false;
      running = false;
      pid = null;
    }
    const readablePlist = existsSync(privatePlist)
      ? privatePlist
      : existsSync(loginPlist)
        ? loginPlist
        : null;
    if (readablePlist) {
      try {
        const parsed = launchctl.plutilJson(readablePlist);
        if (parsed.EnvironmentVariables && typeof parsed.EnvironmentVariables === 'object') {
          env = parsed.EnvironmentVariables as Record<string, string>;
        }
        if (Array.isArray(parsed.ProgramArguments)) {
          programArgs = parsed.ProgramArguments.map(String);
        }
      } catch {
        warnings.push('无法解析现有服务 plist 配置，请先核对文件权限与格式');
      }
    }
  } else if (platform === 'win32') {
    const windowsV1Base = join(homeDir, '.config/agent-hub/windows-host-v1');
    const current = readJsonRecordSafe(join(windowsV1Base, 'current.json'));
    const stateWinConfigPath = join(stateDir, 'windows-host.json');
    let instanceConfigPath: string | null = null;
    if (current) {
      if (typeof current.hostId === 'string' && current.hostId.trim()) {
        winFallbackHostId = current.hostId.trim();
      }
      if (typeof current.configuration === 'string' && current.configuration.trim()) {
        instanceConfigPath = current.configuration;
      } else if (winFallbackHostId) {
        instanceConfigPath = join(
          windowsV1Base,
          'instances',
          winFallbackHostId,
          'windows-host.json',
        );
      }
      if (typeof current.program === 'string' && current.program.trim()) {
        const nodeBin = join(current.program, 'bin', 'node.exe');
        const hostEntry = join(current.program, 'apps', 'host-agent', 'dist', 'runtime-entry.js');
        programArgs = [existsSync(nodeBin) ? nodeBin : process.execPath, hostEntry];
      }
    }

    const candidateConfigs = [
      ...(instanceConfigPath ? [instanceConfigPath] : []),
      stateWinConfigPath,
    ];
    for (const cfgPath of candidateConfigs) {
      if (!existsSync(cfgPath)) continue;
      const parsed = readJsonRecordSafe(cfgPath);
      if (!parsed) {
        warnings.push('无法解析 windows-host.json');
        continue;
      }
      const envObj =
        (parsed.environment as Record<string, unknown> | undefined) ??
        (parsed.env as Record<string, unknown> | undefined);
      if (envObj && typeof envObj === 'object') {
        for (const [k, v] of Object.entries(envObj)) {
          if (typeof v === 'string' && !(k in env)) env[k] = v;
        }
      }
      if (programArgs.length === 0 && typeof parsed.program === 'string' && parsed.program.trim()) {
        programArgs = [process.execPath, parsed.program];
      }
      if (pid === null && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
        pid = parsed.pid;
      }
      launchInstalled = true;
    }

    const taskName = options.windowsTaskName ?? DEFAULT_WINDOWS_HOST_TASK_NAME;
    const taskInspector = options.windowsTaskInspector ?? defaultWindowsTaskInspector;
    const taskStatus = taskInspector(taskName);
    if (taskStatus.installed) {
      launchInstalled = true;
      winLoginAutostartRegistered = taskStatus.enabled;
      if (taskStatus.running) running = true;
      if (typeof taskStatus.pid === 'number' && Number.isInteger(taskStatus.pid)) {
        pid = taskStatus.pid;
      }
    }
    if (!running && pid !== null && pid > 0) {
      try {
        process.kill(pid, 0);
        running = true;
      } catch {
        /* Recorded PID is not alive. */
      }
    }
  }

  let hostId: string | null = winFallbackHostId;
  const runtimeJsonPath = join(stateDir, 'runtime.json');
  if (existsSync(runtimeJsonPath)) {
    try {
      const rt = JSON.parse(readFileSync(runtimeJsonPath, 'utf8')) as { hostId?: string };
      if (typeof rt.hostId === 'string' && rt.hostId.length > 0) hostId = rt.hostId;
    } catch {
      warnings.push('runtime.json 损坏或无法读取');
    }
  }

  // TLS certificate inspection (detect incomplete identity!)
  const certPath =
    env.HOST_AGENT_DISCOVERY_TLS_CERT ?? join(stateDir, 'direct-discovery', 'cert.pem');
  const keyPath = env.HOST_AGENT_DISCOVERY_TLS_KEY ?? join(stateDir, 'direct-discovery', 'key.pem');
  const hasCert = existsSync(certPath);
  const hasKey = existsSync(keyPath);
  let certificateStatus: 'valid' | 'missing' | 'incomplete' = 'missing';
  let discoveryFingerprint: string | null = null;
  if (hasCert && hasKey) {
    try {
      const certPem = readFileSync(certPath);
      discoveryFingerprint = new X509Certificate(certPem).fingerprint256
        .replaceAll(':', '')
        .toLowerCase();
      certificateStatus = 'valid';
    } catch {
      certificateStatus = 'incomplete';
      warnings.push('局域网 TLS 证书解析失败，已停止自动覆盖以保留原身份');
    }
  } else if (hasCert !== hasKey) {
    certificateStatus = 'incomplete';
    warnings.push('检测到不完整的 TLS 证书/私钥对，须按原事务恢复，禁止静默轮换');
  }

  // Bonjour state inspection
  let bonjourPhase: string | null = null;
  let discoveryPort: number | null = env.HOST_AGENT_DISCOVERY_PORT
    ? Number(env.HOST_AGENT_DISCOVERY_PORT)
    : null;
  const bonjourPath = join(stateDir, 'direct-discovery', 'bonjour-state.json');
  if (existsSync(bonjourPath)) {
    try {
      const bs = JSON.parse(readFileSync(bonjourPath, 'utf8')) as {
        phase?: string;
        port?: number;
      };
      bonjourPhase = typeof bs.phase === 'string' ? bs.phase : null;
      if (typeof bs.port === 'number' && bs.port > 0) discoveryPort = bs.port;
    } catch {
      /* Optional diagnostic state. */
    }
  }

  const loginAutostartRegistered =
    platform === 'darwin'
      ? existsSync(loginPlist)
      : platform === 'win32'
        ? winLoginAutostartRegistered
        : false;
  const savedIntent = readHostLifecycleIntent(stateDir);
  const intent: HostLifecycleIntent = savedIntent ?? {
    version: HOST_LIFECYCLE_INTENT_VERSION,
    desiredListening: running || loginAutostartRegistered,
    loginAutostartPreference: loginAutostartRegistered,
    updatedAt: new Date().toISOString(),
    updatedBy: 'cli',
  };
  const autostartPlan = resolveHostAutostartPlan(
    intent.desiredListening,
    intent.loginAutostartPreference,
  );

  const directSock = join(stateDir, 'local-admin-v1.sock');
  const posixSock =
    Buffer.byteLength(directSock, 'utf8') < 100
      ? directSock
      : join(
          '/tmp',
          `ah-${typeof process.getuid === 'function' ? process.getuid() : 0}-${createHash('sha256').update(stateDir).digest('hex').slice(0, 16)}`,
          'a.sock',
        );
  const localAdminEndpoint =
    platform === 'win32'
      ? hostId
        ? `\\\\.\\pipe\\agent-hub-host-admin-${createHash('sha256').update(hostId).digest('hex').slice(0, 24)}`
        : null
      : posixSock;
  const localAdminAvailable =
    platform === 'win32'
      ? Boolean(localAdminEndpoint && running)
      : Boolean(localAdminEndpoint && existsSync(localAdminEndpoint));

  const installed = launchInstalled || existsSync(privatePlist) || existsSync(loginPlist);
  let state: HostServiceState;
  if (!installed) {
    state = 'uninstalled';
  } else if (certificateStatus === 'incomplete') {
    state = 'needs_attention';
  } else if (running) {
    state = 'listening';
  } else if (intent.desiredListening && !running) {
    state = 'needs_attention';
    warnings.push('监听意图为开启，但 Host 进程当前未运行');
  } else {
    state = 'stopped';
  }

  let httpsEndpoints: string[] = [];
  if (env.HOST_AGENT_HTTPS_ENDPOINTS) {
    try {
      const parsed = JSON.parse(env.HOST_AGENT_HTTPS_ENDPOINTS);
      if (Array.isArray(parsed))
        httpsEndpoints = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      /* Ignore invalid JSON env. */
    }
  }
  if (discoveryPort) {
    const lanUrls: string[] = [];
    const tailscaleUrls: string[] = [];
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const info of entries ?? []) {
        if (!info || info.internal || info.family !== 'IPv4') continue;
        const ip = info.address;
        const parts = ip.split('.').map(Number);
        if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) continue;
        const [a, b] = parts;
        const url = `https://${ip}:${discoveryPort}`;
        if (a === 100 && b! >= 64 && b! <= 127) {
          if (!tailscaleUrls.includes(url)) tailscaleUrls.push(url);
        } else if (a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168)) {
          if (!lanUrls.includes(url)) lanUrls.push(url);
        }
      }
    }
    for (const url of [...lanUrls, ...tailscaleUrls]) {
      if (!httpsEndpoints.includes(url)) httpsEndpoints.push(url);
    }
  }

  const httpPort = Number(env.HOST_AGENT_PORT ?? 8794) || 8794;
  const f74Enabled = env.HOST_RESPONSES_PROXY_ENABLED === '1';
  const f74Port = f74Enabled ? Number(env.HOST_RESPONSES_PROXY_PORT ?? 8797) || 8797 : null;

  // Readiness checks for Codex / EasyWork / Antigravity
  const codexBin =
    env.CODEX_EXECUTABLE ??
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
  const codexReady =
    platform === 'win32' ? detectWindowsCodexInstalled(env, localAppDataDir) : existsSync(codexBin);
  const easyWorkDetected =
    platform === 'darwin'
      ? existsSync('/Applications/EasyWork.app') ||
        existsSync(join(homeDir, 'Applications/EasyWork.app'))
      : platform === 'win32' && localAppDataDir
        ? existsSync(join(localAppDataDir, 'Programs', 'EasyWork', 'EasyWork.exe')) ||
          existsSync(join(localAppDataDir, 'EasyWork', 'EasyWork.exe'))
        : false;
  const defaultWinAgyV2Binding = join(
    homeDir,
    '.config/agent-hub/antigravity-machine-v2/antigravity-machine-v2.json',
  );
  const agyBindingPath =
    env.HOST_ANTIGRAVITY_BINDING_FILE ??
    [join(homeDir, '.config/agent-hub/antigravity-machine-v2.json'), defaultWinAgyV2Binding].find(
      (p) => existsSync(p),
    ) ??
    join(stateDir, 'antigravity-binding.json');
  const agyAppInstalled =
    platform === 'darwin'
      ? existsSync('/Applications/Antigravity.app') ||
        existsSync(join(homeDir, 'Applications/Antigravity.app')) ||
        existsSync(join(homeDir, '.gemini/antigravity/bin/agentapi'))
      : platform === 'win32'
        ? Boolean(
            (localAppDataDir &&
              (existsSync(join(localAppDataDir, 'Programs', 'antigravity', 'Antigravity.exe')) ||
                existsSync(join(localAppDataDir, 'Programs', 'Antigravity', 'Antigravity.exe')))) ||
            existsSync(join(homeDir, '.gemini/antigravity/bin/agentapi.bat')),
          )
        : existsSync(join(homeDir, '.gemini/antigravity/bin/agentapi'));

  let agySidecarRunning = false;
  let agyNeedsReopen = false;
  if (existsSync(agyBindingPath)) {
    try {
      const parsed = JSON.parse(readFileSync(agyBindingPath, 'utf8')) as { directory?: string };
      if (parsed.directory) {
        const hb = join(parsed.directory, 'heartbeat.json');
        if (existsSync(hb) && Date.now() - lstatSync(hb).mtimeMs < 10_000) {
          const live = readJsonRecordSafe(hb);
          const entry = programArgs[1];
          const managed = entry && existsSync(join(dirname(entry), 'manager-version.json'));
          agyNeedsReopen = Boolean(
            managed && live?.entryPath !== join(dirname(entry!), 'antigravity/sidecar-entry.js'),
          );
          agySidecarRunning = Boolean(live && !agyNeedsReopen);
        }
      }
    } catch {
      /* Ignore unreadable binding file. */
    }
  }
  const agyConfigured = existsSync(agyBindingPath) || agySidecarRunning;

  return {
    platform,
    arch: process.arch,
    stateDir,
    serviceLabel,
    state,
    installed,
    running,
    pid,
    hostId,
    hostName: env.HOST_AGENT_NAME ?? '本机 Host',
    httpPort,
    discoveryPort,
    discoveryFingerprint,
    certificateStatus,
    localAdminEndpoint,
    localAdminAvailable,
    loginAutostartRegistered,
    intent,
    autostartPlan,
    programPath: programArgs[1] ?? null,
    nodePath: programArgs[0] ?? null,
    httpsEndpoints,
    f74ResponsesProxy: {
      enabled: f74Enabled,
      port: f74Port,
    },
    readiness: {
      codexDesktop: {
        ready: codexReady,
        detail: codexReady ? '原桌面运行时与 Codex CLI 已就绪' : '未检测到 Codex CLI 可执行文件',
      },
      easyWork: {
        detected: easyWorkDetected,
        detail: easyWorkDetected
          ? '已检测到 EasyWork，可使用原生配对与授权入口'
          : '未检测到本机 EasyWork 安装',
      },
      antigravity: {
        installed: agyAppInstalled,
        configured: agyConfigured,
        sidecarReady: agySidecarRunning,
        detail: agyNeedsReopen
          ? 'Antigravity 仍在运行旧桥接程序，完成当前任务后请重启 Antigravity'
          : agySidecarRunning
            ? '检测到本机 Antigravity Sidecar 正在运行'
            : agyConfigured
              ? '已检测到绑定文件，等待 Antigravity 启动 Sidecar'
              : agyAppInstalled
                ? '已安装 Antigravity，可一键复制配置提示词交由 Agent 自动完成配置'
                : '未检测到 Antigravity 客户端，安装后可交由 Agent 一键配置',
      },
    },
    bonjourPhase,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}

export interface ApplyMacOsLifecycleOptions {
  stateDir: string;
  serviceLabel?: string;
  loginAgentsDir?: string;
  desiredListening: boolean;
  loginAutostartPreference: boolean;
  operationId?: string;
  updatedBy?: 'desktop-manager' | 'cli';
  plistContent?: string;
  /** A changed program requires launchd to reload the registration, even when already loaded. */
  reloadProgram?: boolean;
  expectedConfigDigest?: string;
  launchctl?: LaunchctlExecutor;
}

/**
 * Applies the exact 4-state macOS LaunchAgent matrix under an exclusive write lock,
 * checking config digest before/after mutation and persisting a queryable receipt.
 */
export function applyMacOsHostLifecycle(options: ApplyMacOsLifecycleOptions): {
  receipt: HostLifecycleOperationReceipt;
  plan: HostAutostartPlan;
  intent: HostLifecycleIntent;
} {
  const stateDir = resolve(options.stateDir);
  const serviceLabel = options.serviceLabel ?? DEFAULT_MACOS_HOST_LABEL;
  const loginAgentsDir = options.loginAgentsDir ?? join(homedir(), 'Library/LaunchAgents');
  const privatePlist = join(stateDir, 'host-agent.plist');
  const loginPlist = join(loginAgentsDir, `${serviceLabel}.plist`);
  const launchctl = options.launchctl ?? defaultLaunchctl;
  const operationId = options.operationId ?? randomUUID();
  const startedAt = new Date().toISOString();
  const kind: HostLifecycleOperationKind = options.desiredListening ? 'start' : 'stop';

  const lock = acquireLifecycleLock(stateDir, operationId, options.updatedBy ?? 'desktop-manager');
  const watchedPaths = [privatePlist, loginPlist];
  const beforeDigest = computeConfigDigest(watchedPaths);

  let receipt: HostLifecycleOperationReceipt = saveLifecycleOperation(stateDir, {
    version: 1,
    operationId,
    kind,
    state: 'running',
    startedAt,
    updatedAt: startedAt,
    beforeDigest,
    desiredListening: options.desiredListening,
    loginAutostartPreference: options.loginAutostartPreference,
  });

  try {
    if (options.expectedConfigDigest && options.expectedConfigDigest !== beforeDigest) {
      throw Object.assign(new Error('Host 服务配置已变化，请重新核对'), {
        code: 'LIFECYCLE_CONFLICT',
      });
    }
    const plan = resolveHostAutostartPlan(
      options.desiredListening,
      options.loginAutostartPreference,
    );

    if (options.plistContent) {
      writeAtomicPrivateFile(privatePlist, options.plistContent);
    }

    // Persist intent first so any crash or reboot obeys the user's explicit desire.
    const intent = writeHostLifecycleIntent(stateDir, {
      desiredListening: options.desiredListening,
      loginAutostartPreference: options.loginAutostartPreference,
      updatedBy: options.updatedBy ?? 'desktop-manager',
    });

    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const domain = `gui/${uid}`;
    const target = `${domain}/${serviceLabel}`;

    const isLoaded = () => {
      try {
        launchctl.run(['print', target]);
        return true;
      } catch {
        return false;
      }
    };

    const replacingJob = options.reloadProgram && isLoaded();
    if (replacingJob) {
      launchctl.run(['bootout', target]);
    }
    const bootstrap = (plist: string) => {
      launchctl.run(['enable', target]);
      if (replacingJob) {
        // launchd can still list the departing job after bootout returns.
        // An upgrade must actually bootstrap the replacement before confirming.
        const deadline = Date.now() + HOST_PROGRAM_CONFIRMATION_MS;
        const signal = new Int32Array(new SharedArrayBuffer(4));
        while (isLoaded()) {
          if (Date.now() >= deadline) throw new Error('HOST_BOOTOUT_NOT_CONFIRMED');
          Atomics.wait(signal, 0, 0, 50);
        }
      } else if (isLoaded()) return;
      launchctl.run(['bootstrap', domain, plist]);
    };
    if (!plan.sessionRunning) {
      // Stop: suppress autostart registration first, then bootout active job.
      if (existsSync(loginPlist)) {
        rmSync(loginPlist, { force: true });
      }
      if (isLoaded()) {
        try {
          launchctl.run(['bootout', target]);
        } catch {
          /* Job may already have exited during stop. */
        }
      }
    } else {
      if (!existsSync(privatePlist) && existsSync(loginPlist)) {
        writeAtomicPrivateFile(privatePlist, readFileSync(loginPlist));
      }
      if (!existsSync(privatePlist)) {
        throw Object.assign(
          new Error('缺少私有服务定义 host-agent.plist，请先完成首次安装或配置'),
          {
            code: 'MISSING_PRIVATE_PLIST',
          },
        );
      }
      const plistBytes = readFileSync(privatePlist);
      if (plan.installLoginRegistration) {
        ensurePrivateDirectory(loginAgentsDir);
        writeAtomicPrivateFile(loginPlist, plistBytes);
        bootstrap(loginPlist);
      } else {
        // Session-only mode: remove login plist, load private plist directly into gui/<uid>.
        if (existsSync(loginPlist)) {
          rmSync(loginPlist, { force: true });
        }
        bootstrap(privatePlist);
      }
    }

    const afterDigest = computeConfigDigest(watchedPaths);
    receipt = saveLifecycleOperation(stateDir, {
      ...receipt,
      state: 'confirmed',
      updatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      afterDigest,
    });

    return { receipt, plan, intent };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    saveLifecycleOperation(stateDir, {
      ...receipt,
      state: err.code === 'LIFECYCLE_CONFLICT' ? 'conflict' : 'failed',
      updatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      errorCode: err.code ?? 'LIFECYCLE_APPLY_FAILED',
      errorMessage: err.message,
    });
    throw error;
  } finally {
    lock.release();
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function resolveHostRuntimeBundleDir(
  options: {
    runtimeBundleSourceDir?: string;
    candidateSourceDirs?: readonly string[];
  } = {},
): string | null {
  const candidates: string[] = [];
  if (options.runtimeBundleSourceDir) candidates.push(options.runtimeBundleSourceDir);
  if (options.candidateSourceDirs) {
    for (const dir of options.candidateSourceDirs) {
      if (dir) candidates.push(dir);
    }
  }
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'host-runtime'));
  }
  for (const candidate of candidates) {
    const resolved = resolve(candidate);
    if (
      existsSync(join(resolved, 'host-runtime.tar.gz')) ||
      existsSync(join(resolved, 'dist', 'runtime-entry.js'))
    ) {
      return resolved;
    }
  }
  return null;
}

export function resolveNodeBinaryForHost(preferredNodePath?: string): string {
  const candidates = [
    preferredNodePath,
    '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    join(homedir(), '.local/bin/node'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const whichOut = execFileSync('/usr/bin/which', ['node'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (whichOut && existsSync(whichOut)) return whichOut;
  } catch {
    /* Fall through to process.execPath if running under plain Node. */
  }
  if (!process.versions.electron && existsSync(process.execPath)) {
    return process.execPath;
  }
  throw Object.assign(
    new Error('未在本机找到可用的 Node.js 运行时，请先安装 Node.js 或 Codex 桌面端'),
    { code: 'NODE_BINARY_NOT_FOUND' },
  );
}

export function buildMacOsHostPlist(options: {
  serviceLabel: string;
  nodePath: string;
  entryPath: string;
  workingDirectory: string;
  stateDir: string;
  hostName: string;
  httpPort?: number;
  hostRoot?: string;
  codexExecutable?: string;
  codexSharedServerUrl?: string;
  preparedBridgeConfig?: string;
  nativeSuggestionsConfig?: string;
  antigravityBindingFile?: string;
  homeDir?: string;
}): string {
  const home = options.homeDir ?? homedir();
  const env: Record<string, string> = {
    CODEX_RUNTIME_MODE: 'desktop-runtime',
    HOME: home,
    HOST_AGENT_HTTPS_ENDPOINTS: '[]',
    HOST_AGENT_NAME: options.hostName.trim() || hostname(),
    HOST_AGENT_PORT: String(options.httpPort ?? 8794),
    HOST_AGENT_ROOT: options.hostRoot ?? home,
    HOST_AGENT_STATE_DIR: options.stateDir,
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  };
  if (options.codexExecutable) {
    env.CODEX_EXECUTABLE = options.codexExecutable;
  }
  if (options.codexSharedServerUrl) {
    env.CODEX_SHARED_SERVER_URL = options.codexSharedServerUrl;
  }
  if (options.preparedBridgeConfig) {
    env.CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG = options.preparedBridgeConfig;
  }
  if (options.nativeSuggestionsConfig) {
    env.CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG = options.nativeSuggestionsConfig;
    env.CODEX_DESKTOP_SUGGESTION_OBSERVER = '1';
  }
  if (options.antigravityBindingFile) {
    env.HOST_ANTIGRAVITY_BINDING_FILE = options.antigravityBindingFile;
  }

  const envEntries = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([key, value]) =>
        `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`,
    )
    .join('\n');

  const logPath = join(options.stateDir, 'service.log');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(options.serviceLabel)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(options.nodePath)}</string>`,
    `    <string>${escapeXml(options.entryPath)}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(options.workingDirectory)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envEntries,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>5</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface InstallMacOsHostOptions {
  stateDir: string;
  serviceLabel?: string;
  loginAgentsDir?: string;
  hostName?: string;
  httpPort?: number;
  loginAutostartPreference: boolean;
  runtimeBundleSourceDir?: string;
  candidateSourceDirs?: readonly string[];
  /** Already checked and extracted by the signed Manager. */
  managedProgramDir?: string;
  nodePath?: string;
  homeDir?: string;
  operationId?: string;
  updatedBy?: 'desktop-manager' | 'cli';
  launchctl?: LaunchctlExecutor;
}

/**
 * Installs (or takes over) the macOS Host service cleanly:
 * - On takeover of an existing LaunchAgent plist, preserves the original plist, identity, certs & bindings.
 * - On fresh install (or reinstall after uninstall), copies the bundled standalone host-agent runtime
 *   into `<stateDir>/runtime-bundle`, generates `host-agent.plist`, and starts the LaunchAgent.
 */
export function installMacOsHostRuntime(options: InstallMacOsHostOptions): {
  action: 'takeover' | 'fresh-install';
  receipt: HostLifecycleOperationReceipt;
  plan: HostAutostartPlan;
  intent: HostLifecycleIntent;
} {
  const stateDir = resolve(options.stateDir);
  const serviceLabel = options.serviceLabel ?? DEFAULT_MACOS_HOST_LABEL;
  const loginAgentsDir = options.loginAgentsDir ?? join(homedir(), 'Library/LaunchAgents');
  const privatePlist = join(stateDir, 'host-agent.plist');
  const loginPlist = join(loginAgentsDir, `${serviceLabel}.plist`);
  const home = options.homeDir ?? homedir();

  ensurePrivateDirectory(stateDir);

  // Takeover path: existing plist already defines program & environment; preserve it intact.
  const existingPlistPath = existsSync(privatePlist)
    ? privatePlist
    : existsSync(loginPlist)
      ? loginPlist
      : null;

  let action: 'takeover' | 'fresh-install' = 'takeover';
  let plistContent: string | undefined;

  if (existingPlistPath) {
    plistContent = readFileSync(existingPlistPath, 'utf8');
  } else {
    action = 'fresh-install';
    const installedBundleDir = options.managedProgramDir ?? join(stateDir, 'runtime-bundle');
    if (options.managedProgramDir) {
      if (!existsSync(join(installedBundleDir, 'apps/host-agent/dist/runtime-entry.js')))
        throw new Error('Host 运行包不完整');
    } else {
      const bundleSource = resolveHostRuntimeBundleDir({
        ...(options.runtimeBundleSourceDir
          ? { runtimeBundleSourceDir: options.runtimeBundleSourceDir }
          : {}),
        ...(options.candidateSourceDirs
          ? { candidateSourceDirs: options.candidateSourceDirs }
          : {}),
      });
      if (!bundleSource) {
        throw Object.assign(
          new Error(
            '当前应用未包含内置 Host 运行包（host-runtime），请重新构建或安装完整版桌面应用',
          ),
          { code: 'HOST_RUNTIME_BUNDLE_MISSING' },
        );
      }

      const stageBundleDir = join(stateDir, `.runtime-bundle.stage-${randomUUID()}`);
      const backupBundleDir = join(stateDir, `.runtime-bundle.bak-${randomUUID()}`);
      try {
        const archivePath = join(bundleSource, 'host-runtime.tar.gz');
        if (existsSync(archivePath)) {
          mkdirSync(stageBundleDir, { recursive: true, mode: 0o700 });
          execFileSync('/usr/bin/tar', ['-xzf', archivePath, '-C', stageBundleDir], {
            stdio: 'pipe',
          });
        } else {
          cpSync(bundleSource, stageBundleDir, { recursive: true });
        }
        if (!existsSync(join(stageBundleDir, 'dist', 'runtime-entry.js'))) {
          throw Object.assign(new Error('Host 运行包缺少 dist/runtime-entry.js'), {
            code: 'HOST_RUNTIME_BUNDLE_INVALID',
          });
        }
        const hadExisting = existsSync(installedBundleDir);
        if (hadExisting) renameSync(installedBundleDir, backupBundleDir);
        try {
          renameSync(stageBundleDir, installedBundleDir);
        } catch (err) {
          if (hadExisting && existsSync(backupBundleDir) && !existsSync(installedBundleDir)) {
            renameSync(backupBundleDir, installedBundleDir);
          }
          throw err;
        }
        if (hadExisting && existsSync(backupBundleDir)) {
          rmSync(backupBundleDir, { recursive: true, force: true });
        }
      } finally {
        if (existsSync(stageBundleDir)) rmSync(stageBundleDir, { recursive: true, force: true });
      }
    }
    const nodePath = resolveNodeBinaryForHost(options.nodePath);
    let sharedServerUrl: string | undefined;
    let sharedCodexExecutable: string | undefined;
    let nativeSuggestionsConfig: string | undefined;
    const sharedEnvPath = join(home, '.config', 'agent-hub', 'shared-desktop', 'environment.json');
    if (existsSync(sharedEnvPath)) {
      try {
        const parsed = JSON.parse(readFileSync(sharedEnvPath, 'utf8')) as {
          url?: unknown;
          executable?: unknown;
          nativeSuggestionsConfig?: unknown;
        };
        if (typeof parsed.url === 'string' && /^ws:\/\/127\.0\.0\.1:\d+$/.test(parsed.url.trim())) {
          sharedServerUrl = parsed.url.trim();
        }
        if (typeof parsed.executable === 'string' && existsSync(parsed.executable)) {
          sharedCodexExecutable = parsed.executable;
        }
        if (
          typeof parsed.nativeSuggestionsConfig === 'string' &&
          existsSync(parsed.nativeSuggestionsConfig)
        ) {
          nativeSuggestionsConfig = parsed.nativeSuggestionsConfig;
        }
      } catch {
        /* Ignore unreadable shared-desktop environment metadata. */
      }
    }
    const codexCandidates = [
      sharedCodexExecutable,
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
      '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    ].filter((p): p is string => typeof p === 'string' && p.length > 0);
    const codexExecutable = codexCandidates.find((p) => existsSync(p));
    const agyBindingCandidate = join(home, '.config', 'agent-hub', 'antigravity-machine-v2.json');
    const antigravityBindingFile = existsSync(agyBindingCandidate)
      ? agyBindingCandidate
      : undefined;

    // Ensure runtime.json + prepared-bridge.json share the exact hostId so fresh installs
    // immediately enable desktop:creations, desktop:creations:projectless, and desktop:open.
    const runtimeJsonPath = join(stateDir, 'runtime.json');
    let hostId: string | null = null;
    if (existsSync(runtimeJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(runtimeJsonPath, 'utf8')) as { hostId?: unknown };
        if (typeof parsed.hostId === 'string' && parsed.hostId.trim().length > 0) {
          hostId = parsed.hostId.trim();
        }
      } catch {
        /* Fall back to generating fresh hostId if unreadable. */
      }
    }
    if (!hostId) {
      hostId = randomUUID();
      writeAtomicPrivateFile(
        runtimeJsonPath,
        JSON.stringify(
          {
            hostId,
            projects: [],
            threads: [],
            attachments: [],
            receipts: [],
            creations: {},
          },
          null,
          2,
        ) + '\n',
      );
    }

    const preparedBridgeConfigPath = join(stateDir, 'prepared-bridge.json');
    let needWriteBridge = true;
    if (existsSync(preparedBridgeConfigPath)) {
      try {
        const existingBridge = JSON.parse(readFileSync(preparedBridgeConfigPath, 'utf8')) as {
          hostId?: unknown;
        };
        if (existingBridge.hostId === hostId) {
          needWriteBridge = false;
        }
      } catch {
        needWriteBridge = true;
      }
    }
    if (needWriteBridge) {
      writeAtomicPrivateFile(preparedBridgeConfigPath, JSON.stringify({ hostId }, null, 2) + '\n');
    }

    plistContent = buildMacOsHostPlist({
      serviceLabel,
      nodePath,
      entryPath: join(
        installedBundleDir,
        options.managedProgramDir ? 'apps/host-agent/dist' : 'dist',
        'runtime-entry.js',
      ),
      workingDirectory: installedBundleDir,
      stateDir,
      hostName: options.hostName?.trim() || hostname().replace(/\.local$/i, '') || 'Mac Host',
      ...(options.httpPort ? { httpPort: options.httpPort } : {}),
      hostRoot: home,
      ...(codexExecutable ? { codexExecutable } : {}),
      ...(sharedServerUrl ? { codexSharedServerUrl: sharedServerUrl } : {}),
      preparedBridgeConfig: preparedBridgeConfigPath,
      ...(nativeSuggestionsConfig ? { nativeSuggestionsConfig } : {}),
      ...(antigravityBindingFile ? { antigravityBindingFile } : {}),
      homeDir: home,
    });
  }

  const applied = applyMacOsHostLifecycle({
    stateDir,
    serviceLabel,
    loginAgentsDir,
    desiredListening: true,
    loginAutostartPreference: options.loginAutostartPreference,
    ...(options.operationId ? { operationId: options.operationId } : {}),
    updatedBy: options.updatedBy ?? 'desktop-manager',
    ...(plistContent ? { plistContent } : {}),
    ...(options.launchctl ? { launchctl: options.launchctl } : {}),
  });

  const installReceipt: HostLifecycleOperationReceipt = {
    ...applied.receipt,
    kind: 'install',
  };
  saveLifecycleOperation(stateDir, installReceipt);

  return {
    action,
    receipt: installReceipt,
    plan: applied.plan,
    intent: applied.intent,
  };
}

export interface UninstallMacOsHostOptions {
  stateDir: string;
  serviceLabel?: string;
  loginAgentsDir?: string;
  purgeState: boolean;
  operationId?: string;
  updatedBy?: 'desktop-manager' | 'cli';
  launchctl?: LaunchctlExecutor;
}

/**
 * Cleanly uninstalls the macOS Host LaunchAgent:
 * - Boots out the active launchd job, removes login & private plists, removes the bundled runtime,
 *   and cleans stale local-admin sockets.
 * - When `purgeState` is true, also removes the entire `stateDir` so the host returns to a true blank state.
 * - When `purgeState` is false, preserves `runtime.json`, TLS certs, and device bindings for reinstall.
 */
export function uninstallMacOsHostLifecycle(options: UninstallMacOsHostOptions): {
  receipt: HostLifecycleOperationReceipt;
} {
  const stateDir = resolve(options.stateDir);
  const serviceLabel = options.serviceLabel ?? DEFAULT_MACOS_HOST_LABEL;
  const loginAgentsDir = options.loginAgentsDir ?? join(homedir(), 'Library/LaunchAgents');
  const privatePlist = join(stateDir, 'host-agent.plist');
  const loginPlist = join(loginAgentsDir, `${serviceLabel}.plist`);
  const runtimeBundleDir = join(stateDir, 'runtime-bundle');
  const launchctl = options.launchctl ?? defaultLaunchctl;
  const operationId = options.operationId ?? randomUUID();
  const startedAt = new Date().toISOString();

  ensurePrivateDirectory(stateDir);
  const lock = acquireLifecycleLock(stateDir, operationId, options.updatedBy ?? 'desktop-manager');
  const watchedPaths = [privatePlist, loginPlist];
  const beforeDigest = computeConfigDigest(watchedPaths);

  let receipt: HostLifecycleOperationReceipt = {
    version: 1,
    operationId,
    kind: 'uninstall',
    state: 'running',
    startedAt,
    updatedAt: startedAt,
    beforeDigest,
    desiredListening: false,
    loginAutostartPreference: false,
  };

  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const target = `gui/${uid}/${serviceLabel}`;

    if (existsSync(loginPlist)) {
      rmSync(loginPlist, { force: true });
    }
    try {
      launchctl.run(['bootout', target]);
    } catch {
      /* Job may already be unloaded. */
    }
    if (existsSync(privatePlist)) {
      rmSync(privatePlist, { force: true });
    }
    if (existsSync(runtimeBundleDir)) {
      rmSync(runtimeBundleDir, { recursive: true, force: true });
    }

    // Clean direct & hashed /tmp local-admin sockets if left behind
    const directSock = join(stateDir, 'local-admin-v1.sock');
    if (existsSync(directSock)) rmSync(directSock, { force: true });
    const tmpSockDir = join(
      '/tmp',
      `ah-${uid}-${createHash('sha256').update(stateDir).digest('hex').slice(0, 16)}`,
    );
    if (existsSync(tmpSockDir)) rmSync(tmpSockDir, { recursive: true, force: true });

    const afterDigest = computeConfigDigest(watchedPaths);
    receipt = {
      ...receipt,
      state: 'confirmed',
      updatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      afterDigest,
    };

    if (!options.purgeState) {
      writeHostLifecycleIntent(stateDir, {
        desiredListening: false,
        loginAutostartPreference: false,
        updatedBy: options.updatedBy ?? 'desktop-manager',
      });
      saveLifecycleOperation(stateDir, receipt);
    }
  } finally {
    lock.release();
  }

  if (options.purgeState && existsSync(stateDir)) {
    rmSync(stateDir, { recursive: true, force: true });
  }

  return { receipt };
}

export interface UpgradeTransactionRecord {
  version: 1;
  operationId: string;
  phase: 'staged' | 'switched' | 'confirmed' | 'rolled_back' | 'failed';
  startedAt: string;
  updatedAt: string;
  fromProgramPath: string;
  toProgramPath: string;
  managedConfigFiles: Array<{
    relativePath: string;
    previousContentBase64: string | null;
    previousDigest: string;
  }>;
  beforeConfigDigest: string;
  errorMessage?: string;
}

/**
 * Stages a Host upgrade transaction, recording ONLY managed program/config pointers
 * (explicitly refusing to snapshot or ever roll back authoritative security/business state files).
 */
export function stageHostUpgradeTransaction(options: {
  stateDir: string;
  operationId?: string;
  fromProgramPath: string;
  toProgramPath: string;
  managedRelativeFiles: readonly string[];
}): UpgradeTransactionRecord {
  const stateDir = resolve(options.stateDir);
  const operationId = options.operationId ?? randomUUID();

  for (const rel of options.managedRelativeFiles) {
    const normalized = rel.replaceAll('\\', '/').replace(/^\.\//, '');
    if (
      PROTECTED_AUTHORITATIVE_STATE_FILES.has(normalized) ||
      normalized.startsWith('private-connections') ||
      normalized.startsWith('access-grants') ||
      normalized.startsWith('lifecycle-operations') ||
      normalized.includes('..')
    ) {
      throw new Error(
        `Refusing to include authoritative state file in upgrade rollback set: ${rel}`,
      );
    }
  }

  const managedConfigFiles = options.managedRelativeFiles.map((relativePath) => {
    const abs = join(stateDir, relativePath);
    const exists = existsSync(abs);
    const bytes = exists ? readFileSync(abs) : null;
    return {
      relativePath,
      previousContentBase64: bytes ? bytes.toString('base64') : null,
      previousDigest: computeConfigDigest([abs]),
    };
  });

  const beforeConfigDigest = computeConfigDigest(
    options.managedRelativeFiles.map((rel) => join(stateDir, rel)),
  );

  const tx: UpgradeTransactionRecord = {
    version: 1,
    operationId,
    phase: 'staged',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    fromProgramPath: options.fromProgramPath,
    toProgramPath: options.toProgramPath,
    managedConfigFiles,
    beforeConfigDigest,
  };

  writeAtomicPrivateFile(
    join(stateDir, HOST_UPGRADE_TX_FILENAME),
    JSON.stringify(tx, null, 2) + '\n',
  );
  saveLifecycleOperation(stateDir, {
    version: 1,
    operationId,
    kind: 'upgrade',
    state: 'pending',
    startedAt: tx.startedAt,
    updatedAt: tx.updatedAt,
    beforeDigest: beforeConfigDigest,
  });
  return tx;
}

/**
 * Applies staged config updates under lock, verifying pre-switch digest to detect concurrent writers,
 * and rolling back ONLY the managed program/config files if switch verification fails.
 * Authoritative files (private-connections-v1.json, revocation tombstones, receipts) are NEVER touched.
 */
export function executeHostUpgradeWithSafeRollback(options: {
  stateDir: string;
  transaction: UpgradeTransactionRecord;
  applyManagedWrites: () => void;
  verifySwitchedHost: () => void;
}): {
  status: 'confirmed' | 'rolled_back';
  transaction: UpgradeTransactionRecord;
  error?: Error;
} {
  const stateDir = resolve(options.stateDir);
  const txPath = join(stateDir, HOST_UPGRADE_TX_FILENAME);
  const lock = acquireLifecycleLock(stateDir, options.transaction.operationId, 'desktop-manager');

  try {
    const currentDigest = computeConfigDigest(
      options.transaction.managedConfigFiles.map((entry) => join(stateDir, entry.relativePath)),
    );
    if (currentDigest !== options.transaction.beforeConfigDigest) {
      throw Object.assign(new Error('检测到并发配置修改，已保留原状态并中止切换'), {
        code: 'UPGRADE_CONCURRENT_CONFLICT',
      });
    }

    try {
      options.applyManagedWrites();
      const switched: UpgradeTransactionRecord = {
        ...options.transaction,
        phase: 'switched',
        updatedAt: new Date().toISOString(),
      };
      writeAtomicPrivateFile(txPath, JSON.stringify(switched, null, 2) + '\n');

      options.verifySwitchedHost();

      const confirmed: UpgradeTransactionRecord = {
        ...switched,
        phase: 'confirmed',
        updatedAt: new Date().toISOString(),
      };
      writeAtomicPrivateFile(txPath, JSON.stringify(confirmed, null, 2) + '\n');
      saveLifecycleOperation(stateDir, {
        version: 1,
        operationId: confirmed.operationId,
        kind: 'upgrade',
        state: 'confirmed',
        startedAt: confirmed.startedAt,
        updatedAt: confirmed.updatedAt,
        finishedAt: confirmed.updatedAt,
        beforeDigest: confirmed.beforeConfigDigest,
        afterDigest: computeConfigDigest(
          confirmed.managedConfigFiles.map((entry) => join(stateDir, entry.relativePath)),
        ),
      });
      return { status: 'confirmed', transaction: confirmed };
    } catch (switchError) {
      // Safe rollback: restore ONLY the transaction's managed program/config pointers.
      // Never touch private-connections-v1.json, revocation tombstones, drafts, or receipts!
      for (const entry of options.transaction.managedConfigFiles) {
        const normalized = entry.relativePath.replaceAll('\\', '/').replace(/^\.\//, '');
        if (PROTECTED_AUTHORITATIVE_STATE_FILES.has(normalized)) continue;
        const abs = join(stateDir, entry.relativePath);
        if (entry.previousContentBase64 === null) {
          if (existsSync(abs)) rmSync(abs, { force: true });
        } else {
          writeAtomicPrivateFile(abs, Buffer.from(entry.previousContentBase64, 'base64'));
        }
      }
      const err = switchError instanceof Error ? switchError : new Error(String(switchError));
      const rolledBack: UpgradeTransactionRecord = {
        ...options.transaction,
        phase: 'rolled_back',
        updatedAt: new Date().toISOString(),
        errorMessage: err.message,
      };
      writeAtomicPrivateFile(txPath, JSON.stringify(rolledBack, null, 2) + '\n');
      saveLifecycleOperation(stateDir, {
        version: 1,
        operationId: rolledBack.operationId,
        kind: 'rollback',
        state: 'confirmed',
        startedAt: rolledBack.startedAt,
        updatedAt: rolledBack.updatedAt,
        finishedAt: rolledBack.updatedAt,
        beforeDigest: rolledBack.beforeConfigDigest,
        afterDigest: computeConfigDigest(
          rolledBack.managedConfigFiles.map((entry) => join(stateDir, entry.relativePath)),
        ),
        errorMessage: err.message,
      });
      return { status: 'rolled_back', transaction: rolledBack, error: err };
    }
  } finally {
    lock.release();
  }
}
