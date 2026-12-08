import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  commands,
  localBinding,
  observation,
  operationPath,
  prompt,
  putObject,
  readObject,
  readTranscriptSteps,
  receipt,
  resolvedCommandConversationId,
  uuid,
  type AntigravityConversationSummary,
} from './bridge.js';

const config = process.argv[2];
if (
  !config ||
  (!process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR && !process.env.ANTIGRAVITY_LS_ADDRESS)
) {
  throw new Error('Start this worker from the Antigravity desktop as a sidecar');
}
const binding = localBinding(config);
const run = promisify(execFile);

const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
const hasConversationService = Boolean(lsAddress && csrfToken);

// On Windows the official bat only forwards argv to language_server.exe agentapi.
// Validate that layout and invoke argv directly so shell syntax in a message is data.
function launcher() {
  if (process.platform !== 'win32') {
    const localBin = join(binding.dataRoot, 'bin', 'agentapi');
    return { file: existsSync(localBin) ? localBin : 'agentapi', args: [] };
  }
  const path = join(binding.dataRoot, 'bin', 'agentapi.bat');
  const match = /^@echo off\r?\n"([^"\r\n]+[\\/]language_server\.exe)" agentapi %\*\s*$/i.exec(
    readFileSync(path, 'utf8'),
  );
  if (!match?.[1] || !isAbsolute(match[1])) throw new Error('Unrecognized Antigravity launcher');
  return { file: match[1], args: ['agentapi'] };
}
const api = launcher();
const startedAt = Date.now();

