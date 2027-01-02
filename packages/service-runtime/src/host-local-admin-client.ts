import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import {
  HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES,
  HOST_LOCAL_ADMIN_MAX_RESPONSE_BYTES,
  HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
  type CreateScheduledTaskInput,
  type AttentionSnapshotResult,
  type CreateEventSubscriptionInput,
  type EventDeliveriesListResult,
  type EventRoutingTargetsResult,
  type EventSubscriptionRule,
  type EventSubscriptionsListResult,
  type HostAccessGrantAgent,
  type HostAccessGrantCreatedResult,
  type HostAccessGrantDirection,
  type HostAccessGrantSummary,
  type HostAccessGrantType,
  type HostLocalAdminBindingSummary,
  type HostLocalAdminFileTransferConfigResult,
  type HostLocalAdminHealthResult,
  type HostLocalAdminMachineTarget,
  type HostLocalAdminModelsResult,
  type HostLocalAdminReceivedFileTransfersResult,
  type HostLocalAdminRequest,
  type HostLocalAdminResponse,
  type HostLocalAdminRevokeReceipt,
  type HostLocalAdminUnknownReceipt,
  type HostReciprocalBindingIssuedResult,
  type RelayRuntimeConfigSummary,
  type RelayRuntimeStatus,
  type ReportScheduledTaskRunInput,
  type ScheduledTaskRecord,
  type ScheduledTaskRunRecord,
  type ScheduledTasksCalendarResult,
  type ScheduledTasksListResult,
  type ScheduledTaskTriggerSource,
  type TestEventSubscriptionResult,
  type UpdateEventSubscriptionInput,
  type UpdateScheduledTaskInput,
} from '@codex-manage/protocol';
import type { UpdateNetworkConfigInput } from './network-config.js';

export class LegacyHostAdminUnavailableError extends Error {
  readonly code = 'LEGACY_HOST_ADMIN_UNAVAILABLE' as const;
  constructor(message = '此 Host 版本不提供本机授权列表') {
    super(message);
    this.name = 'LegacyHostAdminUnavailableError';
  }
}

function assertClientPosixEndpoint(endpoint: string): void {
  if (process.platform === 'win32') return;
  if (!existsSync(endpoint)) {
    throw new LegacyHostAdminUnavailableError();
  }
  const dirStat = lstatSync(dirname(endpoint));
  const sockStat = lstatSync(endpoint);
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (
    !dirStat.isDirectory() ||
    dirStat.isSymbolicLink() ||
    (uid >= 0 && dirStat.uid !== uid) ||
    (dirStat.mode & 0o077) !== 0
  ) {
    throw new Error('本机管理 IPC 目录归属或权限不符合安全要求');
  }
  if (
    !sockStat.isSocket() ||
    sockStat.isSymbolicLink() ||
    (uid >= 0 && sockStat.uid !== uid) ||
    (sockStat.mode & 0o077) !== 0
  ) {
    throw new Error('本机管理 IPC 端点类型或权限不符合安全要求');
  }
}

export async function sendHostLocalAdminRequest(
  endpoint: string,
  request: HostLocalAdminRequest,
  timeoutMs = 5_000,
): Promise<HostLocalAdminResponse> {
  assertClientPosixEndpoint(endpoint);
  const payload = JSON.stringify(request) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES) {
    throw new Error('本机管理请求超出大小限制');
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

    const finish = (err?: Error, res?: HostLocalAdminResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) rejectResponse(err);
      else resolveResponse(res!);
    };

    socket.on('connect', () => socket.write(payload));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > HOST_LOCAL_ADMIN_MAX_RESPONSE_BYTES) {
        finish(new Error('本机管理响应超出大小限制'));
        return;
      }
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) return;
      try {
        const parsed = JSON.parse(
          buffer.subarray(0, nl).toString('utf8'),
        ) as HostLocalAdminResponse;
        finish(undefined, parsed);
      } catch (err) {
        finish(err instanceof Error ? err : new Error('本机管理响应 JSON 无效'));
      }
    });
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
        finish(new LegacyHostAdminUnavailableError());
        return;
      }
      finish(err);
    });
    socket.on('end', () => {
      if (!settled) finish(new Error('本机管理连接在返回响应前已关闭'));
    });
  });
}

