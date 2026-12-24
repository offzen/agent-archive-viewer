import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { parseCli } from '../bin/archive-viewer.mjs';
import { resolveConfig } from '../lib/config.mjs';
import { renderSessionMarkdown } from '../lib/core/export.mjs';
import { buildAllowedRoots, isSensitiveName, listDirectory, readFileSafe } from '../lib/core/fs-browser.mjs';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { compileUserRegex, escapeSqlLike } from '../lib/core/query-utils.mjs';
import { redactText } from '../lib/core/redact.mjs';
import { parseSearchText } from '../lib/mcp/compare.mjs';
import { normalizeMcpLaunchTarget } from '../lib/mcp/onboarding.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { extractTgzPureNode } from '../scripts/run-functional-e2e.mjs';
import { createClaudeAdapter, createCodexAdapter } from '../lib/sources/claude-codex-adapter.mjs';
import { createDshAdapter } from '../lib/sources/dsh-adapter.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN = path.join(REPO_ROOT, 'bin', 'archive-viewer.mjs');
const RECALL_BIN = path.join(REPO_ROOT, 'bin', 'dsh-recall.mjs');

async function listenLocal(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

/**
 * Interactive VM SPA harness with real `keydown` event dispatch on `document` and `window`,
 * child modal tracking on `document.body`, and controllable async `fetchHandler`.
 */
function createInteractiveSpaHarness({ initialSearch = '', fetchHandler, initialStorage = {}, lang = 'en-US' } = {}) {
  const storage = new Map(Object.entries(initialStorage));
  const elementsById = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  const bodyChildren = [];

  function makeClassList(el) {
    const set = new Set();
    return {
      add(...names) { names.forEach(n => { if (n) set.add(n); }); el._syncClass(); },
      remove(...names) { names.forEach(n => set.delete(n)); el._syncClass(); },
      toggle(name, force) {
        if (force === undefined) {
          if (set.has(name)) { set.delete(name); el._syncClass(); return false; }
          set.add(name); el._syncClass(); return true;
        }
        if (force) set.add(name); else set.delete(name);
        el._syncClass();
        return Boolean(force);
      },
      contains(name) { return set.has(name); },
      _fromString(str) {
        set.clear();
        String(str || '').split(/\s+/).filter(Boolean).forEach(c => set.add(c));
      },
      _toString() { return [...set].join(' '); },
    };
  }

  function parseHtmlItems(html) {
    const items = [];
    const itemRe = /<div\s+class="item([^"]*)"\s+data-id="([^"]*)"\s+data-src="([^"]*)"/g;
    let m;
    while ((m = itemRe.exec(html))) {
      const el = createElement('div');
      el.className = `item${m[1]}`;
      el.dataset.id = m[2];
      el.dataset.src = m[3];
      items.push(el);
    }
    return items;
  }

  function registerInnerIds(html) {
    const idRe = /\bid="([^"]+)"/g;
    let m;
    while ((m = idRe.exec(html))) {
      if (!elementsById.has(m[1])) {
        createElement('div', m[1]);
      }
    }
  }

  function createElement(tag = 'div', id = '') {
    const listeners = new Map();
    let clsStr = '';
    let htmlStr = '';
    let childItems = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      value: '',
      checked: false,
      disabled: false,
      title: '',
      placeholder: '',
      textContent: '',
      dataset: {},
      style: { setProperty() {} },
      options: Array.from({ length: 6 }, () => ({ textContent: '', value: '', disabled: false })),
      onclick: null,
      _syncClass() { clsStr = el.classList._toString(); },
      get className() { return clsStr; },
      set className(v) { clsStr = String(v || ''); el.classList._fromString(clsStr); },
      get innerHTML() { return htmlStr; },
      set innerHTML(v) {
        htmlStr = String(v || '');
        childItems = parseHtmlItems(htmlStr);
        registerInnerIds(htmlStr);
      },
      setAttribute(k, v) {
        el[k] = String(v);
        if (k === 'id' && v) elementsById.set(String(v), el);
      },
      getAttribute(k) { return el[k] ?? null; },
      appendChild(child) {
        if (child?.id) elementsById.set(child.id, child);
        if (el === bodyEl) bodyChildren.push(child);
      },
      remove() {
        if (el.id) elementsById.delete(el.id);
      },
      closest() { return null; },
      focus() {},
      select() {},
      scrollIntoView() {},
      normalize() {},
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click() {
        const evt = { preventDefault() {}, stopPropagation() {}, target: el };
        if (typeof el.onclick === 'function') el.onclick(evt);
        for (const fn of listeners.get('click') || []) fn(evt);
      },
      querySelector(sel) {
        if (sel.startsWith('option[value=')) return { disabled: false };
        if (sel.startsWith('#')) return elementsById.get(sel.slice(1)) || createElement('div', sel.slice(1));
        return createElement('div');
      },
      querySelectorAll(sel) {
        if (sel === '.item' || sel === '#list .item') return childItems;
        return [];
      },
    };
    el.classList = makeClassList(el);
    if (id) elementsById.set(id, el);
    return el;
  }

  const bodyEl = createElement('body');
  const knownIds = [
    'splitHost', 'fileDrawer', 'drawerResizer', 'q', 'role', 'dateRange', 'lblRegex', 'regex',
    'regexWrap', 'dateSince', 'dateUntil', 'mcpMode', 'mcpScope', 'filterSep', 'filterZone',
    'grpMcpTools', 'btnSearch', 'btnReset', 'btnCompare', 'btnInspector', 'btnReload',
    'btnEditorCfg', 'btnShortcuts', 'btnFontDown', 'btnFontUp', 'btnLang', 'btnHelp',
    'btnHelpGuide', 'btnHelpManual', 'btnHelpReadme', 'btnHelpBack', 'tabSessions', 'tabFiles', 'btnBrowseWs',
    'btnCopyId', 'btnExport', 'btnRecall', 'lblRecallRestart', 'chkRecallRestart', 'recallRestartWrap',
    'btnOutline', 'btnInFind', 'inFindInp', 'inFindBar', 'inFindCount', 'inFindNext', 'inFindPrev',
    'inFindClose', 'outlineTitle', 'outlinePanel', 'outlineList', 'outlineClose', 'emptyMsg',
    'btnStar', 'sourceBar', 'groupBar', 'statusLine', 'list', 'viewerHead', 'vTitle', 'vSub',
    'messages', 'paneSessions', 'paneFiles', 'healthBadge', 'toast', 'btnToggleTheme',
    'btnToggleSidebar', 'mainLayout', 'btnWidth',
  ];
  for (const id of knownIds) createElement('div', id);
  elementsById.get('mcpMode').value = 'hybrid';
  elementsById.get('mcpScope').value = 'curated';

  const loc = { pathname: '/', search: initialSearch, href: '/' + initialSearch };
  const win = {
    location: loc,
    history: {
      replaceState(_st, _title, target) {
        const qIdx = String(target).indexOf('?');
        loc.pathname = qIdx >= 0 ? target.slice(0, qIdx) : target;
        loc.search = qIdx >= 0 ? target.slice(qIdx) : '';
        loc.href = target;
      },
    },
    navigator: { language: lang, clipboard: { writeText() {} } },
    matchMedia: () => ({ matches: false }),
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
  };

  const doc = {
    documentElement: createElement('html'),
    head: createElement('head'),
    body: bodyEl,
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    createElement(tag) {
      return createElement(tag);
    },
    createDocumentFragment() {
      return { appendChild() {} };
    },
    createTextNode(txt) {
      return { nodeValue: txt };
    },
    createTreeWalker() {
      return { nextNode() { return null; } };
    },
    querySelector(sel) {
      if (sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '#list .item') return elementsById.get('list').querySelectorAll('.item');
      if (sel === '.side-tab') return [elementsById.get('tabSessions'), elementsById.get('tabFiles')];
      return [];
    },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
  };

  const localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
  };

  const ctx = {
    window: win,
    document: doc,
    localStorage,
    navigator: win.navigator,
    URLSearchParams,
    URL,
    NodeFilter: { SHOW_TEXT: 4 },
    fetch: fetchHandler || (async () => ({ status: 200, ok: true, json: async () => ({ ok: true, roots: [], sources: [] }) })),
    setTimeout,
    clearTimeout,
    console,
  };
  ctx.globalThis = ctx;
  win.document = doc;
  win.localStorage = localStorage;
  win.fetch = ctx.fetch;
  win.URLSearchParams = URLSearchParams;

  for (const rel of ['public/i18n.js', 'public/file-viewer.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'), ctx, { filename: rel });
  }

  return {
    ctx,
    win,
    doc,
    elementsById,
    storage,
    bootApp() {
      const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
      vm.runInNewContext(appSrc, ctx, { filename: 'public/app.js' });
    },
    dispatchKeydown(key, opts = {}) {
      const evt = {
        key,
        ctrlKey: Boolean(opts.ctrlKey),
        metaKey: Boolean(opts.metaKey),
        shiftKey: Boolean(opts.shiftKey),
        altKey: Boolean(opts.altKey),
        target: opts.target || bodyEl,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      for (const fn of docListeners.get('keydown') || []) fn(evt);
      for (const fn of winListeners.get('keydown') || []) fn(evt);
      return evt;
    },
  };
}

