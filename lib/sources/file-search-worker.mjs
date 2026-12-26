/**
 * Bounded reusable Worker Threads pool for offloading file-backed session search
 * (`getCatalog()`, `localIndex.syncSource()`, corrupt recovery, `searchSource()`,
 * and uncovered `directScanItems()`) off the HTTP server event loop.
 *
 * User regular expressions for every base source that supports them (file sources and
 * the read-only T3 adapter) also run here, never on the HTTP thread. Regex jobs use a
 * registry without the derived index and may hold at most `cap - 1` workers, so an
 * ordinary search keeps a free worker while slow regex jobs run.
 */

import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Worker, MessageChannel, receiveMessageOnPort, isMainThread, parentPort, workerData } from 'node:worker_threads';

import { createLocalSearchIndex, createIndexWorkerLeaseTracker } from '../core/local-index.mjs';
import { assertRegexFastOnProbes, compileUserRegex } from '../core/query-utils.mjs';
import { createSourceRegistry } from './index.mjs';

const WORKER_FILE = fileURLToPath(import.meta.url);
const MAX_QUEUE = 64;
// Reserve ordinary search queue slots so flooded slow regex jobs cannot starve plain searches with 503.
const MAX_REGEX_QUEUE = 16;
const DEFAULT_JOB_TIMEOUT_MS = 30_000;
const DEFAULT_REGEX_TIMEOUT_MS = 5_000;
const DEFAULT_HARD_TIMEOUT_MS = 120_000;
// After an inline index job is cancelled, its worker may finish the current batch for this long;
// then it is terminated so the slot is reclaimed (A3b.1).
const DEFAULT_CANCEL_GRACE_MS = 5_000;

