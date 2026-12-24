import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { observe } from './helpers/s2-observe.mjs';

const api = await import('../lib/core/local-index.mjs');
const test = process.platform === 'linux' && process.geteuid() === 0 ? nodeTest : nodeTest.skip;
const asset = name => fileURLToPath(new URL('./helpers/' + name, import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 's2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = root + '/index.sqlite', dir = db + '.aav-leases', marker = db + '.aav-cache-meta';
  const admission = (purpose = 'maintenance') => api.admitIndexPath(db, { purpose, config: {}, protectedPaths: [] });
  const index = () => api.createLocalSearchIndex({ dbPath: db });
  const attempt = () => {
    const idx = index();
    try { return idx.isAvailable(); } finally { idx.close(); }
  };
  return { root, db, dir, marker, lock: dir + '/maintenance.lock', admission, index, attempt };
}
function binding(db) {
  const st = fs.lstatSync(db, { bigint: true });
  return { magic: 'agent-archive-viewer-derived-index-v4', targetBase: path.basename(db),
    dev: String(st.dev), ino: String(st.ino), completed: true };
}
// Synthetic existing v4 fixture only. Never repair cold publication in the cold tests.
function seed(f) {
  assert.equal(f.attempt(), true);
  if (!fs.existsSync(f.marker)) fs.writeFileSync(f.marker, JSON.stringify(binding(f.db)), { mode: 0o600, flag: 'wx' });
}
function ordered(events, ...ops) {
  let i = -1;
  for (const op of ops) {
    i = events.findIndex((e, n) => n > i && e.op === op);
    assert.ok(i >= 0, 'missing ' + op + ' in ' + events.map(e => e.op));
  }
}
function acquire(f) {
  const a = f.admission();
  assert.equal(a.ok, true);
  let holder;
  assert.doesNotThrow(() => { holder = api.acquireIndexMaintenanceLock(a); });
  return holder;
}
for (const kind of ['bare', 'copy', 'status', 'stale']) test('M5 refuses ' + kind, t => {
  const f = fixture(t);
  const a = f.admission(kind === 'status' ? 'status' : 'maintenance');
  assert.equal(a.ok, true);
  if (kind === 'stale') fs.writeFileSync(f.db, 'changed', { mode: 0o600 });
  const before = fs.statSync(f.root, { bigint: true }).ctimeNs;
  assert.throws(() => api.acquireIndexMaintenanceLock(kind === 'bare' ? f.db : kind === 'copy' ? { ...a } : a));
  assert.equal(fs.statSync(f.root, { bigint: true }).ctimeNs, before);
  assert.equal(fs.existsSync(f.dir), false);
});
test('M5 exclusion through release and retry', t => {
  const f = fixture(t), owner = acquire(f);
  const events = observe(t, f.db);
  assert.equal(f.attempt(), false);
  assert.throws(() => api.acquireIndexMaintenanceLock(f.admission()), /maintenance/i);
  assert.deepEqual(events.filter(e => ['probe', 'use', 'init', 'lease', 'other'].includes(e.op)), []);
  owner.release();
  assert.equal(f.attempt(), true);
});
for (const change of ['inode', 'token']) test('M5 preserves successor ' + change, t => {
  const f = fixture(t), owner = acquire(f);
  const data = JSON.parse(fs.readFileSync(f.lock));
  if (change === 'inode') fs.renameSync(f.lock, f.lock + '.old');
  else data.token = 'a'.repeat(32);
  fs.writeFileSync(f.lock, JSON.stringify(data), { mode: 0o600 });
  const before = fs.statSync(f.lock, { bigint: true });
  try { owner.release(); } catch (e) { assert.match(e.message, /owner|identity|token|changed|release/i); }
  assert.equal(fs.existsSync(f.lock), true);
  assert.equal(fs.statSync(f.lock, { bigint: true }).ino, before.ino);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.lock)), data);
});
test('M6 no unowned removal or raw pin', t => {
  const f = fixture(t);
  seed(f);
  const events = observe(t, f.db);
  assert.throws(() => api.removeDerivedIndexFiles(f.db, { removeMarker: true }));
  assert.deepEqual(events.filter(e => ['raw', 'remove', 'invalidate'].includes(e.op)), []);
  assert.ok(fs.existsSync(f.db) && fs.existsSync(f.marker));
});
for (const entry of ['E1', 'E2']) test(entry + ' real warm tenure', t => {
  const f = fixture(t);
  seed(f);
  const events = observe(t, f.db);
  if (entry === 'E1') assert.equal(f.attempt(), true);
  else assert.equal(api.validateDerivedIndexDbPath(f.db), f.db);
  ordered(events, 'read-marker', 'lease', 'read-marker', 'probe', 'closed',
    ...(entry === 'E1' ? ['use', 'closed'] : []), 'surrender');
  for (const e of events) {
    assert.ok(!['other', 'raw', 'init'].includes(e.op));
    if (['probe', 'use', 'closed'].includes(e.op)) {
      assert.equal(e.leases.length, 1);
      assert.ok(e.complete && !e.owner);
    }
  }
});
for (const entry of ['raw-main', 'raw-shm', 'E1', 'E2', 'E3', 'E7', 'E6-abort', 'E6-identify']) test('A-L1 ' + entry, t => {
  const f = fixture(t);
  seed(f);
  const result = spawnSync('python3', [asset('s2-lock.py'), process.execPath, asset('s2-peer.mjs'), f.db, entry],
    { encoding: 'utf8', timeout: 5000 });
  if (result.error || result.signal || result.status !== 0) throw new Error(result.error?.message || result.stderr);
  const [main, shm, ...states] = result.stdout.trim().split('\n').map(s => JSON.parse(s));
  assert.notDeepEqual(main[1], shm[1]);
  const early = [entry === 'raw-main', entry === 'raw-shm'];
  assert.deepEqual(states, [['before', false, false], ['during', ...early], ['after', ...early], ['closed', true, true]]);
  t.diagnostic(result.stdout.trim());
});
test('cold owner publication and ordinary handoff', t => {
  const f = fixture(t), events = observe(t, f.db);
  assert.equal(f.attempt(), true);
  ordered(events, 'link', 'untemp', 'init', 'commit', 'validate', 'closed', 'publish', 'read-marker',
    'lease', 'release', 'use', 'closed', 'surrender');
  for (const e of events) {
    if (['link', 'init', 'publish', 'lease'].includes(e.op)) assert.ok(e.owner && !e.leases.length);
    if (e.op === 'use') assert.ok(!e.owner && e.complete && e.leases.length === 1);
    assert.ok(!['raw', 'other'].includes(e.op));
  }
  assert.equal(events.filter(e => e.op === 'use').length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.marker)), binding(f.db));
  assert.equal(fs.statSync(f.marker).mode & 0o7777, 0o600);
  assert.equal(f.admission().ok, true);
});
for (const fault of ['link', 'untemp', 'init', 'commit', 'validate', 'close', 'publish', 'read-marker', 'lease', 'use']) {
  test('cold fault ' + fault, t => {
    const f = fixture(t), events = observe(t, f.db, fault);
    assert.equal(f.attempt(), false);
    ordered(events, fault);
    if (fault === 'close') {
      assert.ok(fs.existsSync(f.lock) && fs.existsSync(f.db));
      assert.ok(!events.some(e => ['release', 'remove', 'publish'].includes(e.op)));
      return;
    }
    if (['use', 'lease'].includes(fault)) {
      ordered(events, 'publish', 'read-marker', fault);
      assert.deepEqual(JSON.parse(fs.readFileSync(f.marker)), binding(f.db));
      assert.equal(events.filter(e => e.op === 'link').length, 1);
    } else {
      if (fault === 'read-marker') ordered(events, 'publish', fault, 'invalidate', 'remove', 'release');
      if (['commit', 'validate'].includes(fault)) ordered(events, fault, 'closed', 'remove', 'release');
      assert.deepEqual(fs.readdirSync(f.root).filter(p => !p.endsWith('.aav-leases')), []);
    }
    assert.ok(!fs.existsSync(f.lock));
    assert.ok(events.filter(e => ['remove', 'invalidate'].includes(e.op)).every(e => e.owner));
    assert.equal(f.attempt(), true, 'independent retry');
  });
}
for (const peer of [false, true]) test('E6 corruption ' + (peer ? 'unknown holder' : 'conversion'), t => {
  const f = fixture(t);
  fs.writeFileSync(f.db, Buffer.alloc(4096, 65), { mode: 0o600 });
  fs.writeFileSync(f.marker, JSON.stringify(binding(f.db)), { mode: 0o600 });
  if (peer) {
    fs.mkdirSync(f.dir, { mode: 0o700 });
    fs.writeFileSync(f.dir + '/unknown.lease', '{}', { mode: 0o600 });
  }
  const events = observe(t, f.db);
  assert.equal(f.attempt(), !peer);
  if (peer) {
    assert.ok(!events.some(e => ['remove', 'invalidate', 'init', 'link'].includes(e.op)));
    assert.deepEqual(fs.readFileSync(f.db), Buffer.alloc(4096, 65));
    assert.deepEqual(JSON.parse(fs.readFileSync(f.marker)), binding(f.db));
    return;
  }
  ordered(events, 'lease', 'probe', 'closed', 'surrender', 'invalidate', 'remove', 'link', 'init',
    'commit', 'closed', 'publish', 'read-marker', 'lease', 'release', 'use', 'closed', 'surrender');
  assert.ok(events.find(e => e.op === 'surrender').owner);
  assert.ok(events.filter(e => ['remove', 'invalidate', 'init'].includes(e.op)).every(e => e.owner && !e.leases.length));
  assert.equal(events.filter(e => e.op === 'link').length, 1);
  assert.ok(!events.some(e => e.op === 'raw'));
});

