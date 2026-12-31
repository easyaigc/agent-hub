import { createHash, X509Certificate } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  machineRuntimeTargetKey,
  type HostAccessGrantAgent,
  type HostAccessGrantDirection,
  type HostAccessGrantType,
  type RelayPeerRoute,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from './host-lifecycle.js';

export interface UnifiedPeerRoute {
  kind: 'lan' | 'tailscale' | 'manual' | 'bonjour';
  endpoint: string;
  lastVerifiedAt?: string;
  active: boolean;
}

export interface UnifiedAntigravitySummary {
  mode?: 'machine-v2' | 'bound-v1';
  conversationId?: string;
  conversationCount?: number;
  target?: RuntimeTarget;
  ready?: boolean;
  phase?: string;
  checkedAt?: string;
}

export type UnifiedAuthorizationStatus =
  | 'unpaired'
  | 'pending_verification'
  | 'authorized'
  | 'credentials_rejected'
  | 'revoked'
  | 'forbidden';

export type UnifiedAuthKind =
  'device-token-v1' | 'legacy-client-key' | 'easywork-binding-v1' | 'none';

export interface EasyWorkAccountRecord {
  authority: string;
  subject: string;
}

export interface EasyWorkTargetRecord {
  account: EasyWorkAccountRecord;
  desktopDeviceId: string;
  workspaceId: string;
  runtimeId: string;
}

export interface EasyWorkBindingRecord {
  bindingId: string;
  account: EasyWorkAccountRecord;
  desktopDeviceId: string;
  mobileDeviceId: string;
  desktopPublicKey: string;
  mobilePublicKey: string;
  target: EasyWorkTargetRecord;
  status: string;
  createdAt: string;
  confirmedAt?: string;
}

export interface UnifiedPeerAuthorizationMeta {
  grantType?: HostAccessGrantType;
  grantId?: string;
  grantLabel?: string;
  direction?: HostAccessGrantDirection;
  allowedAgents?: readonly HostAccessGrantAgent[];
  expiresAt?: string | null;
}

export interface UnifiedPeerEntry {
  id: string;
  agentId: 'codex' | 'easywork';
  name: string;
  alias?: string;
  target: RuntimeTarget;
  connectionMode: 'host-key' | 'automatic' | 'easywork-native';
  fingerprint: string;
  trustedFingerprint?: string;
  certificatePath?: string;
  certificateChanged: boolean;
  routes: UnifiedPeerRoute[];
  /** Independent optional Relay route; never placed into `routes[]` so older LAN clients ignore it. */
  relayRoute?: RelayPeerRoute;
  supportsAntigravity?: boolean;
  antigravity?: UnifiedAntigravitySummary;
  authorizationMeta?: UnifiedPeerAuthorizationMeta;
  capabilities: string[];
  authorizationStatus: UnifiedAuthorizationStatus;
  authKind: UnifiedAuthKind;
  devicePublicKeySha256?: string;
  lastVerifiedAt?: string;
  updatedAt: string;
  source?: 'unified-v2' | 'legacy-hosts-json';
}

export interface UnifiedPeerCredential {
  peerId: string;
  hostId: string;
  authKind: 'device-token-v1' | 'legacy-client-key' | 'easywork-binding-v1';
  deviceToken?: string;
  x25519PrivateKeyPem?: string;
  x25519PublicKeyBase64Url?: string;
  easyWorkBinding?: EasyWorkBindingRecord;
  easyWorkPrivateKeyBase64Url?: string;
  easyWorkPublicKeyBase64Url?: string;
  updatedAt: string;
}

interface PersistedPeerRegistryV2 {
  schemaVersion: 2;
  updatedAt: string;
  peers: Record<string, UnifiedPeerEntry>;
  dismissedLegacyHostIds?: string[];
}

interface PersistedCredentialsV2 {
  schemaVersion: 2;
  updatedAt: string;
  /** Strictly revocable per-device credentials (never stores remote Host Key). */
  credentials: Record<string, UnifiedPeerCredential>;
}

