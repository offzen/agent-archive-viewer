/**
 * Shared deep-module engine for file-backed session and Markdown archive adapters
 * (`markdown`, `claude`, `codex`, `gemini`, `aider`, `opencode`).
 * Centralizes symlink-safe directory traversal with newest-mtime retention under file caps,
 * IGNORE_DIRS filtering, TTL catalog caching (including 0-session negative caching),
 * deterministic secondary-key sorting & pagination, colliding-ID deduplication,
 * title/snippet redaction, scoped LocalSearchIndex sync, and fail-closed regex/token fallback scanning.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { matchesDateBounds, parseDateBounds, safeEpochMs, safeIsoDate } from '../core/date-filter.mjs';
import { isPathWithinRoot, normalizeWindowsDriveLetter, resolveCanonicalPath } from '../core/fs-browser.mjs';
import { compileRegexForCappedField, compileUserRegex } from '../core/query-utils.mjs';
import { cropSearchSnippet, redactSearchText } from '../core/search-snippet.mjs';
import { redactText } from '../core/redact.mjs';
import { isLocalSearchIndex, peekLocalSearchIndexAvailability } from '../core/local-index.mjs';

export { isPathWithinRoot, safeEpochMs, safeIsoDate };

function compareDescStr(a, b) {
  return b < a ? -1 : b > a ? 1 : 0;
}

function normalizeGroupName(val) {
  const clean = redactText(String(val ?? '')).trim();
  return clean || 'default';
}

/**
 * Formats a file error for health/diagnostic output without leaking parent directory paths.
 * @param {string} fp
 * @param {unknown} err
 * @param {string[]} [extraPaths=[]]
 * @returns {string}
 */
export function formatSafeFileError(fp, err, extraPaths = []) {
  const base = path.basename(fp || 'session');
  let detail = err instanceof Error ? err.message : String(err);
  if (fp) {
    const resolved = path.resolve(fp);
    const dir = path.dirname(resolved);
    detail = detail.split(resolved).join(base).split(dir).join('<dir>').split(fp).join(base);
  }
  for (const p of extraPaths) {
    if (!p || typeof p !== 'string') continue;
    const resolved = path.resolve(p);
    const dir = path.dirname(resolved);
    detail = detail.split(resolved).join('<dir>').split(p).join('<dir>').split(dir).join('<dir>');
  }
  return redactText(`${base}: ${detail}`);
}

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
 * Inspects candidate root directories, returning deduplicated canonical directories
 * plus path-masked diagnostics for missing or non-directory paths.
 * @param {string[]} dirs
 * @returns {{ validDirs: string[], rootErrors: string[] }}
 */
export function inspectConfiguredDirs(dirs = []) {
  const validDirs = [];
  const rootErrors = [];
  const seen = new Set();
  for (const raw of Array.isArray(dirs) ? dirs : [dirs]) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const real = resolveCanonicalPath(raw);
      if (!fs.statSync(real).isDirectory()) {
        if (rootErrors.length < 5) {
          rootErrors.push('Configured source path is not a directory (<source-dir>)');
        }
        continue;
      }
      const seenKey = normalizeWindowsDriveLetter(real);
      if (!seen.has(seenKey)) {
        seen.add(seenKey);
        validDirs.push(real);
      }
    } catch (err) {
      if (rootErrors.length < 5) {
        const code = typeof err?.code === 'string' ? ` (${err.code})` : '';
        rootErrors.push(`Configured source directory unavailable${code}: <source-dir>`);
      }
    }
  }
  return { validDirs, rootErrors };
}

/**
 * Resolves and deduplicates existing canonical directory paths.
 * @param {string[]} dirs
 * @returns {string[]}
 */
export function resolveValidDirs(dirs = []) {
  return inspectConfiguredDirs(dirs).validDirs;
}

/**
 * Walks one or more canonical root directories with depth, symlink-cycle, and mtime-ranked file-count guards.
 * When matched files exceed `maxFiles`, retains the newest `maxFiles` files by `(mtimeMs DESC, fullPath DESC)`
 * and exposes remaining older files in `overflowFiles` so `getSessionDetail(sid)` never false-404s.
 * @param {string[]} rootDirs
 * @param {{
 *   matcher: (name: string, fullPath: string, rootDir: string) => boolean,
 *   maxFiles?: number,
 *   maxDepth?: number,
 *   ignoreHiddenDirs?: boolean,
 *   onSkip?: ((fullPath: string, err: unknown, extraPaths?: string[]) => void) | null,
 * }} opts
 * @returns {{
 *   files: Array<{ fullPath: string, rootDir: string }>,
 *   overflowFiles: Array<{ fullPath: string, rootDir: string }>,
 *   truncated: boolean,
 *   skippedCount: number,
 *   skipErrors: string[],
 * }}
 */
