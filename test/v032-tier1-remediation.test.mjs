import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { createClaudeAdapter } from '../lib/sources/claude-codex-adapter.mjs';
import { createDshAdapter } from '../lib/sources/dsh-adapter.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN = path.join(ROOT, 'bin', 'archive-viewer.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanTempDir(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function hasZstdBinary() {
  try {
    execFileSync('zstd', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function seedT3Database(dbPath, threads) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_root TEXT,
      deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      created_at TEXT,
      updated_at TEXT,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      role TEXT,
      created_at TEXT,
      streaming INTEGER,
      payload_json TEXT
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
      text,
      content='',
      tokenize='trigram'
    );
  `);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('proj-1', 'CoreProj', '/work/core');
  const insThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)');
  const insMsg = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, 0, ?)');
  const insFts = db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (?, ?)');
  for (const th of threads) {
    insThread.run(th.id, 'proj-1', th.title, 'codex', th.ts, th.ts, '{}');
    const r = insMsg.run(`msg-${th.id}`, th.id, 'user', th.ts, JSON.stringify({ createdBy: 'user', text: th.body }));
    insFts.run(Number(r.lastInsertRowid), th.body);
  }
  db.close();
}

function seedDshEnvironment(dshRoot, sessions, { useZstd = false } = {}) {
  const hotSess = path.join(dshRoot, 'state', '.dsh', 'sessions', '--work-demo--');
  const hotPc = path.join(dshRoot, 'state', '.dsh', 'storages', 'session_projcache', 'sessions');
  const sqPath = path.join(dshRoot, 'state', '.dsh', 'session-query.sqlite');
  fs.mkdirSync(hotSess, { recursive: true });
  fs.mkdirSync(hotPc, { recursive: true });

  const sq = new DatabaseSync(sqPath);
  sq.exec(`
    CREATE VIRTUAL TABLE persisted_docs USING fts5(
      session_id UNINDEXED,
      type UNINDEXED,
      text,
      tokenize = 'unicode61'
    );
  `);
  const insFts = sq.prepare('INSERT INTO persisted_docs(session_id, type, text) VALUES (?, ?, ?)');

  for (const s of sessions) {
    const sidDir = `session-${s.id}`;
    const dir = path.join(hotSess, sidDir);
    fs.mkdirSync(dir, { recursive: true });
    const zstPath = path.join(dir, 'session.v4.jsonl.zstd');
    const jsonl = [
      JSON.stringify({ cwd: '/work/demo' }),
      JSON.stringify({ type: 'user_message', timestamp: new Date(s.ms).toISOString(), data: { role: 'user', text: s.body } }),
    ].join('\n') + '\n';
    if (useZstd) {
      const rawTmp = path.join(dir, 'raw.jsonl');
      fs.writeFileSync(rawTmp, jsonl, 'utf8');
      execFileSync('zstd', ['-q', '-f', rawTmp, '-o', zstPath]);
      fs.unlinkSync(rawTmp);
    } else {
      fs.writeFileSync(zstPath, 'placeholder', 'utf8');
    }
    const sec = s.ms / 1000;
    fs.utimesSync(zstPath, sec, sec);
    fs.writeFileSync(
      path.join(hotPc, `${sidDir}.json`),
      JSON.stringify({ title: s.title, cwd: '/work/demo', createdAt: s.ms }),
      'utf8',
    );
    insFts.run(sidDir, 'user_message', s.body);
  }
  sq.close();
}

test('Slice 1.1: GET /api/sources/:id/sessions & adapters enforce offset pagination, total/hasMore, and deterministic tie-breakers across equal timestamps', async () => {
  const tmp = makeTempDir('aav-s1-page-');
  const mdDir = path.join(tmp, 'md');
  const t3Db = path.join(tmp, 'statev2.sqlite');
  const dshRoot = path.join(tmp, 'dsh');
  const idxDb = path.join(tmp, 'idx.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });

  const fixedIso = '2026-11-30T12:00:00.000Z';
  const fixedMs = Date.parse(fixedIso);

  for (let i = 1; i <= 6; i++) {
    const fp = path.join(mdDir, `doc-0${i}.md`);
    fs.writeFileSync(
      fp,
      `---\ntitle: Tie Doc ${i}\nupdated_at: ${fixedIso}\n---\n\nSharedTieNeedle8822 and xq in doc ${i}.\n`,
      'utf8',
    );
    fs.utimesSync(fp, fixedMs / 1000, fixedMs / 1000);
  }

  seedT3Database(
    t3Db,
    Array.from({ length: 6 }, (_, idx) => ({
      id: `tid-tie-0${idx + 1}`,
      title: `T3 Tie ${idx + 1}`,
      ts: fixedIso,
      body: `SharedTieNeedle8822 short xq payload ${idx + 1}`,
    })),
  );

  seedDshEnvironment(
    dshRoot,
    Array.from({ length: 6 }, (_, idx) => ({
      id: `0000000${idx + 1}-1111-4222-8333-444444444444`,
      title: `DSH Tie ${idx + 1}`,
      ms: fixedMs,
      body: `SharedTieNeedle8822 dsh body ${idx + 1}`,
    })),
  );

  let srv = null;
  try {
    const created = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      mdDirs: [mdDir],
      t3Db,
      dshRoot,
      indexDbPath: idxDb,
    });
    srv = created.server;
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${srv.address().port}`;

    for (const srcId of ['markdown', 't3', 'dsh']) {
      for (const querySuffix of ['', '&q=SharedTieNeedle8822']) {
        const fullRes = await (await fetch(`${base}/api/sources/${srcId}/sessions?limit=10${querySuffix}`)).json();
        assert.equal(fullRes.ok, true);
        assert.equal(fullRes.offset, 0, `${srcId} default offset must be 0`);
        assert.equal(fullRes.limit, 10);
        assert.equal(fullRes.total, 6, `${srcId} total must equal 6`);
        assert.equal(fullRes.hasMore, false);
        assert.equal(fullRes.items.length, 6);

        const p0 = await (await fetch(`${base}/api/sources/${srcId}/sessions?limit=2&offset=0${querySuffix}`)).json();
        const p1 = await (await fetch(`${base}/api/sources/${srcId}/sessions?limit=2&offset=2${querySuffix}`)).json();
        const p2 = await (await fetch(`${base}/api/sources/${srcId}/sessions?limit=2&offset=4${querySuffix}`)).json();
        const p3 = await (await fetch(`${base}/api/sources/${srcId}/sessions?limit=2&offset=6${querySuffix}`)).json();

        assert.equal(p0.offset, 0);
        assert.equal(p0.limit, 2);
        assert.equal(p0.total, 6);
        assert.equal(p0.hasMore, true);

        assert.equal(p1.offset, 2);
        assert.equal(p1.total, 6);
        assert.equal(p1.hasMore, true);

        assert.equal(p2.offset, 4);
        assert.equal(p2.total, 6);
        assert.equal(p2.hasMore, false);

        assert.equal(p3.offset, 6);
        assert.equal(p3.total, 6);
        assert.equal(p3.hasMore, false);
        assert.equal(p3.items.length, 0);

        const combinedIds = [...p0.items, ...p1.items, ...p2.items].map(x => x.id);
        assert.equal(new Set(combinedIds).size, 6, `${srcId} equal-timestamp pages must have zero duplicates`);
        assert.deepEqual(
          combinedIds,
          fullRes.items.map(x => x.id),
          `${srcId} paginated slices must match full deterministic order`,
        );
      }
    }

    // Invalid offset values must return HTTP 400
    for (const badOffset of ['-1', 'abc', '1.5', 'NaN', '']) {
      const r = await fetch(`${base}/api/sources/markdown/sessions?offset=${encodeURIComponent(badOffset)}`);
      assert.equal(r.status, 400, `Expected HTTP 400 for offset=${JSON.stringify(badOffset)}`);
      const j = await r.json();
      assert.equal(j.ok, false);
    }
  } finally {
    if (srv) await new Promise(resolve => srv.close(resolve));
    cleanTempDir(tmp);
  }
});

