import type {
  CreateEventSubscriptionInput,
  CreateScheduledTaskInput,
  AttentionSnapshotResult,
  EventDeliveriesListResult,
  EventRoutingConversationOption,
  EventRoutingTargetsResult,
  EventSubscriptionRule,
  EventSubscriptionsListResult,
  HubEventAgent,
  TestEventSubscriptionResult,
  UpdateEventSubscriptionInput,
  HostAccessGrantAgent,
  HostAccessGrantCreatedResult,
  HostAccessGrantDirection,
  HostAccessGrantSummary,
  HostAccessGrantType,
  HostLocalAdminBindingSummary,
  HostLocalAdminFileTransferConfigResult,
  HostLocalAdminMachineTarget,
  HostLocalAdminReceivedFileTransferItem,
  HostLocalAdminRevokeReceipt,
  HostLocalAdminUnknownReceipt,
  HostLifecycleIntent,
  HostLifecycleOperationReceipt,
  HostServiceState,
  NetworkMode,
  RelayRuntimeConfigSummary,
  RelayRuntimeStatus,
  ReportScheduledTaskRunInput,
  ScheduledTaskAgent,
  ScheduledTaskCalendarBlock,
  ScheduledTaskRecord,
  ScheduledTaskRunRecord,
  ScheduledTaskTriggerSource,
  UpdateScheduledTaskInput,
} from '@codex-manage/protocol';
import type {
  FrontmostAppContext,
  ImportFormat,
  InstalledLocalAppOption,
  PassphraseOptions,
  PasswordStrengthResult,
  RandomPasswordOptions,
  TotpCodeResult,
  VaultAppBinding,
  VaultCliAuditEntry,
  VaultHealthReport,
  VaultItemAgentAccess,
  VaultItemCategory,
  VaultItemSummary,
  VaultSettings,
  VaultUrlRule,
} from './vault-types.js';

