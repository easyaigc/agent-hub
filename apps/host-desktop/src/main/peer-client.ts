import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  X509Certificate,
} from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import {
  codexPrivateConnectionContext,
  machineRuntimeTargetKey,
  type CodexPrivateConnectionReply,
} from '@codex-manage/protocol';
import type { UnifiedPeerRegistry } from '@codex-manage/service-runtime';
import type { PairHostInput, PeerComputerDto } from '../shared/ipc-contract.js';
import { probeHttpsHostDescriptor } from './discovery.js';
import type { DesktopManagerStore, StoredPeerRecord } from './store.js';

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
  const parsed = new URL(options.endpointUrl);
  const expectedFp = options.expectedFingerprint.toLowerCase();
  const timeoutMs = options.timeoutMs ?? 8_000;

  return await new Promise((resolveReq, rejectReq) => {
    let settled = false;
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port ? Number(parsed.port) : 443,
        path: options.path,
        method: options.method,
        agent: false,
        rejectUnauthorized: false,
        headers: {
          Accept: 'application/json',
          Connection: 'close',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.authorization ? { Authorization: options.authorization } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const tlsSocket = res.socket as {
          getPeerX509Certificate?: () => X509Certificate | undefined;
          getPeerCertificate?: (detailed?: boolean) => { raw?: Buffer };
        };
        const x509 =
          tlsSocket.getPeerX509Certificate?.() ??
          (() => {
            const rawCert = tlsSocket.getPeerCertificate?.(false)?.raw;
            return rawCert ? new X509Certificate(rawCert) : undefined;
          })();
        if (!x509) {
          req.destroy();
          finish(Object.assign(new Error('无法验证对端 TLS 证书'), { code: 'TLS_MISSING' }));
          return;
        }
        const peerFp = x509.fingerprint256.replaceAll(':', '').toLowerCase();
        const peerCertPem = x509.toString();
        if (peerFp !== expectedFp) {
          req.destroy();
          finish(
            Object.assign(new Error('对端 TLS 证书指纹发生变化，已停止发送凭据并等待重新核验'), {
              code: 'TLS_CERT_CHANGED',
            }),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) {
            req.destroy();
            finish(Object.assign(new Error('响应过大'), { code: 'RESPONSE_TOO_LARGE' }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(undefined, {
            statusCode: res.statusCode ?? 0,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            peerFingerprint: peerFp,
            peerCertPem,
          });
        });
      },
    );
    const finish = (
      err?: Error,
      val?: { statusCode: number; bodyText: string; peerFingerprint: string; peerCertPem: string },
    ) => {
      if (settled) return;
      settled = true;
      if (err) rejectReq(err);
      else resolveReq(val!);
    };
    req.on('timeout', () => {
      req.destroy();
      finish(Object.assign(new Error('请求超时，响应结果待核对'), { code: 'TIMEOUT' }));
    });
    req.on('error', (err) => finish(err));
    if (options.body) req.write(options.body);
    req.end();
  });
}

