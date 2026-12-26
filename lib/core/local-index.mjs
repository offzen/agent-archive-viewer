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
import { threadId, parentPort, workerData } from 'node:worker_threads';
import { parseDateBounds } from './date-filter.mjs';
import { isPathWithinRoot, normalizeWindowsDriveLetter, resolveCanonicalPath } from './fs-browser.mjs';
import { escapeSqlLike } from './query-utils.mjs';
import { redactText } from './redact.mjs';

const MAX_INDEXED_FIELD_CHARS = 512 * 1024;
const MAX_RECENT_ERRORS = 5;
const DEFAULT_SYNC_BATCH_SIZE = 100;
const DEFAULT_WAL_CHECKPOINT_THRESHOLD = 100;
// Busy timeout for every statement that can lock while an index is being validated or opened
// (A3-2.1). It is set before any such statement, and bounds how long one open attempt can block.
const OPEN_BUSY_TIMEOUT_MS = 2000;
// Sentinel thrown between sync micro-batches when the caller cancelled (R2.2).
const SYNC_CANCELLED = Object.freeze({ cancelled: true });
// Busy timeout for an index connection once it is open.
const RUNTIME_BUSY_TIMEOUT_MS = 5000;
const SQL_IN_CHUNK_SIZE = 400;
const OWNERSHIP_MARKER_SUFFIX = '.aav-cache-meta';
const LEASE_DIR_SUFFIX = '.aav-leases';
const MAINTENANCE_LOCK_NAME = 'maintenance.lock';
const LEGACY_OWNERSHIP_MAGIC = 'agent-archive-viewer-derived-index-v3';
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

// Map of this process's open descriptors (`/proc/self/fd`) to the identity of what they refer to.
// Only stat() is used: no descriptor is opened on, or closed from, any database file.
// Returns null on platforms without procfs (macOS / Windows).
function snapshotProcFds() {
  let names;
  try {
    names = fs.readdirSync('/proc/self/fd');
  } catch {
    return null;
  }
  const fds = new Map();
  for (const name of names) {
    try {
      const st = fs.statSync(`/proc/self/fd/${name}`, { bigint: true });
      fds.set(name, { dev: st.dev, ino: st.ino, isFile: st.isFile() });
    } catch {}
  }
  return fds;
}

// Positive open-time identity (R2.1, AUD-034-04): which inode did `new DatabaseSync()` attach to?
//   'confirmed'   a descriptor that did not exist before the open now refers to the validated inode;
//                 or SQLite opened no new descriptor at all (unix VFS reuse of a deferred-close
//                 descriptor, which it only takes from the inode the path named), no other file
//                 descriptor appeared, and the validated inode already had >= 2 descriptors.
//   'ambiguous' one target fd persisted across snapshots with no new files.
//                 Never use this connection: another reader may have closed
//                 just before SQLite reused its descriptor number.
//   'unconfirmed' anything else, e.g. the only new descriptor refers to another file.
// A pre-existing descriptor count on the validated inode is never accepted as proof by itself.
function classifyOpenedFd(before, after, target) {
  let addedOnTarget = 0;
  let addedOtherFiles = 0;
  let beforeOnTarget = 0;
  for (const b of before.values()) {
    if (b.dev === target.dev && b.ino === target.ino) beforeOnTarget++;
  }
  for (const [fd, a] of after) {
    const b = before.get(fd);
    if (b && b.dev === a.dev && b.ino === a.ino) continue;
    if (a.dev === target.dev && a.ino === target.ino) addedOnTarget++;
    else if (a.isFile) addedOtherFiles++;
  }
  if (addedOnTarget > 0) return 'confirmed';
  if (addedOtherFiles === 0 && beforeOnTarget >= 2) return 'confirmed';
  if (addedOtherFiles === 0 && beforeOnTarget === 1 &&
      [...after.values()].some(st => sameFile(st, target))) return 'ambiguous';
  return 'unconfirmed';
}

// Test hook (R2.1 contract): inert unless AAV_TEST_INDEX_OPEN_BARRIER_DIR names an existing directory.
function indexOpenBarrier(stage) {
  const barrierDir = process.env.AAV_TEST_INDEX_OPEN_BARRIER_DIR;
  if (!barrierDir) return;
  try {
    if (!fs.existsSync(barrierDir)) return;
    const releasePath = path.join(barrierDir, `${stage}-release`);
    if (fs.existsSync(releasePath)) return;
    fs.writeFileSync(path.join(barrierDir, `${stage}-entered`), String(process.pid), 'utf8');
    const sab = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(releasePath) && Date.now() < deadline) {
      Atomics.wait(sab, 0, 0, 15);
    }
  } catch {}
}

// The only application fd for a new main is closed before the first link.
// Preserve both identities for rollback even when the first unlink fails.
function publishPrivateFile(target, created, payload = null, { op = null, trackInitTemp = false, trackInitTarget = false, markerPath = null, trackedRecords = null } = {}) {
  const temp = path.join(path.dirname(target), '.' + crypto.randomUUID() + '.creating');
  const tempRecord = trackInitTemp && op ? { key: 'init-temp:' + path.basename(temp), file: temp, initTemp: true } : null;
  if (tempRecord) {
    trackedRecords?.push(tempRecord);
    reportWorkerControl(op, tempRecord, 'intent');
  }
  const fd = fs.openSync(temp, 'wx', 0o600);
  let id;
  try {
    fs.fchmodSync(fd, 0o600);
    id = fs.fstatSync(fd, { bigint: true });
    created.set(temp, id);
    if (tempRecord) reportWorkerControl(op, { ...tempRecord, id }, 'bound');
    if (!privateFile(id, BigInt(process.geteuid()))) refuse('unsafe-temp', temp);
    if (payload) fs.writeFileSync(fd, JSON.stringify(payload));
  } finally {
    fs.closeSync(fd);
  }
  if (!sameFile(id, optionalStat(temp))) refuse('identity-changed', temp);
  if (trackInitTarget && op) {
    // Report the exact pre-link inode before exposing target so parent cleanup
    // on worker termination can safely remove an un-marked main (and keep a completed one).
    const targetRecord = { key: 'init-target:' + op.id, file: target, initTarget: true, markerPath, id };
    trackedRecords?.push(targetRecord);
    reportWorkerControl(op, targetRecord, 'bound');
  }
  try {
    fs.linkSync(temp, target);
  } catch (err) {
    if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(err.code)) refuse('link-unsupported', target);
    throw err;
  }
  created.set(target, id);
  unlinkExact(temp, id, true);
  created.delete(temp);
  if (tempRecord) {
    reportWorkerControl(op, { key: tempRecord.key }, 'released');
    tempRecord.released = true;
  }
  const pub = optionalStat(target);
  if (!sameFile(pub, id) || !privateFile(pub, id.uid)) refuse('identity-changed', target);
  return pub;
}

export const INDEX_DIR_MODE = 0o700;

function defaultIndexDir() {
  return path.resolve(path.join(os.homedir(), '.cache', 'agent-archive-viewer'));
}

// True only when `dir` is exactly the default cache directory, both lexically and after resolving
// symlinks in its ancestors (the final component itself must not be a symlink).
function isExactDefaultIndexDir(dir) {
  const def = defaultIndexDir();
  if (path.resolve(dir) !== def) return false;
  try {
    return resolveCanonicalPath(dir) === path.join(resolveCanonicalPath(path.dirname(def)), path.basename(def));
  } catch {
    return false;
  }
}

function chmodFixHint(dir) {
  return `run: chmod 700 ${dir}`;
}

// R3.5: tightens the default cache directory to 0700. Called only for a real directory (lstat, not a
// symlink) owned by `euid` with group/other bits set. The chmod goes through an fd opened with
// O_NOFOLLOW|O_DIRECTORY whose dev/ino must match `lst`, so a concurrent swap is never followed.
// The result is confirmed by a fresh lstat; any mismatch refuses. Returns the fresh lstat.
function tightenDefaultIndexDir(dir, lst, euid) {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const failure = () => refuse('cannot-restrict-directory (0700)', dir, chmodFixHint(dir));
  if (typeof O_DIRECTORY !== 'number' || typeof O_NOFOLLOW !== 'number') failure();
  let fd = null;
  try {
    fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isDirectory() || fst.dev !== lst.dev || fst.ino !== lst.ino || fst.uid !== euid || (fst.mode & 0o7022n)) failure();
    fs.fchmodSync(fd, INDEX_DIR_MODE);
  } catch (err) {
    if (err?.code === 'EINDEXDIRPOLICY') throw err;
    failure();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  let after;
  try {
    after = fs.lstatSync(dir, { bigint: true });
  } catch {
    failure();
  }
  if (
    after.isSymbolicLink() ||
    !after.isDirectory() ||
    after.dev !== lst.dev ||
    after.ino !== lst.ino ||
    after.uid !== euid ||
    (after.mode & 0o7777n) !== 0o700n
  ) {
    failure();
  }
  return after;
}

const LOCAL_FILESYSTEMS = new Set([
  0xef53, 0x58465342, 0x9123683e, 0x01021994, 0xf2f52010, 0x2fc12fc1, 0xca451a4e,
]);

const localIndexSnapshots = new WeakMap();

export function isLocalSearchIndex(value) {
  return Boolean(value && typeof value === 'object' && localIndexSnapshots.has(value));
}

export function peekLocalSearchIndexAvailability(value) {
  return localIndexSnapshots.get(value) || false;
}

function refuse(reason, component, fix = 'Use a private index on a verified local filesystem or scan sources.', sizes) {
  const safeFix = reason === 'private-directory-required (0700)' || reason === 'cannot-restrict-directory (0700)'
    ? 'Use a private index directory with mode 0700 (run: chmod 700 <index-dir>).'
    : redactText(String(fix)).replaceAll(String(component), '<index-path>');
  throw Object.assign(new Error('Refusing ' + reason + '. ' + safeFix), {
    code: 'EINDEXDIRPOLICY', reason, component: '<index-path>', fix: safeFix, sizes,
  });
}

function optionalStat(fp) {
  try {
    const st = fs.lstatSync(fp, { bigint: true });
    return st.nlink === 0n ? null : st;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function checkDirectory(dir, st, uid) {
  if (dir === '/' && st.uid === 65534n) refuse('unmapped-owner', dir);
  if (!st.isDirectory()) refuse('not-directory', dir);
  if (st.uid !== 0n && st.uid !== uid) refuse('foreign-owner', dir);
  const mode = Number(st.mode & 0o7777n);
  if ((mode & 0o022) && !(st.uid === 0n && mode === 0o1777)) refuse('writable-directory', dir);
  let type;
  try {
    type = Number(fs.statfsSync(dir).type) >>> 0;
  } catch {
    refuse('filesystem-not-verified', dir);
  }
  if (!LOCAL_FILESYSTEMS.has(type)) refuse('filesystem-not-verified 0x' + type.toString(16), dir);
}

function segments(raw) {
  const parts = raw.split('/').filter(Boolean);
  if (parts.includes('.') || parts.includes('..')) refuse('path-has-dotdot', raw);
  return parts;
}

function walkIndexPath(raw, purpose) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || raw.endsWith('/')) refuse('invalid-path', 'indexDbPath');
  if (process.platform !== 'linux' || !process.geteuid) refuse('acl-not-verified', raw);
  if (!raw.startsWith('/')) refuse('path-not-absolute', raw);
  const uid = BigInt(process.geteuid());
  const pending = segments(raw);
  const name = pending.pop();
  let dir = '/';
  let leaf = fs.lstatSync(dir, { bigint: true });
  checkDirectory(dir, leaf, uid);
  let links = 0;
  const missing = [];
  while (pending.length) {
    const next = path.join(dir, pending.shift());
    const st = missing.length ? null : optionalStat(next);
    if (!st) {
      missing.push(next);
    } else if (st.isSymbolicLink()) {
      if (st.uid !== 0n && st.uid !== uid) refuse('foreign-owner', next);
      if (++links > 16) refuse('symlink-loop', next);
      const target = fs.readlinkSync(next);
      if (target.startsWith('/')) {
        dir = '/';
        leaf = fs.lstatSync(dir, { bigint: true });
        checkDirectory(dir, leaf, uid);
      }
      pending.unshift(...segments(target));
      continue;
    } else {
      checkDirectory(next, st, uid);
    }
    dir = next;
    leaf = st;
  }
  if (leaf && leaf.uid !== uid) refuse('foreign-owner', dir);
  const tighten = leaf && (leaf.mode & 0o7777n) !== 0o700n;
  if (tighten && ((leaf.mode & 0o7022n) || !['init', 'rebuild'].includes(purpose) ||
      links || !isExactDefaultIndexDir(dir))) {
    refuse('private-directory-required (0700)', dir, chmodFixHint(dir));
  }
  return { absTarget: path.join(dir, name), dir, missing, leaf, tighten, uid };
}

