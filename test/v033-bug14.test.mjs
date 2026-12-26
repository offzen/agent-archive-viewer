import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function makeMockElement(id = '') {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  const style = {};
  let _innerHTML = '';
  let _children = [];
  const el = {
    id,
    tagName: 'DIV',
    value: '',
    textContent: '',
    title: '',
    disabled: false,
    checked: false,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    dataset: {},
    style,
    options: Array.from({ length: 10 }, () => ({ textContent: '', value: '' })),
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) classes.add(c);
        else classes.delete(c);
      },
      contains: c => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => attrs.get(k) ?? null,
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    click: async () => {
      for (const fn of listeners.get('click') || []) {
        await fn({ target: el, currentTarget: el, preventDefault() {} });
      }
    },
    focus: () => {},
    scrollIntoView: () => {},
    querySelectorAll: sel => {
      if (sel === '.src-pill' && ['sourceBar', 'sideFavorites', 'searchMcp'].includes(id)) {
        return _children;
      }
      return [];
    },
    querySelector: () => ({ disabled: false, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, addEventListener() {} }),
    closest: () => null,
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(v) {
      _innerHTML = String(v ?? '');
      if (['sourceBar', 'sideFavorites', 'searchMcp'].includes(id)) {
        const matches = [];
        const rx = /data-src="([^"]+)"/g;
        let m;
        while ((m = rx.exec(_innerHTML)) !== null) {
          const pill = makeMockElement('');
          pill.dataset = { src: m[1] };
          matches.push(pill);
        }
        _children = matches;
      } else {
        _children = [];
      }
    },
    get children() {
      return _children;
    },
  };
  return el;
}

