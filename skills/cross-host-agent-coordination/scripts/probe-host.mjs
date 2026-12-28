import { parseArgs } from 'node:util';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { get as httpsGet } from 'node:https';
import { X509Certificate } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

class ProbeError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const requireValue = (condition, code) => {
  if (!condition) throw new ProbeError(code);
};
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const uuid = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);

async function privateFile(path) {
  const stat = await lstat(path);
  requireValue(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      (process.platform === 'win32' || !(stat.mode & 0o077)) &&
      (process.getuid === undefined || stat.uid === process.getuid()),
    'UNSAFE_PRIVATE_FILE',
  );
  if (process.platform === 'win32') {
    const helper = [
      new URL(
        '../assets/codex-manage/packages/codex-adapter/windows/private-state.ps1',
        import.meta.url,
      ),
      new URL('../../../packages/codex-adapter/windows/private-state.ps1', import.meta.url),
    ]
      .map((url) => fileURLToPath(url))
      .find(existsSync);
    requireValue(helper, 'WINDOWS_PRIVATE_STATE_HELPER_REQUIRED');
    try {
      execFileSync(
        join(
          process.env.SystemRoot ?? 'C:\\Windows',
          'System32/WindowsPowerShell/v1.0/powershell.exe',
        ),
        // This probe also runs standalone, without the compiled Adapter.
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'RemoteSigned',
          '-File',
          helper,
          '-Action',
          'check',
          '-Path',
          path,
        ],
        {
          stdio: 'pipe',
          timeout: 15_000,
          windowsHide: true,
          env: Object.fromEntries(
            Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH'),
          ),
        },
      );
    } catch (error) {
      if (/\bPSSecurityException\b/.test(String(error.stderr)))
        throw new ProbeError('WINDOWS_SCRIPT_EXECUTION_BLOCKED');
      throw new ProbeError('UNSAFE_PRIVATE_FILE');
    }
  }
  return readFile(path, 'utf8');
}

async function directTransport(stateDirectory, certificate) {
  const pem = await readFile(certificate ?? join(stateDirectory, 'direct-discovery', 'cert.pem'));
  const pinned = new X509Certificate(pem).fingerprint256;
  const transport = (url, options) =>
    new Promise((resolve, reject) => {
      httpsGet(
        url,
        {
          ca: pem,
          allowPartialTrustChain: true,
          checkServerIdentity(_hostname, peer) {
            if (peer.fingerprint256 !== pinned) return new ProbeError('WRONG_CERTIFICATE');
          },
          signal: options.signal,
          headers: { ...options.headers, 'Accept-Encoding': 'gzip' },
        },
        (response) => {
          const gzip = response.headers['content-encoding'] === 'gzip';
          const body = gzip ? response.pipe(createGunzip()) : response;
          if (gzip) response.on('error', (error) => body.destroy(error));
          resolve(
            new Response(Readable.toWeb(body), {
              status: response.statusCode,
              headers: response.headers,
            }),
          );
        },
      ).once('error', reject);
    });
  return { transport, fingerprint: pinned.replaceAll(':', '').toLowerCase() };
}

