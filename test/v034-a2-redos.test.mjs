// v0.3.4 A2 contract (AUD-034-02): ReDoS hardening for user regular expressions.
// Static guard for adjacent overlapping unbounded quantifiers, a measured worker-side
// pre-filter that rejects super-quadratic patterns, a regex-specific worker deadline,
// a 32,768-char per-field cap for regex matching, and streaming T3 row reads.
// Written by the primary model; protected path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { assertRegexFastOnProbes, compileUserRegex } from '../lib/core/query-utils.mjs';
import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

const REGEX_FIELD_CAP = 32 * 1024;

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return dir;
}

function writeMd(dir, name, userText, title = name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `---\ntitle: ${title}\n---\n\n## user\n${userText}\n\n## assistant\nok\n`);
}

function buildT3Db(dir, rows, titles = []) {
  const dbPath = path.join(dir, 'statev2.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
      created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, updated_at TEXT,
      streaming INTEGER DEFAULT 0, payload_json TEXT);
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'A2Proj', dir);
  const insThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)');
  const insMsg = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)');
  const insFts = db.prepare('INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (?, ?)');
  db.exec('BEGIN');
  rows.forEach((text, i) => {
    const tid = `a2a2a2a2-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const ts = new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString();
    insThread.run(tid, 'p1', titles[i] ?? `A2 thread ${i}`, 'codex', ts, ts, '{}');
    const { lastInsertRowid } = insMsg.run(`m${i}`, tid, 'user', ts, ts, JSON.stringify({ createdBy: 'user', text }));
    insFts.run(lastInsertRowid, text);
  });
  db.exec('COMMIT');
  db.close();
  return dbPath;
}

async function listen(t, opts) {
  const ctx = createArchiveViewerServer({ host: '127.0.0.1', port: 0, disableAutoDiscovery: true, eagerConnect: false, ...opts });
  await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    if (typeof ctx.close === 'function') await ctx.close();
    else await new Promise(r => ctx.server.close(() => r()));
  });
  return `http://127.0.0.1:${ctx.server.address().port}`;
}

async function getJson(url) {
  const start = performance.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json, ms: performance.now() - start };
}

test('A2.1: the static guard rejects adjacent overlapping unbounded quantifiers and keeps common patterns', () => {
  const rejected = ['a+a+b', '\\w+\\d+x', '.*.*=', '[a-z]+\\w*!', 'a+_?a+b', 'x\\s*\\s+y', '\\d+[0-9]*$', 'é+É+', '\\01+\\x01+', '[\\b]+\\x08+', '\\S+é+', '(?<g>a)+a+b', '[\\S]+é+', '(?<g>a+)+b'];
  for (const p of rejected) {
    assert.throws(() => compileUserRegex(p, 'i'), err => err.statusCode === 400 && /Unsafe regular expression/i.test(err.message), `must reject ${p}`);
  }
  assert.throws(() => compileUserRegex('^(?:ab)+(?:ab)+$', 'i'),
    err => err.statusCode === 400 && /Unsafe regular expression/i.test(err.message));
  const accepted = [
    '\\w+-\\w+', 'foo.*bar', 'error:\\s+\\d+', '^##\\s+user', '(foo|bar)baz', '[A-Z]{3}-\\d+',
    '\\w+@\\w+\\.com', '.*zzqq', 'a+b+c', '\\d+\\.\\d+', 'A1RegexNeedle-\\d{5}', '\\bTODO\\b',
    '(foo,)+(bar,)+', '\\x61+1+', 'é+中+', '\\0+0+', '\\p+\\d+', 'ß+ẞ+', '\\u{110000}', '\\s+é+', '(?:\\bfoo)+\\x08+', '\\s+\\S+', '[]+a+', '(?<g>a)+b+', '[\\S]+\\s+', '[^]a+', '^(?:ab)+a+$',
  ];
  for (const p of accepted) {
    assert.doesNotThrow(() => compileUserRegex(p, 'i'), `must accept ${p}`);
  }
});

