import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocket, type RawData } from 'ws';
import {
  classifyRelayRoute,
  decodeUtf8Strict,
  machineRuntimeTargetKey,
  normalizeCanonicalPath,
  parseRelayMachineTarget,
  RELAY_FRAME_FLAGS,
  RELAY_INNER_FRAME_TYPE,
  RELAY_MAX_DISPLAY_NAME_BYTES,
  RELAY_SESSION_WINDOW_BYTES,
  RELAY_STREAM_WINDOW_BYTES,
  relayOriginToWsUrl,
  stripRelayMachineTarget,
  utf8Bytes,
  type NetworkMode,
  type RelayAbortReason,
  type RelayConnectionState,
  type RelayHostDescriptor,
  type RelayInnerFrame,
  type RelayMachineTarget,
  type RelayRuntimeStatus,
  type RuntimeTarget,
} from '@codex-manage/protocol';
import {
  computeX25519SharedSecret,
  deriveRelayRoomKeys,
  deriveRelayTunnelKeys,
  generateEphemeralX25519,
  RelayAeadChannel,
  signHostRegistration,
  signRoomAdmission,
  signWithHostPrivateKey,
  verifyMacEqual,
  type DerivedRelayRoomKeys,
  type ResolvedNetworkConfig,
} from '@codex-manage/service-runtime';
import type { HostTlsIdentity } from './host-identity-tls.js';
import type { PrivateConnectionAuthResult } from './private-connections.js';
import {
  asNodeHttpPair,
  HOST_SUPPORTS_ZSTD,
  RelayStreamIncomingMessage,
  RelayStreamServerResponse,
  type StreamCreditSink,
} from './relay-http-bridge.js';

const HALF_OPEN_TIMEOUT_MS = 10_000;
const UNAUTHENTICATED_TTL_MS = 30_000;
const MAX_UNAUTHENTICATED_TUNNELS = 4;
const MAX_CONCURRENT_STREAMS_PER_TUNNEL = 32;
const BACKOFF_SCHEDULE_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const;

export interface RelayClaimDispatcher {
  masterToken: string;
  claim: (input: unknown) => unknown;
  claimWithGrant: (suppliedBearerToken: Buffer, input: unknown) => unknown | null;
}

export interface HostRelayConnectorOptions {
  name: string;
  tlsIdentity: HostTlsIdentity;
  target: () => RuntimeTarget;
  supportsAntigravity: () => boolean;
  authenticateDevice: (suppliedToken: Buffer, target: RuntimeTarget) => PrivateConnectionAuthResult;
  trackDeviceChannel: (publicKeySha256: string, close: () => void) => () => void;
  claimDispatcher: RelayClaimDispatcher;
  dispatchHttp: (
    request: IncomingMessage,
    response: ServerResponse,
    context: { transport: 'relay' | 'p2p'; networkMode: NetworkMode },
  ) => Promise<void>;
  onNetworkModeApplied?: (networkMode: NetworkMode) => Promise<void> | void;
}

interface PendingWindowWaiter {
  streamId: number;
  bytes: number;
  onReady: () => void;
}

interface HostRelayStream {
  streamId: number;
  req: RelayStreamIncomingMessage;
  res: RelayStreamServerResponse;
  sendWindow: number;
  closed: boolean;
}

type TunnelPhase = 'half_open' | 'unauthenticated' | 'authenticated';

interface HostRelayTunnel {
  tunnelIdHex: string;
  tunnelId16: Buffer;
  clientConnId: string;
  phase: TunnelPhase;
  handshakeTarget: RelayMachineTarget;
  negotiatedEncoding: 'zstd' | 'gzip' | 'identity';
  expectedClientFinished32: Buffer;
  channel: RelayAeadChannel;
  streams: Map<number, HostRelayStream>;
  sessionSendWindow: number;
  windowWaiters: PendingWindowWaiter[];
  devicePublicKeySha256: string | null;
  untrackDevice: (() => void) | null;
  phaseTimer: ReturnType<typeof setTimeout> | undefined;
  closed: boolean;
}

function hostPlatform(): 'darwin' | 'win32' | 'linux' | 'unknown' {
  if (
    process.platform === 'darwin' ||
    process.platform === 'win32' ||
    process.platform === 'linux'
  ) {
    return process.platform;
  }
  return 'unknown';
}

function clampDisplayName(raw: string): string {
  const trimmed = raw.trim() || 'Agent Hub Host';
  if (utf8Bytes(trimmed).byteLength <= RELAY_MAX_DISPLAY_NAME_BYTES) return trimmed;
  let out = '';
  for (const ch of trimmed) {
    if (utf8Bytes(out + ch).byteLength > RELAY_MAX_DISPLAY_NAME_BYTES) break;
    out += ch;
  }
  return out || 'Agent Hub Host';
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function decodeB64Url(value: unknown, expectedBytes?: number): Buffer | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const buf = Buffer.from(value, 'base64url');
  if (expectedBytes !== undefined && buf.byteLength !== expectedBytes) return null;
  return buf;
}