interface LegacyHostsJsonEntry {
  agentId?: unknown;
  workspaceId?: unknown;
  runtimeId?: unknown;
  target?: { agentId?: unknown; hostId?: unknown; workspaceId?: unknown; runtimeId?: unknown };
  endpoints?: unknown;
  name?: unknown;
  hostId?: unknown;
  endpoint?: unknown;
  lanEndpoint?: unknown;
  tailscaleIp?: unknown;
  tlsPort?: unknown;
  connectionMode?: unknown;
  clientKey?: unknown;
  tlsPin?: {
    sha256?: unknown;
    certificatePath?: unknown;
  };
  verification?: {
    capabilities?: unknown;
    checkedAt?: unknown;
  };
}

interface LegacyHostsJson {
  schemaVersion?: unknown;
  hosts?: unknown;
}

export function resolveAgentHubConfigDir(explicitDir?: string): string {
  const raw = explicitDir?.trim() || process.env.AGENT_HUB_CONFIG_DIR?.trim();
  if (raw) return resolve(raw);
  return join(homedir(), '.config', 'agent-hub');
}

export function assertSafePrivateRead(filePath: string, expectDirectory = false): void {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || (expectDirectory ? !stat.isDirectory() : !stat.isFile())) {
    throw Object.assign(new Error(`UNSAFE_PRIVATE_PATH: ${filePath}`), {
      code: 'UNSAFE_PRIVATE_PATH',
    });
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw Object.assign(new Error(`UNSAFE_PRIVATE_OWNER: ${filePath}`), {
        code: 'UNSAFE_PRIVATE_PERMISSIONS',
      });
    }
    if (stat.mode & 0o077) {
      throw Object.assign(new Error(`UNSAFE_PRIVATE_PERMISSIONS: ${filePath}`), {
        code: 'UNSAFE_PRIVATE_PERMISSIONS',
      });
    }
  }
}

function classifyRouteKind(endpoint: string): UnifiedPeerRoute['kind'] {
  try {
    const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host.startsWith('100.') || host.startsWith('fd7a:115c:a1e0:') || host.endsWith('.ts.net')) {
      return 'tailscale';
    }
    if (host.endsWith('.local')) return 'bonjour';
    return 'lan';
  } catch {
    return 'manual';
  }
}

function sanitizeSafeFileToken(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 96);
  return cleaned || createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

function mergeRoutes(
  primary: readonly UnifiedPeerRoute[],
  secondary: readonly UnifiedPeerRoute[],
): UnifiedPeerRoute[] {
  const byEndpoint = new Map<string, UnifiedPeerRoute>();
  for (const r of primary) {
    if (r.endpoint) byEndpoint.set(r.endpoint, { ...r });
  }
  for (const r of secondary) {
    if (r.endpoint && !byEndpoint.has(r.endpoint)) {
      byEndpoint.set(r.endpoint, { ...r, active: false });
    }
  }
  const merged = [...byEndpoint.values()];
  if (merged.length > 0 && !merged.some((r) => r.active)) {
    merged[0]!.active = true;
  }
  return merged;
}

/**
 * Single source of truth for Agent Hub peer configurations and revocable per-device
 * credentials under `~/.config/agent-hub/` (zero Keychain prompts, strictly private
 * 0600 POSIX / single-user Windows DACL files, backward-compatible with legacy `hosts.json`).
 */
export class UnifiedPeerRegistry {
  readonly configDir: string;
  readonly peersPath: string;
  readonly credentialsPath: string;
  readonly certsDir: string;
  readonly operationsDir: string;
  readonly legacyHostsPath: string;
  readonly lockPath: string;
  private lockDepth = 0;

  constructor(explicitDir?: string) {
    this.configDir = resolveAgentHubConfigDir(explicitDir);
    this.peersPath = join(this.configDir, 'peers-v2.json');
    this.credentialsPath = join(this.configDir, 'credentials-v2.json');
    this.certsDir = join(this.configDir, 'certs');
    this.operationsDir = join(this.configDir, 'operations');
    this.legacyHostsPath = join(this.configDir, 'hosts.json');
    this.lockPath = join(this.configDir, '.registry.lock');
  }

