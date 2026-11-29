/**
 * Protocol-neutral MCP search response parser (JSON / structuredContent /
 * resource links / gitea-search bullets / git-grep / generic Markdown)
 * and 3-way Hybrid RRF comparison matrix builder.
 */

import { redactText } from '../core/redact.mjs';

function makeHit(repo, docPath, scoreInfo, snippet, extras = {}) {
  const cleanRepo = redactText(String(repo || 'mcp').trim()) || 'mcp';
  const cleanPath = redactText(String(docPath || 'result.md').trim()) || 'result.md';
  const safeUri = extras.uri ? redactText(String(extras.uri)) : '';
  const uuidSource = `${cleanPath} ${extras.id || ''} ${safeUri}`;
  const uuidMatch =
    uuidSource.match(/session-([0-9a-f]{8}-[0-9a-f-]{4,36})/i) ||
    uuidSource.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  const instMatch = cleanPath.match(/^([^/]+)\/sessions\//);
  const baseName = cleanPath.split('/').pop() || cleanPath;
  const safeTitle = extras.title
    ? redactText(String(extras.title))
    : (baseName !== cleanPath ? redactText(baseName) : baseName);
  const hit = {
    key: extras.key ? redactText(String(extras.key)) : `${cleanRepo}:${cleanPath}`,
    repo: cleanRepo,
    path: cleanPath,
    title: safeTitle,
    scoreInfo: scoreInfo != null ? String(scoreInfo) : '',
    snippet: redactText(String(snippet || '').trim()),
    sidPrefix: uuidMatch ? uuidMatch[1].toLowerCase() : null,
    normSid: uuidMatch ? uuidMatch[1].toLowerCase() : null,
    instance: instMatch ? instMatch[1] : null,
  };
  if (safeUri) hit.uri = safeUri;
  if (extras.inlineMarkdown) hit.inlineMarkdown = redactText(String(extras.inlineMarkdown));
  return hit;
}

function extractStructuredArray(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return null;
  for (const key of ['results', 'hits', 'items', 'documents', 'docs', 'matches', 'records']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return null;
}

function normalizeStructuredItems(arr) {
  const hits = [];
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i];
    if (!it || typeof it !== 'object') continue;
    const uri = it.uri || it.url || '';
    const repo = it.repo || it.repository || it.collection || it.source || 'mcp';
    const docPath = it.path || it.file_path || it.filepath || it.file || uri || it.id || `item-${i + 1}`;
    const title = it.title || it.name || String(docPath).split('/').pop() || String(docPath);
    const rawScore = it.score ?? it.similarity ?? it.bm25 ?? it.rrf_score ?? it.distance ?? '';
    const scoreInfo = typeof rawScore === 'number' ? `score=${Math.round(rawScore * 10000) / 10000}` : String(rawScore || '');
    const snippet = redactText(
      String(it.snippet ?? it.summary ?? it.excerpt ?? it.preview ?? it.text ?? it.content ?? ''),
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 320);
    const fullText = typeof (it.markdown ?? it.content ?? it.body) === 'string' ? (it.markdown ?? it.content ?? it.body) : '';
    hits.push(
      makeHit(repo, docPath, scoreInfo, snippet, {
        id: it.id,
        uri,
        title,
        inlineMarkdown: fullText.length > 0 ? fullText : undefined,
      }),
    );
  }
  return hits.map((h, idx) => ({ ...h, rank: idx + 1 }));
}

const EMPTY_RESPONSE_RE = /^(?:no\s+(?:matching\s+)?(?:results?|documents?|hits?|files?)\b|0\s+(?:results?|hits?)\b|nothing\s+found\b|未找到|无匹配|没有找到)/i;
const ISO_TS_SPAN_RE = /\d{4}-\d{2}-\d{2}[T_ ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:\d{2})?/g;

/**
 * Linear-time O(L) scanner for a leading JSON-encoded string token (`"..."`).
 */
function consumeLeadingJsonString(input) {
  const s = String(input ?? '');
  if (!s.startsWith('"')) return null;
  let escaped = false;
  for (let i = 1; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      const rawToken = s.slice(0, i + 1);
      try {
        const parsed = JSON.parse(rawToken);
        if (typeof parsed === 'string') {
          return { value: parsed, tail: s.slice(i + 1) };
        }
      } catch {
        return null;
      }
      return null;
    }
  }
  return null;
}

/**
 * Reverses `gitea-search-mcp` v2.0.4+ `formatDisplayPath()` JSON string encoding
 * when a repository path starts with `"` or contains control characters.
 * @param {string} raw
 * @returns {string}
 */
