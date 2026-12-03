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
const ESCAPED_AUTH_SCHEME_RE = /^((?:Bearer|token|Basic|ApiKey|Key|Digest)[ \t]+)([\s\S]+)$/i;

const YAML_BLOCK_HEADER_RE = new RegExp(
  `^([ \\t]*)(-[ \\t]+)?(['"]?(?:[A-Za-z0-9_.-]{0,96}?(?:${KEYWORD_CORE}|(?:Proxy-)?Authorization))[A-Za-z0-9_.-]{0,96}['"]?[ \\t]*:[ \\t]*)([|>](?:[-+][1-9]?|[1-9][-+]?)?)[ \\t]*(?:#.*)?$`,
  'i',
);
const YAML_MAPPING_OR_SEQ_LINE_RE = /^(?:-[ \t]+|['"]?[A-Za-z0-9_.-]+['"]?[ \t]*:(?:[ \t]|$)|[{[#])/;

function unescapeQuotedLength(raw) {
  return String(raw).replace(/\\[\s\S]/g, 'x').length;
}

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
 * Deterministic forward-only scanner for quoted (`"..."` / `'...'`) and stringified-JSON
 * escaped-quoted (`\"...\"`, `\\\"...\\\"`, up to 8 slashes) single-line values.
 * Memoizes unclosed `(k, q)` dead zones so worst-case work across any input is O(n).
 */
function scanQuotedValue(src, pos, failUntil) {
  if (pos < 0 || pos >= src.length || (pos > 0 && src[pos - 1] === '\\')) return null;
  let k = 0;
  while (k <= 8 && pos + k < src.length && src[pos + k] === '\\') k += 1;
  if (k > 8 || pos + k >= src.length) return null;
  const q = src[pos + k];
  if (q !== '"' && q !== "'") return null;
  const memoKey = `${k}:${q}`;
  if ((failUntil.get(memoKey) ?? -1) > pos) return null;
  const openQuote = src.slice(pos, pos + k + 1);
  const step = 2 * (k + 1);
  let idx = pos + k + 1;
  while (idx < src.length) {
    const ch = src[idx];
    if (ch === '\r' || ch === '\n') {
      failUntil.set(memoKey, idx);
      return null;
    }
    if (ch === '\\') {
      let m = idx;
      while (m < src.length && src[m] === '\\') m += 1;
      const run = m - idx;
      if (m >= src.length || src[m] === '\r' || src[m] === '\n') {
        failUntil.set(memoKey, m);
        return null;
      }
      if (src[m] === q) {
        if (k === 0) {
          if (run % 2 === 0) return { quote: q, value: src.slice(pos + 1, m), endPos: m + 1 };
          idx = m + 1;
          continue;
        }
        const rem = run % step;
        if (rem === k) return { quote: openQuote, value: src.slice(pos + k + 1, m - k), endPos: m + 1 };
        if (rem >= 2 * k) {
          idx = m + 1;
          continue;
        }
        failUntil.set(memoKey, m);
        return null;
      }
      idx = m + 1;
      continue;
    }
    if (ch === q) {
      if (k === 0) return { quote: q, value: src.slice(pos + 1, idx), endPos: idx + 1 };
      failUntil.set(memoKey, idx);
      return null;
    }
    idx += 1;
  }
  failUntil.set(memoKey, src.length);
  return null;
}

/**
 * Redacts stringified/escaped JSON secret & Authorization fields (`\"password\": \"ab\\\"cdef\"`)
 * in strict O(n) linear time without quadratic backslash backtracking.
 */
function redactEscapedJsonSecrets(str) {
  if (!str.includes('\\')) return str;
  ESCAPED_JSON_PREFIX_RE.lastIndex = 0;
  const failUntil = new Map();
  let out = '';
  let lastEmit = 0;
  let m;
  while ((m = ESCAPED_JSON_PREFIX_RE.exec(str)) !== null) {
    const matchStart = m.index;
    if (matchStart < lastEmit) continue;
    const [, slashes, q, key] = m;
    // Reject if preceded by an extra backslash (means >8 slashes or mid-run)
    if (matchStart > 0 && str[matchStart - 1] === '\\') continue;
    const valPos = matchStart + m[0].length;
    const qTok = scanQuotedValue(str, valPos, failUntil);
    if (!qTok || qTok.quote !== `${slashes}${q}`) continue;

    const rawVal = qTok.value;
    if (ALREADY_REDACTED_RE.test(rawVal) || ALREADY_SCHEME_REDACTED_RE.test(rawVal)) continue;

    let replacement = null;
    const isAuth = /^(?:proxy-)?authorization$/i.test(key);
    if (isAuth) {
      const sm = ESCAPED_AUTH_SCHEME_RE.exec(rawVal);
      if (sm) {
        const [, scheme, rest] = sm;
        if (!ALREADY_REDACTED_RE.test(rest) && unescapeQuotedLength(rest) >= 6) {
          replacement = `${slashes}${q}${key}${slashes}${q}: ${slashes}${q}${scheme}[REDACTED]${slashes}${q}`;
        }
      } else if (unescapeQuotedLength(rawVal) >= 6) {
        replacement = `${slashes}${q}${key}${slashes}${q}: ${slashes}${q}[REDACTED]${slashes}${q}`;
      }
    } else if (unescapeQuotedLength(rawVal) >= 6) {
      const sm = ESCAPED_AUTH_SCHEME_RE.exec(rawVal);
      const scheme = sm ? sm[1] : '';
      const checkPart = sm ? sm[2] : rawVal;
      if (!ALREADY_REDACTED_RE.test(checkPart) && unescapeQuotedLength(checkPart) >= 6) {
        replacement = `${slashes}${q}${key}${slashes}${q}: ${slashes}${q}${scheme}[REDACTED]${slashes}${q}`;
      }
    }

    if (replacement !== null) {
      out += str.slice(lastEmit, matchStart) + replacement;
      lastEmit = qTok.endPos;
      ESCAPED_JSON_PREFIX_RE.lastIndex = qTok.endPos;
    }
  }
  return lastEmit === 0 ? str : out + str.slice(lastEmit);
}

/**
 * Redacts YAML literal/folded block scalar secrets (`api_key: |\n  ...`, `- secret_token: >2\n    ...`)
 * in single-pass line order while preserving child YAML keys and structure.
 */
function redactYamlBlockSecrets(str) {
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
  for (let k = 0; k < n; k += 1) {
    rawLines[k] = lines[k] + crs[k];
  }
  return rawLines.join('\n');
}

function redactKeyValueMatch(full, qKey, quotedName, leadSep, bareName, sep, schemePrefix, dqVal, sqVal, bareVal, offset, fullStr) {
  const key = quotedName || bareName || '';
  const qVal = dqVal !== undefined ? '"' : (sqVal !== undefined ? "'" : '');
  const rawVal = dqVal ?? sqVal ?? bareVal ?? '';
  if (!key || !rawVal) return full;
  if (ALREADY_REDACTED_RE.test(rawVal) || ALREADY_SCHEME_REDACTED_RE.test(rawVal)) return full;
  if (qVal) {
    if (unescapeQuotedLength(rawVal) < 6) return full;
  } else {
    if (NUMERIC_OR_LITERAL_RE.test(rawVal)) {
      // Preserve unquoted numeric integers/floats and booleans/nulls (`"max_tokens": 128000`, `"token_expires": 1732700000`)
      return full;
    }
    const nextChar = fullStr[offset + full.length];
    if (nextChar === '(' || nextChar === '[') {
      // Preserve code calls/indexing (`const token = getToken();`, `secret = env[...]`)
      return full;
    }
  }
  const scheme = schemePrefix || '';
  if (qKey) {
    const vQuote = qVal || qKey;
    return `${qKey}${key}${qKey}${sep} ${vQuote}${scheme}[REDACTED]${vQuote}`;
  }
  if (qVal) {
    return `${leadSep || ''}${key}${sep} ${qVal}${scheme}[REDACTED]${qVal}`;
  }
  const headLen = full.length - rawVal.length - scheme.length;
  const keepSpace = /:[ \t]+$/.test(full.slice(0, headLen)) ? ' ' : '';
  return `${leadSep || ''}${key}${sep}${keepSpace}${scheme}[REDACTED]`;
}

function redactAuthDirectQuotedMatch(full, prefix, dqSecret, sqSecret) {
  const secret = dqSecret ?? sqSecret ?? '';
  if (
    !secret ||
    ALREADY_REDACTED_RE.test(secret) ||
    ALREADY_SCHEME_REDACTED_RE.test(secret) ||
    unescapeQuotedLength(secret) < 6
  ) {
    return full;
  }
  const q = dqSecret !== undefined ? '"' : "'";
  return `${prefix}${q}[REDACTED]${q}`;
}

/**
 * Redacts paired `-----BEGIN ... PRIVATE KEY----- ... -----END ... PRIVATE KEY-----` blocks
 * AND truncated/unclosed `BEGIN ... PRIVATE KEY` blocks followed by base64 key lines
 * in strict O(n) single-pass pointer order.
 */
function redactPemPrivateKeys(str) {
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
const KV_SECRET_RE = new RegExp(
  `(?:(['"])([A-Za-z0-9_.-]{0,96}?${KEYWORD_CORE}[A-Za-z0-9_.-]{0,96})\\1|(?<![A-Za-z0-9_.-])([._-]*)([A-Za-z0-9][A-Za-z0-9_.-]{0,96}?${KEYWORD_CORE}[A-Za-z0-9_.-]{0,96}|${KEYWORD_CORE}[A-Za-z0-9_.-]{0,96}))[ \\t]*([=:])[ \\t]*((?:(?:Bearer|token|Basic|ApiKey)[ \\t]+)?)(?:"((?:\\\\.|[^"\\\\\\r\\n])+)"|'((?:\\\\.|[^'\\\\\\r\\n])+)'|(\\[[A-Z0-9_:-]*REDACTED\\]|${BARE_SECRET_CHAR}{6,}))`,
  'gi',
);

// Space-separated CLI flags (`--password secret123`, `--api-key tok_123456`, including path basenames `/--password secret`)
const CLI_FLAG_SECRET_RE = new RegExp(
  `((?:^|[\\s"'[,/])--(?:[A-Za-z0-9]+-)*(?:api-key|auth-token|access-token|refresh-token|client-secret|secret-key|password|passwd|token|secret))([ \\t]+)(?!\\[[A-Z0-9_:-]*REDACTED\\])((?!-)${BARE_AUTH_CHAR}{6,})`,
  'gi',
);

const AUTH_QUOTED_RE = /(['"](?:Proxy-)?Authorization['"][ \t]*:[ \t]*)(?:"((?:\\.|[^"\\\s])(?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\s])(?:\\.|[^'\\\r\n])*)')/gi;

const REDACT_RULES = [
  [
    KV_SECRET_RE,
    (full, qKey, quotedName, leadSep, bareName, sep, schemePrefix, dqVal, sqVal, bareVal, offset, str) =>
      redactKeyValueMatch(full, qKey, quotedName, leadSep, bareName, sep, schemePrefix, dqVal, sqVal, bareVal, offset, str),
  ],
  [
    CLI_FLAG_SECRET_RE,
    (full, flagPart, space, val) => (ALREADY_REDACTED_RE.test(val) ? full : `${flagPart}${space}[REDACTED]`),
  ],
  [
    /(['"]?(?:Proxy-)?Authorization['"]?[ \t]*[:=][ \t]*"(?:Bearer|token|Basic|ApiKey|Key|Digest)[ \t]+)((?:\\.|[^"\\\s])(?:\\.|[^"\\\r\n])*)"/gi,
    (full, prefix, secret) => (ALREADY_REDACTED_RE.test(secret) ? full : `${prefix}[REDACTED]"`),
  ],
  [
    /(['"]?(?:Proxy-)?Authorization['"]?[ \t]*[:=][ \t]*'(?:Bearer|token|Basic|ApiKey|Key|Digest)[ \t]+)((?:\\.|[^'\\\s])(?:\\.|[^'\\\r\n])*)'/gi,
    (full, prefix, secret) => (ALREADY_REDACTED_RE.test(secret) ? full : `${prefix}[REDACTED]'`),
  ],
  [
    new RegExp(
      `(['"]?(?:Proxy-)?Authorization['"]?[ \\t]*[:=][ \\t]*(?:Bearer|token|Basic|ApiKey|Key|Digest)[ \\t]+)(?!\\[[A-Z0-9_:-]*REDACTED\\])(?:\\[[A-Z0-9_:-]*REDACTED\\]|${BARE_AUTH_CHAR}+)`,
      'gi',
    ),
    '$1[REDACTED]',
  ],
  [
    AUTH_QUOTED_RE,
    (full, prefix, dqSecret, sqSecret) => redactAuthDirectQuotedMatch(full, prefix, dqSecret, sqSecret),
  ],
  [/(?<![\w./-])([\w./-]{0,256})\.admin-token(?![\w-])/gi, '$1/[ADMIN_TOKEN]'],
  [/token=(?!\[[A-Z0-9_:-]*REDACTED\])[A-Za-z0-9_+/=.-]{20,}/g, 'token=[REDACTED]'],
  [/-----BEGIN [A-Z0-9 ]*KEY(?: BLOCK)?-----/g, '[KEY_HEADER_REDACTED]'],
  [/-----END [A-Z0-9 ]*KEY(?: BLOCK)?-----/g, '[KEY_FOOTER_REDACTED]'],
  [/ssh-(?:rsa|ed25519|ecdsa)\s+AAAA[A-Za-z0-9+/=]+/g, 'ssh-key [REDACTED]'],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, '[GITHUB_TOKEN_REDACTED]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[GITHUB_PAT_REDACTED]'],
  [/glpat-[A-Za-z0-9_-]{20,}/g, '[GITLAB_TOKEN_REDACTED]'],
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, '[API_KEY_REDACTED]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[AWS_KEY_REDACTED]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[GOOGLE_API_KEY_REDACTED]'],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[SLACK_TOKEN_REDACTED]'],
  [/\b\d{8,11}:AA[A-Za-z0-9_-]{33}\b/g, '[TELEGRAM_TOKEN_REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[JWT_REDACTED]'],
  [/((?:https?|wss?|postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?|smtps?|ldaps?|ftp):\/\/[^/\s:@]{0,64}:)(?!\[URL_PASSWORD_REDACTED\])([^/\s@]{6,})(@)/gi, '$1[URL_PASSWORD_REDACTED]$3'],
];

/**
 * Applies all secret redaction rules deterministically and idempotently in O(n) time.
 * @param {string} text
 * @returns {string}
 */
export function redactText(text) {
  if (!text) return '';
  let out = redactPemPrivateKeys(String(text));
  out = redactYamlBlockSecrets(out);
  out = redactEscapedJsonSecrets(out);
  for (const [rx, repl] of REDACT_RULES) {
    out = out.replace(rx, repl);
  }
  return out;
}
