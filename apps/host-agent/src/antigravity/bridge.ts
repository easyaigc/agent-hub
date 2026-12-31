import { resolveVariant, type EffortModel } from './model-catalog.js';
import { randomUUID } from 'node:crypto';
import { failureText, quotaWarning, unknownFailure, type FailureAnchor } from './run-errors.js';
import { failureKey, reports, reportsPath, requestFailure } from './failure-observer.js';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  assertPrivateFile,
  makePrivateDirectorySync,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
} from '@codex-manage/codex-adapter';

import {
  defaultProjectConfigRoot,
  mergeProjectCatalogs,
  readProjectConfigCatalog,
  type AntigravityProjectSummary,
} from './project-catalog.js';

export type { AntigravityProjectSummary };

export const ANTIGRAVITY_CAPABILITY = 'antigravity:desktop:v1';
export const ANTIGRAVITY_V2_CAPABILITY = 'antigravity:desktop:v2';
export const ANTIGRAVITY_HISTORY_CAPABILITY = 'antigravity:history:v1';
export const ANTIGRAVITY_PROJECTS_CAPABILITY = 'antigravity:projects:v1';
export const ANTIGRAVITY_STRICT_WRITE_CAPABILITY = 'antigravity:write:v3';
export const ANTIGRAVITY_ATTACHMENTS_REFERENCE_CAPABILITY = 'attachments:reference:v1';
export const ANTIGRAVITY_ATTACHMENT_READ_CAPABILITY = 'antigravity:attachments:range-read:v1';
export const ANTIGRAVITY_ATTACHMENT_SMOOTH_READ_CAPABILITY =
  'antigravity:attachments:range-read:smooth:v1';
export const ANTIGRAVITY_QUEUE_CAPABILITY = 'antigravity:queue:v1';
export const ANTIGRAVITY_STEER_CAPABILITY = 'antigravity:steer:v1';
export const ANTIGRAVITY_STOP_CAPABILITY = 'antigravity:stop:v1';
export const ANTIGRAVITY_QUEUE_SOURCE = 'antigravity-sidecar' as const;
export const ANTIGRAVITY_HOOK_NAME = 'agent-hub-antigravity';

export const ANTIGRAVITY_MODELS = [
  {
    id: 'flash',
    name: 'Gemini Flash (Default)',
    isDefault: true,
    supportedEfforts: [] as string[],
  },
  { id: 'pro', name: 'Gemini Pro', isDefault: false, supportedEfforts: [] as string[] },
  {
    id: 'flash_lite',
    name: 'Gemini Flash Lite',
    isDefault: false,
    supportedEfforts: [] as string[],
  },
] as const;

export const antigravityChatActionNames = [
  'pin',
  'unpin',
  'archive',
  'unarchive',
  'rename',
] as const;
export type AntigravityChatActionName = (typeof antigravityChatActionNames)[number];

export interface AntigravityThreadCreationRequest {
  clientOperationId: string;
  hostId: string;
  targetKey: string;
  projectId: string | null;
  acceptedAt: string;
}

export interface AntigravityThreadCreationResult {
  phase: 'submitted' | 'confirmed' | 'rejected' | 'outcome-unknown';
  conversation?: {
    id: string;
    hostId: string;
    projectId: string | null;
    title: string;
    state: string;
    archived?: boolean;
  };
  error: string | null;
}

export interface AntigravityChatActionRecord {
  clientOperationId: string;
  hostId: string;
  target: {
    agentId: string;
    hostId: string;
    workspaceId: string;
    runtimeId: string;
  };
  targetKey: string;
  threadId: string;
  action: AntigravityChatActionName;
  title?: string;
  acceptedAt: string;
}

export interface AntigravityChatActionResult {
  phase: 'submitted' | 'confirmed' | 'rejected' | 'outcome-unknown';
  error: string | null;
}

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const uuid = (value: unknown): value is string =>
  typeof value === 'string' && uuidPattern.test(value);

export interface Binding {
  mode: 'machine-v2' | 'bound-v1';
  conversationId?: string;
  workspace?: string;
  directory: string;
  dataRoot: string;
  projectConfigRoot?: string;
}

export interface CommandAttachmentSummary {
  id: string;
  hostId: string;
  threadId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
}

export type AntigravityDeliveryMode = 'next-turn' | 'queue' | 'steer';

export interface Command {
  operationId: string;
  action?: 'send' | 'create';
  targetKey?: string;
  conversationId?: string;
  title?: string;
  model?: string;
  modelGroup?: string;
  effort?: string;
  projectId?: string;
  asUser?: boolean;
  attachmentIds?: string[];
  attachments?: CommandAttachmentSummary[];
  attachmentBlock?: string;
  mode?: AntigravityDeliveryMode;
  expectedTurnId?: string;
  queueSeq?: number;
  text: string;
  acceptedAt: string;
}

export interface AntigravityPromoteRecord {
  promotedAt: string;
  priority: number;
  expectedTurnId?: string;
}

export interface AntigravityStopRequest {
  conversationId: string;
  turnId: string;
  requestedAt: number;
  expiresAt: number;
  consumed: boolean;
  consumedAt?: number;
}

export interface Observation {
  phase: 'idle' | 'running' | 'unknown';
  observedAt: number;
}

export interface Completion {
  error?: string;
  observedModel?: string;
  modelMatched?: boolean;
  outcome: 'completed' | 'failed' | 'interrupted' | 'cancelled';
  reply: string;
  finishedAt: string;
}

export interface AntigravityConversationSummary {
  id: string;
  title?: string;
  summary?: string;
  projectId?: string;
  runState: 'RUN_STATE_IDLE' | 'RUN_STATE_RUNNING' | 'RUN_STATE_CANCELLING' | 'UNKNOWN';
  /** Independent of the foreground run state and never a control target. */
  backgroundTaskCount?: number;
  lastActivityAt?: string;
  updateTime?: string;
  createTime?: string;
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  conversationGroupId?: string;
}

export interface AntigravitySidebarSnapshot {
  version: 1;
  pinned: Array<{ kind: 'thread' | 'project'; id: string }>;
  recentThreadIds: string[];
  projectIds: string[];
  projectThreadIds: Record<string, string[]>;
}

export interface ConversationsSnapshot {
  updatedAt: number;
  conversations: AntigravityConversationSummary[];
  projects?: AntigravityProjectSummary[];
  projectCompleteness?: 'full' | 'partial';
}

export type ReceiptState =
  'accepted' | 'queued' | 'submitting' | 'running' | 'uncertain' | Completion['outcome'];

export class BridgeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function readObject<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.size > 2 * 1024 * 1024)
    throw new Error('Invalid Antigravity bridge record');
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/**
 * Loads an Antigravity bridge binding configuration owned by the current OS user.
 * - v1 bound mode: both `conversationId` (UUID) and `workspace` (abs path) are provided.
 * - v2 machine mode: `conversationId` and `workspace` are omitted (zero manual UUID setup!).
 */
export function localBinding(configPath: string): Binding {
  assertPrivateFile(configPath);
  const value = readObject<Partial<Binding>>(configPath);
  if (
    !value ||
    typeof value.directory !== 'string' ||
    !isAbsolute(value.directory) ||
    (value.dataRoot !== undefined &&
      (typeof value.dataRoot !== 'string' || !isAbsolute(value.dataRoot))) ||
    (value.projectConfigRoot !== undefined &&
      (typeof value.projectConfigRoot !== 'string' || !isAbsolute(value.projectConfigRoot)))
  ) {
    throw new Error('Invalid Antigravity desktop binding');
  }

  const hasConv = value.conversationId !== undefined;
  const hasWorkspace = value.workspace !== undefined;
  let mode: Binding['mode'];
  if (value.mode === 'machine-v2' || (!hasConv && !hasWorkspace)) {
    if (hasConv && !uuid(value.conversationId)) {
      throw new Error('Invalid Antigravity desktop binding conversationId');
    }
    if (hasWorkspace && (typeof value.workspace !== 'string' || !isAbsolute(value.workspace))) {
      throw new Error('Invalid Antigravity desktop binding workspace');
    }
    mode = 'machine-v2';
  } else {
    if (
      !uuid(value.conversationId) ||
      typeof value.workspace !== 'string' ||
      !isAbsolute(value.workspace)
    ) {
      throw new Error('Invalid Antigravity desktop binding');
    }
    mode = 'bound-v1';
  }

  const directory = resolve(value.directory);
  makePrivateDirectorySync(directory);
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid Antigravity bridge directory');
  protectWindowsStateDirectory(directory);
  makePrivateDirectorySync(join(directory, 'operations'));
  if (!lstatSync(join(directory, 'operations')).isDirectory())
    throw new Error('Invalid Antigravity operations directory');
  protectWindowsStateDirectory(join(directory, 'operations'));
  for (const sub of [
    'thread-creations',
    'chat-actions',
    'stop-requests',
    'approvals',
    'approval-queue',
    'failure-lookups',
    'failures',
  ]) {
    makePrivateDirectorySync(join(directory, sub));
    if (!lstatSync(join(directory, sub)).isDirectory())
      throw new Error(`Invalid Antigravity ${sub} directory`);
    protectWindowsStateDirectory(join(directory, sub));
  }
  const dataRoot = resolve(value.dataRoot ?? join(homedir(), '.gemini', 'antigravity'));
  const explicitProjectRoot = value.projectConfigRoot
    ? resolve(value.projectConfigRoot)
    : undefined;
  const projectConfigRoot = explicitProjectRoot ?? defaultProjectConfigRoot(dataRoot);
  return {
    mode,
    ...(value.conversationId ? { conversationId: value.conversationId } : {}),
    ...(value.workspace ? { workspace: resolve(value.workspace) } : {}),
    directory,
    dataRoot,
    ...(projectConfigRoot ? { projectConfigRoot } : {}),
  };
}

export function putObject(file: string, value: unknown) {
  const pending = file + '.' + randomUUID();
  const descriptor = openPrivateFileSync(pending, 'wx');
  try {
    writeFileSync(descriptor, JSON.stringify(value), 'utf8');
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  try {
    protectWindowsStateFile(pending);
    renameSync(pending, file);
  } catch (error) {
    unlinkSync(pending);
    throw error;
  }
}

export function hooksConfigPath(binding: Binding): string | undefined {
  const root = binding.projectConfigRoot ?? defaultProjectConfigRoot(binding.dataRoot);
  if (!root) return undefined;
  return join(dirname(root), 'hooks.json');
}

function hookHandlerValid(entry: unknown): boolean {
  if (!Array.isArray(entry)) return false;
  return entry.some(
    (item) =>
      item &&
      typeof item === 'object' &&
      typeof (item as { command?: unknown }).command === 'string' &&
      ((item as { command: string }).command.includes('hook-entry.js') ||
        (item as { command: string }).command.includes('hook-entry.mjs')),
  );
}

export function isAntigravityHookConfigured(binding: Binding): boolean {
  if (binding.mode !== 'machine-v2') return false;
  const file = hooksConfigPath(binding);
  if (!file || !existsSync(file)) return false;
  try {
    const raw = readObject<Record<string, unknown>>(file);
    if (!raw || typeof raw !== 'object') return false;
    const ours = raw[ANTIGRAVITY_HOOK_NAME] as
      | {
          enabled?: boolean;
          PreInvocation?: unknown;
          PostInvocation?: unknown;
          Stop?: unknown;
        }
      | undefined;
    if (!ours || typeof ours !== 'object' || ours.enabled === false) return false;
    return hookHandlerValid(ours.PreInvocation) && hookHandlerValid(ours.Stop);
  } catch {
    return false;
  }
}

function writeExternalConfigAtomic(file: string, value: unknown): void {
  const dir = dirname(file);
  if (existsSync(dir)) {
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error('Invalid Antigravity hook config directory');
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (existsSync(file)) {
    const fileStat = lstatSync(file);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error('Invalid Antigravity hook config file');
    }
  }
  // Antigravity's ~/.gemini/config may be owned by BUILTIN\Administrators on Windows
  // with inherited ACLs; never mutate its owner/DACL or require Agent Hub private-state
  // ownership, while still enforcing no-symlink + exclusive atomic temp-file replacement.
  const pending = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(pending, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value), 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(pending, file);
  } catch (error) {
    try {
      unlinkSync(pending);
    } catch {
      /* ignore cleanup */
    }
    throw error;
  }
}