function newcomers(db) {
  const file = asset('s2-newcomer.mjs');
  const buffer = new SharedArrayBuffer(16), view = new Int32Array(buffer);
  new Worker(file, { workerData: { db, buffer } });
  if (Atomics.wait(view, 0, 0, 2500) === 'timed-out') throw new Error('worker acknowledgement missing');
  const r = spawnSync(process.execPath, [file, db], { encoding: 'utf8', timeout: 2500 });
  if (r.error || r.signal || r.status !== 0) throw new Error(r.error?.message || r.stderr);
  return [Array.from(view.slice(1)), JSON.parse(r.stdout)];
}

const BARRIER_PRELOAD_SRC = `
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const lockTarget = process.env.AAV_BARRIER_LOCK;
const dirTarget = process.env.AAV_BARRIER_DIR;
let notified = false;
function notifyContended() {
  if (notified) return;
  notified = true;
  try { fs.writeSync(3, 'AAV_CONTENDED;'); } catch {}
  try { fs.closeSync(3); } catch {}
}
const origReadFileSync = fs.readFileSync;
fs.readFileSync = function (fp, ...rest) {
  const res = origReadFileSync.call(this, fp, ...rest);
  if (!notified && String(fp) === lockTarget) notifyContended();
  return res;
};
const origReaddirSync = fs.readdirSync;
fs.readdirSync = function (fp, ...rest) {
  const res = origReaddirSync.call(this, fp, ...rest);
  if (!notified && String(fp) === dirTarget && Array.isArray(res) &&
      res.filter(entry => String(entry).startsWith('.claim-')).length >= 2) {
    notifyContended();
  }
  return res;
};
syncBuiltinESMExports();
`;

