import dgram from 'node:dgram';
import { isIP } from 'node:net';

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS_RESPONSE = 0x0101;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_HEADER_BYTES = 20;
/** Uniform conservative threshold covering IPv4 (32 B) and IPv6 (44 B) Binding responses. */
export const STUN_CONSERVATIVE_MIN_REQUEST_BYTES = 44;
const STUN_MAX_REQUEST_BYTES = 128;

export interface RelayStunServerOptions {
  bindAddress?: string;
  port?: number;
  /** Default false: drops UDP requests shorter than 44 B to prevent amplification. */
  allowShortBinding?: boolean;
  maxRequestsPerSecPerIp?: number;
}

export interface RelayStunServerHandle {
  address: string;
  port: number;
  allowShortBinding: boolean;
  close: () => Promise<void>;
}

function ipv4ToBytes(ip: string): Buffer | null {
  const clean = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(clean) !== 4) return null;
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return Buffer.from(parts);
}

function ipv6ToBytes(ip: string): Buffer | null {
  if (isIP(ip) !== 6) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(full[i]!, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

export function buildStunBindingResponse(
  transactionId12: Buffer,
  remoteAddress: string,
  remotePort: number,
): Buffer | null {
  if (transactionId12.byteLength !== 12) return null;
  const v4 = ipv4ToBytes(remoteAddress);
  const xorPort = (remotePort ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff;
  const cookieBytes = Buffer.alloc(4);
  cookieBytes.writeUInt32BE(STUN_MAGIC_COOKIE, 0);

  if (v4) {
    const attrLen = 8; // 1B zero + 1B family(0x01) + 2B xPort + 4B xAddr
    const out = Buffer.alloc(STUN_HEADER_BYTES + 4 + attrLen); // 32 bytes
    out.writeUInt16BE(STUN_BINDING_SUCCESS_RESPONSE, 0);
    out.writeUInt16BE(4 + attrLen, 2);
    out.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
    transactionId12.copy(out, 8);
    out.writeUInt16BE(STUN_ATTR_XOR_MAPPED_ADDRESS, 20);
    out.writeUInt16BE(attrLen, 22);
    out[24] = 0x00;
    out[25] = 0x01;
    out.writeUInt16BE(xorPort, 26);
    for (let i = 0; i < 4; i++) {
      out[28 + i] = v4[i]! ^ cookieBytes[i]!;
    }
    return out;
  }

  const v6 = ipv6ToBytes(remoteAddress);
  if (v6) {
    const attrLen = 20; // 1B zero + 1B family(0x02) + 2B xPort + 16B xAddr
    const out = Buffer.alloc(STUN_HEADER_BYTES + 4 + attrLen); // 44 bytes
    out.writeUInt16BE(STUN_BINDING_SUCCESS_RESPONSE, 0);
    out.writeUInt16BE(4 + attrLen, 2);
    out.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
    transactionId12.copy(out, 8);
    out.writeUInt16BE(STUN_ATTR_XOR_MAPPED_ADDRESS, 20);
    out.writeUInt16BE(attrLen, 22);
    out[24] = 0x00;
    out[25] = 0x02;
    out.writeUInt16BE(xorPort, 26);
    const mask = Buffer.concat([cookieBytes, transactionId12]);
    for (let i = 0; i < 16; i++) {
      out[28 + i] = v6[i]! ^ mask[i]!;
    }
    return out;
  }
  return null;
}

export async function startRelayStunServer(
  options: RelayStunServerOptions = {},
): Promise<RelayStunServerHandle> {
  const bindAddress = options.bindAddress ?? '0.0.0.0';
  const port = options.port ?? 3478;
  const allowShortBinding = options.allowShortBinding ?? false;
  const maxPerSec = options.maxRequestsPerSecPerIp ?? 10;
  const socketType = bindAddress.includes(':') ? 'udp6' : 'udp4';
  const socket = dgram.createSocket(socketType);

  const buckets = new Map<string, { tokens: number; lastMs: number }>();
  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [ip, bucket] of buckets) {
      if (bucket.lastMs < cutoff) buckets.delete(ip);
    }
  }, 60_000);
  cleanupTimer.unref();

  const allowIp = (ip: string): boolean => {
    const now = Date.now();
    let bucket = buckets.get(ip);
    if (!bucket) {
      if (buckets.size > 10_000) buckets.clear();
      bucket = { tokens: maxPerSec, lastMs: now };
      buckets.set(ip, bucket);
    }
    const elapsedSec = (now - bucket.lastMs) / 1000;
    bucket.tokens = Math.min(maxPerSec, bucket.tokens + elapsedSec * maxPerSec);
    bucket.lastMs = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };

  socket.on('message', (msg, rinfo) => {
    if (msg.byteLength < STUN_HEADER_BYTES || msg.byteLength > STUN_MAX_REQUEST_BYTES) return;
    if (!allowShortBinding && msg.byteLength < STUN_CONSERVATIVE_MIN_REQUEST_BYTES) return;
    const msgType = msg.readUInt16BE(0);
    const msgLen = msg.readUInt16BE(2);
    const magic = msg.readUInt32BE(4);
    if (
      msgType !== STUN_BINDING_REQUEST ||
      magic !== STUN_MAGIC_COOKIE ||
      STUN_HEADER_BYTES + msgLen !== msg.byteLength
    ) {
      return;
    }
    if (!allowIp(rinfo.address)) return;
    const txId = msg.subarray(8, 20);
    const response = buildStunBindingResponse(txId, rinfo.address, rinfo.port);
    if (!response) return;
    // Enforce non-amplification in strict mode even per-packet.
    if (!allowShortBinding && response.byteLength > msg.byteLength) return;
    socket.send(response, rinfo.port, rinfo.address);
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, bindAddress, () => {
      socket.off('error', reject);
      resolve();
    });
  });

  const bound = socket.address();
  return {
    address: bound.address,
    port: bound.port,
    allowShortBinding,
    close: async () => {
      clearInterval(cleanupTimer);
      await new Promise<void>((resolve) => socket.close(() => resolve()));
    },
  };
}
