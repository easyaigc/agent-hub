import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomUUID,
} from 'node:crypto';
import {
  codexPrivateConnectionContext,
  machineRuntimeTargetKey,
  parseRelayHostDescriptor,
  RECIPROCAL_PAIRING_CAPABILITY,
  type CodexPrivateConnectionReply,
  type HostAccessGrantAgent,
  type HostAccessGrantType,
  type HostLocalAdminMachineTarget,
  type HostReciprocalBindingIssuedResult,
} from '@codex-manage/protocol';
import {
  pairEasyWorkLanHost,
  pinnedPeerHttpsRequest,
  probeEasyWorkPeer,
  RelayRoomClient,
  type ResolvedNetworkConfig,
  type UnifiedPeerRegistry,
} from '@codex-manage/service-runtime';
import type {
  PairHostInput,
  PeerAuthorizationMetaDto,
  PeerComputerDto,
  PeerReciprocalOutcomeDto,
  PeerRelayRouteDto,
} from '../shared/ipc-contract.js';
import { probeHttpsHostDescriptor } from './discovery.js';
import type { DesktopManagerStore, StoredPeerRecord } from './store.js';

function normalizeSubmittedHostKey(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    throw Object.assign(new Error('请输入目标 Host 授权码或管理密钥'), {
      code: 'HOST_KEY_REQUIRED',
    });
  }
  const embedded = trimmed.match(
    /(?:^|[^A-Za-z0-9_-])(ah[pt]_[A-Za-z0-9_-]{20,})(?=$|[^A-Za-z0-9_-])/,
  );
  const candidate = embedded?.[1] ?? trimmed;
  for (let i = 0; i < candidate.length; i += 1) {
    const code = candidate.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) {
      throw Object.assign(
        new Error('授权码格式无效，请粘贴纯授权码或包含有效授权码的完整配对信息'),
        { code: 'INVALID_HOST_KEY_FORMAT' },
      );
    }
  }
  return candidate;
}

function rawX25519PublicKeyBase64Url(publicKeyDer: Buffer): string {
  return publicKeyDer.subarray(-32).toString('base64url');
}

function sha256OfPublicKeyBase64Url(publicKeyBase64Url: string): string {
  const raw = Buffer.from(publicKeyBase64Url, 'base64url');
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Decrypts a v1 Codex private connection claim reply using X25519 + HKDF-SHA256 + AES-256-GCM,
 * matching packages/protocol/src/codex-private-connection.ts byte-for-byte.
 */
export function decryptV1ClaimReply(
  reply: CodexPrivateConnectionReply,
  clientPrivateKeyPem: string,
  expectedPublicKeyBase64Url: string,
): string {
  if (reply.version !== 1 || reply.publicKey !== expectedPublicKeyBase64Url) {
    throw new Error('配对响应版本或设备公钥不匹配');
  }
  const ephRaw = Buffer.from(reply.ephemeralPublicKey, 'base64url');
  if (ephRaw.length !== 32) throw new Error('无效服务端临时公钥');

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
    throw new Error('配对密文长度无效');
  }
  const ciphertext = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(context);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  if (!/^[A-Za-z0-9_-]{43}$/.test(plain)) {
    throw new Error('解密后的设备凭据格式无效');
  }
  return plain;
}

/**
 * Pre-HTTP pinned TLS JSON request: delegates to service-runtime's `pinnedPeerHttpsRequest`,
 * which establishes TLS and verifies leaf DER SHA-256 BEFORE writing ANY HTTP bytes.
 */
async function pinnedHttpsJsonRequest(options: {
  endpointUrl: string;
  path: string;
  method: 'GET' | 'POST';
  expectedFingerprint: string;
  authorization?: string;
  body?: string;
  timeoutMs?: number;
}): Promise<{
  statusCode: number;
  bodyText: string;
  peerFingerprint: string;
  peerCertPem: string;
}> {
  const res = await pinnedPeerHttpsRequest({
    endpointUrl: options.endpointUrl,
    path: options.path,
    method: options.method,
    expectedFingerprint: options.expectedFingerprint,
    ...(options.authorization ? { authorization: options.authorization } : {}),
    ...(options.body !== undefined ? { body: options.body, contentType: 'application/json' } : {}),
    timeoutMs: options.timeoutMs ?? 8_000,
  });
  return {
    statusCode: res.statusCode,
    bodyText: res.bodyText,
    peerFingerprint: res.peerFingerprint,
    peerCertPem: res.peerCertPem,
  };
}

export interface LocalReciprocalBridge {
  getLocalHostId: () => Promise<string | null>;
  issueBinding: (input: {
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
  }) => Promise<HostReciprocalBindingIssuedResult>;
  revokeBinding: (publicKeySha256: string, clientOperationId: string) => Promise<void>;
}

interface ReciprocalPrepareReply {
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

export class PeerConnectionManager {
  constructor(
    private readonly store: DesktopManagerStore,
    private readonly options: {
      allowLoopback?: boolean;
      unifiedRegistry?: UnifiedPeerRegistry;
      getNetworkConfig?: () => ResolvedNetworkConfig;
      localReciprocal?: LocalReciprocalBridge;
      onUpdate?: () => void;
    } = {},
  ) {}

  private syncPeerToUnifiedRegistry(
    record: StoredPeerRecord,
    extras?: {
      peerCertPem?: string;
      deviceToken?: string;
      x25519PrivateKeyPem?: string;
      x25519PublicKeyBase64Url?: string;
      clearCredential?: boolean;
    },
  ): void {
    const registry = this.options.unifiedRegistry;
    if (!registry) return;
    try {
      const certPath = extras?.peerCertPem
        ? registry.saveCertificatePem(record.target.hostId, extras.peerCertPem)
        : undefined;
      const revealedToken =
        extras?.deviceToken ??
        (extras?.clearCredential
          ? undefined
          : (this.store.revealSecret(record.secrets.deviceTokenEnc) ?? undefined));
      const revealedPriv =
        extras?.x25519PrivateKeyPem ??
        (extras?.clearCredential
          ? undefined
          : (this.store.revealSecret(record.secrets.x25519PrivateKeyPemEnc) ?? undefined));
      const pubKey = extras?.x25519PublicKeyBase64Url ?? record.secrets.x25519PublicKeyBase64Url;
      // Guard against stale in-memory store credentials overwriting a newer reciprocal credential written by Host Agent
      if (!extras?.deviceToken && !extras?.clearCredential && record.agentId === 'codex') {
        const diskCred = registry.resolveCredentialRecord(record.id);
        if (
          diskCred?.authKind === 'device-token-v1' &&
          diskCred.deviceToken &&
          diskCred.x25519PublicKeyBase64Url &&
          diskCred.x25519PublicKeyBase64Url !== pubKey &&
          diskCred.updatedAt > (record.credentialUpdatedAt ?? '')
        ) {
          return;
        }
      }
      const existingUnified = registry.listPeers().find((p) => p.id === record.id);
      const preservedAuthKind =
        !extras?.clearCredential &&
        record.agentId === 'easywork' &&
        existingUnified?.authKind === 'easywork-binding-v1'
          ? ('easywork-binding-v1' as const)
          : revealedToken
            ? ('device-token-v1' as const)
            : ('none' as const);

      registry.upsertPeer(
        {
          id: record.id,
          agentId: record.agentId,
          name: record.name,
          ...(record.alias ? { alias: record.alias } : {}),
          target: record.target,
          connectionMode: record.connectionMode,
          fingerprint: record.fingerprint,
          ...(record.trustedFingerprint ? { trustedFingerprint: record.trustedFingerprint } : {}),
          ...(certPath ? { certificatePath: certPath } : {}),
          certificateChanged: record.certificateChanged,
          routes: record.routes,
          ...(record.relayRoute ? { relayRoute: record.relayRoute } : {}),
          ...(record.capabilities.includes('antigravity:desktop:v1')
            ? { supportsAntigravity: true }
            : {}),
          ...(record.authorizationMeta ? { authorizationMeta: record.authorizationMeta } : {}),
          capabilities: record.capabilities,
          authorizationStatus: record.authorizationStatus,
          authKind: preservedAuthKind,
          ...(record.devicePublicKeySha256
            ? { devicePublicKeySha256: record.devicePublicKeySha256 }
            : {}),
          ...(record.lastVerifiedAt ? { lastVerifiedAt: record.lastVerifiedAt } : {}),
        },
        extras?.clearCredential
          ? { clearCredential: true }
          : revealedToken || revealedPriv
            ? {
                ...(revealedToken ? { deviceToken: revealedToken } : {}),
                ...(revealedPriv ? { x25519PrivateKeyPem: revealedPriv } : {}),
                ...(pubKey ? { x25519PublicKeyBase64Url: pubKey } : {}),
              }
            : undefined,
      );
    } catch {
      /* Unified sync failure must not corrupt primary desktop store state. */
    }
  }

