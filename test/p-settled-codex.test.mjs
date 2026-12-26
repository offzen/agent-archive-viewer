import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';
import * as claudeCodexMod from '../lib/sources/claude-codex-adapter.mjs';
import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SYN_GH_SECRET = 'ghp_' + 'PSettledCodexContractSecret1234567890';
const SYN_OPENAI_SECRET = 'sk-proj-' + 'PSettledCodexOpenAiSecret1234567890';

function buildSettledT3Fixture(dir) {
  const dbPath = path.join(dir, 'statev2.sqlite');
  const wsMix = path.join(dir, 'ws-mix');
  const wsSettledOnly = path.join(dir, 'ws-settled-only');
  const wsEmpty = path.join(dir, 'ws-empty');
  fs.mkdirSync(wsMix, { recursive: true });
  fs.mkdirSync(wsSettledOnly, { recursive: true });
  fs.mkdirSync(wsEmpty, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX orchestration_v2_projection_messages_thread_created_idx
      ON orchestration_v2_projection_messages (thread_id, created_at, message_id);
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);

  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p-mix', 'ActiveMix', wsMix);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p-settled', 'SettledOnlyProj', wsSettledOnly);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p-empty', 'ZeroProj', wsEmpty);

  const insThread = db.prepare(
    'INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)',
  );
  const insMsg = db.prepare(
    'INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insFts = db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (?, ?)');

  function addMessage(id, tid, role, streaming, createdAt, payloadObj) {
    const info = insMsg.run(id, tid, 'run-1', role, streaming ? 1 : 0, createdAt, createdAt, JSON.stringify(payloadObj));
    if (!streaming && typeof payloadObj.text === 'string' && payloadObj.text) {
      insFts.run(info.lastInsertRowid, payloadObj.text);
    }
  }

  // Thread A: Older real conversation (2026-11-25), batch-settled on 2026-12-02 bumping updated_at
  insThread.run(
    'tid-settled-old',
    'p-mix',
    'UniqueTitleAlpha Old Settled Session',
    'antigravity',
    '2026-11-25T09:00:00.000Z',
    '2026-12-02T09:30:00.000Z',
    JSON.stringify({
      settledOverride: 'settled',
      settledAt: '2026-12-02T09:30:00.000Z',
    }),
  );
  addMessage('m-a1', 'tid-settled-old', 'user', false, '2026-11-25T09:05:00.000Z', {
    createdBy: 'user',
    text: 'Investigate SharedSearchToken99 and ShortQ7 in legacy archive',
  });
  addMessage('m-a2', 'tid-settled-old', 'assistant', false, '2026-11-25T10:00:00.000Z', {
    text: 'Completed legacy archive check for SharedSearchToken99.',
  });

  // Thread B: Newer real conversation (2026-12-01), unsettled, plus streaming=1 draft & non-user synthetic msg on 2026-12-02
  insThread.run(
    'tid-unsettled-recent',
    'p-mix',
    'Active Recent Feature Work',
    'antigravity',
    '2026-12-01T14:00:00.000Z',
    '2026-12-01T15:00:00.000Z',
    JSON.stringify({ settledOverride: null, settledAt: null }),
  );
  addMessage('m-b1', 'tid-unsettled-recent', 'user', false, '2026-12-01T14:10:00.000Z', {
    createdBy: 'user',
    text: 'Build SharedSearchToken99 and ShortQ7 active list ordering',
  });
  addMessage('m-b2', 'tid-unsettled-recent', 'assistant', false, '2026-12-01T15:00:00.000Z', {
    text: 'Implemented SharedSearchToken99 ordering cleanly.',
  });
  // Streaming draft & non-user system injection on 2026-12-02 MUST NOT advance lastMessageAt
  addMessage('m-b-stream', 'tid-unsettled-recent', 'assistant', true, '2026-12-02T11:00:00.000Z', {
    text: 'In-flight streaming draft on Dec 02',
  });
  addMessage('m-b-sys', 'tid-unsettled-recent', 'user', false, '2026-12-02T11:05:00.000Z', {
    createdBy: 'scheduler',
    text: 'Synthetic scheduler wakeup notification',
  });

  // Thread C: settledOverride: false overrides non-empty settledAt
  insThread.run(
    'tid-override-false',
    'p-mix',
    'Reopened Override False Thread',
    'antigravity',
    '2026-11-28T11:00:00.000Z',
    '2026-11-28T12:00:00.000Z',
    JSON.stringify({
      settledOverride: false,
      settledAt: '2026-11-20T08:00:00.000Z',
    }),
  );
  addMessage('m-c1', 'tid-override-false', 'user', false, '2026-11-28T12:00:00.000Z', {
    createdBy: 'user',
    text: 'Reopened discussion with SharedSearchToken99',
  });

  // Thread D: Real T3 unsettle shape (`settledOverride: "active"`, non-empty `settledAt` + `unsettledAt`)
  insThread.run(
    'tid-override-active',
    'p-mix',
    'Unsettled Active Override Thread',
    'antigravity',
    '2026-11-29T07:00:00.000Z',
    '2026-11-29T08:00:00.000Z',
    JSON.stringify({
      settledOverride: 'active',
      settledAt: '2026-11-19T08:00:00.000Z',
      unsettledAt: '2026-11-29T08:00:00.000Z',
    }),
  );
  addMessage('m-d1', 'tid-override-active', 'assistant', false, '2026-11-29T08:00:00.000Z', {
    text: 'Resumed active work after unsettle.',
  });

  // Thread E: 0 qualifying messages + settledOverride: true (no settledAt) in SettledOnlyProj -> falls back to created_at
  insThread.run(
    'tid-zero-msg-settled',
    'p-settled',
    'UniqueTitleBeta Empty Settled Thread',
    'antigravity',
    '2026-11-10T06:00:00.000Z',
    '2026-12-02T10:00:00.000Z',
    JSON.stringify({ settledOverride: true }),
  );
  addMessage('m-e-sys', 'tid-zero-msg-settled', 'user', false, '2026-12-02T10:00:00.000Z', {
    createdBy: 'system',
    text: 'Non-user bootstrap note only',
  });

  // Thread F: settled via non-empty settledAt (with secret token to verify redaction) + active run to verify listActiveTasks independence
  insThread.run(
    'tid-settled-with-run',
    'p-settled',
    'Settled Thread With Background Run',
    'antigravity',
    '2026-11-15T00:00:00.000Z',
    '2026-12-02T07:01:00.000Z',
    JSON.stringify({ settledAt: `2026-11-16T01:02:03.000Z ${SYN_GH_SECRET}` }),
  );
  addMessage('m-f1', 'tid-settled-with-run', 'user', false, '2026-11-15T00:10:00.000Z', {
    createdBy: 'user',
    text: 'Legacy run check ShortQ7',
  });
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?, ?, NULL, ?)').run(
    'run-settled-live',
    'tid-settled-with-run',
    'antigravity',
    'running',
    '2026-12-02T07:00:00.000Z',
    JSON.stringify({ startedAt: '2026-12-02T07:00:01.000Z', model: 'gemini-4-carbon' }),
  );

  // Thread G: Malformed payload_json -> json_valid() guard must not throw, falls back to unsettled + created_at
  insThread.run(
    'tid-malformed-json',
    'p-mix',
    'Malformed Payload Thread',
    'antigravity',
    '2026-11-05T03:00:00.000Z',
    '2026-11-05T04:00:00.000Z',
    '{not-valid-json',
  );

  db.close();
  return { dbPath, wsMix, wsSettledOnly };
}

