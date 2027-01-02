import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import {
  ATTENTION_STREAM_CAPABILITY,
  EVENT_SUBSCRIPTIONS_CAPABILITY,
  HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY,
  HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES,
  HOST_LOCAL_ADMIN_MAX_RESPONSE_BYTES,
  HOST_LOCAL_ADMIN_MODELS_CAPABILITY,
  HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
  machineRuntimeTargetKey,
  parseHostLocalAdminRequest,
  RECIPROCAL_PAIRING_CAPABILITY,
  SCHEDULED_TASKS_CAPABILITY,
  type AttentionSnapshotResult,
  type EventRoutingTargetsResult,
  type HostAccessGrantAgent,
  type HostAccessGrantType,
  type HostLocalAdminFileTransferConfigResult,
  type HostLocalAdminHealthResult,
  type HostLocalAdminMachineTarget,
  type HostLocalAdminModelsResult,
  type HostLocalAdminReceivedFileTransfersResult,
  type HostLocalAdminRequest,
  type HostLocalAdminResponse,
  type HostReciprocalBindingIssuedResult,
  type RelayRuntimeConfigSummary,
  type RelayRuntimeStatus,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import type { UpdateNetworkConfigInput } from '@codex-manage/service-runtime';
import {
  makePrivateDirectorySync,
  protectWindowsStateDirectory,
  RuntimeError,
} from '@codex-manage/codex-adapter';
import { codexPrivateMachineTarget } from './private-connection-contract.js';
import type { AccessGrantStore } from './access-grants.js';
import type { PrivateConnections } from './private-connections.js';
import type { ScheduledTaskEngine } from './scheduled-tasks.js';
import type { EventSubscriptionEngine } from './event-subscriptions.js';

export const HOST_LOCAL_ADMIN_CAPABILITIES = [
  'local-admin:v1',
  'private-connections:list:v1',
  'private-connections:revoke:v1',
  'access-grants:v1',
  RECIPROCAL_PAIRING_CAPABILITY,
  'relay-config:v1',
  SCHEDULED_TASKS_CAPABILITY,
  ATTENTION_STREAM_CAPABILITY,
  EVENT_SUBSCRIPTIONS_CAPABILITY,
  HOST_LOCAL_ADMIN_MODELS_CAPABILITY,
  HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY,
] as const;

export function resolveHostLocalAdminEndpoint(directory: string, hostId: string): string {
  if (process.platform === 'win32') {
    const digest = createHash('sha256').update(hostId).digest('hex').slice(0, 24);
    return `\\\\.\\pipe\\agent-hub-host-admin-${digest}`;
  }
  const direct = join(directory, 'local-admin-v1.sock');
  // macOS sockaddr_un.sun_path hard limit is 104 bytes; fall back to a short UID-owned 0700 private dir.
  if (Buffer.byteLength(direct, 'utf8') < 100) return direct;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const hash = createHash('sha256').update(directory).digest('hex').slice(0, 16);
  return join('/tmp', `ah-${uid}-${hash}`, 'a.sock');
}

function assertPosixPrivateDir(dirPath: string): void {
  if (process.platform === 'win32') return;
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Local admin IPC directory must be a real directory');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (uid >= 0 && stat.uid !== uid) {
    throw new Error('Local admin IPC directory owner mismatch');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error('Local admin IPC directory must not be group/world accessible');
  }
}