export const IPC_CHANNELS = {
  openWindowsTitlebarMenu: 'hostDesktop:openWindowsTitlebarMenu',
  inspectInstallation: 'hostDesktop:inspectInstallation',
  planInstall: 'hostDesktop:planInstall',
  applyInstall: 'hostDesktop:applyInstall',
  uninstallHost: 'hostDesktop:uninstallHost',
  setListening: 'hostDesktop:setListening',
  setLoginAutostart: 'hostDesktop:setLoginAutostart',
  getOperation: 'hostDesktop:getOperation',
  discoverHosts: 'hostDesktop:discoverHosts',
  stopDiscovery: 'hostDesktop:stopDiscovery',
  probeManualHost: 'hostDesktop:probeManualHost',
  getPeersSnapshot: 'hostDesktop:getPeersSnapshot',
  pairHost: 'hostDesktop:pairHost',
  recoverPendingClaim: 'hostDesktop:recoverPendingClaim',
  verifyPeer: 'hostDesktop:verifyPeer',
  closePeerConnection: 'hostDesktop:closePeerConnection',
  forgetPeer: 'hostDesktop:forgetPeer',
  setPeerAlias: 'hostDesktop:setPeerAlias',
  listInboundBindings: 'hostDesktop:listInboundBindings',
  revokeInboundBinding: 'hostDesktop:revokeInboundBinding',
  getInboundRevokeReceipt: 'hostDesktop:getInboundRevokeReceipt',
  setInboundBindingAlias: 'hostDesktop:setInboundBindingAlias',
  updateInboundBindingExpiry: 'hostDesktop:updateInboundBindingExpiry',
  listAccessGrants: 'hostDesktop:listAccessGrants',
  copyAccessGrant: 'hostDesktop:copyAccessGrant',
  retryHostSync: 'hostDesktop:retryHostSync',
  createAccessGrant: 'hostDesktop:createAccessGrant',
  updateAccessGrantExpiry: 'hostDesktop:updateAccessGrantExpiry',
  revokeAccessGrant: 'hostDesktop:revokeAccessGrant',
  pruneAccessGrants: 'hostDesktop:pruneAccessGrants',
  copyTextToClipboard: 'hostDesktop:copyTextToClipboard',
  getDiagnostics: 'hostDesktop:getDiagnostics',
  exportDiagnostics: 'hostDesktop:exportDiagnostics',
  getDownloadsSnapshot: 'hostDesktop:getDownloadsSnapshot',
  openTrustedReleaseUrl: 'hostDesktop:openTrustedReleaseUrl',
  getUpdateState: 'hostDesktop:getUpdateState',
  checkForUpdates: 'hostDesktop:checkForUpdates',
  downloadUpdate: 'hostDesktop:downloadUpdate',
  cancelUpdateDownload: 'hostDesktop:cancelUpdateDownload',
  installDownloadedUpdate: 'hostDesktop:installDownloadedUpdate',
  recoverPendingUpdate: 'hostDesktop:recoverPendingUpdate',
  openUpdateDirectory: 'hostDesktop:openUpdateDirectory',
  getUpdateRecoveryPrompt: 'hostDesktop:getUpdateRecoveryPrompt',
  confirmRendererReady: 'hostDesktop:confirmRendererReady',
  rendererSurface: 'hostDesktop:rendererSurface',
  rescueAction: 'hostDesktop:rescueAction',
  rescueView: 'hostDesktop:rescueView',
  onUpdateStateChanged: 'hostDesktop:onUpdateStateChanged',
  onOpenDownloadsFocus: 'hostDesktop:onOpenDownloadsFocus',
  openEasyWorkEntry: 'hostDesktop:openEasyWorkEntry',
  openAntigravityApp: 'hostDesktop:openAntigravityApp',
  openLocalNetworkSettings: 'hostDesktop:openLocalNetworkSettings',
  getAntigravityGuide: 'hostDesktop:getAntigravityGuide',
  getAgentSetupGuide: 'hostDesktop:getAgentSetupGuide',
  getPeerAntigravityStatus: 'hostDesktop:getPeerAntigravityStatus',
  listPeerAntigravityConversations: 'hostDesktop:listPeerAntigravityConversations',
  sendPeerAntigravityMessage: 'hostDesktop:sendPeerAntigravityMessage',
  resolveAgentInstaller: 'hostDesktop:resolveAgentInstaller',
  getAgentInstallStates: 'hostDesktop:getAgentInstallStates',
  startAgentInstall: 'hostDesktop:startAgentInstall',
  cancelAgentInstall: 'hostDesktop:cancelAgentInstall',
  openAgentInstallerFile: 'hostDesktop:openAgentInstallerFile',
  openAgentOfficialPage: 'hostDesktop:openAgentOfficialPage',
  openInstalledAgentApp: 'hostDesktop:openInstalledAgentApp',
  getCompanionStatus: 'hostDesktop:getCompanionStatus',
  installCompanion: 'hostDesktop:installCompanion',
  getNetworkModeSnapshot: 'hostDesktop:getNetworkModeSnapshot',
  updateNetworkMode: 'hostDesktop:updateNetworkMode',
  generateRelayRoomSecret: 'hostDesktop:generateRelayRoomSecret',
  exportRelayInviteUri: 'hostDesktop:exportRelayInviteUri',
  parseRelayInviteUri: 'hostDesktop:parseRelayInviteUri',
  testRelayConnection: 'hostDesktop:testRelayConnection',
  listScheduledTasks: 'hostDesktop:listScheduledTasks',
  getScheduledTaskCalendar: 'hostDesktop:getScheduledTaskCalendar',
  createScheduledTask: 'hostDesktop:createScheduledTask',
  updateScheduledTask: 'hostDesktop:updateScheduledTask',
  deleteScheduledTask: 'hostDesktop:deleteScheduledTask',
  setScheduledTaskEnabled: 'hostDesktop:setScheduledTaskEnabled',
  runScheduledTask: 'hostDesktop:runScheduledTask',
  listScheduledTaskRuns: 'hostDesktop:listScheduledTaskRuns',
  reportScheduledTaskRun: 'hostDesktop:reportScheduledTaskRun',
  listEventSubscriptions: 'hostDesktop:listEventSubscriptions',
  createEventSubscription: 'hostDesktop:createEventSubscription',
  updateEventSubscription: 'hostDesktop:updateEventSubscription',
  deleteEventSubscription: 'hostDesktop:deleteEventSubscription',
  setEventSubscriptionEnabled: 'hostDesktop:setEventSubscriptionEnabled',
  listEventDeliveries: 'hostDesktop:listEventDeliveries',
  testEventSubscription: 'hostDesktop:testEventSubscription',
  getAttentionSnapshot: 'hostDesktop:getAttentionSnapshot',
  listEventRoutingTargets: 'hostDesktop:listEventRoutingTargets',
  listEventTargetConversations: 'hostDesktop:listEventTargetConversations',
  getUserSettings: 'hostDesktop:getUserSettings',
  updateUserSettings: 'hostDesktop:updateUserSettings',
  listAgentModelCatalogs: 'hostDesktop:listAgentModelCatalogs',
  getToolboxState: 'hostDesktop:getToolboxState',
  recordToolUsage: 'hostDesktop:recordToolUsage',
  toggleToolPin: 'hostDesktop:toggleToolPin',
  getFileTransferSnapshot: 'hostDesktop:getFileTransferSnapshot',
  pickLocalFilesForTransfer: 'hostDesktop:pickLocalFilesForTransfer',
  enqueueFileTransfers: 'hostDesktop:enqueueFileTransfers',
  enqueueClipboardFileTransfers: 'hostDesktop:enqueueClipboardFileTransfers',
  resumeFileTransfer: 'hostDesktop:resumeFileTransfer',
  cancelFileTransfer: 'hostDesktop:cancelFileTransfer',
  dismissFileTransferRecord: 'hostDesktop:dismissFileTransferRecord',
  getFileTransferSettings: 'hostDesktop:getFileTransferSettings',
  pickFileTransferDirectory: 'hostDesktop:pickFileTransferDirectory',
  updateFileTransferSettings: 'hostDesktop:updateFileTransferSettings',
  openLocalTransferPath: 'hostDesktop:openLocalTransferPath',
  onFileTransferStateChanged: 'hostDesktop:onFileTransferStateChanged',
  onOpenToolFocus: 'hostDesktop:onOpenToolFocus',
  // Password Vault (main window)
  vaultGetSnapshot: 'hostDesktop:vaultGetSnapshot',
  vaultInitialize: 'hostDesktop:vaultInitialize',
  vaultUnlock: 'hostDesktop:vaultUnlock',
  vaultUnlockSessionBiometric: 'hostDesktop:vaultUnlockSessionBiometric',
  vaultLock: 'hostDesktop:vaultLock',
  vaultChangeMasterPassword: 'hostDesktop:vaultChangeMasterPassword',
  vaultUpsertItem: 'hostDesktop:vaultUpsertItem',
  vaultDeleteItem: 'hostDesktop:vaultDeleteItem',
  vaultRestoreItem: 'hostDesktop:vaultRestoreItem',
  vaultPurgeItem: 'hostDesktop:vaultPurgeItem',
  vaultToggleFavorite: 'hostDesktop:vaultToggleFavorite',
  vaultSetItemAgentAccess: 'hostDesktop:vaultSetItemAgentAccess',
  vaultClearCliApprovals: 'hostDesktop:vaultClearCliApprovals',
  vaultRevealSecret: 'hostDesktop:vaultRevealSecret',
  vaultGetTotp: 'hostDesktop:vaultGetTotp',
  vaultCopyField: 'hostDesktop:vaultCopyField',
  vaultClearClipboardNow: 'hostDesktop:vaultClearClipboardNow',
  vaultGeneratePassword: 'hostDesktop:vaultGeneratePassword',
  vaultGeneratePassphrase: 'hostDesktop:vaultGeneratePassphrase',
  vaultEstimateStrength: 'hostDesktop:vaultEstimateStrength',
  vaultUpdateSettings: 'hostDesktop:vaultUpdateSettings',
  vaultImportFromFile: 'hostDesktop:vaultImportFromFile',
  vaultExportEncryptedBackup: 'hostDesktop:vaultExportEncryptedBackup',
  vaultRestoreEncryptedBackup: 'hostDesktop:vaultRestoreEncryptedBackup',
  vaultGetAutofillStatus: 'hostDesktop:vaultGetAutofillStatus',
  vaultOpenAccessibilitySettings: 'hostDesktop:vaultOpenAccessibilitySettings',
  vaultRegisterNativeMessaging: 'hostDesktop:vaultRegisterNativeMessaging',
  vaultUnregisterNativeMessaging: 'hostDesktop:vaultUnregisterNativeMessaging',
  vaultCreatePairingCode: 'hostDesktop:vaultCreatePairingCode',
  vaultRevokeBrowserClient: 'hostDesktop:vaultRevokeBrowserClient',
  vaultTriggerQuickFill: 'hostDesktop:vaultTriggerQuickFill',
  vaultListInstalledApps: 'hostDesktop:vaultListInstalledApps',
  vaultPickLocalApp: 'hostDesktop:vaultPickLocalApp',
  onVaultStateChanged: 'hostDesktop:onVaultStateChanged',
  onOpenVaultGenerator: 'hostDesktop:onOpenVaultGenerator',
  onAgentInstallStateChanged: 'hostDesktop:onAgentInstallStateChanged',
  onStateChanged: 'hostDesktop:onStateChanged',
} as const;

export const WINDOWS_TITLEBAR_MENUS = {
  file: '文件',
  edit: '编辑',
  view: '视图',
  help: '帮助',
} as const;

export type WindowsTitlebarMenu = keyof typeof WINDOWS_TITLEBAR_MENUS;

export type InstallableAgentId = 'codex' | 'antigravity' | 'easywork';

export type AgentSetupStage = 'not_installed' | 'needs_config' | 'ready';

export interface AgentSetupCheckDto {
  label: string;
  ok: boolean;
  detail: string;
  action?: 'sync_companion' | 'install_host';
}

export interface AgentSetupGuideDto {
  agentId: InstallableAgentId;
  displayName: string;
  installed: boolean;
  configured: boolean;
  ready: boolean;
  stage: AgentSetupStage;
  statusLabel: string;
  summary: string;
  targetAppName: string;
  promptTitle: string;
  agentPrompt: string;
  steps: readonly string[];
  checks: readonly AgentSetupCheckDto[];
}

export type AgentInstallPhase =
  'idle' | 'resolving' | 'downloading' | 'verifying' | 'completed' | 'error';

export interface AgentInstallStateDto {
  agentId: InstallableAgentId;
  displayName: string;
  phase: AgentInstallPhase;
  version?: string;
  filename?: string;
  sizeBytes?: number;
  supportsDirectDownload: boolean;
  officialPageUrl: string;
  platformLabel: string;
  percent: number;
  transferredBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  savedFilename?: string;
  errorMessage?: string;
}

