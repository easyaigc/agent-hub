import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';

const REDACTED_MARKER = Buffer.from('[REDACTED:VAULT_SECRET]', 'utf8');

/**
 * High-risk environment variables that could hijack execution of a trusted binary
 * (dynamic linker preload, interpreter startup hooks, git/ssh askpass, TLS key logging)
 * or leak Electron main-process internals into spawned child processes.
 */
const BLOCKED_ENV_EXACT = new Set([
  'NODE_OPTIONS',
  'NODE_REPL_EXTERNAL_MODULE',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'DOTNET_STARTUP_HOOKS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSLKEYLOGFILE',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ELECTRON_ENABLE_LOGGING',
  'CHROME_CRASHPAD_PIPE_NAME',
  'GOOGLE_API_KEY',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
]);

const BLOCKED_ENV_PREFIXES = ['DYLD_', 'LD_', 'ELECTRON_', 'CHROME_'];

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

export interface SecretVariantInput {
  value: string;
  username?: string | undefined;
}

/**
 * Build exact byte variants for streaming Buffer-level redaction.
 * Excludes non-secret usernames and avoids short/noisy Base64 fragments for secrets < 6 bytes.
 */
export function buildSecretRedactionVariants(secrets: readonly SecretVariantInput[]): Buffer[] {
  const unique = new Map<string, Buffer>();
  const addStr = (s: string) => {
    if (!s || s.length === 0) return;
    const buf = Buffer.from(s, 'utf8');
    if (buf.length === 0) return;
    const key = buf.toString('hex');
    if (!unique.has(key)) unique.set(key, buf);
  };

  for (const entry of secrets) {
    const raw = entry.value;
    if (!raw || raw.length === 0) continue;
    const rawBuf = Buffer.from(raw, 'utf8');

    // 1. Exact UTF-8 bytes
    addStr(raw);

    // 2. JSON string escaped form
    const jsonEscaped = JSON.stringify(raw).slice(1, -1);
    if (jsonEscaped && jsonEscaped !== raw) {
      addStr(jsonEscaped);
    }

    // 3. URL-encoded & application/x-www-form-urlencoded (+ for space)
    try {
      const uriEncoded = encodeURIComponent(raw);
      if (uriEncoded !== raw) addStr(uriEncoded);
      const formEncoded = new URLSearchParams({ v: raw }).toString().slice(2);
      if (formEncoded !== raw && formEncoded !== uriEncoded) addStr(formEncoded);
    } catch {
      // Ignore malformed lone surrogates
    }

    // 4. For secrets >= 6 bytes, add all 3 Base64 byte-alignment phases + Basic Auth user:pass Base64
    if (rawBuf.length >= 6) {
      const b64Phase0 = rawBuf.toString('base64').replace(/=+$/, '');
      if (b64Phase0.length >= 6) addStr(b64Phase0);

      // Phase 1: secret preceded by 1 arbitrary byte (e.g. "ab:" -> len % 3 === 1)
      // First 2 chars depend on prefix byte; interior chars are deterministic regardless of prefix byte.
      const p1 = Buffer.concat([Buffer.from([0x00]), rawBuf])
        .toString('base64')
        .replace(/=+$/, '');
      const p1Interior = p1.slice(2, p1.length - (rawBuf.length % 3 === 2 ? 0 : 1));
      if (p1Interior.length >= 6) addStr(p1Interior);

      // Phase 2: secret preceded by 2 arbitrary bytes (e.g. "a:" -> len % 3 === 2)
      const p2 = Buffer.concat([Buffer.from([0x00, 0x00]), rawBuf])
        .toString('base64')
        .replace(/=+$/, '');
      const p2Interior = p2.slice(3, p2.length - (rawBuf.length % 3 === 1 ? 0 : 1));
      if (p2Interior.length >= 6) addStr(p2Interior);

      if (entry.username) {
        const basicPair = Buffer.from(`${entry.username}:${raw}`, 'utf8').toString('base64');
        addStr(basicPair);
      }
    }
  }

  // Sort longest-first so longer/overlapping variants match before shorter sub-variants
  return [...unique.values()].sort((a, b) => b.length - a.length);
}

