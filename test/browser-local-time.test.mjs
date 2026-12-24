import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { matchesDateBounds, parseDateBounds } from '../lib/core/date-filter.mjs';
import { renderSessionMarkdown } from '../lib/core/export.mjs';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/**
 * Builds a deterministic Date constructor simulating a fixed browser timezone offset
 * (`offsetMinutes` east of UTC, e.g. +480 for UTC+08:00, -300 for UTC-05:00, +330 for UTC+05:30).
 */
function createTzMockDate(offsetMinutes, fixedNowIso = '2026-12-02T14:50:00.000Z') {
  const RealDate = Date;
  const fixedNowMs = RealDate.parse(fixedNowIso);

  class TzMockDate {
    constructor(...args) {
      if (args.length === 0) {
        this._ms = fixedNowMs;
      } else if (args.length === 1) {
        const v = args[0];
        if (v instanceof TzMockDate || (v && typeof v.getTime === 'function')) {
          this._ms = v.getTime();
        } else {
          this._ms = new RealDate(v).getTime();
        }
      } else {
        const [y, mo, da = 1, h = 0, mi = 0, s = 0, ms = 0] = args;
        const fullYear = y >= 0 && y <= 99 ? 1900 + y : y;
        const utcWall = RealDate.UTC(fullYear, mo, da, h, mi, s, ms);
        this._ms = Number.isFinite(utcWall) ? utcWall - offsetMinutes * 60000 : Number.NaN;
      }
    }

    _shifted() {
      return new RealDate(this._ms + offsetMinutes * 60000);
    }

    getTime() { return this._ms; }
    valueOf() { return this._ms; }
    toISOString() { return new RealDate(this._ms).toISOString(); }
    toString() { return new RealDate(this._ms).toUTCString(); }
    getTimezoneOffset() { return Number.isFinite(this._ms) ? (offsetMinutes === 0 ? 0 : -offsetMinutes) : Number.NaN; }

    getFullYear() { return this._shifted().getUTCFullYear(); }
    getMonth() { return this._shifted().getUTCMonth(); }
    getDate() { return this._shifted().getUTCDate(); }
    getDay() { return this._shifted().getUTCDay(); }
    getHours() { return this._shifted().getUTCHours(); }
    getMinutes() { return this._shifted().getUTCMinutes(); }
    getSeconds() { return this._shifted().getUTCSeconds(); }
    getMilliseconds() { return this._shifted().getUTCMilliseconds(); }

    getUTCFullYear() { return new RealDate(this._ms).getUTCFullYear(); }
    getUTCMonth() { return new RealDate(this._ms).getUTCMonth(); }
    getUTCDate() { return new RealDate(this._ms).getUTCDate(); }
    getUTCHours() { return new RealDate(this._ms).getUTCHours(); }
    getUTCMinutes() { return new RealDate(this._ms).getUTCMinutes(); }
    getUTCSeconds() { return new RealDate(this._ms).getUTCSeconds(); }
    getUTCMilliseconds() { return new RealDate(this._ms).getUTCMilliseconds(); }

    setFullYear(y, mo = this.getMonth(), da = this.getDate()) {
      const d = new RealDate(0);
      d.setUTCFullYear(y, mo, da);
      d.setUTCHours(this.getHours(), this.getMinutes(), this.getSeconds(), this.getMilliseconds());
      const ms = d.getTime();
      this._ms = Number.isFinite(ms) ? ms - offsetMinutes * 60000 : Number.NaN;
      return this._ms;
    }

    setUTCFullYear(y, mo = this.getUTCMonth(), da = this.getUTCDate()) {
      const d = new RealDate(Number.isFinite(this._ms) ? this._ms : 0);
      d.setUTCFullYear(y, mo, da);
      this._ms = d.getTime();
      return this._ms;
    }

    setUTCHours(hh, mm = this.getUTCMinutes(), ss = this.getUTCSeconds(), ms = this.getUTCMilliseconds()) {
      const d = new RealDate(Number.isFinite(this._ms) ? this._ms : 0);
      d.setUTCHours(hh, mm, ss, ms);
      this._ms = d.getTime();
      return this._ms;
    }

    static now() { return fixedNowMs; }
    static parse(str) { return RealDate.parse(str); }
    static UTC(...args) { return RealDate.UTC(...args); }
  }

  return TzMockDate;
}

