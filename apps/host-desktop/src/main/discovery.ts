import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { Bonjour } from 'bonjour-service';
import { machineRuntimeTargetKey, type RuntimeTarget } from '@codex-manage/protocol';
import type {
  DiscoverySessionDto,
  PeerComputerDto,
  PeerPlatform,
  PeerRouteDto,
} from '../shared/ipc-contract.js';
import { redactDiagnosticText } from '../shared/redaction.js';

export function inferPeerPlatform(input: {
  explicitPlatform?: unknown;
  name?: string;
  isLocalMachine?: boolean;
}): PeerPlatform {
  if (
    input.explicitPlatform === 'darwin' ||
    input.explicitPlatform === 'win32' ||
    input.explicitPlatform === 'linux'
  ) {
    return input.explicitPlatform;
  }
  if (input.isLocalMachine) {
    if (
      process.platform === 'darwin' ||
      process.platform === 'win32' ||
      process.platform === 'linux'
    ) {
      return process.platform;
    }
  }
  const n = (input.name ?? '').trim();
  if (/mac\s?mini|macbook|imac|mac\s?studio|mac\s?pro|macos|darwin|apple/i.test(n)) {
    return 'darwin';
  }
  if (/windows|win32|win64|laptop-[a-z0-9]+|desktop-[a-z0-9]+|surface|thinkpad|\bpc\b/i.test(n)) {
    return 'win32';
  }
  if (/ubuntu|debian|fedora|archlinux|\blinux\b/i.test(n)) {
    return 'linux';
  }
  return 'unknown';
}

export interface ProbedHostDescriptor {
  version: 1;
  agentId: 'codex' | 'easywork';
  name: string;
  platform?: PeerPlatform;
  target: RuntimeTarget;
  fingerprint: string;
  endpoints: string[];
  connectionMode?: 'host-key' | 'easywork-native';
  easyWorkPairing?: 'automatic' | 'code';
  supportsAntigravity?: boolean;
  tlsPeerFingerprint: string;
  endpointUsed: string;
}

const MAX_DESCRIPTOR_BYTES = 32_768;

/**
 * Validates that an IP address belongs to a permitted private LAN range
 * (RFC1918 IPv4, Tailscale CGNAT 100.64.0.0/10, or ULA IPv6 fc00::/7).
 * Loopback is permitted ONLY when allowLoopback is explicitly enabled (isolated acceptance).
 */
export function isAllowedPrivateHostAddress(address: string, allowLoopback = false): boolean {
  const host = address.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const kind = isIP(host);
  if (kind === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    if (a === 127) return allowLoopback;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT
    return false;
  }
  if (kind === 6) {
    const lower = host.toLowerCase();
    if (lower === '::1') return allowLoopback;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
    if (lower.startsWith('fe80:')) return false; // Reject ambiguous link-local without scoped interface
    return false;
  }
  // Hostnames (e.g. Tailscale *.ts.net) are allowed only over HTTPS system trust or explicit manual entry
  return host.endsWith('.ts.net') || host.endsWith('.local');
}

export function classifyRouteKind(endpoint: string): 'lan' | 'tailscale' | 'manual' {
  try {
    const url = new URL(endpoint);
    if (
      url.hostname.endsWith('.ts.net') ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(url.hostname)
    ) {
      return 'tailscale';
    }
    return 'lan';
  } catch {
    return 'manual';
  }
}

/**
 * Probes GET /host over direct HTTPS (no redirects, no proxy, bounded response size),
 * extracting the REAL TLS peer certificate SHA-256 and verifying it matches the descriptor!
 */
