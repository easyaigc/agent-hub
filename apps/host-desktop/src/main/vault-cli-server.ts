import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { createRequire } from 'node:module';

const cliNodeRequire = createRequire(import.meta.url);
function getElectronForCli(): typeof import('electron') | null {
  if (!process.versions.electron) return null;
  try {
    return cliNodeRequire('electron') as typeof import('electron');
  } catch {
    return null;
  }
}
import { ensurePrivateDirectory, writeAtomicPrivateFile } from '@codex-manage/service-runtime';
import {
  generateTotpCode,
  isItemVisibleToCli,
  isValidVaultItemAgentAccess,
  isValidVaultItemCategory,
  matchCatalogItemForUrlQuery,
  matchVaultItemsForApp,
  matchVaultItemsForOrigin,
  normalizeSafeUrl,
  resolveEffectiveBlindAccess,
  resolveEffectiveProcessAccess,
  type VaultCliAccessPolicy,
  type VaultCliActionKind,
  type VaultCliAuditEntry,
  type VaultCliCatalogItem,
  type VaultItemAgentAccess,
  type VaultItemPatchInput,
  type VaultItemRecord,
} from './vault-core/index.js';
import { buildAutoTypeSteps } from './vault-autofill-bridge.js';
import { VaultCdpBridge, type FillWebFieldKind } from './vault-cdp-bridge.js';
import {
  executeControlledSubprocess,
  freezeRunTarget,
  type SecretVariantInput,
} from './vault-run-executor.js';
import { buildCliCatalogItem, type VaultService } from './vault-service.js';

export const VAULT_CLI_PROTOCOL_VERSION = 1;
export const VAULT_CLI_MAX_CONTROL_BYTES = 64 * 1024;
export const VAULT_CLI_MAX_RUN_BYTES = 256 * 1024;
export const VAULT_CLI_MAX_RESPONSE_BYTES = 512 * 1024;

const AHVAULT_REF_RE = /^ahvault:\/\/([0-9a-f-]{36})\/(username|password|totp|notes)$/i;

export interface VaultCliSessionFile {
  protocolVersion: 1;
  instanceId: string;
  pid: number;
  endpoint: string;
  tokenHex: string;
  createdAt: string;
}

export interface VaultCliApprovalPromptRequest {
  title: string;
  message: string;
  detail: string;
  allowSessionOption: boolean;
  sessionMinutes: number;
  isHighRisk?: boolean | undefined;
  abortSignal: AbortSignal;
}

export type VaultCliApprovalDecision = 'once' | 'session' | 'deny';

export interface VaultCliServerOptions {
  configDir: string;
  vaultService: VaultService;
  allowTestEnvOverrides?: boolean | undefined;
  getParentWindow?: (() => BrowserWindow | null) | undefined;
  requestUnlockUi?: (() => void) | undefined;
  /** Injectable for automated unit/integration tests without popping real OS dialogs */
  approvalPrompter?:
    ((req: VaultCliApprovalPromptRequest) => Promise<VaultCliApprovalDecision>) | undefined;
}

/**
 * Strip control characters and Unicode bidi override chars from untrusted external text
 * before displaying it in a desktop confirmation dialog.
 */
function sanitizeDialogExternalText(input: string, maxLen = 240): string {
  const cleaned = input
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function resolveVaultCliEndpoint(
  configDir: string,
  allowTestEnvOverrides = false,
): { endpoint: string; ownsEndpointDir: boolean } {
  if (process.platform === 'win32') {
    const envPipe = allowTestEnvOverrides ? process.env.AGENT_HUB_VAULT_CLI_PIPE?.trim() : '';
    if (envPipe) return { endpoint: envPipe, ownsEndpointDir: false };
    // Per-launch randomized 128-bit pipe name prevents cross-user pre-squatting on Windows
    const rand = randomBytes(16).toString('hex');
    return { endpoint: `\\\\.\\pipe\\agent-hub-vault-cli-${rand}`, ownsEndpointDir: false };
  }

  const envSock = allowTestEnvOverrides ? process.env.AGENT_HUB_VAULT_CLI_SOCKET?.trim() : '';
  if (envSock) return { endpoint: envSock, ownsEndpointDir: false };

  const preferred = join(configDir, 'vault-cli.sock');
  // macOS sun_path hard limit is 104 bytes; fall back cleanly to short private /tmp path
  if (Buffer.byteLength(preferred, 'utf8') < 100) {
    return { endpoint: preferred, ownsEndpointDir: false };
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const tag = createHash('sha256').update(configDir, 'utf8').digest('hex').slice(0, 12);
  const shortDir = join(tmpdir(), `ah-vcli-${uid}-${tag}`);
  return { endpoint: join(shortDir, 's.sock'), ownsEndpointDir: true };
}

function deriveConnectionKey(tokenBuf: Buffer, connIdHex: string): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      tokenBuf,
      Buffer.from(connIdHex, 'hex'),
      Buffer.from('ah-vault-cli-v1', 'utf8'),
      32,
    ),
  );
}

function encryptFrame(
  key: Buffer,
  instanceId: string,
  connId: string,
  dir: 'c2s' | 's2c',
  seq: number,
  obj: unknown,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(`${instanceId}|${connId}|${dir}|${seq}`, 'utf8'));
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  plain.fill(0);
  const tag = cipher.getAuthTag();
  return (
    JSON.stringify({
      seq,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }) + '\n'
  );
}

function decryptFrame(
  key: Buffer,
  instanceId: string,
  connId: string,
  dir: 'c2s' | 's2c',
  expectedSeq: number,
  rawLine: string,
): Record<string, unknown> {
  const parsed = JSON.parse(rawLine) as {
    seq?: unknown;
    iv?: unknown;
    tag?: unknown;
    ciphertext?: unknown;
  };
  if (
    parsed.seq !== expectedSeq ||
    typeof parsed.iv !== 'string' ||
    typeof parsed.tag !== 'string' ||
    typeof parsed.ciphertext !== 'string'
  ) {
    throw Object.assign(new Error('IPC 加密帧格式无效'), { code: 'VAULT_IPC_INVALID_FRAME' });
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(`${instanceId}|${connId}|${dir}|${expectedSeq}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
    decipher.final(),
  ]);
  try {
    return JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
  } finally {
    plain.fill(0);
  }
}

function toCliSafeCatalogResponse(
  catalogItem: VaultCliCatalogItem,
  includeReferences: boolean,
): Record<string, unknown> {
  return {
    ...catalogItem,
    ...(includeReferences
      ? {
          references: {
            usernameRef: `ahvault://${catalogItem.id}/username`,
            passwordRef: `ahvault://${catalogItem.id}/password`,
            ...(catalogItem.hasTotp ? { totpRef: `ahvault://${catalogItem.id}/totp` } : {}),
            ...(catalogItem.hasNotes ? { notesRef: `ahvault://${catalogItem.id}/notes` } : {}),
          },
        }
      : {}),
  };
}

function toCliSafeItemSummary(
  item: VaultItemRecord,
  cliSettings: ReturnType<VaultService['getCliSettings']>,
  includeReferences: boolean,
): Record<string, unknown> {
  return toCliSafeCatalogResponse(buildCliCatalogItem(item, cliSettings), includeReferences);
}

function normalizeStringFilterList(plural: unknown, singular: unknown): string[] {
  const rawList: string[] = [];
  if (Array.isArray(plural)) {
    for (const v of plural) {
      if (typeof v === 'string' && v.trim()) rawList.push(v.trim());
    }
  }
  if (rawList.length === 0 && typeof singular === 'string' && singular.trim()) {
    rawList.push(singular.trim());
  }
  return rawList;
}

function matchesQueryTokens(item: VaultCliCatalogItem, rawQuery: string): boolean {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every(
    (tok) =>
      item.title.toLowerCase().includes(tok) ||
      item.username.toLowerCase().includes(tok) ||
      item.id.toLowerCase().includes(tok) ||
      item.category.toLowerCase().includes(tok) ||
      item.tags.some((t) => t.toLowerCase().includes(tok)) ||
      item.urlOrigins.some((u) => u.origin.toLowerCase().includes(tok)) ||
      item.apps.some(
        (a) =>
          a.appIdentifier.toLowerCase().includes(tok) ||
          a.displayName.toLowerCase().includes(tok) ||
          (a.windowTitleContains ? a.windowTitleContains.toLowerCase().includes(tok) : false),
      ),
  );
}