function makeMockElement(tagName, id = '', elementsById = null) {
  const classes = new Set();
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  let inner = '';
  let text = '';

  const el = {
    tagName: String(tagName || 'DIV').toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    title: '',
    style: { setProperty() {}, removeProperty() {} },
    dataset: {},
    options: [
      { value: '', textContent: '', disabled: false },
      { value: '1', textContent: '', disabled: false },
      { value: '2', textContent: '', disabled: false },
      { value: '3', textContent: '', disabled: false },
      { value: '4', textContent: '', disabled: false },
    ],
    classList: {
      add(...names) { names.forEach(n => n && classes.add(n)); },
      remove(...names) { names.forEach(n => classes.delete(n)); },
      toggle(name, force) {
        const shouldAdd = force === undefined ? !classes.has(name) : Boolean(force);
        if (shouldAdd) classes.add(name);
        else classes.delete(name);
        return shouldAdd;
      },
      contains(name) { return classes.has(name); },
    },
    get className() { return [...classes].join(' '); },
    set className(v) {
      classes.clear();
      String(v || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
    },
    get innerHTML() { return inner; },
    set innerHTML(v) {
      inner = String(v ?? '');
      text = inner.replace(/<[^>]+>/g, '');
      children.length = 0;
      const tagRe = /<(div|button|span|article|section|input)\b([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(inner))) {
        const rawAttrs = m[2] || '';
        const idM = rawAttrs.match(/\bid="([^"]*)"/i);
        const clsM = rawAttrs.match(/\bclass="([^"]*)"/i);
        const child = makeMockElement(m[1], idM ? idM[1] : '', elementsById);
        if (clsM) child.className = clsM[1];
        for (const dm of rawAttrs.matchAll(/\bdata-([a-z0-9-]+)="([^"]*)"/gi)) {
          const camel = dm[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          child.dataset[camel] = dm[2];
        }
        if (idM && elementsById) elementsById.set(idM[1], child);
        children.push(child);
      }
    },
    get textContent() { return text; },
    set textContent(v) {
      text = String(v ?? '');
      inner = text;
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    appendChild(ch) { children.push(ch); return ch; },
    remove() { if (el.id && elementsById) elementsById.delete(el.id); },
    normalize() {},
    closest() { return null; },
    scrollIntoView() {},
    focus() {},
    select() {},
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatchEvent(evName, extra = {}) {
      const evt = { target: el, preventDefault() {}, stopPropagation() {}, button: 0, ...extra };
      if (evName === 'click' && typeof el.onclick === 'function') el.onclick(evt);
      if (evName === 'change' && typeof el.onchange === 'function') el.onchange(evt);
      const fns = listeners.get(evName) || [];
      for (const fn of fns) fn(evt);
    },
    click() { el.dispatchEvent('click'); },
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const tid = sel.slice(1);
        return children.find(c => c.id === tid) || elementsById?.get(tid) || makeMockElement('DIV', tid, elementsById);
      }
      if (sel.startsWith('option[value=')) return { disabled: false };
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      if (sel === '.item' || sel === '#list .item') return children.filter(c => c.classList.contains('item'));
      if (sel === '.src-pill') return children.filter(c => c.dataset.src !== undefined);
      if (sel === '.pill') return children.filter(c => c.dataset.grp !== undefined);
      return [];
    },
  };
  return el;
}

function bootSpaWithTimezone({ offsetMinutes, fixedNowIso = '2026-12-02T14:50:00.000Z', fetchImpl }) {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const elementsById = new Map();
  for (const m of indexHtml.matchAll(/\bid="([^"]+)"/g)) {
    const id = m[1];
    const el = makeMockElement('DIV', id, elementsById);
    const tagMatch = indexHtml.match(new RegExp(`<[^>]*\\bid="${id}"[^>]*>`));
    if (tagMatch && /\bvk-hidden\b/.test(tagMatch[0])) {
      el.classList.add('vk-hidden');
    }
    elementsById.set(id, el);
  }

  const storage = new Map();
  const bodyChildren = [];
  const doc = {
    hidden: false,
    documentElement: makeMockElement('HTML', '', elementsById),
    body: {
      appendChild(ch) {
        if (ch?.id) elementsById.set(ch.id, ch);
        bodyChildren.push(ch);
        return ch;
      },
    },
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    createElement(tag) { return makeMockElement(tag, '', elementsById); },
    addEventListener() {},
    querySelectorAll() { return []; },
  };

  const MockDate = createTzMockDate(offsetMinutes, fixedNowIso);
  const ctx = {
    Date: MockDate,
    document: doc,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    navigator: { language: 'en-US', clipboard: { writeText() {} } },
    location: { search: '', pathname: '/', href: '' },
    history: { replaceState() {} },
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    marked: { parse: s => `<p>${s}</p>` },
    DOMPurify: { sanitize: s => s },
    hljs: { highlightElement() {}, getLanguage: () => null },
    setTimeout: () => ({ unref() {} }),
    clearTimeout() {},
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
  return { ctx, elementsById, bodyChildren };
}