test('A2.2: the measured pre-filter rejects super-quadratic patterns over HTTP without touching the event loop', async t => {
  const tmp = makeTempDir(t, 'aav-a2-measure-');
  const md = path.join(tmp, 'md');
  writeMd(md, 'needle', 'A2MeasureNeedle-12345 lives here');
  writeMd(md, 'plain', 'nothing to see');
  writeMd(md, 'separated', 'ababaaa');
  const dbPath = buildT3Db(tmp, ['A2MeasureNeedle-67890 in t3', 'other', 'ababaaa']);
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ disableAutoDiscovery: true, sources: { markdown: { dirs: [md] }, t3: { dbPath } } }));
  const base = await listen(t, { configPath: cfg });

  let last = performance.now();
  let maxGap = 0;
  const probe = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 10);
  t.after(() => clearInterval(probe));

  // Cubic and worse in V8; none is caught by the static guard (literal separators).
  const measuredPatterns = ['\\w+a\\w+!', '.*a.*a.*!'];
  for (const pattern of measuredPatterns) assert.doesNotThrow(() => compileUserRegex(pattern, 'i'));
  for (const p of measuredPatterns) {
    for (const route of ['/api/sources/markdown/sessions', '/api/sources/t3/sessions']) {
      const r = await getJson(`${base}${route}?regex=1&q=${encodeURIComponent(p)}`);
      assert.equal(r.status, 400, `${route} ${p} must be rejected: ${r.text.slice(0, 200)}`);
      assert.match(String(r.json?.error || ''), /regular expression/i);
      assert.ok(r.ms < 5000, `${route} ${p} rejection took ${r.ms.toFixed(0)}ms`);
    }
  }
  // Quadratic and linear patterns stay usable.
  for (const p of ['.*zzqq', 'A2MeasureNeedle-\\d{5}', '\\w+@\\w+\\.com', 'foo.*bar']) {
    const r = await getJson(`${base}/api/sources/markdown/sessions?regex=1&q=${encodeURIComponent(p)}`);
    assert.equal(r.status, 200, `${p} must be accepted: ${r.text.slice(0, 200)}`);
  }
  const hit = await getJson(`${base}/api/sources/markdown/sessions?regex=1&q=${encodeURIComponent('A2MeasureNeedle-\\d{5}')}`);
  assert.deepEqual(hit.json.items.map(i => i.title), ['needle']);
  const t3hit = await getJson(`${base}/api/sources/t3/sessions?regex=1&q=${encodeURIComponent('A2MeasureNeedle-\\d{5}')}`);
  assert.equal(t3hit.status, 200);
  assert.equal(t3hit.json.items.length, 1);
  for (const source of ['markdown', 't3']) {
    const r = await getJson(`${base}/api/sources/${source}/sessions?regex=1&q=${encodeURIComponent('^(?:ab)+a+$')}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.items.map(i => i.snippet), ['ababaaa']);
  }

  clearInterval(probe);
  assert.ok(maxGap < 250, `event loop stalled ${maxGap.toFixed(0)}ms`);
});

test('A2.3: a regex job is stopped at the regex-specific deadline and the pool keeps serving', async t => {
  const tmp = makeTempDir(t, 'aav-a2-deadline-');
  const md = path.join(tmp, 'md');
  // `.*zzqq` is quadratic (accepted) but takes about a second per 32 KiB line.
  for (let i = 0; i < 12; i++) writeMd(md, `slow-${i}`, 'a'.repeat(REGEX_FIELD_CAP));
  writeMd(md, 'fast', 'A2DeadlineNeedle here');
  const config = { onlySources: ['markdown'], sources: { markdown: { dirs: [md] } } };
  const pool = createFileSearchWorkerPool({ getConfig: () => config, maxWorkers: 1, regexTimeoutMs: 400 });
  t.after(() => pool.close());

  const start = performance.now();
  await assert.rejects(
    pool.search('markdown', { q: '.*zzqq', regex: true }),
    err => err.code === 'REGEX_TIMEOUT' && err.statusCode === 504,
  );
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 3000, `regex deadline fired after ${elapsed.toFixed(0)}ms`);

  const ordinary = await pool.search('markdown', { q: 'A2DeadlineNeedle' });
  assert.deepEqual(ordinary.items.map(i => i.title), ['fast']);
  const quick = await pool.search('markdown', { q: 'A2DeadlineNeedle', regex: true });
  assert.deepEqual(quick.items.map(i => i.title), ['fast'], 'a fast regex still completes within the deadline');
});

test('A2.4: regex matching reads at most 32 KiB per field and reports the cap; plain search is unchanged', async t => {
  const tmp = makeTempDir(t, 'aav-a2-cap-');
  const md = path.join(tmp, 'md');
  writeMd(md, 'early', `${'x '.repeat(10_000)}A2CapCanaryEarly`);
  writeMd(md, 'late', `${'y '.repeat(20_000)}A2CapCanaryLate`);
  const dbPath = buildT3Db(tmp, [`${'x '.repeat(10_000)}A2CapCanaryEarly`, `${'y '.repeat(20_000)}A2CapCanaryLate`]);
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ disableAutoDiscovery: true, sources: { markdown: { dirs: [md] }, t3: { dbPath } } }));
  const base = await listen(t, { configPath: cfg });

  const q = encodeURIComponent('A2CapCanary\\w+');
  const mdRes = await getJson(`${base}/api/sources/markdown/sessions?regex=1&q=${q}`);
  assert.equal(mdRes.status, 200, mdRes.text);
  assert.deepEqual(mdRes.json.items.map(i => i.title), ['early'], 'match beyond 32 KiB must not be found by regex');
  assert.equal(mdRes.json.regexFieldCapped, true);
  assert.doesNotMatch(JSON.stringify(mdRes.json.items), /A2CapCanaryLate/);

  const t3Res = await getJson(`${base}/api/sources/t3/sessions?regex=1&q=${q}`);
  assert.equal(t3Res.status, 200, t3Res.text);
  assert.equal(t3Res.json.items.length, 1);
  assert.match(JSON.stringify(t3Res.json.items[0]), /A2CapCanaryEarly/);
  assert.equal(t3Res.json.regexFieldCapped, true);

  const plain = await getJson(`${base}/api/sources/markdown/sessions?q=A2CapCanaryLate`);
  assert.equal(plain.status, 200);
  assert.deepEqual(plain.json.items.map(i => i.title), ['late'], 'plain search is not capped at 32 KiB');

  // Synthetic end-of-field ($) matches must not fire at the 32,768-char cutoff, and snippets must select the qualifying match.
  const boundaryMd = path.join(tmp, 'md-boundary');
  const pad = 'a'.repeat(REGEX_FIELD_CAP - 4);
  writeMd(boundaryMd, 'boundary', `START${'b'.repeat(REGEX_FIELD_CAP - 9)}mark_suffix`, 'cap-boundary-doc');
  writeMd(boundaryMd, 'tail', `${pad}tail_suffix`, 'cap-tail-doc');
  const bCfg = path.join(tmp, 'b-config.json');
  const bTmp = path.join(tmp, 'b-t3');
  fs.mkdirSync(bTmp, { recursive: true });
  const bDb = buildT3Db(bTmp, [`START${'b'.repeat(REGEX_FIELD_CAP - 9)}mark_suffix`]);
  fs.writeFileSync(bCfg, JSON.stringify({ disableAutoDiscovery: true, sources: { markdown: { dirs: [boundaryMd] }, t3: { dbPath: bDb } } }));
  const bBase = await listen(t, { configPath: bCfg });

  for (const pat of ['tailx?$', 'ma(?=rk$)']) {
    const r = await getJson(`${bBase}/api/sources/markdown/sessions?regex=1&q=${encodeURIComponent(pat)}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 0, `${pat} must not match synthetic cutoff`);
  }
  for (const route of ['/api/sources/markdown/sessions', '/api/sources/t3/sessions']) {
    const r = await getJson(`${bBase}${route}?regex=1&q=${encodeURIComponent('^START(?=.*mark$)|rk')}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 1);
    assert.match(r.json.items[0].snippet, /rk/, `${route} snippet must select qualifying match`);
  }
  const wsBody = `START  literal${'c'.repeat(REGEX_FIELD_CAP - 30)}NEEDLE  HERE_tail_suffix`;
  writeMd(boundaryMd, 'ws-snippet', wsBody, 'cap-ws-doc');
  const wsTmp = path.join(tmp, 'ws-t3');
  fs.mkdirSync(wsTmp, { recursive: true });
  const wsDb = buildT3Db(wsTmp, [wsBody]);
  const wsCfg = path.join(tmp, 'ws-config.json');
  fs.writeFileSync(wsCfg, JSON.stringify({ disableAutoDiscovery: true, sources: { markdown: { dirs: [boundaryMd] }, t3: { dbPath: wsDb } } }));
  const wsBase = await listen(t, { configPath: wsCfg });
  for (const route of ['/api/sources/markdown/sessions', '/api/sources/t3/sessions']) {
    const r = await getJson(`${wsBase}${route}?regex=1&q=${encodeURIComponent('^START literal|NEEDLE  HERE|tail$')}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 1);
    assert.match(r.json.items[0].snippet, /NEEDLE/, `${route} snippet must select qualifying whitespace match`);
    assert.ok(r.json.items[0].snippet.length <= 222, `${route} snippet must stay bounded`);
  }
});

