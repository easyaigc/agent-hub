import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import {
  HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES,
  HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
  machineRuntimeTargetKey,
  parseHostLocalAdminRequest,
  type HostLocalAdminHealthResult,
  type HostLocalAdminRequest,
  type HostLocalAdminResponse,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  makePrivateDirectorySync,
  protectWindowsStateDirectory,
  RuntimeError,
} from '@codex-manage/codex-adapter';
import { codexPrivateMachineTarget } from './private-connection-contract.js';
import type { AccessGrantStore } from './access-grants.js';
import type { PrivateConnections } from './private-connections.js';

export const HOST_LOCAL_ADMIN_CAPABILITIES = [
  'local-admin:v1',
  'private-connections:list:v1',
  'private-connections:revoke:v1',
  'access-grants:v1',
] as const;

export function resolveHostLocalAdminEndpoint(directory: string, hostId: string): string {
  if (process.platform === 'win32') {
    const digest = createHash('sha256').update(hostId).digest('hex').slice(0, 24);
    return `\\\\.\\pipe\\agent-hub-host-admin-${digest}`;
  }
  const direct = join(directory, 'local-admin-v1.sock');
  // macOS sockaddr_un.sun_path hard limit is 104 bytes; fall back to a short UID-owned 0700 private dir.
  if (Buffer.byteLength(direct, 'utf8') < 100) return direct;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const hash = createHash('sha256').update(directory).digest('hex').slice(0, 16);
  return join('/tmp', `ah-${uid}-${hash}`, 'a.sock');
}

function assertPosixPrivateDir(dirPath: string): void {
  if (process.platform === 'win32') return;
  const stat = lstatSync(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Local admin IPC directory must be a real directory');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (uid >= 0 && stat.uid !== uid) {
    throw new Error('Local admin IPC directory owner mismatch');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error('Local admin IPC directory must not be group/world accessible');
  }
}

function assertPosixPrivateSocket(socketPath: string): void {
  if (process.platform === 'win32') return;
  assertPosixPrivateDir(dirname(socketPath));
  const stat = lstatSync(socketPath);
  if (!stat.isSocket() || stat.isSymbolicLink()) {
    throw new Error('Local admin IPC endpoint must be a Unix domain socket');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  if (uid >= 0 && stat.uid !== uid) {
    throw new Error('Local admin IPC socket owner mismatch');
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error('Local admin IPC socket must not be group/world accessible');
  }
}

export interface HostLocalAdminServerHandle {
  endpoint: string;
  generation: string;
  close: () => void;
}

/**
 * Authoritative same-process local admin IPC server for Host Desktop Manager.
 * macOS/POSIX binds a 0600 Unix socket inside the 0700 private state dir.
 * Windows binds a per-Host named pipe constrained by the helper/current user session.
 */
export async function startHostLocalAdminServer(options: {
  directory: string;
  connections: PrivateConnections;
  grants?: AccessGrantStore;
  target: () => RuntimeTarget;
  endpoint?: string | undefined;
}): Promise<HostLocalAdminServerHandle> {
  const initialTarget = options.target();
  const endpoint =
    options.endpoint ?? resolveHostLocalAdminEndpoint(options.directory, initialTarget.hostId);
  const generation = randomUUID();

  if (process.platform !== 'win32') {
    makePrivateDirectorySync(dirname(endpoint));
    assertPosixPrivateDir(dirname(endpoint));
    if (existsSync(endpoint)) {
      const existing = lstatSync(endpoint);
      const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
      if (!existing.isSocket() || (uid >= 0 && existing.uid !== uid)) {
        throw new Error('Refusing to overwrite non-owned local admin socket path');
      }
      unlinkSync(endpoint);
    }
  } else {
    makePrivateDirectorySync(options.directory);
    protectWindowsStateDirectory(options.directory);
  }

  const sockets = new Set<Socket>();
  const handleRequest = (raw: string): HostLocalAdminResponse => {
    let requestId = 'unknown';
    try {
      const parsedJson: unknown = JSON.parse(raw);
      if (
        parsedJson &&
        typeof parsedJson === 'object' &&
        !Array.isArray(parsedJson) &&
        typeof (parsedJson as Record<string, unknown>).requestId === 'string'
      ) {
        requestId = (parsedJson as Record<string, unknown>).requestId as string;
      }
      const req: HostLocalAdminRequest = parseHostLocalAdminRequest(parsedJson);
      requestId = req.requestId;
      const currentTarget = options.target();
      const machineTarget = codexPrivateMachineTarget(currentTarget);

      if (req.operation === 'health') {
        const caps = options.grants
          ? [...HOST_LOCAL_ADMIN_CAPABILITIES]
          : HOST_LOCAL_ADMIN_CAPABILITIES.filter((c) => c !== 'access-grants:v1');
        const result: HostLocalAdminHealthResult = {
          protocolVersion: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          hostId: currentTarget.hostId,
          pid: process.pid,
          generation,
          target: machineTarget,
          capabilities: caps,
          checkedAt: new Date().toISOString(),
        };
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result,
        };
      }

      if (machineRuntimeTargetKey(req.target) !== machineRuntimeTargetKey(currentTarget)) {
        throw new RuntimeError(409, '连接目标已变化', 'TARGET_MISMATCH');
      }

      if (req.operation === 'listBindings') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: {
            target: machineTarget,
            bindings: options.connections.list(currentTarget),
            checkedAt: new Date().toISOString(),
          },
        };
      }
      if (req.operation === 'getBinding') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.status(
            { target: req.target, publicKeySha256: req.publicKeySha256 },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'revokeBinding') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.revoke(
            {
              target: req.target,
              publicKeySha256: req.publicKeySha256,
              clientOperationId: req.clientOperationId,
            },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'getRevokeReceipt') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.operation(
            { target: req.target, clientOperationId: req.clientOperationId },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'updateBindingExpiry') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.connections.updateBindingExpiry(
            req.publicKeySha256,
            req.expiresAt,
            currentTarget,
          ),
        };
      }
      if (!options.grants) {
        throw new RuntimeError(501, '当前 Host 未启用授权码管理能力', 'ACCESS_GRANTS_UNSUPPORTED');
      }
      if (req.operation === 'createGrant') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.grants.create(
            {
              grantType: req.grantType,
              allowedAgents: req.allowedAgents,
              ...(req.label ? { label: req.label } : {}),
              ...(req.accessExpiresAt !== undefined
                ? { accessExpiresAt: req.accessExpiresAt }
                : {}),
              ...(req.claimExpiresAt !== undefined ? { claimExpiresAt: req.claimExpiresAt } : {}),
              ...(req.maxClaims !== undefined ? { maxClaims: req.maxClaims } : {}),
            },
            currentTarget,
          ),
        };
      }
      if (req.operation === 'listGrants') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: {
            target: machineTarget,
            grants: options.grants.list(currentTarget),
            checkedAt: new Date().toISOString(),
          },
        };
      }
      if (req.operation === 'updateGrantExpiry') {
        const updated = options.grants.updateExpiry(
          req.grantId,
          req.accessExpiresAt,
          currentTarget,
        );
        options.connections.updateGrantBindingsExpiry(
          req.grantId,
          req.accessExpiresAt,
          currentTarget,
        );
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: updated,
        };
      }
      if (req.operation === 'revokeGrant') {
        const revoked = options.grants.revoke(req.grantId, currentTarget);
        options.connections.revokeByGrantId(req.grantId, currentTarget);
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: revoked,
        };
      }
      if (req.operation === 'pruneGrants') {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: true,
          result: options.grants.prune(currentTarget),
        };
      }
      throw new RuntimeError(400, '无效本机管理请求');
    } catch (error) {
      if (error instanceof RuntimeError) {
        return {
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId,
          ok: false,
          status: error.status,
          code: error.code ?? 'LOCAL_ADMIN_ERROR',
          message: error.message,
        };
      }
      return {
        version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
        requestId,
        ok: false,
        status: 400,
        code: 'INVALID_LOCAL_ADMIN_REQUEST',
        message: '无效本机管理请求',
      };
    }
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(10_000);
    let buffer = Buffer.alloc(0);
    let handled = false;
    const finish = (response: HostLocalAdminResponse) => {
      if (handled) return;
      handled = true;
      socket.end(JSON.stringify(response) + '\n');
    };
    socket.on('timeout', () => {
      socket.destroy();
    });
    socket.on('data', (chunk) => {
      if (handled) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES) {
        finish({
          version: HOST_LOCAL_ADMIN_PROTOCOL_VERSION,
          requestId: 'unknown',
          ok: false,
          status: 413,
          code: 'MESSAGE_TOO_LARGE',
          message: '本机管理请求超出长度限制',
        });
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      const line = buffer.subarray(0, newline).toString('utf8');
      finish(handleRequest(line));
    });
    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(endpoint, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  if (process.platform !== 'win32') {
    chmodSync(endpoint, 0o600);
    assertPosixPrivateSocket(endpoint);
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    server.close();
    if (process.platform !== 'win32') {
      try {
        const stat = lstatSync(endpoint);
        if (stat.isSocket()) unlinkSync(endpoint);
      } catch {
        /* Socket already cleaned up. */
      }
    }
  };

  return { endpoint, generation, close };
}

