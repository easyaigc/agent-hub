import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { matchVaultItemsForOrigin, type VaultItemRecord } from './vault-core/index.js';

export type FillWebFieldKind = 'username' | 'password' | 'totp';

export interface CdpListenerIdentity {
  browserVerified: boolean;
  processName: string;
  processPath: string | null;
  pid: number | null;
}

export interface CdpEndpointResolution {
  wsUrl: string;
  browserInstanceKey: string;
  port: number;
  source: 'explicit' | 'user-data-dir' | 'auto-devtools-port' | 'fallback-9222';
  listener: CdpListenerIdentity;
}

export interface PreparedCdpFill {
  endpoint: CdpEndpointResolution;
  targetId: string;
  sessionId: string;
  realHref: string;
  realOrigin: string;
  pageTitle: string;
  matchKind: 'exact' | 'recommended';
  requestedFields: FillWebFieldKind[];
  located: {
    usernameObjectId?: string;
    passwordObjectId?: string;
    totpObjectId?: string;
    otpGroupObjectIds?: string[];
    submitObjectId?: string;
  };
  skippedFields: FillWebFieldKind[];
  submitRequested: boolean;
  navigatedRef: { navigated: boolean; reason?: string };
  cleanup: () => Promise<void>;
  client: CdpBrowserClient;
}

export interface FillWebCommitResult {
  ok: boolean;
  partial?: boolean;
  errorCode?: string;
  message?: string;
  itemId: string;
  title: string;
  username: string;
  origin: string;
  tabId: string;
  filledFields: FillWebFieldKind[];
  skippedFields: FillWebFieldKind[];
  submitted: boolean;
  totpRemainingSeconds?: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DEVTOOLS_WS_PATH_RE = /^\/devtools\/(browser|page)\/[A-Za-z0-9._-]+$/;

const TRUSTED_MACOS_BROWSER_PATTERNS = [
  /\/Google Chrome(?:\s+(?:Canary|Beta|Dev|for Testing))?\.app\/Contents\/MacOS\//i,
  /\/Chromium\.app\/Contents\/MacOS\//i,
  /\/Microsoft Edge(?:\s+(?:Beta|Dev|Canary))?\.app\/Contents\/MacOS\//i,
  /\/Brave Browser(?:\s+(?:Beta|Nightly))?\.app\/Contents\/MacOS\//i,
  /\/Arc\.app\/Contents\/MacOS\//i,
  /chrome-headless-shell/i,
];

const TRUSTED_WINDOWS_BROWSER_EXES = new Set([
  'chrome.exe',
  'msedge.exe',
  'brave.exe',
  'chromium.exe',
  'arc.exe',
  'chrome-headless-shell.exe',
]);

function execFileText(cmd: string, args: string[], timeoutMs = 2500): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, out) => {
      if (err && !out) {
        resolvePromise(null);
        return;
      }
      resolvePromise(out);
    });
  });
}

function loopbackOnlyLookup(
  hostname: string,
  options: Record<string, unknown> | ((...args: unknown[]) => void),
  callback?: (...args: unknown[]) => void,
): void {
  const cb = (typeof options === 'function' ? options : callback!) as (...args: unknown[]) => void;
  const wantsAll =
    typeof options === 'object' && options !== null && Boolean((options as { all?: boolean }).all);
  const lower = hostname.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost') {
    if (wantsAll) cb(null, [{ address: '127.0.0.1', family: 4 }]);
    else cb(null, '127.0.0.1', 4);
    return;
  }
  if (lower === '::1' || lower === '[::1]') {
    if (wantsAll) cb(null, [{ address: '::1', family: 6 }]);
    else cb(null, '::1', 6);
    return;
  }
  cb(
    Object.assign(new Error(`Refused non-loopback CDP host: ${hostname}`), {
      code: 'CDP_NON_LOOPBACK_FORBIDDEN',
    }),
    '',
    4,
  );
}

export function validateLoopbackCdpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw Object.assign(new Error('无效的 --cdp-url 地址'), { code: 'INVALID_CDP_URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'ws:') {
    throw Object.assign(new Error('CDP 地址仅允许 http:// 或 ws:// 协议'), {
      code: 'INVALID_CDP_URL',
    });
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw Object.assign(new Error('CDP 地址不允许包含用户信息'), {
      code: 'CDP_NON_LOOPBACK_FORBIDDEN',
    });
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw Object.assign(new Error('CDP 地址仅允许本机回环地址 (127.0.0.1 / localhost / [::1])'), {
      code: 'CDP_NON_LOOPBACK_FORBIDDEN',
    });
  }
  const portNum = Number(parsed.port || (parsed.protocol === 'http:' ? 80 : 80));
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw Object.assign(new Error('CDP 端口号无效'), { code: 'INVALID_CDP_URL' });
  }
  return parsed;
}

export function parseDevToolsActivePortContent(content: string): { port: number; wsPath: string } {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw Object.assign(new Error('DevToolsActivePort 格式无效'), {
      code: 'INVALID_DEVTOOLS_ACTIVE_PORT',
    });
  }
  const portLine = lines[0]!;
  const wsPathLine = lines[1]!;
  if (!/^\d{1,5}$/.test(portLine)) {
    throw Object.assign(new Error('DevToolsActivePort 端口格式无效'), {
      code: 'INVALID_DEVTOOLS_ACTIVE_PORT',
    });
  }
  const port = Number(portLine);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('DevToolsActivePort 端口超出范围'), {
      code: 'INVALID_DEVTOOLS_ACTIVE_PORT',
    });
  }
  if (!DEVTOOLS_WS_PATH_RE.test(wsPathLine)) {
    throw Object.assign(new Error('DevToolsActivePort WebSocket 路径不合法'), {
      code: 'INVALID_DEVTOOLS_ACTIVE_PORT',
    });
  }
  return { port, wsPath: wsPathLine };
}

