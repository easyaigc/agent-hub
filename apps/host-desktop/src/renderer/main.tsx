import { StrictMode, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { HostDesktopApi } from '../shared/ipc-contract.js';
import { App } from './App.js';
import { UpdateRescueBoundary } from './components/UpdateRescueBoundary.js';
import './styles.css';

declare global {
  interface Window {
    hostDesktop: HostDesktopApi;
  }
}

// This only reports a painted shell. App owns the independent post-bootstrap
// confirmation for the updater; a boundary unmount cancels this signal.
function PaintedApp() {
  useLayoutEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => window.hostDesktop.reportRendererSurface('app'));
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  return <App />;
}

const root = document.getElementById('root');
if (root) {
  createRoot(root, {
    onUncaughtError: () => window.hostDesktop?.reportRendererSurface('failed'),
  }).render(
    <StrictMode>
      <UpdateRescueBoundary>
        <PaintedApp />
      </UpdateRescueBoundary>
    </StrictMode>,
  );
} else {
  window.hostDesktop?.reportRendererSurface('failed');
}
