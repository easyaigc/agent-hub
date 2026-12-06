import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync, fsyncSync, closeSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import {
  assertPrivateFile,
  makePrivateDirectorySync,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  renamePrivateFileSync,
  windowsPowerShellEnvironment,
} from '../packages/codex-adapter/dist/desktop-platform.js';
import {
  defaultWindowsSharedServiceDirectory,
  discoverInstalledWindowsCodex,
} from '../packages/codex-adapter/dist/windows-shared-service.js';
import { withWindowsProcessCreation } from '../packages/codex-adapter/dist/windows-process.js';
import { windowsSharedDesktopToolLaunch } from '../packages/codex-adapter/dist/windows-shared-tools.js';
import { applyProtectedHostEnvironment } from './windows-host-regular-layout.mjs';

const execute = promisify(execFile);
const requireFromHost = createRequire(new URL('../apps/host-agent/package.json', import.meta.url));
const { WebSocket, WebSocketServer } = requireFromHost('ws');

const peerHelperPath = fileURLToPath(
  new URL('../packages/codex-adapter/windows/windows-shared-peer.ps1', import.meta.url),
);

const powerShellExe = () =>
  join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );

function writePrivateAtomic(filePath, content) {
  const temporary = filePath + '.' + randomUUID() + '.tmp';
  let owned = false;
  try {
    const fd = openPrivateFileSync(temporary, 'wx', 0o600);
    owned = true;
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    protectWindowsStateFile(temporary);
    renamePrivateFileSync(temporary, filePath);
    owned = false;
  } finally {
    if (owned) {
      try {
        unlinkSync(temporary);
      } catch {
        /* best effort cleanup */
      }
    }
  }
}

function logEvent(event) {
  console.error(
    JSON.stringify({
      at: new Date().toISOString(),
      service: 'windows-shared-desktop-service',
      ...event,
    }),
  );
}

async function runPeerHelper(args, timeoutMs = 5000) {
  const { stdout } = await withWindowsProcessCreation(timeoutMs, (timeout) =>
    execute(
      powerShellExe(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        peerHelperPath,
        ...args,
      ],
      {
        encoding: 'utf8',
        timeout,
        maxBuffer: 16384,
        windowsHide: true,
        env: windowsPowerShellEnvironment(),
      },
    ),
  );
  return JSON.parse(stdout.trim());
}

async function probeUpstreamReady(upstreamUrl, token, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'upstream did not respond';
  while (Date.now() < deadline) {
    try {
      await new Promise((resolveReady, rejectReady) => {
        const ws = new WebSocket(upstreamUrl, {
          headers: { Authorization: `Bearer ${token}` },
          handshakeTimeout: 2000,
        });
        const timer = setTimeout(() => {
          ws.terminate();
          rejectReady(new Error('probe timeout'));
        }, 2500);
        ws.once('open', () => {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {
                clientInfo: { name: 'codex_manage_shared_probe', version: '0.1.0' },
                capabilities: { experimentalApi: true },
              },
            }),
          );
        });
        ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString('utf8'));
            if (msg.id === 1 && msg.result) {
              clearTimeout(timer);
              ws.close();
              resolveReady();
            } else if (msg.id === 1 && msg.error) {
              clearTimeout(timer);
              ws.close();
              rejectReady(new Error(msg.error.message || 'initialize rejected'));
            }
          } catch {
            /* ignore malformed probe frames */
          }
        });
        ws.once('error', (error) => {
          clearTimeout(timer);
          rejectReady(error);
        });
        ws.once('close', () => {
          clearTimeout(timer);
          rejectReady(new Error('probe closed early'));
        });
      });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await new Promise((done) => setTimeout(done, 250));
    }
  }
  throw new Error(`Upstream codex app-server failed to become ready: ${lastError}`);
}

