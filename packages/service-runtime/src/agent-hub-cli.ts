import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  parseIntervalStringToMinutes,
  parseNetworkMode,
  type CreateEventSubscriptionInput,
  type CreateScheduledTaskInput,
  type EventDeliveryMode,
  type HubEventAgent,
  type ReportScheduledTaskRunInput,
  type ScheduledTaskAgent,
  type ScheduledTaskBusyPolicy,
  type ScheduledTaskCompletionMode,
  type ScheduledTaskMissedPolicy,
  type ScheduledTaskSessionMode,
  type SteerUnavailablePolicy,
  type UpdateEventSubscriptionInput,
  type UpdateScheduledTaskInput,
} from '@codex-manage/protocol';
import { inspectHostInstallationAsync, resolveDefaultHostStateDir } from './host-lifecycle.js';
import { HostLocalAdminClient } from './host-local-admin-client.js';
import { SharedNetworkConfigStore, summarizeNetworkConfig } from './network-config.js';
import { resolveEffectiveModelAndEffort, UserSettingsStore } from './user-settings.js';
import { UnifiedPeerRegistry } from './peer-registry.js';
import { discoverRelayRoomPeers } from './relay-client.js';
import {
  answerEasyWorkQuestion,
  createEasyWorkThread,
  fetchEasyWorkApprovals,
  fetchEasyWorkHistory,
  fetchEasyWorkModels,
  fetchEasyWorkQueue,
  fetchEasyWorkReceipt,
  fetchEasyWorkWorkspace,
  pairEasyWorkLanHost,
  probeEasyWorkPeer,
  respondEasyWorkApproval,
  sendEasyWorkMessage,
  setEasyWorkThreadArchived,
  stopEasyWorkTurn,
} from './easywork-client.js';
import {
  fitItemsWithinByteBudget,
  type ConversationListFilterOptions,
} from './conversation-filter.js';
import {
  actionError,
  type AnswerInput,
  type ConversationAttention,
} from './conversation-attention.js';
import { respondDesktopRequest, type ResponseOptions } from './conversation-response.js';
import { auditPeerHost } from './peer-audit.js';
import { extractToolsInvocation, runToolsCli } from './tools-registry.js';
import {
  cancelPeerAntigravityQueuedMessage,
  createPeerCodexThread,
  createPeerEventSubscription,
  createPeerScheduledTask,
  deletePeerEventSubscription,
  deletePeerScheduledTask,
  executePeerAntigravityQueuedMessage,
  executePeerCodexQueuedMessage,
  fetchPeerAntigravityHistory,
  fetchPeerAntigravityModels,
  fetchPeerAntigravityQueue,
  fetchPeerAntigravityStatus,
  fetchPeerAttentionSnapshot,
  fetchPeerCodexCreationStatus,
  fetchPeerCodexHistory,
  fetchPeerCodexModels,
  fetchPeerCodexQueue,
  fetchPeerCodexReceipt,
  fetchPeerCodexWorkspace,
  fetchPeerEventDeliveries,
  fetchPeerEventRoutingTargets,
  fetchPeerEventSubscriptions,
  fetchPeerScheduledTaskCalendar,
  fetchPeerScheduledTaskRuns,
  fetchPeerScheduledTasks,
  getPeerEventSubscription,
  getPeerScheduledTask,
  listPeerAntigravityConversations,
  probeUnifiedPeer,
  reportPeerScheduledTaskRun,
  runPeerScheduledTask,
  sendPeerAntigravityMessage,
  sendPeerCodexMessage,
  setPeerAntigravityConversationArchived,
  setPeerCodexThreadArchived,
  setPeerEventSubscriptionEnabled,
  setPeerScheduledTaskEnabled,
  stopPeerAntigravityTurn,
  testPeerEventSubscription,
  transferPeerFile,
  updatePeerEventSubscription,
  updatePeerScheduledTask,
  type PeerStructuredError,
} from './peer-transport.js';

export const AGENT_HUB_CLI_VERSION = '0.6.0';
const MAX_CLI_OUTPUT_BYTES = 16 * 1024;

function extractConversationListOptions(
  values: Record<string, string | boolean | undefined>,
): ConversationListFilterOptions {
  const limitRaw = typeof values.limit === 'string' ? Number(values.limit) : undefined;
  const offsetRaw = typeof values.offset === 'string' ? Number(values.offset) : undefined;
  if (limitRaw !== undefined && (!Number.isFinite(limitRaw) || limitRaw < 1)) {
    throw Object.assign(new Error('Invalid --limit: expected a positive integer'), {
      code: 'INVALID_ARGUMENT',
    });
  }
  if (offsetRaw !== undefined && (!Number.isFinite(offsetRaw) || offsetRaw < 0)) {
    throw Object.assign(new Error('Invalid --offset: expected a non-negative integer'), {
      code: 'INVALID_ARGUMENT',
    });
  }
  return {
    ...(limitRaw !== undefined ? { limit: limitRaw } : {}),
    ...(offsetRaw !== undefined ? { offset: offsetRaw } : {}),
    ...(typeof values.archived === 'string' ? { archived: values.archived } : {}),
    ...(typeof values.pinned === 'string' ? { pinned: values.pinned } : {}),
    ...(typeof values.within === 'string' ? { within: values.within } : {}),
    ...(typeof values.since === 'string' ? { since: values.since } : {}),
    ...(typeof values.until === 'string' ? { until: values.until } : {}),
    ...(typeof values['time-field'] === 'string' ? { timeField: values['time-field'] } : {}),
    ...(typeof values.sort === 'string' ? { sort: values.sort } : {}),
    ...(typeof values['project-id'] === 'string' ? { projectId: values['project-id'] } : {}),
    ...(typeof values.state === 'string' ? { state: values.state } : {}),
    ...(typeof values.query === 'string' ? { query: values.query } : {}),
    ...(values['threads-only'] === true ? { threadsOnly: true } : {}),
    ...(values['include-projects'] === true ? { includeProjects: true } : {}),
  };
}

function boundAntigravityOperationForCli(
  record: Record<string, unknown>,
  maxReplyChars: number,
  maxTextChars: number,
): Record<string, unknown> {
  let out: Record<string, unknown> = record;
  if (typeof out.text === 'string' && out.text.length > maxTextChars) {
    out = {
      ...out,
      text: out.text.slice(0, maxTextChars),
      textTruncated: true,
      textTotalChars: out.text.length,
    };
  }
  const completion = out.completion;
  if (completion && typeof completion === 'object' && !Array.isArray(completion)) {
    const comp = completion as Record<string, unknown>;
    if (typeof comp.reply === 'string' && comp.reply.length > maxReplyChars) {
      out = {
        ...out,
        completion: {
          ...comp,
          reply: comp.reply.slice(0, maxReplyChars),
          replyTruncated: true,
          replyTotalChars: comp.reply.length,
        },
      };
    }
  }
  return out;
}

const ANTIGRAVITY_DELIVERED_STATES = new Set([
  'accepted',
  'queued',
  'submitting',
  'running',
  'completed',
]);

function evaluateAntigravityDelivery(receipt: Record<string, unknown>): {
  deliveryConfirmed: boolean;
  exitCode: number;
  error?: string;
} {
  const state = typeof receipt.state === 'string' ? receipt.state : '';
  if (ANTIGRAVITY_DELIVERED_STATES.has(state)) {
    return { deliveryConfirmed: true, exitCode: 0 };
  }
  if (state === 'failed' || state === 'cancelled') {
    return { deliveryConfirmed: false, exitCode: 1, error: 'ANTIGRAVITY_DELIVERY_FAILED' };
  }
  return { deliveryConfirmed: false, exitCode: 2, error: 'ANTIGRAVITY_OUTCOME_UNKNOWN' };
}

const NON_SECRET_FIELD_NAMES = new Set(['permissionKey', 'argName']);
const SAFE_VAULT_REF_RE = /^ahvault:\/\/[0-9a-f-]{36}\/(username|password|totp|notes)$/i;

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const secret of secrets) {
      if (secret && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (
        !NON_SECRET_FIELD_NAMES.has(k) &&
        /token|key|secret|password|private/i.test(k) &&
        typeof v === 'string' &&
        !SAFE_VAULT_REF_RE.test(v)
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, secrets);
      }
    }
    return out;
  }
  return value;
}

function readMessageInput(textArg?: string, textFileArg?: string): string {
  if (textArg !== undefined && textFileArg !== undefined) {
    throw Object.assign(new Error('Specify either --text or --text-file, not both'), {
      code: 'AMBIGUOUS_TEXT_INPUT',
    });
  }
  if (textFileArg !== undefined) {
    return readFileSync(textFileArg, 'utf8');
  }
  if (textArg !== undefined) {
    return textArg;
  }
  throw Object.assign(new Error('Either --text or --text-file is required'), {
    code: 'TEXT_INPUT_REQUIRED',
  });
}

function printBoundedJson(
  payload: unknown,
  secrets: readonly string[],
  write: (line: string) => void,
): void {
  const safe = redactValue(payload, secrets);
  let serialized = JSON.stringify(safe, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CLI_OUTPUT_BYTES) {
    serialized = JSON.stringify(safe);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CLI_OUTPUT_BYTES) {
    throw Object.assign(new Error('CLI_OUTPUT_EXCEEDS_16KIB_BUDGET'), {
      code: 'CONTEXT_OUTPUT_TOO_LARGE',
    });
  }
  write(serialized);
}

function readAnswers(text?: string, textFile?: string, json?: string, file?: string): AnswerInput {
  if ([text, textFile, json, file].filter((v) => v !== undefined).length !== 1)
    throw actionError(
      'INVALID_ANSWERS',
      '请选择一种回答方式：--text、--text-file、--answers-json 或 --answers-file',
    );
  if (json === undefined && file === undefined) return { text: readMessageInput(text, textFile) };
  const raw = json ?? readFileSync(file === '-' ? 0 : file!, 'utf8');
  try {
    const answers = JSON.parse(raw);
    if (answers && typeof answers === 'object' && !Array.isArray(answers)) return { answers };
  } catch {
    // Parser diagnostics may contain the original answer.
  }
  throw actionError('INVALID_ANSWERS', '请提供以题目 ID 为键、字符串数组为值的 JSON 对象');
}

// Keep the alert, identifiers and request details ahead of large history pages.
function printConversation(
  data: ConversationAttention & Record<string, unknown>,
  secrets: readonly string[],
  write: (line: string) => void,
) {
  const safe = redactValue(data, secrets) as Record<string, unknown>;
  const fits = () => Buffer.byteLength(JSON.stringify(safe)) <= MAX_CLI_OUTPUT_BYTES;
  if (!fits() && Array.isArray(safe.messages)) {
    safe.messagesCapped = true;
    while (safe.messages.length && !fits()) safe.messages.shift();
    if (typeof safe.messageCount === 'number') safe.messageCount = safe.messages.length;
  }
  if (!fits()) {
    delete safe.pendingApproval;
    delete safe.pendingQuestion;
  }
  if (!fits()) {
    safe.pendingDetailsComplete = false;
    safe.hint = '待办明细超过输出上限，请在原会话核对完整请求。';
    for (const key of ['pendingApprovals', 'pendingQuestions']) {
      const items = safe[key];
      if (Array.isArray(items))
        safe[key] = items.map(({ requestId, turnId }) => ({ requestId, turnId }));
    }
    if (!fits()) {
      delete safe.pendingApprovals;
      delete safe.pendingQuestions;
    }
  }
  printBoundedJson(safe, [], write);
}