/**
 * Local IPC client verifying endpoint ownership/type before transmitting a request.
 * Throws `{ code: 'LEGACY_HOST_ADMIN_UNAVAILABLE' }` when socket/pipe is absent.
 */
export async function callHostLocalAdmin(
  endpoint: string,
  request: HostLocalAdminRequest,
  options: { timeoutMs?: number } = {},
): Promise<HostLocalAdminResponse> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (process.platform !== 'win32') {
    if (!existsSync(endpoint)) {
      throw Object.assign(new Error('此 Host 版本不提供本机授权列表'), {
        code: 'LEGACY_HOST_ADMIN_UNAVAILABLE',
      });
    }
    assertPosixPrivateSocket(endpoint);
  }

  const payload = JSON.stringify(request) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES) {
    throw new Error('Local admin request exceeds size limit');
  }

  return await new Promise<HostLocalAdminResponse>((resolveResponse, rejectResponse) => {
    let settled = false;
    const socket = createConnection(endpoint);
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectResponse(
        Object.assign(new Error('本机管理 IPC 响应超时'), { code: 'LOCAL_ADMIN_TIMEOUT' }),
      );
    }, timeoutMs);

    const done = (error?: Error, value?: HostLocalAdminResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) rejectResponse(error);
      else resolveResponse(value!);
    };

    socket.on('connect', () => {
      socket.write(payload);
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > HOST_LOCAL_ADMIN_MAX_MESSAGE_BYTES) {
        done(new Error('Local admin response exceeds size limit'));
        return;
      }
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) return;
      try {
        const parsed = JSON.parse(buffer.subarray(0, newline).toString('utf8'));
        done(undefined, parsed as HostLocalAdminResponse);
      } catch (error) {
        done(error instanceof Error ? error : new Error('Invalid local admin JSON'));
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        done(
          Object.assign(new Error('此 Host 版本不提供本机授权列表'), {
            code: 'LEGACY_HOST_ADMIN_UNAVAILABLE',
          }),
        );
        return;
      }
      done(error);
    });
    socket.on('end', () => {
      if (!settled) done(new Error('Local admin connection closed before response'));
    });
  });
}
