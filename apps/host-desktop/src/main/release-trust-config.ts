import type { TrustAnchorKey } from '@codex-manage/service-runtime';

/**
 * Production release feed & trust-anchor policy for Agent Hub Host Manager (§6.4).
 *
 * Security boundary:
 * - Packaged production builds ONLY trust PRODUCTION_ALLOWED_RELEASE_HOSTS and built-in trust anchors.
 * - Environment variable overrides (custom feed URL, local CA, alternate hosts, test trust anchors)
 *   are strictly disabled in packaged production builds (app.isPackaged === true).
 */
export const PRODUCTION_RELEASE_BASE_URL =
  'https://qiniucloud.51easyai.com/agent-hub/host-desktop/';

export const PRODUCTION_RELEASE_FEED_URL = `${PRODUCTION_RELEASE_BASE_URL}host-desktop-manifest-v1.json`;

export const PRODUCTION_RELEASE_TAG_BASE_URL = `${PRODUCTION_RELEASE_BASE_URL}releases/`;

export const PRODUCTION_LATEST_DOWNLOAD_URLS = {
  'darwin-arm64': `${PRODUCTION_RELEASE_BASE_URL}macos-arm64/latest.dmg`,
  'win32-x64': `${PRODUCTION_RELEASE_BASE_URL}windows-x64/latest.exe`,
} as const;

export const PRODUCTION_ALLOWED_RELEASE_HOSTS = ['qiniucloud.51easyai.com'] as const;

export function buildTrustedReleasePageUrl(tag: string): string {
  const safeTag = encodeURIComponent(tag.trim());
  return `${PRODUCTION_RELEASE_TAG_BASE_URL}${safeTag}/index.html`;
}

/** Built-in Ed25519 trust anchors for the official release feed. */
export const PRODUCTION_TRUST_ANCHORS: readonly TrustAnchorKey[] = [
  {
    keyId: 'agent-hub-host-desktop-stable-8913cdf87b2c9887',
    publicKeyPem: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAgCWmh00X3PApU5v9fA/hXbeYimxmg/e3M6J0+3DG3Ko=
-----END PUBLIC KEY-----
`,
  },
];
