/**
 * Read-only workspace file browser & safe text/code reader.
 * Enforces realpath root containment, broad-root guard, sensitive-file blocking,
 * binary detection, directory detection, and secret redaction.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText } from './redact.mjs';

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILTER_RESULTS = 200;
const MAX_FILTER_DEPTH = 6;

const IMAGE_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  '.pytest_cache',
  '.mypy_cache',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
]);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.zstd', '.7z',
  '.sqlite', '.sqlite3', '.sqlite-wal', '.sqlite-shm', '.db', '.db-wal', '.db-shm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.webm', '.wav', '.ogg', '.mov',
  '.so', '.dll', '.dylib', '.exe', '.bin', '.o', '.a', '.pyc', '.wasm',
]);

const SAFE_TEMPLATE_SUFFIX_RE = /\.(?:example|sample|template|tpl|dist|schema\.json)$/i;
const SENSITIVE_EXT_RE = /\.(?:key|pem|p12|pfx|jks|kdbx|ppk|ovpn|token|secret|credentials|tfvars|tfstate|admin-token|sync-token)$|\.tfstate\.backup$/i;
const SENSITIVE_KEY_NAME_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub|\.[A-Za-z0-9_.-]+)?$|^(?:[A-Za-z0-9_.-]*[._-])?(?:vault|admin|sync|auth)[_-]token$|^\.(?:bash|zsh|sh|ash|fish|psql|mysql|sqlite|node_repl|python)_history$/i;
const SENSITIVE_REL_PATH_RE = /(?:^|\/)(?:\.kube\/config|\.aws\/(?:credentials|config)|\.docker\/config\.json|\.ssh\/[^/]+)$/i;

export const SENSITIVE_PATTERNS = [
  SENSITIVE_EXT_RE,
  SENSITIVE_KEY_NAME_RE,
  /^\.env(?:\.[\s\S]+|rc)?$/i,
  /\.local\.json$/i,
  /^(?:archive-viewer\.sim\.json|\.mcp\.json|mcp\.json|mcp_config\.json|claude_desktop_config\.json|\.claude\.json)$/i,
  /^service[-_]?account[\s\S]*\.json$/i,
  /^(?:infisical\.(?:json|token)|admin-credentials\.txt|auth\.json|credentials\.json|settings\.json|statev2\.sqlite(?:-wal|-shm)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|\.htpasswd|\.dockercfg|kubeconfig|shadow)$/i,
];

const EXT_LANG_MAP = {
  '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown',
  '.rst': 'plaintext', '.adoc': 'plaintext', '.txt': 'plaintext', '.log': 'plaintext',
  '.csv': 'plaintext', '.tsv': 'plaintext', '.tex': 'latex',
  '.py': 'python', '.pyw': 'python', '.pyi': 'python',
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.vue': 'xml', '.svelte': 'xml', '.astro': 'xml',
  '.json': 'json', '.jsonc': 'json', '.jsonl': 'json',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash', '.fish': 'bash', '.awk': 'bash', '.sed': 'bash',
  '.ps1': 'powershell', '.bat': 'dos', '.cmd': 'dos',
  '.yml': 'yaml', '.yaml': 'yaml',
  '.toml': 'ini', '.ini': 'ini', '.conf': 'ini', '.cfg': 'ini', '.properties': 'properties',
  '.service': 'ini', '.timer': 'ini', '.socket': 'ini', '.mount': 'ini',
  '.sql': 'sql', '.graphql': 'graphql', '.gql': 'graphql', '.proto': 'protobuf', '.prisma': 'plaintext',
  '.go': 'go', '.rs': 'rust', '.zig': 'plaintext', '.nim': 'plaintext',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp',
  '.java': 'java', '.kt': 'kotlin', '.kts': 'kotlin', '.scala': 'scala',
  '.swift': 'swift', '.dart': 'dart', '.cs': 'csharp',
  '.rb': 'ruby', '.php': 'php', '.lua': 'lua', '.pl': 'perl', '.r': 'r', '.jl': 'julia',
  '.ex': 'elixir', '.exs': 'elixir', '.erl': 'erlang', '.clj': 'clojure', '.hs': 'haskell',
  '.html': 'xml', '.htm': 'xml', '.xml': 'xml', '.svg': 'xml',
  '.css': 'css', '.scss': 'scss', '.sass': 'scss', '.less': 'less',
  '.diff': 'diff', '.patch': 'diff',
  '.dockerfile': 'dockerfile', '.tf': 'hcl', '.hcl': 'hcl', '.nix': 'nix',
  '.nginx': 'nginx', '.nft': 'ini', '.rules': 'ini',
  '.makefile': 'makefile', '.mk': 'makefile', '.cmake': 'cmake',
  '.gradle': 'groovy', '.groovy': 'groovy',
};

export function getBroadRoots() {
  const home = os.homedir();
  const set = new Set([
    '/',
    '/root',
    '/home',
    '/Users',
    '/etc',
    '/var',
    '/usr',
    '/opt',
    '/data',
    '/srv',
    '/mnt',
    '/run',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/tmp',
    '/private',
    '/private/etc',
    '/private/var',
    '/private/tmp',
    '/System',
  ]);
  if (home) {
    set.add(path.resolve(home));
    try { set.add((fs.realpathSync.native || fs.realpathSync)(home)); } catch {}
  }
  const tmp = os.tmpdir();
  if (tmp) {
    set.add(path.resolve(tmp));
    try { set.add((fs.realpathSync.native || fs.realpathSync)(tmp)); } catch {}
  }
  if (process.platform === 'win32') {
    const sysDrive = (process.env.SystemDrive || 'C:').replace(/\\+$/, '');
    for (const wp of [`${sysDrive}\\`, `${sysDrive}\\Users`, `${sysDrive}\\Windows`, `${sysDrive}\\Program Files`, `${sysDrive}\\Program Files (x86)`, `${sysDrive}\\ProgramData`]) {
      set.add(path.resolve(wp));
    }
  }
  return set;
}

export function isBroadRoot(p) {
  const norm = path.resolve(String(p || ''));
  if (path.parse(norm).root === norm) return true;
  const broad = getBroadRoots();
  if (broad.has(norm)) return true;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    const low = norm.toLowerCase();
    for (const b of broad) {
      if (b.toLowerCase() === low) return true;
    }
  }
  return false;
}

function normalizeWinBasename(base) {
  // Strip NTFS Alternate Data Stream suffix (`secret.key::$DATA`) and Win32 trailing dots/spaces (`secret.key.`)
  const noAds = base.includes(':') ? base.split(':')[0] : base;
  return noAds.replace(/[. ]+$/g, '') || base;
}

function isSensitiveNormalizedView(view) {
  const clean = view.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean) return false;
  const rawBase = path.posix.basename(clean);
  if (!rawBase) return false;
  const base = normalizeWinBasename(rawBase);
  if (SENSITIVE_EXT_RE.test(base) || SENSITIVE_KEY_NAME_RE.test(base)) return true;
  if (SENSITIVE_REL_PATH_RE.test(clean)) return true;
  if (SAFE_TEMPLATE_SUFFIX_RE.test(base)) return false;
  return SENSITIVE_PATTERNS.some(rx => rx.test(base));
}

export function isSensitivePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const trimmedCtrl = filePath.replace(/[\r\n\0]+$/g, '');
  if (!trimmedCtrl) return false;
  const candidates = [trimmedCtrl];
  if (/[\r\n\0]/.test(trimmedCtrl)) {
    candidates.push(trimmedCtrl.replace(/[\r\n\0]+/g, '-'));
    for (const part of trimmedCtrl.split(/[\r\n\0]+/)) {
      if (part) candidates.push(part);
    }
  }
  for (const cand of candidates) {
    const slashNorm = cand.replace(/\\/g, '/');
    if (isSensitiveNormalizedView(slashNorm)) return true;
    if (cand.includes('\\')) {
      if (isSensitiveNormalizedView(cand)) return true;
      const trimmedBackslash = cand.replace(/\\+$/, '');
      if (trimmedBackslash && isSensitiveNormalizedView(trimmedBackslash)) return true;
    }
  }
  return false;
}

export function isSensitiveName(name) {
  return isSensitivePath(name);
}

export function detectLanguage(filepath) {
  const base = path.basename(filepath).toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile';
  if (base === 'caddyfile') return 'nginx';
  if (base === 'vagrantfile' || base === 'gemfile' || base === 'rakefile') return 'ruby';
  if (base === 'jenkinsfile') return 'groovy';
  const ext = path.extname(base);
  return EXT_LANG_MAP[ext] || 'plaintext';
}

/**
 * Resolves a path to its filesystem-canonical form (`fs.realpathSync.native`),
 * preserving exact NTFS/APFS/POSIX directory casing.
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveCanonicalPath(targetPath) {
  return (fs.realpathSync.native || fs.realpathSync)(targetPath);
}

/**
 * Normalizes only a leading Windows drive letter (`c:\` -> `C:\`) while preserving
 * exact canonical directory/file segment casing.
 * @param {string} rawPath
 * @param {{ platform?: string, sep?: string }} [opts]
 * @returns {string}
 */
