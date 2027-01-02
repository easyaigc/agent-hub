import type { RuntimeTarget } from './agent-management.js';
import type { CodexPrivateConnectionReply } from './codex-private-connection.js';
import {
  assertStrongRoomSecret,
  canonicalRelayOrigin,
  parseNetworkMode,
  type NetworkMode,
  type RelayRuntimeConfigSummary,
  type RelayRuntimeStatus,
} from './relay-transport.js';
import {
  parseCreateScheduledTaskInput,
  parseReportScheduledTaskRunInput,
  parseUpdateScheduledTaskInput,
  type CreateScheduledTaskInput,
  type ReportScheduledTaskRunInput,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
  type ScheduledTasksCalendarResult,
  type ScheduledTasksListResult,
  type ScheduledTaskTriggerSource,
  type UpdateScheduledTaskInput,
} from './scheduled-tasks.js';
import {
  isValidEventSubscriptionRuleId,
  parseCreateEventSubscriptionInput,
  parseUpdateEventSubscriptionInput,
  type AttentionSnapshotResult,
  type CreateEventSubscriptionInput,
  type EventDeliveriesListResult,
  type EventRoutingTargetsResult,
  type EventSubscriptionRule,
  type EventSubscriptionsListResult,
  type NormalizedEventSubscriptionCreate,
  type NormalizedEventSubscriptionUpdate,
  type TestEventSubscriptionResult,
  type UpdateEventSubscriptionInput,
} from './event-subscriptions.js';

/** Versioned local Host management IPC contract, distinct from mobile business routes. */
export const HOST_LOCAL_ADMIN_PROTOCOL_VERSION = 1 as const;
export const HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES = 65_536;
export const HOST_LOCAL_ADMIN_MAX_RESPONSE_BYTES = 524_288;
export const HOST_LIFECYCLE_INTENT_VERSION = 1 as const;

export type HostLocalAdminMachineTarget = Pick<
  RuntimeTarget,
  'agentId' | 'hostId' | 'workspaceId' | 'runtimeId'
>;

export type HostAccessGrantAgent = 'codex' | 'antigravity';
export type HostAccessGrantType = 'permanent' | 'temporary';
export type HostAccessGrantDirection = 'bidirectional' | 'unidirectional';
export type HostAccessGrantStatus = 'pending' | 'active' | 'expired' | 'revoked';

export const RECIPROCAL_PAIRING_CAPABILITY = 'private-connections:reciprocal:v1' as const;
export const HOST_LOCAL_ADMIN_MODELS_CAPABILITY = 'models:read:v1' as const;
export const HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY = 'file-transfers-config:v1' as const;

export interface HostLocalAdminFileTransferConfigResult {
  effectiveDirectory: string;
  configuredDirectory: string | null;
  defaultDirectory: string;
  overriddenByEnv: boolean;
  writable: boolean;
  checkedAt: string;
  error?: string;
}

export interface HostLocalAdminReceivedFileTransferItem {
  id: string;
  hostId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  phase: 'prepared' | 'completed';
  destinationPath: string;
  createdAt: string;
  fileExists: boolean;
  sourceAgent: 'codex' | 'antigravity';
}

export interface HostLocalAdminReceivedFileTransfersResult {
  effectiveDirectory: string;
  checkedAt: string;
  files: readonly HostLocalAdminReceivedFileTransferItem[];
}

export interface HostLocalAdminModelOption {
  id: string;
  name: string;
  isDefault: boolean;
  defaultEffort: string | null;
  supportedEfforts: readonly string[];
}

export interface HostLocalAdminModelsResult {
  checkedAt: string;
  codex: {
    ready: boolean;
    models: readonly HostLocalAdminModelOption[];
    error?: string;
  };
  antigravity: {
    ready: boolean;
    mode?: 'machine-v2' | 'bound-v1';
    models: readonly HostLocalAdminModelOption[];
    error?: string;
  };
}

export interface HostAccessGrantSummary {
  grantId: string;
  label?: string;
  grantType: HostAccessGrantType;
  direction: HostAccessGrantDirection;
  codePrefix: string;
  allowedAgents: readonly HostAccessGrantAgent[];
  /** Null means unlimited devices can claim this grant (multi-device temporary sharing). */
  maxClaims: number | null;
  claimedCount: number;
  boundDeviceShas: readonly string[];
  createdAt: string;
  claimExpiresAt: string | null;
  accessExpiresAt: string | null;
  revoked: boolean;
  revokedAt?: string;
  status: HostAccessGrantStatus;
}

