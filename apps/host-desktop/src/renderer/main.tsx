import { StrictMode } from 'react';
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

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <StrictMode>
      <UpdateRescueBoundary>
        <App />
      </UpdateRescueBoundary>
    </StrictMode>,
  );
}