export function unquoteDisplayPath(raw) {
  const s = String(raw ?? '');
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const consumed = consumeLeadingJsonString(s);
    if (consumed && consumed.tail === '') return consumed.value;
  }
  return s;
}

function parseBulletLine(ln) {
  const prefix = ln.match(/^[•●*]\s+\[([^\]]+)\]\s+(.*)$/);
  if (!prefix) return null;
  const repo = prefix[1].replace(/@.*$/, '');
  const rest = prefix[2].trimEnd();
  if (!rest) return null;

  if (rest.startsWith('"')) {
    const q = consumeLeadingJsonString(rest);
    if (q && (q.tail === '' || /^\s/.test(q.tail))) {
      const tailTrim = q.tail.trim();
      const meta = tailTrim.startsWith('(') && tailTrim.endsWith(')') ? tailTrim.slice(1, -1) : '';
      return { repo, docPath: q.value, meta };
    }
  }

  if (rest.endsWith(')')) {
    let totalOpen = 0;
    let totalClose = 0;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '(') totalOpen += 1;
      else if (rest[i] === ')') totalClose += 1;
    }
    let suffixOpen = 0;
    let suffixClose = 0;
    for (let i = rest.length - 1; i >= 1; i--) {
      if (rest[i] === ')') suffixClose += 1;
      else if (rest[i] === '(') {
        suffixOpen += 1;
        if (suffixOpen === suffixClose && (rest[i - 1] === ' ' || rest[i - 1] === '\t')) {
          const prefixOpen = totalOpen - suffixOpen;
          const prefixClose = totalClose - suffixClose;
          if (prefixOpen === prefixClose) {
            const docPath = rest.slice(0, i - 1).trimEnd();
            if (docPath) {
              return { repo, docPath, meta: rest.slice(i + 1, -1) };
            }
          }
        }
      }
    }
    const lastSep = Math.max(rest.lastIndexOf(' ('), rest.lastIndexOf('\t('));
    if (lastSep > 0) {
      const docPath = rest.slice(0, lastSep).trimEnd();
      if (docPath) {
        return { repo, docPath, meta: rest.slice(lastSep + 2, -1) };
      }
    }
  }

  return { repo, docPath: rest, meta: '' };
}

function parseRepoRefLine(ln, { forcePathOnly = false } = {}) {
  const m = ln.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([^:\s]+):(.*)$/);
  if (!m) return null;
  const [, repo, branch, afterRef] = m;
  if (!afterRef) return null;

  if (afterRef.startsWith('"')) {
    const q = consumeLeadingJsonString(afterRef);
    if (q) {
      if (q.tail === '') {
        return { kind: 'pathOnly', repo, branch, docPath: q.value };
      }
      if (!forcePathOnly) {
        const tailMatch = q.tail.match(/^:(\d+):(.*)$/);
        if (tailMatch) {
          return { kind: 'grep', repo, branch, docPath: q.value, lineNo: tailMatch[1], text: tailMatch[2] };
        }
      }
    }
  }

  if (forcePathOnly) {
    return { kind: 'pathOnly', repo, branch, docPath: unquoteDisplayPath(afterRef) };
  }

  const isoSpans = [];
  ISO_TS_SPAN_RE.lastIndex = 0;
  let tsMatch;
  while ((tsMatch = ISO_TS_SPAN_RE.exec(afterRef)) !== null) {
    isoSpans.push([tsMatch.index, tsMatch.index + tsMatch[0].length]);
  }

  // Note: Unquoted git-grep text output (`repo@ref:path:lineNo:text`) is inherently ambiguous if an
  // unquoted filename itself contains `:digits:` (producers should emit structuredContent or JSON-quoted paths).
  // Advance a single monotonic cursor across ISO-timestamp spans so separator scanning remains strictly O(L).
  const lineSepRe = /:([1-9]\d*):/g;
  let spanIdx = 0;
  let sepMatch;
  while ((sepMatch = lineSepRe.exec(afterRef)) !== null) {
    const idx = sepMatch.index;
    if (idx === 0) continue;
    while (spanIdx < isoSpans.length && isoSpans[spanIdx][1] <= idx) {
      spanIdx += 1;
    }
    const insideIso = spanIdx < isoSpans.length && idx >= isoSpans[spanIdx][0] && idx < isoSpans[spanIdx][1];
    if (insideIso) continue;
    return {
      kind: 'grep',
      repo,
      branch,
      docPath: afterRef.slice(0, idx),
      lineNo: sepMatch[1],
      text: afterRef.slice(idx + sepMatch[0].length),
    };
  }

  if (afterRef.trim() === afterRef) {
    return { kind: 'pathOnly', repo, branch, docPath: afterRef };
  }
  return null;
}