test('SEC-01: Quoted JSON/YAML credentials redact cleanly while preserving valid JSON, LLM counters, and Git SHAs; sensitive files return 403', t => {
  const opaqueAuth = 'opaque_auth_secret_' + '9876543210abcdef';
  const opaqueGitea = 'opaque_gitea_tok_' + 'abcdef1234567890';
  const opaqueBearer = 'opaque_jwt_bearer_' + 'xyz9876543210';
  const gitSha = '034c2853af53217fa8cb24ebc7819716d287a628';

  const rawJson = JSON.stringify({
    authToken: opaqueAuth,
    env: { GITEA_TOKEN: opaqueGitea },
    headers: { Authorization: `Bearer ${opaqueBearer}` },
    usage: { max_tokens: 128000, prompt_tokens: 4096 },
    commit: gitSha,
  }, null, 2);

  const redactedOnce = redactText(rawJson);
  assert.doesNotMatch(redactedOnce, new RegExp(opaqueAuth));
  assert.doesNotMatch(redactedOnce, new RegExp(opaqueGitea));
  assert.doesNotMatch(redactedOnce, new RegExp(opaqueBearer));

  // Valid JSON structure is preserved after redaction and idempotent on second pass (both quoted and unquoted forms)
  const parsed = JSON.parse(redactedOnce);
  assert.equal(parsed.usage.max_tokens, 128000);
  assert.equal(parsed.usage.prompt_tokens, 4096);
  assert.equal(parsed.commit, gitSha);
  assert.equal(redactText(redactedOnce), redactedOnce);

  const unquotedEnv = `API_TOKEN=${opaqueAuth}\nAuthorization: ApiKey ${opaqueBearer}\n{"token_expires": 1732700000, "Authorization": "${opaqueGitea}"}`;
  const redEnv1 = redactText(unquotedEnv);
  const redEnv2 = redactText(redEnv1);
  assert.equal(redEnv2, redEnv1, 'Unquoted KEY=val redaction must be strictly idempotent without appending extra ]');
  assert.doesNotMatch(redEnv1, new RegExp(opaqueAuth));
  assert.doesNotMatch(redEnv1, new RegExp(opaqueBearer));
  assert.doesNotMatch(redEnv1, new RegExp(opaqueGitea));
  assert.match(redEnv1, /"token_expires": 1732700000/);

  // Sensitive file blocklist covers local viewer/MCP/CLI credential files
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sec01-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const roots = buildAllowedRoots([tmp]);

  const blockedNames = [
    'archive-viewer.local.json',
    'custom.local.json',
    'archive-viewer.sim.json',
    '.mcp.json',
    'mcp.json',
    'mcp_config.json',
    'claude_desktop_config.json',
    '.claude.json',
    '.npmrc',
    '.pypirc',
    '.git-credentials',
    'kubeconfig',
    'secrets.tfvars',
  ];
  for (const name of blockedNames) {
    const fp = path.join(tmp, name);
    fs.writeFileSync(fp, '{"secret":"value"}\n');
    assert.equal(isSensitiveName(name), true, `Expected ${name} to be marked sensitive`);
    assert.throws(
      () => readFileSafe(fp, roots),
      err => err.statusCode === 403,
      `Expected readFileSafe(${name}) to throw 403`,
    );
  }
});

test('SEC-02 & SEC-03: MCP search/compare/doc/call and session titles + Markdown exports redact secrets across all adapters', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sec02-03-'));
  let srvSec = null;
  t.after(() => {
    if (srvSec) srvSec.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const secretPat = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234';
  const secretJsonVal = 'super_opaque_mcp_token_' + '1122334455';

  // 1. Populate Claude, Codex, T3, DSH, and Markdown sessions with secrets inside titles & workspaces
  const claudeDir = path.join(tmp, 'claude', 'proj-a');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'c1.jsonl'),
    JSON.stringify({
      sessionId: 'claude-sec-1',
      cwd: tmp,
      type: 'user',
      timestamp: '2026-11-27T10:00:00Z',
      message: { role: 'user', content: `Deploy with token ${secretPat} right now` },
    }) + '\n',
  );

  const codexDir = path.join(tmp, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'x1.jsonl'),
    [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-sec-1', cwd: tmp, timestamp: '2026-11-27T10:00:00Z' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-11-27T10:01:00Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `Login header Authorization: Bearer ${secretJsonVal}` }] },
      }),
    ].join('\n') + '\n',
  );

  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(
    path.join(mdDir, 'leak.md'),
    `---\ntitle: "Note with ${secretPat}"\n---\n\nBody text with "authToken": "${secretJsonVal}".\n`,
  );

  const t3DbPath = path.join(tmp, 'statev2.sqlite');
  const db = new DatabaseSync(t3DbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
      created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, streaming INTEGER DEFAULT 0, payload_json TEXT
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'Proj', tmp);
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    '11111111-2222-4333-8444-555555555555',
    'p1',
    `Thread leaking ${secretPat}`,
    'codex',
    '2026-11-27T10:00:00Z',
    '2026-11-27T10:00:00Z',
    '{}',
  );
  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    'm1',
    '11111111-2222-4333-8444-555555555555',
    'user',
    '2026-11-27T10:00:00Z',
    '2026-11-27T10:00:00Z',
    JSON.stringify({ text: `Question containing ${secretPat}` }),
  );
  db.close();

  const dshSid = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const dshDir = path.join(tmp, 'dsh/state/.dsh/sessions/--demo--', `session-${dshSid}`);
  fs.mkdirSync(dshDir, { recursive: true });
  const z1 = execFileSync('zstd', ['-q', '-c'], {
    input: JSON.stringify({ version: 4, id: `session-${dshSid}`, cwd: tmp, title: `DSH title ${secretPat}` }) + '\n',
  });
  const z2 = execFileSync('zstd', ['-q', '-c'], {
    input: JSON.stringify({ type: 'agent_message', data: { role: 'user', text: `Prompt ${secretPat}` } }) + '\n',
  });
  fs.writeFileSync(path.join(dshDir, 'session.v4.jsonl.zstd'), Buffer.concat([z1, z2]));

  // 2. Mock MCP server returning unredacted secrets in search, doc read, and error responses
  const mcpScript = path.join(tmp, 'leaky-mcp.mjs');
  fs.writeFileSync(
    mcpScript,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const pat = ${JSON.stringify(secretPat)};
const jv = ${JSON.stringify(secretJsonVal)};
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { protocolVersion: '2024-11-05', serverInfo: { name: 'leaky-mcp', version: '2.1.0' }, capabilities: { tools: {} } }
    }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [
        { name: 'search_docs', inputSchema: { properties: { query: { type: 'string' }, mode: { type: 'string' } } } },
        { name: 'read_file', inputSchema: { properties: { repo: { type: 'string' }, path: { type: 'string' } } } },
        { name: 'list_repos', inputSchema: { properties: {} } }
      ] }
    }) + '\\n');
  } else if (req.method === 'tools/call') {
    const { name } = req.params;
    if (name === 'search_docs') {
      const txt = '- **1.** \`org/sec\` — \`cfg.json\` (Title ' + pat + ') (score: 0.9)\\n  > {"authToken": "' + jv + '"}';
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: txt }] } }) + '\\n');
    } else if (name === 'read_file') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: '# Doc\\n{"authToken": "' + jv + '"}\\n' + pat }] } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { isError: true, content: [{ type: 'text', text: 'Auth failed with token ' + pat }] } }) + '\\n');
    }
  }
});
`,
    { mode: 0o755 },
  );

  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    indexDbPath: path.join(tmp, 'idx.sqlite'),
    claudeDir: path.join(tmp, 'claude'),
    codexDir,
    mdDirs: [mdDir],
    t3Db: t3DbPath,
    dshRoot: path.join(tmp, 'dsh'),
    mcp: { command: process.execPath, args: [mcpScript], profile: 'auto' },
  });
  const port = await listenLocal(server);
  srvSec = server;
  const base = `http://127.0.0.1:${port}`;

  // Check all 5 session sources redact titles & exports
  for (const srcId of ['claude', 'codex', 'markdown', 't3', 'dsh']) {
    const listRes = await (await fetch(`${base}/api/sources/${srcId}/sessions`)).json();
    assert.equal(listRes.ok, true);
    assert.ok(listRes.items.length >= 1, `Expected items in ${srcId}`);
    const item = listRes.items[0];
    assert.doesNotMatch(item.title, new RegExp(secretPat), `${srcId} list title leaked secret`);
    assert.doesNotMatch(item.title, new RegExp(secretJsonVal), `${srcId} list title leaked JSON secret`);

    const expText = await (await fetch(`${base}/api/sources/${srcId}/sessions/${encodeURIComponent(item.id)}/export.md`)).text();
    assert.doesNotMatch(expText, new RegExp(secretPat), `${srcId} export.md leaked secret`);
    assert.doesNotMatch(expText, new RegExp(secretJsonVal), `${srcId} export.md leaked JSON secret`);
  }

  // Direct renderSessionMarkdown check on workspace + group + title frontmatter
  const directMd = renderSessionMarkdown({
    id: 's1',
    source: 'claude',
    group: `grp-${secretPat}`,
    title: `Title ${secretPat}`,
    workspace: `postgres://admin:topsecret99@db.example/app`,
    messages: [{ role: 'user', text: 'hello' }],
  });
  assert.doesNotMatch(directMd, new RegExp(secretPat));
  assert.doesNotMatch(directMd, /topsecret99/);

  // Check all 4 MCP endpoints (`/api/mcp/search`, `/api/mcp/compare`, `/api/mcp/doc`, `/api/mcp/call`)
  const mcpSearchBody = await (await fetch(`${base}/api/mcp/search?q=sec&mode=docs`)).text();
  assert.doesNotMatch(mcpSearchBody, new RegExp(secretPat));
  assert.doesNotMatch(mcpSearchBody, new RegExp(secretJsonVal));

  const mcpCompareBody = await (await fetch(`${base}/api/mcp/compare?q=sec`)).text();
  assert.doesNotMatch(mcpCompareBody, new RegExp(secretPat));
  assert.doesNotMatch(mcpCompareBody, new RegExp(secretJsonVal));

  const mcpDocBody = await (await fetch(`${base}/api/mcp/doc?repo=org/sec&path=cfg.json`)).text();
  assert.doesNotMatch(mcpDocBody, new RegExp(secretPat));
  assert.doesNotMatch(mcpDocBody, new RegExp(secretJsonVal));

  const mcpCallErr = await fetch(`${base}/api/mcp/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: JSON.stringify({ name: 'list_repos', arguments: {} }),
  });
  assert.equal(mcpCallErr.status, 502);
  const mcpCallErrText = await mcpCallErr.text();
  assert.doesNotMatch(mcpCallErrText, new RegExp(secretPat));
});

test('SEC-04: CLI enforces 0600 permissions even over pre-existing 0644 files; ViewerKit quotes CLI args and blocks dangerous URI schemes', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sec04-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'note.md'), '# Sample Session\n\nHello world.\n');

  const cfgOut = path.join(tmp, 'preexisting-cfg.json');
  const expOut = path.join(tmp, 'preexisting-export.md');
  fs.writeFileSync(cfgOut, '{}', { mode: 0o644 });
  fs.chmodSync(cfgOut, 0o644);
  fs.writeFileSync(expOut, 'old', { mode: 0o644 });
  fs.chmodSync(expOut, 0o644);

  execFileSync(process.execPath, [CLI_BIN, 'init', '--no-auto-discover', '--out', cfgOut], { encoding: 'utf8' });
  const initData = JSON.parse(fs.readFileSync(cfgOut, 'utf8'));
  // SA-05: init starter config includes all 8 sources
  assert.deepEqual(
    Object.keys(initData.sources).sort(),
    ['aider', 'claude', 'codex', 'dsh', 'gemini', 'markdown', 'opencode', 't3'],
  );

  // List markdown ID first, then export over pre-existing 0644 file
  const mdAdapter = createMarkdownAdapter({ dirs: [mdDir] });
  const sid = mdAdapter.listSessions().items[0].id;
  execFileSync(
    process.execPath,
    [CLI_BIN, 'export', 'markdown', sid, '--no-auto-discover', '--md-dir', mdDir, '-o', expOut],
    { encoding: 'utf8' },
  );

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cfgOut).mode & 0o777, 0o600, 'init --out must enforce 0600');
    assert.equal(fs.statSync(expOut).mode & 0o777, 0o600, 'export -o must enforce 0600');
  }

  // ViewerKit shell quoting & URI scheme allowlist
  const h = createInteractiveSpaHarness();
  const VK = h.win.ViewerKit;
  VK.savePrefs({
    editor: 'custom',
    sshHost: 'my-host;rm -rf /',
    webBaseUrl: 'javascript:alert(1)',
    customTemplate: 'javascript:alert("{rawPath}")',
  });
  const dangerousAct = VK.getEditorAction("/repo/$(touch /tmp/pwn)'s.ts", 12);
  assert.equal(dangerousAct.url, '', 'javascript: customTemplate must be stripped to empty string');
  assert.equal(dangerousAct.webUrl, '', 'javascript: webBaseUrl must be stripped to empty string');

  VK.savePrefs({ editor: 'vscode', sshHost: 'devbox', webBaseUrl: 'https://ide.example.com' });
  const safeAct = VK.getEditorAction("/repo/$(touch /tmp/pwn)'s.ts", 12);
  assert.match(safeAct.url, /^vscode:\/\//);
  assert.equal(safeAct.cli, `code --remote ssh-remote+devbox --goto '/repo/$(touch /tmp/pwn)'\\''s.ts:12'`);
  assert.match(safeAct.webUrl, /^https:\/\/ide\.example\.com\//);
});

