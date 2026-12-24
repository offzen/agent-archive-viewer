import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../lib/config.mjs';
import { renderSessionMarkdown } from '../lib/core/export.mjs';
import { readFileSafe, buildAllowedRoots } from '../lib/core/fs-browser.mjs';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { formatUrlHost, normalizeListenHost } from '../lib/core/security.mjs';
import { McpStdioBridge } from '../lib/mcp/bridge.mjs';
import { parseMcpToolResult } from '../lib/mcp/compare.mjs';
import { probeMcpConnection } from '../lib/mcp/onboarding.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { createDshAdapter } from '../lib/sources/dsh-adapter.mjs';
import { createMarkdownAdapter, splitTranscriptMessages } from '../lib/sources/markdown-adapter.mjs';
import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';

async function listenHost(server, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    const onError = err => reject(err);
    server.once('error', onError);
    server.listen(0, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  return server.address().port;
}

async function canBindIpv6Loopback() {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => {
      probe.close(() => resolve(true));
    });
  });
}

/**
 * Minimal synchronous DOM harness sufficient to execute `i18n.js` + `file-viewer.js` + `app.js`
 * in Node's `vm` without external npm dependencies (jsdom/happy-dom).
 */
function createSpaHarness({ initialSearch = '', fetchHandler, initialStorage = {} } = {}) {
  const storage = new Map(Object.entries(initialStorage));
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
      },
      setAttribute(k, v) { el[k] = String(v); },
      getAttribute(k) { return el[k] ?? null; },
      appendChild() {},
      remove() { if (id) elementsById.delete(id); },
      focus() {},
      select() {},
      scrollIntoView() {},
      normalize() {},
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      click() {
        if (typeof el.onclick === 'function') el.onclick({ preventDefault() {}, stopPropagation() {}, target: el });
        for (const fn of listeners.get('click') || []) {
          fn({ preventDefault() {}, stopPropagation() {}, target: el });
        }
      },
      querySelector(sel) {
        if (sel.startsWith('option[value=')) return { disabled: false };
        return null;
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
    navigator: { language: 'zh-CN', clipboard: { writeText() {} } },
    addEventListener() {},
  };

  const doc = {
    documentElement: createElement('html'),
    head: createElement('head'),
    body: createElement('body'),
    getElementById(id) {
      return elementsById.get(id) || createElement('div', id);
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
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === '#list .item') return elementsById.get('list').querySelectorAll('.item');
      return [];
    },
    addEventListener() {},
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
    fetch: fetchHandler,
    setTimeout,
    clearTimeout,
    console,
  };
  ctx.globalThis = ctx;
  win.document = doc;
  win.localStorage = localStorage;
  win.fetch = fetchHandler;
  win.URLSearchParams = URLSearchParams;

  for (const rel of ['../public/i18n.js', '../public/file-viewer.js']) {
    vm.runInNewContext(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'), ctx, { filename: rel });
  }

  return {
    ctx,
    win,
    doc,
    elementsById,
    storage,
    bootApp() {
      const appSrc = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
      vm.runInNewContext(appSrc, ctx, { filename: 'app.js' });
    },
  };
}

