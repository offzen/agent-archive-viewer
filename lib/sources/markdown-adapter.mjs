/**
 * Generic Markdown Archive Directory Adapter.
 * Indexes any local folder of .md/.markdown/.mdx files (session archives, runbooks,
 * knowledge bases, Obsidian vaults) with YAML frontmatter extraction,
 * derived SQLite FTS5 indexing, and fail-closed regex/scan fallback.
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

const MAX_MD_FILE_BYTES = 4 * 1024 * 1024;
const HEAD_PROBE_BYTES = 2048;
const MAX_FRONTMATTER_PROBE_BYTES = 65536;

function preserveBareDateOrSafeIso(...candidates) {
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!s) continue;
      const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (m) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const da = Number(m[3]);
        const probe = new Date(`${s}T00:00:00.000Z`);
        if (
          Number.isFinite(probe.getTime()) &&
          probe.getUTCFullYear() === y &&
          probe.getUTCMonth() === mo - 1 &&
          probe.getUTCDate() === da
        ) {
          return s;
        }
        continue;
      }
      if (/^-?\d+(?:\.\d+)?$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n > 0 && Number.isFinite(new Date(n).getTime())) {
          return safeIsoDate(n);
        }
        continue;
      }
      if (Number.isFinite(new Date(s).getTime())) {
        return safeIsoDate(s);
      }
      continue;
    }
    if (raw instanceof Date && Number.isFinite(raw.getTime())) {
      return raw.toISOString();
    }
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && Number.isFinite(new Date(raw).getTime())) {
      return safeIsoDate(raw);
    }
  }
  return new Date().toISOString();
}

/**
 * Extracts simple YAML frontmatter key/values and remaining Markdown body.
 * @param {string} raw
 * @returns {{ meta: Record<string, string>, body: string }}
 */
export function parseFrontmatter(raw) {
  const text = String(raw || '');
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) {
    return { meta: {}, body: text };
  }
  const fmBlock = fmMatch[1];
  const body = text.slice(fmMatch[0].length);
  const meta = {};
  for (const line of fmBlock.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.+)$/);
    if (!m) continue;
    meta[m[1].toLowerCase()] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return { meta, body };
}

function extractTitle(filePath, meta, body) {
  if (meta.title) return redactText(meta.title);
  const h1 = body.match(/^#\s+(.+)$/m);
  if (h1) return redactText(h1[1].trim());
  return redactText(path.basename(filePath, path.extname(filePath)));
}

function stripTrailingRuleOutsideFence(text) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/);
  let inFence = null;
  for (const ln of lines) {
    if (!inFence) {
      const m = ln.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        inFence = { ch: m[1][0], len: m[1].length };
      }
    } else if (new RegExp(`^ {0,3}${inFence.ch}{${inFence.len},}\\s*$`).test(ln)) {
      inFence = null;
    }
  }
  if (inFence) return raw.trim();
  return raw.replace(/(?:\r?\n)?---\s*$/, '').trim();
}

function isSyntheticExportBanner(preamble, meta = {}) {
  if (!meta.exported_at && !meta.session_id) return false;
  const nonEmpty = String(preamble || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  if (!nonEmpty.length) return true;
  let idx = 0;
  if (nonEmpty[0].startsWith('# ')) idx++;
  const metaLines = nonEmpty.slice(idx);
  if (metaLines.length === 0) return false;
  return metaLines.every(l => /^>\s*(Source|Workspace|Time):/i.test(l));
}

/**
 * Splits a Markdown document into user/assistant turns while ignoring headings inside fenced code blocks.
 * @param {string} body
 * @param {Record<string, string>} [meta]
 */
export function splitTranscriptMessages(body, meta = {}) {
  const rawBody = String(body || '');
  const lineRe = /^##\s+\*{0,2}(user|assistant)\*{0,2}(?:\s*\(([^)]+)\))?\s*$/i;
  const headings = [];
  let inFence = null;
  let offset = 0;
  const rawLines = rawBody.split('\n');

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const ln = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!inFence) {
      const fenceOpen = ln.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (fenceOpen && !(fenceOpen[1][0] === '`' && fenceOpen[2].includes('`'))) {
        inFence = { ch: fenceOpen[1][0], len: fenceOpen[1].length };
      } else {
        const hm = ln.match(lineRe);
        if (hm) {
          headings.push({
            startOffset: offset,
            afterHeadingOffset: offset + rawLine.length + (i + 1 < rawLines.length ? 1 : 0),
            role: hm[1].toLowerCase(),
            createdAt: hm[2] ? hm[2].trim() : '',
          });
        }
      }
    } else if (new RegExp(`^ {0,3}${inFence.ch}{${inFence.len},}\\s*$`).test(ln)) {
      inFence = null;
    }
    offset += rawLine.length + 1;
  }

  const isExportedTranscript = Boolean(meta.exported_at || meta.session_id);
  if (headings.length < 2 && !(headings.length === 1 && isExportedTranscript)) {
    return [{ id: 'doc-0', role: 'document', createdAt: '', text: redactText(rawBody) }];
  }

  const msgs = [];
  const rawPreamble = stripTrailingRuleOutsideFence(rawBody.slice(0, headings[0].startOffset));
  if (rawPreamble && !isSyntheticExportBanner(rawPreamble, meta)) {
    msgs.push({
      id: 'preamble',
      role: 'document',
      createdAt: '',
      text: redactText(rawPreamble),
    });
  }

  let turnCount = 0;
  for (let i = 0; i < headings.length; i++) {
    const cur = headings[i];
    const end = i + 1 < headings.length ? headings[i + 1].startOffset : rawBody.length;
    const text = stripTrailingRuleOutsideFence(rawBody.slice(cur.afterHeadingOffset, end));
    if (!text) continue;
    turnCount++;
    msgs.push({
      id: `sec-${i}`,
      role: cur.role,
      createdAt: cur.createdAt,
      text: redactText(text),
    });
  }

  if (turnCount === 0) {
    return [{ id: 'doc-0', role: 'document', createdAt: '', text: redactText(rawBody) }];
  }
  return msgs;
}

