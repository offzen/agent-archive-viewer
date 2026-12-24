import { workerData } from 'node:worker_threads';
import { observe } from './s2-observe.mjs';
import { mock } from 'node:test';
const { createLocalSearchIndex } = await import('../../lib/core/local-index.mjs');
const dbPath = workerData?.db || process.argv[2];
const events = observe({ mock, after() {} }, dbPath);
const index = createLocalSearchIndex({ dbPath });
const available = index.isAvailable();
index.close();
const result = [Number(available), events.filter(e => e.op === 'lease').length,
  events.filter(e => ['probe', 'use', 'init', 'other'].includes(e.op)).length];
if (workerData) {
  const view = new Int32Array(workerData.buffer);
  view.set(result, 1);
  Atomics.store(view, 0, 1);
  Atomics.notify(view, 0);
} else console.log(JSON.stringify(result));
