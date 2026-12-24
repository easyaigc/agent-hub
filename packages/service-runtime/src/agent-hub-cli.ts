import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseNetworkMode } from '@codex-manage/protocol';
import { SharedNetworkConfigStore, summarizeNetworkConfig } from './network-config.js';
import { UnifiedPeerRegistry } from './peer-registry.js';
import { discoverRelayRoomPeers } from './relay-client.js';
import {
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
  createPeerCodexThread,
  executePeerCodexQueuedMessage,
  fetchPeerAntigravityModels,
  fetchPeerAntigravityStatus,
  fetchPeerCodexCreationStatus,
  fetchPeerCodexHistory,
  fetchPeerCodexQueue,
  fetchPeerCodexReceipt,
  fetchPeerCodexWorkspace,
  listPeerAntigravityConversations,
  probeUnifiedPeer,
  sendPeerAntigravityMessage,
  sendPeerCodexMessage,
  setPeerAntigravityConversationArchived,
  setPeerCodexThreadArchived,
  transferPeerFile,
  type PeerStructuredError,
} from './peer-transport.js';

export const AGENT_HUB_CLI_VERSION = '0.4.3';
const MAX_CLI_OUTPUT_BYTES = 16 * 1024;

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
        typeof v === 'string'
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

const USAGE = [
  `Agent Hub Unified CLI v${AGENT_HUB_CLI_VERSION} (reads ~/.config/agent-hub/peers-v2.json + credentials-v2.json, zero Keychain prompts)`,
  '',
  'Commands:',
  '  agent-hub version',
  '  agent-hub network status',
  '  agent-hub relay discover [--timeout-ms <ms>]',
  '  agent-hub peers',
  '  agent-hub probe --peer <name|alias|hostId> [--agent codex|easywork] [--network-mode direct|relay|hybrid]',
  '  agent-hub easywork pair (--endpoint <https://host:4319> | --pairing-uri <easywork-host://pair?...>) [--code <6-digit>] [--alias <name>] [--allow-loopback] [--timeout-ms <ms>]',
  '  agent-hub easywork workspace --peer <name|alias|hostId> [--limit <n>] [--cursor <str>]',
  '  agent-hub easywork models --peer <name|alias|hostId>',
  '  agent-hub easywork history --peer <name|alias|hostId> --thread-id <id> [--limit <n>] [--before <cursor>]',
  '  agent-hub easywork approvals --peer <name|alias|hostId> --thread-id <id>',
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
  '  agent-hub antigravity models --peer <name|alias|hostId>  (see supportedEfforts for each model)',
  '  agent-hub antigravity list --peer <name|alias|hostId> [--limit <n>]',
  '  agent-hub antigravity create --peer <name|alias|hostId> (--text <str> | --text-file <path>) [--title <str>] [--model <id> [--effort <level>]] [--project-id <id>] [--operation-id <uuid>] [--wait] [--timeout-ms <ms>]',
  '  agent-hub antigravity send --peer <name|alias|hostId> [--mode auto|queue|next-turn] [--conversation-id <uuid>] [--title <str>] [--model <id> [--effort <level>]] [--as-system | --as-user] [--operation-id <uuid>] (--text <str> | --text-file <path>) [--wait] [--timeout-ms <ms>]',
  '  agent-hub antigravity archive --peer <name|alias|hostId> --conversation-id <uuid> [--operation-id <uuid>]',
  '  agent-hub antigravity unarchive --peer <name|alias|hostId> --conversation-id <uuid> [--operation-id <uuid>]',
  '  agent-hub codex workspace --peer <name|alias|hostId> [--limit <n>] [--offset <n>]',
  '  agent-hub codex history --peer <name|alias|hostId> --thread-id <id> [--limit <n>]',
  '  agent-hub codex create --peer <name|alias|hostId> [--project-id <id>] [--operation-id <uuid>] (--text <str> | --text-file <path>) [--effort <level>]',
  '  agent-hub codex create-status --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub codex send --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>] (--text <str> | --text-file <path>) [--mode auto|next-turn|queue|steer] [--expected-turn-id <id>] [--effort <level>]  (steer forbids --effort)',
  '  agent-hub codex queue --peer <name|alias|hostId> --thread-id <id>',
  '  agent-hub codex queue-execute --peer <name|alias|hostId> --thread-id <id> --queued-message-id <uuid> [--expected-turn-id <id>]  (reuses original item; forbids --effort)',
  '  agent-hub codex receipt --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub codex archive --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>]',
  '  agent-hub codex unarchive --peer <name|alias|hostId> --thread-id <id> [--operation-id <uuid>]',
  '  agent-hub transfer send --peer <name|alias|hostId> --file <path> [--operation-id <uuid>] [--media-type <mime>]',
  '  agent-hub transfer status --peer <name|alias|hostId> --operation-id <uuid>',
  '  agent-hub transfer resume --peer <name|alias|hostId> --operation-id <uuid>',
].join('\n');

