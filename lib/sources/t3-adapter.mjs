/**
 * T3 Code SQLite Session Source Adapter (pure Node.js built-in node:sqlite).
 * Read-only access to statev2.sqlite with FTS5 trigram + LIKE/Regex fallback,
 * t3-context:// attachment resolution, and safe workspace root discovery.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseDateBounds } from '../core/date-filter.mjs';
import { resolveCanonicalPath } from '../core/fs-browser.mjs';
import { compileUserRegex, escapeSqlLike } from '../core/query-utils.mjs';
import { redactText } from '../core/redact.mjs';

const REGEX_SCAN_ROW_CAP = 10000;

function appendSqliteDateClauses(colExpr, bounds, clauses, params) {
  if (!bounds || !bounds.active) return;
  const epochMsExpr = `CAST(ROUND(unixepoch(${colExpr}, 'subsec') * 1000) AS INTEGER)`;
  if (bounds.minMs !== null) {
    clauses.push(`${epochMsExpr} >= ?`);
    params.push(bounds.minMs);
  }
  if (bounds.maxMs !== null) {
    clauses.push(`${epochMsExpr} <= ?`);
    params.push(bounds.maxMs);
  }
}

function escapeRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractSnippet(text, query, isRegex = false, ctx = 90) {
  if (!text) return '';
  const flat = String(text).replace(/\s+/g, ' ').trim();
  if (!query) return flat.slice(0, ctx * 2);
  let match = null;
  try {
    const rx = isRegex
      ? new RegExp(query, 'i')
      : new RegExp(
          query.trim().split(/\s+/).filter(Boolean).map(escapeRx).join('|') || escapeRx(query),
          'i',
        );
    match = rx.exec(flat);
  } catch {
    match = null;
  }
  if (!match) return flat.slice(0, ctx * 2);
  const start = Math.max(0, match.index - ctx);
  const end = Math.min(flat.length, match.index + match[0].length + ctx);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

function ftsCanHandle(query) {
  const tokens = String(query || '').trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every(t => [...t].length >= 3);
}

function ftsQuoteQuery(query) {
  const tokens = String(query || '').trim().split(/\s+/).filter(Boolean);
  return tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' AND ');
}

function resolveT3ContextLinks(text, contextJson, dbPath) {
  if (!text || !text.includes('t3-context://') || !contextJson) return text;
  let ctx;
  try {
    ctx = JSON.parse(contextJson);
  } catch {
    return text;
  }
  const records = Array.isArray(ctx?.records) ? ctx.records : null;
  if (!records) return text;
  const attDir = path.join(path.dirname(resolveCanonicalPath(dbPath)), 'attachments');
  if (!fs.existsSync(attDir)) return text;

  const ctxMap = new Map();
  let attFiles = null;
  for (const rec of records) {
    if (!rec || rec.kind !== 'file') continue;
    const cid = rec.contextId || '';
    const aid = rec.attachmentId || '';
    const name = rec.name || '';
    if (!cid || !aid) continue;
    const ext = path.extname(name);
    const candidates = [];
    if (ext) candidates.push(path.join(attDir, `${aid}${ext}`));
    candidates.push(path.join(attDir, aid));
    let resolved = candidates.find(p => {
      try { return fs.statSync(p).isFile(); } catch { return false; }
    });
    if (!resolved) {
      if (attFiles === null) {
        try { attFiles = fs.readdirSync(attDir); } catch { attFiles = []; }
      }
      const found = attFiles.find(f => f.startsWith(`${aid}.`));
      if (found) resolved = path.join(attDir, found);
    }
    if (resolved) {
      const fileUrl = resolved.startsWith('/') ? `file://${resolved}` : `file:///${resolved.replace(/\\/g, '/')}`;
      ctxMap.set(cid, fileUrl);
    }
  }
  if (ctxMap.size === 0) return text;
  return text.replace(/t3-context:\/\/v\d+\/file\/([A-Za-z0-9_.-]+)/g, (full, cid) => ctxMap.get(cid) || full);
}

export function createT3Adapter({ dbPath, includeBrain = true } = {}) {
  function openDb() {
    if (!dbPath || !fs.existsSync(dbPath)) {
      throw new Error(`T3 state database not found: ${dbPath || '(unset)'}`);
    }
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON');
      db.exec('PRAGMA busy_timeout = 5000');
    } catch {}
    return db;
  }

  function withDb(fn) {
    const db = openDb();
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  return {
    id: 't3',
    label: 'T3 Code',
    capabilities: {
      fts: true,
      regex: true,
      roleFilter: true,
      groups: true,
      recall: false,
      exportMd: true,
    },

    isAvailable() {
      return Boolean(dbPath && fs.existsSync(dbPath));
    },

    health() {
      if (!this.isAvailable()) {
        return {
          ok: false,
          id: 't3',
          label: 'T3 Code',
          available: false,
          count: 0,
          error: 'Configured T3 state database unavailable (<t3-db>)',
        };
      }
      try {
        return withDb(db => {
          const row = db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND COALESCE(json_extract(payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
          `).get();
          return { ok: true, id: 't3', label: 'T3 Code', available: true, count: Number(row?.cnt || 0) };
        });
      } catch (err) {
        let msg = redactText(err instanceof Error ? err.message : String(err));
        if (dbPath) {
          const resolvedDb = path.resolve(dbPath);
          msg = msg.split(resolvedDb).join('<t3-db>').split(dbPath).join('<t3-db>');
        }
        return { ok: false, id: 't3', label: 'T3 Code', available: false, count: 0, error: msg };
      }
    },

    listGroups() {
      return withDb(db => {
        const rows = db.prepare(`
          SELECT
            p.project_id,
            p.title,
            p.workspace_root,
            COUNT(t.thread_id) AS thread_count
          FROM projection_projects p
          LEFT JOIN orchestration_v2_projection_threads t
            ON t.project_id = p.project_id
           AND t.deleted_at IS NULL
           AND COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
          WHERE p.deleted_at IS NULL
          GROUP BY p.project_id
          ORDER BY thread_count DESC, p.title ASC
        `).all();
        return rows.map(r => ({
          id: r.title,
          label: r.title,
          count: Number(r.thread_count || 0),
          workspace: r.workspace_root || '',
        }));
      });
    },

    listSessions({ group = '', since = '', until = '', limit = 100 } = {}) {
      const clamped = Math.max(1, Math.min(500, Number(limit) || 100));
      const bounds = parseDateBounds(since, until);
      return withDb(db => {
        const clauses = [
          't.deleted_at IS NULL',
          "COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'",
        ];
        const params = [];
        if (group) {
          clauses.push('(lower(p.title) = lower(?) OR t.project_id = ?)');
          params.push(group, group);
        }
        appendSqliteDateClauses("COALESCE(NULLIF(t.updated_at, ''), t.created_at)", bounds, clauses, params);
        const sql = `
          SELECT
            t.thread_id,
            COALESCE(p.title, 'Unknown') AS project_title,
            COALESCE(p.workspace_root, '') AS workspace_root,
            t.title,
            t.default_provider,
            t.created_at,
            t.updated_at,
            t.archived_at,
            (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_messages m
              WHERE m.thread_id = t.thread_id
                AND m.streaming = 0
                AND (m.role = 'assistant' OR (m.role = 'user' AND COALESCE(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user'))
            ) AS message_count
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id = t.project_id
          WHERE ${clauses.join(' AND ')}
          ORDER BY t.updated_at DESC
          LIMIT ?
        `;
        const rows = db.prepare(sql).all(...params, clamped);
        return {
          mode: 'list',
          engine: 'sqlite',
          truncated: false,
          items: rows.map(r => ({
            id: r.thread_id,
            source: 't3',
            title: redactText(r.title || '(untitled)'),
            group: r.project_title,
            workspace: r.workspace_root || '',
            provider: r.default_provider || '',
            messageCount: Number(r.message_count || 0),
            archived: Boolean(r.archived_at),
            createdAt: r.created_at || '',
            updatedAt: r.updated_at || '',
          })),
        };
      });
    },

    searchSessions({ q = '', group = '', role = '', regex = false, since = '', until = '', limit = 100 } = {}) {
      const query = String(q || '').trim();
      if (!query) return this.listSessions({ group, since, until, limit });
      const clamped = Math.max(1, Math.min(500, Number(limit) || 100));
      const bounds = parseDateBounds(since, until);

      return withDb(db => {
        const filters = [
          't.deleted_at IS NULL',
          'm.streaming = 0',
          "COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'",
        ];
        const params = [];
        if (group) {
          filters.push('(lower(p.title) = lower(?) OR t.project_id = ?)');
          params.push(group, group);
        }
        if (role) {
          filters.push('m.role = ?');
          params.push(role);
        }
        appendSqliteDateClauses("COALESCE(NULLIF(m.created_at, ''), t.updated_at)", bounds, filters, params);

        const hits = [];
        const seenThreads = new Set();
        let engine = 'fts5';
        let truncated = false;

        if (!regex && ftsCanHandle(query)) {
          try {
            const ftsQ = ftsQuoteQuery(query);
            const ftsRowLimit = Math.min(2000, Math.max(clamped * 6, 120));
            const sql = `
              SELECT
                m.message_id,
                m.thread_id,
                t.title AS thread_title,
                COALESCE(p.title, 'Unknown') AS project_title,
                COALESCE(p.workspace_root, '') AS workspace_root,
                t.archived_at,
                m.role,
                m.created_at,
                json_extract(m.payload_json, '$.text') AS text,
                bm25(orchestration_v2_message_search) AS score
              FROM orchestration_v2_message_search
              JOIN orchestration_v2_projection_messages m ON m.rowid = orchestration_v2_message_search.rowid
              JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
              LEFT JOIN projection_projects p ON p.project_id = t.project_id
              WHERE orchestration_v2_message_search MATCH ?
                AND ${filters.join(' AND ')}
                AND (m.role = 'assistant' OR (m.role = 'user' AND COALESCE(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user'))
              ORDER BY score ASC, m.created_at DESC
              LIMIT ?
            `;
            const ftsTokens = query.toLowerCase().split(/\s+/).filter(Boolean);
            const rows = db.prepare(sql).all(ftsQ, ...params, ftsRowLimit);
            for (const r of rows) {
              if (seenThreads.has(r.thread_id)) continue;
              const safeTxt = redactText(r.text || '');
              const safeLow = safeTxt.toLowerCase();
              if (!ftsTokens.every(tok => safeLow.includes(tok))) continue;
              seenThreads.add(r.thread_id);
              hits.push({
                id: r.thread_id,
                source: 't3',
                title: redactText(r.thread_title || '(untitled)'),
                group: r.project_title,
                workspace: r.workspace_root || '',
                role: r.role,
                archived: Boolean(r.archived_at),
                updatedAt: r.created_at || '',
                snippet: extractSnippet(safeTxt, query, false),
              });
              if (hits.length >= clamped) break;
            }
          } catch {
            engine = 'scan';
          }
        } else {
          engine = 'scan';
        }

        if (regex || !ftsCanHandle(query) || engine === 'scan') {
          engine = regex ? 'regex' : 'like-scan';
          const rx = regex ? compileUserRegex(query, 'i') : null;
          const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
          let extraSql = '';
          const extraParams = [];
          if (!regex) {
            for (const tok of tokens) {
              extraSql += " AND lower(COALESCE(json_extract(m.payload_json, '$.text'), '')) LIKE ? ESCAPE '\\'";
              extraParams.push(`%${escapeSqlLike(tok)}%`);
            }
          }
          const sql = `
            SELECT
              m.message_id,
              m.thread_id,
              t.title AS thread_title,
              COALESCE(p.title, 'Unknown') AS project_title,
              COALESCE(p.workspace_root, '') AS workspace_root,
              t.archived_at,
              m.role,
              m.created_at,
              json_extract(m.payload_json, '$.text') AS text
            FROM orchestration_v2_projection_messages m
            JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
            LEFT JOIN projection_projects p ON p.project_id = t.project_id
            WHERE ${filters.join(' AND ')}
              AND (m.role = 'assistant' OR (m.role = 'user' AND COALESCE(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user'))
              ${extraSql}
            ORDER BY m.created_at DESC
            LIMIT ?
          `;
          const scanLimit = regex ? REGEX_SCAN_ROW_CAP : Math.min(2000, Math.max(clamped * 6, 120));
          const rows = db.prepare(sql).all(...params, ...extraParams, scanLimit);
          for (const r of rows) {
            if (seenThreads.has(r.thread_id)) continue;
            const safeTxt = redactText(r.text || '');
            if (rx ? !rx.test(safeTxt) : !tokens.every(tok => safeTxt.toLowerCase().includes(tok))) continue;
            seenThreads.add(r.thread_id);
            hits.push({
              id: r.thread_id,
              source: 't3',
              title: redactText(r.thread_title || '(untitled)'),
              group: r.project_title,
              workspace: r.workspace_root || '',
              role: r.role,
              archived: Boolean(r.archived_at),
              updatedAt: r.created_at || '',
              snippet: extractSnippet(safeTxt, query, Boolean(rx)),
            });
            if (hits.length >= clamped) break;
          }
          if (regex && rows.length >= scanLimit && hits.length < clamped) {
            truncated = true;
          }
        }

        // Title fallback matches (only when not restricted to message role)
        if (!role && hits.length < clamped) {
          const tClauses = [
            't.deleted_at IS NULL',
            "COALESCE(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'",
          ];
          const tParams = [];
          if (group) {
            tClauses.push('(lower(p.title) = lower(?) OR t.project_id = ?)');
            tParams.push(group, group);
          }
          appendSqliteDateClauses("COALESCE(NULLIF(t.updated_at, ''), t.created_at)", bounds, tClauses, tParams);
          const tRows = db.prepare(`
            SELECT t.thread_id, t.title, COALESCE(p.title, 'Unknown') AS project_title,
                   COALESCE(p.workspace_root, '') AS workspace_root, t.archived_at, t.updated_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN projection_projects p ON p.project_id = t.project_id
            WHERE ${tClauses.join(' AND ')}
            ORDER BY t.updated_at DESC
          `).all(...tParams);
          const rx = regex ? compileUserRegex(query, 'i') : null;
          const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
          for (const r of tRows) {
            if (seenThreads.has(r.thread_id)) continue;
            const safeTitle = redactText(r.title || '');
            const ok = rx ? rx.test(safeTitle) : tokens.every(t => safeTitle.toLowerCase().includes(t));
            if (!ok) continue;
            seenThreads.add(r.thread_id);
            hits.push({
              id: r.thread_id,
              source: 't3',
              title: safeTitle || '(untitled)',
              group: r.project_title,
              workspace: r.workspace_root || '',
              role: 'title',
              archived: Boolean(r.archived_at),
              updatedAt: r.updated_at || '',
              snippet: `[title] ${safeTitle}`,
            });
            if (hits.length >= clamped) break;
          }
        }

        return { mode: 'search', engine, truncated, items: hits };
      });
    },

    getSessionDetail(threadId) {
      return withDb(db => {
        const row = db.prepare(`
          SELECT
            t.thread_id,
            t.project_id,
            COALESCE(p.title, 'Unknown') AS project_title,
            COALESCE(p.workspace_root, '') AS workspace_root,
            t.title,
            t.default_provider,
            t.created_at,
            t.updated_at,
            t.archived_at
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.thread_id = ? AND t.deleted_at IS NULL
        `).get(threadId);
        if (!row) return null;

        const msgRows = db.prepare(`
          SELECT
            message_id,
            role,
            created_at,
            streaming,
            COALESCE(json_extract(payload_json, '$.createdBy'), 'user') AS created_by,
            json_extract(payload_json, '$.text') AS text,
            json_extract(payload_json, '$.context') AS context_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ?
          ORDER BY created_at ASC, rowid ASC
        `).all(threadId);

        const messages = [];
        for (const m of msgRows) {
          if (m.streaming) continue;
          if (m.role === 'user' && m.created_by !== 'user') continue;
          const resolved = resolveT3ContextLinks(m.text || '', m.context_json, dbPath);
          if (!resolved.trim()) continue;
          messages.push({
            id: m.message_id,
            role: m.role,
            createdAt: m.created_at || '',
            text: redactText(resolved),
          });
        }

        return {
          id: row.thread_id,
          source: 't3',
          group: row.project_title,
          title: redactText(row.title || '(untitled)'),
          workspace: row.workspace_root || '',
          provider: row.default_provider || '',
          createdAt: row.created_at || '',
          updatedAt: row.updated_at || '',
          archived: Boolean(row.archived_at),
          messages,
        };
      });
    },

    getWorkspaceRoots() {
      if (!this.isAvailable()) return [];
      const roots = [];
      try {
        for (const g of this.listGroups()) {
          if (g.workspace && path.isAbsolute(g.workspace)) roots.push({ path: g.workspace, label: g.label, kind: 'project' });
        }
      } catch {}
      const dbDir = path.dirname(resolveCanonicalPath(dbPath));
      const attDir = path.join(dbDir, 'attachments');
      if (fs.existsSync(attDir)) roots.push({ path: attDir, label: 'T3 Attachments', kind: 'attachments' });
      if (includeBrain) {
        const agyBase = path.join(dbDir, 'providers', 'antigravity');
        try {
          if (fs.existsSync(agyBase)) {
            for (const ent of fs.readdirSync(agyBase, { withFileTypes: true })) {
              if (!ent.isDirectory()) continue;
              const brain = path.join(agyBase, ent.name, 'antigravity-acp', 'brain');
              if (fs.existsSync(brain)) roots.push({ path: brain, label: 'AGY Artifacts', kind: 'artifacts' });
            }
          }
        } catch {}
      }
      return roots;
    },
  };
}
