// Primary-authored regression contract. Existing rev6 requirements remain controlling.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { acquireIndexMaintenanceLock, admitIndexPath, createLocalSearchIndex, probeSqliteFts5 } from '../lib/core/local-index.mjs';
import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';

const workerFile = fileURLToPath(new URL('../lib/sources/file-search-worker.mjs', import.meta.url));
const cliFile = fileURLToPath(new URL('../bin/archive-viewer.mjs', import.meta.url));

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-release-repair-'));
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs, { mode: 0o700 });
  fs.writeFileSync(path.join(docs, 'seed.md'), '# Repair\n\nReleaseRepairNeedle819\n');
  return { root, docs };
}

test('R1: real HTTP capability is independent of unopened, refused and conflicting index snapshots', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const refused = path.join(f.root, 'refused');
  fs.mkdirSync(refused, { mode: 0o755 });
  const expected = probeSqliteFts5().fts5;
  for (const options of [
    { indexDbPath: '' },
    { indexDbPath: path.join(f.root, 'cold', 'index.sqlite') },
    { indexDbPath: path.join(refused, 'index.sqlite') },
    { localIndex: { peekStats: () => ({ opened: true, available: false, fts5Supported: !expected }) } },
  ]) {
    const { server } = createArchiveViewerServer({
      host: '127.0.0.1', port: 0, noAutoDiscover: true, eagerConnect: false, ...options,
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`,
        { signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.localIndex.fts5Supported, expected);
      assert.equal(body.localIndex.fts5Supported, body.sqliteFts5.fts5);
    } finally {
      await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    }
  }
});

test('R1: real doctor ignores a non-null index capability that conflicts with the memory probe', t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const refused = path.join(f.root, 'refused');
  fs.mkdirSync(refused, { mode: 0o755 });
  const hook = `export async function load(url, context, next) {
    const result = await next(url, context);
    if (!url.endsWith('/lib/core/local-index.mjs')) return result;
    const source = String(result.source);
    const needle = 'let fts5Supported = null;';
    if (source.split(needle).length !== 2) throw new Error('fixture target drift');
    return { ...result, source: source.replace(needle, 'let fts5Supported = false;') };
  }`;
  const prelude = `import { register } from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(hook))});`;
  const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(prelude),
    cliFile, 'doctor', '--no-auto-discover', '--index-db', path.join(refused, 'index.sqlite'), '--json'],
  { encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: f.root } });
  assert.equal(run.status, 0, run.stderr);
  const body = JSON.parse(run.stdout);
  assert.equal(body.sqliteFts5.fts5, true, 'positive memory control must support FTS5');
  assert.equal(body.localIndex.fts5Supported, true);
  assert.equal(body.localIndex.available, false);
});

// Deterministic transport fault injection without product-only switches or timer races.
// The real pool module is evaluated unchanged against a minimal Worker transport.
function checkPoolContract(body) {
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import vm from 'node:vm';
    import test from 'node:test';
    import { EventEmitter } from 'node:events';
    import { setImmediate as tick } from 'node:timers/promises';
    import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
    let nextId = 1, released = 0;
    class FakeWorker extends EventEmitter {
      static instances = [];
      constructor() { super(); this.threadId = nextId++; this.sent = []; this.terminateCalls = 0; FakeWorker.instances.push(this); }
      ref() {} unref() {}
      postMessage(msg) { this.sent.push(msg); }
      terminate() { this.terminateCalls++; return this.failTerminate ? Promise.reject(new Error('termination unconfirmed')) : Promise.resolve(0); }
    }
    const timers = [];
    let nextTimerId = 1;
    const setTimer = (fn, ms) => { const timer = { id: nextTimerId++, fn, ms, cleared: false }; timers.push(timer); return timer; };
    const clearTimer = timer => { if (timer) timer.cleared = true; };
    const context = vm.createContext({ console, timers, setTimeout: setTimer, clearTimeout: clearTimer,
      SharedArrayBuffer, Int32Array, Atomics, AbortController });
    const module = new vm.SourceTextModule(fs.readFileSync(${JSON.stringify(workerFile)}, 'utf8'),
      { context, initializeImportMeta(meta) { meta.url = ${JSON.stringify(new URL('../lib/sources/file-search-worker.mjs', import.meta.url).href)}; } });
    await module.link(async spec => {
      let exports;
      if (spec === 'node:worker_threads') exports = { Worker: FakeWorker, MessageChannel, receiveMessageOnPort, isMainThread: true, parentPort: null, workerData: null };
      else if (spec.includes('local-index.mjs')) exports = {
        createLocalSearchIndex() {}, releaseIndexLeasesForThread() { released++; },
        createIndexWorkerLeaseTracker() { return { observe() {}, retire() { released++; }, retry() {}, get pending() { return 0; } }; },
      };
      else if (spec === './index.mjs') exports = { createSourceRegistry() {} };
      else if (spec.includes('query-utils.mjs')) exports = { assertRegexFastOnProbes() {}, compileUserRegex() {} };
      else exports = await import(spec);
      const names = Object.keys(exports);
      return new vm.SyntheticModule(names, function() { for (const name of names) this.setExport(name, exports[name]); }, { context });
    });
    await module.evaluate();
    const pools = [];
    const createFileSearchWorkerPool = options => {
      const pool = module.namespace.createFileSearchWorkerPool(options);
      pools.push(pool);
      return pool;
    };
    const resultOf = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, code: error.code }));
    test('worker pool transport contract', async t => {
      t.after(async () => {
        for (const worker of FakeWorker.instances) worker.failTerminate = false;
        for (const pool of pools) {
          const closing = pool.shutdown().catch(() => {});
          for (const worker of FakeWorker.instances) worker.emit('exit', 0);
          await closing;
        }
      });
      ${body}
    });
  `;
  const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 15000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT')) });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.equal(run.signal, null);
}