test('B1 (T3 Adapter): settledOverride precedence, json_valid guard, real lastMessageAt ordering, and activityTsExpr date bounds', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-b1-t3-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { dbPath } = buildSettledT3Fixture(tmp);
  const adapter = createT3Adapter({ dbPath, includeBrain: false });

  const listed = adapter.listSessions({ limit: 50, offset: 0 });
  assert.equal(listed.total, 7);

  // Default ordering MUST follow real conversational lastMessageAt DESC (not bumped t.updated_at!)
  assert.deepEqual(
    listed.items.map(it => it.id),
    [
      'tid-unsettled-recent', // 2026-12-01T15:00:00.000Z
      'tid-override-active',  // 2026-11-29T08:00:00.000Z
      'tid-override-false',   // 2026-11-28T12:00:00.000Z
      'tid-settled-old',      // 2026-11-25T10:00:00.000Z (despite updated_at = 2026-12-02T09:30:00.000Z!)
      'tid-settled-with-run', // 2026-11-15T00:10:00.000Z
      'tid-zero-msg-settled', // 2026-11-10T06:00:00.000Z (0 qualifying msgs -> created_at fallback)
      'tid-malformed-json',   // 2026-11-05T03:00:00.000Z (malformed JSON + 0 msgs -> created_at fallback)
    ],
  );

  const byId = new Map(listed.items.map(it => [it.id, it]));

  // Verify streaming=1 and non-user createdBy did NOT advance lastMessageAt
  const recent = byId.get('tid-unsettled-recent');
  assert.equal(recent.settled, false);
  assert.equal(recent.settledAt, '');
  assert.equal(recent.lastMessageAt, '2026-12-01T15:00:00.000Z');
  assert.equal(recent.updatedAt, '2026-12-01T15:00:00.000Z');

  // Verify settled thread retains bumped updatedAt for backward compatibility while exposing real lastMessageAt
  const settledOld = byId.get('tid-settled-old');
  assert.equal(settledOld.settled, true);
  assert.equal(settledOld.settledAt, '2026-12-02T09:30:00.000Z');
  assert.equal(settledOld.lastMessageAt, '2026-11-25T10:00:00.000Z');
  assert.equal(settledOld.updatedAt, '2026-12-02T09:30:00.000Z');

  // Verify explicit override precedence (false & "active" override non-empty settledAt; true forces settled without settledAt)
  const ovFalse = byId.get('tid-override-false');
  assert.equal(ovFalse.settled, false);
  assert.equal(ovFalse.settledAt, '2026-11-20T08:00:00.000Z');

  const ovActive = byId.get('tid-override-active');
  assert.equal(ovActive.settled, false);
  assert.equal(ovActive.settledAt, '2026-11-19T08:00:00.000Z');

  const zeroMsg = byId.get('tid-zero-msg-settled');
  assert.equal(zeroMsg.settled, true);
  assert.equal(zeroMsg.settledAt, '');
  assert.equal(zeroMsg.lastMessageAt, '2026-11-10T06:00:00.000Z');

  const settledSecret = byId.get('tid-settled-with-run');
  assert.equal(settledSecret.settled, true);
  assert.ok(!settledSecret.settledAt.includes(SYN_GH_SECRET), 'settledAt must be redacted');

  const malformed = byId.get('tid-malformed-json');
  assert.equal(malformed.settled, false);
  assert.equal(malformed.settledAt, '');
  assert.equal(malformed.lastMessageAt, '2026-11-05T03:00:00.000Z');

  // Date bounds on listSessions() MUST filter against activityTsExpr (so threads settled on 2026-12-02 do NOT match 2026-12-02)
  const dec02List = adapter.listSessions({ since: '2026-12-02', until: '2026-12-02' });
  assert.equal(dec02List.total, 0);
  assert.deepEqual(dec02List.items, []);

  const nov10List = adapter.listSessions({ since: '2026-11-10', until: '2026-11-10' });
  assert.deepEqual(nov10List.items.map(x => x.id), ['tid-zero-msg-settled']);

  // Title fallback branch in searchSessions() MUST also align date bounds to activityTsExpr and expose settled/lastMessageAt
  const titleWrongDay = adapter.searchSessions({ q: 'UniqueTitleAlpha', since: '2026-12-02', until: '2026-12-02' });
  assert.equal(titleWrongDay.total, 0);

  const titleRightDay = adapter.searchSessions({ q: 'UniqueTitleAlpha', since: '2026-11-25', until: '2026-11-25' });
  assert.equal(titleRightDay.total, 1);
  assert.equal(titleRightDay.items[0].id, 'tid-settled-old');
  assert.equal(titleRightDay.items[0].settled, true);
  assert.equal(titleRightDay.items[0].settledAt, '2026-12-02T09:30:00.000Z');
  assert.equal(titleRightDay.items[0].lastMessageAt, '2026-11-25T10:00:00.000Z');

  // getSessionDetail() MUST expose settled, settledAt, and lastMessageAt consistently
  const detailOld = adapter.getSessionDetail('tid-settled-old');
  assert.equal(detailOld.settled, true);
  assert.equal(detailOld.settledAt, '2026-12-02T09:30:00.000Z');
  assert.equal(detailOld.lastMessageAt, '2026-11-25T10:00:00.000Z');

  const detailOvFalse = adapter.getSessionDetail('tid-override-false');
  assert.equal(detailOvFalse.settled, false);
  assert.equal(detailOvFalse.settledAt, '2026-11-20T08:00:00.000Z');
  assert.equal(detailOvFalse.lastMessageAt, '2026-11-28T12:00:00.000Z');
});

