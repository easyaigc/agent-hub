import { parentPort, workerData } from 'node:worker_threads';
import { isIP } from 'node:net';
import { Bonjour } from 'bonjour-service';
import { directBonjourFailureCode, selectDirectBonjourOptions } from './direct-bonjour.js';

// Only public discovery metadata enters this worker. No token, desktop RPC or HTTPS listener.
const input = workerData as {
  instanceName: string;
  dnsHost: string;
  hostId: string;
  port: number;
  addresses: string[];
};
if (
  !parentPort ||
  !input ||
  typeof input.instanceName !== 'string' ||
  Buffer.byteLength(input.instanceName) > 63 ||
  typeof input.hostId !== 'string' ||
  !Number.isInteger(input.port) ||
  !Array.isArray(input.addresses) ||
  !input.addresses.length ||
  input.addresses.some((value) => typeof value !== 'string' || !isIP(value))
)
  throw new Error('Invalid direct Bonjour worker input');
let closed = false;
let announced = false;
const publishState = (phase: 'probing' | 'announced-local' | 'failed', code?: string) =>
  parentPort?.postMessage({ phase, instanceName: input.instanceName, ...(code ? { code } : {}) });
const close = () => {
  if (closed) return;
  closed = true;
  clearInterval(timer);
  if (bonjour) bonjour.unpublishAll(() => bonjour?.destroy(() => parentPort?.close()));
  else parentPort?.close();
};
parentPort.on('message', (message: unknown) => {
  if (message && typeof message === 'object' && (message as { kind?: unknown }).kind === 'close')
    close();
});
// bonjour-service forwards constructor opts directly to multicast-dns despite a narrower .d.ts type.
const bonjour = new Bonjour(
  selectDirectBonjourOptions(input.addresses) as ConstructorParameters<typeof Bonjour>[0],
  (error: { code?: unknown }) => {
    if (closed) return;
    const code = directBonjourFailureCode(error?.code);
    publishState('failed', code);
    close();
  },
);
const service = bonjour.publish({
  name: input.instanceName,
  host: input.dnsHost,
  type: 'codex-host',
  port: input.port,
  probe: true,
  txt: { hostId: input.hostId, version: '1', port: String(input.port) },
});
const addresses = new Set(input.addresses);
const records = service
  .records()
  .filter((record) =>
    record.type === 'A' || record.type === 'AAAA'
      ? addresses.has(String(record.data).toLowerCase().split('%')[0]!)
      : true,
  );
// Use the same address records for announcement and goodbye after an interface changes.
service.records = () => records.map((record) => ({ ...record }));
const startedAt = performance.now();
service.on('up', () => {
  if (closed) return;
  announced = true;
  publishState('announced-local');
});
publishState('probing');
const timer = setInterval(() => {
  if (!service.activated || (!announced && performance.now() - startedAt > 10_000)) {
    publishState(
      'failed',
      service.activated ? 'MDNS_ANNOUNCEMENT_TIMEOUT' : 'MDNS_SERVICE_INACTIVE',
    );
    close();
  }
}, 1000);
