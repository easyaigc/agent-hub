import { grantCopyBlock } from '../shared/grant-display.js';
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import {
  canonicalRelayOrigin,
  formatRelayInviteUri,
  HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY,
  HOST_LOCAL_ADMIN_MODELS_CAPABILITY,
  machineRuntimeTargetKey,
  parseRelayInviteUri,
  SCHEDULED_TASKS_CAPABILITY,
  type AttentionSnapshotResult,
  type EventDeliveriesListResult,
  type EventRoutingConversationOption,
  type EventRoutingTargetsResult,
  type EventSubscriptionRule,
  type HostAccessGrantSummary,
  type TestEventSubscriptionResult,
  type HostLocalAdminBindingSummary,
  type HostLocalAdminMachineTarget,
  type HostLocalAdminRevokeReceipt,
  type HostLocalAdminUnknownReceipt,
  type HostLifecycleOperationReceipt,
  type RelayHostPresence,
  type ScheduledTaskAgent,
  type ScheduledTaskRunRecord,
} from '@codex-manage/protocol';
import {
  applyMacOsHostLifecycle,
  compareSemver,
  createPeerEventSubscription,
  createPeerScheduledTask,
  DEFAULT_MACOS_HOST_LABEL,
  deletePeerEventSubscription,
  deletePeerScheduledTask,
  deriveRelayRoomKeys,
  detectExistingWindowsHostStateDir,
  discoverRelayRoomPeers,
  fetchEasyWorkModels,
  fetchEasyWorkWorkspace,
  fetchPeerAntigravityModels,
  fetchPeerAntigravityStatus,
  fetchPeerAttentionSnapshot,
  fetchPeerCodexModels,
  fetchPeerCodexWorkspace,
  fetchPeerEventDeliveries,
  fetchPeerEventRoutingTargets,
  fetchPeerEventSubscriptions,
  fetchPeerScheduledTaskCalendar,
  fetchPeerScheduledTaskRuns,
  fetchPeerScheduledTasks,
  generateStrongRoomSecret,
  HostLocalAdminClient,
  inspectCompanionStatus,
  installCompanionAssets,
  inspectHostInstallationAsync,
  installMacOsHostRuntime,
  LegacyHostAdminUnavailableError,
  listPeerAntigravityConversations,
  probeUnifiedPeer,
  readLifecycleOperation,
  reportPeerScheduledTaskRun,
  resolveDefaultFileTransferDirectory,
  resolveHostAutostartPlan,
  runPeerScheduledTask,
  sendPeerAntigravityMessage,
  setPeerEventSubscriptionEnabled,
  setPeerScheduledTaskEnabled,
  SharedNetworkConfigStore,
  summarizeNetworkConfig,
  testPeerEventSubscription,
  UnifiedPeerRegistry,
  uninstallMacOsHostLifecycle,
  updatePeerEventSubscription,
  updatePeerScheduledTask,
  USER_SETTINGS_FILENAME,
  UserSettingsStore,
  verifySignedReleaseManifest,
  writeHostLifecycleIntent,
  type HostInstallationSnapshot,
  type ResolvedNetworkConfig,
  type SignedHostReleaseManifest,
  type TrustAnchorKey,
  type UnifiedPeerEntry,
  type UpdateNetworkConfigInput,
} from '@codex-manage/service-runtime';
import type {
  AccessGrantsSnapshotDto,
  AgentInstallStateDto,
  AgentModelCatalogDto,
  AgentModelCatalogsSnapshotDto,
  AgentModelOptionDto,
  AgentSetupCheckDto,
  AgentSetupGuideDto,
  CompanionInstallResultDto,
  CompanionStatusDto,
  CreateAccessGrantInputDto,
  DesktopAttentionSnapshotQueryDto,
  DesktopEventDeliveriesQueryDto,
  DesktopEventSubscriptionCreateRequestDto,
  DesktopEventSubscriptionHostSummaryDto,
  DesktopEventSubscriptionsSnapshotDto,
  DesktopEventSubscriptionTargetRequestDto,
  DesktopEventSubscriptionTestRequestDto,
  DesktopEventSubscriptionToggleRequestDto,
  DesktopEventSubscriptionUpdateRequestDto,
  DesktopEventTargetConversationsQueryDto,
  DefaultModelAgentId,
  DesktopScheduledTaskCalendarBlockDto,
  DesktopScheduledTaskCalendarQueryDto,
  DesktopScheduledTaskCalendarSnapshotDto,
  DesktopScheduledTaskCreateRequestDto,
  DesktopScheduledTaskDto,
  DesktopScheduledTaskReportRequestDto,
  DesktopScheduledTaskRunRequestDto,
  DesktopScheduledTaskRunsRequestDto,
  DesktopScheduledTaskTargetRequestDto,
  DesktopScheduledTaskToggleRequestDto,
  DesktopScheduledTaskUpdateRequestDto,
  DesktopScheduledTasksSnapshotDto,
  DesktopToolIdDto,
  DesktopUpdateRecoveryResultDto,
  DesktopUpdateStateDto,
  DiagnosticEntryDto,
  DiscoverySessionDto,
  DownloadsSnapshotDto,
  EnqueueFileTransfersResultDto,
  FileTransferSettingsSnapshotDto,
  FileTransferSnapshotDto,
  HostAccessGrantCreatedDto,
  InboundBindingsSnapshotDto,
  InboundBindingViewDto,
  InstallableAgentId,
  InstallPlanDto,
  LocalInstallationDto,
  NetworkModeSnapshotDto,
  PairHostInput,
  PeerAntigravityConversationsDto,
  PeerAntigravitySendInput,
  PeerAntigravitySendResultDto,
  PeerAntigravitySummaryDto,
  PeerComputerDto,
  ReceivedFileTransferItemDto,
  RelayConnectionTestInputDto,
  RelayConnectionTestResultDto,
  RelayInviteUriResultDto,
  ScheduledTaskHostSummaryDto,
  ToolboxStateDto,
  UpdateNetworkModeInputDto,
  UpdateUserSettingsInputDto,
  UserSettingsSnapshotDto,
} from '../shared/ipc-contract.js';
import { isWorkspaceUnavailable } from '../shared/peer-status.js';
import { DesktopFileTransferManager } from './file-transfer-manager.js';
import { hostInstallErrorCode } from '../shared/host-install.js';
import { AgentInstallerManager } from './agent-installer.js';
import {
  inferPeerPlatform,
  LanDiscoveryController,
  probeHttpsHostDescriptor,
} from './discovery.js';
import { PeerConnectionManager } from './peer-client.js';
import {
  buildTrustedReleasePageUrl,
  PRODUCTION_ALLOWED_RELEASE_HOSTS,
  PRODUCTION_RELEASE_FEED_URL,
  PRODUCTION_TRUST_ANCHORS,
} from './release-trust-config.js';
import type { DesktopManagerStore } from './store.js';
import { runManagedProgram } from './managed-runtime.js';
import { resolveAdjacentRemoteCalendarDates } from '../shared/scheduled-task-timeline.js';
import { HostDesktopUpdater } from './updater.js';

/** Bounded total wall-clock timeout per peer for multi-host scheduled-task reads so offline peers fail fast. */
const REMOTE_SCHEDULED_TASKS_READ_TIMEOUT_MS = 3_000;
/** Slightly longer budget when the user explicitly targets a single remote peer. */
const REMOTE_SCHEDULED_TASKS_SINGLE_HOST_TIMEOUT_MS = 5_000;
/** Cooldown before re-probing a peer that failed or returned 404 during non-forced bulk reads. */
const REMOTE_SCHEDULED_TASKS_PROBE_COOLDOWN_MS = 60_000;

async function withTotalReadDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage = 'NETWORK_TIMEOUT',
): Promise<T> {
  // Prevent late unhandled rejections if the underlying network call settles after timeout.
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(timeoutMessage), { code: 'TIMEOUT' }));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface LocalEasyWorkProbeResult {
  peerId?: string;
  fingerprint?: string;
  easyWorkPairing?: 'automatic' | 'code';
  listening: boolean;
  endpoint: string | null;
  name?: string;
}

function grantStorageKey(target: HostLocalAdminMachineTarget, grant: HostAccessGrantSummary) {
  return JSON.stringify([machineRuntimeTargetKey(target), grant.grantId, grant.createdAt]);
}

export interface ServiceControllerOptions {
  windowsElevated?: boolean;
  hostStateDir?: string;
  /** Unified `~/.config/agent-hub` directory shared between Desktop Manager and agent-hub CLI. */
  unifiedConfigDir?: string;
  /** Optional override for local EasyWork :4319 LAN-direct readiness probing (for deterministic tests). */
  probeLocalEasyWork?: () => Promise<LocalEasyWorkProbeResult | null>;
  /** Optional override for managed Host runtime synchronization (for deterministic tests). */
  runManagedProgram?: typeof runManagedProgram;
  /** Optional override for unified peer probing (for deterministic tests). */
  probeUnifiedPeer?: typeof probeUnifiedPeer;
  /** Optional overrides for remote scheduled-task reads (for deterministic tests). */
  fetchPeerScheduledTasks?: typeof fetchPeerScheduledTasks;
  fetchPeerScheduledTaskCalendar?: typeof fetchPeerScheduledTaskCalendar;
  /** Optional override for remote scheduled-task read timeout in tests. */
  remoteScheduledTasksReadTimeoutMs?: number;
  /** Retry delay (ms) when local peer verification overlaps a managed Host runtime reload. */
  localPostSyncRetryDelayMs?: number;
  /** Total retry window (ms) when local peer verification overlaps a managed Host runtime reload. */
  localPostSyncRetryTimeoutMs?: number;
  serviceLabel?: string;
  loginAgentsDir?: string;
  /** Optional isolated home directory override (used by tests / isolated Electron acceptance). */
  homeDir?: string;
  /** Optional isolated Windows Scheduled Task name override (used by tests / isolated Electron acceptance). */
  windowsTaskName?: string;
  localAdminEndpointOverride?: string;
  allowLoopbackDiscovery?: boolean;
  /** True only in unpackaged dev/test builds; packaged production builds ignore env update overrides. */
  allowTestOverrides?: boolean;
  /** Enforce strict OS code signing on staged update packages (true in packaged production builds). */
  requireSignedUpdateBundle?: boolean;
  /** Defer update transaction reconciliation until mainWindow finishes loading. */
  deferUpdateReconciliation?: boolean;
  appVersion?: string;
  appBundlePath?: string;
  companionSourceDir?: string;
  companionHomeDir?: string;
  /** Enable automatic background CLI/SKILL reconciliation during Host lifecycle & update checks. */
  autoSyncCompanion?: boolean;
  hostRuntimeSourceDir?: string;
  managedRuntimeSource?: string;
  updateFeedUrl?: string;
  updateAllowedHostnames?: readonly string[];
  updateTestCaCertPem?: string | Buffer;
  signedReleaseManifest?: SignedHostReleaseManifest;
  trustAnchors?: readonly TrustAnchorKey[];
  openExternalUrl?: (url: string) => Promise<void>;
  openInstallerPath?: (filePath: string) => Promise<void>;
  openDirectoryPath?: (dirPath: string) => Promise<void>;
  revealItemInFolder?: (filePath: string) => Promise<void>;
  openEasyWorkApp?: () => Promise<{ opened: boolean; message: string }>;
  openAntigravityApp?: () => Promise<{ opened: boolean; message: string }>;
  openInstalledAgentApp?: (
    agentId: InstallableAgentId,
  ) => Promise<{ opened: boolean; message?: string }>;
  openLocalNetworkSettings?: () => Promise<{ opened: boolean; message: string }>;
  requestAppQuit?: () => void;
  onStateChanged?: () => void;
  onUpdateStateChanged?: (state: DesktopUpdateStateDto) => void;
  onAgentInstallStateChanged?: (state: AgentInstallStateDto) => void;
  onFileTransferStateChanged?: (snapshot: FileTransferSnapshotDto) => void;
}

function detectExistingHostStateDir(
  serviceLabel: string,
  loginAgentsDir: string,
  remembered?: string,
): string {
  const loginPlist = join(loginAgentsDir, `${serviceLabel}.plist`);
  if (process.platform === 'darwin' && existsSync(loginPlist)) {
    try {
      const parsed = JSON.parse(
        execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', loginPlist], {
          encoding: 'utf8',
        }),
      ) as { EnvironmentVariables?: Record<string, string> };
      const dir = parsed.EnvironmentVariables?.HOST_AGENT_STATE_DIR;
      if (dir && existsSync(dir)) return dir;
    } catch {
      /* Fall back to default state path. */
    }
  }
  if (process.platform === 'win32') {
    const winStateDir = detectExistingWindowsHostStateDir();
    if (winStateDir) return winStateDir;
    if (remembered && existsSync(join(remembered, 'runtime.json'))) return remembered;
  }
  if (process.platform === 'darwin' && remembered && existsSync(join(remembered, 'runtime.json')))
    return remembered;
  return join(homedir(), '.local/share/agent-hub/host-runtime');
}

function toLocalInstallationDto(snap: HostInstallationSnapshot): LocalInstallationDto {
  return {
    platform: snap.platform,
    arch: snap.arch,
    serviceLabel: snap.serviceLabel,
    hostVersion: snap.installed ? readInstalledHostVersion(snap.programPath) : null,
    state: snap.state,
    installed: snap.installed,
    running: snap.running,
    pid: snap.pid,
    hostId: snap.hostId,
    hostName: snap.hostName,
    httpPort: snap.httpPort,
    discoveryPort: snap.discoveryPort,
    discoveryFingerprint: snap.discoveryFingerprint,
    certificateStatus: snap.certificateStatus,
    localAdminAvailable: snap.localAdminAvailable,
    loginAutostartRegistered: snap.loginAutostartRegistered,
    intent: snap.intent,
    autostartMode: snap.autostartPlan.mode,
    httpsEndpoints: snap.httpsEndpoints,
    f74ResponsesProxy: snap.f74ResponsesProxy,
    readiness: snap.readiness,
    bonjourPhase: snap.bonjourPhase,
    warnings: snap.warnings,
    checkedAt: snap.checkedAt,
  };
}

function readInstalledHostVersion(programPath: string | null): string | null {
  if (!programPath || !existsSync(programPath)) return null;
  // Strictly bind version metadata to the verified @codex-manage/host-agent entry package.
  const pkgPath = resolve(programPath, '../../package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    if (
      parsed.name === '@codex-manage/host-agent' &&
      typeof parsed.version === 'string' &&
      parsed.version.trim().length > 0
    ) {
      return parsed.version.trim();
    }
  } catch {
    /* Unreadable package metadata degrades safely to "版本待核对". */
  }
  return null;
}

interface UnifiedPeerLiveState {
  antigravity?: PeerAntigravitySummaryDto;
  reachabilityStatus: PeerComputerDto['reachabilityStatus'];
  connectionStatus: PeerComputerDto['connectionStatus'];
  authorizationStatusOverride?: PeerComputerDto['authorizationStatus'];
  certificateChanged?: boolean;
  lastError?: string;
  lastErrorCode?: string;
  checkedAt: string;
}

function classifyUnifiedVerifyError(error: unknown): UnifiedPeerLiveState {
  const err = error as NodeJS.ErrnoException | undefined;
  const code = typeof err?.code === 'string' ? err.code : '';
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const checkedAt = new Date().toISOString();

  if (code === 'HTTP_503') {
    return {
      reachabilityStatus: 'reachable',
      connectionStatus: 'error',
      lastError: '电脑在线，Codex 工作区暂不可用（503）',
      lastErrorCode: code,
      checkedAt,
    };
  }
  if (code === 'TLS_CERT_CHANGED' || code === 'TLS_PIN_CERTIFICATE_MISMATCH') {
    return {
      reachabilityStatus: 'tls_mismatch',
      connectionStatus: 'error',
      certificateChanged: true,
      lastError: '对端 TLS 证书指纹已变化，受影响路线已暂停，请核对最新指纹后重新配对',
      lastErrorCode: code,
      checkedAt,
    };
  }
  if (code === 'INVALID_TLS_PIN' || msg.includes('PEER_MISSING_TLS_PIN')) {
    return {
      reachabilityStatus: 'config_invalid',
      connectionStatus: 'error',
      lastError: '该历史记录缺少可信 TLS 证书指纹，无法核验连接，建议移除后重新扫描配对',
      lastErrorCode: code || 'INVALID_TLS_PIN',
      checkedAt,
    };
  }
  if (code === 'AUTH_GRANT_EXPIRED') {
    return {
      reachabilityStatus: 'reachable',
      connectionStatus: 'disconnected',
      authorizationStatusOverride: 'credentials_rejected',
      lastError: '临时授权已到期，请向对方申请新的授权码后重新配对',
      lastErrorCode: 'AUTH_GRANT_EXPIRED',
      checkedAt,
    };
  }
  if (code === 'CREDENTIALS_REJECTED' || code === 'RELAY_AUTH_FAILED' || code === 'HTTP_401') {
    return {
      reachabilityStatus: 'reachable',
      connectionStatus: 'disconnected',
      authorizationStatusOverride: 'credentials_rejected',
      lastError: '现有设备凭据被目标 Host 拒绝（401），可能已撤销或失效',
      lastErrorCode: code === 'RELAY_AUTH_FAILED' ? 'RELAY_AUTH_FAILED' : 'HTTP_401',
      checkedAt,
    };
  }
  if (code === 'PEER_FORBIDDEN' || code === 'AGENT_SCOPE_FORBIDDEN' || code === 'HTTP_403') {
    return {
      reachabilityStatus: 'reachable',
      connectionStatus: 'disconnected',
      authorizationStatusOverride: 'forbidden',
      lastError:
        code === 'AGENT_SCOPE_FORBIDDEN'
          ? '当前授权范围未开放该客户端访问（403）'
          : '目标 Host 拒绝访问（403）',
      lastErrorCode: code === 'AGENT_SCOPE_FORBIDDEN' ? 'AGENT_SCOPE_FORBIDDEN' : 'HTTP_403',
      checkedAt,
    };
  }
  if (code === 'TIMEOUT' || code === 'ETIMEDOUT') {
    return {
      reachabilityStatus: 'timeout',
      connectionStatus: 'disconnected',
      lastError: '连接目标 Host 超时，请确认对方电脑在线且服务正在监听',
      lastErrorCode: 'TIMEOUT',
      checkedAt,
    };
  }
  if (code === 'ENOTFOUND') {
    return {
      reachabilityStatus: 'unreachable',
      connectionStatus: 'disconnected',
      lastError: '无法解析目标主机域名，该历史地址可能已停用或网络已切换',
      lastErrorCode: 'ENOTFOUND',
      checkedAt,
    };
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ECONNRESET'
  ) {
    return {
      reachabilityStatus: 'unreachable',
      connectionStatus: 'disconnected',
      lastError: '无法连接到目标 Host，请确认对方服务正在运行且网络可达',
      lastErrorCode: code,
      checkedAt,
    };
  }
  if (code === 'PEER_NO_ROUTES') {
    return {
      reachabilityStatus: 'config_invalid',
      connectionStatus: 'error',
      lastError: '该记录缺少可用的 HTTPS 连接地址，建议移除后重新扫描配对',
      lastErrorCode: 'PEER_NO_ROUTES',
      checkedAt,
    };
  }
  return {
    reachabilityStatus: 'unreachable',
    connectionStatus: 'disconnected',
    lastError: msg || '连接核验失败',
    lastErrorCode: code || 'VERIFY_FAILED',
    checkedAt,
  };
}

export class HostDesktopServiceController {
  private hostStateDir: string;
  private readonly serviceLabel: string;
  private readonly loginAgentsDir: string;
  private readonly homeDir: string | undefined;
  private readonly windowsTaskName: string | undefined;
  private readonly discovery: LanDiscoveryController;
  private readonly peers: PeerConnectionManager;
  private readonly unifiedRegistry?: UnifiedPeerRegistry;
  private readonly networkConfigStore: SharedNetworkConfigStore;
  private readonly userSettingsStore: UserSettingsStore;
  private readonly fileTransferManager: DesktopFileTransferManager;
  private cachedReceivedFiles: readonly ReceivedFileTransferItemDto[] = [];
  private cachedFileTransferSettings: FileTransferSettingsSnapshotDto | null = null;
  private fileTransferBroadcastPending = false;
  private relayCandidates: PeerComputerDto[] = [];
  private relayDiscoveryError: string | null = null;
  private relayDiscoveryGeneration = 0;
  private readonly unifiedLiveState = new Map<string, UnifiedPeerLiveState>();
  private readonly remoteScheduleProbeCache = new Map<
    string,
    { checkedAt: number; reachable: boolean; supported: boolean; error?: string }
  >();
  private readonly verifiedAntigravityLive = new Map<string, PeerAntigravitySummaryDto>();
  private readonly antigravityProbeGen = new Map<string, number>();

  private invalidateAntigravityLive(peerId: string): void {
    this.antigravityProbeGen.set(peerId, (this.antigravityProbeGen.get(peerId) ?? 0) + 1);
    this.verifiedAntigravityLive.delete(peerId);
    const live = this.unifiedLiveState.get(peerId);
    if (live) delete live.antigravity;
  }
  private readonly updater: HostDesktopUpdater;
  private readonly agentInstaller: AgentInstallerManager;
  private readonly appVersion: string;
  private readonly allowTestOverrides: boolean;
  private readonly allowedReleaseHostnames: Set<string>;
  private readonly allowedTrustedUrls = new Set<string>();
  private rawSnapshotCache: { value: HostInstallationSnapshot; expiresAt: number } | null = null;
  private rawSnapshotInFlight: Promise<HostInstallationSnapshot> | null = null;
  private installSnapshotCache: { value: LocalInstallationDto; expiresAt: number } | null = null;
  private installSnapshotInFlight: Promise<LocalInstallationDto> | null = null;
  private localAdminHealthCache: {
    endpoint: string;
    pid: number;
    hostId: string;
    target: HostLocalAdminMachineTarget;
    capabilities: readonly string[];
    expiresAt: number;
  } | null = null;
  private localAdminHealthInFlight: Promise<{
    endpoint: string;
    pid: number;
    hostId: string;
    target: HostLocalAdminMachineTarget;
    capabilities: readonly string[];
  }> | null = null;
  private localEasyWorkCache: { value: LocalEasyWorkProbeResult; expiresAt: number } | null = null;
  private localEasyWorkInFlight: Promise<LocalEasyWorkProbeResult> | null = null;
  private lastVerifiedLocalEasyWork: { peerId: string; fingerprint: string } | null = null;
  private lastKnownLocalHostId: string | null = null;

  constructor(
    private readonly store: DesktopManagerStore,
    private readonly options: ServiceControllerOptions = {},
  ) {
    this.allowTestOverrides = options.allowTestOverrides ?? false;
    this.serviceLabel =
      options.serviceLabel ??
      (this.allowTestOverrides ? process.env.HOST_DESKTOP_SERVICE_LABEL : undefined) ??
      DEFAULT_MACOS_HOST_LABEL;
    this.loginAgentsDir =
      options.loginAgentsDir ??
      (this.allowTestOverrides ? process.env.HOST_DESKTOP_LOGIN_AGENTS_DIR : undefined) ??
      join(homedir(), 'Library/LaunchAgents');
    this.homeDir =
      options.homeDir ?? (this.allowTestOverrides ? process.env.HOST_DESKTOP_HOME_DIR : undefined);
    this.windowsTaskName =
      options.windowsTaskName ??
      (this.allowTestOverrides ? process.env.HOST_DESKTOP_WINDOWS_TASK_NAME : undefined);
    this.hostStateDir = resolve(
      options.hostStateDir ??
        (this.allowTestOverrides ? process.env.HOST_DESKTOP_STATE_DIR : undefined) ??
        detectExistingHostStateDir(
          this.serviceLabel,
          this.loginAgentsDir,
          options.managedRuntimeSource ? store.getHostStateDir() : undefined,
        ),
    );
    this.appVersion = options.appVersion ?? '0.1.0';
    const allowLoopback =
      options.allowLoopbackDiscovery ??
      (this.allowTestOverrides && process.env.HOST_DESKTOP_ALLOW_LOOPBACK === '1');

    if (options.unifiedConfigDir !== undefined) {
      this.unifiedRegistry = new UnifiedPeerRegistry(options.unifiedConfigDir);
    }
    this.networkConfigStore = new SharedNetworkConfigStore({
      ...(options.unifiedConfigDir !== undefined ? { configDir: options.unifiedConfigDir } : {}),
    });
    this.userSettingsStore = new UserSettingsStore({
      ...(options.unifiedConfigDir !== undefined ? { configDir: options.unifiedConfigDir } : {}),
    });
    this.fileTransferManager = new DesktopFileTransferManager({
      resolveRegistry: () => this.resolveUnifiedRegistry(),
      resolvePeerName: (hostId, fallbackPeer) => {
        if (fallbackPeer) return fallbackPeer.alias || fallbackPeer.name;
        const reg = this.unifiedRegistry ?? new UnifiedPeerRegistry();
        const found = reg
          .listPeers()
          .find((p) => p.agentId === 'codex' && p.target.hostId === hostId);
        if (found) return found.alias || found.name;
        const stored = this.store
          .listPeers()
          .find((p) => p.agentId === 'codex' && p.target.hostId === hostId);
        return stored?.alias || stored?.name || hostId.slice(0, 8);
      },
      resolvePeerIdForHost: (hostId) => {
        const reg = this.unifiedRegistry ?? new UnifiedPeerRegistry();
        const found = reg
          .listPeers()
          .find((p) => p.agentId === 'codex' && p.target.hostId === hostId);
        if (found) return found.id;
        return hostId;
      },
      onChanged: () => {
        this.emitFileTransferUpdate();
      },
    });
    try {
      this.networkConfigStore.reconcilePendingTransaction();
    } catch {
      /* Vault recovery errors surface cleanly when user inspects network settings. */
    }

    this.discovery = new LanDiscoveryController({
      allowLoopback,
      getLocalHostId: () => this.getCachedLocalHostId(),
      extraProbeEndpoints: () => {
        const endpoints = new Set<string>();
        for (const p of this.store.listPeers()) {
          for (const r of p.routes) {
            if (r.endpoint.startsWith('https://')) endpoints.add(r.endpoint);
          }
        }
        for (const p of this.unifiedRegistry?.listPeers() ?? []) {
          for (const r of p.routes) {
            if (r.endpoint.startsWith('https://')) endpoints.add(r.endpoint);
          }
        }
        return [...endpoints];
      },
      onUpdate: () => this.options.onStateChanged?.(),
    });
    this.peers = new PeerConnectionManager(this.store, {
      allowLoopback,
      ...(this.unifiedRegistry ? { unifiedRegistry: this.unifiedRegistry } : {}),
      getNetworkConfig: () => this.networkConfigStore.read(),
      localReciprocal: {
        getLocalHostId: async () => {
          try {
            const snap = await this.inspectRawAsync();
            return snap.hostId;
          } catch {
            return null;
          }
        },
        issueBinding: async (input) => {
          const { client, target, capabilities } = await this.resolveLocalAdminTarget();
          if (!capabilities.includes('private-connections:reciprocal:v1')) {
            throw Object.assign(new Error('当前运行的本机 Host 版本暂不支持双向互配'), {
              code: 'RECIPROCAL_UNSUPPORTED',
            });
          }
          return await client.issueReciprocalBinding(target, input);
        },
        revokeBinding: async (publicKeySha256, clientOperationId) => {
          const { client, target } = await this.resolveLocalAdminTarget();
          await client.revokeBinding(target, publicKeySha256, clientOperationId);
        },
      },
      onUpdate: () => this.options.onStateChanged?.(),
    });

    const loadedAnchors = this.resolveTrustAnchors();
    const feedUrl =
      options.updateFeedUrl ??
      (this.allowTestOverrides ? process.env.HOST_DESKTOP_UPDATE_FEED_URL : undefined) ??
      PRODUCTION_RELEASE_FEED_URL;
    const extraHosts =
      options.updateAllowedHostnames ??
      (this.allowTestOverrides && process.env.HOST_DESKTOP_UPDATE_ALLOWED_HOSTS
        ? process.env.HOST_DESKTOP_UPDATE_ALLOWED_HOSTS.split(',')
            .map((h) => h.trim())
            .filter(Boolean)
        : undefined);
    const caPem =
      options.updateTestCaCertPem ??
      (this.allowTestOverrides &&
      process.env.HOST_DESKTOP_UPDATE_CA_FILE &&
      existsSync(process.env.HOST_DESKTOP_UPDATE_CA_FILE)
        ? readFileSync(process.env.HOST_DESKTOP_UPDATE_CA_FILE)
        : undefined);
    const manifestFile = this.allowTestOverrides
      ? process.env.HOST_DESKTOP_RELEASE_MANIFEST_FILE
      : undefined;
    const loadManifestOverride =
      !options.updateFeedUrl &&
      !(this.allowTestOverrides && process.env.HOST_DESKTOP_UPDATE_FEED_URL) &&
      (options.signedReleaseManifest || (manifestFile && existsSync(manifestFile)))
        ? async () =>
            options.signedReleaseManifest ??
            (JSON.parse(readFileSync(manifestFile!, 'utf8')) as SignedHostReleaseManifest)
        : undefined;
    const manifestPolicy = this.store.getManifestPolicy();
    this.allowedReleaseHostnames = new Set<string>(
      extraHosts && this.allowTestOverrides
        ? [...PRODUCTION_ALLOWED_RELEASE_HOSTS, ...extraHosts]
        : [...PRODUCTION_ALLOWED_RELEASE_HOSTS],
    );
    this.updater = new HostDesktopUpdater({
      currentVersion: this.appVersion,
      channel: manifestPolicy.channel,
      stateDir: this.hostStateDir,
      minAcceptedSequence: manifestPolicy.minAcceptedSequence,
      getMinAcceptedSequence: () => this.store.getManifestPolicy().minAcceptedSequence,
      getMinSecurityVersion: () => this.getEffectiveMinSecurityVersion(),
      getPersistedMinSecurityVersion: () => this.store.getManifestPolicy().minSecurityVersion,
      isSequencePersistenceUncertain: () => this.store.isSequencePersistenceUncertain(),
      confirmSequencePersistence: () => this.store.confirmPersistedSequenceFloor(),
      minSecurityVersion: this.getEffectiveMinSecurityVersion(),
      requireSignedBundle: options.requireSignedUpdateBundle ?? !this.allowTestOverrides,
      deferReconciliation: options.deferUpdateReconciliation ?? false,
      ...(options.appBundlePath ? { appBundlePath: options.appBundlePath } : {}),
      ...(feedUrl ? { feedUrl } : {}),
      ...(loadedAnchors && loadedAnchors.length > 0 ? { trustAnchors: loadedAnchors } : {}),
      ...(extraHosts ? { allowedHostnames: extraHosts } : {}),
      ...(caPem ? { testCaCertPem: caPem } : {}),
      ...(loadManifestOverride ? { loadManifestOverride } : {}),
      ...(options.requestAppQuit ? { requestAppQuit: options.requestAppQuit } : {}),
      onSequenceAdvanced: (seq, minSec) => this.store.updateMinAcceptedSequence(seq, minSec),
      onDiagnostic: (entry) => this.store.addDiagnostic(entry),
      onStateChanged: (state) => {
        this.options.onUpdateStateChanged?.(state);
      },
    });
    this.agentInstaller = new AgentInstallerManager({
      ...(options.openInstallerPath ? { openInstallerPath: options.openInstallerPath } : {}),
      ...(options.openExternalUrl ? { openExternalUrl: options.openExternalUrl } : {}),
      onStateChanged: (state) => {
        this.options.onAgentInstallStateChanged?.(state);
      },
    });
  }