  /**
   * Cross-process advisory exclusive lock protecting read-modify-write sequences
   * across `peers-v2.json` and `credentials-v2.json` (Host Agent, Desktop Manager, CLI).
   * Re-reads authoritative disk state inside the lock; recovers stale locks from dead PIDs.
   */
  withRegistryLock<T>(fn: () => T, timeoutMs = 3_000): T {
    if (this.lockDepth > 0) {
      return fn();
    }
    ensurePrivateDirectory(this.configDir);
    const deadline = Date.now() + timeoutMs;
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    let acquired = false;
    while (!acquired) {
      try {
        const fd = openSync(
          this.lockPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
          0o600,
        );
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }) + '\n');
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw err;
        // Reclaim stale lock if holder PID no longer exists or lock is older than 15s.
        try {
          const stat = lstatSync(this.lockPath);
          let stale = Date.now() - stat.mtimeMs > 15_000;
          if (!stale) {
            try {
              const info = JSON.parse(readFileSync(this.lockPath, 'utf8')) as { pid?: unknown };
              if (typeof info.pid === 'number' && info.pid > 0 && info.pid !== process.pid) {
                try {
                  process.kill(info.pid, 0);
                } catch (killErr) {
                  if ((killErr as NodeJS.ErrnoException).code === 'ESRCH') {
                    stale = true;
                  }
                }
              }
            } catch {
              if (Date.now() - stat.mtimeMs > 2_000) stale = true;
            }
          }
          if (stale) {
            try {
              unlinkSync(this.lockPath);
              continue;
            } catch {
              /* Another contender may have cleaned it up. */
            }
          }
        } catch {
          /* Lock disappeared between attempts; retry immediately. */
          continue;
        }
        if (Date.now() >= deadline) {
          throw Object.assign(new Error('UNIFIED_REGISTRY_LOCK_TIMEOUT'), {
            code: 'REGISTRY_LOCK_TIMEOUT',
          });
        }
        Atomics.wait(waitBuf, 0, 0, 20 + Math.floor(Math.random() * 25));
      }
    }
    this.lockDepth += 1;
    try {
      return fn();
    } finally {
      this.lockDepth -= 1;
      if (this.lockDepth === 0) {
        try {
          unlinkSync(this.lockPath);
        } catch {
          /* Already removed. */
        }
      }
    }
  }

  /**
   * Returns the raw v2 credential record (including `updatedAt` timestamp) for generation reconciliation.
   */
  resolveCredentialRecord(peerId: string): UnifiedPeerCredential | null {
    const creds = this.readV2Credentials();
    return creds.credentials[peerId] ?? null;
  }

  private readV2Peers(): PersistedPeerRegistryV2 {
    if (!existsSync(this.peersPath)) {
      return { schemaVersion: 2, updatedAt: new Date(0).toISOString(), peers: {} };
    }
    assertSafePrivateRead(this.peersPath);
    const parsed = JSON.parse(
      readFileSync(this.peersPath, 'utf8'),
    ) as Partial<PersistedPeerRegistryV2>;
    if (parsed.schemaVersion !== 2 || !parsed.peers || typeof parsed.peers !== 'object') {
      throw Object.assign(new Error('INCOMPATIBLE_PEERS_V2_REGISTRY'), {
        code: 'INCOMPATIBLE_REGISTRY',
      });
    }
    const dismissedLegacyHostIds = Array.isArray(parsed.dismissedLegacyHostIds)
      ? parsed.dismissedLegacyHostIds.filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        )
      : undefined;
    return {
      schemaVersion: 2,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      peers: parsed.peers,
      ...(dismissedLegacyHostIds && dismissedLegacyHostIds.length > 0
        ? { dismissedLegacyHostIds }
        : {}),
    };
  }

  private readV2Credentials(): PersistedCredentialsV2 {
    if (!existsSync(this.credentialsPath)) {
      return { schemaVersion: 2, updatedAt: new Date(0).toISOString(), credentials: {} };
    }
    assertSafePrivateRead(this.credentialsPath);
    const parsed = JSON.parse(
      readFileSync(this.credentialsPath, 'utf8'),
    ) as Partial<PersistedCredentialsV2>;
    if (
      parsed.schemaVersion !== 2 ||
      !parsed.credentials ||
      typeof parsed.credentials !== 'object'
    ) {
      throw Object.assign(new Error('INCOMPATIBLE_CREDENTIALS_V2_STORE'), {
        code: 'INCOMPATIBLE_CREDENTIALS',
      });
    }
    return {
      schemaVersion: 2,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      credentials: parsed.credentials,
    };
  }

  private readLegacyHosts(): Array<{
    peer: UnifiedPeerEntry;
    legacyClientKey?: string;
  }> {
    if (!existsSync(this.legacyHostsPath)) return [];
    try {
      assertSafePrivateRead(this.legacyHostsPath);
      const parsed = JSON.parse(readFileSync(this.legacyHostsPath, 'utf8')) as LegacyHostsJson;
      if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.hosts)) return [];
      const out: Array<{ peer: UnifiedPeerEntry; legacyClientKey?: string }> = [];
      for (const raw of parsed.hosts as LegacyHostsJsonEntry[]) {
        if (typeof raw.hostId !== 'string' || !raw.hostId.trim()) continue;
        const hostId = raw.hostId.trim();
        const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : hostId;
        // EasyWork used a separate device binding even in hosts.json. Import only
        // its routing hints, never a Codex key or an assumed authorization.
        const easyWork = raw.agentId === 'easywork' || raw.target?.agentId === 'easywork';
        const workspaceId = raw.target?.workspaceId ?? raw.workspaceId;
        const runtimeId = raw.target?.runtimeId ?? raw.runtimeId;
        if (
          easyWork &&
          ((raw.target?.hostId !== undefined && raw.target.hostId !== hostId) ||
            (raw.agentId !== undefined && raw.agentId !== 'easywork') ||
            (raw.target?.agentId !== undefined && raw.target.agentId !== 'easywork') ||
            typeof workspaceId !== 'string' ||
            !workspaceId.trim() ||
            typeof runtimeId !== 'string' ||
            !runtimeId.trim())
        )
          continue;
        const agentId = easyWork ? 'easywork' : 'codex';
        const target: RuntimeTarget = {
          agentId,
          hostId,
          workspaceId: easyWork ? String(workspaceId).trim() : hostId,
          runtimeId: easyWork ? String(runtimeId).trim() : 'desktop-runtime',
        };
        const id = machineRuntimeTargetKey(target);
        const routes: UnifiedPeerRoute[] = [];
        const addUrl = (u: unknown) => {
          if (typeof u !== 'string' || !u.startsWith('https://')) return;
          if (!routes.some((r) => r.endpoint === u)) {
            routes.push({
              kind: classifyRouteKind(u),
              endpoint: u,
              active: routes.length === 0,
            });
          }
        };
        addUrl(raw.lanEndpoint);
        addUrl(raw.endpoint);
        if (easyWork && Array.isArray(raw.endpoints)) raw.endpoints.forEach(addUrl);
        if (typeof raw.tailscaleIp === 'string' && raw.tailscaleIp.trim()) {
          const port =
            typeof raw.tlsPort === 'number' && Number.isInteger(raw.tlsPort)
              ? raw.tlsPort
              : easyWork
                ? 4319
                : 8796;
          addUrl(`https://${raw.tailscaleIp.trim()}:${port}`);
        }
        const sha =
          typeof raw.tlsPin?.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(raw.tlsPin.sha256)
            ? raw.tlsPin.sha256.toLowerCase()
            : '';
        const certPath =
          typeof raw.tlsPin?.certificatePath === 'string' && isAbsolute(raw.tlsPin.certificatePath)
            ? raw.tlsPin.certificatePath
            : undefined;
        const caps = Array.isArray(raw.verification?.capabilities)
          ? raw.verification.capabilities.filter((c): c is string => typeof c === 'string')
          : [];
        const clientKey =
          !easyWork && typeof raw.clientKey === 'string' && raw.clientKey.trim()
            ? raw.clientKey.trim()
            : undefined;
        out.push({
          peer: {
            id,
            agentId,
            name,
            target,
            connectionMode: easyWork ? 'easywork-native' : 'host-key',
            fingerprint: sha,
            ...(sha ? { trustedFingerprint: sha } : {}),
            ...(certPath ? { certificatePath: certPath } : {}),
            certificateChanged: false,
            routes,
            ...(caps.includes('antigravity:desktop:v1') ? { supportsAntigravity: true } : {}),
            capabilities: caps,
            authorizationStatus: clientKey ? 'authorized' : 'unpaired',
            authKind: clientKey ? 'legacy-client-key' : 'none',
            ...(typeof raw.verification?.checkedAt === 'string'
              ? { lastVerifiedAt: raw.verification.checkedAt }
              : {}),
            updatedAt:
              typeof raw.verification?.checkedAt === 'string'
                ? raw.verification.checkedAt
                : new Date(0).toISOString(),
            source: 'legacy-hosts-json',
          },
          ...(clientKey ? { legacyClientKey: clientKey } : {}),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Lists all peers from `peers-v2.json` merged with backward-compatible legacy `hosts.json`.
   * V2 entries take precedence over legacy entries for the same `hostId`, while inheriting
   * missing secondary routes or TLS certificate paths from legacy entries.
   */
  listPeers(): UnifiedPeerEntry[] {
    const v2 = this.readV2Peers();
    const creds = this.readV2Credentials();
    const byPeerId = new Map<string, UnifiedPeerEntry>();
    const v2HostIds = new Set<string>();

    for (const peer of Object.values(v2.peers)) {
      const hasV2Token = Boolean(creds.credentials[peer.id]?.deviceToken);
      v2HostIds.add(peer.target.hostId);
      byPeerId.set(peer.id, {
        ...peer,
        source: 'unified-v2',
        ...(hasV2Token ? { authKind: 'device-token-v1' as const } : {}),
      });
    }

    const dismissedLegacy = new Set(v2.dismissedLegacyHostIds ?? []);

    for (const { peer: legacy } of this.readLegacyHosts()) {
      const exactExisting = byPeerId.get(legacy.id);
      if (exactExisting) {
        exactExisting.routes = mergeRoutes(exactExisting.routes, legacy.routes);
        if (!exactExisting.certificatePath && legacy.certificatePath) {
          exactExisting.certificatePath = legacy.certificatePath;
        }
        if (!exactExisting.trustedFingerprint && legacy.trustedFingerprint) {
          exactExisting.trustedFingerprint = legacy.trustedFingerprint;
          if (!exactExisting.fingerprint) exactExisting.fingerprint = legacy.trustedFingerprint;
        }
      } else if (
        !dismissedLegacy.has(legacy.target.hostId) &&
        !v2HostIds.has(legacy.target.hostId)
      ) {
        byPeerId.set(legacy.id, legacy);
      }
    }

    return [...byPeerId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Resolves a peer by exact `id` (full machineRuntimeTargetKey) first, then unique `hostId`,
   * exact `alias`/`name`, or unique case-insensitive substring. Multiple matches throw AMBIGUOUS_PEER_SELECTOR.
   */
  resolvePeer(selector: string, options?: { agentId?: 'codex' | 'easywork' }): UnifiedPeerEntry {
    const trimmed = selector.trim();
    if (!trimmed) {
      throw Object.assign(new Error('PEER_SELECTOR_REQUIRED'), { code: 'PEER_SELECTOR_REQUIRED' });
    }
    const allPeers = this.listPeers();
    const exactId = allPeers.find((p) => p.id === trimmed);
    if (exactId) return exactId;

    const peers = options?.agentId
      ? allPeers.filter((p) => p.agentId === options.agentId)
      : allPeers;

    const byHostId = peers.filter((p) => p.target.hostId === trimmed);
    if (byHostId.length === 1) return byHostId[0]!;
    if (byHostId.length > 1) {
      throw Object.assign(
        new Error(
          `AMBIGUOUS_PEER_SELECTOR: ${trimmed} matched multiple targets (${byHostId.map((p) => p.id).join(', ')})`,
        ),
        { code: 'AMBIGUOUS_PEER_SELECTOR' },
      );
    }

    const lower = trimmed.toLowerCase();
    const exactName = peers.filter(
      (p) => p.alias?.toLowerCase() === lower || p.name.toLowerCase() === lower,
    );
    if (exactName.length === 1) return exactName[0]!;
    if (exactName.length > 1) {
      throw Object.assign(new Error(`AMBIGUOUS_PEER_SELECTOR: ${trimmed}`), {
        code: 'AMBIGUOUS_PEER_SELECTOR',
      });
    }

    const fuzzy = peers.filter(
      (p) =>
        p.alias?.toLowerCase().includes(lower) ||
        p.name.toLowerCase().includes(lower) ||
        p.target.hostId.toLowerCase().startsWith(lower),
    );
    if (fuzzy.length === 1) return fuzzy[0]!;
    if (fuzzy.length > 1) {
      throw Object.assign(
        new Error(
          `AMBIGUOUS_PEER_SELECTOR: ${trimmed} matched ${fuzzy.map((p) => `${p.name} (${p.target.hostId})`).join(', ')}`,
        ),
        { code: 'AMBIGUOUS_PEER_SELECTOR' },
      );
    }
    throw Object.assign(new Error(`PEER_NOT_FOUND: ${trimmed}`), { code: 'PEER_NOT_FOUND' });
  }

  /**
   * Resolves the usable Bearer credential strictly scoped to exact `peer.id` (never cross-targets via bare hostId).
   * Falls back to legacy `hosts.json` `clientKey` only for matching full target or legacy-only entries.
   */
  resolveCredential(peer: UnifiedPeerEntry): {
    token: string;
    authKind: 'device-token-v1' | 'legacy-client-key';
    x25519PrivateKeyPem?: string;
    x25519PublicKeyBase64Url?: string;
  } | null {
    if (peer.agentId === 'easywork') return null;
    const creds = this.readV2Credentials();
    const direct = creds.credentials[peer.id];
    if (direct?.deviceToken) {
      return {
        token: direct.deviceToken,
        authKind: 'device-token-v1',
        ...(direct.x25519PrivateKeyPem ? { x25519PrivateKeyPem: direct.x25519PrivateKeyPem } : {}),
        ...(direct.x25519PublicKeyBase64Url
          ? { x25519PublicKeyBase64Url: direct.x25519PublicKeyBase64Url }
          : {}),
      };
    }
    const legacy = this.readLegacyHosts().find(
      (item) =>
        item.legacyClientKey &&
        (item.peer.id === peer.id ||
          (peer.source === 'legacy-hosts-json' && item.peer.target.hostId === peer.target.hostId)),
    );
    if (legacy?.legacyClientKey) {
      return {
        token: legacy.legacyClientKey,
        authKind: 'legacy-client-key',
      };
    }
    return null;
  }

  resolveEasyWorkCredential(peer: UnifiedPeerEntry): {
    binding: EasyWorkBindingRecord;
    privateKeyBase64Url: string;
    publicKeyBase64Url: string;
  } | null {
    const creds = this.readV2Credentials();
    const direct = creds.credentials[peer.id];
    if (
      direct?.easyWorkBinding &&
      direct.easyWorkPrivateKeyBase64Url &&
      direct.easyWorkPublicKeyBase64Url
    ) {
      return {
        binding: direct.easyWorkBinding,
        privateKeyBase64Url: direct.easyWorkPrivateKeyBase64Url,
        publicKeyBase64Url: direct.easyWorkPublicKeyBase64Url,
      };
    }
    return null;
  }

  /**
   * Returns all known secret strings so callers/CLI can guarantee redaction in output.
   */
  collectKnownSecrets(): string[] {
    const secrets = new Set<string>();
    try {
      const creds = this.readV2Credentials();
      for (const c of Object.values(creds.credentials)) {
        if (c.deviceToken) secrets.add(c.deviceToken);
        if (c.x25519PrivateKeyPem) secrets.add(c.x25519PrivateKeyPem);
        if (c.easyWorkPrivateKeyBase64Url) secrets.add(c.easyWorkPrivateKeyBase64Url);
      }
    } catch {
      /* ignore */
    }
    for (const item of this.readLegacyHosts()) {
      if (item.legacyClientKey) secrets.add(item.legacyClientKey);
    }
    return [...secrets];
  }

  saveCertificatePem(hostIdOrPin: string, pem: string): string {
    if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
      throw new Error('INVALID_CERTIFICATE_PEM');
    }
    let certFilenameToken: string;
    try {
      const x509 = new X509Certificate(pem);
      certFilenameToken = createHash('sha256').update(x509.raw).digest('hex');
    } catch {
      certFilenameToken = sanitizeSafeFileToken(hostIdOrPin);
    }
    ensurePrivateDirectory(this.configDir);
    ensurePrivateDirectory(this.certsDir);
    const certPath = join(this.certsDir, `${certFilenameToken}.pem`);
    writeAtomicPrivateFile(certPath, pem.trim() + '\n');
    return certPath;
  }

  upsertPeer(
    peer: Omit<UnifiedPeerEntry, 'updatedAt' | 'source'> & { updatedAt?: string },
    credentialUpdate?: {
      deviceToken?: string;
      x25519PrivateKeyPem?: string;
      x25519PublicKeyBase64Url?: string;
      easyWorkBinding?: EasyWorkBindingRecord;
      easyWorkPrivateKeyBase64Url?: string;
      easyWorkPublicKeyBase64Url?: string;
      clearCredential?: boolean;
      replaceRoutes?: boolean;
    },
  ): UnifiedPeerEntry {
    return this.withRegistryLock(() => {
      ensurePrivateDirectory(this.configDir);
      const now = new Date().toISOString();
      const v2 = this.readV2Peers();
      const existing = v2.peers[peer.id];

      const nextRoutes = credentialUpdate?.replaceRoutes
        ? peer.routes.map((r) => ({ ...r }))
        : mergeRoutes(peer.routes, existing?.routes ?? []);

      const normalized: UnifiedPeerEntry = {
        ...existing,
        ...peer,
        routes: nextRoutes,
        updatedAt: peer.updatedAt ?? now,
        source: 'unified-v2',
      };

      if (credentialUpdate) {
        const creds = this.readV2Credentials();
        if (credentialUpdate.clearCredential) {
          delete creds.credentials[peer.id];
        } else {
          const prev = creds.credentials[peer.id];
          const nextDeviceToken = credentialUpdate.deviceToken ?? prev?.deviceToken;
          const nextPriv = credentialUpdate.x25519PrivateKeyPem ?? prev?.x25519PrivateKeyPem;
          const nextPub =
            credentialUpdate.x25519PublicKeyBase64Url ?? prev?.x25519PublicKeyBase64Url;
          const nextEwBinding = credentialUpdate.easyWorkBinding ?? prev?.easyWorkBinding;
          const nextEwPriv =
            credentialUpdate.easyWorkPrivateKeyBase64Url ?? prev?.easyWorkPrivateKeyBase64Url;
          const nextEwPub =
            credentialUpdate.easyWorkPublicKeyBase64Url ?? prev?.easyWorkPublicKeyBase64Url;
          if (nextEwBinding && nextEwPriv && nextEwPub) {
            creds.credentials[peer.id] = {
              peerId: peer.id,
              hostId: peer.target.hostId,
              authKind: 'easywork-binding-v1',
              easyWorkBinding: nextEwBinding,
              easyWorkPrivateKeyBase64Url: nextEwPriv,
              easyWorkPublicKeyBase64Url: nextEwPub,
              updatedAt: now,
            };
            normalized.authKind = 'easywork-binding-v1';
          } else if (nextDeviceToken || nextPriv) {
            creds.credentials[peer.id] = {
              peerId: peer.id,
              hostId: peer.target.hostId,
              authKind: 'device-token-v1',
              ...(nextDeviceToken ? { deviceToken: nextDeviceToken } : {}),
              ...(nextPriv ? { x25519PrivateKeyPem: nextPriv } : {}),
              ...(nextPub ? { x25519PublicKeyBase64Url: nextPub } : {}),
              updatedAt: now,
            };
            if (nextDeviceToken) {
              normalized.authKind = 'device-token-v1';
            }
          }
        }
        creds.updatedAt = now;
        writeAtomicPrivateFile(this.credentialsPath, JSON.stringify(creds, null, 2) + '\n');
      }

      v2.peers[peer.id] = normalized;
      if (v2.dismissedLegacyHostIds?.includes(peer.target.hostId)) {
        const remaining = v2.dismissedLegacyHostIds.filter((id) => id !== peer.target.hostId);
        if (remaining.length > 0) v2.dismissedLegacyHostIds = remaining;
        else delete v2.dismissedLegacyHostIds;
      }
      v2.updatedAt = now;
      writeAtomicPrivateFile(this.peersPath, JSON.stringify(v2, null, 2) + '\n');
      return normalized;
    });
  }

  removePeer(peerId: string): boolean {
    return this.withRegistryLock(() => {
      let removed = false;
      const now = new Date().toISOString();
      let matchedHostId: string | undefined;

      const v2 = this.readV2Peers();
      let v2Dirty = false;
      let targetKey: string | undefined;
      if (v2.peers[peerId]) {
        targetKey = peerId;
      } else {
        const hostMatches = Object.keys(v2.peers).filter(
          (k) => v2.peers[k]?.target.hostId === peerId,
        );
        if (hostMatches.length > 1) {
          throw Object.assign(
            new Error(`AMBIGUOUS_PEER_SELECTOR: ${peerId} matched multiple targets`),
            { code: 'AMBIGUOUS_PEER_SELECTOR' },
          );
        }
        targetKey = hostMatches[0];
      }
      if (targetKey) {
        const target = v2.peers[targetKey]!;
        matchedHostId = target.target.hostId;
        delete v2.peers[targetKey];
        v2Dirty = true;
        removed = true;
        // Only remove certificate file when no remaining peer still references the same cert path.
        if (
          target.certificatePath?.startsWith(this.certsDir) &&
          existsSync(target.certificatePath)
        ) {
          const stillReferenced = Object.values(v2.peers).some(
            (other) => other.certificatePath === target.certificatePath,
          );
          if (!stillReferenced) {
            rmSync(target.certificatePath, { force: true });
          }
        }
      }

      const legacyMatch = this.readLegacyHosts().find(
        (item) =>
          item.peer.id === peerId ||
          (!targetKey && item.peer.target.hostId === peerId) ||
          (matchedHostId !== undefined &&
            item.peer.target.hostId === matchedHostId &&
            !Object.values(v2.peers).some((other) => other.target.hostId === matchedHostId)),
      );
      if (legacyMatch) {
        const dismissed = new Set(v2.dismissedLegacyHostIds ?? []);
        if (!dismissed.has(legacyMatch.peer.target.hostId)) {
          dismissed.add(legacyMatch.peer.target.hostId);
          v2.dismissedLegacyHostIds = [...dismissed];
          v2Dirty = true;
          removed = true;
        }
      }

      if (v2Dirty) {
        ensurePrivateDirectory(this.configDir);
        v2.updatedAt = now;
        writeAtomicPrivateFile(this.peersPath, JSON.stringify(v2, null, 2) + '\n');
      }

      if (existsSync(this.credentialsPath)) {
        const creds = this.readV2Credentials();
        const credKey = targetKey ?? (creds.credentials[peerId] ? peerId : undefined);
        if (credKey && creds.credentials[credKey]) {
          delete creds.credentials[credKey];
          creds.updatedAt = now;
          writeAtomicPrivateFile(this.credentialsPath, JSON.stringify(creds, null, 2) + '\n');
          removed = true;
        }
      }
      return removed;
    });
  }
}