function filterAndPaginateCliCatalog(params: {
  entries: Array<{ catalog: VaultCliCatalogItem; rawItem?: VaultItemRecord }>;
  req: Record<string, unknown>;
  hiddenDeniedCount: number;
  locked: boolean;
  catalogUpdatedAt?: string | undefined;
}): Record<string, unknown> {
  const { req, hiddenDeniedCount, locked, catalogUpdatedAt } = params;
  let filtered = params.entries;

  if (req.category !== undefined && String(req.category).trim().length > 0) {
    const cat = String(req.category).trim();
    if (!isValidVaultItemCategory(cat)) {
      throw Object.assign(new Error('无效的 --category 值（支持：web | app | secret）'), {
        code: 'INVALID_ARGUMENT',
      });
    }
    filtered = filtered.filter((e) => e.catalog.category === cat);
  }

  const tags = normalizeStringFilterList(req.tags, req.tag).map((t) => t.toLowerCase());
  if (tags.length > 0) {
    filtered = filtered.filter((e) =>
      tags.every((needle) => e.catalog.tags.some((t) => t.toLowerCase() === needle)),
    );
  }

  if (typeof req.username === 'string' && req.username.trim()) {
    const needle = req.username.trim().toLowerCase();
    filtered = filtered.filter((e) => e.catalog.username.toLowerCase().includes(needle));
  }

  if (req.favorite === true) {
    filtered = filtered.filter((e) => e.catalog.favorite);
  }

  if (req.hasTotp === true) {
    filtered = filtered.filter((e) => e.catalog.hasTotp);
  }

  const urlQueries = normalizeStringFilterList(req.urls, req.url);
  if (urlQueries.length > 0) {
    const scored: Array<{
      entry: { catalog: VaultCliCatalogItem; rawItem?: VaultItemRecord };
      rank: 2 | 1;
    }> = [];
    for (const entry of filtered) {
      let bestRank: 2 | 1 | 0 = 0;
      for (const qUrl of urlQueries) {
        let matchKind: 'exact' | 'recommended' | null = null;
        if (entry.rawItem && normalizeSafeUrl(qUrl)) {
          const matched = matchVaultItemsForOrigin([entry.rawItem], qUrl);
          if (matched && matched.exactMatches.length > 0) matchKind = 'exact';
          else if (matched && matched.recommendedMatches.length > 0) matchKind = 'recommended';
          else if (!qUrl.includes('://') && !qUrl.includes('/')) {
            matchKind = matchCatalogItemForUrlQuery(entry.catalog.urlOrigins, qUrl);
          }
        } else {
          matchKind = matchCatalogItemForUrlQuery(entry.catalog.urlOrigins, qUrl);
        }
        if (matchKind === 'exact') {
          bestRank = 2;
          break;
        }
        if (matchKind === 'recommended') {
          bestRank = Math.max(bestRank, 1) as 2 | 1 | 0;
        }
      }
      if (bestRank === 1 || bestRank === 2) {
        scored.push({ entry, rank: bestRank });
      }
    }
    scored.sort((a, b) => b.rank - a.rank);
    filtered = scored.map((s) => s.entry);
  }

  if (typeof req.app === 'string' && req.app.trim()) {
    const needle = req.app.trim().toLowerCase();
    filtered = filtered.filter((e) =>
      e.catalog.apps.some(
        (a) =>
          a.appIdentifier.toLowerCase().includes(needle) ||
          a.displayName.toLowerCase().includes(needle) ||
          (a.windowTitleContains ? a.windowTitleContains.toLowerCase().includes(needle) : false),
      ),
    );
  }

  if (typeof req.query === 'string' && req.query.trim()) {
    const q = req.query.trim();
    filtered = filtered.filter((e) => matchesQueryTokens(e.catalog, q));
  }

  const limit = Math.min(Math.max(Number(req.limit) || 50, 1), 100);
  const offset = Math.max(Number(req.offset) || 0, 0);
  const page = filtered.slice(offset, offset + limit);

  return {
    type: 'result',
    ok: true,
    operation: 'tools:vault:list',
    locked,
    metadataOnly: locked,
    ...(locked && catalogUpdatedAt ? { catalogUpdatedAt } : {}),
    total: filtered.length,
    hiddenDeniedCount,
    limit,
    offset,
    hasMore: offset + page.length < filtered.length,
    ...(offset + page.length < filtered.length ? { nextOffset: offset + page.length } : {}),
    items: page.map((e) => toCliSafeCatalogResponse(e.catalog, false)),
  };
}

function normalizeUrlRulesForDiff(urls: readonly { url: string; matchMode: string }[]): string {
  return JSON.stringify(
    urls.map((u) => ({ url: u.url.trim(), matchMode: u.matchMode || 'origin' })),
  );
}

function normalizeAppsForDiff(
  apps: readonly {
    platform: string;
    appIdentifier: string;
    displayName: string;
    windowTitleContains?: string | undefined;
  }[],
): string {
  return JSON.stringify(
    apps.map((a) => ({
      platform: a.platform,
      appIdentifier: a.appIdentifier.trim(),
      windowTitleContains: a.windowTitleContains?.trim() || '',
    })),
  );
}

function accessStrictnessRank(access: VaultItemAgentAccess): number {
  switch (access) {
    case 'deny':
      return 0;
    case 'ask':
      return 1;
    case 'inherit':
      return 2;
    case 'allow-blind':
      return 3;
    case 'allow-all':
      return 4;
  }
}

export class VaultCliServer {
  private server: Server | null = null;
  readonly instanceId = randomUUID();
  private readonly tokenBuf = randomBytes(32);
  readonly sessionFilePath: string;
  endpoint: string | null = null;
  private ownsEndpointDir = false;
  readonly cdpBridge = new VaultCdpBridge();
  private activeControllers = new Set<AbortController>();
  private pendingUnlockPromise: Promise<boolean> | null = null;
  private unlockWaiters: Array<(unlocked: boolean) => void> = [];
  private idempotencyReceipts = new Map<
    string,
    { atMs: number; response: Record<string, unknown> }
  >();
  private unsubscribeLock: (() => void) | null = null;
  private unsubscribeUnlock: (() => void) | null = null;

  constructor(private readonly options: VaultCliServerOptions) {
    this.sessionFilePath = join(options.configDir, 'vault-cli-session.json');
    this.unsubscribeLock = options.vaultService.onLock(() => {
      this.cdpBridge.closeAll();
      for (const ac of this.activeControllers) {
        try {
          ac.abort();
        } catch {
          // Ignore
        }
      }
      this.idempotencyReceipts.clear();
    });
    this.unsubscribeUnlock = options.vaultService.onUnlock(() => {
      const waiters = this.unlockWaiters.splice(0);
      this.pendingUnlockPromise = null;
      for (const resolveWaiter of waiters) resolveWaiter(true);
    });
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  async start(): Promise<void> {
    if (this.server) return;
    ensurePrivateDirectory(this.options.configDir);

    const electronMod = getElectronForCli();
    const allowOverrides =
      this.options.allowTestEnvOverrides ??
      (typeof electronMod?.app?.isPackaged === 'boolean' ? !electronMod.app.isPackaged : true);
    const resolved = resolveVaultCliEndpoint(this.options.configDir, allowOverrides);
    this.endpoint = resolved.endpoint;
    this.ownsEndpointDir = resolved.ownsEndpointDir;

    if (process.platform !== 'win32') {
      const sockDir = dirname(resolved.endpoint);
      ensurePrivateDirectory(sockDir);
      if (existsSync(resolved.endpoint)) {
        try {
          const st = lstatSync(resolved.endpoint);
          if (st.isSocket() && !st.isSymbolicLink()) {
            unlinkSync(resolved.endpoint);
          } else {
            throw new Error('VAULT_IPC_ENDPOINT_NOT_SOCKET');
          }
        } catch (err) {
          if ((err as Error).message === 'VAULT_IPC_ENDPOINT_NOT_SOCKET') throw err;
        }
      }
    }

    const server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      const listenOpts =
        process.platform === 'win32'
          ? { path: resolved.endpoint, readableAll: false, writableAll: false }
          : { path: resolved.endpoint };
      server.listen(listenOpts, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });

    if (process.platform !== 'win32') {
      chmodSync(resolved.endpoint, 0o600);
    }

    this.server = server;

    // Atomically publish session descriptor ONLY AFTER server.listen succeeds
    const session: VaultCliSessionFile = {
      protocolVersion: VAULT_CLI_PROTOCOL_VERSION,
      instanceId: this.instanceId,
      pid: process.pid,
      endpoint: resolved.endpoint,
      tokenHex: this.tokenBuf.toString('hex'),
      createdAt: new Date().toISOString(),
    };
    writeAtomicPrivateFile(this.sessionFilePath, JSON.stringify(session, null, 2) + '\n');
  }

  async stop(): Promise<void> {
    this.cdpBridge.closeAll();
    for (const ac of this.activeControllers) {
      try {
        ac.abort();
      } catch {
        // Ignore
      }
    }
    this.activeControllers.clear();

    const waiters = this.unlockWaiters.splice(0);
    this.pendingUnlockPromise = null;
    for (const w of waiters) w(false);

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }

    // Only unlink files that belong to THIS instanceId
    try {
      if (existsSync(this.sessionFilePath)) {
        const parsed = JSON.parse(readFileSync(this.sessionFilePath, 'utf8')) as {
          instanceId?: string;
        };
        if (parsed.instanceId === this.instanceId) {
          unlinkSync(this.sessionFilePath);
        }
      }
    } catch {
      // Ignore
    }

    if (process.platform !== 'win32' && this.endpoint) {
      try {
        if (existsSync(this.endpoint) && lstatSync(this.endpoint).isSocket()) {
          unlinkSync(this.endpoint);
        }
        if (this.ownsEndpointDir) {
          rmSync(dirname(this.endpoint), { recursive: true, force: true });
        }
      } catch {
        // Ignore
      }
    }