  private getEffectiveMinSecurityVersion(): string {
    const stored = this.store.getManifestPolicy().minSecurityVersion;
    if (!stored) return this.appVersion;
    try {
      return compareSemver(stored, this.appVersion) >= 0 ? stored : this.appVersion;
    } catch {
      return this.appVersion;
    }
  }

  private resolveTrustAnchors(): readonly TrustAnchorKey[] {
    if (this.options.trustAnchors) return this.options.trustAnchors;
    if (
      this.allowTestOverrides &&
      process.env.HOST_DESKTOP_TRUST_ANCHORS_FILE &&
      existsSync(process.env.HOST_DESKTOP_TRUST_ANCHORS_FILE)
    ) {
      try {
        return JSON.parse(
          readFileSync(process.env.HOST_DESKTOP_TRUST_ANCHORS_FILE, 'utf8'),
        ) as TrustAnchorKey[];
      } catch {
        return PRODUCTION_TRUST_ANCHORS;
      }
    }
    return PRODUCTION_TRUST_ANCHORS;
  }

  startBackgroundUpdateChecks(options?: { intervalMs?: number; initialDelayMs?: number }): void {
    this.updater.startBackgroundChecks(options?.intervalMs, options?.initialDelayMs);
    this.stopCompanionSyncTimer();
    if (this.options.autoSyncCompanion) {
      const companionIntervalMs = Math.max(30_000, options?.intervalMs ?? 6 * 60 * 60 * 1000);
      this.companionSyncTimer = setInterval(() => {
        void this.syncCompanionIfNeeded().catch(() => {});
      }, companionIntervalMs);
      this.companionSyncTimer.unref();
    }
  }

  resumeBackgroundUpdateChecks(): void {
    this.updater.resumeBackgroundChecks();
    if (this.options.autoSyncCompanion) {
      void this.syncCompanionIfNeeded().catch(() => {});
    }
  }

  async checkAndDownloadUpdate(): Promise<DesktopUpdateStateDto> {
    if (this.options.autoSyncCompanion) {
      void this.syncCompanionIfNeeded().catch(() => {});
    }
    return await this.updater.checkAndDownloadUpdate();
  }

  stopBackgroundUpdateChecks(): void {
    this.stopCompanionSyncTimer();
    this.updater.stopBackgroundChecks();
  }

  private stopCompanionSyncTimer(): void {
    if (this.companionSyncTimer) {
      clearInterval(this.companionSyncTimer);
      this.companionSyncTimer = null;
    }
  }

  confirmAppReadyForReconciliation(): void {
    this.updater.confirmAppReadyForReconciliation();
  }

  async getUpdateState(): Promise<DesktopUpdateStateDto> {
    return this.updater.getState();
  }

  async checkForUpdates(): Promise<DesktopUpdateStateDto> {
    return await this.updater.checkForUpdates();
  }

  async downloadUpdate(): Promise<DesktopUpdateStateDto> {
    return await this.updater.downloadUpdate();
  }

  async cancelUpdateDownload(): Promise<DesktopUpdateStateDto> {
    return await this.updater.cancelDownload();
  }

  async installDownloadedUpdate(): Promise<{ accepted: boolean; state: DesktopUpdateStateDto }> {
    return await this.updater.installDownloadedUpdate();
  }

  async recoverPendingUpdate(options?: {
    resetCorruptedRecord?: boolean;
  }): Promise<DesktopUpdateRecoveryResultDto> {
    return await this.updater.recoverPendingUpdate(options);
  }

  async openUpdateDirectory(): Promise<{ opened: boolean; path?: string; message?: string }> {
    const dir = this.updater.getUpdatesDir();
    if (!this.options.openDirectoryPath) {
      return { opened: false, path: dir, message: '当前环境不支持直接打开文件夹' };
    }
    try {
      await this.options.openDirectoryPath(dir);
      return { opened: true, path: dir };
    } catch (err) {
      return {
        opened: false,
        path: dir,
        message: err instanceof Error ? err.message : '打开更新目录失败',
      };
    }
  }

  async getUpdateRecoveryPrompt(context?: {
    lastErrorMessage?: string;
    reasonCode?: string;
  }): Promise<{ prompt: string }> {
    return { prompt: this.updater.buildRecoveryAgentPrompt(context) };
  }

  invalidateInstallationCache(): void {
    // A probe started before the installer published its state can finish
    // afterwards. Detach it so it cannot repopulate the new instance's cache.
    this.rawSnapshotInFlight = null;
    this.installSnapshotInFlight = null;
    this.localAdminHealthInFlight = null;
    this.rawSnapshotCache = null;
    this.installSnapshotCache = null;
    this.localAdminHealthCache = null;
    this.localEasyWorkCache = null;
    this.lastKnownLocalHostId = null;
  }

