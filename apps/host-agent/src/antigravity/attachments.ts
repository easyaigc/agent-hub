import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'node:path';
import {
  RuntimeError,
  assertPrivateFile,
  htmlImageSources,
  localMessagePath,
  makePrivateDirectorySync,
  messageLinks,
  mobileVisualizationLinks,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
} from '@codex-manage/codex-adapter';
import { type Binding, putObject, readObject, uuid } from './bridge.js';

export interface StoredAntigravityAttachment {
  id: string;
  hostId: string;
  targetKey: string;
  threadId: string;
  name: string;
  storageName: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  stagedPath?: string;
  publishedPath?: string;
  originPath?: string;
  sourceStamp?: string;
  createdAt: string;
}

export interface VerifiedOpenedAttachment {
  record: AntigravityPublicAttachment;
  handle: FileHandle;
  filePath: string;
  stamp: string;
  assertCurrent: () => Promise<void>;
}

export interface AntigravityPublicAttachment {
  id: string;
  hostId: string;
  threadId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}

interface PinnedAntigravityLink {
  hostId: string;
  targetKey: string;
  threadId: string;
  sourceKey: string;
  referenceKey: string;
  realPath: string;
  createdAt: string;
}

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const INSPECT_CACHE_CAPACITY = 2048;
const O_NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;

function fileIdentity(st: BigIntStats): string {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.birthtimeNs].join(':');
}
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const SENSITIVE_FILENAME_PATTERN =
  /^(?:\.env(?:\..+)?|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials(?:\.[^.]+)?|secrets?(?:\.[^.]+)?)$/i;
const SENSITIVE_EXT_PATTERN = /^\.(?:pem|key|p12|pfx|keystore|jks)$/i;

function mediaTypeForFilename(name: string): string {
  switch (extname(name).toLowerCase()) {
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8';
    case '.txt':
    case '.log':
    case '.ts':
    case '.tsx':
    case '.js':
    case '.mjs':
    case '.cjs':
    case '.swift':
    case '.kt':
    case '.kts':
    case '.py':
    case '.rs':
    case '.go':
    case '.sh':
    case '.yml':
    case '.yaml':
    case '.toml':
    case '.xml':
    case '.css':
      return 'text/plain; charset=utf-8';
    case '.json':
      return 'application/json';
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.heic':
      return 'image/heic';
    case '.heif':
      return 'image/heif';
    case '.bmp':
      return 'image/bmp';
    case '.ico':
      return 'image/x-icon';
    case '.tif':
    case '.tiff':
      return 'image/tiff';
    case '.avif':
      return 'image/avif';
    case '.svg':
      return 'image/svg+xml';
    case '.pdf':
      return 'application/pdf';
    case '.wav':
      return 'audio/wav';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
      return 'audio/mp4';
    case '.mp4':
      return 'video/mp4';
    case '.mov':
      return 'video/quicktime';
    default:
      return 'application/octet-stream';
  }
}

function deterministicUuid(parts: readonly string[]): string {
  const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function normalizeReferencePath(reference: string): string | undefined {
  const trimmed = reference.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('\0')) {
    return undefined;
  }
  const raw = /^file:/i.test(trimmed)
    ? trimmed
    : (trimmed.split('#')[0]?.split('?')[0]?.trim() ?? '');
  if (!raw) return undefined;
  const local = localMessagePath(raw);
  if (!local) return undefined;
  const normalized = normalize(local);
  return normalized && normalized !== '.' ? normalized : undefined;
}

function referenceMatchKey(normalizedPath: string): string {
  return normalizedPath.normalize('NFC');
}

function stripCodeBlocksAndSpans(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\') {
      out += text.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (text[i] === '`') {
      let end = i + 1;
      while (text[end] === '`') end += 1;
      const close = text.indexOf(text.slice(i, end), end);
      if (close < 0) break;
      i = close + end - i - 1;
      out += ' ';
      continue;
    }
    out += text[i];
  }
  return out;
}

function extractNormalizedReferences(text: string): Set<string> {
  const refs = new Set<string>();
  if (!text) return refs;
  const rendered = mobileVisualizationLinks(text);
  for (const link of messageLinks(rendered)) {
    const normalized = normalizeReferencePath(link.reference);
    if (normalized) refs.add(referenceMatchKey(normalized));
  }
  for (const src of htmlImageSources(rendered)) {
    const normalized = normalizeReferencePath(src);
    if (normalized) refs.add(referenceMatchKey(normalized));
  }
  const plain = stripCodeBlocksAndSpans(rendered);
  for (const match of plain.matchAll(/^[ \t]{0,3}\[[^\]]+\]:[ \t]*(?:<([^>\r\n]+)>|([^\s]+))/gm)) {
    const dest = match[1] ?? match[2];
    const normalized = dest ? normalizeReferencePath(dest) : undefined;
    if (normalized) refs.add(referenceMatchKey(normalized));
  }
  for (const match of plain.matchAll(/<(file:[^>\r\n]+)>/gi)) {
    const normalized = match[1] ? normalizeReferencePath(match[1]) : undefined;
    if (normalized) refs.add(referenceMatchKey(normalized));
  }
  for (const match of plain.matchAll(/\bfile:(?:\/\/)?\/[^\s<>)\]"'`]+/gi)) {
    const raw = match[0];
    const normalized = normalizeReferencePath(raw);
    if (normalized) refs.add(referenceMatchKey(normalized));
    const trimmed = raw.replace(/[.,;:!?，。；：、）】》」』]+$/, '');
    if (trimmed && trimmed !== raw) {
      const trimmedNorm = normalizeReferencePath(trimmed);
      if (trimmedNorm) refs.add(referenceMatchKey(trimmedNorm));
    }
  }
  return refs;
}