test('B2 (Backend + HTTP API): settledFilter capability, exclude_settled across groups/sessions/search, 400 validation, and listActiveTasks independence', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-b2-api-'));
  let srv = null;
  t.after(async () => {
    if (srv) await new Promise(r => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const { dbPath } = buildSettledT3Fixture(tmp);
  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'note.md'), '# Shared Note\n\nSharedSearchToken99 in markdown doc.\n', 'utf8');

  const adapter = createT3Adapter({ dbPath, includeBrain: false });
  assert.equal(adapter.capabilities.activeTasks, true);
  assert.equal(adapter.capabilities.settledFilter, true);

  // Group counts: unfiltered vs excludeSettled (SettledOnlyProj must disappear so sum(groups) === All)
  const groupsAll = adapter.listGroups();
  assert.deepEqual(
    groupsAll.map(g => [g.id, g.count]),
    [
      ['ActiveMix', 5],
      ['SettledOnlyProj', 2],
    ],
  );

  const groupsUnsettled = adapter.listGroups({ excludeSettled: true });
  assert.deepEqual(
    groupsUnsettled.map(g => [g.id, g.count]),
    [['ActiveMix', 4]],
  );
  const listUnsettled = adapter.listSessions({ excludeSettled: true, limit: 50 });
  assert.equal(listUnsettled.total, 4);
  assert.equal(
    groupsUnsettled.reduce((sum, g) => sum + g.count, 0),
    listUnsettled.total,
    'sum(groups) must equal All when excludeSettled is active',
  );
  assert.equal(listUnsettled.items.some(it => it.settled), false);

  // All 3 search branches (FTS5, LIKE/regex scan, title fallback) + empty-q delegation honor excludeSettled
  const ftsExcl = adapter.searchSessions({ q: 'SharedSearchToken99', excludeSettled: true });
  assert.equal(ftsExcl.engine, 'fts5');
  assert.equal(ftsExcl.total, 2);
  assert.deepEqual(ftsExcl.items.map(x => x.id).sort(), ['tid-override-false', 'tid-unsettled-recent']);
  assert.equal(ftsExcl.items.every(x => x.settled === false && Boolean(x.lastMessageAt)), true);

  const likeExcl = adapter.searchSessions({ q: 'Q7', excludeSettled: true });
  assert.equal(likeExcl.engine, 'like-scan');
  assert.deepEqual(likeExcl.items.map(x => x.id), ['tid-unsettled-recent']);

  const rxExcl = adapter.searchSessions({ q: 'SharedSearchToken99|ShortQ7', regex: true, excludeSettled: true });
  assert.equal(rxExcl.engine, 'regex');
  assert.deepEqual(rxExcl.items.map(x => x.id), ['tid-unsettled-recent', 'tid-override-false']);

  const titleExcl = adapter.searchSessions({ q: 'UniqueTitle', excludeSettled: true });
  assert.equal(titleExcl.total, 0);

  const emptyQueryExcl = adapter.searchSessions({ q: '   ', excludeSettled: true });
  assert.equal(emptyQueryExcl.total, 4);

  // AT-1 listActiveTasks MUST NOT be filtered by settled state
  const activeTasks = adapter.listActiveTasks({ nowMs: Date.parse('2026-12-02T07:02:00.000Z') });
  assert.equal(activeTasks.some(x => x.id === 'tid-settled-with-run'), true);

  // HTTP Server verification
  const created = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    t3Db: dbPath,
    mdDirs: [mdDir],
    indexDbPath: path.join(tmp, 'idx.sqlite'),
  });
  srv = created.server;
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const srcRes = await (await fetch(`${base}/api/sources`)).json();
  const t3Src = srcRes.sources.find(s => s.id === 't3');
  assert.equal(t3Src?.capabilities?.settledFilter, true);

  const httpGroups = await (await fetch(`${base}/api/sources/t3/groups?exclude_settled=1`)).json();
  assert.deepEqual(httpGroups.items.map(g => [g.id, g.count]), [['ActiveMix', 4]]);

  const httpPaged = await (await fetch(`${base}/api/sources/t3/sessions?exclude_settled=true&limit=2&offset=0`)).json();
  assert.equal(httpPaged.total, 4);
  assert.equal(httpPaged.hasMore, true);
  assert.equal(httpPaged.items.length, 2);
  assert.equal(httpPaged.items.some(x => x.settled), false);

  const httpCross = await (await fetch(`${base}/api/search?q=SharedSearchToken99&exclude_settled=yes`)).json();
  assert.equal(httpCross.ok, true);
  const t3Cross = httpCross.results.find(r => r.source === 't3');
  const mdCross = httpCross.results.find(r => r.source === 'markdown');
  assert.equal(t3Cross.total, 2);
  assert.equal(t3Cross.items.some(x => x.settled), false);
  assert.equal(mdCross.count, 1, 'non-settledFilter adapters must safely ignore exclude_settled');

  // Invalid boolean values must return HTTP 400 across all 3 routes
  for (const badPath of [
    '/api/sources/t3/groups?exclude_settled=maybe',
    '/api/sources/t3/sessions?exclude_settled=2',
    '/api/search?exclude_settled=invalid',
  ]) {
    const res = await fetch(`${base}${badPath}`);
    assert.equal(res.status, 400, `expected HTTP 400 for ${badPath}`);
    const body = await res.json();
    assert.equal(body.ok, false);
  }
});