export function normalizeWindowsDriveLetter(rawPath, { platform = process.platform, sep = path.sep } = {}) {
  const str = String(rawPath || '');
  if (platform !== 'win32') return str;
  return str.replace(/\//g, sep).replace(/^[a-z]:/, m => m.toUpperCase());
}

function isEphemeralWorktreePath(p) {
  return /[/\\]\.t3[/\\]worktrees[/\\]|[/\\]\.git[/\\]worktrees[/\\]|[/\\]worktrees[/\\]/i.test(String(p || ''));
}

/**
 * Canonical authorization root set: every existing, non-broad candidate directory,
 * deduplicated by canonical path (explicit `configured` entries win the label/kind).
 * Never pruned — BUG-13 ancestor pruning is display-only (see `buildAllowedRoots`).
 * @param {Array<string | { path: string, label?: string, kind?: string, allowBroad?: boolean }>} [candidates]
 * @returns {Array<{ path: string, label: string, kind: string }>}
 */
export function buildAuthorizationRoots(candidates = []) {
  const rootsByPath = new Map();
  const resolved = new Map();

  for (const item of candidates) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    const rawLabel = typeof item === 'string' ? '' : item?.label || '';
    // Configured workspaceRoots can be strings or objects without a kind.
    const kind = item?.kind || 'configured';
    const allowBroad = Boolean(typeof item === 'object' && item?.allowBroad);

    if (!rawPath || typeof rawPath !== 'string') continue;
    const key = normalizeWindowsDriveLetter(rawPath);
    if (!resolved.has(key)) {
      let dir = null;
      try {
        const real = resolveCanonicalPath(rawPath);
        if (fs.statSync(real).isDirectory()) dir = real;
      } catch {}
      resolved.set(key, dir);
    }
    const real = resolved.get(key);
    if (!real) continue;
    if (!allowBroad && isBroadRoot(real)) continue;
    const seenKey = normalizeWindowsDriveLetter(real);
    const existing = rootsByPath.get(seenKey);
    if (existing && (existing.kind === 'configured' || kind !== 'configured')) continue;
    let label = rawLabel || path.basename(real) || real;
    if (kind !== 'configured' && isEphemeralWorktreePath(real) && !/\bworktree\b/i.test(label)) {
      label = `${label} (worktree)`;
    }
    rootsByPath.set(seenKey, { path: real, label, kind });
  }

  return [...rootsByPath.values()];
}