  /**
   * Pairs with a target Host using v1 X25519 + Host Key.
   * - Re-reads /host on pinned TLS with NO credentials first to confirm target & fingerprint.
   * - Persists device X25519 keypair + pendingClaim record BEFORE transmitting Host Key.
   * - Never downgrades a failed host-key pairing to automatic mode.
   * - Zeroes Host Key buffer immediately in finally.
   */
  async pairHost(input: PairHostInput, candidateHint?: PeerComputerDto): Promise<PeerComputerDto> {
    const expectedFp = input.expectedFingerprint.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedFp)) {
      throw new Error('需要完整的 64 位十六进制 TLS 证书 SHA-256 指纹');
    }

    const endpointTrimmed = input.endpoint?.trim() ?? '';
    const netConfig = this.options.getNetworkConfig?.();
    const shouldUseRelay =
      input.transport === 'relay' ||
      (!endpointTrimmed &&
        (Boolean(candidateHint?.relayRoute?.active) ||
          Boolean(this.store.getPeer(input.peerId)?.relayRoute?.active))) ||
      (netConfig?.networkMode === 'relay' && !endpointTrimmed);

    if (shouldUseRelay) {
      return await this.pairHostViaRelay(input, expectedFp, candidateHint);
    }

    if (!endpointTrimmed) {
      throw Object.assign(new Error('缺少目标 Host 的 HTTPS 连接地址或有效中继路由'), {
        code: 'PEER_NO_ROUTES',
      });
    }

    // 1. Preflight unauthenticated re-read on the target endpoint
    const fresh = await probeHttpsHostDescriptor(endpointTrimmed, {
      allowLoopback: this.options.allowLoopback ?? false,
      timeoutMs: 5_000,
    });
    if (fresh.tlsPeerFingerprint !== expectedFp) {
      throw Object.assign(new Error('目标 Host 的实际 TLS 证书指纹与核验值不一致，已中止配对'), {
        code: 'TLS_MISMATCH',
      });
    }
    const machineId = machineRuntimeTargetKey(fresh.target);
    if (
      (candidateHint && machineId !== candidateHint.id) ||
      (fresh.agentId === 'easywork' && input.peerId !== machineId)
    ) {
      throw Object.assign(new Error('目标机器身份发生变化，请重新确认目标后再配对'), {
        code: 'TARGET_MISMATCH',
      });
    }

    // 2. Enforce strict no-downgrade policy between host-key and legacy automatic mode
    if (fresh.connectionMode === 'host-key' && input.mode === 'automatic') {
      throw Object.assign(
        new Error('该 Host 要求使用目标 Host 管理密钥（v1）配对，禁止降级为旧免密模式'),
        {
          code: 'DOWNGRADE_FORBIDDEN',
        },
      );
    }
    if (fresh.connectionMode !== 'host-key' && input.mode === 'host-key' && input.hostKey) {
      throw Object.assign(new Error('该旧 Host 未声明 v1 Host Key 配对入口，拒绝发送管理密钥'), {
        code: 'KEY_TARGET_UNSUPPORTED',
      });
    }

    const existing = this.store.getPeer(machineId);
    const now = new Date().toISOString();

    if (input.mode === 'automatic') {
      if (
        input.easyWorkCode !== undefined &&
        (fresh.agentId !== 'easywork' || !/^[0-9]{6}$/.test(input.easyWorkCode))
      ) {
        throw new Error('请核对 EasyWork 目标并输入六位直连配对码');
      }
      if (fresh.easyWorkPairing === 'code' && !input.easyWorkCode) {
        throw new Error('请在目标 EasyWork 的「远程控制」中生成六位直连配对码，重新扫描后配对');
      }
      // Explicit legacy automatic / easywork-native compatibility path without transmitting any Host Key
      const resolvedAgentId: 'codex' | 'easywork' =
        fresh.agentId === 'easywork' ? 'easywork' : 'codex';
      const resolvedConnectionMode: 'automatic' | 'easywork-native' =
        fresh.connectionMode === 'easywork-native' || resolvedAgentId === 'easywork'
          ? 'easywork-native'
          : 'automatic';

      let pairedCapabilities: string[] = [];
      let pairedPubSha: string | undefined;
      if (resolvedAgentId === 'easywork' && this.options.unifiedRegistry) {
        const paired = await pairEasyWorkLanHost(this.options.unifiedRegistry, {
          endpoint: fresh.endpointUsed,
          expectedPeer: { id: machineId, fingerprint: expectedFp },
          ...(input.easyWorkCode ? { code: input.easyWorkCode } : {}),
          ...(input.alias
            ? { alias: input.alias }
            : existing?.alias
              ? { alias: existing.alias }
              : {}),
          allowLoopback: this.options.allowLoopback ?? false,
        });
        pairedCapabilities = paired.capabilities;
        pairedPubSha = paired.peer.devicePublicKeySha256;
      }

      const record: StoredPeerRecord = {
        id: machineId,
        agentId: resolvedAgentId,
        name: fresh.name,
        ...(input.alias
          ? { alias: input.alias }
          : existing?.alias
            ? { alias: existing.alias }
            : {}),
        target: {
          agentId: resolvedAgentId,
          hostId: fresh.target.hostId,
          workspaceId: fresh.target.workspaceId,
          runtimeId: fresh.target.runtimeId,
        },
        connectionMode: resolvedConnectionMode,
        fingerprint: fresh.tlsPeerFingerprint,
        trustedFingerprint: fresh.tlsPeerFingerprint,
        certificateChanged: false,
        routes: [
          {
            kind: 'lan',
            endpoint: fresh.endpointUsed,
            lastVerifiedAt: now,
            active: true,
          },
        ],
        ...(candidateHint?.relayRoute
          ? { relayRoute: candidateHint.relayRoute }
          : existing?.relayRoute
            ? { relayRoute: existing.relayRoute }
            : {}),
        discoveryStatus: 'saved',
        reachabilityStatus: 'reachable',
        connectionStatus: 'connected',
        authorizationStatus: 'authorized',
        ...(pairedPubSha ? { devicePublicKeySha256: pairedPubSha } : {}),
        capabilities: pairedCapabilities,
        lastVerifiedAt: now,
        secrets: existing?.secrets ?? {},
      };
      this.store.upsertPeer(record);
      this.options.onUpdate?.();
      return this.store.toPeerDto(record);
    }

    const rawHostKey = normalizeSubmittedHostKey(input.hostKey);
    const hostKeyBuf = Buffer.from(rawHostKey, 'utf8');
    let phase1Done!: {
      machineId: string;
      endpointUrl: string;
      expectedFp: string;
      deviceToken: string;
      peerName: string;
    };

