import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Socket } from 'node:net';
import {
  assertPrivateFileAsync,
  resolveBundledWindowsNativeHelper,
  windowsPowerShellEnvironment,
  type WindowsDesktopIdentity,
} from './desktop-platform.js';
import {
  windowsHostScriptArgs,
  withWindowsProcessCreation,
  withWindowsProcessCreationAsync,
} from './windows-process.js';

export const WINDOWS_SHARED_LISTENER_TIMEOUT = 'DESKTOP_SHARED_LISTENER_TIMEOUT';

export interface WindowsSharedServiceConfig {
  schemaVersion: 1;
  proxyUrl: string;
  upstreamUrl: string;
  tokenFile: string;
  ownerFile: string;
  codexHome?: string;
}

export interface WindowsSharedServiceOwner {
  schemaVersion: 1;
  proxyPid: number;
  proxyStartedAtUnixMs: number;
  proxyUrl: string;
  executorPid: number;
  executorStartedAtUnixMs: number;
  executorPath: string;
  executorSha256: string;
  upstreamUrl: string;
  tokenFile: string;
  desktopExecutable: string;
  desktopSha256: string;
  archivePath: string;
  desktopVersion: string;
  asarSha256: string;
  codexHome: string;
}

export interface VerifiedWindowsSharedService {
  identityHash: string;
  executable: string;
  version: string;
  asarSha256: string;
  archivePath: string;
  tokenFile: string;
  owner: WindowsSharedServiceOwner;
  desktopIdentity: WindowsDesktopIdentity;
}

export interface InstalledWindowsCodexPackage {
  desktopExecutable: string;
  desktopSha256: string;
  cliExecutable: string;
  cliSha256: string;
  archivePath: string;
  desktopVersion: string;
  asarSha256: string;
  nodeReplExecutable?: string;
  mcpNodeExecutable?: string;
}

export function defaultWindowsSharedServiceDirectory(): string {
  return join(homedir(), '.config', 'agent-hub', 'windows-shared-desktop');
}

export function defaultWindowsSharedServiceConfigPath(): string {
  return join(defaultWindowsSharedServiceDirectory(), 'config.json');
}

const sha256Cache = new Map<string, { stamp: string; sha256: string }>();

function fileIdentity(filePath: string) {
  const physical = realpathSync.native(filePath);
  const stat = lstatSync(physical, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error('Expected regular file for SHA-256 digest');
  const stamp = [
    physical,
    stat.dev,
    stat.ino,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
    stat.birthtimeNs,
  ].join('|');
  return { physical, stamp, stat };
}

function rememberHash(physical: string, stamp: string, sha256: string) {
  sha256Cache.set(physical, { stamp, sha256 });
  while (sha256Cache.size > 32) sha256Cache.delete(sha256Cache.keys().next().value!);
  return sha256;
}

// Only the standalone installer needs synchronous discovery. A reconnect on
// the HTTP server must yield between reads even after an executable upgrade.
async function hashServiceFile(filePath: string) {
  const { physical, stamp, stat } = fileIdentity(filePath);
  const cached = sha256Cache.get(physical);
  if (cached?.stamp === stamp) return cached.sha256;
  const file = await open(physical, constants.O_RDONLY);
  try {
    const opened = await file.stat({ bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Service file changed');
    const digest = createHash('sha256');
    for await (const chunk of file.createReadStream({
      autoClose: false,
      highWaterMark: 1024 * 1024,
    }))
      digest.update(chunk);
    if (fileIdentity(filePath).stamp !== stamp) throw new Error('Service file changed');
    return rememberHash(physical, stamp, digest.digest('hex'));
  } finally {
    await file.close();
  }
}

function hashFileSha256(filePath: string): string {
  const { physical, stamp, stat } = fileIdentity(filePath);
  const cached = sha256Cache.get(physical);
  if (cached && cached.stamp === stamp) return cached.sha256;
  const fd = openSync(physical, constants.O_RDONLY);
  try {
    const digest = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    const totalSize = Number(stat.size);
    let offset = 0;
    while (offset < totalSize) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, totalSize - offset), offset);
      if (!count) break;
      digest.update(chunk.subarray(0, count));
      offset += count;
    }
    return rememberHash(physical, stamp, digest.digest('hex'));
  } finally {
    closeSync(fd);
  }
}

