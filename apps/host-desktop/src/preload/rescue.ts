import { ipcRenderer } from 'electron';
import { IPC_CHANNELS, type RescueView } from '../shared/ipc-contract.js';
import { mountRescueView } from '../shared/rescue-view.js';

declare const RESCUE_CSS: string;
declare const RESCUE_ICON: string;

// No API is exposed to the page. The isolated world owns all DOM and IPC.
window.addEventListener(
  'DOMContentLoaded',
  () => {
    const css = document.createElement('style');
    css.textContent = RESCUE_CSS;
    document.head.append(css);
    const draw = mountRescueView(document.body, RESCUE_ICON, (action) =>
      ipcRenderer.send(IPC_CHANNELS.rescueAction, action),
    );
    ipcRenderer.on(IPC_CHANNELS.rescueView, (_event, view: RescueView) => {
      try {
        draw(view);
      } catch {
        ipcRenderer.send(IPC_CHANNELS.rendererSurface, 'failed');
      }
    });
    requestAnimationFrame(() =>
      requestAnimationFrame(() => ipcRenderer.send(IPC_CHANNELS.rendererSurface, 'rescue')),
    );
  },
  { once: true },
);