export type PeerPlatform = 'darwin' | 'win32' | 'linux' | 'unknown';

export interface PeerAntigravitySummaryDto {
  mode?: 'machine-v2' | 'bound-v1';
  ready: boolean;
  phase: 'idle' | 'running' | 'unknown';
  conversationCount?: number;
  conversationId?: string | null;
  checkedAt?: string;
}

export interface PeerAntigravityConversationDto {
  id: string;
  title: string;
  runState: string;
  archived?: boolean;
  summary?: string;
  projectId?: string;
  createTime?: string;
  updateTime?: string;
}

export interface PeerAntigravityConversationsDto {
  peerId: string;
  hostId: string;
  name: string;
  endpointUsed: string;
  mode: 'machine-v2' | 'bound-v1';
  ready: boolean;
  phase: 'idle' | 'running' | 'unknown';
  updatedAt: string | null;
  conversationId: string | null;
  conversations: readonly PeerAntigravityConversationDto[];
}

export interface PeerAntigravitySendInput {
  hostId: string;
  action: 'create' | 'send';
  conversationId?: string;
  title?: string;
  asUser?: boolean;
  text: string;
  waitForCompletion?: boolean;
}

export interface PeerAntigravitySendResultDto {
  operationId: string;
  hostId: string;
  action: 'create' | 'send';
  conversationId: string | null;
  endpointUsed: string;
  reusedExisting: boolean;
  state: string;
  outcome?: 'completed' | 'failed' | 'interrupted';
  reply?: string;
  finishedAt?: string;
}

export type PeerDiscoveryStatus = 'discovered' | 'manual' | 'saved';
export type PeerReachabilityStatus =
  | 'reachable'
  | 'unreachable'
  | 'timeout'
  | 'permission_denied'
  | 'tls_mismatch'
  | 'target_mismatch'
  | 'config_invalid'
  | 'unknown';
export type PeerConnectionStatus = 'connected' | 'disconnected' | 'connecting' | 'error';
export type PeerAuthorizationStatus =
  | 'unpaired'
  | 'pending_verification'
  | 'authorized'
  | 'credentials_rejected'
  | 'forbidden'
  | 'revoked';

export interface PeerRouteDto {
  kind: 'lan' | 'tailscale' | 'manual';
  endpoint: string;
  interfaceName?: string;
  lastVerifiedAt?: string;
  active: boolean;
}

export interface PeerRelayRouteDto {
  relayUrl: string;
  roomId: string;
  configRevision: number;
  active: boolean;
  lastVerifiedAt?: string;
}

export interface NetworkModeSnapshotDto {
  config: RelayRuntimeConfigSummary;
  hostStatus: RelayRuntimeStatus | null;
  hostSynced: boolean;
  hostNotice?: string;
  p2pGateStatus: 'disabled_pending_gate';
}

export interface UpdateNetworkModeInputDto {
  expectedRevision: number;
  networkMode: NetworkMode;
  relayUrl?: string | null;
  roomSecret?: string | null;
  accessToken?: string | null;
  inviteUri?: string;
  allowLoopbackHttp?: boolean;
  allowPrivateHttps?: boolean;
}

export interface RelayInviteUriResultDto {
  inviteUri: string;
  relayUrl: string;
  roomId: string;
  hasAccessToken: boolean;
}

export interface RelayConnectionTestInputDto {
  relayUrl?: string;
  roomSecret?: string;
  accessToken?: string;
  allowLoopbackHttp?: boolean;
  allowPrivateHttps?: boolean;
}

export interface RelayConnectionTestResultDto {
  ok: boolean;
  relayUrl: string;
  roomId?: string;
  latencyMs: number;
  onlinePeerCount: number;
  requiresAccessToken?: boolean;
  stunEnabled?: boolean;
  errorCode?: string;
  message: string;
}

export interface PeerAuthorizationMetaDto {
  grantType?: HostAccessGrantType;
  grantId?: string;
  grantLabel?: string;
  direction?: HostAccessGrantDirection;
  allowedAgents?: readonly HostAccessGrantAgent[];
  expiresAt?: string | null;
}

export interface PeerReciprocalOutcomeDto {
  status: 'completed' | 'fallback_unidirectional' | 'unknown';
  message: string;
}

export interface PeerComputerDto {
  id: string;
  agentId: 'codex' | 'easywork';
  name: string;
  alias?: string;
  platform?: PeerPlatform;
  isLocalMachine?: boolean;
  supportsAntigravity?: boolean;
  antigravity?: PeerAntigravitySummaryDto;
  authorizationMeta?: PeerAuthorizationMetaDto;
  reciprocalOutcome?: PeerReciprocalOutcomeDto;
  target: HostLocalAdminMachineTarget;
  connectionMode: 'host-key' | 'automatic' | 'easywork-native';
  easyWorkPairing?: 'automatic' | 'code';
  fingerprint: string;
  trustedFingerprint?: string;
  certificateChanged: boolean;
  routes: readonly PeerRouteDto[];
  relayRoute?: PeerRelayRouteDto;
  discoveryStatus: PeerDiscoveryStatus;
  reachabilityStatus: PeerReachabilityStatus;
  connectionStatus: PeerConnectionStatus;
  authorizationStatus: PeerAuthorizationStatus;
  devicePublicKeySha256?: string;
  pendingClaim?: {
    publicKeySha256: string;
    startedAt: string;
    reason: string;
  };
  capabilities: readonly string[];
  lastVerifiedAt?: string;
  lastError?: string;
  lastErrorCode?: string;
}

export interface DiscoverySessionDto {
  scanning: boolean;
  generation: number;
  permissionStatus: 'granted' | 'policy_denied' | 'unknown';
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  candidates: readonly PeerComputerDto[];
}

export interface LocalInstallationDto {
  /** Installed Host package, independent of the manager version. */
  hostVersion?: string | null;
  programSyncNotice?: string;
  installFailureCode?: string;
  platform: string;
  arch: string;
  serviceLabel: string;
  state: HostServiceState;
  installed: boolean;
  running: boolean;
  pid: number | null;
  hostId: string | null;
  hostName: string;
  httpPort: number;
  discoveryPort: number | null;
  discoveryFingerprint: string | null;
  certificateStatus: 'valid' | 'missing' | 'incomplete';
  localAdminAvailable: boolean;
  loginAutostartRegistered: boolean;
  intent: HostLifecycleIntent;
  autostartMode:
    'system-managed-autostart' | 'session-only' | 'stopped-autostart-suspended' | 'stopped';
  httpsEndpoints: readonly string[];
  f74ResponsesProxy: {
    enabled: boolean;
    port: number | null;
  };
  readiness: {
    codexDesktop: { ready: boolean; detail: string };
    easyWork: {
      detected: boolean;
      lanListening?: boolean;
      endpoint?: string | null;
      detail: string;
    };
    antigravity: {
      installed?: boolean;
      configured: boolean;
      sidecarReady: boolean;
      detail: string;
    };
  };
  bonjourPhase: string | null;
  warnings: readonly string[];
  checkedAt: string;
}

export interface InboundBindingViewDto extends HostLocalAdminBindingSummary {
  alias?: string;
}

export interface InboundBindingsSnapshotDto {
  supported: boolean;
  stale: boolean;
  legacyNotice?: string;
  checkedAt: string | null;
  bindings: readonly InboundBindingViewDto[];
  error?: string;
}

