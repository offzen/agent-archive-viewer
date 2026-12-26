import { parentPort, workerData } from 'node:worker_threads';
import { createSourceRegistry } from './index.mjs';

const { id, options, indexed } = workerData;
const source = createSourceRegistry({ sources: { [id]: options } }, {
  // Select the same discovery cap without opening a second index.
  localIndex: indexed ? {} : null,
}).get(id);
if (!source) throw new Error('Catalog unavailable');
source.summaries?.reset(workerData.previous);
parentPort.postMessage({ catalog: source.exportCatalog(), summaries: source.summaries?.snapshot() });
