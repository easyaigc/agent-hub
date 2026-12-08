import type { RuntimeTarget } from './agent-management.js';

/** Versioned local Host management IPC contract, distinct from mobile business routes. */
export const HOST_LOCAL_ADMIN_PROTOCOL_VERSION = 1 as const;
export const HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES = 65_536;
export const HOST_LIFECYCLE_INTENT_VERSION = 1 as const;

export type HostLocalAdminMachineTarget = Pick<
  RuntimeTarget,
  'agentId' | 'hostId' | 'workspaceId' | 'runtimeId'
>;

export interface HostLocalAdminBindingSummary {
  target: HostLocalAdminMachineTarget;
  publicKeySha256: string;
  revoked: boolean;
  hostKeyAuthorized: boolean;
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
        | HostLocalAdminUnknownReceipt;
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
  'install' | 'start' | 'stop' | 'restart' | 'setAutostart' | 'upgrade' | 'rollback';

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
  throw new Error('Unsupported local admin operation');
}
