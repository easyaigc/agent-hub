import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentInstallStateDto, InstallableAgentId } from '../shared/ipc-contract.js';

const ALLOWED_INSTALLER_HOSTS = new Set<string>([
  'qiniucloud.51easyai.com',
  '51easyai.com',
  'www.51easyai.com',
  'storage.googleapis.com',
  'antigravity.google',
  'edgedl.me.gvt1.com',
  'persistent.oaistatic.com',
  'openai.com',
  'chatgpt.com',
]);

const EASYWORK_FEED_BASE = 'https://qiniucloud.51easyai.com/easywork-desktop/auto-update/release';
const CODEX_MAC_DMG_URL =
  'https://persistent.oaistatic.com/sidekick/public/ChatGPT_Desktop_public_latest.dmg';
const ANTIGRAVITY_DOWNLOAD_PAGE = 'https://antigravity.google/download';

interface ResolvedInstallerPackage {
  agentId: InstallableAgentId;
  displayName: string;
  version?: string;
  filename?: string;
  sizeBytes?: number;
  sha512Base64?: string;
  downloadUrl?: string;
  officialPageUrl: string;
  supportsDirectDownload: boolean;
  platformLabel: string;
}

function assertAllowedHttpsUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || !ALLOWED_INSTALLER_HOSTS.has(parsed.hostname)) {
    throw new Error(`拒绝访问非官方安装源：${parsed.hostname}`);
  }
  return parsed;
}

function sanitizeFilename(raw: string): string {
  const base = basename(raw)
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .trim();
  if (!base || base === '.' || base === '..') return 'installer.bin';
  return base;
}

function currentPlatformLabel(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'macOS (Apple Silicon)' : 'macOS (Intel)';
  }
  if (platform === 'win32') {
    return arch === 'arm64' ? 'Windows (ARM64)' : 'Windows (x64)';
  }
  return `${platform} (${arch})`;
}

