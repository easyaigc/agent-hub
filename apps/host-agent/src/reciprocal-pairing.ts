import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import { isIP } from 'node:net';
import {
  buildReciprocalProofTranscript,
  codexPrivateConnectionContext,
  machineRuntimeTargetKey,
  parseHostLocalAdminMachineTarget,
  type CodexPrivateConnectionReply,
  type HostAccessGrantAgent,
  type HostAccessGrantType,
  type HostLocalAdminMachineTarget,
  type HostReciprocalBindingIssuedResult,
  type NetworkMode,
  type ReciprocalPeerDescriptor,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  appendRuntimeDiagnostic,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  RuntimeError,
} from '@codex-manage/codex-adapter';
import {
  signWithHostPrivateKey,
  UnifiedPeerRegistry,
  verifyWithHostCertPem,
  type UnifiedPeerRoute,
} from '@codex-manage/service-runtime';
import { codexPrivateMachineTarget } from './private-connection-contract.js';
import type { HostTlsIdentity } from './host-identity-tls.js';
import type { PrivateConnectionAuthResult, PrivateConnections } from './private-connections.js';

const RECIPROCAL_CHALLENGE_TTL_MS = 60_000;
const MAX_PENDING_CHALLENGES = 64;
const MAX_CERT_PEM_BYTES = 16_384;
const MAX_RECIPROCAL_ENDPOINTS = 16;

type DeviceAuthOk = Extract<PrivateConnectionAuthResult, { ok: true }>;

interface PendingReciprocalChallenge {
  challengeId: string;
  challengeNonce: string;
  devicePubSha: string;
  requesterTarget: HostLocalAdminMachineTarget;
  privKeyPem: string;
  pubKeyBase64Url: string;
  grantId?: string;
  grantType: HostAccessGrantType;
  grantLabel?: string;
  allowedAgents: readonly HostAccessGrantAgent[];
  expiresAt: string | null;
  expiresAtMs: number;
}

export interface ReciprocalPrepareResponse {
  version: 1;
  challengeId: string;
  challengeNonce: string;
  target: HostLocalAdminMachineTarget;
  publicKey: string;
  grantId?: string;
  grantType: HostAccessGrantType;
  allowedAgents: readonly HostAccessGrantAgent[];
  expiresAt: string | null;
  grantLabel?: string;
}

export interface ReciprocalCompleteResponse {
  version: 1;
  completed: true;
  peerId: string;
  devicePublicKeySha256: string;
  preservedExistingStrongerCredential?: boolean;
}

function sha256OfPubBase64Url(publicKey: string): string {
  return createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex');
}

function normalizeRemoteIp(remoteAddress: string | undefined): string | null {
  if (!remoteAddress) return null;
  const trimmed = remoteAddress.trim().replace(/^\[|\]$/g, '');
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice(7);
  }
  return trimmed.split('%')[0] ?? null;
}

function isAllowedPrivateReciprocalHost(hostname: string, allowLoopback: boolean): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const kind = isIP(host);
  if (kind === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    if (a === 127) return allowLoopback;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT
    return false;
  }
  if (kind === 6) {
    const lower = host.toLowerCase();
    if (lower === '::1') return allowLoopback;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    return false;
  }
  return host.endsWith('.ts.net') || host.endsWith('.local');
}

function classifyReciprocalRouteKind(hostname: string): 'lan' | 'tailscale' | 'bonjour' {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    host.endsWith('.ts.net') ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    host.startsWith('fd7a:115c:a1e0:')
  ) {
    return 'tailscale';
  }
  if (host.endsWith('.local')) return 'bonjour';
  return 'lan';
}

/**
 * Strictly canonicalizes and filters reciprocal HTTPS endpoints:
 * - Rejects non-https, userinfo, non-root paths, query, fragment, public IPs, and loopback (unless test override).
 * - Preserves LAN + Tailscale diversity and prioritizes the endpoint matching the actual observed socket IP.
 */