export async function probeHttpsHostDescriptor(
  endpointUrl: string,
  options: { timeoutMs?: number; allowLoopback?: boolean; signal?: AbortSignal } = {},
): Promise<ProbedHostDescriptor> {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('仅允许使用 HTTPS 地址探测 Host，请将地址改为以 https:// 开头'), {
      code: 'HTTPS_REQUIRED',
    });
  }
  if (!isAllowedPrivateHostAddress(parsed.hostname, options.allowLoopback ?? false)) {
    throw Object.assign(new Error(`地址 ${parsed.hostname} 不在受支持的私有局域网或尾网范围内`), {
      code: 'DISALLOWED_ADDRESS',
    });
  }

  const timeoutMs = options.timeoutMs ?? 4_000;
  return await new Promise<ProbedHostDescriptor>((resolveProbe, rejectProbe) => {
    let settled = false;
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port ? Number(parsed.port) : 443,
        path: '/host',
        method: 'GET',
        // Always perform a fresh TLS handshake so real peer X.509 certificate is verified every time.
        agent: false,
        rejectUnauthorized: false,
        headers: {
          Accept: 'application/json',
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
          req.destroy();
          finish(Object.assign(new Error('拒绝探测重定向响应'), { code: 'REDIRECT_REJECTED' }));
          return;
        }
        if (res.statusCode !== 200) {
          req.destroy();
          finish(
            Object.assign(new Error(`Host 探测返回异常状态 ${res.statusCode}`), {
              code: 'HTTP_ERROR',
            }),
          );
          return;
        }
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
          finish(
            Object.assign(new Error('无法获取对端真实 TLS 证书'), { code: 'MISSING_TLS_CERT' }),
          );
          return;
        }
        const tlsPeerFingerprint = x509.fingerprint256.replaceAll(':', '').toLowerCase();

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_DESCRIPTOR_BYTES) {
            req.destroy();
            finish(
              Object.assign(new Error('Host 公开描述超出大小限制'), {
                code: 'DESCRIPTOR_TOO_LARGE',
              }),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              version?: unknown;
              agentId?: unknown;
              name?: unknown;
              displayName?: unknown;
              target?: {
                agentId?: unknown;
                hostId?: unknown;
                workspaceId?: unknown;
                runtimeId?: unknown;
                desktopDeviceId?: unknown;
              };
              fingerprint?: unknown;
              endpoints?: unknown;
              connectionMode?: unknown;
              supportedAgents?: unknown;
              platform?: unknown;
            };
            const agyHeader = String(res.headers['x-agent-hub-antigravity'] ?? '').trim();
            const platformHeader = String(res.headers['x-agent-hub-platform'] ?? '').trim();
            const explicitPlatform =
              typeof raw.platform === 'string' && raw.platform.trim()
                ? raw.platform.trim()
                : platformHeader || undefined;
            const supportsAntigravity =
              agyHeader === '1' ||
              agyHeader.toLowerCase() === 'true' ||
              (Array.isArray(raw.supportedAgents) &&
                raw.supportedAgents.some(
                  (entry) => typeof entry === 'string' && entry.toLowerCase() === 'antigravity',
                ));

            const isCodex =
              raw.version === 1 &&
              raw.agentId === 'codex' &&
              typeof raw.name === 'string' &&
              raw.target &&
              typeof raw.target.hostId === 'string' &&
              typeof raw.target.workspaceId === 'string' &&
              typeof raw.target.runtimeId === 'string' &&
              typeof raw.fingerprint === 'string';

            const isEasyWork =
              raw.version === 1 &&
              (raw.agentId === 'easywork' ||
                (raw.target && typeof raw.target.desktopDeviceId === 'string')) &&
              typeof raw.fingerprint === 'string';

            if (!isCodex && !isEasyWork) {
              throw Object.assign(new Error('对端公开描述格式无效'), {
                code: 'INVALID_DESCRIPTOR',
              });
            }
            if ((raw.fingerprint as string).toLowerCase() !== tlsPeerFingerprint) {
              throw Object.assign(
                new Error('公开描述声明的证书指纹与实际 TLS 证书不一致，疑似伪造响应'),
                {
                  code: 'TLS_FINGERPRINT_SPOOF',
                },
              );
            }

            if (isEasyWork && !isCodex) {
              const devId = String(
                raw.target?.desktopDeviceId ??
                  raw.target?.hostId ??
                  tlsPeerFingerprint.slice(0, 16),
              );
              const displayName =
                typeof raw.displayName === 'string' && raw.displayName.trim()
                  ? raw.displayName.trim()
                  : typeof raw.name === 'string' && raw.name.trim()
                    ? raw.name.trim()
                    : `EasyWork (${parsed.hostname})`;
              finish(undefined, {
                version: 1,
                agentId: 'easywork',
                name: displayName,
                platform: inferPeerPlatform({ explicitPlatform, name: displayName }),
                target: {
                  agentId: 'easywork',
                  hostId: devId,
                  workspaceId:
                    typeof raw.target?.workspaceId === 'string' ? raw.target.workspaceId : devId,
                  runtimeId:
                    typeof raw.target?.runtimeId === 'string'
                      ? raw.target.runtimeId
                      : 'easywork-host',
                },
                fingerprint: tlsPeerFingerprint,
                endpoints: Array.isArray(raw.endpoints)
                  ? raw.endpoints.filter((e): e is string => typeof e === 'string')
                  : [endpointUrl],
                connectionMode: 'easywork-native',
                ...(raw.connectionMode === 'automatic' || raw.connectionMode === 'code'
                  ? { easyWorkPairing: raw.connectionMode }
                  : {}),
                tlsPeerFingerprint,
                endpointUsed: `${parsed.protocol}//${parsed.host}`,
              });
              return;
            }

            finish(undefined, {
              version: 1,
              agentId: 'codex',
              name: raw.name as string,
              platform: inferPeerPlatform({ explicitPlatform, name: raw.name as string }),
              target: {
                agentId: 'codex',
                hostId: raw.target!.hostId as string,
                workspaceId: raw.target!.workspaceId as string,
                runtimeId: raw.target!.runtimeId as string,
              },
              fingerprint: tlsPeerFingerprint,
              endpoints: Array.isArray(raw.endpoints)
                ? raw.endpoints.filter((e): e is string => typeof e === 'string')
                : [endpointUrl],
              ...(raw.connectionMode === 'host-key' ? { connectionMode: 'host-key' } : {}),
              ...(supportsAntigravity ? { supportsAntigravity: true } : {}),
              tlsPeerFingerprint,
              endpointUsed: `${parsed.protocol}//${parsed.host}`,
            });
          } catch (error) {
            finish(error instanceof Error ? error : new Error('解析 Host 描述失败'));
          }
        });
      },
    );

    const finish = (err?: Error, value?: ProbedHostDescriptor) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      if (err) rejectProbe(err);
      else resolveProbe(value!);
    };

    const onAbort = () => {
      req.destroy();
      finish(Object.assign(new Error('探测已取消'), { code: 'ABORTED' }));
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy();
      finish(Object.assign(new Error('Host 探测超时'), { code: 'TIMEOUT' }));
    });
    req.on('error', (err) => finish(err));
    req.end();
  });
}