export function ensureAntigravityHookConfigured(
  binding: Binding,
  hookEntryPath: string,
  configPath: string,
): boolean {
  if (binding.mode !== 'machine-v2') return false;
  const file = hooksConfigPath(binding);
  if (!file) return false;
  try {
    const dir = dirname(file);
    if (existsSync(dir)) {
      const dirStat = lstatSync(dir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const existing = existsSync(file) ? readObject<Record<string, unknown>>(file) : {};
    if (!existing || Array.isArray(existing)) return false;
    const command = `"${process.execPath}" "${resolve(hookEntryPath)}" "${resolve(configPath)}"`;
    const desired = {
      enabled: true,
      PreInvocation: [{ type: 'command', command, timeout: 5 }],
      PostInvocation: [{ type: 'command', command, timeout: 5 }],
      Stop: [{ type: 'command', command, timeout: 5 }],
    };
    const current = existing[ANTIGRAVITY_HOOK_NAME];
    if (current && typeof current === 'object' && 'enabled' in current && current.enabled === false)
      return false;
    if (JSON.stringify(current) === JSON.stringify(desired)) return true;
    const merged: Record<string, unknown> = {
      ...existing,
      [ANTIGRAVITY_HOOK_NAME]: desired,
    };
    writeExternalConfigAtomic(file, merged);
    return true;
  } catch {
    return false;
  }
}

export const operationPath = (binding: Binding, id: string) =>
  join(binding.directory, 'operations', id);

export const stopRequestPath = (binding: Binding, conversationId: string) => {
  if (!uuid(conversationId)) throw new BridgeError(400, 'Invalid conversationId');
  return join(binding.directory, 'stop-requests', `${conversationId}.json`);
};

export function readStopRequest(
  binding: Binding,
  conversationId: string,
): AntigravityStopRequest | undefined {
  if (!uuid(conversationId)) return undefined;
  const file = stopRequestPath(binding, conversationId);
  const record = readObject<AntigravityStopRequest>(file);
  if (!record || record.conversationId !== conversationId) return undefined;
  if (Date.now() > record.expiresAt) {
    try {
      unlinkSync(file);
    } catch {
      // Ignore concurrent cleanup.
    }
    return undefined;
  }
  return record;
}

export function clearStopRequest(binding: Binding, conversationId: string): void {
  if (!uuid(conversationId)) return;
  const file = stopRequestPath(binding, conversationId);
  try {
    if (existsSync(file)) unlinkSync(file);
  } catch {
    // Ignore concurrent cleanup.
  }
}

export function consumeStopRequest(
  binding: Binding,
  conversationId: string,
): AntigravityStopRequest | undefined {
  const existing = readStopRequest(binding, conversationId);
  if (!existing || existing.consumed) return undefined;
  const updated: AntigravityStopRequest = {
    ...existing,
    consumed: true,
    consumedAt: Date.now(),
  };
  putObject(stopRequestPath(binding, conversationId), updated);
  return updated;
}

export function requestStop(
  binding: Binding,
  conversationId: string,
  turnId: string,
): { ok: true; pending: boolean } {
  if (binding.mode !== 'machine-v2') {
    throw new BridgeError(409, 'Antigravity 固定会话模式不支持远程停止');
  }
  if (!uuid(conversationId)) {
    throw new BridgeError(400, 'Invalid conversationId');
  }
  if (!turnId || typeof turnId !== 'string' || turnId.length > 160) {
    throw new BridgeError(400, 'Invalid turnId');
  }
  if (!sidecarReady(binding)) {
    throw new BridgeError(409, 'Antigravity sidecar is not ready');
  }
  if (!isAntigravityHookConfigured(binding)) {
    throw new BridgeError(409, 'Antigravity 官方停止钩子尚未就绪');
  }
  const existing = readStopRequest(binding, conversationId);
  if (existing && existing.turnId === turnId) {
    return { ok: true, pending: !existing.consumed };
  }
  const history = readConversationHistory(binding, conversationId, undefined, 1);
  if (!history.turnInProgress) {
    if (existing && existing.consumed) {
      return { ok: true, pending: false };
    }
    throw new BridgeError(409, '当前任务已结束，无需停止');
  }
  if (history.activeTurnId && history.activeTurnId !== turnId) {
    throw new BridgeError(409, '当前运行任务已变化，请刷新后再试');
  }
  const now = Date.now();
  const record: AntigravityStopRequest = {
    conversationId,
    turnId,
    requestedAt: now,
    expiresAt: now + 5 * 60_000,
    consumed: false,
  };
  putObject(stopRequestPath(binding, conversationId), record);
  return { ok: true, pending: true };
}

export function readPromoteRecord(
  binding: Binding,
  operationId: string,
): AntigravityPromoteRecord | undefined {
  return readObject<AntigravityPromoteRecord>(
    join(operationPath(binding, operationId), 'promote.json'),
  );
}

export function isCommandCancelled(binding: Binding, operationId: string): boolean {
  return existsSync(join(operationPath(binding, operationId), 'cancelled.json'));
}

export interface CommandsQueryOptions {
  /** Skip operations that already have an immutable completion.json marker. */
  activeOnly?: boolean;
  /** Skip operations that already have completion.json or claim. */
  unclaimedOnly?: boolean;
  /** Skip operations already known to the caller as permanently settled. */
  excludeIds?: ReadonlySet<string>;
  /** Invoked when an entry is skipped due to having completion.json. */
  onSettled?: (operationId: string) => void;
}

export function commands(binding: Binding, options?: CommandsQueryOptions): Command[] {
  const activeOnly = options?.activeOnly === true;
  const unclaimedOnly = options?.unclaimedOnly === true;
  const excludeIds = options?.excludeIds;
  const onSettled = options?.onSettled;
  return readdirSync(join(binding.directory, 'operations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && uuid(entry.name) && !excludeIds?.has(entry.name))
    .flatMap((entry) => {
      const dir = operationPath(binding, entry.name);
      if (activeOnly || unclaimedOnly) {
        if (existsSync(join(dir, 'completion.json'))) {
          onSettled?.(entry.name);
          return [];
        }
        if (unclaimedOnly && existsSync(join(dir, 'claim'))) return [];
      }
      const data = readObject<Command>(join(dir, 'command.json'));
      if (!data || data.operationId !== entry.name) return [];
      if (binding.mode === 'bound-v1' && data.conversationId !== binding.conversationId) return [];
      return [data];
    })
    .sort((a, b) => {
      const seqA = typeof a.queueSeq === 'number' ? a.queueSeq : Number.MAX_SAFE_INTEGER;
      const seqB = typeof b.queueSeq === 'number' ? b.queueSeq : Number.MAX_SAFE_INTEGER;
      if (seqA !== seqB) return seqA - seqB;
      return a.acceptedAt.localeCompare(b.acceptedAt) || a.operationId.localeCompare(b.operationId);
    });
}

export function compareDispatchPriority(binding: Binding, a: Command, b: Command): number {
  const rank = (cmd: Command): number => {
    if (cmd.mode === 'steer') return 0;
    if (readPromoteRecord(binding, cmd.operationId)) return 1;
    if (cmd.mode === 'next-turn' || cmd.mode === undefined) return 2;
    return 3;
  };
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) {
    const pa = readPromoteRecord(binding, a.operationId)?.priority ?? Number.MAX_SAFE_INTEGER;
    const pb = readPromoteRecord(binding, b.operationId)?.priority ?? Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
  }
  const seqA = typeof a.queueSeq === 'number' ? a.queueSeq : Number.MAX_SAFE_INTEGER;
  const seqB = typeof b.queueSeq === 'number' ? b.queueSeq : Number.MAX_SAFE_INTEGER;
  if (seqA !== seqB) return seqA - seqB;
  return a.acceptedAt.localeCompare(b.acceptedAt) || a.operationId.localeCompare(b.operationId);
}

export function claimNextHookInjection(
  binding: Binding,
  conversationId: string,
): Command | undefined {
  if (!uuid(conversationId)) return undefined;
  const candidates = commands(binding, { unclaimedOnly: true })
    .filter((cmd) => {
      if ((cmd.action ?? (cmd.conversationId ? 'send' : 'create')) !== 'send') return false;
      if (cmd.conversationId !== conversationId || cmd.effort) return false;
      const dir = operationPath(binding, cmd.operationId);
      if (existsSync(join(dir, 'claim')) || existsSync(join(dir, 'completion.json'))) return false;
      return cmd.mode === 'steer' || Boolean(readPromoteRecord(binding, cmd.operationId));
    })
    .sort((a, b) => compareDispatchPriority(binding, a, b));

  for (const cmd of candidates) {
    const dir = operationPath(binding, cmd.operationId);
    try {
      mkdirSync(join(dir, 'claim'), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    const via = cmd.mode === 'steer' ? 'hook-steer' : 'hook-promote';
    putObject(join(dir, 'dispatch.json'), {
      ok: true,
      conversationId,
      via,
    });
    putObject(join(dir, 'started.json'), { at: Date.now() });
    return cmd;
  }
  return undefined;
}

export function cancelQueuedCommand(binding: Binding, conversationId: string, operationId: string) {
  if (binding.mode !== 'machine-v2') {
    throw new BridgeError(409, 'Antigravity 固定会话模式不支持队列取消');
  }
  if (!uuid(conversationId) || !uuid(operationId)) {
    throw new BridgeError(400, 'Invalid conversationId or clientMessageId');
  }
  const dir = operationPath(binding, operationId);
  const command = readObject<Command>(join(dir, 'command.json'));
  if (!command || resolvedCommandConversationId(binding, command) !== conversationId) {
    throw new BridgeError(404, '未找到对应的排队指令');
  }
  if (isCommandCancelled(binding, operationId)) {
    return { ok: true, receipt: receipt(binding, command) };
  }
  if (existsSync(join(dir, 'completion.json'))) {
    throw new BridgeError(409, '该指令已结束，无法取消');
  }
  try {
    mkdirSync(join(dir, 'claim'), { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      if (isCommandCancelled(binding, operationId)) {
        return { ok: true, receipt: receipt(binding, command) };
      }
      throw new BridgeError(409, '该排队指令已开始执行，无法取消');
    }
    throw error;
  }
  const now = new Date().toISOString();
  putObject(join(dir, 'cancelled.json'), { cancelledAt: now });
  putObject(join(dir, 'completion.json'), {
    outcome: 'cancelled',
    reply: '',
    finishedAt: now,
  });
  return { ok: true, receipt: receipt(binding, command) };
}

export function promoteQueuedCommand(
  binding: Binding,
  conversationId: string,
  operationId: string,
  expectedTurnId?: string,
) {
  if (binding.mode !== 'machine-v2') {
    throw new BridgeError(409, 'Antigravity 固定会话模式不支持立即执行队列');
  }
  if (!uuid(conversationId) || !uuid(operationId)) {
    throw new BridgeError(400, 'Invalid conversationId or clientMessageId');
  }
  if (!sidecarReady(binding)) {
    throw new BridgeError(409, 'Antigravity sidecar is not ready');
  }
  if (!isAntigravityHookConfigured(binding)) {
    throw new BridgeError(409, 'Antigravity 官方插队钩子尚未就绪');
  }
  const dir = operationPath(binding, operationId);
  const command = readObject<Command>(join(dir, 'command.json'));
  if (!command || resolvedCommandConversationId(binding, command) !== conversationId) {
    throw new BridgeError(404, '未找到对应的排队指令');
  }
  if (command.effort) {
    throw new BridgeError(409, '已指定推理强度的消息须在下一轮执行，不能追加到当前轮');
  }
  if (isCommandCancelled(binding, operationId)) {
    throw new BridgeError(409, '该排队指令已取消');
  }
  if (existsSync(join(dir, 'claim')) || existsSync(join(dir, 'completion.json'))) {
    const existingPromote = readPromoteRecord(binding, operationId);
    if (existingPromote) {
      return { ok: true, receipt: receipt(binding, command) };
    }
    throw new BridgeError(409, '该排队指令已开始执行或结束');
  }
  if (expectedTurnId !== undefined) {
    const history = readConversationHistory(binding, conversationId, undefined, 1);
    if (history.turnInProgress && history.activeTurnId && history.activeTurnId !== expectedTurnId) {
      throw new BridgeError(409, '当前运行任务已变化，请刷新后再试');
    }
  }
  const existing = readPromoteRecord(binding, operationId);
  if (!existing) {
    const record: AntigravityPromoteRecord = {
      promotedAt: new Date().toISOString(),
      priority: Date.now(),
      ...(expectedTurnId ? { expectedTurnId } : {}),
    };
    putObject(join(dir, 'promote.json'), record);
  }
  return { ok: true, receipt: receipt(binding, command) };
}

export function resolvedCommandConversationId(
  binding: Binding,
  command: Command,
): string | undefined {
  if (command.conversationId) return command.conversationId;
  const created = readObject<{ conversationId?: string }>(
    join(operationPath(binding, command.operationId), 'created.json'),
  );
  return created?.conversationId && uuid(created.conversationId)
    ? created.conversationId
    : undefined;
}

export function receipt(binding: Binding, command: Command) {
  const directory = operationPath(binding, command.operationId);
  let completion = readObject<Completion>(join(directory, 'completion.json'));
  const cancelled = isCommandCancelled(binding, command.operationId);
  const started = readObject<{ at: number }>(join(directory, 'started.json'));
  const result = readObject<{ ok: boolean; conversationId?: string }>(
    join(directory, 'dispatch.json'),
  );
  const resolvedConv = resolvedCommandConversationId(binding, command) ?? result?.conversationId;
  if (completion?.outcome === 'failed' && !completion.error && resolvedConv) {
    const text = reports(binding, resolvedConv)[command.operationId]?.text;
    if (text) completion = { ...completion, error: text };
  }
  const claim = join(directory, 'claim');
  const claimed = existsSync(claim);
  const observationExpired =
    claimed && !cancelled && Date.now() - statSync(claim).mtimeMs > 120_000;
  const live = readHeartbeat(binding);
  const staleStartedAfterRestart = Boolean(
    started && live && live.startedAt > started.at && Date.now() - live.startedAt > 10_000,
  );
  const isQueuedCommand = !claimed && !completion && !cancelled && command.mode === 'queue';
  const state: ReceiptState = cancelled
    ? 'cancelled'
    : (completion?.outcome ??
      (started
        ? !live || staleStartedAfterRestart
          ? 'uncertain'
          : 'running'
        : result?.ok === false || observationExpired || (claimed && !live)
          ? 'uncertain'
          : claimed
            ? 'submitting'
            : isQueuedCommand
              ? 'queued'
              : 'accepted'));
  const queueFields =
    command.mode === 'queue'
      ? {
          queueSource: ANTIGRAVITY_QUEUE_SOURCE,
          queuePresent: isQueuedCommand,
          canExecuteNow: isQueuedCommand && !command.effort && isAntigravityHookConfigured(binding),
          text: command.text,
          attachmentIds: command.attachmentIds ?? [],
        }
      : {};
  return {
    operationId: command.operationId,
    action: command.action ?? (command.conversationId ? 'send' : 'create'),
    ...(resolvedConv ? { conversationId: resolvedConv } : {}),
    ...(command.mode ? { mode: command.mode } : {}),
    acceptedAt: command.acceptedAt,
    state,
    ...(command.effort
      ? { model: command.modelGroup, effort: command.effort, resolvedModel: command.model }
      : {}),
    ...queueFields,
    ...(completion ? { completion } : {}),
  };
}

export interface HeartbeatRecord {
  mode?: 'machine-v2' | 'bound-v1';
  conversationId?: string;
  startedAt: number;
  hasConversationService?: boolean;
  entryPath?: string;
  handlers?: string[];
  effortModels?: EffortModel[];
}

export function readHeartbeat(binding: Binding): HeartbeatRecord | undefined {
  const file = join(binding.directory, 'heartbeat.json');
  if (!existsSync(file) || Date.now() - statSync(file).mtimeMs > 10_000) return undefined;
  const record = readObject<HeartbeatRecord>(file);
  if (!record || !Number.isFinite(record.startedAt)) return undefined;
  if (binding.mode === 'bound-v1') {
    if (record.conversationId === binding.conversationId || record.mode === 'machine-v2') {
      return record;
    }
    return undefined;
  }
  return record;
}

export const sidecarReady = (binding: Binding) => readHeartbeat(binding) !== undefined;

export function supportsSidecarHandler(
  live: HeartbeatRecord | undefined,
  handler: 'thread-creations' | 'chat-actions' | 'approvals',
): boolean {
  return (
    live?.mode === 'machine-v2' &&
    live.hasConversationService === true &&
    Array.isArray(live.handlers) &&
    live.handlers.includes(handler)
  );
}

function requireSidecarHandler(binding: Binding, handler: 'thread-creations' | 'chat-actions') {
  const live = readHeartbeat(binding);
  if (!supportsSidecarHandler(live, handler)) {
    throw new BridgeError(
      409,
      live
        ? '当前 Antigravity 桥接程序未就绪，请打开最新版 Host Manager 同步后重启 Antigravity。'
        : 'Antigravity sidecar is not ready',
    );
  }
}

export function observation(binding: Binding): Observation | undefined {
  const live = readHeartbeat(binding);
  if (!live) return undefined;
  const last = readObject<Observation>(join(binding.directory, 'observation.json'));
  if (last && last.observedAt >= live.startedAt) return last;
  if (binding.mode === 'machine-v2' || live.hasConversationService) {
    return { phase: 'idle', observedAt: live.startedAt };
  }
  return undefined;
}

export function readConversationsSnapshot(binding: Binding): ConversationsSnapshot {
  const file = join(binding.directory, 'conversations.json');
  const snap = readObject<ConversationsSnapshot>(file);
  const conversations = snap && Array.isArray(snap.conversations) ? snap.conversations : [];
  const snapProjects = snap && Array.isArray(snap.projects) ? snap.projects : [];
  const configCatalog = readProjectConfigCatalog(binding.projectConfigRoot);
  const mergedProjects = mergeProjectCatalogs(configCatalog.projects, snapProjects);
  const projectCompleteness: 'full' | 'partial' =
    configCatalog.completeness === 'full' || snap?.projectCompleteness === 'full'
      ? 'full'
      : 'partial';
  return {
    updatedAt: snap?.updatedAt ?? 0,
    conversations,
    ...(mergedProjects.length > 0 ? { projects: mergedProjects } : {}),
    projectCompleteness,
  };
}

export function buildAntigravitySidebar(
  conversations: readonly AntigravityConversationSummary[],
  projects: readonly AntigravityProjectSummary[],
): AntigravitySidebarSnapshot {
  const activeConversations = conversations.filter((item) => item.archived !== true);
  const activeProjects = projects.filter((item) => item.archived !== true);
  const pinned: Array<{ kind: 'thread' | 'project'; id: string }> = [];
  const pinnedIds = new Set<string>();
  for (const conv of activeConversations) {
    if (conv.pinned === true && !pinnedIds.has(conv.id)) {
      pinnedIds.add(conv.id);
      pinned.push({ kind: 'thread', id: conv.id });
    }
  }
  const recentThreadIds = activeConversations
    .filter((conv) => !pinnedIds.has(conv.id))
    .map((conv) => conv.id);
  const projectIds = activeProjects.map((project) => project.id);
  const projectThreadIds: Record<string, string[]> = {};
  for (const project of activeProjects) {
    projectThreadIds[project.id] = [];
  }
  for (const conv of activeConversations) {
    if (conv.projectId && conv.projectId !== 'outside-of-project') {
      if (!projectThreadIds[conv.projectId]) {
        projectThreadIds[conv.projectId] = [];
      }
      projectThreadIds[conv.projectId]!.push(conv.id);
    }
  }
  return {
    version: 1,
    pinned,
    recentThreadIds,
    projectIds,
    projectThreadIds,
  };
}

export function prompt(command: Command) {
  const parts: string[] = [];
  if (command.text.trim()) parts.push(command.text);
  if (command.attachmentBlock?.trim()) parts.push(command.attachmentBlock.trim());
  parts.push('[Agent Hub operation ' + command.operationId + ']');
  return parts.join('\n\n');
}

export interface TranscriptToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

export interface TranscriptStep {
  step_index?: number;
  error?: string;
  error_code?: number | string;
  type?: string;
  content?: string;
  thinking?: string;
  source?: string;
  status?: string;
  model?: string;
  created_at?: string;
  tool_calls?: TranscriptToolCall[];
  truncated_fields?: string[];
}

const MAX_TRANSCRIPT_SCAN_BYTES = 32 * 1024 * 1024;
const TRANSCRIPT_READ_CHUNK_BYTES = 512 * 1024;

function readJsonlBounded(
  logsDir: string,
  filename: string,
  maxBytes = MAX_TRANSCRIPT_SCAN_BYTES,
  filterStepIndices?: ReadonlySet<number>,
): { steps: TranscriptStep[]; truncated: boolean } {
  const candidate = join(logsDir, filename);
  if (!existsSync(candidate)) return { steps: [], truncated: false };
  try {
    if (realpathSync(dirname(candidate)) !== realpathSync(logsDir)) {
      return { steps: [], truncated: false };
    }
    const st = lstatSync(candidate);
    if (!st.isFile() || st.isSymbolicLink()) return { steps: [], truncated: false };
    const size = st.size;
    if (size === 0) return { steps: [], truncated: false };
    const startOffset = size > maxBytes ? size - maxBytes : 0;
    const truncated = startOffset > 0;
    const fd = openSync(candidate, 'r');
    const steps: TranscriptStep[] = [];
    try {
      let position = startOffset;
      let carry = '';
      let dropFirstPartial = truncated;
      const chunkBuf = Buffer.alloc(Math.min(TRANSCRIPT_READ_CHUNK_BYTES, size - startOffset));
      while (position < size) {
        const toRead = Math.min(chunkBuf.length, size - position);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        const text = carry + chunkBuf.subarray(0, bytesRead).toString('utf8');
        const lines = text.split('\n');
        carry = lines.pop() ?? '';
        if (dropFirstPartial) {
          lines.shift();
          dropFirstPartial = false;
        }
        for (const line of lines) {
          if (!line.trim()) continue;
          if (filterStepIndices && filterStepIndices.size > 0) {
            const idxMatch = /"step_index"\s*:\s*(\d+)/.exec(line);
            if (idxMatch?.[1] && !filterStepIndices.has(Number(idxMatch[1]))) {
              continue;
            }
          }
          try {
            const parsed = JSON.parse(line) as TranscriptStep;
            if (
              filterStepIndices &&
              filterStepIndices.size > 0 &&
              typeof parsed.step_index === 'number' &&
              !filterStepIndices.has(parsed.step_index)
            ) {
              continue;
            }
            steps.push(parsed);
          } catch {
            // Skip malformed or truncated line
          }
        }
      }
      if (carry.trim() && !dropFirstPartial) {
        try {
          const parsed = JSON.parse(carry) as TranscriptStep;
          if (
            !filterStepIndices ||
            filterStepIndices.size === 0 ||
            typeof parsed.step_index !== 'number' ||
            filterStepIndices.has(parsed.step_index)
          ) {
            steps.push(parsed);
          }
        } catch {
          // Ignore trailing incomplete line
        }
      }
      return { steps, truncated };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { steps: [], truncated: false };
  }
}

const SYSTEM_MESSAGE_TAG_REGEX = /<SYSTEM_MESSAGE>\r?\n([\s\S]*?)(?:\r?\n<\/SYSTEM_MESSAGE>|$)/;
const SYSTEM_MESSAGE_PREAMBLE_REGEX =
  /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\r?\n*/i;
const RUNTIME_MESSAGE_HEADER_REGEX =
  /^\[Message\]\s+timestamp=[^\s]+\s+sender=([^\s]+)\s+priority=[^\s]+\s+content=([\s\S]*)$/;

interface UnwrappedSystemMessage {
  wrapped: boolean;
  body: string;
  sender?: string;
}

function unwrapSystemMessageEnvelope(raw: string): UnwrappedSystemMessage {
  const tagMatch = SYSTEM_MESSAGE_TAG_REGEX.exec(raw);
  let wrapped = false;
  let inner = raw.trim();
  if (tagMatch?.[1] !== undefined) {
    wrapped = true;
    inner = tagMatch[1].trim();
  } else if (SYSTEM_MESSAGE_PREAMBLE_REGEX.test(raw)) {
    wrapped = true;
    inner = raw.replace(SYSTEM_MESSAGE_PREAMBLE_REGEX, '').trim() || raw.trim();
  }
  const msgMatch = RUNTIME_MESSAGE_HEADER_REGEX.exec(inner);
  if (msgMatch) {
    const sender = msgMatch[1]?.trim();
    const body = (msgMatch[2] ?? '').trim();
    return { wrapped: true, body, ...(sender ? { sender } : {}) };
  }
  return { wrapped, body: inner };
}

const KNOWN_INTERNAL_RUNTIME_BODY_REGEX =
  /^(?:Task(?:\s+id)?\s+"[^"]+"\s+(?:finished with result:|was canceled with result:|has been cancelled)|Background command is still running|\[BROWSER_HOST_FACTS|\[Browser Step \d+\]|<latest_browser_step_result|\[board\]|\[swarm\]|\[monitor\]|\[quota\]|\[Notice\]|Stop hook blocked termination|Subagent\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s+went idle|(?:The coordinator |You )?switched (?:you )?to the model)/i;

function isKnownInternalRuntimeSystemPreview(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  if (content.includes('[Agent Hub operation ') || content.includes(stopNoticeMarker)) {
    return false;
  }
  const unwrapped = unwrapSystemMessageEnvelope(content);
  if (!unwrapped.wrapped) return false;
  if (unwrapped.sender) {
    if (/\/task-\d+$/i.test(unwrapped.sender)) return true;
    if (uuid(unwrapped.sender.toLowerCase())) return true;
  }
  return KNOWN_INTERNAL_RUNTIME_BODY_REGEX.test(unwrapped.body);
}

// Read only the compact tail to bound live trajectory polling.
export function trajectoryOffset(dataRoot: string, id: string) {
  if (!uuid(id)) return 0;
  const { steps } = readJsonlBounded(
    join(dataRoot, 'brain', id, '.system_generated', 'logs'),
    'transcript.jsonl',
    128 * 1024,
  );
  const last = steps.at(-1)?.step_index;
  return typeof last === 'number' && Number.isSafeInteger(last) && last > 12 ? last - 12 : 0;
}

export function readTranscriptSteps(dataRoot: string, conversationId: string): TranscriptStep[] {
  if (!uuid(conversationId)) return [];
  const logsDir = join(dataRoot, 'brain', conversationId, '.system_generated', 'logs');
  if (!existsSync(logsDir)) return [];
  const compactResult = readJsonlBounded(logsDir, 'transcript.jsonl', MAX_TRANSCRIPT_SCAN_BYTES);
  const compact = compactResult.steps;
  if (compact.length === 0) {
    return readJsonlBounded(logsDir, 'transcript_full.jsonl', MAX_TRANSCRIPT_SCAN_BYTES).steps;
  }
  const hydrateIndices = new Set<number>();
  compact.forEach((step, idx) => {
    const wantsHydrate =
      (step.type === 'USER_INPUT' ||
        step.type === 'PLANNER_RESPONSE' ||
        (step.type === 'SYSTEM_MESSAGE' && !isKnownInternalRuntimeSystemPreview(step.content))) &&
      Array.isArray(step.truncated_fields) &&
      (step.truncated_fields.includes('content') || step.truncated_fields.includes('thinking'));
    if (wantsHydrate) {
      hydrateIndices.add(typeof step.step_index === 'number' ? step.step_index : idx);
    }
  });
  if (hydrateIndices.size === 0) return compact;
  const fullSteps = readJsonlBounded(
    logsDir,
    'transcript_full.jsonl',
    MAX_TRANSCRIPT_SCAN_BYTES,
    hydrateIndices,
  ).steps;
  if (fullSteps.length === 0) return compact;
  const fullByIndex = new Map<number, TranscriptStep>();
  fullSteps.forEach((step, idx) => {
    fullByIndex.set(typeof step.step_index === 'number' ? step.step_index : idx, step);
  });
  return compact.map((step, idx) => {
    if (!Array.isArray(step.truncated_fields) || step.truncated_fields.length === 0) return step;
    const key = typeof step.step_index === 'number' ? step.step_index : idx;
    const full = fullByIndex.get(key);
    if (!full) return step;
    return {
      ...step,
      ...(typeof full.content === 'string' ? { content: full.content } : {}),
      ...(typeof full.thinking === 'string' ? { thinking: full.thinking } : {}),
    };
  });
}

export interface AntigravityPlanStep {
  step: string;
  status: 'pending' | 'inProgress' | 'completed' | 'failed';
}

export interface AntigravityChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  kind: string;
  text: string;
  detail?: string;
  files: string[];
  attachments?: CommandAttachmentSummary[];
  model?: string;
  status: string;
  createdAt?: string;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export interface AntigravitySubagentChildRef {
  id: string;
  title: string;
  status: string;
}

export interface AntigravityHistoryReceipt {
  hostId: string;
  threadId: string;
  clientMessageId: string;
  state:
    | 'queued'
    | 'submitting'
    | 'submitted'
    | 'completed'
    | 'interrupted'
    | 'failed'
    | 'cancelled'
    | 'uncertain';
  turnId: string | null;
  error: string | null;
  text: string;
  attachmentIds: string[];
  queueSource?: typeof ANTIGRAVITY_QUEUE_SOURCE;
  queuePresent?: boolean;
  canExecuteNow?: boolean;
}

export interface AntigravityConversationHistory {
  conversationId: string;
  messages: AntigravityChatMessage[];
  nextCursor?: string;
  turnInProgress: boolean;
  activeTurnId?: string;
  lastObservedModel?: string;
  plan?: AntigravityPlanStep[];
  receipts: AntigravityHistoryReceipt[];
  runState: AntigravityConversationSummary['runState'];
  backgroundTaskCount?: number;
  lastActivityAt?: string;
}

const DATA_URI_PATTERN = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{64,}/gi;
const LONG_BASE64_PATTERN = /[A-Za-z0-9+/]{256,}={0,2}/g;

function sanitizeToolDetail(raw: string, maxChars = 2000): string {
  const scrubbed = raw
    .replace(DATA_URI_PATTERN, '[data-uri omitted]')
    .replace(LONG_BASE64_PATTERN, '[encoded-blob omitted]')
    .trim();
  if (scrubbed.length <= maxChars) return scrubbed;
  return scrubbed.slice(0, maxChars - 1) + '…';
}

function mapPlanStepStatus(raw: unknown): AntigravityPlanStep['status'] {
  switch (String(raw ?? '').toLowerCase()) {
    case 'in_progress':
    case 'inprogress':
      return 'inProgress';
    case 'done':
    case 'completed':
    case 'skipped':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'pending';
  }
}

function unwrapTranscriptArgString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') return parsed.trim() || undefined;
    } catch {
      // Keep original string if not valid JSON
    }
  }
  return trimmed;
}

function unwrapTranscriptArgArray(raw: unknown): unknown[] | undefined {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // Ignore malformed JSON array
      }
    }
  }
  return undefined;
}

function extractPlanSteps(call: TranscriptToolCall): AntigravityPlanStep[] | undefined {
  if (call.name !== 'update_steps') return undefined;
  const rawSteps = unwrapTranscriptArgArray(call.args?.steps);
  if (!rawSteps) return undefined;
  const result: AntigravityPlanStep[] = [];
  for (const entry of rawSteps) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!title) continue;
    result.push({ step: title.slice(0, 200), status: mapPlanStepStatus(item.status) });
  }
  return result.length > 0 ? result : undefined;
}