function readVerifiedDevToolsActivePortFile(
  filePath: string,
): { ok: true; port: number; wsPath: string } | { ok: false; errorCode: string } {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { ok: false, errorCode: 'INVALID_DEVTOOLS_ACTIVE_PORT' };
    }
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
      if (st.uid !== process.getuid()) {
        return { ok: false, errorCode: 'DEVTOOLS_ACTIVE_PORT_OWNER_MISMATCH' };
      }
    }
    const raw = readFileSync(filePath, 'utf8');
    const parsed = parseDevToolsActivePortContent(raw);
    return { ok: true, ...parsed };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { ok: false, errorCode: 'ENOENT' };
    if (code === 'EPERM' || code === 'EACCES') {
      return { ok: false, errorCode: 'CDP_DEVTOOLS_PORT_PERMISSION_DENIED' };
    }
    return {
      ok: false,
      errorCode: (err as { code?: string })?.code ?? 'INVALID_DEVTOOLS_ACTIVE_PORT',
    };
  }
}

export function getStandardDevToolsActivePortPaths(): string[] {
  const home = homedir();
  if (process.platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support');
    return [
      join(appSupport, 'Google', 'Chrome', 'DevToolsActivePort'),
      join(appSupport, 'Google', 'Chrome Canary', 'DevToolsActivePort'),
      join(appSupport, 'Google', 'Chrome Beta', 'DevToolsActivePort'),
      join(appSupport, 'Google', 'Chrome for Testing', 'DevToolsActivePort'),
      join(appSupport, 'Chromium', 'DevToolsActivePort'),
      join(appSupport, 'Microsoft Edge', 'DevToolsActivePort'),
      join(appSupport, 'BraveSoftware', 'Brave-Browser', 'DevToolsActivePort'),
      join(appSupport, 'Arc', 'User Data', 'DevToolsActivePort'),
    ];
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return [
      join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Google', 'Chrome SxS', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Chromium', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'),
      join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data', 'DevToolsActivePort'),
    ];
  }
  return [
    join(home, '.config', 'google-chrome', 'DevToolsActivePort'),
    join(home, '.config', 'chromium', 'DevToolsActivePort'),
    join(home, '.config', 'microsoft-edge', 'DevToolsActivePort'),
  ];
}

export async function inspectLocalPortListener(port: number): Promise<CdpListenerIdentity> {
  if (process.platform === 'darwin') {
    const lsofOut = await execFileText('/usr/sbin/lsof', [
      '-nP',
      `-iTCP:${port}`,
      '-sTCP:LISTEN',
      '-F',
      'p',
    ]);
    const pidLine = lsofOut
      ?.split(/\r?\n/)
      .find((line) => line.startsWith('p') && /^p\d+$/.test(line));
    if (!pidLine) {
      return { browserVerified: false, processName: 'unknown', processPath: null, pid: null };
    }
    const pid = Number(pidLine.slice(1));
    const commOut = await execFileText('/bin/ps', ['-p', String(pid), '-o', 'comm=']);
    const processPath = commOut?.trim() || null;
    const processName = processPath ? processPath.split('/').pop() || processPath : 'unknown';
    const browserVerified = Boolean(
      processPath && TRUSTED_MACOS_BROWSER_PATTERNS.some((re) => re.test(processPath)),
    );
    return { browserVerified, processName, processPath, pid };
  }

  if (process.platform === 'win32') {
    const netstatOut = await execFileText('netstat', ['-ano', '-p', 'TCP']);
    let pid: number | null = null;
    if (netstatOut) {
      const portToken = `:${port}`;
      for (const line of netstatOut.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.includes('LISTENING')) continue;
        const cols = trimmed.split(/\s+/);
        if (cols.length >= 5 && cols[1]?.endsWith(portToken)) {
          const parsedPid = Number(cols[4]);
          if (Number.isInteger(parsedPid) && parsedPid > 0) {
            pid = parsedPid;
            break;
          }
        }
      }
    }
    if (!pid) {
      return { browserVerified: false, processName: 'unknown', processPath: null, pid: null };
    }
    const psOut = await execFileText('powershell', [
      '-NoProfile',
      '-Command',
      `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`,
    ]);
    const processPath = psOut?.trim() || null;
    const processName = processPath ? processPath.split('\\').pop() || processPath : 'unknown';
    const browserVerified = TRUSTED_WINDOWS_BROWSER_EXES.has(processName.toLowerCase());
    return { browserVerified, processName, processPath, pid };
  }

  return { browserVerified: false, processName: 'unknown', processPath: null, pid: null };
}

async function resolveHttpCdpToWs(httpUrl: URL, timeoutMs: number): Promise<string> {
  const versionUrl = new URL('/json/version', httpUrl.origin);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 5000));
  timer.unref?.();
  try {
    const res = await fetch(versionUrl.href, {
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw Object.assign(new Error(`CDP /json/version 返回状态 ${res.status}`), {
        code: 'CDP_UNAVAILABLE',
      });
    }
    const data = (await res.json()) as { webSocketDebuggerUrl?: unknown };
    if (typeof data.webSocketDebuggerUrl !== 'string' || !data.webSocketDebuggerUrl.trim()) {
      throw Object.assign(new Error('CDP /json/version 缺少 webSocketDebuggerUrl'), {
        code: 'CDP_UNAVAILABLE',
      });
    }
    const wsParsed = validateLoopbackCdpUrl(data.webSocketDebuggerUrl);
    if (wsParsed.protocol !== 'ws:') {
      throw Object.assign(new Error('webSocketDebuggerUrl 必须为 ws:// 协议'), {
        code: 'CDP_NON_LOOPBACK_FORBIDDEN',
      });
    }
    if (Number(wsParsed.port) !== Number(httpUrl.port)) {
      throw Object.assign(new Error('webSocketDebuggerUrl 端口与请求端点不一致'), {
        code: 'CDP_NON_LOOPBACK_FORBIDDEN',
      });
    }
    return wsParsed.href;
  } catch (err) {
    if ((err as { code?: string })?.code) throw err;
    throw Object.assign(new Error('无法连接本机 CDP HTTP 端点'), { code: 'CDP_UNAVAILABLE' });
  } finally {
    clearTimeout(timer);
  }
}

