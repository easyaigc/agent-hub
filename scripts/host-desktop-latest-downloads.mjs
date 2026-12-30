import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  PRODUCTION_ALLOWED_RELEASE_HOSTS,
  PRODUCTION_LATEST_DOWNLOAD_URLS,
  PRODUCTION_RELEASE_BASE_URL,
  PRODUCTION_RELEASE_FEED_URL,
  PRODUCTION_RELEASE_TAG_BASE_URL,
  PRODUCTION_TRUST_ANCHORS,
} from '../apps/host-desktop/src/main/release-trust-config.ts';
import { verifySignedReleaseManifest } from '../packages/service-runtime/dist/release-manifest.js';
import { requiredDesktopReleaseAssets } from './host-desktop-release-assets.mjs';

export const PRODUCTION_OSS_BUCKET = 'wangbo0808';
export const PRODUCTION_OSS_ENDPOINT = 'https://oss-cn-shanghai.aliyuncs.com';
export const PRODUCTION_OSS_ORIGIN_BASE_URL = 'https://wangbo0808.oss-cn-shanghai.aliyuncs.com';
export const PRODUCTION_OBJECT_PREFIX = 'agent-hub/host-desktop';

const PRODUCTION_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const SAFE_OBJECT_KEY_RE = /^[A-Za-z0-9._/-]+$/u;

export const LATEST_INSTALLER_TARGETS = [
  {
    id: 'darwin-arm64',
    platform: 'darwin',
    arch: 'arm64',
    kind: 'dmg',
    pathSegment: 'macos-arm64',
    latestName: 'latest.dmg',
    extension: '.dmg',
  },
  {
    id: 'win32-x64',
    platform: 'win32',
    arch: 'x64',
    kind: 'setup-exe',
    pathSegment: 'windows-x64',
    latestName: 'latest.exe',
    extension: '.exe',
  },
];

export function normalizeStableTag(input) {
  if (typeof input !== 'string') {
    throw new Error('Only official stable versions (x.y.z or vx.y.z) can have a latest link');
  }
  const trimmed = input.trim();
  const version = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  if (!PRODUCTION_VERSION_RE.test(version)) {
    throw new Error('Only official stable versions (x.y.z or vx.y.z) can have a latest link');
  }
  return `v${version}`;
}

export function compareProductionSemver(left, right) {
  const leftMatch = PRODUCTION_VERSION_RE.exec(left);
  const rightMatch = PRODUCTION_VERSION_RE.exec(right);
  if (!leftMatch || !rightMatch) {
    throw new Error('Invalid production SemVer for comparison');
  }
  for (let index = 1; index <= 3; index += 1) {
    const delta = Number(leftMatch[index]) - Number(rightMatch[index]);
    if (delta !== 0) return delta;
  }
  return 0;
}