/**
 * Display root list for `/api/fs/roots` (BUG-13): the authorization set with
 * discovered roots that contain an explicit `configured` root hidden. Callers that
 * authorize access must use `buildAuthorizationRoots`, not this pruned list.
 * @param {Array<string | { path: string, label?: string, kind?: string, allowBroad?: boolean }>} [candidates]
 * @returns {Array<{ path: string, label: string, kind: string }>}
 */
export function buildAllowedRoots(candidates = []) {
  return pruneDisplayRoots(buildAuthorizationRoots(candidates));
}

/**
 * @param {Array<{ path: string, label: string, kind: string }>} roots
 * @returns {Array<{ path: string, label: string, kind: string }>}
 */
export function pruneDisplayRoots(roots) {
  const configured = roots.filter(root => root.kind === 'configured');
  return roots.filter(root => root.kind === 'configured' || !configured.some(explicit => (
    explicit.path !== root.path && isPathWithinRoot(explicit.path, root.path)
  )));
}

/**
 * Trailing-separator-aware canonical containment check.
 * Preserves exact canonical segment casing (including case-sensitive NTFS directories)
 * while normalizing Windows drive-letter casing (`c:\` vs `C:\`), drive roots, and UNC share roots.
 * @param {string} targetPath
 * @param {string} rootPath
 * @param {{ platform?: string, sep?: string }} [opts]
 * @returns {boolean}
 */