test('R2: rejected terminate retains the slot and leases until actual exit; finalization is once only', () => {
  checkPoolContract(`
    const pool = createFileSearchWorkerPool({ getConfig: () => ({}), maxWorkers: 1 });
    const controller = new AbortController();
    const first = resultOf(pool.search('markdown', {}, { signal: controller.signal }));
    const worker = FakeWorker.instances[0];
    worker.failTerminate = true;
    controller.abort(new Error('cancelled'));
    await first;
    await tick();
    assert.equal(released, 0, 'terminate rejection is not resource teardown proof');
    const second = resultOf(pool.search('markdown'));
    assert.equal(FakeWorker.instances.length, 1, 'unconfirmed worker must still consume its slot');
    const closing = resultOf(pool.shutdown());
    assert.equal((await closing).ok, false, 'shutdown must report uncertain termination');
    worker.emit('exit', 1);
    worker.emit('exit', 1);
    await tick();
    assert.equal(released, 1, 'late exit must finalize exactly once');
    assert.equal((await second).ok, false);
    await pool.shutdown();
  `);
});

test('R2: shutdown retries a rejected termination instead of re-awaiting the stale rejection', () => {
  checkPoolContract(`
    const pool = createFileSearchWorkerPool({ getConfig: () => ({}), maxWorkers: 1 });
    const first = resultOf(pool.search('markdown'));
    const worker = FakeWorker.instances[0];
    worker.failTerminate = true;
    assert.equal((await resultOf(pool.shutdown())).ok, false);
    worker.failTerminate = false;
    assert.equal((await resultOf(pool.shutdown())).ok, true);
    assert.equal(worker.terminateCalls, 2);
    assert.equal(released, 1);
    await first;
  `);
});