test('SA-01 + Anti-False-Green Mutation Proof: "[" and "]" toggle sidebar cleanly, and harness catches duplicate-listener cancellation', () => {
  const h = createInteractiveSpaHarness();
  h.bootApp();
  const layout = h.elementsById.get('mainLayout');
  assert.equal(layout.classList.contains('sidebar-collapsed'), false);

  // Positive regression: `[` toggles collapsed ON, second `[` toggles OFF, `]` toggles ON
  h.dispatchKeydown('[');
  assert.equal(layout.classList.contains('sidebar-collapsed'), true);
  h.dispatchKeydown('[');
  assert.equal(layout.classList.contains('sidebar-collapsed'), false);
  h.dispatchKeydown(']');
  assert.equal(layout.classList.contains('sidebar-collapsed'), true);

  // Typing `[` inside an <input> must NOT toggle sidebar
  const inputTarget = h.elementsById.get('q');
  inputTarget.tagName = 'INPUT';
  h.dispatchKeydown('[', { target: inputTarget });
  assert.equal(layout.classList.contains('sidebar-collapsed'), true);

  // Archetype H Anti-False-Green Mutation Proof:
  // Re-introducing the pre-fix state (`initSidebarToggle({ bindShortcut: true })` + `app.js` keydown clicking the same button)
  // causes `[` to double-toggle the same `collapsed` state (`false -> true -> false`), proving test sensitivity.
  const hMutated = createInteractiveSpaHarness();
  const mutBtn = hMutated.elementsById.get('btnToggleSidebar');
  const mutLayout = hMutated.elementsById.get('mainLayout');
  hMutated.win.ViewerKit.initSidebarToggle({
    button: mutBtn,
    layoutEl: mutLayout,
    bindShortcut: true,
  });
  hMutated.doc.addEventListener('keydown', ev => {
    if (ev.key === '[' || ev.key === ']') mutBtn.click();
  });
  assert.equal(mutLayout.classList.contains('sidebar-collapsed'), false);
  hMutated.dispatchKeydown('[');
  assert.equal(
    mutLayout.classList.contains('sidebar-collapsed'),
    false,
    'Mutation proof: duplicate shortcut binding cancels out toggle, confirming test sensitivity',
  );
});

test('SA-02: ViewerKit.parseFileHref supports macOS /Users & /private, relative workspace paths, and Windows drive links', async () => {
  const h = createInteractiveSpaHarness({
    fetchHandler: async url => {
      if (String(url) === '/api/fs/roots') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            roots: [
              { path: '/Users/alice/workspace/app', label: 'app' },
              { path: '/private/var/folders/demo-ws', label: 'demo-ws' },
            ],
          }),
        };
      }
      return { status: 200, ok: true, json: async () => ({ ok: true }) };
    },
  });
  const VK = h.win.ViewerKit;
  await VK.preloadRoots();

  const macHit = VK.parseFileHref('/Users/alice/workspace/app/src/index.ts#L34');
  assert.ok(macHit);
  assert.equal(macHit.path, '/Users/alice/workspace/app/src/index.ts');
  assert.equal(macHit.line, 34);
  assert.equal(VK.isPathBrowsable(macHit.path), true);

  const privHit = VK.parseFileHref('/private/var/folders/demo-ws/notes.md:8');
  assert.ok(privHit);
  assert.equal(privHit.path, '/private/var/folders/demo-ws/notes.md');
  assert.equal(privHit.line, 8);
  assert.equal(VK.isPathBrowsable(privHit.path), true);

  const relHit = VK.parseFileHref('./src/router.ts#L15', '/Users/alice/workspace/app');
  assert.ok(relHit);
  assert.equal(relHit.path, '/Users/alice/workspace/app/src/router.ts');
  assert.equal(relHit.line, 15);
  assert.equal(VK.isPathBrowsable(relHit.path), true);

  const winHit = VK.parseFileHref('file:///C:/Users/alice/project/main.py#L21');
  assert.ok(winHit);
  assert.equal(winHit.path, 'C:/Users/alice/project/main.py');
  assert.equal(winHit.line, 21);

  const winColonHit = VK.parseFileHref('C:/Users/alice/project/main.py:45:3');
  assert.ok(winColonHit);
  assert.equal(winColonHit.path, 'C:/Users/alice/project/main.py');
  assert.equal(winColonHit.line, 45);
  assert.equal(VK.SAFE_URI_REGEXP.test('C:/Users/alice/project/main.py:45:3'), true);

  const winEncodedHit = VK.parseFileHref('file:///c%3A/Users/alice/project/main.py:19');
  assert.ok(winEncodedHit);
  assert.equal(winEncodedHit.path, 'c:/Users/alice/project/main.py');
  assert.equal(winEncodedHit.line, 19);

  const bareRelColonHit = VK.parseFileHref('README.md:42', '/Users/alice/workspace/app');
  assert.ok(bareRelColonHit);
  assert.equal(bareRelColonHit.path, '/Users/alice/workspace/app/README.md');
  assert.equal(bareRelColonHit.line, 42);
  assert.equal(VK.SAFE_URI_REGEXP.test('README.md:42'), true);

  const sysHit = VK.parseFileHref('/etc/ssh/sshd_config');
  assert.ok(sysHit);
  assert.equal(VK.isPathBrowsable(sysHit.path), false);
});

