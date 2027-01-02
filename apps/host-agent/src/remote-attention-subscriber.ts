import { statSync } from 'node:fs';
import {
  EVENT_SUBSCRIPTIONS_SCHEMA_VERSION,
  EVENT_SUBSCRIPTION_MAX_WAIT_MS,
  type AttentionEventsPollResult,
  type AttentionItemRecord,
  type EventSourceConnectionStatus,
  type HubEventRecord,
} from '@codex-manage/protocol';
import {
  PersistentPeerStreamSession,
  SharedNetworkConfigStore,
  UnifiedPeerRegistry,
  type UnifiedPeerEntry,
} from '@codex-manage/service-runtime';

const CONFIG_WATCH_INTERVAL_MS = 10_000;
const LEGACY_RETRY_MS = 5 * 60_000;
const UNAUTH_RETRY_MS = 60_000;
const BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

interface RemotePeerWorker {
  hostId: string;
  hostName: string;
  generation: number;
  controller: AbortController;
  session: PersistentPeerStreamSession;
  state: EventSourceConnectionStatus['state'];
  epoch: string;
  seq: number;
  initialSynced: boolean;
  lastEventAt?: string;
  lastError?: string;
  activeItems: Map<string, AttentionItemRecord>;
}

export interface RemoteAttentionSubscriberOptions {
  selfHostId: string;
  registryFactory?: () => UnifiedPeerRegistry;
  waitMs?: number;
  pollOverride?: (
    peer: UnifiedPeerEntry,
    path: string,
    options: { timeoutMs: number; signal: AbortSignal },
  ) => Promise<{ statusCode: number; bodyText: string }>;
  onEvent: (event: HubEventRecord) => void;
  /** Called on initial snapshot sync or resync so engine can detect newly opened items without replaying seeded ones. */
  onSnapshotReconciled: (params: {
    hostId: string;
    isInitialSync: boolean;
    items: readonly AttentionItemRecord[];
    newlyOpened: readonly AttentionItemRecord[];
    resolvedItems?: readonly AttentionItemRecord[];
  }) => void;
}

function safeMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Manages reusable long-poll connections to remote paired Host peers referenced by enabled rules.
 * Automatically reloads peer/credential/network config changes, preserves (epoch, seq) across
 * normal reconnects, and cleanly aborts all in-flight streams when rules stop or Host shuts down.
 */
export class RemoteAttentionSubscriber {
  private readonly registryFactory: () => UnifiedPeerRegistry;
  private readonly waitMs: number;
  private readonly workers = new Map<string, RemotePeerWorker>();
  private desiredSpec: { allPaired: boolean; explicitHostIds: Set<string> } = {
    allPaired: false,
    explicitHostIds: new Set(),
  };
  private configWatcher: ReturnType<typeof setInterval> | null = null;
  private lastConfigSignature = '';
  private generationCounter = 0;
  private closed = false;

  constructor(private readonly options: RemoteAttentionSubscriberOptions) {
    this.registryFactory = options.registryFactory ?? (() => new UnifiedPeerRegistry());
    this.waitMs = Math.max(
      1_000,
      Math.min(EVENT_SUBSCRIPTION_MAX_WAIT_MS, options.waitMs ?? EVENT_SUBSCRIPTION_MAX_WAIT_MS),
    );
  }

  private getRegistry(): UnifiedPeerRegistry {
    return this.registryFactory();
  }

  private computeConfigSignature(registry: UnifiedPeerRegistry): string {
    const netPath = new SharedNetworkConfigStore({ configDir: registry.configDir }).configPath;
    return [
      safeMtimeMs(registry.peersPath),
      safeMtimeMs(registry.credentialsPath),
      safeMtimeMs(netPath),
    ].join('|');
  }

  setSubscriptions(spec: { allPaired: boolean; explicitHostIds: ReadonlySet<string> }): void {
    if (this.closed) return;
    this.desiredSpec = {
      allPaired: spec.allPaired,
      explicitHostIds: new Set(spec.explicitHostIds),
    };
    this.reconcileWorkers();
    this.ensureConfigWatcher();
  }

