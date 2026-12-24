// v0.3.4 B2a contract (AUD-034-08): `index drop` / `index rebuild` refuse while another
// process uses the derived index, and index users do not open during maintenance.
// Written by the primary model; protected path.
import test from 'node:test';
const linuxIndexTest = (name, ...args) => test(name, { skip: process.platform !== 'linux' }, ...args);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';

const BIN = fileURLToPath(new URL('../bin/archive-viewer.mjs', import.meta.url));
const LOCAL_INDEX_URL = new URL('../lib/core/local-index.mjs', import.meta.url).href;

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-b2a-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const sessions = path.join(tmp, 'sessions');
  fs.mkdirSync(sessions);
  fs.writeFileSync(path.join(sessions, 's.md'), '## user\nB2aCanary\n\n## assistant\nok\n');
  const dbPath = path.join(tmp, 'cache', 'index.sqlite');
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    disableAutoDiscovery: true,
    onlySources: ['markdown'],
    indexDbPath: dbPath,
    sources: { markdown: { dirs: [sessions] } },
  }));
  return { tmp, dbPath, cfgPath };
}

// With --json the CLI reports errors as JSON on stdout; `output` covers both streams.
function cli(cfgPath, dbPath, action) {
  const run = spawnSync(process.execPath, [BIN, 'index', action, '--config', cfgPath, '--index-db', dbPath, '--json'], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { ...run, output: `${run.stdout}\n${run.stderr}` };
}

function identity(p) {
  const st = fs.statSync(p);
  return `${st.dev}:${st.ino}`;
}

// Child process that runs `body` (an async function source taking (m, dbPath)) and
// prints READY, then waits for stdin to close before running cleanup and exiting.
function maintenance(m, dbPath, config) {
  const admission = m.admitIndexPath(dbPath, {
    purpose: 'maintenance', config, protectedPaths: config.sources.markdown.dirs,
  });
  if (!admission.ok) throw new Error('fixture admission failed: ' + admission.reason);
  return m.acquireIndexMaintenanceLock(admission);
}

function startChild(t, dbPath, body, config = null) {
  const src = `
    const m = await import(${JSON.stringify(LOCAL_INDEX_URL)});
    const dbPath = ${JSON.stringify(dbPath)};
    ${maintenance.toString()}
    const cleanup = await (${body})(m, dbPath, ${JSON.stringify(config)});
    process.stdout.write('READY\\n');
    process.stdin.resume();
    process.stdin.on('end', () => { try { cleanup?.(); } finally { process.exit(0); } });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  const ready = new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', d => { out += d; if (out.includes('READY')) resolve(); });
    child.on('exit', code => reject(new Error(`child exited early (${code}): ${stderr}`)));
  });
  const exited = new Promise(r => child.on('exit', r));
  return {
    ready,
    async release() { child.stdin.end(); await exited; },
    async kill() { child.kill('SIGKILL'); await exited; },
  };
}

function buildIndex(cfgPath, dbPath) {
  const run = cli(cfgPath, dbPath, 'rebuild');
  assert.equal(run.status, 0, `initial rebuild failed: ${run.stderr}`);
}

linuxIndexTest('B2a.1: drop and rebuild refuse while another process holds the index open, then succeed after it closes', async t => {
  const { dbPath, cfgPath } = setup(t);
  buildIndex(cfgPath, dbPath);
  const idx = createLocalSearchIndex({ dbPath });
  t.after(() => idx.close());
  assert.equal(idx.isAvailable(), true);
  const before = identity(dbPath);

  for (const action of ['drop', 'rebuild']) {
    const run = cli(cfgPath, dbPath, action);
    assert.notEqual(run.status, 0, `${action} must refuse while the index is in use`);
    assert.match(run.output, /in use/i, `${action} must say the index is in use`);
    assert.equal(identity(dbPath), before, `${action} must not replace or unlink the live index`);
  }
  assert.equal(idx.isAvailable(), true, 'the live user keeps a working index');

  idx.close();
  const drop = cli(cfgPath, dbPath, 'drop');
  assert.equal(drop.status, 0, `drop after close failed: ${drop.stderr}`);
  assert.equal(fs.existsSync(dbPath), false);
});

linuxIndexTest('B2a.2: a crashed index user does not block maintenance', async t => {
  const { dbPath, cfgPath } = setup(t);
  buildIndex(cfgPath, dbPath);
  const child = startChild(t, dbPath, `async (m, dbPath) => {
    const idx = m.createLocalSearchIndex({ dbPath });
    if (!idx.isAvailable()) throw new Error('child could not open index');
    return () => idx.close();
  }`);
  await child.ready;
  const busy = cli(cfgPath, dbPath, 'rebuild');
  assert.notEqual(busy.status, 0, 'rebuild must refuse while the child holds the index');
  assert.match(busy.output, /in use/i);
  await child.kill();
  const run = cli(cfgPath, dbPath, 'rebuild');
  assert.equal(run.status, 0, `rebuild after the user crashed failed: ${run.stderr}`);
});

linuxIndexTest('M5: a bare path cannot acquire maintenance or touch an empty directory', async t => {
  const { dbPath } = setup(t);
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { mode: 0o700 });
  const before = fs.statSync(dir, { bigint: true });
  const m = await import('../lib/core/local-index.mjs');
  assert.throws(() => m.acquireIndexMaintenanceLock(dbPath), /admission/i);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(fs.statSync(dir, { bigint: true }).ctimeNs, before.ctimeNs);
});

linuxIndexTest('B2a.3: index users do not open during maintenance and recover after it ends', async t => {
  const { dbPath, cfgPath } = setup(t);
  buildIndex(cfgPath, dbPath);
  const config = JSON.parse(fs.readFileSync(cfgPath));
  const child = startChild(t, dbPath, `async (m, dbPath, config) => {
    const lock = maintenance(m, dbPath, config);
    return () => lock.release();
  }`, config);
  await child.ready;

  const idx = createLocalSearchIndex({ dbPath });
  t.after(() => idx.close());
  assert.equal(idx.isAvailable(), false, 'must not open while another process holds the maintenance lock');
  assert.match(String(idx.stats().degradedReason || ''), /maintenance/i);
  assert.equal(idx.peekState().opened, false);

  const drop = cli(cfgPath, dbPath, 'drop');
  assert.notEqual(drop.status, 0, 'a second maintenance run must refuse');
  assert.match(drop.output, /maintenance/i);
  assert.equal(fs.existsSync(dbPath), true);

  await child.release();
  assert.equal(idx.isAvailable(), true, 'the same instance must open once maintenance has ended');
});

linuxIndexTest('B2a.4: a maintenance lock left by a crashed process is treated as stale', async t => {
  const { dbPath, cfgPath } = setup(t);
  buildIndex(cfgPath, dbPath);
  const config = JSON.parse(fs.readFileSync(cfgPath));
  const child = startChild(t, dbPath, `async (m, dbPath, config) => {
    maintenance(m, dbPath, config);
    return null;
  }`, config);
  await child.ready;
  await child.kill();

  const idx = createLocalSearchIndex({ dbPath });
  t.after(() => idx.close());
  assert.equal(idx.isAvailable(), true, 'a stale maintenance lock must not block index users');
  idx.close();
  const run = cli(cfgPath, dbPath, 'drop');
  assert.equal(run.status, 0, `drop with a stale maintenance lock failed: ${run.stderr}`);
});

linuxIndexTest('B2a.5: acquireIndexMaintenanceLock refuses while another maintenance holder is live', async t => {
  const { dbPath, cfgPath } = setup(t);
  buildIndex(cfgPath, dbPath);
  const config = JSON.parse(fs.readFileSync(cfgPath));
  const m = await import('../lib/core/local-index.mjs');
  const child = startChild(t, dbPath, `async (m, dbPath, config) => {
    const lock = maintenance(m, dbPath, config);
    return () => lock.release();
  }`, config);
  await child.ready;
  assert.throws(() => maintenance(m, dbPath, config), /maintenance/i);
  await child.release();
  const lock = maintenance(m, dbPath, config);
  lock.release();
});

// A refused index path must not get any lease
// directory written next to it, and a terminated worker must not leave a lease that blocks
// maintenance.
linuxIndexTest('B2a.6: an index path refused by validation gets no lease directory', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-b2a-refuse-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dshRoot = path.join(tmp, 'dsh');
  fs.mkdirSync(dshRoot, { mode: 0o700 });
  fs.mkdirSync(path.join(dshRoot, 'state'), { mode: 0o700 });
  const insideDsh = path.join(dshRoot, 'state', 'index.sqlite');
  const protectedDb = path.join(tmp, 'source.sqlite');
  fs.writeFileSync(protectedDb, 'not an index', { mode: 0o600 });
  const cases = [
    [{ dbPath: insideDsh, config: { sources: { dsh: { root: dshRoot } } } }, 'protected-source'],
    [{ dbPath: protectedDb, protectedPaths: [protectedDb] }, 'protected-source'],
    [{ dbPath: protectedDb, config: null, protectedPaths: [protectedDb] }, 'unknown-protection'],
    [{ dbPath: protectedDb }, 'incomplete-publication'],
  ];
  for (const [options, reason] of cases) {
    const dir = path.dirname(options.dbPath);
    const before = fs.statSync(dir, { bigint: true }).ctimeNs;
    const idx = createLocalSearchIndex(options);
    try {
      assert.equal(idx.isAvailable(), false);
      assert.ok(idx.peekStats().degradedReason?.startsWith('Refusing ' + reason), reason);
    } finally { idx.close(); }
    assert.equal(fs.existsSync(options.dbPath + '.aav-leases'), false);
    assert.equal(fs.statSync(dir, { bigint: true }).ctimeNs, before);
    assert.equal(fs.readFileSync(protectedDb, 'utf8'), 'not an index');
  }
});

linuxIndexTest('B2a.7: a worker terminated at its hard deadline does not leave a lease that blocks maintenance', async t => {
  const { tmp, dbPath, cfgPath } = setup(t);
  buildIndex(cfgPath, dbPath);
  const { createFileSearchWorkerPool } = await import('../lib/sources/file-search-worker.mjs');
  const config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  // No tight wall-clock budget on the warm (cold-start) path; the job
  // deadline is out of reach and the hard deadline leaves a wide margin for a cold worker.
  const pool = createFileSearchWorkerPool({ getConfig: () => config, maxWorkers: 1, jobTimeoutMs: 60_000, hardTimeoutMs: 3000 });
  // Workers copy the environment when they start: arm the barrier up front, opened by `release`.
  const barrier = path.join(tmp, 'barrier');
  fs.mkdirSync(barrier);
  fs.writeFileSync(path.join(barrier, 'release'), '');
  const before = process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
  process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = barrier;
  t.after(async () => {
    try { fs.writeFileSync(path.join(barrier, 'release'), ''); } catch {}
    await pool.close();
    if (before === undefined) delete process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
    else process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = before;
  });

  const warm = await pool.search('markdown', { q: 'B2aCanary' });
  assert.equal(warm.items.length, 1, 'the worker opened the index and holds a lease');
  const busy = cli(cfgPath, dbPath, 'drop');
  assert.notEqual(busy.status, 0, 'drop must refuse while the worker holds the index');

  fs.rmSync(path.join(barrier, 'release'));
  try { fs.rmSync(path.join(barrier, 'entered')); } catch {}
  const blocked = pool.search('markdown', { q: 'B2aCanary' });
  // Readiness barrier: the worker is inside the blocked job before the hard deadline matters.
  const enteredBy = Date.now() + 20_000;
  while (!fs.existsSync(path.join(barrier, 'entered')) && Date.now() < enteredBy) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(fs.existsSync(path.join(barrier, 'entered')), 'the worker must reach the blocked job');
  await assert.rejects(blocked, { code: 'FILE_SEARCH_TIMEOUT' });
  const deadline = Date.now() + 5000;
  let run;
  do {
    await new Promise(r => setTimeout(r, 200));
    run = cli(cfgPath, dbPath, 'drop');
  } while (run.status !== 0 && Date.now() < deadline);
  assert.equal(run.status, 0, `drop after the worker was terminated failed: ${run.output}`);
});
