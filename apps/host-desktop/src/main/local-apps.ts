import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, win32 } from 'node:path';
import type { InstalledLocalAppOption } from '../shared/vault-types.js';

const CACHE_TTL_MS = 30_000;
let cachedList: { platform: string; expiresAt: number; apps: InstalledLocalAppOption[] } | null =
  null;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

/**
 * Lightweight parser for XML macOS `Info.plist` files covering standard string keys.
 * Falls back to `plutil` only when the plist is binary (`bplist00`).
 */
export function parseMacInfoPlistXml(xmlText: string): {
  bundleId?: string | undefined;
  displayName?: string | undefined;
  bundleName?: string | undefined;
} {
  const extract = (key: string): string | undefined => {
    const pattern = new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>([\\s\\S]*?)</string>`, 'i');
    const match = pattern.exec(xmlText);
    if (!match?.[1]) return undefined;
    const decoded = decodeXmlEntities(match[1]);
    return decoded || undefined;
  };
  return {
    bundleId: extract('CFBundleIdentifier'),
    displayName: extract('CFBundleDisplayName'),
    bundleName: extract('CFBundleName'),
  };
}

function readBinaryPlistJson(plistPath: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', plistPath],
      { encoding: 'utf8', timeout: 2_000, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(stdout) as Record<string, unknown>);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function readPlistStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

export async function inspectMacAppBundle(
  appPath: string,
): Promise<InstalledLocalAppOption | null> {
  const plistPath = join(appPath, 'Contents', 'Info.plist');
  if (!existsSync(plistPath)) return null;

  let bundleId: string | undefined;
  let displayName: string | undefined;
  let bundleName: string | undefined;

  try {
    const buf = readFileSync(plistPath);
    const isBinary = buf.length >= 6 && buf.subarray(0, 6).toString('ascii') === 'bplist';
    if (!isBinary) {
      const parsed = parseMacInfoPlistXml(buf.toString('utf8'));
      bundleId = parsed.bundleId;
      displayName = parsed.displayName;
      bundleName = parsed.bundleName;
    } else {
      const json = await readBinaryPlistJson(plistPath);
      if (json) {
        bundleId = readPlistStringField(json, 'CFBundleIdentifier');
        displayName = readPlistStringField(json, 'CFBundleDisplayName');
        bundleName = readPlistStringField(json, 'CFBundleName');
      }
    }
  } catch {
    return null;
  }

  if (!bundleId) return null;
  const folderName = basename(appPath, '.app').trim();
  const label = folderName || displayName || bundleName || bundleId;
  return {
    platform: 'darwin',
    appIdentifier: bundleId,
    displayName: label,
    appPath,
  };
}

function collectMacAppBundlePaths(): string[] {
  const roots = [
    '/Applications',
    join(homedir(), 'Applications'),
    '/System/Applications',
    '/System/Applications/Utilities',
  ];
  const found: string[] = [];
  const seen = new Set<string>();

  const scanDir = (dir: string, depth: number) => {
    if (!existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(dir, entry.name);
      if (entry.name.toLowerCase().endsWith('.app')) {
        if (!seen.has(fullPath)) {
          seen.add(fullPath);
          found.push(fullPath);
        }
        continue;
      }
      if (depth > 0 && entry.isDirectory()) {
        scanDir(fullPath, depth - 1);
      }
    }
  };

  for (const root of roots) {
    scanDir(root, 1);
  }
  return found;
}

const WINDOWS_IGNORED_EXE_RE =
  /^(unins\d*|uninstall|update|squirrel|crashpad|elevat|helper|setup|install|vc_redist|createdump|notification_helper)/i;

export function isSelectableWindowsExeName(filename: string): boolean {
  if (!filename.toLowerCase().endsWith('.exe')) return false;
  const stem = filename.slice(0, -4);
  if (!stem || WINDOWS_IGNORED_EXE_RE.test(stem)) return false;
  return true;
}

function collectWindowsInstalledApps(): InstalledLocalAppOption[] {
  const roots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : undefined,
  ].filter((p): p is string => Boolean(p && existsSync(p)));

  const byId = new Map<string, InstalledLocalAppOption>();

  const scan = (dir: string, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isFile() && isSelectableWindowsExeName(entry.name)) {
        const key = entry.name.toLowerCase();
        if (!byId.has(key)) {
          const stem = basename(entry.name, extname(entry.name));
          byId.set(key, {
            platform: 'win32',
            appIdentifier: entry.name,
            displayName: stem,
            appPath: fullPath,
          });
        }
      } else if (depth > 0 && entry.isDirectory()) {
        scan(fullPath, depth - 1);
      }
    }
  };

  for (const root of roots) {
    scan(root, 2);
  }

  return [...byId.values()].sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export async function listInstalledLocalApps(options?: {
  forceRefresh?: boolean;
}): Promise<InstalledLocalAppOption[]> {
  const platform = process.platform;
  if (
    !options?.forceRefresh &&
    cachedList &&
    cachedList.platform === platform &&
    cachedList.expiresAt > Date.now()
  ) {
    return cachedList.apps;
  }

  let apps: InstalledLocalAppOption[] = [];
  if (platform === 'darwin') {
    const bundlePaths = collectMacAppBundlePaths();
    const inspected = await mapWithConcurrency(bundlePaths, 8, (p) => inspectMacAppBundle(p));
    const byId = new Map<string, InstalledLocalAppOption>();
    for (const item of inspected) {
      if (!item) continue;
      const key = item.appIdentifier.toLowerCase();
      if (!byId.has(key)) {
        byId.set(key, item);
      }
    }
    apps = [...byId.values()].sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
  } else if (platform === 'win32') {
    apps = collectWindowsInstalledApps();
  }

  cachedList = { platform, expiresAt: Date.now() + CACHE_TTL_MS, apps };
  return apps;
}

export async function inspectPickedLocalAppPath(
  pickedPath: string,
  options?: {
    platform?: NodeJS.Platform;
    readShortcutLink?: (shortcutPath: string) => { target?: string };
  },
): Promise<InstalledLocalAppOption | null> {
  const platform = options?.platform ?? process.platform;
  if (!pickedPath) return null;

  if (platform === 'darwin') {
    let targetPath = pickedPath;
    if (!targetPath.toLowerCase().endsWith('.app')) {
      // Allow picking a binary nested inside Foo.app/Contents/MacOS/...
      const idx = targetPath.toLowerCase().indexOf('.app/');
      if (idx !== -1) {
        targetPath = targetPath.slice(0, idx + 4);
      }
    }
    if (!targetPath.toLowerCase().endsWith('.app')) return null;
    try {
      if (!statSync(targetPath).isDirectory()) return null;
    } catch {
      return null;
    }
    return await inspectMacAppBundle(targetPath);
  }

  if (platform === 'win32') {
    let targetPath = pickedPath;
    if (targetPath.toLowerCase().endsWith('.lnk') && options?.readShortcutLink) {
      try {
        const resolved = options.readShortcutLink(targetPath);
        if (resolved?.target) targetPath = resolved.target;
      } catch {
        // Keep original path
      }
    }
    const exeName = win32.basename(targetPath);
    if (!exeName.toLowerCase().endsWith('.exe')) return null;
    const stem = win32.basename(exeName, win32.extname(exeName));
    return {
      platform: 'win32',
      appIdentifier: exeName,
      displayName: stem,
      appPath: targetPath,
    };
  }

  return null;
}