test('A2.5: T3 regex scans preserve totals and paging across multi-page results', async t => {
  const tmp = makeTempDir(t, 'aav-a2-batch-');
  const n = 1234;
  const rows = Array.from({ length: n }, (_, i) => `A2Batch-${String(i).padStart(5, '0')} body`);
  const dbPath = buildT3Db(tmp, rows);
  const base = await listen(t, { t3Db: dbPath });

  const q = encodeURIComponent('A2Batch-\\d{5}');
  const first = await getJson(`${base}/api/sources/t3/sessions?regex=1&q=${q}&limit=50&offset=0`);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.total, n);
  assert.equal(first.json.items.length, 50);
  assert.notEqual(first.json.regexFieldCapped, true, 'no cap flag when no tested field exceeds 32 KiB');
  const tail = await getJson(`${base}/api/sources/t3/sessions?regex=1&q=${q}&limit=50&offset=1200`);
  assert.equal(tail.json.total, n);
  assert.equal(tail.json.items.length, n - 1200);
  assert.equal(tail.json.hasMore, false);
  const ids = new Set([...first.json.items, ...tail.json.items].map(i => i.id));
  assert.equal(ids.size, 50 + (n - 1200), 'pages must not overlap');
});

test('A2.6: folded headers inside Markdown and T3 search snippets retain their redaction marker', async t => {
  const tmp = makeTempDir(t, 'aav-a2-snippet-redaction-');
  const md = path.join(tmp, 'md');
  const sample = 'synthetic-snippet-value';
  const body = `${'before '.repeat(30)}Authorization:\n  Bearer ${sample}\nVISIBLE  MATCH\n${'after '.repeat(45)}`;
  writeMd(md, 'folded', body);
  const dbPath = buildT3Db(tmp, [body]);
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ sources: { markdown: { dirs: [md] }, t3: { dbPath } } }));
  const base = await listen(t, { configPath: cfg });

  for (const source of ['markdown', 't3']) {
    const r = await getJson(`${base}/api/sources/${source}/sessions?regex=1&q=${encodeURIComponent('VISIBLE  MATCH')}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 1);
    const { snippet } = r.json.items[0];
    assert.match(snippet, /Authorization: Bearer \[REDACTED\] VISIBLE MATCH/, source);
    assert.ok(!snippet.includes(sample), source);
    assert.ok(snippet.length <= 222, source);
  }
});

test('A2.7: Markdown snippet keeps a visible regex match next to a preserved function call', async t => {
  const tmp = makeTempDir(t, 'aav-a2-snippet-offset-');
  const md = path.join(tmp, 'md');
  writeMd(md, 'call', `Authorization:\n  Bearer synthetic-offset-value\nconst token = ${'generate'.repeat(35)}(OFFSET_MATCH);`);
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ sources: { markdown: { dirs: [md] } } }));
  const base = await listen(t, { configPath: cfg });
  const r = await getJson(`${base}/api/sources/markdown/sessions?regex=1&q=${encodeURIComponent('\\(OFFSET_MATCH')}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.items.length, 1);
  assert.match(r.json.items[0].snippet, /generate\(OFFSET_MATCH\);/);
  assert.ok(r.json.items[0].snippet.length <= 222);
});