export function walkSourceFiles(
  rootDirs,
  {
    matcher,
    maxFiles = 2000,
    maxDepth = 6,
    ignoreHiddenDirs = false,
    maxDiscoveryEntries: customMaxDiscovery,
    onSkip = null,
  } = {},
) {
  const candidates = [];
  const seenFiles = new Set();
  const visitedKey = p => normalizeWindowsDriveLetter(p);
  const effectiveCap = Number.isFinite(maxFiles) && maxFiles > 0 ? Math.trunc(maxFiles) : 2000;
  const maxDiscoveryEntries =
    Number.isFinite(customMaxDiscovery) && customMaxDiscovery > 0
      ? Math.trunc(customMaxDiscovery)
      : Math.max(200_000, effectiveCap * 100);
  let visitedEntries = 0;
  let hitDiscoveryCeiling = false;
  let skippedCount = 0;
  const skipErrors = [];

  function recordWalkSkip(fp, err, extraPaths) {
    skippedCount++;
    const safeMsg = formatSafeFileError(fp, err, extraPaths);
    if (skipErrors.length < 5) skipErrors.push(safeMsg);
    if (typeof onSkip === 'function') onSkip(fp, err, extraPaths);
  }

  for (const rootDir of rootDirs) {
    if (!rootDir) continue;
    let canonicalRoot;
    try {
      canonicalRoot = resolveCanonicalPath(rootDir);
    } catch {
      continue;
    }
    const visitedDirs = new Set([visitedKey(canonicalRoot)]);

    function walk(curDir, depth) {
      if (hitDiscoveryCeiling || depth > maxDepth) return;
      let ents;
      try {
        ents = fs.readdirSync(curDir, { withFileTypes: true });
      } catch (err) {
        if (depth > 0) {
          recordWalkSkip(curDir, err, [rootDir]);
        }
        return;
      }
      for (const ent of ents) {
        visitedEntries++;
        if (visitedEntries > maxDiscoveryEntries) {
          hitDiscoveryCeiling = true;
          break;
        }
        const full = path.join(curDir, ent.name);
        let isDir = ent.isDirectory();
        let isFile = ent.isFile();
        let symlinkStat = null;
        if (ent.isSymbolicLink()) {
          if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
          if (ignoreHiddenDirs && ent.name.startsWith('.')) continue;
          let realTarget = '';
          try {
            realTarget = resolveCanonicalPath(full);
            if (!isPathWithinRoot(realTarget, canonicalRoot)) {
              continue;
            }
            const st = fs.statSync(realTarget);
            symlinkStat = st;
            isDir = st.isDirectory();
            isFile = st.isFile();
            if (isDir) {
              const vk = visitedKey(realTarget);
              if (visitedDirs.has(vk)) continue;
              visitedDirs.add(vk);
            }
          } catch (err) {
            recordWalkSkip(full, err, [realTarget, rootDir]);
            continue;
          }
        }
        if (isDir) {
          if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
          if (ignoreHiddenDirs && ent.name.startsWith('.')) continue;
          walk(full, depth + 1);
        } else if (isFile && matcher(ent.name, full, rootDir)) {
          const fk = visitedKey(full);
          if (!seenFiles.has(fk)) {
            seenFiles.add(fk);
            let st = symlinkStat;
            if (!st) {
              try {
                st = fs.statSync(full);
              } catch (err) {
                recordWalkSkip(full, err, [rootDir]);
                continue;
              }
            }
            const mtimeMs = Number.isFinite(st?.mtimeMs) ? st.mtimeMs : 0;
            candidates.push({ fullPath: full, rootDir, mtimeMs, stat: st });
          }
        }
      }
    }

    walk(rootDir, 0);
  }

  candidates.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return compareDescStr(a.fullPath, b.fullPath);
  });

  const hitCap = hitDiscoveryCeiling || candidates.length > effectiveCap;
  const files = candidates.slice(0, effectiveCap);
  const overflowFiles = candidates.length > effectiveCap
    ? candidates.slice(effectiveCap).map(({ fullPath, rootDir }) => ({ fullPath, rootDir }))
    : [];

  return { files, overflowFiles, truncated: hitCap, discoveryCapped: hitDiscoveryCeiling, skippedCount, skipErrors };
}

function isPathWithinScopeRoots(fp, scopeRoots) {
  if (!fp) return false;
  if (!Array.isArray(scopeRoots) || scopeRoots.length === 0) return true;
  let realTarget;
  try {
    realTarget = resolveCanonicalPath(fp);
  } catch {
    return false;
  }
  return scopeRoots.some(rawRoot => {
    let rt;
    try { rt = resolveCanonicalPath(rawRoot); } catch { rt = path.resolve(rawRoot); }
    return isPathWithinRoot(realTarget, rt);
  });
}