if (!isMainThread && parentPort) {
  const workerLeaseIdentity = workerData?.workerLeaseIdentity;
  let cachedSig = '';
  let cachedLocalIndex = null;
  let cachedRegistry = null;
  let cachedRegexSig = '';
  let cachedRegexRegistry = null;
  // Diagnostics returned with every reply (AUD-034-04 reload slice).
  const diag = { jobs: 0, registryBuilds: 0, indexReuses: 0, indexCreates: 0 };
  let retiredOpenAttempts = 0;

  function retireLocalIndex() {
    if (!cachedLocalIndex) return;
    cachedRegistry = null;
    cachedSig = '';
    retiredOpenAttempts += cachedLocalIndex.peekState?.().openAttempts || 0;
    cachedLocalIndex.close();
    cachedLocalIndex = null;
  }

  function snapshotDiag() {
    // Index availability as last seen by this worker (A3-2.5): `null` until it tried to open one.
    const health = cachedLocalIndex?.peekHealth?.();
    return {
      ...diag,
      indexOpens: retiredOpenAttempts + (cachedLocalIndex?.peekState?.().openAttempts || 0),
      index: health?.attempted
        ? { available: health.available, degradedReason: health.degradedReason || null, indexedDocs: health.indexedDocs || 0 }
        : null,
    };
  }

  function reconcile(config) {
    cachedRegistry = null;
    cachedSig = '';
    cachedRegexRegistry = null;
    cachedRegexSig = '';
    if (cachedLocalIndex && (!config?.indexDbPath || !cachedLocalIndex.canReuse({
      dbPath: config.indexDbPath, config, protectedPaths: config.protectedPaths,
    }))) retireLocalIndex();
  }

  function ensureRegistry(config, configSig) {
    if (cachedRegistry && cachedSig === configSig) {
      return cachedRegistry;
    }
    // Keep a healthy index connection across a reload only while its path, protection
    // inputs and on-disk identity still match; otherwise reopen with full validation.
    const reuse = Boolean(config?.indexDbPath && cachedLocalIndex?.canReuse?.({
      dbPath: config.indexDbPath,
      config,
      protectedPaths: config.protectedPaths,
    }));
    if (reuse) {
      diag.indexReuses++;
    } else {
      retireLocalIndex();
      if (config?.indexDbPath) {
        cachedLocalIndex = createLocalSearchIndex({ dbPath: config.indexDbPath, config, protectedPaths: config.protectedPaths, workerLeaseIdentity });
        diag.indexCreates++;
      }
    }
    diag.registryBuilds++;
    // The index needs the database sources for protection; search workers only serve file sources.
    const { t3, dsh, ...fileSources } = config?.sources || {};
    cachedRegistry = createSourceRegistry({ ...config, sources: fileSources }, { localIndex: cachedLocalIndex });
    cachedSig = configSig;
    return cachedRegistry;
  }

  // Regex search never reads the derived index (file sources scan their catalog; T3 opens
  // its live database read-only with query_only), so this registry opens no index.
  function ensureRegexRegistry(config, configSig) {
    if (cachedRegexRegistry && cachedRegexSig === configSig) {
      return cachedRegexRegistry;
    }
    const { dsh, ...regexSources } = config?.sources || {};
    cachedRegexRegistry = createSourceRegistry({ ...config, indexDbPath: '', sources: regexSources }, { localIndex: null });
    cachedRegexSig = configSig;
    return cachedRegexRegistry;
  }

  parentPort.on('message', msg => {
    if (msg?.type === 'reconcile') {
      try { reconcile(msg.config); }
      catch (err) { throw err; } // uncertain close fences the isolate via its error/exit path
      return;
    }
    const { reqId, config, configSig, sourceId, queryArgs, cancelled, mode } = msg || {};
    diag.jobs++;
    try {
      const registry = mode === 'regex'
        ? ensureRegexRegistry(config, String(configSig || ''))
        : ensureRegistry(config, String(configSig || ''));
      const adapter = registry.get(sourceId);
      if (!adapter || typeof adapter.searchSessions !== 'function') {
        parentPort.postMessage({
          reqId,
          ok: false,
          error: `Unknown or unavailable source: ${sourceId}`,
          statusCode: 404,
          diag: snapshotDiag(),
        });
        return;
      }
      if (mode === 'regex' && queryArgs?.q) {
        assertRegexFastOnProbes(compileUserRegex(queryArgs.q, 'i'), queryArgs.q);
      }
      if (msg.catalog) adapter.installCatalog(msg.catalog);
      const result = adapter.searchSessions(
        queryArgs || {},
        cancelled ? () => Atomics.load(cancelled, 0) !== 0 : undefined,
      );
      parentPort.postMessage({ reqId, ok: true, result, diag: snapshotDiag() });
    } catch (err) {
      parentPort.postMessage({
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        statusCode: typeof err?.statusCode === 'number' ? err.statusCode : 500,
        code: typeof err?.code === 'string' ? err.code : undefined,
        diag: snapshotDiag(),
      });
    }
  });
  parentPort.postMessage({ type: 'ready' });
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

/**
 * True when a search runs a user regular expression.
 * @param {Record<string, unknown>} [queryArgs]
 */
export function isRegexSearch(queryArgs) {
  return Boolean(queryArgs?.regex && String(queryArgs?.q ?? '').trim());
}

function searchError(message, code, statusCode) {
  return Object.assign(new Error(message), { code, statusCode });
}

/**
 * Creates a worker pool with separate queue, reply, and inline synchronization deadlines.
 * `cancelGraceMs` bounds how long a cancelled inline index job may keep its worker: the
 * synchronization stops cooperatively at its next batch boundary, or the worker is terminated
 * when the grace expires. Committed batches stay; the open transaction is rolled back.
 * @param {{ getConfig: () => Record<string, unknown>, maxWorkers?: number, jobTimeoutMs?: number, regexTimeoutMs?: number, hardTimeoutMs?: number, cancelGraceMs?: number }} opts
 */
export function createFileSearchWorkerPool({
  getConfig,
  maxWorkers = 2,
  jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS,
  regexTimeoutMs = DEFAULT_REGEX_TIMEOUT_MS,
  hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
  cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
} = {}) {
  const graceMs = Math.max(0, Number.isFinite(Number(cancelGraceMs)) ? Number(cancelGraceMs) : DEFAULT_CANCEL_GRACE_MS);
  const cap = Math.max(1, Math.min(4, Number(maxWorkers) || 2));
  // Split worker roles whenever cap >= 2 so regex jobs never steal the warm index worker
  // and ordinary searches never cold-spawn a worker or reopen index.sqlite behind regex load.
  const splitRoles = cap >= 2;
  const regexCap = Math.max(1, cap - 1);
  const searchCap = splitRoles ? Math.max(1, cap - regexCap) : cap;
  const workers = [];
  const queue = [];
  // Latest diagnostics reported by each worker thread, keyed by threadId.
  const workerDiag = new Map();
  const leaseTrackers = new Set();
  let nextReqId = 1;
  let generation = 1;
  let closed = false;
  let keepWarm = false;
  let shutdownPromise;

  function releaseWorker(entry) {
    if (entry.finalized) return;
    entry.finalized = true;
    entry.settleWarmup();
    workerDiag.delete(String(entry.threadId));
    const index = workers.indexOf(entry);
    if (index >= 0) workers.splice(index, 1);
    pump();
    if (keepWarm && !closed && entry.hadJob && queue.length === 0) {
      const hasSearchWorker = workers.some(w => w.role !== 'regex' && !w.stopping && !w.finalized);
      if (!hasSearchWorker && workers.length < cap) {
        try { spawnWorkerEntry(splitRoles ? 'search' : 'shared'); } catch {}
      }
    }
  }

  function releaseThreadLeases(entry) {
    drainControls(entry);
    entry.leases.retire();
    entry.controlPort.close();
    if (!entry.leases.pending) leaseTrackers.delete(entry.leases);
  }

  function drainControls(entry) {
    let item;
    while ((item = receiveMessageOnPort(entry.controlPort))) entry.leases.observe(item.message);
  }

  function retryLeaseCleanup() {
    for (const tracker of leaseTrackers) tracker.retry();
    return [...leaseTrackers].reduce((count, tracker) => count + tracker.pending, 0);
  }

  function stopWorker(entry, err) {
    if (entry.finalized) return Promise.resolve();
    entry.settleWarmup();
    if (entry.stopping) return entry.stopping;
    clearTimeout(entry.hardTimer);
    entry.stoppingRegex = Boolean(entry.pending?.regex);
    entry.pending?.reject(err);
    entry.pending = null;
    // A rejection proves nothing about resource teardown: keep the slot fenced.
    const stopping = Promise.resolve().then(() => entry.worker.terminate())
      .then(() => {
        if (entry.finalized) return;
        // A terminated worker cannot close its index: drop its use leases (AUD-034-08).
        releaseThreadLeases(entry);
        releaseWorker(entry);
      });
    entry.terminationUnconfirmed = true;
    entry.stopping = stopping.then(() => {
      entry.terminationUnconfirmed = false;
    }, err => {
      if (!entry.finalized) entry.stopping = null;
      throw err;
    });
    // Error/abort handlers cannot await this promise. Shutdown still observes its rejection.
    entry.stopping.catch(() => {});
    return entry.stopping;
  }

  function spawnWorkerEntry(role = 'shared') {
    const workerLeaseIdentity = crypto.randomUUID();
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(path.resolve(WORKER_FILE), {
      workerData: { workerLeaseIdentity, indexControlPort: port2 }, transferList: [port2],
    });
    // threadId is captured now: it is no longer valid once the thread has exited.
    const leases = createIndexWorkerLeaseTracker({ getConfig });
    leaseTrackers.add(leases);
    let warmupSettled = false;
    let resolveWarmup;
    const ready = new Promise(resolve => { resolveWarmup = resolve; });
    const entry = {
      worker, controlPort: port1, threadId: worker.threadId, workerLeaseIdentity, leases, role,
      pending: null, stopping: null, stoppingRegex: false, hardTimer: null, inlineSource: null,
      ready, readyConfirmed: false, hadJob: false,
      confirmReady() {
        if (!entry.finalized && !entry.stopping) {
          entry.readyConfirmed = true;
        }
        entry.settleWarmup();
      },
      settleWarmup() {
        if (warmupSettled) return;
        warmupSettled = true;
        resolveWarmup(entry.readyConfirmed);
      },
    };
    port1.on('message', record => { if (!entry.finalized) leases.observe(record); });
    port1.unref();

    worker.on('message', msg => {
      if (msg?.type === 'ready') {
        entry.confirmReady();
        return;
      }
      const pending = entry.pending;
      if (entry.finalized || entry.stopping || !pending || msg?.reqId !== pending.reqId) return;
      clearTimeout(entry.hardTimer);
      entry.pending = null;
      entry.inlineSource = null;
      worker.unref();
      if (pending.generation !== generation) {
        entry.worker.postMessage({ type: 'reconcile', config: buildWorkerConfig(getConfig?.()) });
        pump();
        return;
      }
      if (msg?.diag && typeof msg.diag === 'object') workerDiag.set(String(entry.threadId), { ...msg.diag });
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const err = new Error(msg.error || 'Worker search failed');
        if (typeof msg.statusCode === 'number') err.statusCode = msg.statusCode;
        if (typeof msg.code === 'string') err.code = msg.code;
        pending.reject(err);
      }
      pump();
    });

    worker.on('error', err => stopWorker(entry, err));
    worker.on('messageerror', err => stopWorker(entry, err));
    worker.on('exit', code => {
      if (entry.finalized) return;
      releaseThreadLeases(entry);
      clearTimeout(entry.hardTimer);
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
      let workerCfg;
      try {
        workerCfg = buildWorkerConfig(typeof getConfig === 'function' ? getConfig() : {});
      } catch (err) {
        queue.shift().reject(err);
        continue;
      }
      const usesInlineIndex = job => workerCfg.indexDbPath && typeof job.queryArgs?.q === 'string'
        && job.queryArgs.q.trim() && !job.queryArgs.regex;
      const idleSearch = workers.find(w => (!splitRoles || w.role === 'search') && !w.pending && !w.stopping && !w.terminationUnconfirmed);
      const idleRegex = workers.find(w => (!splitRoles || w.role === 'regex') && !w.pending && !w.stopping && !w.terminationUnconfirmed);
      const regexBusy = workers.filter(w => w.pending?.regex || (w.stopping && w.stoppingRegex)).length;
      const regexCount = workers.filter(w => w.role === 'regex').length;
      const searchCount = workers.filter(w => w.role === 'search').length;
      const canSpawnRegex = splitRoles && workers.length < cap && regexCount < regexCap;
      const canSpawnSearch = splitRoles && workers.length < cap && searchCount < searchCap;
      const canSpawnShared = !splitRoles && workers.length < cap;
      const queueIndex = queue.findIndex(job => {
        if (job.regex) {
          if (regexBusy >= regexCap) return false;
          return Boolean(idleRegex || canSpawnRegex || canSpawnShared);
        }
        if (usesInlineIndex(job) && workers.some(w => w.inlineSource === job.sourceId)) return false;
        return Boolean(idleSearch || canSpawnSearch || canSpawnShared);
      });
      if (queueIndex < 0) return;
      const [job] = queue.splice(queueIndex, 1);
      let entry = null;
      try {
        entry = job.regex
          ? (idleRegex || spawnWorkerEntry(splitRoles ? 'regex' : 'shared'))
          : (idleSearch || spawnWorkerEntry(splitRoles ? 'search' : 'shared'));
        entry.pending = job;
        entry.hadJob = true;
        const configSig = `${generation}:${JSON.stringify(workerCfg)}`;
        if (!job.regex && typeof job.queryArgs?.q === 'string' && job.queryArgs.q.trim()) {
          job.cancelled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
        }
        if (usesInlineIndex(job)) {
          entry.inlineSource = job.sourceId;
          entry.hardTimer = setTimeout(() => {
            stopWorker(entry, searchError('File search exceeded its worker deadline', 'FILE_SEARCH_TIMEOUT', 504));
          }, hardTimeoutMs);
        }
        job.startDeadline();
        entry.worker.ref();
        entry.worker.postMessage({
          reqId: job.reqId,
          config: workerCfg,
          configSig,
          sourceId: job.sourceId,
          queryArgs: job.queryArgs,
          catalog: job.catalog,
          cancelled: job.cancelled,
          mode: job.regex ? 'regex' : 'search',
        });
      } catch (err) {
        if (entry?.pending === job) {
          clearTimeout(entry.hardTimer);
          entry.pending = null;
          entry.inlineSource = null;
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
    shutdownPromise = Promise.all(workers.map(entry => stopWorker(entry, err))).then(() => {
      if (retryLeaseCleanup()) {
        throw searchError('Worker lease cleanup is pending', 'INDEX_LEASE_CLEANUP_PENDING', 503);
      }
    });
    shutdownPromise.finally(() => { shutdownPromise = null; }).catch(() => {});
    return shutdownPromise;
  }

  return {
    search(sourceId, queryArgs = {}, { signal, catalog } = {}) {
      if (closed) return Promise.reject(new Error('File search worker pool is closed'));
      if (signal?.aborted) return Promise.reject(signal.reason);
      const regexJob = isRegexSearch(queryArgs);
      const queuedForKind = queue.reduce((n, item) => n + (item.regex === regexJob ? 1 : 0), 0);
      const queueLimit = regexJob ? MAX_REGEX_QUEUE : MAX_QUEUE;
      if (queuedForKind >= queueLimit) {
        return Promise.reject(searchError(
          regexJob ? 'Regex search worker queue is full' : 'File search worker queue is full',
          'FILE_SEARCH_OVERLOADED',
          503,
        ));
      }
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const deadlineMs = regexJob ? regexTimeoutMs : jobTimeoutMs;
        const job = {
          reqId: nextReqId++,
          generation,
          sourceId,
          queryArgs,
          catalog,
          regex: regexJob,
          startDeadline() {
            clearTimeout(timer);
            timer = setTimeout(onTimeout, deadlineMs);
          },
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
            if (entry && job.cancelled) Atomics.store(job.cancelled, 0, 1);
            if (entry && entry.inlineSource !== null) {
              // Drop the reply and let inline synchronization stop at its next batch boundary;
              // if it still holds the slot when the grace expires, terminate it (A3b.1).
              job.reject(err);
              if (job.cancelGraceStarted) return;
              job.cancelGraceStarted = true;
              clearTimeout(entry.hardTimer);
              entry.hardTimer = setTimeout(() => {
                if (entry.pending === job) stopWorker(entry, err);
              }, graceMs);
            } else if (entry) {
              stopWorker(entry, err);
            }
          }
        };
        const onAbort = () => cancel(signal.reason);
        const onTimeout = () => cancel(
          regexJob
            ? searchError('Regular expression search timed out', 'REGEX_TIMEOUT', 504)
            : searchError('File search job timed out', 'FILE_SEARCH_TIMEOUT', 504),
        );
        let timer = setTimeout(onTimeout, deadlineMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(job);
        pump();
      });
    },
    invalidate() {
      generation++;
      retryLeaseCleanup();
      workerDiag.clear();
      const err = searchError('File search invalidated by reload', 'FILE_SEARCH_INVALIDATED', 409);
      for (const job of queue.splice(0)) job.reject(err);
      for (const entry of workers) {
        const job = entry.pending;
        if (!job) {
          if (!entry.stopping) entry.worker.postMessage({ type: 'reconcile', config: buildWorkerConfig(getConfig?.()) });
          continue;
        }
        job.reject(err);
        if (job.cancelled) Atomics.store(job.cancelled, 0, 1);
        if (job.cancelGraceStarted) continue;
        job.cancelGraceStarted = true;
        clearTimeout(entry.hardTimer);
        entry.hardTimer = setTimeout(() => {
          if (entry.pending === job) stopWorker(entry, err);
        }, graceMs);
      }
    },
    /** Per-worker diagnostics (registry rebuilds, index reuse/creation/opens); in-process only. */
    stats() {
      return { generation, pendingLeaseCleanup: [...leaseTrackers].reduce((n, tracker) => n + tracker.pending, 0),
        workers: Object.fromEntries([...workerDiag].map(([id, d]) => [id, { ...d }])) };
    },
    /**
     * Index availability across live workers (A3-2.5): `reporting` counts workers that have
     * tried to open the index, `degraded` those whose last attempt left it unavailable.
     */
    indexHealth() {
      let reporting = 0;
      let degraded = 0;
      for (const d of workerDiag.values()) {
        if (!d?.index) continue;
        reporting++;
        if (!d.index.available) degraded++;
      }
      return { reporting, degraded };
    },
    warm({ keepWarm: enableKeepWarm = false } = {}) {
      if (closed) return Promise.resolve(false);
      if (enableKeepWarm) keepWarm = true;
      const wantedRole = splitRoles ? 'search' : 'shared';
      let idle = workers.find(w => w.role === wantedRole && !w.pending && !w.stopping && !w.terminationUnconfirmed);
      const count = workers.filter(w => w.role === wantedRole).length;
      const roleCap = splitRoles ? searchCap : cap;
      if (!idle && count < roleCap && workers.length < cap) {
        try { idle = spawnWorkerEntry(wantedRole); } catch { return Promise.resolve(false); }
      }
      if (!idle) return Promise.resolve(false);
      if (idle.readyConfirmed) return Promise.resolve(true);
      idle.worker.ref();
      return idle.ready.then(() => Boolean(
        idle.readyConfirmed && !closed && !idle.stopping && !idle.finalized && !idle.terminationUnconfirmed,
      )).finally(() => {
        if (!idle.pending && !idle.stopping && !idle.finalized) idle.worker.unref();
      });
    },
    close: shutdown,
    shutdown,
  };
}
