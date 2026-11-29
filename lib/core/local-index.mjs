/**
 * Zero-dependency Derived Local SQLite FTS5 Search Index (`node:sqlite`).
 * Incrementally indexes file-backed session & Markdown sources by `(source, scope, item_id, mtime_ms, size_bytes)`
 * using SQLite FTS5 `trigram` (BM25 ranking for >=3-char CJK/ASCII terms + escaped LIKE fallback for 1-2 char terms).
 * Deduplicates colliding item IDs, pushes `scopeRoots` directly into SQLite `WHERE` clauses so shared cache DBs
 * never crowd out active directories, and degrades gracefully if the cache directory is read-only.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseDateBounds } from './date-filter.mjs';
import { isPathWithinRoot, normalizeWindowsDriveLetter, resolveCanonicalPath } from './fs-browser.mjs';
import { escapeSqlLike } from './query-utils.mjs';
import { redactText } from './redact.mjs';

const MAX_INDEXED_FIELD_CHARS = 512 * 1024;
const MAX_RECENT_ERRORS = 5;

/**
 * Probes whether the current Node.js runtime's built-in `node:sqlite` supports FTS5 + trigram.
 * @returns {{ ok: boolean, sqlite: boolean, fts5: boolean, error: string | null }}
 */
export function probeSqliteFts5() {
  let db = null;
  let sqliteReady = false;
  try {
    db = new DatabaseSync(':memory:');
    sqliteReady = true;
    db.exec("CREATE VIRTUAL TABLE _probe_fts USING fts5(body, tokenize = 'trigram')");
    return { ok: true, sqlite: true, fts5: true, error: null };
  } catch (err) {
    const msg = redactText(err instanceof Error ? err.message : String(err));
    return { ok: false, sqlite: sqliteReady, fts5: false, error: msg };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function escapeRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeSnippet(text, query, ctx = 95) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (!query) return flat.slice(0, ctx * 2);
  const pattern = query.trim().split(/\s+/).filter(Boolean).map(escapeRx).join('|');
  if (!pattern) return flat.slice(0, ctx * 2);
  const m = new RegExp(pattern, 'i').exec(flat);
  if (!m) return flat.slice(0, ctx * 2);
  const start = Math.max(0, m.index - ctx);
  const end = Math.min(flat.length, m.index + m[0].length + ctx);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

function canUseTrigramFts(tokens) {
  return tokens.length > 0 && tokens.every(tok => [...tok].length >= 3);
}

function buildTrigramMatchExpr(tokens, role = '') {
  return tokens
    .map(tok => {
      const q = `"${tok.replace(/"/g, '""')}"`;
      if (role === 'user') return `({title user_text} : ${q})`;
      if (role === 'assistant') return `(assistant_text : ${q})`;
      return q;
    })
    .join(' AND ');
}

function canonicalOrResolvedPath(rawPath) {
  const s = String(rawPath || '');
  if (!s) return '';
  try {
    return normalizeWindowsDriveLetter(resolveCanonicalPath(s));
  } catch {
    return normalizeWindowsDriveLetter(path.resolve(s));
  }
}

function normalizeScopeRoots(scopeRoots = []) {
  if (!Array.isArray(scopeRoots) || scopeRoots.length === 0) return [];
  const out = [];
  for (const r of scopeRoots) {
    if (!r || typeof r !== 'string') continue;
    out.push(canonicalOrResolvedPath(r));
  }
  return [...new Set(out)].sort();
}

function rootPrefix(rt) {
  return rt.endsWith(path.sep) ? rt : rt + path.sep;
}

function computeRootKey(filePath, normRoots) {
  const target = normalizeWindowsDriveLetter(String(filePath || ''));
  let bestRoot = '';
  for (const rt of normRoots) {
    if (isPathWithinRoot(target, rt) && rt.length > bestRoot.length) {
      bestRoot = rt;
    }
  }
  const rawBasis = bestRoot || path.dirname(target) || 'global';
  const basis = normalizeWindowsDriveLetter(rawBasis);
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 10);
}

function isWithinScopeRoots(filePath, normalizedRoots) {
  if (!normalizedRoots.length) return true;
  const target = String(filePath || '');
  return normalizedRoots.some(rt => isPathWithinRoot(target, rt));
}

function buildScopeSql(normRoots, col = 'm.file_path') {
  if (!normRoots.length) return { sql: '', params: [] };
  const clauses = [];
  const params = [];
  const isWin = process.platform === 'win32';
  for (const rt of normRoots) {
    const normRt = normalizeWindowsDriveLetter(rt);
    const prefix = rootPrefix(normRt);
    if (isWin && /^[A-Za-z]:/.test(normRt)) {
      const colExpr = `(upper(substr(${col}, 1, 2)) || substr(${col}, 3))`;
      clauses.push(`(${colExpr} = ? OR substr(${colExpr}, 1, length(?)) = ?)`);
      params.push(normRt, prefix, prefix);
    } else {
      clauses.push(`(${col} = ? OR substr(${col}, 1, length(?)) = ?)`);
      params.push(normRt, prefix, prefix);
    }
  }
  return { sql: `AND (${clauses.join(' OR ')})`, params };
}

/**
 * Creates a derived incremental SQLite FTS5 trigram index instance.
 * @param {{ dbPath?: string }} [opts]
 */
export function createLocalSearchIndex({ dbPath = '' } = {}) {
  if (!dbPath) return null;

  let db = null;
  let closed = false;
  let unavailable = false;
  let initError = null;
  let globalSyncError = null;
  let searchError = null;
  const sourceSyncErrors = new Map();
  let fts5Supported = null;
  let lastSyncAt = null;
  const sourceStats = new Map();

  function firstSourceSyncError() {
    for (const errMsg of sourceSyncErrors.values()) {
      if (errMsg) return errMsg;
    }
    return null;
  }

  function getDegradedReason() {
    return initError || globalSyncError || firstSourceSyncError() || searchError || null;
  }

  function sanitizeIndexError(err) {
    let msg = err instanceof Error ? err.message : String(err);
    if (dbPath && dbPath !== ':memory:') {
      const resolved = path.resolve(dbPath);
      const dir = path.dirname(resolved);
      msg = msg.split(resolved).join('<index-db>');
      msg = msg.split(dir).join('<index-dir>');
      if (dbPath !== resolved) msg = msg.split(dbPath).join('<index-db>');
    }
    return redactText(msg) || 'SQLite local index unavailable';
  }

  function handleDbRuntimeError(err, stage = 'sync', sourceId = '') {
    const msg = sanitizeIndexError(err);
    if (stage === 'search') searchError = msg;
    else if (stage === 'init') initError = msg;
    else if (sourceId) sourceSyncErrors.set(String(sourceId), msg);
    else globalSyncError = msg;
    if (/fts5|no such module/i.test(msg)) {
      fts5Supported = false;
      unavailable = true;
    }
    const code = typeof err?.errcode === 'number' ? (err.errcode & 0xff) : null;
    const isFatal =
      unavailable ||
      (code !== null && [8, 10, 11, 13, 14, 26].includes(code)) ||
      /readonly|malformed|corrupt|not a database|notadb|unable to open|disk i\/o|database or disk is full/i.test(msg);
    if (isFatal) {
      unavailable = true;
      initError = initError || msg;
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
    }
    return msg;
  }

  function ensureDb() {
    if (closed || unavailable) return null;
    if (db) return db;
    try {
      if (dbPath !== ':memory:') {
        const dir = path.dirname(path.resolve(dbPath));
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      db = new DatabaseSync(dbPath);
      if (dbPath !== ':memory:') {
        try { fs.chmodSync(dbPath, 0o600); } catch {}
      }
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
      `);

      const fastUv = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
      const fastMetaCols = fastUv >= 3 ? db.prepare("PRAGMA table_info('index_meta')").all() : [];
      const fastFtsCols = fastUv >= 3 ? db.prepare("PRAGMA table_info('index_fts')").all() : [];
      const schemaReady =
        fastUv >= 3 &&
        fastMetaCols.some(c => c.name === 'updated_ms') &&
        fastMetaCols.some(c => c.name === 'is_truncated') &&
        fastFtsCols.some(c => c.name === 'doc_text');

      if (!schemaReady) {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec(`
            CREATE TABLE IF NOT EXISTS index_meta (
              doc_key TEXT PRIMARY KEY,
              source TEXT NOT NULL,
              item_id TEXT NOT NULL,
              file_path TEXT NOT NULL,
              mtime_ms INTEGER NOT NULL,
              updated_ms INTEGER NOT NULL DEFAULT 0,
              size_bytes INTEGER NOT NULL,
              title TEXT NOT NULL,
              group_name TEXT NOT NULL,
              workspace TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              fts_rowid INTEGER NOT NULL,
              is_truncated INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_meta_source_mtime ON index_meta(source, mtime_ms DESC);

            CREATE VIRTUAL TABLE IF NOT EXISTS index_fts USING fts5(
              title,
              user_text,
              assistant_text,
              doc_text,
              tokenize = 'trigram'
            );
          `);
          const ftsCols = db.prepare("PRAGMA table_info('index_fts')").all();
          if (ftsCols.length > 0 && !ftsCols.some(c => c.name === 'doc_text')) {
            db.exec(`
              DROP TABLE index_fts;
              DELETE FROM index_meta;
              CREATE VIRTUAL TABLE index_fts USING fts5(
                title,
                user_text,
                assistant_text,
                doc_text,
                tokenize = 'trigram'
              );
            `);
          }
          const metaCols = db.prepare("PRAGMA table_info('index_meta')").all();
          if (!metaCols.some(c => c.name === 'updated_ms')) {
            db.exec('ALTER TABLE index_meta ADD COLUMN updated_ms INTEGER NOT NULL DEFAULT 0');
          }
          const addedTruncatedCol = !metaCols.some(c => c.name === 'is_truncated');
          if (addedTruncatedCol) {
            db.exec('ALTER TABLE index_meta ADD COLUMN is_truncated INTEGER NOT NULL DEFAULT 0');
          }
          db.exec('CREATE INDEX IF NOT EXISTS idx_meta_source_updated ON index_meta(source, updated_ms DESC)');

          const uvRow = db.prepare('PRAGMA user_version').get();
          const currentUv = Number(uvRow?.user_version || 0);
          if (addedTruncatedCol || currentUv < 3) {
            // Rebuild legacy v0.3.0 / pre-v3 index rows cleanly so UTF-16 surrogate-pair
            // capped records get exact `is_truncated` flags and redacted metadata on next sync.
            db.exec('DELETE FROM index_fts; DELETE FROM index_meta; PRAGMA user_version = 3;');
          }
          db.exec('COMMIT');
        } catch (migErr) {
          try { db.exec('ROLLBACK'); } catch {}
          throw migErr;
        }
      }
      fts5Supported = true;
      initError = null;
      return db;
    } catch (err) {
      unavailable = true;
      initError = sanitizeIndexError(err);
      if (/fts5|no such module/i.test(initError)) {
        fts5Supported = false;
      }
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
      return null;
    }
  }

  return {
    dbPath,

    isAvailable() {
      return Boolean(ensureDb()) && !getDegradedReason();
    },

    syncSource(sourceId, catalogItems, extractMessagesFn, { scopeRoots = [], skippedPaths = [] } = {}) {
      const conn = ensureDb();
      if (!conn || !Array.isArray(catalogItems)) {
        return { available: false, reason: getDegradedReason(), synced: 0, skipped: 0, skippedIds: [], truncatedIds: [], total: 0 };
      }

      const srcKey = String(sourceId || '__global__');
      const normRoots = normalizeScopeRoots(scopeRoots);
      const skippedInfoByPath = new Map();
      if (Array.isArray(skippedPaths)) {
        for (const sp of skippedPaths) {
          const isExplicitString = typeof sp === 'string';
          const rawFp = isExplicitString ? sp : sp?.filePath;
          if (!rawFp || typeof rawFp !== 'string') continue;
          const normFp = canonicalOrResolvedPath(rawFp);
          if (!normFp) continue;
          const hasFiniteMtime =
            !isExplicitString &&
            sp !== null &&
            typeof sp === 'object' &&
            typeof sp.mtimeMs === 'number' &&
            Number.isFinite(sp.mtimeMs);
          const skipMtime = hasFiniteMtime ? Math.round(sp.mtimeMs) : null;
          // Treat missing/null mtimeMs (or 0 without explicit statOk) as a transient statSync failure
          const isStatError = !isExplicitString && (skipMtime === null || (skipMtime === 0 && !sp?.statOk));
          const prevInfo = skippedInfoByPath.get(normFp) || {
            explicit: false,
            statFailed: false,
            maxMtimeMs: null,
          };
          if (isExplicitString) prevInfo.explicit = true;
          else if (isStatError) prevInfo.statFailed = true;
          else if (prevInfo.maxMtimeMs === null || skipMtime > prevInfo.maxMtimeMs) {
            prevInfo.maxMtimeMs = skipMtime;
          }
          skippedInfoByPath.set(normFp, prevInfo);
        }
      }

      let existingRows;
      try {
        // Optimistic pre-lock snapshot excludes `fts_rowid` so stale pre-lock rowids can never be used
        existingRows = conn
          .prepare('SELECT doc_key, file_path, mtime_ms, size_bytes, is_truncated FROM index_meta WHERE source = ?')
          .all(sourceId);
      } catch (err) {
        const msg = handleDbRuntimeError(err, 'sync', srcKey);
        return { available: false, reason: msg, synced: 0, skipped: 0, skippedIds: [], truncatedIds: [], total: 0 };
      }

      const existing = new Map(existingRows.map(r => [r.doc_key, r]));
      const seenEntries = new Map();
      const seenMtimeByPath = new Map();
      const preExistingTruncatedIds = new Set();
      const candidatesToExtract = [];

      for (const it of catalogItems) {
        if (!it || !it.id || !it.filePath) continue;
        const realFp = canonicalOrResolvedPath(it.filePath);
        if (!isWithinScopeRoots(realFp, normRoots)) continue;
        const rootKey = computeRootKey(realFp, normRoots);
        const docKey = `${sourceId}:${rootKey}:${it.id}`;
        if (seenEntries.has(docKey)) continue;
        const mtimeMs = Math.round(Number(it.mtimeMs ?? it.updatedAtMs ?? 0));
        const sizeBytes = Math.round(Number(it.sizeBytes ?? (it.sizeKB || 0) * 1024));
        const entry = { it, realFp, docKey, mtimeMs, sizeBytes };
        seenEntries.set(docKey, entry);
        const prevSeenMtime = seenMtimeByPath.get(realFp);
        if (prevSeenMtime === undefined || mtimeMs > prevSeenMtime) {
          seenMtimeByPath.set(realFp, mtimeMs);
        }
        const prev = existing.get(docKey);
        if (prev && prev.mtime_ms === mtimeMs && prev.size_bytes === sizeBytes && prev.file_path === realFp) {
          if (Number(prev.is_truncated || 0) === 1) preExistingTruncatedIds.add(String(it.id));
          continue;
        }
        candidatesToExtract.push(entry);
      }

      function isFileConfirmedMissing(fp) {
        if (!fp) return true;
        try {
          fs.statSync(fp);
          return false;
        } catch (err) {
          return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
        }
      }

      function isUnchangedSincePreRead(row) {
        const pre = existing.get(row.doc_key);
        return (
          Boolean(pre) &&
          Number(row.mtime_ms) === Number(pre.mtime_ms) &&
          Number(row.size_bytes) === Number(pre.size_bytes) &&
          row.file_path === pre.file_path
        );
      }

      function shouldDeleteUnseenRow(row) {
        const fp = normalizeWindowsDriveLetter(String(row.file_path || ''));
        if (isFileConfirmedMissing(fp)) return true;
        const unchangedSincePreRead = isUnchangedSincePreRead(row);
        const rowMtime = Number(row.mtime_ms ?? 0);
        const skipInfo = skippedInfoByPath.get(fp);
        if (skipInfo) {
          if (skipInfo.explicit && unchangedSincePreRead) return true;
          if (
            skipInfo.maxMtimeMs !== null &&
            rowMtime <= skipInfo.maxMtimeMs &&
            (unchangedSincePreRead || rowMtime === skipInfo.maxMtimeMs)
          ) {
            return true;
          }
        }
        const seenMtime = seenMtimeByPath.get(fp);
        if (
          seenMtime !== undefined &&
          rowMtime <= seenMtime &&
          (unchangedSincePreRead || rowMtime === seenMtime)
        ) {
          return true;
        }
        return false;
      }

      const hasStaleDeletes = existingRows.some(
        r => !seenEntries.has(r.doc_key) && isWithinScopeRoots(r.file_path, normRoots) && shouldDeleteUnseenRow(r),
      );
      const syncTs = new Date().toISOString();
      if (candidatesToExtract.length === 0 && !hasStaleDeletes) {
        if (sourceSyncErrors.has(srcKey)) {
          try {
            conn.prepare('SELECT rowid FROM index_fts LIMIT 1').get();
            sourceSyncErrors.delete(srcKey);
          } catch (err) {
            const msg = handleDbRuntimeError(err, 'sync', srcKey);
            return {
              available: false,
              reason: msg,
              synced: 0,
              deleted: 0,
              skipped: 0,
              skippedIds: [],
              truncatedIds: [...preExistingTruncatedIds],
              total: seenEntries.size,
            };
          }
        }
        lastSyncAt = syncTs;
        sourceStats.set(sourceId, {
          synced: 0,
          deleted: 0,
          skipped: 0,
          total: seenEntries.size,
          lastSyncAt: syncTs,
          recentErrors: [],
        });
        return {
          available: true,
          synced: 0,
          deleted: 0,
          skipped: 0,
          skippedIds: [],
          truncatedIds: [...preExistingTruncatedIds],
          total: seenEntries.size,
        };
      }

      let skipped = 0;
      const skippedIds = [];
      const recentErrors = [];
      const extractedByKey = new Map();
      const skippedMtimeByKey = new Map();

      function extractOne(entry) {
        let doc = null;
        try {
          doc = extractMessagesFn(entry.it);
        } catch (err) {
          doc = null;
          if (recentErrors.length < MAX_RECENT_ERRORS) {
            const label = path.basename(entry.realFp || String(entry.it.id || 'item'));
            recentErrors.push(redactText(`${label}: ${err instanceof Error ? err.message : String(err)}`));
          }
        }
        if (!doc) {
          skipped++;
          skippedIds.push(String(entry.it.id));
          skippedMtimeByKey.set(entry.docKey, entry.mtimeMs);
          return;
        }
        const userParts = [];
        const asstParts = [];
        const docParts = [];
        if (Array.isArray(doc.messages)) {
          for (const m of doc.messages) {
            if (!m || !m.text) continue;
            if (m.role === 'user') userParts.push(m.text);
            else if (m.role === 'document') docParts.push(m.text);
            else asstParts.push(m.text);
          }
        } else {
          if (doc.userText) userParts.push(doc.userText);
          if (doc.assistantText) asstParts.push(doc.assistantText);
          if (doc.docText) docParts.push(doc.docText);
        }
        const parsedUpdated = Date.parse(entry.it.updatedAt || entry.it.createdAt || '');
        const updatedMs = Number.isNaN(parsedUpdated) ? entry.mtimeMs : Math.round(parsedUpdated);
        const userFull = redactText(userParts.join('\n'));
        const asstFull = redactText(asstParts.join('\n'));
        const docFull = redactText(docParts.join('\n'));
        const isTruncated =
          userFull.length > MAX_INDEXED_FIELD_CHARS ||
          asstFull.length > MAX_INDEXED_FIELD_CHARS ||
          docFull.length > MAX_INDEXED_FIELD_CHARS;
        extractedByKey.set(entry.docKey, {
          ...entry,
          updatedMs,
          isTruncated,
          title: redactText(String(entry.it.title || entry.it.id)),
          userText: userFull.slice(0, MAX_INDEXED_FIELD_CHARS),
          assistantText: asstFull.slice(0, MAX_INDEXED_FIELD_CHARS),
          docText: docFull.slice(0, MAX_INDEXED_FIELD_CHARS),
        });
      }

      for (const entry of candidatesToExtract) {
        extractOne(entry);
      }

      let syncedCount = 0;
      let deletedCount = 0;
      const committedTruncatedIds = new Set();

      try {
        const selectLiveMeta = conn.prepare(
          'SELECT doc_key, file_path, mtime_ms, size_bytes, fts_rowid, is_truncated FROM index_meta WHERE source = ?',
        );
        const delFts = conn.prepare('DELETE FROM index_fts WHERE rowid = ?');
        const delMeta = conn.prepare('DELETE FROM index_meta WHERE doc_key = ?');
        const insFts = conn.prepare('INSERT INTO index_fts(title, user_text, assistant_text, doc_text) VALUES (?, ?, ?, ?)');
        const upsertMeta = conn.prepare(`
          INSERT OR REPLACE INTO index_meta(
            doc_key, source, item_id, file_path, mtime_ms, updated_ms, size_bytes,
            title, group_name, workspace, updated_at, fts_rowid, is_truncated
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        conn.exec('BEGIN IMMEDIATE');
        try {
          // Re-read authoritative metadata (`fts_rowid`, `mtime_ms`, `size_bytes`) inside `BEGIN IMMEDIATE`
          const liveRows = selectLiveMeta.all(sourceId);
          const liveMap = new Map(liveRows.map(r => [r.doc_key, r]));

          // If any item skipped by the optimistic pre-read was concurrently invalidated/deleted, extract it now
          for (const [docKey, entry] of seenEntries.entries()) {
            if (extractedByKey.has(docKey) || skippedMtimeByKey.has(docKey)) continue;
            const live = liveMap.get(docKey);
            if (
              live &&
              live.mtime_ms === entry.mtimeMs &&
              live.size_bytes === entry.sizeBytes &&
              live.file_path === entry.realFp
            ) {
              if (Number(live.is_truncated || 0) === 1) committedTruncatedIds.add(String(entry.it.id));
              continue;
            }
            extractOne(entry);
          }

          // Delete stale in-scope rows strictly via their live `fts_rowid` only when deleted/skipped on disk
          for (const live of liveRows) {
            if (
              !seenEntries.has(live.doc_key) &&
              isWithinScopeRoots(live.file_path, normRoots) &&
              shouldDeleteUnseenRow(live)
            ) {
              delFts.run(live.fts_rowid);
              delMeta.run(live.doc_key);
              liveMap.delete(live.doc_key);
              deletedCount++;
            }
          }

          // Delete live rows whose source file became unreadable/unparseable on this scan
          for (const [docKey, skipMtime] of skippedMtimeByKey.entries()) {
            const live = liveMap.get(docKey);
            if (!live) continue;
            const pre = existing.get(docKey);
            const unchangedSincePreRead =
              Boolean(pre) &&
              live.mtime_ms === pre.mtime_ms &&
              live.size_bytes === pre.size_bytes &&
              live.file_path === pre.file_path;
            if (unchangedSincePreRead || live.mtime_ms <= skipMtime) {
              delFts.run(live.fts_rowid);
              delMeta.run(docKey);
              liveMap.delete(docKey);
              deletedCount++;
            }
          }

          // Upsert extracted documents using ONLY live `fts_rowid` from inside `BEGIN IMMEDIATE`
          for (const rec of extractedByKey.values()) {
            const live = liveMap.get(rec.docKey);
            if (live) {
              const pre = existing.get(rec.docKey);
              const liveChangedConcurrently =
                !pre ||
                live.mtime_ms !== pre.mtime_ms ||
                live.size_bytes !== pre.size_bytes ||
                live.file_path !== pre.file_path;
              if (
                (live.mtime_ms === rec.mtimeMs &&
                  live.size_bytes === rec.sizeBytes &&
                  live.file_path === rec.realFp) ||
                (liveChangedConcurrently && live.mtime_ms > rec.mtimeMs)
              ) {
                if (Number(live.is_truncated || 0) === 1) committedTruncatedIds.add(String(rec.it.id));
                continue;
              }
              if (live.fts_rowid !== null && live.fts_rowid !== undefined) {
                delFts.run(live.fts_rowid);
              }
            }
            const res = insFts.run(rec.title, rec.userText, rec.assistantText, rec.docText);
            const ftsRowid = Number(res.lastInsertRowid);
            upsertMeta.run(
              rec.docKey,
              sourceId,
              String(rec.it.id),
              rec.realFp,
              rec.mtimeMs,
              rec.updatedMs,
              rec.sizeBytes,
              rec.title,
              redactText(String(rec.it.group || '')),
              redactText(String(rec.it.workspace || '')),
              String(rec.it.updatedAt || ''),
              ftsRowid,
              rec.isTruncated ? 1 : 0,
            );
            syncedCount++;
            if (rec.isTruncated) committedTruncatedIds.add(String(rec.it.id));
          }
          conn.exec('COMMIT');
        } catch (err) {
          try { conn.exec('ROLLBACK'); } catch {}
          throw err;
        }
      } catch (err) {
        const msg = handleDbRuntimeError(err, 'sync', srcKey);
        return {
          available: false,
          reason: msg,
          synced: 0,
          deleted: 0,
          skipped,
          skippedIds,
          truncatedIds: [...preExistingTruncatedIds],
          total: seenEntries.size,
        };
      }

      sourceSyncErrors.delete(srcKey);
      globalSyncError = null;
      lastSyncAt = syncTs;
      sourceStats.set(sourceId, {
        synced: syncedCount,
        deleted: deletedCount,
        skipped,
        total: seenEntries.size,
        lastSyncAt: syncTs,
        recentErrors,
      });
      return {
        available: true,
        synced: syncedCount,
        deleted: deletedCount,
        skipped,
        skippedIds,
        truncatedIds: [...committedTruncatedIds],
        total: seenEntries.size,
      };
    },

    searchSource(sourceId, { q = '', group = '', role = '', since = '', until = '', limit = 100, scopeRoots = [] } = {}) {
      const conn = ensureDb();
      if (!conn) return null;
      const query = String(q || '').trim();
      if (!query) return { engine: 'local-fts5', items: [] };

      const clamped = Math.max(1, Math.min(300, Number(limit) || 100));
      const normRoots = normalizeScopeRoots(scopeRoots);
      const scopeFilter = buildScopeSql(normRoots, 'm.file_path');
      const tokens = query.split(/\s+/).filter(Boolean);
      const bounds = parseDateBounds(since, until);
      const dateSql = [
        bounds.minMs !== null ? 'AND m.updated_ms >= ?' : '',
        bounds.maxMs !== null ? 'AND m.updated_ms <= ?' : '',
      ].filter(Boolean).join(' ');
      const dateParams = [
        ...(bounds.minMs !== null ? [bounds.minMs] : []),
        ...(bounds.maxMs !== null ? [bounds.maxMs] : []),
      ];

      try {
        if (canUseTrigramFts(tokens)) {
          const matchExpr = buildTrigramMatchExpr(tokens, role);
          const sql = `
            SELECT
              m.item_id AS id,
              m.file_path AS filePath,
              m.title,
              m.group_name AS grp,
              m.workspace,
              m.updated_at AS updatedAt,
              bm25(index_fts, 3.0, 1.5, 1.0, 1.0) AS rankScore,
              snippet(index_fts, -1, '', '', ' … ', 28) AS snip
            FROM index_fts
            JOIN index_meta m ON m.fts_rowid = index_fts.rowid
            WHERE index_fts MATCH ?
              AND m.source = ?
              ${group ? 'AND m.group_name = ?' : ''}
              ${dateSql}
              ${scopeFilter.sql}
            ORDER BY rankScore ASC, m.updated_ms DESC
            LIMIT ?
          `;
          const params = [
            matchExpr,
            sourceId,
            ...(group ? [group] : []),
            ...dateParams,
            ...scopeFilter.params,
            clamped,
          ];
          const rows = conn.prepare(sql).all(...params);
          searchError = null;
          return {
            engine: 'local-fts5',
            items: rows.map(r => ({
              id: r.id,
              source: sourceId,
              title: redactText(r.title),
              group: redactText(r.grp || ''),
              workspace: redactText(r.workspace || ''),
              ...(role ? { role } : {}),
              updatedAt: r.updatedAt,
              score: Number(r.rankScore || 0),
              snippet: redactText(String(r.snip || '').replace(/\s+/g, ' ').trim()),
            })),
          };
        }

        // Short CJK / 1-2 char token fallback using SQLite LIKE with explicit ESCAPE '\'
        const colExpr =
          role === 'user'
            ? "(f.title || ' ' || f.user_text)"
            : role === 'assistant'
              ? 'f.assistant_text'
              : "(f.title || ' ' || f.user_text || ' ' || f.assistant_text || ' ' || f.doc_text)";
        const likeClauses = tokens.map(() => `${colExpr} LIKE ? ESCAPE '\\'`).join(' AND ');
        const sql = `
          SELECT
            m.item_id AS id,
            m.file_path AS filePath,
            m.title,
            m.group_name AS grp,
            m.workspace,
            m.updated_at AS updatedAt,
            ${colExpr} AS bodyText
          FROM index_meta m
          JOIN index_fts f ON f.rowid = m.fts_rowid
          WHERE m.source = ?
            ${group ? 'AND m.group_name = ?' : ''}
            ${dateSql}
            ${scopeFilter.sql}
            AND (${likeClauses})
          ORDER BY m.updated_ms DESC
          LIMIT ?
        `;
        const params = [
          sourceId,
          ...(group ? [group] : []),
          ...dateParams,
          ...scopeFilter.params,
          ...tokens.map(t => `%${escapeSqlLike(t)}%`),
          clamped,
        ];
        const rows = conn.prepare(sql).all(...params);
        searchError = null;
        return {
          engine: 'local-like',
          items: rows.map(r => ({
            id: r.id,
            source: sourceId,
            title: redactText(r.title),
            group: redactText(r.grp || ''),
            workspace: redactText(r.workspace || ''),
            ...(role ? { role } : {}),
            updatedAt: r.updatedAt,
            snippet: redactText(makeSnippet(r.bodyText, query)),
          })),
        };
      } catch (err) {
        handleDbRuntimeError(err, 'search');
        return null;
      }
    },

    stats() {
      const conn = ensureDb();
      const sourcesObj = Object.fromEntries(sourceStats.entries());
      if (!conn) {
        return {
          ok: false,
          available: false,
          fts5Supported: fts5Supported === false ? false : null,
          dbPath,
          indexedDocs: 0,
          lastSyncAt,
          degradedReason: getDegradedReason(),
          sources: sourcesObj,
        };
      }
      let indexedDocs = 0;
      try {
        const row = conn.prepare('SELECT COUNT(*) AS cnt FROM index_meta').get();
        indexedDocs = Number(row?.cnt || 0);
        globalSyncError = null;
      } catch (err) {
        handleDbRuntimeError(err, 'sync');
        return {
          ok: false,
          available: false,
          fts5Supported: fts5Supported === false ? false : null,
          dbPath,
          indexedDocs: 0,
          lastSyncAt,
          degradedReason: getDegradedReason(),
          sources: sourcesObj,
        };
      }
      const reason = getDegradedReason();
      const healthy = !reason;
      return {
        ok: healthy,
        available: healthy,
        fts5Supported: true,
        dbPath,
        indexedDocs,
        lastSyncAt,
        degradedReason: reason,
        sources: sourcesObj,
      };
    },

    clear() {
      const conn = ensureDb();
      if (!conn) return;
      try {
        conn.exec('BEGIN IMMEDIATE; DELETE FROM index_fts; DELETE FROM index_meta; COMMIT;');
        globalSyncError = null;
        sourceSyncErrors.clear();
        searchError = null;
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch {}
        handleDbRuntimeError(err, 'sync');
      }
    },

    close() {
      closed = true;
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
    },
  };
}
