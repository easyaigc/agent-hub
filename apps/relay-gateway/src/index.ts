import { startRelayGateway } from './gateway-server.js';

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid integer env ${name}=${raw}`);
  }
  return parsed;
}

const accessTokens = (process.env.RELAY_ACCESS_TOKENS ?? process.env.RELAY_ACCESS_TOKEN ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const stunEnabled = process.env.RELAY_STUN_ENABLED === '1';

const handle = await startRelayGateway({
  bindAddress: process.env.RELAY_BIND ?? '127.0.0.1',
  port: envInt('RELAY_PORT', 8790),
  ...(process.env.RELAY_PUBLIC_ORIGIN ? { publicOrigin: process.env.RELAY_PUBLIC_ORIGIN } : {}),
  allowLoopbackHttp: process.env.RELAY_ALLOW_LOOPBACK_HTTP === '1',
  allowPrivateHttps: process.env.RELAY_ALLOW_PRIVATE_HTTPS === '1',
  accessTokens,
  ...(stunEnabled
    ? {
        stun: {
          enabled: true,
          bindAddress: process.env.RELAY_STUN_BIND ?? '0.0.0.0',
          port: envInt('RELAY_STUN_PORT', 3478),
          allowShortBinding: process.env.RELAY_STUN_ALLOW_SHORT_BINDING === '1',
        },
      }
    : {}),
  limits: {
    maxHostsPerRoom: envInt('RELAY_MAX_HOSTS_PER_ROOM', 64),
    maxClientsPerRoom: envInt('RELAY_MAX_CLIENTS_PER_ROOM', 128),
    maxTunnelsPerClient: envInt('RELAY_MAX_TUNNELS_PER_CLIENT', 4),
    maxTunnelQueueBytes: envInt('RELAY_MAX_TUNNEL_QUEUE_BYTES', 1024 * 1024),
    heartbeatIntervalMs: envInt('RELAY_HEARTBEAT_INTERVAL_MS', 25_000),
    idleTimeoutMs: envInt('RELAY_IDLE_TIMEOUT_MS', 90_000),
  },
});

console.log(
  JSON.stringify({
    service: 'relay-gateway',
    address: handle.address,
    port: handle.port,
    canonicalOrigin: handle.canonicalOrigin,
    requiresAccessToken: accessTokens.length > 0,
    stunPort: handle.stun?.port ?? null,
  }),
);

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
