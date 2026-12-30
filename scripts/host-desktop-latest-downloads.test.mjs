import assert from 'node:assert/strict';
import test from 'node:test';
import { PRODUCTION_LATEST_DOWNLOAD_URLS } from '../apps/host-desktop/src/main/release-trust-config.ts';
import {
  LATEST_INSTALLER_TARGETS,
  buildContentDisposition,
  compareProductionSemver,
  createAliyunOssSymlinkStore,
  latestInstallerPlan,
  normalizeStableTag,
  signAliyunOssV1,
  switchLatestLink,
  verifyPublicLatestLink,
} from './host-desktop-latest-downloads.mjs';

function makeStablePayload(version = '0.1.33', overrides = {}) {
  const tag = `v${version}`;
  const baseUrl = `https://qiniucloud.51easyai.com/agent-hub/host-desktop/releases/${tag}/`;
  return {
    version: 1,
    tag,
    channel: 'stable',
    sequence: 1798592805,
    minSecurityVersion: '0.1.1',
    appVersion: version,
    publishedAt: '2026-12-30T01:06:45.980Z',
    expiresAt: '2027-03-30T01:06:45.980Z',
    compatibility: {
      minHostProtocolVersion: '0.1',
      supportedOs: ['darwin-arm64', 'win32-x64'],
    },
    assets: [
      {
        id: 'darwin-arm64-dmg',
        platform: 'darwin',
        arch: 'arm64',
        kind: 'dmg',
        filename: `Agent-Hub-Host-Manager-${version}-darwin-arm64.dmg`,
        signatureIdentity: 'Developer ID Application: Hefei Bocui',
        url: `${baseUrl}Agent-Hub-Host-Manager-${version}-darwin-arm64.dmg`,
        sizeBytes: 128370908,
        sha256: 'a'.repeat(64),
      },
      {
        id: 'darwin-arm64-darwin-zip',
        platform: 'darwin',
        arch: 'arm64',
        kind: 'darwin-zip',
        filename: `Agent-Hub-Host-Manager-${version}-darwin-arm64.zip`,
        signatureIdentity: 'Developer ID Application: Hefei Bocui',
        url: `${baseUrl}Agent-Hub-Host-Manager-${version}-darwin-arm64.zip`,
        sizeBytes: 128581274,
        sha256: 'b'.repeat(64),
      },
      {
        id: 'win32-x64-setup',
        platform: 'win32',
        arch: 'x64',
        kind: 'setup-exe',
        filename: `Agent-Hub-Host-Manager-${version}-win32-x64-Setup.exe`,
        signatureIdentity: '合肥博璀人工智能科技有限公司',
        url: `${baseUrl}Agent-Hub-Host-Manager-${version}-win32-x64-Setup.exe`,
        sizeBytes: 200746920,
        sha256: 'c'.repeat(64),
      },
    ],
    ...overrides,
  };
}

function createMockStore(initial) {
  let current = initial;
  const calls = { get: 0, put: [] };
  return {
    calls,
    async getSymlink() {
      calls.get += 1;
      if (!current) {
        const error = new Error('missing');
        error.code = 'NoSuchKey';
        throw error;
      }
      return { targetName: current };
    },
    async putSymlink(key, source, options) {
      calls.put.push({ key, source, options });
      current = source;
    },
  };
}

test('each official target keeps a unique stable public URL across releases', () => {
  const urls = new Set();
  for (const target of LATEST_INSTALLER_TARGETS) {
    const plan = latestInstallerPlan(target, makeStablePayload('0.1.33'));
    const next = latestInstallerPlan(target, makeStablePayload('0.1.34'));
    assert.equal(plan.url, next.url);
    assert.equal(plan.url, PRODUCTION_LATEST_DOWNLOAD_URLS[target.id]);
    assert.notEqual(plan.source, next.source);
    assert.equal(
      plan.url.endsWith(target.platform === 'win32' ? '/latest.exe' : '/latest.dmg'),
      true,
    );
    assert.equal(plan.asset.filename.endsWith(target.platform === 'win32' ? '.exe' : '.dmg'), true);
    urls.add(plan.url);
  }
  assert.equal(urls.size, LATEST_INSTALLER_TARGETS.length);
});