interface PendingCdpCommand {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

type CdpEventListener = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) => void;

export class CdpBrowserClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCdpCommand>();
  private eventListeners = new Set<CdpEventListener>();
  private lastUsedAtMs = Date.now();
  private closed = false;

  constructor(
    readonly wsUrl: string,
    readonly lockGeneration: number,
  ) {}

  isAlive(): boolean {
    return !this.closed && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getIdleMs(): number {
    return Date.now() - this.lastUsedAtMs;
  }

  async connect(timeoutMs: number, abortSignal?: AbortSignal): Promise<void> {
    if (this.isAlive()) return;
    validateLoopbackCdpUrl(this.wsUrl);
    await new Promise<void>((resolveConn, rejectConn) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl, {
        followRedirects: false,
        handshakeTimeout: Math.max(2000, timeoutMs),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        lookup: loopbackOnlyLookup as any,
      });

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        if (err) {
          try {
            ws.terminate();
          } catch {
            // Ignore
          }
          rejectConn(err);
        } else {
          this.ws = ws;
          this.lastUsedAtMs = Date.now();
          resolveConn();
        }
      };

      const onAbort = () =>
        finish(Object.assign(new Error('CDP 连接已取消'), { code: 'OPERATION_CANCELLED' }));
      abortSignal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(
        () => {
          finish(
            Object.assign(
              new Error(
                '连接 Chrome DevTools 超时；若 Chrome 弹出远程调试许可框请点击允许，或改用 --cdp-url',
              ),
              { code: 'CDP_PERMISSION_OR_CONNECT_TIMEOUT' },
            ),
          );
        },
        Math.max(2000, timeoutMs),
      );
      timer.unref?.();

      ws.once('open', () => finish());
      ws.once('error', (err) => {
        const msg = err?.message || 'CDP WebSocket 连接失败';
        finish(
          Object.assign(new Error(msg), {
            code: /ECONNREFUSED/i.test(msg) ? 'CDP_UNAVAILABLE' : 'CDP_CONNECT_FAILED',
          }),
        );
      });
      ws.on('message', (data) => {
        this.lastUsedAtMs = Date.now();
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(String(data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof parsed.id === 'number') {
          const entry = this.pending.get(parsed.id);
          if (entry) {
            this.pending.delete(parsed.id);
            clearTimeout(entry.timer);
            if (parsed.error && typeof parsed.error === 'object') {
              const e = parsed.error as { message?: string; code?: number };
              entry.reject(
                Object.assign(new Error(e.message || 'CDP command failed'), {
                  code: 'CDP_COMMAND_FAILED',
                }),
              );
            } else {
              entry.resolve((parsed.result as Record<string, unknown>) ?? {});
            }
          }
          return;
        }
        if (typeof parsed.method === 'string') {
          const params = (parsed.params as Record<string, unknown>) ?? {};
          const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined;
          for (const listener of this.eventListeners) {
            try {
              listener(parsed.method, params, sessionId);
            } catch {
              // Ignore listener errors
            }
          }
        }
      });
      ws.on('close', () => {
        this.closed = true;
        this.ws = null;
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(Object.assign(new Error('CDP 连接已关闭'), { code: 'CDP_DISCONNECTED' }));
          this.pending.delete(id);
        }
      });
    });
  }

  onEvent(listener: CdpEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 8000,
  ): Promise<Record<string, unknown>> {
    if (!this.isAlive() || !this.ws) {
      throw Object.assign(new Error('CDP 未连接'), { code: 'CDP_DISCONNECTED' });
    }
    this.lastUsedAtMs = Date.now();
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };

    return await new Promise<Record<string, unknown>>((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCmd(
          Object.assign(new Error(`CDP 命令超时: ${method}`), { code: 'CDP_COMMAND_TIMEOUT' }),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolveCmd, reject: rejectCmd, timer });
      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        rejectCmd(err instanceof Error ? err : new Error('CDP send failed'));
      }
    });
  }

  close(): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error('CDP 连接已关闭'), { code: 'CDP_DISCONNECTED' }));
      this.pending.delete(id);
    }
    this.eventListeners.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }
}

/**
 * In-page locator script (ZERO secrets passed!).
 * Recursively traverses top-level document and open ShadowRoots (never cross-origin iframes).
 */
