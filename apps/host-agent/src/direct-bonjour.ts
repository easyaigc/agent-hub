import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { BlockList, isIP } from 'node:net';
import { Worker } from 'node:worker_threads';
import { resolveBundledWindowsNativeHelper } from '@codex-manage/codex-adapter';

const linkLocalIPv4 = new BlockList();
linkLocalIPv4.addSubnet('169.254.0.0', 16, 'ipv4');
const cgnatIPv4 = new BlockList();
cgnatIPv4.addSubnet('100.64.0.0', 10, 'ipv4');

/**
 * Selects the explicit LAN IPv4 binding for multicast-dns on non-macOS hosts.
 * Avoiding '0.0.0.0' prevents Windows/Linux from routing mDNS responses out of virtual adapters.
 */
export function selectDirectBonjourOptions(
  addresses: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { bind: string; interface: string } | undefined {
  if (platform === 'darwin') return undefined;
  const ipv4s = addresses.filter((addr) => isIP(addr) === 4);
  const preferred =
    ipv4s.find((addr) => !linkLocalIPv4.check(addr, 'ipv4') && !cgnatIPv4.check(addr, 'ipv4')) ??
    ipv4s[0];
  return preferred ? { bind: '0.0.0.0', interface: preferred } : undefined;
}

export type DirectBonjourState = {
  version: 1;
  hostId: string;
  hostPid: number;
  port: number;
  generation: number;
  phase:
    | 'starting'
    | 'probing'
    | 'announced-local'
    | 'waiting-addresses'
    | 'retry-wait'
    | 'closing'
    | 'closed'
    | 'stop-unconfirmed';
  instanceName?: string | undefined;
  checkedAt: number;
  retryAt?: number | undefined;
  lastFailureCode?: string;
  localPublicationOnly: true;
};
type PublisherWorker = {
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  postMessage(message: unknown): void;
  terminate(): Promise<number>;
  unref(): void;
};
type PublicTarget = { name: string; hostId: string; port: number };
type WorkerInput = PublicTarget & { instanceName: string; dnsHost: string; addresses: string[] };

const failureCodes = new Set([
  'EACCES',
  'EADDRINUSE',
  'EADDRNOTAVAIL',
  'EMSGSIZE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENODEV',
  'EINVAL',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EBADF',
  'ENOTSOCK',
  'ERR_SOCKET_DGRAM_NOT_RUNNING',
  'MDNS_PUBLICATION_FAILED',
  'MDNS_ANNOUNCEMENT_TIMEOUT',
  'MDNS_SERVICE_INACTIVE',
]);
export const directBonjourFailureCode = (value: unknown): string =>
  typeof value === 'string' && failureCodes.has(value) ? value : 'MDNS_PUBLICATION_FAILED';

/** DNS names are discovery hints. The full Host ID and pinned HTTPS identity stay unchanged. */
export function directBonjourInstanceName(target: PublicTarget, nonce: string): string {
  if (
    !/^[a-f0-9]{8}$/.test(nonce) ||
    !target.hostId ||
    Buffer.byteLength(target.hostId) > 128 ||
    !Number.isInteger(target.port) ||
    target.port < 1 ||
    target.port > 65535
  )
    throw new Error('Invalid direct Bonjour target');
  // Reuse the existing display hint position; do not add another implementation
  // field to the native client's unpaired computer row.
  const suffix = `-${nonce}-${target.port}`;
  let prefix = '';
  for (const character of target.name.trim() || 'Codex') {
    const code = character.codePointAt(0)!;
    const label = character === '.' || code < 32 || code === 127 ? ' ' : character;
    if (Buffer.byteLength(prefix + label + suffix) > 63) break;
    prefix += label;
  }
  return prefix + suffix;
}

const MAX_HELPER_STDOUT_BUFFER_BYTES = 64 * 1024;

export class WindowsNativeMdnsWorker extends EventEmitter implements PublisherWorker {
  private readonly child;
  private buffer = '';
  private exited = false;
  private spawnFailed = false;
  private exitWaiters: ((code: number) => void)[] = [];

  constructor(
    helperPath: string,
    input: WorkerInput,
    helperArgs: readonly string[] = ['mdns-register'],
  ) {
    super();
    this.child = spawn(helperPath, [...helperArgs], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    // Always attach error handlers on child stdio streams so an asynchronous EPIPE/EOF
    // on an already-exited helper never triggers an uncaughtException in host-agent.
    this.child.stdin?.on('error', () => {});
    this.child.stdout?.on('error', () => {});
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => {
      if (this.exited) return;
      this.buffer += chunk;
      if (Buffer.byteLength(this.buffer, 'utf8') > MAX_HELPER_STDOUT_BUFFER_BYTES) {
        this.buffer = '';
        return;
      }
      let newline = this.buffer.indexOf('\n');
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) {
          try {
            this.emit('message', JSON.parse(line) as unknown);
          } catch {
            /* Ignore malformed diagnostic lines. */
          }
        }
        newline = this.buffer.indexOf('\n');
      }
    });
    this.child.on('error', (err) => {
      this.spawnFailed = true;
      this.emit('error', err);
      // spawn ENOENT/EACCES emits 'error' (and 'close' on newer Node, never 'exit').
      if (this.child.pid === undefined || this.child.exitCode !== null) {
        queueMicrotask(() => this.emitExitOnce(1));
      }
    });
    this.child.on('exit', (code) => this.emitExitOnce(code ?? (this.spawnFailed ? 1 : 0)));
    this.child.on('close', (code) => this.emitExitOnce(code ?? (this.spawnFailed ? 1 : 0)));
    try {
      if (this.child.exitCode === null && !this.child.killed && this.child.stdin?.writable) {
        this.child.stdin.write(
          JSON.stringify({
            instanceName: input.instanceName,
            hostId: input.hostId,
            port: input.port,
            addresses: input.addresses,
          }) + '\n',
        );
      }
    } catch {
      /* Exit/error events handle lifecycle. */
    }
  }

  private emitExitOnce(code: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const resolve of this.exitWaiters.splice(0)) resolve(code);
    this.emit('exit', code);
  }

  postMessage(message: unknown): void {
    if (
      this.exited ||
      this.spawnFailed ||
      this.child.exitCode !== null ||
      this.child.killed ||
      !this.child.stdin?.writable
    )
      return;
    if (
      message &&
      typeof message === 'object' &&
      (message as { kind?: unknown }).kind === 'close'
    ) {
      try {
        this.child.stdin.write('{"kind":"close"}\n');
        this.child.stdin.end();
      } catch {
        /* Exit remains the retirement barrier. */
      }
    }
  }

  terminate(): Promise<number> {
    if (this.exited || this.spawnFailed || this.child.exitCode !== null) {
      this.emitExitOnce(this.child.exitCode ?? 1);
      return Promise.resolve(this.child.exitCode ?? 1);
    }
    const waitExit = new Promise<number>((resolve) => this.exitWaiters.push(resolve));
    try {
      if (!this.child.kill()) {
        return Promise.reject(new Error('Failed to terminate Windows mDNS helper'));
      }
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return waitExit;
  }

  unref(): void {
    this.child.unref();
    (this.child.stdin as { unref?: () => void } | null)?.unref?.();
    (this.child.stdout as { unref?: () => void } | null)?.unref?.();
  }
}