export function sanitizeReciprocalEndpoints(
  rawEndpoints: readonly unknown[],
  options: {
    allowLoopback?: boolean;
    observedRemoteAddress?: string;
    maxCount?: number;
  } = {},
): UnifiedPeerRoute[] {
  const allowLoopback = options.allowLoopback === true;
  const maxCount = options.maxCount ?? MAX_RECIPROCAL_ENDPOINTS;
  const observedIp = normalizeRemoteIp(options.observedRemoteAddress);

  const seen = new Set<string>();
  const matchedRemote: UnifiedPeerRoute[] = [];
  const lanRoutes: UnifiedPeerRoute[] = [];
  const tailscaleRoutes: UnifiedPeerRoute[] = [];
  const bonjourRoutes: UnifiedPeerRoute[] = [];

  for (const item of rawEndpoints) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 512) continue;
    let parsed: URL;
    try {
      parsed = new URL(item.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    if (parsed.username || parsed.password) continue;
    if (parsed.pathname !== '/' && parsed.pathname !== '') continue;
    if (parsed.search || parsed.hash) continue;
    const portNum = parsed.port ? Number(parsed.port) : 443;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) continue;
    if (!isAllowedPrivateReciprocalHost(parsed.hostname, allowLoopback)) continue;

    const origin = parsed.origin;
    if (seen.has(origin)) continue;
    seen.add(origin);

    const kind = classifyReciprocalRouteKind(parsed.hostname);
    const route: UnifiedPeerRoute = { kind, endpoint: origin, active: false };
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '');
    if (observedIp && bareHost === observedIp) {
      matchedRemote.push(route);
    } else if (kind === 'tailscale') {
      tailscaleRoutes.push(route);
    } else if (kind === 'bonjour') {
      bonjourRoutes.push(route);
    } else {
      lanRoutes.push(route);
    }
  }

  // Ensure both LAN and Tailscale diversity survive bounding
  const out: UnifiedPeerRoute[] = [];
  const pushBounded = (list: UnifiedPeerRoute[], limit?: number) => {
    let added = 0;
    for (const r of list) {
      if (out.length >= maxCount) break;
      if (limit !== undefined && added >= limit) break;
      out.push(r);
      added += 1;
    }
  };
  pushBounded(matchedRemote);
  pushBounded(lanRoutes, Math.max(4, maxCount - Math.min(tailscaleRoutes.length, 4)));
  pushBounded(tailscaleRoutes);
  pushBounded(bonjourRoutes);

  if (out.length > 0) {
    out[0]!.active = true;
  }
  return out;
}

export function decryptCodexPrivateConnectionReply(
  reply: CodexPrivateConnectionReply,
  clientPrivateKeyPem: string,
  expectedPublicKeyBase64Url: string,
): string {
  if (reply.version !== 1 || reply.publicKey !== expectedPublicKeyBase64Url) {
    throw new RuntimeError(400, '配对响应版本或设备公钥不匹配', 'RECIPROCAL_REPLY_INVALID');
  }
  const ephRaw = Buffer.from(reply.ephemeralPublicKey, 'base64url');
  if (ephRaw.length !== 32 || ephRaw.toString('base64url') !== reply.ephemeralPublicKey) {
    throw new RuntimeError(400, '无效服务端临时公钥', 'RECIPROCAL_REPLY_INVALID');
  }
  try {
    const secret = diffieHellman({
      privateKey: createPrivateKey(clientPrivateKeyPem),
      publicKey: createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), ephRaw]),
        format: 'der',
        type: 'spki',
      }),
    });
    const context = Buffer.from(codexPrivateConnectionContext(reply.target, reply.publicKey));
    const key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), context, 32));
    const nonce = Buffer.from(reply.nonce, 'base64url');
    const combined = Buffer.from(reply.ciphertext, 'base64url');
    if (nonce.length !== 12 || combined.length < 17) {
      throw new Error('Invalid ciphertext length');
    }
    const ciphertext = combined.subarray(0, combined.length - 16);
    const tag = combined.subarray(combined.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(context);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    if (!/^[A-Za-z0-9_-]{43}$/.test(plain)) {
      throw new Error('Invalid decrypted token format');
    }
    return plain;
  } catch (err) {
    if (err instanceof RuntimeError) throw err;
    throw new RuntimeError(400, '解密反向设备凭据失败', 'RECIPROCAL_REPLY_INVALID');
  }
}

