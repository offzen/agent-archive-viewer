/**
 * Unified HTTP Server for Agent Archive Viewer.
 * Serves multi-source session archives, cross-source search, local SQLite FTS5 indexing,
 * deterministic pagination, date-range filters, read-only workspace files (Markdown/Code/Diff/Images/SVG),
 * Markdown exports, optional protocol-neutral MCP search add-on (stdio + HTTP/SSE),
 * config hot-reload, HEAD liveness/asset probes, and zero-build SPA.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { resolveConfig } from './config.mjs';
import { filterByDateRange, parseDateBound } from './core/date-filter.mjs';
import { buildAuthorizationRoots, listDirectory, pruneDisplayRoots, readFileSafe, readRawMediaSafe } from './core/fs-browser.mjs';
import { renderSessionMarkdown } from './core/export.mjs';
import { createLocalSearchIndex, probeSqliteFts5 } from './core/local-index.mjs';
import { compileUserRegex } from './core/query-utils.mjs';
import { redactText } from './core/redact.mjs';
import { assertBindPolicy, checkAuth, checkHostHeader, checkPostCsrf, isLoopbackHost, securityHeaders, timingSafeEquals } from './core/security.mjs';
import { cachedAdapterHealth, createSourceRegistry } from './sources/index.mjs';
import { createFileSearchWorkerPool, isRegexSearch } from './sources/file-search-worker.mjs';
import { createMcpBridge } from './mcp/http-bridge.mjs';
import { buildMcpReadArgs, buildMcpSearchArgs } from './mcp/profiles.mjs';
import { buildComparisonMatrix, extractMcpToolError, parseMcpToolResult } from './mcp/compare.mjs';
import { discoverHostMcpCandidates, sanitizeCandidatesForApi } from './mcp/onboarding.mjs';

export { filterByDateRange };

const PUBLIC_DIR = path.resolve(fileURLToPath(new URL('../public', import.meta.url)));
const DOCS_MAP = {
  guide: path.resolve(fileURLToPath(new URL('../docs/USER-GUIDE.md', import.meta.url))),
  manual: path.resolve(fileURLToPath(new URL('../docs/MANUAL.md', import.meta.url))),
  readme: path.resolve(fileURLToPath(new URL('../README.md', import.meta.url))),
};
const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, data, extraHeaders = {}, { headOnly = false } = {}) {
  const buf = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(
    status,
    securityHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    }),
  );
  if (headOnly || res.req?.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}

function parseSessionQueryParams(searchParams, { defaultLimit = 100, maxLimit = 500 } = {}) {
  const rawRole = searchParams.get('role');
  const role = rawRole === null ? '' : rawRole.trim().toLowerCase();
  if (role && role !== 'user' && role !== 'assistant') {
    return { ok: false, error: 'Invalid role filter (expected user or assistant)' };
  }

  let limit = defaultLimit;
  if (searchParams.has('limit')) {
    const rawLimit = String(searchParams.get('limit') ?? '').trim();
    if (!rawLimit || !/^[+-]?\d+$/.test(rawLimit)) {
      return { ok: false, error: 'Invalid limit parameter (expected positive integer)' };
    }
    const n = Number(rawLimit);
    if (!Number.isSafeInteger(n) || n < 1) {
      return { ok: false, error: 'Invalid limit parameter (expected positive integer)' };
    }
    limit = Math.min(maxLimit, n);
  }

  let offset = 0;
  if (searchParams.has('offset')) {
    const rawOffset = String(searchParams.get('offset') ?? '').trim();
    if (!rawOffset || !/^[+-]?\d+$/.test(rawOffset)) {
      return { ok: false, error: 'Invalid offset parameter (expected non-negative integer)' };
    }
    const n = Number(rawOffset);
    if (!Number.isSafeInteger(n) || n < 0) {
      return { ok: false, error: 'Invalid offset parameter (expected non-negative integer)' };
    }
    offset = n;
  }

  const since = (searchParams.get('since') || '').trim();
  if (since && parseDateBound(since, false) === null) {
    return { ok: false, error: 'Invalid "since" date parameter (expected YYYY-MM-DD or ISO-8601 timestamp)' };
  }

  const until = (searchParams.get('until') || '').trim();
  if (until && parseDateBound(until, true) === null) {
    return { ok: false, error: 'Invalid "until" date parameter (expected YYYY-MM-DD or ISO-8601 timestamp)' };
  }

  return { ok: true, role, limit, offset, since, until };
}

const MCP_ALLOWED_SCOPES = new Set(['curated', 'sessions', 'all']);
const MCP_ALLOWED_MODES = new Set(['hybrid', 'semantic', 'docs', 'code', 'workspace']);

function parseMcpQueryParams(searchParams, { defaultMaxResults = 20, allowMode = false } = {}) {
  let scope = 'curated';
  if (searchParams.has('scope')) {
    const rawScope = String(searchParams.get('scope') ?? '').trim();
    if (!MCP_ALLOWED_SCOPES.has(rawScope)) {
      return { ok: false, error: 'Invalid "scope" parameter (expected curated, sessions, or all)' };
    }
    scope = rawScope;
  }

  let mode = 'hybrid';
  if (allowMode && searchParams.has('mode')) {
    const rawMode = String(searchParams.get('mode') ?? '').trim();
    if (!MCP_ALLOWED_MODES.has(rawMode)) {
      return { ok: false, error: 'Invalid "mode" parameter (expected hybrid, semantic, docs, code, or workspace)' };
    }
    mode = rawMode;
  }

  let maxResults = defaultMaxResults;
  if (searchParams.has('max_results')) {
    const rawMax = String(searchParams.get('max_results') ?? '').trim();
    if (!rawMax || !/^[+-]?\d+$/.test(rawMax)) {
      return { ok: false, error: 'Invalid "max_results" parameter (expected integer between 1 and 50)' };
    }
    const n = Number(rawMax);
    if (!Number.isSafeInteger(n) || n < 1 || n > 50) {
      return { ok: false, error: 'Invalid "max_results" parameter (expected integer between 1 and 50)' };
    }
    maxResults = n;
  }

  return { ok: true, scope, mode, maxResults };
}

async function readJsonBody(req, maxBytes = 32768) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      const err = new Error(`Request body exceeds the ${maxBytes}-byte limit`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
  try {
    return JSON.parse(raw || '{}');
  } catch {
    const err = new Error('Malformed JSON request body');
    err.statusCode = 400;
    throw err;
  }
}

function decodeUriPart(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    const err = new Error('Malformed percent-encoding in URL');
    err.statusCode = 400;
    throw err;
  }
}

function resolveConfiguredRepositoryReference(reference, roots) {
  const value = String(reference || '').trim();
  const match = value.match(/^([^/:\\]+)\/([^/:\\]+):(.*)$/s);
  if (!match || !match[3] || match[3].includes('\\')) {
    const err = new Error('Invalid repository reference');
    err.statusCode = 400;
    throw err;
  }

  const [, owner, repo, relative] = match;
  const segments = relative.split('/');
  if (relative.startsWith('/') || segments.some(segment => !segment || segment === '..' || segment === '.')) {
    const err = new Error('Invalid repository reference path');
    err.statusCode = 400;
    throw err;
  }

  const matches = roots.filter(root => {
    const parts = root.path.split(/[\\/]+/).filter(Boolean);
    return parts.length >= 2 && parts.at(-2) === owner && parts.at(-1) === repo;
  });
  if (matches.length === 0) {
    const err = new Error('Configured repository not found');
    err.statusCode = 404;
    throw err;
  }
  if (matches.length > 1) {
    const err = new Error('Repository reference is ambiguous');
    err.statusCode = 409;
    throw err;
  }
  return { target: path.join(matches[0].path, ...segments), root: matches[0] };
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return fwd === 'https';
}

function sanitizeDownloadToken(raw, fallback = 'item') {
  const clean = String(raw || '').replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^_+|_+$/g, '');
  return clean || fallback;
}

function parseOptionalBoolParam(searchParams, keys, defaultValue = true) {
  let chosen = undefined;
  for (const key of keys) {
    if (!searchParams.has(key)) continue;
    const raw = String(searchParams.get(key) ?? '').trim().toLowerCase();
    let parsed;
    if (raw === '1' || raw === 'true' || raw === 'yes') parsed = true;
    else if (raw === '0' || raw === 'false' || raw === 'no') parsed = false;
    else {
      return {
        ok: false,
        error: `Invalid boolean parameter "${key}" (expected 1|0|true|false|yes|no)`,
      };
    }
    if (chosen === undefined) chosen = parsed;
  }
  return { ok: true, value: chosen === undefined ? defaultValue : chosen };
}

const FILE_SEARCH_POOL_OPTION_KEYS = ['jobTimeoutMs', 'regexTimeoutMs', 'hardTimeoutMs', 'cancelGraceMs'];

/**
 * Programmatic-only worker deadlines (not read from config files, env, or CLI).
 * Forwards only known keys holding finite non-negative numbers; anything else keeps the pool default.
 * @param {unknown} raw
 */