const UUID_GLOBAL_REGEX = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi;

function extractChildConversationIds(text: string | undefined, parentId: string): string[] {
  if (!text) return [];
  const matches = text.match(UUID_GLOBAL_REGEX);
  if (!matches) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const match of matches) {
    const lower = match.toLowerCase();
    if (lower === parentId || seen.has(lower)) continue;
    seen.add(lower);
    ids.push(lower);
  }
  return ids;
}

const operationTagRegex = /\r?\n+\[Agent Hub operation ([a-f0-9-]{36})\]\s*$/;
const userRequestEnvelopeRegex = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;
const userNoiseTagBlockRegex =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL|EPHEMERAL_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL|EPHEMERAL_MESSAGE)>/g;
const userTrailingUnclosedMetaRegex =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL|EPHEMERAL_MESSAGE)>[\s\S]*$/;
const stopNoticeMarker = '[Agent Hub] The user explicitly stopped the previous turn.';
const embeddedSystemMessageRegex =
  /\r?\n(?:user\r?\n)?The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\r?\n+<SYSTEM_MESSAGE>\r?\n([\s\S]*?)(?:\r?\n<\/SYSTEM_MESSAGE>|$)/g;

function firstLinePreview(raw: string, maxChars = 90): string {
  const line =
    raw
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean) ?? '';
  const compact = line.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  return compact.slice(0, maxChars - 1) + '…';
}

