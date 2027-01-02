import { execFileSync } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomInt,
  randomUUID,
} from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensurePrivateDirectory, writeAtomicPrivateFile } from '@codex-manage/service-runtime';
import type {
  VaultBrowserPairingDto,
  VaultNativeMessagingBrowserStatusDto,
} from '../shared/ipc-contract.js';
import { resolveNativeMessagingProxyBinaryPath } from './vault-autofill-bridge.js';

export const NATIVE_MESSAGING_HOST_NAME = 'com.bcai.agenthub.vault';
/** Official Chrome Web Store extension ID */
export const CHROMIUM_STORE_EXTENSION_ID = 'ncdepjagiakoakailnjebncjbnllaola';
/** Deterministic Chromium MV3 dev extension ID derived from manifest.json public key */
export const CHROMIUM_EXTENSION_ID = 'cglipaoenkclilegbcgbjfehmeknfjia';
export const CHROMIUM_ALLOWED_EXTENSION_IDS = [
  CHROMIUM_STORE_EXTENSION_ID,
  CHROMIUM_EXTENSION_ID,
] as const;
export const FIREFOX_EXTENSION_ID = 'vault@agenthub.bcai.dev';

const MAX_FRAME_BYTES = 1024 * 1024;
const PAIRING_CODE_TTL_MS = 3 * 60 * 1000;

export interface PairedBrowserRecord {
  clientId: string;
  browserName: string;
  /** Shared 32-byte base64 pairing key derived via X25519 + HKDF during confirmed pairing */
  sharedKeyBase64: string;
  lastNonce: number;
  createdAt: string;
  lastUsedAt?: string;
}

interface PendingPairingState {
  code: string;
  expiresAtMs: number;
}

export interface VaultNmRequestHandlers {
  getLockStatus: () => { initialized: boolean; locked: boolean };
  queryForOrigin: (origin: string) => {
    normalizedOrigin: string;
    exactMatches: Array<{ id: string; title: string; username: string; hasTotp: boolean }>;
    recommendedMatches: Array<{ id: string; title: string; username: string; hasTotp: boolean }>;
  } | null;
  requestFillCredentials: (params: { itemId: string; origin: string; includeTotp?: boolean }) => {
    ok: boolean;
    errorCode?: string | undefined;
    username?: string | undefined;
    password?: string | undefined;
    totpCode?: string | undefined;
  };
  saveFromBrowser: (params: {
    origin: string;
    title: string;
    username: string;
    password: string;
  }) => Promise<{ ok: boolean; itemId?: string; updated?: boolean; errorCode?: string }>;
  generateStrongPassword: () => string;
  onPairingsChanged?: () => void;
}

function readNativeFrame(buffer: Buffer): { payload: Buffer; rest: Buffer } | null {
  if (buffer.length < 4) return null;
  const len = buffer.readUInt32LE(0);
  if (len === 0 || len > MAX_FRAME_BYTES) {
    throw new Error('INVALID_NM_FRAME_LENGTH');
  }
  if (buffer.length < 4 + len) return null;
  return {
    payload: buffer.subarray(4, 4 + len),
    rest: buffer.subarray(4 + len),
  };
}

function writeNativeFrame(socket: Socket, obj: unknown): void {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  socket.write(Buffer.concat([header, payload]));
}

export function resolveVaultNmEndpoint(configDir: string): string {
  if (process.platform === 'win32') {
    const envPipe = process.env.AGENT_HUB_VAULT_NM_PIPE?.trim();
    if (envPipe) return envPipe;
    const user = process.env.USERNAME || process.env.USER || 'default';
    const home = process.env.USERPROFILE || homedir();
    const tag = createHash('sha256').update(`${user}|${home}`).digest('hex').slice(0, 20);
    return `\\\\.\\pipe\\agent-hub-vault-nm-${tag}`;
  }
  const envSock = process.env.AGENT_HUB_VAULT_NM_SOCKET?.trim();
  if (envSock) return envSock;
  return join(configDir, 'vault-nm.sock');
}

export function resolveStableNmProxyPath(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'agent-hub', 'companion', 'agent-hub-vault-nm-proxy.exe');
  }
  return join(homedir(), '.local', 'share', 'agent-hub', 'companion', 'agent-hub-vault-nm-proxy');
}

