#!/usr/bin/env node
/**
 * L1 Static Invariants Gate (<1s):
 * Mechanically locks cross-layer security & structural invariants so sibling drift
 * cannot silently regress across future commits.
 *
 * Invariants enforced:
 *  - INV-01: Client `ViewerKit.SENSITIVE_NAME_RE` (`public/file-viewer.js`) agrees 100%
 *            with server `isSensitiveName()` (`lib/core/fs-browser.mjs`) across credential & benign samples.
 *  - INV-02: `Dockerfile` copies every documentation asset served by `/api/docs/manual`
 *            (`README.md`, `docs`) and drops privileges via non-root `USER`.
 *  - INV-03: Zero unescaped SQLite `LIKE ?` wildcards (every `LIKE ?` in `lib/` has `ESCAPE`).
 *  - INV-04: Zero raw `fetch(` calls in `public/file-viewer.js` bypassing `vkFetch` auth wrapper,
 *            and zero inline `<script>` / `on*=` attributes in `public/*.html`.
 *  - INV-05: Every `.mjs` and `.js` source file in `bin/`, `lib/`, `public/`, `scripts/`, `test/`
 *            passes Node syntax validation (`node --check`).
 *  - INV-06: Zero bare `fs.realpathSync(` calls in `bin/`, `lib/`, `scripts/`, `test/`
 *            (always use `resolveCanonicalPath()` or `(fs.realpathSync.native || fs.realpathSync)()`
 *            so Windows 8.3 short paths such as `RUNNER~1` expand consistently).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { isSensitivePath } from '../lib/core/fs-browser.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const errors = [];

function fail(id, msg) {
  errors.push(`[${id}] ${msg}`);
}

// --- INV-01: Client vs Server Sensitive Path & Filename Parity ---
{
  const vkSrc = fs.readFileSync(path.join(ROOT, 'public', 'file-viewer.js'), 'utf8');
  const ctx = {
    window: { location: { search: '', pathname: '/' }, history: { replaceState() {} }, addEventListener() {} },
    document: { documentElement: { setAttribute() {}, style: { setProperty() {} } }, getElementById() { return null; }, addEventListener() {} },
    localStorage: { getItem() { return null; }, setItem() {} },
    URLSearchParams,
    console,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(vkSrc, ctx, { filename: 'public/file-viewer.js' });
  const clientCheck = ctx.window.ViewerKit?.isSensitivePath;
  const clientRe = ctx.window.ViewerKit?.SENSITIVE_NAME_RE;
  if (typeof clientCheck !== 'function' || typeof clientRe?.test !== 'function') {
    fail('INV-01', 'ViewerKit.isSensitivePath / SENSITIVE_NAME_RE are not exported on window.ViewerKit');
  } else {
    const samples = [
      // Must be blocked on both client and server (including path-aware & POSIX backslash/newline vectors)
      ['.env', true],
      ['.env.local', true],
      ['.env.production', true],
      ['config/.env.prod', true],
      ['.env.prod\\notes.md', true],
      ['.envrc', true],
      ['server.key', true],
      ['cert.pem', true],
      ['tls.pem\\', true],
      ['keystore.p12', true],
      ['service.token', true],
      ['api.secret', true],
      ['gcp.credentials', true],
      ['prod.tfvars', true],
      ['terraform.tfstate', true],
      ['infra/terraform.tfstate', true],
      ['terraform.tfstate.backup', true],
      ['id_rsa', true],
      ['id_rsa\n', true],
      ['id_rsa.example', true],
      ['id_ed25519', true],
      ['id_ed25519.pub', true],
      ['.vault-token', true],
      ['.bash_history', true],
      ['secret.key.', true],
      ['secret.key::$DATA', true],
      ['.ssh/github_key', true],
      ['archive-viewer.local.json', true],
      ['settings.local.json', true],
      ['archive-viewer.sim.json', true],
      ['.mcp.json', true],
      ['mcp.json', true],
      ['mcp_config.json', true],
      ['claude_desktop_config.json', true],
      ['.claude.json', true],
      ['service-account-prod.json', true],
      ['service-account\nprod.json', true],
      ['infisical.json', true],
      ['infisical.token', true],
      ['admin-credentials.txt', true],
      ['auth.json', true],
      ['credentials.json', true],
      ['settings.json', true],
      ['statev2.sqlite', true],
      ['statev2.sqlite-wal', true],
      ['statev2.sqlite-shm', true],
      ['.netrc', true],
      ['.npmrc', true],
      ['.pypirc', true],
      ['.git-credentials', true],
      ['.pgpass', true],
      ['.htpasswd', true],
      ['.dockercfg', true],
      ['kubeconfig', true],
      ['.kube/config', true],
      ['/workspace/ops/.kube/config', true],
      ['.aws/credentials', true],
      ['.docker/config.json', true],
      ['.ssh/config', true],
      ['shadow', true],
      // Must be allowed on both client and server (including safe template suffixes)
      ['.env.example', false],
      ['config/settings.yaml.sample', false],
      ['README.md', false],
      ['docs/README.md', false],
      ['archive-viewer.json', false],
      ['package.json', false],
      ['src/config.json', false],
      ['tsconfig.json', false],
      ['router.ts', false],
      ['index.html', false],
      ['env-schema.ts', false],
    ];
    for (const [samplePath, expected] of samples) {
      const srv = isSensitivePath(samplePath);
      const cli = clientCheck(samplePath);
      if (srv !== expected || cli !== expected) {
        fail(
          'INV-01',
          `Sensitive blocklist mismatch on ${JSON.stringify(samplePath)}: expected=${expected}, server=${srv}, client=${cli}`,
        );
      }
    }
  }
}

// --- INV-02: Dockerfile Asset, Permission, Non-Root User & Dev-Doc Packaging Isolation ---
{
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (!Array.isArray(pkg.files) || !pkg.files.includes('docs/*.md')) {
    fail('INV-02', 'package.json#files must include "docs/*.md" so user manuals ship in npm pack');
  }
  if (
    Array.isArray(pkg.files) &&
    pkg.files.some(p => {
      const norm = String(p).trim().replace(/\/+$/, '');
      return norm === 'docs' || /^docs\/(?:\*\*|dev\b)/.test(norm);
    })
  ) {
    fail('INV-02', 'package.json#files must not include bare "docs", "docs/**", or "docs/dev/*" (maintainer docs stay out of npm pack)');
  }
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  if (!/^COPY\s+.*\bREADME\.md\b/m.test(dockerfile)) {
    fail('INV-02', 'Dockerfile must COPY README.md for /api/docs/manual?doc=readme');
  }
  if (
    !/^COPY\s+.*\bdocs\/USER-GUIDE\.md\b.*\bdocs\/MANUAL\.md\b\s+\.\/docs\/?\s*$/m.test(dockerfile) ||
    /^COPY\s+docs(?:\s|\/dev\b)/m.test(dockerfile)
  ) {
    fail('INV-02', 'Dockerfile must explicitly COPY docs/USER-GUIDE.md and docs/MANUAL.md (never bare COPY docs or docs/dev)');
  }
  if (!/\bchmod\s+-R\s+a\+rX\s+\/app\b/.test(dockerfile)) {
    fail('INV-02', 'Dockerfile must normalize /app read/traverse permissions (chmod -R a+rX /app) before USER node');
  }
  if (!/^USER\s+(?!root\b)\S+/m.test(dockerfile)) {
    fail('INV-02', 'Dockerfile must drop privileges to a non-root USER');
  }
  const dockerignorePath = path.join(ROOT, '.dockerignore');
  if (!fs.existsSync(dockerignorePath)) {
    fail('INV-02', '.dockerignore must exist to prevent .git, *.local.json, and docs/dev from entering Docker build context');
  } else {
    const di = fs.readFileSync(dockerignorePath, 'utf8');
    const diLines = di.split(/\r?\n/).map(s => s.trim());
    for (const entry of ['.git', '*.local.json', 'docs/dev']) {
      if (!diLines.includes(entry)) {
        fail('INV-02', `.dockerignore missing required exclusion: ${entry}`);
      }
    }
    if (diLines.some(l => /^!docs(?:\b|\/)/.test(l))) {
      fail('INV-02', '.dockerignore must not re-include docs/dev via negated !docs rules');
    }
  }
  const gitattrPath = path.join(ROOT, '.gitattributes');
  if (!fs.existsSync(gitattrPath) || !/\beol=lf\b/.test(fs.readFileSync(gitattrPath, 'utf8'))) {
    fail('INV-02', '.gitattributes must enforce eol=lf so Windows git checkouts preserve public/vendor/* SHA-256 hashes');
  }
}

// --- INV-03: SQLite LIKE Wildcard Escape Discipline ---
function listFilesRec(dir, filterFn, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'vendor') continue;
    const fp = path.join(dir, ent.name);
    if (ent.isDirectory()) listFilesRec(fp, filterFn, acc);
    else if (ent.isFile() && filterFn(fp)) acc.push(fp);
  }
  return acc;
}

{
  const libFiles = listFilesRec(path.join(ROOT, 'lib'), fp => fp.endsWith('.mjs'));
  for (const fp of libFiles) {
    const src = fs.readFileSync(fp, 'utf8');
    const rel = path.relative(ROOT, fp);
    const unescapedRe = /\bLIKE\s+\?(?!\s+ESCAPE\b)/gi;
    let m;
    while ((m = unescapedRe.exec(src))) {
      const line = src.slice(0, m.index).split('\n').length;
      fail('INV-03', `${rel}:${line} uses "LIKE ?" without an explicit ESCAPE clause`);
    }
  }
}

// --- INV-04: Frontend Authenticated Fetch Wrapper & CSP-Clean HTML ---
{
  const vkPath = path.join(ROOT, 'public', 'file-viewer.js');
  const vkLines = fs.readFileSync(vkPath, 'utf8').split('\n');
  vkLines.forEach((line, idx) => {
    // Allow `global.fetch(` on the vkFetch initializer; forbid bare `fetch(` elsewhere
    if (/(?<![.\w])fetch\s*\(/.test(line)) {
      fail('INV-04', `public/file-viewer.js:${idx + 1} calls bare fetch() instead of vkFetch()`);
    }
  });

  const htmlFiles = listFilesRec(path.join(ROOT, 'public'), fp => fp.endsWith('.html'));
  for (const fp of htmlFiles) {
    const html = fs.readFileSync(fp, 'utf8');
    const rel = path.relative(ROOT, fp);
    const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
    for (const tag of scriptTags) {
      if (!/\bsrc\s*=/i.test(tag)) {
        fail('INV-04', `${rel} contains an inline <script> tag without src=: ${tag}`);
      }
    }
    if (/\son[a-z]+\s*=/i.test(html)) {
      fail('INV-04', `${rel} contains an inline DOM event handler attribute (on*=)`);
    }
  }
}

// --- INV-05: Fast Syntax Validation Across All Source & Test Files ---
{
  const codeDirs = ['bin', 'lib', 'public', 'scripts', 'test'];
  const jsFiles = [];
  for (const d of codeDirs) {
    listFilesRec(path.join(ROOT, d), fp => fp.endsWith('.mjs') || fp.endsWith('.js'), jsFiles);
  }
  for (const fp of jsFiles) {
    try {
      execFileSync(process.execPath, ['--check', fp], { stdio: 'pipe' });
    } catch (err) {
      const rel = path.relative(ROOT, fp);
      const stderr = err.stderr ? err.stderr.toString('utf8').trim() : err.message;
      fail('INV-05', `Syntax error in ${rel}: ${stderr}`);
    }
  }
}

// --- INV-06: Canonical realpathSync.native Discipline (Windows 8.3 Short-Path Safety) ---
{
  const scanDirs = ['bin', 'lib', 'scripts', 'test'];
  const files = [];
  for (const d of scanDirs) {
    listFilesRec(path.join(ROOT, d), fp => fp.endsWith('.mjs') || fp.endsWith('.js'), files);
  }
  const bareRealpathRe = /(?<!\|\|\s*)fs\.realpathSync\s*\(/g;
  for (const fp of files) {
    if (fp === fileURLToPath(import.meta.url)) continue;
    const src = fs.readFileSync(fp, 'utf8');
    const rel = path.relative(ROOT, fp);
    let m;
    while ((m = bareRealpathRe.exec(src))) {
      const line = src.slice(0, m.index).split('\n').length;
      fail(
        'INV-06',
        `${rel}:${line} calls bare fs.realpathSync() instead of resolveCanonicalPath() or (fs.realpathSync.native || fs.realpathSync)()`,
      );
    }
  }
}

if (errors.length > 0) {
  console.error('[invariants] FAILED:');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log('[invariants] OK — all L1 static security & architecture invariants verified.');
