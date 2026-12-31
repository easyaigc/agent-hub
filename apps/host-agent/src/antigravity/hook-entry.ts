import {
  lstatSync,
  openSync,
  readSync,
  closeSync,
  readFileSync,
  realpathSync,
  existsSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { requestFailure } from './failure-observer.js';
import {
  claimNextHookInjection,
  clearStopRequest,
  commands,
  consumeStopRequest,
  localBinding,
  latestFailureAnchor,
  type TranscriptStep,
  operationPath,
  prompt,
  putObject,
  receipt,
  resolvedCommandConversationId,
  uuid,
  type Completion,
} from './bridge.js';

function readSteps(path: string, expectedDirectory: string): TranscriptStep[] {
  if (
    !['transcript.jsonl', 'transcript_full.jsonl'].some(
      (name) => resolve(path) === join(expectedDirectory, name),
    ) ||
    realpathSync(dirname(path)) !== realpathSync(expectedDirectory) ||
    !lstatSync(path).isFile()
  )
    return [];
  const descriptor = openSync(path, 'r');
  try {
    const size = lstatSync(path).size;
    const data = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
    const bytes = readSync(descriptor, data, 0, data.length, size - data.length);
    const lines = data.subarray(0, bytes).toString('utf8').split('\n');
    if (size > data.length) lines.shift();
    return lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as TranscriptStep];
      } catch {
        return [];
      }
    });
  } finally {
    closeSync(descriptor);
  }
}
function canonical(path: string) {
  const value = resolve(path);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}
const stopReasons = new Set([
  'USER_CANCELED',
  'TERMINAL_CUSTOM_HOOK',
  'ERROR',
  'NO_TOOL_CALL',
  'TERMINAL_STEP_TYPE',
]);
const input = JSON.parse(readFileSync(0, 'utf8')) as {
  conversationId?: string;
  workspacePaths?: string[];
  cwd?: string;
  transcriptPath?: string;
  hookEventName?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  fullyIdle?: boolean;
  terminationReason?: string;
};

let outputPayload: Record<string, unknown> =
  input.hookEventName === 'Stop' ? { decision: 'stop' } : {};

if (
  process.argv[2] &&
  ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'].includes(input.hookEventName ?? '')
) {
  try {
    const binding = localBinding(process.argv[2]);
    const now = Date.now();
    const isStop = input.hookEventName === 'Stop';
    const isPreInvocation = input.hookEventName === 'PreInvocation';
    const isPostInvocation = input.hookEventName === 'PostInvocation';

    if (binding.mode === 'machine-v2' && uuid(input.conversationId)) {
      const convId = input.conversationId;
      if (isPreInvocation || isPostInvocation) {
        const stopReq = consumeStopRequest(binding, convId);
        if (stopReq) {
          outputPayload = {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage:
                    '[Agent Hub] The user explicitly stopped the previous turn. Do not continue or complete the stopped request unless the user asks again.',
                },
              },
              { errorMessage: { userMessage: '已从手机端请求停止当前任务' } },
            ],
            terminationBehavior: 'terminate',
          };
        } else if (isPreInvocation) {
          const injected = claimNextHookInjection(binding, convId);
          if (injected) {
            outputPayload = {
              injectSteps: [{ userMessage: prompt(injected) }],
            };
          }
        }
      } else if (isStop) {
        clearStopRequest(binding, convId);
        if (
          input.fullyIdle === true &&
          input.terminationReason &&
          stopReasons.has(input.terminationReason)
        ) {
          const interrupted =
            input.terminationReason === 'TERMINAL_CUSTOM_HOOK' ||
            input.terminationReason === 'USER_CANCELED';
          const failed = input.terminationReason === 'ERROR';
          if (interrupted || failed) {
            const activeClaimed = commands(binding, { activeOnly: true }).filter((cmd) => {
              const dir = operationPath(binding, cmd.operationId);
              if (!existsSync(join(dir, 'claim')) || existsSync(join(dir, 'completion.json'))) {
                return false;
              }
              return resolvedCommandConversationId(binding, cmd) === convId;
            });
            for (const cmd of activeClaimed) {
              const dir = operationPath(binding, cmd.operationId);
              if (!existsSync(join(dir, 'completion.json'))) {
                putObject(join(dir, 'completion.json'), {
                  outcome: interrupted ? 'interrupted' : 'failed',
                  reply: '',
                  finishedAt: new Date(now).toISOString(),
                });
              }
            }
          }
        }
      }
    } else {
      const directories = [
        ...(Array.isArray(input.workspacePaths) ? input.workspacePaths : []),
        input.cwd,
      ];
      if (
        binding.conversationId &&
        binding.workspace &&
        input.conversationId === binding.conversationId &&
        directories.some(
          (path) => typeof path === 'string' && canonical(path) === canonical(binding.workspace!),
        )
      ) {
        const observationPath = join(binding.directory, 'observation.json');
        putObject(observationPath, {
          phase: isStop ? (input.fullyIdle ? 'idle' : 'unknown') : 'running',
          observedAt: now,
        });
        const active = commands(binding, { activeOnly: true }).find(
          (command) => !receipt(binding, command).completion,
        );
        if (active && active.conversationId && input.transcriptPath) {
          const steps = readSteps(
            input.transcriptPath,
            join(binding.dataRoot, 'brain', active.conversationId, '.system_generated', 'logs'),
          );
          const boundary = steps.findLastIndex(
            (step) => step.type === 'SYSTEM_MESSAGE' || step.type === 'USER_INPUT',
          );
          const message = steps[boundary];
          if (
            message?.type === 'SYSTEM_MESSAGE' &&
            message.source === 'SYSTEM' &&
            message.content?.includes(prompt(active))
          ) {
            const operation = operationPath(binding, active.operationId);
            putObject(join(operation, 'started.json'), { at: now });
            if (
              isStop &&
              input.fullyIdle === true &&
              input.terminationReason &&
              stopReasons.has(input.terminationReason)
            ) {
              const result = steps
                .slice(boundary + 1)
                .findLast(
                  (step) =>
                    step.type === 'PLANNER_RESPONSE' &&
                    step.source === 'MODEL' &&
                    step.status === 'DONE',
                );
              const outcome: Completion['outcome'] =
                input.terminationReason === 'ERROR'
                  ? 'failed'
                  : input.terminationReason === 'USER_CANCELED' ||
                      input.terminationReason === 'TERMINAL_CUSTOM_HOOK'
                    ? 'interrupted'
                    : 'completed';
              const reply =
                typeof result?.content === 'string' ? result.content.slice(0, 100_000) : '';
              if (outcome !== 'completed' || reply) {
                putObject(join(operation, 'completion.json'), {
                  outcome,
                  reply,
                  finishedAt: new Date(now).toISOString(),
                });
              }
            }
          }
        }
      }
    }
    if (
      isStop &&
      input.fullyIdle === true &&
      input.terminationReason === 'ERROR' &&
      uuid(input.conversationId) &&
      input.transcriptPath &&
      (binding.mode === 'machine-v2' || input.conversationId === binding.conversationId)
    ) {
      const logs = join(
        binding.dataRoot,
        'brain',
        input.conversationId,
        '.system_generated',
        'logs',
      );
      const anchor = latestFailureAnchor(
        input.conversationId,
        readSteps(input.transcriptPath, logs),
      );
      if (anchor) requestFailure(binding, anchor);
    }
  } catch {
    // Integration failures must not block or change the original desktop task.
  }
}
process.stdout.write(JSON.stringify(outputPayload));