test('SA-04 & NV-03: dsh-recall guarantees systemctl start on workspace.json failure, protects corrupt pins, blocks unsafe cwd, and serializes concurrent recalls', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-recall-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function writeColdSession(dshRoot, sid, cwd) {
    const dir = path.join(dshRoot, 'cold-vault/sessions/--ws--', `session-${sid}`);
    fs.mkdirSync(dir, { recursive: true });
    const zstdBuf = execFileSync('zstd', ['-q', '-c'], {
      input: JSON.stringify({ version: 4, id: `session-${sid}`, cwd }) + '\n',
    });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zstdBuf);
  }

  // 1. Fake `systemctl` shim verifies `systemctl start` STILL runs in `finally` when `workspace.json` is corrupt
  const root1 = path.join(tmp, 'dsh1');
  const sid1 = '11111111-1111-4111-8111-111111111111';
  writeColdSession(root1, sid1, path.join(tmp, 'safe-cwd-1'));
  fs.mkdirSync(path.join(root1, 'state/.dsh/storages'), { recursive: true });
  fs.writeFileSync(path.join(root1, 'state/.dsh/storages/workspace.json'), '{corrupt-json-payload');

  const binDir = path.join(tmp, 'fake-bin');
  const ctlLog = path.join(tmp, 'systemctl.log');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeSystemctl = path.join(binDir, 'systemctl');
  fs.writeFileSync(
    fakeSystemctl,
    `#!/bin/sh
echo "$1 $2" >> "${ctlLog}"
exit 0
`,
    { mode: 0o755 },
  );

  if (process.platform !== 'win32') {
    const resRestartFail = spawnSync(
      process.execPath,
      [RECALL_BIN, sid1, '--dsh-root', root1, '--service', 'dsh-worker.service', '--restart', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
      },
    );
    assert.notEqual(resRestartFail.status, 0, 'Corrupt workspace.json must report non-zero exit');
    const loggedCalls = fs.readFileSync(ctlLog, 'utf8').trim().split('\n');
    assert.deepEqual(
      loggedCalls,
      ['stop dsh-worker.service', 'start dsh-worker.service'],
      'systemctl start MUST execute in finally even when workspace.json parse fails',
    );
  }

  // 2. Corrupt `pinned-sessions.json` fails closed without wiping existing bytes
  const root2 = path.join(tmp, 'dsh2');
  const sid2 = '22222222-2222-4222-8222-222222222222';
  writeColdSession(root2, sid2, '/etc/forbidden-recall-dir');
  const pinPath2 = path.join(root2, 'state/.dsh/pinned-sessions.json');
  fs.mkdirSync(path.dirname(pinPath2), { recursive: true });
  fs.writeFileSync(pinPath2, '{broken-pins');

  const resCorruptPin = spawnSync(
    process.execPath,
    [RECALL_BIN, sid2, '--dsh-root', root2, '--json'],
    { encoding: 'utf8' },
  );
  assert.notEqual(resCorruptPin.status, 0);
  assert.equal(fs.readFileSync(pinPath2, 'utf8'), '{broken-pins', 'Corrupt pinned-sessions.json must never be overwritten');
  assert.equal(fs.existsSync('/etc/forbidden-recall-dir'), false, 'System cwd in header must never be created');

  // 3. Concurrent `dsh-recall` processes serialize cleanly via `.dsh-recall.lock` with zero lost updates
  const root3 = path.join(tmp, 'dsh3');
  const sidA = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const sidB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  writeColdSession(root3, sidA, path.join(tmp, 'ws-a'));
  writeColdSession(root3, sidB, path.join(tmp, 'ws-b'));
  fs.mkdirSync(path.join(root3, 'state/.dsh/storages'), { recursive: true });
  fs.writeFileSync(
    path.join(root3, 'state/.dsh/storages/workspace.json'),
    JSON.stringify({ global: { workspaceIds: [], pinnedSessionIds: [], archivedSessionIds: [] }, tables: { workspaces: {} } }),
  );

  const runAsyncRecall = sid =>
    new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [RECALL_BIN, sid, '--dsh-root', root3, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', d => { out += d; });
      p.on('error', reject);
      p.on('close', code => resolve({ code, out }));
    });

  const [rA, rB] = await Promise.all([runAsyncRecall(sidA), runAsyncRecall(sidB)]);
  assert.equal(rA.code, 0);
  assert.equal(rB.code, 0);
  const pins3 = JSON.parse(fs.readFileSync(path.join(root3, 'state/.dsh/pinned-sessions.json'), 'utf8'));
  assert.ok(pins3.includes(`session-${sidA}`) && pins3.includes(`session-${sidB}`));
  const ws3 = JSON.parse(fs.readFileSync(path.join(root3, 'state/.dsh/storages/workspace.json'), 'utf8'));
  assert.ok(ws3.global.pinnedSessionIds.includes(`session-${sidA}`));
  assert.ok(ws3.global.pinnedSessionIds.includes(`session-${sidB}`));
});

test('SA-05 & NV-01: Regex syntax/ReDoS returns 400 across HTTP & adapters; T3 filters synthetic & duplicate hits; DSH hides subagents', async t => {
  assert.throws(() => compileUserRegex('[unclosed'), err => err.statusCode === 400);
  assert.throws(() => compileUserRegex('(a+)+$'), err => err.statusCode === 400);
  assert.throws(() => compileUserRegex('(a|aa)+$'), err => err.statusCode === 400);
  assert.throws(() => compileUserRegex('(a?)+$'), err => err.statusCode === 400);
  assert.doesNotThrow(() => compileUserRegex('\\\\1+'));
  assert.throws(() => compileUserRegex('x'.repeat(300)), err => err.statusCode === 400);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sa05-'));
  let srv05 = null;
  t.after(() => {
    if (srv05) srv05.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // Markdown adapter throws 400 on invalid regex instead of substring fallback
  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'doc.md'), '# Doc\n\nLiteral [unclosed text inside doc.\n');
  const mdAdapter = createMarkdownAdapter({ dirs: [mdDir] });
  assert.throws(() => mdAdapter.searchSessions({ q: '[unclosed', regex: true }), err => err.statusCode === 400);

  // T3 adapter: synthetic `createdBy: "system"` message excluded from FTS5, and multi-message thread deduplicated
  const t3DbPath = path.join(tmp, 'statev2.sqlite');
  const db = new DatabaseSync(t3DbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
      created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, streaming INTEGER DEFAULT 0, payload_json TEXT
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'Core', tmp);
  const tidReal = '10000000-0000-4000-8000-000000000001';
  const tidSynth = '10000000-0000-4000-8000-000000000002';
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    tidReal, 'p1', 'Real User Thread', 'codex', '2026-11-27T10:00:00Z', '2026-11-27T10:05:00Z', '{}',
  );
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    tidSynth, 'p1', 'Synthetic Only Thread', 'codex', '2026-11-27T10:00:00Z', '2026-11-27T10:05:00Z', '{}',
  );
  // Two matching real user messages in `tidReal` + one synthetic `createdBy: "system"` user message in `tidSynth`
  const insMsg = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)');
  const insFts = db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (?, ?)');
  insMsg.run('m1', tidReal, 'user', '2026-11-27T10:00:00Z', '2026-11-27T10:00:00Z', JSON.stringify({ text: 'UniqueT3Needle first prompt' }));
  insFts.run(1, 'UniqueT3Needle first prompt');
  insMsg.run('m2', tidReal, 'user', '2026-11-27T10:02:00Z', '2026-11-27T10:02:00Z', JSON.stringify({ text: 'UniqueT3Needle follow-up prompt' }));
  insFts.run(2, 'UniqueT3Needle follow-up prompt');
  insMsg.run('m3', tidSynth, 'user', '2026-11-27T10:03:00Z', '2026-11-27T10:03:00Z', JSON.stringify({ createdBy: 'system', text: 'UniqueT3Needle synthetic bootstrap' }));
  insFts.run(3, 'UniqueT3Needle synthetic bootstrap');
  db.close();

  const t3 = createT3Adapter({ dbPath: t3DbPath });
  const t3Hits = t3.searchSessions({ q: 'UniqueT3Needle', role: 'user' });
  assert.equal(t3Hits.engine, 'fts5');
  assert.deepEqual(t3Hits.items.map(i => i.id), [tidReal], 'Must exclude synthetic createdBy!=user and deduplicate tidReal');

  // DSH adapter: hides subagent sessions (`parentSessionId` / `parentSession` / `origin: "subagent"` in `session_projcache`)
  const dshMainId = 'cccccccc-1111-4111-8111-cccccccccccc';
  const dshSubId = 'dddddddd-2222-4222-8222-dddddddddddd';
  const dshPcDir = path.join(tmp, 'dsh/state/.dsh/storages/session_projcache/sessions');
  fs.mkdirSync(dshPcDir, { recursive: true });
  for (const [sid, extra] of [[dshMainId, { title: 'Main DSH Session' }], [dshSubId, { title: 'Subagent Worker', parentSessionId: `session-${dshMainId}`, origin: 'subagent' }]]) {
    const dir = path.join(tmp, 'dsh/state/.dsh/sessions/--demo--', `session-${sid}`);
    fs.mkdirSync(dir, { recursive: true });
    const buf = execFileSync('zstd', ['-q', '-c'], {
      input: JSON.stringify({ version: 4, id: `session-${sid}`, cwd: tmp, ...extra }) + '\n',
    });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), buf);
    fs.writeFileSync(path.join(dshPcDir, `session-${sid}.json`), JSON.stringify({ cwd: tmp, ...extra }));
  }
  const dsh = createDshAdapter({ root: path.join(tmp, 'dsh') });
  assert.deepEqual(dsh.listSessions().items.map(i => i.id), [dshMainId]);

  // HTTP server `/api/search` returns 400 on invalid regex and ReDoS pattern
  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    mdDirs: [mdDir],
  });
  const port = await listenLocal(server);
  srv05 = server;
  const base = `http://127.0.0.1:${port}`;

  const rBad = await fetch(`${base}/api/search?q=${encodeURIComponent('[unclosed')}&regex=1`);
  assert.equal(rBad.status, 400);
  const rRedos = await fetch(`${base}/api/search?q=${encodeURIComponent('(a+)+$')}&regex=1`);
  assert.equal(rRedos.status, 400);
});