export function resolveExtensionBundleDir(): string {
  const resourcesDir =
    typeof process.resourcesPath === 'string' && process.resourcesPath
      ? process.resourcesPath
      : null;
  const candidates = [
    resourcesDir ? join(resourcesDir, 'vault-browser-extension') : null,
    join(import.meta.dirname, '..', '..', '..', 'vault-browser-extension'),
  ];
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  return join(import.meta.dirname, '..', '..', '..', 'vault-browser-extension');
}

export function getBrowserManifestTargets(): VaultNativeMessagingBrowserStatusDto[] {
  const home = homedir();
  if (process.platform === 'darwin') {
    const base = join(home, 'Library', 'Application Support');
    const defs: Array<{
      browserId: VaultNativeMessagingBrowserStatusDto['browserId'];
      label: string;
      manifestPath: string;
    }> = [
      {
        browserId: 'chrome',
        label: 'Google Chrome',
        manifestPath: join(
          base,
          'Google',
          'Chrome',
          'NativeMessagingHosts',
          `${NATIVE_MESSAGING_HOST_NAME}.json`,
        ),
      },
      {
        browserId: 'edge',
        label: 'Microsoft Edge',
        manifestPath: join(
          base,
          'Microsoft Edge',
          'NativeMessagingHosts',
          `${NATIVE_MESSAGING_HOST_NAME}.json`,
        ),
      },
      {
        browserId: 'brave',
        label: 'Brave',
        manifestPath: join(
          base,
          'BraveSoftware',
          'Brave-Browser',
          'NativeMessagingHosts',
          `${NATIVE_MESSAGING_HOST_NAME}.json`,
        ),
      },
      {
        browserId: 'arc',
        label: 'Arc',
        manifestPath: join(
          base,
          'Arc',
          'User Data',
          'NativeMessagingHosts',
          `${NATIVE_MESSAGING_HOST_NAME}.json`,
        ),
      },
      {
        browserId: 'firefox',
        label: 'Firefox',
        manifestPath: join(
          base,
          'Mozilla',
          'NativeMessagingHosts',
          `${NATIVE_MESSAGING_HOST_NAME}.json`,
        ),
      },
    ];
    return defs.map((d) => ({ ...d, registered: existsSync(d.manifestPath) }));
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const manifestDir = join(localAppData, 'agent-hub', 'companion', 'native-messaging');
    const chromiumManifest = join(manifestDir, `${NATIVE_MESSAGING_HOST_NAME}.chromium.json`);
    const firefoxManifest = join(manifestDir, `${NATIVE_MESSAGING_HOST_NAME}.firefox.json`);
    return [
      {
        browserId: 'chrome',
        label: 'Google Chrome',
        manifestPath: chromiumManifest,
        registered: existsSync(chromiumManifest),
      },
      {
        browserId: 'edge',
        label: 'Microsoft Edge',
        manifestPath: chromiumManifest,
        registered: existsSync(chromiumManifest),
      },
      {
        browserId: 'brave',
        label: 'Brave',
        manifestPath: chromiumManifest,
        registered: existsSync(chromiumManifest),
      },
      {
        browserId: 'firefox',
        label: 'Firefox',
        manifestPath: firefoxManifest,
        registered: existsSync(firefoxManifest),
      },
    ];
  }

  return [];
}

export class VaultNativeMessagingServer {
  private server: Server | null = null;
  private pairings = new Map<string, PairedBrowserRecord>();
  private pendingPairing: PendingPairingState | null = null;
  private readonly pairingsFile: string;
  readonly endpoint: string;

  constructor(
    private readonly configDir: string,
    private readonly handlers: VaultNmRequestHandlers,
  ) {
    this.pairingsFile = join(configDir, 'vault-nm-pairings.json');
    this.endpoint = resolveVaultNmEndpoint(configDir);
    this.loadPairings();
  }

  private loadPairings(): void {
    try {
      if (!existsSync(this.pairingsFile)) return;
      const parsed = JSON.parse(readFileSync(this.pairingsFile, 'utf8')) as {
        clients?: PairedBrowserRecord[];
      };
      if (Array.isArray(parsed.clients)) {
        for (const rec of parsed.clients) {
          if (rec?.clientId && rec?.sharedKeyBase64) {
            this.pairings.set(rec.clientId, rec);
          }
        }
      }
    } catch {
      // Ignore corrupt pairings file; user can re-pair safely
    }
  }