  private ensureConfigWatcher(): void {
    const needed = this.desiredSpec.allPaired || this.desiredSpec.explicitHostIds.size > 0;
    if (!needed) {
      if (this.configWatcher) {
        clearInterval(this.configWatcher);
        this.configWatcher = null;
      }
      return;
    }
    if (this.configWatcher || this.closed) return;
    const registry = this.getRegistry();
    this.lastConfigSignature = this.computeConfigSignature(registry);
    this.configWatcher = setInterval(() => {
      if (this.closed) return;
      try {
        const reg = this.getRegistry();
        const sig = this.computeConfigSignature(reg);
        if (sig !== this.lastConfigSignature) {
          this.lastConfigSignature = sig;
          this.reconcileWorkers(true);
        }
      } catch {
        /* Best-effort config watch */
      }
    }, CONFIG_WATCH_INTERVAL_MS);
    this.configWatcher.unref?.();
  }

  private resolveTargetPeers(registry: UnifiedPeerRegistry): Map<string, UnifiedPeerEntry> {
    const result = new Map<string, UnifiedPeerEntry>();
    const peers = registry.listPeers();
    for (const peer of peers) {
      if (peer.agentId !== 'codex') continue;
      if (peer.target.hostId === this.options.selfHostId) continue;
      if (peer.authorizationStatus !== 'authorized') continue;
      if (this.desiredSpec.allPaired || this.desiredSpec.explicitHostIds.has(peer.target.hostId)) {
        result.set(peer.target.hostId, peer);
      }
    }
    return result;
  }

  private reconcileWorkers(forceReset = false): void {
    if (this.closed) return;
    let registry: UnifiedPeerRegistry;
    try {
      registry = this.getRegistry();
    } catch {
      return;
    }
    const desiredPeers = this.resolveTargetPeers(registry);

    // Stop workers no longer desired (or reset session on config change while preserving cursor)
    const preservedState = new Map<
      string,
      Pick<RemotePeerWorker, 'epoch' | 'seq' | 'initialSynced' | 'activeItems' | 'lastEventAt'>
    >();
    for (const [hostId, worker] of [...this.workers.entries()]) {
      if (!desiredPeers.has(hostId) || forceReset) {
        if (forceReset && desiredPeers.has(hostId)) {
          preservedState.set(hostId, {
            epoch: worker.epoch,
            seq: worker.seq,
            initialSynced: worker.initialSynced,
            activeItems: new Map(worker.activeItems),
            ...(worker.lastEventAt ? { lastEventAt: worker.lastEventAt } : {}),
          });
        }
        this.stopWorker(hostId, worker);
      }
    }

    // Start missing workers
    for (const [hostId, peer] of desiredPeers.entries()) {
      if (!this.workers.has(hostId)) {
        this.startWorker(peer, preservedState.get(hostId));
      }
    }
  }

  private stopWorker(hostId: string, worker: RemotePeerWorker): void {
    this.workers.delete(hostId);
    worker.controller.abort();
    worker.session.close();
  }

  private startWorker(
    peer: UnifiedPeerEntry,
    preserved?: Pick<
      RemotePeerWorker,
      'epoch' | 'seq' | 'initialSynced' | 'activeItems' | 'lastEventAt'
    >,
  ): void {
    const hostId = peer.target.hostId;
    const generation = ++this.generationCounter;
    const controller = new AbortController();
    const registry = this.getRegistry();
    const session = new PersistentPeerStreamSession(registry);
    const worker: RemotePeerWorker = {
      hostId,
      hostName: peer.alias || peer.name || hostId,
      generation,
      controller,
      session,
      state: 'connecting',
      epoch: preserved?.epoch ?? '',
      seq: preserved?.seq ?? 0,
      initialSynced: preserved?.initialSynced ?? false,
      ...(preserved?.lastEventAt ? { lastEventAt: preserved.lastEventAt } : {}),
      activeItems: preserved ? new Map(preserved.activeItems) : new Map(),
    };
    this.workers.set(hostId, worker);
    void this.runWorkerLoop(worker);
  }

