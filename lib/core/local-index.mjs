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

function normalizeScopeRoots(scopeRoots = []) {
  if (!Array.isArray(scopeRoots) || scopeRoots.length === 0) return [];
  const out = [];
  for (const r of scopeRoots) {
    if (!r || typeof r !== 'string') continue;
    try {
      out.push(fs.realpathSync(r));
    } catch {
      out.push(path.resolve(r));
    }
  }
  return [...new Set(out)].sort();
}

function rootPrefix(rt) {
  return rt.endsWith(path.sep) ? rt : rt + path.sep;
}

function computeRootKey(filePath, normRoots) {
  const target = String(filePath || '');
  let bestRoot = '';
  for (const rt of normRoots) {
    const sepPrefix = rootPrefix(rt);
    if ((target === rt || target.startsWith(sepPrefix)) && rt.length > bestRoot.length) {
      bestRoot = rt;
    }
  }
  const basis = bestRoot || path.dirname(target) || 'global';
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 10);
}

function isWithinScopeRoots(filePath, normalizedRoots) {
  if (!normalizedRoots.length) return true;
  const target = String(filePath || '');
  const isWin = process.platform === 'win32';
  const normTarget = isWin ? target.toLowerCase() : target;
  return normalizedRoots.some(rt => {
    const normRt = isWin ? rt.toLowerCase() : rt;
    return normTarget === normRt || normTarget.startsWith(rootPrefix(normRt));
  });
}

