/**
 * Zero-dependency Derived Local SQLite FTS5 Search Index (`node:sqlite`).
 * Incrementally indexes file-backed session & Markdown sources by `(source, scope, item_id, mtime_ms, size_bytes)`
 * using SQLite FTS5 `trigram` (BM25 ranking for >=3-char CJK/ASCII terms + escaped LIKE fallback for 1-2 char terms).
 * Deduplicates colliding item IDs, pushes `scopeRoots` directly into SQLite `WHERE` clauses so shared cache DBs
 * never crowd out active directories, strictly bounds every sync/reconcile/delete batch, truncates WAL when idle,
 * verifies positive cache ownership before self-healing confirmed corruption, and degrades gracefully on read-only FS.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseDateBounds } from './date-filter.mjs';
import { isPathWithinRoot, normalizeWindowsDriveLetter, resolveCanonicalPath } from './fs-browser.mjs';
import { escapeSqlLike } from './query-utils.mjs';
import { redactText } from './redact.mjs';

const MAX_INDEXED_FIELD_CHARS = 512 * 1024;
const MAX_RECENT_ERRORS = 5;
const DEFAULT_SYNC_BATCH_SIZE = 100;
const DEFAULT_WAL_CHECKPOINT_THRESHOLD = 100;
const SQL_IN_CHUNK_SIZE = 400;
const OWNERSHIP_MARKER_SUFFIX = '.aav-cache-meta';
const OWNERSHIP_MAGIC = 'agent-archive-viewer-derived-index-v3';
const SOURCE_EXTRACTOR_VERSIONS = Object.freeze({ codex: '2', markdown: '2' });

const RESERVED_SOURCE_DB_NAMES = new Set([
  'statev2.sqlite',
  'session-query.sqlite',
  'cold-catalog.sqlite',
]);

const ALLOWED_DERIVED_TABLES = new Set([
  'index_meta',
  'index_state',
  'index_fts',
  'index_fts_data',
  'index_fts_idx',
  'index_fts_content',
  'index_fts_docsize',
  'index_fts_config',
]);

const ALLOWED_DERIVED_INDEXES = new Set([
  'idx_meta_source_mtime',
  'idx_meta_source_updated',
]);

const REQUIRED_META_COLUMNS = ['doc_key', 'source', 'item_id', 'file_path', 'fts_rowid'];

/**
 * Probes whether the current Node.js runtime's built-in `node:sqlite` supports FTS5 + trigram.
 * @returns {{ ok: boolean, sqlite: boolean, fts5: boolean, error: string | null }}
 */