  private getCachedLocalHostId(): string | null {
    if (this.rawSnapshotCache?.value.hostId) {
      this.lastKnownLocalHostId = this.rawSnapshotCache.value.hostId;
      return this.rawSnapshotCache.value.hostId;
    }
    if (this.lastKnownLocalHostId) {
      return this.lastKnownLocalHostId;
    }
    const runtimeJsonPath = join(this.hostStateDir, 'runtime.json');
    if (existsSync(runtimeJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(runtimeJsonPath, 'utf8')) as { hostId?: unknown };
        if (typeof parsed.hostId === 'string' && parsed.hostId.trim().length > 0) {
          this.lastKnownLocalHostId = parsed.hostId.trim();
          return this.lastKnownLocalHostId;
        }
      } catch {
        /* Ignore unreadable runtime.json during discovery hint lookup. */
      }
    }
    return null;
  }

  private applyLocalAdminOverride(snap: HostInstallationSnapshot): HostInstallationSnapshot {
    if (this.options.localAdminEndpointOverride) {
      const available = existsSync(this.options.localAdminEndpointOverride);
      return {
        ...snap,
        localAdminEndpoint: this.options.localAdminEndpointOverride,
        localAdminAvailable: available,
        running: available ? true : snap.running,
        state: available ? 'listening' : snap.state,
      };
    }
    return snap;
  }

  private async inspectRawAsync(force = false): Promise<HostInstallationSnapshot> {
    const now = Date.now();
    if (!force && this.rawSnapshotCache && this.rawSnapshotCache.expiresAt > now) {
      return this.rawSnapshotCache.value;
    }
    if (!force && this.rawSnapshotInFlight) {
      return await this.rawSnapshotInFlight;
    }
    const task = inspectHostInstallationAsync({
      stateDir: this.hostStateDir,
      serviceLabel: this.serviceLabel,
      loginAgentsDir: this.loginAgentsDir,
      ...(this.homeDir ? { homeDir: this.homeDir } : {}),
      ...(this.windowsTaskName ? { windowsTaskName: this.windowsTaskName } : {}),
    })
      .then((snap) => {
        const resolvedSnap = this.applyLocalAdminOverride(snap);
        if (this.rawSnapshotInFlight !== task) return resolvedSnap;
        if (resolvedSnap.hostId) this.lastKnownLocalHostId = resolvedSnap.hostId;
        this.rawSnapshotCache = { value: resolvedSnap, expiresAt: Date.now() + 2_500 };
        return resolvedSnap;
      })
      .finally(() => {
        if (this.rawSnapshotInFlight === task) {
          this.rawSnapshotInFlight = null;
        }
      });
    this.rawSnapshotInFlight = task;
    return await task;
  }

  private async probeLocalAdminHealth(
    endpoint: string,
    timeoutMs: number,
    force = false,
  ): Promise<{
    endpoint: string;
    pid: number;
    hostId: string;
    target: HostLocalAdminMachineTarget;
    capabilities: readonly string[];
  }> {
    const now = Date.now();
    if (
      !force &&
      this.localAdminHealthCache &&
      this.localAdminHealthCache.endpoint === endpoint &&
      this.localAdminHealthCache.expiresAt > now
    ) {
      return this.localAdminHealthCache;
    }
    if (!force && this.localAdminHealthInFlight) {
      return await this.localAdminHealthInFlight;
    }
    const task = new HostLocalAdminClient(endpoint, timeoutMs)
      .health()
      .then((health) => {
        const entry = {
          endpoint,
          pid: health.pid,
          hostId: health.hostId,
          target: health.target,
          capabilities: health.capabilities,
          expiresAt: Date.now() + 2_500,
        };
        if (this.localAdminHealthInFlight === task) this.localAdminHealthCache = entry;
        return entry;
      })
      .finally(() => {
        if (this.localAdminHealthInFlight === task) {
          this.localAdminHealthInFlight = null;
        }
      });
    this.localAdminHealthInFlight = task;
    return await task;
  }

  private async probeLocalEasyWorkListening(force = false): Promise<LocalEasyWorkProbeResult> {
    const now = Date.now();
    if (!force && this.localEasyWorkCache && this.localEasyWorkCache.expiresAt > now) {
      return this.localEasyWorkCache.value;
    }
    if (!force && this.localEasyWorkInFlight) {
      return await this.localEasyWorkInFlight;
    }
    const task = (async (): Promise<LocalEasyWorkProbeResult> => {
      try {
        if (this.options.probeLocalEasyWork) {
          const custom = await this.options.probeLocalEasyWork();
          return custom ?? { listening: false, endpoint: null };
        }
        if (
          this.options.localAdminEndpointOverride ||
          process.env.HOST_DESKTOP_DISABLE_LOCAL_EASYWORK_PROBE === '1'
        ) {
          return { listening: false, endpoint: null };
        }
        let desc;
        try {
          desc = await probeHttpsHostDescriptor('https://127.0.0.1:4319', {
            allowLoopback: true,
            timeoutMs: 2_000,
          });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'TIMEOUT' || code === 'ETIMEDOUT' || code === 'ABORTED') {
            throw err;
          }
          desc = await probeHttpsHostDescriptor('https://[::1]:4319', {
            allowLoopback: true,
            timeoutMs: 2_000,
          });
        }
        if (desc.agentId !== 'easywork') {
          return { listening: false, endpoint: null };
        }
        const preferredEndpoint =
          desc.endpoints.find((ep) =>
            /^https:\/\/(?:192\.168\.|10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(ep),
          ) ??
          desc.endpoints.find(
            (ep) =>
              ep.startsWith('https://') &&
              !ep.includes('127.0.0.1') &&
              !ep.startsWith('https://169.254.'),
          ) ??
          desc.endpoints.find((ep) => ep.startsWith('https://')) ??
          'https://127.0.0.1:4319';
        return {
          listening: true,
          endpoint: preferredEndpoint,
          name: desc.name,
          peerId: machineRuntimeTargetKey(desc.target),
          fingerprint: desc.tlsPeerFingerprint,
          ...(desc.easyWorkPairing ? { easyWorkPairing: desc.easyWorkPairing } : {}),
        };
      } catch {
        return { listening: false, endpoint: null };
      }
    })()
      .then((res) => {
        if (res.listening && res.peerId && res.fingerprint) {
          this.lastVerifiedLocalEasyWork = {
            peerId: res.peerId,
            fingerprint: res.fingerprint,
          };
        }
        this.localEasyWorkCache = { value: res, expiresAt: Date.now() + 2_500 };
        return res;
      })
      .finally(() => {
        if (this.localEasyWorkInFlight === task) {
          this.localEasyWorkInFlight = null;
        }
      });
    this.localEasyWorkInFlight = task;
    return await task;
  }

  async inspectInstallation(force = false): Promise<LocalInstallationDto> {
    const now = Date.now();
    if (!force && this.installSnapshotCache && this.installSnapshotCache.expiresAt > now) {
      return this.installSnapshotCache.value;
    }
    if (!force && this.installSnapshotInFlight) {
      return await this.installSnapshotInFlight;
    }
    const task = (async (): Promise<LocalInstallationDto> => {
      const [snap, ewProbe] = await Promise.all([
        this.inspectRawAsync(force),
        this.probeLocalEasyWorkListening(force),
      ]);
      const warnings = this.programWarning
        ? [...snap.warnings, this.programWarning]
        : snap.warnings;
      const easyWorkDetected = Boolean(snap.readiness.easyWork.detected || ewProbe.listening);
      const enrichedReadiness = {
        ...snap.readiness,
        easyWork: {
          detected: easyWorkDetected,
          lanListening: ewProbe.listening,
          endpoint: ewProbe.endpoint,
          detail: ewProbe.listening
            ? ewProbe.endpoint
              ? `局域网直连已开启（${ewProbe.endpoint}）`
              : '局域网直连已开启（端口 4319）'
            : easyWorkDetected
              ? '已检测到 EasyWork，尚未开启局域网直连（端口 4319 未监听）'
              : snap.readiness.easyWork.detail,
        },
      };
      // On macOS, probe when Unix socket exists; on Windows, Named Pipes cannot be detected via existsSync
      // and localized schtasks output may fail to report Running, so always probe live Named Pipe health().
      const shouldProbeAdmin =
        Boolean(snap.localAdminEndpoint) && (snap.localAdminAvailable || snap.platform === 'win32');
      if (shouldProbeAdmin && snap.localAdminEndpoint) {
        try {
          const health = await this.probeLocalAdminHealth(snap.localAdminEndpoint, 2_500, force);
          if (snap.hostId && health.hostId !== snap.hostId) throw new Error('HOST_ID_UNCONFIRMED');
          const cleanedWarnings = (this.installFailureCode ? snap.warnings : warnings).filter(
            (w) => w !== '监听意图为开启，但 Host 进程当前未运行',
          );
          return toLocalInstallationDto({
            ...snap,
            installed: true,
            running: true,
            state: snap.certificateStatus === 'incomplete' ? 'needs_attention' : 'listening',
            pid: health.pid,
            hostId: health.hostId,
            localAdminAvailable: true,
            warnings: cleanedWarnings,
            readiness: enrichedReadiness,
          });
        } catch {
          // A running scheduler task or a stale socket alone cannot confirm installation.
        }
      }
      const dto = toLocalInstallationDto({
        ...snap,
        localAdminAvailable: false,
        state: !snap.installed && this.autoInstalling ? 'configuring' : snap.state,
        warnings,
        readiness: enrichedReadiness,
      });
      if (this.installFailureCode) dto.installFailureCode = this.installFailureCode;
      return dto;
    })()
      .then((dto) => {
        const syncNotice = this.programProgress ?? this.programWarning;
        if (syncNotice) dto.programSyncNotice = syncNotice;
        if (this.installSnapshotInFlight !== task) return dto;
        if (dto.localAdminAvailable && this.installFailureCode) {
          this.programWarning = undefined;
          this.installFailureCode = undefined;
        }
        this.installSnapshotCache = { value: dto, expiresAt: Date.now() + 2_500 };
        return dto;
      })
      .finally(() => {
        if (this.installSnapshotInFlight === task) {
          this.installSnapshotInFlight = null;
        }
      });
    this.installSnapshotInFlight = task;
    return await task;
  }

  private programSync: Promise<HostLifecycleOperationReceipt | undefined> | undefined;
  private programWarning: string | undefined;
  private programProgress: string | undefined;
  private installFailureCode: string | undefined;
  private lastProgramSyncCompletedAt = 0;
  private autoInstalling = false;
  private companionInstallInFlight: Promise<CompanionInstallResultDto> | null = null;
  private companionSyncTimer: ReturnType<typeof setInterval> | null = null;
  private lastCompanionConflictSummary: string | null = null;

  private refreshDetectedHostStateDir(): void {
    if (process.platform !== 'win32' || this.options.hostStateDir) return;
    if (this.allowTestOverrides && process.env.HOST_DESKTOP_STATE_DIR) return;
    const detected = detectExistingWindowsHostStateDir();
    if (detected && resolve(detected) !== resolve(this.hostStateDir)) {
      this.hostStateDir = resolve(detected);
      this.store.rememberHostStateDir(this.hostStateDir);
      this.invalidateInstallationCache();
    }
  }

  private isLocalCodexPeerRecord(
    peer: { agentId?: string; target?: { hostId?: string } } | undefined,
  ): boolean {
    if (!peer || peer.agentId !== 'codex') return false;
    const localHostId = this.getCachedLocalHostId();
    return Boolean(localHostId && peer.target?.hostId === localHostId);
  }

  private isTransientLocalConnectErrorCode(code: string | undefined): boolean {
    return (
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'TIMEOUT' ||
      code === 'ETIMEDOUT' ||
      code === 'EPIPE' ||
      code === 'EHOSTUNREACH' ||
      code === 'UND_ERR_CONNECT_TIMEOUT'
    );
  }

  private async awaitProgramSyncIfLocal(isLocalCodex: boolean): Promise<void> {
    if (!isLocalCodex || !this.programSync) return;
    await this.programSync.catch(() => undefined);
  }

  private isWithinLocalPostSyncWindow(): boolean {
    const retryWindowMs = Math.max(12_000, this.options.localPostSyncRetryTimeoutMs ?? 8_000);
    return (
      Boolean(this.programSync) ||
      (this.lastProgramSyncCompletedAt > 0 &&
        Date.now() - this.lastProgramSyncCompletedAt < retryWindowMs)
    );
  }

  private isTransientLocalAdminError(err: unknown): boolean {
    if (err instanceof LegacyHostAdminUnavailableError) return true;
    const code = (err as { code?: string } | undefined)?.code;
    if (code === 'LEGACY_HOST_ADMIN_UNAVAILABLE' || code === 'LOCAL_ADMIN_TIMEOUT') return true;
    if (this.isTransientLocalConnectErrorCode(code)) return true;
    const message = err instanceof Error ? err.message : '';
    return message.includes('本机管理连接在返回响应前已关闭');
  }

  private async awaitProgramSyncBounded(timeoutMs: number): Promise<boolean> {
    const active = this.programSync;
    if (!active) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.catch(() => undefined),
        new Promise<void>((resolveWait) => {
          timer = setTimeout(resolveWait, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this.programSync === undefined;
  }

  private shouldRetryLocalVerifyAfterProgramSync(
    isLocalCodex: boolean,
    errorCode: string | undefined,
  ): boolean {
    if (!isLocalCodex || !this.isTransientLocalConnectErrorCode(errorCode)) return false;
    return this.isWithinLocalPostSyncWindow();
  }

  private findAuthorizedLocalCodexPeer(): { id: string; hostId: string } | null {
    const localHostId = this.getCachedLocalHostId();
    if (!localHostId) return null;
    const stored = this.store
      .listPeers()
      .find(
        (p) =>
          p.agentId === 'codex' &&
          p.target.hostId === localHostId &&
          p.authorizationStatus === 'authorized',
      );
    if (stored) return { id: stored.id, hostId: stored.target.hostId };
    const unified = this.unifiedRegistry
      ?.listPeers()
      .find(
        (p) =>
          p.agentId === 'codex' &&
          p.target.hostId === localHostId &&
          p.authorizationStatus === 'authorized',
      );
    if (unified) return { id: unified.id, hostId: unified.target.hostId };
    return null;
  }

  private hasRecoverableLocalCodexFailure(): boolean {
    const local = this.findAuthorizedLocalCodexPeer();
    if (!local) return false;
    const live = this.unifiedLiveState.get(local.id) ?? this.unifiedLiveState.get(local.hostId);
    if (!live) return false;
    return live.connectionStatus !== 'connected' && live.lastErrorCode !== 'USER_DISCONNECTED';
  }

  private async reverifyLocalCodexPeerAfterProgramSync(): Promise<void> {
    const local = this.findAuthorizedLocalCodexPeer();
    if (!local) return;
    const live = this.unifiedLiveState.get(local.id) ?? this.unifiedLiveState.get(local.hostId);
    if (live?.lastErrorCode === 'USER_DISCONNECTED') return;
    const verified = await this.verifyPeer(local.id);
    if (
      verified.connectionStatus === 'connected' &&
      verified.supportsAntigravity &&
      this.unifiedRegistry
    ) {
      await this.getPeerAntigravityStatus(verified.id).catch(() => {
        /* Best-effort Antigravity readiness refresh after local Host reload. */
      });
    }
  }

  private async synchronizeProgram(action: Parameters<typeof runManagedProgram>[4]) {
    if (this.programSync) {
      if (action.action === 'sync') return this.programSync;
      throw new Error('Host 正在同步运行程序，请稍后再试');
    }
    const source = this.options.managedRuntimeSource;
    if (!source) return;
    const runner = this.options.runManagedProgram ?? runManagedProgram;
    let reopenCodex = false;
    let checkIncompleteInstall = false;
    const report = (message: string) => {
      this.programProgress = message;
      this.invalidateInstallationCache();
      this.options.onStateChanged?.();
    };
    const task = (async () => {
      if (action.action === 'install') this.refreshDetectedHostStateDir();
      const snap = await this.inspectRawAsync(true);
      checkIncompleteInstall =
        action.action === 'sync' &&
        snap.platform === 'win32' &&
        snap.installed &&
        !snap.running &&
        snap.intent.desiredListening &&
        !this.store.isHostAutoInstallSuppressed();
      if (action.action === 'sync' && !snap.installed) {
        if (this.options.localAdminEndpointOverride || this.store.isHostAutoInstallSuppressed()) {
          return;
        }
        this.autoInstalling = true;
        this.installFailureCode = undefined;
        this.programWarning = undefined;
        this.invalidateInstallationCache();
        this.options.onStateChanged?.();
        const receipt = await runner(
          source,
          this.appVersion,
          this.hostStateDir,
          snap.nodePath,
          { action: 'install', loginAutostartPreference: true },
          () => {
            reopenCodex = true;
          },
          report,
        );
        this.refreshDetectedHostStateDir();
        const after = await this.inspectRawAsync(true);
        if (after.hostId) this.store.rememberHostStateDir(this.hostStateDir);
        this.store.addDiagnostic({
          scope: 'lifecycle',
          stage: 'auto-install',
          level: 'info',
          message: '首次启动已自动初始化并启用本机 Host（默认登录自启）',
          ...(receipt?.operationId ? { operationId: receipt.operationId } : {}),
        });
        return receipt;
      }
      if (snap.hostId && (process.platform === 'darwin' || process.platform === 'win32'))
        this.store.rememberHostStateDir(this.hostStateDir);
      return runner(
        source,
        this.appVersion,
        this.hostStateDir,
        snap.nodePath,
        action,
        () => {
          reopenCodex = true;
        },
        report,
      );
    })();
    this.programSync = task;
    let receipt: HostLifecycleOperationReceipt | undefined;
    try {
      receipt = await task;
      this.refreshDetectedHostStateDir();
      this.installFailureCode = undefined;
      this.programWarning = reopenCodex
        ? 'Codex 桥接配置已更新，建议采集程序尚未就绪，请在当前任务结束后正常重开 Codex'
        : undefined;
    } catch (error) {
      const code = hostInstallErrorCode(error);
      this.programWarning = error instanceof Error ? error.message : 'Host 运行包同步失败';
      if (code === 'ETIMEDOUT' || code.endsWith('_TIMEOUT')) {
        const stage = this.programProgress ?? '正在同步 Host';
        this.programWarning =
          stage +
          '时超时（' +
          code +
          '）。请保留服务、配对和升级记录，稍后重试同步。系统会先核对上一次切换结果。';
      } else if (code === 'HOST_UPGRADE_RECONCILE_REQUIRED') {
        this.programWarning =
          '上次 Host 切换未完成，已保留现场。请核对计划任务和升级记录，请勿删除服务或重复安装。';
      } else if (code === 'HOST_UPGRADE_LOCK_BUSY' || code === 'HOST_UPGRADE_LOCK_EXISTS') {
        this.programWarning = '已有 Host 同步任务，请等待完成后刷新，勿重复安装。';
      } else if (
        code.includes('LAUNCHER') ||
        code === 'HOST_UPGRADE_TASK_CHANGED' ||
        code === 'UPGRADE_PRINCIPAL_REJECTED'
      ) {
        this.programWarning =
          'Host 升级未确认（' +
          code +
          '）。请用原 Windows 账户以普通权限重新打开管理器，核对计划任务、启动器签名与安装目录。请勿删除原服务或修改目录权限。';
      } else if (this.options.windowsElevated || code.includes('WINDOWS_PRIVATE_STATE')) {
        this.programWarning =
          'Host 程序同步未完成（' +
          code +
          '）。' +
          (this.options.windowsElevated
            ? '请从托盘退出管理器，用原 Windows 账户以普通权限重新打开，系统会自动重试。'
            : '请确认使用原 Windows 账户，检查安全软件是否拦截随包助手，然后重试同步。') +
          '请保留原服务、授权和目录权限。';
      }
      if (this.autoInstalling || action.action === 'install' || checkIncompleteInstall) {
        // Windows can publish current.json before the task starts. Re-read it so
        // retry targets that same instance, even without restarting the manager.
        this.refreshDetectedHostStateDir();
        this.installFailureCode = hostInstallErrorCode(error);
      }
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: this.autoInstalling
          ? 'auto-install'
          : action.action === 'install'
            ? 'applyInstall'
            : 'program-sync',
        level: 'warn',
        message: this.programWarning,
      });
      throw error;
    } finally {
      if (action.action === 'sync' || action.action === 'install') {
        this.lastProgramSyncCompletedAt = Date.now();
      }
      this.autoInstalling = false;
      this.programProgress = undefined;
      this.programSync = undefined;
      this.invalidateInstallationCache();
      this.options.onStateChanged?.();
    }
    if (
      action.action === 'sync' &&
      (receipt !== undefined || this.hasRecoverableLocalCodexFailure())
    ) {
      void this.reverifyLocalCodexPeerAfterProgramSync().catch(() => {
        /* Best-effort reconnect after Host runtime swap. */
      });
    }
    return receipt;
  }

  async reconcileInstalledProgram() {
    if (this.options.autoSyncCompanion) {
      void this.syncCompanionIfNeeded().catch(() => {
        /* Companion CLI/SKILL sync is reported independently in diagnostics & Local Service. */
      });
    }
    await this.synchronizeProgram({ action: 'sync' });
  }

  private resolveHostRuntimeSourceDirs(): string[] {
    const devDir = resolve(import.meta.dirname, '../host-runtime');
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
    return [
      ...(this.options.hostRuntimeSourceDir ? [this.options.hostRuntimeSourceDir] : []),
      ...(resourcesPath ? [join(resourcesPath, 'host-runtime')] : []),
      devDir,
    ];
  }

  private async waitForHostInstallationState(
    predicate: (snap: LocalInstallationDto) => boolean,
    timeoutMs = 10_000,
  ): Promise<LocalInstallationDto> {
    const deadline = Date.now() + timeoutMs;
    this.invalidateInstallationCache();
    let latest = await this.inspectInstallation(true);
    while (!predicate(latest) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 280));
      latest = await this.inspectInstallation(true);
    }
    return latest;
  }

  async planInstall(): Promise<InstallPlanDto> {
    const snap = await this.inspectInstallation();
    if (snap.installed) {
      return {
        action: 'takeover',
        platform: snap.platform,
        arch: snap.arch,
        summary: `检测到已有本机 Host 安装（${snap.hostName}），将同步随包程序并保留既有身份、证书与设备授权。`,
        steps: [
          '核对既有服务注册、实际 PID、端口与 runtime.json 中的 Host ID',
          '保留原 TLS 证书、私钥与已授权手机绑定记录，不重建身份',
          '同步写入独立的监听意图与登录自启偏好',
        ],
        preservesExistingIdentity: true,
        warnings: [...snap.warnings],
      };
    }
    if (snap.hostId) {
      return {
        action: 'fresh-install',
        platform: snap.platform,
        arch: snap.arch,
        summary: '检测到保留的本机 Host 身份与配对数据，重新安装将恢复后台服务并沿用原身份。',
        steps: [
          '使用随应用打包的独立 Host 运行包重建本机服务配置',
          '保留既有 Host ID、TLS 证书、私钥与已授权设备绑定',
          '按所选登录自启偏好注册并启动当前用户后台服务',
        ],
        preservesExistingIdentity: true,
        warnings: [...snap.warnings],
      };
    }
    return {
      action: 'fresh-install',
      platform: snap.platform,
      arch: snap.arch,
      summary: '当前用户尚未安装 Agent Hub Host，将使用随包冻结产物初始化私有目录与系统托管服务。',
      steps: [
        '创建当前用户私有运行目录（0700）与首次 TLS 身份证书',
        '写入固定用途的独立 Node 运行配置与本机管理 IPC 入口',
        '按所选登录自启偏好注册当前用户后台服务并核验监听可达',
      ],
      preservesExistingIdentity: false,
      warnings: [...snap.warnings],
    };
  }

  async applyInstall(options: {
    hostName?: string;
    loginAutostartPreference: boolean;
  }): Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }> {
    this.store.setHostAutoInstallSuppressed(false);
    if (this.options.autoSyncCompanion) {
      void this.syncCompanionIfNeeded().catch(() => {});
    }
    if (process.platform === 'darwin' && !this.options.localAdminEndpointOverride) {
      const managed = this.options.managedRuntimeSource
        ? await this.synchronizeProgram({ ...options, action: 'install' })
        : undefined;
      const { action, receipt } = managed
        ? { action: managed.kind === 'install' ? 'fresh-install' : 'takeover', receipt: managed }
        : installMacOsHostRuntime({
            stateDir: this.hostStateDir,
            serviceLabel: this.serviceLabel,
            loginAgentsDir: this.loginAgentsDir,
            ...(options.hostName ? { hostName: options.hostName } : {}),
            loginAutostartPreference: options.loginAutostartPreference,
            candidateSourceDirs: this.resolveHostRuntimeSourceDirs(),
            updatedBy: 'desktop-manager',
          });
      const installation = await this.waitForHostInstallationState(
        (snap) =>
          snap.running &&
          snap.localAdminAvailable &&
          Boolean(snap.hostId) &&
          Boolean(snap.discoveryFingerprint) &&
          snap.httpsEndpoints.length > 0,
        12_000,
      );
      if (installation.hostId) this.store.rememberHostStateDir(this.hostStateDir);
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: 'applyInstall',
        level: installation.running ? 'info' : 'warn',
        message:
          action === 'takeover'
            ? `已接管本机 Host（登录自启=${options.loginAutostartPreference ? '开启' : '关闭'}，运行中=${installation.running ? '是' : '否'}）`
            : `已完成全新本机 Host 安装（登录自启=${options.loginAutostartPreference ? '开启' : '关闭'}，运行中=${installation.running ? '是' : '否'}）`,
        operationId: receipt.operationId,
      });
      this.options.onStateChanged?.();
      return { installation, receipt };
    }
    if (
      process.platform === 'win32' &&
      this.options.managedRuntimeSource &&
      !this.options.localAdminEndpointOverride
    ) {
      const before = await this.inspectRawAsync(true);
      const managed = await this.synchronizeProgram({ ...options, action: 'install' });
      this.refreshDetectedHostStateDir();
      if (!managed) throw new Error('HOST_PROGRAM_NOT_CONFIRMED');
      const receipt = managed;
      const installation = await this.waitForHostInstallationState(
        (snap) =>
          snap.installed &&
          snap.running &&
          snap.localAdminAvailable &&
          Boolean(snap.hostId) &&
          Boolean(snap.discoveryFingerprint),
        15_000,
      );
      if (installation.hostId) this.store.rememberHostStateDir(this.hostStateDir);
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: 'applyInstall',
        level: installation.running ? 'info' : 'warn',
        message: before.installed
          ? `已接管本机 Host（登录自启=${options.loginAutostartPreference ? '开启' : '关闭'}，运行中=${installation.running ? '是' : '否'}）`
          : `已完成全新本机 Windows Host 安装（登录自启=${options.loginAutostartPreference ? '开启' : '关闭'}，运行中=${installation.running ? '是' : '否'}）`,
        operationId: receipt.operationId,
      });
      this.options.onStateChanged?.();
      return { installation, receipt };
    }
    const intent = writeHostLifecycleIntent(this.hostStateDir, {
      desiredListening: true,
      loginAutostartPreference: options.loginAutostartPreference,
      updatedBy: 'desktop-manager',
    });
    const receipt: HostLifecycleOperationReceipt = {
      version: 1,
      operationId: `install-${Date.now()}`,
      kind: 'install',
      state: 'confirmed',
      startedAt: intent.updatedAt,
      updatedAt: intent.updatedAt,
      finishedAt: intent.updatedAt,
      desiredListening: true,
      loginAutostartPreference: options.loginAutostartPreference,
    };
    this.store.addDiagnostic({
      scope: 'lifecycle',
      stage: 'applyInstall',
      level: 'info',
      message: `已保存安装与接管意图（登录自启=${options.loginAutostartPreference ? '开启' : '关闭'}）`,
      operationId: receipt.operationId,
    });
    this.invalidateInstallationCache();
    this.options.onStateChanged?.();
    return { installation: await this.inspectInstallation(true), receipt };
  }

  async uninstallHost(options: {
    purgeState: boolean;
  }): Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }> {
    if (process.platform === 'darwin' && !this.options.localAdminEndpointOverride) {
      const managed = this.options.managedRuntimeSource
        ? await this.synchronizeProgram({ action: 'uninstall', purgeState: options.purgeState })
        : undefined;
      const { receipt } = managed
        ? { receipt: managed }
        : uninstallMacOsHostLifecycle({
            stateDir: this.hostStateDir,
            serviceLabel: this.serviceLabel,
            loginAgentsDir: this.loginAgentsDir,
            purgeState: Boolean(options.purgeState),
            updatedBy: 'desktop-manager',
          });
      this.store.setHostAutoInstallSuppressed(true);
      const installation = await this.waitForHostInstallationState(
        (snap) => !snap.installed && !snap.running,
        4_000,
      );
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: 'uninstall',
        level: 'info',
        message: options.purgeState
          ? '已彻底卸载本机 Host 并清除运行状态目录'
          : '已卸载本机 Host 服务（保留原 Host 身份、证书与配对数据）',
        operationId: receipt.operationId,
      });
      this.options.onStateChanged?.();
      return { installation, receipt };
    }
    if (
      process.platform === 'win32' &&
      this.options.managedRuntimeSource &&
      !this.options.localAdminEndpointOverride
    ) {
      const managed = await this.synchronizeProgram({
        action: 'uninstall',
        purgeState: Boolean(options.purgeState),
      });
      this.store.setHostAutoInstallSuppressed(true);
      const now = new Date().toISOString();
      const receipt: HostLifecycleOperationReceipt = managed ?? {
        version: 1,
        operationId: `uninstall-${Date.now()}`,
        kind: 'uninstall',
        state: 'confirmed',
        startedAt: now,
        updatedAt: now,
        finishedAt: now,
        desiredListening: false,
        loginAutostartPreference: false,
      };
      const installation = await this.waitForHostInstallationState(
        (snap) => !snap.installed && !snap.running,
        5_000,
      );
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: 'uninstall',
        level: 'info',
        message: options.purgeState
          ? '已彻底卸载本机 Windows Host 并清除运行状态目录'
          : '已卸载本机 Windows Host 服务（保留原 Host 身份、证书与配对数据）',
        operationId: receipt.operationId,
      });
      this.options.onStateChanged?.();
      return { installation, receipt };
    }
    this.store.setHostAutoInstallSuppressed(true);
    const now = new Date().toISOString();
    const receipt: HostLifecycleOperationReceipt = {
      version: 1,
      operationId: `uninstall-${Date.now()}`,
      kind: 'uninstall',
      state: 'confirmed',
      startedAt: now,
      updatedAt: now,
      finishedAt: now,
      desiredListening: false,
      loginAutostartPreference: false,
    };
    this.invalidateInstallationCache();
    this.options.onStateChanged?.();
    return { installation: await this.inspectInstallation(true), receipt };
  }

  async setListening(
    enabled: boolean,
  ): Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }> {
    const current = await this.inspectRawAsync(true);
    if (this.programSync) throw new Error('Host 正在同步运行程序，请稍后再试');
    const loginPref = current.intent.loginAutostartPreference;
    if (process.platform === 'darwin' && !this.options.localAdminEndpointOverride) {
      const { receipt } = applyMacOsHostLifecycle({
        stateDir: this.hostStateDir,
        serviceLabel: this.serviceLabel,
        loginAgentsDir: this.loginAgentsDir,
        desiredListening: enabled,
        loginAutostartPreference: loginPref,
        updatedBy: 'desktop-manager',
      });
      const installation = await this.waitForHostInstallationState(
        (snap) => (enabled ? snap.running && snap.localAdminAvailable : !snap.running),
        enabled ? 10_000 : 4_000,
      );
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: enabled ? 'start' : 'stop',
        level: 'info',
        message: enabled ? '已启动本机 Host 监听' : '已停止本机 Host 监听（保留配置与授权）',
        operationId: receipt.operationId,
      });
      this.options.onStateChanged?.();
      return { installation, receipt };
    }
    if (
      process.platform === 'win32' &&
      this.options.managedRuntimeSource &&
      !this.options.localAdminEndpointOverride
    ) {
      const managed = await this.synchronizeProgram({
        action: 'set-lifecycle',
        desiredListening: enabled,
        loginAutostartPreference: loginPref,
      });
      const now = new Date().toISOString();
      const receipt: HostLifecycleOperationReceipt = managed ?? {
        version: 1,
        operationId: `op-${Date.now()}`,
        kind: enabled ? 'start' : 'stop',
        state: 'confirmed',
        startedAt: now,
        updatedAt: now,
        finishedAt: now,
        desiredListening: enabled,
        loginAutostartPreference: loginPref,
      };
      const installation = await this.waitForHostInstallationState(
        (snap) => (enabled ? snap.running && snap.localAdminAvailable : !snap.running),
        enabled ? 12_000 : 5_000,
      );
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: enabled ? 'start' : 'stop',
        level: 'info',
        message: enabled
          ? '已启动本机 Windows Host 监听'
          : '已停止本机 Windows Host 监听（保留配置与授权）',
        operationId: receipt.operationId,
      });
      this.options.onStateChanged?.();
      return { installation, receipt };
    }
    // Isolated acceptance / non-darwin fallback persists intent & returns structured receipt
    const intent = writeHostLifecycleIntent(this.hostStateDir, {
      desiredListening: enabled,
      loginAutostartPreference: loginPref,
      updatedBy: 'desktop-manager',
    });
    const plan = resolveHostAutostartPlan(enabled, loginPref);
    const receipt: HostLifecycleOperationReceipt = {
      version: 1,
      operationId: `op-${Date.now()}`,
      kind: enabled ? 'start' : 'stop',
      state: 'confirmed',
      startedAt: intent.updatedAt,
      updatedAt: intent.updatedAt,
      finishedAt: intent.updatedAt,
      desiredListening: enabled,
      loginAutostartPreference: loginPref,
    };
    this.store.addDiagnostic({
      scope: 'lifecycle',
      stage: plan.mode,
      level: 'info',
      message: `监听意图已更新为 ${enabled ? '开启' : '停止'}（模式：${plan.mode}）`,
      operationId: receipt.operationId,
    });
    this.invalidateInstallationCache();
    this.options.onStateChanged?.();
    return { installation: await this.inspectInstallation(true), receipt };
  }

  async setLoginAutostart(
    enabled: boolean,
  ): Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }> {
    const current = await this.inspectRawAsync(true);
    const desiredListening = current.intent.desiredListening;
    if (process.platform === 'darwin' && !this.options.localAdminEndpointOverride) {
      if (this.programSync) throw new Error('Host 正在同步运行程序，请稍后再试');
      const { receipt } = applyMacOsHostLifecycle({
        stateDir: this.hostStateDir,
        serviceLabel: this.serviceLabel,
        loginAgentsDir: this.loginAgentsDir,
        desiredListening,
        loginAutostartPreference: enabled,
        updatedBy: 'desktop-manager',
      });
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: 'setAutostart',
        level: 'info',
        message: `登录自启偏好已切换为 ${enabled ? '开启' : '关闭'}`,
        operationId: receipt.operationId,
      });
      this.invalidateInstallationCache();
      this.options.onStateChanged?.();
      return { installation: await this.inspectInstallation(true), receipt };
    }
    if (
      process.platform === 'win32' &&
      this.options.managedRuntimeSource &&
      !this.options.localAdminEndpointOverride
    ) {
      if (this.programSync) throw new Error('Host 正在同步运行程序，请稍后再试');
      const managed = await this.synchronizeProgram({
        action: 'set-lifecycle',
        desiredListening,
        loginAutostartPreference: enabled,
      });
      const now = new Date().toISOString();
      const receipt: HostLifecycleOperationReceipt = managed ?? {
        version: 1,
        operationId: `autostart-${Date.now()}`,
        kind: 'setAutostart',
        state: 'confirmed',
        startedAt: now,
        updatedAt: now,
        finishedAt: now,
        desiredListening,
        loginAutostartPreference: enabled,
      };
      this.store.addDiagnostic({
        scope: 'lifecycle',
        stage: 'setAutostart',
        level: 'info',
        message: `Windows 登录自启偏好已切换为 ${enabled ? '开启' : '关闭'}`,
        operationId: receipt.operationId,
      });
      this.invalidateInstallationCache();
      this.options.onStateChanged?.();
      return { installation: await this.inspectInstallation(true), receipt };
    }
    const intent = writeHostLifecycleIntent(this.hostStateDir, {
      desiredListening,
      loginAutostartPreference: enabled,
      updatedBy: 'desktop-manager',
    });
    const receipt: HostLifecycleOperationReceipt = {
      version: 1,
      operationId: `autostart-${Date.now()}`,
      kind: 'setAutostart',
      state: 'confirmed',
      startedAt: intent.updatedAt,
      updatedAt: intent.updatedAt,
      finishedAt: intent.updatedAt,
      desiredListening,
      loginAutostartPreference: enabled,
    };
    this.store.addDiagnostic({
      scope: 'lifecycle',
      stage: 'setAutostart',
      level: 'info',
      message: `登录自启偏好已更新为 ${enabled ? '开启' : '关闭'}`,
      operationId: receipt.operationId,
    });
    this.invalidateInstallationCache();
    this.options.onStateChanged?.();
    return { installation: await this.inspectInstallation(true), receipt };
  }

  async getOperation(operationId: string): Promise<HostLifecycleOperationReceipt | null> {
    return readLifecycleOperation(this.hostStateDir, operationId);
  }

  private resolveLocalAdminTargetFromRaw(
    raw: HostInstallationSnapshot,
  ): HostLocalAdminMachineTarget | null {
    if (!raw.hostId) return null;
    return {
      agentId: 'codex',
      hostId: raw.hostId,
      workspaceId: raw.hostId,
      runtimeId: 'desktop-runtime',
    };
  }

  async getNetworkModeSnapshot(): Promise<NetworkModeSnapshotDto> {
    const cfg = this.networkConfigStore.read();
    const summary = summarizeNetworkConfig(cfg);
    const raw = await this.inspectRawAsync();
    const shouldProbeAdmin =
      Boolean(raw.localAdminEndpoint) && (raw.localAdminAvailable || raw.platform === 'win32');

    if (!shouldProbeAdmin || !raw.localAdminEndpoint) {
      return {
        config: summary,
        hostStatus: null,
        hostSynced: false,
        hostNotice: raw.installed
          ? '本机 Host 当前未运行，配置已保存在客户端；启动本机 Host 后将同步生效'
          : '本机 Host 尚未安装，当前配置仅作用于本机客户端与 CLI',
        p2pGateStatus: 'disabled_pending_gate',
      };
    }

    try {
      const client = new HostLocalAdminClient(raw.localAdminEndpoint, 3_000);
      const health = await client.health();
      if (!health.capabilities.includes('relay-config:v1')) {
        return {
          config: summary,
          hostStatus: null,
          hostSynced: false,
          hostNotice: '当前运行的本机 Host 版本尚未支持中继配置同步（缺少 relay-config:v1）',
          p2pGateStatus: 'disabled_pending_gate',
        };
      }
      const target = this.resolveLocalAdminTargetFromRaw({
        ...raw,
        hostId: health.hostId || raw.hostId,
      });
      if (!target) {
        return {
          config: summary,
          hostStatus: null,
          hostSynced: false,
          hostNotice: '无法识别本机 Host ID',
          p2pGateStatus: 'disabled_pending_gate',
        };
      }
      const [hostCfg, hostStatus] = await Promise.all([
        client.getRelayConfig(target),
        client.getRelayStatus(target),
      ]);
      const hostSynced =
        hostCfg.networkMode === summary.networkMode &&
        hostCfg.relayUrl === summary.relayUrl &&
        hostCfg.roomId === summary.roomId;
      return {
        config: summary,
        hostStatus,
        hostSynced,
        ...(!hostSynced
          ? {
              hostNotice: `本机 Host（rev ${hostCfg.configRevision}）与客户端（rev ${summary.configRevision}）网络配置尚未一致，点击“保存并应用”即可同步`,
            }
          : {}),
        p2pGateStatus: 'disabled_pending_gate',
      };
    } catch (err) {
      const isLegacy = err instanceof LegacyHostAdminUnavailableError;
      return {
        config: summary,
        hostStatus: null,
        hostSynced: false,
        hostNotice: isLegacy
          ? '本机 Host 本地管理通道暂不可用，请确认服务正在运行'
          : err instanceof Error
            ? `读取本机 Host 中继状态失败：${err.message}`
            : '读取本机 Host 中继状态失败',
        p2pGateStatus: 'disabled_pending_gate',
      };
    }
  }

  async updateNetworkMode(input: UpdateNetworkModeInputDto): Promise<NetworkModeSnapshotDto> {
    const allowLoopbackHttp = Boolean(
      input.allowLoopbackHttp ?? this.options.allowLoopbackDiscovery ?? false,
    );
    const allowPrivateHttps = Boolean(input.allowPrivateHttps ?? false);
    const prev = this.networkConfigStore.read();

    let relayUrl = input.relayUrl;
    let roomSecret = input.roomSecret;
    let accessToken = input.accessToken;
    if (input.inviteUri && input.inviteUri.trim()) {
      const parsed = parseRelayInviteUri(input.inviteUri.trim(), {
        allowLoopbackHttp,
        allowPrivateHttps,
      });
      relayUrl = parsed.relayUrl;
      roomSecret = parsed.roomSecret;
      if (parsed.accessToken !== undefined) accessToken = parsed.accessToken;
    }

    const updateInput: UpdateNetworkConfigInput = {
      expectedRevision: input.expectedRevision,
      networkMode: input.networkMode,
      ...(relayUrl !== undefined ? { relayUrl } : {}),
      ...(roomSecret !== undefined ? { roomSecret } : {}),
      ...(accessToken !== undefined ? { accessToken } : {}),
      allowLoopbackHttp,
      allowPrivateHttps,
    };

    const raw = await this.inspectRawAsync();
    const shouldProbeAdmin =
      Boolean(raw.localAdminEndpoint) && (raw.localAdminAvailable || raw.platform === 'win32');

    let hostNotice: string | undefined;
    const next = await this.networkConfigStore.commitCoordinated(updateInput, async (desired) => {
      if (!shouldProbeAdmin || !raw.localAdminEndpoint) {
        hostNotice = raw.installed
          ? '客户端配置已落盘；本机 Host 当前未运行，启动后请再次同步'
          : '客户端配置已落盘；本机 Host 尚未安装';
        return;
      }
      const client = new HostLocalAdminClient(raw.localAdminEndpoint, 4_000);
      let health;
      try {
        health = await client.health();
      } catch {
        hostNotice = '客户端配置已落盘；本机 Host 当前未运行，启动后请再次同步';
        return;
      }
      if (!health.capabilities.includes('relay-config:v1')) {
        hostNotice = '客户端配置已落盘；当前本机 Host 为旧版本，尚不支持中继模式';
        return;
      }
      const target = this.resolveLocalAdminTargetFromRaw({
        ...raw,
        hostId: health.hostId || raw.hostId,
      });
      if (!target) {
        hostNotice = '客户端配置已落盘；无法识别本机 Host ID';
        return;
      }
      const hostCfg = await client.getRelayConfig(target);
      await client.setRelayConfig(target, {
        expectedRevision: hostCfg.configRevision,
        networkMode: desired.networkMode,
        relayUrl: desired.relayUrl,
        roomSecret: desired.roomSecret,
        accessToken: desired.accessToken,
        p2pEnabled: false,
        allowLoopbackHttp: desired.allowLoopbackHttp,
        allowPrivateHttps: desired.allowPrivateHttps,
      });
    });

    // Clear stale relay discovery candidates immediately on room or mode change.
    if (prev.roomId !== next.roomId || next.networkMode === 'direct') {
      this.relayCandidates = [];
      this.relayDiscoveryError = null;
    }

    this.store.addDiagnostic({
      scope: 'network-mode',
      stage: 'updated',
      level: 'info',
      message: `网络模式已切换为 ${next.networkMode}（rev ${next.configRevision}${next.roomId ? `，房间 ${next.roomId.slice(0, 12)}…` : ''}）`,
    });
    this.options.onStateChanged?.();

    const snap = await this.getNetworkModeSnapshot();
    return hostNotice && !snap.hostNotice ? { ...snap, hostNotice } : snap;
  }

  async generateRelayRoomSecret(): Promise<{ roomSecret: string }> {
    return { roomSecret: generateStrongRoomSecret() };
  }

  async exportRelayInviteUri(): Promise<RelayInviteUriResultDto> {
    const cfg = this.networkConfigStore.read();
    if (!cfg.relayUrl || !cfg.roomSecret || !cfg.roomId) {
      throw new Error('请先配置并保存中继服务地址与房间密钥，再导出邀请码');
    }
    const inviteUri = formatRelayInviteUri({
      relayUrl: cfg.relayUrl,
      roomSecret: cfg.roomSecret,
      ...(cfg.accessToken ? { accessToken: cfg.accessToken } : {}),
      allowLoopbackHttp: cfg.allowLoopbackHttp,
      allowPrivateHttps: cfg.allowPrivateHttps,
    });
    return {
      inviteUri,
      relayUrl: cfg.relayUrl,
      roomId: cfg.roomId,
      hasAccessToken: Boolean(cfg.accessToken),
    };
  }

  async parseRelayInviteUriInput(
    inviteUri: string,
  ): Promise<{ relayUrl: string; roomSecret: string; accessToken?: string }> {
    const allowLoopbackHttp = Boolean(this.options.allowLoopbackDiscovery ?? false);
    const parsed = parseRelayInviteUri(inviteUri.trim(), {
      allowLoopbackHttp,
      allowPrivateHttps: true,
    });
    return {
      relayUrl: parsed.relayUrl,
      roomSecret: parsed.roomSecret,
      ...(parsed.accessToken ? { accessToken: parsed.accessToken } : {}),
    };
  }

  async testRelayConnection(
    input?: RelayConnectionTestInputDto,
  ): Promise<RelayConnectionTestResultDto> {
    const stored = this.networkConfigStore.read();
    const allowLoopbackHttp = Boolean(
      input?.allowLoopbackHttp ??
      stored.allowLoopbackHttp ??
      this.options.allowLoopbackDiscovery ??
      false,
    );
    const allowPrivateHttps = Boolean(
      input?.allowPrivateHttps ?? stored.allowPrivateHttps ?? false,
    );
    const rawUrl = input?.relayUrl?.trim() || stored.relayUrl || '';
    const roomSecret = input?.roomSecret?.trim() || stored.roomSecret || '';
    const accessToken =
      input?.accessToken !== undefined
        ? input.accessToken.trim() || null
        : (stored.accessToken ?? null);

    if (!rawUrl) {
      return {
        ok: false,
        relayUrl: '',
        latencyMs: 0,
        onlinePeerCount: 0,
        errorCode: 'RELAY_URL_REQUIRED',
        message: '请输入中继服务地址（https://...）',
      };
    }

    let origin: string;
    try {
      origin = canonicalRelayOrigin(rawUrl, { allowLoopbackHttp, allowPrivateHttps });
    } catch (err) {
      return {
        ok: false,
        relayUrl: rawUrl,
        latencyMs: 0,
        onlinePeerCount: 0,
        errorCode: 'INVALID_RELAY_URL',
        message: err instanceof Error ? err.message : '中继服务地址格式无效',
      };
    }

    const started = Date.now();
    let requiresAccessToken: boolean | undefined;
    let stunEnabled: boolean | undefined;
    try {
      const healthRes = await fetch(`${origin}/relay/v1/health`, {
        signal: AbortSignal.timeout(6_000),
      });
      if (!healthRes.ok) {
        return {
          ok: false,
          relayUrl: origin,
          latencyMs: Date.now() - started,
          onlinePeerCount: 0,
          errorCode: `HEALTH_HTTP_${healthRes.status}`,
          message: `中继健康检查失败（HTTP ${healthRes.status}）`,
        };
      }
      const healthJson = (await healthRes.json()) as {
        requiresAccessToken?: unknown;
        stunEnabled?: unknown;
      };
      if (typeof healthJson.requiresAccessToken === 'boolean') {
        requiresAccessToken = healthJson.requiresAccessToken;
      }
      if (typeof healthJson.stunEnabled === 'boolean') {
        stunEnabled = healthJson.stunEnabled;
      }
    } catch (err) {
      return {
        ok: false,
        relayUrl: origin,
        latencyMs: Date.now() - started,
        onlinePeerCount: 0,
        errorCode: 'RELAY_UNREACHABLE',
        message: err instanceof Error ? `无法连接中继网关：${err.message}` : '无法连接中继网关',
      };
    }

    if (!roomSecret) {
      return {
        ok: true,
        relayUrl: origin,
        latencyMs: Date.now() - started,
        onlinePeerCount: 0,
        ...(requiresAccessToken !== undefined ? { requiresAccessToken } : {}),
        ...(stunEnabled !== undefined ? { stunEnabled } : {}),
        message: '中继网关健康检查通过（尚未填写房间密钥，未测试房间准入）',
      };
    }

    try {
      const roomId = deriveRelayRoomKeys(roomSecret, origin).roomId;
      const probeCfg: ResolvedNetworkConfig = {
        configRevision: stored.configRevision,
        networkMode: 'relay',
        relayUrl: origin,
        roomId,
        roomSecret,
        accessToken,
        p2pEnabled: false,
        allowLoopbackHttp,
        allowPrivateHttps,
        updatedAt: new Date().toISOString(),
      };
      const peers = await discoverRelayRoomPeers(probeCfg, 8_000);
      return {
        ok: true,
        relayUrl: origin,
        roomId,
        latencyMs: Date.now() - started,
        onlinePeerCount: peers.length,
        ...(requiresAccessToken !== undefined ? { requiresAccessToken } : {}),
        ...(stunEnabled !== undefined ? { stunEnabled } : {}),
        message: `中继连接正常，当前房间在线 ${peers.length} 台主机`,
      };
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code ?? 'RELAY_ADMIT_FAILED';
      return {
        ok: false,
        relayUrl: origin,
        latencyMs: Date.now() - started,
        onlinePeerCount: 0,
        ...(requiresAccessToken !== undefined ? { requiresAccessToken } : {}),
        ...(stunEnabled !== undefined ? { stunEnabled } : {}),
        errorCode: code,
        message:
          code === 'RELAY_AUTH_FAILED'
            ? '房间准入校验失败，请检查访问令牌或房间密钥'
            : err instanceof Error
              ? `中继房间连接失败：${err.message}`
              : '中继房间连接失败',
      };
    }
  }

  private relayPresenceToCandidateDto(
    presence: RelayHostPresence,
    relayUrl: string,
    roomId: string,
    configRevision: number,
    localHostId: string | null,
    localHasAntigravity: boolean,
  ): PeerComputerDto {
    const id = machineRuntimeTargetKey(presence.target);
    const isLocalMachine = Boolean(localHostId && presence.target.hostId === localHostId);
    const now = new Date().toISOString();
    return {
      id,
      agentId: presence.target.agentId === 'easywork' ? 'easywork' : 'codex',
      name: presence.displayName,
      platform: inferPeerPlatform({
        explicitPlatform: presence.platform,
        name: presence.displayName,
        isLocalMachine,
      }),
      ...(isLocalMachine ? { isLocalMachine: true } : {}),
      ...(presence.supportsAntigravity || (isLocalMachine && localHasAntigravity)
        ? { supportsAntigravity: true }
        : {}),
      target: {
        agentId: presence.target.agentId,
        hostId: presence.target.hostId,
        workspaceId: presence.target.workspaceId,
        runtimeId: presence.target.runtimeId,
      },
      connectionMode: 'host-key',
      fingerprint: presence.fingerprint,
      certificateChanged: false,
      routes: [],
      relayRoute: {
        relayUrl,
        roomId,
        configRevision,
        active: true,
        lastVerifiedAt: now,
      },
      discoveryStatus: 'discovered',
      reachabilityStatus: 'reachable',
      connectionStatus: 'disconnected',
      authorizationStatus: 'unpaired',
      capabilities: [],
      lastVerifiedAt: now,
    };
  }

  private buildMergedDiscoverySession(lanSession: DiscoverySessionDto): DiscoverySessionDto {
    const cfg = this.networkConfigStore.read();
    const mergedById = new Map<string, PeerComputerDto>();
    for (const c of lanSession.candidates) {
      mergedById.set(c.id, c);
    }
    for (const rc of this.relayCandidates) {
      const existing = mergedById.get(rc.id);
      if (existing) {
        const mergedPlatform =
          existing.platform && existing.platform !== 'unknown' ? existing.platform : rc.platform;
        mergedById.set(rc.id, {
          ...existing,
          ...(rc.relayRoute ? { relayRoute: rc.relayRoute } : {}),
          ...(rc.supportsAntigravity ? { supportsAntigravity: true } : {}),
          ...(mergedPlatform ? { platform: mergedPlatform } : {}),
        });
      } else {
        mergedById.set(rc.id, rc);
      }
    }
    const candidates = [...mergedById.values()];
    let message = lanSession.message;
    if (cfg.networkMode === 'relay') {
      message = this.relayDiscoveryError
        ? `中继发现失败：${this.relayDiscoveryError}`
        : '纯中继房间发现';
    } else if (cfg.networkMode === 'hybrid') {
      message = message || '局域网 + 中继房间发现';
      if (this.relayDiscoveryError) message += `（中继发现异常：${this.relayDiscoveryError}）`;
    }
    return {
      ...lanSession,
      generation: Math.max(lanSession.generation, this.relayDiscoveryGeneration),
      ...(message ? { message } : {}),
      candidates,
    };
  }

  private matchesLocalEasyWorkPeer(
    peer: PeerComputerDto,
    localEasyWork: LocalEasyWorkProbeResult,
  ): boolean {
    if (
      peer.agentId !== 'easywork' ||
      peer.certificateChanged ||
      peer.reachabilityStatus === 'tls_mismatch'
    ) {
      return false;
    }
    if (
      localEasyWork.listening &&
      localEasyWork.peerId &&
      localEasyWork.fingerprint &&
      peer.id === localEasyWork.peerId &&
      peer.fingerprint === localEasyWork.fingerprint
    ) {
      return true;
    }
    return Boolean(
      !localEasyWork.listening &&
      this.lastVerifiedLocalEasyWork &&
      peer.id === this.lastVerifiedLocalEasyWork.peerId &&
      peer.fingerprint === this.lastVerifiedLocalEasyWork.fingerprint,
    );
  }

  private markLocalEasyWorkCandidates(
    session: DiscoverySessionDto,
    localEasyWork: LocalEasyWorkProbeResult,
  ): DiscoverySessionDto {
    return {
      ...session,
      candidates: session.candidates.map((p) =>
        this.matchesLocalEasyWorkPeer(p, localEasyWork) ? { ...p, isLocalMachine: true } : p,
      ),
    };
  }

  async discoverHosts(options?: { durationMs?: number }): Promise<DiscoverySessionDto> {
    const cfg = this.networkConfigStore.read();
    const [rawLocal, localEasyWork] = await Promise.all([
      this.inspectRawAsync(),
      this.probeLocalEasyWorkListening(),
    ]);
    const localHostId = rawLocal.hostId;
    const localHasAntigravity = rawLocal.readiness.antigravity.sidecarReady;
    const durationMs = options?.durationMs ?? 6_000;

    const runRelayDiscovery = async (): Promise<void> => {
      if (cfg.networkMode === 'direct' || !cfg.relayUrl || !cfg.roomSecret) {
        this.relayCandidates = [];
        this.relayDiscoveryError = null;
        return;
      }
      this.relayDiscoveryGeneration += 1;
      try {
        const peers = await discoverRelayRoomPeers(cfg, Math.min(durationMs, 8_000));
        const roomId = cfg.roomId ?? deriveRelayRoomKeys(cfg.roomSecret, cfg.relayUrl).roomId;
        this.relayCandidates = peers.map((p) =>
          this.relayPresenceToCandidateDto(
            p,
            cfg.relayUrl!,
            roomId,
            cfg.configRevision,
            localHostId,
            localHasAntigravity,
          ),
        );
        this.relayDiscoveryError = null;
      } catch (err) {
        this.relayCandidates = [];
        this.relayDiscoveryError =
          err instanceof Error ? err.message : '无法获取中继房间在线主机列表';
      }
    };

    if (cfg.networkMode === 'relay') {
      await runRelayDiscovery();
      this.options.onStateChanged?.();
      return this.markLocalEasyWorkCandidates(
        this.buildMergedDiscoverySession({
          scanning: false,
          generation: this.relayDiscoveryGeneration,
          permissionStatus: 'granted',
          finishedAt: new Date().toISOString(),
          candidates: [],
        }),
        localEasyWork,
      );
    }

    if (cfg.networkMode === 'hybrid') {
      const [lanSession] = await Promise.all([
        this.discovery.startScan(durationMs),
        runRelayDiscovery(),
      ]);
      this.options.onStateChanged?.();
      return this.markLocalEasyWorkCandidates(
        this.buildMergedDiscoverySession(lanSession),
        localEasyWork,
      );
    }

    this.relayCandidates = [];
    this.relayDiscoveryError = null;
    const lanSession = await this.discovery.startScan(durationMs);
    const refreshedEasyWork = await this.probeLocalEasyWorkListening();
    return this.markLocalEasyWorkCandidates(lanSession, refreshedEasyWork);
  }

  async stopDiscovery(): Promise<DiscoverySessionDto> {
    const localEasyWork = await this.probeLocalEasyWorkListening();
    return this.markLocalEasyWorkCandidates(
      this.buildMergedDiscoverySession(this.discovery.stopScan()),
      localEasyWork,
    );
  }

  async probeManualHost(httpsUrl: string): Promise<PeerComputerDto> {
    const dto = await this.discovery.probeManual(httpsUrl);
    this.store.addDiagnostic({
      scope: 'discovery',
      stage: 'manual-probe',
      level: 'info',
      targetHostId: dto.target.hostId,
      message: `手动核验 HTTPS Host 成功（${dto.name}）`,
    });
    if (
      dto.agentId === 'easywork' &&
      this.matchesLocalEasyWorkPeer(dto, await this.probeLocalEasyWorkListening())
    ) {
      return { ...dto, isLocalMachine: true };
    }
    return dto;
  }

  private unifiedPeerToDto(
    entry: UnifiedPeerEntry,
    localHostId: string | null,
    localHasAntigravity: boolean,
  ): PeerComputerDto {
    const isLocalMachine = Boolean(
      entry.agentId === 'codex' && localHostId && entry.target.hostId === localHostId,
    );
    const live =
      this.unifiedLiveState.get(entry.id) ?? this.unifiedLiveState.get(entry.target.hostId);
    const effectiveAgy = live?.antigravity ?? entry.antigravity;
    const hasAgyCap =
      entry.supportsAntigravity === true ||
      entry.capabilities.includes('antigravity:desktop:v1') ||
      entry.capabilities.includes('antigravity:desktop:v2') ||
      Boolean(effectiveAgy?.ready) ||
      (isLocalMachine && localHasAntigravity);
    const antigravity: PeerAntigravitySummaryDto | undefined = effectiveAgy
      ? {
          ...(effectiveAgy.mode ? { mode: effectiveAgy.mode } : {}),
          ready: Boolean(effectiveAgy.ready),
          phase:
            effectiveAgy.phase === 'idle' || effectiveAgy.phase === 'running'
              ? effectiveAgy.phase
              : 'unknown',
          ...(typeof effectiveAgy.conversationCount === 'number'
            ? { conversationCount: effectiveAgy.conversationCount }
            : {}),
          ...(effectiveAgy.conversationId !== undefined
            ? { conversationId: effectiveAgy.conversationId }
            : {}),
          ...(effectiveAgy.checkedAt ? { checkedAt: effectiveAgy.checkedAt } : {}),
        }
      : undefined;
    const missingPin =
      entry.authorizationStatus === 'authorized' && !entry.trustedFingerprint && !entry.fingerprint;
    const hasRelayRoute = Boolean(entry.relayRoute?.active);
    const missingRoutes =
      entry.authorizationStatus === 'authorized' && entry.routes.length === 0 && !hasRelayRoute;
    const staticConfigInvalid = missingPin || missingRoutes;
    const certificateChanged = Boolean(entry.certificateChanged || live?.certificateChanged);
    const reachabilityStatus: PeerComputerDto['reachabilityStatus'] = live
      ? live.reachabilityStatus
      : certificateChanged
        ? 'tls_mismatch'
        : staticConfigInvalid
          ? 'config_invalid'
          : 'unknown';
    const connectionStatus: PeerComputerDto['connectionStatus'] = live
      ? live.connectionStatus
      : staticConfigInvalid
        ? 'error'
        : 'disconnected';
    const authorizationStatus: PeerComputerDto['authorizationStatus'] =
      live?.authorizationStatusOverride ?? entry.authorizationStatus;
    const staticError = missingPin
      ? '该历史记录缺少可信 TLS 证书指纹，无法核验连接，建议移除后重新扫描配对'
      : missingRoutes
        ? '该记录缺少可用的 HTTPS 或中继连接路由，建议移除后重新扫描配对'
        : undefined;
    const staticErrorCode = missingPin
      ? 'INVALID_TLS_PIN'
      : missingRoutes
        ? 'PEER_NO_ROUTES'
        : undefined;
    const lastError = live?.lastError ?? staticError;
    const lastErrorCode = live?.lastErrorCode ?? staticErrorCode;
    return {
      id: entry.id,
      agentId: entry.agentId,
      name: entry.name,
      ...(entry.alias ? { alias: entry.alias } : {}),
      platform: inferPeerPlatform({ name: entry.name, isLocalMachine }),
      ...(isLocalMachine ? { isLocalMachine: true } : {}),
      ...(hasAgyCap ? { supportsAntigravity: true } : {}),
      ...(antigravity ? { antigravity } : {}),
      ...(entry.authorizationMeta ? { authorizationMeta: entry.authorizationMeta } : {}),
      target: {
        agentId: entry.target.agentId,
        hostId: entry.target.hostId,
        workspaceId: entry.target.workspaceId,
        runtimeId: entry.target.runtimeId,
      },
      connectionMode: entry.connectionMode,
      fingerprint: entry.fingerprint,
      ...(entry.trustedFingerprint ? { trustedFingerprint: entry.trustedFingerprint } : {}),
      certificateChanged,
      routes: entry.routes.map((r) => ({
        kind: r.kind === 'tailscale' ? 'tailscale' : r.kind === 'manual' ? 'manual' : 'lan',
        endpoint: r.endpoint,
        ...(r.lastVerifiedAt ? { lastVerifiedAt: r.lastVerifiedAt } : {}),
        active: r.active,
      })),
      ...(entry.relayRoute ? { relayRoute: entry.relayRoute } : {}),
      discoveryStatus: 'saved',
      reachabilityStatus,
      connectionStatus,
      authorizationStatus,
      ...(entry.devicePublicKeySha256
        ? { devicePublicKeySha256: entry.devicePublicKeySha256 }
        : {}),
      capabilities: entry.capabilities,
      ...(entry.lastVerifiedAt ? { lastVerifiedAt: entry.lastVerifiedAt } : {}),
      ...(lastError ? { lastError } : {}),
      ...(lastErrorCode ? { lastErrorCode } : {}),
    };
  }

  /**
   * Reconciles DesktopManagerStore from UnifiedPeerRegistry when Host Agent writes a newer
   * verified device-token-v1 credential (e.g., via inbound reciprocal pairing) for an existing peer.
   * Uses strict credential timestamps (never lastVerifiedAt) and prevents downgrading active permanent peers.
   */
  private reconcileStoredPeersFromUnified(targetPeerId?: string): void {
    const reg = this.unifiedRegistry;
    if (!reg) return;
    const storedList = targetPeerId
      ? (() => {
          const s = this.store.getPeer(targetPeerId);
          return s ? [s] : [];
        })()
      : this.store.listPeers();
    if (storedList.length === 0) return;

    const unifiedById = new Map(reg.listPeers().map((u) => [u.id, u]));
    for (const stored of storedList) {
      if (stored.agentId !== 'codex') continue;
      const unified = unifiedById.get(stored.id);
      if (
        !unified ||
        unified.agentId !== 'codex' ||
        unified.authorizationStatus !== 'authorized' ||
        unified.authKind !== 'device-token-v1'
      ) {
        continue;
      }
      const storedFp = (stored.trustedFingerprint ?? stored.fingerprint).toLowerCase();
      const unifiedFp = (unified.trustedFingerprint ?? unified.fingerprint).toLowerCase();
      if (!storedFp || storedFp !== unifiedFp) continue;

      const cred = reg.resolveCredentialRecord(unified.id);
      if (!cred || cred.authKind !== 'device-token-v1' || !cred.deviceToken) continue;

      const isNewerCred =
        cred.updatedAt > (stored.credentialUpdatedAt ?? '') &&
        (Boolean(
          unified.devicePublicKeySha256 &&
          unified.devicePublicKeySha256 !== stored.devicePublicKeySha256,
        ) ||
          stored.authorizationStatus !== 'authorized');
      if (!isNewerCred) continue;

      // Never downgrade an active permanent credential with a temporary reciprocal credential
      const storedIsActivePermanent =
        stored.authorizationStatus === 'authorized' &&
        stored.authorizationMeta?.grantType !== 'temporary' &&
        !stored.authorizationMeta?.expiresAt;
      if (storedIsActivePermanent && unified.authorizationMeta?.grantType === 'temporary') {
        continue;
      }

      const nextRecord = {
        ...stored,
        name: unified.name || stored.name,
        connectionMode: 'host-key' as const,
        fingerprint: unifiedFp,
        trustedFingerprint: unifiedFp,
        certificateChanged: false,
        routes:
          unified.routes.length > 0
            ? unified.routes.map((r) => ({
                kind:
                  r.kind === 'tailscale'
                    ? ('tailscale' as const)
                    : r.kind === 'manual'
                      ? ('manual' as const)
                      : ('lan' as const),
                endpoint: r.endpoint,
                ...(r.lastVerifiedAt ? { lastVerifiedAt: r.lastVerifiedAt } : {}),
                active: r.active,
              }))
            : stored.routes,
        ...(unified.relayRoute ? { relayRoute: unified.relayRoute } : {}),
        authorizationStatus: 'authorized' as const,
        ...(unified.devicePublicKeySha256
          ? { devicePublicKeySha256: unified.devicePublicKeySha256 }
          : {}),
        ...(unified.authorizationMeta ? { authorizationMeta: unified.authorizationMeta } : {}),
        credentialUpdatedAt: cred.updatedAt,
        secrets: {
          ...stored.secrets,
          deviceTokenEnc: this.store.protectSecret(cred.deviceToken),
          ...(cred.x25519PrivateKeyPem
            ? { x25519PrivateKeyPemEnc: this.store.protectSecret(cred.x25519PrivateKeyPem) }
            : {}),
          ...(cred.x25519PublicKeyBase64Url
            ? { x25519PublicKeyBase64Url: cred.x25519PublicKeyBase64Url }
            : {}),
        },
      };
      delete nextRecord.pendingClaim;
      delete nextRecord.lastError;
      delete nextRecord.lastErrorCode;
      this.store.upsertPeer(nextRecord);
      this.unifiedLiveState.delete(stored.id);
      this.invalidateAntigravityLive(stored.id);
    }
  }

  async getPeersSnapshot(): Promise<{
    discovery: DiscoverySessionDto;
    peers: readonly PeerComputerDto[];
  }> {
    this.reconcileStoredPeersFromUnified();
    const [rawLocal, localEasyWork] = await Promise.all([
      this.inspectRawAsync(),
      this.probeLocalEasyWorkListening(),
    ]);
    const localHostId = rawLocal.hostId;
    const localHasAntigravity = rawLocal.readiness.antigravity.sidecarReady;
    const disc = this.markLocalEasyWorkCandidates(
      this.buildMergedDiscoverySession(this.discovery.snapshot()),
      localEasyWork,
    );
    const candById = new Map(disc.candidates.map((c) => [c.id, c]));
    const unifiedEntries = this.unifiedRegistry?.listPeers() ?? [];
    const unifiedById = new Map(unifiedEntries.map((u) => [u.id, u]));

    // P1-9: Merge strictly by exact full machine target key (peer.id), never bare hostId.
    const byPeerId = new Map<string, PeerComputerDto>();

    // 1. Desktop Manager saved peers (enriched with unified registry + live LAN/Relay discovery)
    for (const stored of this.store.listPeers()) {
      const base = this.store.toPeerDto(stored);
      const isLocalMachine = Boolean(
        base.agentId === 'codex' && localHostId && base.target.hostId === localHostId,
      );
      const unified = unifiedById.get(base.id);
      const unifiedDto = unified
        ? this.unifiedPeerToDto(unified, localHostId, localHasAntigravity)
        : undefined;
      const cand = candById.get(base.id);
      const routeMap = new Map(base.routes.map((r) => [r.endpoint, { ...r }]));
      for (const extra of [...(unifiedDto?.routes ?? []), ...(cand?.routes ?? [])]) {
        const existingRoute = routeMap.get(extra.endpoint);
        if (!existingRoute) {
          routeMap.set(extra.endpoint, { ...extra, active: false });
        } else if (!existingRoute.lastVerifiedAt && extra.lastVerifiedAt) {
          routeMap.set(extra.endpoint, { ...existingRoute, lastVerifiedAt: extra.lastVerifiedAt });
        }
      }
      const supportsAntigravity = Boolean(
        base.supportsAntigravity ||
        unifiedDto?.supportsAntigravity ||
        cand?.supportsAntigravity ||
        (isLocalMachine && localHasAntigravity),
      );
      const capabilities =
        base.capabilities.length >= (unifiedDto?.capabilities.length ?? 0)
          ? base.capabilities
          : (unifiedDto?.capabilities ?? base.capabilities);
      const platform = inferPeerPlatform({
        explicitPlatform:
          cand?.platform && cand.platform !== 'unknown' ? cand.platform : base.platform,
        name: base.name,
        isLocalMachine,
      });
      const relayRoute = base.relayRoute ?? unifiedDto?.relayRoute ?? cand?.relayRoute;
      byPeerId.set(base.id, {
        ...base,
        platform,
        routes: [...routeMap.values()],
        ...(relayRoute ? { relayRoute } : {}),
        ...(isLocalMachine ? { isLocalMachine: true } : {}),
        ...(supportsAntigravity ? { supportsAntigravity: true } : {}),
        ...(unifiedDto?.antigravity ? { antigravity: unifiedDto.antigravity } : {}),
        capabilities,
      });
    }

    // 2. Unified peer registry entries (~/.config/agent-hub/peers-v2.json + legacy hosts.json)
    for (const u of unifiedEntries) {
      if (byPeerId.has(u.id)) continue;
      const dto = this.unifiedPeerToDto(u, localHostId, localHasAntigravity);
      const cand = candById.get(u.id);
      const routeMap = new Map(dto.routes.map((r) => [r.endpoint, r]));
      for (const r of cand?.routes ?? []) {
        if (!routeMap.has(r.endpoint)) routeMap.set(r.endpoint, r);
      }
      const platform = inferPeerPlatform({
        explicitPlatform: cand?.platform && cand.platform !== 'unknown' ? cand.platform : undefined,
        name: dto.name,
        isLocalMachine: Boolean(dto.isLocalMachine),
      });
      const relayRoute = dto.relayRoute ?? cand?.relayRoute;
      byPeerId.set(u.id, {
        ...dto,
        platform,
        routes: [...routeMap.values()],
        ...(relayRoute ? { relayRoute } : {}),
        ...(cand?.supportsAntigravity ? { supportsAntigravity: true } : {}),
      });
    }

    // 3. Newly discovered LAN / Relay candidates not yet in saved/unified store
    for (const candidate of disc.candidates) {
      if (byPeerId.has(candidate.id)) continue;
      const isLocalMachine = Boolean(
        candidate.isLocalMachine || (localHostId && candidate.target.hostId === localHostId),
      );
      byPeerId.set(candidate.id, {
        ...candidate,
        platform: inferPeerPlatform({
          explicitPlatform: candidate.platform,
          name: candidate.name,
          isLocalMachine,
        }),
        ...(isLocalMachine ? { isLocalMachine: true } : {}),
        ...(candidate.agentId === 'codex' && isLocalMachine && localHasAntigravity
          ? { supportsAntigravity: true }
          : {}),
      });
    }

    const merged = [...byPeerId.values()];
    for (const peer of merged) {
      if (peer.agentId === 'easywork') {
        peer.isLocalMachine = this.matchesLocalEasyWorkPeer(peer, localEasyWork);
        if (
          peer.isLocalMachine &&
          localEasyWork.endpoint &&
          peer.authorizationStatus === 'unpaired'
        ) {
          if (localEasyWork.easyWorkPairing) peer.easyWorkPairing = localEasyWork.easyWorkPairing;
          const endpoint = localEasyWork.endpoint;
          peer.routes = [
            { kind: 'lan', endpoint, active: true },
            ...peer.routes
              .filter((r) => r.endpoint !== endpoint)
              .map((r) => ({ ...r, active: false })),
          ];
        }
        const fresh = candById.get(peer.id);
        if (fresh && fresh.fingerprint === peer.fingerprint) {
          if (fresh.easyWorkPairing) peer.easyWorkPairing = fresh.easyWorkPairing;
          // Old LAN addresses can outlive a Wi-Fi change. Use the freshly verified
          // address for an unpaired record, never replace an existing binding.
          if (peer.authorizationStatus === 'unpaired') peer.routes = fresh.routes;
        }
      }
      if (!isWorkspaceUnavailable(peer)) continue;
      // The registry may contain yesterday's ready flag. A workspace failure
      // needs an independent result from this verification, for this exact peer.
      const fresh =
        this.unifiedLiveState.get(peer.id)?.antigravity ??
        this.verifiedAntigravityLive.get(peer.id);
      if (fresh) peer.antigravity = fresh;
      else delete peer.antigravity;
    }
    merged.sort((a, b) => {
      const localDiff = Number(Boolean(b.isLocalMachine)) - Number(Boolean(a.isLocalMachine));
      if (localDiff !== 0) return localDiff;
      const connectedDiff =
        Number(b.connectionStatus === 'connected') - Number(a.connectionStatus === 'connected');
      if (connectedDiff !== 0) return connectedDiff;
      const authDiff =
        Number(b.authorizationStatus === 'authorized') -
        Number(a.authorizationStatus === 'authorized');
      if (authDiff !== 0) return authDiff;
      const agyDiff =
        Number(Boolean(b.supportsAntigravity)) - Number(Boolean(a.supportsAntigravity));
      if (agyDiff !== 0) return agyDiff;
      return (a.alias || a.name).localeCompare(b.alias || b.name);
    });
    return { discovery: disc, peers: merged };
  }

  async pairHost(input: PairHostInput): Promise<PeerComputerDto> {
    const mergedDisc = this.buildMergedDiscoverySession(this.discovery.snapshot());
    const candidate = mergedDisc.candidates.find((c) => c.id === input.peerId);
    const paired = await this.peers.pairHost(input, candidate);
    this.invalidateAntigravityLive(paired.id);
    return paired;
  }

  async recoverPendingClaim(input: { peerId: string; hostKey: string }): Promise<PeerComputerDto> {
    const recovered = await this.peers.recoverPendingClaim(input.peerId, input.hostKey);
    this.invalidateAntigravityLive(recovered.id);
    return recovered;
  }

  private async verifiedSnapshot(peerId: string): Promise<PeerComputerDto | undefined> {
    const snapshot = await this.getPeersSnapshot();
    const peer = snapshot.peers.find((p) => p.id === peerId);
    const allowed = peer?.authorizationMeta?.allowedAgents;
    if (
      peer &&
      isWorkspaceUnavailable(peer) &&
      !peer.certificateChanged &&
      (!allowed || allowed.includes('antigravity')) &&
      this.unifiedRegistry
    ) {
      await this.getPeerAntigravityStatus(peer.id).catch(() => {
        // Leave the independent status unverified. Never reuse a cached success.
      });
      return (await this.getPeersSnapshot()).peers.find((p) => p.id === peerId);
    }
    return peer;
  }

  async verifyPeer(peerId: string): Promise<PeerComputerDto> {
    this.reconcileStoredPeersFromUnified(peerId);
    const retryTimeoutMs = this.options.localPostSyncRetryTimeoutMs ?? 8_000;
    const retryDelayMs = this.options.localPostSyncRetryDelayMs ?? 350;
    const probeFn = this.options.probeUnifiedPeer ?? probeUnifiedPeer;
    const storedEntry = this.store.listPeers().find((p) => p.id === peerId);
    if (storedEntry) {
      const isLocalCodex = this.isLocalCodexPeerRecord(storedEntry);
      await this.awaitProgramSyncIfLocal(isLocalCodex);
      let deadline = Date.now() + retryTimeoutMs;
      let verified = await this.peers.verifyPeer(peerId);
      while (
        verified.connectionStatus !== 'connected' &&
        this.shouldRetryLocalVerifyAfterProgramSync(isLocalCodex, verified.lastErrorCode)
      ) {
        if (this.programSync) {
          await this.awaitProgramSyncIfLocal(isLocalCodex);
          deadline = Date.now() + retryTimeoutMs;
        } else if (Date.now() >= deadline) {
          break;
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelayMs));
        verified = await this.peers.verifyPeer(peerId);
      }
      const now = new Date().toISOString();
      if (verified.connectionStatus === 'connected') {
        this.invalidateAntigravityLive(verified.id);
        this.remoteScheduleProbeCache.delete(verified.id);
        this.remoteScheduleProbeCache.delete(verified.target.hostId);
        this.unifiedLiveState.set(verified.id, {
          reachabilityStatus: 'reachable',
          connectionStatus: 'connected',
          checkedAt: now,
        });
        if (this.unifiedRegistry) {
          try {
            await probeFn(this.unifiedRegistry, verified.id);
          } catch {
            /* Best-effort Antigravity v2 metadata enrichment. */
          }
        }
      } else {
        this.invalidateAntigravityLive(verified.id);
        this.unifiedLiveState.set(verified.id, {
          reachabilityStatus: verified.reachabilityStatus,
          connectionStatus: verified.connectionStatus,
          ...(verified.authorizationStatus !== 'authorized'
            ? { authorizationStatusOverride: verified.authorizationStatus }
            : {}),
          ...(verified.certificateChanged ? { certificateChanged: true } : {}),
          ...(verified.lastError ? { lastError: verified.lastError } : {}),
          ...(verified.lastErrorCode ? { lastErrorCode: verified.lastErrorCode } : {}),
          checkedAt: now,
        });
      }
      this.options.onStateChanged?.();
      return (await this.verifiedSnapshot(verified.id)) ?? verified;
    }
    if (this.unifiedRegistry) {
      const allUnified = this.unifiedRegistry.listPeers();
      const exactMatch = allUnified.find((p) => p.id === peerId);
      const hostMatches = exactMatch
        ? [exactMatch]
        : allUnified.filter((p) => p.target.hostId === peerId);
      const target = hostMatches.length === 1 ? hostMatches[0] : undefined;
      if (target) {
        const isLocalCodex = this.isLocalCodexPeerRecord(target);
        await this.awaitProgramSyncIfLocal(isLocalCodex);
        let deadline = Date.now() + retryTimeoutMs;
        while (true) {
          try {
            await probeFn(this.unifiedRegistry, target.id);
            this.invalidateAntigravityLive(target.id);
            this.remoteScheduleProbeCache.delete(target.id);
            this.remoteScheduleProbeCache.delete(target.target.hostId);
            this.unifiedLiveState.set(target.id, {
              reachabilityStatus: 'reachable',
              connectionStatus: 'connected',
              checkedAt: new Date().toISOString(),
            });
            break;
          } catch (error) {
            const failed = classifyUnifiedVerifyError(error);
            if (this.shouldRetryLocalVerifyAfterProgramSync(isLocalCodex, failed.lastErrorCode)) {
              if (this.programSync) {
                await this.awaitProgramSyncIfLocal(isLocalCodex);
                deadline = Date.now() + retryTimeoutMs;
                await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelayMs));
                continue;
              }
              if (Date.now() < deadline) {
                await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelayMs));
                continue;
              }
            }
            this.invalidateAntigravityLive(target.id);
            this.unifiedLiveState.set(target.id, failed);
            this.store.addDiagnostic({
              scope: 'peer-verify',
              stage: 'probe',
              level: 'warn',
              targetHostId: target.target.hostId,
              message: `${target.name} 核验失败：${failed.lastError ?? '连接不可达'}`,
            });
            break;
          }
        }
        this.options.onStateChanged?.();
        const found = await this.verifiedSnapshot(target.id);
        if (found) return found;
      }
    }
    return await this.peers.verifyPeer(peerId);
  }

  private resolveUnifiedRegistry(): UnifiedPeerRegistry {
    if (!this.unifiedRegistry) {
      throw new Error('统一凭据库未启用，请先完成本机配置');
    }
    return this.unifiedRegistry;
  }

  async getPeerAntigravityStatus(hostIdOrPeerId: string): Promise<PeerAntigravitySummaryDto> {
    const reg = this.resolveUnifiedRegistry();
    const target = reg.resolvePeer(hostIdOrPeerId, { agentId: 'codex' });
    const gen = (this.antigravityProbeGen.get(target.id) ?? 0) + 1;
    this.antigravityProbeGen.set(target.id, gen);
    const liveBefore = this.unifiedLiveState.get(target.id);
    if (liveBefore) delete liveBefore.antigravity;
    this.verifiedAntigravityLive.delete(target.id);
    const res = await fetchPeerAntigravityStatus(reg, target.id);
    if (
      res.status.target?.hostId !== target.target.hostId ||
      res.status.target.agentId !== 'antigravity' ||
      typeof res.status.ready !== 'boolean'
    ) {
      throw new Error('Antigravity 返回的目标或状态无效');
    }
    const checkedAt = new Date().toISOString();
    const summary: PeerAntigravitySummaryDto = {
      ...(res.status.mode ? { mode: res.status.mode } : {}),
      ready: res.status.ready,
      phase: res.status.phase,
      ...(typeof res.status.conversationCount === 'number'
        ? { conversationCount: res.status.conversationCount }
        : {}),
      conversationId: res.status.conversationId,
      checkedAt,
    };
    if (this.antigravityProbeGen.get(target.id) !== gen) {
      return summary;
    }
    const peer = reg.resolvePeer(target.id);
    reg.upsertPeer({
      ...peer,
      supportsAntigravity: true,
      antigravity: {
        ...(summary.mode ? { mode: summary.mode } : {}),
        ...(summary.conversationId ? { conversationId: summary.conversationId } : {}),
        ...(typeof summary.conversationCount === 'number'
          ? { conversationCount: summary.conversationCount }
          : {}),
        target: res.status.target,
        ready: summary.ready,
        phase: summary.phase,
        checkedAt,
      },
    });
    this.verifiedAntigravityLive.set(target.id, summary);
    const liveAfter = this.unifiedLiveState.get(target.id);
    if (liveAfter) liveAfter.antigravity = summary;
    this.options.onStateChanged?.();
    return summary;
  }

  async listPeerAntigravityConversations(
    hostIdOrPeerId: string,
    limit = 30,
  ): Promise<PeerAntigravityConversationsDto> {
    const reg = this.resolveUnifiedRegistry();
    const target = reg.resolvePeer(hostIdOrPeerId, { agentId: 'codex' });
    const gen = (this.antigravityProbeGen.get(target.id) ?? 0) + 1;
    this.antigravityProbeGen.set(target.id, gen);
    const liveBefore = this.unifiedLiveState.get(target.id);
    if (liveBefore) delete liveBefore.antigravity;
    this.verifiedAntigravityLive.delete(target.id);
    const statusRes = await fetchPeerAntigravityStatus(reg, target.id);
    if (
      statusRes.status.target?.hostId !== target.target.hostId ||
      statusRes.status.target.agentId !== 'antigravity' ||
      typeof statusRes.status.ready !== 'boolean'
    ) {
      throw new Error('Antigravity 返回的目标或状态无效');
    }
    const statusCheckedAt = new Date().toISOString();
    let mode: 'machine-v2' | 'bound-v1' = statusRes.status.mode ?? 'bound-v1';
    if (this.antigravityProbeGen.get(target.id) === gen) {
      const statusSummary: PeerAntigravitySummaryDto = {
        mode,
        ready: statusRes.status.ready,
        phase: statusRes.status.phase,
        ...(typeof statusRes.status.conversationCount === 'number'
          ? { conversationCount: statusRes.status.conversationCount }
          : {}),
        conversationId: statusRes.status.conversationId,
        checkedAt: statusCheckedAt,
      };
      this.verifiedAntigravityLive.set(target.id, statusSummary);
      const liveAfterStatus = this.unifiedLiveState.get(target.id);
      if (liveAfterStatus) liveAfterStatus.antigravity = statusSummary;
      this.options.onStateChanged?.();
    }
    let conversations: PeerAntigravityConversationsDto['conversations'] = [];
    let updatedAt: string | null = null;
    try {
      const listRes = await listPeerAntigravityConversations(reg, target.id, { limit });
      conversations = listRes.conversations;
      updatedAt = listRes.updatedAt;
      mode = listRes.mode;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // Legacy v1 Hosts do not implement /v1/antigravity/conversations (404); degrade gracefully!
      if (code !== 'ANTIGRAVITY_HTTP_404') throw error;
    }
    const checkedAt = new Date().toISOString();
    const conversationCount = conversations.length || statusRes.status.conversationCount || 0;
    if (this.antigravityProbeGen.get(target.id) === gen) {
      const peer = reg.resolvePeer(target.id);
      const summary: PeerAntigravitySummaryDto = {
        mode,
        ready: statusRes.status.ready,
        phase: statusRes.status.phase,
        conversationCount,
        conversationId: statusRes.status.conversationId,
        checkedAt,
      };
      reg.upsertPeer({
        ...peer,
        supportsAntigravity: true,
        antigravity: {
          mode,
          ...(statusRes.status.conversationId
            ? { conversationId: statusRes.status.conversationId }
            : {}),
          conversationCount,
          target: statusRes.status.target,
          ready: statusRes.status.ready,
          phase: statusRes.status.phase,
          checkedAt,
        },
      });
      this.verifiedAntigravityLive.set(target.id, summary);
      const liveAfter = this.unifiedLiveState.get(target.id);
      if (liveAfter) liveAfter.antigravity = summary;
      this.options.onStateChanged?.();
    }
    return {
      peerId: statusRes.peerId,
      hostId: statusRes.hostId,
      name: statusRes.name,
      endpointUsed: statusRes.endpointUsed,
      mode,
      ready: statusRes.status.ready,
      phase: statusRes.status.phase,
      updatedAt,
      conversationId: statusRes.status.conversationId,
      conversations,
    };
  }

  async sendPeerAntigravityMessage(
    input: PeerAntigravitySendInput,
  ): Promise<PeerAntigravitySendResultDto> {
    const reg = this.resolveUnifiedRegistry();
    const res = await sendPeerAntigravityMessage(reg, input.hostId, {
      action: input.action,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.asUser !== undefined ? { asUser: input.asUser } : {}),
      text: input.text,
      waitForCompletion: input.waitForCompletion ?? false,
    });
    const rec = res.receipt as {
      state?: string;
      completion?: {
        outcome: 'completed' | 'failed' | 'interrupted';
        reply: string;
        finishedAt: string;
      };
    };
    this.options.onStateChanged?.();
    return {
      operationId: res.operationId,
      hostId: res.hostId,
      action: res.action,
      conversationId: res.conversationId,
      endpointUsed: res.endpointUsed,
      reusedExisting: res.reusedExisting,
      state: rec.state ?? 'accepted',
      ...(rec.completion
        ? {
            outcome: rec.completion.outcome,
            reply: rec.completion.reply,
            finishedAt: rec.completion.finishedAt,
          }
        : {}),
    };
  }

  async closePeerConnection(peerId: string): Promise<PeerComputerDto> {
    this.reconcileStoredPeersFromUnified(peerId);
    const inStore = this.store.listPeers().some((p) => p.id === peerId);
    if (inStore) {
      const closed = this.peers.closePeerConnection(peerId);
      this.invalidateAntigravityLive(closed.id);
      this.unifiedLiveState.set(closed.id, {
        reachabilityStatus: 'reachable',
        connectionStatus: 'disconnected',
        lastErrorCode: 'USER_DISCONNECTED',
        checkedAt: new Date().toISOString(),
      });
      this.options.onStateChanged?.();
      return closed;
    }
    if (this.unifiedRegistry) {
      const allUnified = this.unifiedRegistry.listPeers();
      const exact = allUnified.find((p) => p.id === peerId);
      const byHost = exact ? [exact] : allUnified.filter((p) => p.target.hostId === peerId);
      const target = byHost.length === 1 ? byHost[0] : undefined;
      if (target) {
        this.invalidateAntigravityLive(target.id);
        this.unifiedLiveState.set(target.id, {
          reachabilityStatus: 'reachable',
          connectionStatus: 'disconnected',
          lastErrorCode: 'USER_DISCONNECTED',
          checkedAt: new Date().toISOString(),
        });
        this.options.onStateChanged?.();
        const snap = await this.getPeersSnapshot();
        const found = snap.peers.find((p) => p.id === target.id);
        if (found) return found;
      }
    }
    return this.peers.closePeerConnection(peerId);
  }

  async forgetPeer(peerId: string): Promise<{ removed: boolean }> {
    const allStored = this.store.listPeers();
    const exactStore = allStored.find((p) => p.id === peerId);
    const byHostStore = exactStore
      ? [exactStore]
      : allStored.filter((p) => p.target.hostId === peerId);
    const storeEntry = byHostStore.length === 1 ? byHostStore[0] : undefined;
    const res = this.peers.forgetPeer(storeEntry?.id ?? peerId);
    let removed = res.removed;
    if (storeEntry) {
      this.invalidateAntigravityLive(storeEntry.id);
      this.unifiedLiveState.delete(storeEntry.id);
      this.unifiedLiveState.delete(storeEntry.target.hostId);
      this.remoteScheduleProbeCache.delete(storeEntry.id);
      this.remoteScheduleProbeCache.delete(storeEntry.target.hostId);
    }
    if (this.unifiedRegistry) {
      const allUnified = this.unifiedRegistry.listPeers();
      const exactUnified = allUnified.find((p) => p.id === (storeEntry?.id ?? peerId));
      const byHostUnified = exactUnified
        ? [exactUnified]
        : allUnified.filter((p) => p.target.hostId === peerId);
      const target = byHostUnified.length === 1 ? byHostUnified[0] : undefined;
      if (target) {
        const removedUnified = this.unifiedRegistry.removePeer(target.id);
        this.invalidateAntigravityLive(target.id);
        this.unifiedLiveState.delete(target.id);
        this.unifiedLiveState.delete(target.target.hostId);
        this.remoteScheduleProbeCache.delete(target.id);
        this.remoteScheduleProbeCache.delete(target.target.hostId);
        if (removedUnified) removed = true;
      }
    }
    if (removed) {
      this.options.onStateChanged?.();
    }
    return { removed };
  }

  async setPeerAlias(peerId: string, alias: string): Promise<PeerComputerDto> {
    this.reconcileStoredPeersFromUnified(peerId);
    const inStore = this.store.listPeers().some((p) => p.id === peerId);
    if (inStore) {
      return this.peers.setPeerAlias(peerId, alias);
    }
    if (this.unifiedRegistry) {
      const allUnified = this.unifiedRegistry.listPeers();
      const exact = allUnified.find((p) => p.id === peerId);
      const byHost = exact ? [exact] : allUnified.filter((p) => p.target.hostId === peerId);
      const target = byHost.length === 1 ? byHost[0] : undefined;
      if (target) {
        const trimmed = alias.trim().slice(0, 64);
        const updatedPeer = { ...target };
        if (trimmed) updatedPeer.alias = trimmed;
        else delete updatedPeer.alias;
        this.unifiedRegistry.upsertPeer(updatedPeer);
        this.options.onStateChanged?.();
        const snap = await this.getPeersSnapshot();
        const found = snap.peers.find((p) => p.id === target.id);
        if (found) return found;
      }
    }
    return this.peers.setPeerAlias(peerId, alias);
  }

  private async resolveLocalAdminTarget(
    options: boolean | { force?: boolean; waitForSync?: boolean } = false,
  ): Promise<{
    client: HostLocalAdminClient;
    target: HostLocalAdminMachineTarget;
    capabilities: readonly string[];
  }> {
    const forceInitial = typeof options === 'boolean' ? options : Boolean(options.force);
    const waitForSync = typeof options === 'boolean' ? false : Boolean(options.waitForSync);
    const retryTimeoutMs = this.options.localPostSyncRetryTimeoutMs ?? 8_000;
    const syncWaitTimeoutMs = this.options.localPostSyncRetryTimeoutMs ?? 12_000;
    const retryDelayMs = this.options.localPostSyncRetryDelayMs ?? 350;

    let force = forceInitial;
    if (waitForSync && this.programSync) {
      await this.awaitProgramSyncBounded(syncWaitTimeoutMs);
      force = true;
    }

    let deadline = Date.now() + retryTimeoutMs;
    while (true) {
      try {
        const snap = await this.inspectRawAsync(force);
        if (!snap.localAdminEndpoint) {
          throw new LegacyHostAdminUnavailableError();
        }
        const client = new HostLocalAdminClient(snap.localAdminEndpoint, 5_000);
        const health = await this.probeLocalAdminHealth(snap.localAdminEndpoint, 5_000, force);
        if (
          (snap.hostId && snap.hostId !== health.hostId) ||
          health.hostId !== health.target.hostId
        ) {
          throw new Error('HOST_ID_UNCONFIRMED');
        }
        return { client, target: health.target, capabilities: health.capabilities };
      } catch (err) {
        if (
          !waitForSync ||
          !this.isTransientLocalAdminError(err) ||
          !this.isWithinLocalPostSyncWindow()
        ) {
          throw err;
        }
        if (this.programSync) {
          if (Date.now() >= deadline) throw err;
          const settled = await this.awaitProgramSyncBounded(Math.max(50, deadline - Date.now()));
          if (!settled) throw err;
          deadline = Date.now() + retryTimeoutMs;
          force = true;
          continue;
        }
        if (Date.now() >= deadline) {
          throw err;
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelayMs));
        force = true;
      }
    }
  }

  async listInboundBindings(): Promise<InboundBindingsSnapshotDto> {
    const aliases = this.store.getInboundAliases();
    const cached = this.store.getLastInboundSnapshot();
    const attachAliases = (list: readonly InboundBindingViewDto[]): InboundBindingViewDto[] =>
      list.map((b) => ({
        ...b,
        ...(aliases[b.publicKeySha256] ? { alias: aliases[b.publicKeySha256] } : {}),
      }));

    try {
      const { client, target } = await this.resolveLocalAdminTarget();
      const res = await client.listBindings(target);
      const view = attachAliases(res.bindings);
      this.store.saveLastInboundSnapshot({
        checkedAt: res.checkedAt,
        bindings: view,
      });
      return {
        supported: true,
        stale: false,
        checkedAt: res.checkedAt,
        bindings: view,
      };
    } catch (error) {
      if (error instanceof LegacyHostAdminUnavailableError) {
        if (this.programSync) {
          return {
            supported: true,
            stale: true,
            checkedAt: cached.checkedAt,
            bindings: attachAliases(cached.bindings),
          };
        }
        const notice = '此 Host 版本不提供本机授权列表';
        return {
          supported: false,
          stale: true,
          legacyNotice: notice,
          checkedAt: cached.checkedAt,
          bindings: attachAliases(cached.bindings),
        };
      }
      return {
        supported: true,
        stale: true,
        checkedAt: cached.checkedAt,
        bindings: attachAliases(cached.bindings),
        error: error instanceof Error ? error.message : '无法读取本机授权列表',
      };
    }
  }

  async revokeInboundBinding(input: {
    publicKeySha256: string;
    clientOperationId: string;
  }): Promise<{ receipt: HostLocalAdminRevokeReceipt; snapshot: InboundBindingsSnapshotDto }> {
    const { client, target } = await this.resolveLocalAdminTarget();
    const receipt = await client.revokeBinding(
      target,
      input.publicKeySha256,
      input.clientOperationId,
    );
    // Re-read authoritative binding state right after durable receipt (§5.2)
    await client.getBinding(target, input.publicKeySha256);
    const snapshot = await this.listInboundBindings();
    this.store.addDiagnostic({
      scope: 'inbound-auth',
      stage: 'revoke',
      level: 'info',
      targetHostId: target.hostId,
      operationId: input.clientOperationId,
      message: `已撤销入站设备绑定（公钥摘要 ${input.publicKeySha256.slice(0, 12)}）`,
    });
    this.options.onStateChanged?.();
    return { receipt, snapshot };
  }

  async getInboundRevokeReceipt(
    clientOperationId: string,
  ): Promise<HostLocalAdminRevokeReceipt | HostLocalAdminUnknownReceipt> {
    const { client, target } = await this.resolveLocalAdminTarget();
    return await client.getRevokeReceipt(target, clientOperationId);
  }

  async setInboundBindingAlias(
    publicKeySha256: string,
    alias: string,
  ): Promise<InboundBindingsSnapshotDto> {
    this.store.setInboundAlias(publicKeySha256, alias);
    this.options.onStateChanged?.();
    return await this.listInboundBindings();
  }

  async updateInboundBindingExpiry(input: {
    publicKeySha256: string;
    expiresAt: string;
  }): Promise<{ binding: HostLocalAdminBindingSummary; snapshot: InboundBindingsSnapshotDto }> {
    const { client, target } = await this.resolveLocalAdminTarget();
    const binding = await client.updateBindingExpiry(
      target,
      input.publicKeySha256,
      input.expiresAt,
    );
    const snapshot = await this.listInboundBindings();
    this.store.addDiagnostic({
      scope: 'inbound-auth',
      stage: 'extend-binding',
      level: 'info',
      targetHostId: target.hostId,
      message: `已延长入站设备 ${input.publicKeySha256.slice(0, 12)} 的临时授权至 ${input.expiresAt}`,
    });
    this.options.onStateChanged?.();
    return { binding, snapshot };
  }

  async retryHostSync(): Promise<void> {
    const snap = await this.inspectRawAsync(true);
    if (!this.options.managedRuntimeSource || !snap.installed)
      throw new Error('请前往「本机服务」检查 Host 安装。');
    await this.synchronizeProgram({ action: 'sync' });
  }

  async copyAccessGrant(grantId: string, copy: (value: string) => void): Promise<void> {
    const { client, target, capabilities } = await this.resolveLocalAdminTarget(true);
    if (!capabilities.includes('access-grants:v1'))
      throw new Error('本机 Host 暂不可用，请先刷新。');
    const { grants } = await client.listGrants(target);
    const grant = grants.find((g) => g.grantId === grantId);
    if (!grant) throw new Error('授权码不存在，请刷新列表。');
    const reason = grantCopyBlock(grant);
    if (reason) throw new Error('授权码' + reason + '，无法复制。');
    this.store.copyGrantCode(grantStorageKey(target, grant), grant.codePrefix, copy);
  }

  async listAccessGrants(): Promise<AccessGrantsSnapshotDto> {
    const syncNotice = this.programProgress ?? this.programWarning;
    const syncInfo = {
      ...(syncNotice ? { syncNotice } : {}),
      canRetrySync: Boolean(this.options.managedRuntimeSource && !this.programSync),
    };
    try {
      const { client, target, capabilities } = await this.resolveLocalAdminTarget();
      if (!capabilities.includes('access-grants:v1')) {
        return {
          ...syncInfo,
          supported: false,
          reciprocalSupported: false,
          stale: false,
          legacyNotice:
            '当前运行的本机 Host 版本尚未升级至支持临时/永久授权码，请重启或更新本机 Host 服务。',
          checkedAt: new Date().toISOString(),
          grants: [],
        };
      }
      const reciprocalSupported = capabilities.includes('private-connections:reciprocal:v1');
      const res = await client.listGrants(target);
      this.store.forgetGrantCodes(
        res.grants.filter((g) => g.revoked).map((g) => grantStorageKey(target, g)),
      );
      return {
        ...syncInfo,
        supported: true,
        reciprocalSupported,
        stale: false,
        checkedAt: res.checkedAt,
        grants: res.grants.map((g) => ({
          ...g,
          // The renderer uses the public grant ID. Keep even partial code material out of lists.
          codePrefix: '',
          codeSaved: this.store.hasGrantCode(grantStorageKey(target, g)),
        })),
      };
    } catch (error) {
      if (error instanceof LegacyHostAdminUnavailableError) {
        if (this.programSync) {
          return {
            ...syncInfo,
            supported: true,
            reciprocalSupported: false,
            stale: true,
            checkedAt: null,
            grants: [],
          };
        }
        return {
          ...syncInfo,
          supported: false,
          reciprocalSupported: false,
          stale: true,
          legacyNotice: '本机 Host 服务未监听或版本过旧，启动监听后可生成与管理授权码。',
          checkedAt: null,
          grants: [],
        };
      }
      return {
        ...syncInfo,
        supported: true,
        reciprocalSupported: false,
        stale: true,
        checkedAt: null,
        grants: [],
        error: error instanceof Error ? error.message : '无法读取本机授权码列表',
      };
    }
  }

  async createAccessGrant(
    input: CreateAccessGrantInputDto,
  ): Promise<{ created: HostAccessGrantCreatedDto; snapshot: AccessGrantsSnapshotDto }> {
    const { client, target, capabilities } = await this.resolveLocalAdminTarget(true);
    if (!capabilities.includes('access-grants:v1')) {
      throw new Error('当前运行的本机 Host 版本不支持生成授权码，请重启或更新本机 Host 服务');
    }
    const reciprocalSupported = capabilities.includes('private-connections:reciprocal:v1');
    if (!reciprocalSupported && input.direction === 'bidirectional') {
      throw new Error('当前运行的本机 Host 版本尚不支持双向授权码，请先重启或更新本机 Host 服务');
    }
    const { direction, ...baseInput } = input;
    const created = await client.createGrant(target, {
      ...baseInput,
      ...(reciprocalSupported && direction !== undefined ? { direction } : {}),
    });
    const codeSaved = this.store.saveGrantCode(
      grantStorageKey(target, created.grant),
      created.code,
    );
    const snapshot = await this.listAccessGrants();
    this.store.addDiagnostic({
      scope: 'access-grants',
      stage: 'create',
      level: 'info',
      targetHostId: target.hostId,
      message: `已生成${created.grant.direction === 'bidirectional' ? '双向' : '单向'}${created.grant.grantType === 'temporary' ? '临时' : '永久'}授权码（范围：${created.grant.allowedAgents.join('+')}）`,
    });
    this.options.onStateChanged?.();
    return { created: { ...created, codeSaved }, snapshot };
  }

  async updateAccessGrantExpiry(input: {
    grantId: string;
    accessExpiresAt: string;
  }): Promise<{ grant: HostAccessGrantSummary; snapshot: AccessGrantsSnapshotDto }> {
    const { client, target } = await this.resolveLocalAdminTarget();
    const grant = await client.updateGrantExpiry(target, input.grantId, input.accessExpiresAt);
    const snapshot = await this.listAccessGrants();
    this.store.addDiagnostic({
      scope: 'access-grants',
      stage: 'extend',
      level: 'info',
      targetHostId: target.hostId,
      message: `已延长授权码到期时间至 ${grant.accessExpiresAt ?? '永久'}`,
    });
    this.options.onStateChanged?.();
    return { grant, snapshot };
  }

  async revokeAccessGrant(
    grantId: string,
  ): Promise<{ grant: HostAccessGrantSummary; snapshot: AccessGrantsSnapshotDto }> {
    const { client, target } = await this.resolveLocalAdminTarget();
    const grant = await client.revokeGrant(target, grantId);
    this.store.forgetGrantCodes([grantStorageKey(target, grant)]);
    const snapshot = await this.listAccessGrants();
    this.store.addDiagnostic({
      scope: 'access-grants',
      stage: 'revoke',
      level: 'info',
      targetHostId: target.hostId,
      message: `已停用授权码并同步撤销其已绑定设备`,
    });
    this.options.onStateChanged?.();
    return { grant, snapshot };
  }

  async pruneAccessGrants(): Promise<{ removedCount: number; snapshot: AccessGrantsSnapshotDto }> {
    const { client, target } = await this.resolveLocalAdminTarget();
    const before = (await client.listGrants(target).catch(() => ({ grants: [] }))).grants;
    const { removedCount } = await client.pruneGrants(target);
    const snapshot = await this.listAccessGrants();
    this.options.onStateChanged?.();
    if (!snapshot.stale && snapshot.supported) {
      const retained = new Set(snapshot.grants.map((g) => g.grantId));
      this.store.forgetGrantCodes(
        before.filter((g) => !retained.has(g.grantId)).map((g) => grantStorageKey(target, g)),
      );
    }
    return { removedCount, snapshot };
  }

  async getDiagnostics(): Promise<readonly DiagnosticEntryDto[]> {
    return this.store.getDiagnostics();
  }

  async exportDiagnostics(): Promise<{
    exported: boolean;
    count: number;
    redacted: true;
    filename: string;
  }> {
    const result = this.store.exportRedactedDiagnostics();
    return { exported: true, count: result.count, redacted: true, filename: result.filename };
  }

  async getDownloadsSnapshot(): Promise<DownloadsSnapshotDto> {
    const policy = this.store.getManifestPolicy();
    const currentPlatform = process.platform;
    const currentArch = process.arch;
    const rawSnap = await this.inspectRawAsync();
    const installedHostVersion = readInstalledHostVersion(rawSnap.programPath);
    const hostBundleStatus = {
      installed: existsSync(join(this.hostStateDir, 'runtime.json')),
      currentVersion: installedHostVersion ?? '版本待核对',
      rollbackAvailable: existsSync(join(this.hostStateDir, 'upgrade-transaction-v1.json')),
      rollbackNote: '受控回退仅恢复事务内程序指针与静态配置，永不覆盖设备撤销记录与业务回执',
    };

    let signedManifest = this.options.signedReleaseManifest;
    const trustAnchors = this.resolveTrustAnchors();
    if (
      !signedManifest &&
      this.allowTestOverrides &&
      process.env.HOST_DESKTOP_RELEASE_MANIFEST_FILE &&
      existsSync(process.env.HOST_DESKTOP_RELEASE_MANIFEST_FILE)
    ) {
      try {
        signedManifest = JSON.parse(
          readFileSync(process.env.HOST_DESKTOP_RELEASE_MANIFEST_FILE, 'utf8'),
        ) as SignedHostReleaseManifest;
      } catch {
        /* Handled below as unverified manifest. */
      }
    }

    const buildVerifiedSnapshot = (
      verified: NonNullable<ReturnType<HostDesktopUpdater['getVerifiedManifest']>>['payload'],
      keyId: string,
      verifiedAt: string,
    ): DownloadsSnapshotDto => {
      const releasePageUrl = buildTrustedReleasePageUrl(verified.tag);
      this.allowedTrustedUrls.clear();
      this.allowedTrustedUrls.add(releasePageUrl);
      const visibleAssets = verified.assets
        .filter((asset) => asset.kind !== 'darwin-zip')
        .map((asset) => {
          this.allowedTrustedUrls.add(asset.url);
          return {
            ...asset,
            kind: asset.kind === 'darwin-zip' ? 'dmg' : asset.kind,
            label:
              asset.kind === 'dmg'
                ? asset.signatureIdentity
                  ? 'macOS (Apple Silicon) 签名公证 DMG'
                  : 'macOS (Apple Silicon) DMG（本地验证候选）'
                : asset.kind === 'setup-exe'
                  ? asset.signatureIdentity
                    ? 'Windows (x64) 用户级签名 Setup.exe'
                    : 'Windows (x64) Setup.exe（本地验证候选）'
                  : 'Agent Hub Host 冻结接入包 (ZIP)',
            verified: true,
            currentPlatformMatch: asset.platform === currentPlatform && asset.arch === currentArch,
          };
        });
      return {
        appVersion: this.appVersion,
        channel: verified.channel,
        manifestVerified: true,
        manifestTag: verified.tag,
        manifestSequence: verified.sequence,
        manifestKeyId: keyId,
        publishedAt: verified.publishedAt,
        expiresAt: verified.expiresAt,
        lastVerifiedAt: verifiedAt,
        releasePageUrl,
        releaseNotes: verified.releaseNotes,
        assets: visibleAssets,
        hostBundleStatus,
      };
    };

    if (
      this.store.isSequencePersistenceUncertain() &&
      !this.store.confirmPersistedSequenceFloor()
    ) {
      this.allowedTrustedUrls.clear();
      return {
        appVersion: this.appVersion,
        channel: policy.channel,
        manifestVerified: false,
        manifestTag: '策略待确认',
        manifestSequence: policy.minAcceptedSequence,
        manifestKeyId: '—',
        publishedAt: '',
        expiresAt: '',
        releaseNotes:
          '防重放序号落盘状态尚未确认，已暂停展示与放行下载链接，请排查本机配置目录写入权限后重试。',
        assets: [],
        hostBundleStatus,
        verificationError: '防重放序号落盘状态待确认，已暂停放行下载源。',
      };
    }

    const verifiedFromUpdater = this.updater.getVerifiedManifest();
    if (verifiedFromUpdater) {
      return buildVerifiedSnapshot(
        verifiedFromUpdater.payload,
        verifiedFromUpdater.keyId,
        verifiedFromUpdater.verifiedAt,
      );
    }

    if (!signedManifest || trustAnchors.length === 0) {
      this.allowedTrustedUrls.clear();
      return {
        appVersion: this.appVersion,
        channel: policy.channel,
        manifestVerified: false,
        manifestTag: '未加载签名清单',
        manifestSequence: policy.minAcceptedSequence,
        manifestKeyId: '—',
        publishedAt: '',
        expiresAt: '',
        releaseNotes:
          '当前尚未加载经信任锚公钥验签的有效发布清单。为防止篡改与降档重放，未验签前不展示下载链接。',
        assets: [],
        hostBundleStatus,
        verificationError:
          trustAnchors.length === 0
            ? '当前预发布构建尚未内置正式发布信任锚公钥，暂不展示未验证下载资产。'
            : '尚未加载已签名发布清单，暂不展示未验证的下载资产。',
      };
    }

    try {
      const verified = verifySignedReleaseManifest(signedManifest, {
        trustAnchors,
        expectedChannel: policy.channel,
        minAcceptedSequence: policy.minAcceptedSequence,
        minSecurityVersion: this.getEffectiveMinSecurityVersion(),
      });
      this.store.updateMinAcceptedSequence(verified.sequence, verified.minSecurityVersion);
      return buildVerifiedSnapshot(verified, signedManifest.keyId, new Date().toISOString());
    } catch (error) {
      this.allowedTrustedUrls.clear();
      return {
        appVersion: this.appVersion,
        channel: policy.channel,
        manifestVerified: false,
        manifestTag: '验签失败',
        manifestSequence: policy.minAcceptedSequence,
        manifestKeyId: signedManifest.keyId,
        publishedAt: '',
        expiresAt: '',
        releaseNotes: '发布清单校验未通过，已拒绝加载未经验证的下载源。',
        assets: [],
        hostBundleStatus,
        verificationError: error instanceof Error ? error.message : '清单验签失败',
      };
    }
  }

  async openTrustedReleaseUrl(url: string): Promise<{ opened: boolean }> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('拒绝打开格式无效的发布链接');
    }
    if (parsed.protocol !== 'https:' || !this.allowedReleaseHostnames.has(parsed.hostname)) {
      throw new Error(`拒绝打开非受信发布链接：${parsed.hostname}`);
    }
    // Always re-evaluate against the currently valid, non-expired verified manifest (fail-closed if empty!)
    await this.getDownloadsSnapshot();
    const normalized = parsed.toString();
    if (this.allowedTrustedUrls.size === 0 || !this.allowedTrustedUrls.has(normalized)) {
      throw new Error('拒绝打开不在当前已验签发布清单范围内的链接');
    }
    if (this.options.openExternalUrl) {
      await this.options.openExternalUrl(normalized);
    }
    return { opened: true };
  }

  async openEasyWorkEntry(): Promise<{ opened: boolean; message: string }> {
    if (this.options.openEasyWorkApp) {
      return await this.options.openEasyWorkApp();
    }
    return {
      opened: false,
      message: '请直接打开 EasyWork 原桌面端，在其内置 Host 配对与设备授权面板中管理授权。',
    };
  }

  async openAntigravityApp(): Promise<{ opened: boolean; message: string }> {
    if (this.options.openAntigravityApp) {
      return await this.options.openAntigravityApp();
    }
    return {
      opened: false,
      message: '请手动打开 Antigravity 桌面客户端并粘贴已复制的配置提示词。',
    };
  }

  async openLocalNetworkSettings(): Promise<{ opened: boolean; message: string }> {
    if (this.options.openLocalNetworkSettings) {
      return await this.options.openLocalNetworkSettings();
    }
    return {
      opened: false,
      message: '请在「系统设置 → 隐私与安全性 → 本地网络」中允许 Agent Hub Host Manager。',
    };
  }

  async resolveAgentInstaller(agentId: InstallableAgentId): Promise<AgentInstallStateDto> {
    return await this.agentInstaller.resolveInstaller(agentId);
  }

  async getAgentInstallStates(): Promise<Record<InstallableAgentId, AgentInstallStateDto>> {
    return this.agentInstaller.getAllStates();
  }

  async startAgentInstall(agentId: InstallableAgentId): Promise<AgentInstallStateDto> {
    return await this.agentInstaller.startInstall(agentId);
  }

  async cancelAgentInstall(agentId: InstallableAgentId): Promise<AgentInstallStateDto> {
    return this.agentInstaller.cancelInstall(agentId);
  }

  async openAgentInstallerFile(agentId: InstallableAgentId): Promise<{ opened: boolean }> {
    return await this.agentInstaller.openDownloadedFile(agentId);
  }

  async openAgentOfficialPage(agentId: InstallableAgentId): Promise<{ opened: boolean }> {
    return await this.agentInstaller.openOfficialPage(agentId);
  }

  async openInstalledAgentApp(
    agentId: InstallableAgentId,
  ): Promise<{ opened: boolean; message?: string }> {
    if (this.options.openInstalledAgentApp) {
      return await this.options.openInstalledAgentApp(agentId);
    }
    if (agentId === 'easywork') return await this.openEasyWorkEntry();
    if (agentId === 'antigravity') return await this.openAntigravityApp();
    return { opened: false, message: '未在本机找到 Codex / ChatGPT 客户端' };
  }

  private resolveCompanionInstallOptions() {
    const devCompanionDir = resolve(import.meta.dirname, '../companion');
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
    const candidateSourceDirs = [
      ...(resourcesPath ? [join(resourcesPath, 'companion')] : []),
      devCompanionDir,
    ];
    const resolvedHomeDir = this.options.companionHomeDir ?? this.homeDir;
    return {
      ...(this.options.companionSourceDir ? { sourceDir: this.options.companionSourceDir } : {}),
      candidateSourceDirs,
      ...(resolvedHomeDir ? { homeDir: resolvedHomeDir } : {}),
    };
  }

  async getCompanionStatus(): Promise<CompanionStatusDto> {
    return inspectCompanionStatus(this.resolveCompanionInstallOptions());
  }

  async installCompanion(): Promise<CompanionInstallResultDto> {
    if (this.companionInstallInFlight) {
      return await this.companionInstallInFlight;
    }
    const task = (async () => {
      const result = installCompanionAssets(this.resolveCompanionInstallOptions());
      if (!result.status.needsSync) {
        this.lastCompanionConflictSummary = null;
      }
      this.store.addDiagnostic({
        level: result.status.needsSync ? 'warn' : 'info',
        scope: 'companion',
        stage: 'install',
        message: result.status.needsSync
          ? result.status.summary
          : `已同步 Agent 协作 CLI 与 SKILL（v${result.status.bundledVersion ?? 'unknown'}，CLI=${result.changedCli ? '已更新' : '已最新'}，SKILL=${result.updatedSkills.length > 0 ? result.updatedSkills.join(',') : '已最新'}）`,
      });
      this.options.onStateChanged?.();
      return result;
    })().finally(() => {
      if (this.companionInstallInFlight === task) {
        this.companionInstallInFlight = null;
      }
    });
    this.companionInstallInFlight = task;
    return await task;
  }

  async syncCompanionIfNeeded(): Promise<CompanionInstallResultDto | null> {
    if (this.companionInstallInFlight) {
      return await this.companionInstallInFlight;
    }
    const status = await this.getCompanionStatus();
    if (!status.sourceAvailable || !status.needsSync) {
      if (!status.needsSync) {
        this.lastCompanionConflictSummary = null;
      }
      return null;
    }
    if (status.canAutoSync === false) {
      if (this.lastCompanionConflictSummary !== status.summary) {
        this.lastCompanionConflictSummary = status.summary;
        this.store.addDiagnostic({
          level: 'warn',
          scope: 'companion',
          stage: 'auto-sync',
          message: status.summary,
        });
      }
      return null;
    }
    return await this.installCompanion();
  }

  async getAgentSetupGuide(agentId: InstallableAgentId): Promise<AgentSetupGuideDto> {
    const snap = await this.inspectInstallation(true);
    const companion = await this.getCompanionStatus();

    if (agentId === 'codex') {
      const installed = Boolean(snap.readiness.codexDesktop.ready);
      const hostRunning = Boolean(snap.installed && snap.running);
      const codexSkill = companion.skills.find((s) => s.id === 'codex');
      const companionReady = Boolean(
        !companion.needsSync && companion.cli.upToDate && (codexSkill ? codexSkill.upToDate : true),
      );
      const configured = hostRunning && companionReady;
      const ready = installed && configured;
      const stage = !installed ? 'not_installed' : ready ? 'ready' : 'needs_config';
      const checks: AgentSetupCheckDto[] = [
        {
          label: 'Codex 桌面客户端 / CLI',
          ok: installed,
          detail: installed
            ? snap.readiness.codexDesktop.detail
            : '未检测到 Codex 安装，请先完成下载安装',
        },
        {
          label: '本机 Host 服务',
          ok: hostRunning,
          detail: hostRunning
            ? `监听中（127.0.0.1:${snap.httpPort}${snap.discoveryPort ? ` · LAN HTTPS ${snap.discoveryPort}` : ''}）`
            : snap.installed
              ? '本机 Host 已安装但尚未启动监听'
              : '尚未安装本机 Host 服务',
          ...(!hostRunning ? { action: 'install_host' as const } : {}),
        },
        {
          label: 'agent-hub CLI 与 Codex 配套 SKILL',
          ok: companionReady,
          detail: companionReady
            ? `已同步（v${companion.bundledVersion ?? 'latest'}）`
            : companion.summary || 'CLI 或 Codex 配套 SKILL 待同步',
          ...(!companionReady && companion.sourceAvailable
            ? { action: 'sync_companion' as const }
            : {}),
        },
      ];
      const agentPrompt = [
        '请帮我核验并完成本机 Codex 与 Agent Hub Host 的桌面接入与跨机协作配置：',
        '1. 运行 `agent-hub version` 与 `agent-hub peers`（如未加入 PATH，优先使用 `~/.local/bin/agent-hub`），确认统一 CLI 与 `~/.codex/skills/agent-hub/SKILL.md` 配套技能均已就绪。',
        '2. 在桌面管理器「本机服务」中核对监听状态与 Codex 就绪度，未启动时指导我启动监听。管理本机服务无需配对。',
        '3. 如已授权目标电脑，使用 `agent-hub probe --peer <准确目标>` 核验 desktop:creations、desktop:creations:projectless 与 desktop:open 等能力。仅汇报实际核验的结果。',
      ].join('\n');
      const summary = !installed
        ? '未检测到本机 Codex：先一键下载安装，安装完成后再复制配置提示词给 Codex 完成接入核验。'
        : ready
          ? 'Codex、本机 Host 与协作 CLI/SKILL 均已就绪；如需复验能力或引导跨机配置，仍可一键复制提示词发送给 Codex。'
          : '已检测到 Codex：一键复制下方配置提示词并粘贴发送给 Codex，即可自动完成接入核验与跨机协作配置。';
      return {
        agentId: 'codex',
        displayName: 'Codex',
        installed,
        configured,
        ready,
        stage,
        statusLabel: !installed ? '未安装' : ready ? '已就绪' : '待配置',
        summary,
        targetAppName: 'Codex',
        promptTitle: '复制给 Codex 的一键配置提示词',
        agentPrompt,
        steps: [
          '如尚未安装 Codex，先点击「下载安装」完成桌面客户端安装。',
          '点击下方「复制提示词并打开 Codex」，将提示词粘贴发送给 Codex。',
          '等待 Codex 自动核验本机 Host、CLI 与 SKILL 能力后，点击「刷新检测」确认状态变为已就绪。',
        ],
        checks,
      };
    }

    if (agentId === 'antigravity') {
      const localAppData = process.env.LOCALAPPDATA ?? '';
      const installed =
        Boolean(snap.readiness.antigravity.installed || snap.readiness.antigravity.sidecarReady) ||
        (process.platform === 'darwin'
          ? existsSync('/Applications/Antigravity.app') ||
            existsSync(join(homedir(), 'Applications/Antigravity.app')) ||
            existsSync(join(homedir(), '.gemini/antigravity/bin/agentapi'))
          : Boolean(
              (localAppData &&
                (existsSync(join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe')) ||
                  existsSync(join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe')))) ||
              existsSync(join(homedir(), '.gemini/antigravity/bin/agentapi.bat')),
            ));
      const agySkill = companion.skills.find((s) => s.id === 'antigravity');
      const skillReady = Boolean(
        !companion.needsSync && companion.cli.upToDate && (agySkill ? agySkill.upToDate : true),
      );
      const configured = Boolean(snap.readiness.antigravity.configured);
      const sidecarReady = Boolean(snap.readiness.antigravity.sidecarReady);
      const ready = installed && sidecarReady;
      const stage = !installed ? 'not_installed' : ready ? 'ready' : 'needs_config';
      const checks: AgentSetupCheckDto[] = [
        {
          label: 'Antigravity 桌面客户端',
          ok: installed,
          detail: installed
            ? '已检测到本机 Antigravity 安装'
            : '未检测到 Antigravity 客户端，请先下载安装',
        },
        {
          label: '整机 v2 绑定与 Sidecar 服务',
          ok: sidecarReady,
          detail: sidecarReady
            ? 'Sidecar 正在运行（整机免建会话 v2 模式已就绪）'
            : configured
              ? '已写入绑定文件，等待 Antigravity 启动并运行 Sidecar'
              : '尚未完成 Antigravity v2 绑定与 Sidecar 注册',
        },
        {
          label: 'agent-hub CLI 与 Antigravity SKILL',
          ok: skillReady,
          detail: skillReady
            ? `已同步（v${companion.bundledVersion ?? 'latest'}）`
            : companion.summary || 'CLI 或 Antigravity 配套 SKILL 待同步',
          ...(!skillReady && companion.sourceAvailable
            ? { action: 'sync_companion' as const }
            : {}),
        },
      ];
      const agentPrompt = [
        '请帮我自动完成本机 Antigravity v2（整机免建会话模式）与 Agent Hub Host 的桌面接入配置：',
        '1. 创建本机用户私有绑定文件（0600 权限，无需预先创建 UUID 会话、无需配置工作区 Hook），内容为：{"mode":"machine-v2","directory":"<本机私有spool目录绝对路径>"}。',
        '2. 在 Antigravity Sidecar 目录（~/.gemini/config/sidecars/agent-hub-machine-v2/sidecar.json）注册 Sidecar，使用本机 Node 执行当前已部署版本的 apps/host-agent/dist/antigravity/sidecar-entry.js 并传入该绑定文件，确认 heartbeat.json 与 conversations.json 正常刷新。',
        '3. 将 HOST_ANTIGRAVITY_BINDING_FILE 写入本机 Host 服务配置并重启 Host 服务，核验 GET /v1/antigravity 返回 mode: "machine-v2"、ready: true 且 GET /v1/antigravity/conversations 可正常列出本机会话；同时确认 `~/.gemini/antigravity/skills/agent-hub` 技能与 `agent-hub` CLI 可用。',
      ].join('\n');
      const summary = !installed
        ? '未检测到本机 Antigravity 客户端：先一键下载安装，安装后再复制配置提示词交由 Agent 自动完成接入。'
        : sidecarReady
          ? 'Antigravity Sidecar 正在运行，已准备好通过本机 Host 联动桌面与手机端。'
          : '已检测到 Antigravity 客户端：一键复制下方配置提示词并打开 Antigravity（或粘贴给 Codex），即可自动完成全部接入配置。';
      return {
        agentId: 'antigravity',
        displayName: 'Antigravity',
        installed,
        configured,
        ready,
        stage,
        statusLabel: !installed ? '未安装' : sidecarReady ? '运行中' : '待配置',
        summary,
        targetAppName: 'Antigravity',
        promptTitle: '复制给 Antigravity / Codex 的一键配置提示词',
        agentPrompt,
        steps: [
          '如尚未安装 Antigravity，先点击「下载安装」完成客户端安装。',
          '点击下方「复制提示词并打开 Antigravity」（也可复制后发送给 Codex），由 Agent 自动注册 v2 Sidecar 并接入本机 Host。',
          '配置完成后点击「刷新检测」，确认状态变为「运行中」。',
        ],
        checks,
      };
    }

    // easywork
    const easyWorkLanListening = Boolean(snap.readiness.easyWork.lanListening);
    const easyWorkEndpoint = snap.readiness.easyWork.endpoint ?? null;
    const installed = Boolean(snap.readiness.easyWork.detected || easyWorkLanListening);
    const localEasyWork = await this.probeLocalEasyWorkListening();
    const easyWorkPeers = this.store
      .listPeers()
      .filter(
        (p) =>
          p.agentId === 'easywork' &&
          p.id === localEasyWork.peerId &&
          p.fingerprint === localEasyWork.fingerprint,
      );
    const easyWorkPaired = easyWorkPeers.some((p) => p.authorizationStatus === 'authorized');
    const easyWorkConnected = easyWorkPeers.some(
      (p) => p.authorizationStatus === 'authorized' && p.connectionStatus === 'connected',
    );
    const configured = installed && (easyWorkLanListening || easyWorkPaired);
    const ready = installed && (easyWorkLanListening || easyWorkConnected);
    const stage = !installed ? 'not_installed' : ready ? 'ready' : 'needs_config';
    const checks: AgentSetupCheckDto[] = [
      {
        label: 'EasyWork 桌面客户端',
        ok: installed,
        detail: installed
          ? snap.readiness.easyWork.detail
          : '未检测到本机 EasyWork 安装，请先下载安装',
      },
      {
        label: 'EasyWork 局域网直连服务（:4319）',
        ok: easyWorkLanListening || easyWorkConnected,
        detail: easyWorkConnected
          ? easyWorkEndpoint
            ? `已开启局域网直连并完成配对在线（${easyWorkEndpoint}）`
            : '已配对并实时在线，可在总览与手机端直接使用'
          : easyWorkLanListening
            ? easyWorkEndpoint
              ? `本机局域网直连已开启并监听中（${easyWorkEndpoint}），可直接在手机端或局域网发现中接入`
              : '本机局域网直连已开启并监听中（端口 4319），可直接在手机端或局域网发现中接入'
            : easyWorkPaired
              ? '已完成配对，等待 EasyWork 开启局域网直连并保持运行'
              : '请打开 EasyWork 开启局域网直连服务，随后点击「刷新检测」或在总览扫描局域网',
      },
    ];
    const agentPrompt = [
      '请帮我核验并完成本机 EasyWork 与 Agent Hub 的桌面接入配置：',
      '1. 确认本机 EasyWork 客户端已安装并正常运行，且在 EasyWork 设置中已开启局域网服务 / 远程连接入口。',
      '2. 检查本机局域网广播（Bonjour / mDNS）与本地网络权限，在总览的本机卡片核对 EasyWork 直连状态。',
      '3. 如需独立授权，扫描局域网后在「授权管理 → 本机连接」打开 EasyWork 连接详情，核对指纹后配对。若要求六位码，请在 EasyWork「设置 → 远程控制 → 局域网与 VPN 直连」获取。',
    ].join('\n');
    const summary = !installed
      ? '未检测到本机 EasyWork，安装后可按引导开启局域网直连。'
      : easyWorkConnected
        ? 'EasyWork 已安装并在线接入，可直接快速打开或通过手机端访问。'
        : easyWorkLanListening
          ? `本机 EasyWork 局域网直连已开启${easyWorkEndpoint ? `（${easyWorkEndpoint}）` : ''}，可直接在手机端扫码/局域网发现或快速打开 EasyWork。`
          : '已检测到 EasyWork，可复制下方提示词给 EasyWork 或 Codex，开启局域网直连。';
    return {
      agentId: 'easywork',
      displayName: 'EasyWork',
      installed,
      configured,
      ready,
      stage,
      statusLabel: !installed
        ? '未安装'
        : easyWorkConnected
          ? '已接入'
          : easyWorkLanListening
            ? '已开启直连'
            : '待配置',
      summary,
      targetAppName: 'EasyWork',
      promptTitle: '复制给 EasyWork / Codex 的一键配置提示词',
      agentPrompt,
      steps: [
        '如尚未安装 EasyWork，先点击「下载安装」完成桌面客户端安装。',
        '在 EasyWork「设置 → 远程控制」中开启局域网与 VPN 直连。自动直连无需 Host Key。',
        '回到总览查看本机直连状态。如需单独授权，扫描局域网后在「授权管理 → 本机连接」打开 EasyWork 连接详情并核对指纹。',
      ],
      checks,
    };
  }

  async getAntigravityGuide(): Promise<{
    installed: boolean;
    configured: boolean;
    sidecarReady: boolean;
    summary: string;
    agentPrompt: string;
    steps: readonly string[];
  }> {
    const guide = await this.getAgentSetupGuide('antigravity');
    return {
      installed: guide.installed,
      configured: guide.configured,
      sidecarReady: guide.ready,
      summary: guide.summary,
      agentPrompt: guide.agentPrompt,
      steps: guide.steps,
    };
  }

  private async resolveScheduledTaskHosts(filterHostKey?: string): Promise<{
    localInfo: {
      hostId: string;
      hostName: string;
      endpoint: string | null;
      running: boolean;
    };
    remotePeers: UnifiedPeerEntry[];
  }> {
    const snap = await this.inspectRawAsync();
    const localHostId = snap.hostId ?? 'local';
    const localHostName = snap.hostName ?? '本机 Host';
    const allUnified = this.unifiedRegistry ? this.unifiedRegistry.listPeers() : [];
    const seenHostIds = new Set<string>([localHostId]);
    const remotePeers: UnifiedPeerEntry[] = [];
    for (const p of allUnified) {
      if (p.target.agentId !== 'codex') continue;
      if (this.isLocalCodexPeerRecord(p) || seenHostIds.has(p.target.hostId)) continue;
      seenHostIds.add(p.target.hostId);
      if (
        !filterHostKey ||
        filterHostKey === 'all' ||
        filterHostKey === p.id ||
        filterHostKey === p.target.hostId
      ) {
        remotePeers.push(p);
      }
    }
    return {
      localInfo: {
        hostId: localHostId,
        hostName: localHostName,
        endpoint: snap.localAdminEndpoint,
        running: snap.running,
      },
      remotePeers,
    };
  }

  private getRemoteScheduleFastSkipHostSummary(
    peer: UnifiedPeerEntry,
    options: { force: boolean; targeted: boolean },
  ): ScheduledTaskHostSummaryDto | null {
    const hostName = peer.alias || peer.name;
    if (peer.authorizationStatus !== 'authorized') {
      return {
        hostKey: peer.id,
        hostId: peer.target.hostId,
        hostName,
        isLocal: false,
        supported: true,
        reachable: false,
        error: '该设备尚未完成配对授权',
      };
    }
    const live =
      this.unifiedLiveState.get(peer.id) ?? this.unifiedLiveState.get(peer.target.hostId);
    if (!options.targeted && live?.lastErrorCode === 'USER_DISCONNECTED') {
      return {
        hostKey: peer.id,
        hostId: peer.target.hostId,
        hostName,
        isLocal: false,
        supported: true,
        reachable: false,
        error: '已手动断开连接',
      };
    }
    if (options.force || options.targeted) {
      return null;
    }
    if (live && live.connectionStatus !== 'connected') {
      return {
        hostKey: peer.id,
        hostId: peer.target.hostId,
        hostName,
        isLocal: false,
        supported: true,
        reachable: false,
        error: live.lastError || '设备未连接',
      };
    }
    const cached =
      this.remoteScheduleProbeCache.get(peer.id) ??
      this.remoteScheduleProbeCache.get(peer.target.hostId);
    if (cached && Date.now() - cached.checkedAt < REMOTE_SCHEDULED_TASKS_PROBE_COOLDOWN_MS) {
      if (!cached.reachable || !cached.supported) {
        return {
          hostKey: peer.id,
          hostId: peer.target.hostId,
          hostName,
          isLocal: false,
          supported: cached.supported,
          reachable: cached.reachable,
          error:
            cached.error ??
            (cached.reachable ? '对端 Host 版本较旧，暂不支持定时任务' : '设备未连接'),
        };
      }
    }
    return null;
  }

  private recordRemoteScheduleProbeSuccess(peer: UnifiedPeerEntry): void {
    this.remoteScheduleProbeCache.set(peer.id, {
      checkedAt: Date.now(),
      reachable: true,
      supported: true,
    });
    const live =
      this.unifiedLiveState.get(peer.id) ?? this.unifiedLiveState.get(peer.target.hostId);
    if (
      live &&
      live.connectionStatus !== 'connected' &&
      live.lastErrorCode !== 'USER_DISCONNECTED'
    ) {
      this.unifiedLiveState.set(peer.id, {
        reachabilityStatus: 'reachable',
        connectionStatus: 'connected',
        checkedAt: new Date().toISOString(),
      });
    }
  }

  private recordRemoteScheduleProbeFailure(
    peer: UnifiedPeerEntry,
    reason: unknown,
  ): ScheduledTaskHostSummaryDto {
    const msg = reason instanceof Error ? reason.message : String(reason);
    const isUnsupported = msg.includes('404') || msg.includes('Not Found');
    const error = isUnsupported ? '对端 Host 版本较旧，暂不支持定时任务' : msg;
    this.remoteScheduleProbeCache.set(peer.id, {
      checkedAt: Date.now(),
      reachable: isUnsupported,
      supported: !isUnsupported,
      error,
    });
    return {
      hostKey: peer.id,
      hostId: peer.target.hostId,
      hostName: peer.alias || peer.name,
      isLocal: false,
      supported: !isUnsupported,
      reachable: isUnsupported,
      error,
    };
  }

  private async buildLocalScheduledHostFailure(
    localInfo: { hostId: string; hostName: string; running: boolean },
    err: unknown,
  ): Promise<ScheduledTaskHostSummaryDto> {
    if (this.programSync) {
      return {
        hostKey: 'local',
        hostId: localInfo.hostId,
        hostName: localInfo.hostName,
        isLocal: true,
        supported: true,
        reachable: false,
        syncing: true,
        error: '本机 Host 正在同步更新，稍后将自动刷新',
      };
    }
    if (err instanceof LegacyHostAdminUnavailableError) {
      const freshSnap = await this.inspectRawAsync(true).catch(() => null);
      if (this.programSync) {
        return {
          hostKey: 'local',
          hostId: freshSnap?.hostId ?? localInfo.hostId,
          hostName: freshSnap?.hostName ?? localInfo.hostName,
          isLocal: true,
          supported: true,
          reachable: false,
          syncing: true,
          error: '本机 Host 正在同步更新，稍后将自动刷新',
        };
      }
      const running = freshSnap ? freshSnap.running : localInfo.running;
      if (!running) {
        return {
          hostKey: 'local',
          hostId: freshSnap?.hostId ?? localInfo.hostId,
          hostName: freshSnap?.hostName ?? localInfo.hostName,
          isLocal: true,
          supported: true,
          reachable: false,
          error: '本机 Host 未运行',
        };
      }
      const reason = this.programWarning
        ? `本机 Host 版本较旧，暂不支持定时任务（${this.programWarning}）`
        : '本机 Host 版本较旧，暂不支持定时任务';
      return {
        hostKey: 'local',
        hostId: freshSnap?.hostId ?? localInfo.hostId,
        hostName: freshSnap?.hostName ?? localInfo.hostName,
        isLocal: true,
        supported: false,
        reachable: true,
        error: reason,
      };
    }
    return {
      hostKey: 'local',
      hostId: localInfo.hostId,
      hostName: localInfo.hostName,
      isLocal: true,
      supported: false,
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  async listScheduledTasks(options?: {
    hostKey?: string;
    agent?: ScheduledTaskAgent;
    enabled?: boolean;
    force?: boolean;
  }): Promise<DesktopScheduledTasksSnapshotDto> {
    const checkedAt = new Date().toISOString();
    const filterHostKey =
      options?.hostKey && options.hostKey !== 'all' ? options.hostKey : undefined;
    const force = options?.force === true;
    const targeted = Boolean(filterHostKey);
    const { localInfo, remotePeers } = await this.resolveScheduledTaskHosts(filterHostKey);

    const matchFilter = (t: { agent: ScheduledTaskAgent; enabled: boolean }): boolean => {
      if (options?.agent && t.agent !== options.agent) return false;
      if (typeof options?.enabled === 'boolean' && t.enabled !== options.enabled) return false;
      return true;
    };

    const includeLocal =
      !filterHostKey || filterHostKey === 'local' || filterHostKey === localInfo.hostId;
    const localPromise: Promise<{
      host: ScheduledTaskHostSummaryDto | null;
      tasks: DesktopScheduledTaskDto[];
    }> = !includeLocal
      ? Promise.resolve({ host: null, tasks: [] })
      : (async () => {
          try {
            const { client, target, capabilities } = await this.resolveLocalAdminTarget({
              force,
              waitForSync: true,
            });
            const supported = capabilities.includes(SCHEDULED_TASKS_CAPABILITY);
            if (!supported) {
              const syncing = Boolean(this.programSync);
              const syncReason = syncing
                ? '本机 Host 正在同步更新，稍后将自动刷新'
                : this.programWarning
                  ? `本机 Host 版本较旧，暂不支持定时任务（${this.programWarning}）`
                  : '本机 Host 版本较旧，暂不支持定时任务';
              return {
                host: {
                  hostKey: 'local',
                  hostId: target.hostId,
                  hostName: localInfo.hostName,
                  isLocal: true,
                  supported: false,
                  reachable: true,
                  ...(syncing ? { syncing: true } : {}),
                  error: syncReason,
                },
                tasks: [],
              };
            }
            const res = await client.listScheduledTasks(target);
            const localTasks: DesktopScheduledTaskDto[] = [];
            for (const task of res.tasks) {
              if (!matchFilter(task)) continue;
              localTasks.push({
                hostKey: 'local',
                hostId: target.hostId,
                hostName: localInfo.hostName,
                isLocal: true,
                task,
              });
            }
            return {
              host: {
                hostKey: 'local',
                hostId: target.hostId,
                hostName: localInfo.hostName,
                isLocal: true,
                supported: true,
                reachable: true,
              },
              tasks: localTasks,
            };
          } catch (err) {
            return {
              host: await this.buildLocalScheduledHostFailure(localInfo, err),
              tasks: [],
            };
          }
        })();

    const fetchTasksFn = this.options.fetchPeerScheduledTasks ?? fetchPeerScheduledTasks;
    const readTimeoutMs =
      this.options.remoteScheduledTasksReadTimeoutMs ??
      (targeted
        ? REMOTE_SCHEDULED_TASKS_SINGLE_HOST_TIMEOUT_MS
        : REMOTE_SCHEDULED_TASKS_READ_TIMEOUT_MS);

    const remotePromise: Promise<
      Array<{ host: ScheduledTaskHostSummaryDto; tasks: DesktopScheduledTaskDto[] }>
    > =
      this.unifiedRegistry && remotePeers.length > 0
        ? (async () => {
            const reg = this.unifiedRegistry!;
            return await Promise.all(
              remotePeers.map(async (peer) => {
                const fastSkip = this.getRemoteScheduleFastSkipHostSummary(peer, {
                  force,
                  targeted,
                });
                if (fastSkip) {
                  return { host: fastSkip, tasks: [] };
                }
                try {
                  const res = await withTotalReadDeadline(
                    fetchTasksFn(reg, peer.id, { timeoutMs: readTimeoutMs }),
                    readTimeoutMs,
                  );
                  this.recordRemoteScheduleProbeSuccess(peer);
                  const peerTasks: DesktopScheduledTaskDto[] = [];
                  for (const task of res.tasks) {
                    if (!matchFilter(task)) continue;
                    peerTasks.push({
                      hostKey: peer.id,
                      hostId: peer.target.hostId,
                      hostName: peer.alias || peer.name,
                      isLocal: false,
                      task,
                    });
                  }
                  return {
                    host: {
                      hostKey: peer.id,
                      hostId: peer.target.hostId,
                      hostName: peer.alias || peer.name,
                      isLocal: false,
                      supported: true,
                      reachable: true,
                    },
                    tasks: peerTasks,
                  };
                } catch (reason) {
                  return {
                    host: this.recordRemoteScheduleProbeFailure(peer, reason),
                    tasks: [],
                  };
                }
              }),
            );
          })()
        : Promise.resolve([]);

    const [localResult, remoteResults] = await Promise.all([localPromise, remotePromise]);
    const hosts: ScheduledTaskHostSummaryDto[] = [];
    const tasks: DesktopScheduledTaskDto[] = [];
    if (localResult.host) hosts.push(localResult.host);
    tasks.push(...localResult.tasks);
    for (const item of remoteResults) {
      hosts.push(item.host);
      tasks.push(...item.tasks);
    }

    return { checkedAt, hosts, tasks };
  }

  async getScheduledTaskCalendar(
    query: DesktopScheduledTaskCalendarQueryDto,
  ): Promise<DesktopScheduledTaskCalendarSnapshotDto> {
    const checkedAt = new Date().toISOString();
    const filterHostKey = query.hostKey && query.hostKey !== 'all' ? query.hostKey : undefined;
    const force = query.force === true;
    const targeted = Boolean(filterHostKey);
    const { localInfo, remotePeers } = await this.resolveScheduledTaskHosts(filterHostKey);

    const calParams = {
      range: query.range,
      ...(query.date ? { date: query.date } : {}),
      ...(typeof query.includePaused === 'boolean' ? { includePaused: query.includePaused } : {}),
    };

    const includeLocal =
      !filterHostKey || filterHostKey === 'local' || filterHostKey === localInfo.hostId;
    const localPromise: Promise<{
      host: ScheduledTaskHostSummaryDto | null;
      blocks: DesktopScheduledTaskCalendarBlockDto[];
      from?: string;
      to?: string;
    }> = !includeLocal
      ? Promise.resolve({ host: null, blocks: [] })
      : (async () => {
          try {
            const { client, target, capabilities } = await this.resolveLocalAdminTarget({
              force,
              waitForSync: true,
            });
            if (!capabilities.includes(SCHEDULED_TASKS_CAPABILITY)) {
              const syncing = Boolean(this.programSync);
              const syncReason = syncing
                ? '本机 Host 正在同步更新，稍后将自动刷新'
                : this.programWarning
                  ? `本机 Host 版本较旧，暂不支持定时任务（${this.programWarning}）`
                  : '本机 Host 版本较旧，暂不支持定时任务';
              return {
                host: {
                  hostKey: 'local',
                  hostId: target.hostId,
                  hostName: localInfo.hostName,
                  isLocal: true,
                  supported: false,
                  reachable: true,
                  ...(syncing ? { syncing: true } : {}),
                  error: syncReason,
                },
                blocks: [],
              };
            }
            const res = await client.getScheduledTaskCalendar(target, calParams);
            return {
              host: {
                hostKey: 'local',
                hostId: target.hostId,
                hostName: localInfo.hostName,
                isLocal: true,
                supported: true,
                reachable: true,
              },
              blocks: res.blocks.map((block) => ({
                hostKey: 'local',
                hostId: target.hostId,
                hostName: localInfo.hostName,
                isLocal: true,
                block,
              })),
              from: res.from,
              to: res.to,
            };
          } catch (err) {
            return {
              host: await this.buildLocalScheduledHostFailure(localInfo, err),
              blocks: [],
            };
          }
        })();

    const fetchCalendarFn =
      this.options.fetchPeerScheduledTaskCalendar ?? fetchPeerScheduledTaskCalendar;
    const readTimeoutMs =
      this.options.remoteScheduledTasksReadTimeoutMs ??
      (targeted
        ? REMOTE_SCHEDULED_TASKS_SINGLE_HOST_TIMEOUT_MS
        : REMOTE_SCHEDULED_TASKS_READ_TIMEOUT_MS);

    const remotePromise: Promise<
      Array<{
        host: ScheduledTaskHostSummaryDto;
        blocks: DesktopScheduledTaskCalendarBlockDto[];
        from?: string;
        to?: string;
      }>
    > =
      this.unifiedRegistry && remotePeers.length > 0
        ? (async () => {
            const reg = this.unifiedRegistry!;
            return await Promise.all(
              remotePeers.map(async (peer) => {
                const fastSkip = this.getRemoteScheduleFastSkipHostSummary(peer, {
                  force,
                  targeted,
                });
                if (fastSkip) {
                  return { host: fastSkip, blocks: [] };
                }
                try {
                  const res = await withTotalReadDeadline(
                    fetchCalendarFn(reg, peer.id, calParams, { timeoutMs: readTimeoutMs }),
                    readTimeoutMs,
                  );
                  this.recordRemoteScheduleProbeSuccess(peer);
                  const extraDates = resolveAdjacentRemoteCalendarDates(
                    query.range,
                    query.date,
                    res.from,
                    res.to,
                  );
                  let mergedRawBlocks = res.blocks;
                  let mergedFrom = res.from;
                  let mergedTo = res.to;
                  if (extraDates.length > 0) {
                    const extraResults = await Promise.allSettled(
                      extraDates.map((extraDate) =>
                        withTotalReadDeadline(
                          fetchCalendarFn(
                            reg,
                            peer.id,
                            { ...calParams, date: extraDate },
                            { timeoutMs: readTimeoutMs },
                          ),
                          readTimeoutMs,
                        ),
                      ),
                    );
                    const byBlockId = new Map<string, (typeof res.blocks)[number]>();
                    for (const block of res.blocks) {
                      byBlockId.set(block.blockId, block);
                    }
                    for (const extra of extraResults) {
                      if (extra.status !== 'fulfilled') continue;
                      for (const block of extra.value.blocks) {
                        byBlockId.set(block.blockId, block);
                      }
                      if (
                        extra.value.from &&
                        (!mergedFrom || Date.parse(extra.value.from) < Date.parse(mergedFrom))
                      ) {
                        mergedFrom = extra.value.from;
                      }
                      if (
                        extra.value.to &&
                        (!mergedTo || Date.parse(extra.value.to) > Date.parse(mergedTo))
                      ) {
                        mergedTo = extra.value.to;
                      }
                    }
                    mergedRawBlocks = [...byBlockId.values()].sort(
                      (a, b) => Date.parse(a.startAt) - Date.parse(b.startAt),
                    );
                  }
                  return {
                    host: {
                      hostKey: peer.id,
                      hostId: peer.target.hostId,
                      hostName: peer.alias || peer.name,
                      isLocal: false,
                      supported: true,
                      reachable: true,
                    },
                    blocks: mergedRawBlocks.map((block) => ({
                      hostKey: peer.id,
                      hostId: peer.target.hostId,
                      hostName: peer.alias || peer.name,
                      isLocal: false,
                      block,
                    })),
                    from: mergedFrom,
                    to: mergedTo,
                  };
                } catch (reason) {
                  return {
                    host: this.recordRemoteScheduleProbeFailure(peer, reason),
                    blocks: [],
                  };
                }
              }),
            );
          })()
        : Promise.resolve([]);

    const [localResult, remoteResults] = await Promise.all([localPromise, remotePromise]);
    const hosts: ScheduledTaskHostSummaryDto[] = [];
    const blocks: DesktopScheduledTaskCalendarBlockDto[] = [];
    let rangeFrom = localResult.from ?? query.date ?? checkedAt;
    let rangeTo = localResult.to ?? query.date ?? checkedAt;

    if (localResult.host) hosts.push(localResult.host);
    blocks.push(...localResult.blocks);
    for (const item of remoteResults) {
      if (item.from) rangeFrom = item.from;
      if (item.to) rangeTo = item.to;
      hosts.push(item.host);
      blocks.push(...item.blocks);
    }

    return {
      checkedAt,
      range: query.range,
      from: rangeFrom,
      to: rangeTo,
      hosts,
      blocks,
    };
  }

  async createScheduledTask(
    req: DesktopScheduledTaskCreateRequestDto,
  ): Promise<DesktopScheduledTaskDto> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const task = await client.createScheduledTask(target, req.input);
      this.options.onStateChanged?.();
      return {
        hostKey: 'local',
        hostId: target.hostId,
        hostName: snap.hostName ?? '本机 Host',
        isLocal: true,
        task,
      };
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const task = await createPeerScheduledTask(reg, peer.id, req.input);
    this.options.onStateChanged?.();
    return {
      hostKey: peer.id,
      hostId: peer.target.hostId,
      hostName: peer.alias || peer.name,
      isLocal: false,
      task,
    };
  }

  async updateScheduledTask(
    req: DesktopScheduledTaskUpdateRequestDto,
  ): Promise<DesktopScheduledTaskDto> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const task = await client.updateScheduledTask(target, req.scheduleId, req.input);
      this.options.onStateChanged?.();
      return {
        hostKey: 'local',
        hostId: target.hostId,
        hostName: snap.hostName ?? '本机 Host',
        isLocal: true,
        task,
      };
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const task = await updatePeerScheduledTask(reg, peer.id, req.scheduleId, req.input);
    this.options.onStateChanged?.();
    return {
      hostKey: peer.id,
      hostId: peer.target.hostId,
      hostName: peer.alias || peer.name,
      isLocal: false,
      task,
    };
  }

  async deleteScheduledTask(
    req: DesktopScheduledTaskTargetRequestDto,
  ): Promise<{ deleted: boolean; scheduleId: string }> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const res = await client.deleteScheduledTask(target, req.scheduleId);
      this.options.onStateChanged?.();
      return { deleted: res.deleted, scheduleId: res.scheduleId };
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const res = await deletePeerScheduledTask(reg, peer.id, req.scheduleId);
    this.options.onStateChanged?.();
    return { deleted: res.deleted, scheduleId: res.scheduleId };
  }

  async setScheduledTaskEnabled(
    req: DesktopScheduledTaskToggleRequestDto,
  ): Promise<DesktopScheduledTaskDto> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const task = await client.setScheduledTaskEnabled(target, req.scheduleId, req.enabled);
      this.options.onStateChanged?.();
      return {
        hostKey: 'local',
        hostId: target.hostId,
        hostName: snap.hostName ?? '本机 Host',
        isLocal: true,
        task,
      };
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const task = await setPeerScheduledTaskEnabled(reg, peer.id, req.scheduleId, req.enabled);
    this.options.onStateChanged?.();
    return {
      hostKey: peer.id,
      hostId: peer.target.hostId,
      hostName: peer.alias || peer.name,
      isLocal: false,
      task,
    };
  }

  async runScheduledTask(req: DesktopScheduledTaskRunRequestDto): Promise<ScheduledTaskRunRecord> {
    const snap = await this.inspectRawAsync();
    const opts = {
      ...(req.clientOperationId ? { clientOperationId: req.clientOperationId } : {}),
      triggerSource: req.triggerSource ?? ('manual' as const),
    };
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const run = await client.runScheduledTask(target, req.scheduleId, opts);
      this.options.onStateChanged?.();
      return run;
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const run = await runPeerScheduledTask(reg, peer.id, req.scheduleId, opts);
    this.options.onStateChanged?.();
    return run;
  }

  async listScheduledTaskRuns(
    req: DesktopScheduledTaskRunsRequestDto,
  ): Promise<{ scheduleId: string; runs: readonly ScheduledTaskRunRecord[] }> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      return await client.listScheduledTaskRuns(target, req.scheduleId, req.limit);
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    return await fetchPeerScheduledTaskRuns(reg, peer.id, req.scheduleId, req.limit);
  }

  async reportScheduledTaskRun(
    req: DesktopScheduledTaskReportRequestDto,
  ): Promise<ScheduledTaskRunRecord> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const run = await client.reportScheduledTaskRun(target, req.report);
      this.options.onStateChanged?.();
      return run;
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const run = await reportPeerScheduledTaskRun(reg, peer.id, req.report);
    this.options.onStateChanged?.();
    return run;
  }

  async getUserSettings(): Promise<UserSettingsSnapshotDto> {
    const settings = this.userSettingsStore.read();
    return {
      settings,
      settingsFileLabel:
        process.platform === 'win32'
          ? `%USERPROFILE%\\.config\\agent-hub\\${USER_SETTINGS_FILENAME}`
          : `~/.config/agent-hub/${USER_SETTINGS_FILENAME}`,
    };
  }

  async updateUserSettings(input: UpdateUserSettingsInputDto): Promise<UserSettingsSnapshotDto> {
    const settings = this.userSettingsStore.update(input);
    this.options.onStateChanged?.();
    return {
      settings,
      settingsFileLabel:
        process.platform === 'win32'
          ? `%USERPROFILE%\\.config\\agent-hub\\${USER_SETTINGS_FILENAME}`
          : `~/.config/agent-hub/${USER_SETTINGS_FILENAME}`,
    };
  }

  async listAgentModelCatalogs(options?: {
    agent?: DefaultModelAgentId;
  }): Promise<AgentModelCatalogsSnapshotDto> {
    const checkedAt = new Date().toISOString();
    const targetAgent = options?.agent;
    const reg = this.unifiedRegistry ?? new UnifiedPeerRegistry();

    const makeEmptyCatalog = (
      agent: DefaultModelAgentId,
      error?: string,
    ): AgentModelCatalogDto => ({
      agent,
      available: false,
      sourceLabel: null,
      sourceHostId: null,
      models: [],
      checkedAt,
      ...(error ? { error } : {}),
    });

    // Try local Host admin IPC once for both Codex and Antigravity if needed.
    let localSnap: HostInstallationSnapshot | null = null;
    let localModelsResult: Awaited<ReturnType<HostLocalAdminClient['listModels']>> | null = null;
    if (!targetAgent || targetAgent === 'codex' || targetAgent === 'antigravity') {
      try {
        localSnap = await this.inspectRawAsync();
        if (localSnap.localAdminEndpoint) {
          const { client, target, capabilities } = await this.resolveLocalAdminTarget();
          if (capabilities.includes(HOST_LOCAL_ADMIN_MODELS_CAPABILITY)) {
            localModelsResult = await client.listModels(target);
          }
        }
      } catch {
        /* Local Host may be stopped, older version, or unavailable; fall through to paired peers. */
      }
    }

    const localLabel = localSnap?.hostName ? `${localSnap.hostName}（本机）` : '本机 Host';
    const localHostId = localSnap?.hostId ?? null;

    const authorizedPeers = reg.listPeers().filter((p) => p.authorizationStatus === 'authorized');

    const sortPeersByPreference = (peers: readonly UnifiedPeerEntry[]): UnifiedPeerEntry[] => {
      return [...peers].sort((a, b) => {
        const score = (p: UnifiedPeerEntry): number => {
          const isLocal =
            this.isLocalCodexPeerRecord(p) ||
            p.routes.some(
              (r) => r.endpoint.includes('127.0.0.1') || r.endpoint.includes('localhost'),
            );
          const live = this.unifiedLiveState.get(p.id);
          const connected = live?.connectionStatus === 'connected';
          return (isLocal ? 4 : 0) + (connected ? 2 : 0);
        };
        return score(b) - score(a);
      });
    };

    const resolveCodexCatalog = async (): Promise<AgentModelCatalogDto> => {
      if (localModelsResult?.codex.ready && localModelsResult.codex.models.length > 0) {
        return {
          agent: 'codex',
          available: true,
          sourceLabel: localLabel,
          sourceHostId: localHostId,
          models: localModelsResult.codex.models.map((m) => ({
            id: m.id,
            name: m.name,
            isDefault: m.isDefault,
            defaultEffort: m.defaultEffort,
            supportedEfforts: [...m.supportedEfforts],
          })),
          checkedAt,
        };
      }
      const codexPeers = sortPeersByPreference(
        authorizedPeers.filter((p) => p.agentId === 'codex'),
      );
      let lastError = localModelsResult?.codex.error;
      for (const peer of codexPeers) {
        try {
          const res = await fetchPeerCodexModels(reg, peer.id);
          if (res.models.length > 0) {
            return {
              agent: 'codex',
              available: true,
              sourceLabel: peer.alias || peer.name,
              sourceHostId: res.hostId,
              models: res.models.map((m) => ({
                id: m.id,
                name: m.name,
                isDefault: m.isDefault,
                defaultEffort: m.defaultEffort,
                supportedEfforts: [...m.supportedEfforts],
              })),
              checkedAt,
            };
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : '拉取 Codex 模型目录失败';
        }
      }
      return makeEmptyCatalog(
        'codex',
        lastError || '未检测到在线的 Codex 终端，已保留当前已保存配置',
      );
    };

    const normalizeAntigravityModels = (
      rawModels: readonly {
        id: string;
        name?: string;
        isDefault?: boolean;
        defaultEffort?: string | null;
        supportedEfforts?: readonly string[];
      }[],
    ): AgentModelOptionDto[] => {
      const withEffort: AgentModelOptionDto[] = [];
      const aliases: AgentModelOptionDto[] = [];
      const seen = new Set<string>();
      for (const m of rawModels) {
        const id = typeof m.id === 'string' ? m.id.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const efforts = Array.isArray(m.supportedEfforts)
          ? m.supportedEfforts.filter(
              (e): e is string => typeof e === 'string' && Boolean(e.trim()),
            )
          : [];
        const opt: AgentModelOptionDto = {
          id,
          name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : id,
          isDefault: m.isDefault === true,
          defaultEffort:
            typeof m.defaultEffort === 'string' && m.defaultEffort.trim()
              ? m.defaultEffort.trim()
              : null,
          supportedEfforts: efforts,
        };
        if (efforts.length > 0) withEffort.push(opt);
        else aliases.push(opt);
      }
      return [...withEffort, ...aliases];
    };

    const resolveAntigravityCatalog = async (): Promise<AgentModelCatalogDto> => {
      if (
        localModelsResult?.antigravity.ready &&
        localModelsResult.antigravity.mode === 'machine-v2' &&
        localModelsResult.antigravity.models.length > 0
      ) {
        return {
          agent: 'antigravity',
          available: true,
          sourceLabel: localLabel,
          sourceHostId: localHostId,
          models: normalizeAntigravityModels(localModelsResult.antigravity.models),
          checkedAt,
        };
      }
      const agyPeers = sortPeersByPreference(
        authorizedPeers.filter((p) => p.agentId === 'codex' && p.supportsAntigravity !== false),
      );
      let lastError =
        localModelsResult?.antigravity.mode === 'bound-v1'
          ? '本机 Antigravity 当前为固定会话 v1 模式（不支持新建会话选模型）'
          : localModelsResult?.antigravity.error;
      for (const peer of agyPeers) {
        try {
          const res = await fetchPeerAntigravityModels(reg, peer.id);
          if (res.ready && res.mode === 'machine-v2' && res.models.length > 0) {
            return {
              agent: 'antigravity',
              available: true,
              sourceLabel: peer.alias || peer.name,
              sourceHostId: res.hostId,
              models: normalizeAntigravityModels(res.models),
              checkedAt,
            };
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : '拉取 Antigravity 模型目录失败';
        }
      }
      return makeEmptyCatalog(
        'antigravity',
        lastError || '未检测到在线的 Antigravity v2 终端，已保留当前已保存配置',
      );
    };

    const resolveEasyWorkCatalog = async (): Promise<AgentModelCatalogDto> => {
      const ewPeers = sortPeersByPreference(
        authorizedPeers.filter((p) => p.agentId === 'easywork'),
      );
      let lastError: string | undefined;
      for (const peer of ewPeers) {
        try {
          const res = await fetchEasyWorkModels(reg, peer.id, { limit: 500 });
          if (res.models.length > 0) {
            const defaultModelId = typeof res.defaultModel === 'string' ? res.defaultModel : null;
            const normalized: AgentModelOptionDto[] = [];
            const seen = new Set<string>();
            for (const m of res.models) {
              const id = typeof m.id === 'string' ? m.id.trim() : '';
              if (!id || seen.has(id)) continue;
              seen.add(id);
              const rawEfforts = Array.isArray(m.supportedReasoningEfforts)
                ? m.supportedReasoningEfforts
                : [];
              const supportedEfforts: string[] = [];
              for (const item of rawEfforts) {
                if (typeof item === 'string' && item.trim()) {
                  supportedEfforts.push(item.trim());
                } else if (item && typeof item === 'object') {
                  const rec = item as Record<string, unknown>;
                  const candidate =
                    typeof rec.reasoningEffort === 'string'
                      ? rec.reasoningEffort
                      : typeof rec.id === 'string'
                        ? rec.id
                        : '';
                  if (candidate.trim()) supportedEfforts.push(candidate.trim());
                }
              }
              normalized.push({
                id,
                name:
                  (typeof m.displayName === 'string' && m.displayName.trim()) ||
                  (typeof m.label === 'string' && m.label.trim()) ||
                  id,
                isDefault: defaultModelId !== null && id === defaultModelId,
                defaultEffort: null,
                supportedEfforts: [...new Set(supportedEfforts)],
                ...(typeof m.providerId === 'string' && m.providerId.trim()
                  ? { providerId: m.providerId.trim() }
                  : {}),
              });
            }
            if (normalized.length > 0) {
              return {
                agent: 'easywork',
                available: true,
                sourceLabel: peer.alias || peer.name,
                sourceHostId: res.hostId,
                models: normalized,
                checkedAt,
              };
            }
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : '拉取 EasyWork 模型目录失败';
        }
      }
      return makeEmptyCatalog(
        'easywork',
        lastError || '未检测到在线的 EasyWork 终端，已保留当前已保存配置',
      );
    };

    const [antigravity, codex, easywork] = await Promise.all([
      !targetAgent || targetAgent === 'antigravity'
        ? resolveAntigravityCatalog()
        : Promise.resolve(makeEmptyCatalog('antigravity')),
      !targetAgent || targetAgent === 'codex'
        ? resolveCodexCatalog()
        : Promise.resolve(makeEmptyCatalog('codex')),
      !targetAgent || targetAgent === 'easywork'
        ? resolveEasyWorkCatalog()
        : Promise.resolve(makeEmptyCatalog('easywork')),
    ]);

    return {
      checkedAt,
      antigravity,
      codex,
      easywork,
    };
  }

  private emitFileTransferUpdate(): void {
    if (!this.options.onFileTransferStateChanged || this.fileTransferBroadcastPending) return;
    this.fileTransferBroadcastPending = true;
    void this.buildLightweightFileTransferSnapshot()
      .then((snap) => {
        this.options.onFileTransferStateChanged?.(snap);
      })
      .catch(() => {
        /* Best-effort push; renderer can always pull fresh snapshot. */
      })
      .finally(() => {
        this.fileTransferBroadcastPending = false;
      });
  }

  private async buildLightweightFileTransferSnapshot(): Promise<FileTransferSnapshotDto> {
    const settings = this.cachedFileTransferSettings ?? (await this.getFileTransferSettings());
    const toolbox = this.store.getToolboxState();
    return {
      checkedAt: new Date().toISOString(),
      outgoing: this.fileTransferManager.listOutgoing(),
      received: this.cachedReceivedFiles,
      receivedSupported: settings.hostSupported,
      settings,
      ...(toolbox.lastFileTransferPeerId ? { lastPeerId: toolbox.lastFileTransferPeerId } : {}),
    };
  }

  private validateLocalSaveDirectoryCandidate(inputPath: string): string {
    const trimmed = inputPath.trim();
    if (!trimmed || !isAbsolute(trimmed)) {
      throw new Error('文件保存位置必须是绝对路径');
    }
    const resolved = resolve(trimmed);
    if (parse(resolved).root === resolved) {
      throw new Error('不能直接使用磁盘根目录作为文件保存位置');
    }
    if (process.platform === 'win32') {
      const lower = resolved.toLowerCase();
      for (const seg of ['\\windows', '\\program files', '\\program files (x86)']) {
        const idx = lower.indexOf(seg);
        if (idx >= 0 && (lower.length === idx + seg.length || lower[idx + seg.length] === '\\')) {
          throw new Error('不能将系统目录设为文件保存位置');
        }
      }
    } else {
      for (const sysRoot of [
        '/System',
        '/Library',
        '/usr',
        '/bin',
        '/sbin',
        '/etc',
        '/private/etc',
        '/dev',
        '/proc',
        '/sys',
      ]) {
        if (resolved === sysRoot || resolved.startsWith(sysRoot + '/')) {
          throw new Error('不能将系统目录设为文件保存位置');
        }
      }
    }
    if (existsSync(resolved)) {
      const st = lstatSync(resolved);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('所选路径包含符号链接或不是有效目录，请选择真实的本地文件夹');
      }
      if (realpathSync(resolved) !== resolved) {
        throw new Error('所选路径或其上级目录包含符号链接，请选择真实目录');
      }
      try {
        accessSync(resolved, fsConstants.R_OK | fsConstants.W_OK);
      } catch {
        throw new Error('当前账号没有该目录的写入权限，请选择其他文件夹');
      }
    } else {
      let cursor = dirname(resolved);
      while (true) {
        if (existsSync(cursor)) {
          const st = lstatSync(cursor);
          if (
            st.isSymbolicLink() ||
            !st.isDirectory() ||
            realpathSync(cursor) !== resolve(cursor)
          ) {
            throw new Error('所选路径的上级目录包含符号链接，请选择真实目录');
          }
          break;
        }
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
    }
    return resolved;
  }

  async getToolboxState(): Promise<ToolboxStateDto> {
    return this.store.getToolboxState();
  }

  async recordToolUsage(toolId: DesktopToolIdDto): Promise<ToolboxStateDto> {
    const next = this.store.recordToolUsage(toolId);
    this.options.onStateChanged?.();
    return next;
  }

  async toggleToolPin(toolId: DesktopToolIdDto): Promise<ToolboxStateDto> {
    const next = this.store.toggleToolPin(toolId);
    this.options.onStateChanged?.();
    return next;
  }

  async getFileTransferSettings(): Promise<FileTransferSettingsSnapshotDto> {
    const checkedAt = new Date().toISOString();
    const defaultDirectory = resolveDefaultFileTransferDirectory();
    let configuredDirectory: string | null;
    try {
      configuredDirectory = this.userSettingsStore.read().fileTransfer.receiveDirectory;
    } catch {
      configuredDirectory = null;
    }

    let hostRunning = false;
    try {
      const snap = await this.inspectRawAsync();
      hostRunning = snap.running;
      if (snap.localAdminEndpoint) {
        const { client, target, capabilities } = await this.resolveLocalAdminTarget();
        if (capabilities.includes(HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY)) {
          const res = await client.getFileTransferConfig(target);
          const result: FileTransferSettingsSnapshotDto = {
            effectiveDirectory: res.effectiveDirectory,
            configuredDirectory: res.overriddenByEnv
              ? null
              : (res.configuredDirectory ?? configuredDirectory),
            defaultDirectory: res.defaultDirectory,
            overriddenByEnv: res.overriddenByEnv,
            writable: res.writable,
            hostSupported: true,
            hostSynced: true,
            hostRunning: true,
            ...(res.overriddenByEnv
              ? { syncNote: '当前由环境变量 HOST_AGENT_TRANSFER_DIR 固定指定' }
              : { syncNote: '已即时生效（本机 Host 已同步）' }),
            ...(res.error ? { error: res.error } : {}),
            checkedAt: res.checkedAt,
          };
          this.cachedFileTransferSettings = result;
          return result;
        }
        const fallbackDir = resolve(configuredDirectory ?? defaultDirectory);
        const legacyResult: FileTransferSettingsSnapshotDto = {
          effectiveDirectory: defaultDirectory,
          configuredDirectory,
          defaultDirectory,
          overriddenByEnv: false,
          writable: true,
          hostSupported: false,
          hostSynced: configuredDirectory === null,
          hostRunning: true,
          syncNote:
            configuredDirectory !== null
              ? `已保存偏好（${fallbackDir}），更新本机 Host 后立即生效`
              : '当前运行中的 Host 版本较旧，暂不支持在线更改保存目录',
          checkedAt,
        };
        this.cachedFileTransferSettings = legacyResult;
        return legacyResult;
      }
    } catch {
      /* Local Host stopped or local admin temporarily unavailable. */
    }

    const effectiveDirectory = resolve(configuredDirectory ?? defaultDirectory);
    const offlineResult: FileTransferSettingsSnapshotDto = {
      effectiveDirectory,
      configuredDirectory,
      defaultDirectory,
      overriddenByEnv: false,
      writable: true,
      hostSupported: false,
      hostSynced: false,
      hostRunning,
      syncNote: hostRunning
        ? '本机 Host 管理通道暂不可用，已读取本地保存配置'
        : '本机 Host 当前未运行，配置将在下次启动监听后自动生效',
      checkedAt,
    };
    this.cachedFileTransferSettings = offlineResult;
    return offlineResult;
  }

  async updateFileTransferSettings(input: {
    receiveDirectory: string | null;
  }): Promise<FileTransferSettingsSnapshotDto> {
    const normalized =
      input.receiveDirectory === null || !input.receiveDirectory.trim()
        ? null
        : this.validateLocalSaveDirectoryCandidate(input.receiveDirectory);
    const defaultDirectory = resolveDefaultFileTransferDirectory();

    let hostSupported = false;
    let hostRunning = false;
    let hostResult: Awaited<ReturnType<HostLocalAdminClient['setFileTransferConfig']>> | null =
      null;

    try {
      const snap = await this.inspectRawAsync();
      hostRunning = snap.running;
      if (snap.localAdminEndpoint) {
        const { client, target, capabilities } = await this.resolveLocalAdminTarget();
        if (capabilities.includes(HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY)) {
          hostSupported = true;
          hostResult = await client.setFileTransferConfig(target, normalized);
        }
      }
    } catch (err) {
      if (hostSupported) {
        throw err;
      }
    }

    this.userSettingsStore.update({
      fileTransfer: { receiveDirectory: normalized },
    });
    this.options.onStateChanged?.();

    const checkedAt = new Date().toISOString();
    const result: FileTransferSettingsSnapshotDto = hostResult
      ? {
          effectiveDirectory: hostResult.effectiveDirectory,
          configuredDirectory: normalized,
          defaultDirectory: hostResult.defaultDirectory,
          overriddenByEnv: hostResult.overriddenByEnv,
          writable: hostResult.writable,
          hostSupported: true,
          hostSynced: true,
          hostRunning: true,
          syncNote: '已即时生效（本机 Host 已同步）',
          ...(hostResult.error ? { error: hostResult.error } : {}),
          checkedAt: hostResult.checkedAt,
        }
      : {
          effectiveDirectory: resolve(normalized ?? defaultDirectory),
          configuredDirectory: normalized,
          defaultDirectory,
          overriddenByEnv: false,
          writable: true,
          hostSupported: false,
          hostSynced: false,
          hostRunning,
          syncNote: hostRunning
            ? '已保存偏好，更新或重启本机 Host 后生效'
            : '已保存设置，本机 Host 下次启动监听时自动生效',
          checkedAt,
        };
    this.cachedFileTransferSettings = result;
    this.emitFileTransferUpdate();
    return result;
  }

  async getFileTransferSnapshot(): Promise<FileTransferSnapshotDto> {
    const checkedAt = new Date().toISOString();
    const settings = await this.getFileTransferSettings();
    let received: readonly ReceivedFileTransferItemDto[] = [];
    let receivedSupported = false;
    let receivedError: string | undefined;

    try {
      const snap = await this.inspectRawAsync();
      if (snap.localAdminEndpoint) {
        const { client, target, capabilities } = await this.resolveLocalAdminTarget();
        if (capabilities.includes(HOST_LOCAL_ADMIN_FILE_TRANSFERS_CAPABILITY)) {
          receivedSupported = true;
          const res = await client.listReceivedFileTransfers(target, 100);
          received = res.files;
        }
      }
    } catch (err) {
      receivedError = err instanceof Error ? err.message : '读取本机已接收文件失败';
    }

    this.cachedReceivedFiles = received;
    const toolbox = this.store.getToolboxState();
    return {
      checkedAt,
      outgoing: this.fileTransferManager.listOutgoing(),
      received,
      receivedSupported,
      ...(receivedError ? { receivedError } : {}),
      settings,
      ...(toolbox.lastFileTransferPeerId ? { lastPeerId: toolbox.lastFileTransferPeerId } : {}),
    };
  }

  async enqueueFileTransfers(input: {
    peerId: string;
    filePaths: readonly string[];
    cleanupPaths?: readonly string[];
    sourceLabel?: string;
  }): Promise<EnqueueFileTransfersResultDto> {
    this.store.recordToolUsage('file-transfer');
    this.store.setLastFileTransferPeerId(input.peerId);
    const { enqueuedCount, skipped } = this.fileTransferManager.enqueueFiles({
      peerId: input.peerId,
      filePaths: input.filePaths,
      ...(input.cleanupPaths ? { cleanupPaths: input.cleanupPaths } : {}),
    });
    const snapshot = await this.getFileTransferSnapshot();
    return {
      enqueuedCount,
      skipped,
      ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : {}),
      snapshot,
    };
  }

  async resumeFileTransfer(input: {
    operationId: string;
    peerId?: string;
  }): Promise<FileTransferSnapshotDto> {
    this.store.recordToolUsage('file-transfer');
    this.fileTransferManager.resumeTransfer(input.operationId, input.peerId);
    return await this.getFileTransferSnapshot();
  }

  async cancelFileTransfer(input: {
    operationId: string;
    peerId?: string;
  }): Promise<FileTransferSnapshotDto> {
    await this.fileTransferManager.cancelTransfer(input.operationId, input.peerId);
    return await this.getFileTransferSnapshot();
  }

  async dismissFileTransferRecord(operationId: string): Promise<FileTransferSnapshotDto> {
    this.fileTransferManager.dismissRecord(operationId);
    return await this.getFileTransferSnapshot();
  }

  async openLocalTransferPath(input: {
    targetPath: string;
    revealInFolder?: boolean;
  }): Promise<{ opened: boolean; message?: string }> {
    const requested = resolve(input.targetPath.trim());
    const snap = await this.getFileTransferSnapshot();
    const allowedDirs = new Set([
      resolve(snap.settings.effectiveDirectory),
      resolve(snap.settings.defaultDirectory),
      ...(snap.settings.configuredDirectory ? [resolve(snap.settings.configuredDirectory)] : []),
    ]);
    const allowedFiles = new Set(snap.received.map((f) => resolve(f.destinationPath)));

    if (allowedDirs.has(requested)) {
      if (!existsSync(requested)) {
        return { opened: false, message: '目录尚未创建（收到首个文件后会自动创建）' };
      }
      if (this.options.openDirectoryPath) {
        await this.options.openDirectoryPath(requested);
        return { opened: true };
      }
      return { opened: false, message: '当前环境不支持打开文件夹' };
    }

    if (allowedFiles.has(requested)) {
      if (!existsSync(requested)) {
        return { opened: false, message: '该文件已被移动或删除' };
      }
      if (input.revealInFolder && this.options.revealItemInFolder) {
        await this.options.revealItemInFolder(requested);
        return { opened: true };
      }
      if (this.options.openInstallerPath) {
        await this.options.openInstallerPath(requested);
        return { opened: true };
      }
      return { opened: false, message: '当前环境不支持打开文件' };
    }

    throw new Error('仅允许打开本机文件互传接收目录或已接收的文件');
  }

  async listEventSubscriptions(options?: {
    hostKey?: string;
  }): Promise<DesktopEventSubscriptionsSnapshotDto> {
    const { localInfo, remotePeers } = await this.resolveScheduledTaskHosts();
    const selectedHostKey = options?.hostKey || 'local';
    const hosts: DesktopEventSubscriptionHostSummaryDto[] = [
      {
        hostKey: 'local',
        hostId: localInfo.hostId,
        hostName: localInfo.hostName,
        isLocal: true,
        supported: true,
        reachable: localInfo.running && Boolean(localInfo.endpoint),
        activeAttentionCount: 0,
      },
      ...remotePeers.map((peer) => ({
        hostKey: peer.id,
        hostId: peer.target.hostId,
        hostName: peer.alias || peer.name,
        isLocal: false,
        supported: true,
        reachable: peer.authorizationStatus === 'authorized',
        activeAttentionCount: 0,
      })),
    ];

    const isLocalTarget = selectedHostKey === 'local' || selectedHostKey === localInfo.hostId;

    try {
      if (isLocalTarget) {
        const { client, target } = await this.resolveLocalAdminTarget({ waitForSync: true });
        const result = await client.listEventSubscriptions(target);
        hosts[0] = {
          ...hosts[0]!,
          hostId: target.hostId,
          supported: true,
          reachable: true,
          activeAttentionCount: result.activeAttentionCount,
        };
        return {
          checkedAt: new Date().toISOString(),
          hostKey: 'local',
          hosts,
          result,
        };
      }
      const reg = this.resolveUnifiedRegistry();
      const peer = reg.resolvePeer(selectedHostKey, { agentId: 'codex' });
      const result = await fetchPeerEventSubscriptions(reg, peer.id, { timeoutMs: 10_000 });
      const idx = hosts.findIndex((h) => h.hostKey === peer.id);
      if (idx >= 0) {
        hosts[idx] = {
          ...hosts[idx]!,
          supported: true,
          reachable: true,
          activeAttentionCount: result.activeAttentionCount,
        };
      }
      return {
        checkedAt: new Date().toISOString(),
        hostKey: peer.id,
        hosts,
        result,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = (err as { code?: string; statusCode?: number })?.code;
      const status =
        (err as { statusCode?: number; status?: number })?.statusCode ??
        (err as { status?: number })?.status;
      if (isLocalTarget && (this.programSync || err instanceof LegacyHostAdminUnavailableError)) {
        const freshSnap = this.programSync
          ? null
          : await this.inspectRawAsync(true).catch(() => null);
        const syncing = Boolean(this.programSync);
        const running = freshSnap ? freshSnap.running : localInfo.running;
        const supported = syncing || !running;
        const reachable = !syncing && running;
        const errorText = syncing
          ? '本机 Host 正在同步更新，稍后将自动刷新'
          : !running
            ? '本机 Host 未运行'
            : '该主机版本较旧，尚未支持事件订阅与路由';
        const idx = hosts.findIndex((h) => h.hostKey === 'local');
        if (idx >= 0) {
          hosts[idx] = {
            ...hosts[idx]!,
            supported,
            reachable,
            error: errorText,
          };
        }
        return {
          checkedAt: new Date().toISOString(),
          hostKey: 'local',
          hosts,
          result: null,
          error: errorText,
        };
      }
      const unsupported =
        status === 404 ||
        status === 501 ||
        code === 'EVENT_SUBSCRIPTIONS_UNSUPPORTED' ||
        code === 'LEGACY_HOST_ADMIN_UNAVAILABLE' ||
        code === 'ROUTE_NOT_ALLOWED';
      const idx = hosts.findIndex((h) => h.hostKey === (isLocalTarget ? 'local' : selectedHostKey));
      if (idx >= 0) {
        hosts[idx] = {
          ...hosts[idx]!,
          supported: !unsupported,
          reachable: unsupported ? true : false,
          error: unsupported ? '该主机版本较旧，尚未支持事件订阅与路由' : msg,
        };
      }
      return {
        checkedAt: new Date().toISOString(),
        hostKey: isLocalTarget ? 'local' : selectedHostKey,
        hosts,
        result: null,
        error: unsupported ? '该主机版本较旧，尚未支持事件订阅与路由' : msg,
      };
    }
  }

  async createEventSubscription(
    req: DesktopEventSubscriptionCreateRequestDto,
  ): Promise<EventSubscriptionRule> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const rule = await client.createEventSubscription(target, req.input);
      this.options.onStateChanged?.();
      return rule;
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const rule = await createPeerEventSubscription(reg, peer.id, req.input);
    this.options.onStateChanged?.();
    return rule;
  }

  async updateEventSubscription(
    req: DesktopEventSubscriptionUpdateRequestDto,
  ): Promise<EventSubscriptionRule> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const rule = await client.updateEventSubscription(target, req.ruleId, req.patch);
      this.options.onStateChanged?.();
      return rule;
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const rule = await updatePeerEventSubscription(reg, peer.id, req.ruleId, req.patch);
    this.options.onStateChanged?.();
    return rule;
  }

  async deleteEventSubscription(
    req: DesktopEventSubscriptionTargetRequestDto,
  ): Promise<{ deleted: boolean; ruleId: string }> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const res = await client.deleteEventSubscription(target, req.ruleId);
      this.options.onStateChanged?.();
      return res;
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const res = await deletePeerEventSubscription(reg, peer.id, req.ruleId);
    this.options.onStateChanged?.();
    return res;
  }

  async setEventSubscriptionEnabled(
    req: DesktopEventSubscriptionToggleRequestDto,
  ): Promise<EventSubscriptionRule> {
    const snap = await this.inspectRawAsync();
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      const rule = await client.setEventSubscriptionEnabled(target, req.ruleId, req.enabled);
      this.options.onStateChanged?.();
      return rule;
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    const rule = await setPeerEventSubscriptionEnabled(reg, peer.id, req.ruleId, req.enabled);
    this.options.onStateChanged?.();
    return rule;
  }

  async listEventDeliveries(
    req: DesktopEventDeliveriesQueryDto,
  ): Promise<EventDeliveriesListResult> {
    const snap = await this.inspectRawAsync();
    const opts = {
      ...(req.ruleId ? { ruleId: req.ruleId } : {}),
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
      ...(req.offset !== undefined ? { offset: req.offset } : {}),
    };
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      return await client.listEventDeliveries(target, opts);
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    return await fetchPeerEventDeliveries(reg, peer.id, opts);
  }

  async testEventSubscription(
    req: DesktopEventSubscriptionTestRequestDto,
  ): Promise<TestEventSubscriptionResult> {
    const snap = await this.inspectRawAsync();
    const opts = {
      dryRun: req.dryRun ?? true,
      ...(req.clientOperationId ? { clientOperationId: req.clientOperationId } : {}),
    };
    if (!req.hostKey || req.hostKey === 'local' || req.hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      return await client.testEventSubscription(target, req.ruleId, opts);
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(req.hostKey, { agentId: 'codex' });
    return await testPeerEventSubscription(reg, peer.id, req.ruleId, opts);
  }

  async getAttentionSnapshot(
    req?: DesktopAttentionSnapshotQueryDto,
  ): Promise<AttentionSnapshotResult> {
    const snap = await this.inspectRawAsync();
    const hostKey = req?.hostKey || 'local';
    if (hostKey === 'local' || hostKey === snap.hostId) {
      const { client, target } = await this.resolveLocalAdminTarget();
      return await client.getAttentionSnapshot(target, {
        includeRemote: req?.includeRemote ?? true,
      });
    }
    const reg = this.resolveUnifiedRegistry();
    const peer = reg.resolvePeer(hostKey, { agentId: 'codex' });
    return await fetchPeerAttentionSnapshot(reg, peer.id, {
      includeRemote: req?.includeRemote ?? false,
    });
  }

  private readonly eventRoutingTargetsCache = new Map<
    string,
    { fetchedAtMs: number; value: EventRoutingTargetsResult }
  >();
  private readonly eventRoutingTargetsInFlight = new Map<
    string,
    Promise<EventRoutingTargetsResult>
  >();

  async listEventRoutingTargets(options?: {
    hostKey?: string;
    force?: boolean;
  }): Promise<EventRoutingTargetsResult> {
    const hostKey = options?.hostKey || 'local';
    const cached = this.eventRoutingTargetsCache.get(hostKey);
    if (!options?.force && cached && Date.now() - cached.fetchedAtMs < 15_000) {
      return cached.value;
    }
    const inFlight = this.eventRoutingTargetsInFlight.get(hostKey);
    if (inFlight) return await inFlight;

    const promise = (async (): Promise<EventRoutingTargetsResult> => {
      const snap = await this.inspectRawAsync();
      let result: EventRoutingTargetsResult;
      if (hostKey === 'local' || hostKey === snap.hostId) {
        const { client, target } = await this.resolveLocalAdminTarget();
        result = await client.listEventRoutingTargets(target);
      } else {
        const reg = this.resolveUnifiedRegistry();
        const peer = reg.resolvePeer(hostKey, { agentId: 'codex' });
        result = await fetchPeerEventRoutingTargets(reg, peer.id);
      }
      this.eventRoutingTargetsCache.set(hostKey, { fetchedAtMs: Date.now(), value: result });
      return result;
    })();
    this.eventRoutingTargetsInFlight.set(hostKey, promise);
    try {
      return await promise;
    } finally {
      if (this.eventRoutingTargetsInFlight.get(hostKey) === promise) {
        this.eventRoutingTargetsInFlight.delete(hostKey);
      }
    }
  }

  async listEventTargetConversations(
    req: DesktopEventTargetConversationsQueryDto,
  ): Promise<readonly EventRoutingConversationOption[]> {
    const targets = await this.listEventRoutingTargets({ hostKey: req.ownerHostKey });
    if (req.targetHostId === 'self' || req.targetHostId === targets.hostId) {
      return targets.localConversations.filter((c) => c.agent === req.agent);
    }
    // Cross-host target selected: query conversations from that target host if reachable from manager
    const reg = this.resolveUnifiedRegistry();
    try {
      if (req.agent === 'easywork') {
        const ewPeer = reg
          .listPeers()
          .find(
            (p) =>
              p.agentId === 'easywork' &&
              p.authorizationStatus === 'authorized' &&
              p.target.hostId === req.targetHostId,
          );
        if (!ewPeer) return [];
        const ws = await fetchEasyWorkWorkspace(reg, ewPeer.id, {
          archived: 'active',
          threadsOnly: true,
          limit: 80,
        });
        return ws.threads.map((t) => ({
          agent: 'easywork' as const,
          id: t.id,
          title: t.title || t.id,
          projectId: t.projectId ?? null,
          ...(t.projectName ? { projectName: t.projectName } : {}),
          state: t.state || 'unknown',
          ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
        }));
      }
      const peer = reg
        .listPeers()
        .find(
          (p) =>
            p.agentId === 'codex' &&
            p.authorizationStatus === 'authorized' &&
            p.target.hostId === req.targetHostId,
        );
      if (!peer) return [];
      if (req.agent === 'codex') {
        const ws = await fetchPeerCodexWorkspace(reg, peer.id, {
          archived: 'active',
          threadsOnly: true,
          limit: 80,
        });
        return ws.threads.map((t) => ({
          agent: 'codex' as const,
          id: t.id,
          title: t.title || t.id,
          projectId: t.projectId ?? null,
          ...(t.projectName ? { projectName: t.projectName } : {}),
          state: t.state || 'unknown',
          ...(t.pinned === true ? { pinned: true } : {}),
          ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
        }));
      }
      const list = await listPeerAntigravityConversations(reg, peer.id, {
        archived: 'active',
        limit: 80,
      });
      return list.conversations.map((c) => ({
        agent: 'antigravity' as const,
        id: c.id,
        title: c.title || c.id,
        projectId: c.projectId ?? null,
        ...(c.projectName ? { projectName: c.projectName } : {}),
        state: c.runState || 'UNKNOWN',
        ...(c.pinned === true ? { pinned: true } : {}),
        ...(c.updateTime || c.lastActivityAt || c.createTime
          ? { updatedAt: c.updateTime ?? c.lastActivityAt ?? c.createTime }
          : {}),
      }));
    } catch {
      return [];
    }
  }
}
