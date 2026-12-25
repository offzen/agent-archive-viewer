/**
 * Query sanitization and safe regular-expression compilation helpers.
 * Enforces SQLite LIKE wildcard escaping and ReDoS / syntax guards on user regex inputs.
 */

export const MAX_USER_REGEX_LENGTH = 256;

const ASCII_NON_NEWLINE_MASK = ((1n << 129n) - 1n) ^ (1n << 10n);
const DIGIT_MASK = ((1n << 10n) - 1n) << 48n; // '0'..'9'
const UPPER_MASK = ((1n << 26n) - 1n) << 65n; // 'A'..'Z'
const LOWER_MASK = ((1n << 26n) - 1n) << 97n; // 'a'..'z'
const WORD_MASK = DIGIT_MASK | UPPER_MASK | LOWER_MASK | (1n << 95n); // + '_'
const SPACE_MASK = (1n << 9n) | (1n << 10n) | (1n << 11n) | (1n << 12n) | (1n << 13n) | (1n << 32n) | (1n << 128n);
const ALL_ASCII_MASK = (1n << 129n) - 1n;

function charMask(code, caseInsensitive = true) {
  if (code >= 128) return 1n << 128n;
  let mask = 1n << BigInt(code);
  if (caseInsensitive) {
    if (code >= 65 && code <= 90) mask |= 1n << BigInt(code + 32);
    else if (code >= 97 && code <= 122) mask |= 1n << BigInt(code - 32);
  }
  return mask;
}

const NON_ASCII_BIT = 1n << 128n;

function makeAtom(mask, nonAscii = null, broadNonAscii = false, excludeNonAscii = null) {
  return { mask, nonAscii, broadNonAscii, excludeNonAscii };
}

function mergeAtoms(a, b) {
  const broad = a.broadNonAscii || b.broadNonAscii;
  let nonAscii = null;
  if (!broad && (a.nonAscii || b.nonAscii)) {
    nonAscii = new Set([...(a.nonAscii || []), ...(b.nonAscii || [])]);
  }
  let excludeNonAscii = null;
  if (a.broadNonAscii && b.broadNonAscii) {
    if (a.excludeNonAscii && b.excludeNonAscii) {
      excludeNonAscii = new Set([...a.excludeNonAscii].filter(cp => b.excludeNonAscii.has(cp)));
    }
  } else if (a.broadNonAscii && a.excludeNonAscii) {
    excludeNonAscii = new Set([...a.excludeNonAscii].filter(cp => !b.nonAscii?.has(cp)));
  } else if (b.broadNonAscii && b.excludeNonAscii) {
    excludeNonAscii = new Set([...b.excludeNonAscii].filter(cp => !a.nonAscii?.has(cp)));
  }
  return makeAtom(a.mask | b.mask, nonAscii, broad, excludeNonAscii);
}

function atomsOverlap(a, b) {
  const asciiA = a.mask & ~NON_ASCII_BIT;
  const asciiB = b.mask & ~NON_ASCII_BIT;
  if ((asciiA & asciiB) !== 0n) return true;
  if ((a.mask & NON_ASCII_BIT) === 0n || (b.mask & NON_ASCII_BIT) === 0n) return false;
  if (a.broadNonAscii && b.broadNonAscii) return true;
  if (a.broadNonAscii) {
    if (a.excludeNonAscii && b.nonAscii && b.nonAscii.size > 0) {
      for (const cp of b.nonAscii) {
        if (!a.excludeNonAscii.has(cp)) return true;
      }
      return false;
    }
    return true;
  }
  if (b.broadNonAscii) {
    if (b.excludeNonAscii && a.nonAscii && a.nonAscii.size > 0) {
      for (const cp of a.nonAscii) {
        if (!b.excludeNonAscii.has(cp)) return true;
      }
      return false;
    }
    return true;
  }
  if (!a.nonAscii || !b.nonAscii) return false;
  for (const cp of a.nonAscii) {
    if (b.nonAscii.has(cp)) return true;
  }
  return false;
}