export async function startWindowsSharedDesktopService({
  stateDir = defaultWindowsSharedServiceDirectory(),
  proxyPort = 18794,
  upstreamPort = 18795,
  codexHome,
  packageRoot,
  allowPeerExecutable,
  restartExecutor = true,
  extraCodexArgs = [],
} = {}) {
  if (process.platform !== 'win32') throw new Error('Native Windows required');
  if (
    !Number.isSafeInteger(proxyPort) ||
    proxyPort < 1024 ||
    proxyPort > 65535 ||
    !Number.isSafeInteger(upstreamPort) ||
    upstreamPort < 1024 ||
    upstreamPort > 65535 ||
    proxyPort === upstreamPort
  )
    throw new Error('Distinct valid loopback ports required for proxy and upstream');

  stateDir = resolve(stateDir);
  makePrivateDirectorySync(stateDir);
  protectWindowsStateDirectory(stateDir);

  const tokenFile = join(stateDir, 'upstream-ws-token');
  const configFile = join(stateDir, 'config.json');
  const ownerFile = join(stateDir, 'service-owner.json');
  const effectiveCodexHome = resolve(
    codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'),
  );

  let upstreamToken = randomBytes(32).toString('hex');
  writePrivateAtomic(tokenFile, upstreamToken + '\n');
  assertPrivateFile(tokenFile);

  let installed = discoverInstalledWindowsCodex(packageRoot);
  let executor = null;
  let shuttingDown = false;
  let restartTimer = null;
  let restartDelayMs = 1000;
  let actualProxyPort = proxyPort;
  let actualUpstreamPort = upstreamPort;
  const activeClients = new Set();

  const proxyUrl = () => `ws://127.0.0.1:${actualProxyPort}`;
  const upstreamUrl = () => `ws://127.0.0.1:${actualUpstreamPort}`;

  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((_req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('WebSocket upgrade required');
  });

  function isAllowedPeer(peer) {
    if (!peer || peer.sameUser !== true || peer.sameSession !== true) return false;
    if (typeof peer.executable !== 'string' || typeof peer.executableSha256 !== 'string')
      return false;
    const normalized = resolve(peer.executable).toLowerCase();
    if (
      normalized === resolve(installed.desktopExecutable).toLowerCase() &&
      peer.executableSha256.toLowerCase() === installed.desktopSha256.toLowerCase()
    )
      return true;
    if (
      allowPeerExecutable &&
      normalized === resolve(allowPeerExecutable.path).toLowerCase() &&
      peer.executableSha256.toLowerCase() === allowPeerExecutable.sha256.toLowerCase()
    )
      return true;
    return false;
  }

  server.on('upgrade', async (req, socket, head) => {
    try {
      const remoteAddr = socket.remoteAddress;
      const remotePort = socket.remotePort;
      if (
        (remoteAddr !== '127.0.0.1' && remoteAddr !== '::ffff:127.0.0.1') ||
        !remotePort ||
        req.url !== '/'
      ) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!executor || executor.exitCode !== null || shuttingDown) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      let peer;
      try {
        peer = await runPeerHelper([
          '-Action',
          'peer',
          '-ClientPort',
          String(remotePort),
          '-ListenerPort',
          String(actualProxyPort),
          '-ProxyPid',
          String(process.pid),
        ]);
      } catch (error) {
        logEvent({
          stage: 'peer-auth-rejected',
          reason: error instanceof Error ? error.message : 'peer-check-failed',
          remotePort,
        });
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!isAllowedPeer(peer)) {
        logEvent({
          stage: 'peer-auth-denied',
          pid: peer?.pid ?? null,
          remotePort,
        });
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      if (socket.destroyed || shuttingDown) return;
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        const pair = { clientWs, upstreamWs: null, closed: false };
        activeClients.add(pair);
        const queued = [];
        const cleanup = (code = 1000, reason = '') => {
          if (pair.closed) return;
          pair.closed = true;
          activeClients.delete(pair);
          try {
            if (
              clientWs.readyState === WebSocket.OPEN ||
              clientWs.readyState === WebSocket.CONNECTING
            )
              clientWs.close(
                code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000,
                reason,
              );
          } catch {
            clientWs.terminate();
          }
          try {
            if (
              pair.upstreamWs &&
              (pair.upstreamWs.readyState === WebSocket.OPEN ||
                pair.upstreamWs.readyState === WebSocket.CONNECTING)
            )
              pair.upstreamWs.close(
                code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000,
                reason,
              );
          } catch {
            pair.upstreamWs?.terminate();
          }
        };

        const upstreamWs = new WebSocket(upstreamUrl() + '/', {
          headers: { Authorization: `Bearer ${upstreamToken}` },
          handshakeTimeout: 5000,
        });
        pair.upstreamWs = upstreamWs;

        clientWs.on('message', (data, isBinary) => {
          if (pair.closed) return;
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(data, { binary: isBinary });
          } else if (upstreamWs.readyState === WebSocket.CONNECTING && queued.length < 256) {
            queued.push({ data, isBinary });
          }
        });
        upstreamWs.on('open', () => {
          if (pair.closed) {
            upstreamWs.close();
            return;
          }
          for (const frame of queued.splice(0)) {
            upstreamWs.send(frame.data, { binary: frame.isBinary });
          }
        });
        upstreamWs.on('message', (data, isBinary) => {
          if (pair.closed || clientWs.readyState !== WebSocket.OPEN) return;
          clientWs.send(data, { binary: isBinary });
        });
        clientWs.on('close', (code, reason) =>
          cleanup(code, reason.toString('utf8').slice(0, 100)),
        );
        upstreamWs.on('close', (code, reason) =>
          cleanup(code, reason.toString('utf8').slice(0, 100)),
        );
        clientWs.on('error', () => cleanup(1011, 'client error'));
        upstreamWs.on('error', () => cleanup(1011, 'upstream error'));

        logEvent({
          stage: 'peer-connected',
          pid: peer.pid,
          parentPid: peer.parentPid,
          remotePort,
        });
      });
    } catch (error) {
      logEvent({
        stage: 'upgrade-error',
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(proxyPort, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      const addr = server.address();
      if (addr && typeof addr === 'object') actualProxyPort = addr.port;
      resolveListen();
    });
  });

  async function launchExecutor() {
    if (shuttingDown) return;
    installed = discoverInstalledWindowsCodex(packageRoot);
    if (installed.toolDiscoveryFailure)
      logEvent({ stage: 'desktop-tools-unavailable', reason: installed.toolDiscoveryFailure });
    // Rotate token on each executor boot for clean capability isolation.
    upstreamToken = randomBytes(32).toString('hex');
    writePrivateAtomic(tokenFile, upstreamToken + '\n');

    const tools = windowsSharedDesktopToolLaunch(installed, effectiveCodexHome, process.env);
    const childEnv = tools.environment;

    // Never pass features.windows_sandbox_service=true for external non-MSIX codex.exe;
    // codex.exe uses standard CLI sandbox modes (elevated / unelevated) cleanly.
    const args = [
      'app-server',
      '--listen',
      upstreamUrl(),
      '--ws-auth',
      'capability-token',
      '--ws-token-file',
      tokenFile,
      '-c',
      'features.code_mode_host=true',
      '--analytics-default-enabled',
      ...tools.args,
      ...extraCodexArgs,
    ];

    const child = spawn(installed.cliExecutable, args, {
      env: childEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    executor = child;

    let stderrTail = '';
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
    });

    const exitedEarly = new Promise((_, rejectExit) => {
      child.once('exit', (code, signal) => {
        rejectExit(
          new Error(
            `codex app-server exited before ready (code=${code}, signal=${signal}): ${stderrTail.trim()}`,
          ),
        );
      });
      child.once('error', rejectExit);
    });

    await Promise.race([probeUpstreamReady(upstreamUrl(), upstreamToken, 20_000), exitedEarly]);

    const verified = await runPeerHelper([
      '-Action',
      'verify-service',
      '-ExecutorPid',
      String(child.pid),
      '-ExecutorPort',
      String(actualUpstreamPort),
      '-ProxyPid',
      String(process.pid),
      '-ListenerPort',
      String(actualProxyPort),
    ]);

    const ownerRecord = {
      schemaVersion: 1,
      proxyPid: process.pid,
      proxyStartedAtUnixMs: Number(verified.proxyStartedAtUnixMs),
      proxyUrl: proxyUrl(),
      executorPid: child.pid,
      executorStartedAtUnixMs: Number(verified.executorStartedAtUnixMs),
      executorPath: installed.cliExecutable,
      executorSha256: installed.cliSha256,
      upstreamUrl: upstreamUrl(),
      tokenFile,
      desktopExecutable: installed.desktopExecutable,
      desktopSha256: installed.desktopSha256,
      archivePath: installed.archivePath,
      desktopVersion: installed.desktopVersion,
      asarSha256: installed.asarSha256,
      codexHome: effectiveCodexHome,
    };

    const configRecord = {
      schemaVersion: 1,
      proxyUrl: proxyUrl(),
      upstreamUrl: upstreamUrl(),
      tokenFile,
      ownerFile,
      codexHome: effectiveCodexHome,
    };

    writePrivateAtomic(ownerFile, JSON.stringify(ownerRecord, null, 2) + '\n');
    writePrivateAtomic(configFile, JSON.stringify(configRecord, null, 2) + '\n');
    restartDelayMs = 1000;

    logEvent({
      stage: 'ready',
      proxyUrl: proxyUrl(),
      upstreamUrl: upstreamUrl(),
      proxyPid: process.pid,
      executorPid: child.pid,
      desktopVersion: installed.desktopVersion,
    });

    child.once('exit', (code, signal) => {
      if (executor === child) executor = null;
      for (const pair of [...activeClients]) {
        try {
          pair.clientWs.close(1012, 'executor restarting');
          pair.upstreamWs?.terminate();
        } catch {
          /* ignore */
        }
      }
      activeClients.clear();
      logEvent({ stage: 'executor-exited', code, signal });
      if (!shuttingDown && restartExecutor) {
        const delay = restartDelayMs;
        restartDelayMs = Math.min(10_000, restartDelayMs * 2);
        restartTimer = setTimeout(() => {
          restartTimer = null;
          void launchExecutor().catch((error) => {
            logEvent({
              stage: 'executor-restart-failed',
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }, delay);
      }
    });
  }

  try {
    await launchExecutor();
  } catch (error) {
    server.close();
    if (executor && executor.exitCode === null) executor.kill();
    throw error;
  }

  let stoppingPromise = null;
  async function stop() {
    if (stoppingPromise) return stoppingPromise;
    stoppingPromise = (async () => {
      shuttingDown = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      for (const pair of [...activeClients]) {
        try {
          pair.clientWs.close(1001, 'service stopping');
          pair.upstreamWs?.close(1001, 'service stopping');
        } catch {
          pair.clientWs.terminate();
          pair.upstreamWs?.terminate();
        }
      }
      activeClients.clear();
      await new Promise((done) => server.close(() => done()));
      if (executor && executor.exitCode === null) {
        const child = executor;
        const closed = new Promise((done) => child.once('close', done));
        child.kill();
        await Promise.race([closed, new Promise((done) => setTimeout(done, 4000))]);
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          await Promise.race([closed, new Promise((done) => setTimeout(done, 2000))]);
        }
      }
      if (existsSync(ownerFile)) {
        try {
          unlinkSync(ownerFile);
        } catch {
          /* ignore */
        }
      }
      logEvent({ stage: 'stopped' });
    })();
    return stoppingPromise;
  }

  return {
    stateDir,
    configFile,
    ownerFile,
    tokenFile,
    proxyUrl: proxyUrl(),
    upstreamUrl: upstreamUrl(),
    get executorPid() {
      return executor?.pid ?? null;
    },
    stop,
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  applyProtectedHostEnvironment(fileURLToPath(new URL('..', import.meta.url)));
  const { values, positionals } = parseArgs({
    options: {
      state: { type: 'string' },
      'proxy-port': { type: 'string' },
      'upstream-port': { type: 'string' },
      'codex-home': { type: 'string' },
      'package-root': { type: 'string' },
      'no-restart': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });

  const positionalConfig = positionals[0] ? resolve(positionals[0]) : undefined;
  let stateDir =
    values.state ??
    (positionalConfig ? dirname(positionalConfig) : defaultWindowsSharedServiceDirectory());
  let proxyPort = values['proxy-port'] ? Number(values['proxy-port']) : 18794;
  let upstreamPort = values['upstream-port'] ? Number(values['upstream-port']) : 18795;
  let codexHome = values['codex-home'];

  const existingConfig = positionalConfig ?? join(resolve(stateDir), 'config.json');
  if (existsSync(existingConfig) && !values['proxy-port'] && !values['upstream-port']) {
    try {
      assertPrivateFile(existingConfig);
      const parsed = JSON.parse(readFileSync(existingConfig, 'utf8'));
      if (parsed.proxyUrl) proxyPort = Number(new URL(parsed.proxyUrl).port);
      if (parsed.upstreamUrl) upstreamPort = Number(new URL(parsed.upstreamUrl).port);
      if (!codexHome && parsed.codexHome) codexHome = parsed.codexHome;
    } catch {
      /* fall back to CLI flags */
    }
  }

  const service = await startWindowsSharedDesktopService({
    stateDir,
    proxyPort,
    upstreamPort,
    codexHome,
    packageRoot: values['package-root'],
    restartExecutor: !values['no-restart'],
  });

  const handleSignal = () => {
    void service.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);
}
