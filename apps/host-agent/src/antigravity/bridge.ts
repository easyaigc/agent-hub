import { randomUUID } from 'node:crypto';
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
  for (const sub of ['thread-creations', 'chat-actions', 'stop-requests']) {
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

export function commands(binding: Binding): Command[] {
  return readdirSync(join(binding.directory, 'operations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && uuid(entry.name))
    .flatMap((entry) => {
      const data = readObject<Command>(join(operationPath(binding, entry.name), 'command.json'));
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
  const candidates = commands(binding)
    .filter((cmd) => {
      if ((cmd.action ?? (cmd.conversationId ? 'send' : 'create')) !== 'send') return false;
      if (cmd.conversationId !== conversationId) return false;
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
  const completion = readObject<Completion>(join(directory, 'completion.json'));
  const cancelled = isCommandCancelled(binding, command.operationId);
  const started = readObject<{ at: number }>(join(directory, 'started.json'));
  const result = readObject<{ ok: boolean; conversationId?: string }>(
    join(directory, 'dispatch.json'),
  );
  const resolvedConv = resolvedCommandConversationId(binding, command) ?? result?.conversationId;
  const claim = join(directory, 'claim');
  const claimed = existsSync(claim);
  const observationExpired =
    claimed && !cancelled && Date.now() - statSync(claim).mtimeMs > 120_000;
  const isQueuedCommand = !claimed && !completion && !cancelled && command.mode === 'queue';
  const state: ReceiptState = cancelled
    ? 'cancelled'
    : (completion?.outcome ??
      (started
        ? 'running'
        : result?.ok === false || observationExpired || (claimed && !sidecarReady(binding))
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
          canExecuteNow: isQueuedCommand && isAntigravityHookConfigured(binding),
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
  handler: 'thread-creations' | 'chat-actions',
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
  type?: string;
  content?: string;
  thinking?: string;
  source?: string;
  status?: string;
  model?: string;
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
    if (
      (step.type === 'USER_INPUT' ||
        step.type === 'SYSTEM_MESSAGE' ||
        step.type === 'PLANNER_RESPONSE') &&
      Array.isArray(step.truncated_fields) &&
      (step.truncated_fields.includes('content') || step.truncated_fields.includes('thinking'))
    ) {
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

function extractPlanSteps(call: TranscriptToolCall): AntigravityPlanStep[] | undefined {
  if (call.name !== 'update_steps') return undefined;
  const rawSteps = call.args?.steps;
  if (!Array.isArray(rawSteps)) return undefined;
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

const operationTagRegex = /\r?\n\r?\n\[Agent Hub operation ([a-f0-9-]{36})\]\s*$/;
const userRequestEnvelopeRegex = /^\s*<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>/;
const stopNoticeMarker = '[Agent Hub] The user explicitly stopped the previous turn.';

function unwrapUserRequestEnvelope(raw: string): string {
  const match = userRequestEnvelopeRegex.exec(raw);
  return match?.[1] !== undefined ? match[1] : raw;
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
    lower.includes('file') ||
    lower.includes('write') ||
    lower.includes('edit') ||
    lower.includes('replace')
  ) {
    return 'fileChange';
  }
  return 'tool';
}

function summarizeToolCall(call: TranscriptToolCall): string {
  const name = typeof call.name === 'string' && call.name.trim() ? call.name.trim() : 'tool';
  const args = call.args && typeof call.args === 'object' ? call.args : undefined;
  if (!args) return `[${name}]`;
  const target =
    (typeof args.TargetFile === 'string' && args.TargetFile) ||
    (typeof args.AbsolutePath === 'string' && args.AbsolutePath) ||
    (typeof args.Path === 'string' && args.Path) ||
    (typeof args.CommandLine === 'string' && args.CommandLine) ||
    (typeof args.Query === 'string' && args.Query) ||
    (typeof args.SearchPath === 'string' && args.SearchPath) ||
    (typeof args.toolSummary === 'string' && args.toolSummary);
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
  const activeOps = commands(binding)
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
  return `${fileSig}|${conv?.runState ?? 'UNKNOWN'}|${conv?.updateTime ?? ''}|${activeOps}|${stopSig}`;
}

function projectTranscriptMessages(
  binding: Binding,
  conversationId: string,
  runState: AntigravityConversationSummary['runState'],
): {
  messages: AntigravityChatMessage[];
  plan: AntigravityPlanStep[];
  activeCommand?: { operationId: string; state: ReceiptState };
  lastTurnBoundaryStepId?: number;
  subagentLinks: Map<string, AntigravitySubagentChildRef[]>;
} {
  const steps = readTranscriptSteps(binding.dataRoot, conversationId);
  const convCommands = commands(binding);
  const commandsByOpId = new Map<string, Command>();
  for (const cmd of convCommands) {
    if (resolvedCommandConversationId(binding, cmd) === conversationId) {
      commandsByOpId.set(cmd.operationId, cmd);
    }
  }
  const messages: AntigravityChatMessage[] = [];
  const seenOpIds = new Set<string>();
  const subagentLinks = new Map<string, AntigravitySubagentChildRef[]>();
  let latestPlan: AntigravityPlanStep[] = [];
  let lastTurnBoundaryStepId: number | undefined;
  let pendingToolMessageIndices: number[] = [];
  let pendingToolCursor = 0;

  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx];
    if (!step) continue;
    const stepId = typeof step.step_index === 'number' ? step.step_index : idx;
    if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
      lastTurnBoundaryStepId = stepId;
      const stripped = stripOperationTag(step.content);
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
        });
      }
      pendingToolMessageIndices = [];
      pendingToolCursor = 0;
      continue;
    }

    if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      lastTurnBoundaryStepId = stepId;
      const stripped = stripOperationTag(step.content);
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
        });
      }
      pendingToolMessageIndices = [];
      pendingToolCursor = 0;
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const isLastStep = idx === steps.length - 1;
      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        messages.push({
          id: `agy-think-${stepId}`,
          role: 'tool',
          kind: 'reasoning',
          text: step.thinking.trim(),
          files: [],
          status: 'completed',
        });
      }
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        pendingToolMessageIndices = [];
        pendingToolCursor = 0;
        calls.forEach((call, callIdx) => {
          const name = typeof call.name === 'string' ? call.name : 'tool';
          const extractedPlan = extractPlanSteps(call);
          if (extractedPlan) {
            latestPlan = extractedPlan;
          }
          if (name === 'invoke_subagent') {
            const args = call.args && typeof call.args === 'object' ? call.args : undefined;
            const roleTitle =
              (typeof args?.Role === 'string' && args.Role.trim()) ||
              (typeof args?.TypeName === 'string' && args.TypeName.trim()) ||
              '子 Agent';
            const promptDetail =
              typeof args?.Prompt === 'string' && args.Prompt.trim()
                ? sanitizeToolDetail(args.Prompt, 600)
                : undefined;
            const msgId = `agy-subagent-${stepId}-${callIdx}`;
            pendingToolMessageIndices.push(messages.length);
            messages.push({
              id: msgId,
              role: 'tool',
              kind: 'subAgent',
              text: roleTitle.slice(0, 120),
              ...(promptDetail ? { detail: promptDetail } : {}),
              files: [],
              status: 'completed',
            });
            return;
          }
          pendingToolMessageIndices.push(messages.length);
          messages.push({
            id: `agy-tool-${stepId}-${callIdx}`,
            role: 'tool',
            kind: toolKindForCall(name),
            text: summarizeToolCall(call),
            files: [],
            status: 'completed',
          });
        });
      } else {
        pendingToolMessageIndices = [];
        pendingToolCursor = 0;
      }
      if (typeof step.content === 'string' && step.content.trim()) {
        const streaming = isLastStep && runState === 'RUN_STATE_RUNNING';
        messages.push({
          id: `agy-msg-${stepId}`,
          role: 'assistant',
          kind: 'agentMessage',
          text: step.content.trim(),
          files: [],
          ...(typeof step.model === 'string' && step.model.trim()
            ? { model: step.model.trim() }
            : {}),
          status: streaming ? 'inProgress' : 'completed',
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
        if (targetMsg) {
          if (step.status === 'ERROR') {
            targetMsg.status = 'failed';
          }
          if (typeof step.content === 'string' && step.content.trim()) {
            const safeDetail = sanitizeToolDetail(step.content, 2000);
            if (targetMsg.kind === 'subAgent') {
              const childIds = extractChildConversationIds(step.content, conversationId);
              if (childIds.length > 0) {
                const refs = subagentLinks.get(targetMsg.id) ?? [];
                for (const cid of childIds) {
                  if (!refs.some((r) => r.id === cid)) {
                    refs.push({
                      id: cid,
                      title: targetMsg.text || '子 Agent',
                      status: targetMsg.status === 'failed' ? 'failed' : 'completed',
                    });
                  }
                }
                subagentLinks.set(targetMsg.id, refs);
              }
              if (safeDetail) {
                targetMsg.detail = targetMsg.detail
                  ? sanitizeToolDetail(`${targetMsg.detail}\n\n${safeDetail}`, 2000)
                  : safeDetail;
              }
            } else if (safeDetail) {
              targetMsg.detail = targetMsg.detail
                ? sanitizeToolDetail(`${targetMsg.detail}\n${safeDetail}`, 2000)
                : safeDetail;
            }
          }
        }
        continue;
      }
      if (step.status === 'ERROR' && typeof step.content === 'string' && step.content.trim()) {
        messages.push({
          id: `agy-err-${stepId}`,
          role: 'tool',
          kind: 'error',
          text: sanitizeToolDetail(step.content, 1200),
          files: [],
          status: 'failed',
        });
      }
    }
  }

  let activeCommand: { operationId: string; state: ReceiptState } | undefined;
  for (const command of convCommands) {
    const rec = receipt(binding, command);
    if (rec.conversationId !== conversationId || rec.completion) continue;
    // Unclaimed queued or cancelled commands stay in runtime.receipts (queued panel),
    // never injected as fake already-sent chat bubbles in messages[].
    if (rec.state === 'queued' || rec.state === 'cancelled') continue;
    if (rec.state === 'accepted' || rec.state === 'submitting' || rec.state === 'running') {
      activeCommand = { operationId: command.operationId, state: rec.state };
    }
    if (!seenOpIds.has(command.operationId)) {
      seenOpIds.add(command.operationId);
      const isSystem = command.asUser === false;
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
      canExecuteNow: hookReady,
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
  const childTranscript = projectTranscriptMessages(binding, selected.id, 'UNKNOWN').messages;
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

export function threadCreations(binding: Binding): AntigravityThreadCreationRequest[] {
  const root = join(binding.directory, 'thread-creations');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && safeOpIdPattern.test(entry.name))
    .flatMap((entry) => {
      const data = readObject<AntigravityThreadCreationRequest>(
        join(root, entry.name, 'request.json'),
      );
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

export function chatActionRecords(binding: Binding): AntigravityChatActionRecord[] {
  const root = join(binding.directory, 'chat-actions');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && safeOpIdPattern.test(entry.name))
    .flatMap((entry) => {
      const data = readObject<AntigravityChatActionRecord>(join(root, entry.name, 'request.json'));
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
      (previous.model ?? undefined) !== (input.model ?? undefined) ||
      (previous.asUser ?? undefined) !== (input.asUser ?? undefined) ||
      (previous.mode ?? undefined) !== (input.mode ?? undefined) ||
      (previous.expectedTurnId ?? undefined) !== (input.expectedTurnId ?? undefined) ||
      !sameStringArray(previous.attachmentIds, input.attachmentIds)
    ) {
      throw new BridgeError(409, 'Operation ID already belongs to a different message');
    }
    return receipt(binding, previous);
  }

  const existingCommands = commands(binding);
  if (binding.mode === 'bound-v1') {
    if (input.mode === 'queue' || input.mode === 'steer') {
      throw new BridgeError(409, 'Antigravity 固定会话模式不支持排队或立即追加');
    }
    if (observation(binding)?.phase !== 'idle') {
      throw new BridgeError(409, 'Antigravity desktop is not ready for a new message');
    }
    if (existingCommands.some((command) => !receipt(binding, command).completion)) {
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
        // Legacy / next-turn mode: retain single in-flight guard for backward compatibility.
        if (
          existingCommands.some((command) => {
            const rec = receipt(binding, command);
            return !rec.completion && rec.conversationId === targetConv;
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
    ...(input.model ? { model: input.model } : {}),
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
