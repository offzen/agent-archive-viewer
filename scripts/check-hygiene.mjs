#!/usr/bin/env node
/**
 * Public-tree & commit-history hygiene gate:
 * Blocks private keys, credential tokens, non-loopback private/RFC1918 endpoints,
 * and internal domain/author leaks without hardcoding any private fleet names in this file.
 *
 * Operator-specific patterns can be supplied via ARCHIVE_VIEWER_HYGIENE_FORBIDDEN_REGEX.
 * Flags:
 *   --require-history   Also scan git commit history, commit messages, and author/committer emails.
 *   --rev-range <rng>   Explicit revision range for history scanning (e.g. origin/main..HEAD).
 *   --allow-dirty       Allow uncommitted/untracked files when --require-history is set.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const IGNORE_DIRS = new Set(['.git', 'node_modules', 'tmp', '.local']);
const IGNORE_FILES = new Set(['check-hygiene.mjs']);
const IGNORE_PREFIXES = ['public/vendor/'];

const FORBIDDEN_PATTERNS = [
  { name: 'Private Key Header', re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  {
    name: 'API / Git / Cloud Token',
    re: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/,
  },
  {
    name: 'RFC1918 / Private Endpoint',
    re: /\bhttps?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?:[:/]|$)/i,
  },
  {
    name: 'Internal Domain Suffix',
    re: /\b[a-z0-9][a-z0-9.-]*\.(?:internal|corp|home\.arpa)\b/i,
  },
];

const extraRe = (process.env.ARCHIVE_VIEWER_HYGIENE_FORBIDDEN_REGEX || '').trim();
if (extraRe) {
  FORBIDDEN_PATTERNS.push({ name: 'Custom Env Forbidden Pattern', re: new RegExp(extraRe) });
}

function parseCliArgs(argv) {
  let requireHistory = false;
  let allowDirty = false;
  let revRange = '';
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--require-history') requireHistory = true;
    else if (a === '--allow-dirty') allowDirty = true;
    else if (a === '--rev-range') {
      const val = argv[++i] || '';
      if (!val || val.startsWith('-')) {
        console.error('[hygiene] FAILED: --rev-range requires a valid non-flag Git revision range');
        process.exit(2);
      }
      revRange = val;
    }
  }
  return { requireHistory, allowDirty, revRange };
}

function runGit(args) {
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  return execFileSync('git', ['--no-pager', '-c', 'core.quotepath=false', '-C', ROOT, ...args], {
    env: cleanEnv,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

const violations = [];
const opts = parseCliArgs(process.argv.slice(2));

function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(ent.name)) continue;
    const fp = path.join(dir, ent.name);
    const rel = path.relative(ROOT, fp).replace(/\\/g, '/');
    if (IGNORE_PREFIXES.some(p => rel.startsWith(p))) continue;
    if (ent.isDirectory()) {
      walk(fp);
    } else if (ent.isFile() && !IGNORE_FILES.has(ent.name)) {
      if (ent.name.endsWith('.local.json')) continue;
      const raw = fs.readFileSync(fp);
      if (raw.includes(0)) continue;
      const txt = raw.toString('utf8');
      const lines = txt.split('\n');
      for (let idx = 0; idx < lines.length; idx += 1) {
        const line = lines[idx];
        for (const pat of FORBIDDEN_PATTERNS) {
          const m = line.match(pat.re);
          if (m) {
            violations.push(`${rel}:${idx + 1}: matched ${pat.name}`);
          }
        }
      }
    }
  }
}

walk(ROOT);

if (opts.requireHistory || opts.revRange) {
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    violations.push('git-history: --require-history requires a Git repository checkout');
  } else {
    const isShallow = runGit(['rev-parse', '--is-shallow-repository']).trim();
    if (isShallow === 'true') {
      violations.push('git-history: --require-history rejects shallow checkouts (use fetch-depth: 0)');
    }
    if (!opts.allowDirty) {
      const dirty = runGit(['status', '--porcelain', '--untracked-files=normal']).trim();
      if (dirty) {
        violations.push(`git-worktree: uncommitted or untracked files present:\n${dirty}`);
      }
    }

    const logArgs = opts.revRange ? ['log', opts.revRange] : ['log'];
    const metaOut = runGit([...logArgs, '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x00']);
    for (const rec of metaOut.split('\0').filter(s => s.trim())) {
      const parts = rec.replace(/^\r?\n/, '').split('\x1f');
      const [sha, an, ae, cn, ce] = parts;
      const fullMsg = parts.slice(5).join('\x1f');
      if (!sha) continue;
      const shortSha = sha.slice(0, 12);
      for (const [role, name, email] of [['author', an, ae], ['committer', cn, ce]]) {
        if (/@(?:[^@\s]+\.(?:internal|local|corp|lan)|localhost)$/i.test(email || '')) {
          violations.push(`commit ${shortSha}: non-public ${role} email <${email}> (${name})`);
        }
        for (const pat of FORBIDDEN_PATTERNS) {
          if (pat.re.test(`${name} <${email}>`)) {
            violations.push(`commit ${shortSha}: ${role} identity matched ${pat.name}`);
          }
        }
      }
      for (const msgLine of fullMsg.split(/\r?\n/)) {
        for (const pat of FORBIDDEN_PATTERNS) {
          if (pat.re.test(msgLine)) {
            violations.push(`commit ${shortSha}: commit message matched ${pat.name}`);
          }
        }
      }
    }

    const patchOut = runGit([...logArgs, '--format=COMMIT %H', '-p', '--', '.', ':!public/vendor/*']);
    let currentCommit = 'HEAD';
    for (const line of patchOut.split('\n')) {
      if (line.startsWith('COMMIT ')) {
        currentCommit = line.slice(7, 19);
        continue;
      }
      if (!line.startsWith('+') || line.startsWith('+++ ')) continue;
      const added = line.slice(1);
      for (const pat of FORBIDDEN_PATTERNS) {
        if (pat.re.test(added)) {
          violations.push(`commit ${currentCommit}: historical diff added line matched ${pat.name}`);
        }
      }
    }
  }
}

if (violations.length > 0) {
  console.error('[hygiene] FAILED:');
  for (const v of violations) console.error('  -', v);
  process.exit(1);
}
console.log(
  opts.requireHistory || opts.revRange
    ? '[hygiene] CLEAN — tracked tree and commit history passed public hygiene verification.'
    : '[hygiene] CLEAN — zero secrets, private endpoints, or internal identifiers detected.',
);