async function bootViewer({ mcpConfigured = false } = {}) {
  const appSrc = fs.readFileSync(path.resolve('public/app.js'), 'utf8');
  const i18nSrc = fs.readFileSync(path.resolve('public/i18n.js'), 'utf8');

  const elementsById = new Map();
  for (const id of [
    'sourceBar', 'sideFavorites', 'searchMcp', 'groupBar', 'list', 'statusLine', 'activeTasksPanel', 'activeTasksList',
    'activeTasksTitle', 'activeTasksToggle', 'activeTasksPollBadge', 'sbSessionsBtn',
    'sbFilesBtn', 'q', 'roleSel', 'btnRegex', 'btnHideSettled', 'datePreset',
    'dateRangeCustom', 'sinceDate', 'untilDate', 'btnMcpTools', 'grpMcpTools',
    'btnCompare', 'mcpMode', 'viewerHead', 'vTitle', 'vSub', 'vSettledBadge',
    'vIndexTruncatedBadge', 'messages', 'btnStar', 'btnOutline', 'btnInFind',
    'btnCopyId', 'btnBrowseWs', 'btnRecall', 'recallRestartWrap', 'btnExport',
    'themeSel', 'langSel', 'btnHelp', 'btnReload',
  ]) {
    elementsById.set(id, makeMockElement(id));
  }

  const fetchCalls = [];
  const activeTasksPayload = {
    ok: true,
    polledAt: '2026-12-04T15:00:00.000Z',
    items: [
      { id: 't3-run-1', source: 't3', title: 'T3 Active Task', state: 'running', startedAt: '2026-12-04T14:59:00.000Z' },
      { id: 'cl-run-1', source: 'claude', title: 'Claude Active Task', state: 'waiting', startedAt: '2026-12-04T14:58:00.000Z' },
    ],
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    URLSearchParams,
    document: {
      hidden: false,
      title: 'Agent Archive Viewer',
      documentElement: makeMockElement('html'),
      getElementById: id => {
        if (!elementsById.has(id)) elementsById.set(id, makeMockElement(id));
        return elementsById.get(id);
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    localStorage: {
      _m: new Map(),
      getItem: k => sandbox.localStorage._m.get(k) ?? null,
      setItem: (k, v) => sandbox.localStorage._m.set(k, String(v)),
    },
    sessionStorage: {
      _m: new Map(),
      getItem: k => sandbox.sessionStorage._m.get(k) ?? null,
      setItem: (k, v) => sandbox.sessionStorage._m.set(k, String(v)),
    },
    location: { href: 'http://127.0.0.1:3085/', search: '', pathname: '/' },
    history: { replaceState: () => {} },
    navigator: {},
    matchMedia: () => ({ matches: false }),
    fetch: async url => {
      fetchCalls.push(String(url));
      if (url === '/api/health') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            version: '0.3.2',
            sources: [
              { id: 't3', label: 'T3 Code', available: true, count: 5 },
              { id: 'dsh', label: 'DSH', available: true, count: 3 },
              { id: 'claude', label: 'Claude', available: true, count: 2 },
            ],
            mcp: { configured: mcpConfigured, ready: mcpConfigured, onboardingCandidatesCount: 0 },
          }),
        };
      }
      if (url === '/api/sources') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            sources: [
              { id: 't3', label: 'T3 Code', capabilities: { activeTasks: true, groups: true } },
              { id: 'dsh', label: 'DSH', capabilities: { groups: true } },
              { id: 'claude', label: 'Claude', capabilities: { groups: true } },
            ],
          }),
        };
      }
      if (url === '/api/active-tasks') {
        return { ok: true, status: 200, json: async () => activeTasksPayload };
      }
      if (String(url).includes('/groups')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (String(url).includes('/sessions')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, mode: 'list', total: 0, hasMore: false, items: [] }) };
      }
      if (String(url).startsWith('/api/search')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, totalHits: 0, results: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.ViewerKit = {
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    syncUrlParams: () => {},
    getUrlParams: () => new URLSearchParams(),
    preloadRoots: async () => [],
    readUrlParams: () => ({}),
    initThemeToggle: () => ({ applyTheme: () => {}, setTheme: () => {} }),
    initSidebarToggle: () => ({ apply: () => {} }),
    initSplitResizer: () => {},
    initReaderControls: () => ({ apply: () => {} }),
    clearFindMarks: () => {},
    renderMarkdownHtml: s => ({ html: String(s ?? ''), headings: [] }),
    createFileWorkbench: () => ({ loadRoots: async () => {}, openFile: async () => {}, closeSplit: () => {}, setFilter: () => {}, setRoot: async () => {}, setTheme: () => {}, applyI18n: () => {} }),
    createFileBrowser: () => ({ loadRoots: async () => {}, openFile: async () => {} }),
    renderMarkdownHtml: s => ({ html: String(s ?? ''), headings: [] }),
    configure: () => {},
  };

  vm.createContext(sandbox);
  vm.runInContext(i18nSrc, sandbox);
  vm.runInContext(appSrc, sandbox);

  // All bootstrap fetches resolve in memory; flush their continuations.
  await new Promise(resolve => setImmediate(resolve));
  return { elementsById, fetchCalls };
}

