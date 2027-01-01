import type { ScheduledTaskHostSummaryDto } from './ipc-contract.js';

export function shouldShowScheduledTaskHostNotice(host: ScheduledTaskHostSummaryDto): boolean {
  // A paired computer can be offline without affecting tasks on this computer.
  if (!host.reachable) return host.isLocal;
  return !host.supported;
}

export function scheduledTaskHostLabel(host: ScheduledTaskHostSummaryDto): string {
  const name = host.isLocal ? `${host.hostName}（本机）` : host.hostName;
  if (!host.reachable) return `${name}（未连接）`;
  return host.supported ? name : `${name}（版本较旧）`;
}