/** Read only our HTTP contracts. Never reads or modifies Codex history or wire state. */
export async function probeHost({ endpoint, stateDirectory, direct = false, certificate }) {
  let base;
  try {
    base = new URL(endpoint);
  } catch {
    throw new ProbeError('INVALID_ENDPOINT');
  }
  requireValue(
    !base.username &&
      !base.password &&
      !base.search &&
      !base.hash &&
      ['/', ''].includes(base.pathname) &&
      (base.protocol === 'https:' ||
        (base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))),
    'HTTPS_REQUIRED_EXCEPT_LOOPBACK',
  );
  const token = (await privateFile(join(stateDirectory, 'access-token'))).trim();
  requireValue(token.length >= 32 && !/\s/.test(token), 'INVALID_TOKEN_FILE');
  const state = JSON.parse(await privateFile(join(stateDirectory, 'runtime.json')));
  requireValue(object(state) && uuid(state.hostId), 'INVALID_LOCAL_HOST_ID');
  requireValue(!direct || base.protocol === 'https:', 'DIRECT_HTTPS_REQUIRED');
  requireValue(!certificate || direct, 'CERTIFICATE_REQUIRES_DIRECT');
  const pinned = direct ? await directTransport(stateDirectory, certificate) : undefined;
  const transport = pinned?.transport ?? fetch;
  const request = (path, authenticated) =>
    transport(new URL(path, base), {
      method: 'GET',
      redirect: 'error',
      headers: authenticated ? { Authorization: 'Bearer ' + token } : {},
      signal: AbortSignal.timeout(15_000),
    });
  let descriptor;
  if (pinned) {
    const description = await request('/host', false);
    requireValue(description.status === 200, 'DIRECT_DESCRIPTION_UNAVAILABLE');
    descriptor = await description.json();
    requireValue(
      descriptor.version === 1 &&
        descriptor.agentId === 'codex' &&
        descriptor.target?.agentId === 'codex' &&
        descriptor.target.hostId === state.hostId &&
        descriptor.target.workspaceId === state.hostId &&
        descriptor.target.runtimeId === 'desktop-runtime' &&
        descriptor.fingerprint?.toLowerCase() === pinned.fingerprint,
      'WRONG_DIRECT_TARGET',
    );
  }
  const unauthenticated = await request('/healthz', false);
  await unauthenticated.body?.cancel();
  requireValue(unauthenticated.status === 401, 'AUTHENTICATION_NOT_ENFORCED');
  const healthResponse = await request('/healthz', true);
  requireValue(healthResponse.status === 200, 'AUTHENTICATED_HEALTH_FAILED');
  const health = await healthResponse.json();
  requireValue(
    object(health) &&
      health.service === 'host-agent' &&
      health.status === 'ok' &&
      health.protocolVersion === '0.1',
    'INCOMPATIBLE_HEALTH',
  );
  const workspaceResponse = await request('/v1/workspace', true);
  requireValue(workspaceResponse.status === 200, 'WORKSPACE_FAILED');
  const workspace = await workspaceResponse.json();
  requireValue(object(workspace) && workspace.hostId === state.hostId, 'WRONG_HOST');
  if (descriptor)
    requireValue(
      workspace.readTarget?.agentId === descriptor.target.agentId &&
        workspace.readTarget.hostId === descriptor.target.hostId &&
        workspace.readTarget.workspaceId === descriptor.target.workspaceId &&
        workspace.readTarget.runtimeId === descriptor.target.runtimeId,
      'WRONG_WORKSPACE_TARGET',
    );
  requireValue(workspace.connectionMode === 'desktop-runtime', 'ORIGINAL_DESKTOP_REQUIRED');
  requireValue(
    Array.isArray(workspace.projects) &&
      Array.isArray(workspace.threads) &&
      Array.isArray(workspace.capabilities) &&
      workspace.capabilities.every((value) => typeof value === 'string'),
    'INCOMPATIBLE_WORKSPACE',
  );
  return {
    status: 'passed',
    checkedAt: new Date().toISOString(),
    endpoint: base.origin,
    hostId: workspace.hostId,
    connectionMode: workspace.connectionMode,
    https: base.protocol === 'https:',
    trust: pinned ? 'direct-certificate' : base.protocol === 'https:' ? 'system' : 'loopback',
    workspaceContentEncoding: workspaceResponse.headers.get('content-encoding') ?? 'identity',
    authenticationEnforced: true,
    hostIdentityMatched: true,
    indexedProjects: workspace.projects.length,
    indexedThreads: workspace.threads.length,
    advertisedCapabilities: workspace.capabilities,
    acceptance: {
      originalOwnerControls: 'not-tested',
      desktopCreationAndOpen: 'not-tested',
      desktopVisualRendering: 'not-tested',
      physicalIPhoneCrossNetwork: 'not-tested',
      twoPhysicalComputers: 'not-tested',
    },
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      endpoint: { type: 'string', default: 'http://127.0.0.1:8794' },
      direct: { type: 'boolean' },
      certificate: { type: 'string' },
      'state-dir': { type: 'string' },
      report: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'Usage: node probe-host.mjs --state-dir /path/to/private/state [--endpoint https://host] [--direct [--certificate /path/to/cert.pem]] [--report /path/to/new/private-report.json]',
    );
    return;
  }
  requireValue(values['state-dir'], 'STATE_DIRECTORY_REQUIRED');
  const report = await probeHost({
    endpoint: values.endpoint,
    stateDirectory: resolve(values['state-dir']),
    direct: values.direct,
    certificate: values.certificate,
  });
  const output = JSON.stringify(report, null, 2);
  // A new private file only; never overwrite a state file, token or verification record.
  if (values.report)
    await writeFile(resolve(values.report), output + '\n', { mode: 0o600, flag: 'wx' });
  console.log(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    // Network/server errors may include paths, URLs or private content. Emit only a stable code.
    console.error(
      JSON.stringify({
        status: 'failed',
        error: error instanceof ProbeError ? error.code : 'PROBE_FAILED',
      }),
    );
    process.exitCode = 1;
  });
}