/** Owns only a DNS worker. A publication failure cannot retire HTTPS or the desktop runtime. */
export class DirectBonjourPublisher {
  private worker: PublisherWorker | undefined;
  private addresses: string[] = [];
  private retiring = false;
  private retiredForRefresh = false;
  private closed = false;
  private nativeFallback = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  private closeWaiters: (() => void)[] = [];
  private state: DirectBonjourState;

  constructor(
    private readonly target: PublicTarget,
    private readonly report: (state: DirectBonjourState) => void = () => {},
    private readonly dependencies: {
      createWorker?: (input: WorkerInput) => PublisherWorker;
      resolveNativeHelper?: () => string | undefined;
      createNativeWorker?: (helperPath: string, input: WorkerInput) => PublisherWorker;
      platform?: NodeJS.Platform;
      retryDelayMs?: number;
      shutdownGraceMs?: number;
      startupTimeoutMs?: number;
    } = {},
  ) {
    this.state = {
      version: 1,
      hostId: target.hostId,
      hostPid: process.pid,
      port: target.port,
      generation: 0,
      phase: 'starting',
      checkedAt: Date.now(),
      localPublicationOnly: true,
    };
  }

  snapshot(): DirectBonjourState {
    return structuredClone(this.state);
  }

  setAddresses(addresses: readonly string[]): void {
    if (this.closed) return;
    const next = [...new Set(addresses)].sort();
    if (
      next.length === this.addresses.length &&
      next.every((address, i) => address === this.addresses[i])
    )
      return;
    this.addresses = next;
    if (this.worker) {
      this.retire(this.worker, true);
      return;
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.start();
  }

  private update(change: Partial<DirectBonjourState>): void {
    this.state = { ...this.state, ...change, checkedAt: Date.now() };
    try {
      this.report(this.snapshot());
    } catch {
      /* A diagnostic sink cannot own recovery. */
    }
  }

  start(): void {
    if (this.closed || this.worker || this.retryTimer) return;
    const addresses = this.addresses;
    if (!addresses.length) {
      this.update({ phase: 'waiting-addresses', instanceName: undefined, retryAt: undefined });
      return;
    }
    const instanceName = directBonjourInstanceName(this.target, randomUUID().slice(0, 8));
    const host = /^[a-f0-9-]{36}$/i.test(this.target.hostId)
      ? this.target.hostId
      : createHash('sha256').update(this.target.hostId).digest('hex').slice(0, 32);
    const input = { ...this.target, instanceName, dnsHost: `codex-${host}.local`, addresses };
    this.retiring = false;
    this.retiredForRefresh = false;
    this.update({
      generation: this.state.generation + 1,
      phase: 'starting',
      instanceName,
      retryAt: undefined,
    });
    const platform = this.dependencies.platform ?? process.platform;
    const nativeHelper =
      platform === 'win32' &&
      !this.nativeFallback &&
      process.env.HOST_AGENT_DIRECT_BONJOUR_NATIVE !== '0' &&
      (!this.dependencies.createWorker || this.dependencies.createNativeWorker)
        ? (this.dependencies.resolveNativeHelper?.() ??
          resolveBundledWindowsNativeHelper('agent-hub-win-helper.exe'))
        : undefined;
    let usingNative = false;
    let announcedThisRun = false;
    let failedThisRun = false;
    let worker: PublisherWorker;
    try {
      if (nativeHelper) {
        usingNative = true;
        worker =
          this.dependencies.createNativeWorker?.(nativeHelper, input) ??
          new WindowsNativeMdnsWorker(nativeHelper, input);
      } else {
        worker =
          this.dependencies.createWorker?.(input) ??
          new Worker(new URL('./direct-bonjour-worker.js', import.meta.url), { workerData: input });
      }
    } catch {
      if (usingNative) this.nativeFallback = true;
      this.update({ lastFailureCode: 'MDNS_WORKER_START_FAILED' });
      this.retry(usingNative);
      return;
    }
    this.worker = worker;
    this.startupTimer = setTimeout(() => {
      if (this.worker !== worker || announcedThisRun || this.retiring || this.closed) return;
      failedThisRun = true;
      if (usingNative) this.nativeFallback = true;
      this.update({ lastFailureCode: 'MDNS_ANNOUNCEMENT_TIMEOUT' });
      this.retire(worker);
    }, this.dependencies.startupTimeoutMs ?? 12_000);
    this.startupTimer.unref();
    worker.on('message', (message: unknown) => {
      if (
        this.worker !== worker ||
        this.retiring ||
        this.closed ||
        !message ||
        typeof message !== 'object'
      )
        return;
      const value = message as Record<string, unknown>;
      if (value.instanceName !== instanceName) return;
      if (value.phase === 'probing' || value.phase === 'announced-local') {
        if (value.phase === 'announced-local') {
          announcedThisRun = true;
          clearTimeout(this.startupTimer);
          this.startupTimer = undefined;
        }
        this.update({ phase: value.phase });
      } else if (value.phase === 'failed') {
        failedThisRun = true;
        clearTimeout(this.startupTimer);
        this.startupTimer = undefined;
        if (usingNative && !announcedThisRun) this.nativeFallback = true;
        const code = directBonjourFailureCode(value.code);
        this.update({ lastFailureCode: code });
        this.retire(worker);
      }
    });
    worker.on('error', () => {
      if (this.worker !== worker) return;
      failedThisRun = true;
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
      if (usingNative && !announcedThisRun) this.nativeFallback = true;
      this.update({ lastFailureCode: 'MDNS_WORKER_FAILED' });
      this.retire(worker);
    });
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
      clearTimeout(this.stopTimer);
      this.stopTimer = undefined;
      const wasRefreshRetirement = this.retiredForRefresh;
      this.worker = undefined;
      this.retiring = false;
      this.retiredForRefresh = false;
      const nativeUnexpectedFailure =
        usingNative &&
        !announcedThisRun &&
        !this.closed &&
        (failedThisRun || !wasRefreshRetirement || (typeof code === 'number' && code !== 0));
      if (nativeUnexpectedFailure) this.nativeFallback = true;
      if (this.closed) {
        this.update({ phase: 'closed', retryAt: undefined });
        for (const resolve of this.closeWaiters.splice(0)) resolve();
      } else if (addresses !== this.addresses) {
        this.start();
      } else {
        this.retry(nativeUnexpectedFailure);
      }
    });
    worker.unref();
  }

  private retry(immediateFallback = false): void {
    if (this.closed || this.worker || this.retryTimer) return;
    const delay = immediateFallback
      ? (this.dependencies.retryDelayMs ?? 50)
      : (this.dependencies.retryDelayMs ??
        Math.min(60_000, 10_000 * 2 ** Math.min(this.state.generation - 1, 3)));
    this.update({ phase: 'retry-wait', retryAt: Date.now() + delay });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.start();
    }, delay);
    this.retryTimer.unref();
  }

  private retire(worker: PublisherWorker, forAddressRefresh = false): void {
    if (this.worker !== worker) return;
    if (forAddressRefresh) this.retiredForRefresh = true;
    if (this.retiring) return;
    this.retiring = true;
    clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
    this.update({ phase: 'closing', retryAt: undefined });
    try {
      worker.postMessage({ kind: 'close' });
    } catch {
      /* Exit remains the retirement barrier. */
    }
    if (this.worker !== worker) return;
    this.stopTimer = setTimeout(() => {
      void worker.terminate().catch(() => {
        if (this.worker === worker)
          this.update({
            phase: 'stop-unconfirmed',
            lastFailureCode: 'MDNS_WORKER_STOP_UNCONFIRMED',
          });
      });
    }, this.dependencies.shutdownGraceMs ?? 2000);
    this.stopTimer.unref();
  }

  close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    if (!this.worker) {
      this.update({ phase: 'closed', retryAt: undefined });
      return Promise.resolve();
    }
    const waiting = new Promise<void>((resolve) => this.closeWaiters.push(resolve));
    this.retire(this.worker);
    return waiting;
  }
}
