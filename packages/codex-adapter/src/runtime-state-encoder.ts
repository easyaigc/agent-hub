import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';

// Only the immutable clone of the JSON-domain snapshot crosses this boundary.
// The worker never opens a file or publishes a ledger.
parentPort!.on('message', ({ id, value }) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = createHash('sha256').update(bytes).digest('hex');
  parentPort!.postMessage({ id, bytes, hash }, [bytes.buffer]);
});