function resolveReferenceToPath(
  reference: string,
  baseDirs: readonly string[],
  requireAbsoluteWhenNoBase = true,
): string {
  const trimmed = reference.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('\0')) {
    throw new RuntimeError(400, '无效文件引用');
  }
  const normalized = normalizeReferencePath(trimmed);
  if (!normalized) {
    if (/^file:/i.test(trimmed)) {
      throw new RuntimeError(400, '无法解析 file:// 文件链接');
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
      throw new RuntimeError(400, '仅支持本地受控文件链接');
    }
    throw new RuntimeError(400, '无效文件引用');
  }
  if (isAbsolute(normalized)) return resolve(normalized);
  const validBases = baseDirs.filter((dir) => Boolean(dir));
  if (validBases.length > 0) {
    for (const baseDir of validBases) {
      const candidate = resolve(baseDir, normalized);
      if (isWithinRoot(resolve(baseDir), candidate) && existsSync(candidate)) {
        return candidate;
      }
    }
    return resolve(validBases[0]!, normalized);
  }
  if (requireAbsoluteWhenNoBase) {
    throw new RuntimeError(400, '消息文件引用必须为绝对路径或 file:// 链接');
  }
  throw new RuntimeError(400, '无效文件引用');
}

function isWithinRoot(realRoot: string, realFile: string): string | null {
  const rel = relative(realRoot, realFile);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel;
}

function isSensitivePathSegment(segment: string): boolean {
  return segment === '.git' || SENSITIVE_FILENAME_PATTERN.test(segment);
}

function sensitiveBlockedRoots(bindingDirectory: string): string[] {
  const home = homedir();
  return [
    bindingDirectory,
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.kube'),
    join(home, '.config', 'agent-hub'),
    join(home, 'Library', 'Keychains'),
    '/etc',
    '/private/etc',
    '/Library/Keychains',
  ];
}

function isWithinSensitiveRoot(realFile: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    try {
      const realRoot = realpathSync(root);
      if (realFile === realRoot || isWithinRoot(realRoot, realFile) !== null) {
        return true;
      }
    } catch {
      /* skip invalid root */
    }
  }
  return false;
}

function referenceMentionedInText(text: string, reference: string): boolean {
  if (!text) return false;
  const target = normalizeReferencePath(reference);
  if (!target) return false;
  return extractNormalizedReferences(text).has(referenceMatchKey(target));
}

export function sanitizeDisplayFilename(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/')).trim();
  if (
    !base ||
    base === '.' ||
    base === '..' ||
    base.length > 180 ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(base) ||
    /[<>:"|?*/\\]/.test(base) ||
    WINDOWS_RESERVED_NAME.test(base)
  ) {
    throw new RuntimeError(400, '附件文件名包含不允许的字符或保留名');
  }
  return base;
}

function safeExtension(name: string): string {
  const ext = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '.bin';
}

function assertNoSymlinkPath(root: string, targetPath: string) {
  const resolvedRoot = realpathSync(root);
  const rel = relative(resolvedRoot, resolve(targetPath));
  if (!rel || rel.startsWith('..') || rel.includes('../') || rel.includes('..\\')) {
    throw new RuntimeError(403, '附件路径越出受控目录');
  }
  const parts = rel.split(/[\\/]/).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of parts) {
    cursor = join(cursor, part);
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new RuntimeError(409, '附件目录包含符号链接，已拒绝访问');
      }
    }
  }
}

function ensureSafeSubdir(root: string, segments: readonly string[]): string {
  const safeRoot = realpathSync(root);
  let cursor = safeRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (existsSync(cursor)) {
      const st = lstatSync(cursor);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        throw new RuntimeError(409, '附件目录类型异常或包含符号链接');
      }
    } else {
      // Use makePrivateDirectorySync so Windows creates the directory with
      // Current User owner & private DACL (never Administrators-owned mkdirSync).
      makePrivateDirectorySync(cursor);
    }
  }
  return realpathSync(cursor);
}

function writePrivateAtomicFromBytes(destPath: string, bytes: Buffer): void {
  const pending = destPath + '.' + randomUUID();
  const fd = openPrivateFileSync(pending, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    protectWindowsStateFile(pending);
    renameSync(pending, destPath);
  } catch (error) {
    try {
      unlinkSync(pending);
    } catch {
      /* ignore cleanup */
    }
    throw error;
  }
}