    try {
      // 3. Reuse existing pending keypair if not revoked, or generate fresh X25519 keypair
      let privateKeyPem: string;
      let publicKeyBase64Url: string;
      const canReusePending =
        existing &&
        existing.authorizationStatus !== 'revoked' &&
        existing.secrets.x25519PrivateKeyPemEnc &&
        existing.secrets.x25519PublicKeyBase64Url;

      if (canReusePending) {
        privateKeyPem = this.store.revealSecret(existing.secrets.x25519PrivateKeyPemEnc)!;
        publicKeyBase64Url = existing.secrets.x25519PublicKeyBase64Url!;
      } else {
        const pair = generateKeyPairSync('x25519');
        privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
        publicKeyBase64Url = rawX25519PublicKeyBase64Url(
          pair.publicKey.export({ format: 'der', type: 'spki' }),
        );
      }
      const pubSha = sha256OfPublicKeyBase64Url(publicKeyBase64Url);

      // Persist pending claim record + protected private key BEFORE network claim
      const pendingRecord: StoredPeerRecord = {
        id: machineId,
        agentId: 'codex',
        name: fresh.name,
        ...(input.alias
          ? { alias: input.alias }
          : existing?.alias
            ? { alias: existing.alias }
            : {}),
        target: {
          agentId: 'codex',
          hostId: fresh.target.hostId,
          workspaceId: fresh.target.workspaceId,
          runtimeId: fresh.target.runtimeId,
        },
        connectionMode: 'host-key',
        fingerprint: fresh.tlsPeerFingerprint,
        trustedFingerprint: fresh.tlsPeerFingerprint,
        certificateChanged: false,
        routes: [
          {
            kind: 'lan',
            endpoint: fresh.endpointUsed,
            lastVerifiedAt: now,
            active: true,
          },
        ],
        ...(candidateHint?.relayRoute
          ? { relayRoute: candidateHint.relayRoute }
          : existing?.relayRoute
            ? { relayRoute: existing.relayRoute }
            : {}),
        discoveryStatus: 'saved',
        reachabilityStatus: 'reachable',
        connectionStatus: 'connecting',
        authorizationStatus: 'pending_verification',
        devicePublicKeySha256: pubSha,
        pendingClaim: {
          publicKeySha256: pubSha,
          startedAt: now,
          reason: '等待目标 Host 返回配对响应',
        },
        capabilities: existing?.capabilities ?? [],
        lastVerifiedAt: now,
        secrets: {
          ...(existing?.secrets ?? {}),
          x25519PrivateKeyPemEnc: this.store.protectSecret(privateKeyPem),
          x25519PublicKeyBase64Url: publicKeyBase64Url,
        },
      };
      this.store.upsertPeer(pendingRecord);

      // 4. Submit v1 claim over pinned TLS
      const claimPayload = JSON.stringify({
        version: 1,
        target: fresh.target,
        publicKey: publicKeyBase64Url,
      });
      const res = await pinnedHttpsJsonRequest({
        endpointUrl: fresh.endpointUsed,
        path: '/connection/claim',
        method: 'POST',
        expectedFingerprint: fresh.tlsPeerFingerprint,
        authorization: `Bearer ${hostKeyBuf.toString('utf8')}`,
        body: claimPayload,
      });

      if (res.statusCode === 401) {
        let code = 'HOST_KEY_REJECTED';
        let message = '授权码或目标 Host 管理密钥无效';
        try {
          const errJson = JSON.parse(res.bodyText) as { error?: unknown; code?: unknown };
          if (errJson.code === 'AUTH_GRANT_EXPIRED') {
            code = 'AUTH_GRANT_EXPIRED';
            message =
              typeof errJson.error === 'string'
                ? errJson.error
                : '该临时授权码已到期，请向对方重新申请';
          }
        } catch {
          /* Plain 401 body. */
        }
        pendingRecord.connectionStatus = 'error';
        pendingRecord.authorizationStatus = 'credentials_rejected';
        pendingRecord.lastError = message;
        pendingRecord.lastErrorCode = code;
        this.store.upsertPeer(pendingRecord);
        this.options.onUpdate?.();
        throw Object.assign(new Error(message), { code });
      }
      if (res.statusCode === 403) {
        let code = 'DEVICE_REVOKED';
        let message = '此设备公钥已在目标机撤销，请按重新授权流程生成新公钥';
        let isGrantError = false;
        try {
          const errJson = JSON.parse(res.bodyText) as { error?: unknown; code?: unknown };
          if (errJson.code === 'AUTH_GRANT_REVOKED' || errJson.code === 'AUTH_GRANT_CLAIM_LIMIT') {
            code = errJson.code;
            message =
              typeof errJson.error === 'string'
                ? errJson.error
                : errJson.code === 'AUTH_GRANT_REVOKED'
                  ? '该授权码已停用，无法配对'
                  : '该授权码已达到可绑定设备上限';
            isGrantError = true;
          }
        } catch {
          /* Plain 403 body. */
        }
        pendingRecord.connectionStatus = 'error';
        pendingRecord.authorizationStatus = isGrantError ? 'credentials_rejected' : 'revoked';
        pendingRecord.lastError = message;
        pendingRecord.lastErrorCode = code;
        this.store.upsertPeer(pendingRecord);
        this.options.onUpdate?.();
        throw Object.assign(new Error(message), { code });
      }
      if (res.statusCode !== 200) {
        pendingRecord.connectionStatus = 'error';
        pendingRecord.lastError = `配对请求返回状态 ${res.statusCode}，已保留待核对记录`;
        pendingRecord.lastErrorCode = `CLAIM_HTTP_${res.statusCode}`;
        this.store.upsertPeer(pendingRecord);
        this.options.onUpdate?.();
        throw Object.assign(new Error(pendingRecord.lastError), {
          code: pendingRecord.lastErrorCode,
        });
      }

      const reply = JSON.parse(res.bodyText) as CodexPrivateConnectionReply;
      const deviceToken = decryptV1ClaimReply(reply, privateKeyPem, publicKeyBase64Url);

      // Atomic commit of protected device credential + metadata
      const committedAt = new Date().toISOString();
      const completedRecord: StoredPeerRecord = {
        ...pendingRecord,
        connectionStatus: 'connected',
        authorizationStatus: 'authorized',
        credentialUpdatedAt: committedAt,
        lastVerifiedAt: committedAt,
        secrets: {
          ...pendingRecord.secrets,
          deviceTokenEnc: this.store.protectSecret(deviceToken),
        },
      };
      delete completedRecord.pendingClaim;
      delete completedRecord.lastError;
      delete completedRecord.lastErrorCode;
      this.store.upsertPeer(completedRecord);
      this.syncPeerToUnifiedRegistry(completedRecord, {
        peerCertPem: res.peerCertPem,
        deviceToken,
        x25519PrivateKeyPem: privateKeyPem,
        x25519PublicKeyBase64Url: publicKeyBase64Url,
      });
      this.store.addDiagnostic({
        scope: 'peer-pairing',
        stage: 'confirmed',
        level: 'info',
        targetHostId: fresh.target.hostId,
        message: `完成 v1 设备配对（设备摘要 ${pubSha.slice(0, 12)}）`,
      });
      this.options.onUpdate?.();
      // Phase 1 settles here; verify and optional Phase 2 run outside the Phase 1 TIMEOUT catch.
      phase1Done = {
        machineId,
        endpointUrl: fresh.endpointUsed,
        expectedFp: fresh.tlsPeerFingerprint,
        deviceToken,
        peerName: completedRecord.alias || completedRecord.name,
      };
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'TIMEOUT') {
        const rec = this.store.getPeer(machineId);
        if (rec) {
          rec.connectionStatus = 'disconnected';
          rec.authorizationStatus = 'pending_verification';
          rec.lastError = '配对回包丢失或超时，已保留原设备公钥，请在目标机核对后恢复同一绑定';
          rec.lastErrorCode = 'CLAIM_RESPONSE_LOST';
          this.store.upsertPeer(rec);
          this.options.onUpdate?.();
        }
      }
      throw error;
    } finally {
      hostKeyBuf.fill(0);
    }

    // Immediately verify workspace reachability using the new independent device credential!
    const verified = await this.verifyPeer(phase1Done.machineId);
    const reciprocalOutcome = await this.runReciprocalExchangeIfEligible({
      verifiedPeer: verified,
      acceptReciprocal: input.acceptReciprocal === true,
      deviceToken: phase1Done.deviceToken,
      peerName: phase1Done.peerName,
      sendJson: async (path, bodyObj) => {
        const r = await pinnedHttpsJsonRequest({
          endpointUrl: phase1Done.endpointUrl,
          path,
          method: 'POST',
          expectedFingerprint: phase1Done.expectedFp,
          authorization: `Bearer ${phase1Done.deviceToken}`,
          body: JSON.stringify(bodyObj),
          timeoutMs: 12_000,
        });
        return { statusCode: r.statusCode, bodyText: r.bodyText };
      },
    });
    return reciprocalOutcome ? { ...verified, reciprocalOutcome } : verified;
  }

  /**
   * Pairs with a target Host purely over an E2EE Relay tunnel (P0-1: requires out-of-band
   * verified full machine target + 64-char leaf DER fingerprint BEFORE sending any grant code).
   */
  private async pairHostViaRelay(
    input: PairHostInput,
    expectedFp: string,
    candidateHint?: PeerComputerDto,
  ): Promise<PeerComputerDto> {
    if (input.mode === 'automatic') {
      throw Object.assign(new Error('中继模式禁止旧免密模式，必须使用授权码（v1）配对'), {
        code: 'DOWNGRADE_FORBIDDEN',
      });
    }
    if (input.outOfBandVerified === false) {
      throw Object.assign(
        new Error('请先通过扫码或带外方式核对目标完整 Host ID 与 TLS 证书指纹后再发送授权码'),
        { code: 'OUT_OF_BAND_VERIFICATION_REQUIRED' },
      );
    }
    const existingById = this.store.getPeer(input.peerId);
    const expectedTarget = candidateHint?.target ?? existingById?.target;
    if (!expectedTarget) {
      throw Object.assign(
        new Error('中继首次配对缺少完整机器目标，请先在当前中继房间发现目标电脑'),
        { code: 'TARGET_REQUIRED' },
      );
    }
    const netCfg = this.options.getNetworkConfig?.();
    if (!netCfg || !netCfg.relayUrl || !netCfg.roomSecret || !netCfg.roomId) {
      throw Object.assign(new Error('尚未配置有效的中继服务器地址与房间密钥'), {
        code: 'RELAY_NOT_CONFIGURED',
      });
    }
    const rawHostKey = normalizeSubmittedHostKey(input.hostKey);
    const hostKeyBuf = Buffer.from(rawHostKey, 'utf8');
    const machineId = machineRuntimeTargetKey(expectedTarget);
    const existing = this.store.getPeer(machineId) ?? existingById;

    const roomClient = new RelayRoomClient({
      relayUrl: netCfg.relayUrl,
      roomSecret: netCfg.roomSecret,
      ...(netCfg.accessToken ? { accessToken: netCfg.accessToken } : {}),
    });
    let phase1RelayDone!: {
      machineId: string;
      expectedTarget: StoredPeerRecord['target'];
      expectedFp: string;
      deviceToken: string;
      peerName: string;
    };

    try {
      await roomClient.connect(10_000);
      const tunnel = await roomClient.openTunnel({
        targetHostId: expectedTarget.hostId,
        expectedTarget,
        expectedFingerprint: expectedFp,
        timeoutMs: 12_000,
      });

      // 1. Unauthenticated /relay-host check over pin-verified E2EE tunnel (never self-certifies new pin/target)
      const descRes = await tunnel.request({
        method: 'GET',
        path: '/relay-host',
        timeoutMs: 8_000,
      });
      if (descRes.statusCode !== 200) {
        throw Object.assign(new Error(`读取中继目标描述失败（HTTP ${descRes.statusCode}）`), {
          code: `RELAY_HOST_HTTP_${descRes.statusCode}`,
        });
      }
      const desc = parseRelayHostDescriptor(JSON.parse(descRes.bodyText));
      if (desc.fingerprint !== expectedFp) {
        throw Object.assign(new Error('目标 Host 的实际 TLS 证书指纹与核验值不一致，已中止配对'), {
          code: 'TLS_MISMATCH',
        });
      }
      if (machineRuntimeTargetKey(desc.target) !== machineId) {
        throw Object.assign(new Error('目标机器身份发生变化，请重新确认目标后再配对'), {
          code: 'TARGET_MISMATCH',
        });
      }

      // 2. Reuse pending X25519 keypair if not revoked, or generate fresh keypair
      let privateKeyPem: string;
      let publicKeyBase64Url: string;
      const canReusePending =
        existing &&
        existing.authorizationStatus !== 'revoked' &&
        existing.secrets.x25519PrivateKeyPemEnc &&
        existing.secrets.x25519PublicKeyBase64Url;

      if (canReusePending) {
        privateKeyPem = this.store.revealSecret(existing.secrets.x25519PrivateKeyPemEnc)!;
        publicKeyBase64Url = existing.secrets.x25519PublicKeyBase64Url!;
      } else {
        const pair = generateKeyPairSync('x25519');
        privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
        publicKeyBase64Url = rawX25519PublicKeyBase64Url(
          pair.publicKey.export({ format: 'der', type: 'spki' }),
        );
      }
      const pubSha = sha256OfPublicKeyBase64Url(publicKeyBase64Url);
      const now = new Date().toISOString();
      const relayRoute: PeerRelayRouteDto = {
        relayUrl: netCfg.relayUrl,
        roomId: netCfg.roomId,
        configRevision: netCfg.configRevision,
        active: true,
        lastVerifiedAt: now,
      };
      const mergedRoutes =
        existing?.routes && existing.routes.length > 0
          ? existing.routes
          : [...(candidateHint?.routes ?? [])];

      // Persist pending claim record + protected private key BEFORE sending /connection/claim
      const pendingRecord: StoredPeerRecord = {
        id: machineId,
        agentId: 'codex',
        name: desc.name || candidateHint?.name || existing?.name || 'Remote Host',
        ...(input.alias
          ? { alias: input.alias }
          : existing?.alias
            ? { alias: existing.alias }
            : {}),
        target: {
          agentId: 'codex',
          hostId: desc.target.hostId,
          workspaceId: desc.target.workspaceId,
          runtimeId: desc.target.runtimeId,
        },
        connectionMode: 'host-key',
        fingerprint: desc.fingerprint,
        trustedFingerprint: desc.fingerprint,
        certificateChanged: false,
        routes: mergedRoutes,
        relayRoute,
        discoveryStatus: 'saved',
        reachabilityStatus: 'reachable',
        connectionStatus: 'connecting',
        authorizationStatus: 'pending_verification',
        devicePublicKeySha256: pubSha,
        pendingClaim: {
          publicKeySha256: pubSha,
          startedAt: now,
          reason: '等待目标 Host 通过中继隧道返回配对响应',
        },
        capabilities: existing?.capabilities ?? [],
        lastVerifiedAt: now,
        secrets: {
          ...(existing?.secrets ?? {}),
          x25519PrivateKeyPemEnc: this.store.protectSecret(privateKeyPem),
          x25519PublicKeyBase64Url: publicKeyBase64Url,
        },
      };
      this.store.upsertPeer(pendingRecord);

      // 3. Submit v1 claim over E2EE Relay tunnel
      const claimRes = await tunnel.request({
        method: 'POST',
        path: '/connection/claim',
        headers: {
          authorization: `Bearer ${hostKeyBuf.toString('utf8')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          version: 1,
          target: desc.target,
          publicKey: publicKeyBase64Url,
        }),
        timeoutMs: 12_000,
      });

      if (claimRes.statusCode === 401) {
        let code = 'HOST_KEY_REJECTED';
        let message = '授权码无效或已过期';
        try {
          const errJson = JSON.parse(claimRes.bodyText) as { error?: unknown; code?: unknown };
          if (errJson.code === 'AUTH_GRANT_EXPIRED') {
            code = 'AUTH_GRANT_EXPIRED';
            message =
              typeof errJson.error === 'string'
                ? errJson.error
                : '该临时授权码已到期，请向对方重新申请';
          }
        } catch {
          /* Plain 401 body. */
        }
        pendingRecord.connectionStatus = 'error';
        pendingRecord.authorizationStatus = 'credentials_rejected';
        pendingRecord.lastError = message;
        pendingRecord.lastErrorCode = code;
        this.store.upsertPeer(pendingRecord);
        this.options.onUpdate?.();
        throw Object.assign(new Error(message), { code });
      }
      if (claimRes.statusCode === 403) {
        let code = 'DEVICE_REVOKED';
        let message = '此设备公钥已在目标机撤销，请重新授权';
        let isGrantError = false;
        try {
          const errJson = JSON.parse(claimRes.bodyText) as { error?: unknown; code?: unknown };
          if (errJson.code === 'AUTH_GRANT_REVOKED' || errJson.code === 'AUTH_GRANT_CLAIM_LIMIT') {
            code = errJson.code;
            message =
              typeof errJson.error === 'string'
                ? errJson.error
                : errJson.code === 'AUTH_GRANT_REVOKED'
                  ? '该授权码已停用，无法配对'
                  : '该授权码已达到可绑定设备上限';
            isGrantError = true;
          }
        } catch {
          /* Plain 403 body. */
        }
        pendingRecord.connectionStatus = 'error';
        pendingRecord.authorizationStatus = isGrantError ? 'credentials_rejected' : 'revoked';
        pendingRecord.lastError = message;
        pendingRecord.lastErrorCode = code;
        this.store.upsertPeer(pendingRecord);
        this.options.onUpdate?.();
        throw Object.assign(new Error(message), { code });
      }
      if (claimRes.statusCode !== 200) {
        pendingRecord.connectionStatus = 'error';
        pendingRecord.lastError = `中继配对请求返回状态 ${claimRes.statusCode}，已保留待核对记录`;
        pendingRecord.lastErrorCode = `CLAIM_HTTP_${claimRes.statusCode}`;
        this.store.upsertPeer(pendingRecord);
        this.options.onUpdate?.();
        throw Object.assign(new Error(pendingRecord.lastError), {
          code: pendingRecord.lastErrorCode,
        });
      }

      const reply = JSON.parse(claimRes.bodyText) as CodexPrivateConnectionReply;
      const deviceToken = decryptV1ClaimReply(reply, privateKeyPem, publicKeyBase64Url);

      const committedAt = new Date().toISOString();
      const completedRecord: StoredPeerRecord = {
        ...pendingRecord,
        connectionStatus: 'connected',
        authorizationStatus: 'authorized',
        credentialUpdatedAt: committedAt,
        lastVerifiedAt: committedAt,
        secrets: {
          ...pendingRecord.secrets,
          deviceTokenEnc: this.store.protectSecret(deviceToken),
        },
      };
      delete completedRecord.pendingClaim;
      delete completedRecord.lastError;
      delete completedRecord.lastErrorCode;
      this.store.upsertPeer(completedRecord);
      this.syncPeerToUnifiedRegistry(completedRecord, {
        peerCertPem: tunnel.hostCertPem,
        deviceToken,
        x25519PrivateKeyPem: privateKeyPem,
        x25519PublicKeyBase64Url: publicKeyBase64Url,
      });
      this.store.addDiagnostic({
        scope: 'peer-pairing',
        stage: 'confirmed-relay',
        level: 'info',
        targetHostId: desc.target.hostId,
        message: `完成中继 E2EE v1 设备配对（设备摘要 ${pubSha.slice(0, 12)}）`,
      });
      this.options.onUpdate?.();
      phase1RelayDone = {
        machineId,
        expectedTarget: completedRecord.target,
        expectedFp: desc.fingerprint,
        deviceToken,
        peerName: completedRecord.alias || completedRecord.name,
      };
      tunnel.close('PAIR_COMPLETE', true);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'TIMEOUT' || err.code === 'RELAY_STREAM_TIMEOUT') {
        const rec = this.store.getPeer(machineId);
        if (rec) {
          rec.connectionStatus = 'disconnected';
          rec.authorizationStatus = 'pending_verification';
          rec.lastError = '中继配对回包超时，已保留原设备公钥，请在目标机核对后恢复同一绑定';
          rec.lastErrorCode = 'CLAIM_RESPONSE_LOST';
          this.store.upsertPeer(rec);
          this.options.onUpdate?.();
        }
      }
      roomClient.close();
      throw error;
    } finally {
      hostKeyBuf.fill(0);
    }

    // Phase 2 runs cleanly outside Phase 1's error catch, reusing the connected RelayRoomClient
    // for verify + optional reciprocal exchange on a single authenticated tunnel.
    try {
      const authedTunnel = await roomClient.openTunnel({
        targetHostId: phase1RelayDone.expectedTarget.hostId,
        expectedTarget: phase1RelayDone.expectedTarget,
        expectedFingerprint: phase1RelayDone.expectedFp,
        timeoutMs: 10_000,
      });
      try {
        await authedTunnel.authenticateDevice(
          phase1RelayDone.deviceToken,
          phase1RelayDone.expectedTarget,
        );
        const wsRes = await authedTunnel.request({
          method: 'GET',
          path: '/v1/workspace',
          headers: { authorization: `Bearer ${phase1RelayDone.deviceToken}` },
          timeoutMs: 8_000,
        });
        const verified = this.applyWorkspaceVerifyResult(
          phase1RelayDone.machineId,
          wsRes.statusCode,
          wsRes.bodyText,
          authedTunnel.hostCertPem,
          netCfg,
        );
        const reciprocalOutcome = await this.runReciprocalExchangeIfEligible({
          verifiedPeer: verified,
          acceptReciprocal: input.acceptReciprocal === true,
          deviceToken: phase1RelayDone.deviceToken,
          peerName: phase1RelayDone.peerName,
          sendJson: async (path, bodyObj) => {
            const r = await authedTunnel.request({
              method: 'POST',
              path,
              headers: {
                authorization: `Bearer ${phase1RelayDone.deviceToken}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify(bodyObj),
              timeoutMs: 12_000,
            });
            return { statusCode: r.statusCode, bodyText: r.bodyText };
          },
        });
        return reciprocalOutcome ? { ...verified, reciprocalOutcome } : verified;
      } finally {
        authedTunnel.close('PAIR_VERIFY_DONE', true);
      }
    } catch {
      // Phase 1 already succeeded; fall back to standard verifyPeer without corrupting Phase 1 state.
      return await this.verifyPeer(phase1RelayDone.machineId);
    } finally {
      roomClient.close();
    }
  }

  /**
   * Executes Phase 2 reciprocal pairing strictly outside Phase 1's transaction.
   * Never throws and never rolls back a committed Phase 1 (B -> A) pairing.
   */
  private async runReciprocalExchangeIfEligible(params: {
    verifiedPeer: PeerComputerDto;
    acceptReciprocal: boolean;
    deviceToken: string;
    peerName: string;
    sendJson: (
      path: string,
      body: Record<string, unknown>,
    ) => Promise<{ statusCode: number; bodyText: string }>;
  }): Promise<PeerReciprocalOutcomeDto | undefined> {
    const { verifiedPeer, acceptReciprocal, peerName, sendJson } = params;
    const auth = verifiedPeer.authorizationMeta;
    if (
      verifiedPeer.connectionStatus !== 'connected' ||
      verifiedPeer.authorizationStatus !== 'authorized' ||
      auth?.direction !== 'bidirectional' ||
      !auth.grantId ||
      !verifiedPeer.capabilities.includes(RECIPROCAL_PAIRING_CAPABILITY)
    ) {
      return undefined;
    }

    const bridge = this.options.localReciprocal;
    // Skip silently for self-pairing (same machine)
    if (bridge) {
      const localHostId = await bridge.getLocalHostId().catch(() => null);
      if (localHostId && localHostId === verifiedPeer.target.hostId) {
        return undefined;
      }
    }

    if (!acceptReciprocal) {
      return {
        status: 'fallback_unidirectional',
        message: '已按你的选择建立单向连接（对方无法反向访问本机）',
      };
    }
    if (!bridge) {
      return {
        status: 'fallback_unidirectional',
        message: '本机 Host 未就绪，已自动处理为仅单向连接',
      };
    }

    const hostIdQs = encodeURIComponent(verifiedPeer.target.hostId);
    const preparePath = `/v1/private-connections/reciprocal/prepare?hostId=${hostIdQs}`;
    const completePath = `/v1/private-connections/reciprocal/complete?hostId=${hostIdQs}`;

    let prepared: ReciprocalPrepareReply;
    try {
      const prepRes = await sendJson(preparePath, {
        version: 1,
        target: verifiedPeer.target,
      });
      if (prepRes.statusCode !== 200) {
        return {
          status: 'fallback_unidirectional',
          message: `正向连接已成功；对端未开启或拒绝反向交换（HTTP ${prepRes.statusCode}），已自动处理为仅单向连接`,
        };
      }
      prepared = JSON.parse(prepRes.bodyText) as ReciprocalPrepareReply;
    } catch {
      return {
        status: 'fallback_unidirectional',
        message: '正向连接已成功；准备反向配对时网络异常，已自动处理为仅单向连接',
      };
    }

    // Bind verified Phase 1 workspace policy strictly to Phase 2 prepare response (P0-1)
    const sameAgents = (
      a: readonly HostAccessGrantAgent[] | undefined,
      b: readonly HostAccessGrantAgent[] | undefined,
    ): boolean => {
      if (!a || !b || a.length === 0 || b.length === 0) return false;
      return [...new Set(a)].sort().join(',') === [...new Set(b)].sort().join(',');
    };
    const policyMatches =
      prepared.version === 1 &&
      typeof prepared.challengeId === 'string' &&
      typeof prepared.challengeNonce === 'string' &&
      typeof prepared.publicKey === 'string' &&
      machineRuntimeTargetKey(prepared.target) === machineRuntimeTargetKey(verifiedPeer.target) &&
      prepared.grantId === auth.grantId &&
      prepared.grantType === auth.grantType &&
      sameAgents(prepared.allowedAgents, auth.allowedAgents) &&
      (prepared.expiresAt ?? null) === (auth.expiresAt ?? null);

    if (!policyMatches) {
      return {
        status: 'fallback_unidirectional',
        message: '正向连接已成功；双向授权参数在核对期间发生变化，已自动处理为仅单向连接',
      };
    }

    const issueOpId = randomUUID();
    let issued: HostReciprocalBindingIssuedResult;
    try {
      issued = await bridge.issueBinding({
        clientOperationId: issueOpId,
        peerTarget: verifiedPeer.target,
        peerPublicKey: prepared.publicKey,
        challengeId: prepared.challengeId,
        challengeNonce: prepared.challengeNonce,
        grantType: prepared.grantType,
        allowedAgents: prepared.allowedAgents,
        expiresAt: prepared.expiresAt ?? null,
        ...(prepared.grantLabel ? { label: prepared.grantLabel } : {}),
        peerName,
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const reason =
        code === 'LEGACY_HOST_ADMIN_UNAVAILABLE' || code === 'RECIPROCAL_UNSUPPORTED'
          ? '本机 Host 服务未运行或版本较旧'
          : code === 'SELF_RECIPROCAL_FORBIDDEN'
            ? '不可向本机自身建立反向连接'
            : err instanceof Error
              ? err.message
              : '本机签发反向授权失败';
      return {
        status: 'fallback_unidirectional',
        message: `正向连接已成功；${reason}，已自动处理为仅单向连接`,
      };
    }

    try {
      const compRes = await sendJson(completePath, {
        version: 1,
        challengeId: prepared.challengeId,
        target: verifiedPeer.target,
        peer: issued.peer,
        reply: issued.reply,
        identityProof: issued.identityProof,
      });
      if (compRes.statusCode === 200) {
        this.store.addDiagnostic({
          scope: 'peer-pairing',
          stage: 'reciprocal-completed',
          level: 'info',
          targetHostId: verifiedPeer.target.hostId,
          message: `已完成双向配对（本机反向入站摘要 ${issued.binding.publicKeySha256.slice(0, 12)}）`,
        });
        return {
          status: 'completed',
          message: '已完成双向配对，反向凭据已写入对端（双方现可直接互发消息）',
        };
      }
      if (compRes.statusCode >= 400 && compRes.statusCode < 500) {
        let serverMsg = `HTTP ${compRes.statusCode}`;
        try {
          const errJson = JSON.parse(compRes.bodyText) as { error?: unknown };
          if (typeof errJson.error === 'string' && errJson.error.trim()) {
            serverMsg = errJson.error.trim();
          }
        } catch {
          /* ignore */
        }
        // Safe compensation: ONLY revoke if this exact operation created a brand-new binding
        if (issued.createdNewBinding) {
          await bridge
            .revokeBinding(issued.binding.publicKeySha256, randomUUID())
            .catch(() => undefined);
        }
        return {
          status: 'fallback_unidirectional',
          message: `正向连接已成功；对端拒绝写入反向凭据（${serverMsg}），已自动处理为仅单向连接`,
        };
      }
      // 5xx: unknown commit outcome on A — keep B's binding visible, do NOT blind-revoke
      return {
        status: 'unknown',
        message: `正向连接已成功；对端返回状态 ${compRes.statusCode}，反向同步结果待核对（可在「授权管理」核对或撤销）`,
      };
    } catch {
      // Network timeout / disconnect after sending complete: unknown outcome — do NOT blind-revoke
      return {
        status: 'unknown',
        message:
          '正向连接已成功；反向同步回包超时，结果待核对（请在对端确认或在本机「授权管理」核对）',
      };
    }
  }

  private applyWorkspaceVerifyResult(
    peerId: string,
    statusCode: number,
    bodyText: string,
    peerCertPem: string,
    netCfg?: ResolvedNetworkConfig,
  ): PeerComputerDto {
    const existing = this.store.getPeer(peerId);
    if (!existing) throw new Error('未找到已保存的目标 Host');
    const now = new Date().toISOString();
    if (statusCode === 200) {
      let caps: string[] = existing.capabilities;
      let authMeta: PeerAuthorizationMetaDto | undefined;
      try {
        const parsed = JSON.parse(bodyText) as {
          capabilities?: unknown;
          authorization?: {
            grantType?: unknown;
            grantId?: unknown;
            grantLabel?: unknown;
            direction?: unknown;
            allowedAgents?: unknown;
            expiresAt?: unknown;
          };
        };
        if (Array.isArray(parsed.capabilities)) {
          caps = parsed.capabilities.filter((c): c is string => typeof c === 'string');
        }
        if (parsed.authorization && typeof parsed.authorization === 'object') {
          const a = parsed.authorization;
          const allowedAgents = Array.isArray(a.allowedAgents)
            ? a.allowedAgents.filter(
                (x): x is 'codex' | 'antigravity' => x === 'codex' || x === 'antigravity',
              )
            : undefined;
          authMeta = {
            ...(a.grantType === 'permanent' || a.grantType === 'temporary'
              ? { grantType: a.grantType }
              : {}),
            ...(typeof a.grantId === 'string' ? { grantId: a.grantId } : {}),
            ...(typeof a.grantLabel === 'string' ? { grantLabel: a.grantLabel } : {}),
            ...(a.direction === 'bidirectional' || a.direction === 'unidirectional'
              ? { direction: a.direction }
              : {}),
            ...(allowedAgents && allowedAgents.length > 0 ? { allowedAgents } : {}),
            ...(typeof a.expiresAt === 'string' || a.expiresAt === null
              ? { expiresAt: a.expiresAt }
              : {}),
          };
        }
      } catch {
        /* ignore malformed workspace payload */
      }
      if (netCfg?.relayUrl && netCfg.roomId) {
        existing.relayRoute = {
          relayUrl: netCfg.relayUrl,
          roomId: netCfg.roomId,
          configRevision: netCfg.configRevision,
          active: true,
          lastVerifiedAt: now,
        };
      }
      existing.reachabilityStatus = 'reachable';
      existing.connectionStatus = 'connected';
      existing.authorizationStatus = 'authorized';
      existing.certificateChanged = false;
      existing.capabilities = caps;
      if (authMeta) existing.authorizationMeta = authMeta;
      else delete existing.authorizationMeta;
      existing.lastVerifiedAt = now;
      delete existing.lastError;
      delete existing.lastErrorCode;
      this.store.upsertPeer(existing);
      this.syncPeerToUnifiedRegistry(existing, { peerCertPem });
      this.options.onUpdate?.();
      return this.store.toPeerDto(existing);
    }
    return this.store.toPeerDto(existing);
  }

  /**
   * Recovers a pending claim whose response was lost, reusing the exact persisted X25519 keypair.
   */
  async recoverPendingClaim(peerId: string, hostKey: string): Promise<PeerComputerDto> {
    const existing = this.store.getPeer(peerId);
    if (!existing) throw new Error('未找到对应的待核对连接记录');
    const activeRoute = existing.routes.find((r) => r.active) ?? existing.routes[0];
    if (!activeRoute && !existing.relayRoute?.active) {
      throw new Error('缺少可用连接地址或有效中继路由');
    }
    return await this.pairHost(
      {
        peerId,
        ...(activeRoute ? { endpoint: activeRoute.endpoint } : { transport: 'relay' }),
        expectedFingerprint: existing.trustedFingerprint ?? existing.fingerprint,
        outOfBandVerified: true,
        hostKey,
        mode: 'host-key',
      },
      this.store.toPeerDto(existing),
    );
  }

  private async verifyWorkspaceOverRelay(
    existing: StoredPeerRecord,
    expectedFp: string,
    deviceToken: string,
    netCfg: ResolvedNetworkConfig,
  ): Promise<{ statusCode: number; bodyText: string; peerCertPem: string }> {
    if (!netCfg.relayUrl || !netCfg.roomSecret) {
      throw Object.assign(new Error('中继配置不完整'), { code: 'RELAY_NOT_CONFIGURED' });
    }
    const roomClient = new RelayRoomClient({
      relayUrl: netCfg.relayUrl,
      roomSecret: netCfg.roomSecret,
      ...(netCfg.accessToken ? { accessToken: netCfg.accessToken } : {}),
    });
    try {
      await roomClient.connect(10_000);
      const tunnel = await roomClient.openTunnel({
        targetHostId: existing.target.hostId,
        expectedTarget: existing.target,
        expectedFingerprint: expectedFp,
        timeoutMs: 10_000,
      });
      await tunnel.authenticateDevice(deviceToken, existing.target);
      const res = await tunnel.request({
        method: 'GET',
        path: '/v1/workspace',
        headers: { authorization: `Bearer ${deviceToken}` },
        timeoutMs: 8_000,
      });
      const peerCertPem = tunnel.hostCertPem;
      tunnel.close('VERIFY_DONE', true);
      return { statusCode: res.statusCode, bodyText: res.bodyText, peerCertPem };
    } finally {
      roomClient.close();
    }
  }

  /**
   * Verifies an authorized peer using its persisted independent device token against /v1/workspace.
   * Respects direct / relay / hybrid network mode; separately computes reachability, connection,
   * and authorization statuses.
   */
  async verifyPeer(peerId: string): Promise<PeerComputerDto> {
    const existing = this.store.getPeer(peerId);
    if (!existing) throw new Error('未找到已保存的目标 Host');
    const activeRoute = existing.routes.find((r) => r.active) ?? existing.routes[0];
    const netCfg = this.options.getNetworkConfig?.();
    const relayConfigured = Boolean(
      netCfg && netCfg.networkMode !== 'direct' && netCfg.relayUrl && netCfg.roomSecret,
    );
    const relayUsable =
      relayConfigured &&
      Boolean(
        existing.relayRoute?.active ||
        netCfg?.networkMode === 'relay' ||
        netCfg?.networkMode === 'hybrid',
      );
    if (!activeRoute && !relayUsable) {
      throw new Error('该目标缺少可用路由');
    }
    const expectedFp = existing.trustedFingerprint ?? existing.fingerprint;

    if (
      (existing.agentId === 'easywork' || existing.connectionMode === 'easywork-native') &&
      this.options.unifiedRegistry
    ) {
      const unifiedPeer = this.options.unifiedRegistry
        .listPeers()
        .find((p) => p.id === existing.id);
      const ewCred = unifiedPeer
        ? this.options.unifiedRegistry.resolveEasyWorkCredential(unifiedPeer)
        : null;
      if (unifiedPeer && ewCred) {
        const now = new Date().toISOString();
        try {
          const probe = await probeEasyWorkPeer(this.options.unifiedRegistry, existing.id);
          existing.reachabilityStatus = 'reachable';
          existing.connectionStatus = 'connected';
          existing.authorizationStatus = 'authorized';
          existing.certificateChanged = false;
          existing.capabilities = probe.capabilities;
          existing.lastVerifiedAt = now;
          delete existing.lastError;
          delete existing.lastErrorCode;
        } catch (error) {
          const err = error as NodeJS.ErrnoException;
          if (err.code === 'TLS_CERT_CHANGED') {
            existing.reachabilityStatus = 'tls_mismatch';
            existing.connectionStatus = 'error';
            existing.certificateChanged = true;
            existing.lastError = '对端 EasyWork TLS 证书已变化，需重新核验指纹';
            existing.lastErrorCode = 'TLS_CERT_CHANGED';
          } else if (err.code === 'CREDENTIALS_REJECTED') {
            existing.reachabilityStatus = 'reachable';
            existing.connectionStatus = 'disconnected';
            existing.authorizationStatus = 'credentials_rejected';
            existing.lastError = 'EasyWork 设备绑定已失效或被撤销，请重新配对';
            existing.lastErrorCode = 'CREDENTIALS_REJECTED';
          } else if (err.code === 'TIMEOUT') {
            existing.reachabilityStatus = 'timeout';
            existing.connectionStatus = 'disconnected';
            existing.lastError = '连接 EasyWork Host 超时';
            existing.lastErrorCode = 'TIMEOUT';
          } else {
            existing.reachabilityStatus = 'unreachable';
            existing.connectionStatus = 'disconnected';
            existing.lastError = err.message;
            existing.lastErrorCode = err.code ?? 'UNREACHABLE';
          }
        }
        this.store.upsertPeer(existing);
        this.options.onUpdate?.();
        return this.store.toPeerDto(existing);
      }
    }

    let deviceToken: string | null = null;
    if (existing.connectionMode === 'host-key') {
      deviceToken = this.store.revealSecret(existing.secrets.deviceTokenEnc);
      if (!deviceToken) {
        existing.connectionStatus = 'disconnected';
        existing.authorizationStatus = existing.pendingClaim ? 'pending_verification' : 'unpaired';
        this.store.upsertPeer(existing);
        this.options.onUpdate?.();
        return this.store.toPeerDto(existing);
      }
    }

    let verifiedCertPem: string | undefined;
    try {
      let res: { statusCode: number; bodyText: string; peerCertPem: string };
      const preferRelayOnly = netCfg?.networkMode === 'relay' || !activeRoute;

      if (preferRelayOnly) {
        if (!relayConfigured || !netCfg || !deviceToken) {
          throw Object.assign(new Error('当前未启用中继模式或缺少设备凭据'), {
            code: 'RELAY_UNAVAILABLE',
          });
        }
        res = await this.verifyWorkspaceOverRelay(existing, expectedFp, deviceToken, netCfg);
        if (res.statusCode === 200 && netCfg.relayUrl && netCfg.roomId) {
          existing.relayRoute = {
            relayUrl: netCfg.relayUrl,
            roomId: netCfg.roomId,
            configRevision: netCfg.configRevision,
            active: true,
            lastVerifiedAt: new Date().toISOString(),
          };
        }
      } else {
        const isEasyWorkPeer =
          existing.agentId === 'easywork' || existing.connectionMode === 'easywork-native';
        const verifyPath = isEasyWorkPeer ? '/host' : '/v1/workspace';
        try {
          res = await pinnedHttpsJsonRequest({
            endpointUrl: activeRoute.endpoint,
            path: verifyPath,
            method: 'GET',
            expectedFingerprint: expectedFp,
            ...(!isEasyWorkPeer && deviceToken ? { authorization: `Bearer ${deviceToken}` } : {}),
            timeoutMs: 5_000,
          });
        } catch (directErr) {
          const directCode = (directErr as NodeJS.ErrnoException | undefined)?.code;
          // Never mask TLS_CERT_CHANGED by falling back!
          if (
            directCode === 'TLS_CERT_CHANGED' ||
            netCfg?.networkMode !== 'hybrid' ||
            !relayConfigured ||
            !netCfg ||
            !deviceToken
          ) {
            throw directErr;
          }
          res = await this.verifyWorkspaceOverRelay(existing, expectedFp, deviceToken, netCfg);
          if (res.statusCode === 200 && netCfg.relayUrl && netCfg.roomId) {
            existing.relayRoute = {
              relayUrl: netCfg.relayUrl,
              roomId: netCfg.roomId,
              configRevision: netCfg.configRevision,
              active: true,
              lastVerifiedAt: new Date().toISOString(),
            };
          }
        }
      }
      verifiedCertPem = res.peerCertPem;

      const now = new Date().toISOString();
      if (res.statusCode === 200) {
        const isEasyWorkPeer =
          existing.agentId === 'easywork' || existing.connectionMode === 'easywork-native';
        if (isEasyWorkPeer) {
          const parsedEasyWork = JSON.parse(res.bodyText) as {
            version?: unknown;
            fingerprint?: unknown;
            target?: { desktopDeviceId?: unknown; hostId?: unknown };
          };
          const declaredFp =
            typeof parsedEasyWork.fingerprint === 'string'
              ? parsedEasyWork.fingerprint.toLowerCase()
              : '';
          const declaredHostId = String(
            parsedEasyWork.target?.desktopDeviceId ?? parsedEasyWork.target?.hostId ?? '',
          );
          if (
            parsedEasyWork.version !== 1 ||
            declaredFp !== expectedFp ||
            (declaredHostId && declaredHostId !== existing.target.hostId)
          ) {
            existing.reachabilityStatus = 'target_mismatch';
            existing.connectionStatus = 'error';
            existing.lastVerifiedAt = now;
            existing.lastError = 'EasyWork 目标身份或证书指纹校验不匹配';
            existing.lastErrorCode = 'TARGET_MISMATCH';
            this.store.upsertPeer(existing);
            this.options.onUpdate?.();
            return this.store.toPeerDto(existing);
          }
        }
        let caps: string[] = existing.capabilities;
        let authMeta: PeerAuthorizationMetaDto | undefined;
        try {
          const parsed = JSON.parse(res.bodyText) as {
            capabilities?: unknown;
            authorization?: {
              grantType?: unknown;
              grantId?: unknown;
              grantLabel?: unknown;
              direction?: unknown;
              allowedAgents?: unknown;
              expiresAt?: unknown;
            };
          };
          if (Array.isArray(parsed.capabilities)) {
            caps = parsed.capabilities.filter((c): c is string => typeof c === 'string');
          }
          if (parsed.authorization && typeof parsed.authorization === 'object') {
            const a = parsed.authorization;
            const allowedAgents = Array.isArray(a.allowedAgents)
              ? a.allowedAgents.filter(
                  (x): x is 'codex' | 'antigravity' => x === 'codex' || x === 'antigravity',
                )
              : undefined;
            authMeta = {
              ...(a.grantType === 'permanent' || a.grantType === 'temporary'
                ? { grantType: a.grantType }
                : {}),
              ...(typeof a.grantId === 'string' ? { grantId: a.grantId } : {}),
              ...(typeof a.grantLabel === 'string' ? { grantLabel: a.grantLabel } : {}),
              ...(a.direction === 'bidirectional' || a.direction === 'unidirectional'
                ? { direction: a.direction }
                : {}),
              ...(allowedAgents && allowedAgents.length > 0 ? { allowedAgents } : {}),
              ...(typeof a.expiresAt === 'string' || a.expiresAt === null
                ? { expiresAt: a.expiresAt }
                : {}),
            };
          }
        } catch {
          /* Keep existing capabilities if payload differs. */
        }
        existing.reachabilityStatus = 'reachable';
        existing.connectionStatus = 'connected';
        existing.authorizationStatus = 'authorized';
        existing.certificateChanged = false;
        existing.capabilities = caps;
        if (authMeta) existing.authorizationMeta = authMeta;
        else delete existing.authorizationMeta;
        existing.lastVerifiedAt = now;
        delete existing.lastError;
        delete existing.lastErrorCode;
      } else if (res.statusCode === 401) {
        let expired = false;
        try {
          const errJson = JSON.parse(res.bodyText) as { code?: unknown };
          expired = errJson.code === 'AUTH_GRANT_EXPIRED';
        } catch {
          /* Plain 401 body. */
        }
        existing.reachabilityStatus = 'reachable';
        existing.connectionStatus = 'disconnected';
        existing.authorizationStatus = 'credentials_rejected';
        existing.lastVerifiedAt = now;
        existing.lastError = expired
          ? '临时授权已到期，请向对方申请新的授权码后重新配对'
          : '现有设备凭据被目标 Host 拒绝（401），可能已撤销或失效';
        existing.lastErrorCode = expired ? 'AUTH_GRANT_EXPIRED' : 'HTTP_401';
      } else if (res.statusCode === 403) {
        existing.reachabilityStatus = 'reachable';
        existing.connectionStatus = 'disconnected';
        existing.authorizationStatus = 'forbidden';
        existing.lastVerifiedAt = now;
        existing.lastError = '目标 Host 拒绝访问（403）';
        existing.lastErrorCode = 'HTTP_403';
      } else {
        existing.reachabilityStatus = 'reachable';
        existing.connectionStatus = 'error';
        existing.lastVerifiedAt = now;
        existing.lastError = `连接核验返回状态 ${res.statusCode}`;
        existing.lastErrorCode = `HTTP_${res.statusCode}`;
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'TLS_CERT_CHANGED') {
        existing.reachabilityStatus = 'tls_mismatch';
        existing.connectionStatus = 'error';
        existing.certificateChanged = true;
        if (activeRoute) {
          existing.routes = existing.routes.map((r) =>
            r.endpoint === activeRoute.endpoint ? { ...r, active: false } : r,
          );
        }
        if (existing.relayRoute) {
          existing.relayRoute = { ...existing.relayRoute, active: false };
        }
        existing.lastError = '对端 TLS 证书已变化，受影响路由已停用，需重新核验指纹';
        existing.lastErrorCode = 'TLS_CERT_CHANGED';
      } else if (err.code === 'RELAY_AUTH_FAILED' || err.code === 'AUTH_GRANT_EXPIRED') {
        existing.reachabilityStatus = 'reachable';
        existing.connectionStatus = 'disconnected';
        existing.authorizationStatus = 'credentials_rejected';
        existing.lastError =
          err.code === 'AUTH_GRANT_EXPIRED'
            ? '临时授权已到期，请向对方申请新的授权码后重新配对'
            : '中继设备凭据被目标 Host 拒绝，可能已撤销或失效';
        existing.lastErrorCode = err.code;
      } else if (err.code === 'TIMEOUT' || err.code === 'RELAY_STREAM_TIMEOUT') {
        existing.reachabilityStatus = 'timeout';
        existing.connectionStatus = 'disconnected';
        existing.lastError = '连接目标 Host 超时';
        existing.lastErrorCode = 'TIMEOUT';
      } else {
        existing.reachabilityStatus = 'unreachable';
        existing.connectionStatus = 'disconnected';
        existing.lastError = err.message;
        existing.lastErrorCode = err.code ?? 'UNREACHABLE';
      }
    }

    this.store.upsertPeer(existing);
    this.syncPeerToUnifiedRegistry(existing, {
      ...(verifiedCertPem ? { peerCertPem: verifiedCertPem } : {}),
      ...(existing.authorizationStatus === 'revoked' ? { clearCredential: true } : {}),
    });
    this.options.onUpdate?.();
    return this.store.toPeerDto(existing);
  }

  closePeerConnection(peerId: string): PeerComputerDto {
    const existing = this.store.getPeer(peerId);
    if (!existing) throw new Error('未找到该连接');
    // Disconnect keeps configuration & device credentials intact (§5.2)
    existing.connectionStatus = 'disconnected';
    delete existing.lastError;
    existing.lastErrorCode = 'USER_DISCONNECTED';
    this.store.upsertPeer(existing);
    this.options.onUpdate?.();
    return this.store.toPeerDto(existing);
  }

  forgetPeer(peerId: string): { removed: boolean } {
    const removedStore = this.store.removePeer(peerId);
    let removedUnified = false;
    try {
      removedUnified = Boolean(this.options.unifiedRegistry?.removePeer(peerId));
    } catch {
      /* Ignore secondary unified cleanup error. */
    }
    const removed = removedStore || removedUnified;
    if (removed) this.options.onUpdate?.();
    return { removed };
  }

  setPeerAlias(peerId: string, alias: string): PeerComputerDto {
    const existing = this.store.getPeer(peerId);
    if (!existing) throw new Error('未找到该连接');
    const trimmed = alias.trim().slice(0, 64);
    if (trimmed) existing.alias = trimmed;
    else delete existing.alias;
    this.store.upsertPeer(existing);
    this.syncPeerToUnifiedRegistry(existing);
    this.options.onUpdate?.();
    return this.store.toPeerDto(existing);
  }
}
