import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  machineRuntimeTargetKey,
  type HostAccessGrantAgent,
  type HostAccessGrantCreatedResult,
  type HostAccessGrantDirection,
  type HostAccessGrantStatus,
  type HostAccessGrantSummary,
  type HostAccessGrantType,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  assertPrivateFile,
  protectWindowsStateFile,
  renamePrivateFileSync,
  RuntimeError,
  writePrivateFileSync,
} from '@codex-manage/codex-adapter';
import { codexPrivateMachineTarget } from './private-connection-contract.js';

export const DEFAULT_TEMPORARY_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_PERMANENT_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_GRANTS = 256;
const MAX_STORE_BYTES = 512 * 1024;

export interface StoredAccessGrant {
  grantId: string;
  target: RuntimeTarget;
  label?: string;
  grantType: HostAccessGrantType;
  /** Optional for backward compatibility with legacy access-grants-v1.json (defaults to 'unidirectional'). */
  direction?: HostAccessGrantDirection;
  /** SHA-256 hex digest of the plaintext grant code (plaintext is NEVER persisted). */
  codeHash: string;
  codePrefix: string;
  allowedAgents: HostAccessGrantAgent[];
  /** Null means unlimited devices can claim this grant (multi-device temporary sharing). */
  maxClaims: number | null;
  boundDeviceShas: string[];
  createdAt: string;
  claimExpiresAt: string | null;
  accessExpiresAt: string | null;
  revoked: boolean;
  revokedAt?: string;
}

export interface CreateAccessGrantInput {
  grantType: HostAccessGrantType;
  allowedAgents: readonly HostAccessGrantAgent[];
  direction?: HostAccessGrantDirection;
  label?: string;
  accessExpiresAt?: string | null;
  claimExpiresAt?: string | null;
  maxClaims?: number | null;
}

function hashGrantCode(code: string | Buffer): string {
  return createHash('sha256').update(code).digest('hex');
}

function normalizeAgents(agents: readonly HostAccessGrantAgent[]): HostAccessGrantAgent[] {
  const unique: HostAccessGrantAgent[] = [];
  for (const agent of agents) {
    if ((agent === 'codex' || agent === 'antigravity') && !unique.includes(agent)) {
      unique.push(agent);
    }
  }
  if (unique.length === 0) {
    throw new RuntimeError(400, '请至少选择一个允许访问的客户端范围', 'INVALID_GRANT_SCOPE');
  }
  return unique;
}

function computeGrantStatus(grant: StoredAccessGrant, nowMs: number): HostAccessGrantStatus {
  if (grant.revoked) return 'revoked';
  if (grant.accessExpiresAt && Date.parse(grant.accessExpiresAt) <= nowMs) {
    return 'expired';
  }
  if (grant.boundDeviceShas.length > 0) {
    return 'active';
  }
  if (grant.claimExpiresAt && Date.parse(grant.claimExpiresAt) <= nowMs) {
    return 'expired';
  }
  return 'pending';
}

/**
 * Authoritative Host-owned store for permanent and temporary authorization codes (`access-grants-v1.json`).
 * Plaintext grant codes are generated with 192-bit CSPRNG entropy, returned ONCE on creation,
 * and strictly stored as SHA-256 hashes inside a 0600 private state file.
 */
export class AccessGrantStore {
  private readonly path: string;
  private readonly directory: string;
  private grants: StoredAccessGrant[] = [];

  constructor(directory: string) {
    this.directory = directory;
    this.path = join(directory, 'access-grants-v1.json');
    this.load();
  }

  private assertTarget(input: RuntimeTarget, actual: RuntimeTarget): void {
    if (machineRuntimeTargetKey(input) !== machineRuntimeTargetKey(actual)) {
      throw new RuntimeError(409, '连接目标已变化', 'TARGET_MISMATCH');
    }
  }