test('R3: reload cancels both queued and active old-generation jobs and ignores their late diagnostics', () => {
  checkPoolContract(`
    const pool = createFileSearchWorkerPool({ getConfig: () => ({}), maxWorkers: 1 });
    const warm = pool.search('markdown');
    const worker = FakeWorker.instances[0];
    worker.emit('message', { reqId: worker.sent[0].reqId, ok: true, result: 'warm', diag: { index: { available: true }, jobs: 1 } });
    assert.equal(await warm, 'warm');
    assert.equal(Object.keys(pool.stats().workers).length, 1, 'known-good diagnostics control');
    const active = resultOf(pool.search('markdown'));
    const queued = resultOf(pool.search('markdown'));
    const old = worker.sent.at(-1);
    pool.invalidate();
    worker.emit('message', { reqId: old.reqId, ok: true, result: 'stale', diag: { index: { available: true }, jobs: 99 } });
    // Drain a wrongly dispatched queued job too, so the old implementation fails by assertion, not timeout.
    const wrongQueued = worker.sent.at(-1);
    if (wrongQueued.reqId !== old.reqId) worker.emit('message', { reqId: wrongQueued.reqId, ok: true, result: 'stale-queued' });
    assert.equal((await active).code, 'FILE_SEARCH_INVALIDATED');
    assert.equal((await queued).code, 'FILE_SEARCH_INVALIDATED');
    worker.emit('message', { reqId: -1, diag: { index: { available: true }, jobs: 100 } });
    assert.equal(Object.keys(pool.stats().workers).length, 0, 'late diagnostics cannot repopulate current health');
    const fresh = pool.search('markdown');
    worker.emit('message', { reqId: worker.sent.at(-1).reqId, ok: true, result: 'fresh', diag: { jobs: 2 } });
    assert.equal(await fresh, 'fresh');
    await pool.shutdown();
  `);
});

const linuxTest = process.platform === 'linux' ? test : test.skip;

linuxTest('R4: worker retirement cleans recorded R1 after alias retarget, never the live successor lease', async t => {
  const f = fixture();
  const r1 = path.join(f.root, 'r1'), r2 = path.join(f.root, 'r2'), alias = path.join(f.root, 'alias');
  fs.mkdirSync(r1, { mode: 0o700 });
  fs.mkdirSync(r2, { mode: 0o700 });
  fs.symlinkSync(r1, alias, 'dir');
  const config = { indexDbPath: path.join(alias, 'index.sqlite'), sources: { markdown: { dirs: [f.docs] } } };
  const pool = createFileSearchWorkerPool({ getConfig: () => config, maxWorkers: 1 });
  const successorConfig = { ...config, indexDbPath: path.join(r1, 'index.sqlite') };
  const successor = createFileSearchWorkerPool({ getConfig: () => successorConfig, maxWorkers: 1 });
  t.after(async () => {
    await pool.close();
    await successor.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  });
  assert.equal((await pool.search('markdown', { q: 'ReleaseRepairNeedle819' })).engine, 'local-fts5');
  const leases = path.join(r1, 'index.sqlite.aav-leases');
  const own = new Set(fs.readdirSync(leases));
  assert.equal(own.size, 1);
  assert.equal((await successor.search('markdown', { q: 'ReleaseRepairNeedle819' })).engine, 'local-fts5');
  const other = fs.readdirSync(leases).filter(name => !own.has(name));
  assert.equal(other.length, 1);
  const successorBytes = fs.readFileSync(path.join(leases, other[0]));
  fs.unlinkSync(alias);
  fs.symlinkSync(r2, alias, 'dir');
  await pool.close();
  assert.deepEqual(fs.readdirSync(leases), other, 'only the terminated generation may be reclaimed');
  assert.deepEqual(fs.readFileSync(path.join(leases, other[0])), successorBytes);
  assert.deepEqual(fs.readdirSync(r2), [], 'retargeted R2 is not a cleanup authority');
});