export class HostRelayConnector {
  private readonly options: HostRelayConnectorOptions;
  private config: ResolvedNetworkConfig;
  private connectionState: RelayConnectionState = 'disabled';
  private connectionEpoch = 0;
  private lastConnectedAt: string | null = null;
  private lastErrorCode: string | null = null;
  private lastErrorMessage: string | null = null;
  private generation = 0;
  private ws: WebSocket | null = null;
  private roomKeys: DerivedRelayRoomKeys | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectAttempt = 0;
  private closed = false;

  private readonly tunnels = new Map<string, HostRelayTunnel>();
  private globalTunnelOpenTokens = 20;
  private globalTunnelOpenLastMs = Date.now();
  private readonly clientTunnelOpenWindow = new Map<string, number[]>();
  private readonly claimAttemptByClient = new Map<string, number[]>();
  private globalClaimTokens = 15;
  private globalClaimLastMs = Date.now();

  constructor(options: HostRelayConnectorOptions, initialConfig: ResolvedNetworkConfig) {
    this.options = options;
    this.config = initialConfig;
  }

  start(): void {
    this.closed = false;
    void this.applyConfig(this.config);
  }

  async applyConfig(next: ResolvedNetworkConfig): Promise<void> {
    if (this.closed) return;
    this.config = next;
    await this.options.onNetworkModeApplied?.(next.networkMode);

    // Tear down any previous room/generation connection cleanly so old rooms never reconnect.
    this.generation += 1;
    this.teardownActiveConnection();

    if (next.networkMode === 'direct' || !next.relayUrl || !next.roomSecret) {
      this.connectionState = 'disabled';
      this.lastErrorCode = null;
      this.lastErrorMessage = null;
      return;
    }

    try {
      this.roomKeys = deriveRelayRoomKeys(next.roomSecret, next.relayUrl);
    } catch (err) {
      this.connectionState = 'error';
      this.lastErrorCode = 'RELAY_ROOM_INVALID';
      this.lastErrorMessage = err instanceof Error ? err.message : 'Invalid relay room secret';
      return;
    }

    this.reconnectAttempt = 0;
    this.connectGeneration(this.generation);
  }

  status(): RelayRuntimeStatus {
    let activeAuthenticatedTunnels = 0;
    let activeUnauthenticatedTunnels = 0;
    for (const t of this.tunnels.values()) {
      if (t.phase === 'authenticated') activeAuthenticatedTunnels++;
      else activeUnauthenticatedTunnels++;
    }
    return {
      configRevision: this.config.configRevision,
      networkMode: this.config.networkMode,
      connectionState: this.connectionState,
      relayUrl: this.config.relayUrl,
      roomId: this.config.roomId,
      connectionEpoch: this.connectionEpoch,
      activeAuthenticatedTunnels,
      activeUnauthenticatedTunnels,
      activeP2pChannels: 0, // L3b remains disabled until independent benchmark gate passes.
      lastConnectedAt: this.lastConnectedAt,
      lastErrorCode: this.lastErrorCode,
      lastErrorMessage: this.lastErrorMessage,
      checkedAt: new Date().toISOString(),
    };
  }

  close(): void {
    this.closed = true;
    this.generation += 1;
    this.teardownActiveConnection();
    this.connectionState = 'disabled';
  }

