/**
 * Additional read-only AI Coding Agent Session Adapters backed by `file-source-core`:
 * - Gemini CLI (~/.gemini/tmp/.../chats/session-*.json)
 * - Aider (.aider.chat.history.md files under configured directories)
 * - OpenCode (~/.local/share/opencode/storage/session/.../*.json)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { redactText } from '../core/redact.mjs';
import {
  createFileBackedSource,
  formatSafeFileError,
  inspectConfiguredDirs,
  safeEpochMs,
  safeIsoDate,
  walkSourceFiles,
} from './file-source-core.mjs';

export { safeIsoDate };

const MAX_AIDER_HISTORY_BYTES = 12 * 1024 * 1024;
const MAX_PARSE_ERRORS = 5;

function resolveSessionId(primary, secondary, fallback) {
  if (typeof primary === 'string' && primary.trim()) return primary.trim();
  if (typeof primary === 'number' && Number.isFinite(primary)) return String(primary);
  if (typeof secondary === 'string' && secondary.trim()) return secondary.trim();
  if (typeof secondary === 'number' && Number.isFinite(secondary)) return String(secondary);
  return fallback;
}

function extractGenericText(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) {
    return val
      .map(p => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : typeof p?.content === 'string' ? p.content : ''))
      .filter(Boolean)
      .join('\n\n');
  }
  if (typeof val === 'object') {
    if (typeof val.text === 'string') return val.text;
    if (typeof val.content === 'string') return val.content;
    if (Array.isArray(val.parts)) return extractGenericText(val.parts);
  }
  return '';
}

/* ---------------- Gemini CLI Adapter ---------------- */

/**
 * Creates a Gemini CLI (`~/.gemini/tmp`) read-only JSON session adapter.
 */
