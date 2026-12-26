import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { McpStdioBridge } from '../lib/mcp/bridge.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function createSpaHarness({ initialLang = 'en-US', fetchImpl }) {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const elementsById = new Map();
  const timers = [];
  const docListeners = new Map();

  function makeClassList(el) {
    const sync = set => {
      el.className = [...set].join(' ');
    };
    const parse = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
    return {
      add(...cls) {
        const s = parse();
        for (const c of cls) if (c) s.add(c);
        sync(s);
      },
      remove(...cls) {
        const s = parse();
        for (const c of cls) s.delete(c);
        sync(s);
      },
      contains(c) {
        return parse().has(c);
      },
      toggle(c, force) {
        const s = parse();
        const shouldHave = force === undefined ? !s.has(c) : Boolean(force);
        if (shouldHave) s.add(c);
        else s.delete(c);
        sync(s);
        return shouldHave;
      },
    };
  }

  function createElement(tag = 'div', initialId = '') {
    const listeners = new Map();
    const children = [];
    let html = '';
    let currentId = initialId;
    const el = {
      tagName: String(tag).toUpperCase(),
      get id() {
        return currentId;
      },
      set id(v) {
        if (currentId && elementsById.get(currentId) === el) elementsById.delete(currentId);
        currentId = String(v || '');
        if (currentId) elementsById.set(currentId, el);
      },
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      title: '',
      placeholder: '',
      scrollTop: 0,
      isConnected: true,
      dataset: {},
      style: { display: '', setProperty() {} },
      attributes: new Map(),
      options: Array.from({ length: 8 }, () => ({ textContent: '', value: '', disabled: false })),
      children,
      contains(target) {
        return target === el || children.includes(target);
      },
      get innerHTML() {
        return html;
      },
      set innerHTML(v) {
        html = String(v || '');
        children.length = 0;
        const tagRe = /<(div|button|span|input|article|section|tr|h3|h4)\b([^>]*)>/gi;
        let m;
        while ((m = tagRe.exec(html))) {
          const attrs = m[2] || '';
          const idM = attrs.match(/\bid="([^"]+)"/);
          const clsM = attrs.match(/\bclass="([^"]+)"/);
          const child = createElement(m[1], idM ? idM[1] : '');
          if (clsM) {
            child.className = clsM[1];
            child.classList = makeClassList(child);
          }
          for (const dm of attrs.matchAll(/\bdata-([a-z0-9-]+)="([^"]*)"/gi)) {
            const camel = dm[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            child.dataset[camel] = dm[2];
          }
          if (/\bchecked\b/i.test(attrs)) child.checked = true;
          children.push(child);
        }
      },
      setAttribute(k, v) {
        el.attributes.set(k, String(v));
      },
      getAttribute(k) {
        return el.attributes.get(k) ?? null;
      },
      appendChild(ch) {
        if (ch?.id) elementsById.set(ch.id, ch);
        children.push(ch);
        return ch;
      },
      remove() {
        el.isConnected = false;
        if (currentId && elementsById.get(currentId) === el) elementsById.delete(currentId);
      },
      focus() {},
      select() {},
      scrollIntoView() {},
      normalize() {},
      closest() {
        return null;
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent(evName, detail = {}) {
        const evt = { preventDefault() {}, stopPropagation() {}, target: el, button: 0, ...detail };
        if (evName === 'click' && typeof el.onclick === 'function') el.onclick(evt);
        if (evName === 'change' && typeof el.onchange === 'function') el.onchange(evt);
        for (const fn of listeners.get(evName) || []) fn(evt);
      },
      click() {
        el.dispatchEvent('click');
      },
      querySelector(sel) {
        if (sel.startsWith('#')) {
          const tid = sel.slice(1);
          return children.find(c => c.id === tid) || elementsById.get(tid) || createElement('div', tid);
        }
        if (sel.startsWith('option[value=')) return { disabled: false };
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '.src-pill') return children.filter(c => c.dataset.src !== undefined);
        if (sel === '.pill') return children.filter(c => c.dataset.grp !== undefined);
        if (sel === '.item' || sel === '#list .item') {
          return (elementsById.get('list')?.children || []).filter(c => c.classList.contains('item'));
        }
        if (sel === '[data-active-task-id]') return children.filter(c => c.dataset.activeTaskId !== undefined);
        return [];
      },
    };
    el.classList = makeClassList(el);
    if (currentId) elementsById.set(currentId, el);
    return el;
  }

  for (const m of indexHtml.matchAll(/\bid="([^"]+)"/g)) {
    const id = m[1];
    const el = createElement('div', id);
    const tagMatch = indexHtml.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`));
    if (tagMatch && /\bvk-hidden\b/.test(tagMatch[0])) {
      el.classList.add('vk-hidden');
    }
  }
  elementsById.get('mcpMode').value = 'hybrid';
  elementsById.get('mcpScope').value = 'curated';

  const storage = new Map();
  const doc = {
    hidden: false,
    documentElement: { lang: 'en', setAttribute() {}, style: { setProperty() {} } },
    body: createElement('body'),
    getElementById: id => elementsById.get(id) || null,
    createElement: tag => createElement(tag),
    querySelectorAll: sel => {
      if (sel === '.side-tab') return [elementsById.get('tabSessions'), elementsById.get('tabFiles')].filter(Boolean);
      if (sel === '#list .item') return (elementsById.get('list')?.children || []).filter(c => c.classList.contains('item'));
      return [];
    },
    addEventListener(ev, fn) {
      if (!docListeners.has(ev)) docListeners.set(ev, []);
      docListeners.get(ev).push(fn);
    },
    dispatchEvent(evName) {
      for (const fn of docListeners.get(evName) || []) fn({ target: doc });
    },
  };

  const ctx = {
    window: null,
    document: doc,
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    sessionStorage: { getItem: () => null, setItem() {} },
    navigator: { language: initialLang, clipboard: { writeText() {} } },
    location: { search: '', pathname: '/', hash: '', href: '' },
    history: { replaceState() {} },
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    marked: { parse: s => `<p>${s}</p>` },
    DOMPurify: { sanitize: s => s },
    hljs: { highlightElement() {}, getLanguage: () => null },
    setTimeout: (fn, ms) => {
      const h = { fn, ms: Number(ms) || 0, cleared: false, fired: false, unref() { return h; } };
      timers.push(h);
      return h;
    },
    clearTimeout: h => {
      if (h && typeof h === 'object') h.cleared = true;
    },
    setInterval: () => ({ unref() {} }),
    clearInterval() {},
    console,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.window.addEventListener = () => {};

  for (const rel of ['public/i18n.js', 'public/file-viewer.js', 'public/app.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
  }

  return { ctx, doc, elementsById, timers, storage };
}

test('D1: Status modal deduplicates identical source warnings, renders dedicated #aavStatusMcpSec section, shows MCP Disconnected badge when lastError is set, and refreshes open modal on language toggle', async () => {
  let healthPayload = {
    ok: true,
    version: '0.3.1',
    sqliteFts5: { ok: true, sqlite: true, fts5: true, error: null },
    localIndex: {
      enabled: true,
      available: true,
      fts5Supported: true,
      indexedDocs: 42,
      lastSyncAt: '2026-12-02T12:00:00.000Z',
      degradedReason: null,
      sources: {
        markdown: {
          synced: 10,
          deleted: 0,
          skipped: 1,
          total: 10,
          lastSyncAt: '2026-12-02T12:00:00.000Z',
          recentErrors: ['Skipped oversized index entry'],
        },
      },
    },
    sources: [
      { ok: true, id: 'markdown', label: 'Markdown Archives', available: true, count: 10, recentErrors: ['Skipped malformed frontmatter'] },
      {
        ok: false,
        id: 'claude',
        label: 'Claude Code',
        available: false,
        count: 0,
        error: 'Configured source directory unavailable (ENOENT): <source-dir>',
        skippedCount: 1,
        recentErrors: ['Configured source directory unavailable (ENOENT): <source-dir>'],
      },
    ],
    mcp: {
      configured: true,
      ready: false,
      transport: 'stdio',
      profile: 'pack-hybrid',
      profileLabel: 'pack Hybrid Search',
      capabilities: { hybrid: true, semantic: true, docs: true, code: true, workspace: true },
      toolsListSupported: true,
      discoveredTools: [],
      allowedTools: ['search_gitorca_hybrid'],
      lastError: 'MCP bridge exited (code=255): Connection timed out',
      onboardingCandidatesCount: 0,
    },
  };

  const spa = createSpaHarness({
    initialLang: 'en-US',
    fetchImpl: async url => {
      const u = String(url);
      if (u === '/api/health') return { status: 200, ok: true, json: async () => healthPayload };
      if (u === '/api/sources') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            sources: [{ id: 'markdown', label: 'Markdown Archives', capabilities: { fts: true, regex: true, groups: true, exportMd: true } }],
          }),
        };
      }
      if (u === '/api/fs/roots') return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
      if (u === '/api/sources/markdown/groups') return { status: 200, ok: true, json: async () => ({ ok: true, items: [] }) };
      if (u.startsWith('/api/sources/markdown/sessions?')) {
        return { status: 200, ok: true, json: async () => ({ ok: true, mode: 'list', engine: 'fs', offset: 0, limit: 150, total: 10, hasMore: false, items: [] }) };
      }
      throw new Error(`Unexpected fetch in D1 test: ${u}`);
    },
  });
  await new Promise(r => setTimeout(r, 25));

  const badge = spa.elementsById.get('healthBadge');
  assert.equal(badge.classList.contains('warn'), true);
  assert.match(badge.textContent, /MCP Disconnected/, 'healthBadge must distinguish MCP Disconnected when lastError is present');
  assert.doesNotMatch(badge.textContent, /MCP Standby/);

  // Open status modal
  badge.click();
  await new Promise(r => setTimeout(r, 25));

  const bodyEl = spa.elementsById.get('aavStatusBody');
  assert.ok(bodyEl, '#aavStatusBody must be mounted when clicking #healthBadge');
  const htmlEn = bodyEl.innerHTML;

  // 1) Duplicate [claude] ENOENT warning must appear ONCE, not twice
  const claudeMatches = [...htmlEn.matchAll(/\[claude\] Configured source directory unavailable \(ENOENT\): &lt;source-dir&gt;/g)];
  assert.equal(claudeMatches.length, 1, 'identical s.error and s.recentErrors[0] must be deduplicated to 1 warning entry');
  // Distinct warnings across source vs index must remain intact
  assert.match(htmlEn, /\[markdown\] Skipped malformed frontmatter/);
  assert.match(htmlEn, /\[index:markdown\] Skipped oversized index entry/);

  // 2) Dedicated MCP diagnostics section must be rendered
  assert.match(htmlEn, /id="aavStatusMcpSec"/, 'status modal must include dedicated #aavStatusMcpSec section');
  assert.match(htmlEn, /MCP Search Add-on/);
  assert.match(htmlEn, /Disconnected \/ Error/);
  assert.match(htmlEn, /pack Hybrid Search \(stdio\)/);
  assert.match(htmlEn, /MCP bridge exited \(code=255\): Connection timed out/);

  // 3) Toggling language while status modal is open updates modal and badge live
  spa.elementsById.get('btnLang').click();
  await new Promise(r => setTimeout(r, 20));
  assert.match(badge.textContent, /MCP 断连/);
  assert.match(bodyEl.innerHTML, /MCP 增强检索插件/);
  assert.match(bodyEl.innerHTML, /连接异常/);

  // 4) Unconfigured MCP shows standalone local mode hint inside #aavStatusMcpSec
  healthPayload = {
    ...healthPayload,
    sources: [{ ok: true, id: 'markdown', label: 'Markdown Archives', available: true, count: 10 }],
    localIndex: { ...healthPayload.localIndex, sources: {} },
    mcp: { configured: false, ready: false, transport: 'stdio', discoveredTools: [], lastError: null },
  };
  spa.elementsById.get('aavStatusRefresh').click();
  await new Promise(r => setTimeout(r, 20));
  assert.match(bodyEl.innerHTML, /未配置（独立本地模式）/);
});

test('D2: Startup/reload MCP Standby bounded auto-refresh ([1500, 3000, 6000]ms) and live MCP action health sync without steady-state polling overhead', async () => {
  let healthCalls = 0;
  let mcpSearchOk = true;
  let healthState = {
    ok: true,
    version: '0.3.1',
    sources: [{ ok: true, id: 'markdown', label: 'Markdown Archives', available: true, count: 5 }],
    mcp: {
      configured: true,
      ready: false,
      transport: 'stdio',
      profile: 'pack-hybrid',
      profileLabel: 'pack Hybrid',
      capabilities: { hybrid: true, semantic: true, docs: true, code: true, workspace: true },
      toolsListSupported: true,
      discoveredTools: [],
      allowedTools: ['search_gitorca_hybrid'],
      lastError: null,
      onboardingCandidatesCount: 0,
    },
  };

  const spa = createSpaHarness({
    initialLang: 'en-US',
    fetchImpl: async url => {
      const u = String(url);
      if (u === '/api/health') {
        healthCalls++;
        return { status: 200, ok: true, json: async () => healthState };
      }
      if (u === '/api/admin/reload') {
        return { status: 200, ok: true, json: async () => ({ ...healthState, reloaded: true }) };
      }
      if (u === '/api/sources') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            ok: true,
            sources: [{ id: 'markdown', label: 'Markdown Archives', capabilities: { fts: true, regex: true, groups: true, exportMd: true } }],
          }),
        };
      }
      if (u === '/api/fs/roots') return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
      if (u === '/api/sources/markdown/groups') return { status: 200, ok: true, json: async () => ({ ok: true, items: [] }) };
      if (u.startsWith('/api/sources/markdown/sessions?')) {
        return { status: 200, ok: true, json: async () => ({ ok: true, mode: 'list', engine: 'fs', offset: 0, limit: 150, total: 5, hasMore: false, items: [] }) };
      }
      if (u.startsWith('/api/mcp/search?')) {
        if (!mcpSearchOk) {
          return { status: 502, ok: false, json: async () => ({ ok: false, error: 'MCP bridge exited (code=255)' }) };
        }
        return {
          status: 200,
          ok: true,
          json: async () => ({ ok: true, toolName: 'search_gitorca_hybrid', elapsedMs: 18, hits: [{ repo: 'org/docs', path: 'README.md', title: 'README.md', snippet: 'ok' }] }),
        };
      }
      throw new Error(`Unexpected fetch in D2 test: ${u}`);
    },
  });
  await new Promise(r => setTimeout(r, 25));

  const badge = spa.elementsById.get('healthBadge');
  assert.equal(healthCalls, 1);
  assert.match(badge.textContent, /MCP Standby/);

  const activeStandbyTimers = () => spa.timers.filter(t => !t.cleared && !t.fired && t.ms >= 1500 && t.ms !== 3800);
  assert.equal(activeStandbyTimers().length, 1, 'bootstrap must schedule 1 bounded standby poll (>=1500ms) when mcp.configured && !mcp.ready');
  assert.equal(activeStandbyTimers()[0].ms, 1500);

  // Attempt #1 fires while backend SSH handshake is still in progress -> schedules attempt #2 (3000ms)
  const t1 = activeStandbyTimers()[0];
  t1.fired = true;
  await t1.fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(healthCalls, 2);
  assert.match(badge.textContent, /MCP Standby/);
  assert.equal(activeStandbyTimers().length, 1);
  assert.equal(activeStandbyTimers()[0].ms, 3000);

  // Attempt #2 fires after backend SSH handshake succeeds -> flips badge to MCP Online and stops polling
  healthState = {
    ...healthState,
    mcp: { ...healthState.mcp, ready: true, discoveredTools: ['search_gitorca_hybrid'] },
  };
  const t2 = activeStandbyTimers()[0];
  t2.fired = true;
  await t2.fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(healthCalls, 3);
  assert.match(badge.textContent, /MCP Online/);
  assert.equal(badge.classList.contains('ok'), true);
  assert.equal(activeStandbyTimers().length, 0, 'standby polling must stop immediately once mcp.ready becomes true');

  // Hot reload when MCP is back in standby must cap retries strictly at 3 ([1500, 3000, 6000])
  healthState = { ...healthState, mcp: { ...healthState.mcp, ready: false, discoveredTools: [] } };
  spa.elementsById.get('btnReload').click();
  await new Promise(r => setTimeout(r, 25));
  assert.match(badge.textContent, /MCP Standby/);
  for (const expectedDelay of [1500, 3000, 6000]) {
    const pending = activeStandbyTimers();
    assert.equal(pending.length, 1, `expected standby poll at ${expectedDelay}ms`);
    assert.equal(pending[0].ms, expectedDelay);
    pending[0].fired = true;
    await pending[0].fn();
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(activeStandbyTimers().length, 0, 'standby polling must halt after 3 bounded attempts');

  // Visibility hidden cancels pending standby timer, visible re-schedules when still not ready
  spa.doc.hidden = true;
  spa.doc.dispatchEvent('visibilitychange');
  spa.doc.hidden = false;
  spa.doc.dispatchEvent('visibilitychange');
  assert.equal(activeStandbyTimers().length, 1);
  activeStandbyTimers()[0].cleared = true;

  // Live MCP search succeeding while state.health.mcp.ready === false immediately refreshes badge to MCP Online
  const callsBeforeRecoverSearch = healthCalls;
  healthState = { ...healthState, mcp: { ...healthState.mcp, ready: true, lastError: null } };
  assert.ok(spa.elementsById.has('searchMcp'));
  const mcpPill = spa.elementsById.get('searchMcp').querySelectorAll('.src-pill').find(p => p.dataset.src === '__mcp__');
  assert.ok(mcpPill, 'MCP source pill must exist');
  mcpPill.click();
  await new Promise(r => setTimeout(r, 15));
  spa.elementsById.get('q').value = 'archive';
  spa.elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(healthCalls, callsBeforeRecoverSearch + 1, 'MCP search succeeding from standby must refresh /api/health');
  assert.match(badge.textContent, /MCP Online/);

  // Healthy steady-state MCP search must NOT trigger redundant /api/health requests
  const callsSteady = healthCalls;
  spa.elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(healthCalls, callsSteady, 'healthy MCP search must incur zero extra /api/health calls');

  // Mid-session MCP search failure while state.health.mcp.ready === true immediately syncs Disconnected state
  mcpSearchOk = false;
  healthState = {
    ...healthState,
    mcp: { ...healthState.mcp, ready: false, lastError: 'MCP bridge exited (code=255)' },
  };
  spa.elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(healthCalls, callsSteady + 1, 'failed MCP search while marked ready must refresh /api/health');
  assert.match(badge.textContent, /MCP Disconnected/);
});

test('D3: McpStdioBridge cold-start exit/timeout auto-reconnects, protocol initialize rejection fails fast without respawn loop, and manual ensureConnected re-arms exhausted retries', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p-mcp-status-d3-'));
  const bridges = [];
  t.after(() => {
    for (const b of bridges) b.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const helperScript = path.join(tmp, 'mock-cold-mcp.mjs');
  fs.writeFileSync(
    helperScript,
    `
    import fs from 'node:fs';
    const [countFile, modeFile] = process.argv.slice(2);
    const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
    fs.writeFileSync(countFile, String(n));
    const modes = fs.readFileSync(modeFile, 'utf8').trim().split(',');
    const behavior = modes[Math.min(n - 1, modes.length - 1)];

    if (behavior === 'exit255') {
      process.stderr.write('ssh: connect to host timed out\\n');
      process.exit(255);
    }
    if (behavior === 'hang') {
      setInterval(() => {}, 1000);
    } else {
      let buf = '';
      process.stdin.setEncoding('utf8').on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            if (behavior === 'reject') {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32600, message: 'Protocol mismatch' }
              }) + '\\n');
            } else {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } }
              }) + '\\n');
            }
          } else if (msg.method === 'tools/list') {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools: [{ name: 'search_docs', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }] }
            }) + '\\n');
          }
        }
      });
    }
    `,
    'utf8',
  );

  async function waitForReady(bridge, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (bridge.ready && bridge.lastError === null) return true;
      await new Promise(r => setTimeout(r, 20));
    }
    return false;
  }

  // 3a) Cold-start exit 255 before _everReady -> background auto-reconnect brings bridge online
  const countA = path.join(tmp, 'count-a.txt');
  const modeA = path.join(tmp, 'mode-a.txt');
  fs.writeFileSync(modeA, 'exit255,ok', 'utf8');
  const bridgeA = new McpStdioBridge({
    command: process.execPath,
    args: [helperScript, countA, modeA],
    autoReconnect: true,
    reconnectDelaysMs: [35, 70],
  });
  bridges.push(bridgeA);
  await assert.rejects(() => bridgeA.ensureConnected(), /MCP bridge exited \(code=255\)/);
  assert.equal(await waitForReady(bridgeA), true, 'cold-start exit 255 must auto-reconnect in background without _everReady');
  assert.equal(Number(fs.readFileSync(countA, 'utf8')), 2);
  bridgeA.close();

  // 3b) Cold-start handshake timeout before _everReady -> tears down hung process & auto-reconnects
  const countB = path.join(tmp, 'count-b.txt');
  const modeB = path.join(tmp, 'mode-b.txt');
  fs.writeFileSync(modeB, 'hang,ok', 'utf8');
  const bridgeB = new McpStdioBridge({
    command: process.execPath,
    args: [helperScript, countB, modeB],
    autoReconnect: true,
    handshakeTimeoutMs: 800,
    reconnectDelaysMs: [35, 70],
  });
  bridges.push(bridgeB);
  await assert.rejects(() => bridgeB.ensureConnected(), /MCP initialize timeout/);
  assert.equal(await waitForReady(bridgeB, 4000), true, 'cold-start handshake timeout must auto-reconnect in background');
  assert.equal(Number(fs.readFileSync(countB, 'utf8')), 2);
  bridgeB.close();

  // 3c) Explicit JSON-RPC initialize rejection must fail fast with ZERO background respawns
  const countC = path.join(tmp, 'count-c.txt');
  const modeC = path.join(tmp, 'mode-c.txt');
  fs.writeFileSync(modeC, 'reject,ok', 'utf8');
  const bridgeC = new McpStdioBridge({
    command: process.execPath,
    args: [helperScript, countC, modeC],
    autoReconnect: true,
    reconnectDelaysMs: [25, 25],
  });
  bridges.push(bridgeC);
  await assert.rejects(() => bridgeC.ensureConnected(), /MCP initialize rejected: Protocol mismatch/);
  await new Promise(r => setTimeout(r, 90));
  assert.equal(Number(fs.readFileSync(countC, 'utf8')), 1, 'protocol initialize rejection must NOT trigger background reconnect');
  assert.equal(bridgeC.ready, false);
  bridgeC.close();

  // 3d) Exhausting maxReconnectAttempts halts background retries, and explicit manual ensureConnected() re-arms auto-reconnect
  const countD = path.join(tmp, 'count-d.txt');
  const modeD = path.join(tmp, 'mode-d.txt');
  // Spawns 1 (initial), 2 (retry #1), 3 (retry #2) exit 255 -> stops at 3.
  // Then manual ensureConnected() spawns #4 (exit 255) -> re-armed retry spawns #5 (ok)!
  fs.writeFileSync(modeD, 'exit255,exit255,exit255,exit255,ok', 'utf8');
  const bridgeD = new McpStdioBridge({
    command: process.execPath,
    args: [helperScript, countD, modeD],
    autoReconnect: true,
    maxReconnectAttempts: 2,
    reconnectDelaysMs: [25, 25],
  });
  bridges.push(bridgeD);
  await assert.rejects(() => bridgeD.ensureConnected(), /MCP bridge exited/);
  const drainDeadline = Date.now() + 5000;
  while ((bridgeD.connecting || bridgeD._reconnectTimer) && Date.now() < drainDeadline) {
    await new Promise(r => setTimeout(r, 20));
  }
  await new Promise(r => setTimeout(r, process.platform === 'win32' ? 220 : 80));
  assert.equal(Number(fs.readFileSync(countD, 'utf8')), 3, 'background reconnect must stop after maxReconnectAttempts=2');
  assert.equal(bridgeD.ready, false);

  await assert.rejects(() => bridgeD.ensureConnected(), /MCP bridge exited/);
  assert.equal(await waitForReady(bridgeD), true, 'manual ensureConnected() must re-arm background auto-reconnect');
  assert.equal(Number(fs.readFileSync(countD, 'utf8')), 5);
  bridgeD.close();
});