  private teardownActiveConnection(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    for (const tunnelIdHex of [...this.tunnels.keys()]) {
      this.destroyTunnel(tunnelIdHex, 'HOST_DISCONNECTED', false);
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.removeAllListeners();
        old.on('error', () => {});
        if (old.readyState === WebSocket.CONNECTING) {
          old.terminate();
        } else if (old.readyState === WebSocket.OPEN) {
          old.close();
        }
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleReconnect(gen: number): void {
    if (this.closed || gen !== this.generation || this.config.networkMode === 'direct') return;
    const baseMs =
      BACKOFF_SCHEDULE_MS[Math.min(this.reconnectAttempt, BACKOFF_SCHEDULE_MS.length - 1)]!;
    this.reconnectAttempt += 1;
    const jitter = Math.floor(Math.random() * Math.min(500, baseMs * 0.2));
    this.connectionState = 'reconnecting';
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.closed && gen === this.generation) {
        this.connectGeneration(gen);
      }
    }, baseMs + jitter);
    this.reconnectTimer.unref();
  }

  private connectGeneration(gen: number): void {
    const relayUrl = this.config.relayUrl;
    const roomKeys = this.roomKeys;
    if (!relayUrl || !roomKeys) return;

    const wsUrl = relayOriginToWsUrl(relayUrl, '/relay/v1/host');
    this.connectionState = 'connecting';
    const headers: Record<string, string> = {};
    if (this.config.accessToken) {
      headers.Authorization = `Bearer ${this.config.accessToken}`;
    }

    const ws = new WebSocket(wsUrl, {
      headers,
      handshakeTimeout: 10_000,
    });
    this.ws = ws;

    ws.on('open', () => {
      if (gen !== this.generation) {
        ws.close();
        return;
      }
      this.connectionState = 'authenticating';
    });

    ws.on('message', (data, isBinary) => {
      if (gen !== this.generation) return;
      const buf = rawDataToBuffer(data);
      if (isBinary) {
        this.handleBinaryPacket(buf);
      } else {
        this.handleControlMessage(ws, buf, gen);
      }
    });

    ws.on('close', (code, reasonBuf) => {
      if (gen !== this.generation) return;
      if (this.ws === ws) this.ws = null;
      for (const tid of [...this.tunnels.keys()]) {
        this.destroyTunnel(tid, 'GATEWAY_DISCONNECTED', false);
      }
      const reason = reasonBuf.toString('utf8') || `WS_CLOSED_${code}`;
      this.lastErrorCode = reason;
      this.lastErrorMessage = `Relay connection closed (${code})`;
      this.scheduleReconnect(gen);
    });

    ws.on('error', (err) => {
      if (gen !== this.generation) return;
      this.lastErrorCode = 'RELAY_UNREACHABLE';
      this.lastErrorMessage = err.message;
    });
  }

  private sendWsControl(message: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message), { binary: false });
    }
  }

  private sendWsBinary(packet: Buffer): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(packet, { binary: true });
    }
  }

  private handleControlMessage(ws: WebSocket, buf: Buffer, gen: number): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(buf.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'challenge') {
      const relayUrl = this.config.relayUrl;
      const roomKeys = this.roomKeys;
      if (!relayUrl || !roomKeys) return;
      const challenge32 = decodeB64Url(msg.challenge, 32);
      const wsConnId16 = decodeB64Url(msg.wsConnId, 16);
      if (!challenge32 || !wsConnId16) {
        ws.close(4002, 'INVALID_CHALLENGE');
        return;
      }
      const timestampMs = Date.now();
      const target = stripRelayMachineTarget(this.options.target());
      const roomAdmitSig = signRoomAdmission(roomKeys.roomAdmitPrivKey, {
        challenge32,
        wsConnId16,
        canonicalOrigin: relayUrl,
        roomId: roomKeys.roomId,
        role: 'host',
        timestampMs,
      });
      const identityProof = signHostRegistration(this.options.tlsIdentity.keyPem, {
        challenge32,
        wsConnId16,
        canonicalOrigin: relayUrl,
        roomId: roomKeys.roomId,
        target,
        timestampMs,
      });
      this.sendWsControl({
        type: 'host_register',
        roomId: roomKeys.roomId,
        roomAdmitPub: roomKeys.roomAdmitPub32.toString('base64url'),
        timestampMs,
        roomAdmitSig: roomAdmitSig.toString('base64url'),
        target,
        certPem: this.options.tlsIdentity.certPem,
        identityProof: identityProof.toString('base64url'),
        displayName: clampDisplayName(this.options.name),
        platform: hostPlatform(),
        supportsAntigravity: this.options.supportsAntigravity(),
      });
      return;
    }

    if (msg.type === 'registered') {
      if (gen !== this.generation) return;
      this.connectionState = 'online';
      this.reconnectAttempt = 0;
      this.connectionEpoch =
        typeof msg.connectionEpoch === 'number' ? msg.connectionEpoch : this.connectionEpoch + 1;
      this.lastConnectedAt = new Date().toISOString();
      this.lastErrorCode = null;
      this.lastErrorMessage = null;
      return;
    }

    if (msg.type === 'error') {
      this.connectionState = 'error';
      this.lastErrorCode = typeof msg.code === 'string' ? msg.code : 'RELAY_ERROR';
      this.lastErrorMessage = typeof msg.message === 'string' ? msg.message : 'Relay error';
      return;
    }

    if (msg.type === 'tunnel_open') {
      this.handleTunnelOpen(msg);
      return;
    }

    if (msg.type === 'tunnel_close') {
      const tunnelId16 = decodeB64Url(msg.relayTunnelId, 16);
      if (!tunnelId16) return;
      this.destroyTunnel(tunnelId16.toString('hex'), 'PEER_CLOSED', false);
    }
  }

  private allowPreSignatureTunnelOpen(clientConnId: string): boolean {
    const now = Date.now();
    const elapsedSec = (now - this.globalTunnelOpenLastMs) / 1000;
    this.globalTunnelOpenTokens = Math.min(20, this.globalTunnelOpenTokens + elapsedSec * 20);
    this.globalTunnelOpenLastMs = now;
    if (this.globalTunnelOpenTokens < 1) return false;

    const recent = (this.clientTunnelOpenWindow.get(clientConnId) ?? []).filter(
      (t) => now - t < 10_000,
    );
    if (recent.length >= 5) return false;

    this.globalTunnelOpenTokens -= 1;
    recent.push(now);
    this.clientTunnelOpenWindow.set(clientConnId, recent);
    if (this.clientTunnelOpenWindow.size > 1024) this.clientTunnelOpenWindow.clear();
    return true;
  }

  private allowClaimAttempt(clientConnId: string): boolean {
    const now = Date.now();
    const elapsedSec = (now - this.globalClaimLastMs) / 1000;
    this.globalClaimTokens = Math.min(15, this.globalClaimTokens + elapsedSec * 0.5);
    this.globalClaimLastMs = now;
    if (this.globalClaimTokens < 1) return false;

    const recent = (this.claimAttemptByClient.get(clientConnId) ?? []).filter(
      (t) => now - t < 60_000,
    );
    if (recent.length >= 5) return false;

    this.globalClaimTokens -= 1;
    recent.push(now);
    this.claimAttemptByClient.set(clientConnId, recent);
    if (this.claimAttemptByClient.size > 1024) this.claimAttemptByClient.clear();
    return true;
  }

  private countUnauthenticatedTunnels(): number {
    let count = 0;
    for (const t of this.tunnels.values()) {
      if (t.phase === 'half_open' || t.phase === 'unauthenticated') count++;
    }
    return count;
  }

  private handleTunnelOpen(msg: Record<string, unknown>): void {
    const relayUrl = this.config.relayUrl;
    const roomKeys = this.roomKeys;
    const clientReqId = typeof msg.clientReqId === 'string' ? msg.clientReqId : '';
    const relayTunnelId16 = decodeB64Url(msg.relayTunnelId, 16);
    const clientConnId = typeof msg.clientConnId === 'string' ? msg.clientConnId : '';
    const clientEphPub32 = decodeB64Url(msg.clientEphPub, 32);
    const clientNonce16 = decodeB64Url(msg.clientNonce, 16);
    const clientCaps = Array.isArray(msg.clientCaps)
      ? msg.clientCaps.filter((c): c is string => typeof c === 'string' && c.length <= 64)
      : [];

    if (
      !relayUrl ||
      !roomKeys ||
      !relayTunnelId16 ||
      !clientConnId ||
      !clientEphPub32 ||
      !clientNonce16
    ) {
      return;
    }

    const rejectOpen = (code: string) => {
      this.sendWsControl({
        type: 'tunnel_reject',
        clientReqId,
        relayTunnelId: relayTunnelId16.toString('base64url'),
        code,
      });
    };

    // Rate-limit BEFORE performing any expensive RSA-PSS/ECDSA private-key signing.
    if (!this.allowPreSignatureTunnelOpen(clientConnId)) {
      rejectOpen('RELAY_RATE_LIMITED');
      return;
    }

    if (this.countUnauthenticatedTunnels() >= MAX_UNAUTHENTICATED_TUNNELS) {
      rejectOpen('RELAY_RATE_LIMITED');
      return;
    }

    const tunnelIdHex = relayTunnelId16.toString('hex');
    if (this.tunnels.has(tunnelIdHex)) {
      rejectOpen('TUNNEL_COLLISION');
      return;
    }

    const handshakeTarget = stripRelayMachineTarget(this.options.target());
    const negotiatedEncoding: 'zstd' | 'gzip' | 'identity' =
      HOST_SUPPORTS_ZSTD && clientCaps.includes('enc:zstd')
        ? 'zstd'
        : clientCaps.includes('enc:gzip')
          ? 'gzip'
          : 'identity';
    const hostCaps = [`enc:${negotiatedEncoding}`, 'relay-e2ee:v1'];

    let derived;
    let hostEph;
    let hostNonce16: Buffer;
    let hostSig: Buffer;
    try {
      hostEph = generateEphemeralX25519();
      hostNonce16 = randomBytes(16);
      const sharedSecret = computeX25519SharedSecret(
        hostEph.privateKey,
        hostEph.publicKey32,
        clientEphPub32,
      );
      derived = deriveRelayTunnelKeys({
        canonicalOrigin: relayUrl,
        roomId: roomKeys.roomId,
        roomE2eePsk32: roomKeys.roomE2eePsk32,
        target: handshakeTarget,
        relayTunnelId16,
        clientEphPub32,
        clientNonce16,
        hostEphPub32: hostEph.publicKey32,
        hostNonce16,
        hostCertFingerprintHex: this.options.tlsIdentity.fingerprint,
        clientCaps,
        hostCaps,
        x25519SharedSecret32: sharedSecret,
      });
      hostSig = signWithHostPrivateKey(this.options.tlsIdentity.keyPem, derived.transcript);
    } catch {
      rejectOpen('RELAY_HANDSHAKE_FAILED');
      return;
    }

    const channel = new RelayAeadChannel({
      relayTunnelId16,
      role: 'host',
      keys: derived,
    });

    const halfOpenTimer = setTimeout(() => {
      if (tunnel.phase === 'half_open') {
        this.destroyTunnel(tunnelIdHex, 'HALF_OPEN_TIMEOUT', true);
      }
    }, HALF_OPEN_TIMEOUT_MS);
    halfOpenTimer.unref();
    const tunnel: HostRelayTunnel = {
      tunnelIdHex,
      tunnelId16: relayTunnelId16,
      clientConnId,
      phase: 'half_open',
      handshakeTarget,
      negotiatedEncoding,
      expectedClientFinished32: derived.clientFinished32,
      channel,
      streams: new Map(),
      sessionSendWindow: RELAY_SESSION_WINDOW_BYTES,
      windowWaiters: [],
      devicePublicKeySha256: null,
      untrackDevice: null,
      phaseTimer: halfOpenTimer,
      closed: false,
    };
    this.tunnels.set(tunnelIdHex, tunnel);

    this.sendWsControl({
      type: 'tunnel_accept',
      clientReqId,
      relayTunnelId: relayTunnelId16.toString('base64url'),
      hostEphPub: hostEph.publicKey32.toString('base64url'),
      hostNonce: hostNonce16.toString('base64url'),
      certPem: this.options.tlsIdentity.certPem,
      target: handshakeTarget,
      hostCaps,
      hostSig: hostSig.toString('base64url'),
      hostFinished: derived.hostFinished32.toString('base64url'),
    });
  }

  private destroyTunnel(tunnelIdHex: string, code: string, notifyGateway: boolean): void {
    const tunnel = this.tunnels.get(tunnelIdHex);
    if (!tunnel || tunnel.closed) return;
    tunnel.closed = true;
    this.tunnels.delete(tunnelIdHex);
    if (tunnel.phaseTimer) {
      clearTimeout(tunnel.phaseTimer);
      tunnel.phaseTimer = undefined;
    }
    if (tunnel.untrackDevice) {
      tunnel.untrackDevice();
      tunnel.untrackDevice = null;
    }
    for (const stream of tunnel.streams.values()) {
      stream.closed = true;
      stream.req.abortFromPeer('CLIENT_ABORT');
      stream.res.abortFromPeer();
    }
    tunnel.streams.clear();
    tunnel.windowWaiters.length = 0;
    if (notifyGateway) {
      this.sendWsControl({
        type: 'tunnel_close',
        relayTunnelId: tunnel.tunnelId16.toString('base64url'),
        code,
      });
    }
  }

  private sendEncryptedFrame(tunnel: HostRelayTunnel, frame: RelayInnerFrame): void {
    if (tunnel.closed) return;
    try {
      const packet = tunnel.channel.encryptInnerFrame(frame);
      this.sendWsBinary(packet);
    } catch {
      this.destroyTunnel(tunnel.tunnelIdHex, 'ENCRYPT_FAILED', true);
    }
  }

  private flushWindowWaiters(tunnel: HostRelayTunnel): void {
    let progressed = true;
    while (progressed && tunnel.windowWaiters.length > 0) {
      progressed = false;
      for (let i = 0; i < tunnel.windowWaiters.length; i++) {
        const w = tunnel.windowWaiters[i]!;
        const stream = tunnel.streams.get(w.streamId);
        if (!stream || stream.closed) {
          tunnel.windowWaiters.splice(i, 1);
          i--;
          continue;
        }
        if (tunnel.sessionSendWindow >= w.bytes && stream.sendWindow >= w.bytes) {
          tunnel.sessionSendWindow -= w.bytes;
          stream.sendWindow -= w.bytes;
          tunnel.windowWaiters.splice(i, 1);
          progressed = true;
          w.onReady();
          break;
        }
      }
    }
  }

  private handleBinaryPacket(packet: Buffer): void {
    if (packet.byteLength < 27 + 16) return;
    const tunnelIdHex = packet.subarray(1, 17).toString('hex');
    const tunnel = this.tunnels.get(tunnelIdHex);
    if (!tunnel || tunnel.closed) return;

    let decoded;
    try {
      decoded = tunnel.channel.decryptOuterPacket(packet);
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'RELAY_AEAD_AUTH_FAILED';
      this.destroyTunnel(tunnelIdHex, code, true);
      return;
    }

    const { frame } = decoded;

    // Phase 1: HALF_OPEN must receive seq=1 0x0A TUNNEL_FINISHED before anything else.
    if (tunnel.phase === 'half_open') {
      if (frame.frameType !== RELAY_INNER_FRAME_TYPE.TUNNEL_FINISHED || decoded.seq !== 1n) {
        this.destroyTunnel(tunnelIdHex, 'EXPECTED_TUNNEL_FINISHED', true);
        return;
      }
      let clientFinished: Buffer | null = null;
      try {
        const parsed = JSON.parse(decodeUtf8Strict(frame.payload)) as { clientFinished?: unknown };
        clientFinished = decodeB64Url(parsed.clientFinished, 32);
      } catch {
        /* invalid JSON */
      }
      if (!clientFinished || !verifyMacEqual(tunnel.expectedClientFinished32, clientFinished)) {
        this.destroyTunnel(tunnelIdHex, 'KEY_CONFIRMATION_FAILED', true);
        return;
      }
      tunnel.phase = 'unauthenticated';
      if (tunnel.phaseTimer) clearTimeout(tunnel.phaseTimer);
      const unauthTimer = setTimeout(() => {
        if (tunnel.phase === 'unauthenticated') {
          this.destroyTunnel(tunnelIdHex, 'UNAUTHENTICATED_TTL_EXPIRED', true);
        }
      }, UNAUTHENTICATED_TTL_MS);
      unauthTimer.unref();
      tunnel.phaseTimer = unauthTimer;
      return;
    }

    // Control frames
    if (frame.frameType === RELAY_INNER_FRAME_TYPE.PING_PONG) {
      if ((frame.flags & RELAY_FRAME_FLAGS.PONG) === 0) {
        this.sendEncryptedFrame(tunnel, {
          frameType: RELAY_INNER_FRAME_TYPE.PING_PONG,
          flags: RELAY_FRAME_FLAGS.PONG,
          streamId: 0,
          payload: frame.payload,
        });
      }
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH) {
      this.handleTunnelAuth(tunnel, frame.payload);
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.P2P_SIGNAL) {
      // L3b remains disabled pending independent benchmark gate; explicitly reject negotiation.
      this.sendEncryptedFrame(tunnel, {
        frameType: RELAY_INNER_FRAME_TYPE.P2P_SIGNAL,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: frame.streamId,
        payload: Buffer.from(
          JSON.stringify({ ok: false, code: 'P2P_DISABLED', message: 'L3b P2P is disabled' }),
          'utf8',
        ),
      });
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.STREAM_WINDOW) {
      if (frame.payload.byteLength !== 4) {
        this.destroyTunnel(tunnelIdHex, 'INVALID_WINDOW_FRAME', true);
        return;
      }
      const increment = Buffer.from(frame.payload).readUInt32BE(0);
      if (increment === 0) return;
      if (frame.streamId === 0) {
        tunnel.sessionSendWindow = Math.min(
          RELAY_SESSION_WINDOW_BYTES,
          tunnel.sessionSendWindow + increment,
        );
      } else {
        const stream = tunnel.streams.get(frame.streamId);
        if (stream) {
          stream.sendWindow = Math.min(RELAY_STREAM_WINDOW_BYTES, stream.sendWindow + increment);
        }
      }
      this.flushWindowWaiters(tunnel);
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.STREAM_ABORT) {
      const stream = tunnel.streams.get(frame.streamId);
      if (stream) {
        stream.closed = true;
        tunnel.streams.delete(frame.streamId);
        stream.req.abortFromPeer('CLIENT_ABORT');
        stream.res.abortFromPeer();
      }
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.HTTP_REQ_HEAD) {
      this.handleHttpRequestHead(tunnel, frame);
      return;
    }

    if (frame.frameType === RELAY_INNER_FRAME_TYPE.HTTP_REQ_BODY) {
      const stream = tunnel.streams.get(frame.streamId);
      if (!stream || stream.closed) {
        // Late data frame for an already-closed/aborted stream: settle session credit immediately.
        if (frame.payload.byteLength > 0) {
          const inc = Buffer.alloc(4);
          inc.writeUInt32BE(frame.payload.byteLength, 0);
          this.sendEncryptedFrame(tunnel, {
            frameType: RELAY_INNER_FRAME_TYPE.STREAM_WINDOW,
            flags: RELAY_FRAME_FLAGS.NONE,
            streamId: 0,
            payload: inc,
          });
        }
        return;
      }
      stream.req.pushPeerBodyFrame(frame.payload, frame.flags);
    }
  }

  private handleTunnelAuth(tunnel: HostRelayTunnel, payload: Uint8Array): void {
    if (tunnel.phase !== 'unauthenticated') {
      this.sendEncryptedFrame(tunnel, {
        frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ ok: false, code: 'ALREADY_AUTHENTICATED' }), 'utf8'),
      });
      return;
    }
    let deviceToken: string;
    let authTarget: RelayMachineTarget;
    try {
      const parsed = JSON.parse(decodeUtf8Strict(payload)) as {
        deviceToken?: unknown;
        target?: unknown;
      };
      if (typeof parsed.deviceToken !== 'string' || !parsed.deviceToken) {
        throw new Error('Missing deviceToken');
      }
      deviceToken = parsed.deviceToken;
      authTarget = parseRelayMachineTarget(parsed.target);
    } catch {
      this.sendEncryptedFrame(tunnel, {
        frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ ok: false, code: 'INVALID_TUNNEL_AUTH' }), 'utf8'),
      });
      return;
    }

    const currentTarget = this.options.target();
    const expectedKey = machineRuntimeTargetKey(currentTarget);
    if (
      machineRuntimeTargetKey(authTarget) !== expectedKey ||
      machineRuntimeTargetKey(tunnel.handshakeTarget) !== expectedKey
    ) {
      this.sendEncryptedFrame(tunnel, {
        frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ ok: false, code: 'TARGET_MISMATCH' }), 'utf8'),
      });
      return;
    }

    // Explicitly forbid Master Host Key from authenticating a relay tunnel.
    const suppliedBuf = Buffer.from(deviceToken, 'utf8');
    const masterBuf = Buffer.from(this.options.claimDispatcher.masterToken, 'utf8');
    if (
      suppliedBuf.byteLength === masterBuf.byteLength &&
      timingSafeEqual(suppliedBuf, masterBuf)
    ) {
      this.sendEncryptedFrame(tunnel, {
        frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: 0,
        payload: Buffer.from(
          JSON.stringify({
            ok: false,
            code: 'MASTER_KEY_FORBIDDEN_OVER_RELAY',
            message: 'Master Host Key cannot authenticate relay tunnels; use device credential',
          }),
          'utf8',
        ),
      });
      return;
    }

    const auth = this.options.authenticateDevice(suppliedBuf, currentTarget);
    if (!auth.ok) {
      const code = auth.reason === 'expired' ? 'AUTH_GRANT_EXPIRED' : 'CREDENTIALS_REJECTED';
      this.sendEncryptedFrame(tunnel, {
        frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH,
        flags: RELAY_FRAME_FLAGS.END_STREAM,
        streamId: 0,
        payload: Buffer.from(JSON.stringify({ ok: false, code }), 'utf8'),
      });
      return;
    }

    tunnel.phase = 'authenticated';
    tunnel.devicePublicKeySha256 = auth.publicKeySha256;
    if (tunnel.phaseTimer) {
      clearTimeout(tunnel.phaseTimer);
      tunnel.phaseTimer = undefined;
    }
    // Track tunnel under PrivateConnections revocation/expiry listener immediately.
    tunnel.untrackDevice = this.options.trackDeviceChannel(auth.publicKeySha256, () => {
      this.destroyTunnel(tunnel.tunnelIdHex, 'AUTH_GRANT_REVOKED', true);
    });

    this.sendEncryptedFrame(tunnel, {
      frameType: RELAY_INNER_FRAME_TYPE.TUNNEL_AUTH,
      flags: RELAY_FRAME_FLAGS.END_STREAM,
      streamId: 0,
      payload: Buffer.from(
        JSON.stringify({
          ok: true,
          publicKeySha256: auth.publicKeySha256,
          grantType: auth.grantType,
          allowedAgents: auth.allowedAgents,
          expiresAt: auth.expiresAt,
        }),
        'utf8',
      ),
    });
  }

  private sendImmediateJsonResponse(
    tunnel: HostRelayTunnel,
    streamId: number,
    statusCode: number,
    bodyObj: Record<string, unknown>,
  ): void {
    const bodyBytes = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const headBytes = Buffer.from(
      JSON.stringify({
        statusCode,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        },
      }),
      'utf8',
    );
    this.sendEncryptedFrame(tunnel, {
      frameType: RELAY_INNER_FRAME_TYPE.HTTP_RES_HEAD,
      flags: RELAY_FRAME_FLAGS.NONE,
      streamId,
      payload: headBytes,
    });
    this.sendEncryptedFrame(tunnel, {
      frameType: RELAY_INNER_FRAME_TYPE.HTTP_RES_BODY,
      flags: RELAY_FRAME_FLAGS.END_STREAM,
      streamId,
      payload: bodyBytes,
    });
  }

  private handleHttpRequestHead(tunnel: HostRelayTunnel, frame: RelayInnerFrame): void {
    if (frame.streamId === 0 || tunnel.streams.has(frame.streamId)) {
      this.destroyTunnel(tunnel.tunnelIdHex, 'INVALID_STREAM_ID', true);
      return;
    }
    if (tunnel.streams.size >= MAX_CONCURRENT_STREAMS_PER_TUNNEL) {
      this.sendImmediateJsonResponse(tunnel, frame.streamId, 429, {
        code: 'TOO_MANY_STREAMS',
        error: 'Too many concurrent streams on tunnel',
      });
      return;
    }

    let method: string;
    let rawPath: string;
    let headers: Record<string, string>;
    try {
      const parsed = JSON.parse(decodeUtf8Strict(frame.payload)) as {
        method?: unknown;
        path?: unknown;
        headers?: unknown;
      };
      if (typeof parsed.method !== 'string' || typeof parsed.path !== 'string') {
        throw new Error('Missing method or path');
      }
      method = parsed.method.toUpperCase();
      rawPath = parsed.path;
      headers = {};
      if (parsed.headers && typeof parsed.headers === 'object' && !Array.isArray(parsed.headers)) {
        for (const [k, v] of Object.entries(parsed.headers as Record<string, unknown>)) {
          if (typeof v === 'string') headers[k.toLowerCase()] = v;
        }
      }
    } catch {
      this.sendImmediateJsonResponse(tunnel, frame.streamId, 400, {
        code: 'INVALID_HTTP_HEAD',
        error: 'Malformed HTTP request head frame',
      });
      return;
    }

    let normalized;
    try {
      normalized = normalizeCanonicalPath(rawPath);
    } catch {
      this.sendImmediateJsonResponse(tunnel, frame.streamId, 400, {
        code: 'INVALID_PATH',
        error: 'Non-canonical request path',
      });
      return;
    }

    const isAuthenticated = tunnel.phase === 'authenticated';
    const decision = classifyRelayRoute(method, normalized.canonicalPath, {
      authenticated: isAuthenticated,
      transport: 'relay',
      networkMode: this.config.networkMode,
    });
    if (!decision.allowed) {
      this.sendImmediateJsonResponse(tunnel, frame.streamId, decision.status, {
        code: decision.code,
        error: decision.message,
      });
      return;
    }

    // Address-free, account-free relay descriptor
    if (method === 'GET' && normalized.canonicalPath === '/relay-host') {
      const desc: RelayHostDescriptor = {
        version: 1,
        agentId: 'codex',
        name: clampDisplayName(this.options.name),
        platform: hostPlatform(),
        target: stripRelayMachineTarget(this.options.target()),
        fingerprint: this.options.tlsIdentity.fingerprint,
        connectionMode: 'host-key',
        supportsAntigravity: this.options.supportsAntigravity(),
      };
      this.sendImmediateJsonResponse(
        tunnel,
        frame.streamId,
        200,
        desc as unknown as Record<string, unknown>,
      );
      return;
    }

    // Authenticated tunnel: enforce exact same device identity on EVERY stream (no identity switching / no Master Key).
    if (isAuthenticated) {
      const authHeader = headers.authorization ?? '';
      if (!authHeader.startsWith('Bearer ')) {
        this.sendImmediateJsonResponse(tunnel, frame.streamId, 401, {
          code: 'CREDENTIALS_REJECTED',
          error: 'Missing Bearer credential',
        });
        return;
      }
      const supplied = Buffer.from(authHeader.slice(7), 'utf8');
      const auth = this.options.authenticateDevice(supplied, this.options.target());
      if (!auth.ok || auth.publicKeySha256 !== tunnel.devicePublicKeySha256) {
        this.sendImmediateJsonResponse(tunnel, frame.streamId, 403, {
          code: 'IDENTITY_MISMATCH',
          error: 'Stream credential does not match tunnel authenticated device',
        });
        return;
      }
    }

    const streamId = frame.streamId;
    const cleanupStream = () => {
      const entry = tunnel.streams.get(streamId);
      if (entry && !entry.closed) {
        entry.closed = true;
        tunnel.streams.delete(streamId);
      }
    };

    const sink: StreamCreditSink = {
      sendFrame: (f) => this.sendEncryptedFrame(tunnel, f),
      consumeSendWindow: (sid, bytes, onReady) => {
        if (bytes <= 0) {
          onReady();
          return;
        }
        const entry = tunnel.streams.get(sid);
        if (!entry || entry.closed) return;
        if (tunnel.sessionSendWindow >= bytes && entry.sendWindow >= bytes) {
          tunnel.sessionSendWindow -= bytes;
          entry.sendWindow -= bytes;
          onReady();
          return;
        }
        tunnel.windowWaiters.push({ streamId: sid, bytes, onReady });
      },
      refundRecvWindow: (sid, bytes, sessionOnly) => {
        if (bytes <= 0 || tunnel.closed) return;
        const inc = Buffer.alloc(4);
        inc.writeUInt32BE(bytes, 0);
        this.sendEncryptedFrame(tunnel, {
          frameType: RELAY_INNER_FRAME_TYPE.STREAM_WINDOW,
          flags: RELAY_FRAME_FLAGS.NONE,
          streamId: 0,
          payload: inc,
        });
        if (!sessionOnly && tunnel.streams.has(sid)) {
          this.sendEncryptedFrame(tunnel, {
            frameType: RELAY_INNER_FRAME_TYPE.STREAM_WINDOW,
            flags: RELAY_FRAME_FLAGS.NONE,
            streamId: sid,
            payload: inc,
          });
        }
      },
      abortStream: (sid, reason: RelayAbortReason) => {
        this.sendEncryptedFrame(tunnel, {
          frameType: RELAY_INNER_FRAME_TYPE.STREAM_ABORT,
          flags: RELAY_FRAME_FLAGS.END_STREAM,
          streamId: sid,
          payload: Buffer.from(JSON.stringify({ reason }), 'utf8'),
        });
        cleanupStream();
      },
    };

    const req = new RelayStreamIncomingMessage({
      streamId,
      method,
      url: rawPath,
      headers,
      endStream: (frame.flags & RELAY_FRAME_FLAGS.END_STREAM) !== 0,
      bodyPolicy: decision.bodyPolicy,
      sink,
      onCleanup: () => {
        /* Stream remains active until response completes or aborts. */
      },
    });
    const res = new RelayStreamServerResponse({
      streamId,
      sink,
      negotiatedEncoding: tunnel.negotiatedEncoding,
      onCleanup: cleanupStream,
    });

    tunnel.streams.set(streamId, {
      streamId,
      req,
      res,
      sendWindow: RELAY_STREAM_WINDOW_BYTES,
      closed: false,
    });

    if (method === 'POST' && normalized.canonicalPath === '/connection/claim') {
      void this.handleClaimRequest(tunnel, req, res);
      return;
    }

    const pair = asNodeHttpPair(req, res);
    void this.options
      .dispatchHttp(pair.request, pair.response, {
        transport: 'relay',
        networkMode: this.config.networkMode,
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        }
        if (!res.writableEnded) res.end(JSON.stringify({ code: 'INTERNAL_ERROR' }));
      });
  }

  private async handleClaimRequest(
    tunnel: HostRelayTunnel,
    req: RelayStreamIncomingMessage,
    res: RelayStreamServerResponse,
  ): Promise<void> {
    if (!this.allowClaimAttempt(tunnel.clientConnId)) {
      res.writeHead(429, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({
          code: 'RELAY_RATE_LIMITED',
          error: 'Too many pairing claim attempts',
        }),
      );
      return;
    }
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const hasBearer = authHeader.startsWith('Bearer ');
    const supplied = Buffer.from(hasBearer ? authHeader.slice(7) : '', 'utf8');
    const master = Buffer.from(this.options.claimDispatcher.masterToken, 'utf8');
    const isMaster =
      hasBearer && supplied.byteLength === master.byteLength && timingSafeEqual(supplied, master);
    if (!hasBearer) {
      res.writeHead(401, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (req.headers['content-type'] !== 'application/json') {
      res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'Invalid content type' }));
      return;
    }
    const parts: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.byteLength;
        if (total > 8192) {
          res.writeHead(413, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: 'Request too large' }));
          return;
        }
        parts.push(b);
      }
      const input = JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
      const reply = isMaster
        ? this.options.claimDispatcher.claim(input)
        : this.options.claimDispatcher.claimWithGrant(supplied, input);
      if (reply === null) {
        res.writeHead(401, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(reply));
    } catch (err) {
      const status =
        typeof (err as { status?: unknown }).status === 'number'
          ? (err as { status: number }).status
          : 400;
      const code =
        typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : undefined;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : 'Claim failed',
          ...(code ? { code } : {}),
        }),
      );
    }
  }
}