// Pre-warm ESM modules before importing s2-newcomer.mjs so neither the owner's
// nor the cross-PID newcomer's OPEN_BUSY_TIMEOUT_MS deadline starts before 'go'.
const BARRIER_CROSS_WRAPPER_SRC = `
import fs from 'node:fs';
const [, , , observeUrl, coreUrl, newcomerUrl] = process.argv;
await import(observeUrl);
await import(coreUrl);
await new Promise((resolve, reject) => {
  const onData = chunk => {
    cleanup();
    if (chunk && chunk[0] === 103) resolve();
    else reject(new Error('unexpected barrier start byte'));
  };
  const onEnd = () => {
    cleanup();
    reject(new Error('barrier stdin closed before go'));
  };
  const cleanup = () => {
    process.stdin.off('data', onData);
    process.stdin.off('end', onEnd);
    process.stdin.pause();
    process.stdin.unref();
  };
  process.stdin.once('data', onData);
  process.stdin.once('end', onEnd);
  process.stdin.resume();
  try { fs.writeSync(3, 'AAV_READY;'); } catch (err) { cleanup(); reject(err); }
});
await import(newcomerUrl);
`;

const BARRIER_SAME_WORKER_SRC = `
const { workerData, parentPort } = require('node:worker_threads');
(async () => {
  await import(workerData.observeUrl);
  await import(workerData.coreUrl);
  const go = new Promise(resolve => {
    parentPort.once('message', msg => { if (msg === 'go') resolve(); });
  });
  parentPort.postMessage('ready');
  await go;
  await import(workerData.newcomerUrl);
})().catch(error => {
  setImmediate(() => { throw error; });
});
`;

