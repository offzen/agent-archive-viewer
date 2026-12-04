/**
 * Bounded reusable Worker Threads pool for offloading file-backed session search
 * (`getCatalog()`, `localIndex.syncSource()`, corrupt recovery, `searchSource()`,
 * and uncovered `directScanItems()`) off the HTTP server event loop.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

import { createLocalSearchIndex } from '../core/local-index.mjs';
import { createSourceRegistry } from './index.mjs';

const WORKER_FILE = fileURLToPath(import.meta.url);
const MAX_QUEUE = 64;
const DEFAULT_JOB_TIMEOUT_MS = 30_000;

if (!isMainThread && parentPort) {
  let cachedSig = '';
  let cachedLocalIndex = null;
  let cachedRegistry = null;

  function ensureRegistry(config, configSig) {
    if (cachedRegistry && cachedSig === configSig) {
      return cachedRegistry;
    }
    if (cachedLocalIndex) {
      try { cachedLocalIndex.close(); } catch {}
      cachedLocalIndex = null;
    }
    cachedLocalIndex = config?.indexDbPath
      ? createLocalSearchIndex({ dbPath: config.indexDbPath, config, protectedPaths: config.protectedPaths })
      : null;
    // The index needs the database sources for protection; search workers only serve file sources.
    const { t3, dsh, ...fileSources } = config?.sources || {};
    cachedRegistry = createSourceRegistry({ ...config, sources: fileSources }, { localIndex: cachedLocalIndex });
    cachedSig = configSig;
    return cachedRegistry;
  }

  parentPort.on('message', msg => {
    const { reqId, config, configSig, sourceId, queryArgs } = msg || {};
    try {
      const registry = ensureRegistry(config, String(configSig || ''));
      const adapter = registry.get(sourceId);
      if (!adapter || typeof adapter.searchSessions !== 'function') {
        parentPort.postMessage({
          reqId,
          ok: false,
          error: `Unknown or unavailable source: ${sourceId}`,
          statusCode: 404,
        });
        return;
      }
      const result = adapter.searchSessions(queryArgs || {});
      parentPort.postMessage({ reqId, ok: true, result });
    } catch (err) {
      parentPort.postMessage({
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        statusCode: typeof err?.statusCode === 'number' ? err.statusCode : 500,
      });
    }
  });
}

function buildWorkerConfig(rawConfig) {
  const cfg = rawConfig || {};
  const src = cfg.sources || {};
  return {
    indexDbPath: cfg.indexDbPath || '',
    protectedPaths: Array.isArray(cfg.protectedPaths) ? cfg.protectedPaths : [],
    disableAutoDiscovery: true,
    onlySources: Array.isArray(cfg.onlySources) ? cfg.onlySources : [],
    sources: {
      ...(src.t3 ? { t3: src.t3 } : {}),
      ...(src.dsh ? { dsh: src.dsh } : {}),
      ...(src.markdown ? { markdown: src.markdown } : {}),
      ...(src.claude ? { claude: src.claude } : {}),
      ...(src.codex ? { codex: src.codex } : {}),
      ...(src.gemini ? { gemini: src.gemini } : {}),
      ...(src.aider ? { aider: src.aider } : {}),
      ...(src.opencode ? { opencode: src.opencode } : {}),
    },
  };
}

function searchError(message, code, statusCode) {
  return Object.assign(new Error(message), { code, statusCode });
}

/**
 * Creates a reusable worker pool with bounded waiting jobs and an enqueue-to-reply deadline.
 * @param {{ getConfig: () => Record<string, unknown>, maxWorkers?: number, jobTimeoutMs?: number }} opts
 */
export function createFileSearchWorkerPool({ getConfig, maxWorkers = 2, jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS } = {}) {
  const cap = Math.max(1, Math.min(4, Number(maxWorkers) || 2));
  const workers = [];
  const queue = [];
  let nextReqId = 1;
  let generation = 1;
  let closed = false;
  let shutdownPromise;

  function releaseWorker(entry) {
    workers.splice(workers.indexOf(entry), 1);
    pump();
  }

  function stopWorker(entry, err) {
    if (entry.stopping) return entry.stopping;
    entry.pending?.reject(err);
    entry.pending = null;
    // Keep the slot unavailable until termination settles, even if more jobs arrive.
    entry.stopping = Promise.allSettled([(async () => entry.worker.terminate())()])
      .then(() => releaseWorker(entry));
    return entry.stopping;
  }

  function spawnWorkerEntry() {
    const worker = new Worker(path.resolve(WORKER_FILE));
    const entry = { worker, pending: null, stopping: null };

    worker.on('message', msg => {
      const pending = entry.pending;
      if (!pending || msg?.reqId !== pending.reqId) return;
      entry.pending = null;
      worker.unref();
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const err = new Error(msg.error || 'Worker search failed');
        if (typeof msg.statusCode === 'number') err.statusCode = msg.statusCode;
        pending.reject(err);
      }
      pump();
    });

    worker.on('error', err => stopWorker(entry, err));
    worker.on('messageerror', err => stopWorker(entry, err));
    worker.on('exit', code => {
      if (entry.stopping) return;
      entry.pending?.reject(new Error(`File search worker exited unexpectedly (${code})`));
      entry.pending = null;
      releaseWorker(entry);
    });

    worker.unref();
    workers.push(entry);
    return entry;
  }

  function pump() {
    while (!closed && queue.length > 0) {
      let entry = workers.find(w => !w.pending && !w.stopping);
      if (!entry && workers.length >= cap) return;
      const job = queue.shift();
      try {
        entry ??= spawnWorkerEntry();
        entry.pending = job;
        const workerCfg = buildWorkerConfig(typeof getConfig === 'function' ? getConfig() : {});
        const configSig = `${generation}:${JSON.stringify(workerCfg)}`;
        entry.worker.ref();
        entry.worker.postMessage({
          reqId: job.reqId,
          config: workerCfg,
          configSig,
          sourceId: job.sourceId,
          queryArgs: job.queryArgs,
        });
      } catch (err) {
        if (entry?.pending === job) {
          entry.pending = null;
          entry.worker.unref();
        }
        job.reject(err);
      }
    }
  }

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    closed = true;
    const err = new Error('File search worker pool closed');
    for (const job of queue.splice(0)) job.reject(err);
    shutdownPromise = Promise.allSettled(workers.map(entry => stopWorker(entry, err))).then(() => {});
    return shutdownPromise;
  }

  return {
    search(sourceId, queryArgs = {}, { signal } = {}) {
      if (closed) return Promise.reject(new Error('File search worker pool is closed'));
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (queue.length >= MAX_QUEUE) {
        return Promise.reject(searchError('File search worker queue is full', 'FILE_SEARCH_OVERLOADED', 503));
      }
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const job = {
          reqId: nextReqId++,
          sourceId,
          queryArgs,
          resolve(result) { cleanup(); resolve(result); },
          reject(err) { cleanup(); reject(err); },
        };
        const cancel = err => {
          const idx = queue.indexOf(job);
          if (idx >= 0) {
            queue.splice(idx, 1);
            job.reject(err);
          } else {
            const entry = workers.find(w => w.pending === job);
            if (entry) stopWorker(entry, err);
          }
        };
        const onAbort = () => cancel(signal.reason);
        const timer = setTimeout(() => {
          cancel(searchError('File search job timed out', 'FILE_SEARCH_TIMEOUT', 504));
        }, jobTimeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(job);
        pump();
      });
    },
    invalidate() {
      generation++;
    },
    close: shutdown,
    shutdown,
  };
}
