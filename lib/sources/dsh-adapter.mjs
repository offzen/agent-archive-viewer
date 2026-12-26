/**
 * DeepSeek Harness (DSH) Hot/Cold Pure-v4 Session Source Adapter.
 * Decodes concatenated multi-frame .v4.jsonl.zstd via `zstd -dc`,
 * supports read-only `session-query.sqlite` (`persisted_docs` FTS5 MATCH-first) full-text search,
 * deterministic pagination (`offset`, `limit`, `total`, `hasMore`),
 * optional `cold-catalog.sqlite` acceleration, and optional recall hook.
 */

import crypto from 'node:crypto';
import { createSummaryCache } from './summary-cache.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { matchesDateBounds, parseDateBounds, safeEpochMs, safeIsoDate } from '../core/date-filter.mjs';
import { resolveCanonicalPath } from '../core/fs-browser.mjs';
import { escapeSqlLike } from '../core/query-utils.mjs';
import { redactText } from '../core/redact.mjs';

const execFileAsync = promisify(execFile);

function compareDescStr(a, b) {
  return b < a ? -1 : b > a ? 1 : 0;
}

function extractProjMeta(pcDir, sidDir, normSid, summary) {
  for (const cand of [`${sidDir}.json`, `session-${normSid}.json`, `${normSid}.json`]) {
    const fp = path.join(pcDir, cand);
    if (!fs.existsSync(fp)) continue;
    try {
      return summary(fp, fs.statSync(fp), () => {
        const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
        const rec = d.record || d;
        const title = rec?.rows?.title?.val || rec?.title || rec?.summary || '';
        const cwd = rec?.identity?.cwd || rec?.cwd || '';
        const createdAt = rec?.identity?.createdAt || rec?.createdAt || 0;
        const parent =
          rec?.identity?.parentSessionId ||
          rec?.parentSessionId ||
          rec?.identity?.parentSession ||
          rec?.parentSession ||
          null;
        const isSub = Boolean(parent || rec?.origin === 'subagent' || rec?.identity?.origin === 'subagent');
        return {
          title: redactText(String(title || '')),
          cwd: String(cwd || ''),
          createdAt: Number(createdAt || 0),
          isSubagent: isSub,
        };
      });
    } catch {}
  }
  return { title: '', cwd: '', createdAt: 0, isSubagent: false };
}