const BARRIER_OWNER_WORKER_SRC = `
const { workerData, parentPort } = require('node:worker_threads');
const { mock } = require('node:test');
(async () => {
  const { observe } = await import(workerData.observeUrl);
  const core = await import(workerData.coreUrl);
  const go = new Promise(resolve => {
    parentPort.once('message', msg => { if (msg === 'go') resolve(); });
  });
  parentPort.postMessage({ type: 'ready' });
  await go;
  const ctrl = new Int32Array(workerData.ctrl);
  const cleanups = [];
  const mockT = { mock, after(fn) { cleanups.push(fn); } };
  let paused = false;
  observe(mockT, workerData.db, workerData.stage === 'remove' ? 'publish' : null, op => {
    if (op !== workerData.stage || paused) return;
    paused = true;
    Atomics.store(ctrl, 0, 1);
    parentPort.postMessage({ type: 'at-stage' });
    if (Atomics.wait(ctrl, 1, 0, 2500) === 'timed-out') {
      throw new Error('barrier owner release timed out at ' + workerData.stage);
    }
  });
  let ok = false;
  try {
    const idx = core.createLocalSearchIndex({ dbPath: workerData.db });
    try { ok = idx.isAvailable(); } finally { idx.close(); }
  } finally {
    for (const fn of cleanups.reverse()) fn();
  }
  parentPort.postMessage({ type: 'done', ok, paused });
})().catch(error => {
  setImmediate(() => { throw error; });
});
`;