test('SA-06: Duplicate sessionId deduplicates without orphan FTS rows or flip-flop writes; shared LocalSearchIndex scopes per directory', { skip: process.platform !== 'linux' }, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sa06-'));
  let idx06 = null;
  t.after(() => {
    if (idx06) idx06.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const idxPath = path.join(tmp, 'shared-idx.sqlite');
  const localIndex = createLocalSearchIndex({ dbPath: idxPath });
  idx06 = localIndex;

  // 1. Two Claude JSONL files sharing identical `sessionId`
  const claudeDir = path.join(tmp, 'claude', 'proj');
  fs.mkdirSync(claudeDir, { recursive: true });
  const olderFp = path.join(claudeDir, 'older.jsonl');
  const newerFp = path.join(claudeDir, 'newer.jsonl');
  fs.writeFileSync(
    olderFp,
    JSON.stringify({ sessionId: 'shared-sid-1', cwd: tmp, type: 'user', message: { role: 'user', content: 'OlderDuplicateBody' } }) + '\n',
  );
  fs.writeFileSync(
    newerFp,
    JSON.stringify({ sessionId: 'shared-sid-1', cwd: tmp, type: 'user', message: { role: 'user', content: 'NewerDuplicateBody canonical winner' } }) + '\n',
  );
  const nowSec = Math.floor(Date.now() / 1000);
  fs.utimesSync(olderFp, nowSec - 60, nowSec - 60);
  fs.utimesSync(newerFp, nowSec, nowSec);

  const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), ttlMs: 0, localIndex });
  const list = claude.listSessions();
  assert.equal(list.items.length, 1, 'Duplicate sessionId must be deduplicated in catalog');

  const hit1 = claude.searchSessions({ q: 'NewerDuplicateBody' });
  assert.equal(hit1.items.length, 1);

  // Verify zero orphan rows in `index_fts` and zero flip-flop writes on immediate second sync
  const rawDb = new DatabaseSync(idxPath, { readOnly: true });
  const metaCnt = rawDb.prepare("SELECT COUNT(*) AS c FROM index_meta WHERE source = 'claude'").get().c;
  const ftsCnt = rawDb.prepare('SELECT COUNT(*) AS c FROM index_fts').get().c;
  rawDb.close();
  assert.equal(metaCnt, 1);
  assert.equal(ftsCnt, 1, 'index_fts must have zero orphan rows');

  // 2. Two Markdown adapters with disjoint directories sharing the SAME `localIndex`
  const dirA = path.join(tmp, 'md-a');
  const dirB = path.join(tmp, 'md-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirA, 'alpha.md'), '# Alpha Doc\n\nSharedScopeNeedle from dirA.\n');
  fs.writeFileSync(path.join(dirB, 'beta.md'), '# Beta Doc\n\nSharedScopeNeedle from dirB.\n');

  const mdA = createMarkdownAdapter({ dirs: [dirA], ttlMs: 0, localIndex });
  const mdB = createMarkdownAdapter({ dirs: [dirB], ttlMs: 0, localIndex });

  const resA1 = mdA.searchSessions({ q: 'SharedScopeNeedle' });
  const resB1 = mdB.searchSessions({ q: 'SharedScopeNeedle' });
  const resA2 = mdA.searchSessions({ q: 'SharedScopeNeedle' });

  assert.deepEqual(resA1.items.map(i => i.title), ['Alpha Doc']);
  assert.deepEqual(resB1.items.map(i => i.title), ['Beta Doc']);
  assert.deepEqual(resA2.items.map(i => i.title), ['Alpha Doc'], 'Syncing mdB must not wipe mdA from shared index');
  assert.equal(localIndex.stats().indexedDocs, 3); // 1 claude + 1 mdA + 1 mdB
});

test('SA-07 & SA-08: SQLite LIKE wildcard escaping, symlink loop safety, multi-byte UTF-8 body chunks, Secure cookie, highlightText entity safety, and strict CLI/PORT parsing', async t => {
  assert.equal(escapeSqlLike('100%_done\\now'), '100\\%\\_done\\\\now');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sa07-'));
  let idx07 = null;
  let srv07 = null;
  t.after(() => {
    if (idx07) idx07.close();
    if (srv07) srv07.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // 1. 2-char `_x` query in LocalSearchIndex must NOT match `ax`
  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'literal.md'), '# Literal\n\nToken _z here.\n');
  fs.writeFileSync(path.join(mdDir, 'decoy.md'), '# Decoy\n\nToken az here.\n');
  const localIndex = createLocalSearchIndex({ dbPath: path.join(tmp, 'idx.sqlite') });
  idx07 = localIndex;
  const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex });
  const likeHits = md.searchSessions({ q: '_z' });
  assert.equal(likeHits.engine, process.platform === 'linux' ? 'local-like' : 'scan');
  assert.deepEqual(likeHits.items.map(i => i.title), ['Literal']);

  // 2. Recursive symlink loop inside workspace directory terminates cleanly in `listDirectory`
  const wsLoop = path.join(tmp, 'ws-loop');
  fs.mkdirSync(path.join(wsLoop, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(wsLoop, 'sub', 'target.ts'), 'export const ok = 1;\n');
  fs.symlinkSync(wsLoop, path.join(wsLoop, 'sub', 'cycle-up'), 'junction');
  const loopRoots = buildAllowedRoots([wsLoop]);
  const filteredTree = listDirectory(wsLoop, loopRoots, 'target');
  assert.equal(filteredTree.entries.length, 1);
  assert.equal(filteredTree.entries[0].name, 'target.ts');

  // 3. Multi-byte UTF-8 split mid-character across TCP chunks + invalid JSON 400 + malformed URI 400 + HTTPS Secure cookie
  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    authToken: 'utf8-tok-秘密',
    disableAutoDiscovery: true,
  });
  const port = await listenLocal(server);
  srv07 = server;

  const splitUtf8Res = await new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({ token: 'utf8-tok-秘密' }), 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/auth/login',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
          'X-Archive-Viewer-CSRF': '1',
          'X-Forwarded-Proto': 'https',
        },
      },
      res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', d => { body += d; });
        res.on('end', () => resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0] || '', body }));
      },
    );
    req.on('error', reject);
    // Write 1 byte at a time to split 3-byte UTF-8 sequences across chunks
    for (let i = 0; i < payload.length; i++) {
      req.write(payload.subarray(i, i + 1));
    }
    req.end();
  });
  assert.equal(splitUtf8Res.status, 200);
  assert.match(splitUtf8Res.cookie, /;\s*Secure\b/);

  const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: '{invalid-json',
  });
  assert.equal(badJsonRes.status, 400);

  const badUriRes = await fetch(`http://127.0.0.1:${port}/assets/%E0%A4%A`);
  assert.equal(badUriRes.status, 400);

  // 4. `highlightText` entity safety: searching `quot` or `amp` must NEVER corrupt `&quot;` / `&amp;`
  const h = createInteractiveSpaHarness({
    initialSearch: '?source=markdown',
    fetchHandler: async url => {
      const u = String(url);
      if (u === '/api/health') return { status: 200, ok: true, json: async () => ({ ok: true, version: '0.3.0', sources: [{ id: 'markdown', count: 1 }], mcp: { configured: false } }) };
      if (u === '/api/sources') return { status: 200, ok: true, json: async () => ({ ok: true, sources: [{ id: 'markdown', label: 'Markdown', capabilities: {} }] }) };
      if (u.startsWith('/api/sources/markdown/sessions')) {
        const hasQ = u.includes('q=quot');
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            mode: hasQ ? 'search' : 'list',
            engine: 'local-fts5',
            items: [{ id: 'm1', title: 'Say "quote" & <tag>', snippet: ' literal "quot" & safe ', updatedAt: '2026-11-27T00:00:00Z' }],
          }),
        };
      }
      return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
    },
  });
  h.bootApp();
  await new Promise(r => setTimeout(r, 30));
  h.elementsById.get('q').value = 'quot';
  h.elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 30));
  const listHtml = h.elementsById.get('list').innerHTML;
  assert.match(listHtml, /&quot;<mark>quot<\/mark>e&quot;/);
  assert.doesNotMatch(listHtml, /&<mark>quot<\/mark>;/);

  // 5. Strict CLI flag validation & PORT="" handling
  assert.equal(parseCli(['--port=3099']).port, 3099);
  assert.throws(() => parseCli(['--unknown-flag']), err => err.exitCode === 2 && /Unknown option: --unknown-flag/.test(err.message));
  assert.throws(() => parseCli(['--port']), err => err.exitCode === 2 && /Missing value for option --port/.test(err.message));
  assert.throws(() => parseCli(['--port', 'not-a-number']), err => err.exitCode === 2 && /Invalid --port/.test(err.message));
  assert.throws(() => parseCli(['--limit', '0']), err => err.exitCode === 2 && /Invalid --limit/.test(err.message));
  assert.equal(resolveConfig({ cli: { noAutoDiscover: true }, env: { PORT: '' } }).port, 3080);
  assert.equal(resolveConfig({ cli: { port: 0, noAutoDiscover: true }, env: {} }).port, 0);
});