function pickFileSearchPoolOptions(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const picked = {};
  for (const key of FILE_SEARCH_POOL_OPTION_KEYS) {
    const value = raw[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) picked[key] = value;
  }
  return picked;
}

function primeSourceHealth(adapters) {
  for (const a of adapters) {
    if (typeof a?.refreshHealth !== 'function') continue;
    try { a.refreshHealth().catch(() => {}); } catch {}
  }
}

function disposeSourceHealth(adapters) {
  return Promise.all(adapters.map(async a => a.disposeHealth?.()));
}

function primeLocalIndex(idx) {
  const peekStats = ownDataValue(idx, 'peekStats');
  const stats = ownDataValue(idx, 'stats');
  if (typeof peekStats !== 'function' || typeof stats !== 'function') return;
  try { stats.call(idx); } catch {}
}

const INDEX_HEALTH_SOURCE_IDS = new Set(['markdown', 'claude', 'codex', 'gemini', 'aider', 'opencode', 'dsh']);
const INDEX_HEALTH_COUNTER_KEYS = ['synced', 'deleted', 'skipped', 'total'];
const INDEX_HEALTH_ERROR_MESSAGE = 'Index entry could not be processed';
const INDEX_HEALTH_DEGRADED_MESSAGE = 'Local index reports degraded status';

function ownDataValue(object, key) {
  if (!object || typeof object !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function isCanonicalIsoTimestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
  try { return new Date(value).toISOString() === value; } catch { return false; }
}

function projectInjectedIndexSources(sources) {
  const projected = {};
  try {
    for (const sourceId of INDEX_HEALTH_SOURCE_IDS) {
      const source = ownDataValue(sources, sourceId);
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      const safeSource = {};
      for (const key of INDEX_HEALTH_COUNTER_KEYS) {
        const value = ownDataValue(source, key);
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) safeSource[key] = value;
      }
      const lastSyncAt = ownDataValue(source, 'lastSyncAt');
      if (lastSyncAt === null) safeSource.lastSyncAt = null;
      else if (isCanonicalIsoTimestamp(lastSyncAt)) safeSource.lastSyncAt = lastSyncAt;
      const recentErrors = ownDataValue(source, 'recentErrors');
      if (Array.isArray(recentErrors)) {
        const length = ownDataValue(recentErrors, 'length');
        const boundedLength = Number.isSafeInteger(length) ? Math.min(length, 5) : 0;
        safeSource.recentErrors = [];
        for (let i = 0; i < boundedLength; i += 1) {
          const error = ownDataValue(recentErrors, String(i));
          if (typeof error === 'string' && error.trim()) safeSource.recentErrors.push(INDEX_HEALTH_ERROR_MESSAGE);
        }
      }
      projected[sourceId] = safeSource;
    }
  } catch { return {}; }
  return projected;
}

function projectInjectedIndexHealth(raw, sqliteFts5, workerIndex, workerDiags) {
  const fallback = {
    available: false, fts5Supported: sqliteFts5.fts5, indexedDocs: 0, lastSyncAt: null,
    degradedReason: 'Local index health unknown (injected index exposes no safe snapshot)', sources: {},
  };
  try {
    const available = ownDataValue(raw, 'available') === true;
    const opened = ownDataValue(raw, 'opened');
    const retryable = ownDataValue(raw, 'retryable');
    const workerDocs = Math.max(0, ...workerDiags.map(d => Number(ownDataValue(ownDataValue(d, 'index'), 'indexedDocs')) || 0));
    const indexedDocs = ownDataValue(raw, 'indexedDocs');
    const lastSyncAt = ownDataValue(raw, 'lastSyncAt');
    const degraded = ownDataValue(raw, 'degradedReason');
    const usable = workerIndex.degraded === 0 && available && (opened !== false || retryable === true);
    return {
      available: usable,
      fts5Supported: sqliteFts5.fts5,
      indexedDocs: typeof indexedDocs === 'number' && Number.isFinite(indexedDocs) && indexedDocs >= 0 ? Math.max(indexedDocs, workerDocs) : workerDocs,
      lastSyncAt: isCanonicalIsoTimestamp(lastSyncAt) ? lastSyncAt : null,
      degradedReason: typeof degraded === 'string' && degraded.trim() ? INDEX_HEALTH_DEGRADED_MESSAGE : null,
      sources: projectInjectedIndexSources(ownDataValue(raw, 'sources')),
    };
  } catch { return fallback; }
}

