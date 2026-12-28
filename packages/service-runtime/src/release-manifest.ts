import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { writeAtomicPrivateFile } from './host-lifecycle.js';

export const DESKTOP_UPDATE_TRANSACTION_FILENAME = 'desktop-update-transaction-v1.json';
export const DESKTOP_UPDATE_CACHE_DIRNAME = 'cache';
export const SWAP_LOCK_FILENAME_SUFFIX = '.swap-lock.json';
export const SWAP_MUTEX_FILENAME_SUFFIX = '.mutex';
export const VALID_DESKTOP_UPDATE_STAGES = new Set([
  'installer-launch-requested',
  'succeeded',
  'failed',
  'outcome-unknown',
]);

// Zero-wrapper kernel flock(2): clears FD_CLOEXEC and directly exec()s the worker so the worker PID
// itself owns the kernel lock FD for its entire lifetime (no intermediate wrapper process!).
// Binds AH_SWAP_MUTEX_PID=$$ so an inherited env var in any child process can NEVER bypass flock(2)!
const PERL_FLOCK_DIRECT_EXEC_SCRIPT = [
  'use strict;',
  'use warnings;',
  'use Fcntl qw(:flock F_SETFD);',
  '$^F = 1024;',
  'my $m = shift @ARGV;',
  'open(my $fh, "+>>", $m) or exit 2;',
  'flock($fh, LOCK_EX | LOCK_NB) or exit 75;',
  'fcntl($fh, F_SETFD, 0) or exit 3;',
  '$ENV{AH_SWAP_MUTEX_HELD} = $m;',
  '$ENV{AH_SWAP_MUTEX_PID} = $$;',
  'exec(@ARGV) or exit 127;',
].join(' ');

function isCurrentProcessHoldingMutex(mutexFile: string): boolean {
  return (
    process.env.AH_SWAP_MUTEX_HELD === mutexFile &&
    process.env.AH_SWAP_MUTEX_PID === String(process.pid)
  );
}

export function isSafeTransactionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && /^[a-zA-Z0-9._-]+$/.test(value);
}

/**
 * Lexically normalizes an absolute POSIX/macOS path or Windows drive path (including top-level
 * drive install dirs such as `D:\AgentHub`, while rejecting bare drive roots like `D:\`) without
 * dereferencing symlinks. Returns null if empty, non-absolute, contains NUL/CR/LF, or `..`.
 */
export function normalizeAbsoluteSafePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.includes('\0') || value.includes('\r') || value.includes('\n')) return null;
  if (value.startsWith('/')) {
    if (/(?:^|\/)\.\.(?:\/|$)/.test(value)) return null;
    let norm = value.replace(/\/+/g, '/').replace(/\/\.(?:\/|$)/g, '/');
    if (norm.length > 1) {
      norm = norm.replace(/\/+$/, '');
    }
    return norm.length > 0 ? norm : null;
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    const drive = value[0]!.toLowerCase();
    const restRaw = value.slice(2).replaceAll('\\', '/');
    if (restRaw.includes(':')) return null;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(restRaw)) return null;
    let rest = restRaw.replace(/\/+/g, '/').replace(/\/\.(?:\/|$)/g, '/');
    if (rest.length > 1) {
      rest = rest.replace(/\/+$/, '');
    }
    // Reject bare drive root (`c:/`) so drive roots can never be treated as an app directory.
    if (!rest || rest === '/') return null;
    return `${drive}:${rest}`;
  }
  return null;
}

export interface PersistedDesktopUpdateTransactionLike {
  version?: unknown;
  transactionId?: unknown;
  stage?: unknown;
  fromVersion?: unknown;
  targetVersion?: unknown;
  assetFilename?: unknown;
  assetSha256?: unknown;
  prevBackupPath?: unknown;
  expectedAppBundlePath?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  noticeAcknowledgedAt?: unknown;
  errorMessage?: unknown;
}

const SEMVER_2_0_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const ISO_UTC_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

/**
 * Exact SemVer 2.0.0 BNF validator (no leading/trailing whitespace, no leading `v` prefix).
 * Shared across signed manifest verification, transaction schema validation, and recovery.
 */
export function isStrictSemver2(value: unknown): value is string {
  return typeof value === 'string' && SEMVER_2_0_RE.test(value);
}

/**
 * Validates an exact ISO-8601 UTC timestamp against the real Gregorian calendar
 * (rejects impossible months/days like 2026-13-01 or 2026-02-30 that JS Date.parse silently rolls over).
 */
export function isValidIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = ISO_UTC_TIMESTAMP_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59 || day < 1) {
    return false;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1]!;
}

/**
 * Single authoritative transaction schema validator shared across startup reconciliation,
 * both recovery entrypoints (Host CLI & Shell), and install confirmation preflight.
 * Strictly validates present acknowledgment, digest, SemVer, and path fields so malformed
 * records can never skip reconciliation or be silently overwritten.
 */
