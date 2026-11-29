/**
 * Session source adapter registry.
 * Instantiates configured adapters (attaching optional derived `localIndex`)
 * and exposes a uniform lookup & workspace root aggregator.
 */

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
export function createSourceRegistry(config, { localIndex = null } = {}) {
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
        return Boolean(a.isAvailable());
      } catch {
        return false;
      }
    });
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
    healthAll() {
      return entries
        .filter(e => activeSet.has(e.adapter) || e.explicit)
        .map(({ adapter }) => {
          try {
            return adapter.health();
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
