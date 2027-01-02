import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  MenuItem,
  nativeImage,
  powerMonitor,
  safeStorage,
  shell,
  Tray,
} from 'electron';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  inspectCompanionStatus,
  installCompanionAssets,
  resolveAgentHubConfigDir,
  type TrustAnchorKey,
} from '@codex-manage/service-runtime';
import {
  IPC_CHANNELS,
  WINDOWS_TITLEBAR_MENUS,
  type CreateAccessGrantInputDto,
  type DefaultModelAgentId,
  type DesktopScheduledTaskCalendarQueryDto,
  type DesktopScheduledTaskCreateRequestDto,
  type DesktopScheduledTaskReportRequestDto,
  type DesktopScheduledTaskRunRequestDto,
  type DesktopScheduledTaskRunsRequestDto,
  type DesktopScheduledTaskTargetRequestDto,
  type DesktopScheduledTaskToggleRequestDto,
  type DesktopScheduledTaskUpdateRequestDto,
  type DesktopToolIdDto,
  type DesktopUpdateStateDto,
  type LocalInstallationDto,
  type InstallableAgentId,
  type PairHostInput,
  type PeerAntigravitySendInput,
  type RelayConnectionTestInputDto,
  type UpdateNetworkModeInputDto,
  type DesktopAttentionSnapshotQueryDto,
  type DesktopEventDeliveriesQueryDto,
  type DesktopEventSubscriptionCreateRequestDto,
  type DesktopEventSubscriptionTargetRequestDto,
  type DesktopEventSubscriptionTestRequestDto,
  type DesktopEventSubscriptionToggleRequestDto,
  type DesktopEventSubscriptionUpdateRequestDto,
  type DesktopEventTargetConversationsQueryDto,
  type UpdateUserSettingsInputDto,
  type VaultCopyFieldKind,
  type VaultUpsertItemInputDto,
} from '../shared/ipc-contract.js';
import { isKnownDesktopToolId } from '../shared/toolbox-registry.js';
import type {
  ImportFormat,
  PassphraseOptions,
  RandomPasswordOptions,
  VaultItemAgentAccess,
  VaultSettings,
} from './vault-core/index.js';
import { extractClipboardFilesForTransfer } from './clipboard-files.js';
import { inspectPickedLocalAppPath, listInstalledLocalApps } from './local-apps.js';
import { QuickFillWindowController } from './quick-fill-window.js';
import { PRODUCTION_TRUST_ANCHORS } from './release-trust-config.js';
import {
  createStandaloneRescueUpdater,
  type RendererReadiness,
  type RescueUpdaterLike,
} from './rescue-update.js';
import { RescueWindows } from './rescue-window.js';
import { HostDesktopServiceController } from './service-controller.js';
import { handleWindowsSquirrelEvents } from './squirrel-events.js';
import { DesktopManagerStore } from './store.js';
import { buildTrayIconPngBuffer } from './tray-icon.js';
import { VaultService } from './vault-service.js';
import { detectWindowsProcessElevated } from './windows-elevation.js';

// Handle Windows Squirrel lifecycle flags FIRST so install/update/uninstall never touch independent Host
// and strictly exit with Update.exe's status code without executing normal app startup.
const squirrelEvent = handleWindowsSquirrelEvents({
  onInstallOrUpdate: () => {
    const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
    const devCompanionDir = resolve(import.meta.dirname, '../companion');
    const options = {
      candidateSourceDirs: [
        ...(resourcesPath ? [join(resourcesPath, 'companion')] : []),
        devCompanionDir,
      ],
    };
    const status = inspectCompanionStatus(options);
    if (status.sourceAvailable && (status.canAutoSync ?? status.needsSync)) {
      installCompanionAssets(options);
    }
  },
});
if (squirrelEvent.handled) {
  app.exit(squirrelEvent.exitCode);
}

let mainWindow: BrowserWindow | null = null;
let rescueWindows: RescueWindows | undefined;
let tray: Tray | null = null;
let isQuitting = false;
const allowTestOverrides = !app.isPackaged;
const acceptanceCaptureDir = allowTestOverrides
  ? process.env.HOST_DESKTOP_ACCEPTANCE_CAPTURE_DIR
  : undefined;
const acceptanceOpenedUrls: string[] = [];
const WINDOWS_TITLEBAR_HEIGHT = 36;

interface PrereleasePackagedE2eConfig {
  hostStateDir: string;
  storeDir: string;
  localAdminEndpoint: string;
  feedUrl: string;
  allowedHostnames: string[];
  trustAnchors: TrustAnchorKey[];
  testCaCertPem: string;
  modeFile: string;
}

/**
 * Strictly pre-GA-only packaged E2E config sealed inside a temporary test `.app` copy's
 * `Contents/Resources/prerelease-e2e-config.json`.
 * Completely disabled once formal `PRODUCTION_TRUST_ANCHORS` are compiled in, and never reads env vars.
 */
function loadPrereleasePackagedE2eConfig(): PrereleasePackagedE2eConfig | null {
  if (!app.isPackaged || PRODUCTION_TRUST_ANCHORS.length > 0) {
    return null;
  }
  const cfgPath = join(process.resourcesPath, 'prerelease-e2e-config.json');
  if (!existsSync(cfgPath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(cfgPath, 'utf8')) as PrereleasePackagedE2eConfig;
  } catch {
    return null;
  }
}

const prereleaseE2eConfig = loadPrereleasePackagedE2eConfig();

async function runPrereleasePackagedE2e(
  win: BrowserWindow,
  controller: HostDesktopServiceController,
  cfg: PrereleasePackagedE2eConfig,
): Promise<void> {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waitForSelector = async (selector: string, timeoutMs = 15_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const ok = await win.webContents.executeJavaScript(
        `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
      );
      if (ok) return true;
      await wait(120);
    }
    return false;
  };
  let mode: {
    action: 'upgrade' | 'reconcile';
    expectedOutcome?: string;
    receiptPath: string;
    screenshotPath?: string;
    nextMode?: {
      action: 'reconcile';
      receiptPath: string;
      screenshotPath?: string;
    };
  };
  try {
    mode = JSON.parse(readFileSync(cfg.modeFile, 'utf8')) as typeof mode;
  } catch {
    return;
  }
  await wait(800);
  if (mode.action === 'upgrade') {
    await waitForSelector('[data-action="check-updates"]');
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="check-updates"]')?.click()`,
    );
    const hasAvail = await waitForSelector('[data-action="download-update"]', 15_000);
    if (!hasAvail) {
      throw new Error('Packaged E2E: check-updates did not reach available state');
    }
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="download-update"]')?.click()`,
    );
    const isReady = await waitForSelector('[data-action="install-update"]', 20_000);
    if (!isReady) {
      throw new Error('Packaged E2E: download-update did not reach downloaded/ready state');
    }
    writeFileSync(
      mode.receiptPath,
      JSON.stringify(
        {
          phase: 'install-requested',
          appVersion: app.getVersion(),
          isPackaged: app.isPackaged,
          appBundlePath: resolve(process.execPath, '../../..'),
          updateState: await controller.getUpdateState(),
          requestedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
    );
    if (mode.nextMode) {
      writeFileSync(cfg.modeFile, JSON.stringify(mode.nextMode, null, 2) + '\n');
    }
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="install-update"]')?.click()`,
    );
    return;
  }

  // mode.action === 'reconcile': wait for renderer-confirmed reconciledNotice in real packaged app!
  const start = Date.now();
  let updateSnapshot = await controller.getUpdateState();
  while (Date.now() - start < 15_000) {
    updateSnapshot = await controller.getUpdateState();
    if (updateSnapshot.reconciledNotice) break;
    await wait(150);
  }
  await waitForSelector('[data-banner="reconciled-notice"]', 8_000);
  await wait(300);
  if (mode.screenshotPath) {
    const img = await win.webContents.capturePage();
    writeFileSync(mode.screenshotPath, img.toPNG());
  }
  const localInstall = await controller.inspectInstallation();
  const inboundBindings = await controller.listInboundBindings();
  const renderedNoticeText = await win.webContents.executeJavaScript(
    `document.querySelector('[data-banner="reconciled-notice"]')?.textContent?.trim() ?? ''`,
  );
  const txFile = join(cfg.hostStateDir, 'desktop-updates', 'desktop-update-transaction-v1.json');
  const txRecord = existsSync(txFile)
    ? (JSON.parse(readFileSync(txFile, 'utf8')) as Record<string, unknown>)
    : null;
  writeFileSync(
    mode.receiptPath,
    JSON.stringify(
      {
        phase: 'reconciled',
        appVersion: app.getVersion(),
        isPackaged: app.isPackaged,
        appBundlePath: resolve(process.execPath, '../../..'),
        reconciledNotice: updateSnapshot.reconciledNotice ?? null,
        renderedNoticeText,
        persistedTransaction: txRecord,
        localHost: {
          installed: localInstall.installed,
          localAdminAvailable: localInstall.localAdminAvailable,
          hostId: localInstall.hostId,
          httpPort: localInstall.httpPort,
        },
        inboundBindingsCount: inboundBindings.bindings.length,
        recordedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
  );
  isQuitting = true;
  app.quit();
}

/**
 * Crisp tray icon: real Retina PNG template image on macOS (18×18 @1x + 36×36 @2x);
 * brand icon (or real PNG fallback) on Windows.
 * Note: Electron nativeImage cannot decode SVG data URLs, so PNG buffers are required.
 */
function createTrayIcon(): Electron.NativeImage {
  if (process.platform === 'win32') {
    const iconPath = resolveWindowIconPath();
    if (iconPath) {
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) return img;
    }
    const winImg = nativeImage.createEmpty();
    winImg.addRepresentation({
      scaleFactor: 1,
      width: 18,
      height: 18,
      buffer: buildTrayIconPngBuffer(18, [0, 113, 227]),
    });
    winImg.addRepresentation({
      scaleFactor: 2,
      width: 36,
      height: 36,
      buffer: buildTrayIconPngBuffer(36, [0, 113, 227]),
    });
    return winImg;
  }

  const img = nativeImage.createEmpty();
  img.addRepresentation({
    scaleFactor: 1,
    width: 18,
    height: 18,
    buffer: buildTrayIconPngBuffer(18, [0, 0, 0]),
  });
  img.addRepresentation({
    scaleFactor: 2,
    width: 36,
    height: 36,
    buffer: buildTrayIconPngBuffer(36, [0, 0, 0]),
  });
  if (process.platform === 'darwin') {
    img.setTemplateImage(true);
  }
  return img;
}

function showMainWindow(): void {
  if (rescueWindows?.focus()) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (process.platform === 'win32') {
    // Ensure Windows foreground lock does not silently suppress restoring from tray or second-instance.
    mainWindow.setAlwaysOnTop(true);
    mainWindow.setAlwaysOnTop(false);
  }
}

