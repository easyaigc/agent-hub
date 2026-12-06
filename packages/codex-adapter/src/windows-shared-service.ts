import { execFile, execFileSync } from 'node:child_process';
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
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertPrivateFile,
  discoverWindowsDesktopCli,
  windowsPowerShellEnvironment,
  type WindowsDesktopIdentity,
} from './desktop-platform.js';
import { withWindowsProcessCreation } from './windows-process.js';
import { resolveWindowsSharedToolExecutables } from './windows-shared-tools.js';

const execute = promisify(execFile);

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
  toolDiscoveryFailure?: 'WINDOWS_SHARED_TOOLS_UNAVAILABLE';
}

export function defaultWindowsSharedServiceDirectory(): string {
  return join(homedir(), '.config', 'agent-hub', 'windows-shared-desktop');
}

export function defaultWindowsSharedServiceConfigPath(): string {
  return join(defaultWindowsSharedServiceDirectory(), 'config.json');
}

const sha256Cache = new Map<string, { stamp: string; sha256: string }>();

function hashFileSha256(filePath: string): string {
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
    const sha256 = digest.digest('hex');
    sha256Cache.set(physical, { stamp, sha256 });
    while (sha256Cache.size > 32) sha256Cache.delete(sha256Cache.keys().next().value!);
    return sha256;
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

/**
 * Bounded discovery of the installed Windows Codex MSIX package.
 * Uses Get-AppxPackage when no explicit root override is provided because
 * Program Files\WindowsApps denies directory listing to standard users.
 */
export function discoverInstalledWindowsCodex(
  windowsAppsRoot?: string,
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
  const bundledCli = resolve(join(selectedDir, 'app', 'resources', 'codex.exe'));
  const archivePath = resolve(join(selectedDir, 'app', 'resources', 'app.asar'));
  if (!existsSync(desktopExecutable) || !existsSync(bundledCli) || !existsSync(archivePath))
    throw new Error('Installed OpenAI.Codex Windows package incomplete');
  // WindowsApps payloads may be readable but not spawnable. Reuse the existing
  // bounded resolver: a staged CLI is eligible only if it matches this package.
  // The service owner record and its verifier must use this actual launch path.
  const cliExecutable = discoverWindowsDesktopCli({ executable: desktopExecutable });
  const nodeReplCandidate = resolve(
    join(selectedDir, 'app', 'resources', 'cua_node', 'bin', 'node_repl.exe'),
  );
  const mcpNodeCandidate = resolve(
    join(selectedDir, 'app', 'resources', 'cua_node', 'bin', 'node.exe'),
  );
  const archive = inspectWindowsSharedArchive(archivePath);
  let tools: Pick<
    InstalledWindowsCodexPackage,
    'nodeReplExecutable' | 'mcpNodeExecutable' | 'toolDiscoveryFailure'
  >;
  try {
    tools = resolveWindowsSharedToolExecutables({
      ...(existsSync(nodeReplCandidate) ? { nodeReplExecutable: nodeReplCandidate } : {}),
      ...(existsSync(mcpNodeCandidate) ? { mcpNodeExecutable: mcpNodeCandidate } : {}),
    });
  } catch {
    // Tool runtime discovery must not disable unrelated chat capabilities.
    // Do not fall back to an unverified helper, or expose arbitrary error data.
    tools = { toolDiscoveryFailure: 'WINDOWS_SHARED_TOOLS_UNAVAILABLE' };
  }
  return {
    desktopExecutable,
    desktopSha256: hashFileSha256(desktopExecutable),
    cliExecutable,
    cliSha256: hashFileSha256(cliExecutable),
    archivePath,
    desktopVersion: archive.version,
    asarSha256: archive.asarSha256,
    ...tools,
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

function readBoundedPrivateJson(filePath: string, maxBytes = 16384): Record<string, unknown> {
  if (!isAbsolute(filePath)) throw new Error('Absolute private file path required');
  assertPrivateFile(filePath);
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

async function queryWindowsSharedServiceProcesses(
  executorPid: number,
  executorPort: number,
  proxyPid: number,
  proxyPort: number,
  timeoutMs = 5000,
): Promise<{
  executorPid: number;
  executorStartedAtUnixMs: number;
  executorPath: string;
  proxyPid: number;
  proxyStartedAtUnixMs: number;
  proxyPath: string;
  userSid: string;
  sameUser: boolean;
  sameSession: boolean;
}> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const { stdout } = await withWindowsProcessCreation(timeoutMs, () =>
      execute(
        powerShellExe(),
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          peerHelperPath(),
          '-Action',
          'verify-service',
          '-ExecutorPid',
          String(executorPid),
          '-ExecutorPort',
          String(executorPort),
          '-ProxyPid',
          String(proxyPid),
          '-ListenerPort',
          String(proxyPort),
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          signal: deadline,
          maxBuffer: 16384,
          env: windowsPowerShellEnvironment(),
        },
      ),
    );
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
    if (
      parsed.sameUser !== true ||
      parsed.sameSession !== true ||
      typeof parsed.userSid !== 'string' ||
      typeof parsed.executorPath !== 'string' ||
      typeof parsed.proxyPath !== 'string'
    )
      throw new Error('Windows shared service ownership rejected');
    return {
      executorPid: Number(parsed.executorPid),
      executorStartedAtUnixMs: Number(parsed.executorStartedAtUnixMs),
      executorPath: parsed.executorPath,
      proxyPid: Number(parsed.proxyPid),
      proxyStartedAtUnixMs: Number(parsed.proxyStartedAtUnixMs),
      proxyPath: parsed.proxyPath,
      userSid: parsed.userSid,
      sameUser: true,
      sameSession: true,
    };
  } catch (error) {
    if (deadline.aborted && (error as NodeJS.ErrnoException)?.code === 'ABORT_ERR') {
      throw Object.assign(new Error('Windows shared service probe timed out'), {
        listenerProbeFailure: WINDOWS_SHARED_LISTENER_TIMEOUT,
      });
    }
    throw error;
  }
}

/**
 * Verify the running Windows shared desktop service (peer-auth proxy + single
 * official codex.exe app-server). Never starts, restarts, or modifies either.
 */
export async function verifyWindowsDesktopSharedService(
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
  const config = readBoundedPrivateJson(configPath) as unknown as WindowsSharedServiceConfig;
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
  assertPrivateFile(config.tokenFile);
  const owner = readBoundedPrivateJson(config.ownerFile) as unknown as WindowsSharedServiceOwner;
  if (
    owner.schemaVersion !== 1 ||
    owner.upstreamUrl !== upstreamUrl.origin ||
    owner.proxyUrl !== configuredProxy.origin ||
    resolve(owner.tokenFile).toLowerCase() !== resolve(config.tokenFile).toLowerCase() ||
    !Number.isSafeInteger(owner.executorPid) ||
    owner.executorPid <= 1 ||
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
  const currentExecutorSha = hashFileSha256(owner.executorPath);
  if (currentExecutorSha !== owner.executorSha256)
    throw new Error('Windows shared service executor digest changed');
  const currentDesktopSha = hashFileSha256(owner.desktopExecutable);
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
