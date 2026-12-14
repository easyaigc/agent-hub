import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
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
  stagedPath: string;
  publishedPath?: string;
  originPath?: string;
  createdAt: string;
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

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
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

  constructor(
    private readonly hostId: string,
    private readonly targetKey: string,
    private readonly binding: Binding,
  ) {
    this.stagingRoot = join(binding.directory, 'attachments-staging');
    makePrivateDirectorySync(this.stagingRoot);
    protectWindowsStateDirectory(this.stagingRoot);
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
    if (!existsSync(record.stagedPath)) {
      throw new RuntimeError(410, '附件文件已不存在');
    }
    assertPrivateFile(record.stagedPath);
    if (realpathSync(dirname(record.stagedPath)) !== realpathSync(this.recordDir(record.id))) {
      throw new RuntimeError(403, '附件路径校验失败');
    }
    const bytes = readFileSync(record.stagedPath);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== record.sizeBytes || actualSha !== record.sha256) {
      throw new RuntimeError(409, '附件内容已变化，请重新解析');
    }
    return { record: toPublicAttachment(record), bytes };
  }

  private resolveAllowlistedFile(input: {
    conversationId: string;
    candidatePath: string;
    projectRoots: readonly string[];
  }): AntigravityPublicAttachment {
    const { conversationId, candidatePath, projectRoots } = input;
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
    if (
      SENSITIVE_FILENAME_PATTERN.test(fileName) ||
      SENSITIVE_EXT_PATTERN.test(extname(fileName))
    ) {
      throw new RuntimeError(403, '敏感凭据或密钥文件不允许通过手机读取');
    }

    let allowed = false;
    const convBrainDir = join(this.binding.dataRoot, 'brain', conversationId);
    if (existsSync(convBrainDir)) {
      const realBrain = realpathSync(convBrainDir);
      const relBrain = isWithinRoot(realBrain, realFile);
      if (relBrain) {
        const firstSegment = relBrain.split(/[\\/]/)[0];
        if (firstSegment !== '.system_generated') {
          allowed = true;
        }
      }
    }
    if (!allowed) {
      for (const root of projectRoots) {
        if (!root || !existsSync(root)) continue;
        try {
          const realRoot = realpathSync(root);
          const relRoot = isWithinRoot(realRoot, realFile);
          if (!relRoot) continue;
          const segments = relRoot.split(/[\\/]/);
          if (
            segments.includes('.git') ||
            segments.some((s) => SENSITIVE_FILENAME_PATTERN.test(s))
          ) {
            continue;
          }
          allowed = true;
          break;
        } catch {
          /* skip invalid root */
        }
      }
    }
    if (!allowed) {
      throw new RuntimeError(403, '文件不在当前 Antigravity 会话产物或项目受控目录内');
    }

    const displayName = sanitizeDisplayFilename(fileName);
    const verified = sha256File(realFile);
    if (verified.sizeBytes <= 0 || verified.sizeBytes > MAX_ATTACHMENT_BYTES) {
      throw new RuntimeError(413, '文件为空或超过 20 MiB 预览上限');
    }
    const id = deterministicUuid([
      'antigravity-link-v1',
      this.targetKey,
      conversationId,
      realFile,
      verified.sha256,
    ]);
    const pub = this.registerFromFile({
      id,
      threadId: conversationId,
      name: displayName,
      mediaType: mediaTypeForFilename(displayName),
      sizeBytes: verified.sizeBytes,
      sha256: verified.sha256,
      sourcePath: realFile,
    });
    const stored = this.readRecord(pub.id);
    if (stored && stored.originPath !== realFile) {
      putObject(this.recordFile(pub.id), { ...stored, originPath: realFile });
    }
    return pub;
  }

  resolveMessageLink(input: {
    conversationId: string;
    messageText: string;
    reference: string;
    projectRoots: readonly string[];
  }): AntigravityPublicAttachment {
    if (!referenceMentionedInText(input.messageText, input.reference)) {
      throw new RuntimeError(403, '消息正文未包含该文件链接');
    }
    const convBrainDir = uuid(input.conversationId)
      ? join(this.binding.dataRoot, 'brain', input.conversationId)
      : '';
    const baseDirs = [...input.projectRoots, ...(convBrainDir ? [convBrainDir] : [])];
    const candidatePath = resolveReferenceToPath(input.reference, baseDirs, true);
    return this.resolveAllowlistedFile({
      conversationId: input.conversationId,
      candidatePath,
      projectRoots: input.projectRoots,
    });
  }

  resolveDocumentLink(input: {
    conversationId: string;
    sourceAttachmentId: string;
    sourceSha256: string;
    reference: string;
    projectRoots: readonly string[];
  }): AntigravityPublicAttachment {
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
    const baseDirs = sourceRecord.originPath ? [dirname(sourceRecord.originPath)] : [];
    const candidatePath = resolveReferenceToPath(input.reference, baseDirs, false);
    return this.resolveAllowlistedFile({
      conversationId: input.conversationId,
      candidatePath,
      projectRoots: input.projectRoots,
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