function shortTaskLabel(rawTaskId: string): string {
  const trimmed = rawTaskId.trim();
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function projectInternalRuntimeNotification(
  id: string,
  body: string,
  sender: string | undefined,
  isLiveTail: boolean,
): AntigravityChatMessage {
  const detail = sanitizeToolDetail(body, 2000);
  const taskFinished = /^Task(?:\s+id)?\s+"([^"]+)"\s+finished with result:/i.exec(body);
  if (taskFinished) {
    const taskName = shortTaskLabel(taskFinished[1] ?? 'task');
    const exitMatch = /Command exited with code (\d+)/i.exec(body);
    const exitCode = exitMatch?.[1];
    const failed =
      (exitCode !== undefined && exitCode !== '0') || /^Error:/m.test(body.slice(0, 300));
    const text =
      exitCode !== undefined && exitCode !== '0'
        ? `后台任务失败 (退出码 ${exitCode}) · ${taskName}`
        : `后台任务完成 · ${taskName}`;
    return {
      id,
      role: 'tool',
      kind: 'commandExecution',
      text,
      ...(detail ? { detail } : {}),
      files: [],
      status: failed ? 'failed' : 'completed',
    };
  }

  const bgRunning = /^Background command is still running after ([^:]+):\s*([\s\S]*)/i.exec(body);
  if (bgRunning) {
    const duration = (bgRunning[1] ?? '').trim();
    const cmdPreview = firstLinePreview(bgRunning[2] ?? '', 70);
    return {
      id,
      role: 'tool',
      kind: 'commandExecution',
      text: cmdPreview
        ? `后台命令运行中 (${duration}) · ${cmdPreview}`
        : `后台命令运行中 (${duration})`,
      ...(detail ? { detail } : {}),
      files: [],
      status: isLiveTail ? 'inProgress' : 'completed',
    };
  }

  const taskCanceled = /^Task(?:\s+id)?\s+"([^"]+)"\s+(?:was canceled|has been cancelled)/i.exec(
    body,
  );
  if (
    taskCanceled ||
    /(?:background tasks have been stopped|Task canceled\.?)/i.test(body.slice(0, 200))
  ) {
    const taskName = taskCanceled?.[1] ? shortTaskLabel(taskCanceled[1]) : undefined;
    return {
      id,
      role: 'tool',
      kind: 'commandExecution',
      text: taskName ? `后台任务已取消 · ${taskName}` : '后台任务已停止',
      ...(detail ? { detail } : {}),
      files: [],
      status: 'interrupted',
    };
  }

  if (
    (sender && uuid(sender.toLowerCase())) ||
    /^Subagent\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(body)
  ) {
    const preview = firstLinePreview(body, 80);
    return {
      id,
      role: 'tool',
      kind: 'tool',
      text: preview ? `[子 Agent 通知] ${preview}` : '[子 Agent 通知]',
      ...(detail ? { detail } : {}),
      files: [],
      status: 'completed',
    };
  }

  if (body.includes('[BROWSER_HOST_FACTS')) {
    return {
      id,
      role: 'tool',
      kind: 'tool',
      text: '[浏览器状态] Host 事实记录',
      ...(detail ? { detail } : {}),
      files: [],
      status: 'completed',
    };
  }

  const browserStep = /^\[Browser Step (\d+)\]|^<latest_browser_step_result\s+step=(\d+)>/i.exec(
    body,
  );
  if (browserStep) {
    const num = browserStep[1] ?? browserStep[2] ?? '';
    return {
      id,
      role: 'tool',
      kind: 'tool',
      text: num ? `[浏览器步骤] Step ${num}` : '[浏览器步骤]',
      ...(detail ? { detail } : {}),
      files: [],
      status: 'completed',
    };
  }

  if (/^\[monitor\]\s*tick:/i.test(body)) {
    return {
      id,
      role: 'tool',
      kind: 'tool',
      text: `[定时巡检] ${firstLinePreview(body, 80)}`,
      ...(detail ? { detail } : {}),
      files: [],
      status: 'completed',
    };
  }

  if (/^\[(?:board|swarm)\]|^Stop hook blocked termination/i.test(body)) {
    return {
      id,
      role: 'tool',
      kind: 'tool',
      text: `[协作通知] ${firstLinePreview(body, 80)}`,
      ...(detail ? { detail } : {}),
      files: [],
      status: 'completed',
    };
  }

  if (/^\[quota\]/i.test(body)) {
    return {
      id,
      role: 'assistant',
      kind: 'systemMessage',
      text: quotaWarning(body),
      files: [],
      status: 'completed',
    };
  }

  if (/^(?:The coordinator |You )?switched (?:you )?to the model/i.test(body)) {
    return {
      id,
      role: 'tool',
      kind: 'tool',
      text: `[模型切换] ${firstLinePreview(body, 80)}`,
      ...(detail ? { detail } : {}),
      files: [],
      status: 'completed',
    };
  }

  if (sender && /\/task-\d+$/i.test(sender)) {
    return {
      id,
      role: 'tool',
      kind: 'tool',
      text: `[后台定时触发] ${firstLinePreview(body, 80)}`,
      ...(detail ? { detail } : {}),
      files: [],
      status: 'completed',
    };
  }

  const preview = firstLinePreview(body, 85);
  return {
    id,
    role: 'tool',
    kind: 'tool',
    text: preview ? `[系统通知] ${preview}` : '[系统通知]',
    ...(detail ? { detail } : {}),
    files: [],
    status: 'completed',
  };
}

function splitEmbeddedSystemMessages(raw: string): {
  cleanAssistantText: string;
  embedded: UnwrappedSystemMessage[];
} {
  if (!raw.includes('<SYSTEM_MESSAGE>')) {
    return { cleanAssistantText: raw.trim(), embedded: [] };
  }
  const embedded: UnwrappedSystemMessage[] = [];
  let firstMatchIndex = -1;
  embeddedSystemMessageRegex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = embeddedSystemMessageRegex.exec(raw)) !== null) {
    if (firstMatchIndex < 0) firstMatchIndex = match.index;
    const rawBlock = `<SYSTEM_MESSAGE>\n${match[1] ?? ''}\n</SYSTEM_MESSAGE>`;
    embedded.push(unwrapSystemMessageEnvelope(rawBlock));
  }
  if (firstMatchIndex < 0) {
    return { cleanAssistantText: raw.trim(), embedded: [] };
  }
  return {
    cleanAssistantText: raw.slice(0, firstMatchIndex).trim(),
    embedded,
  };
}

function unwrapUserRequestEnvelope(raw: string): string {
  const withoutNoise = raw
    .replace(userNoiseTagBlockRegex, '')
    .replace(userTrailingUnclosedMetaRegex, '');
  const match = userRequestEnvelopeRegex.exec(withoutNoise);
  if (match && match[1] !== undefined) {
    const before = withoutNoise.slice(0, match.index).trim();
    const inner = match[1].trim();
    return [before, inner].filter(Boolean).join('\n\n');
  }
  return withoutNoise.trim();
}

function stripOperationTag(raw: string): { text: string; operationId?: string } {
  if (raw.includes(stopNoticeMarker)) {
    return { text: '已从手机端请求停止当前任务' };
  }
  const unwrapped = unwrapUserRequestEnvelope(raw);
  const match = operationTagRegex.exec(unwrapped);
  if (!match) return { text: unwrapped.trimEnd() };
  return {
    text: unwrapped.slice(0, match.index).trimEnd(),
    ...(match[1] ? { operationId: match[1] } : {}),
  };
}

export function failureAnchor(
  conversationId: string,
  step: TranscriptStep,
  operationId?: string,
): FailureAnchor | undefined {
  // Older logs can omit the index. Keep the original operation's generic
  // failure visible, but do not issue a native lookup with a guessed offset.
  const stepIndex = step.step_index ?? (operationId ? -1 : undefined);
  if (typeof stepIndex !== 'number' || !Number.isSafeInteger(stepIndex)) return;
  return {
    conversationId,
    stepIndex,
    ...(operationId ? { operationId } : {}),
    ...(step.created_at ? { createdAt: step.created_at } : {}),
  };
}

export function isStopNotice(step?: TranscriptStep) {
  return (
    step?.type === 'SYSTEM_MESSAGE' &&
    typeof step.content === 'string' &&
    unwrapSystemMessageEnvelope(step.content).body.startsWith(stopNoticeMarker)
  );
}

export function latestFailureAnchor(conversationId: string, steps: TranscriptStep[]) {
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step || typeof step.content !== 'string') continue;
    if (step.type === 'USER_INPUT')
      return failureAnchor(conversationId, step, stripOperationTag(step.content).operationId);
    if (step.type === 'SYSTEM_MESSAGE') {
      const op = stripOperationTag(unwrapSystemMessageEnvelope(step.content).body).operationId;
      if (op) return failureAnchor(conversationId, step, op);
    }
  }
  return undefined;
}

export function friendlyFailure(error?: string) {
  return error === 'ANTIGRAVITY_EFFORT_UNAVAILABLE'
    ? '所选模型的推理强度已不可用，请刷新模型列表后重新选择。'
    : error;
}

function stripVerifiedAttachmentBlock(text: string, command: Command | undefined): string {
  if (!command?.attachmentBlock || !command.operationId) return text;
  const normalizedText = text.replace(/\r\n?/g, '\n').trimEnd();
  const normalizedBlock = command.attachmentBlock.replace(/\r\n?/g, '\n').trim();
  if (normalizedBlock) {
    if (normalizedText === normalizedBlock) return '';
    const suffix = `\n\n${normalizedBlock}`;
    if (normalizedText.endsWith(suffix)) {
      return normalizedText.slice(0, normalizedText.length - suffix.length).trimEnd();
    }
  }
  const startMarker = `[Agent Hub attachments ${command.operationId}]`;
  const endMarker = '[/Agent Hub attachments]';
  const start = text.lastIndexOf(startMarker);
  const end = text.lastIndexOf(endMarker);
  if (start < 0 || end < start) return text;
  const before = text.slice(0, start).trimEnd();
  const after = text.slice(end + endMarker.length).trimStart();
  return [before, after].filter(Boolean).join('\n\n');
}