function workerNewcomerPrepared(newcomerUrl, observeUrl, coreUrl, db) {
  const buffer = new SharedArrayBuffer(16), view = new Int32Array(buffer);
  const worker = new Worker(BARRIER_SAME_WORKER_SRC, {
    eval: true,
    workerData: { db, buffer, newcomerUrl, observeUrl, coreUrl },
  });
  let settled = false;
  let readyDone = false;
  let activeTimer = null;
  let resolveReady, rejectReady, resolveResult, rejectResult;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const result = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  result.catch(() => {});
  const readyTimer = setTimeout(() => {
    if (readyDone || settled) return;
    settled = true;
    void worker.terminate();
    const err = new Error('worker pre-warm timed out');
    rejectReady(err);
    rejectResult(err);
  }, 10000);
  worker.once('message', msg => {
    if (msg === 'ready' && !readyDone && !settled) {
      readyDone = true;
      clearTimeout(readyTimer);
      resolveReady();
    }
  });
  worker.once('error', error => {
    if (settled) return;
    settled = true;
    clearTimeout(readyTimer);
    if (activeTimer) clearTimeout(activeTimer);
    rejectReady(error);
    rejectResult(error);
  });
  worker.once('exit', code => {
    if (settled) return;
    settled = true;
    clearTimeout(readyTimer);
    if (activeTimer) clearTimeout(activeTimer);
    if (code !== 0 || Atomics.load(view, 0) !== 1) {
      const err = new Error(`worker exited before acknowledgement (code ${code})`);
      rejectReady(err);
      rejectResult(err);
      return;
    }
    resolveResult(Array.from(view.slice(1)));
  });
  const start = () => {
    if (settled || activeTimer) return;
    activeTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      rejectResult(new Error('worker acknowledgement missing'));
    }, 2500);
    worker.postMessage('go');
  };
  const abort = () => {
    clearTimeout(readyTimer);
    if (activeTimer) clearTimeout(activeTimer);
    if (!settled) {
      settled = true;
      void worker.terminate();
    }
  };
  return { ready, start, result, abort };
}

function processNewcomerPrepared(wrapperPath, db, preloadPath, observeUrl, coreUrl, newcomerUrl, lockPath, dirPath) {
  const child = spawn(process.execPath, ['--require', preloadPath, wrapperPath, db, observeUrl, coreUrl, newcomerUrl], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, AAV_BARRIER_LOCK: lockPath, AAV_BARRIER_DIR: dirPath },
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const gatePipe = child.stdio[3];
  gatePipe.setEncoding('utf8');
  let gateBuf = '';
  let readyDone = false;
  let contendedDone = false;
  let activeTimer = null;
  let killedByTimeout = false;
  let resolveReady, rejectReady, resolveContended, rejectContended;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const contended = new Promise((resolve, reject) => {
    resolveContended = resolve;
    rejectContended = reject;
  });
  contended.catch(() => {});
  const readyTimer = setTimeout(() => {
    if (readyDone) return;
    readyDone = true;
    child.kill();
    const err = new Error('newcomer pre-warm timed out');
    rejectReady(err);
    if (!contendedDone) { contendedDone = true; rejectContended(err); }
  }, 10000);
  const failPipe = err => {
    clearTimeout(readyTimer);
    if (!readyDone) { readyDone = true; rejectReady(err); }
    if (!contendedDone) { contendedDone = true; rejectContended(err); }
  };
  gatePipe.on('data', chunk => {
    gateBuf += chunk;
    if (!readyDone && gateBuf.includes('AAV_READY;')) {
      readyDone = true;
      clearTimeout(readyTimer);
      resolveReady();
    }
    if (!contendedDone && gateBuf.includes('AAV_CONTENDED;')) {
      contendedDone = true;
      resolveContended();
    }
  });
  const onPrematureClose = () => {
    if (!contendedDone) {
      failPipe(new Error('newcomer closed contention pipe without token (received ' + JSON.stringify(gateBuf) + ')'));
    }
  };
  gatePipe.once('end', onPrematureClose);
  gatePipe.once('close', onPrematureClose);
  gatePipe.once('error', failPipe);
  child.once('error', failPipe);
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(readyTimer);
      if (activeTimer) clearTimeout(activeTimer);
      if (killedByTimeout) {
        reject(new Error('newcomer contention timed out (2500ms)'));
        return;
      }
      if (code !== 0 || signal) {
        reject(new Error(stderr || `newcomer exited (${signal || code})`));
        return;
      }
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
  });
  result.catch(() => {});
  const start = () => {
    if (activeTimer || child.exitCode !== null) return;
    activeTimer = setTimeout(() => {
      if (child.exitCode === null) {
        killedByTimeout = true;
        child.kill();
      }
    }, 2500);
    child.stdin.write('g');
    child.stdin.end();
  };
  const abort = () => {
    clearTimeout(readyTimer);
    if (activeTimer) clearTimeout(activeTimer);
    if (child.exitCode === null) {
      try { child.stdin.destroy(); } catch {}
      child.kill();
    }
  };
  return { ready, start, contended, result, abort };
}

