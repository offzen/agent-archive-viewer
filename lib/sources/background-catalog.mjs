import { Worker } from 'node:worker_threads';

// HTTP only. CLI and index builders retain their synchronous adapter contract.
export function attachBackgroundCatalog(adapter, config, indexed) {
  const { dir, dirs, root, maxFiles, autoDiscovered } = config;
  const options = { dir, dirs, root, maxFiles, autoDiscovered };
  const { id, catalogTtl, invalidateCache } = adapter;
  let snapshot = null;
  let flight = null;
  let retryAt = 0;
  let generation = 0;

  function refresh() {
    if (flight) return flight;
    if (Date.now() < retryAt) return Promise.reject(new Error('Catalog temporarily unavailable'));
    const epoch = generation;
    flight = new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./catalog-worker.mjs', import.meta.url), {
        workerData: { id, options, indexed, previous: adapter.summaries?.snapshot() },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Catalog worker stopped')));
    }).then(data => {
      if (epoch !== generation) throw new Error('Catalog invalidated');
      adapter.installCatalog(data.catalog);
      adapter.summaries?.reset(data.summaries);
      snapshot = { at: Date.now(), value: adapter.health() };
      return snapshot.value;
    }).catch(() => {
      if (epoch === generation) retryAt = Date.now() + 1000;
      throw new Error('Catalog refresh failed');
    }).finally(() => {
      if (epoch === generation) flight = null;
    });
    return flight;
  }

  adapter.freshCatalog = async () => {
    if (flight || !snapshot || Date.now() - snapshot.at >= catalogTtl) await refresh();
    return adapter.exportCatalog();
  };
  adapter.peekHealth = () => snapshot;
  adapter.refreshHealth = async ({ maxAgeMs = catalogTtl } = {}) => {
    if (snapshot && Date.now() - snapshot.at < maxAgeMs) return snapshot.value;
    return refresh();
  };
  adapter.invalidateCache = adapter.disposeHealth = () => {
    generation++;
    snapshot = flight = null;
    retryAt = 0;
    invalidateCache();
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
