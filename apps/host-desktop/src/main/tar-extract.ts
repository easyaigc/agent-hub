import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, normalize, relative, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const TAR_BLOCK_BYTES = 512;
const MAX_TAR_ENTRIES = 50_000;
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

function readNullTerminatedAscii(buf: Buffer, start: number, len: number): string {
  let end = start;
  const limit = start + len;
  while (end < limit && buf[end] !== 0) end++;
  return buf.subarray(start, end).toString('utf8');
}

function parseTarOctal(buf: Buffer, start: number, len: number): number {
  const raw = buf.subarray(start, start + len);
  // Support GNU base-256 binary size encoding for large entries.
  if (raw.length > 0 && (raw[0]! & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < raw.length; i++) {
      val = val * 256 + raw[i]!;
    }
    return val;
  }
  const text = readNullTerminatedAscii(buf, start, len).trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid tar numeric field: ${text}`);
  }
  return parsed;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  const text = data.toString('utf8');
  let cursor = 0;
  while (cursor < text.length) {
    const space = text.indexOf(' ', cursor);
    if (space <= cursor) break;
    const recLen = Number.parseInt(text.slice(cursor, space), 10);
    if (!Number.isFinite(recLen) || recLen <= 0) break;
    const record = text.slice(space + 1, cursor + recLen);
    cursor += recLen;
    const trimmed = record.endsWith('\n') ? record.slice(0, -1) : record;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      result[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  }
  return result;
}

function resolveSafeEntryPath(destRoot: string, rawName: string): string | null {
  const cleaned = rawName.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return null;
  if (cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned) || cleaned.includes('\0')) {
    throw new Error(`Unsafe tar entry path: ${rawName}`);
  }
  const parts = cleaned.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe tar path traversal: ${rawName}`);
  }
  const resolvedDest = resolve(destRoot);
  const target = resolve(resolvedDest, normalize(cleaned));
  const rel = relative(resolvedDest, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Tar entry escapes destination root: ${rawName}`);
  }
  return target;
}

/**
 * Pure-Node, zero-subprocess `.tar.gz` extractor for `host-runtime.tar.gz`.
 * Eliminates dependency on Windows `System32/tar.exe` (bsdtar).
 * Only permits regular files and directories; strictly rejects symlinks, hardlinks,
 * special devices, and path traversal.
 */
export async function extractTarGzBufferSafe(
  gzipBytes: Buffer,
  destinationDir: string,
): Promise<{ files: number; directories: number }> {
  const tarBytes = gunzipSync(gzipBytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  const root = resolve(destinationDir);
  await mkdir(root, { recursive: true, mode: 0o700 });

  let offset = 0;
  let files = 0;
  let directories = 0;
  let entries = 0;
  let nextPaxPath: string | null = null;
  let nextGnuLongName: string | null = null;
  const createdDirs = new Set<string>([root]);

  const ensureDir = async (dirPath: string) => {
    if (createdDirs.has(dirPath)) return;
    await mkdir(dirPath, { recursive: true, mode: 0o700 });
    createdDirs.add(dirPath);
  };

  while (offset + TAR_BLOCK_BYTES <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    // Two consecutive zero blocks mark end-of-archive.
    if (header.every((b) => b === 0)) break;

    entries++;
    if (entries > MAX_TAR_ENTRIES) {
      throw new Error('Tar archive exceeds maximum allowed entries');
    }

    const expectedChecksum = parseTarOctal(header, 148, 8);
    let actualChecksum = 0;
    for (let i = 0; i < TAR_BLOCK_BYTES; i++) {
      actualChecksum += i >= 148 && i < 156 ? 32 : header[i]!;
    }
    if (actualChecksum !== expectedChecksum) {
      throw new Error('Tar header checksum mismatch');
    }

    const nameField = readNullTerminatedAscii(header, 0, 100);
    const prefixField = readNullTerminatedAscii(header, 345, 155);
    const mode = parseTarOctal(header, 100, 8) & 0o777;
    const size = parseTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156]!);

    const dataStart = offset + TAR_BLOCK_BYTES;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBytes.length) {
      throw new Error('Truncated tar entry payload');
    }
    const payload = tarBytes.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
    offset = dataStart + paddedSize;

    // PAX extended header for next entry ('x') or global ('g')
    if (typeFlag === 'x') {
      const pax = parsePaxRecords(payload);
      if (pax.path) nextPaxPath = pax.path;
      continue;
    }
    if (typeFlag === 'g') {
      continue;
    }
    // GNU LongLink filename ('L')
    if (typeFlag === 'L') {
      nextGnuLongName = readNullTerminatedAscii(payload, 0, payload.length);
      continue;
    }

    const rawName =
      nextPaxPath ?? nextGnuLongName ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
    nextPaxPath = null;
    nextGnuLongName = null;

    if (typeFlag === '5') {
      const targetDir = resolveSafeEntryPath(root, rawName);
      if (targetDir) {
        await ensureDir(targetDir);
        directories++;
      }
      continue;
    }
    if (typeFlag === '0' || typeFlag === '\0') {
      const targetFile = resolveSafeEntryPath(root, rawName);
      if (!targetFile) continue;
      await ensureDir(dirname(targetFile));
      const fileMode = process.platform === 'win32' ? 0o600 : mode || 0o644;
      await writeFile(targetFile, payload, { mode: fileMode });
      files++;
      continue;
    }

    throw new Error(`Unsupported tar entry type '${typeFlag}' for ${rawName}`);
  }

  return { files, directories };
}