const LOCATE_LOGIN_FIELDS_FN = `function(selectors) {
  if (window !== window.top) {
    return { error: 'NOT_TOP_LEVEL' };
  }
  function isVisible(el) {
    if (!el || el.disabled || el.readOnly) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width >= 10 && rect.height >= 10;
  }
  function collectInputs(root, acc) {
    if (!root || !root.querySelectorAll) return;
    const nodes = root.querySelectorAll('*');
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.tagName === 'INPUT') {
        acc.push(node);
      }
      if (node.shadowRoot) {
        collectInputs(node.shadowRoot, acc);
      }
    }
  }
  function queryDeepFirst(root, css) {
    if (!css) return null;
    try {
      const direct = root.querySelector(css);
      if (direct) return direct;
    } catch {
      return null;
    }
    const nodes = root.querySelectorAll('*');
    for (let i = 0; i < nodes.length; i++) {
      const sr = nodes[i].shadowRoot;
      if (sr) {
        const found = queryDeepFirst(sr, css);
        if (found) return found;
      }
    }
    return null;
  }

  const allInputs = [];
  collectInputs(document, allInputs);
  const visibleInputs = allInputs.filter(isVisible);

  let passwordInput = selectors.password ? queryDeepFirst(document, selectors.password) : null;
  if (passwordInput && (!isVisible(passwordInput) || passwordInput.tagName !== 'INPUT')) {
    passwordInput = null;
  }
  if (!passwordInput) {
    passwordInput = visibleInputs.find((el) => (el.type || '').toLowerCase() === 'password') || null;
  }

  let usernameInput = selectors.username ? queryDeepFirst(document, selectors.username) : null;
  if (usernameInput && (!isVisible(usernameInput) || usernameInput.tagName !== 'INPUT')) {
    usernameInput = null;
  }
  if (!usernameInput) {
    const scopeInputs = (passwordInput && passwordInput.form)
      ? visibleInputs.filter((el) => el.form === passwordInput.form)
      : visibleInputs;
    usernameInput =
      scopeInputs.find((el) => {
        if (el === passwordInput) return false;
        const t = (el.type || 'text').toLowerCase();
        if (!['text', 'email', 'tel'].includes(t)) return false;
        const ac = (el.autocomplete || '').toLowerCase();
        const hint = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
        return ac.includes('username') || ac.includes('email') || /(user|email|account|login|phone|mobile|账号|帐号|邮箱|用户名|手机)/.test(hint);
      }) ||
      scopeInputs.find((el) => {
        if (el === passwordInput) return false;
        const t = (el.type || 'text').toLowerCase();
        const ml = el.maxLength;
        return ['text', 'email'].includes(t) && ml !== 1;
      }) ||
      null;
  }

  let totpInput = selectors.totp ? queryDeepFirst(document, selectors.totp) : null;
  if (totpInput && (!isVisible(totpInput) || totpInput.tagName !== 'INPUT')) {
    totpInput = null;
  }
  let otpGroup = [];
  if (!totpInput) {
    // Detect 6-box maxlength="1" OTP grid
    const singleCharBoxes = visibleInputs.filter((el) => {
      if (el === passwordInput || el === usernameInput) return false;
      const t = (el.type || 'text').toLowerCase();
      return ['text', 'tel', 'number', 'password'].includes(t) && el.maxLength === 1;
    });
    if (singleCharBoxes.length === 6) {
      otpGroup = singleCharBoxes;
    } else {
      totpInput = visibleInputs.find((el) => {
        if (el === passwordInput || el === usernameInput) return false;
        const ac = (el.autocomplete || '').toLowerCase();
        const hint = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
        return ac === 'one-time-code' || /(totp|otp|2fa|mfa|auth.*code|verify.*code|验证码|动态码)/.test(hint);
      }) || null;
    }
  }

  let submitButton = selectors.submit ? queryDeepFirst(document, selectors.submit) : null;
  if (!submitButton) {
    const form = (passwordInput && passwordInput.form) || (usernameInput && usernameInput.form) || (totpInput && totpInput.form) || null;
    const scope = form || document;
    submitButton =
      scope.querySelector('button[type="submit"], input[type="submit"]') ||
      Array.from(scope.querySelectorAll('button')).find((b) => isVisible(b) && /(登录|登入|提交|sign in|log in|login|submit|continue|下一步|验证)/i.test((b.textContent || '').trim())) ||
      null;
  }

  // Detect cross-origin iframe when no top-level login inputs exist
  let hasCrossOriginIframe = false;
  if (!passwordInput && !usernameInput && !totpInput && otpGroup.length === 0) {
    const iframes = document.querySelectorAll('iframe');
    for (let i = 0; i < iframes.length; i++) {
      const fr = iframes[i];
      if (!isVisible(fr)) continue;
      try {
        const src = fr.getAttribute('src') || '';
        if (src && new URL(src, window.location.href).origin !== window.location.origin) {
          hasCrossOriginIframe = true;
          break;
        }
      } catch {
        // Ignore
      }
    }
  }

  return {
    href: window.location.href,
    origin: window.location.origin,
    title: document.title || '',
    visibilityState: document.visibilityState,
    hasCrossOriginIframe,
    usernameEl: usernameInput,
    passwordEl: passwordInput,
    totpEl: totpInput,
    otpGroup,
    submitEl: submitButton,
  };
}`;

/**
 * Atomic node-bound value injection function executed via Runtime.callFunctionOn.
 * Re-verifies top-level window, exact href, element connectivity, writability, and password input type
 * inside the SAME synchronous JS turn before assigning value. Never reads back or returns the value.
 */
const ATOMIC_FILL_ELEMENT_FN = `function(fieldValue, expectedHref, fieldKind) {
  if (window !== window.top) {
    return { ok: false, errorCode: 'NOT_TOP_LEVEL' };
  }
  if (window.location.href !== expectedHref) {
    return { ok: false, errorCode: 'NAVIGATION_ABORTED' };
  }
  if (!this || !this.isConnected || this.tagName !== 'INPUT') {
    return { ok: false, errorCode: 'ELEMENT_DETACHED' };
  }
  if (this.disabled || this.readOnly) {
    return { ok: false, errorCode: 'ELEMENT_NOT_EDITABLE' };
  }
  const style = window.getComputedStyle(this);
  if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return { ok: false, errorCode: 'ELEMENT_NOT_VISIBLE' };
  }
  if (fieldKind === 'password' && (this.type || '').toLowerCase() !== 'password') {
    return { ok: false, errorCode: 'NOT_PASSWORD_INPUT' };
  }
  this.focus();
  if (document.activeElement && document.activeElement.tagName === 'IFRAME') {
    return { ok: false, errorCode: 'IFRAME_FOCUS_HIJACKED' };
  }
  const tracker = this._valueTracker;
  if (tracker && typeof tracker.setValue === 'function') {
    tracker.setValue(this.value === fieldValue ? '' : this.value);
  }
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(this, fieldValue);
  } else {
    this.value = fieldValue;
  }
  try {
    this.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: null, inputType: 'insertReplacementText' }));
  } catch {
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }
  this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  return { ok: true };
}`;

const ATOMIC_CLICK_SUBMIT_FN = `function(expectedHref) {
  if (window !== window.top) {
    return { ok: false, errorCode: 'NOT_TOP_LEVEL' };
  }
  if (window.location.href !== expectedHref) {
    return { ok: false, errorCode: 'NAVIGATION_ABORTED' };
  }
  if (!this || !this.isConnected || this.disabled) {
    return { ok: false, errorCode: 'SUBMIT_UNAVAILABLE' };
  }
  this.click();
  return { ok: true };
}`;