test('Slice 1.2: walkSourceFiles retains newest mtimeMs files when hitting maxFiles and getSessionDetail still resolves older known sid', () => {
  const tmp = makeTempDir('aav-s1-cap-');
  const oldSub = path.join(tmp, 'claude', '00-older-dir');
  const newSub = path.join(tmp, 'claude', 'zz-newer-dir');
  fs.mkdirSync(oldSub, { recursive: true });
  fs.mkdirSync(newSub, { recursive: true });

  const baseSec = 1730000000;
  try {
    for (let i = 1; i <= 5; i++) {
      const sid = `old-sess-${i}`;
      const fp = path.join(oldSub, `aaa-${sid}.jsonl`);
      fs.writeFileSync(
        fp,
        JSON.stringify({
          type: 'user',
          sessionId: sid,
          cwd: '/work/old',
          timestamp: '2026-10-01T00:00:00.000Z',
          message: { role: 'user', content: `Older session ${i} body` },
        }) + '\n',
        'utf8',
      );
      fs.utimesSync(fp, baseSec + i * 10, baseSec + i * 10);
    }
    for (let i = 1; i <= 3; i++) {
      const sid = `new-sess-${i}`;
      const fp = path.join(newSub, `zzz-${sid}.jsonl`);
      fs.writeFileSync(
        fp,
        JSON.stringify({
          type: 'user',
          sessionId: sid,
          cwd: '/work/new',
          timestamp: '2026-11-30T00:00:00.000Z',
          message: { role: 'user', content: `NewestCapSurvivorToken ${i}` },
        }) + '\n',
        'utf8',
      );
      fs.utimesSync(fp, baseSec + 1000 + i * 10, baseSec + 1000 + i * 10);
    }

    const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), maxFiles: 3, ttlMs: 0 });
    const listed = claude.listSessions({ limit: 10 });
    assert.equal(listed.truncated, true);
    assert.deepEqual(
      listed.items.map(x => x.id),
      ['new-sess-3', 'new-sess-2', 'new-sess-1'],
      'maxFiles cap must retain the 3 newest sessions by mtimeMs rather than arbitrary readdir order',
    );

    const oldDetail = claude.getSessionDetail('old-sess-1');
    assert.ok(oldDetail, 'Known older sid outside maxFiles catalog cap must still resolve in getSessionDetail');
    assert.equal(oldDetail.id, 'old-sess-1');
    assert.match(oldDetail.messages[0].text, /Older session 1 body/);
  } finally {
    cleanTempDir(tmp);
  }
});