linuxTest('R4: unsafe cleanup is reported and retained outside the retired pool, then retried before maintenance', async t => {
  const f = fixture();
  const dir = path.join(f.root, 'private');
  fs.mkdirSync(dir, { mode: 0o700 });
  const db = path.join(dir, 'index.sqlite');
  const config = { indexDbPath: db, sources: { markdown: { dirs: [f.docs] } } };
  const pool = createFileSearchWorkerPool({ getConfig: () => config, maxWorkers: 1 });
  t.after(async () => {
    fs.chmodSync(dir, 0o700);
    await pool.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  });
  assert.equal((await pool.search('markdown', { q: 'ReleaseRepairNeedle819' })).engine, 'local-fts5');
  const leases = path.join(db + '.aav-leases');
  const before = fs.readdirSync(leases);
  fs.chmodSync(dir, 0o755);
  await assert.rejects(pool.close(), { code: 'INDEX_LEASE_CLEANUP_PENDING' });
  assert.deepEqual(fs.readdirSync(leases), before);
  assert.ok(pool.stats().pendingLeaseCleanup > 0);
  fs.chmodSync(dir, 0o700);
  const index = createLocalSearchIndex({ dbPath: db, config });
  try { assert.equal(index.isAvailable(), true); } finally { index.close(); }
  assert.deepEqual(fs.readdirSync(leases), [], 'next admitted use retries the retired physical holder');
  await pool.close();
  assert.equal(pool.stats().pendingLeaseCleanup, 0);
});

linuxTest('R3: reload closes a disabled idle binding without a subsequent search', async t => {
  const f = fixture();
  const dir = path.join(f.root, 'private');
  fs.mkdirSync(dir, { mode: 0o700 });
  const db = path.join(dir, 'index.sqlite');
  let config = { indexDbPath: db, sources: { markdown: { dirs: [f.docs] } } };
  const pool = createFileSearchWorkerPool({ getConfig: () => config });
  t.after(async () => { await pool.close(); fs.rmSync(f.root, { recursive: true, force: true }); });
  assert.equal((await pool.search('markdown', { q: 'ReleaseRepairNeedle819' })).engine, 'local-fts5');
  assert.equal(fs.readdirSync(db + '.aav-leases').length, 1);
  config = { ...config, indexDbPath: '' };
  pool.invalidate();
  const until = Date.now() + 3000;
  while (fs.readdirSync(db + '.aav-leases').length && Date.now() < until) await delay(10);
  assert.deepEqual(fs.readdirSync(db + '.aav-leases'), [], 'idle reload must retire without another search');
});

linuxTest('R3: reload retires an unsafe idle binding without a later search and retries its residue', async t => {
  const f = fixture();
  const dir = path.join(f.root, 'private');
  fs.mkdirSync(dir, { mode: 0o700 });
  const db = path.join(dir, 'index.sqlite');
  const config = { indexDbPath: db, sources: { markdown: { dirs: [f.docs] } } };
  const pool = createFileSearchWorkerPool({ getConfig: () => config });
  t.after(async () => {
    fs.chmodSync(dir, 0o700);
    await pool.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  });
  assert.equal((await pool.search('markdown', { q: 'ReleaseRepairNeedle819' })).engine, 'local-fts5');
  const leases = db + '.aav-leases';
  fs.chmodSync(dir, 0o755);
  pool.invalidate();
  const until = Date.now() + 3000;
  while (!pool.stats().pendingLeaseCleanup && Date.now() < until) await delay(10);
  assert.ok(pool.stats().pendingLeaseCleanup > 0, 'unsafe residue must stay visible after quiescent retirement');
  fs.chmodSync(dir, 0o700);
  const index = createLocalSearchIndex({ dbPath: db, config });
  try { assert.equal(index.isAvailable(), true); } finally { index.close(); }
  assert.deepEqual(fs.readdirSync(leases), [], 'a later admitted use retries the retired physical holder');
});

test('R3: cancel grace is not extended by repeated reloads', () => {
  checkPoolContract(`
    const pool = createFileSearchWorkerPool({ getConfig: () => ({ indexDbPath: '/tmp/aav-test-index.sqlite' }), maxWorkers: 1, cancelGraceMs: 300 });
    const pending = resultOf(pool.search('markdown', { q: 'needle' }));
    const worker = FakeWorker.instances[0];
    pool.invalidate();
    const firstGrace = timers.findLast(timer => timer.ms === 300 && !timer.cleared);
    assert.ok(firstGrace, 'reload arms one grace deadline');
    assert.equal(Atomics.load(worker.sent[0].cancelled, 0), 1, 'reload signals the active worker');
    pool.invalidate();
    assert.equal(firstGrace.cleared, false, 'repeated reload must retain the first deadline');
    firstGrace.fn();
    await tick();
    assert.equal(worker.terminateCalls, 1, 'first generation deadline remains authoritative');
    assert.equal((await pending).ok, false);
    await pool.shutdown();
  `);
});

