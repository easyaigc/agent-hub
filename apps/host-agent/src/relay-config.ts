import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertStrongRoomSecret,
  canonicalRelayOrigin,
  parseNetworkMode,
  type RelayRuntimeConfigSummary,
} from '@codex-manage/protocol';
import {
  assertSafePrivateRead,
  buildNextPersistedNetworkConfig,
  defaultNetworkConfig,
  deriveRelayRoomKeys,
  resolvePersistedNetworkConfig,
  SharedNetworkVault,
  summarizeNetworkConfig,
  writeAtomicPrivateFile,
  type PersistedNetworkConfigV1,
  type ResolvedNetworkConfig,
  type UpdateNetworkConfigInput,
} from '@codex-manage/service-runtime';
import { protectWindowsStateFile } from '@codex-manage/codex-adapter';

export const HOST_RELAY_CONFIG_FILENAME = 'relay-config-v1.json';
const HOST_RELAY_AAD_SCOPE = 'host-relay-config-v1';

/**
 * Authoritative Host-side relay configuration store (`<hostStateDir>/relay-config-v1.json`).
 * Secrets are ALWAYS encrypted with the shared non-Electron vault (`network-vault-v1.key`);
 * plaintext roomSecret / accessToken are never persisted on disk.
 * Environment variables act only as bootstrap defaults when the config file does not exist
 * (or when HOST_AGENT_RELAY_CONFIG_LOCKED=1 is explicitly set for isolated test runs).
 */
export class HostRelayConfigStore {
  readonly filePath: string;
  readonly vault: SharedNetworkVault;

  constructor(options: { stateDirectory: string; configDir?: string }) {
    this.filePath = join(options.stateDirectory, HOST_RELAY_CONFIG_FILENAME);
    this.vault = new SharedNetworkVault({
      ...(options.configDir ? { configDir: options.configDir } : {}),
      extraProtectedFiles: [this.filePath],
    });
  }

  private fromEnvBootstrap(): ResolvedNetworkConfig {
    const rawMode = process.env.HOST_AGENT_NETWORK_MODE?.trim();
    const networkMode = rawMode ? parseNetworkMode(rawMode) : 'direct';
    const allowLoopbackHttp = process.env.HOST_AGENT_RELAY_ALLOW_LOOPBACK_HTTP === '1';
    const allowPrivateHttps = process.env.HOST_AGENT_RELAY_ALLOW_PRIVATE_HTTPS === '1';
    const rawUrl = process.env.HOST_AGENT_RELAY_URL?.trim();
    const rawSecret = process.env.HOST_AGENT_RELAY_ROOM_SECRET?.trim();
    const rawToken = process.env.HOST_AGENT_RELAY_ACCESS_TOKEN?.trim();
    const p2pEnabled = process.env.HOST_AGENT_RELAY_P2P === '1';

    const relayUrl = rawUrl
      ? canonicalRelayOrigin(rawUrl, { allowLoopbackHttp, allowPrivateHttps })
      : null;
    const roomSecret = rawSecret ? assertStrongRoomSecret(rawSecret) : null;
    const accessToken = rawToken || null;
    const roomId = relayUrl && roomSecret ? deriveRelayRoomKeys(roomSecret, relayUrl).roomId : null;

    if (networkMode !== 'direct' && (!relayUrl || !roomSecret)) {
      return defaultNetworkConfig();
    }
    return {
      configRevision: 0,
      networkMode,
      relayUrl,
      roomId,
      roomSecret,
      accessToken,
      p2pEnabled,
      allowLoopbackHttp,
      allowPrivateHttps,
      updatedAt: new Date(0).toISOString(),
    };
  }

  read(): ResolvedNetworkConfig {
    if (process.env.HOST_AGENT_RELAY_CONFIG_LOCKED === '1') {
      return this.fromEnvBootstrap();
    }
    if (!existsSync(this.filePath)) {
      return this.fromEnvBootstrap();
    }
    assertSafePrivateRead(this.filePath, false);
    const persisted = JSON.parse(readFileSync(this.filePath, 'utf8')) as PersistedNetworkConfigV1;
    return resolvePersistedNetworkConfig(persisted, this.vault, HOST_RELAY_AAD_SCOPE);
  }

  summary(): RelayRuntimeConfigSummary {
    return summarizeNetworkConfig(this.read());
  }

  update(input: UpdateNetworkConfigInput): ResolvedNetworkConfig {
    if (process.env.HOST_AGENT_RELAY_CONFIG_LOCKED === '1') {
      throw Object.assign(new Error('HOST_RELAY_CONFIG_LOCKED'), {
        code: 'HOST_RELAY_CONFIG_LOCKED',
        status: 403,
      });
    }
    const current = this.read();
    const { persisted, resolved } = buildNextPersistedNetworkConfig(
      current,
      input,
      this.vault,
      HOST_RELAY_AAD_SCOPE,
    );
    writeAtomicPrivateFile(this.filePath, JSON.stringify(persisted, null, 2) + '\n');
    protectWindowsStateFile(this.filePath);
    return resolved;
  }
}
