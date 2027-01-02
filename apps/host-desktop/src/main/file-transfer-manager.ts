import { randomUUID } from 'node:crypto';
import { lstatSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import type { RelayTransportKind } from '@codex-manage/protocol';
import {
  cancelPeerFileTransfer,
  dismissLocalOutgoingFileTransfer,
  listLocalOutgoingFileTransfers,
  transferPeerFile,
  type FileTransferProgressEvent,
  type UnifiedPeerEntry,
  type UnifiedPeerRegistry,
} from '@codex-manage/service-runtime';
import type {
  EnqueueFileTransferSkippedDto,
  OutgoingFileTransferItemDto,
  OutgoingFileTransferStatus,
} from '../shared/ipc-contract.js';
import { formatUserVisibleError } from '../shared/redaction.js';

const MAX_CONCURRENT_PER_HOST = 2;
const PROGRESS_THROTTLE_MS = 120;

interface ActiveTransferJob {
  operationId: string;
  peerId: string;
  hostId: string;
  peerName: string;
  filePath?: string;
  action: 'send' | 'resume';
  cleanupPaths: string[];
  abortController: AbortController;
  item: OutgoingFileTransferItemDto;
  speedSamples: Array<{ at: number; bytes: number }>;
  lastEmitAt: number;
}

function formatTransportLabel(transport?: RelayTransportKind): string | undefined {
  if (transport === 'lan') return '局域网直连';
  if (transport === 'tailscale') return 'Tailscale 直连';
  if (transport === 'relay') return '中继通道';
  return undefined;
}

function mapPersistedStatus(raw: string, hasSnapshot: boolean): OutgoingFileTransferStatus {
  if (raw === 'completed') return 'completed';
  if (raw === 'cancelled') return 'cancelled';
  if (raw === 'outcome-unknown') return 'outcome-unknown';
  if (raw === 'failed') return 'failed';
  if (hasSnapshot) return 'interrupted';
  return 'failed';
}

export class DesktopFileTransferManager {
  private readonly jobs = new Map<string, ActiveTransferJob>();
  private readonly queue: string[] = [];
  private readonly runningByHost = new Map<string, Set<string>>();

  constructor(
    private readonly options: {
      resolveRegistry: () => UnifiedPeerRegistry;
      resolvePeerName: (hostId: string, fallbackPeer?: UnifiedPeerEntry) => string;
      resolvePeerIdForHost: (hostId: string) => string;
      onChanged: () => void;
    },
  ) {}

  private cleanupPaths(paths: readonly string[]): void {
    for (const target of paths) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {
        /* Best-effort staging cleanup. */
      }
    }
  }

  private computeSpeed(job: ActiveTransferJob, now: number, sentBytes: number): number {
    job.speedSamples.push({ at: now, bytes: sentBytes });
    const cutoff = now - 2500;
    while (job.speedSamples.length > 2 && job.speedSamples[0]!.at < cutoff) {
      job.speedSamples.shift();
    }
    if (job.speedSamples.length < 2) return 0;
    const first = job.speedSamples[0]!;
    const last = job.speedSamples[job.speedSamples.length - 1]!;
    const dtMs = last.at - first.at;
    const dBytes = last.bytes - first.bytes;
    if (dtMs < 150 || dBytes <= 0) return 0;
    return Math.round((dBytes * 1000) / dtMs);
  }

  enqueueFiles(input: {
    peerId: string;
    filePaths: readonly string[];
    cleanupPaths?: readonly string[];
  }): { enqueuedCount: number; skipped: EnqueueFileTransferSkippedDto[] } {
    const registry = this.options.resolveRegistry();
    const peer = registry.resolvePeer(input.peerId, { agentId: 'codex' });
    const peerName = this.options.resolvePeerName(peer.target.hostId, peer);
    const skipped: EnqueueFileTransferSkippedDto[] = [];
    const seen = new Set<string>();
    const validPaths: string[] = [];

    for (const rawPath of input.filePaths) {
      const filePath = typeof rawPath === 'string' ? rawPath.trim() : '';
      if (!filePath || seen.has(filePath)) continue;
      seen.add(filePath);
      const displayName = basename(filePath) || filePath;
      try {
        const st = lstatSync(filePath);
        if (st.isSymbolicLink()) {
          skipped.push({ name: displayName, reason: '暂不支持直接发送符号链接，请发送原文件' });
          continue;
        }
        if (st.isDirectory()) {
          skipped.push({
            name: displayName,
            reason: '暂不支持直接发送文件夹，请压缩为 ZIP 后发送',
          });
          continue;
        }
        if (!st.isFile()) {
          skipped.push({ name: displayName, reason: '仅支持发送普通本地文件' });
          continue;
        }
        if (st.size <= 0) {
          skipped.push({ name: displayName, reason: '空文件（0 B）无法发送' });
          continue;
        }
        validPaths.push(filePath);
      } catch (err) {
        skipped.push({
          name: displayName,
          reason: formatUserVisibleError(err, '文件不存在或无法读取'),
        });
      }
    }

    if (validPaths.length === 0) {
      if (input.cleanupPaths?.length) this.cleanupPaths(input.cleanupPaths);
      return { enqueuedCount: 0, skipped };
    }

    const now = new Date().toISOString();
    const sharedCleanup = input.cleanupPaths ? [...input.cleanupPaths] : [];
    for (let i = 0; i < validPaths.length; i += 1) {
      const filePath = validPaths[i]!;
      const st = lstatSync(filePath);
      const operationId = randomUUID();
      const job: ActiveTransferJob = {
        operationId,
        peerId: peer.id,
        hostId: peer.target.hostId,
        peerName,
        filePath,
        action: 'send',
        cleanupPaths: i === validPaths.length - 1 ? sharedCleanup : [],
        abortController: new AbortController(),
        speedSamples: [],
        lastEmitAt: 0,
        item: {
          operationId,
          peerId: peer.id,
          hostId: peer.target.hostId,
          peerName,
          name: basename(filePath),
          sizeBytes: st.size,
          sentBytes: 0,
          bytesPerSecond: 0,
          progress: 0,
          status: 'queued',
          protocol: 'resumable-upload-v1',
          canResume: false,
          createdAt: now,
          updatedAt: now,
        },
      };
      this.jobs.set(operationId, job);
      this.queue.push(operationId);
    }

    this.pumpQueue();
    this.options.onChanged();
    return { enqueuedCount: validPaths.length, skipped };
  }

  resumeTransfer(operationId: string, peerIdOverride?: string): void {
    const id = operationId.toLowerCase();
    const existingActive = this.jobs.get(id);
    if (
      existingActive &&
      (existingActive.item.status === 'queued' ||
        existingActive.item.status === 'hashing' ||
        existingActive.item.status === 'preparing' ||
        existingActive.item.status === 'uploading' ||
        existingActive.item.status === 'verifying')
    ) {
      return;
    }

    const registry = this.options.resolveRegistry();
    const persisted = listLocalOutgoingFileTransfers(registry, 200).find(
      (entry) => entry.operationId === id,
    );
    if (!persisted) {
      throw new Error('找不到原传输记录，无法继续传输');
    }
    const selector = peerIdOverride || persisted.hostId;
    const peer = registry.resolvePeer(selector, { agentId: 'codex' });
    const peerName = this.options.resolvePeerName(peer.target.hostId, peer);
    const now = new Date().toISOString();
    const sentBytes = persisted.committedBytes ?? 0;
    const progress =
      persisted.sizeBytes > 0
        ? Math.min(99, Math.round((sentBytes / persisted.sizeBytes) * 100))
        : 0;

    const job: ActiveTransferJob = {
      operationId: id,
      peerId: peer.id,
      hostId: peer.target.hostId,
      peerName,
      action: 'resume',
      cleanupPaths: [],
      abortController: new AbortController(),
      speedSamples: [],
      lastEmitAt: 0,
      item: {
        operationId: id,
        peerId: peer.id,
        hostId: peer.target.hostId,
        peerName,
        name: persisted.name,
        sizeBytes: persisted.sizeBytes,
        sentBytes,
        bytesPerSecond: 0,
        progress,
        status: 'queued',
        protocol: persisted.protocol,
        ...(persisted.endpointUsed ? { endpointUsed: persisted.endpointUsed } : {}),
        canResume: persisted.hasContentSnapshot,
        createdAt: persisted.createdAt,
        updatedAt: now,
      },
    };
    this.jobs.set(id, job);
    this.queue.push(id);
    this.pumpQueue();
    this.options.onChanged();
  }

  async cancelTransfer(operationId: string, peerIdOverride?: string): Promise<void> {
    const id = operationId.toLowerCase();
    const qIdx = this.queue.indexOf(id);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
    }
    const job = this.jobs.get(id);
    if (job) {
      job.abortController.abort();
      const { error: _ignored, ...rest } = job.item;
      job.item = {
        ...rest,
        status: 'cancelled',
        bytesPerSecond: 0,
        canResume: false,
        updatedAt: new Date().toISOString(),
      };
      this.cleanupPaths(job.cleanupPaths);
      job.cleanupPaths = [];
    }

    const registry = this.options.resolveRegistry();
    const selector = peerIdOverride || job?.peerId || job?.hostId;
    if (selector) {
      try {
        const res = await cancelPeerFileTransfer(registry, selector, id);
        if (res.status === 'completed' && job) {
          const dest =
            res.receipt && typeof res.receipt.destinationPath === 'string'
              ? res.receipt.destinationPath
              : undefined;
          job.item = {
            ...job.item,
            status: 'completed',
            progress: 100,
            sentBytes: job.item.sizeBytes,
            ...(dest ? { destinationPath: dest } : {}),
            updatedAt: new Date().toISOString(),
          };
        }
      } catch {
        /* Keep local cancelled status even when remote is unreachable. */
      }
    }
    this.pumpQueue();
    this.options.onChanged();
  }

  dismissRecord(operationId: string): void {
    const id = operationId.toLowerCase();
    const job = this.jobs.get(id);
    if (
      job &&
      (job.item.status === 'queued' ||
        job.item.status === 'hashing' ||
        job.item.status === 'preparing' ||
        job.item.status === 'uploading' ||
        job.item.status === 'verifying')
    ) {
      throw new Error('传输进行中，请先取消后再移除');
    }
    this.jobs.delete(id);
    const registry = this.options.resolveRegistry();
    dismissLocalOutgoingFileTransfer(registry, id);
    this.options.onChanged();
  }

  listOutgoing(): OutgoingFileTransferItemDto[] {
    const byId = new Map<string, OutgoingFileTransferItemDto>();
    try {
      const registry = this.options.resolveRegistry();
      for (const entry of listLocalOutgoingFileTransfers(registry, 100)) {
        const status = mapPersistedStatus(entry.status, entry.hasContentSnapshot);
        const sentBytes =
          status === 'completed'
            ? entry.sizeBytes
            : Math.min(entry.sizeBytes, entry.committedBytes ?? 0);
        const progress =
          status === 'completed'
            ? 100
            : entry.sizeBytes > 0
              ? Math.min(99, Math.round((sentBytes / entry.sizeBytes) * 100))
              : 0;
        byId.set(entry.operationId, {
          operationId: entry.operationId,
          peerId: this.options.resolvePeerIdForHost(entry.hostId),
          hostId: entry.hostId,
          peerName: this.options.resolvePeerName(entry.hostId),
          name: entry.name,
          sizeBytes: entry.sizeBytes,
          sentBytes,
          bytesPerSecond: 0,
          progress,
          status,
          protocol: entry.protocol,
          ...(entry.endpointUsed ? { endpointUsed: entry.endpointUsed } : {}),
          ...(entry.destinationPath ? { destinationPath: entry.destinationPath } : {}),
          canResume:
            entry.hasContentSnapshot &&
            (status === 'interrupted' || status === 'failed' || status === 'outcome-unknown'),
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        });
      }
    } catch {
      /* Registry may not be initialized yet. */
    }

    for (const [id, job] of this.jobs.entries()) {
      byId.set(id, { ...job.item });
    }

    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private pumpQueue(): void {
    let idx = 0;
    while (idx < this.queue.length) {
      const opId = this.queue[idx]!;
      const job = this.jobs.get(opId);
      if (!job) {
        this.queue.splice(idx, 1);
        continue;
      }
      const running = this.runningByHost.get(job.hostId) ?? new Set<string>();
      if (running.size >= MAX_CONCURRENT_PER_HOST) {
        idx += 1;
        continue;
      }
      this.queue.splice(idx, 1);
      running.add(opId);
      this.runningByHost.set(job.hostId, running);
      void this.executeJob(job);
    }
  }

  private async executeJob(job: ActiveTransferJob): Promise<void> {
    const registry = this.options.resolveRegistry();
    const onProgress = (event: FileTransferProgressEvent) => {
      if (job.abortController.signal.aborted) return;
      const now = Date.now();
      const phaseChanged = job.item.status !== event.phase;
      const speed =
        event.phase === 'uploading'
          ? this.computeSpeed(job, now, event.sentBytes)
          : event.phase === 'completed'
            ? 0
            : job.item.bytesPerSecond;
      const progress =
        event.phase === 'completed'
          ? 100
          : event.totalBytes > 0
            ? Math.min(99, Math.round((event.sentBytes / event.totalBytes) * 100))
            : 0;
      const transportLabel = formatTransportLabel(event.transportUsed) ?? job.item.transportLabel;
      job.item = {
        ...job.item,
        status: event.phase,
        protocol: event.protocol,
        sentBytes: event.sentBytes,
        bytesPerSecond: speed,
        progress,
        ...(transportLabel ? { transportLabel } : {}),
        ...(event.endpointUsed ? { endpointUsed: event.endpointUsed } : {}),
        ...(event.destinationPath ? { destinationPath: event.destinationPath } : {}),
        updatedAt: new Date().toISOString(),
      };
      if (phaseChanged || now - job.lastEmitAt >= PROGRESS_THROTTLE_MS) {
        job.lastEmitAt = now;
        this.options.onChanged();
      }
    };

    try {
      const result = await transferPeerFile(registry, job.peerId, {
        action: job.action,
        operationId: job.operationId,
        ...(job.action === 'send' && job.filePath ? { filePath: job.filePath } : {}),
        onProgress,
        signal: job.abortController.signal,
      });

      const receiptDest =
        result.receipt && typeof result.receipt.destinationPath === 'string'
          ? result.receipt.destinationPath
          : undefined;
      const transportLabel = formatTransportLabel(result.transportUsed) ?? job.item.transportLabel;
      const finalStatus: OutgoingFileTransferStatus =
        result.status === 'completed'
          ? 'completed'
          : result.status === 'cancelled'
            ? 'cancelled'
            : result.status === 'outcome-unknown'
              ? 'outcome-unknown'
              : 'interrupted';

      const { error: _prevErr, ...restItem } = job.item;
      job.item = {
        ...restItem,
        status: finalStatus,
        protocol: result.protocol,
        sentBytes: finalStatus === 'completed' ? job.item.sizeBytes : job.item.sentBytes,
        progress: finalStatus === 'completed' ? 100 : job.item.progress,
        bytesPerSecond: 0,
        ...(transportLabel ? { transportLabel } : {}),
        endpointUsed: result.endpointUsed,
        ...(receiptDest ? { destinationPath: receiptDest } : {}),
        canResume: finalStatus !== 'completed' && finalStatus !== 'cancelled',
        ...(finalStatus === 'outcome-unknown'
          ? { error: '上传结果待确认，可点击继续传输自动核对并续传' }
          : {}),
        updatedAt: new Date().toISOString(),
      };
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (job.abortController.signal.aborted || code === 'TRANSFER_ABORTED') {
        const { error: _prevErr, ...restItem } = job.item;
        job.item = {
          ...restItem,
          status: 'cancelled',
          bytesPerSecond: 0,
          canResume: false,
          updatedAt: new Date().toISOString(),
        };
      } else {
        job.item = {
          ...job.item,
          status: 'interrupted',
          bytesPerSecond: 0,
          canResume: true,
          error: formatUserVisibleError(err, '传输中断，可点击继续传输'),
          updatedAt: new Date().toISOString(),
        };
      }
    } finally {
      this.cleanupPaths(job.cleanupPaths);
      job.cleanupPaths = [];
      const running = this.runningByHost.get(job.hostId);
      if (running) {
        running.delete(job.operationId);
        if (running.size === 0) this.runningByHost.delete(job.hostId);
      }
      this.pumpQueue();
      this.options.onChanged();
    }
  }
}