const NON_ASCII_SPACE_CODES = new Set([
  0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

function nonAsciiSetForCode(code, caseInsensitive = true) {
  if (code < 128 || code > 0x10ffff) return null;
  const set = new Set([code]);
  if (caseInsensitive) {
    const ch = String.fromCodePoint(code);
    let engineRx = null;
    try { engineRx = new RegExp(ch, 'i'); } catch {}
    for (const candidate of [ch.toLowerCase(), ch.toUpperCase()]) {
      const cp = candidate.codePointAt(0);
      if (cp !== undefined && cp !== code && (!engineRx || engineRx.test(candidate))) {
        set.add(cp);
      }
    }
  }
  return set;
}

function readEscapeAtom(pattern, slashIdx, caseInsensitive = true, unicode = false, inClass = false) {
  const esc = pattern[slashIdx + 1];
  let nextIdx = slashIdx + 2;
  switch (esc) {
    case 'd': return { atom: makeAtom(DIGIT_MASK), code: null, nextIdx };
    case 'D': return { atom: makeAtom(ALL_ASCII_MASK ^ DIGIT_MASK, null, true), code: null, nextIdx };
    case 'w': return { atom: makeAtom(WORD_MASK), code: null, nextIdx };
    case 'W': return { atom: makeAtom(ALL_ASCII_MASK ^ WORD_MASK, null, true), code: null, nextIdx };
    case 's': return { atom: makeAtom(SPACE_MASK, NON_ASCII_SPACE_CODES, false), code: null, nextIdx };
    case 'S': return { atom: makeAtom((ALL_ASCII_MASK ^ SPACE_MASK) | NON_ASCII_BIT, null, true, NON_ASCII_SPACE_CODES), code: null, nextIdx };
    case 'x': {
      const hex = pattern.slice(nextIdx, nextIdx + 2);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        const code = parseInt(hex, 16);
        return {
          atom: makeAtom(charMask(code, caseInsensitive), nonAsciiSetForCode(code, caseInsensitive), false),
          code,
          nextIdx: nextIdx + 2,
        };
      }
      break;
    }
    case 'u': {
      if (unicode && pattern[nextIdx] === '{') {
        const endBrace = pattern.indexOf('}', nextIdx + 1);
        const hex = endBrace > nextIdx ? pattern.slice(nextIdx + 1, endBrace) : '';
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const code = parseInt(hex, 16);
          return {
            atom: makeAtom(charMask(code, caseInsensitive), nonAsciiSetForCode(code, caseInsensitive), false),
            code,
            nextIdx: endBrace + 1,
          };
        }
      } else {
        const hex = pattern.slice(nextIdx, nextIdx + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          const code = parseInt(hex, 16);
          return {
            atom: makeAtom(charMask(code, caseInsensitive), nonAsciiSetForCode(code, caseInsensitive), false),
            code,
            nextIdx: nextIdx + 4,
          };
        }
      }
      break;
    }
    case 'c': {
      if (nextIdx < pattern.length) {
        const code = pattern.charCodeAt(nextIdx) & 0x1f;
        return { atom: makeAtom(charMask(code, caseInsensitive)), code, nextIdx: nextIdx + 1 };
      }
      break;
    }
    case 'n': return { atom: makeAtom(1n << 10n), code: 10, nextIdx };
    case 'r': return { atom: makeAtom(1n << 13n), code: 13, nextIdx };
    case 't': return { atom: makeAtom(1n << 9n), code: 9, nextIdx };
    case 'f': return { atom: makeAtom(1n << 12n), code: 12, nextIdx };
    case 'v': return { atom: makeAtom(1n << 11n), code: 11, nextIdx };
    case 'b':
      if (inClass) return { atom: makeAtom(1n << 8n), code: 8, nextIdx };
      return { atom: makeAtom(0n), code: null, zeroWidth: true, nextIdx };
    case 'B':
      return { atom: makeAtom(0n), code: null, zeroWidth: true, nextIdx };
    default:
      if (!unicode && esc >= '0' && esc <= '7') {
        let code = esc.charCodeAt(0) - 48;
        let end = nextIdx;
        while (end < pattern.length && end < nextIdx + 2 && pattern[end] >= '0' && pattern[end] <= '7') {
          const nextVal = code * 8 + (pattern.charCodeAt(end) - 48);
          if (nextVal > 255) break;
          code = nextVal;
          end++;
        }
        return {
          atom: makeAtom(charMask(code, caseInsensitive), nonAsciiSetForCode(code, caseInsensitive), false),
          code,
          nextIdx: end,
        };
      }
      break;
  }
  const code = esc.codePointAt(0);
  const step = code > 0xffff ? 2 : 1;
  return {
    atom: makeAtom(charMask(code, caseInsensitive), nonAsciiSetForCode(code, caseInsensitive), false),
    code,
    nextIdx: slashIdx + 1 + step,
  };
}

