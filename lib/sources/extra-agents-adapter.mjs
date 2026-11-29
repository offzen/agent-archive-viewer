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
import { createFileBackedSource, resolveValidDirs, walkSourceFiles } from './file-source-core.mjs';

const MAX_AIDER_HISTORY_BYTES = 12 * 1024 * 1024;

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
export function createGeminiAdapter({ dir, ttlMs, localIndex = null, maxFiles: customMax } = {}) {
  const maxFiles = Number(customMax) || (localIndex ? 3000 : 1000);
  const scopeRoots = resolveValidDirs(dir ? [dir] : []);

  function parseGeminiFile(fp) {
    let data;
    try { data = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
    const rawMsgs = Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.history) ? data.history : null;
    if (!rawMsgs || rawMsgs.length === 0) return null;
    const messages = [];
    for (let i = 0; i < rawMsgs.length; i++) {
      const m = rawMsgs[i];
      if (!m || typeof m !== 'object') continue;
      const rawRole = String(m.type || m.role || '').toLowerCase();
      const role = rawRole === 'user' ? 'user' : (rawRole === 'gemini' || rawRole === 'model' || rawRole === 'assistant') ? 'assistant' : '';
      if (!role) continue;
      const text = redactText(extractGenericText(m.content ?? m.parts ?? m.text));
      if (!text.trim()) continue;
      messages.push({ id: m.id || `g-${i}`, role, createdAt: m.timestamp || m.createdAt || '', text });
    }
    if (!messages.length) return null;
    return { data, messages };
  }

  return createFileBackedSource({
    id: 'gemini',
    label: 'Gemini CLI',
    scopeRoots,
    ttlMs,
    localIndex,
    availabilityMode: 'items',
    scanCatalog() {
      const { files, truncated } = walkSourceFiles(scopeRoots, {
        matcher: name => /^session-.*\.json$/i.test(name) || name.endsWith('.chat.json'),
        maxFiles,
      });
      const items = [];
      for (const { fullPath: fp } of files) {
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        const parsed = parseGeminiFile(fp);
        if (!parsed) continue;
        const firstUser = parsed.messages.find(m => m.role === 'user')?.text || '';
        const sid = parsed.data?.sessionId || parsed.data?.id || crypto.createHash('sha1').update(fp).digest('hex').slice(0, 16);
        const rawCwd = parsed.data?.cwd || parsed.data?.projectPath || '';
        const cwd = typeof rawCwd === 'string' ? rawCwd : '';
        const group = redactText(cwd ? path.basename(cwd) : path.basename(path.dirname(path.dirname(fp))) || 'gemini');
        const rawTitle = parsed.data?.title
          ? redactText(parsed.data.title)
          : firstUser.replace(/\s+/g, ' ').trim().slice(0, 96) || path.basename(fp, '.json');
        items.push({
          id: String(sid),
          source: 'gemini',
          title: rawTitle,
          group,
          workspace: cwd,
          provider: 'gemini-cli',
          messageCount: parsed.messages.length,
          sizeBytes: st.size,
          sizeKB: Math.max(1, Math.round(st.size / 1024)),
          createdAt: parsed.data?.startTime || parsed.data?.createdAt || new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
          updatedAt: parsed.data?.lastUpdated || new Date(st.mtimeMs).toISOString(),
          updatedAtMs: Math.round(st.mtimeMs),
          filePath: fp,
        });
      }
      return { items, truncated };
    },
    parseSession(rec) {
      const parsed = parseGeminiFile(rec.filePath);
      if (!parsed) return null;
      const { filePath, sizeBytes, updatedAtMs, ...rest } = rec;
      return { ...rest, messages: parsed.messages };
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
  const scopeRoots = resolveValidDirs(Array.isArray(dirs) ? dirs : [dirs]);

  return createFileBackedSource({
    id: 'aider',
    label: 'Aider',
    scopeRoots,
    ttlMs,
    localIndex,
    availabilityMode: 'items',
    scanCatalog() {
      const { files, truncated } = walkSourceFiles(scopeRoots, {
        matcher: name => name === '.aider.chat.history.md' || name.endsWith('.aider.chat.history.md'),
        maxFiles,
      });
      const items = [];
      for (const { fullPath: fp } of files) {
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        if (st.size === 0 || st.size > MAX_AIDER_HISTORY_BYTES) continue;
        let raw = '';
        try { raw = fs.readFileSync(fp, 'utf8'); } catch { continue; }
        const msgs = parseAiderHistoryMarkdown(raw);
        if (!msgs.length) continue;
        const wsDir = path.dirname(fp);
        const firstUser = msgs.find(m => m.role === 'user')?.text || '';
        const id = crypto.createHash('sha1').update(fp).digest('hex').slice(0, 16);
        items.push({
          id,
          source: 'aider',
          title: redactText(`${path.basename(wsDir)} — ${firstUser.replace(/\s+/g, ' ').trim().slice(0, 72) || 'Aider Chat'}`),
          group: redactText(path.basename(wsDir) || 'aider'),
          workspace: wsDir,
          provider: 'aider',
          messageCount: msgs.length,
          sizeBytes: st.size,
          sizeKB: Math.max(1, Math.round(st.size / 1024)),
          createdAt: new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
          updatedAt: new Date(st.mtimeMs).toISOString(),
          updatedAtMs: Math.round(st.mtimeMs),
          filePath: fp,
        });
      }
      return { items, truncated };
    },
    parseSession(rec) {
      let raw = '';
      try { raw = fs.readFileSync(rec.filePath, 'utf8'); } catch { return null; }
      const messages = parseAiderHistoryMarkdown(raw);
      const { filePath, sizeBytes, updatedAtMs, ...rest } = rec;
      return { ...rest, messages };
    },
  });
}

/* ---------------- OpenCode Adapter ---------------- */

/**
 * Creates an OpenCode (`~/.local/share/opencode/storage/session`) read-only JSON session adapter.
 */
export function createOpenCodeAdapter({ dir, ttlMs, localIndex = null, maxFiles: customMax } = {}) {
  const maxFiles = Number(customMax) || (localIndex ? 3000 : 1000);
  const scopeRoots = resolveValidDirs(dir ? [dir] : []);

  function parseOpenCodeFile(fp) {
    let data;
    try { data = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
    const rawMsgs = Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.items) ? data.items : null;
    if (!rawMsgs || !rawMsgs.length) return null;
    const messages = [];
    for (let i = 0; i < rawMsgs.length; i++) {
      const m = rawMsgs[i];
      const role = m?.role === 'user' ? 'user' : (m?.role === 'assistant' || m?.role === 'model') ? 'assistant' : '';
      if (!role) continue;
      const text = redactText(extractGenericText(m.content ?? m.parts ?? m.text));
      if (!text.trim()) continue;
      messages.push({ id: m.id || `oc-${i}`, role, createdAt: m.createdAt || m.timestamp || '', text });
    }
    if (!messages.length) return null;
    return { data, messages };
  }

  return createFileBackedSource({
    id: 'opencode',
    label: 'OpenCode',
    scopeRoots,
    ttlMs,
    localIndex,
    availabilityMode: 'items',
    scanCatalog() {
      const { files, truncated } = walkSourceFiles(scopeRoots, {
        matcher: name => name.endsWith('.json'),
        maxFiles,
      });
      const items = [];
      for (const { fullPath: fp } of files) {
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        const parsed = parseOpenCodeFile(fp);
        if (!parsed) continue;
        const sid = parsed.data?.id || parsed.data?.sessionID || path.basename(fp, '.json');
        const rawCwd = parsed.data?.directory || parsed.data?.cwd || parsed.data?.workspace || '';
        const cwd = typeof rawCwd === 'string' ? rawCwd : '';
        const firstUser = parsed.messages.find(m => m.role === 'user')?.text || '';
        const rawTitle = parsed.data?.title
          ? redactText(parsed.data.title)
          : firstUser.replace(/\s+/g, ' ').trim().slice(0, 96) || `OpenCode ${String(sid).slice(0, 8)}`;
        items.push({
          id: String(sid),
          source: 'opencode',
          title: rawTitle,
          group: redactText(cwd ? path.basename(cwd) : 'opencode'),
          workspace: cwd,
          provider: 'opencode',
          messageCount: parsed.messages.length,
          sizeBytes: st.size,
          sizeKB: Math.max(1, Math.round(st.size / 1024)),
          createdAt: parsed.data?.time?.created ? new Date(parsed.data.time.created).toISOString() : new Date(st.birthtimeMs || st.mtimeMs).toISOString(),
          updatedAt: parsed.data?.time?.updated ? new Date(parsed.data.time.updated).toISOString() : new Date(st.mtimeMs).toISOString(),
          updatedAtMs: Math.round(parsed.data?.time?.updated || st.mtimeMs),
          filePath: fp,
        });
      }
      return { items, truncated };
    },
    parseSession(rec) {
      const parsed = parseOpenCodeFile(rec.filePath);
      if (!parsed) return null;
      const { filePath, sizeBytes, updatedAtMs, ...rest } = rec;
      return { ...rest, messages: parsed.messages };
    },
  });
}