const USAGE = [
  `Agent Hub Unified CLI v${AGENT_HUB_CLI_VERSION} (reads ~/.config/agent-hub/peers-v2.json + credentials-v2.json, zero Keychain prompts)`,
  '',
  'Session attention: status / history show pendingApprovals and pendingQuestions first.',
  '  Use the requestId and turnId of the specific pending item. --state pending filters lists.',
  `  For multiple questions: --answers-json '{"question-id":["answer"]}' or --answers-file - (stdin).`,
  '',
  'Commands:',
  '  agent-hub version',
  '  agent-hub network status',
  '  agent-hub relay discover [--timeout-ms <ms>]',
  '  agent-hub peers',
  '  agent-hub probe --peer <name|alias|hostId> [--agent codex|easywork] [--network-mode direct|relay|hybrid]',
  '  agent-hub audit --peer <name|alias|hostId> [--agents codex,antigravity,easywork] [--within <dur>] [--since <iso|YYYY-MM-DD>] [--until <iso|YYYY-MM-DD>] [--time-field updated|created] [--pinned all|pinned|unpinned] [--project-id <id|none>] [--query <str>] [--inspect-idle <n>] [--no-schedules]',
  '  agent-hub easywork pair (--endpoint <https://host:4319> | --pairing-uri <easywork-host://pair?...>) [--code <6-digit>] [--alias <name>] [--allow-loopback] [--timeout-ms <ms>]',
  '  agent-hub easywork workspace --peer <name|alias|hostId> [--limit <n>] [--offset <n>] [--cursor <str>] [--archived active|archived|all] [--pinned all|pinned|unpinned] [--within <dur>] [--since <iso|YYYY-MM-DD>] [--until <iso|YYYY-MM-DD>] [--time-field updated|created] [--sort source|updated|created] [--project-id <id|none>] [--state <csv>] [--query <str>] [--threads-only]',
  '  agent-hub easywork models --peer <name|alias|hostId>',
  '  agent-hub easywork history --peer <name|alias|hostId> --thread-id <id> [--limit <n>] [--before <cursor>]',
  '  agent-hub easywork status --peer <peer> --thread-id <id>',
  '  agent-hub easywork approvals --peer <peer> --thread-id <id>',
  '  agent-hub easywork answer --peer <peer> --thread-id <id> --request-id <id> --turn-id <id> (--text <str> | --text-file <path> | --answers-json <json> | --answers-file <path|->) [--operation-id <uuid>]',
  '  agent-hub easywork approve --peer <name|alias|hostId> --thread-id <id> --request-id <id> [--decision approve|allow_once|allow_for_session|deny] [--remember] [--operation-id <uuid>]',
  '  agent-hub easywork deny --peer <name|alias|hostId> --thread-id <id> --request-id <id> [--operation-id <uuid>]',
  '  agent-hub easywork create --peer <name|alias|hostId> [--project-id <id>] [--operation-id <uuid>] [--text <str> | --text-file <path>] [--permission-mode allow_all|confirm_high_risk|confirm_every_operation] [--model <id>] [--effort <level>]',
  '  agent-hub easywork send --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>] (--text <str> | --text-file <path>) [--mode auto|next-turn|queue|steer] [--expected-turn-id <id>] [--permission-mode allow_all|confirm_high_risk|confirm_every_operation] [--model <id>] [--effort <level>]',
  '  agent-hub easywork stop --peer <name|alias|hostId> --thread-id <id> --turn-id <id>',
  '  agent-hub easywork queue --peer <name|alias|hostId> --thread-id <id>',
  '  agent-hub easywork receipt --peer <name|alias|hostId> --operation-id <uuid> [--thread-id <id>]',
  '  agent-hub easywork archive --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>]',
  '  agent-hub easywork unarchive --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>]',
  '  agent-hub antigravity status --peer <name|alias|hostId> [--operation-id <uuid>]',
  '  agent-hub antigravity status --peer <peer> --conversation-id <uuid>',
  '  agent-hub antigravity approvals --peer <peer> --conversation-id <uuid>',
  '  agent-hub antigravity approve --peer <peer> --conversation-id <uuid> --request-id <id> --turn-id <id> [--operation-id <uuid>]',
  '  agent-hub antigravity deny --peer <peer> --conversation-id <uuid> --request-id <id> --turn-id <id> [--operation-id <uuid>]',
  '  agent-hub antigravity answer --peer <peer> --conversation-id <uuid> --request-id <id> --turn-id <id> (--text <str> | --text-file <path> | --answers-json <json> | --answers-file <path|->) [--operation-id <uuid>]',
  '  agent-hub antigravity approval-status --peer <peer> --conversation-id <uuid> --operation-id <uuid>',
  '  agent-hub antigravity models --peer <name|alias|hostId>  (see supportedEfforts for each model)',
  '  agent-hub antigravity list --peer <name|alias|hostId> [--limit <n>] [--offset <n>] [--archived active|archived|all] [--pinned all|pinned|unpinned] [--within <dur>] [--since <iso|YYYY-MM-DD>] [--until <iso|YYYY-MM-DD>] [--time-field updated|created] [--sort source|updated|created] [--project-id <id|none>] [--state <csv>] [--query <str>] [--include-projects]',
  '  agent-hub antigravity history --peer <name|alias|hostId> --conversation-id <uuid> [--limit <n>] [--cursor <cursor>]',
  '  agent-hub antigravity create --peer <name|alias|hostId> (--text <str> | --text-file <path>) [--title <str>] [--model <id> [--effort <level>]] [--project-id <id>] [--operation-id <uuid>] [--wait] [--timeout-ms <ms>]',
  '  agent-hub antigravity send --peer <name|alias|hostId> [--mode auto|queue|next-turn|steer] [--expected-turn-id <id>] [--conversation-id <uuid>] [--title <str>] [--model <id> [--effort <level>]] [--as-system | --as-user] [--operation-id <uuid>] (--text <str> | --text-file <path>) [--wait] [--timeout-ms <ms>]  (steer forbids --model/--effort/--title/--as-system)',
  '  agent-hub antigravity queue --peer <name|alias|hostId> --conversation-id <uuid>',
  '  agent-hub antigravity queue-execute --peer <name|alias|hostId> --conversation-id <uuid> --queued-message-id <uuid> [--expected-turn-id <id>]  (reuses original item; forbids --model/--effort)',
  '  agent-hub antigravity queue-cancel --peer <name|alias|hostId> --conversation-id <uuid> --queued-message-id <uuid>',
  '  agent-hub antigravity stop --peer <name|alias|hostId> --conversation-id <uuid> --turn-id <id>',
  '  agent-hub antigravity archive --peer <name|alias|hostId> --conversation-id <uuid> [--operation-id <uuid>]',
  '  agent-hub antigravity unarchive --peer <name|alias|hostId> --conversation-id <uuid> [--operation-id <uuid>]',
  '  agent-hub codex workspace --peer <name|alias|hostId> [--limit <n>] [--offset <n>] [--archived active|archived|all] [--pinned all|pinned|unpinned] [--within <dur>] [--since <iso|YYYY-MM-DD>] [--until <iso|YYYY-MM-DD>] [--time-field updated|created] [--sort source|updated|created] [--project-id <id|none>] [--state <csv>] [--query <str>] [--threads-only]',
  '  agent-hub codex status --peer <peer> --thread-id <id>',
  '  agent-hub codex approvals --peer <peer> --thread-id <id>',
  '  agent-hub codex approve --peer <peer> --thread-id <id> --request-id <id> --turn-id <id> [--decision <offered-id>]',
  '  agent-hub codex deny --peer <peer> --thread-id <id> --request-id <id> --turn-id <id>',
  '  agent-hub codex answer --peer <peer> --thread-id <id> --request-id <id> --turn-id <id> (--text <str> | --text-file <path> | --answers-json <json> | --answers-file <path|->)',
  '  agent-hub codex models --peer <name|alias|hostId> [--limit <n>] [--offset <n>]',
  '  agent-hub codex history --peer <name|alias|hostId> --thread-id <id> [--limit <n>]',
  '  agent-hub codex create --peer <name|alias|hostId> [--project-id <id>] [--operation-id <uuid>] (--text <str> | --text-file <path>) [--model <id>] [--effort <level>]',
  '  agent-hub codex create-status --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub codex send --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>] (--text <str> | --text-file <path>) [--mode auto|next-turn|queue|steer] [--expected-turn-id <id>] [--model <id>] [--effort <level>]  (steer forbids --model/--effort)',
  '  agent-hub codex queue --peer <name|alias|hostId> --thread-id <id>',
  '  agent-hub codex queue-execute --peer <name|alias|hostId> --thread-id <id> --queued-message-id <uuid> [--expected-turn-id <id>]  (reuses original item; forbids --model/--effort)',
  '  agent-hub codex receipt --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub codex archive --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>]',
  '  agent-hub codex unarchive --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>]',
  '  agent-hub transfer send --peer <name|alias|hostId> --file <path> [--operation-id <uuid>] [--media-type <mime>]',
  '  agent-hub transfer status --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub transfer resume --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub tools list',
  '  agent-hub tools vault <status|list|get|audit|create|update|delete|fill-web|type|run|pipe> [options]  (alias: password-vault)',
  '  agent-hub tools transfer <send|status|resume> [options]  (alias for agent-hub transfer)',
  '  agent-hub schedule list [--peer <peer>] [--status all|enabled|running|waiting|paused|failed|idle_unreported] [--agent codex|antigravity|easywork]',
  '  agent-hub schedule calendar [--peer <peer>] [--range day|week|month] [--date YYYY-MM-DD] [--include-paused]',
  '  agent-hub schedule get --id <scheduleId> [--peer <peer>]',
  '  agent-hub schedule create [--peer <peer>] --name <str> --agent codex|antigravity|easywork (--cron <expr> | --every <dur> | --at <iso> | --daily <HH:MM> | --weekdays <HH:MM>) (--text <str> | --text-file <path>) [--project-id <id>] [--session-mode new-archive|new-keep|reuse] [--thread-id <id> | --conversation-id <id>] [--model <id>] [--effort <level>] [--on-busy queue|new-session|skip] [--on-missed skip|run-once] [--completion-mode auto|explicit] [--idle-warn-minutes <n>] [--timeout-minutes <n>] [--disabled] [--operation-id <uuid>]',
  '  agent-hub schedule update --id <scheduleId> [--peer <peer>] [--name <str>] [--cron <expr> | --every <dur> | --at <iso> | --daily <HH:MM> | --weekdays <HH:MM>] [--text <str> | --text-file <path>] [--completion-mode auto|explicit] [--disabled]',
  '  agent-hub schedule enable --id <scheduleId> [--peer <peer>]',
  '  agent-hub schedule disable --id <scheduleId> [--peer <peer>]',
  '  agent-hub schedule run --id <scheduleId> [--peer <peer>] [--operation-id <uuid>]',
  '  agent-hub schedule runs --id <scheduleId> [--peer <peer>] [--limit <n>]',
  '  agent-hub schedule report --run-id <runId> --status running|waiting|succeeded|failed|cancelled [--summary <str>] [--error-code <code>] [--error-message <msg>] [--peer <peer>]',
  '  agent-hub schedule delete --id <scheduleId> [--peer <peer>]',
  '  agent-hub attention [--peer <peer>] [--include-remote]',
  '  agent-hub events list [--peer <peer>]',
  '  agent-hub events get --id <ruleId> [--peer <peer>]',
  '  agent-hub events targets [--peer <peer>]',
  '  agent-hub events create [--peer <peer>] --name <str> --target-agent codex|antigravity|easywork [--session-mode existing|new] [--target-thread <id>] [--target-host self|<hostId>] [--events approval,question,plan,...] [--phases opened,occurred,...] [--source-hosts self|all|<hostId,...>] [--source-agents codex,antigravity,easywork] [--delivery-mode steer|queue|next-turn] [--on-steer-unavailable queue|next-turn|fail] [--debounce-ms <n>] [--cooldown-ms <n>] [--exclude-threads <id,...>] [--exclude-titles <pat,...>] [--template <str>] [--no-snapshot] [--disabled] [--operation-id <uuid>]',
  '  agent-hub events update --id <ruleId> [--peer <peer>] [--name <str>] [--events ...] [--source-hosts ...] [--source-agents ...] [--session-mode existing|new] [--target-host ...] [--target-agent ...] [--target-thread ...] [--delivery-mode steer|queue|next-turn] [--on-steer-unavailable queue|next-turn|fail] [--debounce-ms <n>] [--disabled]',
  '  agent-hub events enable --id <ruleId> [--peer <peer>]',
  '  agent-hub events disable --id <ruleId> [--peer <peer>]',
  '  agent-hub events delete --id <ruleId> [--peer <peer>]',
  '  agent-hub events deliveries [--id <ruleId>] [--peer <peer>] [--limit <n>] [--offset <n>]',
  '  agent-hub events test --id <ruleId> [--peer <peer>] [--send] [--operation-id <uuid>]',
].join('\n');