/**
 * Creates a Markdown archive directory adapter.
 */
export function createMarkdownAdapter({ dirs = [], ttlMs = 10000, localIndex = null, maxFiles } = {}) {
  const MAX_FILES = Number(maxFiles) || (localIndex ? 8000 : 2000);
  const { validDirs, rootErrors } = inspectConfiguredDirs(dirs);

  return createFileBackedSource({
    id: 'markdown',
    label: 'Markdown Archives',
    scopeRoots: validDirs,
    rootErrors,
    ttlMs,
    localIndex,
    listEngine: 'fs',
    availabilityMode: 'roots',
    roleFilterWithoutIndex: false,
    workspaceRootMode: 'roots',
    workspaceRootKind: 'markdown',
    extraHealth: () => ({ dirs: validDirs.length }),
    scanCatalog() {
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
      const fileMatcher = name => /\.(md|markdown|mdx)$/i.test(name);
      const { files, overflowFiles, truncated, discoveryCapped } = walkSourceFiles(validDirs, {
        matcher: fileMatcher,
        maxFiles: MAX_FILES,
        maxDepth: 6,
        ignoreHiddenDirs: true,
        onSkip: (fp, err, extraPaths) => recordSkip(fp, err, null, extraPaths),
      });
      function buildMarkdownSummary(fullPath, rootDir, st) {
        const fd = fs.openSync(fullPath, 'r');
        let head = '';
        try {
          const firstLen = Math.min(st.size, HEAD_PROBE_BYTES);
          const buf = Buffer.alloc(firstLen);
          const firstRead = fs.readSync(fd, buf, 0, buf.length, 0);
          head = buf.toString('utf8', 0, firstRead);
          if (
            st.size > firstRead &&
            /^---\r?\n/.test(head) &&
            !/\r?\n---\r?\n/.test(head.slice(3))
          ) {
            const extLen = Math.min(st.size, MAX_FRONTMATTER_PROBE_BYTES);
            const extBuf = Buffer.alloc(extLen);
            const extRead = fs.readSync(fd, extBuf, 0, extBuf.length, 0);
            head = extBuf.toString('utf8', 0, extRead);
            // An apparent closing delimiter at the probe limit is not a complete line.
            if (st.size > extRead && head.endsWith('\n---')) head = head.slice(0, -3);
          }
        } finally {
          fs.closeSync(fd);
        }
        const { meta, body } = parseFrontmatter(head);
        const rootLabel = path.basename(rootDir) || rootDir;
        const rel = path.relative(rootDir, fullPath);
        const id = crypto.createHash('sha1').update(fullPath).digest('hex').slice(0, 16);
        const createdIso = preserveBareDateOrSafeIso(meta.created_at, meta.date, st.birthtimeMs, st.mtimeMs);
        const updatedIso = preserveBareDateOrSafeIso(meta.updated_at, st.mtimeMs);
        return {
          id,
          source: 'markdown',
          title: extractTitle(fullPath, meta, body),
          group: redactText(meta.project || rootLabel),
          workspace: path.dirname(fullPath),
          relPath: rel,
          filePath: fullPath,
          sizeBytes: st.size,
          sizeKB: Math.max(1, Math.round(st.size / 1024)),
          createdAt: createdIso,
          updatedAt: updatedIso,
          updatedAtMs: safeEpochMs(updatedIso, st.mtimeMs),
          mtimeMs: safeEpochMs(st.mtimeMs),
        };
      }
      function inspectOverflowItem({ fullPath, rootDir }) {
        const st = fs.statSync(fullPath);
        if (st.size > MAX_MD_FILE_BYTES) return null;
        return buildMarkdownSummary(fullPath, rootDir, st);
      }
      for (const { fullPath, rootDir } of files) {
        let st;
        try {
          st = fs.statSync(fullPath);
        } catch (err) {
          recordSkip(fullPath, err);
          continue;
        }
        if (st.size > MAX_MD_FILE_BYTES) {
          recordSkip(fullPath, 'exceeds 4 MiB limit', st.mtimeMs);
          continue;
        }
        try {
          items.push(buildMarkdownSummary(fullPath, rootDir, st));
        } catch (err) {
          recordSkip(fullPath, err, st.mtimeMs);
        }
      }
      return {
        items,
        overflowFiles,
        discoveryCapped,
        fileMatcher,
        maxDepth: 6,
        ignoreHiddenDirs: true,
        inspectOverflowItem,
        truncated,
        skippedCount,
        parseErrors,
        skippedPaths,
      };
    },
    parseSession(rec) {
      let raw;
      try { raw = fs.readFileSync(rec.filePath, 'utf8'); } catch { return null; }
      const { meta, body } = parseFrontmatter(raw);
      return {
        id: rec.id,
        source: 'markdown',
        group: rec.group,
        title: rec.title,
        workspace: rec.workspace,
        filePath: rec.filePath,
        provider: meta.provider || meta.model || 'markdown',
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        messages: splitTranscriptMessages(body, meta),
      };
    },
  });
}