test('Audit P2-01: .diff and .patch preview renders cleanly with diff row classes and zero ReferenceError', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2-01-'));
  try {
    const sampleDiff = [
      'diff --git a/lib/a.js b/lib/a.js',
      'index 1111111..2222222 100644',
      '--- a/lib/a.js',
      '+++ b/lib/a.js',
      '@@ -1,3 +1,3 @@',
      ' const keep = true;',
      '-const oldVal = 1;',
      '+const newVal = 2;',
    ].join('\n');
    const diffPath = path.join(tmp, 'sample.diff');
    const patchPath = path.join(tmp, 'sample.patch');
    fs.writeFileSync(diffPath, sampleDiff);
    fs.writeFileSync(patchPath, sampleDiff);

    const roots = buildAllowedRoots([tmp]);
    const d1 = readFileSafe(diffPath, roots);
    const d2 = readFileSafe(patchPath, roots);
    assert.equal(d1.lang, 'diff');
    assert.equal(d2.lang, 'diff');

    const harness = createSpaHarness({ fetchHandler: async () => ({ ok: true, json: async () => ({ ok: true }) }) });
    // Also verify with mock highlight.js enabled
    harness.ctx.hljs = {
      getLanguage: l => l === 'diff',
      highlight: text => ({ value: text.split('\n').map(l => `<span class="hljs-line">${l}</span>`).join('\n') }),
    };
    const VK = harness.win.ViewerKit;

    for (const fileObj of [d1, d2]) {
      const tableHtml = VK.renderCodeTableHtml(fileObj.content, fileObj.lang, 8);
      assert.match(tableHtml, /tr id="vk-L1"[^>]*class="vk-diff-meta"/);
      assert.match(tableHtml, /tr id="vk-L3"[^>]*class="vk-diff-meta"/);
      assert.match(tableHtml, /tr id="vk-L4"[^>]*class="vk-diff-meta"/);
      assert.match(tableHtml, /tr id="vk-L5"[^>]*class="vk-diff-hunk"/);
      assert.match(tableHtml, /tr id="vk-L7"[^>]*class="vk-diff-del"/);
      assert.match(tableHtml, /tr id="vk-L8"[^>]*class="vk-hl vk-diff-add"/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Audit P2-02: Date filtering executes BEFORE adapter limit truncation across cross-source & single-source queries', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2-02-'));
  let srvToClose = null;
  t.after(() => {
    if (srvToClose) srvToClose.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });

  // Create 80 recent Markdown files (outside target 2025-05 range) > old cross-source 60-item prefetch window
  for (let i = 0; i < 80; i++) {
    const mm = String((i % 28) + 1).padStart(2, '0');
    fs.writeFileSync(
      path.join(mdDir, `recent-${i}.md`),
      `---\ntitle: "Recent Doc ${i}"\nupdated_at: "2026-11-${mm}T12:00:00Z"\n---\n\nSharedCorpusToken recent payload ${i}.\n`,
    );
  }
  // Historical target inside [2025-05-01, 2025-05-10]
  fs.writeFileSync(
    path.join(mdDir, 'target-historical.md'),
    '---\ntitle: "Historical May Target"\nupdated_at: "2025-05-05T08:30:00Z"\n---\n\nSharedCorpusToken historical needle.\n',
  );

  // Also populate T3 SQLite with 75 recent threads + 1 historical thread in 2025-05-06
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
  const insThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)');
  const insMsg = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)');
  const insFts = db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (?, ?)');

  let rowid = 1;
  for (let i = 0; i < 75; i++) {
    const tid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const ts = '2026-11-27T10:00:00Z';
    insThread.run(tid, 'p1', `Recent Thread ${i}`, 'codex', ts, ts, '{}');
    const txt = `SharedCorpusToken recent thread body ${i}`;
    insMsg.run(`m-${i}`, tid, 'assistant', ts, ts, JSON.stringify({ text: txt }));
    insFts.run(rowid++, txt);
  }
  const histTid = '99999999-0000-4000-8000-000000000506';
  const histTs = '2025-05-06T09:15:00Z';
  insThread.run(histTid, 'p1', 'Historical T3 Thread', 'codex', histTs, histTs, '{}');
  const histTxt = 'SharedCorpusToken historical T3 answer';
  insMsg.run('m-hist', histTid, 'assistant', histTs, histTs, JSON.stringify({ text: histTxt }));
  insFts.run(rowid++, histTxt);
  db.close();

  const indexDbPath = path.join(tmp, 'idx.sqlite');
  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    indexDbPath,
    t3Db: t3DbPath,
    mdDirs: [mdDir],
  });
  const port = await listenHost(server);
  srvToClose = server;
  const base = `http://127.0.0.1:${port}`;

  // 1. Cross-source browse without keyword (`limit=15`, where old code prefetched 60 and missed item #81 / #76)
  const crossList = await (await fetch(`${base}/api/search?limit=15&since=2025-05-01&until=2025-05-10`)).json();
  assert.equal(crossList.ok, true);
  assert.equal(crossList.totalHits, 2);
  const mdBucket1 = crossList.results.find(r => r.source === 'markdown');
  const t3Bucket1 = crossList.results.find(r => r.source === 't3');
  assert.equal(mdBucket1.items[0].title, 'Historical May Target');
  assert.equal(t3Bucket1.items[0].id, histTid);

  // 2. Cross-source keyword search (`limit=5`, matching all 81 md + 76 t3 docs via local-fts5 & t3 fts5)
  const crossSearch = await (await fetch(`${base}/api/search?q=SharedCorpusToken&limit=5&since=2025-05-01&until=2025-05-10`)).json();
  assert.equal(crossSearch.totalHits, 2);
  assert.equal(crossSearch.results.find(r => r.source === 'markdown').engine, process.platform === 'linux' ? 'local-fts5' : 'scan');
  assert.equal(crossSearch.results.find(r => r.source === 't3').engine, 'fts5');

  // 3. Single-source list & search with tight `limit=3`
  const singleT3 = await (await fetch(`${base}/api/sources/t3/sessions?limit=3&since=2025-05-01&until=2025-05-10`)).json();
  assert.equal(singleT3.items.length, 1);
  assert.equal(singleT3.items[0].id, histTid);

  const singleMd = await (await fetch(`${base}/api/sources/markdown/sessions?q=SharedCorpusToken&limit=3&since=2025-05-01&until=2025-05-10`)).json();
  assert.equal(singleMd.items.length, 1);
  assert.equal(singleMd.items[0].title, 'Historical May Target');

  // 4. Incomplete scan (`truncated: true`) reporting when directory file cap is hit
  const cappedMd = createMarkdownAdapter({ dirs: [mdDir], maxFiles: 10 });
  const cappedRes = cappedMd.listSessions({ since: '2025-05-01', until: '2025-05-10' });
  assert.equal(cappedRes.truncated, true);
});