function buildScopeSql(normRoots, col = 'm.file_path') {
  if (!normRoots.length) return { sql: '', params: [] };
  const clauses = [];
  const params = [];
  const isWin = process.platform === 'win32';
  for (const rt of normRoots) {
    const prefix = rootPrefix(rt);
    if (isWin) {
      clauses.push(`(lower(${col}) = lower(?) OR lower(substr(${col}, 1, length(?))) = lower(?))`);
      params.push(rt, prefix, prefix);
    } else {
      clauses.push(`(${col} = ? OR substr(${col}, 1, length(?)) = ?)`);
      params.push(rt, prefix, prefix);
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
  let lastError = null;
  let fts5Supported = null;
  let lastSyncAt = null;
  const sourceStats = new Map();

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

  function handleDbRuntimeError(err) {
    const msg = sanitizeIndexError(err);
    lastError = msg;
    const code = typeof err?.errcode === 'number' ? (err.errcode & 0xff) : null;
    const isFatal =
      (code !== null && [8, 10, 11, 13, 14, 26].includes(code)) ||
      /readonly|malformed|corrupt|not a database|notadb|unable to open|disk i\/o|database or disk is full/i.test(msg);
    if (isFatal) {
      unavailable = true;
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
          fts_rowid INTEGER NOT NULL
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
      if (!metaCols.some(c => c.name === 'is_truncated')) {
        db.exec('ALTER TABLE index_meta ADD COLUMN is_truncated INTEGER NOT NULL DEFAULT 0');
        db.exec(`
          UPDATE index_meta
          SET is_truncated = 1
          WHERE fts_rowid IN (
            SELECT rowid FROM index_fts
            WHERE length(user_text) >= ${MAX_INDEXED_FIELD_CHARS}
               OR length(assistant_text) >= ${MAX_INDEXED_FIELD_CHARS}
               OR length(doc_text) >= ${MAX_INDEXED_FIELD_CHARS}
          )
        `);
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_meta_source_updated ON index_meta(source, updated_ms DESC)');
      const missingTs = db.prepare('SELECT doc_key, updated_at, mtime_ms FROM index_meta WHERE updated_ms = 0').all();
      if (missingTs.length > 0) {
        const upd = db.prepare('UPDATE index_meta SET updated_ms = ? WHERE doc_key = ?');
        for (const r of missingTs) {
          const parsed = Date.parse(r.updated_at || '');
          upd.run(Number.isNaN(parsed) ? Number(r.mtime_ms || 0) : parsed, r.doc_key);
        }
      }
      const uvRow = db.prepare('PRAGMA user_version').get();
      if (Number(uvRow?.user_version || 0) < 2) {
        const existingMeta = db.prepare('SELECT doc_key, group_name, workspace FROM index_meta').all();
        const updRed = db.prepare('UPDATE index_meta SET group_name = ?, workspace = ? WHERE doc_key = ?');
        for (const r of existingMeta) {
          const safeGrp = redactText(String(r.group_name || ''));
          const safeWs = redactText(String(r.workspace || ''));
          if (safeGrp !== r.group_name || safeWs !== r.workspace) {
            updRed.run(safeGrp, safeWs, r.doc_key);
          }
        }
        db.exec('PRAGMA user_version = 2');
      }
      fts5Supported = true;
      lastError = null;
      return db;
    } catch (err) {
      unavailable = true;
      lastError = sanitizeIndexError(err);
      if (/fts5|no such module/i.test(lastError)) {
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
      return Boolean(ensureDb());
    },

    syncSource(sourceId, catalogItems, extractMessagesFn, { scopeRoots = [] } = {}) {
      const conn = ensureDb();
      if (!conn || !Array.isArray(catalogItems)) {
        return { available: false, reason: lastError, synced: 0, skipped: 0, skippedIds: [], truncatedIds: [], total: 0 };
      }

      const normRoots = normalizeScopeRoots(scopeRoots);

      const existingRows = conn
        .prepare('SELECT doc_key, item_id, file_path, mtime_ms, size_bytes, fts_rowid, is_truncated FROM index_meta WHERE source = ?')
        .all(sourceId);
      const existing = new Map(existingRows.map(r => [r.doc_key, r]));
      const seenKeys = new Set();
      const committedTruncatedIds = new Set();

      const toUpsert = [];
      for (const it of catalogItems) {
        if (!it || !it.id || !it.filePath) continue;
        let realFp = String(it.filePath);
        try { realFp = fs.realpathSync(realFp); } catch { realFp = path.resolve(realFp); }
        if (!isWithinScopeRoots(realFp, normRoots)) continue;
        const rootKey = computeRootKey(realFp, normRoots);
        const docKey = `${sourceId}:${rootKey}:${it.id}`;
        if (seenKeys.has(docKey)) continue;
        seenKeys.add(docKey);
        const mtimeMs = Math.round(Number(it.updatedAtMs || 0));
        const sizeBytes = Math.round(Number(it.sizeBytes ?? (it.sizeKB || 0) * 1024));
        const prev = existing.get(docKey);
        if (prev && prev.mtime_ms === mtimeMs && prev.size_bytes === sizeBytes && prev.file_path === realFp) {
          if (Number(prev.is_truncated || 0) === 1) committedTruncatedIds.add(String(it.id));
          continue;
        }
        toUpsert.push({ it, realFp, docKey, mtimeMs, sizeBytes, prevRowid: prev?.fts_rowid ?? null });
      }

      const toDelete = existingRows.filter(
        r => !seenKeys.has(r.doc_key) && isWithinScopeRoots(r.file_path, normRoots),
      );
      const syncTs = new Date().toISOString();
      if (toUpsert.length === 0 && toDelete.length === 0) {
        lastError = null;
        lastSyncAt = syncTs;
        sourceStats.set(sourceId, {
          synced: 0,
          deleted: 0,
          skipped: 0,
          total: seenKeys.size,
          lastSyncAt: syncTs,
          recentErrors: [],
        });
        return {
          available: true,
          synced: 0,
          deleted: 0,
          skipped: 0,
          skippedIds: [],
          truncatedIds: [...committedTruncatedIds],
          total: seenKeys.size,
        };
      }

      const delFts = conn.prepare('DELETE FROM index_fts WHERE rowid = ?');
      const delMeta = conn.prepare('DELETE FROM index_meta WHERE doc_key = ?');
      const insFts = conn.prepare('INSERT INTO index_fts(title, user_text, assistant_text, doc_text) VALUES (?, ?, ?, ?)');
      const upsertMeta = conn.prepare(`
        INSERT OR REPLACE INTO index_meta(
          doc_key, source, item_id, file_path, mtime_ms, updated_ms, size_bytes,
          title, group_name, workspace, updated_at, fts_rowid, is_truncated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const extracted = [];
      let skipped = 0;
      const skippedIds = [];
      const recentErrors = [];
      for (const entry of toUpsert) {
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
          if (entry.prevRowid !== null && entry.prevRowid !== undefined) {
            toDelete.push({ doc_key: entry.docKey, fts_rowid: entry.prevRowid });
          }
          continue;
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
        extracted.push({
          ...entry,
          updatedMs,
          isTruncated,
          title: redactText(String(entry.it.title || entry.it.id)),
          userText: userFull.slice(0, MAX_INDEXED_FIELD_CHARS),
          assistantText: asstFull.slice(0, MAX_INDEXED_FIELD_CHARS),
          docText: docFull.slice(0, MAX_INDEXED_FIELD_CHARS),
        });
      }

      try {
        conn.exec('BEGIN IMMEDIATE');
        try {
          for (const old of toDelete) {
            delFts.run(old.fts_rowid);
            delMeta.run(old.doc_key);
          }
          for (const rec of extracted) {
            const curPrev = conn.prepare('SELECT fts_rowid FROM index_meta WHERE doc_key = ?').get(rec.docKey);
            const oldRowid = curPrev?.fts_rowid ?? rec.prevRowid;
            if (oldRowid !== null && oldRowid !== undefined) {
              delFts.run(oldRowid);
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
          }
          conn.exec('COMMIT');
        } catch (err) {
          try { conn.exec('ROLLBACK'); } catch {}
          throw err;
        }
      } catch (err) {
        const msg = handleDbRuntimeError(err);
        return {
          available: false,
          reason: msg,
          synced: 0,
          deleted: 0,
          skipped,
          skippedIds,
          truncatedIds: [...committedTruncatedIds],
          total: seenKeys.size,
        };
      }

      for (const rec of extracted) {
        if (rec.isTruncated) committedTruncatedIds.add(String(rec.it.id));
      }

      lastError = null;
      lastSyncAt = syncTs;
      sourceStats.set(sourceId, {
        synced: extracted.length,
        deleted: toDelete.length,
        skipped,
        total: seenKeys.size,
        lastSyncAt: syncTs,
        recentErrors,
      });
      return {
        available: true,
        synced: extracted.length,
        deleted: toDelete.length,
        skipped,
        skippedIds,
        truncatedIds: [...committedTruncatedIds],
        total: seenKeys.size,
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
        handleDbRuntimeError(err);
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
          degradedReason: lastError,
          sources: sourcesObj,
        };
      }
      let indexedDocs = 0;
      try {
        const row = conn.prepare('SELECT COUNT(*) AS cnt FROM index_meta').get();
        indexedDocs = Number(row?.cnt || 0);
      } catch (err) {
        handleDbRuntimeError(err);
        return {
          ok: false,
          available: false,
          fts5Supported: fts5Supported === false ? false : null,
          dbPath,
          indexedDocs: 0,
          lastSyncAt,
          degradedReason: lastError,
          sources: sourcesObj,
        };
      }
      return {
        ok: true,
        available: true,
        fts5Supported: true,
        dbPath,
        indexedDocs,
        lastSyncAt,
        degradedReason: lastError,
        sources: sourcesObj,
      };
    },

    clear() {
      const conn = ensureDb();
      if (!conn) return;
      conn.exec('DELETE FROM index_fts; DELETE FROM index_meta;');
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
