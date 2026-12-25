/**
 * Unified secret redaction engine for session transcripts, titles, workspace files,
 * local FTS5 cache entries, MCP responses, and Markdown exports.
 * Handles env/INI (`KEY=val`), CLI (`--api-key=val`, `--token val`), JSON/YAML (`"authToken": "val"`, `- token: val`,
 * multi-line YAML `|` / `>` block scalars), and nested escaped JSON (`\"api_key\": \"val\"` with inner `\\\"`)
 * in deterministic O(n) linear time, while preserving 40-char Git SHAs, valid JSON syntax, code expressions, and numeric counters.
 */

const ALREADY_REDACTED_RE = /^\[[A-Z0-9_:-]*REDACTED\]$/i;
const ALREADY_SCHEME_REDACTED_RE = /^(?:Bearer|token|Basic|ApiKey|Key|Digest)[ \t]+\[[A-Z0-9_:-]*REDACTED\]$/i;
const NUMERIC_OR_LITERAL_RE = /^(?:\d+(?:\.\d+)?|true|false|null)$/i;
const SAFE_PLACEHOLDER_RE = /^(?:\$\{?[\w.-]+\}?|\{\{[^}]+\}\}|<[^>]+>|your[_-]|changeme|placeholder|example|dummy|none|null|true|false|x{6,}|\*{4,}|\.{3,})$/i;

const PEM_BEGIN_GLOBAL_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_GLOBAL_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_CONT_HEADER_RE = /^(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset)[ \t]*:/i;
const PEM_CONT_BASE64_RE = /^(?:[A-Za-z0-9+/]{16,}={0,2}|=[A-Za-z0-9+/]{4})$/;

const KEYWORD_CORE = '(?:(?:api|prod|secret|private|access|client|auth|master|signing|encryption)[_-]?key|passphrase|passwd|password|(?:token|secret)(?!ize|izing|izer))';

const ESCAPED_JSON_PREFIX_RE = new RegExp(
  `(\\\\{1,8})(['"])([A-Za-z0-9_.-]{0,96}?(?:${KEYWORD_CORE}|(?:Proxy-)?Authorization)[A-Za-z0-9_.-]{0,96})\\1\\2[ \\t]*:[ \\t]*`,
  'gi',
);
const INLINE_SCHEME_RE = /(?:Bearer|token|Basic|ApiKey|Key|Digest)(?=[ \t])/iy;

