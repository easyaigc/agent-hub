import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  canonicalRelayOrigin,
  parseRelayHostPresence,
  parseRelayMachineTarget,
  RELAY_GCM_TAG_BYTES,
  RELAY_MAX_DISPLAY_NAME_BYTES,
  RELAY_MAX_INNER_FRAME_BYTES,
  RELAY_OUTER_AAD_BYTES,
  RELAY_PROTOCOL_VERSION,
  unpackOuterEncryptedFrame,
  utf8Bytes,
  type RelayHostPresence,
  type RelayRole,
} from '@codex-manage/protocol';
import { verifyHostRegistration, verifyRoomAdmission } from '@codex-manage/service-runtime';
import { startRelayStunServer, type RelayStunServerHandle } from './stun-server.js';

const MAX_BINARY_PACKET_BYTES =
  RELAY_OUTER_AAD_BYTES + RELAY_MAX_INNER_FRAME_BYTES + RELAY_GCM_TAG_BYTES;
const MAX_CONTROL_JSON_BYTES = 65_536;
const CHALLENGE_TTL_MS = 30_000;

export interface RelayGatewayLimits {
  maxHostsPerRoom: number;
  maxClientsPerRoom: number;
  maxTunnelsPerClient: number;
  maxTunnelOpensPer10s: number;
  maxTunnelQueueBytes: number;
  maxGlobalBufferedBytes: number;
  tunnelBackpressureStallMs: number;
  heartbeatIntervalMs: number;
  idleTimeoutMs: number;
  maxConnectionsPerIpPerMin: number;
}

export const DEFAULT_RELAY_GATEWAY_LIMITS: RelayGatewayLimits = {
  maxHostsPerRoom: 64,
  maxClientsPerRoom: 128,
  maxTunnelsPerClient: 4,
  maxTunnelOpensPer10s: 5,
  maxTunnelQueueBytes: 1024 * 1024,
  maxGlobalBufferedBytes: 64 * 1024 * 1024,
  tunnelBackpressureStallMs: 15_000,
  heartbeatIntervalMs: 25_000,
  idleTimeoutMs: 90_000,
  maxConnectionsPerIpPerMin: 120,
};

export interface RelayGatewayOptions {
  bindAddress?: string;
  port?: number;
  /** Canonical public origin (e.g. https://relay.example.com) used to verify signatures. */
  publicOrigin?: string;
  allowLoopbackHttp?: boolean;
  allowPrivateHttps?: boolean;
  /** Optional bearer token(s) enforced strictly via HTTP Upgrade Authorization header. */
  accessTokens?: readonly string[];
  stun?: {
    enabled: boolean;
    bindAddress?: string;
    port?: number;
    allowShortBinding?: boolean;
    advertisedEndpoints?: readonly string[];
  };
  limits?: Partial<RelayGatewayLimits>;
}

export interface RelayGatewayHandle {
  server: Server;
  address: string;
  port: number;
  canonicalOrigin: string;
  stun: RelayStunServerHandle | null;
  stats: () => {
    rooms: number;
    onlineHosts: number;
    onlineClients: number;
    activeTunnels: number;
    globalBufferedBytes: number;
  };
  close: () => Promise<void>;
}

interface PendingChallenge {
  challenge32: Buffer;
  wsConnId16: Buffer;
  wsConnIdHex: string;
  role: RelayRole;
  expiresAtMs: number;
  timer: ReturnType<typeof setTimeout>;
}

interface TunnelQueue {
  tunnelIdHex: string;
  packets: Buffer[];
  bytes: number;
  stalledSinceMs: number | null;
}

interface ManagedConnection {
  ws: WebSocket;
  role: RelayRole;
  wsConnId16: Buffer;
  wsConnIdHex: string;
  remoteIp: string;
  admitted: boolean;
  roomId: string | null;
  hostId: string | null;
  presence: RelayHostPresence | null;
  alive: boolean;
  controlQueue: string[];
  tunnelQueues: Map<string, TunnelQueue>;
  rrOrder: string[];
  flushing: boolean;
  tunnelOpenTimestamps: number[];
  activeTunnelIds: Set<string>;
}

interface ActiveTunnel {
  tunnelIdHex: string;
  tunnelId16: Buffer;
  roomId: string;
  client: ManagedConnection;
  host: ManagedConnection;
  accepted: boolean;
  createdAtMs: number;
  lastActivityMs: number;
  openTimer?: ReturnType<typeof setTimeout> | undefined;
}