export function parseSearchText(rawText, { allowMarkdownFallback = false, pathOnly = false } = {}) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return [];

  // 1. JSON array or JSON object with results/hits/items[]
  if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = extractStructuredArray(parsed);
      if (arr) return normalizeStructuredItems(arr);
    } catch {}
  }

  const hits = [];
  const grepByDoc = new Map();
  const lines = String(rawText || '').split('\n');
  let cur = null;

  // 2. gitea-search-mcp bullet format & git-grep format (including v2.0.4 JSON-quoted and unquoted colon/space paths)
  for (const ln of lines) {
    const bullet = parseBulletLine(ln);
    if (bullet) {
      if (cur) hits.push(cur);
      cur = makeHit(bullet.repo, bullet.docPath, bullet.meta, '');
      continue;
    }

    if (cur) {
      if (/^\s+(摘要|片段|标题|snippet|summary|title):/i.test(ln)) {
        const piece = redactText(ln.replace(/^\s+(摘要|片段|标题|snippet|summary|title):\s*/i, '').trim());
        cur.snippet += (cur.snippet ? ' … ' : '') + piece;
        continue;
      }
      if (cur.snippet === '' && ln.startsWith('  ') && !/^(?:提示：|Tip:|Note:)/i.test(ln.trim())) {
        cur.snippet = redactText(ln.trim());
        continue;
      }
    }

    const codeHit = parseRepoRefLine(ln, { forcePathOnly: pathOnly });
    if (codeHit && codeHit.kind === 'grep') {
      const { repo, branch, docPath, lineNo, text } = codeHit;
      const key = `${repo}:${docPath}`;
      if (!grepByDoc.has(key)) {
        const hit = makeHit(repo, docPath, `@${branch}:${lineNo}`, text.trim());
        grepByDoc.set(key, hit);
        hits.push(hit);
      } else {
        const existing = grepByDoc.get(key);
        if (existing.snippet.length < 260) {
          existing.snippet += ` … [L${lineNo}] ${redactText(text.trim())}`;
        }
      }
      continue;
    }

    if (codeHit && codeHit.kind === 'pathOnly') {
      const { repo, branch, docPath } = codeHit;
      const key = `${repo}:${docPath}`;
      if (!grepByDoc.has(key)) {
        const hit = makeHit(repo, docPath, `@${branch}`, '');
        grepByDoc.set(key, hit);
        hits.push(hit);
      }
    }
  }
  if (cur) hits.push(cur);
  if (hits.length > 0) {
    return hits.map((h, idx) => ({ ...h, rank: idx + 1 }));
  }

  // 3. Generic Markdown numbered / bulleted link items: `1. [Title](path/or/uri) - snippet`
  const mdLinkHits = [];
  for (const ln of lines) {
    const m = ln.match(/^\s*(?:\d+\.|[-*])\s+\*{0,2}\[([^\]]+)\]\(([^)]+)\)\*{0,2}(?:\s*[-—:]\s*(.*))?$/);
    if (m) {
      const [, title, target, snip] = m;
      mdLinkHits.push(makeHit('mcp', target, '', snip || '', { title, uri: target }));
    }
  }
  if (mdLinkHits.length > 0) {
    return mdLinkHits.map((h, idx) => ({ ...h, rank: idx + 1 }));
  }

  // 4. Fallback for arbitrary third-party MCP text responses so UI never shows blank 0 hits
  if (allowMarkdownFallback && !EMPTY_RESPONSE_RE.test(trimmed)) {
    const safeTrimmed = redactText(trimmed);
    const firstLine = safeTrimmed.split(/\r?\n/)[0].replace(/^#+\s*/, '').trim().slice(0, 96) || 'MCP Search Result';
    const preview = safeTrimmed.replace(/\s+/g, ' ').slice(0, 260);
    return [
      {
        ...makeHit('mcp', 'mcp-response.md', '', preview, {
          title: firstLine,
          inlineMarkdown: safeTrimmed,
        }),
        rank: 1,
      },
    ];
  }

  return [];
}