linuxTest('R3/R4: worker release can drain synchronously while main-thread maintenance waits', async t => {
  const f = fixture();
  const dir = path.join(f.root, 'private');
  fs.mkdirSync(dir, { mode: 0o700 });
  const db = path.join(dir, 'index.sqlite');
  let config = { indexDbPath: db, sources: { markdown: { dirs: [f.docs] } } };
  const pool = createFileSearchWorkerPool({ getConfig: () => config });
  t.after(async () => { await pool.close(); fs.rmSync(f.root, { recursive: true, force: true }); });
  assert.equal((await pool.search('markdown', { q: 'ReleaseRepairNeedle819' })).engine, 'local-fts5');
  config = { ...config, indexDbPath: '' };
  pool.invalidate();
  const admission = admitIndexPath(db, { purpose: 'maintenance', operation: 'drop', config, protectedPaths: [] });
  assert.equal(admission.ok, true);
  let owner;
  let acquireError;
  try { owner = acquireIndexMaintenanceLock(admission); }
  catch (error) { acquireError = error; }
  assert.ok(owner, `maintenance must drain after worker release; got ${acquireError?.code || 'no owner'}`);
  try { assert.equal(fs.readdirSync(db + '.aav-leases').length, 1); }
  finally { owner.release(); }
  await pool.close();
});

linuxTest('R4: termination between stage creation and identity report does not wedge cold creation', t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const once = path.join(f.root, 'injected');
  const target = path.join(f.root, 'private', 'index.sqlite');
  const hook = `export async function load(url, context, next) {
    const result = await next(url, context);
    if (!url.endsWith('/lib/core/local-index.mjs')) return result;
    const source = String(result.source);
    const needles = [
      "const fd = fs.openSync(staged ? stage.file : file, 'wx', 0o600);",
      "const fd = fs.openSync(file, 'wx', 0o600);",
    ];
    const needle = needles.find(value => source.includes(value));
    if (!needle) return result;
    return { ...result, source: source.replace(needle, needle + ${JSON.stringify(`
      if (!fs.existsSync(${JSON.stringify(once)})) {
        fs.writeFileSync(${JSON.stringify(once)}, 'entered');
        process.exit(0);
      }`)}) };
  }`;
  const prelude = `import { register } from 'node:module'; register(${JSON.stringify('data:text/javascript,' + encodeURIComponent(hook))});`;
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { createFileSearchWorkerPool } from ${JSON.stringify(new URL('../lib/sources/file-search-worker.mjs', import.meta.url).href)};
    const pool = createFileSearchWorkerPool({ getConfig: () => (${JSON.stringify({ indexDbPath: target, sources: { markdown: { dirs: [f.docs] } } })}) });
    try {
      const first = await pool.search('markdown', { q: 'ReleaseRepairNeedle819' }).then(() => 'resolved', () => 'rejected');
      assert.equal(fs.existsSync(${JSON.stringify(once)}), true, 'actual stage-creation injection must run');
      assert.equal(first, 'rejected');
      const result = await pool.search('markdown', { q: 'ReleaseRepairNeedle819' })
        .then(value => ({ engine: value.engine }), error => ({ code: error.code, message: error.message }));
      assert.equal(result.engine, 'local-fts5', JSON.stringify(result));
      assert.equal(pool.stats().pendingLeaseCleanup, 0);
    } finally { await pool.close().catch(() => {}); }
  `;
  const entry = path.join(f.root, 'worker-crash-injection.mjs');
  fs.writeFileSync(entry, script, { mode: 0o600 });
  const run = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(prelude), entry],
    { encoding: 'utf8', timeout: 15000 });
  assert.equal(run.signal, null, run.stderr);
  assert.equal(run.status, 0, run.stderr + run.stdout);
});