export interface HostAccessGrantCreatedResult {
  grant: HostAccessGrantSummary;
  /** One-time plaintext authorization code (never persisted on disk). */
  code: string;
}

export interface HostLocalAdminBindingSummary {
  target: HostLocalAdminMachineTarget;
  publicKeySha256: string;
  revoked: boolean;
  hostKeyAuthorized: boolean;
  grantId?: string;
  grantType?: HostAccessGrantType;
  grantDirection?: HostAccessGrantDirection;
  grantLabel?: string;
  allowedAgents?: readonly HostAccessGrantAgent[];
  expiresAt?: string | null;
  expired?: boolean;
  reciprocalPeerId?: string;
  reciprocalOrigin?: 'issued_via_reciprocal';
}

export interface ReciprocalPeerDescriptor {
  name: string;
  platform: 'darwin' | 'win32' | 'linux' | 'unknown';
  target: HostLocalAdminMachineTarget;
  fingerprint: string;
  certPem: string;
  endpoints: readonly string[];
  supportsAntigravity: boolean;
  relayRoomId?: string;
}

export interface HostReciprocalBindingIssuedResult {
  peer: ReciprocalPeerDescriptor;
  reply: CodexPrivateConnectionReply;
  identityProof: string;
  binding: HostLocalAdminBindingSummary;
  createdNewBinding: boolean;
}

export interface HostLocalAdminRevokeReceipt {
  clientOperationId: string;
  inputSha256: string;
  state: 'confirmed';
  binding: HostLocalAdminBindingSummary;
}

export interface HostLocalAdminUnknownReceipt {
  clientOperationId: string;
  inputSha256: string;
  state: 'unknown';
}

export interface HostLocalAdminHealthResult {
  protocolVersion: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
  hostId: string;
  pid: number;
  runtimeDirectory?: string;
  generation: string;
  target: HostLocalAdminMachineTarget;
  capabilities: readonly string[];
  checkedAt: string;
}

export type HostLocalAdminRequest =
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'health';
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listBindings';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getBinding';
      target: HostLocalAdminMachineTarget;
      publicKeySha256: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'revokeBinding';
      target: HostLocalAdminMachineTarget;
      publicKeySha256: string;
      clientOperationId: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getRevokeReceipt';
      target: HostLocalAdminMachineTarget;
      clientOperationId: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'createGrant';
      target: HostLocalAdminMachineTarget;
      grantType: HostAccessGrantType;
      allowedAgents: readonly HostAccessGrantAgent[];
      direction?: HostAccessGrantDirection;
      label?: string;
      accessExpiresAt?: string | null;
      claimExpiresAt?: string | null;
      maxClaims?: number | null;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'issueReciprocalBinding';
      target: HostLocalAdminMachineTarget;
      clientOperationId: string;
      peerTarget: HostLocalAdminMachineTarget;
      peerPublicKey: string;
      challengeId: string;
      challengeNonce: string;
      grantType: HostAccessGrantType;
      allowedAgents: readonly HostAccessGrantAgent[];
      expiresAt?: string | null;
      label?: string;
      peerName?: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listGrants';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'updateGrantExpiry';
      target: HostLocalAdminMachineTarget;
      grantId: string;
      accessExpiresAt: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'revokeGrant';
      target: HostLocalAdminMachineTarget;
      grantId: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'pruneGrants';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'updateBindingExpiry';
      target: HostLocalAdminMachineTarget;
      publicKeySha256: string;
      expiresAt: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getRelayConfig';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'setRelayConfig';
      target: HostLocalAdminMachineTarget;
      expectedRevision: number;
      networkMode: NetworkMode;
      relayUrl?: string | null;
      roomSecret?: string | null;
      accessToken?: string | null;
      p2pEnabled?: boolean;
      allowLoopbackHttp?: boolean;
      allowPrivateHttps?: boolean;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getRelayStatus';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listScheduledTasks';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getScheduledTask';
      target: HostLocalAdminMachineTarget;
      scheduleId: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'createScheduledTask';
      target: HostLocalAdminMachineTarget;
      input: CreateScheduledTaskInput;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'updateScheduledTask';
      target: HostLocalAdminMachineTarget;
      scheduleId: string;
      patch: UpdateScheduledTaskInput;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'deleteScheduledTask';
      target: HostLocalAdminMachineTarget;
      scheduleId: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'setScheduledTaskEnabled';
      target: HostLocalAdminMachineTarget;
      scheduleId: string;
      enabled: boolean;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'runScheduledTask';
      target: HostLocalAdminMachineTarget;
      scheduleId: string;
      clientOperationId?: string;
      triggerSource?: ScheduledTaskTriggerSource;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listScheduledTaskRuns';
      target: HostLocalAdminMachineTarget;
      scheduleId: string;
      limit?: number;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'reportScheduledTaskRun';
      target: HostLocalAdminMachineTarget;
      report: ReportScheduledTaskRunInput;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getScheduledTaskCalendar';
      target: HostLocalAdminMachineTarget;
      range: 'day' | 'week' | 'month';
      date?: string;
      includePaused?: boolean;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listModels';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getFileTransferConfig';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'setFileTransferConfig';
      target: HostLocalAdminMachineTarget;
      receiveDirectory: string | null;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listReceivedFileTransfers';
      target: HostLocalAdminMachineTarget;
      limit?: number;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listEventSubscriptions';
      target: HostLocalAdminMachineTarget;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getEventSubscription';
      target: HostLocalAdminMachineTarget;
      ruleId: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'createEventSubscription';
      target: HostLocalAdminMachineTarget;
      input: CreateEventSubscriptionInput | NormalizedEventSubscriptionCreate;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'updateEventSubscription';
      target: HostLocalAdminMachineTarget;
      ruleId: string;
      patch: UpdateEventSubscriptionInput | NormalizedEventSubscriptionUpdate;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'deleteEventSubscription';
      target: HostLocalAdminMachineTarget;
      ruleId: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'setEventSubscriptionEnabled';
      target: HostLocalAdminMachineTarget;
      ruleId: string;
      enabled: boolean;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listEventDeliveries';
      target: HostLocalAdminMachineTarget;
      ruleId?: string;
      limit?: number;
      offset?: number;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'testEventSubscription';
      target: HostLocalAdminMachineTarget;
      ruleId: string;
      dryRun?: boolean;
      clientOperationId?: string;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'getAttentionSnapshot';
      target: HostLocalAdminMachineTarget;
      includeRemote?: boolean;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      operation: 'listEventRoutingTargets';
      target: HostLocalAdminMachineTarget;
    };

