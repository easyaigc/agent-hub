import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Bonjour } from 'bonjour-service';
import { machineRuntimeTargetKey, type RuntimeTarget } from '@codex-manage/protocol';
import type { DiscoverySessionDto, PeerComputerDto, PeerRouteDto } from '../shared/ipc-contract.js';
import { redactDiagnosticText } from '../shared/redaction.js';

export interface ProbedHostDescriptor {
  version: 1;
  agentId: 'codex';
  name: string;
  target: RuntimeTarget;
  fingerprint: string;
  endpoints: string[];
  connectionMode?: 'host-key';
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
            const raw = JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            ) as Partial<ProbedHostDescriptor>;
            if (
              raw.version !== 1 ||
              raw.agentId !== 'codex' ||
              typeof raw.name !== 'string' ||
              !raw.target ||
              typeof raw.target.hostId !== 'string' ||
              typeof raw.target.workspaceId !== 'string' ||
              typeof raw.target.runtimeId !== 'string' ||
              typeof raw.fingerprint !== 'string'
            ) {
              throw Object.assign(new Error('对端公开描述格式无效'), {
                code: 'INVALID_DESCRIPTOR',
              });
            }
            if (raw.fingerprint.toLowerCase() !== tlsPeerFingerprint) {
              throw Object.assign(
                new Error('公开描述声明的证书指纹与实际 TLS 证书不一致，疑似伪造响应'),
                {
                  code: 'TLS_FINGERPRINT_SPOOF',
                },
              );
            }
            finish(undefined, {
              version: 1,
              agentId: 'codex',
              name: raw.name,
              target: raw.target,
              fingerprint: tlsPeerFingerprint,
              endpoints: Array.isArray(raw.endpoints)
                ? raw.endpoints.filter((e): e is string => typeof e === 'string')
                : [endpointUrl],
              ...(raw.connectionMode === 'host-key' ? { connectionMode: 'host-key' } : {}),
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

    const dto: PeerComputerDto = {
      id: machineId,
      agentId: 'codex',
      name: descriptor.name,
      target: {
        agentId: 'codex',
        hostId: descriptor.target.hostId,
        workspaceId: descriptor.target.workspaceId,
        runtimeId: descriptor.target.runtimeId,
      },
      connectionMode: descriptor.connectionMode === 'host-key' ? 'host-key' : 'automatic',
      fingerprint: descriptor.tlsPeerFingerprint,
      certificateChanged: false,
      routes: [...routesMap.values()],
      discoveryStatus,
      reachabilityStatus: 'reachable',
      connectionStatus: 'disconnected',
      authorizationStatus: 'unpaired',
      capabilities: [],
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

  private async runMacNwBrowserCheck(signal: AbortSignal, durationMs: number): Promise<void> {
    if (process.platform !== 'darwin') return;
    const helper =
      this.options.nwHelperPath ??
      join(import.meta.dirname, '../../dist/native/nw-bonjour-browser');
    if (!existsSync(helper)) return;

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
    const probeEndpoint = (ep: string) => {
      if (seenEndpoints.has(ep) || controller.signal.aborted || gen !== this.generation) return;
      seenEndpoints.add(ep);
      void probeHttpsHostDescriptor(ep, {
        allowLoopback: this.options.allowLoopback ?? false,
        signal: controller.signal,
        timeoutMs: 3_500,
      })
        .then((desc) => {
          this.mergeProbedDescriptor(desc, 'discovered', gen);
        })
        .catch(() => {
          /* Candidate hint failed verification; never promote unverified mDNS entries. */
        });
    };

    const browser = bonjour.find({ type: 'codex-host' }, (service) => {
      if (controller.signal.aborted || gen !== this.generation) return;
      const addresses = (service.addresses ?? []).filter((addr) =>
        isAllowedPrivateHostAddress(addr, this.options.allowLoopback ?? false),
      );
      for (const addr of addresses) {
        const host = addr.includes(':') ? `[${addr}]` : addr;
        probeEndpoint(`https://${host}:${service.port}`);
      }
    });

    // Also re-probe known/saved endpoints in parallel.
    for (const ep of this.options.extraProbeEndpoints?.() ?? []) {
      probeEndpoint(ep);
    }

    const nwPromise = this.runMacNwBrowserCheck(controller.signal, Math.min(durationMs, 4_500));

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

    try {
      browser.stop();
      bonjour.destroy();
    } catch {
      /* Cleanup best effort. */
    }
    await nwPromise.catch(() => {});

    if (gen === this.generation) {
      this.scanning = false;
      this.finishedAt = new Date().toISOString();
      if (this.permissionStatus !== 'policy_denied') {
        this.message =
          this.candidates.size > 0
            ? `已核验 ${this.candidates.size} 台局域网 Host`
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
        `扫描已停止，保留已核验的 ${this.candidates.size} 台候选`,
      );
      this.options.onUpdate?.();
    }
    return this.snapshot();
  }
}
