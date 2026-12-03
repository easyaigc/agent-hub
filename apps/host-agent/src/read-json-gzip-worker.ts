import { gzipSync } from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';

if (!parentPort || !(workerData instanceof Uint8Array)) throw Error('Invalid gzip worker input');
parentPort.postMessage(gzipSync(workerData, { level: 1 }));