async function fetchTextHttps(
  rawUrl: string,
  timeoutMs = 12_000,
  redirectsLeft = 4,
): Promise<string> {
  const url = assertAllowedHttpsUrl(rawUrl);
  return await new Promise<string>((resolveReq, rejectReq) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'User-Agent': 'AgentHubHostManager/0.1',
          Accept: 'text/html,text/yaml,text/plain,*/*',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          void fetchTextHttps(nextUrl, timeoutMs, redirectsLeft - 1)
            .then(resolveReq)
            .catch(rejectReq);
          return;
        }
        if (status !== 200) {
          res.resume();
          rejectReq(new Error(`安装源返回 HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => resolveReq(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      rejectReq(new Error('获取安装包信息超时'));
    });
    req.on('error', rejectReq);
    req.end();
  });
}

async function headContentLengthHttps(
  rawUrl: string,
  timeoutMs = 8_000,
): Promise<number | undefined> {
  const url = assertAllowedHttpsUrl(rawUrl);
  return await new Promise<number | undefined>((resolveReq) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: `${url.pathname}${url.search}`,
        method: 'HEAD',
        headers: { 'User-Agent': 'AgentHubHostManager/0.1' },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        const len = Number(res.headers['content-length']);
        resolveReq(Number.isFinite(len) && len > 0 ? len : undefined);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolveReq(undefined);
    });
    req.on('error', () => resolveReq(undefined));
    req.end();
  });
}

function parseEasyWorkYaml(
  yaml: string,
  ext: '.dmg' | '.exe',
): {
  version?: string;
  fileUrl?: string;
  sizeBytes?: number;
  sha512Base64?: string;
} {
  const versionMatch = /^version:\s*['"]?([^'"\r\n]+)['"]?$/m.exec(yaml);
  const files: Array<{ url: string; size?: number; sha512?: string }> = [];
  let current: { url: string; size?: number; sha512?: string } | undefined;
  for (const line of yaml.split(/\r?\n/)) {
    const urlMatch = /^\s*-\s+url:\s*['"]?([^'"\r\n]+)['"]?$/.exec(line);
    if (urlMatch?.[1]) {
      current = { url: urlMatch[1].trim() };
      files.push(current);
      continue;
    }
    const sizeMatch = /^\s+size:\s*(\d+)$/.exec(line);
    if (sizeMatch?.[1] && current) {
      current.size = Number.parseInt(sizeMatch[1], 10);
      continue;
    }
    const shaMatch = /^\s+sha512:\s*['"]?([^'"\r\n]+)['"]?$/.exec(line);
    if (shaMatch?.[1] && current) {
      current.sha512 = shaMatch[1].trim();
    }
  }
  const picked = files.find((f) => f.url.toLowerCase().endsWith(ext));
  return {
    ...(versionMatch?.[1] ? { version: versionMatch[1].trim() } : {}),
    ...(picked?.url ? { fileUrl: picked.url } : {}),
    ...(picked?.size ? { sizeBytes: picked.size } : {}),
    ...(picked?.sha512 ? { sha512Base64: picked.sha512 } : {}),
  };
}

export class AgentInstallerManager {
  private readonly states = new Map<InstallableAgentId, AgentInstallStateDto>();
  private readonly resolved = new Map<InstallableAgentId, ResolvedInstallerPackage>();
  private readonly savedPaths = new Map<InstallableAgentId, string>();
  private readonly activeAborts = new Map<InstallableAgentId, AbortController>();
  private readonly downloadsDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;

  constructor(
    private readonly options: {
      downloadsDir?: string;
      platform?: NodeJS.Platform;
      arch?: string;
      openInstallerPath?: (filePath: string) => Promise<void>;
      openExternalUrl?: (url: string) => Promise<void>;
      onStateChanged?: (state: AgentInstallStateDto) => void;
    } = {},
  ) {
    this.downloadsDir = options.downloadsDir ?? join(homedir(), 'Downloads');
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    for (const id of ['codex', 'antigravity', 'easywork'] as const) {
      this.states.set(id, this.initialState(id));
    }
  }

  private displayName(agentId: InstallableAgentId): string {
    if (agentId === 'codex') return 'Codex';
    if (agentId === 'antigravity') return 'Antigravity';
    return 'EasyWork';
  }

  private officialPage(agentId: InstallableAgentId): string {
    if (agentId === 'codex') return 'https://openai.com/chatgpt/download/';
    if (agentId === 'antigravity') return ANTIGRAVITY_DOWNLOAD_PAGE;
    return 'https://51easyai.com/easywork/download';
  }

  private initialState(agentId: InstallableAgentId): AgentInstallStateDto {
    const supportsDirect =
      agentId === 'antigravity'
        ? this.platform === 'darwin' || this.platform === 'win32'
        : agentId === 'easywork'
          ? (this.platform === 'darwin' && this.arch === 'arm64') ||
            (this.platform === 'win32' && this.arch === 'x64')
          : this.platform === 'darwin';
    return {
      agentId,
      displayName: this.displayName(agentId),
      phase: 'idle',
      supportsDirectDownload: supportsDirect,
      officialPageUrl: this.officialPage(agentId),
      platformLabel: currentPlatformLabel(this.platform, this.arch),
      percent: 0,
      transferredBytes: 0,
      totalBytes: 0,
      bytesPerSecond: 0,
    };
  }

  private updateState(
    agentId: InstallableAgentId,
    patch: Partial<Omit<AgentInstallStateDto, 'errorMessage'>> & {
      errorMessage?: string | undefined;
    },
  ): AgentInstallStateDto {
    const prev = this.states.get(agentId) ?? this.initialState(agentId);
    const { errorMessage, ...rest } = patch;
    const next: AgentInstallStateDto = { ...prev, ...rest };
    if ('errorMessage' in patch) {
      if (errorMessage === undefined) delete next.errorMessage;
      else next.errorMessage = errorMessage;
    }
    this.states.set(agentId, next);
    this.options.onStateChanged?.(next);
    return next;
  }

  getAllStates(): Record<InstallableAgentId, AgentInstallStateDto> {
    return {
      codex: this.states.get('codex') ?? this.initialState('codex'),
      antigravity: this.states.get('antigravity') ?? this.initialState('antigravity'),
      easywork: this.states.get('easywork') ?? this.initialState('easywork'),
    };
  }

  private async resolvePackage(agentId: InstallableAgentId): Promise<ResolvedInstallerPackage> {
    const platformLabel = currentPlatformLabel(this.platform, this.arch);
    const officialPageUrl = this.officialPage(agentId);

    if (agentId === 'easywork') {
      const folder =
        this.platform === 'darwin' && this.arch === 'arm64'
          ? 'macos-arm64'
          : this.platform === 'win32' && this.arch === 'x64'
            ? 'windows-x64'
            : null;
      if (!folder) {
        return {
          agentId,
          displayName: 'EasyWork',
          officialPageUrl,
          supportsDirectDownload: false,
          platformLabel,
        };
      }
      const feedFile = folder === 'macos-arm64' ? 'latest-mac.yml' : 'latest.yml';
      const ext = folder === 'macos-arm64' ? '.dmg' : '.exe';
      const yaml = await fetchTextHttps(`${EASYWORK_FEED_BASE}/${folder}/${feedFile}`);
      const parsed = parseEasyWorkYaml(yaml, ext);
      if (!parsed.fileUrl) {
        throw new Error('未在 EasyWork 官方发布源中找到当前平台安装包');
      }
      const encoded = parsed.fileUrl
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      return {
        agentId,
        displayName: 'EasyWork',
        ...(parsed.version ? { version: parsed.version } : {}),
        filename: sanitizeFilename(parsed.fileUrl),
        ...(parsed.sizeBytes ? { sizeBytes: parsed.sizeBytes } : {}),
        ...(parsed.sha512Base64 ? { sha512Base64: parsed.sha512Base64 } : {}),
        downloadUrl: `${EASYWORK_FEED_BASE}/${folder}/${encoded}`,
        officialPageUrl,
        supportsDirectDownload: true,
        platformLabel,
      };
    }

    if (agentId === 'antigravity') {
      const targetSegment =
        this.platform === 'darwin'
          ? this.arch === 'arm64'
            ? 'darwin-arm/Antigravity.dmg'
            : 'darwin-x64/Antigravity.dmg'
          : this.platform === 'win32'
            ? this.arch === 'arm64'
              ? 'windows-arm/Antigravity-arm64.exe'
              : 'windows-x64/Antigravity-x64.exe'
            : null;
      if (!targetSegment) {
        return {
          agentId,
          displayName: 'Antigravity',
          officialPageUrl,
          supportsDirectDownload: false,
          platformLabel,
        };
      }
      const html = await fetchTextHttps(ANTIGRAVITY_DOWNLOAD_PAGE);
      const pattern = new RegExp(
        `https://storage\\.googleapis\\.com/antigravity-public/antigravity-hub/([0-9.]+-[0-9]+)/${targetSegment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      );
      const match = pattern.exec(html);
      if (!match?.[0]) {
        return {
          agentId,
          displayName: 'Antigravity',
          officialPageUrl,
          supportsDirectDownload: false,
          platformLabel,
        };
      }
      const downloadUrl = match[0];
      const version = match[1]?.split('-')[0];
      const sizeBytes = await headContentLengthHttps(downloadUrl);
      const filename = sanitizeFilename(basename(new URL(downloadUrl).pathname));
      return {
        agentId,
        displayName: 'Antigravity',
        ...(version ? { version } : {}),
        filename,
        ...(sizeBytes ? { sizeBytes } : {}),
        downloadUrl,
        officialPageUrl,
        supportsDirectDownload: true,
        platformLabel,
      };
    }

    // Codex (ChatGPT Desktop)
    if (this.platform === 'darwin') {
      const sizeBytes = await headContentLengthHttps(CODEX_MAC_DMG_URL);
      return {
        agentId: 'codex',
        displayName: 'Codex',
        filename: 'ChatGPT_Desktop_latest.dmg',
        ...(sizeBytes ? { sizeBytes } : {}),
        downloadUrl: CODEX_MAC_DMG_URL,
        officialPageUrl,
        supportsDirectDownload: true,
        platformLabel,
      };
    }
    return {
      agentId: 'codex',
      displayName: 'Codex',
      officialPageUrl,
      supportsDirectDownload: false,
      platformLabel,
    };
  }

  async resolveInstaller(agentId: InstallableAgentId): Promise<AgentInstallStateDto> {
    const existing = this.states.get(agentId);
    if (existing?.phase === 'downloading' || existing?.phase === 'verifying') {
      return existing;
    }
    this.updateState(agentId, { phase: 'resolving', errorMessage: undefined });
    try {
      const pkg = await this.resolvePackage(agentId);
      this.resolved.set(agentId, pkg);
      return this.updateState(agentId, {
        phase: 'idle',
        ...(pkg.version ? { version: pkg.version } : {}),
        ...(pkg.filename ? { filename: pkg.filename } : {}),
        ...(pkg.sizeBytes ? { sizeBytes: pkg.sizeBytes } : {}),
        supportsDirectDownload: pkg.supportsDirectDownload,
        officialPageUrl: pkg.officialPageUrl,
        platformLabel: pkg.platformLabel,
        errorMessage: undefined,
      });
    } catch (error) {
      return this.updateState(agentId, {
        phase: 'error',
        errorMessage: error instanceof Error ? error.message : '无法解析官方安装包',
      });
    }
  }

  async startInstall(agentId: InstallableAgentId): Promise<AgentInstallStateDto> {
    const current = this.states.get(agentId);
    if (current?.phase === 'downloading' || current?.phase === 'verifying') {
      return current;
    }
    let pkg = this.resolved.get(agentId);
    if (!pkg) {
      await this.resolveInstaller(agentId);
      pkg = this.resolved.get(agentId);
    }
    if (!pkg || !pkg.supportsDirectDownload || !pkg.downloadUrl || !pkg.filename) {
      if (this.options.openExternalUrl) {
        await this.options.openExternalUrl(this.officialPage(agentId));
      }
      return this.updateState(agentId, {
        phase: 'idle',
        errorMessage: undefined,
      });
    }

    mkdirSync(this.downloadsDir, { recursive: true });
    const finalPath = join(this.downloadsDir, pkg.filename);
    const partPath = `${finalPath}.part`;
    rmSync(partPath, { force: true });

    const abortController = new AbortController();
    this.activeAborts.set(agentId, abortController);
    this.updateState(agentId, {
      phase: 'downloading',
      percent: 0,
      transferredBytes: 0,
      totalBytes: pkg.sizeBytes ?? 0,
      bytesPerSecond: 0,
      errorMessage: undefined,
    });

    try {
      await this.streamDownload(
        pkg.downloadUrl,
        partPath,
        pkg.sizeBytes ?? 0,
        pkg.sha512Base64,
        abortController.signal,
        (progress) => {
          this.updateState(agentId, {
            phase: 'downloading',
            percent: progress.percent,
            transferredBytes: progress.transferredBytes,
            totalBytes: progress.totalBytes,
            bytesPerSecond: progress.bytesPerSecond,
          });
        },
        () => {
          this.updateState(agentId, { phase: 'verifying', percent: 100 });
        },
      );
      if (existsSync(finalPath)) rmSync(finalPath, { force: true });
      renameSync(partPath, finalPath);
      this.savedPaths.set(agentId, finalPath);

      const completed = this.updateState(agentId, {
        phase: 'completed',
        percent: 100,
        savedFilename: pkg.filename,
        errorMessage: undefined,
      });
      if (this.options.openInstallerPath) {
        await this.options.openInstallerPath(finalPath);
      }
      return completed;
    } catch (error) {
      rmSync(partPath, { force: true });
      if (abortController.signal.aborted) {
        return this.updateState(agentId, {
          phase: 'idle',
          percent: 0,
          transferredBytes: 0,
          bytesPerSecond: 0,
          errorMessage: undefined,
        });
      }
      return this.updateState(agentId, {
        phase: 'error',
        errorMessage: error instanceof Error ? error.message : '安装包下载失败',
      });
    } finally {
      this.activeAborts.delete(agentId);
    }
  }

  cancelInstall(agentId: InstallableAgentId): AgentInstallStateDto {
    const ac = this.activeAborts.get(agentId);
    if (ac) ac.abort();
    return this.updateState(agentId, {
      phase: 'idle',
      percent: 0,
      transferredBytes: 0,
      bytesPerSecond: 0,
      errorMessage: undefined,
    });
  }

  async openDownloadedFile(agentId: InstallableAgentId): Promise<{ opened: boolean }> {
    const filePath = this.savedPaths.get(agentId);
    if (!filePath || !existsSync(filePath)) {
      throw new Error('尚未找到已下载的安装包，请重新点击立即安装');
    }
    if (this.options.openInstallerPath) {
      await this.options.openInstallerPath(filePath);
    }
    return { opened: true };
  }

  async openOfficialPage(agentId: InstallableAgentId): Promise<{ opened: boolean }> {
    const url = this.officialPage(agentId);
    assertAllowedHttpsUrl(url);
    if (this.options.openExternalUrl) {
      await this.options.openExternalUrl(url);
    }
    return { opened: true };
  }

  private async streamDownload(
    rawUrl: string,
    destPartPath: string,
    knownSize: number,
    expectedSha512Base64: string | undefined,
    signal: AbortSignal,
    onProgress: (p: {
      percent: number;
      transferredBytes: number;
      totalBytes: number;
      bytesPerSecond: number;
    }) => void,
    onVerifying: () => void,
    redirectsLeft = 5,
  ): Promise<void> {
    const url = assertAllowedHttpsUrl(rawUrl);
    return await new Promise<void>((resolveDl, rejectDl) => {
      if (signal.aborted) {
        rejectDl(new Error('DOWNLOAD_ABORTED'));
        return;
      }
      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: url.hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          headers: { 'User-Agent': 'AgentHubHostManager/0.1' },
          timeout: 30_000,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
            res.resume();
            const nextUrl = new URL(res.headers.location, url).toString();
            void this.streamDownload(
              nextUrl,
              destPartPath,
              knownSize,
              expectedSha512Base64,
              signal,
              onProgress,
              onVerifying,
              redirectsLeft - 1,
            )
              .then(resolveDl)
              .catch(rejectDl);
            return;
          }
          if (status !== 200) {
            res.resume();
            rejectDl(new Error(`下载安装包失败（HTTP ${status}）`));
            return;
          }
          const headerLen = Number(res.headers['content-length']);
          const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : knownSize;
          const out = createWriteStream(destPartPath, { mode: 0o600 });
          const hasher = expectedSha512Base64 ? createHash('sha512') : null;
          let transferred = 0;
          const startedAt = Date.now();
          let lastEmit = 0;

          const abortHandler = () => {
            req.destroy();
            out.destroy();
            rejectDl(new Error('DOWNLOAD_ABORTED'));
          };
          signal.addEventListener('abort', abortHandler, { once: true });

          res.on('data', (chunk: Buffer) => {
            transferred += chunk.length;
            hasher?.update(chunk);
            const now = Date.now();
            if (now - lastEmit >= 160) {
              lastEmit = now;
              const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
              const percent =
                totalBytes > 0 ? Math.min(99, Math.round((transferred / totalBytes) * 100)) : 0;
              onProgress({
                percent,
                transferredBytes: transferred,
                totalBytes,
                bytesPerSecond: Math.round(transferred / elapsedSec),
              });
            }
          });
          res.pipe(out);
          out.on('finish', () => {
            signal.removeEventListener('abort', abortHandler);
            if (hasher && expectedSha512Base64) {
              onVerifying();
              const actual = hasher.digest('base64');
              if (actual !== expectedSha512Base64) {
                rejectDl(new Error('安装包 SHA-512 完整性校验未通过'));
                return;
              }
            }
            resolveDl();
          });
          out.on('error', (err) => {
            signal.removeEventListener('abort', abortHandler);
            rejectDl(err);
          });
          res.on('error', (err) => {
            signal.removeEventListener('abort', abortHandler);
            out.destroy();
            rejectDl(err);
          });
        },
      );
      req.on('timeout', () => {
        req.destroy();
        rejectDl(new Error('下载连接超时'));
      });
      req.on('error', rejectDl);
      req.end();
    });
  }
}
