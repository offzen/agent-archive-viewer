import { workerData, parentPort } from 'node:worker_threads';
import { acquireIndexMaintenanceLock, admitIndexPath } from '../../lib/core/local-index.mjs';
const a = admitIndexPath(workerData?.db || process.argv[2], { purpose: 'maintenance', config: {} });
if (!a.ok) throw new Error('admission failed');
if (!workerData) {
  acquireIndexMaintenanceLock(a); // Simulate exit without application cleanup.
  process.exit(0);
}
parentPort.postMessage('ready');
parentPort.once('message', () => {
  let owner;
  try { owner = acquireIndexMaintenanceLock(a); } catch { parentPort.postMessage('lost'); return; }
  parentPort.postMessage('won');
  parentPort.once('message', () => { owner.release(); parentPort.postMessage('done'); });
});
