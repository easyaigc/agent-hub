import { withWindowsProcessCreationAsync } from './windows-process.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createJsonLineReader } from './json-lines.js';
import type { DesktopCreationConfiguration } from './desktop-creation-driver.js';
import { assertPrivateFileAsync } from './desktop-platform.js';
import { localMessagePath, messageLinks } from './message-links.js';

// Version-sensitive wire access stays in this package. No history file is edited.
export type WireObject = Record<string, unknown>;
export const object = (value: unknown): WireObject =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as WireObject) : {};
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const string = (value: unknown): string => (typeof value === 'string' ? value : '');

export interface RuntimeOptions {
  executable?: string;
  mode: 'managed-runtime' | 'shared-runtime' | 'desktop-runtime';
  socket?: string;
  sharedWebsocketUrl?: string;
  sharedWebsocketTokenFile?: string;
  windowsSharedServiceConfig?: string;
  desktopVersion?: string;
  desktopCreation?: DesktopCreationConfiguration;
  desktopController?: string;
  desktopPreparedBridge?: string;
  autoConfigureDesktopBridge?: boolean;
  windowsDesktopConfig?: string;
}
export class CodexRejection extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

export class CodexRuntime {
  private child?: ChildProcessWithoutNullStreams;
  private websocket?: WebSocket;
  private counter = 0;
  private disconnected = false;
  private generation = 0;
  private startupTimeout = 30_000;
  private pending = new Map<
    number,
    { resolve: (value: WireObject) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  ready = false;
  version = '';
  onEvent: (method: string, params: WireObject) => void = () => {};
  onRequest: (id: string | number, method: string, params: WireObject) => void = () => {};
  onDisconnect: () => void = () => {};

  constructor(readonly options: RuntimeOptions) {}

  async connect(): Promise<void> {
    if (this.options.mode === 'desktop-runtime') throw new Error('Desktop IPC transport required');
    const generation = ++this.generation;
    this.disconnected = false;
    this.ready = false;
    if (this.options.mode === 'shared-runtime') {
      await this.openSharedWebsocket(generation);
    } else {
      const child = await withWindowsProcessCreationAsync(30000, (remaining) => {
        if (generation !== this.generation) throw new Error('Codex connection retired');
        this.startupTimeout = remaining;
        return spawn(
          this.options.executable ?? 'codex',
          ['app-server', '--stdio', '-c', 'tools.update_plan.enabled=true'],
          {
            windowsHide: true,
            stdio: 'pipe',
          },
        );
      });
      this.child = child;
      // Upstream stderr can contain private data. Do not forward it to remote clients or logs.
      child.stderr.resume();
      child.on('error', () => {
        if (generation === this.generation) this.fail();
      });
      child.on('exit', () => {
        if (generation === this.generation) this.fail();
      });
      child.stdin.on('error', () => {
        if (generation === this.generation) this.fail();
      });
      createJsonLineReader({ input: child.stdout }).on('line', (line) => {
        if (generation !== this.generation) return;
        this.receive(line);
      });
    }
    try {
      const result = await this.call('initialize', {
        clientInfo: { name: 'codex_manage', title: 'Codex Manage', version: '0.2.0' },
        capabilities: { experimentalApi: true },
      });
      if (generation !== this.generation || this.disconnected)
        throw new Error('Codex connection closed during initialization');
      this.version = string(result.userAgent);
      this.write({ method: 'initialized' });
      this.ready = true;
    } catch (error) {
      if (generation === this.generation) this.fail();
      this.child?.kill('SIGTERM');
      this.websocket?.close();
      throw error;
    }
  }

  /** Explicit local shared service; never spawns or replaces an execution service. */
  private async openSharedWebsocket(generation: number): Promise<void> {
    if (!this.options.sharedWebsocketUrl) throw new Error('Shared app-server URL required');
    const url = new URL(this.options.sharedWebsocketUrl);
    if (
      url.protocol !== 'ws:' ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      !url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('Shared app-server requires an explicit local WebSocket endpoint');
    let websocket: WebSocket;
    if (this.options.sharedWebsocketTokenFile) {
      await assertPrivateFileAsync(this.options.sharedWebsocketTokenFile);
      const token = (await readFile(this.options.sharedWebsocketTokenFile, 'utf8')).trim();
      if (generation !== this.generation) throw new Error('Shared socket closed');
      if (!token) throw new Error('Shared app-server bearer token required');
      // Node 24 undici WebSocket supports custom upgrade headers without extra dependencies.
      const WebSocketWithHeaders = WebSocket as unknown as new (
        url: URL,
        init: { headers: Record<string, string> },
      ) => WebSocket;
      websocket = new WebSocketWithHeaders(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } else {
      websocket = new WebSocket(url);
    }
    this.websocket = websocket;
    websocket.addEventListener('message', (event) => {
      if (generation !== this.generation) return;
      // A verified local app-server can return a whole unpaginated thread in
      // one text message. Closing this socket would also retire every other
      // owner and pending command on the shared connection.
      if (typeof event.data !== 'string') {
        this.fail();
        // The WebSocket client API rejects protocol-reserved close codes.
        websocket.close();
        return;
      }
      this.receive(event.data);
    });
    const fail = () => {
      if (generation === this.generation) this.fail();
    };
    websocket.addEventListener('close', fail);
    websocket.addEventListener('error', fail);
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        websocket.removeEventListener('open', opened);
        websocket.removeEventListener('error', unavailable);
        websocket.removeEventListener('close', unavailable);
        if (error) {
          websocket.close();
          reject(error);
        } else resolve();
      };
      const opened = () => finish();
      const unavailable = () => finish(new Error('Shared app-server connection unavailable'));
      const timer = setTimeout(
        () => finish(new Error('Shared app-server connection timed out')),
        this.startupTimeout,
      );
      websocket.addEventListener('open', opened, { once: true });
      websocket.addEventListener('error', unavailable, { once: true });
      websocket.addEventListener('close', unavailable, { once: true });
    });
  }

