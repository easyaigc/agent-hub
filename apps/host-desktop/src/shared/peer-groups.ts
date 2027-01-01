import type { PeerComputerDto } from './ipc-contract.js';
import { resolvePeerRowPresentation, type PeerAgentKind } from './peer-status.js';

/** Local management is independent of any optional outbound device binding. */
export function buildComputerLists(
  peers: readonly PeerComputerDto[],
  candidates: readonly PeerComputerDto[],
) {
  const localPeers = peers.filter((peer) => peer.isLocalMachine);
  const localById = new Map(localPeers.map((peer) => [peer.id, peer]));
  // Group before filtering: dropping one of three services on a shared IP must
  // not turn an ambiguous address into a match. Never hide an unmarked sibling.
  const remoteGroups = (groups: PeerComputerDto[][]) =>
    groups
      .map((group) =>
        group.filter((peer) => {
          // A candidate may predate detection of the exact local service.
          const local = localById.get(peer.id);
          return !peer.isLocalMachine && (!local || local.fingerprint !== peer.fingerprint);
        }),
      )
      .filter((group) => group.length > 0);
  return {
    localPeers,
    overviewGroups: remoteGroups(groupComputerPeers(peers, candidates)),
    discoveryGroups: remoteGroups(groupComputerPeers(candidates)),
  };
}

/** Display only. No route, identity, capability or credential is inherited by a sibling. */
export function groupComputerPeers(
  peers: readonly PeerComputerDto[],
  candidates: readonly PeerComputerDto[] = [],
): PeerComputerDto[][] {
  const current = new Map(candidates.map((p) => [p.id, p]));
  const byAddress = new Map<string, PeerComputerDto[]>();
  for (const peer of peers) {
    if (peer.certificateChanged || peer.reachabilityStatus === 'tls_mismatch') continue;
    const candidate = current.get(peer.id);
    if (candidate && candidate.fingerprint !== peer.fingerprint) continue;
    const addresses = new Set<string>();
    if (peer.isLocalMachine) {
      addresses.add('this-device');
    }
    for (const route of (candidate ?? peer).routes) {
      // Advertised alternatives and saved, disconnected routes can belong to another
      // machine. Only use a verified route, never the display name or relay server.
      if (
        !route.lastVerifiedAt ||
        (!candidate &&
          peer.discoveryStatus === 'saved' &&
          (!route.active || peer.connectionStatus !== 'connected'))
      )
        continue;
      try {
        const url = new URL(route.endpoint);
        if (url.protocol !== 'https:' || url.username || url.password) continue;
        const host = url.hostname;
        if (
          /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)\d[\d.]*$/.test(
            host,
          ) ||
          /^\[f[cd][0-9a-f:]+\]$/.test(host)
        )
          addresses.add(host);
      } catch {
        // Invalid routes are still shown separately with their own repair actions.
      }
    }
    for (const address of addresses) {
      const entries = byAddress.get(address) ?? [];
      entries.push(peer);
      byAddress.set(address, entries);
    }
  }
  // Only a one-to-one Codex/EasyWork match can share a heading. Multiple
  // runtimes behind the same address stay independent, even across several NICs.
  const matches = new Map<string, PeerComputerDto | null>();
  for (const entries of byAddress.values()) {
    if (entries.length < 2) continue;
    for (const peer of entries) {
      const neighbor = entries.length === 2 ? entries.find((other) => other !== peer) : null;
      const previous = matches.get(peer.id);
      matches.set(
        peer.id,
        previous === undefined || previous === neighbor ? (neighbor ?? null) : null,
      );
    }
  }
  const result: PeerComputerDto[][] = [];
  const seen = new Set<string>();
  for (const peer of peers) {
    if (seen.has(peer.id)) continue;
    const sibling = matches.get(peer.id);
    if (sibling && sibling.agentId !== peer.agentId && matches.get(sibling.id) === peer) {
      seen.add(sibling.id);
      result.push(peer.agentId === 'codex' ? [peer, sibling] : [sibling, peer]);
    } else {
      result.push([peer]);
    }
  }
  return result;
}

/** The first agent supplies the row action. Only first-time pairing is shared per Host. */
export function buildPeerAgentRows(peer: PeerComputerDto): [PeerAgentKind, ...PeerAgentKind[]][] {
  if (peer.agentId === 'easywork') return [['easywork']];
  const allowed = peer.authorizationMeta?.allowedAgents;
  const agents: PeerAgentKind[] = [];
  if (allowed?.length) {
    if (allowed.includes('codex')) agents.push('codex');
    if (allowed.includes('antigravity') && (peer.supportsAntigravity || peer.antigravity)) {
      agents.push('antigravity');
    }
  }
  if (agents.length === 0) {
    agents.push('codex');
    if (peer.supportsAntigravity) agents.push('antigravity');
  }
  if (
    agents.length === 2 &&
    peer.authorizationStatus === 'unpaired' &&
    resolvePeerRowPresentation(peer, 'codex').actionKind === 'pair'
  ) {
    return [['codex', 'antigravity']];
  }
  return agents.map((agent) => [agent]);
}

export function directPairingMethod(peer: PeerComputerDto, transport: 'direct' | 'relay') {
  if (transport === 'relay' || peer.connectionMode === 'host-key') return 'host-key';
  if (peer.agentId === 'easywork' && peer.easyWorkPairing === 'code') return 'easywork-code';
  return 'automatic';
}