test('Audit P2-03: Single-source & cross-source query errors are surfaced distinctly from zero-result states', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2-03-'));
  let srvToClose = null;
  t.after(() => {
    if (srvToClose) srvToClose.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // Server-level check: invalid regex returns 400 ok:false on single-source
  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'a.md'), '# Healthy Doc\n\nValid searchable content.\n');

  const srv = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    mdDirs: [mdDir],
  });
  // Inject a broken source adapter alongside healthy `markdown` to test partial cross-source failure
  const origList = srv.registry.list.bind(srv.registry);
  srv.registry.list = () => [
    ...origList(),
    {
      id: 'broken-db',
      label: 'Broken SQLite Source',
      capabilities: {},
      listSessions() { throw new Error('SQLITE_CORRUPT: simulated disk failure'); },
      searchSessions() { throw new Error('SQLITE_CORRUPT: simulated disk failure'); },
    },
  ];
  const port = await listenHost(srv.server);
  srvToClose = srv.server;
  const base = `http://127.0.0.1:${port}`;

  const badRx = await fetch(`${base}/api/sources/markdown/sessions?q=%5Bbroken&regex=1`);
  assert.equal(badRx.status, 400);
  const badRxJson = await badRx.json();
  assert.equal(badRxJson.ok, false);

  const partialApi = await (await fetch(`${base}/api/search?q=searchable`)).json();
  assert.equal(partialApi.ok, true);
  assert.equal(partialApi.hasErrors, true);
  assert.equal(partialApi.errors.length, 1);
  assert.match(partialApi.errors[0].error, /SQLITE_CORRUPT/);
  assert.equal(partialApi.totalHits, 1);

  // GUI verification across 4 cases: single-source error, cross-source partial error, cross-source total error, genuine 0 hits
  // Case A: Single-source failure -> renders .aav-err-banner, NOT "暂无会话" / "无匹配结果"
  let mode = 'single-fail';
  const h = createSpaHarness({
    initialSearch: '?source=t3',
    fetchHandler: async url => {
      const u = String(url);
      if (u === '/api/fs/roots') return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
      if (u === '/api/health') return { status: 200, ok: true, json: async () => ({ ok: true, version: '0.3.0', sources: [{ id: 't3', count: 1 }, { id: 'markdown', count: 1 }], mcp: { configured: false } }) };
      if (u === '/api/sources') return { status: 200, ok: true, json: async () => ({ ok: true, sources: [{ id: 't3', label: 'T3 Code', capabilities: {} }, { id: 'markdown', label: 'Markdown', capabilities: {} }] }) };
      if (u.startsWith('/api/sources/t3/sessions')) {
        if (mode === 'single-fail') {
          return { status: 500, ok: false, json: async () => ({ ok: false, error: 'Database locked or corrupt' }) };
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, mode: 'search', engine: 'fts5', items: [] }) };
      }
      if (u.startsWith('/api/search')) {
        if (mode === 'cross-partial') {
          return {
            status: 200, ok: true,
            json: async () => ({
              ok: true, totalHits: 1, hasErrors: true,
              results: [
                { source: 't3', label: 'T3 Code', engine: 'error', count: 0, items: [], error: 'T3 SQLite I/O fault' },
                { source: 'markdown', label: 'Markdown', engine: 'local-fts5', count: 1, items: [{ id: 'm1', title: 'Surviving Doc', updatedAt: '2026-11-27T00:00:00Z' }] },
              ],
            }),
          };
        }
        if (mode === 'cross-total-fail') {
          return {
            status: 200, ok: true,
            json: async () => ({
              ok: true, totalHits: 0, hasErrors: true,
              results: [
                { source: 't3', label: 'T3 Code', engine: 'error', count: 0, items: [], error: 'T3 failed' },
                { source: 'markdown', label: 'Markdown', engine: 'error', count: 0, items: [], error: 'MD failed' },
              ],
            }),
          };
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, totalHits: 0, hasErrors: false, results: [] }) };
      }
      return { status: 200, ok: true, json: async () => ({ ok: true, items: [] }) };
    },
  });
  h.bootApp();
  await new Promise(r => setTimeout(r, 40));
  const listEl = h.elementsById.get('list');
  assert.match(listEl.innerHTML, /aav-err-banner/);
  assert.match(listEl.innerHTML, /Database locked or corrupt/);
  assert.doesNotMatch(listEl.innerHTML, /暂无会话|无匹配结果|No sessions|No matching/);

  // Case B: Genuine zero hits on single source
  mode = 'single-zero';
  h.elementsById.get('q').value = 'nonexistent';
  h.elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 40));
  assert.doesNotMatch(listEl.innerHTML, /aav-err-banner/);
  assert.match(listEl.innerHTML, /无匹配结果|No matching results/);

  // Case C: Cross-source partial failure (shows error banner AND surviving results)
  mode = 'cross-partial';
  const allPill = { dataset: { src: '__all__' } };
  void allPill;
  h.win.history.replaceState(null, '', '/?source=__all__');
  const hPartial = createSpaHarness({
    initialSearch: '?source=__all__',
    fetchHandler: h.win.fetch,
  });
  hPartial.bootApp();
  await new Promise(r => setTimeout(r, 40));
  const partialHtml = hPartial.elementsById.get('list').innerHTML;
  assert.match(partialHtml, /aav-err-banner/);
  assert.match(partialHtml, /T3 SQLite I\/O fault/);
  assert.match(partialHtml, /Surviving Doc/);

  // Case D: Cross-source total failure (shows error banner ONLY, never claims "暂无会话")
  mode = 'cross-total-fail';
  const hTotalFail = createSpaHarness({
    initialSearch: '?source=__all__',
    fetchHandler: h.win.fetch,
  });
  hTotalFail.bootApp();
  await new Promise(r => setTimeout(r, 40));
  const totalFailHtml = hTotalFail.elementsById.get('list').innerHTML;
  assert.match(totalFailHtml, /aav-err-banner/);
  assert.doesNotMatch(totalFailHtml, /暂无会话|无匹配结果|No sessions|No matching/);
});