function parseClassMask(pattern, startIdx, caseInsensitive = true) {
  let i = startIdx + 1;
  let negated = false;
  if (pattern[i] === '^') {
    negated = true;
    i++;
  }
  let mask = 0n;
  let classAtom = makeAtom(0n);
  let prevCode = null;
  let inRange = false;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === ']' && (i >= startIdx + (negated ? 2 : 1))) {
      i++;
      break;
    }
    let curCode = null;
    let curAtom = makeAtom(0n);
    if (ch === '\\' && i + 1 < pattern.length) {
      const escInfo = readEscapeAtom(pattern, i, caseInsensitive, false, true);
      i = escInfo.nextIdx;
      curAtom = escInfo.atom;
      curCode = escInfo.code;
    } else {
      if (ch === '-' && !inRange && prevCode !== null && i + 1 < pattern.length && pattern[i + 1] !== ']') {
        inRange = true;
        i++;
        continue;
      }
      curCode = ch.codePointAt(0);
      curAtom = makeAtom(charMask(curCode, caseInsensitive), nonAsciiSetForCode(curCode, caseInsensitive), false);
      i += curCode > 0xffff ? 2 : 1;
    }
    if (inRange && prevCode !== null && curCode !== null && curCode >= prevCode) {
      const lo = Math.max(0, prevCode);
      const hi = Math.min(127, curCode);
      let rangeMask = 0n;
      for (let c = lo; c <= hi; c++) rangeMask |= charMask(c, caseInsensitive);
      if (curCode >= 128) rangeMask |= NON_ASCII_BIT;
      classAtom = mergeAtoms(classAtom, makeAtom(rangeMask, null, curCode >= 128));
      prevCode = null;
      inRange = false;
    } else {
      if (inRange) {
        classAtom = mergeAtoms(classAtom, makeAtom(charMask(45, caseInsensitive)));
        inRange = false;
      }
      classAtom = mergeAtoms(classAtom, curAtom);
      prevCode = curCode;
    }
  }
  if (inRange) classAtom = mergeAtoms(classAtom, makeAtom(charMask(45, caseInsensitive)));
  mask = classAtom.mask;
  const finalMask = negated ? (ALL_ASCII_MASK ^ mask) | NON_ASCII_BIT : mask;
  const broadNonAscii = negated || classAtom.broadNonAscii;
  return {
    atom: makeAtom(
      finalMask,
      broadNonAscii ? null : classAtom.nonAscii,
      broadNonAscii,
      negated ? null : classAtom.excludeNonAscii,
    ),
    nextIdx: i,
  };
}

function readQuantifier(pattern, idx) {
  let i = idx;
  if (i >= pattern.length) return { min: 1, max: 1, nextIdx: i };
  const ch = pattern[i];
  let min = 1;
  let max = 1;
  if (ch === '?') {
    min = 0; max = 1; i++;
  } else if (ch === '*') {
    min = 0; max = Infinity; i++;
  } else if (ch === '+') {
    min = 1; max = Infinity; i++;
  } else if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
    if (!m) return { min: 1, max: 1, nextIdx: idx };
    min = Number(m[1]);
    max = m[2] === undefined ? min : (m[2] === '' ? Infinity : Number(m[2]));
    i += m[0].length;
  } else {
    return { min: 1, max: 1, nextIdx: idx };
  }
  if (i < pattern.length && (pattern[i] === '?' || pattern[i] === '+')) i++;
  return { min, max, nextIdx: i };
}

