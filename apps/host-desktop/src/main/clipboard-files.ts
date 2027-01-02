import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ClipboardItemLike {
  readonly types: readonly string[];
  getType: (type: string) => Promise<unknown>;
}

export interface NativeClipboardLike {
  read: () => Promise<readonly ClipboardItemLike[]>;
}

export interface ClipboardFileExtractionResult {
  kind: 'files' | 'image' | 'empty';
  paths: string[];
  cleanupPaths: string[];
  sourceLabel: string;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Parses macOS `NSFilenamesPboardType` clipboard buffer (XML plist or binary plist via plutil).
 */
export function parseMacPlistFilenames(buf: Buffer): string[] {
  if (!buf || buf.length === 0) return [];
  const head = buf.subarray(0, 8).toString('ascii');
  if (head.startsWith('bplist')) {
    if (process.platform !== 'darwin') return [];
    try {
      const jsonOut = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
        input: buf,
        encoding: 'utf8',
        timeout: 1500,
        maxBuffer: 1024 * 1024,
      });
      const parsed: unknown = JSON.parse(jsonOut);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      }
    } catch {
      return [];
    }
    return [];
  }
  const text = buf.toString('utf8');
  const matches = text.match(/<string>([\s\S]*?)<\/string>/gi);
  if (!matches) return [];
  const paths: string[] = [];
  for (const m of matches) {
    const inner = m.replace(/^<string>/i, '').replace(/<\/string>$/i, '');
    const decoded = decodeXmlEntities(inner).trim();
    if (decoded) paths.push(decoded);
  }
  return paths;
}

/**
 * Parses Windows `CF_HDROP` DROPFILES buffer:
 * struct DROPFILES { DWORD pFiles; POINT pt (8 bytes); BOOL fNC (4 bytes); BOOL fWide (4 bytes); }
 * Followed by double-NUL-terminated UTF-16LE (when fWide != 0) or UTF-8/ANSI path list.
 */
export function parseWin32CfHdropBuffer(buf: Buffer): string[] {
  if (!buf || buf.length < 20) return [];
  const offset = buf.readUInt32LE(0);
  const fWide = buf.readUInt32LE(16) !== 0;
  if (offset < 20 || offset >= buf.length) return [];
  const payload = buf.subarray(offset);
  const text = fWide ? payload.toString('utf16le') : payload.toString('utf8');
  const paths: string[] = [];
  for (const part of text.split('\0')) {
    if (!part) break;
    const trimmed = part.trim();
    if (trimmed) paths.push(trimmed);
  }
  return paths;
}

export function parseWin32FileNameWBuffer(buf: Buffer): string[] {
  if (!buf || buf.length < 2) return [];
  const first = buf.toString('utf16le').split('\0')[0]?.trim();
  return first ? [first] : [];
}

export function parseFileUriList(text: string): string[] {
  const paths: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (!line.startsWith('file://')) continue;
    try {
      const converted = fileURLToPath(line);
      if (converted && !converted.startsWith('/.file/id=')) {
        paths.push(converted);
      }
    } catch {
      /* Ignore malformed file URI. */
    }
  }
  return paths;
}

async function blobToBuffer(value: unknown): Promise<Buffer | null> {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function') {
    const ab = await (value as Blob).arrayBuffer();
    return Buffer.from(ab);
  }
  return null;
}

function readMacPasteboardPathsFallback(): string[] {
  if (process.platform !== 'darwin') return [];
  try {
    const script = [
      'ObjC.import("AppKit");',
      'const pb = $.NSPasteboard.generalPasteboard;',
      'const classes = $.NSArray.arrayWithObject($.NSURL.class);',
      'const opts = $.NSDictionary.dictionaryWithObjectForKey($(true), $.NSPasteboardURLReadingFileURLsOnlyKey);',
      'const urls = pb.readObjectsForClassesOptions(classes, opts);',
      'const out = [];',
      'if (urls) {',
      '  for (let i = 0; i < urls.count; i++) {',
      '    const u = urls.objectAtIndex(i);',
      '    if (u && u.isFileURL) { const p = ObjC.unwrap(u.path); if (p) out.push(p); }',
      '  }',
      '}',
      'JSON.stringify(out);',
    ].join(' ');
    const stdout = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 1024 * 1024,
    });
    const parsed: unknown = JSON.parse(stdout.trim());
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    }
  } catch {
    /* Fallback unavailable or no file URLs in pasteboard. */
  }
  return [];
}