  private async runWorkerLoop(worker: RemotePeerWorker): Promise<void> {
    let backoffIdx = 0;
    const { signal } = worker.controller;

    while (!this.closed && !signal.aborted && this.workers.get(worker.hostId) === worker) {
      let peer: UnifiedPeerEntry | undefined;
      try {
        const reg = this.getRegistry();
        peer = reg
          .listPeers()
          .find(
            (p) =>
              p.agentId === 'codex' &&
              p.target.hostId === worker.hostId &&
              p.authorizationStatus === 'authorized',
          );
      } catch {
        peer = undefined;
      }

      if (!peer) {
        worker.state = 'unauthorized';
        worker.lastError = '目标节点未配对或未授权';
        if (!(await sleepAbortable(UNAUTH_RETRY_MS, signal))) break;
        continue;
      }
      worker.hostName = peer.alias || peer.name || worker.hostId;

      const qs = new URLSearchParams({
        hostId: worker.hostId,
        after: String(worker.seq),
        epoch: worker.epoch,
        waitMs: String(this.waitMs),
      });
      const path = `/v1/attention/events?${qs.toString()}`;

      try {
        const res = this.options.pollOverride
          ? await this.options.pollOverride(peer, path, {
              timeoutMs: this.waitMs + 10_000,
              signal,
            })
          : await worker.session.requestGet(peer, path, {
              timeoutMs: this.waitMs + 10_000,
              signal,
            });
        if (this.closed || signal.aborted || this.workers.get(worker.hostId) !== worker) break;

        if (res.statusCode === 404) {
          let errCode = '';
          try {
            const bodyObj = JSON.parse(res.bodyText) as { code?: string };
            errCode = typeof bodyObj?.code === 'string' ? bodyObj.code : '';
          } catch {
            /* non-JSON 404 */
          }
          worker.state = 'unsupported_legacy_host';
          worker.lastError =
            errCode === 'ROUTE_NOT_ALLOWED'
              ? '对端 Relay 路由尚未升级支持 attention-stream:v1'
              : '对端 Host 版本较旧，暂不支持实时事件流 (attention-stream:v1)';
          if (!(await sleepAbortable(LEGACY_RETRY_MS, signal))) break;
          continue;
        }

        if (res.statusCode === 429) {
          worker.state = 'error';
          worker.lastError = '对端事件流连接繁忙 (ATTENTION_STREAM_BUSY)';
          const delay = BACKOFF_STEPS_MS[Math.min(backoffIdx++, BACKOFF_STEPS_MS.length - 1)]!;
          if (!(await sleepAbortable(delay, signal))) break;
          continue;
        }

        if (res.statusCode !== 200) {
          worker.state = 'error';
          worker.lastError = `对端事件流返回 HTTP ${res.statusCode}`;
          const delay = BACKOFF_STEPS_MS[Math.min(backoffIdx++, BACKOFF_STEPS_MS.length - 1)]!;
          if (!(await sleepAbortable(delay, signal))) break;
          continue;
        }

        const payload = JSON.parse(res.bodyText) as Partial<AttentionEventsPollResult>;
        if (payload.hostId && payload.hostId !== worker.hostId) {
          worker.state = 'error';
          worker.lastError = '对端返回 hostId 不一致';
          const delay = BACKOFF_STEPS_MS[Math.min(backoffIdx++, BACKOFF_STEPS_MS.length - 1)]!;
          if (!(await sleepAbortable(delay, signal))) break;
          continue;
        }

        backoffIdx = 0;
        worker.state = 'connected';
        delete worker.lastError;
        if (typeof payload.epoch === 'string') worker.epoch = payload.epoch;
        if (typeof payload.seq === 'number' && Number.isSafeInteger(payload.seq)) {
          worker.seq = payload.seq;
        }

        if (payload.resyncRequired === true && Array.isArray(payload.snapshot)) {
          const validSnapshot = payload.snapshot.filter((item): item is AttentionItemRecord =>
            Boolean(
              item && typeof item.eventKey === 'string' && item.source?.hostId === worker.hostId,
            ),
          );
          const newlyOpened: AttentionItemRecord[] = [];
          const resolvedItems: AttentionItemRecord[] = [];
          const nextMap = new Map<string, AttentionItemRecord>();
          const isInitialSync = !worker.initialSynced;
          for (const item of validSnapshot) {
            nextMap.set(item.eventKey, item);
            const prev = worker.activeItems.get(item.eventKey);
            if (!prev) {
              newlyOpened.push(item);
            } else if (
              !isInitialSync &&
              item.instanceId &&
              prev.instanceId &&
              item.instanceId !== prev.instanceId
            ) {
              // Same eventKey genuinely resolved & reopened across epoch/resync gap
              resolvedItems.push(prev);
              newlyOpened.push(item);
            }
          }
          if (!isInitialSync) {
            for (const [prevKey, prevItem] of worker.activeItems.entries()) {
              if (nextMap.has(prevKey)) continue;
              const agentHealth = payload.agentStates?.[prevItem.source.agent];
              if (agentHealth === 'initializing' || agentHealth === 'unavailable') {
                // Astra P1-15: Freeze un-ready/unavailable source agent items instead of synthesizing false resolved
                nextMap.set(prevKey, prevItem);
              } else {
                resolvedItems.push(prevItem);
              }
            }
          }
          worker.activeItems = nextMap;
          worker.initialSynced = true;
          this.options.onSnapshotReconciled({
            hostId: worker.hostId,
            isInitialSync,
            items: [...nextMap.values()],
            newlyOpened,
            resolvedItems,
          });
        }

        if (Array.isArray(payload.events) && payload.events.length > 0) {
          for (const ev of payload.events) {
            if (
              !ev ||
              ev.version !== EVENT_SUBSCRIPTIONS_SCHEMA_VERSION ||
              typeof ev.eventKey !== 'string' ||
              ev.source?.hostId !== worker.hostId
            ) {
              continue;
            }
            worker.lastEventAt = ev.occurredAt;
            if (ev.phase === 'opened' || ev.phase === 'updated') {
              if (
                ev.type === 'approval' ||
                ev.type === 'question' ||
                ev.type === 'plan' ||
                ev.type === 'uncertain' ||
                ev.type === 'paused'
              ) {
                worker.activeItems.set(ev.eventKey, {
                  eventKey: ev.eventKey,
                  ...(ev.instanceId ? { instanceId: ev.instanceId } : {}),
                  type: ev.type,
                  openedAt: worker.activeItems.get(ev.eventKey)?.openedAt ?? ev.occurredAt,
                  updatedAt: ev.occurredAt,
                  transitionSeq: ev.transitionSeq ?? 1,
                  source: ev.source,
                  payload: ev.payload,
                });
              }
            } else if (ev.phase === 'resolved') {
              worker.activeItems.delete(ev.eventKey);
            }
            this.options.onEvent(ev);
          }
        }
      } catch (err) {
        if (this.closed || signal.aborted || this.workers.get(worker.hostId) !== worker) break;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ABORTED') break;
        if (
          code === 'CREDENTIALS_REJECTED' ||
          code === 'PEER_FORBIDDEN' ||
          code === 'PEER_NOT_AUTHORIZED' ||
          code === 'TLS_CERT_CHANGED' ||
          code === 'TLS_PIN_CERTIFICATE_MISMATCH'
        ) {
          worker.state = 'unauthorized';
          worker.lastError = err instanceof Error ? err.message : String(err);
          if (!(await sleepAbortable(UNAUTH_RETRY_MS, signal))) break;
          continue;
        }
        worker.state = 'error';
        worker.lastError = err instanceof Error ? err.message : String(err);
        const delay = BACKOFF_STEPS_MS[Math.min(backoffIdx++, BACKOFF_STEPS_MS.length - 1)]!;
        if (!(await sleepAbortable(delay, signal))) break;
      }
    }
  }

