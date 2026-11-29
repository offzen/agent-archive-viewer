/**
 * Query sanitization and safe regular-expression compilation helpers.
 * Enforces SQLite LIKE wildcard escaping and ReDoS / syntax guards on user regex inputs.
 */

export const MAX_USER_REGEX_LENGTH = 256;

/**
 * Escapes `\`, `%`, and `_` for SQLite `LIKE ? ESCAPE '\'` clauses.
 * @param {string} raw
 * @returns {string}
 */
export function escapeSqlLike(raw) {
  return String(raw || '').replace(/[\\%_]/g, '\\$&');
}

function hasAmbiguousBranches(branches) {
  if (branches.length < 2) return false;
  const heads = [];
  for (const rawBranch of branches) {
    const b = rawBranch.trim();
    if (!b) return true; // empty alternation `(a|)+`
    const first = b[0];
    // Wildcard or character-class head inside repeated alternation can overlap with sibling branches
    if (first === '.' || first === '[' || first === '*') return true;
    heads.push(first);
  }
  return new Set(heads).size < heads.length;
}

/**
 * Heuristic detector for nested repeating quantifiers (`(a+)+`, `(a?)+`, `([a-z]*)*`),
 * overlapping repeated alternations (`(a|aa)+`), and quantified backreferences (`((\w+)\1)+`)
 * that can trigger catastrophic backtracking on Node's main thread.
 * @param {string} pattern
 * @returns {boolean}
 */
export function hasNestedQuantifierRisk(pattern) {
  const s = String(pattern || '');
  // Neutralize escaped backslashes `\\` first so `\\1+` does not false-positive as a backreference
  const noEscSlash = s.replace(/\\\\/g, 'xx');
  if (/\\[1-9]\s*(?:[+*?]|\{\d+,?\d*\})/.test(noEscSlash)) return true;

  // Replace remaining `\x` escapes (`\w`, `\d`, `\s` -> wildcard `*`, literals -> `x`)
  const stripped = noEscSlash.replace(/\\([1-9])/g, 'B').replace(/\\([dwsDWS])/g, '*').replace(/\\[\s\S]/g, 'x');

  const stack = [];
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '[') {
      if (stack.length > 0) stack[stack.length - 1].branches[stack[stack.length - 1].branches.length - 1] += '[';
      while (i + 1 < stripped.length && stripped[i + 1] !== ']') i++;
      if (i + 1 < stripped.length) i++;
      continue;
    }
    if (ch === '(') {
      let startIdx = i + 1;
      if (stripped[startIdx] === '?') {
        if (stripped[startIdx + 1] === ':' || stripped[startIdx + 1] === '=' || stripped[startIdx + 1] === '!') {
          i += 2;
        } else if (stripped.slice(startIdx + 1, startIdx + 3) === '<=' || stripped.slice(startIdx + 1, startIdx + 3) === '<!') {
          i += 3;
        }
      }
      stack.push({ hasInnerRepeat: false, hasBackref: false, branches: [''] });
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const grp = stack.pop();
      const rest = stripped.slice(i + 1);
      const outerRepeat = /^(?:\s*(?:[+*]|\{\d*,\d*\}|\{[2-9]\d*\}))/.test(rest);
      if (outerRepeat && (grp.hasInnerRepeat || grp.hasBackref || hasAmbiguousBranches(grp.branches))) {
        return true;
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (grp.hasInnerRepeat || outerRepeat) parent.hasInnerRepeat = true;
        if (grp.hasBackref) parent.hasBackref = true;
        parent.branches[parent.branches.length - 1] += grp.branches[0]?.[0] || '*';
      }
      continue;
    }
    if (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (ch === '|') {
        top.branches.push('');
      } else if (ch === '+' || ch === '*' || ch === '?' || (ch === '{' && /^\{\d+,?\d*\}/.test(stripped.slice(i)))) {
        top.hasInnerRepeat = true;
      } else if (ch === 'B') {
        top.hasBackref = true;
      } else if (ch !== '^' && ch !== '$') {
        top.branches[top.branches.length - 1] += ch;
      }
    }
  }
  return false;
}

/**
 * Validates and compiles a user-supplied regular expression fail-closed (`statusCode = 400`).
 * @param {string} pattern
 * @param {string} [flags='i']
 * @returns {RegExp}
 */
export function compileUserRegex(pattern, flags = 'i') {
  const raw = String(pattern ?? '');
  if (raw.length > MAX_USER_REGEX_LENGTH) {
    const err = new Error(`Regular expression exceeds maximum length (${raw.length} > ${MAX_USER_REGEX_LENGTH})`);
    err.statusCode = 400;
    throw err;
  }
  if (hasNestedQuantifierRisk(raw)) {
    const err = new Error('Unsafe regular expression rejected (nested repeating quantifiers risk catastrophic backtracking)');
    err.statusCode = 400;
    throw err;
  }
  try {
    return new RegExp(raw, flags);
  } catch (rxErr) {
    const err = new Error(`Invalid regular expression: ${rxErr.message}`);
    err.statusCode = 400;
    throw err;
  }
}
