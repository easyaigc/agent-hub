import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { NotificationPublisher } from '@codex-manage/notification-runtime';
import { machineRuntimeTargetKey, type RuntimeTarget } from '@codex-manage/protocol';
import {
  accept,
  ANTIGRAVITY_CAPABILITY,
  ANTIGRAVITY_V2_CAPABILITY,
  BridgeError,
  commands,
  localBinding,
  observation,
  operationPath,
  putObject,
  readConversationsSnapshot,
  readObject,
  receipt,
  sidecarReady,
  uuid,
} from './bridge.js';

export function antigravityDesktop(
  filename: string,
  parent: RuntimeTarget,
  notifications: NotificationPublisher,
) {
  const binding = localBinding(filename);
  const hash = (...values: string[]) =>
    createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const target: RuntimeTarget = {
    agentId: 'antigravity',
    hostId: parent.hostId,
    workspaceId: binding.workspace ? hash(binding.workspace) : hash('machine-v2', parent.hostId),
    runtimeId: binding.conversationId
      ? hash(parent.runtimeId, binding.conversationId)
      : hash(parent.runtimeId, 'machine-v2'),
  };

  function publish() {
    if (!notifications.hasSubscribers) return;
    for (const command of commands(binding)) {
      const current = receipt(binding, command);
      if (!current.completion) continue;
      const completed = current.completion;
      const file = join(operationPath(binding, command.operationId), 'notification.json');
      if (readObject(file)) continue;
      const id = hash(
        'antigravity-v1',
        machineRuntimeTargetKey(target),
        command.operationId,
        completed.outcome,
      );
      notifications.observe(
        [
          {
            version: 1,
            id,
            target: parent,
            kind: completed.outcome,
            occurredAt: completed.finishedAt,
            runId: 'antigravity-' + command.operationId,
            operationId: command.operationId,
            threadTitle: 'Antigravity',
            taskSummary: 'Antigravity',
          },
        ],
        'antigravity:' + (current.conversationId ?? binding.conversationId ?? 'machine-v2'),
        [],
        true,
      );
      putObject(file, { id });
    }
  }

  let lastPublishError = false;
  const timer = setInterval(() => {
    try {
      publish();
      lastPublishError = false;
    } catch {
      lastPublishError = true;
    }
  }, 1500);
  timer.unref();

  return {
    mode: binding.mode,
    capabilities: [
      ANTIGRAVITY_CAPABILITY,
      ...(binding.mode === 'machine-v2' ? [ANTIGRAVITY_V2_CAPABILITY] : []),
    ],
    close: () => clearInterval(timer),
    async respond(
      request: IncomingMessage,
      url: URL,
      body: (request: IncomingMessage, limit: number) => Promise<Buffer>,
    ) {
      if (url.pathname === '/v1/antigravity/conversations') {
        if (request.method !== 'GET') {
          throw new BridgeError(405, 'Unsupported Antigravity conversations method');
        }
        if (
          url.searchParams.get('hostId') !== parent.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'limit'].includes(key) || url.searchParams.getAll(key).length !== 1,
          )
        ) {
          throw new BridgeError(400, 'Invalid Antigravity conversations request');
        }
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit ? Number(rawLimit) : 50;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new BridgeError(400, 'Invalid limit');
        }
        const snap = readConversationsSnapshot(binding);
        return {
          version: 2,
          hostId: parent.hostId,
          mode: binding.mode,
          ready: sidecarReady(binding),
          updatedAt: snap.updatedAt > 0 ? new Date(snap.updatedAt).toISOString() : null,
          conversations: snap.conversations.slice(0, limit),
        };
      }

      if (
        url.searchParams.get('hostId') !== parent.hostId ||
        [...url.searchParams.keys()].some(
          (key) =>
            !['hostId', 'operationId'].includes(key) || url.searchParams.getAll(key).length !== 1,
        )
      ) {
        throw new BridgeError(400, 'Invalid Antigravity Host request');
      }

      if (request.method === 'GET') {
        const operationId = url.searchParams.get('operationId');
        if (operationId !== null && !uuid(operationId))
          throw new BridgeError(400, 'Invalid operation ID');
        const ready = sidecarReady(binding);
        const current = observation(binding);
        const entries = commands(binding);
        const convSnap = readConversationsSnapshot(binding);
        return {
          version: 1,
          mode: binding.mode,
          target,
          ...(binding.conversationId
            ? { conversationId: binding.conversationId }
            : { conversationId: null }),
          ready,
          phase: current?.phase ?? (binding.mode === 'machine-v2' && ready ? 'idle' : 'unknown'),
          pending: entries.some((entry) => !receipt(binding, entry).completion),
          notificationReady: notifications.hasSubscribers && !lastPublishError,
          conversationCount: convSnap.conversations.length,
          operations: (operationId === null
            ? entries.slice(-8).reverse()
            : entries.filter((entry) => entry.operationId === operationId)
          ).map((entry) => receipt(binding, entry)),
        };
      }

      if (request.method !== 'POST') throw new BridgeError(405, 'Unsupported Antigravity method');
      if (url.searchParams.has('operationId'))
        throw new BridgeError(400, 'Unexpected operation query');

      let data: Record<string, unknown>;
      try {
        data = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
          string,
          unknown
        >;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new BridgeError(400, 'Invalid Antigravity JSON');
      }

      const isValidText = (val: unknown): val is string =>
        typeof val === 'string' &&
        Boolean(val.trim()) &&
        val.length <= 4000 &&
        ![...val].some(
          (character) => character.charCodeAt(0) < 32 && !['\n', '\t', '\r'].includes(character),
        ) &&
        !/\[Agent Hub operation /.test(val);

      // v2 machine-level dynamic create/send request
      if (data?.version === 2) {
        if (binding.mode !== 'machine-v2') {
          throw new BridgeError(409, 'Antigravity Host is running in v1 single-conversation mode');
        }
        const allowedV2 = new Set([
          'version',
          'hostId',
          'action',
          'conversationId',
          'title',
          'model',
          'projectId',
          'asUser',
          'operationId',
          'text',
        ]);
        if (
          Object.keys(data).some((key) => !allowedV2.has(key)) ||
          data.hostId !== parent.hostId ||
          !uuid(data.operationId) ||
          !isValidText(data.text)
        ) {
          throw new BridgeError(400, 'Invalid Antigravity v2 message');
        }
        const action =
          data.action === 'create' || data.action === 'send'
            ? data.action
            : data.conversationId !== undefined
              ? 'send'
              : 'create';
        if (action === 'send' && !uuid(data.conversationId)) {
          throw new BridgeError(400, 'Valid conversationId required for v2 send');
        }
        if (action === 'create' && data.conversationId !== undefined) {
          throw new BridgeError(400, 'conversationId cannot be set for v2 create');
        }
        const title =
          typeof data.title === 'string' && data.title.trim()
            ? data.title.trim().slice(0, 120)
            : undefined;
        const model =
          typeof data.model === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(data.model)
            ? data.model
            : undefined;
        const projectId =
          typeof data.projectId === 'string' && data.projectId.trim()
            ? data.projectId.trim().slice(0, 128)
            : undefined;
        const asUser = typeof data.asUser === 'boolean' ? data.asUser : undefined;

        return accept(binding, {
          operationId: data.operationId,
          action,
          ...(action === 'send' ? { conversationId: data.conversationId as string } : {}),
          ...(title ? { title } : {}),
          ...(model ? { model } : {}),
          ...(projectId ? { projectId } : {}),
          ...(asUser !== undefined ? { asUser } : {}),
          text: data.text.replace(/\r\n?/g, '\n'),
        });
      }

      // v1 backward-compatible bound-conversation request
      if (
        !data ||
        Object.keys(data).some(
          (key) =>
            !['version', 'hostId', 'target', 'conversationId', 'operationId', 'text'].includes(key),
        ) ||
        data.version !== 1 ||
        data.hostId !== parent.hostId ||
        !uuid(data.operationId) ||
        !isValidText(data.text)
      ) {
        throw new BridgeError(400, 'Invalid Antigravity message');
      }
      if (
        !data.target ||
        typeof data.target !== 'object' ||
        Object.keys(data.target).some(
          (key) => !['agentId', 'hostId', 'workspaceId', 'runtimeId'].includes(key),
        ) ||
        machineRuntimeTargetKey(data.target as RuntimeTarget) !== machineRuntimeTargetKey(target) ||
        (binding.mode === 'bound-v1' && data.conversationId !== binding.conversationId) ||
        (binding.mode === 'machine-v2' && !uuid(data.conversationId))
      ) {
        throw new BridgeError(409, 'Antigravity conversation binding changed');
      }
      return accept(binding, {
        operationId: data.operationId,
        action: 'send',
        conversationId: data.conversationId as string,
        text: data.text.replace(/\r\n?/g, '\n'),
      });
    },
  };
}