test('Audit P2-04: IPv6 --host ::1 and [::1] normalize cleanly and serve /, /healthz, and API routes', async t => {
  assert.equal(normalizeListenHost('[::1]'), '::1');
  assert.equal(normalizeListenHost('::1'), '::1');
  assert.equal(formatUrlHost('::1'), '[::1]');
  assert.equal(formatUrlHost('[::1]'), '[::1]');
  assert.equal(formatUrlHost('127.0.0.1'), '127.0.0.1');
  assert.equal(resolveConfig({ cli: { host: '[::1]', noAutoDiscover: true }, env: {} }).host, '::1');

  if (!(await canBindIpv6Loopback())) return;

  const { server, host } = createArchiveViewerServer({
    host: '::1',
    port: 0,
    disableAutoDiscovery: true,
  });
  assert.equal(host, '::1');
  const port = await listenHost(server, host);
  t.after(() => server.close());

  const base = `http://[::1]:${port}`;
  const hz = await fetch(`${base}/healthz`);
  assert.equal(hz.status, 200);
  assert.equal((await hz.json()).ok, true);

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<!doctype html>/i);

  const apiHealth = await fetch(`${base}/api/health`);
  assert.equal(apiHealth.status, 200);
  assert.equal((await apiHealth.json()).ok, true);

  const reload = await fetch(`${base}/api/admin/reload`, {
    method: 'POST',
    headers: { Origin: base, 'X-Archive-Viewer-CSRF': '1' },
  });
  assert.equal(reload.status, 200);
});