function toolKindForCall(name: string): string {
  const lower = name.toLowerCase();
  if (
    lower.includes('command') ||
    lower.includes('terminal') ||
    lower === 'run_shell' ||
    lower === 'bash'
  ) {
    return 'commandExecution';
  }
  if (
    lower === 'search_web' ||
    lower === 'web_search' ||
    lower === 'read_url_content' ||
    lower === 'fetch_url'
  ) {
    return 'webSearch';
  }
  if (
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'view_file_outline' ||
    lower === 'view_code_item' ||
    lower === 'list_dir' ||
    lower === 'find_by_name' ||
    lower === 'grep_search'
  ) {
    return 'tool';
  }
  if (
    lower.includes('write') ||
    lower.includes('edit') ||
    lower.includes('replace') ||
    lower.includes('create_file') ||
    lower.includes('delete_file') ||
    lower.includes('patch')
  ) {
    return 'fileChange';
  }
  return 'tool';
}

function summarizeToolCall(
  call: TranscriptToolCall,
  resolveSubagentTitle?: (id: string) => string | undefined,
): string {
  const name = typeof call.name === 'string' && call.name.trim() ? call.name.trim() : 'tool';
  const args = call.args && typeof call.args === 'object' ? call.args : undefined;
  if (!args) return `[${name}]`;
  const str = (key: string) => unwrapTranscriptArgString(args[key]);
  const mcpServer = str('ServerName');
  const mcpTool = str('ToolName');
  const mcpTarget =
    name === 'call_mcp_tool' && mcpServer && mcpTool ? `${mcpServer}/${mcpTool}` : undefined;
  const swarmAction = str('action');
  const swarmName = str('name');
  const swarmTarget =
    name === 'swarm' && swarmAction
      ? [swarmAction, swarmName].filter(Boolean).join(' ')
      : undefined;
  const sendRecipient = name === 'send_message' ? str('Recipient') : undefined;
  const sendMessage = name === 'send_message' ? str('Message') : undefined;
  const sendTarget =
    name === 'send_message' && sendRecipient
      ? [
          resolveSubagentTitle?.(sendRecipient.toLowerCase()) ?? sendRecipient.slice(0, 8),
          sendMessage ? firstLinePreview(sendMessage, 80) : '',
        ]
          .filter(Boolean)
          .join(': ')
      : undefined;
  const target =
    mcpTarget ||
    swarmTarget ||
    sendTarget ||
    str('TargetFile') ||
    str('AbsolutePath') ||
    str('Path') ||
    str('CommandLine') ||
    str('Query') ||
    str('query') ||
    str('SearchPath') ||
    str('toolSummary') ||
    str('focus') ||
    str('Action') ||
    str('url') ||
    str('Prompt');
  if (!target) return `[${name}]`;
  const compactTarget = target.replace(/\s+/g, ' ').trim().slice(0, 120);
  return `[${name}] ${compactTarget}`;
}

export function transcriptSignature(binding: Binding, conversationId: string): string {
  if (!uuid(conversationId)) return 'invalid';
  const logsDir = join(binding.dataRoot, 'brain', conversationId, '.system_generated', 'logs');
  const fileSig = ['transcript.jsonl', 'transcript_full.jsonl']
    .map((name) => {
      const p = join(logsDir, name);
      if (!existsSync(p)) return '0:0';
      try {
        const st = lstatSync(p);
        return `${st.size}:${Math.round(st.mtimeMs)}`;
      } catch {
        return '0:0';
      }
    })
    .join('|');
  const snap = readConversationsSnapshot(binding);
  const conv = snap.conversations.find((item) => item.id === conversationId);
  const activeOps = commands(binding, { activeOnly: true })
    .filter((cmd) => {
      const rec = receipt(binding, cmd);
      return rec.conversationId === conversationId && !rec.completion;
    })
    .map((cmd) => {
      const rec = receipt(binding, cmd);
      const promo = readPromoteRecord(binding, cmd.operationId);
      return `${cmd.operationId}:${rec.state}${promo ? `:p${promo.priority}` : ''}`;
    })
    .join(',');
  const stopReq = readStopRequest(binding, conversationId);
  const stopSig = stopReq ? `${stopReq.turnId}:${stopReq.consumed ? '1' : '0'}` : '';
  const diagnostic = statSync(reportsPath(binding, conversationId), { throwIfNoEntry: false });
  const activity = [conv?.backgroundTaskCount, conv?.lastActivityAt].join(':');
  return `${fileSig}|${diagnostic?.mtimeMs ?? 0}|${conv?.runState ?? 'UNKNOWN'}|${conv?.updateTime ?? ''}|${activeOps}|${stopSig}|${activity}`;
}

const BG_TASK_LAUNCH_ID_REGEX =
  /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i;
