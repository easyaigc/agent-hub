import { existsSync, mkdirSync, lstatSync, readdirSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { machineRuntimeTargetKey, type RuntimeTarget } from '@codex-manage/protocol';
import {
  BridgeError,
  putObject,
  readObject,
  readHeartbeat,
  uuid,
  supportsSidecarHandler,
  type Binding,
} from './bridge.js';
import { approval, digest, interaction, record, type Waiting, type Answer } from './interaction.js';

export const approvalCapability = 'antigravity:approvals:v1';
export const approvalRoot = (binding: Binding) => join(binding.directory, 'approvals');
export const snapshotFile = (binding: Binding, id: string) =>
  join(approvalRoot(binding), id + '.json');
export type ApprovalSnapshot = { owner: number; at: number; items: Waiting[] };
export type Request = Answer & {
  version: 1;
  hostId: string;
  target: RuntimeTarget;
  threadId: string;
  turnId: string;
  approvalId: string;
  operationId: string;
};
export interface Intent {
  request: Request;
  item: Waiting;
  owner: number;
  createdAt: number;
}
export type Phase = 'pending' | 'confirmed' | 'rejected' | 'outcome-unknown';

export function approvalOwner(binding: Binding) {
  const live = readHeartbeat(binding);
  return binding.mode === 'machine-v2' && supportsSidecarHandler(live, 'approvals')
    ? live?.startedAt
    : undefined;
}
export function currentItems(binding: Binding, threadId: string) {
  if (!uuid(threadId)) return [];
  const owner = approvalOwner(binding);
  if (!owner) return [];
  const snap = readObject<ApprovalSnapshot>(snapshotFile(binding, threadId));
  if (!snap || snap.owner !== owner || Date.now() - snap.at > 15000 || snap.at > Date.now())
    return [];
  return snap.items.filter((item) => item.threadId === threadId);
}
export function inspectThreadApprovals(
  binding: Binding,
  threadId: string,
): { authoritative: true; items: Waiting[] } | { authoritative: false; reason: string } {
  if (!uuid(threadId)) return { authoritative: true, items: [] };
  const owner = approvalOwner(binding);
  if (!owner) return { authoritative: false, reason: 'approval_owner_unavailable' };
  const path = snapshotFile(binding, threadId);
  if (!existsSync(path)) {
    // InteractionWorker only writes snapshot file when items exist or just cleared; absence with live owner means empty.
    return { authoritative: true, items: [] };
  }
  const snap = readObject<ApprovalSnapshot>(path);
  if (!snap) return { authoritative: false, reason: 'snapshot_unreadable' };
  const now = Date.now();
  if (snap.owner !== owner || now - snap.at > 15_000 || snap.at > now + 2_000) {
    return { authoritative: false, reason: 'snapshot_stale' };
  }
  return { authoritative: true, items: snap.items.filter((item) => item.threadId === threadId) };
}
export function projected(binding: Binding, target: RuntimeTarget, id: string, runState: string) {
  if (runState !== 'RUN_STATE_RUNNING') return [];
  return currentItems(binding, id).map((item) => {
    const { runId, ...value } = approval(item, target);
    return { ...value, turnId: runId };
  });
}
export function decisionDirectory(binding: Binding, id: string) {
  if (!uuid(id)) throw new BridgeError(400, 'Invalid operation ID');
  const path = join(approvalRoot(binding), id);
  if (existsSync(path) && !lstatSync(path).isDirectory())
    throw new BridgeError(409, 'Invalid approval directory');
  return path;
}
function slot(binding: Binding, approvalId: string) {
  if (!uuid(approvalId)) throw new BridgeError(400, 'Invalid approval ID');
  return join(binding.directory, 'approval-queue', approvalId);
}
export function queuedApprovals(binding: Binding) {
  return readdirSync(join(binding.directory, 'approval-queue')).filter(uuid);
}
export function reservation(binding: Binding, approvalId: string) {
  return readObject<Intent>(slot(binding, approvalId));
}
export function releaseReservation(binding: Binding, request: Request) {
  if (reservation(binding, request.approvalId)?.request.operationId === request.operationId)
    unlinkSync(slot(binding, request.approvalId));
}
function readIntent(directory: string) {
  return readObject<Intent>(join(directory, 'intent.json'));
}
function receipt(directory: string, intent: Intent) {
  const { target, threadId, approvalId, operationId, turnId } = intent.request;
  const result = readObject<{ phase: Phase }>(join(directory, 'result.json'));
  const phase =
    result?.phase ?? (Date.now() - intent.createdAt > 15000 ? 'outcome-unknown' : 'pending');
  return {
    version: 1,
    target,
    threadId,
    turnId,
    approvalId,
    operationId,
    phase,
    ok: phase === 'confirmed',
  };
}
export function decisionStatus(
  binding: Binding,
  target: RuntimeTarget,
  threadId: string,
  operationId: string,
) {
  const directory = decisionDirectory(binding, operationId);
  const intent = readIntent(directory);
  if (
    !intent ||
    intent.request.threadId !== threadId ||
    intent.request.operationId !== operationId ||
    machineRuntimeTargetKey(intent.request.target) !== machineRuntimeTargetKey(target)
  )
    throw new BridgeError(404, 'Unknown approval operation');
  const result = receipt(directory, intent);
  if (result.phase === 'outcome-unknown' && existsSync(join(directory, 'claim')))
    putObject(join(directory, 'recheck.json'), { at: Date.now() });
  return result;
}
export async function submitDecision(
  binding: Binding,
  target: RuntimeTarget,
  input: unknown,
  verifyTarget: (value: unknown) => void,
) {
  if (
    !record(input) ||
    Object.keys(input).some(
      (k) =>
        ![
          'version',
          'hostId',
          'target',
          'threadId',
          'turnId',
          'approvalId',
          'operationId',
          'decision',
          'answers',
        ].includes(k),
    ) ||
    input.version !== 1 ||
    input.hostId !== target.hostId ||
    !uuid(input.threadId) ||
    !uuid(input.turnId) ||
    !uuid(input.approvalId) ||
    !uuid(input.operationId) ||
    typeof input.decision !== 'string' ||
    !record(input.answers) ||
    !Object.values(input.answers).every(
      (v) => Array.isArray(v) && v.every((s) => typeof s === 'string'),
    )
  )
    throw new BridgeError(400, 'Invalid Antigravity approval');
  verifyTarget(input.target);
  const request = input as unknown as Request;
  const dir = decisionDirectory(binding, request.operationId);
  let intent = readIntent(dir);
  if (!intent) {
    const owner = approvalOwner(binding);
    const item = currentItems(binding, request.threadId).find(
      (i) => i.trajectoryId === request.turnId && approval(i, target).id === request.approvalId,
    );
    if (!owner || !item) throw new BridgeError(409, '审批已过期，请刷新对话');
    interaction(item, request);
    // The worker only enumerates the active queue. Publish one complete,
    // immutable intent atomically under the approval ID across all clients.
    if (reservation(binding, request.approvalId)) throw new BridgeError(409, '请查询原审批回执');
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new BridgeError(409, '请查询原审批回执');
    }
    intent = { owner, createdAt: Date.now(), item, request };
    const path = join(dir, 'intent.json');
    putObject(path, intent);
    try {
      linkSync(path, slot(binding, request.approvalId));
    } catch (error) {
      putObject(join(dir, 'result.json'), { phase: 'rejected', at: Date.now() });
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new BridgeError(409, '请查询原审批回执');
    }
  } else if (digest(intent.request) !== digest(request)) {
    throw new BridgeError(409, '该请求已有不同决定，请刷新对话');
  }
  const deadline = Date.now() + 6500;
  let result = receipt(dir, intent);
  while (result.phase === 'pending' && Date.now() < deadline) {
    await delay(150);
    result = receipt(dir, intent);
  }
  return result;
}