test('prerelease, non-stable channel, unlisted target and invalid filenames are rejected', () => {
  const mac = LATEST_INSTALLER_TARGETS[0];
  assert.throws(() => normalizeStableTag('v0.1.34-beta.1'));
  assert.throws(() => normalizeStableTag('0.1.34+build.1'));
  assert.equal(normalizeStableTag('0.1.33'), 'v0.1.33');
  assert.equal(normalizeStableTag('v0.1.33'), 'v0.1.33');

  assert.throws(() => latestInstallerPlan(mac, makeStablePayload('0.1.33', { channel: 'beta' })));
  assert.throws(() => latestInstallerPlan({ id: 'linux-x64' }, makeStablePayload('0.1.33')));
  assert.throws(() =>
    latestInstallerPlan(
      mac,
      makeStablePayload('0.1.33', {
        assets: makeStablePayload('0.1.33').assets.filter((asset) => asset.kind !== 'dmg'),
      }),
    ),
  );
  assert.throws(() => buildContentDisposition('../Agent-Hub-0.1.33.dmg'));
  assert.equal(compareProductionSemver('0.1.33', '0.1.34') < 0, true);
  assert.equal(compareProductionSemver('0.1.33', '0.1.33'), 0);
  assert.equal(compareProductionSemver('0.2.0', '0.1.99') > 0, true);
});

test('new aliases do not overwrite real objects, keep versioned filenames and disable caching', async () => {
  const mac = LATEST_INSTALLER_TARGETS[0];
  const plan = latestInstallerPlan(mac, makeStablePayload('0.1.33'));
  const store = createMockStore();
  const confirmCurrent = async () => {};

  assert.equal(await switchLatestLink(store, plan, confirmCurrent), 'updated');
  assert.equal(store.calls.put.length, 1);
  const { key, source, options } = store.calls.put[0];
  assert.equal(key, plan.key);
  assert.equal(source, plan.source);
  assert.equal(options.headers['x-oss-forbid-overwrite'], 'true');
  assert.match(options.headers['Cache-Control'], /no-store/);
  assert.match(
    options.headers['Content-Disposition'],
    /Agent-Hub-Host-Manager-0\.1\.33-darwin-arm64\.dmg/,
  );

  assert.equal(await switchLatestLink(store, plan, confirmCurrent), 'unchanged');
  assert.equal(store.calls.put.length, 1);
});

test('a validated newer target advances the existing link and a late release cannot downgrade it', async () => {
  const win = LATEST_INSTALLER_TARGETS[1];
  const prevPlan = latestInstallerPlan(win, makeStablePayload('0.1.33'));
  const nextPlan = latestInstallerPlan(win, makeStablePayload('0.1.34'));
  const store = createMockStore(prevPlan.source);
  const confirmCurrent = async () => {};

  assert.equal(await switchLatestLink(store, nextPlan, confirmCurrent), 'updated');
  assert.equal(store.calls.put.length, 1);
  assert.equal(store.calls.put[0].options.headers['x-oss-forbid-overwrite'], undefined);

  await assert.rejects(() => switchLatestLink(store, prevPlan, confirmCurrent));
  assert.equal(store.calls.put.length, 1);
});

test('stale origin feed, unknown existing object and foreign symlink target all prevent writes', async () => {
  const win = LATEST_INSTALLER_TARGETS[1];
  const plan = latestInstallerPlan(win, makeStablePayload('0.1.33'));
  const store = createMockStore();

  await assert.rejects(
    () =>
      switchLatestLink(store, plan, async () => {
        throw new Error('origin changed');
      }),
    /origin changed/,
  );

  const failingReadStore = {
    async getSymlink() {
      throw new Error('NotSymlink');
    },
    async putSymlink() {
      throw new Error('should not write');
    },
  };
  await assert.rejects(() => switchLatestLink(failingReadStore, plan, async () => {}));

  const foreignStore = createMockStore('other-product/releases/v0.1.32/setup-0.1.32.exe');
  await assert.rejects(() => switchLatestLink(foreignStore, plan, async () => {}));
  assert.equal(foreignStore.calls.put.length, 0);
});