async function callConversationService<T>(
  method: string,
  payload: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<T | undefined> {
  if (!lsAddress || !csrfToken) return undefined;
  const parsed = new URL(`http://${lsAddress}/product.v1.ConversationService/${method}`);
  const body = JSON.stringify(payload);
  return await new Promise<T | undefined>((resolveReq) => {
    const req = httpRequest(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= 2 * 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          if ((res.statusCode ?? 0) !== 200) {
            resolveReq(undefined);
            return;
          }
          try {
            resolveReq(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
          } catch {
            resolveReq(undefined);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolveReq(undefined);
    });
    req.on('error', () => resolveReq(undefined));
    req.write(body);
    req.end();
  });
}

interface RawConversation {
  id?: string;
  metadata?: { createTime?: string; projectId?: string };
  annotations?: { title?: string; archived?: boolean };
  state?: { summary?: string; runState?: string; updateTime?: string };
}

function toSummary(raw: RawConversation): AntigravityConversationSummary | null {
  if (!raw.id || !uuid(raw.id)) return null;
  const rs = raw.state?.runState;
  const runState: AntigravityConversationSummary['runState'] =
    rs === 'RUN_STATE_IDLE' || rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_CANCELLING'
      ? rs
      : 'UNKNOWN';
  return {
    id: raw.id,
    ...(raw.annotations?.title ? { title: raw.annotations.title } : {}),
    ...(raw.state?.summary ? { summary: raw.state.summary.slice(0, 240) } : {}),
    ...(raw.metadata?.projectId ? { projectId: raw.metadata.projectId } : {}),
    runState,
    ...(raw.state?.updateTime ? { updateTime: raw.state.updateTime } : {}),
    ...(raw.metadata?.createTime ? { createTime: raw.metadata.createTime } : {}),
    ...(raw.annotations?.archived === true ? { archived: true } : {}),
  };
}

const heartbeat = () =>
  putObject(join(binding.directory, 'heartbeat.json'), {
    mode: binding.mode,
    ...(binding.conversationId ? { conversationId: binding.conversationId } : {}),
    startedAt,
    hasConversationService,
  });

let syncingConversations = false;
async function syncConversations() {
  if (!hasConversationService || syncingConversations) return;
  syncingConversations = true;
  try {
    const res = await callConversationService<{ conversations?: RawConversation[] }>(
      'ListConversations',
      { pageSize: 50, includeArchived: false },
    );
    if (!res || !Array.isArray(res.conversations)) return;
    const conversations = res.conversations
      .map(toSummary)
      .filter((c): c is AntigravityConversationSummary => c !== null);
    putObject(join(binding.directory, 'conversations.json'), {
      updatedAt: Date.now(),
      conversations,
    });
  } finally {
    syncingConversations = false;
  }
}

let busy = false;
async function dispatch() {
  if (busy) return;
  busy = true;
  try {
    const pending = commands(binding).find((command) => {
      const rec = receipt(binding, command);
      return !rec.completion && rec.state === 'accepted';
    });
    if (!pending) return;

    const action = pending.action ?? (pending.conversationId ? 'send' : 'create');
    if (binding.mode === 'bound-v1') {
      let readyToSend = observation(binding)?.phase === 'idle';
      if (!readyToSend && hasConversationService && pending.conversationId) {
        const conv = await callConversationService<RawConversation>('GetConversation', {
          conversationId: pending.conversationId,
        });
        readyToSend = conv?.state?.runState === 'RUN_STATE_IDLE';
      }
      if (!readyToSend) return;
    } else if (action === 'send' && hasConversationService && pending.conversationId) {
      const conv = await callConversationService<RawConversation>('GetConversation', {
        conversationId: pending.conversationId,
      });
      if (conv?.state?.runState === 'RUN_STATE_RUNNING') return;
    }

    const directory = operationPath(binding, pending.operationId);
    // mkdir is the durable one-way fence. A process death after claim never enables replay.
    mkdirSync(join(directory, 'claim'), { mode: 0o700 });
    let ok = false;
    let createdConversationId: string | undefined;

    try {
      if (action === 'create') {
        if (hasConversationService) {
          const created = await callConversationService<{ conversation?: RawConversation }>(
            'CreateConversation',
            {
              ...(pending.title ? { title: pending.title } : {}),
              ...(pending.model ? { model: pending.model } : {}),
              ...(pending.projectId ? { projectId: pending.projectId } : {}),
              prompt: [{ text: prompt(pending) }],
            },
            20_000,
          );
          if (created?.conversation?.id && uuid(created.conversation.id)) {
            createdConversationId = created.conversation.id;
            putObject(join(directory, 'created.json'), { conversationId: createdConversationId });
            ok = true;
          }
        }
        if (!ok) {
          const args = [...api.args, 'new-conversation'];
          if (pending.model) args.push(`--model=${pending.model}`);
          if (pending.title) args.push(`--title=${pending.title}`);
          args.push(prompt(pending));
          const { stdout } = await run(api.file, args, {
            windowsHide: true,
            timeout: 20_000,
            maxBuffer: 128 * 1024,
          });
          const match = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.exec(stdout);
          if (match?.[0]) {
            createdConversationId = match[0].toLowerCase();
            putObject(join(directory, 'created.json'), { conversationId: createdConversationId });
          }
          ok = true;
        }
      } else {
        const targetConv = pending.conversationId!;
        const args = [...api.args, 'send-message'];
        if (pending.title) args.push(`--title=${pending.title}`);
        if (pending.asUser) {
          args.push('--as-user');
          if (pending.model) args.push(`--model=${pending.model}`);
        }
        args.push(targetConv, prompt(pending));
        await run(api.file, args, {
          windowsHide: true,
          timeout: 20_000,
          maxBuffer: 128 * 1024,
        });
        ok = true;
      }
    } catch {
      // The command can fail after submission. Reconciler / Hooks can still recover this receipt.
    }
    putObject(join(directory, 'dispatch.json'), {
      ok,
      ...(createdConversationId ? { conversationId: createdConversationId } : {}),
    });
    if (ok) void syncConversations();
  } finally {
    busy = false;
  }
}

let reconciling = false;
async function reconcileActiveOperations() {
  if (!hasConversationService || reconciling) return;
  reconciling = true;
  try {
    for (const command of commands(binding)) {
      const directory = operationPath(binding, command.operationId);
      if (existsSync(join(directory, 'completion.json'))) continue;
      if (!existsSync(join(directory, 'claim'))) continue;
      const convId = resolvedCommandConversationId(binding, command);
      if (!convId) continue;

      const steps = readTranscriptSteps(binding.dataRoot, convId);
      const marker = `[Agent Hub operation ${command.operationId}]`;
      const boundary = steps.findLastIndex(
        (step) =>
          (step.type === 'SYSTEM_MESSAGE' || step.type === 'USER_INPUT') &&
          typeof step.content === 'string' &&
          step.content.includes(marker),
      );
      if (boundary < 0) continue;

      const startedFile = join(directory, 'started.json');
      if (!existsSync(startedFile)) {
        putObject(startedFile, { at: Date.now() });
      }
      const conv = await callConversationService<RawConversation>('GetConversation', {
        conversationId: convId,
      });
      if (conv?.state?.runState !== 'RUN_STATE_IDLE') continue;

      const result = steps
        .slice(boundary + 1)
        .findLast(
          (step) =>
            step.type === 'PLANNER_RESPONSE' &&
            step.source === 'MODEL' &&
            step.status === 'DONE' &&
            typeof step.content === 'string',
        );
      const reply = typeof result?.content === 'string' ? result.content.slice(0, 100_000) : '';
      if (reply && !readObject(join(directory, 'completion.json'))) {
        putObject(join(directory, 'completion.json'), {
          outcome: 'completed',
          reply,
          finishedAt: new Date().toISOString(),
        });
      }
    }
  } finally {
    reconciling = false;
  }
}

heartbeat();
void syncConversations();
setInterval(heartbeat, 2000);
setInterval(() => void syncConversations().catch(() => {}), 2500);
setInterval(() => void dispatch().catch(() => {}), 350);
setInterval(() => void reconcileActiveOperations().catch(() => {}), 1000);