export class PeerConnectionManager {
  constructor(
    private readonly store: DesktopManagerStore,
    private readonly options: {
      allowLoopback?: boolean;
      unifiedRegistry?: UnifiedPeerRegistry;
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
          ...(record.capabilities.includes('antigravity:desktop:v1')
            ? { supportsAntigravity: true }
            : {}),
          capabilities: record.capabilities,
          authorizationStatus: record.authorizationStatus,
          authKind: revealedToken ? 'device-token-v1' : 'none',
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

    // 1. Preflight unauthenticated re-read on the target endpoint
    const fresh = await probeHttpsHostDescriptor(input.endpoint, {
      allowLoopback: this.options.allowLoopback ?? false,
      timeoutMs: 5_000,
    });
    if (fresh.tlsPeerFingerprint !== expectedFp) {
      throw Object.assign(new Error('目标 Host 的实际 TLS 证书指纹与核验值不一致，已中止配对'), {
        code: 'TLS_MISMATCH',
      });
    }
    const machineId = machineRuntimeTargetKey(fresh.target);
    if (candidateHint && machineId !== candidateHint.id) {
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
      // Explicit legacy automatic compatibility path without transmitting any Host Key
      const record: StoredPeerRecord = {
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
        connectionMode: 'automatic',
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
        discoveryStatus: 'saved',
        reachabilityStatus: 'reachable',
        connectionStatus: 'connected',
        authorizationStatus: 'authorized',
        capabilities: [],
        lastVerifiedAt: now,
        secrets: existing?.secrets ?? {},
      };
      this.store.upsertPeer(record);
      this.options.onUpdate?.();
      return this.store.toPeerDto(record);
    }

    const rawHostKey = input.hostKey?.trim() ?? '';
    if (!rawHostKey) {
      throw Object.assign(new Error('请输入目标 Host 管理密钥'), { code: 'HOST_KEY_REQUIRED' });
    }
    const hostKeyBuf = Buffer.from(rawHostKey, 'utf8');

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
      const completedRecord: StoredPeerRecord = {
        ...pendingRecord,
        connectionStatus: 'connected',
        authorizationStatus: 'authorized',
        lastVerifiedAt: new Date().toISOString(),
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
      // Immediately verify workspace reachability using the new independent device credential!
      return await this.verifyPeer(machineId);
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
  }

  /**
   * Recovers a pending claim whose response was lost, reusing the exact persisted X25519 keypair.
   */
  async recoverPendingClaim(peerId: string, hostKey: string): Promise<PeerComputerDto> {
    const existing = this.store.getPeer(peerId);
    if (!existing) throw new Error('未找到对应的待核对连接记录');
    const activeRoute = existing.routes.find((r) => r.active) ?? existing.routes[0];
    if (!activeRoute) throw new Error('缺少可用连接地址');
    return await this.pairHost(
      {
        peerId,
        endpoint: activeRoute.endpoint,
        expectedFingerprint: existing.trustedFingerprint ?? existing.fingerprint,
        hostKey,
        mode: 'host-key',
      },
      this.store.toPeerDto(existing),
    );
  }

  /**
   * Verifies an authorized peer using its persisted independent device token against /v1/workspace.
   * Separately computes reachability, connection, and authorization statuses.
   */
  async verifyPeer(peerId: string): Promise<PeerComputerDto> {
    const existing = this.store.getPeer(peerId);
    if (!existing) throw new Error('未找到已保存的目标 Host');
    const activeRoute = existing.routes.find((r) => r.active) ?? existing.routes[0];
    if (!activeRoute) throw new Error('该目标缺少可用路由');
    const expectedFp = existing.trustedFingerprint ?? existing.fingerprint;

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
      const res = await pinnedHttpsJsonRequest({
        endpointUrl: activeRoute.endpoint,
        path: '/v1/workspace',
        method: 'GET',
        expectedFingerprint: expectedFp,
        ...(deviceToken ? { authorization: `Bearer ${deviceToken}` } : {}),
        timeoutMs: 5_000,
      });
      verifiedCertPem = res.peerCertPem;

      const now = new Date().toISOString();
      if (res.statusCode === 200) {
        let caps: string[] = existing.capabilities;
        let authMeta = existing.authorizationMeta;
        try {
          const parsed = JSON.parse(res.bodyText) as {
            capabilities?: unknown;
            authorization?: {
              grantType?: unknown;
              grantId?: unknown;
              grantLabel?: unknown;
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
        existing.routes = existing.routes.map((r) =>
          r.endpoint === activeRoute.endpoint ? { ...r, active: false } : r,
        );
        existing.lastError = '对端 TLS 证书已变化，受影响路由已停用，需重新核验指纹';
        existing.lastErrorCode = 'TLS_CERT_CHANGED';
      } else if (err.code === 'TIMEOUT') {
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