export function buildContentDisposition(filename) {
  if (typeof filename !== 'string' || !filename || /[\\/\r\n?#%"]/u.test(filename)) {
    throw new Error('Invalid installer filename for Content-Disposition');
  }
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${filename}"; filename*=UTF-8''${encoded}`;
}

export function encodeOssObjectKey(key) {
  return key
    .replace(/^\/+/u, '')
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function latestInstallerPlan(target, payload, options = {}) {
  const officialTarget = LATEST_INSTALLER_TARGETS.find((item) => item.id === target?.id);
  if (!officialTarget) {
    throw new Error('Only official stable installers can have a latest link');
  }
  if (
    !payload ||
    payload.channel !== 'stable' ||
    typeof payload.appVersion !== 'string' ||
    !PRODUCTION_VERSION_RE.test(payload.appVersion) ||
    payload.tag !== `v${payload.appVersion}`
  ) {
    throw new Error('Only official stable installers can have a latest link');
  }

  const verifiedAssets = requiredDesktopReleaseAssets(payload, payload.tag);
  const matching = verifiedAssets.filter(
    (asset) =>
      asset.platform === officialTarget.platform &&
      asset.arch === officialTarget.arch &&
      asset.kind === officialTarget.kind,
  );
  const asset = matching[0];
  if (
    matching.length !== 1 ||
    !asset ||
    !asset.filename.endsWith(officialTarget.extension) ||
    !asset.filename.includes(payload.appVersion) ||
    /[\\/\r\n?#%"]/u.test(asset.filename)
  ) {
    throw new Error('Expected a single versioned installer in the target release manifest');
  }

  const objectPrefix = (options.objectPrefix ?? PRODUCTION_OBJECT_PREFIX).replace(
    /^\/+|\/+$/gu,
    '',
  );
  const publicBaseUrl = options.publicBaseUrl ?? PRODUCTION_RELEASE_BASE_URL;
  const originBaseUrl = (options.originBaseUrl ?? PRODUCTION_OSS_ORIGIN_BASE_URL).replace(
    /\/+$/gu,
    '',
  );

  const key = `${objectPrefix}/${officialTarget.pathSegment}/${officialTarget.latestName}`;
  const source = `${objectPrefix}/releases/${payload.tag}/${asset.filename}`;
  if (!SAFE_OBJECT_KEY_RE.test(key) || !SAFE_OBJECT_KEY_RE.test(source)) {
    throw new Error('Unsafe OSS object key');
  }

  const url = new URL(`${officialTarget.pathSegment}/${officialTarget.latestName}`, publicBaseUrl)
    .href;
  if (!options.publicBaseUrl && PRODUCTION_LATEST_DOWNLOAD_URLS[officialTarget.id] !== url) {
    throw new Error(`Latest URL mismatch with trust config for ${officialTarget.id}`);
  }

  return {
    id: officialTarget.id,
    tag: payload.tag,
    version: payload.appVersion,
    extension: officialTarget.extension,
    asset,
    objectPrefix,
    key,
    source,
    url,
    originFile: `${originBaseUrl}/${encodeOssObjectKey(source)}`,
    originFeed: `${originBaseUrl}/${encodeOssObjectKey(`${objectPrefix}/host-desktop-manifest-v1.json`)}`,
    disposition: buildContentDisposition(asset.filename),
  };
}

export function parsePreviousTargetVersion(previousKey, plan) {
  if (typeof previousKey !== 'string') return null;
  const releasesPrefix = `${plan.objectPrefix}/releases/`;
  if (!previousKey.startsWith(releasesPrefix)) return null;
  const rest = previousKey.slice(releasesPrefix.length);
  const slashIndex = rest.indexOf('/');
  if (slashIndex <= 0 || rest.indexOf('/', slashIndex + 1) !== -1) return null;
  const tagSegment = rest.slice(0, slashIndex);
  const filename = rest.slice(slashIndex + 1);
  if (
    !tagSegment.startsWith('v') ||
    !PRODUCTION_VERSION_RE.test(tagSegment.slice(1)) ||
    !filename ||
    filename.includes('..') ||
    !filename.endsWith(plan.extension)
  ) {
    return null;
  }
  const version = tagSegment.slice(1);
  if (!filename.includes(version)) return null;
  return version;
}

async function readLink(store, key) {
  try {
    return (await store.getSymlink(key)).targetName;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'NoSuchKey') {
      return undefined;
    }
    throw new Error('Cannot read existing OSS link. Refusing to replace an unknown object', {
      cause: error,
    });
  }
}

export async function switchLatestLink(store, plan, confirmCurrent) {
  const previous = await readLink(store, plan.key);
  if (previous && previous !== plan.source) {
    const previousVersion = parsePreviousTargetVersion(previous, plan);
    if (!previousVersion || compareProductionSemver(previousVersion, plan.version) >= 0) {
      throw new Error('Refusing unrelated, conflicting or newer latest link');
    }
  }
  await confirmCurrent();
  if (previous === plan.source) return 'unchanged';
  try {
    await store.putSymlink(plan.key, plan.source, {
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': plan.disposition,
        ...(!previous ? { 'x-oss-forbid-overwrite': 'true' } : {}),
      },
    });
  } catch {
    // An interrupted PUT may have succeeded. Reconcile once, never replay it.
    if ((await readLink(store, plan.key)) === plan.source) return 'reconciled';
    throw new Error('Latest link PUT failed or is unconfirmed. Check OSS permissions and state');
  }
  if ((await readLink(store, plan.key)) !== plan.source) {
    throw new Error('Latest link readback mismatch');
  }
  return 'updated';
}

export function signAliyunOssV1({
  method,
  contentMd5 = '',
  contentType = '',
  date,
  ossHeaders = {},
  canonicalResource,
  accessKeyId,
  accessKeySecret,
}) {
  const canonicalOssHeaders = Object.entries(ossHeaders)
    .map(([key, value]) => [key.toLowerCase().trim(), String(value).trim()])
    .filter(([key]) => key.startsWith('x-oss-'))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}:${value}\n`)
    .join('');

  const stringToSign = [
    method.toUpperCase(),
    contentMd5,
    contentType,
    date,
    `${canonicalOssHeaders}${canonicalResource}`,
  ].join('\n');

  const signature = createHmac('sha1', accessKeySecret).update(stringToSign).digest('base64');
  return `OSS ${accessKeyId}:${signature}`;
}

function parseOssErrorCode(xmlBody) {
  const match = /<Code>([^<]+)<\/Code>/u.exec(xmlBody);
  return match?.[1]?.trim();
}

export function createAliyunOssSymlinkStore({
  accessKeyId,
  accessKeySecret,
  bucket = PRODUCTION_OSS_BUCKET,
  endpoint = PRODUCTION_OSS_ENDPOINT,
  fetchImpl = fetch,
  now = () => new Date(),
}) {
  const endpointUrl = new URL(endpoint);
  assert.equal(endpointUrl.protocol, 'https:', 'OSS endpoint must use https');
  const hostBase = `https://${bucket}.${endpointUrl.host}`;

  async function requestSymlink({ method, key, headers = {} }) {
    const normalizedKey = key.replace(/^\/+/u, '');
    const date = now().toUTCString();
    const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
    const canonicalResource = `/${bucket}/${normalizedKey}?symlink`;
    const authorization = signAliyunOssV1({
      method,
      contentType,
      date,
      ossHeaders: headers,
      canonicalResource,
      accessKeyId,
      accessKeySecret,
    });
    const url = `${hostBase}/${encodeOssObjectKey(normalizedKey)}?symlink`;
    const response = await fetchImpl(url, {
      method,
      headers: {
        ...headers,
        Date: date,
        Authorization: authorization,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const code = parseOssErrorCode(body);
      const error = new Error(
        `OSS ${method} symlink failed: HTTP ${response.status}${code ? ` (${code})` : ''}`,
      );
      if (code) error.code = code;
      error.status = response.status;
      throw error;
    }
    return response;
  }

  return {
    async getSymlink(key) {
      const response = await requestSymlink({ method: 'GET', key });
      const rawTarget = response.headers.get('x-oss-symlink-target');
      if (!rawTarget) {
        throw new Error('OSS getSymlink response missing x-oss-symlink-target header');
      }
      return { targetName: decodeURIComponent(rawTarget) };
    },
    async putSymlink(key, target, options = {}) {
      const headers = {
        ...(options.headers ?? {}),
        'x-oss-symlink-target': encodeOssObjectKey(target),
      };
      await requestSymlink({ method: 'PUT', key, headers });
    },
  };
}

export function parseEnvFile(source) {
  const entries = [];
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const sep = normalized.indexOf('=');
    if (sep <= 0) continue;
    const key = normalized.slice(0, sep).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/u.test(key)) continue;
    let value = normalized.slice(sep + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    entries.push([key, value]);
  }
  return entries;
}

function probeGitCommonDirectory(cwd) {
  const result = spawnSync(
    'git',
    ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  if (result.status !== 0) return undefined;
  const dir = result.stdout.trim();
  if (!dir) return undefined;
  return isAbsolute(dir) ? resolve(dir) : resolve(cwd, dir);
}

function resolveEnvFilePath(cwd, explicitPath) {
  const configured = explicitPath?.trim();
  if (configured) {
    const resolved = isAbsolute(configured) ? resolve(configured) : resolve(cwd, configured);
    if (!existsSync(resolved)) {
      throw new Error(`Configured release env file does not exist: ${resolved}`);
    }
    return resolved;
  }
  const candidates = [resolve(cwd, '.env.host-desktop-release.local'), resolve(cwd, '.env')];
  const commonDir = probeGitCommonDirectory(cwd);
  if (commonDir) {
    const mainRoot = dirname(commonDir);
    candidates.push(
      resolve(mainRoot, '.env.host-desktop-release.local'),
      resolve(mainRoot, '.env'),
    );
  }
  return candidates.find((candidate) => existsSync(candidate));
}

export function resolveOssPublishConfig({ env = process.env, envFile, cwd = process.cwd() } = {}) {
  const merged = { ...env };
  const resolvedEnvPath = resolveEnvFilePath(cwd, envFile ?? merged.HOST_DESKTOP_RELEASE_ENV_FILE);
  if (resolvedEnvPath) {
    if (
      process.platform !== 'win32' &&
      resolvedEnvPath.endsWith('.env.host-desktop-release.local') &&
      (statSync(resolvedEnvPath).mode & 0o077) !== 0
    ) {
      throw new Error('Release env file must be private (chmod 600)');
    }
    for (const [key, value] of parseEnvFile(readFileSync(resolvedEnvPath, 'utf8'))) {
      if (merged[key] === undefined) {
        merged[key] = value;
      }
    }
  }

  const accessKeyId =
    merged.AGENT_HUB_OSS_ACCESS_KEY_ID ||
    merged.ALI_KEY ||
    merged.ALIYUN_ACCESS_KEY_ID ||
    merged.ALIBABA_CLOUD_ACCESS_KEY_ID ||
    merged.AWS_ACCESS_KEY_ID;
  const accessKeySecret =
    merged.AGENT_HUB_OSS_ACCESS_KEY_SECRET ||
    merged.ALI_SECRET ||
    merged.ALIYUN_ACCESS_KEY_SECRET ||
    merged.ALIBABA_CLOUD_ACCESS_KEY_SECRET ||
    merged.AWS_SECRET_ACCESS_KEY;

  if (!accessKeyId || !accessKeySecret) {
    throw new Error(
      'Missing OSS credentials. Set ALI_KEY/ALI_SECRET or pass --env-file / HOST_DESKTOP_RELEASE_ENV_FILE.',
    );
  }

  const bucket = merged.AGENT_HUB_OSS_BUCKET || merged.ALI_BUCKET || PRODUCTION_OSS_BUCKET;
  const endpoint =
    merged.AGENT_HUB_OSS_ENDPOINT ||
    merged.EASYWORK_UPDATE_ALI_OSS_ENDPOINT ||
    PRODUCTION_OSS_ENDPOINT;
  const originBaseUrl =
    merged.AGENT_HUB_OSS_ORIGIN_BASE_URL || `https://${bucket}.${new URL(endpoint).host}`;

  return {
    accessKeyId,
    accessKeySecret,
    bucket,
    endpoint,
    originBaseUrl,
  };
}

async function fetchTextNoRedirect(url, timeoutMs, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== 200) {
    throw new Error(`${url} HTTP ${response.status}`);
  }
  return response.text();
}

export async function verifyPublicLatestLink(plan, expectedEtag, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(plan.url, {
    headers: { Range: 'bytes=0-63' },
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
  const contentRange = response.headers.get('content-range');
  const etag = response.headers.get('etag');
  const cacheControl = response.headers.get('cache-control');
  const contentDisposition = response.headers.get('content-disposition');
  if (
    response.status !== 206 ||
    contentRange !== `bytes 0-63/${plan.asset.sizeBytes}` ||
    etag !== expectedEtag ||
    !cacheControl?.includes('no-store') ||
    !contentDisposition?.includes(plan.asset.filename)
  ) {
    await response.body?.cancel?.();
    throw new Error('Public latest download failed range, version, ETag or cache checks');
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength !== 64) {
    throw new Error('Truncated installer range');
  }
}

async function verifyOriginFeedAndInstaller(target, plan, { fetchImpl = fetch } = {}) {
  const originManifestText = await fetchTextNoRedirect(plan.originFeed, 15_000, fetchImpl);
  const originPayload = verifySignedReleaseManifest(JSON.parse(originManifestText), {
    trustAnchors: PRODUCTION_TRUST_ANCHORS,
    allowedHostnames: PRODUCTION_ALLOWED_RELEASE_HOSTS,
    expectedChannel: 'stable',
    minAcceptedSequence: 1,
  });
  const originPlan = latestInstallerPlan(target, originPayload, {
    objectPrefix: plan.objectPrefix,
  });
  if (
    originPlan.asset.filename !== plan.asset.filename ||
    originPlan.asset.sizeBytes !== plan.asset.sizeBytes ||
    originPlan.asset.sha256 !== plan.asset.sha256 ||
    originPlan.asset.url !== plan.asset.url
  ) {
    throw new Error('Origin and public installer manifest differ');
  }
}

async function fetchOriginInstallerEtag(plan, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(plan.originFile, {
    method: 'HEAD',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  const etag = response.headers.get('etag');
  if (
    !response.ok ||
    !etag ||
    Number(response.headers.get('content-length')) !== plan.asset.sizeBytes
  ) {
    throw new Error(`Invalid origin installer: ${plan.originFile}`);
  }
  return etag;
}

export async function fetchVerifiedStableManifestForTag(tag, { fetchImpl = fetch } = {}) {
  const normalizedTag = normalizeStableTag(tag);
  const releaseUrl = new URL(
    `${encodeURIComponent(normalizedTag)}/`,
    PRODUCTION_RELEASE_TAG_BASE_URL,
  );
  const releaseManifestUrl = new URL('host-desktop-manifest-v1.json', releaseUrl).href;
  const [releaseManifestBytes, stableManifestBytes] = await Promise.all([
    fetchTextNoRedirect(releaseManifestUrl, 15_000, fetchImpl),
    fetchTextNoRedirect(PRODUCTION_RELEASE_FEED_URL, 15_000, fetchImpl),
  ]);
  if (releaseManifestBytes !== stableManifestBytes) {
    throw new Error('Public stable manifest does not match the specified release tag');
  }
  const payload = verifySignedReleaseManifest(JSON.parse(releaseManifestBytes), {
    trustAnchors: PRODUCTION_TRUST_ANCHORS,
    allowedHostnames: PRODUCTION_ALLOWED_RELEASE_HOSTS,
    expectedChannel: 'stable',
    minAcceptedSequence: 1,
  });
  requiredDesktopReleaseAssets(payload, normalizedTag);
  return payload;
}

export async function syncLatestInstaller({
  target,
  tag,
  payload,
  apply = false,
  verifyOnly = false,
  envFile,
  store,
  fetchImpl = fetch,
}) {
  const normalizedTag = normalizeStableTag(tag);
  const resolvedPayload =
    payload ?? (await fetchVerifiedStableManifestForTag(normalizedTag, { fetchImpl }));
  const plan = latestInstallerPlan(target, resolvedPayload);
  const baseResult = {
    targetId: plan.id,
    tag: plan.tag,
    version: plan.version,
    url: plan.url,
    installer: plan.asset.filename,
    sha256: plan.asset.sha256,
  };

  if (!apply && !verifyOnly) {
    return { ...baseResult, status: 'planned' };
  }

  const originEtag = await fetchOriginInstallerEtag(plan, { fetchImpl });
  if (verifyOnly) {
    await verifyPublicLatestLink(plan, originEtag, { fetchImpl });
    return { ...baseResult, status: 'verified' };
  }

  const activeStore =
    store ?? createAliyunOssSymlinkStore({ ...resolveOssPublishConfig({ envFile }), fetchImpl });
  const status = await switchLatestLink(activeStore, plan, () =>
    verifyOriginFeedAndInstaller(target, plan, { fetchImpl }),
  );
  await verifyPublicLatestLink(plan, originEtag, { fetchImpl });
  return { ...baseResult, status };
}

export async function verifyAllPublicLatestLinks(tag, payload, { fetchImpl = fetch } = {}) {
  const results = [];
  for (const target of LATEST_INSTALLER_TARGETS) {
    results.push(
      await syncLatestInstaller({
        target,
        tag,
        payload,
        verifyOnly: true,
        fetchImpl,
      }),
    );
  }
  return results;
}

async function runCli(argv) {
  const normalizedArgv = argv[0] === '--' ? argv.slice(1) : argv;
  const { values } = parseArgs({
    args: normalizedArgv,
    options: {
      tag: { type: 'string' },
      version: { type: 'string' },
      target: { type: 'string' },
      apply: { type: 'boolean' },
      verify: { type: 'boolean' },
      'env-file': { type: 'string' },
    },
  });

  if (values.apply && values.verify) {
    throw new Error('Cannot combine --apply and --verify');
  }

  const rawTag = values.tag ?? values.version;
  if (!rawTag) {
    throw new Error(
      'Usage: node scripts/host-desktop-latest-downloads.mjs --tag vX.Y.Z [--target darwin-arm64|win32-x64] [--apply|--verify] [--env-file <path>]',
    );
  }
  const tag = normalizeStableTag(rawTag);
  const selectedTargets = LATEST_INSTALLER_TARGETS.filter(
    (target) => values.target === undefined || target.id === values.target,
  );
  if (selectedTargets.length === 0) {
    throw new Error(
      `Unknown target "${values.target}". Valid targets: ${LATEST_INSTALLER_TARGETS.map((t) => t.id).join(', ')}`,
    );
  }

  const payload = await fetchVerifiedStableManifestForTag(tag);
  for (const target of selectedTargets) {
    try {
      const result = await syncLatestInstaller({
        target,
        tag,
        payload,
        apply: values.apply === true,
        verifyOnly: values.verify === true,
        envFile: values['env-file'],
      });
      console.log(JSON.stringify(result));
    } catch (error) {
      console.error(
        target.id,
        error instanceof Error ? error.message : 'Latest download link failed',
      );
      process.exitCode = 1;
    }
  }
}

if (import.meta.main) {
  await runCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