export type HostLocalAdminResponse =
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      ok: true;
      result:
        | HostLocalAdminHealthResult
        | {
            target: HostLocalAdminMachineTarget;
            bindings: readonly HostLocalAdminBindingSummary[];
            checkedAt: string;
          }
        | HostLocalAdminBindingSummary
        | HostLocalAdminRevokeReceipt
        | HostLocalAdminUnknownReceipt
        | HostAccessGrantCreatedResult
        | HostReciprocalBindingIssuedResult
        | {
            target: HostLocalAdminMachineTarget;
            grants: readonly HostAccessGrantSummary[];
            checkedAt: string;
          }
        | HostAccessGrantSummary
        | { removedCount: number }
        | RelayRuntimeConfigSummary
        | {
            persistedRevision: number;
            config: RelayRuntimeConfigSummary;
            status: RelayRuntimeStatus;
          }
        | RelayRuntimeStatus
        | ScheduledTasksListResult
        | ScheduledTaskRecord
        | ScheduledTaskRunRecord
        | ScheduledTasksCalendarResult
        | { deleted: boolean; scheduleId: string }
        | { scheduleId: string; runs: readonly ScheduledTaskRunRecord[] }
        | HostLocalAdminModelsResult
        | HostLocalAdminFileTransferConfigResult
        | HostLocalAdminReceivedFileTransfersResult
        | EventSubscriptionsListResult
        | EventSubscriptionRule
        | { deleted: boolean; ruleId: string }
        | EventDeliveriesListResult
        | TestEventSubscriptionResult
        | AttentionSnapshotResult
        | EventRoutingTargetsResult;
    }
  | {
      version: typeof HOST_LOCAL_ADMIN_PROTOCOL_VERSION;
      requestId: string;
      ok: false;
      status: number;
      code: string;
      message: string;
    };

export type HostServiceState =
  | 'uninstalled'
  | 'configuring'
  | 'stopped'
  | 'starting'
  | 'listening'
  | 'stopping'
  | 'needs_attention'
  | 'uncertain';

export interface HostLifecycleIntent {
  version: typeof HOST_LIFECYCLE_INTENT_VERSION;
  desiredListening: boolean;
  loginAutostartPreference: boolean;
  updatedAt: string;
  updatedBy: 'desktop-manager' | 'cli';
}

export type HostLifecycleOperationKind =
  'install' | 'uninstall' | 'start' | 'stop' | 'restart' | 'setAutostart' | 'upgrade' | 'rollback';

export type HostLifecycleOperationState =
  'pending' | 'running' | 'confirmed' | 'failed' | 'uncertain' | 'conflict';