function sanitizeDisplayName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) cleaned += ch;
  }
  const trimmed = cleaned.trim().slice(0, 80);
  return trimmed || fallback;
}

function normalizePlatform(raw: unknown): ReciprocalPeerDescriptor['platform'] {
  return raw === 'darwin' || raw === 'win32' || raw === 'linux' ? raw : 'unknown';
}

export interface ReciprocalPairingControllerOptions {
  directory: string;
  hostName: () => string;
  target: () => RuntimeTarget;
  privateConnections: PrivateConnections;
  loadTlsIdentity: () => Promise<HostTlsIdentity>;
  getDirectEndpoints: () => readonly string[];
  getRelayConfig: () => {
    networkMode: NetworkMode;
    relayUrl: string | null;
    roomId: string | null;
    configRevision: number;
  };
  supportsAntigravity: () => boolean;
  getUnifiedRegistry: () => UnifiedPeerRegistry;
  allowLoopbackEndpoints?: boolean;
}

export class ReciprocalPairingController {
  private readonly pendingChallenges = new Map<string, PendingReciprocalChallenge>();

  constructor(private readonly options: ReciprocalPairingControllerOptions) {}

  private purgeExpiredChallenges(nowMs = Date.now()): void {
    for (const [key, item] of this.pendingChallenges) {
      if (item.expiresAtMs <= nowMs) {
        this.pendingChallenges.delete(key);
      }
    }
  }

  private assertOriginBidirectionalDevice(auth: DeviceAuthOk): void {
    if (
      auth.grantDirection !== 'bidirectional' ||
      auth.reciprocalOrigin === 'issued_via_reciprocal'
    ) {
      throw new RuntimeError(
        403,
        '当前授权不允许发起双向反向交换（仅原始双向授权码可用）',
        'RECIPROCAL_NOT_ALLOWED',
      );
    }
  }