test('ArchiveViewerTime unit matrix: UTC+08:00, UTC-05:00, UTC+05:30, UTC+00:00, bare YYYY-MM-DD, exported UTC strings, microseconds, and epochs', async () => {
  const noopFetch = async () => ({ status: 200, ok: true, json: async () => ({ ok: true, sources: [] }) });

  // 1) UTC+08:00 (Asia/Shanghai)
  {
    const { ctx } = bootSpaWithTimezone({ offsetMinutes: 480, fetchImpl: noopFetch });
    const T = ctx.ArchiveViewerTime;
    assert.ok(T, 'window.ArchiveViewerTime must be exposed for deterministic timezone verification');

    assert.equal(T.fmtBrowserTime('2026-12-02T14:50:05.123Z'), '2026-12-02 22:50');
    assert.equal(T.fmtBrowserTime('2026-12-02T14:50:05.123Z', { seconds: true }), '2026-12-02 22:50:05');
    assert.equal(
      T.fmtBrowserTime('2026-12-02T14:50:05.123Z', { seconds: true, includeOffset: true }),
      '2026-12-02 22:50:05 UTC+08:00',
    );
    assert.equal(
      T.fmtBrowserTimeTitle('2026-12-02T14:50:05.123Z'),
      '2026-12-02 22:50:05 (UTC+08:00) · 2026-12-02 14:50:05 UTC',
    );

    // Re-parsed exported Markdown UTC headings (with and without seconds, and 6-digit microseconds)
    assert.equal(T.fmtBrowserTime('2026-11-30 10:05:00 UTC', { seconds: true }), '2026-11-30 18:05:00');
    assert.equal(T.fmtBrowserTime('2026-11-27 09:00 UTC'), '2026-11-27 17:00');
    assert.equal(T.fmtBrowserTime('2026-12-02T14:50:05.123456Z', { seconds: true }), '2026-12-02 22:50:05');

    // Empty / dash / range edge cases
    assert.equal(T.fmtBrowserTime('', { fallback: '—' }), '—');
    assert.equal(T.fmtBrowserTime('—', { fallback: '—' }), '—');
    assert.equal(T.fmtBrowserTimeRange('', ''), '');
    assert.equal(T.fmtBrowserTimeRange('2026-12-02T14:00:00Z', ''), '2026-12-02 22:00');
    assert.equal(
      T.fmtBrowserTimeRange('2026-12-02T14:00:00Z', '2026-12-02T16:30:00Z'),
      '2026-12-02 22:00 ~ 2026-12-03 00:30',
    );

    // Invalid calendar dates rejected cleanly
    assert.equal(T.ymdToBrowserDayIso('2024-02-31', false), '');
    assert.equal(T.fmtBrowserTime('2024-02-31'), '2024-02-31');
    assert.equal(T.fmtBrowserTimeTitle('Step 1'), '');
  }

  // 2) Negative offset UTC-05:00 (America/New_York): cross-day shift on instants, ZERO day-shift on bare YYYY-MM-DD
  {
    const { ctx } = bootSpaWithTimezone({ offsetMinutes: -300, fetchImpl: noopFetch });
    const T = ctx.ArchiveViewerTime;
    assert.equal(T.fmtBrowserTime('2026-12-02T02:30:00Z', { seconds: true }), '2026-12-01 21:30:00');
    assert.equal(
      T.fmtBrowserTimeTitle('2026-12-02T02:30:00Z'),
      '2026-12-01 21:30:00 (UTC-05:00) · 2026-12-02 02:30:00 UTC',
    );
    // Bare date-only string must NOT shift to 2026-11-29 in UTC-05:00!
    assert.equal(T.fmtBrowserTime('2026-11-30'), '2026-11-30');
    assert.equal(T.fmtBrowserTimeTitle('2026-11-30'), '');
  }

  // 3) Half-hour offset UTC+05:30 (Asia/Kolkata) & UTC+00:00 epoch edge cases
  {
    const { ctx: ctxIndia } = bootSpaWithTimezone({ offsetMinutes: 330, fetchImpl: noopFetch });
    assert.equal(
      ctxIndia.ArchiveViewerTime.fmtBrowserTime('2026-12-02T18:45:00Z', { seconds: true, includeOffset: true }),
      '2026-12-03 00:15:00 UTC+05:30',
    );

    const { ctx: ctxUtc } = bootSpaWithTimezone({ offsetMinutes: 0, fetchImpl: noopFetch });
    const T = ctxUtc.ArchiveViewerTime;
    assert.equal(T.fmtBrowserTime('1704442150', { seconds: true }), '2024-01-05 08:09:10');
    assert.equal(T.fmtBrowserTime('1704442150000', { seconds: true }), '2024-01-05 08:09:10');
    // 16-digit microsecond string stays raw rather than year +55980
    assert.equal(T.fmtBrowserTime('1704442150000000'), '1704442150000000');
    // Pre-1973 numeric millisecond epoch is treated as ms (1973-01-01), NOT seconds (year 4969)
    assert.equal(T.fmtBrowserTime(94694400000, { seconds: true }), '1973-01-01 00:00:00');
    // Epoch 0 & pre-1970 negative numeric ms, plus cross-realm Date-like object with throwing toISOString()
    assert.equal(T.fmtBrowserTime(0, { seconds: true }), '1970-01-01 00:00:00');
    assert.equal(T.fmtBrowserTime(-86400000, { seconds: true }), '1969-12-31 00:00:00');
    assert.equal(
      T.fmtBrowserTime({ getTime: () => 1704442150000, toISOString() { throw new Error('exotic'); } }, { seconds: true }),
      '2024-01-05 08:09:10',
    );
    // 4-digit years 0001..0099 must NOT add +1900 in either parseFlexibleTimestamp or ymdToBrowserDayIso
    assert.equal(T.parseFlexibleTimestamp('0050-01-02').kind, 'date-only');
    assert.equal(T.fmtBrowserTime('0050-01-02'), '0050-01-02');
    assert.equal(T.ymdToBrowserDayIso('0050-01-02', false), '0050-01-02T00:00:00.000+00:00');
    assert.equal(T.ymdToBrowserDayIso('0050-01-02', true), '0050-01-02T23:59:59.999+00:00');
    assert.equal(T.fmtBrowserTime('0050-01-02T03:04:05Z', { seconds: true }), '0050-01-02 03:04:05');
  }
});

