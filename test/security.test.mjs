import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { buildAllowedRoots, readFileSafe, resolveSafePath } from '../lib/core/fs-browser.mjs';
import { redactText } from '../lib/core/redact.mjs';
import { assertBindPolicy, CSP_HEADER } from '../lib/core/security.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

test('Security: broad-root guard, symlink escape, sensitive files, and redaction', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sec-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ws = path.join(tmp, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  const fakeGh = 'ghp_' + '1234567890abcdefghijklmno';
  fs.writeFileSync(path.join(ws, 'README.md'), `# Hello\n\ntoken=${fakeGh}\nsha=034c2853af53217fa8cb24ebc7819716d287a628\n`);
  fs.writeFileSync(path.join(ws, '.env'), 'SECRET_KEY=supersecretvalue123\n');
  fs.writeFileSync(path.join(ws, 'settings.json'), '{"secret":"x"}\n');
  const outsideDir = path.join(tmp, 'outside-secret');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'passwd'), 'root:x:0:0\n');
  if (process.platform === 'win32') {
    fs.symlinkSync(outsideDir, path.join(ws, 'escape.txt'), 'junction');
  } else {
    fs.symlinkSync('/etc/passwd', path.join(ws, 'escape.txt'));
  }

  // Broad roots (/root, $HOME, /, /etc) must be rejected automatically
  const roots = buildAllowedRoots(['/', '/root', os.homedir(), '/etc', ws]);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].path, (fs.realpathSync.native || fs.realpathSync)(ws));

  // Normal .md file reads and redacts secrets while keeping 40-char git SHA intact
  const md = readFileSafe(path.join(ws, 'README.md'), roots);
  assert.equal(md.ok, true);
  assert.equal(md.isMarkdown, true);
  assert.doesNotMatch(md.content, /ghp_123456/);
  assert.match(md.content, /034c2853af53217fa8cb24ebc7819716d287a628/);

  // Sensitive filenames blocked with 403
  assert.throws(() => readFileSafe(path.join(ws, '.env'), roots), err => err.statusCode === 403);
  assert.throws(() => readFileSafe(path.join(ws, 'settings.json'), roots), err => err.statusCode === 403);

  // Symlink escape blocked with 403
  assert.throws(() => resolveSafePath(path.join(ws, 'escape.txt'), roots), err => err.statusCode === 403);

  // Directory open returns structured isDir: true
  assert.throws(() => readFileSafe(ws, roots), err => err.statusCode === 400 && err.isDir === true);

  // Non-loopback bind policy requires authToken or explicit opt-in
  assert.throws(() => assertBindPolicy({ host: '0.0.0.0', authToken: '', allowInsecureLan: false }));
  assert.doesNotThrow(() => assertBindPolicy({ host: '0.0.0.0', authToken: 'secret123', allowInsecureLan: false }));
  assert.doesNotThrow(() => assertBindPolicy({ host: '127.0.0.1', authToken: '', allowInsecureLan: false }));

  // Redact rules sanity (construct test strings dynamically so hygiene gate stays clean)
  const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const fakeUrl = 'postgres://admin:supersecret99@db.example.com/app';
  assert.match(redactText(fakeAws), /AWS_KEY_REDACTED/);
  assert.match(redactText(fakeUrl), /URL_PASSWORD_REDACTED/);
});

test('Security: HTTP auth token, CSRF check, and strict CSP without inline script', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-http-sec-'));
  let secSrv = null;
  t.after(() => {
    if (secSrv) secSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    authToken: 'test-token-42',
    disableAutoDiscovery: true,
    workspaceRoots: [tmp],
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  secSrv = server;
  const base = `http://127.0.0.1:${server.address().port}`;

  // Index has strict CSP (script-src 'self', zero unsafe-inline)
  const idx = await fetch(`${base}/`);
  assert.equal(idx.status, 200);
  const csp = idx.headers.get('content-security-policy');
  assert.equal(csp, CSP_HEADER);
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);

  // API requires auth
  const unauth = await fetch(`${base}/api/health`);
  assert.equal(unauth.status, 401);

  // Bearer token succeeds
  const authed = await fetch(`${base}/api/health`, {
    headers: { Authorization: 'Bearer test-token-42' },
  });
  assert.equal(authed.status, 200);
  const h = await authed.json();
  assert.equal(h.authEnabled, true);

  // Login without CSRF fails 403
  const noCsrf = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'test-token-42' }),
  });
  assert.equal(noCsrf.status, 403);

  // Login with CSRF sets HttpOnly SameSite=Strict cookie
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: JSON.stringify({ token: 'test-token-42' }),
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie') || '', /aav_token=test-token-42.*HttpOnly.*SameSite=Strict/);
});

test('ViewerKit: SAFE_URI_REGEXP allows file:// & relative .md while blocking XSS schemes', () => {
  const code = fs.readFileSync(new URL('../public/file-viewer.js', import.meta.url), 'utf8');
  const ctx = {
    window: { location: { search: '', pathname: '/' }, history: { replaceState() {} }, addEventListener() {} },
    document: { documentElement: { setAttribute() {}, style: { setProperty() {} } }, getElementById() { return null; }, addEventListener() {} },
    localStorage: { getItem() { return null; }, setItem() {} },
    URLSearchParams,
    console,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(code, ctx);
  const VK = ctx.window.ViewerKit;

  assert.equal(VK.SAFE_URI_REGEXP.test('file:///tmp/demo/docs/PLAN.md'), true);
  assert.equal(VK.SAFE_URI_REGEXP.test('t3-thread://v2/env/11111111-2222-4333-8444-555555555555'), true);
  assert.equal(VK.SAFE_URI_REGEXP.test('t3-thread://v2/env/mcp:launch:42c9dd95a2b3c4d5'), true);
  assert.equal(VK.SAFE_URI_REGEXP.test('dsh-session://session-11111111-2222-4333-8444-555555555555'), true);
  assert.equal(VK.SAFE_URI_REGEXP.test('dsh://session/session-11111111-2222-4333-8444-555555555555'), true);
  assert.equal(VK.SAFE_URI_REGEXP.test('docs/PLAN.md'), true);
  assert.equal(VK.SAFE_URI_REGEXP.test('javascript:alert(1)'), false);
  assert.equal(VK.SAFE_URI_REGEXP.test('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(VK.SAFE_URI_REGEXP.test('vbscript:msgbox(1)'), false);

  assert.equal(typeof VK.parseSessionLink, 'function');
  const dshParsed = VK.parseSessionLink('dsh-session://session-11111111-2222-4333-8444-555555555555');
  assert.deepEqual(
    dshParsed && { source: dshParsed.source, id: dshParsed.id },
    { source: 'dsh', id: 'session-11111111-2222-4333-8444-555555555555' },
  );
  const t3Parsed = VK.parseSessionLink('t3-thread://v2/env/mcp:launch:42c9dd95a2b3c4d5');
  assert.deepEqual(
    t3Parsed && { source: t3Parsed.source, id: t3Parsed.id },
    { source: 't3', id: 'mcp:launch:42c9dd95a2b3c4d5' },
  );

  const rel = VK.parseFileHref('../README.md#L12', '/opt/demo/docs');
  assert.equal(rel.path, '/opt/demo/README.md');
  assert.equal(rel.line, 12);
});