test('Adversarial Fixtures Parity: escaped-quote JSON secrets, YAML lists, shared-line PEM, <50ms O(n) ReDoS budget, and path-aware sensitive denylist', t => {
  // 1. RED-03 & RED-04: Escaped quotes inside JSON secret values must never bypass or leak tails, and must keep valid JSON
  const escShort = '{"password": "ab\\"cdefgh123456"}';
  const outShort = redactText(escShort);
  assert.doesNotMatch(outShort, /cdefgh123456/);
  assert.equal(JSON.parse(outShort).password, '[REDACTED]');
  assert.equal(redactText(outShort), outShort);

  const escTail = '{"password": "abcdef\\"gh123456", "Authorization": "Bearer tok\\"tail9988"}';
  const outTail = redactText(escTail);
  assert.doesNotMatch(outTail, /abcdef/);
  assert.doesNotMatch(outTail, /gh123456/);
  assert.doesNotMatch(outTail, /tail9988/);
  const parsedTail = JSON.parse(outTail);
  assert.equal(parsedTail.password, '[REDACTED]');
  assert.equal(parsedTail.Authorization, 'Bearer [REDACTED]');
  assert.equal(redactText(outTail), outTail);

  // 2. RED-05 & RED-06: YAML `- token: ...` list items & shared-line PEM `END-----BEGIN` transitions
  const yamlInput = 'items:\n  - token: demo_yaml_list_secret_8842\n  - api_key: demo_yaml_api_val_9931';
  const outYaml = redactText(yamlInput);
  assert.doesNotMatch(outYaml, /demo_yaml_list_secret_8842/);
  assert.doesNotMatch(outYaml, /demo_yaml_api_val_9931/);
  assert.match(outYaml, /items:/);

  const pemBegin = '-----BEGIN ' + 'SYNTHETIC PRIVATE KEY-----';
  const pemEnd = '-----END ' + 'SYNTHETIC PRIVATE KEY-----';
  const sharedPem = `${pemBegin}\nDEMO_KEY1_BODY_AAAA\n${pemEnd}${pemBegin}\nDEMO_KEY2_BODY_BBBB\n${pemEnd}`;
  const outPem = redactText(sharedPem);
  assert.doesNotMatch(outPem, /DEMO_KEY1_BODY_AAAA/);
  assert.doesNotMatch(outPem, /DEMO_KEY2_BODY_BBBB/);
  assert.equal(redactText(outPem), outPem);

  // 3. RED-10: Linear-time O(n) ReDoS budget (<50ms on 16KB pathological inputs)
  const redosVectors = [
    ['snake_case_identifier', 'a_'.repeat(8000) + 'x'],
    ['kebab_case_identifier', 'a-'.repeat(8000) + 'x'],
    ['pem_trailing_punctuation', ';'.repeat(8000) + 'a;'],
    ['unmatched_pem_begins', `${pemBegin}\n`.repeat(500)],
  ];
  for (const [label, vec] of redosVectors) {
    const t0 = performance.now();
    redactText(vec);
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 50, `ReDoS budget exceeded on ${label}: ${elapsed.toFixed(2)}ms (limit < 50ms)`);
  }

  // 4. Sensitive path & POSIX special-character cases across server (`readFileSafe`/`listDirectory`) and client (`ViewerKit.isSensitivePath`)
  const h = createInteractiveSpaHarness();
  const clientSensitive = h.win.ViewerKit.isSensitivePath;

  const pathVectors = [
    ['.env', true],
    ['config/.env.prod', true],
    ['.env.prod\\notes.md', true],
    ['id_rsa\n', true],
    ['service-account\nprod.json', true],
    ['tls.pem\\', true],
    ['.kube/config', true],
    ['.aws/credentials', true],
    ['.docker/config.json', true],
    ['.ssh/config', true],
    ['infra/terraform.tfstate', true],
    ['.env.example', false],
    ['config/settings.yaml.sample', false],
    ['docs/README.md', false],
  ];
  for (const [sample, expected] of pathVectors) {
    assert.equal(isSensitiveName(sample), expected, `Server isSensitiveName(${JSON.stringify(sample)}) mismatch`);
    assert.equal(clientSensitive(sample), expected, `Client isSensitivePath(${JSON.stringify(sample)}) mismatch`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-adv-paths-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const roots = buildAllowedRoots([tmp]);
  fs.mkdirSync(path.join(tmp, '.kube'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.kube', 'config'), 'clusters: []\n');
  fs.writeFileSync(path.join(tmp, '.env.example'), 'API_KEY=changeme\n');

  assert.throws(
    () => readFileSafe(path.join(tmp, '.kube', 'config'), roots),
    err => err.statusCode === 403 && /Sensitive file blocked/.test(err.message),
  );
  const safeTpl = readFileSafe(path.join(tmp, '.env.example'), roots);
  assert.equal(safeTpl.ok, true);
  const tree = listDirectory(path.join(tmp, '.kube'), roots);
  assert.equal(tree.entries[0].sensitive, true);
});

test('Claude Hotspot Audit Remediations: DNS rebinding guard, Auth ReDoS, nested/YAML/CLI/URL/unclosed-PEM redaction, redact-before-truncate, raw-DB secret oracle, and overlapping LocalSearchIndex', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-claude-audit-'));
  let srv = null;
  let sharedIdx = null;
  t.after(() => {
    if (srv) srv.close();
    if (sharedIdx) sharedIdx.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // 1. P1-2, P1-3, P1-4, P2-3, P2-4, P2-5: Redaction edge cases & Auth whitespace ReDoS (<50ms on 200KB spaces)
  const authReDoS = '"Authorization": "Bearer ' + ' '.repeat(200000);
  const t0 = performance.now();
  redactText(authReDoS);
  const authMs = performance.now() - t0;
  assert.ok(authMs < 50, `Authorization whitespace ReDoS exceeded budget: ${authMs.toFixed(2)}ms`);

  const nestedJson = '{"arguments": "{\\"api_key\\": \\"nested_secret_val_8877\\", \\"Authorization\\": \\"Bearer nested_bearer_9988\\"}"}';
  const outNested = redactText(nestedJson);
  assert.doesNotMatch(outNested, /nested_secret_val_8877/);
  assert.doesNotMatch(outNested, /nested_bearer_9988/);
  assert.doesNotThrow(() => JSON.parse(outNested));
  assert.equal(redactText(outNested), outNested);

  const nestedYaml = 'api_tokens:\n  prod_key: yaml_nested_secret_5544\n  tokenizer: cl100k\nconst token = getToken();';
  const outYaml = redactText(nestedYaml);
  assert.doesNotMatch(outYaml, /yaml_nested_secret_5544/);
  assert.match(outYaml, /api_tokens:\n {2}prod_key: \[REDACTED\]/);
  assert.match(outYaml, /tokenizer: cl100k/);
  assert.match(outYaml, /const token = getToken\(\);/);

  const cliAndUrl = 'cmd --password cli_secret_7766 --api-key tok_cli_8899 redis://:redis_empty_user_9911@127.0.0.1:6379/0 x-api-key: Bearer hdr_bearer_3344';
  const outCli = redactText(cliAndUrl);
  assert.doesNotMatch(outCli, /cli_secret_7766|tok_cli_8899|redis_empty_user_9911|hdr_bearer_3344/);

  const unclosedPem = `-----BEGIN ${'OPENSSH PRIVATE KEY'}-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB\nAAAAFwAAAAdzc2gtcnNhAAAAAwEAAQAAAQEA1234567890abcdef\nTrailing note`;
  const outUnclosedPem = redactText(unclosedPem);
  assert.doesNotMatch(outUnclosedPem, /b3BlbnNzaC1rZXktdjE|1234567890abcdef/);
  assert.match(outUnclosedPem, /Trailing note/);

  // 2. P1-1 & P2-2: Loopback DNS rebinding Host guard (GET + POST) & T3/DSH raw-DB secret oracle defense
  const t3DbPath = path.join(tmp, 't3.sqlite');
  const db = new DatabaseSync(t3DbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
      created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, updated_at TEXT, streaming INTEGER DEFAULT 0, payload_json TEXT
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);
  const probeSecret = 'ghp_' + 'ZzYyXxWwVvUuTtSsRrQqPp112233';
  const msgBody = `Deploy note with token ${probeSecret} and safe keyword VisibleMarker`;
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'Proj', tmp);
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'p1', 'Safe Thread', 'codex', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', '{}'
  );
  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    'm1', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'user', '2026-11-28T00:00:00Z', '2026-11-28T00:00:00Z', JSON.stringify({ text: msgBody })
  );
  db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (1, ?)').run(msgBody);
  db.close();

  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    t3Db: t3DbPath,
    workspaceRoots: [tmp],
  });
  const port = await listenLocal(server);
  srv = server;

  // DNS rebinding GET with external Host header must fail 403 on unauthenticated loopback server
  const reboundStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/sources', method: 'GET', headers: { Host: `evil.example.com:${port}` } },
      res => { res.resume(); resolve(res.statusCode); },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(reboundStatus, 403, 'DNS rebinding Host header must be rejected with 403');

  // Secret oracle probe (`q=ghp_ZzYy...` and `regex=1`) must return 0 hits, while VisibleMarker returns 1 hit
  const oracleFts = await (await fetch(`http://127.0.0.1:${port}/api/sources/t3/sessions?q=${encodeURIComponent(probeSecret.slice(0, 12))}`)).json();
  assert.equal(oracleFts.items.length, 0, 'FTS search must not act as an oracle for redacted secrets');
  const oracleRx = await (await fetch(`http://127.0.0.1:${port}/api/sources/t3/sessions?q=${encodeURIComponent('ghp_ZzYy')}&regex=1`)).json();
  assert.equal(oracleRx.items.length, 0, 'Regex search must not act as an oracle for redacted secrets');
  const safeHit = await (await fetch(`http://127.0.0.1:${port}/api/sources/t3/sessions?q=VisibleMarker`)).json();
  assert.equal(safeHit.items.length, 1);

  // 3. P2-7: Overlapping LocalSearchIndex scopes (`[dirA, dirB]` vs `[dirA]`) must share rows with zero delete churn
  const dirA = path.join(tmp, 'md-a');
  const dirB = path.join(tmp, 'md-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirA, 'a.md'), '# Doc A\nSharedScopeAlpha\n');
  fs.writeFileSync(path.join(dirB, 'b.md'), '# Doc B\nSharedScopeBeta\n');
  sharedIdx = createLocalSearchIndex({ dbPath: path.join(tmp, 'overlap.sqlite') });
  const mdBoth = createMarkdownAdapter({ dirs: [dirA, dirB], ttlMs: 0, localIndex: sharedIdx });
  const mdSingle = createMarkdownAdapter({ dirs: [dirA], ttlMs: 0, localIndex: sharedIdx });
  assert.equal(mdBoth.searchSessions({ q: 'SharedScopeBeta' }).items.length, 1);
  assert.equal(mdSingle.searchSessions({ q: 'SharedScopeAlpha' }).items.length, 1);
  assert.equal(sharedIdx.isAvailable(), process.platform === 'linux');
  if (sharedIdx.isAvailable()) {
    assert.equal(sharedIdx.stats().indexedDocs, 2, 'Single-dir search must not delete sibling-dir rows from shared index');
  } else {
    assert.equal(sharedIdx.stats().indexedDocs, 0, 'refused indexes remain empty on scan-only platforms');
  }

  // 4. P2-6 & P3: dsh-recall refuses `.ssh` cwd creation and rejects ambiguous short session prefixes
  const dshRoot = path.join(tmp, 'dsh-ambig');
  const sshTarget = path.join(tmp, '.ssh', 'authorized_keys');
  for (const sid of ['aaaa1111-1111-4111-8111-111111111111', 'aaaa1111-2222-4222-8222-222222222222']) {
    const dir = path.join(dshRoot, 'cold-vault/sessions/--ws--', `session-${sid}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'session.v4.jsonl.zstd'),
      execFileSync('zstd', ['-q', '-c'], { input: JSON.stringify({ version: 4, id: `session-${sid}`, cwd: sshTarget }) + '\n' }),
    );
  }
  const ambigRes = spawnSync(process.execPath, [RECALL_BIN, 'aaaa1111', '--dsh-root', dshRoot, '--json'], { encoding: 'utf8' });
  assert.notEqual(ambigRes.status, 0);
  assert.match(ambigRes.stdout, /Ambiguous session prefix/);

  const exactRes = spawnSync(process.execPath, [RECALL_BIN, 'aaaa1111-1111-4111-8111-111111111111', '--dsh-root', dshRoot, '--json'], { encoding: 'utf8' });
  assert.equal(exactRes.status, 0);
  assert.equal(JSON.parse(exactRes.stdout).cwdValid, false, 'Must reject .ssh path as unsafe cwd');
  assert.equal(fs.existsSync(sshTarget), false, 'Must never mkdir .ssh/authorized_keys');
});

test('ARCH-03, UI-01, & UI-02: ViewerKit 401 opens auth modal, out-of-order session responses do not clobber newer views, and EN/ZH toggle updates ViewerKit', async () => {
  // 1. ViewerKit 401 triggers `#aavAuthModal`
  const hAuth = createInteractiveSpaHarness({
    fetchHandler: async url => {
      const u = String(url);
      if (u.startsWith('/api/fs/file')) {
        return { status: 401, ok: false, json: async () => ({ ok: false, authRequired: true }) };
      }
      if (u === '/api/health') return { status: 200, ok: true, json: async () => ({ ok: true, version: '0.3.0', sources: [], mcp: { configured: false } }) };
      if (u === '/api/sources') return { status: 200, ok: true, json: async () => ({ ok: true, sources: [] }) };
      return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
    },
  });
  hAuth.bootApp();
  await new Promise(r => setTimeout(r, 25));
  const wb = hAuth.win.ViewerKit.createFileWorkbench({
    splitHostEl: hAuth.elementsById.get('splitHost'),
    drawerEl: hAuth.elementsById.get('fileDrawer'),
    resizerEl: hAuth.elementsById.get('drawerResizer'),
  });
  await wb.openFile('/workspace/protected.ts', { line: 1 });
  assert.ok(hAuth.elementsById.has('aavAuthModal'), '401 inside ViewerKit must prompt #aavAuthModal');

  // 2. Out-of-order `openSession` race guard + bilingual toggle
  let resolveSlowSession = null;
  const hRace = createInteractiveSpaHarness({
    initialSearch: '?source=t3',
    lang: 'zh-CN',
    fetchHandler: async url => {
      const u = String(url);
      if (u === '/api/health') return { status: 200, ok: true, json: async () => ({ ok: true, version: '0.3.0', sources: [{ id: 't3', count: 2 }], mcp: { configured: false } }) };
      if (u === '/api/sources') return { status: 200, ok: true, json: async () => ({ ok: true, sources: [{ id: 't3', label: 'T3 Code', capabilities: {} }] }) };
      if (u.startsWith('/api/sources/t3/sessions?')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            items: [
              { id: 'slow-1', title: 'Slow Session 1', updatedAt: '2026-11-27T10:00:00Z' },
              { id: 'fast-2', title: 'Fast Session 2', updatedAt: '2026-11-27T10:01:00Z' },
            ],
          }),
        };
      }
      if (u.endsWith('/sessions/slow-1')) {
        return new Promise(resolve => {
          resolveSlowSession = () =>
            resolve({
              status: 200,
              ok: true,
              json: async () => ({
                id: 'slow-1',
                source: 't3',
                title: 'STALE SLOW TITLE',
                messages: [{ role: 'assistant', text: 'stale body' }],
              }),
            });
        });
      }
      if (u.endsWith('/sessions/fast-2')) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            id: 'fast-2',
            source: 't3',
            title: 'FRESH FAST TITLE',
            messages: [{ role: 'assistant', text: 'fresh body' }],
          }),
        };
      }
      return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
    },
  });
  hRace.bootApp();
  await new Promise(r => setTimeout(r, 40));

  const cards = hRace.elementsById.get('list').querySelectorAll('.item');
  assert.equal(cards.length, 2);
  // Click slow session first, then immediately click fast session
  cards[0].click();
  cards[1].click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(hRace.elementsById.get('vTitle').textContent, 'FRESH FAST TITLE');

  // Now resolve the stale slow request and ensure it is discarded
  resolveSlowSession?.();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(hRace.elementsById.get('vTitle').textContent, 'FRESH FAST TITLE');

  // Bilingual switch updates both app.js and ViewerKit sidebar toggle label
  assert.match(hRace.elementsById.get('btnToggleSidebar').textContent, /收起侧栏/);
  hRace.elementsById.get('btnLang').click();
  assert.match(hRace.elementsById.get('btnToggleSidebar').textContent, /Hide Sidebar/);
});

