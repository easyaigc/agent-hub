import type { TrustAnchorKey } from '@codex-manage/service-runtime';

/**
 * Production release feed & trust-anchor policy for Agent Hub Host Manager (§6.4).
 *
 * Security boundary:
 * - Packaged production builds ONLY trust PRODUCTION_ALLOWED_RELEASE_HOSTS and built-in trust anchors.
 * - Environment variable overrides (custom feed URL, local CA, alternate hosts, test trust anchors)
 *   are strictly disabled in packaged production builds (app.isPackaged === true).
 */
export const PRODUCTION_RELEASE_FEED_URL =
  'https://github.com/easyaigc/agent-hub/releases/latest/download/host-desktop-manifest-v1.json';

export const PRODUCTION_RELEASE_TAG_BASE_URL =
  'https://github.com/easyaigc/agent-hub/releases/tag/';

export const PRODUCTION_ALLOWED_RELEASE_HOSTS = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'git.51easyai.com',
] as const;

export function buildTrustedReleasePageUrl(tag: string): string {
  const safeTag = encodeURIComponent(tag.trim());
  return `${PRODUCTION_RELEASE_TAG_BASE_URL}${safeTag}`;
}

/**
 * Built-in Ed25519 release signing trust anchors.
 * NOTE: Empty in pre-GA local verification builds until formal release signing keys are provisioned
 * in CI / offline release vault. Because this array is empty pre-GA, uninjected builds fail closed
 * (never accepting unsigned or self-declared feeds) and honestly report that formal trust anchors
 * are not yet provisioned.
 */
export const PRODUCTION_TRUST_ANCHORS: readonly TrustAnchorKey[] = [];
