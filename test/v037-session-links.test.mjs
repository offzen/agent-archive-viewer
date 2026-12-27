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
    't3-thread://v2/env/%E0%A4%A',
    'dsh-session://short',
    'dsh-session://session-not-hex!!',
    'dsh-session://../../etc/passwd',
    'dsh://session/' + 'a'.repeat(80),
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

test('app.js generalizes session link routing to openLinkedSession and preserves __all__ view and fallback copy', () => {
  assert.match(APP_SRC, /async function openLinkedSession\s*\(\s*source\s*,\s*id\s*\)/);
  assert.match(APP_SRC, /state\.activeSource\s*!==\s*'__all__'\s*&&\s*state\.activeSource\s*!==\s*(?:source|src)/);
  assert.match(APP_SRC, /onOpenThread:\s*\(tid,\s*source(?:\s*=\s*'t3')?\)\s*=>\s*openLinkedSession\(source,\s*tid\)/);
  assert.match(APP_SRC, /openLinkedSession\('t3',\s*d\.parentThreadId\)/);
  assert.match(APP_SRC, /const navSeq\s*=\s*\+\+mainViewReqSeq;/);
  assert.match(APP_SRC, /if\s*\(navSeq\s*!==\s*mainViewReqSeq\)\s*return;/);
  assert.match(APP_SRC, /!res\?\.ok\s*&&\s*!res\?\.isAuth\s*&&\s*!res\?\.stale/);
  assert.match(APP_SRC, /vkSessionSourceMissingNoCopy/);
  assert.match(APP_SRC, /vkSessionOpenFailedNoCopy/);
  assert.match(APP_SRC, /vkSessionSourceMissing/);
  assert.match(APP_SRC, /vkSessionOpenFailed/);
  assert.match(I18N_SRC, /vkSessionSourceMissing:/);
  assert.match(I18N_SRC, /vkSessionOpenFailed:/);
});