const BROWSER_HOST_FACTS_SUBAGENT_REGEX = /\[BROWSER_HOST_FACTS\s+subagent=([a-f0-9-]{36})]/i;
const SUBAGENT_IDLE_ID_REGEX =
  /^Subagent\s+([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\s+went idle\b/i;

function hasSubagentTranscriptOnDisk(dataRoot: string, childId: string): boolean {
  if (!uuid(childId)) return false;
  const logsDir = join(dataRoot, 'brain', childId, '.system_generated', 'logs');
  return (
    existsSync(join(logsDir, 'transcript.jsonl')) ||
    existsSync(join(logsDir, 'transcript_full.jsonl'))
  );
}

function inferSubagentReplyStatus(body: string): 'completed' | 'failed' | 'interrupted' {
  const head = body.trim().slice(0, 120);
  if (/^(?:FAILED|ERROR)\b/i.test(head)) return 'failed';
  if (/^(?:CANCELLED|CANCELED|INTERRUPTED)\b/i.test(head)) return 'interrupted';
  return 'completed';
}

function mapSwarmWorkerState(
  state: unknown,
  killed: unknown,
): 'inProgress' | 'completed' | 'interrupted' {
  if (killed === true || state === 'killed') return 'interrupted';
  if (state === 'working') return 'inProgress';
  return 'completed';
}

function projectTranscriptMessages(
  binding: Binding,
  conversationId: string,
  runState: AntigravityConversationSummary['runState'],
  parentConversationId?: string,
): {
  messages: AntigravityChatMessage[];
  plan: AntigravityPlanStep[];
  activeCommand?: { operationId: string; state: ReceiptState };
  lastTurnBoundaryStepId?: number;
  subagentLinks: Map<string, AntigravitySubagentChildRef[]>;
} {
  const steps = readTranscriptSteps(binding.dataRoot, conversationId);
  const convSnapshot = readConversationsSnapshot(binding);
  const convRunStateById = new Map<string, AntigravityConversationSummary['runState']>();
  for (const item of convSnapshot.conversations) {
    convRunStateById.set(item.id.toLowerCase(), item.runState);
  }
  const convCommands = commands(binding);
  const commandsByOpId = new Map<string, Command>();
  for (const cmd of convCommands) {
    if (resolvedCommandConversationId(binding, cmd) === conversationId) {
      commandsByOpId.set(cmd.operationId, cmd);
    }
  }
  const messages: AntigravityChatMessage[] = [];
  const seenOpIds = new Set<string>();
  const observations = reports(binding, conversationId);
  const receipts = new Map<string, ReturnType<typeof receipt>>();
  for (const cmd of convCommands) {
    if (cmd.conversationId && cmd.conversationId !== conversationId) continue;
    const rec = receipt(binding, cmd);
    if (rec.conversationId === conversationId) receipts.set(cmd.operationId, rec);
  }
  let anchor: FailureAnchor | undefined;
  let stepError: AntigravityChatMessage | undefined;
  // A recovered API attempt remains an error record, never a failed receipt.
  // Insert a terminal notice before the next input, even when the failed turn
  // had partial replies or the native error did not reach transcript.jsonl.
  const finishTurn = () => {
    const current = anchor;
    anchor = undefined;
    const attempt = stepError;
    stepError = undefined;
    if (!current) return;
    const op = current.operationId;
    const rec = op ? receipts.get(op) : undefined;
    const completion = rec?.completion;
    const cached = observations[failureKey(current)];
    if (rec && rec.state !== 'failed') return;
    if (!completion && !cached?.text) return;
    if (
      rec &&
      !completion?.error &&
      !cached?.text &&
      readHeartbeat(binding)?.handlers?.includes('failures')
    ) {
      requestFailure(binding, current, cached);
    }
    const text =
      cached?.text ?? friendlyFailure(completion?.error) ?? attempt?.text ?? unknownFailure;
    if (attempt && messages.at(-1) === attempt) messages.pop();
    const createdAt = normalizeIsoTimestamp(completion?.finishedAt) ?? attempt?.createdAt;
    messages.push({
      id: 'agy-failure-' + (op ?? current.stepIndex),
      role: 'tool',
      kind: 'turnFailure',
      text,
      files: [],
      status: 'failed',
      ...(createdAt ? { createdAt } : {}),
    });
  };
  const subagentLinks = new Map<string, AntigravitySubagentChildRef[]>();
  const subagentByChildId = new Map<string, { msgIndex: number; msgId: string; title: string }>();
  const subagentByWorkerName = new Map<
    string,
    { msgIndex: number; msgId: string; title: string; childIds: string[] }
  >();
  const workerNameByMsgId = new Map<string, string>();
  const bgTaskByTaskKey = new Map<string, number>();
  let latestPlan: AntigravityPlanStep[] = [];
  let lastTurnBoundaryStepId: number | undefined;
  let pendingToolMessageIndices: number[] = [];
  let pendingToolCursor = 0;

  const appendSubagentDetail = (msg: AntigravityChatMessage, extra: string) => {
    const clean = sanitizeToolDetail(extra, 2000);
    if (!clean) return;
    msg.detail = msg.detail ? sanitizeToolDetail(`${msg.detail}\n\n${clean}`, 2000) : clean;
  };

  const applyInternalRuntimeNotification = (
    id: string,
    body: string,
    sender: string | undefined,
    isLiveTail: boolean,
    createdAt?: string,
  ) => {
    // 1. Merge sub-agent replies, idle notices, and BROWSER_HOST_FACTS directly into
    //    the native subAgent interaction (same card + child history drill-down).
    const senderLower = sender?.toLowerCase();
    const parentLower = parentConversationId?.toLowerCase();
    if (senderLower && parentLower && senderLower === parentLower) {
      // Inside a child sub-agent transcript, a message from its parent conversation is
      // the delegated task prompt (not a recursive nested sub-agent).
      messages.push({
        id: `agy-parent-task-${id}`,
        role: 'user',
        kind: 'userMessage',
        text: body,
        files: [],
        status: 'completed',
        ...(createdAt ? { createdAt } : {}),
      });
      return;
    }
    if (senderLower && uuid(senderLower)) {
      const existing = subagentByChildId.get(senderLower);
      const replyStatus = inferSubagentReplyStatus(body);
      if (existing) {
        const targetMsg = messages[existing.msgIndex];
        if (targetMsg) {
          targetMsg.status = replyStatus;
          appendSubagentDetail(targetMsg, body);
        }
        return;
      }
      if (hasSubagentTranscriptOnDisk(binding.dataRoot, senderLower)) {
        const title = firstLinePreview(body, 60) || '子 Agent';
        const msgIndex = messages.length;
        messages.push({
          id,
          role: 'tool',
          kind: 'subAgent',
          text: title,
          ...(body ? { detail: sanitizeToolDetail(body, 2000) } : {}),
          files: [],
          status: replyStatus,
          ...(createdAt ? { createdAt } : {}),
        });
        subagentByChildId.set(senderLower, { msgIndex, msgId: id, title });
        subagentLinks.set(id, [{ id: senderLower, title, status: replyStatus }]);
        return;
      }
    }

    const idleMatch = SUBAGENT_IDLE_ID_REGEX.exec(body);
    if (idleMatch?.[1]) {
      const childId = idleMatch[1].toLowerCase();
      const existing = subagentByChildId.get(childId);
      if (existing) {
        const targetMsg = messages[existing.msgIndex];
        if (targetMsg) {
          if (targetMsg.status === 'inProgress') targetMsg.status = 'completed';
          appendSubagentDetail(targetMsg, body);
        }
        return;
      }
    }

    const browserFactsMatch = BROWSER_HOST_FACTS_SUBAGENT_REGEX.exec(body);
    if (browserFactsMatch?.[1]) {
      const childId = browserFactsMatch[1].toLowerCase();
      const existing = subagentByChildId.get(childId);
      if (existing) {
        const targetMsg = messages[existing.msgIndex];
        if (targetMsg) {
          appendSubagentDetail(targetMsg, body);
        }
        return;
      }
    }

    if (/all your (?:subagents and )?background tasks have been stopped/i.test(body)) {
      for (const msg of messages) {
        if (msg.role === 'tool' && msg.status === 'inProgress') {
          msg.status = 'interrupted';
        }
      }
    }

    // 2. Merge background command heartbeats, completions, and cancellations directly
    //    into the original run_command (commandExecution) tool item when present.
    const taskFinished = /^Task(?:\s+id)?\s+"([^"]+)"\s+finished with result:/i.exec(body);
    if (taskFinished?.[1]) {
      const taskKey = shortTaskLabel(taskFinished[1]);
      const targetIndex = bgTaskByTaskKey.get(taskKey);
      if (targetIndex !== undefined) {
        const targetMsg = messages[targetIndex];
        if (targetMsg) {
          const exitMatch = /Command exited with code (\d+)/i.exec(body);
          const exitCode = exitMatch?.[1];
          const failed =
            (exitCode !== undefined && exitCode !== '0') || /^Error:/m.test(body.slice(0, 300));
          targetMsg.status = failed ? 'failed' : 'completed';
          targetMsg.detail = sanitizeToolDetail(body, 2000);
          return;
        }
      }
    }

    const bgRunning = /^Background command is still running after ([^:]+):/i.exec(body);
    if (bgRunning && sender) {
      const taskKey = shortTaskLabel(sender);
      const targetIndex = bgTaskByTaskKey.get(taskKey);
      if (targetIndex !== undefined) {
        const targetMsg = messages[targetIndex];
        if (targetMsg) {
          targetMsg.status = isLiveTail ? 'inProgress' : targetMsg.status;
          return;
        }
      }
    }

    const taskCanceled = /^Task(?:\s+id)?\s+"([^"]+)"\s+(?:was canceled|has been cancelled)/i.exec(
      body,
    );
    if (taskCanceled?.[1]) {
      const taskKey = shortTaskLabel(taskCanceled[1]);
      const targetIndex = bgTaskByTaskKey.get(taskKey);
      if (targetIndex !== undefined) {
        const targetMsg = messages[targetIndex];
        if (targetMsg) {
          targetMsg.status = 'interrupted';
          targetMsg.detail = sanitizeToolDetail(body, 2000);
          return;
        }
      }
    }

    // 3. Fallback for runtime notifications whose origin is outside the transcript
    //    window or which are standalone system notices (board/monitor/quota/etc.).
    const runtimeNotice = projectInternalRuntimeNotification(id, body, sender, isLiveTail);
    if (createdAt) runtimeNotice.createdAt = createdAt;
    messages.push(runtimeNotice);
  };

  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx];
    if (!step) continue;
    const stepId = typeof step.step_index === 'number' ? step.step_index : idx;
    const stepCreatedAt = normalizeIsoTimestamp(step.created_at);

    if (step.type === 'ERROR_MESSAGE') {
      // The soft stop hook injects a synthetic error immediately after its
      // explicit stop notice. It is already visible as a user-requested stop.
      if (isStopNotice(steps[idx - 1])) continue;
      const reason = failureText(step.error ?? step.content, step.error_code, stepCreatedAt);
      stepError = {
        id: `agy-error-${stepId}`,
        role: 'tool',
        kind: 'error',
        text: reason === unknownFailure ? '模型请求出现异常，请查看电脑端记录。' : reason,
        files: [],
        status: 'failed',
        ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
      };
      messages.push(stepError);
      continue;
    }

    if (step.type === 'CHECKPOINT') {
      messages.push({
        id: `agy-compact-${stepId}`,
        role: 'tool',
        kind: 'contextCompaction',
        text: '已压缩上下文',
        files: [],
        status: 'completed',
        ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
      });
      continue;
    }

    if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
      lastTurnBoundaryStepId = stepId;
      const stripped = stripOperationTag(step.content);
      finishTurn();
      anchor = failureAnchor(conversationId, step, stripped.operationId);
      if (stripped.operationId) seenOpIds.add(stripped.operationId);
      const matchedCmd = stripped.operationId
        ? commandsByOpId.get(stripped.operationId)
        : undefined;
      const cleanText = stripVerifiedAttachmentBlock(stripped.text, matchedCmd);
      const cmdAttachments = matchedCmd?.attachments;
      if (cleanText || (cmdAttachments && cmdAttachments.length > 0)) {
        messages.push({
          id: stripped.operationId ? `agy-user-${stripped.operationId}` : `agy-user-${stepId}`,
          role: 'user',
          kind: 'userMessage',
          text: cleanText,
          files: cmdAttachments ? cmdAttachments.map((a) => a.name) : [],
          ...(cmdAttachments && cmdAttachments.length > 0 ? { attachments: cmdAttachments } : {}),
          status: 'completed',
          ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
        });
      }
      pendingToolMessageIndices = [];
      pendingToolCursor = 0;
      continue;
    }

    if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      const isLastStep = idx === steps.length - 1;
      const stopped = isStopNotice(step);
      const unwrapped = unwrapSystemMessageEnvelope(step.content);
      const stripped = stripOperationTag(unwrapped.body);
      const isExplicitAgentHubSystemMessage = stopped || Boolean(stripped.operationId);

      if (!isExplicitAgentHubSystemMessage && /^\[quota\]/i.test(unwrapped.body)) {
        applyInternalRuntimeNotification(
          `agy-rt-${stepId}`,
          unwrapped.body,
          undefined,
          false,
          stepCreatedAt,
        );
        continue;
      }
      if (isExplicitAgentHubSystemMessage || !unwrapped.wrapped) {
        if (stripped.operationId || stopped) {
          finishTurn();
          anchor = failureAnchor(conversationId, step, stripped.operationId);
        }
        lastTurnBoundaryStepId = stepId;
        if (stripped.operationId) seenOpIds.add(stripped.operationId);
        const matchedCmd = stripped.operationId
          ? commandsByOpId.get(stripped.operationId)
          : undefined;
        const cleanText = stripVerifiedAttachmentBlock(stripped.text, matchedCmd);
        const cmdAttachments = matchedCmd?.attachments;
        if (cleanText || (cmdAttachments && cmdAttachments.length > 0)) {
          messages.push({
            id: stripped.operationId ? `agy-sys-${stripped.operationId}` : `agy-sys-${stepId}`,
            role: 'assistant',
            kind: 'systemMessage',
            text: cleanText,
            files: cmdAttachments ? cmdAttachments.map((a) => a.name) : [],
            ...(cmdAttachments && cmdAttachments.length > 0 ? { attachments: cmdAttachments } : {}),
            status: 'completed',
            ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
          });
        }
        pendingToolMessageIndices = [];
        pendingToolCursor = 0;
        continue;
      }

      // Internal Antigravity runtime <SYSTEM_MESSAGE> notifications either merge back
      // into their owning native subAgent / commandExecution item or collapse into tool
      // groups, and never reset the active turn boundary or pending tool pairings.
      if (unwrapped.body) {
        applyInternalRuntimeNotification(
          `agy-rt-${stepId}`,
          unwrapped.body,
          unwrapped.sender,
          isLastStep && runState === 'RUN_STATE_RUNNING',
          stepCreatedAt,
        );
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const isLastStep = idx === steps.length - 1;
      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        const trimmedThinking = step.thinking.trim();
        const thinkingSummary = firstLinePreview(trimmedThinking, 160);
        const thinkingDetail = sanitizeToolDetail(trimmedThinking, 4000);
        messages.push({
          id: `agy-think-${stepId}`,
          role: 'tool',
          kind: 'reasoning',
          text: thinkingSummary,
          ...(thinkingDetail ? { detail: thinkingDetail } : {}),
          files: [],
          status: 'completed',
          ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
        });
      }
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        pendingToolMessageIndices = [];
        pendingToolCursor = 0;
        calls.forEach((call, callIdx) => {
          const name = typeof call.name === 'string' ? call.name : 'tool';
          const args = call.args && typeof call.args === 'object' ? call.args : undefined;
          const extractedPlan = extractPlanSteps(call);
          if (extractedPlan) {
            latestPlan = extractedPlan;
          }
          if (name === 'invoke_subagent') {
            const roleTitle =
              unwrapTranscriptArgString(args?.Role) ||
              unwrapTranscriptArgString(args?.TypeName) ||
              '子 Agent';
            const rawPrompt = unwrapTranscriptArgString(args?.Prompt);
            const promptDetail = rawPrompt ? sanitizeToolDetail(rawPrompt, 800) : undefined;
            const msgId = `agy-subagent-${stepId}-${callIdx}`;
            pendingToolMessageIndices.push(messages.length);
            messages.push({
              id: msgId,
              role: 'tool',
              kind: 'subAgent',
              text: roleTitle.slice(0, 120),
              ...(promptDetail ? { detail: promptDetail } : {}),
              files: [],
              status: 'inProgress',
              ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
            });
            return;
          }
          if (name === 'swarm') {
            const swarmAction = unwrapTranscriptArgString(args?.action)?.toLowerCase();
            const workerName = unwrapTranscriptArgString(args?.name);
            if (swarmAction === 'add') {
              const roleTitle = workerName || 'Swarm Worker';
              const rawBrief = unwrapTranscriptArgString(args?.brief);
              const briefDetail = rawBrief ? sanitizeToolDetail(rawBrief, 800) : undefined;
              const msgId = `agy-subagent-${stepId}-${callIdx}`;
              const msgIndex = messages.length;
              pendingToolMessageIndices.push(msgIndex);
              messages.push({
                id: msgId,
                role: 'tool',
                kind: 'subAgent',
                text: roleTitle.slice(0, 120),
                ...(briefDetail ? { detail: briefDetail } : {}),
                files: [],
                status: 'inProgress',
                ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
              });
              if (workerName) {
                workerNameByMsgId.set(msgId, workerName);
                subagentByWorkerName.set(workerName, {
                  msgIndex,
                  msgId,
                  title: roleTitle.slice(0, 120),
                  childIds: [],
                });
              }
              return;
            }
            if (swarmAction === 'kill' && workerName) {
              const target = subagentByWorkerName.get(workerName);
              if (target) {
                const targetMsg = messages[target.msgIndex];
                if (targetMsg) targetMsg.status = 'interrupted';
              }
            }
          }
          if (name === 'send_message') {
            const recipient = unwrapTranscriptArgString(args?.Recipient)?.toLowerCase();
            if (recipient) {
              const target = subagentByChildId.get(recipient);
              if (target) {
                const targetMsg = messages[target.msgIndex];
                if (targetMsg) targetMsg.status = 'inProgress';
              }
            }
          }
          if (name === 'manage_subagents') {
            const subAction = unwrapTranscriptArgString(args?.Action)?.toLowerCase();
            if (subAction === 'kill_all') {
              for (const entry of subagentByChildId.values()) {
                const targetMsg = messages[entry.msgIndex];
                if (targetMsg && targetMsg.status === 'inProgress') {
                  targetMsg.status = 'interrupted';
                }
              }
            } else if (subAction === 'kill') {
              const ids = unwrapTranscriptArgArray(args?.ConversationIds) ?? [];
              for (const rawId of ids) {
                const cid = unwrapTranscriptArgString(rawId)?.toLowerCase();
                if (!cid) continue;
                const entry = subagentByChildId.get(cid);
                if (entry) {
                  const targetMsg = messages[entry.msgIndex];
                  if (targetMsg) targetMsg.status = 'interrupted';
                }
              }
            }
          }
          pendingToolMessageIndices.push(messages.length);
          messages.push({
            id: `agy-tool-${stepId}-${callIdx}`,
            role: 'tool',
            kind: toolKindForCall(name),
            text: summarizeToolCall(call, (id) =>
              parentConversationId && id === parentConversationId.toLowerCase()
                ? '父 Agent'
                : subagentByChildId.get(id)?.title,
            ),
            files: [],
            status: 'completed',
            ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
          });
        });
      } else {
        pendingToolMessageIndices = [];
        pendingToolCursor = 0;
      }
      if (typeof step.content === 'string' && step.content.trim()) {
        const streaming = isLastStep && runState === 'RUN_STATE_RUNNING';
        const { cleanAssistantText, embedded } = splitEmbeddedSystemMessages(step.content);
        if (cleanAssistantText) {
          messages.push({
            id: `agy-msg-${stepId}`,
            role: 'assistant',
            kind: 'agentMessage',
            text: cleanAssistantText,
            files: [],
            ...(typeof step.model === 'string' && step.model.trim()
              ? { model: step.model.trim() }
              : {}),
            status: streaming && embedded.length === 0 ? 'inProgress' : 'completed',
            ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
          });
        }
        embedded.forEach((item, embIdx) => {
          if (!item.body) return;
          applyInternalRuntimeNotification(
            `agy-rt-${stepId}-emb-${embIdx}`,
            item.body,
            item.sender,
            streaming && embIdx === embedded.length - 1,
            stepCreatedAt,
          );
        });
        pendingToolMessageIndices = [];
        pendingToolCursor = 0;
      }
      continue;
    }

    if (step.type === 'GENERIC') {
      if (pendingToolMessageIndices.length > 0) {
        const targetIndex =
          pendingToolMessageIndices[
            Math.min(pendingToolCursor, pendingToolMessageIndices.length - 1)
          ];
        pendingToolCursor += 1;
        const targetMsg = targetIndex !== undefined ? messages[targetIndex] : undefined;
        if (targetMsg && targetIndex !== undefined) {
          if (step.status === 'ERROR') {
            targetMsg.status = 'failed';
          }
          if (typeof step.content === 'string' && step.content.trim()) {
            const safeDetail = sanitizeToolDetail(step.content, 2000);
            if (targetMsg.kind === 'subAgent') {
              const childIds = extractChildConversationIds(step.content, conversationId);
              if (childIds.length > 0) {
                const refs = subagentLinks.get(targetMsg.id) ?? [];
                const workerName = workerNameByMsgId.get(targetMsg.id);
                const workerEntry = workerName ? subagentByWorkerName.get(workerName) : undefined;
                for (const cid of childIds) {
                  subagentByChildId.set(cid, {
                    msgIndex: targetIndex,
                    msgId: targetMsg.id,
                    title: targetMsg.text || '子 Agent',
                  });
                  if (workerEntry && !workerEntry.childIds.includes(cid)) {
                    workerEntry.childIds.push(cid);
                  }
                  if (!refs.some((r) => r.id === cid)) {
                    refs.push({
                      id: cid,
                      title: targetMsg.text || '子 Agent',
                      status: targetMsg.status === 'failed' ? 'failed' : targetMsg.status,
                    });
                  }
                }
                subagentLinks.set(targetMsg.id, refs);
              }
              if (step.status === 'ERROR' || !targetMsg.detail) {
                appendSubagentDetail(targetMsg, safeDetail);
              }
            } else {
              if (targetMsg.kind === 'commandExecution') {
                const bgTaskMatch = BG_TASK_LAUNCH_ID_REGEX.exec(step.content);
                if (bgTaskMatch?.[1]) {
                  bgTaskByTaskKey.set(shortTaskLabel(bgTaskMatch[1]), targetIndex);
                  if (step.status !== 'ERROR') {
                    targetMsg.status = 'inProgress';
                  }
                }
              }
              if (targetMsg.text.startsWith('[swarm] status')) {
                const jsonStart = step.content.indexOf('{');
                if (jsonStart >= 0) {
                  try {
                    const parsed = JSON.parse(step.content.slice(jsonStart)) as {
                      members?: Array<{ name?: string; state?: string; killed?: boolean }>;
                    };
                    for (const member of parsed.members ?? []) {
                      if (!member?.name) continue;
                      const entry = subagentByWorkerName.get(member.name);
                      if (!entry) continue;
                      const subMsg = messages[entry.msgIndex];
                      if (subMsg) {
                        subMsg.status = mapSwarmWorkerState(member.state, member.killed);
                      }
                    }
                  } catch {
                    // Ignore partial or truncated status JSON
                  }
                }
              }
              if (safeDetail) {
                targetMsg.detail = targetMsg.detail
                  ? sanitizeToolDetail(`${targetMsg.detail}\n${safeDetail}`, 2000)
                  : safeDetail;
              }
            }
          }
        }
        continue;
      }
      if (step.status === 'ERROR' && typeof step.content === 'string' && step.content.trim()) {
        const safeDetail = sanitizeToolDetail(step.content, 1200);
        const errorLine =
          step.content
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line && !/^(?:Created|Completed)\s+At:/i.test(line)) ??
          firstLinePreview(step.content, 90);
        messages.push({
          id: `agy-err-${stepId}`,
          role: 'tool',
          kind: 'tool',
          text: errorLine ? `[步骤错误] ${errorLine.slice(0, 100)}` : '[步骤错误]',
          ...(safeDetail ? { detail: safeDetail } : {}),
          files: [],
          status: 'failed',
          ...(stepCreatedAt ? { createdAt: stepCreatedAt } : {}),
        });
      }
    }
  }

  finishTurn();

  // Final lifecycle reconciliation: align subAgent and background commandExecution
  // statuses with live conversations.json runStates so running children genuinely show
  // inProgress while finished historical chats never stay spinning.
  for (const msg of messages) {
    if (msg.kind === 'subAgent') {
      const refs = subagentLinks.get(msg.id);
      if (refs && refs.length > 0) {
        const childStates = refs.map((r) => convRunStateById.get(r.id));
        if (childStates.some((s) => s === 'RUN_STATE_RUNNING')) {
          msg.status = 'inProgress';
        } else if (
          msg.status === 'inProgress' &&
          (childStates.some((s) => s === 'RUN_STATE_IDLE') || runState !== 'RUN_STATE_RUNNING')
        ) {
          msg.status = 'completed';
        }
        for (const ref of refs) {
          const cs = convRunStateById.get(ref.id);
          ref.status =
            cs === 'RUN_STATE_RUNNING'
              ? 'inProgress'
              : cs === 'RUN_STATE_IDLE' && msg.status === 'inProgress'
                ? 'completed'
                : msg.status;
        }
      } else if (msg.status === 'inProgress' && runState !== 'RUN_STATE_RUNNING') {
        msg.status = 'completed';
      }
    } else if (
      msg.kind === 'commandExecution' &&
      msg.status === 'inProgress' &&
      runState !== 'RUN_STATE_RUNNING'
    ) {
      msg.status = 'completed';
    }
  }

  let activeCommand: { operationId: string; state: ReceiptState } | undefined;
  for (const command of convCommands) {
    const rec = receipts.get(command.operationId);
    if (!rec) continue;
    if (rec.completion) {
      // Rejection before dispatch (e.g. a retired effort selection) has no input
      // in the transcript. Keep it at its own time, never on a newer answer.
      if (rec.state === 'failed' && !seenOpIds.has(command.operationId)) {
        const createdAt = normalizeIsoTimestamp(rec.completion.finishedAt);
        const before = createdAt
          ? messages.findIndex((m) => m.createdAt && m.createdAt > createdAt)
          : -1;
        if (before !== 0 || !steps[0]?.step_index) {
          messages.splice(before < 0 ? messages.length : before, 0, {
            id: 'agy-failure-' + command.operationId,
            role: 'tool',
            kind: 'turnFailure',
            text: friendlyFailure(rec.completion.error) ?? unknownFailure,
            files: [],
            status: 'failed',
            ...(createdAt ? { createdAt } : {}),
          });
        }
      }
      continue;
    }
    // Unclaimed queued or cancelled commands stay in runtime.receipts (queued panel),
    // never injected as fake already-sent chat bubbles in messages[].
    if (rec.state === 'queued' || rec.state === 'cancelled') continue;
    if (rec.state === 'accepted' || rec.state === 'submitting' || rec.state === 'running') {
      activeCommand = { operationId: command.operationId, state: rec.state };
    }
    if (!seenOpIds.has(command.operationId)) {
      seenOpIds.add(command.operationId);
      const isSystem = command.asUser === false;
      const cmdCreatedAt = normalizeIsoTimestamp(command.acceptedAt);
      messages.push({
        id: isSystem ? `agy-sys-${command.operationId}` : `agy-user-${command.operationId}`,
        role: isSystem ? 'assistant' : 'user',
        kind: isSystem ? 'systemMessage' : 'userMessage',
        text: command.text,
        files: command.attachments ? command.attachments.map((a) => a.name) : [],
        ...(command.attachments && command.attachments.length > 0
          ? { attachments: command.attachments }
          : {}),
        status: 'completed',
        ...(cmdCreatedAt ? { createdAt: cmdCreatedAt } : {}),
      });
    }
  }

  return {
    messages,
    plan: latestPlan,
    ...(activeCommand ? { activeCommand } : {}),
    ...(lastTurnBoundaryStepId !== undefined ? { lastTurnBoundaryStepId } : {}),
    subagentLinks,
  };
}

