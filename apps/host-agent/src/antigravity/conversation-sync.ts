// Keep the desktop list (which may open every historical conversation) off
// the per-thread status path. Count quiet time from completion, even on failure.
export const statusIntervalMs = 2_500;
const directoryIntervalMs = 60_000;

export class DirectoryRefresh {
  private pending = false;
  private running = false;
  private due = 0;

  constructor(private readonly refresh: () => Promise<void>) {}

  async tick(changed = false): Promise<void> {
    this.pending ||= changed;
    if (this.running || (!this.pending && Date.now() < this.due)) return;
    this.running = true;
    this.pending = false;
    try {
      await this.refresh();
    } finally {
      this.running = false;
      this.due = Date.now() + directoryIntervalMs;
    }
  }
}

// Dispatch, receipt reconciliation and the sidebar all look at the same
// conversations. Only negative decisions may be reused: an earlier IDLE
// (including one from an overlapping request) never authorizes a send.
export class ConversationProbes<T extends { id?: string; state?: { runState?: string } }> {
  private readonly pending = new Set<string>();
  private readonly retryAt = new Map<string, number>();

  constructor(private readonly read: (id: string) => Promise<T | undefined>) {}

  async get(id: string): Promise<T | undefined> {
    if (this.pending.has(id) || Date.now() < (this.retryAt.get(id) ?? 0)) return;
    this.pending.add(id);
    try {
      const result = await this.read(id);
      if (result?.id && result.id !== id) return;
      if (result?.state?.runState === 'RUN_STATE_IDLE') {
        this.retryAt.delete(id);
      } else {
        this.retryAt.set(id, Date.now() + statusIntervalMs);
      }
      return result;
    } finally {
      this.pending.delete(id);
    }
  }

  prune() {
    const now = Date.now();
    for (const [id, at] of this.retryAt) if (at <= now) this.retryAt.delete(id);
  }
}
