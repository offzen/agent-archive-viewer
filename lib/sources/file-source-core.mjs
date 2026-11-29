/**
 * Shared deep-module engine for file-backed session and Markdown archive adapters
 * (`markdown`, `claude`, `codex`, `gemini`, `aider`, `opencode`).
 * Centralizes symlink-safe directory traversal, IGNORE_DIRS filtering, TTL catalog caching,
 * colliding-ID deduplication, title/snippet redaction, scoped LocalSearchIndex sync,
 * and fail-closed regex/token fallback scanning.
 */

import fs from 'node:fs';
import path from 'node:path';
import { matchesDateBounds, parseDateBounds } from '../core/date-filter.mjs';
import { compileUserRegex } from '../core/query-utils.mjs';
import { redactText } from '../core/redact.mjs';

export const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  '.cache',
  '.pytest_cache',
  '.mypy_cache',
  '.next',
  '.nuxt',
  'target',
  '.obsidian',
]);

/**
 * Resolves and deduplicates existing canonical directory paths.
 * @param {string[]} dirs
 * @returns {string[]}
 */
export function resolveValidDirs(dirs = []) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(dirs) ? dirs : [dirs]) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const real = fs.realpathSync(raw);
      if (!seen.has(real) && fs.statSync(real).isDirectory()) {
        seen.add(real);
        out.push(real);
      }
    } catch {}
  }
  return out;
}

/**
 * Walks one or more canonical root directories with depth, file-count, and symlink-cycle guards.
 * @param {string[]} rootDirs
 * @param {{
 *   matcher: (name: string, fullPath: string, rootDir: string) => boolean,
 *   maxFiles?: number,
 *   maxDepth?: number,
 *   ignoreHiddenDirs?: boolean,
 * }} opts
 * @returns {{ files: Array<{ fullPath: string, rootDir: string }>, truncated: boolean }}
 */
export function walkSourceFiles(
  rootDirs,
  { matcher, maxFiles = 2000, maxDepth = 6, ignoreHiddenDirs = false } = {},
) {
  const files = [];
  const seenFiles = new Set();
  let hitCap = false;

  for (const rootDir of rootDirs) {
    if (!rootDir) continue;
    const visitedDirs = new Set([rootDir]);

    function walk(curDir, depth) {
      if (files.length >= maxFiles) {
        hitCap = true;
        return;
      }
      if (depth > maxDepth) return;
      let ents;
      try {
        ents = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of ents) {
        if (files.length >= maxFiles) {
          hitCap = true;
          break;
        }
        const full = path.join(curDir, ent.name);
        let isDir = ent.isDirectory();
        let isFile = ent.isFile();
        if (ent.isSymbolicLink()) {
          try {
            const realTarget = fs.realpathSync(full);
            if (!realTarget.startsWith(rootDir === path.sep ? path.sep : rootDir + path.sep) && realTarget !== rootDir) {
              continue;
            }
            const st = fs.statSync(realTarget);
            isDir = st.isDirectory();
            isFile = st.isFile();
            if (isDir) {
              if (visitedDirs.has(realTarget)) continue;
              visitedDirs.add(realTarget);
            }
          } catch {
            continue;
          }
        }
        if (isDir) {
          if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
          if (ignoreHiddenDirs && ent.name.startsWith('.')) continue;
          walk(full, depth + 1);
        } else if (isFile && matcher(ent.name, full, rootDir)) {
          if (!seenFiles.has(full)) {
            seenFiles.add(full);
            files.push({ fullPath: full, rootDir });
          }
        }
      }
    }

    walk(rootDir, 0);
  }

  return { files, truncated: hitCap };
}

function isPathWithinScopeRoots(fp, scopeRoots) {
  if (!fp) return false;
  if (!Array.isArray(scopeRoots) || scopeRoots.length === 0) return true;
  let realTarget;
  try {
    realTarget = fs.realpathSync(fp);
  } catch {
    return false;
  }
  const isWin = process.platform === 'win32';
  const normTarget = isWin ? realTarget.toLowerCase() : realTarget;
  return scopeRoots.some(rawRoot => {
    let rt;
    try { rt = fs.realpathSync(rawRoot); } catch { rt = path.resolve(rawRoot); }
    const normRoot = isWin ? rt.toLowerCase() : rt;
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    return normTarget === normRoot || normTarget.startsWith(prefix);
  });
}