const IDLE_POOL_TTL_MS = 5 * 60 * 1000;

export class VaultCdpBridge {
  private pool = new Map<string, CdpBrowserClient>();

  closeAll(): void {
    for (const client of this.pool.values()) {
      client.close();
    }
    this.pool.clear();
  }

  private pruneStale(currentLockGen: number): void {
    for (const [key, client] of this.pool.entries()) {
      if (
        !client.isAlive() ||
        client.lockGeneration !== currentLockGen ||
        client.getIdleMs() > IDLE_POOL_TTL_MS
      ) {
        client.close();
        this.pool.delete(key);
      }
    }
  }

  private async getOrConnectClient(
    wsUrl: string,
    lockGeneration: number,
    timeoutMs: number,
    abortSignal?: AbortSignal,
  ): Promise<CdpBrowserClient> {
    this.pruneStale(lockGeneration);
    const key = `${lockGeneration}|${wsUrl}`;
    const existing = this.pool.get(key);
    if (existing && existing.isAlive()) {
      return existing;
    }
    if (existing) {
      existing.close();
      this.pool.delete(key);
    }
    const client = new CdpBrowserClient(wsUrl, lockGeneration);
    await client.connect(timeoutMs, abortSignal);
    this.pool.set(key, client);
    return client;
  }

  async resolveEndpoint(params: {
    cdpUrl?: string | undefined;
    userDataDir?: string | undefined;
    timeoutMs: number;
    lockGeneration: number;
    abortSignal?: AbortSignal;
  }): Promise<{ endpoint: CdpEndpointResolution; client: CdpBrowserClient }> {
    // 1. Explicit --cdp-url: NEVER fall back silently to any other endpoint
    if (params.cdpUrl) {
      const parsed = validateLoopbackCdpUrl(params.cdpUrl);
      const port = Number(parsed.port);
      const wsUrl =
        parsed.protocol === 'http:'
          ? await resolveHttpCdpToWs(parsed, params.timeoutMs)
          : parsed.href;
      const listener = await inspectLocalPortListener(port);
      const client = await this.getOrConnectClient(
        wsUrl,
        params.lockGeneration,
        params.timeoutMs,
        params.abortSignal,
      );
      return {
        endpoint: {
          wsUrl,
          browserInstanceKey: `explicit:${port}:${listener.pid ?? 'unknown'}`,
          port,
          source: 'explicit',
          listener,
        },
        client,
      };
    }

    // 2. Explicit --user-data-dir: NEVER fall back to other browser dirs or :9222
    if (params.userDataDir) {
      const filePath = join(params.userDataDir, 'DevToolsActivePort');
      const parsed = readVerifiedDevToolsActivePortFile(filePath);
      if (!parsed.ok) {
        throw Object.assign(
          new Error(`无法读取指定目录的 DevToolsActivePort: ${parsed.errorCode}`),
          { code: parsed.errorCode === 'ENOENT' ? 'CDP_UNAVAILABLE' : parsed.errorCode },
        );
      }
      const wsUrl = `ws://127.0.0.1:${parsed.port}${parsed.wsPath}`;
      const listener = await inspectLocalPortListener(parsed.port);
      const client = await this.getOrConnectClient(
        wsUrl,
        params.lockGeneration,
        params.timeoutMs,
        params.abortSignal,
      );
      return {
        endpoint: {
          wsUrl,
          browserInstanceKey: `udd:${parsed.port}:${listener.pid ?? 'unknown'}`,
          port: parsed.port,
          source: 'user-data-dir',
          listener,
        },
        client,
      };
    }

    // 3. Auto-discover standard browser DevToolsActivePort files
    let sawPermissionDenied = false;
    for (const filePath of getStandardDevToolsActivePortPaths()) {
      if (!existsSync(filePath)) continue;
      const parsed = readVerifiedDevToolsActivePortFile(filePath);
      if (!parsed.ok) {
        if (parsed.errorCode === 'CDP_DEVTOOLS_PORT_PERMISSION_DENIED') {
          sawPermissionDenied = true;
        }
        continue;
      }
      const wsUrl = `ws://127.0.0.1:${parsed.port}${parsed.wsPath}`;
      try {
        const listener = await inspectLocalPortListener(parsed.port);
        const client = await this.getOrConnectClient(
          wsUrl,
          params.lockGeneration,
          params.timeoutMs,
          params.abortSignal,
        );
        return {
          endpoint: {
            wsUrl,
            browserInstanceKey: `auto:${parsed.port}:${listener.pid ?? 'unknown'}`,
            port: parsed.port,
            source: 'auto-devtools-port',
            listener,
          },
          client,
        };
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'CDP_PERMISSION_OR_CONNECT_TIMEOUT' || code === 'OPERATION_CANCELLED') {
          throw err;
        }
        // Stale DevToolsActivePort (ECONNREFUSED): try next browser candidate
      }
    }