export class HostLocalAdminClient {
  constructor(
    private readonly endpoint: string,
    private readonly timeoutMs = 5_000,
  ) {}

  async health(): Promise<HostLocalAdminHealthResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'health',
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminHealthResult;
  }

  async listBindings(target: HostLocalAdminMachineTarget): Promise<{
    target: HostLocalAdminMachineTarget;
    bindings: readonly HostLocalAdminBindingSummary[];
    checkedAt: string;
  }> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listBindings',
        target,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as {
      target: HostLocalAdminMachineTarget;
      bindings: readonly HostLocalAdminBindingSummary[];
      checkedAt: string;
    };
  }

  async getBinding(
    target: HostLocalAdminMachineTarget,
    publicKeySha256: string,
  ): Promise<HostLocalAdminBindingSummary> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getBinding',
        target,
        publicKeySha256,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminBindingSummary;
  }

  async revokeBinding(
    target: HostLocalAdminMachineTarget,
    publicKeySha256: string,
    clientOperationId: string,
  ): Promise<HostLocalAdminRevokeReceipt> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'revokeBinding',
        target,
        publicKeySha256,
        clientOperationId,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminRevokeReceipt;
  }

  async getRevokeReceipt(
    target: HostLocalAdminMachineTarget,
    clientOperationId: string,
  ): Promise<HostLocalAdminRevokeReceipt | HostLocalAdminUnknownReceipt> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getRevokeReceipt',
        target,
        clientOperationId,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminRevokeReceipt | HostLocalAdminUnknownReceipt;
  }

  async createGrant(
    target: HostLocalAdminMachineTarget,
    input: {
      grantType: HostAccessGrantType;
      allowedAgents: readonly HostAccessGrantAgent[];
      direction?: HostAccessGrantDirection;
      label?: string;
      accessExpiresAt?: string | null;
      claimExpiresAt?: string | null;
      maxClaims?: number | null;
    },
  ): Promise<HostAccessGrantCreatedResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'createGrant',
        target,
        grantType: input.grantType,
        allowedAgents: input.allowedAgents,
        ...(input.direction !== undefined ? { direction: input.direction } : {}),
        ...(input.label ? { label: input.label } : {}),
        ...(input.accessExpiresAt !== undefined ? { accessExpiresAt: input.accessExpiresAt } : {}),
        ...(input.claimExpiresAt !== undefined ? { claimExpiresAt: input.claimExpiresAt } : {}),
        ...(input.maxClaims !== undefined ? { maxClaims: input.maxClaims } : {}),
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    const raw = res.result as HostAccessGrantCreatedResult;
    return {
      ...raw,
      grant: {
        ...raw.grant,
        direction: raw.grant.direction ?? 'unidirectional',
      },
    };
  }

  async issueReciprocalBinding(
    target: HostLocalAdminMachineTarget,
    input: {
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
    },
  ): Promise<HostReciprocalBindingIssuedResult> {
    const requestId = randomUUID();
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId,
        operation: 'issueReciprocalBinding',
        target,
        clientOperationId: input.clientOperationId,
        peerTarget: input.peerTarget,
        peerPublicKey: input.peerPublicKey,
        challengeId: input.challengeId,
        challengeNonce: input.challengeNonce,
        grantType: input.grantType,
        allowedAgents: input.allowedAgents,
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.label ? { label: input.label } : {}),
        ...(input.peerName ? { peerName: input.peerName } : {}),
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (res.version !== HOST_LOCAL_ADMIN_PROTOCOL_VERSION || res.requestId !== requestId) {
      throw Object.assign(new Error('本机管理 IPC 响应标识不匹配'), {
        code: 'LOCAL_ADMIN_PROTOCOL_MISMATCH',
      });
    }
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    const result = res.result as HostReciprocalBindingIssuedResult;
    if (
      !result ||
      typeof result !== 'object' ||
      !result.peer ||
      typeof result.peer.fingerprint !== 'string' ||
      !result.binding ||
      typeof result.binding.publicKeySha256 !== 'string' ||
      typeof result.identityProof !== 'string'
    ) {
      throw Object.assign(new Error('本机反向签发响应格式无效'), {
        code: 'LOCAL_ADMIN_INVALID_RESPONSE',
      });
    }
    return result;
  }

  async listGrants(target: HostLocalAdminMachineTarget): Promise<{
    target: HostLocalAdminMachineTarget;
    grants: readonly HostAccessGrantSummary[];
    checkedAt: string;
  }> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listGrants',
        target,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    const raw = res.result as {
      target: HostLocalAdminMachineTarget;
      grants: readonly HostAccessGrantSummary[];
      checkedAt: string;
    };
    return {
      ...raw,
      grants: raw.grants.map((grant) => ({
        ...grant,
        direction: grant.direction ?? 'unidirectional',
      })),
    };
  }

  async updateGrantExpiry(
    target: HostLocalAdminMachineTarget,
    grantId: string,
    accessExpiresAt: string,
  ): Promise<HostAccessGrantSummary> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'updateGrantExpiry',
        target,
        grantId,
        accessExpiresAt,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    const grant = res.result as HostAccessGrantSummary;
    return { ...grant, direction: grant.direction ?? 'unidirectional' };
  }

  async revokeGrant(
    target: HostLocalAdminMachineTarget,
    grantId: string,
  ): Promise<HostAccessGrantSummary> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'revokeGrant',
        target,
        grantId,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    const grant = res.result as HostAccessGrantSummary;
    return { ...grant, direction: grant.direction ?? 'unidirectional' };
  }

  async pruneGrants(target: HostLocalAdminMachineTarget): Promise<{ removedCount: number }> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'pruneGrants',
        target,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as { removedCount: number };
  }

  async updateBindingExpiry(
    target: HostLocalAdminMachineTarget,
    publicKeySha256: string,
    expiresAt: string,
  ): Promise<HostLocalAdminBindingSummary> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'updateBindingExpiry',
        target,
        publicKeySha256,
        expiresAt,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminBindingSummary;
  }

  async getRelayConfig(target: HostLocalAdminMachineTarget): Promise<RelayRuntimeConfigSummary> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getRelayConfig',
        target,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as RelayRuntimeConfigSummary;
  }

  async getRelayStatus(target: HostLocalAdminMachineTarget): Promise<RelayRuntimeStatus> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getRelayStatus',
        target,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as RelayRuntimeStatus;
  }

  async setRelayConfig(
    target: HostLocalAdminMachineTarget,
    input: UpdateNetworkConfigInput,
  ): Promise<{
    persistedRevision: number;
    config: RelayRuntimeConfigSummary;
    status: RelayRuntimeStatus;
  }> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'setRelayConfig',
        target,
        expectedRevision: input.expectedRevision,
        networkMode: input.networkMode,
        ...(input.relayUrl !== undefined ? { relayUrl: input.relayUrl } : {}),
        ...(input.roomSecret !== undefined ? { roomSecret: input.roomSecret } : {}),
        ...(input.accessToken !== undefined ? { accessToken: input.accessToken } : {}),
        ...(input.p2pEnabled !== undefined ? { p2pEnabled: input.p2pEnabled } : {}),
        ...(input.allowLoopbackHttp !== undefined
          ? { allowLoopbackHttp: input.allowLoopbackHttp }
          : {}),
        ...(input.allowPrivateHttps !== undefined
          ? { allowPrivateHttps: input.allowPrivateHttps }
          : {}),
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as {
      persistedRevision: number;
      config: RelayRuntimeConfigSummary;
      status: RelayRuntimeStatus;
    };
  }

  async listScheduledTasks(target: HostLocalAdminMachineTarget): Promise<ScheduledTasksListResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listScheduledTasks',
        target,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTasksListResult;
  }

  async getScheduledTask(
    target: HostLocalAdminMachineTarget,
    scheduleId: string,
  ): Promise<ScheduledTaskRecord> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getScheduledTask',
        target,
        scheduleId,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTaskRecord;
  }

  async createScheduledTask(
    target: HostLocalAdminMachineTarget,
    input: CreateScheduledTaskInput,
  ): Promise<ScheduledTaskRecord> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'createScheduledTask',
        target,
        input,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTaskRecord;
  }

  async updateScheduledTask(
    target: HostLocalAdminMachineTarget,
    scheduleId: string,
    patch: UpdateScheduledTaskInput,
  ): Promise<ScheduledTaskRecord> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'updateScheduledTask',
        target,
        scheduleId,
        patch,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTaskRecord;
  }

  async deleteScheduledTask(
    target: HostLocalAdminMachineTarget,
    scheduleId: string,
  ): Promise<{ deleted: boolean; scheduleId: string }> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'deleteScheduledTask',
        target,
        scheduleId,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as { deleted: boolean; scheduleId: string };
  }

  async setScheduledTaskEnabled(
    target: HostLocalAdminMachineTarget,
    scheduleId: string,
    enabled: boolean,
  ): Promise<ScheduledTaskRecord> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'setScheduledTaskEnabled',
        target,
        scheduleId,
        enabled,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTaskRecord;
  }

  async runScheduledTask(
    target: HostLocalAdminMachineTarget,
    scheduleId: string,
    options: { clientOperationId?: string; triggerSource?: ScheduledTaskTriggerSource } = {},
  ): Promise<ScheduledTaskRunRecord> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'runScheduledTask',
        target,
        scheduleId,
        ...(options.clientOperationId ? { clientOperationId: options.clientOperationId } : {}),
        ...(options.triggerSource ? { triggerSource: options.triggerSource } : {}),
      },
      Math.max(this.timeoutMs, 20_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTaskRunRecord;
  }

  async listScheduledTaskRuns(
    target: HostLocalAdminMachineTarget,
    scheduleId: string,
    limit = 20,
  ): Promise<{ scheduleId: string; runs: readonly ScheduledTaskRunRecord[] }> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listScheduledTaskRuns',
        target,
        scheduleId,
        limit,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as { scheduleId: string; runs: readonly ScheduledTaskRunRecord[] };
  }

  async reportScheduledTaskRun(
    target: HostLocalAdminMachineTarget,
    report: ReportScheduledTaskRunInput,
  ): Promise<ScheduledTaskRunRecord> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'reportScheduledTaskRun',
        target,
        report,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTaskRunRecord;
  }

  async getScheduledTaskCalendar(
    target: HostLocalAdminMachineTarget,
    params: { range: 'day' | 'week' | 'month'; date?: string; includePaused?: boolean },
  ): Promise<ScheduledTasksCalendarResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getScheduledTaskCalendar',
        target,
        range: params.range,
        ...(params.date ? { date: params.date } : {}),
        ...(params.includePaused !== undefined ? { includePaused: params.includePaused } : {}),
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as ScheduledTasksCalendarResult;
  }

  async listModels(target: HostLocalAdminMachineTarget): Promise<HostLocalAdminModelsResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listModels',
        target,
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminModelsResult;
  }

  async getFileTransferConfig(
    target: HostLocalAdminMachineTarget,
  ): Promise<HostLocalAdminFileTransferConfigResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getFileTransferConfig',
        target,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminFileTransferConfigResult;
  }

  async setFileTransferConfig(
    target: HostLocalAdminMachineTarget,
    receiveDirectory: string | null,
  ): Promise<HostLocalAdminFileTransferConfigResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'setFileTransferConfig',
        target,
        receiveDirectory,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminFileTransferConfigResult;
  }

  async listReceivedFileTransfers(
    target: HostLocalAdminMachineTarget,
    limit = 100,
  ): Promise<HostLocalAdminReceivedFileTransfersResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listReceivedFileTransfers',
        target,
        limit,
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as HostLocalAdminReceivedFileTransfersResult;
  }

  async listEventSubscriptions(
    target: HostLocalAdminMachineTarget,
  ): Promise<EventSubscriptionsListResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listEventSubscriptions',
        target,
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as EventSubscriptionsListResult;
  }

  async getEventSubscription(
    target: HostLocalAdminMachineTarget,
    ruleId: string,
  ): Promise<EventSubscriptionRule> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getEventSubscription',
        target,
        ruleId,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as EventSubscriptionRule;
  }

  async createEventSubscription(
    target: HostLocalAdminMachineTarget,
    input: CreateEventSubscriptionInput,
  ): Promise<EventSubscriptionRule> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'createEventSubscription',
        target,
        input,
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as EventSubscriptionRule;
  }

  async updateEventSubscription(
    target: HostLocalAdminMachineTarget,
    ruleId: string,
    patch: UpdateEventSubscriptionInput,
  ): Promise<EventSubscriptionRule> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'updateEventSubscription',
        target,
        ruleId,
        patch,
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as EventSubscriptionRule;
  }

  async deleteEventSubscription(
    target: HostLocalAdminMachineTarget,
    ruleId: string,
  ): Promise<{ deleted: boolean; ruleId: string }> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'deleteEventSubscription',
        target,
        ruleId,
      },
      this.timeoutMs,
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as { deleted: boolean; ruleId: string };
  }

  async setEventSubscriptionEnabled(
    target: HostLocalAdminMachineTarget,
    ruleId: string,
    enabled: boolean,
  ): Promise<EventSubscriptionRule> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'setEventSubscriptionEnabled',
        target,
        ruleId,
        enabled,
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as EventSubscriptionRule;
  }

  async listEventDeliveries(
    target: HostLocalAdminMachineTarget,
    options: { ruleId?: string; limit?: number; offset?: number } = {},
  ): Promise<EventDeliveriesListResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listEventDeliveries',
        target,
        ...(options.ruleId ? { ruleId: options.ruleId } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.offset !== undefined ? { offset: options.offset } : {}),
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as EventDeliveriesListResult;
  }

  async testEventSubscription(
    target: HostLocalAdminMachineTarget,
    ruleId: string,
    options: { dryRun?: boolean; clientOperationId?: string } = {},
  ): Promise<TestEventSubscriptionResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'testEventSubscription',
        target,
        ruleId,
        dryRun: options.dryRun ?? true,
        ...(options.clientOperationId ? { clientOperationId: options.clientOperationId } : {}),
      },
      Math.max(this.timeoutMs, 30_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as TestEventSubscriptionResult;
  }

  async getAttentionSnapshot(
    target: HostLocalAdminMachineTarget,
    options: { includeRemote?: boolean } = {},
  ): Promise<AttentionSnapshotResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'getAttentionSnapshot',
        target,
        ...(options.includeRemote !== undefined ? { includeRemote: options.includeRemote } : {}),
      },
      Math.max(this.timeoutMs, 10_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as AttentionSnapshotResult;
  }

  async listEventRoutingTargets(
    target: HostLocalAdminMachineTarget,
  ): Promise<EventRoutingTargetsResult> {
    const res = await sendHostLocalAdminRequest(
      this.endpoint,
      {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId: randomUUID(),
        operation: 'listEventRoutingTargets',
        target,
      },
      Math.max(this.timeoutMs, 12_000),
    );
    if (!res.ok)
      throw Object.assign(new Error(res.message), { status: res.status, code: res.code });
    return res.result as EventRoutingTargetsResult;
  }
}