    this.endpoint = null;
    this.unsubscribeLock?.();
    this.unsubscribeUnlock?.();
    this.tokenBuf.fill(0);
  }

  private handleConnection(socket: Socket): void {
    const connId = randomBytes(16).toString('hex');
    const connKey = deriveConnectionKey(this.tokenBuf, connId);
    const ac = new AbortController();
    this.activeControllers.add(ac);

    let clientSeq = 0;
    let serverSeq = 0;
    let rawBuf = Buffer.alloc(0);
    let processing = false;

    const sendEncrypted = (payload: Record<string, unknown>) => {
      if (socket.destroyed) return;
      serverSeq += 1;
      const frame = encryptFrame(connKey, this.instanceId, connId, 's2c', serverSeq, payload);
      socket.write(frame);
    };

    const cleanup = () => {
      this.activeControllers.delete(ac);
      if (!ac.signal.aborted) {
        ac.abort();
      }
      connKey.fill(0);
    };

    socket.once('close', cleanup);
    socket.once('error', cleanup);

    // Immediately emit plaintext handshake header with per-connection random connId
    socket.write(
      JSON.stringify({
        protocolVersion: VAULT_CLI_PROTOCOL_VERSION,
        instanceId: this.instanceId,
        connId,
      }) + '\n',
    );

    socket.on('data', (chunk) => {
      if (processing) return;
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (rawBuf.length > VAULT_CLI_MAX_RUN_BYTES + 8192) {
        sendEncrypted({
          type: 'result',
          ok: false,
          errorCode: 'IPC_REQUEST_TOO_LARGE',
          message: '请求体超过本机 IPC 允许大小上限',
        });
        socket.end();
        return;
      }
      const nl = rawBuf.indexOf(0x0a);
      if (nl === -1) return;
      const line = rawBuf.subarray(0, nl).toString('utf8');
      rawBuf = rawBuf.subarray(nl + 1);
      processing = true;

      void (async () => {
        try {
          clientSeq += 1;
          const req = decryptFrame(connKey, this.instanceId, connId, 'c2s', clientSeq, line);
          const action = String(req.action ?? '') as VaultCliActionKind;
          const maxBytes =
            action === 'run' || action === 'pipe'
              ? VAULT_CLI_MAX_RUN_BYTES
              : VAULT_CLI_MAX_CONTROL_BYTES;
          if (Buffer.byteLength(line, 'utf8') > maxBytes) {
            throw Object.assign(new Error('请求体超过当前动作大小限制'), {
              code: 'IPC_REQUEST_TOO_LARGE',
            });
          }

          await this.dispatchRequest(req, ac.signal, sendEncrypted);
        } catch (err) {
          const e = err as {
            code?: string;
            message?: string;
            tabs?: unknown;
            availableTabs?: unknown;
            actualOrigin?: string;
            recommendedMatchAvailable?: boolean;
          };
          sendEncrypted({
            type: 'result',
            ok: false,
            errorCode: e.code || 'VAULT_CLI_ERROR',
            message: e.message || '密码箱操作失败',
            ...(e.tabs ? { tabs: e.tabs } : {}),
            ...(e.availableTabs ? { availableTabs: e.availableTabs } : {}),
            ...(e.actualOrigin ? { actualOrigin: e.actualOrigin } : {}),
            ...(typeof e.recommendedMatchAvailable === 'boolean'
              ? { recommendedMatchAvailable: e.recommendedMatchAvailable }
              : {}),
          });
        } finally {
          if (!socket.destroyed) socket.end();
        }
      })();
    });
  }

  private async promptUserApproval(
    req: VaultCliApprovalPromptRequest,
  ): Promise<VaultCliApprovalDecision> {
    if (this.options.approvalPrompter) {
      return await this.options.approvalPrompter(req);
    }
    if (req.abortSignal.aborted) return 'deny';

    const buttons = req.allowSessionOption
      ? ['拒绝', '仅本次允许', `允许 ${req.sessionMinutes} 分钟`]
      : ['拒绝', '仅本次允许'];

    const electronMod = getElectronForCli();
    if (!electronMod?.dialog) return 'deny';

    const parent = this.options.getParentWindow?.() ?? null;
    const dialogOpts: Electron.MessageBoxOptions = {
      type: req.isHighRisk ? 'warning' : 'question',
      title: req.title,
      message: req.message,
      detail: req.detail,
      buttons,
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: req.abortSignal,
    };

    try {
      const res =
        parent && !parent.isDestroyed()
          ? await electronMod.dialog.showMessageBox(parent, dialogOpts)
          : await electronMod.dialog.showMessageBox(dialogOpts);
      if (req.abortSignal.aborted) return 'deny';
      if (res.response === 1) return 'once';
      if (req.allowSessionOption && res.response === 2) return 'session';
      return 'deny';
    } catch {
      return 'deny';
    }
  }

  private async ensureUnlockedIfAllowed(
    waitUnlock: boolean,
    timeoutMs: number,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const vs = this.options.vaultService;
    if (!vs.isInitialized()) {
      throw Object.assign(new Error('密码箱尚未初始化，请先在桌面端创建主密码'), {
        code: 'VAULT_NOT_INITIALIZED',
      });
    }
    const gate = vs.getLockedCliGate();
    if (!gate.enabled) {
      throw Object.assign(new Error('密码箱 CLI 访问已在桌面端设置中关闭'), {
        code: 'CLI_DISABLED',
      });
    }
    if (!vs.isLocked()) return;

    if (!waitUnlock || !gate.allowPromptUnlock) {
      throw Object.assign(
        new Error(
          waitUnlock && !gate.allowPromptUnlock
            ? '密码箱已锁定，且设置禁止由 CLI 自动唤起解锁窗口，请先在桌面端手动解锁'
            : '密码箱已锁定，请先在桌面端解锁（或附加 --wait-unlock 唤起解锁）',
        ),
        { code: 'VAULT_LOCKED' },
      );
    }

    // Single-flight unlock prompt coalescing
    if (!this.pendingUnlockPromise) {
      this.options.requestUnlockUi?.();
      this.pendingUnlockPromise = new Promise<boolean>((resolvePromise) => {
        this.unlockWaiters.push(resolvePromise);
      });
    } else {
      // Wait on existing promise
    }

    const waitMs = Math.min(Math.max(timeoutMs, 10_000), 120_000);
    const unlocked = await new Promise<boolean>((resolveWait) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        abortSignal.removeEventListener('abort', onAbort);
        resolveWait(ok);
      };
      const onAbort = () => finish(false);
      abortSignal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => finish(false), waitMs);
      timer.unref?.();
      this.unlockWaiters.push((ok) => finish(ok));
    });

    if (!unlocked || vs.isLocked()) {
      throw Object.assign(new Error('等待桌面端解锁超时或已取消'), {
        code: abortSignal.aborted ? 'VAULT_UNLOCK_CANCELLED' : 'VAULT_LOCKED',
      });
    }

    // Re-check authoritative decrypted CLI enabled setting AFTER unlock!
    if (!vs.getCliSettings().enabled) {
      throw Object.assign(new Error('密码箱 CLI 访问已在设置中关闭'), {
        code: 'CLI_DISABLED',
      });
    }
  }

  private async evaluateAndApprove(params: {
    action: VaultCliActionKind;
    policy: VaultCliAccessPolicy;
    forceAsk?: boolean;
    allowSessionCache?: boolean;
    cacheKeyParts?: string[];
    item?: VaultItemRecord | undefined;
    targetScopeLabel: string;
    promptTitle: string;
    promptMessage: string;
    promptDetail: string;
    isHighRisk?: boolean;
    abortSignal: AbortSignal;
  }): Promise<'allowed' | 'approved-once' | 'approved-session'> {
    const vs = this.options.vaultService;
    const cli = vs.getCliSettings();

    if (params.policy === 'deny') {
      vs.recordCliAudit({
        action: params.action,
        itemId: params.item?.id,
        itemTitle: params.item?.title,
        targetScope: params.targetScopeLabel,
        decision: 'denied',
        outcome: 'denied',
        errorCode: 'CLI_ACCESS_DENIED',
      });
      throw Object.assign(new Error('当前策略禁止该 CLI 操作'), {
        code: 'CLI_ACCESS_DENIED',
      });
    }

    if (params.policy === 'allow' && !params.forceAsk) {
      return 'allowed';
    }

    const canCache =
      Boolean(params.allowSessionCache) &&
      cli.sessionApprovalMinutes > 0 &&
      Array.isArray(params.cacheKeyParts) &&
      params.cacheKeyParts.length > 0;
    const cacheKey = canCache
      ? vs.buildCliApprovalCacheKey(params.action, params.cacheKeyParts!)
      : null;

    if (cacheKey && vs.hasValidCliApproval(cacheKey)) {
      return 'approved-session';
    }

    const decision = await this.promptUserApproval({
      title: params.promptTitle,
      message: params.promptMessage,
      detail: params.promptDetail,
      allowSessionOption: canCache,
      sessionMinutes: cli.sessionApprovalMinutes,
      isHighRisk: params.isHighRisk,
      abortSignal: params.abortSignal,
    });

    if (decision === 'deny') {
      vs.recordCliAudit({
        action: params.action,
        itemId: params.item?.id,
        itemTitle: params.item?.title,
        targetScope: params.targetScopeLabel,
        decision: 'denied',
        outcome: params.abortSignal.aborted ? 'cancelled' : 'denied',
        errorCode: params.abortSignal.aborted ? 'OPERATION_CANCELLED' : 'CLI_APPROVAL_DENIED',
      });
      throw Object.assign(
        new Error(params.abortSignal.aborted ? '操作已取消' : '用户已拒绝本次密码箱 CLI 操作'),
        { code: params.abortSignal.aborted ? 'OPERATION_CANCELLED' : 'CLI_APPROVAL_DENIED' },
      );
    }

    if (decision === 'session' && cacheKey) {
      vs.grantCliApproval(cacheKey, cli.sessionApprovalMinutes);
      return 'approved-session';
    }
    return 'approved-once';
  }

  private async dispatchRequest(
    req: Record<string, unknown>,
    abortSignal: AbortSignal,
    send: (frame: Record<string, unknown>) => void,
  ): Promise<void> {
    const vs = this.options.vaultService;
    const action = String(req.action ?? '') as VaultCliActionKind;
    const operationId = typeof req.operationId === 'string' ? req.operationId.trim() : '';

    // Idempotency replay protection for mutating operations
    if (operationId && ['create', 'update', 'delete'].includes(action)) {
      const existing = this.idempotencyReceipts.get(`${action}:${operationId}`);
      if (existing && Date.now() - existing.atMs < 15 * 60 * 1000) {
        send({ type: 'result', ...existing.response, idempotentReplay: true });
        return;
      }
    }

    // 1. STATUS — works in locked state without touching autoLockTimer or Chrome CDP
    if (action === 'status') {
      const initialized = vs.isInitialized();
      const locked = vs.isLocked();
      const gate = vs.getLockedCliGate();
      if (locked) {
        const catalog = vs.getLockedCliCatalog();
        send({
          type: 'result',
          ok: true,
          operation: 'tools:vault:status',
          connected: true,
          protocolVersion: VAULT_CLI_PROTOCOL_VERSION,
          initialized,
          locked: true,
          cliEnabled: gate.enabled,
          allowPromptUnlock: gate.allowPromptUnlock,
          allowLockedMetadataList: gate.allowLockedMetadataList,
          lockedMetadataAvailable: catalog.available,
          ...(catalog.available
            ? {
                itemCount: catalog.items.length,
                hiddenDeniedCount: catalog.hiddenDeniedCount,
                catalogUpdatedAt: catalog.updatedAt,
              }
            : initialized && gate.enabled && gate.allowLockedMetadataList
              ? { lockedMetadataReason: catalog.reason }
              : {}),
        });
        return;
      }
      const cli = vs.getCliSettings();
      const allActive = vs.getUnlockedItemsReadOnly().filter((i) => !i.deletedAt);
      const visible = allActive.filter((i) => isItemVisibleToCli(i, cli));
      send({
        type: 'result',
        ok: true,
        operation: 'tools:vault:status',
        connected: true,
        protocolVersion: VAULT_CLI_PROTOCOL_VERSION,
        initialized: true,
        locked: false,
        cliEnabled: cli.enabled,
        allowPromptUnlock: cli.allowPromptUnlock,
        allowLockedMetadataList: cli.allowLockedMetadataList,
        lockedMetadataAvailable: cli.enabled && cli.allowLockedMetadataList,
        itemCount: visible.length,
        hiddenDeniedCount: allActive.length - visible.length,
        activeApprovalsCount: vs.getActiveCliApprovalsCount(),
        cliPolicy: {
          blindFillPolicy: cli.blindFillPolicy,
          processInjectionPolicy: cli.processInjectionPolicy,
          createPolicy: cli.createPolicy,
          modifyPolicy: cli.modifyPolicy,
          sessionApprovalMinutes: cli.sessionApprovalMinutes,
        },
      });
      return;
    }

    const waitUnlock = Boolean(req.waitUnlock);
    const timeoutMs =
      typeof req.timeoutMs === 'number' && Number.isFinite(req.timeoutMs)
        ? Math.min(Math.max(req.timeoutMs, 2000), 300_000)
        : 30_000;

    // 2. LIST & 3. GET — work in locked state via verified non-secret catalog when allowed
    if (action === 'list' || action === 'get') {
      if (!vs.isInitialized()) {
        throw Object.assign(new Error('密码箱尚未初始化，请先在桌面端创建主密码'), {
          code: 'VAULT_NOT_INITIALIZED',
        });
      }
      const gate = vs.getLockedCliGate();
      if (!gate.enabled) {
        throw Object.assign(new Error('密码箱 CLI 访问已在桌面端设置中关闭'), {
          code: 'CLI_DISABLED',
        });
      }

      if (vs.isLocked()) {
        const catalog = vs.getLockedCliCatalog();
        if (catalog.available) {
          if (action === 'list') {
            send(
              filterAndPaginateCliCatalog({
                entries: catalog.items.map((c) => ({ catalog: c })),
                req,
                hiddenDeniedCount: catalog.hiddenDeniedCount,
                locked: true,
                catalogUpdatedAt: catalog.updatedAt,
              }),
            );
            return;
          }
          const id = String(req.id ?? '').trim();
          const item = catalog.items.find((i) => i.id === id);
          if (!item) {
            throw Object.assign(new Error('条目不存在或当前策略不允许 CLI 访问'), {
              code: 'ITEM_NOT_ACCESSIBLE',
            });
          }
          send({
            type: 'result',
            ok: true,
            operation: 'tools:vault:get',
            locked: true,
            metadataOnly: true,
            catalogUpdatedAt: catalog.updatedAt,
            item: toCliSafeCatalogResponse(item, true),
          });
          return;
        }

        // Catalog unavailable while locked: allow --wait-unlock to unlock and build it
        if (waitUnlock) {
          await this.ensureUnlockedIfAllowed(waitUnlock, timeoutMs, abortSignal);
        } else {
          const lockedMsg =
            catalog.reason === 'disabled_by_policy'
              ? '密码箱已锁定，且设置已关闭锁定状态下查询目录，请先在桌面端解锁（或附加 --wait-unlock）'
              : catalog.reason === 'not_synced_yet' || catalog.reason === 'stale_or_mismatched'
                ? '密码箱已锁定且离线目录索引尚未同步，请先在桌面端解锁一次（或附加 --wait-unlock）后即可在锁定状态下查询平台与账号列表'
                : '密码箱已锁定，请先在桌面端解锁（或附加 --wait-unlock 唤起解锁）';
          throw Object.assign(new Error(lockedMsg), {
            code: 'VAULT_LOCKED',
          });
        }
      }

      const cli = vs.getCliSettings();
      if (!cli.enabled) {
        throw Object.assign(new Error('密码箱 CLI 访问已在设置中关闭'), { code: 'CLI_DISABLED' });
      }

      if (action === 'list') {
        const allActive = vs.getUnlockedItemsReadOnly().filter((i) => !i.deletedAt);
        const visible = allActive.filter((i) => isItemVisibleToCli(i, cli));
        const hiddenDeniedCount = allActive.length - visible.length;
        send(
          filterAndPaginateCliCatalog({
            entries: visible.map((rawItem) => ({
              catalog: buildCliCatalogItem(rawItem, cli),
              rawItem,
            })),
            req,
            hiddenDeniedCount,
            locked: false,
          }),
        );
        return;
      }

      const id = String(req.id ?? '').trim();
      const item = vs.getUnlockedItemByIdReadOnly(id);
      if (!item || !isItemVisibleToCli(item, cli)) {
        throw Object.assign(new Error('条目不存在或当前策略不允许 CLI 访问'), {
          code: 'ITEM_NOT_ACCESSIBLE',
        });
      }
      send({
        type: 'result',
        ok: true,
        operation: 'tools:vault:get',
        locked: false,
        metadataOnly: false,
        item: toCliSafeItemSummary(item, cli, true),
      });
      return;
    }

    // All remaining actions strictly require unlocked vault and cli.enabled
    await this.ensureUnlockedIfAllowed(waitUnlock, timeoutMs, abortSignal);

    const cli = vs.getCliSettings();
    if (!cli.enabled) {
      throw Object.assign(new Error('密码箱 CLI 访问已在设置中关闭'), { code: 'CLI_DISABLED' });
    }

    // 4. AUDIT (redacted audit ring buffer; filter out deny items)
    if (action === 'audit') {
      const limit = Math.min(Math.max(Number(req.limit) || 20, 1), 100);
      const all = vs.getCliAuditEntries();
      const filtered: VaultCliAuditEntry[] = [];
      for (const entry of all) {
        if (entry.itemId) {
          const item = vs.getUnlockedItemByIdReadOnly(entry.itemId);
          if (item && !isItemVisibleToCli(item, cli)) continue;
        }
        filtered.push(entry);
        if (filtered.length >= limit) break;
      }
      send({
        type: 'result',
        ok: true,
        operation: 'tools:vault:audit',
        count: filtered.length,
        entries: filtered,
      });
      return;
    }

    // 5. CREATE
    if (action === 'create') {
      const requestedAccess = req.agentAccess !== undefined ? String(req.agentAccess) : 'inherit';
      if (!isValidVaultItemAgentAccess(requestedAccess)) {
        throw Object.assign(new Error('无效的 --agent-access 值'), { code: 'INVALID_ARGUMENT' });
      }
      if (requestedAccess === 'allow-blind' || requestedAccess === 'allow-all') {
        throw Object.assign(
          new Error(
            '出于安全限制，CLI 禁止直接创建 allow-blind / allow-all 权限条目，请在桌面端手动开启',
          ),
          { code: 'CLI_PRIVILEGE_ESCALATION_FORBIDDEN' },
        );
      }

      const title = String(req.title ?? '').trim();
      if (!title) {
        throw Object.assign(new Error('--title 不能为空'), { code: 'INVALID_ARGUMENT' });
      }
      const username = String(req.username ?? '').trim();
      const category = (
        ['web', 'app', 'secret'].includes(String(req.category)) ? String(req.category) : 'web'
      ) as 'web' | 'app' | 'secret';
      const urls = Array.isArray(req.urls)
        ? (req.urls as Array<{ url: string; matchMode: string }>).map((u) => ({
            url: String(u.url ?? '').trim(),
            matchMode: (u.matchMode || 'origin') as
              'origin' | 'base-domain' | 'host' | 'starts-with' | 'exact' | 'never',
          }))
        : [];
      const apps = Array.isArray(req.apps)
        ? (
            req.apps as Array<{
              platform: 'darwin' | 'win32';
              appIdentifier: string;
              displayName?: string;
              windowTitleContains?: string;
            }>
          ).map((a) => ({
            platform: a.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
            appIdentifier: String(a.appIdentifier ?? '').trim(),
            displayName: String(a.displayName || a.appIdentifier || '').trim(),
            windowTitleContains: a.windowTitleContains?.trim() || undefined,
          }))
        : [];
      const tags = Array.isArray(req.tags)
        ? (req.tags as unknown[]).map((t) => String(t).trim()).filter(Boolean)
        : [];
      const generateOpts =
        req.generate && typeof req.generate === 'object'
          ? (req.generate as Record<string, unknown>)
          : req.generate === true
            ? true
            : undefined;
      const passwordInput = typeof req.password === 'string' ? req.password : '';
      const totpSecret = typeof req.totpSecret === 'string' ? req.totpSecret.trim() : undefined;
      const notes = typeof req.notes === 'string' ? req.notes : '';

      const decision = await this.evaluateAndApprove({
        action: 'create',
        policy: cli.createPolicy,
        allowSessionCache: true,
        cacheKeyParts: ['create', category, title],
        targetScopeLabel: `create:${category}:${sanitizeDialogExternalText(title, 60)}`,
        promptTitle: '确认通过 CLI 新增密码箱条目',
        promptMessage: `允许 CLI 在密码箱中新建条目「${sanitizeDialogExternalText(title, 80)}」？`,
        promptDetail: [
          `分类：${category}`,
          `用户名：${sanitizeDialogExternalText(username || '(空)', 120)}`,
          `密码来源：${generateOpts ? '主进程自动生成强密码' : passwordInput ? '受保护输入源（不回显）' : '空'}`,
          `关联 URL：${urls.length > 0 ? sanitizeDialogExternalText(urls.map((u) => u.url).join(', '), 160) : '无'}`,
          `权限设置：${requestedAccess}`,
        ].join('\n'),
        abortSignal,
      });

      const genAtApprove = vs.getLockGeneration();
      if (abortSignal.aborted || vs.isLocked() || vs.getLockGeneration() !== genAtApprove) {
        throw Object.assign(new Error('密码箱已锁定或操作已取消'), { code: 'VAULT_LOCKED' });
      }

      const finalPassword = generateOpts
        ? vs.generatePassword(generateOpts === true ? undefined : generateOpts).password
        : passwordInput;

      const { itemId } = vs.upsertItem({
        category,
        title,
        username,
        password: finalPassword,
        totpSecret,
        urls,
        apps,
        notes,
        tags,
        agentAccess: requestedAccess,
      });

      const createdItem = vs.getUnlockedItemByIdReadOnly(itemId)!;
      vs.recordCliAudit({
        action: 'create',
        itemId,
        itemTitle: createdItem.title,
        targetScope: `create:${category}`,
        decision,
        outcome: 'ok',
      });

      const response = {
        ok: true,
        operation: 'tools:vault:create',
        itemId,
        generated: Boolean(generateOpts),
        item: toCliSafeItemSummary(createdItem, vs.getCliSettings(), true),
      };
      if (operationId) {
        this.idempotencyReceipts.set(`create:${operationId}`, { atMs: Date.now(), response });
      }
      send({ type: 'result', ...response });
      return;
    }

    // 6. UPDATE (lossless incremental patch, anti-privilege-escalation, binding diff forces ask)
    if (action === 'update') {
      const id = String(req.id ?? '').trim();
      const existing = vs.getUnlockedItemByIdReadOnly(id);
      if (!existing || !isItemVisibleToCli(existing, cli)) {
        throw Object.assign(new Error('条目不存在或当前策略不允许 CLI 访问'), {
          code: 'ITEM_NOT_ACCESSIBLE',
        });
      }

      const currentAccess: VaultItemAgentAccess = isValidVaultItemAgentAccess(existing.agentAccess)
        ? existing.agentAccess
        : 'inherit';
      let nextAccess: VaultItemAgentAccess | undefined;
      if (req.agentAccess !== undefined) {
        const rawAcc = String(req.agentAccess);
        if (!isValidVaultItemAgentAccess(rawAcc)) {
          throw Object.assign(new Error('无效的 --agent-access 值'), { code: 'INVALID_ARGUMENT' });
        }
        if (
          rawAcc === 'allow-blind' ||
          rawAcc === 'allow-all' ||
          accessStrictnessRank(rawAcc) > accessStrictnessRank(currentAccess)
        ) {
          throw Object.assign(
            new Error('出于安全限制，CLI 禁止提升或放宽已有条目的访问权限，请在桌面端修改'),
            { code: 'CLI_PRIVILEGE_ESCALATION_FORBIDDEN' },
          );
        }
        nextAccess = rawAcc;
      }

      const patch: VaultItemPatchInput = { id };
      if (typeof req.title === 'string') patch.title = req.title;
      if (typeof req.username === 'string') patch.username = req.username;
      if (typeof req.category === 'string' && ['web', 'app', 'secret'].includes(req.category)) {
        patch.category = req.category as 'web' | 'app' | 'secret';
      }
      if (typeof req.password === 'string') patch.password = req.password;
      if (req.generate === true || (req.generate && typeof req.generate === 'object')) {
        patch.generatePassword = req.generate as true | Record<string, unknown>;
      }
      if (req.clearTotp === true) patch.totpSecret = null;
      else if (typeof req.totpSecret === 'string') patch.totpSecret = req.totpSecret;
      if (req.clearNotes === true) patch.notes = null;
      else if (typeof req.notes === 'string') patch.notes = req.notes;
      if (req.clearUrls === true) patch.urls = [];
      else if (Array.isArray(req.urls)) {
        patch.urls = (req.urls as Array<{ url: string; matchMode?: string }>).map((u) => ({
          url: String(u.url ?? '').trim(),
          matchMode: (u.matchMode || 'origin') as
            'origin' | 'base-domain' | 'host' | 'starts-with' | 'exact' | 'never',
        }));
      }
      if (req.clearApps === true) patch.apps = [];
      else if (Array.isArray(req.apps)) {
        patch.apps = (
          req.apps as Array<{
            platform?: string;
            appIdentifier: string;
            displayName?: string;
            windowTitleContains?: string;
          }>
        ).map((a) => ({
          platform: a.platform === 'win32' ? ('win32' as const) : ('darwin' as const),
          appIdentifier: String(a.appIdentifier ?? '').trim(),
          displayName: String(a.displayName || a.appIdentifier || '').trim(),
          windowTitleContains: a.windowTitleContains?.trim() || undefined,
        }));
      }
      if (Array.isArray(req.tags)) {
        patch.tags = (req.tags as unknown[]).map((t) => String(t).trim()).filter(Boolean);
      }
      if (nextAccess !== undefined) patch.agentAccess = nextAccess;

      const urlsChanged =
        patch.urls !== undefined &&
        normalizeUrlRulesForDiff(patch.urls) !== normalizeUrlRulesForDiff(existing.urls);
      const appsChanged =
        patch.apps !== undefined &&
        normalizeAppsForDiff(patch.apps) !== normalizeAppsForDiff(existing.apps);
      const bindingChanged = urlsChanged || appsChanged;

      const changedFields: string[] = [];
      if (patch.title !== undefined) changedFields.push('title');
      if (patch.username !== undefined) changedFields.push('username');
      if (patch.password !== undefined || patch.generatePassword) changedFields.push('password');
      if (patch.totpSecret !== undefined) changedFields.push('totp');
      if (urlsChanged) changedFields.push('urls(目标站点绑定)');
      if (appsChanged) changedFields.push('apps(目标应用绑定)');
      if (patch.tags !== undefined) changedFields.push('tags');
      if (patch.notes !== undefined) changedFields.push('notes');
      if (patch.agentAccess !== undefined)
        changedFields.push(`agentAccess(${currentAccess}→${patch.agentAccess})`);

      const expectedUpdatedAt = existing.updatedAt;
      const genAtStart = vs.getLockGeneration();

      const decision = await this.evaluateAndApprove({
        action: 'update',
        policy: cli.modifyPolicy,
        // Modifying URL/App bindings ALWAYS requires independent confirmation even when modifyPolicy='allow'
        forceAsk: bindingChanged,
        allowSessionCache: !bindingChanged,
        cacheKeyParts: ['update', id, changedFields.join(',')],
        item: existing,
        targetScopeLabel: `update:${id}:${changedFields.join(',')}`,
        promptTitle: bindingChanged
          ? '⚠️ 确认修改密码条目的目标绑定'
          : '确认通过 CLI 更新密码箱条目',
        promptMessage: `允许 CLI 更新条目「${sanitizeDialogExternalText(existing.title, 80)}」？`,
        promptDetail: [
          `变更字段：${changedFields.join(', ') || '无实质字段变更'}`,
          ...(urlsChanged
            ? [
                `原 URL：${sanitizeDialogExternalText(existing.urls.map((u) => `${u.url}(${u.matchMode})`).join(', ') || '无', 150)}`,
                `新 URL：${sanitizeDialogExternalText((patch.urls ?? []).map((u) => `${u.url}(${u.matchMode})`).join(', ') || '无', 150)}`,
              ]
            : []),
          ...(appsChanged
            ? [
                `原 App：${sanitizeDialogExternalText(existing.apps.map((a) => a.appIdentifier).join(', ') || '无', 120)}`,
                `新 App：${sanitizeDialogExternalText((patch.apps ?? []).map((a) => a.appIdentifier).join(', ') || '无', 120)}`,
              ]
            : []),
        ].join('\n'),
        isHighRisk: bindingChanged,
        abortSignal,
      });

      if (abortSignal.aborted || vs.isLocked() || vs.getLockGeneration() !== genAtStart) {
        throw Object.assign(new Error('密码箱状态已变化，已取消更新'), { code: 'VAULT_LOCKED' });
      }

      const { generated } = vs.patchItem(patch, { expectedUpdatedAt });
      const updatedItem = vs.getUnlockedItemByIdReadOnly(id)!;
      vs.recordCliAudit({
        action: 'update',
        itemId: id,
        itemTitle: updatedItem.title,
        targetScope: `update:${changedFields.join(',')}`,
        decision,
        outcome: 'ok',
      });

      const response = {
        ok: true,
        operation: 'tools:vault:update',
        itemId: id,
        generated,
        changedFields,
        item: toCliSafeItemSummary(updatedItem, vs.getCliSettings(), true),
      };
      if (operationId) {
        this.idempotencyReceipts.set(`update:${operationId}`, { atMs: Date.now(), response });
      }
      send({ type: 'result', ...response });
      return;
    }

    // 7. DELETE (soft delete only, deny items blocked)
    if (action === 'delete') {
      const id = String(req.id ?? '').trim();
      const existing = vs.getUnlockedItemByIdReadOnly(id);
      if (!existing || !isItemVisibleToCli(existing, cli)) {
        throw Object.assign(new Error('条目不存在或当前策略不允许 CLI 访问'), {
          code: 'ITEM_NOT_ACCESSIBLE',
        });
      }
      const genAtStart = vs.getLockGeneration();
      const decision = await this.evaluateAndApprove({
        action: 'delete',
        policy: cli.modifyPolicy,
        allowSessionCache: false,
        item: existing,
        targetScopeLabel: `delete:${id}`,
        promptTitle: '确认通过 CLI 移入回收站',
        promptMessage: `允许将条目「${sanitizeDialogExternalText(existing.title, 80)}」移入回收站？`,
        promptDetail: '该操作为软删除，可在桌面端密码箱回收站中随时恢复。',
        abortSignal,
      });

      if (abortSignal.aborted || vs.isLocked() || vs.getLockGeneration() !== genAtStart) {
        throw Object.assign(new Error('密码箱已锁定，删除已取消'), { code: 'VAULT_LOCKED' });
      }
      vs.deleteItem(id);
      vs.recordCliAudit({
        action: 'delete',
        itemId: id,
        itemTitle: existing.title,
        targetScope: `delete:${id}`,
        decision,
        outcome: 'ok',
      });
      const response = {
        ok: true,
        operation: 'tools:vault:delete',
        itemId: id,
        softDeleted: true,
      };
      if (operationId) {
        this.idempotencyReceipts.set(`delete:${operationId}`, { atMs: Date.now(), response });
      }
      send({ type: 'result', ...response });
      return;
    }

    // 8. FILL-WEB (Main-Process-only CDP node-bound atomic fill)
    if (action === 'fill-web') {
      const itemId = String(req.itemId ?? '').trim();
      const itemAtStart = vs.getUnlockedItemByIdReadOnly(itemId);
      if (!itemAtStart || !isItemVisibleToCli(itemAtStart, cli)) {
        throw Object.assign(new Error('条目不存在或当前策略不允许 CLI 访问'), {
          code: 'ITEM_NOT_ACCESSIBLE',
        });
      }

      const effectivePolicy = resolveEffectiveBlindAccess(itemAtStart.agentAccess, cli);
      if (effectivePolicy === 'deny') {
        vs.recordCliAudit({
          action: 'fill-web',
          itemId,
          itemTitle: itemAtStart.title,
          targetScope: 'fill-web',
          decision: 'denied',
          outcome: 'denied',
          errorCode: 'CLI_ACCESS_DENIED',
        });
        throw Object.assign(new Error('当前策略禁止通过 CLI 对该条目执行浏览器直填'), {
          code: 'CLI_ACCESS_DENIED',
        });
      }

      const genAtStart = vs.getLockGeneration();
      const policyVerAtStart = vs.getPolicyVersion();
      const vaultIdAtStart = vs.getVaultId();
      const itemUpdatedAtStart = itemAtStart.updatedAt;

      const fieldsRaw = req.fields;
      const parsedFields: FillWebFieldKind[] | 'auto' =
        Array.isArray(fieldsRaw) && fieldsRaw.length > 0
          ? (fieldsRaw.filter((f) =>
              ['username', 'password', 'totp'].includes(String(f)),
            ) as FillWebFieldKind[])
          : 'auto';

      const prepared = await this.cdpBridge.prepareFillTarget({
        item: itemAtStart,
        cdpUrl: typeof req.cdpUrl === 'string' ? req.cdpUrl : undefined,
        userDataDir: typeof req.userDataDir === 'string' ? req.userDataDir : undefined,
        tabId: typeof req.tabId === 'string' ? req.tabId : undefined,
        tabUrlContains: typeof req.tabUrl === 'string' ? req.tabUrl : undefined,
        fields: parsedFields,
        selectors:
          req.selectors && typeof req.selectors === 'object'
            ? (req.selectors as {
                username?: string;
                password?: string;
                totp?: string;
                submit?: string;
              })
            : undefined,
        allowRecommendedDomain: Boolean(req.allowRecommendedDomain),
        submit: Boolean(req.submit),
        timeoutMs,
        lockGeneration: genAtStart,
        abortSignal,
      });

      const unverifiedBrowser = !prepared.endpoint.listener.browserVerified;
      const isRecommended = prepared.matchKind === 'recommended';
      const isSubmit = prepared.submitRequested;
      const forceAsk = unverifiedBrowser || isRecommended || isSubmit;

      const detailLines = [
        `条目：${sanitizeDialogExternalText(itemAtStart.title, 80)} (${sanitizeDialogExternalText(itemAtStart.username || '(无用户名)', 80)})`,
        `实际目标页面：${sanitizeDialogExternalText(prepared.realOrigin, 120)}`,
        `页面标题（外部文本）：${sanitizeDialogExternalText(prepared.pageTitle || '(无标题)', 100)}`,
        `填入字段：${prepared.requestedFields.filter((f) => !prepared.skippedFields.includes(f)).join(', ')}`,
        `提交登录：${isSubmit ? '是（将自动点击提交按钮）' : '否（仅填入，不自动提交）'}`,
        `浏览器进程：${sanitizeDialogExternalText(prepared.endpoint.listener.processName, 60)} (PID ${prepared.endpoint.listener.pid ?? '未知'})${unverifiedBrowser ? ' ⚠️ 未验证的非标准浏览器 CDP 进程，目标域名由该进程自报，可能泄露密码！' : '（已核验）'}`,
      ];
      if (isRecommended) {
        detailLines.push(
          `⚠️ 跨子域推荐匹配：条目保存 URL 为 ${sanitizeDialogExternalText(itemAtStart.urls.map((u) => u.url).join(', '), 120)}`,
        );
      }

      let decision: 'allowed' | 'approved-once' | 'approved-session';
      try {
        decision = await this.evaluateAndApprove({
          action: 'fill-web',
          policy: effectivePolicy,
          forceAsk,
          allowSessionCache: !unverifiedBrowser && !isRecommended,
          cacheKeyParts: [
            itemId,
            prepared.endpoint.browserInstanceKey,
            String(prepared.endpoint.listener.browserVerified),
            prepared.realHref,
            prepared.requestedFields.join(','),
            String(isSubmit),
          ],
          item: itemAtStart,
          targetScopeLabel: `fill-web:${prepared.realOrigin}`,
          promptTitle: unverifiedBrowser
            ? '⚠️ 高风险：未验证的本机 CDP 进程请求填密'
            : '确认向 Chrome 页面零上下文直填密码',
          promptMessage: `允许向 ${sanitizeDialogExternalText(prepared.realOrigin, 100)} 填入「${sanitizeDialogExternalText(itemAtStart.title, 60)}」的凭据？`,
          promptDetail: detailLines.join('\n'),
          isHighRisk: unverifiedBrowser || isRecommended,
          abortSignal,
        });
      } catch (err) {
        await prepared.cleanup();
        throw err;
      }

      const assertStillValid = (): VaultItemRecord => {
        if (abortSignal.aborted) {
          throw Object.assign(new Error('操作已取消'), { code: 'OPERATION_CANCELLED' });
        }
        if (
          vs.isLocked() ||
          vs.getLockGeneration() !== genAtStart ||
          vs.getVaultId() !== vaultIdAtStart ||
          vs.getPolicyVersion() !== policyVerAtStart
        ) {
          throw Object.assign(new Error('密码箱已锁定或策略已变更，已中止填表'), {
            code: 'VAULT_STATE_CHANGED',
          });
        }
        const fresh = vs.getUnlockedItemByIdReadOnly(itemId);
        if (!fresh || fresh.deletedAt || fresh.updatedAt !== itemUpdatedAtStart) {
          throw Object.assign(new Error('条目已变更或已删除，已中止填表'), {
            code: 'ITEM_CHANGED_DURING_FILL',
          });
        }
        if (resolveEffectiveBlindAccess(fresh.agentAccess, vs.getCliSettings()) === 'deny') {
          throw Object.assign(new Error('条目权限已被撤销，已中止填表'), {
            code: 'CLI_ACCESS_DENIED',
          });
        }
        return fresh;
      };

      const commitRes = await this.cdpBridge.commitPreparedFill({
        prepared,
        itemId,
        title: itemAtStart.title,
        username: itemAtStart.username,
        assertStillValidAndReadField: async (field) => {
          let fresh = assertStillValid();
          if (field === 'username') {
            return fresh.username ? { value: fresh.username } : null;
          }
          if (field === 'password') {
            return fresh.password ? { value: fresh.password } : null;
          }
          if (!fresh.totpSecret) return null;
          let totp = generateTotpCode(fresh.totpSecret);
          // Avoid filling a TOTP code that is about to expire within <= 3s
          if (totp.remainingSeconds <= 3) {
            const waitMs = Math.min((totp.remainingSeconds + 0.5) * 1000, 3600);
            await new Promise((r) => setTimeout(r, waitMs));
            // Re-verify lockGeneration, policyVersion, abortSignal, and item AFTER waiting!
            fresh = assertStillValid();
            if (!fresh.totpSecret) return null;
            totp = generateTotpCode(fresh.totpSecret);
          }
          return { value: totp.code, totpRemainingSeconds: totp.remainingSeconds };
        },
        assertStillValidBeforeSubmit: () => {
          assertStillValid();
        },
      });

      if (commitRes.ok) {
        try {
          vs.touchItemLastUsed(itemId);
        } catch {
          // Non-fatal
        }
      }

      vs.recordCliAudit({
        action: 'fill-web',
        itemId,
        itemTitle: itemAtStart.title,
        targetScope: `fill-web:${prepared.realOrigin}`,
        decision,
        outcome: commitRes.ok ? 'ok' : commitRes.partial ? 'partial' : 'failed',
        errorCode: commitRes.errorCode,
      });

      send({
        type: 'result',
        operation: 'tools:vault:fill-web',
        ...commitRes,
      });
      return;
    }

    // 9. TYPE (Native desktop app autofill via VaultAutofillBridge)
    if (action === 'type') {
      const itemId = String(req.itemId ?? '').trim();
      const itemAtStart = vs.getUnlockedItemByIdReadOnly(itemId);
      if (!itemAtStart || !isItemVisibleToCli(itemAtStart, cli)) {
        throw Object.assign(new Error('条目不存在或当前策略不允许 CLI 访问'), {
          code: 'ITEM_NOT_ACCESSIBLE',
        });
      }
      const effectivePolicy = resolveEffectiveBlindAccess(itemAtStart.agentAccess, cli);
      const mode = (
        ['sequence', 'username-only', 'password-only', 'totp-only'].includes(String(req.mode))
          ? String(req.mode)
          : 'sequence'
      ) as 'sequence' | 'username-only' | 'password-only' | 'totp-only';
      const expectedApp = typeof req.expectedApp === 'string' ? req.expectedApp.trim() : '';

      if (!expectedApp && itemAtStart.apps.length === 0) {
        throw Object.assign(
          new Error('tools vault type 必须指定 --expected-app 或在条目中预先绑定目标桌面应用'),
          { code: 'EXPECTED_APP_REQUIRED' },
        );
      }

      // Capture frontmost target window BEFORE showing any confirmation dialog!
      const front = await vs.autofillBridge.inspectFrontmostApp();
      if (!front || front.pid <= 0 || !front.appIdentifier) {
        throw Object.assign(new Error('未检测到有效的前景目标应用窗口'), {
          code: 'NO_TARGET_WINDOW',
        });
      }
      if (front.pid === process.pid) {
        throw Object.assign(new Error('拒绝向 Agent Hub 桌面管理器自身窗口执行盲打'), {
          code: 'INVALID_TARGET_WINDOW',
        });
      }

      const appBoundInItem =
        itemAtStart.apps.length > 0 &&
        matchVaultItemsForApp([itemAtStart], front).some((i) => i.id === itemAtStart.id);
      if (expectedApp && front.appIdentifier.toLowerCase() !== expectedApp.toLowerCase()) {
        throw Object.assign(
          new Error(
            `当前前景应用 (${front.appIdentifier}) 与 --expected-app (${expectedApp}) 不匹配`,
          ),
          { code: 'TARGET_APP_MISMATCH' },
        );
      }
      if (itemAtStart.apps.length > 0 && !appBoundInItem) {
        throw Object.assign(
          new Error(`当前前景应用 (${front.appIdentifier}) 不在该条目的已绑定应用范围内`),
          { code: 'TARGET_APP_MISMATCH' },
        );
      }

      // If item had no pre-bound apps and only --expected-app was given, force ask (never silent allow)
      const forceAsk = !appBoundInItem;
      const genAtStart = vs.getLockGeneration();
      const policyVerAtStart = vs.getPolicyVersion();

      const decision = await this.evaluateAndApprove({
        action: 'type',
        policy: effectivePolicy,
        forceAsk,
        allowSessionCache: appBoundInItem,
        cacheKeyParts: [itemId, front.appIdentifier.toLowerCase(), mode],
        item: itemAtStart,
        targetScopeLabel: `type:${front.appIdentifier}`,
        promptTitle: '确认原生窗口安全盲打',
        promptMessage: `允许向应用「${sanitizeDialogExternalText(front.appName || front.appIdentifier, 60)}」键入「${sanitizeDialogExternalText(itemAtStart.title, 60)}」的凭据？`,
        promptDetail: [
          `目标应用标识：${sanitizeDialogExternalText(front.appIdentifier, 100)} (PID ${front.pid})`,
          `窗口标题（外部文本）：${sanitizeDialogExternalText(front.windowTitle || '(未知)', 120)}`,
          `键入模式：${mode}`,
          process.platform === 'win32'
            ? 'Windows 校验粒度：HWND + PID + 可执行程序 + UIPI 完整性级别'
            : 'macOS 校验：PID + Bundle ID + 密码框安全控件属性',
        ].join('\n'),
        isHighRisk: forceAsk,
        abortSignal,
      });

      if (
        abortSignal.aborted ||
        vs.isLocked() ||
        vs.getLockGeneration() !== genAtStart ||
        vs.getPolicyVersion() !== policyVerAtStart
      ) {
        throw Object.assign(new Error('密码箱已锁定或策略变化，已取消盲打'), {
          code: 'VAULT_LOCKED',
        });
      }

      const fresh = vs.getUnlockedItemByIdReadOnly(itemId);
      if (!fresh || fresh.deletedAt) {
        throw Object.assign(new Error('条目不可用'), { code: 'ITEM_NOT_ACCESSIBLE' });
      }
      const steps = buildAutoTypeSteps(fresh, mode);
      const res = await vs.autofillBridge.executeTypeSequence(front, steps);

      if (res.ok) {
        try {
          vs.touchItemLastUsed(itemId);
        } catch {
          // Non-fatal
        }
      }
      vs.recordCliAudit({
        action: 'type',
        itemId,
        itemTitle: fresh.title,
        targetScope: `type:${front.appIdentifier}`,
        decision,
        outcome: res.ok ? 'ok' : res.completedSteps > 0 ? 'partial' : 'failed',
        errorCode: res.errorCode,
      });
      send({
        type: 'result',
        operation: 'tools:vault:type',
        ok: res.ok,
        completedSteps: res.completedSteps,
        targetApp: front.appIdentifier,
        ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        ...(res.message ? { message: res.message } : {}),
      });
      return;
    }

    // 10. RUN / PIPE (Main-process frozen subprocess execution + Buffer streaming redaction)
    if (action === 'run' || action === 'pipe') {
      const command = String(req.command ?? '').trim();
      const args = Array.isArray(req.args) ? (req.args as unknown[]).map((a) => String(a)) : [];
      const cwd = String(req.cwd ?? '').trim();
      const callerEnv =
        req.callerEnv && typeof req.callerEnv === 'object'
          ? (req.callerEnv as Record<string, string>)
          : {};
      const explicitNonSecretEnv =
        req.explicitNonSecretEnv && typeof req.explicitNonSecretEnv === 'object'
          ? (req.explicitNonSecretEnv as Record<string, string>)
          : {};

      const refs: Array<{
        envKey?: string;
        itemId: string;
        field: 'username' | 'password' | 'totp' | 'notes';
      }> = [];

      if (action === 'run') {
        const envRefs =
          req.envRefs && typeof req.envRefs === 'object'
            ? (req.envRefs as Record<string, string>)
            : {};
        for (const [envKey, refStr] of Object.entries(envRefs)) {
          const m = AHVAULT_REF_RE.exec(String(refStr).trim());
          if (!m) {
            throw Object.assign(new Error(`无效的密码箱引用占位符 (${envKey})`), {
              code: 'INVALID_VAULT_REFERENCE',
            });
          }
          refs.push({
            envKey,
            itemId: m[1]!.toLowerCase(),
            field: m[2]!.toLowerCase() as 'username' | 'password' | 'totp' | 'notes',
          });
        }
        if (refs.length === 0) {
          throw Object.assign(new Error('run 至少需要一个 --env KEY=ahvault://... 引用'), {
            code: 'NO_VAULT_REFERENCES',
          });
        }
      } else {
        const itemId = String(req.itemId ?? '')
          .trim()
          .toLowerCase();
        const field = String(req.field ?? 'password')
          .trim()
          .toLowerCase();
        if (!['username', 'password', 'totp', 'notes'].includes(field)) {
          throw Object.assign(new Error('--field 仅支持 password|totp|username|notes'), {
            code: 'INVALID_ARGUMENT',
          });
        }
        refs.push({
          itemId,
          field: field as 'username' | 'password' | 'totp' | 'notes',
        });
      }

      // Freeze exact resolvedExePath, args, realCwd, sanitizedEnv BEFORE showing approval dialog
      const mappingKeys = refs.map((r) => `${r.envKey ?? 'STDIN'}=${r.itemId}:${r.field}`);
      const frozen = freezeRunTarget({
        command,
        args,
        cwd,
        callerEnv,
        explicitNonSecretEnv,
        injectedMappingKeys: mappingKeys,
      });

      // Evaluate strictest policy across ALL referenced items
      const itemMap = new Map<string, VaultItemRecord>();
      let strictestPolicy: VaultCliAccessPolicy = 'allow';
      for (const r of refs) {
        const item = vs.getUnlockedItemByIdReadOnly(r.itemId);
        if (!item || !isItemVisibleToCli(item, cli)) {
          throw Object.assign(new Error(`引用条目不可访问: ${r.itemId}`), {
            code: 'ITEM_NOT_ACCESSIBLE',
          });
        }
        itemMap.set(r.itemId, item);
        const pol = resolveEffectiveProcessAccess(item.agentAccess, cli);
        if (pol === 'deny') strictestPolicy = 'deny';
        else if (pol === 'ask' && strictestPolicy !== 'deny') strictestPolicy = 'ask';
      }

      const itemSummaryList = [...itemMap.values()].map(
        (i) => `${sanitizeDialogExternalText(i.title, 40)} (${i.id.slice(0, 8)})`,
      );
      const hasProxies = Object.keys(frozen.activeProxies).length > 0;
      const genAtStart = vs.getLockGeneration();
      const policyVerAtStart = vs.getPolicyVersion();
      const vaultIdAtStart = vs.getVaultId();

      const decision = await this.evaluateAndApprove({
        action,
        policy: strictestPolicy,
        allowSessionCache: true,
        cacheKeyParts: [
          frozen.targetScopeHash,
          ...[...itemMap.values()].map((i) => `${i.id}@${i.updatedAt}`),
        ],
        item: [...itemMap.values()][0],
        targetScopeLabel: `${action}:${frozen.resolvedExePath}`,
        promptTitle: `确认受控子进程凭据盲注 (${action})`,
        promptMessage: `允许由主进程启动以下程序并注入密码箱凭据？`,
        promptDetail: [
          `程序路径：${sanitizeDialogExternalText(frozen.resolvedExePath, 160)}`,
          `参数列表：${sanitizeDialogExternalText(JSON.stringify(frozen.args), 220)}`,
          `工作目录：${sanitizeDialogExternalText(frozen.realCwd, 160)}`,
          `注入映射：${refs.map((r) => `${r.envKey ?? 'STDIN'} ← ${sanitizeDialogExternalText(itemMap.get(r.itemId)?.title ?? r.itemId, 40)}.${r.field}`).join(', ')}`,
          `涉及条目：${itemSummaryList.join('; ')}`,
          ...(hasProxies
            ? [
                `⚠️ 检测到网络代理环境变量：${sanitizeDialogExternalText(JSON.stringify(frozen.activeProxies), 160)}`,
              ]
            : []),
          '注意：获准子进程可读取注入的秘密；主进程会对 stdout/stderr 已知变体做流式脱敏，但无法阻止脚本自行外发。',
        ].join('\n'),
        isHighRisk: true,
        abortSignal,
      });

      // Delayed secret resolution: re-verify vault state synchronously right before spawn
      if (
        abortSignal.aborted ||
        vs.isLocked() ||
        vs.getLockGeneration() !== genAtStart ||
        vs.getVaultId() !== vaultIdAtStart ||
        vs.getPolicyVersion() !== policyVerAtStart
      ) {
        throw Object.assign(new Error('密码箱已锁定或策略变化，已取消执行'), {
          code: 'VAULT_LOCKED',
        });
      }

      const injectedEnv: Record<string, string> = {};
      let pipeStdinText: string | undefined;
      const secretsToRedact: SecretVariantInput[] = [];

      for (const r of refs) {
        const fresh = vs.getUnlockedItemByIdReadOnly(r.itemId);
        if (!fresh || fresh.deletedAt) {
          throw Object.assign(new Error('条目在执行前不可用'), { code: 'ITEM_NOT_ACCESSIBLE' });
        }
        let val = '';
        if (r.field === 'username') val = fresh.username;
        else if (r.field === 'password') val = fresh.password;
        else if (r.field === 'notes') val = fresh.notes;
        else if (r.field === 'totp') {
          if (!fresh.totpSecret) {
            throw Object.assign(new Error(`条目 ${fresh.title} 未配置 2FA 密钥`), {
              code: 'TOTP_NOT_CONFIGURED',
            });
          }
          val = generateTotpCode(fresh.totpSecret).code;
        }

        if (r.field !== 'username' && val.length > 0) {
          secretsToRedact.push({ value: val, username: fresh.username });
        }
        if (action === 'run' && r.envKey) {
          injectedEnv[r.envKey] = val;
        } else if (action === 'pipe') {
          pipeStdinText = val;
        }
      }

      const execRes = await executeControlledSubprocess({
        frozen,
        injectedEnv: action === 'run' ? injectedEnv : undefined,
        pipeStdinText,
        secretsToRedact,
        timeoutMs,
        abortSignal,
        onChunk: (stream, chunk) => {
          send({
            type: 'chunk',
            stream,
            dataBase64: chunk.toString('base64'),
          });
        },
      });

      for (const itemId of itemMap.keys()) {
        try {
          vs.touchItemLastUsed(itemId);
        } catch {
          // Non-fatal
        }
      }
      vs.recordCliAudit({
        action,
        itemId: [...itemMap.keys()][0],
        itemTitle: [...itemMap.values()][0]?.title,
        targetScope: `${action}:${frozen.resolvedExePath}`,
        decision,
        outcome: execRes.aborted
          ? 'cancelled'
          : execRes.spawnError || execRes.timedOut || execRes.exitCode !== 0
            ? 'failed'
            : 'ok',
        errorCode: execRes.timedOut
          ? 'SUBPROCESS_TIMEOUT'
          : execRes.aborted
            ? 'OPERATION_CANCELLED'
            : execRes.spawnError
              ? 'SPAWN_FAILED'
              : undefined,
      });

      send({
        type: 'exit',
        ok: !execRes.spawnError && !execRes.timedOut && !execRes.aborted,
        exitCode: execRes.exitCode ?? (execRes.timedOut ? 124 : 1),
        signal: execRes.signal,
        timedOut: execRes.timedOut,
        aborted: execRes.aborted,
        ...(execRes.spawnError ? { errorCode: 'SPAWN_FAILED', message: execRes.spawnError } : {}),
      });
      return;
    }

    throw Object.assign(new Error(`未知的密码箱 CLI 操作: ${action}`), {
      code: 'UNKNOWN_ACTION',
    });
  }
}
