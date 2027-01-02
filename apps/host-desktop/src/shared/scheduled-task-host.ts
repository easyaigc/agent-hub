import type { ScheduledTaskHostSummaryDto } from './ipc-contract.js';

export function shouldShowScheduledTaskHostNotice(host: ScheduledTaskHostSummaryDto): boolean {
  // Local Host is actively syncing/restarting after an update; let auto-refresh settle silently.
  if (host.syncing) return false;
  // A paired computer can be offline without affecting tasks on this computer.
  if (!host.reachable) return host.isLocal;
  return !host.supported;
}

export function shouldAutoRecoverLocalScheduledHost(
  hosts: readonly ScheduledTaskHostSummaryDto[],
): boolean {
  const local = hosts.find((h) => h.isLocal || h.hostKey === 'local');
  if (!local) return false;
  return Boolean(local.syncing || !local.reachable || !local.supported);
}

export function scheduledTaskHostLabel(host: ScheduledTaskHostSummaryDto): string {
  const name = host.isLocal ? `${host.hostName}（本机）` : host.hostName;
  if (host.syncing) return `${name}（正在同步）`;
  if (!host.reachable) return `${name}（未连接）`;
  return host.supported ? name : `${name}（版本较旧）`;
}

export const DEFAULT_SCHEDULED_TASK_HOST_FILTER = 'local';

export function scheduledTaskBadgeHostName(isLocal: boolean, hostName: string): string {
  return isLocal ? '本机' : hostName;
}

export interface ScheduledTaskHostGroup<T> {
  hostKey: string;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  label: string;
  items: T[];
}

export function groupScheduledTasksByHost<
  T extends { hostKey: string; hostId: string; hostName: string; isLocal: boolean },
>(items: readonly T[]): ScheduledTaskHostGroup<T>[] {
  const byKey = new Map<string, ScheduledTaskHostGroup<T>>();
  for (const item of items) {
    const key = item.isLocal ? 'local' : item.hostKey;
    let group = byKey.get(key);
    if (!group) {
      group = {
        hostKey: item.hostKey,
        hostId: item.hostId,
        hostName: item.hostName,
        isLocal: item.isLocal,
        label: item.isLocal ? `本机 · ${item.hostName}` : item.hostName,
        items: [],
      };
      byKey.set(key, group);
    }
    group.items.push(item);
  }
  return [...byKey.values()].sort((a, b) => Number(b.isLocal) - Number(a.isLocal));
}

export function matchesScheduledTaskHostFilter(
  hostKey: string,
  hostId: string,
  hostFilter: string,
): boolean {
  if (!hostFilter || hostFilter === 'all') return true;
  return hostKey === hostFilter || hostId === hostFilter;
}

export function mergeScheduledTaskHosts(
  existing: readonly ScheduledTaskHostSummaryDto[],
  incoming: readonly ScheduledTaskHostSummaryDto[],
  replaceAll: boolean,
): ScheduledTaskHostSummaryDto[] {
  if (replaceAll) return [...incoming];
  const merged = [...existing];
  for (const next of incoming) {
    const idx = merged.findIndex((h) => h.hostKey === next.hostKey || h.hostId === next.hostId);
    if (idx >= 0) {
      merged[idx] = next;
    } else if (next.isLocal) {
      merged.unshift(next);
    } else {
      merged.push(next);
    }
  }
  return merged;
}

export function mergeHostScopedScheduledItems<T extends { hostKey: string; hostId: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  scopeHostKeys: readonly string[],
  replaceAll: boolean,
): T[] {
  if (replaceAll) return [...incoming];
  const scope = new Set(scopeHostKeys);
  for (const item of incoming) {
    scope.add(item.hostKey);
    scope.add(item.hostId);
  }
  const kept = existing.filter((item) => !scope.has(item.hostKey) && !scope.has(item.hostId));
  return [...kept, ...incoming];
}
