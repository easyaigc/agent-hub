import assert from 'node:assert/strict';
import { PRODUCTION_RELEASE_TAG_BASE_URL } from '../apps/host-desktop/src/main/release-trust-config.ts';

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