test('BUG-14: Running panel filters by single source, hides on 0 matches, and preserves global polling, All Sources, Starred, and source counts', async () => {
  const { elementsById, fetchCalls } = await bootViewer();
  const panel = elementsById.get('activeTasksPanel');
  const listEl = elementsById.get('activeTasksList');
  const titleEl = elementsById.get('activeTasksTitle');
  const sourceBar = elementsById.get('sourceBar');

  // Initial activeSource is 't3': Running must show ONLY t3-run-1 (1 task)
  assert.equal(elementsById.get('toast')?.textContent || '', '', 'bootstrap must not error');
  assert.equal(panel.classList.contains('vk-hidden'), false, 'T3 should show Running panel');
  assert.match(listEl.innerHTML, /t3-run-1/);
  assert.doesNotMatch(listEl.innerHTML, /cl-run-1/, 'T3 view must NOT show Claude active task');
  assert.match(titleEl.textContent, /1/);

  // Global source bar counts must still show ⚡2 on All Sources, ⚡1 on T3, ⚡1 on Claude
  assert.match(sourceBar.innerHTML, /data-src="__all__"[^>]*>.*?⚡2/);
  assert.match(sourceBar.innerHTML, /data-src="t3"[^>]*>T3 Code \(5\) <span[^>]*>⚡1/);
  assert.match(sourceBar.innerHTML, /data-src="claude"[^>]*>Claude \(2\) <span[^>]*>⚡1/);

  // Click DSH source pill -> no matching active tasks -> panel MUST hide!
  const dshPill = sourceBar.querySelectorAll('.src-pill').find(p => p.dataset.src === 'dsh');
  assert.ok(dshPill);
  await dshPill.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(panel.classList.contains('vk-hidden'), true, 'DSH with 0 active tasks must hide Running panel');
  assert.equal(listEl.innerHTML, '');

  // Click T3 source pill -> panel reappears with ONLY t3-run-1
  const t3Pill = sourceBar.querySelectorAll('.src-pill').find(p => p.dataset.src === 't3');
  await t3Pill.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(panel.classList.contains('vk-hidden'), false, 'Switching back to T3 must show Running panel');
  assert.match(listEl.innerHTML, /t3-run-1/);
  assert.doesNotMatch(listEl.innerHTML, /cl-run-1/);

  // Click All Sources (__all__) -> panel shows ALL 2 tasks
  const allPill = sourceBar.querySelectorAll('.src-pill').find(p => p.dataset.src === '__all__');
  await allPill.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(panel.classList.contains('vk-hidden'), false, 'All Sources must show Running panel');
  assert.match(listEl.innerHTML, /t3-run-1/);
  assert.match(listEl.innerHTML, /cl-run-1/);
  assert.match(titleEl.textContent, /2/);

  // Click Starred (__starred__) -> panel shows ALL 2 tasks (global semantics)
  assert.doesNotMatch(sourceBar.innerHTML, /__starred__/);
  const starPill = elementsById.get('sideFavorites').querySelectorAll('.src-pill').find(p => p.dataset.src === '__starred__');
  await starPill.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(panel.classList.contains('vk-hidden'), false, 'Starred must preserve global Running panel');
  assert.match(listEl.innerHTML, /t3-run-1/);
  assert.match(listEl.innerHTML, /cl-run-1/);

  // Verify global polling URL was /api/active-tasks without source filter
  assert.ok(fetchCalls.includes('/api/active-tasks'), 'Global /api/active-tasks polling must be preserved');
});

test('BUG-14: Add-on and MCP tabs show the global Running panel', async () => {
  for (const [tab, mcpConfigured] of [['__addon__', false], ['__mcp__', true]]) {
    const { elementsById } = await bootViewer({ mcpConfigured });
    const sourceBar = elementsById.get('sourceBar');
    const panel = elementsById.get('activeTasksPanel');
    const listEl = elementsById.get('activeTasksList');
    const pill = id => sourceBar.querySelectorAll('.src-pill').find(p => p.dataset.src === id);
    await pill('dsh').click();
    assert.equal(panel.classList.contains('vk-hidden'), true, 'DSH has no running tasks');
    assert.equal(pill(tab), undefined);
    const searchMcp = elementsById.get('searchMcp');
    const action = searchMcp.querySelectorAll('.src-pill').find(p => p.dataset.src === tab);
    assert.ok(action, `Expected the ${tab} tab`);
    await action.click();
    assert.match(searchMcp.innerHTML, new RegExp(`class="src-pill [^"]*\\bactive" data-src="${tab}"`));
    assert.equal(panel.classList.contains('vk-hidden'), false, `${tab} must show the global Running panel`);
    assert.match(listEl.innerHTML, /t3-run-1/);
    assert.match(listEl.innerHTML, /cl-run-1/);
    assert.match(elementsById.get('activeTasksTitle').textContent, /2/);
  }
});