test('Viewer DOM surfaces & date-range filter render browser local time end-to-end while server Markdown export stays deterministic UTC', async () => {
  const fetchedUrls = [];
  const fetchMock = async url => {
    const u = String(url);
    fetchedUrls.push(u);
    if (u === '/api/health') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          version: '0.3.1',
          sqliteFts5: { ok: true, sqlite: true, fts5: true, error: null },
          localIndex: {
            enabled: true,
            available: true,
            fts5Supported: true,
            indexedDocs: 3,
            lastSyncAt: '2026-12-02T14:40:09.000Z',
            degradedReason: null,
            sources: {
              t3: { synced: 1, skipped: 0, lastSyncAt: '2026-12-02T14:40:09.000Z', recentErrors: [] },
            },
          },
          sources: [{ id: 't3', label: 'T3 Code', count: 1, capabilities: { settledFilter: true, roleFilter: true } }],
        }),
      };
    }
    if (u === '/api/sources') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          sources: [{ id: 't3', label: 'T3 Code', count: 1, capabilities: { settledFilter: true, roleFilter: true } }],
        }),
      };
    }
    if (u.startsWith('/api/sources/t3/groups')) {
      return { status: 200, ok: true, json: async () => ({ ok: true, groups: [{ name: 'AAV', count: 1 }] }) };
    }
    if (u.startsWith('/api/sources/t3/sessions?')) {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          mode: 'list',
          engine: 'sqlite',
          offset: 0,
          limit: 150,
          total: 1,
          hasMore: false,
          items: [
            {
              id: 'tid-tz-01',
              source: 't3',
              title: 'Timezone Verification Session',
              group: 'AAV',
              messageCount: 2,
              settled: true,
              settledAt: '2026-12-02T14:45:00.000Z',
              lastMessageAt: '2026-12-02T14:30:00.000Z',
              updatedAt: '2026-12-02T14:45:00.000Z',
            },
          ],
        }),
      };
    }
    if (u === '/api/sources/t3/sessions/tid-tz-01') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          id: 'tid-tz-01',
          source: 't3',
          group: 'AAV',
          provider: 'antigravity',
          title: 'Timezone Verification Session',
          workspace: '',
          settled: true,
          settledAt: '2026-12-02T14:45:00.000Z',
          createdAt: '2026-12-02T14:00:00.000Z',
          updatedAt: '2026-12-02T16:15:00.000Z',
          messages: [
            { id: 'm1', role: 'user', createdAt: '2026-12-02T14:05:08.000Z', text: 'Convert timestamps to browser time' },
            { id: 'm2', role: 'assistant', createdAt: '2026-12-02T16:15:09.000Z', text: 'Converted cleanly!' },
          ],
          activeRun: null,
        }),
      };
    }
    return { status: 200, ok: true, json: async () => ({ ok: true }) };
  };

  // Simulate browser in UTC+08:00 while fixedNow is 2026-12-02T16:20:00Z (= 2026-12-03 00:20:00 local!)
  const { elementsById, bodyChildren } = bootSpaWithTimezone({
    offsetMinutes: 480,
    fixedNowIso: '2026-12-02T16:20:00.000Z',
    fetchImpl: fetchMock,
  });
  await new Promise(r => setTimeout(r, 30));

  // 1) Sidebar session card renders localized 22:30 (not raw UTC 14:30) + full hover tooltip
  const listHtml = elementsById.get('list').innerHTML;
  assert.match(listHtml, /2026-12-02 22:30/, 'Session card must display browser-local HH:mm (UTC+8)');
  assert.doesNotMatch(listHtml, />2026-12-02 14:30</, 'Session card must not display raw UTC HH:mm');
  assert.match(
    listHtml,
    /title="2026-12-02 22:30:00 \(UTC\+08:00\) · 2026-12-02 14:30:00 UTC"/,
    'Session card timestamp must expose full local + UTC hover tooltip',
  );

  // 2) Open session -> Reader header (#vSub, #vSettledBadge), Outline (#outlineList), and Message bubbles (#messages)
  elementsById.get('list').querySelectorAll('.item')[0].click();
  await new Promise(r => setTimeout(r, 30));

  const vSub = elementsById.get('vSub').textContent;
  assert.match(
    vSub,
    /2026-12-02 22:00 ~ 2026-12-03 00:15/,
    '#vSub must render createdAt ~ updatedAt in browser local time without raw T',
  );
  assert.doesNotMatch(vSub, /14:00|16:15|T\d{2}:/, '#vSub must not expose raw ISO UTC slice');

  const settledBadgeTitle = elementsById.get('vSettledBadge').title;
  assert.match(
    settledBadgeTitle,
    /2026-12-02 22:45:00 \(UTC\+08:00\) · 2026-12-02 14:45:00 UTC/,
    '#vSettledBadge tooltip must expose both local time + offset and original UTC instant',
  );

  const outlineHtml = elementsById.get('outlineList').innerHTML;
  assert.match(outlineHtml, />2026-12-02 22:05</, 'Prompt outline must render browser-local prompt timestamp');
  assert.doesNotMatch(outlineHtml, />2026-12-02 14:05</, 'Prompt outline visible text must not render raw UTC timestamp');

  const messagesHtml = elementsById.get('messages').innerHTML;
  assert.match(messagesHtml, /2026-12-02 22:05:08/, 'User message header must render browser-local timestamp');
  assert.match(messagesHtml, /2026-12-03 00:15:09/, 'Assistant message header must render browser-local timestamp across midnight');
  assert.doesNotMatch(messagesHtml, />[^<]*\bUTC<\/span>/, 'Visible message timestamp must not falsely append literal UTC');

  // 3) Diagnostics modal renders deterministic YYYY-MM-DD HH:mm:ss in browser local time
  elementsById.get('healthBadge').click();
  await new Promise(r => setTimeout(r, 20));
  const statusModal = bodyChildren[bodyChildren.length - 1];
  const statusBody = elementsById.get('aavStatusBody');
  assert.ok(statusModal && statusBody, 'Clicking #healthBadge must open diagnostics modal');
  assert.match(statusBody.innerHTML, /2026-12-02 22:40:09/, 'Diagnostics lastSyncAt must render in browser local time');

  // 4) Date-range filter ('today', '7d', '30d', & 'custom') sends closed [since, until] browser-local day boundary ISO instants with ±HH:MM offset
  // At fixedNow = 2026-12-02T16:20:00Z, browser local date in UTC+08:00 is 2026-12-03 (00:00 local = 2026-12-03T00:00:00.000+08:00, 23:59:59.999 local = 2026-12-03T23:59:59.999+08:00)!
  fetchedUrls.length = 0;
  elementsById.get('dateRange').value = 'today';
  elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 20));
  const todayUrl = fetchedUrls.find(u => u.startsWith('/api/sources/t3/sessions?'));
  assert.ok(todayUrl, 'Triggering Today filter must query sessions');
  const todayParams = new URL('http://x' + todayUrl).searchParams;
  assert.equal(todayParams.get('since'), '2026-12-03T00:00:00.000+08:00', 'Today in UTC+8 at 00:20 local must start at 2026-12-03T00:00:00.000+08:00');
  assert.equal(todayParams.get('until'), '2026-12-03T23:59:59.999+08:00', 'Today in UTC+8 must cap upper bound at local 23:59:59.999+08:00');
  const parsedToday = parseDateBounds(todayParams.get('since'), todayParams.get('until'));
  assert.equal(parsedToday.minMs, Date.parse('2026-12-02T16:00:00.000Z'));
  assert.equal(parsedToday.maxMs, Date.parse('2026-12-03T15:59:59.999Z'));
  assert.equal(parsedToday.minYmd, '2026-12-03');
  assert.equal(parsedToday.maxYmd, '2026-12-03');
  assert.equal(matchesDateBounds({ updatedAt: '2026-12-03T16:00:00.000Z' }, parsedToday), false, 'Tomorrow local midnight must NOT match Today');

  for (const [preset, expectedSince] of [
    ['7d', '2026-11-27T00:00:00.000+08:00'],
    ['30d', '2026-11-04T00:00:00.000+08:00'],
  ]) {
    fetchedUrls.length = 0;
    elementsById.get('dateRange').value = preset;
    elementsById.get('btnSearch').click();
    await new Promise(r => setTimeout(r, 20));
    const pUrl = fetchedUrls.find(u => u.startsWith('/api/sources/t3/sessions?'));
    const pParams = new URL('http://x' + pUrl).searchParams;
    assert.equal(pParams.get('since'), expectedSince, `${preset} lower bound must match local start-of-day`);
    assert.equal(pParams.get('until'), '2026-12-03T23:59:59.999+08:00', `${preset} upper bound must cap at end of local today`);
  }

  fetchedUrls.length = 0;
  elementsById.get('dateRange').value = 'custom';
  elementsById.get('dateSince').value = '2026-12-01';
  elementsById.get('dateUntil').value = '2026-12-02';
  elementsById.get('btnSearch').click();
  await new Promise(r => setTimeout(r, 20));
  const customUrl = fetchedUrls.find(u => u.startsWith('/api/sources/t3/sessions?'));
  const customParams = new URL('http://x' + customUrl).searchParams;
  assert.equal(customParams.get('since'), '2026-12-01T00:00:00.000+08:00');
  assert.equal(customParams.get('until'), '2026-12-02T23:59:59.999+08:00');
  const parsedCustom = parseDateBounds(customParams.get('since'), customParams.get('until'));
  assert.equal(parsedCustom.minMs, Date.parse('2026-11-30T16:00:00.000Z'));
  assert.equal(parsedCustom.maxMs, Date.parse('2026-12-02T15:59:59.999Z'));

  // 5) Server-side Markdown export replaces leading T with space and Z with UTC without browser-TZ conversion
  const exportedMd = renderSessionMarkdown({
    source: 't3',
    id: 'tid-tz-01',
    title: 'Timezone Verification Session',
    createdAt: '2026-12-02T14:00:00Z',
    updatedAt: '2026-12-02T16:15:00Z',
    messages: [
      { role: 'user', createdAt: '2026-12-02T14:05:08Z', text: 'Deterministic export' },
      { role: 'assistant', createdAt: '2026-12-02T19:35:08+05:30', text: 'Explicit offset preserved' },
    ],
  });
  assert.match(exportedMd, /## \*\*user\*\* \(2026-12-02 14:05:08 UTC\)/);
  assert.match(exportedMd, /## \*\*assistant\*\* \(2026-12-02 19:35:08\+05:30\)/);
});