function sha256File(filePath: string): { sizeBytes: number; sha256: string } {
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new RuntimeError(409, '附件源文件不是常规文件');
  }
  const buf = readFileSync(filePath);
  return {
    sizeBytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

function toPublicAttachment(record: StoredAntigravityAttachment): AntigravityPublicAttachment {
  return {
    id: record.id,
    hostId: record.hostId,
    threadId: record.threadId,
    name: record.name,
    mediaType: record.mediaType,
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
  };
}

/**
 * Host-owned attachment staging and controlled per-conversation publishing for Antigravity.
 * - Staging lives in Host private state (never writable by the model).
 * - Published copies live under `<dataRoot>/brain/<convId>/scratch/mobile-attachments/<id>/<safeName>`.
 * - Never grants arbitrary workspace or brain root downloads.
 */
export class AntigravityAttachments {
  private readonly stagingRoot: string;
  private readonly linksRoot: string;
  private readonly inspectCache = new Map<
    string,
    { identity: string; sizeBytes: number; sha256: string }
  >();
  private readonly inspectPending = new Map<
    string,
    Promise<{ identity: string; sizeBytes: number; sha256: string }>
  >();

  constructor(
    private readonly hostId: string,
    private readonly targetKey: string,
    private readonly binding: Binding,
  ) {
    this.stagingRoot = join(binding.directory, 'attachments-staging');
    this.linksRoot = join(this.stagingRoot, 'links');
    makePrivateDirectorySync(this.stagingRoot);
    protectWindowsStateDirectory(this.stagingRoot);
    makePrivateDirectorySync(this.linksRoot);
    protectWindowsStateDirectory(this.linksRoot);
  }

  private recordDir(id: string): string {
    if (!uuid(id)) throw new RuntimeError(400, '无效附件 ID');
    return join(this.stagingRoot, id);
  }

  private recordFile(id: string): string {
    return join(this.recordDir(id), 'meta.json');
  }

  validateUpload(input: {
    threadId?: string | null;
    name: string;
    sizeBytes: number;
    mediaType: string;
  }) {
    if (!input.threadId || !uuid(input.threadId)) {
      throw new RuntimeError(400, 'Antigravity 聊天附件必须指定有效会话 ID');
    }
    if (this.binding.mode === 'bound-v1' && input.threadId !== this.binding.conversationId) {
      throw new RuntimeError(409, 'Antigravity 绑定会话已变化');
    }
    sanitizeDisplayFilename(input.name);
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes <= 0 ||
      input.sizeBytes > MAX_ATTACHMENT_BYTES
    ) {
      throw new RuntimeError(413, '附件大小超出限制（最大 20 MiB）');
    }
    if (!input.mediaType || input.mediaType.length > 160) {
      throw new RuntimeError(400, '无效附件类型');
    }
  }

  registerFromFile(input: {
    id?: string;
    threadId: string;
    name: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
    sourcePath: string;
  }): AntigravityPublicAttachment {
    this.validateUpload(input);
    const id = (input.id ?? randomUUID()).toLowerCase();
    if (!uuid(id)) throw new RuntimeError(400, '无效附件 ID');

    const existing = this.readRecord(id);
    if (existing) {
      if (
        existing.targetKey !== this.targetKey ||
        existing.threadId !== input.threadId ||
        existing.sha256 !== input.sha256 ||
        existing.sizeBytes !== input.sizeBytes
      ) {
        throw new RuntimeError(409, '同一附件 ID 已绑定不同文件或会话');
      }
      return toPublicAttachment(existing);
    }

    const displayName = sanitizeDisplayFilename(input.name);
    const st = lstatSync(input.sourcePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new RuntimeError(409, '附件源文件不是常规文件');
    }
    const sourceBytes = readFileSync(input.sourcePath);
    const verifiedSha = createHash('sha256').update(sourceBytes).digest('hex');
    if (sourceBytes.length !== input.sizeBytes || verifiedSha !== input.sha256.toLowerCase()) {
      throw new RuntimeError(409, '上传附件摘要或长度校验失败');
    }
    const verified = { sizeBytes: sourceBytes.length, sha256: verifiedSha };

    const dir = this.recordDir(id);
    makePrivateDirectorySync(dir);
    protectWindowsStateDirectory(dir);
    const storageName = id + safeExtension(displayName);
    const stagedPath = join(dir, storageName);
    writePrivateAtomicFromBytes(stagedPath, sourceBytes);

    const record: StoredAntigravityAttachment = {
      id,
      hostId: this.hostId,
      targetKey: this.targetKey,
      threadId: input.threadId,
      name: displayName,
      storageName,
      mediaType: input.mediaType,
      sizeBytes: verified.sizeBytes,
      sha256: verified.sha256,
      stagedPath,
      createdAt: new Date().toISOString(),
    };
    putObject(this.recordFile(id), record);
    return toPublicAttachment(record);
  }

  registerFromBuffer(input: {
    id?: string;
    threadId: string;
    name: string;
    mediaType: string;
    sha256: string;
    bytes: Buffer;
  }): AntigravityPublicAttachment {
    this.validateUpload({
      threadId: input.threadId,
      name: input.name,
      sizeBytes: input.bytes.length,
      mediaType: input.mediaType,
    });
    const actualSha = createHash('sha256').update(input.bytes).digest('hex');
    if (actualSha !== input.sha256.toLowerCase()) {
      throw new RuntimeError(409, '附件内容与 SHA-256 摘要不匹配');
    }
    const id = (input.id ?? randomUUID()).toLowerCase();
    const existing = this.readRecord(id);
    if (existing) {
      if (
        existing.targetKey !== this.targetKey ||
        existing.threadId !== input.threadId ||
        existing.sha256 !== actualSha ||
        existing.sizeBytes !== input.bytes.length
      ) {
        throw new RuntimeError(409, '同一附件 ID 已绑定不同文件或会话');
      }
      return toPublicAttachment(existing);
    }

    const displayName = sanitizeDisplayFilename(input.name);
    const dir = this.recordDir(id);
    makePrivateDirectorySync(dir);
    protectWindowsStateDirectory(dir);
    const storageName = id + safeExtension(displayName);
    const stagedPath = join(dir, storageName);
    const pending = stagedPath + '.' + randomUUID();
    const fd = openPrivateFileSync(pending, 'wx');
    try {
      writeFileSync(fd, input.bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      protectWindowsStateFile(pending);
      renameSync(pending, stagedPath);
    } catch (error) {
      try {
        unlinkSync(pending);
      } catch {
        /* ignore cleanup */
      }
      throw error;
    }

    const record: StoredAntigravityAttachment = {
      id,
      hostId: this.hostId,
      targetKey: this.targetKey,
      threadId: input.threadId,
      name: displayName,
      storageName,
      mediaType: input.mediaType,
      sizeBytes: input.bytes.length,
      sha256: actualSha,
      stagedPath,
      createdAt: new Date().toISOString(),
    };
    putObject(this.recordFile(id), record);
    return toPublicAttachment(record);
  }

  readRecord(id: string): StoredAntigravityAttachment | undefined {
    if (!uuid(id)) return undefined;
    const file = this.recordFile(id);
    if (!existsSync(file)) return undefined;
    assertPrivateFile(file);
    return readObject<StoredAntigravityAttachment>(file);
  }

  private assertSafeTargetFile(realFile: string): void {
    const fileName = basename(realFile);
    const segments = realFile.split(/[\\/]/).filter(Boolean);
    if (
      SENSITIVE_FILENAME_PATTERN.test(fileName) ||
      SENSITIVE_EXT_PATTERN.test(extname(fileName)) ||
      segments.some(isSensitivePathSegment) ||
      isWithinSensitiveRoot(realFile, sensitiveBlockedRoots(this.binding.directory))
    ) {
      throw new RuntimeError(403, '敏感凭据或密钥文件不允许通过手机读取');
    }
  }

  private async inspectFileStreaming(realFile: string): Promise<{
    identity: string;
    sizeBytes: number;
    sha256: string;
  }> {
    const checkLinkAndStat = async () => {
      let lst: BigIntStats;
      try {
        lst = await lstat(realFile, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          throw new RuntimeError(404, '目标文件不存在');
        }
        throw error;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new RuntimeError(403, '不允许读取符号链接或非常规文件');
      }
      const resolved = await realpath(realFile);
      if (resolved !== realFile) {
        throw new RuntimeError(403, '文件链接的真实目标已变化，请在电脑上核对原消息');
      }
      return lst;
    };

    const beforeStat = await checkLinkAndStat();
    const beforeId = fileIdentity(beforeStat);
    const cached = this.inspectCache.get(realFile);
    if (cached && cached.identity === beforeId) {
      this.inspectCache.delete(realFile);
      this.inspectCache.set(realFile, cached);
      return cached;
    }
    this.inspectCache.delete(realFile);

    const pendingKey = `${realFile}\0${beforeId}`;
    let work = this.inspectPending.get(pendingKey);
    if (!work) {
      work = (async () => {
        const handle = await open(realFile, constants.O_RDONLY | O_NOFOLLOW_FLAG);
        try {
          const openedStat = await handle.stat({ bigint: true });
          if (!openedStat.isFile() || fileIdentity(openedStat) !== beforeId) {
            throw new RuntimeError(409, '文件已发生变化，请刷新对话');
          }
          const total = Number(openedStat.size);
          if (!Number.isSafeInteger(total) || total < 0) {
            throw new RuntimeError(413, '文件长度超出支持范围');
          }
          const hash = createHash('sha256');
          const chunk = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, total)));
          let position = 0;
          for (;;) {
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
            if (!bytesRead) break;
            if (position + bytesRead > total) {
              throw new RuntimeError(409, '文件已发生变化，请刷新对话');
            }
            hash.update(chunk.subarray(0, bytesRead));
            position += bytesRead;
            await setImmediate();
          }
          if (position !== total) {
            throw new RuntimeError(409, '文件已发生变化，请刷新对话');
          }
          const afterOpenStat = await handle.stat({ bigint: true });
          const afterPathStat = await checkLinkAndStat();
          if (
            fileIdentity(afterOpenStat) !== beforeId ||
            fileIdentity(afterPathStat) !== beforeId
          ) {
            throw new RuntimeError(409, '文件已发生变化，请刷新对话');
          }
          const result = {
            identity: beforeId,
            sizeBytes: position,
            sha256: hash.digest('hex'),
          };
          this.inspectCache.delete(realFile);
          this.inspectCache.set(realFile, result);
          while (this.inspectCache.size > INSPECT_CACHE_CAPACITY) {
            const oldest = this.inspectCache.keys().next().value;
            if (oldest === undefined) break;
            this.inspectCache.delete(oldest);
          }
          return result;
        } finally {
          await handle.close();
        }
      })();
      this.inspectPending.set(pendingKey, work);
    }
    try {
      const metadata = await work;
      const afterStat = await checkLinkAndStat();
      if (fileIdentity(afterStat) !== beforeId) {
        throw new RuntimeError(409, '文件已发生变化，请刷新对话');
      }
      return metadata;
    } finally {
      if (this.inspectPending.get(pendingKey) === work) {
        this.inspectPending.delete(pendingKey);
      }
    }
  }

  private registerResolvedLink(input: {
    id: string;
    threadId: string;
    name: string;
    mediaType: string;
    sizeBytes: number;
    sha256: string;
    originPath: string;
    sourceStamp: string;
  }): AntigravityPublicAttachment {
    if (!uuid(input.threadId)) {
      throw new RuntimeError(400, 'Antigravity 聊天附件必须指定有效会话 ID');
    }
    if (this.binding.mode === 'bound-v1' && input.threadId !== this.binding.conversationId) {
      throw new RuntimeError(409, 'Antigravity 绑定会话已变化');
    }
    const displayName = sanitizeDisplayFilename(input.name);
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
      throw new RuntimeError(413, '文件长度超出支持范围');
    }
    if (!input.mediaType || input.mediaType.length > 160) {
      throw new RuntimeError(400, '无效附件类型');
    }
    const id = input.id.toLowerCase();
    if (!uuid(id)) throw new RuntimeError(400, '无效附件 ID');

    const existing = this.readRecord(id);
    if (existing) {
      if (
        existing.targetKey !== this.targetKey ||
        existing.threadId !== input.threadId ||
        existing.sha256 !== input.sha256 ||
        existing.sizeBytes !== input.sizeBytes ||
        (existing.originPath && existing.originPath !== input.originPath)
      ) {
        throw new RuntimeError(409, '同一附件 ID 已绑定不同文件或会话');
      }
      if (existing.originPath !== input.originPath || existing.sourceStamp !== input.sourceStamp) {
        putObject(this.recordFile(id), {
          ...existing,
          originPath: input.originPath,
          sourceStamp: input.sourceStamp,
        });
      }
      return toPublicAttachment(existing);
    }

    const dir = this.recordDir(id);
    makePrivateDirectorySync(dir);
    protectWindowsStateDirectory(dir);
    const storageName = id + safeExtension(displayName);
    const record: StoredAntigravityAttachment = {
      id,
      hostId: this.hostId,
      targetKey: this.targetKey,
      threadId: input.threadId,
      name: displayName,
      storageName,
      mediaType: input.mediaType,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
      originPath: input.originPath,
      sourceStamp: input.sourceStamp,
      createdAt: new Date().toISOString(),
    };
    putObject(this.recordFile(id), record);
    return toPublicAttachment(record);
  }

  /**
   * Publishes verified staged attachments into the conversation's private scratch area
   * so Antigravity can read them via read_file without touching project Git trees.
   */
  publishForConversation(
    conversationId: string,
    attachmentIds: readonly string[],
  ): StoredAntigravityAttachment[] {
    if (!uuid(conversationId)) throw new RuntimeError(400, '无效会话 ID');
    const published: StoredAntigravityAttachment[] = [];
    for (const id of attachmentIds) {
      const record = this.readRecord(id);
      if (!record || record.targetKey !== this.targetKey || record.threadId !== conversationId) {
        throw new RuntimeError(409, '附件不存在或不属于当前 Antigravity 会话');
      }
      if (!record.stagedPath) {
        throw new RuntimeError(409, '链接解析文件不支持作为上传附件发送');
      }
      const verified = sha256File(record.stagedPath);
      if (verified.sha256 !== record.sha256 || verified.sizeBytes !== record.sizeBytes) {
        throw new RuntimeError(409, '暂存附件完整性校验失败，已停止发送');
      }

      if (!existsSync(this.binding.dataRoot)) {
        throw new RuntimeError(409, 'Antigravity 数据目录不存在，无法发布附件引用');
      }
      const brainDir = ensureSafeSubdir(this.binding.dataRoot, [
        'brain',
        conversationId,
        'scratch',
        'mobile-attachments',
        record.id,
      ]);
      const dest = join(brainDir, record.storageName);
      assertNoSymlinkPath(this.binding.dataRoot, dest);

      if (!existsSync(dest)) {
        const stagedBytes = readFileSync(record.stagedPath);
        if (
          stagedBytes.length !== record.sizeBytes ||
          createHash('sha256').update(stagedBytes).digest('hex') !== record.sha256
        ) {
          throw new RuntimeError(409, '暂存附件完整性校验失败，已停止发送');
        }
        writePrivateAtomicFromBytes(dest, stagedBytes);
      } else {
        const existingDest = sha256File(dest);
        if (existingDest.sha256 !== record.sha256) {
          throw new RuntimeError(409, '目标附件位置内容不一致，已拒绝覆盖');
        }
      }

      const updated: StoredAntigravityAttachment = { ...record, publishedPath: dest };
      putObject(this.recordFile(record.id), updated);
      published.push(updated);
    }
    return published;
  }

  publicAttachmentsForIds(
    conversationId: string,
    attachmentIds: readonly string[],
  ): AntigravityPublicAttachment[] {
    const result: AntigravityPublicAttachment[] = [];
    for (const id of attachmentIds) {
      const record = this.readRecord(id);
      if (!record || record.targetKey !== this.targetKey || record.threadId !== conversationId) {
        continue;
      }
      result.push(toPublicAttachment(record));
    }
    return result;
  }

  readVerifiedAttachmentBytes(
    conversationId: string,
    attachmentId: string,
  ): { record: AntigravityPublicAttachment; bytes: Buffer } {
    const record = this.readRecord(attachmentId);
    if (!record || record.targetKey !== this.targetKey || record.threadId !== conversationId) {
      throw new RuntimeError(410, '附件不存在或不属于当前会话');
    }
    if (record.sizeBytes > MAX_ATTACHMENT_BYTES) {
      throw new RuntimeError(413, '文件超过 20 MiB 内存读取上限，请使用流式下载');
    }
    let filePath: string;
    if (record.stagedPath) {
      if (!existsSync(record.stagedPath)) {
        throw new RuntimeError(410, '附件文件已不存在');
      }
      assertPrivateFile(record.stagedPath);
      if (realpathSync(dirname(record.stagedPath)) !== realpathSync(this.recordDir(record.id))) {
        throw new RuntimeError(403, '附件路径校验失败');
      }
      filePath = record.stagedPath;
    } else if (record.originPath) {
      if (!existsSync(record.originPath)) {
        throw new RuntimeError(410, '附件文件已不存在');
      }
      const lst = lstatSync(record.originPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new RuntimeError(403, '不允许读取符号链接或非常规文件');
      }
      const real = realpathSync(record.originPath);
      if (real !== record.originPath) {
        throw new RuntimeError(403, '文件链接的真实目标已变化，请在电脑上核对原消息');
      }
      this.assertSafeTargetFile(real);
      filePath = real;
    } else {
      throw new RuntimeError(410, '附件文件已不存在');
    }
    const bytes = readFileSync(filePath);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== record.sizeBytes || actualSha !== record.sha256) {
      throw new RuntimeError(409, '附件内容已变化，请重新解析');
    }
    return { record: toPublicAttachment(record), bytes };
  }

  async openVerifiedAttachment(
    conversationId: string,
    attachmentId: string,
  ): Promise<VerifiedOpenedAttachment> {
    const record = this.readRecord(attachmentId);
    if (!record || record.targetKey !== this.targetKey || record.threadId !== conversationId) {
      throw new RuntimeError(410, '附件不存在或不属于当前会话');
    }
    let filePath: string;
    let isStaged = false;
    if (record.stagedPath) {
      if (!existsSync(record.stagedPath)) {
        throw new RuntimeError(410, '附件文件已不存在');
      }
      assertPrivateFile(record.stagedPath);
      if (realpathSync(dirname(record.stagedPath)) !== realpathSync(this.recordDir(record.id))) {
        throw new RuntimeError(403, '附件路径校验失败');
      }
      filePath = record.stagedPath;
      isStaged = true;
    } else if (record.originPath) {
      let lst: BigIntStats;
      try {
        lst = await lstat(record.originPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          throw new RuntimeError(410, '附件文件已不存在');
        }
        throw error;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new RuntimeError(403, '不允许读取符号链接或非常规文件');
      }
      const real = await realpath(record.originPath);
      if (real !== record.originPath) {
        throw new RuntimeError(403, '文件链接的真实目标已变化，请在电脑上核对原消息');
      }
      this.assertSafeTargetFile(real);
      filePath = real;
    } else {
      throw new RuntimeError(410, '附件文件已不存在');
    }

    const handle = await open(filePath, constants.O_RDONLY | O_NOFOLLOW_FLAG);
    try {
      const st = await handle.stat({ bigint: true });
      if (!st.isFile() || Number(st.size) !== record.sizeBytes) {
        throw new RuntimeError(409, '附件内容已变化，请重新解析');
      }
      const openedStamp = fileIdentity(st);
      if (isStaged) {
        const expectedStamp = openedStamp;
        const pathStat = await lstat(filePath, { bigint: true });
        if (fileIdentity(pathStat) !== expectedStamp) {
          throw new RuntimeError(409, '附件内容已变化，请重新解析');
        }
        const assertCurrent = async () => {
          const current = await lstat(filePath, { bigint: true });
          if (
            current.isSymbolicLink() ||
            !current.isFile() ||
            fileIdentity(current) !== expectedStamp
          ) {
            throw new RuntimeError(409, '附件内容已变化，请重新解析');
          }
        };
        return {
          record: toPublicAttachment(record),
          handle,
          filePath,
          stamp: expectedStamp,
          assertCurrent,
        };
      }

      if (!record.sourceStamp || record.sourceStamp !== openedStamp) {
        const inspected = await this.inspectFileStreaming(filePath);
        if (inspected.sizeBytes !== record.sizeBytes || inspected.sha256 !== record.sha256) {
          throw new RuntimeError(409, '附件内容已变化，请重新解析');
        }
      }
      const expectedStamp = openedStamp;
      const assertCurrent = async () => {
        let current: BigIntStats;
        try {
          current = await lstat(filePath, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            throw new RuntimeError(410, '附件文件已不存在');
          }
          throw error;
        }
        if (current.isSymbolicLink() || !current.isFile()) {
          throw new RuntimeError(403, '不允许读取符号链接或非常规文件');
        }
        if ((await realpath(filePath)) !== filePath) {
          throw new RuntimeError(403, '文件链接的真实目标已变化，请在电脑上核对原消息');
        }
        if (fileIdentity(current) !== expectedStamp) {
          throw new RuntimeError(409, '附件内容已变化，请重新解析');
        }
      };
      return {
        record: toPublicAttachment(record),
        handle,
        filePath,
        stamp: expectedStamp,
        assertCurrent,
      };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async verifyAttachmentMetadata(
    conversationId: string,
    attachmentId: string,
  ): Promise<AntigravityPublicAttachment> {
    const opened = await this.openVerifiedAttachment(conversationId, attachmentId);
    try {
      return opened.record;
    } finally {
      await opened.handle.close();
    }
  }

  private pinLinkTarget(
    conversationId: string,
    sourceKey: string,
    reference: string,
    realFile: string,
  ): void {
    const normalized = normalizeReferencePath(reference);
    if (!normalized) {
      throw new RuntimeError(400, '无效文件引用');
    }
    const referenceKey = referenceMatchKey(normalized);
    const linkId = deterministicUuid([
      'antigravity-link-target-v1',
      this.targetKey,
      conversationId,
      sourceKey,
      referenceKey,
    ]);
    const file = join(this.linksRoot, `${linkId}.json`);
    if (existsSync(file)) {
      assertPrivateFile(file);
      const existing = readObject<PinnedAntigravityLink>(file);
      if (
        existing &&
        existing.targetKey === this.targetKey &&
        existing.threadId === conversationId &&
        existing.sourceKey === sourceKey &&
        existing.referenceKey === referenceKey
      ) {
        if (existing.realPath !== realFile) {
          throw new RuntimeError(403, '文件链接的真实目标已变化，请在电脑上核对原消息');
        }
        return;
      }
    }
    putObject(file, {
      hostId: this.hostId,
      targetKey: this.targetKey,
      threadId: conversationId,
      sourceKey,
      referenceKey,
      realPath: realFile,
      createdAt: new Date().toISOString(),
    } satisfies PinnedAntigravityLink);
  }

  private isInsideCurrentBrainArtifact(realFile: string, conversationId: string): boolean {
    const brainRoot = join(this.binding.dataRoot, 'brain');
    if (!existsSync(brainRoot)) return false;
    const realBrainRoot = realpathSync(brainRoot);
    const relFromBrainRoot = isWithinRoot(realBrainRoot, realFile);
    if (relFromBrainRoot === null) return false;
    const segments = relFromBrainRoot.split(/[\\/]/);
    if (segments[0] !== conversationId || segments[1] === '.system_generated') {
      throw new RuntimeError(403, '文件不在当前 Antigravity 会话产物或项目受控目录内');
    }
    return true;
  }

  private async resolveAuthorizedFile(input: {
    conversationId: string;
    candidatePath: string;
    projectRoots: readonly string[];
    documentBaseDir?: string;
    allowExplicitOutsideFile: boolean;
    linkBinding: { sourceKey: string; reference: string };
  }): Promise<AntigravityPublicAttachment> {
    const {
      conversationId,
      candidatePath,
      projectRoots,
      documentBaseDir,
      allowExplicitOutsideFile,
      linkBinding,
    } = input;
    if (!uuid(conversationId)) throw new RuntimeError(400, '无效会话 ID');
    if (this.binding.mode === 'bound-v1' && conversationId !== this.binding.conversationId) {
      throw new RuntimeError(409, 'Antigravity 绑定会话已变化');
    }
    if (!existsSync(candidatePath)) {
      throw new RuntimeError(404, '目标文件不存在');
    }
    const lst = lstatSync(candidatePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new RuntimeError(403, '不允许读取符号链接或非常规文件');
    }
    const realFile = realpathSync(candidatePath);
    const fileName = basename(realFile);
    this.assertSafeTargetFile(realFile);

    let withinControlledRoot = this.isInsideCurrentBrainArtifact(realFile, conversationId);
    if (!withinControlledRoot) {
      for (const root of projectRoots) {
        if (!root || !existsSync(root)) continue;
        try {
          const realRoot = realpathSync(root);
          const relRoot = isWithinRoot(realRoot, realFile);
          if (!relRoot) continue;
          withinControlledRoot = true;
          break;
        } catch {
          /* skip invalid root */
        }
      }
    }
    if (!withinControlledRoot && documentBaseDir && existsSync(documentBaseDir)) {
      try {
        const realDocBase = realpathSync(documentBaseDir);
        if (isWithinRoot(realDocBase, realFile) !== null) {
          withinControlledRoot = true;
        }
      } catch {
        /* skip invalid document base dir */
      }
    }
    if (!withinControlledRoot && !allowExplicitOutsideFile) {
      throw new RuntimeError(403, '文件不在当前 Antigravity 会话产物或项目受控目录内');
    }

    this.pinLinkTarget(conversationId, linkBinding.sourceKey, linkBinding.reference, realFile);

    const displayName = sanitizeDisplayFilename(fileName);
    const verified = await this.inspectFileStreaming(realFile);
    const id = deterministicUuid([
      'antigravity-link-v1',
      this.targetKey,
      conversationId,
      realFile,
      verified.sha256,
    ]);
    return this.registerResolvedLink({
      id,
      threadId: conversationId,
      name: displayName,
      mediaType: mediaTypeForFilename(displayName),
      sizeBytes: verified.sizeBytes,
      sha256: verified.sha256,
      originPath: realFile,
      sourceStamp: verified.identity,
    });
  }

  async resolveMessageLink(input: {
    conversationId: string;
    messageId: string;
    messageRole: string;
    messageKind: string;
    messageText: string;
    reference: string;
    projectRoots: readonly string[];
  }): Promise<AntigravityPublicAttachment> {
    if (input.messageRole !== 'assistant' || input.messageKind !== 'agentMessage') {
      throw new RuntimeError(403, '仅电脑助手回复消息中的文件链接可解析');
    }
    if (!referenceMentionedInText(input.messageText, input.reference)) {
      throw new RuntimeError(403, '消息正文未包含该文件链接');
    }
    const normalizedRef = normalizeReferencePath(input.reference);
    const allowExplicitOutsideFile = Boolean(normalizedRef && isAbsolute(normalizedRef));
    const convBrainDir = uuid(input.conversationId)
      ? join(this.binding.dataRoot, 'brain', input.conversationId)
      : '';
    const baseDirs = [...input.projectRoots, ...(convBrainDir ? [convBrainDir] : [])];
    const candidatePath = resolveReferenceToPath(input.reference, baseDirs, true);
    return await this.resolveAuthorizedFile({
      conversationId: input.conversationId,
      candidatePath,
      projectRoots: input.projectRoots,
      allowExplicitOutsideFile,
      linkBinding: { sourceKey: `msg:${input.messageId}`, reference: input.reference },
    });
  }

  async resolveDocumentLink(input: {
    conversationId: string;
    sourceAttachmentId: string;
    sourceSha256: string;
    reference: string;
    projectRoots: readonly string[];
  }): Promise<AntigravityPublicAttachment> {
    const sourceRecord = this.readRecord(input.sourceAttachmentId);
    if (
      !sourceRecord ||
      sourceRecord.targetKey !== this.targetKey ||
      sourceRecord.threadId !== input.conversationId
    ) {
      throw new RuntimeError(410, '源文档不存在或不属于当前会话');
    }
    const { record, bytes } = this.readVerifiedAttachmentBytes(
      input.conversationId,
      input.sourceAttachmentId,
    );
    if (record.sha256 !== input.sourceSha256.toLowerCase()) {
      throw new RuntimeError(409, '源文档内容已更新，请重新打开后再点链接');
    }
    const text = bytes.toString('utf8');
    if (!referenceMentionedInText(text, input.reference)) {
      throw new RuntimeError(403, '源文档未包含该文件链接');
    }
    const normalizedRef = normalizeReferencePath(input.reference);
    const allowExplicitOutsideFile = Boolean(normalizedRef && isAbsolute(normalizedRef));
    const documentBaseDir = sourceRecord.originPath ? dirname(sourceRecord.originPath) : undefined;
    const baseDirs = documentBaseDir ? [documentBaseDir] : [];
    const candidatePath = resolveReferenceToPath(input.reference, baseDirs, false);
    return await this.resolveAuthorizedFile({
      conversationId: input.conversationId,
      candidatePath,
      projectRoots: input.projectRoots,
      ...(documentBaseDir ? { documentBaseDir } : {}),
      allowExplicitOutsideFile,
      linkBinding: { sourceKey: `doc:${input.sourceAttachmentId}`, reference: input.reference },
    });
  }
}

export function formatAttachmentReferenceBlock(
  _operationId: string,
  attachments: readonly StoredAntigravityAttachment[],
): string {
  if (attachments.length === 0) return '';
  return attachments
    .map((item) => `[附件] ${item.name}: ${item.publishedPath ?? item.stagedPath}`)
    .join('\n');
}