export function isPathWithinRoot(targetPath, rootPath, { platform = process.platform, sep = path.sep } = {}) {
  if (!targetPath || !rootPath) return false;
  const isWin = platform === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const norm = s => {
    const str = normalizeWindowsDriveLetter(s, { platform, sep });
    const parsedRoot = pathMod.parse(str).root;
    if (str === parsedRoot) return str;
    const sepRe = new RegExp(`${sep === '\\' ? '\\\\' : sep}+$`);
    return str.endsWith(sep) ? str.replace(sepRe, '') || parsedRoot : str;
  };
  const t = norm(targetPath);
  const r = norm(rootPath);
  if (!t || !r) return false;
  const prefix = r.endsWith(sep) ? r : r + sep;
  return t === r || t + sep === prefix || t.startsWith(prefix);
}

/**
 * Resolves `targetPath` via `resolveCanonicalPath` and verifies containment within `roots`.
 * @param {string} targetPath
 * @param {Array<{ path: string }>} roots
 * @returns {string}
 */
export function resolveSafePath(targetPath, roots) {
  if (!targetPath || typeof targetPath !== 'string') {
    const err = new Error('Missing path');
    err.statusCode = 400;
    throw err;
  }
  let real;
  try {
    real = resolveCanonicalPath(targetPath);
  } catch {
    const err = new Error(`Path not found: ${targetPath}`);
    err.statusCode = 404;
    throw err;
  }
  for (const rt of roots) {
    if (isPathWithinRoot(real, rt.path)) {
      return real;
    }
  }
  const err = new Error(`Path outside allowed workspace roots: ${targetPath}`);
  err.statusCode = 403;
  throw err;
}

export function listDirectory(targetPath, roots, filterQ = '') {
  const real = resolveSafePath(targetPath, roots);
  if (!fs.statSync(real).isDirectory()) {
    const err = new Error('Path is not a directory');
    err.statusCode = 400;
    throw err;
  }

  const entries = [];
  const qLow = String(filterQ || '').trim().toLowerCase();

  if (qLow) {
    const visitedDirs = new Set([real]);
    function walk(curDir, depth) {
      if (entries.length >= MAX_FILTER_RESULTS || depth > MAX_FILTER_DEPTH) return;
      let dirents;
      try { dirents = fs.readdirSync(curDir, { withFileTypes: true }); } catch { return; }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const de of dirents) {
        if (entries.length >= MAX_FILTER_RESULTS) break;
        const full = path.join(curDir, de.name);
        let isDir = de.isDirectory();
        let isFile = de.isFile();
        if (de.isSymbolicLink()) {
          let targetReal;
          try {
            targetReal = resolveSafePath(full, roots);
            const targetSt = fs.statSync(targetReal);
            isDir = targetSt.isDirectory();
            isFile = targetSt.isFile();
            if (isDir && visitedDirs.has(targetReal)) continue;
            if (isDir) visitedDirs.add(targetReal);
          } catch {
            continue;
          }
        }
        if (isDir) {
          if (IGNORE_DIRS.has(de.name)) continue;
          walk(full, depth + 1);
        } else if (isFile) {
          const rel = path.relative(real, full);
          if (!rel.toLowerCase().includes(qLow)) continue;
          let st;
          try { st = fs.statSync(full); } catch { continue; }
          entries.push({
            name: de.name,
            relPath: rel,
            path: full,
            isDir: false,
            size: st.size,
            mtime: Math.round(st.mtimeMs),
            ext: path.extname(de.name).toLowerCase(),
            sensitive: isSensitivePath(full) || isSensitivePath(rel),
          });
        }
      }
    }
    walk(real, 0);
  } else {
    let dirents;
    try { dirents = fs.readdirSync(real, { withFileTypes: true }); } catch (e) {
      const err = new Error(e.message);
      err.statusCode = 403;
      throw err;
    }
    const dirs = [];
    const files = [];
    for (const de of dirents) {
      const full = path.join(real, de.name);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      let isDir = st.isDirectory();
      if (st.isSymbolicLink()) {
        try {
          const targetReal = resolveSafePath(full, roots);
          const targetSt = fs.statSync(targetReal);
          isDir = targetSt.isDirectory();
          st = targetSt;
        } catch {
          isDir = false;
        }
      }
      if (isDir && IGNORE_DIRS.has(de.name)) continue;
      const item = {
        name: de.name,
        path: full,
        isDir,
        size: isDir ? 0 : st.size,
        mtime: Math.round(st.mtimeMs),
        ext: isDir ? '' : path.extname(de.name).toLowerCase(),
        sensitive: isDir ? false : isSensitivePath(full),
      };
      if (isDir) dirs.push(item);
      else files.push(item);
    }
    dirs.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    files.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    entries.push(...dirs, ...files);
  }

  const parent = path.dirname(real);
  let parentAllowed = false;
  if (parent !== real) {
    try { resolveSafePath(parent, roots); parentAllowed = true; } catch {}
  }

  return {
    ok: true,
    path: real,
    parent: parentAllowed ? parent : null,
    entries,
  };
}