function buildContextualSnippet(text, rx, firstToken) {
  const flat = redactText(String(text || '').replace(/\s+/g, ' ').trim());
  if (!flat) return '';
  const idx = rx ? flat.search(rx) : (firstToken ? flat.toLowerCase().indexOf(firstToken) : 0);
  const start = Math.max(0, (idx >= 0 ? idx : 0) - 80);
  const end = Math.min(flat.length, start + 220);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

/**
 * Creates a standardized read-only file-backed session adapter.
 */
export function createFileBackedSource({
  id,
  label,
  scopeRoots = [],
  ttlMs = 12000,
  localIndex = null,
  listEngine = 'fs',
  availabilityMode = 'roots', // 'roots' | 'items'
  roleFilterWithoutIndex = true,
  workspaceRootMode = 'sessions', // 'sessions' | 'roots'
  workspaceRootKind = 'session',
  extraHealth = null,
  scanCatalog,
  parseSession,
}) {
  let cache = { ts: 0, lastScanAt: null, items: [], byId: new Map(), truncated: false, skippedCount: 0, parseErrors: [] };

  function getCatalog(force = false) {
    if (availabilityMode === 'roots' && scopeRoots.length === 0) {
      return { ts: 0, lastScanAt: null, items: [], byId: new Map(), truncated: false, skippedCount: 0, parseErrors: [] };
    }
    const now = Date.now();
    if (!force && now - cache.ts < ttlMs && cache.items.length > 0) return cache;

    const scanned = scanCatalog();
    const rawItems = Array.isArray(scanned) ? scanned : (scanned?.items || []);
    const truncated = Boolean(!Array.isArray(scanned) && scanned?.truncated);
    const skippedCount = !Array.isArray(scanned) && Number.isFinite(scanned?.skippedCount) ? scanned.skippedCount : 0;
    const parseErrors = !Array.isArray(scanned) && Array.isArray(scanned?.parseErrors)
      ? scanned.parseErrors.slice(0, 5).map(e => redactText(String(e)))
      : [];

    // Sort newest first, then deduplicate colliding session IDs deterministically
    rawItems.sort((a, b) => {
      const ta = Number(a.updatedAtMs ?? Date.parse(a.updatedAt || '')) || 0;
      const tb = Number(b.updatedAtMs ?? Date.parse(b.updatedAt || '')) || 0;
      if (tb !== ta) return tb - ta;
      return String(b.filePath || '').localeCompare(String(a.filePath || ''));
    });

    const items = [];
    const byId = new Map();
    for (const raw of rawItems) {
      if (!raw || !raw.id) continue;
      const key = String(raw.id);
      if (byId.has(key)) continue;
      const normalized = {
        ...raw,
        id: key,
        title: redactText(String(raw.title || key)),
      };
      items.push(normalized);
      byId.set(key, normalized);
    }

    cache = { ts: now, lastScanAt: new Date(now).toISOString(), items, byId, truncated, skippedCount, parseErrors };
    return cache;
  }

  function safeParseSession(rec) {
    if (!rec || !rec.filePath) return null;
    if (!isPathWithinScopeRoots(rec.filePath, scopeRoots)) return null;
    return parseSession(rec);
  }

  function directScanItems(scanItems, { rx, tokens, role, limit }) {
    const hits = [];
    for (const it of scanItems) {
      const detail = safeParseSession(it);
      if (!detail || !Array.isArray(detail.messages)) continue;
      const msgs = role ? detail.messages.filter(m => m.role === role) : detail.messages;
      let hitMsg = msgs.find(m => {
        const t = m.text || '';
        return rx ? rx.test(t) : tokens.every(tok => t.toLowerCase().includes(tok));
      });
      let titleHit =
        !hitMsg &&
        (!role || role === 'user') &&
        (rx ? rx.test(it.title) : tokens.every(tok => it.title.toLowerCase().includes(tok)));
      if (!hitMsg && !titleHit && !rx && tokens.length > 1) {
        const combinedParts = msgs.map(m => (m.text || '').toLowerCase());
        if (!role || role === 'user') combinedParts.push(String(it.title || '').toLowerCase());
        const combined = combinedParts.join('\n');
        if (tokens.every(tok => combined.includes(tok))) {
          hitMsg = msgs.find(m => tokens.some(tok => (m.text || '').toLowerCase().includes(tok))) || null;
          if (!hitMsg) titleHit = true;
        }
      }
      if (!hitMsg && !titleHit) continue;

      const srcText = hitMsg ? hitMsg.text : it.title;
      const { filePath, sizeBytes, updatedAtMs, ...rest } = it;
      const matchedRole = hitMsg ? (hitMsg.role === 'document' && !role ? undefined : hitMsg.role) : 'title';
      hits.push({
        ...rest,
        ...(rest.group ? { group: redactText(String(rest.group)) } : {}),
        ...(rest.workspace ? { workspace: redactText(String(rest.workspace)) } : {}),
        ...(role ? { role } : matchedRole ? { role: matchedRole } : {}),
        snippet: buildContextualSnippet(srcText, rx, tokens[0] || ''),
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  return {
    id,
    label,
    get capabilities() {
      const indexReady = Boolean(localIndex && (typeof localIndex.isAvailable !== 'function' || localIndex.isAvailable()));
      return {
        fts: indexReady,
        regex: true,
        roleFilter: Boolean(indexReady || roleFilterWithoutIndex),
        groups: true,
        recall: false,
        exportMd: true,
      };
    },

    isAvailable() {
      if (availabilityMode === 'items') {
        return getCatalog().items.length > 0;
      }
      return scopeRoots.length > 0;
    },

    invalidateCache() {
      cache = { ts: 0, lastScanAt: null, items: [], byId: new Map(), truncated: false, skippedCount: 0, parseErrors: [] };
    },

    health() {
      if (availabilityMode === 'roots' && scopeRoots.length === 0) {
        return { ok: false, id, label, available: false, count: 0 };
      }
      const cat = getCatalog();
      const avail = availabilityMode === 'items' ? cat.items.length > 0 : true;
      return {
        ok: avail,
        id,
        label,
        available: avail,
        count: cat.items.length,
        truncated: cat.truncated,
        ...(cat.lastScanAt ? { lastScanAt: cat.lastScanAt } : {}),
        ...(cat.skippedCount > 0 ? { skippedCount: cat.skippedCount } : {}),
        ...(cat.parseErrors.length > 0 ? { recentErrors: cat.parseErrors } : {}),
        ...(typeof extraHealth === 'function' ? extraHealth(cat) : {}),
      };
    },

    listGroups() {
      const counts = new Map();
      for (const it of getCatalog().items) {
        counts.set(it.group, (counts.get(it.group) || 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([gid, count]) => ({ id: gid, label: gid, count }));
    },

    listSessions({ group = '', since = '', until = '', limit = 200 } = {}) {
      const clamped = Math.max(1, Math.min(500, Number(limit) || 200));
      const bounds = parseDateBounds(since, until);
      const cat = getCatalog();
      let items = cat.items;
      if (group) items = items.filter(x => x.group === group);
      if (bounds.active) items = items.filter(x => matchesDateBounds(x, bounds));
      return {
        mode: 'list',
        engine: listEngine,
        truncated: cat.truncated,
        items: items.slice(0, clamped).map(({ filePath, sizeBytes, updatedAtMs, ...rest }) => ({
          ...rest,
          ...(rest.group ? { group: redactText(String(rest.group)) } : {}),
          ...(rest.workspace ? { workspace: redactText(String(rest.workspace)) } : {}),
        })),
      };
    },

    searchSessions({ q = '', group = '', role = '', regex = false, since = '', until = '', limit = 100 } = {}) {
      const query = String(q || '').trim();
      if (!query) return this.listSessions({ group, since, until, limit });
      const clamped = Math.max(1, Math.min(300, Number(limit) || 100));
      const bounds = parseDateBounds(since, until);
      const cat = getCatalog();

      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);

      if (localIndex && !regex) {
        try {
          const syncRes = localIndex.syncSource(id, cat.items, it => safeParseSession(it), { scopeRoots });
          if (syncRes && syncRes.available !== false) {
            const indexed = localIndex.searchSource(id, {
              q: query,
              group,
              role,
              since,
              until,
              limit: clamped,
              scopeRoots,
            });
            if (indexed && Array.isArray(indexed.items)) {
              const hydrated = indexed.items.map(hit => {
                const orig = cat.byId.get(hit.id);
                if (!orig) return hit;
                return {
                  ...hit,
                  ...(orig.relPath !== undefined ? { relPath: orig.relPath } : {}),
                  ...(orig.sizeKB !== undefined ? { sizeKB: orig.sizeKB } : {}),
                  ...(orig.messageCount !== undefined ? { messageCount: orig.messageCount } : {}),
                  createdAt: orig.createdAt,
                  updatedAt: orig.updatedAt,
                };
              });
              const uncoveredIds = new Set([
                ...(Array.isArray(syncRes.skippedIds) ? syncRes.skippedIds : []),
                ...(Array.isArray(syncRes.truncatedIds) ? syncRes.truncatedIds : []),
              ]);
              if (uncoveredIds.size > 0 && hydrated.length < clamped) {
                const seenHitIds = new Set(hydrated.map(h => h.id));
                let extraCandidates = cat.items.filter(it => uncoveredIds.has(it.id) && !seenHitIds.has(it.id));
                if (group) extraCandidates = extraCandidates.filter(x => x.group === group);
                if (bounds.active) extraCandidates = extraCandidates.filter(x => matchesDateBounds(x, bounds));
                if (extraCandidates.length > 0) {
                  const extraHits = directScanItems(extraCandidates, {
                    rx: null,
                    tokens,
                    role,
                    limit: clamped - hydrated.length,
                  });
                  hydrated.push(...extraHits);
                }
              }
              return { mode: 'search', engine: indexed.engine, truncated: cat.truncated, items: hydrated };
            }
          }
        } catch {
          // Fall back to direct file scan if SQLite cache is unavailable, busy, or locked
        }
      }

      const rx = regex ? compileUserRegex(query, 'i') : null;
      let items = cat.items;
      if (group) items = items.filter(x => x.group === group);
      if (bounds.active) items = items.filter(x => matchesDateBounds(x, bounds));

      const hits = directScanItems(items, { rx, tokens, role, limit: clamped });
      return { mode: 'search', engine: regex ? 'regex' : 'scan', truncated: cat.truncated, items: hits };
    },

    getSessionDetail(sid) {
      const rec = getCatalog().byId.get(String(sid || ''));
      if (!rec) return null;
      const detail = safeParseSession(rec);
      if (!detail) return null;
      const { filePath, sizeBytes, updatedAtMs, ...rest } = detail;
      return {
        ...rest,
        title: redactText(String(detail.title || rec.title || rec.id)),
        ...(rest.group ? { group: redactText(String(rest.group)) } : {}),
        ...(rest.workspace ? { workspace: redactText(String(rest.workspace)) } : {}),
      };
    },

    getWorkspaceRoots() {
      if (workspaceRootMode === 'roots') {
        return scopeRoots.map(d => ({ path: d, label: path.basename(d) || d, kind: workspaceRootKind }));
      }
      if (!this.isAvailable()) return [];
      const roots = [];
      for (const it of getCatalog().items) {
        if (it.workspace && path.isAbsolute(it.workspace)) {
          roots.push({ path: it.workspace, label: path.basename(it.workspace) || it.workspace, kind: workspaceRootKind });
        }
      }
      return roots;
    },
  };
}
