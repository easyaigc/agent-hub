/**
 * Sanitization filter for desktop manager logs and diagnostic exports.
 * Strips Host Keys, device bearer tokens, private keys, pairing QR secrets,
 * and all local POSIX/Windows absolute paths (single/multi-segment, spaces, commas,
 * parentheses, Unicode), while preserving adjacent prose and https:// URLs cleanly.
 */

const PRE_URL_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /agenthub:\/\/[^\s"'`]+/gi,
  /ahrelay:\/\/[^\s"'`]+/gi,
  /otpauth:\/\/[^\s"'`]+/gi,
  /ah[pt]_[A-Za-z0-9_-]{20,}/g,
  /(?:easyWorkCode|pairingCode)["'\s:=]+[0-9]{6}/gi,
  /(?:hostKey|roomSecret|accessToken|token|privateKey|ciphertext|secret|authorization|masterPassword|totpSecret|passphrase|vaultKey|recoveryKey)["'\s:=]+[^\s"',;}\]]{6,}/gi,
];

const HTTPS_URL_PATTERN = /https:\/\/[^\s"'`<>()]*/g;

// Stop path capture cleanly before English/Chinese connectors or URL sentinels so adjacent prose/URLs stay intact.
const PATH_STOP_LOOKAHEAD =
  '(?:\\s+(?:via|and|at|from|to|for|with|on|in|by|of|or|through|using|->)\\s|\\uE000)';

const WINDOWS_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_])[A-Za-z]:[\\\\/](?:(?!${PATH_STOP_LOOKAHEAD})[^:*?"<>|\\r\\n\\uE000])+`,
  'g',
);

const POSIX_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_.:/\\u4e00-\\u9fff])\\/[^\\s\\n\\r"'\`;<>|\\uE000](?:(?!${PATH_STOP_LOOKAHEAD})[^\\n\\r"'\`;<>|\\uE000])*`,
  'g',
);

export function redactDiagnosticText(input: string): string {
  let out = input;
  for (const pattern of PRE_URL_SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }

  // Phase 1: protect https:// URLs from path redaction
  const preservedUrls: string[] = [];
  out = out.replace(HTTPS_URL_PATTERN, (match) => {
    const idx = preservedUrls.push(match) - 1;
    return `\uE000URL${idx}\uE000`;
  });

  // Phase 2: strip Windows & POSIX local paths without consuming adjacent prose/URLs
  out = out.replace(WINDOWS_PATH_PATTERN, '[REDACTED]');
  out = out.replace(POSIX_PATH_PATTERN, '[REDACTED]');

  // Phase 3: restore protected https:// URLs
  out = out.replace(/\uE000URL(\d+)\uE000/g, (_m, idxStr: string) => {
    return preservedUrls[Number(idxStr)] ?? '[REDACTED]';
  });

  return out.length > 2048 ? out.slice(0, 2045) + '...' : out;
}

export function formatUserVisibleError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!raw) return fallback;
  const stripped = raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  return redactDiagnosticText(stripped || fallback);
}

export function sanitizeDiagnosticRecord<T extends Record<string, unknown>>(
  record: T,
): Record<string, string | number | boolean | null> {
  const safe: Record<string, string | number | boolean | null> = {};
  const blockedKeys = new Set([
    'hostkey',
    'easyworkcode',
    'pairingcode',
    'token',
    'accesstoken',
    'privatekey',
    'authorization',
    'qr',
    'qrcode',
    'ciphertext',
    'secret',
    'password',
    'masterpassword',
    'totpsecret',
    'passphrase',
    'vaultkey',
    'recoverykey',
    'otpauth',
    'rawbody',
    'prompt',
    'message',
  ]);
  for (const [key, value] of Object.entries(record)) {
    if (blockedKeys.has(key.toLowerCase())) {
      safe[key] = '[REDACTED]';
      continue;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      safe[key] = value;
    } else if (typeof value === 'string') {
      safe[key] = redactDiagnosticText(value);
    } else {
      safe[key] = redactDiagnosticText(JSON.stringify(value));
    }
  }
  return safe;
}