function resolveWindowIconPath(): string | undefined {
  const candidates = [
    ...(process.platform === 'win32'
      ? [
          join(process.resourcesPath, 'icon.ico'),
          resolve(import.meta.dirname, '../../build/icon.ico'),
        ]
      : []),
    join(process.resourcesPath, 'icon.png'),
    resolve(import.meta.dirname, '../../build/icon.png'),
  ];
  return candidates.find((p) => existsSync(p));
}

function createMainWindow(): BrowserWindow {
  const preloadPath = resolve(import.meta.dirname, '../../dist-preload/preload/index.cjs');
  const iconPath = resolveWindowIconPath();
  const win = new BrowserWindow({
    show: Boolean(acceptanceCaptureDir || prereleaseE2eConfig),
    width: 1080,
    height: 700,
    minWidth: 880,
    minHeight: 560,
    title: 'Agent Hub Host Manager',
    ...(iconPath ? { icon: iconPath } : {}),
    backgroundColor: '#fafafa',
    ...(process.platform === 'darwin'
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 14, y: 14 },
          vibrancy: 'sidebar' as const,
        }
      : {}),
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: {
            height: WINDOWS_TITLEBAR_HEIGHT,
            color: '#fafafa',
            symbolColor: '#1d1d1f',
          },
        }
      : {}),
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });
  if (process.platform === 'win32') win.setMenuBarVisibility(false);

  // Security hardening (§3): deny arbitrary navigation, window.open, and webview attachment.
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith('file://')) {
      event.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });

  // Closing window hides to tray rather than stopping the independent Host service (§2, §6.2).
  win.on('close', (event) => {
    if (!isQuitting && !acceptanceCaptureDir) {
      event.preventDefault();
      win.hide();
    }
  });

  return win;
}