export function createArchiveViewerServer(options = {}) {
  let config = options._resolvedConfig || resolveConfig({ options });
  const configInputs = options._configInputs || { options };

  assertBindPolicy({
    host: config.host,
    authToken: config.authToken,
    allowInsecureLan: config.allowInsecureLan,
  });

  const loopbackOnly = isLoopbackHost(config.host);
  const sqliteFts5 = probeSqliteFts5();
  const ownsLocalIndex = options.localIndex === undefined;
  let localIndex = options.localIndex !== undefined
    ? options.localIndex
    : (config.indexDbPath ? createLocalSearchIndex({ dbPath: config.indexDbPath, config, protectedPaths: config.protectedPaths }) : null);
  let indexDbSig = config.indexDbPath ? path.resolve(config.indexDbPath) : '';
  // Open (and count) the derived index once at construction, before the server listens, so
  // /api/health can report it from a snapshot without SQLite work on the HTTP thread (R2.3).
  primeLocalIndex(localIndex);

  let baseRegistry = createSourceRegistry(config, { localIndex, backgroundCatalogs: true });
  function projectInjectedIndexSearchDiagnostics(result) {
    if (!result || typeof result !== 'object') return result;
    try {
      const descriptors = Object.getOwnPropertyDescriptors(result);
      const projected = {};
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (key === '__proto__' || key === 'toJSON' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) continue;
        projected[key] = descriptor.value;
      }
      const fallbackDescriptor = descriptors.indexFallback;
      if (fallbackDescriptor && Object.hasOwn(fallbackDescriptor, 'value') && fallbackDescriptor.value) projected.indexFallback = true;
      const reasonDescriptor = descriptors.degradedReason;
      const reason = reasonDescriptor && Object.hasOwn(reasonDescriptor, 'value') ? reasonDescriptor.value : undefined;
      if (projected.indexFallback || (typeof reason === 'string' && reason.trim())) projected.degradedReason = ownsLocalIndex ? 'Local index unavailable' : INDEX_HEALTH_DEGRADED_MESSAGE;
      else delete projected.degradedReason;
      return projected;
    } catch { return {}; }
  }
  // Source health with a cache (T3) is computed off the HTTP thread, starting now (R3.4).
  primeSourceHealth(baseRegistry.list());
  // listen() pre-warms one idle unref worker so the first search avoids synchronous V8
  // isolate startup on the HTTP thread; ordinary file searches use workers only when this
  // server owns the derived index, while base-source regexes always run there (AUD-034-01).
  const fileSearchPool = createFileSearchWorkerPool({
    ...pickFileSearchPoolOptions(options.fileSearchPoolOptions),
    getConfig: () => config,
    maxWorkers: 2,
  });
  async function runAdapterSearch(adapter, params, signal) {
    const isBase = baseAdapterSet.has(adapter);
    if (isBase && isRegexSearch(params) && adapter?.capabilities?.regex !== false) {
      return fileSearchPool.search(adapter.id, params, { signal, catalog: await adapter.freshCatalog?.() });
    }
    if (ownsLocalIndex && adapter?.isFileBacked && isBase) {
      return fileSearchPool.search(adapter.id, params, { signal, catalog: await adapter.freshCatalog?.() });
    }
    try {
      return adapter.searchSessions(params);
    } finally {
      // A search may follow new threads: refresh cached health in the background (R3.4).
      if (typeof adapter?.refreshHealth === 'function') {
        try { adapter.refreshHealth({ maxAgeMs: 2_000 }).catch(() => {}); } catch {}
      }
    }
  }

  function searchRequestSignal(req, res) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const onRequestClose = () => {
      // IncomingMessage also closes after a completely received GET.
      if (!req.complete) abort();
    };
    const done = () => {
      req.off('close', onRequestClose);
      res.off('close', done);
      res.off('finish', done);
      abort(); // An early overload response may still have other searches outstanding.
    };
    req.once('close', onRequestClose);
    res.once('close', done);
    res.once('finish', done);
    if (res.destroyed) done();
    return controller.signal;
  }
  const adapterMap = new Map(baseRegistry.list().map(a => [a.id, a]));
  let configuredIds = new Set(baseRegistry.list().map(a => a.id));
  let baseAdapterSet = new Set(baseRegistry.list());

  function syncRegistryFromBase(nextBase) {
    const customEntries = [];
    for (const [k, ad] of adapterMap.entries()) {
      if (!configuredIds.has(k)) {
        customEntries.push([k, ad]);
      }
    }
    const retired = baseRegistry.list().filter(a => !nextBase.list().includes(a));
    baseRegistry = nextBase;
    const retiredHealth = disposeSourceHealth(retired);

    const nextConfigured = nextBase.list();
    configuredIds = new Set(nextConfigured.map(a => a.id));
    baseAdapterSet = new Set(nextConfigured);
    adapterMap.clear();
    for (const a of nextConfigured) {
      adapterMap.set(a.id, a);
    }
    for (const [k, ad] of customEntries) {
      if (!adapterMap.has(k)) {
        adapterMap.set(k, ad);
      }
    }
    return retiredHealth;
  }

  const registry = {
    adapters: adapterMap,
    list: () => [...adapterMap.values()],
    get: id => {
      const key = String(id || '').trim().toLowerCase();
      if (!key) return null;
      if (adapterMap.has(key)) return adapterMap.get(key) || null;
      for (const [k, ad] of adapterMap.entries()) {
        if (String(k).toLowerCase() === key || String(ad?.id || '').toLowerCase() === key) {
          return ad;
        }
      }
      return null;
    },
    getDefault: () => adapterMap.values().next().value || null,
    getAllWorkspaceRoots: (adapters = adapterMap.values()) => {
      const roots = [];
      for (const adapter of adapters) {
        if (typeof adapter?.getWorkspaceRoots !== 'function') continue;
        try {
          roots.push(...adapter.getWorkspaceRoots());
        } catch {}
      }
      return roots;
    },
    invalidateAll: () => {
      rootsGeneration++;
      displayRoots = null;
      baseRegistry.invalidateAll();
      for (const adapter of adapterMap.values()) {
        if (baseAdapterSet.has(adapter)) continue;
        if (typeof adapter?.invalidateCache === 'function') {
          try { adapter.invalidateCache(); } catch {}
        }
      }
    },
    healthAll: () => {
      const out = [];
      const seenIds = new Set();
      for (const h of baseRegistry.healthAll({ cachedOnly: true })) {
        const hid = String(h?.id || '');
        const cur = adapterMap.get(hid);
        if (configuredIds.has(hid) && !cur) {
          continue;
        }
        if (cur && configuredIds.has(hid)) {
          if (cur === baseRegistry.get(hid)) {
            out.push(h);
            seenIds.add(hid);
            continue;
          }
          try {
            out.push(typeof cur.health === 'function' ? cachedAdapterHealth(cur) : h);
          } catch {
            out.push({
              ok: false,
              id: cur.id || hid,
              label: cur.label || hid,
              available: false,
              count: 0,
              error: 'Source health check failed',
            });
          }
          seenIds.add(hid);
          continue;
        }
        out.push(h);
        seenIds.add(hid);
      }
      for (const [k, ad] of adapterMap.entries()) {
        const aid = String(ad?.id || k);
        if (seenIds.has(aid) || seenIds.has(k)) continue;
        seenIds.add(aid);
        try {
          if (typeof ad?.health === 'function') {
            out.push(cachedAdapterHealth(ad));
          } else {
            out.push({ ok: true, id: aid, label: ad?.label || aid, available: true, count: 0 });
          }
        } catch {
          out.push({
            ok: false,
            id: aid,
            label: ad?.label || aid,
            available: false,
            count: 0,
            error: 'Source health check failed',
          });
        }
      }
      return out;
    },
  };
  let mcp = options.mcpBridge || createMcpBridge(config.mcp);
  let mcpSig = JSON.stringify(config.mcp || {});
  let onboardingCache = { ts: 0, items: [] };

  if (options.eagerConnect !== false && mcp.isConfigured()) {
    mcp.ensureConnected().catch(() => {});
  }

  // Authorization set for fs routes. Never pruned (AUD-034-05); `/api/fs/roots`
  // applies BUG-13 display pruning on top via `pruneDisplayRoots`.
  async function getRoots() {
    const epoch = rootsGeneration;
    const adapters = registry.list();
    const results = await Promise.allSettled(adapters.map(async a => { await a.freshCatalog?.(); }));
    // A stale catalog may still serve lists, but cannot authorize a file read.
    const healthy = adapters.filter((a, i) => results[i].status === 'fulfilled' &&
      epoch === rootsGeneration && registry.get(a.id) === a);
    return buildAuthorizationRoots([...config.workspaceRoots, ...registry.getAllWorkspaceRoots(healthy)]);
  }

  // Only the display route can use a short-lived root snapshot. File operations
  // always resolve the current authorization set and recheck containment.
  let displayRoots = null;
  let rootsGeneration = 0;
  async function getDisplayRoots() {
    const epoch = rootsGeneration;
    const owner = baseRegistry;
    if (displayRoots?.owner === owner && Date.now() < displayRoots.until) return displayRoots.items;
    const items = pruneDisplayRoots(await getRoots());
    if (owner === baseRegistry && epoch === rootsGeneration) displayRoots = { owner, items, until: Date.now() + 1000 };
    return items;
  }

  function getSanitizedOnboardingCandidates(force = false) {
    if (config.disableAutoDiscovery || mcp.isConfigured()) return [];
    const now = Date.now();
    if (!force && now - onboardingCache.ts < 15000) return onboardingCache.items;
    const items = sanitizeCandidatesForApi(discoverHostMcpCandidates());
    onboardingCache = { ts: now, items };
    return items;
  }

  function buildMcpStatusPayload() {
    const prof = mcp.getProfile();
    return {
      configured: mcp.isConfigured(),
      ready: mcp.ready,
      transport: mcp.transport || 'stdio',
      profile: prof.id,
      profileLabel: prof.label,
      capabilities: prof.capabilities,
      toolsListSupported: mcp.toolsListSupported,
      discoveredTools: mcp.discoveredTools.map(t => t.name),
      allowedTools: [...mcp.allowedTools],
      lastError: mcp.lastError ? redactText(String(mcp.lastError)) : null,
      onboardingCandidatesCount: getSanitizedOnboardingCandidates().length,
    };
  }

  function buildHealthPayload() {
    // Search workers open their own index connections; a worker that cannot open it serves by
    // scanning, so the index is not reported available while any worker is degraded (A3-2.5).
    const workerIndex = fileSearchPool.indexHealth();
    const workerDiags = Object.values(fileSearchPool.stats().workers).filter(d => d?.index);
    const firstWorkerReason = workerIndex.degraded > 0
      ? workerDiags.find(d => !d.index.available)?.index?.degradedReason || null
      : null;
    const idxStats = localIndexHealthSnapshot(workerIndex, workerDiags);
    const indexAvailable = Boolean(idxStats?.available) && workerIndex.degraded === 0;
    const hasIndexDiagnostic = Boolean(idxStats?.degradedReason || firstWorkerReason || !sqliteFts5.ok);
    const recovery = idxStats?.lastRecovery;
    const publicRecovery = recovery && typeof recovery === 'object'
      ? {
          ...(typeof recovery.at === 'string' ? { at: recovery.at } : {}),
          ...( ['init', 'sync', 'search', 'stats'].includes(recovery.stage) ? { stage: recovery.stage } : {}),
          reason: 'Local index recovery completed',
        }
      : null;
    return {
      ok: true,
      version: PKG.version,
      defaultHost: config.sshHost,
      authEnabled: Boolean(config.authToken),
      sqliteFts5,
      localIndex: {
        enabled: Boolean(localIndex),
        available: indexAvailable,
        mode: indexAvailable ? 'enabled' : 'disabled',
        trust: indexAvailable ? 'verified' : 'unverified',
        statisticsAvailable: indexAvailable && Number.isFinite(idxStats?.indexedDocs),
        fts5Supported: sqliteFts5.fts5,
        indexedDocs: idxStats?.indexedDocs || 0,
        lastSyncAt: idxStats?.lastSyncAt || null,
        degradedReason: hasIndexDiagnostic ? 'Local index unavailable' : null,
        workers: workerIndex,
        ...(idxStats?.healthUnknown ? { healthUnknown: true } : {}),
        ...(publicRecovery ? { lastRecovery: publicRecovery } : {}),
        sources: idxStats?.sources || {},
      },
      sources: registry.healthAll(),
      mcp: buildMcpStatusPayload(),
    };
  }

  // Never opens the index or runs SQL (R2.3, R3.4): the HTTP thread must not wait on SQLite locks.
  // When this thread's connection is not open (for example a lock at startup), reachability is
  // taken from the search workers, which open their own connections and retry on demand. An
  // injected index without peekStats() is reported as unknown; its stats() is never called here.
  function localIndexHealthSnapshot(workerIndex, workerDiags) {
    if (!localIndex) return null;
    if (ownsLocalIndex) {
      const peekStats = ownDataValue(localIndex, 'peekStats');
      if (typeof peekStats !== 'function') {
        return { ok: false, available: false, healthUnknown: true, fts5Supported: sqliteFts5.fts5, indexedDocs: 0, lastSyncAt: null, degradedReason: 'Local index health snapshot unavailable', sources: {} };
      }
      try {
        const snap = peekStats.call(localIndex);
        const workerDocs = Math.max(0, ...workerDiags.map(d => Number(d.index.indexedDocs) || 0));
        if (snap.opened) return { ...snap, indexedDocs: Math.max(snap.indexedDocs || 0, workerDocs) };
        if (snap.retryable && workerIndex.reporting > 0 && workerIndex.degraded === 0) {
          return { ...snap, ok: true, available: true, degradedReason: null, indexedDocs: workerDocs };
        }
        return { ...snap, available: false, degradedReason: snap.degradedReason || (snap.attempted ? null : 'Local index not opened yet') };
      } catch {
        return { ok: false, available: false, healthUnknown: true, fts5Supported: sqliteFts5.fts5, indexedDocs: 0, lastSyncAt: null, degradedReason: 'Local index health snapshot unavailable', sources: {} };
      }
    }
    let peekStats;
    let snapshot;
    try {
      peekStats = ownDataValue(localIndex, 'peekStats');
      if (typeof peekStats !== 'function') {
        return { ...projectInjectedIndexHealth(null, sqliteFts5, workerIndex, workerDiags), healthUnknown: true };
      }
      snapshot = peekStats.call(localIndex);
    } catch {
      return { ...projectInjectedIndexHealth(null, sqliteFts5, workerIndex, workerDiags), healthUnknown: true };
    }
    return projectInjectedIndexHealth(snapshot, sqliteFts5, workerIndex, workerDiags);
  }

  async function reloadRuntime() {
    const prevAuth = config.authToken;
    const prevHost = config.host;
    const prevPort = config.port;
    const nextCfg = resolveConfig(configInputs);
    const effectiveAuth = nextCfg.hasExplicitAuthToken ? nextCfg.authToken : prevAuth;
    assertBindPolicy({
      host: prevHost,
      authToken: effectiveAuth,
      allowInsecureLan: nextCfg.allowInsecureLan,
    });
    config = {
      ...nextCfg,
      host: prevHost,
      port: prevPort,
      authToken: effectiveAuth,
    };

    const nextIndexDbSig = config.indexDbPath ? path.resolve(config.indexDbPath) : '';
    let indexDegraded = false;
    let indexReusable = true;
    if (ownsLocalIndex) {
      const isAvailable = ownDataValue(localIndex, 'isAvailable');
      try {
        indexDegraded = Boolean(localIndex && typeof isAvailable === 'function' && !isAvailable.call(localIndex));
      } catch {
        indexDegraded = true;
      }
      // An instance whose file was replaced or whose protection inputs changed is not kept
      // (AUD-034-04): canReuse() checks that by lstat/stat without opening anything.
      const canReuse = ownDataValue(localIndex, 'canReuse');
      try {
        indexReusable = !localIndex || typeof canReuse !== 'function' || canReuse.call(localIndex, {
          dbPath: config.indexDbPath || '',
          config,
          protectedPaths: config.protectedPaths,
        });
      } catch {
        indexReusable = false;
      }
    }
    if (ownsLocalIndex && (nextIndexDbSig !== indexDbSig || indexDegraded || !indexReusable)) {
      if (localIndex) localIndex.close();
      localIndex = config.indexDbPath ? createLocalSearchIndex({ dbPath: config.indexDbPath, config, protectedPaths: config.protectedPaths }) : null;
      indexDbSig = nextIndexDbSig;
      primeLocalIndex(localIndex);
    }

    const retiredHealth = syncRegistryFromBase(createSourceRegistry(config, { localIndex, backgroundCatalogs: true }));
    fileSearchPool?.invalidate();
    registry.invalidateAll();
    primeSourceHealth(baseRegistry.list());
    await retiredHealth;
    onboardingCache = { ts: 0, items: [] };

    const nextMcpSig = JSON.stringify(config.mcp || {});
    if (!options.mcpBridge && nextMcpSig !== mcpSig) {
      try { mcp.close(); } catch {}
      mcp = createMcpBridge(config.mcp);
      mcpSig = nextMcpSig;
    }
    if (options.eagerConnect !== false && mcp.isConfigured() && !mcp.ready) {
      await mcp.ensureConnected().catch(() => {});
    }
    return buildHealthPayload();
  }

  async function runMcpModeSearch(mode, q, scope, maxResults) {
    await mcp.ensureConnected();
    const { toolName } = mcp.resolveModeCall(mode);
    if (!toolName) {
      const err = new Error(`Search mode "${mode}" is not supported by active MCP profile (${mcp.detectedProfile})`);
      err.statusCode = 400;
      throw err;
    }
    const prof = mcp.getProfile();
    const toolArgs = buildMcpSearchArgs(prof, {
      mode,
      q,
      maxResults: Math.max(1, Math.min(50, Number(maxResults) || 20)),
      scope,
      sessionRepo: config.mcp.sessionRepo || '',
    });
    const trace = await mcp.callToolWithTrace(toolName, toolArgs);
    const parsed = parseMcpToolResult(trace.result, { allowMarkdownFallback: true });
    if (parsed.isError) {
      const err = new Error(`MCP tool "${toolName}" returned error: ${parsed.error}`);
      err.statusCode = 502;
      throw err;
    }
    const dsh = registry.get('dsh');
    const hits = parsed.hits.map(h => {
      if (dsh && h.sidPrefix) {
        const loc = dsh.lookupById(h.sidPrefix);
        if (loc) {
          return { ...h, normSid: loc.normSid, title: loc.title, tier: loc.tier, cwd: loc.cwd };
        }
      }
      return h;
    });
    return {
      toolName,
      toolArgs,
      elapsedMs: trace.elapsedMs,
      requestPayload: trace.requestPayload,
      rawText: parsed.rawText,
      hits,
    };
  }

  function serveStatic(res, relPath, { headOnly = false } = {}) {
    const clean = relPath.replace(/^\/+/, '');
    const full = path.resolve(PUBLIC_DIR, clean);
    if (!full.startsWith(PUBLIC_DIR + path.sep) && full !== PUBLIC_DIR) {
      return sendJson(res, 404, { ok: false, error: 'Asset not found' }, {}, { headOnly });
    }
    let fd = null;
    try {
      try {
        fd = fs.openSync(full, 'r');
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EISDIR') {
          return sendJson(res, 404, { ok: false, error: 'Asset not found' }, {}, { headOnly });
        }
        throw err;
      }
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        return sendJson(res, 404, { ok: false, error: 'Asset not found' }, {}, { headOnly });
      }
      const ext = path.extname(full).toLowerCase();
      const isVendor = clean.startsWith('vendor/');
      const headers = securityHeaders({
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Content-Length': String(st.size),
        'Cache-Control': isVendor ? 'public, max-age=3600' : 'no-cache',
      });
      if (headOnly || res.req?.method === 'HEAD') {
        res.writeHead(200, headers);
        return res.end();
      }
      const buf = Buffer.allocUnsafe(st.size);
      let totalRead = 0;
      while (totalRead < st.size) {
        const bytesRead = fs.readSync(fd, buf, totalRead, st.size - totalRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      const body = totalRead === st.size ? buf : buf.subarray(0, totalRead);
      headers['Content-Length'] = String(body.length);
      res.writeHead(200, headers);
      return res.end(body);
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const isHead = req.method === 'HEAD';
    const isGetOrHead = req.method === 'GET' || isHead;
    try {
      const hostCheck = checkHostHeader(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
      if (!hostCheck.ok) {
        return sendJson(res, 403, { ok: false, error: hostCheck.error }, {}, { headOnly: isHead });
      }
      let u;
      try {
        u = new URL(req.url || '/', 'http://localhost');
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Malformed request URL' }, {}, { headOnly: isHead });
      }
      const pathname = u.pathname;

      if (isGetOrHead && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, version: PKG.version }, {}, { headOnly: isHead });
      }

      if (isGetOrHead && (pathname === '/' || pathname === '/index.html')) {
        return serveStatic(res, 'index.html', { headOnly: isHead });
      }
      if (isGetOrHead && pathname.startsWith('/assets/')) {
        return serveStatic(res, decodeUriPart(pathname.slice('/assets/'.length)), { headOnly: isHead });
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
        if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
        const body = await readJsonBody(req);
        if (!config.authToken || (typeof body.token === 'string' && timingSafeEquals(body.token, config.authToken))) {
          const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
          return sendJson(
            res,
            200,
            { ok: true },
            config.authToken
              ? { 'Set-Cookie': `aav_token=${encodeURIComponent(config.authToken)}; Path=/; HttpOnly; SameSite=Strict${secureAttr}` }
              : {},
          );
        }
        return sendJson(res, 401, { ok: false, error: 'Invalid access token' });
      }

      if (pathname.startsWith('/api/') && !checkAuth(req, config.authToken)) {
        return sendJson(res, 401, { ok: false, authRequired: true, error: 'Authentication required' }, {}, { headOnly: isHead });
      }

      if (isGetOrHead && pathname === '/api/health') {
        return sendJson(res, 200, buildHealthPayload(), {}, { headOnly: isHead });
      }

      if (isGetOrHead && pathname === '/api/active-tasks') {
        const reqSource = (u.searchParams.get('source') || '').trim();
        let adapters;
        if (reqSource) {
          const ad = registry.get(reqSource);
          if (!ad) {
            return sendJson(res, 404, { ok: false, error: `Unknown or unavailable source: ${reqSource}` }, {}, { headOnly: isHead });
          }
          adapters = [ad];
        } else {
          adapters = registry.list();
        }
        const activeAdapters = adapters.filter(
          a => a?.capabilities?.activeTasks && typeof a.listActiveTasks === 'function',
        );
        const items = [];
        const errors = [];
        for (const adapter of activeAdapters) {
          try {
            const rows = await adapter.listActiveTasks();
            if (Array.isArray(rows)) items.push(...rows);
          } catch (err) {
            errors.push({
              source: adapter.id,
              label: adapter.label,
              error: redactText(err instanceof Error ? err.message : String(err)),
            });
          }
        }
        if (activeAdapters.length > 1 && items.length > 1) {
          const stateOrder = { waiting: 0, running: 1, queued: 2 };
          items.sort((a, b) => {
            const staleDiff = Number(Boolean(a.stale)) - Number(Boolean(b.stale));
            if (staleDiff !== 0) return staleDiff;
            const stateDiff = (stateOrder[a.state] ?? 9) - (stateOrder[b.state] ?? 9);
            if (stateDiff !== 0) return stateDiff;
            const updDiff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
            if (updDiff !== 0) return updDiff;
            return String(a.id || '').localeCompare(String(b.id || ''));
          });
        }
        const waitingCount = items.filter(x => x.state === 'waiting').length;
        const staleCount = items.filter(x => Boolean(x.stale)).length;
        return sendJson(
          res,
          200,
          {
            ok: true,
            count: items.length,
            activeCount: items.length,
            waitingCount,
            staleCount,
            polledAt: new Date().toISOString(),
            hasErrors: errors.length > 0,
            errors,
            items,
          },
          {},
          { headOnly: isHead },
        );
      }

      if (req.method === 'GET' && pathname === '/api/mcp/onboarding') {
        const candidates = getSanitizedOnboardingCandidates(true);
        const cfgFile = config.configPath || './archive-viewer.local.json';
        return sendJson(res, 200, {
          ok: true,
          configured: mcp.isConfigured(),
          ready: mcp.ready,
          configFile: cfgFile,
          candidates,
          commands: {
            scan: 'archive-viewer mcp scan',
            linkAuto: `archive-viewer mcp link --config ${cfgFile}`,
            linkDir: `archive-viewer mcp link ~/gitea-search-mcp --mirror-root /srv/gitea-mirror --owners my-org --config ${cfgFile}`,
            quickstartDemo: [
              'git clone https://github.com/offzen/gitea-search-mcp.git ~/gitea-search-mcp',
              "cd ~/gitea-search-mcp && npm ci --no-audit --no-fund && python3 -m venv .venv && .venv/bin/pip install '.[fts]'",
              'bash scripts/quickstart-local.sh /tmp/gitea-search-mcp-demo',
              `archive-viewer mcp link ~/gitea-search-mcp --mirror-root /tmp/gitea-search-mcp-demo --owners local --config ${cfgFile}`,
            ].join('\n'),
          },
        });
      }

      if (req.method === 'GET' && pathname === '/api/docs/manual') {
        const docKey = (u.searchParams.get('doc') || 'manual').trim().toLowerCase();
        const docPath = DOCS_MAP[docKey];
        if (!docPath || !fs.existsSync(docPath)) {
          return sendJson(res, 404, { ok: false, error: `Unknown documentation page: ${docKey}` });
        }
        const markdown = fs.readFileSync(docPath, 'utf8');
        const docFileMap = {
          guide: 'docs/USER-GUIDE.md',
          manual: 'docs/MANUAL.md',
          readme: 'README.md',
        };
        return sendJson(res, 200, {
          ok: true,
          doc: docKey,
          file: docFileMap[docKey] || 'docs/MANUAL.md',
          version: PKG.version,
          markdown,
        });
      }

      if (req.method === 'POST' && pathname === '/api/admin/reload') {
        const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
        if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
        await reloadRuntime();
        const rootsCount = pruneDisplayRoots(await getRoots()).length;
        return sendJson(res, 200, { ...buildHealthPayload(), reloaded: true, rootsCount });
      }

      if (req.method === 'GET' && pathname === '/api/sources') {
        return sendJson(res, 200, {
          ok: true,
          sources: registry.list().map(s => ({
            id: s.id,
            label: s.label,
            capabilities: s.capabilities,
          })),
        });
      }

      // Cross-source unified search API
      if (req.method === 'GET' && pathname === '/api/search') {
        const q = (u.searchParams.get('q') || '').trim();
        const parsedParams = parseSessionQueryParams(u.searchParams, { defaultLimit: 30, maxLimit: 100 });
        if (!parsedParams.ok) {
          return sendJson(res, 400, { ok: false, error: parsedParams.error });
        }
        const exclParam = parseOptionalBoolParam(u.searchParams, ['exclude_settled', 'excludeSettled'], false);
        if (!exclParam.ok) {
          return sendJson(res, 400, { ok: false, error: exclParam.error });
        }
        const { role, limit: perSourceLimit, offset, since, until } = parsedParams;
        const workspaceId = u.searchParams.get('workspace');
        const workspaces = new Map();
        const includeWorkspaces = u.searchParams.get('workspaces') === '1';
        const regex = ['1', 'true', 'yes'].includes(u.searchParams.get('regex') || '');
        if (regex && q) {
          compileUserRegex(q, 'i');
        }

        const signal = searchRequestSignal(req, res);
        const adapters = registry.list();
        const results = await Promise.all(
          adapters.map(async adapter => {
            if (q && regex && adapter.capabilities?.regex === false) {
              return {
                source: adapter.id,
                label: adapter.label,
                engine: 'unsupported',
                truncated: false,
                unscannedMatches: false,
                metadataOnly: false,
                count: 0,
                total: 0,
                hasMore: false,
                items: [],
              };
            }
            try {
              const excludeSettled = Boolean(exclParam.value && adapter.capabilities?.settledFilter);
              const settledOpts = excludeSettled ? { excludeSettled: true } : {};
              if (workspaceId || includeWorkspaces) {
                await adapter.freshCatalog?.();
                for (const ws of new Set(await adapter.listWorkspaces?.())) {
                  if (!ws) continue;
                  const id = createHash('sha256').update(ws).digest('hex');
                  if (includeWorkspaces) workspaces.set(id, { id, label: redactText(ws) });
                  if (id === workspaceId) settledOpts.workspace = ws;
                }
                if (workspaceId && !settledOpts.workspace) {
                  return { source: adapter.id, label: adapter.label, count: 0, total: 0, hasMore: false, items: [] };
                }
              }
              const rawData = q
                ? await runAdapterSearch(adapter, { q, role, regex, since, until, limit: perSourceLimit, offset, ...settledOpts }, signal)
                : await adapter.listSessions({ since, until, limit: perSourceLimit, offset, ...settledOpts });
              const resData = q ? projectInjectedIndexSearchDiagnostics(rawData) : rawData;
              const hasAdapterPaging = typeof resData.total === 'number';
              const allFiltered = hasAdapterPaging
                ? null
                : filterByDateRange(resData.items || [], since, until);
              const filtered = hasAdapterPaging
                ? (resData.items || []).slice(0, perSourceLimit)
                : allFiltered.slice(offset, offset + perSourceLimit);
              const total = hasAdapterPaging ? resData.total : allFiltered.length;
              const hasMore = hasAdapterPaging
                ? (typeof resData.hasMore === 'boolean' ? resData.hasMore : offset + filtered.length < total)
                : offset + filtered.length < total;
              const isTruncated = Boolean(resData.truncated);
              const unscannedMatches = Boolean(isTruncated && offset + filtered.length >= total);
              return {
                source: adapter.id,
                label: adapter.label,
                engine: resData.engine || 'scan',
                truncated: isTruncated,
                ...(resData.regexFieldCapped ? { regexFieldCapped: true } : {}),
                ...(resData.totalIsLowerBound || isTruncated ? { totalIsLowerBound: true } : {}),
                unscannedMatches,
                metadataOnly: Boolean(resData.metadataOnly),
                ...(resData.indexFallback ? { indexFallback: true } : {}),
                ...(resData.degradedReason ? { degradedReason: resData.degradedReason } : {}),
                count: filtered.length,
                total,
                hasMore,
                items: filtered,
              };
            } catch (err) {
              if (signal.aborted || err?.code === 'FILE_SEARCH_OVERLOADED') throw err;
              return {
                source: adapter.id,
                label: adapter.label,
                engine: 'error',
                count: 0,
                total: 0,
                hasMore: false,
                items: [],
                ...(typeof err?.code === 'string' ? { code: err.code } : {}),
                ...(typeof err?.statusCode === 'number' ? { statusCode: err.statusCode } : {}),
                error: redactText(err instanceof Error ? err.message : String(err)),
              };
            }
          }),
        );
        if (signal.aborted) return;
        const totalHits = results.reduce((acc, r) => acc + r.count, 0);
        const errors = results
          .filter(r => r.error)
          .map(r => ({
            source: r.source,
            label: r.label,
            ...(r.code ? { code: r.code } : {}),
            ...(r.statusCode ? { statusCode: r.statusCode } : {}),
            error: r.error,
          }));
        const truncated = results.some(r => r.truncated);
        const regexFieldCapped = results.some(r => r.regexFieldCapped);
        const indexFallback = results.some(r => r.indexFallback);
        const degradedReason = results.find(r => r.degradedReason)?.degradedReason || null;
        return sendJson(res, 200, {
          ok: true,
          query: redactText(q),
          ...(includeWorkspaces ? { workspaces: [...workspaces.values()].sort((a, b) => a.label.localeCompare(b.label)) } : {}),
          totalHits,
          truncated,
          ...(regexFieldCapped ? { regexFieldCapped: true } : {}),
          ...(indexFallback ? { indexFallback: true, ...(degradedReason ? { degradedReason } : {}) } : {}),
          hasErrors: errors.length > 0,
          errors,
          results,
        });
      }

      // Workspace file browser API
      if (req.method === 'GET' && pathname === '/api/fs/roots') {
        return sendJson(res, 200, {
          ok: true,
          defaultHost: config.sshHost,
          roots: await getDisplayRoots(),
        });
      }

      if (req.method === 'GET' && pathname === '/api/fs/tree') {
        const target = (u.searchParams.get('path') || '').trim();
        const filter = (u.searchParams.get('filter') || '').trim();
        return sendJson(res, 200, listDirectory(target, await getRoots(), filter));
      }

      if (req.method === 'GET' && pathname === '/api/fs/file') {
        const reference = u.searchParams.get('ref');
        if (reference !== null) {
          const configuredRoots = buildAuthorizationRoots(config.workspaceRoots);
          const { target, root } = resolveConfiguredRepositoryReference(reference, configuredRoots);
          try {
            return sendJson(res, 200, readFileSafe(target, [root], { maxFileBytes: config.maxFileBytes }));
          } catch (err) {
            const safe = new Error(err?.statusCode === 404
              ? 'Repository file not found'
              : err?.statusCode === 403
                ? 'Repository file access denied'
                : 'Invalid repository file');
            safe.statusCode = err?.statusCode || 400;
            throw safe;
          }
        }
        const target = (u.searchParams.get('path') || '').trim();
        return sendJson(res, 200, readFileSafe(target, await getRoots(), { maxFileBytes: config.maxFileBytes }));
      }

      if (req.method === 'GET' && pathname === '/api/fs/raw') {
        const target = (u.searchParams.get('path') || '').trim();
        const media = readRawMediaSafe(target, await getRoots(), { maxImageBytes: config.maxImageBytes });
        const headers = securityHeaders({
          'Content-Type': media.mime,
          'Content-Length': String(media.buffer.length),
          'Cache-Control': 'private, max-age=60',
        });
        if (media.ext === '.svg') {
          headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
        }
        res.writeHead(200, headers);
        return res.end(media.buffer);
      }

      // Unified Session Source API: /api/sources/:sourceId/...
      const srcMatch = pathname.match(/^\/api\/sources\/([^/]+)\/(.+)$/);
      if (srcMatch) {
        const sourceId = decodeUriPart(srcMatch[1]);
        const rest = srcMatch[2];
        const adapter = registry.get(sourceId);
        if (!adapter) return sendJson(res, 404, { ok: false, error: `Unknown or unavailable source: ${sourceId}` });

        if (req.method === 'GET' && rest === 'groups') {
          const exclParam = parseOptionalBoolParam(u.searchParams, ['exclude_settled', 'excludeSettled'], false);
          if (!exclParam.ok) {
            return sendJson(res, 400, { ok: false, error: exclParam.error });
          }
          const excludeSettled = Boolean(exclParam.value && adapter.capabilities?.settledFilter);
          const items = excludeSettled
            ? await adapter.listGroups({ excludeSettled: true })
            : await adapter.listGroups();
          return sendJson(res, 200, { ok: true, items });
        }

        if (req.method === 'GET' && rest === 'sessions') {
          const q = (u.searchParams.get('q') || '').trim();
          const group = (u.searchParams.get('group') || '').trim();
          const parsedParams = parseSessionQueryParams(u.searchParams, { defaultLimit: 100, maxLimit: 500 });
          if (!parsedParams.ok) {
            return sendJson(res, 400, { ok: false, error: parsedParams.error });
          }
          const exclParam = parseOptionalBoolParam(u.searchParams, ['exclude_settled', 'excludeSettled'], false);
          if (!exclParam.ok) {
            return sendJson(res, 400, { ok: false, error: exclParam.error });
          }
          const { role, limit, offset, since, until } = parsedParams;
          const regex = ['1', 'true', 'yes'].includes(u.searchParams.get('regex') || '');
          if (regex && q) {
            if (adapter.capabilities?.regex === false) {
              return sendJson(res, 400, { ok: false, error: 'This source does not support regular expression search' });
            }
            compileUserRegex(q, 'i');
          }
          const excludeSettled = Boolean(exclParam.value && adapter.capabilities?.settledFilter);
          const settledOpts = excludeSettled ? { excludeSettled: true } : {};
          const signal = searchRequestSignal(req, res);
          const rawData = q
            ? await runAdapterSearch(adapter, { q, group, role, regex, since, until, limit, offset, ...settledOpts }, signal)
            : await adapter.listSessions({ group, since, until, limit, offset, ...settledOpts });
          const data = q ? projectInjectedIndexSearchDiagnostics(rawData) : rawData;
          if (signal.aborted) return;

          let pageItems;
          let total;
          let hasMore;
          if (typeof data.total === 'number') {
            pageItems = (data.items || []).slice(0, limit);
            total = data.total;
            hasMore = typeof data.hasMore === 'boolean' ? data.hasMore : offset + pageItems.length < total;
          } else {
            const allFiltered = filterByDateRange(data.items || [], since, until);
            pageItems = allFiltered.slice(offset, offset + limit);
            total = allFiltered.length;
            hasMore = offset + pageItems.length < total;
          }
          const isTruncated = Boolean(data.truncated);
          const unscannedMatches = Boolean(isTruncated && offset + pageItems.length >= total);
          return sendJson(res, 200, {
            ok: true,
            ...data,
            truncated: isTruncated,
            ...(data.totalIsLowerBound || isTruncated ? { totalIsLowerBound: true } : {}),
            unscannedMatches,
            offset,
            limit,
            total,
            hasMore,
            items: pageItems,
          });
        }

        if (req.method === 'POST' && rest === 'recall') {
          const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
          if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
          if (typeof adapter.recallSession !== 'function') {
            return sendJson(res, 400, { ok: false, error: `Source "${sourceId}" does not support recall` });
          }
          const body = await readJsonBody(req);
          const out = await adapter.recallSession(body.id || body.sid, { restart: Boolean(body.restart) });
          return sendJson(res, 200, out);
        }

        if (req.method === 'GET' && rest.startsWith('sessions/')) {
          const sub = decodeUriPart(rest.slice('sessions/'.length));
          if (sub.endsWith('/export.md')) {
            const sid = sub.slice(0, -'/export.md'.length);
            const fmParam = parseOptionalBoolParam(u.searchParams, ['frontmatter', 'includeFrontmatter'], true);
            if (!fmParam.ok) return sendJson(res, 400, { ok: false, error: fmParam.error });
            const tsParam = parseOptionalBoolParam(u.searchParams, ['timestamps', 'includeTimestamps'], true);
            if (!tsParam.ok) return sendJson(res, 400, { ok: false, error: tsParam.error });
            const detail = await adapter.getSessionDetail(sid);
            if (!detail) return sendJson(res, 404, { ok: false, error: 'Session not found' });
            const md = renderSessionMarkdown(detail, {
              redact: true,
              includeFrontmatter: fmParam.value,
              includeTimestamps: tsParam.value,
            });
            const datePrefix = String(detail.createdAt || 'session').slice(0, 10).replace(/[^0-9-]/g, '') || 'session';
            const fname = `${sanitizeDownloadToken(sourceId, 'source')}_${datePrefix}_${sanitizeDownloadToken(sid.slice(0, 8), 'session')}.md`;
            res.writeHead(
              200,
              securityHeaders({
                'Content-Type': 'text/markdown; charset=utf-8',
                'Content-Disposition': `attachment; filename="${fname}"`,
                'Cache-Control': 'no-store',
              }),
            );
            return res.end(md);
          }

          const detail = await adapter.getSessionDetail(sub);
          if (!detail) return sendJson(res, 404, { ok: false, error: 'Session not found' });
          return sendJson(res, 200, { ok: true, ...detail });
        }
      }

      // MCP Search Inspector API
      if (req.method === 'GET' && pathname === '/api/mcp/search') {
        const q = (u.searchParams.get('q') || '').trim();
        if (!q) return sendJson(res, 400, { ok: false, error: 'Missing query' });
        const mcpParams = parseMcpQueryParams(u.searchParams, { defaultMaxResults: 20, allowMode: true });
        if (!mcpParams.ok) return sendJson(res, 400, { ok: false, error: mcpParams.error });
        const out = await runMcpModeSearch(mcpParams.mode, q, mcpParams.scope, mcpParams.maxResults);
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (req.method === 'GET' && pathname === '/api/mcp/compare') {
        const q = (u.searchParams.get('q') || '').trim();
        if (!q) return sendJson(res, 400, { ok: false, error: 'Missing query' });
        const mcpParams = parseMcpQueryParams(u.searchParams, { defaultMaxResults: 15, allowMode: false });
        if (!mcpParams.ok) return sendJson(res, 400, { ok: false, error: mcpParams.error });
        const { scope, maxResults } = mcpParams;
        const [docsOut, semOut, hybOut] = await Promise.all([
          runMcpModeSearch('docs', q, scope, maxResults),
          runMcpModeSearch('semantic', q, scope, maxResults),
          runMcpModeSearch('hybrid', q, scope, maxResults),
        ]);
        const rows = buildComparisonMatrix({
          docs: docsOut.hits,
          semantic: semOut.hits,
          hybrid: hybOut.hits,
        });
        return sendJson(res, 200, {
          ok: true,
          query: redactText(q),
          scope,
          timings: { docs: docsOut.elapsedMs, semantic: semOut.elapsedMs, hybrid: hybOut.elapsedMs },
          counts: { docs: docsOut.hits.length, semantic: semOut.hits.length, hybrid: hybOut.hits.length },
          rows,
        });
      }

      if (req.method === 'GET' && pathname === '/api/mcp/doc') {
        const repo = u.searchParams.get('repo') || '';
        const docPath = u.searchParams.get('path') || '';
        const uri = u.searchParams.get('uri') || '';
        const sid = (u.searchParams.get('sid') || '').trim().toLowerCase();
        if ((!repo || !docPath) && !uri) {
          return sendJson(res, 400, { ok: false, error: 'Missing repo/path or uri' });
        }
        try {
          await mcp.ensureConnected();
          const { toolName } = mcp.resolveModeCall('read');
          if (!toolName) throw new Error('Active MCP profile does not expose a document read tool');
          const prof = mcp.getProfile();
          const readArgs = buildMcpReadArgs(prof, { repo, path: docPath, uri, offset: 0, limit: 800 });
          const r1 = await mcp.callTool(toolName, readArgs);
          const toolErr = extractMcpToolError(r1);
          if (toolErr !== null) {
            const err = new Error(`MCP read tool "${toolName}" failed: ${redactText(toolErr)}`);
            err.statusCode = 502;
            throw err;
          }
          const blocks = Array.isArray(r1?.content) ? r1.content : [];
          const txt = blocks
            .map(b => (typeof b?.text === 'string' ? b.text : typeof b?.resource?.text === 'string' ? b.resource.text : ''))
            .filter(Boolean)
            .join('\n\n');
          if (!txt) {
            const err = new Error('Empty document');
            err.statusCode = 404;
            throw err;
          }
          return sendJson(res, 200, { ok: true, markdown: redactText(txt) });
        } catch (err) {
          const dsh = registry.get('dsh');
          if (dsh && sid) {
            try {
              const detail = await dsh.getSessionDetail(sid);
              if (detail) return sendJson(res, 200, { ok: true, markdown: renderSessionMarkdown(detail, { redact: true }) });
            } catch {}
          }
          throw err;
        }
      }

      if (req.method === 'POST' && pathname === '/api/mcp/reconnect') {
        const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
        if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
        if (!mcp.isConfigured()) {
          return sendJson(res, 400, { ok: false, error: 'MCP bridge is not configured', mcp: buildMcpStatusPayload() });
        }
        try {
          await mcp.ensureConnected();
          return sendJson(res, 200, { ok: true, mcp: buildMcpStatusPayload() });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return sendJson(res, 502, { ok: false, error: redactText(msg), mcp: buildMcpStatusPayload() });
        }
      }

      if (req.method === 'POST' && pathname === '/api/mcp/call') {
        const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
        if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
        const parsed = await readJsonBody(req);
        const name = String(parsed.name || '').trim();
        if (!name) return sendJson(res, 400, { ok: false, error: 'Missing tool name' });
        if (
          parsed.arguments !== undefined &&
          parsed.arguments !== null &&
          (typeof parsed.arguments !== 'object' || Array.isArray(parsed.arguments))
        ) {
          return sendJson(res, 400, { ok: false, error: 'Invalid tool arguments (expected JSON object)' });
        }
        const toolArgs = parsed.arguments || {};
        const pathOnly = toolArgs.files_only === true || toolArgs.mode === 'path';
        const trace = await mcp.callToolWithTrace(name, toolArgs);
        const out = parseMcpToolResult(trace.result, { allowMarkdownFallback: true, pathOnly });
        if (out.isError) {
          return sendJson(res, 502, {
            ok: false,
            isError: true,
            error: out.error,
            toolName: name,
            elapsedMs: trace.elapsedMs,
            requestPayload: trace.requestPayload,
            rawText: out.rawText,
            hits: [],
          });
        }
        return sendJson(res, 200, {
          ok: true,
          toolName: name,
          elapsedMs: trace.elapsedMs,
          requestPayload: trace.requestPayload,
          rawText: out.rawText,
          hits: out.hits,
        });
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' }, {}, { headOnly: isHead });
    } catch (err) {
      if (res.destroyed) return;
      const status = err?.statusCode || 500;
      const payload = {
        ok: false,
        ...(typeof err?.code === 'string' ? { code: err.code } : {}),
        error: redactText(err instanceof Error ? err.message : String(err)),
      };
      if (err?.isDir) {
        payload.isDir = true;
      }
      return sendJson(res, status, payload, {}, { headOnly: isHead });
    }
  });

  const origListen = server.listen.bind(server);
  const origClose = server.close.bind(server);
  let resourcesClosed;
  let httpClosed;
  async function closeResources() {
    mcp.close();
    await Promise.all([disposeSourceHealth(baseRegistry.list()), fileSearchPool?.shutdown()]);
    if (ownsLocalIndex && localIndex) localIndex.close();
  }

  server.listen = (...args) => {
    let userCb = null;
    if (args.length > 0 && typeof args[args.length - 1] === 'function') {
      userCb = args.pop();
    }
    return origListen(...args, () => {
      if (resourcesClosed) {
        if (userCb) userCb.call(server);
        return;
      }
      const warmed = fileSearchPool.warm({ keepWarm: true });
      if (userCb) warmed.finally(() => userCb.call(server));
    });
  };

  server.close = cb => {
    if (!resourcesClosed) {
      resourcesClosed = closeResources();
      resourcesClosed.catch(() => { resourcesClosed = null; });
    }
    httpClosed ??= new Promise(resolve => origClose(resolve));
    server.closeAllConnections?.();
    const closed = Promise.all([httpClosed, resourcesClosed]).then(([err]) => {
      if (err) throw err;
    });
    if (typeof cb === 'function') {
      closed.then(() => cb(), cb);
    } else {
      // Like native close(), only report close errors to a supplied callback.
      closed.catch(() => {});
    }
    return server;
  };

  return {
    server,
    get config() { return config; },
    get registry() { return registry; },
    get mcp() { return mcp; },
    get localIndex() { return localIndex; },
    host: config.host,
    port: config.port,
    reloadRuntime,
    searchPoolStats: () => fileSearchPool.stats(),
  };
}