test('B2 (Web UI VM): #hideSettled persistence, group fallback, outer .item prefix invariant, live-badge coexistence, and #viewerHead SETTLED cleanup', async () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /id="hideSettledWrap"/);
  assert.match(indexHtml, /id="hideSettled"/);
  assert.match(indexHtml, /id="lblHideSettled"/);
  assert.match(indexHtml, /id="vSettledBadge"/);

  const elementsById = new Map();
  function makeClassList(el) {
    const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
    const sync = () => { el.className = [...set].join(' '); };
    return {
      add(...ns) { ns.forEach(n => n && set.add(n)); sync(); },
      remove(...ns) { ns.forEach(n => set.delete(n)); sync(); },
      toggle(n, force) {
        const next = force === undefined ? !set.has(n) : Boolean(force);
        if (next) set.add(n); else set.delete(n);
        sync();
        return next;
      },
      contains(n) { return set.has(n); },
    };
  }

  function createElement(tag = 'div', id = '') {
    const listeners = new Map();
    const children = [];
    let html = '';
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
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
      contains(target) { return target === el || children.includes(target); },
      get innerHTML() { return html; },
      set innerHTML(v) {
        html = String(v || '');
        children.length = 0;
        const tagRe = /<(div|button|span|input|article|section|tr)\b([^>]*)>/gi;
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
      setAttribute(k, v) { el.attributes.set(k, String(v)); },
      getAttribute(k) { return el.attributes.get(k) ?? null; },
      appendChild(ch) { children.push(ch); return ch; },
      remove() { el.isConnected = false; if (el.id) elementsById.delete(el.id); },
      focus() {},
      select() {},
      scrollIntoView() {},
      normalize() {},
      closest() { return null; },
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
      click() { el.dispatchEvent('click'); },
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
        if (sel === '.item' || sel === '#list .item') return (elementsById.get('list')?.children || []).filter(c => c.classList.contains('item'));
        if (sel === '[data-active-task-id]') return children.filter(c => c.dataset.activeTaskId !== undefined);
        return [];
      },
    };
    el.classList = makeClassList(el);
    if (id) elementsById.set(id, el);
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

  const storage = new Map([
    [
      'aav_bookmarks_v1',
      JSON.stringify([
        {
          source: 't3',
          id: 'tid-settled-old',
          title: 'Starred Settled Thread',
          group: 'SettledOnlyProj',
          settled: true,
          updatedAt: '2026-11-25T10:00:00.000Z',
        },
      ]),
    ],
  ]);

  const fetchedUrls = [];
  const initialGroups = Promise.withResolvers();
  let activeTasksItems = [
    {
      id: 'tid-active',
      threadId: 'tid-active',
      runId: 'run-1',
      source: 't3',
      sourceLabel: 'T3 Code',
      title: 'Live Unsettled Task',
      group: 'ActiveMix',
      workspace: '/work/aav',
      provider: 'antigravity',
      model: 'gemini-4-carbon',
      status: 'running',
      state: 'running',
      isSubagent: false,
      parentThreadId: null,
      pendingKind: null,
      queuedCount: 0,
      stale: false,
      startedAt: '2026-12-02T07:00:00.000Z',
      requestedAt: '2026-12-02T07:00:00.000Z',
      updatedAt: '2026-12-02T07:02:00.000Z',
      latestAction: '🔧 Checking invariants',
    },
  ];

  const allItems = [
    {
      id: 'tid-active',
      source: 't3',
      title: 'Live Unsettled Task',
      group: 'ActiveMix',
      messageCount: 2,
      settled: false,
      settledAt: '',
      lastMessageAt: '2026-12-01T15:00:00.000Z',
      updatedAt: '2026-12-01T15:00:00.000Z',
    },
    {
      id: 'tid-settled-old',
      source: 't3',
      title: 'Old Settled Thread',
      group: 'SettledOnlyProj',
      messageCount: 4,
      settled: true,
      settledAt: '2026-12-02T09:30:00.000Z',
      lastMessageAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-12-02T09:30:00.000Z',
    },
  ];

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
          sources: [
            { id: 't3', label: 'T3 Code', count: 2 },
            { id: 'markdown', label: 'Markdown', count: 1 },
          ],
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
            {
              id: 't3',
              label: 'T3 Code',
              capabilities: { fts: true, regex: true, roleFilter: true, groups: true, exportMd: true, activeTasks: true, settledFilter: true },
            },
            {
              id: 'markdown',
              label: 'Markdown',
              capabilities: { fts: true, regex: true, roleFilter: false, groups: true, exportMd: true },
            },
          ],
        }),
      };
    }
    if (u === '/api/active-tasks') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          count: activeTasksItems.length,
          activeCount: activeTasksItems.length,
          waitingCount: 0,
          staleCount: 0,
          polledAt: '2026-12-02T07:03:00.000Z',
          hasErrors: false,
          errors: [],
          items: activeTasksItems,
        }),
      };
    }
    if (u === '/api/fs/roots') {
      return { status: 200, ok: true, json: async () => ({ ok: true, roots: [] }) };
    }
    if (u.startsWith('/api/sources/t3/groups')) {
      await initialGroups.promise;
      const excl = new URL('http://x' + u).searchParams.get('exclude_settled') === '1';
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          items: excl
            ? [{ id: 'ActiveMix', label: 'ActiveMix', count: 1 }]
            : [
                { id: 'ActiveMix', label: 'ActiveMix', count: 1 },
                { id: 'SettledOnlyProj', label: 'SettledOnlyProj', count: 1 },
              ],
        }),
      };
    }
    if (u === '/api/sources/markdown/groups') {
      return { status: 200, ok: true, json: async () => ({ ok: true, items: [{ id: 'notes', label: 'notes', count: 1 }] }) };
    }
    if (u.startsWith('/api/sources/markdown/sessions?')) {
      return { status: 200, ok: true, json: async () => ({ ok: true, mode: 'list', engine: 'fs', offset: 0, limit: 150, total: 1, hasMore: false, items: [] }) };
    }
    if (u.startsWith('/api/sources/t3/sessions?')) {
      const sp = new URL('http://x' + u).searchParams;
      const excl = sp.get('exclude_settled') === '1';
      const grp = sp.get('group') || '';
      let filtered = excl ? allItems.filter(x => !x.settled) : allItems;
      if (grp) filtered = filtered.filter(x => x.group === grp);
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          mode: 'list',
          engine: 'sqlite',
          offset: 0,
          limit: 150,
          total: filtered.length,
          hasMore: false,
          items: filtered,
        }),
      };
    }
    if (u.startsWith('/api/search?')) {
      const excl = new URL('http://x' + u).searchParams.get('exclude_settled') === '1';
      const t3Filtered = excl ? allItems.filter(x => !x.settled) : allItems;
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          query: '',
          totalHits: t3Filtered.length,
          truncated: false,
          hasErrors: false,
          errors: [],
          results: [{ source: 't3', label: 'T3 Code', engine: 'sqlite', count: t3Filtered.length, total: t3Filtered.length, hasMore: false, items: t3Filtered }],
        }),
      };
    }
    if (u === '/api/sources/t3/sessions/tid-settled-old') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          id: 'tid-settled-old',
          source: 't3',
          group: 'SettledOnlyProj',
          title: 'Old Settled Thread',
          workspace: '',
          settled: true,
          settledAt: '2026-12-02T09:30:00.000Z',
          lastMessageAt: '2026-11-25T10:00:00.000Z',
          createdAt: '2026-11-25T09:00:00.000Z',
          updatedAt: '2026-12-02T09:30:00.000Z',
          messages: [{ id: 'm1', role: 'user', createdAt: '2026-11-25T10:00:00.000Z', text: 'Done work' },
            { id: 'm2', role: 'assistant', runId: 'run-a', text: 'Step report' },
            { id: 'm3', role: 'assistant', runId: 'run-a', text: 'Final reply' },
            { id: 'm4', role: 'assistant', text: 'No run metadata' }],
          activeRun: null,
        }),
      };
    }
    if (u === '/api/sources/t3/sessions/tid-active') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          id: 'tid-active',
          source: 't3',
          group: 'ActiveMix',
          title: 'Live Unsettled Task',
          workspace: '/work/aav',
          settled: false,
          settledAt: '',
          lastMessageAt: '2026-12-01T15:00:00.000Z',
          createdAt: '2026-12-01T14:00:00.000Z',
          updatedAt: '2026-12-01T15:00:00.000Z',
          messages: [{ id: 'm2', role: 'user', createdAt: '2026-12-01T15:00:00.000Z', text: 'Active work' }],
          activeRun: null,
        }),
      };
    }
    if (u.startsWith('/api/docs/manual')) {
      return { status: 200, ok: true, json: async () => ({ ok: true, doc: 'guide', file: 'docs/USER-GUIDE.md', version: '0.3.1', markdown: '# Guide\n\n## Intro\n' }) };
    }
    if (u === '/api/mcp/onboarding') {
      return { status: 200, ok: true, json: async () => ({ ok: true, candidates: [], commands: {} }) };
    }
    if (u === '/api/admin/reload') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          reloaded: true,
          version: '0.3.1',
          sources: [
            { id: 't3', label: 'T3 Code', count: 2 },
            { id: 'markdown', label: 'Markdown', count: 1 },
          ],
          mcp: { configured: false },
        }),
      };
    }
    throw new Error(`Unhandled VM fetch in p-settled-codex: ${u}`);
  };

  const ctx = {
    window: null,
    document: {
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
      addEventListener() {},
    },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    sessionStorage: { getItem: () => null, setItem() {} },
    navigator: { language: 'en-US', clipboard: { writeText() {} } },
    location: { search: '', pathname: '/', hash: '', href: '' },
    history: { replaceState() {} },
    URL,
    URLSearchParams,
    fetch: fetchMock,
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
  await new Promise(r => setTimeout(r, 30));

  assert.ok(fetchedUrls.some(u => u.startsWith('/api/sources/t3/sessions?')), 'list starts while groups are pending');
  initialGroups.resolve();
  await new Promise(resolve => setImmediate(resolve));

  // 1. #hideSettledWrap is visible on T3 source; outer card prefix invariant + .badge.settled + lastMessageAt display
  const hideWrap = elementsById.get('hideSettledWrap');
  const hideChk = elementsById.get('hideSettled');
  assert.equal(hideWrap.classList.contains('vk-hidden'), false, '#hideSettledWrap must unhide on settledFilter source');
  assert.equal(fetchedUrls.includes('/api/sources/t3/groups'), true, 'unfiltered loadGroups must call bare /api/sources/t3/groups');

  const listHtml = elementsById.get('list').innerHTML;
  const cardTags = [...listHtml.matchAll(/<div class="item (?:active)?"[^>]*/g)].map(m => m[0]);
  assert.equal(cardTags.length, 2);
  for (const tag of cardTags) {
    assert.match(
      tag,
      /^<div class="item (?:active)?" data-id="[^"]+" data-src="t3" role="button" tabindex="0"$/,
      'outer .item opening tag must preserve exact VM harness prefix order',
    );
  }
  assert.match(listHtml, /<span class="badge settled"[^>]*>SETTLED<\/span>/, 'settled card must render .badge.settled');
  assert.match(listHtml, /data-live-badge="1"/, 'live badge must coexist with settled cards');
  const expectedLastMsgLocal = ctx.ArchiveViewerTime.fmtBrowserTime('2026-11-25T10:00:00.000Z');
  const bumpedSettleLocal = ctx.ArchiveViewerTime.fmtBrowserTime('2026-12-02T09:30:00.000Z');
  const itemTsTexts = [...listHtml.matchAll(/<span class="aav-item-ts"[^>]*>([^<]+)<\/span>/g)].map(m => m[1]);
  assert.ok(itemTsTexts.includes(expectedLastMsgLocal), 'settled card must display localized lastMessageAt instead of bumped updatedAt');
  assert.equal(itemTsTexts.includes(bumpedSettleLocal), false, 'settled card activity timestamp must not display bumped settle updatedAt');

  // 2. Select group SettledOnlyProj, then toggle #hideSettled -> group disappears so state.group falls back to '' before loadList!
  const settledGroupPill = elementsById.get('groupBar').querySelectorAll('.pill').find(p => p.dataset.grp === 'SettledOnlyProj');
  assert.ok(settledGroupPill, 'SettledOnlyProj group pill must exist when hideSettled is false');
  fetchedUrls.length = 0;
  settledGroupPill.click();
  await new Promise(r => setTimeout(r, 20));

  assert.ok(fetchedUrls.some(u => u.includes('group=SettledOnlyProj')));
  assert.ok(!fetchedUrls.some(u => u.includes('/groups')), 'pill must only reload list');
  fetchedUrls.length = 0;
  hideChk.checked = true;
  hideChk.dispatchEvent('change');
  await new Promise(r => setTimeout(r, 30));

  assert.equal(storage.get('aav_hide_settled_v1'), '1', 'toggling #hideSettled must persist aav_hide_settled_v1');
  assert.ok(fetchedUrls.includes('/api/sources/t3/groups?exclude_settled=1'), 'loadGroups must pass exclude_settled=1');
  const sessionFetchAfterToggle = fetchedUrls.find(u => u.startsWith('/api/sources/t3/sessions?'));
  assert.ok(sessionFetchAfterToggle, 'loadList must fire after toggling #hideSettled');
  assert.match(sessionFetchAfterToggle, /exclude_settled=1/);
  assert.doesNotMatch(sessionFetchAfterToggle, /group=SettledOnlyProj/, 'vanished group must reset state.group to empty');
  assert.doesNotMatch(elementsById.get('list').innerHTML, /Old Settled Thread/);

  // 3. Hot reload preserves exclude_settled=1
  fetchedUrls.length = 0;
  elementsById.get('btnReload').click();
  await new Promise(r => setTimeout(r, 30));
  assert.ok(fetchedUrls.some(u => u.startsWith('/api/sources/t3/sessions?') && u.includes('exclude_settled=1')));

  // 4. Switching to markdown hides #hideSettledWrap; switching to __all__ unhides it and passes exclude_settled=1; __starred__ keeps settled bookmark
  const srcPills = () => elementsById.get('sourceBar').querySelectorAll('.src-pill');
  srcPills().find(p => p.dataset.src === 'markdown').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(hideWrap.classList.contains('vk-hidden'), true, '#hideSettledWrap must hide on non-settledFilter source');

  fetchedUrls.length = 0;
  srcPills().find(p => p.dataset.src === '__all__').click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(hideWrap.classList.contains('vk-hidden'), false, '#hideSettledWrap must show on __all__ when any source supports settledFilter');
  assert.ok(fetchedUrls.some(u => u.startsWith('/api/search?') && u.includes('exclude_settled=1')));

  assert.ok(elementsById.has('sideFavorites'));
  elementsById.get('sideFavorites').querySelectorAll('.src-pill').find(p => p.dataset.src === '__starred__').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(hideWrap.classList.contains('vk-hidden'), true, '#hideSettledWrap must hide on __starred__');
  assert.match(elementsById.get('list').innerHTML, /Starred Settled Thread/, 'Starred view must never silently hide bookmarked settled items');

  // 5. Opening settled session directly shows #vSettledBadge in #viewerHead, and openHelpDoc / openAddonOnboarding / unsettled session clears it
  const starredCard = elementsById.get('list').querySelectorAll('.item')[0];
  starredCard.click();
  await new Promise(r => setTimeout(r, 25));
  const html = elementsById.get('messages').innerHTML;
  assert.match(html, /<details class="turn-progress">[\s\S]*Step report[\s\S]*<\/details>[\s\S]*Final reply[\s\S]*No run metadata/);
  const headBadge = elementsById.get('vSettledBadge');
  assert.equal(headBadge.classList.contains('vk-hidden'), false, 'opening settled session must show #vSettledBadge in #viewerHead');
  assert.equal(elementsById.get('vTitle').textContent, 'Old Settled Thread');

  elementsById.get('btnHelp').click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(headBadge.classList.contains('vk-hidden'), true, 'openHelpDoc must hide #vSettledBadge');

  // Re-open settled session, then open addon onboarding -> must hide #vSettledBadge
  starredCard.click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(headBadge.classList.contains('vk-hidden'), false);

  elementsById.get('searchMcp').querySelectorAll('.src-pill').find(p => p.dataset.src === '__addon__').click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(headBadge.classList.contains('vk-hidden'), true, 'openAddonOnboarding must hide #vSettledBadge');

  // Re-open settled session, then click active unsettled task -> must hide #vSettledBadge
  starredCard.click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(headBadge.classList.contains('vk-hidden'), false);

  const liveMicroCard = elementsById.get('activeTasksList').querySelectorAll('[data-active-task-id]')[0];
  liveMicroCard.click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(headBadge.classList.contains('vk-hidden'), true, 'switching to unsettled session must hide #vSettledBadge');
});

