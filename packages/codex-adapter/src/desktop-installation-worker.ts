import { parentPort, workerData } from 'node:worker_threads';
import { closeWindowsPrivateStateBackend, loadWindowsDesktop } from './desktop-platform.js';

// The only operation is read-only installation verification. Keep the same
// process gate, owner checks, CLI trust checks and native lease teardown.
if (!parentPort || process.platform !== 'win32') throw new Error('Windows worker required');
try {
  const desktop = loadWindowsDesktop(...(workerData.args as Parameters<typeof loadWindowsDesktop>));
  parentPort.postMessage({ desktop });
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  parentPort.postMessage({ code });
} finally {
  closeWindowsPrivateStateBackend();
}