for (const stage of ['drain', 'link', 'commit', 'close', 'remove', 'lease']) test('barrier ' + stage, async t => {
  const f = fixture(t);
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 's2-hook-'));
  t.after(() => fs.rmSync(hookDir, { recursive: true, force: true }));
  const preloadPath = path.join(hookDir, 'barrier-preload.cjs');
  fs.writeFileSync(preloadPath, BARRIER_PRELOAD_SRC, { mode: 0o600 });
  const wrapperPath = path.join(hookDir, 'cross-wrapper.mjs');
  fs.writeFileSync(wrapperPath, BARRIER_CROSS_WRAPPER_SRC, { mode: 0o600 });

  const ctrl = new SharedArrayBuffer(8), ctrlView = new Int32Array(ctrl);
  const observeUrl = new URL('./helpers/s2-observe.mjs', import.meta.url).href;
  const coreUrl = new URL('../lib/core/local-index.mjs', import.meta.url).href;
  const newcomerUrl = new URL('./helpers/s2-newcomer.mjs', import.meta.url).href;

  // Pre-warm all three runtimes before starting any 2500ms/2000ms barrier timer
  // so cold module load never bleeds into live OPEN_BUSY_TIMEOUT_MS deadlines.
  const same = workerNewcomerPrepared(newcomerUrl, observeUrl, coreUrl, f.db);
  const cross = processNewcomerPrepared(wrapperPath, f.db, preloadPath, observeUrl, coreUrl, newcomerUrl, f.lock, f.dir);
  t.after(() => { same.abort(); cross.abort(); });

  const ownerWorker = new Worker(BARRIER_OWNER_WORKER_SRC, {
    eval: true,
    workerData: { db: f.db, stage, ctrl, observeUrl, coreUrl },
  });
  let ownerReadyResolve, ownerReadyReject, stageReachedResolve, stageReachedReject;
  const ownerReady = new Promise((resolve, reject) => {
    ownerReadyResolve = resolve;
    ownerReadyReject = reject;
  });
  const stageReached = new Promise((resolve, reject) => {
    stageReachedResolve = resolve;
    stageReachedReject = reject;
  });
  let ownerReadyDone = false;
  let stageTimer = null;
  const ownerReadyTimer = setTimeout(() => {
    if (ownerReadyDone) return;
    ownerReadyReject(new Error(`owner pre-warm timed out at ${stage}`));
  }, 10000);
  const ownerOutcome = new Promise((resolve, reject) => {
    let doneMsg;
    ownerWorker.on('message', msg => {
      if (msg?.type === 'ready' && !ownerReadyDone) {
        ownerReadyDone = true;
        clearTimeout(ownerReadyTimer);
        ownerReadyResolve();
      } else if (msg?.type === 'at-stage') {
        if (stageTimer) clearTimeout(stageTimer);
        stageReachedResolve();
      } else if (msg?.type === 'done') {
        doneMsg = msg;
      }
    });
    ownerWorker.once('error', err => {
      clearTimeout(ownerReadyTimer);
      if (stageTimer) clearTimeout(stageTimer);
      ownerReadyReject(err);
      stageReachedReject(err);
      reject(err);
    });
    ownerWorker.once('exit', code => {
      clearTimeout(ownerReadyTimer);
      if (stageTimer) clearTimeout(stageTimer);
      if (code !== 0 || !doneMsg) {
        const err = new Error(`barrier owner exited (${code})`);
        ownerReadyReject(err);
        stageReachedReject(err);
        reject(err);
      } else {
        resolve(doneMsg);
      }
    });
  });
  ownerOutcome.catch(() => {});

  try {
    await Promise.all([same.ready, cross.ready, ownerReady]);
    stageTimer = setTimeout(() => {
      stageReachedReject(new Error(`owner did not reach barrier ${stage}`));
    }, 2500);
    ownerWorker.postMessage('go');
    await stageReached;
  } catch (err) {
    clearTimeout(ownerReadyTimer);
    if (stageTimer) clearTimeout(stageTimer);
    await ownerWorker.terminate();
    throw err;
  }

  let samePid, crossPid;
  try {
    same.start();
    cross.start();
    await Promise.all([same.result, cross.contended]);
    Atomics.store(ctrlView, 1, 1);
    Atomics.notify(ctrlView, 1);
    samePid = await same.result;
    crossPid = await cross.result;
  } finally {
    if (Atomics.load(ctrlView, 1) === 0) {
      Atomics.store(ctrlView, 1, 1);
      Atomics.notify(ctrlView, 1);
    }
  }

  const { ok, paused } = await ownerOutcome;
  assert.equal(paused, true);
  assert.deepEqual(samePid, [0, 0, 0]);
  assert.equal(crossPid[0], 1);
  assert.ok(crossPid[1] && crossPid[2]);
  assert.equal(ok, stage !== 'remove');
  assert.deepEqual(fs.readdirSync(f.dir), []);
  assert.equal(f.attempt(), true);
  for (const [available, grants, opens] of newcomers(f.db)) {
    assert.equal(available, 1);
    assert.ok(grants && opens);
  }
  assert.deepEqual(fs.readdirSync(f.dir), []);
});
test('M5 cannot bypass live same-PID user', t => {
  const f = fixture(t), idx = f.index();
  assert.equal(idx.isAvailable(), true);
  try { assert.throws(() => api.acquireIndexMaintenanceLock(f.admission()), /busy|in use|maintenance/i); }
  finally { idx.close(); }
  acquire(f).release();
});
test('wrapper logs the physical target before a failed constructor', t => {
  const f = fixture(t);
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), 's2-log-'));
  t.after(() => fs.rmSync(logs, { recursive: true, force: true }));
  const file = logs + '/opens';
  const previous = process.env.AAV_TEST_SQLITE_OPEN_LOG;
  process.env.AAV_TEST_SQLITE_OPEN_LOG = file;
  t.after(() => {
    if (previous === undefined) delete process.env.AAV_TEST_SQLITE_OPEN_LOG;
    else process.env.AAV_TEST_SQLITE_OPEN_LOG = previous;
  });
  let before;
  const events = observe(t, f.db, 'init', op => {
    if (op === 'init') before = fs.existsSync(file) && fs.readFileSync(file, 'utf8');
  });
  assert.equal(f.attempt(), false);
  ordered(events, 'init');
  assert.equal(before, f.db + '\n');
});
for (const reason of ['private-directory-required', 'unsafe-index-object', 'unsafe-lease-directory',
  'incomplete-publication', 'legacy-unverified', 'protected-source', 'unknown-protection']) {
  test('pure refusal ' + reason, t => {
    const f = fixture(t);
    const opts = { dbPath: f.db };
    fs.writeFileSync(f.db, 'fixture', { mode: 0o600 });
    if (reason === 'private-directory-required') {
      const nested = f.root + '/wide';
      fs.mkdirSync(nested, { mode: 0o700 });
      fs.chmodSync(nested, 0o755);
      opts.dbPath = nested + '/index.sqlite';
    }
    if (reason === 'unsafe-index-object') fs.chmodSync(f.db, 0o666);
    if (reason === 'unsafe-lease-directory') {
      fs.mkdirSync(f.dir);
      fs.chmodSync(f.dir, 0o755);
    }
    if (reason === 'legacy-unverified') fs.writeFileSync(f.marker,
      JSON.stringify({ magic: 'agent-archive-viewer-derived-index-v3' }), { mode: 0o600 });
    if (reason === 'protected-source') opts.protectedPaths = [f.db];
    if (reason === 'unknown-protection') opts.config = null;
    const before = fs.statSync(f.root, { bigint: true }).ctimeNs;
    const events = observe(t, opts.dbPath);
    const index = api.createLocalSearchIndex(opts);
    try {
      assert.equal(index.isAvailable(), false);
      assert.ok(index.peekStats().degradedReason?.startsWith('Refusing ' + reason));
    } finally { index.close(); }
    assert.deepEqual(events.filter(e => e.op !== 'read-marker'), []);
    assert.equal(fs.statSync(f.root, { bigint: true }).ctimeNs, before);
  });
}

