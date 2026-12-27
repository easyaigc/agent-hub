import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { putObject, readObject, uuid, type Binding } from './bridge.js';
import {
  approvalOwner,
  queuedApprovals,
  reservation,
  releaseReservation,
  decisionDirectory,
  snapshotFile,
  type Phase,
} from './approvals.js';
import {
  approval,
  completed,
  digest,
  interaction,
  steps,
  waiting,
  type Waiting,
} from './interaction.js';

interface Desktop {
  read: (threadId: string, stepOffset: number) => Promise<unknown>;
  send: (payload: Record<string, unknown>) => Promise<unknown>;
  running: (id: string) => Promise<boolean>;
}
export class InteractionWorker {
  private readonly scans = new Map<string, { sig: string; at: number; items: Waiting[] }>();
  private readonly pending = new Set<string>();
  private dispatching = false;
  constructor(
    private binding: Binding,
    private owner: number,
    private desktop: Desktop,
  ) {}
  private publish(id: string, sig: string, items: Waiting[]) {
    const previous = this.scans.get(id);
    const at = Date.now();
    this.scans.set(id, { at, sig, items });
    if (items.length || previous?.items.length)
      putObject(snapshotFile(this.binding, id), { owner: this.owner, at, items });
  }
  async observe(id: string, running: boolean, sig: string, offset: () => number) {
    if (!uuid(id)) return;
    const previous = this.scans.get(id);
    if (!running) {
      if (previous?.items.length) this.publish(id, sig, []);
      this.scans.delete(id);
      this.pending.delete(id);
      return;
    }
    if (this.pending.has(id)) return;
    if (previous && previous.sig === sig && Date.now() - previous.at < 4500) return;
    this.pending.add(id);
    try {
      const result = await this.desktop.read(id, previous?.items[0]?.stepIndex ?? offset());
      const items = steps(result)
        .flatMap((s) => waiting(id, s) ?? [])
        .slice(0, 16);
      if (
        this.pending.has(id) &&
        this.scans.get(id) === previous &&
        approvalOwner(this.binding) === this.owner
      )
        this.publish(id, sig, items);
    } finally {
      this.pending.delete(id);
    }
  }
  private async dispatchOne(approvalId: string) {
    const intent = reservation(this.binding, approvalId);
    if (!intent || intent.request.approvalId !== approvalId) return;
    const { request, item } = intent;
    const id = request.operationId;
    const dir = decisionDirectory(this.binding, id);
    const resultPath = join(dir, 'result.json');
    const result = () => readObject<{ phase: Phase; at: number }>(resultPath);
    const finish = (phase: Phase) => {
      if (approvalOwner(this.binding) !== this.owner) return;
      if (result()?.phase !== 'confirmed') putObject(resultPath, { phase, at: Date.now() });
      if (phase !== 'outcome-unknown') releaseReservation(this.binding, request);
    };
    const existing = result();
    if (existing && existing.phase !== 'outcome-unknown') {
      releaseReservation(this.binding, request);
      return;
    }
    const { threadId, stepIndex } = item;
    if (
      !uuid(threadId) ||
      request.threadId !== threadId ||
      request.target.agentId !== 'antigravity' ||
      request.hostId !== request.target.hostId ||
      request.turnId !== item.trajectoryId ||
      approval(item, request.target).id !== request.approvalId
    )
      return finish('rejected');
    const claimed = join(dir, 'claim');
    const check = async () => this.desktop.read(threadId, stepIndex);
    const confirm = () => {
      const current = this.scans.get(threadId);
      if (current?.items.some((w) => w.fingerprint === item.fingerprint))
        this.publish(
          threadId,
          '',
          current.items.filter((w) => w.fingerprint !== item.fingerprint),
        );
      finish('confirmed');
    };
    if (existing || existsSync(claimed)) {
      // A lost response or a crash after claim may only trigger a read.
      // Reconcile late results for two minutes, then on explicit status queries.
      const age = Date.now() - intent.createdAt;
      if (!existing && age < 15000) return;
      if (existing) {
        if (Date.now() - existing.at < 4000) return;
        const requested = readObject<{ at: number }>(join(dir, 'recheck.json'));
        if (age > 120000 && (!requested || requested.at <= existing.at)) return;
      }
      return completed(item, request, await check()) ? confirm() : finish('outcome-unknown');
    }
    if (
      intent.owner !== this.owner ||
      Date.now() - intent.createdAt > 10000 ||
      !(await this.desktop.running(threadId))
    )
      return finish('rejected');
    const fresh = steps(await check())
      .map((step) => waiting(threadId, step))
      .find((w) => w && digest(w) === digest(item));
    if (
      !fresh ||
      approvalOwner(this.binding) !== this.owner ||
      Date.now() - intent.createdAt > 10000
    )
      return finish('rejected');
    const payload = { cascadeId: threadId, interaction: interaction(fresh, request) };
    try {
      mkdirSync(claimed, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
      throw error;
    }
    await this.desktop.send(payload);
    for (const wait of [0, 200, 600, 1200]) {
      if (wait) await delay(wait);
      if (completed(item, request, await check())) return confirm();
    }
    finish('outcome-unknown');
  }
  async dispatch() {
    if (this.dispatching || approvalOwner(this.binding) !== this.owner) return;
    this.dispatching = true;
    try {
      for (const id of queuedApprovals(this.binding)) {
        if (approvalOwner(this.binding) !== this.owner) break;
        try {
          await this.dispatchOne(id);
        } catch {
          // An unavailable trajectory must not block other conversations.
          console.warn('Antigravity approval receipt unavailable');
        }
      }
    } finally {
      this.dispatching = false;
    }
  }
}