export interface CreateAccessGrantInputDto {
  grantType: HostAccessGrantType;
  allowedAgents: readonly HostAccessGrantAgent[];
  direction?: HostAccessGrantDirection;
  label?: string;
  accessExpiresAt?: string | null;
  claimExpiresAt?: string | null;
  maxClaims?: number | null;
}

export interface AccessGrantsSnapshotDto {
  supported: boolean;
  reciprocalSupported?: boolean;
  stale: boolean;
  legacyNotice?: string;
  checkedAt: string | null;
  grants: readonly (HostAccessGrantSummary & { codeSaved?: boolean })[];
  syncNotice?: string;
  canRetrySync?: boolean;
  error?: string;
}

export type HostAccessGrantCreatedDto = HostAccessGrantCreatedResult & { codeSaved: boolean };
export type {
  HostAccessGrantAgent,
  HostAccessGrantDirection,
  HostAccessGrantSummary,
  HostAccessGrantType,
};

export interface DiagnosticEntryDto {
  id: string;
  timestamp: string;
  scope: string;
  stage: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  targetHostId?: string;
  operationId?: string;
}

export interface DownloadAssetCardDto {
  id: string;
  platform: 'darwin' | 'win32';
  arch: 'arm64' | 'x64';
  label: string;
  kind: 'dmg' | 'setup-exe' | 'host-connect-zip';
  filename: string;
  url: string;
  sizeBytes: number;
  sha256: string;
  verified: boolean;
  currentPlatformMatch: boolean;
}

export type DesktopUpdateStatus =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'canceling'
  | 'verifying'
  | 'downloaded'
  | 'installing'
  | 'error';

export type DesktopUpdateDeliveryMode = 'in_app' | 'manual_only' | 'unsupported_platform';

export interface DesktopUpdateProgressDto {
  percent: number;
  transferredBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
}

export interface DesktopUpdateAvailableDto {
  version: string;
  tag: string;
  channel: 'stable' | 'beta';
  sequence: number;
  publishedAt: string;
  expiresAt: string;
  releaseNotes: string;
  deliveryMode: DesktopUpdateDeliveryMode;
  assetFilename?: string;
  assetKind?: 'dmg' | 'darwin-zip' | 'setup-exe' | 'host-connect-zip';
  assetSizeBytes?: number;
  assetSha256?: string;
  releasePageUrl: string;
  manualFallbackUrl?: string;
  signedByIdentity?: string;
}

export type DesktopUpdateRecoveryKind =
  'cleanup-pending' | 'interrupted-recovery' | 'metadata-invalid' | 'retry-update';

export interface DesktopUpdateTransactionNoticeDto {
  outcome: 'succeeded' | 'failed' | 'outcome-unknown';
  fromVersion: string;
  targetVersion: string;
  observedAt: string;
  message: string;
  recoveryKind?: DesktopUpdateRecoveryKind;
  reasonCode?: string;
}

export interface DesktopUpdateRecoveryResultDto {
  resolved: boolean;
  relaunchPending?: boolean;
  canResetRecord?: boolean;
  reason?: string;
  message: string;
  agentPrompt?: string;
  state: DesktopUpdateStateDto;
}

export interface DesktopUpdateStateDto {
  status: DesktopUpdateStatus;
  currentVersion: string;
  channel: 'stable' | 'beta';
  feedConfigured: boolean;
  checkedAt?: string;
  lastVerifiedAt?: string;
  available?: DesktopUpdateAvailableDto;
  progress?: DesktopUpdateProgressDto;
  installReady: boolean;
  stagedFileVerified: boolean;
  /** Independently computed SHA-256 of the actual bytes staged on disk by this app. */
  stagedFileSha256?: string;
  installBlockedReason?: string;
  errorCode?: string;
  errorKind?: 'transient' | 'trust' | 'integrity' | 'environment' | 'install';
  errorMessage?: string;
  releasePageUrl?: string;
  manualFallbackUrl?: string;
  reconciledNotice?: DesktopUpdateTransactionNoticeDto;
}

export interface DownloadsSnapshotDto {
  appVersion: string;
  channel: 'stable' | 'beta';
  manifestVerified: boolean;
  manifestTag: string;
  manifestSequence: number;
  manifestKeyId: string;
  publishedAt: string;
  expiresAt: string;
  lastVerifiedAt?: string;
  releasePageUrl?: string;
  releaseNotes: string;
  assets: readonly DownloadAssetCardDto[];
  hostBundleStatus: {
    installed: boolean;
    currentVersion: string;
    rollbackAvailable: boolean;
    rollbackNote: string;
  };
  verificationError?: string;
}

export interface PairHostInput {
  peerId: string;
  endpoint?: string;
  transport?: 'direct' | 'relay';
  expectedFingerprint: string;
  outOfBandVerified?: boolean;
  hostKey?: string;
  easyWorkCode?: string;
  mode: 'host-key' | 'automatic';
  alias?: string;
  /** Strictly requires explicit `true` from visible UI consent to execute reciprocal pairing. */
  acceptReciprocal?: boolean;
}

export interface InstallPlanDto {
  action: 'takeover' | 'fresh-install';
  platform: string;
  arch: string;
  summary: string;
  steps: readonly string[];
  preservesExistingIdentity: boolean;
  warnings: readonly string[];
}

export interface CompanionSkillTargetStatusDto {
  id: 'codex' | 'antigravity' | 'claude' | 'agents';
  label: string;
  rootDir: string;
  targetDir: string;
  rootExists: boolean;
  shouldManage: boolean;
  installed: boolean;
  upToDate: boolean;
  conflict?: boolean;
  installedDigest: string | null;
  installedVersion: string | null;
}

export interface CompanionStatusDto {
  sourceAvailable: boolean;
  sourceDir: string | null;
  bundledVersion: string | null;
  bundledCliSha256: string | null;
  bundledSkillDigest: string | null;
  cli: {
    shimPath: string;
    runtimePath: string;
    installed: boolean;
    upToDate: boolean;
    pointsToDevWorktree: boolean;
    onPath: boolean;
    installedSha256: string | null;
    installedVersion?: string | null;
  };
  skills: readonly CompanionSkillTargetStatusDto[];
  needsSync: boolean;
  canAutoSync?: boolean;
  summary: string;
}

export interface CompanionInstallResultDto {
  status: CompanionStatusDto;
  changedCli: boolean;
  updatedSkills: readonly ('codex' | 'antigravity' | 'claude' | 'agents')[];
}

export interface ScheduledTaskHostSummaryDto {
  /** 'local' for this computer's Host, or unified peerId for a paired remote Host. */
  hostKey: string;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  supported: boolean;
  reachable: boolean;
  syncing?: boolean;
  error?: string;
}

export interface DesktopScheduledTaskDto {
  hostKey: string;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  task: ScheduledTaskRecord;
}

export interface DesktopScheduledTaskCalendarBlockDto {
  hostKey: string;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  block: ScheduledTaskCalendarBlock;
}

export interface DesktopScheduledTasksSnapshotDto {
  checkedAt: string;
  hosts: readonly ScheduledTaskHostSummaryDto[];
  tasks: readonly DesktopScheduledTaskDto[];
}

export interface DesktopScheduledTaskCalendarSnapshotDto {
  checkedAt: string;
  range: 'day' | 'week' | 'month';
  from: string;
  to: string;
  hosts: readonly ScheduledTaskHostSummaryDto[];
  blocks: readonly DesktopScheduledTaskCalendarBlockDto[];
}