  /**
   * B-side (called over Local Admin IPC only):
   * Issues a dedicated reciprocal inbound binding on this Host for peer A and signs a full TLS
   * Proof-of-Possession transcript covering challenge, identities, policy, routes, and ciphertext.
   */
  async issueLocalBinding(input: {
    clientOperationId: string;
    peerTarget: HostLocalAdminMachineTarget;
    peerPublicKey: string;
    challengeId: string;
    challengeNonce: string;
    grantType: HostAccessGrantType;
    allowedAgents: readonly HostAccessGrantAgent[];
    expiresAt: string | null;
    label?: string;
    peerName?: string;
  }): Promise<HostReciprocalBindingIssuedResult> {
    const currentTarget = this.options.target();
    const issuerTarget = codexPrivateMachineTarget(currentTarget);
    if (input.peerTarget.hostId === issuerTarget.hostId) {
      throw new RuntimeError(400, '不可向本机自身签发反向绑定', 'SELF_RECIPROCAL_FORBIDDEN');
    }
    const peerId = machineRuntimeTargetKey(input.peerTarget);
    const defaultLabel = input.peerName
      ? `双向互配 · ${sanitizeDisplayName(input.peerName, input.peerTarget.hostId.slice(0, 8))}`
      : `双向互配 · ${input.peerTarget.hostId.slice(0, 8)}`;
    const resolvedLabel = input.label?.trim()
      ? `${input.label.trim()}（双向互配）`.slice(0, 80)
      : defaultLabel;

    const tlsIdentity = await this.options.loadTlsIdentity();
    const relayCfg = this.options.getRelayConfig();
    const allowLoopback = this.options.allowLoopbackEndpoints === true;

    // Topology isolation: in pure relay mode, NEVER advertise local LAN endpoints.
    const rawEndpoints =
      relayCfg.networkMode === 'relay' ? [] : [...this.options.getDirectEndpoints()];
    const sanitizedRoutes = sanitizeReciprocalEndpoints(rawEndpoints, { allowLoopback });
    const endpoints = sanitizedRoutes.map((r) => r.endpoint);
    const relayRoomId =
      relayCfg.networkMode !== 'direct' && relayCfg.roomId ? relayCfg.roomId : undefined;
    const supportsAntigravity = this.options.supportsAntigravity();
    const normalizedPlatform = normalizePlatform(process.platform);

    const issued = this.options.privateConnections.issueReciprocalBinding(
      {
        clientOperationId: input.clientOperationId,
        peerPublicKey: input.peerPublicKey,
        reciprocalPeerId: peerId,
        grantType: input.grantType,
        allowedAgents: input.allowedAgents,
        expiresAt: input.expiresAt,
        label: resolvedLabel,
      },
      currentTarget,
    );

    const transcript = buildReciprocalProofTranscript({
      version: 1,
      challengeId: input.challengeId,
      challengeNonce: input.challengeNonce,
      requesterTarget: {
        agentId: 'codex',
        hostId: input.peerTarget.hostId,
        workspaceId: input.peerTarget.workspaceId,
        runtimeId: input.peerTarget.runtimeId,
      },
      requesterPublicKey: input.peerPublicKey,
      issuerTarget: {
        agentId: 'codex',
        hostId: issuerTarget.hostId,
        workspaceId: issuerTarget.workspaceId,
        runtimeId: issuerTarget.runtimeId,
      },
      issuerFingerprint: tlsIdentity.fingerprint,
      grantType: input.grantType,
      allowedAgents: input.allowedAgents,
      expiresAt: issued.binding.expiresAt ?? null,
      endpoints,
      ...(relayRoomId ? { relayRoomId } : {}),
      supportsAntigravity,
      reply: issued.reply,
    });

    const sig = signWithHostPrivateKey(tlsIdentity.keyPem, transcript);

    return {
      peer: {
        name: sanitizeDisplayName(this.options.hostName(), 'Agent Hub Host'),
        platform: normalizedPlatform,
        target: issuerTarget,
        fingerprint: tlsIdentity.fingerprint,
        certPem: tlsIdentity.certPem,
        endpoints,
        supportsAntigravity,
        ...(relayRoomId ? { relayRoomId } : {}),
      },
      reply: issued.reply,
      identityProof: sig.toString('base64url'),
      binding: issued.binding,
      createdNewBinding: issued.createdNewBinding,
    };
  }

  /**
   * A-side: POST /v1/private-connections/reciprocal/prepare?hostId=...
   */
  prepare(
    authenticatedDevice: DeviceAuthOk,
    rawBody: unknown,
    currentTarget: RuntimeTarget,
  ): ReciprocalPrepareResponse {
    this.assertOriginBidirectionalDevice(authenticatedDevice);
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new RuntimeError(400, '无效双向准备请求');
    }
    const bodyObj = rawBody as Record<string, unknown>;
    if (bodyObj.version !== 1) {
      throw new RuntimeError(400, '不支持的双向准备协议版本');
    }
    let reqTarget: HostLocalAdminMachineTarget;
    try {
      reqTarget = parseHostLocalAdminMachineTarget(bodyObj.target);
    } catch {
      throw new RuntimeError(400, '无效双向准备目标');
    }
    const machineTarget = codexPrivateMachineTarget(currentTarget);
    if (machineRuntimeTargetKey(reqTarget) !== machineRuntimeTargetKey(machineTarget)) {
      throw new RuntimeError(409, '连接目标已变化', 'TARGET_MISMATCH');
    }

    const nowMs = Date.now();
    this.purgeExpiredChallenges(nowMs);
    if (this.pendingChallenges.size >= MAX_PENDING_CHALLENGES) {
      throw new RuntimeError(429, '双向配对请求过于频繁，请稍后重试', 'RECIPROCAL_BUSY');
    }