test('Markdown frontmatter bare YYYY-MM-DD dates stay date-only in negative-offset browsers and refresh via extractor_version:markdown = 2', { skip: process.platform !== 'linux' }, async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-md-baredates-'));
  let idx = null;
  t.after(() => {
    if (idx) {
      idx.close();
      idx = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const mdDir = path.join(tmpDir, 'notes');
  fs.mkdirSync(mdDir, { recursive: true });
  const mdFile = path.join(mdDir, 'runbook.md');
  fs.writeFileSync(
    mdFile,
    [
      '---',
      'title: "Bare Date Runbook"',
      'date: 2026-11-30',
      'updated_at: 2026-11-30',
      '---',
      '',
      '## **user**',
      '',
      'BareDateToken88 check in negative offset browser.',
      '',
      '## **assistant**',
      '',
      'Confirmed preserved.',
      '',
    ].join('\n'),
    'utf8',
  );

  const idxPath = path.join(tmpDir, 'search-index.sqlite');
  idx = createLocalSearchIndex({ dbPath: idxPath });

  const mdAdapter = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: idx });
  const listed = mdAdapter.listSessions({});
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].createdAt, '2026-11-30', 'Frontmatter bare date must stay YYYY-MM-DD, not T00:00:00.000Z');
  assert.equal(listed.items[0].updatedAt, '2026-11-30', 'Frontmatter bare updated_at must stay YYYY-MM-DD');

  const detail = mdAdapter.getSessionDetail(listed.items[0].id);
  assert.equal(detail.createdAt, '2026-11-30');
  assert.equal(detail.updatedAt, '2026-11-30');

  // Render in UTC-05:00 browser: bare date must stay 2026-11-30 (never shifting back to 2026-11-29 19:00)
  const { ctx } = bootSpaWithTimezone({
    offsetMinutes: -300,
    fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, sources: [] }) }),
  });
  assert.equal(ctx.ArchiveViewerTime.fmtBrowserTimeRange(detail.createdAt, detail.updatedAt), '2026-11-30');
  assert.equal(ctx.ArchiveViewerTime.fmtBrowserTime(listed.items[0].updatedAt), '2026-11-30');

  // Simulate legacy cached index_meta with T00:00:00.000Z and missing extractor_version:markdown -> must auto-refresh to '2'
  mdAdapter.syncIndex();
  idx.close();
  idx = null;

  const rawDb = new DatabaseSync(idxPath);
  rawDb.exec(`
    UPDATE index_meta SET updated_at = '2026-11-30T00:00:00.000Z' WHERE source = 'markdown';
    DELETE FROM index_state WHERE key = 'extractor_version:markdown';
  `);
  rawDb.close();

  idx = createLocalSearchIndex({ dbPath: idxPath });
  const upgradedMd = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: idx });
  const hits = upgradedMd.searchSessions({ q: 'BareDateToken88' });
  assert.equal(hits.total, 1);
  assert.equal(hits.items[0].updatedAt, '2026-11-30');
  idx.close();
  idx = null;

  const roDb = new DatabaseSync(idxPath, { open: true, readOnly: true });
  const verRow = roDb.prepare("SELECT val FROM index_state WHERE key = 'extractor_version:markdown'").get();
  const metaRow = roDb.prepare("SELECT updated_at FROM index_meta WHERE source = 'markdown'").get();
  roDb.close();
  assert.equal(verRow?.val, '2');
  assert.equal(metaRow?.updated_at, '2026-11-30');

  // Verify negative-offset browser (America/New_York UTC-05:00) Custom filter 2026-11-30 ~ 2026-11-30
  // includes bare '2026-11-30' and excludes bare '2026-12-01' across both listSessions and localIndex searchSessions!
  fs.writeFileSync(
    path.join(mdDir, 'dec01.md'),
    [
      '---',
      'title: "Dec 01 Runbook"',
      'date: 2026-12-01',
      'updated_at: 2026-12-01',
      '---',
      '',
      '## **user**',
      '',
      'BareDateToken88 on December first.',
      '',
      '## **assistant**',
      '',
      'Excluded when filtering 2026-11-30.',
      '',
    ].join('\n'),
    'utf8',
  );

  idx = createLocalSearchIndex({ dbPath: idxPath });
  const nyMd = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: idx });
  const nySince = ctx.ArchiveViewerTime.ymdToBrowserDayIso('2026-11-30', false);
  const nyUntil = ctx.ArchiveViewerTime.ymdToBrowserDayIso('2026-11-30', true);
  assert.equal(nySince, '2026-11-30T00:00:00.000-05:00');
  assert.equal(nyUntil, '2026-11-30T23:59:59.999-05:00');

  const nyListed = nyMd.listSessions({ since: nySince, until: nyUntil });
  assert.deepEqual(nyListed.items.map(it => it.updatedAt), ['2026-11-30'], 'listSessions must include 2026-11-30 and exclude 2026-12-01 in UTC-05:00');

  const nySearched = nyMd.searchSessions({ q: 'BareDateToken88', since: nySince, until: nyUntil });
  assert.deepEqual(nySearched.items.map(it => it.updatedAt), ['2026-11-30'], 'localIndex searchSessions must include 2026-11-30 and exclude 2026-12-01 in UTC-05:00');
});