export interface DesktopScheduledTaskCreateRequestDto {
  hostKey: string;
  input: CreateScheduledTaskInput;
}

export interface DesktopScheduledTaskUpdateRequestDto {
  hostKey: string;
  scheduleId: string;
  input: UpdateScheduledTaskInput;
}

export interface DesktopScheduledTaskTargetRequestDto {
  hostKey: string;
  scheduleId: string;
}

export interface DesktopScheduledTaskToggleRequestDto {
  hostKey: string;
  scheduleId: string;
  enabled: boolean;
}

export interface DesktopScheduledTaskRunRequestDto {
  hostKey: string;
  scheduleId: string;
  clientOperationId?: string;
  triggerSource?: ScheduledTaskTriggerSource;
}

export interface DesktopScheduledTaskRunsRequestDto {
  hostKey: string;
  scheduleId: string;
  limit?: number;
}

export interface DesktopScheduledTaskReportRequestDto {
  hostKey: string;
  report: ReportScheduledTaskRunInput;
}

export interface DesktopScheduledTaskCalendarQueryDto {
  hostKey?: string;
  range: 'day' | 'week' | 'month';
  date?: string;
  includePaused?: boolean;
  /** When true, re-probe remote peers that were recently marked offline/unreachable. */
  force?: boolean;
}

export interface DesktopEventSubscriptionHostSummaryDto {
  hostKey: string;
  hostId: string;
  hostName: string;
  isLocal: boolean;
  supported: boolean;
  reachable: boolean;
  activeAttentionCount: number;
  error?: string;
}

export interface DesktopEventSubscriptionsSnapshotDto {
  checkedAt: string;
  hostKey: string;
  hosts: readonly DesktopEventSubscriptionHostSummaryDto[];
  result: EventSubscriptionsListResult | null;
  error?: string;
}

export interface DesktopEventSubscriptionCreateRequestDto {
  hostKey: string;
  input: CreateEventSubscriptionInput;
}

export interface DesktopEventSubscriptionUpdateRequestDto {
  hostKey: string;
  ruleId: string;
  patch: UpdateEventSubscriptionInput;
}

export interface DesktopEventSubscriptionTargetRequestDto {
  hostKey: string;
  ruleId: string;
}

export interface DesktopEventSubscriptionToggleRequestDto {
  hostKey: string;
  ruleId: string;
  enabled: boolean;
}

export interface DesktopEventDeliveriesQueryDto {
  hostKey: string;
  ruleId?: string;
  limit?: number;
  offset?: number;
}

export interface DesktopEventSubscriptionTestRequestDto {
  hostKey: string;
  ruleId: string;
  dryRun?: boolean;
  clientOperationId?: string;
}

export interface DesktopAttentionSnapshotQueryDto {
  hostKey?: string;
  includeRemote?: boolean;
}

export interface DesktopEventTargetConversationsQueryDto {
  /** Rule-hosting host key ('local' or peer id) */
  ownerHostKey: string;
  /** Target handler hostId ('self' or exact target hostId) */
  targetHostId: string;
  agent: HubEventAgent;
}

export type DefaultModelAgentId = 'antigravity' | 'codex' | 'easywork';

export interface AgentDefaultModelConfigDto {
  model: string | null;
  effort: string | null;
}

export interface DefaultModelsSettingsDto {
  antigravity: AgentDefaultModelConfigDto;
  codex: AgentDefaultModelConfigDto;
  easywork: AgentDefaultModelConfigDto;
}

export interface FileTransferUserSettingsDto {
  receiveDirectory: string | null;
}

export interface UserSettingsDto {
  schemaVersion: 1;
  updatedAt: string;
  defaultModels: DefaultModelsSettingsDto;
  fileTransfer: FileTransferUserSettingsDto;
}

export interface UserSettingsSnapshotDto {
  settings: UserSettingsDto;
  settingsFileLabel: string;
}

export interface UpdateUserSettingsInputDto {
  defaultModels?: Partial<
    Record<DefaultModelAgentId, { model?: string | null; effort?: string | null }>
  >;
  fileTransfer?: {
    receiveDirectory?: string | null;
  };
}

export type DesktopToolIdDto = 'file-transfer' | 'password-vault';

export interface VaultClipboardStatusDto {
  active: boolean;
  label?: string;
  expiresAt?: string;
}

export interface VaultBrowserPairingDto {
  clientId: string;
  browserName: string;
  createdAt: string;
  lastUsedAt?: string | undefined;
}

export interface VaultNativeMessagingBrowserStatusDto {
  browserId: 'chrome' | 'edge' | 'brave' | 'arc' | 'firefox';
  label: string;
  registered: boolean;
  manifestPath: string;
}

export interface VaultAutofillStatusDto {
  platform: 'darwin' | 'win32' | 'other';
  helperAvailable: boolean;
  accessibilityTrusted: boolean | null;
  quickFillShortcut: string;
  quickFillRegistered: boolean;
  nmProxyInstalled: boolean;
  nmProxyPath: string | null;
  extensionDirPath: string;
  browsers: readonly VaultNativeMessagingBrowserStatusDto[];
  pairedClients: readonly VaultBrowserPairingDto[];
  pendingPairingCode?: {
    code: string;
    expiresAt: string;
  } | null;
}

export interface VaultCliStatusDto {
  running: boolean;
  endpoint: string | null;
  activeApprovalsCount: number;
}

export interface VaultSnapshotDto {
  initialized: boolean;
  locked: boolean;
  canBiometricReunlock: boolean;
  biometricSupported: boolean;
  vaultFileLabel: string;
  itemCount: number;
  settings: VaultSettings;
  items: readonly VaultItemSummary[];
  health: VaultHealthReport;
  clipboard: VaultClipboardStatusDto;
  autofill: VaultAutofillStatusDto;
  cliStatus: VaultCliStatusDto;
  recentCliAudit: readonly VaultCliAuditEntry[];
}

export interface VaultUpsertItemInputDto {
  id?: string | undefined;
  category: VaultItemCategory;
  title: string;
  favorite?: boolean | undefined;
  username: string;
  password: string;
  totpSecret?: string | undefined;
  urls: VaultUrlRule[];
  apps: VaultAppBinding[];
  autoTypeSequence?: string | undefined;
  notes?: string | undefined;
  tags?: string[] | undefined;
  agentAccess?: VaultItemAgentAccess | undefined;
}

export interface VaultRevealedSecretDto {
  id: string;
  password: string;
  totpSecret?: string | undefined;
  notes: string;
  passwordHistory: ReadonlyArray<{ password: string; changedAt: string }>;
}

export interface VaultImportResultDto {
  canceled?: boolean | undefined;
  detectedFormat?: string | undefined;
  importedCount: number;
  skipped: number;
  snapshot: VaultSnapshotDto;
}

export type VaultCopyFieldKind = 'username' | 'password' | 'totp';

export interface QuickFillContextDto {
  locked: boolean;
  initialized: boolean;
  canBiometricReunlock: boolean;
  frontmost: FrontmostAppContext | null;
  matchedIds: readonly string[];
  items: readonly VaultItemSummary[];
}

export interface QuickFillExecuteInputDto {
  itemId: string;
  mode: 'sequence' | 'username-only' | 'password-only' | 'totp-only' | 'copy-password';
}

export interface QuickFillExecuteResultDto {
  ok: boolean;
  fallbackCopied?: boolean | undefined;
  errorCode?: string | undefined;
  message: string;
}