  private receive(line: string): void {
    try {
      const message = object(JSON.parse(line));
      const method = string(message.method);
      if (method && message.id !== undefined) {
        this.onRequest(message.id as string | number, method, object(message.params));
      } else if (method) {
        this.onEvent(method, object(message.params));
      } else if (typeof message.id === 'number') {
        const call = this.pending.get(message.id);
        if (!call) return;
        clearTimeout(call.timer);
        this.pending.delete(message.id);
        if (message.error) {
          // Errors are surfaced locally with no raw JSON / credentials.
          call.reject(
            new CodexRejection(
              string(object(message.error).message) || 'Codex rejected request',
              Number(object(message.error).code),
            ),
          );
        } else call.resolve(object(message.result));
      }
    } catch {
      // Non-protocol diagnostics must not become user-facing messages.
    }
  }

  private write(message: WireObject): void {
    if (this.options.mode === 'shared-runtime') {
      if (this.websocket?.readyState !== WebSocket.OPEN)
        throw new Error('Shared app-server connection unavailable');
      this.websocket.send(JSON.stringify(message));
      return;
    }
    if (!this.child || this.child.exitCode !== null || this.child.stdin.destroyed)
      throw new Error('Codex connection unavailable');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  async call(
    method: string,
    params: WireObject = {},
    beforeWrite?: () => void,
  ): Promise<WireObject> {
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.pending.delete(id);
          reject(new Error('Codex request outcome uncertain'));
        },
        method === 'initialize' ? this.startupTimeout : 30_000,
      );
      this.pending.set(id, { resolve, reject, timer });
      try {
        beforeWrite?.();
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  respond(id: string | number, result: WireObject): void {
    this.write({ id, result });
  }
  rejectRequest(id: string | number): void {
    this.write({ id, error: { code: -32601, message: 'Unsupported client request' } });
  }

  private fail(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.ready = false;
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error('Codex connection closed; outcome uncertain'));
    }
    this.pending.clear();
    this.onDisconnect();
  }

  close(): void {
    this.generation++;
    this.fail();
    // In shared mode this only closes our proxy, never the shared server.
    this.child?.kill('SIGTERM');
    this.websocket?.close();
  }
}