export interface HostLifecycleOperationReceipt {
  version: 1;
  operationId: string;
  kind: HostLifecycleOperationKind;
  state: HostLifecycleOperationState;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  beforeDigest?: string;
  afterDigest?: string;
  desiredListening?: boolean;
  loginAutostartPreference?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

function strictObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new Error('Invalid local admin object');
  }
  return value as Record<string, unknown>;
}

function printableBoundedString(value: unknown, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw new Error('Invalid string field');
  }
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) throw new Error('Invalid control character');
  }
  return value;
}

export function parseHostLocalAdminMachineTarget(value: unknown): HostLocalAdminMachineTarget {
  const row = strictObject(value, ['agentId', 'hostId', 'workspaceId', 'runtimeId']);
  if (row.agentId !== 'codex') throw new Error('Unsupported agentId');
  return {
    agentId: 'codex',
    hostId: printableBoundedString(row.hostId, 1, 256),
    workspaceId: printableBoundedString(row.workspaceId, 1, 256),
    runtimeId: printableBoundedString(row.runtimeId, 1, 256),
  };
}

function parseUuid(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
  ) {
    throw new Error('Invalid UUID');
  }
  return value;
}

function parseSha256Hex(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error('Invalid SHA-256 hex');
  }
  return value;
}

function parseIsoTimestamp(value: unknown): string {
  if (typeof value !== 'string' || value.length < 10 || value.length > 64) {
    throw new Error('Invalid ISO timestamp');
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('Invalid ISO timestamp');
  return new Date(ms).toISOString();
}

function parseAllowedAgents(value: unknown): HostAccessGrantAgent[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) {
    throw new Error('Invalid allowedAgents');
  }
  const out: HostAccessGrantAgent[] = [];
  for (const item of value) {
    if (item !== 'codex' && item !== 'antigravity') {
      throw new Error('Unsupported allowedAgent');
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function strictObjectWithOptionals(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid local admin object');
  }
  const obj = value as Record<string, unknown>;
  for (const req of requiredKeys) {
    if (!(req in obj)) throw new Error(`Missing required field ${req}`);
  }
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Unexpected field ${key}`);
  }
  return obj;
}

export function parseHostLocalAdminRequest(value: unknown): HostLocalAdminRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid local admin request');
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== HOST_LOCAL_ADMIN_PROTOCOL_VERSION) {
    throw new Error('Unsupported local admin protocol version');
  }
  const requestId = printableBoundedString(raw.requestId, 1, 128);
  const operation = raw.operation;
  if (operation === 'health') {
    strictObject(raw, ['version', 'requestId', 'operation']);
    return { version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION, requestId, operation: 'health' };
  }
  if (operation === 'listBindings') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'listBindings',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'getBinding') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'publicKeySha256']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'getBinding',
      target: parseHostLocalAdminMachineTarget(raw.target),
      publicKeySha256: parseSha256Hex(raw.publicKeySha256),
    };
  }
  if (operation === 'revokeBinding') {
    strictObject(raw, [
      'version',
      'requestId',
      'operation',
      'target',
      'publicKeySha256',
      'clientOperationId',
    ]);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'revokeBinding',
      target: parseHostLocalAdminMachineTarget(raw.target),
      publicKeySha256: parseSha256Hex(raw.publicKeySha256),
      clientOperationId: parseUuid(raw.clientOperationId),
    };
  }
  if (operation === 'getRevokeReceipt') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'clientOperationId']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'getRevokeReceipt',
      target: parseHostLocalAdminMachineTarget(raw.target),
      clientOperationId: parseUuid(raw.clientOperationId),
    };
  }
  if (operation === 'createGrant') {
    strictObjectWithOptionals(
      raw,
      ['version', 'requestId', 'operation', 'target', 'grantType', 'allowedAgents'],
      ['direction', 'label', 'accessExpiresAt', 'claimExpiresAt', 'maxClaims'],
    );
    if (raw.grantType !== 'permanent' && raw.grantType !== 'temporary') {
      throw new Error('Invalid grantType');
    }
    let direction: HostAccessGrantDirection | undefined;
    if (raw.direction !== undefined) {
      if (raw.direction !== 'bidirectional' && raw.direction !== 'unidirectional') {
        throw new Error('Invalid direction');
      }
      direction = raw.direction;
    }
    const allowedAgents = parseAllowedAgents(raw.allowedAgents);
    const label =
      raw.label !== undefined ? printableBoundedString(raw.label, 0, 80).trim() : undefined;
    const accessExpiresAt =
      raw.accessExpiresAt === undefined
        ? undefined
        : raw.accessExpiresAt === null
          ? null
          : parseIsoTimestamp(raw.accessExpiresAt);
    const claimExpiresAt =
      raw.claimExpiresAt === undefined
        ? undefined
        : raw.claimExpiresAt === null
          ? null
          : parseIsoTimestamp(raw.claimExpiresAt);
    let maxClaims: number | null | undefined;
    if (raw.maxClaims !== undefined) {
      if (raw.maxClaims === null) {
        maxClaims = null;
      } else if (
        typeof raw.maxClaims === 'number' &&
        Number.isInteger(raw.maxClaims) &&
        raw.maxClaims >= 1 &&
        raw.maxClaims <= 128
      ) {
        maxClaims = raw.maxClaims;
      } else {
        throw new Error('Invalid maxClaims');
      }
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'createGrant',
      target: parseHostLocalAdminMachineTarget(raw.target),
      grantType: raw.grantType,
      allowedAgents,
      ...(direction !== undefined ? { direction } : {}),
      ...(label ? { label } : {}),
      ...(accessExpiresAt !== undefined ? { accessExpiresAt } : {}),
      ...(claimExpiresAt !== undefined ? { claimExpiresAt } : {}),
      ...(maxClaims !== undefined ? { maxClaims } : {}),
    };
  }
  if (operation === 'issueReciprocalBinding') {
    strictObjectWithOptionals(
      raw,
      [
        'version',
        'requestId',
        'operation',
        'target',
        'clientOperationId',
        'peerTarget',
        'peerPublicKey',
        'challengeId',
        'challengeNonce',
        'grantType',
        'allowedAgents',
      ],
      ['expiresAt', 'label', 'peerName'],
    );
    if (raw.grantType !== 'permanent' && raw.grantType !== 'temporary') {
      throw new Error('Invalid grantType');
    }
    if (typeof raw.peerPublicKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.peerPublicKey)) {
      throw new Error('Invalid peerPublicKey');
    }
    if (typeof raw.challengeNonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(raw.challengeNonce)) {
      throw new Error('Invalid challengeNonce');
    }
    const expiresAt =
      raw.expiresAt === undefined
        ? undefined
        : raw.expiresAt === null
          ? null
          : parseIsoTimestamp(raw.expiresAt);
    const label =
      raw.label !== undefined ? printableBoundedString(raw.label, 0, 80).trim() : undefined;
    const peerName =
      raw.peerName !== undefined ? printableBoundedString(raw.peerName, 0, 80).trim() : undefined;
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'issueReciprocalBinding',
      target: parseHostLocalAdminMachineTarget(raw.target),
      clientOperationId: parseUuid(raw.clientOperationId),
      peerTarget: parseHostLocalAdminMachineTarget(raw.peerTarget),
      peerPublicKey: raw.peerPublicKey,
      challengeId: parseUuid(raw.challengeId),
      challengeNonce: raw.challengeNonce,
      grantType: raw.grantType,
      allowedAgents: parseAllowedAgents(raw.allowedAgents),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(label ? { label } : {}),
      ...(peerName ? { peerName } : {}),
    };
  }
  if (operation === 'listGrants') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'listGrants',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'updateGrantExpiry') {
    strictObject(raw, [
      'version',
      'requestId',
      'operation',
      'target',
      'grantId',
      'accessExpiresAt',
    ]);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'updateGrantExpiry',
      target: parseHostLocalAdminMachineTarget(raw.target),
      grantId: parseUuid(raw.grantId),
      accessExpiresAt: parseIsoTimestamp(raw.accessExpiresAt),
    };
  }
  if (operation === 'revokeGrant') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'grantId']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'revokeGrant',
      target: parseHostLocalAdminMachineTarget(raw.target),
      grantId: parseUuid(raw.grantId),
    };
  }
  if (operation === 'pruneGrants') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'pruneGrants',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'updateBindingExpiry') {
    strictObject(raw, [
      'version',
      'requestId',
      'operation',
      'target',
      'publicKeySha256',
      'expiresAt',
    ]);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'updateBindingExpiry',
      target: parseHostLocalAdminMachineTarget(raw.target),
      publicKeySha256: parseSha256Hex(raw.publicKeySha256),
      expiresAt: parseIsoTimestamp(raw.expiresAt),
    };
  }
  if (operation === 'getRelayConfig') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'getRelayConfig',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'getRelayStatus') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'getRelayStatus',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'setRelayConfig') {
    const allowed = new Set([
      'version',
      'requestId',
      'operation',
      'target',
      'expectedRevision',
      'networkMode',
      'relayUrl',
      'roomSecret',
      'accessToken',
      'p2pEnabled',
      'allowLoopbackHttp',
      'allowPrivateHttps',
    ]);
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !allowed.has(key)) ||
      !('target' in raw) ||
      !('expectedRevision' in raw) ||
      !('networkMode' in raw)
    ) {
      throw new Error('Invalid setRelayConfig object');
    }
    if (
      typeof raw.expectedRevision !== 'number' ||
      !Number.isSafeInteger(raw.expectedRevision) ||
      raw.expectedRevision < 0
    ) {
      throw new Error('Invalid expectedRevision');
    }
    const networkMode = parseNetworkMode(raw.networkMode);
    const allowLoopbackHttp =
      raw.allowLoopbackHttp === undefined ? false : Boolean(raw.allowLoopbackHttp);
    const allowPrivateHttps =
      raw.allowPrivateHttps === undefined ? false : Boolean(raw.allowPrivateHttps);
    if (raw.allowLoopbackHttp !== undefined && typeof raw.allowLoopbackHttp !== 'boolean') {
      throw new Error('Invalid allowLoopbackHttp');
    }
    if (raw.allowPrivateHttps !== undefined && typeof raw.allowPrivateHttps !== 'boolean') {
      throw new Error('Invalid allowPrivateHttps');
    }
    if (raw.p2pEnabled !== undefined && typeof raw.p2pEnabled !== 'boolean') {
      throw new Error('Invalid p2pEnabled');
    }
    let relayUrl: string | null | undefined;
    if (raw.relayUrl !== undefined) {
      if (raw.relayUrl === null) relayUrl = null;
      else if (typeof raw.relayUrl === 'string') {
        relayUrl = canonicalRelayOrigin(raw.relayUrl, {
          allowLoopbackHttp,
          allowPrivateHttps,
        });
      } else {
        throw new Error('Invalid relayUrl');
      }
    }
    let roomSecret: string | null | undefined;
    if (raw.roomSecret !== undefined) {
      if (raw.roomSecret === null) roomSecret = null;
      else if (typeof raw.roomSecret === 'string') {
        roomSecret = assertStrongRoomSecret(raw.roomSecret);
      } else {
        throw new Error('Invalid roomSecret');
      }
    }
    let accessToken: string | null | undefined;
    if (raw.accessToken !== undefined) {
      if (raw.accessToken === null) accessToken = null;
      else if (
        typeof raw.accessToken === 'string' &&
        raw.accessToken.length >= 8 &&
        raw.accessToken.length <= 512
      ) {
        accessToken = raw.accessToken;
      } else {
        throw new Error('Invalid accessToken');
      }
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'setRelayConfig',
      target: parseHostLocalAdminMachineTarget(raw.target),
      expectedRevision: raw.expectedRevision,
      networkMode,
      ...(relayUrl !== undefined ? { relayUrl } : {}),
      ...(roomSecret !== undefined ? { roomSecret } : {}),
      ...(accessToken !== undefined ? { accessToken } : {}),
      ...(raw.p2pEnabled !== undefined ? { p2pEnabled: raw.p2pEnabled } : {}),
      ...(raw.allowLoopbackHttp !== undefined ? { allowLoopbackHttp } : {}),
      ...(raw.allowPrivateHttps !== undefined ? { allowPrivateHttps } : {}),
    };
  }
  if (operation === 'listScheduledTasks') {
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'listScheduledTasks',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'getScheduledTask' || operation === 'deleteScheduledTask') {
    if (typeof raw.scheduleId !== 'string' || !raw.scheduleId.trim()) {
      throw new Error('Invalid scheduleId');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation,
      target: parseHostLocalAdminMachineTarget(raw.target),
      scheduleId: raw.scheduleId.trim(),
    };
  }
  if (operation === 'createScheduledTask') {
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'createScheduledTask',
      target: parseHostLocalAdminMachineTarget(raw.target),
      input: parseCreateScheduledTaskInput(raw.input),
    };
  }
  if (operation === 'updateScheduledTask') {
    if (typeof raw.scheduleId !== 'string' || !raw.scheduleId.trim()) {
      throw new Error('Invalid scheduleId');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'updateScheduledTask',
      target: parseHostLocalAdminMachineTarget(raw.target),
      scheduleId: raw.scheduleId.trim(),
      patch: parseUpdateScheduledTaskInput(raw.patch),
    };
  }
  if (operation === 'setScheduledTaskEnabled') {
    if (typeof raw.scheduleId !== 'string' || !raw.scheduleId.trim()) {
      throw new Error('Invalid scheduleId');
    }
    if (typeof raw.enabled !== 'boolean') {
      throw new Error('Invalid enabled');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'setScheduledTaskEnabled',
      target: parseHostLocalAdminMachineTarget(raw.target),
      scheduleId: raw.scheduleId.trim(),
      enabled: raw.enabled,
    };
  }
  if (operation === 'runScheduledTask') {
    if (typeof raw.scheduleId !== 'string' || !raw.scheduleId.trim()) {
      throw new Error('Invalid scheduleId');
    }
    const triggerSource =
      raw.triggerSource === undefined
        ? undefined
        : (raw.triggerSource as ScheduledTaskTriggerSource);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'runScheduledTask',
      target: parseHostLocalAdminMachineTarget(raw.target),
      scheduleId: raw.scheduleId.trim(),
      ...(typeof raw.clientOperationId === 'string' && raw.clientOperationId.trim()
        ? { clientOperationId: raw.clientOperationId.trim() }
        : {}),
      ...(triggerSource !== undefined ? { triggerSource } : {}),
    };
  }
  if (operation === 'listScheduledTaskRuns') {
    if (typeof raw.scheduleId !== 'string' || !raw.scheduleId.trim()) {
      throw new Error('Invalid scheduleId');
    }
    const limit = raw.limit === undefined ? undefined : Number(raw.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new Error('Invalid limit');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'listScheduledTaskRuns',
      target: parseHostLocalAdminMachineTarget(raw.target),
      scheduleId: raw.scheduleId.trim(),
      ...(limit !== undefined ? { limit } : {}),
    };
  }
  if (operation === 'reportScheduledTaskRun') {
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'reportScheduledTaskRun',
      target: parseHostLocalAdminMachineTarget(raw.target),
      report: parseReportScheduledTaskRunInput(raw.report),
    };
  }
  if (operation === 'getScheduledTaskCalendar') {
    const range = raw.range;
    if (range !== 'day' && range !== 'week' && range !== 'month') {
      throw new Error('Invalid range');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'getScheduledTaskCalendar',
      target: parseHostLocalAdminMachineTarget(raw.target),
      range,
      ...(typeof raw.date === 'string' && raw.date.trim() ? { date: raw.date.trim() } : {}),
      ...(typeof raw.includePaused === 'boolean' ? { includePaused: raw.includePaused } : {}),
    };
  }
  if (operation === 'listModels') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'listModels',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'getFileTransferConfig') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'getFileTransferConfig',
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'setFileTransferConfig') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'receiveDirectory']);
    let receiveDirectory: string | null;
    if (raw.receiveDirectory === null) {
      receiveDirectory = null;
    } else if (typeof raw.receiveDirectory === 'string') {
      const trimmed = raw.receiveDirectory.trim();
      if (!trimmed) {
        receiveDirectory = null;
      } else {
        if (trimmed.length > 1024) {
          throw new Error('Invalid receiveDirectory');
        }
        for (let i = 0; i < trimmed.length; i++) {
          const code = trimmed.charCodeAt(i);
          if (code < 32 || code === 127) {
            throw new Error('Invalid receiveDirectory');
          }
        }
        receiveDirectory = trimmed;
      }
    } else {
      throw new Error('Invalid receiveDirectory');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'setFileTransferConfig',
      target: parseHostLocalAdminMachineTarget(raw.target),
      receiveDirectory,
    };
  }
  if (operation === 'listReceivedFileTransfers') {
    const allowed = new Set(['version', 'requestId', 'operation', 'target', 'limit']);
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !allowed.has(key)) ||
      !('target' in raw)
    ) {
      throw new Error('Invalid listReceivedFileTransfers object');
    }
    const limit = raw.limit === undefined ? undefined : Number(raw.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw new Error('Invalid limit');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'listReceivedFileTransfers',
      target: parseHostLocalAdminMachineTarget(raw.target),
      ...(limit !== undefined ? { limit } : {}),
    };
  }
  if (operation === 'listEventSubscriptions' || operation === 'listEventRoutingTargets') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation,
      target: parseHostLocalAdminMachineTarget(raw.target),
    };
  }
  if (operation === 'getEventSubscription' || operation === 'deleteEventSubscription') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'ruleId']);
    if (typeof raw.ruleId !== 'string' || !isValidEventSubscriptionRuleId(raw.ruleId.trim())) {
      throw new Error('Invalid ruleId');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation,
      target: parseHostLocalAdminMachineTarget(raw.target),
      ruleId: raw.ruleId.trim(),
    };
  }
  if (operation === 'createEventSubscription') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'input']);
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'createEventSubscription',
      target: parseHostLocalAdminMachineTarget(raw.target),
      input: parseCreateEventSubscriptionInput(raw.input),
    };
  }
  if (operation === 'updateEventSubscription') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'ruleId', 'patch']);
    if (typeof raw.ruleId !== 'string' || !isValidEventSubscriptionRuleId(raw.ruleId.trim())) {
      throw new Error('Invalid ruleId');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'updateEventSubscription',
      target: parseHostLocalAdminMachineTarget(raw.target),
      ruleId: raw.ruleId.trim(),
      patch: parseUpdateEventSubscriptionInput(raw.patch),
    };
  }
  if (operation === 'setEventSubscriptionEnabled') {
    strictObject(raw, ['version', 'requestId', 'operation', 'target', 'ruleId', 'enabled']);
    if (typeof raw.ruleId !== 'string' || !isValidEventSubscriptionRuleId(raw.ruleId.trim())) {
      throw new Error('Invalid ruleId');
    }
    if (typeof raw.enabled !== 'boolean') {
      throw new Error('Invalid enabled');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'setEventSubscriptionEnabled',
      target: parseHostLocalAdminMachineTarget(raw.target),
      ruleId: raw.ruleId.trim(),
      enabled: raw.enabled,
    };
  }
  if (operation === 'listEventDeliveries') {
    const allowed = new Set([
      'version',
      'requestId',
      'operation',
      'target',
      'ruleId',
      'limit',
      'offset',
    ]);
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !allowed.has(key)) ||
      !('target' in raw)
    ) {
      throw new Error('Invalid listEventDeliveries object');
    }
    let ruleId: string | undefined;
    if (raw.ruleId !== undefined) {
      if (typeof raw.ruleId !== 'string' || !isValidEventSubscriptionRuleId(raw.ruleId.trim())) {
        throw new Error('Invalid ruleId');
      }
      ruleId = raw.ruleId.trim();
    }
    const limit = raw.limit === undefined ? undefined : Number(raw.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new Error('Invalid limit');
    }
    const offset = raw.offset === undefined ? undefined : Number(raw.offset);
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0 || offset > 10_000)) {
      throw new Error('Invalid offset');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'listEventDeliveries',
      target: parseHostLocalAdminMachineTarget(raw.target),
      ...(ruleId ? { ruleId } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    };
  }
  if (operation === 'testEventSubscription') {
    const allowed = new Set([
      'version',
      'requestId',
      'operation',
      'target',
      'ruleId',
      'dryRun',
      'clientOperationId',
    ]);
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !allowed.has(key)) ||
      !('target' in raw) ||
      !('ruleId' in raw)
    ) {
      throw new Error('Invalid testEventSubscription object');
    }
    if (typeof raw.ruleId !== 'string' || !isValidEventSubscriptionRuleId(raw.ruleId.trim())) {
      throw new Error('Invalid ruleId');
    }
    if (raw.dryRun !== undefined && typeof raw.dryRun !== 'boolean') {
      throw new Error('Invalid dryRun');
    }
    if (
      raw.clientOperationId !== undefined &&
      (typeof raw.clientOperationId !== 'string' ||
        !raw.clientOperationId.trim() ||
        raw.clientOperationId.trim().length > 128)
    ) {
      throw new Error('Invalid clientOperationId');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'testEventSubscription',
      target: parseHostLocalAdminMachineTarget(raw.target),
      ruleId: raw.ruleId.trim(),
      ...(raw.dryRun !== undefined ? { dryRun: raw.dryRun } : {}),
      ...(typeof raw.clientOperationId === 'string' && raw.clientOperationId.trim()
        ? { clientOperationId: raw.clientOperationId.trim() }
        : {}),
    };
  }
  if (operation === 'getAttentionSnapshot') {
    const allowed = new Set(['version', 'requestId', 'operation', 'target', 'includeRemote']);
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !allowed.has(key)) ||
      !('target' in raw)
    ) {
      throw new Error('Invalid getAttentionSnapshot object');
    }
    if (raw.includeRemote !== undefined && typeof raw.includeRemote !== 'boolean') {
      throw new Error('Invalid includeRemote');
    }
    return {
      version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
      requestId,
      operation: 'getAttentionSnapshot',
      target: parseHostLocalAdminMachineTarget(raw.target),
      ...(raw.includeRemote !== undefined ? { includeRemote: raw.includeRemote } : {}),
    };
  }
  throw new Error('Unsupported local admin operation');
}