test('lost PUT acknowledgement is reconciled without repeating a write', async () => {
  const mac = LATEST_INSTALLER_TARGETS[0];
  const plan = latestInstallerPlan(mac, makeStablePayload('0.1.33'));
  let stored;
  let puts = 0;
  const store = {
    async getSymlink() {
      if (!stored) {
        const error = new Error('missing');
        error.code = 'NoSuchKey';
        throw error;
      }
      return { targetName: stored };
    },
    async putSymlink(_key, source) {
      puts += 1;
      stored = source;
      throw new Error('network timeout');
    },
  };

  assert.equal(await switchLatestLink(store, plan, async () => {}), 'reconciled');
  assert.equal(puts, 1);
});

test('Aliyun OSS REST symlink store signs requests and maps NoSuchKey accurately', async () => {
  const calls = [];
  const store = createAliyunOssSymlinkStore({
    accessKeyId: 'test-key-id',
    accessKeySecret: 'test-key-secret',
    bucket: 'wangbo0808',
    endpoint: 'https://oss-cn-shanghai.aliyuncs.com',
    now: () => new Date('2026-12-30T08:00:00.000Z'),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (init.method === 'GET' && calls.length === 1) {
        return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      }
      if (init.method === 'PUT') {
        return new Response('', { status: 200 });
      }
      return new Response('', {
        status: 200,
        headers: {
          'x-oss-symlink-target':
            'agent-hub/host-desktop/releases/v0.1.33/Agent-Hub-Host-Manager-0.1.33-darwin-arm64.dmg',
        },
      });
    },
  });

  await assert.rejects(() => store.getSymlink('agent-hub/host-desktop/macos-arm64/latest.dmg'), {
    code: 'NoSuchKey',
  });

  await store.putSymlink(
    'agent-hub/host-desktop/macos-arm64/latest.dmg',
    'agent-hub/host-desktop/releases/v0.1.33/Agent-Hub-Host-Manager-0.1.33-darwin-arm64.dmg',
    {
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Content-Type': 'application/octet-stream',
        'x-oss-forbid-overwrite': 'true',
      },
    },
  );
  const putCall = calls[1];
  assert.equal(
    putCall.url,
    'https://wangbo0808.oss-cn-shanghai.aliyuncs.com/agent-hub/host-desktop/macos-arm64/latest.dmg?symlink',
  );
  assert.equal(
    putCall.init.headers.Authorization,
    signAliyunOssV1({
      method: 'PUT',
      contentType: 'application/octet-stream',
      date: 'Wed, 30 Dec 2026 08:00:00 GMT',
      ossHeaders: {
        'x-oss-forbid-overwrite': 'true',
        'x-oss-symlink-target':
          'agent-hub/host-desktop/releases/v0.1.33/Agent-Hub-Host-Manager-0.1.33-darwin-arm64.dmg',
      },
      canonicalResource: '/wangbo0808/agent-hub/host-desktop/macos-arm64/latest.dmg?symlink',
      accessKeyId: 'test-key-id',
      accessKeySecret: 'test-key-secret',
    }),
  );

  const readback = await store.getSymlink('agent-hub/host-desktop/macos-arm64/latest.dmg');
  assert.equal(
    readback.targetName,
    'agent-hub/host-desktop/releases/v0.1.33/Agent-Hub-Host-Manager-0.1.33-darwin-arm64.dmg',
  );
});

test('verifyPublicLatestLink enforces 206 range, ETag, no-store cache and versioned filename', async () => {
  const mac = LATEST_INSTALLER_TARGETS[0];
  const plan = latestInstallerPlan(mac, makeStablePayload('0.1.33'));
  const validBytes = new Uint8Array(64);
  const etag = '"etag-123"';

  await verifyPublicLatestLink(plan, etag, {
    fetchImpl: async () =>
      new Response(validBytes, {
        status: 206,
        headers: {
          'content-range': `bytes 0-63/${plan.asset.sizeBytes}`,
          etag,
          'cache-control': 'no-cache, no-store, must-revalidate',
          'content-disposition': plan.disposition,
        },
      }),
  });

  await assert.rejects(() =>
    verifyPublicLatestLink(plan, etag, {
      fetchImpl: async () =>
        new Response(validBytes, {
          status: 206,
          headers: {
            'content-range': `bytes 0-63/${plan.asset.sizeBytes}`,
            etag: '"wrong-etag"',
            'cache-control': 'no-cache, no-store, must-revalidate',
            'content-disposition': plan.disposition,
          },
        }),
    }),
  );
});
