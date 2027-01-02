import { contextBridge, ipcRenderer } from 'electron';
import { QUICK_FILL_IPC_CHANNELS, type QuickFillApi } from '../shared/ipc-contract.js';

const quickFillApi: QuickFillApi = {
  getContext: () => ipcRenderer.invoke(QUICK_FILL_IPC_CHANNELS.getContext),
  unlockWithPassword: (masterPassword) =>
    ipcRenderer.invoke(QUICK_FILL_IPC_CHANNELS.unlockWithPassword, masterPassword),
  unlockWithBiometric: () => ipcRenderer.invoke(QUICK_FILL_IPC_CHANNELS.unlockWithBiometric),
  execute: (input) => ipcRenderer.invoke(QUICK_FILL_IPC_CHANNELS.execute, input),
  dismiss: () => ipcRenderer.invoke(QUICK_FILL_IPC_CHANNELS.dismiss),
  openMainWindow: () => ipcRenderer.invoke(QUICK_FILL_IPC_CHANNELS.openMainWindow),
  onContextUpdated: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, ctx: Parameters<typeof listener>[0]) =>
      listener(ctx);
    ipcRenderer.on(QUICK_FILL_IPC_CHANNELS.onContextUpdated, handler);
    return () => {
      ipcRenderer.removeListener(QUICK_FILL_IPC_CHANNELS.onContextUpdated, handler);
    };
  },
};

contextBridge.exposeInMainWorld('hostDesktopQuickFill', quickFillApi);