export function createGeminiAdapter({ dir, ttlMs, localIndex = null, maxFiles: customMax, autoDiscovered = false } = {}) {
  const maxFiles = Number(customMax) || (localIndex ? 3000 : 1000);
  const { validDirs: scopeRoots, rootErrors } = inspectConfiguredDirs(dir ? [dir] : []);

  function parseGeminiFile(fp) {
    let raw;
    try {
      raw = fs.readFileSync(fp, 'utf8');
    } catch (err) {
      return { _skipped: true, reason: `unreadable file (${err?.code || 'read error'})` };
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { _skipped: true, reason: 'malformed JSON' };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { _skipped: true, reason: 'expected JSON object root' };
    }
    const rawMsgs = Array.isArray(data.messages) ? data.messages : Array.isArray(data.history) ? data.history : null;
    if (!rawMsgs || rawMsgs.length === 0) {
      return { _skipped: true, reason: 'no valid messages (missing messages/history array)' };
    }
    const messages = [];
    for (let i = 0; i < rawMsgs.length; i++) {
      const m = rawMsgs[i];
      if (!m || typeof m !== 'object') continue;
      const rawRole = String(m.type || m.role || '').toLowerCase();
      const role = rawRole === 'user' ? 'user' : (rawRole === 'gemini' || rawRole === 'model' || rawRole === 'assistant') ? 'assistant' : '';
      if (!role) continue;
      const text = redactText(extractGenericText(m.content ?? m.parts ?? m.text));
      if (!text.trim()) continue;
      const ts = typeof m.timestamp === 'string'
        ? m.timestamp
        : typeof m.createdAt === 'string'
          ? m.createdAt
          : typeof (m.timestamp ?? m.createdAt) === 'number'
            ? safeIsoDate(m.timestamp ?? m.createdAt)
            : '';
      messages.push({
        id: resolveSessionId(m.id, null, `g-${i}`),
        role,
        createdAt: ts,
        text,
      });
    }
    if (!messages.length) {
      return { _skipped: true, reason: 'no user/assistant messages matched Gemini JSON schema' };
    }
    return { data, messages };
  }

  function buildGeminiSummary(fp, parsed, st) {
    const firstUser = parsed.messages.find(m => m.role === 'user')?.text || '';
    const fallbackSid = crypto.createHash('sha1').update(fp).digest('hex').slice(0, 16);
    const sid = resolveSessionId(parsed.data?.sessionId, parsed.data?.id, fallbackSid);
    const rawCwd = parsed.data?.cwd || parsed.data?.projectPath || '';
    const cwd = typeof rawCwd === 'string' ? rawCwd : '';
    const group = redactText(cwd ? path.basename(cwd) : path.basename(path.dirname(path.dirname(fp))) || 'gemini');
    const rawTitle = typeof parsed.data?.title === 'string' && parsed.data.title.trim()
      ? redactText(parsed.data.title.trim())
      : firstUser.replace(/\s+/g, ' ').trim().slice(0, 96) || path.basename(fp, '.json');
    return {
      id: String(sid),
      source: 'gemini',
      title: rawTitle,
      group,
      workspace: cwd,
      provider: 'gemini-cli',
      messageCount: parsed.messages.length,
      sizeBytes: st.size,
      sizeKB: Math.max(1, Math.round(st.size / 1024)),
      createdAt: safeIsoDate(parsed.data?.startTime, parsed.data?.createdAt, st.birthtimeMs, st.mtimeMs),
      updatedAt: safeIsoDate(parsed.data?.lastUpdated, parsed.data?.updatedAt, st.mtimeMs),
      updatedAtMs: safeEpochMs(parsed.data?.lastUpdated, parsed.data?.updatedAt, st.mtimeMs),
      mtimeMs: safeEpochMs(st.mtimeMs),
      filePath: fp,
    };
  }

  return createFileBackedSource({
    id: 'gemini',
    label: 'Gemini CLI',
    scopeRoots,
    rootErrors,
    ttlMs,
    localIndex,
    availabilityMode: autoDiscovered ? 'items' : 'roots',
    scanCatalog(helpersOnly = false) {
      const items = [];
      let skippedCount = 0;
      const parseErrors = [];
      const skippedPaths = [];
      function recordSkip(fp, reasonOrErr, mtimeMs = null, extraPaths = []) {
        skippedCount++;
        const hasMtime = typeof mtimeMs === 'number' && Number.isFinite(mtimeMs);
        skippedPaths.push({ filePath: fp, mtimeMs: hasMtime ? mtimeMs : null, statOk: hasMtime });
        if (parseErrors.length < MAX_PARSE_ERRORS) {
          parseErrors.push(
            typeof reasonOrErr === 'string'
              ? redactText(`${path.basename(fp)}: ${reasonOrErr}`)
              : formatSafeFileError(fp, reasonOrErr, extraPaths),
          );
        }
      }
      const fileMatcher = name => /^session-.*\.json$/i.test(name) || name.endsWith('.chat.json');
      if (helpersOnly) return { fileMatcher, inspectOverflowItem };
      const { files, overflowFiles, truncated, discoveryCapped } = walkSourceFiles(scopeRoots, {
        matcher: fileMatcher,
        maxFiles,
        onSkip: (fp, err, extraPaths) => recordSkip(fp, err, null, extraPaths),
      });
      function inspectOverflowItem({ fullPath: fp }) {
        const st = fs.statSync(fp);
        const parsed = parseGeminiFile(fp);
        if (!parsed || parsed._skipped) return null;
        return buildGeminiSummary(fp, parsed, st);
      }
      for (const { fullPath: fp } of files) {
        let st;
        try {
          st = fs.statSync(fp);
        } catch (err) {
          recordSkip(fp, err);
          continue;
        }
        try {
          const parsed = parseGeminiFile(fp);
          if (!parsed || parsed._skipped) {
            recordSkip(fp, parsed?.reason || 'unreadable session', st.mtimeMs);
            continue;
          }
          items.push(buildGeminiSummary(fp, parsed, st));
        } catch (err) {
          recordSkip(fp, err, st.mtimeMs);
        }
      }
      return {
        items,
        overflowFiles,
        discoveryCapped,
        fileMatcher,
        inspectOverflowItem,
        truncated,
        skippedCount,
        parseErrors,
        skippedPaths,
      };
    },
    parseSession(rec) {
      try {
        const parsed = parseGeminiFile(rec.filePath);
        if (!parsed || parsed._skipped) return null;
        const { filePath, sizeBytes, updatedAtMs, mtimeMs, ...rest } = rec;
        return { ...rest, messages: parsed.messages };
      } catch {
        return null;
      }
    },
  });
}

/* ---------------- Aider Adapter (.aider.chat.history.md) ---------------- */

