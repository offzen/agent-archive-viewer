import { Worker } from 'node:worker_threads';

const SCAN_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

function unavailable(code, cause) {
  return Object.assign(new Error('Catalog temporarily unavailable', { cause }), { code, statusCode: 503 });
}

// HTTP only. CLI and index builders retain their synchronous adapter contract.
export function attachBackgroundCatalog(adapter, config, indexed) {
  const { dir, dirs, root, maxFiles, ttlMs, catalogTtlMs, zstdBin, maxBufferBytes } = config;
  // Recall hooks and service controls belong to the parent only.
  const options = { dir, dirs, root, maxFiles, ttlMs, catalogTtlMs, zstdBin, maxBufferBytes };
  const { id, catalogTtl, invalidateCache } = adapter;
  let snapshot = null;
  let flight = null;
  let retryAt = 0;
  let generation = 0;
  let disposed = false;
  let backoff = 1000;
  let cancel = null;
  let failure = null;
  const stopping = new Set();

  function scan(resolve, reject) {
    const worker = new Worker(new URL('./catalog-worker.mjs', import.meta.url), {
      workerData: { id, options, indexed, previous: adapter.summaries?.snapshot() },
    });
    const timer = setTimeout(() => stop('CATALOG_TIMEOUT'), SCAN_TIMEOUT_MS);
    function stop(code) {
      cancel = null;
      clearTimeout(timer);
      reject(unavailable(code));
      const done = worker.terminate();
      stopping.add(done);
      done.then(() => stopping.delete(done), () => worker.unref());
    }
    cancel = () => stop('CATALOG_INVALIDATED');
    worker.once('message', data => {
      clearTimeout(timer);
      resolve(data);
    });
    worker.once('error', err => reject(unavailable('CATALOG_FAILED', err)));
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(unavailable('CATALOG_EXIT'));
    });
  }

  function refresh() {
    if (disposed) return Promise.reject(unavailable('CATALOG_DISPOSED'));
    if (flight) return flight;
    if (Date.now() < retryAt) return Promise.reject(unavailable('CATALOG_BACKOFF'));
    const epoch = generation;
    flight = new Promise(scan).then(data => {
      if (epoch !== generation) throw unavailable('CATALOG_INVALIDATED');
      adapter.installCatalog(data.catalog);
      adapter.summaries?.reset(data.summaries);
      snapshot = { at: Date.now(), value: adapter.health() };
      failure = null;
      backoff = 1000;
      return snapshot.value;
    }).catch(err => {
      if (epoch !== generation) throw unavailable('CATALOG_INVALIDATED');
      retryAt = Date.now() + backoff;
      backoff = Math.min(MAX_BACKOFF_MS, backoff * 2);
      const error = err.statusCode === 503 ? err : unavailable('CATALOG_FAILED', err);
      failure = error.code;
      throw error;
    }).finally(() => {
      if (epoch === generation) flight = cancel = null;
    });
    return flight;
  }

  adapter.freshCatalog = async () => {
    if (flight || failure || !snapshot || Date.now() - snapshot.at >= catalogTtl) await refresh();
    return adapter.exportCatalog();
  };
  adapter.peekHealth = () => snapshot;
  adapter.catalogFailure = () => failure;
  adapter.refreshHealth = async ({ maxAgeMs = catalogTtl } = {}) => {
    if (!failure && snapshot && Date.now() - snapshot.at < maxAgeMs) return snapshot.value;
    return refresh();
  };
  adapter.invalidateCache = () => {
    generation++;
    cancel?.();
    snapshot = flight = cancel = failure = null;
    backoff = 1000;
    retryAt = 0;
    invalidateCache();
  };
  adapter.disposeHealth = () => {
    disposed = true;
    adapter.invalidateCache();
    return Promise.all(stopping);
  };
  for (const method of ['listGroups', 'listSessions', 'searchSessions', 'getSessionDetail']) {
    const read = adapter[method].bind(adapter);
    adapter[method] = async (...args) => {
      const stale = snapshot && Date.now() - snapshot.at >= catalogTtl;
      if (!snapshot || (method === 'searchSessions' && (stale || flight))) {
        await refresh();
      } else if (method === 'getSessionDetail') {
        const detail = read(...args);
        if (!detail) await refresh();
        else {
          if (stale) refresh().catch(() => {});
          return detail;
        }
      } else if (stale) refresh().catch(() => {});
      return read(...args);
    };
  }
}
