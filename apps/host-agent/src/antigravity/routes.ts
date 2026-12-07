import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { NotificationPublisher } from '@codex-manage/notification-runtime';
import { machineRuntimeTargetKey, type RuntimeTarget } from '@codex-manage/protocol';
import {
  accept,
  BridgeError,
  commands,
  localBinding,
  observation,
  operationPath,
  putObject,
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
    workspaceId: hash(binding.workspace),
    runtimeId: hash(parent.runtimeId, binding.conversationId),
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
        'antigravity:' + binding.conversationId,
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
    close: () => clearInterval(timer),
    async respond(
      request: IncomingMessage,
      url: URL,
      body: (request: IncomingMessage, limit: number) => Promise<Buffer>,
    ) {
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
        return {
          version: 1,
          target,
          conversationId: binding.conversationId,
          ready,
          phase: current?.phase ?? 'unknown',
          pending: entries.some((entry) => !receipt(binding, entry).completion),
          notificationReady: notifications.hasSubscribers && !lastPublishError,
          operations: (operationId === null
            ? entries.slice(-8).reverse()
            : entries.filter((entry) => entry.operationId === operationId)
          ).map((entry) => receipt(binding, entry)),
        };
      }
      if (request.method !== 'POST') throw new BridgeError(405, 'Unsupported Antigravity method');
      if (url.searchParams.has('operationId'))
        throw new BridgeError(400, 'Unexpected operation query');
      let data;
      try {
        data = JSON.parse((await body(request, 16_384)).toString('utf8')) as Record<
          string,
          unknown
        >;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new BridgeError(400, 'Invalid Antigravity JSON');
      }
      if (
        !data ||
        Object.keys(data).some(
          (key) =>
            !['version', 'hostId', 'target', 'conversationId', 'operationId', 'text'].includes(key),
        ) ||
        data.version !== 1 ||
        data.hostId !== parent.hostId ||
        !uuid(data.operationId) ||
        typeof data.text !== 'string' ||
        !data.text.trim() ||
        data.text.length > 4000 ||
        [...data.text].some(
          (character) => character.charCodeAt(0) < 32 && !['\n', '\t', '\r'].includes(character),
        ) ||
        /\[Agent Hub operation /.test(data.text)
      )
        throw new BridgeError(400, 'Invalid Antigravity message');
      if (
        !data.target ||
        typeof data.target !== 'object' ||
        Object.keys(data.target).some(
          (key) => !['agentId', 'hostId', 'workspaceId', 'runtimeId'].includes(key),
        ) ||
        machineRuntimeTargetKey(data.target as RuntimeTarget) !== machineRuntimeTargetKey(target) ||
        data.conversationId !== binding.conversationId
      ) {
        throw new BridgeError(409, 'Antigravity conversation binding changed');
      }
      return accept(binding, {
        operationId: data.operationId,
        text: data.text.replace(/\r\n?/g, '\n'),
      });
    },
  };
}