/**
 * Parses `.aider.chat.history.md` into normalized user/assistant turns.
 * @param {string} raw
 */
export function parseAiderHistoryMarkdown(raw) {
  const text = String(raw || '');
  const lines = text.split(/\r?\n/);
  const messages = [];
  let curRole = '';
  let curTs = '';
  let buf = [];

  function flush() {
    const body = redactText(buf.join('\n').trim());
    if (curRole && body) {
      messages.push({ id: `a-${messages.length}`, role: curRole, createdAt: curTs, text: body });
    }
    buf = [];
  }

  for (const ln of lines) {
    const sessHdr = ln.match(/^#\s+aider chat started at\s+(.+)$/i);
    if (sessHdr) {
      flush();
      curTs = sessHdr[1].trim();
      curRole = '';
      continue;
    }
    if (ln.startsWith('#### ')) {
      flush();
      curRole = 'user';
      buf.push(ln.slice(5));
      continue;
    }
    if (curRole === 'user' && ln.trim() === '') {
      flush();
      curRole = 'assistant';
      continue;
    }
    if (!curRole && ln.trim()) {
      curRole = 'assistant';
    }
    buf.push(ln);
  }
  flush();
  return messages;
}

/**
 * Creates an Aider (`.aider.chat.history.md`) read-only session adapter.
 */
export function createAiderAdapter({ dirs = [], ttlMs, localIndex = null, maxFiles: customMax } = {}) {
  const maxFiles = Number(customMax) || (localIndex ? 3000 : 1000);
  const { validDirs: scopeRoots, rootErrors } = inspectConfiguredDirs(Array.isArray(dirs) ? dirs : [dirs]);

  return createFileBackedSource({
    id: 'aider',
    label: 'Aider',
    scopeRoots,
    rootErrors,
    ttlMs,
    localIndex,
    availabilityMode: 'roots',
    scanCatalog(helpersOnly = false) {
      const items = [];
      let skippedCount = 0;
      const parseErrors = [];
      const skippedPaths = [];
      function recordSkip(fp, reasonOrErr, mtimeMs = null, extraPaths = []) {
        skippedCount++;
        const hasMtime = typeof mtimeMs === 'number' && Number.isFinite(mtimeMs);
        skippedPaths.push({ filePath: fp, mtimeMs: hasMtime ? mtimeMs : null, statOk: hasMtime });
        if (parseErrors.length < MAX_PARSE_ERRORS) {
          parseErrors.push(
            typeof reasonOrErr === 'string'
              ? redactText(`${path.basename(fp)}: ${reasonOrErr}`)
              : formatSafeFileError(fp, reasonOrErr, extraPaths),
          );
        }
      }
      function buildAiderSummary(fp, msgs, st) {
        const wsDir = path.dirname(fp);
        const firstUser = msgs.find(m => m.role === 'user')?.text || '';
        const id = crypto.createHash('sha1').update(fp).digest('hex').slice(0, 16);
        return {
          id,
          source: 'aider',
          title: redactText(`${path.basename(wsDir)} — ${firstUser.replace(/\s+/g, ' ').trim().slice(0, 72) || 'Aider Chat'}`),
          group: redactText(path.basename(wsDir) || 'aider'),
          workspace: wsDir,
          provider: 'aider',
          messageCount: msgs.length,
          sizeBytes: st.size,
          sizeKB: Math.max(1, Math.round(st.size / 1024)),
          createdAt: safeIsoDate(st.birthtimeMs, st.mtimeMs),
          updatedAt: safeIsoDate(st.mtimeMs),
          updatedAtMs: safeEpochMs(st.mtimeMs),
          mtimeMs: safeEpochMs(st.mtimeMs),
          filePath: fp,
        };
      }
      const fileMatcher = name => name === '.aider.chat.history.md' || name.endsWith('.aider.chat.history.md');
      if (helpersOnly) return { fileMatcher, inspectOverflowItem };
      const { files, overflowFiles, truncated, discoveryCapped } = walkSourceFiles(scopeRoots, {
        matcher: fileMatcher,
        maxFiles,
        onSkip: (fp, err, extraPaths) => recordSkip(fp, err, null, extraPaths),
      });
      function inspectOverflowItem({ fullPath: fp }) {
        const st = fs.statSync(fp);
        if (st.size === 0 || st.size > MAX_AIDER_HISTORY_BYTES) return null;
        const msgs = parseAiderHistoryMarkdown(fs.readFileSync(fp, 'utf8'));
        return msgs.length ? buildAiderSummary(fp, msgs, st) : null;
      }
      for (const { fullPath: fp } of files) {
        let st;
        try {
          st = fs.statSync(fp);
        } catch (err) {
          recordSkip(fp, err);
          continue;
        }
        if (st.size === 0) {
          recordSkip(fp, 'empty history file', st.mtimeMs);
          continue;
        }
        if (st.size > MAX_AIDER_HISTORY_BYTES) {
          recordSkip(fp, 'exceeds 12 MiB limit', st.mtimeMs);
          continue;
        }
        try {
          const raw = fs.readFileSync(fp, 'utf8');
          const msgs = parseAiderHistoryMarkdown(raw);
          if (!msgs.length) {
            recordSkip(fp, 'no valid chat turns found', st.mtimeMs);
            continue;
          }
          items.push(buildAiderSummary(fp, msgs, st));
        } catch (err) {
          recordSkip(fp, err, st.mtimeMs);
        }
      }
      return {
        items,
        overflowFiles,
        discoveryCapped,
        fileMatcher,
        inspectOverflowItem,
        truncated,
        skippedCount,
        parseErrors,
        skippedPaths,
      };
    },
    parseSession(rec) {
      try {
        const raw = fs.readFileSync(rec.filePath, 'utf8');
        const messages = parseAiderHistoryMarkdown(raw);
        if (!messages.length) return null;
        const { filePath, sizeBytes, updatedAtMs, mtimeMs, ...rest } = rec;
        return { ...rest, messages };
      } catch {
        return null;
      }
    },
  });
}

/* ---------------- OpenCode Adapter ---------------- */

/**
 * Creates an OpenCode (`~/.local/share/opencode/storage/session`) read-only JSON session adapter.
 */
export function createOpenCodeAdapter({ dir, ttlMs, localIndex = null, maxFiles: customMax, autoDiscovered = false } = {}) {
  const maxFiles = Number(customMax) || (localIndex ? 3000 : 1000);
  const { validDirs: scopeRoots, rootErrors } = inspectConfiguredDirs(dir ? [dir] : []);

  function parseOpenCodeFile(fp) {
    let raw;
    try {
      raw = fs.readFileSync(fp, 'utf8');
    } catch (err) {
      return { _skipped: true, reason: `unreadable file (${err?.code || 'read error'})` };
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return { _skipped: true, reason: 'malformed JSON' };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { _skipped: true, reason: 'expected JSON object root' };
    }
    const rawMsgs = Array.isArray(data.messages) ? data.messages : Array.isArray(data.items) ? data.items : null;
    if (!rawMsgs || !rawMsgs.length) {
      return { _skipped: true, reason: 'no valid messages (missing messages/items array)' };
    }
    const messages = [];
    for (let i = 0; i < rawMsgs.length; i++) {
      const m = rawMsgs[i];
      if (!m || typeof m !== 'object') continue;
      const role = m.role === 'user' ? 'user' : (m.role === 'assistant' || m.role === 'model') ? 'assistant' : '';
      if (!role) continue;
      const text = redactText(extractGenericText(m.content ?? m.parts ?? m.text));
      if (!text.trim()) continue;
      const ts = typeof m.createdAt === 'string'
        ? m.createdAt
        : typeof m.timestamp === 'string'
          ? m.timestamp
          : typeof (m.createdAt ?? m.timestamp) === 'number'
            ? safeIsoDate(m.createdAt ?? m.timestamp)
            : '';
      messages.push({
        id: resolveSessionId(m.id, null, `oc-${i}`),
        role,
        createdAt: ts,
        text,
      });
    }
    if (!messages.length) {
      return { _skipped: true, reason: 'no user/assistant messages matched OpenCode JSON schema' };
    }
    return { data, messages };
  }

  function buildOpenCodeSummary(fp, parsed, st) {
    const sid = resolveSessionId(parsed.data?.id, parsed.data?.sessionID, path.basename(fp, '.json'));
    const rawCwd = parsed.data?.directory || parsed.data?.cwd || parsed.data?.workspace || '';
    const cwd = typeof rawCwd === 'string' ? rawCwd : '';
    const firstUser = parsed.messages.find(m => m.role === 'user')?.text || '';
    const rawTitle = typeof parsed.data?.title === 'string' && parsed.data.title.trim()
      ? redactText(parsed.data.title.trim())
      : firstUser.replace(/\s+/g, ' ').trim().slice(0, 96) || `OpenCode ${String(sid).slice(0, 8)}`;
    return {
      id: String(sid),
      source: 'opencode',
      title: rawTitle,
      group: redactText(cwd ? path.basename(cwd) : 'opencode'),
      workspace: cwd,
      provider: 'opencode',
      messageCount: parsed.messages.length,
      sizeBytes: st.size,
      sizeKB: Math.max(1, Math.round(st.size / 1024)),
      createdAt: safeIsoDate(parsed.data?.time?.created, parsed.data?.createdAt, st.birthtimeMs, st.mtimeMs),
      updatedAt: safeIsoDate(parsed.data?.time?.updated, parsed.data?.updatedAt, st.mtimeMs),
      updatedAtMs: safeEpochMs(parsed.data?.time?.updated, parsed.data?.updatedAt, st.mtimeMs),
      mtimeMs: safeEpochMs(st.mtimeMs),
      filePath: fp,
    };
  }

  return createFileBackedSource({
    id: 'opencode',
    label: 'OpenCode',
    scopeRoots,
    rootErrors,
    ttlMs,
    localIndex,
    availabilityMode: autoDiscovered ? 'items' : 'roots',
    scanCatalog(helpersOnly = false) {
      const items = [];
      let skippedCount = 0;
      const parseErrors = [];
      const skippedPaths = [];
      function recordSkip(fp, reasonOrErr, mtimeMs = null, extraPaths = []) {
        skippedCount++;
        const hasMtime = typeof mtimeMs === 'number' && Number.isFinite(mtimeMs);
        skippedPaths.push({ filePath: fp, mtimeMs: hasMtime ? mtimeMs : null, statOk: hasMtime });
        if (parseErrors.length < MAX_PARSE_ERRORS) {
          parseErrors.push(
            typeof reasonOrErr === 'string'
              ? redactText(`${path.basename(fp)}: ${reasonOrErr}`)
              : formatSafeFileError(fp, reasonOrErr, extraPaths),
          );
        }
      }
      const fileMatcher = name => name.endsWith('.json');
      if (helpersOnly) return { fileMatcher, inspectOverflowItem };
      const { files, overflowFiles, truncated, discoveryCapped } = walkSourceFiles(scopeRoots, {
        matcher: fileMatcher,
        maxFiles,
        onSkip: (fp, err, extraPaths) => recordSkip(fp, err, null, extraPaths),
      });
      function inspectOverflowItem({ fullPath: fp }) {
        const st = fs.statSync(fp);
        const parsed = parseOpenCodeFile(fp);
        if (!parsed || parsed._skipped) return null;
        return buildOpenCodeSummary(fp, parsed, st);
      }
      for (const { fullPath: fp } of files) {
        let st;
        try {
          st = fs.statSync(fp);
        } catch (err) {
          recordSkip(fp, err);
          continue;
        }
        try {
          const parsed = parseOpenCodeFile(fp);
          if (!parsed || parsed._skipped) {
            recordSkip(fp, parsed?.reason || 'unreadable session', st.mtimeMs);
            continue;
          }
          items.push(buildOpenCodeSummary(fp, parsed, st));
        } catch (err) {
          recordSkip(fp, err, st.mtimeMs);
        }
      }
      return {
        items,
        overflowFiles,
        discoveryCapped,
        fileMatcher,
        inspectOverflowItem,
        truncated,
        skippedCount,
        parseErrors,
        skippedPaths,
      };
    },
    parseSession(rec) {
      try {
        const parsed = parseOpenCodeFile(rec.filePath);
        if (!parsed || parsed._skipped) return null;
        const { filePath, sizeBytes, updatedAtMs, mtimeMs, ...rest } = rec;
        return { ...rest, messages: parsed.messages };
      } catch {
        return null;
      }
    },
  });
}