function projectConversationReceipts(
  binding: Binding,
  conversationId: string,
  hostId = '',
): AntigravityHistoryReceipt[] {
  const hookReady = isAntigravityHookConfigured(binding);
  const matching = commands(binding)
    .filter((cmd) => {
      if ((cmd.action ?? (cmd.conversationId ? 'send' : 'create')) !== 'send') return false;
      return resolvedCommandConversationId(binding, cmd) === conversationId;
    })
    .map((cmd) => ({ cmd, rec: receipt(binding, cmd) }));

  const queued = matching
    .filter(({ rec }) => rec.state === 'queued')
    .sort((a, b) => compareDispatchPriority(binding, a.cmd, b.cmd))
    .map(({ cmd }): AntigravityHistoryReceipt => ({
      hostId,
      threadId: conversationId,
      clientMessageId: cmd.operationId,
      state: 'queued',
      turnId: null,
      error: null,
      text: cmd.text,
      attachmentIds: cmd.attachmentIds ?? [],
      queueSource: ANTIGRAVITY_QUEUE_SOURCE,
      queuePresent: true,
      canExecuteNow: hookReady && !cmd.effort,
    }));

  return queued;
}

export function readConversationHistory(
  binding: Binding,
  conversationId: string,
  cursor?: string,
  limit = 80,
  hostId = '',
): AntigravityConversationHistory {
  if (!uuid(conversationId)) {
    throw new BridgeError(400, 'Invalid conversationId');
  }
  if (binding.mode === 'bound-v1' && conversationId !== binding.conversationId) {
    throw new BridgeError(409, 'Antigravity conversation binding changed');
  }
  const snap = readConversationsSnapshot(binding);
  const conv = snap.conversations.find((item) => item.id === conversationId);
  const runState: AntigravityConversationSummary['runState'] =
    conv?.runState ??
    (binding.mode === 'bound-v1'
      ? observation(binding)?.phase === 'running'
        ? 'RUN_STATE_RUNNING'
        : observation(binding)?.phase === 'idle'
          ? 'RUN_STATE_IDLE'
          : 'UNKNOWN'
      : 'UNKNOWN');

  const { messages, plan, activeCommand, lastTurnBoundaryStepId } = projectTranscriptMessages(
    binding,
    conversationId,
    runState,
  );
  const receipts = projectConversationReceipts(binding, conversationId, hostId);

  const clampedLimit = Math.max(1, Math.min(limit, 200));
  const parsedEnd = cursor !== undefined ? Number(cursor) : messages.length;
  const end =
    Number.isInteger(parsedEnd) && parsedEnd >= 0 && parsedEnd <= messages.length
      ? parsedEnd
      : messages.length;
  let start = end;
  let pageBytes = 0;
  const maxPageBytes = 1024 * 1024;
  while (start > 0 && end - start < clampedLimit) {
    const candidate = messages[start - 1];
    const size = candidate ? Buffer.byteLength(JSON.stringify(candidate), 'utf8') : 0;
    if (pageBytes + size > maxPageBytes && start < end) break;
    pageBytes += size;
    start -= 1;
  }
  const page = messages.slice(start, end);
  const turnInProgress =
    runState === 'RUN_STATE_RUNNING' ||
    Boolean(
      activeCommand &&
      (activeCommand.state === 'accepted' ||
        activeCommand.state === 'submitting' ||
        activeCommand.state === 'running'),
    );
  const activeTurnId = turnInProgress
    ? activeCommand
      ? activeCommand.operationId
      : `agy-turn-${conversationId.slice(0, 8)}-${lastTurnBoundaryStepId ?? 'running'}`
    : undefined;

  const lastObservedModel = [...messages]
    .reverse()
    .find((msg) => typeof msg.model === 'string' && msg.model.length > 0)?.model;

  return {
    conversationId,
    messages: page,
    ...(start > 0 ? { nextCursor: String(start) } : {}),
    turnInProgress,
    ...(activeTurnId ? { activeTurnId } : {}),
    ...(lastObservedModel ? { lastObservedModel } : {}),
    ...(plan.length > 0 ? { plan } : {}),
    receipts,
    runState,
    ...(conv?.backgroundTaskCount !== undefined
      ? { backgroundTaskCount: conv.backgroundTaskCount }
      : {}),
    ...(conv?.lastActivityAt ? { lastActivityAt: conv.lastActivityAt } : {}),
  };
}

export function findConversationMessageById(
  binding: Binding,
  conversationId: string,
  messageId: string,
): AntigravityChatMessage | undefined {
  if (!uuid(conversationId)) {
    throw new BridgeError(400, 'Invalid conversationId');
  }
  if (binding.mode === 'bound-v1' && conversationId !== binding.conversationId) {
    throw new BridgeError(409, 'Antigravity conversation binding changed');
  }
  const { messages } = projectTranscriptMessages(binding, conversationId, 'UNKNOWN');
  return messages.find((msg) => msg.id === messageId);
}

export function readSubagentConversationHistory(
  binding: Binding,
  parentConversationId: string,
  messageId: string,
  childId?: string,
  cursor?: string,
  limit = 80,
): {
  parentThreadId: string;
  messageId: string;
  children: AntigravitySubagentChildRef[];
  childId: string;
  threadId: string;
  association: string;
  source: string;
  messages: AntigravityChatMessage[];
  nextCursor: string | null;
} {
  if (!uuid(parentConversationId)) {
    throw new BridgeError(400, 'Invalid parent conversationId');
  }
  if (binding.mode === 'bound-v1' && parentConversationId !== binding.conversationId) {
    throw new BridgeError(409, 'Antigravity conversation binding changed');
  }
  const { subagentLinks } = projectTranscriptMessages(binding, parentConversationId, 'UNKNOWN');
  const linkedChildren = subagentLinks.get(messageId) ?? [];
  if (linkedChildren.length === 0) {
    throw new BridgeError(404, '未在当前对话记录中找到该子 Agent 的独立会话');
  }
  const selected = childId ? linkedChildren.find((c) => c.id === childId) : linkedChildren[0];
  if (!selected) {
    throw new BridgeError(404, '指定的子 Agent 会话不属于当前消息');
  }
  const childTranscript = projectTranscriptMessages(
    binding,
    selected.id,
    'UNKNOWN',
    parentConversationId,
  ).messages;
  const clampedLimit = Math.max(1, Math.min(limit, 200));
  const parsedEnd = cursor !== undefined ? Number(cursor) : childTranscript.length;
  if (
    cursor !== undefined &&
    (!Number.isInteger(parsedEnd) || parsedEnd < 0 || parsedEnd > childTranscript.length)
  ) {
    throw new BridgeError(409, '子 Agent 历史游标已失效，请刷新');
  }
  const end = cursor !== undefined ? parsedEnd : childTranscript.length;
  let start = end;
  let bytes = 0;
  while (start > 0 && end - start < clampedLimit) {
    const item = childTranscript[start - 1];
    const size = item ? Buffer.byteLength(JSON.stringify(item), 'utf8') : 0;
    if (bytes + size > 1024 * 1024 && start < end) break;
    bytes += size;
    start -= 1;
  }
  return {
    parentThreadId: parentConversationId,
    messageId,
    children: linkedChildren,
    childId: selected.id,
    threadId: selected.id,
    association: 'typed-tool',
    source: 'antigravity-transcript',
    messages: childTranscript.slice(start, end),
    nextCursor: start > 0 ? String(start) : null,
  };
}

const safeOpIdPattern = /^[a-zA-Z0-9_-]{8,100}$/;

export const threadCreationPath = (binding: Binding, id: string) => {
  if (!safeOpIdPattern.test(id)) throw new BridgeError(400, 'Invalid thread creation operation ID');
  return join(binding.directory, 'thread-creations', id);
};