function assertPosixPrivateSocket(socketPath: string): void {
  if (process.platform === 'win32') return;
  assertPosixPrivateDir(dirname(socketPath));
  const stat = lstatSync(socketPath);
  if (!stat.isSocket() || stat.isSymbolicLink()) {
    throw new Error('Local admin IPC endpoint must be a Unix domain socket');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (uid >= 0 && stat.uid !== uid) {
    throw new Error('Local admin IPC socket owner mismatch');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error('Local admin IPC socket must not be group/world accessible');
  }
}

export interface HostLocalAdminServerHandle {
  endpoint: string;
  generation: string;
  close: () => void;
}

export interface HostLocalAdminRelayController {
  getConfig: () => RelayRuntimeConfigSummary;
  setConfig: (input: UpdateNetworkConfigInput) => Promise<{
    persistedRevision: number;
    config: RelayRuntimeConfigSummary;
    status: RelayRuntimeStatus;
  }>;
  getStatus: () => RelayRuntimeStatus;
}

export interface HostLocalAdminReciprocalIssuer {
  issueReciprocalBinding: (input: {
    clientOperationId: string;
    peerTarget: HostLocalAdminMachineTarget;
    peerPublicKey: string;
    challengeId: string;
    challengeNonce: string;
    grantType: HostAccessGrantType;
    allowedAgents: readonly HostAccessGrantAgent[];
    expiresAt: string | null;
    label?: string;
    peerName?: string;
  }) => Promise<HostReciprocalBindingIssuedResult>;
}

export interface HostLocalAdminModelsProvider {
  listModels: () => Promise<HostLocalAdminModelsResult>;
}

export interface HostLocalAdminFileTransfersController {
  getConfig: () => Promise<HostLocalAdminFileTransferConfigResult>;
  setConfig: (receiveDirectory: string | null) => Promise<HostLocalAdminFileTransferConfigResult>;
  listReceived: (limit?: number) => Promise<HostLocalAdminReceivedFileTransfersResult>;
}

/**
 * Authoritative same-process local admin IPC server for Host Desktop Manager.
 * macOS/POSIX binds a 0600 Unix socket inside the 0700 private state dir.
 * Windows binds a per-Host named pipe constrained by the helper/current user session.
 */
export async function startHostLocalAdminServer(options: {
  directory: string;
  connections: PrivateConnections;
  grants?: AccessGrantStore;
  reciprocal?: HostLocalAdminReciprocalIssuer;
  relay?: HostLocalAdminRelayController;
  scheduledTasks?: ScheduledTaskEngine;
  eventSubscriptions?: {
    engine: EventSubscriptionEngine;
    getAttentionSnapshot: (includeRemote?: boolean) => Promise<AttentionSnapshotResult>;
    listRoutingTargets: () => Promise<EventRoutingTargetsResult>;
  };
  models?: HostLocalAdminModelsProvider;
  fileTransfers?: HostLocalAdminFileTransfersController;
  target: () => RuntimeTarget;
  endpoint?: string | undefined;
}): Promise<HostLocalAdminServerHandle> {
  const initialTarget = options.target();
  const endpoint =
    options.endpoint ?? resolveHostLocalAdminEndpoint(options.directory, initialTarget.hostId);
  const generation = randomUUID();

  if (process.platform !== 'win32') {
    makePrivateDirectorySync(dirname(endpoint));
    assertPosixPrivateDir(dirname(endpoint));
    if (existsSync(endpoint)) {
      const existing = lstatSync(endpoint);
      const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
      if (!existing.isSocket() || (uid >= 0 && existing.uid !== uid)) {
        throw new Error('Refusing to overwrite non-owned local admin socket path');
      }
      unlinkSync(endpoint);
    }
  } else {
    makePrivateDirectorySync(options.directory);
    protectWindowsStateDirectory(options.directory);
  }

  const sockets = new Set<Socket>();
  const handleRequest = async (raw: string): Promise<HostLocalAdminResponse> => {
    let requestId = 'unknown';
    try {
      const parsedJson: unknown = JSON.parse(raw);
      if (
        parsedJson &&
        typeof parsedJson === 'object' &&
        !Array.isArray(parsedJson) &&
        typeof (parsedJson as Record<string, unknown>).requestId === 'string'
      ) {
        requestId = (parsedJson as Record<string, unknown>).requestId as string;
      }
      const req: HostLocalAdminRequest = parseHostLocalAdminRequest(parsedJson);
      requestId = req.requestId;
      const currentTarget = options.target();
      const machineTarget = codexPrivateMachineTarget(currentTarget);

      if (req.operation === 'health') {
        const caps = HOST_LOCAL_ADMIN_CAPABILITIES.filter((c) => {
          if (c === 'access-grants:v1' && !options.grants) return false;
          if (c === RECIPROCAL_PAIRING_CAPABILITY && !options.reciprocal) return false;
          if (c === 'relay-config:v1' && !options.relay) return false;
          if (c === SCHEDULED_TASKS_CAPABILITY && !options.scheduledTasks) return false;
          if (
            (c === ATTENTION_STREAM_CAPABILITY || c === EVENT_SUBSCRIPTIONS_CAPABILITY) &&
            !options.eventSubscriptions
          )
            return false;
          if (c === HOST_LOCAL_ADMIN_MODELS_CAPABILITY && !options.models) return false;
          if (c === HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY && !options.fileTransfers)
            return false;
          return true;
        });
        const result: HostLocalAdminHealthResult = {
          protocolVersion: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          hostId: currentTarget.hostId,
          pid: process.pid,
          runtimeDirectory: import.meta.dirname,
          generation,
          target: machineTarget,
          capabilities: caps,
          checkedAt: new Date().toISOString(),
        };
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result,
        };
      }

      if (machineRuntimeTargetKey(req.target) !== machineRuntimeTargetKey(currentTarget)) {
        throw new RuntimeError(409, '连接目标已变化', 'TARGET_MISMATCH');
      }

      if (req.operation === 'listBindings') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: {
            target: machineTarget,
            bindings: options.connections.list(currentTarget),
            checkedAt: new Date().toISOString(),
          },
        };
      }
      if (req.operation === 'getBinding') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.status(
            { target: req.target, publicKeySha256: req.publicKeySha256 },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'revokeBinding') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.revoke(
            {
              target: req.target,
              publicKeySha256: req.publicKeySha256,
              clientOperationId: req.clientOperationId,
            },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'getRevokeReceipt') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.operation(
            { target: req.target, clientOperationId: req.clientOperationId },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'updateBindingExpiry') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.updateBindingExpiry(
            req.publicKeySha256,
            req.expiresAt,
            currentTarget,
          ),
        };
      }
      if (
        req.operation === 'listScheduledTasks' ||
        req.operation === 'getScheduledTask' ||
        req.operation === 'createScheduledTask' ||
        req.operation === 'updateScheduledTask' ||
        req.operation === 'deleteScheduledTask' ||
        req.operation === 'setScheduledTaskEnabled' ||
        req.operation === 'runScheduledTask' ||
        req.operation === 'listScheduledTaskRuns' ||
        req.operation === 'reportScheduledTaskRun' ||
        req.operation === 'getScheduledTaskCalendar'
      ) {
        if (!options.scheduledTasks) {
          throw new RuntimeError(501, '此 Host 未启用定时任务能力', 'SCHEDULED_TASKS_UNSUPPORTED');
        }
        if (req.operation === 'listScheduledTasks') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: options.scheduledTasks.listTasks(),
          };
        }
        if (req.operation === 'getScheduledTask') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: options.scheduledTasks.getTask(req.scheduleId),
          };
        }
        if (req.operation === 'createScheduledTask') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: options.scheduledTasks.createTask(req.input),
          };
        }
        if (req.operation === 'updateScheduledTask') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: options.scheduledTasks.updateTask(req.scheduleId, req.patch),
          };
        }
        if (req.operation === 'deleteScheduledTask') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: options.scheduledTasks.deleteTask(req.scheduleId),
          };
        }
        if (req.operation === 'setScheduledTaskEnabled') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: options.scheduledTasks.setTaskEnabled(req.scheduleId, req.enabled),
          };
        }
        if (req.operation === 'runScheduledTask') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: await options.scheduledTasks.runTaskNow({
              scheduleId: req.scheduleId,
              ...(req.clientOperationId ? { clientOperationId: req.clientOperationId } : {}),
              ...(req.triggerSource ? { triggerSource: req.triggerSource } : {}),
            }),
          };
        }
        if (req.operation === 'listScheduledTaskRuns') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: options.scheduledTasks.listRuns(req.scheduleId, req.limit),
          };
        }
        if (req.operation === 'reportScheduledTaskRun') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: await options.scheduledTasks.reportRun(req.report),
          };
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.scheduledTasks.getCalendar({
            range: req.range,
            ...(req.date ? { date: req.date } : {}),
            ...(req.includePaused !== undefined ? { includePaused: req.includePaused } : {}),
          }),
        };
      }
      if (req.operation === 'issueReciprocalBinding') {
        if (!options.reciprocal) {
          throw new RuntimeError(501, '当前 Host 未启用双向互配能力', 'RECIPROCAL_UNSUPPORTED');
        }
        if (req.peerTarget.hostId === currentTarget.hostId) {
          throw new RuntimeError(400, '不可向本机自身签发反向绑定', 'SELF_RECIPROCAL_FORBIDDEN');
        }
        const issued = await options.reciprocal.issueReciprocalBinding({
          clientOperationId: req.clientOperationId,
          peerTarget: req.peerTarget,
          peerPublicKey: req.peerPublicKey,
          challengeId: req.challengeId,
          challengeNonce: req.challengeNonce,
          grantType: req.grantType,
          allowedAgents: req.allowedAgents,
          expiresAt: req.expiresAt ?? null,
          ...(req.label ? { label: req.label } : {}),
          ...(req.peerName ? { peerName: req.peerName } : {}),
        });
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: issued,
        };
      }
      if (req.operation === 'listModels') {
        if (!options.models) {
          throw new RuntimeError(501, '此 Host 未启用本机模型目录能力', 'MODELS_UNSUPPORTED');
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: await options.models.listModels(),
        };
      }
      if (req.operation === 'getFileTransferConfig') {
        if (!options.fileTransfers) {
          throw new RuntimeError(
            501,
            '此 Host 未启用文件保存目录配置能力',
            'FILE_TRANSFERS_CONFIG_UNSUPPORTED',
          );
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: await options.fileTransfers.getConfig(),
        };
      }
      if (req.operation === 'setFileTransferConfig') {
        if (!options.fileTransfers) {
          throw new RuntimeError(
            501,
            '此 Host 未启用文件保存目录配置能力',
            'FILE_TRANSFERS_CONFIG_UNSUPPORTED',
          );
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: await options.fileTransfers.setConfig(req.receiveDirectory),
        };
      }
      if (req.operation === 'listReceivedFileTransfers') {
        if (!options.fileTransfers) {
          throw new RuntimeError(
            501,
            '此 Host 未启用已接收文件列表能力',
            'FILE_TRANSFERS_CONFIG_UNSUPPORTED',
          );
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: await options.fileTransfers.listReceived(req.limit),
        };
      }
      if (
        req.operation === 'listEventSubscriptions' ||
        req.operation === 'getEventSubscription' ||
        req.operation === 'createEventSubscription' ||
        req.operation === 'updateEventSubscription' ||
        req.operation === 'deleteEventSubscription' ||
        req.operation === 'setEventSubscriptionEnabled' ||
        req.operation === 'listEventDeliveries' ||
        req.operation === 'testEventSubscription' ||
        req.operation === 'getAttentionSnapshot' ||
        req.operation === 'listEventRoutingTargets'
      ) {
        if (!options.eventSubscriptions) {
          throw new RuntimeError(
            501,
            '此 Host 未启用事件订阅与路由引擎',
            'EVENT_SUBSCRIPTIONS_UNSUPPORTED',
          );
        }
        const { engine, getAttentionSnapshot, listRoutingTargets } = options.eventSubscriptions;
        const localCaller = { isLocalOwner: true as const };
        if (req.operation === 'listEventSubscriptions') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: engine.listRules(localCaller),
          };
        }
        if (req.operation === 'getEventSubscription') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: engine.getRule(req.ruleId, localCaller),
          };
        }
        if (req.operation === 'createEventSubscription') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: engine.createRule(req.input, localCaller),
          };
        }
        if (req.operation === 'updateEventSubscription') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: engine.updateRule(req.ruleId, req.patch, localCaller),
          };
        }
        if (req.operation === 'deleteEventSubscription') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: engine.deleteRule(req.ruleId, localCaller),
          };
        }
        if (req.operation === 'setEventSubscriptionEnabled') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: engine.setRuleEnabled(req.ruleId, req.enabled, localCaller),
          };
        }
        if (req.operation === 'listEventDeliveries') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: engine.listDeliveries(
              {
                ...(req.ruleId ? { ruleId: req.ruleId } : {}),
                ...(req.limit !== undefined ? { limit: req.limit } : {}),
                ...(req.offset !== undefined ? { offset: req.offset } : {}),
              },
              localCaller,
            ),
          };
        }
        if (req.operation === 'testEventSubscription') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: await engine.testRule(
              req.ruleId,
              {
                ...(req.dryRun !== undefined ? { dryRun: req.dryRun } : {}),
                ...(req.clientOperationId ? { clientOperationId: req.clientOperationId } : {}),
              },
              localCaller,
            ),
          };
        }
        if (req.operation === 'getAttentionSnapshot') {
          return {
            version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
            requestId,
            ok: true,
            result: await getAttentionSnapshot(req.includeRemote),
          };
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: await listRoutingTargets(),
        };
      }
      if (!options.grants) {
        throw new RuntimeError(501, '当前 Host 未启用授权码管理能力', 'ACCESS_GRANTS_UNSUPPORTED');
      }
      if (req.operation === 'createGrant') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.grants.create(
            {
              grantType: req.grantType,
              allowedAgents: req.allowedAgents,
              ...(req.direction !== undefined ? { direction: req.direction } : {}),
              ...(req.label ? { label: req.label } : {}),
              ...(req.accessExpiresAt !== undefined
                ? { accessExpiresAt: req.accessExpiresAt }
                : {}),
              ...(req.claimExpiresAt !== undefined ? { claimExpiresAt: req.claimExpiresAt } : {}),
              ...(req.maxClaims !== undefined ? { maxClaims: req.maxClaims } : {}),
            },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'listGrants') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: {
            target: machineTarget,
            grants: options.grants.list(currentTarget),
            checkedAt: new Date().toISOString(),
          },
        };
      }
      if (req.operation === 'updateGrantExpiry') {
        const updated = options.grants.updateExpiry(
          req.grantId,
          req.accessExpiresAt,
          currentTarget,
        );
        options.connections.updateGrantBindingsExpiry(
          req.grantId,
          req.accessExpiresAt,
          currentTarget,
        );
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: updated,
        };
      }
      if (req.operation === 'revokeGrant') {
        const revoked = options.grants.revoke(req.grantId, currentTarget);
        options.connections.revokeByGrantId(req.grantId, currentTarget);
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: revoked,
        };
      }
      if (req.operation === 'getRelayConfig') {
        if (!options.relay) {
          throw new RuntimeError(501, '此 Host 未启用中继配置能力', 'RELAY_CONFIG_UNSUPPORTED');
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.relay.getConfig(),
        };
      }
      if (req.operation === 'getRelayStatus') {
        if (!options.relay) {
          throw new RuntimeError(501, '此 Host 未启用中继配置能力', 'RELAY_CONFIG_UNSUPPORTED');
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.relay.getStatus(),
        };
      }
      if (req.operation === 'setRelayConfig') {
        if (!options.relay) {
          throw new RuntimeError(501, '此 Host 未启用中继配置能力', 'RELAY_CONFIG_UNSUPPORTED');
        }
        const updated = await options.relay.setConfig({
          expectedRevision: req.expectedRevision,
          networkMode: req.networkMode,
          ...(req.relayUrl !== undefined ? { relayUrl: req.relayUrl } : {}),
          ...(req.roomSecret !== undefined ? { roomSecret: req.roomSecret } : {}),
          ...(req.accessToken !== undefined ? { accessToken: req.accessToken } : {}),
          ...(req.p2pEnabled !== undefined ? { p2pEnabled: req.p2pEnabled } : {}),
          ...(req.allowLoopbackHttp !== undefined
            ? { allowLoopbackHttp: req.allowLoopbackHttp }
            : {}),
          ...(req.allowPrivateHttps !== undefined
            ? { allowPrivateHttps: req.allowPrivateHttps }
            : {}),
        });
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: updated,
        };
      }
      if (req.operation === 'pruneGrants') {
        if (!options.grants) {
          throw new RuntimeError(501, '此 Host 未启用授权码能力', 'ACCESS_GRANTS_UNSUPPORTED');
        }
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.grants.prune(currentTarget),
        };
      }
      throw new RuntimeError(400, '无效本机管理请求');
    } catch (error) {
      if (error instanceof RuntimeError) {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: false,
          status: error.status,
          code: error.code ?? 'LOCAL_ADMIN_ERROR',
          message: error.message,
        };
      }
      const errStatus =
        typeof (error as { status?: unknown })?.status === 'number'
          ? (error as { status: number }).status
          : 400;
      const errCode =
        typeof (error as { code?: unknown })?.code === 'string'
          ? (error as { code: string }).code
          : 'INVALID_LOCAL_ADMIN_REQUEST';
      return {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId,
        ok: false,
        status: errStatus,
        code: errCode,
        message: error instanceof Error ? error.message : '无效本机管理请求',
      };
    }
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(35_000);
    let buffer = Buffer.alloc(0);
    let requestLocked = false;
    let handled = false;
    const finish = (response: HostLocalAdminResponse) => {
      if (handled) return;
      handled = true;
      if (!socket.destroyed) socket.end(JSON.stringify(response) + '\n');
    };
    socket.on('timeout', () => {
      socket.destroy();
    });
    socket.on('data', (chunk) => {
      if (handled || requestLocked) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES) {
        requestLocked = true;
        finish({
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId: 'unknown',
          ok: false,
          status: 413,
          code: 'MESSAGE_TOO_LARGE',
          message: '本机管理请求超出长度限制',
        });
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      // Lock single-request state BEFORE awaiting async handlers to prevent re-entrant dispatch.
      requestLocked = true;
      const line = buffer.subarray(0, newline).toString('utf8');
      void handleRequest(line).then(finish);
    });
    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(endpoint, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  if (process.platform !== 'win32') {
    chmodSync(endpoint, 0o600);
    assertPosixPrivateSocket(endpoint);
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    server.close();
    if (process.platform !== 'win32') {
      try {
        const stat = lstatSync(endpoint);
        if (stat.isSocket()) unlinkSync(endpoint);
      } catch {
        /* Socket already cleaned up. */
      }
    }
  };

  return { endpoint, generation, close };
}

