/**
 * T3 Code SQLite Session Source Adapter (pure Node.js built-in node:sqlite).
 * Read-only access to statev2.sqlite with FTS5 trigram + LIKE/Regex fallback,
 * deterministic pagination (`offset`, `limit`, `total`, `hasMore`),
 * t3-context:// attachment resolution, and safe workspace root discovery.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseDateBounds } from '../core/date-filter.mjs';
import { resolveCanonicalPath } from '../core/fs-browser.mjs';
import { compileRegexForCappedField, compileUserRegex, escapeSqlLike } from '../core/query-utils.mjs';
import { cropSearchSnippet, redactSearchText } from '../core/search-snippet.mjs';
import { redactText } from '../core/redact.mjs';

const REGEX_SCAN_ROW_CAP = 10000;
const FTS_SCAN_ROW_CAP = 10000;
// Cached source health (R3.4): /api/health reports the last count, computed outside requests
// with no lock wait.
const HEALTH_REFRESH_BUSY_TIMEOUT_MS = 0;
const ACTIVE_RUN_STATUS_SQL_LIST = "('queued', 'preparing', 'starting', 'running', 'waiting')";
const ACTIVE_RUN_PRIORITY = { waiting: 0, running: 1, starting: 2, preparing: 3, queued: 4 };
const ACTIVE_STATE_PRIORITY = { waiting: 0, running: 1, queued: 2 };
const DEFAULT_STALE_AFTER_MS = 30 * 60 * 1000;

function hasTable(db, name) {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return Boolean(row);
}

function hasColumn(db, tableName, colName) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return cols.some(c => c.name === colName);
  } catch {
    return false;
  }
}

const SQL_WS_CHARS = 'char(32, 9, 10, 13, 12, 11)';

function sqlTrimWs(expr) {
  return `trim(${expr}, ${SQL_WS_CHARS})`;
}

function sqlJsonExtract(colExpr, jsonPath) {
  return `CASE WHEN json_valid(${colExpr}) THEN json_extract(${colExpr}, '${jsonPath}') ELSE NULL END`;
}

function sqlJsonType(colExpr, jsonPath) {
  return `CASE WHEN json_valid(${colExpr}) THEN json_type(${colExpr}, '${jsonPath}') ELSE NULL END`;
}

function sqlSettledAtExpr(colExpr) {
  const satType = sqlJsonType(colExpr, '$.settledAt');
  const satVal = sqlJsonExtract(colExpr, '$.settledAt');
  return `CASE WHEN ${satType} = 'text' AND ${sqlTrimWs(satVal)} <> '' THEN ${satVal} ELSE '' END`;
}

function sqlIsSettledExpr(colExpr) {
  const ovType = sqlJsonType(colExpr, '$.settledOverride');
  const ovVal = sqlJsonExtract(colExpr, '$.settledOverride');
  const ovNorm = `lower(${sqlTrimWs(ovVal)})`;
  const satType = sqlJsonType(colExpr, '$.settledAt');
  const satVal = sqlJsonExtract(colExpr, '$.settledAt');
  return `(
    CASE
      WHEN ${ovType} = 'false' THEN 0
      WHEN ${ovType} = 'true' THEN 1
      WHEN ${ovType} IN ('integer', 'real') THEN CASE WHEN ${ovVal} = 0 THEN 0 ELSE 1 END
      WHEN ${ovType} = 'text' AND ${ovNorm} IN ('active', 'unsettled', 'false', '0', 'no') THEN 0
      WHEN ${ovType} = 'text' AND ${ovNorm} IN ('settled', 'true', '1', 'yes') THEN 1
      WHEN ${satType} = 'text' AND ${sqlTrimWs(satVal)} <> '' THEN 1
      ELSE 0
    END
  )`;
}

function sqlProjectBucketExpr(projAlias = 'p') {
  return `COALESCE(NULLIF(${sqlTrimWs(`${projAlias}.title`)}, ''), 'Unknown')`;
}

function queryT3GroupBuckets(db, { excludeSettled = false } = {}) {
  const relExpr = sqlJsonExtract('t.payload_json', '$.lineage.relationshipToParent');
  const bucketExpr = sqlProjectBucketExpr('p');
  const settledClause = excludeSettled ? `AND (${sqlIsSettledExpr('t.payload_json')}) = 0` : '';
  const rows = db
    .prepare(`
      SELECT
        p.project_id AS project_id,
        ${bucketExpr} AS group_title,
        COALESCE(p.workspace_root, '') AS workspace_root,
        COUNT(t.thread_id) AS thread_count
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p
        ON p.project_id = t.project_id
       AND p.deleted_at IS NULL
      WHERE t.deleted_at IS NULL
        AND COALESCE(${relExpr}, '') <> 'subagent'
        ${settledClause}
      GROUP BY p.project_id
      HAVING COUNT(t.thread_id) > 0
      ORDER BY thread_count DESC, group_title ASC
    `)
    .all();

  const byKey = new Map();
  for (const r of rows) {
    const safeTitle = redactStr(r.group_title) || 'Unknown';
    const key = safeTitle.toLowerCase();
    const cnt = Number(r.thread_count || 0);
    const ws = redactStr(r.workspace_root || '');
    let bucket = byKey.get(key);
    if (bucket) {
      bucket.count += cnt;
      if (!bucket.workspace && ws) bucket.workspace = ws;
    } else {
      bucket = {
        id: safeTitle,
        label: safeTitle,
        count: cnt,
        workspace: ws,
        projectIds: [],
        includeOrphan: false,
      };
      byKey.set(key, bucket);
    }
    if (r.project_id === null || r.project_id === undefined) {
      bucket.includeOrphan = true;
    } else {
      bucket.projectIds.push(r.project_id);
    }
  }
  return byKey;
}

function appendT3GroupFilter(
  db,
  group,
  clauses,
  params,
  { projAlias = 'p', threadAlias = 't', excludeSettled = false, buckets = null } = {},
) {
  if (!group) return;
  const gLower = String(group).toLowerCase();
  let bucket = null;
  try {
    const map = buckets || queryT3GroupBuckets(db, { excludeSettled });
    bucket = map.get(gLower) || null;
  } catch {}
  if (bucket && (bucket.projectIds.length > 0 || bucket.includeOrphan)) {
    const sub = [];
    if (bucket.projectIds.length > 0) {
      sub.push(`${projAlias}.project_id IN (${bucket.projectIds.map(() => '?').join(', ')})`);
      params.push(...bucket.projectIds);
    }
    if (bucket.includeOrphan) {
      sub.push(`${projAlias}.project_id IS NULL`);
    }
    clauses.push(`(${sub.join(' OR ')})`);
    return;
  }
  if (gLower === 'unknown') {
    clauses.push(
      `(${projAlias}.project_id IS NULL OR ${sqlTrimWs(`${projAlias}.title`)} = '' OR lower(${sqlTrimWs(`${projAlias}.title`)}) = 'unknown')`,
    );
    return;
  }
  clauses.push(`(${threadAlias}.project_id = ?)`);
  params.push(group);
}

function buildActivityTsExpr(threadAlias = 't') {
  return `COALESCE(
    (
      SELECT MAX(NULLIF(m.created_at, ''))
      FROM orchestration_v2_projection_messages m
      WHERE m.thread_id = ${threadAlias}.thread_id
        AND m.streaming = 0
        AND (
          m.role = 'assistant'
          OR (m.role = 'user' AND COALESCE(${sqlJsonExtract('m.payload_json', '$.createdBy')}, 'user') = 'user')
        )
    ),
    NULLIF(${threadAlias}.created_at, ''),
    ${threadAlias}.updated_at
  )`;
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function redactStr(val) {
  if (val === null || val === undefined) return '';
  return redactText(String(val));
}

function maxIsoTimestamp(...candidates) {
  let bestStr = '';
  let bestMs = -Infinity;
  for (const c of candidates) {
    if (!c || typeof c !== 'string') continue;
    const ms = Date.parse(c);
    if (Number.isFinite(ms)) {
      if (ms > bestMs) {
        bestMs = ms;
        bestStr = c;
      }
    } else if (!bestStr) {
      bestStr = c;
    }
  }
  return { iso: bestStr, ms: Number.isFinite(bestMs) ? bestMs : 0 };
}

function turnItemIcon(type) {
  const t = String(type || '').toLowerCase();
  if (t.includes('error') || t.includes('fail')) return '⚠';
  if (t === 'reasoning' || t.includes('think')) return '🧠';
  if (t === 'todo_list' || t.includes('todo') || t === 'plan') return '📋';
  if (t === 'user_input_request' || t === 'secret_request' || t.includes('approval')) return '⏸';
  if (t === 'file_change' || t.includes('edit') || t.includes('write')) return '📝';
  if (t === 'file_search' || t.includes('search') || t.includes('grep')) return '🔍';
  if (t === 'subagent' || t === 'agent' || t === 'task') return '🤖';
  return '🔧';
}

function formatTurnItemSummary(item) {
  const p = safeParseJson(item?.payload_json);
  const raw =
    p.title ||
    p.label ||
    p.summary ||
    p.command ||
    p.toolName ||
    p.name ||
    p.path ||
    p.filePath ||
    p.query ||
    p.message ||
    p.error ||
    p.text ||
    item?.type ||
    'step';
  const redactedFirst = redactText(String(raw));
  const flat = redactText(redactedFirst.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim());
  const clipped = flat.length > 120 ? flat.slice(0, 117) + '...' : flat;
  return `${turnItemIcon(item?.type)} ${clipped}`.trim();
}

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

const REGEX_FIELD_CAP = 32 * 1024;
const TITLE_SNIPPET_PREFIX = '[title] ';

function extractSnippet(text, query, isRegex = false, maxWidth = 220) {
  if (!text) return '';
  const ctx = 90;
  const raw = String(text);
  let match = null;
  try {
    const rx = isRegex
      ? (query instanceof RegExp ? query : new RegExp(query, 'i'))
      : new RegExp(
          query.trim().split(/\s+/).filter(Boolean).map(escapeRx).join('|') || escapeRx(query),
          'i',
        );
    if (query) match = rx.exec(isRegex ? raw.slice(0, REGEX_FIELD_CAP) : raw);
  } catch {
    match = null;
  }
  const display = redactSearchText(raw, match?.index);
  if (!match) return display.text.slice(0, ctx * 2);
  return cropSearchSnippet(display.text, display.offset, ctx, Math.min(maxWidth, ctx * 2 + match[0].length));
}

function ftsCanHandle(query) {
  const tokens = String(query || '').trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every(t => [...t].length >= 3);
}

function ftsQuoteQuery(query) {
  const tokens = String(query || '').trim().split(/\s+/).filter(Boolean);
  return tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' AND ');
}

function resolveT3ContextLinks(text, contextVal, dbPath, attachmentsDir = '') {
  if (!text || !text.includes('t3-context://') || !contextVal) return text;
  let ctx = null;
  if (typeof contextVal === 'string') {
    try {
      ctx = JSON.parse(contextVal);
    } catch {
      return text;
    }
  } else if (typeof contextVal === 'object') {
    ctx = contextVal;
  }
  const records = Array.isArray(ctx?.records) ? ctx.records : null;
  if (!records) return text;
  const attDir = attachmentsDir
    ? path.resolve(attachmentsDir)
    : path.join(path.dirname(resolveCanonicalPath(dbPath)), 'attachments');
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

export function createT3Adapter({ dbPath, attachmentsDir = '', includeBrain = true, scanRowCap = null } = {}) {
  const normalizedScanCap =
    scanRowCap !== null &&
    scanRowCap !== undefined &&
    Number.isInteger(Number(scanRowCap)) &&
    Number(scanRowCap) > 0
      ? Number(scanRowCap)
      : null;
  function sanitizeT3ErrorMessage(err) {
    let msg = redactText(err instanceof Error ? err.message : String(err));
    if (dbPath) {
      const resolvedDb = path.resolve(dbPath);
      const dbDir = path.dirname(resolvedDb);
      msg = msg
        .split(resolvedDb)
        .join('<t3-db>')
        .split(dbPath)
        .join('<t3-db>')
        .split(dbDir)
        .join('<t3-dir>');
      try {
        const realDb = resolveCanonicalPath(dbPath);
        msg = msg
          .split(realDb)
          .join('<t3-db>')
          .split(path.dirname(realDb))
          .join('<t3-dir>');
      } catch {}
    }
    return redactText(msg) || 'Configured T3 state database unavailable (<t3-db>)';
  }

  function openDb() {
    if (!dbPath || !fs.existsSync(dbPath)) {
      throw new Error('Configured T3 state database unavailable (<t3-db>)');
    }
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON');
      db.exec('PRAGMA busy_timeout = 5000');
    } catch {}
    return db;
  }

  function withDb(fn) {
    let db = null;
    try {
      db = openDb();
      return fn(db);
    } catch (err) {
      const clean = new Error(sanitizeT3ErrorMessage(err));
      if (err && typeof err === 'object' && 'code' in err) clean.code = err.code;
      throw clean;
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  function queryThreadTurnItems(db, threadId, runId, hasTurnItems, hasTurnItemRunId) {
    if (!hasTurnItems) return [];
    const skipMsgTypes = "AND type NOT IN ('user_message', 'assistant_message', 'checkpoint')";
    if (runId && hasTurnItemRunId) {
      return db.prepare(`
        SELECT turn_item_id, type, status, updated_at, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ? AND run_id = ? ${skipMsgTypes}
        ORDER BY ordinal DESC, updated_at DESC
        LIMIT 5
      `).all(threadId, runId);
    }
    return db.prepare(`
      SELECT turn_item_id, type, status, updated_at, payload_json
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ? ${skipMsgTypes}
      ORDER BY ordinal DESC, updated_at DESC
      LIMIT 5
    `).all(threadId);
  }

  function resolveThreadPendingState(db, threadId, primaryRun, hasTurnItems, hasTurnItemRunId, hasRuntimeReqs) {
    let pendingReq = null;
    if (hasRuntimeReqs) {
      pendingReq = db.prepare(`
        SELECT kind, created_at, payload_json
        FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = ? AND status = 'pending'
        ORDER BY created_at DESC
        LIMIT 1
      `).get(threadId) || null;
    }
    let pendingTurnItem = null;
    if (!pendingReq && hasTurnItems) {
      if (hasTurnItemRunId && primaryRun.run_id) {
        pendingTurnItem = db.prepare(`
          SELECT type, updated_at
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ?
            AND run_id = ?
            AND type IN ('user_input_request', 'secret_request')
            AND status IN ('pending', 'running', 'waiting')
          ORDER BY ordinal DESC, updated_at DESC
          LIMIT 1
        `).get(threadId, primaryRun.run_id) || null;
      } else {
        pendingTurnItem = db.prepare(`
          SELECT type, updated_at
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ?
            AND type IN ('user_input_request', 'secret_request')
            AND status IN ('pending', 'running', 'waiting')
          ORDER BY ordinal DESC, updated_at DESC
          LIMIT 1
        `).get(threadId) || null;
      }
    }

    const runPayload = safeParseJson(primaryRun.payload_json);
    let rawPendingKind = null;
    if (pendingReq) {
      const reqPayload = safeParseJson(pendingReq.payload_json);
      rawPendingKind = pendingReq.kind || reqPayload.kind || 'approval';
    } else if (pendingTurnItem) {
      rawPendingKind = pendingTurnItem.type;
    } else if (primaryRun.status === 'waiting') {
      rawPendingKind = runPayload.pendingKind || 'waiting';
    }
    const pendingKind = rawPendingKind !== null ? redactStr(rawPendingKind) : null;

    const state = (pendingKind !== null || primaryRun.status === 'waiting')
      ? 'waiting'
      : (primaryRun.status === 'queued' ? 'queued' : 'running');

    return {
      state,
      pendingKind,
      pendingCreatedAt: pendingReq?.created_at || pendingTurnItem?.updated_at || '',
      runPayload,
    };
  }

  function queryLatestStreamingDraftMeta(db, threadId, runId, hasMessages, hasMsgRunId) {
    if (!hasMessages || !runId) return null;
    const rows = hasMsgRunId
      ? db.prepare(`
          SELECT message_id, created_at, updated_at, payload_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ? AND streaming = 1 AND role = 'assistant' AND run_id = ?
          ORDER BY updated_at DESC, created_at DESC, rowid DESC
        `).all(threadId, runId)
      : db.prepare(`
          SELECT message_id, created_at, updated_at, payload_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ? AND streaming = 1 AND role = 'assistant'
          ORDER BY updated_at DESC, created_at DESC, rowid DESC
        `).all(threadId);
    for (const row of rows) {
      const p = safeParseJson(row.payload_json);
      const rawTxt = typeof p.text === 'string' ? p.text : '';
      const resolved = resolveT3ContextLinks(rawTxt, p.context, dbPath, attachmentsDir);
      if (!resolved.trim()) continue;
      const redacted = redactText(resolved);
      const updatedAt = redactStr(row.updated_at || row.created_at || '');
      return {
        id: redactStr(row.message_id || ''),
        createdAt: redactStr(row.created_at || ''),
        updatedAt,
        text: redacted,
        length: redacted.length,
      };
    }
    return null;
  }

  function pickPrimaryRun(runs) {
    if (!Array.isArray(runs) || runs.length === 0) return { primaryRun: null, queuedCount: 0 };
    let queuedCount = 0;
    const sorted = [...runs].sort((a, b) => {
      const pa = ACTIVE_RUN_PRIORITY[a.status] ?? 9;
      const pb = ACTIVE_RUN_PRIORITY[b.status] ?? 9;
      if (pa !== pb) return pa - pb;
      const ordDiff = Number(b.ordinal || 0) - Number(a.ordinal || 0);
      if (ordDiff !== 0) return ordDiff;
      return String(b.requested_at || '').localeCompare(String(a.requested_at || ''));
    });
    for (const r of runs) {
      if (r.status === 'queued') queuedCount++;
    }
    return { primaryRun: sorted[0], queuedCount };
  }

  function buildActiveRunSummary(
    db,
    {
      threadId,
      threadUpdatedAt,
      defaultProvider,
      threadPayload,
      runs,
      hasTurnItems,
      hasTurnItemRunId,
      hasRuntimeReqs,
      hasMessages,
      hasMsgRunId,
      draftOverride,
      nowMs,
      staleAfterMs,
    },
  ) {
    const { primaryRun, queuedCount } = pickPrimaryRun(runs);
    if (!primaryRun) return null;
    const { state, pendingKind, pendingCreatedAt, runPayload } = resolveThreadPendingState(
      db,
      threadId,
      primaryRun,
      hasTurnItems,
      hasTurnItemRunId,
      hasRuntimeReqs,
    );
    const turnItemsDesc = queryThreadTurnItems(db, threadId, primaryRun.run_id, hasTurnItems, hasTurnItemRunId);
    const draftMeta = draftOverride !== undefined
      ? draftOverride
      : queryLatestStreamingDraftMeta(db, threadId, primaryRun.run_id, hasMessages, hasMsgRunId);
    const startedAt = redactStr(runPayload.startedAt || primaryRun.requested_at || threadUpdatedAt || '');
    const latestItemUpdatedAt = turnItemsDesc[0]?.updated_at || '';
    const { iso: rawUpdatedAt, ms: lastActivityMs } = maxIsoTimestamp(
      primaryRun.requested_at,
      startedAt,
      threadUpdatedAt,
      latestItemUpdatedAt,
      pendingCreatedAt,
      draftMeta?.updatedAt || '',
    );
    const updatedAt = redactStr(rawUpdatedAt);
    const stale = state === 'running' && lastActivityMs > 0 && (nowMs - lastActivityMs > staleAfterMs);
    const provider = redactStr(primaryRun.provider || defaultProvider || '');
    const model = redactStr(runPayload.model || threadPayload.modelSelection?.model || '');
    const steps = [...turnItemsDesc].reverse().map(item => ({
      id: redactStr(item.turn_item_id),
      type: redactStr(item.type),
      status: redactStr(item.status),
      summary: formatTurnItemSummary(item),
      updatedAt: redactStr(item.updated_at || ''),
    }));
    const latestAction = turnItemsDesc[0]
      ? formatTurnItemSummary(turnItemsDesc[0])
      : (pendingKind ? redactText(`⏸ ${pendingKind}`) : '');
    return {
      runId: redactStr(primaryRun.run_id),
      status: redactStr(primaryRun.status),
      state,
      provider,
      model,
      startedAt,
      requestedAt: redactStr(primaryRun.requested_at || ''),
      updatedAt,
      stale,
      pendingKind,
      queuedCount,
      steps,
      latestAction,
      draftUpdatedAt: draftMeta?.updatedAt || '',
      draftLength: draftMeta?.length || 0,
      streamingDraft: draftMeta
        ? {
            id: draftMeta.id,
            role: 'assistant',
            createdAt: draftMeta.createdAt,
            updatedAt: draftMeta.updatedAt,
            text: draftMeta.text,
          }
        : null,
    };
  }

  // Health cache (R3.4). `health()` stays synchronous for the CLI. The server reads
  // `peekHealth()` and calls `refreshHealth()`, which only schedules the count: it runs on a later
  // event-loop turn (never inside a request handler) with busy_timeout 0, so a locked database
  // fails at once and the previous snapshot is kept instead of waiting.
  let healthCache = null;
  let healthScheduled = null;
  let healthDisposed = false;

  function isBusyError(err) {
    const code = typeof err?.errcode === 'number' ? (err.errcode & 0xff) : null;
    return code === 5 || code === 6 || /database is locked|database table is locked|database is busy/i.test(String(err?.message || err));
  }

  function countThreads(busyTimeoutMs) {
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { ok: false, id: 't3', label: 'T3 Code', available: false, count: 0, error: 'Configured T3 state database unavailable (<t3-db>)' };
    }
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      db.exec('PRAGMA query_only = ON');
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
      const relExpr = sqlJsonExtract('payload_json', '$.lineage.relationshipToParent');
      const row = db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND COALESCE(${relExpr}, '') <> 'subagent'
      `).get();
      return { ok: true, id: 't3', label: 'T3 Code', available: true, count: Number(row?.cnt || 0) };
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  function runHealthRefresh() {
    if (healthDisposed) return healthCache?.value || null;
    try {
      healthCache = { value: countThreads(HEALTH_REFRESH_BUSY_TIMEOUT_MS), at: Date.now() };
    } catch (err) {
      // Locked right now: keep the last snapshot (or none) and let the next refresh retry.
      if (!isBusyError(err)) {
        healthCache = {
          value: { ok: false, id: 't3', label: 'T3 Code', available: false, count: 0, error: sanitizeT3ErrorMessage(err) },
          at: Date.now(),
        };
      }
    }
    return healthCache?.value || null;
  }

  function refreshHealth({ maxAgeMs = 0 } = {}) {
    if (healthDisposed) return Promise.resolve(healthCache?.value || null);
    if (healthScheduled) return healthScheduled.promise;
    if (healthCache && Date.now() - healthCache.at < maxAgeMs) return Promise.resolve(healthCache.value);
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    const immediate = setImmediate(() => {
      healthScheduled = null;
      resolve(runHealthRefresh());
    });
    immediate.unref?.();
    healthScheduled = { promise, immediate, resolve };
    return promise;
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
      activeTasks: true,
      settledFilter: true,
    },

    isAvailable() {
      return Boolean(dbPath && fs.existsSync(dbPath));
    },

    health() {
      try {
        return countThreads(5000);
      } catch (err) {
        return { ok: false, id: 't3', label: 'T3 Code', available: false, count: 0, error: sanitizeT3ErrorMessage(err) };
      }
    },

    /** Last health computed off the HTTP thread, or null before the first refresh; never runs SQL. */
    peekHealth() {
      if (!this.isAvailable()) return { value: this.health(), at: Date.now() };
      return healthCache ? { value: healthCache.value, at: healthCache.at } : null;
    },

    /** Schedules a health recount on a later event-loop turn unless one newer than `maxAgeMs` exists. */
    refreshHealth,

    /** Cancels a scheduled health refresh; later refreshes are no-ops. */
    disposeHealth() {
      healthDisposed = true;
      if (healthScheduled) {
        clearImmediate(healthScheduled.immediate);
        healthScheduled.resolve(healthCache?.value || null);
        healthScheduled = null;
      }
    },

    listWorkspaces() {
      return withDb(db => db.prepare(`
        SELECT DISTINCT p.workspace_root AS workspace FROM projection_projects p
        JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id
        WHERE p.deleted_at IS NULL AND t.deleted_at IS NULL
          AND COALESCE(${sqlJsonExtract('t.payload_json', '$.lineage.relationshipToParent')}, '') <> 'subagent'
      `).all().map(row => row.workspace));
    },

    listGroups({ excludeSettled = false } = {}) {
      return withDb(db => {
        const byKey = queryT3GroupBuckets(db, { excludeSettled });
        return [...byKey.values()]
          .map(({ id, label, count, workspace }) => ({ id, label, count, workspace }))
          .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
      });
    },

    listActiveTasks({ nowMs = Date.now(), staleAfterMs = DEFAULT_STALE_AFTER_MS } = {}) {
      return withDb(db => {
        if (!hasTable(db, 'orchestration_v2_projection_runs')) return [];
        const hasTurnItems = hasTable(db, 'orchestration_v2_projection_turn_items');
        const hasTurnItemRunId = hasTurnItems && hasColumn(db, 'orchestration_v2_projection_turn_items', 'run_id');
        const hasRuntimeReqs = hasTable(db, 'orchestration_v2_projection_runtime_requests');
        const hasMessages = hasTable(db, 'orchestration_v2_projection_messages');
        const hasMsgRunId = hasMessages && hasColumn(db, 'orchestration_v2_projection_messages', 'run_id');
        const rows = db.prepare(`
          SELECT
            r.run_id,
            r.thread_id,
            r.ordinal,
            r.provider,
            r.status,
            r.requested_at,
            r.payload_json AS run_payload_json,
            t.title AS thread_title,
            t.default_provider,
            t.updated_at AS thread_updated_at,
            t.payload_json AS thread_payload_json,
            ${sqlProjectBucketExpr('p')} AS project_title,
            COALESCE(p.workspace_root, '') AS workspace_root
          FROM orchestration_v2_projection_runs r
          JOIN orchestration_v2_projection_threads t
            ON t.thread_id = r.thread_id
           AND t.deleted_at IS NULL
          LEFT JOIN projection_projects p
            ON p.project_id = t.project_id
           AND p.deleted_at IS NULL
          WHERE r.status IN ${ACTIVE_RUN_STATUS_SQL_LIST}
          ORDER BY r.ordinal DESC, r.requested_at DESC
        `).all();

        if (!rows.length) return [];

        const byThread = new Map();
        for (const r of rows) {
          let entry = byThread.get(r.thread_id);
          if (!entry) {
            entry = { meta: r, runs: [] };
            byThread.set(r.thread_id, entry);
          }
          entry.runs.push({
            run_id: r.run_id,
            ordinal: r.ordinal,
            provider: r.provider,
            status: r.status,
            requested_at: r.requested_at,
            payload_json: r.run_payload_json,
          });
        }

        const tasks = [];
        for (const [threadId, entry] of byThread.entries()) {
          const r = entry.meta;
          const threadPayload = safeParseJson(r.thread_payload_json);
          const lineage = threadPayload.lineage || {};
          const isSubagent = lineage.relationshipToParent === 'subagent';
          const rawParentId = lineage.parentThreadId || null;
          const parentThreadId = rawParentId ? redactStr(rawParentId) : null;
          const summary = buildActiveRunSummary(db, {
            threadId,
            threadUpdatedAt: r.thread_updated_at,
            defaultProvider: r.default_provider,
            threadPayload,
            runs: entry.runs,
            hasTurnItems,
            hasTurnItemRunId,
            hasRuntimeReqs,
            hasMessages,
            hasMsgRunId,
            nowMs,
            staleAfterMs,
          });
          if (!summary) continue;
          const safeTid = redactStr(threadId);
          tasks.push({
            id: safeTid,
            threadId: safeTid,
            runId: summary.runId,
            source: 't3',
            sourceLabel: 'T3 Code',
            title: redactText(r.thread_title || '(untitled)'),
            group: redactText(r.project_title || 'Unknown'),
            workspace: redactStr(r.workspace_root || ''),
            provider: summary.provider,
            model: summary.model,
            status: summary.status,
            state: summary.state,
            isSubagent,
            parentThreadId,
            pendingKind: summary.pendingKind,
            queuedCount: summary.queuedCount,
            stale: summary.stale,
            startedAt: summary.startedAt,
            requestedAt: summary.requestedAt,
            updatedAt: summary.updatedAt,
            draftUpdatedAt: summary.draftUpdatedAt,
            draftLength: summary.draftLength,
            latestAction: redactText(summary.latestAction),
          });
        }

        tasks.sort((a, b) => {
          const staleDiff = Number(a.stale) - Number(b.stale);
          if (staleDiff !== 0) return staleDiff;
          const stateDiff = (ACTIVE_STATE_PRIORITY[a.state] ?? 9) - (ACTIVE_STATE_PRIORITY[b.state] ?? 9);
          if (stateDiff !== 0) return stateDiff;
          const updDiff = b.updatedAt.localeCompare(a.updatedAt);
          if (updDiff !== 0) return updDiff;
          return a.id.localeCompare(b.id);
        });
        return tasks;
      });
    },

    listSessions({ workspace = '', group = '', since = '', until = '', limit = 100, offset = 0, excludeSettled = false } = {}) {
      const clamped = Math.max(1, Math.min(500, Number(limit) || 100));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const bounds = parseDateBounds(since, until);
      return withDb(db => {
        const relExpr = sqlJsonExtract('t.payload_json', '$.lineage.relationshipToParent');
        const createdByExpr = sqlJsonExtract('m.payload_json', '$.createdBy');
        const isSettledExpr = sqlIsSettledExpr('t.payload_json');
        const settledAtExpr = sqlSettledAtExpr('t.payload_json');
        const activityTsExpr = buildActivityTsExpr('t');
        const bucketExpr = sqlProjectBucketExpr('p');
        const clauses = [
          't.deleted_at IS NULL',
          `COALESCE(${relExpr}, '') <> 'subagent'`,
        ];
        if (excludeSettled) {
          clauses.push(`(${isSettledExpr}) = 0`);
        }
        const params = [];
        if (workspace) { clauses.push('p.workspace_root = ?'); params.push(workspace); }
        appendT3GroupFilter(db, group, clauses, params, { projAlias: 'p', threadAlias: 't', excludeSettled });
        appendSqliteDateClauses(activityTsExpr, bounds, clauses, params);
        const fromWhere = `
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
          WHERE ${clauses.join(' AND ')}
        `;
        const totalRow = db.prepare(`SELECT COUNT(*) AS cnt ${fromWhere}`).get(...params);
        const total = Number(totalRow?.cnt || 0);
        const sql = `
          SELECT
            t.thread_id,
            ${bucketExpr} AS project_title,
            COALESCE(p.workspace_root, '') AS workspace_root,
            t.title,
            t.default_provider,
            t.created_at,
            t.updated_at,
            t.archived_at,
            ${activityTsExpr} AS last_message_at,
            ${isSettledExpr} AS is_settled,
            ${settledAtExpr} AS settled_at,
            (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_messages m
              WHERE m.thread_id = t.thread_id
                AND m.streaming = 0
                AND (m.role = 'assistant' OR (m.role = 'user' AND COALESCE(${createdByExpr}, 'user') = 'user'))
            ) AS message_count
          ${fromWhere}
          ORDER BY last_message_at DESC, t.thread_id DESC
          LIMIT ? OFFSET ?
        `;
        const rows = db.prepare(sql).all(...params, clamped, safeOffset);
        const items = rows.map(r => ({
          id: redactStr(r.thread_id),
          source: 't3',
          title: redactText(r.title || '(untitled)'),
          group: redactStr(r.project_title) || 'Unknown',
          workspace: redactStr(r.workspace_root || ''),
          provider: redactStr(r.default_provider || ''),
          messageCount: Number(r.message_count || 0),
          archived: Boolean(r.archived_at),
          settled: Boolean(r.is_settled),
          settledAt: redactStr(r.settled_at || ''),
          lastMessageAt: redactStr(r.last_message_at || ''),
          createdAt: redactStr(r.created_at || ''),
          updatedAt: redactStr(r.updated_at || ''),
        }));
        return {
          mode: 'list',
          engine: 'sqlite',
          truncated: false,
          offset: safeOffset,
          limit: clamped,
          total,
          hasMore: safeOffset + items.length < total,
          items,
        };
      });
    },

    searchSessions({ q = '', workspace = '', group = '', role = '', regex = false, since = '', until = '', limit = 100, offset = 0, excludeSettled = false } = {}) {
      const query = String(q || '').trim();
      if (!query) return this.listSessions({ workspace, group, since, until, limit, offset, excludeSettled });
      const clamped = Math.max(1, Math.min(500, Number(limit) || 100));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const pageEnd = safeOffset + clamped;
      const bounds = parseDateBounds(since, until);

      return withDb(db => {
        const relExpr = sqlJsonExtract('t.payload_json', '$.lineage.relationshipToParent');
        const msgTextExpr = sqlJsonExtract('m.payload_json', '$.text');
        const createdByExpr = sqlJsonExtract('m.payload_json', '$.createdBy');
        const isSettledExpr = sqlIsSettledExpr('t.payload_json');
        const settledAtExpr = sqlSettledAtExpr('t.payload_json');
        const activityTsExpr = buildActivityTsExpr('t');
        const bucketExpr = sqlProjectBucketExpr('p');
        const lastMsgStmt = db.prepare(`SELECT ${activityTsExpr} AS last_message_at FROM orchestration_v2_projection_threads t WHERE t.thread_id = ?`);
        const filters = [
          't.deleted_at IS NULL',
          'm.streaming = 0',
          `COALESCE(${relExpr}, '') <> 'subagent'`,
        ];
        if (excludeSettled) {
          filters.push(`(${isSettledExpr}) = 0`);
        }
        const groupBuckets = group ? queryT3GroupBuckets(db, { excludeSettled }) : null;
        const params = [];
        if (workspace) { filters.push('p.workspace_root = ?'); params.push(workspace); }
        appendT3GroupFilter(db, group, filters, params, {
          projAlias: 'p',
          threadAlias: 't',
          excludeSettled,
          buckets: groupBuckets,
        });
        if (role) {
          filters.push('m.role = ?');
          params.push(role);
        }
        appendSqliteDateClauses(
          "COALESCE(NULLIF(m.created_at, ''), NULLIF(t.created_at, ''), t.updated_at)",
          bounds,
          filters,
          params,
        );

        const hits = [];
        const seenThreads = new Set();
        let total = 0;
        let engine = 'fts5';
        let truncated = false;

        if (!regex && ftsCanHandle(query)) {
          try {
            const ftsQ = ftsQuoteQuery(query);
            const ftsRowCap = normalizedScanCap ?? FTS_SCAN_ROW_CAP;
            const sql = `
              SELECT
                m.message_id,
                m.thread_id,
                t.title AS thread_title,
                ${bucketExpr} AS project_title,
                COALESCE(p.workspace_root, '') AS workspace_root,
                t.archived_at,
                ${isSettledExpr} AS is_settled,
                ${settledAtExpr} AS settled_at,
                m.role,
                m.created_at,
                ${msgTextExpr} AS text,
                bm25(orchestration_v2_message_search) AS score
              FROM orchestration_v2_message_search
              JOIN orchestration_v2_projection_messages m ON m.rowid = orchestration_v2_message_search.rowid
              JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
              LEFT JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
              WHERE orchestration_v2_message_search MATCH ?
                AND ${filters.join(' AND ')}
                AND (m.role = 'assistant' OR (m.role = 'user' AND COALESCE(${createdByExpr}, 'user') = 'user'))
              ORDER BY score ASC, m.created_at DESC, m.thread_id DESC, m.message_id DESC
              LIMIT ?
            `;
            const ftsTokens = query.toLowerCase().split(/\s+/).filter(Boolean);
            const rawRows = db.prepare(sql).all(ftsQ, ...params, ftsRowCap + 1);
            if (rawRows.length > ftsRowCap) {
              truncated = true;
            }
            const rows = rawRows.length > ftsRowCap ? rawRows.slice(0, ftsRowCap) : rawRows;
            for (const r of rows) {
              if (seenThreads.has(r.thread_id)) continue;
              const safeTxt = redactText(r.text || '');
              const safeLow = safeTxt.toLowerCase();
              if (!ftsTokens.every(tok => safeLow.includes(tok))) continue;
              seenThreads.add(r.thread_id);
              const idx = total++;
              if (idx >= safeOffset && idx < pageEnd) {
                const lma = lastMsgStmt.get(r.thread_id)?.last_message_at || r.created_at || '';
                hits.push({
                  id: redactStr(r.thread_id),
                  source: 't3',
                  title: redactSearchText(redactText(r.thread_title || '(untitled)')).text || '(untitled)',
                  group: redactStr(r.project_title) || 'Unknown',
                  workspace: redactStr(r.workspace_root || ''),
                  role: r.role,
                  archived: Boolean(r.archived_at),
                  settled: Boolean(r.is_settled),
                  settledAt: redactStr(r.settled_at || ''),
                  lastMessageAt: redactStr(lma),
                  updatedAt: redactStr(r.created_at || ''),
                  snippet: extractSnippet(safeTxt, query, false),
                });
              }
            }
          } catch {
            hits.length = 0;
            seenThreads.clear();
            total = 0;
            truncated = false;
            engine = 'scan';
          }
        } else {
          engine = 'scan';
        }

        let regexFieldCapped = false;
        const testRegexField = (rx, cappedRx, text) => {
          const raw = String(text || '');
          if (raw.length > REGEX_FIELD_CAP) {
            regexFieldCapped = true;
            return cappedRx.test(raw.slice(0, REGEX_FIELD_CAP));
          }
          return rx.test(raw);
        };

        if (regex || !ftsCanHandle(query) || engine === 'scan') {
          engine = regex ? 'regex' : 'like-scan';
          const rx = regex ? compileUserRegex(query, 'i') : null;
          const cappedRx = rx ? compileRegexForCappedField(rx) : null;
          const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
          let extraSql = '';
          const extraParams = [];
          if (!regex) {
            for (const tok of tokens) {
              extraSql += ` AND lower(COALESCE(${msgTextExpr}, '')) LIKE ? ESCAPE '\\'`;
              extraParams.push(`%${escapeSqlLike(tok)}%`);
            }
          }
          const sql = `
            SELECT
              m.message_id,
              m.thread_id,
              t.title AS thread_title,
              ${bucketExpr} AS project_title,
              COALESCE(p.workspace_root, '') AS workspace_root,
              t.archived_at,
              ${isSettledExpr} AS is_settled,
              ${settledAtExpr} AS settled_at,
              m.role,
              m.created_at,
              ${msgTextExpr} AS text
            FROM orchestration_v2_projection_messages m
            JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
            LEFT JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
            WHERE ${filters.join(' AND ')}
              AND (m.role = 'assistant' OR (m.role = 'user' AND COALESCE(${createdByExpr}, 'user') = 'user'))
              ${extraSql}
            ORDER BY m.created_at DESC, m.thread_id DESC, m.message_id DESC
            LIMIT ?
          `;
          const scanCap = normalizedScanCap ?? (regex ? REGEX_SCAN_ROW_CAP : FTS_SCAN_ROW_CAP);
          let scannedRows = 0;
          for (const r of db.prepare(sql).iterate(...params, ...extraParams, scanCap + 1)) {
            if (scannedRows >= scanCap) {
              truncated = true;
              break;
            }
            scannedRows++;
            if (seenThreads.has(r.thread_id)) continue;
            const safeTxt = redactText(r.text || '');
            if (rx ? !testRegexField(rx, cappedRx, safeTxt) : !tokens.every(tok => safeTxt.toLowerCase().includes(tok))) continue;
            seenThreads.add(r.thread_id);
            const idx = total++;
            if (idx >= safeOffset && idx < pageEnd) {
              const lma = lastMsgStmt.get(r.thread_id)?.last_message_at || r.created_at || '';
              const snippetQuery = rx
                ? (safeTxt.length > REGEX_FIELD_CAP ? cappedRx : rx)
                : query;
              hits.push({
                id: redactStr(r.thread_id),
                source: 't3',
                title: redactSearchText(redactText(r.thread_title || '(untitled)')).text || '(untitled)',
                group: redactStr(r.project_title) || 'Unknown',
                workspace: redactStr(r.workspace_root || ''),
                role: r.role,
                archived: Boolean(r.archived_at),
                settled: Boolean(r.is_settled),
                settledAt: redactStr(r.settled_at || ''),
                lastMessageAt: redactStr(lma),
                updatedAt: redactStr(r.created_at || ''),
                snippet: extractSnippet(safeTxt, snippetQuery, Boolean(rx)),
              });
            }
          }
        }

        // Title fallback matches (only when not restricted to message role)
        if (!role) {
          const tClauses = [
            't.deleted_at IS NULL',
            `COALESCE(${relExpr}, '') <> 'subagent'`,
          ];
          if (excludeSettled) {
            tClauses.push(`(${isSettledExpr}) = 0`);
          }
          const tParams = [];
          if (workspace) { tClauses.push('p.workspace_root = ?'); tParams.push(workspace); }
          appendT3GroupFilter(db, group, tClauses, tParams, {
            projAlias: 'p',
            threadAlias: 't',
            excludeSettled,
            buckets: groupBuckets,
          });
          appendSqliteDateClauses(activityTsExpr, bounds, tClauses, tParams);
          const rx = regex ? compileUserRegex(query, 'i') : null;
          const cappedRx = rx ? compileRegexForCappedField(rx) : null;
          const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
          const titleStmt = db.prepare(`
            SELECT t.thread_id, t.title, ${bucketExpr} AS project_title,
                   COALESCE(p.workspace_root, '') AS workspace_root, t.archived_at, t.updated_at,
                   ${activityTsExpr} AS last_message_at,
                   ${isSettledExpr} AS is_settled,
                   ${settledAtExpr} AS settled_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
            WHERE ${tClauses.join(' AND ')}
            ORDER BY last_message_at DESC, t.thread_id DESC${regex ? '\n            LIMIT ?' : ''}
          `);
          // Regex title matching uses the same bound and sentinel as the message scan (A2.5 / R2.4):
          // at most `titleCap` thread rows are examined; the scan is truncated only when a further
          // candidate row exists. Ordinary (substring) title search stays unbounded (R3.3): its
          // per-row cost is a plain includes(), so a sole hit beyond the cap is still returned.
          const titleCap = regex ? (normalizedScanCap ?? REGEX_SCAN_ROW_CAP) : Infinity;
          let titleRows = 0;
          for (const r of (regex ? titleStmt.iterate(...tParams, titleCap + 1) : titleStmt.iterate(...tParams))) {
            if (titleRows >= titleCap) {
              truncated = true;
              break;
            }
            titleRows++;
            if (seenThreads.has(r.thread_id)) continue;
            const safeTitle = redactText(r.title || '');
            const ok = rx ? testRegexField(rx, cappedRx, safeTitle) : tokens.every(t => safeTitle.toLowerCase().includes(t));
            if (!ok) continue;
            seenThreads.add(r.thread_id);
            const idx = total++;
            if (idx >= safeOffset && idx < pageEnd) {
              const snippetQuery = rx
                ? (safeTitle.length > REGEX_FIELD_CAP ? cappedRx : rx)
                : query;
              const snippet = extractSnippet(safeTitle, snippetQuery, Boolean(rx), 220 - TITLE_SNIPPET_PREFIX.length);
              hits.push({
                id: redactStr(r.thread_id),
                source: 't3',
                title: redactSearchText(safeTitle).text || '(untitled)',
                group: redactStr(r.project_title) || 'Unknown',
                workspace: redactStr(r.workspace_root || ''),
                role: 'title',
                archived: Boolean(r.archived_at),
                settled: Boolean(r.is_settled),
                settledAt: redactStr(r.settled_at || ''),
                lastMessageAt: redactStr(r.last_message_at || ''),
                updatedAt: redactStr(r.updated_at || ''),
                snippet: `${TITLE_SNIPPET_PREFIX}${snippet}`,
              });
            }
          }
        }

        const hasMore = safeOffset + hits.length < total;
        return {
          mode: 'search',
          engine,
          truncated,
          ...(regexFieldCapped ? { regexFieldCapped: true } : {}),
          ...(truncated ? { totalIsLowerBound: true } : {}),
          unscannedMatches: Boolean(truncated && safeOffset + hits.length >= total),
          offset: safeOffset,
          limit: clamped,
          total,
          hasMore,
          items: hits,
        };
      });
    },

    getSessionDetail(threadId) {
      return withDb(db => {
        const isSettledExpr = sqlIsSettledExpr('t.payload_json');
        const settledAtExpr = sqlSettledAtExpr('t.payload_json');
        const activityTsExpr = buildActivityTsExpr('t');
        const row = db.prepare(`
          SELECT
            t.thread_id,
            t.project_id,
            ${sqlProjectBucketExpr('p')} AS project_title,
            COALESCE(p.workspace_root, '') AS workspace_root,
            t.title,
            t.default_provider,
            t.created_at,
            t.updated_at,
            t.archived_at,
            t.payload_json,
            ${activityTsExpr} AS last_message_at,
            ${isSettledExpr} AS is_settled,
            ${settledAtExpr} AS settled_at
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id = t.project_id AND p.deleted_at IS NULL
          WHERE t.thread_id = ? AND t.deleted_at IS NULL
        `).get(threadId);
        if (!row) return null;

        const threadPayload = safeParseJson(row.payload_json);
        const lineage = threadPayload.lineage || {};
        const isSubagent = lineage.relationshipToParent === 'subagent';
        const rawParentId = lineage.parentThreadId || null;
        const parentThreadId = rawParentId ? redactStr(rawParentId) : null;

        const hasRuns = hasTable(db, 'orchestration_v2_projection_runs');
        const runs = hasRuns
          ? db.prepare(`
              SELECT run_id, ordinal, provider, status, requested_at, payload_json
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ? AND status IN ${ACTIVE_RUN_STATUS_SQL_LIST}
              ORDER BY ordinal DESC, requested_at DESC
            `).all(threadId)
          : [];
        const { primaryRun } = pickPrimaryRun(runs);
        const activeRunId = primaryRun?.run_id || null;

        const hasMsgRunId = hasColumn(db, 'orchestration_v2_projection_messages', 'run_id');
        const msgRows = db.prepare(`
          SELECT
            message_id,
            ${hasMsgRunId ? 'run_id' : 'NULL'} AS run_id,
            role,
            created_at,
            updated_at,
            streaming,
            payload_json
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ?
          ORDER BY created_at ASC, rowid ASC
        `).all(threadId);

        const messages = [];
        for (const m of msgRows) {
          if (m.streaming) continue;
          const mp = safeParseJson(m.payload_json);
          const rawText = typeof mp.text === 'string' ? mp.text : '';
          const createdBy = typeof mp.createdBy === 'string' && mp.createdBy ? mp.createdBy : 'user';
          if (m.role === 'user' && createdBy !== 'user') continue;
          const resolved = resolveT3ContextLinks(rawText, mp.context, dbPath);
          if (!resolved.trim()) continue;
          messages.push({
            id: redactStr(m.message_id || ''),
            ...(m.run_id ? { runId: redactStr(m.run_id) } : {}),
            role: redactStr(m.role || 'assistant'),
            createdAt: redactStr(m.created_at || ''),
            updatedAt: redactStr(m.updated_at || m.created_at || ''),
            text: redactText(resolved),
          });
        }

        let activeRun = null;
        if (runs.length > 0) {
          const hasTurnItems = hasTable(db, 'orchestration_v2_projection_turn_items');
          const hasTurnItemRunId = hasTurnItems && hasColumn(db, 'orchestration_v2_projection_turn_items', 'run_id');
          const summary = buildActiveRunSummary(db, {
            threadId,
            threadUpdatedAt: row.updated_at,
            defaultProvider: row.default_provider,
            threadPayload,
            runs,
            hasTurnItems,
            hasTurnItemRunId,
            hasRuntimeReqs: hasTable(db, 'orchestration_v2_projection_runtime_requests'),
            hasMessages: true,
            hasMsgRunId,
            nowMs: Date.now(),
            staleAfterMs: DEFAULT_STALE_AFTER_MS,
          });
          if (summary) {
            activeRun = {
              runId: summary.runId,
              status: summary.status,
              state: summary.state,
              provider: summary.provider,
              model: summary.model,
              startedAt: summary.startedAt,
              requestedAt: summary.requestedAt,
              updatedAt: summary.updatedAt,
              stale: summary.stale,
              pendingKind: summary.pendingKind,
              queuedCount: summary.queuedCount,
              steps: summary.steps,
              streamingDraft: summary.streamingDraft,
            };
          }
        }

        return {
          id: redactStr(row.thread_id),
          source: 't3',
          group: redactStr(row.project_title) || 'Unknown',
          title: redactText(row.title || '(untitled)'),
          workspace: redactStr(row.workspace_root || ''),
          provider: redactStr(row.default_provider || ''),
          isSubagent,
          parentThreadId,
          createdAt: redactStr(row.created_at || ''),
          updatedAt: redactStr(row.updated_at || ''),
          lastMessageAt: redactStr(row.last_message_at || ''),
          settled: Boolean(row.is_settled),
          settledAt: redactStr(row.settled_at || ''),
          archived: Boolean(row.archived_at),
          messages,
          activeRun,
        };
      });
    },

    getWorkspaceRoots() {
      if (!this.isAvailable()) return [];
      const roots = [];
      try {
        withDb(db => {
          const rows = db.prepare(`
            SELECT title, workspace_root
            FROM projection_projects
            WHERE deleted_at IS NULL
            ORDER BY title ASC
          `).all();
          for (const r of rows) {
            if (r.workspace_root && path.isAbsolute(r.workspace_root)) {
              roots.push({
                path: r.workspace_root,
                label: redactStr(r.title || path.basename(r.workspace_root)),
                kind: 'project',
              });
            }
          }
        });
      } catch {}
      const dbDir = path.dirname(resolveCanonicalPath(dbPath));
      const attDir = attachmentsDir ? path.resolve(attachmentsDir) : path.join(dbDir, 'attachments');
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