export interface VaultPickLocalAppResultDto {
  canceled: boolean;
  app?: InstalledLocalAppOption | undefined;
  errorMessage?: string | undefined;
}

export const QUICK_FILL_IPC_CHANNELS = {
  getContext: 'hostDesktopQuickFill:getContext',
  unlockWithPassword: 'hostDesktopQuickFill:unlockWithPassword',
  unlockWithBiometric: 'hostDesktopQuickFill:unlockWithBiometric',
  execute: 'hostDesktopQuickFill:execute',
  dismiss: 'hostDesktopQuickFill:dismiss',
  openMainWindow: 'hostDesktopQuickFill:openMainWindow',
  onContextUpdated: 'hostDesktopQuickFill:onContextUpdated',
} as const;

export interface QuickFillApi {
  getContext: () => Promise<QuickFillContextDto>;
  unlockWithPassword: (masterPassword: string) => Promise<QuickFillContextDto>;
  unlockWithBiometric: () => Promise<QuickFillContextDto>;
  execute: (input: QuickFillExecuteInputDto) => Promise<QuickFillExecuteResultDto>;
  dismiss: () => Promise<void>;
  openMainWindow: () => Promise<void>;
  onContextUpdated: (listener: (ctx: QuickFillContextDto) => void) => () => void;
}

export interface ToolboxRecentToolEntryDto {
  toolId: DesktopToolIdDto;
  lastUsedAt: string;
  useCount: number;
}

export interface ToolboxStateDto {
  recentTools: readonly ToolboxRecentToolEntryDto[];
  pinnedTools: readonly DesktopToolIdDto[];
  lastFileTransferPeerId?: string;
}

export type OutgoingFileTransferStatus =
  | 'queued'
  | 'hashing'
  | 'preparing'
  | 'uploading'
  | 'verifying'
  | 'completed'
  | 'interrupted'
  | 'failed'
  | 'cancelled'
  | 'outcome-unknown';