  hasRemoteActiveItem(hostId: string, eventKey: string, instanceId?: string): boolean {
    const worker = this.workers.get(hostId);
    if (!worker) return false;
    const item = worker.activeItems.get(eventKey);
    if (!item) return false;
    if (instanceId && item.instanceId && item.instanceId !== instanceId) return false;
    return true;
  }

  listRemoteActiveItems(): AttentionItemRecord[] {
    const out: AttentionItemRecord[] = [];
    for (const worker of this.workers.values()) {
      for (const item of worker.activeItems.values()) {
        out.push(item);
      }
    }
    return out;
  }

  getConnectionStatuses(): EventSourceConnectionStatus[] {
    const out: EventSourceConnectionStatus[] = [];
    for (const worker of this.workers.values()) {
      out.push({
        hostId: worker.hostId,
        hostName: worker.hostName,
        isLocal: false,
        state: worker.state,
        activeAttentionCount: worker.activeItems.size,
        ...(worker.lastEventAt ? { lastEventAt: worker.lastEventAt } : {}),
        ...(worker.lastError ? { lastError: worker.lastError } : {}),
      });
    }
    return out;
  }

  close(): void {
    this.closed = true;
    if (this.configWatcher) {
      clearInterval(this.configWatcher);
      this.configWatcher = null;
    }
    for (const [hostId, worker] of [...this.workers.entries()]) {
      this.stopWorker(hostId, worker);
    }
  }
}