test('Audit P2-05: Markdown adapter ignores fenced role headings, preserves preambles, and round-trips exports', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2-05-'));
  let idxToClose = null;
  t.after(() => {
    if (idxToClose) idxToClose.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const mdDir = path.join(tmp, 'notes');
  fs.mkdirSync(mdDir, { recursive: true });

  // 1. Plain technical guide containing `## user` and `## assistant` inside fenced code block
  const guideBody = [
    '# Archive Format Guide',
    '',
    'Introductory paragraph that must never be dropped.',
    '',
    '```markdown',
    '## user',
    'Example question inside code fence',
    '',
    '## assistant',
    'Example answer inside code fence',
    '```',
    '',
    'Closing remarks.',
  ].join('\n');
  fs.writeFileSync(path.join(mdDir, 'guide.md'), guideBody);

  const guideMsgs = splitTranscriptMessages(guideBody);
  assert.equal(guideMsgs.length, 1);
  assert.equal(guideMsgs[0].role, 'document');
  assert.match(guideMsgs[0].text, /Introductory paragraph/);
  assert.match(guideMsgs[0].text, /Closing remarks/);

  // 2. Real conversation with custom preamble + nested 4-backtick code block containing role headings
  const chatWithPreamble = [
    '---',
    'title: "Incident Chat With Preamble"',
    '---',
    '',
    '# Context Preamble',
    '',
    'Important background note before the first turn.',
    '',
    '## user (2026-11-27 09:00 UTC)',
    '',
    'How should our parser treat nested transcript examples?',
    '',
    '## assistant (2026-11-27 09:02 UTC)',
    '',
    'Here is a fenced sample:',
    '',
    '````markdown',
    '## user',
    'Inner sample user',
    '## assistant',
    'Inner sample assistant',
    '````',
    '',
    'All done.',
  ].join('\n');
  fs.writeFileSync(path.join(mdDir, 'chat-preamble.md'), chatWithPreamble);

  const localIndex = createLocalSearchIndex({ dbPath: path.join(tmp, 'idx.sqlite') });
  idxToClose = localIndex;
  const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex });

  // Plain guide must NOT match role='user' or role='assistant', only role=''
  assert.equal(md.searchSessions({ q: 'Introductory', role: 'user' }).items.length, 0);
  assert.equal(md.searchSessions({ q: 'Introductory' }).items.length, 1);

  const chatHit = md.searchSessions({ q: 'Important background' });
  assert.equal(chatHit.items.length, 1);
  const chatDetail = md.getSessionDetail(chatHit.items[0].id);
  assert.deepEqual(chatDetail.messages.map(m => m.role), ['document', 'user', 'assistant']);
  assert.match(chatDetail.messages[0].text, /Important background note/);
  assert.match(chatDetail.messages[2].text, /Inner sample user/);
  assert.match(chatDetail.messages[2].text, /All done\./);

  // 3. Export -> re-import roundtrip of a standard user/assistant session with fenced headings
  const origSession = {
    id: 'sess-rt-01',
    source: 't3',
    group: 'demo',
    title: 'Roundtrip Session',
    workspace: '/tmp/demo',
    createdAt: '2026-11-27T10:00:00Z',
    updatedAt: '2026-11-27T10:05:00Z',
    messages: [
      { id: '1', role: 'user', createdAt: '2026-11-27T10:00:00Z', text: 'Show transcript format' },
      {
        id: '2',
        role: 'assistant',
        createdAt: '2026-11-27T10:01:00Z',
        text: 'Example:\n```md\n## user\nhi\n## assistant\nhello\n```',
      },
    ],
  };
  const exportedMd = renderSessionMarkdown(origSession);
  const rtDir = path.join(tmp, 'roundtrip');
  fs.mkdirSync(rtDir, { recursive: true });
  fs.writeFileSync(path.join(rtDir, 'exported.md'), exportedMd);

  const rtAdapter = createMarkdownAdapter({ dirs: [rtDir], ttlMs: 0 });
  const rtItems = rtAdapter.listSessions().items;
  assert.equal(rtItems.length, 1);
  const rtDetail = rtAdapter.getSessionDetail(rtItems[0].id);
  assert.deepEqual(rtDetail.messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(rtDetail.messages[0].text, 'Show transcript format');
  assert.match(rtDetail.messages[1].text, /## user\nhi\n## assistant/);
});

test('Audit P2-06: MCP tool-level isError responses never generate fake hits and trigger /api/mcp/doc local fallback', async t => {
  const parsedErr = parseMcpToolResult({
    isError: true,
    content: [{ type: 'text', text: 'Repository mirror offline: connection refused' }],
  });
  assert.equal(parsedErr.isError, true);
  assert.equal(parsedErr.hits.length, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2-06-'));
  let srv06 = null;
  t.after(() => {
    if (srv06) srv06.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // Create local DSH session for `/api/mcp/doc` fallback verification
  const dshSid = '33333333-4444-4555-8666-777777777777';
  const dshDir = path.join(tmp, 'dsh/state/.dsh/sessions/--demo--', `session-${dshSid}`);
  fs.mkdirSync(dshDir, { recursive: true });
  const z1 = execFileSync('zstd', ['-q', '-c'], { input: JSON.stringify({ version: 4, id: `session-${dshSid}`, cwd: '/tmp' }) + '\n' });
  const z2 = execFileSync('zstd', ['-q', '-c'], { input: JSON.stringify({ type: 'agent_message', data: { role: 'assistant', text: 'Local DSH fallback session body verified.' } }) + '\n' });
  fs.writeFileSync(path.join(dshDir, 'session.v4.jsonl.zstd'), Buffer.concat([z1, z2]));

  const errMcpScript = path.join(tmp, 'err-mcp.mjs');
  fs.writeFileSync(
    errMcpScript,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { protocolVersion: '2024-11-05', serverInfo: { name: 'err-mcp', version: '2.1.0' }, capabilities: { tools: {} } }
    }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [
        { name: 'search_docs', inputSchema: { properties: { query: { type: 'string' }, mode: { type: 'string' } } } },
        { name: 'read_file', inputSchema: { properties: { repo: { type: 'string' }, path: { type: 'string' } } } }
      ] }
    }) + '\\n');
  } else if (req.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { isError: true, content: [{ type: 'text', text: 'Tool backend failed: FTS DB missing' }] }
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    dshRoot: path.join(tmp, 'dsh'),
    mcp: { command: process.execPath, args: [errMcpScript], profile: 'auto' },
  });
  const port = await listenHost(server);
  srv06 = server;
  const base = `http://127.0.0.1:${port}`;

  const sRes = await fetch(`${base}/api/mcp/search?q=test&mode=docs`);
  assert.equal(sRes.status, 502);
  const sJson = await sRes.json();
  assert.equal(sJson.ok, false);
  assert.match(sJson.error, /FTS DB missing/);

  const cmpRes = await fetch(`${base}/api/mcp/compare?q=test`);
  assert.equal(cmpRes.status, 502);
  assert.equal((await cmpRes.json()).ok, false);

  const callRes = await fetch(`${base}/api/mcp/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: JSON.stringify({ name: 'search_docs', arguments: { query: 'test' } }),
  });
  assert.equal(callRes.status, 502);
  const callJson = await callRes.json();
  assert.equal(callJson.ok, false);
  assert.equal(callJson.isError, true);
  assert.equal(callJson.hits.length, 0);

  // `/api/mcp/doc` with `sid` falls back to local DSH session instead of rendering error text
  const docFallback = await (await fetch(`${base}/api/mcp/doc?repo=org/kb&path=missing.md&sid=${dshSid}`)).json();
  assert.equal(docFallback.ok, true);
  assert.match(docFallback.markdown, /Local DSH fallback session body verified/);

  // `/api/mcp/doc` without local fallback returns 502 error instead of 200 fake markdown
  const docNoFallback = await fetch(`${base}/api/mcp/doc?repo=org/kb&path=missing.md`);
  assert.equal(docNoFallback.status, 502);
  assert.equal((await docNoFallback.json()).ok, false);
});

test('Audit P2-07: Stdio MCP initialize JSON-RPC error rejects handshake across bridge, probe, link, and /api/health', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2-07-'));
  let bridgeToClose = null;
  let srv07 = null;
  t.after(() => {
    if (bridgeToClose) bridgeToClose.close();
    if (srv07) srv07.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const rejectMcpDir = path.join(tmp, 'reject-mcp');
  fs.mkdirSync(path.join(rejectMcpDir, 'bin'), { recursive: true });
  const rejectBin = path.join(rejectMcpDir, 'bin', 'mcp-server');
  fs.writeFileSync(
    rejectBin,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32600, message: 'Handshake refused: missing GITEA_MIRROR_ROOT' }
    }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  // 1. Direct McpStdioBridge check
  const bridge = new McpStdioBridge({ command: process.execPath, args: [rejectBin] });
  bridgeToClose = bridge;
  await assert.rejects(() => bridge.ensureConnected(), /MCP initialize rejected: Handshake refused/);
  assert.equal(bridge.ready, false);
  assert.match(bridge.lastError || '', /Handshake refused/);

  // 2. `probeMcpConnection` check
  const probe = await probeMcpConnection({ command: process.execPath, args: [rejectBin] });
  assert.equal(probe.ok, false);
  assert.match(probe.error, /Handshake refused/);

  // 3. CLI `mcp link` must fail with exit code 1 and NOT create target config
  const cliBin = path.resolve(fileURLToPath(new URL('../bin/archive-viewer.mjs', import.meta.url)));
  const outCfg = path.join(tmp, 'should-not-exist.json');
  const linkRun = spawnSync(process.execPath, [cliBin, 'mcp', 'link', rejectMcpDir, '--config', outCfg], {
    encoding: 'utf8',
  });
  assert.notEqual(linkRun.status, 0);
  assert.equal(fs.existsSync(outCfg), false);

  // 4. `/api/health` reports `mcp.ready: false` and preserves `lastError`
  const srv = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    mcp: { command: process.execPath, args: [rejectBin] },
  });
  const port = await listenHost(srv.server);
  srv07 = srv.server;
  let health = null;
  for (let i = 0; i < 60; i++) {
    health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    if (health.mcp?.lastError) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(health.mcp.configured, true);
  assert.equal(health.mcp.ready, false);
  assert.match(health.mcp.lastError || '', /Handshake refused/);
});

test('Audit P2-08: Sessions opened from __all__ or __starred__ persist sessionSource in URL and restore on reload', async () => {
  const t3Detail = {
    ok: true,
    id: 'tid-all-01',
    source: 't3',
    group: 'Demo',
    title: 'Restored From All Sources',
    workspace: '',
    createdAt: '2026-11-27T01:00:00Z',
    updatedAt: '2026-11-27T02:00:00Z',
    messages: [{ id: 'm1', role: 'user', createdAt: '2026-11-27T01:00:00Z', text: 'Hello from T3' }],
  };
  const dshDetail = {
    ok: true,
    id: 'sid-star-02',
    source: 'dsh',
    group: 'hot',
    title: 'Restored From Starred View',
    workspace: '',
    createdAt: '2026-11-27T03:00:00Z',
    updatedAt: '2026-11-27T04:00:00Z',
    messages: [{ id: 'm2', role: 'assistant', createdAt: '2026-11-27T03:01:00Z', text: 'Hello from DSH' }],
  };

  const mockFetch = async url => {
    const u = String(url);
    if (u === '/api/fs/roots') return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
    if (u === '/api/health') {
      return {
        status: 200, ok: true,
        json: async () => ({
          ok: true, version: '0.3.0',
          sources: [{ id: 't3', count: 1 }, { id: 'dsh', count: 1 }],
          mcp: { configured: false },
        }),
      };
    }
    if (u === '/api/sources') {
      return {
        status: 200, ok: true,
        json: async () => ({
          ok: true,
          sources: [
            { id: 't3', label: 'T3 Code', capabilities: {} },
            { id: 'dsh', label: 'DSH Sessions', capabilities: {} },
          ],
        }),
      };
    }
    if (u.startsWith('/api/search')) {
      return {
        status: 200, ok: true,
        json: async () => ({
          ok: true,
          totalHits: 2,
          results: [
            { source: 't3', label: 'T3 Code', engine: 'sqlite', count: 1, items: [{ id: 'tid-all-01', title: t3Detail.title, updatedAt: t3Detail.updatedAt }] },
            { source: 'dsh', label: 'DSH Sessions', engine: 'catalog', count: 1, items: [{ id: 'sid-star-02', title: dshDetail.title, updatedAt: dshDetail.updatedAt }] },
          ],
        }),
      };
    }
    if (u === '/api/sources/t3/sessions/tid-all-01') return { status: 200, ok: true, json: async () => t3Detail };
    if (u === '/api/sources/dsh/sessions/sid-star-02') return { status: 200, ok: true, json: async () => dshDetail };
    return { status: 200, ok: true, json: async () => ({ ok: true, items: [] }) };
  };

  // 1. Open session from `__all__` -> URL records `source=__all__&session=tid-all-01&sessionSource=t3`
  const h1 = createSpaHarness({ initialSearch: '?source=__all__', fetchHandler: mockFetch });
  h1.bootApp();
  await new Promise(r => setTimeout(r, 40));
  const cards = h1.elementsById.get('list').querySelectorAll('.item');
  assert.equal(cards.length, 2);
  cards[0].click();
  await new Promise(r => setTimeout(r, 40));

  const qs1 = new URLSearchParams(h1.win.location.search);
  assert.equal(qs1.get('source'), '__all__');
  assert.equal(qs1.get('session'), 'tid-all-01');
  assert.equal(qs1.get('sessionSource'), 't3');
  assert.equal(h1.elementsById.get('vTitle').textContent, 'Restored From All Sources');

  // 2. Simulate full browser refresh on that exact `__all__` deep link
  const h2 = createSpaHarness({ initialSearch: h1.win.location.search, fetchHandler: mockFetch });
  h2.bootApp();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(h2.elementsById.get('vTitle').textContent, 'Restored From All Sources');

  // 3. Open session from `__starred__` -> URL records `source=__starred__&session=sid-star-02&sessionSource=dsh`
  const starredBookmarks = JSON.stringify([
    { source: 'dsh', id: 'sid-star-02', title: dshDetail.title, group: 'hot', updatedAt: dshDetail.updatedAt },
  ]);
  const h3 = createSpaHarness({
    initialSearch: '?source=__starred__',
    fetchHandler: mockFetch,
    initialStorage: { aav_bookmarks_v1: starredBookmarks },
  });
  h3.bootApp();
  await new Promise(r => setTimeout(r, 40));
  const starCards = h3.elementsById.get('list').querySelectorAll('.item');
  assert.equal(starCards.length, 1);
  starCards[0].click();
  await new Promise(r => setTimeout(r, 40));

  const qs3 = new URLSearchParams(h3.win.location.search);
  assert.equal(qs3.get('source'), '__starred__');
  assert.equal(qs3.get('session'), 'sid-star-02');
  assert.equal(qs3.get('sessionSource'), 'dsh');

  // 4. Simulate opening shared `__starred__` URL in a fresh browser (even with empty localStorage bookmarks)
  const h4 = createSpaHarness({ initialSearch: h3.win.location.search, fetchHandler: mockFetch });
  h4.bootApp();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(h4.elementsById.get('vTitle').textContent, 'Restored From Starred View');
});
