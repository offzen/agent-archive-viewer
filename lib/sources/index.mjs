/**
 * Session source adapter registry.
 * Instantiates configured adapters (attaching optional derived `localIndex`)
 * and exposes a uniform lookup & workspace root aggregator.
 */

import { attachBackgroundCatalog } from './background-catalog.mjs';
import { createT3Adapter } from './t3-adapter.mjs';
import { createDshAdapter } from './dsh-adapter.mjs';
import { createMarkdownAdapter } from './markdown-adapter.mjs';
import { createClaudeAdapter, createCodexAdapter } from './claude-codex-adapter.mjs';
import { createGeminiAdapter, createAiderAdapter, createOpenCodeAdapter } from './extra-agents-adapter.mjs';

/**
 * Creates a registry of active session source adapters filtered by `config.onlySources`.
 * @param {Record<string, any>} config
 * @param {{ localIndex?: any }} [opts]
 */
export function createSourceRegistry(config, { localIndex = null, backgroundCatalogs = false } = {}) {
  const only = new Set(config.onlySources || []);
  const allow = id => only.size === 0 || only.has(id);

  const entries = [];
  if (allow('t3') && config.sources?.t3?.dbPath) {
    entries.push({ adapter: createT3Adapter(config.sources.t3), explicit: !config.sources.t3.autoDiscovered });
  }
  if (allow('dsh') && config.sources?.dsh?.root) {
    entries.push({ adapter: createDshAdapter(config.sources.dsh), explicit: !config.sources.dsh.autoDiscovered });
  }
  if (allow('markdown') && config.sources?.markdown?.dirs?.length) {
    entries.push({
      adapter: createMarkdownAdapter({ ...config.sources.markdown, localIndex }),
      explicit: !config.sources.markdown.autoDiscovered,
    });
  }
  if (allow('claude') && config.sources?.claude?.dir) {
    entries.push({
      adapter: createClaudeAdapter({ ...config.sources.claude, localIndex }),
      explicit: !config.sources.claude.autoDiscovered,
    });
  }
  if (allow('codex') && config.sources?.codex?.dir) {
    entries.push({
      adapter: createCodexAdapter({ ...config.sources.codex, localIndex }),
      explicit: !config.sources.codex.autoDiscovered,
    });
  }
  if (allow('gemini') && config.sources?.gemini?.dir) {
    entries.push({
      adapter: createGeminiAdapter({ ...config.sources.gemini, localIndex }),
      explicit: !config.sources.gemini.autoDiscovered,
    });
  }
  if (allow('aider') && config.sources?.aider?.dirs?.length) {
    entries.push({
      adapter: createAiderAdapter({ ...config.sources.aider, localIndex }),
      explicit: !config.sources.aider.autoDiscovered,
    });
  }
  if (allow('opencode') && config.sources?.opencode?.dir) {
    entries.push({
      adapter: createOpenCodeAdapter({ ...config.sources.opencode, localIndex }),
      explicit: !config.sources.opencode.autoDiscovered,
    });
  }

  const active = entries
    .map(e => e.adapter)
    .filter(a => {
      try {
        return Boolean(a.isAvailable({ rootsOnly: backgroundCatalogs }));
      } catch {
        return false;
      }
    });
  if (backgroundCatalogs) {
    for (const adapter of active) {
      if (adapter.installCatalog) attachBackgroundCatalog(adapter, config.sources[adapter.id], Boolean(localIndex));
    }
  }
  const activeSet = new Set(active);
  const byId = new Map(active.map(a => [a.id, a]));

  return {
    list() {
      return active;
    },
    get(id) {
      return byId.get(String(id || '').trim().toLowerCase()) || null;
    },
    getDefault() {
      return active[0] || null;
    },
    getAllWorkspaceRoots() {
      const roots = [];
      for (const adapter of active) {
        try {
          roots.push(...adapter.getWorkspaceRoots());
        } catch {}
      }
      return roots;
    },
    invalidateAll() {
      for (const { adapter } of entries) {
        if (typeof adapter.invalidateCache === 'function') adapter.invalidateCache();
      }
    },
    /**
     * @param {{ cachedOnly?: boolean }} [opts] cachedOnly (HTTP server, R3.4): adapters that cache
     *   their health (`peekHealth`) are answered from that cache and never run SQL here.
     */
    healthAll({ cachedOnly = false } = {}) {
      return entries
        .filter(e => activeSet.has(e.adapter) || e.explicit)
        .map(({ adapter }) => {
          try {
            return cachedOnly ? cachedAdapterHealth(adapter) : adapter.health();
          } catch {
            return {
              ok: false,
              id: adapter.id,
              label: adapter.label,
              available: false,
              count: 0,
              error: 'Source health check failed',
            };
          }
        });
    },
  };
}

// Health age after which a cached snapshot is refreshed in the background (R3.4).
export const CACHED_HEALTH_MAX_AGE_MS = 10_000;

/**
 * Health without synchronous SQL on the caller's thread (R3.4). Adapters exposing `peekHealth()`
 * answer from their cache; a missing or older snapshot starts a background `refreshHealth()` that
 * the caller never awaits. Before the first result the count is reported as unknown (`null`).
 * Adapters without a cache keep their own `health()`.
 */
export function cachedAdapterHealth(adapter) {
  if (typeof adapter?.peekHealth !== 'function') return adapter.health();
  const snap = adapter.peekHealth();
  const failure = adapter.catalogFailure?.();
  if (failure || !snap || Date.now() - snap.at >= CACHED_HEALTH_MAX_AGE_MS) {
    try { adapter.refreshHealth?.()?.catch?.(() => {}); } catch {}
  }
  if (failure) return { ...snap?.value, id: adapter.id, label: adapter.label, ok: false,
    available: Boolean(snap?.value?.available), count: snap?.value?.count ?? null, error: failure };
  if (snap?.value) return { ...snap.value, checkedAt: new Date(snap.at).toISOString() };
  const available = Boolean(adapter.isAvailable?.({ rootsOnly: true }));
  return {
    ok: available,
    id: adapter.id,
    label: adapter.label,
    available,
    count: null,
    healthPending: true,
  };
}