test('Real IANA DST transitions (America/Nuuk 2026-03-28 spring-forward at 23:00 & 2026-10-24 fall-back repeating 23:00-23:59)', () => {
  if (process.platform === 'win32') return;
  const probeScript = `
    import fs from 'node:fs';
    import vm from 'node:vm';
    import { parseDateBounds } from './lib/core/date-filter.mjs';

    function runWithRealTzNow(fixedIso) {
      const RealDate = Date;
      const fixedMs = RealDate.parse(fixedIso);
      class RealTzFixedNow extends RealDate {
        constructor(...args) {
          if (args.length === 0) super(fixedMs);
          else super(...args);
        }
        static now() { return fixedMs; }
      }
      const stubEl = () => ({
        value: '', checked: false, disabled: false, title: '', innerHTML: '', textContent: '',
        style: { setProperty() {}, removeProperty() {} }, dataset: {},
        options: [{ value: '' }, { value: '1' }, { value: '2' }, { value: '3' }, { value: '4' }],
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {}, getAttribute: () => null, appendChild(c) { return c; }, remove() {},
        normalize() {}, closest: () => null, scrollIntoView() {}, focus() {}, select() {},
        addEventListener() {}, querySelector: () => stubEl(), querySelectorAll: () => [],
      });
      const els = new Map();
      const getEl = id => { if (!els.has(id)) els.set(id, stubEl()); return els.get(id); };
      const ctx = {
        Date: RealTzFixedNow,
        document: {
          hidden: false, documentElement: stubEl(),
          body: { appendChild: c => c },
          getElementById: id => getEl(id),
          createElement: () => stubEl(),
          addEventListener() {}, querySelectorAll: () => [],
        },
        localStorage: { getItem: () => null, setItem() {} },
        sessionStorage: { getItem: () => null, setItem() {} },
        navigator: { language: 'en-US', clipboard: { writeText() {} } },
        location: { search: '', pathname: '/', href: '' },
        history: { replaceState() {} },
        URL, URLSearchParams,
        fetch: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, sources: [] }) }),
        marked: { parse: s => s }, DOMPurify: { sanitize: s => s },
        hljs: { highlightElement() {}, getLanguage: () => null },
        setTimeout: () => ({ unref() {} }), clearTimeout() {},
        setInterval: () => ({ unref() {} }), clearInterval() {},
        console,
      };
      ctx.window = ctx; ctx.globalThis = ctx; ctx.window.addEventListener = () => {};
      for (const rel of ['public/i18n.js', 'public/file-viewer.js', 'public/app.js']) {
        vm.runInNewContext(fs.readFileSync(rel, 'utf8'), ctx, { filename: rel });
      }
      return ctx.ArchiveViewerTime;
    }

    const T = runWithRealTzNow('2026-03-28T15:00:00.000Z');
    const springStart = T.ymdToBrowserDayIso('2026-03-28', false);
    const springEnd = T.ymdToBrowserDayIso('2026-03-28', true);
    const nextDayStart = T.ymdToBrowserDayIso('2026-03-29', false);
    const fallStart = T.ymdToBrowserDayIso('2026-10-24', false);
    const fallEnd = T.ymdToBrowserDayIso('2026-10-24', true);
    const fallNextStart = T.ymdToBrowserDayIso('2026-10-25', false);
    const cliSpring = parseDateBounds('2026-03-28', '2026-03-28');
    const cliFall = parseDateBounds('2026-10-24', '2026-10-24');
    console.log(JSON.stringify({
      springStart, springEnd, nextDayStart,
      fallStart, fallEnd, fallNextStart,
      cliSpring, cliFall,
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: ROOT,
    env: { ...process.env, TZ: 'America/Nuuk' },
    encoding: 'utf8',
  });
  const res = JSON.parse(out.trim());
  assert.equal(res.springStart, '2026-03-28T00:00:00.000-02:00');
  assert.equal(res.springEnd, '2026-03-28T22:59:59.999-02:00', 'Nuuk spring-forward at 23:00 must end day at 22:59:59.999-02:00 without spilling into 03-29');
  assert.equal(Date.parse(res.springEnd) + 1, Date.parse(res.nextDayStart));
  assert.equal(res.fallStart, '2026-10-24T00:00:00.000-01:00');
  assert.equal(res.fallEnd, '2026-10-24T23:59:59.999-02:00', 'Nuuk fall-back must include second repeated 23:00-23:59 hour (-02:00)');
  assert.equal(Date.parse(res.fallEnd) + 1, Date.parse(res.fallNextStart));
  assert.equal(res.cliSpring.maxMs + 1, Date.parse(res.nextDayStart));
  assert.equal(res.cliFall.maxMs + 1, Date.parse(res.fallNextStart));
});