test('two stale reclaimers leave one intact owner', async t => {
  const f = fixture(t), file = asset('s2-race.mjs');
  const r = spawnSync(process.execPath, [file, f.db], { encoding: 'utf8', timeout: 2500 });
  if (r.error || r.signal || r.status !== 0) throw new Error(r.error?.message || r.stderr);
  assert.ok(fs.existsSync(f.lock));
  const contenders = [0, 1].map(() => new Worker(file, { workerData: { db: f.db } }));
  t.after(() => Promise.all(contenders.map(w => w.terminate())));
  const messages = () => Promise.all(contenders.map(w => once(w, 'message').then(([s]) => s)));
  assert.deepEqual(await messages(), ['ready', 'ready']);
  const results = messages();
  for (const w of contenders) w.postMessage('go');
  const verdict = await results;
  assert.deepEqual([...verdict].sort(), ['lost', 'won']);
  const winner = contenders[verdict.indexOf('won')];
  const st = fs.statSync(f.lock, { bigint: true });
  assert.throws(() => api.acquireIndexMaintenanceLock(f.admission()));
  assert.equal(fs.statSync(f.lock, { bigint: true }).ctimeNs, st.ctimeNs);
  const done = once(winner, 'message');
  winner.postMessage('release');
  assert.deepEqual(await done, ['done']);
  assert.ok(!fs.existsSync(f.lock));
  acquire(f).release();
});
test('E6 pre-surrender failure never deletes data', t => {
  const f = fixture(t);
  fs.writeFileSync(f.db, Buffer.alloc(4096, 65), { mode: 0o600 });
  fs.writeFileSync(f.marker, JSON.stringify(binding(f.db)), { mode: 0o600 });
  const events = observe(t, f.db, 'surrender');
  assert.equal(f.attempt(), false);
  ordered(events, 'probe', 'closed', 'surrender', 'release');
  assert.ok(events.find(e => e.op === 'surrender').owner);
  assert.ok(!events.some(e => ['remove', 'invalidate', 'link'].includes(e.op)));
  assert.deepEqual(fs.readFileSync(f.db), Buffer.alloc(4096, 65));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.marker)), binding(f.db));
});
test('rollback preserves competing publication and fences incomplete restart', t => {
  const f = fixture(t);
  let replacement;
  const events = observe(t, f.db, 'publish', op => {
    if (op !== 'publish' || replacement) return;
    fs.renameSync(f.db, f.db + '.original');
    fs.writeFileSync(f.db, 'competitor', { mode: 0o600, flag: 'wx' });
    replacement = binding(f.db);
  });
  assert.equal(f.attempt(), false);
  ordered(events, 'closed', 'publish');
  assert.ok(replacement && fs.existsSync(f.db));
  assert.deepEqual(binding(f.db), replacement);
  assert.deepEqual(newcomers(f.db), [[0, 0, 0], [0, 0, 0]]);
  assert.equal(fs.readFileSync(f.db, 'utf8'), 'competitor');
});