function scanAdjacentOverlapping(pattern, startIdx, stopOnCloseParen, caseInsensitive) {
  let i = startIdx;
  let lastUnbounded = null;
  let branchHeadAtom = makeAtom(0n);
  let branchTailAtom = makeAtom(0n);
  let curSeqHeadAtom = makeAtom(0n);
  let curSeqTailAtom = null;
  let curSeqSawRequired = false;
  let singleAtomBranches = true;
  let requiredTailBranches = true;
  let sequenceAtoms = 0;

  while (i < pattern.length) {
    const ch = pattern[i];
    if (stopOnCloseParen && ch === ')') {
      i++;
      break;
    }
    if (ch === '|') {
      branchHeadAtom = mergeAtoms(branchHeadAtom, curSeqHeadAtom);
      if (curSeqTailAtom) branchTailAtom = mergeAtoms(branchTailAtom, curSeqTailAtom);
      else requiredTailBranches = false;
      singleAtomBranches &&= sequenceAtoms === 1;
      sequenceAtoms = 0;
      curSeqHeadAtom = makeAtom(0n);
      curSeqTailAtom = null;
      curSeqSawRequired = false;
      lastUnbounded = null;
      i++;
      continue;
    }
    if (ch === '^' || ch === '$') {
      i++;
      continue;
    }

    let atom = makeAtom(0n);
    let zeroWidth = false;
    let singleAtom = true;
    let groupTail = null;
    if (ch === '\\' && i + 1 < pattern.length) {
      const escInfo = readEscapeAtom(pattern, i, caseInsensitive, false, false);
      i = escInfo.nextIdx;
      zeroWidth = Boolean(escInfo.zeroWidth);
      atom = escInfo.atom;
    } else if (ch === '.') {
      atom = makeAtom(ASCII_NON_NEWLINE_MASK, null, true);
      i++;
    } else if (ch === '[') {
      const cls = parseClassMask(pattern, i, caseInsensitive);
      atom = cls.atom;
      i = cls.nextIdx;
    } else if (ch === '(') {
      let innerStart = i + 1;
      let isLookaround = false;
      if (pattern[innerStart] === '?') {
        if (pattern[innerStart + 1] === ':' || pattern[innerStart + 1] === '=' || pattern[innerStart + 1] === '!') {
          isLookaround = pattern[innerStart + 1] !== ':';
          innerStart += 2;
        } else if (pattern.slice(innerStart + 1, innerStart + 3) === '<=' || pattern.slice(innerStart + 1, innerStart + 3) === '<!') {
          isLookaround = true;
          innerStart += 3;
        } else if (pattern[innerStart + 1] === '<') {
          const gt = pattern.indexOf('>', innerStart + 2);
          if (gt >= 0) innerStart = gt + 1;
        }
      }
      const sub = scanAdjacentOverlapping(pattern, innerStart, true, caseInsensitive);
      if (sub.risk) return sub;
      i = sub.nextIdx;
      zeroWidth = isLookaround;
      atom = isLookaround ? makeAtom(0n) : sub.atom;
      singleAtom = sub.singleAtom;
      groupTail = sub.tail;
    } else {
      const code = ch.codePointAt(0);
      atom = makeAtom(charMask(code, caseInsensitive), nonAsciiSetForCode(code, caseInsensitive), false);
      i += code > 0xffff ? 2 : 1;
    }

    const q = readQuantifier(pattern, i);
    i = q.nextIdx;
    if (zeroWidth) continue;
    sequenceAtoms += singleAtom && q.min === 1 && q.max === 1 ? 1 : 2;
    const tail = singleAtom ? atom : groupTail;
    curSeqTailAtom = q.min > 0 ? tail : null;

    if (!curSeqSawRequired) {
      curSeqHeadAtom = mergeAtoms(curSeqHeadAtom, atom);
      if (q.min > 0) curSeqSawRequired = true;
    }
    if (q.max === Infinity) {
      if (lastUnbounded && atomsOverlap(lastUnbounded.atom, atom)) {
        // A mandatory delimiter outside the single-atom run fixes the group boundary.
        const groupEndsOutsideRun = singleAtom
          ? !lastUnbounded.singleAtom && lastUnbounded.tail && !atomsOverlap(atom, lastUnbounded.tail)
          : lastUnbounded.singleAtom && tail && !atomsOverlap(lastUnbounded.atom, tail);
        if (!groupEndsOutsideRun) return { risk: true, nextIdx: i };
      }
      lastUnbounded = { atom, singleAtom, tail };
    } else if (q.min > 0) {
      lastUnbounded = null;
    }
  }

  return {
    risk: false,
    atom: mergeAtoms(branchHeadAtom, curSeqHeadAtom),
    tail: requiredTailBranches && curSeqTailAtom ? mergeAtoms(branchTailAtom, curSeqTailAtom) : null,
    singleAtom: singleAtomBranches && sequenceAtoms === 1,
    nextIdx: i,
  };
}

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
export function hasNestedQuantifierRisk(pattern, caseInsensitive = true) {
  const s = String(pattern || '');
  // Neutralize escaped backslashes `\\` first so `\\1+` does not false-positive as a backreference
  const noEscSlash = s.replace(/\\\\/g, 'xx');
  if (/\\[1-9]\s*(?:[+*?]|\{\d+,?\d*\})/.test(noEscSlash)) return true;
  if (scanAdjacentOverlapping(s, 0, false, caseInsensitive).risk) return true;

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
        } else if (stripped[startIdx + 1] === '<') {
          const gt = stripped.indexOf('>', startIdx + 2);
          if (gt >= 0) i = gt;
        }
      }
      stack.push({ hasInnerRepeat: false, hasBackref: false, branches: [''] });
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const grp = stack.pop();
      const outerQ = readQuantifier(stripped, i + 1);
      const outerRepeat = outerQ.max > 1;
      const outerVariable = outerQ.min !== outerQ.max;
      if (outerRepeat && (grp.hasInnerRepeat || grp.hasBackref || hasAmbiguousBranches(grp.branches))) {
        return true;
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (grp.hasInnerRepeat || outerVariable) parent.hasInnerRepeat = true;
        if (grp.hasBackref) parent.hasBackref = true;
        parent.branches[parent.branches.length - 1] += grp.branches[0]?.[0] || '*';
      }
      continue;
    }
    if (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (ch === '|') {
        top.branches.push('');
      } else if (ch === '+' || ch === '*' || ch === '?') {
        top.hasInnerRepeat = true;
      } else if (ch === '{') {
        const q = readQuantifier(stripped, i);
        if (q.nextIdx > i) {
          if (q.min !== q.max) top.hasInnerRepeat = true;
          i = q.nextIdx - 1;
        }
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
 * Returns a RegExp variant for capped fields where unescaped `$` outside character
 * classes cannot match the artificial truncation boundary (for non-multiline regexes).
 * @param {RegExp} rx
 * @returns {RegExp}
 */
export function compileRegexForCappedField(rx) {
  if (!rx || rx.multiline || !rx.source.includes('$')) return rx;
  const src = rx.source;
  let out = '';
  let inClass = false;
  let changed = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      out += src.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch === '[' && !inClass) {
      inClass = true;
      out += ch;
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      out += ch;
      continue;
    }
    if (ch === '$' && !inClass) {
      out += '(?!)';
      changed = true;
      continue;
    }
    out += ch;
  }
  return changed ? new RegExp(out, rx.flags) : rx;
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
  if (hasNestedQuantifierRisk(raw, String(flags || '').includes('i'))) {
    const err = new Error('Unsafe regular expression rejected (nested repeating quantifiers risk catastrophic backtracking)');
    err.statusCode = 400;
    throw err;
  }
  try {
    return new RegExp(raw, flags);
  } catch (rxErr) {
    const err = new Error('Invalid regular expression syntax; check brackets, groups, and escapes');
    err.statusCode = 400;
    err.cause = rxErr;
    throw err;
  }
}