/**
 * Inspect an installed Windows Codex Desktop app.asar archive for modern
 * CODEX_APP_SERVER_WS_URL WebSocket support (or legacy codex-ipc), never
 * executing archive contents.
 */
export function inspectWindowsSharedArchive(archivePath: string): {
  version: string;
  asarSha256: string;
  supportsWebsocketUrl: boolean;
} {
  const physical = realpathSync.native(archivePath);
  const before = statSync(physical, { bigint: true });
  if (!before.isFile() || before.size < 16n || before.size > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('Invalid Windows desktop archive');
  const same = (value: typeof before) =>
    value.dev === before.dev &&
    value.ino === before.ino &&
    value.mode === before.mode &&
    value.size === before.size &&
    value.mtimeNs === before.mtimeNs &&
    value.ctimeNs === before.ctimeNs;
  const fd = openSync(physical, constants.O_RDONLY);
  try {
    if (!same(fstatSync(fd, { bigint: true })))
      throw new Error('Windows desktop archive changed during inspection');
    const length = Number(before.size);
    const exact = (offset: number, size: number) => {
      const bytes = Buffer.alloc(size);
      let done = 0;
      while (done < size) {
        const count = readSync(fd, bytes, done, size - done, offset + done);
        if (!count) throw new Error('Windows desktop archive truncated during inspection');
        done += count;
      }
      return bytes;
    };
    const prefix = exact(0, 16);
    const headerSize = prefix.readUInt32LE(4);
    const jsonSize = prefix.readUInt32LE(12);
    if (headerSize > 32 * 1024 * 1024 || jsonSize > headerSize - 8 || 8 + headerSize > length)
      throw new Error('Invalid Windows desktop archive header');
    interface Entry {
      files?: Record<string, Entry>;
      offset?: string;
      size?: number;
      unpacked?: boolean;
      link?: string;
    }
    const tree: Entry = JSON.parse(exact(16, jsonSize).toString('utf8'));
    const read = (entry: Entry | undefined) => {
      if (
        !entry ||
        entry.unpacked ||
        entry.link ||
        entry.offset === undefined ||
        !Number.isSafeInteger(entry.size)
      )
        throw new Error('Unsupported archive entry');
      const offset = 8 + headerSize + Number(entry.offset);
      const size = entry.size!;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 8 + headerSize ||
        size < 0 ||
        !Number.isSafeInteger(offset + size) ||
        offset + size > length ||
        size > 8 * 1024 * 1024
      )
        throw new Error('Invalid archive entry');
      return exact(offset, size).toString('utf8');
    };
    const pkg = JSON.parse(read(tree.files?.['package.json'])) as { version?: unknown };
    const version = typeof pkg.version === 'string' ? pkg.version : '';
    const entries = tree.files?.['.vite']?.files?.build?.files ?? {};
    let supportsWebsocketUrl = false;
    for (const [name, entry] of Object.entries(entries)) {
      if (!name.endsWith('.js') || (entry.size ?? 0) >= 8 * 1024 * 1024) continue;
      const value = read(entry);
      if (value.includes('CODEX_APP_SERVER_WS_URL')) supportsWebsocketUrl = true;
    }
    if (!supportsWebsocketUrl)
      throw new Error('Windows desktop archive does not support CODEX_APP_SERVER_WS_URL');
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(64 * 1024);
    for (let offset = 0; offset < length;) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, length - offset), offset);
      if (!count) throw new Error('Windows desktop archive changed during hashing');
      hash.update(chunk.subarray(0, count));
      offset += count;
    }
    if (!same(fstatSync(fd, { bigint: true })))
      throw new Error('Windows desktop archive changed during hashing');
    return { version, asarSha256: hash.digest('hex'), supportsWebsocketUrl };
  } finally {
    closeSync(fd);
  }
}

const WINDOWS_CLI_STAGED_DIR_LIMIT = 128;

function isWindowsAppsPath(filePath: string): boolean {
  return /[\\/]windowsapps[\\/]/i.test(filePath);
}

function resolveRegularNonSymlinkFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const physical = realpathSync.native(filePath);
    const physicalStat = lstatSync(physical);
    return physicalStat.isFile() && !physicalStat.isSymbolicLink() ? physical : null;
  } catch {
    return null;
  }
}

