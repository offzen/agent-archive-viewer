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
  const only = new Set((config.onlySources || []).map(s => s.toLowerCase()));
  const allow = id => only.size === 0 || only.has(id);

  const candidates = [];
  if (allow('t3') && config.sources?.t3?.dbPath) {
    candidates.push(createT3Adapter(config.sources.t3));
  }
  if (allow('dsh') && config.sources?.dsh?.root) {
    candidates.push(createDshAdapter(config.sources.dsh));
  }
  if (allow('markdown') && config.sources?.markdown?.dirs?.length) {
    candidates.push(createMarkdownAdapter({ ...config.sources.markdown, localIndex }));
  }
  if (allow('claude') && config.sources?.claude?.dir) {
    candidates.push(createClaudeAdapter({ ...config.sources.claude, localIndex }));
  }
  if (allow('codex') && config.sources?.codex?.dir) {
    candidates.push(createCodexAdapter({ ...config.sources.codex, localIndex }));
  }
  if (allow('gemini') && config.sources?.gemini?.dir) {
    candidates.push(createGeminiAdapter({ ...config.sources.gemini, localIndex }));
  }
  if (allow('aider') && config.sources?.aider?.dirs?.length) {
    candidates.push(createAiderAdapter({ ...config.sources.aider, localIndex }));
  }
  if (allow('opencode') && config.sources?.opencode?.dir) {
    candidates.push(createOpenCodeAdapter({ ...config.sources.opencode, localIndex }));
  }

  const active = candidates.filter(a => a.isAvailable());
  const byId = new Map(active.map(a => [a.id, a]));

  return {
    list() {
      return active;
    },
    get(id) {
      return byId.get(id) || null;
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
      for (const adapter of active) {
        if (typeof adapter.invalidateCache === 'function') adapter.invalidateCache();
      }
    },
    healthAll() {
      return active.map(a => a.health());
    },
  };
}