test('Slice 1.3: Web UI supports single-source incremental Load More (with listReqSeq race safety & reset) and cross-source jump', async () => {
  const storage = new Map();
  const elementsById = new Map();

  function makeClassList(el) {
    const set = new Set();
    return {
      add(...names) { names.forEach(n => { if (n) set.add(n); }); el._syncClass(); },
      remove(...names) { names.forEach(n => set.delete(n)); el._syncClass(); },
      toggle(name, force) {
        const next = force === undefined ? !set.has(name) : Boolean(force);
        if (next) set.add(name); else set.delete(name);
        el._syncClass();
        return next;
      },
      contains(name) { return set.has(name); },
      _fromString(s) { set.clear(); String(s || '').split(/\s+/).filter(Boolean).forEach(c => set.add(c)); },
      _toString() { return [...set].join(' '); },
    };
  }

  function createElement(tag = 'div', id = '') {
    const listeners = new Map();
    let clsStr = '';
    let htmlStr = '';
    let dynamicChildren = [];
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
      set innerHTML(v) {
        htmlStr = String(v || '');
        dynamicChildren = [];
        for (const m of htmlStr.matchAll(/<button\b([^>]*)>/gi)) {
          const attrs = m[1];
          const btn = createElement('button');
          const idMatch = attrs.match(/\bid="([^"]+)"/);
          if (idMatch) {
            btn.id = idMatch[1];
            elementsById.set(btn.id, btn);
          }
          const loadMoreMatch = attrs.match(/\bdata-load-more="([^"]+)"/);
          if (loadMoreMatch) btn.dataset.loadMore = loadMoreMatch[1];
          const jumpMatch = attrs.match(/\bdata-jump-src="([^"]+)"/);
          if (jumpMatch) btn.dataset.jumpSrc = jumpMatch[1];
          const srcMatch = attrs.match(/\bdata-src="([^"]+)"/);
          if (srcMatch) btn.dataset.src = srcMatch[1];
          dynamicChildren.push(btn);
        }
      },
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
        const evt = { preventDefault() {}, stopPropagation() {}, target: el, button: 0 };
        if (typeof el.onclick === 'function') el.onclick(evt);
        for (const fn of listeners.get('click') || []) fn(evt);
      },
      querySelector(sel) {
        if (sel.startsWith('option[value=')) return { disabled: false };
        if (sel === '#btnLoadMore') return dynamicChildren.find(c => c.id === 'btnLoadMore') || null;
        return createElement('div');
      },
      querySelectorAll(sel) {
        if (sel === '[data-load-more]') return dynamicChildren.filter(c => c.dataset.loadMore);
        if (sel === '[data-jump-src]') return dynamicChildren.filter(c => c.dataset.jumpSrc);
        if (sel === '.src-pill') return dynamicChildren.filter(c => c.dataset.src);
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

  const sessionRequests = [];
  let pendingAppendResolve = null;

  const fetchHandler = async url => {
    const u = String(url);
    if (u === '/api/health') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          version: '0.3.1',
          sources: [{ id: 'markdown', label: 'Markdown Archives', count: 4 }, { id: 't3', label: 'T3 Code', count: 1 }],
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
            { id: 'markdown', label: 'Markdown Archives', capabilities: { fts: true, regex: true, roleFilter: true, groups: true } },
            { id: 't3', label: 'T3 Code', capabilities: { fts: true, regex: true, roleFilter: true, groups: true } },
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
          query: '',
          totalHits: 16,
          truncated: false,
          hasErrors: false,
          errors: [],
          results: [
            {
              source: 'markdown',
              label: 'Markdown Archives',
              engine: 'fs',
              count: 15,
              total: 40,
              hasMore: true,
              items: Array.from({ length: 15 }, (_, i) => ({ id: `m-${i}`, title: `Cross MD ${i}` })),
            },
          ],
        }),
      };
    }
    if (u.startsWith('/api/sources/markdown/sessions?')) {
      sessionRequests.push(u);
      const parsed = new URL(u, 'http://localhost');
      const off = Number(parsed.searchParams.get('offset') || '0');
      const q = parsed.searchParams.get('q') || '';
      if (q === 'fresh-query') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            mode: 'search',
            engine: 'local-fts5',
            offset: 0,
            limit: 150,
            total: 1,
            hasMore: false,
            items: [{ id: 'fresh-hit-1', title: 'Fresh Search Winner' }],
          }),
        };
      }
      if (off === 0) {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            mode: 'list',
            engine: 'fs',
            offset: 0,
            limit: 2,
            total: 4,
            hasMore: true,
            items: [{ id: 's-1', title: 'PageOne A' }, { id: 's-2', title: 'PageOne B' }],
          }),
        };
      }
      if (pendingAppendResolve === 'arm') {
        return new Promise(resolve => {
          pendingAppendResolve = () => resolve({
            status: 200,
            ok: true,
            json: async () => ({
              ok: true,
              mode: 'list',
              engine: 'fs',
              offset: off,
              limit: 2,
              total: 4,
              hasMore: false,
              items: [{ id: 'stale-99', title: 'Stale Delayed Page' }],
            }),
          });
        });
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          mode: 'list',
          engine: 'fs',
          offset: off,
          limit: 2,
          total: 4,
          hasMore: false,
          items: [{ id: 's-3', title: 'PageTwo C' }, { id: 's-4', title: 'PageTwo D' }],
        }),
      };
    }
    return { status: 200, ok: true, json: async () => ({ ok: true, items: [], roots: [] }) };
  };

  const loc = { pathname: '/', search: '?source=__all__', href: '/?source=__all__' };
  const win = {
    location: loc,
    history: {
      replaceState(_s, _t, target) {
        const qIdx = String(target).indexOf('?');
        loc.search = qIdx >= 0 ? target.slice(qIdx) : '';
        loc.href = target;
      },
    },
    navigator: { language: 'en-US', clipboard: { writeText() {} } },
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
  const ctx = {
    window: win,
    document: doc,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    navigator: win.navigator,
    URLSearchParams,
    URL,
    NodeFilter: { SHOW_TEXT: 4 },
    fetch: fetchHandler,
    setTimeout: (fn, ms) => (Number(ms) >= 1000 ? 0 : setTimeout(fn, ms)),
    clearTimeout,
    console,
  };
  ctx.globalThis = ctx;
  win.document = doc;
  win.localStorage = ctx.localStorage;
  win.fetch = fetchHandler;
  win.URLSearchParams = URLSearchParams;

  for (const rel of ['public/i18n.js', 'public/file-viewer.js', 'public/app.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
  }
  await new Promise(r => setTimeout(r, 30));

  // 1. Cross-source __all__ renders jump button when per-source limit is hit
  const jumpBtns = elementsById.get('list').querySelectorAll('[data-jump-src]');
  assert.equal(jumpBtns.length, 1, 'Cross-source view must render jump button for capped source');
  assert.equal(jumpBtns[0].dataset.jumpSrc, 'markdown');

  // 2. Clicking jump button switches to markdown source and renders Page 1 + Load More button
  jumpBtns[0].click();
  await new Promise(r => setTimeout(r, 30));
  assert.match(elementsById.get('list').innerHTML, /PageOne A/);
  assert.match(elementsById.get('list').innerHTML, /data-load-more="1"/);

  // 3. Clicking Load More fetches offset=2 and appends PageTwo items, then hides Load More
  const loadMoreBtns = elementsById.get('list').querySelectorAll('[data-load-more]');
  assert.equal(loadMoreBtns.length, 1);
  loadMoreBtns[0].click();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(sessionRequests.some(u => u.includes('offset=2')), 'Load more must pass offset=2');
  assert.match(elementsById.get('list').innerHTML, /PageOne A/);
  assert.match(elementsById.get('list').innerHTML, /PageTwo C/);
  assert.doesNotMatch(elementsById.get('list').innerHTML, /data-load-more="1"/);

  // 4. Race safety + reset: trigger fresh reload, start delayed Load More, then fire new search (resets offset=0)
  elementsById.get('btnReset').click();
  await new Promise(r => setTimeout(r, 30));
  pendingAppendResolve = 'arm';
  elementsById.get('list').querySelectorAll('[data-load-more]')[0].click();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(typeof pendingAppendResolve, 'function');

  elementsById.get('q').value = 'fresh-query';
  elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(
    !sessionRequests[sessionRequests.length - 1].includes('offset='),
    'New search must reset offset to 0',
  );
  pendingAppendResolve();
  await new Promise(r => setTimeout(r, 20));
  assert.match(elementsById.get('list').innerHTML, /Fresh Search Winner/);
  assert.doesNotMatch(elementsById.get('list').innerHTML, /Stale Delayed Page/);
});