interface RoomState {
  roomId: string;
  hosts: Map<string, ManagedConnection>;
  hostEpochs: Map<string, number>;
  clients: Map<string, ManagedConnection>;
}

function sendControl(
  conn: ManagedConnection,
  message: Record<string, unknown>,
  onFlush: () => void,
): void {
  if (conn.ws.readyState !== WebSocket.OPEN) return;
  conn.controlQueue.push(JSON.stringify(message));
  onFlush();
}

function decodeBase64UrlStrict(value: unknown, expectedBytes?: number): Buffer | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const buf = Buffer.from(value, 'base64url');
  if (expectedBytes !== undefined && buf.byteLength !== expectedBytes) return null;
  return buf;
}

function verifyBearerToken(
  authHeader: string | undefined,
  allowedTokens: readonly string[],
): boolean {
  if (allowedTokens.length === 0) return true;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(authHeader.slice(7), 'utf8');
  for (const token of allowedTokens) {
    const expected = Buffer.from(token, 'utf8');
    if (supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected)) {
      return true;
    }
  }
  return false;
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export async function startRelayGateway(
  options: RelayGatewayOptions = {},
): Promise<RelayGatewayHandle> {
  const bindAddress = options.bindAddress ?? '127.0.0.1';
  const port = options.port ?? 8790;
  const allowLoopbackHttp = options.allowLoopbackHttp ?? false;
  const allowPrivateHttps = options.allowPrivateHttps ?? false;
  const limits: RelayGatewayLimits = {
    ...DEFAULT_RELAY_GATEWAY_LIMITS,
    ...(options.limits ?? {}),
  };
  const accessTokens = (options.accessTokens ?? []).map((t) => t.trim()).filter(Boolean);

  let stunHandle: RelayStunServerHandle | null = null;
  if (options.stun?.enabled) {
    stunHandle = await startRelayStunServer({
      bindAddress: options.stun.bindAddress ?? bindAddress,
      port: options.stun.port ?? 3478,
      allowShortBinding: options.stun.allowShortBinding ?? false,
    });
  }

  const rooms = new Map<string, RoomState>();
  const tunnels = new Map<string, ActiveTunnel>();
  const connections = new Set<ManagedConnection>();
  const ipConnectWindow = new Map<string, number[]>();
  let globalBufferedBytes = 0;

  let resolvedOrigin = options.publicOrigin
    ? canonicalRelayOrigin(options.publicOrigin, { allowLoopbackHttp, allowPrivateHttps })
    : '';

  const getOrCreateRoom = (roomId: string): RoomState => {
    let room = rooms.get(roomId);
    if (!room) {
      room = {
        roomId,
        hosts: new Map(),
        hostEpochs: new Map(),
        clients: new Map(),
      };
      rooms.set(roomId, room);
    }
    return room;
  };

  const cleanupRoomIfEmpty = (roomId: string) => {
    const room = rooms.get(roomId);
    if (room && room.hosts.size === 0 && room.clients.size === 0) {
      rooms.delete(roomId);
    }
  };

  const releaseTunnelQueue = (conn: ManagedConnection, tunnelIdHex: string) => {
    const q = conn.tunnelQueues.get(tunnelIdHex);
    if (q) {
      globalBufferedBytes = Math.max(0, globalBufferedBytes - q.bytes);
      conn.tunnelQueues.delete(tunnelIdHex);
    }
    const idx = conn.rrOrder.indexOf(tunnelIdHex);
    if (idx !== -1) conn.rrOrder.splice(idx, 1);
  };

  const closeTunnel = (tunnelIdHex: string, code: string, notifyPeers = true) => {
    const tunnel = tunnels.get(tunnelIdHex);
    if (!tunnel) return;
    tunnels.delete(tunnelIdHex);
    if (tunnel.openTimer) clearTimeout(tunnel.openTimer);
    tunnel.client.activeTunnelIds.delete(tunnelIdHex);
    tunnel.host.activeTunnelIds.delete(tunnelIdHex);
    releaseTunnelQueue(tunnel.client, tunnelIdHex);
    releaseTunnelQueue(tunnel.host, tunnelIdHex);
    if (notifyPeers) {
      const payload = {
        type: 'tunnel_close',
        relayTunnelId: tunnel.tunnelId16.toString('base64url'),
        code,
      };
      sendControl(tunnel.client, payload, () => scheduleFlush(tunnel.client));
      sendControl(tunnel.host, payload, () => scheduleFlush(tunnel.host));
    }
  };

  /**
   * Fair per-tunnel WRR flusher with strictly prioritized control lane.
   * Never pauses shared Host WS reading for one slow tunnel; overflows close ONLY the slow tunnel.
   */
  const scheduleFlush = (conn: ManagedConnection) => {
    if (conn.flushing || conn.ws.readyState !== WebSocket.OPEN) return;
    conn.flushing = true;
    const step = () => {
      if (conn.ws.readyState !== WebSocket.OPEN) {
        conn.flushing = false;
        return;
      }
      // 1. Always drain reserved control frames first.
      while (conn.controlQueue.length > 0) {
        const msg = conn.controlQueue.shift()!;
        conn.ws.send(msg, { binary: false });
      }
      // 2. Round-robin across per-tunnel binary queues while socket buffer has headroom.
      const socketHighWater = 512 * 1024;
      while (conn.rrOrder.length > 0 && conn.ws.bufferedAmount < socketHighWater) {
        const tunnelIdHex = conn.rrOrder.shift()!;
        const queue = conn.tunnelQueues.get(tunnelIdHex);
        if (!queue || queue.packets.length === 0) continue;
        const packet = queue.packets.shift()!;
        queue.bytes -= packet.byteLength;
        globalBufferedBytes = Math.max(0, globalBufferedBytes - packet.byteLength);
        conn.ws.send(packet, { binary: true });
        if (queue.packets.length > 0) {
          conn.rrOrder.push(tunnelIdHex);
        } else {
          queue.stalledSinceMs = null;
          conn.tunnelQueues.delete(tunnelIdHex);
        }
      }
      if (conn.controlQueue.length > 0 || conn.rrOrder.length > 0) {
        const timer = setTimeout(step, 5);
        timer.unref();
      } else {
        conn.flushing = false;
      }
    };
    setImmediate(step);
  };

  const enqueueTunnelPacket = (
    targetConn: ManagedConnection,
    tunnelIdHex: string,
    packet: Buffer,
  ) => {
    if (targetConn.ws.readyState !== WebSocket.OPEN) {
      closeTunnel(tunnelIdHex, 'RELAY_PEER_OFFLINE', true);
      return;
    }
    if (globalBufferedBytes + packet.byteLength > limits.maxGlobalBufferedBytes) {
      closeTunnel(tunnelIdHex, 'TUNNEL_BACKPRESSURE_CLOSED', true);
      return;
    }
    let queue = targetConn.tunnelQueues.get(tunnelIdHex);
    if (!queue) {
      queue = { tunnelIdHex, packets: [], bytes: 0, stalledSinceMs: null };
      targetConn.tunnelQueues.set(tunnelIdHex, queue);
      targetConn.rrOrder.push(tunnelIdHex);
    }
    if (queue.bytes + packet.byteLength > limits.maxTunnelQueueBytes) {
      // Never drop individual ordered AEAD frames; close ONLY this slow tunnel.
      closeTunnel(tunnelIdHex, 'TUNNEL_BACKPRESSURE_CLOSED', true);
      return;
    }
    if (queue.bytes > 0 && queue.stalledSinceMs === null) {
      queue.stalledSinceMs = Date.now();
    }
    queue.packets.push(packet);
    queue.bytes += packet.byteLength;
    globalBufferedBytes += packet.byteLength;
    scheduleFlush(targetConn);
  };

  const broadcastToRoomClients = (room: RoomState, message: Record<string, unknown>) => {
    for (const client of room.clients.values()) {
      sendControl(client, message, () => scheduleFlush(client));
    }
  };

  const detachConnection = (conn: ManagedConnection) => {
    connections.delete(conn);
    for (const tunnelIdHex of [...conn.activeTunnelIds]) {
      closeTunnel(tunnelIdHex, 'RELAY_PEER_OFFLINE', true);
    }
    for (const tunnelIdHex of [...conn.tunnelQueues.keys()]) {
      releaseTunnelQueue(conn, tunnelIdHex);
    }
    if (conn.roomId) {
      const room = rooms.get(conn.roomId);
      if (room) {
        if (conn.role === 'host' && conn.hostId && room.hosts.get(conn.hostId) === conn) {
          room.hosts.delete(conn.hostId);
          broadcastToRoomClients(room, {
            type: 'peer_offline',
            hostId: conn.hostId,
            target: conn.presence?.target,
            connectionEpoch: conn.presence?.connectionEpoch,
          });
        } else if (conn.role === 'client') {
          room.clients.delete(conn.wsConnIdHex);
        }
        cleanupRoomIfEmpty(conn.roomId);
      }
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'GET' && (req.url === '/relay/v1/health' || req.url === '/healthz')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          service: 'relay-gateway',
          status: 'ok',
          protocolVersion: RELAY_PROTOCOL_VERSION,
          requiresAccessToken: accessTokens.length > 0,
          stunEndpoints:
            options.stun?.advertisedEndpoints ??
            (stunHandle ? [`stun:${stunHandle.address}:${stunHandle.port}`] : []),
          stunShortBindingAllowed: stunHandle ? stunHandle.allowShortBinding : false,
          limits: {
            maxHostsPerRoom: limits.maxHostsPerRoom,
            maxClientsPerRoom: limits.maxClientsPerRoom,
            maxTunnelsPerClient: limits.maxTunnelsPerClient,
            maxInnerFrameBytes: RELAY_MAX_INNER_FRAME_BYTES,
            heartbeatIntervalMs: limits.heartbeatIntervalMs,
          },
        }),
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: Math.max(MAX_BINARY_PACKET_BYTES, MAX_CONTROL_JSON_BYTES),
  });

  server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url ?? '/';
    // Reject query string tokens outright so secrets never land in reverse-proxy logs.
    if (rawUrl.includes('?')) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let role: RelayRole | null = null;
    if (rawUrl === '/relay/v1/host') role = 'host';
    else if (rawUrl === '/relay/v1/client') role = 'client';
    if (!role) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!verifyBearerToken(req.headers.authorization, accessTokens)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const remoteIp = req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const recent = (ipConnectWindow.get(remoteIp) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limits.maxConnectionsPerIpPerMin) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    recent.push(now);
    ipConnectWindow.set(remoteIp, recent);

    wss.handleUpgrade(req, socket, head, (ws) => {
      handleWsConnection(ws, role!, remoteIp);
    });
  });

  const handleWsConnection = (ws: WebSocket, fixedRole: RelayRole, remoteIp: string) => {
    const wsConnId16 = randomBytes(16);
    const wsConnIdHex = wsConnId16.toString('hex');
    const conn: ManagedConnection = {
      ws,
      role: fixedRole,
      wsConnId16,
      wsConnIdHex,
      remoteIp,
      admitted: false,
      roomId: null,
      hostId: null,
      presence: null,
      alive: true,
      controlQueue: [],
      tunnelQueues: new Map(),
      rrOrder: [],
      flushing: false,
      tunnelOpenTimestamps: [],
      activeTunnelIds: new Set(),
    };
    connections.add(conn);

    const challenge32 = randomBytes(32);
    let pendingChallenge: PendingChallenge | null = {
      challenge32,
      wsConnId16,
      wsConnIdHex,
      role: fixedRole,
      expiresAtMs: Date.now() + CHALLENGE_TTL_MS,
      timer: setTimeout(() => {
        if (!conn.admitted && conn.ws.readyState === WebSocket.OPEN) {
          conn.ws.close(4001, 'CHALLENGE_TIMEOUT');
        }
      }, CHALLENGE_TTL_MS),
    };
    pendingChallenge.timer.unref();

    sendControl(
      conn,
      {
        type: 'challenge',
        protocolVersion: RELAY_PROTOCOL_VERSION,
        challenge: challenge32.toString('base64url'),
        wsConnId: wsConnId16.toString('base64url'),
        role: fixedRole,
        canonicalOrigin: resolvedOrigin,
        serverTimeMs: Date.now(),
      },
      () => scheduleFlush(conn),
    );

    ws.on('pong', () => {
      conn.alive = true;
    });

    ws.on('close', () => {
      if (pendingChallenge) {
        clearTimeout(pendingChallenge.timer);
        pendingChallenge = null;
      }
      detachConnection(conn);
    });

    ws.on('error', () => {
      if (pendingChallenge) {
        clearTimeout(pendingChallenge.timer);
        pendingChallenge = null;
      }
      detachConnection(conn);
    });

    const failAndClose = (code: string, message: string, closeCode = 4003) => {
      sendControl(conn, { type: 'error', code, message }, () => scheduleFlush(conn));
      setTimeout(() => {
        if (conn.ws.readyState === WebSocket.OPEN) conn.ws.close(closeCode, code);
      }, 15).unref();
    };

    ws.on('message', (data, isBinary) => {
      conn.alive = true;
      const buf = rawDataToBuffer(data);

      if (isBinary) {
        if (!conn.admitted) {
          ws.close(4003, 'NOT_ADMITTED');
          return;
        }
        if (buf.byteLength > MAX_BINARY_PACKET_BYTES) {
          ws.close(4009, 'FRAME_TOO_LARGE');
          return;
        }
        let unpacked;
        try {
          unpacked = unpackOuterEncryptedFrame(buf);
        } catch {
          ws.close(4002, 'MALFORMED_BINARY_FRAME');
          return;
        }
        const tunnelIdHex = Buffer.from(unpacked.relayTunnelId16).toString('hex');
        const tunnel = tunnels.get(tunnelIdHex);
        if (!tunnel) return;
        if (conn === tunnel.client && unpacked.direction === 'c2h') {
          tunnel.lastActivityMs = Date.now();
          enqueueTunnelPacket(tunnel.host, tunnelIdHex, buf);
        } else if (conn === tunnel.host && unpacked.direction === 'h2c') {
          tunnel.lastActivityMs = Date.now();
          enqueueTunnelPacket(tunnel.client, tunnelIdHex, buf);
        } else {
          closeTunnel(tunnelIdHex, 'RELAY_DIRECTION_MISMATCH', true);
        }
        return;
      }

      if (buf.byteLength > MAX_CONTROL_JSON_BYTES) {
        failAndClose('CONTROL_TOO_LARGE', 'Control message exceeds limit', 4009);
        return;
      }
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(buf.toString('utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Invalid control object');
        }
        msg = parsed as Record<string, unknown>;
      } catch {
        failAndClose('INVALID_JSON', 'Malformed JSON control message', 4002);
        return;
      }

      // Admission / Registration (one-time challenge destroyed on very first attempt)
      if (!conn.admitted) {
        if (!pendingChallenge) {
          failAndClose('CHALLENGE_CONSUMED', 'Challenge already consumed');
          return;
        }
        const activeChallenge = pendingChallenge;
        pendingChallenge = null; // Destroy immediately regardless of outcome!
        clearTimeout(activeChallenge.timer);
        if (Date.now() > activeChallenge.expiresAtMs) {
          failAndClose('CHALLENGE_EXPIRED', 'Challenge expired', 4001);
          return;
        }

        const expectedType = fixedRole === 'host' ? 'host_register' : 'client_admit';
        if (msg.type !== expectedType) {
          failAndClose('INVALID_ADMISSION_TYPE', `Expected ${expectedType}`);
          return;
        }
        const roomId = typeof msg.roomId === 'string' ? msg.roomId : '';
        const roomAdmitPub32 = decodeBase64UrlStrict(msg.roomAdmitPub, 32);
        const roomAdmitSig64 = decodeBase64UrlStrict(msg.roomAdmitSig, 64);
        const timestampMs = typeof msg.timestampMs === 'number' ? msg.timestampMs : Number.NaN;
        if (!roomId || !roomAdmitPub32 || !roomAdmitSig64 || !Number.isSafeInteger(timestampMs)) {
          failAndClose('INVALID_ROOM_ADMISSION', 'Missing required room admission fields');
          return;
        }

        const roomCheck = verifyRoomAdmission({
          roomAdmitPub32,
          challenge32: activeChallenge.challenge32,
          wsConnId16: activeChallenge.wsConnId16,
          canonicalOrigin: resolvedOrigin,
          roomId,
          fixedRole,
          timestampMs,
          signature64: roomAdmitSig64,
        });
        if (!roomCheck.ok) {
          failAndClose('RELAY_AUTH_FAILED', roomCheck.reason);
          return;
        }

        if (fixedRole === 'client') {
          const room = getOrCreateRoom(roomId);
          if (room.clients.size >= limits.maxClientsPerRoom) {
            failAndClose('RELAY_RATE_LIMITED', 'Room client capacity reached', 4008);
            return;
          }
          conn.admitted = true;
          conn.roomId = roomId;
          room.clients.set(conn.wsConnIdHex, conn);
          sendControl(
            conn,
            { type: 'admitted', roomId, wsConnId: conn.wsConnId16.toString('base64url') },
            () => scheduleFlush(conn),
          );
          const peers = [...room.hosts.values()]
            .map((h) => h.presence)
            .filter((p): p is RelayHostPresence => Boolean(p));
          sendControl(conn, { type: 'peer_list', roomId, peers }, () => scheduleFlush(conn));
          return;
        }

        // Host atomic dual-proof verification
        let target;
        try {
          target = parseRelayMachineTarget(msg.target);
        } catch {
          failAndClose('INVALID_HOST_TARGET', 'Invalid target in host_register');
          return;
        }
        const certPem = typeof msg.certPem === 'string' ? msg.certPem : '';
        const identityProof = decodeBase64UrlStrict(msg.identityProof);
        const displayName = typeof msg.displayName === 'string' ? msg.displayName.trim() : '';
        const platform = msg.platform;
        const supportsAntigravity = Boolean(msg.supportsAntigravity);
        if (
          !certPem ||
          certPem.length > 16_384 ||
          !identityProof ||
          !displayName ||
          utf8Bytes(displayName).byteLength > RELAY_MAX_DISPLAY_NAME_BYTES ||
          (platform !== 'darwin' &&
            platform !== 'win32' &&
            platform !== 'linux' &&
            platform !== 'unknown')
        ) {
          failAndClose('INVALID_HOST_REGISTER', 'Invalid host_register fields');
          return;
        }

        const hostVerify = verifyHostRegistration({
          certPem,
          challenge32: activeChallenge.challenge32,
          wsConnId16: activeChallenge.wsConnId16,
          canonicalOrigin: resolvedOrigin,
          roomId,
          target,
          timestampMs,
          identityProof,
        });
        if (!hostVerify.ok) {
          failAndClose('RELAY_AUTH_FAILED', hostVerify.error);
          return;
        }

        const room = getOrCreateRoom(roomId);
        const existingHost = room.hosts.get(target.hostId);
        if (existingHost && existingHost !== conn) {
          if (existingHost.presence?.fingerprint !== hostVerify.fingerprint) {
            failAndClose(
              'HOST_IDENTITY_CONFLICT',
              'Host ID is already online in this room with a different certificate fingerprint',
              4009,
            );
            return;
          }
          // Same fingerprint reconnect: atomically replace stale host connection.
          for (const tid of [...existingHost.activeTunnelIds]) {
            closeTunnel(tid, 'HOST_RECONNECTED', true);
          }
          existingHost.roomId = null;
          existingHost.ws.close(4000, 'REPLACED_BY_RECONNECT');
        } else if (!existingHost && room.hosts.size >= limits.maxHostsPerRoom) {
          failAndClose('RELAY_RATE_LIMITED', 'Room host capacity reached', 4008);
          return;
        }

        const nextEpoch = (room.hostEpochs.get(target.hostId) ?? 0) + 1;
        room.hostEpochs.set(target.hostId, nextEpoch);
        const presence = parseRelayHostPresence({
          hostId: target.hostId,
          target,
          displayName,
          platform,
          fingerprint: hostVerify.fingerprint,
          supportsAntigravity,
          protocolVersion: RELAY_PROTOCOL_VERSION,
          connectionEpoch: nextEpoch,
          onlineSince: new Date().toISOString(),
        });

        conn.admitted = true;
        conn.roomId = roomId;
        conn.hostId = target.hostId;
        conn.presence = presence;
        room.hosts.set(target.hostId, conn);

        sendControl(
          conn,
          {
            type: 'registered',
            roomId,
            hostId: target.hostId,
            fingerprint: hostVerify.fingerprint,
            connectionEpoch: nextEpoch,
            heartbeatIntervalMs: limits.heartbeatIntervalMs,
          },
          () => scheduleFlush(conn),
        );
        broadcastToRoomClients(room, { type: 'peer_online', roomId, peer: presence });
        return;
      }

      // Admitted control routing
      const room = conn.roomId ? rooms.get(conn.roomId) : undefined;
      if (!room) {
        ws.close(4003, 'ROOM_MISSING');
        return;
      }

      if (msg.type === 'peer_list_request' && conn.role === 'client') {
        const peers = [...room.hosts.values()]
          .map((h) => h.presence)
          .filter((p): p is RelayHostPresence => Boolean(p));
        sendControl(conn, { type: 'peer_list', roomId: room.roomId, peers }, () =>
          scheduleFlush(conn),
        );
        return;
      }

      if (msg.type === 'tunnel_open' && conn.role === 'client') {
        const clientReqId = typeof msg.clientReqId === 'string' ? msg.clientReqId : '';
        const targetHostId = typeof msg.targetHostId === 'string' ? msg.targetHostId : '';
        const clientEphPub = decodeBase64UrlStrict(msg.clientEphPub, 32);
        const clientNonce = decodeBase64UrlStrict(msg.clientNonce, 16);
        const clientCaps = Array.isArray(msg.clientCaps)
          ? msg.clientCaps
              .filter((c): c is string => typeof c === 'string' && c.length <= 64)
              .slice(0, 32)
          : [];
        if (!clientReqId || !targetHostId || !clientEphPub || !clientNonce) {
          sendControl(
            conn,
            { type: 'tunnel_reject', clientReqId, code: 'INVALID_TUNNEL_OPEN' },
            () => scheduleFlush(conn),
          );
          return;
        }
        const now = Date.now();
        conn.tunnelOpenTimestamps = conn.tunnelOpenTimestamps.filter((t) => now - t < 10_000);
        if (
          conn.tunnelOpenTimestamps.length >= limits.maxTunnelOpensPer10s ||
          conn.activeTunnelIds.size >= limits.maxTunnelsPerClient
        ) {
          sendControl(
            conn,
            { type: 'tunnel_reject', clientReqId, code: 'RELAY_RATE_LIMITED' },
            () => scheduleFlush(conn),
          );
          return;
        }
        const targetHost = room.hosts.get(targetHostId);
        if (!targetHost || targetHost.ws.readyState !== WebSocket.OPEN) {
          sendControl(
            conn,
            { type: 'tunnel_reject', clientReqId, code: 'RELAY_PEER_OFFLINE' },
            () => scheduleFlush(conn),
          );
          return;
        }

        conn.tunnelOpenTimestamps.push(now);
        const tunnelId16 = randomBytes(16);
        const tunnelIdHex = tunnelId16.toString('hex');
        const tunnel: ActiveTunnel = {
          tunnelIdHex,
          tunnelId16,
          roomId: room.roomId,
          client: conn,
          host: targetHost,
          accepted: false,
          createdAtMs: now,
          lastActivityMs: now,
        };
        tunnel.openTimer = setTimeout(() => {
          if (!tunnel.accepted) {
            sendControl(
              conn,
              { type: 'tunnel_reject', clientReqId, code: 'RELAY_HANDSHAKE_FAILED' },
              () => scheduleFlush(conn),
            );
            closeTunnel(tunnelIdHex, 'HANDSHAKE_TIMEOUT', false);
          }
        }, 15_000);
        tunnel.openTimer.unref();

        tunnels.set(tunnelIdHex, tunnel);
        conn.activeTunnelIds.add(tunnelIdHex);
        targetHost.activeTunnelIds.add(tunnelIdHex);

        sendControl(
          targetHost,
          {
            type: 'tunnel_open',
            clientReqId,
            relayTunnelId: tunnelId16.toString('base64url'),
            clientConnId: conn.wsConnIdHex,
            targetHostId,
            clientEphPub: clientEphPub.toString('base64url'),
            clientNonce: clientNonce.toString('base64url'),
            clientCaps,
          },
          () => scheduleFlush(targetHost),
        );
        return;
      }

      if (msg.type === 'tunnel_accept' && conn.role === 'host') {
        const tunnelId16 = decodeBase64UrlStrict(msg.relayTunnelId, 16);
        if (!tunnelId16) return;
        const tunnelIdHex = tunnelId16.toString('hex');
        const tunnel = tunnels.get(tunnelIdHex);
        if (!tunnel || tunnel.host !== conn || tunnel.accepted) return;
        tunnel.accepted = true;
        tunnel.lastActivityMs = Date.now();
        if (tunnel.openTimer) {
          clearTimeout(tunnel.openTimer);
          tunnel.openTimer = undefined;
        }
        sendControl(
          tunnel.client,
          {
            type: 'tunnel_accept',
            clientReqId: msg.clientReqId,
            relayTunnelId: msg.relayTunnelId,
            hostEphPub: msg.hostEphPub,
            hostNonce: msg.hostNonce,
            certPem: msg.certPem,
            target: msg.target,
            hostCaps: msg.hostCaps,
            hostSig: msg.hostSig,
            hostFinished: msg.hostFinished,
          },
          () => scheduleFlush(tunnel.client),
        );
        return;
      }

      if (msg.type === 'tunnel_reject' && conn.role === 'host') {
        const tunnelId16 = decodeBase64UrlStrict(msg.relayTunnelId, 16);
        if (!tunnelId16) return;
        const tunnelIdHex = tunnelId16.toString('hex');
        const tunnel = tunnels.get(tunnelIdHex);
        if (!tunnel || tunnel.host !== conn) return;
        sendControl(
          tunnel.client,
          {
            type: 'tunnel_reject',
            clientReqId: msg.clientReqId,
            relayTunnelId: msg.relayTunnelId,
            code: typeof msg.code === 'string' ? msg.code : 'RELAY_HANDSHAKE_FAILED',
          },
          () => scheduleFlush(tunnel.client),
        );
        closeTunnel(tunnelIdHex, 'REJECTED_BY_HOST', false);
        return;
      }

      if (msg.type === 'tunnel_close') {
        const tunnelId16 = decodeBase64UrlStrict(msg.relayTunnelId, 16);
        if (!tunnelId16) return;
        const tunnelIdHex = tunnelId16.toString('hex');
        const tunnel = tunnels.get(tunnelIdHex);
        if (!tunnel || (tunnel.client !== conn && tunnel.host !== conn)) return;
        closeTunnel(tunnelIdHex, typeof msg.code === 'string' ? msg.code : 'PEER_CLOSED', true);
        return;
      }

      if (msg.type === 'client_admit' || msg.type === 'host_register') {
        sendControl(
          conn,
          {
            type: 'error',
            code: 'CHALLENGE_CONSUMED',
            message: 'Connection is already admitted; admission challenge is one-time',
          },
          () => scheduleFlush(conn),
        );
        return;
      }

      sendControl(
        conn,
        {
          type: 'error',
          code: 'UNSUPPORTED_CONTROL_MESSAGE',
          message: `Unsupported control message type: ${String(msg.type ?? '')}`,
        },
        () => scheduleFlush(conn),
      );
    });
  };

  // Heartbeat + stalled-tunnel eviction loop
  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const conn of [...connections]) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      conn.alive = false;
      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.ping();
      }
      // Close ONLY stalled slow tunnels; never punish healthy tunnels on the same Host WS.
      for (const [tid, q] of [...conn.tunnelQueues]) {
        if (
          q.stalledSinceMs !== null &&
          now - q.stalledSinceMs > limits.tunnelBackpressureStallMs
        ) {
          closeTunnel(tid, 'TUNNEL_BACKPRESSURE_CLOSED', true);
        }
      }
    }
    for (const [tid, tunnel] of [...tunnels]) {
      if (now - tunnel.lastActivityMs > limits.idleTimeoutMs * 4) {
        closeTunnel(tid, 'IDLE_TIMEOUT', true);
      }
    }
  }, limits.heartbeatIntervalMs);
  heartbeatTimer.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bindAddress, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address for relay-gateway');
  if (!resolvedOrigin) {
    const hostPart = addr.address.includes(':') ? `[${addr.address}]` : addr.address;
    resolvedOrigin = canonicalRelayOrigin(`http://${hostPart}:${addr.port}`, {
      allowLoopbackHttp: true,
      allowPrivateHttps: true,
    });
  }

  return {
    server,
    address: addr.address,
    port: addr.port,
    canonicalOrigin: resolvedOrigin,
    stun: stunHandle,
    stats: () => {
      let onlineHosts = 0;
      let onlineClients = 0;
      for (const room of rooms.values()) {
        onlineHosts += room.hosts.size;
        onlineClients += room.clients.size;
      }
      return {
        rooms: rooms.size,
        onlineHosts,
        onlineClients,
        activeTunnels: tunnels.size,
        globalBufferedBytes,
      };
    },
    close: async () => {
      clearInterval(heartbeatTimer);
      for (const tid of [...tunnels.keys()]) {
        closeTunnel(tid, 'GATEWAY_SHUTDOWN', false);
      }
      for (const conn of [...connections]) {
        conn.ws.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (stunHandle) await stunHandle.close();
    },
  };
}