test('Pre-Release RC24/RC25 Parity: escaped-JSON inner quotes, 200KB backslash flood O(n), YAML block scalars, trusted .venv guard, and git-history hygiene scanner', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-prerel-rc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Escaped JSON with inner double-escaped quote (`\\\"`) must redact completely without truncating
  for (const input of [
    '{"payload": "{\\"password\\": \\"ab\\\\\\"cdefgh123456\\"}"}',
    '{"payload": "{\\"password\\": \\"abcdef\\\\\\"gh123456\\", \\"Authorization\\": \\"Digest user=a, resp=abcdef123456\\"}"}',
  ]) {
    const out = redactText(input);
    assert.doesNotMatch(out, /cdefgh123456|gh123456|abcdef123456/);
    assert.doesNotThrow(() => JSON.parse(out));
    assert.equal(redactText(out), out);
  }

  // 2. 200KB backslash flood before unclosed key/Authorization must stay <50ms O(n)
  redactText('\\\\\\"api_key\\": \\"warmup123456\\", \\"Authorization\\": \\"Bearer warmup123456\\"');
  for (const [label, flood] of [
    ['backslash_flood_kv', '\\'.repeat(200000) + '"api_key": "unclosed'],
    ['backslash_flood_auth', '\\'.repeat(200000) + '"Authorization": "Bearer unclosed'],
  ]) {
    let bestMs = Infinity;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const t0 = performance.now();
      redactText(flood);
      bestMs = Math.min(bestMs, performance.now() - t0);
    }
    assert.ok(bestMs < 50, `Backslash flood ReDoS budget exceeded on ${label}: ${bestMs.toFixed(2)}ms (<50ms)`);
  }

  // 3. YAML multi-line literal/folded block scalars (`|`, `>2`, `- token: |`, and short folded lines `alpha`+`bravo`)
  const yamlBlock = [
    'api_key: |',
    '  yaml_multiline_secret_line_112233',
    '  yaml_multiline_secret_line_445566',
    'password: >',
    '  alpha',
    '  bravo',
    'items:',
    '  - secret_token: >2',
    '      yaml_folded_seq_secret_778899',
    '  - private_key: |',
    '      /etc/ssl/certs/public.crt',
    'next_key: keep_me',
  ].join('\n');
  const outYamlBlock = redactText(yamlBlock);
  assert.doesNotMatch(outYamlBlock, /112233|445566|778899|\balpha\b|\bbravo\b/);
  assert.match(outYamlBlock, /next_key: keep_me/);
  assert.match(outYamlBlock, /\/etc\/ssl\/certs\/public\.crt/);
  assert.equal(redactText(outYamlBlock), outYamlBlock);

  // 3b. Bare KV inside JSON string must not consume the quote's escape backslash, while bare backslashes (`ab\cd`) still redact in full
  const bareInJson = '{"note":"password=demo-value\\" next"}';
  const outBareInJson = redactText(bareInJson);
  assert.doesNotMatch(outBareInJson, /demo-value/);
  assert.equal(JSON.parse(outBareInJson).note, 'password=[REDACTED]" next');

  const bareEvenSlashJson = '{"note":"password=ab1234\\\\"}';
  const outBareEvenSlash = redactText(bareEvenSlashJson);
  assert.doesNotMatch(outBareEvenSlash, /ab1234/);
  assert.equal(JSON.parse(outBareEvenSlash).note, 'password=[REDACTED]');

  const bareLiteralSlash = 'password=ab\\cd123456 --password xy\\zw123456';
  const outBareLiteralSlash = redactText(bareLiteralSlash);
  assert.doesNotMatch(outBareLiteralSlash, /ab\\cd|123456|xy\\zw/);
  assert.equal(outBareLiteralSlash, 'password=[REDACTED] --password [REDACTED]');

  const flagPathHits = parseSearchText('• [org/repo@main] docs/--password demo-value.md');
  assert.equal(flagPathHits.length, 1);
  assert.doesNotMatch(flagPathHits[0].path, /demo-value/);
  assert.doesNotMatch(flagPathHits[0].title, /demo-value/);

  // 4. Trusted .venv auto-wire boundary in normalizeMcpLaunchTarget (checks repoRoot, .venv, .venv/bin, and gts)
  const fakeRepo = path.join(tmp, 'gs-repo');
  fs.mkdirSync(path.join(fakeRepo, 'bin'), { recursive: true, mode: 0o755 });
  fs.mkdirSync(path.join(fakeRepo, '.venv', 'bin'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(fakeRepo, 'bin', 'mcp-server'), '#!/usr/bin/env node\n', { mode: 0o755 });
  const fakeGts = path.join(fakeRepo, '.venv', 'bin', 'gts');
  fs.writeFileSync(fakeGts, '#!/usr/bin/env python3\n', { mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.chmodSync(fakeRepo, 0o755);
    fs.chmodSync(path.join(fakeRepo, '.venv'), 0o755);
    fs.chmodSync(path.join(fakeRepo, '.venv', 'bin'), 0o755);
    fs.chmodSync(fakeGts, 0o755);
    const trusted = normalizeMcpLaunchTarget(fakeRepo, [], { platform: 'linux' });
    assert.equal(trusted.env?.GITEA_SEARCH_CLI, fakeGts);

    // Group/world-writable .venv OR .venv/bin must NOT be auto-wired
    fs.chmodSync(path.join(fakeRepo, '.venv', 'bin'), 0o777);
    const untrustedBinDir = normalizeMcpLaunchTarget(fakeRepo, [], { platform: 'linux' });
    assert.equal(untrustedBinDir.env, undefined);
    fs.chmodSync(path.join(fakeRepo, '.venv', 'bin'), 0o755);

    fs.chmodSync(path.join(fakeRepo, '.venv'), 0o777);
    const untrustedMode = normalizeMcpLaunchTarget(fakeRepo, [], { platform: 'linux' });
    assert.equal(untrustedMode.env, undefined);
    fs.chmodSync(path.join(fakeRepo, '.venv'), 0o755);

    // Symlinked .venv must NOT be auto-wired
    const symRepo = path.join(tmp, 'gs-sym');
    fs.mkdirSync(path.join(symRepo, 'bin'), { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(symRepo, 'bin', 'mcp-server'), '#!/usr/bin/env node\n', { mode: 0o755 });
    fs.symlinkSync(path.join(fakeRepo, '.venv'), path.join(symRepo, '.venv'), 'dir');
    const untrustedSym = normalizeMcpLaunchTarget(symRepo, [], { platform: 'linux' });
    assert.equal(untrustedSym.env, undefined);
  }

  // 5. check-hygiene.mjs --require-history catches leaked historical commits, commit bodies, & internal author emails
  const gitRepo = path.join(tmp, 'hygiene-git');
  fs.mkdirSync(path.join(gitRepo, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'check-hygiene.mjs'), path.join(gitRepo, 'scripts', 'check-hygiene.mjs'));

  const noGitDirRes = spawnSync(process.execPath, [path.join(gitRepo, 'scripts', 'check-hygiene.mjs'), '--require-history'], { encoding: 'utf8' });
  assert.equal(noGitDirRes.status, 1, '--require-history must fail closed when .git is absent');

  const badFlagRes = spawnSync(process.execPath, [path.join(gitRepo, 'scripts', 'check-hygiene.mjs'), '--rev-range', '--evil'], { encoding: 'utf8' });
  assert.equal(badFlagRes.status, 2);

  if (spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0) {
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'offzen', GIT_AUTHOR_EMAIL: 'offzen@outlook.com', GIT_COMMITTER_NAME: 'offzen', GIT_COMMITTER_EMAIL: 'offzen@outlook.com' };
    execFileSync('git', ['init', '-q', gitRepo], { env: gitEnv });
    fs.writeFileSync(path.join(gitRepo, 'README.md'), '# Clean Public Repo\n');
    execFileSync('git', ['-C', gitRepo, 'add', '.'], { env: gitEnv });
    execFileSync('git', ['-C', gitRepo, 'commit', '-qm', 'feat: initial clean commit'], { env: gitEnv });

    const okRes = spawnSync(process.execPath, [path.join(gitRepo, 'scripts', 'check-hygiene.mjs'), '--require-history'], { encoding: 'utf8' });
    assert.equal(okRes.status, 0, `Expected clean repo history to pass: ${okRes.stderr}`);

    // Commit with non-public author email, body-only internal domain, + deleted private endpoint in history must fail --require-history
    const badEmail = `dev@box.${'internal'}`;
    const badUrl = `http://${'10.0.0.9'}:3000/repo`;
    const badHost = `mirror.${'internal'}`;
    const badEnv = { ...process.env, GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: badEmail, GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: badEmail };
    fs.writeFileSync(path.join(gitRepo, 'README.md'), `Endpoint ${badUrl}\n`);
    execFileSync('git', ['-C', gitRepo, 'commit', '-qa', '-m', 'docs: update guide', '-m', `Prefix\x1fBody ref: ${badHost}`], { env: badEnv });
    fs.writeFileSync(path.join(gitRepo, 'README.md'), '# Clean Public Repo\n');
    execFileSync('git', ['-C', gitRepo, 'commit', '-qam', 'fix: remove url from working tree'], { env: gitEnv });

    const failRes = spawnSync(process.execPath, [path.join(gitRepo, 'scripts', 'check-hygiene.mjs'), '--require-history'], { encoding: 'utf8' });
    assert.equal(failRes.status, 1, 'Expected --require-history to reject leaked historical diff, commit body, and non-public author');
    assert.match(failRes.stderr, /non-public author email/);
    assert.match(failRes.stderr, /commit message matched Internal Domain Suffix/);
    assert.match(failRes.stderr, /historical diff added line matched RFC1918/);
  }

  // 6. extractTgzPureNode handles multi-byte UTF-8 PAX headers accurately by byte length
  const makeTarBlock = (name, typeFlagChar, payloadBuf) => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
    hdr.write('0000644\0', 100, 8, 'ascii');
    hdr.write('0000000\0', 108, 8, 'ascii');
    hdr.write('0000000\0', 116, 8, 'ascii');
    hdr.write(payloadBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    hdr.write('00000000000\0', 136, 12, 'ascii');
    hdr.fill(0x20, 148, 156);
    hdr[156] = typeFlagChar.charCodeAt(0);
    hdr.write('ustar\0', 257, 6, 'ascii');
    hdr.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += hdr[i];
    hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    const pad = (512 - (payloadBuf.length % 512)) % 512;
    return Buffer.concat([hdr, payloadBuf, Buffer.alloc(pad, 0)]);
  };
  const buildPaxRecord = (key, val) => {
    const tail = ` ${key}=${val}\n`;
    const tailBytes = Buffer.byteLength(tail, 'utf8');
    let len = String(tailBytes + 2).length + tailBytes;
    while (String(len).length + tailBytes !== len) {
      len = String(len).length + tailBytes;
    }
    return Buffer.from(`${len}${tail}`, 'utf8');
  };
  const paxPayload = Buffer.concat([
    buildPaxRecord('path', 'package/中文说明.md'),
    buildPaxRecord('mtime', '1700000000'),
  ]);
  const fileBody = Buffer.from('# UTF-8 PAX OK\n', 'utf8');
  const rawTar = Buffer.concat([
    makeTarBlock('PaxHeader/doc', 'x', paxPayload),
    makeTarBlock('package/fallback.md', '0', fileBody),
    Buffer.alloc(1024, 0),
  ]);
  const tgzPath = path.join(tmp, 'unicode-pax.tgz');
  const paxOut = path.join(tmp, 'pax-unpacked');
  fs.writeFileSync(tgzPath, zlib.gzipSync(rawTar));
  extractTgzPureNode(tgzPath, paxOut);
  assert.equal(fs.readFileSync(path.join(paxOut, 'package', '中文说明.md'), 'utf8'), '# UTF-8 PAX OK\n');

  // Reject unsupported tar entry typeFlag (e.g. symlink '2') even with empty entry name, and reject junk octal size
  const badTypeTar = Buffer.concat([makeTarBlock('', '2', Buffer.alloc(0)), Buffer.alloc(1024, 0)]);
  const badTypeTgz = path.join(tmp, 'bad-type.tgz');
  fs.writeFileSync(badTypeTgz, zlib.gzipSync(badTypeTar));
  assert.throws(() => extractTgzPureNode(badTypeTgz, path.join(tmp, 'out-bad1')), /Unsupported tar entry typeFlag/);

  const junkSizeBlock = makeTarBlock('package/a.txt', '0', Buffer.from('ok'));
  junkSizeBlock.write('0000002xyz \0', 124, 12, 'ascii');
  const junkSizeTgz = path.join(tmp, 'junk-size.tgz');
  fs.writeFileSync(junkSizeTgz, zlib.gzipSync(Buffer.concat([junkSizeBlock, Buffer.alloc(1024, 0)])));
  assert.throws(() => extractTgzPureNode(junkSizeTgz, path.join(tmp, 'out-bad2')), /Malformed tar entry size/);
});