test('Slice 2.1 & 2.2: LocalSearchIndex micro-batches syncSource, truncates WAL on bulk writes, and self-heals confirmed SQLITE_CORRUPT / SQLITE_NOTADB safely', { skip: process.platform !== 'linux' }, () => {
  const tmp = makeTempDir('aav-s2-idx-');
  const mdDir = path.join(tmp, 'md');
  const idxPath = path.join(tmp, 'cache.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });

  for (let i = 1; i <= 8; i++) {
    fs.writeFileSync(
      path.join(mdDir, `note-${i}.md`),
      `# Note ${i}\n\nMicroBatchSharedToken and UniqueBatchItem${i} body.\n`,
      'utf8',
    );
  }

  let idx = null;
  try {
    // 1. Micro-batching (batchSize: 3 across 8 docs => 3 transactions) + WAL truncate threshold (5)
    idx = createLocalSearchIndex({ dbPath: idxPath, batchSize: 3, walCheckpointThreshold: 5 });
    const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: idx });
    const searchRes = md.searchSessions({ q: 'MicroBatchSharedToken', limit: 20 });
    assert.equal(searchRes.engine, 'local-fts5');
    assert.equal(searchRes.items.length, 8);

    const walPath = `${idxPath}-wal`;
    const walSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assert.equal(walSize, 0, 'PRAGMA wal_checkpoint(TRUNCATE) must truncate -wal file to 0 bytes after bulk sync');
    idx.close();
    idx = null;

    // 2. Confirmed SQLITE_NOTADB / SQLITE_CORRUPT self-healing rebuilds clean v3 DB without permanent degradation
    fs.writeFileSync(idxPath, 'NOT A VALID SQLITE DATABASE HEADER CORRUPT PAYLOAD!!!!', 'utf8');
    fs.writeFileSync(`${idxPath}-wal`, 'stale-wal-bytes', { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(`${idxPath}-shm`, 'stale-shm-bytes', { encoding: 'utf8', mode: 0o600 });

    idx = createLocalSearchIndex({ dbPath: idxPath });
    const mdHealed = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: idx });
    const healedRes = mdHealed.searchSessions({ q: 'UniqueBatchItem7' });
    assert.equal(healedRes.engine, 'local-fts5', 'Corrupt cache DB must self-heal and serve via local-fts5');
    assert.equal(healedRes.items.length, 1);
    const healedStats = idx.stats();
    assert.equal(healedStats.available, true);
    assert.equal(healedStats.degradedReason, null);
    assert.ok(healedStats.lastRecovery, 'Self-healed index must record sanitized recovery diagnostic');
    idx.close();
    idx = null;

    // 3. Symlink guard: self-heal MUST NEVER unlink or overwrite a symlinked target
    const innocentTarget = path.join(tmp, 'innocent.dat');
    const symIdxPath = path.join(tmp, 'symlink-idx.sqlite');
    fs.writeFileSync(innocentTarget, 'PRECIOUS_NON_SQLITE_DATA', 'utf8');
    fs.symlinkSync(innocentTarget, symIdxPath);
    const symIdx = createLocalSearchIndex({ dbPath: symIdxPath });
    try {
      assert.equal(symIdx.isAvailable(), false);
      assert.equal(fs.readFileSync(innocentTarget, 'utf8'), 'PRECIOUS_NON_SQLITE_DATA');
      assert.equal(fs.lstatSync(symIdxPath).isSymbolicLink(), true);
    } finally {
      symIdx.close();
    }
  } finally {
    if (idx) idx.close();
    cleanTempDir(tmp);
  }
});

