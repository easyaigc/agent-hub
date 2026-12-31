import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { putObject, readObject, uuid, type Binding } from './bridge.js';
import type { FailureAnchor } from './run-errors.js';

interface Observation {
  text?: string;
  checkedAt: number;
}
type Reports = Record<string, Observation>;

export const reportsPath = (binding: Binding, id: string) =>
  join(binding.directory, 'failures', id + '.json');

export function reports(binding: Binding, id: string): Reports {
  if (!uuid(id)) return {};
  try {
    return readObject<Reports>(reportsPath(binding, id)) ?? {};
  } catch {
    return {};
  }
}

export const failureKey = (anchor: FailureAnchor) =>
  anchor.operationId ?? `desktop-${anchor.stepIndex}-${Date.parse(anchor.createdAt ?? '')}`;

// Stop can run before the error is visible in the trajectory. Do not block the
// hook or rewrite the original completion. The same lookup can fill older bare
// failed receipts when the user opens their history after upgrading.
export function requestFailure(binding: Binding, anchor: FailureAnchor, previous?: Observation) {
  if (previous?.text || (previous && Date.now() - previous.checkedAt < 60_000)) return;
  if (
    !uuid(anchor.conversationId) ||
    !Number.isSafeInteger(anchor.stepIndex) ||
    anchor.stepIndex < 0 ||
    (anchor.operationId
      ? !uuid(anchor.operationId)
      : !Number.isFinite(Date.parse(anchor.createdAt ?? '')))
  )
    return;
  const file = join(
    binding.directory,
    'failure-lookups',
    anchor.conversationId + '-' + failureKey(anchor) + '.json',
  );
  try {
    if (!existsSync(file)) putObject(file, anchor);
  } catch {
    // A missing diagnostic cannot prevent reading the receipt or the transcript.
  }
}

export class FailureObserver {
  private busy = false;
  constructor(
    private binding: Binding,
    private read: (anchor: FailureAnchor) => Promise<string | undefined>,
  ) {}

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const dir = join(this.binding.directory, 'failure-lookups');
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const file = join(dir, entry.name);
        let anchor: FailureAnchor | undefined;
        try {
          anchor = readObject<FailureAnchor>(file);
        } catch {
          // One damaged request cannot hide subsequent independent failures.
          continue;
        }
        if (
          !anchor ||
          !uuid(anchor.conversationId) ||
          !Number.isSafeInteger(anchor.stepIndex) ||
          anchor.stepIndex < 0 ||
          (anchor.operationId !== undefined && !uuid(anchor.operationId)) ||
          (this.binding.mode === 'bound-v1' &&
            anchor.conversationId !== this.binding.conversationId)
        )
          continue;
        const id = anchor.conversationId;
        const key = failureKey(anchor);
        if (entry.name !== id + '-' + key + '.json') continue;
        if (!reports(this.binding, id)[key]?.text) {
          let text: string | undefined;
          for (const wait of [0, 500, 1500]) {
            if (wait) await delay(wait);
            text = await this.read(anchor).catch(() => undefined);
            if (text) break;
          }
          putObject(reportsPath(this.binding, id), {
            ...reports(this.binding, id),
            [key]: { checkedAt: Date.now(), ...(text ? { text } : {}) },
          });
        }
        unlinkSync(file);
      }
    } finally {
      this.busy = false;
    }
  }
}
