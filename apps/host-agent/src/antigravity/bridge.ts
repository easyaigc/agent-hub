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

export const ANTIGRAVITY_CAPABILITY = 'antigravity:desktop:v1';
export const ANTIGRAVITY_V2_CAPABILITY = 'antigravity:desktop:v2';

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const uuid = (value: unknown): value is string =>
  typeof value === 'string' && uuidPattern.test(value);

export interface Binding {
  mode: 'machine-v2' | 'bound-v1';
  conversationId?: string;
  workspace?: string;
  directory: string;
  dataRoot: string;
}

export interface Command {
  operationId: string;
  action?: 'send' | 'create';
  conversationId?: string;
  title?: string;
  model?: string;
  projectId?: string;
  asUser?: boolean;
  text: string;
  acceptedAt: string;
}

export interface Observation {
  phase: 'idle' | 'running' | 'unknown';
  observedAt: number;
}

export interface Completion {
  outcome: 'completed' | 'failed' | 'interrupted';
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
}

export interface ConversationsSnapshot {
  updatedAt: number;
  conversations: AntigravityConversationSummary[];
}

export type ReceiptState =
  'accepted' | 'submitting' | 'running' | 'uncertain' | Completion['outcome'];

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
      (typeof value.dataRoot !== 'string' || !isAbsolute(value.dataRoot)))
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
  return {
    mode,
    ...(value.conversationId ? { conversationId: value.conversationId } : {}),
    ...(value.workspace ? { workspace: resolve(value.workspace) } : {}),
    directory,
    dataRoot: resolve(value.dataRoot ?? join(homedir(), '.gemini', 'antigravity')),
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

export const operationPath = (binding: Binding, id: string) =>
  join(binding.directory, 'operations', id);

export function commands(binding: Binding): Command[] {
  return readdirSync(join(binding.directory, 'operations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && uuid(entry.name))
    .flatMap((entry) => {
      const data = readObject<Command>(join(operationPath(binding, entry.name), 'command.json'));
      if (!data || data.operationId !== entry.name) return [];
      if (binding.mode === 'bound-v1' && data.conversationId !== binding.conversationId) return [];
      return [data];
    })
    .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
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
  const started = readObject<{ at: number }>(join(directory, 'started.json'));
  const result = readObject<{ ok: boolean; conversationId?: string }>(
    join(directory, 'dispatch.json'),
  );
  const resolvedConv = resolvedCommandConversationId(binding, command) ?? result?.conversationId;
  const claim = join(directory, 'claim');
  const claimed = existsSync(claim);
  const observationExpired = claimed && Date.now() - statSync(claim).mtimeMs > 120_000;
  const state: ReceiptState =
    completion?.outcome ??
    (started
      ? 'running'
      : result?.ok === false || observationExpired || (claimed && !sidecarReady(binding))
        ? 'uncertain'
        : claimed
          ? 'submitting'
          : 'accepted');
  return {
    operationId: command.operationId,
    action: command.action ?? (command.conversationId ? 'send' : 'create'),
    ...(resolvedConv ? { conversationId: resolvedConv } : {}),
    acceptedAt: command.acceptedAt,
    state,
    ...(completion ? { completion } : {}),
  };
}

export interface HeartbeatRecord {
  mode?: 'machine-v2' | 'bound-v1';
  conversationId?: string;
  startedAt: number;
  hasConversationService?: boolean;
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
  const live = readHeartbeat(binding);
  const file = join(binding.directory, 'conversations.json');
  const snap = readObject<ConversationsSnapshot>(file);
  if (!snap || !Array.isArray(snap.conversations)) {
    return { updatedAt: 0, conversations: [] };
  }
  if (!live) {
    return { updatedAt: snap.updatedAt ?? 0, conversations: snap.conversations };
  }
  return snap;
}

export function prompt(command: Command) {
  return command.text + '\n\n[Agent Hub operation ' + command.operationId + ']';
}

export interface TranscriptStep {
  type?: string;
  content?: string;
  source?: string;
  status?: string;
}

export function readTranscriptSteps(dataRoot: string, conversationId: string): TranscriptStep[] {
  if (!uuid(conversationId)) return [];
  const logsDir = join(dataRoot, 'brain', conversationId, '.system_generated', 'logs');
  const candidate = ['transcript.jsonl', 'transcript_full.jsonl']
    .map((name) => join(logsDir, name))
    .find((file) => existsSync(file));
  if (!candidate) return [];
  try {
    if (realpathSync(dirname(candidate)) !== realpathSync(logsDir)) return [];
    const st = lstatSync(candidate);
    if (!st.isFile() || st.isSymbolicLink()) return [];
    const fd = openSync(candidate, 'r');
    try {
      const size = st.size;
      const buf = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
      const bytes = readSync(fd, buf, 0, buf.length, size - buf.length);
      const lines = buf.subarray(0, bytes).toString('utf8').split('\n');
      if (size > buf.length) lines.shift();
      return lines.flatMap((line) => {
        try {
          return [JSON.parse(line) as TranscriptStep];
        } catch {
          return [];
        }
      });
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

export function accept(
  binding: Binding,
  input: {
    operationId: string;
    text: string;
    action?: 'send' | 'create';
    conversationId?: string;
    title?: string;
    model?: string;
    projectId?: string;
    asUser?: boolean;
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
      (action === 'send' && previous.conversationId !== targetConv)
    ) {
      throw new BridgeError(409, 'Operation ID already belongs to a different message');
    }
    return receipt(binding, previous);
  }

  if (binding.mode === 'bound-v1') {
    if (observation(binding)?.phase !== 'idle') {
      throw new BridgeError(409, 'Antigravity desktop is not ready for a new message');
    }
    if (commands(binding).some((command) => !receipt(binding, command).completion)) {
      throw new BridgeError(409, 'An earlier Antigravity operation is still pending');
    }
  } else {
    if (!sidecarReady(binding)) {
      throw new BridgeError(409, 'Antigravity sidecar is not ready');
    }
    if (
      action === 'send' &&
      commands(binding).some((command) => {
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

  try {
    mkdirSync(directory + '.intake', { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new BridgeError(409, 'The original Antigravity intake is incomplete');
    throw error;
  }
  makePrivateDirectorySync(directory);
  const command: Command = {
    operationId: input.operationId,
    action,
    ...(targetConv ? { conversationId: targetConv } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.asUser !== undefined ? { asUser: input.asUser } : {}),
    text: input.text,
    acceptedAt: new Date().toISOString(),
  };
  putObject(file, command);
  return receipt(binding, command);
}