  private toSummary(grant: StoredAccessGrant, nowMs = Date.now()): HostAccessGrantSummary {
    return {
      grantId: grant.grantId,
      ...(grant.label ? { label: grant.label } : {}),
      grantType: grant.grantType,
      direction: grant.direction ?? 'unidirectional',
      codePrefix: grant.codePrefix,
      allowedAgents: [...grant.allowedAgents],
      maxClaims: grant.maxClaims,
      claimedCount: grant.boundDeviceShas.length,
      boundDeviceShas: [...grant.boundDeviceShas],
      createdAt: grant.createdAt,
      claimExpiresAt: grant.claimExpiresAt,
      accessExpiresAt: grant.accessExpiresAt,
      revoked: grant.revoked,
      ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
      status: computeGrantStatus(grant, nowMs),
    };
  }

  private load(): void {
    let before;
    try {
      before = lstatSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.grants = [];
        return;
      }
      throw error;
    }
    assertPrivateFile(this.path);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      before.size > MAX_STORE_BYTES
    ) {
      throw new Error('Invalid access grants state file');
    }
    const fd = openSync(
      this.path,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
    let data: Buffer;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile()) {
        throw new Error('Access grants state identity changed');
      }
      data = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < data.length) {
        const count = readSync(fd, data, offset, data.length - offset, null);
        if (!count) throw new Error('Access grants state truncated');
        offset += count;
      }
    } finally {
      closeSync(fd);
    }
    const parsed = JSON.parse(data.toString('utf8')) as {
      version?: number;
      grants?: StoredAccessGrant[];
    };
    if (
      parsed.version !== 1 ||
      !Array.isArray(parsed.grants) ||
      parsed.grants.length > MAX_GRANTS
    ) {
      throw new Error('Invalid access grants state schema');
    }
    for (const item of parsed.grants) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.grantId !== 'string' ||
        (item.grantType !== 'permanent' && item.grantType !== 'temporary') ||
        (item.direction !== undefined &&
          item.direction !== 'bidirectional' &&
          item.direction !== 'unidirectional') ||
        typeof item.codeHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(item.codeHash) ||
        typeof item.codePrefix !== 'string' ||
        !Array.isArray(item.allowedAgents) ||
        !Array.isArray(item.boundDeviceShas) ||
        typeof item.revoked !== 'boolean'
      ) {
        throw new Error('Invalid access grant record');
      }
    }
    this.grants = parsed.grants;
  }

  private syncDirectory(): void {
    if (process.platform === 'win32') return;
    const fd = openSync(
      this.directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      if (!fstatSync(fd).isDirectory()) throw new Error('Invalid private state directory');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private save(next: StoredAccessGrant[]): void {
    const bytes = Buffer.from(JSON.stringify({ version: 1, grants: next }, null, 2));
    if (bytes.length > MAX_STORE_BYTES || next.length > MAX_GRANTS) {
      throw new RuntimeError(429, '授权码记录数已达上限，请先清理已到期记录', 'GRANTS_LIMIT');
    }
    const temporary = this.path + '.tmp-' + randomUUID();
    try {
      writePrivateFileSync(temporary, bytes, { mode: 0o600, flag: 'wx', flush: true });
      protectWindowsStateFile(temporary);
      assertPrivateFile(temporary);
      renamePrivateFileSync(temporary, this.path);
      this.syncDirectory();
      this.grants = next;
    } finally {
      try {
        unlinkSync(temporary);
      } catch {
        /* Cleaned up or already renamed. */
      }
    }
  }

  create(input: CreateAccessGrantInput, target: RuntimeTarget): HostAccessGrantCreatedResult {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const allowedAgents = normalizeAgents(input.allowedAgents);
    const label = input.label?.trim().slice(0, 80) || undefined;

    let accessExpiresAt: string | null;
    let claimExpiresAt: string | null;
    let maxClaims: number | null;

    if (input.grantType === 'temporary') {
      const expiryIso =
        input.accessExpiresAt ?? new Date(nowMs + DEFAULT_TEMPORARY_GRANT_TTL_MS).toISOString();
      const expiryMs = Date.parse(expiryIso);
      if (!Number.isFinite(expiryMs) || expiryMs <= nowMs + 1_000) {
        throw new RuntimeError(400, '临时授权到期时间必须晚于当前时间', 'INVALID_GRANT_EXPIRY');
      }
      accessExpiresAt = new Date(expiryMs).toISOString();
      claimExpiresAt = accessExpiresAt;
      // Default to multi-device sharing (null = unlimited) for temporary grants
      maxClaims = input.maxClaims === undefined ? null : input.maxClaims;
    } else {
      accessExpiresAt = null;
      if (input.claimExpiresAt === null) {
        claimExpiresAt = null;
      } else {
        const claimIso =
          input.claimExpiresAt ?? new Date(nowMs + DEFAULT_PERMANENT_CLAIM_TTL_MS).toISOString();
        const claimMs = Date.parse(claimIso);
        if (!Number.isFinite(claimMs) || claimMs <= nowMs + 1_000) {
          throw new RuntimeError(400, '配对码领取截止时间必须晚于当前时间', 'INVALID_GRANT_EXPIRY');
        }
        claimExpiresAt = new Date(claimMs).toISOString();
      }
      // Default single-claim for permanent grants unless caller overrides
      maxClaims = input.maxClaims === undefined ? 1 : input.maxClaims;
    }

    const direction: HostAccessGrantDirection = input.direction ?? 'unidirectional';
    const prefix = input.grantType === 'temporary' ? 'aht_' : 'ahp_';
    const code = `${prefix}${randomBytes(24).toString('base64url')}`;
    const stored: StoredAccessGrant = {
      grantId: randomUUID(),
      target: codexPrivateMachineTarget(target),
      ...(label ? { label } : {}),
      grantType: input.grantType,
      direction,
      codeHash: hashGrantCode(code),
      codePrefix: code.slice(0, 10),
      allowedAgents,
      maxClaims,
      boundDeviceShas: [],
      createdAt: nowIso,
      claimExpiresAt,
      accessExpiresAt,
      revoked: false,
    };

    this.save([stored, ...this.grants]);
    return {
      grant: this.toSummary(stored, nowMs),
      code,
    };
  }

  list(target: RuntimeTarget): HostAccessGrantSummary[] {
    const key = machineRuntimeTargetKey(target);
    const nowMs = Date.now();
    return this.grants
      .filter((grant) => machineRuntimeTargetKey(grant.target) === key)
      .map((grant) => this.toSummary(grant, nowMs));
  }

  getById(grantId: string): StoredAccessGrant | undefined {
    return this.grants.find((g) => g.grantId === grantId);
  }

  /**
   * Matches a supplied Bearer token during POST /connection/claim against stored grant code hashes.
   * Returns `null` if the token is not a known grant code; throws explicit RuntimeError if matched
   * but revoked, expired, or claim limit reached.
   */
  matchForClaim(
    suppliedToken: Buffer,
    target: RuntimeTarget,
    claimingPublicKeySha256?: string,
  ): StoredAccessGrant | null {
    const suppliedHashBuf = Buffer.from(hashGrantCode(suppliedToken), 'utf8');
    const targetKey = machineRuntimeTargetKey(target);
    let matched: StoredAccessGrant | undefined;
    for (const grant of this.grants) {
      if (machineRuntimeTargetKey(grant.target) !== targetKey) continue;
      const expectedBuf = Buffer.from(grant.codeHash, 'utf8');
      if (
        suppliedHashBuf.length === expectedBuf.length &&
        timingSafeEqual(suppliedHashBuf, expectedBuf)
      ) {
        matched = grant;
        break;
      }
    }
    if (!matched) return null;

    const nowMs = Date.now();
    if (matched.revoked) {
      throw new RuntimeError(403, '该授权码已停用，无法配对', 'AUTH_GRANT_REVOKED');
    }
    if (matched.accessExpiresAt && Date.parse(matched.accessExpiresAt) <= nowMs) {
      throw new RuntimeError(401, '该临时授权码已到期，请向对方重新申请', 'AUTH_GRANT_EXPIRED');
    }
    if (matched.claimExpiresAt && Date.parse(matched.claimExpiresAt) <= nowMs) {
      throw new RuntimeError(401, '该授权码已过领取有效期，请重新生成', 'AUTH_GRANT_EXPIRED');
    }
    const alreadyBound =
      claimingPublicKeySha256 !== undefined &&
      matched.boundDeviceShas.includes(claimingPublicKeySha256);
    if (
      !alreadyBound &&
      matched.maxClaims !== null &&
      matched.boundDeviceShas.length >= matched.maxClaims
    ) {
      throw new RuntimeError(
        403,
        `该授权码已达到可绑定设备上限（${matched.maxClaims} 台）`,
        'AUTH_GRANT_CLAIM_LIMIT',
      );
    }
    return matched;
  }

  recordClaim(grantId: string, publicKeySha256: string): void {
    const idx = this.grants.findIndex((g) => g.grantId === grantId);
    if (idx === -1) return;
    const existing = this.grants[idx]!;
    if (existing.boundDeviceShas.includes(publicKeySha256)) return;
    const updated: StoredAccessGrant = {
      ...existing,
      boundDeviceShas: [...existing.boundDeviceShas, publicKeySha256],
    };
    const next = this.grants.map((g, i) => (i === idx ? updated : g));
    this.save(next);
  }

  updateExpiry(
    grantId: string,
    nextAccessExpiresAt: string,
    target: RuntimeTarget,
  ): HostAccessGrantSummary {
    const idx = this.grants.findIndex((g) => g.grantId === grantId);
    if (idx === -1) throw new RuntimeError(404, '授权码不存在', 'GRANT_NOT_FOUND');
    const existing = this.grants[idx]!;
    this.assertTarget(existing.target, target);
    if (existing.revoked) {
      throw new RuntimeError(409, '已停用的授权码不可延期，请重新生成', 'AUTH_GRANT_REVOKED');
    }
    if (existing.grantType !== 'temporary') {
      throw new RuntimeError(400, '永久授权无需设置到期时间', 'INVALID_GRANT_TYPE');
    }
    const nowMs = Date.now();
    const expiryMs = Date.parse(nextAccessExpiresAt);
    if (!Number.isFinite(expiryMs) || expiryMs <= nowMs + 1_000) {
      throw new RuntimeError(400, '新的到期时间必须晚于当前时间', 'INVALID_GRANT_EXPIRY');
    }
    const normalizedIso = new Date(expiryMs).toISOString();
    const updated: StoredAccessGrant = {
      ...existing,
      accessExpiresAt: normalizedIso,
      claimExpiresAt: normalizedIso,
    };
    const next = this.grants.map((g, i) => (i === idx ? updated : g));
    this.save(next);
    return this.toSummary(updated, nowMs);
  }

  revoke(grantId: string, target: RuntimeTarget): HostAccessGrantSummary {
    const idx = this.grants.findIndex((g) => g.grantId === grantId);
    if (idx === -1) throw new RuntimeError(404, '授权码不存在', 'GRANT_NOT_FOUND');
    const existing = this.grants[idx]!;
    this.assertTarget(existing.target, target);
    if (existing.revoked) return this.toSummary(existing);
    const nowIso = new Date().toISOString();
    const updated: StoredAccessGrant = {
      ...existing,
      revoked: true,
      revokedAt: nowIso,
    };
    const next = this.grants.map((g, i) => (i === idx ? updated : g));
    this.save(next);
    return this.toSummary(updated);
  }

  prune(target: RuntimeTarget): { removedCount: number } {
    const targetKey = machineRuntimeTargetKey(target);
    const nowMs = Date.now();
    const next: StoredAccessGrant[] = [];
    let removedCount = 0;
    for (const grant of this.grants) {
      if (machineRuntimeTargetKey(grant.target) !== targetKey) {
        next.push(grant);
        continue;
      }
      const status = computeGrantStatus(grant, nowMs);
      if (status === 'expired' || status === 'revoked') {
        removedCount += 1;
      } else {
        next.push(grant);
      }
    }
    if (removedCount > 0) this.save(next);
    return { removedCount };
  }
}
