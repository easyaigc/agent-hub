import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PRODUCTION_ALLOWED_RELEASE_HOSTS,
  PRODUCTION_RELEASE_FEED_URL,
  PRODUCTION_RELEASE_TAG_BASE_URL,
  PRODUCTION_TRUST_ANCHORS,
} from '../apps/host-desktop/src/main/release-trust-config.ts';
import {
  isStrictSemver2,
  verifySignedReleaseManifest,
} from '../packages/service-runtime/dist/release-manifest.js';
import { verifyWindowsSetupInnerSignatures } from './verify-windows-setup-signatures.mjs';

const requiredAssets = [
  ['darwin', 'arm64', 'dmg'],
  ['darwin', 'arm64', 'darwin-zip'],
  ['win32', 'x64', 'setup-exe'],
];

export function requiredDesktopReleaseAssets(payload, tag) {
  assert.equal(payload.tag, tag, '发布标签与签名清单不一致');
  assert.equal(payload.appVersion, tag.slice(1), '安装包版本与发布标签不一致');
  const releaseUrl = new URL(`${encodeURIComponent(tag)}/`, PRODUCTION_RELEASE_TAG_BASE_URL);
  return requiredAssets.map(([platform, arch, kind]) => {
    const target = `${platform}-${arch}`;
    const matching = payload.assets.filter(
      (asset) => asset.platform === platform && asset.arch === arch && asset.kind === kind,
    );
    assert.equal(matching.length, 1, `稳定版须包含一份 ${target} ${kind}`);
    const [asset] = matching;
    assert(payload.compatibility?.supportedOs?.includes(target), `清单缺少支持平台 ${target}`);
    assert(asset.signatureIdentity?.trim(), `清单缺少签名身份 ${asset.filename}`);
    assert(
      Number.isSafeInteger(asset.sizeBytes) && asset.sizeBytes > 0,
      `无效大小 ${asset.filename}`,
    );
    assert.equal(
      asset.url,
      new URL(asset.filename, releaseUrl).href,
      `下载地址与发布标签不一致 ${asset.filename}`,
    );
    return asset;
  });
}

async function openReleaseUrl(url, timeout) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
  assert.equal(response.status, 200, `${url} HTTP ${response.status}`);
  return response;
}

async function checkDesktopRelease(args) {
  const [tag, ...flags] = args;
  const isStable = flags.includes('--stable');
  const checkLatest = flags.includes('--check-latest');
  const unknownFlags = flags.filter((flag) => flag !== '--stable' && flag !== '--check-latest');
  assert(
    tag?.startsWith('v') &&
      isStrictSemver2(tag.slice(1)) &&
      unknownFlags.length === 0 &&
      (!checkLatest || isStable),
    '用法 node scripts/check-host-desktop-release.mjs <tag> [--stable] [--check-latest]',
  );
  const releaseUrl = new URL(`${encodeURIComponent(tag)}/`, PRODUCTION_RELEASE_TAG_BASE_URL);
  const manifestUrl = new URL('host-desktop-manifest-v1.json', releaseUrl);
  const manifestBytes = await (await openReleaseUrl(manifestUrl, 15_000)).text();
  const payload = verifySignedReleaseManifest(JSON.parse(manifestBytes), {
    trustAnchors: PRODUCTION_TRUST_ANCHORS,
    allowedHostnames: PRODUCTION_ALLOWED_RELEASE_HOSTS,
    expectedChannel: 'stable',
    minAcceptedSequence: 1,
  });
  const assets = requiredDesktopReleaseAssets(payload, tag);
  if (isStable) {
    const current = await (await openReleaseUrl(PRODUCTION_RELEASE_FEED_URL, 15_000)).text();
    assert(current === manifestBytes, '公开稳定清单与已签名版本清单不一致');
  }
  const checked = await Promise.all(
    assets.map(async (asset) => {
      const response = await openReleaseUrl(asset.url, 300_000);
      const hash = createHash('sha256');
      let size = 0;
      const shouldVerifyWinInner = asset.platform === 'win32' && asset.kind === 'setup-exe';
      const tmpDir = shouldVerifyWinInner
        ? mkdtempSync(join(tmpdir(), 'agent-hub-release-check-'))
        : null;
      const tmpSetupPath = tmpDir ? join(tmpDir, asset.filename) : null;
      const writer = tmpSetupPath ? createWriteStream(tmpSetupPath) : null;
      try {
        for await (const chunk of response.body) {
          size += chunk.length;
          assert(size <= asset.sizeBytes, `文件大小超出清单 ${asset.filename}`);
          hash.update(chunk);
          if (writer) {
            await new Promise((resolveWrite, rejectWrite) => {
              writer.write(chunk, (err) => (err ? rejectWrite(err) : resolveWrite()));
            });
          }
        }
        if (writer) {
          await new Promise((resolveEnd, rejectEnd) => {
            writer.end((err) => (err ? rejectEnd(err) : resolveEnd()));
          });
        }
        assert.equal(size, asset.sizeBytes, `文件大小不匹配 ${asset.filename}`);
        assert.equal(hash.digest('hex'), asset.sha256, `文件摘要不匹配 ${asset.filename}`);
        let innerPeCount;
        if (tmpSetupPath) {
          const inner = verifyWindowsSetupInnerSignatures(tmpSetupPath);
          assert(
            inner.ok,
            `Windows 安装包内层二进制签名核验失败 ${asset.filename}: unsigned=${JSON.stringify(inner.unsigned)}, invalidDigest=${JSON.stringify(inner.invalidDigest)}, longPathAwareOk=${inner.longPathAwareOk}`,
          );
          innerPeCount = inner.totalPeFiles;
        }
        return {
          file: asset.filename,
          sizeBytes: size,
          sha256: asset.sha256,
          ...(innerPeCount !== undefined ? { innerPeCount, innerSignaturesVerified: true } : {}),
        };
      } finally {
        if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
      }
    }),
  );
  let latestLinks;
  if (checkLatest) {
    const { verifyAllPublicLatestLinks } = await import('./host-desktop-latest-downloads.mjs');
    latestLinks = await verifyAllPublicLatestLinks(tag, payload);
  }
  console.log(
    JSON.stringify(
      { tag, sequence: payload.sequence, checked, ...(latestLinks ? { latestLinks } : {}) },
      null,
      2,
    ),
  );
}

if (import.meta.main) {
  await checkDesktopRelease(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
