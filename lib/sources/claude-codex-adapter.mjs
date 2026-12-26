/**
 * Read-only JSONL Session Adapters for Claude Code (~/.claude/projects)
 * and OpenAI Codex CLI (~/.codex/sessions), backed by `file-source-core`.
 */

import { createSummaryCache } from './summary-cache.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { redactText } from '../core/redact.mjs';
import {
  createFileBackedSource,
  formatSafeFileError,
  inspectConfiguredDirs,
  safeEpochMs,
  safeIsoDate,
  walkSourceFiles,
} from './file-source-core.mjs';

function extractBlocks(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(p => {
        if (typeof p === 'string') return p;
        if (p && (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') && typeof p.text === 'string') {
          return p.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

function makeJsonlAdapter({ id, label, baseDir, parseFile, ttlMs = 12000, localIndex = null, maxFiles }) {
  const MAX_FILES = Number(maxFiles) || (localIndex ? 4000 : 1500);
  const { validDirs: validRoots, rootErrors } = inspectConfiguredDirs(baseDir ? [baseDir] : []);

  const summaries = createSummaryCache(id);
  return createFileBackedSource({
    summaries,
    id,
    label,
    scopeRoots: validRoots,
    rootErrors,
    ttlMs,
    localIndex,
    listEngine: 'jsonl',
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
        if (parseErrors.length < 5) {
          parseErrors.push(
            typeof reasonOrErr === 'string'
              ? redactText(`${path.basename(fp)}: ${reasonOrErr}`)
              : formatSafeFileError(fp, reasonOrErr, extraPaths),
          );
        }
      }
      const fileMatcher = name => name.endsWith('.jsonl');
      if (helpersOnly) return { fileMatcher, inspectOverflowItem };
      const { files, overflowFiles, truncated, discoveryCapped } = walkSourceFiles(validRoots, {
        matcher: fileMatcher,
        maxFiles: MAX_FILES,
        maxDepth: 6,
        onSkip: (fp, err, extraPaths) => recordSkip(fp, err, null, extraPaths),
      });
      function inspectOverflowItem({ fullPath }) {
        const st = fs.statSync(fullPath);
        if (st.size === 0) return null;
        const meta = parseFile(fullPath, { summaryOnly: true, stat: st });
        return meta && !meta._skipped && !meta._filtered ? meta : null;
      }
      const summary = summaries.begin();
      for (const { fullPath, stat: st } of files) {
        if (st.size === 0) {
          skippedPaths.push({ filePath: fullPath, mtimeMs: st.mtimeMs, statOk: true });
          continue;
        }
        let meta;
        try {
          meta = summary(fullPath, st, () => parseFile(fullPath, { summaryOnly: true, stat: st }));
        } catch (err) {
          recordSkip(fullPath, err, st.mtimeMs);
          continue;
        }
        if (!meta) {
          recordSkip(fullPath, 'unreadable JSONL', st.mtimeMs);
          continue;
        }
        if (meta._filtered) {
          skippedPaths.push({ filePath: fullPath, mtimeMs: st.mtimeMs, statOk: true });
          continue;
        }
        if (meta._skipped) {
          recordSkip(fullPath, meta.reason, st.mtimeMs);
          continue;
        }
        items.push(meta);
      }
      return {
        items,
        overflowFiles,
        discoveryCapped,
        fileMatcher,
        maxDepth: 6,
        inspectOverflowItem,
        truncated,
        skippedCount,
        parseErrors,
        skippedPaths,
      };
    },
    parseSession(rec) {
      try {
        const res = parseFile(rec.filePath, {
          summaryOnly: false,
          stat: { mtimeMs: rec.updatedAtMs, size: rec.sizeBytes || (rec.sizeKB || 0) * 1024 },
        });
        return res && !res._skipped && !res._filtered ? res : null;
      } catch {
        return null;
      }
    },
  });
}

const CLAUDE_NON_TURN_TYPES = new Set(['summary', 'file-history-snapshot', 'system', 'queue-operation']);

/**
 * Creates a Claude Code (`~/.claude/projects`) read-only JSONL session adapter.
 */
export function createClaudeAdapter({ dir, ttlMs, localIndex = null, maxFiles } = {}) {
  return makeJsonlAdapter({
    id: 'claude',
    label: 'Claude Code',
    baseDir: dir,
    ttlMs,
    localIndex,
    maxFiles,
    parseFile(fp, { summaryOnly, stat }) {
      let raw;
      try { raw = fs.readFileSync(fp, 'utf8'); } catch { return null; }
      const lines = raw.split('\n').filter(Boolean);
      let sessionId = path.basename(fp, '.jsonl');
      let nativeId = false;
      let cwd = '';
      let firstUser = '';
      let createdAt = '';
      let validMessages = 0;
      let badJsonLines = 0;
      let filteredEvents = 0;
      const messages = [];

      for (let i = 0; i < lines.length; i++) {
        let ev;
        try { ev = JSON.parse(lines[i]); } catch { badJsonLines++; continue; }
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) { badJsonLines++; continue; }
        if (ev.isSidechain) { filteredEvents++; continue; }
        if (typeof ev.type === 'string' && CLAUDE_NON_TURN_TYPES.has(ev.type)) { filteredEvents++; continue; }
        if (!cwd && typeof ev.cwd === 'string' && ev.cwd) cwd = ev.cwd;
        if ((typeof ev.sessionId === 'string' && ev.sessionId.trim()) || typeof ev.sessionId === 'number') {
          sessionId = String(ev.sessionId).trim();
          nativeId = true;
        }
        if (!createdAt && typeof ev.timestamp === 'string' && ev.timestamp) createdAt = ev.timestamp;
        const role = ev.type === 'user' || ev.message?.role === 'user'
          ? 'user'
          : ev.type === 'assistant' || ev.message?.role === 'assistant'
            ? 'assistant'
            : '';
        if (!role) continue;
        const rawText = extractBlocks(ev.message?.content ?? ev.content ?? ev.text);
        if (!rawText.trim()) continue;
        validMessages++;
        const safeText = redactText(rawText);
        if (role === 'user' && !firstUser) firstUser = safeText.replace(/\s+/g, ' ').trim().slice(0, 96);
        if (!summaryOnly) {
          messages.push({
            id: typeof ev.uuid === 'string' && ev.uuid ? ev.uuid : `c-${i}`,
            role,
            createdAt: typeof ev.timestamp === 'string' ? ev.timestamp : '',
            text: safeText,
          });
        }
      }

      if (validMessages === 0) {
        if (badJsonLines === 0 && filteredEvents > 0) {
          return { _filtered: true };
        }
        return {
          _skipped: true,
          reason: badJsonLines > 0
            ? `no valid messages (${badJsonLines} malformed JSON line${badJsonLines > 1 ? 's' : ''})`
            : 'no user/assistant messages matched Claude JSONL schema',
        };
      }
      const group = redactText(cwd ? path.basename(cwd) : path.basename(path.dirname(fp)));
      const base = {
        id: sessionId,
        source: 'claude',
        title: redactText(firstUser || `Claude ${sessionId.slice(0, 8)}`),
        group,
        workspace: cwd,
        provider: 'claude-code',
        sizeBytes: stat?.size || 0,
        sizeKB: Math.max(1, Math.round((stat?.size || 0) / 1024)),
        createdAt: safeIsoDate(createdAt, stat?.mtimeMs),
        updatedAt: safeIsoDate(stat?.mtimeMs),
        updatedAtMs: safeEpochMs(stat?.mtimeMs),
        filePath: fp,
      };
      if (summaryOnly) return base;
      const detail = { ...base, messages };
      if (nativeId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) {
        detail.resumeCommand = 'claude --resume ' + sessionId;
      }
      return detail;
    },
  });
}

const CODEX_BOOTSTRAP_TAGS = [
  'instructions',
  'environment_context',
  'permissions instructions',
  'permissions_instructions',
  'collaboration_mode',
];

function findCloseTagEnd(text, tagLower, searchStart) {
  const openLower = `<${tagLower}>`;
  const closeLower = `</${tagLower}>`;
  const openLen = openLower.length;
  const closeLen = closeLower.length;
  let depth = 1;
  let idx = searchStart;
  while (idx < text.length) {
    const lt = text.indexOf('<', idx);
    if (lt === -1) return -1;
    if (lt + closeLen <= text.length && text.slice(lt, lt + closeLen).toLowerCase() === closeLower) {
      depth -= 1;
      if (depth === 0) return lt + closeLen;
      idx = lt + closeLen;
      continue;
    }
    if (lt + openLen <= text.length && text.slice(lt, lt + openLen).toLowerCase() === openLower) {
      depth += 1;
      idx = lt + openLen;
      continue;
    }
    idx = lt + 1;
  }
  return -1;
}

function sliceUtf16Safe(str, maxUnits = 96) {
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

/**
 * Deterministic O(n) forward scanner that strips Codex CLI injected bootstrap
 * headers (`# AGENTS.md instructions...`) and leading balanced wrapper blocks,
 * redacting multiline secrets before collapsing whitespace and slicing to 96 chars.
 */
export function extractMeaningfulCodexTitle(rawText) {
  if (typeof rawText !== 'string' || !rawText) return '';
  const text = rawText;
  const len = text.length;
  let pos = 0;

  while (pos < len) {
    while (pos < len && /\s/.test(text[pos])) pos++;
    if (pos >= len) break;

    if (text.slice(pos, pos + 24).toLowerCase() === '# agents.md instructions') {
      const nl = text.indexOf('\n', pos);
      pos = nl === -1 ? len : nl + 1;
      continue;
    }

    let strippedTag = false;
    let unmatchedOpenTag = false;
    for (const tag of CODEX_BOOTSTRAP_TAGS) {
      const openTag = `<${tag}>`;
      if (pos + openTag.length <= len && text.slice(pos, pos + openTag.length).toLowerCase() === openTag) {
        const closeEnd = findCloseTagEnd(text, tag, pos + openTag.length);
        if (closeEnd !== -1) {
          pos = closeEnd;
          strippedTag = true;
        } else {
          unmatchedOpenTag = true;
        }
        break;
      }
    }
    if (strippedTag) continue;
    if (unmatchedOpenTag) break;

    break;
  }

  const remainder = text.slice(pos);
  if (!remainder.trim()) return '';
  const redactedMultiline = redactText(remainder);
  const collapsed = redactedMultiline.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return sliceUtf16Safe(redactText(collapsed).trim(), 96);
}

/**
 * Creates a Codex CLI (`~/.codex/sessions`) read-only JSONL session adapter.
 */
export function createCodexAdapter({ dir, ttlMs, localIndex = null, maxFiles } = {}) {
  return makeJsonlAdapter({
    id: 'codex',
    label: 'Codex CLI',
    baseDir: dir,
    ttlMs,
    localIndex,
    maxFiles,
    parseFile(fp, { summaryOnly, stat }) {
      let raw;
      try { raw = fs.readFileSync(fp, 'utf8'); } catch { return null; }
      const lines = raw.split('\n').filter(Boolean);
      let sessionId = path.basename(fp, '.jsonl');
      let nativeId = false;
      let cwd = '';
      let firstUser = '';
      let createdAt = '';
      let validMessages = 0;
      let badJsonLines = 0;
      const messages = [];

      for (let i = 0; i < lines.length; i++) {
        let ev;
        try { ev = JSON.parse(lines[i]); } catch { badJsonLines++; continue; }
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) { badJsonLines++; continue; }
        if (!createdAt && typeof ev.timestamp === 'string' && ev.timestamp) createdAt = ev.timestamp;
        if (ev.type === 'session_meta') {
          if ((typeof ev.payload?.session_id === 'string' && ev.payload.session_id.trim()) || typeof ev.payload?.session_id === 'number') {
            sessionId = String(ev.payload.session_id).trim();
            nativeId = true;
          } else if ((typeof ev.payload?.id === 'string' && ev.payload.id.trim()) || typeof ev.payload?.id === 'number') {
            sessionId = String(ev.payload.id).trim();
            nativeId = true;
          }
          if (typeof ev.payload?.cwd === 'string' && ev.payload.cwd) cwd = ev.payload.cwd;
          continue;
        }
        if (ev.type === 'response_item' && ev.payload?.type === 'message') {
          const role = ev.payload.role;
          if (role !== 'user' && role !== 'assistant') continue;
          const rawText = extractBlocks(ev.payload.content);
          if (!rawText.trim()) continue;
          validMessages++;
          const safeText = redactText(rawText);
          if (role === 'user' && !firstUser) firstUser = extractMeaningfulCodexTitle(rawText);
          if (!summaryOnly) {
            messages.push({
              id: typeof ev.payload.id === 'string' && ev.payload.id ? ev.payload.id : `x-${i}`,
              role,
              createdAt: typeof ev.timestamp === 'string' ? ev.timestamp : '',
              text: safeText,
            });
          }
        }
      }

      if (validMessages === 0) {
        return {
          _skipped: true,
          reason: badJsonLines > 0
            ? `no valid messages (${badJsonLines} malformed JSON line${badJsonLines > 1 ? 's' : ''})`
            : 'no user/assistant messages matched Codex JSONL schema',
        };
      }

      const group = redactText(cwd ? path.basename(cwd) : path.basename(path.dirname(fp)));
      const base = {
        id: sessionId,
        source: 'codex',
        title: redactText(firstUser || `Codex ${sessionId.slice(0, 8)}`),
        group,
        workspace: cwd,
        provider: 'codex',
        sizeBytes: stat?.size || 0,
        sizeKB: Math.max(1, Math.round((stat?.size || 0) / 1024)),
        createdAt: safeIsoDate(createdAt, stat?.mtimeMs),
        updatedAt: safeIsoDate(stat?.mtimeMs),
        updatedAtMs: safeEpochMs(stat?.mtimeMs),
        filePath: fp,
      };
      if (summaryOnly) return base;
      const detail = { ...base, messages };
      if (nativeId && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) {
        detail.resumeCommand = 'codex resume ' + sessionId;
      }
      return detail;
    },
  });
}