export interface RenderItem {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  files: string[];
  kind: string;
  status: string;
  detail: string;
  paths: string[];
  runId?: string;
  replyPhase?: 'commentary' | 'final_answer';
  createdAt?: string;
}

export function isoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value;
    return Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return undefined;
}

/** Use terminal turn evidence only. Catalog updates also include edits to the thread. */
export function turnCompletedAt(turn: WireObject | undefined): string | undefined {
  if (turn?.status !== 'completed') return;
  const terminal = isoTimestamp(turn.completedAtMs) ?? isoTimestamp(turn.completedAt);
  if (terminal) return terminal;
  // Canonical desktop snapshots can omit the turn clock but retain the final
  // assistant item's completion. Never take a timestamp from another turn.
  const final = list(turn.items)
    .map(object)
    .findLast((item) => item.type === 'agentMessage');
  if (!final?.id) return;
  return isoTimestamp(object(turn.agentMessageCompletedAtMsById)[string(final.id)]);
}

function itemCreatedAt(item: WireObject, kind: string): string | undefined {
  const candidates =
    kind === 'agentMessage' || kind === 'plan'
      ? [
          item.completedAtMs,
          item.completedAt,
          item.startedAtMs,
          item.startedAt,
          item.createdAtMs,
          item.createdAt,
        ]
      : [
          item.startedAtMs,
          item.startedAt,
          item.completedAtMs,
          item.completedAt,
          item.createdAtMs,
          item.createdAt,
        ];
  for (const candidate of candidates) {
    const iso = isoTimestamp(candidate);
    if (iso) return iso;
  }
  return undefined;
}

export function subagentStatus(value: string): string {
  if (['running', 'active', 'inProgress'].includes(value)) return 'inProgress';
  if (['pendingInit', 'pending'].includes(value)) return 'pending';
  if (['errored', 'failed', 'systemError'].includes(value)) return 'failed';
  if (['interrupted', 'shutdown'].includes(value)) return 'interrupted';
  if (['completed', 'idle'].includes(value)) return 'completed';
  return 'unknown';
}

export function combinedSubagentStatus(statuses: string[]): string {
  return (
    ['inProgress', 'pending', 'failed', 'unknown', 'interrupted', 'completed'].find((value) =>
      statuses.includes(value),
    ) ?? 'unknown'
  );
}

export const SUBAGENT_DETAIL_LIMIT = 200_000;
const subagentDetailOmission = '\n\n[仅显示部分子代理详情，请在电脑查看原文]';

export function subagentDetailPrefix(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  const next = text.charCodeAt(limit);
  const splitsPair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitsPair ? limit - 1 : limit);
}

export function boundedSubagentDetail(
  text: string,
  limit = SUBAGENT_DETAIL_LIMIT,
  omitted = false,
): string {
  if (!omitted && text.length <= limit) return text;
  const notice = subagentDetailOmission.slice(0, limit);
  return subagentDetailPrefix(text, limit - notice.length) + notice;
}

/** A compact identity label, separate from tool verbs and streaming output. */
export function subagentDisplayLabel(child: WireObject = {}, fallbackTitle = ''): string {
  const line = (value: unknown, limit: number) => {
    const first =
      string(value)
        .split(/\r?\n/)
        .find((part) => part.trim()) ?? '';
    const compact = first.replace(/\s+/g, ' ').trim().slice(0, limit);
    return /[\uD800-\uDBFF]$/.test(compact) ? compact.slice(0, -1) : compact;
  };
  const spawned = object(object(object(child.source).subAgent).thread_spawn);
  const name = line(child.agentNickname, 64) || line(spawned.agent_nickname, 64);
  const title =
    line(child.name, 160) ||
    line(child.title, 160) ||
    line(child.preview, 160) ||
    line(fallbackTitle, 160);
  return [...new Set([name, title].filter(Boolean))].join(' · ') || '子 Agent';
}

