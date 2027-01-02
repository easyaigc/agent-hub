import { startOptionalCpuProfile } from './cpu-profile-control.js';
import { antigravityDesktop, deriveAntigravityTarget } from './antigravity/routes.js';
import {
  accept as acceptAntigravityCommand,
  acceptChatAction as acceptAntigravityChatAction,
  BridgeError,
  commands as listAntigravityCommands,
  readConversationsSnapshot as readAntigravityConversationsSnapshot,
  receipt as readAntigravityReceipt,
} from './antigravity/bridge.js';
import {
  ANTIGRAVITY_VOICE_PROVIDER_ID,
  AntigravityTranscription,
} from './antigravity/transcription.js';
import {
  assertDeviceRouteScope,
  filterScopedCapabilities,
  isAntigravityRoutePath,
} from './operation-scope.js';
import { parseUsageTarget, usageTargetKey, usageTarget } from '@codex-manage/protocol';
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { homedir } from 'node:os';
import {
  RuntimeSession,
  appendRuntimeDiagnostic,
  startRuntimeDiagnostics,
  NotificationObserver,
  RuntimeError,
  DesktopWorkspaceView,
  DesktopChatActions,
  DesktopTranscription,
  CreationError,
  makePrivateDirectorySync,
  writePrivateFileSync,
  openPrivateFileSync,
  protectWindowsStateDirectory,
  protectWindowsStateFile,
  assertPrivateFile,
  DesktopDomBridgeError,
  DesktopSuggestionObserver,
  SuggestionObservationError,
  createWindowsTraceDiagnostics,
} from '@codex-manage/codex-adapter';
import {
  NotificationPublisher,
  NotificationRecoveryError,
} from '@codex-manage/notification-runtime';
import { notificationRecoveryRoute } from './notification-recovery-routes.js';
import { startDirectDiscovery } from './direct-discovery.js';
import { DirectDiscoveryRecovery } from './direct-discovery-recovery.js';
import { SystemDirectAddressProvider, VPNPeerDirectory } from './direct-endpoints.js';
import { loadOrCreateHostTlsIdentity, type HostTlsIdentity } from './host-identity-tls.js';
import { HostRelayConfigStore } from './relay-config.js';
import { HostRelayConnector } from './relay-connector.js';
import { PrivateConnections } from './private-connections.js';
import { AccessGrantStore } from './access-grants.js';
import { ReciprocalPairingController } from './reciprocal-pairing.js';
import {
  ATTENTION_STREAM_CAPABILITY,
  EVENT_SUBSCRIPTIONS_CAPABILITY,
  parseCodexPrivateConnectionClaim,
  RECIPROCAL_PAIRING_CAPABILITY,
  SCHEDULED_TASKS_CAPABILITY,
  type EventRoutingConversationOption,
  type EventRoutingHostOption,
  type EventRoutingTargetsResult,
  type HubEventAgent,
  type NetworkMode,
} from '@codex-manage/protocol';
import {
  createEasyWorkThread,
  fetchEasyWorkHistory,
  fetchEasyWorkWorkspace,
  resolveDefaultFileTransferDirectory,
  sendEasyWorkMessage,
  setEasyWorkThreadArchived,
  summarizeNetworkConfig,
  UnifiedPeerRegistry,
  UserSettingsStore,
} from '@codex-manage/service-runtime';
import { ScheduledTaskEngine, type ScheduledTaskDispatcher } from './scheduled-tasks.js';
import { AttentionEventHub, type ReconcileAttentionItemInput } from './attention-hub.js';
import { RemoteAttentionSubscriber } from './remote-attention-subscriber.js';
import { EventActionDispatcher } from './event-action-dispatcher.js';
import {
  EventSubscriptionEngine,
  type EventSubscriptionCallerContext,
} from './event-subscriptions.js';
import {
  privateConnectionHostKeyAuthorized,
  privateConnectionManagementRoute,
} from './private-connection-routes.js';
import { startHostLocalAdminServer, type HostLocalAdminServerHandle } from './local-admin-ipc.js';
import { FileTransfers } from './file-transfers.js';
import { AttachmentReads, attachmentReadScope } from './attachment-reads.js';
import { resolveSmoothFfmpegPath } from './smooth-video.js';
import {
  ATTACHMENT_READ_CAPABILITY,
  ATTACHMENT_READ_CHUNK_BYTES,
  ATTACHMENT_READ_MODE,
  ATTACHMENT_SMOOTH_READ_CAPABILITY,
  AttachmentRangeError,
  attachmentReadRange,
  parseAttachmentReadQuality,
} from '@codex-manage/protocol';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ResumableUploads } from './resumable-uploads.js';
import { receivingDeadline } from './upload-timeouts.js';
import { createHash } from 'node:crypto';
import {
  DIRECT_UPLOAD_CHUNK_BYTES,
  DIRECT_UPLOAD_CHUNK_HEADER,
  UPLOAD_CAPABILITY,
  UPLOAD_CHUNK_BYTES,
} from '@codex-manage/protocol';
import { VoiceTranscriptions } from './voice-transcriptions.js';
import { DesktopDomSuggestions } from './desktop-dom-suggestions.js';
import { sendReadJSON } from './read-json.js';
import { ProjectGitService } from './project-git.js';
import { DevPreviews, DevPreviewError } from './dev-previews.js';
import { DEV_PREVIEW_CAPABILITIES } from '@codex-manage/protocol';
import {
  PROJECT_GIT_CAPABILITY,
  PROJECT_GIT_FILES_CAPABILITY,
  PROJECT_GIT_MAX_BYTES,
  parseProjectGitId,
} from '@codex-manage/protocol';
import {
  parseNotificationRegistration,
  parseNotificationPreferences,
  parseNotificationTarget,
  machineRuntimeTargetKey,
  parseReadPosition,
  parseThreadForkRequest,
  parseChatActionRequest,
  parseWorkspaceManagementRequest,
  type VPNDiscoverySnapshot,
  type CodexConnectionRoutes,
  parseCodexSystemEndpoints,
  VOICE_MAX_BYTES,
} from '@codex-manage/protocol';

async function body(request: IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of request) {
    length += (part as Buffer).length;
    if (length > limit) throw new RuntimeError(413, '请求过大', 'PAYLOAD_TOO_LARGE');
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}
const unavailableReasons: Record<string, string> = {
  原桌面建议读取暂不可用: 'SUGGESTION_SOURCE_UNAVAILABLE',
  'Windows 建议必须异步读取': 'SUGGESTION_ASYNC_REQUIRED',
  'Windows 建议读取未就绪': 'SUGGESTION_WORKER_UNAVAILABLE',
  原桌面建议准备失败: 'SUGGESTION_PREPARE_FAILED',
  原桌面建议准备失去就绪状态: 'SUGGESTION_PREPARE_NOT_READY',
  原桌面建议收据已变化: 'SUGGESTION_RECEIPT_CHANGED',
  原桌面建议提交失去就绪状态: 'SUGGESTION_COMMIT_NOT_READY',
  建议采集记录过大: 'SUGGESTION_RECORD_TOO_LARGE',
  建议采集记录无效: 'SUGGESTION_RECORD_INVALID',
  创建桥接已关闭: 'CREATION_BRIDGE_CLOSED',
  '附件读取繁忙，请稍后重试': 'ATTACHMENT_READ_BUSY',
  '电脑暂时无法读取 Codex 登录状态，请稍后重试；原录音不会提交': 'TRANSCRIPTION_AUTH_UNAVAILABLE',
  '此 Codex 专用账户路由尚未支持 Host 转写': 'TRANSCRIPTION_ROUTE_UNSUPPORTED',
  '电脑转写连接已关闭，原录音未提交': 'TRANSCRIPTION_CLOSED',
};
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const values = (v: unknown): string[] =>
  Array.isArray(v) && v.every((entry) => typeof entry === 'string') ? (v as string[]) : [];
function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

