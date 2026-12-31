import {
  createCipheriv,
  createHash,
  randomUUID,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  readSync,
  lstatSync,
  openSync,
  fstatSync,
  fsyncSync,
  closeSync,
  unlinkSync,
  constants,
} from 'node:fs';
import { join } from 'node:path';
import {
  codexPrivateConnectionContext,
  machineRuntimeTargetKey,
  parseCodexPrivateConnectionClaim,
  type CodexPrivateConnectionReply,
  type HostAccessGrantAgent,
  type HostAccessGrantDirection,
  type HostAccessGrantType,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  codexPrivateMachineTarget,
  codexPrivateConnectionRevokeIntent,
  parseCodexPrivateConnectionSelector,
  parseCodexPrivateConnectionRevoke,
  parseCodexPrivateConnectionOperation,
  type CodexPrivateConnectionStatus,
  type CodexPrivateConnectionRevoke,
  type CodexPrivateConnectionRevokeReceipt,
  type CodexPrivateConnectionUnknownReceipt,
} from './private-connection-contract.js';
import {
  assertPrivateFile,
  writePrivateFileSync,
  renamePrivateFileSync,
  protectWindowsStateFile,
  RuntimeError,
} from '@codex-manage/codex-adapter';

type Binding = {
  target: RuntimeTarget;
  publicKey: string;
  token: string;
  revoked: boolean;
  hostKeyAuthorized?: boolean;
  grantId?: string;
  grantType?: HostAccessGrantType;
  grantDirection?: HostAccessGrantDirection;
  grantLabel?: string;
  allowedAgents?: HostAccessGrantAgent[];
  expiresAt?: string;
  reciprocalPeerId?: string;
  reciprocalOrigin?: 'issued_via_reciprocal';
  reciprocalOperationId?: string;
};

export interface PrivateConnectionGrantContext {
  grantId?: string;
  grantType: HostAccessGrantType;
  grantDirection?: HostAccessGrantDirection;
  grantLabel?: string;
  allowedAgents: readonly HostAccessGrantAgent[];
  expiresAt: string | null;
  reciprocalPeerId?: string;
  reciprocalOrigin?: 'issued_via_reciprocal';
  reciprocalOperationId?: string;
}

export interface IssueReciprocalBindingInput {
  clientOperationId: string;
  peerPublicKey: string;
  reciprocalPeerId: string;
  grantType: HostAccessGrantType;
  allowedAgents: readonly HostAccessGrantAgent[];
  expiresAt: string | null;
  label?: string;
}

export interface IssueReciprocalBindingOutcome {
  reply: CodexPrivateConnectionReply;
  binding: CodexPrivateConnectionStatus;
  createdNewBinding: boolean;
}

export type PrivateConnectionAuthResult =
  | {
      ok: true;
      publicKeySha256: string;
      grantId?: string;
      grantType: HostAccessGrantType;
      grantDirection: HostAccessGrantDirection;
      grantLabel?: string;
      allowedAgents: readonly HostAccessGrantAgent[];
      expiresAt: string | null;
      reciprocalPeerId?: string;
      reciprocalOrigin?: 'issued_via_reciprocal';
    }
  | {
      ok: false;
      reason: 'expired';
      publicKeySha256: string;
      expiresAt: string;
    }
  | {
      ok: false;
      reason: 'invalid';
    };

const ALL_AGENTS: readonly HostAccessGrantAgent[] = ['codex', 'antigravity'];
const MAX_TIMEOUT_MS = 2_147_483_000;

/** Host-Key-authorized issuance, with a separate persistent credential per phone key.
 * The original Host access-token is never returned, rotated or copied to the phone.
 */