/**
 * Pure Buffer-level streaming redactor.
 * - Never decodes partial UTF-8 chunks (zero U+FFFD corruption across chunk boundaries).
 * - Holds at most (maxVariantBytes - 1) trailing bytes until next chunk or flush so cross-chunk secrets are always caught.
 */
export class SecretRedactingTransform extends Transform {
  private readonly variants: readonly Buffer[];
  private readonly maxVariantLen: number;
  private pending: Buffer = Buffer.alloc(0);

  constructor(secrets: readonly SecretVariantInput[]) {
    super();
    this.variants = buildSecretRedactionVariants(secrets);
    this.maxVariantLen = this.variants.reduce((m, v) => Math.max(m, v.length), 0);
  }

  private findEarliestMatch(buf: Buffer): { index: number; length: number } | null {
    let bestIndex = -1;
    let bestLength = 0;
    for (const variant of this.variants) {
      const idx = buf.indexOf(variant);
      if (idx === -1) continue;
      if (
        bestIndex === -1 ||
        idx < bestIndex ||
        (idx === bestIndex && variant.length > bestLength)
      ) {
        bestIndex = idx;
        bestLength = variant.length;
      }
    }
    return bestIndex === -1 ? null : { index: bestIndex, length: bestLength };
  }

  private drain(finalFlush: boolean): void {
    if (this.variants.length === 0 || this.maxVariantLen === 0) {
      if (this.pending.length > 0) {
        this.push(this.pending);
        this.pending = Buffer.alloc(0);
      }
      return;
    }

    const outParts: Buffer[] = [];
    let working = this.pending;

    while (working.length > 0) {
      const match = this.findEarliestMatch(working);
      if (match) {
        if (match.index > 0) {
          outParts.push(working.subarray(0, match.index));
        }
        outParts.push(REDACTED_MARKER);
        working = working.subarray(match.index + match.length);
        continue;
      }

      if (finalFlush) {
        outParts.push(working);
        working = Buffer.alloc(0);
      } else {
        const keepLen = Math.min(working.length, this.maxVariantLen - 1);
        const safeLen = working.length - keepLen;
        if (safeLen > 0) {
          outParts.push(working.subarray(0, safeLen));
          working = Buffer.from(working.subarray(safeLen));
        }
      }
      break;
    }

    this.pending = working;
    if (outParts.length > 0) {
      this.push(Buffer.concat(outParts));
    }
  }

  override _transform(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    cb: TransformCallback,
  ): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    if (buf.length > 0) {
      this.pending = this.pending.length > 0 ? Buffer.concat([this.pending, buf]) : buf;
      this.drain(false);
    }
    cb();
  }

  override _flush(cb: TransformCallback): void {
    this.drain(true);
    cb();
  }
}

export function sanitizeCallerEnv(rawEnv?: Record<string, string> | null): {
  env: Record<string, string>;
  activeProxies: Record<string, string>;
  strippedKeys: string[];
} {
  const env: Record<string, string> = {};
  const activeProxies: Record<string, string> = {};
  const strippedKeys: string[] = [];

  if (!rawEnv || typeof rawEnv !== 'object') {
    return { env, activeProxies, strippedKeys };
  }

  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof key !== 'string' || typeof value !== 'string') continue;
    if (key.length === 0 || key.includes('\0') || key.includes('=')) continue;
    const upper = key.toUpperCase();
    if (
      BLOCKED_ENV_EXACT.has(upper) ||
      BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
    ) {
      strippedKeys.push(key);
      continue;
    }
    // Cap any single non-secret caller env value to 8 KiB
    if (Buffer.byteLength(value, 'utf8') > 8192) {
      continue;
    }
    env[key] = value;
    if (PROXY_ENV_KEYS.includes(key) && value.trim().length > 0) {
      activeProxies[key] = value.trim();
    }
  }

  return { env, activeProxies, strippedKeys };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export interface FrozenRunTarget {
  command: string;
  resolvedExePath: string;
  args: string[];
  realCwd: string;
  sanitizedEnv: Record<string, string>;
  activeProxies: Record<string, string>;
  relevantEnvFingerprint: string;
  targetScopeHash: string;
}