    // 4. Fallback probe http://127.0.0.1:9222/json/version
    try {
      const parsed9222 = validateLoopbackCdpUrl('http://127.0.0.1:9222');
      const wsUrl = await resolveHttpCdpToWs(parsed9222, Math.min(params.timeoutMs, 2500));
      const listener = await inspectLocalPortListener(9222);
      const client = await this.getOrConnectClient(
        wsUrl,
        params.lockGeneration,
        params.timeoutMs,
        params.abortSignal,
      );
      return {
        endpoint: {
          wsUrl,
          browserInstanceKey: `fallback9222:9222:${listener.pid ?? 'unknown'}`,
          port: 9222,
          source: 'fallback-9222',
          listener,
        },
        client,
      };
    } catch {
      if (sawPermissionDenied) {
        throw Object.assign(
          new Error(
            '读取 Chrome DevToolsActivePort 被 macOS 权限拦截；请在系统设置授予访问权限或显式传入 --cdp-url',
          ),
          { code: 'CDP_DEVTOOLS_PORT_PERMISSION_DENIED' },
        );
      }
      throw Object.assign(
        new Error(
          '未检测到可用的本机 Chrome DevTools (CDP) 端口；请开启 Chrome 远程调试或传入 --cdp-url',
        ),
        { code: 'CDP_UNAVAILABLE' },
      );
    }
  }

  async prepareFillTarget(params: {
    item: VaultItemRecord;
    cdpUrl?: string | undefined;
    userDataDir?: string | undefined;
    tabId?: string | undefined;
    tabUrlContains?: string | undefined;
    fields?: readonly FillWebFieldKind[] | 'auto' | undefined;
    selectors?:
      | {
          username?: string | undefined;
          password?: string | undefined;
          totp?: string | undefined;
          submit?: string | undefined;
        }
      | undefined;
    allowRecommendedDomain?: boolean | undefined;
    submit?: boolean | undefined;
    timeoutMs: number;
    lockGeneration: number;
    abortSignal: AbortSignal;
  }): Promise<PreparedCdpFill> {
    const { endpoint, client } = await this.resolveEndpoint({
      cdpUrl: params.cdpUrl,
      userDataDir: params.userDataDir,
      timeoutMs: params.timeoutMs,
      lockGeneration: params.lockGeneration,
      abortSignal: params.abortSignal,
    });

    const isPageWs = /\/devtools\/page\//.test(endpoint.wsUrl);
    let targetId: string;
    let sessionId = '';

    if (!isPageWs) {
      const targetsRes = await client.send('Target.getTargets');
      const allInfos = Array.isArray(targetsRes.targetInfos)
        ? (targetsRes.targetInfos as Array<{
            targetId: string;
            type: string;
            url: string;
            title: string;
          }>)
        : [];
      const pages = allInfos.filter((t) => t.type === 'page' && /^https?:\/\//i.test(t.url || ''));

      let candidates: typeof pages;
      if (params.tabId) {
        candidates = pages.filter((t) => t.targetId === params.tabId);
        if (candidates.length === 0) {
          throw Object.assign(new Error(`未找到指定标签页: ${params.tabId}`), {
            code: 'CDP_TAB_NOT_FOUND',
          });
        }
      } else if (params.tabUrlContains) {
        const needle = params.tabUrlContains.toLowerCase();
        candidates = pages.filter((t) => (t.url || '').toLowerCase().includes(needle));
      } else {
        candidates = pages.filter((t) => {
          const matched = matchVaultItemsForOrigin([params.item], t.url);
          if (!matched) return false;
          if (matched.exactMatches.length > 0) return true;
          return Boolean(params.allowRecommendedDomain && matched.recommendedMatches.length > 0);
        });
      }

      if (candidates.length === 0) {
        throw Object.assign(
          new Error('未找到与该密码条目 URL 匹配的浏览器标签页（可传入 --tab-id 或 --tab-url）'),
          {
            code: 'ORIGIN_MISMATCH',
            availableTabs: pages.slice(0, 10).map((p) => {
              let origin: string;
              try {
                origin = new URL(p.url).origin;
              } catch {
                origin = '';
              }
              return { tabId: p.targetId, title: p.title, origin };
            }),
          },
        );
      }

      if (candidates.length > 1) {
        // Never blindly guess when multiple tabs match; return sanitized list so caller passes --tab-id
        throw Object.assign(new Error('匹配到多个浏览器标签页，请显式传入 --tab-id 指定目标页'), {
          code: 'AMBIGUOUS_CDP_TAB',
          tabs: candidates.slice(0, 10).map((p) => {
            let origin: string;
            try {
              origin = new URL(p.url).origin;
            } catch {
              origin = '';
            }
            return { tabId: p.targetId, title: p.title, origin };
          }),
        });
      }

      targetId = candidates[0]!.targetId;
      const attachRes = await client.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      sessionId = String(attachRes.sessionId ?? '');
      if (!sessionId) {
        throw Object.assign(new Error('无法附着到目标标签页'), { code: 'CDP_ATTACH_FAILED' });
      }
    } else {
      targetId = endpoint.wsUrl.split('/').pop() || 'page';
    }

    const navigatedRef: { navigated: boolean; reason?: string } = { navigated: false };
    const createdObjectIds: string[] = [];
    const removeListener = client.onEvent((method, evParams, evSessionId) => {
      if (sessionId && evSessionId !== sessionId) return;
      if (method === 'Page.frameNavigated') {
        const frame = evParams.frame as { parentId?: string } | undefined;
        if (frame && !frame.parentId) {
          navigatedRef.navigated = true;
          navigatedRef.reason = 'top_frame_navigated';
        }
      } else if (method === 'Page.frameRequestedNavigation') {
        navigatedRef.navigated = true;
        navigatedRef.reason = 'navigation_requested';
      } else if (method === 'Target.detachedFromTarget') {
        navigatedRef.navigated = true;
        navigatedRef.reason = 'target_detached';
      }
    });

    const cleanup = async () => {
      removeListener();
      for (const oid of createdObjectIds) {
        await client
          .send('Runtime.releaseObject', { objectId: oid }, sessionId || undefined)
          .catch(() => {});
      }
      if (sessionId) {
        await client.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
    };

    try {
      await client.send('Page.enable', {}, sessionId || undefined);
      await client.send('Runtime.enable', {}, sessionId || undefined);

      const requestedFields: FillWebFieldKind[] =
        !params.fields || params.fields === 'auto'
          ? ([
              'username',
              'password',
              ...(params.item.totpSecret ? (['totp'] as const) : []),
            ] as FillWebFieldKind[])
          : [...params.fields];

      // Poll briefly (up to 2s) for SPA render transitions while verifying zero navigation drift
      const pollDeadline = Date.now() + Math.min(2000, params.timeoutMs);
      let realHref = '';
      let realOrigin = '';
      let pageTitle = '';
      let hasCrossOriginIframe = false;
      let located: PreparedCdpFill['located'] = {};

      while (true) {
        if (params.abortSignal.aborted) {
          throw Object.assign(new Error('操作已取消'), { code: 'OPERATION_CANCELLED' });
        }
        if (navigatedRef.navigated) {
          throw Object.assign(new Error('页面在定位表单期间发生跳转，已中止'), {
            code: 'NAVIGATION_ABORTED',
          });
        }

        const evalRes = await client.send(
          'Runtime.evaluate',
          {
            expression: `(${LOCATE_LOGIN_FIELDS_FN})(${JSON.stringify({
              username: params.selectors?.username ?? null,
              password: params.selectors?.password ?? null,
              totp: params.selectors?.totp ?? null,
              submit: params.selectors?.submit ?? null,
            })})`,
            returnByValue: false,
            silent: true,
            includeCommandLineAPI: false,
          },
          sessionId || undefined,
        );

        const remoteObj = evalRes.result as { objectId?: string } | undefined;
        if (!remoteObj?.objectId) {
          throw Object.assign(new Error('页面表单定位失败'), { code: 'LOGIN_FORM_NOT_FOUND' });
        }
        const wrapperOid = remoteObj.objectId;
        createdObjectIds.push(wrapperOid);

        const propsRes = await client.send(
          'Runtime.getProperties',
          { objectId: wrapperOid, ownProperties: true },
          sessionId || undefined,
        );
        const props = Array.isArray(propsRes.result)
          ? (propsRes.result as Array<{
              name: string;
              value?: { type?: string; value?: unknown; objectId?: string };
            }>)
          : [];
        const propMap = new Map(props.map((p) => [p.name, p.value]));

        if (propMap.get('error')?.value === 'NOT_TOP_LEVEL') {
          throw Object.assign(new Error('拒绝向非顶层文档执行填表'), { code: 'NOT_TOP_LEVEL' });
        }
        realHref = String(propMap.get('href')?.value ?? '');
        realOrigin = String(propMap.get('origin')?.value ?? '');
        pageTitle = String(propMap.get('title')?.value ?? '');
        hasCrossOriginIframe = Boolean(propMap.get('hasCrossOriginIframe')?.value);

        const nextLocated: PreparedCdpFill['located'] = {};
        const uOid = propMap.get('usernameEl')?.objectId;
        const pOid = propMap.get('passwordEl')?.objectId;
        const tOid = propMap.get('totpEl')?.objectId;
        const sOid = propMap.get('submitEl')?.objectId;
        if (uOid) {
          nextLocated.usernameObjectId = uOid;
          createdObjectIds.push(uOid);
        }
        if (pOid) {
          nextLocated.passwordObjectId = pOid;
          createdObjectIds.push(pOid);
        }
        if (tOid) {
          nextLocated.totpObjectId = tOid;
          createdObjectIds.push(tOid);
        }
        if (sOid) {
          nextLocated.submitObjectId = sOid;
          createdObjectIds.push(sOid);
        }

        const otpArrOid = propMap.get('otpGroup')?.objectId;
        if (otpArrOid) {
          createdObjectIds.push(otpArrOid);
          const otpPropsRes = await client.send(
            'Runtime.getProperties',
            { objectId: otpArrOid, ownProperties: true },
            sessionId || undefined,
          );
          const otpProps = Array.isArray(otpPropsRes.result)
            ? (otpPropsRes.result as Array<{ name: string; value?: { objectId?: string } }>)
            : [];
          const boxOids = otpProps
            .filter((p) => /^\d+$/.test(p.name) && p.value?.objectId)
            .sort((a, b) => Number(a.name) - Number(b.name))
            .map((p) => p.value!.objectId!);
          if (boxOids.length === 6) {
            nextLocated.otpGroupObjectIds = boxOids;
            createdObjectIds.push(...boxOids);
          }
        }

        located = nextLocated;
        const foundAny = Boolean(
          (requestedFields.includes('username') && located.usernameObjectId) ||
          (requestedFields.includes('password') && located.passwordObjectId) ||
          (requestedFields.includes('totp') &&
            (located.totpObjectId || (located.otpGroupObjectIds?.length ?? 0) === 6)),
        );
        if (foundAny || Date.now() >= pollDeadline) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      // Strict full-URL verification against item.urls (preserves exact & starts-with path rules!)
      const matched = matchVaultItemsForOrigin([params.item], realHref);
      if (!matched) {
        throw Object.assign(new Error(`当前页面协议或地址不受支持: ${realOrigin}`), {
          code: 'UNSAFE_ORIGIN',
        });
      }
      let matchKind: 'exact' | 'recommended' | null = null;
      if (matched.exactMatches.some((i) => i.id === params.item.id)) {
        matchKind = 'exact';
      } else if (
        params.allowRecommendedDomain &&
        matched.recommendedMatches.some((i) => i.id === params.item.id)
      ) {
        matchKind = 'recommended';
      }
      if (!matchKind) {
        const isRec = matched.recommendedMatches.some((i) => i.id === params.item.id);
        throw Object.assign(
          new Error(
            isRec
              ? `当前页面 ${realOrigin} 仅为同主域推荐匹配，如需跨子域填充请显式传入 --allow-recommended-domain`
              : `当前页面 ${realOrigin} 与该条目的 URL 规则不匹配，已拒绝填充`,
          ),
          {
            code: 'ORIGIN_MISMATCH',
            actualOrigin: realOrigin,
            recommendedMatchAvailable: isRec,
          },
        );
      }

      const skippedFields: FillWebFieldKind[] = [];
      for (const f of requestedFields) {
        if (f === 'username' && !located.usernameObjectId) skippedFields.push('username');
        if (f === 'password' && !located.passwordObjectId) skippedFields.push('password');
        if (
          f === 'totp' &&
          !located.totpObjectId &&
          (located.otpGroupObjectIds?.length ?? 0) !== 6
        ) {
          skippedFields.push('totp');
        }
      }

      if (skippedFields.length === requestedFields.length) {
        throw Object.assign(
          new Error(
            hasCrossOriginIframe
              ? '当前页未找到顶层登录表单，检测到跨源登录 iframe（为防点击劫持不自动穿透跨源 iframe）'
              : '当前页面未找到可见且可编辑的目标登录输入框',
          ),
          { code: hasCrossOriginIframe ? 'CROSS_ORIGIN_LOGIN_IFRAME' : 'LOGIN_FORM_NOT_FOUND' },
        );
      }

      return {
        endpoint,
        targetId,
        sessionId,
        realHref,
        realOrigin,
        pageTitle,
        matchKind,
        requestedFields,
        located,
        skippedFields,
        submitRequested: Boolean(params.submit),
        navigatedRef,
        cleanup,
        client,
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  async commitPreparedFill(params: {
    prepared: PreparedCdpFill;
    itemId: string;
    title: string;
    username: string;
    /**
     * Called right before EVERY field write and before optional submit.
     * Must synchronously verify abortSignal, vault lockGeneration, policyVersion, and item version.
     */
    assertStillValidAndReadField: (
      field: FillWebFieldKind,
    ) => Promise<{ value: string; totpRemainingSeconds?: number } | null>;
    assertStillValidBeforeSubmit: () => void;
  }): Promise<FillWebCommitResult> {
    const { prepared } = params;
    const filledFields: FillWebFieldKind[] = [];
    const skippedFields = [...prepared.skippedFields];
    let totpRemainingSeconds: number | undefined;
    let submitted = false;

    const failPartial = (errorCode: string, message: string): FillWebCommitResult => ({
      ok: false,
      partial: filledFields.length > 0,
      errorCode,
      message,
      itemId: params.itemId,
      title: params.title,
      username: params.username,
      origin: prepared.realOrigin,
      tabId: prepared.targetId,
      filledFields,
      skippedFields,
      submitted,
      ...(totpRemainingSeconds !== undefined ? { totpRemainingSeconds } : {}),
    });

    try {
      for (const field of prepared.requestedFields) {
        if (skippedFields.includes(field)) continue;
        if (prepared.navigatedRef.navigated) {
          return failPartial('NAVIGATION_ABORTED', '填表期间页面发生跳转，已立即中止');
        }

        const resolved = await params.assertStillValidAndReadField(field);
        if (prepared.navigatedRef.navigated) {
          return failPartial('NAVIGATION_ABORTED', '等待期间页面发生跳转，已立即中止');
        }
        if (!resolved || !resolved.value) {
          skippedFields.push(field);
          continue;
        }
        if (resolved.totpRemainingSeconds !== undefined) {
          totpRemainingSeconds = resolved.totpRemainingSeconds;
        }

        if (field === 'totp' && prepared.located.otpGroupObjectIds?.length === 6) {
          const digits = resolved.value.replace(/\s+/g, '');
          if (digits.length !== 6) {
            return failPartial('TOTP_LENGTH_MISMATCH', '6 格验证码输入框仅支持 6 位动态码');
          }
          for (let i = 0; i < 6; i++) {
            const boxOid = prepared.located.otpGroupObjectIds[i]!;
            const res = await prepared.client.send(
              'Runtime.callFunctionOn',
              {
                objectId: boxOid,
                functionDeclaration: ATOMIC_FILL_ELEMENT_FN,
                arguments: [{ value: digits[i]! }, { value: prepared.realHref }, { value: 'totp' }],
                returnByValue: true,
                silent: true,
              },
              prepared.sessionId || undefined,
            );
            const val = (res.result as { value?: { ok?: boolean; errorCode?: string } })?.value;
            if (!val?.ok) {
              return failPartial(
                val?.errorCode || 'CDP_FILL_FAILED',
                '动态验证码格写入失败，已停止',
              );
            }
          }
          filledFields.push('totp');
          continue;
        }

        const objectId =
          field === 'username'
            ? prepared.located.usernameObjectId
            : field === 'password'
              ? prepared.located.passwordObjectId
              : prepared.located.totpObjectId;
        if (!objectId) {
          skippedFields.push(field);
          continue;
        }

        const callRes = await prepared.client.send(
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration: ATOMIC_FILL_ELEMENT_FN,
            arguments: [{ value: resolved.value }, { value: prepared.realHref }, { value: field }],
            returnByValue: true,
            silent: true,
          },
          prepared.sessionId || undefined,
        );
        const resultVal = (callRes.result as { value?: { ok?: boolean; errorCode?: string } })
          ?.value;
        if (!resultVal?.ok) {
          return failPartial(
            resultVal?.errorCode || 'CDP_FILL_FAILED',
            `字段 ${field} 写入前复核失败 (${resultVal?.errorCode || 'UNKNOWN'})，已停止后续字段`,
          );
        }
        filledFields.push(field);
      }

      if (prepared.submitRequested && filledFields.length > 0 && prepared.located.submitObjectId) {
        if (prepared.navigatedRef.navigated) {
          return failPartial('NAVIGATION_ABORTED', '提交前页面发生跳转，已取消提交');
        }
        params.assertStillValidBeforeSubmit();
        const subRes = await prepared.client.send(
          'Runtime.callFunctionOn',
          {
            objectId: prepared.located.submitObjectId,
            functionDeclaration: ATOMIC_CLICK_SUBMIT_FN,
            arguments: [{ value: prepared.realHref }],
            returnByValue: true,
            silent: true,
          },
          prepared.sessionId || undefined,
        );
        const subVal = (subRes.result as { value?: { ok?: boolean; errorCode?: string } })?.value;
        if (!subVal?.ok) {
          return failPartial(
            subVal?.errorCode || 'SUBMIT_FAILED',
            '表单已填充，但提交按钮复核失败，未执行提交',
          );
        }
        submitted = true;
      }

      return {
        ok: true,
        itemId: params.itemId,
        title: params.title,
        username: params.username,
        origin: prepared.realOrigin,
        tabId: prepared.targetId,
        filledFields,
        skippedFields,
        submitted,
        ...(totpRemainingSeconds !== undefined ? { totpRemainingSeconds } : {}),
      };
    } catch (err) {
      const e = err as { code?: string; message?: string };
      return failPartial(e.code || 'CDP_FILL_FAILED', e.message || '浏览器填充中止');
    } finally {
      await prepared.cleanup();
    }
  }
}