export function renderItem(value: unknown, detailLimit = 200_000): RenderItem {
  const item = object(value);
  const kind = string(item.type);
  const content = list(item.content).map(object);
  const changes = list(item.changes).map(object);
  let text = string(item.text);
  let detail = '';
  if (kind === 'userMessage')
    text = content
      .map((entry) => string(entry.text))
      .filter(Boolean)
      .join('\n');
  if (kind === 'collabAgentToolCall' || kind === 'subAgent') {
    text =
      kind === 'subAgent'
        ? text || '子 Agent'
        : subagentDisplayLabel(
            {},
            ['spawn', 'spawnAgent'].includes(string(item.tool)) ? string(item.prompt) : '',
          );
    detail =
      string(item.detail) ||
      [string(item.prompt), JSON.stringify(item.agentsStates ?? {})].filter(Boolean).join('\n\n');
  } else if (kind === 'commandExecution') {
    text = string(item.command);
    detail = string(item.aggregatedOutput);
    if (item.exitCode !== null && item.exitCode !== undefined) detail += `\nExit ${item.exitCode}`;
  } else if (kind === 'fileChange') {
    text = changes.map((change) => string(change.path)).join('\n');
    detail = changes.map((change) => string(change.diff)).join('\n');
  } else if (kind === 'reasoning') {
    text = list(item.summary).map(string).join('\n');
  } else if (kind === 'contextCompaction') {
    text = '压缩上下文';
  } else if (kind === 'mcpToolCall' || kind === 'dynamicToolCall') {
    text = [string(item.server), string(item.tool)].filter(Boolean).join(' · ');
    const result = object(item.result);
    detail = list(result.content)
      .map((entry) => string(object(entry).text))
      .join('\n');
    if (!detail && item.contentItems)
      detail = list(item.contentItems)
        .map((v) => string(object(v).text))
        .join('\n');
    if (item.error) detail = string(object(item.error).message);
  } else if (kind === 'webSearch') text = string(item.query);
  else if (kind === 'imageView' || kind === 'imageGeneration') text = '图像';
  else if (kind === 'functionCallOutput') {
    text = string(item.name);
    detail =
      typeof item.output === 'string'
        ? item.output
        : list(item.output)
            .map((v) => string(object(v).text))
            .join('\n');
  } else if (!text && !['agentMessage', 'userMessage', 'plan', 'reasoning'].includes(kind))
    text = kind;
  const paths = [
    ...content.map((entry) => string(entry.path)),
    ...changes.map((entry) => string(entry.path)),
    string(item.path),
    string(item.savedPath),
  ].filter(Boolean);
  // Register only local links actually returned in this thread. The host enforces root / size checks.
  for (const link of messageLinks(text)) {
    const path = localMessagePath(link.reference);
    if (path) paths.push(path);
  }
  const createdAt = itemCreatedAt(item, kind);
  return {
    id: string(item.id),
    role:
      kind === 'userMessage'
        ? 'user'
        : ['agentMessage', 'plan'].includes(kind)
          ? 'assistant'
          : 'tool',
    text,
    files: [],
    kind: kind === 'collabAgentToolCall' ? 'subAgent' : kind,
    status:
      kind === 'collabAgentToolCall'
        ? combinedSubagentStatus(
            Object.values(object(item.agentsStates)).map((value) =>
              subagentStatus(string(object(value).status)),
            ),
          )
        : string(item.status) ||
          (kind === 'contextCompaction' && item.completed === false ? 'inProgress' : 'completed'),
    detail:
      kind === 'collabAgentToolCall' || kind === 'subAgent'
        ? boundedSubagentDetail(detail, detailLimit)
        : detail.slice(-detailLimit),
    paths,
    ...(string(item.runId) ? { runId: string(item.runId) } : {}),
    ...(['commentary', 'final_answer'].includes(string(item.phase))
      ? { replyPhase: item.phase as 'commentary' | 'final_answer' }
      : {}),
    ...(createdAt ? { createdAt } : {}),
  };
}
