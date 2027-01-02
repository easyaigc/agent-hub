import type {
  FrontmostAppContext,
  OriginMatchResult,
  VaultCliCatalogUrlOrigin,
  VaultItemRecord,
  VaultUrlRule,
} from '../../shared/vault-types.js';

/**
 * Common multi-label public suffixes and private hosting suffixes (PSL + allowPrivateDomains).
 * Prevents cross-tenant phishing (e.g. a.github.io MUST NOT match b.github.io; a.com.cn != b.com.cn).
 */
const MULTI_LABEL_PUBLIC_OR_PRIVATE_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'me.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'com.hk',
  'org.hk',
  'edu.hk',
  'gov.hk',
  'com.tw',
  'org.tw',
  'edu.tw',
  'gov.tw',
  'co.jp',
  'or.jp',
  'ne.jp',
  'go.jp',
  'ac.jp',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'gov.au',
  'com.sg',
  'com.br',
  'co.kr',
  'co.in',
  'co.nz',
  'com.mx',
  // Private multi-tenant hosting domains (allowPrivateDomains: true)
  'github.io',
  'gitlab.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'fly.dev',
  'onrender.com',
  'herokuapp.com',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'azurewebsites.net',
  'cloudfront.net',
  'aiforce.cloud',
]);

/**
 * Multi-level regional/service cloud suffixes where tenants occupy 4+ labels
 * (e.g. tenant-a.s3.amazonaws.com, a.oss-cn-hangzhou.aliyuncs.com).
 * Never collapse these into a shared registrable domain for cross-subdomain recommendations.
 */
const MULTI_TENANT_CLOUD_ROOT_DOMAINS = new Set([
  'amazonaws.com',
  'aliyuncs.com',
  'myqcloud.com',
  'storage.googleapis.com',
  'blob.core.windows.net',
  'r2.dev',
]);

function isIpLiteral(hostname: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return true;
  if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
  if (hostname.includes(':')) return true;
  return false;
}

export function normalizeSafeUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:') return parsed;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]')
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function extractRegistrableDomain(hostnameInput: string): string | null {
  const hostname = hostnameInput.trim().toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname === 'localhost' || isIpLiteral(hostname)) {
    return null;
  }
  const labels = hostname.split('.').filter(Boolean);
  if (labels.length < 2) return null;

  const lastTwo = labels.slice(-2).join('.');
  for (const cloudRoot of MULTI_TENANT_CLOUD_ROOT_DOMAINS) {
    if (hostname === cloudRoot || hostname.endsWith(`.${cloudRoot}`)) {
      return null;
    }
  }
  if (MULTI_LABEL_PUBLIC_OR_PRIVATE_SUFFIXES.has(lastTwo)) {
    if (labels.length < 3) return null; // bare public/private suffix is not registrable
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

function matchSingleRule(rule: VaultUrlRule, targetUrl: URL): 'exact' | 'recommended' | null {
  if (rule.matchMode === 'never') return null;
  const ruleUrl = normalizeSafeUrl(rule.url);
  if (!ruleUrl) return null;

  // Scheme must match strictly (never downgrade https entry to http)
  if (ruleUrl.protocol !== targetUrl.protocol) return null;

  switch (rule.matchMode) {
    case 'exact':
      return ruleUrl.href === targetUrl.href ? 'exact' : null;
    case 'starts-with':
      return targetUrl.href.startsWith(ruleUrl.href) ? 'exact' : null;
    case 'host':
      return ruleUrl.host.toLowerCase() === targetUrl.host.toLowerCase() ? 'exact' : null;
    case 'origin': {
      if (ruleUrl.origin.toLowerCase() === targetUrl.origin.toLowerCase()) {
        return 'exact';
      }
      // Same registrable domain (eTLD+1 with private domains respected) is only a recommendation, never exact auto-match
      const targetBase = extractRegistrableDomain(targetUrl.hostname);
      const ruleBase = extractRegistrableDomain(ruleUrl.hostname);
      if (targetBase && ruleBase && targetBase === ruleBase) {
        return 'recommended';
      }
      return null;
    }
    case 'base-domain': {
      if (ruleUrl.origin.toLowerCase() === targetUrl.origin.toLowerCase()) {
        return 'exact';
      }
      const targetBase = extractRegistrableDomain(targetUrl.hostname);
      const ruleBase = extractRegistrableDomain(ruleUrl.hostname);
      if (targetBase && ruleBase && targetBase === ruleBase) {
        return 'recommended';
      }
      return null;
    }
  }
}

/**
 * Extracts a sanitized scheme+host(+port) origin for CLI metadata summaries & locked index.
 * Always strips paths, query parameters, fragments, and userinfo.
 */
export function sanitizeUrlOriginForCli(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const safe = normalizeSafeUrl(trimmed);
  if (safe) return safe.origin;
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.protocol}//${parsed.host}`;
    }
  } catch {
    // Fall through
  }
  const noQueryHash = trimmed.split(/[?#]/)[0] || '';
  return noQueryHash.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@/]+@/, '$1');
}

/**
 * Matches sanitized CLI catalog URL origins against a user/agent `--url` filter query.
 * Supports:
 * - Safe HTTPS / localhost HTTP URLs (origin / host / base-domain eTLD+1 matching)
 * - LAN HTTP URLs (e.g. http://192.168.1.50:8080/login)
 * - Partial domain/host keywords (e.g. "github", "staging.example")
 */