export async function runAgentHubCli(
  argv: string[],
  options: {
    configDir?: string;
    stdout?: (line: string) => void;
  } = {},
): Promise<number> {
  const stdout = options.stdout ?? ((line: string) => console.log(line));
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
        'host-id': { type: 'string' },
        endpoint: { type: 'string' },
        'pairing-uri': { type: 'string' },
        code: { type: 'string' },
        alias: { type: 'string' },
        'allow-loopback': { type: 'boolean', default: false },
        'thread-id': { type: 'string' },
        'turn-id': { type: 'string' },
        'request-id': { type: 'string' },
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
        mode: { type: 'string' },
        'network-mode': { type: 'string' },
        'expected-turn-id': { type: 'string' },
        'permission-mode': { type: 'string' },
        effort: { type: 'string' },
        limit: { type: 'string' },
        offset: { type: 'string' },
        cursor: { type: 'string' },
        before: { type: 'string' },
        wait: { type: 'boolean', default: false },
        'timeout-ms': { type: 'string' },
        'config-dir': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    });

    const activeRegistry = values['config-dir']
      ? new UnifiedPeerRegistry(values['config-dir'])
      : registry;
    const netStore = new SharedNetworkConfigStore({ configDir: activeRegistry.configDir });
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
      const res = await probeUnifiedPeer(activeRegistry, resolvedPeer.id);
      printBoundedJson(
        {
          operation: 'probe',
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
          ...(values.limit ? { limit: Number(values.limit) } : {}),
          ...(values.cursor ? { cursor: values.cursor } : {}),
        });
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'models') {
        const res = await fetchEasyWorkModels(activeRegistry, peerSelector);
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'history') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const res = await fetchEasyWorkHistory(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          ...(values.limit ? { limit: Number(values.limit) } : {}),
          ...(values.before ? { before: values.before } : {}),
        });
        printBoundedJson(res, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'approvals') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const res = await fetchEasyWorkApprovals(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
        });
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
        const res = await createEasyWorkThread(activeRegistry, peerSelector, {
          ...(values['project-id'] ? { projectId: values['project-id'] } : {}),
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(text !== undefined ? { text } : {}),
          ...(values['permission-mode'] !== undefined
            ? { permissionMode: values['permission-mode'] }
            : {}),
          ...(values.model ? { model: values.model } : {}),
          ...(values.effort ? { effort: values.effort } : {}),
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
          ...(values.model ? { model: values.model } : {}),
          ...(values.effort ? { effort: values.effort } : {}),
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
          'Expected easywork subcommand: pair | workspace | models | history | approvals | approve | deny | create | send | stop | queue | receipt | archive | unarchive',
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
        (values['as-system'] || (sub !== 'create' && sub !== 'send'))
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
        const res = await fetchPeerAntigravityStatus(
          activeRegistry,
          peerSelector,
          values['operation-id'],
        );
        printBoundedJson({ operation: 'antigravity:status', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'list') {
        const limit = values.limit ? Number(values.limit) : undefined;
        const res = await listPeerAntigravityConversations(activeRegistry, peerSelector, {
          ...(limit && Number.isFinite(limit) ? { limit } : {}),
        });
        printBoundedJson(
          {
            operation: 'antigravity:list',
            ...res,
            count: res.conversations.length,
          },
          activeSecrets,
          stdout,
        );
        return 0;
      }
      if (sub === 'create') {
        const text = readMessageInput(values.text, values['text-file']);
        const timeoutMs = values['timeout-ms'] ? Number(values['timeout-ms']) : undefined;
        const res = await sendPeerAntigravityMessage(activeRegistry, peerSelector, {
          action: 'create',
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(values.title ? { title: values.title } : {}),
          ...(values.model ? { model: values.model } : {}),
          ...(values.effort !== undefined ? { effort: values.effort } : {}),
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
        if (mode !== 'auto' && mode !== 'queue' && mode !== 'next-turn') {
          throw Object.assign(new Error('Expected auto, queue or next-turn'), {
            code: 'INVALID_ARGUMENT',
          });
        }
        const asUser = !values['as-system'];
        const res = await sendPeerAntigravityMessage(activeRegistry, peerSelector, {
          action: 'send',
          ...(values['conversation-id'] ? { conversationId: values['conversation-id'] } : {}),
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          ...(values.title ? { title: values.title } : {}),
          ...(values.model ? { model: values.model } : {}),
          ...(values.effort !== undefined ? { effort: values.effort } : {}),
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
          },
          activeSecrets,
          stdout,
        );
        return delivery.exitCode;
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
          'Expected antigravity subcommand: status | models | list | create | send | archive | unarchive',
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
        const res = await fetchPeerCodexWorkspace(activeRegistry, peerSelector, {
          ...(values.limit ? { limit: Number(values.limit) } : {}),
          ...(values.offset ? { offset: Number(values.offset) } : {}),
        });
        printBoundedJson({ operation: 'codex:workspace', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'history') {
        if (!values['thread-id']) {
          throw Object.assign(new Error('--thread-id is required'), { code: 'THREAD_ID_REQUIRED' });
        }
        const res = await fetchPeerCodexHistory(activeRegistry, peerSelector, {
          threadId: values['thread-id'],
          ...(values.limit ? { limit: Number(values.limit) } : {}),
        });
        printBoundedJson({ operation: 'codex:history', ...res }, activeSecrets, stdout);
        return 0;
      }
      if (sub === 'create') {
        const text = readMessageInput(values.text, values['text-file']);
        const res = await createPeerCodexThread(activeRegistry, peerSelector, {
          ...(values['project-id'] ? { projectId: values['project-id'] } : {}),
          ...(values['operation-id'] ? { operationId: values['operation-id'] } : {}),
          text,
          ...(values.effort ? { effort: values.effort } : {}),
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
          'Expected codex subcommand: workspace | history | create | create-status | send | queue | queue-execute | receipt | archive | unarchive',
        ),
        {
          code: 'UNKNOWN_SUBCOMMAND',
        },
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
    const err = error as Partial<PeerStructuredError> & NodeJS.ErrnoException;
    printBoundedJson(
      {
        status: 'failed',
        error: err.code ?? 'CLI_ERROR',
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