    // Reuse existing non-revoked X25519 keypair when renewing an already-linked peer to avoid
    // accumulating duplicate slots on B; otherwise generate a fresh keypair.
    let privKeyPem: string | undefined;
    let pubKeyBase64Url: string | undefined;
    if (authenticatedDevice.reciprocalPeerId) {
      try {
        const reg = this.options.getUnifiedRegistry();
        const existingCred = reg.resolveCredentialRecord(authenticatedDevice.reciprocalPeerId);
        if (
          existingCred?.authKind === 'device-token-v1' &&
          existingCred.x25519PrivateKeyPem &&
          existingCred.x25519PublicKeyBase64Url &&
          /^[A-Za-z0-9_-]{43}$/.test(existingCred.x25519PublicKeyBase64Url)
        ) {
          privKeyPem = existingCred.x25519PrivateKeyPem;
          pubKeyBase64Url = existingCred.x25519PublicKeyBase64Url;
        }
      } catch {
        /* Fall back to fresh keypair generation. */
      }
    }
    if (!privKeyPem || !pubKeyBase64Url) {
      const pair = generateKeyPairSync('x25519');
      privKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      pubKeyBase64Url = pair.publicKey
        .export({ format: 'der', type: 'spki' })
        .subarray(-32)
        .toString('base64url');
    }

    const challengeId = randomUUID();
    const challengeNonce = randomBytes(32).toString('base64url');
    const key = `${authenticatedDevice.publicKeySha256}:${challengeId}`;
    this.pendingChallenges.set(key, {
      challengeId,
      challengeNonce,
      devicePubSha: authenticatedDevice.publicKeySha256,
      requesterTarget: machineTarget,
      privKeyPem,
      pubKeyBase64Url,
      ...(authenticatedDevice.grantId ? { grantId: authenticatedDevice.grantId } : {}),
      grantType: authenticatedDevice.grantType,
      ...(authenticatedDevice.grantLabel ? { grantLabel: authenticatedDevice.grantLabel } : {}),
      allowedAgents: [...authenticatedDevice.allowedAgents],
      expiresAt: authenticatedDevice.expiresAt,
      expiresAtMs: nowMs + RECIPROCAL_CHALLENGE_TTL_MS,
    });