export function freezeRunTarget(params: {
  command: string;
  args: readonly string[];
  cwd: string;
  callerEnv?: Record<string, string> | undefined;
  explicitNonSecretEnv?: Record<string, string> | undefined;
  injectedMappingKeys: readonly string[];
}): FrozenRunTarget {
  const command = params.command.trim();
  if (!command || command.includes('\0')) {
    throw Object.assign(new Error('无效的执行命令'), { code: 'INVALID_COMMAND' });
  }
  const cwdInput = params.cwd.trim();
  if (!cwdInput || !existsSync(cwdInput)) {
    throw Object.assign(new Error('工作目录不存在'), { code: 'INVALID_CWD' });
  }
  const cwdStat = lstatSync(cwdInput);
  if (!cwdStat.isDirectory() && !statSync(cwdInput).isDirectory()) {
    throw Object.assign(new Error('工作目录必须是目录'), { code: 'INVALID_CWD' });
  }
  const realCwd = realpathSync(cwdInput);

  const { env: sanitizedEnv, activeProxies } = sanitizeCallerEnv(params.callerEnv);
  if (params.explicitNonSecretEnv) {
    for (const [k, v] of Object.entries(params.explicitNonSecretEnv)) {
      const upper = k.toUpperCase();
      if (
        BLOCKED_ENV_EXACT.has(upper) ||
        BLOCKED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
      ) {
        throw Object.assign(new Error(`禁止注入受保护的环境变量: ${k}`), {
          code: 'FORBIDDEN_ENV_VAR',
        });
      }
      sanitizedEnv[k] = v;
      if (PROXY_ENV_KEYS.includes(k) && v.trim().length > 0) {
        activeProxies[k] = v.trim();
      }
    }
  }

  let candidateExe: string | null = null;
  if (
    isAbsolute(command) ||
    command.includes('/') ||
    (process.platform === 'win32' && command.includes('\\'))
  ) {
    const abs = resolve(realCwd, command);
    if (isExecutableFile(abs)) {
      candidateExe = abs;
    }
  } else {
    const pathStr = sanitizedEnv.PATH ?? sanitizedEnv.Path ?? process.env.PATH ?? '';
    const dirs = pathStr.split(delimiter).filter(Boolean);
    const exts =
      process.platform === 'win32'
        ? (sanitizedEnv.PATHEXT ?? '.EXE;.COM')
            .split(';')
            .map((e) => e.trim())
            .filter(Boolean)
        : [''];
    for (const dir of dirs) {
      if (process.platform === 'win32') {
        const direct = join(dir, command);
        if (isExecutableFile(direct)) {
          candidateExe = direct;
          break;
        }
        for (const ext of exts) {
          if (/^\.(bat|cmd)$/i.test(ext)) continue;
          const withExt = join(dir, `${command}${ext}`);
          if (isExecutableFile(withExt)) {
            candidateExe = withExt;
            break;
          }
        }
        if (candidateExe) break;
      } else {
        const full = join(dir, command);
        if (isExecutableFile(full)) {
          candidateExe = full;
          break;
        }
      }
    }
  }

  if (!candidateExe) {
    throw Object.assign(new Error(`未找到可执行程序: ${command}`), { code: 'COMMAND_NOT_FOUND' });
  }
  const resolvedExePath = realpathSync(candidateExe);
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(resolvedExePath)) {
    throw Object.assign(
      new Error('出于安全限制，Windows 暂不支持直接对 .bat/.cmd 批处理执行凭据盲注'),
      { code: 'UNSUPPORTED_SHELL_SCRIPT' },
    );
  }

  const args = [...params.args];
  const relevantEnvPayload = {
    PATH: sanitizedEnv.PATH ?? sanitizedEnv.Path ?? '',
    proxies: Object.keys(activeProxies)
      .sort()
      .map((k) => [k, activeProxies[k]]),
    explicitNonSecret: params.explicitNonSecretEnv
      ? Object.keys(params.explicitNonSecretEnv)
          .sort()
          .map((k) => [k, params.explicitNonSecretEnv![k]])
      : [],
  };
  const relevantEnvFingerprint = createHash('sha256')
    .update(JSON.stringify(relevantEnvPayload), 'utf8')
    .digest('hex');

  const sortedMappings = [...params.injectedMappingKeys].sort();
  const targetScopeHash = createHash('sha256')
    .update(
      [
        resolvedExePath,
        JSON.stringify(args),
        realCwd,
        JSON.stringify(sortedMappings),
        relevantEnvFingerprint,
      ].join('\0'),
      'utf8',
    )
    .digest('hex');

  return {
    command,
    resolvedExePath,
    args,
    realCwd,
    sanitizedEnv,
    activeProxies,
    relevantEnvFingerprint,
    targetScopeHash,
  };
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore
    }
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
  }, 2000);
  forceTimer.unref?.();
}