export function extractMcpToolError(result) {
  if (!result || typeof result !== 'object') return null;
  const sc = result.structuredContent;
  const flagged =
    result.isError === true ||
    result.is_error === true ||
    sc?.isError === true ||
    (sc && typeof sc === 'object' && sc.ok === false && typeof sc.error === 'string');
  if (!flagged) return null;

  const contentBlocks = Array.isArray(result.content) ? result.content : [];
  const textParts = contentBlocks
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text.trim())
    .filter(Boolean);
  if (textParts.length > 0) return textParts.join('\n');
  if (typeof sc?.error === 'string' && sc.error.trim()) return sc.error.trim();
  if (typeof sc?.message === 'string' && sc.message.trim()) return sc.message.trim();
  if (typeof result.error === 'string' && result.error.trim()) return result.error.trim();
  return 'MCP tool execution failed (isError=true)';
}

export function parseMcpToolResult(result, { allowMarkdownFallback = true, pathOnly = false } = {}) {
  if (!result || typeof result !== 'object') return { isError: false, rawText: '', hits: [] };

  const toolErr = extractMcpToolError(result);
  if (toolErr !== null) {
    const safeErr = redactText(toolErr);
    return {
      isError: true,
      error: safeErr,
      rawText: safeErr,
      hits: [],
    };
  }

  // 1. MCP 2025 structuredContent
  const structArr = extractStructuredArray(result.structuredContent);
  const contentBlocks = Array.isArray(result.content) ? result.content : [];
  const textParts = contentBlocks
    .filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text);
  const rawText = redactText(textParts.join('\n').trim());

  if (structArr && structArr.length > 0) {
    return {
      isError: false,
      rawText: rawText || redactText(JSON.stringify(result.structuredContent, null, 2)),
      hits: normalizeStructuredItems(structArr),
    };
  }

  // 2. MCP resource / resource_link content blocks
  const resourceBlocks = contentBlocks.filter(b => b && (b.type === 'resource' || b.type === 'resource_link'));
  if (resourceBlocks.length > 0) {
    const hits = resourceBlocks.map((b, idx) => {
      const res = b.resource || b;
      const uri = res.uri || `resource-${idx + 1}`;
      const title = res.title || res.name || uri.split('/').pop() || uri;
      const body = typeof res.text === 'string' ? redactText(res.text) : '';
      return {
        ...makeHit('mcp', uri, res.mimeType || '', body.replace(/\s+/g, ' ').slice(0, 260), {
          uri,
          title,
          inlineMarkdown: body || undefined,
        }),
        rank: idx + 1,
      };
    });
    return { isError: false, rawText: rawText || redactText(JSON.stringify(resourceBlocks, null, 2)), hits };
  }

  // 3. Text parsing (JSON string, gitea-search bullets, git-grep, Markdown links, or Markdown fallback)
  return {
    isError: false,
    rawText,
    hits: parseSearchText(rawText, { allowMarkdownFallback, pathOnly }),
  };
}

export function buildComparisonMatrix(streams) {
  const byKey = new Map();

  for (const [mode, list] of Object.entries(streams || {})) {
    (list || []).forEach((hit, idx) => {
      const key = hit.normSid ? `sid:${hit.normSid}` : hit.key || `${hit.repo}:${hit.path}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          repo: hit.repo,
          path: hit.path,
          uri: hit.uri || null,
          inlineMarkdown: hit.inlineMarkdown || null,
          title: hit.title || hit.path,
          normSid: hit.normSid || null,
          tier: hit.tier || null,
          instance: hit.instance || null,
          snippet: hit.snippet || '',
          ranks: { hybrid: null, semantic: null, docs: null },
          scores: { hybrid: null, semantic: null, docs: null },
        });
      }
      const entry = byKey.get(key);
      entry.ranks[mode] = idx + 1;
      entry.scores[mode] = hit.scoreInfo || '';
      if (!entry.snippet && hit.snippet) entry.snippet = hit.snippet;
      if (!entry.inlineMarkdown && hit.inlineMarkdown) entry.inlineMarkdown = hit.inlineMarkdown;
    });
  }

  const rows = [...byKey.values()].map(row => {
    const { hybrid, semantic, docs } = row.ranks;
    let diagnosis = 'single';
    if (docs && semantic) diagnosis = 'both_overlap';
    else if (hybrid && semantic && !docs) diagnosis = 'semantic_rescue';
    else if (hybrid && docs && !semantic) diagnosis = 'lexical_rescue';
    else if (semantic && !docs) diagnosis = 'semantic_only';
    else if (docs && !semantic) diagnosis = 'lexical_only';
    const sortKey = (hybrid ?? 999) * 1000 + Math.min(semantic ?? 999, docs ?? 999);
    return { ...row, diagnosis, _sortKey: sortKey };
  });

  rows.sort((a, b) => a._sortKey - b._sortKey);
  return rows.map(({ _sortKey, ...rest }) => rest);
}