export async function runAgentHubCli(
  argv: string[],
  options: {
    configDir?: string;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    writeRawStdout?: (chunk: Buffer) => void;
    writeRawStderr?: (chunk: Buffer) => void;
  } = {},
): Promise<number> {
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  const stderr = options.stderr ?? ((line: string) => console.error(line));
  const writeRawStdout = options.writeRawStdout ?? ((chunk: Buffer) => process.stdout.write(chunk));
  const writeRawStderr = options.writeRawStderr ?? ((chunk: Buffer) => process.stderr.write(chunk));

  // Route `agent-hub tools ...` BEFORE global strict parseArgs and peer registry loading
  // so tool subcommands own their own flags, repeatable args, `--` splitting, and `--help`.
  const toolsInvocation = extractToolsInvocation(argv);
  if (toolsInvocation.isTools) {
    try {
      return await runToolsCli(toolsInvocation.rest, {
        configDir: toolsInvocation.configDir ?? options.configDir,
        stdout,
        stderr,
        writeRawStdout,
        writeRawStderr,
        delegateTopLevel: (delegatedArgv) => runAgentHubCli(delegatedArgv, options),
        printBoundedJson: (payload) => printBoundedJson(payload, [], stdout),
      });
    } catch (error) {
      const err = error as Partial<PeerStructuredError> & NodeJS.ErrnoException;
      printBoundedJson(
        {
          status: 'failed',
          error: err.code ?? 'TOOLS_CLI_ERROR',
          message: err.message ?? '工具箱命令执行失败',
        },
        [],
        stdout,
      );
      return 1;
    }
  }

  const registry = new UnifiedPeerRegistry(options.configDir);
  let activeSecrets = registry.collectKnownSecrets();
  const prevEnvNetworkMode = process.env.AGENT_HUB_NETWORK_MODE;
  let envNetworkModeTouched = false;

  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        peer: { type: 'string' },
        agent: { type: 'string' },
        agents: { type: 'string' },
        'host-id': { type: 'string' },
        endpoint: { type: 'string' },
        'pairing-uri': { type: 'string' },
        code: { type: 'string' },
        alias: { type: 'string' },
        'allow-loopback': { type: 'boolean', default: false },
        'thread-id': { type: 'string' },
        'turn-id': { type: 'string' },
        'request-id': { type: 'string' },
        'answers-json': { type: 'string' },
        'answers-file': { type: 'string' },
        decision: { type: 'string' },
        remember: { type: 'boolean', default: false },
        'conversation-id': { type: 'string' },
        'operation-id': { type: 'string' },
        'queued-message-id': { type: 'string' },
        file: { type: 'string' },
        'media-type': { type: 'string' },
        title: { type: 'string' },
        model: { type: 'string' },
        'project-id': { type: 'string' },
        'as-user': { type: 'boolean', default: false },
        'as-system': { type: 'boolean', default: false },
        text: { type: 'string' },
        'text-file': { type: 'string' },
        prompt: { type: 'string' },
        'prompt-file': { type: 'string' },
        mode: { type: 'string' },
        'network-mode': { type: 'string' },
        'expected-turn-id': { type: 'string' },
        'permission-mode': { type: 'string' },
        effort: { type: 'string' },
        limit: { type: 'string' },
        offset: { type: 'string' },
        cursor: { type: 'string' },
        before: { type: 'string' },
        archived: { type: 'string' },
        pinned: { type: 'string' },
        within: { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        'time-field': { type: 'string' },
        sort: { type: 'string' },
        'inspect-idle': { type: 'string' },
        'no-schedules': { type: 'boolean', default: false },
        state: { type: 'string' },
        query: { type: 'string' },
        'threads-only': { type: 'boolean', default: false },
        'include-projects': { type: 'boolean', default: false },
        wait: { type: 'boolean', default: false },
        'timeout-ms': { type: 'string' },
        'config-dir': { type: 'string' },
        id: { type: 'string' },
        'run-id': { type: 'string' },
        name: { type: 'string' },
        cron: { type: 'string' },
        every: { type: 'string' },
        at: { type: 'string' },
        daily: { type: 'string' },
        weekdays: { type: 'string' },
        timezone: { type: 'string' },
        range: { type: 'string' },
        date: { type: 'string' },
        status: { type: 'string' },
        summary: { type: 'string' },
        error: { type: 'string' },
        'error-code': { type: 'string' },
        'error-message': { type: 'string' },
        enabled: { type: 'string' },
        'session-mode': { type: 'string' },
        'on-busy': { type: 'string' },
        'on-missed': { type: 'string' },
        'completion-mode': { type: 'string' },
        'idle-warn-minutes': { type: 'string' },
        'timeout-minutes': { type: 'string' },
        'auto-archive-session': { type: 'boolean', default: false },
        'include-paused': { type: 'boolean', default: true },
        disabled: { type: 'boolean', default: false },
        'include-remote': { type: 'boolean', default: false },
        events: { type: 'string' },
        phases: { type: 'string' },
        'source-hosts': { type: 'string' },
        'source-agents': { type: 'string' },
        'target-host': { type: 'string' },
        'target-agent': { type: 'string' },
        'target-thread': { type: 'string' },
        'delivery-mode': { type: 'string' },
        'on-steer-unavailable': { type: 'string' },
        'debounce-ms': { type: 'string' },
        'cooldown-ms': { type: 'string' },
        'exclude-threads': { type: 'string' },
        'exclude-titles': { type: 'string' },
        template: { type: 'string' },
        description: { type: 'string' },
        'no-snapshot': { type: 'boolean', default: false },
        send: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });

    const activeRegistry = values['config-dir']
      ? new UnifiedPeerRegistry(values['config-dir'])
      : registry;
    const netStore = new SharedNetworkConfigStore({ configDir: activeRegistry.configDir });
    const userSettingsStore = new UserSettingsStore({ configDir: activeRegistry.configDir });
    activeSecrets = [
      ...new Set([...activeRegistry.collectKnownSecrets(), ...netStore.collectKnownSecrets()]),
    ];
    if (values['network-mode']) {
      process.env.AGENT_HUB_NETWORK_MODE = parseNetworkMode(values['network-mode']);
      envNetworkModeTouched = true;
    }

    if (values.help || positionals.length === 0) {
      stdout(USAGE);
      return 0;
    }

    const cmd = positionals[0];
    const sub = positionals[1];
    const peerSelector = values.peer ?? values['host-id'];

    const isAgent = cmd === 'codex' || cmd === 'easywork' || cmd === 'antigravity';
    if (
      isAgent &&
      (sub === 'approve' || sub === 'deny') &&
      [values.text, values['text-file'], values['answers-json'], values['answers-file']].some(
        (v) => v !== undefined,
      )
    )
      throw actionError('INVALID_ARGUMENT', '审批和回答参数不能混用');
    if (
      isAgent &&
      (sub === 'history' ||
        sub === 'approvals' ||
        (sub === 'status' &&
          (cmd !== 'antigravity' ||
            values['conversation-id'] !== undefined ||
            values['thread-id'] !== undefined)) ||
        sub === 'answer' ||
        (cmd !== 'easywork' && (sub === 'approve' || sub === 'deny')) ||
        (cmd === 'antigravity' && sub === 'approval-status'))
    ) {
      if (!peerSelector) throw actionError('PEER_REQUIRED', '--peer is required');
      const ag = cmd === 'antigravity';
      const threadId = (ag ? values['conversation-id'] : values['thread-id'])?.trim();
      if (!threadId)
        throw ag
          ? actionError('CONVERSATION_ID_REQUIRED', '--conversation-id is required')
          : actionError('THREAD_ID_REQUIRED', '--thread-id is required');
      if ((ag ? values['thread-id'] : values['conversation-id']) !== undefined)
        throw actionError('INVALID_ARGUMENT', '请只指定一个目标会话');
      const operationId = values['operation-id'];
      if (sub === 'status' || sub === 'approvals' || sub === 'history') {
        if (operationId !== undefined)
          throw actionError('INVALID_ARGUMENT', '会话查询与操作回执请分开查询');
        const limit = sub === 'history' ? Number(values.limit) : 1;
        const page = limit && Number.isFinite(limit) ? { limit } : {};
        let payload: ConversationAttention & Record<string, unknown>;
        if (cmd === 'easywork') {
          payload =
            sub === 'history'
              ? await fetchEasyWorkHistory(activeRegistry, peerSelector, {
                  threadId,
                  ...page,
                  ...(values.before ? { before: values.before } : {}),
                })
              : await fetchEasyWorkApprovals(activeRegistry, peerSelector, { threadId });
        } else if (ag) {
          payload = await fetchPeerAntigravityHistory(activeRegistry, peerSelector, {
            conversationId: threadId,
            ...page,
            ...(sub === 'history' && values.cursor ? { cursor: values.cursor } : {}),
          });
        } else {
          payload = await fetchPeerCodexHistory(activeRegistry, peerSelector, {
            threadId,
            ...page,
          });
        }
        payload.operation = cmd + ':' + sub;
        if (sub !== 'history') delete payload.messages;
        delete payload.target;
        printConversation(payload, activeSecrets, stdout);
        return 0;
      }

      let options:
        ResponseOptions | { action: 'approval-status'; threadId: string; operationId: string };
      if (sub === 'approval-status') {
        if (!operationId) throw actionError('OPERATION_ID_REQUIRED');
        options = { action: sub, threadId, operationId };
      } else {
        const requestId = values['request-id']?.trim();
        const turnId = values['turn-id']?.trim();
        if (!requestId) throw actionError('REQUEST_ID_REQUIRED', '--request-id is required');
        if (!turnId) throw actionError('TURN_ID_REQUIRED', '请传入待办项中的 --turn-id');
        if (
          values.remember ||
          (values.decision !== undefined && (sub !== 'approve' || cmd !== 'codex'))
        )
          throw actionError('INVALID_ARGUMENT', '审批和回答参数不能混用');
        options = {
          action: sub,
          threadId,
          requestId,
          turnId,
          ...(operationId !== undefined ? { operationId } : {}),
          ...(values.decision !== undefined ? { decision: values.decision } : {}),
          ...(sub === 'answer'
            ? {
                input: readAnswers(
                  values.text,
                  values['text-file'],
                  values['answers-json'],
                  values['answers-file'],
                ),
              }
            : {}),
        };
      }
      const result =
        cmd === 'easywork' && options.action === 'answer'
          ? await answerEasyWorkQuestion(activeRegistry, peerSelector, options)
          : await respondDesktopRequest(
              activeRegistry,
              peerSelector,
              ag ? 'antigravity' : 'codex',
              options,
            );
      printBoundedJson(result, activeSecrets, stdout);
      return result.ok ? 0 : result.phase === 'rejected' ? 1 : 2;
    }

    if (cmd === 'network' && sub === 'status') {
      const cfg = netStore.read();
      printBoundedJson(
        {
          operation: 'network:status',
          configDir: activeRegistry.configDir,
          effectiveMode: values['network-mode']
            ? parseNetworkMode(values['network-mode'])
            : cfg.networkMode,
          config: summarizeNetworkConfig(cfg),
        },
        activeSecrets,
        stdout,
      );
      return 0;
    }

    if (cmd === 'relay' && sub === 'discover') {
      const cfg = netStore.read();
      const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : 10_000;
      const peers = await discoverRelayRoomPeers(cfg, timeoutMs);
      printBoundedJson(
        {
          operation: 'relay:discover',
          relayUrl: cfg.relayUrl,
          roomId: cfg.roomId,
          count: peers.length,
          peers,
        },
        activeSecrets,
        stdout,
      );
      return 0;
    }

    if (cmd === 'version') {
      const peers = activeRegistry.listPeers();
      printBoundedJson(
        {
          cliVersion: AGENT_HUB_CLI_VERSION,
          nodeVersion: process.version,
          platform: process.platform,
          configDir: activeRegistry.configDir,
          peerCount: peers.length,
        },
        activeSecrets,
        stdout,
      );
      return 0;
    }

    if (cmd === 'peers') {
      const peers = activeRegistry.listPeers().map((p) => ({
        id: p.id,
        hostId: p.target.hostId,
        name: p.name,
        ...(p.alias ? { alias: p.alias } : {}),
        agentId: p.agentId,
        supportsAntigravity:
          p.supportsAntigravity === true ||
          p.capabilities.includes('antigravity:desktop:v1') ||
          p.capabilities.includes('antigravity:desktop:v2'),
        ...(p.antigravity ? { antigravity: p.antigravity } : {}),
        authorizationStatus: p.authorizationStatus,
        authKind: p.authKind,
        routes: p.routes.map((r) => ({ kind: r.kind, endpoint: r.endpoint, active: r.active })),
        source: p.source,
        lastVerifiedAt: p.lastVerifiedAt,
      }));
      printBoundedJson(
        { configDir: activeRegistry.configDir, count: peers.length, peers },
        activeSecrets,
        stdout,
      );
      return 0;
    }

    if (cmd === 'audit') {
      if (!peerSelector)
        throw Object.assign(new Error('--peer is required'), { code: 'PEER_REQUIRED' });
      const agentsList =
        typeof values.agents === 'string' && values.agents.trim()
          ? values.agents
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const inspectIdleRaw =
        typeof values['inspect-idle'] === 'string' ? Number(values['inspect-idle']) : undefined;
      const auditRes = await auditPeerHost(activeRegistry, peerSelector, {
        ...(agentsList ? { agents: agentsList } : {}),
        ...(typeof values.within === 'string' ? { within: values.within } : {}),
        ...(typeof values.since === 'string' ? { since: values.since } : {}),
        ...(typeof values.until === 'string' ? { until: values.until } : {}),
        ...(typeof values['time-field'] === 'string' ? { timeField: values['time-field'] } : {}),
        ...(typeof values.pinned === 'string' ? { pinned: values.pinned } : {}),
        ...(typeof values['project-id'] === 'string' ? { projectId: values['project-id'] } : {}),
        ...(typeof values.query === 'string' ? { query: values.query } : {}),
        ...(inspectIdleRaw !== undefined ? { inspectIdle: inspectIdleRaw } : {}),
        ...(values['no-schedules'] ? { includeSchedules: false } : {}),
      });
      const basePayload = {
        operation: 'audit',
        ...auditRes,
      };
      if (Buffer.byteLength(JSON.stringify(basePayload), 'utf8') <= MAX_CLI_OUTPUT_BYTES - 512) {
        printBoundedJson(basePayload, activeSecrets, stdout);
        return 0;
      }
      const { payload: trimmedChecked } = fitItemsWithinByteBudget(
        auditRes.recentChecked,
        (pageChecked, capped) => ({
          operation: 'audit',
          ...auditRes,
          recentChecked: pageChecked,
          ...(capped ? { recentCheckedCapped: true } : {}),
        }),
        MAX_CLI_OUTPUT_BYTES - 512,
      );
      if (Buffer.byteLength(JSON.stringify(trimmedChecked), 'utf8') <= MAX_CLI_OUTPUT_BYTES - 512) {
        printBoundedJson(trimmedChecked, activeSecrets, stdout);
        return 0;
      }
      const { payload: trimmedAttention } = fitItemsWithinByteBudget(
        auditRes.attentionItems,
        (pageAttention, capped) => ({
          operation: 'audit',
          ...auditRes,
          recentChecked: [],
          recentCheckedCapped: auditRes.recentChecked.length > 0,
          attentionItems: pageAttention,
          ...(capped ? { attentionItemsCapped: true } : {}),
        }),
        MAX_CLI_OUTPUT_BYTES - 512,
      );
      printBoundedJson(trimmedAttention, activeSecrets, stdout);
      return 0;
    }

    if (cmd === 'probe') {
      if (!peerSelector)
        throw Object.assign(new Error('--peer is required'), { code: 'PEER_REQUIRED' });
      const agentFilter = values.agent?.trim().toLowerCase();
      if (agentFilter && agentFilter !== 'codex' && agentFilter !== 'easywork') {
        throw Object.assign(new Error('INVALID_AGENT_FILTER: expected codex or easywork'), {
          code: 'INVALID_ARGUMENT',
        });
      }
      const resolvedPeer = activeRegistry.resolvePeer(
        peerSelector,
        agentFilter ? { agentId: agentFilter as 'codex' | 'easywork' } : undefined,
      );
      if (resolvedPeer.agentId === 'easywork') {
        const easyRes = await probeEasyWorkPeer(activeRegistry, resolvedPeer.id);
        printBoundedJson(easyRes, activeSecrets, stdout);
        return 0;
      }
      const res = await probeUnifiedPeer(activeRegistry, resolvedPeer.id, { allowDegraded: true });
      printBoundedJson(
        {
          operation: 'probe',
          ...(res.workspace ? { status: 'degraded', workspace: res.workspace } : {}),
          agentId: res.peer.agentId,
          hostId: res.peer.target.hostId,
          name: res.peer.name,
          endpointUsed: res.endpointUsed,
          authKind: res.authKind,
          supportsAntigravity:
            res.capabilities.includes('antigravity:desktop:v1') ||
            res.capabilities.includes('antigravity:desktop:v2'),
          antigravityV2: res.capabilities.includes('antigravity:desktop:v2'),
          capabilityCount: res.capabilities.length,
          ...(res.antigravity
            ? {
                antigravity: {
                  mode: res.antigravity.mode ?? 'bound-v1',
                  conversationId: res.antigravity.conversationId,
                  ...(typeof res.antigravity.conversationCount === 'number'
                    ? { conversationCount: res.antigravity.conversationCount }
                    : {}),
                  ready: res.antigravity.ready,
                  phase: res.antigravity.phase,
                  pending: res.antigravity.pending,
                },
              }
            : {}),
        },
        activeSecrets,
        stdout,
      );
      return 0;
    }

    if (cmd === 'easywork') {
      if (sub === 'pair') {
        if (!values.endpoint && !values['pairing-uri']) {
          throw Object.assign(new Error('Either --endpoint or --pairing-uri is required'), {
            code: 'ENDPOINT_REQUIRED',
          });
        }
        const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : undefined;
        const res = await pairEasyWorkLanHost(activeRegistry, {
          ...(values.endpoint ? { endpoint: values.endpoint } : {}),
          ...(values['pairing-uri'] ? { pairingUri: values['pairing-uri'] } : {}),
          ...(values.code ? { code: values.code } : {}),
          ...(values.alias ? { alias: values.alias } : {}),
          allowLoopback: values['allow-loopback'] === true,
          ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        });
        activeSecrets = [
          ...new Set([...activeRegistry.collectKnownSecrets(), ...netStore.collectKnownSecrets()]),
        ];
        printBoundedJson(
          {
            operation: 'easywork:pair',
            peerId: res.peer.id,
            hostId: res.peer.target.hostId,
            name: res.peer.name,
            ...(res.peer.alias ? { alias: res.peer.alias } : {}),
            endpointUsed: res.endpointUsed,
            bindingId: res.binding.bindingId,
            fingerprint: res.peer.fingerprint,
            target: res.binding.target,
            capabilityCount: res.capabilities.length,
            capabilities: res.capabilities,
            ...(res.state ? { state: res.state } : {}),
          },
          activeSecrets,
          stdout,
        );
        return 0;
      }
      if (!peerSelector)
        throw Object.assign(new Error('--peer is required'), { code: 'PEER_REQUIRED' });
      if (sub === 'workspace') {
        const res = await fetchEasyWorkWorkspace(activeRegistry, peerSelector, {
          ...extractConversationListOptions(values),
          ...(values.cursor ? { cursor: values.cursor } : {}),
        });
        const { payload } = fitItemsWithinByteBudget(
          res.threads,
          (pageThreads, budgetCapped) => {
            const hasMore =
              res.hasMore || res.offset + pageThreads.length < res.totalMatched || budgetCapped;
            const nextOffset =
              budgetCapped || res.offset + pageThreads.length < res.totalMatched
                ? res.offset + pageThreads.length
                : res.nextOffset;
            return {
              ...res,
              threadCount: pageThreads.length,
              hasMore,
              ...(nextOffset !== undefined ? { nextOffset } : {}),
              ...(budgetCapped ? { budgetCapped: true } : {}),
              threads: pageThreads,
            };
          },
          MAX_CLI_OUTPUT_BYTES - 512,
        );
        printBoundedJson(payload, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'models') {
        const res = await fetchEasyWorkModels(activeRegistry, peerSelector);
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'approve' || sub === 'deny') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        if (!values['request-id']) {
          throw Object.assign(new Error('--request-id is required'), {
            code: 'REQUEST_ID_REQUIRED',
          });
        }
        if (sub === 'deny' && values.decision !== undefined) {
          throw Object.assign(new Error('INVALID_ARGUMENT: deny does not accept --decision'), {
            code: 'INVALID_ARGUMENT',
          });
        }
        const res = await respondEasyWorkApproval(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          requestId: values['request-id'],
          decision: sub === 'deny' ? 'deny' : (values.decision ?? 'approve'),
          remember: values.remember === true,
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
        });
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'create') {
        const hasText = values.text !== undefined || values['text-file'] !== undefined;
        const text = hasText ? readMessageInput(values.text, values['text-file']) : undefined;
        const resolvedGen = resolveEffectiveModelAndEffort(
          userSettingsStore.read().defaultModels.easywork,
          {
            ...(values.model !== undefined ? { model: values.model } : {}),
            ...(values.effort !== undefined ? { effort: values.effort } : {}),
          },
        );
        const res = await createEasyWorkThread(activeRegistry, peerSelector, {
          ...(values['project-id'] ? { projectId: values['project-id'] } : {}),
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(text !== undefined ? { text } : {}),
          ...(values['permission-mode'] !== undefined
            ? { permissionMode: values['permission-mode'] }
            : {}),
          ...(resolvedGen.model !== undefined ? { model: resolvedGen.model } : {}),
          ...(resolvedGen.effort !== undefined ? { effort: resolvedGen.effort } : {}),
        });
        if (!res.deliveryConfirmed) {
          printBoundedJson(
            {
              status: 'failed',
              error:
                res.deliveryStatus === 'failed'
                  ? 'EASYWORK_DELIVERY_FAILED'
                  : 'EASYWORK_DELIVERY_UNCONFIRMED',
              ...res,
            },
            activeSecrets,
            stdout,
          );
          return res.deliveryStatus === 'failed' ? 1 : 2;
        }
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'send') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const text = readMessageInput(values.text, values['text-file']);
        const res = await sendEasyWorkMessage(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          text,
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(values.mode ? { mode: values.mode } : {}),
          ...(values['expected-turn-id'] ? { expectedTurnId: values['expected-turn-id'] } : {}),
          ...(values['permission-mode'] !== undefined
            ? { permissionMode: values['permission-mode'] }
            : {}),
          ...(values.model !== undefined ? { model: values.model } : {}),
          ...(values.effort !== undefined ? { effort: values.effort } : {}),
        });
        if (!res.deliveryConfirmed) {
          printBoundedJson(
            {
              status: 'failed',
              error:
                res.deliveryStatus === 'failed'
                  ? 'EASYWORK_DELIVERY_FAILED'
                  : 'EASYWORK_DELIVERY_UNCONFIRMED',
              ...res,
            },
            activeSecrets,
            stdout,
          );
          return res.deliveryStatus === 'failed' ? 1 : 2;
        }
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'stop') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        if (!values['turn-id']) {
          throw Object.assign(new Error('--turn-id is required'), { code: 'TURN_ID_REQUIRED' });
        }
        const res = await stopEasyWorkTurn(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          turnId: values['turn-id'],
        });
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'queue') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const res = await fetchEasyWorkQueue(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
        });
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'receipt') {
        if (!values['operation-id']) {
          throw Object.assign(new Error('--operation-id is required'), {
            code: 'OPERATION_ID_REQUIRED',
          });
        }
        const res = await fetchEasyWorkReceipt(activeRegistry, peerSelector, {
          operationId: values['operation-id'],
          ...(values['thread-id'] ? { threadId: values['thread-id'] } : {}),
        });
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'archive' || sub === 'unarchive') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const res = await setEasyWorkThreadArchived(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          archived: sub === 'archive',
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
        });
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      throw Object.assign(
        new Error(
          'Expected easywork subcommand: pair | workspace | models | history | status | approvals | approve | deny | answer | create | send | stop | queue | receipt | archive | unarchive',
        ),
        {
          code: 'UNKNOWN_SUBCOMMAND',
        },
      );
    }

    if (cmd === 'antigravity') {
      if (!peerSelector)
        throw Object.assign(new Error('--peer is required'), { code: 'PEER_REQUIRED' });
      if (
        values.effort !== undefined &&
        sub !== 'queue-execute' &&
        ((values['as-system'] && values.mode !== 'steer') || (sub !== 'create' && sub !== 'send'))
      ) {
        throw Object.assign(new Error('--effort requires antigravity create or user send'), {
          code: 'INVALID_ARGUMENT',
        });
      }
      if (sub === 'models') {
        const res = await fetchPeerAntigravityModels(activeRegistry, peerSelector);
        printBoundedJson({ operation: 'antigravity:models', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'status') {
        const singleOp = Boolean(values['operation-id']);
        const res = await fetchPeerAntigravityStatus(
          activeRegistry,
          peerSelector,
          values['operation-id'],
        );
        const boundedOperations = Array.isArray(res.status.operations)
          ? res.status.operations.map((op) =>
              boundAntigravityOperationForCli(
                op as unknown as Record<string, unknown>,
                singleOp ? 8_000 : 900,
                singleOp ? 2_000 : 400,
              ),
            )
          : res.status.operations;
        printBoundedJson(
          {
            operation: 'antigravity:status',
            ...res,
            status: {
              ...res.status,
              operations: boundedOperations,
            },
          },
          activeSecrets,
          stdout,
        );
        return 0;
      }
      if (sub === 'list') {
        const res = await listPeerAntigravityConversations(
          activeRegistry,
          peerSelector,
          extractConversationListOptions(values),
        );
        const { payload } = fitItemsWithinByteBudget(
          res.conversations,
          (pageConversations, budgetCapped) => {
            const hasMore =
              res.hasMore ||
              res.offset + pageConversations.length < res.totalMatched ||
              budgetCapped;
            const nextOffset =
              budgetCapped || res.offset + pageConversations.length < res.totalMatched
                ? res.offset + pageConversations.length
                : res.nextOffset;
            return {
              operation: 'antigravity:list',
              ...res,
              hasMore,
              ...(nextOffset !== undefined ? { nextOffset } : {}),
              ...(budgetCapped ? { budgetCapped: true } : {}),
              conversations: pageConversations,
              count: pageConversations.length,
            };
          },
          MAX_CLI_OUTPUT_BYTES - 512,
        );
        printBoundedJson(payload, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'create') {
        if (values.mode !== undefined || values['expected-turn-id'] !== undefined) {
          throw Object.assign(
            new Error('--mode and --expected-turn-id are only supported on antigravity send'),
            { code: 'INVALID_ARGUMENT' },
          );
        }
        const text = readMessageInput(values.text, values['text-file']);
        const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : undefined;
        const res = await sendPeerAntigravityMessage(activeRegistry, peerSelector, {
          action: 'create',
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(values.title ? { title: values.title } : {}),
          ...(values.model !== undefined ? { model: values.model } : {}),
          ...(values.effort !== undefined ? { effort: values.effort } : {}),
          resolveDefaultModelConfig: () => userSettingsStore.read().defaultModels.antigravity,
          ...(values['project-id'] ? { projectId: values['project-id'] } : {}),
          text,
          waitForCompletion: values.wait === true,
          ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        });
        const delivery = evaluateAntigravityDelivery(res.receipt as Record<string, unknown>);
        printBoundedJson(
          {
            ...(delivery.deliveryConfirmed ? {} : { status: 'failed', error: delivery.error }),
            operation: 'antigravity:create',
            deliveryConfirmed: delivery.deliveryConfirmed,
            ...res,
            receipt: boundAntigravityOperationForCli(
              res.receipt as Record<string, unknown>,
              8_000,
              2_000,
            ),
          },
          activeSecrets,
          stdout,
        );
        return delivery.exitCode;
      }
      if (sub === 'send') {
        if (values['as-user'] && values['as-system']) {
          throw Object.assign(new Error('Specify either --as-user or --as-system, not both'), {
            code: 'INVALID_ARGUMENT',
          });
        }
        const text = readMessageInput(values.text, values['text-file']);
        const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : undefined;
        const mode = values.mode ?? 'auto';
        if (mode !== 'auto' && mode !== 'queue' && mode !== 'next-turn' && mode !== 'steer') {
          throw Object.assign(new Error('Expected auto, queue, next-turn or steer'), {
            code: 'INVALID_ARGUMENT',
          });
        }
        const asUser = !values['as-system'];
        const res = await sendPeerAntigravityMessage(activeRegistry, peerSelector, {
          action: 'send',
          ...(values['conversation-id'] ? { conversationId: values['conversation-id'] } : {}),
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(values.title ? { title: values.title } : {}),
          ...(values.model !== undefined ? { model: values.model } : {}),
          ...(values.effort !== undefined ? { effort: values.effort } : {}),
          ...(values['expected-turn-id'] !== undefined
            ? { expectedTurnId: values['expected-turn-id'] }
            : {}),
          asUser,
          mode,
          text,
          waitForCompletion: values.wait === true,
          ...(timeoutMs && Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
        });
        const delivery = evaluateAntigravityDelivery(res.receipt as Record<string, unknown>);
        printBoundedJson(
          {
            ...(delivery.deliveryConfirmed ? {} : { status: 'failed', error: delivery.error }),
            operation: 'antigravity:send',
            deliveryConfirmed: delivery.deliveryConfirmed,
            ...res,
            receipt: boundAntigravityOperationForCli(
              res.receipt as Record<string, unknown>,
              8_000,
              2_000,
            ),
          },
          activeSecrets,
          stdout,
        );
        return delivery.exitCode;
      }
      if (sub === 'queue') {
        if (!values['conversation-id']) {
          throw Object.assign(new Error('--conversation-id is required'), {
            code: 'CONVERSATION_ID_REQUIRED',
          });
        }
        const res = await fetchPeerAntigravityQueue(activeRegistry, peerSelector, {
          conversationId: values['conversation-id'],
        });
        printBoundedJson({ operation: 'antigravity:queue', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'queue-execute') {
        if (!values['conversation-id']) {
          throw Object.assign(new Error('--conversation-id is required'), {
            code: 'CONVERSATION_ID_REQUIRED',
          });
        }
        if (!values['queued-message-id']) {
          throw Object.assign(new Error('--queued-message-id is required'), {
            code: 'QUEUED_MESSAGE_ID_REQUIRED',
          });
        }
        if (
          values.text !== undefined ||
          values['text-file'] !== undefined ||
          values.model !== undefined ||
          values.effort !== undefined ||
          values.title !== undefined ||
          values['as-system'] ||
          values['as-user']
        ) {
          throw Object.assign(new Error('QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT'), {
            code: 'QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT',
          });
        }
        const res = await executePeerAntigravityQueuedMessage(activeRegistry, peerSelector, {
          conversationId: values['conversation-id'],
          queuedMessageId: values['queued-message-id'],
          ...(values['expected-turn-id'] !== undefined
            ? { expectedTurnId: values['expected-turn-id'] }
            : {}),
        });
        printBoundedJson({ operation: 'antigravity:queue-execute', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'queue-cancel') {
        if (!values['conversation-id']) {
          throw Object.assign(new Error('--conversation-id is required'), {
            code: 'CONVERSATION_ID_REQUIRED',
          });
        }
        if (!values['queued-message-id']) {
          throw Object.assign(new Error('--queued-message-id is required'), {
            code: 'QUEUED_MESSAGE_ID_REQUIRED',
          });
        }
        const res = await cancelPeerAntigravityQueuedMessage(activeRegistry, peerSelector, {
          conversationId: values['conversation-id'],
          queuedMessageId: values['queued-message-id'],
        });
        printBoundedJson({ operation: 'antigravity:queue-cancel', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'stop') {
        if (!values['conversation-id']) {
          throw Object.assign(new Error('--conversation-id is required'), {
            code: 'CONVERSATION_ID_REQUIRED',
          });
        }
        if (!values['turn-id']) {
          throw Object.assign(new Error('--turn-id is required'), {
            code: 'TURN_ID_REQUIRED',
          });
        }
        const res = await stopPeerAntigravityTurn(activeRegistry, peerSelector, {
          conversationId: values['conversation-id'],
          turnId: values['turn-id'],
        });
        printBoundedJson({ operation: 'antigravity:stop', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'archive' || sub === 'unarchive') {
        if (!values['conversation-id']) {
          throw Object.assign(new Error('--conversation-id is required'), {
            code: 'CONVERSATION_ID_REQUIRED',
          });
        }
        const res = await setPeerAntigravityConversationArchived(activeRegistry, peerSelector, {
          conversationId: values['conversation-id'],
          archived: sub === 'archive',
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
        });
        printBoundedJson({ operation: `antigravity:${sub}`, ...res }, activeSecrets, stdout);
        return 0;
      }
      throw Object.assign(
        new Error(
          'Expected antigravity subcommand: status | models | list | history | approvals | approve | deny | answer | approval-status | create | send | queue | queue-execute | queue-cancel | stop | archive | unarchive',
        ),
        {
          code: 'UNKNOWN_SUBCOMMAND',
        },
      );
    }

    if (cmd === 'codex') {
      if (!peerSelector)
        throw Object.assign(new Error('--peer is required'), { code: 'PEER_REQUIRED' });
      if (sub === 'workspace') {
        const res = await fetchPeerCodexWorkspace(
          activeRegistry,
          peerSelector,
          extractConversationListOptions(values),
        );
        const { payload } = fitItemsWithinByteBudget(
          res.threads,
          (pageThreads, budgetCapped) => {
            const hasMore =
              res.hasMore || res.offset + pageThreads.length < res.totalThreads || budgetCapped;
            const nextOffset =
              budgetCapped || res.offset + pageThreads.length < res.totalThreads
                ? res.offset + pageThreads.length
                : res.nextOffset;
            return {
              operation: 'codex:workspace',
              ...res,
              returnedThreads: pageThreads.length,
              hasMore,
              ...(nextOffset !== undefined ? { nextOffset } : {}),
              ...(budgetCapped ? { budgetCapped: true } : {}),
              threads: pageThreads,
            };
          },
          MAX_CLI_OUTPUT_BYTES - 512,
        );
        printBoundedJson(payload, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'models') {
        const res = await fetchPeerCodexModels(activeRegistry, peerSelector);
        const totalModels = res.models.length;
        const offset = Math.max(0, Math.floor(Number(values.offset ?? 0) || 0));
        const requestedLimit =
          values.limit !== undefined
            ? Math.max(1, Math.min(200, Math.floor(Number(values.limit) || 1)))
            : undefined;
        const candidates = res.models.slice(
          offset,
          requestedLimit !== undefined ? offset + requestedLimit : undefined,
        );
        // Adaptively cap page size to stay within the 16 KiB CLI output budget.
        const pageModels: typeof res.models = [];
        for (const item of candidates) {
          const tentative = [...pageModels, item];
          const probePayload = {
            operation: 'codex:models',
            hostId: res.hostId,
            name: res.name,
            endpointUsed: res.endpointUsed,
            totalModels,
            returnedModels: tentative.length,
            offset,
            hasMore: offset + tentative.length < totalModels,
            ...(offset + tentative.length < totalModels
              ? { nextOffset: offset + tentative.length }
              : {}),
            models: tentative,
          };
          if (
            pageModels.length > 0 &&
            Buffer.byteLength(JSON.stringify(probePayload), 'utf8') > MAX_CLI_OUTPUT_BYTES - 512
          ) {
            break;
          }
          pageModels.push(item);
        }
        const hasMore = offset + pageModels.length < totalModels;
        printBoundedJson(
          {
            operation: 'codex:models',
            hostId: res.hostId,
            name: res.name,
            endpointUsed: res.endpointUsed,
            totalModels,
            returnedModels: pageModels.length,
            offset,
            hasMore,
            ...(hasMore ? { nextOffset: offset + pageModels.length } : {}),
            models: pageModels,
          },
          activeSecrets,
          stdout,
        );
        return 0;
      }
      if (sub === 'create') {
        const text = readMessageInput(values.text, values['text-file']);
        const res = await createPeerCodexThread(activeRegistry, peerSelector, {
          ...(values['project-id'] ? { projectId: values['project-id'] } : {}),
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          text,
          ...(values.model !== undefined ? { model: values.model } : {}),
          ...(values.effort !== undefined ? { effort: values.effort } : {}),
          resolveDefaultModelConfig: () => userSettingsStore.read().defaultModels.codex,
          ...(values['permission-mode'] !== undefined
            ? { permissionMode: values['permission-mode'] }
            : {}),
        });
        if (!res.deliveryConfirmed) {
          const errorCode =
            res.deliveryStatus === 'rejected'
              ? 'CODEX_CREATE_REJECTED'
              : res.deliveryStatus === 'outcome-unknown'
                ? 'CODEX_CREATE_OUTCOME_UNKNOWN'
                : 'CODEX_CREATE_CONFIRMATION_TIMEOUT';
          printBoundedJson(
            { status: 'failed', error: errorCode, operation: 'codex:create', ...res },
            activeSecrets,
            stdout,
          );
          return res.deliveryStatus === 'rejected' ? 1 : 2;
        }
        printBoundedJson({ operation: 'codex:create', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'create-status') {
        if (!values['operation-id']) {
          throw Object.assign(new Error('--operation-id is required'), {
            code: 'OPERATION_ID_REQUIRED',
          });
        }
        const res = await fetchPeerCodexCreationStatus(activeRegistry, peerSelector, {
          operationId: values['operation-id'],
        });
        printBoundedJson({ operation: 'codex:create-status', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'send') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const text = readMessageInput(values.text, values['text-file']);
        const mode = (values.mode ?? 'auto') as 'auto' | 'next-turn' | 'queue' | 'steer';
        const res = await sendPeerCodexMessage(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          text,
          mode,
          ...(values['expected-turn-id'] ? { expectedTurnId: values['expected-turn-id'] } : {}),
          ...(values.model !== undefined ? { model: values.model } : {}),
          ...(values.effort ? { effort: values.effort } : {}),
          ...(values['permission-mode'] !== undefined
            ? { permissionMode: values['permission-mode'] }
            : {}),
        });
        if (!res.deliveryConfirmed) {
          const errorCode =
            res.deliveryStatus === 'failed'
              ? res.result.submissionState === 'not-submitted'
                ? 'CODEX_SEND_NOT_SUBMITTED'
                : 'CODEX_SEND_FAILED'
              : res.deliveryStatus === 'cancelled'
                ? 'CODEX_SEND_CANCELLED'
                : 'CODEX_SEND_OUTCOME_UNKNOWN';
          printBoundedJson(
            { status: 'failed', error: errorCode, operation: 'codex:send', ...res },
            activeSecrets,
            stdout,
          );
          return res.deliveryStatus === 'failed' || res.deliveryStatus === 'cancelled' ? 1 : 2;
        }
        printBoundedJson({ operation: 'codex:send', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'queue') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const res = await fetchPeerCodexQueue(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
        });
        printBoundedJson({ operation: 'codex:queue', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'queue-execute') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        if (!values['queued-message-id']) {
          throw Object.assign(new Error('--queued-message-id is required'), {
            code: 'QUEUED_MESSAGE_ID_REQUIRED',
          });
        }
        if (
          values.text !== undefined ||
          values['text-file'] !== undefined ||
          values.model !== undefined ||
          values.effort !== undefined ||
          values['permission-mode'] !== undefined
        ) {
          throw Object.assign(new Error('QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT'), {
            code: 'QUEUE_EXECUTE_REUSES_ORIGINAL_INPUT',
          });
        }
        const res = await executePeerCodexQueuedMessage(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          queuedMessageId: values['queued-message-id'],
          ...(values['expected-turn-id'] ? { expectedTurnId: values['expected-turn-id'] } : {}),
        });
        printBoundedJson({ operation: 'codex:queue-execute', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'receipt') {
        if (!values['operation-id']) {
          throw Object.assign(new Error('--operation-id is required'), {
            code: 'OPERATION_ID_REQUIRED',
          });
        }
        const res = await fetchPeerCodexReceipt(activeRegistry, peerSelector, {
          operationId: values['operation-id'],
        });
        printBoundedJson({ operation: 'codex:receipt', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'archive' || sub === 'unarchive') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const res = await setPeerCodexThreadArchived(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          archived: sub === 'archive',
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
        });
        printBoundedJson({ operation: `codex:${sub}`, ...res }, activeSecrets, stdout);
        return 0;
      }
      throw Object.assign(
        new Error(
          'Expected codex subcommand: workspace | models | history | status | approvals | approve | deny | answer | create | create-status | send | queue | queue-execute | receipt | archive | unarchive',
        ),
        {
          code: 'UNKNOWN_SUBCOMMAND',
        },
      );
    }

    if (cmd === 'schedule') {
      const resolveLocalAdmin = async () => {
        const envEndpoint = process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT?.trim();
        let endpoint = envEndpoint;
        if (!endpoint) {
          const snap = await inspectHostInstallationAsync({
            stateDir: resolveDefaultHostStateDir(),
          });
          endpoint = snap.localAdminEndpoint ?? undefined;
        }
        if (!endpoint) {
          throw Object.assign(
            new Error(
              '本机 Host 未运行或未开放本机管理通道；请先启动本机 Host 或传入 --peer <节点> 跨机管理',
            ),
            { code: 'LOCAL_HOST_UNAVAILABLE' },
          );
        }
        const client = new HostLocalAdminClient(endpoint, 15_000);
        const health = await client.health();
        return { client, target: health.target };
      };

      const buildScheduleFromFlags = (): CreateScheduledTaskInput['schedule'] | undefined => {
        const tz = values.timezone;
        if (values.cron) {
          return { kind: 'cron', cron: values.cron, ...(tz ? { timezone: tz } : {}) };
        }
        if (values.every) {
          return {
            kind: 'interval',
            intervalMinutes: parseIntervalStringToMinutes(values.every),
            ...(tz ? { timezone: tz } : {}),
          };
        }
        if (values.at) {
          return { kind: 'once', onceAt: values.at, ...(tz ? { timezone: tz } : {}) };
        }
        if (values.daily) {
          return { kind: 'daily', timeHHMM: values.daily, ...(tz ? { timezone: tz } : {}) };
        }
        if (values.weekdays) {
          return { kind: 'weekdays', timeHHMM: values.weekdays, ...(tz ? { timezone: tz } : {}) };
        }
        return undefined;
      };

      if (sub === 'list') {
        const res = peerSelector
          ? await fetchPeerScheduledTasks(activeRegistry, peerSelector)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.listScheduledTasks(target);
            })();
        let filtered = [...res.tasks];
        if (values.agent) {
          filtered = filtered.filter((t) => t.agent === values.agent);
        }
        if (values.enabled === 'true' || values.enabled === 'false') {
          const want = values.enabled === 'true';
          filtered = filtered.filter((t) => t.enabled === want);
        }
        if (values.status && values.status !== 'all') {
          filtered = filtered.filter((t) => {
            if (values.status === 'enabled') return t.enabled;
            if (values.status === 'paused') return !t.enabled;
            return t.lastRun?.status === values.status;
          });
        }
        printBoundedJson(
          {
            operation: 'schedule:list',
            ...res,
            tasks: filtered,
          },
          activeSecrets,
          stdout,
        );
        return 0;
      }

      if (sub === 'calendar') {
        const rangeRaw = values.range ?? 'day';
        if (rangeRaw !== 'day' && rangeRaw !== 'week' && rangeRaw !== 'month') {
          throw Object.assign(new Error('--range must be day, week, or month'), {
            code: 'INVALID_RANGE',
          });
        }
        const calParams = {
          range: rangeRaw as 'day' | 'week' | 'month',
          ...(values.date ? { date: values.date } : {}),
          includePaused: values['include-paused'],
        };
        const res = peerSelector
          ? await fetchPeerScheduledTaskCalendar(activeRegistry, peerSelector, calParams)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.getScheduledTaskCalendar(target, calParams);
            })();
        printBoundedJson({ operation: 'schedule:calendar', ...res }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'get') {
        if (!values.id) {
          throw Object.assign(new Error('--id is required'), { code: 'SCHEDULE_ID_REQUIRED' });
        }
        const res = peerSelector
          ? await getPeerScheduledTask(activeRegistry, peerSelector, values.id)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.getScheduledTask(target, values.id!);
            })();
        printBoundedJson({ operation: 'schedule:get', task: res }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'create') {
        if (!values.name) {
          throw Object.assign(new Error('--name is required'), { code: 'NAME_REQUIRED' });
        }
        const agent = values.agent as ScheduledTaskAgent | undefined;
        if (!agent || !['codex', 'antigravity', 'easywork'].includes(agent)) {
          throw Object.assign(new Error('--agent must be codex, antigravity, or easywork'), {
            code: 'AGENT_REQUIRED',
          });
        }
        const schedule = buildScheduleFromFlags();
        if (!schedule) {
          throw Object.assign(
            new Error('Specify one of --cron, --every, --at, --daily, or --weekdays'),
            { code: 'SCHEDULE_REQUIRED' },
          );
        }
        const prompt = readMessageInput(
          values.prompt ?? values.text,
          values['prompt-file'] ?? values['text-file'],
        );
        const rawSessionMode = values['session-mode'] as ScheduledTaskSessionMode | undefined;
        const sessionMode: ScheduledTaskSessionMode =
          rawSessionMode ?? (values['auto-archive-session'] ? 'new-archive' : 'new-archive');
        const threadId = values['thread-id'] ?? values['conversation-id'] ?? null;
        const resolvedScheduleGen =
          sessionMode === 'reuse'
            ? {
                ...(values.model ? { model: values.model } : {}),
                ...(values.effort ? { effort: values.effort } : {}),
              }
            : resolveEffectiveModelAndEffort(
                userSettingsStore.read().defaultModels[agent],
                {
                  ...(values.model !== undefined ? { model: values.model } : {}),
                  ...(values.effort !== undefined ? { effort: values.effort } : {}),
                },
                { requireModelForEffort: agent === 'antigravity' },
              );
        const input: CreateScheduledTaskInput = {
          ...(values['operation-id'] ? { clientOperationId: values['operation-id'] } : {}),
          name: values.name,
          agent,
          projectId: values['project-id'] ?? null,
          sessionMode,
          threadId,
          ...(resolvedScheduleGen.model ? { model: resolvedScheduleGen.model } : {}),
          ...(resolvedScheduleGen.effort ? { effort: resolvedScheduleGen.effort } : {}),
          schedule,
          prompt,
          ...(values['on-busy'] ? { onBusy: values['on-busy'] as ScheduledTaskBusyPolicy } : {}),
          ...(values['on-missed']
            ? { onMissed: values['on-missed'] as ScheduledTaskMissedPolicy }
            : {}),
          ...(values['completion-mode']
            ? { completionMode: values['completion-mode'] as ScheduledTaskCompletionMode }
            : {}),
          ...(values['idle-warn-minutes']
            ? { idleWarnMinutes: Number(values['idle-warn-minutes']) }
            : {}),
          ...(values['timeout-minutes']
            ? { timeoutMinutes: Number(values['timeout-minutes']) }
            : {}),
          enabled: !values.disabled,
        };
        const created = peerSelector
          ? await createPeerScheduledTask(activeRegistry, peerSelector, input)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.createScheduledTask(target, input);
            })();
        printBoundedJson(
          {
            operation: 'schedule:create',
            autoDispatch: true,
            requiresManualStart: false,
            task: created,
          },
          activeSecrets,
          stdout,
        );
        return 0;
      }

      if (sub === 'update') {
        if (!values.id) {
          throw Object.assign(new Error('--id is required'), { code: 'SCHEDULE_ID_REQUIRED' });
        }
        const schedule = buildScheduleFromFlags();
        const prompt =
          values.prompt !== undefined ||
          values['prompt-file'] !== undefined ||
          values.text !== undefined ||
          values['text-file'] !== undefined
            ? readMessageInput(
                values.prompt ?? values.text,
                values['prompt-file'] ?? values['text-file'],
              )
            : undefined;
        // Check existing task before deciding whether to clear inherited model/effort for legacy Host compat,
        // so re-stating `--session-mode reuse` on an already-reuse task never wipes its explicit model/effort.
        const needsTransitionCheck =
          (values['session-mode'] === 'reuse' &&
            (values.model === undefined || values.effort === undefined)) ||
          (values.agent !== undefined &&
            (values.model === undefined || values.effort === undefined)) ||
          (values.model !== undefined && values.effort === undefined);
        let existingTask: { sessionMode?: string; agent?: string; model?: string | null } | null =
          null;
        if (needsTransitionCheck) {
          try {
            existingTask = peerSelector
              ? await getPeerScheduledTask(activeRegistry, peerSelector, values.id)
              : await (async () => {
                  const { client, target } = await resolveLocalAdmin();
                  return await client.getScheduledTask(target, values.id!);
                })();
          } catch {
            /* Let updateScheduledTask surface authoritative error if task does not exist. */
          }
        }
        const enteringReuse =
          values['session-mode'] === 'reuse' &&
          existingTask !== null &&
          existingTask.sessionMode !== 'reuse';
        const agentChanged =
          values.agent !== undefined &&
          existingTask !== null &&
          values.agent !== existingTask.agent;
        const explicitNextModel =
          values.model !== undefined ? values.model.trim() || null : undefined;
        const modelChanged =
          explicitNextModel !== undefined &&
          existingTask !== null &&
          explicitNextModel !== (existingTask.model ?? null);

        const patch: UpdateScheduledTaskInput = {
          ...(values.name ? { name: values.name } : {}),
          ...(values.agent ? { agent: values.agent as ScheduledTaskAgent } : {}),
          ...(values['project-id'] !== undefined ? { projectId: values['project-id'] } : {}),
          ...(values['session-mode']
            ? { sessionMode: values['session-mode'] as ScheduledTaskSessionMode }
            : {}),
          ...(values['thread-id'] || values['conversation-id']
            ? { threadId: values['thread-id'] ?? values['conversation-id'] ?? null }
            : {}),
          ...(explicitNextModel !== undefined
            ? { model: explicitNextModel }
            : enteringReuse || agentChanged
              ? { model: null }
              : {}),
          ...(values.effort !== undefined
            ? { effort: values.effort.trim() || null }
            : enteringReuse || agentChanged || modelChanged
              ? { effort: null }
              : {}),
          ...(schedule ? { schedule } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(values['on-busy'] ? { onBusy: values['on-busy'] as ScheduledTaskBusyPolicy } : {}),
          ...(values['on-missed']
            ? { onMissed: values['on-missed'] as ScheduledTaskMissedPolicy }
            : {}),
          ...(values['completion-mode']
            ? { completionMode: values['completion-mode'] as ScheduledTaskCompletionMode }
            : {}),
          ...(values['idle-warn-minutes']
            ? { idleWarnMinutes: Number(values['idle-warn-minutes']) }
            : {}),
          ...(values['timeout-minutes']
            ? { timeoutMinutes: Number(values['timeout-minutes']) }
            : {}),
          ...(values.disabled ? { enabled: false } : {}),
        };
        const updated = peerSelector
          ? await updatePeerScheduledTask(activeRegistry, peerSelector, values.id, patch)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.updateScheduledTask(target, values.id!, patch);
            })();
        printBoundedJson({ operation: 'schedule:update', task: updated }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'enable' || sub === 'disable') {
        if (!values.id) {
          throw Object.assign(new Error('--id is required'), { code: 'SCHEDULE_ID_REQUIRED' });
        }
        const enabled = sub === 'enable';
        const updated = peerSelector
          ? await setPeerScheduledTaskEnabled(activeRegistry, peerSelector, values.id, enabled)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.setScheduledTaskEnabled(target, values.id!, enabled);
            })();
        printBoundedJson({ operation: `schedule:${sub}`, task: updated }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'run') {
        if (!values.id) {
          throw Object.assign(new Error('--id is required'), { code: 'SCHEDULE_ID_REQUIRED' });
        }
        const runOpts = {
          ...(values['operation-id'] ? { clientOperationId: values['operation-id'] } : {}),
          triggerSource: 'cli' as const,
        };
        const run = peerSelector
          ? await runPeerScheduledTask(activeRegistry, peerSelector, values.id, runOpts)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.runScheduledTask(target, values.id!, runOpts);
            })();
        printBoundedJson(
          {
            operation: 'schedule:run',
            deliveryConfirmed: run.status !== 'failed' && run.dispatchPending !== true,
            run,
          },
          activeSecrets,
          stdout,
        );
        return run.status === 'failed' ? 1 : 0;
      }

      if (sub === 'runs') {
        if (!values.id) {
          throw Object.assign(new Error('--id is required'), { code: 'SCHEDULE_ID_REQUIRED' });
        }
        const limit = values.limit ? Number(values.limit) : 20;
        const res = peerSelector
          ? await fetchPeerScheduledTaskRuns(activeRegistry, peerSelector, values.id, limit)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.listScheduledTaskRuns(target, values.id!, limit);
            })();
        printBoundedJson({ operation: 'schedule:runs', ...res }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'report') {
        if (!values['run-id']) {
          throw Object.assign(new Error('--run-id is required'), { code: 'RUN_ID_REQUIRED' });
        }
        const status = values.status as ReportScheduledTaskRunInput['status'] | undefined;
        if (
          !status ||
          !['running', 'waiting', 'succeeded', 'failed', 'cancelled'].includes(status)
        ) {
          throw Object.assign(
            new Error('--status must be running, waiting, succeeded, failed, or cancelled'),
            { code: 'INVALID_STATUS' },
          );
        }
        const report: ReportScheduledTaskRunInput = {
          runId: values['run-id'],
          status,
          ...(values.summary !== undefined ? { summary: values.summary } : {}),
          ...(values['error-code'] ? { errorCode: values['error-code'] } : {}),
          ...((values['error-message'] ?? values.error)
            ? { errorMessage: values['error-message'] ?? values.error }
            : {}),
          reportedByAgent: true,
        };
        const res = peerSelector
          ? await reportPeerScheduledTaskRun(activeRegistry, peerSelector, report)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.reportScheduledTaskRun(target, report);
            })();
        printBoundedJson({ operation: 'schedule:report', run: res }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'delete') {
        if (!values.id) {
          throw Object.assign(new Error('--id is required'), { code: 'SCHEDULE_ID_REQUIRED' });
        }
        const res = peerSelector
          ? await deletePeerScheduledTask(activeRegistry, peerSelector, values.id)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.deleteScheduledTask(target, values.id!);
            })();
        printBoundedJson({ operation: 'schedule:delete', ...res }, activeSecrets, stdout);
        return 0;
      }

      throw Object.assign(
        new Error(
          'Expected schedule subcommand: list | calendar | get | create | update | enable | disable | run | runs | report | delete',
        ),
        { code: 'UNKNOWN_SUBCOMMAND' },
      );
    }

    if (cmd === 'attention' || cmd === 'events') {
      const resolveLocalAdmin = async () => {
        const envEndpoint = process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT?.trim();
        let endpoint = envEndpoint;
        if (!endpoint) {
          const snap = await inspectHostInstallationAsync({
            stateDir: resolveDefaultHostStateDir(),
          });
          endpoint = snap.localAdminEndpoint ?? undefined;
        }
        if (!endpoint) {
          throw Object.assign(
            new Error(
              '本机 Host 未运行或未开放本机管理通道；请先启动本机 Host 或传入 --peer <节点> 跨机管理',
            ),
            { code: 'LOCAL_HOST_UNAVAILABLE' },
          );
        }
        const client = new HostLocalAdminClient(endpoint, 15_000);
        const health = await client.health();
        return { client, target: health.target };
      };

      const splitCsv = (raw: string | undefined): string[] | undefined => {
        if (raw === undefined) return undefined;
        return raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      };

      if (cmd === 'attention') {
        const includeRemote = values['include-remote'] === true;
        const res = peerSelector
          ? await fetchPeerAttentionSnapshot(activeRegistry, peerSelector, { includeRemote })
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.getAttentionSnapshot(target, { includeRemote });
            })();
        const offset = Math.max(0, Number(values.offset ?? 0) || 0);
        const requestedLimit = values.limit ? Math.max(1, Number(values.limit) || 50) : 50;
        const sliced = res.items.slice(offset, offset + requestedLimit);
        const boundedItems = [...sliced];
        const buildPayload = (items: typeof boundedItems, detailsTruncated = false) => ({
          operation: 'attention:snapshot',
          ...res,
          totalItems: res.items.length,
          offset,
          hasMore: offset + items.length < res.items.length,
          ...(detailsTruncated ? { detailsTruncated: true } : {}),
          items,
        });
        while (
          boundedItems.length > 1 &&
          Buffer.byteLength(JSON.stringify(buildPayload(boundedItems)), 'utf8') >
            MAX_CLI_OUTPUT_BYTES - 512
        ) {
          boundedItems.pop();
        }
        let finalPayload = buildPayload(boundedItems);
        if (
          Buffer.byteLength(JSON.stringify(finalPayload), 'utf8') > MAX_CLI_OUTPUT_BYTES - 512 &&
          boundedItems.length === 1
        ) {
          const only = boundedItems[0]!;
          const compactItem = {
            ...only,
            payload: {
              ...(only.payload.title ? { title: only.payload.title.slice(0, 120) } : {}),
              ...(only.payload.summary ? { summary: only.payload.summary.slice(0, 240) } : {}),
              ...(only.payload.containsSecret ? { containsSecret: true } : {}),
              ...(only.payload.questions
                ? {
                    questions: only.payload.questions.map((q) => ({
                      id: q.id,
                      question: q.question.slice(0, 120),
                      options: [],
                    })),
                  }
                : {}),
            },
          };
          finalPayload = buildPayload([compactItem], true);
        }
        printBoundedJson(finalPayload, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'list') {
        const res = peerSelector
          ? await fetchPeerEventSubscriptions(activeRegistry, peerSelector)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.listEventSubscriptions(target);
            })();
        const offset = Math.max(0, Number(values.offset ?? 0) || 0);
        const requestedLimit = values.limit ? Math.max(1, Number(values.limit) || 64) : 64;
        const boundedRules = res.rules.slice(offset, offset + requestedLimit);
        const buildPayload = (rules: typeof boundedRules) => ({
          operation: 'events:list',
          ...res,
          totalRules: res.rules.length,
          offset,
          hasMore: offset + rules.length < res.rules.length,
          nextOffset: offset + rules.length < res.rules.length ? offset + rules.length : null,
          rules,
        });
        while (
          boundedRules.length > 1 &&
          Buffer.byteLength(JSON.stringify(buildPayload(boundedRules)), 'utf8') >
            MAX_CLI_OUTPUT_BYTES - 512
        ) {
          boundedRules.pop();
        }
        printBoundedJson(buildPayload(boundedRules), activeSecrets, stdout);
        return 0;
      }

      if (sub === 'targets') {
        const res = peerSelector
          ? await fetchPeerEventRoutingTargets(activeRegistry, peerSelector)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.listEventRoutingTargets(target);
            })();
        const offset = Math.max(0, Number(values.offset ?? 0) || 0);
        const requestedLimit = values.limit ? Math.max(1, Number(values.limit) || 50) : 50;
        const boundedConvs = res.localConversations.slice(offset, offset + requestedLimit);
        const buildPayload = (localConversations: typeof boundedConvs) => ({
          operation: 'events:targets',
          ...res,
          totalLocalConversations: res.localConversations.length,
          offset,
          hasMore: offset + localConversations.length < res.localConversations.length,
          localConversations,
        });
        while (
          boundedConvs.length > 1 &&
          Buffer.byteLength(JSON.stringify(buildPayload(boundedConvs)), 'utf8') >
            MAX_CLI_OUTPUT_BYTES - 512
        ) {
          boundedConvs.pop();
        }
        printBoundedJson(buildPayload(boundedConvs), activeSecrets, stdout);
        return 0;
      }

      if (sub === 'get') {
        if (!values.id) {
          throw Object.assign(new Error('--id <ruleId> is required'), { code: 'ID_REQUIRED' });
        }
        const rule = peerSelector
          ? await getPeerEventSubscription(activeRegistry, peerSelector, values.id)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.getEventSubscription(target, values.id!);
            })();
        printBoundedJson({ operation: 'events:get', rule }, activeSecrets, stdout);
        return 0;
      }

      const parseSourceHostsFlag = (
        raw: string | undefined,
      ): 'self' | 'all_paired' | string[] | undefined => {
        if (raw === undefined) return undefined;
        const trimmed = raw.trim();
        if (trimmed === 'self') return 'self';
        if (trimmed === 'all' || trimmed === 'all_paired' || trimmed === '*') return 'all_paired';
        return splitCsv(trimmed);
      };

      if (sub === 'create') {
        if (!values.name?.trim()) {
          throw Object.assign(new Error('--name is required'), { code: 'NAME_REQUIRED' });
        }
        const targetAgent = values['target-agent'] as HubEventAgent | undefined;
        if (!targetAgent) {
          throw Object.assign(
            new Error('--target-agent (codex|antigravity|easywork) is required'),
            {
              code: 'TARGET_AGENT_REQUIRED',
            },
          );
        }
        const rawSessionMode = values['session-mode']?.trim();
        const handlerSessionMode: 'existing' | 'new' =
          rawSessionMode === 'new' ? 'new' : 'existing';
        if (
          rawSessionMode !== undefined &&
          rawSessionMode !== 'existing' &&
          rawSessionMode !== 'new'
        ) {
          throw Object.assign(new Error('--session-mode must be existing or new'), {
            code: 'INVALID_SESSION_MODE',
          });
        }
        const targetThread =
          values['target-thread'] ?? values['thread-id'] ?? values['conversation-id'];
        if (handlerSessionMode !== 'new' && !targetThread?.trim()) {
          throw Object.assign(
            new Error('--target-thread <id> is required (or pass --session-mode new)'),
            {
              code: 'TARGET_THREAD_REQUIRED',
            },
          );
        }
        const eventsList = splitCsv(values.events);
        const phasesList = splitCsv(values.phases);
        const sourceHosts = parseSourceHostsFlag(values['source-hosts']);
        const sourceAgents = splitCsv(values['source-agents']);
        const excludeThreads = splitCsv(values['exclude-threads']);
        const excludeTitles = splitCsv(values['exclude-titles']);
        const input: CreateEventSubscriptionInput = {
          ...(values['operation-id'] ? { clientOperationId: values['operation-id'] } : {}),
          name: values.name.trim(),
          ...(values.description ? { description: values.description } : {}),
          enabled: !values.disabled,
          match: {
            ...(eventsList ? { eventTypes: eventsList } : {}),
            ...(phasesList ? { phases: phasesList } : {}),
            ...(sourceHosts !== undefined ? { hosts: sourceHosts } : {}),
            ...(sourceAgents ? { agents: sourceAgents } : {}),
            ...(excludeThreads ? { excludeThreadIds: excludeThreads } : {}),
            ...(excludeTitles ? { excludeTitlePatterns: excludeTitles } : {}),
          },
          handler: {
            kind: 'conversation',
            ...(handlerSessionMode === 'new' ? { sessionMode: 'new' as const } : {}),
            hostId: values['target-host']?.trim() || 'self',
            agent: targetAgent,
            ...(handlerSessionMode === 'new' ? {} : { threadId: targetThread!.trim() }),
            deliveryMode: (values['delivery-mode'] as EventDeliveryMode | undefined) ?? 'steer',
            onSteerUnavailable:
              (values['on-steer-unavailable'] as SteerUnavailablePolicy | undefined) ?? 'queue',
            ...(values.template ? { promptTemplate: values.template } : {}),
            includeActiveSnapshot: !values['no-snapshot'],
          },
          ...(values['debounce-ms'] !== undefined || values['cooldown-ms'] !== undefined
            ? {
                delivery: {
                  ...(values['debounce-ms'] !== undefined
                    ? { debounceMs: Number(values['debounce-ms']) }
                    : {}),
                  ...(values['cooldown-ms'] !== undefined
                    ? { cooldownMs: Number(values['cooldown-ms']) }
                    : {}),
                },
              }
            : {}),
        };
        const created = peerSelector
          ? await createPeerEventSubscription(activeRegistry, peerSelector, input)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.createEventSubscription(target, input);
            })();
        printBoundedJson({ operation: 'events:create', rule: created }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'update') {
        if (!values.id) {
          throw Object.assign(new Error('--id <ruleId> is required'), { code: 'ID_REQUIRED' });
        }
        const eventsList = splitCsv(values.events);
        const phasesList = splitCsv(values.phases);
        const sourceHosts = parseSourceHostsFlag(values['source-hosts']);
        const sourceAgents = splitCsv(values['source-agents']);
        const excludeThreads = splitCsv(values['exclude-threads']);
        const excludeTitles = splitCsv(values['exclude-titles']);
        const patch: UpdateEventSubscriptionInput = {
          ...(values.name ? { name: values.name } : {}),
          ...(values.description !== undefined ? { description: values.description } : {}),
          ...(values.disabled ? { enabled: false } : {}),
          ...(eventsList ||
          phasesList ||
          sourceHosts !== undefined ||
          sourceAgents ||
          excludeThreads ||
          excludeTitles
            ? {
                match: {
                  ...(eventsList ? { eventTypes: eventsList } : {}),
                  ...(phasesList ? { phases: phasesList } : {}),
                  ...(sourceHosts !== undefined ? { hosts: sourceHosts } : {}),
                  ...(sourceAgents ? { agents: sourceAgents } : {}),
                  ...(excludeThreads ? { excludeThreadIds: excludeThreads } : {}),
                  ...(excludeTitles ? { excludeTitlePatterns: excludeTitles } : {}),
                },
              }
            : {}),
          ...(values['target-host'] ||
          values['target-agent'] ||
          values['target-thread'] ||
          values['session-mode'] ||
          values['delivery-mode'] ||
          values['on-steer-unavailable'] ||
          values.template !== undefined ||
          values['no-snapshot']
            ? {
                handler: {
                  ...(values['session-mode']
                    ? { sessionMode: values['session-mode'].trim() as 'existing' | 'new' }
                    : {}),
                  ...(values['target-host'] ? { hostId: values['target-host'].trim() } : {}),
                  ...(values['target-agent']
                    ? { agent: values['target-agent'] as HubEventAgent }
                    : {}),
                  ...(values['target-thread'] ? { threadId: values['target-thread'].trim() } : {}),
                  ...(values['delivery-mode']
                    ? { deliveryMode: values['delivery-mode'] as EventDeliveryMode }
                    : {}),
                  ...(values['on-steer-unavailable']
                    ? {
                        onSteerUnavailable: values[
                          'on-steer-unavailable'
                        ] as SteerUnavailablePolicy,
                      }
                    : {}),
                  ...(values.template !== undefined ? { promptTemplate: values.template } : {}),
                  ...(values['no-snapshot'] ? { includeActiveSnapshot: false } : {}),
                },
              }
            : {}),
          ...(values['debounce-ms'] !== undefined || values['cooldown-ms'] !== undefined
            ? {
                delivery: {
                  ...(values['debounce-ms'] !== undefined
                    ? { debounceMs: Number(values['debounce-ms']) }
                    : {}),
                  ...(values['cooldown-ms'] !== undefined
                    ? { cooldownMs: Number(values['cooldown-ms']) }
                    : {}),
                },
              }
            : {}),
        };
        const updated = peerSelector
          ? await updatePeerEventSubscription(activeRegistry, peerSelector, values.id, patch)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.updateEventSubscription(target, values.id!, patch);
            })();
        printBoundedJson({ operation: 'events:update', rule: updated }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'enable' || sub === 'disable') {
        if (!values.id) {
          throw Object.assign(new Error('--id <ruleId> is required'), { code: 'ID_REQUIRED' });
        }
        const enabled = sub === 'enable';
        const updated = peerSelector
          ? await setPeerEventSubscriptionEnabled(activeRegistry, peerSelector, values.id, enabled)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.setEventSubscriptionEnabled(target, values.id!, enabled);
            })();
        printBoundedJson({ operation: `events:${sub}`, rule: updated }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'delete') {
        if (!values.id) {
          throw Object.assign(new Error('--id <ruleId> is required'), { code: 'ID_REQUIRED' });
        }
        const res = peerSelector
          ? await deletePeerEventSubscription(activeRegistry, peerSelector, values.id)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.deleteEventSubscription(target, values.id!);
            })();
        printBoundedJson({ operation: 'events:delete', ...res }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'deliveries') {
        const limit = values.limit ? Number(values.limit) : 20;
        const offset = values.offset ? Number(values.offset) : 0;
        const opts = {
          ...(values.id ? { ruleId: values.id } : {}),
          ...(Number.isFinite(limit) ? { limit } : {}),
          ...(Number.isFinite(offset) ? { offset } : {}),
        };
        const res = peerSelector
          ? await fetchPeerEventDeliveries(activeRegistry, peerSelector, opts)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.listEventDeliveries(target, opts);
            })();
        printBoundedJson({ operation: 'events:deliveries', ...res }, activeSecrets, stdout);
        return 0;
      }

      if (sub === 'test') {
        if (!values.id) {
          throw Object.assign(new Error('--id <ruleId> is required'), { code: 'ID_REQUIRED' });
        }
        const dryRun = values.send !== true;
        const effectiveOpId = values['operation-id'] ?? (dryRun ? undefined : randomUUID());
        const opts = {
          dryRun,
          ...(effectiveOpId ? { clientOperationId: effectiveOpId } : {}),
        };
        const res = peerSelector
          ? await testPeerEventSubscription(activeRegistry, peerSelector, values.id, opts)
          : await (async () => {
              const { client, target } = await resolveLocalAdmin();
              return await client.testEventSubscription(target, values.id!, opts);
            })();
        printBoundedJson(
          {
            operation: 'events:test',
            ...(effectiveOpId ? { operationId: effectiveOpId } : {}),
            ...res,
          },
          activeSecrets,
          stdout,
        );
        if (!dryRun && res.delivery) {
          if (res.delivery.status === 'outcome_unknown') return 2;
          if (res.delivery.status !== 'delivered') return 1;
        }
        return 0;
      }

      throw Object.assign(
        new Error(
          'Expected events subcommand: list | get | targets | create | update | enable | disable | delete | deliveries | test',
        ),
        { code: 'UNKNOWN_SUBCOMMAND' },
      );
    }

    if (cmd === 'transfer') {
      if (!peerSelector)
        throw Object.assign(new Error('--peer is required'), { code: 'PEER_REQUIRED' });
      if (sub === 'send' || sub === 'status' || sub === 'resume') {
        const res = await transferPeerFile(activeRegistry, peerSelector, {
          action: sub,
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(values.file ? { filePath: values.file } : {}),
          ...(values['media-type'] ? { mediaType: values['media-type'] } : {}),
        });
        printBoundedJson(res, activeSecrets, stdout);
        return res.status === 'completed' || sub === 'status' ? 0 : 2;
      }
      throw Object.assign(new Error('Expected transfer subcommand: send | status | resume'), {
        code: 'UNKNOWN_SUBCOMMAND',
      });
    }

    throw Object.assign(new Error(`Unknown command: ${cmd}`), { code: 'UNKNOWN_COMMAND' });
  } catch (error) {
    const err = error as Partial<PeerStructuredError> &
      NodeJS.ErrnoException & { workspace?: unknown };
    printBoundedJson(
      {
        status: 'failed',
        error: err.code ?? 'CLI_ERROR',
        ...(err.workspace ? { workspace: err.workspace } : {}),
        ...(typeof err.statusCode === 'number' ? { statusCode: err.statusCode } : {}),
        message: err.message,
        ...(typeof err.hint === 'string' ? { hint: err.hint } : {}),
      },
      activeSecrets,
      stdout,
    );
    return 1;
  } finally {
    if (envNetworkModeTouched) {
      if (prevEnvNetworkMode === undefined) delete process.env.AGENT_HUB_NETWORK_MODE;
      else process.env.AGENT_HUB_NETWORK_MODE = prevEnvNetworkMode;
    }
  }
}