  private savePairings(): void {
    ensurePrivateDirectory(this.configDir);
    writeAtomicPrivateFile(
      this.pairingsFile,
      JSON.stringify({ version: 1, clients: [...this.pairings.values()] }, null, 2) + '\n',
    );
  }

  createPairingCode(): { code: string; expiresAt: string } {
    const code = String(randomInt(100000, 1000000));
    const expiresAtMs = Date.now() + PAIRING_CODE_TTL_MS;
    this.pendingPairing = { code, expiresAtMs };
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  getPendingPairingCode(): { code: string; expiresAt: string } | null {
    if (!this.pendingPairing) return null;
    if (Date.now() > this.pendingPairing.expiresAtMs) {
      this.pendingPairing = null;
      return null;
    }
    return {
      code: this.pendingPairing.code,
      expiresAt: new Date(this.pendingPairing.expiresAtMs).toISOString(),
    };
  }

  listPairedClients(): VaultBrowserPairingDto[] {
    return [...this.pairings.values()].map((p) => ({
      clientId: p.clientId,
      browserName: p.browserName,
      createdAt: p.createdAt,
      lastUsedAt: p.lastUsedAt,
    }));
  }

  revokeClient(clientId: string): boolean {
    const removed = this.pairings.delete(clientId);
    if (removed) {
      this.savePairings();
      this.handlers.onPairingsChanged?.();
    }
    return removed;
  }

  installStableProxyAndRegisterManifests(customExtensionIds?: readonly string[]): {
    proxyPath: string;
    browsers: VaultNativeMessagingBrowserStatusDto[];
  } {
    const srcBinary = resolveNativeMessagingProxyBinaryPath();
    const stableProxyPath = resolveStableNmProxyPath();
    if (!srcBinary || !existsSync(srcBinary)) {
      throw new Error('未找到本机 Native Messaging 代理二进制，请重新构建桌面管理器');
    }
    mkdirSync(dirname(stableProxyPath), { recursive: true });
    copyFileSync(srcBinary, stableProxyPath);
    if (process.platform !== 'win32') {
      chmodSync(stableProxyPath, 0o755);
    }

    const allowedOrigins = [
      ...CHROMIUM_ALLOWED_EXTENSION_IDS.map((id) => `chrome-extension://${id}/`),
      ...(customExtensionIds ?? [])
        .map((id) => id.trim())
        .filter((id) => /^[a-p]{32}$/.test(id))
        .map((id) => `chrome-extension://${id}/`),
    ];

    const chromiumManifestObj = {
      name: NATIVE_MESSAGING_HOST_NAME,
      description: 'Agent Hub Host Manager Password Vault Native Messaging Host',
      path: stableProxyPath,
      type: 'stdio',
      allowed_origins: [...new Set(allowedOrigins)],
    };

    const firefoxManifestObj = {
      name: NATIVE_MESSAGING_HOST_NAME,
      description: 'Agent Hub Host Manager Password Vault Native Messaging Host',
      path: stableProxyPath,
      type: 'stdio',
      allowed_extensions: [FIREFOX_EXTENSION_ID],
    };

    const targets = getBrowserManifestTargets();
    if (process.platform === 'darwin') {
      for (const target of targets) {
        mkdirSync(dirname(target.manifestPath), { recursive: true });
        const body = target.browserId === 'firefox' ? firefoxManifestObj : chromiumManifestObj;
        writeFileSync(target.manifestPath, JSON.stringify(body, null, 2) + '\n', { mode: 0o644 });
      }
    } else if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
      const manifestDir = join(localAppData, 'agent-hub', 'companion', 'native-messaging');
      mkdirSync(manifestDir, { recursive: true });
      const chromiumManifest = join(manifestDir, `${NATIVE_MESSAGING_HOST_NAME}.chromium.json`);
      const firefoxManifest = join(manifestDir, `${NATIVE_MESSAGING_HOST_NAME}.firefox.json`);
      writeFileSync(chromiumManifest, JSON.stringify(chromiumManifestObj, null, 2) + '\n', 'utf8');
      writeFileSync(firefoxManifest, JSON.stringify(firefoxManifestObj, null, 2) + '\n', 'utf8');

      const regKeys: Array<[string, string]> = [
        [
          `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
          chromiumManifest,
        ],
        [
          `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
          chromiumManifest,
        ],
        [
          `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
          chromiumManifest,
        ],
        [
          `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
          firefoxManifest,
        ],
      ];
      for (const [key, manifestFile] of regKeys) {
        try {
          execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestFile, '/f'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch {
          // Best-effort registry registration for installed browsers
        }
      }
    }

    return {
      proxyPath: stableProxyPath,
      browsers: getBrowserManifestTargets(),
    };
  }

  unregisterManifests(): VaultNativeMessagingBrowserStatusDto[] {
    const targets = getBrowserManifestTargets();
    for (const target of targets) {
      if (existsSync(target.manifestPath)) {
        rmSync(target.manifestPath, { force: true });
      }
    }
    if (process.platform === 'win32') {
      const regKeys = [
        `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
        `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
        `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
        `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_MESSAGING_HOST_NAME}`,
      ];
      for (const key of regKeys) {
        try {
          execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore', windowsHide: true });
        } catch {
          // Ignore missing registry keys
        }
      }
    }
    return getBrowserManifestTargets();
  }

  async start(): Promise<void> {
    if (this.server) return;
    ensurePrivateDirectory(this.configDir);
    if (process.platform !== 'win32' && existsSync(this.endpoint)) {
      try {
        unlinkSync(this.endpoint);
      } catch {
        // Ignore stale socket cleanup failure
      }
    }

    const server = createServer((socket) => {
      let buf: Buffer = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        try {
          const parsed = readNativeFrame(buf);
          if (!parsed) return;
          buf = parsed.rest;
          void this.handleMessage(parsed.payload)
            .then((resp) => {
              writeNativeFrame(socket, resp);
              socket.end();
            })
            .catch(() => {
              writeNativeFrame(socket, { ok: false, errorCode: 'INTERNAL_ERROR' });
              socket.end();
            });
        } catch {
          writeNativeFrame(socket, { ok: false, errorCode: 'INVALID_FRAME' });
          socket.end();
        }
      });
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(this.endpoint, () => {
        server.off('error', rejectPromise);
        if (process.platform !== 'win32') {
          try {
            chmodSync(this.endpoint, 0o600);
          } catch {
            // Best-effort permission hardening
          }
        }
        resolvePromise();
      });
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    await new Promise<void>((resolvePromise) => srv.close(() => resolvePromise()));
    if (process.platform !== 'win32' && existsSync(this.endpoint)) {
      try {
        unlinkSync(this.endpoint);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  private async handleMessage(payloadBuf: Buffer): Promise<Record<string, unknown>> {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(payloadBuf.toString('utf8')) as Record<string, unknown>;
    } catch {
      return { ok: false, errorCode: 'INVALID_JSON' };
    }

    const action = msg.action;
    if (action === 'ping') {
      const status = this.handlers.getLockStatus();
      return { ok: true, ...status, version: 1 };
    }

    if (action === 'pair') {
      const code = typeof msg.pairingCode === 'string' ? msg.pairingCode.trim() : '';
      const clientPublicKeySpkiBase64 =
        typeof msg.clientPublicKeySpkiBase64 === 'string' ? msg.clientPublicKeySpkiBase64 : '';
      const browserName =
        typeof msg.browserName === 'string' && msg.browserName.trim()
          ? msg.browserName.trim().slice(0, 64)
          : 'Browser Extension';

      if (
        !this.pendingPairing ||
        Date.now() > this.pendingPairing.expiresAtMs ||
        this.pendingPairing.code !== code
      ) {
        return { ok: false, errorCode: 'INVALID_PAIRING_CODE', message: '配对码无效或已过期' };
      }

      try {
        const clientPub = createPublicKey({
          key: Buffer.from(clientPublicKeySpkiBase64, 'base64'),
          format: 'der',
          type: 'spki',
        });
        const { publicKey: serverPub, privateKey: serverPriv } = generateKeyPairSync('x25519');
        const secret = diffieHellman({ privateKey: serverPriv, publicKey: clientPub });
        const sharedKey = Buffer.from(
          hkdfSync(
            'sha256',
            secret,
            Buffer.from(code, 'utf8'),
            Buffer.from('agent-hub-vault-nm-pair-v1', 'utf8'),
            32,
          ),
        );
        secret.fill(0);

        const clientId = randomUUID();
        const now = new Date().toISOString();
        this.pairings.set(clientId, {
          clientId,
          browserName,
          sharedKeyBase64: sharedKey.toString('base64'),
          lastNonce: 0,
          createdAt: now,
          lastUsedAt: now,
        });
        this.pendingPairing = null;
        this.savePairings();
        this.handlers.onPairingsChanged?.();

        const serverPubSpkiBase64 = (
          serverPub.export({ format: 'der', type: 'spki' }) as Buffer
        ).toString('base64');

        return {
          ok: true,
          clientId,
          serverPublicKeySpkiBase64: serverPubSpkiBase64,
        };
      } catch {
        return { ok: false, errorCode: 'INVALID_PUBLIC_KEY' };
      }
    }

    // All operational messages MUST be encrypted & authenticated with a paired client's AES-256-GCM key + monotonic nonce
    if (action !== 'encrypted') {
      return { ok: false, errorCode: 'UNAUTHENTICATED_ACTION' };
    }
    const clientId = typeof msg.clientId === 'string' ? msg.clientId : '';
    const nonce = Number(msg.nonce);
    const ivB64 = typeof msg.iv === 'string' ? msg.iv : '';
    const tagB64 = typeof msg.tag === 'string' ? msg.tag : '';
    const ciphertextB64 = typeof msg.ciphertext === 'string' ? msg.ciphertext : '';

    const pairing = this.pairings.get(clientId);
    if (!pairing) {
      return { ok: false, errorCode: 'PAIRING_REVOKED' };
    }
    if (!Number.isInteger(nonce) || nonce <= pairing.lastNonce) {
      return { ok: false, errorCode: 'REPLAY_DETECTED' };
    }

    const key = Buffer.from(pairing.sharedKeyBase64, 'base64');
    let inner: Record<string, unknown>;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
      decipher.setAAD(Buffer.from(`${clientId}|${nonce}`, 'utf8'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(ciphertextB64, 'base64')),
        decipher.final(),
      ]);
      inner = JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
    } catch {
      return { ok: false, errorCode: 'AUTH_TAG_FAILED' };
    }

    pairing.lastNonce = nonce;
    pairing.lastUsedAt = new Date().toISOString();
    this.savePairings();

    const responseObj = await this.dispatchAuthenticatedInner(inner);
    const respIv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, respIv);
    cipher.setAAD(Buffer.from(`${clientId}|resp|${nonce}`, 'utf8'));
    const encrypted = Buffer.concat([
      cipher.update(Buffer.from(JSON.stringify(responseObj), 'utf8')),
      cipher.final(),
    ]);
    const respTag = cipher.getAuthTag();
    return {
      ok: true,
      encrypted: true,
      iv: respIv.toString('base64'),
      tag: respTag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    };
  }

  private async dispatchAuthenticatedInner(
    inner: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const op = inner.op;
    const status = this.handlers.getLockStatus();

    if (op === 'status') {
      return { ok: true, ...status };
    }
    if (op === 'generate') {
      return { ok: true, password: this.handlers.generateStrongPassword() };
    }
    if (!status.initialized || status.locked) {
      return { ok: false, errorCode: 'VAULT_LOCKED', ...status };
    }

    if (op === 'query') {
      const origin = typeof inner.origin === 'string' ? inner.origin : '';
      const matched = this.handlers.queryForOrigin(origin);
      if (!matched) {
        return { ok: false, errorCode: 'UNSAFE_ORIGIN' };
      }
      return { ok: true, ...matched };
    }

    if (op === 'fill') {
      const itemId = typeof inner.itemId === 'string' ? inner.itemId : '';
      const origin = typeof inner.origin === 'string' ? inner.origin : '';
      const includeTotp = Boolean(inner.includeTotp);
      return this.handlers.requestFillCredentials({ itemId, origin, includeTotp });
    }

    if (op === 'save') {
      const origin = typeof inner.origin === 'string' ? inner.origin : '';
      const title = typeof inner.title === 'string' ? inner.title : '';
      const username = typeof inner.username === 'string' ? inner.username : '';
      const password = typeof inner.password === 'string' ? inner.password : '';
      return await this.handlers.saveFromBrowser({ origin, title, username, password });
    }

    return { ok: false, errorCode: 'UNKNOWN_OP' };
  }
}
