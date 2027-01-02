import { RuntimeError } from '@codex-manage/codex-adapter';
import {
  ATTENTION_STREAM_CAPABILITY,
  EVENT_SUBSCRIPTIONS_CAPABILITY,
  RECIPROCAL_PAIRING_CAPABILITY,
} from '@codex-manage/protocol';

export type AllowedAgent = 'codex' | 'antigravity';

export type RouteScope =
  | 'antigravity'
  | 'codex'
  | 'workspace-bootstrap'
  | 'health-bootstrap'
  | 'host-discovery'
  | 'host-pairing'
  | 'multi-agent-shared'
  | 'target-shared';

const ANTIGRAVITY_PATHS = new Set([
  '/v1/antigravity',
  '/v1/antigravity/conversations',
  '/v1/antigravity/history',
  '/v1/antigravity/search-history',
  '/v1/antigravity/subagents/history',
  '/v1/antigravity/events',
  '/v1/antigravity/threads',
  '/v1/antigravity/actions',
  '/v1/antigravity/approvals',
  '/v1/antigravity/models',
  '/v1/antigravity/read',
  '/v1/antigravity/stop',
  '/v1/antigravity/queue/cancel',
  '/v1/antigravity/queue/execute',
  '/v1/antigravity/attachments',
  '/v1/antigravity/attachments/resolve',
  '/v1/antigravity/attachments/resolve-link',
  '/v1/antigravity/attachments/resolve-document-link',
]);

const HOST_DISCOVERY_GET_PATHS = new Set([
  '/host',
  '/v1/connection-routes',
  '/v1/discovery/peers',
  '/v1/discovery/networks',
]);

const TARGET_SHARED_EXACT_PATHS = new Set([
  '/v1/uploads',
  '/v1/uploads/capabilities',
  '/v1/uploads/chunk',
  '/v1/uploads/complete',
  '/v1/uploads/cancel',
  '/v1/file-transfers',
  '/v1/file-transfers/content',
  '/v1/voice/readiness',
  '/v1/voice/transcriptions',
  '/v1/voice/transcriptions/audio',
  '/v1/notifications/register',
  '/v1/notifications/unregister',
  '/v1/notifications/preferences',
  '/v1/notifications/status',
  '/v1/notifications/events',
]);

const HOST_PAIRING_POST_PATHS = new Set([
  '/v1/private-connections/reciprocal/prepare',
  '/v1/private-connections/reciprocal/complete',
]);

const HOST_SHARED_CAPABILITIES = new Set([
  'health',
  'files:upload',
  'files:resumable-upload-v1',
  'notifications',
  'commands:target-bound:v1',
  'voice:target-bound:v1',
  'scheduled-tasks:v1',
  ATTENTION_STREAM_CAPABILITY,
  EVENT_SUBSCRIPTIONS_CAPABILITY,
  RECIPROCAL_PAIRING_CAPABILITY,
]);

export function isAntigravityRoutePath(pathname: string): boolean {
  return ANTIGRAVITY_PATHS.has(pathname);
}

export function classifyRuntimeRoute(method: string, pathname: string): RouteScope {
  if (ANTIGRAVITY_PATHS.has(pathname)) return 'antigravity';
  if (method === 'GET' && pathname === '/v1/workspace') return 'workspace-bootstrap';
  if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
    return 'health-bootstrap';
  }
  if (method === 'GET' && HOST_DISCOVERY_GET_PATHS.has(pathname)) return 'host-discovery';
  if (method === 'POST' && HOST_PAIRING_POST_PATHS.has(pathname)) return 'host-pairing';
  if (
    pathname === '/v1/attention' ||
    pathname === '/v1/attention/events' ||
    pathname === '/v1/event-subscriptions' ||
    pathname.startsWith('/v1/event-subscriptions/')
  ) {
    return 'multi-agent-shared';
  }
  if (
    TARGET_SHARED_EXACT_PATHS.has(pathname) ||
    pathname.startsWith('/v1/notifications/recovery-v2/') ||
    pathname === '/v1/scheduled-tasks' ||
    pathname.startsWith('/v1/scheduled-tasks/')
  ) {
    return 'target-shared';
  }
  return 'codex';
}

export function filterScopedCapabilities(
  capabilities: readonly string[],
  allowedAgents: readonly string[],
): string[] {
  const allowCodex = allowedAgents.includes('codex');
  const allowAntigravity = allowedAgents.includes('antigravity');
  const allowAny = allowCodex || allowAntigravity;
  return capabilities.filter((cap) => {
    if (cap === 'health') return true;
    if (cap.startsWith('antigravity:')) return allowAntigravity;
    if (HOST_SHARED_CAPABILITIES.has(cap)) return allowAny;
    return allowCodex;
  });
}

export function assertDeviceRouteScope(
  method: string,
  pathname: string,
  allowedAgents: readonly string[],
  requestedTargetAgent?: string,
): RouteScope {
  const scope = classifyRuntimeRoute(method, pathname);
  const allowCodex = allowedAgents.includes('codex');
  const allowAntigravity = allowedAgents.includes('antigravity');

  if (scope === 'antigravity') {
    if (!allowAntigravity) {
      throw new RuntimeError(403, '当前授权未开放 Antigravity 访问权限', 'AGENT_SCOPE_FORBIDDEN');
    }
    return scope;
  }

  if (scope === 'workspace-bootstrap' || scope === 'health-bootstrap') {
    if (!allowCodex && !allowAntigravity) {
      throw new RuntimeError(403, '当前授权未开放任何客户端访问权限', 'AGENT_SCOPE_FORBIDDEN');
    }
    return scope;
  }

  if (scope === 'host-discovery' || scope === 'host-pairing') {
    if (!allowCodex && !allowAntigravity) {
      throw new RuntimeError(
        403,
        scope === 'host-pairing' ? '当前授权未开放双向配对权限' : '当前授权未开放网络发现权限',
        'AGENT_SCOPE_FORBIDDEN',
      );
    }
    return scope;
  }

  if (scope === 'multi-agent-shared') {
    if (!allowCodex && !allowAntigravity) {
      throw new RuntimeError(403, '当前授权未开放任何客户端访问权限', 'AGENT_SCOPE_FORBIDDEN');
    }
    return scope;
  }

  if (scope === 'target-shared') {
    if (requestedTargetAgent === 'antigravity') {
      if (!allowAntigravity) {
        throw new RuntimeError(403, '当前授权未开放 Antigravity 访问权限', 'AGENT_SCOPE_FORBIDDEN');
      }
      return scope;
    }
    if (requestedTargetAgent === 'codex') {
      if (!allowCodex) {
        throw new RuntimeError(403, '当前授权未开放 Codex 访问权限', 'AGENT_SCOPE_FORBIDDEN');
      }
      return scope;
    }
    if (requestedTargetAgent !== undefined) {
      throw new RuntimeError(403, '不支持的运行目标客户端类型', 'AGENT_SCOPE_FORBIDDEN');
    }
    // Untargeted legacy routes remain strictly Codex-scoped; never guess Antigravity.
    if (!allowCodex) {
      throw new RuntimeError(
        403,
        '当前授权未开放 Codex 访问权限；访问 Antigravity 资源请显式指定运行目标',
        'AGENT_SCOPE_FORBIDDEN',
      );
    }
    return scope;
  }

  if (!allowCodex) {
    throw new RuntimeError(403, '当前授权未开放 Codex 访问权限', 'AGENT_SCOPE_FORBIDDEN');
  }
  return scope;
}