export function readFileSafe(targetPath, roots, opts = {}) {
  const maxBytes = Number(opts.maxFileBytes || DEFAULT_MAX_FILE_BYTES);
  const real = resolveSafePath(targetPath, roots);
  const st = fs.statSync(real);
  if (st.isDirectory()) {
    const err = new Error('Path is a directory');
    err.statusCode = 400;
    err.isDir = true;
    throw err;
  }
  if (!st.isFile()) {
    const err = new Error('Path is not a file');
    err.statusCode = 400;
    throw err;
  }
  const name = path.basename(real);
  if (isSensitivePath(real) || isSensitivePath(targetPath)) {
    const err = new Error(`Sensitive file blocked for read-only viewer: ${name}`);
    err.statusCode = 403;
    throw err;
  }

  const ext = path.extname(name).toLowerCase();
  const lang = detectLanguage(real);
  const isMarkdown = ext === '.md' || ext === '.markdown' || ext === '.mdx';
  const isImage = Object.hasOwn(IMAGE_MIME_MAP, ext);
  const mime = IMAGE_MIME_MAP[ext] || '';

  if (BINARY_EXTS.has(ext)) {
    return {
      ok: true,
      path: real,
      name,
      ext,
      lang,
      isMarkdown: false,
      isImage,
      mime,
      size: st.size,
      mtime: Math.round(st.mtimeMs),
      binary: true,
      truncated: false,
      lineCount: 0,
      content: '',
    };
  }

  const fd = fs.openSync(real, 'r');
  let buf;
  let bytesRead = 0;
  try {
    buf = Buffer.alloc(Math.min(st.size, maxBytes + 1));
    bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(fd);
  }

  const truncated = bytesRead > maxBytes || st.size > maxBytes;
  const slice = buf.subarray(0, Math.min(bytesRead, maxBytes));

  const probeLen = Math.min(slice.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (slice[i] === 0) {
      return {
        ok: true,
        path: real,
        name,
        ext,
        lang,
        isMarkdown: false,
        size: st.size,
        mtime: Math.round(st.mtimeMs),
        binary: true,
        truncated: false,
        lineCount: 0,
        content: '',
      };
    }
  }

  // A byte boundary can split a credential before its closing delimiter.
  // Leave the incomplete line out of the preview so it cannot bypass redaction.
  const textBytes = truncated ? slice.subarray(0, slice.lastIndexOf(0x0a) + 1) : slice;
  const content = redactText(textBytes.toString('utf8'));
  const lineCount = content ? content.split('\n').length : 0;
  return {
    ok: true,
    path: real,
    name,
    ext,
    lang,
    isMarkdown,
    isImage,
    mime,
    size: st.size,
    mtime: Math.round(st.mtimeMs),
    binary: false,
    truncated,
    lineCount,
    content,
  };
}

export function readRawMediaSafe(targetPath, roots, opts = {}) {
  const maxBytes = Number(opts.maxImageBytes || DEFAULT_MAX_IMAGE_BYTES);
  const real = resolveSafePath(targetPath, roots);
  const st = fs.statSync(real);
  if (!st.isFile()) {
    const err = new Error('Path is not a file');
    err.statusCode = 400;
    throw err;
  }
  const name = path.basename(real);
  if (isSensitivePath(real) || isSensitivePath(targetPath)) {
    const err = new Error(`Sensitive file blocked: ${name}`);
    err.statusCode = 403;
    throw err;
  }
  const ext = path.extname(name).toLowerCase();
  const mime = IMAGE_MIME_MAP[ext];
  if (!mime) {
    const err = new Error(`Unsupported media type for raw preview: ${ext || '(none)'}`);
    err.statusCode = 415;
    throw err;
  }
  if (st.size > maxBytes) {
    const err = new Error(`Image exceeds preview size limit (${st.size} > ${maxBytes} bytes)`);
    err.statusCode = 413;
    throw err;
  }
  return {
    path: real,
    name,
    ext,
    mime,
    size: st.size,
    buffer: fs.readFileSync(real),
  };
}