export function matchCatalogItemForUrlQuery(
  urlOrigins: readonly VaultCliCatalogUrlOrigin[],
  queryUrl: string,
): 'exact' | 'recommended' | null {
  const trimmed = queryUrl.trim();
  if (!trimmed || urlOrigins.length === 0) return null;

  const activeRules = urlOrigins.filter(
    (r) => r.matchMode !== 'never' && r.origin.trim().length > 0,
  );
  if (activeRules.length === 0) return null;

  const safeTarget = normalizeSafeUrl(trimmed);
  if (safeTarget) {
    let best: 'exact' | 'recommended' | null = null;
    for (const rule of activeRules) {
      const ruleUrl = normalizeSafeUrl(rule.origin);
      if (!ruleUrl) continue;
      if (ruleUrl.protocol !== safeTarget.protocol) continue;
      if (ruleUrl.origin.toLowerCase() === safeTarget.origin.toLowerCase()) {
        return 'exact';
      }
      if (
        rule.matchMode === 'host' &&
        ruleUrl.host.toLowerCase() === safeTarget.host.toLowerCase()
      ) {
        return 'exact';
      }
      if (rule.matchMode === 'origin' || rule.matchMode === 'base-domain') {
        const targetBase = extractRegistrableDomain(safeTarget.hostname);
        const ruleBase = extractRegistrableDomain(ruleUrl.hostname);
        if (targetBase && ruleBase && targetBase === ruleBase) {
          best = 'recommended';
        }
      }
    }
    if (best) return best;
  }

  // Fallback for LAN HTTP URLs (e.g. http://192.168.1.50:8080)
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsedTarget = new URL(trimmed);
      const targetOrigin = `${parsedTarget.protocol}//${parsedTarget.host}`.toLowerCase();
      const targetHost = parsedTarget.hostname.toLowerCase();
      let best: 'exact' | 'recommended' | null = null;
      for (const rule of activeRules) {
        try {
          const parsedRule = new URL(rule.origin);
          if (parsedRule.protocol !== parsedTarget.protocol) continue;
          const ruleOrigin = `${parsedRule.protocol}//${parsedRule.host}`.toLowerCase();
          if (ruleOrigin === targetOrigin) return 'exact';
          if (parsedRule.hostname.toLowerCase() === targetHost) {
            best = 'recommended';
          }
        } catch {
          // Ignore malformed rule origin
        }
      }
      if (best) return best;
    } catch {
      // Fall through to keyword match
    }
  }

  // Partial domain/platform keyword fallback (only when input has no scheme and no slash, e.g. "github")
  if (!trimmed.includes('://') && !trimmed.includes('/')) {
    const needle = trimmed.toLowerCase();
    for (const rule of activeRules) {
      if (rule.origin.toLowerCase().includes(needle)) {
        return 'recommended';
      }
    }
  }

  return null;
}

export function matchVaultItemsForOrigin(
  items: readonly VaultItemRecord[],
  targetUrlOrOrigin: string,
): OriginMatchResult | null {
  const targetUrl = normalizeSafeUrl(targetUrlOrOrigin);
  if (!targetUrl) return null;

  const exactMatches: VaultItemRecord[] = [];
  const recommendedMatches: VaultItemRecord[] = [];

  for (const item of items) {
    if (item.deletedAt) continue;
    let best: 'exact' | 'recommended' | null = null;
    for (const rule of item.urls) {
      const m = matchSingleRule(rule, targetUrl);
      if (m === 'exact') {
        best = 'exact';
        break;
      }
      if (m === 'recommended') {
        best = 'recommended';
      }
    }
    if (best === 'exact') {
      exactMatches.push(item);
    } else if (best === 'recommended') {
      recommendedMatches.push(item);
    }
  }

  return {
    normalizedOrigin: targetUrl.origin.toLowerCase(),
    exactMatches,
    recommendedMatches,
  };
}

export function matchVaultItemsForApp(
  items: readonly VaultItemRecord[],
  context: FrontmostAppContext,
): VaultItemRecord[] {
  const targetAppId = context.appIdentifier.trim().toLowerCase();
  const targetTitle = context.windowTitle.trim().toLowerCase();
  const scored: Array<{ item: VaultItemRecord; score: number }> = [];

  for (const item of items) {
    if (item.deletedAt) continue;
    let bestScore = 0;
    for (const binding of item.apps) {
      if (binding.platform !== context.platform) continue;
      const bindId = binding.appIdentifier.trim().toLowerCase();
      if (!bindId || bindId !== targetAppId) continue;

      if (binding.windowTitleContains && binding.windowTitleContains.trim()) {
        const needle = binding.windowTitleContains.trim().toLowerCase();
        if (targetTitle.includes(needle)) {
          bestScore = Math.max(bestScore, 100);
        }
      } else {
        bestScore = Math.max(bestScore, 80);
      }
    }
    if (bestScore > 0) {
      scored.push({ item, score: bestScore });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.item.lastUsedAt ?? '').localeCompare(a.item.lastUsedAt ?? '');
  });
  return scored.map((s) => s.item);
}