test('A2.8: excerpts render the full field when a folded header crosses the regex cap', async t => {
  const tmp = makeTempDir(t, 'aav-a2-snippet-cap-');
  const md = path.join(tmp, 'md');
  const sample = 'synthetic-cap-value';
  const prefix = 'CAP_DISPLAY Authorization:\n  "Bearer ';
  const body = `${'.'.repeat(REGEX_FIELD_CAP - prefix.length - 4)}${prefix}${sample}" AFTER_CAP`;
  writeMd(md, 'cap', body);
  const dbPath = buildT3Db(tmp, [body]);
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ sources: { markdown: { dirs: [md] }, t3: { dbPath } } }));
  const base = await listen(t, { configPath: cfg });

  for (const source of ['markdown', 't3']) {
    const url = `${base}/api/sources/${source}/sessions?regex=1&q=`;
    const r = await getJson(`${url}CAP_DISPLAY`);
    assert.equal(r.status, 200);
    assert.equal(r.json.items.length, 1);
    assert.equal(r.json.regexFieldCapped, true);
    const { snippet } = r.json.items[0];
    assert.match(snippet, /CAP_DISPLAY Authorization: "Bearer \[REDACTED\]" AFTER_CAP/, source);
    assert.ok(!snippet.includes(sample), source);
    assert.ok(snippet.length <= 222, source);

    const outside = await getJson(`${url}AFTER_CAP`);
    assert.equal(outside.status, 200);
    assert.equal(outside.json.items.length, 0);
  }
});