    return {
      version: 1,
      challengeId,
      challengeNonce,
      target: machineTarget,
      publicKey: pubKeyBase64Url,
      ...(authenticatedDevice.grantId ? { grantId: authenticatedDevice.grantId } : {}),
      grantType: authenticatedDevice.grantType,
      allowedAgents: [...authenticatedDevice.allowedAgents],
      expiresAt: authenticatedDevice.expiresAt,
      ...(authenticatedDevice.grantLabel ? { grantLabel: authenticatedDevice.grantLabel } : {}),
    };
  }

  /**
   * A-side: POST /v1/private-connections/reciprocal/complete?hostId=...
   */
  async complete(
    authenticatedDevice: DeviceAuthOk,
    rawBody: unknown,
    currentTarget: RuntimeTarget,
    context: {
      transport: 'direct' | 'relay' | 'p2p';
      remoteAddress?: string;
    },
  ): Promise<ReciprocalCompleteResponse> {
    this.assertOriginBidirectionalDevice(authenticatedDevice);
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new RuntimeError(400, '无效双向完成请求');
    }
    const bodyObj = rawBody as Record<string, unknown>;
    if (bodyObj.version !== 1 || typeof bodyObj.challengeId !== 'string') {
      throw new RuntimeError(400, '无效双向完成请求参数');
    }
    let reqTarget: HostLocalAdminMachineTarget;
    try {
      reqTarget = parseHostLocalAdminMachineTarget(bodyObj.target);
    } catch {
      throw new RuntimeError(400, '无效双向完成目标');
    }
    const machineTarget = codexPrivateMachineTarget(currentTarget);
    if (machineRuntimeTargetKey(reqTarget) !== machineRuntimeTargetKey(machineTarget)) {
      throw new RuntimeError(409, '连接目标已变化', 'TARGET_MISMATCH');
    }

    this.purgeExpiredChallenges();
    const challengeKey = `${authenticatedDevice.publicKeySha256}:${bodyObj.challengeId}`;
    const pending = this.pendingChallenges.get(challengeKey);
    if (!pending) {
      throw new RuntimeError(
        409,
        '双向配对挑战不存在或已过期，请重新发起',
        'RECIPROCAL_CHALLENGE_EXPIRED',
      );
    }
    // Single-use atomic consumption
    this.pendingChallenges.delete(challengeKey);

    // Parse peer descriptor
    const peerRaw = bodyObj.peer as Record<string, unknown> | undefined;
    const replyRaw = bodyObj.reply as CodexPrivateConnectionReply | undefined;
    const identityProof = bodyObj.identityProof;
    if (
      !peerRaw ||
      typeof peerRaw !== 'object' ||
      Array.isArray(peerRaw) ||
      !replyRaw ||
      typeof replyRaw !== 'object' ||
      Array.isArray(replyRaw) ||
      typeof identityProof !== 'string' ||
      identityProof.length < 32 ||
      identityProof.length > 2048
    ) {
      throw new RuntimeError(400, '反向配对载荷格式无效');
    }

    let peerTarget: HostLocalAdminMachineTarget;
    try {
      peerTarget = parseHostLocalAdminMachineTarget(peerRaw.target);
    } catch {
      throw new RuntimeError(400, '无效对端机器目标');
    }
    if (peerTarget.hostId === machineTarget.hostId) {
      throw new RuntimeError(400, '禁止将本机自身注册为反向节点', 'SELF_RECIPROCAL_FORBIDDEN');
    }

    const peerId = machineRuntimeTargetKey(peerTarget);
    if (authenticatedDevice.reciprocalPeerId && authenticatedDevice.reciprocalPeerId !== peerId) {
      throw new RuntimeError(
        409,
        '当前入站绑定已关联其他反向节点，禁止注入多台设备',
        'RECIPROCAL_ALREADY_BOUND',
      );
    }

    const declaredFp =
      typeof peerRaw.fingerprint === 'string' ? peerRaw.fingerprint.trim().toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(declaredFp)) {
      throw new RuntimeError(400, '无效对端证书指纹');
    }
    const certPem = typeof peerRaw.certPem === 'string' ? peerRaw.certPem : '';
    if (
      !certPem ||
      Buffer.byteLength(certPem, 'utf8') > MAX_CERT_PEM_BYTES ||
      !certPem.includes('-----BEGIN CERTIFICATE-----')
    ) {
      throw new RuntimeError(400, '无效对端 X.509 证书');
    }

    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(certPem);
    } catch {
      throw new RuntimeError(400, '解析对端 X.509 证书失败');
    }
    const actualFp = createHash('sha256').update(x509.raw).digest('hex');
    if (actualFp !== declaredFp) {
      throw new RuntimeError(403, '对端证书实际指纹与声明值不匹配', 'TLS_MISMATCH');
    }
    const validFromMs = Date.parse(x509.validFrom);
    const validToMs = Date.parse(x509.validTo);
    const nowMs = Date.now();
    if (
      !Number.isFinite(validFromMs) ||
      !Number.isFinite(validToMs) ||
      nowMs < validFromMs - 60_000 ||
      nowMs > validToMs
    ) {
      throw new RuntimeError(403, '对端 TLS 证书尚未生效或已过期', 'TLS_CERT_EXPIRED');
    }
    const selfTls = await this.options.loadTlsIdentity();
    if (actualFp === selfTls.fingerprint.toLowerCase()) {
      throw new RuntimeError(
        409,
        '对端证书指纹与本机相同，拒绝自环或克隆身份',
        'PEER_IDENTITY_CONFLICT',
      );
    }

    const rawEndpoints = Array.isArray(peerRaw.endpoints) ? peerRaw.endpoints : [];
    const peerEndpointsForTranscript = rawEndpoints.filter(
      (e): e is string => typeof e === 'string',
    );
    const peerRelayRoomId =
      typeof peerRaw.relayRoomId === 'string' && peerRaw.relayRoomId.trim()
        ? peerRaw.relayRoomId.trim()
        : undefined;
    const supportsAntigravity = peerRaw.supportsAntigravity === true;

    // Verify full PoP signature bound to challenge, identities, policy, routes, and encrypted reply
    const transcript = buildReciprocalProofTranscript({
      version: 1,
      challengeId: pending.challengeId,
      challengeNonce: pending.challengeNonce,
      requesterTarget: {
        agentId: 'codex',
        hostId: pending.requesterTarget.hostId,
        workspaceId: pending.requesterTarget.workspaceId,
        runtimeId: pending.requesterTarget.runtimeId,
      },
      requesterPublicKey: pending.pubKeyBase64Url,
      issuerTarget: {
        agentId: 'codex',
        hostId: peerTarget.hostId,
        workspaceId: peerTarget.workspaceId,
        runtimeId: peerTarget.runtimeId,
      },
      issuerFingerprint: actualFp,
      grantType: pending.grantType,
      allowedAgents: pending.allowedAgents,
      expiresAt: pending.expiresAt,
      endpoints: peerEndpointsForTranscript,
      ...(peerRelayRoomId ? { relayRoomId: peerRelayRoomId } : {}),
      supportsAntigravity,
      reply: replyRaw,
    });
    const verified = verifyWithHostCertPem(
      x509.toString(),
      transcript,
      Buffer.from(identityProof, 'base64url'),
    );
    if (!verified.ok || verified.fingerprint !== actualFp) {
      throw new RuntimeError(403, '对端 TLS 持有证明验签失败', 'RECIPROCAL_PROOF_INVALID');
    }

    // Validate reply target matches issuer target and decrypt Token_A->B
    if (
      !replyRaw.target ||
      machineRuntimeTargetKey(replyRaw.target) !== peerId ||
      replyRaw.publicKey !== pending.pubKeyBase64Url
    ) {
      throw new RuntimeError(400, '反向配对密文目标或公钥不匹配', 'RECIPROCAL_REPLY_INVALID');
    }
    const deviceToken = decryptCodexPrivateConnectionReply(
      replyRaw,
      pending.privKeyPem,
      pending.pubKeyBase64Url,
    );

    // Sanitize routes strictly according to transport & topology privacy rules
    const selfRelayCfg = this.options.getRelayConfig();
    const matchedRelayRoute =
      selfRelayCfg.networkMode !== 'direct' &&
      selfRelayCfg.relayUrl &&
      selfRelayCfg.roomId &&
      peerRelayRoomId &&
      peerRelayRoomId === selfRelayCfg.roomId
        ? {
            relayUrl: selfRelayCfg.relayUrl,
            roomId: selfRelayCfg.roomId,
            configRevision: selfRelayCfg.configRevision,
            active: true,
          }
        : undefined;

    const directRoutes =
      context.transport === 'relay' || selfRelayCfg.networkMode === 'relay'
        ? []
        : sanitizeReciprocalEndpoints(peerEndpointsForTranscript, {
            allowLoopback: this.options.allowLoopbackEndpoints === true,
            ...(context.remoteAddress ? { observedRemoteAddress: context.remoteAddress } : {}),
          });

    if (directRoutes.length === 0 && !matchedRelayRoute) {
      throw new RuntimeError(
        400,
        context.transport === 'relay' || selfRelayCfg.networkMode === 'relay'
          ? '对端不在当前中继房间内，无法建立中继反向连接'
          : '对端未提供有效的私有局域网或尾网连接地址',
        'RECIPROCAL_NO_USABLE_ROUTES',
      );
    }

    const peerName = sanitizeDisplayName(peerRaw.name, `Host ${peerTarget.hostId.slice(0, 8)}`);
    const pubShaA = sha256OfPubBase64Url(pending.pubKeyBase64Url);
    const canonicalCertPem = x509.toString();
    const registry = this.options.getUnifiedRegistry();

    // Atomic locked identity conflict check + certificate/credential/peer commit
    let preservedExistingStrongerCredential = false;
    let certPath: string;
    registry.withRegistryLock(() => {
      const existingPeers = registry.listPeers();
      for (const existing of existingPeers) {
        if (existing.agentId !== 'codex') continue;
        if (existing.id === peerId || existing.target.hostId === peerTarget.hostId) {
          const pinned = (existing.trustedFingerprint ?? existing.fingerprint).toLowerCase();
          if (pinned && pinned !== actualFp) {
            throw new RuntimeError(
              409,
              '本机已存在同 Host ID 但证书指纹不同的受信节点，拒绝双向覆盖',
              'PEER_IDENTITY_CONFLICT',
            );
          }
        }
      }

      const existingSamePeer = existingPeers.find((p) => p.id === peerId);
      const existingIsActivePermanent =
        existingSamePeer &&
        existingSamePeer.authorizationStatus === 'authorized' &&
        existingSamePeer.authKind === 'device-token-v1' &&
        existingSamePeer.authorizationMeta?.grantType !== 'temporary' &&
        !existingSamePeer.authorizationMeta?.expiresAt &&
        pending.grantType === 'temporary';

      certPath = registry.saveCertificatePem(peerTarget.hostId, canonicalCertPem);

      if (existingIsActivePermanent) {
        // Protect existing permanent full-access peer from silent downgrade to a temporary reciprocal grant
        preservedExistingStrongerCredential = true;
        return;
      }

      // Note: Do NOT fabricate `lastVerifiedAt` before an actual A->B workspace probe succeeds.
      registry.upsertPeer(
        {
          id: peerId,
          agentId: 'codex',
          name: peerName,
          target: peerTarget,
          connectionMode: 'host-key',
          fingerprint: actualFp,
          trustedFingerprint: actualFp,
          certificatePath: certPath,
          certificateChanged: false,
          routes: directRoutes,
          ...(matchedRelayRoute ? { relayRoute: matchedRelayRoute } : {}),
          ...(supportsAntigravity ? { supportsAntigravity: true } : {}),
          authorizationMeta: {
            grantType: pending.grantType,
            direction: 'bidirectional',
            ...(pending.grantLabel ? { grantLabel: pending.grantLabel } : {}),
            allowedAgents: [...pending.allowedAgents],
            expiresAt: pending.expiresAt,
          },
          capabilities: [],
          authorizationStatus: 'authorized',
          authKind: 'device-token-v1',
          devicePublicKeySha256: pubShaA,
        },
        {
          deviceToken,
          x25519PrivateKeyPem: pending.privKeyPem,
          x25519PublicKeyBase64Url: pending.pubKeyBase64Url,
          replaceRoutes: true,
        },
      );
    });

    // Harden Windows DACL on unified peer registry files when written by Host Agent
    if (process.platform === 'win32') {
      try {
        protectWindowsStateDirectory(registry.configDir);
        protectWindowsStateDirectory(registry.certsDir);
        protectWindowsStateFile(certPath!);
        protectWindowsStateFile(registry.peersPath);
        protectWindowsStateFile(registry.credentialsPath);
      } catch {
        /* Best-effort DACL sync; files were already written atomically. */
      }
    }

    // Mark A's inbound binding as linked to peerId (enforces 1-peer-per-binding anti-flood)
    this.options.privateConnections.markReciprocalPeer(
      authenticatedDevice.publicKeySha256,
      peerId,
      currentTarget,
    );

    try {
      appendRuntimeDiagnostic(
        this.options.directory,
        {
          scope: 'reciprocal-pairing',
          stage: 'completed',
          hostId: machineTarget.hostId,
        },
        new Error(
          preservedExistingStrongerCredential
            ? 'Reciprocal pairing acknowledged (preserved stronger existing permanent peer)'
            : `Reciprocal peer ${peerTarget.hostId} saved (${directRoutes.length} direct routes, relay=${Boolean(matchedRelayRoute)})`,
        ),
      );
    } catch {
      /* Diagnostics must never fail committed reciprocal pairing. */
    }

    return {
      version: 1,
      completed: true,
      peerId,
      devicePublicKeySha256: pubShaA,
      ...(preservedExistingStrongerCredential ? { preservedExistingStrongerCredential: true } : {}),
    };
  }
}