function buildRegexProbeUnits(pattern) {
  const units = ['a', '0', ' ', '_'];
  const seen = new Set(units);
  const raw = String(pattern || '');
  const pushUnit = unit => {
    if (!unit || seen.has(unit) || units.length >= 12) return;
    seen.add(unit);
    units.push(unit);
  };
  for (let i = 0; i < raw.length && units.length < 8; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if ('^$.*+?()[]{}|'.includes(ch)) continue;
    pushUnit(ch.toLowerCase());
  }
  // Include short literal runs (e.g. `ab` in `(?:ab){1,1000}`) so alternating
  // bounded-repeat backtracking cannot evade single-character probes.
  const unescaped = raw.replace(/\\[\s\S]/g, '|');
  for (const m of unescaped.matchAll(/[^\s\\^$.*+?()[\]{}|:=!<>,]{2,4}/g)) {
    if (units.length >= 12) break;
    pushUnit(m[0].toLowerCase());
  }
  return units;
}

/**
 * Runs a compiled user regular expression against small synthetic probe strings
 * (intended for worker threads) and rejects patterns exhibiting super-quadratic
 * backtracking with `statusCode = 400`.
 * @param {RegExp} rx
 * @param {string} pattern
 */
export function assertRegexFastOnProbes(rx, pattern) {
  const units = buildRegexProbeUnits(pattern);
  const lengths = [64, 128, 256, 512, 1024];
  for (const len of lengths) {
    const perProbeLimitMs = len <= 256 ? 5 : 8;
    for (const unit of units) {
      const probe = unit.repeat(Math.max(1, Math.ceil(len / unit.length))).slice(0, len);
      const t0 = performance.now();
      rx.test(probe);
      let dt = performance.now() - t0;
      if (dt > perProbeLimitMs) {
        // Confirm with a second measurement to avoid rejecting on a single OS scheduler pause.
        const t1 = performance.now();
        rx.test(probe);
        dt = Math.min(dt, performance.now() - t1);
      }
      if (dt > perProbeLimitMs) {
        const err = new Error('Unsafe regular expression rejected (excessive backtracking on probe input)');
        err.statusCode = 400;
        err.code = 'REGEX_UNSAFE';
        throw err;
      }
    }
  }
}
