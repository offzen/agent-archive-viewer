import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const FILE_VIEWER_SRC = fs.readFileSync(new URL('../public/file-viewer.js', import.meta.url), 'utf8');
const APP_SRC = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const I18N_SRC = fs.readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');

function createMiniDom() {
  class MiniClassList {
    constructor(el) { this.el = el; }
    _get() {
      return new Set((this.el.attrs.get('class') || '').split(/\s+/).filter(Boolean));
    }
    _set(set) {
      if (set.size) this.el.attrs.set('class', [...set].join(' '));
      else this.el.attrs.delete('class');
    }
    add(...names) { const s = this._get(); for (const n of names) s.add(n); this._set(s); }
    remove(...names) { const s = this._get(); for (const n of names) s.delete(n); this._set(s); }
    contains(name) { return this._get().has(name); }
  }

  class MiniNode {
    constructor(nodeType, nodeValue = '') {
      this.nodeType = nodeType;
      this.nodeValue = nodeValue;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const grand of [...child.childNodes]) this.appendChild(grand);
        child.childNodes = [];
        return child;
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    replaceChild(newChild, oldChild) {
      const idx = this.childNodes.indexOf(oldChild);
      if (idx < 0) throw new Error('oldChild not found');
      const items = newChild.nodeType === 11 ? [...newChild.childNodes] : [newChild];
      if (newChild.nodeType === 11) newChild.childNodes = [];
      for (const item of items) item.parentNode = this;
      this.childNodes.splice(idx, 1, ...items);
      oldChild.parentNode = null;
      return oldChild;
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName) {
      super(1, '');
      this.tagName = String(tagName || 'div').toUpperCase();
      this.attrs = new Map();
      this.dataset = new Proxy({}, {
        get: (_t, prop) => this.attrs.get('data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase())),
        set: (_t, prop, val) => {
          this.attrs.set('data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase()), String(val));
          return true;
        },
      });
      this.classList = new MiniClassList(this);
      this.listeners = new Map();
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    get textContent() {
      return this.childNodes.map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    }
    set textContent(val) {
      this.childNodes = [];
      if (val !== '' && val !== null && val !== undefined) {
        this.appendChild(new MiniNode(3, String(val)));
      }
    }
    closest(selector) {
      const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
      let cur = this;
      while (cur && cur.nodeType === 1) {
        for (const sel of parts) {
          if (matchesSimple(cur, sel)) return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
      const out = [];
      const walk = node => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (parts.some(sel => matchesSimple(child, sel))) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchClick(target) {
      let prevented = false;
      const ev = { target, preventDefault() { prevented = true; } };
      for (const fn of this.listeners.get('click') || []) fn(ev);
      return prevented;
    }
    get innerHTML() {
      return this.childNodes.map(serialize).join('');
    }
    set innerHTML(html) {
      this.childNodes = [];
      if (html) this.appendChild(new MiniNode(3, String(html)));
    }
  }

  function matchesSimple(el, sel) {
    const clsMatch = sel.match(/^([a-z0-9]+)?\.([a-zA-Z0-9_-]+)$/);
    if (clsMatch) {
      return (!clsMatch[1] || el.tagName === clsMatch[1].toUpperCase()) && el.classList.contains(clsMatch[2]);
    }
    const attrMatch = sel.match(/^([a-z0-9]+)\[([a-zA-Z0-9_-]+)\]$/);
    if (attrMatch) {
      return el.tagName === attrMatch[1].toUpperCase() && el.attrs.has(attrMatch[2]);
    }
    return el.tagName === sel.toUpperCase();
  }

  function serialize(node) {
    if (node.nodeType === 3) return node.nodeValue;
    const tag = node.tagName.toLowerCase();
    const attrs = [...node.attrs.entries()].map(([k, v]) => ` ${k}="${v.replace(/"/g, '&quot;')}"`).join('');
    return `<${tag}${attrs}>${node.childNodes.map(serialize).join('')}</${tag}>`;
  }

  const document = {
    documentElement: { setAttribute() {}, style: { setProperty() {} } },
    getElementById() { return null; },
    addEventListener() {},
    createElement(tag) { return new MiniElement(tag); },
    createTextNode(text) { return new MiniNode(3, text); },
    createDocumentFragment() { return new MiniNode(11, ''); },
    createTreeWalker(root, whatToShow) {
      const flat = [];
      const walk = node => {
        for (const child of node.childNodes) {
          if (whatToShow === 4 && child.nodeType === 3) flat.push(child);
          if (child.nodeType === 1) walk(child);
        }
      };
      walk(root);
      let idx = 0;
      return { nextNode: () => (idx < flat.length ? flat[idx++] : null) };
    },
  };

  return { document, MiniElement, MiniNode };
}

function loadViewerKit({ markedParse, sanitize, clipboardWrites = [] } = {}) {
  const { document, MiniElement, MiniNode } = createMiniDom();
  const ctx = {
    window: {
      location: { search: '', pathname: '/' },
      history: { replaceState() {} },
      addEventListener() {},
      marked: markedParse ? { parse: markedParse } : undefined,
      DOMPurify: sanitize ? { sanitize } : undefined,
    },
    document,
    NodeFilter: { SHOW_TEXT: 4 },
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: { clipboard: { writeText: val => clipboardWrites.push(String(val)) } },
    URLSearchParams,
    console,
  };
  ctx.globalThis = ctx;
  ctx.window.document = document;
  vm.runInNewContext(FILE_VIEWER_SRC, ctx);
  return { VK: ctx.window.ViewerKit, document, MiniElement, MiniNode };
}

test('parseSessionLink supports T3 UUID/mcp:launch/delegated-task, DSH schemes, and in-app deep links', () => {
  const { VK } = loadViewerKit();
  assert.equal(typeof VK.parseSessionLink, 'function');

  const plain = obj => (obj ? { source: obj.source, id: obj.id } : obj);

  // T3 UUID
  assert.deepEqual(
    plain(VK.parseSessionLink('t3-thread://v2/env-1/11111111-2222-4333-8444-555555555555')),
    { source: 't3', id: '11111111-2222-4333-8444-555555555555' },
  );
  // T3 mcp:launch:<hex>
  assert.deepEqual(
    plain(VK.parseSessionLink('t3-thread://v2/6a8925b2-395c-4e9d-8ff5-a294207e2a10/mcp:launch:42c9dd95a2b3c4d5')),
    { source: 't3', id: 'mcp:launch:42c9dd95a2b3c4d5' },
  );
  // T3 percent-encoded mcp:launch
  assert.deepEqual(
    plain(VK.parseSessionLink('t3-thread://v2/env/mcp%3Alaunch%3Adeadbeef0123?tab=chat#top')),
    { source: 't3', id: 'mcp:launch:deadbeef0123' },
  );
  // T3 delegated-task
  assert.deepEqual(
    plain(VK.parseSessionLink('t3-thread://v2/env/delegated-task:abc-123_def')),
    { source: 't3', id: 'delegated-task:abc-123_def' },
  );
  // Backward-compatible parseThreadHref
  assert.equal(
    VK.parseThreadHref('t3-thread://v2/env/mcp:launch:42c9dd95a2b3c4d5'),
    'mcp:launch:42c9dd95a2b3c4d5',
  );
  assert.equal(
    VK.parseThreadHref('dsh-session://session-11111111-2222-4333-8444-555555555555'),
    null,
  );

  // DSH schemes
  assert.deepEqual(
    plain(VK.parseSessionLink('dsh-session://session-11111111-2222-4333-8444-555555555555')),
    { source: 'dsh', id: 'session-11111111-2222-4333-8444-555555555555' },
  );
  assert.deepEqual(
    plain(VK.parseSessionLink('dsh-session://abcdef1234567890')),
    { source: 'dsh', id: 'abcdef1234567890' },
  );
  assert.deepEqual(
    plain(VK.parseSessionLink('dsh://session/session-11111111-2222-4333-8444-555555555555')),
    { source: 'dsh', id: 'session-11111111-2222-4333-8444-555555555555' },
  );

  // Exact maximum ID lengths are accepted (256 for T3, 64 hex/hyphen chars for DSH after optional session-)
  const maxT3 = 'a'.repeat(256);
  assert.deepEqual(plain(VK.parseSessionLink('t3-thread://v2/env/' + maxT3)), { source: 't3', id: maxT3 });
  const maxT3Prefixed = 'mcp:launch:' + 'a'.repeat(245);
  assert.equal(maxT3Prefixed.length, 256);
  assert.deepEqual(plain(VK.parseSessionLink('t3-thread://v2/env/' + maxT3Prefixed)), { source: 't3', id: maxT3Prefixed });
  const maxDshPrefixed = 'session-' + 'a'.repeat(64);
  assert.deepEqual(plain(VK.parseSessionLink('dsh-session://' + maxDshPrefixed)), { source: 'dsh', id: maxDshPrefixed });
  const maxDshBare = 'a'.repeat(64);
  assert.deepEqual(plain(VK.parseSessionLink('dsh://session/' + maxDshBare)), { source: 'dsh', id: maxDshBare });

  // In-app relative deep links
  assert.deepEqual(
    plain(VK.parseSessionLink('/?src=dsh&sid=session-11111111-2222-4333-8444-555555555555')),
    { source: 'dsh', id: 'session-11111111-2222-4333-8444-555555555555' },
  );
  assert.deepEqual(
    plain(VK.parseSessionLink('/?src=t3&sid=mcp%3Alaunch%3Aabc123def456')),
    { source: 't3', id: 'mcp:launch:abc123def456' },
  );
});

test('parseSessionLink rejects XSS schemes, traversal, control chars, invalid DSH IDs, and oversized IDs', () => {
  const { VK } = loadViewerKit();
  assert.equal(typeof VK.parseSessionLink, 'function');

  const badInputs = [
    '',
    '   ',
    null,
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    't3-thread://v2/env/../../etc/passwd',
    't3-thread://v2/env/..%2F..%2Fetc%2Fpasswd',
    't3-thread://v2/env/foo..bar',
    't3-thread://v2/env/foo%00bar',
    't3-thread://v2/env/foo%0abar',
    't3-thread://v2/env/foo%20bar',
    't3-thread://v2/env/' + 'a'.repeat(257),
    't3-thread://v2/env/mcp:launch:' + 'a'.repeat(246),
    't3-thread://v2/env/mcp:launch:..',
    't3-thread://v2/env/mcp:launch:bad%2Fid',
    't3-thread://v2/env/mcp:launch:bad%5Cid',
    't3-thread://v2/env/mcp:launch:bad%20id',
    't3-thread://v2/env/delegated-task:..',
    't3-thread://v2/env/delegated-task:bad%2Fid',
    't3-thread://v2/env/%E0%A4%A',
    'dsh-session://short',
    'dsh-session://session-not-hex!!',
    'dsh-session://../../etc/passwd',
    'dsh-session://session-' + 'a'.repeat(65),
    'dsh-session://' + 'a'.repeat(65),
    'dsh://session/short',
    'dsh://session/session-not-hex!!',
    'dsh://session/../../etc/passwd',
    'dsh://session/' + 'a'.repeat(65),
    '/?src=claude&sid=11111111-2222-4333-8444-555555555555',
    '/?src=dsh&sid=invalid-id',
    'https://evil.example/?src=dsh&sid=session-11111111-2222-4333-8444-555555555555',
  ];

  for (const input of badInputs) {
    assert.equal(VK.parseSessionLink(input), null, `expected null for ${String(input)}`);
  }
});

test('renderMarkdownHtml allows data-vk-session-source in DOMPurify and linkifies bare session refs without clobbering owner/repo:path', () => {
  let capturedCfg = null;
  const { VK, document, MiniElement, MiniNode } = loadViewerKit({
    sanitize(html, cfg) {
      capturedCfg = cfg;
      return html;
    },
  });

  // Override container creation so renderMarkdownHtml runs linkifyTextNodes on real MiniElement trees
  const origCreate = document.createElement.bind(document);
  document.createElement = tag => {
    const el = origCreate(tag);
    if (tag === 'div') {
      Object.defineProperty(el, 'innerHTML', {
        get() { return MiniElement.prototype.__lookupGetter__('innerHTML').call(this); },
        set(val) {
          this.childNodes = [];
          const p = origCreate('p');
          p.appendChild(new MiniNode(3, val));
          this.appendChild(p);
          const pre = origCreate('pre');
          pre.appendChild(new MiniNode(3, 't3-thread://v2/env/11111111-2222-4333-8444-555555555555'));
          this.appendChild(pre);
        },
      });
    }
    return el;
  };

  const sample = 'See t3-thread://v2/env/mcp:launch:42c9dd95a2b3 and session-11111111-2222-4333-8444-555555555555 and org/repo:docs/PLAN.md.';
  const res = VK.renderMarkdownHtml(sample, { repositoryRefs: true });

  assert.ok(capturedCfg, 'DOMPurify should be invoked');
  assert.ok(
    capturedCfg.ADD_ATTR.includes('data-vk-session-source'),
    'ADD_ATTR must include data-vk-session-source',
  );
  assert.equal(capturedCfg.ALLOWED_URI_REGEXP.test('dsh-session://session-11111111-2222-4333-8444-555555555555'), true);
  assert.equal(capturedCfg.ALLOWED_URI_REGEXP.test('dsh://session/session-11111111-2222-4333-8444-555555555555'), true);

  assert.match(res.html, /data-vk-session-source="t3"/);
  assert.match(res.html, /data-vk-thread-id="mcp:launch:42c9dd95a2b3"/);
  assert.match(res.html, /data-vk-session-source="dsh"/);
  assert.match(res.html, /data-vk-thread-id="session-11111111-2222-4333-8444-555555555555"/);
  assert.match(res.html, /data-vk-ref="org\/repo:docs\/PLAN\.md"/);
  // Preformatted block must remain untouched (no <a> inside <pre>)
  assert.match(res.html, /<pre>t3-thread:\/\/v2\/env\/11111111-2222-4333-8444-555555555555<\/pre>/);
});

test('bindContainerInteractions routes session links with (id, source) and falls back to clipboard copy', async () => {
  const clipboardWrites = [];
  const { VK, document } = loadViewerKit({ clipboardWrites });
  const container = document.createElement('div');
  const link = document.createElement('a');
  link.classList.add('vk-thread-link');
  link.setAttribute('data-vk-thread-id', 'session-11111111-2222-4333-8444-555555555555');
  link.setAttribute('data-vk-session-source', 'dsh');
  container.appendChild(link);

  const calls = [];
  VK.bindContainerInteractions(container, null, null, {
    onOpenThread: (id, source) => calls.push({ id, source }),
  });

  const prevented = container.dispatchClick(link);
  assert.equal(prevented, true);
  assert.deepEqual(calls, [{ id: 'session-11111111-2222-4333-8444-555555555555', source: 'dsh' }]);

  // Without callback, copies ID to clipboard
  const container2 = document.createElement('div');
  const link2 = document.createElement('a');
  link2.classList.add('vk-thread-link');
  link2.setAttribute('data-vk-thread-id', 'mcp:launch:deadbeef1234');
  link2.setAttribute('data-vk-session-source', 't3');
  container2.appendChild(link2);
  const toasts = [];
  VK.bindContainerInteractions(container2, null, msg => toasts.push(msg), {});
  container2.dispatchClick(link2);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(clipboardWrites, ['mcp:launch:deadbeef1234']);
  assert.equal(toasts.length, 1);

  // Forged source or invalid ID at click boundary must be ignored (test separately)
  const forgedSrc = document.createElement('a');
  forgedSrc.classList.add('vk-thread-link');
  forgedSrc.setAttribute('data-vk-thread-id', '11111111-2222-4333-8444-555555555555');
  forgedSrc.setAttribute('data-vk-session-source', 'evil');
  container.appendChild(forgedSrc);
  container.dispatchClick(forgedSrc);
  assert.deepEqual(calls, [{ id: 'session-11111111-2222-4333-8444-555555555555', source: 'dsh' }]);

  const forgedId = document.createElement('a');
  forgedId.classList.add('vk-thread-link');
  forgedId.setAttribute('data-vk-thread-id', '../../etc/passwd');
  forgedId.setAttribute('data-vk-session-source', 't3');
  container.appendChild(forgedId);
  container.dispatchClick(forgedId);
  assert.deepEqual(calls, [{ id: 'session-11111111-2222-4333-8444-555555555555', source: 'dsh' }]);

  // Legacy link without data-vk-session-source defaults to t3
  const legacy = document.createElement('a');
  legacy.classList.add('vk-thread-link');
  legacy.setAttribute('data-vk-thread-id', '11111111-2222-4333-8444-555555555555');
  container.appendChild(legacy);
  container.dispatchClick(legacy);
  assert.deepEqual(calls, [
    { id: 'session-11111111-2222-4333-8444-555555555555', source: 'dsh' },
    { id: '11111111-2222-4333-8444-555555555555', source: 't3' },
  ]);
});

test('bare linkifier handles mixed-case T3 links, absolute paths, and avoids consuming DSH UUID prefixes of owner/repo:path', () => {
  const { VK, document, MiniElement, MiniNode } = loadViewerKit({ sanitize: html => html });
  const origCreate = document.createElement.bind(document);
  document.createElement = tag => {
    const el = origCreate(tag);
    if (tag === 'div') {
      Object.defineProperty(el, 'innerHTML', {
        get() { return MiniElement.prototype.__lookupGetter__('innerHTML').call(this); },
        set(val) {
          this.childNodes = [];
          const p = origCreate('p');
          p.appendChild(new MiniNode(3, val));
          this.appendChild(p);
        },
      });
    }
    return el;
  };

  const mixed = 'Check T3-THREAD://V2/env/mcp:launch:AbC123 and /opt/demo/app.js and session-11111111-2222-4333-8444-555555555555/repo:docs/PLAN.md';
  const res = VK.renderMarkdownHtml(mixed, { repositoryRefs: true });
  assert.match(res.html, /data-vk-session-source="t3"[^>]*>T3-THREAD:\/\/V2\/env\/mcp:launch:AbC123</);
  assert.match(res.html, /data-vk-path="\/opt\/demo\/app\.js"/);
  assert.match(res.html, /data-vk-ref="session-11111111-2222-4333-8444-555555555555\/repo:docs\/PLAN\.md"/);
  assert.doesNotMatch(res.html, /data-vk-session-source="dsh"/);
});

test('app.js wires viewer and parent links to session navigation', () => {
  assert.match(APP_SRC, /onOpenThread:\s*\(tid,\s*source(?:\s*=\s*'t3')?\)\s*=>\s*openLinkedSession\(source,\s*tid\)/);
  assert.match(APP_SRC, /openLinkedSession\('t3',\s*d\.parentThreadId\)/);
  assert.match(I18N_SRC, /vkSessionSourceMissing:/);
  assert.match(I18N_SRC, /vkSessionOpenFailed:/);
});

function loadSessionNavigation() {
  const toasts = [];
  const ctx = vm.createContext({
    state: {
      sources: [{ id: 't3' }, { id: 'dsh' }],
      activeSource: 't3',
      selectedId: 'current',
      selectedSource: 't3',
      lastSession: { id: 'current', source: 't3' },
    },
    mainViewReqSeq: 1,
    renderedSessionViewSeq: 1,
    navigator: {},
    t: key => key,
    showToast: key => toasts.push(key),
  });
  vm.runInContext(APP_SRC.slice(
    APP_SRC.indexOf('  async function safeCopySessionId('),
    APP_SRC.indexOf('  function applyI18nLabels('),
  ), ctx);
  vm.runInContext(APP_SRC.slice(
    APP_SRC.indexOf('  function canAutoRefreshRenderedSession('),
    APP_SRC.indexOf('  function syncSessionListLiveBadges('),
  ), ctx);
  return { ctx, toasts };
}

test('missing source leaves the displayed session eligible for live refresh', async () => {
  const { ctx, toasts } = loadSessionNavigation();
  ctx.state.sources.pop();
  assert.equal(ctx.canAutoRefreshRenderedSession(), true);
  await ctx.openLinkedSession('dsh', 'target');
  assert.deepEqual(toasts, ['vkSessionSourceMissingNoCopy']);
  assert.equal(ctx.canAutoRefreshRenderedSession(), true);
});

test('newer navigation supersedes a link waiting for a source switch', async () => {
  const { ctx } = loadSessionNavigation();
  const opens = [];
  let finishSwitch;
  ctx.selectSource = (source, { skipList }) => {
    assert.equal(source, 'dsh');
    assert.equal(skipList, false);
    return new Promise(resolve => { finishSwitch = resolve; });
  };
  ctx.openSession = async (source, id) => {
    opens.push([source, id]);
    return { ok: true, viewSeq: ++ctx.mainViewReqSeq };
  };
  const waiting = ctx.openLinkedSession('dsh', 'old');
  await ctx.openLinkedSession('t3', 'new');
  finishSwitch();
  await waiting;
  assert.deepEqual(opens, [['t3', 'new']]);
});

test('failed link keeps the all-sources list and reports the clipboard result', async () => {
  const { ctx, toasts } = loadSessionNavigation();
  ctx.state.activeSource = '__all__';
  ctx.openSession = async (source, id, { suppressErrorToast }) => {
    assert.equal(source, 'dsh');
    assert.equal(id, 'target');
    assert.equal(suppressErrorToast, true);
    return { ok: false, error: 'not found', viewSeq: ++ctx.mainViewReqSeq };
  };
  const copied = [];
  ctx.navigator.clipboard = { writeText: async id => { copied.push(id); } };
  await ctx.openLinkedSession('dsh', 'target');
  delete ctx.navigator.clipboard;
  await ctx.openLinkedSession('dsh', 'target');
  ctx.navigator.clipboard = { writeText: async () => { throw new Error('denied'); } };
  await ctx.openLinkedSession('dsh', 'target');
  assert.deepEqual(copied, ['target']);
  assert.deepEqual(toasts, [
    'vkSessionOpenFailed',
    'vkSessionOpenFailedNoCopy',
    'vkSessionOpenFailedNoCopy',
  ]);
});

test('newer navigation suppresses fallback notices while clipboard writes are pending', async () => {
  for (const source of ['missing', 't3']) {
    const { ctx, toasts } = loadSessionNavigation();
    ctx.openSession = async () => ({ ok: false, viewSeq: ++ctx.mainViewReqSeq });
    let finishCopy;
    const copying = new Promise(resolve => {
      ctx.navigator.clipboard = {
        writeText: () => new Promise(finish => {
          finishCopy = finish;
          resolve();
        }),
      };
    });
    const waiting = ctx.openLinkedSession(source, 'old');
    await Promise.race([copying, waiting]);
    assert.equal(typeof finishCopy, 'function');
    ctx.mainViewReqSeq++;
    finishCopy();
    await waiting;
    assert.deepEqual(toasts, []);
  }
});