export interface PendingRecordQueryOptions {
  /** Skip records that already have result.json, migration-hold, or claim. */
  pendingOnly?: boolean;
  /** Skip records already known to the caller as permanently settled. */
  excludeIds?: ReadonlySet<string>;
  /** Invoked when a record is skipped due to having result.json or migration-hold. */
  onSettled?: (operationId: string) => void;
}

export function threadCreations(
  binding: Binding,
  options?: PendingRecordQueryOptions,
): AntigravityThreadCreationRequest[] {
  const root = join(binding.directory, 'thread-creations');
  if (!existsSync(root)) return [];
  const pendingOnly = options?.pendingOnly === true;
  const excludeIds = options?.excludeIds;
  const onSettled = options?.onSettled;
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && safeOpIdPattern.test(entry.name) && !excludeIds?.has(entry.name),
    )
    .flatMap((entry) => {
      const dir = join(root, entry.name);
      if (pendingOnly) {
        if (existsSync(join(dir, 'result.json')) || existsSync(join(dir, 'migration-hold'))) {
          onSettled?.(entry.name);
          return [];
        }
        if (existsSync(join(dir, 'claim'))) return [];
      }
      const data = readObject<AntigravityThreadCreationRequest>(join(dir, 'request.json'));
      if (!data || data.clientOperationId !== entry.name) return [];
      return [data];
    })
    .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
}

export function readThreadCreationResult(
  binding: Binding,
  clientOperationId: string,
): AntigravityThreadCreationResult {
  const dir = threadCreationPath(binding, clientOperationId);
  const result = readObject<AntigravityThreadCreationResult>(join(dir, 'result.json'));
  if (result) return result;
  if (existsSync(join(dir, 'migration-hold')))
    return {
      phase: 'outcome-unknown',
      error: '旧桥接未确认新建结果，升级未自动重发，请核对原操作',
    };
  const claim = join(dir, 'claim');
  if (existsSync(claim)) {
    const expired = Date.now() - statSync(claim).mtimeMs > 30_000;
    if (expired || !sidecarReady(binding)) {
      return { phase: 'outcome-unknown', error: 'Antigravity 创建结果待确认，请查询原操作' };
    }
  }
  return { phase: 'submitted', error: null };
}

export function acceptThreadCreation(
  binding: Binding,
  input: {
    clientOperationId: string;
    hostId: string;
    targetKey: string;
    projectId: string | null;
  },
): AntigravityThreadCreationResult {
  if (binding.mode !== 'machine-v2') {
    throw new BridgeError(409, 'Antigravity 固定会话模式不支持新建对话');
  }
  const dir = threadCreationPath(binding, input.clientOperationId);
  const file = join(dir, 'request.json');
  const existing = readObject<AntigravityThreadCreationRequest>(file);
  if (existing) {
    if (
      existing.hostId !== input.hostId ||
      existing.targetKey !== input.targetKey ||
      existing.projectId !== input.projectId
    ) {
      throw new BridgeError(409, '同一新建操作 ID 已绑定不同项目或运行目标');
    }
    return readThreadCreationResult(binding, input.clientOperationId);
  }
  requireSidecarHandler(binding, 'thread-creations');
  makePrivateDirectorySync(dir);
  protectWindowsStateDirectory(dir);
  const record: AntigravityThreadCreationRequest = {
    clientOperationId: input.clientOperationId,
    hostId: input.hostId,
    targetKey: input.targetKey,
    projectId: input.projectId,
    acceptedAt: new Date().toISOString(),
  };
  putObject(file, record);
  return readThreadCreationResult(binding, input.clientOperationId);
}

export const chatActionPath = (binding: Binding, id: string) => {
  if (!safeOpIdPattern.test(id)) throw new BridgeError(400, 'Invalid chat action operation ID');
  return join(binding.directory, 'chat-actions', id);
};

export function chatActionRecords(
  binding: Binding,
  options?: PendingRecordQueryOptions,
): AntigravityChatActionRecord[] {
  const root = join(binding.directory, 'chat-actions');
  if (!existsSync(root)) return [];
  const pendingOnly = options?.pendingOnly === true;
  const excludeIds = options?.excludeIds;
  const onSettled = options?.onSettled;
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && safeOpIdPattern.test(entry.name) && !excludeIds?.has(entry.name),
    )
    .flatMap((entry) => {
      const dir = join(root, entry.name);
      if (pendingOnly) {
        if (existsSync(join(dir, 'result.json')) || existsSync(join(dir, 'migration-hold'))) {
          onSettled?.(entry.name);
          return [];
        }
        if (existsSync(join(dir, 'claim'))) return [];
      }
      const data = readObject<AntigravityChatActionRecord>(join(dir, 'request.json'));
      if (!data || data.clientOperationId !== entry.name) return [];
      return [data];
    })
    .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
}

export function readChatActionReceipt(binding: Binding, record: AntigravityChatActionRecord) {
  const dir = chatActionPath(binding, record.clientOperationId);
  const result = readObject<AntigravityChatActionResult>(join(dir, 'result.json'));
  let phase: AntigravityChatActionResult['phase'] = result?.phase ?? 'submitted';
  let error: string | null = result?.error ?? null;
  if (!result && existsSync(join(dir, 'migration-hold'))) {
    phase = 'outcome-unknown';
    error = '旧桥接未确认管理结果，升级未自动重发，请核对原操作';
  } else if (!result) {
    const claim = join(dir, 'claim');
    if (existsSync(claim)) {
      const expired = Date.now() - statSync(claim).mtimeMs > 30_000;
      if (expired || !sidecarReady(binding)) {
        phase = 'outcome-unknown';
        error = '聊天管理操作结果待确认，请查询原记录';
      }
    }
  }
  return {
    hostId: record.hostId,
    target: record.target,
    threadId: record.threadId,
    clientOperationId: record.clientOperationId,
    action: record.action,
    ...(record.title !== undefined ? { title: record.title } : {}),
    phase,
    error,
  };
}

export function acceptChatAction(
  binding: Binding,
  input: Omit<AntigravityChatActionRecord, 'acceptedAt'>,
) {
  if (binding.mode !== 'machine-v2') {
    throw new BridgeError(409, 'Antigravity 固定会话模式不支持会话管理');
  }
  if (!uuid(input.threadId)) {
    throw new BridgeError(400, 'Invalid conversationId');
  }
  const dir = chatActionPath(binding, input.clientOperationId);
  const file = join(dir, 'request.json');
  const existing = readObject<AntigravityChatActionRecord>(file);
  if (existing) {
    if (
      existing.hostId !== input.hostId ||
      existing.targetKey !== input.targetKey ||
      existing.threadId !== input.threadId ||
      existing.action !== input.action ||
      (existing.title ?? undefined) !== (input.title ?? undefined)
    ) {
      throw new BridgeError(409, '同一聊天操作 ID 已绑定不同目标或动作');
    }
    return readChatActionReceipt(binding, existing);
  }
  requireSidecarHandler(binding, 'chat-actions');
  makePrivateDirectorySync(dir);
  protectWindowsStateDirectory(dir);
  const record: AntigravityChatActionRecord = {
    ...input,
    acceptedAt: new Date().toISOString(),
  };
  putObject(file, record);
  return readChatActionReceipt(binding, record);
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((item, idx) => item === right[idx]);
}

export function accept(
  binding: Binding,
  input: {
    operationId: string;
    text: string;
    action?: 'send' | 'create';
    targetKey?: string;
    conversationId?: string;
    title?: string;
    model?: string;
    effort?: string;
    projectId?: string;
    asUser?: boolean;
    mode?: AntigravityDeliveryMode;
    expectedTurnId?: string;
    attachmentIds?: string[];
    attachments?: CommandAttachmentSummary[];
    attachmentBlock?: string;
  },
) {
  const action: 'send' | 'create' =
    input.action ?? (input.conversationId || binding.mode === 'bound-v1' ? 'send' : 'create');
  const targetConv =
    action === 'send' ? (input.conversationId ?? binding.conversationId) : undefined;
  if (action === 'send' && !uuid(targetConv)) {
    throw new BridgeError(400, 'conversationId is required for send action');
  }
  if (binding.mode === 'bound-v1' && action === 'send' && targetConv !== binding.conversationId) {
    throw new BridgeError(409, 'Antigravity conversation binding changed');
  }

  const directory = operationPath(binding, input.operationId);
  const file = join(directory, 'command.json');
  const previous = readObject<Command>(file);
  if (previous) {
    const prevAction = previous.action ?? (previous.conversationId ? 'send' : 'create');
    if (
      previous.text !== input.text ||
      prevAction !== action ||
      (action === 'send' && previous.conversationId !== targetConv) ||
      (previous.targetKey !== undefined &&
        input.targetKey !== undefined &&
        previous.targetKey !== input.targetKey) ||
      (previous.projectId ?? undefined) !== (input.projectId ?? undefined) ||
      (previous.title ?? undefined) !== (input.title ?? undefined) ||
      (previous.modelGroup ?? previous.model) !== input.model ||
      previous.effort !== input.effort ||
      (previous.asUser ?? undefined) !== (input.asUser ?? undefined) ||
      (previous.mode ?? undefined) !== (input.mode ?? undefined) ||
      (previous.expectedTurnId ?? undefined) !== (input.expectedTurnId ?? undefined) ||
      !sameStringArray(previous.attachmentIds, input.attachmentIds)
    ) {
      throw new BridgeError(409, 'Operation ID already belongs to a different message');
    }
    return receipt(binding, previous);
  }

  let resolvedModel = input.model;
  if (input.effort !== undefined) {
    if (
      binding.mode !== 'machine-v2' ||
      !input.model ||
      input.mode === 'steer' ||
      (action === 'send' && input.asUser !== true)
    ) {
      throw new BridgeError(400, 'Invalid Antigravity effort selection');
    }
    resolvedModel = resolveVariant(
      readHeartbeat(binding)?.effortModels ?? [],
      input.model,
      input.effort,
    );
    if (!resolvedModel) throw new BridgeError(409, 'ANTIGRAVITY_EFFORT_UNAVAILABLE');
  } else if (
    input.model &&
    readHeartbeat(binding)?.effortModels?.some((m) => m.id === input.model)
  ) {
    throw new BridgeError(400, '请选择该模型支持的推理强度');
  }

  const existingCommands = commands(binding);
  const activePendingStates = new Set<ReceiptState>([
    'accepted',
    'queued',
    'submitting',
    'running',
  ]);
  if (binding.mode === 'bound-v1') {
    if (input.mode === 'queue' || input.mode === 'steer') {
      throw new BridgeError(409, 'Antigravity 固定会话模式不支持排队或立即追加');
    }
    if (observation(binding)?.phase !== 'idle') {
      throw new BridgeError(409, 'Antigravity desktop is not ready for a new message');
    }
    if (
      existingCommands.some((command) => {
        const rec = receipt(binding, command);
        return !rec.completion && activePendingStates.has(rec.state);
      })
    ) {
      throw new BridgeError(409, 'An earlier Antigravity operation is still pending');
    }
  } else {
    if (!sidecarReady(binding)) {
      throw new BridgeError(409, 'Antigravity sidecar is not ready');
    }
    if (action === 'send' && targetConv) {
      if (input.mode === 'steer') {
        if (!isAntigravityHookConfigured(binding)) {
          throw new BridgeError(409, 'Antigravity 官方插队钩子尚未就绪');
        }
        const history = readConversationHistory(binding, targetConv, undefined, 1);
        if (!history.turnInProgress) {
          throw new BridgeError(409, '当前任务已结束，无需立即追加，请直接发送');
        }
        if (
          input.expectedTurnId &&
          history.activeTurnId &&
          history.activeTurnId !== input.expectedTurnId
        ) {
          throw new BridgeError(409, '当前运行任务已变化，请刷新后再试');
        }
      } else if (input.mode === 'queue') {
        if (input.expectedTurnId) {
          const history = readConversationHistory(binding, targetConv, undefined, 1);
          if (
            history.turnInProgress &&
            history.activeTurnId &&
            history.activeTurnId !== input.expectedTurnId
          ) {
            throw new BridgeError(409, '当前运行任务已变化，请刷新后再试');
          }
        }
      } else {
        // Legacy / next-turn mode: retain single in-flight guard for active operations
        // without permanently deadlocking on already-uncertain historical operations.
        if (
          existingCommands.some((command) => {
            const rec = receipt(binding, command);
            return (
              !rec.completion &&
              rec.conversationId === targetConv &&
              activePendingStates.has(rec.state)
            );
          })
        ) {
          throw new BridgeError(
            409,
            'An earlier operation on this Antigravity conversation is pending',
          );
        }
      }
    }
  }

  try {
    mkdirSync(directory + '.intake', { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new BridgeError(409, 'The original Antigravity intake is incomplete');
    throw error;
  }
  makePrivateDirectorySync(directory);
  const maxSeq = existingCommands.reduce(
    (max, cmd) => (typeof cmd.queueSeq === 'number' && cmd.queueSeq > max ? cmd.queueSeq : max),
    0,
  );
  const command: Command = {
    operationId: input.operationId,
    action,
    ...(input.targetKey ? { targetKey: input.targetKey } : {}),
    ...(targetConv ? { conversationId: targetConv } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(input.effort ? { modelGroup: input.model!, effort: input.effort } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.asUser !== undefined ? { asUser: input.asUser } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.expectedTurnId ? { expectedTurnId: input.expectedTurnId } : {}),
    queueSeq: maxSeq + 1,
    ...(input.attachmentIds && input.attachmentIds.length > 0
      ? { attachmentIds: [...input.attachmentIds] }
      : {}),
    ...(input.attachments && input.attachments.length > 0
      ? { attachments: input.attachments }
      : {}),
    ...(input.attachmentBlock ? { attachmentBlock: input.attachmentBlock } : {}),
    text: input.text,
    acceptedAt: new Date().toISOString(),
  };
  putObject(file, command);
  return receipt(binding, command);
}
