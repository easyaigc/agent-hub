import { contextBridge, ipcRenderer } from 'electron';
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
  getUserSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getUserSettings),
  updateUserSettings: (input) => ipcRenderer.invoke(IPC_CHANNELS.updateUserSettings, input),
  listAgentModelCatalogs: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.listAgentModelCatalogs, options),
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