test('B3 (Codex Adapter + LocalSearchIndex): extractMeaningfulCodexTitle header stripping, fallback, Claude isolation, and extractor_version:codex = 2 cache refresh preserving OWNERSHIP_MAGIC & fts_seq', { skip: process.platform !== 'linux' }, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-b3-codex-'));
  let idx = null;
  t.after(() => {
    if (idx) idx.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  assert.equal(typeof claudeCodexMod.extractMeaningfulCodexTitle, 'function', 'must export extractMeaningfulCodexTitle');

  const codexDir = path.join(tmp, 'codex');
  const claudeDir = path.join(tmp, 'claude');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });

  // 1) Multi-message Codex session: msg #1 AGENTS.md + INSTRUCTIONS + permissions, msg #2 environment_context + collaboration_mode, msg #3 real prompt with secret
  const codexRealFp = path.join(codexDir, 'rollout-real.jsonl');
  const codexRealLines = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-02T01:00:00.000Z', payload: { id: 'codex-real-99887766', cwd: '/srv/aav-work' } }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-02T01:00:01.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '# AGENTS.md instructions for /srv/aav-work\n\n<INSTRUCTIONS>\nFollow strict rules.\n</INSTRUCTIONS>\n<permissions instructions>\nsandbox: workspace-write\n</permissions instructions>',
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-02T01:00:02.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: '<environment_context>\n  <cwd>/srv/aav-work</cwd>\n  <shell>bash</shell>\n</environment_context>\n<collaboration_mode>default</collaboration_mode>',
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-02T01:00:03.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: `Audit CodexPromptNeedle42 title extraction with key ${SYN_OPENAI_SECRET}`,
          },
        ],
      },
    }),
    JSON.stringify({
      type: 'response_item',
      timestamp: '2026-12-02T01:00:05.000Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Verified title extraction.' }],
      },
    }),
  ];
  fs.writeFileSync(codexRealFp, codexRealLines.join('\n') + '\n', 'utf8');

  // 2) Same-message tail after bootstrap wrappers
  const codexInlineFp = path.join(codexDir, 'rollout-inline.jsonl');
  fs.writeFileSync(
    codexInlineFp,
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-02T02:00:00.000Z', payload: { id: 'codex-inline-11223344', cwd: '' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-02T02:00:01.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '# AGENTS.md instructions\n<INSTRUCTIONS>rules</INSTRUCTIONS>\n<environment_context>ctx</environment_context>\nInlineRemainderPrompt88 after wrappers',
            },
          ],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 3) Bootstrap-only Codex session -> must fall back cleanly to `Codex <id8>`
  const codexBootOnlyFp = path.join(codexDir, 'rollout-bootonly.jsonl');
  fs.writeFileSync(
    codexBootOnlyFp,
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-02T03:00:00.000Z', payload: { id: '87654321-abcd-ef00-1111-222233334444', cwd: '/srv/aav-work' } }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-02T03:00:01.000Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions for /srv/aav-work\n<INSTRUCTIONS>\nOnly bootstrap\n</INSTRUCTIONS>' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-02T03:00:02.000Z',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Ready.' }],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 4) Claude session starting with `<environment_context>` MUST NOT be stripped by Codex-only helper
  const claudeFp = path.join(claudeDir, 'claude-keep.jsonl');
  fs.writeFileSync(
    claudeFp,
    [
      JSON.stringify({ sessionId: 'claude-iso-1', cwd: '', timestamp: '2026-12-02T04:00:00.000Z', type: 'user', message: { role: 'user', content: '<environment_context>LiteralClaudeTag</environment_context> Keep Claude Title' } }),
      JSON.stringify({ sessionId: 'claude-iso-1', cwd: '', timestamp: '2026-12-02T04:00:02.000Z', type: 'assistant', message: { role: 'assistant', content: 'Claude reply KeepClaudeBody99' } }),
    ].join('\n') + '\n',
    'utf8',
  );

  // Fix deterministic mtimes so we can assert zero file-stat mutation during index upgrade
  const fixedDate = new Date('2026-12-02T04:05:00.000Z');
  for (const fp of [codexRealFp, codexInlineFp, codexBootOnlyFp, claudeFp]) {
    fs.utimesSync(fp, fixedDate, fixedDate);
  }

  const idxPath = path.join(tmp, 'derived-cache.sqlite');
  idx = createLocalSearchIndex({ dbPath: idxPath });

  const claudeAdapter = claudeCodexMod.createClaudeAdapter({ dir: claudeDir, ttlMs: 0, localIndex: idx });
  const claudeList = claudeAdapter.listSessions();
  assert.equal(claudeList.items.length, 1);
  assert.match(claudeList.items[0].title, /^<environment_context>LiteralClaudeTag/, 'Claude adapter must not strip Codex XML wrappers');

  const codexAdapter = claudeCodexMod.createCodexAdapter({ dir: codexDir, ttlMs: 0, localIndex: idx });
  const codexList = codexAdapter.listSessions();
  const codexMap = new Map(codexList.items.map(it => [it.id, it]));

  const realItem = codexMap.get('codex-real-99887766');
  assert.ok(realItem);
  assert.match(realItem.title, /^Audit CodexPromptNeedle42 title extraction/);
  assert.ok(!realItem.title.includes(SYN_OPENAI_SECRET), 'Codex extracted title must redact secrets');
  assert.doesNotMatch(realItem.title, /AGENTS\.md|<INSTRUCTIONS>|<environment_context>/i);

  const inlineItem = codexMap.get('codex-inline-11223344');
  assert.equal(inlineItem.title, 'InlineRemainderPrompt88 after wrappers');

  const bootItem = codexMap.get('87654321-abcd-ef00-1111-222233334444');
  assert.equal(bootItem.title, 'Codex 87654321');

  // Sync both sources once, then simulate a pre-B3 stale index_meta/index_fts cache (with unchanged file mtime/size!)
  claudeAdapter.syncIndex();
  codexAdapter.syncIndex();

  const markerBefore = JSON.parse(fs.readFileSync(`${idxPath}.aav-cache-meta`, 'utf8'));
  assert.equal(markerBefore.magic, 'agent-archive-viewer-derived-index-v4');
  idx.close();
  idx = null;

  // Mutate derived SQLite cache to pre-B3 state (extractor_version:codex missing/1, stale '# AGENTS.md instructions...' titles)
  const rawDb = new DatabaseSync(idxPath);
  const claudeMetaBefore = rawDb.prepare("SELECT fts_rowid FROM index_meta WHERE source = 'claude'").get();
  const maxRowidBefore = Number(rawDb.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM index_fts').get().m);
  rawDb.exec(`
    UPDATE index_meta SET title = '# AGENTS.md instructions for /srv/aav-work' WHERE source = 'codex';
    UPDATE index_fts SET title = '# AGENTS.md instructions for /srv/aav-work'
      WHERE rowid IN (SELECT fts_rowid FROM index_meta WHERE source = 'codex');
    DELETE FROM index_state WHERE key = 'extractor_version:codex';
  `);
  rawDb.close();

  // Reopen LocalSearchIndex on same file + .aav-cache-meta WITHOUT touching .jsonl mtimes/sizes
  idx = createLocalSearchIndex({ dbPath: idxPath });
  const upgradedCodex = claudeCodexMod.createCodexAdapter({ dir: codexDir, ttlMs: 0, localIndex: idx });
  const searchAfter = upgradedCodex.searchSessions({ q: 'CodexPromptNeedle42' });
  assert.equal(searchAfter.engine, 'local-fts5');
  assert.equal(searchAfter.total, 1);
  assert.match(searchAfter.items[0].title, /^Audit CodexPromptNeedle42 title extraction/);
  assert.doesNotMatch(searchAfter.items[0].title, /AGENTS\.md/);

  // Fallback title `Codex 87654321` must also be indexed and searchable in FTS5 title column
  const fallbackSearch = upgradedCodex.searchSessions({ q: 'Codex 87654321' });
  assert.equal(fallbackSearch.total, 1);
  assert.equal(fallbackSearch.items[0].title, 'Codex 87654321');

  // Verify .aav-cache-meta OWNERSHIP_MAGIC stayed intact, claude fts_rowid was untouched, and new codex fts_rowids strictly advanced above maxRowidBefore
  const stAfter = idx.stats();
  assert.equal(stAfter.ok, true);
  assert.equal(stAfter.available, true);
  assert.equal(stAfter.degradedReason, null);
  const markerAfter = JSON.parse(fs.readFileSync(`${idxPath}.aav-cache-meta`, 'utf8'));
  assert.equal(markerAfter.magic, 'agent-archive-viewer-derived-index-v4');

  idx.close();
  idx = null;
  const verifyDb = new DatabaseSync(idxPath, { open: true, readOnly: true });
  const extVerRow = verifyDb.prepare("SELECT val FROM index_state WHERE key = 'extractor_version:codex'").get();
  assert.equal(extVerRow?.val, '2');
  const claudeMetaAfter = verifyDb.prepare("SELECT fts_rowid FROM index_meta WHERE source = 'claude'").get();
  assert.equal(claudeMetaAfter.fts_rowid, claudeMetaBefore.fts_rowid, 'non-codex rows must not be wiped during codex extractor upgrade');
  const codexRowidsAfter = verifyDb.prepare("SELECT fts_rowid, title FROM index_meta WHERE source = 'codex'").all();
  assert.equal(codexRowidsAfter.length, 3);
  for (const r of codexRowidsAfter) {
    assert.ok(Number(r.fts_rowid) > maxRowidBefore, `re-indexed codex fts_rowid (${r.fts_rowid}) must exceed prior fts_seq high-water mark (${maxRowidBefore})`);
    assert.doesNotMatch(r.title, /AGENTS\.md/);
  }
  verifyDb.close();
});
