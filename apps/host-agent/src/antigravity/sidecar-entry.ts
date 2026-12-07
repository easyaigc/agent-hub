import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  commands,
  localBinding,
  observation,
  operationPath,
  prompt,
  putObject,
  receipt,
} from './bridge.js';

const config = process.argv[2];
if (!config || !process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
  throw new Error('Start this worker from the Antigravity desktop as a sidecar');
}
const binding = localBinding(config);
const run = promisify(execFile);

// On Windows the official bat only forwards argv to language_server.exe agentapi.
// Validate that layout and invoke argv directly so shell syntax in a message is data.
function launcher() {
  if (process.platform !== 'win32') return { file: 'agentapi', args: [] };
  const path = join(binding.dataRoot, 'bin', 'agentapi.bat');
  const match = /^@echo off\r?\n"([^"\r\n]+[\\/]language_server\.exe)" agentapi %\*\s*$/i.exec(
    readFileSync(path, 'utf8'),
  );
  if (!match?.[1] || !isAbsolute(match[1])) throw new Error('Unrecognized Antigravity launcher');
  return { file: match[1], args: ['agentapi'] };
}
const api = launcher();
const startedAt = Date.now();
const heartbeat = () =>
  putObject(join(binding.directory, 'heartbeat.json'), {
    conversationId: binding.conversationId,
    startedAt,
  });

let busy = false;
async function dispatch() {
  if (busy) return;
  busy = true;
  try {
    if (observation(binding)?.phase !== 'idle') return;
    const pending = commands(binding).find((command) => !receipt(binding, command).completion);
    if (!pending || receipt(binding, pending).state !== 'accepted') return;
    const directory = operationPath(binding, pending.operationId);
    // mkdir is the durable one-way fence. A process death after claim never enables replay.
    mkdirSync(join(directory, 'claim'), { mode: 0o700 });
    let ok = false;
    try {
      await run(api.file, [...api.args, 'send-message', binding.conversationId, prompt(pending)], {
        windowsHide: true,
        timeout: 20_000,
        maxBuffer: 128 * 1024,
      });
      ok = true;
    } catch {
      // The command can fail after submission. Hooks can still reconcile this receipt.
    }
    putObject(join(directory, 'dispatch.json'), { ok });
  } finally {
    busy = false;
  }
}
heartbeat();
setInterval(heartbeat, 2000);
setInterval(() => void dispatch().catch(() => {}), 350);