function readWin32PasteboardPathsFallback(): string[] {
  if (process.platform !== 'win32') return [];
  try {
    const ps =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      '$f = Get-Clipboard -Format FileDropList -ErrorAction SilentlyContinue; ' +
      'if ($f) { $f | ForEach-Object { $_.FullName } | ConvertTo-Json -Compress }';
    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2_500,
        maxBuffer: 1024 * 1024,
      },
    ).trim();
    if (!stdout) return [];
    const parsed: unknown = JSON.parse(stdout);
    if (typeof parsed === 'string' && parsed.trim()) return [parsed.trim()];
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    }
  } catch {
    /* Fallback unavailable or no files in clipboard. */
  }
  return [];
}

function formatScreenshotFilename(ext: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  return `screenshot-${stamp}.${ext}`;
}

/**
 * Reads native OS clipboard for files (multi-file Finder/Explorer copy) or pasted screenshot image
 * using Electron 45's async W3C Clipboard API with native OS multi-file fallback.
 */
export async function extractClipboardFilesForTransfer(
  clip: NativeClipboardLike,
  stagingParentDir?: string,
): Promise<ClipboardFileExtractionResult> {
  const seen = new Set<string>();
  const addPath = (p: string) => {
    const trimmed = p.trim();
    if (trimmed && !seen.has(trimmed)) seen.add(trimmed);
  };

  let items: readonly ClipboardItemLike[];
  try {
    items = await clip.read();
  } catch {
    items = [];
  }

  for (const item of items) {
    for (const mimeType of item.types) {
      const lower = mimeType.toLowerCase();
      if (lower === 'text/uri-list') {
        const buf = await blobToBuffer(await item.getType(mimeType).catch(() => null));
        if (buf) {
          for (const p of parseFileUriList(buf.toString('utf8'))) addPath(p);
        }
      } else if (lower.includes('nsfilenamespboardtype')) {
        const buf = await blobToBuffer(await item.getType(mimeType).catch(() => null));
        if (buf) {
          for (const p of parseMacPlistFilenames(buf)) addPath(p);
        }
      } else if (lower.includes('public.file-url')) {
        const buf = await blobToBuffer(await item.getType(mimeType).catch(() => null));
        if (buf) {
          for (const p of parseFileUriList(buf.toString('utf8'))) addPath(p);
        }
      } else if (lower.includes('cf_hdrop')) {
        const buf = await blobToBuffer(await item.getType(mimeType).catch(() => null));
        if (buf) {
          for (const p of parseWin32CfHdropBuffer(buf)) addPath(p);
        }
      } else if (lower.includes('filenamew')) {
        const buf = await blobToBuffer(await item.getType(mimeType).catch(() => null));
        if (buf) {
          for (const p of parseWin32FileNameWBuffer(buf)) addPath(p);
        }
      }
    }
  }

  // Fallback to native OS multi-file pasteboard reader when Electron clipboard doesn't expose raw file paths
  if (seen.size === 0) {
    const osPaths =
      process.platform === 'darwin'
        ? readMacPasteboardPathsFallback()
        : process.platform === 'win32'
          ? readWin32PasteboardPathsFallback()
          : [];
    for (const p of osPaths) addPath(p);
  }

  if (seen.size > 0) {
    return {
      kind: 'files',
      paths: [...seen],
      cleanupPaths: [],
      sourceLabel: '剪贴板文件',
    };
  }

  // Image / screenshot fallback via W3C ClipboardItem image/* MIME types
  const imageTypes: Array<{ mime: string; ext: string }> = [
    { mime: 'image/png', ext: 'png' },
    { mime: 'image/jpeg', ext: 'jpg' },
    { mime: 'image/webp', ext: 'webp' },
  ];
  for (const item of items) {
    for (const { mime, ext } of imageTypes) {
      if (!item.types.includes(mime)) continue;
      const buf = await blobToBuffer(await item.getType(mime).catch(() => null));
      if (buf && buf.length > 0) {
        const dir = join(stagingParentDir ?? join(tmpdir(), 'agent-hub-clipboard'), randomUUID());
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const targetPath = join(dir, formatScreenshotFilename(ext));
        writeFileSync(targetPath, buf, { mode: 0o600 });
        if (process.platform !== 'win32') {
          try {
            chmodSync(targetPath, 0o600);
          } catch {
            /* Best-effort mode hardening. */
          }
        }
        return {
          kind: 'image',
          paths: [targetPath],
          cleanupPaths: [dir],
          sourceLabel: '剪贴板图片',
        };
      }
    }
  }

  return {
    kind: 'empty',
    paths: [],
    cleanupPaths: [],
    sourceLabel: '',
  };
}