function registerSecureIpc(
  controller: HostDesktopServiceController,
  readiness: RendererReadiness,
  vaultService: VaultService,
  quickFill: QuickFillWindowController,
): void {
  const handle = <Args extends unknown[], Result>(
    channel: string,
    fn: (...args: Args) => Promise<Result>,
  ) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!mainWindow || event.sender !== mainWindow.webContents) {
        throw new Error('Unauthorized IPC sender');
      }
      if (event.senderFrame !== mainWindow.webContents.mainFrame) {
        throw new Error('Unauthorized IPC frame');
      }
      return await fn(...(args as Args));
    });
  };

  handle(IPC_CHANNELS.openWindowsTitlebarMenu, async (id: unknown, x: unknown, y: unknown) => {
    const win = mainWindow;
    if (process.platform !== 'win32' || !win || !win.isFocused()) return;
    if (typeof id !== 'string' || !Object.hasOwn(WINDOWS_TITLEBAR_MENUS, id)) {
      throw new Error('Invalid titlebar menu');
    }
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      throw new Error('Invalid titlebar menu position');
    }
    const { width, height } = win.getContentBounds();
    const zoom = win.webContents.getZoomFactor();
    Menu.getApplicationMenu()
      ?.getMenuItemById(id)
      ?.submenu?.popup({
        window: win,
        x: Math.min(width - 1, Math.max(0, Math.round(x * zoom))),
        y: Math.min(height - 1, Math.max(0, Math.round(y * zoom))),
      });
  });

  handle(IPC_CHANNELS.inspectInstallation, () => controller.inspectInstallation());
  handle(IPC_CHANNELS.planInstall, () => controller.planInstall());
  handle(
    IPC_CHANNELS.applyInstall,
    (opts: { hostName?: string; loginAutostartPreference: boolean }) =>
      controller.applyInstall(opts),
  );
  handle(IPC_CHANNELS.uninstallHost, (opts: { purgeState: boolean }) =>
    controller.uninstallHost({ purgeState: Boolean(opts?.purgeState) }),
  );
  handle(IPC_CHANNELS.setListening, (enabled: boolean) =>
    controller.setListening(Boolean(enabled)),
  );
  handle(IPC_CHANNELS.setLoginAutostart, (enabled: boolean) =>
    controller.setLoginAutostart(Boolean(enabled)),
  );
  handle(IPC_CHANNELS.getOperation, (operationId: string) =>
    controller.getOperation(String(operationId)),
  );
  handle(IPC_CHANNELS.discoverHosts, (opts?: { durationMs?: number }) =>
    controller.discoverHosts(opts),
  );
  handle(IPC_CHANNELS.stopDiscovery, () => controller.stopDiscovery());
  handle(IPC_CHANNELS.probeManualHost, (httpsUrl: string) =>
    controller.probeManualHost(String(httpsUrl)),
  );
  handle(IPC_CHANNELS.getPeersSnapshot, () => controller.getPeersSnapshot());
  handle(IPC_CHANNELS.pairHost, (input: PairHostInput) => controller.pairHost(input));
  handle(IPC_CHANNELS.recoverPendingClaim, (input: { peerId: string; hostKey: string }) =>
    controller.recoverPendingClaim(input),
  );
  handle(IPC_CHANNELS.verifyPeer, (peerId: string) => controller.verifyPeer(String(peerId)));
  handle(IPC_CHANNELS.closePeerConnection, (peerId: string) =>
    controller.closePeerConnection(String(peerId)),
  );
  handle(IPC_CHANNELS.forgetPeer, (peerId: string) => controller.forgetPeer(String(peerId)));
  handle(IPC_CHANNELS.setPeerAlias, (peerId: string, alias: string) =>
    controller.setPeerAlias(String(peerId), String(alias)),
  );
  handle(IPC_CHANNELS.listInboundBindings, () => controller.listInboundBindings());
  handle(
    IPC_CHANNELS.revokeInboundBinding,
    (input: { publicKeySha256: string; clientOperationId: string }) =>
      controller.revokeInboundBinding(input),
  );
  handle(IPC_CHANNELS.getInboundRevokeReceipt, (clientOperationId: string) =>
    controller.getInboundRevokeReceipt(String(clientOperationId)),
  );
  handle(IPC_CHANNELS.setInboundBindingAlias, (publicKeySha256: string, alias: string) =>
    controller.setInboundBindingAlias(String(publicKeySha256), String(alias)),
  );
  handle(
    IPC_CHANNELS.updateInboundBindingExpiry,
    (input: { publicKeySha256: string; expiresAt: string }) =>
      controller.updateInboundBindingExpiry(input),
  );
  handle(IPC_CHANNELS.listAccessGrants, () => controller.listAccessGrants());
  handle(IPC_CHANNELS.retryHostSync, () => controller.retryHostSync());
  handle(IPC_CHANNELS.copyAccessGrant, (grantId: string) =>
    controller.copyAccessGrant(grantId, (code) => clipboard.writeText(code)),
  );
  handle(IPC_CHANNELS.createAccessGrant, (input: CreateAccessGrantInputDto) =>
    controller.createAccessGrant(input),
  );
  handle(
    IPC_CHANNELS.updateAccessGrantExpiry,
    (input: { grantId: string; accessExpiresAt: string }) =>
      controller.updateAccessGrantExpiry(input),
  );
  handle(IPC_CHANNELS.revokeAccessGrant, (grantId: string) =>
    controller.revokeAccessGrant(String(grantId)),
  );
  handle(IPC_CHANNELS.pruneAccessGrants, () => controller.pruneAccessGrants());
  handle(IPC_CHANNELS.copyTextToClipboard, async (text: string) => {
    clipboard.writeText(String(text));
    return { copied: true };
  });
  handle(IPC_CHANNELS.getDiagnostics, () => controller.getDiagnostics());
  handle(IPC_CHANNELS.exportDiagnostics, () => controller.exportDiagnostics());
  handle(IPC_CHANNELS.getDownloadsSnapshot, () => controller.getDownloadsSnapshot());
  handle(IPC_CHANNELS.openTrustedReleaseUrl, (url: string) =>
    controller.openTrustedReleaseUrl(String(url)),
  );
  handle(IPC_CHANNELS.getUpdateState, () => controller.getUpdateState());
  handle(IPC_CHANNELS.confirmRendererReady, async () => ({ confirmed: readiness.bootstrap() }));
  handle(IPC_CHANNELS.checkForUpdates, () => controller.checkForUpdates());
  handle(IPC_CHANNELS.downloadUpdate, () => controller.downloadUpdate());
  handle(IPC_CHANNELS.cancelUpdateDownload, () => controller.cancelUpdateDownload());
  handle(IPC_CHANNELS.installDownloadedUpdate, () => controller.installDownloadedUpdate());
  handle(IPC_CHANNELS.recoverPendingUpdate, (options?: { resetCorruptedRecord?: boolean }) =>
    controller.recoverPendingUpdate(
      options && typeof options === 'object'
        ? { resetCorruptedRecord: Boolean(options.resetCorruptedRecord) }
        : undefined,
    ),
  );
  handle(IPC_CHANNELS.openUpdateDirectory, () => controller.openUpdateDirectory());
  handle(
    IPC_CHANNELS.getUpdateRecoveryPrompt,
    (context?: { lastErrorMessage?: string; reasonCode?: string }) =>
      controller.getUpdateRecoveryPrompt(
        context && typeof context === 'object'
          ? {
              ...(typeof context.lastErrorMessage === 'string'
                ? { lastErrorMessage: context.lastErrorMessage }
                : {}),
              ...(typeof context.reasonCode === 'string' ? { reasonCode: context.reasonCode } : {}),
            }
          : undefined,
      ),
  );
  handle(IPC_CHANNELS.openEasyWorkEntry, () => controller.openEasyWorkEntry());
  handle(IPC_CHANNELS.openAntigravityApp, () => controller.openAntigravityApp());
  handle(IPC_CHANNELS.openLocalNetworkSettings, () => controller.openLocalNetworkSettings());
  handle(IPC_CHANNELS.getAntigravityGuide, () => controller.getAntigravityGuide());
  handle(IPC_CHANNELS.getPeerAntigravityStatus, (hostIdOrPeerId: string) =>
    controller.getPeerAntigravityStatus(String(hostIdOrPeerId)),
  );
  handle(IPC_CHANNELS.listPeerAntigravityConversations, (hostIdOrPeerId: string, limit?: number) =>
    controller.listPeerAntigravityConversations(
      String(hostIdOrPeerId),
      typeof limit === 'number' && Number.isFinite(limit) ? limit : 30,
    ),
  );
  handle(IPC_CHANNELS.sendPeerAntigravityMessage, (input: PeerAntigravitySendInput) =>
    controller.sendPeerAntigravityMessage(input),
  );
  const parseAgentId = (raw: unknown): InstallableAgentId => {
    if (raw === 'codex' || raw === 'antigravity' || raw === 'easywork') return raw;
    throw new Error('Unsupported agentId');
  };
  handle(IPC_CHANNELS.resolveAgentInstaller, (agentId: unknown) =>
    controller.resolveAgentInstaller(parseAgentId(agentId)),
  );
  handle(IPC_CHANNELS.getAgentInstallStates, () => controller.getAgentInstallStates());
  handle(IPC_CHANNELS.startAgentInstall, (agentId: unknown) =>
    controller.startAgentInstall(parseAgentId(agentId)),
  );
  handle(IPC_CHANNELS.cancelAgentInstall, (agentId: unknown) =>
    controller.cancelAgentInstall(parseAgentId(agentId)),
  );
  handle(IPC_CHANNELS.openAgentInstallerFile, (agentId: unknown) =>
    controller.openAgentInstallerFile(parseAgentId(agentId)),
  );
  handle(IPC_CHANNELS.openAgentOfficialPage, (agentId: unknown) =>
    controller.openAgentOfficialPage(parseAgentId(agentId)),
  );
  handle(IPC_CHANNELS.openInstalledAgentApp, (agentId: unknown) =>
    controller.openInstalledAgentApp(parseAgentId(agentId)),
  );
  handle(IPC_CHANNELS.getAgentSetupGuide, (agentId: unknown) =>
    controller.getAgentSetupGuide(parseAgentId(agentId)),
  );
  handle(IPC_CHANNELS.getCompanionStatus, () => controller.getCompanionStatus());
  handle(IPC_CHANNELS.installCompanion, () => controller.installCompanion());
  handle(IPC_CHANNELS.getNetworkModeSnapshot, () => controller.getNetworkModeSnapshot());
  handle(IPC_CHANNELS.updateNetworkMode, (input: UpdateNetworkModeInputDto) =>
    controller.updateNetworkMode(input),
  );
  handle(IPC_CHANNELS.generateRelayRoomSecret, () => controller.generateRelayRoomSecret());
  handle(IPC_CHANNELS.exportRelayInviteUri, () => controller.exportRelayInviteUri());
  handle(IPC_CHANNELS.parseRelayInviteUri, (inviteUri: string) =>
    controller.parseRelayInviteUriInput(String(inviteUri)),
  );
  handle(IPC_CHANNELS.testRelayConnection, (input?: RelayConnectionTestInputDto) =>
    controller.testRelayConnection(input),
  );
  handle(
    IPC_CHANNELS.listScheduledTasks,
    (options?: {
      hostKey?: string;
      agent?: 'codex' | 'antigravity' | 'easywork';
      enabled?: boolean;
      force?: boolean;
    }) => controller.listScheduledTasks(options),
  );
  handle(IPC_CHANNELS.getScheduledTaskCalendar, (query: DesktopScheduledTaskCalendarQueryDto) =>
    controller.getScheduledTaskCalendar(query),
  );
  handle(IPC_CHANNELS.createScheduledTask, (req: DesktopScheduledTaskCreateRequestDto) =>
    controller.createScheduledTask(req),
  );
  handle(IPC_CHANNELS.updateScheduledTask, (req: DesktopScheduledTaskUpdateRequestDto) =>
    controller.updateScheduledTask(req),
  );
  handle(IPC_CHANNELS.deleteScheduledTask, (req: DesktopScheduledTaskTargetRequestDto) =>
    controller.deleteScheduledTask(req),
  );
  handle(IPC_CHANNELS.setScheduledTaskEnabled, (req: DesktopScheduledTaskToggleRequestDto) =>
    controller.setScheduledTaskEnabled(req),
  );
  handle(IPC_CHANNELS.runScheduledTask, (req: DesktopScheduledTaskRunRequestDto) =>
    controller.runScheduledTask(req),
  );
  handle(IPC_CHANNELS.listScheduledTaskRuns, (req: DesktopScheduledTaskRunsRequestDto) =>
    controller.listScheduledTaskRuns(req),
  );
  handle(IPC_CHANNELS.reportScheduledTaskRun, (req: DesktopScheduledTaskReportRequestDto) =>
    controller.reportScheduledTaskRun(req),
  );
  handle(IPC_CHANNELS.listEventSubscriptions, (options?: { hostKey?: string }) =>
    controller.listEventSubscriptions(options),
  );
  handle(IPC_CHANNELS.createEventSubscription, (req: DesktopEventSubscriptionCreateRequestDto) =>
    controller.createEventSubscription(req),
  );
  handle(IPC_CHANNELS.updateEventSubscription, (req: DesktopEventSubscriptionUpdateRequestDto) =>
    controller.updateEventSubscription(req),
  );
  handle(IPC_CHANNELS.deleteEventSubscription, (req: DesktopEventSubscriptionTargetRequestDto) =>
    controller.deleteEventSubscription(req),
  );
  handle(
    IPC_CHANNELS.setEventSubscriptionEnabled,
    (req: DesktopEventSubscriptionToggleRequestDto) => controller.setEventSubscriptionEnabled(req),
  );
  handle(IPC_CHANNELS.listEventDeliveries, (req: DesktopEventDeliveriesQueryDto) =>
    controller.listEventDeliveries(req),
  );
  handle(IPC_CHANNELS.testEventSubscription, (req: DesktopEventSubscriptionTestRequestDto) =>
    controller.testEventSubscription(req),
  );
  handle(IPC_CHANNELS.getAttentionSnapshot, (req?: DesktopAttentionSnapshotQueryDto) =>
    controller.getAttentionSnapshot(req),
  );
  handle(IPC_CHANNELS.listEventRoutingTargets, (options?: { hostKey?: string }) =>
    controller.listEventRoutingTargets(options),
  );
  handle(
    IPC_CHANNELS.listEventTargetConversations,
    (req: DesktopEventTargetConversationsQueryDto) => controller.listEventTargetConversations(req),
  );
  handle(IPC_CHANNELS.getUserSettings, () => controller.getUserSettings());
  handle(IPC_CHANNELS.updateUserSettings, (input: UpdateUserSettingsInputDto) =>
    controller.updateUserSettings(input),
  );
  handle(IPC_CHANNELS.listAgentModelCatalogs, (options?: { agent?: DefaultModelAgentId }) => {
    const agent = options?.agent;
    if (
      agent !== undefined &&
      agent !== 'antigravity' &&
      agent !== 'codex' &&
      agent !== 'easywork'
    ) {
      throw new Error('Unsupported agent for model catalog');
    }
    return controller.listAgentModelCatalogs(agent ? { agent } : undefined);
  });
  handle(IPC_CHANNELS.getToolboxState, () => controller.getToolboxState());
  handle(IPC_CHANNELS.recordToolUsage, (toolId: DesktopToolIdDto) => {
    if (!isKnownDesktopToolId(toolId)) {
      throw new Error('Unsupported desktop tool');
    }
    return controller.recordToolUsage(toolId);
  });
  handle(IPC_CHANNELS.toggleToolPin, (toolId: DesktopToolIdDto) => {
    if (!isKnownDesktopToolId(toolId)) {
      throw new Error('Unsupported desktop tool');
    }
    return controller.toggleToolPin(toolId);
  });
  handle(IPC_CHANNELS.getFileTransferSnapshot, () => controller.getFileTransferSnapshot());
  handle(IPC_CHANNELS.pickLocalFilesForTransfer, async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { canceled: true, filePaths: [] };
    }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要发送的文件',
      properties: ['openFile', 'multiSelections'],
    });
    return { canceled: res.canceled, filePaths: res.filePaths };
  });
  handle(
    IPC_CHANNELS.enqueueFileTransfers,
    (input: { peerId: string; filePaths: readonly string[] }) => {
      if (!input || typeof input.peerId !== 'string' || !Array.isArray(input.filePaths)) {
        throw new Error('Invalid file transfer request');
      }
      return controller.enqueueFileTransfers({
        peerId: input.peerId,
        filePaths: input.filePaths,
        sourceLabel: '拖入',
      });
    },
  );
  handle(IPC_CHANNELS.enqueueClipboardFileTransfers, async (input: { peerId: string }) => {
    if (!input || typeof input.peerId !== 'string') {
      throw new Error('Invalid clipboard file transfer request');
    }
    const extracted = await extractClipboardFilesForTransfer(
      clipboard,
      join(app.getPath('temp'), 'agent-hub-clipboard'),
    );
    if (extracted.kind === 'empty' || extracted.paths.length === 0) {
      return {
        enqueuedCount: 0,
        skipped: [],
        clipboardEmpty: true,
        snapshot: await controller.getFileTransferSnapshot(),
      };
    }
    return await controller.enqueueFileTransfers({
      peerId: input.peerId,
      filePaths: extracted.paths,
      cleanupPaths: extracted.cleanupPaths,
      sourceLabel: extracted.sourceLabel,
    });
  });
  handle(IPC_CHANNELS.resumeFileTransfer, (input: { operationId: string; peerId?: string }) =>
    controller.resumeFileTransfer(input),
  );
  handle(IPC_CHANNELS.cancelFileTransfer, (input: { operationId: string; peerId?: string }) =>
    controller.cancelFileTransfer(input),
  );
  handle(IPC_CHANNELS.dismissFileTransferRecord, (operationId: string) =>
    controller.dismissFileTransferRecord(operationId),
  );
  handle(IPC_CHANNELS.getFileTransferSettings, () => controller.getFileTransferSettings());
  handle(IPC_CHANNELS.pickFileTransferDirectory, async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { canceled: true };
    }
    const current = await controller.getFileTransferSettings().catch(() => null);
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地文件保存位置',
      ...(current?.effectiveDirectory && existsSync(current.effectiveDirectory)
        ? { defaultPath: current.effectiveDirectory }
        : {}),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) {
      return { canceled: true };
    }
    return { canceled: false, directoryPath: res.filePaths[0] };
  });
  handle(IPC_CHANNELS.updateFileTransferSettings, (input: { receiveDirectory: string | null }) =>
    controller.updateFileTransferSettings(input),
  );
  handle(
    IPC_CHANNELS.openLocalTransferPath,
    (input: { targetPath: string; revealInFolder?: boolean }) =>
      controller.openLocalTransferPath(input),
  );

  // ==================== PASSWORD VAULT IPC ====================
  handle(IPC_CHANNELS.vaultGetSnapshot, async () => vaultService.getSnapshot());
  handle(IPC_CHANNELS.vaultInitialize, (masterPassword: string) =>
    vaultService.initialize(String(masterPassword ?? '')),
  );
  handle(IPC_CHANNELS.vaultUnlock, (masterPassword: string) =>
    vaultService.unlock(String(masterPassword ?? '')),
  );
  handle(IPC_CHANNELS.vaultUnlockSessionBiometric, () => vaultService.unlockWithSessionBiometric());
  handle(IPC_CHANNELS.vaultLock, async (clearSessionBiometric?: boolean) =>
    vaultService.lock(Boolean(clearSessionBiometric)),
  );
  handle(
    IPC_CHANNELS.vaultChangeMasterPassword,
    (input: { currentMasterPassword: string; newMasterPassword: string }) =>
      vaultService.changeMasterPassword(
        String(input?.currentMasterPassword ?? ''),
        String(input?.newMasterPassword ?? ''),
      ),
  );
  handle(IPC_CHANNELS.vaultUpsertItem, async (input: VaultUpsertItemInputDto) =>
    vaultService.upsertItem(input),
  );
  handle(IPC_CHANNELS.vaultDeleteItem, async (itemId: string) =>
    vaultService.deleteItem(String(itemId ?? '')),
  );
  handle(IPC_CHANNELS.vaultRestoreItem, async (itemId: string) =>
    vaultService.restoreItem(String(itemId ?? '')),
  );
  handle(IPC_CHANNELS.vaultPurgeItem, async (itemId: string) =>
    vaultService.purgeItem(String(itemId ?? '')),
  );
  handle(IPC_CHANNELS.vaultToggleFavorite, async (itemId: string) =>
    vaultService.toggleFavorite(String(itemId ?? '')),
  );
  handle(
    IPC_CHANNELS.vaultSetItemAgentAccess,
    async (input: { itemId: string; agentAccess: VaultItemAgentAccess }) =>
      vaultService.setItemAgentAccess(String(input?.itemId ?? ''), input?.agentAccess),
  );
  handle(IPC_CHANNELS.vaultClearCliApprovals, async () => vaultService.clearCliApprovals());
  handle(IPC_CHANNELS.vaultRevealSecret, async (itemId: string) =>
    vaultService.revealSecret(String(itemId ?? '')),
  );
  handle(IPC_CHANNELS.vaultGetTotp, async (itemId: string) =>
    vaultService.getTotp(String(itemId ?? '')),
  );
  handle(IPC_CHANNELS.vaultCopyField, (input: { itemId: string; field: VaultCopyFieldKind }) =>
    vaultService.copyFieldByItemId(String(input?.itemId ?? ''), input?.field),
  );
  handle(IPC_CHANNELS.vaultClearClipboardNow, () => vaultService.clearClipboardNow());
  handle(IPC_CHANNELS.vaultGeneratePassword, async (options?: Partial<RandomPasswordOptions>) =>
    vaultService.generatePassword(options),
  );
  handle(IPC_CHANNELS.vaultGeneratePassphrase, async (options?: Partial<PassphraseOptions>) =>
    vaultService.generatePassphrase(options),
  );
  handle(IPC_CHANNELS.vaultEstimateStrength, async (password: string) =>
    vaultService.estimateStrength(String(password ?? '')),
  );
  handle(IPC_CHANNELS.vaultUpdateSettings, async (partial: Partial<VaultSettings>) =>
    vaultService.updateSettings(partial),
  );
  handle(IPC_CHANNELS.vaultImportFromFile, async (format?: ImportFormat) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { canceled: true, importedCount: 0, skipped: 0, snapshot: vaultService.getSnapshot() };
    }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要导入的密码文件（Chrome / Bitwarden / 1Password CSV 或 JSON）',
      filters: [
        { name: '密码导出文件', extensions: ['csv', 'json'] },
        { name: '所有文件', extensions: ['*'] },
      ],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths[0]) {
      return { canceled: true, importedCount: 0, skipped: 0, snapshot: vaultService.getSnapshot() };
    }
    const rawText = readFileSync(res.filePaths[0], 'utf8');
    return vaultService.importFromText(rawText, format ?? 'auto');
  });
  handle(IPC_CHANNELS.vaultExportEncryptedBackup, async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { canceled: true };
    }
    const stamp = new Date().toISOString().slice(0, 10);
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出密码箱加密备份',
      defaultPath: `agent-hub-vault-backup-${stamp}.ahvault`,
      filters: [{ name: 'Agent Hub 加密密码库', extensions: ['ahvault'] }],
    });
    if (res.canceled || !res.filePath) {
      return { canceled: true };
    }
    const exported = vaultService.exportEncryptedBackupToPath(res.filePath);
    return { canceled: false, ...exported };
  });
  handle(IPC_CHANNELS.vaultRestoreEncryptedBackup, async (backupMasterPassword: string) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { canceled: true };
    }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择加密密码库备份文件 (.ahvault)',
      filters: [{ name: 'Agent Hub 加密密码库', extensions: ['ahvault'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths[0]) {
      return { canceled: true };
    }
    const snapshot = await vaultService.restoreEncryptedBackupFromPath(
      res.filePaths[0],
      String(backupMasterPassword ?? ''),
    );
    return { canceled: false, snapshot };
  });
  handle(IPC_CHANNELS.vaultGetAutofillStatus, () => vaultService.refreshAutofillStatus());
  handle(IPC_CHANNELS.vaultOpenAccessibilitySettings, async () => {
    if (process.platform === 'darwin') {
      try {
        await shell.openExternal(
          'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
        );
        return {
          opened: true,
          message: '已打开 macOS「隐私与安全性 → 辅助功能」，请勾选 Agent Hub Host Manager 后返回',
        };
      } catch {
        // Fallback below
      }
    }
    return {
      opened: false,
      message: '请手动在系统设置中开启辅助功能权限',
    };
  });
  handle(
    IPC_CHANNELS.vaultRegisterNativeMessaging,
    async (customExtensionIds?: readonly string[]) => {
      const res = vaultService.nmServer.installStableProxyAndRegisterManifests(customExtensionIds);
      return { ...res, snapshot: vaultService.getSnapshot() };
    },
  );
  handle(IPC_CHANNELS.vaultUnregisterNativeMessaging, async () => {
    const browsers = vaultService.nmServer.unregisterManifests();
    return { browsers, snapshot: vaultService.getSnapshot() };
  });
  handle(IPC_CHANNELS.vaultCreatePairingCode, async () => {
    const pending = vaultService.nmServer.createPairingCode();
    return { ...pending, snapshot: vaultService.getSnapshot() };
  });
  handle(IPC_CHANNELS.vaultRevokeBrowserClient, async (clientId: string) => {
    vaultService.nmServer.revokeClient(String(clientId ?? ''));
    return vaultService.getSnapshot();
  });
  handle(IPC_CHANNELS.vaultTriggerQuickFill, async () => {
    await quickFill.trigger();
    return { triggered: true };
  });
  handle(IPC_CHANNELS.vaultListInstalledApps, (options?: { forceRefresh?: boolean }) =>
    listInstalledLocalApps({ forceRefresh: Boolean(options?.forceRefresh) }),
  );
  handle(IPC_CHANNELS.vaultPickLocalApp, async () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { canceled: true };
    }
    const isMac = process.platform === 'darwin';
    const res = await dialog.showOpenDialog(mainWindow, {
      title: isMac ? '选择要关联的本地应用程序' : '选择要关联的本地程序 (.exe)',
      ...(isMac && existsSync('/Applications') ? { defaultPath: '/Applications' } : {}),
      filters: isMac
        ? [{ name: 'macOS 应用程序', extensions: ['app'] }]
        : [{ name: 'Windows 应用程序', extensions: ['exe', 'lnk'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths[0]) {
      return { canceled: true };
    }
    const appInfo = await inspectPickedLocalAppPath(res.filePaths[0], {
      readShortcutLink: (shortcutPath) => shell.readShortcutLink(shortcutPath),
    });
    if (!appInfo) {
      return {
        canceled: false,
        errorMessage: isMac
          ? '未能读取该应用的 Bundle ID，请选择有效的 .app 应用程序'
          : '请选择有效的 .exe 程序或快捷方式',
      };
    }
    return { canceled: false, app: appInfo };
  });
}

function configureWindowsTitlebarMenu(controller: HostDesktopServiceController): void {
  const menu = Menu.buildFromTemplate([
    {
      id: 'file',
      label: WINDOWS_TITLEBAR_MENUS.file,
      submenu: [
        { label: '关闭窗口', role: 'close' },
        { label: '退出桌面管理器', role: 'quit' },
      ],
    },
    {
      id: 'edit',
      label: WINDOWS_TITLEBAR_MENUS.edit,
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      id: 'view',
      label: WINDOWS_TITLEBAR_MENUS.view,
      submenu: [
        { label: '重新载入', role: 'reload' },
        { label: '强制重新载入', role: 'forceReload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '切换全屏', role: 'togglefullscreen' },
      ],
    },
    {
      id: 'help',
      label: WINDOWS_TITLEBAR_MENUS.help,
      submenu: [
        {
          label: '检查更新',
          click: () => void controller.checkAndDownloadUpdate().catch(() => {}),
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
}

let trayInstallation: LocalInstallationDto | undefined;
let activeQuickFillController: QuickFillWindowController | null = null;
let activeVaultService: VaultService | null = null;

function focusToolInMainWindow(toolId: DesktopToolIdDto): void {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
    mainWindow.webContents.send(IPC_CHANNELS.onOpenToolFocus, toolId);
  }
}

async function updateTrayMenu(
  controller: HostDesktopServiceController,
  updateOnly?: DesktopUpdateStateDto,
): Promise<void> {
  if (!tray) return;
  if (!updateOnly) trayInstallation = await controller.inspectInstallation();
  const inst = trayInstallation;
  if (!inst) return;
  const updateState = updateOnly ?? (await controller.getUpdateState());
  const vaultSnap = activeVaultService?.getSnapshot();
  const quickFillShortcut = vaultSnap?.settings.quickFillShortcut;
  const statusLabel = inst.running
    ? `本机 Host：监听中（端口 ${inst.httpPort}）`
    : inst.installed
      ? '本机 Host：已停止'
      : '本机 Host：未安装';
  const updateItems: Electron.MenuItemConstructorOptions[] = [
    { label: '检查更新', click: () => void controller.checkAndDownloadUpdate().catch(() => {}) },
  ];
  if (updateState.status === 'downloaded' && updateState.installReady && updateState.available) {
    updateItems.unshift({
      label: `新版本 v${updateState.available.version} 已就绪`,
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        showMainWindow();
        mainWindow.webContents.send(IPC_CHANNELS.onOpenDownloadsFocus);
      },
    });
  }
  const menu = Menu.buildFromTemplate([
    { label: statusLabel, enabled: false },
    { type: 'separator' },
    {
      label: '打开 Agent Hub Host Manager',
      click: () => {
        showMainWindow();
      },
    },
    {
      label: '密码箱快速回填',
      ...(quickFillShortcut ? { accelerator: quickFillShortcut } : {}),
      click: () => {
        if (activeQuickFillController) {
          void activeQuickFillController.trigger();
        } else {
          focusToolInMainWindow('password-vault');
        }
      },
    },
    {
      label: '快速工具',
      submenu: [
        {
          label: vaultSnap?.initialized
            ? vaultSnap.locked
              ? '密码箱（已锁定）'
              : '密码箱（已解锁）'
            : '密码箱',
          click: () => focusToolInMainWindow('password-vault'),
        },
        {
          label: '强密码生成器',
          click: () => {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
              mainWindow.webContents.send(IPC_CHANNELS.onOpenVaultGenerator);
            }
          },
        },
        { type: 'separator' },
        {
          label: '文件互传',
          click: () => focusToolInMainWindow('file-transfer'),
        },
      ],
    },
    {
      label: inst.running ? '停止本机监听' : '启动本机监听',
      enabled: inst.installed,
      click: () => {
        void controller.setListening(!inst.running);
      },
    },
    ...updateItems,
    { type: 'separator' },
    {
      label: '退出桌面管理器（保留后台 Host 运行）',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`Agent Hub Host Manager — ${statusLabel}`);
}

/**
 * Optional deterministic visual capture runner used ONLY when
 * HOST_DESKTOP_ACCEPTANCE_CAPTURE_DIR is set, rendering the REAL Electron
 * BrowserWindow and capturing real PNG screenshots of every view for Codex visual acceptance.
 */
async function runVisualAcceptanceCapture(win: BrowserWindow, outDir: string): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await wait(1200);

  const capture = async (filename: string) => {
    await wait(450);
    const img = await win.webContents.capturePage();
    writeFileSync(join(outDir, filename), img.toPNG());
  };

  if (allowTestOverrides && process.env.HOST_DESKTOP_ACCEPTANCE_VAULT_ONLY === '1') {
    const waitFor = async (expr: string, timeoutMs = 10_000) => {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const ok = await win.webContents.executeJavaScript(`Boolean(${expr})`);
        if (ok) return true;
        await wait(120);
      }
      throw new Error(`Timed out waiting for: ${expr}`);
    };

    const readLayoutRects = async () =>
      (await win.webContents.executeJavaScript(`(() => {
        const pick = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
        };
        return {
          header: pick('[data-testid="main-header"], .windows-titlebar, .ft-breadcrumb-bar'),
          workspace: pick('[data-testid="vault-workspace"]'),
          listPane: pick('[data-testid="vault-list-pane"]'),
          detailPane: pick('[data-testid="vault-detail-pane"]'),
        };
      })()`)) as Record<string, { x: number; y: number; w: number; h: number } | null>;

    win.setContentSize(1080, 700);
    await wait(500);
    await waitFor(`document.querySelector('[data-nav="toolbox"]')`);
    await capture('vault-01-overview.png');

    await win.webContents.executeJavaScript(
      `document.querySelector('[data-nav="toolbox"]')?.click()`,
    );
    await waitFor(`document.querySelector('[data-testid="toolbox-card-password-vault"]')`);
    await capture('vault-02-toolbox.png');

    await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="toolbox-card-password-vault"]')?.click()`,
    );
    await waitFor(`document.querySelector('[data-testid="vault-init-password"]')`);

    // Initialize vault through real UI + IPC (using test-only master password)
    await win.webContents.executeJavaScript(`(async () => {
      await window.hostDesktop.vaultInitialize('VaultAccept#2027!');
      await window.hostDesktop.vaultUpsertItem({
        category: 'web',
        title: 'GitHub 企业账号',
        favorite: true,
        username: 'dev@example.com',
        password: 'K9#mP2$vL8@xQ4!nR7wZ',
        totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        urls: [{ url: 'https://github.com', matchMode: 'origin' }],
        apps: [],
        notes: '研发仓库与发布审批',
      });
      await window.hostDesktop.vaultUpsertItem({
        category: 'app',
        title: 'Navicat 生产只读库',
        favorite: false,
        username: 'db_readonly',
        password: 'R7$cV3!hJ9@pM5#zB2xF',
        urls: [],
        apps: [{ platform: window.hostDesktop.platform === 'win32' ? 'win32' : 'darwin', appIdentifier: window.hostDesktop.platform === 'win32' ? 'navicat.exe' : 'com.premiumsoft.NavicatPremium', displayName: 'Navicat' }],
        notes: '只读审计',
      });
    })()`);
    await waitFor(`document.querySelector('[data-testid="vault-workspace"]')`);
    await wait(350);
    await capture('vault-03-workspace-1080.png');

    // Measure zero-shift across modal open/close & clipboard copy at 1080x700
    const rects1080Before = await readLayoutRects();
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="vault-new-item-btn"]')?.click()`,
    );
    await waitFor(`document.querySelector('[data-testid="vault-item-modal"]')`);
    const modalChecks = await win.webContents.executeJavaScript(`(async () => {
      const passInput = document.querySelector('[data-testid="vault-form-password"]');
      const details = document.querySelector('[data-testid="vault-form-more-details"]');
      const maskedByDefault = passInput?.getAttribute('type') === 'password';
      const moreCollapsedByDefault = details?.open === false;
      const genBtn = document.querySelector('[data-testid="vault-inline-generate-btn"]');
      genBtn?.click();
      await new Promise((r) => setTimeout(r, 250));
      return {
        maskedByDefault,
        moreCollapsedByDefault,
        inlineGeneratedLength: passInput?.value?.length ?? 0,
      };
    })()`);
    await capture('vault-04-create-modal-inline-gen.png');

    // Close modal via Escape & verify 0px layout shift
    await win.webContents.executeJavaScript(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
    await wait(250);
    // Trigger password copy -> clipboard pill appears in fixed top bar (verify 0px shift)
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="vault-copy-password-btn"]')?.click()`,
    );
    await wait(300);
    const rects1080After = await readLayoutRects();

    // Check minimum window 880x560 layout & zero-shift
    win.setContentSize(880, 560);
    await wait(450);
    const rects880Before = await readLayoutRects();
    await capture('vault-05-workspace-880.png');
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-testid="vault-open-generator-btn"]')?.click()`,
    );
    await waitFor(`document.querySelector('[data-testid="vault-generator-modal"]')`);
    await wait(200);
    await win.webContents.executeJavaScript(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`,
    );
    await wait(250);
    const rects880After = await readLayoutRects();

    // Settings -> Password Vault page
    win.setContentSize(1080, 700);
    await wait(300);
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="open-vault-settings"]')?.click()`,
    );
    await waitFor(`document.querySelector('[data-section="password-vault-settings"]')`);
    await capture('vault-06-settings.png');

    const diffRects = (a: typeof rects1080Before, b: typeof rects1080After) => {
      const diffs: Record<string, number> = {};
      for (const key of Object.keys(a)) {
        const ra = a[key];
        const rb = b[key];
        if (!ra || !rb) {
          diffs[key] = -1;
        } else {
          diffs[key] = Math.max(
            Math.abs(ra.x - rb.x),
            Math.abs(ra.y - rb.y),
            Math.abs(ra.w - rb.w),
            Math.abs(ra.h - rb.h),
          );
        }
      }
      return diffs;
    };

    const report = {
      ok: true,
      platform: process.platform,
      modalChecks,
      rects1080Before,
      rects1080After,
      shift1080Px: diffRects(rects1080Before, rects1080After),
      rects880Before,
      rects880After,
      shift880Px: diffRects(rects880Before, rects880After),
      capturedAt: new Date().toISOString(),
    };
    writeFileSync(
      join(outDir, 'desktop-vault-acceptance.json'),
      JSON.stringify(report, null, 2) + '\n',
    );
    isQuitting = true;
    app.quit();
    return;
  }

  if (allowTestOverrides && process.env.HOST_DESKTOP_ACCEPTANCE_SCHEDULES_ONLY === '1') {
    win.setContentSize(1240, 800);
    await wait(500);
    await win.webContents.executeJavaScript(`(() => {
      const btn = document.querySelector('[data-nav="schedules"]');
      if (!btn) throw new Error('Missing schedules nav button');
      btn.click();
    })()`);
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const ready = await win.webContents.executeJavaScript(
        `document.querySelectorAll('.sched-event-card').length > 0`,
      );
      if (ready) break;
      await wait(200);
    }
    // Scroll Day timeline to ~07:30 so morning + midday tasks are prominently framed
    await win.webContents.executeJavaScript(`(() => {
      const scroller = document.querySelector('.sched-timeline-scroll');
      if (scroller) scroller.scrollTop = 440;
    })()`);
    await wait(350);
    // Select first task card so Inspector displays live task config
    await win.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('.sched-event-card');
      if (card) card.click();
    })()`);
    await capture('desktop-01-day-view.png');

    // Switch Inspector to Execution History tab
    await win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll('.sched-subtab')].find((b) => b.textContent?.includes('执行历史'));
      if (btn) btn.click();
    })()`);
    await wait(350);
    await capture('desktop-02-day-history.png');

    // Click '+' to show inline create form + live draft preview block
    await win.webContents.executeJavaScript(`(() => {
      const btn = document.querySelector('[data-testid="sched-create-btn"]');
      if (btn) btn.click();
    })()`);
    await wait(300);
    await capture('desktop-03-day-create-preview.png');

    // Switch to Week View
    await win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll('.sched-view-pill-btn')].find((b) => b.textContent?.trim() === '周');
      if (btn) btn.click();
    })()`);
    await wait(450);
    await win.webContents.executeJavaScript(`(() => {
      const scroller = document.querySelector('.sched-timeline-scroll');
      if (scroller) scroller.scrollTop = 400;
    })()`);
    await capture('desktop-04-week-view.png');

    // Switch to Month View
    await win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll('.sched-view-pill-btn')].find((b) => b.textContent?.trim() === '月');
      if (btn) btn.click();
    })()`);
    await wait(450);
    await capture('desktop-05-month-view.png');

    // Switch to Full List View
    await win.webContents.executeJavaScript(`(() => {
      const btn = [...document.querySelectorAll('.sched-view-pill-btn')].find((b) => b.textContent?.includes('列表'));
      if (btn) btn.click();
    })()`);
    await wait(450);
    await capture('desktop-06-list-view.png');

    const summary = await win.webContents.executeJavaScript(`(() => ({
      url: location.href,
      tableRows: document.querySelectorAll('.sched-list-table tbody tr').length,
      title: document.querySelector('.page-title')?.textContent?.trim() ?? '',
    }))()`);
    writeFileSync(
      join(outDir, 'desktop-schedules-acceptance.json'),
      JSON.stringify({ ok: true, summary, capturedAt: new Date().toISOString() }, null, 2) + '\n',
    );
    isQuitting = true;
    app.quit();
    return;
  }

  if (allowTestOverrides && process.env.HOST_DESKTOP_ACCEPTANCE_PENDING_RECOVERY_ONLY === '1') {
    const deadline = Date.now() + 8_000;
    let noticeReady = false;
    let noticeText = '';
    while (Date.now() < deadline) {
      const probe = (await win.webContents.executeJavaScript(`(() => {
        const banner = document.querySelector('[data-banner="reconciled-notice"]');
        const actionBtn = banner?.querySelector('[data-action="recover-update"], [data-action="reset-update-record"]');
        return {
          text: banner?.textContent ?? '',
          hasAction: Boolean(actionBtn),
        };
      })()`)) as { text: string; hasAction: boolean };
      noticeText = probe.text;
      if (probe.hasAction && noticeText.trim().length > 0) {
        noticeReady = true;
        break;
      }
      await wait(120);
    }
    if (!noticeReady) {
      throw new Error(
        `Pending recovery banner missing expected in-app recovery action: ${noticeText}`,
      );
    }
    await capture('10b-update-pending-recovery.png');
    isQuitting = true;
    app.quit();
    return;
  }

  if (allowTestOverrides && process.env.HOST_DESKTOP_ACCEPTANCE_RELAY_FLOW_FILE) {
    const flow = JSON.parse(
      readFileSync(process.env.HOST_DESKTOP_ACCEPTANCE_RELAY_FLOW_FILE, 'utf8'),
    ) as {
      inviteUri: string;
      grantCode: string;
      remoteHostName: string;
    };
    const setInputValue = async (selector: string, val: string) => {
      await win.webContents.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Missing input: ' + ${JSON.stringify(selector)});
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${JSON.stringify(val)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
    };
    const waitForText = async (needle: string, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const txt = (await win.webContents.executeJavaScript(
          `document.body.innerText || ''`,
        )) as string;
        if (txt.includes(needle)) return txt;
        await wait(200);
      }
      const lastTxt = (await win.webContents.executeJavaScript(
        `document.body.innerText || ''`,
      )) as string;
      throw new Error(
        `Timed out waiting for UI text "${needle}". Seen snippet: ${lastTxt.slice(0, 400)}`,
      );
    };

    try {
      // 1. Open Local Service -> switch to Pure Relay -> import ahrelay://v1 invite -> test -> save
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-nav="service"]')?.click()`,
      );
      await wait(450);
      await win.webContents.executeJavaScript(`
        document.querySelector('[data-section="network-relay-config"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
      `);
      await wait(250);
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-action="network-mode-relay"]')?.click()`,
      );
      await wait(250);
      await win.webContents.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('[data-section="network-relay-config"] button')].find((b) => b.textContent?.includes('导入房间邀请码'));
        if (!btn) throw new Error('Missing import invite button');
        btn.click();
      })()`);
      await wait(200);
      await setInputValue('input[placeholder*="ahrelay://v1"]', flow.inviteUri);
      await win.webContents.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('[data-section="network-relay-config"] button')].find((b) => b.textContent?.includes('解析填入'));
        if (!btn) throw new Error('Missing parse invite button');
        btn.click();
      })()`);
      await wait(350);

      // Click "测试中继连接" against live public https://relay.51easyai.com
      await win.webContents.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('[data-section="network-relay-config"] button')].find((b) => b.textContent?.includes('测试中继连接'));
        if (!btn) throw new Error('Missing test relay button');
        btn.click();
      })()`);
      await waitForText('中继测试通过', 15_000);
      await capture('01-relay-service-config-tested.png');

      // Click "保存并应用" -> wait for Local Host to sync & come online
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-action="save-network-mode"]')?.click()`,
      );
      await waitForText('已保存并切换为纯中继模式', 10_000);
      // Poll refresh until Host status pill shows 中继已在线
      const onlineDeadline = Date.now() + 12_000;
      while (Date.now() < onlineDeadline) {
        const snap = (await win.webContents.executeJavaScript(
          `window.hostDesktop.getNetworkModeSnapshot()`,
        )) as { hostStatus?: { connectionState?: string } };
        if (snap?.hostStatus?.connectionState === 'online') {
          await win.webContents.executeJavaScript(
            `document.querySelector('[data-nav="overview"]')?.click(); setTimeout(() => document.querySelector('[data-nav="service"]')?.click(), 80);`,
          );
          await wait(500);
          break;
        }
        await wait(250);
      }
      await win.webContents.executeJavaScript(`
        document.querySelector('[data-section="network-relay-config"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
      `);
      await capture('02-relay-service-online.png');

      // 2. Open Discovery page -> click 刷新中继房间 -> confirm remote Host discovered purely over public Relay
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-nav="discovery"]')?.click()`,
      );
      await wait(300);
      await win.webContents.executeJavaScript(`(() => {
        const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('刷新中继房间') || b.textContent?.includes('开始扫描'));
        if (!btn) throw new Error('Missing scan button');
        btn.click();
      })()`);
      await waitForText(flow.remoteHostName, 15_000);
      await capture('03-relay-discovery-candidate.png');

      // 3. Click 配对 on the pure-relay candidate -> test OOB checkbox gate -> pair over public E2EE Relay
      await win.webContents.executeJavaScript(`(() => {
        const rows = [...document.querySelectorAll('tbody tr')];
        const row = rows.find((r) => r.textContent?.includes(${JSON.stringify(flow.remoteHostName)}));
        const btn = row ? [...row.querySelectorAll('button')].find((b) => b.textContent?.trim() === '配对') : null;
        if (!btn) throw new Error('Missing pair button for remote relay host');
        btn.click();
      })()`);
      await waitForText('中继 E2EE 核验并配对', 6_000);
      await setInputValue('#pair-host-key', flow.grantCode);
      // Submit WITHOUT OOB checkbox first -> verify refusal banner
      await win.webContents.executeJavaScript(
        `document.querySelector('.modal-card button[type="submit"]')?.click()`,
      );
      await waitForText('请先勾选确认', 4_000);
      await capture('04-relay-pairing-modal-oob-guard.png');

      // Now check OOB checkbox and submit real E2EE Relay pairing
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-testid="relay-oob-verify-checkbox"]')?.click()`,
      );
      await wait(150);
      await win.webContents.executeJavaScript(
        `document.querySelector('.modal-card button[type="submit"]')?.click()`,
      );
      // Wait for modal to close after live pairing + workspace verify completes
      const modalDeadline = Date.now() + 20_000;
      while (Date.now() < modalDeadline) {
        const open = (await win.webContents.executeJavaScript(
          `Boolean(document.querySelector('.modal-card'))`,
        )) as boolean;
        if (!open) break;
        await wait(250);
      }
      const stillOpen = (await win.webContents.executeJavaScript(
        `Boolean(document.querySelector('.modal-card'))`,
      )) as boolean;
      if (stillOpen) {
        await capture('04-relay-pairing-failed.png');
        throw new Error('PairingModal stayed open after submit');
      }

      // 4. Open Overview -> verify pure-relay peer shows 已连接 + 中继 · relay.51easyai.com
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-nav="overview"]')?.click()`,
      );
      await waitForText('已连接', 10_000);
      await capture('05-relay-overview-connected.png');

      // 5. Open HostDetailDrawer on the connected pure-relay peer -> verify 中继 E2EE route
      await win.webContents.executeJavaScript(`(() => {
        const rows = [...document.querySelectorAll('tbody tr')];
        const row = rows.find((r) => r.textContent?.includes(${JSON.stringify(flow.remoteHostName)}));
        const btn = row?.querySelector('[data-testid="peer-detail-btn"]') ?? document.querySelector('[data-testid="peer-detail-btn"]');
        if (!btn) throw new Error('Missing peer detail button');
        btn.click();
      })()`);
      await waitForText('中继 E2EE', 6_000);
      await capture('06-relay-detail-drawer.png');

      writeFileSync(
        join(outDir, 'relay-acceptance-result.json'),
        JSON.stringify({ ok: true, completedAt: new Date().toISOString() }, null, 2) + '\n',
      );
      isQuitting = true;
      app.quit();
      return;
    } catch (err) {
      writeFileSync(
        join(outDir, 'relay-acceptance-result.json'),
        JSON.stringify(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          null,
          2,
        ) + '\n',
      );
      isQuitting = true;
      app.exit(1);
      return;
    }
  }

  // 1. Overview
  await capture('01-overview.png');

  // Click first peer row if present to open detail drawer
  const openedDetail = await win.webContents.executeJavaScript(`(() => {
    const btn = document.querySelector('[data-testid="peer-detail-btn"]');
    if (btn) { btn.click(); return true; }
    return false;
  })()`);
  if (openedDetail) {
    await capture('02-overview-detail-drawer.png');
    await win.webContents.executeJavaScript(`(() => {
      const close = document.querySelector('[data-testid="drawer-close-btn"]');
      if (close) close.click();
    })()`);
    await wait(250);
  }

  // Click pair modal button on Overview if an unpaired peer is present
  const openedPair = await win.webContents.executeJavaScript(`(() => {
    const btn = document.querySelector('[data-testid="open-pair-modal-btn"]');
    if (btn) { btn.click(); return true; }
    return false;
  })()`);
  if (openedPair) {
    await capture('05-pairing-modal.png');
    // Test minimum window height (880 x 560) with a real validation/error banner & scrolling to action buttons!
    win.setContentSize(880, 560);
    await wait(300);
    await win.webContents.executeJavaScript(`(() => {
      const endpointInput = document.querySelector('#pair-endpoint');
      const keyInput = document.querySelector('#pair-host-key');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      if (endpointInput && setter) {
        setter.call(endpointInput, 'http://192.168.8.105:8795');
        endpointInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (keyInput && setter) {
        setter.call(keyInput, 'invalid-key-for-error-state-check');
        keyInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const submitBtn = document.querySelector('.modal-card button[type="submit"]');
      if (submitBtn) submitBtn.click();
    })()`);
    await wait(450);
    await capture('05b-pairing-modal-560-error-top.png');
    await win.webContents.executeJavaScript(`(() => {
      const modal = document.querySelector('.modal-scroll') || document.querySelector('.modal-card');
      if (modal) modal.scrollTop = modal.scrollHeight;
    })()`);
    await capture('05c-pairing-modal-560-error-bottom.png');
    win.setContentSize(1080, 700);
    await wait(250);
    await win.webContents.executeJavaScript(`(() => {
      const close = document.querySelector('[data-testid="modal-close-btn"]');
      if (close) close.click();
    })()`);
    await wait(250);
  }

  // 2. Local Service (top view + scrolled diagnostics view + session-only toggle check)
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-nav="service"]')?.click()`,
  );
  await capture('03-local-service.png');

  await win.webContents.executeJavaScript(`(() => {
    const scroller = document.querySelector('.content-scroll');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  })()`);
  await capture('03b-local-service-diagnostics.png');

  // 3. LAN Discovery (trigger real manual probe if HOST_DESKTOP_ACCEPTANCE_PROBE_URL is set)
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-nav="discovery"]')?.click()`,
  );
  if (allowTestOverrides && process.env.HOST_DESKTOP_ACCEPTANCE_PROBE_URL) {
    const probeUrl = JSON.stringify(process.env.HOST_DESKTOP_ACCEPTANCE_PROBE_URL);
    await win.webContents.executeJavaScript(`window.hostDesktop.probeManualHost(${probeUrl})`);
    await wait(350);
    await win.webContents.executeJavaScript(`(() => {
      const close = document.querySelector('[data-testid="drawer-close-btn"]');
      if (close) close.click();
    })()`);
  }
  await capture('04-lan-discovery.png');

  // 4. Authorization Management + Revoke confirmation modal
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-nav="authorization"]')?.click()`,
  );
  await capture('06-authorization.png');

  const openedRevoke = await win.webContents.executeJavaScript(`(() => {
    const btn = document.querySelector('[data-testid="revoke-inbound-btn"]:not(:disabled)');
    if (btn) { btn.click(); return true; }
    return false;
  })()`);
  if (openedRevoke) {
    await capture('06b-authorization-revoke-modal.png');
    await win.webContents.executeJavaScript(`(() => {
      const cancel = document.querySelector('[data-testid="revoke-modal-cancel"]');
      if (cancel) cancel.click();
    })()`);
    await wait(250);
  }

  // 5. Return to Overview for inline sidebar update control verification
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-nav="overview"]')?.click()`,
  );
  await capture('07-overview-inline-updater.png');

  if (allowTestOverrides && process.env.HOST_DESKTOP_ACCEPTANCE_UPDATE_SCENARIO === '1') {
    const waitForSelector = async (selector: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = await win.webContents.executeJavaScript(
          `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
        );
        if (found) return true;
        await wait(120);
      }
      return false;
    };

    // Trigger real HTTPS checkForUpdates -> available v0.1.1 in sidebar footer
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="check-updates"]')?.click()`,
    );
    await waitForSelector('[data-update-panel="available"]');
    await capture('08-update-available-sidebar.png');

    // Trigger throttled HTTPS download -> capture live progress bar -> cancel & verify .part cleanup!
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="download-update"]')?.click()`,
    );
    const sawDownloading = await waitForSelector('[data-update-panel="downloading"]', 8_000);
    if (!sawDownloading) {
      throw new Error('Expected downloading progress control during throttled first download');
    }
    await wait(350);
    await capture('08c-update-downloading-progress.png');
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="cancel-update"]')?.click()`,
    );
    const returnedAvailable = await waitForSelector('[data-update-panel="available"]', 8_000);
    if (!returnedAvailable) {
      throw new Error('Expected return to available control after canceling download');
    }
    if (process.env.HOST_DESKTOP_STATE_DIR) {
      const updatesDir = join(process.env.HOST_DESKTOP_STATE_DIR, 'desktop-updates');
      const cacheDir = join(updatesDir, 'cache');
      const leftoverParts = [updatesDir, cacheDir].flatMap((dir) =>
        existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.part')) : [],
      );
      if (leftoverParts.length > 0) {
        throw new Error(`Leftover .part files after cancel: ${leftoverParts.join(', ')}`);
      }
    }

    // Second download completes immediately and passes SHA-256 + bundle verification
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="download-update"]')?.click()`,
    );
    await waitForSelector('[data-update-panel="downloaded"]', 12_000);
    await capture('09-update-downloaded-ready.png');

    // Trigger second check against test server's simulated HTTP 503 failure -> verify clean error recovery UI
    await win.webContents.executeJavaScript(`window.hostDesktop.checkForUpdates()`);
    await waitForSelector('[data-update-panel="error"]');
    await capture('10-update-error-recovery.png');

    // Click manual fallback button on HTTP 503 error control and verify it opens the verified HTTPS release page URL
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-action="error-manual-fallback"]')?.click()`,
    );
    await wait(300);
    if (acceptanceOpenedUrls.length === 0) {
      throw new Error(
        'Clicking error-manual-fallback did not invoke openExternalUrl with verified release URL',
      );
    }
    writeFileSync(
      join(outDir, 'opened-urls.json'),
      JSON.stringify({ openedUrls: acceptanceOpenedUrls }, null, 2) + '\n',
    );
  }

  isQuitting = true;
  app.quit();
}

