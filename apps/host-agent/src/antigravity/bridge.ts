import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  assertPrivateFile,
  makePrivateDirectorySync,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
} from '@codex-manage/codex-adapter';

export const ANTIGRAVITY_CAPABILITY = 'antigravity:desktop:v1';
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const uuid = (value: unknown): value is string =>
  typeof value === 'string' && uuidPattern.test(value);

export interface Binding {
  conversationId: string;
  workspace: string;
  directory: string;
  dataRoot: string;
}
export interface Command {
  operationId: string;
  conversationId: string;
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
  if (!entry.isFile() || entry.size > 1024 * 1024)
    throw new Error('Invalid Antigravity bridge record');
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** State is created by the local account, exclusively for an opted-in bridge. */
export function localBinding(configPath: string): Binding {
  assertPrivateFile(configPath);
  const value = readObject<Partial<Binding>>(configPath);
  if (
    !value ||
    !uuid(value.conversationId) ||
    typeof value.workspace !== 'string' ||
    !isAbsolute(value.workspace) ||
    typeof value.directory !== 'string' ||
    !isAbsolute(value.directory) ||
    (value.dataRoot !== undefined &&
      (typeof value.dataRoot !== 'string' || !isAbsolute(value.dataRoot)))
  ) {
    throw new Error('Invalid Antigravity desktop binding');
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
    conversationId: value.conversationId,
    workspace: resolve(value.workspace),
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
      return data?.operationId === entry.name && data.conversationId === binding.conversationId
        ? [data]
        : [];
    })
    .sort((a, b) => a.acceptedAt.localeCompare(b.acceptedAt));
}

export function receipt(binding: Binding, command: Command) {
  const directory = operationPath(binding, command.operationId);
  const completion = readObject<Completion>(join(directory, 'completion.json'));
  const started = readObject<{ at: number }>(join(directory, 'started.json'));
  const result = readObject<{ ok: boolean }>(join(directory, 'dispatch.json'));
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
    conversationId: command.conversationId,
    acceptedAt: command.acceptedAt,
    state,
    ...(completion ? { completion } : {}),
  };
}

function heartbeat(binding: Binding) {
  const file = join(binding.directory, 'heartbeat.json');
  if (!existsSync(file) || Date.now() - statSync(file).mtimeMs > 10_000) return undefined;
  const record = readObject<{ conversationId: string; startedAt: number }>(file);
  return record?.conversationId === binding.conversationId && Number.isFinite(record.startedAt)
    ? record
    : undefined;
}
export const sidecarReady = (binding: Binding) => heartbeat(binding) !== undefined;
export function observation(binding: Binding) {
  const live = heartbeat(binding);
  const last = readObject<Observation>(join(binding.directory, 'observation.json'));
  return live && last && last.observedAt >= live.startedAt ? last : undefined;
}

export function prompt(command: Command) {
  return command.text + '\n\n[Agent Hub operation ' + command.operationId + ']';
}

export function accept(binding: Binding, input: { operationId: string; text: string }) {
  const directory = operationPath(binding, input.operationId);
  const file = join(directory, 'command.json');
  const previous = readObject<Command>(file);
  if (previous) {
    if (previous.text !== input.text || previous.conversationId !== binding.conversationId)
      throw new BridgeError(409, 'Operation ID already belongs to a different message');
    return receipt(binding, previous);
  }
  if (observation(binding)?.phase !== 'idle') {
    throw new BridgeError(409, 'Antigravity desktop is not ready for a new message');
  }
  if (commands(binding).some((command) => !receipt(binding, command).completion)) {
    throw new BridgeError(409, 'An earlier Antigravity operation is still pending');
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
    ...input,
    conversationId: binding.conversationId,
    acceptedAt: new Date().toISOString(),
  };
  putObject(file, command);
  return receipt(binding, command);
}