export function validatePersistedTransactionRecord(raw: unknown):
  | {
      ok: true;
      tx: {
        version: 1;
        transactionId: string;
        stage: 'installer-launch-requested' | 'succeeded' | 'failed' | 'outcome-unknown';
        fromVersion: string;
        targetVersion: string;
        assetFilename: string;
        assetSha256?: string;
        prevBackupPath?: string;
        expectedAppBundlePath?: string;
        createdAt?: string;
        updatedAt?: string;
        noticeAcknowledgedAt?: string;
        errorMessage?: string;
      };
    }
  | {
      ok: false;
      reason:
        | 'INVALID_TRANSACTION_IDENTITY'
        | 'INVALID_TRANSACTION_STAGE'
        | 'INVALID_ASSET_FILENAME'
        | 'BACKUP_PATH_UNVERIFIED'
        | 'TARGET_APP_MISMATCH';
    } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
  }
  const tx = raw as PersistedDesktopUpdateTransactionLike;
  if (tx.version !== 1 || !isSafeTransactionId(tx.transactionId)) {
    return { ok: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
  }
  if (typeof tx.stage !== 'string' || !VALID_DESKTOP_UPDATE_STAGES.has(tx.stage)) {
    return { ok: false, reason: 'INVALID_TRANSACTION_STAGE' };
  }
  if (
    typeof tx.fromVersion !== 'string' ||
    !SEMVER_2_0_RE.test(tx.fromVersion) ||
    typeof tx.targetVersion !== 'string' ||
    !SEMVER_2_0_RE.test(tx.targetVersion)
  ) {
    return { ok: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
  }
  if (!isSafeAssetArchiveFilename(tx.assetFilename)) {
    return { ok: false, reason: 'INVALID_ASSET_FILENAME' };
  }
  if (tx.noticeAcknowledgedAt !== undefined) {
    if (!isValidIsoUtcTimestamp(tx.noticeAcknowledgedAt)) {
      return { ok: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
    }
  }
  if (tx.assetSha256 !== undefined) {
    if (typeof tx.assetSha256 !== 'string' || !SHA256_HEX_RE.test(tx.assetSha256)) {
      return { ok: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
    }
  }
  let normExpectedApp: string | null = null;
  if (tx.expectedAppBundlePath !== undefined) {
    normExpectedApp = normalizeAbsoluteSafePath(tx.expectedAppBundlePath);
    if (!normExpectedApp || !normExpectedApp.endsWith('.app')) {
      return { ok: false, reason: 'TARGET_APP_MISMATCH' };
    }
  }
  if (tx.prevBackupPath !== undefined) {
    const normPrev = normalizeAbsoluteSafePath(tx.prevBackupPath);
    if (
      !normExpectedApp ||
      !normPrev ||
      normPrev !== normalizeAbsoluteSafePath(`${normExpectedApp}.prev.${tx.transactionId}`)
    ) {
      return { ok: false, reason: 'BACKUP_PATH_UNVERIFIED' };
    }
  }
  return {
    ok: true,
    tx: tx as {
      version: 1;
      transactionId: string;
      stage: 'installer-launch-requested' | 'succeeded' | 'failed' | 'outcome-unknown';
      fromVersion: string;
      targetVersion: string;
      assetFilename: string;
      assetSha256?: string;
      prevBackupPath?: string;
      expectedAppBundlePath?: string;
      createdAt?: string;
      updatedAt?: string;
      noticeAcknowledgedAt?: string;
      errorMessage?: string;
    },
  };
}

function readMacOsBundleShortVersion(appBundlePath: string): string | null {
  const plistPath = join(appBundlePath, 'Contents', 'Info.plist');
  if (!existsSync(plistPath)) return null;
  try {
    const out = execFileSync(
      '/usr/bin/plutil',
      ['-extract', 'CFBundleShortVersionString', 'raw', plistPath],
      { encoding: 'utf8', timeout: 5_000 },
    ).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function isSafeAssetArchiveFilename(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value === value.trim() &&
    !value.includes('..') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\n') &&
    !value.includes('\r') &&
    !value.includes('\0') &&
    basename(value) === value &&
    /^[A-Za-z0-9._ -]+\.(zip|dmg|exe)$/i.test(value)
  );
}

/**
 * Validates lock owner `target`, `prev`, and `stage` paths against `txId` and the persisted
 * transaction's `expectedAppBundlePath` / `prevBackupPath` BEFORE any `mv`, `kill`, or `rm`
 * across ALL recovery branches (`init`, `succeeded`, and non-`succeeded` rollback).
 */
function validateRecoveryBundlePaths(params: {
  txId: string;
  ownerTarget: string;
  ownerPrev: string;
  ownerStage: string;
  txExpectedAppBundlePath?: string;
  txPrevBackupPath?: string;
  requireExpectedTarget: boolean;
}): { ok: true } | { ok: false; reason: string } {
  if (!isSafeTransactionId(params.txId)) {
    return { ok: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
  }
  const normExpected = params.txExpectedAppBundlePath
    ? normalizeAbsoluteSafePath(params.txExpectedAppBundlePath)
    : null;
  const normOwnerTarget = params.ownerTarget ? normalizeAbsoluteSafePath(params.ownerTarget) : null;

  if (params.requireExpectedTarget) {
    if (!normExpected || !normExpected.endsWith('.app')) {
      return { ok: false, reason: 'TARGET_APP_MISMATCH' };
    }
    if (!normOwnerTarget || !normOwnerTarget.endsWith('.app') || normOwnerTarget !== normExpected) {
      return { ok: false, reason: 'TARGET_APP_MISMATCH' };
    }
  } else {
    if (params.ownerTarget && (!normOwnerTarget || !normOwnerTarget.endsWith('.app'))) {
      return { ok: false, reason: 'TARGET_APP_MISMATCH' };
    }
    if (params.txExpectedAppBundlePath) {
      if (!normExpected || !normExpected.endsWith('.app')) {
        return { ok: false, reason: 'TARGET_APP_MISMATCH' };
      }
      if (normOwnerTarget && normOwnerTarget !== normExpected) {
        return { ok: false, reason: 'TARGET_APP_MISMATCH' };
      }
    }
  }

  const anchorTarget = normExpected ?? normOwnerTarget;
  const expectedPrev = anchorTarget
    ? normalizeAbsoluteSafePath(`${anchorTarget}.prev.${params.txId}`)
    : null;
  const expectedStage = anchorTarget
    ? normalizeAbsoluteSafePath(join(dirname(anchorTarget), `.agent-hub-update-${params.txId}`))
    : null;

  if (params.ownerPrev) {
    const normOwnerPrev = normalizeAbsoluteSafePath(params.ownerPrev);
    if (!expectedPrev || !normOwnerPrev || normOwnerPrev !== expectedPrev) {
      return { ok: false, reason: 'BACKUP_PATH_UNVERIFIED' };
    }
  }
  if (params.txPrevBackupPath) {
    const normTxPrev = normalizeAbsoluteSafePath(params.txPrevBackupPath);
    if (!expectedPrev || !normTxPrev || normTxPrev !== expectedPrev) {
      return { ok: false, reason: 'BACKUP_PATH_UNVERIFIED' };
    }
  }
  if (params.ownerStage) {
    const normStage = normalizeAbsoluteSafePath(params.ownerStage);
    if (!expectedStage || !normStage || normStage !== expectedStage) {
      return { ok: false, reason: 'STAGE_PATH_UNVERIFIED' };
    }
  }
  return { ok: true };
}

/**
 * Strictly validates that cleanup paths in a `succeeded` transaction belong ONLY to this exact
 * transaction and target `.app` bundle (never a live `.app`, tx metadata, `recover-swap.sh`,
 * or independent Host data directory!).
 */
function resolveValidatedSucceededCleanupTargets(
  updatesDir: string,
  tx: {
    version?: number;
    transactionId?: string;
    expectedAppBundlePath?: string;
    prevBackupPath?: string;
    assetFilename?: string;
  },
  options?: {
    currentAppBundlePath?: string;
    ownerPrev?: string;
    ownerStage?: string;
    ownerAssetFilename?: string;
  },
): { ok: true; files: string[]; dirs: string[] } | { ok: false; reason: string } {
  if (tx.version !== 1 || !isSafeTransactionId(tx.transactionId)) {
    return { ok: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
  }
  const txId = tx.transactionId;
  const files: string[] = [];
  const dirs: string[] = [];

  const pushArchiveCandidates = (filename: string) => {
    const cachePath = join(updatesDir, DESKTOP_UPDATE_CACHE_DIRNAME, filename);
    const legacyPath = join(updatesDir, filename);
    if (!files.includes(cachePath)) files.push(cachePath);
    if (!files.includes(legacyPath)) files.push(legacyPath);
  };

  if (tx.assetFilename !== undefined) {
    if (!isSafeAssetArchiveFilename(tx.assetFilename)) {
      return { ok: false, reason: 'INVALID_ASSET_FILENAME' };
    }
    pushArchiveCandidates(tx.assetFilename);
  }
  if (options?.ownerAssetFilename) {
    if (!isSafeAssetArchiveFilename(options.ownerAssetFilename)) {
      return { ok: false, reason: 'INVALID_ASSET_FILENAME' };
    }
    if (tx.assetFilename !== undefined && options.ownerAssetFilename !== tx.assetFilename) {
      return { ok: false, reason: 'INVALID_ASSET_FILENAME' };
    }
    pushArchiveCandidates(options.ownerAssetFilename);
  }

  const prevCandidates = [tx.prevBackupPath, options?.ownerPrev].filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  );
  const normExpectedApp = tx.expectedAppBundlePath
    ? normalizeAbsoluteSafePath(tx.expectedAppBundlePath)
    : null;
  const normCurrentApp = options?.currentAppBundlePath
    ? normalizeAbsoluteSafePath(options.currentAppBundlePath)
    : null;
  if (prevCandidates.length > 0) {
    if (!normExpectedApp || !normExpectedApp.endsWith('.app')) {
      return { ok: false, reason: 'BACKUP_PATH_UNVERIFIED' };
    }
    if (options?.currentAppBundlePath && (!normCurrentApp || normExpectedApp !== normCurrentApp)) {
      return { ok: false, reason: 'TARGET_APP_MISMATCH' };
    }
    const canonicalExpectedPrev = normalizeAbsoluteSafePath(`${normExpectedApp}.prev.${txId}`);
    if (!canonicalExpectedPrev) {
      return { ok: false, reason: 'BACKUP_PATH_UNVERIFIED' };
    }
    for (const candidate of prevCandidates) {
      const normCandidate = normalizeAbsoluteSafePath(candidate);
      if (!normCandidate || normCandidate !== canonicalExpectedPrev) {
        return { ok: false, reason: 'BACKUP_PATH_UNVERIFIED' };
      }
    }
    dirs.push(canonicalExpectedPrev);
  }

  if (options?.ownerStage) {
    // Stage dir MUST live directly beside the verified target `.app` bundle AND carry this exact txId!
    if (!normExpectedApp || !normExpectedApp.endsWith('.app')) {
      return { ok: false, reason: 'STAGE_PATH_UNVERIFIED' };
    }
    if (options?.currentAppBundlePath && (!normCurrentApp || normExpectedApp !== normCurrentApp)) {
      return { ok: false, reason: 'TARGET_APP_MISMATCH' };
    }
    const expectedStage = normalizeAbsoluteSafePath(
      join(dirname(normExpectedApp), `.agent-hub-update-${txId}`),
    );
    const normOwnerStage = normalizeAbsoluteSafePath(options.ownerStage);
    if (!expectedStage || !normOwnerStage || normOwnerStage !== expectedStage) {
      return { ok: false, reason: 'STAGE_PATH_UNVERIFIED' };
    }
    dirs.push(expectedStage);
  }

  const commitIncompleteMarker = join(
    updatesDir,
    `${DESKTOP_UPDATE_TRANSACTION_FILENAME}.commit-incomplete`,
  );
  if (existsSync(commitIncompleteMarker)) {
    try {
      const marker = JSON.parse(readFileSync(commitIncompleteMarker, 'utf8')) as {
        transactionId?: string;
      };
      if (marker.transactionId !== txId) {
        return { ok: false, reason: 'COMMIT_MARKER_MISMATCH' };
      }
      files.push(commitIncompleteMarker);
    } catch {
      return { ok: false, reason: 'COMMIT_MARKER_MISMATCH' };
    }
  }

  return { ok: true, files, dirs };
}

const PERL_FLOCK_HOLD_SCRIPT = [
  'use strict;',
  'use warnings;',
  'use Fcntl qw(:flock);',
  '$| = 1;',
  'my $m = shift @ARGV;',
  'open(my $fh, "+>>", $m) or do { print "ERR\\n"; exit 2; };',
  'flock($fh, LOCK_EX | LOCK_NB) or do { print "BUSY\\n"; exit 75; };',
  'print "LOCKED\\n";',
  'my $line = <STDIN>;',
  'exit 0;',
].join(' ');

export interface SwapMutexHandle {
  release: () => void;
}

/**
 * Acquires the cross-process macOS kernel `flock(2)` mutex on `<mutexFile>` (non-blocking).
 * Automatically released by the OS kernel if the process crashes or is SIGKILL'd.
 * On non-macOS platforms returns a no-op handle (Windows uses Squirrel's installer mutex).
 */
export async function acquireSwapMutexAsync(mutexFile: string): Promise<SwapMutexHandle | null> {
  if (process.platform !== 'darwin') {
    return { release: () => {} };
  }
  return await new Promise<SwapMutexHandle | null>((resolveMutex) => {
    const child = spawn('/usr/bin/perl', ['-e', PERL_FLOCK_HOLD_SCRIPT, mutexFile], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let settled = false;
    let buf = '';
    const finish = (handle: SwapMutexHandle | null) => {
      if (settled) return;
      settled = true;
      resolveMutex(handle);
    };
    const release = () => {
      try {
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.includes('LOCKED\n')) {
        child.unref();
        finish({ release });
      } else if (buf.includes('BUSY\n') || buf.includes('ERR\n')) {
        release();
        finish(null);
      }
    });
    child.once('error', () => {
      release();
      finish(null);
    });
    child.once('exit', () => {
      finish(null);
    });
  });
}

export interface SwapLockOwnerRecord {
  pid: number;
  lockToken: string;
  transactionId: string;
  phase: 'init' | 'handoff' | 'swapping' | 'recovering' | 'reconciling' | 'unknown';
  target: string;
  prev: string;
  stage: string;
  assetFilename?: string;
  createdAt: string;
}

export interface ReleaseManifestAsset {
  id: string;
  platform: 'darwin' | 'win32';
  arch: 'arm64' | 'x64';
  kind: 'dmg' | 'darwin-zip' | 'setup-exe' | 'host-connect-zip';
  filename: string;
  url: string;
  sizeBytes: number;
  sha256: string;
  signatureIdentity?: string;
}

export interface HostReleaseManifestPayload {
  version: 1;
  tag: string;
  channel: 'stable' | 'beta';
  sequence: number;
  minSecurityVersion: string;
  appVersion: string;
  publishedAt: string;
  expiresAt: string;
  frozenInputs: {
    mainCommit: string;
    pnpmLockSha256: string;
    taskHubBundleSha256?: string;
    hostConnectZipSha256: string;
  };
  compatibility: {
    minHostProtocolVersion: string;
    supportedOs: readonly string[];
  };
  releaseNotes: string;
  assets: readonly ReleaseManifestAsset[];
}

export interface SignedHostReleaseManifest {
  keyId: string;
  algorithm: 'ed25519';
  payload: HostReleaseManifestPayload;
  signatureBase64: string;
}

export interface TrustAnchorKey {
  keyId: string;
  publicKeyPem: string;
  validFrom?: string;
  validUntil?: string;
}

export interface ManifestVerificationPolicy {
  trustAnchors: readonly TrustAnchorKey[];
  expectedChannel: 'stable' | 'beta';
  minAcceptedSequence: number;
  minSecurityVersion?: string;
  allowedHostnames?: readonly string[];
  nowMs?: number;
}

export class ReleaseManifestVerificationError extends Error {
  constructor(
    readonly code:
      | 'INVALID_FORMAT'
      | 'UNKNOWN_KEY_ID'
      | 'KEY_OUT_OF_WINDOW'
      | 'INVALID_SIGNATURE'
      | 'EXPIRED'
      | 'WRONG_CHANNEL'
      | 'REPLAY_DOWNGRADE'
      | 'SECURITY_VERSION_TOO_OLD'
      | 'UNTRUSTED_ASSET_URL'
      | 'INVALID_ASSET_FILENAME'
      | 'INVALID_ASSET_DIGEST',
    message: string,
  ) {
    super(message);
    this.name = 'ReleaseManifestVerificationError';
  }
}

/** Canonical deterministic serialization for Ed25519 signing/verification. */
export function canonicalReleaseManifestBytes(payload: HostReleaseManifestPayload): Buffer {
  const sortValue = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(sortValue);
    if (val && typeof val === 'object') {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(val as Record<string, unknown>).sort()) {
        const entry = (val as Record<string, unknown>)[key];
        if (entry !== undefined) sorted[key] = sortValue(entry);
      }
      return sorted;
    }
    return val;
  };
  return Buffer.from(JSON.stringify(sortValue(payload)), 'utf8');
}

function parseSemver(raw: string): {
  major: bigint;
  minor: bigint;
  patch: bigint;
  pre: string | null;
} {
  const normalized = raw.trim().replace(/^v/i, '');
  const match = SEMVER_2_0_RE.exec(normalized);
  if (!match) {
    throw new ReleaseManifestVerificationError('INVALID_FORMAT', '版本号格式无效');
  }
  return {
    major: BigInt(match[1]!),
    minor: BigInt(match[2]!),
    patch: BigInt(match[3]!),
    pre: match[4] ?? null,
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  // SemVer 2.0.0 §11.4 dot-separated prerelease precedence (arbitrary-precision BigInt for numeric identifiers)
  const aParts = pa.pre.split('.');
  const bParts = pb.pre.split('.');
  const len = Math.min(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aParts[i]!;
    const bi = bParts[i]!;
    if (ai === bi) continue;
    const aNum = /^(?:0|[1-9]\d*)$/.test(ai);
    const bNum = /^(?:0|[1-9]\d*)$/.test(bi);
    if (aNum && bNum) {
      const aBig = BigInt(ai);
      const bBig = BigInt(bi);
      if (aBig !== bBig) return aBig < bBig ? -1 : 1;
    } else if (aNum) {
      return -1;
    } else if (bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  if (aParts.length !== bParts.length) {
    return aParts.length < bParts.length ? -1 : 1;
  }
  return 0;
}

/**
 * Resolves the exact auto-update asset vs manual fallback asset for the current OS and CPU architecture.
 * - macOS: ONLY 'darwin-zip' is eligible for in-place atomic swap; 'dmg' is strictly manual fallback.
 * - Windows: 'setup-exe' serves as both user-level installer and manual fallback.
 */
export function selectAutoUpdateAsset(
  payload: HostReleaseManifestPayload,
  platform: NodeJS.Platform,
  arch: string,
): { asset: ReleaseManifestAsset | null; manualFallbackAsset: ReleaseManifestAsset | null } {
  const matching = payload.assets.filter((a) => a.platform === platform && a.arch === arch);
  if (platform === 'darwin') {
    const zip = matching.find((a) => a.kind === 'darwin-zip') ?? null;
    const dmg = matching.find((a) => a.kind === 'dmg') ?? null;
    return { asset: zip, manualFallbackAsset: dmg ?? zip };
  }
  if (platform === 'win32') {
    const setup = matching.find((a) => a.kind === 'setup-exe') ?? null;
    return { asset: setup, manualFallbackAsset: setup };
  }
  return { asset: null, manualFallbackAsset: null };
}

const DEFAULT_ALLOWED_RELEASE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'git.51easyai.com',
]);

export function verifySignedReleaseManifest(
  manifest: SignedHostReleaseManifest,
  policy: ManifestVerificationPolicy,
): HostReleaseManifestPayload {
  if (
    !manifest ||
    manifest.algorithm !== 'ed25519' ||
    typeof manifest.keyId !== 'string' ||
    typeof manifest.signatureBase64 !== 'string' ||
    !manifest.payload ||
    manifest.payload.version !== 1
  ) {
    throw new ReleaseManifestVerificationError('INVALID_FORMAT', '发布清单结构无效');
  }

  const now = policy.nowMs ?? Date.now();
  const anchor = policy.trustAnchors.find((k) => k.keyId === manifest.keyId);
  if (!anchor) {
    throw new ReleaseManifestVerificationError(
      'UNKNOWN_KEY_ID',
      `未受信的发布签名公钥：${manifest.keyId}`,
    );
  }
  if (anchor.validFrom && now < Date.parse(anchor.validFrom)) {
    throw new ReleaseManifestVerificationError('KEY_OUT_OF_WINDOW', '发布签名公钥尚未生效');
  }
  if (anchor.validUntil && now > Date.parse(anchor.validUntil)) {
    throw new ReleaseManifestVerificationError('KEY_OUT_OF_WINDOW', '发布签名公钥已过期');
  }

  const data = canonicalReleaseManifestBytes(manifest.payload);
  const sig = Buffer.from(manifest.signatureBase64, 'base64');
  const pubKey = createPublicKey(anchor.publicKeyPem);
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new ReleaseManifestVerificationError(
      'INVALID_SIGNATURE',
      `发布签名公钥类型不匹配：期望 ed25519，实际为 ${pubKey.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  const ok = verify(null, data, pubKey, sig);
  if (!ok) {
    throw new ReleaseManifestVerificationError('INVALID_SIGNATURE', '发布清单签名校验失败');
  }

  const payload = manifest.payload;
  if (payload.channel !== policy.expectedChannel) {
    throw new ReleaseManifestVerificationError(
      'WRONG_CHANNEL',
      `发布渠道不匹配：期望 ${policy.expectedChannel}，收到 ${payload.channel}`,
    );
  }
  const expiresMs = Date.parse(payload.expiresAt);
  if (!Number.isFinite(expiresMs) || now > expiresMs) {
    throw new ReleaseManifestVerificationError('EXPIRED', '发布清单已超过有效期');
  }
  if (!Number.isInteger(payload.sequence) || payload.sequence < policy.minAcceptedSequence) {
    throw new ReleaseManifestVerificationError(
      'REPLAY_DOWNGRADE',
      `拒绝过期或降档重放清单：序号 ${payload.sequence} 低于已接受下限 ${policy.minAcceptedSequence}`,
    );
  }
  if (!isStrictSemver2(payload.appVersion) || !isStrictSemver2(payload.minSecurityVersion)) {
    throw new ReleaseManifestVerificationError(
      'INVALID_FORMAT',
      '发布清单版本号必须符合严格 SemVer 2.0.0 格式（不可含前后空格或 v 前缀）',
    );
  }
  if (policy.minSecurityVersion !== undefined && !isStrictSemver2(policy.minSecurityVersion)) {
    throw new ReleaseManifestVerificationError('INVALID_FORMAT', '本机最低安全版本格式无效');
  }
  if (compareSemver(payload.appVersion, payload.minSecurityVersion) < 0) {
    throw new ReleaseManifestVerificationError(
      'SECURITY_VERSION_TOO_OLD',
      `发布版本 ${payload.appVersion} 低于清单声明的最低安全版本 ${payload.minSecurityVersion}`,
    );
  }
  if (
    policy.minSecurityVersion &&
    compareSemver(payload.appVersion, policy.minSecurityVersion) < 0
  ) {
    throw new ReleaseManifestVerificationError(
      'SECURITY_VERSION_TOO_OLD',
      `发布版本 ${payload.appVersion} 低于本机最低安全版本 ${policy.minSecurityVersion}`,
    );
  }

  const allowedHosts = new Set(policy.allowedHostnames ?? [...DEFAULT_ALLOWED_RELEASE_HOSTS]);
  for (const asset of payload.assets) {
    if (!isSafeAssetArchiveFilename(asset.filename)) {
      throw new ReleaseManifestVerificationError(
        'INVALID_ASSET_FILENAME',
        `资产文件名不合规，拒绝接受：${String(asset.filename)}`,
      );
    }
    if (!/^[a-f0-9]{64}$/.test(asset.sha256) || /^0{64}$/.test(asset.sha256)) {
      throw new ReleaseManifestVerificationError(
        'INVALID_ASSET_DIGEST',
        `资产摘要无效：${asset.filename}`,
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(asset.url);
    } catch {
      throw new ReleaseManifestVerificationError(
        'UNTRUSTED_ASSET_URL',
        `资产地址无效：${asset.filename}`,
      );
    }
    if (parsedUrl.protocol !== 'https:' || !allowedHosts.has(parsedUrl.hostname)) {
      throw new ReleaseManifestVerificationError(
        'UNTRUSTED_ASSET_URL',
        `拒绝不受信任的资产下载地址：${parsedUrl.hostname}`,
      );
    }
  }

  return payload;
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export const MAX_POSIX_PID = 2_147_483_647;

function isPidAliveOrUnconfirmed(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_POSIX_PID) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function readSwapLockOwner(lockFile: string): SwapLockOwnerRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(lockFile, 'utf8')) as Partial<SwapLockOwnerRecord>;
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      parsed.pid > MAX_POSIX_PID ||
      typeof parsed.lockToken !== 'string' ||
      !parsed.lockToken ||
      !isSafeTransactionId(parsed.transactionId) ||
      (parsed.target !== undefined && typeof parsed.target !== 'string') ||
      (parsed.prev !== undefined && typeof parsed.prev !== 'string') ||
      (parsed.stage !== undefined && typeof parsed.stage !== 'string') ||
      (parsed.assetFilename !== undefined && typeof parsed.assetFilename !== 'string')
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      lockToken: parsed.lockToken,
      transactionId: parsed.transactionId,
      phase:
        parsed.phase === 'init' ||
        parsed.phase === 'handoff' ||
        parsed.phase === 'swapping' ||
        parsed.phase === 'recovering' ||
        parsed.phase === 'reconciling'
          ? parsed.phase
          : 'unknown',
      target: typeof parsed.target === 'string' ? parsed.target : '',
      prev: typeof parsed.prev === 'string' ? parsed.prev : '',
      stage: typeof parsed.stage === 'string' ? parsed.stage : '',
      ...(typeof parsed.assetFilename === 'string' && parsed.assetFilename
        ? { assetFilename: parsed.assetFilename }
        : {}),
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Atomically acquires the exclusive JSON swap lock via POSIX link(2), guaranteeing ZERO empty-lock window.
 */
export function acquireAtomicSwapLock(lockFile: string, owner: SwapLockOwnerRecord): boolean {
  const tmpFile = `${lockFile}.tmp.${process.pid}.${randomUUID()}`;
  writeAtomicPrivateFile(tmpFile, JSON.stringify(owner, null, 2) + '\n');
  try {
    linkSync(tmpFile, lockFile);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw err;
  } finally {
    rmSync(tmpFile, { force: true });
  }
}

/**
 * Releases the swap lock ONLY if the on-disk lock still carries this holder's exact lockToken.
 */
export function releaseAtomicSwapLock(lockFile: string, expectedLockToken: string): boolean {
  const current = readSwapLockOwner(lockFile);
  if (!current || current.lockToken !== expectedLockToken) {
    return false;
  }
  rmSync(lockFile, { force: true });
  return true;
}

/**
 * Finds running processes whose ACTUAL Mach-O executable (`ps -axww -o pid=,comm=`) lives inside
 * `<targetAppPath>/Contents/MacOS/` or `<targetAppPath>/Contents/Frameworks/`.
 * Immune to unrelated processes that merely pass the `.app` path as a CLI argument, and immune to regex metacharacters.
 */
export function findRunningMacOsBundlePids(targetAppPath: string): number[] {
  const prefixes = new Set<string>();
  const resolved = resolve(targetAppPath);
  prefixes.add(`${resolved}/Contents/MacOS/`);
  prefixes.add(`${resolved}/Contents/Frameworks/`);
  try {
    const canonical = realpathSync(targetAppPath);
    prefixes.add(`${canonical}/Contents/MacOS/`);
    prefixes.add(`${canonical}/Contents/Frameworks/`);
  } catch {
    /* Fall back to resolved path when target cannot be canonicalized. */
  }
  const output = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,comm='], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const pids: number[] = [];
  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trimStart();
    if (!trimmed) continue;
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx <= 0) continue;
    const pid = Number(trimmed.slice(0, spaceIdx));
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    const comm = trimmed.slice(spaceIdx).trimStart();
    for (const prefix of prefixes) {
      if (comm.startsWith(prefix)) {
        pids.push(pid);
        break;
      }
    }
  }
  return pids;
}

export function terminateMacOsBundleProcesses(targetAppPath: string): boolean {
  try {
    let pids = findRunningMacOsBundlePids(targetAppPath);
    if (pids.length === 0) return true;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* Process may have already exited. */
      }
    }
    for (let i = 0; i < 20; i += 1) {
      pids = findRunningMacOsBundlePids(targetAppPath);
      if (pids.length === 0) return true;
      sleepSyncMs(100);
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* Process may have already exited. */
      }
    }
    for (let i = 0; i < 10; i += 1) {
      pids = findRunningMacOsBundlePids(targetAppPath);
      if (pids.length === 0) return true;
      sleepSyncMs(100);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Standalone recovery entry independent of the replaced `.app` bundle (safe for Host Connect CLI).
 * Serializes ENTIRE recovery (dead-owner check, ownership takeover, process termination, rollback,
 * post-commit cleanup, and lock release) inside the single OS kernel `flock(2)` mutex on `<txPath>.mutex`
 * shared by `installDownloadedUpdate`, `apply-swap.sh`, `recover-swap.sh`, and `reconcilePendingTransaction`.
 */
export function recoverInterruptedMacOsSwap(updatesDir: string): {
  recovered: boolean;
  restoredPrev: boolean;
  reason?: string;
} {
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockFile = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
  if (!existsSync(lockFile) && !existsSync(txPath)) {
    return { recovered: false, restoredPrev: false, reason: 'NO_INTERRUPTED_SWAP' };
  }
  const mutexFile = `${txPath}${SWAP_MUTEX_FILENAME_SUFFIX}`;
  if (process.platform === 'darwin' && !isCurrentProcessHoldingMutex(mutexFile)) {
    const res = spawnSync(
      '/usr/bin/perl',
      [
        '-e',
        PERL_FLOCK_DIRECT_EXEC_SCRIPT,
        mutexFile,
        process.execPath,
        '--input-type=module',
        '-e',
        `import { recoverInterruptedMacOsSwap } from ${JSON.stringify(import.meta.url)}; console.log(JSON.stringify(recoverInterruptedMacOsSwap(${JSON.stringify(updatesDir)})));`,
      ],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
        },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    if (res.status === 75) {
      return { recovered: false, restoredPrev: false, reason: 'RECOVERY_IN_PROGRESS' };
    }
    if (res.status === 0 && res.stdout.trim()) {
      try {
        return JSON.parse(res.stdout.trim()) as {
          recovered: boolean;
          restoredPrev: boolean;
          reason?: string;
        };
      } catch {
        return { recovered: false, restoredPrev: false, reason: 'RECOVERY_INSPECTION_FAILED' };
      }
    }
    return { recovered: false, restoredPrev: false, reason: 'RECOVERY_INSPECTION_FAILED' };
  }

  return recoverInterruptedMacOsSwapUnderMutex(updatesDir);
}

function recoverInterruptedMacOsSwapUnderMutex(updatesDir: string): {
  recovered: boolean;
  restoredPrev: boolean;
  reason?: string;
} {
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockFile = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
  const commitIncompleteMarker = `${txPath}.commit-incomplete`;
  if (!existsSync(lockFile)) {
    // Validate ANY existing unlocked transaction record FIRST (never overlook invalid/missing stage or corrupted JSON!).
    if (!existsSync(txPath)) {
      return { recovered: false, restoredPrev: false, reason: 'NO_INTERRUPTED_SWAP' };
    }
    try {
      const rawTx = JSON.parse(readFileSync(txPath, 'utf8')) as unknown;
      const checked = validatePersistedTransactionRecord(rawTx);
      if (!checked.ok) {
        return { recovered: false, restoredPrev: false, reason: checked.reason };
      }
      const tx = checked.tx;
      if (tx.stage === 'succeeded' && !tx.noticeAcknowledgedAt) {
        const validated = resolveValidatedSucceededCleanupTargets(updatesDir, tx);
        if (!validated.ok) {
          return { recovered: false, restoredPrev: false, reason: validated.reason };
        }
        const hasPendingCleanup =
          validated.files.some((f) => existsSync(f)) || validated.dirs.some((d) => existsSync(d));
        if (hasPendingCleanup) {
          const cleaned = verifyCleanupPathsRemoved({
            files: validated.files,
            dirs: validated.dirs,
          });
          if (!cleaned) {
            return { recovered: false, restoredPrev: false, reason: 'CLEANUP_FAILED' };
          }
          return { recovered: true, restoredPrev: false };
        }
      }
    } catch {
      return { recovered: false, restoredPrev: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
    }
    return { recovered: false, restoredPrev: false, reason: 'NO_INTERRUPTED_SWAP' };
  }
  try {
    const owner = readSwapLockOwner(lockFile);
    if (!owner) {
      return { recovered: false, restoredPrev: false, reason: 'INVALID_LOCK_OWNER' };
    }
    if (isPidAliveOrUnconfirmed(owner.pid)) {
      return { recovered: false, restoredPrev: false, reason: 'SWAP_HELPER_STILL_ACTIVE' };
    }

    const hasTxFile = existsSync(txPath);
    let rawTx: unknown = undefined;
    if (hasTxFile) {
      try {
        rawTx = JSON.parse(readFileSync(txPath, 'utf8')) as unknown;
      } catch {
        return { recovered: false, restoredPrev: false, reason: 'INVALID_TRANSACTION_IDENTITY' };
      }
    }
    const validatedTx = hasTxFile ? validatePersistedTransactionRecord(rawTx) : null;

    // Install crashed in pre-swap `init` phase before moving any .app/.prev:
    // If a transaction file exists on disk, validate its schema FIRST before touching stage or lock!
    if (owner.phase === 'init') {
      if (validatedTx && !validatedTx.ok) {
        return { recovered: false, restoredPrev: false, reason: validatedTx.reason };
      }
      const tx = validatedTx?.ok ? validatedTx.tx : null;
      const stageCheck = validateRecoveryBundlePaths({
        txId: owner.transactionId,
        ownerTarget: owner.target,
        ownerPrev: '',
        ownerStage: owner.stage,
        ...(tx &&
        tx.transactionId === owner.transactionId &&
        typeof tx.expectedAppBundlePath === 'string'
          ? { txExpectedAppBundlePath: tx.expectedAppBundlePath }
          : {}),
        requireExpectedTarget: false,
      });
      if (!stageCheck.ok) {
        return { recovered: false, restoredPrev: false, reason: stageCheck.reason };
      }
      const myLockToken = `recover-${process.pid}-${randomUUID()}`;
      writeAtomicPrivateFile(
        lockFile,
        JSON.stringify(
          {
            ...owner,
            pid: process.pid,
            lockToken: myLockToken,
            phase: 'init',
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ) + '\n',
      );
      if (owner.stage && existsSync(owner.stage)) {
        rmSync(owner.stage, { recursive: true, force: true });
        if (existsSync(owner.stage)) {
          return { recovered: false, restoredPrev: false, reason: 'CLEANUP_FAILED' };
        }
      }
      if (
        tx &&
        tx.transactionId === owner.transactionId &&
        tx.stage === 'installer-launch-requested'
      ) {
        writeAtomicPrivateFile(
          txPath,
          JSON.stringify(
            {
              ...tx,
              stage: 'failed',
              updatedAt: new Date().toISOString(),
              errorMessage: '更新初始化异常中断，原版本与历史备份未改动，已自动清理锁状态',
            },
            null,
            2,
          ) + '\n',
        );
      }
      releaseAtomicSwapLock(lockFile, myLockToken);
      return { recovered: true, restoredPrev: false };
    }

    if (!validatedTx) {
      return { recovered: false, restoredPrev: false, reason: 'TRANSACTION_MISSING' };
    }
    if (!validatedTx.ok) {
      return { recovered: false, restoredPrev: false, reason: validatedTx.reason };
    }
    const tx = validatedTx.tx;
    if (tx.transactionId !== owner.transactionId) {
      return { recovered: false, restoredPrev: false, reason: 'TRANSACTION_ID_MISMATCH' };
    }

    if (tx.stage === 'succeeded') {
      // Validate ALL fields and path attributions FIRST before taking over lock or deleting ANY file/dir!
      const validated = resolveValidatedSucceededCleanupTargets(
        updatesDir,
        tx as {
          version?: number;
          transactionId?: string;
          expectedAppBundlePath?: string;
          prevBackupPath?: string;
          assetFilename?: string;
        },
        {
          ownerPrev: owner.prev,
          ownerStage: owner.stage,
          ...(owner.assetFilename ? { ownerAssetFilename: owner.assetFilename } : {}),
        },
      );
      if (!validated.ok) {
        return { recovered: false, restoredPrev: false, reason: validated.reason };
      }
      const myLockToken = `recover-${process.pid}-${randomUUID()}`;
      writeAtomicPrivateFile(
        lockFile,
        JSON.stringify(
          {
            ...owner,
            pid: process.pid,
            lockToken: myLockToken,
            phase: 'recovering',
            createdAt: new Date().toISOString(),
          },
          null,
          2,
        ) + '\n',
      );
      const cleaned = verifyCleanupPathsRemoved({
        files: validated.files,
        dirs: validated.dirs,
      });
      if (!cleaned) {
        return { recovered: false, restoredPrev: false, reason: 'CLEANUP_FAILED' };
      }
      releaseAtomicSwapLock(lockFile, myLockToken);
      return { recovered: true, restoredPrev: false };
    }

    // Validate target/prev/stage path ownership bound to the persisted transaction AND any commit marker
    // BEFORE taking over lock, terminating processes, or executing any rollback move/rm!
    const rollbackPathCheck = validateRecoveryBundlePaths({
      txId: owner.transactionId,
      ownerTarget: owner.target,
      ownerPrev: owner.prev,
      ownerStage: owner.stage,
      ...(typeof tx.expectedAppBundlePath === 'string'
        ? { txExpectedAppBundlePath: tx.expectedAppBundlePath }
        : {}),
      ...(typeof tx.prevBackupPath === 'string' ? { txPrevBackupPath: tx.prevBackupPath } : {}),
      requireExpectedTarget: true,
    });
    if (!rollbackPathCheck.ok) {
      return { recovered: false, restoredPrev: false, reason: rollbackPathCheck.reason };
    }
    const canonicalTarget = normalizeAbsoluteSafePath(tx.expectedAppBundlePath)!;
    const canonicalPrev = normalizeAbsoluteSafePath(
      `${canonicalTarget}.prev.${owner.transactionId}`,
    )!;
    const canonicalStage = owner.stage ? normalizeAbsoluteSafePath(owner.stage) : null;
    if (!existsSync(canonicalPrev)) {
      if (!existsSync(canonicalTarget)) {
        return { recovered: false, restoredPrev: false, reason: 'BACKUP_MISSING' };
      }
      // If .prev is missing while target exists, verify target is STILL the original fromVersion
      // before reporting recovery (never clear lock while an unconfirmed replacement remains installed!).
      const installedVersion = readMacOsBundleShortVersion(canonicalTarget);
      if (!installedVersion || installedVersion !== tx.fromVersion) {
        return { recovered: false, restoredPrev: false, reason: 'UNCONFIRMED_TARGET_VERSION' };
      }
    }
    if (existsSync(commitIncompleteMarker)) {
      try {
        const marker = JSON.parse(readFileSync(commitIncompleteMarker, 'utf8')) as {
          transactionId?: unknown;
        };
        if (marker.transactionId !== owner.transactionId) {
          return { recovered: false, restoredPrev: false, reason: 'COMMIT_MARKER_MISMATCH' };
        }
      } catch {
        return { recovered: false, restoredPrev: false, reason: 'COMMIT_MARKER_MISMATCH' };
      }
    }

    // Record this recovery process as the sole lock owner under the kernel flock mutex.
    const myLockToken = `recover-${process.pid}-${randomUUID()}`;
    writeAtomicPrivateFile(
      lockFile,
      JSON.stringify(
        {
          ...owner,
          pid: process.pid,
          lockToken: myLockToken,
          phase: 'recovering',
          target: canonicalTarget,
          prev: canonicalPrev,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );

    let restoredPrev = false;
    if (existsSync(canonicalPrev)) {
      if (!existsSync(canonicalTarget)) {
        renameSync(canonicalPrev, canonicalTarget);
        restoredPrev = true;
      } else {
        // Confirm target bundle processes have exited (exact Mach-O comm prefix!) BEFORE moving .app!
        if (!terminateMacOsBundleProcesses(canonicalTarget)) {
          return { recovered: false, restoredPrev: false, reason: 'TARGET_APP_STILL_RUNNING' };
        }
        const failedAside = `${canonicalTarget}.failed.${process.pid}`;
        renameSync(canonicalTarget, failedAside);
        try {
          renameSync(canonicalPrev, canonicalTarget);
          restoredPrev = true;
          rmSync(failedAside, { recursive: true, force: true });
        } catch (restoreErr) {
          try {
            renameSync(failedAside, canonicalTarget);
          } catch {
            /* Preserve whatever copy remains. */
          }
          throw restoreErr;
        }
      }
    }
    if (!existsSync(canonicalTarget)) {
      return { recovered: false, restoredPrev: false, reason: 'BACKUP_MISSING' };
    }
    if (canonicalStage && existsSync(canonicalStage)) {
      rmSync(canonicalStage, { recursive: true, force: true });
    }
    // Terminal state write MUST succeed before releasing lock!
    writeAtomicPrivateFile(
      txPath,
      JSON.stringify(
        {
          ...tx,
          stage: 'failed',
          updatedAt: new Date().toISOString(),
          errorMessage: '更新换包助手异常中断，已自动恢复原版本应用包',
        },
        null,
        2,
      ) + '\n',
    );
    if (existsSync(commitIncompleteMarker)) rmSync(commitIncompleteMarker, { force: true });
    releaseAtomicSwapLock(lockFile, myLockToken);
    return { recovered: true, restoredPrev };
  } catch {
    return { recovered: false, restoredPrev: false, reason: 'RECOVERY_INSPECTION_FAILED' };
  }
}

export type DesktopUpdateRecoveryKind =
  'cleanup-pending' | 'interrupted-recovery' | 'metadata-invalid' | 'retry-update';

export interface ReconciledTransactionNotice {
  outcome: 'succeeded' | 'failed' | 'outcome-unknown';
  fromVersion: string;
  targetVersion: string;
  observedAt: string;
  message: string;
  recoveryKind?: DesktopUpdateRecoveryKind;
  reasonCode?: string;
}

export interface ReconcileTransactionResult {
  notice?: ReconciledTransactionNotice;
  busy?: boolean;
  failed?: boolean;
}

export interface ResetCorruptedUpdateRecordsResult {
  reset: boolean;
  archivedFiles: string[];
  archiveDir?: string;
  reason?: string;
}

function formatRecoveryGuidanceSuffix(
  platform: NodeJS.Platform,
  actionLabel: '立即清理' | '一键修复' | '重置更新记录',
): string {
  if (platform === 'darwin') {
    return `请点击「${actionLabel}」处理（若应用无法打开，可运行 desktop-updates/recover-swap.sh 或 Host CLI recover-desktop-update）。`;
  }
  return `请点击「${actionLabel}」自动处理，或打开更新目录检查后重试。`;
}

/**
 * Inspects whether recovering a dead macOS swap transaction will replace the currently running `.app`
 * bundle with its `.prev` backup (in which case the Electron app must hand off to a detached recovery
 * helper and quit cleanly rather than terminating itself mid-IPC).
 */
export function inspectPendingMacOsSelfBundleRollback(
  updatesDir: string,
  currentAppBundlePath?: string,
): { requiresDetachedSelfRollback: boolean; targetAppPath?: string } {
  if (process.platform !== 'darwin' || !currentAppBundlePath) {
    return { requiresDetachedSelfRollback: false };
  }
  const normCurrent = normalizeAbsoluteSafePath(currentAppBundlePath);
  if (!normCurrent || !normCurrent.endsWith('.app')) {
    return { requiresDetachedSelfRollback: false };
  }
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockFile = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
  if (!existsSync(txPath) || !existsSync(lockFile)) {
    return { requiresDetachedSelfRollback: false };
  }
  try {
    const owner = readSwapLockOwner(lockFile);
    if (!owner || owner.phase === 'init' || isPidAliveOrUnconfirmed(owner.pid)) {
      return { requiresDetachedSelfRollback: false };
    }
    const rawTx = JSON.parse(readFileSync(txPath, 'utf8')) as unknown;
    const validatedTx = validatePersistedTransactionRecord(rawTx);
    if (
      !validatedTx.ok ||
      validatedTx.tx.stage === 'succeeded' ||
      validatedTx.tx.transactionId !== owner.transactionId
    ) {
      return { requiresDetachedSelfRollback: false };
    }
    const tx = validatedTx.tx;
    const pathCheck = validateRecoveryBundlePaths({
      txId: owner.transactionId,
      ownerTarget: owner.target,
      ownerPrev: owner.prev,
      ownerStage: owner.stage,
      ...(typeof tx.expectedAppBundlePath === 'string'
        ? { txExpectedAppBundlePath: tx.expectedAppBundlePath }
        : {}),
      ...(typeof tx.prevBackupPath === 'string' ? { txPrevBackupPath: tx.prevBackupPath } : {}),
      requireExpectedTarget: true,
    });
    if (!pathCheck.ok) {
      return { requiresDetachedSelfRollback: false };
    }
    const canonicalTarget = normalizeAbsoluteSafePath(tx.expectedAppBundlePath);
    if (!canonicalTarget || canonicalTarget !== normCurrent) {
      return { requiresDetachedSelfRollback: false };
    }
    const canonicalPrev = normalizeAbsoluteSafePath(
      `${canonicalTarget}.prev.${owner.transactionId}`,
    );
    if (canonicalPrev && existsSync(canonicalPrev)) {
      return { requiresDetachedSelfRollback: true, targetAppPath: canonicalTarget };
    }
    return { requiresDetachedSelfRollback: false };
  } catch {
    return { requiresDetachedSelfRollback: false };
  }
}

/**
 * Safely archives corrupted or path-unverified update metadata files strictly inside `updatesDir`
 * (`desktop-update-transaction-v1.json`, `.swap-lock.json`, `.commit-incomplete`) so future updates
 * are unblocked WITHOUT ever deleting external `.app`, `.prev`, or arbitrary paths.
 * Serialized under the exact same OS kernel `flock(2)` mutex on macOS.
 */
export function resetCorruptedDesktopUpdateRecords(
  updatesDir: string,
): ResetCorruptedUpdateRecordsResult {
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockFile = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
  const commitIncompleteMarker = `${txPath}.commit-incomplete`;
  if (!existsSync(txPath) && !existsSync(lockFile) && !existsSync(commitIncompleteMarker)) {
    return { reset: true, archivedFiles: [] };
  }
  const mutexFile = `${txPath}${SWAP_MUTEX_FILENAME_SUFFIX}`;
  if (process.platform === 'darwin' && !isCurrentProcessHoldingMutex(mutexFile)) {
    const res = spawnSync(
      '/usr/bin/perl',
      [
        '-e',
        PERL_FLOCK_DIRECT_EXEC_SCRIPT,
        mutexFile,
        process.execPath,
        '--input-type=module',
        '-e',
        `import { resetCorruptedDesktopUpdateRecords } from ${JSON.stringify(import.meta.url)}; console.log(JSON.stringify(resetCorruptedDesktopUpdateRecords(${JSON.stringify(updatesDir)})));`,
      ],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
        },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    if (res.status === 75) {
      return { reset: false, archivedFiles: [], reason: 'RECOVERY_IN_PROGRESS' };
    }
    if (res.status === 0 && res.stdout.trim()) {
      try {
        return JSON.parse(res.stdout.trim()) as ResetCorruptedUpdateRecordsResult;
      } catch {
        return { reset: false, archivedFiles: [], reason: 'RESET_FAILED' };
      }
    }
    return { reset: false, archivedFiles: [], reason: 'RESET_FAILED' };
  }

  return resetCorruptedDesktopUpdateRecordsUnderMutex(updatesDir);
}

function resetCorruptedDesktopUpdateRecordsUnderMutex(
  updatesDir: string,
): ResetCorruptedUpdateRecordsResult {
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockFile = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
  const commitIncompleteMarker = `${txPath}.commit-incomplete`;
  if (existsSync(lockFile)) {
    const owner = readSwapLockOwner(lockFile);
    if (owner && isPidAliveOrUnconfirmed(owner.pid)) {
      return { reset: false, archivedFiles: [], reason: 'SWAP_HELPER_STILL_ACTIVE' };
    }
  }
  const candidates = [txPath, lockFile, commitIncompleteMarker].filter((p) => existsSync(p));
  if (candidates.length === 0) {
    return { reset: true, archivedFiles: [] };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveDir = join(updatesDir, `archived-records-${stamp}-${randomUUID().slice(0, 8)}`);
  try {
    mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    const archivedFiles: string[] = [];
    for (const filePath of candidates) {
      const name = basename(filePath);
      const dest = join(archiveDir, name);
      renameSync(filePath, dest);
      archivedFiles.push(name);
    }
    return { reset: true, archivedFiles, archiveDir };
  } catch {
    return { reset: false, archivedFiles: [], reason: 'RESET_FAILED' };
  }
}

/**
 * Unified disk-mutating transaction reconciliation serialized inside the EXACT SAME OS kernel `flock(2)`
 * mutex (`<txPath>.mutex`) via zero-wrapper `exec` + `ELECTRON_RUN_AS_NODE=1`.
 * Explicitly distinguishes confirmed (`notice`), busy (`busy: true`), and bounded subprocess timeout/failure
 * (`failed: true` + visible `outcome-unknown` recovery notice, bounded to `timeoutMs` default 2s).
 */
export function reconcileDesktopUpdateTransaction(
  updatesDir: string,
  options: {
    currentVersion: string;
    appBundlePath?: string;
    timeoutMs?: number;
    platform?: NodeJS.Platform;
  },
): ReconcileTransactionResult {
  const effectivePlatform = options.platform ?? process.platform;
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockFile = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
  if (!existsSync(txPath) && !existsSync(lockFile)) {
    return {};
  }
  const mutexFile = `${txPath}${SWAP_MUTEX_FILENAME_SUFFIX}`;
  if (process.platform === 'darwin' && !isCurrentProcessHoldingMutex(mutexFile)) {
    const res = spawnSync(
      '/usr/bin/perl',
      [
        '-e',
        PERL_FLOCK_DIRECT_EXEC_SCRIPT,
        mutexFile,
        process.execPath,
        '--input-type=module',
        '-e',
        `import { reconcileDesktopUpdateTransaction } from ${JSON.stringify(import.meta.url)}; console.log(JSON.stringify(reconcileDesktopUpdateTransaction(${JSON.stringify(updatesDir)}, ${JSON.stringify({ currentVersion: options.currentVersion, ...(options.appBundlePath ? { appBundlePath: options.appBundlePath } : {}), ...(options.platform ? { platform: options.platform } : {}) })})));`,
      ],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
        },
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 2_000,
      },
    );
    if (res.status === 75) {
      return { busy: true };
    }
    if (!res.error && res.status === 0 && res.stdout.trim()) {
      try {
        return JSON.parse(res.stdout.trim()) as ReconcileTransactionResult;
      } catch {
        /* Fall through to explicit failed result. */
      }
    }
    return {
      failed: true,
      notice: {
        outcome: 'outcome-unknown',
        recoveryKind: 'interrupted-recovery',
        reasonCode: 'RECONCILE_TIMEOUT',
        fromVersion: options.currentVersion,
        targetVersion: options.currentVersion,
        observedAt: new Date().toISOString(),
        message: `更新事务核对超时或执行异常，已保留原现场；${formatRecoveryGuidanceSuffix(effectivePlatform, '一键修复')}`,
      },
    };
  }

  return reconcileDesktopUpdateTransactionUnderMutex(updatesDir, options);
}

function verifyCleanupPathsRemoved(paths: { files: string[]; dirs: string[] }): boolean {
  const maxRetries = process.platform === 'win32' ? 5 : 0;
  let ok = true;
  // Remove backup/stage directories FIRST so a read-only parent failure preserves ZIP/marker for retry!
  for (const d of paths.dirs) {
    if (!d || !existsSync(d)) continue;
    try {
      rmSync(d, { recursive: true, force: true, maxRetries, retryDelay: 150 });
      if (existsSync(d)) ok = false;
    } catch {
      ok = false;
    }
  }
  if (!ok) return false;
  for (const f of paths.files) {
    if (!f || !existsSync(f)) continue;
    try {
      rmSync(f, { force: true, maxRetries, retryDelay: 150 });
      if (existsSync(f)) ok = false;
    } catch {
      ok = false;
    }
  }
  return ok;
}

function reconcileDesktopUpdateTransactionUnderMutex(
  updatesDir: string,
  options: { currentVersion: string; appBundlePath?: string; platform?: NodeJS.Platform },
): ReconcileTransactionResult {
  const effectivePlatform = options.platform ?? process.platform;
  const txPath = join(updatesDir, DESKTOP_UPDATE_TRANSACTION_FILENAME);
  const lockFile = `${txPath}${SWAP_LOCK_FILENAME_SUFFIX}`;
  const commitIncompleteMarker = `${txPath}.commit-incomplete`;
  const now = new Date().toISOString();

  const hasTx = existsSync(txPath);
  const hasLock = existsSync(lockFile);

  // Case 1: First-ever install crashed after writing swap-lock.json (phase: init) and BEFORE writing txPath!
  if (!hasTx) {
    if (!hasLock) return {};
    const owner = readSwapLockOwner(lockFile);
    if (owner && isPidAliveOrUnconfirmed(owner.pid)) {
      return { busy: true };
    }
    return {
      notice: {
        outcome: 'outcome-unknown',
        recoveryKind: owner ? 'interrupted-recovery' : 'metadata-invalid',
        reasonCode: owner ? 'ORPHAN_INIT_LOCK' : 'INVALID_LOCK_OWNER',
        fromVersion: options.currentVersion,
        targetVersion: options.currentVersion,
        observedAt: now,
        message: `上次更新初始化中断并遗留事务锁（当前应用与历史备份未改动）；${formatRecoveryGuidanceSuffix(effectivePlatform, owner ? '一键修复' : '重置更新记录')}`,
      },
    };
  }

  let rawTx: unknown;
  try {
    rawTx = JSON.parse(readFileSync(txPath, 'utf8')) as unknown;
  } catch {
    return {
      notice: {
        outcome: 'outcome-unknown',
        recoveryKind: 'metadata-invalid',
        reasonCode: 'INVALID_TRANSACTION_IDENTITY',
        fromVersion: options.currentVersion,
        targetVersion: options.currentVersion,
        observedAt: now,
        message: `更新事务记录文件损坏或无法解析，已保留原现场未执行删除；${formatRecoveryGuidanceSuffix(effectivePlatform, '重置更新记录')}`,
      },
    };
  }
  const checkedTx = validatePersistedTransactionRecord(rawTx);
  if (!checkedTx.ok) {
    const partial =
      rawTx && typeof rawTx === 'object' && !Array.isArray(rawTx)
        ? (rawTx as PersistedDesktopUpdateTransactionLike)
        : {};
    return {
      notice: {
        outcome: 'outcome-unknown',
        recoveryKind: 'metadata-invalid',
        reasonCode: checkedTx.reason,
        fromVersion:
          typeof partial.fromVersion === 'string' && partial.fromVersion
            ? partial.fromVersion
            : options.currentVersion,
        targetVersion:
          typeof partial.targetVersion === 'string' && partial.targetVersion
            ? partial.targetVersion
            : options.currentVersion,
        observedAt: now,
        message: `更新事务记录元数据校验未通过（${checkedTx.reason}），已保留现场未执行删除；${formatRecoveryGuidanceSuffix(effectivePlatform, '重置更新记录')}`,
      },
    };
  }
  const tx = checkedTx.tx;

  const txId = tx.transactionId;
  const owner = hasLock ? readSwapLockOwner(lockFile) : null;
  if (hasLock) {
    if (!owner) {
      return {
        notice: {
          outcome: 'outcome-unknown',
          recoveryKind: 'metadata-invalid',
          reasonCode: 'INVALID_LOCK_OWNER',
          fromVersion: options.currentVersion,
          targetVersion: options.currentVersion,
          observedAt: now,
          message: `检测到无效的更新事务锁，已保留现场；${formatRecoveryGuidanceSuffix(effectivePlatform, '重置更新记录')}`,
        },
      };
    }
    if (isPidAliveOrUnconfirmed(owner.pid)) {
      return { busy: true };
    }
    // Check lock owner vs disk tx transactionId FIRST before reading old tx acknowledgment or cleanup paths!
    if (owner.transactionId !== txId) {
      return {
        notice: {
          outcome: 'outcome-unknown',
          recoveryKind: owner.phase === 'init' ? 'interrupted-recovery' : 'metadata-invalid',
          reasonCode: owner.phase === 'init' ? 'ORPHAN_INIT_LOCK' : 'TRANSACTION_ID_MISMATCH',
          fromVersion: options.currentVersion,
          targetVersion: options.currentVersion,
          observedAt: now,
          message: `上次更新初始化中断并遗留独立事务锁（未改动旧事务记录、当前应用与历史备份）；${formatRecoveryGuidanceSuffix(effectivePlatform, owner.phase === 'init' ? '一键修复' : '重置更新记录')}`,
        },
      };
    }
  }

  // Case 2: Already terminal (succeeded / failed / outcome-unknown)
  if (tx.stage === 'succeeded' || tx.stage === 'failed' || tx.stage === 'outcome-unknown') {
    if (tx.noticeAcknowledgedAt) {
      return {};
    }
    if (tx.stage === 'succeeded') {
      // Unified idempotent cleanup for BOTH locked (dead post-commit helper) and lockless succeeded tx,
      // strictly verifying ownership of prevBackupPath, assetFilename, stage, and .commit-incomplete!
      const validated = resolveValidatedSucceededCleanupTargets(updatesDir, tx, {
        ...(options.appBundlePath ? { currentAppBundlePath: options.appBundlePath } : {}),
        ...(owner?.prev ? { ownerPrev: owner.prev } : {}),
        ...(owner?.stage ? { ownerStage: owner.stage } : {}),
        ...(owner?.assetFilename ? { ownerAssetFilename: owner.assetFilename } : {}),
      });
      if (!validated.ok) {
        return {
          notice: {
            outcome: 'outcome-unknown',
            recoveryKind: 'metadata-invalid',
            reasonCode: validated.reason,
            fromVersion: tx.fromVersion,
            targetVersion: tx.targetVersion,
            observedAt: now,
            message: `新版本 v${tx.targetVersion} 已启动，但待清理路径归属核验未通过（${validated.reason}），已保留现场未执行删除；${formatRecoveryGuidanceSuffix(effectivePlatform, '重置更新记录')}`,
          },
        };
      }
      const cleaned = verifyCleanupPathsRemoved({
        files: validated.files,
        dirs: validated.dirs,
      });
      if (!cleaned) {
        return {
          notice: {
            outcome: 'outcome-unknown',
            recoveryKind: 'cleanup-pending',
            reasonCode: 'CLEANUP_FAILED',
            fromVersion: tx.fromVersion,
            targetVersion: tx.targetVersion,
            observedAt: now,
            message: `新版本 v${tx.targetVersion} 已启动，但旧版本备份或暂存文件清理未完成，已保留恢复状态；${formatRecoveryGuidanceSuffix(effectivePlatform, '立即清理')}`,
          },
        };
      }
      if (hasLock) {
        rmSync(lockFile, { force: true });
      }
      writeAtomicPrivateFile(
        txPath,
        JSON.stringify({ ...tx, noticeAcknowledgedAt: now }, null, 2) + '\n',
      );
      return {
        notice: {
          outcome: 'succeeded',
          fromVersion: tx.fromVersion,
          targetVersion: tx.targetVersion,
          observedAt: now,
          message: `桌面管理器已更新至 v${tx.targetVersion}（事务 ${txId.slice(0, 8)} 已核对），本机 Host 后台服务与设备授权保持不变。`,
        },
      };
    }

    if (hasLock) {
      return {
        notice: {
          outcome: 'outcome-unknown',
          recoveryKind: 'interrupted-recovery',
          reasonCode: 'TERMINAL_LOCK_REMAINING',
          fromVersion: tx.fromVersion,
          targetVersion: tx.targetVersion,
          observedAt: now,
          message: `上次从 v${tx.fromVersion} 更新至 v${tx.targetVersion} 中断或清理未完成，已保留事务锁；${formatRecoveryGuidanceSuffix(effectivePlatform, '一键修复')}`,
        },
      };
    }

    writeAtomicPrivateFile(
      txPath,
      JSON.stringify({ ...tx, noticeAcknowledgedAt: now }, null, 2) + '\n',
    );
    return {
      notice: {
        outcome: tx.stage === 'failed' ? 'failed' : 'outcome-unknown',
        recoveryKind: 'retry-update',
        fromVersion: tx.fromVersion,
        targetVersion: tx.targetVersion,
        observedAt: now,
        message: `上次从 v${tx.fromVersion} 更新至 v${tx.targetVersion} 未完成，当前仍稳定运行 v${options.currentVersion}；请点击「重新检查更新」重试，或前往受信发布页手动安装。`,
      },
    };
  }

  if (tx.stage !== 'installer-launch-requested') {
    return {
      notice: {
        outcome: 'outcome-unknown',
        recoveryKind: 'metadata-invalid',
        reasonCode: 'INVALID_TRANSACTION_STAGE',
        fromVersion: tx.fromVersion,
        targetVersion: tx.targetVersion,
        observedAt: now,
        message: `更新事务记录包含缺失或无法识别的阶段（INVALID_TRANSACTION_STAGE），已保留现场未执行删除；${formatRecoveryGuidanceSuffix(effectivePlatform, '重置更新记录')}`,
      },
    };
  }

  // Case 3: Pending transaction with a dead lock or commit-incomplete marker -> preserve for recovery!
  if (hasLock || existsSync(commitIncompleteMarker)) {
    return {
      notice: {
        outcome: 'outcome-unknown',
        recoveryKind: 'interrupted-recovery',
        reasonCode: existsSync(commitIncompleteMarker) ? 'COMMIT_INCOMPLETE' : 'INTERRUPTED_SWAP',
        fromVersion: tx.fromVersion,
        targetVersion: tx.targetVersion,
        observedAt: now,
        message: `上次从 v${tx.fromVersion} 更新至 v${tx.targetVersion} 中断或终态未落盘，已保留原版本备份与事务锁；${formatRecoveryGuidanceSuffix(effectivePlatform, '一键修复')}`,
      },
    };
  }

  // Case 4: Unlocked pending transaction (e.g. Windows Squirrel or custom executeInstall):
  // Persist terminal stage FIRST WITHOUT noticeAcknowledgedAt; verify ALL cleanup deletions BEFORE acknowledging!
  const normExpectedTarget = tx.expectedAppBundlePath
    ? normalizeAbsoluteSafePath(tx.expectedAppBundlePath)
    : null;
  const normRunningTarget = options.appBundlePath
    ? normalizeAbsoluteSafePath(options.appBundlePath)
    : null;
  const targetBundleVerified =
    effectivePlatform === 'darwin'
      ? Boolean(
          normExpectedTarget &&
          normExpectedTarget.startsWith('/') &&
          normExpectedTarget.endsWith('.app') &&
          normRunningTarget &&
          normRunningTarget.startsWith('/') &&
          normRunningTarget.endsWith('.app') &&
          normExpectedTarget === normRunningTarget,
        )
      : !tx.expectedAppBundlePath ||
        Boolean(
          normExpectedTarget && normRunningTarget && normExpectedTarget === normRunningTarget,
        );
  const succeeded = options.currentVersion === tx.targetVersion && targetBundleVerified;
  const finalStage: 'succeeded' | 'failed' | 'outcome-unknown' = succeeded
    ? 'succeeded'
    : options.currentVersion === tx.fromVersion
      ? 'failed'
      : 'outcome-unknown';
  const committed = {
    version: 1 as const,
    transactionId: txId,
    stage: finalStage,
    fromVersion: tx.fromVersion,
    targetVersion: tx.targetVersion,
    assetFilename: tx.assetFilename,
    ...(tx.assetSha256 ? { assetSha256: tx.assetSha256 } : {}),
    ...(tx.prevBackupPath ? { prevBackupPath: tx.prevBackupPath } : {}),
    ...(tx.expectedAppBundlePath ? { expectedAppBundlePath: tx.expectedAppBundlePath } : {}),
    createdAt: tx.createdAt ?? now,
    updatedAt: now,
  };
  writeAtomicPrivateFile(txPath, JSON.stringify(committed, null, 2) + '\n');

  if (succeeded) {
    const validated = resolveValidatedSucceededCleanupTargets(updatesDir, committed, {
      ...(options.appBundlePath ? { currentAppBundlePath: options.appBundlePath } : {}),
    });
    if (!validated.ok) {
      return {
        notice: {
          outcome: 'outcome-unknown',
          recoveryKind: 'metadata-invalid',
          reasonCode: validated.reason,
          fromVersion: tx.fromVersion,
          targetVersion: tx.targetVersion,
          observedAt: now,
          message: `新版本 v${tx.targetVersion} 已启动，但待清理路径归属核验未通过（${validated.reason}），已保留现场未执行删除；${formatRecoveryGuidanceSuffix(effectivePlatform, '重置更新记录')}`,
        },
      };
    }
    const cleaned = verifyCleanupPathsRemoved({
      files: validated.files,
      dirs: validated.dirs,
    });
    if (!cleaned) {
      return {
        notice: {
          outcome: 'outcome-unknown',
          recoveryKind: 'cleanup-pending',
          reasonCode: 'CLEANUP_FAILED',
          fromVersion: tx.fromVersion,
          targetVersion: tx.targetVersion,
          observedAt: now,
          message: `新版本 v${tx.targetVersion} 已启动，但旧版本备份或暂存文件清理未完成，已保留恢复记录；${formatRecoveryGuidanceSuffix(effectivePlatform, '立即清理')}`,
        },
      };
    }
  }

  writeAtomicPrivateFile(
    txPath,
    JSON.stringify({ ...committed, noticeAcknowledgedAt: now }, null, 2) + '\n',
  );
  return {
    notice: succeeded
      ? {
          outcome: 'succeeded',
          fromVersion: tx.fromVersion,
          targetVersion: tx.targetVersion,
          observedAt: now,
          message: `桌面管理器已更新至 v${tx.targetVersion}（事务 ${txId.slice(0, 8)} 已核对），本机 Host 后台服务与设备授权保持不变。`,
        }
      : {
          outcome: finalStage === 'failed' ? 'failed' : 'outcome-unknown',
          recoveryKind: 'retry-update',
          fromVersion: tx.fromVersion,
          targetVersion: tx.targetVersion,
          observedAt: now,
          message: `上次从 v${tx.fromVersion} 更新至 v${tx.targetVersion} 未完成，当前仍稳定运行 v${options.currentVersion}；请点击「重新检查更新」重试，或前往受信发布页手动安装。`,
        },
  };
}