/**
 * Local IPC client verifying endpoint ownership/type before transmitting a request.
 * Throws `{ code: 'LEGACY_HOST_ADMIN_UNAVAILABLE' }` when socket/pipe is absent.
 */
export async function callHostLocalAdmin(
  endpoint: string,
  request: HostLocalAdminRequest,
  options: { timeoutMs?: number } = {},
): Promise<HostLocalAdminResponse> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (process.platform !== 'win32') {
    if (!existsSync(endpoint)) {
      throw Object.assign(new Error('此 Host 版本不提供本机授权列表'), {
        code: 'LEGACY_HOST_ADMIN_UNAVAILABLE',
      });
    }
    assertPosixPrivateSocket(endpoint);
  }

  const payload = JSON.stringify(request) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES) {
    throw new Error('Local admin request exceeds size limit');
  }

  return await new Promise<HostLocalAdminResponse>((resolveResponse, rejectResponse) => {
    let settled = false;
    const socket = createConnection(endpoint);
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectResponse(
        Object.assign(new Error('本机管理 IPC 响应超时'), { code: 'LOCAL_ADMIN_TIMEOUT' }),
      );
    }, timeoutMs);

    const done = (error?: Error, value?: HostLocalAdminResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) rejectResponse(error);
      else resolveResponse(value!);
    };

    socket.on('connect', () => {
      socket.write(payload);
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > HOST_LOCAL_ADMIN_MAX_RESPONSE_BYTES) {
        done(new Error('Local admin response exceeds size limit'));
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      try {
        const parsed = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
        done(undefined, parsed as HostLocalAdminResponse);
      } catch (error) {
        done(error instanceof Error ? error : new Error('Invalid local admin JSON'));
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        done(
          Object.assign(new Error('此 Host 版本不提供本机授权列表'), {
            code: 'LEGACY_HOST_ADMIN_UNAVAILABLE',
          }),
        );
        return;
      }
      done(error);
    });
    socket.on('end', () => {
      if (!settled) done(new Error('Local admin connection closed before response'));
    });
  });
}