// Rewalk after each namespace change. Never chmod a competing mkdir winner.
function ensurePrivateIndexDir(raw, options) {
  let checked = inspectIndexPath(raw, options);
  const { absTarget } = checked;
  for (const dir of checked.missing) {
    try {
      fs.mkdirSync(dir, { mode: INDEX_DIR_MODE });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const st = fs.lstatSync(dir, { bigint: true });
    if (!st.isDirectory() || st.uid !== checked.uid || (st.mode & 0o7777n) !== 0o700n) {
      refuse('private-directory-required', dir);
    }
    checked = inspectIndexPath(raw, options);
    if (checked.absTarget !== absTarget) refuse('path-changed', dir);
  }
  if (!checked.tighten && checked.missing.length === 0) return absTarget;
  if (checked.tighten) tightenDefaultIndexDir(checked.dir, checked.leaf, checked.uid);
  const ready = inspectIndexPath(raw, { ...options, purpose: 'use' });
  if (ready.absTarget !== absTarget || ready.missing.length) refuse('path-changed', absTarget);
  return absTarget;
}

// Through the new connection, before anything is written: the attached file must show either no
// schema objects or only derived-index objects (R2.1 portable layer; the only identity layer on
// platforms without procfs).
function assertConnectionShowsDerivedSchema(conn) {
  const objects = conn
    .prepare("SELECT name, type FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'")
    .all();
  for (const obj of objects) {
    const name = String(obj.name || '');
    const type = String(obj.type || '');
    const ok = (type === 'table' && ALLOWED_DERIVED_TABLES.has(name)) || (type === 'index' && ALLOWED_DERIVED_INDEXES.has(name));
    if (!ok) {
      throw new Error(`Refusing to modify foreign SQLite database reached by the new connection (unexpected ${type} "${name}")`);
    }
  }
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

function isZeroLengthFile(fp) {
  try {
    const st = fs.lstatSync(fp);
    return st.isFile() && st.size === 0;
  } catch {
    return false;
  }
}

// Open failures that a later attempt can clear (A3-2.2, A3-2.3): lock contention, and refusals
// seen while the target is still being created by this or another opener (zero-length file,
// ownership marker not written yet, inode or directory changing under a concurrent initializer).
// Corruption, missing FTS5 and filesystem errors such as EACCES stay permanent.
function isTransientOpenError(err, coldInit, absTarget) {
  const code = typeof err?.errcode === 'number' ? (err.errcode & 0xff) : null;
  const msg = err instanceof Error ? err.message : String(err);
  // The file changed while it was being opened (a concurrent initializer or checkpoint): the
  // next attempt validates from scratch.
  if (err?.transientOpen === true) return true;
  if (code === 5 || code === 6 || /database is locked|database table is locked|database is busy/i.test(msg)) return true;
  if (isConfirmedCorruptSqliteError(err) || /fts5|no such module/i.test(msg)) return false;
  if (typeof err?.code === 'string' && !['ENOENT', 'EEXIST'].includes(err.code)) return false;
  return coldInit || isZeroLengthFile(absTarget);
}

function markerPathFor(absTarget) {
  return `${absTarget}${OWNERSHIP_MARKER_SUFFIX}`;
}

function privateFile(st, uid) {
  return st.isFile() && st.uid === uid && st.nlink === 1n && st.ino > 0n && !(st.mode & 0o7077n);
}

function markerState(absTarget, main, marker) {
  if (marker.size === 0n || marker.size > 4096n) return 'incomplete-publication';
  const fp = markerPathFor(absTarget);
  const fd = fs.openSync(fp, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let raw;
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (st.dev !== marker.dev || st.ino !== marker.ino || st.ctimeNs !== marker.ctimeNs ||
        st.size !== marker.size || !privateFile(st, marker.uid)) refuse('metadata-error', fp);
    const buf = Buffer.alloc(Number(st.size));
    if (fs.readSync(fd, buf, 0, buf.length, 0) !== buf.length ||
        fs.fstatSync(fd, { bigint: true }).ctimeNs !== st.ctimeNs) refuse('metadata-error', fp);
    raw = buf.toString('utf8');
    if (!Buffer.from(raw).equals(buf)) return 'incomplete-publication';
  } finally {
    fs.closeSync(fd);
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    return 'incomplete-publication';
  }
  if (main && meta?.magic === LEGACY_OWNERSHIP_MAGIC) return 'legacy-unverified';
  // JSON.parse collapses duplicate keys. Count member separators outside JSON strings
  // as well as distinct keys. The five permitted values are all scalars.
  if (!main || meta?.magic !== 'agent-archive-viewer-derived-index-v4' ||
      meta.targetBase !== path.basename(absTarget) || meta.completed !== true ||
      meta.dev !== String(main.dev) || meta.ino !== String(main.ino) ||
      Object.keys(meta).length !== 5 || raw.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length !== 6) {
    return 'incomplete-publication';
  }
  return null;
}

// Missing protected paths are normal; any other failure to stat one means the protected
// set cannot be determined, and strict callers must fail closed (AUD-034-04).
const ABSENT_PATH_CODES = new Set(['ENOENT', 'ENOTDIR']);

function protectionInputsKey(config, extraForbiddenPaths = []) {
  return JSON.stringify([
    String(config?.sources?.t3?.dbPath || ''),
    String(config?.sources?.dsh?.root || ''),
    (Array.isArray(extraForbiddenPaths) ? extraForbiddenPaths : []).map(p => String(p)),
  ]);
}

function fileFamily(base) {
  return [base, base + '-wal', base + '-shm', base + '-journal', markerPathFor(base)];
}

function collectProtectedSources(config, extraForbiddenPaths) {
  const protectedFiles = [
    config?.sources?.t3?.dbPath || '',
    path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite'),
    ...(config?.sources?.dsh?.root
      ? [
          path.join(config.sources.dsh.root, 'state', '.dsh', 'session-query.sqlite'),
          path.join(config.sources.dsh.root, 'cold-vault', 'cold-catalog.sqlite'),
        ]
      : []),
    ...extraForbiddenPaths,
  ].filter(Boolean);

  const names = new Set();
  const inodes = new Set();
  for (const base of protectedFiles) {
    const abs = path.resolve(base);
    const can = resolveSymlinkTargetPath(abs);
    for (const rootBase of new Set([abs, can])) {
      for (const cand of fileFamily(rootBase)) {
        names.add(cand);
        names.add(resolveSymlinkTargetPath(cand));
        try {
          const st = fs.statSync(cand, { bigint: true });
          if (st.ino > 0n) {
            inodes.add(`${st.dev}:${st.ino}`);
          }
        } catch (err) {
          if (!ABSENT_PATH_CODES.has(err?.code)) {
            throw new Error(`Refusing to operate on index database: cannot determine protected source paths (${err?.code || 'stat failed'})`);
          }
        }
      }
    }
  }
  return { names, inodes };
}

function verifyDerivedSchema(probeDb) {
  const objects = probeDb
    .prepare("SELECT name, type, sql FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'")
    .all();
  if (objects.length === 0) {
    refuse('empty-schema', 'index_meta');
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
  if (!hasFtsTable) {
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
}

function checkProtectionInputs(config, paths) {
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const sources = config?.sources;
  if ((config !== undefined && !record(config)) || (sources !== undefined && !record(sources)) ||
      [sources?.t3, sources?.dsh].some(v => v !== undefined && !record(v)) ||
      [sources?.t3?.dbPath, sources?.dsh?.root].some(v => v !== undefined && typeof v !== 'string') ||
      !Array.isArray(paths)) refuse('unknown-protection', 'config');
  for (const fp of paths) {
    if (typeof fp !== 'string' || !fp.trim()) refuse('unknown-protection', 'protectedPaths');
  }
}

// A worker publishes its holder with link then unlink. Neither name is
// admissible until the final file is private again. Never read a linked holder.
function stagedHolder(dir, name, st, uid, entries) {
  if (st.nlink !== 2n || !st.isFile() || st.uid !== uid || st.ino <= 0n ||
      (st.mode & 0o7777n) !== 0o600n) return false;
  const stage = /^\.stage-([a-f0-9]{32})$/.exec(name);
  const lease = /^([a-f0-9]{32})\.lease$/.exec(name);
  const peers = stage ? [stage[1] + '.lease', MAINTENANCE_LOCK_NAME]
    : lease ? ['.stage-' + lease[1]]
    : name === MAINTENANCE_LOCK_NAME ? entries.filter(n => /^\.stage-[a-f0-9]{32}$/.test(n)) : [];
  if (peers.some(peer => sameFile(st, optionalStat(path.join(dir, peer))))) return true;
  // The publisher may have unlinked the stage between the two stats.
  if (!stage && !lease && name !== MAINTENANCE_LOCK_NAME) return false;
  const now = optionalStat(path.join(dir, name));
  return stage ? !now : sameFile(st, now) && privateFile(now, uid);
}

function classifyStagedPublicationWait(dir, initialEntries, callerWorkerLeaseId) {
  const myInc = incarnation();
  let claimEntries = initialEntries.filter(entry => entry.startsWith('.claim-'));
  if (!claimEntries.length) {
    try {
      claimEntries = fs.readdirSync(dir).filter(entry => entry.startsWith('.claim-'));
    } catch {
      return 'unwaitable';
    }
  }
  if (!claimEntries.length) return 'clear';
  let hasWaitableClaim = false;
  for (const entry of claimEntries) {
    const parsed = parseClaimEntry(entry);
    if (!parsed) return 'unwaitable';
    if (provenDead(parsed)) continue;
    if (!canWaitOnClaim(parsed, callerWorkerLeaseId, myInc)) return 'unwaitable';
    hasWaitableClaim = true;
  }
  return hasWaitableClaim ? 'waitable' : 'clear';
}

function inspectIndexPath(raw, options, metadataOnly = false) {
  const cap = Number.isFinite(options?.deadline)
    ? Math.max(0, Math.min(200, options.deadline - performance.now()))
    : 200;
  const deadline = performance.now() + cap;
  let zeroWaitRechecked = false;
  for (;;) {
    try {
      return inspectIndexObjects(raw, options, metadataOnly);
    } catch (err) {
      // Discard the whole observation and repeat path and protection checks.
      if (err.stagedPublicationClear) {
        if (!zeroWaitRechecked) {
          zeroWaitRechecked = true;
          continue;
        }
        throw Object.assign(busy(), { unwaitableContention: true });
      }
      if (err.stagedPublication) {
        const remaining = deadline - performance.now();
        if (remaining > 0) {
          Atomics.wait(pauseWord, 0, 0, Math.min(remaining, 5));
          continue;
        }
      }
      if (['EINDEXDIRPOLICY', 'EINDEXMAINT'].includes(err.code)) throw err;
      refuse('metadata-error', err.path || raw, 'Check index metadata or scan sources.');
    }
  }
}

function inspectIndexObjects(raw, { purpose = 'status', operation: operationName, config, protectedPaths = [], workerLeaseIdentity } = {}, metadataOnly) {
  const candidate = typeof raw === 'string' && raw.startsWith('~/') ? os.homedir() + raw.slice(1) : raw;
  const walked = walkIndexPath(candidate, purpose);
  if (purpose === 'maintenance' && !walked.leaf && !['drop', 'rebuild'].includes(operationName)) {
    refuse('private-directory-required (0700)', walked.dir);
  }
  const { absTarget, uid } = walked;
  checkProtectionInputs(config, protectedPaths);
  const base = path.basename(absTarget).trim().toLowerCase();
  if (RESERVED_SOURCE_DB_NAMES.has(base.replace(/(?:-wal|-shm|-journal|\.aav-cache-meta)$/, ''))) {
    refuse('reserved-source-name', absTarget);
  }
  const dshRoot = config?.sources?.dsh?.root;
  if (dshRoot && (isPathWithinRoot(absTarget, resolveSymlinkTargetPath(dshRoot)) ||
      isPathWithinRoot(absTarget, path.resolve(dshRoot)))) refuse('protected-source', absTarget);
  const configured = config?.protectedPaths;
  if (configured !== undefined) checkProtectionInputs(config, configured);
  const { names, inodes } = collectProtectedSources(config, [...protectedPaths, ...(configured ?? [])]);
  if (walked.tighten && names.has(walked.dir)) refuse('protected-source', walked.dir);
  for (const dir of walked.missing) {
    if (names.has(dir)) refuse('protected-source', dir);
  }
  const objects = new Map();
  for (const candidate of fileFamily(absTarget)) {
    if (names.has(candidate)) refuse('protected-source', candidate);
    const st = optionalStat(candidate);
    if (!st) continue;
    const ownLink = metadataOnly instanceof Map && sameFile(metadataOnly.get(candidate), st) &&
      st.isFile() && st.uid === uid && st.nlink === 2n && (st.mode & 0o7777n) === 0o600n;
    if ((!privateFile(st, uid) && !ownLink) || (candidate === markerPathFor(absTarget) && (st.mode & 0o7777n) !== 0o600n)) {
      refuse('unsafe-index-object', candidate);
    }
    if (inodes.has(`${st.dev}:${st.ino}`)) refuse('protected-source', candidate);
    objects.set(candidate, st);
  }

  if (names.has(leaseDirFor(absTarget))) refuse('protected-source', leaseDirFor(absTarget));
  const lease = optionalStat(leaseDirFor(absTarget));
  if (lease && (!lease.isDirectory() || lease.uid !== uid || (lease.mode & 0o7777n) !== 0o700n)) {
    refuse('unsafe-lease-directory', leaseDirFor(absTarget));
  }
  if (lease) {
    const dir = leaseDirFor(absTarget);
    const entries = fs.readdirSync(dir);
    for (const name of entries) {
      const file = path.join(dir, name);
      const st = optionalStat(file);
      if (!st) continue;
      if (names.has(file) || inodes.has(fileId(st))) refuse('protected-source', file);
      if (name.startsWith('.claim-') && st.isDirectory() && st.uid === uid && (st.mode & 0o7777n) === 0o700n) continue;
      if (!privateFile(st, uid) || (st.mode & 0o7777n) !== 0o600n) {
        if (parentPort && (purpose === 'init' || purpose === 'use') &&
            stagedHolder(dir, name, st, uid, entries)) {
          const stagedWait = classifyStagedPublicationWait(dir, entries, workerLeaseIdentity);
          if (stagedWait === 'unwaitable') {
            throw Object.assign(busy(), { unwaitableContention: true });
          }
          if (stagedWait === 'clear') {
            throw Object.assign(busy(), { stagedPublicationClear: true });
          }
          throw Object.assign(busy(), { stagedPublication: true });
        }
        refuse('unsafe-holder', file);
      }
    }
  }
  const main = objects.get(absTarget);
  const marker = objects.get(markerPathFor(absTarget));
  if (['maintenance', 'rebuild'].includes(purpose) && ['drop', 'rebuild', 'vacuum'].includes(operationName) && lease) {
    const file = path.join(leaseDirFor(absTarget), MAINTENANCE_LOCK_NAME);
    let current = null;
    try { current = readHolder(file); }
    catch (err) {
      if (err?.reason === 'holder-changed') throw busy();
      if (err?.code !== 'ENOENT') throw err;
    }
    if (current) {
      let data;
      try { data = JSON.parse(current.raw); } catch { throw busy(); }
      if (!data || data.version !== 4 || data.target !== absTarget || data.parent !== fileId(walked.leaf) ||
          data.controls !== fileId(lease) || data.identity !== fileId(current.id) ||
          data.file !== MAINTENANCE_LOCK_NAME || JSON.stringify(data) !== current.raw || !provenDead(data)) throw busy();
    }
  }
  const sizes = {
    exists: Boolean(main), dbBytes: Number(main?.size ?? 0n),
    walBytes: Number(objects.get(absTarget + '-wal')?.size ?? 0n),
    shmBytes: Number(objects.get(absTarget + '-shm')?.size ?? 0n),
  };
  if (metadataOnly) return { ...walked, objects, main, marker, lease };
  const problem = marker ? markerState(absTarget, main, marker)
    : objects.size ? 'incomplete-publication' : null;
  if (problem) refuse(problem, absTarget, 'Keep the original files and scan sources.', sizes);
  return { ...walked, sizes, objects, main, marker, lease };
}

const admissions = new WeakMap();
const maintenanceHandles = new WeakMap();

function pathResult(raw, options, issue = false) {
  try {
    const action = options?.operation;
    const purpose = options?.purpose === 'maintenance'
      ? (action === 'rebuild' ? 'rebuild' : 'maintenance')
      : options?.purpose;
    const scoped = { ...options, purpose };
    const checked = inspectIndexPath(raw, scoped);
    if (options?.purpose === 'maintenance' && action === 'vacuum' && (!checked.main || !checked.marker)) {
      refuse('incomplete-publication', checked.absTarget, 'Keep the original files and scan sources.', checked.sizes);
    }
    const absent = !checked.main && checked.objects.size === 0;
    if (options?.purpose === 'maintenance' && !checked.leaf && !['drop', 'rebuild'].includes(action)) {
      refuse('private-directory-required (0700)', checked.dir, chmodFixHint(checked.dir), checked.sizes);
    }
    const result = { ok: true, path: checked.absTarget, dir: checked.dir, trust: 'verified', reason: null, component: null, fix: null,
      absent: Boolean(absent), operation: action || null };
    if (!issue) return { ...result, sizes: checked.sizes };
    if (options?.purpose === 'maintenance' && !(action === 'drop' && absent)) {
      const op = operation(raw, { ...scoped, operation: action || 'lock-only' }, checked);
      op.maintenanceOperation = action || 'lock-only';
      admissions.set(result, op);
    }
    return Object.freeze(result);
  } catch (err) {
    return { ok: false, path: null, dir: null, trust: 'unverified', component: '<index-path>', fix: err.fix,
      reason: err.reason ? 'Refusing ' + err.reason + '. ' + (err.fix || 'Use a private index directory.')
      : err.code === 'EINDEXMAINT' ? 'Index is busy during active maintenance.' : 'Index path could not be verified.',
      sizes: err.sizes, metadataError: err.reason === 'metadata-error' };
  }
}

export function admitIndexPath(raw, options) {
  if (options?.purpose === 'maintenance') {
    // A previous worker can have died while publishing an owner record. Retry
    // its separately admitted controls before inspecting that owner's contents.
    // Status remains strictly metadata-only and never enters this path.
    try {
      const walked = walkIndexPath(raw, 'maintenance');
      retryRetiredWorkerControls(options, walked.absTarget);
    } catch (err) {
      // Preserve the normal public admission diagnostic below. A failed retry
      // retains its exact records and cannot authorize any subsequent mutation.
      if (err.code === 'EINDEXMAINT') return { ok: false, path: null, dir: null, trust: 'unverified',
        component: '<index-path>', fix: null, reason: 'Index is busy during active maintenance.' };
    }
  }
  const issued = pathResult(raw, options, true);
  if (issued.ok) return issued;
  const { sizes, metadataError, ...result } = issued;
  return result;
}

function leaseDirFor(absDb) {
  return absDb + LEASE_DIR_SUFFIX;
}

function fileId(st) {
  return st ? String(st.dev) + ':' + String(st.ino) : null;
}

function sameFile(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

function unlinkExact(file, id, linked = false) {
  const st = optionalStat(file);
  if (!sameFile(id, st) || !st.isFile() || st.uid !== id.uid || st.nlink !== (linked ? 2n : 1n)) {
    refuse('identity-changed', file);
  }
  fs.unlinkSync(file);
}

function operation(raw, options, checked = inspectIndexPath(raw, options)) {
  const ancestor = checked.missing.length ? path.dirname(checked.missing[0]) : checked.dir;
  return {
    raw, options, checked, target: checked.absTarget, dir: leaseDirFor(checked.absTarget),
    controls: checked.lease, id: crypto.randomUUID(), workerLeaseIdentity: options.workerLeaseIdentity || null,
    deadline: Number.isFinite(options?.deadline) ? options.deadline : null,
    enforceOpenWaitPolicy: Boolean(options?.enforceOpenWaitPolicy),
    namespace: snapshotAncestorDirs(path.join(ancestor, '.namespace')),
    protection: protectionInputsKey(options.config, options.protectedPaths) + JSON.stringify(options.config?.protectedPaths),
    protected: collectProtectedSources(options.config, [...(options.protectedPaths ?? []), ...(options.config?.protectedPaths ?? [])]),
  };
}

// MessagePort queues synchronously before acquisition. The parent can drain it
// with receiveMessageOnPort even during synchronous maintenance; no event-loop ack.
function reportWorkerControl(op, record, phase) {
  const port = workerData?.indexControlPort;
  if (!parentPort || !port || !op.workerLeaseIdentity || op.workerLeaseIdentity !== workerData?.workerLeaseIdentity) return;
  const identity = st => st && ({ dev: st.dev, ino: st.ino, uid: st.uid });
  port.postMessage({
    phase, ...record,
    id: identity(record.id),
    op: { target: op.target, dir: op.dir, checked: { leaf: identity(op.checked.leaf) },
      controls: identity(op.controls), options: { config: op.options.config, protectedPaths: op.options.protectedPaths },
      protected: op.protected, maintenanceOperation: op.maintenanceOperation, tightened: op.tightened },
  });
}

// A cleanup is scoped to the recorded physical directory. It cannot confer
// permission to use an incomplete database or operate on a retargeted alias.
function rewalk(op, metadataOnly = false, cleanup = false) {
  const { config, protectedPaths } = op.options;
  if (protectionInputsKey(config, protectedPaths) + JSON.stringify(config?.protectedPaths) !== op.protection) {
    refuse('protection-changed', op.target);
  }
  const purpose = op.maintenanceOperation === 'rebuild' && !op.tightened ? 'rebuild' : 'use';
  const now = inspectIndexPath(
    cleanup ? op.target : op.raw,
    {
      purpose,
      config,
      protectedPaths,
      workerLeaseIdentity: op.workerLeaseIdentity,
      enforceOpenWaitPolicy: Boolean(!cleanup && op.enforceOpenWaitPolicy),
      ...(cleanup || !Number.isFinite(op.deadline) ? {} : { deadline: op.deadline }),
    },
    metadataOnly,
  );
  if (now.absTarget !== op.target || !sameFile(now.leaf, op.checked.leaf) ||
      (op.controls && !sameFile(now.lease, op.controls))) refuse('directory-changed', op.target);
  return now;
}

function revalidate(op) {
  const now = rewalk(op);
  if (fileId(now.main) !== fileId(op.checked.main) || fileId(now.marker) !== fileId(op.checked.marker) ||
      now.marker?.ctimeNs !== op.checked.marker?.ctimeNs) refuse('binding-changed', op.target);
  return now;
}

// Control retirement does not authorize access to, or require valid data in,
// the database family. Keep old physical protection identities as well as
// re-evaluating the old and the initiating caller's current protection inputs.
function rewalkCleanup(op, currentOptions = op.options, extraFiles = []) {
  const now = walkIndexPath(op.target, op.maintenanceOperation === 'rebuild' && !op.tightened ? 'rebuild' : 'use');
  if (!sameFile(now.leaf, op.checked.leaf) || now.absTarget !== op.target ||
      !sameFile(optionalStat(op.dir), op.controls)) refuse('directory-changed', op.target);
  const protections = [op.protected];
  for (const opts of [op.options, currentOptions]) {
    checkProtectionInputs(opts.config, opts.protectedPaths ?? []);
    checkProtectionInputs(opts.config, opts.config?.protectedPaths ?? []);
    protections.push(collectProtectedSources(opts.config,
      [...(opts.protectedPaths ?? []), ...(opts.config?.protectedPaths ?? [])]));
  }
  for (const file of [...fileFamily(op.target), op.dir,
    ...fs.readdirSync(op.dir).map(name => path.join(op.dir, name)), ...extraFiles]) {
    const st = optionalStat(file);
    if (protections.some(p => p.names.has(file) || (st && p.inodes.has(fileId(st))))) {
      refuse('protected-source', file);
    }
  }
  const controls = optionalStat(op.dir);
  if (!sameFile(controls, op.controls) || !controls.isDirectory() ||
      controls.uid !== BigInt(process.geteuid()) || (controls.mode & 0o7777n) !== 0o700n) {
    refuse('unsafe-lease-directory', op.dir);
  }
}

let cachedBootId;
function currentBootId() {
  if (cachedBootId !== undefined) return cachedBootId;
  try {
    cachedBootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    cachedBootId = '';
  }
  return cachedBootId;
}

function processStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen < 0) return '';
    // Field 22 in /proc/<pid>/stat is starttime (index 19 after comm's closing ')').
    const fields = stat.slice(rparen + 2).split(' ');
    return fields[19] || '';
  } catch {
    return '';
  }
}

const generation = crypto.randomUUID();
const pending = new Set();
const retiredWorkerControls = new Set();
const pauseWord = new Int32Array(new SharedArrayBuffer(4));

function incarnation() {
  const boot = currentBootId(), start = processStartTime(process.pid);
  if (!boot || !start) refuse('unknown-process', 'maintenance');
  const scope = crypto.createHash('sha256').update(JSON.stringify([
    os.hostname(), boot, fs.readlinkSync('/proc/self/ns/pid'),
  ])).digest('hex');
  return { scope, pid: process.pid, start };
}

function provenDead(actor) {
  if (!actor || actor.scope !== incarnation().scope || !Number.isSafeInteger(actor.pid) ||
      actor.pid <= 0 || !/^[0-9]+$/.test(actor.start)) return false;
  try {
    process.kill(actor.pid, 0);
  } catch (err) {
    return err.code === 'ESRCH';
  }
  const current = processStartTime(actor.pid);
  return Boolean(current && current !== actor.start);
}

function busy() {
  return Object.assign(new Error('Derived index maintenance busy or index in use'), { code: 'EINDEXMAINT' });
}

function claimLeaseTag(workerLeaseId) {
  return typeof workerLeaseId === 'string' && workerLeaseId
    ? crypto.createHash('sha256').update(workerLeaseId).digest('hex').slice(0, 16)
    : '0';
}

function parseClaimEntry(entry) {
  if (!entry.startsWith('.claim-')) return null;
  const parts = entry.split('-');
  if (parts.length === 5) {
    const [, host, processId, born, nonce] = parts;
    const actorPid = Number(processId);
    if (!host || !born || !Number.isSafeInteger(actorPid) || actorPid <= 0 || !/^[a-f0-9]{32}$/.test(nonce)) {
      return null;
    }
    return { scope: host, pid: actorPid, start: born, threadId: null, leaseTag: '0', nonce };
  }
  if (parts.length === 7) {
    const [, host, processId, born, tidRaw, leaseTag, nonce] = parts;
    const actorPid = Number(processId);
    const actorThreadId = Number(tidRaw);
    if (!host || !born || !Number.isSafeInteger(actorPid) || actorPid <= 0 ||
        !Number.isSafeInteger(actorThreadId) || actorThreadId < 0 ||
        !(leaseTag === '0' || /^[a-f0-9]{16}$/.test(leaseTag)) ||
        !/^[a-f0-9]{32}$/.test(nonce)) {
      return null;
    }
    return { scope: host, pid: actorPid, start: born, threadId: actorThreadId, leaseTag, nonce };
  }
  return null;
}

function canWaitOnClaim(parsed, callerWorkerLeaseId, myInc) {
  if (!parsed || parsed.scope !== myInc.scope || !parsed.start || processStartTime(parsed.pid) !== parsed.start) {
    return false;
  }
  if (parsed.pid !== process.pid) return true;
  const callerTag = claimLeaseTag(callerWorkerLeaseId);
  return Boolean(
    threadId > 0 && callerTag !== '0' &&
    parsed.threadId !== null && parsed.threadId > 0 && parsed.threadId !== threadId &&
    parsed.leaseTag !== '0' && parsed.leaseTag !== callerTag
  );
}

// Each contender publishes a unique immutable intent (encoding threadId and
// hashed workerLeaseIdentity tag) BEFORE looking for competing intents. The
// first exclusive observer keeps its name present throughout the decision. A
// collision withdraws only our own name before backing off. Under ensureDb()
// open policy (op.enforceOpenWaitPolicy && !forCleanup), contention waits are
// capped by op.deadline and reject same-PID claims without distinct peer worker
// identity proof without sleeping; explicit maintenance and holder retirement
// allow bounded <=200ms directory-CAS serialization across distinct OS threads.
function serialized(op, action, { forCleanup = false, deadline = op?.deadline } = {}) {
  const myInc = incarnation();
  const { scope, pid, start } = myInc;
  const myLeaseTag = claimLeaseTag(op?.workerLeaseIdentity);
  const enforceOpenWait = Boolean(op?.enforceOpenWaitPolicy && !forCleanup);
  const cap = Number.isFinite(deadline)
    ? Math.max(0, Math.min(200, deadline - performance.now()))
    : 200;
  const limit = performance.now() + cap;
  do {
    const name = ['.claim', scope, pid, start, threadId, myLeaseTag, crypto.randomBytes(16).toString('hex')].join('-');
    const claim = path.join(op.dir, name);
    if (!sameFile(optionalStat(op.dir), op.controls)) refuse('directory-changed', op.dir);
    const claimRecord = { key: name, file: claim, claim: true };
    reportWorkerControl(op, claimRecord, 'intent');
    fs.mkdirSync(claim, { mode: 0o700 });
    const id = optionalStat(claim);
    let unwaitableContention = false;
    try {
      reportWorkerControl(op, { ...claimRecord, id }, 'bound');
      const entries = fs.readdirSync(op.dir);
      if (!entries.includes(name)) refuse('claim-changed', claim);
      const dead = [];
      let contested = false;
      for (const entry of entries) {
        if (entry === name || !entry.startsWith('.claim-')) continue;
        const parsed = parseClaimEntry(entry);
        if (!parsed) {
          unwaitableContention = true;
          contested = true;
          break;
        }
        if (provenDead(parsed)) {
          const file = path.join(op.dir, entry), identity = optionalStat(file);
          if (identity) dead.push({ file, identity });
          continue;
        }
        contested = true;
        if (enforceOpenWait) {
          if (!canWaitOnClaim(parsed, op?.workerLeaseIdentity, myInc)) {
            unwaitableContention = true;
            break;
          }
        } else if (parsed.scope !== scope || !parsed.start || processStartTime(parsed.pid) !== parsed.start ||
            (parsed.pid === process.pid && (parsed.threadId === null || parsed.threadId === threadId))) {
          unwaitableContention = true;
          break;
        }
      }
      if (!contested) {
        for (const { file, identity } of dead) {
          if (!sameFile(identity, optionalStat(file)) || !identity.isDirectory() ||
              identity.uid !== BigInt(process.geteuid()) || (identity.mode & 0o7777n) !== 0o700n) {
            refuse('claim-changed', file);
          }
          // Unique dead-incarnation names cannot be reused by a participating
          // successor. Never recursively remove unknown claim contents.
          fs.rmdirSync(file);
        }
        return action();
      }
    } finally {
      if (!sameFile(id, optionalStat(claim))) refuse('claim-changed', claim);
      fs.rmdirSync(claim);
      reportWorkerControl(op, claimRecord, 'released');
    }
    if (unwaitableContention) throw Object.assign(busy(), { unwaitableContention: true });
    const remaining = limit - performance.now();
    if (remaining <= 0) break;
    Atomics.wait(pauseWord, 0, 0, Math.min(remaining, 2 + Math.random() * 6));
  } while (performance.now() < limit);
  throw busy();
}

function holderData(op, file, id, token) {
  return {
    version: 4, ...incarnation(), threadId, generation, operation: op.id, token,
    target: op.target, parent: fileId(op.checked.leaf), controls: fileId(op.controls),
    file: path.basename(file), identity: fileId(id),
    ...(op.workerLeaseIdentity ? { workerLeaseIdentity: op.workerLeaseIdentity } : {}),
  };
}

function install(op, owner) {
  const token = crypto.randomBytes(16).toString('hex');
  const file = path.join(op.dir, owner ? MAINTENANCE_LOCK_NAME : token + '.lease');
  const holder = { op, file, token, owner, closed: true, released: false, pending: false };
  pending.add(holder);
  const record = { key: token, file, token, owner };
  const staged = Boolean(op.workerLeaseIdentity && workerData?.indexControlPort);
  const stage = { key: token + '.stage', file: path.join(op.dir, '.stage-' + token), token, stage: true };
  reportWorkerControl(op, staged ? stage : record, 'intent');
  try {
    const fd = fs.openSync(staged ? stage.file : file, 'wx', 0o600);
    try {
      holder.id = fs.fstatSync(fd, { bigint: true });
      holder.raw = JSON.stringify(holderData(op, file, holder.id, token));
      reportWorkerControl(op, { ...(staged ? stage : record), id: holder.id, raw: holder.raw }, 'bound');
      fs.writeFileSync(fd, holder.raw);
    } finally {
      fs.closeSync(fd);
    }
    if (staged) {
      // The fixed maintenance name is published only with complete identity and
      // token data; a pre-link intent cannot be confused with a successor owner.
      reportWorkerControl(op, { ...record, id: holder.id, raw: holder.raw }, 'bound');
      fs.linkSync(stage.file, file);
      unlinkExact(stage.file, holder.id, true);
      reportWorkerControl(op, stage, 'released');
    }
    verifyHolder(holder);
    reportWorkerControl(op, { ...record, id: holder.id, raw: holder.raw }, 'acquired');
    return holder;
  } catch (err) {
    if (holder.id && sameFile(optionalStat(file), holder.id)) unlinkExact(file, holder.id, optionalStat(file).nlink === 2n);
    if (staged && holder.id && sameFile(optionalStat(stage.file), holder.id)) {
      unlinkExact(stage.file, holder.id);
      reportWorkerControl(op, stage, 'released');
    }
    pending.delete(holder);
    reportWorkerControl(op, record, 'released');
    throw err;
  }
}

function readHolder(file) {
  const id = optionalStat(file);
  if (!id) return null;
  if (!privateFile(id, BigInt(process.geteuid())) || (id.mode & 0o7777n) !== 0o600n || id.size > 16384n) {
    refuse('unsafe-holder', file);
  }
  const raw = fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK });
  const after = optionalStat(file);
  if (!sameFile(id, after) || id.ctimeNs !== after.ctimeNs) refuse('holder-changed', file);
  return { id, raw };
}