if (!squirrelEvent.handled) {
  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
  } else {
    app.on('second-instance', () => {
      showMainWindow();
    });

    app.on('before-quit', () => {
      isQuitting = true;
    });

    void app.whenReady().then(async () => {
      const appBundlePath =
        process.platform === 'darwin' && app.isPackaged
          ? resolve(process.execPath, '../../..')
          : undefined;
      const rescueOptions = {
        currentVersion: app.getVersion(),
        disabled: Boolean(acceptanceCaptureDir || prereleaseE2eConfig),
        isQuitting: () => isQuitting,
        quitApp: () => {
          isQuitting = true;
          app.quit();
        },
      };
      let controller: HostDesktopServiceController;
      try {
        const storeDir =
          prereleaseE2eConfig?.storeDir ??
          (allowTestOverrides ? process.env.HOST_DESKTOP_STORE_DIR : undefined) ??
          join(app.getPath('userData'), 'manager-state');
        const store = new DesktopManagerStore(
          storeDir,
          prereleaseE2eConfig
            ? { isAvailable: () => false, encrypt: (s) => s, decrypt: (s) => s }
            : undefined,
          !prereleaseE2eConfig && process.platform === 'win32'
            ? {
                isAvailable: () => safeStorage.isEncryptionAvailable(),
                encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
                decrypt: (data) => safeStorage.decryptString(Buffer.from(data, 'base64')),
              }
            : undefined,
        );
        const windowsElevated = detectWindowsProcessElevated(() => app.getAppMetrics()) === true;
        if (windowsElevated) {
          store.addDiagnostic({
            scope: 'lifecycle',
            stage: 'windows-elevation',
            level: 'warn',
            message:
              '当前桌面管理器正以 Windows 管理员权限运行，建议以普通用户身份启动以避免文件归属与计划任务权限异常',
          });
        }
        const unifiedConfigDir =
          prereleaseE2eConfig || acceptanceCaptureDir
            ? join(storeDir, 'unified-config')
            : allowTestOverrides && process.env.HOST_DESKTOP_UNIFIED_CONFIG_DIR
              ? process.env.HOST_DESKTOP_UNIFIED_CONFIG_DIR
              : resolveAgentHubConfigDir();
        let lastTrayUpdateReady = false;
        let stateChangeTimer: ReturnType<typeof setTimeout> | null = null;
        const scheduleStateChangedBroadcast = () => {
          if (stateChangeTimer) return;
          stateChangeTimer = setTimeout(() => {
            stateChangeTimer = null;
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send(IPC_CHANNELS.onStateChanged);
            }
            void updateTrayMenu(controller).catch(() => {});
          }, 120);
        };
        app.once('before-quit', () => {
          if (stateChangeTimer) {
            clearTimeout(stateChangeTimer);
            stateChangeTimer = null;
          }
        });
        controller = new HostDesktopServiceController(store, {
          windowsElevated,
          appVersion: app.getVersion(),
          unifiedConfigDir,
          allowTestOverrides,
          autoSyncCompanion: !acceptanceCaptureDir && !prereleaseE2eConfig,
          requireSignedUpdateBundle: prereleaseE2eConfig ? false : app.isPackaged,
          ...(app.isPackaged && !acceptanceCaptureDir && !prereleaseE2eConfig
            ? { managedRuntimeSource: join(process.resourcesPath, 'host-runtime') }
            : {}),
          deferUpdateReconciliation: true,
          ...(process.platform === 'darwin' && app.isPackaged
            ? { appBundlePath: resolve(process.execPath, '../../..') }
            : {}),
          ...(prereleaseE2eConfig
            ? {
                hostStateDir: prereleaseE2eConfig.hostStateDir,
                localAdminEndpointOverride: prereleaseE2eConfig.localAdminEndpoint,
                updateFeedUrl: prereleaseE2eConfig.feedUrl,
                updateAllowedHostnames: prereleaseE2eConfig.allowedHostnames,
                trustAnchors: prereleaseE2eConfig.trustAnchors,
                updateTestCaCertPem: prereleaseE2eConfig.testCaCertPem,
                allowLoopbackDiscovery: true,
              }
            : {
                ...(allowTestOverrides && process.env.HOST_DESKTOP_STATE_DIR
                  ? { hostStateDir: process.env.HOST_DESKTOP_STATE_DIR }
                  : {}),
                ...(allowTestOverrides && process.env.HOST_DESKTOP_LOCAL_ADMIN_ENDPOINT
                  ? { localAdminEndpointOverride: process.env.HOST_DESKTOP_LOCAL_ADMIN_ENDPOINT }
                  : {}),
                allowLoopbackDiscovery:
                  allowTestOverrides && process.env.HOST_DESKTOP_ALLOW_LOOPBACK === '1',
              }),
          openExternalUrl: async (url) => {
            if (acceptanceCaptureDir) {
              acceptanceOpenedUrls.push(url);
              return;
            }
            await shell.openExternal(url);
          },
          openInstallerPath: async (filePath) => {
            if (acceptanceCaptureDir) return;
            const errMsg = await shell.openPath(filePath);
            if (errMsg) throw new Error(errMsg);
          },
          openDirectoryPath: async (dirPath) => {
            if (acceptanceCaptureDir) return;
            mkdirSync(dirPath, { recursive: true });
            const errMsg = await shell.openPath(dirPath);
            if (errMsg) throw new Error(errMsg);
          },
          revealItemInFolder: async (filePath) => {
            if (acceptanceCaptureDir) return;
            shell.showItemInFolder(filePath);
          },
          requestAppQuit: () => {
            isQuitting = true;
            app.quit();
          },
          openEasyWorkApp: async () => {
            if (process.platform === 'darwin' && existsSync('/Applications/EasyWork.app')) {
              execFile('/usr/bin/open', ['-a', '/Applications/EasyWork.app']);
              return { opened: true, message: '已打开 EasyWork 原桌面端' };
            }
            if (process.platform === 'win32') {
              const localAppData = process.env.LOCALAPPDATA ?? '';
              const winPaths = [
                join(localAppData, 'Programs', 'EasyWork', 'EasyWork.exe'),
                join(localAppData, 'EasyWork', 'EasyWork.exe'),
              ];
              const found = winPaths.find((p) => localAppData && existsSync(p));
              if (found) {
                const errMsg = await shell.openPath(found);
                if (!errMsg) return { opened: true, message: '已打开 EasyWork 原桌面端' };
              }
            }
            return {
              opened: false,
              message: '未在本机找到 EasyWork，请安装或手动打开 EasyWork 进行原配对授权',
            };
          },
          openAntigravityApp: async () => {
            if (process.platform === 'darwin') {
              const appPaths = [
                '/Applications/Antigravity.app',
                join(app.getPath('home'), 'Applications', 'Antigravity.app'),
              ];
              const found = appPaths.find((p) => existsSync(p));
              if (found) {
                execFile('/usr/bin/open', ['-a', found]);
                return {
                  opened: true,
                  message: '已打开 Antigravity，直接粘贴提示词发送即可自动配置',
                };
              }
            }
            if (process.platform === 'win32') {
              const localAppData = process.env.LOCALAPPDATA ?? '';
              const winPaths = [
                join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
                join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
              ];
              const found = winPaths.find((p) => localAppData && existsSync(p));
              if (found) {
                const errMsg = await shell.openPath(found);
                if (!errMsg) {
                  return {
                    opened: true,
                    message: '已打开 Antigravity，直接粘贴提示词发送即可自动配置',
                  };
                }
              }
            }
            return {
              opened: false,
              message:
                '未在本机找到 Antigravity 客户端，已保留复制好的配置提示词，可粘贴给 Codex 或安装后使用',
            };
          },
          openInstalledAgentApp: async (agentId) => {
            if (process.platform === 'darwin') {
              const homeApps = join(app.getPath('home'), 'Applications');
              const candidates: Record<InstallableAgentId, string[]> = {
                codex: [
                  '/Applications/Codex.app',
                  join(homeApps, 'Codex.app'),
                  '/Applications/ChatGPT.app',
                  join(homeApps, 'ChatGPT.app'),
                ],
                antigravity: ['/Applications/Antigravity.app', join(homeApps, 'Antigravity.app')],
                easywork: ['/Applications/EasyWork.app', join(homeApps, 'EasyWork.app')],
              };
              const found = candidates[agentId].find((p) => existsSync(p));
              if (found) {
                await new Promise<void>((resolveOpen, rejectOpen) => {
                  execFile('/usr/bin/open', ['-a', found], (err) => {
                    if (err) rejectOpen(err);
                    else resolveOpen();
                  });
                });
                return { opened: true };
              }
              return { opened: false, message: `未在本机找到已安装的 ${agentId} 应用` };
            }
            if (process.platform === 'win32') {
              const localAppData = process.env.LOCALAPPDATA ?? '';
              const candidates: Record<InstallableAgentId, string[]> = {
                codex: [
                  join(localAppData, 'Programs', 'Codex', 'Codex.exe'),
                  join(localAppData, 'Programs', 'ChatGPT', 'ChatGPT.exe'),
                ],
                antigravity: [
                  join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
                  join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
                ],
                easywork: [
                  join(localAppData, 'Programs', 'EasyWork', 'EasyWork.exe'),
                  join(localAppData, 'EasyWork', 'EasyWork.exe'),
                ],
              };
              const found = candidates[agentId].find((p) => localAppData && existsSync(p));
              if (found) {
                const errMsg = await shell.openPath(found);
                if (errMsg) return { opened: false, message: errMsg };
                return { opened: true };
              }
              if (agentId === 'codex' && localAppData) {
                const packagesDir = join(localAppData, 'Packages');
                if (existsSync(packagesDir)) {
                  try {
                    const codexFamily = readdirSync(packagesDir).find((entry) =>
                      /^OpenAI\.Codex_/i.test(entry),
                    );
                    if (codexFamily) {
                      execFile('explorer.exe', [`shell:AppsFolder\\${codexFamily}!App`]);
                      return { opened: true };
                    }
                  } catch {
                    /* Fall through if Packages cannot be enumerated. */
                  }
                }
              }
            }
            return { opened: false, message: `未在本机找到已安装的 ${agentId} 应用` };
          },
          openLocalNetworkSettings: async () => {
            if (process.platform === 'darwin') {
              try {
                await shell.openExternal(
                  'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork',
                );
                return {
                  opened: true,
                  message: '已打开 macOS「本地网络」权限设置，请开启开关后点击重新扫描',
                };
              } catch {
                try {
                  await shell.openExternal(
                    'x-apple.systempreferences:com.apple.preference.security',
                  );
                  return {
                    opened: true,
                    message: '已打开「隐私与安全性」，请进入「本地网络」开启权限',
                  };
                } catch {
                  /* Fall through to manual guidance. */
                }
              }
            }
            return {
              opened: false,
              message: '请手动打开「系统设置 → 隐私与安全性 → 本地网络」开启权限',
            };
          },
          onUpdateStateChanged: (updateState) => {
            rescueWindows?.update(updateState);
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
              mainWindow.webContents.send(IPC_CHANNELS.onUpdateStateChanged, updateState);
            }
            const updateReady = updateState.status === 'downloaded' && updateState.installReady;
            if (updateReady !== lastTrayUpdateReady) {
              lastTrayUpdateReady = updateReady;
              void updateTrayMenu(controller, updateState);
            }
          },
          onAgentInstallStateChanged: (installState) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send(IPC_CHANNELS.onAgentInstallStateChanged, installState);
            }
          },
          onFileTransferStateChanged: (snapshot) => {
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
              mainWindow.webContents.send(IPC_CHANNELS.onFileTransferStateChanged, snapshot);
            }
          },
          onStateChanged: () => {
            scheduleStateChangedBroadcast();
          },
        });
      } catch {
        let updater: RescueUpdaterLike;
        let openDirectory = async () => false;
        try {
          const standalone = createStandaloneRescueUpdater({
            currentVersion: app.getVersion(),
            requireSignedBundle: app.isPackaged,
            ...(appBundlePath ? { appBundlePath } : {}),
            requestAppQuit: rescueOptions.quitApp,
            onStateChanged: (state) => rescueWindows?.update(state),
          });
          updater = standalone;
          openDirectory = async () => {
            const dir = standalone.getUpdatesDir();
            mkdirSync(dir, { recursive: true });
            return !(await shell.openPath(dir));
          };
        } catch {
          // Even an inaccessible update store must leave manual download available.
          const unavailable = async (): Promise<never> => {
            throw new Error('Updater unavailable');
          };
          updater = {
            getState: unavailable,
            checkForUpdates: unavailable,
            downloadUpdate: unavailable,
            installDownloadedUpdate: unavailable,
          };
        }
        rescueWindows = new RescueWindows({
          ...rescueOptions,
          updater,
          openDirectory,
          confirmReady: () => {},
        });
        rescueWindows.fail('startup-error');
        return;
      }

      // Start early update check & verified background download IMMEDIATELY on startup (before
      // heavy Host reconciliation / LAN discovery / companion sync) so fixes surface as early as possible.
      if (!acceptanceCaptureDir && !prereleaseE2eConfig) {
        controller.startBackgroundUpdateChecks({ initialDelayMs: 0 });
        const onResume = () => controller.resumeBackgroundUpdateChecks();
        powerMonitor.on('resume', onResume);
        app.once('before-quit', () => {
          powerMonitor.removeListener('resume', onResume);
          controller.stopBackgroundUpdateChecks();
        });
      }

      rescueWindows = new RescueWindows({
        ...rescueOptions,
        confirmReady: () => controller.confirmAppReadyForReconciliation(),
        openDirectory: async () => (await controller.openUpdateDirectory()).opened,
        updater: {
          getState: () => controller.getUpdateState(),
          checkForUpdates: () => controller.checkForUpdates(),
          downloadUpdate: () => controller.downloadUpdate(),
          cancelDownload: () => controller.cancelUpdateDownload(),
          installDownloadedUpdate: () => controller.installDownloadedUpdate(),
        },
      });
      const vaultStateDir = join(
        prereleaseE2eConfig?.storeDir ??
          (allowTestOverrides ? process.env.HOST_DESKTOP_STORE_DIR : undefined) ??
          join(app.getPath('userData'), 'manager-state'),
        'vault',
      );
      const vaultConfigDir =
        prereleaseE2eConfig || acceptanceCaptureDir
          ? join(vaultStateDir, 'config')
          : allowTestOverrides && process.env.HOST_DESKTOP_UNIFIED_CONFIG_DIR
            ? process.env.HOST_DESKTOP_UNIFIED_CONFIG_DIR
            : resolveAgentHubConfigDir();
      let quickFill: QuickFillWindowController | null = null;
      const vaultService: VaultService = new VaultService({
        stateDir: vaultStateDir,
        configDir: vaultConfigDir,
        allowTestEnvOverrides: allowTestOverrides,
        getParentWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
        requestUnlockUi: () => {
          if (quickFill) {
            void quickFill.trigger().catch(() => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.show();
                mainWindow.focus();
                mainWindow.webContents.send(IPC_CHANNELS.onOpenToolFocus, 'password-vault');
              }
            });
          } else if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
            mainWindow.webContents.send(IPC_CHANNELS.onOpenToolFocus, 'password-vault');
          }
        },
        onStateChanged: (snapshot) => {
          if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isCrashed()) {
            mainWindow.webContents.send(IPC_CHANNELS.onVaultStateChanged, snapshot);
          }
          void updateTrayMenu(controller).catch(() => {});
        },
        onQuickFillShortcutChanged: (shortcut): boolean =>
          quickFill ? quickFill.registerShortcut(shortcut) : false,
        onContentProtectionChanged: (enabled) => {
          // Preserve capturePage() visibility during automated visual acceptance runs
          if (acceptanceCaptureDir || !mainWindow || mainWindow.isDestroyed()) return;
          mainWindow.setContentProtection(Boolean(enabled));
        },
      });
      quickFill = new QuickFillWindowController(vaultService, {
        onOpenMainWindow: () => focusToolInMainWindow('password-vault'),
      });
      activeVaultService = vaultService;
      activeQuickFillController = quickFill;
      quickFill.registerIpc();
      void vaultService.start().catch(() => {});
      if (!acceptanceCaptureDir && !prereleaseE2eConfig) {
        quickFill.registerShortcut(vaultService.getSnapshot().settings.quickFillShortcut);
      }
      app.once('before-quit', () => {
        quickFill.destroy();
        void vaultService.stop().catch(() => {});
      });

      try {
        registerSecureIpc(controller, rescueWindows.readiness, vaultService, quickFill);
        if (process.platform === 'win32') configureWindowsTitlebarMenu(controller);
        mainWindow = createMainWindow();
      } catch {
        rescueWindows.fail('startup-error');
        return;
      }
      mainWindow.webContents.once('did-finish-load', () => {
        if (acceptanceCaptureDir) {
          void runVisualAcceptanceCapture(mainWindow!, acceptanceCaptureDir);
        } else if (prereleaseE2eConfig) {
          void runPrereleasePackagedE2e(mainWindow!, controller, prereleaseE2eConfig);
        } else {
          // Auto-discover local & LAN Codex / Antigravity / EasyWork hosts on startup
          void controller.discoverHosts({ durationMs: 6_000 }).catch(() => {});
        }
      });
      rescueWindows.bind(mainWindow);

      if (!acceptanceCaptureDir && !prereleaseE2eConfig) {
        // Reconcile or auto-install local Host on normal launch (including after updater swaps).
        void controller
          .reconcileInstalledProgram()
          .then(() => {
            void updateTrayMenu(controller).catch(() => {});
          })
          .catch(() => {
            /* Reported in Overview & Local Service. */
          });
        if (process.platform !== 'win32') {
          const applicationMenu = Menu.getApplicationMenu() ?? new Menu();
          applicationMenu.append(
            new MenuItem({
              label: '更新',
              submenu: [
                {
                  label: '检查更新',
                  click: () => void controller.checkAndDownloadUpdate().catch(() => {}),
                },
              ],
            }),
          );
          Menu.setApplicationMenu(applicationMenu);
        }
        void controller.syncCompanionIfNeeded().catch(() => {
          /* Non-blocking startup sync; user can also trigger manually in LocalServicePage. */
        });
        tray = new Tray(createTrayIcon());
        tray.on('click', () => {
          showMainWindow();
        });
        void updateTrayMenu(controller).catch(() => {});
      }

      app.on('activate', () => {
        showMainWindow();
      });
    });
  }
}