export interface OutgoingFileTransferItemDto {
  operationId: string;
  peerId: string;
  hostId: string;
  peerName: string;
  name: string;
  sizeBytes: number;
  sentBytes: number;
  bytesPerSecond: number;
  progress: number;
  status: OutgoingFileTransferStatus;
  protocol: 'resumable-upload-v1' | 'legacy-file-transfer-v1';
  transportLabel?: string;
  endpointUsed?: string;
  destinationPath?: string;
  error?: string;
  canResume: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FileTransferSettingsSnapshotDto {
  effectiveDirectory: string;
  configuredDirectory: string | null;
  defaultDirectory: string;
  overriddenByEnv: boolean;
  writable: boolean;
  hostSupported: boolean;
  hostSynced: boolean;
  hostRunning: boolean;
  syncNote?: string;
  error?: string;
  checkedAt: string;
}

export type ReceivedFileTransferItemDto = HostLocalAdminReceivedFileTransferItem;

export interface FileTransferSnapshotDto {
  checkedAt: string;
  outgoing: readonly OutgoingFileTransferItemDto[];
  received: readonly ReceivedFileTransferItemDto[];
  receivedSupported: boolean;
  receivedError?: string;
  settings: FileTransferSettingsSnapshotDto;
  lastPeerId?: string;
}

export interface EnqueueFileTransferSkippedDto {
  name: string;
  reason: string;
}

export interface EnqueueFileTransfersResultDto {
  enqueuedCount: number;
  skipped: readonly EnqueueFileTransferSkippedDto[];
  clipboardEmpty?: boolean;
  sourceLabel?: string;
  snapshot: FileTransferSnapshotDto;
}

export type { HostLocalAdminFileTransferConfigResult };

export interface AgentModelOptionDto {
  id: string;
  name: string;
  isDefault: boolean;
  defaultEffort: string | null;
  supportedEfforts: readonly string[];
  providerId?: string;
}

export interface AgentModelCatalogDto {
  agent: DefaultModelAgentId;
  available: boolean;
  sourceLabel: string | null;
  sourceHostId: string | null;
  models: readonly AgentModelOptionDto[];
  checkedAt: string;
  error?: string;
}

export interface AgentModelCatalogsSnapshotDto {
  checkedAt: string;
  antigravity: AgentModelCatalogDto;
  codex: AgentModelCatalogDto;
  easywork: AgentModelCatalogDto;
}

export type RendererSurface = 'app' | 'rescue' | 'failed';
export type RescueAction =
  | 'check'
  | 'download'
  | 'install'
  | 'cancel'
  | 'later'
  | 'release'
  | 'copy'
  | 'directory'
  | 'reload'
  | 'quit';

/** Only display data crosses the rescue bridge. URLs, paths and raw exceptions stay in main. */
export interface RescueView {
  heading: string;
  guidance: string;
  status: string;
  description: string;
  tone: 'info' | 'success' | 'error';
  progress?: number | null;
  diagnostic: string;
  feedback: string;
  releaseLabel: string;
  actions: { id: RescueAction; label: string; primary?: boolean }[];
}

export interface HostDesktopApi {
  readonly platform: string;
  openWindowsTitlebarMenu: (menu: WindowsTitlebarMenu, x: number, y: number) => Promise<void>;
  inspectInstallation: () => Promise<LocalInstallationDto>;
  planInstall: () => Promise<InstallPlanDto>;
  applyInstall: (options: {
    hostName?: string;
    loginAutostartPreference: boolean;
  }) => Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }>;
  uninstallHost: (options: {
    purgeState: boolean;
  }) => Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }>;
  setListening: (
    enabled: boolean,
  ) => Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }>;
  setLoginAutostart: (
    enabled: boolean,
  ) => Promise<{ installation: LocalInstallationDto; receipt: HostLifecycleOperationReceipt }>;
  getOperation: (operationId: string) => Promise<HostLifecycleOperationReceipt | null>;
  discoverHosts: (options?: { durationMs?: number }) => Promise<DiscoverySessionDto>;
  stopDiscovery: () => Promise<DiscoverySessionDto>;
  probeManualHost: (httpsUrl: string) => Promise<PeerComputerDto>;
  getPeersSnapshot: () => Promise<{
    discovery: DiscoverySessionDto;
    peers: readonly PeerComputerDto[];
  }>;
  pairHost: (input: PairHostInput) => Promise<PeerComputerDto>;
  recoverPendingClaim: (input: { peerId: string; hostKey: string }) => Promise<PeerComputerDto>;
  verifyPeer: (peerId: string) => Promise<PeerComputerDto>;
  closePeerConnection: (peerId: string) => Promise<PeerComputerDto>;
  forgetPeer: (peerId: string) => Promise<{ removed: boolean }>;
  setPeerAlias: (peerId: string, alias: string) => Promise<PeerComputerDto>;
  listInboundBindings: () => Promise<InboundBindingsSnapshotDto>;
  revokeInboundBinding: (input: {
    publicKeySha256: string;
    clientOperationId: string;
  }) => Promise<{ receipt: HostLocalAdminRevokeReceipt; snapshot: InboundBindingsSnapshotDto }>;
  getInboundRevokeReceipt: (
    clientOperationId: string,
  ) => Promise<HostLocalAdminRevokeReceipt | HostLocalAdminUnknownReceipt>;
  setInboundBindingAlias: (
    publicKeySha256: string,
    alias: string,
  ) => Promise<InboundBindingsSnapshotDto>;
  updateInboundBindingExpiry: (input: {
    publicKeySha256: string;
    expiresAt: string;
  }) => Promise<{ binding: HostLocalAdminBindingSummary; snapshot: InboundBindingsSnapshotDto }>;
  listAccessGrants: () => Promise<AccessGrantsSnapshotDto>;
  copyAccessGrant: (grantId: string) => Promise<void>;
  retryHostSync: () => Promise<void>;
  createAccessGrant: (
    input: CreateAccessGrantInputDto,
  ) => Promise<{ created: HostAccessGrantCreatedDto; snapshot: AccessGrantsSnapshotDto }>;
  updateAccessGrantExpiry: (input: {
    grantId: string;
    accessExpiresAt: string;
  }) => Promise<{ grant: HostAccessGrantSummary; snapshot: AccessGrantsSnapshotDto }>;
  revokeAccessGrant: (
    grantId: string,
  ) => Promise<{ grant: HostAccessGrantSummary; snapshot: AccessGrantsSnapshotDto }>;
  pruneAccessGrants: () => Promise<{ removedCount: number; snapshot: AccessGrantsSnapshotDto }>;
  copyTextToClipboard: (text: string) => Promise<{ copied: boolean }>;
  getDiagnostics: () => Promise<readonly DiagnosticEntryDto[]>;
  exportDiagnostics: () => Promise<{
    exported: boolean;
    count: number;
    redacted: true;
    filename: string;
  }>;
  getDownloadsSnapshot: () => Promise<DownloadsSnapshotDto>;
  openTrustedReleaseUrl: (url: string) => Promise<{ opened: boolean }>;
  getUpdateState: () => Promise<DesktopUpdateStateDto>;
  checkForUpdates: () => Promise<DesktopUpdateStateDto>;
  downloadUpdate: () => Promise<DesktopUpdateStateDto>;
  cancelUpdateDownload: () => Promise<DesktopUpdateStateDto>;
  installDownloadedUpdate: () => Promise<{ accepted: boolean; state: DesktopUpdateStateDto }>;
  recoverPendingUpdate: (options?: {
    resetCorruptedRecord?: boolean;
  }) => Promise<DesktopUpdateRecoveryResultDto>;
  openUpdateDirectory: () => Promise<{ opened: boolean; path?: string; message?: string }>;
  getUpdateRecoveryPrompt: (context?: {
    lastErrorMessage?: string;
    reasonCode?: string;
  }) => Promise<{ prompt: string }>;
  confirmRendererReady: () => Promise<{ confirmed: boolean }>;
  reportRendererSurface: (surface: RendererSurface) => void;
  rescueAction: (action: RescueAction) => void;
  onRescueView: (listener: (view: RescueView) => void) => () => void;
  onUpdateStateChanged: (listener: (state: DesktopUpdateStateDto) => void) => () => void;
  onOpenDownloadsFocus: (listener: () => void) => () => void;
  openEasyWorkEntry: () => Promise<{ opened: boolean; message: string }>;
  openAntigravityApp: () => Promise<{ opened: boolean; message: string }>;
  openLocalNetworkSettings: () => Promise<{ opened: boolean; message: string }>;
  getAntigravityGuide: () => Promise<{
    installed: boolean;
    configured: boolean;
    sidecarReady: boolean;
    summary: string;
    agentPrompt: string;
    steps: readonly string[];
  }>;
  getAgentSetupGuide: (agentId: InstallableAgentId) => Promise<AgentSetupGuideDto>;
  getPeerAntigravityStatus: (hostIdOrPeerId: string) => Promise<PeerAntigravitySummaryDto>;
  listPeerAntigravityConversations: (
    hostIdOrPeerId: string,
    limit?: number,
  ) => Promise<PeerAntigravityConversationsDto>;
  sendPeerAntigravityMessage: (
    input: PeerAntigravitySendInput,
  ) => Promise<PeerAntigravitySendResultDto>;
  resolveAgentInstaller: (agentId: InstallableAgentId) => Promise<AgentInstallStateDto>;
  getAgentInstallStates: () => Promise<Record<InstallableAgentId, AgentInstallStateDto>>;
  startAgentInstall: (agentId: InstallableAgentId) => Promise<AgentInstallStateDto>;
  cancelAgentInstall: (agentId: InstallableAgentId) => Promise<AgentInstallStateDto>;
  openAgentInstallerFile: (agentId: InstallableAgentId) => Promise<{ opened: boolean }>;
  openAgentOfficialPage: (agentId: InstallableAgentId) => Promise<{ opened: boolean }>;
  openInstalledAgentApp: (
    agentId: InstallableAgentId,
  ) => Promise<{ opened: boolean; message?: string }>;
  getCompanionStatus: () => Promise<CompanionStatusDto>;
  installCompanion: () => Promise<CompanionInstallResultDto>;
  getNetworkModeSnapshot: () => Promise<NetworkModeSnapshotDto>;
  updateNetworkMode: (input: UpdateNetworkModeInputDto) => Promise<NetworkModeSnapshotDto>;
  generateRelayRoomSecret: () => Promise<{ roomSecret: string }>;
  exportRelayInviteUri: () => Promise<RelayInviteUriResultDto>;
  parseRelayInviteUri: (
    inviteUri: string,
  ) => Promise<{ relayUrl: string; roomSecret: string; accessToken?: string }>;
  testRelayConnection: (
    input?: RelayConnectionTestInputDto,
  ) => Promise<RelayConnectionTestResultDto>;
  listScheduledTasks: (options?: {
    hostKey?: string;
    agent?: ScheduledTaskAgent;
    enabled?: boolean;
    /** When true, re-probe remote peers that were recently marked offline/unreachable. */
    force?: boolean;
  }) => Promise<DesktopScheduledTasksSnapshotDto>;
  getScheduledTaskCalendar: (
    query: DesktopScheduledTaskCalendarQueryDto,
  ) => Promise<DesktopScheduledTaskCalendarSnapshotDto>;
  createScheduledTask: (
    req: DesktopScheduledTaskCreateRequestDto,
  ) => Promise<DesktopScheduledTaskDto>;
  updateScheduledTask: (
    req: DesktopScheduledTaskUpdateRequestDto,
  ) => Promise<DesktopScheduledTaskDto>;
  deleteScheduledTask: (
    req: DesktopScheduledTaskTargetRequestDto,
  ) => Promise<{ deleted: boolean; scheduleId: string }>;
  setScheduledTaskEnabled: (
    req: DesktopScheduledTaskToggleRequestDto,
  ) => Promise<DesktopScheduledTaskDto>;
  runScheduledTask: (req: DesktopScheduledTaskRunRequestDto) => Promise<ScheduledTaskRunRecord>;
  listScheduledTaskRuns: (
    req: DesktopScheduledTaskRunsRequestDto,
  ) => Promise<{ scheduleId: string; runs: readonly ScheduledTaskRunRecord[] }>;
  reportScheduledTaskRun: (
    req: DesktopScheduledTaskReportRequestDto,
  ) => Promise<ScheduledTaskRunRecord>;
  listEventSubscriptions: (options?: {
    hostKey?: string;
  }) => Promise<DesktopEventSubscriptionsSnapshotDto>;
  createEventSubscription: (
    req: DesktopEventSubscriptionCreateRequestDto,
  ) => Promise<EventSubscriptionRule>;
  updateEventSubscription: (
    req: DesktopEventSubscriptionUpdateRequestDto,
  ) => Promise<EventSubscriptionRule>;
  deleteEventSubscription: (
    req: DesktopEventSubscriptionTargetRequestDto,
  ) => Promise<{ deleted: boolean; ruleId: string }>;
  setEventSubscriptionEnabled: (
    req: DesktopEventSubscriptionToggleRequestDto,
  ) => Promise<EventSubscriptionRule>;
  listEventDeliveries: (req: DesktopEventDeliveriesQueryDto) => Promise<EventDeliveriesListResult>;
  testEventSubscription: (
    req: DesktopEventSubscriptionTestRequestDto,
  ) => Promise<TestEventSubscriptionResult>;
  getAttentionSnapshot: (
    req?: DesktopAttentionSnapshotQueryDto,
  ) => Promise<AttentionSnapshotResult>;
  listEventRoutingTargets: (options?: { hostKey?: string }) => Promise<EventRoutingTargetsResult>;
  listEventTargetConversations: (
    req: DesktopEventTargetConversationsQueryDto,
  ) => Promise<readonly EventRoutingConversationOption[]>;
  getUserSettings: () => Promise<UserSettingsSnapshotDto>;
  updateUserSettings: (input: UpdateUserSettingsInputDto) => Promise<UserSettingsSnapshotDto>;
  listAgentModelCatalogs: (options?: {
    agent?: DefaultModelAgentId;
  }) => Promise<AgentModelCatalogsSnapshotDto>;
  getToolboxState: () => Promise<ToolboxStateDto>;
  recordToolUsage: (toolId: DesktopToolIdDto) => Promise<ToolboxStateDto>;
  toggleToolPin: (toolId: DesktopToolIdDto) => Promise<ToolboxStateDto>;
  getFileTransferSnapshot: () => Promise<FileTransferSnapshotDto>;
  pickLocalFilesForTransfer: () => Promise<{ canceled: boolean; filePaths: readonly string[] }>;
  enqueueFileTransfers: (input: {
    peerId: string;
    filePaths: readonly string[];
  }) => Promise<EnqueueFileTransfersResultDto>;
  enqueueClipboardFileTransfers: (input: {
    peerId: string;
  }) => Promise<EnqueueFileTransfersResultDto>;
  resumeFileTransfer: (input: {
    operationId: string;
    peerId?: string;
  }) => Promise<FileTransferSnapshotDto>;
  cancelFileTransfer: (input: {
    operationId: string;
    peerId?: string;
  }) => Promise<FileTransferSnapshotDto>;
  dismissFileTransferRecord: (operationId: string) => Promise<FileTransferSnapshotDto>;
  getFileTransferSettings: () => Promise<FileTransferSettingsSnapshotDto>;
  pickFileTransferDirectory: () => Promise<{ canceled: boolean; directoryPath?: string }>;
  updateFileTransferSettings: (input: {
    receiveDirectory: string | null;
  }) => Promise<FileTransferSettingsSnapshotDto>;
  openLocalTransferPath: (input: {
    targetPath: string;
    revealInFolder?: boolean;
  }) => Promise<{ opened: boolean; message?: string }>;
  getPathForDroppedFile: (file: File) => string;
  onFileTransferStateChanged: (listener: (snapshot: FileTransferSnapshotDto) => void) => () => void;
  onOpenToolFocus: (listener: (toolId: DesktopToolIdDto) => void) => () => void;
  vaultGetSnapshot: () => Promise<VaultSnapshotDto>;
  vaultInitialize: (masterPassword: string) => Promise<VaultSnapshotDto>;
  vaultUnlock: (masterPassword: string) => Promise<VaultSnapshotDto>;
  vaultUnlockSessionBiometric: () => Promise<VaultSnapshotDto>;
  vaultLock: (clearSessionBiometric?: boolean) => Promise<VaultSnapshotDto>;
  vaultChangeMasterPassword: (input: {
    currentMasterPassword: string;
    newMasterPassword: string;
  }) => Promise<VaultSnapshotDto>;
  vaultUpsertItem: (
    input: VaultUpsertItemInputDto,
  ) => Promise<{ itemId: string; snapshot: VaultSnapshotDto }>;
  vaultDeleteItem: (itemId: string) => Promise<VaultSnapshotDto>;
  vaultRestoreItem: (itemId: string) => Promise<VaultSnapshotDto>;
  vaultPurgeItem: (itemId: string) => Promise<VaultSnapshotDto>;
  vaultToggleFavorite: (itemId: string) => Promise<VaultSnapshotDto>;
  vaultSetItemAgentAccess: (input: {
    itemId: string;
    agentAccess: VaultItemAgentAccess;
  }) => Promise<VaultSnapshotDto>;
  vaultClearCliApprovals: () => Promise<VaultSnapshotDto>;
  vaultRevealSecret: (itemId: string) => Promise<VaultRevealedSecretDto>;
  vaultGetTotp: (itemId: string) => Promise<TotpCodeResult | null>;
  vaultCopyField: (input: {
    itemId: string;
    field: VaultCopyFieldKind;
  }) => Promise<{ copied: boolean; clipboard: VaultClipboardStatusDto }>;
  vaultClearClipboardNow: () => Promise<VaultClipboardStatusDto>;
  vaultGeneratePassword: (options?: Partial<RandomPasswordOptions>) => Promise<{
    password: string;
    strength: PasswordStrengthResult;
  }>;
  vaultGeneratePassphrase: (options?: Partial<PassphraseOptions>) => Promise<{
    password: string;
    strength: PasswordStrengthResult;
  }>;
  vaultEstimateStrength: (password: string) => Promise<PasswordStrengthResult>;
  vaultUpdateSettings: (partial: Partial<VaultSettings>) => Promise<VaultSnapshotDto>;
  vaultImportFromFile: (format?: ImportFormat) => Promise<VaultImportResultDto>;
  vaultExportEncryptedBackup: () => Promise<{
    canceled: boolean;
    path?: string;
    revision?: number;
  }>;
  vaultRestoreEncryptedBackup: (
    backupMasterPassword: string,
  ) => Promise<{ canceled: boolean; snapshot?: VaultSnapshotDto }>;
  vaultGetAutofillStatus: () => Promise<VaultAutofillStatusDto>;
  vaultOpenAccessibilitySettings: () => Promise<{ opened: boolean; message: string }>;
  vaultRegisterNativeMessaging: (customExtensionIds?: readonly string[]) => Promise<{
    proxyPath: string;
    browsers: readonly VaultNativeMessagingBrowserStatusDto[];
    snapshot: VaultSnapshotDto;
  }>;
  vaultUnregisterNativeMessaging: () => Promise<{
    browsers: readonly VaultNativeMessagingBrowserStatusDto[];
    snapshot: VaultSnapshotDto;
  }>;
  vaultCreatePairingCode: () => Promise<{
    code: string;
    expiresAt: string;
    snapshot: VaultSnapshotDto;
  }>;
  vaultRevokeBrowserClient: (clientId: string) => Promise<VaultSnapshotDto>;
  vaultTriggerQuickFill: () => Promise<{ triggered: boolean }>;
  vaultListInstalledApps: (options?: {
    forceRefresh?: boolean;
  }) => Promise<readonly InstalledLocalAppOption[]>;
  vaultPickLocalApp: () => Promise<VaultPickLocalAppResultDto>;
  onVaultStateChanged: (listener: (snapshot: VaultSnapshotDto) => void) => () => void;
  onOpenVaultGenerator: (listener: () => void) => () => void;
  onAgentInstallStateChanged: (listener: (state: AgentInstallStateDto) => void) => () => void;
  onStateChanged: (listener: () => void) => () => void;
}
