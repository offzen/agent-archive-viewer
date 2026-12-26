import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { resolveConfig } from '../lib/config.mjs';
import { resolveCanonicalPath } from '../lib/core/fs-browser.mjs';
import { createLocalSearchIndex, probeSqliteFts5 } from '../lib/core/local-index.mjs';
import { createClaudeAdapter, createCodexAdapter } from '../lib/sources/claude-codex-adapter.mjs';
import {
  createAiderAdapter,
  createGeminiAdapter,
  createOpenCodeAdapter,
  safeIsoDate,
} from '../lib/sources/extra-agents-adapter.mjs';
import { isPathWithinRoot, walkSourceFiles } from '../lib/sources/file-source-core.mjs';
import { createSourceRegistry } from '../lib/sources/index.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN = path.join(ROOT, 'bin', 'archive-viewer.mjs');
const localFtsEngine = process.platform === 'linux' ? 'local-fts5' : 'scan';
const localLikeEngine = process.platform === 'linux' ? 'local-like' : 'scan';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P0-1: probeSqliteFts5 reports runtime support and degraded localIndex falls back to direct file scan', () => {
  const probe = probeSqliteFts5();
  assert.equal(probe.ok, true);
  assert.equal(probe.sqlite, true);
  assert.equal(probe.fts5, true);
  assert.equal(probe.error, null);

  const tmp = makeTempDir('aav-p01-fallback-');
  const mdDir = path.join(tmp, 'notes');
  const dirAsDb = path.join(tmp, 'unwritable-dir');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.mkdirSync(dirAsDb, { recursive: true });
  fs.writeFileSync(
    path.join(mdDir, 'incident.md'),
    '# Fallback Verification\n\nThis note contains uniqueTokenFallback991 for direct scan testing.\n',
    'utf8',
  );

  // Passing an existing directory as dbPath forces DatabaseSync init failure (same unavailable path as missing FTS5)
  const brokenIdx = createLocalSearchIndex({ dbPath: dirAsDb });
  try {
    assert.equal(brokenIdx.isAvailable(), false);
    const st = brokenIdx.stats();
    assert.equal(st.ok, false);
    assert.equal(st.available, false);
    assert.ok(typeof st.degradedReason === 'string' && st.degradedReason.length > 0);
    assert.equal(brokenIdx.searchSource('markdown', { q: 'uniqueTokenFallback991' }), null);

    const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: brokenIdx });
    const res = md.searchSessions({ q: 'uniqueTokenFallback991' });
    assert.equal(res.engine, 'scan', 'Must genuinely fall back to direct file scan instead of returning silent 0 hits');
    assert.equal(res.items.length, 1);
    assert.match(res.items[0].snippet, /uniqueTokenFallback991/);
  } finally {
    brokenIdx.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-1: simulated missing-FTS5 localIndex object triggers file-source-core scan fallback', () => {
  const tmp = makeTempDir('aav-p01-mockfts-');
  const claudeDir = path.join(tmp, 'claude', 'proj-a');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'sess1.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-fts-fallback',
        cwd: '/work/demo',
        timestamp: '2026-11-28T10:00:00.000Z',
        message: { role: 'user', content: 'Investigate alphaBravoFallback42 latency' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-fts-fallback',
        timestamp: '2026-11-28T10:01:00.000Z',
        message: { role: 'assistant', content: 'Found root cause in pool timeout.' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const mockNoFts = {
    isAvailable: () => false,
    syncSource: () => ({ available: false, reason: 'no such module: fts5', synced: 0, skipped: 0, total: 0 }),
    searchSource: () => null,
    stats: () => ({
      ok: false,
      available: false,
      fts5Supported: false,
      indexedDocs: 0,
      lastSyncAt: null,
      degradedReason: 'no such module: fts5',
      sources: {},
    }),
    close() {},
  };

  try {
    const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), ttlMs: 0, localIndex: mockNoFts });
    const res = claude.searchSessions({ q: 'alphaBravoFallback42' });
    assert.equal(res.engine, 'scan');
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].id, 'sess-fts-fallback');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-2: CLI search supports --json (with hits & 0 hits) and reports 0-hit notice on stderr in text mode', () => {
  const tmp = makeTempDir('aav-p02-cli-');
  const mdDir = path.join(tmp, 'docs');
  const idxDb = path.join(tmp, 'idx.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'sample.md'), '# Sample\n\nNeedleToken7788 in body.\n', 'utf8');

  try {
    // 1. --json with hits
    const hitRaw = execFileSync(
      process.execPath,
      [CLI_BIN, 'search', 'NeedleToken7788', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    const hitJson = JSON.parse(hitRaw);
    assert.equal(hitJson.ok, true);
    assert.equal(hitJson.query, 'NeedleToken7788');
    assert.equal(hitJson.totalHits, 1);
    assert.equal(hitJson.hasErrors, false);
    assert.equal(hitJson.results.length, 1);
    assert.equal(hitJson.results[0].source, 'markdown');
    assert.equal(hitJson.results[0].count, 1);

    // 2. --json with 0 hits
    const zeroRaw = execFileSync(
      process.execPath,
      [CLI_BIN, 'search', 'NoSuchTokenAnywhere999', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    const zeroJson = JSON.parse(zeroRaw);
    assert.equal(zeroJson.ok, true);
    assert.equal(zeroJson.query, 'NoSuchTokenAnywhere999');
    assert.equal(zeroJson.totalHits, 0);
    assert.equal(zeroJson.hasErrors, false);

    // 3. Text mode with 0 hits: clean stdout, helpful stderr notice, exit 0
    const textZero = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'NoSuchTokenAnywhere999', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(textZero.status, 0);
    assert.equal(textZero.stdout.trim(), '');
    assert.match(textZero.stderr, /No matches for "NoSuchTokenAnywhere999"/);

    // 4. doctor explicitly reports sqliteFts5 and localIndex probe fields
    const docRaw = execFileSync(
      process.execPath,
      [CLI_BIN, 'doctor', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    const docJson = JSON.parse(docRaw);
    assert.equal(docJson.sqliteFts5.ok, true);
    assert.equal(docJson.sqliteFts5.fts5, true);
    assert.equal(docJson.localIndex.enabled, true);
    assert.equal(docJson.localIndex.available, process.platform === 'linux');
    assert.equal(docJson.localIndex.fts5Supported, true);
    if (process.platform === 'linux') {
      assert.equal(docJson.localIndex.degradedReason, null);
    } else {
      assert.match(docJson.localIndex.degradedReason, /Refusing acl-not-verified/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-3: malformed/schema-mismatched JSONL files are skipped with diagnostics in health() and /api/health', async () => {
  const tmp = makeTempDir('aav-p03-diag-');
  const claudeDir = path.join(tmp, 'claude', 'proj');
  const codexDir = path.join(tmp, 'codex', '2026');
  const idxDb = path.join(tmp, 'idx.sqlite');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  // Valid Claude session + malformed Claude JSONL
  fs.writeFileSync(
    path.join(claudeDir, 'good.jsonl'),
    JSON.stringify({
      type: 'user',
      sessionId: 'claude-good-1',
      cwd: '/work/app',
      timestamp: '2026-11-29T08:00:00.000Z',
      message: { role: 'user', content: 'Hello Claude valid message' },
    }) + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(claudeDir, 'broken.jsonl'), '{not valid json\n{"unrelated":true}\n', 'utf8');

  // Schema-mismatched Codex JSONL (no response_item messages)
  fs.writeFileSync(
    path.join(codexDir, 'empty-schema.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: 'ghost-codex', cwd: '/work/app' } }) + '\n',
    'utf8',
  );

  const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), ttlMs: 0 });
  const codex = createCodexAdapter({ dir: path.join(tmp, 'codex'), ttlMs: 0 });

  assert.equal(claude.listSessions().items.length, 1);
  assert.equal(claude.listSessions().items[0].id, 'claude-good-1');
  const ch = claude.health();
  assert.equal(ch.skippedCount, 1);
  assert.ok(Array.isArray(ch.recentErrors) && ch.recentErrors.length === 1);
  assert.match(ch.recentErrors[0], /broken\.jsonl/);

  assert.equal(codex.listSessions().items.length, 0);
  const xh = codex.health();
  assert.equal(xh.skippedCount, 1);
  assert.match(xh.recentErrors[0], /empty-schema\.jsonl/);

  // Verify /api/health returns rich localIndex + sqliteFts5 + source diagnostics without leaking dbPath
  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    noAutoDiscover: true,
    claudeDir: path.join(tmp, 'claude'),
    codexDir: path.join(tmp, 'codex'),
    indexDbPath: idxDb,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/sources/claude/groups`)).status, 200);
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.sqliteFts5.fts5, true);
    assert.equal(body.localIndex.enabled, true);
    assert.equal(body.localIndex.available, process.platform === 'linux');
    assert.equal('dbPath' in body.localIndex, false, '/api/health must not expose host dbPath');
    const claudeHealth = body.sources.find(s => s.id === 'claude');
    assert.equal(claudeHealth.skippedCount, 1);
    assert.equal(claudeHealth.recentErrors.length, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.3.1 review hardening: null/non-string JSONL safety, sidechain silent filter, Unicode root, degraded path masking & CLI JSON validation', async () => {
  const tmp = makeTempDir('aav-v031-hardening-');
  const claudeDir = path.join(tmp, 'claude', 'proj');
  const codexDir = path.join(tmp, 'codex', '2026');
  const unicodeMdDir = path.join(tmp, 'notes-📁');
  const blockerFile = path.join(tmp, 'blocker-file');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(unicodeMdDir, { recursive: true });
  fs.writeFileSync(blockerFile, 'not-a-directory', 'utf8');

  try {
    // 1. Claude: null JSONL line + non-string cwd + valid sibling + sidechain-only file + secret in cwd
    fs.writeFileSync(
      path.join(claudeDir, 'null-and-bad-cwd.jsonl'),
      [
        'null',
        '42',
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-badcwd',
          cwd: { bad: true },
          timestamp: 12345,
          message: { role: 'user', content: 'Survives null line and non-string cwd' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(claudeDir, 'agent-sidechain.jsonl'),
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        sessionId: 'sub-1',
        cwd: '/work/app',
        message: { role: 'user', content: 'Internal subagent turn' },
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(claudeDir, 'secret-cwd.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-secret-cwd',
          cwd: '/work/token=superSecretToken999',
          timestamp: '2026-11-29T08:00:00.000Z',
          message: { role: 'user', content: 'Investigate alphaTokenNeedle latency' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-secret-cwd',
          timestamp: '2026-11-29T08:01:00.000Z',
          message: { role: 'assistant', content: 'Resolved betaPoolTimeout in worker.' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 2. Codex: null JSONL line + valid sibling
    fs.writeFileSync(
      path.join(codexDir, 'null-codex.jsonl'),
      [
        'null',
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-ok-1', cwd: { bad: 1 } } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'Codex null-line resilience' } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), ttlMs: 0 });
    const codex = createCodexAdapter({ dir: path.join(tmp, 'codex'), ttlMs: 0 });
    assert.equal(claude.listSessions().items.length, 2, 'sidechain-only file filtered; null/non-string cwd files parsed');
    assert.equal(claude.health().skippedCount, undefined, 'sidechain-only file must not trigger skippedCount warning');
    assert.equal(codex.listSessions().items.length, 1, 'Codex null line must not crash source');

    // Multi-token cross-message AND in direct scan fallback
    const multiHit = claude.searchSessions({ q: 'alphaTokenNeedle betaPoolTimeout' });
    assert.equal(multiHit.engine, 'scan');
    assert.equal(multiHit.items.length, 1);

    // 3. Supplementary Unicode root path (notes-📁) with local FTS5 + short LIKE query
    fs.writeFileSync(path.join(unicodeMdDir, 'runbook.md'), '# Runbook\n\nUnicodeScopeNeedle42 and xy\n', 'utf8');
    const idx = createLocalSearchIndex({ dbPath: path.join(tmp, 'unicode-idx.sqlite') });
    const md = createMarkdownAdapter({ dirs: [unicodeMdDir], localIndex: idx });
    const uniFts = md.searchSessions({ q: 'UnicodeScopeNeedle42' });
    assert.equal(uniFts.engine, localFtsEngine, 'Unicode root query must use the available local index or scan fallback');
    assert.equal(uniFts.items.length, 1, 'FTS5 search must match under supplementary Unicode root');
    const uniLike = md.searchSessions({ q: 'xy' });
    assert.equal(uniLike.engine, localLikeEngine, 'short Unicode root query must use the available local index or scan fallback');
    assert.equal(uniLike.items.length, 1, 'short-query LIKE must match under supplementary Unicode root');
    idx.close();

    // 4. Degraded /api/health must not leak host indexDbPath
    const badIdxPath = path.join(blockerFile, 'nested', 'idx.sqlite');
    const { server } = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      noAutoDiscover: true,
      claudeDir: path.join(tmp, 'claude'),
      indexDbPath: badIdxPath,
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.localIndex.available, false);
      assert.ok(body.localIndex.degradedReason);
      assert.equal(JSON.stringify(body).includes(tmp), false, 'degraded /api/health payload must not leak host tmp path');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }

    // 5. CLI search --json redacts group/workspace & rejects invalid --source with clean JSON
    const secretSearch = execFileSync(
      process.execPath,
      [CLI_BIN, 'search', 'alphaTokenNeedle', '--claude-dir', path.join(tmp, 'claude'), '--no-local-index', '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    const secretPayload = JSON.parse(secretSearch);
    assert.equal(secretPayload.ok, true);
    assert.equal(secretPayload.totalHits, 1);
    assert.equal(secretSearch.includes('superSecretToken999'), false, 'CLI search --json must redact credentials in group/workspace');

    const badSourceRes = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'needle', '--source', 'typo', '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.notEqual(badSourceRes.status, 0, 'invalid --source must exit non-zero');
    const badSourceJson = JSON.parse(badSourceRes.stdout);
    assert.equal(badSourceJson.ok, false);
    assert.match(badSourceJson.error, /Unknown source ID/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createSpaTestHarness({ initialSearch = '', fetchHandler, lang = 'en-US' } = {}) {
  const storage = new Map();
  const elementsById = new Map();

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

  function createElement(tag = 'div', id = '') {
    const listeners = new Map();
    let clsStr = '';
    let htmlStr = '';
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
      isConnected: true,
      style: { setProperty() {} },
      options: Array.from({ length: 6 }, () => ({ textContent: '', value: '', disabled: false })),
      onclick: null,
      _syncClass() { clsStr = el.classList._toString(); },
      get className() { return clsStr; },
      set className(v) { clsStr = String(v || ''); el.classList._fromString(clsStr); },
      get innerHTML() { return htmlStr; },
      set innerHTML(v) { htmlStr = String(v || ''); },
      setAttribute(k, v) { el[k] = String(v); },
      getAttribute(k) { return el[k] ?? null; },
      appendChild(child) { if (child?.id) elementsById.set(child.id, child); },
      remove() { el.isConnected = false; if (id) elementsById.delete(id); },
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
        return createElement('div');
      },
      querySelectorAll() { return []; },
    };
    el.classList = makeClassList(el);
    if (id) elementsById.set(id, el);
    return el;
  }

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
    addEventListener() {},
  };

  const doc = {
    documentElement: createElement('html'),
    head: createElement('head'),
    body: createElement('body'),
    getElementById(id) { return elementsById.get(id) || createElement('div', id); },
    createElement(tag) { return createElement(tag); },
    createDocumentFragment() { return { appendChild() {} }; },
    createTextNode(txt) { return { nodeValue: txt }; },
    createTreeWalker() { return { nextNode() { return null; } }; },
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === '.side-tab') return [elementsById.get('tabSessions'), elementsById.get('tabFiles')];
      return [];
    },
    addEventListener() {},
  };

  const localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
  };

  const safeSetTimeout = (fn, ms) => (Number(ms) >= 1000 ? 0 : setTimeout(fn, ms));
  const ctx = {
    window: win,
    document: doc,
    localStorage,
    navigator: win.navigator,
    URLSearchParams,
    URL,
    NodeFilter: { SHOW_TEXT: 4 },
    fetch: fetchHandler,
    setTimeout: safeSetTimeout,
    clearTimeout,
    console,
  };
  ctx.globalThis = ctx;
  win.document = doc;
  win.localStorage = localStorage;
  win.fetch = fetchHandler;
  win.URLSearchParams = URLSearchParams;

  for (const rel of ['public/i18n.js', 'public/file-viewer.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
  }

  return {
    elementsById,
    bootApp() {
      vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'), ctx, { filename: 'public/app.js' });
    },
  };
}

test('Finding #1 (P1): concurrent syncSource resolves live fts_rowid inside BEGIN IMMEDIATE and never deletes reused FTS rows', { skip: process.platform !== 'linux' }, () => {
  const tmp = makeTempDir('aav-f1-concurrency-');
  const claudeRoot = path.join(tmp, 'claude');
  const mdRoot = path.join(tmp, 'md');
  const idxPath = path.join(tmp, 'shared-cache.sqlite');
  fs.mkdirSync(claudeRoot, { recursive: true });
  fs.mkdirSync(mdRoot, { recursive: true });

  const claudeFile = path.join(claudeRoot, 'sess-a.jsonl');
  const mdFile = path.join(mdRoot, 'replacement.md');
  fs.writeFileSync(claudeFile, '{"ok":true}\n', 'utf8');
  fs.writeFileSync(mdFile, '# Replacement\n\nReplacementLiveRowidNeedle777\n', 'utf8');

  const idxA = createLocalSearchIndex({ dbPath: idxPath });
  const idxB = createLocalSearchIndex({ dbPath: idxPath });
  try {
    // 1. Sub-case A: stale pre-lock deletion/skip race (`extractMessagesFn` returns null after rowid reuse)
    idxA.syncSource(
      'claude',
      [{ id: 'sess-a', title: 'Old Claude', filePath: claudeFile, updatedAtMs: 1000, sizeBytes: 12 }],
      () => ({ messages: [{ role: 'user', text: 'InitialClaudeRowidOneBody' }] }),
      { scopeRoots: [claudeRoot] },
    );

    idxB.syncSource(
      'claude',
      [{ id: 'sess-a', title: 'Old Claude', filePath: claudeFile, updatedAtMs: 2000, sizeBytes: 12 }],
      () => {
        // After idxB's pre-lock SELECT but BEFORE idxB's BEGIN IMMEDIATE:
        // idxA deletes claude:sess-a (freeing rowid 1) and inserts markdown:rep-1 (reusing rowid 1)
        idxA.syncSource('claude', [], () => null, { scopeRoots: [claudeRoot], skippedPaths: [claudeFile] });
        idxA.syncSource(
          'markdown',
          [{ id: 'rep-1', title: 'Replacement Doc', filePath: mdFile, updatedAtMs: 3000, sizeBytes: 48 }],
          () => ({ messages: [{ role: 'document', text: 'ReplacementLiveRowidNeedle777' }] }),
          { scopeRoots: [mdRoot] },
        );
        return null;
      },
      { scopeRoots: [claudeRoot] },
    );

    const hitAfterSkipRace = idxA.searchSource('markdown', {
      q: 'ReplacementLiveRowidNeedle777',
      scopeRoots: [mdRoot],
    });
    assert.equal(hitAfterSkipRace?.items.length, 1, 'Skipped stale sync must not delete replacement FTS row');

    // 2. Sub-case B: stale pre-lock upsert fallback race (`extractMessagesFn` returns updated doc after rowid reuse)
    idxA.clear();
    idxA.syncSource(
      'claude',
      [{ id: 'sess-b', title: 'Claude B', filePath: claudeFile, updatedAtMs: 1000, sizeBytes: 12 }],
      () => ({ messages: [{ role: 'user', text: 'SecondRaceInitialToken' }] }),
      { scopeRoots: [claudeRoot] },
    );

    idxB.syncSource(
      'claude',
      [{ id: 'sess-b', title: 'Claude B', filePath: claudeFile, updatedAtMs: 2000, sizeBytes: 12 }],
      () => {
        idxA.syncSource('claude', [], () => null, { scopeRoots: [claudeRoot], skippedPaths: [claudeFile] });
        idxA.syncSource(
          'markdown',
          [{ id: 'rep-2', title: 'Replacement Doc 2', filePath: mdFile, updatedAtMs: 3000, sizeBytes: 48 }],
          () => ({ messages: [{ role: 'document', text: 'SurvivingMarkdownFtsNeedle888' }] }),
          { scopeRoots: [mdRoot] },
        );
        return { messages: [{ role: 'user', text: 'UpdatedClaudeConcurrentToken999' }] };
      },
      { scopeRoots: [claudeRoot] },
    );

    const mdSurvives = idxA.searchSource('markdown', {
      q: 'SurvivingMarkdownFtsNeedle888',
      scopeRoots: [mdRoot],
    });
    const claudeSurvives = idxB.searchSource('claude', {
      q: 'UpdatedClaudeConcurrentToken999',
      scopeRoots: [claudeRoot],
    });
    assert.equal(mdSurvives?.items.length, 1, 'Concurrent upsert must never delete replacement FTS row via stale prevRowid');
    assert.equal(claudeSurvives?.items.length, 1, 'Concurrent upsert must index updated document cleanly');

    // 3. Sub-case C: same-source interleaving — sync A with an older catalog must NOT delete sync B's newly indexed session
    idxA.clear();
    const s1File = path.join(claudeRoot, 'same-src-1.jsonl');
    const s2File = path.join(claudeRoot, 'same-src-2.jsonl');
    const s3File = path.join(claudeRoot, 'same-src-3.jsonl');
    fs.writeFileSync(
      s1File,
      JSON.stringify({ type: 'user', sessionId: 'same-src-1', cwd: claudeRoot, message: { role: 'user', content: 'SameSourceSessionOneNeedle111' } }) + '\n',
      'utf8',
    );
    const st1 = fs.statSync(s1File);

    idxA.syncSource(
      'claude',
      [{ id: 'same-src-1', title: 'Same 1', filePath: s1File, mtimeMs: st1.mtimeMs, sizeBytes: st1.size }],
      () => {
        // Sync B creates and indexes `same-src-2` in the SAME source and root after Sync A scanned its catalog
        fs.writeFileSync(
          s2File,
          JSON.stringify({ type: 'user', sessionId: 'same-src-2', cwd: claudeRoot, message: { role: 'user', content: 'SameSourceSessionTwoNeedle222' } }) + '\n',
          'utf8',
        );
        const st2 = fs.statSync(s2File);
        idxB.syncSource(
          'claude',
          [
            { id: 'same-src-1', title: 'Same 1', filePath: s1File, mtimeMs: st1.mtimeMs, sizeBytes: st1.size },
            { id: 'same-src-2', title: 'Same 2', filePath: s2File, mtimeMs: st2.mtimeMs, sizeBytes: st2.size },
          ],
          it => ({
            messages: [{ role: 'user', text: it.id === 'same-src-2' ? 'SameSourceSessionTwoNeedle222' : 'SameSourceSessionOneNeedle111' }],
          }),
          { scopeRoots: [claudeRoot] },
        );
        return { messages: [{ role: 'user', text: 'SameSourceSessionOneNeedle111' }] };
      },
      { scopeRoots: [claudeRoot] },
    );

    assert.equal(
      idxB.searchSource('claude', { q: 'SameSourceSessionTwoNeedle222', scopeRoots: [claudeRoot] })?.items.length,
      1,
      'Stale catalog in sync A must not delete newly indexed session from sync B when file exists on disk',
    );
    assert.equal(
      idxA.searchSource('claude', { q: 'SameSourceSessionOneNeedle111', scopeRoots: [claudeRoot] })?.items.length,
      1,
    );

    // Adapter-level TTL-cached stale catalog interleaving + real file deletion cleanup
    const claudeStale = createClaudeAdapter({ dir: claudeRoot, ttlMs: 60_000, localIndex: idxA });
    const claudeFresh = createClaudeAdapter({ dir: claudeRoot, ttlMs: 0, localIndex: idxB });
    claudeStale.listSessions(); // Caches catalog before s3File exists
    fs.writeFileSync(
      s3File,
      JSON.stringify({ type: 'user', sessionId: 'same-src-3', cwd: claudeRoot, message: { role: 'user', content: 'SameSourceSessionThreeNeedle333' } }) + '\n',
      'utf8',
    );
    assert.equal(claudeFresh.searchSessions({ q: 'SameSourceSessionThreeNeedle333' }).items.length, 1);
    claudeStale.searchSessions({ q: 'SameSourceSessionOneNeedle111' });
    assert.equal(
      idxB.searchSource('claude', { q: 'SameSourceSessionThreeNeedle333', scopeRoots: [claudeRoot] })?.items.length,
      1,
      'Adapter with cached pre-s3 catalog must not delete s3 from shared SQLite index',
    );
    fs.unlinkSync(s3File);
    claudeFresh.searchSessions({ q: 'SameSourceSessionOneNeedle111' });
    assert.equal(
      idxB.searchSource('claude', { q: 'SameSourceSessionThreeNeedle333', scopeRoots: [claudeRoot] })?.items.length,
      0,
      'Unlinked file must be deleted cleanly on subsequent sync',
    );
  } finally {
    idxA.close();
    idxB.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('Restored older backup file updates SQLite index & Gemini uses filesystem st.mtimeMs cache fingerprint', { skip: process.platform !== 'linux' }, () => {
  const tmp = makeTempDir('aav-restore-gem-mtime-');
  const mdDir = path.join(tmp, 'md');
  const gemDir = path.join(tmp, 'gemini', 'proj', 'chats');
  const idxPath = path.join(tmp, 'idx.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.mkdirSync(gemDir, { recursive: true });

  const localIndex = createLocalSearchIndex({ dbPath: idxPath });
  try {
    // 1. Restoring an older backup file (lower mtime_ms than previously indexed) must update FTS & meta
    const docPath = path.join(mdDir, 'backup-target.md');
    const nowSec = Math.floor(Date.now() / 1000);
    fs.writeFileSync(docPath, '# Current Doc\n\nNewerLiveContentToken808\n', 'utf8');
    fs.utimesSync(docPath, nowSec, nowSec);

    const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex });
    assert.equal(md.searchSessions({ q: 'NewerLiveContentToken808' }).items.length, 1);

    // Restore older backup with earlier mtime (-180s)
    fs.writeFileSync(docPath, '# Backup Doc\n\nRestoredOlderBackupToken707\n', 'utf8');
    fs.utimesSync(docPath, nowSec - 180, nowSec - 180);
    md.invalidateCache();

    const restoredHit = md.searchSessions({ q: 'RestoredOlderBackupToken707' });
    assert.equal(restoredHit.engine, 'local-fts5');
    assert.equal(restoredHit.items.length, 1, 'Restored older file must replace stale FTS content');
    assert.equal(md.searchSessions({ q: 'NewerLiveContentToken808' }).items.length, 0, 'Replaced newer content must be removed');

    // 2. Gemini same-size edit with unchanged `lastUpdated` must re-index when filesystem mtime advances
    const gemFp = path.join(gemDir, 'session-same-size.json');
    const fixedIso = '2026-11-29T10:00:00.000Z';
    const bodyA = JSON.stringify({
      sessionId: 'gem-mtime-1',
      lastUpdated: fixedIso,
      messages: [{ role: 'user', content: 'GeminiSameSizeAlpha11' }],
    });
    const bodyB = JSON.stringify({
      sessionId: 'gem-mtime-1',
      lastUpdated: fixedIso,
      messages: [{ role: 'user', content: 'GeminiSameSizeBravo22' }],
    });
    assert.equal(Buffer.byteLength(bodyA), Buffer.byteLength(bodyB));

    fs.writeFileSync(gemFp, bodyA, 'utf8');
    fs.utimesSync(gemFp, nowSec - 60, nowSec - 60);
    const gem = createGeminiAdapter({ dir: path.join(tmp, 'gemini'), ttlMs: 0, localIndex });
    const gemHitA = gem.searchSessions({ q: 'GeminiSameSizeAlpha11' });
    assert.equal(gemHitA.engine, 'local-fts5');
    assert.equal(gemHitA.items.length, 1);
    assert.equal(gemHitA.items[0].updatedAt, fixedIso);

    fs.writeFileSync(gemFp, bodyB, 'utf8');
    fs.utimesSync(gemFp, nowSec, nowSec);
    gem.invalidateCache();

    const gemHitB = gem.searchSessions({ q: 'GeminiSameSizeBravo22' });
    assert.equal(gemHitB.engine, 'local-fts5');
    assert.equal(gemHitB.items.length, 1, 'Gemini must re-index when st.mtimeMs advances even if lastUpdated and size match');
    assert.equal(gemHitB.items[0].updatedAt, fixedIso, 'Displayed session updatedAt must still preserve Gemini lastUpdated');
    assert.equal(gem.searchSessions({ q: 'GeminiSameSizeAlpha11' }).items.length, 0);
  } finally {
    localIndex.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('Finding #2 (P1) & Finding #5 (P2): malformed OpenCode timestamps never crash startup/CLI, and Gemini/OpenCode/Aider surface skip diagnostics even at 0 valid sessions', async () => {
  assert.equal(safeIsoDate(Number.NaN, 9e25, -9e25, 'not-a-date', { bad: true }, 0, 1732800000000), '2024-11-28T13:20:00.000Z');

  const tmp = makeTempDir('aav-f2-f5-extra-');
  const ocDir = path.join(tmp, 'opencode');
  const gemDir = path.join(tmp, 'gemini', 'proj', 'chats');
  const aiderDir = path.join(tmp, 'aider');
  fs.mkdirSync(ocDir, { recursive: true });
  fs.mkdirSync(gemDir, { recursive: true });
  fs.mkdirSync(path.join(aiderDir, 'repo-empty'), { recursive: true });
  fs.mkdirSync(path.join(aiderDir, 'repo-hdr'), { recursive: true });

  // OpenCode: 2 valid sessions with invalid/out-of-range timestamps + 2 malformed/schema-mismatched files
  fs.writeFileSync(
    path.join(ocDir, 'oc-range-ts.json'),
    JSON.stringify({
      id: 'oc-range-1',
      time: { created: -9e25, updated: 9e25 },
      messages: [{ role: 'user', content: 'OpenCodeOutOfRangeTimestampNeedle44' }],
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(ocDir, 'oc-badstr-ts.json'),
    JSON.stringify({
      id: 'oc-badstr-2',
      time: { created: 'not-a-valid-date', updated: { nested: true } },
      messages: [{ role: 'assistant', content: 'OpenCodeInvalidStringTimestampNeedle55' }],
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(ocDir, 'oc-corrupt.json'), '{corrupt json', 'utf8');
  fs.writeFileSync(path.join(ocDir, 'oc-empty.json'), JSON.stringify({ id: 'oc-empty', messages: [] }), 'utf8');

  // Gemini: ONLY malformed / schema-mismatched files (0 valid sessions)
  fs.writeFileSync(path.join(gemDir, 'session-corrupt.json'), '{broken gemini json', 'utf8');
  fs.writeFileSync(path.join(gemDir, 'session-noschema.chat.json'), JSON.stringify({ history: [] }), 'utf8');

  // Aider: ONLY empty / turnless history files (0 valid sessions)
  fs.writeFileSync(path.join(aiderDir, 'repo-empty', '.aider.chat.history.md'), '', 'utf8');
  fs.writeFileSync(path.join(aiderDir, 'repo-hdr', '.aider.chat.history.md'), '# aider chat started at 2026-11-29 10:00:00\n\n', 'utf8');

  let srv = null;
  try {
    const cfg = resolveConfig({
      options: {
        disableAutoDiscovery: true,
        opencodeDir: ocDir,
        geminiDir: path.join(tmp, 'gemini'),
        aiderDirs: [aiderDir],
        claudeDir: path.join(tmp, 'missing-claude-dir'),
        t3Db: path.join(tmp, 'missing-statev2.sqlite'),
      },
    });
    const registry = createSourceRegistry(cfg);
    assert.ok(registry.get('opencode'), 'OpenCode must register cleanly despite malformed timestamps');
    assert.ok(registry.get('gemini'), 'Explicitly configured Gemini dir with skipped files must remain available');
    assert.ok(registry.get('aider'), 'Explicitly configured Aider dir with skipped files must remain available');
    assert.equal(registry.get('claude'), null, 'Missing configured root must stay out of active registry.list()/get()');
    assert.equal(registry.get('t3'), null, 'Missing configured T3 DB must stay out of active registry.list()/get()');
    const allHealth = registry.healthAll();
    const missingClaudeHealth = allHealth.find(s => s.id === 'claude');
    const missingT3Health = allHealth.find(s => s.id === 't3');
    assert.ok(missingClaudeHealth && missingClaudeHealth.ok === false && missingClaudeHealth.available === false && missingClaudeHealth.error);
    assert.ok(missingT3Health && missingT3Health.ok === false && missingT3Health.available === false && missingT3Health.error);

    const ocAdapter = createOpenCodeAdapter({ dir: ocDir, ttlMs: 0 });
    assert.equal(ocAdapter.listSessions().items.length, 2);
    assert.equal(ocAdapter.searchSessions({ q: 'OpenCodeOutOfRangeTimestampNeedle44' }).items.length, 1);
    assert.equal(ocAdapter.health().skippedCount, 2);
    assert.equal(ocAdapter.health().recentErrors.length, 2);

    const gemAdapter = createGeminiAdapter({ dir: path.join(tmp, 'gemini'), ttlMs: 0 });
    assert.equal(gemAdapter.isAvailable(), true);
    assert.equal(gemAdapter.health().count, 0);
    assert.equal(gemAdapter.health().skippedCount, 2);
    assert.equal(gemAdapter.health().recentErrors.length, 2);

    // Candidate statSync failure must also contribute redacted skip diagnostics
    const statFailFp = path.join(gemDir, 'session-stat-fail.json');
    fs.writeFileSync(statFailFp, '{}', 'utf8');
    const origStatSync = fs.statSync;
    try {
      fs.statSync = (p, ...rest) => {
        if (String(p).endsWith('session-stat-fail.json')) {
          throw Object.assign(new Error(`EACCES: permission denied, stat '${p}'`), { code: 'EACCES' });
        }
        return origStatSync(p, ...rest);
      };
      gemAdapter.invalidateCache();
      const statHealth = gemAdapter.health();
      assert.equal(statHealth.skippedCount, 3, 'statSync failure must increment skippedCount');
      assert.ok(statHealth.recentErrors.some(e => e.includes('session-stat-fail.json')), 'statSync failure must appear in recentErrors');
      assert.equal(JSON.stringify(statHealth).includes(tmp), false, 'statSync error must redact host directory paths');
    } finally {
      fs.statSync = origStatSync;
      fs.unlinkSync(statFailFp);
      gemAdapter.invalidateCache();
    }

    const aiderAdapter = createAiderAdapter({ dirs: [aiderDir], ttlMs: 0 });
    assert.equal(aiderAdapter.isAvailable(), true);
    assert.equal(aiderAdapter.health().count, 0);
    assert.equal(aiderAdapter.health().skippedCount, 2);

    // Verify /api/health and CLI search + doctor (including missing explicitly-configured roots)
    const created = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      opencodeDir: ocDir,
      geminiDir: path.join(tmp, 'gemini'),
      aiderDirs: [aiderDir],
      claudeDir: path.join(tmp, 'missing-claude-dir'),
    });
    srv = created.server;
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    for (const id of ['opencode', 'gemini', 'aider']) {
      const groups = await fetch(`http://127.0.0.1:${srv.address().port}/api/sources/${id}/groups`);
      assert.equal(groups.status, 200);
    }
    const healthRes = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/health`)).json();
    assert.equal(JSON.stringify(healthRes).includes(tmp), false, '/api/health recentErrors must not leak host paths');
    for (const id of ['opencode', 'gemini', 'aider']) {
      const sh = healthRes.sources.find(s => s.id === id);
      assert.ok(sh, `${id} must appear in /api/health`);
      assert.equal(sh.skippedCount, 2);
      assert.equal(sh.recentErrors.length, 2);
    }
    const apiMissingClaude = healthRes.sources.find(s => s.id === 'claude');
    assert.ok(apiMissingClaude, 'Explicitly configured missing source must appear in /api/health');
    assert.equal(apiMissingClaude.ok, false);
    assert.equal(apiMissingClaude.available, false);
    assert.ok(apiMissingClaude.error);

    const docMissingOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_BIN, 'doctor', '--claude-dir', path.join(tmp, 'missing-claude-dir'), '--no-local-index', '--no-auto-discover'],
        { encoding: 'utf8' },
      ),
    );
    const docMissingClaude = docMissingOut.sources.find(s => s.id === 'claude');
    assert.ok(docMissingClaude && docMissingClaude.ok === false && docMissingClaude.error);

    const cliOut = JSON.parse(
      execFileSync(
        process.execPath,
        [CLI_BIN, 'search', 'OpenCodeOutOfRangeTimestampNeedle44', '--opencode-dir', ocDir, '--no-local-index', '--no-auto-discover', '--json'],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(cliOut.ok, true);
    assert.equal(cliOut.totalHits, 1);
  } finally {
    if (srv) await new Promise(resolve => srv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('Finding #3 (P2): scan past legacy surrogate truncation and persist independent fresh rows', { skip: process.platform !== 'linux' }, () => {
  const tmp = makeTempDir('aav-f3-unicode-trunc-');
  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });

  // 300,000 rocket emojis = 600,000 UTF-16 code units (> 524,288 cap), but 262,144 codepoints when sliced to 524,288 UTF-16 units
  const mdPath = path.join(mdDir, 'surrogate-cap.md');
  const docBody = '# Emoji Cap\n\n' + '🚀'.repeat(300_000) + '\nTailUnicodeUpgradeNeedle909\n';
  fs.writeFileSync(mdPath, docBody, 'utf8');
  const realMdPath = resolveCanonicalPath(mdPath);
  const st = fs.statSync(realMdPath);
  const slicedDoc = docBody.slice(0, 512 * 1024);

  // Extract the exact real `doc_key` and `item_id` generated by createMarkdownAdapter + LocalSearchIndex
  const refDbPath = path.join(tmp, 'ref-key.sqlite');
  const refIdx = createLocalSearchIndex({ dbPath: refDbPath });
  const refMd = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: refIdx });
  refMd.searchSessions({ q: 'Emoji' });
  refIdx.close();
  const refConn = new DatabaseSync(refDbPath, { readOnly: true });
  const realMeta = refConn.prepare('SELECT doc_key, item_id, file_path, mtime_ms, size_bytes FROM index_meta LIMIT 1').get();
  refConn.close();
  assert.ok(realMeta?.doc_key && realMeta?.item_id);

  function seedPreV3Db(dbFile, withFalseZeroColumn) {
    const raw = new DatabaseSync(dbFile);
    raw.exec(`
      CREATE TABLE index_meta (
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
        fts_rowid INTEGER NOT NULL
        ${withFalseZeroColumn ? ', is_truncated INTEGER NOT NULL DEFAULT 0' : ''}
      );
      CREATE VIRTUAL TABLE index_fts USING fts5(title, user_text, assistant_text, doc_text, tokenize = 'trigram');
    `);
    const ins = raw.prepare('INSERT INTO index_fts(title, user_text, assistant_text, doc_text) VALUES (?, ?, ?, ?)');
    const r = ins.run('Emoji Cap', '', '', slicedDoc);
    if (withFalseZeroColumn) {
      raw.prepare('INSERT INTO index_meta VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)').run(
        realMeta.doc_key, 'markdown', realMeta.item_id, realMeta.file_path, realMeta.mtime_ms, realMeta.mtime_ms,
        realMeta.size_bytes, 'Emoji Cap', 'md', mdDir, new Date(st.mtimeMs).toISOString(), Number(r.lastInsertRowid),
      );
      raw.exec('PRAGMA user_version = 2');
    } else {
      raw.prepare('INSERT INTO index_meta VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        realMeta.doc_key, 'markdown', realMeta.item_id, realMeta.file_path, realMeta.mtime_ms, realMeta.mtime_ms,
        realMeta.size_bytes, 'Emoji Cap', 'md', mdDir, new Date(st.mtimeMs).toISOString(), Number(r.lastInsertRowid),
      );
    }
    raw.close();
  }

  const v030Db = path.join(tmp, 'v030.sqlite');
  const v2Db = path.join(tmp, 'v2.sqlite');
  seedPreV3Db(v030Db, false);
  seedPreV3Db(v2Db, true);

  try {
    for (const dbPath of [v030Db, v2Db]) {
      fs.chmodSync(dbPath, 0o600);
      const bytes = fs.readFileSync(dbPath);
      const before = fs.statSync(dbPath, { bigint: true });
      const names = fs.readdirSync(tmp).sort();
      for (let attempt = 0; attempt < 2; attempt++) {
        const index = createLocalSearchIndex({ dbPath });
        try {
          const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: index });
          const hit = md.searchSessions({ q: 'TailUnicodeUpgradeNeedle909' });
          assert.equal(hit.engine, 'scan');
          assert.equal(hit.items.length, 1);
          assert.equal(index.isAvailable(), false);
        } finally { index.close(); }
        assert.deepEqual(fs.readdirSync(tmp).sort(), names);
        assert.deepEqual(fs.readFileSync(dbPath), bytes);
        const after = fs.statSync(dbPath, { bigint: true });
        for (const key of ['dev', 'ino', 'mode', 'ctimeNs']) assert.equal(after[key], before[key]);
      }
    }
    const reader = createLocalSearchIndex({ dbPath: refDbPath });
    try {
      assert.equal(reader.stats().indexedDocs, 1);
      const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: reader });
      assert.equal(md.searchSessions({ q: 'TailUnicodeUpgradeNeedle909' }).items.length, 1);
    } finally { reader.close(); }
    const chk = new DatabaseSync(refDbPath, { readOnly: true });
    try { assert.equal(chk.prepare('PRAGMA user_version').get().user_version, 3); }
    finally { chk.close(); }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('Finding #4 (P2): runtime searchSource error marks stats().available false, propagates indexFallback, and updates Web UI zero-hit hint + health', { skip: process.platform !== 'linux' }, async () => {
  const tmp = makeTempDir('aav-f4-runtime-fallback-');
  const mdDir = path.join(tmp, 'md');
  const idxPath = path.join(tmp, 'runtime.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'note.md'), '# Runtime Fallback\n\nRuntimeFallbackNeedle314 in markdown.\n', 'utf8');

  let localIndex = null;
  let srv = null;
  try {
    localIndex = createLocalSearchIndex({ dbPath: idxPath });
    const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex });

    // Initial sync + search is healthy via local-fts5
    const first = md.searchSessions({ q: 'RuntimeFallbackNeedle314' });
    assert.equal(first.engine, 'local-fts5');
    assert.equal(localIndex.stats().available, true);

    // Sub-case A: runtime SQLite FTS failure on searchSource (candidatesToExtract === 0)
    const saboteur = new DatabaseSync(idxPath);
    saboteur.exec('DROP TABLE index_fts');
    saboteur.close();

    const fallbackHit = md.searchSessions({ q: 'RuntimeFallbackNeedle314' });
    assert.equal(fallbackHit.engine, 'scan');
    assert.equal(fallbackHit.indexFallback, true);
    assert.ok(fallbackHit.degradedReason);
    assert.equal(fallbackHit.items.length, 1);

    // stats().available must reflect the runtime searchSource failure even though index_meta COUNT(*) works
    const afterStats = localIndex.stats();
    assert.equal(afterStats.available, false);
    assert.equal(afterStats.ok, false);
    assert.ok(afterStats.degradedReason);

    // Sub-case B: runtime SQLite FTS failure inside syncSource statement preparation (candidatesToExtract > 0)
    const syncIdxPath = path.join(tmp, 'runtime-sync.sqlite');
    const syncIdx = createLocalSearchIndex({ dbPath: syncIdxPath });
    try {
      const mdSync = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: syncIdx });
      assert.equal(mdSync.searchSessions({ q: 'RuntimeFallbackNeedle314' }).engine, 'local-fts5');
      assert.equal(syncIdx.stats().available, true);

      const syncSaboteur = new DatabaseSync(syncIdxPath);
      syncSaboteur.exec('DROP TABLE index_fts');
      syncSaboteur.close();

      const extraNote = path.join(mdDir, 'note-after-drop.md');
      fs.writeFileSync(extraNote, '# Sync Prepare Fallback\n\nSyncPrepareFallbackNeedle628 in markdown.\n', 'utf8');
      try {
        mdSync.invalidateCache();
        const syncFallbackHit = mdSync.searchSessions({ q: 'SyncPrepareFallbackNeedle628' });
        assert.equal(syncFallbackHit.engine, 'scan');
        assert.equal(syncFallbackHit.indexFallback, true);
        assert.ok(syncFallbackHit.degradedReason);
        assert.equal(syncFallbackHit.items.length, 1);
        assert.equal(syncIdx.stats().available, false, 'syncSource statement-prepare failure must mark stats().available false');
        assert.equal(syncIdx.stats().ok, false);
      } finally {
        fs.unlinkSync(extraNote);
      }
    } finally {
      syncIdx.close();
    }

    // Cross-source /api/search propagates indexFallback
    const created = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      mdDirs: [mdDir],
      localIndex,
    });
    srv = created.server;
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const apiRes = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/search?q=MissingAfterFallback999`)).json();
    assert.equal(apiRes.indexFallback, true);
    assert.equal(apiRes.results[0].indexFallback, true);

    // Web UI: bootstrap sees healthy index, then runtime zero-hit search falls back -> UI shows degraded hint & refreshes /api/health
    let healthFetches = 0;
    const spa = createSpaTestHarness({
      initialSearch: '?source=markdown',
      fetchHandler: async url => {
        const u = String(url);
        if (u === '/api/health') {
          healthFetches++;
          const degradedNow = healthFetches > 1;
          return {
            status: 200,
            ok: true,
            json: async () => ({
              ok: true,
              version: '0.3.1',
              localIndex: {
                enabled: true,
                available: !degradedNow,
                fts5Supported: true,
                indexedDocs: 1,
                lastSyncAt: '2026-11-29T00:00:00.000Z',
                degradedReason: degradedNow ? 'no such table: index_fts' : null,
                sources: {},
              },
              sources: [{ id: 'markdown', label: 'Markdown Archives', count: 1 }],
              mcp: { configured: false },
            }),
          };
        }
        if (u === '/api/sources') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              ok: true,
              sources: [{ id: 'markdown', label: 'Markdown Archives', capabilities: { fts: true, regex: true, roleFilter: true, groups: true } }],
            }),
          };
        }
        if (u.startsWith('/api/sources/markdown/sessions?')) {
          if (u.includes('q=')) {
            return {
              status: 200,
              ok: true,
              json: async () => ({
                ok: true,
                mode: 'search',
                engine: 'scan',
                indexFallback: true,
                degradedReason: 'no such table: index_fts',
                items: [],
              }),
            };
          }
          return { status: 200, ok: true, json: async () => ({ ok: true, mode: 'list', engine: 'fs', items: [] }) };
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, items: [], roots: [] }) };
      },
    });
    spa.bootApp();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(healthFetches, 1);

    spa.elementsById.get('q').value = 'ZeroHitDuringRuntimeFallback';
    spa.elementsById.get('btnSearch').click();
    await new Promise(r => setTimeout(r, 30));

    assert.match(spa.elementsById.get('list').innerHTML, /direct file scan fallback|直接文件扫描/);
    assert.match(spa.elementsById.get('list').innerHTML, /data-open-status="1"/);
    assert.equal( spa.elementsById.get('healthBadge').classList.contains('warn'), true);
    assert.equal(healthFetches >= 2, true, 'Web UI must refresh /api/health when runtime index fallback is detected');
  } finally {
    if (srv) await new Promise(resolve => srv.close(resolve));
    if (localIndex) localIndex.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('Finding #6 (P2) & Finding #7 (P2): ARCHIVE_VIEWER_ONLY case-insensitive redaction & explicit regex exclusion reporting in CLI and Web UI', async () => {
  const tmp = makeTempDir('aav-f6-f7-cli-ui-');
  const mdDir = path.join(tmp, 'md');
  const dshHotDir = path.join(tmp, 'dsh', 'state', '.dsh', 'sessions');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.mkdirSync(dshHotDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'doc.md'), '# Regex Doc\n\nMixedCaseOnlyToken42 matched.\n', 'utf8');

  try {
    // Finding #6a: Mixed-case ARCHIVE_VIEWER_ONLY="MARKDOWN,Claude" normalizes cleanly without false mismatch on MARKDOWN
    const mixedEnvRun = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'MixedCaseOnlyToken42', '--md-dir', mdDir, '--no-local-index', '--no-auto-discover', '--json'],
      { encoding: 'utf8', env: { ...process.env, ARCHIVE_VIEWER_ONLY: 'MARKDOWN,Claude' } },
    );
    assert.equal(mixedEnvRun.status, 0);
    const mixedPayload = JSON.parse(mixedEnvRun.stdout);
    assert.equal(mixedPayload.ok, true);
    assert.equal(mixedPayload.totalHits, 1);
    assert.equal(mixedPayload.errors.length, 1);
    assert.equal(mixedPayload.errors[0].source, 'claude');

    // Strict source-filter precedence: CLI > ENV > JSON (and JSON onlySources: [] never overrides ARCHIVE_VIEWER_ONLY)
    const cfgEmptyOnly = path.join(tmp, 'cfg-empty-only.json');
    const cfgClaudeOnly = path.join(tmp, 'cfg-claude-only.json');
    fs.writeFileSync(cfgEmptyOnly, JSON.stringify({ onlySources: [] }), 'utf8');
    fs.writeFileSync(cfgClaudeOnly, JSON.stringify({ onlySources: ['claude'] }), 'utf8');
    assert.deepEqual(
      resolveConfig({ cli: { config: cfgEmptyOnly, noAutoDiscover: true }, env: { ARCHIVE_VIEWER_ONLY: 'markdown' } }).onlySources,
      ['markdown'],
      'onlySources: [] in JSON config must not override ARCHIVE_VIEWER_ONLY env var',
    );
    assert.deepEqual(
      resolveConfig({ cli: { config: cfgClaudeOnly, noAutoDiscover: true }, env: { ARCHIVE_VIEWER_ONLY: 'markdown' } }).onlySources,
      ['markdown'],
      'ARCHIVE_VIEWER_ONLY env var must take precedence over JSON onlySources',
    );
    assert.deepEqual(
      resolveConfig({ cli: { config: cfgClaudeOnly, only: 't3', onlyFlag: '--only', noAutoDiscover: true }, env: { ARCHIVE_VIEWER_ONLY: 'markdown' } }).onlySources,
      ['t3'],
      'CLI --only must take precedence over ENV and JSON',
    );
    assert.deepEqual(
      resolveConfig({ cli: { config: cfgClaudeOnly, noAutoDiscover: true }, env: {} }).onlySources,
      ['claude'],
      'JSON onlySources must apply when neither CLI nor ENV is set',
    );

    // Finding #6b: Invalid ARCHIVE_VIEWER_ONLY containing a raw secret never echoes the raw value in text or --json
    const secretEnvVal = 'raw_unprefixed_env_secret_value_88421';
    for (const extraArgs of [[], ['--json']]) {
      const badEnvRun = spawnSync(
        process.execPath,
        [CLI_BIN, 'search', 'needle', '--no-auto-discover', ...extraArgs],
        { encoding: 'utf8', env: { ...process.env, ARCHIVE_VIEWER_ONLY: secretEnvVal } },
      );
      assert.equal(badEnvRun.status, 2);
      assert.equal(badEnvRun.stdout.includes(secretEnvVal), false, 'stdout must never echo raw ARCHIVE_VIEWER_ONLY');
      assert.equal(badEnvRun.stderr.includes(secretEnvVal), false, 'stderr must never echo raw ARCHIVE_VIEWER_ONLY');
    }

    // Finding #7a: DSH-only --regex search exits 1 with explicit unsupported message instead of exit 0 "No matches"
    const dshTextRx = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'MixedCase.*', '--dsh-root', path.join(tmp, 'dsh'), '--regex', '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(dshTextRx.status, 1);
    assert.match(dshTextRx.stderr, /not supported/i);
    assert.doesNotMatch(dshTextRx.stderr, /No matches/);

    // Finding #7b: Mixed DSH + Markdown --regex warns on stderr and records excludedSources: ['dsh'] in --json
    const mixedTextRx = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'NoMatchRegex.*', '--dsh-root', path.join(tmp, 'dsh'), '--md-dir', mdDir, '--no-local-index', '--regex', '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(mixedTextRx.status, 0);
    assert.match(mixedTextRx.stderr, /Skipped --regex on unsupported source\(s\): dsh/);

    // Finding #7c: Web UI cross-source regex search surfaces engine: 'unsupported' in status line and list banner
    const spa = createSpaTestHarness({
      initialSearch: '?source=__all__',
      fetchHandler: async url => {
        const u = String(url);
        if (u === '/api/health') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              ok: true,
              version: '0.3.1',
              sources: [{ id: 'markdown', count: 1 }, { id: 'dsh', count: 2 }],
              mcp: { configured: false },
            }),
          };
        }
        if (u === '/api/sources') {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              ok: true,
              sources: [
                { id: 'markdown', label: 'Markdown Archives', capabilities: { regex: true } },
                { id: 'dsh', label: 'DSH Sessions', capabilities: { regex: false } },
              ],
            }),
          };
        }
        if (u.startsWith('/api/search?')) {
          return {
            status: 200,
            ok: true,
            json: async () => ({
              ok: true,
              query: 'foo.*bar',
              totalHits: 1,
              truncated: false,
              hasErrors: false,
              errors: [],
              results: [
                {
                  source: 'markdown',
                  label: 'Markdown Archives',
                  engine: 'regex',
                  count: 1,
                  items: [{ id: 'm1', title: 'Regex Hit Doc', updatedAt: '2026-11-29T00:00:00Z' }],
                },
                {
                  source: 'dsh',
                  label: 'DSH Sessions',
                  engine: 'unsupported',
                  count: 0,
                  items: [],
                },
              ],
            }),
          };
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, items: [], roots: [] }) };
      },
    });
    spa.bootApp();
    await new Promise(r => setTimeout(r, 30));
    spa.elementsById.get('q').value = 'foo.*bar';
    spa.elementsById.get('regex').checked = true;
    spa.elementsById.get('btnSearch').click();
    await new Promise(r => setTimeout(r, 30));

    assert.match(spa.elementsById.get('statusLine').textContent, /DSH Sessions/);
    assert.match(spa.elementsById.get('list').innerHTML, /DSH Sessions/);
    assert.match(spa.elementsById.get('list').innerHTML, /Regex Hit Doc/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Finding #8 (P2): Windows drive-root (C:\\) & UNC containment and trailing-separator walkSourceFiles symlink traversal', () => {
  assert.equal(isPathWithinRoot('C:\\Sessions\\link\\chat.json', 'C:\\', { platform: 'win32', sep: '\\' }), true);
  assert.equal(isPathWithinRoot('c:\\sessions\\link\\chat.json', 'C:\\', { platform: 'win32', sep: '\\' }), true);
  assert.equal(isPathWithinRoot('c:\\Work\\Secret\\chat.json', 'C:\\Work\\Secret', { platform: 'win32', sep: '\\' }), true);
  assert.equal(
    isPathWithinRoot('C:\\Work\\secret\\chat.json', 'C:\\Work\\Secret', { platform: 'win32', sep: '\\' }),
    false,
    'Case-sensitive NTFS sibling directories differing in casing must not be conflated',
  );
  assert.equal(isPathWithinRoot('D:\\Other\\chat.json', 'C:\\', { platform: 'win32', sep: '\\' }), false);
  assert.equal(isPathWithinRoot('\\\\server\\share\\dir\\a.json', '\\\\server\\share\\', { platform: 'win32', sep: '\\' }), true);
  assert.equal(isPathWithinRoot('\\\\server\\share2\\dir\\a.json', '\\\\server\\share', { platform: 'win32', sep: '\\' }), false);
  assert.equal(isPathWithinRoot('\\\\server\\share\\secret\\a.json', '\\\\server\\share\\Secret', { platform: 'win32', sep: '\\' }), false);
  assert.equal(isPathWithinRoot('/srv/archive/sub/a.md', '/srv/archive/', { platform: 'linux', sep: '/' }), true);
  assert.equal(isPathWithinRoot('/srv/archive-other/a.md', '/srv/archive/', { platform: 'linux', sep: '/' }), false);

  const tmp = makeTempDir('aav-f8-rootsep-');
  const outside = makeTempDir('aav-f8-outside-');
  try {
    const realRoot = resolveCanonicalPath(tmp);
    const targetSub = path.join(realRoot, 'real-sub');
    fs.mkdirSync(targetSub, { recursive: true });
    fs.writeFileSync(path.join(targetSub, 'linked-note.md'), '# In-Scope Linked\n', 'utf8');
    fs.writeFileSync(path.join(outside, 'escaped.md'), '# Outside\n', 'utf8');

    const inScopeLink = path.join(realRoot, 'linked-sub');
    const outOfScopeLink = path.join(realRoot, 'outside-sub');
    fs.symlinkSync(targetSub, inScopeLink, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(outside, outOfScopeLink, process.platform === 'win32' ? 'junction' : 'dir');

    // Passing `realRoot + path.sep` reproduces drive-root trailing separator (`C:\` / `/`) behavior;
    // a missing rootDir must also be skipped cleanly without throwing ENOENT.
    const walked = walkSourceFiles([path.join(realRoot, 'missing-root-dir'), realRoot + path.sep], {
      matcher: name => name.endsWith('.md'),
    });
    const rels = walked.files.map(f => path.relative(realRoot, f.fullPath).replace(/\\/g, '/')).sort();
    assert.deepEqual(rels, ['linked-sub/linked-note.md', 'real-sub/linked-note.md']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
