import type { RuntimeTarget } from './agent-management.js';
import { notificationObject, parseNotificationTarget } from './notifications.js';
import { encodeTlv } from './relay-transport.js';

export interface CodexPrivateConnectionClaim {
  version: 1;
  target: RuntimeTarget;
  publicKey: string;
}
export interface CodexPrivateConnectionReply extends CodexPrivateConnectionClaim {
  ephemeralPublicKey: string;
  nonce: string;
  ciphertext: string;
}
export function parseCodexPrivateConnectionClaim(value: unknown): CodexPrivateConnectionClaim {
  const row = notificationObject(value, ['version', 'target', 'publicKey']);
  const target = parseNotificationTarget(row.target);
  if (
    row.version !== 1 ||
    target.agentId !== 'codex' ||
    typeof row.publicKey !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(row.publicKey)
  )
    throw Error('Invalid private connection claim');
  return { version: 1, target, publicKey: row.publicKey };
}
/** Length-prefixed UTF-16 fields, encoded as UTF-8 for HKDF and AEAD AAD. */
export function codexPrivateConnectionContext(target: RuntimeTarget, publicKey: string): string {
  return [
    'agent-hub-codex-private-connection-v1',
    target.agentId,
    target.hostId,
    target.workspaceId,
    target.runtimeId,
    target.account?.authority ?? '',
    target.account?.subject ?? '',
    publicKey,
  ]
    .map((field) => String(field.length) + ':' + field)
    .join('');
}

export interface ReciprocalPairingMachineTarget {
  agentId: 'codex';
  hostId: string;
  workspaceId: string;
  runtimeId: string;
}

export interface ReciprocalProofTranscriptInput {
  version: 1;
  challengeId: string;
  challengeNonce: string;
  requesterTarget: ReciprocalPairingMachineTarget;
  requesterPublicKey: string;
  issuerTarget: ReciprocalPairingMachineTarget;
  issuerFingerprint: string;
  grantType: 'permanent' | 'temporary';
  allowedAgents: readonly ('codex' | 'antigravity')[];
  expiresAt: string | null;
  endpoints: readonly string[];
  relayRoomId?: string;
  supportsAntigravity: boolean;
  reply: CodexPrivateConnectionReply;
}

/**
 * Pure-ES canonical TLV byte encoding for reciprocal pairing TLS proof-of-possession.
 * Uses uint32be length-prefixed UTF-8 frames (compatible with browser/renderer + Node)
 * and binds challenge, identities, policy, routes, and encrypted reply ciphertext.
 */
export function buildReciprocalProofTranscript(params: ReciprocalProofTranscriptInput): Uint8Array {
  const sortedAgents = [...new Set(params.allowedAgents)].sort().join(',');
  const normalizedEndpoints = params.endpoints.join('\n');
  return encodeTlv(
    'agent-hub-reciprocal-pairing-v1',
    String(params.version),
    params.challengeId,
    params.challengeNonce,
    params.requesterTarget.agentId,
    params.requesterTarget.hostId,
    params.requesterTarget.workspaceId,
    params.requesterTarget.runtimeId,
    params.requesterPublicKey,
    params.issuerTarget.agentId,
    params.issuerTarget.hostId,
    params.issuerTarget.workspaceId,
    params.issuerTarget.runtimeId,
    params.issuerFingerprint.toLowerCase(),
    params.grantType,
    sortedAgents,
    params.expiresAt ?? '',
    normalizedEndpoints,
    params.relayRoomId ?? '',
    params.supportsAntigravity ? '1' : '0',
    String(params.reply.version),
    params.reply.target.agentId,
    params.reply.target.hostId,
    params.reply.target.workspaceId,
    params.reply.target.runtimeId,
    params.reply.publicKey,
    params.reply.ephemeralPublicKey,
    params.reply.nonce,
    params.reply.ciphertext,
  );
}