test('A2.9: a T3 title-only hit redacts the display title and returns a bounded excerpt', async t => {
  const tmp = makeTempDir(t, 'aav-a2-title-snippet-');
  const sample = 'synthetic-title-value';
  const title = `${'before '.repeat(40)}Authorization:\n  Bearer ${sample}\nTITLE  MATCH ${'after '.repeat(40)}`;
  const dbPath = buildT3Db(tmp, ['ordinary message'], [title]);
  const base = await listen(t, { t3Db: dbPath });
  const result = await getJson(`${base}/api/sources/t3/sessions?regex=1&q=${encodeURIComponent('TITLE  MATCH')}`);
  assert.equal(result.status, 200);
  assert.equal(result.json.items.length, 1);
  const [hit] = result.json.items;
  assert.equal(hit.role, 'title');
  for (const text of [hit.title, hit.snippet]) {
    assert.match(text, /Authorization: Bearer \[REDACTED\] TITLE MATCH/);
    assert.ok(!text.includes(sample));
  }
  assert.match(hit.snippet, /^\[title\] /);
  assert.ok(hit.snippet.length <= 222);
});

test('A2.4 boundary: regex caps multibyte fields in UTF-16 units', async t => {
  const tmp = makeTempDir(t, 'aav-a2-exact-cap-');
  const md = path.join(tmp, 'md');
  const needle = 'ExactCapNeedle';
  const exact = `${'界'.repeat(REGEX_FIELD_CAP - needle.length)}${needle}`;
  writeMd(md, 'exact', exact);
  const dbPath = buildT3Db(tmp, [exact, `界${exact}`], ['exact', 'over']);
  const cfg = path.join(tmp, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ sources: { markdown: { dirs: [md] }, t3: { dbPath } } }));
  const base = await listen(t, { configPath: cfg });

  for (const source of ['markdown', 't3']) {
    const result = await getJson(`${base}/api/sources/${source}/sessions?regex=1&q=${needle}`);
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(result.json.items.map(i => i.title), ['exact']);
    assert.equal(Boolean(result.json.regexFieldCapped), source === 't3');
  }
  const ordinary = await getJson(`${base}/api/sources/t3/sessions?q=${needle}`);
  assert.equal(ordinary.status, 200, ordinary.text);
  assert.deepEqual(ordinary.json.items.map(i => i.title).sort(), ['exact', 'over']);
});