export async function startRuntimeServer() {
  const mode = process.env.CODEX_RUNTIME_MODE;
  if (!mode || !['managed-runtime', 'shared-runtime', 'desktop-runtime'].includes(mode))
    throw new Error(
      'Set CODEX_RUNTIME_MODE explicitly to managed-runtime, shared-runtime or desktop-runtime',
    );
  const directory = resolve(process.env.HOST_AGENT_STATE_DIR ?? '.local/host-agent');
  makePrivateDirectorySync(directory);
  protectWindowsStateDirectory(directory);
  const tokenFile = join(directory, 'access-token');
  if (!existsSync(tokenFile)) {
    writePrivateFileSync(tokenFile, randomBytes(32).toString('base64url'), {
      mode: 0o600,
      flag: 'wx',
    });
    protectWindowsStateFile(tokenFile);
  }
  assertPrivateFile(tokenFile);
  const token = process.env.HOST_AGENT_TOKEN ?? readFileSync(tokenFile, 'utf8').trim();
  if (token.length < 32) throw new Error('Host token must have at least 32 characters');
  const bind = process.env.HOST_AGENT_BIND ?? '127.0.0.1';
  const tls =
    process.env.HOST_AGENT_TLS_CERT && process.env.HOST_AGENT_TLS_KEY
      ? {
          cert: readFileSync(process.env.HOST_AGENT_TLS_CERT),
          key: readFileSync(process.env.HOST_AGENT_TLS_KEY),
        }
      : undefined;
  if (!['127.0.0.1', '::1', 'localhost'].includes(bind) && !tls)
    throw new Error('Non-loopback listeners require HOST_AGENT_TLS_CERT and HOST_AGENT_TLS_KEY');
  const session = new RuntimeSession({
    mode: mode as 'managed-runtime' | 'shared-runtime' | 'desktop-runtime',
    autoConfigureDesktopBridge: process.platform === 'win32' && mode === 'desktop-runtime',
    ...(process.env.CODEX_DESKTOP_VERSION
      ? { desktopVersion: process.env.CODEX_DESKTOP_VERSION }
      : {}),
    ...(process.env.CODEX_EXECUTABLE ? { executable: process.env.CODEX_EXECUTABLE } : {}),
    ...(process.env.CODEX_SOCKET ? { socket: process.env.CODEX_SOCKET } : {}),
    ...(process.env.CODEX_SHARED_SERVER_URL
      ? { sharedWebsocketUrl: process.env.CODEX_SHARED_SERVER_URL }
      : {}),
    ...(process.env.CODEX_SHARED_SERVER_TOKEN_FILE
      ? { sharedWebsocketTokenFile: resolve(process.env.CODEX_SHARED_SERVER_TOKEN_FILE) }
      : {}),
    ...(process.env.CODEX_WINDOWS_SHARED_SERVICE_CONFIG
      ? {
          windowsSharedServiceConfig: resolve(process.env.CODEX_WINDOWS_SHARED_SERVICE_CONFIG),
        }
      : {}),
    ...(process.env.CODEX_DESKTOP_WINDOWS_CONFIG
      ? {
          windowsDesktopConfig: resolve(process.env.CODEX_DESKTOP_WINDOWS_CONFIG),
        }
      : {}),
    ...(process.env.CODEX_DESKTOP_CONTROLLER_CONFIG
      ? {
          desktopController: resolve(process.env.CODEX_DESKTOP_CONTROLLER_CONFIG),
        }
      : {}),
    ...(process.env.CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG
      ? {
          desktopPreparedBridge: resolve(process.env.CODEX_DESKTOP_PREPARED_BRIDGE_CONFIG),
        }
      : {}),
    ...(process.env.CODEX_DESKTOP_CREATION_HELPER &&
    process.env.CODEX_DESKTOP_CREATION_PROFILE &&
    process.env.CODEX_DESKTOP_CREATION_VERIFICATION
      ? {
          desktopCreation: {
            helper: resolve(process.env.CODEX_DESKTOP_CREATION_HELPER),
            profile: resolve(process.env.CODEX_DESKTOP_CREATION_PROFILE),
            verification: resolve(process.env.CODEX_DESKTOP_CREATION_VERIFICATION),
          },
        }
      : {}),
    directory,
    ...(process.env.HOST_AGENT_REPLY_CHECKPOINT_FILE
      ? {
          replyCheckpointFile: resolve(process.env.HOST_AGENT_REPLY_CHECKPOINT_FILE),
        }
      : {}),
    root: resolve(process.env.HOST_AGENT_ROOT ?? process.cwd()),
    name: process.env.HOST_AGENT_NAME ?? 'Codex Host',
  });
  const diagnostics = startRuntimeDiagnostics(directory, session.hostId, mode);
  const closeCpuProfile = startOptionalCpuProfile(directory, session.hostId);
  const domSuggestions = new DesktopDomSuggestions(
    session,
    mode === 'desktop-runtime' ? process.env.CODEX_DESKTOP_DOM_BRIDGE_CONFIG : undefined,
  );
  try {
    await session.connect({ retryDesktop: true });
  } catch (error) {
    session.close();
    void diagnostics.close();
    throw error;
  }
  const suggestionObserver = new DesktopSuggestionObserver({
    directory,
    target: () => session.readingTarget(),
    enabled: mode === 'desktop-runtime' && process.env.CODEX_DESKTOP_SUGGESTION_OBSERVER === '1',
    traceRetention: process.env.CODEX_DESKTOP_TRACE_RETENTION === '1',
    ...(process.env.CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG
      ? {
          nativeSuggestionsConfig: resolve(process.env.CODEX_DESKTOP_NATIVE_SUGGESTIONS_CONFIG),
        }
      : {}),
    ...(process.env.CODEX_DESKTOP_SUGGESTION_TRACE_ROOT
      ? { traceRoot: resolve(process.env.CODEX_DESKTOP_SUGGESTION_TRACE_ROOT) }
      : {}),
    ...(mode === 'desktop-runtime' &&
    process.platform === 'darwin' &&
    process.env.CODEX_SHARED_SERVER_URL
      ? {
          sharedDesktopState: join(homedir(), '.config/agent-hub/shared-desktop'),
        }
      : {}),
    codexHome:
      process.env.CODEX_HOME ??
      dirname(dirname(process.env.CODEX_SOCKET ?? join(homedir(), '.codex', 'ipc', 'ipc.sock'))),
  });
  const defaultTransferDirectory = resolveDefaultFileTransferDirectory();
  const envTransferDirectory = process.env.HOST_AGENT_TRANSFER_DIR?.trim() || null;
  let configuredTransferDirectory: string | null = null;
  if (!envTransferDirectory) {
    try {
      configuredTransferDirectory = new UserSettingsStore().read().fileTransfer.receiveDirectory;
    } catch {
      /* Ignore unreadable/uninitialized user settings at startup and fall back to default directory. */
    }
  }
  const initialTransferDirectory = resolve(
    envTransferDirectory ?? configuredTransferDirectory ?? defaultTransferDirectory,
  );
  const fileTransfers = new FileTransfers(session.hostId, directory, initialTransferDirectory);
  const uploadTarget = session.readingTarget();
  const uploadScope = createHash('sha256')
    .update(
      JSON.stringify([
        uploadTarget.agentId,
        uploadTarget.hostId,
        uploadTarget.workspaceId,
        uploadTarget.runtimeId,
      ]),
    )
    .digest('hex');
  const verifyUploadRuntime = () => {
    if (machineRuntimeTargetKey(uploadTarget) !== machineRuntimeTargetKey(session.readingTarget()))
      throw new RuntimeError(409, '上传运行目标已变化，请刷新连接');
  };
  const uploads = new ResumableUploads(
    session.hostId,
    { directory, scope: uploadScope },
    {
      async validate(manifest) {
        verifyUploadRuntime();
        session.validateResumableUpload(manifest);
      },
      async complete(manifest, path) {
        verifyUploadRuntime();
        if (manifest.purpose === 'file-transfer') {
          const {
            version: _version,
            purpose: _purpose,
            threadId: _thread,
            creationId: _creation,
            attachmentId: _attachment,
            ...file
          } = manifest;
          await fileTransfers.prepare(file);
          return { ...(await fileTransfers.publishVerifiedFile(manifest.id, path)) };
        }
        return { ...(await session.completeResumableUpload(manifest, path)) };
      },
    },
  );
  const desktopTranscription =
    mode === 'desktop-runtime'
      ? new DesktopTranscription(
          process.env.CODEX_HOME ??
            (process.platform === 'win32'
              ? join(homedir(), '.codex')
              : dirname(
                  dirname(process.env.CODEX_SOCKET ?? join(homedir(), '.codex', 'ipc', 'ipc.sock')),
                )),
          () => session.desktopMetadataExecutable(),
        )
      : undefined;
  const voice = new VoiceTranscriptions(
    session.hostId,
    directory,
    desktopTranscription ?? {
      readiness: async () => ({
        available: false,
        reason: '此 Host 未连接原 Codex 桌面转写能力',
        principal: null,
      }),
      transcribe: async () => {
        throw new RuntimeError(503, '原桌面转写不可用', 'DESKTOP_TRANSCRIPTION_UNAVAILABLE');
      },
    },
  );
  const workspaceView =
    mode === 'desktop-runtime'
      ? new DesktopWorkspaceView(
          session,
          process.env.HOST_AGENT_NAME ?? 'Codex Host',
          process.env.CODEX_EXECUTABLE,
          join(
            process.platform !== 'win32'
              ? dirname(
                  dirname(process.env.CODEX_SOCKET ?? join(homedir(), '.codex', 'ipc', 'ipc.sock')),
                )
              : (process.env.CODEX_HOME ?? join(homedir(), '.codex')),
            '.codex-global-state.json',
          ),
        )
      : undefined;
  const chatActions =
    mode === 'desktop-runtime' || (mode === 'shared-runtime' && process.env.CODEX_SHARED_SERVER_URL)
      ? new DesktopChatActions(
          join(directory, 'chat-actions'),
          session.hostId,
          mode === 'desktop-runtime'
            ? () => session.desktopMetadataExecutable()
            : (process.env.CODEX_EXECUTABLE ?? 'codex'),
          process.env.CODEX_HOME ??
            (process.platform === 'win32'
              ? join(homedir(), '.codex')
              : dirname(
                  dirname(process.env.CODEX_SOCKET ?? join(homedir(), '.codex/ipc/ipc.sock')),
                )),
          async (request) => {
            if (
              machineRuntimeTargetKey(request.target) !==
              machineRuntimeTargetKey(session.readingTarget())
            )
              throw new RuntimeError(409, '聊天操作运行目标已变化');
            await session.guardChatAction(request.threadId);
          },
          process.env.CODEX_SHARED_SERVER_URL,
          process.env.CODEX_SHARED_SERVER_TOKEN_FILE
            ? resolve(process.env.CODEX_SHARED_SERVER_TOKEN_FILE)
            : undefined,
        )
      : undefined;
  const voiceExpiryTimer = setInterval(() => {
    void voice.prune().catch(() => {});
    void uploads.prune().catch(() => {});
    void antigravityUploads?.prune().catch(() => {});
  }, 3600_000);
  voiceExpiryTimer.unref();
  void voice.prune().catch(() => {});
  if (process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE)
    assertPrivateFile(process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE);
  const notificationStatePath = join(directory, 'notifications.json');
  const notificationFile = <T>(path: string, operation: () => T): T => {
    try {
      return operation();
    } catch (error) {
      if (error instanceof Error)
        Object.assign(error, {
          privateStateRole:
            path === notificationStatePath + '.lock'
              ? 'notification-lock'
              : 'notification-snapshot',
        });
      throw error;
    }
  };
  const notifications = new NotificationPublisher({
    target: session.notificationTarget(),
    statePath: notificationStatePath,
    ...(process.env.HOST_NOTIFICATION_RELAY_URL
      ? { relayURL: process.env.HOST_NOTIFICATION_RELAY_URL }
      : {}),
    ...(process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE
      ? {
          publisherToken: readFileSync(
            process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE,
            'utf8',
          ).trim(),
        }
      : {}),
    protectFile: (path) => notificationFile(path, () => protectWindowsStateFile(path)),
    createPrivateFile: (path) => notificationFile(path, () => openPrivateFileSync(path, 'wx')),
    makePrivateDirectory: makePrivateDirectorySync,
  });
  let antigravity: ReturnType<typeof antigravityDesktop> | undefined;
  let antigravityFileTransfers: FileTransfers | undefined;
  let antigravityUploads: ResumableUploads | undefined;
  let antigravityVoice: VoiceTranscriptions | undefined;
  let antigravityNotifications: NotificationPublisher | undefined;
  const hostDisplayName = process.env.HOST_AGENT_NAME?.trim() || session.hostId;
  const eventSubDir = join(directory, 'event-subscriptions');
  const codexLastOutcomeByThread = new Map<string, { runId: string; outcome: string }>();
  let codexAttentionBaselinesSeeded = false;
  const refreshAttentionSourcesRef: { current?: () => Promise<void> } = {};
  const attentionHub = new AttentionEventHub({
    directory: eventSubDir,
    hostId: session.hostId,
    hostName: hostDisplayName,
    refreshSourcesOnce: async () => {
      await refreshAttentionSourcesRef.current?.();
    },
  });
  attentionHub.setAgentState('codex', session.ready ? 'live' : 'initializing');

  const syncCodexThreadAttention = (
    threadIdOrObs: string | ReturnType<RuntimeSession['attentionObservation']>,
  ) => {
    const obs =
      typeof threadIdOrObs === 'string'
        ? threadIdOrObs
          ? session.attentionObservation(threadIdOrObs)
          : null
        : threadIdOrObs;
    if (!obs || !obs.threadId) return;
    attentionHub.setAgentState('codex', session.ready ? 'live' : 'unavailable');
    if (!obs.live) {
      return;
    }
    const items: ReconcileAttentionItemInput[] = [];
    for (const req of obs.requests) {
      items.push({
        type: req.kind,
        source: {
          agent: 'codex',
          projectId: obs.projectId,
          ...(obs.projectName ? { projectName: obs.projectName } : {}),
          threadId: obs.threadId,
          threadTitle: obs.title,
          turnId: req.turnId,
          requestId: req.requestId,
          ...(obs.triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
        },
        payload: {
          ...(req.title ? { title: req.title } : {}),
          ...(req.detail ? { detail: req.detail } : {}),
          ...(req.summary ? { summary: req.summary } : {}),
          ...(req.decisions ? { decisions: req.decisions } : {}),
          ...(req.decisionLabels ? { decisionLabels: req.decisionLabels } : {}),
          ...(req.asyncQuestion ? { asyncQuestion: true } : {}),
          ...(req.questions ? { questions: req.questions } : {}),
        },
      });
    }
    if (obs.plan) {
      items.push({
        type: 'plan',
        source: {
          agent: 'codex',
          projectId: obs.projectId,
          ...(obs.projectName ? { projectName: obs.projectName } : {}),
          threadId: obs.threadId,
          threadTitle: obs.title,
          ...(obs.runId ? { turnId: obs.runId } : {}),
          planId: obs.plan.id,
          ...(obs.triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
        },
        payload: {
          title: '待确认计划',
          ...(obs.plan.summary ? { summary: obs.plan.summary } : {}),
        },
      });
    }
    for (const unc of obs.uncertainOperations) {
      items.push({
        type: 'uncertain',
        source: {
          agent: 'codex',
          projectId: obs.projectId,
          ...(obs.projectName ? { projectName: obs.projectName } : {}),
          threadId: obs.threadId,
          threadTitle: obs.title,
          ...(unc.turnId ? { turnId: unc.turnId } : {}),
          operationId: unc.operationId,
          ...(obs.triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
        },
        payload: {
          title: '操作结果未知',
          ...(unc.summary ? { summary: unc.summary } : {}),
        },
      });
    }
    if (obs.outcome === 'paused' && obs.runId) {
      items.push({
        type: 'paused',
        source: {
          agent: 'codex',
          projectId: obs.projectId,
          ...(obs.projectName ? { projectName: obs.projectName } : {}),
          threadId: obs.threadId,
          threadTitle: obs.title,
          turnId: obs.runId,
          ...(obs.triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
        },
        payload: {
          title: '任务已暂停',
          ...(obs.taskSummary ? { summary: obs.taskSummary } : {}),
        },
      });
    }
    attentionHub.reconcileThread('codex', obs.threadId, items, true);

    if (obs.runId && obs.outcome) {
      const prev = codexLastOutcomeByThread.get(obs.threadId);
      codexLastOutcomeByThread.set(obs.threadId, { runId: obs.runId, outcome: obs.outcome });
      const changed = prev && (prev.runId !== obs.runId || prev.outcome !== obs.outcome);
      if (codexAttentionBaselinesSeeded && changed) {
        const mappedType =
          obs.outcome === 'failed'
            ? 'failed'
            : obs.outcome === 'completed' && !obs.plan
              ? 'completed'
              : obs.outcome === 'interrupted' || obs.outcome === 'cancelled'
                ? 'interrupted'
                : undefined;
        if (mappedType) {
          attentionHub.emitOneShot({
            category: 'lifecycle',
            type: mappedType,
            source: {
              agent: 'codex',
              projectId: obs.projectId,
              ...(obs.projectName ? { projectName: obs.projectName } : {}),
              threadId: obs.threadId,
              threadTitle: obs.title,
              turnId: obs.runId,
              ...(obs.triggeredByEventEngine ? { triggeredByEventEngine: true } : {}),
            },
            payload: {
              ...(obs.taskSummary ? { summary: obs.taskSummary } : {}),
            },
          });
        }
      }
    }
  };
  if (process.env.HOST_ANTIGRAVITY_BINDING_FILE) {
    try {
      const agyBindingPath = resolve(process.env.HOST_ANTIGRAVITY_BINDING_FILE);
      const agyStateDir = join(directory, 'antigravity-state');
      makePrivateDirectorySync(agyStateDir);
      protectWindowsStateDirectory(agyStateDir);
      const agyTarget = deriveAntigravityTarget(agyBindingPath, session.notificationTarget());
      const agyNotifPath = join(agyStateDir, 'notifications.json');
      antigravityNotifications = new NotificationPublisher({
        target: agyTarget,
        statePath: agyNotifPath,
        ...(process.env.HOST_NOTIFICATION_RELAY_URL
          ? { relayURL: process.env.HOST_NOTIFICATION_RELAY_URL }
          : {}),
        ...(process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE
          ? {
              publisherToken: readFileSync(
                process.env.HOST_NOTIFICATION_PUBLISHER_TOKEN_FILE,
                'utf8',
              ).trim(),
            }
          : {}),
        protectFile: (path) => notificationFile(path, () => protectWindowsStateFile(path)),
        createPrivateFile: (path) => notificationFile(path, () => openPrivateFileSync(path, 'wx')),
        makePrivateDirectory: makePrivateDirectorySync,
      });
      antigravity = antigravityDesktop(
        agyBindingPath,
        session.notificationTarget(),
        antigravityNotifications,
        {
          attentionHub,
          needsAttentionObservation: () =>
            Boolean(eventSubscriptionsHolder.current?.needsLocalObservation('antigravity')),
        },
      );
      antigravityFileTransfers = new FileTransfers(
        session.hostId,
        agyStateDir,
        fileTransfers.destinationDirectory,
      );
      const agyUploadScope = createHash('sha256')
        .update(
          JSON.stringify([
            antigravity.target.agentId,
            antigravity.target.hostId,
            antigravity.target.workspaceId,
            antigravity.target.runtimeId,
          ]),
        )
        .digest('hex');
      const agyHandle = antigravity;
      const agyTransfers = antigravityFileTransfers;
      antigravityUploads = new ResumableUploads(
        session.hostId,
        { directory, scope: agyUploadScope },
        {
          async validate(manifest) {
            if (manifest.purpose === 'file-transfer') return;
            if (manifest.purpose === 'attachment') {
              agyHandle.attachments.validateUpload({
                threadId: manifest.threadId,
                name: manifest.name,
                sizeBytes: manifest.sizeBytes,
                mediaType: manifest.mediaType,
              });
              return;
            }
            throw new RuntimeError(409, 'Antigravity 暂不支持首条预创建附件上传');
          },
          async complete(manifest, path) {
            if (manifest.purpose === 'file-transfer') {
              const {
                version: _version,
                purpose: _purpose,
                threadId: _thread,
                creationId: _creation,
                attachmentId: _attachment,
                ...file
              } = manifest;
              await agyTransfers.prepare(file);
              return { ...(await agyTransfers.publishVerifiedFile(manifest.id, path)) };
            }
            if (manifest.purpose === 'attachment') {
              return {
                ...agyHandle.attachments.registerFromFile({
                  id: manifest.id,
                  threadId: manifest.threadId ?? '',
                  name: manifest.name,
                  mediaType: manifest.mediaType,
                  sizeBytes: manifest.sizeBytes,
                  sha256: manifest.sha256,
                  sourcePath: path,
                }),
              };
            }
            throw new RuntimeError(409, 'Antigravity 暂不支持首条预创建附件上传');
          },
        },
      );
      antigravityVoice = new VoiceTranscriptions(
        session.hostId,
        agyStateDir,
        new AntigravityTranscription(),
      );
    } catch {
      process.stderr.write(
        JSON.stringify({ diagnostic: 'antigravity-binding-unavailable' }) + '\n',
      );
    }
  }
  // Warm terminal receipt hints independently of the first HTTP reservation.
  void uploads.prune().catch(() => {});
  void antigravityUploads?.prune().catch(() => {});
  const observer = new NotificationObserver(
    session.notificationTarget(),
    notifications.observations,
    notifications.stoppedRuns,
  );
  const eventSubscriptionsHolder: { current?: EventSubscriptionEngine } = {};
  const needsCodexObservation = () =>
    notifications.hasSubscribers ||
    attentionHub.hasWaiters() ||
    Boolean(eventSubscriptionsHolder.current?.needsLocalObservation('codex'));
  const observe = (value: ReturnType<RuntimeSession['notificationObservation']>) => {
    if (value.threadId) {
      syncCodexThreadAttention(value.threadId);
    }
    if (!notifications.hasSubscribers) return;
    const result = observer.observe(value);
    notifications.observe(result.events, value.threadId, result.activeIds, value.live, value);
  };
  const unsubscribeNotifications = session.onNotificationObservation(observe);
  let monitorPromise: Promise<void> | null = null;
  const monitor = async (forceForAttention = false) => {
    const active = forceForAttention || needsCodexObservation();
    session.setNotificationDiscovery(active);
    if (!active) return;
    if (monitorPromise) {
      await monitorPromise;
      return;
    }
    if (notifications.hasSubscribers) {
      notifications.observeConnection(session.ready);
    }
    if (!session.ready) {
      attentionHub.setAgentState('codex', 'unavailable');
      if (notifications.hasSubscribers) {
        for (const value of session.notificationObservations()) observe(value);
      }
      return;
    }
    const run = (async () => {
      try {
        let page = workspaceView ? await workspaceView.workspace() : await session.workspace();
        const seen = new Set<string>();
        while (page.nextProjectCursor || page.nextThreadCursor) {
          const key = JSON.stringify([page.nextProjectCursor, page.nextThreadCursor]);
          if (seen.has(key)) break;
          seen.add(key);
          page = await session.workspace(
            page.nextProjectCursor ?? undefined,
            page.nextThreadCursor ?? undefined,
          );
        }
        await session.refreshNotificationCreations();
        for (const obs of session.attentionObservations()) {
          syncCodexThreadAttention(obs);
        }
        codexAttentionBaselinesSeeded = true;
        if (notifications.hasSubscribers) {
          for (const value of session.notificationObservations()) {
            const result = observer.observe(value);
            notifications.observe(
              result.events,
              value.threadId,
              result.activeIds,
              value.live,
              value,
            );
          }
        }
      } catch {
        /* Runtime loss is not a terminal task outcome. The next monitor refresh repairs discovery. */
      } finally {
        monitorPromise = null;
      }
    })();
    monitorPromise = run;
    await run;
  };
  refreshAttentionSourcesRef.current = async () => {
    antigravity?.syncAttentionNow();
    await monitor(true);
  };
  const notificationTimer = setInterval(() => {
    void monitor();
  }, 10_000);
  notificationTimer.unref();
  let direct: Awaited<ReturnType<typeof startDirectDiscovery>> | undefined;
  const vpnDirectory = new VPNPeerDirectory();
  const privateConnections = new PrivateConnections(directory);
  const accessGrants = new AccessGrantStore(directory);
  const activeDeviceChannels = new Map<string, Set<() => void>>();
  const trackDeviceChannel = (publicKeySha256: string, teardown: () => void): (() => void) => {
    let entries = activeDeviceChannels.get(publicKeySha256);
    if (!entries) {
      entries = new Set();
      activeDeviceChannels.set(publicKeySha256, entries);
    }
    entries.add(teardown);
    return () => {
      entries?.delete(teardown);
      if (entries && entries.size === 0) activeDeviceChannels.delete(publicKeySha256);
    };
  };
  const unsubscribePrivateRevocations = privateConnections.onRevoked((publicKeySha256) => {
    eventSubscriptionsHolder.current?.onDeviceRevoked(publicKeySha256);
    const entries = activeDeviceChannels.get(publicKeySha256);
    if (!entries) return;
    activeDeviceChannels.delete(publicKeySha256);
    for (const teardown of entries) {
      try {
        teardown();
      } catch {
        /* Best-effort channel termination on revocation. */
      }
    }
  });
  const previewAuthorize = (request: IncomingMessage): string => {
    const value = request.headers.authorization ?? '';
    const supplied = Buffer.from(value.replace(/^Bearer /, ''));
    const expected = Buffer.from(token);
    const hostKeyMatch = supplied.length === expected.length && timingSafeEqual(supplied, expected);
    const deviceAuth = hostKeyMatch
      ? null
      : privateConnections.authenticate(supplied, session.readingTarget());
    if (request.headers.origin || !value.startsWith('Bearer '))
      throw new RuntimeError(401, '客户端密钥无效或已撤销');
    if (!hostKeyMatch) {
      if (!deviceAuth || !deviceAuth.ok) {
        if (deviceAuth && deviceAuth.reason === 'expired') {
          throw new RuntimeError(
            401,
            '临时授权已到期，请向对方申请新的授权码',
            'AUTH_GRANT_EXPIRED',
          );
        }
        throw new RuntimeError(401, '客户端密钥无效或已撤销');
      }
      if (!deviceAuth.allowedAgents.includes('codex')) {
        throw new RuntimeError(403, '当前授权未开放 Codex 访问权限', 'AGENT_SCOPE_FORBIDDEN');
      }
      if (request.socket) {
        const sock = request.socket;
        const untrack = trackDeviceChannel(deviceAuth.publicKeySha256, () => {
          if (!sock.destroyed) sock.destroy();
        });
        sock.once('close', untrack);
      }
    }
    return value;
  };
  const devPreviews = new DevPreviews({
    target: () => usageTarget(session.readingTarget()),
    authorize: previewAuthorize,
    scope: async (threadId) => {
      await session.open(threadId);
    },
    deniedPorts: () => [
      Number(
        (server.address() as { port: number } | null)?.port ?? process.env.HOST_AGENT_PORT ?? 8788,
      ),
      ...(direct ? [Number((direct.server.address() as { port: number }).port)] : []),
    ],
  });
  const projectGitAvailable = await ProjectGitService.supported();
  let gitBaselines: Record<string, string> = {};
  if (process.env.HOST_AGENT_GIT_BASELINES_FILE) {
    const path = resolve(process.env.HOST_AGENT_GIT_BASELINES_FILE);
    assertPrivateFile(path);
    const bytes = readFileSync(path);
    if (bytes.length > 65536) throw new Error('Git baseline configuration too large');
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length > 128 ||
      Object.entries(parsed).some(
        ([id, ref]) =>
          !/^[a-f0-9]{32}$/.test(id) ||
          typeof ref !== 'string' ||
          !/^refs\/(heads|remotes)\/[\w./-]+$/.test(ref),
      )
    )
      throw new Error('Invalid Git baseline configuration');
    gitBaselines = parsed as Record<string, string>;
  }
  const projectGit = new ProjectGitService({
    secret: token,
    baselines: gitBaselines,
    ...(mode === 'desktop-runtime'
      ? {}
      : {
          allowedRoots: [resolve(process.env.HOST_AGENT_ROOT ?? process.cwd()), directory],
        }),
  });
  const httpsEndpoints = parseCodexSystemEndpoints(process.env.HOST_AGENT_HTTPS_ENDPOINTS);
  // Every response that replaces the client's capabilities must include current
  // Host-owned readiness, including collector and trace-directory changes.
  const attachmentReads = new AttachmentReads(session, directory);
  const rangeReadsEnabled = process.env.HOST_AGENT_ATTACHMENT_RANGE_READ !== '0';
  const mergeHostCapabilities = (
    capabilities: string[],
    transport: 'direct' | 'relay' | 'p2p' = 'direct',
  ): string[] => [
    ...new Set([
      ...capabilities,
      ...suggestionObserver.capabilities,
      ...domSuggestions.capabilities,
      ...(desktopTranscription?.capabilityAvailable ? ['voice:transcribe'] : []),
      'voice:target-bound:v1',
      ...(chatActions ? ['threads:manage'] : []),
      ...(workspaceView ? ['workspace:refresh:v1', 'projects:create:receipts:v1'] : []),
      'notifications',
      ...(antigravity ? antigravity.capabilities : []),
      'files:upload',
      UPLOAD_CAPABILITY,
      ...(rangeReadsEnabled
        ? [
            ATTACHMENT_READ_CAPABILITY,
            ...(resolveSmoothFfmpegPath() !== null ? [ATTACHMENT_SMOOTH_READ_CAPABILITY] : []),
          ]
        : []),
      ...(process.platform === 'darwin' && transport === 'direct' ? DEV_PREVIEW_CAPABILITIES : []),
      'commands:target-bound:v1',
      RECIPROCAL_PAIRING_CAPABILITY,
      SCHEDULED_TASKS_CAPABILITY,
      ATTENTION_STREAM_CAPABILITY,
      EVENT_SUBSCRIPTIONS_CAPABILITY,
      ...(projectGitAvailable ? [PROJECT_GIT_CAPABILITY, PROJECT_GIT_FILES_CAPABILITY] : []),
    ]),
  ];
  const scheduledTaskDispatcher: ScheduledTaskDispatcher = {
    async dispatch({ task, run, renderedPrompt }) {
      if (task.agent === 'antigravity') {
        if (!antigravity) {
          return {
            state: 'failed',
            errorCode: 'ANTIGRAVITY_NOT_CONFIGURED',
            errorMessage: '本机尚未配置 Antigravity Sidecar v2 绑定',
          };
        }
        const reuse = task.sessionMode === 'reuse' && Boolean(task.threadId);
        const accepted = acceptAntigravityCommand(antigravity.binding, {
          operationId: run.operationId,
          action: reuse ? 'send' : 'create',
          targetKey: machineRuntimeTargetKey(antigravity.target),
          ...(reuse && task.threadId ? { conversationId: task.threadId } : {}),
          ...(!reuse ? { title: `[定时] ${task.name}` } : {}),
          ...(task.projectId ? { projectId: task.projectId } : {}),
          ...(task.model ? { model: task.model } : {}),
          ...(task.effort ? { effort: task.effort } : {}),
          asUser: true,
          ...(reuse && task.onBusy === 'queue' ? { mode: 'queue' } : {}),
          text: renderedPrompt,
        });
        const rec = accepted as unknown as Record<string, unknown>;
        const stateStr = typeof rec.state === 'string' ? rec.state : 'accepted';
        const convId =
          typeof rec.conversationId === 'string'
            ? rec.conversationId
            : reuse
              ? task.threadId
              : null;
        return {
          state: stateStr === 'queued' ? 'queued' : stateStr === 'failed' ? 'failed' : 'running',
          conversationId: convId,
          threadId: convId,
          sessionTitle: `[定时] ${task.name}`,
        };
      }

      if (task.agent === 'codex') {
        let targetThreadId = task.sessionMode === 'reuse' ? task.threadId : null;
        if (!targetThreadId) {
          const created = (await session.createThread(
            task.projectId,
            `${run.operationId}-create`,
          )) as unknown as Record<string, unknown>;
          const threadObj = created.thread as Record<string, unknown> | undefined;
          targetThreadId =
            (typeof created.threadId === 'string' ? created.threadId : null) ??
            (typeof threadObj?.id === 'string' ? threadObj.id : null);
          if (!targetThreadId) {
            return {
              state: 'failed',
              errorCode: 'CODEX_THREAD_CREATE_FAILED',
              errorMessage: 'Codex 新建定时会话失败',
            };
          }
        }
        const mode =
          task.sessionMode === 'reuse' && task.onBusy === 'queue' ? 'queue' : 'next-turn';
        const submitted = (await session.submit({
          hostId: session.hostId,
          threadId: targetThreadId,
          clientMessageId: run.operationId,
          text: renderedPrompt,
          attachmentIds: [],
          mode,
          permissionMode: 'full-access',
          ...(task.model ? { model: task.model } : {}),
          ...(task.effort ? { effort: task.effort } : {}),
        })) as unknown as Record<string, unknown>;
        const subState =
          typeof submitted.state === 'string'
            ? submitted.state
            : typeof submitted.status === 'string'
              ? submitted.status
              : 'running';
        const turnId =
          typeof submitted.turnId === 'string'
            ? submitted.turnId
            : typeof submitted.acceptedTurnId === 'string'
              ? submitted.acceptedTurnId
              : null;
        return {
          state: subState === 'queued' ? 'queued' : subState === 'failed' ? 'failed' : 'running',
          threadId: targetThreadId,
          turnId,
          sessionTitle: `[定时] ${task.name}`,
        };
      }

      // EasyWork via local paired EWDAP/1 peer
      const registry = new UnifiedPeerRegistry();
      const ewPeers = registry
        .listPeers()
        .filter((p) => p.agentId === 'easywork' && p.authorizationStatus === 'authorized');
      const ewPeer =
        ewPeers.find((p) =>
          p.routes.some(
            (r) => r.endpoint.includes('127.0.0.1') || r.endpoint.includes('localhost'),
          ),
        ) ?? ewPeers[0];
      if (!ewPeer) {
        return {
          state: 'failed',
          errorCode: 'EASYWORK_PEER_NOT_PAIRED',
          errorMessage: '本机尚未配对 EasyWork，请先在 Host Manager 或 CLI 完成 EasyWork 配对',
        };
      }
      const reuse = task.sessionMode === 'reuse' && Boolean(task.threadId);
      if (reuse && task.threadId) {
        const res = (await sendEasyWorkMessage(registry, ewPeer.id, {
          threadId: task.threadId,
          text: renderedPrompt,
          operationId: run.operationId,
          mode: task.onBusy === 'queue' ? 'queue' : 'auto',
          permissionMode: 'allow_all',
          ...(task.model ? { model: task.model } : {}),
          ...(task.effort ? { effort: task.effort } : {}),
        })) as unknown as Record<string, unknown>;
        return {
          state: res.state === 'queued' ? 'queued' : 'running',
          threadId: task.threadId,
          turnId: typeof res.turnId === 'string' ? res.turnId : null,
          sessionTitle: `[定时] ${task.name}`,
        };
      }
      const created = (await createEasyWorkThread(registry, ewPeer.id, {
        ...(task.projectId ? { projectId: task.projectId } : {}),
        text: renderedPrompt,
        operationId: run.operationId,
        permissionMode: 'allow_all',
        ...(task.model ? { model: task.model } : {}),
        ...(task.effort ? { effort: task.effort } : {}),
      })) as unknown as Record<string, unknown>;
      return {
        state: 'running',
        threadId: typeof created.threadId === 'string' ? created.threadId : null,
        turnId: typeof created.turnId === 'string' ? created.turnId : null,
        sessionTitle: `[定时] ${task.name}`,
      };
    },

    async inspectRun({ task, run }) {
      if (task.agent === 'antigravity' && antigravity) {
        const cmd = listAntigravityCommands(antigravity.binding).find(
          (c) => c.operationId === run.operationId,
        );
        if (!cmd) return null;
        const rec = readAntigravityReceipt(antigravity.binding, cmd) as unknown as Record<
          string,
          unknown
        >;
        const completion = rec.completion as Record<string, unknown> | undefined;
        const convId =
          typeof rec.conversationId === 'string'
            ? rec.conversationId
            : (run.conversationId ?? null);
        if (completion) {
          const outcome = typeof completion.outcome === 'string' ? completion.outcome : 'completed';
          const finishedAt =
            typeof completion.finishedAt === 'string' ? completion.finishedAt : undefined;
          const reply =
            typeof completion.reply === 'string' ? completion.reply.trim().slice(0, 220) : null;
          return {
            phase:
              outcome === 'failed' ? 'failed' : outcome === 'cancelled' ? 'cancelled' : 'completed',
            ...(finishedAt ? { finishedAt } : {}),
            conversationId: convId,
            threadId: convId,
            summary: reply || 'Antigravity 定时轮次已结束',
          };
        }
        const st = typeof rec.state === 'string' ? rec.state : 'running';
        return {
          phase: st === 'queued' ? 'queued' : 'running',
          conversationId: convId,
          threadId: convId,
        };
      }

      if (task.agent === 'codex' && run.threadId) {
        try {
          const hist = (await session.refreshHistory(run.threadId, undefined, true)) as unknown as {
            runtime?: { state?: string; approvals?: unknown[]; turnId?: string | null };
            messages?: Array<{ role?: string; text?: string; status?: string; updatedAt?: string }>;
          };
          const rtState = hist?.runtime?.state ?? 'unknown';
          const hasApproval =
            Array.isArray(hist?.runtime?.approvals) && hist.runtime!.approvals!.length > 0;
          if (rtState === 'idle') {
            const lastAssistant = [...(hist.messages ?? [])]
              .reverse()
              .find((m) => m.role === 'assistant');
            return {
              phase: 'completed',
              hasPendingApproval: hasApproval,
              ...(lastAssistant?.updatedAt ? { finishedAt: lastAssistant.updatedAt } : {}),
              summary: lastAssistant?.text?.trim().slice(0, 220) || 'Codex 定时轮次已结束',
            };
          }
          return {
            phase: rtState === 'running' ? 'running' : 'unknown',
            hasPendingApproval: hasApproval,
            ...(hist?.runtime?.turnId ? { turnId: hist.runtime.turnId } : {}),
          };
        } catch {
          return null;
        }
      }

      if (task.agent === 'easywork' && run.threadId) {
        try {
          const registry = new UnifiedPeerRegistry();
          const ewPeers = registry
            .listPeers()
            .filter((p) => p.agentId === 'easywork' && p.authorizationStatus === 'authorized');
          const ewPeer =
            ewPeers.find((p) =>
              p.routes.some(
                (r) => r.endpoint.includes('127.0.0.1') || r.endpoint.includes('localhost'),
              ),
            ) ?? ewPeers[0];
          if (!ewPeer) return null;
          const hist = (await fetchEasyWorkHistory(registry, ewPeer.id, {
            threadId: run.threadId,
            limit: 5,
          })) as unknown as {
            runtime?: { state?: string; approvals?: unknown[] };
            messages?: Array<{ role?: string; text?: string; updatedAt?: string }>;
          };
          const rtState = hist?.runtime?.state ?? 'unknown';
          const hasApproval =
            Array.isArray(hist?.runtime?.approvals) && hist.runtime!.approvals!.length > 0;
          if (rtState === 'idle') {
            const lastAssistant = [...(hist.messages ?? [])]
              .reverse()
              .find((m) => m.role === 'assistant');
            return {
              phase: 'completed',
              hasPendingApproval: hasApproval,
              ...(lastAssistant?.updatedAt ? { finishedAt: lastAssistant.updatedAt } : {}),
              summary: lastAssistant?.text?.trim().slice(0, 220) || 'EasyWork 定时轮次已结束',
            };
          }
          return {
            phase: rtState === 'running' ? 'running' : 'unknown',
            hasPendingApproval: hasApproval,
          };
        } catch {
          return null;
        }
      }
      return null;
    },

    async archiveSession({ task, run }) {
      if (task.agent === 'antigravity' && antigravity && run.conversationId) {
        acceptAntigravityChatAction(antigravity.binding, {
          clientOperationId: randomUUID(),
          hostId: session.hostId,
          target: antigravity.target,
          targetKey: machineRuntimeTargetKey(antigravity.target),
          threadId: run.conversationId,
          action: 'archive',
        });
      } else if (task.agent === 'codex' && chatActions && run.threadId) {
        await chatActions.submit(
          parseChatActionRequest({
            clientOperationId: randomUUID(),
            hostId: session.hostId,
            threadId: run.threadId,
            action: 'archive',
            target: session.readingTarget(),
          }),
        );
      } else if (task.agent === 'easywork' && run.threadId) {
        const registry = new UnifiedPeerRegistry();
        const ewPeers = registry
          .listPeers()
          .filter((p) => p.agentId === 'easywork' && p.authorizationStatus === 'authorized');
        const ewPeer =
          ewPeers.find((p) =>
            p.routes.some(
              (r) => r.endpoint.includes('127.0.0.1') || r.endpoint.includes('localhost'),
            ),
          ) ?? ewPeers[0];
        if (ewPeer) {
          await setEasyWorkThreadArchived(registry, ewPeer.id, {
            threadId: run.threadId,
            archived: true,
            operationId: randomUUID(),
          });
        }
      }
    },
  };
  const scheduledTasks = new ScheduledTaskEngine({
    directory: join(directory, 'scheduled-tasks'),
    hostId: session.hostId,
    hostName: hostDisplayName,
    dispatcher: scheduledTaskDispatcher,
    autoStart: process.env.HOST_AGENT_SCHEDULER !== '0',
  });
  const remoteAttentionSubscriber = new RemoteAttentionSubscriber({
    selfHostId: session.hostId,
    onEvent: (event) => {
      eventSubscriptionsHolder.current?.handleIncomingEvent(event);
    },
    onSnapshotReconciled: (params) => {
      eventSubscriptionsHolder.current?.handleRemoteSnapshotReconciled(params);
    },
  });
  const eventActionDispatcher = new EventActionDispatcher({
    selfHostId: session.hostId,
    codexSession: session,
    getAntigravity: () =>
      antigravity ? { binding: antigravity.binding, target: antigravity.target } : undefined,
  });
  const eventSubscriptions = new EventSubscriptionEngine({
    directory: eventSubDir,
    hostId: session.hostId,
    hostName: hostDisplayName,
    attentionHub,
    remoteSubscriber: remoteAttentionSubscriber,
    dispatcher: eventActionDispatcher,
    verifyOwnerBinding: (binding, rule) => {
      try {
        const bindings = privateConnections.list(session.readingTarget());
        const found = bindings.find((b) => b.publicKeySha256 === binding.publicKeySha256);
        if (!found || found.revoked || found.expired) return false;
        // Trust live `found.expired` (which respects extended grant expiry); only fall back to
        // creation-time snapshot if `found.expiresAt` is absent.
        if (found.expiresAt === undefined && binding.expiresAt) {
          const expMs = Date.parse(binding.expiresAt);
          if (Number.isFinite(expMs) && Date.now() >= expMs) return false;
        }
        const liveAllowed = new Set<string>(found.allowedAgents ?? ['codex', 'antigravity']);
        if (rule.handler.agent === 'easywork' || !liveAllowed.has(rule.handler.agent)) {
          return false;
        }
        if (rule.match.agents.length === 0) {
          if (!liveAllowed.has('codex') || !liveAllowed.has('antigravity')) return false;
        } else {
          for (const a of rule.match.agents) {
            if (a === 'easywork' || !liveAllowed.has(a)) return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    },
  });
  eventSubscriptionsHolder.current = eventSubscriptions;
  if (needsCodexObservation()) {
    session.setNotificationDiscovery(true);
    void monitor(true);
  }
  const getCombinedAttentionSnapshot = async (
    includeRemote = false,
    allowedAgents?: readonly HubEventAgent[] | null,
  ) => {
    await attentionHub.ensureFreshSnapshot();
    const localSnap = attentionHub.snapshot(allowedAgents);
    if (!includeRemote || allowedAgents) {
      return localSnap;
    }
    const remoteItems = remoteAttentionSubscriber.listRemoteActiveItems();
    const merged = [...localSnap.items, ...remoteItems].sort(
      (a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt),
    );
    return { ...localSnap, items: merged };
  };
  const listEventRoutingTargets = async (
    caller: EventSubscriptionCallerContext = { isLocalOwner: true },
  ): Promise<EventRoutingTargetsResult> => {
    const allowedSet = caller.isLocalOwner ? null : new Set(caller.allowedAgents ?? []);
    const localAgents: HubEventAgent[] = [];
    if (!allowedSet || allowedSet.has('codex')) localAgents.push('codex');
    if (antigravity && (!allowedSet || allowedSet.has('antigravity')))
      localAgents.push('antigravity');
    const localConversations: EventRoutingConversationOption[] = [];

    if (!allowedSet || allowedSet.has('codex')) {
      try {
        const ws = workspaceView ? await workspaceView.workspace() : await session.workspace();
        const projName = new Map(ws.projects.map((p) => [p.id, p.name]));
        for (const t of ws.threads) {
          if (t.archived) continue;
          localConversations.push({
            agent: 'codex',
            id: t.id,
            title: t.title || t.id,
            projectId: t.projectId ?? null,
            ...(t.projectId && projName.get(t.projectId)
              ? { projectName: projName.get(t.projectId)! }
              : {}),
            state: t.state || 'unknown',
            ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
          });
        }
      } catch {
        /* Codex catalog temporarily unavailable */
      }
    }

    if (antigravity && (!allowedSet || allowedSet.has('antigravity'))) {
      try {
        const snap = readAntigravityConversationsSnapshot(antigravity.binding);
        const projName = new Map((snap.projects ?? []).map((p) => [p.id, p.name]));
        for (const c of snap.conversations) {
          if (c.archived === true) continue;
          localConversations.push({
            agent: 'antigravity',
            id: c.id,
            title: c.title?.trim() || c.summary?.trim() || c.id,
            projectId: c.projectId ?? null,
            ...(c.projectId && projName.get(c.projectId)
              ? { projectName: projName.get(c.projectId)! }
              : {}),
            state: c.runState || 'UNKNOWN',
            ...(c.pinned === true ? { pinned: true } : {}),
            ...(c.updateTime || c.lastActivityAt || c.createTime
              ? { updatedAt: c.updateTime ?? c.lastActivityAt ?? c.createTime }
              : {}),
          });
        }
      } catch {
        /* Antigravity catalog temporarily unavailable */
      }
    }

    const hosts: EventRoutingHostOption[] = [
      {
        hostId: session.hostId,
        name: hostDisplayName,
        isLocal: true,
        agents: localAgents,
        supportsAttentionStream: true,
        authorizationStatus: 'authorized',
      },
    ];

    if (caller.isLocalOwner) {
      try {
        const registry = new UnifiedPeerRegistry();
        const peers = registry.listPeers();
        const localEw = peers.find(
          (p) =>
            p.agentId === 'easywork' &&
            p.authorizationStatus === 'authorized' &&
            p.routes.some((r) => {
              try {
                const h = new URL(r.endpoint).hostname.replace(/^\[|\]$/g, '').toLowerCase();
                return h === '127.0.0.1' || h === 'localhost' || h === '::1';
              } catch {
                return false;
              }
            }),
        );
        if (localEw) {
          localAgents.push('easywork');
          try {
            const ewWs = await Promise.race([
              fetchEasyWorkWorkspace(registry, localEw.id, {
                archived: 'active',
                threadsOnly: true,
                limit: 80,
              }),
              new Promise<null>((resolveTimeout) => setTimeout(() => resolveTimeout(null), 1_500)),
            ]);
            if (ewWs) {
              for (const t of ewWs.threads) {
                localConversations.push({
                  agent: 'easywork',
                  id: t.id,
                  title: t.title || t.id,
                  projectId: t.projectId ?? null,
                  ...(t.projectName ? { projectName: t.projectName } : {}),
                  state: t.state || 'unknown',
                  ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
                });
              }
            }
          } catch {
            /* Local EasyWork temporarily unavailable */
          }
        }
        const seenHostIds = new Set<string>([session.hostId]);
        for (const peer of peers) {
          if (peer.authorizationStatus !== 'authorized') continue;
          if (peer.agentId === 'codex' && !seenHostIds.has(peer.target.hostId)) {
            seenHostIds.add(peer.target.hostId);
            const peerAgents: HubEventAgent[] = ['codex'];
            if (peer.supportsAntigravity || peer.capabilities.includes('antigravity:desktop:v2')) {
              peerAgents.push('antigravity');
            }
            hosts.push({
              hostId: peer.target.hostId,
              name: peer.alias || peer.name || peer.target.hostId,
              isLocal: false,
              agents: peerAgents,
              supportsAttentionStream: peer.capabilities.includes(ATTENTION_STREAM_CAPABILITY),
              authorizationStatus: peer.authorizationStatus,
            });
          } else if (
            peer.agentId === 'easywork' &&
            peer.id !== localEw?.id &&
            !seenHostIds.has(peer.target.hostId)
          ) {
            seenHostIds.add(peer.target.hostId);
            hosts.push({
              hostId: peer.target.hostId,
              name: peer.alias || peer.name || peer.target.hostId,
              isLocal: false,
              agents: ['easywork'],
              supportsAttentionStream: false,
              authorizationStatus: peer.authorizationStatus,
            });
          }
        }
      } catch {
        /* Peer registry unreadable */
      }
    }

    localConversations.sort((a, b) => {
      const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return tb - ta;
    });

    return {
      hostId: session.hostId,
      hostName: hostDisplayName,
      checkedAt: new Date().toISOString(),
      hosts,
      localConversations: localConversations.slice(0, 120),
    };
  };
  let fencedSuggestionPending = false;
  let suggestionDiagnosticRequest = 0;
  const handler = async (
    request: IncomingMessage,
    response: ServerResponse,
    dispatchContext: { transport: 'direct' | 'relay' | 'p2p'; networkMode: NetworkMode } = {
      transport: 'direct',
      networkMode: 'direct',
    },
  ) => {
    receivingDeadline(request, response);
    const requestStartedAt = performance.now();
    const requestId = randomUUID();
    response.setHeader('X-Agent-Hub-Diagnostic-Id', requestId);
    // Diagnostics still retain a safe pathname when auth/origin rejects before
    // routing; raw query bytes never enter the event schema.
    let diagnosticPathname = '/other';
    try {
      diagnosticPathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    } catch {
      /* Invalid target retains only a fixed label. */
    }
    let requestURL: URL | undefined;
    let operationId: string | undefined;
    try {
      if (request.headers.origin) throw new RuntimeError(403, '不接受浏览器跨域请求');
      const supplied = Buffer.from((request.headers.authorization ?? '').replace(/^Bearer /, ''));
      const expected = Buffer.from(token);
      const hostAccessKeyAuthenticated = privateConnectionHostKeyAuthorized(supplied, expected);
      const deviceAuth = hostAccessKeyAuthenticated
        ? null
        : privateConnections.authenticate(supplied, session.readingTarget());
      if (!request.headers.authorization?.startsWith('Bearer ')) {
        throw new RuntimeError(401, '客户端密钥无效或已撤销');
      }
      if (!hostAccessKeyAuthenticated && (!deviceAuth || !deviceAuth.ok)) {
        if (deviceAuth && deviceAuth.reason === 'expired') {
          throw new RuntimeError(
            401,
            '临时授权已到期，请向对方申请新的授权码',
            'AUTH_GRANT_EXPIRED',
          );
        }
        throw new RuntimeError(401, '客户端密钥无效或已撤销');
      }
      const authenticatedDevice = deviceAuth && deviceAuth.ok ? deviceAuth : null;
      const authenticatedDeviceSha = authenticatedDevice?.publicKeySha256 ?? null;
      if (authenticatedDeviceSha) {
        const untrack = trackDeviceChannel(authenticatedDeviceSha, () => {
          if (!response.destroyed) response.destroy();
          if (request.socket && !request.socket.destroyed) request.socket.destroy();
        });
        response.once('close', untrack);
        response.once('finish', untrack);
      }
      try {
        requestURL = new URL(request.url ?? '/', 'http://localhost');
      } catch {
        throw new RuntimeError(400, '无效请求地址', 'INVALID_REQUEST_TARGET');
      }
      const url = requestURL;
      if (
        (url.pathname === '/v1/private-connections/status' ||
          url.pathname === '/v1/private-connections/revoke') &&
        (await privateConnectionManagementRoute(request, response, url, {
          hostAccessKeyAuthenticated,
          connections: privateConnections,
          target: session.readingTarget(),
          body,
        }))
      )
        return;
      const isAntigravityPath = isAntigravityRoutePath(url.pathname);
      const earlyScopedTarget = url.searchParams.get('target');
      let parsedQueryTarget: ReturnType<typeof parseNotificationTarget> | undefined;
      if (earlyScopedTarget !== null) {
        try {
          if (earlyScopedTarget.length > 8192) throw new Error('target-too-large');
          parsedQueryTarget = parseNotificationTarget(JSON.parse(earlyScopedTarget));
        } catch {
          throw new RuntimeError(400, '无效操作目标');
        }
      }
      // Enforce per-agent route and target scope restrictions for grant-issued device credentials
      if (authenticatedDevice) {
        assertDeviceRouteScope(
          request.method ?? 'GET',
          url.pathname,
          authenticatedDevice.allowedAgents,
          parsedQueryTarget?.agentId,
        );
      }
      if (
        request.method === 'POST' &&
        (url.pathname === '/v1/private-connections/reciprocal/prepare' ||
          url.pathname === '/v1/private-connections/reciprocal/complete')
      ) {
        if (!authenticatedDevice) {
          throw new RuntimeError(
            403,
            '双向反向交换仅允许使用设备授权凭据调用',
            'RECIPROCAL_DEVICE_AUTH_REQUIRED',
          );
        }
        if (
          url.searchParams.get('hostId') !== session.hostId ||
          [...url.searchParams.keys()].some((k) => k !== 'hostId') ||
          url.searchParams.getAll('hostId').length !== 1
        ) {
          throw new RuntimeError(400, '双向反向交换必须指定当前电脑 hostId');
        }
        const limitBytes =
          url.pathname === '/v1/private-connections/reciprocal/prepare' ? 4096 : 24_576;
        let payload: unknown;
        try {
          payload = JSON.parse((await body(request, limitBytes)).toString('utf8'));
        } catch (error) {
          if (error instanceof RuntimeError) throw error;
          throw new RuntimeError(400, '无效 JSON');
        }
        const currentTarget = session.readingTarget();
        if (url.pathname === '/v1/private-connections/reciprocal/prepare') {
          json(
            response,
            200,
            reciprocalPairing.prepare(authenticatedDevice, payload, currentTarget),
          );
          return;
        }
        const completed = await reciprocalPairing.complete(
          authenticatedDevice,
          payload,
          currentTarget,
          {
            transport: dispatchContext.transport,
            ...(request.socket.remoteAddress
              ? { remoteAddress: request.socket.remoteAddress }
              : {}),
          },
        );
        json(response, 200, completed);
        return;
      }
      if (isAntigravityPath) {
        if (!antigravity) throw new RuntimeError(404, 'Antigravity desktop is not configured');
        if (
          (url.searchParams.has('read') || url.searchParams.has('readId')) &&
          ['/v1/antigravity/attachments', '/v1/antigravity/attachments/resolve'].includes(
            url.pathname,
          )
        ) {
          if (!rangeReadsEnabled) throw new RuntimeError(501, '此电脑未启用视频分段读取');
          const agyThreadId =
            url.searchParams.get('threadId') ?? url.searchParams.get('conversationId') ?? '';
          const sourceId = url.searchParams.get('id') ?? '';
          const quality = (() => {
            try {
              return parseAttachmentReadQuality(url.searchParams.get('quality'));
            } catch {
              throw new RuntimeError(400, '视频画质参数无效');
            }
          })();
          if (
            url.searchParams.get('read') !== ATTACHMENT_READ_MODE ||
            (url.searchParams.has('hostId') && url.searchParams.get('hostId') !== session.hostId) ||
            !parsedQueryTarget ||
            machineRuntimeTargetKey(parsedQueryTarget) !==
              machineRuntimeTargetKey(antigravity.target) ||
            [...url.searchParams.keys()].some(
              (key) =>
                ![
                  'hostId',
                  'target',
                  'threadId',
                  'conversationId',
                  'id',
                  'read',
                  'readId',
                  'quality',
                ].includes(key) || url.searchParams.getAll(key).length !== 1,
            ) ||
            !agyThreadId ||
            !sourceId
          ) {
            throw new RuntimeError(400, '视频读取必须指定准确目标及具名资源');
          }
          const scope = attachmentReadScope(
            machineRuntimeTargetKey(antigravity.target),
            request.headers.authorization ?? '',
          );
          const readId = url.searchParams.get('readId') ?? '';
          const assertAntigravityTarget = () => {
            if (!antigravity) throw new RuntimeError(404, 'Antigravity desktop is not configured');
            if (
              parsedQueryTarget &&
              machineRuntimeTargetKey(parsedQueryTarget) !==
                machineRuntimeTargetKey(antigravity.target)
            ) {
              throw new RuntimeError(409, 'Antigravity 运行目标已变化，请刷新连接');
            }
          };
          if (url.pathname === '/v1/antigravity/attachments/resolve' && request.method === 'GET') {
            const preparation = await antigravity.mediaReads.prepare(
              readId,
              scope,
              agyThreadId,
              sourceId,
              quality,
            );
            assertAntigravityTarget();
            json(response, 200, {
              hostId: session.hostId,
              readTarget: antigravity.target,
              threadId: agyThreadId,
              sourceAttachmentId: sourceId,
              ...preparation,
            });
          } else if (
            url.pathname === '/v1/antigravity/attachments/resolve' &&
            request.method === 'DELETE'
          ) {
            await antigravity.mediaReads.cancel(readId, scope, agyThreadId, sourceId);
            json(response, 200, { readId, phase: 'cancelled' });
          } else if (
            url.pathname === '/v1/antigravity/attachments' &&
            ['GET', 'HEAD'].includes(request.method ?? '')
          ) {
            await antigravity.mediaReads.serve(
              request,
              response,
              readId,
              scope,
              agyThreadId,
              sourceId,
              assertAntigravityTarget,
            );
          } else {
            throw new RuntimeError(405, '视频读取方法不支持');
          }
          return;
        }
        if (
          ['GET', 'HEAD'].includes(request.method ?? '') &&
          url.pathname === '/v1/antigravity/attachments'
        ) {
          if (
            url.searchParams.get('hostId') !== session.hostId ||
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'threadId', 'conversationId', 'id', 'target'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          ) {
            throw new RuntimeError(400, '无效 Antigravity 附件下载请求');
          }
          if (
            parsedQueryTarget &&
            machineRuntimeTargetKey(parsedQueryTarget) !==
              machineRuntimeTargetKey(antigravity.target)
          ) {
            throw new RuntimeError(409, 'Antigravity 运行目标已变化，请刷新连接');
          }
          const convId =
            url.searchParams.get('threadId') ?? url.searchParams.get('conversationId') ?? '';
          const attId = url.searchParams.get('id') ?? '';
          const opened = await antigravity.attachments.openVerifiedAttachment(convId, attId);
          try {
            const { record, handle, assertCurrent } = opened;
            const total = record.sizeBytes;
            const rangeHeader = request.headers.range;
            if (request.method === 'HEAD') {
              response.writeHead(200, {
                'Content-Type': record.mediaType,
                'Content-Length': String(total),
                'Accept-Ranges': 'bytes',
                'X-Content-SHA256': record.sha256,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              });
              response.end();
              return;
            }
            const streamAttachment = async (start: number, end: number) => {
              const targetGuard = new Transform({
                highWaterMark: ATTACHMENT_READ_CHUNK_BYTES,
                transform(chunk, _encoding, done) {
                  if (
                    parsedQueryTarget &&
                    antigravity &&
                    machineRuntimeTargetKey(parsedQueryTarget) !==
                      machineRuntimeTargetKey(antigravity.target)
                  ) {
                    done(new RuntimeError(409, 'Antigravity 运行目标已变化，请刷新连接'));
                    return;
                  }
                  done(null, chunk);
                },
              });
              await pipeline(
                handle.createReadStream({
                  start,
                  end,
                  autoClose: false,
                  highWaterMark: ATTACHMENT_READ_CHUNK_BYTES,
                }),
                targetGuard,
                response,
              );
            };
            if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
              let range;
              try {
                range = attachmentReadRange(rangeHeader.trim(), total);
              } catch (error) {
                if (!(error instanceof AttachmentRangeError)) throw error;
                if (error.status === 416) {
                  response.writeHead(416, {
                    'Content-Range': `bytes */${total}`,
                    'Cache-Control': 'no-store',
                  });
                  response.end();
                  return;
                }
                throw new RuntimeError(error.status, error.message);
              }
              await assertCurrent();
              response.writeHead(206, {
                'Content-Type': record.mediaType,
                'Content-Length': String(range.end - range.start + 1),
                'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
                'Accept-Ranges': 'bytes',
                'X-Content-SHA256': record.sha256,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
              });
              await streamAttachment(range.start, range.end);
              return;
            }
            await assertCurrent();
            response.writeHead(200, {
              'Content-Type': record.mediaType,
              'Content-Length': String(total),
              'Accept-Ranges': 'bytes',
              'X-Content-SHA256': record.sha256,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            if (total === 0) {
              response.end();
              return;
            }
            await streamAttachment(0, total - 1);
          } finally {
            await opened.handle.close();
          }
          return;
        }
        const abortController = new AbortController();
        const abortWait = () => abortController.abort();
        request.on('aborted', abortWait);
        response.on('close', abortWait);
        try {
          const payload = await antigravity.respond(request, url, body, abortController.signal);
          if (request.method === 'GET') {
            await sendReadJSON(request, response, payload);
          } else {
            json(response, 200, payload);
          }
        } catch (error) {
          if (!(error instanceof BridgeError)) throw error;
          throw new RuntimeError(error.status, error.message);
        } finally {
          request.off('aborted', abortWait);
          response.off('close', abortWait);
        }
        return;
      }
      if (await devPreviews.control(request, response, url)) return;
      if (url.pathname === '/v1/project-git' || url.pathname === '/v1/project-git/files') {
        if (request.method !== 'GET') {
          response.setHeader('Allow', 'GET');
          throw new RuntimeError(405, 'Git 状态仅支持只读查询');
        }
        if (!projectGitAvailable) throw new RuntimeError(501, '此电脑尚未提供 Git 状态查询');
        const filePage = url.pathname.endsWith('/files');
        const keys = [
          'target',
          'projectId',
          'hostId',
          ...(filePage ? ['worktreeId', 'snapshotId', 'cursor'] : ['refresh']),
        ];
        if (
          [...url.searchParams.keys()].some(
            (key) => !keys.includes(key) || url.searchParams.getAll(key).length !== 1,
          ) ||
          url.searchParams.getAll('target').length !== 1 ||
          (url.searchParams.has('hostId') && url.searchParams.get('hostId') !== session.hostId)
        )
          throw new RuntimeError(400, 'Git 查询必须指定完整机器与项目目标');
        let target, projectId;
        try {
          const raw = url.searchParams.get('target')!;
          if (raw.length > 8192) throw new Error('target');
          target = parseUsageTarget(JSON.parse(raw));
          projectId = parseProjectGitId(url.searchParams.get('projectId'));
        } catch {
          throw new RuntimeError(400, '无效 Git 查询目标');
        }
        const currentKey = usageTargetKey(usageTarget(session.readingTarget()));
        if (usageTargetKey(target) !== currentKey)
          throw new RuntimeError(409, '运行目标已变化，请刷新连接');
        const catalog = workspaceView ? await workspaceView.workspace() : await session.workspace();
        const project = catalog.projects.find(
          (project) => project.id === projectId && project.hostId === session.hostId,
        );
        if (!project) throw new RuntimeError(404, '当前电脑没有此项目');
        let value;
        if (filePage) {
          let tree, snapshot;
          try {
            tree = parseProjectGitId(url.searchParams.get('worktreeId'));
            snapshot = parseProjectGitId(url.searchParams.get('snapshotId'));
          } catch {
            throw new RuntimeError(400, '无效工作区快照');
          }
          value = projectGit.files(
            projectId,
            project.roots,
            target,
            tree,
            snapshot,
            url.searchParams.get('cursor'),
          );
        } else {
          if (url.searchParams.has('refresh') && url.searchParams.get('refresh') !== '1')
            throw new RuntimeError(400, '无效刷新参数');
          value = await projectGit.read(
            projectId,
            project.roots,
            target,
            url.searchParams.get('refresh') === '1',
          );
        }
        if (currentKey !== usageTargetKey(usageTarget(session.readingTarget())))
          throw new RuntimeError(409, '运行目标已变化，请刷新连接');
        if (Buffer.byteLength(JSON.stringify(value)) > PROJECT_GIT_MAX_BYTES)
          throw new RuntimeError(413, '仓库摘要过大，请缩小项目范围');
        json(response, 200, value);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/usage') {
        response.setHeader('Cache-Control', 'no-store');
        if (
          [...url.searchParams.keys()].some((key) => key !== 'target') ||
          url.searchParams.getAll('target').length !== 1
        )
          throw new RuntimeError(400, '额度读取必须指定完整运行目标');
        let target;
        try {
          target = parseUsageTarget(JSON.parse(url.searchParams.get('target')!));
        } catch {
          throw new RuntimeError(400, '无效额度目标');
        }
        if (usageTargetKey(target) !== usageTargetKey(usageTarget(session.readingTarget())))
          throw new RuntimeError(409, '运行目标已变化，请刷新连接');
        json(response, 200, await session.usage(requestId));
        return;
      }
      const commandTarget = parsedQueryTarget;
      const isTargetBoundAntigravity = commandTarget?.agentId === 'antigravity';
      const allowAntigravityTargetRoute =
        url.pathname === '/v1/uploads' ||
        url.pathname.startsWith('/v1/uploads/') ||
        url.pathname.startsWith('/v1/voice/') ||
        url.pathname === '/v1/file-transfers' ||
        url.pathname === '/v1/file-transfers/content' ||
        url.pathname === '/v1/scheduled-tasks' ||
        url.pathname.startsWith('/v1/scheduled-tasks/') ||
        url.pathname === '/v1/attention' ||
        url.pathname === '/v1/attention/events' ||
        url.pathname === '/v1/event-subscriptions' ||
        url.pathname.startsWith('/v1/event-subscriptions/') ||
        url.pathname.startsWith('/v1/notifications/') ||
        url.pathname === '/v1/connection-routes' ||
        url.pathname === '/v1/discovery/peers' ||
        url.pathname === '/v1/discovery/networks';
      if (isTargetBoundAntigravity && !allowAntigravityTargetRoute) {
        throw new RuntimeError(409, '运行目标与接口所属客户端不匹配');
      }
      const verifyCommandTarget = () => {
        if (!commandTarget) return;
        if (commandTarget.agentId === 'antigravity') {
          if (!antigravity) throw new RuntimeError(404, 'Antigravity desktop is not configured');
          if (
            machineRuntimeTargetKey(commandTarget) !== machineRuntimeTargetKey(antigravity.target)
          ) {
            throw new RuntimeError(409, '运行目标已变化，请刷新连接');
          }
          return;
        }
        const current = session.readingTarget();
        if (
          commandTarget.agentId !== current.agentId ||
          commandTarget.hostId !== current.hostId ||
          commandTarget.workspaceId !== current.workspaceId ||
          commandTarget.runtimeId !== current.runtimeId
        )
          throw new RuntimeError(409, '运行目标已变化，请刷新连接');
      };
      verifyCommandTarget();
      if (url.pathname === '/v1/uploads' || url.pathname.startsWith('/v1/uploads/')) {
        if (
          !commandTarget ||
          url.searchParams.get('hostId') !== session.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'target', 'id', 'offset'].includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          )
        )
          throw new RuntimeError(400, '上传必须指定准确机器运行目标');
        let activeUploads: ResumableUploads;
        let activeTarget: ReturnType<typeof session.readingTarget>;
        if (isTargetBoundAntigravity) {
          if (!antigravity || !antigravityUploads) {
            throw new RuntimeError(404, 'Antigravity desktop is not configured');
          }
          activeUploads = antigravityUploads;
          activeTarget = antigravity.target;
        } else {
          const currentUploadTarget = session.readingTarget();
          if (
            currentUploadTarget.agentId !== uploadTarget.agentId ||
            currentUploadTarget.hostId !== uploadTarget.hostId ||
            currentUploadTarget.workspaceId !== uploadTarget.workspaceId ||
            currentUploadTarget.runtimeId !== uploadTarget.runtimeId
          )
            throw new RuntimeError(409, '上传运行目标已变化，请刷新连接');
          activeUploads = uploads;
          activeTarget = currentUploadTarget;
        }
        const id = url.searchParams.get('id') ?? '';
        let result;
        if (request.method === 'GET' && url.pathname === '/v1/uploads/capabilities') {
          if (dispatchContext.transport !== 'relay') {
            response.setHeader(DIRECT_UPLOAD_CHUNK_HEADER, String(DIRECT_UPLOAD_CHUNK_BYTES));
          }
          result = {
            version: 1,
            target: activeTarget,
            maxChunkBytes: UPLOAD_CHUNK_BYTES,
          };
        } else if (request.method === 'POST' && url.pathname === '/v1/uploads') {
          let input: unknown;
          try {
            input = JSON.parse((await body(request, 8192)).toString('utf8'));
          } catch {
            throw new RuntimeError(400, '无效上传清单', 'INVALID_UPLOAD_MANIFEST');
          }
          const controller = new AbortController();
          const disconnected = () => {
            if (!response.writableFinished) controller.abort();
          };
          request.once('aborted', disconnected);
          response.once('close', disconnected);
          try {
            if (request.aborted || response.destroyed) disconnected();
            result = await activeUploads.prepare(input, controller.signal);
          } finally {
            request.off('aborted', disconnected);
            response.off('close', disconnected);
          }
        } else if (request.method === 'GET' && url.pathname === '/v1/uploads') {
          result = await activeUploads.status(id);
        } else if (request.method === 'POST' && url.pathname === '/v1/uploads/chunk') {
          if (
            request.headers['content-type'] !== 'application/octet-stream' ||
            !/^(0|[1-9]\d*)$/.test(url.searchParams.get('offset') ?? '')
          )
            throw new RuntimeError(400, '无效上传分块', 'INVALID_UPLOAD_CHUNK');
          const chunkLimit =
            dispatchContext.transport === 'relay' ? UPLOAD_CHUNK_BYTES : DIRECT_UPLOAD_CHUNK_BYTES;
          result = await activeUploads.chunk(
            id,
            Number(url.searchParams.get('offset')),
            text(request.headers['x-content-sha256']),
            await body(request, chunkLimit),
            chunkLimit,
          );
        } else if (request.method === 'POST' && url.pathname === '/v1/uploads/complete') {
          result = await activeUploads.complete(id);
        } else if (request.method === 'POST' && url.pathname === '/v1/uploads/cancel') {
          result = await activeUploads.cancel(id);
        } else throw new RuntimeError(405, '上传操作不支持', 'METHOD_NOT_ALLOWED');
        verifyCommandTarget();
        json(response, 200, result);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/connection-routes') {
        if (url.searchParams.get('hostId') !== session.hostId || [...url.searchParams].length !== 1)
          throw new RuntimeError(400, '连接路径请求必须指定当前电脑');
        const routes: CodexConnectionRoutes = {
          version: 1,
          target: session.readingTarget(),
          httpsEndpoints,
        };
        json(response, 200, routes);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/discovery/peers') {
        if (
          url.searchParams.get('hostId') !== session.hostId ||
          [...url.searchParams].length !== 1 ||
          [...url.searchParams.keys()].some((key) => key !== 'hostId')
        )
          throw new RuntimeError(400, '发现请求必须指定当前电脑');
        const snapshot: VPNDiscoverySnapshot = {
          version: 1,
          target: session.readingTarget(),
          peers: await vpnDirectory.peers(),
        };
        json(response, 200, snapshot);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/discovery/networks') {
        if (url.searchParams.get('hostId') !== session.hostId || [...url.searchParams].length !== 1)
          throw new RuntimeError(400, '网络发现请求必须指定当前电脑');
        // This branch is behind the ordinary device/Host authorization above.
        // It exposes local interface scope only, never Headscale credentials or
        // an assertion that this phone has permission to access that network.
        json(response, 200, {
          version: 1,
          target: session.readingTarget(),
          networks: new SystemDirectAddressProvider().networks(),
        });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/host' && direct) {
        json(response, 200, direct.descriptor());
        return;
      }
      const readerId = url.searchParams.get('readerId') ?? undefined;
      if (readerId !== undefined && !/^[a-f0-9]{64}$/.test(readerId))
        throw new RuntimeError(400, '无效阅读身份');
      if (request.method === 'GET' && url.pathname === '/healthz') {
        if (authenticatedDevice && !authenticatedDevice.allowedAgents.includes('codex')) {
          const scopedCaps = filterScopedCapabilities(
            mergeHostCapabilities(['health']),
            authenticatedDevice.allowedAgents,
          );
          json(response, 200, {
            service: 'host-agent',
            status: antigravity?.ready() ? 'ok' : 'degraded',
            protocolVersion: '0.1',
            capabilities: scopedCaps,
          });
          return;
        }
        await session.refreshDesktopCreationAvailability();
        const allCaps = mergeHostCapabilities(['health', ...session.capabilities]);
        json(response, 200, {
          service: 'host-agent',
          status:
            !session.ready || workspaceView?.status.state === 'unavailable' ? 'degraded' : 'ok',
          ...(workspaceView ? { workspaceCatalog: workspaceView.status } : {}),
          protocolVersion: '0.1',
          capabilities: authenticatedDevice
            ? filterScopedCapabilities(allCaps, authenticatedDevice.allowedAgents)
            : allCaps,
          persistence: session.persistenceStatus,
          runtime: session.diagnosticStatus(),
          diagnostics: {
            bootId: diagnostics.bootId,
            fingerprint: diagnostics.fingerprint,
            ...diagnostics.status(),
          },
        });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/projects/creations') {
        if (!workspaceView) throw new RuntimeError(404, '此连接没有项目创建回执');
        if (
          !commandTarget ||
          url.searchParams.get('hostId') !== session.hostId ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'target', 'id'].includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          )
        )
          throw new RuntimeError(400, '项目回执查询必须包含准确目标和原操作 ID');
        const id = url.searchParams.get('id') ?? '';
        if (!/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new RuntimeError(400, '项目操作 ID 无效');
        json(response, 200, await session.projectCreationReceipt(id));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/workspace') {
        if (url.searchParams.has('refresh') && url.searchParams.get('refresh') !== '1')
          throw new RuntimeError(400, '无效目录刷新参数');
        // Pure Antigravity grants MUST NOT read or project Codex projects/threads.
        if (authenticatedDevice && !authenticatedDevice.allowedAgents.includes('codex')) {
          const scopedCaps = filterScopedCapabilities(
            mergeHostCapabilities(['health'], dispatchContext.transport),
            authenticatedDevice.allowedAgents,
          );
          await sendReadJSON(
            request,
            response,
            {
              hostId: session.hostId,
              name: process.env.HOST_AGENT_NAME ?? 'Agent Hub Host',
              connectionMode: 'antigravity-only',
              projects: [],
              threads: [],
              nextProjectCursor: null,
              nextThreadCursor: null,
              capabilities: scopedCaps,
              ...(antigravity ? { readTarget: antigravity.target } : {}),
              authorization: {
                grantType: authenticatedDevice.grantType,
                direction: authenticatedDevice.grantDirection,
                ...(authenticatedDevice.grantId ? { grantId: authenticatedDevice.grantId } : {}),
                ...(authenticatedDevice.grantLabel
                  ? { grantLabel: authenticatedDevice.grantLabel }
                  : {}),
                ...(authenticatedDevice.reciprocalPeerId
                  ? { reciprocalPeerId: authenticatedDevice.reciprocalPeerId }
                  : {}),
                allowedAgents: authenticatedDevice.allowedAgents,
                expiresAt: authenticatedDevice.expiresAt,
              },
            },
            { conditionalEtag: true },
          );
          return;
        }
        for (const id of chatActions?.deletedThreadIds() ?? []) {
          workspaceView?.removed(id);
          session.removeSharedThread(id);
        }
        const waiter = new AbortController();
        const disconnected = () => {
          if (!response.writableFinished) waiter.abort();
        };
        response.once('close', disconnected);
        let workspace;
        try {
          workspace = workspaceView
            ? await workspaceView.workspace({
                fresh: url.searchParams.get('refresh') === '1',
                signal: waiter.signal,
              })
            : await session.workspace(
                url.searchParams.get('projectCursor') ?? undefined,
                url.searchParams.get('threadCursor') ?? undefined,
              );
        } finally {
          response.removeListener('close', disconnected);
        }
        const allCaps = mergeHostCapabilities(workspace.capabilities, dispatchContext.transport);
        const scopedCaps = authenticatedDevice
          ? filterScopedCapabilities(allCaps, authenticatedDevice.allowedAgents)
          : allCaps;
        const projected = session.projectReadState(
          {
            ...workspace,
            capabilities: scopedCaps,
          },
          readerId,
        );
        await sendReadJSON(
          request,
          response,
          authenticatedDevice
            ? {
                ...projected,
                authorization: {
                  grantType: authenticatedDevice.grantType,
                  direction: authenticatedDevice.grantDirection,
                  ...(authenticatedDevice.grantId ? { grantId: authenticatedDevice.grantId } : {}),
                  ...(authenticatedDevice.grantLabel
                    ? { grantLabel: authenticatedDevice.grantLabel }
                    : {}),
                  ...(authenticatedDevice.reciprocalPeerId
                    ? { reciprocalPeerId: authenticatedDevice.reciprocalPeerId }
                    : {}),
                  allowedAgents: authenticatedDevice.allowedAgents,
                  expiresAt: authenticatedDevice.expiresAt,
                },
              }
            : projected,
          { conditionalEtag: true },
        );
        return;
      }
      if (url.pathname === '/v1/workspace-management') {
        if (request.method === 'POST') {
          let parsed;
          try {
            parsed = parseWorkspaceManagementRequest(
              JSON.parse((await body(request, 150_000)).toString('utf8')),
            );
          } catch {
            throw new RuntimeError(400, '无效批量管理请求');
          }
          verifyCommandTarget();
          json(response, 200, session.manageWorkspace(parsed));
        } else if (request.method === 'GET') {
          if (
            url.searchParams.get('hostId') !== session.hostId ||
            [...url.searchParams.keys()].some((key) => !['hostId', 'id', 'target'].includes(key)) ||
            [...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1)
          )
            throw new RuntimeError(400, '批量操作查询目标无效');
          let target;
          try {
            target = parseNotificationTarget(JSON.parse(url.searchParams.get('target') ?? ''));
          } catch {
            throw new RuntimeError(400, '批量操作完整目标无效');
          }
          json(
            response,
            200,
            await session.workspaceManagementStatus(url.searchParams.get('id') ?? '', target),
          );
        } else throw new RuntimeError(405, '批量管理方法不支持');
        return;
      }
      if (
        url.pathname === '/v1/scheduled-tasks' ||
        url.pathname.startsWith('/v1/scheduled-tasks/')
      ) {
        const queryHostId = url.searchParams.get('hostId');
        if (queryHostId && queryHostId !== session.hostId) {
          throw new RuntimeError(403, '电脑身份不一致');
        }
        const readJsonBody = async (): Promise<Record<string, unknown>> => {
          const rawBuf = await body(request, 64_000);
          if (rawBuf.length === 0) return {};
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBuf.toString('utf8'));
          } catch {
            throw new RuntimeError(400, '无效 JSON 请求体');
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new RuntimeError(400, '无效 JSON 请求体');
          }
          return parsed as Record<string, unknown>;
        };
        const subPath = url.pathname.slice('/v1/scheduled-tasks'.length);
        if (subPath === '' || subPath === '/') {
          if (request.method === 'GET') {
            json(response, 200, scheduledTasks.listTasks());
            return;
          }
          if (request.method === 'POST') {
            const payload = await readJsonBody();
            json(
              response,
              200,
              scheduledTasks.createTask(
                payload as unknown as Parameters<ScheduledTaskEngine['createTask']>[0],
              ),
            );
            return;
          }
          throw new RuntimeError(405, '不支持的请求方法');
        }
        if (subPath === '/calendar') {
          if (request.method !== 'GET') throw new RuntimeError(405, '不支持的请求方法');
          const rangeParam = url.searchParams.get('range') ?? 'day';
          if (rangeParam !== 'day' && rangeParam !== 'week' && rangeParam !== 'month') {
            throw new RuntimeError(400, 'range 须为 day、week 或 month');
          }
          const dateParam = url.searchParams.get('date') ?? undefined;
          const includePaused = url.searchParams.get('includePaused') !== '0';
          json(
            response,
            200,
            scheduledTasks.getCalendar({
              range: rangeParam,
              ...(dateParam ? { date: dateParam } : {}),
              includePaused,
            }),
          );
          return;
        }
        const reportMatch = /^\/runs\/([^/]+)\/report$/.exec(subPath);
        if (reportMatch) {
          if (request.method !== 'POST') throw new RuntimeError(405, '不支持的请求方法');
          const payload = await readJsonBody();
          const runId = decodeURIComponent(reportMatch[1]!);
          json(
            response,
            200,
            await scheduledTasks.reportRun({
              ...(payload as unknown as Parameters<ScheduledTaskEngine['reportRun']>[0]),
              runId,
            }),
          );
          return;
        }
        const taskActionMatch = /^\/([^/]+)(?:\/(enable|disable|run|runs|update|delete))?$/.exec(
          subPath,
        );
        if (taskActionMatch) {
          const scheduleId = decodeURIComponent(taskActionMatch[1]!);
          const action = taskActionMatch[2];
          if (!action) {
            if (request.method === 'GET') {
              json(response, 200, scheduledTasks.getTask(scheduleId));
              return;
            }
            if (request.method === 'PATCH' || request.method === 'PUT') {
              const payload = await readJsonBody();
              json(
                response,
                200,
                scheduledTasks.updateTask(
                  scheduleId,
                  payload as Parameters<ScheduledTaskEngine['updateTask']>[1],
                ),
              );
              return;
            }
            if (request.method === 'DELETE') {
              json(response, 200, scheduledTasks.deleteTask(scheduleId));
              return;
            }
            throw new RuntimeError(405, '不支持的请求方法');
          }
          if (action === 'update' && request.method === 'POST') {
            const payload = await readJsonBody();
            json(
              response,
              200,
              scheduledTasks.updateTask(
                scheduleId,
                payload as Parameters<ScheduledTaskEngine['updateTask']>[1],
              ),
            );
            return;
          }
          if (action === 'delete' && request.method === 'POST') {
            json(response, 200, scheduledTasks.deleteTask(scheduleId));
            return;
          }
          if (action === 'enable' && request.method === 'POST') {
            json(response, 200, scheduledTasks.setTaskEnabled(scheduleId, true));
            return;
          }
          if (action === 'disable' && request.method === 'POST') {
            json(response, 200, scheduledTasks.setTaskEnabled(scheduleId, false));
            return;
          }
          if (action === 'run' && request.method === 'POST') {
            const payload = await readJsonBody();
            const opId =
              typeof payload.clientOperationId === 'string'
                ? payload.clientOperationId
                : typeof payload.operationId === 'string'
                  ? payload.operationId
                  : undefined;
            const triggerSource =
              typeof payload.triggerSource === 'string'
                ? (payload.triggerSource as Parameters<
                    ScheduledTaskEngine['runTaskNow']
                  >[0]['triggerSource'])
                : undefined;
            json(
              response,
              200,
              await scheduledTasks.runTaskNow({
                scheduleId,
                ...(opId ? { clientOperationId: opId } : {}),
                ...(triggerSource ? { triggerSource } : {}),
              }),
            );
            return;
          }
          if (action === 'runs' && request.method === 'GET') {
            const limitParam = url.searchParams.get('limit');
            const limit = limitParam ? Number(limitParam) : 20;
            json(
              response,
              200,
              scheduledTasks.listRuns(scheduleId, Number.isFinite(limit) ? limit : 20),
            );
            return;
          }
          throw new RuntimeError(405, '不支持的请求方法');
        }
        throw new RuntimeError(404, '未找到定时任务接口');
      }
      if (url.pathname === '/v1/attention' || url.pathname === '/v1/attention/events') {
        const queryHostIds = url.searchParams.getAll('hostId');
        if (queryHostIds.length !== 1 || queryHostIds[0] !== session.hostId) {
          throw new RuntimeError(403, '电脑身份不一致或缺少 hostId');
        }
        if (request.method !== 'GET') {
          throw new RuntimeError(405, '不支持的请求方法');
        }
        const allowedAgents = authenticatedDevice
          ? (authenticatedDevice.allowedAgents as readonly HubEventAgent[])
          : null;
        if (url.pathname === '/v1/attention') {
          const includeRemote =
            !authenticatedDevice && url.searchParams.get('includeRemote') === '1';
          json(response, 200, await getCombinedAttentionSnapshot(includeRemote, allowedAgents));
          return;
        }
        // Long-poll event stream: resume GET stream immediately so receivingDeadline does not stall
        request.resume();
        const afterParam = url.searchParams.get('after') ?? '0';
        const after = Number(afterParam);
        if (!Number.isSafeInteger(after) || after < 0) {
          throw new RuntimeError(400, '无效事件游标 after');
        }
        const epochParam = url.searchParams.get('epoch') ?? '';
        const waitMsRaw = Number(url.searchParams.get('waitMs') ?? '25000');
        const waitMs = Number.isFinite(waitMsRaw) ? waitMsRaw : 25_000;
        const includeSnapshot = url.searchParams.get('includeSnapshot') === '1';
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        request.once('aborted', onAbort);
        response.once('close', onAbort);
        try {
          if (needsCodexObservation()) {
            session.setNotificationDiscovery(true);
          }
          const batch = await attentionHub.pollEvents({
            after,
            epoch: epochParam,
            waitMs,
            includeSnapshot,
            allowedAgents,
            signal: controller.signal,
          });
          if (response.destroyed || response.writableEnded) return;
          json(response, 200, batch);
        } finally {
          request.off('aborted', onAbort);
          response.off('close', onAbort);
        }
        return;
      }
      if (
        url.pathname === '/v1/event-subscriptions' ||
        url.pathname.startsWith('/v1/event-subscriptions/')
      ) {
        const queryHostIds = url.searchParams.getAll('hostId');
        if (queryHostIds.length !== 1 || queryHostIds[0] !== session.hostId) {
          throw new RuntimeError(403, '电脑身份不一致或缺少 hostId');
        }
        const callerCtx: EventSubscriptionCallerContext = authenticatedDevice
          ? {
              isLocalOwner: false,
              publicKeySha256: authenticatedDevice.publicKeySha256,
              ...(authenticatedDevice.grantId ? { grantId: authenticatedDevice.grantId } : {}),
              expiresAt: authenticatedDevice.expiresAt ?? null,
              allowedAgents: authenticatedDevice.allowedAgents,
            }
          : { isLocalOwner: true };

        const readSubJsonBody = async (): Promise<Record<string, unknown>> => {
          const rawBuf = await body(request, 64_000);
          if (rawBuf.length === 0) return {};
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBuf.toString('utf8'));
          } catch {
            throw new RuntimeError(400, '无效 JSON 请求体');
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new RuntimeError(400, '无效 JSON 请求体');
          }
          return parsed as Record<string, unknown>;
        };

        const subPath = url.pathname.slice('/v1/event-subscriptions'.length);
        if (subPath === '' || subPath === '/') {
          if (request.method === 'GET') {
            json(response, 200, eventSubscriptions.listRules(callerCtx));
            return;
          }
          if (request.method === 'POST') {
            const payload = await readSubJsonBody();
            json(
              response,
              200,
              eventSubscriptions.createRule(
                payload as unknown as Parameters<EventSubscriptionEngine['createRule']>[0],
                callerCtx,
              ),
            );
            return;
          }
          throw new RuntimeError(405, '不支持的请求方法');
        }
        if (subPath === '/deliveries') {
          if (request.method !== 'GET') throw new RuntimeError(405, '不支持的请求方法');
          const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 20;
          const offset = url.searchParams.has('offset')
            ? Number(url.searchParams.get('offset'))
            : 0;
          json(
            response,
            200,
            eventSubscriptions.listDeliveries(
              {
                limit: Number.isFinite(limit) ? limit : 20,
                offset: Number.isFinite(offset) ? offset : 0,
              },
              callerCtx,
            ),
          );
          return;
        }
        if (subPath === '/targets') {
          if (request.method !== 'GET') throw new RuntimeError(405, '不支持的请求方法');
          json(response, 200, await listEventRoutingTargets(callerCtx));
          return;
        }
        const itemMatch = /^\/([^/]+)(?:\/(update|delete|enable|disable|deliveries|test))?$/.exec(
          subPath,
        );
        if (itemMatch) {
          const ruleId = decodeURIComponent(itemMatch[1]!);
          const action = itemMatch[2];
          if (!action) {
            if (request.method === 'GET') {
              json(response, 200, eventSubscriptions.getRule(ruleId, callerCtx));
              return;
            }
            if (request.method === 'PATCH' || request.method === 'PUT') {
              const payload = await readSubJsonBody();
              json(
                response,
                200,
                eventSubscriptions.updateRule(
                  ruleId,
                  payload as unknown as Parameters<EventSubscriptionEngine['updateRule']>[1],
                  callerCtx,
                ),
              );
              return;
            }
            if (request.method === 'DELETE') {
              json(response, 200, eventSubscriptions.deleteRule(ruleId, callerCtx));
              return;
            }
            throw new RuntimeError(405, '不支持的请求方法');
          }
          if (action === 'update' && request.method === 'POST') {
            const payload = await readSubJsonBody();
            json(
              response,
              200,
              eventSubscriptions.updateRule(
                ruleId,
                payload as unknown as Parameters<EventSubscriptionEngine['updateRule']>[1],
                callerCtx,
              ),
            );
            return;
          }
          if (action === 'delete' && request.method === 'POST') {
            json(response, 200, eventSubscriptions.deleteRule(ruleId, callerCtx));
            return;
          }
          if (action === 'enable' && request.method === 'POST') {
            json(response, 200, eventSubscriptions.setRuleEnabled(ruleId, true, callerCtx));
            return;
          }
          if (action === 'disable' && request.method === 'POST') {
            json(response, 200, eventSubscriptions.setRuleEnabled(ruleId, false, callerCtx));
            return;
          }
          if (action === 'deliveries' && request.method === 'GET') {
            const limit = url.searchParams.has('limit')
              ? Number(url.searchParams.get('limit'))
              : 20;
            const offset = url.searchParams.has('offset')
              ? Number(url.searchParams.get('offset'))
              : 0;
            json(
              response,
              200,
              eventSubscriptions.listDeliveries(
                {
                  ruleId,
                  limit: Number.isFinite(limit) ? limit : 20,
                  offset: Number.isFinite(offset) ? offset : 0,
                },
                callerCtx,
              ),
            );
            return;
          }
          if (action === 'test' && request.method === 'POST') {
            const payload = await readSubJsonBody();
            const dryRun = typeof payload.dryRun === 'boolean' ? payload.dryRun : true;
            const clientOperationId =
              typeof payload.clientOperationId === 'string' && payload.clientOperationId.trim()
                ? payload.clientOperationId.trim()
                : undefined;
            json(
              response,
              200,
              await eventSubscriptions.testRule(
                ruleId,
                { dryRun, ...(clientOperationId ? { clientOperationId } : {}) },
                callerCtx,
              ),
            );
            return;
          }
          throw new RuntimeError(405, '不支持的请求方法');
        }
        throw new RuntimeError(404, '未找到事件订阅接口');
      }
      const upload =
        request.method === 'POST' &&
        [
          '/v1/attachments',
          '/v1/desktop/creation-attachments',
          '/v1/file-transfers/content',
          '/v1/voice/transcriptions/audio',
        ].includes(url.pathname);
      let data: Record<string, unknown> = {};
      if (request.method === 'POST' && !upload) {
        try {
          data = JSON.parse(
            (
              await body(
                request,
                url.pathname === '/v1/notifications/recovery-v2/operations' ? 300_000 : 150_000,
              )
            ).toString('utf8'),
          ) as Record<string, unknown>;
        } catch (error) {
          if (error instanceof RuntimeError) throw error;
          throw new RuntimeError(400, '无效 JSON');
        }
        if (!data || typeof data !== 'object' || Array.isArray(data))
          throw new RuntimeError(400, '无效请求');
        operationId =
          text(data.clientMessageId) ||
          text(data.clientOperationId) ||
          text(data.operationId) ||
          undefined;
        const required: Record<string, string[]> = {
          '/v1/projects': ['hostId', 'name', 'directory', 'clientOperationId'],
          '/v1/threads': ['hostId', 'clientOperationId'],
          '/v1/replies': ['hostId', 'threadId', 'clientMessageId', 'text', 'mode'],
          '/v1/stop': ['hostId', 'threadId', 'turnId'],
          '/v1/queue/cancel': ['hostId', 'threadId', 'clientMessageId'],
          '/v1/queue/execute': ['hostId', 'threadId', 'clientMessageId'],
          '/v1/approvals': ['hostId', 'threadId', 'turnId', 'approvalId'],
          '/v1/desktop/creations': ['hostId', 'clientOperationId', 'text'],
          '/v1/desktop/creations/submit': ['hostId', 'clientOperationId'],
          '/v1/desktop/creations/detach': ['hostId', 'clientOperationId'],
          '/v1/desktop/open': ['hostId', 'threadId', 'clientOperationId'],
          '/v1/threads/read': ['hostId', 'threadId', 'readerId'],
          '/v1/threads/fork': ['hostId', 'threadId', 'turnId', 'clientOperationId', 'environment'],
        };
        if (
          (required[url.pathname] ?? []).some(
            (key) => typeof data[key] !== 'string' || (key !== 'text' && !text(data[key]).trim()),
          )
        )
          throw new RuntimeError(400, '缺少必填字段或字段类型错误');
        if (
          ['/v1/threads', '/v1/desktop/creations'].includes(url.pathname) &&
          data.projectId !== null &&
          (typeof data.projectId !== 'string' || !data.projectId.trim())
        )
          throw new RuntimeError(400, 'projectId 必须为有效项目 ID 或 null');
        if (url.pathname === '/v1/desktop/creations' && !Array.isArray(data.attachments))
          throw new RuntimeError(400, '首条附件清单必填');
        if (
          url.pathname === '/v1/desktop/creations/detach' &&
          typeof data.acknowledgeUncertain !== 'boolean'
        )
          throw new RuntimeError(400, '结束等待确认字段必填');
        if (
          ['/v1/replies', '/v1/desktop/creations'].includes(url.pathname) &&
          ['model', 'effort', 'permissionMode', 'speed'].some(
            (key) => data[key] !== undefined && typeof data[key] !== 'string',
          )
        )
          throw new RuntimeError(400, '生成设置类型无效');
        if (url.pathname === '/v1/replies') {
          if (
            !Array.isArray(data.attachmentIds) ||
            data.attachmentIds.some((v: unknown) => typeof v !== 'string') ||
            [
              'model',
              'effort',
              'permissionMode',
              'speed',
              'expectedTurnId',
              'collaborationMode',
              'expectedPlanId',
            ].some(
              (key) =>
                data[key] !== undefined && data[key] !== null && typeof data[key] !== 'string',
            )
          )
            throw new RuntimeError(400, '消息附件或设置无效');
        }
        if (
          ['/v1/replies', '/v1/desktop/creations'].includes(url.pathname) &&
          data.collaborationMode !== undefined &&
          (typeof data.collaborationMode !== 'string' ||
            !['plan', 'default'].includes(data.collaborationMode))
        )
          throw new RuntimeError(400, '无效计划模式');
      }
      const hostId = text(data.hostId) || url.searchParams.get('hostId');
      if (hostId !== session.hostId) throw new RuntimeError(403, '电脑身份不一致');
      // Body transfer can outlive a runtime identity change.
      verifyCommandTarget();
      if (url.pathname === '/v1/threads/actions') {
        if (!chatActions) throw new RuntimeError(409, '此连接未开放聊天管理');
        let receipt;
        if (request.method === 'POST') {
          if (
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'target'].includes(key) || url.searchParams.getAll(key).length !== 1,
            ) ||
            (url.searchParams.has('hostId') && url.searchParams.get('hostId') !== data.hostId)
          )
            throw new RuntimeError(400, '聊天操作查询目标不一致或包含未声明参数');
          let parsed;
          try {
            parsed = parseChatActionRequest(data);
          } catch {
            throw new RuntimeError(400, '无效聊天操作');
          }
          if (
            machineRuntimeTargetKey(parsed.target) !==
            machineRuntimeTargetKey(session.readingTarget())
          )
            throw new RuntimeError(409, '聊天操作运行目标已变化');
          receipt = await chatActions.submit(parsed);
        } else if (request.method === 'GET') {
          if (
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'target', 'threadId', 'id'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          )
            throw new RuntimeError(400, '无效回执查询');
          receipt = chatActions.status(
            url.searchParams.get('threadId') ?? '',
            url.searchParams.get('id') ?? '',
          );
          if (
            machineRuntimeTargetKey(receipt.target) !==
            machineRuntimeTargetKey(session.readingTarget())
          )
            throw new RuntimeError(409, '回执运行目标已变化');
        } else throw new RuntimeError(405, '不支持此方法');
        if (receipt.phase === 'confirmed' && receipt.action === 'delete')
          workspaceView?.removed(receipt.threadId);
        session.reconcileSharedChatAction(receipt);
        json(response, 200, receipt);
        return;
      }
      if (url.pathname.startsWith('/v1/voice/')) {
        if (
          (data.hostId &&
            url.searchParams.has('hostId') &&
            data.hostId !== url.searchParams.get('hostId')) ||
          [...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1)
        )
          throw new RuntimeError(400, '转写目标字段不一致或重复');
        if (
          Object.keys(Object.fromEntries(url.searchParams)).some(
            (key) => !['hostId', 'id', 'target'].includes(key),
          )
        )
          throw new RuntimeError(400, '转写接口包含未声明字段');
        const activeVoice = isTargetBoundAntigravity ? antigravityVoice : voice;
        if (!activeVoice) throw new RuntimeError(404, 'Antigravity desktop is not configured');
        const activeVoiceTarget = isTargetBoundAntigravity
          ? antigravity!.target
          : session.readingTarget();
        const providerId = isTargetBoundAntigravity
          ? ANTIGRAVITY_VOICE_PROVIDER_ID
          : 'codex-desktop';
        let result;
        const isReadiness = request.method === 'GET' && url.pathname === '/v1/voice/readiness';
        if (isReadiness) result = await activeVoice.readiness();
        else if (url.pathname === '/v1/voice/transcriptions' && request.method === 'POST')
          result = await activeVoice.prepare(data);
        else if (url.pathname === '/v1/voice/transcriptions' && request.method === 'GET')
          result = await activeVoice.status(
            url.searchParams.get('id') ?? '',
            request.headers.prefer === 'wait=20' ? 20_000 : 0,
          );
        else if (url.pathname === '/v1/voice/transcriptions/audio' && request.method === 'POST') {
          if (request.headers['content-type'] !== 'audio/wav')
            throw new RuntimeError(415, '需要 WAV 录音文件');
          result = await activeVoice.upload(
            url.searchParams.get('id') ?? '',
            await body(request, VOICE_MAX_BYTES),
          );
        } else throw new RuntimeError(405, '转写接口或方法不支持');
        json(
          response,
          200,
          commandTarget
            ? {
                version: 1,
                target: activeVoiceTarget,
                providerId,
                ...(isReadiness ? { readiness: result } : { receipt: result }),
              }
            : result,
        );
        return;
      }
      if (url.pathname === '/v1/file-transfers' || url.pathname === '/v1/file-transfers/content') {
        const activeTransfers = isTargetBoundAntigravity ? antigravityFileTransfers : fileTransfers;
        if (!activeTransfers) throw new RuntimeError(404, 'Antigravity desktop is not configured');
        let transferResult;
        try {
          if (url.pathname === '/v1/file-transfers' && request.method === 'GET') {
            transferResult = url.searchParams.has('id')
              ? await activeTransfers.status(url.searchParams.get('id') ?? '')
              : await activeTransfers.catalog();
          } else if (url.pathname === '/v1/file-transfers' && request.method === 'POST') {
            transferResult = await activeTransfers.prepare(data);
          } else if (url.pathname === '/v1/file-transfers/content' && request.method === 'POST') {
            transferResult = await activeTransfers.upload(
              url.searchParams.get('id') ?? '',
              request,
            );
          } else throw new RuntimeError(405, '请求方法不支持');
        } catch (error) {
          if (error instanceof RuntimeError) throw error;
          throw new RuntimeError(
            507,
            '电脑未能保存或读取文件，请检查接收目录和可用空间，并查询原传输结果',
          );
        }
        if (url.pathname === '/v1/file-transfers' && request.method === 'GET') {
          await sendReadJSON(request, response, transferResult, { conditionalEtag: true });
        } else {
          json(response, 200, transferResult);
        }
        return;
      }
      const threadId = text(data.threadId) || url.searchParams.get('threadId') || '';
      if (url.pathname === '/v1/threads/next-turn-suggestion') {
        if (request.method !== 'GET') throw new RuntimeError(405, '建议接口只支持读取');
        const fields = ['hostId', 'target', 'threadId', 'sourceTurnId'];
        if (
          [...url.searchParams.keys()].some((key) => !fields.includes(key)) ||
          fields.some(
            (key) =>
              url.searchParams.getAll(key).length !== 1 || !url.searchParams.get(key)?.trim(),
          )
        )
          throw new RuntimeError(400, '建议读取必须指定唯一完整来源目标');
        let target;
        try {
          const value = JSON.parse(url.searchParams.get('target')!);
          if (
            Object.keys(value).some(
              (key) => !['agentId', 'hostId', 'workspaceId', 'runtimeId', 'account'].includes(key),
            )
          )
            throw new Error('Unsupported target field');
          target = parseNotificationTarget(value);
        } catch {
          throw new RuntimeError(400, '建议读取必须指定完整机器运行目标');
        }
        if (domSuggestions.capabilities.length === 0) {
          const diagnosticRequest = ++suggestionDiagnosticRequest;
          const diagnostic = suggestionObserver.usesFencedSourceRead
            ? createWindowsTraceDiagnostics('host')
            : undefined;
          const traced = <T>(
            phase: 'source_fence' | 'prepare' | 'commit',
            operation: () => Promise<T>,
          ) => (diagnostic ? diagnostic.asyncPhase(phase, operation) : operation());
          const deadlineAt = requestStartedAt + 8000;
          const lifetime = new AbortController();
          const timeoutError = () =>
            new RuntimeError(503, '原桌面建议读取已结束或超时', 'SUGGESTION_READ_DEADLINE');
          const active = () => {
            if (lifetime.signal.aborted || response.destroyed || performance.now() >= deadlineAt)
              throw timeoutError();
          };
          const timer = setTimeout(
            () => lifetime.abort(),
            Math.max(0, deadlineAt - performance.now()),
          );
          const disconnected = () => {
            if (!response.writableEnded) lifetime.abort();
          };
          response.once('close', disconnected);
          const within = async <T>(operation: () => Promise<T>): Promise<T> => {
            active();
            let rejectAbort: () => void = () => {};
            const stopped = new Promise<never>((_resolve, reject) => {
              rejectAbort = () => reject(timeoutError());
              lifetime.signal.addEventListener('abort', rejectAbort, {
                once: true,
              });
            });
            try {
              const value = await Promise.race([operation(), stopped]);
              active();
              return value;
            } finally {
              lifetime.signal.removeEventListener('abort', rejectAbort);
            }
          };
          let prepared:
            Awaited<ReturnType<DesktopSuggestionObserver['prepareBoundSourceAsync']>> | undefined;
          let ownsFencedSlot = false;
          let resumeBackground: (() => void) | undefined;
          try {
            if (suggestionObserver.usesFencedSourceRead) {
              if (fencedSuggestionPending)
                throw new RuntimeError(503, '原桌面建议读取忙碌', 'SUGGESTION_READ_BUSY');
              fencedSuggestionPending = true;
              ownsFencedSlot = true;
            }
            active();
            if (!suggestionObserver.usesFencedSourceRead)
              suggestionObserver.assertBoundReadAvailable(target);
            active();
            if (suggestionObserver.usesFencedSourceRead)
              resumeBackground = session.deferBackgroundPersistence(lifetime.signal);
            const sourceTurnId = url.searchParams.get('sourceTurnId')!;
            const source = async () =>
              traced('source_fence', async () => {
                const value = await within(() => session.desktopSuggestionSource(threadId));
                if (value.threadId !== threadId || value.sourceTurnId !== sourceTurnId)
                  throw new RuntimeError(409, '建议读取期间来源轮次已变化');
              });
            await source(); // Exact original owner and latest completed source turn.
            let confirmed;
            if (suggestionObserver.usesFencedSourceRead) {
              // The required fresh owner IPC yields Main while background
              // writes are held, so queued reader samples can be received.
              // Check current readiness after that yield; never renew an old
              // sample or issue Native work while the reader is unavailable.
              suggestionObserver.assertBoundReadAvailable(target);
              prepared = await traced('prepare', () =>
                within(() =>
                  suggestionObserver.prepareBoundSourceAsync(
                    target,
                    threadId,
                    sourceTurnId,
                    deadlineAt,
                    lifetime.signal,
                  ),
                ),
              );
              await source(); // Original middle guard, no reverse business RPC.
              confirmed = await traced('commit', () => within(() => prepared!.commit()));
            } else {
              // Darwin retains both original projections and their identity comparison.
              const first = await within(() =>
                suggestionObserver.readBoundSourceAsync(target, threadId, sourceTurnId),
              );
              await source();
              confirmed = await within(() =>
                suggestionObserver.readBoundSourceAsync(target, threadId, sourceTurnId),
              );
              if (first.suggestion?.id !== confirmed.suggestion?.id) confirmed.suggestion = null;
            }
            await source(); // Original final guard, still inside the HTTP deadline.
            active();
            suggestionObserver.assertBoundReadAvailable(target);
            active();
            if (confirmed.suggestion && Date.parse(confirmed.suggestion.expiresAt) <= Date.now())
              confirmed.suggestion = null;
            // Same-clock lease evidence after every source guard; no lease extension.
            response.setHeader('X-Agent-Hub-Suggestion-Response-Unix-Ms', String(Date.now()));
            active();
            json(response, 200, confirmed);
            diagnostic?.end('ok', {
              request: diagnosticRequest,
              remainingMs: deadlineAt - performance.now(),
            });
            return;
          } catch (error) {
            diagnostic?.end(
              lifetime.signal.aborted || performance.now() >= deadlineAt
                ? 'phase_deadline'
                : (error as { status?: number })?.status === 409
                  ? 'source_changed'
                  : 'native_rejected',
              {
                request: diagnosticRequest,
                remainingMs: deadlineAt - performance.now(),
              },
            );
            throw error;
          } finally {
            try {
              prepared?.dispose();
            } finally {
              if (ownsFencedSlot) fencedSuggestionPending = false;
              resumeBackground?.();
              lifetime.abort();
              clearTimeout(timer);
              response.removeListener('close', disconnected);
            }
          }
        }
        try {
          json(
            response,
            200,
            await domSuggestions.readNextTurn(
              threadId,
              url.searchParams.get('sourceTurnId')!,
              target,
            ),
          );
        } catch (error) {
          if (!(error instanceof DesktopDomBridgeError)) throw error;
          json(response, error.status, {
            error: error.message,
            code: error.code,
          });
        }
        return;
      }
      if (url.pathname === '/v1/desktop/suggestion-observations') {
        if (request.method !== 'GET') throw new RuntimeError(405, '建议采集接口只支持读取');
        if (
          [...url.searchParams.keys()].some((key) => !['hostId', 'target'].includes(key)) ||
          [...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1)
        )
          throw new RuntimeError(400, '建议采集目标无效');
        let target;
        try {
          target = parseNotificationTarget(JSON.parse(url.searchParams.get('target') ?? ''));
        } catch {
          throw new RuntimeError(400, '建议采集必须指定完整运行目标');
        }
        json(response, 200, suggestionObserver.read(target));
        return;
      }
      if (url.pathname === '/v1/desktop/composer-suggestion') {
        if (request.method !== 'GET') throw new RuntimeError(405, '建议接口只支持读取');
        if (
          [...url.searchParams.keys()].some(
            (key) => !['hostId', 'threadId', 'sourceTurnId', 'target'].includes(key),
          ) ||
          [...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1) ||
          !threadId ||
          !url.searchParams.get('sourceTurnId')
        )
          throw new RuntimeError(400, '建议读取目标无效');
        let target;
        try {
          target = parseNotificationTarget(JSON.parse(url.searchParams.get('target') ?? ''));
        } catch {
          throw new RuntimeError(400, '建议读取必须指定完整运行目标');
        }
        try {
          json(
            response,
            200,
            await domSuggestions.read(threadId, url.searchParams.get('sourceTurnId')!, target),
          );
        } catch (error) {
          if (!(error instanceof DesktopDomBridgeError)) throw error;
          json(response, error.status, {
            error: error.message,
            code: error.code,
          });
        }
        return;
      }
      if (url.pathname === '/v1/threads/fork-options' && request.method === 'GET') {
        json(response, 200, await session.threadForkOptions(threadId));
        return;
      }
      if (url.pathname === '/v1/threads/fork') {
        if (request.method === 'GET') {
          json(
            response,
            200,
            await session.threadForkStatus(threadId, url.searchParams.get('id') ?? ''),
          );
        } else if (request.method === 'POST') {
          let fork;
          try {
            fork = parseThreadForkRequest(data);
          } catch {
            throw new RuntimeError(400, '分支请求包含无效目标、环境或未声明字段');
          }
          json(response, 200, await session.forkThread(fork));
        } else throw new RuntimeError(405, '请求方法不支持');
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/threads/read') {
        if (
          Object.keys(data).some(
            (key) => !['hostId', 'threadId', 'readerId', 'position', 'target'].includes(key),
          )
        )
          throw new RuntimeError(400, '阅读接口包含未声明字段');
        let position, target;
        try {
          position = parseReadPosition(data.position);
          target = parseNotificationTarget(data.target);
        } catch {
          throw new RuntimeError(400, '无效阅读位置或目标');
        }
        const current = session.readingTarget();
        if (machineRuntimeTargetKey(target) !== machineRuntimeTargetKey(current))
          throw new RuntimeError(409, '阅读机器或运行时已变化，请刷新');
        json(response, 200, session.acknowledgeRead(threadId, text(data.readerId), position));
        return;
      }
      if (url.pathname.startsWith('/v1/notifications/')) {
        const activeNotifications = isTargetBoundAntigravity
          ? antigravityNotifications
          : notifications;
        const activeNotifTarget = isTargetBoundAntigravity
          ? antigravity?.target
          : session.readingTarget();
        if (!activeNotifications || !activeNotifTarget) {
          throw new RuntimeError(404, 'Antigravity desktop is not configured');
        }
        const recoveryResponse = notificationRecoveryRoute(
          request.method,
          url,
          data,
          activeNotifications,
          activeNotifTarget,
        );
        if (recoveryResponse !== undefined) {
          json(response, 200, recoveryResponse);
          if (request.method === 'POST' && !isTargetBoundAntigravity) void monitor();
          return;
        }

        const keys =
          url.pathname === '/v1/notifications/register'
            ? ['hostId', 'registration']
            : url.pathname === '/v1/notifications/preferences'
              ? ['hostId', 'deviceId', 'target', 'preferences']
              : ['hostId', 'deviceId'];
        if (request.method === 'POST' && Object.keys(data).some((key) => !keys.includes(key)))
          throw new RuntimeError(400, '通知接口包含未声明字段');
        const deviceId = text(data.deviceId) || url.searchParams.get('deviceId') || '';
        if (request.method === 'POST' && url.pathname === '/v1/notifications/register') {
          let registration;
          try {
            registration = parseNotificationRegistration(data.registration);
          } catch {
            throw new RuntimeError(400, '无效通知注册');
          }
          const status = await activeNotifications.register(registration);
          if (!isTargetBoundAntigravity) void monitor();
          json(response, 200, status);
          return;
        }
        if (
          !/^[A-Za-z0-9._-]{1,128}$/.test(deviceId) ||
          ['__proto__', 'prototype', 'constructor'].includes(deviceId)
        )
          throw new RuntimeError(400, '无效通知设备');
        if (request.method === 'POST' && url.pathname === '/v1/notifications/preferences') {
          let target, preferences;
          try {
            target = parseNotificationTarget(data.target);
            preferences = parseNotificationPreferences(data.preferences);
          } catch {
            throw new RuntimeError(400, '无效通知偏好');
          }
          json(
            response,
            200,
            await activeNotifications.updatePreferences(deviceId, target, preferences),
          );
          return;
        }
        if (request.method === 'POST' && url.pathname === '/v1/notifications/unregister') {
          await activeNotifications.unregister(deviceId);
          json(response, 200, activeNotifications.status(deviceId));
          return;
        }
        if (request.method === 'GET' && url.pathname === '/v1/notifications/status') {
          json(response, 200, activeNotifications.status(deviceId));
          return;
        }
        if (request.method === 'GET' && url.pathname === '/v1/notifications/events') {
          const after = url.searchParams.get('after') ?? '';
          if (after && !/^[a-f0-9]{64}$/.test(after)) throw new RuntimeError(400, '无效通知游标');
          json(response, 200, activeNotifications.foreground(deviceId, after));
          return;
        }
        throw new RuntimeError(404, '未知通知操作');
      }
      if (
        (url.searchParams.has('read') || url.searchParams.has('readId')) &&
        ['/v1/attachments', '/v1/attachments/resolve'].includes(url.pathname)
      ) {
        if (!rangeReadsEnabled) throw new RuntimeError(501, '此电脑未启用视频分段读取');
        const quality = (() => {
          try {
            return parseAttachmentReadQuality(url.searchParams.get('quality'));
          } catch {
            throw new RuntimeError(400, '视频画质参数无效');
          }
        })();
        if (
          url.searchParams.get('read') !== ATTACHMENT_READ_MODE ||
          !commandTarget ||
          [...url.searchParams.keys()].some(
            (key) =>
              !['hostId', 'target', 'threadId', 'id', 'read', 'readId', 'quality'].includes(key) ||
              url.searchParams.getAll(key).length !== 1,
          ) ||
          !url.searchParams.get('threadId') ||
          !url.searchParams.get('id')
        )
          throw new RuntimeError(400, '视频读取必须指定准确目标及具名资源');
        const scope = attachmentReadScope(
          machineRuntimeTargetKey(commandTarget),
          request.headers.authorization ?? '',
        );
        const readId = url.searchParams.get('readId') ?? '';
        const sourceId = url.searchParams.get('id')!;
        if (url.pathname === '/v1/attachments/resolve' && request.method === 'GET') {
          const preparation = await attachmentReads.prepare(
            readId,
            scope,
            threadId,
            sourceId,
            quality,
          );
          verifyCommandTarget();
          json(response, 200, {
            hostId: session.hostId,
            readTarget: session.readingTarget(),
            threadId,
            sourceAttachmentId: sourceId,
            ...preparation,
          });
        } else if (url.pathname === '/v1/attachments/resolve' && request.method === 'DELETE') {
          await attachmentReads.cancel(readId, scope, threadId, sourceId);
          json(response, 200, { readId, phase: 'cancelled' });
        } else if (
          url.pathname === '/v1/attachments' &&
          ['GET', 'HEAD'].includes(request.method ?? '')
        )
          await attachmentReads.serve(
            request,
            response,
            readId,
            scope,
            threadId,
            sourceId,
            verifyCommandTarget,
          );
        else throw new RuntimeError(405, '视频读取方法不支持');
        return;
      }
      let result: unknown;
      if (request.method === 'GET') {
        if (url.pathname === '/v1/desktop/open-status')
          result = await session.desktopOpenStatus(threadId, url.searchParams.get('id') ?? '');
        else if (url.pathname === '/v1/desktop/creation-status')
          result = session.desktopCreationStatus();
        else if (url.pathname === '/v1/desktop/creations')
          result = await session.queryDesktopCreation(url.searchParams.get('id') ?? '');
        else if (url.pathname === '/v1/desktop/creation-receipts')
          result = await session.inspectDesktopCreation(url.searchParams.get('id') ?? '');
        else if (url.pathname === '/v1/threads/search-history') {
          if (
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'threadId', 'cursor'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          )
            throw new RuntimeError(400, '无效搜索历史请求');
          result = await session.searchHistoryPage(
            threadId,
            url.searchParams.get('cursor') ?? undefined,
          );
        } else if (url.pathname === '/v1/subagents/history') {
          const association = url.searchParams.get('association') ?? undefined;
          if (association !== undefined && association !== 'parent-thread-lineage')
            throw new RuntimeError(400, '无效子任务关联方式');
          if (
            association &&
            (!commandTarget ||
              !session.capabilities.includes('subagents:history:parent-lineage:v1'))
          )
            throw new RuntimeError(409, '父聊天子任务读取需要完整目标及电脑能力');
          if (
            [...url.searchParams.keys()].some(
              (key) =>
                ![
                  'hostId',
                  'threadId',
                  'messageId',
                  'childId',
                  'cursor',
                  ...(association ? ['association', 'target'] : []),
                ].includes(key) || url.searchParams.getAll(key).length !== 1,
            )
          )
            throw new RuntimeError(400, '无效子 Agent 历史请求');
          const messageId = url.searchParams.get('messageId') ?? '';
          if (
            !messageId ||
            messageId.length > 512 ||
            (url.searchParams.get('childId')?.length ?? 0) > 512 ||
            (url.searchParams.get('cursor')?.length ?? 0) > 4096
          )
            throw new RuntimeError(400, '无效子 Agent 历史标识');
          result = await session.subagentHistoryPage(
            threadId,
            messageId,
            url.searchParams.get('childId') ?? undefined,
            url.searchParams.get('cursor') ?? undefined,
            association,
          );
          verifyCommandTarget();
        } else if (url.pathname === '/v1/history')
          result = await session.refreshHistory(
            threadId,
            url.searchParams.get('cursor') ?? undefined,
            url.searchParams.get('window') === 'latest-v1',
          );
        else if (url.pathname === '/v1/events') {
          const controller = new AbortController();
          response.on('close', () => controller.abort());
          const cursor = Number(url.searchParams.get('after') ?? '0');
          if (!Number.isSafeInteger(cursor) || cursor < 0)
            throw new RuntimeError(400, '无效事件游标');
          const batch = await session.poll(
            cursor,
            url.searchParams.get('epoch') ?? '',
            controller.signal,
            url.searchParams.get('threadId') ?? undefined,
            url.searchParams.get('window') === 'latest-v1',
            dispatchContext.transport === 'relay' ? 200 : 75,
          );
          result = {
            ...batch,
            capabilities: mergeHostCapabilities(batch.capabilities, dispatchContext.transport),
          };
          if (response.destroyed) return;
        } else if (url.pathname === '/v1/receipts')
          result = session.receipt(url.searchParams.get('id') ?? '');
        else if (url.pathname === '/v1/replies/status') {
          if (
            [...url.searchParams.keys()].some(
              (key) => !['hostId', 'threadId', 'id', 'target'].includes(key),
            ) ||
            [...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1)
          )
            throw new RuntimeError(400, '原消息核对包含无效字段');
          let target;
          if (url.searchParams.has('target')) {
            try {
              target = JSON.parse(url.searchParams.get('target')!);
            } catch {
              throw new RuntimeError(400, '原消息完整目标无效');
            }
          }
          result = session.replyDeliveryStatus(threadId, url.searchParams.get('id') ?? '', target);
        } else if (url.pathname === '/v1/models') result = await session.models();
        else if (url.pathname === '/v1/attachments/resolve-link') {
          if (
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'threadId', 'messageId', 'reference'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          )
            throw new RuntimeError(400, '原消息文件解析请求无效', 'INVALID_FILE_LINK_REQUEST');
          result = await session.resolveMessageFile(
            threadId,
            url.searchParams.get('messageId') ?? '',
            url.searchParams.get('reference') ?? '',
          );
        } else if (url.pathname === '/v1/attachments/resolve-document-link') {
          if (
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'threadId', 'sourceAttachmentId', 'reference', 'sourceSha256'].includes(
                  key,
                ) || url.searchParams.getAll(key).length !== 1,
            )
          )
            throw new RuntimeError(400, '文档文件解析请求无效', 'INVALID_FILE_LINK_REQUEST');
          result = await session.resolveDocumentFile(
            threadId,
            url.searchParams.get('sourceAttachmentId') ?? '',
            url.searchParams.get('reference') ?? '',
            url.searchParams.get('sourceSha256') ?? '',
          );
        } else if (url.pathname === '/v1/attachments/resolve') {
          if (
            [...url.searchParams.keys()].some(
              (key) =>
                !['hostId', 'threadId', 'id'].includes(key) ||
                url.searchParams.getAll(key).length !== 1,
            )
          )
            throw new RuntimeError(400, '附件解析请求无效');
          try {
            result = await session.resolveAttachment(threadId, url.searchParams.get('id') ?? '');
          } catch (error) {
            // Reserve 404 for an old Host without this endpoint. Missing resources must
            // not trigger the client's legacy fallback and resurrect a cached version.
            if (error instanceof RuntimeError && error.status === 404)
              throw new RuntimeError(410, error.message);
            throw error;
          }
        } else if (url.pathname === '/v1/attachments') {
          const { file, data: bytes } = await session.download(
            threadId,
            url.searchParams.get('id') ?? '',
          );
          response.writeHead(200, {
            'Content-Type': file.mediaType,
            'Content-Length': bytes.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          });
          response.end(bytes);
          return;
        } else throw new RuntimeError(404, '接口不存在');
      } else if (request.method === 'POST') {
        if (url.pathname === '/v1/desktop/open')
          result = await session.activateDesktopThread(threadId, text(data.clientOperationId));
        else if (url.pathname === '/v1/desktop/creation-attachments') {
          const bytes = await body(request, 20 * 1024 * 1024);
          verifyCommandTarget();
          result = session.uploadDesktopCreation(
            url.searchParams.get('id') ?? '',
            url.searchParams.get('attachmentId') ?? '',
            bytes,
          );
        } else if (url.pathname === '/v1/desktop/creations')
          result = session.prepareDesktopCreation({
            hostId: text(data.hostId),
            clientOperationId: text(data.clientOperationId),
            projectId: data.projectId === null ? null : text(data.projectId),
            text: text(data.text),
            attachments: data.attachments as Parameters<
              RuntimeSession['prepareDesktopCreation']
            >[0]['attachments'],
            ...(typeof data.collaborationMode === 'string'
              ? { collaborationMode: data.collaborationMode }
              : {}),
            ...(typeof data.model === 'string' ? { model: data.model } : {}),
            ...(typeof data.effort === 'string' ? { effort: data.effort } : {}),
            ...(typeof data.speed === 'string' ? { speed: data.speed } : {}),
            ...(typeof data.permissionMode === 'string'
              ? { permissionMode: data.permissionMode }
              : {}),
          });
        else if (url.pathname === '/v1/desktop/creations/submit')
          result = await session.submitDesktopCreation(text(data.clientOperationId));
        else if (url.pathname === '/v1/desktop/creations/detach')
          result = session.detachDesktopCreation(
            text(data.clientOperationId),
            data.acknowledgeUncertain === true,
          );
        else if (upload) {
          const bytes = await body(request, 20 * 1024 * 1024);
          verifyCommandTarget();
          result = session.upload(
            threadId,
            url.searchParams.get('name') ?? '',
            text(request.headers['content-type']),
            bytes,
            text(request.headers['x-content-sha256']),
          );
        } else if (url.pathname === '/v1/threads')
          result = await session.createThread(
            data.projectId === null ? null : text(data.projectId),
            text(data.clientOperationId),
          );
        else if (url.pathname === '/v1/projects') {
          const created = await session.createProject(
            text(data.name),
            text(data.directory),
            text(data.clientOperationId),
          );
          const workspace = workspaceView
            ? await workspaceView.workspace({ fresh: true })
            : created;
          result = { ...workspace, capabilities: mergeHostCapabilities(workspace.capabilities) };
        } else if (url.pathname === '/v1/replies')
          result = await session.submit(
            {
              hostId: text(data.hostId),
              threadId: text(data.threadId),
              clientMessageId: text(data.clientMessageId),
              text: text(data.text),
              attachmentIds: values(data.attachmentIds),
              mode: text(data.mode),
              ...(typeof data.expectedTurnId === 'string'
                ? { expectedTurnId: data.expectedTurnId }
                : {}),
              ...(typeof data.model === 'string' ? { model: data.model } : {}),
              ...(typeof data.permissionMode === 'string'
                ? { permissionMode: data.permissionMode }
                : {}),
              ...(typeof data.effort === 'string' ? { effort: data.effort } : {}),
              ...(typeof data.speed === 'string' ? { speed: data.speed } : {}),
              ...(typeof data.collaborationMode === 'string'
                ? { collaborationMode: data.collaborationMode }
                : {}),
              ...(typeof data.expectedPlanId === 'string'
                ? { expectedPlanId: data.expectedPlanId }
                : {}),
            },
            data.target,
          );
        else if (url.pathname === '/v1/stop') {
          result = await session.stop(threadId, text(data.turnId), () => {
            observer.markStopped(text(data.turnId));
            notifications.markStopped(text(data.turnId));
          });
        } else if (url.pathname === '/v1/queue/cancel')
          result = await session.cancelQueue(threadId, text(data.clientMessageId));
        else if (url.pathname === '/v1/queue/execute') {
          if (
            Object.keys(data).some(
              (key) => !['hostId', 'threadId', 'clientMessageId', 'expectedTurnId'].includes(key),
            )
          )
            throw new RuntimeError(400, '队列执行包含未支持的字段');
          if (
            data.expectedTurnId !== undefined &&
            (typeof data.expectedTurnId !== 'string' || !data.expectedTurnId.trim())
          )
            throw new RuntimeError(400, '无效当前任务 ID');
          result = await session.executeQueue(
            threadId,
            text(data.clientMessageId),
            typeof data.expectedTurnId === 'string' ? data.expectedTurnId : undefined,
          );
        } else if (url.pathname === '/v1/approvals') {
          if (
            data.answers !== undefined &&
            (!data.answers ||
              typeof data.answers !== 'object' ||
              Array.isArray(data.answers) ||
              Object.values(data.answers).some(
                (value) =>
                  !Array.isArray(value) || value.some((answer) => typeof answer !== 'string'),
              ))
          )
            throw new RuntimeError(400, '问题回复必须为字符串数组');
          const answers =
            data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers)
              ? Object.fromEntries(
                  Object.entries(data.answers).map(([key, value]) => [key, values(value)]),
                )
              : {};
          result = await session.answer(
            threadId,
            text(data.approvalId),
            text(data.turnId),
            text(data.decision),
            answers,
          );
        } else throw new RuntimeError(404, '接口不存在');
      } else throw new RuntimeError(405, '请求方法不支持');
      if (request.method === 'POST') session.commitPending();
      const projected = session.projectReadState(
        session.projectApplicationApprovals(
          workspaceView ? workspaceView.project(result) : result,
          request.headers['x-agent-hub-approvals'] === 'mcp-v1',
        ),
        readerId,
      );
      if (
        request.method === 'GET' &&
        ['/v1/history', '/v1/events', '/v1/models'].includes(url.pathname)
      )
        await sendReadJSON(request, response, projected, {
          conditionalEtag: url.pathname === '/v1/models',
        });
      else json(response, 200, projected);
    } catch (error) {
      const status =
        error instanceof RuntimeError ||
        error instanceof DevPreviewError ||
        error instanceof CreationError ||
        error instanceof SuggestionObservationError ||
        error instanceof NotificationRecoveryError
          ? error.status
          : 502;
      const nativeCode = (error as { code?: unknown })?.code;
      operationId ??=
        requestURL?.searchParams.get('clientMessageId') ??
        requestURL?.searchParams.get('operationId') ??
        requestURL?.searchParams.get('clientOperationId') ??
        undefined;
      const code =
        typeof nativeCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(nativeCode)
          ? nativeCode
          : status === 503 && error instanceof Error && unavailableReasons[error.message]
            ? unavailableReasons[error.message]!
            : error instanceof SuggestionObservationError
              ? 'SUGGESTION_OBSERVATION_UNAVAILABLE'
              : error instanceof CreationError
                ? 'DESKTOP_CREATION_REJECTED'
                : error instanceof RuntimeError && status === 503
                  ? 'HOST_SERVICE_UNAVAILABLE'
                  : 'HOST_REQUEST_FAILED';
      appendRuntimeDiagnostic(
        directory,
        {
          scope: 'http',
          hostId: session.hostId,
          requestId,
          operationId,
          route: diagnosticPathname,
          method: request.method,
          status,
          threadId: requestURL?.searchParams.get('threadId') ?? undefined,
          messageId: requestURL?.searchParams.get('messageId') ?? undefined,
          resourceId: requestURL?.searchParams.get('id') ?? undefined,
          elapsedMs: Math.round(performance.now() - requestStartedAt),
          code,
          ...session.diagnosticStatus(),
        },
        error,
      );
      if (!response.headersSent && !response.destroyed) {
        if (status === 429) {
          response.setHeader('Retry-After', '1');
        }
        json(response, status, {
          error:
            error instanceof RuntimeError ||
            error instanceof DevPreviewError ||
            error instanceof CreationError ||
            error instanceof SuggestionObservationError
              ? error.message
              : `电脑请求失败（${code}），请根据诊断记录核对原因`,
          code,
          requestId,
          diagnosticId: requestId,
        });
      }
    }
  };
  const server = tls
    ? httpsServer(tls, (req, res) => void handler(req, res))
    : httpServer((req, res) => void handler(req, res));
  server.requestTimeout = 120_000;
  devPreviews.attach(server);
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 8_000;
  const claimWithGrant = (suppliedBearerToken: Buffer, input: unknown) => {
    const target = session.readingTarget();
    let claimingPubSha: string | undefined;
    try {
      const parsed = parseCodexPrivateConnectionClaim(input);
      const rawKey = Buffer.from(parsed.publicKey, 'base64url');
      if (rawKey.length === 32) {
        claimingPubSha = createHash('sha256').update(rawKey).digest('hex');
      }
    } catch {
      /* Let privateConnections.claim return standard 400 validation error. */
    }
    const grant = accessGrants.matchForClaim(suppliedBearerToken, target, claimingPubSha);
    if (!grant) return null;
    const reply = privateConnections.claim(input, target, {
      grantId: grant.grantId,
      grantType: grant.grantType,
      grantDirection: grant.direction ?? 'unidirectional',
      ...(grant.label ? { grantLabel: grant.label } : {}),
      allowedAgents: grant.allowedAgents,
      expiresAt: grant.accessExpiresAt,
    });
    if (claimingPubSha) {
      accessGrants.recordClaim(grant.grantId, claimingPubSha);
    }
    return reply;
  };
  const relayConfigStore = new HostRelayConfigStore({ stateDirectory: directory });
  let cachedTlsIdentity: HostTlsIdentity | undefined;
  const loadTlsIdentity = async (): Promise<HostTlsIdentity> => {
    cachedTlsIdentity ??= await loadOrCreateHostTlsIdentity(directory);
    return cachedTlsIdentity;
  };
  const reciprocalPairing = new ReciprocalPairingController({
    directory,
    hostName: () => process.env.HOST_AGENT_NAME ?? 'Codex Host',
    target: () => session.readingTarget(),
    privateConnections,
    loadTlsIdentity,
    getDirectEndpoints: () => direct?.descriptor().endpoints ?? [],
    getRelayConfig: () => {
      const cfg = relayConfigStore.read();
      return {
        networkMode: cfg.networkMode,
        relayUrl: cfg.relayUrl,
        roomId: cfg.roomId,
        configRevision: cfg.configRevision,
      };
    },
    supportsAntigravity: () => Boolean(antigravity),
    getUnifiedRegistry: () => new UnifiedPeerRegistry(),
    allowLoopbackEndpoints: process.env.HOST_AGENT_ALLOW_LOOPBACK_RECIPROCAL === '1',
  });
  let relayConnector: HostRelayConnector | undefined;
  const ensureRelayConnector = async () => {
    if (relayConnector) return relayConnector;
    const tlsIdentity = await loadTlsIdentity();
    relayConnector = new HostRelayConnector(
      {
        name: process.env.HOST_AGENT_NAME ?? 'Codex Host',
        tlsIdentity,
        target: () => session.readingTarget(),
        supportsAntigravity: () => Boolean(antigravity),
        authenticateDevice: (suppliedToken, target) =>
          privateConnections.authenticate(suppliedToken, target),
        trackDeviceChannel,
        claimDispatcher: {
          masterToken: token,
          claim: (input) => privateConnections.claim(input, session.readingTarget()),
          claimWithGrant,
        },
        dispatchHttp: (req, res, ctx) => handler(req, res, ctx),
        onNetworkModeApplied: async (networkMode) => {
          if (direct) {
            await direct.setBonjourEnabled(networkMode !== 'relay');
          }
        },
      },
      relayConfigStore.read(),
    );
    return relayConnector;
  };
  const relayAdminController = {
    getConfig: () => relayConfigStore.summary(),
    getStatus: () => {
      if (relayConnector) return relayConnector.status();
      const cfg = relayConfigStore.read();
      return {
        configRevision: cfg.configRevision,
        networkMode: cfg.networkMode,
        connectionState: 'disabled' as const,
        relayUrl: cfg.relayUrl,
        roomId: cfg.roomId,
        connectionEpoch: 0,
        activeAuthenticatedTunnels: 0,
        activeUnauthenticatedTunnels: 0,
        activeP2pChannels: 0,
        lastConnectedAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        checkedAt: new Date().toISOString(),
      };
    },
    setConfig: async (input: Parameters<HostRelayConfigStore['update']>[0]) => {
      const updated = relayConfigStore.update(input);
      if (updated.networkMode !== 'direct' || relayConnector) {
        const connector = await ensureRelayConnector();
        await connector.applyConfig(updated);
      } else if (direct) {
        await direct.setBonjourEnabled(true);
      }
      return {
        persistedRevision: updated.configRevision,
        config: summarizeNetworkConfig(updated),
        status: relayAdminController.getStatus(),
      };
    },
  };
  let localAdmin: HostLocalAdminServerHandle | undefined;
  try {
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(Number(process.env.HOST_AGENT_PORT ?? 8788), bind, done);
    });
    if (process.env.HOST_AGENT_LOCAL_ADMIN !== '0') {
      localAdmin = await startHostLocalAdminServer({
        directory,
        connections: privateConnections,
        grants: accessGrants,
        reciprocal: {
          issueReciprocalBinding: (input) => reciprocalPairing.issueLocalBinding(input),
        },
        relay: relayAdminController,
        scheduledTasks,
        eventSubscriptions: {
          engine: eventSubscriptions,
          getAttentionSnapshot: (includeRemote) => getCombinedAttentionSnapshot(includeRemote),
          listRoutingTargets: () => listEventRoutingTargets({ isLocalOwner: true }),
        },
        models: {
          listModels: async () => {
            const checkedAt = new Date().toISOString();
            let codex: {
              ready: boolean;
              models: Array<{
                id: string;
                name: string;
                isDefault: boolean;
                defaultEffort: string | null;
                supportedEfforts: readonly string[];
              }>;
              error?: string;
            };
            try {
              const res = await session.models();
              codex = {
                ready: true,
                models: res.models.map((m) => ({
                  id: m.id,
                  name: m.name,
                  isDefault: m.isDefault,
                  defaultEffort: m.defaultEffort,
                  supportedEfforts: [...m.supportedEfforts],
                })),
              };
            } catch (err) {
              codex = {
                ready: false,
                models: [],
                error: err instanceof Error ? err.message : 'Codex 尚未就绪',
              };
            }
            let agy: {
              ready: boolean;
              mode?: 'machine-v2' | 'bound-v1';
              models: Array<{
                id: string;
                name: string;
                isDefault: boolean;
                defaultEffort: string | null;
                supportedEfforts: readonly string[];
              }>;
              error?: string;
            };
            if (!antigravity) {
              agy = {
                ready: false,
                models: [],
                error: '本机尚未配置 Antigravity 桥接',
              };
            } else {
              const raw = antigravity.readModels();
              const combined = new Map<
                string,
                {
                  id: string;
                  name: string;
                  isDefault: boolean;
                  defaultEffort: string | null;
                  supportedEfforts: readonly string[];
                }
              >();
              for (const g of raw.effortModels) {
                combined.set(g.id, {
                  id: g.id,
                  name: g.name,
                  isDefault: g.isDefault,
                  defaultEffort: g.defaultEffort ?? null,
                  supportedEfforts: [...g.supportedEfforts],
                });
              }
              for (const a of raw.models) {
                if (!combined.has(a.id)) {
                  combined.set(a.id, {
                    id: a.id,
                    name: a.name,
                    isDefault: a.isDefault,
                    defaultEffort: null,
                    supportedEfforts: [...a.supportedEfforts],
                  });
                }
              }
              agy = {
                ready: raw.ready,
                mode: raw.mode,
                models: raw.ready ? [...combined.values()] : [],
                ...(!raw.ready ? { error: '本机 Antigravity 尚未就绪' } : {}),
              };
            }
            return { checkedAt, codex, antigravity: agy };
          },
        },
        fileTransfers: {
          getConfig: async () => {
            const check = await fileTransfers.checkDestinationWritable();
            return {
              effectiveDirectory: fileTransfers.destinationDirectory,
              configuredDirectory: envTransferDirectory ? null : configuredTransferDirectory,
              defaultDirectory: defaultTransferDirectory,
              overriddenByEnv: Boolean(envTransferDirectory),
              writable: check.writable,
              checkedAt: new Date().toISOString(),
              ...(check.error ? { error: check.error } : {}),
            };
          },
          setConfig: async (receiveDirectory) => {
            if (envTransferDirectory) {
              throw new RuntimeError(
                409,
                '当前保存位置由环境变量 HOST_AGENT_TRANSFER_DIR 固定指定，界面修改暂不生效',
                'TRANSFER_DIR_OVERRIDDEN_BY_ENV',
              );
            }
            const nextTarget = receiveDirectory ?? defaultTransferDirectory;
            const applied = await fileTransfers.setDestinationDirectory(nextTarget);
            if (antigravityFileTransfers) {
              await antigravityFileTransfers.setDestinationDirectory(applied);
            }
            configuredTransferDirectory = receiveDirectory ? applied : null;
            const check = await fileTransfers.checkDestinationWritable();
            return {
              effectiveDirectory: applied,
              configuredDirectory: configuredTransferDirectory,
              defaultDirectory: defaultTransferDirectory,
              overriddenByEnv: false,
              writable: check.writable,
              checkedAt: new Date().toISOString(),
              ...(check.error ? { error: check.error } : {}),
            };
          },
          listReceived: async (limit = 100) => {
            const bounded = Math.max(1, Math.min(200, limit));
            const codexFiles = (await fileTransfers.listLocalReceived(bounded)).map((item) => ({
              ...item,
              sourceAgent: 'codex' as const,
            }));
            const agyFiles = antigravityFileTransfers
              ? (await antigravityFileTransfers.listLocalReceived(bounded)).map((item) => ({
                  ...item,
                  sourceAgent: 'antigravity' as const,
                }))
              : [];
            const byId = new Map<string, (typeof codexFiles)[number] | (typeof agyFiles)[number]>();
            for (const item of [...codexFiles, ...agyFiles]) {
              if (!byId.has(item.id)) byId.set(item.id, item);
            }
            const merged = [...byId.values()]
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
              .slice(0, bounded);
            return {
              effectiveDirectory: fileTransfers.destinationDirectory,
              checkedAt: new Date().toISOString(),
              files: merged,
            };
          },
        },
        target: () => session.readingTarget(),
        endpoint: process.env.HOST_AGENT_LOCAL_ADMIN_ENDPOINT,
      });
    }
    const initialRelayConfig = relayConfigStore.read();
    if (initialRelayConfig.networkMode !== 'direct') {
      const connector = await ensureRelayConnector();
      connector.start();
    }
  } catch (error) {
    relayConnector?.close();
    localAdmin?.close();
    eventSubscriptions.close();
    remoteAttentionSubscriber.close();
    attentionHub.close();
    scheduledTasks.close();
    unsubscribePrivateRevocations();
    clearInterval(notificationTimer);
    projectGit.close();
    devPreviews.close();
    unsubscribeNotifications();
    suggestionObserver.close();
    antigravity?.close();
    notifications.close();
    workspaceView?.close();
    chatActions?.close();
    clearInterval(voiceExpiryTimer);
    desktopTranscription?.close();
    session.close();
    void diagnostics.close();
    throw error;
  }
  suggestionObserver.start();
  console.log(
    JSON.stringify({
      service: 'host-agent',
      mode,
      address: server.address(),
      tokenFile,
      ready: session.ready,
    }),
  );
  const discoveryEnabled =
    process.env.HOST_AGENT_DISCOVERY === '1' ||
    (mode === 'desktop-runtime' && process.env.HOST_AGENT_DISCOVERY !== '0');
  const directRecovery = discoveryEnabled
    ? new DirectDiscoveryRecovery(
        () =>
          startDirectDiscovery({
            directory,
            name: process.env.HOST_AGENT_NAME ?? 'Codex Host',
            token,
            target: () => session.readingTarget(),
            handler,
            upgrade: (server, admit) => devPreviews.attach(server, admit),
            peers: () => vpnDirectory.peers(),
            claim: (input) => privateConnections.claim(input, session.readingTarget()),
            claimWithGrant,
            supportsAntigravity: () => Boolean(antigravity),
          }),
        (value) => {
          direct = value;
          if (relayConfigStore.read().networkMode === 'relay') {
            void direct.setBonjourEnabled(false).catch(() => undefined);
          }
          console.log(
            JSON.stringify({
              service: 'host-agent-discovery',
              address: direct.server.address(),
              pagePath: direct.pagePath,
            }),
          );
        },
        (error, attempt) => {
          appendRuntimeDiagnostic(
            directory,
            {
              scope: 'direct-discovery',
              stage: 'startup',
              hostId: session.readingTarget().hostId,
              attempt,
            },
            error,
          );
          const code = (error as NodeJS.ErrnoException)?.code;
          console.error(
            JSON.stringify({
              diagnostic: 'host-runtime-failure',
              scope: 'direct-discovery',
              stage: 'startup',
              attempt,
              code:
                typeof code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : undefined,
            }),
          );
        },
      )
    : undefined;
  const close = () => {
    process.removeListener('SIGINT', close);
    process.removeListener('SIGTERM', close);
    clearInterval(notificationTimer);
    let failure: unknown;
    clearInterval(voiceExpiryTimer);
    for (const dispose of [
      closeCpuProfile,
      () => relayConnector?.close(),
      () => localAdmin?.close(),
      () => eventSubscriptions.close(),
      () => remoteAttentionSubscriber.close(),
      () => attentionHub.close(),
      () => scheduledTasks.close(),
      () => privateConnections.close(),
      unsubscribePrivateRevocations,
      () => {
        void attachmentReads.close().catch(() => {});
      },
      () => projectGit.close(),
      () => devPreviews.close(),
      unsubscribeNotifications,
      () => antigravity?.close(),
      () => notifications.close(),
      () => directRecovery?.close(),
      () => workspaceView?.close(),
      () => chatActions?.close(),
      () => desktopTranscription?.close(),
      () => suggestionObserver.close(),
      () => session.close(),
      () => {
        void diagnostics.close();
      },
      () => server.close(),
      () => server.closeAllConnections(),
    ]) {
      try {
        dispose();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  await directRecovery?.start();
  return {
    server,
    session,
    close,
    diagnostics,
    attachmentReads,
    get adminEndpoint() {
      return localAdmin?.endpoint;
    },
    get direct() {
      return direct;
    },
  };
}