test('Rev6 persisted stats survive a fresh reader without resync', { skip: process.platform !== 'linux' }, () => {
  const tmp = makeTempDir('aav-persist-');
  try {
    const mdDir = path.join(tmp, 'md');
    const idxPath = path.join(tmp, 'derived-index.sqlite');
    fs.mkdirSync(mdDir);
    fs.writeFileSync(path.join(mdDir, 'one.md'), '# One\n\nPersistSeed551\n');
    // A fresh admitted reader, without any sync, must recover the persisted values.
    const written = JSON.parse(execFileSync(process.execPath, [
      CLI_BIN, 'index', 'reindex', '--md-dir', mdDir, '--index-db', idxPath, '--no-auto-discover', '--json',
    ], { encoding: 'utf8' }));
    assert.ok(typeof written.lastSyncAt === 'string' && written.lastSyncAt.length > 0);
    const persisted = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { createLocalSearchIndex } from './lib/core/local-index.mjs';
      const index = createLocalSearchIndex({ dbPath: process.argv[1], protectedPaths: process.argv.slice(2) });
      try { console.log(JSON.stringify(index.stats())); } finally { index.close(); }
    `, idxPath, mdDir], { cwd: ROOT, encoding: 'utf8' }));
    assert.equal(persisted.available, true);
    assert.equal(persisted.indexedDocs, 1);
    assert.equal(persisted.lastSyncAt, written.lastSyncAt);
  } finally {
    cleanTempDir(tmp);
  }
});

test('Slice 2.3: CLI `archive-viewer index <status|rebuild|reindex|vacuum|drop>` works and enforces hard redline against source/foreign DBs', { skip: process.platform !== 'linux' }, () => {
  const tmp = makeTempDir('aav-s2-cli-');
  const mdDir = path.join(tmp, 'md');
  const idxPath = path.join(tmp, 'derived-index.sqlite');
  const t3Db = path.join(tmp, 'statev2.sqlite');
  const dshRoot = path.join(tmp, 'dsh');
  const foreignDbPath = path.join(tmp, 'custom-user-data.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'alpha.md'), '# Alpha\n\nCliIndexRebuildToken551 in markdown.\n', 'utf8');

  seedT3Database(t3Db, [{ id: 't3-keep', title: 'Protected T3', ts: '2026-11-30T00:00:00.000Z', body: 'DoNotTouchT3' }]);
  seedDshEnvironment(dshRoot, [{ id: '12345678-1111-4222-8333-444444444444', title: 'Protected DSH', ms: Date.now(), body: 'DoNotTouchDsh' }]);
  const dshQueryDb = path.join(dshRoot, 'state', '.dsh', 'session-query.sqlite');

  const fdb = new DatabaseSync(foreignDbPath);
  fdb.exec("CREATE TABLE important_records (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO important_records VALUES (1, 'keep');");
  fdb.close();

  const t3Before = fs.readFileSync(t3Db);
  const dshBefore = fs.readFileSync(dshQueryDb);
  const foreignBefore = fs.readFileSync(foreignDbPath);

  try {
    // 1. rebuild & reindex alias
    const rebRun = spawnSync(
      process.execPath,
      [CLI_BIN, 'index', 'rebuild', '--md-dir', mdDir, '--index-db', idxPath, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(rebRun.status, 0, rebRun.stderr);
    const rebJson = JSON.parse(rebRun.stdout);
    assert.equal(rebJson.ok, true);
    assert.equal(rebJson.indexedDocs, 1);
    assert.equal(rebJson.walBytes, 0);

    const reindexRun = spawnSync(
      process.execPath,
      [CLI_BIN, 'index', 'reindex', '--md-dir', mdDir, '--index-db', idxPath, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(reindexRun.status, 0, reindexRun.stderr);
    assert.equal(JSON.parse(reindexRun.stdout).ok, true);

    // 2. Metadata-only status cannot report persisted statistics.
    const stRun = spawnSync(
      process.execPath,
      [CLI_BIN, 'index', 'status', '--index-db', idxPath, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(stRun.status, 0, stRun.stderr);
    const stJson = JSON.parse(stRun.stdout);
    assert.equal(stJson.ok, true);
    assert.ok(stJson.dbBytes > 0);
    assert.equal(typeof stJson.walBytes, 'number');
    assert.equal(stJson.indexedDocs, null);
    assert.equal(stJson.statisticsAvailable, false);
    assert.equal(stJson.statisticsReason, 'statistics-unavailable-zero-write');
    assert.equal(stJson.fts5Supported, true);
    assert.equal(stJson.lastSyncAt, null);
    assert.equal(stJson.degradedReason, null);

    // 3. vacuum
    const vacRun = spawnSync(
      process.execPath,
      [CLI_BIN, 'index', 'vacuum', '--index-db', idxPath, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(vacRun.status, 0, vacRun.stderr);
    const vacJson = JSON.parse(vacRun.stdout);
    assert.equal(vacJson.ok, true);
    assert.equal(vacJson.walBytes, 0);

    // 4. idempotent drop
    for (let attempt = 0; attempt < 2; attempt++) {
      const dropRun = spawnSync(
        process.execPath,
        [CLI_BIN, 'index', 'drop', '--index-db', idxPath, '--no-auto-discover', '--json'],
        { encoding: 'utf8' },
      );
      assert.equal(dropRun.status, 0, dropRun.stderr);
      assert.equal(JSON.parse(dropRun.stdout).ok, true);
      assert.equal(fs.existsSync(idxPath), false);
    }

    // 5. Safety redline: must refuse t3.dbPath, dsh source DBs, and foreign non-derived SQLite DBs
    for (const action of ['drop', 'rebuild', 'vacuum']) {
      for (const forbidden of [t3Db, dshQueryDb, foreignDbPath]) {
        const blocked = spawnSync(
          process.execPath,
          [CLI_BIN, 'index', action, '--t3-db', t3Db, '--dsh-root', dshRoot, '--md-dir', mdDir, '--index-db', forbidden, '--no-auto-discover', '--json'],
          { encoding: 'utf8' },
        );
        assert.notEqual(blocked.status, 0, `index ${action} must reject protected/foreign DB ${path.basename(forbidden)}`);
      }
    }
    assert.equal(Buffer.compare(fs.readFileSync(t3Db), t3Before), 0, 't3 statev2.sqlite must remain untouched byte-for-byte');
    assert.equal(Buffer.compare(fs.readFileSync(dshQueryDb), dshBefore), 0, 'dsh session-query.sqlite must remain untouched byte-for-byte');
    assert.equal(Buffer.compare(fs.readFileSync(foreignDbPath), foreignBefore), 0, 'foreign SQLite DB must remain untouched byte-for-byte');
  } finally {
    cleanTempDir(tmp);
  }
});

test('Slice 3: HTTP param parity & query redaction, HEAD probes, 0-session TTL negative cache, node:sqlite pre-flight guard, serve fts5 log & doctor --strict/--probe-mcp', async () => {
  const tmp = makeTempDir('aav-s3-all-');
  const emptyMdDir = path.join(tmp, 'empty-md');
  const skipOnlyClDir = path.join(tmp, 'skip-claude');
  fs.mkdirSync(emptyMdDir, { recursive: true });
  fs.mkdirSync(skipOnlyClDir, { recursive: true });
  fs.writeFileSync(path.join(skipOnlyClDir, 'corrupt.jsonl'), '{broken-line\n', 'utf8');

  let srv = null;
  let srvAuth = null;
  let spawnedServe = null;
  try {
    // 1. 0-session & all-skipped directory negative TTL cache
    const emptyMd = createMarkdownAdapter({ dirs: [emptyMdDir], ttlMs: 15_000 });
    const skipCl = createClaudeAdapter({ dir: skipOnlyClDir, ttlMs: 15_000 });
    const realEmptyMdDir = (fs.realpathSync.native || fs.realpathSync)(emptyMdDir);
    const realSkipOnlyClDir = (fs.realpathSync.native || fs.realpathSync)(skipOnlyClDir);
    let readdirCalls = 0;
    const origReaddirSync = fs.readdirSync;
    try {
      fs.readdirSync = (...args) => {
        const target = String(args[0] || '');
        if (
          target.startsWith(emptyMdDir) ||
          target.startsWith(realEmptyMdDir) ||
          target.startsWith(skipOnlyClDir) ||
          target.startsWith(realSkipOnlyClDir)
        ) {
          readdirCalls++;
        }
        return origReaddirSync(...args);
      };
      emptyMd.health();
      emptyMd.health();
      emptyMd.listSessions();
      emptyMd.searchSessions({ q: 'anything' });

      skipCl.health();
      skipCl.health();
      skipCl.listSessions();
      skipCl.searchSessions({ q: 'anything' });
      assert.equal(readdirCalls, 2, '0-session and all-skipped directories must hit TTL negative cache instead of rescanning disk');
    } finally {
      fs.readdirSync = origReaddirSync;
    }

    // 2. HTTP /api/search & /api/sources/:id/sessions param validation parity + query redaction + HEAD support
    const created = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      mdDirs: [emptyMdDir],
      localIndex: false,
    });
    srv = created.server;
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${srv.address().port}`;

    for (const badQs of [
      'role=admin',
      'limit=abc',
      'limit=0',
      'limit=-5',
      'limit=1.5',
      'offset=-1',
      'offset=abc',
      'offset=2.5',
    ]) {
      const rSearch = await fetch(`${base}/api/search?q=test&${badQs}`);
      assert.equal(rSearch.status, 400, `/api/search?${badQs} must return 400`);
      const rSrc = await fetch(`${base}/api/sources/markdown/sessions?${badQs}`);
      assert.equal(rSrc.status, 400, `/api/sources/markdown/sessions?${badQs} must return 400`);
    }

    const rawSecret = 'ghp_' + 'A'.repeat(38);
    const searchRedacted = await (await fetch(`${base}/api/search?q=${encodeURIComponent(rawSecret)}`)).json();
    assert.equal(searchRedacted.ok, true);
    assert.equal(searchRedacted.query.includes(rawSecret), false, '/api/search query field must apply redactText');
    assert.match(searchRedacted.query, /REDACTED/);

    for (const route of ['/healthz', '/api/health', '/', '/index.html', '/assets/app.js']) {
      const getR = await fetch(`${base}${route}`);
      const headR = await fetch(`${base}${route}`, { method: 'HEAD' });
      assert.equal(headR.status, 200, `HEAD ${route} must return 200`);
      assert.equal(headR.status, getR.status);
      assert.equal(headR.headers.get('content-security-policy'), getR.headers.get('content-security-policy'));
      assert.equal(headR.headers.get('content-type'), getR.headers.get('content-type'));
      assert.equal(await headR.text(), '', `HEAD ${route} must have empty body`);
    }
    const head404 = await fetch(`${base}/assets/does-not-exist.js`, { method: 'HEAD' });
    assert.equal(head404.status, 404);
    assert.equal(await head404.text(), '');

    const createdAuth = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      authToken: 's3-head-secret',
      mdDirs: [emptyMdDir],
      localIndex: false,
    });
    srvAuth = createdAuth.server;
    await new Promise(resolve => srvAuth.listen(0, '127.0.0.1', resolve));
    const authBase = `http://127.0.0.1:${srvAuth.address().port}`;
    const headUnauth = await fetch(`${authBase}/api/health`, { method: 'HEAD' });
    assert.equal(headUnauth.status, 401, 'HEAD /api/health must enforce auth');
    assert.equal(await headUnauth.text(), '');
    const headAuthed = await fetch(`${authBase}/api/health`, {
      method: 'HEAD',
      headers: { Authorization: 'Bearer s3-head-secret' },
    });
    assert.equal(headAuthed.status, 200);
    assert.equal(await headAuthed.text(), '');

    // 3. CLI pre-flight guard when built-in node:sqlite is missing
    const loaderCode = `
      import { register } from 'node:module';
      const hookSrc = 'export async function resolve(s, c, next) { if (s === "node:sqlite") { const e = new Error("No such built-in module: node:sqlite"); e.code = "ERR_UNKNOWN_BUILTIN_MODULE"; throw e; } return next(s, c); }';
      register('data:text/javascript,' + encodeURIComponent(hookSrc));
    `;
    const missingSqliteRun = spawnSync(
      process.execPath,
      ['--import', `data:text/javascript,${encodeURIComponent(loaderCode)}`, CLI_BIN, 'doctor'],
      { encoding: 'utf8' },
    );
    assert.equal(missingSqliteRun.status, 1);
    assert.match(missingSqliteRun.stderr, /node:sqlite/i);
    assert.match(missingSqliteRun.stderr, /22\.16\.0/);
    assert.doesNotMatch(missingSqliteRun.stderr, /ERR_UNKNOWN_BUILTIN_MODULE/);

    // 4. `serve` startup log preserves prefix and appends `(fts5: on|degraded|disabled)`
    const freePort = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
      s.on('error', reject);
    });
    spawnedServe = spawn(
      process.execPath,
      [CLI_BIN, 'serve', '--port', String(freePort), '--md-dir', emptyMdDir, '--no-local-index', '--no-auto-discover'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const firstStdoutLine = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for serve stdout: ${buf}`)), 8000);
      spawnedServe.stdout.setEncoding('utf8').on('data', chunk => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl).trim());
        }
      });
    });
    assert.match(
      firstStdoutLine,
      /^\[agent-archive-viewer\] listening on http:\/\/127\.0\.0\.1:\d+ \(sources: markdown\) \(fts5: disabled\)$/,
    );

    // 5. `doctor` default exit 0 vs `--strict` exit 1 vs `--probe-mcp` exit 1
    const missingDir = path.join(tmp, 'nonexistent-claude');
    const docDefault = spawnSync(
      process.execPath,
      [CLI_BIN, 'doctor', '--claude-dir', missingDir, '--no-local-index', '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(docDefault.status, 0, 'doctor without --strict must stay exit 0');

    const docStrictFail = spawnSync(
      process.execPath,
      [CLI_BIN, 'doctor', '--strict', '--claude-dir', missingDir, '--no-local-index', '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(docStrictFail.status, 1, 'doctor --strict must exit 1 when configured source is unavailable');

    const docStrictOk = spawnSync(
      process.execPath,
      [CLI_BIN, 'doctor', '--strict', '--md-dir', emptyMdDir, '--index-db', path.join(tmp, 'ok-idx.sqlite'), '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(docStrictOk.status, process.platform === 'linux' ? 0 : 1, docStrictOk.stderr);

    const docProbeFail = spawnSync(
      process.execPath,
      [CLI_BIN, 'doctor', '--probe-mcp', '--md-dir', emptyMdDir, '--no-local-index', '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(docProbeFail.status, 1, 'doctor --probe-mcp must exit 1 when MCP handshake fails');
  } finally {
    if (spawnedServe && spawnedServe.exitCode === null) {
      spawnedServe.kill('SIGTERM');
      await new Promise(r => spawnedServe.once('exit', r));
    }
    if (srv) await new Promise(resolve => srv.close(resolve));
    if (srvAuth) await new Promise(resolve => srvAuth.close(resolve));
    cleanTempDir(tmp);
  }
});

test('Slice 1.1 (DSH zstd decode check): DSH getSessionDetail still works with paginated deterministic catalog when zstd is installed', { skip: !hasZstdBinary() }, () => {
  const tmp = makeTempDir('aav-s1-dshzstd-');
  try {
    seedDshEnvironment(
      tmp,
      [{ id: 'aaaaaaaa-1111-4222-8333-444444444444', title: 'DSH Zstd', ms: 1730000000000, body: 'ZstdDecodeBody1' }],
      { useZstd: true },
    );
    const dsh = createDshAdapter({ root: tmp, catalogTtlMs: 0 });
    const list = dsh.listSessions({ limit: 5, offset: 0 });
    assert.equal(list.total, 1);
    assert.equal(list.hasMore, false);
    const det = dsh.getSessionDetail('aaaaaaaa-1111-4222-8333-444444444444');
    assert.equal(det?.messages.length, 1);
  } finally {
    cleanTempDir(tmp);
  }
});