/**
 * Bounded LAN discovery controller with monotonic generation fencing,
 * cancellable scans preserving discovered results, macOS NWBrowser PolicyDenied detection,
 * and machine-identity grouping across LAN & Tailscale routes.
 */
export class LanDiscoveryController {
  private generation = 0;
  private scanning = false;
  private abortController: AbortController | null = null;
  private permissionStatus: DiscoverySessionDto['permissionStatus'] = 'unknown';
  private startedAt: string | undefined;
  private finishedAt: string | undefined;
  private message: string | undefined;
  private readonly candidates = new Map<string, PeerComputerDto>();

  constructor(
    private readonly options: {
      nwHelperPath?: string;
      allowLoopback?: boolean;
      getLocalHostId?: () => string | null;
      extraProbeEndpoints?: () => string[];
      onUpdate?: () => void;
    } = {},
  ) {}

  snapshot(): DiscoverySessionDto {
    return {
      scanning: this.scanning,
      generation: this.generation,
      permissionStatus: this.permissionStatus,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
      ...(this.finishedAt ? { finishedAt: this.finishedAt } : {}),
      ...(this.message ? { message: this.message } : {}),
      candidates: [...this.candidates.values()],
    };
  }

  private mergeProbedDescriptor(
    descriptor: ProbedHostDescriptor,
    discoveryStatus: PeerComputerDto['discoveryStatus'],
    gen: number,
    hintAntigravity = false,
  ): PeerComputerDto | null {
    if (gen !== this.generation && discoveryStatus === 'discovered') return null; // Drop stale generation!
    const machineId = machineRuntimeTargetKey(descriptor.target);
    const existing = this.candidates.get(machineId);
    const routesMap = new Map<string, PeerRouteDto>();
    for (const r of existing?.routes ?? []) routesMap.set(r.endpoint, r);
    const allEndpoints = [descriptor.endpointUsed, ...descriptor.endpoints];
    const now = new Date().toISOString();
    for (const ep of allEndpoints) {
      if (!ep.startsWith('https://')) continue;
      const verifiedAt = ep === descriptor.endpointUsed ? now : routesMap.get(ep)?.lastVerifiedAt;
      routesMap.set(ep, {
        kind: classifyRouteKind(ep),
        endpoint: ep,
        ...(verifiedAt ? { lastVerifiedAt: verifiedAt } : {}),
        active: ep === descriptor.endpointUsed,
      });
    }
    const localHostId = this.options.getLocalHostId?.() ?? null;
    const isLocalMachine = Boolean(
      descriptor.agentId === 'codex' && localHostId && descriptor.target.hostId === localHostId,
    );
    const supportsAntigravity = Boolean(
      existing?.supportsAntigravity || descriptor.supportsAntigravity || hintAntigravity,
    );

    const platform = inferPeerPlatform({
      explicitPlatform:
        descriptor.platform && descriptor.platform !== 'unknown'
          ? descriptor.platform
          : existing?.platform,
      name: descriptor.name,
      isLocalMachine,
    });

    const dto: PeerComputerDto = {
      id: machineId,
      agentId: descriptor.agentId,
      name: descriptor.name,
      platform,
      ...(isLocalMachine ? { isLocalMachine: true } : {}),
      ...(supportsAntigravity ? { supportsAntigravity: true } : {}),
      target: {
        agentId: descriptor.agentId,
        hostId: descriptor.target.hostId,
        workspaceId: descriptor.target.workspaceId,
        runtimeId: descriptor.target.runtimeId,
      },
      connectionMode:
        descriptor.connectionMode === 'easywork-native'
          ? 'easywork-native'
          : descriptor.connectionMode === 'host-key'
            ? 'host-key'
            : 'automatic',
      ...(descriptor.easyWorkPairing ? { easyWorkPairing: descriptor.easyWorkPairing } : {}),
      fingerprint: descriptor.tlsPeerFingerprint,
      certificateChanged: false,
      routes: [...routesMap.values()],
      discoveryStatus,
      reachabilityStatus: 'reachable',
      connectionStatus: 'disconnected',
      authorizationStatus: 'unpaired',
      capabilities: supportsAntigravity ? ['antigravity:desktop:v1'] : [],
      lastVerifiedAt: now,
    };
    this.candidates.set(machineId, dto);
    this.options.onUpdate?.();
    return dto;
  }