export interface ControlledSubprocessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string | undefined;
}

export async function executeControlledSubprocess(params: {
  frozen: FrozenRunTarget;
  injectedEnv?: Record<string, string> | undefined;
  pipeStdinText?: string | undefined;
  secretsToRedact: readonly SecretVariantInput[];
  timeoutMs: number;
  abortSignal: AbortSignal;
  onChunk: (stream: 'stdout' | 'stderr', chunk: Buffer) => void;
}): Promise<ControlledSubprocessResult> {
  if (params.abortSignal.aborted) {
    return { exitCode: null, signal: null, timedOut: false, aborted: true };
  }

  const finalEnv: Record<string, string> = {
    ...params.frozen.sanitizedEnv,
    ...(params.injectedEnv ?? {}),
  };

  const stdio: ['pipe' | 'ignore', 'pipe', 'pipe'] = [
    params.pipeStdinText !== undefined ? 'pipe' : 'ignore',
    'pipe',
    'pipe',
  ];

  let child: ChildProcess;
  try {
    child = spawn(params.frozen.resolvedExePath, params.frozen.args, {
      cwd: params.frozen.realCwd,
      env: finalEnv,
      shell: false,
      stdio,
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (err) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      aborted: false,
      spawnError: err instanceof Error ? err.message : 'SPAWN_FAILED',
    };
  }

  let timedOut = false;
  let aborted = false;
  let spawnError: string | undefined;

  const onAbort = () => {
    aborted = true;
    killProcessTree(child);
  };
  params.abortSignal.addEventListener('abort', onAbort, { once: true });

  const timeoutHandle = setTimeout(
    () => {
      timedOut = true;
      killProcessTree(child);
    },
    Math.max(1000, params.timeoutMs),
  );
  timeoutHandle.unref?.();

  const stdoutRedactor = new SecretRedactingTransform(params.secretsToRedact);
  const stderrRedactor = new SecretRedactingTransform(params.secretsToRedact);

  const emitChunked = (streamName: 'stdout' | 'stderr', data: Buffer) => {
    const MAX_CHUNK = 16 * 1024;
    for (let off = 0; off < data.length; off += MAX_CHUNK) {
      params.onChunk(streamName, data.subarray(off, Math.min(data.length, off + MAX_CHUNK)));
    }
  };

  const stdoutDone = new Promise<void>((resolveStream) => {
    stdoutRedactor.on('data', (d: Buffer) => emitChunked('stdout', d));
    stdoutRedactor.once('end', resolveStream);
    stdoutRedactor.once('error', () => resolveStream());
  });
  const stderrDone = new Promise<void>((resolveStream) => {
    stderrRedactor.on('data', (d: Buffer) => emitChunked('stderr', d));
    stderrRedactor.once('end', resolveStream);
    stderrRedactor.once('error', () => resolveStream());
  });

  child.stdout?.pipe(stdoutRedactor);
  child.stderr?.pipe(stderrRedactor);

  if (params.pipeStdinText !== undefined && child.stdin) {
    child.stdin.on('error', () => {
      // Child may close stdin early (EPIPE); handled cleanly via exit code
    });
    child.stdin.end(params.pipeStdinText, 'utf8');
  }

  const exitInfo = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      child.once('error', (err) => {
        spawnError = err.message;
        stdoutRedactor.end();
        stderrRedactor.end();
        resolveExit({ exitCode: 1, signal: null });
      });
      child.once('close', (code, signal) => {
        resolveExit({ exitCode: code, signal });
      });
    },
  );

  await Promise.all([stdoutDone, stderrDone]);
  clearTimeout(timeoutHandle);
  params.abortSignal.removeEventListener('abort', onAbort);

  return {
    exitCode: exitInfo.exitCode,
    signal: exitInfo.signal,
    timedOut,
    aborted,
    spawnError,
  };
}