test('A2.5 sentinel: T3 sets truncated only when an extra candidate exists', async t => {
  const tmp = makeTempDir(t, 'aav-a2-sentinel-');
  for (const count of [10_000, 10_001]) {
    const dir = path.join(tmp, String(count));
    fs.mkdirSync(dir);
    const dbPath = buildT3Db(dir, Array.from({ length: count }, (_, i) =>
      i === 0 ? 'BatchBoundOldest' : 'BatchBound'));
    // This case checks the row cap, not the deadline (A2.3 default covers
    // 5000 ms); a 10,000-row scan needs headroom on loaded 2-vCPU hosts.
    const base = await listen(t, { t3Db: dbPath, fileSearchPoolOptions: { regexTimeoutMs: 30_000 } });
    const result = await getJson(`${base}/api/sources/t3/sessions?regex=1&q=BatchBound(?:Oldest)?&limit=1&offset=9999`);
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.total, 10_000);
    assert.equal(Boolean(result.json.truncated), count === 10_001);
    assert.equal(result.json.items.length, 1);
    assert.equal(result.json.items[0].snippet.includes('Oldest'), count === 10_000);
  }
});

test('A2.3 default: regex jobs have a 5000 ms deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pool = createFileSearchWorkerPool({ getConfig: () => ({}), maxWorkers: 1 });
  t.after(() => pool.close());
  const controller = new AbortController();
  const aborted = new Error('test cleanup');
  let error;
  const job = pool.search('markdown', { q: 'DeadlineCanary', regex: true },
    { signal: controller.signal }).catch(reason => { error = reason; });
  try {
    t.mock.timers.tick(4999);
    await Promise.resolve();
    assert.equal(error, undefined, 'regex deadline must not expire early');
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(error?.code, 'REGEX_TIMEOUT', 'regex deadline must expire at 5000 ms');
    assert.equal(error.statusCode, 504);
  } finally {
    controller.abort(aborted);
    await job;
  }
});

test('A2.10: bounded alternating, 3-digit nested, and alternation-tail ReDoS patterns are rejected quickly without harming valid regexes', () => {
  // Exact repeat counts starting with `1` (>=10, e.g. `{100}`) must be caught by the static guard
  // before reaching assertRegexFastOnProbes (which would hang on `(a?){100}a{100}Q`).
  for (const pat of ['(a?){100}a{100}Q', '(a?){10}a{10}Q', '(?:a{1,2}){10}Q', '((?:a){1,2}){10}Q']) {
    assert.throws(
      () => compileUserRegex(pat, 'i'),
      err => err.statusCode === 400 && /Unsafe regular expression/i.test(err.message),
      `static guard must reject ${pat}`,
    );
  }

  // Alternating bounded-repeat and alternation-tail patterns must be rejected promptly by the probe pre-filter
  // (or static guard) instead of passing silently to a 5s worker timeout.
  for (const pat of ['(?:ab){1,1000}(?:ab){1,1000}Q', '(a|b)*a(a|b){20}Q']) {
    const start = performance.now();
    assert.throws(
      () => assertRegexFastOnProbes(compileUserRegex(pat, 'i'), pat),
      err => err.statusCode === 400 && (err.code === 'REGEX_UNSAFE' || /Unsafe regular expression/i.test(err.message)),
      `guard/probe must reject ${pat}`,
    );
    const dt = performance.now() - start;
    assert.ok(dt < 2000, `rejecting ${pat} took ${dt.toFixed(0)}ms`);
  }

  // Legitimate regexes (including fixed inner repeats, whitespace before `{10}`, `{1}` non-repeating group,
  // and short bounded repeats) must remain accepted.
  for (const pat of [
    '(a?){1}a{1}Q',
    '(?:ab){1,10}',
    '(?:foo){2,4}bar',
    '^(?:[0-9]{2}-){10}$',
    '^(?:a+) {10}$',
    '((?:a){2}){10}',
    'error:\\s+\\d+',
    '[A-Za-z0-9_-]{3,20}',
  ]) {
    assert.doesNotThrow(
      () => assertRegexFastOnProbes(compileUserRegex(pat, 'i'), pat),
      `must accept legitimate pattern ${pat}`,
    );
  }

  // Probe inputs must never exceed the documented 1024 UTF-16 code-unit cap even for 3-char units.
  const seenProbeLengths = [];
  assertRegexFastOnProbes({ test(str) { seenProbeLengths.push(str.length); return false; } }, '(?:foo){2,4}bar');
  assert.ok(seenProbeLengths.length > 0 && Math.max(...seenProbeLengths) <= 1024, `probe exceeded 1024: ${Math.max(...seenProbeLengths)}`);
});