function verifyHolder(holder) {
  const current = readHolder(holder.file);
  if (holder.released || !sameFile(current?.id, holder.id) || current.raw !== holder.raw) {
    refuse('owner-token-or-identity-changed', holder.file);
  }
}

function reclaimOrBusy(op, file) {
  let current = null;
  try { current = readHolder(file); }
  catch (err) {
    if (err?.reason === 'holder-changed') throw busy();
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (!current) return;
  let data;
  try { data = JSON.parse(current.raw); } catch { throw busy(); }
  if (!data || data.version !== 4 || data.target !== op.target || data.parent !== fileId(op.checked.leaf) ||
      data.controls !== fileId(op.controls) || data.identity !== fileId(current.id) ||
      data.file !== path.basename(file) || !/^[a-f0-9]{32}$/.test(data.token) ||
      (data.file !== MAINTENANCE_LOCK_NAME && data.file !== data.token + '.lease') ||
      !Number.isSafeInteger(data.threadId) || !data.generation || !data.operation ||
      JSON.stringify(data) !== current.raw || !provenDead(data)) throw busy();
  unlinkExact(file, current.id);
}

// Cross-PID index opens share a single outer OPEN_BUSY_TIMEOUT_MS deadline
// across inspectIndexPath, serialized, reserve, SQLite busy_timeout, and
// contention retries on any calling thread (HTTP /api/health uses non-blocking
// peekStats()). Same-PID open waiting is permitted only when both caller and
// contender prove distinct worker threads carrying distinct workerLeaseIdentity
// tokens; threadId === 0 and unprivileged in-process threads reject same-PID
// open contention without sleeping (holder retirement still uses bounded <=200ms
// directory-CAS serialization across distinct OS threads to unlink owned tokens).
function canWaitOnContender(actorPid, actorThreadId, actorWorkerLeaseId, callerWorkerLeaseId) {
  if (actorPid !== process.pid) return true;
  return Boolean(threadId > 0 && callerWorkerLeaseId &&
    actorThreadId > 0 && actorThreadId !== threadId &&
    actorWorkerLeaseId && actorWorkerLeaseId !== callerWorkerLeaseId);
}

function inspectContentionState(raw, { purpose = 'use', config, protectedPaths = [] } = {}, callerWorkerLeaseId) {
  try {
    const candidate = typeof raw === 'string' && raw.startsWith('~/') ? os.homedir() + raw.slice(1) : raw;
    const { absTarget, leaf, uid } = walkIndexPath(candidate, purpose);
    checkProtectionInputs(config, protectedPaths);
    if (config?.protectedPaths !== undefined) checkProtectionInputs(config, config.protectedPaths);
    for (const tracker of retiredWorkerControls) {
      if (tracker.targets.has(absTarget) && tracker.pending) return 'unwaitable';
    }
    if (!leaf) return 'clear';
    const dir = leaseDirFor(absTarget);
    const lease = optionalStat(dir);
    if (!lease) return 'clear';
    if (!lease.isDirectory() || lease.uid !== uid || (lease.mode & 0o7777n) !== 0o700n) {
      return 'unwaitable';
    }
    const myInc = incarnation();
    let current = null;
    try {
      current = readHolder(path.join(dir, MAINTENANCE_LOCK_NAME));
    } catch (holderErr) {
      if (holderErr?.code === 'ENOENT' || holderErr?.reason === 'holder-changed') return 'clear';
      if (holderErr?.reason === 'unsafe-holder') {
        let staged = false;
        try {
          const stageEntries = fs.readdirSync(dir);
          const lockSt = optionalStat(path.join(dir, MAINTENANCE_LOCK_NAME));
          staged = Boolean(lockSt && stagedHolder(dir, MAINTENANCE_LOCK_NAME, lockSt, uid, stageEntries));
        } catch {}
        if (!staged) return 'unwaitable';
      } else {
        return 'unwaitable';
      }
    }
    if (current) {
      let data;
      try { data = JSON.parse(current.raw); } catch { return 'unwaitable'; }
      const validHolder = Boolean(data && data.version === 4 && data.target === absTarget &&
        data.parent === fileId(leaf) && data.controls === fileId(lease) &&
        data.identity === fileId(current.id) && data.file === MAINTENANCE_LOCK_NAME &&
        /^[a-f0-9]{32}$/.test(data.token) && Number.isSafeInteger(data.threadId) &&
        data.generation && data.operation && JSON.stringify(data) === current.raw);
      if (!validHolder) return 'unwaitable';
      if (provenDead(data)) return 'clear';
      if (data.scope !== myInc.scope || !data.start || processStartTime(data.pid) !== data.start) {
        return 'unwaitable';
      }
      return canWaitOnContender(data.pid, data.threadId, data.workerLeaseIdentity, callerWorkerLeaseId)
        ? 'active'
        : 'unwaitable';
    }
    let entries;
    try { entries = fs.readdirSync(dir); }
    catch (dirErr) { return dirErr?.code === 'ENOENT' ? 'clear' : 'unwaitable'; }
    let hasWaitableClaim = false;
    for (const entry of entries) {
      if (!entry.startsWith('.claim-')) continue;
      const parsed = parseClaimEntry(entry);
      if (!parsed) return 'unwaitable';
      if (provenDead(parsed)) continue;
      if (!canWaitOnClaim(parsed, callerWorkerLeaseId, myInc)) return 'unwaitable';
      hasWaitableClaim = true;
    }
    let sawStagedHolder = false;
    for (const entry of entries) {
      if (entry.startsWith('.claim-')) continue;
      const st = optionalStat(path.join(dir, entry));
      if (st && !privateFile(st, uid)) {
        if (!stagedHolder(dir, entry, st, uid, entries)) return 'unwaitable';
        sawStagedHolder = true;
      }
    }
    if (sawStagedHolder && !hasWaitableClaim) {
      const recheckState = classifyStagedPublicationWait(dir, [], callerWorkerLeaseId);
      if (recheckState === 'unwaitable') return 'unwaitable';
      if (recheckState === 'waitable') return 'active';
      const reEntries = fs.readdirSync(dir);
      for (const entry of reEntries) {
        if (entry.startsWith('.claim-')) continue;
        const st = optionalStat(path.join(dir, entry));
        if (st && !privateFile(st, uid)) return 'unwaitable';
      }
    }
    return hasWaitableClaim ? 'active' : 'clear';
  } catch {
    return 'unwaitable';
  }
}

// All exact removals run under serialized(). Only a confirmed close can
// surrender a token. A stale release cannot silently remove a successor.
function surrender(holder) {
  if (!holder.closed) refuse('unconfirmed-close', holder.file);
  verifyHolder(holder);
  unlinkExact(holder.file, holder.id);
  holder.released = true;
  pending.delete(holder);
  reportWorkerControl(holder.op, { key: holder.token }, 'released');
}

function release(holder, currentOptions = holder?.op.options) {
  if (!holder || holder.released || !holder.closed) return;
  holder.pending = true;
  rewalkCleanup(holder.op, currentOptions);
  const cleanupDeadline = Number.isFinite(currentOptions?.deadline)
    ? currentOptions.deadline
    : holder.op?.deadline;
  serialized(holder.op, () => {
    rewalkCleanup(holder.op, currentOptions);
    if (optionalStat(holder.file)) surrender(holder);
    else {
      holder.released = true;
      pending.delete(holder);
      reportWorkerControl(holder.op, { key: holder.token }, 'released');
    }
  }, { forCleanup: true, deadline: cleanupDeadline });
}

function begin(op, owner, previous = null) {
  if (op.maintenanceOperation && op.maintenanceOperation !== 'lock-only') inspectIndexPath(op.raw, op.options);
  revalidate(op);
  retryRetiredWorkerControls(op.options, op.target);
  for (const old of pending) {
    if (!old.pending || !old.closed) continue;
    try { release(old, op.options); }
    catch (err) {
      // Preserve pending R1 controls on an unsafe old namespace. They cannot
      // authorize R2, nor should they prevent independently admitted R2 use.
      if (old.op.target === op.target) throw err;
    }
  }
  if (!op.controls) {
    try { fs.mkdirSync(op.dir, { mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    op.controls = revalidate(op).lease;
    if (!op.controls) refuse('directory-changed', op.dir);
  }
  return serialized(op, () => {
    revalidate(op);
    if (previous) verifyHolder(previous);
    try {
      reclaimOrBusy(op, path.join(op.dir, MAINTENANCE_LOCK_NAME));
    } catch (err) {
      if (previous && err.code === 'EINDEXMAINT') surrender(previous);
      throw err;
    }
    const holder = install(op, owner);
    if (previous) {
      try { surrender(previous); }
      catch (err) {
        holder.pending = true;
        surrender(holder);
        throw err;
      }
    }
    return holder;
  });
}

function canWaitOnActiveLeases(op, files) {
  const myInc = incarnation();
  for (const name of files) {
    if (!/^[a-f0-9]{32}\.lease$/.test(name)) return false;
    let current;
    try { current = readHolder(path.join(op.dir, name)); }
    catch (err) {
      if (err?.code === 'ENOENT' || err?.reason === 'holder-changed') continue;
      return false;
    }
    if (!current) continue;
    let data;
    try { data = JSON.parse(current.raw); } catch { return false; }
    if (!data || data.version !== 4 || data.target !== op.target || data.parent !== fileId(op.checked.leaf) ||
        data.controls !== fileId(op.controls) || data.identity !== fileId(current.id) ||
        data.file !== name || !/^[a-f0-9]{32}$/.test(data.token) || name !== data.token + '.lease' ||
        !Number.isSafeInteger(data.threadId) || !data.generation || !data.operation ||
        JSON.stringify(data) !== current.raw) {
      return false;
    }
    if (provenDead(data)) continue;
    if (data.scope !== myInc.scope || !data.start || processStartTime(data.pid) !== data.start) {
      return false;
    }
    if (op.enforceOpenWaitPolicy &&
        !canWaitOnContender(data.pid, data.threadId, data.workerLeaseIdentity, op.workerLeaseIdentity)) {
      return false;
    }
  }
  return true;
}

// Wait for drain outside the short serialization boundary. Concurrent
// release is always permitted. Unknown holders never count as dead.
function reserve(op, previous = null) {
  const owner = begin(op, true, previous);
  try {
    const cap = Number.isFinite(op.deadline)
      ? Math.max(0, Math.min(OPEN_BUSY_TIMEOUT_MS, op.deadline - performance.now()))
      : OPEN_BUSY_TIMEOUT_MS;
    const limit = performance.now() + cap;
    for (;;) {
      const files = fs.readdirSync(op.dir).filter(name => name !== MAINTENANCE_LOCK_NAME && !name.startsWith('.claim-'));
      if (!files.length) break;
      try {
        serialized(op, () => {
          verifyHolder(owner);
          revalidate(op);
          for (const name of files) {
            if (!/^[a-f0-9]{32}\.lease$/.test(name)) throw busy();
            reclaimOrBusy(op, path.join(op.dir, name));
          }
        });
        break;
      } catch (err) {
        if (err.code !== 'EINDEXMAINT' || err.unwaitableContention ||
            files.some(name => !/^[a-f0-9]{32}\.lease$/.test(name))) throw err;
        if (!canWaitOnActiveLeases(op, files)) {
          throw Object.assign(err, { unwaitableContention: true });
        }
        const remaining = limit - performance.now();
        if (remaining <= 0) throw err;
        Atomics.wait(pauseWord, 0, 0, Math.min(remaining, 15));
      }
    }
    verifyHolder(owner);
    revalidate(op);
    return owner;
  } catch (err) {
    release(owner);
    throw err;
  }
}

export function acquireIndexMaintenanceLock(admission) {
  const op = admissions.get(admission);
  if (!op) refuse('maintenance-admission-required', 'admission');
  admissions.delete(admission);
  retryRetiredWorkerControls(op.options, op.target);
  if (op.maintenanceOperation === 'rebuild' && op.checked.missing.length) {
    // The nested barrier needs D to exist. Only exclusively-created 0700
    // namespace components may precede the owner; never chmod a mkdir winner.
    for (const dir of op.checked.missing) {
      if (!ancestorsUnchanged(op.namespace)) refuse('directory-changed', op.raw);
      const before = inspectIndexPath(op.raw, op.options);
      if (before.absTarget !== op.target) refuse('path-changed', op.raw);
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (err) { if (err.code !== 'EEXIST') throw err; }
      const st = fs.lstatSync(dir, { bigint: true });
      if (!st.isDirectory() || st.uid !== op.checked.uid || (st.mode & 0o7777n) !== 0o700n) {
        refuse('private-directory-required (0700)', dir);
      }
      const now = inspectIndexPath(op.raw, op.options);
      if (now.absTarget !== op.target || !ancestorsUnchanged(op.namespace)) refuse('path-changed', op.raw);
    }
    const prepared = inspectIndexPath(op.raw, op.options);
    if (fileId(prepared.main) !== fileId(op.checked.main) || fileId(prepared.marker) !== fileId(op.checked.marker)) {
      refuse('binding-changed', op.target);
    }
    op.checked = prepared;
    op.controls = prepared.lease;
  }
  const holder = reserve(op);
  try {
    if (op.maintenanceOperation === 'vacuum' || (op.maintenanceOperation === 'rebuild' && op.checked.main)) {
      validateMaintenanceSchema(holder, op.maintenanceOperation);
    }
    if (op.maintenanceOperation === 'rebuild') {
      const checked = revalidate(op);
      if (checked.tighten) tightenDefaultIndexDir(checked.dir, checked.leaf, checked.uid);
      op.tightened = true;
      revalidate(op);
    }
  } catch (err) {
    release(holder);
    throw err;
  }
  const handle = Object.freeze({ release: () => {
    if (holder.released) return;
    release(holder);
    if (holder.released) maintenanceHandles.delete(handle);
  } });
  maintenanceHandles.set(handle, holder);
  return handle;
}

function retryRetiredWorkerControls(options, target) {
  for (const tracker of retiredWorkerControls) {
    tracker.retry(options);
    if (target && tracker.targets.has(target) && tracker.pending) throw busy();
  }
}

// Internal transport endpoint for this process's search workers. All cleanup is
// retained in the module after the pool retires, and uses the original physical R.
export function createIndexWorkerLeaseTracker({ getConfig } = {}) {
  const records = new Map();
  let retired = false;
  const tracker = {
    targets: new Set(),
    get pending() {
      return retired ? records.size : [...records.values()].filter(record => record.safeToClean).length;
    },
    observe(record) {
      if (retired && record.phase !== 'released') throw new Error('Worker controls already retired');
      if (record.phase === 'released') records.delete(record.key);
      else {
        records.set(record.key, { ...record, safeToClean: record.phase === 'closed' });
        tracker.targets.add(record.op.target);
        if (record.phase === 'closed') retiredWorkerControls.add(tracker);
      }
    },
    retire() {
      retired = true;
      retiredWorkerControls.add(tracker);
      tracker.retry();
    },
    retry(options) {
      if (!retired && ![...records.values()].some(record => record.safeToClean)) return;
      let current = options;
      try {
        const config = typeof getConfig === 'function' ? getConfig() : {};
        current ??= { config, protectedPaths: config?.protectedPaths || [] };
      } catch { return; }
      // Retire our dead serialization intents before trying to take serialization.
      // Remove any worker-created cold-init staging/target files before releasing
      // the maintenance lock so concurrent openers never observe an incomplete publication.
      const rank = record => record.claim ? 4 : record.stage ? 3 : record.initTemp ? 2 : record.initTarget ? 1 : 0;
      const ordered = [...records.values()].sort((a, b) => rank(b) - rank(a));
      const initTempRe = /^\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.creating$/;
      const blockedTargets = new Set();
      for (const record of ordered) {
        if (!retired && !record.safeToClean) {
          if (record.stage || record.initTemp || record.initTarget) blockedTargets.add(record.op.target);
          continue;
        }
        if (record.initTarget && [...records.values()].some(r => r.initTemp && r.op.target === record.op.target)) {
          blockedTargets.add(record.op.target);
          continue;
        }
        if (rank(record) === 0 && blockedTargets.has(record.op.target)) continue;
        try {
          const purpose = record.op.maintenanceOperation === 'rebuild' && !record.op.tightened ? 'rebuild' : 'use';
          const namespace = walkIndexPath(record.op.target, purpose);
          if (namespace.absTarget !== record.op.target) refuse('directory-changed', record.op.target);
          // A safely walked missing physical directory proves this token is no
          // longer named there. Do not recreate it merely to acknowledge release.
          if (!namespace.leaf || (!record.initTemp && !record.initTarget &&
              sameFile(namespace.leaf, record.op.checked.leaf) && !optionalStat(record.op.dir))) {
            records.delete(record.key);
            continue;
          }
          const extraFiles = record.initTemp ? [record.file] : [];
          rewalkCleanup(record.op, current, extraFiles);
          const remove = () => {
            rewalkCleanup(record.op, current, extraFiles);
            const uid = BigInt(process.geteuid());
            if (record.initTemp) {
              if (path.dirname(record.file) !== path.dirname(record.op.target) ||
                  !initTempRe.test(path.basename(record.file))) {
                refuse('unsafe-temp', record.file);
              }
            }
            const st = optionalStat(record.file);
            if (!st) return;
            // Only private, unpredictable staging/claim names are recoverable
            // before their post-create identity report. Final holder/target names must
            // always have a complete pre-publication binding.
            const id = record.id || ((record.claim || record.stage || record.initTemp) ? st : null);
            if (!id) refuse('unknown-holder-identity', record.file);
            // Another inode cannot be our recorded token; leave any successor intact.
            if (!sameFile(st, id)) return;
            if (record.claim) {
              if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o7777n) !== 0o700n) {
                refuse('unsafe-claim', record.file);
              }
              fs.rmdirSync(record.file);
            } else if (record.stage) {
              if (!st.isFile() || st.uid !== uid || (st.mode & 0o7777n) !== 0o600n ||
                  ![1n, 2n].includes(st.nlink) || (!record.id && st.size !== 0n)) {
                refuse('unsafe-stage', record.file);
              }
              unlinkExact(record.file, id, st.nlink === 2n);
            } else if (record.initTemp) {
              if (!st.isFile() || st.uid !== uid || (st.mode & 0o7777n) !== 0o600n ||
                  ![1n, 2n].includes(st.nlink) || (!record.id && st.size !== 0n)) {
                refuse('unsafe-temp', record.file);
              }
              unlinkExact(record.file, id, st.nlink === 2n);
            } else if (record.initTarget) {
              if (record.file !== record.op.target || !st.isFile() || st.uid !== uid ||
                  (st.mode & 0o7777n) !== 0o600n || ![1n, 2n].includes(st.nlink)) {
                refuse('unsafe-index-object', record.file);
              }
              const markerSt = record.markerPath ? optionalStat(record.markerPath) : null;
              if (markerSt) {
                let completed = false;
                try { completed = markerState(record.file, st, markerSt) === null; }
                catch { completed = false; }
                if (completed) return;
              }
              const jpath = record.file + '-journal';
              const jst = optionalStat(jpath);
              if (jst) {
                if (!privateFile(jst, uid)) refuse('unsafe-index-object', jpath);
                unlinkExact(jpath, jst);
              }
              unlinkExact(record.file, record.id, st.nlink === 2n);
            } else {
              const holder = readHolder(record.file);
              if (!holder || !sameFile(holder.id, record.id) ||
                  (record.phase === 'acquired' ? holder.raw !== record.raw : !record.raw.startsWith(holder.raw))) {
                refuse('holder-changed', record.file);
              }
              unlinkExact(record.file, record.id);
            }
          };
          if (record.claim) remove();
          else serialized(record.op, remove, { forCleanup: true, deadline: current?.deadline });
          records.delete(record.key);
        } catch {
          if (record.stage || record.initTemp || record.initTarget) blockedTargets.add(record.op.target);
          // The owning pool reports residue; keep it for later admitted retries.
        }
      }
      if (!records.size) retiredWorkerControls.delete(tracker);
    },
  };
  return tracker;
}

// Legacy helper; callers must already have confirmed teardown. New workers use
// the pre-acquisition physical records above instead of re-resolving an alias.
// Called by the parent only after Worker termination settles. The random worker
// identity prevents thread-id reuse from authorizing removal of a successor lease.
export function releaseIndexLeasesForThread(dbPath, workerThreadId, workerLeaseIdentity, { config, protectedPaths = [] } = {}) {
  if (!dbPath || !Number.isInteger(workerThreadId) || workerThreadId <= 0 ||
      typeof workerLeaseIdentity !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(workerLeaseIdentity)) return;
  let op;
  try {
    const options = { purpose: 'use', config, protectedPaths };
    const checked = inspectIndexObjects(dbPath, options, new Map());
    op = operation(dbPath, options, checked);
  } catch { return; }
  const actor = incarnation();
  const currentStart = processStartTime(process.pid);
  if (!currentStart || actor.start !== currentStart) return;
  try {
    serialized(op, () => {
      rewalkCleanup(op, { config, protectedPaths });
      for (const name of fs.readdirSync(op.dir)) {
        if (!/^[a-f0-9]{32}\.lease$/.test(name)) continue;
        const file = path.join(op.dir, name);
        const current = readHolder(file);
        if (!current) continue;
        let data;
        try { data = JSON.parse(current.raw); } catch { continue; }
        if (!data || data.version !== 4 || data.scope !== actor.scope || data.pid !== actor.pid ||
            data.start !== actor.start || data.threadId !== workerThreadId ||
            data.workerLeaseIdentity !== workerLeaseIdentity || data.target !== op.target ||
            data.parent !== fileId(op.checked.leaf) || data.controls !== fileId(op.controls) ||
            data.identity !== fileId(current.id) || data.file !== name ||
            !/^[a-f0-9]{32}$/.test(data.token || '') || name !== data.token + '.lease' ||
            typeof data.generation !== 'string' || !data.generation ||
            typeof data.operation !== 'string' || !data.operation || JSON.stringify(data) !== current.raw) continue;
        const rechecked = readHolder(file);
        if (!rechecked || !sameFile(current.id, rechecked.id) || rechecked.raw !== current.raw) continue;
        unlinkExact(file, current.id);
      }
    }, { forCleanup: true });
  } catch {}
}

function maintenanceOwner(owner, targetDbPath, allowedOperations) {
  const holder = owner && maintenanceHandles.get(owner);
  if (!holder || holder.released || !holder.owner || !allowedOperations.includes(holder.op.maintenanceOperation)) {
    refuse('maintenance-owner-required', targetDbPath);
  }
  verifyHolder(holder);
  if (targetDbPath !== holder.op.raw && targetDbPath !== holder.op.target) refuse('maintenance-owner-required', targetDbPath);
  revalidate(holder.op);
  return holder;
}

function validateMaintenanceSchema(owner, operationName) {
  try {
    probeSchema(owner);
    return false;
  } catch (err) {
    if (isConfirmedCorruptSqliteError(err) && ['drop', 'rebuild'].includes(operationName) &&
        owner.op.checked.marker && markerState(owner.op.target, owner.op.checked.main, owner.op.checked.marker) === null) {
      return true;
    }
    const text = err instanceof Error ? err.message : String(err);
    if (/foreign SQLite database|incomplete-schema|empty-schema/i.test(text)) {
      refuse('foreign SQLite database or incomplete schema', owner.op.target, 'Keep the original files and scan sources.', owner.op.checked.sizes);
    }
    throw err;
  }
}

export function removeDerivedIndexFiles(targetDbPath, { config, protectedPaths = [], owner, removeMarker = true } = {}) {
  const holder = maintenanceOwner(owner, targetDbPath, ['drop', 'rebuild']);
  const op = holder.op;
  if (config !== op.options.config || JSON.stringify(protectedPaths) !== JSON.stringify(op.options.protectedPaths ?? [])) {
    refuse('protection-changed', op.target);
  }
  let current = revalidate(op);
  verifyHolder(holder);
  if (!current.main && current.objects.size === 0) return { removedFiles: [] };
  // A destructive reset must remove completion proof; preserving it while
  // unlinking main would leave a marker that could authorize another inode.
  if (!removeMarker) refuse('completion-marker-removal-required', op.target);
  const damaged = validateMaintenanceSchema(holder, op.maintenanceOperation);
  current = revalidate(op);
  if (current.marker == null || !current.main) refuse('incomplete-publication', op.target);
  if (damaged && !['drop', 'rebuild'].includes(op.maintenanceOperation)) refuse('unverified-corruption', op.target);
  const removedFiles = [];
  const originalMain = current.main;
  const identities = new Map(current.objects);
  // Completion is invalidated before any data-family unlink, regardless of
  // whether the caller is dropping the index or replacing it during rebuild.
  const ordered = [markerPathFor(op.target), op.target + '-wal', op.target + '-shm', op.target + '-journal', op.target];
  for (const file of ordered) {
    current = rewalk(op, true);
    verifyHolder(holder);
    if (!sameFile(current.main, originalMain) || current.main.ctimeNs !== originalMain.ctimeNs) {
      refuse('binding-changed', op.target);
    }
    const identity = identities.get(file);
    if (!identity) continue;
    const now = current.objects.get(file);
    if (!sameFile(identity, now) || now.ctimeNs !== identity.ctimeNs) refuse('binding-changed', file);
    unlinkExact(file, identity);
    removedFiles.push(path.basename(file));
  }
  op.checked = inspectIndexPath(op.target, { purpose: 'maintenance', config, protectedPaths });
  return { removedFiles };
}

// Test fixture only. Do not follow links or append to an index family.
function logDerivedAttempt(op) {
  const log = process.env.AAV_TEST_SQLITE_OPEN_LOG;
  if (!log) return;
  const { dir, absTarget, uid, leaf } = walkIndexPath(log, 'use');
  if (!leaf || sameFile(leaf, op.checked.leaf) || sameFile(leaf, op.controls) || dir === op.dir) refuse('unsafe-log', log);
  const old = optionalStat(absTarget);
  if (old && (!privateFile(old, uid) || (old.mode & 0o7777n) !== 0o600n)) refuse('unsafe-log', log);
  fs.appendFileSync(absTarget, op.target + '\n', {
    mode: 0o600, flag: fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
  });
}

function closeConnection(holder, connection) {
  // If close throws, the token remains fenced, including across cleanup
  // retries. Do not infer success from the absence of a returned handle.
  if (holder) holder.connection = connection;
  connection.close();
  if (holder) {
    holder.closed = true;
    holder.connection = null;
  }
}

function openIndexDatabase(admission, { readOnly = false, initializing = null, retryCold = false } = {}) {
  const { op } = admission;
  if (!admission.closed || (initializing && !admission.owner)) refuse('invalid-tenure', op.target);
  const snapshots = snapshotAncestorDirs(op.target);
  const current = initializing ? rewalk(op, true) : revalidate(op);
  verifyHolder(admission);
  const before = current.main;
  if (!before || (initializing && (current.marker || before.size !== 0n ||
      !sameFile(before, initializing) || current.objects.size !== 1))) refuse('identity-changed', op.target);
  const fds = snapshotProcFds();
  if (!fds) refuse('unknown-descriptors', op.target);
  try { logDerivedAttempt(op); }
  catch (err) { err.exitCode = 1; throw err; }
  // The barrier sits after pre-open validation and immediately before the
  // path-based SQLite open, so a swap at the barrier is observed by the
  // descriptor and identity checks rather than short-circuiting before post.
  indexOpenBarrier('pre');
  const conn = new DatabaseSync(op.target, { open: true, readOnly });
  admission.closed = false;
  try {
    indexOpenBarrier('post');
    const after = snapshotProcFds();
    const st = optionalStat(op.target);
    const proof = after && classifyOpenedFd(fds, after, before);
    const stable = sameFile(before, st) && st.ctimeNs === before.ctimeNs &&
      ancestorsUnchanged(snapshots, Boolean(initializing));
    if (proof !== 'confirmed' || !stable) {
      const concurrentWriteCtimeShift = Boolean(
        !initializing &&
        proof === 'confirmed' &&
        sameFile(before, st) &&
        st && privateFile(st, before.uid) &&
        (st.mode & 0o7777n) === (before.mode & 0o7777n) &&
        ancestorsUnchanged(snapshots, false)
      );
      throw Object.assign(
        new Error('Refusing to use index connection: connection identity could not be confirmed on the validated inode'),
        {
          transientOpen: true,
          retryCold: retryCold && initializing && stable && proof === 'ambiguous',
          concurrentWriteCtimeShift,
        },
      );
    }
    verifyHolder(admission);
    const openBusyMs = Number.isFinite(op.deadline)
      ? Math.max(0, Math.min(OPEN_BUSY_TIMEOUT_MS, Math.floor(op.deadline - performance.now())))
      : OPEN_BUSY_TIMEOUT_MS;
    conn.exec('PRAGMA busy_timeout = ' + openBusyMs);
    return conn;
  } catch (err) {
    closeConnection(admission, conn);
    // One fresh attempt under the same cold owner, before any SQL. A failed
    // close, changed binding or missing snapshot never authorizes a retry.
    if (err.retryCold === true && admission.closed && ancestorsUnchanged(snapshots, true) &&
        optionalStat(op.target)?.ctimeNs === before.ctimeNs) {
      return openIndexDatabase(admission, { initializing });
    }
    throw err;
  }
}

function probeSchema(holder) {
  const conn = openIndexDatabase(holder, { readOnly: true });
  try {
    conn.exec('PRAGMA query_only = ON; BEGIN');
    verifyDerivedSchema(conn);
    conn.exec('ROLLBACK');
  } finally {
    closeConnection(holder, conn);
  }
}

export function validateDerivedIndexDbPath(targetDbPath, opts = {}) {
  const { config, protectedPaths = [], extraForbiddenPaths = [] } = opts;
  checkProtectionInputs(config, protectedPaths);
  checkProtectionInputs(config, extraForbiddenPaths);
  const op = operation(targetDbPath, { purpose: 'use', config, protectedPaths: [...protectedPaths, ...extraForbiddenPaths] });
  if (op.checked.main && opts.checkForeignSchema !== false) {
    const holder = begin(op, false);
    try { probeSchema(holder); }
    finally { release(holder); }
  }
  return op.target;
}

function invalidateCorrupt(owner, damaged) {
  const { op } = owner;
  const current = revalidate(op);
  verifyHolder(owner);
  if (!sameFile(damaged, current.main) || damaged.ctimeNs !== current.main.ctimeNs ||
      !current.marker || !owner.closed) refuse('corruption-proof-changed', op.target);
  for (const file of [markerPathFor(op.target), op.target + '-wal', op.target + '-shm', op.target + '-journal', op.target]) {
    const id = current.objects.get(file);
    if (!id) continue;
    const now = rewalk(op, true);
    verifyHolder(owner);
    if (!sameFile(now.main, damaged) || now.main.ctimeNs !== damaged.ctimeNs ||
        (file !== markerPathFor(op.target) && now.marker)) refuse('binding-changed', op.target);
    unlinkExact(file, id);
  }
  op.checked = rewalk(op);
  if (op.checked.main) refuse('unexpected-publication', op.target);
}

function rollback(owner, created) {
  const { op } = owner;
  const marker = markerPathFor(op.target);
  // Remove temporary links before testing the single-link condition.
  const entries = [...created.keys()].filter(file => file !== op.target && file !== marker);
  for (const file of [...entries, marker, op.target]) {
    const id = created.get(file);
    if (!id) continue;
    const now = rewalk(op, created);
    verifyHolder(owner);
    if (file === op.target && (now.marker || now.objects.size !== 1)) refuse('publication-residue', file);
    unlinkExact(file, id, file !== op.target && file !== marker &&
      (sameFile(id, now.main) || sameFile(id, now.marker)));
    created.delete(file);
  }
}

function handoff(owner) {
  const { op } = owner;
  return serialized(op, () => {
    revalidate(op);
    verifyHolder(owner);
    const lease = install(op, false);
    try {
      surrender(owner);
      return lease;
    } catch (err) {
      lease.pending = true;
      surrender(lease);
      throw err;
    }
  });
}

/**
 * Read-only inspection of on-disk derived index file sizes and metadata for CLI `index status`.
 * @param {string} targetDbPath
 * @param {{ config?: any, protectedPaths?: string[] }} [opts]
 */
export function inspectDerivedIndexStatus(targetDbPath, options = {}) {
  const probe = probeSqliteFts5();
  const enabled = targetDbPath !== '' && targetDbPath != null;
  const result = enabled ? pathResult(targetDbPath, { ...options, purpose: 'status' }) : null;
  const sizes = enabled ? result.sizes : { exists: false, dbBytes: 0, walBytes: 0, shmBytes: 0 };
  return {
    ok: !result?.metadataError,
    action: 'status', enabled, available: false, mode: 'disabled',
    dbPath: enabled ? '<configured-index>' : null,
    exists: sizes?.exists ?? null, dbBytes: sizes?.dbBytes ?? null,
    walBytes: sizes?.walBytes ?? null, shmBytes: sizes?.shmBytes ?? null,
    fts5Supported: probe.fts5, fts5Error: probe.error,
    indexedDocs: null, lastSyncAt: null, statisticsAvailable: false,
    statisticsReason: 'statistics-unavailable-zero-write',
    trust: result?.trust ?? 'unverified', component: result?.component ?? null, fix: result?.fix ?? null,
    degradedReason: !enabled ? 'disabled-by-config' : result.reason ?? (sizes.exists ? null : 'index-missing'),
  };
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
  config,
  maintenanceOwner,
  workerLeaseIdentity,
} = {}) {
  if (typeof dbPath !== 'string' || dbPath.length === 0 || dbPath.trim().length === 0) return null;

  let effectiveDbPath = dbPath;
  const effectiveBatchSize = Math.max(1, Math.min(1000, Math.trunc(Number(batchSize) || DEFAULT_SYNC_BATCH_SIZE)));
  const effectiveWalThreshold = Math.max(1, Math.trunc(Number(walCheckpointThreshold) || DEFAULT_WAL_CHECKPOINT_THRESHOLD));

  let db = null;
  let openedDbIdentity = null;
  let lease = null;
  const maintenanceHolder = maintenanceOwner && maintenanceHandles.get(maintenanceOwner);
  if (maintenanceOwner && (!maintenanceHolder || maintenanceHolder.released ||
      !['rebuild', 'vacuum'].includes(maintenanceHolder.op.maintenanceOperation))) refuse('maintenance-owner-required', dbPath);
  if (maintenanceHolder && ((dbPath !== maintenanceHolder.op.raw && dbPath !== maintenanceHolder.op.target) ||
      maintenanceHolder.op.options.config !== config ||
      JSON.stringify(maintenanceHolder.op.options.protectedPaths ?? []) !== JSON.stringify(protectedPaths))) {
    refuse('maintenance-owner-required', dbPath);
  }
  let openAttempts = 0;
  let closed = false;
  let unavailable = false;
  let initError = null;
  let globalSyncError = null;
  let searchError = null;
  const sourceSyncErrors = new Map();
  let fts5Supported = null;
  let lastSyncAt = null;
  let lastRecovery = null;
  let recoveryFailure = null;
  let lastIndexedDocs = 0;
  let countedDocs = false;
  const sourceStats = new Map();
  let publicInstance = null;

  function firstSourceSyncError() {
    for (const errMsg of sourceSyncErrors.values()) {
      if (errMsg) return errMsg;
    }
    return null;
  }

  function getDegradedReason() {
    const reason = initError || globalSyncError || firstSourceSyncError() || searchError || null;
    const safeReason = reason && dbPath !== ':memory:' ? redactText(reason.replaceAll(String(dbPath), '<index-db>')) : reason;
    if (publicInstance) localIndexSnapshots.set(publicInstance, Boolean(db) && !closed && !unavailable && !safeReason);
    return safeReason;
  }

  function sanitizeIndexError(err) {
    let msg = err instanceof Error ? err.message : String(err);
    if (effectiveDbPath && effectiveDbPath !== ':memory:') {
      const dir = path.dirname(effectiveDbPath);
      msg = msg.split(effectiveDbPath).join('<index-db>');
      msg = msg.split(dir).join('<index-dir>');
      // Refusals can name a canonical directory reached through a symlink.
      // Remove that spelling too before exposing the diagnostic.
      const canonicalTarget = resolveTargetWithExistingAncestor(effectiveDbPath);
      const canonicalDir = path.dirname(canonicalTarget);
      msg = msg.split(canonicalTarget).join('<index-db>');
      msg = msg.split(canonicalDir).join('<index-dir>');
      let parent = path.resolve(path.dirname(effectiveDbPath));
      for (let depth = 0; depth < 32; depth++) {
        try { msg = msg.split(resolveCanonicalPath(parent)).join('<index-dir>'); } catch {}
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
      if (dbPath !== effectiveDbPath) msg = msg.split(dbPath).join('<index-db>');
    }
    return redactText(msg) || 'SQLite local index unavailable';
  }

  function handleDbRuntimeError(err, stage = 'sync', sourceId = '') {
    if (recoveryFailure) {
      err = recoveryFailure;
      recoveryFailure = null;
      if (err.code === 'EINDEXMAINT') {
        unavailable = false;
        initError = sanitizeIndexError(err);
        return initError;
      }
    }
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
      try { retire(); }
      catch (error) { initError = sanitizeIndexError(error); }
    }
    return msg;
  }

  function configure(db, initialize, openDeadline = null) {
    assertConnectionShowsDerivedSchema(db);
    const busyMs = Number.isFinite(openDeadline)
      ? Math.max(0, Math.min(OPEN_BUSY_TIMEOUT_MS, Math.floor(openDeadline - performance.now())))
      : (initialize ? OPEN_BUSY_TIMEOUT_MS : RUNTIME_BUSY_TIMEOUT_MS);
    db.exec('PRAGMA busy_timeout = ' + busyMs + '; PRAGMA synchronous = NORMAL;');
    // A read-only observer can keep WAL sidecars alive past the owner's close.
    // Publish the clean main and completion marker before enabling WAL.
    if (!initialize) db.exec('PRAGMA journal_mode = WAL;');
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

    if (!schemaReady && !initialize) refuse('incomplete-schema', effectiveDbPath);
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

    if (initialize) verifyDerivedSchema(db);
  }

  function retire(keepLease = false) {
    const old = db;
    db = null;
    openedDbIdentity = null;
    if (old) closeConnection(maintenanceHolder || lease, old);
    if (maintenanceHolder && !maintenanceHolder.closed) refuse('unconfirmed-close', maintenanceHolder.file);
    if (lease && !lease.closed) refuse('unconfirmed-close', lease.file);
    if (!keepLease) {
      release(lease);
      lease = null;
    }
  }

  function initializeOwner(owner, retryCold = false) {
    const { op } = owner;
    const created = new Map();
    const trackedRecords = [];
    const releaseControls = () => {
      for (const rec of trackedRecords) {
        if (!rec.released) {
          reportWorkerControl(op, { key: rec.key }, 'released');
          rec.released = true;
        }
      }
    };
    try {
      verifyHolder(owner);
      if (revalidate(op).main) refuse('unexpected-publication', op.target);
      const markerPath = markerPathFor(op.target);
      const main = publishPrivateFile(op.target, created, null, {
        op, trackInitTemp: true, trackInitTarget: true, markerPath, trackedRecords,
      });
      const conn = openIndexDatabase(owner, { initializing: main, retryCold });
      try { configure(conn, true, op.deadline); }
      finally { closeConnection(owner, conn); }
      const ready = rewalk(op, true);
      verifyHolder(owner);
      if (!sameFile(main, ready.main) || !ready.main.size || ready.objects.size !== 1) {
        refuse('publication-residue', op.target);
      }
      const marker = publishPrivateFile(markerPath, created, {
        magic: 'agent-archive-viewer-derived-index-v4', targetBase: path.basename(op.target),
        dev: String(main.dev), ino: String(main.ino), completed: true,
      }, { op, trackInitTemp: true, trackedRecords });
      const done = rewalk(op);
      if (!sameFile(done.main, main) || !sameFile(done.marker, marker)) refuse('publication-changed', op.target);
      op.checked = done;
      releaseControls();
    } catch (err) {
      if (!owner.closed) refuse('unconfirmed-close', owner.file, 'Retained incomplete main and maintenance lock.');
      try { rollback(owner, created); }
      catch (failure) {
        const residue = [...created.keys()].map(file => path.basename(file)).join(', ');
        refuse('publication-residue', op.target, residue + ' (' + failure.message + ')');
      }
      releaseControls();
      throw err;
    }
  }

  function openOrdinary() {
    const holder = maintenanceHolder || lease;
    db = openIndexDatabase(holder);
    openedDbIdentity = holder.op.checked.main;
    configure(db, false, holder.op.deadline);
  }

  // The initiating connection is already quiescent and closed. Keep its
  // lease until the barrier is installed. Never roll back past a completed
  // publication even if the caller's handoff or single reopen fails.
  function createUnderExclusion(op, damaged = null) {
    const owner = reserve(op, lease);
    lease = null;
    let failure;
    try {
      let rebuild = !damaged;
      if (damaged) {
        const settled = revalidate(op).main;
        if (!sameFile(settled, damaged)) refuse('corruption-proof-changed', op.target);
        // SQLite close and the last draining peer may checkpoint WAL. Confirm
        // corruption again under exclusion against the settled physical main.
        try { probeSchema(owner); }
        catch (err) {
          if (!isConfirmedCorruptSqliteError(err)) throw err;
          invalidateCorrupt(owner, revalidate(op).main);
          rebuild = true;
        }
      }
      if (rebuild) initializeOwner(owner, !damaged);
      lease = handoff(owner);
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      try { release(owner); }
      catch (err) { if (!failure) throw err; }
    }
    openOrdinary();
  }

  function attemptCorruptSelfHeal(err, stage) {
    if (maintenanceHolder) return false;
    if (closed || !lease || !isConfirmedCorruptSqliteError(err) || (!db && !lease.closed)) return false;
    const op = lease.op;
    recoveryFailure = null;
    try {
      const damaged = revalidate(op).main;
      retire(true);
      createUnderExclusion(op, damaged);
    } catch (failure) {
      recoveryFailure = failure;
      initError = sanitizeIndexError(failure);
      try { retire(); }
      catch (error) { initError = sanitizeIndexError(error); }
      return false;
    }
    lastRecovery = { at: new Date().toISOString(), stage, reason: sanitizeIndexError(err) };
    unavailable = false;
    initError = globalSyncError = searchError = lastSyncAt = null;
    sourceSyncErrors.clear();
    sourceStats.clear();
    countedDocs = false;
    lastIndexedDocs = 0;
    return true;
  }

  function ensureDb() {
    if (closed || unavailable) return null;
    if (db) return db;
    openAttempts++;
    return attemptEnsureDb(performance.now() + OPEN_BUSY_TIMEOUT_MS, 0, 0);
  }

  function attemptEnsureDb(deadline, clearRetries, transientClearRetries) {
    if (closed || unavailable) return null;
    if (db) return db;
    try {
      if (effectiveDbPath === ':memory:') {
        db = new DatabaseSync(':memory:');
        configure(db, true);
      } else {
        if (maintenanceHolder) {
          const holder = maintenanceOwner && maintenanceHandles.get(maintenanceOwner);
          if (holder !== maintenanceHolder || holder.released || !holder.owner) refuse('maintenance-owner-required', dbPath);
          const op = holder.op;
          if (!['rebuild', 'vacuum'].includes(op.maintenanceOperation)) refuse('maintenance-owner-required', dbPath);
          const current = revalidate(op);
          if (!current.main) {
            if (op.maintenanceOperation !== 'rebuild') refuse('incomplete-publication', op.target);
            initializeOwner(holder);
            op.checked = rewalk(op);
          }
          validateMaintenanceSchema(holder, op.maintenanceOperation);
          openOrdinary();
          effectiveDbPath = op.target;
        } else {
          const openOptions = {
            purpose: 'use',
            config,
            protectedPaths,
            workerLeaseIdentity,
            deadline,
            enforceOpenWaitPolicy: true,
          };
          effectiveDbPath = ensurePrivateIndexDir(dbPath, { ...openOptions, purpose: 'init' });
          const op = operation(dbPath, openOptions);
          if (op.target !== effectiveDbPath) refuse('path-changed', dbPath);
          if (!op.checked.main) {
            createUnderExclusion(op);
          } else {
            lease = begin(op, false);
            const underLease = rewalk(op);
            if (!underLease.main) {
              op.checked = underLease;
              retire(true);
              createUnderExclusion(op);
            } else {
              try {
                probeSchema(lease);
                openOrdinary();
              } catch (err) {
                if (!attemptCorruptSelfHeal(err, 'init')) throw err;
              }
            }
          }
        }
      }
      if (lastSyncAt === null) {
        const row = db.prepare("SELECT val FROM index_state WHERE key = 'last_sync_at'").get();
        if (typeof row?.val === 'string' && row.val) lastSyncAt = row.val;
      }
      if (effectiveDbPath !== ':memory:') {
        db.exec('PRAGMA busy_timeout = ' + RUNTIME_BUSY_TIMEOUT_MS);
      }
      if (lease?.op) {
        lease.op.deadline = null;
        lease.op.enforceOpenWaitPolicy = false;
        if (lease.op.options && 'deadline' in lease.op.options) {
          lease.op.options = { ...lease.op.options, deadline: undefined };
        }
      }
      fts5Supported = true;
      initError = null;
      return db;
    } catch (err) {
      err = recoveryFailure ?? err;
      recoveryFailure = null;
      const uncertain = maintenanceHolder ? !maintenanceHolder.closed : lease && !db && !lease.closed;
      initError = initError || sanitizeIndexError(err);
      // An in-progress cold publisher can leave a temporarily incomplete main.
      // Refuse that call without touching its data, but re-admit on the next call.
      unavailable = Boolean(uncertain) || !(err.code === 'EINDEXMAINT' ||
        (err.code === 'EINDEXDIRPOLICY' && /Refusing (?:incomplete-publication|binding-changed|unsafe-index-object)/.test(err.message)) ||
        isTransientOpenError(err, false, effectiveDbPath));
      try { retire(); }
      catch (failure) {
        unavailable = true;
        initError = sanitizeIndexError(failure);
      }
      const isMaintBusy = err.code === 'EINDEXMAINT' && !err.unwaitableContention;
      const isBindingShift = err.code === 'EINDEXDIRPOLICY' && err.reason === 'binding-changed';
      const isTransientObject = err.code === 'EINDEXDIRPOLICY' &&
        (err.reason === 'incomplete-publication' || err.reason === 'unsafe-index-object');
      const isCtimeShift = err?.concurrentWriteCtimeShift === true;
      if (!unavailable && !maintenanceHolder && !lease &&
          (isMaintBusy || isBindingShift || isTransientObject || isCtimeShift) &&
          performance.now() < deadline) {
        const options = { purpose: 'use', config, protectedPaths };
        let state = inspectContentionState(dbPath, options, workerLeaseIdentity);
        if (state === 'active') {
          do {
            const remaining = deadline - performance.now();
            if (remaining <= 0) break;
            Atomics.wait(pauseWord, 0, 0, Math.min(remaining, 10 + Math.floor(Math.random() * 20)));
            state = inspectContentionState(dbPath, options, workerLeaseIdentity);
          } while (state === 'active' && performance.now() < deadline);
          if (state !== 'unwaitable' && performance.now() < deadline) {
            initError = null;
            return attemptEnsureDb(deadline, 0, 0);
          }
        } else if (state === 'clear') {
          // Static incomplete or unsafe files without a live contender get at most
          // one immediate re-check (covering the post-publish unlock boundary) so
          // orphaned residue fails closed without spinning. Claim/handoff EINDEXMAINT
          // collisions, mid-open binding transitions, and confirmed-inode peer WAL
          // ctime shifts jitter and retry in-budget.
          if (isTransientObject) {
            if (transientClearRetries < 1 && performance.now() < deadline) {
              initError = null;
              return attemptEnsureDb(deadline, clearRetries + 1, transientClearRetries + 1);
            }
          } else {
            const remaining = deadline - performance.now();
            if (remaining > 0) {
              if (isMaintBusy || isCtimeShift) {
                Atomics.wait(pauseWord, 0, 0, Math.min(remaining, 4 + Math.floor(Math.random() * 20)));
              }
              if (performance.now() < deadline) {
                initError = null;
                return attemptEnsureDb(deadline, clearRetries + 1, transientClearRetries);
              }
            }
          }
        } else if (isCtimeShift && clearRetries < 2 && performance.now() < deadline) {
          // Even if a same-PID peer holds a transient claim on an already-published
          // index, the peer write that shifted ctimeNs has already completed; allow
          // a non-blocking re-validation without calling Atomics.wait.
          initError = null;
          return attemptEnsureDb(deadline, clearRetries + 1, transientClearRetries);
        }
      }
      if (/fts5|no such module/i.test(initError)) fts5Supported = false;
      return null;
    }
  }

  const api = {
    get dbPath() { return effectiveDbPath; },

    isAvailable() {
      return Boolean(ensureDb()) && !getDegradedReason();
    },

    /** Read-only diagnostics; never opens the database. */
    peekState() {
      return { opened: Boolean(db), openAttempts };
    },

    /** Read-only health snapshot for worker diagnostics (A3-2.5); never opens the database. */
    peekHealth() {
      const degradedReason = getDegradedReason();
      return {
        attempted: openAttempts > 0,
        available: Boolean(db) && !closed && !unavailable && !degradedReason,
        degradedReason,
        indexedDocs: lastIndexedDocs,
      };
    },

    /**
     * True when this instance may keep serving after a configuration reload (AUD-034-04).
     * Uses lstat/stat only: it never opens the database or creates a file descriptor.
     * Requires the same resolved path and protection inputs, a healthy instance, a strict
     * recomputation of the protected inode set (any branch) that excludes the opened identity, and,
     * once opened, a path that still names that same single-link regular file. A lazy
     * instance qualifies only if it never attempted to open, so its first use still runs
     * the full open-time validation.
     */
    canReuse({ dbPath: nextDbPath = '', config: nextConfig, protectedPaths: nextProtected = [] } = {}) {
      if (closed || unavailable || getDegradedReason()) return false;
      if (effectiveDbPath === ':memory:' || typeof nextDbPath !== 'string' || !nextDbPath.trim()) return false;
      if (admitIndexPath(nextDbPath, { config: nextConfig, protectedPaths: nextProtected }).path !== effectiveDbPath) return false;
      if (protectionInputsKey(config, protectedPaths) !== protectionInputsKey(nextConfig, nextProtected)) return false;
      if (!db) return openAttempts === 0;
      if (!openedDbIdentity) return false;
      try {
        const lst = fs.lstatSync(effectiveDbPath, { bigint: true });
        if (
          lst.isSymbolicLink() ||
          !lst.isFile() ||
          lst.nlink !== 1n ||
          lst.dev !== openedDbIdentity.dev ||
          lst.ino !== openedDbIdentity.ino
        ) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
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

    syncSource(sourceId, catalogItems, extractMessagesFn, { scopeRoots = [], skippedPaths = [], isCancelled = null, _healedRetry = false } = {}) {
      // Cooperative cancel (R2.2, AUD-034-03b): checked before every micro-batch. Each batch commits
      // on its own, so a cancelled sync leaves whole batches behind and the next sync continues.
      // At least one batch is attempted before a cancel is honoured, so every cancelled attempt
      // still leaves durable progress (A-02).
      let batchesRun = 0;
      const cancelRequested = () => {
        if (batchesRun === 0 || typeof isCancelled !== 'function') return false;
        try { return Boolean(isCancelled()); } catch { return false; }
      };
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
            isCancelled,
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
            if (cancelRequested()) throw SYNC_CANCELLED;
            batchesRun++;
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
        if (cancelRequested()) throw SYNC_CANCELLED;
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
          if (cancelRequested()) throw SYNC_CANCELLED;
          batchesRun++;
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
        if (err === SYNC_CANCELLED) {
          // Not a failure: no error is recorded and last_sync_at is not advanced.
          if (syncedCount + deletedCount > 0) countedDocs = false;
          return {
            available: false,
            cancelled: true,
            reason: 'Index sync cancelled',
            synced: syncedCount,
            deleted: deletedCount,
            skipped,
            skippedIds,
            truncatedIds: [...preExistingTruncatedIds],
            total: seenEntries.size,
          };
        }
        if (!_healedRetry && isConfirmedCorruptSqliteError(err) && attemptCorruptSelfHeal(err, 'sync')) {
          return this.syncSource(sourceId, catalogItems, extractMessagesFn, {
            scopeRoots,
            skippedPaths,
            isCancelled,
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

      if (syncedCount + deletedCount > 0 || !countedDocs) {
        try {
          lastIndexedDocs = Number(conn.prepare('SELECT COUNT(*) AS cnt FROM index_meta').get()?.cnt || 0);
          countedDocs = true;
        } catch {}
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
        if (restrictList !== null && conn === db) {
          try { conn.exec('DELETE FROM temp._aav_allowed_keys'); } catch {}
        }
      }
    },

    /**
     * Health snapshot without SQL or an open attempt (R2.3): safe on the HTTP thread.
     * `indexedDocs` is the count last read by stats().
     */
    peekStats() {
      const degradedReason = getDegradedReason();
      const available = Boolean(db) && !closed && !unavailable && !degradedReason;
      return {
        ok: available,
        available,
        opened: Boolean(db),
        attempted: openAttempts > 0,
        retryable: !closed && !unavailable,
        fts5Supported: fts5Supported === false ? false : (db ? true : null),
        indexedDocs: lastIndexedDocs,
        lastSyncAt,
        degradedReason,
        ...(lastRecovery ? { lastRecovery } : {}),
        sources: Object.fromEntries(sourceStats.entries()),
      };
    },

    stats() {
      // Opens lazily on first use only; after a failed attempt it reports that attempt instead of
      // re-running the open (and its lock wait) here. Callers that need a retry use isAvailable().
      const conn = db || (openAttempts === 0 ? ensureDb() : null);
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
        lastIndexedDocs = indexedDocs;
        countedDocs = true;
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
      try { retire(Boolean(maintenanceHolder)); }
      catch (err) {
        initError = sanitizeIndexError(err);
        // A verified SQLite close and deferred control cleanup are separate.
        // Keep the pending holder and report its error without aborting callers'
        // shutdown. An uncertain close still throws and fences the holder.
        if (!lease?.closed) throw err;
        reportWorkerControl(lease.op, { key: lease.token, file: lease.file, token: lease.token,
          owner: lease.owner, id: lease.id, raw: lease.raw }, 'closed');
      }
    },
  };
  publicInstance = api;
  localIndexSnapshots.set(api, false);
  const originalIsAvailable = api.isAvailable;
  api.isAvailable = function isAvailableAndPublish() {
    const available = originalIsAvailable.call(api);
    localIndexSnapshots.set(api, available);
    return available;
  };
  const originalStats = api.stats;
  api.stats = function statsAndPublish() {
    const result = originalStats.call(api);
    localIndexSnapshots.set(api, Boolean(result.available));
    return result;
  };
  const originalPeekStats = api.peekStats;
  api.peekStats = function peekStatsAndPublish() {
    const result = originalPeekStats.call(api);
    localIndexSnapshots.set(api, Boolean(result.available));
    return result;
  };
  for (const method of ['syncSource', 'searchSource']) {
    const original = api[method];
    api[method] = function operationAndPublish(...args) {
      try { return original.apply(api, args); }
      finally { localIndexSnapshots.set(api, Boolean(originalPeekStats.call(api).available)); }
    };
  }
  const originalClose = api.close;
  api.close = function closeAndPublish() {
    try { return originalClose.call(api); }
    finally { localIndexSnapshots.set(api, false); }
  };
  return api;
}