export class PrivateConnections {
  private readonly path: string;
  private bindings: Binding[] = [];
  private readonly directory: string;
  private operations: CodexPrivateConnectionRevokeReceipt[] = [];
  private uncertain: CodexPrivateConnectionRevoke | undefined;
  private unavailable = false;
  private readonly revokeListeners = new Set<(publicKeySha256: string) => void>();
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly evictedExpiredShas = new Set<string>();
  private readonly reciprocalOpCache = new Map<
    string,
    { inputSha256: string; outcome: IssueReciprocalBindingOutcome }
  >();
  private static readonly maximumBytes = 1024 * 1024;
  private static readonly maximumOperations = 1024;
  constructor(directory: string) {
    this.directory = directory;
    this.path = join(directory, 'private-connections-v1.json');
    this.load(); // Legacy v1 without operations is read without rewriting it.
    this.scheduleNextExpiry();
  }
  close(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
  }
  private scheduleNextExpiry(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
    const nowMs = Date.now();
    let earliestMs = Number.POSITIVE_INFINITY;
    for (const binding of this.bindings) {
      if (binding.revoked || !binding.expiresAt) continue;
      const expMs = Date.parse(binding.expiresAt);
      if (!Number.isFinite(expMs)) continue;
      const sha = this.keySha(binding.publicKey);
      if (expMs <= nowMs) {
        if (!this.evictedExpiredShas.has(sha)) {
          this.evictedExpiredShas.add(sha);
          this.notifyRevoked(sha);
        }
        continue;
      }
      this.evictedExpiredShas.delete(sha);
      if (expMs < earliestMs) earliestMs = expMs;
    }
    if (!Number.isFinite(earliestMs)) return;
    const delayMs = Math.min(Math.max(earliestMs - nowMs, 20), MAX_TIMEOUT_MS);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      this.scheduleNextExpiry();
    }, delayMs);
    if (typeof this.expiryTimer.unref === 'function') this.expiryTimer.unref();
  }
  private stateError(): RuntimeError {
    return new RuntimeError(
      503,
      '私有设备绑定保存结果待核对，请仅查询原操作',
      'PRIVATE_CONNECTION_STATE_UNCERTAIN',
    );
  }
  private certain(): void {
    if (this.unavailable) throw this.stateError();
  }
  private keySha(publicKey: string): string {
    const raw = Buffer.from(publicKey, 'base64url');
    if (raw.length !== 32 || raw.toString('base64url') !== publicKey)
      throw Error('Invalid private connection public key');
    return createHash('sha256').update(raw).digest('hex');
  }
  private digest(input: CodexPrivateConnectionRevoke): string {
    return createHash('sha256').update(codexPrivateConnectionRevokeIntent(input)).digest('hex');
  }
  private baseProjection(binding: Binding): CodexPrivateConnectionStatus {
    return {
      target: codexPrivateMachineTarget(binding.target),
      publicKeySha256: this.keySha(binding.publicKey),
      revoked: binding.revoked,
      hostKeyAuthorized: binding.hostKeyAuthorized === true,
    };
  }
  private projection(binding: Binding): CodexPrivateConnectionStatus {
    const base = this.baseProjection(binding);
    const hasGrantMeta =
      binding.grantId !== undefined ||
      binding.grantType !== undefined ||
      binding.grantDirection !== undefined ||
      binding.grantLabel !== undefined ||
      binding.allowedAgents !== undefined ||
      binding.expiresAt !== undefined ||
      binding.reciprocalPeerId !== undefined ||
      binding.reciprocalOrigin !== undefined;
    if (!hasGrantMeta) return base;
    const expired = Boolean(binding.expiresAt && Date.parse(binding.expiresAt) <= Date.now());
    return {
      ...base,
      ...(binding.grantId ? { grantId: binding.grantId } : {}),
      grantType: binding.grantType ?? 'permanent',
      ...(binding.grantDirection ? { grantDirection: binding.grantDirection } : {}),
      ...(binding.grantLabel ? { grantLabel: binding.grantLabel } : {}),
      allowedAgents: binding.allowedAgents ? [...binding.allowedAgents] : [...ALL_AGENTS],
      expiresAt: binding.expiresAt ?? null,
      expired,
      ...(binding.reciprocalPeerId ? { reciprocalPeerId: binding.reciprocalPeerId } : {}),
      ...(binding.reciprocalOrigin ? { reciprocalOrigin: binding.reciprocalOrigin } : {}),
    };
  }
  private current(input: RuntimeTarget, actual: RuntimeTarget): void {
    if (machineRuntimeTargetKey(input) !== machineRuntimeTargetKey(actual))
      throw new RuntimeError(409, '连接目标已变化');
  }
  private selected(sha: string, target: RuntimeTarget): Binding {
    const found = this.bindings.filter((binding) => this.keySha(binding.publicKey) === sha);
    if (found.length > 1) throw new RuntimeError(409, '设备绑定不唯一，请保留原状态');
    if (!found.length) throw new RuntimeError(404, '设备绑定不存在');
    const binding = found[0]!;
    this.current(binding.target, target);
    return binding;
  }
  private parse<T>(read: () => T): T {
    try {
      return read();
    } catch {
      throw new RuntimeError(400, '无效私有设备绑定请求');
    }
  }
  onRevoked(listener: (publicKeySha256: string) => void): () => void {
    this.revokeListeners.add(listener);
    return () => {
      this.revokeListeners.delete(listener);
    };
  }
  private notifyRevoked(publicKeySha256: string): void {
    for (const listener of this.revokeListeners) {
      try {
        listener(publicKeySha256);
      } catch {
        /* Eviction listeners must never corrupt committed revocation receipts. */
      }
    }
  }
  list(target: RuntimeTarget): CodexPrivateConnectionStatus[] {
    this.certain();
    const expectedKey = machineRuntimeTargetKey(target);
    return this.bindings
      .filter((binding) => machineRuntimeTargetKey(binding.target) === expectedKey)
      .map((binding) => this.projection(binding));
  }
  status(input: unknown, target: RuntimeTarget): CodexPrivateConnectionStatus {
    const selector = this.parse(() => parseCodexPrivateConnectionSelector(input));
    this.current(selector.target, target);
    this.certain();
    return this.projection(this.selected(selector.publicKeySha256, selector.target));
  }
  operation(
    input: unknown,
    target: RuntimeTarget,
  ): CodexPrivateConnectionRevokeReceipt | CodexPrivateConnectionUnknownReceipt {
    const query = this.parse(() => parseCodexPrivateConnectionOperation(input));
    this.current(query.target, target);
    if (this.unavailable) {
      // Read back the same atomic file, then re-sync it. A missing operation is not permission to replay.
      const unknown = this.uncertain;
      if (!unknown || unknown.clientOperationId !== query.clientOperationId)
        throw this.stateError();
      this.current(unknown.target, query.target);
      try {
        this.load(true);
        const saved = this.operations.find(
          (entry) => entry.clientOperationId === query.clientOperationId,
        );
        if (saved && saved.inputSha256 === this.digest(unknown)) {
          this.current(saved.binding.target, query.target);
          this.unavailable = false;
          this.uncertain = undefined;
          return structuredClone(saved);
        }
      } catch {
        /* Keep the original unknown ID and fail closed. */
      }
      return {
        clientOperationId: query.clientOperationId,
        inputSha256: this.digest(unknown),
        state: 'unknown',
      };
    }
    const saved = this.operations.find(
      (entry) => entry.clientOperationId === query.clientOperationId,
    );
    if (!saved) throw new RuntimeError(404, '原撤销操作尚无持久回执；不能据此重放');
    this.current(saved.binding.target, query.target);
    return structuredClone(saved);
  }
  revoke(input: unknown, target: RuntimeTarget): CodexPrivateConnectionRevokeReceipt {
    const intent = this.parse(() => parseCodexPrivateConnectionRevoke(input));
    this.current(intent.target, target);
    this.certain();
    const inputSha256 = this.digest(intent);
    const prior = this.operations.find(
      (entry) => entry.clientOperationId === intent.clientOperationId,
    );
    if (prior) {
      if (prior.inputSha256 !== inputSha256) throw new RuntimeError(409, '原操作标识的输入已改变');
      this.notifyRevoked(prior.binding.publicKeySha256);
      return structuredClone(prior);
    }
    const binding = this.selected(intent.publicKeySha256, intent.target);
    const next = this.bindings.map((value) =>
      value === binding ? { ...value, revoked: true } : value,
    );
    const receipt: CodexPrivateConnectionRevokeReceipt = {
      clientOperationId: intent.clientOperationId,
      inputSha256,
      state: 'confirmed',
      binding: { ...this.baseProjection(binding), revoked: true },
    };
    if (this.operations.length >= PrivateConnections.maximumOperations)
      throw new RuntimeError(429, '撤销回执数量已满；保留原回执');
    this.save(next, [...this.operations, receipt], intent);
    this.notifyRevoked(receipt.binding.publicKeySha256);
    return structuredClone(receipt);
  }
  updateBindingExpiry(
    publicKeySha256: string,
    nextExpiresAt: string,
    target: RuntimeTarget,
  ): CodexPrivateConnectionStatus {
    this.certain();
    const binding = this.selected(publicKeySha256, target);
    if (binding.revoked) throw new RuntimeError(409, '已撤销的设备绑定无法延期');
    if (binding.grantType !== 'temporary' && !binding.expiresAt) {
      throw new RuntimeError(400, '永久授权设备无需设置到期时间');
    }
    const expMs = Date.parse(nextExpiresAt);
    if (!Number.isFinite(expMs) || expMs <= Date.now() + 1_000) {
      throw new RuntimeError(400, '新的到期时间必须晚于当前时间');
    }
    const normalizedIso = new Date(expMs).toISOString();
    const updated: Binding = { ...binding, grantType: 'temporary', expiresAt: normalizedIso };
    const next = this.bindings.map((value) => (value === binding ? updated : value));
    this.save(next, this.operations);
    this.evictedExpiredShas.delete(publicKeySha256);
    this.scheduleNextExpiry();
    return this.projection(updated);
  }
  updateGrantBindingsExpiry(grantId: string, nextExpiresAt: string, target: RuntimeTarget): number {
    this.certain();
    const targetKey = machineRuntimeTargetKey(target);
    const expMs = Date.parse(nextExpiresAt);
    if (!Number.isFinite(expMs)) return 0;
    const normalizedIso = new Date(expMs).toISOString();
    let updatedCount = 0;
    const next = this.bindings.map((binding) => {
      if (
        !binding.revoked &&
        binding.grantId === grantId &&
        machineRuntimeTargetKey(binding.target) === targetKey
      ) {
        updatedCount += 1;
        this.evictedExpiredShas.delete(this.keySha(binding.publicKey));
        return { ...binding, grantType: 'temporary' as const, expiresAt: normalizedIso };
      }
      return binding;
    });
    if (updatedCount > 0) {
      this.save(next, this.operations);
      this.scheduleNextExpiry();
    }
    return updatedCount;
  }
  revokeByGrantId(grantId: string, target: RuntimeTarget): number {
    this.certain();
    const targetKey = machineRuntimeTargetKey(target);
    const revokedShas: string[] = [];
    const next = this.bindings.map((binding) => {
      if (
        !binding.revoked &&
        binding.grantId === grantId &&
        machineRuntimeTargetKey(binding.target) === targetKey
      ) {
        revokedShas.push(this.keySha(binding.publicKey));
        return { ...binding, revoked: true };
      }
      return binding;
    });
    if (revokedShas.length > 0) {
      this.save(next, this.operations);
      for (const sha of revokedShas) {
        this.notifyRevoked(sha);
      }
      this.scheduleNextExpiry();
    }
    return revokedShas.length;
  }
  markReciprocalPeer(
    publicKeySha256: string,
    reciprocalPeerId: string,
    target: RuntimeTarget,
  ): void {
    this.certain();
    const binding = this.selected(publicKeySha256, target);
    if (binding.revoked) {
      throw new RuntimeError(403, '此设备已撤销', 'DEVICE_REVOKED');
    }
    if (binding.reciprocalPeerId === reciprocalPeerId) return;
    if (binding.reciprocalPeerId && binding.reciprocalPeerId !== reciprocalPeerId) {
      throw new RuntimeError(409, '该入站绑定已关联其他反向节点', 'RECIPROCAL_ALREADY_BOUND');
    }
    const updated: Binding = { ...binding, reciprocalPeerId };
    const next = this.bindings.map((value) => (value === binding ? updated : value));
    this.save(next, this.operations);
  }
  /**
   * Dedicated reciprocal binding issuance path with explicit operation-ID idempotency,
   * strict ownership tracking (`createdNewBinding`), derived-origin tagging (never eligible
   * to initiate further reciprocal exchanges), and automatic superseding of stale active
   * reciprocal bindings for the same remote peer.
   */
  issueReciprocalBinding(
    input: IssueReciprocalBindingInput,
    target: RuntimeTarget,
  ): IssueReciprocalBindingOutcome {
    this.certain();
    const normalizedTarget = codexPrivateMachineTarget(target);
    let publicKeySha256: string;
    try {
      publicKeySha256 = this.keySha(input.peerPublicKey);
    } catch {
      throw new RuntimeError(400, '无效设备公钥');
    }
    if (input.grantType === 'temporary') {
      if (!input.expiresAt || !Number.isFinite(Date.parse(input.expiresAt))) {
        throw new RuntimeError(400, '临时反向授权缺少有效到期时间', 'INVALID_GRANT_EXPIRY');
      }
      if (Date.parse(input.expiresAt) <= Date.now() + 1_000) {
        throw new RuntimeError(400, '临时反向授权已到期', 'INVALID_GRANT_EXPIRY');
      }
    }
    const normalizedAllowed = [...new Set(input.allowedAgents)].filter(
      (a): a is HostAccessGrantAgent => a === 'codex' || a === 'antigravity',
    );
    if (normalizedAllowed.length === 0) {
      throw new RuntimeError(400, '请至少选择一个允许访问的客户端范围', 'INVALID_GRANT_SCOPE');
    }
    const normalizedExpiresAt =
      input.grantType === 'temporary' && input.expiresAt
        ? new Date(Date.parse(input.expiresAt)).toISOString()
        : null;
    const inputSha256 = createHash('sha256')
      .update(
        JSON.stringify({
          target: normalizedTarget,
          peerPublicKey: input.peerPublicKey,
          reciprocalPeerId: input.reciprocalPeerId,
          grantType: input.grantType,
          allowedAgents: [...normalizedAllowed].sort(),
          expiresAt: normalizedExpiresAt,
          label: input.label ?? null,
        }),
      )
      .digest('hex');

    const cached = this.reciprocalOpCache.get(input.clientOperationId);
    if (cached) {
      if (cached.inputSha256 !== inputSha256) {
        throw new RuntimeError(409, '原反向签发操作标识的输入已改变', 'OPERATION_INPUT_MISMATCH');
      }
      return structuredClone(cached.outcome);
    }

    // Check persisted bindings for duplicate operationId across restart
    const persistedByOp = this.bindings.find(
      (b) => b.reciprocalOperationId === input.clientOperationId,
    );
    if (persistedByOp) {
      if (
        this.keySha(persistedByOp.publicKey) !== publicKeySha256 ||
        persistedByOp.reciprocalPeerId !== input.reciprocalPeerId
      ) {
        throw new RuntimeError(409, '原反向签发操作标识的输入已改变', 'OPERATION_INPUT_MISMATCH');
      }
      if (persistedByOp.revoked) {
        throw new RuntimeError(403, '此反向绑定已撤销', 'DEVICE_REVOKED');
      }
    }

    const matches = this.bindings.filter(
      (binding) => this.keySha(binding.publicKey) === publicKeySha256,
    );
    if (matches.length > 1) throw new RuntimeError(409, '设备绑定不唯一，请保留原状态');
    const existing = matches[0];
    if (existing?.revoked) throw new RuntimeError(403, '此设备已撤销', 'DEVICE_REVOKED');
    if (existing && machineRuntimeTargetKey(existing.target) !== machineRuntimeTargetKey(target)) {
      throw new RuntimeError(409, '设备属于其他运行时身份');
    }
    if (
      existing &&
      (existing.reciprocalOrigin !== 'issued_via_reciprocal' ||
        existing.reciprocalPeerId !== input.reciprocalPeerId)
    ) {
      throw new RuntimeError(
        409,
        '该设备公钥已属于其他独立绑定，禁止反向签发就地改写',
        'BINDING_OWNERSHIP_CONFLICT',
      );
    }
    if (!existing && this.bindings.length >= 128) {
      throw new RuntimeError(429, '设备连接数量已满');
    }

    const existingExpired = Boolean(
      existing?.expiresAt && Date.parse(existing.expiresAt) <= Date.now(),
    );
    const createdNewBinding = !existing;
    const binding: Binding = {
      target: normalizedTarget,
      publicKey: input.peerPublicKey,
      token: !existing || existingExpired ? randomBytes(32).toString('base64url') : existing.token,
      revoked: false,
      hostKeyAuthorized: true,
      grantType: input.grantType,
      grantDirection: 'bidirectional',
      ...(input.label ? { grantLabel: input.label.trim().slice(0, 80) } : {}),
      allowedAgents: normalizedAllowed,
      ...(normalizedExpiresAt ? { expiresAt: normalizedExpiresAt } : {}),
      reciprocalPeerId: input.reciprocalPeerId,
      reciprocalOrigin: 'issued_via_reciprocal',
      reciprocalOperationId: input.clientOperationId,
    };

    const reply = this.encryptReplyForBinding(normalizedTarget, input.peerPublicKey, binding.token);

    // Supersede any older active reciprocal binding for the exact same remote peer (different pubkey)
    const supersededShas: string[] = [];
    const targetKey = machineRuntimeTargetKey(target);
    let next = this.bindings.map((value) => {
      if (existing && value === existing) return binding;
      if (
        !value.revoked &&
        value.reciprocalOrigin === 'issued_via_reciprocal' &&
        value.reciprocalPeerId === input.reciprocalPeerId &&
        machineRuntimeTargetKey(value.target) === targetKey &&
        this.keySha(value.publicKey) !== publicKeySha256
      ) {
        supersededShas.push(this.keySha(value.publicKey));
        return { ...value, revoked: true };
      }
      return value;
    });
    if (!existing) {
      next = [...next, binding];
    }

    this.save(next, this.operations);
    this.evictedExpiredShas.delete(publicKeySha256);
    for (const sha of supersededShas) {
      this.notifyRevoked(sha);
    }
    this.scheduleNextExpiry();

    const outcome: IssueReciprocalBindingOutcome = {
      reply,
      binding: this.projection(binding),
      createdNewBinding,
    };
    if (this.reciprocalOpCache.size >= 64) {
      const oldestKey = this.reciprocalOpCache.keys().next().value;
      if (oldestKey) this.reciprocalOpCache.delete(oldestKey);
    }
    this.reciprocalOpCache.set(input.clientOperationId, { inputSha256, outcome });
    return structuredClone(outcome);
  }
  private encryptReplyForBinding(
    target: RuntimeTarget,
    publicKey: string,
    tokenValue: string,
  ): CodexPrivateConnectionReply {
    const context = Buffer.from(codexPrivateConnectionContext(target, publicKey));
    const ephemeral = generateKeyPairSync('x25519');
    let secret: Buffer;
    try {
      const raw = Buffer.from(publicKey, 'base64url');
      if (raw.length !== 32 || raw.toString('base64url') !== publicKey) throw Error('Invalid key');
      secret = diffieHellman({
        privateKey: ephemeral.privateKey,
        publicKey: createPublicKey({
          key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw]),
          format: 'der',
          type: 'spki',
        }),
      });
    } catch {
      throw new RuntimeError(400, '无效设备公钥');
    }
    const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), context, 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(context);
    const ciphertext = Buffer.concat([
      cipher.update(tokenValue),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      version: 1,
      target,
      publicKey,
      ephemeralPublicKey: ephemeral.publicKey
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64url'),
      nonce: nonce.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
    };
  }
  private load(sync = false): void {
    let before;
    try {
      before = lstatSync(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !sync) {
        this.bindings = [];
        this.operations = [];
        return;
      }
      throw error;
    }
    assertPrivateFile(this.path);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      before.size > PrivateConnections.maximumBytes
    )
      throw Error('Invalid private connection state file');
    const fd = openSync(
      this.path,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
    let data: Buffer;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile())
        throw Error('Private state identity changed');
      data = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < data.length) {
        const count = readSync(fd, data, offset, data.length - offset, null);
        if (!count) throw Error('Private state truncated');
        offset += count;
      }
      if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0) throw Error('Private state grew');
      const after = fstatSync(fd);
      const current = lstatSync(this.path);
      if (
        [after, current].some(
          (entry) =>
            entry.dev !== before.dev ||
            entry.ino !== before.ino ||
            entry.size !== before.size ||
            entry.mtimeMs !== before.mtimeMs ||
            entry.ctimeMs !== before.ctimeMs ||
            entry.nlink !== 1,
        )
      )
        throw Error('Private state changed');
      assertPrivateFile(this.path);
      if (sync) {
        if (process.platform === 'win32') {
          // FlushFileBuffers needs a write-capable handle. Open existing only; never create/truncate here.
          const writer = openSync(this.path, constants.O_WRONLY);
          try {
            const actual = fstatSync(writer);
            if (
              actual.dev !== before.dev ||
              actual.ino !== before.ino ||
              actual.size !== before.size
            )
              throw Error('Private state changed before sync');
            assertPrivateFile(this.path);
            fsyncSync(writer);
          } finally {
            closeSync(writer);
          }
        } else fsyncSync(fd);
      }
    } finally {
      closeSync(fd);
    }
    const state = JSON.parse(data.toString()) as {
      version?: number;
      bindings?: Binding[];
      operations?: CodexPrivateConnectionRevokeReceipt[];
    };
    if (
      Object.keys(state).some((key) => !['version', 'bindings', 'operations'].includes(key)) ||
      state.version !== 1 ||
      !Array.isArray(state.bindings) ||
      state.bindings.length > 128 ||
      (state.operations !== undefined &&
        (!Array.isArray(state.operations) ||
          state.operations.length > PrivateConnections.maximumOperations))
    )
      throw Error('Invalid private connection state');
    for (const binding of state.bindings) {
      parseCodexPrivateConnectionClaim({
        version: 1,
        target: binding.target,
        publicKey: binding.publicKey,
      });
      this.keySha(binding.publicKey);
      if (
        !/^[A-Za-z0-9_-]{43}$/.test(binding.token) ||
        typeof binding.revoked !== 'boolean' ||
        (binding.hostKeyAuthorized !== undefined &&
          typeof binding.hostKeyAuthorized !== 'boolean') ||
        (binding.grantId !== undefined && typeof binding.grantId !== 'string') ||
        (binding.grantType !== undefined &&
          binding.grantType !== 'permanent' &&
          binding.grantType !== 'temporary') ||
        (binding.grantDirection !== undefined &&
          binding.grantDirection !== 'bidirectional' &&
          binding.grantDirection !== 'unidirectional') ||
        (binding.grantLabel !== undefined && typeof binding.grantLabel !== 'string') ||
        (binding.allowedAgents !== undefined &&
          (!Array.isArray(binding.allowedAgents) ||
            binding.allowedAgents.some((a) => a !== 'codex' && a !== 'antigravity'))) ||
        (binding.expiresAt !== undefined &&
          (typeof binding.expiresAt !== 'string' ||
            !Number.isFinite(Date.parse(binding.expiresAt)))) ||
        (binding.reciprocalPeerId !== undefined && typeof binding.reciprocalPeerId !== 'string') ||
        (binding.reciprocalOrigin !== undefined &&
          binding.reciprocalOrigin !== 'issued_via_reciprocal') ||
        (binding.reciprocalOperationId !== undefined &&
          typeof binding.reciprocalOperationId !== 'string')
      )
        throw Error('Invalid private connection credential');
    }
    const operations = state.operations ?? [];
    if (new Set(operations.map((entry) => entry.clientOperationId)).size !== operations.length)
      throw Error('Duplicate private revoke operation');
    for (const receipt of operations) {
      if (
        Object.keys(receipt).sort().join(',') !== 'binding,clientOperationId,inputSha256,state' ||
        receipt.state !== 'confirmed' ||
        Object.keys(receipt.binding).sort().join(',') !==
          'hostKeyAuthorized,publicKeySha256,revoked,target' ||
        receipt.binding.revoked !== true ||
        typeof receipt.binding.hostKeyAuthorized !== 'boolean'
      )
        throw Error('Invalid private revoke receipt');
      const intent = parseCodexPrivateConnectionRevoke({
        target: receipt.binding.target,
        publicKeySha256: receipt.binding.publicKeySha256,
        clientOperationId: receipt.clientOperationId,
      });
      if (receipt.inputSha256 !== this.digest(intent)) throw Error('Private revoke input changed');
      const matches = state.bindings.filter(
        (binding) => this.keySha(binding.publicKey) === receipt.binding.publicKeySha256,
      );
      if (
        matches.length !== 1 ||
        !matches[0]!.revoked ||
        receipt.binding.hostKeyAuthorized !== (matches[0]!.hostKeyAuthorized === true) ||
        machineRuntimeTargetKey(matches[0]!.target) !== machineRuntimeTargetKey(intent.target)
      )
        throw Error('Private revoke receipt not bound to revoked device');
    }
    if (sync) this.syncDirectory();
    this.bindings = state.bindings;
    this.operations = operations;
  }
  private syncDirectory(): void {
    // Windows uses the existing private file native owner/DACL writer and file flush; directory fsync is POSIX-only.
    if (process.platform === 'win32') return;
    const fd = openSync(
      this.directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      if (!fstatSync(fd).isDirectory()) throw Error('Invalid private state directory');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  private save(
    bindings: Binding[],
    operations: CodexPrivateConnectionRevokeReceipt[],
    intent?: CodexPrivateConnectionRevoke,
  ): void {
    this.certain();
    const bytes = Buffer.from(JSON.stringify({ version: 1, bindings, operations }));
    if (
      bytes.length > PrivateConnections.maximumBytes ||
      operations.length > PrivateConnections.maximumOperations
    )
      throw new RuntimeError(429, '私有设备状态已达上限；保留原回执');
    const temporary = this.path + '.tmp-' + randomUUID();
    try {
      writePrivateFileSync(temporary, bytes, {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      protectWindowsStateFile(temporary);
      assertPrivateFile(temporary);
      renamePrivateFileSync(temporary, this.path);
      this.syncDirectory();
      this.bindings = bindings;
      this.operations = operations;
    } catch {
      this.unavailable = true;
      this.uncertain = intent;
      // Even an exception from rename can follow a completed publication. Never keep accepting old RAM tokens.
      try {
        this.load();
      } catch {
        /* Remain unavailable; Host access-key still reaches operation queries. */
      }
      throw this.stateError();
    } finally {
      try {
        unlinkSync(temporary);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.unavailable = true;
      }
    }
  }
  authenticate(token: Buffer, target: RuntimeTarget): PrivateConnectionAuthResult {
    this.certain(); // 503 is transient; an uncertain save does not invalidate a normal device credential.
    const nowMs = Date.now();
    for (const binding of this.bindings) {
      const expected = Buffer.from(binding.token);
      const sha = this.keySha(binding.publicKey);
      if (
        !binding.revoked &&
        this.bindings.filter((value) => this.keySha(value.publicKey) === sha).length === 1 &&
        binding.hostKeyAuthorized === true &&
        token.length === expected.length &&
        timingSafeEqual(token, expected) &&
        machineRuntimeTargetKey(target) === machineRuntimeTargetKey(binding.target)
      ) {
        if (binding.expiresAt && Date.parse(binding.expiresAt) <= nowMs) {
          if (!this.evictedExpiredShas.has(sha)) {
            this.evictedExpiredShas.add(sha);
            this.notifyRevoked(sha);
          }
          return {
            ok: false,
            reason: 'expired',
            publicKeySha256: sha,
            expiresAt: binding.expiresAt,
          };
        }
        return {
          ok: true,
          publicKeySha256: sha,
          ...(binding.grantId ? { grantId: binding.grantId } : {}),
          grantType: binding.grantType ?? 'permanent',
          grantDirection: binding.grantDirection ?? 'unidirectional',
          ...(binding.grantLabel ? { grantLabel: binding.grantLabel } : {}),
          allowedAgents: binding.allowedAgents ? [...binding.allowedAgents] : [...ALL_AGENTS],
          expiresAt: binding.expiresAt ?? null,
          ...(binding.reciprocalPeerId ? { reciprocalPeerId: binding.reciprocalPeerId } : {}),
          ...(binding.reciprocalOrigin ? { reciprocalOrigin: binding.reciprocalOrigin } : {}),
        };
      }
    }
    return { ok: false, reason: 'invalid' };
  }
  identify(token: Buffer, target: RuntimeTarget): string | null {
    const auth = this.authenticate(token, target);
    return auth.ok ? auth.publicKeySha256 : null;
  }
  accepts(token: Buffer, target: RuntimeTarget): boolean {
    return this.identify(token, target) !== null;
  }
  claim(
    input: unknown,
    target: RuntimeTarget,
    grantContext?: PrivateConnectionGrantContext,
  ): CodexPrivateConnectionReply {
    this.certain();
    let claim;
    try {
      claim = parseCodexPrivateConnectionClaim(input);
    } catch {
      throw new RuntimeError(400, '无效连接请求');
    }
    if (machineRuntimeTargetKey(target) !== machineRuntimeTargetKey(claim.target))
      throw new RuntimeError(409, '连接目标已变化');
    // Preserve v1 HKDF/AAD bytes for existing clients. Account fields authenticate
    // the submitted claim as metadata; they do not identify the machine.
    const context = Buffer.from(codexPrivateConnectionContext(claim.target, claim.publicKey));
    let publicKeySha256;
    try {
      publicKeySha256 = this.keySha(claim.publicKey);
    } catch {
      throw new RuntimeError(400, '无效设备公钥');
    }
    const matches = this.bindings.filter(
      (binding) => this.keySha(binding.publicKey) === publicKeySha256,
    );
    if (matches.length > 1) throw new RuntimeError(409, '设备绑定不唯一，请保留原状态');
    const existing = matches[0];
    if (existing?.revoked) throw new RuntimeError(403, '此设备已撤销');
    if (existing && machineRuntimeTargetKey(existing.target) !== machineRuntimeTargetKey(target))
      throw new RuntimeError(409, '设备属于其他运行时身份');
    if (!existing && this.bindings.length >= 128) throw new RuntimeError(429, '设备连接数量已满');

    const applyGrantMetadata = (base: Binding): Binding => {
      if (!grantContext) {
        // Master Host Key claim grants full permanent unidirectional access (clears any prior grant metadata)
        const next: Binding = {
          target: base.target,
          publicKey: base.publicKey,
          token: base.token,
          revoked: false,
          hostKeyAuthorized: true,
        };
        return next;
      }
      const nextDirection: HostAccessGrantDirection =
        grantContext.grantDirection ?? 'unidirectional';
      const preservedReciprocalPeerId =
        grantContext.reciprocalPeerId ??
        (nextDirection === 'bidirectional' ? base.reciprocalPeerId : undefined);
      return {
        target: base.target,
        publicKey: base.publicKey,
        token: base.token,
        revoked: false,
        hostKeyAuthorized: true,
        ...(grantContext.grantId ? { grantId: grantContext.grantId } : {}),
        grantType: grantContext.grantType,
        grantDirection: nextDirection,
        ...(grantContext.grantLabel ? { grantLabel: grantContext.grantLabel } : {}),
        allowedAgents: [...grantContext.allowedAgents],
        ...(grantContext.expiresAt ? { expiresAt: grantContext.expiresAt } : {}),
        ...(preservedReciprocalPeerId ? { reciprocalPeerId: preservedReciprocalPeerId } : {}),
        ...(grantContext.reciprocalOrigin
          ? { reciprocalOrigin: grantContext.reciprocalOrigin }
          : {}),
        ...(grantContext.reciprocalOperationId
          ? { reciprocalOperationId: grantContext.reciprocalOperationId }
          : {}),
      };
    };

    const existingExpired = Boolean(
      existing?.expiresAt && Date.parse(existing.expiresAt) <= Date.now(),
    );
    const sameAgents = (
      a: readonly HostAccessGrantAgent[] | undefined,
      b: readonly HostAccessGrantAgent[] | undefined,
    ): boolean => {
      const sa = [...(a ?? ALL_AGENTS)].sort().join(',');
      const sb = [...(b ?? ALL_AGENTS)].sort().join(',');
      return sa === sb;
    };
    const grantChanged = Boolean(
      existing &&
      (existingExpired ||
        (grantContext &&
          (existing.grantId !== grantContext.grantId ||
            (existing.grantDirection ?? 'unidirectional') !==
              (grantContext.grantDirection ?? 'unidirectional') ||
            !sameAgents(existing.allowedAgents, grantContext.allowedAgents) ||
            existing.expiresAt !== (grantContext.expiresAt ?? undefined))) ||
        (!grantContext &&
          Boolean(
            existing.grantId ||
            existing.grantDirection ||
            existing.expiresAt ||
            existing.reciprocalOrigin,
          ))),
    );
    const binding: Binding = existing
      ? applyGrantMetadata({
          ...existing,
          token: existingExpired ? randomBytes(32).toString('base64url') : existing.token,
          hostKeyAuthorized: true,
        })
      : applyGrantMetadata({
          target: claim.target,
          publicKey: claim.publicKey,
          token: randomBytes(32).toString('base64url'),
          revoked: false,
          hostKeyAuthorized: true,
        });
    const ephemeral = generateKeyPairSync('x25519');
    let secret;
    try {
      const raw = Buffer.from(claim.publicKey, 'base64url');
      if (raw.length !== 32 || raw.toString('base64url') !== claim.publicKey)
        throw Error('Invalid key');
      secret = diffieHellman({
        privateKey: ephemeral.privateKey,
        publicKey: createPublicKey({
          key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw]),
          format: 'der',
          type: 'spki',
        }),
      });
    } catch {
      throw new RuntimeError(400, '无效设备公钥');
    }
    const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), context, 32));
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(context);
    const ciphertext = Buffer.concat([
      cipher.update(binding.token),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    if (!existing || !existing.hostKeyAuthorized || grantChanged) {
      const next = existing
        ? this.bindings.map((value) => (value === existing ? binding : value))
        : [...this.bindings, binding];
      this.save(next, this.operations);
      this.evictedExpiredShas.delete(publicKeySha256);
      this.scheduleNextExpiry();
    }
    return {
      version: 1,
      target: claim.target,
      publicKey: claim.publicKey,
      ephemeralPublicKey: ephemeral.publicKey
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64url'),
      nonce: nonce.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
    };
  }
}