function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
  const normCandidate = candidatePath.toLowerCase();
  const normDir = directoryPath.toLowerCase();
  const prefix =
    normDir.endsWith('\\') || normDir.endsWith('/')
      ? normDir
      : normDir + (normDir.includes('\\') ? '\\' : '/');
  return normCandidate.startsWith(prefix);
}

function matchesSha256(filePath: string, expectedSha256: string): boolean {
  try {
    return hashFileSha256(filePath).toLowerCase() === expectedSha256.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Resolve a spawnable Windows codex.exe for MSIX OpenAI.Codex (26.1218+), where
 * `C:\Program Files\WindowsApps\...\app\resources\codex.exe` is readable for
 * hashing but throws EPERM (-4048) when spawned by external non-MSIX processes.
 *
 * Priority (all alternatives MUST match `bundledCliSha256` cryptographically):
 * 1. Explicit `configuredExecutable` / `CODEX_EXECUTABLE` (regular non-symlink
 *    file outside WindowsApps) whose SHA-256 matches `bundledCliSha256`.
 * 2. Official staged copy under `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`
 *    (or `bin\codex.exe`) with non-symlink ancestors whose canonical path stays
 *    inside `bin` and whose SHA-256 matches `bundledCliSha256`.
 * 3. Fallback to `bundledCliExecutable`.
 */
export function resolveSpawnableWindowsCodexCli(
  bundledCliExecutable: string,
  bundledCliSha256: string,
  options: {
    localAppDataDir?: string | undefined;
    configuredExecutable?: string | undefined;
  } = {},
): { cliExecutable: string; cliSha256: string } {
  const localAppData = options.localAppDataDir ?? process.env.LOCALAPPDATA;
  const configured = (options.configuredExecutable ?? process.env.CODEX_EXECUTABLE)?.trim();

  // Check an explicit non-WindowsApps CODEX_EXECUTABLE before scanning staged directories,
  // so an explicit valid binary is never blocked by staged directory discovery limits.
  let configuredWindowsAppsMatch: string | null = null;
  if (configured && isAbsolute(configured)) {
    const physicalConfigured = resolveRegularNonSymlinkFile(configured);
    if (physicalConfigured && matchesSha256(physicalConfigured, bundledCliSha256)) {
      if (!isWindowsAppsPath(physicalConfigured)) {
        return { cliExecutable: physicalConfigured, cliSha256: bundledCliSha256 };
      }
      configuredWindowsAppsMatch = physicalConfigured;
    }
  }

  const stagedCandidates: string[] = [];
  const seen = new Set<string>();
  let binRealDir: string | null = null;

  const binDir = localAppData ? join(localAppData, 'OpenAI', 'Codex', 'bin') : undefined;
  if (binDir && existsSync(binDir)) {
    try {
      const binStat = lstatSync(binDir);
      if (binStat.isDirectory() && !binStat.isSymbolicLink()) {
        binRealDir = realpathSync.native(binDir);
      }
    } catch {
      binRealDir = null;
    }
  }

  const addStaged = (candidate: string) => {
    if (!binRealDir) return;
    const physical = resolveRegularNonSymlinkFile(candidate);
    if (!physical || !isPathInsideDirectory(physical, binRealDir)) return;
    const key = physical.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    stagedCandidates.push(physical);
  };

  if (binDir && binRealDir) {
    addStaged(join(binDir, 'codex.exe'));
    let entries: Dirent[];
    try {
      entries = readdirSync(binDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    if (entries.length > WINDOWS_CLI_STAGED_DIR_LIMIT) {
      throw Object.assign(new Error('Windows Codex staged CLI directory exceeded limit'), {
        code: 'WINDOWS_CLI_DISCOVERY_LIMIT',
      });
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (
        entry.isDirectory() &&
        !entry.isSymbolicLink() &&
        !entry.name.includes('..') &&
        /^[a-z0-9._-]{1,64}$/i.test(entry.name)
      ) {
        const subDir = join(binDir, entry.name);
        try {
          const subStat = lstatSync(subDir);
          if (!subStat.isDirectory() || subStat.isSymbolicLink()) continue;
          const subReal = realpathSync.native(subDir);
          if (!isPathInsideDirectory(subReal, binRealDir)) continue;
        } catch {
          continue;
        }
        addStaged(join(subDir, 'codex.exe'));
      }
    }
  }

  const matchingStaged = stagedCandidates.filter((candidate) =>
    matchesSha256(candidate, bundledCliSha256),
  );

  if (matchingStaged.length > 0) {
    return { cliExecutable: matchingStaged[0]!, cliSha256: bundledCliSha256 };
  }

  if (configuredWindowsAppsMatch) {
    return { cliExecutable: configuredWindowsAppsMatch, cliSha256: bundledCliSha256 };
  }

  return { cliExecutable: resolve(bundledCliExecutable), cliSha256: bundledCliSha256 };
}

/**
 * Bounded discovery of the installed Windows Codex MSIX package.
 * Uses Get-AppxPackage when no explicit root override is provided because
 * Program Files\WindowsApps denies directory listing to standard users.
 */
export function discoverInstalledWindowsCodex(
  windowsAppsRoot?: string,
  options: {
    localAppDataDir?: string | undefined;
    configuredExecutable?: string | undefined;
  } = {},
): InstalledWindowsCodexPackage {
  let selectedDir: string | undefined;
  if (!windowsAppsRoot) {
    try {
      const stdout = withWindowsProcessCreation(5000, (timeout) =>
        execFileSync(
          powerShellExe(),
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1).InstallLocation",
          ],
          {
            encoding: 'utf8',
            timeout,
            maxBuffer: 8192,
            windowsHide: true,
            env: windowsPowerShellEnvironment(),
          },
        ),
      ).trim();
      if (stdout && existsSync(join(stdout, 'app', 'ChatGPT.exe'))) selectedDir = stdout;
    } catch {
      /* Fall back to directory scan if WindowsApps is readable. */
    }
  }
  if (!selectedDir) {
    const root =
      windowsAppsRoot ?? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WindowsApps');
    if (existsSync(join(root, 'app', 'ChatGPT.exe'))) {
      selectedDir = root;
    } else {
      if (!existsSync(root)) throw new Error('WindowsApps directory unavailable');
      const candidates: Array<{ dir: string; mtimeMs: number }> = [];
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^OpenAI\.Codex_\d/i.test(entry.name)) continue;
        const dir = join(root, entry.name);
        const desktopExecutable = join(dir, 'app', 'ChatGPT.exe');
        const cliExecutable = join(dir, 'app', 'resources', 'codex.exe');
        const archivePath = join(dir, 'app', 'resources', 'app.asar');
        if (existsSync(desktopExecutable) && existsSync(cliExecutable) && existsSync(archivePath)) {
          candidates.push({ dir, mtimeMs: statSync(desktopExecutable).mtimeMs });
        }
      }
      if (!candidates.length) throw new Error('Installed OpenAI.Codex Windows package not found');
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.dir.localeCompare(a.dir));
      selectedDir = candidates[0]!.dir;
    }
  }
  const desktopExecutable = resolve(join(selectedDir, 'app', 'ChatGPT.exe'));
  const bundledCliExecutable = resolve(join(selectedDir, 'app', 'resources', 'codex.exe'));
  const archivePath = resolve(join(selectedDir, 'app', 'resources', 'app.asar'));
  if (
    !existsSync(desktopExecutable) ||
    !existsSync(bundledCliExecutable) ||
    !existsSync(archivePath)
  )
    throw new Error('Installed OpenAI.Codex Windows package incomplete');
  const nodeReplCandidate = resolve(
    join(selectedDir, 'app', 'resources', 'cua_node', 'bin', 'node_repl.exe'),
  );
  const mcpNodeCandidate = resolve(
    join(selectedDir, 'app', 'resources', 'cua_node', 'bin', 'node.exe'),
  );
  const archive = inspectWindowsSharedArchive(archivePath);
  const bundledCliSha256 = hashFileSha256(bundledCliExecutable);
  const { cliExecutable, cliSha256 } = resolveSpawnableWindowsCodexCli(
    bundledCliExecutable,
    bundledCliSha256,
    options,
  );
  return {
    desktopExecutable,
    desktopSha256: hashFileSha256(desktopExecutable),
    cliExecutable,
    cliSha256,
    archivePath,
    desktopVersion: archive.version,
    asarSha256: archive.asarSha256,
    ...(existsSync(nodeReplCandidate) ? { nodeReplExecutable: nodeReplCandidate } : {}),
    ...(existsSync(mcpNodeCandidate) ? { mcpNodeExecutable: mcpNodeCandidate } : {}),
  };
}

function assertLoopbackWsUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== 'ws:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Explicit loopback WebSocket URL required');
  return url;
}

async function readBoundedPrivateJson(filePath: string, maxBytes = 16384) {
  if (!isAbsolute(filePath)) throw new Error('Absolute private file path required');
  await assertPrivateFileAsync(filePath);
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes)
    throw new Error('Invalid Windows shared service private file');
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Invalid Windows shared service JSON');
  return parsed as Record<string, unknown>;
}

const peerHelperPath = () =>
  fileURLToPath(new URL('../windows/windows-shared-peer.ps1', import.meta.url));

const powerShellExe = () =>
  join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );

function probeTimeout() {
  return Object.assign(new Error('Windows shared service probe timed out'), {
    code: WINDOWS_SHARED_LISTENER_TIMEOUT,
    listenerProbeFailure: WINDOWS_SHARED_LISTENER_TIMEOUT,
  });
}

type ServiceTarget = [
  executorPid: number,
  executorPort: number,
  proxyPid: number,
  proxyPort: number,
];
const probes = new Map<string, SharedProbe>();
let legacyHelper: string | undefined;

// Keep only the transport. No positive ownership result survives its request.
// The tuple is fixed at spawn; stdin accepts only decimal correlation IDs.
class SharedProbe {
  private request = 0;
  private pending: Promise<string> | undefined;
  private idle?: NodeJS.Timeout;
  private child?: ChildProcessWithoutNullStreams;
  private retire = () => {
    clearTimeout(this.idle);
    if (probes.get(this.key) === this) probes.delete(this.key);
    if (this.child) {
      this.child.stdin.destroy();
      this.child.kill();
    }
  };