  async probeManual(endpointUrl: string): Promise<PeerComputerDto> {
    const desc = await probeHttpsHostDescriptor(endpointUrl, {
      allowLoopback: this.options.allowLoopback ?? false,
      timeoutMs: 5_000,
    });
    const merged = this.mergeProbedDescriptor(desc, 'manual', this.generation);
    if (!merged) throw new Error('探测结果已过期');
    return merged;
  }

  private resolveNwHelperPath(): string | null {
    const candidates = [
      this.options.nwHelperPath,
      typeof process.resourcesPath === 'string'
        ? join(process.resourcesPath, 'nw-bonjour-browser')
        : undefined,
      join(import.meta.dirname, '../../dist/native/nw-bonjour-browser'),
    ].filter((p): p is string => typeof p === 'string' && p.length > 0);
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }

  private async runMacNwBrowserCheck(signal: AbortSignal, durationMs: number): Promise<void> {
    if (process.platform !== 'darwin') return;
    const helper = this.resolveNwHelperPath();
    if (!helper) return;

    await new Promise<void>((resolveHelper) => {
      const child = spawn(helper, ['_codex-host._tcp', String(Math.ceil(durationMs / 1000))], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const onAbort = () => {
        child.kill('SIGTERM');
        resolveHelper();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      let buf = '';
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let idx: number;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const ev = JSON.parse(line) as { event?: string; message?: string };
            if (ev.event === 'policyDenied') {
              this.permissionStatus = 'policy_denied';
              this.message = '当前受 macOS 本地网络权限限制，请在系统设置授权后重新扫描';
              this.options.onUpdate?.();
            } else if (ev.event === 'ready' && this.permissionStatus !== 'policy_denied') {
              this.permissionStatus = 'granted';
              this.options.onUpdate?.();
            }
          } catch {
            /* Ignore malformed line. */
          }
        }
      });
      child.on('close', () => {
        signal.removeEventListener('abort', onAbort);
        resolveHelper();
      });
      child.on('error', () => {
        signal.removeEventListener('abort', onAbort);
        resolveHelper();
      });
    });
  }

  /** Runs a bounded `/usr/bin/dns-sd` command on macOS and returns collected stdout before timeout/abort. */
  private async runBoundedDnsSd(
    args: string[],
    timeoutMs: number,
    signal: AbortSignal,
    stopPattern?: RegExp,
  ): Promise<string> {
    if (process.platform !== 'darwin' || signal.aborted) return '';
    return await new Promise<string>((resolveOut) => {
      let out = '';
      let done = false;
      const child = spawn('/usr/bin/dns-sd', args, { stdio: ['ignore', 'pipe', 'ignore'] });
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        resolveOut(out);
      };
      const onAbort = () => finish();
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(finish, timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (stopPattern && stopPattern.test(out)) {
          setTimeout(finish, 120);
        }
      });
      child.on('close', finish);
      child.on('error', finish);
    });
  }

  /**
   * Native macOS Bonjour discovery via system `mDNSResponder` (`/usr/bin/dns-sd`),
   * discovering both `_codex-host._tcp` (including `antigravity=1` TXT hosts) and `_easywork-host._tcp`.
   */
  private async runMacNativeDnsSdDiscovery(
    signal: AbortSignal,
    probeEndpoint: (ep: string, hintAntigravity?: boolean) => void,
  ): Promise<void> {
    if (process.platform !== 'darwin' || signal.aborted) return;
    const serviceTypes = ['_codex-host._tcp', '_easywork-host._tcp'];
    const instances: Array<{ type: string; name: string }> = [];

    await Promise.all(
      serviceTypes.map(async (svcType) => {
        const out = await this.runBoundedDnsSd(['-B', svcType, 'local.'], 1_600, signal);
        const escaped = svcType.replace(/\./g, '\\.');
        const re = new RegExp(`${escaped}\\.\\s+(.+)$`);
        const seenNames = new Set<string>();
        for (const line of out.split(/\r?\n/)) {
          if (!/\bAdd\b/.test(line)) continue;
          const m = re.exec(line);
          if (!m?.[1]) continue;
          const name = m[1].trim();
          if (name && !seenNames.has(name)) {
            seenNames.add(name);
            instances.push({ type: svcType, name });
          }
        }
      }),
    );

    if (signal.aborted || instances.length === 0) return;

    await Promise.all(
      instances.slice(0, 24).map(async ({ type, name }) => {
        if (signal.aborted) return;
        const lookupOut = await this.runBoundedDnsSd(
          ['-L', name, type, 'local.'],
          1_400,
          signal,
          /can be reached at \S+:\d+/,
        );
        const reachMatch = /can be reached at (\S+):(\d+)/.exec(lookupOut);
        if (!reachMatch?.[1] || !reachMatch[2]) return;
        const host = reachMatch[1].replace(/\.+$/, '');
        const port = Number(reachMatch[2]);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
        const hintAntigravity = /\bantigravity=(?:1|true)\b/i.test(lookupOut);

        // Probe .local hostname directly AND resolve private IPv4 addresses via dns-sd -G v4
        if (host.endsWith('.local')) {
          probeEndpoint(`https://${host}:${port}`, hintAntigravity);
        }
        const addrOut = await this.runBoundedDnsSd(
          ['-G', 'v4', host],
          1_200,
          signal,
          /\b(?:10|172|192|100)\.\d+\.\d+\.\d+\b/,
        );
        const ipMatches = addrOut.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [];
        for (const ip of ipMatches) {
          if (isAllowedPrivateHostAddress(ip, this.options.allowLoopback ?? false)) {
            probeEndpoint(`https://${ip}:${port}`, hintAntigravity);
          }
        }
      }),
    );
  }

  /**
   * Collects live private-LAN neighbor IPs from the OS ARP table (bounded 1s timeout, read-only)
   * so active Windows/macOS peers (even when mDNS multicast is filtered) are probed in <300ms.
   */
  private async readArpNeighborIps(signal: AbortSignal): Promise<string[]> {
    if (this.options.allowLoopback || signal.aborted) return [];
    const cmd = process.platform === 'win32' ? 'arp' : '/usr/sbin/arp';
    const args = process.platform === 'win32' ? ['-a'] : ['-an'];
    return await new Promise<string[]>((resolveArp) => {
      let stdout = '';
      let settled = false;
      const done = (ips: string[]) => {
        if (settled) return;
        settled = true;
        resolveArp(ips);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      } catch {
        done([]);
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        done([]);
      }, 1_000);
      const onAbort = () => {
        clearTimeout(timer);
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        done([]);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < 65_536) stdout += chunk.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        done([]);
      });
      child.on('close', () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const ips = new Set<string>();
        for (const line of stdout.split(/\r?\n/)) {
          if (line.includes('(incomplete)') || line.includes('ff:ff:ff:ff:ff:ff')) continue;
          const matches = line.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g) ?? [];
          for (const ip of matches) {
            if (ip.endsWith('.255') || ip.endsWith('.0')) continue;
            if (
              isAllowedPrivateHostAddress(ip, false) &&
              (ip.startsWith('192.168.') ||
                ip.startsWith('10.') ||
                /^172\.(1[6-9]|2\d|3[01])\./.test(ip))
            ) {
              ips.add(ip);
            }
          }
        }
        done([...ips]);
      });
    });
  }

  /**
   * Bounded RFC1918 local `/24` LAN sweep for Codex/Antigravity (:8796) and EasyWork (:4319)
   * matching iOS OfficeHostDiscovery, prioritizing local IPs and active OS ARP neighbors first,
   * then sweeping all `:8796` peers at high concurrency before `:4319`.
   */
  private async runBoundedLanSubnetSweep(
    signal: AbortSignal,
    probeEndpointAsync: (ep: string) => Promise<void>,
  ): Promise<void> {
    if (this.options.allowLoopback || signal.aborted) return;
    const ifaces = networkInterfaces();
    const localIps: string[] = [];
    const subnetPrefixes = new Set<string>();

    for (const entries of Object.values(ifaces)) {
      for (const entry of entries ?? []) {
        if (entry.family !== 'IPv4' || entry.internal) continue;
        if (!isAllowedPrivateHostAddress(entry.address, false)) continue;
        localIps.push(entry.address);
        // Only sweep RFC1918 LAN /24 (not CGNAT 100.64/10 VPN pools)
        if (
          entry.address.startsWith('192.168.') ||
          entry.address.startsWith('10.') ||
          /^172\.(1[6-9]|2\d|3[01])\./.test(entry.address)
        ) {
          const prefix = entry.address.split('.').slice(0, 3).join('.');
          if (subnetPrefixes.size < 2) subnetPrefixes.add(prefix);
        }
      }
    }

    const arpIps = await this.readArpNeighborIps(signal);
    if (signal.aborted) return;

    const orderedSet = new Set<string>();
    const addTarget = (ep: string) => {
      if (!orderedSet.has(ep)) orderedSet.add(ep);
    };

    // Priority 1: this machine's own private IPs
    for (const ip of localIps) {
      addTarget(`https://${ip}:8796`);
      addTarget(`https://${ip}:4319`);
    }
    // Priority 2: live ARP neighbors on LAN (finds Windows/macOS peers in <300ms)
    for (const ip of arpIps) {
      addTarget(`https://${ip}:8796`);
      addTarget(`https://${ip}:4319`);
    }
    // Priority 3: sweep all remaining /24 on :8796 first (Codex + Antigravity), then :4319 (EasyWork)
    for (const port of [8796, 4319]) {
      for (const prefix of subnetPrefixes) {
        for (let hostOctet = 1; hostOctet <= 254; hostOctet += 1) {
          const ip = `${prefix}.${hostOctet}`;
          addTarget(`https://${ip}:${port}`);
        }
      }
    }

    const targets = [...orderedSet];
    let cursor = 0;
    const concurrency = 64;
    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      while (!signal.aborted) {
        const idx = cursor++;
        if (idx >= targets.length) break;
        await probeEndpointAsync(targets[idx]!);
      }
    });
    await Promise.all(workers);
  }

  async startScan(durationMs = 6_000): Promise<DiscoverySessionDto> {
    this.stopScan();
    const gen = ++this.generation;
    const controller = new AbortController();
    this.abortController = controller;
    this.scanning = true;
    this.startedAt = new Date().toISOString();
    this.finishedAt = undefined;
    this.message = '正在扫描局域网 Host...';
    this.options.onUpdate?.();

    const bonjour = new Bonjour();
    const seenEndpoints = new Set<string>();
    let bonjourRemoteAttempts = 0;
    let bonjourHostUnreachCount = 0;
    const probeEndpointAsync = async (
      ep: string,
      hintAntigravity = false,
      timeoutMs = 1_800,
      fromBonjour = false,
    ): Promise<void> => {
      if (seenEndpoints.has(ep) || controller.signal.aborted || gen !== this.generation) return;
      seenEndpoints.add(ep);
      if (fromBonjour) bonjourRemoteAttempts += 1;
      try {
        const desc = await probeHttpsHostDescriptor(ep, {
          allowLoopback: this.options.allowLoopback ?? false,
          signal: controller.signal,
          timeoutMs,
        });
        this.mergeProbedDescriptor(desc, 'discovered', gen, hintAntigravity);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (fromBonjour && (code === 'EHOSTUNREACH' || code === 'EPERM' || code === 'EACCES')) {
          bonjourHostUnreachCount += 1;
        }
        /* Candidate hint failed verification; never promote unverified entries. */
      }
    };
    const probeEndpoint = (ep: string, hintAntigravity = false, fromBonjour = false) => {
      void probeEndpointAsync(ep, hintAntigravity, 3_000, fromBonjour);
    };

    const codexBrowser = bonjour.find({ type: 'codex-host' }, (service) => {
      if (controller.signal.aborted || gen !== this.generation) return;
      const hintAgy =
        String((service.txt as Record<string, unknown> | undefined)?.antigravity ?? '') === '1';
      const addresses = (service.addresses ?? []).filter((addr) =>
        isAllowedPrivateHostAddress(addr, this.options.allowLoopback ?? false),
      );
      for (const addr of addresses) {
        const host = addr.includes(':') ? `[${addr}]` : addr;
        probeEndpoint(`https://${host}:${service.port}`, hintAgy, true);
      }
    });
    const easyWorkBrowser = bonjour.find({ type: 'easywork-host' }, (service) => {
      if (controller.signal.aborted || gen !== this.generation) return;
      const addresses = (service.addresses ?? []).filter((addr) =>
        isAllowedPrivateHostAddress(addr, this.options.allowLoopback ?? false),
      );
      for (const addr of addresses) {
        const host = addr.includes(':') ? `[${addr}]` : addr;
        probeEndpoint(`https://${host}:${service.port}`, false, true);
      }
    });

    // Also re-probe known/saved endpoints in parallel.
    for (const ep of this.options.extraProbeEndpoints?.() ?? []) {
      probeEndpoint(ep);
    }

    const nwPromise = this.runMacNwBrowserCheck(controller.signal, Math.min(durationMs, 4_500));
    const dnsSdPromise = this.runMacNativeDnsSdDiscovery(controller.signal, (ep, hintAgy) =>
      probeEndpoint(ep, hintAgy, true),
    );
    const subnetPromise = this.runBoundedLanSubnetSweep(controller.signal, (ep) =>
      probeEndpointAsync(ep, false, 650, false),
    );

    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(() => resolveWait(), Math.max(1_000, Math.min(durationMs, 15_000)));
      controller.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolveWait();
        },
        { once: true },
      );
    });

    // Abort any remaining slow subnet probes cleanly once scan window completes
    controller.abort();
    try {
      codexBrowser.stop();
      easyWorkBrowser.stop();
      bonjour.destroy();
    } catch {
      /* Cleanup best effort. */
    }
    await Promise.allSettled([nwPromise, dnsSdPromise, subnetPromise]);

    if (gen === this.generation) {
      this.scanning = false;
      this.finishedAt = new Date().toISOString();
      if (
        process.platform === 'darwin' &&
        bonjourRemoteAttempts > 0 &&
        bonjourHostUnreachCount > 0 &&
        [...this.candidates.values()].every((c) => c.isLocalMachine)
      ) {
        this.permissionStatus = 'policy_denied';
        this.message =
          '已发现其他局域网广播但被 macOS 本地网络权限拦截，请在「系统设置 → 隐私与安全性 → 本地网络」开启权限后重新扫描';
      } else if (this.permissionStatus !== 'policy_denied') {
        this.message =
          this.candidates.size > 0
            ? `已核验 ${this.candidates.size} 个局域网服务`
            : '扫描完成，当前局域网未发现可核验的 Host';
      }
      this.options.onUpdate?.();
    }
    return this.snapshot();
  }

  stopScan(): DiscoverySessionDto {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.scanning) {
      this.scanning = false;
      this.finishedAt = new Date().toISOString();
      this.message = redactDiagnosticText(
        `扫描已停止，保留已核验的 ${this.candidates.size} 个候选服务`,
      );
      this.options.onUpdate?.();
    }
    return this.snapshot();
  }
}