const REGEX_FIELD_CAP = 32 * 1024;

function buildContextualSnippet(text, rx, firstToken) {
  const raw = String(text || '');
  const match = rx?.exec(raw.slice(0, REGEX_FIELD_CAP));
  const display = redactSearchText(raw, match?.index);
  const offset = !rx && firstToken
    ? Math.max(0, display.text.toLowerCase().indexOf(firstToken))
    : display.offset;
  return cropSearchSnippet(display.text, offset);
}

/**
 * Creates a standardized read-only file-backed session adapter.
 */
export function createFileBackedSource({
  id,
  label,
  scopeRoots = [],
  rootErrors = [],
  ttlMs = 12000,
  localIndex = null,
  listEngine = 'fs',
  availabilityMode = 'roots', // 'roots' | 'items'
  roleFilterWithoutIndex = true,
  workspaceRootMode = 'sessions', // 'sessions' | 'roots'
  workspaceRootKind = 'session',
  extraHealth = null,
  summaries,
  scanCatalog,
  parseSession,
}) {
  const emptyCache = () => ({
    ts: 0,
    lastScanAt: null,
    items: [],
    byId: new Map(),
    overflowFiles: [],
    overflowScannedIdx: 0,
    overflowById: new Map(),
    knownWalkPaths: new Set(),
    fallbackInspectedPaths: new Set(),
    discoveryCapped: false,
    fileMatcher: null,
    maxDepth: 6,
    ignoreHiddenDirs: false,
    inspectOverflowItem: null,
    truncated: false,
    skippedCount: 0,
    parseErrors: [],
    skippedPaths: [],
  });
  let cache = emptyCache();
  let managed = false;

  function sanitizeCatalogError(err) {
    let msg = err instanceof Error ? err.message : String(err);
    for (const rt of scopeRoots) {
      if (rt) msg = msg.split(rt).join('<source-dir>');
    }
    return redactText(msg) || 'catalog scan error';
  }

  function normalizeSummaryRecord(raw) {
    if (!raw || !raw.id) return null;
    const key = String(raw.id);
    return {
      ...raw,
      id: key,
      group: normalizeGroupName(raw.group),
      title: redactText(String(raw.title || key)),
    };
  }

  function getCatalog(force = false) {
    if (scopeRoots.length === 0) {
      return emptyCache();
    }
    const now = Date.now();
    if (!force && managed) return cache;
    if (!force && ttlMs > 0 && cache.ts > 0 && now - cache.ts < ttlMs) return cache;

    let scanned;
    try {
      scanned = scanCatalog();
    } catch (err) {
      cache = {
        ...emptyCache(),
        ts: now,
        lastScanAt: safeIsoDate(now),
        skippedCount: 1,
        parseErrors: [sanitizeCatalogError(err)],
      };
      return cache;
    }
    const rawItems = Array.isArray(scanned) ? scanned : (scanned?.items || []);
    const overflowFiles = !Array.isArray(scanned) && Array.isArray(scanned?.overflowFiles) ? scanned.overflowFiles : [];
    const discoveryCapped = Boolean(!Array.isArray(scanned) && scanned?.discoveryCapped);
    const fileMatcher =
      !Array.isArray(scanned) && typeof scanned?.fileMatcher === 'function' ? scanned.fileMatcher : null;
    const maxDepth =
      !Array.isArray(scanned) && Number.isFinite(scanned?.maxDepth) ? Math.trunc(scanned.maxDepth) : 6;
    const ignoreHiddenDirs = Boolean(!Array.isArray(scanned) && scanned?.ignoreHiddenDirs);
    const inspectOverflowItem =
      !Array.isArray(scanned) && typeof scanned?.inspectOverflowItem === 'function' ? scanned.inspectOverflowItem : null;
    const truncated = Boolean(!Array.isArray(scanned) && scanned?.truncated);
    const skippedCount = !Array.isArray(scanned) && Number.isFinite(scanned?.skippedCount) ? scanned.skippedCount : 0;
    const parseErrors = !Array.isArray(scanned) && Array.isArray(scanned?.parseErrors)
      ? scanned.parseErrors.slice(0, 5).map(e => sanitizeCatalogError(e))
      : [];
    const skippedPaths = !Array.isArray(scanned) && Array.isArray(scanned?.skippedPaths) ? scanned.skippedPaths : [];

    // Sort newest first with deterministic unique secondary key (id DESC, filePath DESC)
    rawItems.sort((a, b) => {
      const ta = Number(a.updatedAtMs ?? Date.parse(a.updatedAt || '')) || 0;
      const tb = Number(b.updatedAtMs ?? Date.parse(b.updatedAt || '')) || 0;
      if (tb !== ta) return tb - ta;
      const ia = String(a.id || '');
      const ib = String(b.id || '');
      if (ib !== ia) return compareDescStr(ia, ib);
      return compareDescStr(String(a.filePath || ''), String(b.filePath || ''));
    });

    const items = [];
    const byId = new Map();
    const knownWalkPaths = new Set();
    for (const raw of rawItems) {
      if (raw?.filePath) knownWalkPaths.add(normalizeWindowsDriveLetter(String(raw.filePath)));
      const normalized = normalizeSummaryRecord(raw);
      if (!normalized || byId.has(normalized.id)) continue;
      items.push(normalized);
      byId.set(normalized.id, normalized);
    }
    for (const ov of overflowFiles) {
      if (ov?.fullPath) knownWalkPaths.add(normalizeWindowsDriveLetter(String(ov.fullPath)));
    }
    for (const sp of skippedPaths) {
      const sfp = typeof sp === 'string' ? sp : sp?.filePath;
      if (sfp) knownWalkPaths.add(normalizeWindowsDriveLetter(String(sfp)));
    }

    cache = {
      ts: now,
      lastScanAt: safeIsoDate(now),
      items,
      byId,
      overflowFiles,
      overflowScannedIdx: 0,
      overflowById: new Map(),
      knownWalkPaths,
      fallbackInspectedPaths: new Set(),
      discoveryCapped,
      fileMatcher,
      maxDepth,
      ignoreHiddenDirs,
      inspectOverflowItem,
      truncated,
      skippedCount,
      parseErrors,
      skippedPaths,
    };
    return cache;
  }

  function findContainingRootDir(fp) {
    if (!fp) return '';
    let realTarget;
    try {
      realTarget = resolveCanonicalPath(fp);
    } catch {
      return '';
    }
    let bestRoot = '';
    for (const rawRoot of scopeRoots) {
      let rt;
      try {
        rt = resolveCanonicalPath(rawRoot);
      } catch {
        continue;
      }
      if (isPathWithinRoot(realTarget, rt) && rt.length > bestRoot.length) {
        bestRoot = rt;
      }
    }
    return bestRoot;
  }

  function isOverflowEntryInScope(entry) {
    if (!entry || !entry.fullPath || !entry.rootDir) return false;
    let realFile;
    let realRoot;
    try {
      realFile = resolveCanonicalPath(entry.fullPath);
      realRoot = resolveCanonicalPath(entry.rootDir);
    } catch {
      return false;
    }
    if (!isPathWithinRoot(realFile, realRoot)) return false;
    return isPathWithinScopeRoots(realFile, scopeRoots);
  }

  function inspectScopedOverflowEntry(cat, entry) {
    if (!isOverflowEntryInScope(entry)) return null;
    try {
      const raw = cat.inspectOverflowItem(entry);
      const norm = normalizeSummaryRecord(raw);
      if (norm && !cat.byId.has(norm.id) && !cat.overflowById.has(norm.id)) {
        cat.overflowById.set(norm.id, norm);
      }
      return norm || null;
    } catch {
      return null;
    }
  }

  function isLikelySidFilenameMatch(fp, targetSid) {
    const stem = path.basename(fp, path.extname(fp));
    if (stem === targetSid || stem.includes(targetSid)) return true;
    const pathHash = crypto.createHash('sha1').update(fp).digest('hex').slice(0, 16);
    return pathHash === targetSid;
  }

  function lookupUncatalogedSessionRecord(cat, targetSid) {
    // 1. Check O(1) derived SQLite index metadata hint if available
    if (localIndex && typeof localIndex.lookupCandidatePaths === 'function') {
      const hintedPaths = localIndex.lookupCandidatePaths(id, targetSid, { scopeRoots });
      for (const fp of hintedPaths) {
        const rootDir = findContainingRootDir(fp);
        if (!rootDir) continue;
        if (typeof cat.fileMatcher === 'function' && !cat.fileMatcher(path.basename(fp), fp, rootDir)) {
          continue;
        }
        const norm = inspectScopedOverflowEntry(cat, { fullPath: fp, rootDir });
        if (norm && norm.id === targetSid) return norm;
      }
    }

    if (!cat.discoveryCapped || typeof cat.fileMatcher !== 'function') {
      return null;
    }

    // 2. Scoped fallback walk for files beyond `maxDiscoveryEntries` (skips already-walked paths)
    const deferredEntries = [];
    const maxFallbackEntries = 2_000_000;
    const maxDeferredInspect = 50_000;
    let visited = 0;
    let foundNorm = null;

    for (const rootDir of scopeRoots) {
      if (!rootDir || foundNorm || visited >= maxFallbackEntries) break;
      let canonicalRoot;
      try {
        canonicalRoot = resolveCanonicalPath(rootDir);
      } catch {
        continue;
      }
      const visitedDirs = new Set([normalizeWindowsDriveLetter(canonicalRoot)]);

      function walkFallback(curDir, depth) {
        if (foundNorm || visited >= maxFallbackEntries || depth > cat.maxDepth) return;
        let ents;
        try {
          ents = fs.readdirSync(curDir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of ents) {
          visited++;
          if (foundNorm || visited > maxFallbackEntries) break;
          const full = path.join(curDir, ent.name);
          let isDir = ent.isDirectory();
          let isFile = ent.isFile();
          if (ent.isSymbolicLink()) {
            if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
            if (cat.ignoreHiddenDirs && ent.name.startsWith('.')) continue;
            try {
              const realTarget = resolveCanonicalPath(full);
              if (!isPathWithinRoot(realTarget, canonicalRoot)) continue;
              const st = fs.statSync(realTarget);
              isDir = st.isDirectory();
              isFile = st.isFile();
              if (isDir) {
                const vk = normalizeWindowsDriveLetter(realTarget);
                if (visitedDirs.has(vk)) continue;
                visitedDirs.add(vk);
              }
            } catch {
              continue;
            }
          }
          if (isDir) {
            if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
            if (cat.ignoreHiddenDirs && ent.name.startsWith('.')) continue;
            walkFallback(full, depth + 1);
          } else if (isFile && cat.fileMatcher(ent.name, full, rootDir)) {
            const fk = normalizeWindowsDriveLetter(full);
            if (cat.knownWalkPaths.has(fk) || cat.fallbackInspectedPaths.has(fk)) continue;
            const candidateEntry = { fullPath: full, rootDir, fk };
            if (isLikelySidFilenameMatch(full, targetSid)) {
              const norm = inspectScopedOverflowEntry(cat, candidateEntry);
              cat.fallbackInspectedPaths.add(fk);
              if (norm && norm.id === targetSid) {
                foundNorm = norm;
                return;
              }
            } else if (deferredEntries.length < maxDeferredInspect) {
              deferredEntries.push(candidateEntry);
            }
          }
        }
      }

      walkFallback(rootDir, 0);
    }

    if (foundNorm) return foundNorm;
    for (const entry of deferredEntries) {
      if (cat.fallbackInspectedPaths.has(entry.fk)) continue;
      const norm = inspectScopedOverflowEntry(cat, entry);
      cat.fallbackInspectedPaths.add(entry.fk);
      if (norm && norm.id === targetSid) return norm;
    }
    return cat.overflowById.get(targetSid) || null;
  }

  function resolveOverflowSessionRecord(cat, targetSid) {
    if (!targetSid || !cat.truncated || typeof cat.inspectOverflowItem !== 'function') {
      return null;
    }
    if (cat.overflowById.has(targetSid)) {
      return cat.overflowById.get(targetSid);
    }

    // Fast path: check filename stem or SHA-1 path hash match before scanning remaining overflow files
    for (const entry of cat.overflowFiles) {
      if (isLikelySidFilenameMatch(entry.fullPath, targetSid)) {
        const norm = inspectScopedOverflowEntry(cat, entry);
        if (norm && norm.id === targetSid) return norm;
      }
    }

    while (cat.overflowScannedIdx < cat.overflowFiles.length) {
      const entry = cat.overflowFiles[cat.overflowScannedIdx++];
      const norm = inspectScopedOverflowEntry(cat, entry);
      if (norm && norm.id === targetSid) return norm;
    }
    if (cat.overflowById.has(targetSid)) {
      return cat.overflowById.get(targetSid);
    }
    return lookupUncatalogedSessionRecord(cat, targetSid);
  }

  function safeParseSession(rec) {
    if (!rec || !rec.filePath) return null;
    if (!isPathWithinScopeRoots(rec.filePath, scopeRoots)) return null;
    return parseSession(rec);
  }

  function directScanItems(scanItems, { rx, tokens, role, offset = 0, limit = 100 }) {
    const hits = [];
    let total = 0;
    let regexFieldCapped = false;
    const endIdx = offset + limit;
    const cappedRx = rx ? compileRegexForCappedField(rx) : null;
    const testRegexField = text => {
      const raw = String(text || '');
      if (raw.length > REGEX_FIELD_CAP) {
        regexFieldCapped = true;
        return cappedRx.test(raw.slice(0, REGEX_FIELD_CAP));
      }
      return rx.test(raw);
    };
    for (const it of scanItems) {
      const detail = safeParseSession(it);
      if (!detail || !Array.isArray(detail.messages)) continue;
      const msgs = role ? detail.messages.filter(m => m.role === role) : detail.messages;
      let hitMsg = msgs.find(m => {
        const t = m.text || '';
        return rx ? testRegexField(t) : tokens.every(tok => t.toLowerCase().includes(tok));
      });
      let titleHit =
        !hitMsg &&
        (!role || role === 'user') &&
        (rx ? testRegexField(it.title) : tokens.every(tok => it.title.toLowerCase().includes(tok)));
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

      const matchIdx = total++;
      if (matchIdx < offset || matchIdx >= endIdx) continue;

      const rawSrcText = hitMsg ? hitMsg.text : it.title;
      const isCappedSrc = Boolean(rx && String(rawSrcText || '').length > REGEX_FIELD_CAP);
      const { filePath, sizeBytes, updatedAtMs, mtimeMs, ...rest } = it;
      const matchedRole = hitMsg ? (hitMsg.role === 'document' && !role ? undefined : hitMsg.role) : 'title';
      hits.push({
        ...rest,
        ...(rest.group ? { group: redactText(String(rest.group)) } : {}),
        ...(rest.workspace ? { workspace: redactText(String(rest.workspace)) } : {}),
        ...(role ? { role } : matchedRole ? { role: matchedRole } : {}),
        snippet: buildContextualSnippet(rawSrcText, isCappedSrc ? cappedRx : rx, tokens[0] || ''),
      });
    }
    return { total, items: hits, ...(regexFieldCapped ? { regexFieldCapped: true } : {}) };
  }

  return {
    id,
    label,
    isFileBacked: true,
    summaries,
    catalogTtl: ttlMs,
    exportCatalog() {
      const { fileMatcher, inspectOverflowItem, ...data } = getCatalog();
      return data;
    },
    installCatalog(data) {
      const helpers = data.truncated ? scanCatalog(true) : null;
      if (data.truncated && (typeof helpers?.fileMatcher !== 'function' || typeof helpers.inspectOverflowItem !== 'function')) {
        throw new Error('Missing overflow handlers');
      }
      cache = helpers ? { ...data, ...helpers } : data;
      managed = true;
    },
    get capabilities() {
      let indexReady = false;
      if (isLocalSearchIndex(localIndex)) indexReady = peekLocalSearchIndexAvailability(localIndex);
      return {
        fts: indexReady,
        regex: true,
        roleFilter: Boolean(indexReady || roleFilterWithoutIndex),
        groups: true,
        recall: false,
        exportMd: true,
      };
    },

    isAvailable({ rootsOnly = false } = {}) {
      if (scopeRoots.length === 0) return false;
      if (!rootsOnly && availabilityMode === 'items') {
        const cat = getCatalog();
        return cat.items.length > 0 || cat.skippedCount > 0;
      }
      return true;
    },

    invalidateCache() {
      summaries?.reset();
      cache = emptyCache();
    },

    syncIndex() {
      if (!localIndex || typeof localIndex.syncSource !== 'function') {
        return { available: false, synced: 0, deleted: 0, skipped: 0, total: 0 };
      }
      const cat = getCatalog(true);
      return localIndex.syncSource(
        id,
        cat.items,
        it => safeParseSession(it),
        { scopeRoots, skippedPaths: cat.skippedPaths },
      );
    },

    health() {
      if (scopeRoots.length === 0) {
        const errMsg = rootErrors[0] || 'Configured source directory unavailable: <source-dir>';
        return {
          ok: false,
          id,
          label,
          available: false,
          count: 0,
          error: errMsg,
          ...(rootErrors.length > 0 ? { skippedCount: rootErrors.length, recentErrors: rootErrors.slice(0, 5) } : {}),
        };
      }
      const cat = getCatalog();
      const avail = availabilityMode === 'items' ? (cat.items.length > 0 || cat.skippedCount > 0) : true;
      const totalSkipped = rootErrors.length + cat.skippedCount;
      const combinedErrors = [...rootErrors, ...cat.parseErrors].slice(0, 5);
      return {
        ok: avail,
        id,
        label,
        available: avail,
        count: cat.items.length,
        truncated: cat.truncated,
        ...(cat.lastScanAt ? { lastScanAt: cat.lastScanAt } : {}),
        ...(totalSkipped > 0 ? { skippedCount: totalSkipped } : {}),
        ...(combinedErrors.length > 0 ? { recentErrors: combinedErrors } : {}),
        ...(typeof extraHealth === 'function' ? extraHealth(cat) : {}),
      };
    },

    listWorkspaces: () => getCatalog().items.map(x => x.workspace),

    listGroups() {
      const counts = new Map();
      for (const it of getCatalog().items) {
        const gid = normalizeGroupName(it.group);
        counts.set(gid, (counts.get(gid) || 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([gid, count]) => ({ id: gid, label: gid, count }));
    },

    listSessions({ workspace = '', group = '', since = '', until = '', limit = 200, offset = 0 } = {}) {
      const clamped = Math.max(1, Math.min(500, Number(limit) || 200));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const bounds = parseDateBounds(since, until);
      const cat = getCatalog();
      let items = cat.items;
      if (workspace) items = items.filter(x => x.workspace === workspace);
      if (group) items = items.filter(x => x.group === group);
      if (bounds.active) items = items.filter(x => matchesDateBounds(x, bounds));
      const total = items.length;
      const page = items.slice(safeOffset, safeOffset + clamped);
      return {
        mode: 'list',
        engine: listEngine,
        truncated: cat.truncated,
        offset: safeOffset,
        limit: clamped,
        total,
        hasMore: safeOffset + page.length < total,
        items: page.map(({ filePath, sizeBytes, updatedAtMs, mtimeMs, ...rest }) => ({
          ...rest,
          ...(rest.group ? { group: redactText(String(rest.group)) } : {}),
          ...(rest.workspace ? { workspace: redactText(String(rest.workspace)) } : {}),
        })),
      };
    },

    searchSessions({ q = '', workspace = '', group = '', role = '', regex = false, since = '', until = '', limit = 100, offset = 0 } = {}, isCancelled) {
      const query = String(q || '').trim();
      if (!query) return this.listSessions({ workspace, group, since, until, limit, offset });
      const barrierDir = process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
      if (barrierDir && fs.existsSync(barrierDir)) {
        const enteredPath = path.join(barrierDir, 'entered');
        const releasePath = path.join(barrierDir, 'release');
        try {
          if (!fs.existsSync(releasePath)) {
            fs.writeFileSync(enteredPath, String(process.pid), 'utf8');
            const sab = new Int32Array(new SharedArrayBuffer(4));
            const deadline = Date.now() + 10000;
            while (!fs.existsSync(releasePath) && Date.now() < deadline) {
              Atomics.wait(sab, 0, 0, 15);
            }
          }
        } catch {}
      }
      const clamped = Math.max(1, Math.min(500, Number(limit) || 100));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const bounds = parseDateBounds(since, until);
      const cat = getCatalog();

      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
      let indexFallback = false;
      let degradedReason = null;

      if (localIndex && !regex) {
        try {
          let syncRes = localIndex.syncSource(
            id,
            cat.items,
            it => safeParseSession(it),
            { scopeRoots, skippedPaths: cat.skippedPaths, isCancelled },
          );
          if (isCancelled?.()) return null;
          if (syncRes && syncRes.available !== false) {
            const buildUncovered = sr => [
              ...new Set([
                ...(Array.isArray(sr?.skippedIds) ? sr.skippedIds : []),
                ...(Array.isArray(sr?.truncatedIds) ? sr.truncatedIds : []),
              ]),
            ];
            let uncoveredList = buildUncovered(syncRes);
            const groupItemIds = group || workspace
              ? new Set(cat.items.filter(x => (!group || x.group === group) && (!workspace || x.workspace === workspace)).map(x => String(x.id)))
              : null;
            const buildAllowedFilter = sr => {
              if (Array.isArray(sr?.activeDocKeys)) {
                if (!groupItemIds) return { allowedDocKeys: sr.activeDocKeys, allowedItemIds: null };
                const filteredDocKeys = sr.activeDocKeys.filter(dk => {
                  const c1 = dk.indexOf(':');
                  const c2 = c1 >= 0 ? dk.indexOf(':', c1 + 1) : -1;
                  return c2 >= 0 && groupItemIds.has(dk.slice(c2 + 1));
                });
                return { allowedDocKeys: filteredDocKeys, allowedItemIds: null };
              }
              if (groupItemIds) {
                return { allowedDocKeys: null, allowedItemIds: [...groupItemIds] };
              }
              return {
                allowedDocKeys: null,
                allowedItemIds: cat.truncated ? [...cat.byId.keys()] : null,
              };
            };
            let indexed = localIndex.searchSource(id, {
              q: query,
              group: '',
              role,
              since,
              until,
              limit: clamped,
              offset: safeOffset,
              scopeRoots,
              checkCandidateIds: uncoveredList,
              ...buildAllowedFilter(syncRes),
            });
            if (indexed?.recoveredFromCorrupt) {
              syncRes = localIndex.syncSource(
                id,
                cat.items,
                it => safeParseSession(it),
                { scopeRoots, skippedPaths: cat.skippedPaths, isCancelled },
              );
              if (isCancelled?.()) return null;
              uncoveredList = buildUncovered(syncRes);
              indexed = localIndex.searchSource(id, {
                q: query,
                group: '',
                role,
                since,
                until,
                limit: clamped,
                offset: safeOffset,
                scopeRoots,
                checkCandidateIds: uncoveredList,
                ...buildAllowedFilter(syncRes),
              });
            }
            if (indexed && Array.isArray(indexed.items) && !indexed.recoveredFromCorrupt) {
              const hydrated = indexed.items.map(hit => {
                const orig = cat.byId.get(hit.id);
                if (!orig) {
                  return {
                    ...hit,
                    group: normalizeGroupName(hit.group),
                  };
                }
                return {
                  ...hit,
                  group: normalizeGroupName(orig.group),
                  ...(orig.relPath !== undefined ? { relPath: orig.relPath } : {}),
                  ...(orig.sizeKB !== undefined ? { sizeKB: orig.sizeKB } : {}),
                  ...(orig.messageCount !== undefined ? { messageCount: orig.messageCount } : {}),
                  createdAt: orig.createdAt,
                  updatedAt: orig.updatedAt,
                };
              });
              const indexedTotal = typeof indexed.total === 'number' ? indexed.total : hydrated.length;
              let total = indexedTotal;

              if (isCancelled?.()) return null;
              if (uncoveredList.length > 0) {
                const uncoveredSet = new Set(uncoveredList);
                const alreadyMatchedInIndex = new Set([
                  ...hydrated.map(h => h.id),
                  ...(Array.isArray(indexed.matchedCandidateIds) ? indexed.matchedCandidateIds : []),
                ]);
                let extraCandidates = cat.items.filter(it => uncoveredSet.has(it.id) && !alreadyMatchedInIndex.has(it.id));
                if (workspace) extraCandidates = extraCandidates.filter(x => x.workspace === workspace);
                if (group) extraCandidates = extraCandidates.filter(x => x.group === group);
                if (bounds.active) extraCandidates = extraCandidates.filter(x => matchesDateBounds(x, bounds));
                if (extraCandidates.length > 0) {
                  const needed = Math.max(0, clamped - hydrated.length);
                  const extraOffset = Math.max(0, safeOffset - indexedTotal);
                  const extraScan = directScanItems(extraCandidates, {
                    rx: null,
                    tokens,
                    role,
                    offset: extraOffset,
                    limit: needed > 0 ? needed : 0,
                  });
                  total = indexedTotal + extraScan.total;
                  if (needed > 0 && extraScan.items.length > 0) {
                    hydrated.push(...extraScan.items);
                  }
                }
              }

              return {
                mode: 'search',
                engine: indexed.engine,
                truncated: cat.truncated,
                offset: safeOffset,
                limit: clamped,
                total,
                hasMore: safeOffset + hydrated.length < total,
                items: hydrated,
              };
            }
          }
          indexFallback = true;
          degradedReason = 'Local index unavailable';
        } catch (err) {
          indexFallback = true;
          degradedReason = 'Local index unavailable';
        }
      }

      if (isCancelled?.()) return null;
      const rx = regex ? compileUserRegex(query, 'i') : null;
      let items = cat.items;
      if (workspace) items = items.filter(x => x.workspace === workspace);
      if (group) items = items.filter(x => x.group === group);
      if (bounds.active) items = items.filter(x => matchesDateBounds(x, bounds));

      const scanned = directScanItems(items, { rx, tokens, role, offset: safeOffset, limit: clamped });
      return {
        mode: 'search',
        engine: regex ? 'regex' : 'scan',
        truncated: cat.truncated,
        ...(scanned.regexFieldCapped ? { regexFieldCapped: true } : {}),
        offset: safeOffset,
        limit: clamped,
        total: scanned.total,
        hasMore: safeOffset + scanned.items.length < scanned.total,
        ...(indexFallback ? { indexFallback: true, ...(degradedReason ? { degradedReason } : {}) } : {}),
        items: scanned.items,
      };
    },

    getSessionDetail(sid) {
      const targetSid = String(sid || '');
      const cat = getCatalog();
      const rec = cat.byId.get(targetSid) || resolveOverflowSessionRecord(cat, targetSid);
      if (!rec) return null;
      const detail = safeParseSession(rec);
      if (!detail) return null;
      const { filePath, sizeBytes, updatedAtMs, mtimeMs, ...rest } = detail;
      let indexTruncated = false;
      if (typeof localIndex?.isSessionTruncated === 'function') {
        let liveStat;
        try {
          liveStat = fs.statSync(rec.filePath);
        } catch (err) {
          // Without live metadata, the cached index badge cannot be confirmed.
        }
        if (liveStat?.isFile()) {
          indexTruncated = Boolean(localIndex.isSessionTruncated(id, {
            ...rec,
            mtimeMs: liveStat.mtimeMs,
            sizeBytes: liveStat.size,
          }, { scopeRoots }));
        }
      }
      return {
        ...rest,
        indexTruncated,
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