  constructor(
    private readonly key: string,
    private readonly target: ServiceTarget,
  ) {}

  query(timeoutMs: number) {
    if (this.pending) return this.pending;
    clearTimeout(this.idle);
    const deadline = performance.now() + timeoutMs;
    this.pending = this.exchange(deadline)
      .then((result) => {
        this.idle = setTimeout(this.retire, 60_000).unref();
        // stdin EOF on parent exit closes both implementations.
        this.child?.unref();
        for (const pipe of this.child?.stdio ?? []) (pipe as Socket)?.unref?.();
        if (this.child?.exitCode !== null || this.child?.signalCode !== null) this.retire();
        return result;
      })
      .catch((error: unknown) => {
        this.retire();
        if ((error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT') throw probeTimeout();
        throw error;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  private async exchange(deadline: number): Promise<string> {
    const [exec, port, proxy, listener] = this.target.map(String);
    const bundled = this.child ? undefined : resolveBundledWindowsNativeHelper();
    const helper = bundled !== legacyHelper ? bundled : undefined;
    if (!this.child) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw probeTimeout();
      this.child = await withWindowsProcessCreationAsync(remaining, () =>
        spawn(
          helper ?? powerShellExe(),
          helper
            ? ['serve-shared', ...this.target.map(String)]
            : [
                ...windowsHostScriptArgs,
                peerHelperPath(),
                '-Action',
                'verify-service',
                '-Serve',
                '-ExecutorPid',
                exec!,
                '-ExecutorPort',
                port!,
                '-ProxyPid',
                proxy!,
                '-ListenerPort',
                listener!,
              ],
          {
            windowsHide: true,
            stdio: 'pipe',
            ...(helper ? {} : { env: windowsPowerShellEnvironment() }),
          },
        ),
      );
      const child = this.child;
      const lost = () => {
        if (this.child === child) this.retire();
      };
      child.once('close', () => {
        if (!this.pending) lost();
      });
      child.on('error', lost);
      for (const pipe of child.stdio) pipe?.on('error', lost);
      child.stderr.resume();
    }
    const child = this.child;
    child.ref();
    for (const pipe of child.stdio) (pipe as Socket)?.ref?.();
    const id = ++this.request;
    return new Promise<string>((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const done = () => {
        clearTimeout(timer);
        child.off('close', closed);
        child.stdout.off('data', receive);
      };
      const closed = (code: number | null) => {
        done();
        // Older signed binaries return usage (2) for unknown subcommands.
        // Never fall back after a negative ownership result (1).
        if (helper && id === 1 && code === 2 && !buffer.length) {
          legacyHelper = helper;
          delete this.child;
          this.request = 0;
          resolve(this.exchange(deadline));
        } else reject(new Error('Windows shared service ownership rejected'));
      };
      const receive = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const newline = buffer.indexOf(10);
        if (buffer.length <= 16384 && newline < 0) return;
        done();
        const frame = buffer.toString('utf8');
        const prefix = String(id) + '\t';
        if (performance.now() >= deadline) reject(probeTimeout());
        else if (
          buffer.length > 16384 ||
          newline !== buffer.length - 1 ||
          !frame.startsWith(prefix)
        )
          reject(new Error('Invalid Windows shared service response'));
        else resolve(frame.slice(prefix.length));
      };
      const timer = setTimeout(
        () => {
          done();
          reject(probeTimeout());
        },
        Math.max(1, deadline - performance.now()),
      );
      child.once('close', closed);
      child.stdout.on('data', receive);
      child.stdin.write(String(id) + '\n');
    });
  }
}

export async function queryWindowsSharedServiceProcesses(
  executorPid: number,
  executorPort: number,
  proxyPid: number,
  proxyPort: number,
  timeoutMs = 5000,
) {
  const target: ServiceTarget = [executorPid, executorPort, proxyPid, proxyPort];
  const key = target.join(':');
  let probe = probes.get(key);
  if (!probe) probes.set(key, (probe = new SharedProbe(key, target)));
  const parsed = JSON.parse(await probe.query(timeoutMs)) as Record<string, unknown>;
  if (
    parsed.sameUser !== true ||
    parsed.sameSession !== true ||
    parsed.executorPid !== executorPid ||
    parsed.proxyPid !== proxyPid ||
    typeof parsed.userSid !== 'string' ||
    !parsed.userSid ||
    typeof parsed.executorPath !== 'string' ||
    !parsed.executorPath ||
    typeof parsed.proxyPath !== 'string' ||
    !parsed.proxyPath ||
    !Number.isSafeInteger(parsed.executorStartedAtUnixMs) ||
    !Number.isSafeInteger(parsed.proxyStartedAtUnixMs)
  )
    throw new Error('Windows shared service ownership rejected');
  return {
    executorPid,
    proxyPid,
    userSid: parsed.userSid,
    executorPath: parsed.executorPath,
    executorStartedAtUnixMs: Number(parsed.executorStartedAtUnixMs),
    proxyStartedAtUnixMs: Number(parsed.proxyStartedAtUnixMs),
  };
}

export function isWindowsSharedProbeTimeout(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === WINDOWS_SHARED_LISTENER_TIMEOUT;
}

/**
 * Verify the running Windows shared desktop service (peer-auth proxy + single
 * official codex.exe app-server). Never starts, restarts, or modifies either.
 */
export async function verifyWindowsDesktopSharedService(
  urlValue: string,
  configuredConfigPath?: string,
): Promise<VerifiedWindowsSharedService> {
  try {
    return await inspectWindowsDesktopSharedService(urlValue, configuredConfigPath);
  } catch (error) {
    const cause = error as { code?: string; stage?: string; nativeFailure?: string };
    if (
      cause?.code === 'WINDOWS_PRIVATE_STATE_UNAVAILABLE' &&
      (cause.stage === 'startup-deadline' ||
        cause.stage === 'response-deadline' ||
        cause.nativeFailure === 'startup-deadline' ||
        cause.nativeFailure === 'execution-deadline')
    )
      throw probeTimeout();
    throw error;
  }
}

async function inspectWindowsDesktopSharedService(
  urlValue: string,
  configuredConfigPath?: string,
): Promise<VerifiedWindowsSharedService> {
  if (process.platform !== 'win32')
    throw new Error('Windows shared desktop service requires win32');
  const upstreamUrl = assertLoopbackWsUrl(urlValue);
  const configPath = resolve(
    configuredConfigPath ||
      process.env.CODEX_WINDOWS_SHARED_SERVICE_CONFIG ||
      defaultWindowsSharedServiceConfigPath(),
  );
  const config = (await readBoundedPrivateJson(
    configPath,
  )) as unknown as WindowsSharedServiceConfig;
  if (
    config.schemaVersion !== 1 ||
    typeof config.upstreamUrl !== 'string' ||
    typeof config.proxyUrl !== 'string' ||
    typeof config.tokenFile !== 'string' ||
    typeof config.ownerFile !== 'string'
  )
    throw new Error('Invalid Windows shared service configuration');
  const configuredUpstream = assertLoopbackWsUrl(config.upstreamUrl);
  const configuredProxy = assertLoopbackWsUrl(config.proxyUrl);
  if (configuredUpstream.origin !== upstreamUrl.origin)
    throw new Error('Windows shared service upstream URL mismatch');
  await assertPrivateFileAsync(config.tokenFile);
  const owner = (await readBoundedPrivateJson(
    config.ownerFile,
  )) as unknown as WindowsSharedServiceOwner;
  if (
    owner.schemaVersion !== 1 ||
    owner.upstreamUrl !== upstreamUrl.origin ||
    owner.proxyUrl !== configuredProxy.origin ||
    resolve(owner.tokenFile).toLowerCase() !== resolve(config.tokenFile).toLowerCase() ||
    !Number.isSafeInteger(owner.executorPid) ||
    owner.executorPid <= 1 ||
    !Number.isSafeInteger(owner.executorStartedAtUnixMs) ||
    !Number.isSafeInteger(owner.proxyStartedAtUnixMs) ||
    !Number.isSafeInteger(owner.proxyPid) ||
    owner.proxyPid <= 1 ||
    !/^[a-f0-9]{64}$/.test(owner.executorSha256) ||
    !/^[a-f0-9]{64}$/.test(owner.desktopSha256) ||
    !/^[a-f0-9]{64}$/.test(owner.asarSha256)
  )
    throw new Error('Invalid Windows shared service owner record');
  if (!existsSync(owner.executorPath) || !existsSync(owner.desktopExecutable))
    throw new Error('Windows shared service executable missing');
  const live = await queryWindowsSharedServiceProcesses(
    owner.executorPid,
    Number(upstreamUrl.port),
    owner.proxyPid,
    Number(configuredProxy.port),
  );
  // Allow +/-2s tolerance for DateTimeOffset rounding across Node/PowerShell.
  if (
    live.executorPath.toLowerCase() !== resolve(owner.executorPath).toLowerCase() ||
    Math.abs(live.executorStartedAtUnixMs - owner.executorStartedAtUnixMs) > 2000 ||
    Math.abs(live.proxyStartedAtUnixMs - owner.proxyStartedAtUnixMs) > 2000
  )
    throw new Error('Windows shared service process identity changed');
  const currentExecutorSha = await hashServiceFile(owner.executorPath);
  if (currentExecutorSha !== owner.executorSha256)
    throw new Error('Windows shared service executor digest changed');
  const currentDesktopSha = await hashServiceFile(owner.desktopExecutable);
  if (currentDesktopSha !== owner.desktopSha256)
    throw new Error('Windows desktop executable digest changed');
  const identityHash = createHash('sha256')
    .update(
      JSON.stringify([
        owner.executorPid,
        live.executorStartedAtUnixMs,
        owner.executorSha256,
        owner.proxyPid,
        live.proxyStartedAtUnixMs,
        owner.desktopSha256,
        owner.asarSha256,
        upstreamUrl.origin,
      ]),
    )
    .digest('hex');
  return {
    identityHash,
    executable: owner.executorPath,
    version: owner.desktopVersion,
    asarSha256: owner.asarSha256,
    archivePath:
      owner.archivePath || join(dirname(owner.desktopExecutable), 'resources', 'app.asar'),
    tokenFile: owner.tokenFile,
    owner,
    desktopIdentity: {
      pid: live.executorPid,
      startedAtUnixMs: live.executorStartedAtUnixMs,
      executable: owner.desktopExecutable,
      executableSha256: owner.desktopSha256,
      userSid: live.userSid,
      sameUser: true,
      sameSession: true,
    },
  };
}

export async function verifyWindowsDesktopSharedServiceIdentity(
  urlValue: string,
  configuredConfigPath?: string,
): Promise<string> {
  return (await verifyWindowsDesktopSharedService(urlValue, configuredConfigPath)).identityHash;
}