const YAML_BLOCK_HEADER_RE = new RegExp(
  `^([ \\t]*)(-[ \\t]+)?(['"]?(?:[A-Za-z0-9_.-]{0,96}?(?:${KEYWORD_CORE}|(?:Proxy-)?Authorization))[A-Za-z0-9_.-]{0,96}['"]?[ \\t]*:[ \\t]*)([|>](?:[-+][1-9]?|[1-9][-+]?)?)[ \\t]*(?:#.*)?$`,
  'i',
);
const YAML_MAPPING_OR_SEQ_LINE_RE = /^(?:-[ \t]+|['"]?[A-Za-z0-9_.-]+['"]?[ \t]*:(?:[ \t]|$)|[{[#])/;

function isSafeYamlBlockScalar(combinedTrimmed) {
  if (!combinedTrimmed || combinedTrimmed.length < 6) return true;
  if (ALREADY_REDACTED_RE.test(combinedTrimmed) || ALREADY_SCHEME_REDACTED_RE.test(combinedTrimmed)) return true;
  if (NUMERIC_OR_LITERAL_RE.test(combinedTrimmed) || SAFE_PLACEHOLDER_RE.test(combinedTrimmed)) return true;
  if (/^(?:\.\.?\/|~\/|\/[a-z0-9_.-]+\/[a-z0-9_./-]+|[A-Za-z]:\\)/i.test(combinedTrimmed) && !/[+=\s]/.test(combinedTrimmed)) {
    return true;
  }
  return false;
}

/**
 * Redacts YAML literal/folded block scalar secrets (`api_key: |\n  ...`, `- secret_token: >2\n    ...`)
 * in single-pass line order while preserving child YAML keys and structure.
 */
function redactYamlBlockSecrets(str, track) {
  if (!str.includes('\n') || (!str.includes('|') && !str.includes('>'))) return str;
  const rawLines = str.split('\n');
  const n = rawLines.length;
  const crs = new Array(n);
  const lines = new Array(n);
  for (let k = 0; k < n; k += 1) {
    const ln = rawLines[k];
    if (ln.endsWith('\r')) {
      crs[k] = '\r';
      lines[k] = ln.slice(0, -1);
    } else {
      crs[k] = '';
      lines[k] = ln;
    }
  }
  let changed = false;
  let i = 0;
  while (i < n) {
    const hm = YAML_BLOCK_HEADER_RE.exec(lines[i]);
    if (!hm) {
      i += 1;
      continue;
    }
    const seqBaseInd = hm[1].length;
    const keyInd = seqBaseInd + (hm[2] ? hm[2].length : 0);
    const blockInd = hm[4];
    const digM = /[1-9]/.exec(blockInd);
    let scalarInd = digM ? keyInd + Number(digM[0]) : -1;
    const blockRows = [];
    let j = i + 1;
    while (j < n) {
      const lj = lines[j];
      const tj = lj.trim();
      if (!tj) {
        j += 1;
        continue;
      }
      const indStr = (lj.match(/^[ \t]*/) || [''])[0];
      const indLen = indStr.length;
      if (indLen <= seqBaseInd) break;
      if (scalarInd === -1) {
        if (indLen < keyInd || (indLen === keyInd && YAML_MAPPING_OR_SEQ_LINE_RE.test(tj))) break;
        scalarInd = indLen;
      } else if (indLen < scalarInd) {
        break;
      }
      blockRows.push([j, indStr, tj]);
      j += 1;
    }
    if (blockRows.length > 0) {
      const combinedScalar = blockRows.map(([, , tj]) => tj).join(' ').trim();
      if (!isSafeYamlBlockScalar(combinedScalar)) {
        for (const [rowIdx, indStr, tj] of blockRows) {
          if (!ALREADY_REDACTED_RE.test(tj) && !ALREADY_SCHEME_REDACTED_RE.test(tj)) {
            lines[rowIdx] = `${indStr}[REDACTED]`;
            changed = true;
          }
        }
      }
    }
    i = j;
  }
  if (!changed) return str;
  let offset = 0;
  for (let k = 0; k < n; k += 1) {
    const original = rawLines[k];
    const replacement = lines[k] + crs[k];
    if (original !== replacement) track?.(offset, original, replacement);
    offset += original.length + 1;
    rawLines[k] = replacement;
  }
  return rawLines.join('\n');
}

/**
 * Redacts paired `-----BEGIN ... PRIVATE KEY----- ... -----END ... PRIVATE KEY-----` blocks
 * AND truncated/unclosed `BEGIN ... PRIVATE KEY` blocks followed by base64 key lines
 * in strict O(n) single-pass pointer order.
 */
function redactPemPrivateKeys(str, track) {
  if (!str.includes('PRIVATE KEY')) return str;
  PEM_BEGIN_GLOBAL_RE.lastIndex = 0;
  PEM_END_GLOBAL_RE.lastIndex = 0;
  const begins = [];
  const ends = [];
  let m;
  while ((m = PEM_BEGIN_GLOBAL_RE.exec(str)) !== null) {
    begins.push([m.index, m.index + m[0].length]);
  }
  if (begins.length === 0) return str;
  while ((m = PEM_END_GLOBAL_RE.exec(str)) !== null) {
    ends.push([m.index, m.index + m[0].length]);
  }

  const parts = [];
  let pos = 0;
  let endPtr = 0;
  let count = 0;
  let deadLineEnd = -1;
  for (const [bStart, bEnd] of begins) {
    if (bStart < pos) continue;
    while (endPtr < ends.length && ends[endPtr][0] < bEnd) endPtr += 1;
    if (endPtr < ends.length) {
      const eEnd = ends[endPtr][1];
      track?.(bStart, str.slice(bStart, eEnd), '[PRIVATE_KEY_REDACTED]');
      parts.push(str.slice(pos, bStart), '[PRIVATE_KEY_REDACTED]');
      pos = eEnd;
      endPtr += 1;
      count += 1;
      continue;
    }
    if (bEnd <= deadLineEnd) continue;
    // Unclosed BEGIN: consume contiguous PEM headers / base64 body lines in O(n)
    const firstNl = str.indexOf('\n', bEnd);
    let cursor = firstNl === -1 ? str.length : firstNl + 1;
    let uEnd = bEnd;
    let bodyLines = 0;
    while (cursor < str.length) {
      const nextNl = str.indexOf('\n', cursor);
      const lineEnd = nextNl === -1 ? str.length : nextNl + 1;
      const trimmed = str.slice(cursor, lineEnd).trim();
      if (!trimmed) {
        if (bodyLines === 0) break;
        cursor = lineEnd;
        continue;
      }
      if (!PEM_CONT_HEADER_RE.test(trimmed) && !PEM_CONT_BASE64_RE.test(trimmed)) break;
      bodyLines += 1;
      uEnd = nextNl === -1 ? str.length : nextNl;
      cursor = lineEnd;
    }
    if (bodyLines > 0) {
      track?.(bStart, str.slice(bStart, uEnd), '[PRIVATE_KEY_REDACTED]');
      parts.push(str.slice(pos, bStart), '[PRIVATE_KEY_REDACTED]');
      pos = uEnd;
      count += 1;
    } else {
      deadLineEnd = firstNl === -1 ? str.length : firstNl;
    }
  }
  if (count === 0) return str;
  parts.push(str.slice(pos));
  return parts.join('');
}

// Disjoint O(n) bare-value atom: pairs `\\` atomically and stops before `\n`/`\r`/`\t`/`\"`/`\'` escapes
// so `{"note":"password=demo-value\\" next"}` and `{"note":"password=val\\\\"}` both stay valid JSON
// while ordinary bare secrets containing literal backslashes (`password=ab\cd123456`) still redact in full.
const BARE_SECRET_CHAR = `(?:\\\\\\\\|\\\\(?![nrt"'\\\\\\r\\n])|[^\\s'"\\\\,;}\\][()])`;
const BARE_AUTH_CHAR = `(?:\\\\\\\\|\\\\(?![nrt"'\\\\\\r\\n])|[^\\s'"\\\\,;}\\]])`;

// Horizontal `[ \t]*` around `[=:]` prevents crossing newlines in nested YAML (`api_tokens:\n  prod_key: val`).
// Negative lookbehind `(?<![A-Za-z0-9_.-])` + bounded key length prevents O(n^2) backtracking on snake/kebab identifiers.
const KV_KEYWORD_FAST_RE = /key|pass|token|secret/i;
const AUTH_FAST_RE = /authorization/i;
const ADMIN_TOKEN_FAST_RE = /admin-token/i;

const KV_SECRET_PREFIX_RE = new RegExp(
  `(?:(['"])([A-Za-z0-9_.-]{0,96}?${KEYWORD_CORE}[A-Za-z0-9_.-]{0,96})\\1|(?<![A-Za-z0-9_.-])([._-]*)([A-Za-z0-9][A-Za-z0-9_.-]{0,96}?${KEYWORD_CORE}[A-Za-z0-9_.-]{0,96}|${KEYWORD_CORE}[A-Za-z0-9_.-]{0,96}))[ \\t]*([=:])`,
  'gi',
);

// Space-separated CLI flags (`--password secret123`, `--api-key tok_123456`, including path basenames `/--password secret`)
const CLI_FLAG_PREFIX_RE = /(?<=^|[\s"'[,/;])(--(?:[A-Za-z0-9]+-)*(?:api-key|auth-token|access-token|refresh-token|client-secret|secret-key|password|passwd|token|secret))(?=[ \t])/gi;
const AUTH_PREFIX_RE = /(['"]?(?:Proxy-)?Authorization['"]?)[ \t]*([:=])[ \t]*/gi;
const MASK = '[REDACTED]';
const MASK_RE = /\[[A-Z0-9_:-]*REDACTED\]/iy;
const MASK_HINT_RE = /REDACTED\]/i;
const MASK_GLOBAL_RE = /\[[A-Z0-9_:-]*REDACTED\]/gi;
const NUMBER_RE = /\d+(?:\.\d+)?/y;
const KV_RUN = new RegExp(BARE_SECRET_CHAR + '+', 'iy');
const AUTH_RUN = new RegExp(BARE_AUTH_CHAR + '+', 'iy');
const KV_SIX = new RegExp(BARE_SECRET_CHAR + '{6}', 'iy');
const CLI_SIX = new RegExp(BARE_AUTH_CHAR + '{6}', 'iy');

const HS_RUN_RE = /[ \t]+/y;
const CLOSE_STOP_DQ_RE = /[\\\n\r"\u2028\u2029]/g;
const CLOSE_STOP_SQ_RE = /[\\\n\r'\u2028\u2029]/g;

function at(rx, s, pos) {
  rx.lastIndex = pos;
  return rx.test(s) ? rx.lastIndex : -1;
}

function spaceEnd(s, i) {
  const c = s.charCodeAt(i);
  if (c !== 32 && c !== 9) return i;
  HS_RUN_RE.lastIndex = i;
  return HS_RUN_RE.test(s) ? HS_RUN_RE.lastIndex : i;
}

function masked(s, i, end) {
  return s[i] === '[' && at(MASK_RE, s, i) === end;
}

// Only the first six decoded units matter. Never decode an entire suffix.
function longEnough(s, i, end) {
  for (let count = 0; count < 6; count++) {
    if (i >= end) return false;
    i += s[i] === '\\' ? 2 : 1;
  }
  return true;
}

// One index per ordered prefix stream. Query positions follow separators or
// horizontal whitespace, never the second half of a backslash pair. A suffix
// of a bare run therefore shares its end. A failed scheme operand may fall
// back to the (bounded) scheme word, which ends before that operand.
function boundaries(s, run) {
  let left = -1;
  let right = -1;
  let wsLeft = -1;
  let wsRight = -1;
  const slots = new Array(18);

  function space(i) {
    if (wsLeft <= i && i < wsRight) return wsRight;
    const end = spaceEnd(s, i);
    if (end > i && i >= wsRight) {
      wsLeft = i;
      wsRight = end;
    }
    return end;
  }

  function scheme(i) {
    const end = at(INLINE_SCHEME_RE, s, i);
    return end < 0 ? i : space(end);
  }

  function bare(i) {
    if (left <= i && i < right) return right;
    const end = at(run, s, i);
    if (i >= right) {
      left = i;
      right = end;
    }
    return end;
  }

  // Cache the first decisive event, including failures, for each (k, q).
  // Escaped JSON historically accepts both high residues. Its alternate
  // plain quote also permits an escaped Unicode line separator.
  function close(i, q, k = 0, json = false) {
    const id = 2 * k + Number(q === "'");
    const old = slots[id];
    if (old && i >= old.start && i <= old.stop) return old.end;
    const stopRe = q === "'" ? CLOSE_STOP_SQ_RE : CLOSE_STOP_DQ_RE;
    let p = i;
    let end = -1;
    while (p < s.length) {
      stopRe.lastIndex = p;
      const m = stopRe.exec(s);
      if (!m) {
        p = s.length;
        break;
      }
      p = m.index;
      let c = s[p];
      let n = 0;
      if (c === '\\') {
        const first = p;
        while (s.charCodeAt(p) === 92) p++;
        n = p - first;
        c = s[p];
        if (!c || c === '\n' || c === '\r') break;
      } else if (c === '\n' || c === '\r') {
        break;
      }
      if (!json && (n & 1) && (c === '\u2028' || c === '\u2029')) break;
      if (c === q) {
        const rem = n % (2 * k + 2);
        if (rem === k) {
          end = p - k;
          break;
        }
        if (rem < 2 * k) break;
      }
      p++;
    }
    slots[id] = { start: i, stop: p, end };
    return end;
  }
  return { bare, close, space, scheme };
}

// No prefix consumes a value. Even overlapping prefixes (e.g. the quoted
// and plain spellings of Authorization) advance by one possible start.
function prefixes(s, rx, visit) {
  rx.lastIndex = 0;
  let m;
  while ((m = rx.exec(s))) {
    const after = rx.lastIndex;
    rx.lastIndex = m.index + 1;
    visit(m, after);
  }
}

function collectMaskSpans(s) {
  if (!s.includes('[') || !s.includes(']') || !MASK_HINT_RE.test(s)) return null;
  const spans = [];
  MASK_GLOBAL_RE.lastIndex = 0;
  let m;
  while ((m = MASK_GLOBAL_RE.exec(s)) !== null) {
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans.length ? spans : null;
}

function makeMaskCursor(spans) {
  if (!spans) return () => false;
  let ptr = 0;
  return pos => {
    while (ptr < spans.length && spans[ptr][1] <= pos) ptr++;
    return ptr < spans.length && pos >= spans[ptr][0];
  };
}

// [from,to) is required payload. [start,to) may also normalize syntax.
// emit is lazy so discarded candidates never copy their formatting.
function collectInline(s) {
  const streams = Array.from({ length: 7 }, () => []);
  const maskSpans = collectMaskSpans(s);
  function add(priority, key, keyEnd, from, to, start, quote, emit) {
    streams[priority].push({ key, keyEnd, from, to, start, quote, emit });
  }

  if (s.includes('\\') && s.includes(':')) {
    const index = boundaries(s);
    prefixes(s, ESCAPED_JSON_PREFIX_RE, (m, pos) => {
      if (s[m.index - 1] === '\\') return;
      const delimiter = m[1] + m[2];
      const alt = m[2] === '"' ? "'" : '"';
      const open = index.scheme(pos);
      const q = s[open] === alt ? alt : delimiter;
      if (!s.startsWith(q, open)) return;
      const inner = open + q.length;
      const to = index.close(inner, q.at(-1), q.length - 1, true);
      if (to <= inner || masked(s, inner, to)) return;
      const part = index.scheme(inner);
      if (masked(s, part, to)) return;
      const outer = open !== pos;
      const from = outer ? inner : part;
      if (!longEnough(s, from, to)) return;
      const keyEnd = m.index + 2 * delimiter.length + m[3].length;
      add(0, m.index, keyEnd, from, to, keyEnd, q, () =>
        ': ' + q + (outer ? s.slice(pos, open) : s.slice(inner, from)) + MASK);
    });
  }

  if (KV_KEYWORD_FAST_RE.test(s) && (s.includes('=') || s.includes(':'))) {
    const index = boundaries(s, KV_RUN);
    function value(i) {
      const q = s[i];
      if (q === '"' || q === "'") {
        const to = index.close(i + 1, q);
        return to > i + 1 ? { from: i + 1, to, q } : null;
      }
      if (q === '[' && at(MASK_RE, s, i) > i) return { skip: true };
      if (at(KV_SIX, s, i) < 0) return null;
      return { from: i, to: index.bare(i), q: '' };
    }

    const inMask = makeMaskCursor(maskSpans);
    prefixes(s, KV_SECRET_PREFIX_RE, (m, after) => {
      if (inMask(m.index)) return;
      const [, keyQuote, name, lead, bare, sep] = m;
      const pos = index.space(after);
      let open = index.scheme(pos);
      let v = value(open);
      if (!v && open !== pos) {
        open = pos;
        v = value(pos);
      }
      if (!v || v.skip) return;
      const { from, to, q } = v;
      if (q) {
        if (!longEnough(s, from, to) || masked(s, from, to) ||
            masked(s, index.scheme(from), to)) return;
      } else if (s[to] === '(' || s[to] === '[' || at(NUMBER_RE, s, from) === to) {
        return;
      }
      const keyEnd = m.index + (keyQuote ? name.length + 2 : lead.length + bare.length);
      add(1, m.index, keyEnd, from, to, keyEnd, q, () => {
        const head = s.slice(pos, open) + MASK;
        if (q) return sep + ' ' + q + head;
        if (keyQuote) return sep + ' ' + keyQuote + head + keyQuote;
        return sep + (sep === ':' && pos > keyEnd + 1 ? ' ' : '') + head;
      });
    });
  }

  if (s.includes('--')) {
    const index = boundaries(s, AUTH_RUN);
    prefixes(s, CLI_FLAG_PREFIX_RE, (m, keyEnd) => {
      const from = index.space(keyEnd);
      if (s[from] === '-' || at(CLI_SIX, s, from) < 0 ||
          (s[from] === '[' && at(MASK_RE, s, from) > from)) return;
      add(2, m.index, keyEnd, from, index.bare(from), from, '', null);
    });
  }

  if (AUTH_FAST_RE.test(s)) {
    const index = boundaries(s, AUTH_RUN);
    const inMask = makeMaskCursor(maskSpans);
    prefixes(s, AUTH_PREFIX_RE, (m, pos) => {
      if (inMask(m.index)) return;
      const keyEnd = m.index + m[1].length;
      const q = s[pos];
      if (q !== '"' && q !== "'") {
        const from = index.scheme(pos);
        if (from === pos || (s[from] === '[' && at(MASK_RE, s, from) > from)) return;
        const to = index.bare(from);
        if (to > from) add(5, m.index, keyEnd, from, to, from, '', null);
        return;
      }
      const inner = pos + 1;
      const from = index.scheme(inner);
      const to = index.close(inner, q);
      if (to <= inner || masked(s, inner, to) || masked(s, from, to)) return;
      // A recognized scheme owns the field. The direct interpretation
      // is a fallback, not an extra obligation to mask the scheme itself.
      if (from > inner && from < to && !/\s/.test(s[from])) {
        add(q === '"' ? 3 : 4, m.index, keyEnd, from, to, from, q, null);
      } else if (m[2] === ':' && /^['"].*['"]$/.test(m[1]) &&
                 !/\s/.test(s[inner]) && longEnough(s, inner, to)) {
        add(6, m.index, keyEnd, inner, to, inner, q, null);
      }
    });
  }
  return streams;
}

// Each priority emits at most one candidate per key position, in order.
// A strict comparison leaves equal keys with the lower stream number first.
// Normally edit starts are also ordered. If a delimiter falls inside an
// earlier prefix, stable UTF-16 buckets restore edit order in linear time.
function orderedInline(streams, length) {
  const heads = new Uint32Array(7);
  const items = [];
  let ordered = true;
  for (;;) {
    let pick = -1;
    let best;
    for (let j = 0; j < streams.length; j++) {
      const current = streams[j][heads[j]];
      if (current && (!best || current.key < best.key)) {
        best = current;
        pick = j;
      }
    }
    if (!best) break;
    heads[pick]++;
    if (items.length && items.at(-1).start > best.start) ordered = false;
    items.push(best);
  }
  if (ordered) return items;
  const buckets = new Array(length);
  for (const item of items) (buckets[item.start] ??= []).push(item);
  items.length = 0;
  for (const bucket of buckets) if (bucket) {
    for (const item of bucket) items.push(item);
  }
  return items;
}

// Starts are ordered. Thus a contained requirement is covered by the last
// edit, even when its key began inside an earlier field. Only extend ends.
// Keep separate quoted tokens and exact key/value chains as distinct edits.
function inlinePlan(s, items) {
  const edits = [];
  for (const item of items) {
    const { key, keyEnd, from, to, start, quote, emit } = item;
    const prev = edits.at(-1);
    let begin = start;
    let restore = '';
    if (prev) {
      if (to <= prev.end) continue;
      const sep = keyEnd + 1 === prev.end && (s[keyEnd] === ':' || s[keyEnd] === '=');
      const exact = key === prev.from && (keyEnd === prev.end || sep);
      const continuation = !prev.quote && !quote && key < prev.end && !exact;
      if (from < prev.end || continuation || (prev.quote && start < prev.end)) {
        prev.end = to;
        prev.quote = quote;
        continue;
      }
      begin = Math.max(start, prev.end);
      if (sep && !emit) {
        // The delimiter was part of the outer bare token. Recreate it as
        // syntax without withdrawing coverage of the original character.
        begin = prev.end;
        restore = s.slice(keyEnd, from);
      }
    }
    const replacement = restore + (emit ? emit() : MASK);
    edits.push({ start: begin, end: to, replacement, from, quote });
  }
  return edits;
}

function redactInlineSecrets(str, track) {
  if (!KV_KEYWORD_FAST_RE.test(str) && !AUTH_FAST_RE.test(str)) return str;
  const items = orderedInline(collectInline(str), str.length);
  if (!items.length) return str;
  const parts = [];
  let cursor = 0;
  for (const { start, end, replacement } of inlinePlan(str, items)) {
    const original = str.slice(start, end);
    if (original === replacement) continue;
    // Remove the common prefix before tracking. The suffix identified by
    // the public mapper then cannot overlap that prefix on shrinking edits.
    let same = 0;
    while (same < replacement.length && original[same] === replacement[same]) same++;
    track?.(start + same, original.slice(same), replacement.slice(same));
    parts.push(str.slice(cursor, start), replacement);
    cursor = end;
  }
  parts.push(str.slice(cursor));
  return parts.join('');
}

const POST_AUTH_RULES = [
  [
    /(?<![\w./-])([\w./-]{0,256})\.admin-token(?![\w-])/gi,
    (_full, prefix) => `${prefix}/[ADMIN_TOKEN]`,
    s => s.includes('.') && ADMIN_TOKEN_FAST_RE.test(s),
  ],
  [/token=(?!\[[A-Z0-9_:-]*REDACTED\])[A-Za-z0-9_+/=.-]{20,}/g, 'token=[REDACTED]', s => s.includes('token=')],
  [/-----BEGIN [A-Z0-9 ]*KEY(?: BLOCK)?-----/g, '[KEY_HEADER_REDACTED]', s => s.includes('-----BEGIN ')],
  [/-----END [A-Z0-9 ]*KEY(?: BLOCK)?-----/g, '[KEY_FOOTER_REDACTED]', s => s.includes('-----END ')],
  [/ssh-(?:rsa|ed25519|ecdsa)\s+AAAA[A-Za-z0-9+/=]+/g, 'ssh-key [REDACTED]', s => s.includes('ssh-')],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, '[GITHUB_TOKEN_REDACTED]', s => s.includes('gh')],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[GITHUB_PAT_REDACTED]', s => s.includes('github_pat_')],
  [/glpat-[A-Za-z0-9_-]{20,}/g, '[GITLAB_TOKEN_REDACTED]', s => s.includes('glpat-')],
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, '[API_KEY_REDACTED]', s => s.includes('sk-')],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[AWS_KEY_REDACTED]', s => s.includes('AKIA') || s.includes('ASIA')],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[GOOGLE_API_KEY_REDACTED]', s => s.includes('AIza')],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[SLACK_TOKEN_REDACTED]', s => s.includes('xox')],
  [/\b\d{8,11}:AA[A-Za-z0-9_-]{33}\b/g, '[TELEGRAM_TOKEN_REDACTED]', s => s.includes(':AA')],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[JWT_REDACTED]', s => s.includes('eyJ')],
  [
    /((?:https?|wss?|postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?|smtps?|ldaps?|ftp):\/\/[^/\s:@]{0,64}:)(?!\[URL_PASSWORD_REDACTED\])([^/\s@]{6,})(@)/gi,
    (_full, prefix) => `${prefix}[URL_PASSWORD_REDACTED]@`,
    s => s.includes('://') && s.includes('@'),
  ],
];

function redact(text, track, finishPass) {
  let out = String(text || '');
  for (const pass of [
    redactPemPrivateKeys,
    redactYamlBlockSecrets,
    redactInlineSecrets,
  ]) {
    out = pass(out, track);
    finishPass?.();
  }
  for (const [rx, repl, guard] of POST_AUTH_RULES) {
    if (guard && !guard(out)) continue;
    if (!track) {
      out = out.replace(rx, repl);
      continue;
    }
    out = out.replace(rx, (...args) => {
      const original = args[0];
      const replacement = typeof repl === 'function' ? repl(...args) : repl;
      if (replacement !== original) track(args.at(-2), original, replacement);
      return replacement;
    });
    finishPass();
  }
  return out;
}

/**
 * Applies all secret redaction rules deterministically and idempotently in O(n) time.
 * @param {string} text
 * @returns {string}
 */
export function redactText(text) {
  return redact(text);
}

/** Redacts the full input and maps one UTF-16 position through those same edits. */
export function redactTextWithOffset(text, offset) {
  let mapped = offset;
  const track = (start, original, replacement) => {
    const relative = offset - start;
    if (relative < 0) return;
    if (relative >= original.length) {
      mapped += replacement.length - original.length;
      return;
    }

    // Keep an offset in unchanged context and pin an offset in the removed text to the replacement.
    let prefix = 0;
    while (prefix < relative && original[prefix] === replacement[prefix]) prefix++;
    let suffix = 0;
    const remaining = original.length - relative;
    while (suffix < remaining && original.at(-1 - suffix) === replacement.at(-1 - suffix)) suffix++;
    mapped += suffix === remaining ? replacement.length - original.length : prefix - relative;
  };
  const redacted = redact(text, track, () => { offset = mapped; });
  return { text: redacted, offset: mapped };
}