test('A2.11 (AUD-034-21): >4-char repeating units, punctuation/whitespace/escape 3-char units, alternation branches, hex/unicode escapes, and case-sensitive units are caught at <=1024 probe cap without harming legitimate queries', () => {
  const longAndPunctUnits = [
    'abcde',
    'abcdef',
    'abcdefgh',
    'foobar',
    'ab1_x',
    'token',
    'foo_bar_baz',
    'a1b2c3d4',
    '0123456789abcdef',
    'a:b',
    'a=b',
    'a b',
    'a,b',
    'a!b',
    'a<b',
    'a>b',
    String.raw`a\-b`,
    String.raw`a\:b`,
    String.raw`a\.b`,
    String.raw`\x61\x62\x63\x64\x65`,
    String.raw`\u0074\u006f\u006b\u0065\u006e`,
    'foo_bar|abcde',
    'a:b|c=d',
  ];

  for (const unit of longAndPunctUnits) {
    const pat = `(?:${unit}){1,100}(?:${unit}){1,100}(?:${unit}){1,100}Q`;
    // This rejection must not depend on processor speed or timer resolution.
    assert.throws(() => compileUserRegex(pat, 'i'), { statusCode: 400, code: 'REGEX_UNSAFE' });
    const start = performance.now();
    assert.throws(
      () => assertRegexFastOnProbes(compileUserRegex(pat, 'i'), pat),
      err => err.statusCode === 400 && (err.code === 'REGEX_UNSAFE' || /Unsafe regular expression/i.test(err.message)),
      `AUD-034-21 probe must reject ${pat}`,
    );
    const dt = performance.now() - start;
    assert.ok(dt < 2000, `rejecting ${pat} took ${dt.toFixed(0)}ms`);
  }

  // Case-sensitive RegExp (without 'i' flag) with uppercase literal unit must also be caught.
  // Use uppercase letters without 'B' (which static backref stripping maps to backref sentinel) to isolate probe behavior.
  const csPat = '(?:ACDEF){1,100}(?:ACDEF){1,100}(?:ACDEF){1,100}Q';
  assert.throws(
    () => assertRegexFastOnProbes(compileUserRegex(csPat, ''), csPat),
    err => err.statusCode === 400 && err.code === 'REGEX_UNSAFE',
    'case-sensitive uppercase repeating unit must be probed without forced lowercasing',
  );

  // Named capturing group header `(?<longgroupname>...)` must not pollute unit extraction or misclassify safe regexes.
  for (const safePat of [
    '(?:error){1,2}(?:warn){1,2}',
    String.raw`(?<longgroupname>error|warn):\s+\d+`,
    '(?:foo_bar){1,4}baz',
    String.raw`(?:a:b){1,3}\s+(?:c=d){1,3}`,
  ]) {
    assert.doesNotThrow(
      () => assertRegexFastOnProbes(compileUserRegex(safePat, 'i'), safePat),
      `must accept legitimate pattern ${safePat}`,
    );
  }

  // Verify probe cap remains strictly <= 1024 and unit count stays bounded (<= 16 * 5 = 80 probe runs).
  const probeCalls = [];
  assertRegexFastOnProbes(
    { ignoreCase: false, test(str) { probeCalls.push(str.length); return false; } },
    '(?:abcdefgh){1,50}(?:a:b|c=d){1,50}xyz_123',
  );
  assert.ok(probeCalls.length > 0 && probeCalls.length <= 80, `unexpected probe count: ${probeCalls.length}`);
  assert.ok(Math.max(...probeCalls) <= 1024, `probe length exceeded 1024: ${Math.max(...probeCalls)}`);
});