export function probeSqliteFts5() {
  let db = null;
  let sqliteReady = false;
  try {
    db = new DatabaseSync(':memory:');
    sqliteReady = true;
    db.exec("CREATE VIRTUAL TABLE _probe_fts USING fts5(body, tokenize = 'trigram')");
    return { ok: true, sqlite: true, fts5: true, error: null };
  } catch (err) {
    const msg = redactText(err instanceof Error ? err.message : String(err));
    return { ok: false, sqlite: sqliteReady, fts5: false, error: msg };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function escapeRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function makeSnippet(text, query, ctx = 95) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  if (!query) return flat.slice(0, ctx * 2);
  const pattern = query.trim().split(/\s+/).filter(Boolean).map(escapeRx).join('|');
  if (!pattern) return flat.slice(0, ctx * 2);
  const m = new RegExp(pattern, 'i').exec(flat);
  if (!m) return flat.slice(0, ctx * 2);
  const start = Math.max(0, m.index - ctx);
  const end = Math.min(flat.length, m.index + m[0].length + ctx);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

function canUseTrigramFts(tokens) {
  return tokens.length > 0 && tokens.every(tok => [...tok].length >= 3);
}

function buildTrigramMatchExpr(tokens, role = '') {
  return tokens
    .map(tok => {
      const q = `"${tok.replace(/"/g, '""')}"`;
      if (role === 'user') return `({title user_text} : ${q})`;
      if (role === 'assistant') return `(assistant_text : ${q})`;
      return q;
    })
    .join(' AND ');
}

function canonicalOrResolvedPath(rawPath) {
  const s = String(rawPath || '');
  if (!s) return '';
  try {
    return normalizeWindowsDriveLetter(resolveCanonicalPath(s));
  } catch {
    return normalizeWindowsDriveLetter(path.resolve(s));
  }
}

function resolveTargetWithExistingAncestor(rawPath) {
  const abs = path.resolve(String(rawPath || ''));
  try {
    return normalizeWindowsDriveLetter(resolveCanonicalPath(abs));
  } catch {}
  let cur = abs;
  const tail = [];
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
    try {
      const realAncestor = resolveCanonicalPath(cur);
      return normalizeWindowsDriveLetter(path.join(realAncestor, ...tail));
    } catch {}
  }
  return normalizeWindowsDriveLetter(abs);
}

function resolveSymlinkTargetPath(rawPath) {
  let cur = path.resolve(String(rawPath || ''));
  for (let hop = 0; hop < 32; hop++) {
    try {
      return normalizeWindowsDriveLetter(resolveCanonicalPath(cur));
    } catch {}
    let lst = null;
    try {
      lst = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (!lst.isSymbolicLink()) break;
    let linkTarget = '';
    try {
      linkTarget = fs.readlinkSync(cur);
    } catch {
      break;
    }
    if (!linkTarget) break;
    if (path.isAbsolute(linkTarget)) {
      cur = path.resolve(linkTarget);
    } else {
      // Resolve parent directory symlinks BEFORE applying relative `..` segments to match POSIX kernel namei traversal
      const resolvedParent = resolveTargetWithExistingAncestor(path.dirname(cur));
      cur = path.resolve(resolvedParent, linkTarget);
    }
  }
  return resolveTargetWithExistingAncestor(cur);
}

function countOpenFdsForInode(dev, ino) {
  let entries;
  try {
    entries = fs.readdirSync('/proc/self/fd');
  } catch {
    return null; // Non-procfs platform (macOS / Windows)
  }
  let count = 0;
  for (const name of entries) {
    try {
      const st = fs.statSync(`/proc/self/fd/${name}`);
      if (st.dev === dev && st.ino === ino) count++;
    } catch {}
  }
  return count;
}

function snapshotAncestorDirs(targetFile) {
  const snaps = [];
  let cur = path.dirname(path.resolve(targetFile));
  let isImmediateDir = true;
  while (true) {
    const lst = fs.lstatSync(cur, { bigint: true });
    const st = lst.isSymbolicLink() ? fs.statSync(cur, { bigint: true }) : lst;
    snaps.push({ dir: cur, isImmediateDir, ldev: lst.dev, lino: lst.ino, lctimeNs: lst.ctimeNs, sdev: st.dev, sino: st.ino });
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
    isImmediateDir = false;
  }
  return snaps;
}

function ancestorsUnchanged(snaps, checkImmediateCtime = false) {
  for (const s of snaps) {
    const lst = fs.lstatSync(s.dir, { bigint: true });
    const st = lst.isSymbolicLink() ? fs.statSync(s.dir, { bigint: true }) : lst;
    if (lst.dev !== s.ldev || lst.ino !== s.lino || st.dev !== s.sdev || st.ino !== s.sino) {
      return false;
    }
    if (s.isImmediateDir && checkImmediateCtime && lst.ctimeNs !== s.lctimeNs) {
      return false;
    }
  }
  return true;
}

function isConfirmedCorruptSqliteError(err) {
  const code = typeof err?.errcode === 'number' ? (err.errcode & 0xff) : null;
  if (code === 11 || code === 26) return true; // SQLITE_CORRUPT (11), SQLITE_NOTADB (26)
  const raw = err instanceof Error ? err.message : String(err);
  return /database disk image is malformed|file is not a database|malformed database schema/i.test(raw);
}

function markerPathFor(absTarget) {
  return `${absTarget}${OWNERSHIP_MARKER_SUFFIX}`;
}

function isDefaultDedicatedCachePath(absTarget) {
  const defaultCacheDir = resolveTargetWithExistingAncestor(
    path.join(os.homedir(), '.cache', 'agent-archive-viewer'),
  );
  const canTarget = resolveTargetWithExistingAncestor(absTarget);
  return isPathWithinRoot(canTarget, defaultCacheDir);
}

function readValidMarkerInfo(absTarget) {
  const marker = markerPathFor(absTarget);
  let fd = null;
  try {
    const preLst = fs.lstatSync(marker);
    if (!preLst.isFile() || preLst.isSymbolicLink() || preLst.nlink !== 1 || preLst.size <= 0 || preLst.size > 4096) {
      return null;
    }
    fd = fs.openSync(marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const fst = fs.fstatSync(fd);
    if (
      !fst.isFile() ||
      fst.nlink !== 1 ||
      fst.size <= 0 ||
      fst.size > 4096 ||
      fst.dev !== preLst.dev ||
      fst.ino !== preLst.ino
    ) {
      return null;
    }
    const rawBuf = Buffer.alloc(fst.size);
    const bytesRead = fs.readSync(fd, rawBuf, 0, fst.size, 0);
    const parsed = JSON.parse(rawBuf.subarray(0, bytesRead).toString('utf8'));
    if (
      parsed?.magic !== OWNERSHIP_MAGIC ||
      parsed?.targetBase !== path.basename(absTarget) ||
      !Number.isInteger(parsed.dev) ||
      !Number.isInteger(parsed.ino) ||
      !(parsed.ino > 0)
    ) {
      return null;
    }
    return { parsed, markerStat: { dev: fst.dev, ino: fst.ino } };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function hasValidOwnershipMarker(absTarget, targetStat = undefined) {
  const info = readValidMarkerInfo(absTarget);
  if (!info) return false;
  let st = targetStat;
  if (st === undefined) {
    try {
      const lst = fs.lstatSync(absTarget);
      if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1) return false;
      st = lst;
    } catch (err) {
      if (err?.code === 'ENOENT') st = null;
      else return false;
    }
  }
  if (st) {
    return info.parsed.dev === st.dev && info.parsed.ino === st.ino;
  }
  return true;
}

function writeOwnershipMarker(absTarget, expectedIdentity = null) {
  let targetStat = null;
  try {
    targetStat = fs.lstatSync(absTarget);
  } catch {
    return;
  }
  if (!targetStat.isFile() || targetStat.isSymbolicLink() || targetStat.nlink !== 1 || !(targetStat.ino > 0)) return;
  if (
    expectedIdentity &&
    (targetStat.dev !== expectedIdentity.dev || targetStat.ino !== expectedIdentity.ino)
  ) {
    return;
  }

  const marker = markerPathFor(absTarget);
  const payloadBuf = Buffer.from(
    JSON.stringify({
      magic: OWNERSHIP_MAGIC,
      targetBase: path.basename(absTarget),
      dev: targetStat.dev,
      ino: targetStat.ino,
    }) + '\n',
    'utf8',
  );

  // Fast path: atomic exclusive creation when no marker exists yet (zero overwrite risk)
  try {
    const createFd = fs.openSync(marker, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      const cfst = fs.fstatSync(createFd);
      if (cfst.isFile() && cfst.nlink === 1) {
        fs.writeSync(createFd, payloadBuf, 0, payloadBuf.length, 0);
        try { fs.fchmodSync(createFd, 0o600); } catch {}
      }
    } finally {
      try { fs.closeSync(createFd); } catch {}
    }
    return;
  } catch (err) {
    if (err?.code !== 'EEXIST') return;
  }

  // Update path: pin open file descriptor via O_RDWR | O_NOFOLLOW, require nlink === 1 (rejecting
  // both unlinked 0-link descriptors and hard links), verify existing marker magic on that exact
  // inode before mutating in place, and never call renameSync over a substituted path.
  let fd = null;
  try {
    const preLst = fs.lstatSync(marker);
    if (!preLst.isFile() || preLst.isSymbolicLink() || preLst.nlink !== 1 || preLst.size <= 0 || preLst.size > 4096) {
      return;
    }
    fd = fs.openSync(marker, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
    const fst = fs.fstatSync(fd);
    if (
      !fst.isFile() ||
      fst.nlink !== 1 ||
      fst.size <= 0 ||
      fst.size > 4096 ||
      fst.dev !== preLst.dev ||
      fst.ino !== preLst.ino
    ) {
      return;
    }
    const rawBuf = Buffer.alloc(fst.size);
    const bytesRead = fs.readSync(fd, rawBuf, 0, fst.size, 0);
    const parsed = JSON.parse(rawBuf.subarray(0, bytesRead).toString('utf8'));
    if (parsed?.magic !== OWNERSHIP_MAGIC || parsed?.targetBase !== path.basename(absTarget)) {
      return;
    }
    if (parsed.dev === targetStat.dev && parsed.ino === targetStat.ino) {
      return;
    }
    const recheckFst = fs.fstatSync(fd);
    if (recheckFst.nlink !== 1) return;
    fs.writeSync(fd, payloadBuf, 0, payloadBuf.length, 0);
    fs.ftruncateSync(fd, payloadBuf.length);
    try { fs.fchmodSync(fd, 0o600); } catch {}
  } catch {
    // Leave unrecognized or concurrently substituted file untouched
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function collectProtectedSourceInodes(config, extraForbiddenPaths = []) {
  const protectedFiles = [
    config?.sources?.t3?.dbPath || '',
    path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite'),
    ...(config?.sources?.dsh?.root
      ? [
          path.join(config.sources.dsh.root, 'state', '.dsh', 'session-query.sqlite'),
          path.join(config.sources.dsh.root, 'cold-vault', 'cold-catalog.sqlite'),
        ]
      : []),
    ...(Array.isArray(extraForbiddenPaths) ? extraForbiddenPaths : []),
  ].filter(Boolean);

  const inodes = new Set();
  for (const base of protectedFiles) {
    const abs = path.resolve(base);
    const can = resolveSymlinkTargetPath(abs);
    for (const rootBase of new Set([abs, can])) {
      for (const cand of [rootBase, `${rootBase}-wal`, `${rootBase}-shm`, `${rootBase}-journal`, markerPathFor(rootBase)]) {
        try {
          const st = fs.statSync(cand);
          if (st.ino > 0) {
            inodes.add(`${st.dev}:${st.ino}`);
          }
        } catch {}
      }
    }
  }
  return inodes;
}

/**
 * Inspects an existing file to verify positive derived-index ownership:
 * - For readable SQLite databases: every table/index must belong to the derived index allowlist,
 *   zero views/triggers may exist, and `index_meta` must be a real table with required columns.
 * - For corrupted / non-SQLite files: allowed ONLY for destructive cleanup/self-heal when
 *   a verified `.aav-cache-meta` ownership marker exists or the file resides inside the default
 *   dedicated `~/.cache/agent-archive-viewer/` directory.
 */
function verifyDerivedDbOwnership(absTarget, { allowCorruptWithProof = false } = {}) {
  let st = null;
  try {
    st = fs.lstatSync(absTarget);
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, verifiedSchema: false, stat: null };
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error('Refusing to operate on symbolic link index path');
  }
  if (!st.isFile()) {
    throw new Error('Target index path is not a regular file');
  }
  if (st.nlink > 1) {
    throw new Error('Refusing to operate on hard-linked index file');
  }
  const targetStat = { dev: st.dev, ino: st.ino };
  if (st.size === 0) {
    return { exists: true, verifiedSchema: false, stat: targetStat };
  }

  let probeDb = null;
  try {
    probeDb = new DatabaseSync(absTarget, { open: true, readOnly: true });
    try { probeDb.exec('PRAGMA query_only = ON'); } catch {}
    const objects = probeDb
      .prepare("SELECT name, type, sql FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'")
      .all();
    if (objects.length === 0) {
      return { exists: true, verifiedSchema: false, stat: targetStat };
    }
    let hasMetaTable = false;
    let hasFtsTable = false;
    let ftsSql = '';
    for (const obj of objects) {
      const name = String(obj.name || '');
      const type = String(obj.type || '');
      if (type === 'table') {
        if (!ALLOWED_DERIVED_TABLES.has(name)) {
          throw new Error(`Refusing to modify foreign SQLite database (unexpected table "${name}")`);
        }
        if (name === 'index_meta') hasMetaTable = true;
        if (name === 'index_fts') {
          hasFtsTable = true;
          ftsSql = String(obj.sql || '');
        }
      } else if (type === 'index') {
        if (!ALLOWED_DERIVED_INDEXES.has(name)) {
          throw new Error(`Refusing to modify foreign SQLite database (unexpected index "${name}")`);
        }
      } else {
        throw new Error(`Refusing to modify foreign SQLite database (unexpected ${type} "${name}")`);
      }
    }
    if (!hasMetaTable) {
      throw new Error('Refusing to modify foreign SQLite database (missing derived index_meta table)');
    }
    if (!hasFtsTable && !hasValidOwnershipMarker(absTarget, st)) {
      throw new Error('Refusing to modify foreign SQLite database (missing derived index_fts virtual table)');
    }
    if (hasFtsTable && !ftsSql.toLowerCase().includes('using fts5')) {
      throw new Error('Refusing to modify foreign SQLite database (index_fts is not an FTS5 virtual table)');
    }
    const metaCols = new Set(
      probeDb.prepare("PRAGMA table_info('index_meta')").all().map(c => String(c.name || '')),
    );
    for (const reqCol of REQUIRED_META_COLUMNS) {
      if (!metaCols.has(reqCol)) {
        throw new Error(`Refusing to modify foreign SQLite database (index_meta missing column "${reqCol}")`);
      }
    }
    // Also probe FTS shadow integrity if index_fts is present so corrupt FTS pages can self-heal
    if (hasFtsTable) {
      probeDb.prepare('SELECT rowid FROM index_fts LIMIT 1').get();
    }
    return { exists: true, verifiedSchema: true, stat: targetStat };
  } catch (err) {
    if (isConfirmedCorruptSqliteError(err)) {
      if (err && typeof err === 'object') {
        err._targetIdentity = targetStat;
      }
      if (allowCorruptWithProof && (hasValidOwnershipMarker(absTarget, st) || isDefaultDedicatedCachePath(absTarget))) {
        return { exists: true, verifiedSchema: false, corruptOwned: true, stat: targetStat };
      }
      if (!allowCorruptWithProof) {
        throw err;
      }
      throw new Error(
        'Refusing to overwrite or delete unrecognized non-SQLite/corrupt file without derived-cache ownership marker',
      );
    }
    throw err;
  } finally {
    if (probeDb) {
      try { probeDb.close(); } catch {}
    }
  }
}

function validateDerivedIndexDbPathDetailed(
  targetDbPath,
  {
    config = null,
    extraForbiddenPaths = [],
    checkForeignSchema = true,
    allowCorruptWithProof = false,
    requireOwnershipIfExists = false,
  } = {},
) {
  if (typeof targetDbPath !== 'string' || targetDbPath.length === 0 || targetDbPath.trim().length === 0 || targetDbPath === ':memory:') {
    throw new Error('Missing derived local SQLite index path (configure indexDbPath or pass --index-db <path>)');
  }
  const absTarget = path.resolve(targetDbPath);
  const canTargetForName = resolveSymlinkTargetPath(absTarget);
  for (const checkPath of [absTarget, canTargetForName]) {
    const baseLower = path.basename(checkPath).trim().toLowerCase();
    const strippedBase = baseLower.replace(/(?:-wal|-shm|-journal|\.aav-cache-meta)$/, '');
    if (RESERVED_SOURCE_DB_NAMES.has(baseLower) || RESERVED_SOURCE_DB_NAMES.has(strippedBase)) {
      throw new Error(`Refusing to operate on reserved source database filename: ${path.basename(checkPath)}`);
    }
  }

  const protectedInodes = collectProtectedSourceInodes(config, extraForbiddenPaths);
  const affectedCandidates = [
    absTarget,
    `${absTarget}-wal`,
    `${absTarget}-shm`,
    `${absTarget}-journal`,
    markerPathFor(absTarget),
  ];

  const candidateIdentities = new Map();
  for (const candidate of affectedCandidates) {
    let lst = null;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        candidateIdentities.set(candidate, null);
        continue;
      }
      throw new Error(`Unable to inspect index path (${err?.code || 'stat error'})`);
    }
    if (lst.isSymbolicLink()) {
      throw new Error('Refusing to operate on symbolic link index path');
    }
    if (lst.isDirectory()) {
      throw new Error('Target index path is a directory, not a derived SQLite file');
    }
    if (lst.isFile() && lst.nlink > 1) {
      throw new Error('Refusing to operate on hard-linked index file');
    }
    if (lst.ino > 0 && protectedInodes.has(`${lst.dev}:${lst.ino}`)) {
      throw new Error('Refusing to operate on file hard-linked to a protected source database');
    }
    candidateIdentities.set(candidate, lst.ino > 0 ? { dev: lst.dev, ino: lst.ino } : null);
  }

  const canonicalTarget = resolveSymlinkTargetPath(absTarget);
  const normAbsTarget = normalizeWindowsDriveLetter(absTarget);
  const isWin = process.platform === 'win32';
  const samePath = (a, b) => {
    if (!a || !b) return false;
    return isWin ? a.toLowerCase() === b.toLowerCase() : a === b;
  };

  const dshRoot = config?.sources?.dsh?.root ? String(config.sources.dsh.root) : '';
  const protectedBasePaths = [
    config?.sources?.t3?.dbPath || '',
    path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite'),
    ...(dshRoot.trim()
      ? [
          path.join(dshRoot, 'state', '.dsh', 'session-query.sqlite'),
          path.join(dshRoot, 'cold-vault', 'cold-catalog.sqlite'),
        ]
      : []),
    ...(Array.isArray(extraForbiddenPaths) ? extraForbiddenPaths : []),
  ].filter(Boolean);

  const expandedForbidden = [];
  for (const baseFp of protectedBasePaths) {
    const absFp = path.resolve(baseFp);
    const resolvedBaseFp = resolveSymlinkTargetPath(absFp);
    for (const rootBase of new Set([absFp, resolvedBaseFp])) {
      for (const variant of [rootBase, `${rootBase}-wal`, `${rootBase}-shm`, `${rootBase}-journal`, markerPathFor(rootBase)]) {
        expandedForbidden.push({
          can: resolveSymlinkTargetPath(variant),
          abs: normalizeWindowsDriveLetter(path.resolve(variant)),
        });
      }
    }
  }

  for (const cand of affectedCandidates) {
    const canCand = resolveSymlinkTargetPath(cand);
    const absCand = normalizeWindowsDriveLetter(path.resolve(cand));
    for (const fb of expandedForbidden) {
      if (
        samePath(canCand, fb.can) ||
        samePath(canCand, fb.abs) ||
        samePath(absCand, fb.can) ||
        samePath(absCand, fb.abs)
      ) {
        throw new Error('Refusing to operate on configured source database or its sidecars');
      }
    }
  }

  if (dshRoot.trim()) {
    const canDsh = resolveSymlinkTargetPath(dshRoot);
    const absDsh = normalizeWindowsDriveLetter(path.resolve(dshRoot));
    if (
      isPathWithinRoot(canonicalTarget, canDsh) ||
      isPathWithinRoot(normAbsTarget, absDsh)
    ) {
      throw new Error('Refusing to operate on path inside configured DSH source root');
    }
  }

  let ownership = null;
  if (checkForeignSchema) {
    ownership = verifyDerivedDbOwnership(absTarget, { allowCorruptWithProof });
    if (
      requireOwnershipIfExists &&
      ownership.exists &&
      !ownership.verifiedSchema &&
      !ownership.corruptOwned &&
      !hasValidOwnershipMarker(absTarget, ownership.stat) &&
      !isDefaultDedicatedCachePath(absTarget)
    ) {
      throw new Error(
        'Refusing to modify or delete unrecognized file without positive derived-cache ownership proof',
      );
    }
    if (ownership.exists && ownership.stat) {
      const preId = candidateIdentities.get(absTarget);
      if (preId && (preId.dev !== ownership.stat.dev || preId.ino !== ownership.stat.ino)) {
        throw new Error('Refusing to operate on index file whose inode changed during validation');
      }
      candidateIdentities.set(absTarget, ownership.stat);
    } else if (!ownership.exists) {
      candidateIdentities.set(absTarget, null);
    }
  }

  const markerInfo = readValidMarkerInfo(absTarget);
  return {
    absTarget,
    targetIdentity: ownership ? (ownership.exists ? ownership.stat : null) : (candidateIdentities.get(absTarget) || null),
    markerIdentity: markerInfo?.markerStat || null,
    candidateIdentities,
  };
}

/**
 * Validates that `targetDbPath` is a safe derived cache file path — never a symlink,
 * hardlink to a source DB, directory, `sources.t3.dbPath`, `sources.dsh` source database, or foreign SQLite DB.
 * Uses the exact untrimmed path string so validation and `DatabaseSync` open can never diverge.
 * @param {string} targetDbPath
 * @param {{
 *   config?: any,
 *   extraForbiddenPaths?: string[],
 *   checkForeignSchema?: boolean,
 *   allowCorruptWithProof?: boolean,
 *   requireOwnershipIfExists?: boolean,
 * }} [opts]
 * @returns {string} Resolved absolute path
 */
export function validateDerivedIndexDbPath(targetDbPath, opts = {}) {
  return validateDerivedIndexDbPathDetailed(targetDbPath, opts).absTarget;
}

/**
 * Safely removes derived index SQLite file and `-wal`/`-shm`/`-journal` sidecars after positive ownership validation.
 * @param {string} targetDbPath
 * @param {{ config?: any, extraForbiddenPaths?: string[], removeMarker?: boolean, expectedTargetIdentity?: { dev: number, ino: number } | null }} [opts]
 * @returns {{ absPath: string, removedFiles: string[] }}
 */
export function removeDerivedIndexFiles(
  targetDbPath,
  { removeMarker = false, expectedTargetIdentity = null, ...opts } = {},
) {
  const { absTarget, targetIdentity, markerIdentity, candidateIdentities } = validateDerivedIndexDbPathDetailed(
    targetDbPath,
    {
      ...opts,
      checkForeignSchema: true,
      allowCorruptWithProof: true,
      requireOwnershipIfExists: true,
    },
  );
  if (expectedTargetIdentity) {
    if (
      targetIdentity &&
      (targetIdentity.dev !== expectedTargetIdentity.dev || targetIdentity.ino !== expectedTargetIdentity.ino)
    ) {
      throw new Error('Refusing to unlink replaced file whose inode changed since corruption detection');
    }
  }
  if (!targetIdentity && !markerIdentity && !isDefaultDedicatedCachePath(absTarget)) {
    return { absPath: absTarget, removedFiles: [] };
  }
  const markerFp = markerPathFor(absTarget);
  const removedFiles = [];
  const targets = [
    absTarget,
    `${absTarget}-wal`,
    `${absTarget}-shm`,
    `${absTarget}-journal`,
    ...(removeMarker ? [markerFp] : []),
  ];
  for (const fp of targets) {
    const expectedId =
      fp === absTarget
        ? targetIdentity
        : fp === markerFp
          ? markerIdentity
          : (candidateIdentities.get(fp) ?? null);
    let pinFd = null;
    try {
      const parentPre = fs.statSync(path.dirname(fp));
      const lst = fs.lstatSync(fp, { bigint: true });
      if (lst.isSymbolicLink() || lst.isDirectory() || !lst.isFile() || lst.nlink !== 1n) {
        throw new Error('Refusing to unlink symbolic link, hard-linked file, or directory sidecar');
      }
      if (!expectedId) {
        throw new Error('Refusing to unlink file created concurrently after ownership validation');
      }
      if (Number(lst.dev) !== expectedId.dev || Number(lst.ino) !== expectedId.ino) {
        throw new Error('Refusing to unlink substituted file whose inode changed after ownership validation');
      }
      // Note: POSIX/Linux provides no descriptor-based `funlink(fd)` syscall (`unlink(2)` is pathname-addressed).
      // Pinning the verified inode via O_RDONLY | O_NOFOLLOW + verifying parent canonical stability & ctimeNs
      // bounds the check to the single kernel `unlink(2)` call.
      pinFd = fs.openSync(fp, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const fst = fs.fstatSync(pinFd, { bigint: true });
      if (
        !fst.isFile() ||
        fst.nlink !== 1n ||
        fst.dev !== lst.dev ||
        fst.ino !== lst.ino ||
        fst.ctimeNs !== lst.ctimeNs
      ) {
        throw new Error('Refusing to unlink file whose link state changed before removal');
      }
      const parentDir = path.dirname(fp);
      const parentPost = fs.statSync(parentDir);
      if (parentPost.dev !== parentPre.dev || parentPost.ino !== parentPre.ino) {
        throw new Error('Refusing to unlink inside directory whose target changed before removal');
      }
      if (process.platform === 'win32') {
        fs.closeSync(pinFd);
        pinFd = null;
      }
      fs.unlinkSync(fp);
      removedFiles.push(path.basename(fp));
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    } finally {
      if (pinFd !== null) {
        try { fs.closeSync(pinFd); } catch {}
      }
    }
  }
  return { absPath: absTarget, removedFiles };
}

/**
 * Read-only inspection of on-disk derived index file sizes and metadata for CLI `index status`.
 * @param {string} targetDbPath
 * @param {{ config?: any }} [opts]
 */
export function inspectDerivedIndexStatus(targetDbPath, { config = null } = {}) {
  const ftsProbe = probeSqliteFts5();
  if (typeof targetDbPath !== 'string' || targetDbPath.length === 0 || targetDbPath.trim().length === 0) {
    return {
      ok: ftsProbe.ok,
      action: 'status',
      enabled: false,
      exists: false,
      available: false,
      dbPath: null,
      dbBytes: 0,
      walBytes: 0,
      shmBytes: 0,
      fts5Supported: ftsProbe.fts5,
      indexedDocs: 0,
      lastSyncAt: null,
      degradedReason: ftsProbe.ok ? null : ftsProbe.error,
    };
  }

  const absTarget = validateDerivedIndexDbPath(targetDbPath, { config, checkForeignSchema: false });
  const safeFileSize = fp => {
    try {
      const st = fs.lstatSync(fp);
      return st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  };
  const exists = fs.existsSync(absTarget);
  const dbBytes = safeFileSize(absTarget);
  const walBytes = safeFileSize(`${absTarget}-wal`);
  const shmBytes = safeFileSize(`${absTarget}-shm`);

  if (!exists) {
    return {
      ok: ftsProbe.ok,
      action: 'status',
      enabled: true,
      exists: false,
      available: ftsProbe.ok,
      dbPath: absTarget,
      dbBytes: 0,
      walBytes,
      shmBytes,
      fts5Supported: ftsProbe.fts5,
      indexedDocs: 0,
      lastSyncAt: null,
      degradedReason: ftsProbe.ok ? null : ftsProbe.error,
    };
  }

  let roDb = null;
  try {
    verifyDerivedDbOwnership(absTarget, { allowCorruptWithProof: false });
    roDb = new DatabaseSync(absTarget, { open: true, readOnly: true });
    try { roDb.exec('PRAGMA query_only = ON'); } catch {}
    const hasMeta = roDb
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'index_meta'")
      .get();
    const hasFts = roDb
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'index_fts'")
      .get();
    if (!hasMeta || !hasFts) {
      return {
        ok: false,
        action: 'status',
        enabled: true,
        exists: true,
        available: false,
        dbPath: absTarget,
        dbBytes,
        walBytes,
        shmBytes,
        fts5Supported: ftsProbe.fts5,
        indexedDocs: 0,
        lastSyncAt: null,
        degradedReason: 'Incomplete derived index schema (run `archive-viewer index rebuild`)',
      };
    }
    const cntRow = roDb.prepare('SELECT COUNT(*) AS cnt FROM index_meta').get();
    if (ftsProbe.ok) {
      roDb.prepare('SELECT rowid FROM index_fts LIMIT 1').get();
    }
    let lastSyncAt = null;
    const hasState = roDb
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'index_state'")
      .get();
    if (hasState) {
      const stRow = roDb.prepare("SELECT val FROM index_state WHERE key = 'last_sync_at'").get();
      if (stRow && typeof stRow.val === 'string' && stRow.val) lastSyncAt = stRow.val;
    }
    return {
      ok: ftsProbe.ok,
      action: 'status',
      enabled: true,
      exists: true,
      available: ftsProbe.ok,
      dbPath: absTarget,
      dbBytes,
      walBytes,
      shmBytes,
      fts5Supported: ftsProbe.fts5,
      indexedDocs: Number(cntRow?.cnt || 0),
      lastSyncAt,
      degradedReason: ftsProbe.ok ? null : ftsProbe.error,
    };
  } catch (err) {
    let msg = redactText(err instanceof Error ? err.message : String(err));
    msg = msg.split(absTarget).join('<index-db>').split(path.dirname(absTarget)).join('<index-dir>');
    return {
      ok: false,
      action: 'status',
      enabled: true,
      exists: true,
      available: false,
      dbPath: absTarget,
      dbBytes,
      walBytes,
      shmBytes,
      fts5Supported: ftsProbe.fts5,
      indexedDocs: 0,
      lastSyncAt: null,
      degradedReason: msg || 'Derived SQLite index unreadable',
    };
  } finally {
    if (roDb) {
      try { roDb.close(); } catch {}
    }
  }
}

function normalizeScopeRoots(scopeRoots = []) {
  if (!Array.isArray(scopeRoots) || scopeRoots.length === 0) return [];
  const out = [];
  for (const r of scopeRoots) {
    if (!r || typeof r !== 'string') continue;
    out.push(canonicalOrResolvedPath(r));
  }
  return [...new Set(out)].sort();
}

function rootPrefix(rt) {
  return rt.endsWith(path.sep) ? rt : rt + path.sep;
}

function computeRootKey(filePath, normRoots) {
  const target = normalizeWindowsDriveLetter(String(filePath || ''));
  let bestRoot = '';
  for (const rt of normRoots) {
    if (isPathWithinRoot(target, rt) && rt.length > bestRoot.length) {
      bestRoot = rt;
    }
  }
  const rawBasis = bestRoot || path.dirname(target) || 'global';
  const basis = normalizeWindowsDriveLetter(rawBasis);
  return crypto.createHash('sha1').update(basis).digest('hex').slice(0, 10);
}

function isWithinScopeRoots(filePath, normalizedRoots) {
  if (!normalizedRoots.length) return true;
  const target = String(filePath || '');
  return normalizedRoots.some(rt => isPathWithinRoot(target, rt));
}

function buildScopeSql(normRoots, col = 'm.file_path') {
  if (!normRoots.length) return { sql: '', params: [] };
  const clauses = [];
  const params = [];
  const isWin = process.platform === 'win32';
  for (const rt of normRoots) {
    const normRt = normalizeWindowsDriveLetter(rt);
    const prefix = rootPrefix(normRt);
    if (isWin && /^[A-Za-z]:/.test(normRt)) {
      const colExpr = `(upper(substr(${col}, 1, 2)) || substr(${col}, 3))`;
      clauses.push(`(${colExpr} = ? OR substr(${colExpr}, 1, length(?)) = ?)`);
      params.push(normRt, prefix, prefix);
    } else {
      clauses.push(`(${col} = ? OR substr(${col}, 1, length(?)) = ?)`);
      params.push(normRt, prefix, prefix);
    }
  }
  return { sql: `AND (${clauses.join(' OR ')})`, params };
}

function selectMetaByKeys(conn, docKeys, includeRowid = false) {
  const out = new Map();
  if (!docKeys.length) return out;
  const cols = includeRowid
    ? 'doc_key, file_path, mtime_ms, size_bytes, fts_rowid, is_truncated'
    : 'doc_key, file_path, mtime_ms, size_bytes, is_truncated';
  for (let i = 0; i < docKeys.length; i += SQL_IN_CHUNK_SIZE) {
    const slice = docKeys.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = slice.map(() => '?').join(', ');
    const rows = conn
      .prepare(`SELECT ${cols} FROM index_meta WHERE doc_key IN (${placeholders})`)
      .all(...slice);
    for (const r of rows) {
      out.set(r.doc_key, r);
    }
  }
  return out;
}

/**
 * Creates a derived incremental SQLite FTS5 trigram index instance.
 * @param {{
 *   dbPath?: string,
 *   batchSize?: number,
 *   walCheckpointThreshold?: number,
 *   protectedPaths?: string[],
 *   config?: any,
 * }} [opts]
 */
export function createLocalSearchIndex({
  dbPath = '',
  batchSize = DEFAULT_SYNC_BATCH_SIZE,
  walCheckpointThreshold = DEFAULT_WAL_CHECKPOINT_THRESHOLD,
  protectedPaths = [],
  config = null,
} = {}) {
  if (typeof dbPath !== 'string' || dbPath.length === 0 || dbPath.trim().length === 0) return null;

  const effectiveDbPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
  const effectiveBatchSize = Math.max(1, Math.min(1000, Math.trunc(Number(batchSize) || DEFAULT_SYNC_BATCH_SIZE)));
  const effectiveWalThreshold = Math.max(1, Math.trunc(Number(walCheckpointThreshold) || DEFAULT_WAL_CHECKPOINT_THRESHOLD));

  let db = null;
  let openedDbIdentity = null;
  let closed = false;
  let unavailable = false;
  let initError = null;
  let globalSyncError = null;
  let searchError = null;
  const sourceSyncErrors = new Map();
  let fts5Supported = null;
  let lastSyncAt = null;
  let lastRecovery = null;
  const sourceStats = new Map();

  function firstSourceSyncError() {
    for (const errMsg of sourceSyncErrors.values()) {
      if (errMsg) return errMsg;
    }
    return null;
  }

  function getDegradedReason() {
    return initError || globalSyncError || firstSourceSyncError() || searchError || null;
  }

  function sanitizeIndexError(err) {
    let msg = err instanceof Error ? err.message : String(err);
    if (effectiveDbPath && effectiveDbPath !== ':memory:') {
      const dir = path.dirname(effectiveDbPath);
      msg = msg.split(effectiveDbPath).join('<index-db>');
      msg = msg.split(dir).join('<index-dir>');
      if (dbPath !== effectiveDbPath) msg = msg.split(dbPath).join('<index-db>');
    }
    return redactText(msg) || 'SQLite local index unavailable';
  }

  function handleDbRuntimeError(err, stage = 'sync', sourceId = '') {
    const msg = sanitizeIndexError(err);
    if (stage === 'search') searchError = msg;
    else if (stage === 'init') initError = msg;
    else if (sourceId) sourceSyncErrors.set(String(sourceId), msg);
    else globalSyncError = msg;
    if (/fts5|no such module/i.test(msg)) {
      fts5Supported = false;
      unavailable = true;
    }
    const code = typeof err?.errcode === 'number' ? (err.errcode & 0xff) : null;
    const isFatal =
      unavailable ||
      (code !== null && [8, 10, 11, 13, 14, 26].includes(code)) ||
      /readonly|malformed|corrupt|not a database|notadb|unable to open|disk i\/o|database or disk is full/i.test(msg);
    if (isFatal) {
      unavailable = true;
      initError = initError || msg;
      if (db) {
        try { db.close(); } catch {}
        db = null;
        openedDbIdentity = null;
      }
    }
    return msg;
  }

  function attemptCorruptSelfHeal(err, stage) {
    if (closed || !effectiveDbPath || effectiveDbPath === ':memory:') return false;
    const expectedTargetIdentity = err?._targetIdentity || openedDbIdentity || null;
    if (db) {
      try { db.close(); } catch {}
      db = null;
      openedDbIdentity = null;
    }
    if (!expectedTargetIdentity) return false;
    try {
      removeDerivedIndexFiles(effectiveDbPath, {
        config,
        extraForbiddenPaths: protectedPaths,
        removeMarker: false,
        expectedTargetIdentity,
      });
    } catch {
      return false;
    }
    lastRecovery = {
      at: new Date().toISOString(),
      stage,
      reason: sanitizeIndexError(err),
    };
    unavailable = false;
    initError = null;
    globalSyncError = null;
    searchError = null;
    sourceSyncErrors.clear();
    sourceStats.clear();
    lastSyncAt = null;
    const rebuilt = ensureDb({ allowSelfHeal: false });
    return Boolean(rebuilt);
  }

  function ensureDb({ allowSelfHeal = true } = {}) {
    if (closed || unavailable) return null;
    if (db) return db;
    try {
      let preOpenIdentity = null;
      let pinFd = null;
      try {
        if (effectiveDbPath !== ':memory:') {
          const validated = validateDerivedIndexDbPathDetailed(effectiveDbPath, {
            config,
            extraForbiddenPaths: protectedPaths,
            checkForeignSchema: true,
            allowCorruptWithProof: false,
            requireOwnershipIfExists: true,
          });
          preOpenIdentity = validated.targetIdentity;
          const dir = path.dirname(effectiveDbPath);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

          const existedBeforeOpen = Boolean(preOpenIdentity);
          // If target did not exist during validation, pre-create it exclusively with O_CREAT | O_EXCL
          // so we prove we own the exact zero-byte inode before SQLite opens it (or re-validate on EEXIST).
          let freshZeroByte = false;
          if (!preOpenIdentity) {
            try {
              const createFd = fs.openSync(
                effectiveDbPath,
                fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
                0o600,
              );
              try {
                const cst = fs.fstatSync(createFd);
                if (!cst.isFile() || cst.nlink !== 1 || !(cst.ino > 0)) {
                  throw new Error('Exclusively created index file failed regular single-link check');
                }
                preOpenIdentity = { dev: cst.dev, ino: cst.ino };
                freshZeroByte = true;
                try { fs.fchmodSync(createFd, 0o600); } catch {}
              } finally {
                try { fs.closeSync(createFd); } catch {}
              }
              writeOwnershipMarker(effectiveDbPath, preOpenIdentity);
            } catch (createErr) {
              if (createErr?.code !== 'EEXIST') throw createErr;
              const reval = validateDerivedIndexDbPathDetailed(effectiveDbPath, {
                config,
                extraForbiddenPaths: protectedPaths,
                checkForeignSchema: true,
                allowCorruptWithProof: false,
                requireOwnershipIfExists: true,
              });
              if (!reval.targetIdentity) {
                throw new Error('Target index file vanished concurrently during initialization');
              }
              preOpenIdentity = reval.targetIdentity;
            }
          }

          // Pin the verified target inode across `new DatabaseSync(effectiveDbPath)`, verify ancestor directory
          // chain stability (catching transient parent-directory swaps on non-procfs OSes), and on Linux (`/proc/self/fd`)
          // directly assert the process open-fd count on `(dev, ino)` increased by >= 1 after `DatabaseSync` open.
          pinFd = fs.openSync(effectiveDbPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          const beforeFst = fs.fstatSync(pinFd, { bigint: true });
          if (
            !beforeFst.isFile() ||
            beforeFst.nlink !== 1n ||
            Number(beforeFst.dev) !== preOpenIdentity.dev ||
            Number(beforeFst.ino) !== preOpenIdentity.ino
          ) {
            throw new Error('Refusing to open index database whose inode or link count changed before open');
          }
          const ancestorSnaps = snapshotAncestorDirs(effectiveDbPath);
          const fdCountBefore = countOpenFdsForInode(preOpenIdentity.dev, preOpenIdentity.ino);

          db = new DatabaseSync(effectiveDbPath);

          const fdCountAfter = fdCountBefore !== null ? countOpenFdsForInode(preOpenIdentity.dev, preOpenIdentity.ino) : null;
          const afterFst = fs.fstatSync(pinFd, { bigint: true });
          const postOpenLst = fs.lstatSync(effectiveDbPath, { bigint: true });
          if (
            postOpenLst.isSymbolicLink() ||
            !postOpenLst.isFile() ||
            postOpenLst.nlink !== 1n ||
            afterFst.nlink !== 1n ||
            postOpenLst.dev !== beforeFst.dev ||
            postOpenLst.ino !== beforeFst.ino ||
            afterFst.ctimeNs !== beforeFst.ctimeNs ||
            postOpenLst.ctimeNs !== beforeFst.ctimeNs ||
            !ancestorsUnchanged(ancestorSnaps, freshZeroByte && !existedBeforeOpen) ||
            (fdCountBefore !== null && (fdCountAfter === null || fdCountAfter < fdCountBefore + 1))
          ) {
            throw new Error('Refusing to operate on index database whose handle, pathname, or ancestor chain diverged during open');
          }
          openedDbIdentity = preOpenIdentity;
          db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
          `);
          if (freshZeroByte && fs.fstatSync(pinFd).size === 0) {
            throw new Error('Refusing to operate on index database handle that did not initialize pinned inode');
          }
        } else {
          db = new DatabaseSync(':memory:');
          db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA busy_timeout = 5000;
          `);
        }
      } finally {
        if (pinFd !== null) {
          try { fs.closeSync(pinFd); } catch {}
        }
      }

      const fastUv = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
      const fastMetaCols = fastUv >= 3 ? db.prepare("PRAGMA table_info('index_meta')").all() : [];
      const fastFtsCols = fastUv >= 3 ? db.prepare("PRAGMA table_info('index_fts')").all() : [];
      const fastStateCols = fastUv >= 3 ? db.prepare("PRAGMA table_info('index_state')").all() : [];
      const schemaReady =
        fastUv >= 3 &&
        fastMetaCols.some(c => c.name === 'updated_ms') &&
        fastMetaCols.some(c => c.name === 'is_truncated') &&
        fastFtsCols.some(c => c.name === 'doc_text') &&
        fastStateCols.some(c => c.name === 'key');

      if (!schemaReady) {
        db.exec('BEGIN IMMEDIATE');
        try {
          db.exec(`
            CREATE TABLE IF NOT EXISTS index_meta (
              doc_key TEXT PRIMARY KEY,
              source TEXT NOT NULL,
              item_id TEXT NOT NULL,
              file_path TEXT NOT NULL,
              mtime_ms INTEGER NOT NULL,
              updated_ms INTEGER NOT NULL DEFAULT 0,
              size_bytes INTEGER NOT NULL,
              title TEXT NOT NULL,
              group_name TEXT NOT NULL,
              workspace TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              fts_rowid INTEGER NOT NULL,
              is_truncated INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_meta_source_mtime ON index_meta(source, mtime_ms DESC);

            CREATE TABLE IF NOT EXISTS index_state (
              key TEXT PRIMARY KEY,
              val TEXT NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS index_fts USING fts5(
              title,
              user_text,
              assistant_text,
              doc_text,
              tokenize = 'trigram'
            );
          `);
          const ftsCols = db.prepare("PRAGMA table_info('index_fts')").all();
          if (ftsCols.length > 0 && !ftsCols.some(c => c.name === 'doc_text')) {
            db.exec(`
              DROP TABLE index_fts;
              DELETE FROM index_meta;
              CREATE VIRTUAL TABLE index_fts USING fts5(
                title,
                user_text,
                assistant_text,
                doc_text,
                tokenize = 'trigram'
              );
            `);
          }
          const metaCols = db.prepare("PRAGMA table_info('index_meta')").all();
          if (!metaCols.some(c => c.name === 'updated_ms')) {
            db.exec('ALTER TABLE index_meta ADD COLUMN updated_ms INTEGER NOT NULL DEFAULT 0');
          }
          const addedTruncatedCol = !metaCols.some(c => c.name === 'is_truncated');
          if (addedTruncatedCol) {
            db.exec('ALTER TABLE index_meta ADD COLUMN is_truncated INTEGER NOT NULL DEFAULT 0');
          }
          db.exec('CREATE INDEX IF NOT EXISTS idx_meta_source_updated ON index_meta(source, updated_ms DESC)');

          const uvRow = db.prepare('PRAGMA user_version').get();
          const currentUv = Number(uvRow?.user_version || 0);
          if (addedTruncatedCol || currentUv < 3) {
            // Rebuild legacy v0.3.0 / pre-v3 index rows cleanly so UTF-16 surrogate-pair
            // capped records get exact `is_truncated` flags and redacted metadata on next sync.
            db.exec("DELETE FROM index_fts; DELETE FROM index_meta; DELETE FROM index_state; PRAGMA user_version = 3;");
          }
          db.exec('COMMIT');
        } catch (migErr) {
          try { db.exec('ROLLBACK'); } catch {}
          throw migErr;
        }
      }

      if (effectiveDbPath !== ':memory:') {
        writeOwnershipMarker(effectiveDbPath, openedDbIdentity);
      }

      if (lastSyncAt === null) {
        try {
          const stRow = db.prepare("SELECT val FROM index_state WHERE key = 'last_sync_at'").get();
          if (stRow && typeof stRow.val === 'string' && stRow.val) {
            lastSyncAt = stRow.val;
          }
        } catch {}
      }

      fts5Supported = true;
      initError = null;
      return db;
    } catch (err) {
      if (allowSelfHeal && isConfirmedCorruptSqliteError(err)) {
        if (db) {
          try { db.close(); } catch {}
          db = null;
        }
        if (attemptCorruptSelfHeal(err, 'init')) {
          return db;
        }
        openedDbIdentity = null;
      }
      unavailable = true;
      initError = sanitizeIndexError(err);
      if (/fts5|no such module/i.test(initError)) {
        fts5Supported = false;
      }
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
      openedDbIdentity = null;
      return null;
    }
  }

  return {
    dbPath: effectiveDbPath,

    isAvailable() {
      return Boolean(ensureDb()) && !getDegradedReason();
    },

    checkpoint(mode = 'TRUNCATE') {
      if (effectiveDbPath === ':memory:') {
        return { ok: true, busy: false, walTruncated: true, logFrames: 0, checkpointedFrames: 0 };
      }
      const conn = ensureDb();
      if (!conn) return { ok: false, busy: false, walTruncated: false, error: getDegradedReason() };
      const safeMode = ['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(String(mode).toUpperCase())
        ? String(mode).toUpperCase()
        : 'TRUNCATE';
      try {
        const row = conn.prepare(`PRAGMA wal_checkpoint(${safeMode})`).get();
        const busy = Number(row?.busy || 0) !== 0;
        const logFrames = Number(row?.log ?? 0);
        const checkpointedFrames = Number(row?.checkpointed ?? 0);
        const fullyCheckpointed = !busy && logFrames >= 0 && (logFrames === 0 || checkpointedFrames >= logFrames);
        return {
          ok: fullyCheckpointed,
          busy,
          walTruncated: safeMode === 'TRUNCATE' ? fullyCheckpointed : false,
          logFrames,
          checkpointedFrames,
          ...(busy ? { warning: 'WAL checkpoint deferred by active concurrent reader' } : {}),
        };
      } catch (err) {
        return { ok: false, busy: false, walTruncated: false, error: sanitizeIndexError(err) };
      }
    },

    vacuum() {
      const conn = ensureDb();
      if (!conn) {
        return { ok: false, error: getDegradedReason() || 'SQLite local index unavailable' };
      }
      try {
        let cpBefore = { ok: true, busy: false, walTruncated: true };
        if (effectiveDbPath !== ':memory:') {
          cpBefore = this.checkpoint('TRUNCATE');
          if (cpBefore.error) return { ok: false, error: cpBefore.error };
        }
        conn.exec('VACUUM');
        let cpAfter = { ok: true, busy: false, walTruncated: true };
        if (effectiveDbPath !== ':memory:') {
          cpAfter = this.checkpoint('TRUNCATE');
          if (cpAfter.error) return { ok: false, error: cpAfter.error };
        }
        const checkpointBusy = Boolean(cpBefore.busy || cpAfter.busy);
        return {
          ok: true,
          checkpointBusy,
          walTruncated: effectiveDbPath === ':memory:' ? true : Boolean(cpAfter.walTruncated && !checkpointBusy),
        };
      } catch (err) {
        const msg = handleDbRuntimeError(err, 'sync');
        return { ok: false, error: msg };
      }
    },

    lookupCandidatePaths(sourceId, itemId, { scopeRoots = [] } = {}) {
      const conn = ensureDb();
      if (!conn || !itemId) return [];
      const normRoots = normalizeScopeRoots(scopeRoots);
      try {
        const rows = conn
          .prepare('SELECT file_path FROM index_meta WHERE source = ? AND item_id = ? LIMIT 20')
          .all(String(sourceId || ''), String(itemId));
        return rows
          .map(r => String(r.file_path || ''))
          .filter(fp => fp && isWithinScopeRoots(fp, normRoots));
      } catch {
        return [];
      }
    },

    syncSource(sourceId, catalogItems, extractMessagesFn, { scopeRoots = [], skippedPaths = [], _healedRetry = false } = {}) {
      const conn = ensureDb();
      if (!conn || !Array.isArray(catalogItems)) {
        return { available: false, reason: getDegradedReason(), synced: 0, skipped: 0, skippedIds: [], truncatedIds: [], total: 0 };
      }

      const srcKey = String(sourceId || '__global__');
      const normRoots = normalizeScopeRoots(scopeRoots);
      const skippedInfoByPath = new Map();
      if (Array.isArray(skippedPaths)) {
        for (const sp of skippedPaths) {
          const isExplicitString = typeof sp === 'string';
          const rawFp = isExplicitString ? sp : sp?.filePath;
          if (!rawFp || typeof rawFp !== 'string') continue;
          const normFp = canonicalOrResolvedPath(rawFp);
          if (!normFp) continue;
          const hasFiniteMtime =
            !isExplicitString &&
            sp !== null &&
            typeof sp === 'object' &&
            typeof sp.mtimeMs === 'number' &&
            Number.isFinite(sp.mtimeMs);
          const skipMtime = hasFiniteMtime ? Math.round(sp.mtimeMs) : null;
          // Treat missing/null mtimeMs (or 0 without explicit statOk) as a transient statSync failure
          const isStatError = !isExplicitString && (skipMtime === null || (skipMtime === 0 && !sp?.statOk));
          const prevInfo = skippedInfoByPath.get(normFp) || {
            explicit: false,
            statFailed: false,
            maxMtimeMs: null,
          };
          if (isExplicitString) prevInfo.explicit = true;
          else if (isStatError) prevInfo.statFailed = true;
          else if (prevInfo.maxMtimeMs === null || skipMtime > prevInfo.maxMtimeMs) {
            prevInfo.maxMtimeMs = skipMtime;
          }
          skippedInfoByPath.set(normFp, prevInfo);
        }
      }

      const seenEntries = new Map();
      const seenMtimeByPath = new Map();
      for (const it of catalogItems) {
        if (!it || !it.id || !it.filePath) continue;
        const realFp = canonicalOrResolvedPath(it.filePath);
        if (!isWithinScopeRoots(realFp, normRoots)) continue;
        const rootKey = computeRootKey(realFp, normRoots);
        const docKey = `${sourceId}:${rootKey}:${it.id}`;
        if (seenEntries.has(docKey)) continue;
        const mtimeMs = Math.round(Number(it.mtimeMs ?? it.updatedAtMs ?? 0));
        const sizeBytes = Math.round(Number(it.sizeBytes ?? (it.sizeKB || 0) * 1024));
        const entry = { it, realFp, docKey, mtimeMs, sizeBytes };
        seenEntries.set(docKey, entry);
        const prevSeenMtime = seenMtimeByPath.get(realFp);
        if (prevSeenMtime === undefined || mtimeMs > prevSeenMtime) {
          seenMtimeByPath.set(realFp, mtimeMs);
        }
      }

      let existing;
      let purgedCount = 0;
      const preUnseenCandidateMeta = new Map();
      try {
        const targetExtractorVersion = SOURCE_EXTRACTOR_VERSIONS[srcKey];
        if (targetExtractorVersion) {
          const extVerKey = `extractor_version:${srcKey}`;
          const curExtRow = conn.prepare('SELECT val FROM index_state WHERE key = ?').get(extVerKey);
          if (curExtRow?.val !== targetExtractorVersion) {
            let committedPurgeChanges = 0;
            conn.exec('BEGIN IMMEDIATE');
            try {
              const recheckRow = conn.prepare('SELECT val FROM index_state WHERE key = ?').get(extVerKey);
              if (recheckRow?.val !== targetExtractorVersion) {
                conn.exec(`
                  INSERT OR REPLACE INTO index_state(key, val)
                  VALUES (
                    'fts_seq',
                    CAST(MAX(
                      COALESCE((SELECT MAX(rowid) FROM index_fts), 0),
                      COALESCE((SELECT CAST(val AS INTEGER) FROM index_state WHERE key = 'fts_seq'), 0)
                    ) AS TEXT)
                  );
                `);
                conn.prepare('DELETE FROM index_fts WHERE rowid IN (SELECT fts_rowid FROM index_meta WHERE source = ?)').run(sourceId);
                const delMetaRes = conn.prepare('DELETE FROM index_meta WHERE source = ?').run(sourceId);
                conn.prepare('INSERT OR REPLACE INTO index_state(key, val) VALUES (?, ?)').run(extVerKey, targetExtractorVersion);
                committedPurgeChanges = Number(delMetaRes?.changes || 0);
              }
              conn.exec('COMMIT');
              purgedCount += committedPurgeChanges;
            } catch (txErr) {
              try { conn.exec('ROLLBACK'); } catch {}
              throw txErr;
            }
          }
        }
        // Optimistic pre-lock snapshot reads ONLY active catalog keys in bounded chunks (includes monotonic `fts_rowid` revision)
        existing = selectMetaByKeys(conn, [...seenEntries.keys()], true);
        // Capture pre-extraction baseline ONLY for unseen in-scope rows matching skippedPaths or seenMtimeByPath
        // using bounded keyset pagination (including `fts_rowid` so even a same-path/mtime/size concurrent refresh
        // that allocates a fresh FTS rowid during extraction is detected and preserved).
        if (skippedInfoByPath.size > 0 || seenMtimeByPath.size > 0) {
          const preUnseenStmt = conn.prepare(`
            SELECT doc_key, file_path, mtime_ms, size_bytes, fts_rowid
            FROM index_meta
            WHERE source = ? AND doc_key > ?
            ORDER BY doc_key ASC
            LIMIT ?
          `);
          let preCursorKey = '';
          while (true) {
            const pageRows = preUnseenStmt.all(sourceId, preCursorKey, effectiveBatchSize);
            if (pageRows.length === 0) break;
            preCursorKey = String(pageRows[pageRows.length - 1].doc_key);
            for (const r of pageRows) {
              if (seenEntries.has(r.doc_key) || !isWithinScopeRoots(r.file_path, normRoots)) continue;
              const fp = normalizeWindowsDriveLetter(String(r.file_path || ''));
              if (skippedInfoByPath.has(fp) || seenMtimeByPath.has(fp)) {
                preUnseenCandidateMeta.set(r.doc_key, {
                  file_path: r.file_path,
                  mtime_ms: r.mtime_ms,
                  size_bytes: r.size_bytes,
                  fts_rowid: r.fts_rowid,
                });
              }
            }
          }
        }
      } catch (err) {
        if (!_healedRetry && isConfirmedCorruptSqliteError(err) && attemptCorruptSelfHeal(err, 'sync')) {
          return this.syncSource(sourceId, catalogItems, extractMessagesFn, {
            scopeRoots,
            skippedPaths,
            _healedRetry: true,
          });
        }
        const msg = handleDbRuntimeError(err, 'sync', srcKey);
        return {
          available: false,
          reason: msg,
          synced: 0,
          deleted: purgedCount,
          skipped: 0,
          skippedIds: [],
          truncatedIds: [],
          total: 0,
        };
      }

      const preExistingTruncatedIds = new Set();
      const candidatesToExtract = [];
      const optimisticUnchangedKeys = [];
      for (const entry of seenEntries.values()) {
        const prev = existing.get(entry.docKey);
        if (
          prev &&
          prev.mtime_ms === entry.mtimeMs &&
          prev.size_bytes === entry.sizeBytes &&
          prev.file_path === entry.realFp
        ) {
          if (Number(prev.is_truncated || 0) === 1) preExistingTruncatedIds.add(String(entry.it.id));
          optimisticUnchangedKeys.push(entry.docKey);
        } else {
          candidatesToExtract.push(entry);
        }
      }

      function isFileConfirmedMissing(fp) {
        if (!fp) return true;
        try {
          fs.statSync(fp);
          return false;
        } catch (err) {
          return err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
        }
      }

      function isSameMetaSnapshot(row, refRow) {
        return (
          Boolean(refRow) &&
          Number(row.fts_rowid) === Number(refRow.fts_rowid) &&
          Number(row.mtime_ms) === Number(refRow.mtime_ms) &&
          Number(row.size_bytes) === Number(refRow.size_bytes) &&
          row.file_path === refRow.file_path
        );
      }

      function shouldDeleteUnseenRow(row, preRow) {
        const fp = normalizeWindowsDriveLetter(String(row.file_path || ''));
        if (isFileConfirmedMissing(fp)) return true;
        const unchangedSincePreRead = isSameMetaSnapshot(row, preRow);
        const rowMtime = Number(row.mtime_ms ?? 0);
        const skipInfo = skippedInfoByPath.get(fp);
        if (skipInfo) {
          if (skipInfo.explicit && unchangedSincePreRead) return true;
          if (
            skipInfo.maxMtimeMs !== null &&
            (unchangedSincePreRead ? rowMtime <= skipInfo.maxMtimeMs : rowMtime < skipInfo.maxMtimeMs)
          ) {
            return true;
          }
        }
        const seenMtime = seenMtimeByPath.get(fp);
        if (
          seenMtime !== undefined &&
          (unchangedSincePreRead ? rowMtime <= seenMtime : rowMtime < seenMtime)
        ) {
          return true;
        }
        return false;
      }

      const syncTs = new Date().toISOString();
      let skipped = 0;
      const skippedIds = [];
      const recentErrors = [];
      let syncedCount = 0;
      let deletedCount = purgedCount;
      const committedTruncatedIds = new Set();

      function extractIntoBatch(entry, batchExtracted, batchSkippedMtime) {
        let doc = null;
        try {
          doc = extractMessagesFn(entry.it);
        } catch (err) {
          doc = null;
          if (recentErrors.length < MAX_RECENT_ERRORS) {
            const label = path.basename(entry.realFp || String(entry.it.id || 'item'));
            recentErrors.push(redactText(`${label}: ${err instanceof Error ? err.message : String(err)}`));
          }
        }
        if (!doc) {
          skipped++;
          skippedIds.push(String(entry.it.id));
          batchSkippedMtime.set(entry.docKey, entry.mtimeMs);
          return;
        }
        const userParts = [];
        const asstParts = [];
        const docParts = [];
        if (Array.isArray(doc.messages)) {
          for (const m of doc.messages) {
            if (!m || !m.text) continue;
            if (m.role === 'user') userParts.push(m.text);
            else if (m.role === 'document') docParts.push(m.text);
            else asstParts.push(m.text);
          }
        } else {
          if (doc.userText) userParts.push(doc.userText);
          if (doc.assistantText) asstParts.push(doc.assistantText);
          if (doc.docText) docParts.push(doc.docText);
        }
        const parsedUpdated = Date.parse(entry.it.updatedAt || entry.it.createdAt || '');
        const updatedMs = Number.isNaN(parsedUpdated) ? entry.mtimeMs : Math.round(parsedUpdated);
        const userFull = redactText(userParts.join('\n'));
        const asstFull = redactText(asstParts.join('\n'));
        const docFull = redactText(docParts.join('\n'));
        const isTruncated =
          userFull.length > MAX_INDEXED_FIELD_CHARS ||
          asstFull.length > MAX_INDEXED_FIELD_CHARS ||
          docFull.length > MAX_INDEXED_FIELD_CHARS;
        batchExtracted.set(entry.docKey, {
          ...entry,
          updatedMs,
          isTruncated,
          title: redactText(String(entry.it.title || entry.it.id)),
          userText: userFull.slice(0, MAX_INDEXED_FIELD_CHARS),
          assistantText: asstFull.slice(0, MAX_INDEXED_FIELD_CHARS),
          docText: docFull.slice(0, MAX_INDEXED_FIELD_CHARS),
        });
      }

      try {
        const delFts = conn.prepare('DELETE FROM index_fts WHERE rowid = ?');
        const delMeta = conn.prepare('DELETE FROM index_meta WHERE doc_key = ?');
        const insFts = conn.prepare('INSERT INTO index_fts(rowid, title, user_text, assistant_text, doc_text) VALUES (?, ?, ?, ?, ?)');
        const maxFtsRowidStmt = conn.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM index_fts');
        const getFtsSeqStmt = conn.prepare("SELECT val FROM index_state WHERE key = 'fts_seq'");
        const setFtsSeqStmt = conn.prepare("INSERT OR REPLACE INTO index_state(key, val) VALUES ('fts_seq', ?)");
        const upsertMeta = conn.prepare(`
          INSERT OR REPLACE INTO index_meta(
            doc_key, source, item_id, file_path, mtime_ms, updated_ms, size_bytes,
            title, group_name, workspace, updated_at, fts_rowid, is_truncated
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const upsertState = conn.prepare("INSERT OR REPLACE INTO index_state(key, val) VALUES ('last_sync_at', ?)");

        function runExtractionBatches(entriesQueue) {
          for (let i = 0; i < entriesQueue.length; i += effectiveBatchSize) {
            const chunk = entriesQueue.slice(i, i + effectiveBatchSize);
            const batchExtracted = new Map();
            const batchSkippedMtime = new Map();

            // Extract at most `effectiveBatchSize` documents OUTSIDE the write lock
            for (const entry of chunk) {
              extractIntoBatch(entry, batchExtracted, batchSkippedMtime);
            }

            const chunkKeys = chunk.map(e => e.docKey);
            const committedBatchMeta = [];
            let batchSynced = 0;
            let batchDeleted = 0;
            const batchTruncatedIds = [];

            conn.exec('BEGIN IMMEDIATE');
            try {
              // Read ONLY this micro-batch's live metadata rows inside `BEGIN IMMEDIATE`
              const liveMap = selectMetaByKeys(conn, chunkKeys, true);
              let nextFtsSeq = Math.max(
                Number(maxFtsRowidStmt.get()?.m || 0),
                Number(getFtsSeqStmt.get()?.val || 0),
              );
              let ftsSeqAdvanced = false;

              for (const [docKey, skipMtime] of batchSkippedMtime.entries()) {
                const live = liveMap.get(docKey);
                if (!live) continue;
                const pre = existing.get(docKey);
                const unchangedSincePreRead =
                  Boolean(pre) &&
                  Number(live.fts_rowid) === Number(pre.fts_rowid) &&
                  live.mtime_ms === pre.mtime_ms &&
                  live.size_bytes === pre.size_bytes &&
                  live.file_path === pre.file_path;
                if (unchangedSincePreRead || live.mtime_ms < skipMtime) {
                  delFts.run(live.fts_rowid);
                  delMeta.run(docKey);
                  liveMap.delete(docKey);
                  batchDeleted++;
                }
              }

              for (const rec of batchExtracted.values()) {
                const live = liveMap.get(rec.docKey);
                if (live) {
                  const pre = existing.get(rec.docKey);
                  const liveChangedConcurrently =
                    !pre ||
                    Number(live.fts_rowid) !== Number(pre.fts_rowid) ||
                    live.mtime_ms !== pre.mtime_ms ||
                    live.size_bytes !== pre.size_bytes ||
                    live.file_path !== pre.file_path;
                  if (
                    (!liveChangedConcurrently &&
                      live.mtime_ms === rec.mtimeMs &&
                      live.size_bytes === rec.sizeBytes &&
                      live.file_path === rec.realFp) ||
                    (liveChangedConcurrently && live.mtime_ms >= rec.mtimeMs)
                  ) {
                    if (Number(live.is_truncated || 0) === 1) batchTruncatedIds.push(String(rec.it.id));
                    continue;
                  }
                  if (live.fts_rowid !== null && live.fts_rowid !== undefined) {
                    delFts.run(live.fts_rowid);
                  }
                }
                nextFtsSeq += 1;
                ftsSeqAdvanced = true;
                const ftsRowid = nextFtsSeq;
                insFts.run(ftsRowid, rec.title, rec.userText, rec.assistantText, rec.docText);
                upsertMeta.run(
                  rec.docKey,
                  sourceId,
                  String(rec.it.id),
                  rec.realFp,
                  rec.mtimeMs,
                  rec.updatedMs,
                  rec.sizeBytes,
                  rec.title,
                  redactText(String(rec.it.group || '')),
                  redactText(String(rec.it.workspace || '')),
                  String(rec.it.updatedAt || ''),
                  ftsRowid,
                  rec.isTruncated ? 1 : 0,
                );
                batchSynced++;
                if (rec.isTruncated) batchTruncatedIds.push(String(rec.it.id));
                committedBatchMeta.push({
                  doc_key: rec.docKey,
                  file_path: rec.realFp,
                  mtime_ms: rec.mtimeMs,
                  size_bytes: rec.sizeBytes,
                  fts_rowid: ftsRowid,
                  is_truncated: rec.isTruncated ? 1 : 0,
                });
              }
              if (ftsSeqAdvanced) {
                setFtsSeqStmt.run(String(nextFtsSeq));
              }

              conn.exec('COMMIT');
              syncedCount += batchSynced;
              deletedCount += batchDeleted;
              for (const tid of batchTruncatedIds) {
                committedTruncatedIds.add(tid);
              }
            } catch (err) {
              try { conn.exec('ROLLBACK'); } catch {}
              throw err;
            } finally {
              batchExtracted.clear();
              batchSkippedMtime.clear();
            }

            for (const meta of committedBatchMeta) {
              existing.set(meta.doc_key, meta);
            }
          }
        }

        // 1. Process primary candidate extraction in strict `effectiveBatchSize` micro-batches
        runExtractionBatches(candidatesToExtract);

        // 2. Reconcile optimistic skips in bounded chunks; if any were concurrently invalidated,
        //    queue ONLY invalidated entries and run them through the same `effectiveBatchSize` loop
        //    outside the write lock (never extracting inside `BEGIN IMMEDIATE`!).
        if (optimisticUnchangedKeys.length > 0) {
          const invalidatedEntries = [];
          for (let i = 0; i < optimisticUnchangedKeys.length; i += effectiveBatchSize) {
            const keyChunk = optimisticUnchangedKeys.slice(i, i + effectiveBatchSize);
            const liveMap = selectMetaByKeys(conn, keyChunk, false);
            for (const docKey of keyChunk) {
              const entry = seenEntries.get(docKey);
              if (!entry) continue;
              const live = liveMap.get(docKey);
              if (
                live &&
                live.mtime_ms === entry.mtimeMs &&
                live.size_bytes === entry.sizeBytes &&
                live.file_path === entry.realFp
              ) {
                if (Number(live.is_truncated || 0) === 1) committedTruncatedIds.add(String(entry.it.id));
              } else {
                invalidatedEntries.push(entry);
              }
            }
          }
          if (invalidatedEntries.length > 0) {
            runExtractionBatches(invalidatedEntries);
          }
        }

        // 3. Keyset-paginated scan & deletion of stale unseen in-scope rows in bounded `effectiveBatchSize`
        //    micro-batches (never loading unbounded source metadata into memory or holding one giant lock).
        const pageUnseenStmt = conn.prepare(`
          SELECT doc_key, file_path, mtime_ms, size_bytes, fts_rowid, is_truncated
          FROM index_meta
          WHERE source = ? AND doc_key > ?
          ORDER BY doc_key ASC
          LIMIT ?
        `);
        let cursorKey = '';
        while (true) {
          const pageRows = pageUnseenStmt.all(sourceId, cursorKey, effectiveBatchSize);
          if (pageRows.length === 0) break;
          cursorKey = String(pageRows[pageRows.length - 1].doc_key);
          const delCandidates = pageRows.filter(
            r =>
              !seenEntries.has(r.doc_key) &&
              isWithinScopeRoots(r.file_path, normRoots) &&
              shouldDeleteUnseenRow(r, preUnseenCandidateMeta.get(r.doc_key)),
          );
          if (delCandidates.length === 0) continue;
          const delChunkKeys = delCandidates.map(r => r.doc_key);
          let batchUnseenDeleted = 0;
          conn.exec('BEGIN IMMEDIATE');
          try {
            const liveMap = selectMetaByKeys(conn, delChunkKeys, true);
            for (const docKey of delChunkKeys) {
              const live = liveMap.get(docKey);
              if (!live) continue;
              if (
                !seenEntries.has(live.doc_key) &&
                isWithinScopeRoots(live.file_path, normRoots) &&
                shouldDeleteUnseenRow(live, preUnseenCandidateMeta.get(docKey))
              ) {
                delFts.run(live.fts_rowid);
                delMeta.run(live.doc_key);
                batchUnseenDeleted++;
              }
            }
            conn.exec('COMMIT');
            deletedCount += batchUnseenDeleted;
          } catch (err) {
            try { conn.exec('ROLLBACK'); } catch {}
            throw err;
          }
        }

        if (sourceSyncErrors.has(srcKey)) {
          conn.prepare('SELECT rowid FROM index_fts LIMIT 1').get();
        }
        upsertState.run(syncTs);
      } catch (err) {
        if (!_healedRetry && isConfirmedCorruptSqliteError(err) && attemptCorruptSelfHeal(err, 'sync')) {
          return this.syncSource(sourceId, catalogItems, extractMessagesFn, {
            scopeRoots,
            skippedPaths,
            _healedRetry: true,
          });
        }
        const msg = handleDbRuntimeError(err, 'sync', srcKey);
        return {
          available: false,
          reason: msg,
          synced: syncedCount,
          deleted: deletedCount,
          skipped,
          skippedIds,
          truncatedIds: [...preExistingTruncatedIds],
          total: seenEntries.size,
        };
      }

      if (effectiveDbPath !== ':memory:' && syncedCount + deletedCount >= effectiveWalThreshold) {
        this.checkpoint('TRUNCATE');
      }

      sourceSyncErrors.delete(srcKey);
      globalSyncError = null;
      lastSyncAt = syncTs;
      sourceStats.set(sourceId, {
        synced: syncedCount,
        deleted: deletedCount,
        skipped,
        total: seenEntries.size,
        lastSyncAt: syncTs,
        recentErrors,
      });
      return {
        available: true,
        synced: syncedCount,
        deleted: deletedCount,
        skipped,
        skippedIds,
        truncatedIds: [...committedTruncatedIds],
        activeDocKeys: [...seenEntries.keys()],
        total: seenEntries.size,
      };
    },

    searchSource(
      sourceId,
      {
        q = '',
        group = '',
        role = '',
        since = '',
        until = '',
        limit = 100,
        offset = 0,
        scopeRoots = [],
        checkCandidateIds = [],
        allowedDocKeys = null,
        allowedItemIds = null,
      } = {},
    ) {
      const conn = ensureDb();
      if (!conn) return null;
      const query = String(q || '').trim();
      if (!query) return { engine: 'local-fts5', total: 0, items: [] };

      const clamped = Math.max(1, Math.min(500, Number(limit) || 100));
      const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
      const normRoots = normalizeScopeRoots(scopeRoots);
      const scopeFilter = buildScopeSql(normRoots, 'm.file_path');
      const tokens = query.split(/\s+/).filter(Boolean);
      const bounds = parseDateBounds(since, until);
      const bareYmdExpr = "(length(m.updated_at) = 10 AND m.updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')";
      const dateSql = [
        bounds.minMs !== null ? `AND (CASE WHEN ${bareYmdExpr} THEN m.updated_at >= ? ELSE m.updated_ms >= ? END)` : '',
        bounds.maxMs !== null ? `AND (CASE WHEN ${bareYmdExpr} THEN m.updated_at <= ? ELSE m.updated_ms <= ? END)` : '',
      ].filter(Boolean).join(' ');
      const dateParams = [
        ...(bounds.minMs !== null ? [bounds.minYmd, bounds.minMs] : []),
        ...(bounds.maxMs !== null ? [bounds.maxYmd, bounds.maxMs] : []),
      ];

      const candIds = Array.isArray(checkCandidateIds)
        ? checkCandidateIds.filter(x => typeof x === 'string' && x.length > 0)
        : [];
      const restrictByDocKeys = Array.isArray(allowedDocKeys);
      const restrictByItemIds = !restrictByDocKeys && Array.isArray(allowedItemIds);
      const restrictList = restrictByDocKeys
        ? allowedDocKeys.filter(x => typeof x === 'string' && x.length > 0)
        : restrictByItemIds
          ? allowedItemIds.filter(x => typeof x === 'string' && x.length > 0)
          : null;

      try {
        let catalogFilterSql = '';
        if (restrictList !== null) {
          if (restrictList.length === 0) {
            searchError = null;
            return {
              engine: canUseTrigramFts(tokens) ? 'local-fts5' : 'local-like',
              total: 0,
              matchedCandidateIds: [],
              items: [],
            };
          }
          conn.exec(`
            CREATE TEMP TABLE IF NOT EXISTS _aav_allowed_keys (val TEXT PRIMARY KEY);
            DELETE FROM temp._aav_allowed_keys;
          `);
          conn.exec('SAVEPOINT _aav_allowed_sp');
          try {
            for (let i = 0; i < restrictList.length; i += SQL_IN_CHUNK_SIZE) {
              const slice = restrictList.slice(i, i + SQL_IN_CHUNK_SIZE);
              const valuesSql = slice.map(() => '(?)').join(', ');
              conn.prepare(`INSERT OR IGNORE INTO temp._aav_allowed_keys(val) VALUES ${valuesSql}`).run(...slice);
            }
            conn.exec('RELEASE SAVEPOINT _aav_allowed_sp');
          } catch (spErr) {
            try { conn.exec('ROLLBACK TO SAVEPOINT _aav_allowed_sp; RELEASE SAVEPOINT _aav_allowed_sp;'); } catch {}
            throw spErr;
          }
          catalogFilterSql = restrictByDocKeys
            ? 'AND m.doc_key IN (SELECT val FROM temp._aav_allowed_keys)'
            : 'AND m.item_id IN (SELECT val FROM temp._aav_allowed_keys)';
        }

        function findMatchedCandidateIds(baseWhere, filterParams, total) {
          if (candIds.length === 0 || total === 0) return [];
          const matched = new Set();
          for (let i = 0; i < candIds.length; i += SQL_IN_CHUNK_SIZE) {
            const slice = candIds.slice(i, i + SQL_IN_CHUNK_SIZE);
            const placeholders = slice.map(() => '?').join(', ');
            const cRows = conn
              .prepare(`SELECT m.item_id AS id ${baseWhere} AND m.item_id IN (${placeholders})`)
              .all(...filterParams, ...slice);
            for (const r of cRows) matched.add(String(r.id));
          }
          return [...matched];
        }

        if (canUseTrigramFts(tokens)) {
          const matchExpr = buildTrigramMatchExpr(tokens, role);
          const baseWhere = `
            FROM index_fts
            JOIN index_meta m ON m.fts_rowid = index_fts.rowid
            WHERE index_fts MATCH ?
              AND m.source = ?
              ${group ? 'AND m.group_name = ?' : ''}
              ${dateSql}
              ${scopeFilter.sql}
              ${catalogFilterSql}
          `;
          const filterParams = [
            matchExpr,
            sourceId,
            ...(group ? [group] : []),
            ...dateParams,
            ...scopeFilter.params,
          ];
          const totalRow = conn.prepare(`SELECT COUNT(*) AS cnt ${baseWhere}`).get(...filterParams);
          const total = Number(totalRow?.cnt || 0);

          const sql = `
            SELECT
              m.item_id AS id,
              m.file_path AS filePath,
              m.title,
              m.group_name AS grp,
              m.workspace,
              m.updated_at AS updatedAt,
              bm25(index_fts, 3.0, 1.5, 1.0, 1.0) AS rankScore,
              snippet(index_fts, -1, '', '', ' … ', 28) AS snip
            ${baseWhere}
            ORDER BY rankScore ASC, m.updated_ms DESC, m.item_id DESC, m.doc_key DESC
            LIMIT ? OFFSET ?
          `;
          const rows = conn.prepare(sql).all(...filterParams, clamped, safeOffset);
          const matchedCandidateIds = findMatchedCandidateIds(baseWhere, filterParams, total);

          searchError = null;
          return {
            engine: 'local-fts5',
            total,
            matchedCandidateIds,
            items: rows.map(r => ({
              id: r.id,
              source: sourceId,
              title: redactText(r.title),
              group: redactText(r.grp || ''),
              workspace: redactText(r.workspace || ''),
              ...(role ? { role } : {}),
              updatedAt: r.updatedAt,
              score: Number(r.rankScore || 0),
              snippet: redactText(String(r.snip || '').replace(/\s+/g, ' ').trim()),
            })),
          };
        }

        // Short CJK / 1-2 char token fallback using SQLite LIKE with explicit ESCAPE '\'
        const colExpr =
          role === 'user'
            ? "(f.title || ' ' || f.user_text)"
            : role === 'assistant'
              ? 'f.assistant_text'
              : "(f.title || ' ' || f.user_text || ' ' || f.assistant_text || ' ' || f.doc_text)";
        const likeClauses = tokens.map(() => `${colExpr} LIKE ? ESCAPE '\\'`).join(' AND ');
        const baseWhere = `
          FROM index_meta m
          JOIN index_fts f ON f.rowid = m.fts_rowid
          WHERE m.source = ?
            ${group ? 'AND m.group_name = ?' : ''}
            ${dateSql}
            ${scopeFilter.sql}
            ${catalogFilterSql}
            AND (${likeClauses})
        `;
        const filterParams = [
          sourceId,
          ...(group ? [group] : []),
          ...dateParams,
          ...scopeFilter.params,
          ...tokens.map(t => `%${escapeSqlLike(t)}%`),
        ];
        const totalRow = conn.prepare(`SELECT COUNT(*) AS cnt ${baseWhere}`).get(...filterParams);
        const total = Number(totalRow?.cnt || 0);

        const sql = `
          SELECT
            m.item_id AS id,
            m.file_path AS filePath,
            m.title,
            m.group_name AS grp,
            m.workspace,
            m.updated_at AS updatedAt,
            ${colExpr} AS bodyText
          ${baseWhere}
          ORDER BY m.updated_ms DESC, m.item_id DESC, m.doc_key DESC
          LIMIT ? OFFSET ?
        `;
        const rows = conn.prepare(sql).all(...filterParams, clamped, safeOffset);
        const matchedCandidateIds = findMatchedCandidateIds(baseWhere, filterParams, total);

        searchError = null;
        return {
          engine: 'local-like',
          total,
          matchedCandidateIds,
          items: rows.map(r => ({
            id: r.id,
            source: sourceId,
            title: redactText(r.title),
            group: redactText(r.grp || ''),
            workspace: redactText(r.workspace || ''),
            ...(role ? { role } : {}),
            updatedAt: r.updatedAt,
            snippet: redactText(makeSnippet(r.bodyText, query)),
          })),
        };
      } catch (err) {
        if (isConfirmedCorruptSqliteError(err) && attemptCorruptSelfHeal(err, 'search')) {
          return { engine: 'local-fts5', total: 0, items: [], recoveredFromCorrupt: true };
        }
        handleDbRuntimeError(err, 'search');
        return null;
      } finally {
        if (restrictList !== null) {
          try { conn.exec('DELETE FROM temp._aav_allowed_keys'); } catch {}
        }
      }
    },

    stats() {
      const conn = ensureDb();
      const sourcesObj = Object.fromEntries(sourceStats.entries());
      if (!conn) {
        return {
          ok: false,
          available: false,
          fts5Supported: fts5Supported === false ? false : null,
          dbPath: effectiveDbPath,
          indexedDocs: 0,
          lastSyncAt,
          degradedReason: getDegradedReason(),
          ...(lastRecovery ? { lastRecovery } : {}),
          sources: sourcesObj,
        };
      }
      let indexedDocs = 0;
      try {
        const row = conn.prepare('SELECT COUNT(*) AS cnt FROM index_meta').get();
        indexedDocs = Number(row?.cnt || 0);
        globalSyncError = null;
      } catch (err) {
        if (isConfirmedCorruptSqliteError(err) && attemptCorruptSelfHeal(err, 'stats')) {
          return {
            ok: true,
            available: true,
            fts5Supported: true,
            dbPath: effectiveDbPath,
            indexedDocs: 0,
            lastSyncAt,
            degradedReason: null,
            ...(lastRecovery ? { lastRecovery } : {}),
            sources: Object.fromEntries(sourceStats.entries()),
          };
        }
        handleDbRuntimeError(err, 'sync');
        return {
          ok: false,
          available: false,
          fts5Supported: fts5Supported === false ? false : null,
          dbPath: effectiveDbPath,
          indexedDocs: 0,
          lastSyncAt,
          degradedReason: getDegradedReason(),
          ...(lastRecovery ? { lastRecovery } : {}),
          sources: sourcesObj,
        };
      }
      const reason = getDegradedReason();
      const healthy = !reason;
      return {
        ok: healthy,
        available: healthy,
        fts5Supported: true,
        dbPath: effectiveDbPath,
        indexedDocs,
        lastSyncAt,
        degradedReason: reason,
        ...(lastRecovery ? { lastRecovery } : {}),
        sources: sourcesObj,
      };
    },

    isSessionTruncated(sourceId, item, { scopeRoots = [] } = {}) {
      if (!sourceId || !item || !item.id || !item.filePath) return false;
      const conn = ensureDb();
      if (!conn) return false;
      const srcKey = String(sourceId);
      const normRoots = normalizeScopeRoots(scopeRoots);
      const realFp = canonicalOrResolvedPath(item.filePath);
      if (!isWithinScopeRoots(realFp, normRoots)) return false;
      const rootKey = computeRootKey(realFp, normRoots);
      const docKey = `${srcKey}:${rootKey}:${item.id}`;
      const mtimeMs = Math.round(Number(item.mtimeMs ?? item.updatedAtMs ?? 0));
      const sizeBytes = Math.round(Number(item.sizeBytes ?? (item.sizeKB || 0) * 1024));
      try {
        const targetExtractorVersion = SOURCE_EXTRACTOR_VERSIONS[srcKey];
        if (targetExtractorVersion) {
          const curExtRow = conn
            .prepare('SELECT val FROM index_state WHERE key = ?')
            .get(`extractor_version:${srcKey}`);
          if (curExtRow?.val !== targetExtractorVersion) return false;
        }
        const row = conn
          .prepare('SELECT file_path, mtime_ms, size_bytes, is_truncated FROM index_meta WHERE doc_key = ?')
          .get(docKey);
        if (!row) return false;
        if (
          row.file_path !== realFp ||
          Number(row.mtime_ms) !== mtimeMs ||
          Number(row.size_bytes) !== sizeBytes
        ) {
          return false;
        }
        return Number(row.is_truncated || 0) === 1;
      } catch {
        return false;
      }
    },

    clear() {
      const conn = ensureDb();
      if (!conn) return;
      try {
        conn.exec(`
          BEGIN IMMEDIATE;
          INSERT OR REPLACE INTO index_state(key, val)
          VALUES (
            'fts_seq',
            CAST(MAX(
              COALESCE((SELECT MAX(rowid) FROM index_fts), 0),
              COALESCE((SELECT CAST(val AS INTEGER) FROM index_state WHERE key = 'fts_seq'), 0)
            ) AS TEXT)
          );
          DELETE FROM index_fts;
          DELETE FROM index_meta;
          DELETE FROM index_state WHERE key = 'last_sync_at';
          COMMIT;
        `);
        if (effectiveDbPath !== ':memory:') {
          this.checkpoint('TRUNCATE');
        }
        lastSyncAt = null;
        globalSyncError = null;
        sourceSyncErrors.clear();
        searchError = null;
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch {}
        handleDbRuntimeError(err, 'sync');
      }
    },

    close() {
      closed = true;
      if (db) {
        try { db.close(); } catch {}
        db = null;
      }
      openedDbIdentity = null;
    },
  };
}