export function extractDshMessageText(obj) {
  if (!obj) return '';
  if (typeof obj.text === 'string') return obj.text;
  if (typeof obj.content === 'string') return obj.content;
  const arr = obj.content || obj.message?.content || obj.parts;
  if (Array.isArray(arr)) {
    return arr
      .map(p => (typeof p === 'string' ? p : p?.type === 'text' || typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n\n');
  }
  if (typeof obj.message?.content === 'string') return obj.message.content;
  return '';
}

function formatExecFailureReason(execErr) {
  if (typeof execErr?.signal === 'string' && execErr.signal) {
    return `terminated by signal ${execErr.signal}`;
  }
  if (Number.isInteger(execErr?.status)) {
    return `exit status ${execErr.status}`;
  }
  if (typeof execErr?.code === 'string' && /^[A-Z0-9_]+$/.test(execErr.code)) {
    return `error code ${execErr.code}`;
  }
  return 'exit status unknown';
}

function maskDshHookPaths(rawMessage, { root = '', recallCmd = '' } = {}) {
  let msg = String(rawMessage || '');
  if (!msg) return '';

  const candidates = [];
  const addPathVariants = (rawTarget, token) => {
    const trimmed = String(rawTarget || '').replace(/[\\/]+$/, '');
    if (!trimmed) return;
    const parsed = path.parse(trimmed);
    if (trimmed === '/' || trimmed === '\\' || trimmed === parsed.root) return;
    for (const variant of [
      trimmed,
      trimmed.replace(/\\/g, '/'),
      trimmed.replace(/\//g, '\\'),
      JSON.stringify(trimmed).slice(1, -1),
    ]) {
      if (variant && variant !== '/' && variant !== '\\') {
        candidates.push([variant, token]);
      }
    }
  };

  if (root) {
    const trimmedRoot = String(root).trim();
    const resolvedRoot = path.resolve(root);
    const resolvedTrimmedRoot = trimmedRoot ? path.resolve(trimmedRoot) : '';
    let canonRoot = '';
    try { canonRoot = resolveCanonicalPath(root); } catch {}
    let canonParentRoot = '';
    try {
      const parentReal = resolveCanonicalPath(path.dirname(resolvedRoot));
      canonParentRoot = path.join(parentReal, path.basename(resolvedRoot));
    } catch {}
    addPathVariants(canonRoot, '<dsh-root>');
    addPathVariants(canonParentRoot, '<dsh-root>');
    addPathVariants(resolvedRoot, '<dsh-root>');
    addPathVariants(resolvedTrimmedRoot, '<dsh-root>');
    addPathVariants(root, '<dsh-root>');
    addPathVariants(trimmedRoot, '<dsh-root>');
  }

  if (recallCmd) {
    const trimmedCmd = String(recallCmd).trim();
    const resolvedCmd = path.resolve(recallCmd);
    const resolvedTrimmedCmd = trimmedCmd ? path.resolve(trimmedCmd) : '';
    let canonCmd = '';
    try { canonCmd = resolveCanonicalPath(recallCmd); } catch {}
    addPathVariants(canonCmd, '<dsh-recall>');
    addPathVariants(resolvedCmd, '<dsh-recall>');
    addPathVariants(resolvedTrimmedCmd, '<dsh-recall>');
    addPathVariants(recallCmd, '<dsh-recall>');
    addPathVariants(trimmedCmd, '<dsh-recall>');
  }

  candidates.sort((a, b) => b[0].length - a[0].length);
  for (const [variant, token] of candidates) {
    if (msg.includes(variant)) {
      msg = msg.split(variant).join(token);
    }
  }
  return redactText(msg).trim();
}

const WIN32_BOUNDED_ZSTD_SCRIPT = [
  'const fs = require("node:fs");',
  'const { spawn } = require("node:child_process");',
  'const [bin, src, out, maxStr] = process.argv.slice(1);',
  'const limit = Number(maxStr);',
  'let tooLarge = false, settled = false;',
  'const finish = (tag, code) => { if (settled) return; settled = true; clearInterval(timer); process.stdout.write(tag, () => process.exit(code)); };',
  'const child = spawn(bin, ["-d", "-f", "-q", "-o", out, "--", src], { stdio: "ignore", windowsHide: true });',
  'const checkSize = () => { try { if (fs.statSync(out).size > limit) { tooLarge = true; try { child.kill(); } catch {} } } catch {} };',
  'const timer = setInterval(checkSize, 15);',
  'timer.unref();',
  'child.on("error", err => finish(err && err.code === "ENOENT" ? "AAV_ZSTD_ENOENT" : "AAV_ZSTD_ERR", 1));',
  'child.on("close", (code, sig) => {',
  '  checkSize();',
  '  if (tooLarge) return finish("AAV_ZSTD_TOO_LARGE", 1);',
  '  if (code === 0) return finish("AAV_ZSTD_OK", 0);',
  '  finish(sig ? `AAV_ZSTD_SIG:${sig}` : `AAV_ZSTD_EXIT:${code ?? "unknown"}`, 1);',
  '});',
].join('\n');

export function decodeV4Messages(
  fp,
  { zstdBin = 'zstd', zstdArgs = null, maxBufferBytes = 64 * 1024 * 1024 } = {},
) {
  const limitBytes =
    Number.isFinite(maxBufferBytes) && maxBufferBytes > 0
      ? Math.trunc(maxBufferBytes)
      : 64 * 1024 * 1024;
  let raw;
  if (process.platform === 'win32' && !Array.isArray(zstdArgs)) {
    let tmpDir = '';
    try {
      try {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-dsh-zstd-'));
      } catch (mkErr) {
        const err = new Error(`DSH v4 archive decode failed (<dsh-archive>): ${formatExecFailureReason(mkErr)}`);
        err.code = 'DSH_ZSTD_DECODE_FAILED';
        err.statusCode = 500;
        throw err;
      }
      const tmpOut = path.join(tmpDir, 'decoded.jsonl');
      try {
        execFileSync(
          process.execPath,
          ['-e', WIN32_BOUNDED_ZSTD_SCRIPT, '--', zstdBin || 'zstd', fp, tmpOut, String(limitBytes)],
          { encoding: 'utf8', maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'] },
        );
      } catch (execErr) {
        const tag = String(execErr?.stdout || '').trim();
        if (tag === 'AAV_ZSTD_ENOENT') {
          const err = new Error("DSH v4 archive decoding requires the 'zstd' CLI binary in PATH");
          err.code = 'DSH_ZSTD_UNAVAILABLE';
          err.statusCode = 503;
          throw err;
        }
        if (tag === 'AAV_ZSTD_TOO_LARGE') {
          const err = new Error('DSH v4 session archive exceeds the 64 MiB decompression limit');
          err.code = 'DSH_ARCHIVE_TOO_LARGE';
          err.statusCode = 413;
          throw err;
        }
        let reason = formatExecFailureReason(execErr);
        if (tag.startsWith('AAV_ZSTD_SIG:')) reason = `terminated by signal ${tag.slice(13)}`;
        else if (tag.startsWith('AAV_ZSTD_EXIT:')) reason = `exit status ${tag.slice(14)}`;
        const err = new Error(`DSH v4 archive decode failed (<dsh-archive>): ${reason}`);
        err.code = 'DSH_ZSTD_DECODE_FAILED';
        err.statusCode = 500;
        throw err;
      }
      let outSize = 0;
      try {
        outSize = fs.statSync(tmpOut).size;
      } catch (statErr) {
        const err = new Error(`DSH v4 archive decode failed (<dsh-archive>): ${formatExecFailureReason(statErr)}`);
        err.code = 'DSH_ZSTD_DECODE_FAILED';
        err.statusCode = 500;
        throw err;
      }
      if (outSize > limitBytes) {
        const err = new Error('DSH v4 session archive exceeds the 64 MiB decompression limit');
        err.code = 'DSH_ARCHIVE_TOO_LARGE';
        err.statusCode = 413;
        throw err;
      }
      try {
        raw = fs.readFileSync(tmpOut, 'utf8');
      } catch (readErr) {
        const err = new Error(`DSH v4 archive decode failed (<dsh-archive>): ${formatExecFailureReason(readErr)}`);
        err.code = 'DSH_ZSTD_DECODE_FAILED';
        err.statusCode = 500;
        throw err;
      }
    } finally {
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }
  } else {
    const args = Array.isArray(zstdArgs) ? zstdArgs : ['-dc', '--', fp];
    try {
      raw = execFileSync(zstdBin || 'zstd', args, {
        encoding: 'utf8',
        maxBuffer: limitBytes,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (execErr) {
      if (execErr?.code === 'ENOENT') {
        const err = new Error("DSH v4 archive decoding requires the 'zstd' CLI binary in PATH");
        err.code = 'DSH_ZSTD_UNAVAILABLE';
        err.statusCode = 503;
        throw err;
      }
      if (execErr?.code === 'ENOBUFS' || execErr?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        const err = new Error('DSH v4 session archive exceeds the 64 MiB decompression limit');
        err.code = 'DSH_ARCHIVE_TOO_LARGE';
        err.statusCode = 413;
        throw err;
      }
      const err = new Error(`DSH v4 archive decode failed (<dsh-archive>): ${formatExecFailureReason(execErr)}`);
      err.code = 'DSH_ZSTD_DECODE_FAILED';
      err.statusCode = 500;
      throw err;
    }
  }
  const lines = raw.split('\n').filter(Boolean);
  let header = {};
  try { header = JSON.parse(lines[0] || '{}'); } catch {}

  const messages = [];
  for (let i = 1; i < lines.length; i++) {
    let ev;
    try { ev = JSON.parse(lines[i]); } catch { continue; }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    const type = String(ev.type || ev.kind || '');
    const payload = ev.data ?? ev.payload ?? ev;
    let role = '';
    if (type.includes('user') || payload?.role === 'user') role = 'user';
    else if (type.includes('assistant') || type.includes('agent') || payload?.role === 'assistant') role = 'assistant';
    if (!role) continue;
    const text = redactText(extractDshMessageText(payload));
    if (!text.trim()) continue;
    messages.push({
      id: `ev-${i}`,
      role,
      createdAt: ev.timestamp || ev.time || '',
      text,
    });
  }
  return { header, eventCount: lines.length, messages };
}

function buildUnicode61MatchExpr(rawQuery) {
  const tokens = String(rawQuery || '').match(/[\p{L}\p{N}_]+/gu) || [];
  if (tokens.length === 0) return '';
  return tokens.map(t => `"${t.replace(/"/g, '""')}"*`).join(' AND ');
}

function makeRedactedSnippet(rawText, rawQuery, ctx = 90) {
  const safe = redactText(String(rawText || '')).replace(/\s+/g, ' ').trim();
  if (!safe) return { safe: '', snippet: '' };
  const tokens = (String(rawQuery || '').match(/[\p{L}\p{N}_]+/gu) || [String(rawQuery || '').trim()]).filter(Boolean);
  let idx = -1;
  let len = 0;
  const low = safe.toLowerCase();
  for (const tok of tokens) {
    const pos = low.indexOf(tok.toLowerCase());
    if (pos >= 0) {
      idx = pos;
      len = tok.length;
      break;
    }
  }
  if (idx < 0) {
    return { safe, snippet: safe.slice(0, ctx * 2) };
  }
  const start = Math.max(0, idx - ctx);
  const end = Math.min(safe.length, idx + len + ctx);
  return {
    safe,
    snippet: `${start > 0 ? '…' : ''}${safe.slice(start, end)}${end < safe.length ? '…' : ''}`,
  };
}

export function createDshAdapter({
  root,
  recallCmd = '',
  serviceName = '',
  catalogTtlMs = 8000,
  zstdBin = 'zstd',
  maxBufferBytes = 64 * 1024 * 1024,
} = {}) {
  const stateDsh = root ? path.join(root, 'state/.dsh') : '';
  const paths = root ? {
    root,
    hotSessions: path.join(stateDsh, 'sessions'),
    hotPc: path.join(stateDsh, 'storages/session_projcache/sessions'),
    sessionQueryDb: path.join(stateDsh, 'session-query.sqlite'),
    coldSessions: path.join(root, 'cold-vault/sessions'),
    coldPc: path.join(root, 'cold-vault/projcache'),
    pinFile: path.join(stateDsh, 'pinned-sessions.json'),
    coldCatalogDb: path.join(root, 'cold-vault/cold-catalog.sqlite'),
  } : null;

  const emptyCache = () => ({
    ts: 0,
    items: [],
    byNorm: new Map(),
    skippedCount: 0,
    recentErrors: [],
  });
  let cache = emptyCache();
  let managed = false;
  const summaries = createSummaryCache('dsh');

  function hasSessionQueryDb() {
    return Boolean(paths && fs.existsSync(paths.sessionQueryDb));
  }

  function getCatalog(force = false) {
    if (!paths) return emptyCache();
    const now = Date.now();
    if (!force && managed) return cache;
    if (!force && catalogTtlMs > 0 && cache.ts > 0 && now - cache.ts < catalogTtlMs) return cache;

    const summary = summaries.begin();
    const pins = new Set();
    if (fs.existsSync(paths.pinFile)) {
      try {
        for (const x of JSON.parse(fs.readFileSync(paths.pinFile, 'utf8'))) {
          pins.add(String(x).replace(/^session-/, '').toLowerCase());
        }
      } catch {}
    }

    let realRoot = '';
    if (root) {
      try { realRoot = resolveCanonicalPath(root); } catch {}
    }
    let skippedCount = 0;
    const recentErrors = [];
    function recordSkip(fp, labelBase, err) {
      skippedCount++;
      if (recentErrors.length < 5) {
        const safeLabel = redactText(String(labelBase || path.basename(fp || 'session.v4.jsonl.zstd')));
        let detail = err instanceof Error ? err.message : String(err);
        const resolvedFp = fp ? path.resolve(fp) : '';
        const fpDir = resolvedFp ? path.dirname(resolvedFp) : '';
        const wsDir = fpDir ? path.dirname(fpDir) : '';
        for (const [target, rep] of [
          [resolvedFp, safeLabel],
          [fp || '', safeLabel],
          [fpDir, '<dsh-dir>'],
          [wsDir, '<dsh-dir>'],
          [path.resolve(paths.hotSessions), '<dsh-root>'],
          [paths.hotSessions, '<dsh-root>'],
          [path.resolve(paths.coldSessions), '<dsh-root>'],
          [paths.coldSessions, '<dsh-root>'],
          [path.resolve(stateDsh), '<dsh-root>'],
          [stateDsh, '<dsh-root>'],
          [realRoot, '<dsh-root>'],
          [path.resolve(root), '<dsh-root>'],
          [root, '<dsh-root>'],
        ]) {
          if (target) detail = detail.split(target).join(rep);
        }
        recentErrors.push(redactText(`${safeLabel}: ${detail}`));
      }
    }

    const byNorm = new Map();
    function scanTier(sessRoot, pcRoot, tier) {
      if (!fs.existsSync(sessRoot)) return;
      let wsEntries;
      try {
        wsEntries = fs.readdirSync(sessRoot, { withFileTypes: true });
      } catch (err) {
        recordSkip(sessRoot, `${tier}-sessions`, err);
        return;
      }
      for (const ws of wsEntries) {
        if (!ws.isDirectory()) continue;
        const wsPath = path.join(sessRoot, ws.name);
        let sdEntries;
        try {
          sdEntries = fs.readdirSync(wsPath, { withFileTypes: true });
        } catch (err) {
          recordSkip(wsPath, `${tier}-workspace`, err);
          continue;
        }
        for (const sd of sdEntries) {
          if (!sd.isDirectory()) continue;
          const normSid = sd.name.replace(/^session-/, '').toLowerCase();
          if (tier === 'cold' && byNorm.has(normSid)) continue;
          const fp = path.join(wsPath, sd.name, 'session.v4.jsonl.zstd');
          let st;
          try {
            st = fs.lstatSync(fp);
            if (!st.isFile()) {
              recordSkip(fp, `${sd.name}/session.v4.jsonl.zstd`, 'Expected a regular DSH archive');
              continue;
            }
          } catch (err) {
            if (err?.code !== 'ENOENT') recordSkip(fp, `${sd.name}/session.v4.jsonl.zstd`, err);
            continue;
          }
          const meta = extractProjMeta(pcRoot, sd.name, normSid, summary);
          if (meta.isSubagent) continue;
          const rawCwd = meta.cwd;
          const trimmedCwd = rawCwd.trim();
          const normCwd = trimmedCwd.replace(/[\\/]+$/, '') || trimmedCwd;
          const wsKey = normCwd ? normCwd : `missing-cwd:${tier}:${ws.name}`;
          const groupId = `ws:${crypto.createHash('sha1').update(wsKey).digest('hex').slice(0, 12)}`;
          const posixCwd = normCwd.replace(/\\/g, '/');
          const wsBase = normCwd ? (path.posix.basename(posixCwd) || normCwd) : `DSH Workspace #${groupId.slice(3)}`;
          const wsParent = normCwd ? path.posix.basename(path.posix.dirname(posixCwd)) : '';
          byNorm.set(normSid, {
            id: normSid,
            normSid,
            sidDir: sd.name,
            cwd: rawCwd,
            wsKey,
            wsBase,
            wsParent,
            groupId,
            groupLabel: '',
            title: redactText(meta.title || `(Untitled ${normSid.slice(0, 8)})`),
            isSubagent: false,
            updatedAt: safeIsoDate(st.mtimeMs),
            updatedAtMs: safeEpochMs(st.mtimeMs),
            createdAt: safeIsoDate(meta.createdAt, st.mtimeMs),
            sizeKB: Math.max(1, Math.round(st.size / 1024)),
            tier,
            pinned: pins.has(normSid),
            filePath: fp,
          });
        }
      }
    }

    scanTier(paths.hotSessions, paths.hotPc, 'hot');
    scanTier(paths.coldSessions, paths.coldPc, 'cold');
    const items = [...byNorm.values()].sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      return compareDescStr(a.normSid, b.normSid);
    });

    const baseToGroupIds = new Map();
    const groupMeta = new Map();
    for (const it of items) {
      if (!baseToGroupIds.has(it.wsBase)) baseToGroupIds.set(it.wsBase, new Set());
      baseToGroupIds.get(it.wsBase).add(it.groupId);
      const existing = groupMeta.get(it.groupId);
      if (existing) {
        existing.count++;
      } else {
        groupMeta.set(it.groupId, {
          id: it.groupId,
          wsBase: it.wsBase,
          wsParent: it.wsParent,
          count: 1,
          label: '',
        });
      }
    }
    const usedLabels = new Set();
    for (const g of groupMeta.values()) {
      const collides = (baseToGroupIds.get(g.wsBase)?.size || 0) > 1;
      const baseLabel = redactText(collides && g.wsParent ? `${g.wsBase} (${g.wsParent})` : g.wsBase);
      const suffix = ` #${g.id.slice(3, 7)}`;
      let label = baseLabel;
      for (let n = 1; usedLabels.has(label); n++) {
        label = `${baseLabel}${suffix}${n === 1 ? '' : `-${n}`}`;
      }
      usedLabels.add(label);
      g.label = label;
    }
    for (const it of items) {
      it.groupLabel = groupMeta.get(it.groupId)?.label || redactText(it.wsBase);
    }
    const groups = [...groupMeta.values()]
      .map(g => ({ id: g.id, label: g.label, count: g.count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));

    cache = { ts: now, items, byNorm, groups, skippedCount, recentErrors };
    return cache;
  }

  const DSH_FTS_ROW_CAP = 10000;
  const DSH_COLD_CATALOG_CAP = 10000;

  /**
   * Read-only FTS5 search against DSH `state/.dsh/session-query.sqlite`.
   * NOTE: Only `text` is indexed in `persisted_docs`; `session_id` and `type` are UNINDEXED.
   * Use MATCH for word prefixes and a bounded scan for CJK substrings.
   */
  function querySessionQueryFts(q, { role = '', allowedNormSids = null } = {}) {
    if (!hasSessionQueryDb()) return null;
    const matchExpr = buildUnicode61MatchExpr(q);
    if (!matchExpr) return null;

    const maxRows = DSH_FTS_ROW_CAP;
    const db = new DatabaseSync(paths.sessionQueryDb, { open: true, readOnly: true });
    try {
      try {
        db.exec('PRAGMA query_only = ON');
        db.exec('PRAGMA busy_timeout = 3000');
      } catch {}
      const queryTokens = (String(q || '').match(/[\p{L}\p{N}_]+/gu) || []).map(t => t.toLowerCase());
      const cjk = queryTokens.some(token => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(token));
      const hitsByNorm = new Map();
      function collectHits(rows, substringScan = false) {
        let scanned = 0;
        for (const r of rows) {
          if (scanned++ === maxRows) return true;
          const docType = String(r.type || '').toLowerCase();
          if (role === 'user' && !docType.startsWith('user')) continue;
          if (role === 'assistant' && !(docType.startsWith('assistant') || docType.startsWith('agent'))) continue;

          const normSid = String(r.session_id || '').replace(/^session-/, '').toLowerCase();
          if (!normSid) continue;
          if (allowedNormSids && !allowedNormSids.has(normSid)) continue;
          if (substringScan) {
            const candidate = String(r.body_text || '').toLowerCase();
            if (!queryTokens.every(tok => candidate.includes(tok))) continue;
          }
          // Redact BEFORE snippet slicing, and verify redacted text still satisfies query tokens (blocks raw-text secret oracle)
          const { safe, snippet: snip } = makeRedactedSnippet(r.body_text || '', q);
          const safeLow = safe.toLowerCase();
          if (queryTokens.length > 0 && !queryTokens.every(tok => safeLow.includes(tok))) continue;
          const isMsg = docType.startsWith('user') || docType.startsWith('assistant') || docType.startsWith('agent');
          const prio = isMsg ? 2 : 1;
          const matchedRole = docType.startsWith('user')
            ? 'user'
            : (docType.startsWith('assistant') || docType.startsWith('agent'))
              ? 'assistant'
              : 'tool';
          const prev = hitsByNorm.get(normSid);
          if (!prev) {
            hitsByNorm.set(normSid, { prio, role: matchedRole, snippet: snip });
          } else if (prio > prev.prio && snip) {
            hitsByNorm.set(normSid, { prio, role: matchedRole, snippet: snip });
          }
        }
        return false;
      }
      const prefixTruncated = collectHits(db.prepare(
        'SELECT session_id, type, text AS body_text FROM persisted_docs WHERE persisted_docs MATCH ? ORDER BY rowid ASC LIMIT ?',
      ).iterate(matchExpr, maxRows + 1));
      const substringTruncated = cjk && collectHits(db.prepare(
        'SELECT session_id, type, text AS body_text FROM persisted_docs ORDER BY rowid DESC LIMIT ?',
      ).iterate(maxRows + 1), true);
      return { hitsByNorm, truncated: prefixTruncated || substringTruncated };
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  function queryColdCatalog(q, tier, limit = DSH_COLD_CATALOG_CAP, bounds = null) {
    if (!paths || !fs.existsSync(paths.coldCatalogDb)) return null;
    const db = new DatabaseSync(paths.coldCatalogDb, { open: true, readOnly: true });
    try {
      const clauses = [];
      const params = [];
      if (tier === 'hot' || tier === 'cold') {
        clauses.push('tier = ?');
        params.push(tier);
      }
      if (bounds?.minMs !== null && bounds?.minMs !== undefined) {
        clauses.push('updated_at_ms >= ?');
        params.push(bounds.minMs);
      }
      if (bounds?.maxMs !== null && bounds?.maxMs !== undefined) {
        clauses.push('updated_at_ms <= ?');
        params.push(bounds.maxMs);
      }
      const like = `%${escapeSqlLike(q)}%`;
      clauses.push(
        "(norm_sid LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR cwd LIKE ? ESCAPE '\\' OR first_user_preview LIKE ? ESCAPE '\\' OR written_paths_json LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like, like);
      const rows = db.prepare(`
        SELECT norm_sid, title, cwd, first_user_preview, written_paths_json
        FROM sessions
        WHERE ${clauses.join(' AND ')}
        ORDER BY updated_at_ms DESC, norm_sid DESC
        LIMIT ?
      `).all(...params, limit);
      const qLow = String(q || '').toLowerCase();
      const outMap = new Map();
      for (const r of rows) {
        const safePreview = redactText(r.first_user_preview || '');
        const safeHay = `${r.norm_sid || ''} ${redactText(r.title || '')} ${redactText(r.cwd || '')} ${safePreview} ${redactText(r.written_paths_json || '')}`.toLowerCase();
        if (!safeHay.includes(qLow)) continue;
        outMap.set(r.norm_sid, safePreview);
      }
      return {
        hitsByNorm: outMap,
        truncated: rows.length >= limit,
      };
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  const recallAvailable = Boolean(recallCmd && fs.existsSync(recallCmd));

  return {
    summaries,
    catalogTtl: catalogTtlMs,
    exportCatalog: () => getCatalog(),
    installCatalog(data) {
      cache = data;
      managed = true;
    },
    id: 'dsh',
    label: 'DSH Sessions',
    get capabilities() {
      const ftsReady = hasSessionQueryDb();
      return {
        fts: ftsReady,
        regex: false,
        roleFilter: ftsReady,
        groups: true,
        recall: recallAvailable,
        exportMd: true,
      };
    },

    isAvailable() {
      return Boolean(paths && (fs.existsSync(paths.hotSessions) || fs.existsSync(paths.coldSessions)));
    },

    invalidateCache() {
      summaries.reset();
      cache = emptyCache();
    },

    health() {
      if (!this.isAvailable()) {
        return {
          ok: false,
          id: 'dsh',
          label: 'DSH Sessions',
          available: false,
          count: 0,
          error: 'Configured DSH session directories unavailable (<dsh-root>)',
        };
      }
      const cat = getCatalog();
      let hotCount = 0;
      let coldCount = 0;
      for (const it of cat.items) {
        if (it.tier === 'hot') hotCount++;
        else coldCount++;
      }
      return {
        ok: true,
        id: 'dsh',
        label: 'DSH Sessions',
        available: true,
        count: cat.items.length,
        hotCount,
        coldCount,
        ftsAvailable: hasSessionQueryDb(),
        recallAvailable,
        ...(cat.skippedCount > 0 ? { skippedCount: cat.skippedCount } : {}),
        ...(cat.recentErrors.length > 0 ? { recentErrors: cat.recentErrors } : {}),
      };
    },

    listWorkspaces: () => getCatalog().items.map(x => x.cwd),

    listGroups() {
      return getCatalog().groups;
    },

    listSessions({ workspace = '', group = '', since = '', until = '', limit = 200, offset = 0 } = {}) {
      const clamped = Math.max(1, Math.min(500, Number(limit) || 200));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const bounds = parseDateBounds(since, until);
      let items = getCatalog().items;
      if (workspace) items = items.filter(x => x.cwd === workspace);
      if (group === 'hot' || group === 'cold') {
        items = items.filter(x => x.tier === group);
      } else if (group) {
        items = items.filter(x => x.groupId === group);
      }
      if (bounds.active) items = items.filter(x => matchesDateBounds(x, bounds));
      const total = items.length;
      const page = items.slice(safeOffset, safeOffset + clamped);
      return {
        mode: 'list',
        engine: 'catalog',
        truncated: false,
        offset: safeOffset,
        limit: clamped,
        total,
        hasMore: safeOffset + page.length < total,
        items: page.map(x => ({
          id: x.normSid,
          source: 'dsh',
          title: x.title,
          group: x.groupLabel,
          groupId: x.groupId,
          tier: x.tier,
          pinned: x.pinned,
          workspace: redactText(x.cwd),
          sizeKB: x.sizeKB,
          createdAt: x.createdAt,
          updatedAt: x.updatedAt,
        })),
      };
    },

    searchSessions({ q = '', workspace = '', group = '', role = '', since = '', until = '', limit = 200, offset = 0 } = {}) {
      const query = String(q || '').trim();
      if (!query) return this.listSessions({ workspace, group, since, until, limit, offset });
      const clamped = Math.max(1, Math.min(500, Number(limit) || 200));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const pageEnd = safeOffset + clamped;
      const bounds = parseDateBounds(since, until);
      const qLow = query.toLowerCase();
      let items = getCatalog().items;
      if (workspace) items = items.filter(x => x.cwd === workspace);
      if (group === 'hot' || group === 'cold') {
        items = items.filter(x => x.tier === group);
      } else if (group) {
        items = items.filter(x => x.groupId === group);
      }
      if (bounds.active) items = items.filter(x => matchesDateBounds(x, bounds));

      const allowedNormSids = bounds.active || group || workspace
        ? new Set(items.map(x => x.normSid))
        : null;
      const ftsRes = querySessionQueryFts(query, { role, allowedNormSids });
      const ftsHits = ftsRes?.hitsByNorm || null;
      const tierFilter = group === 'hot' || group === 'cold' ? group : '';
      const catRes = !role ? queryColdCatalog(query, tierFilter, DSH_COLD_CATALOG_CAP, bounds) : null;
      const catHits = catRes?.hitsByNorm || null;

      const matched = [];
      let total = 0;
      for (const x of items) {
        const ftsHit = ftsHits?.get(x.normSid);
        const catHit = catHits?.has(x.normSid) ? catHits.get(x.normSid) : null;
        const metaHit =
          !role &&
          (x.title.toLowerCase().includes(qLow) ||
            x.normSid.includes(qLow) ||
            x.cwd.toLowerCase().includes(qLow) ||
            x.groupLabel.toLowerCase().includes(qLow));
        if (!ftsHit && catHit === null && !metaHit) continue;
        const idx = total++;
        if (idx < safeOffset || idx >= pageEnd) continue;
        matched.push({
          id: x.normSid,
          source: 'dsh',
          title: x.title,
          group: x.groupLabel,
          groupId: x.groupId,
          tier: x.tier,
          pinned: x.pinned,
          workspace: redactText(x.cwd),
          ...(ftsHit?.role ? { role: ftsHit.role } : {}),
          sizeKB: x.sizeKB,
          createdAt: x.createdAt,
          updatedAt: x.updatedAt,
          snippet: redactText(ftsHit?.snippet || catHit || x.cwd || x.groupLabel),
        });
      }

      const engine = ftsHits ? 'dsh-fts5' : catHits ? 'cold-catalog' : 'metadata';
      return {
        mode: 'search',
        engine,
        truncated: Boolean(ftsRes?.truncated || catRes?.truncated),
        metadataOnly: !ftsHits,
        offset: safeOffset,
        limit: clamped,
        total,
        hasMore: safeOffset + matched.length < total,
        items: matched,
      };
    },

    getSessionDetail(sid) {
      const norm = String(sid || '').replace(/^session-/, '').toLowerCase();
      const loc = getCatalog().byNorm.get(norm);
      if (!loc) return null;
      const decoded = decodeV4Messages(loc.filePath, { zstdBin, maxBufferBytes });
      return {
        id: loc.normSid,
        source: 'dsh',
        group: loc.groupLabel,
        groupId: loc.groupId,
        tier: loc.tier,
        pinned: loc.pinned,
        canRecall: recallAvailable && loc.tier === 'cold',
        title: loc.title,
        workspace: redactText(decoded.header?.cwd || loc.cwd),
        provider: 'dsh-v4',
        createdAt: loc.createdAt,
        updatedAt: loc.updatedAt,
        eventCount: decoded.eventCount,
        messages: decoded.messages,
      };
    },

    async recallSession(sid, { restart = false } = {}) {
      if (!recallAvailable) {
        const err = new Error('Recall hook is not configured for this DSH source');
        err.statusCode = 400;
        throw err;
      }
      const cleanSid = String(sid || '').trim();
      if (!/^(session-)?[0-9a-fA-F-]{8,64}$/.test(cleanSid)) {
        const err = new Error('Invalid session ID format');
        err.statusCode = 400;
        throw err;
      }
      const args = [recallCmd, cleanSid, '--json'];
      if (restart) args.push('--restart');
      const env = { ...process.env, DSH_ROOT: root };
      if (serviceName) env.DSH_SERVICE_NAME = serviceName;
      let out;
      try {
        ({ stdout: out } = await execFileAsync(process.execPath, args, { encoding: 'utf8', timeout: 120000, env }));
      } catch (execErr) {
        const stdoutStr = execErr?.stdout ? String(execErr.stdout).trim() : '';
        if (stdoutStr) {
          let parsedErr = null;
          try {
            parsedErr = JSON.parse(stdoutStr);
          } catch {}
          if (parsedErr && typeof parsedErr.error === 'string' && parsedErr.error.trim()) {
            const e = new Error(maskDshHookPaths(parsedErr.error, { root, recallCmd }) || 'DSH recall failed');
            e.code = 'DSH_RECALL_FAILED';
            e.statusCode = 500;
            throw e;
          }
        }
        const e = new Error(`DSH recall failed: ${formatExecFailureReason(execErr)}`);
        e.code = 'DSH_RECALL_FAILED';
        e.statusCode = 500;
        throw e;
      }
      let parsedOut;
      try {
        parsedOut = JSON.parse(out.trim());
      } catch {
        const e = new Error('DSH recall failed: invalid JSON output from recall hook');
        e.code = 'DSH_RECALL_FAILED';
        e.statusCode = 500;
        throw e;
      }
      if (this.freshCatalog) {
        this.invalidateCache();
        // The hook succeeded. A catalog failure must not invite a second recall.
        await this.freshCatalog().catch(() => {});
      } else getCatalog(true);
      return parsedOut;
    },

    getWorkspaceRoots() {
      if (!this.isAvailable()) return [];
      const roots = [];
      for (const it of getCatalog().items) {
        if (it.cwd && path.isAbsolute(it.cwd)) {
          roots.push({ path: it.cwd, label: path.basename(it.cwd) || it.cwd, kind: 'session' });
        }
      }
      for (const [sub, label] of [
        ['state/.dsh/skills', 'DSH Skills'],
        ['state/.dsh/references', 'DSH References'],
      ]) {
        const p = path.join(root, sub);
        if (fs.existsSync(p)) roots.push({ path: p, label, kind: 'workspace' });
      }
      return roots;
    },

    lookupById(sid) {
      const norm = String(sid || '').replace(/^session-/, '').toLowerCase();
      const cat = getCatalog();
      return cat.byNorm.get(norm) || cat.items.find(x => x.normSid.startsWith(norm)) || null;
    },
  };
}
