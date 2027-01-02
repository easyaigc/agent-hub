import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { IPC_CHANNELS, type HostDesktopApi } from '../shared/ipc-contract.js';

let failedDocument = false;
const api: HostDesktopApi = {
  platform: process.platform,
  openWindowsTitlebarMenu: (menu, x, y) =>
    ipcRenderer.invoke(IPC_CHANNELS.openWindowsTitlebarMenu, menu, x, y),
  inspectInstallation: () => ipcRenderer.invoke(IPC_CHANNELS.inspectInstallation),
  planInstall: () => ipcRenderer.invoke(IPC_CHANNELS.planInstall),
  applyInstall: (options) => ipcRenderer.invoke(IPC_CHANNELS.applyInstall, options),
  uninstallHost: (options) => ipcRenderer.invoke(IPC_CHANNELS.uninstallHost, options),
  setListening: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setListening, enabled),
  setLoginAutostart: (enabled) => ipcRenderer.invoke(IPC_CHANNELS.setLoginAutostart, enabled),
  getOperation: (operationId) => ipcRenderer.invoke(IPC_CHANNELS.getOperation, operationId),
  discoverHosts: (options) => ipcRenderer.invoke(IPC_CHANNELS.discoverHosts, options),
  stopDiscovery: () => ipcRenderer.invoke(IPC_CHANNELS.stopDiscovery),
  probeManualHost: (httpsUrl) => ipcRenderer.invoke(IPC_CHANNELS.probeManualHost, httpsUrl),
  getPeersSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.getPeersSnapshot),
  pairHost: (input) => ipcRenderer.invoke(IPC_CHANNELS.pairHost, input),
  recoverPendingClaim: (input) => ipcRenderer.invoke(IPC_CHANNELS.recoverPendingClaim, input),
  verifyPeer: (peerId) => ipcRenderer.invoke(IPC_CHANNELS.verifyPeer, peerId),
  closePeerConnection: (peerId) => ipcRenderer.invoke(IPC_CHANNELS.closePeerConnection, peerId),
  forgetPeer: (peerId) => ipcRenderer.invoke(IPC_CHANNELS.forgetPeer, peerId),
  setPeerAlias: (peerId, alias) => ipcRenderer.invoke(IPC_CHANNELS.setPeerAlias, peerId, alias),
  listInboundBindings: () => ipcRenderer.invoke(IPC_CHANNELS.listInboundBindings),
  revokeInboundBinding: (input) => ipcRenderer.invoke(IPC_CHANNELS.revokeInboundBinding, input),
  getInboundRevokeReceipt: (clientOperationId) =>
    ipcRenderer.invoke(IPC_CHANNELS.getInboundRevokeReceipt, clientOperationId),
  setInboundBindingAlias: (publicKeySha256, alias) =>
    ipcRenderer.invoke(IPC_CHANNELS.setInboundBindingAlias, publicKeySha256, alias),
  updateInboundBindingExpiry: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateInboundBindingExpiry, input),
  listAccessGrants: () => ipcRenderer.invoke(IPC_CHANNELS.listAccessGrants),
  copyAccessGrant: (grantId) => ipcRenderer.invoke(IPC_CHANNELS.copyAccessGrant, grantId),
  retryHostSync: () => ipcRenderer.invoke(IPC_CHANNELS.retryHostSync),
  createAccessGrant: (input) => ipcRenderer.invoke(IPC_CHANNELS.createAccessGrant, input),
  updateAccessGrantExpiry: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateAccessGrantExpiry, input),
  revokeAccessGrant: (grantId) => ipcRenderer.invoke(IPC_CHANNELS.revokeAccessGrant, grantId),
  pruneAccessGrants: () => ipcRenderer.invoke(IPC_CHANNELS.pruneAccessGrants),
  copyTextToClipboard: (text) => ipcRenderer.invoke(IPC_CHANNELS.copyTextToClipboard, text),
  getDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.getDiagnostics),
  exportDiagnostics: () => ipcRenderer.invoke(IPC_CHANNELS.exportDiagnostics),
  getDownloadsSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.getDownloadsSnapshot),
  openTrustedReleaseUrl: (url) => ipcRenderer.invoke(IPC_CHANNELS.openTrustedReleaseUrl, url),
  getUpdateState: () => ipcRenderer.invoke(IPC_CHANNELS.getUpdateState),
  checkForUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.checkForUpdates),
  downloadUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.downloadUpdate),
  cancelUpdateDownload: () => ipcRenderer.invoke(IPC_CHANNELS.cancelUpdateDownload),
  installDownloadedUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.installDownloadedUpdate),
  recoverPendingUpdate: (options) => ipcRenderer.invoke(IPC_CHANNELS.recoverPendingUpdate, options),
  openUpdateDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.openUpdateDirectory),
  getUpdateRecoveryPrompt: (context) =>
    ipcRenderer.invoke(IPC_CHANNELS.getUpdateRecoveryPrompt, context),
  // Give React a paint cycle to commit refreshAll() results or its error boundary.
  confirmRendererReady: async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    return failedDocument
      ? { confirmed: false }
      : ipcRenderer.invoke(IPC_CHANNELS.confirmRendererReady);
  },
  reportRendererSurface: (surface) => {
    if (surface !== 'app') failedDocument = true;
    ipcRenderer.send(IPC_CHANNELS.rendererSurface, surface);
  },
  rescueAction: (action) => ipcRenderer.send(IPC_CHANNELS.rescueAction, action),
  onRescueView: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, view: Parameters<typeof listener>[0]) =>
      listener(view);
    ipcRenderer.on(IPC_CHANNELS.rescueView, receive);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.rescueView, receive);
    };
  },
  onUpdateStateChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) =>
      listener(state);
    ipcRenderer.on(IPC_CHANNELS.onUpdateStateChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onUpdateStateChanged, handler);
    };
  },
  onOpenDownloadsFocus: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.onOpenDownloadsFocus, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onOpenDownloadsFocus, handler);
    };
  },
  openEasyWorkEntry: () => ipcRenderer.invoke(IPC_CHANNELS.openEasyWorkEntry),
  openAntigravityApp: () => ipcRenderer.invoke(IPC_CHANNELS.openAntigravityApp),
  openLocalNetworkSettings: () => ipcRenderer.invoke(IPC_CHANNELS.openLocalNetworkSettings),
  getAntigravityGuide: () => ipcRenderer.invoke(IPC_CHANNELS.getAntigravityGuide),
  getAgentSetupGuide: (agentId) => ipcRenderer.invoke(IPC_CHANNELS.getAgentSetupGuide, agentId),
  getPeerAntigravityStatus: (hostIdOrPeerId) =>
    ipcRenderer.invoke(IPC_CHANNELS.getPeerAntigravityStatus, hostIdOrPeerId),
  listPeerAntigravityConversations: (hostIdOrPeerId, limit) =>
    ipcRenderer.invoke(IPC_CHANNELS.listPeerAntigravityConversations, hostIdOrPeerId, limit),
  sendPeerAntigravityMessage: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.sendPeerAntigravityMessage, input),
  resolveAgentInstaller: (agentId) =>
    ipcRenderer.invoke(IPC_CHANNELS.resolveAgentInstaller, agentId),
  getAgentInstallStates: () => ipcRenderer.invoke(IPC_CHANNELS.getAgentInstallStates),
  startAgentInstall: (agentId) => ipcRenderer.invoke(IPC_CHANNELS.startAgentInstall, agentId),
  cancelAgentInstall: (agentId) => ipcRenderer.invoke(IPC_CHANNELS.cancelAgentInstall, agentId),
  openAgentInstallerFile: (agentId) =>
    ipcRenderer.invoke(IPC_CHANNELS.openAgentInstallerFile, agentId),
  openAgentOfficialPage: (agentId) =>
    ipcRenderer.invoke(IPC_CHANNELS.openAgentOfficialPage, agentId),
  openInstalledAgentApp: (agentId) =>
    ipcRenderer.invoke(IPC_CHANNELS.openInstalledAgentApp, agentId),
  getCompanionStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getCompanionStatus),
  installCompanion: () => ipcRenderer.invoke(IPC_CHANNELS.installCompanion),
  getNetworkModeSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.getNetworkModeSnapshot),
  updateNetworkMode: (input) => ipcRenderer.invoke(IPC_CHANNELS.updateNetworkMode, input),
  generateRelayRoomSecret: () => ipcRenderer.invoke(IPC_CHANNELS.generateRelayRoomSecret),
  exportRelayInviteUri: () => ipcRenderer.invoke(IPC_CHANNELS.exportRelayInviteUri),
  parseRelayInviteUri: (inviteUri) =>
    ipcRenderer.invoke(IPC_CHANNELS.parseRelayInviteUri, inviteUri),
  testRelayConnection: (input) => ipcRenderer.invoke(IPC_CHANNELS.testRelayConnection, input),
  listScheduledTasks: (options) => ipcRenderer.invoke(IPC_CHANNELS.listScheduledTasks, options),
  getScheduledTaskCalendar: (query) =>
    ipcRenderer.invoke(IPC_CHANNELS.getScheduledTaskCalendar, query),
  createScheduledTask: (req) => ipcRenderer.invoke(IPC_CHANNELS.createScheduledTask, req),
  updateScheduledTask: (req) => ipcRenderer.invoke(IPC_CHANNELS.updateScheduledTask, req),
  deleteScheduledTask: (req) => ipcRenderer.invoke(IPC_CHANNELS.deleteScheduledTask, req),
  setScheduledTaskEnabled: (req) => ipcRenderer.invoke(IPC_CHANNELS.setScheduledTaskEnabled, req),
  runScheduledTask: (req) => ipcRenderer.invoke(IPC_CHANNELS.runScheduledTask, req),
  listScheduledTaskRuns: (req) => ipcRenderer.invoke(IPC_CHANNELS.listScheduledTaskRuns, req),
  reportScheduledTaskRun: (req) => ipcRenderer.invoke(IPC_CHANNELS.reportScheduledTaskRun, req),
  listEventSubscriptions: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.listEventSubscriptions, options),
  createEventSubscription: (req) => ipcRenderer.invoke(IPC_CHANNELS.createEventSubscription, req),
  updateEventSubscription: (req) => ipcRenderer.invoke(IPC_CHANNELS.updateEventSubscription, req),
  deleteEventSubscription: (req) => ipcRenderer.invoke(IPC_CHANNELS.deleteEventSubscription, req),
  setEventSubscriptionEnabled: (req) =>
    ipcRenderer.invoke(IPC_CHANNELS.setEventSubscriptionEnabled, req),
  listEventDeliveries: (req) => ipcRenderer.invoke(IPC_CHANNELS.listEventDeliveries, req),
  testEventSubscription: (req) => ipcRenderer.invoke(IPC_CHANNELS.testEventSubscription, req),
  getAttentionSnapshot: (req) => ipcRenderer.invoke(IPC_CHANNELS.getAttentionSnapshot, req),
  listEventRoutingTargets: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.listEventRoutingTargets, options),
  listEventTargetConversations: (req) =>
    ipcRenderer.invoke(IPC_CHANNELS.listEventTargetConversations, req),
  getUserSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getUserSettings),
  updateUserSettings: (input) => ipcRenderer.invoke(IPC_CHANNELS.updateUserSettings, input),
  listAgentModelCatalogs: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.listAgentModelCatalogs, options),
  getToolboxState: () => ipcRenderer.invoke(IPC_CHANNELS.getToolboxState),
  recordToolUsage: (toolId) => ipcRenderer.invoke(IPC_CHANNELS.recordToolUsage, toolId),
  toggleToolPin: (toolId) => ipcRenderer.invoke(IPC_CHANNELS.toggleToolPin, toolId),
  getFileTransferSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.getFileTransferSnapshot),
  pickLocalFilesForTransfer: () => ipcRenderer.invoke(IPC_CHANNELS.pickLocalFilesForTransfer),
  enqueueFileTransfers: (input) => ipcRenderer.invoke(IPC_CHANNELS.enqueueFileTransfers, input),
  enqueueClipboardFileTransfers: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.enqueueClipboardFileTransfers, input),
  resumeFileTransfer: (input) => ipcRenderer.invoke(IPC_CHANNELS.resumeFileTransfer, input),
  cancelFileTransfer: (input) => ipcRenderer.invoke(IPC_CHANNELS.cancelFileTransfer, input),
  dismissFileTransferRecord: (operationId) =>
    ipcRenderer.invoke(IPC_CHANNELS.dismissFileTransferRecord, operationId),
  getFileTransferSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getFileTransferSettings),
  pickFileTransferDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.pickFileTransferDirectory),
  updateFileTransferSettings: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateFileTransferSettings, input),
  openLocalTransferPath: (input) => ipcRenderer.invoke(IPC_CHANNELS.openLocalTransferPath, input),
  getPathForDroppedFile: (file) => webUtils.getPathForFile(file),
  onFileTransferStateChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) =>
      listener(snapshot);
    ipcRenderer.on(IPC_CHANNELS.onFileTransferStateChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onFileTransferStateChanged, handler);
    };
  },
  onOpenToolFocus: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, toolId: Parameters<typeof listener>[0]) =>
      listener(toolId);
    ipcRenderer.on(IPC_CHANNELS.onOpenToolFocus, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onOpenToolFocus, handler);
    };
  },
  vaultGetSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.vaultGetSnapshot),
  vaultInitialize: (masterPassword) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultInitialize, masterPassword),
  vaultUnlock: (masterPassword) => ipcRenderer.invoke(IPC_CHANNELS.vaultUnlock, masterPassword),
  vaultUnlockSessionBiometric: () => ipcRenderer.invoke(IPC_CHANNELS.vaultUnlockSessionBiometric),
  vaultLock: (clearSessionBiometric) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultLock, clearSessionBiometric),
  vaultChangeMasterPassword: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultChangeMasterPassword, input),
  vaultUpsertItem: (input) => ipcRenderer.invoke(IPC_CHANNELS.vaultUpsertItem, input),
  vaultDeleteItem: (itemId) => ipcRenderer.invoke(IPC_CHANNELS.vaultDeleteItem, itemId),
  vaultRestoreItem: (itemId) => ipcRenderer.invoke(IPC_CHANNELS.vaultRestoreItem, itemId),
  vaultPurgeItem: (itemId) => ipcRenderer.invoke(IPC_CHANNELS.vaultPurgeItem, itemId),
  vaultToggleFavorite: (itemId) => ipcRenderer.invoke(IPC_CHANNELS.vaultToggleFavorite, itemId),
  vaultSetItemAgentAccess: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultSetItemAgentAccess, input),
  vaultClearCliApprovals: () => ipcRenderer.invoke(IPC_CHANNELS.vaultClearCliApprovals),
  vaultRevealSecret: (itemId) => ipcRenderer.invoke(IPC_CHANNELS.vaultRevealSecret, itemId),
  vaultGetTotp: (itemId) => ipcRenderer.invoke(IPC_CHANNELS.vaultGetTotp, itemId),
  vaultCopyField: (input) => ipcRenderer.invoke(IPC_CHANNELS.vaultCopyField, input),
  vaultClearClipboardNow: () => ipcRenderer.invoke(IPC_CHANNELS.vaultClearClipboardNow),
  vaultGeneratePassword: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultGeneratePassword, options),
  vaultGeneratePassphrase: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultGeneratePassphrase, options),
  vaultEstimateStrength: (password) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultEstimateStrength, password),
  vaultUpdateSettings: (partial) => ipcRenderer.invoke(IPC_CHANNELS.vaultUpdateSettings, partial),
  vaultImportFromFile: (format) => ipcRenderer.invoke(IPC_CHANNELS.vaultImportFromFile, format),
  vaultExportEncryptedBackup: () => ipcRenderer.invoke(IPC_CHANNELS.vaultExportEncryptedBackup),
  vaultRestoreEncryptedBackup: (backupMasterPassword) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultRestoreEncryptedBackup, backupMasterPassword),
  vaultGetAutofillStatus: () => ipcRenderer.invoke(IPC_CHANNELS.vaultGetAutofillStatus),
  vaultOpenAccessibilitySettings: () =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultOpenAccessibilitySettings),
  vaultRegisterNativeMessaging: (customExtensionIds) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultRegisterNativeMessaging, customExtensionIds),
  vaultUnregisterNativeMessaging: () =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultUnregisterNativeMessaging),
  vaultCreatePairingCode: () => ipcRenderer.invoke(IPC_CHANNELS.vaultCreatePairingCode),
  vaultRevokeBrowserClient: (clientId) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultRevokeBrowserClient, clientId),
  vaultTriggerQuickFill: () => ipcRenderer.invoke(IPC_CHANNELS.vaultTriggerQuickFill),
  vaultListInstalledApps: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.vaultListInstalledApps, options),
  vaultPickLocalApp: () => ipcRenderer.invoke(IPC_CHANNELS.vaultPickLocalApp),
  onVaultStateChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) =>
      listener(snapshot);
    ipcRenderer.on(IPC_CHANNELS.onVaultStateChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onVaultStateChanged, handler);
    };
  },
  onOpenVaultGenerator: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.onOpenVaultGenerator, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onOpenVaultGenerator, handler);
    };
  },
  onAgentInstallStateChanged: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) =>
      listener(state);
    ipcRenderer.on(IPC_CHANNELS.onAgentInstallStateChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onAgentInstallStateChanged, handler);
    };
  },
  onStateChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(IPC_CHANNELS.onStateChanged, handler);
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.onStateChanged, handler);
    };
  },
};

contextBridge.exposeInMainWorld('hostDesktop', api);
