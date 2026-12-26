import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createIndexWorkerLeaseTracker } from '../lib/core/local-index.mjs';

function stageDbFixture(root, tracker, name, { holderPhase = 'bound', includeStage = false } = {}) {
  const stat = file => fs.lstatSync(file, { bigint: true });
  const target = path.join(root, name);
  const dir = `${target}.aav-leases`;
  fs.mkdirSync(dir, { mode: 0o700 });
  const holder = path.join(dir, 'maintenance.lock');
  const temp = path.join(root, `.${crypto.randomUUID()}.creating`);
  const stageFile = path.join(dir, `.stage-${crypto.randomBytes(16).toString('hex')}`);
  fs.writeFileSync(holder, name, { mode: 0o600 });
  fs.writeFileSync(temp, '', { mode: 0o600 });
  fs.linkSync(temp, target);
  if (includeStage) fs.writeFileSync(stageFile, name, { mode: 0o600 });
  const op = {
    target,
    dir,
    checked: { leaf: stat(root) },
    controls: stat(dir),
    options: { config: {}, protectedPaths: [] },
    protected: { names: new Set(), inodes: new Set() },
  };
  tracker.observe({ key: holder, op, file: holder, id: stat(holder), phase: holderPhase, raw: name });
  tracker.observe({ key: target, op, file: target, id: stat(target), phase: 'bound', initTarget: true });
  tracker.observe({ key: temp, op, file: temp, id: stat(temp), phase: 'bound', initTemp: true });
  if (includeStage) {
    tracker.observe({ key: stageFile, op, file: stageFile, id: stat(stageFile), phase: 'bound', stage: true });
  }
  return { temp, target, holder, ...(includeStage ? { stageFile } : {}) };
}

for (const fault of ['temp', 'target', 'stageFile']) {
  test(`P2D-01: retire() retains same-target maintenance lock after failed ${fault} unlink without blocking unrelated targets`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2d01-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const tracker = createIndexWorkerLeaseTracker();
    const includeStage = fault === 'stageFile';
    const failed = stageDbFixture(root, tracker, 'failed.db', { includeStage });
    const other = stageDbFixture(root, tracker, 'other.db', { includeStage });

    const realUnlink = fs.unlinkSync;
    let injected = false;
    const mock = t.mock.method(fs, 'unlinkSync', file => {
      if (file === failed[fault]) {
        injected = true;
        throw Object.assign(new Error('synthetic unlink failure'), { code: 'EIO' });
      }
      return realUnlink(file);
    });

    tracker.retire();
    mock.mock.restore();

    if (process.platform !== 'linux') {
      // walkIndexPath requires verifiable POSIX ACLs before touching any lease.
      assert.equal(injected, false);
      const files = [...Object.values(failed), ...Object.values(other)];
      assert.equal(tracker.pending, files.length);
      for (const file of files) assert.ok(fs.existsSync(file));
      return;
    }
    assert.ok(injected, `must inject unlink failure on ${fault}`);
    for (const file of Object.values(other)) {
      assert.equal(fs.existsSync(file), false, `unrelated target file ${file} must be cleaned`);
    }
    assert.ok(fs.existsSync(failed.holder), 'same-target maintenance.lock must be retained while staging/target cleanup failed');
    const expectedPending = fault === 'stageFile' ? 2 : fault === 'temp' ? 3 : 2;
    assert.equal(tracker.pending, expectedPending);

    tracker.retry();
    assert.equal(tracker.pending, 0);
    for (const file of Object.values(failed)) {
      assert.equal(fs.existsSync(file), false, `retried file ${file} must be removed once unlink succeeds`);
    }
  });
}

test('P2D-01: non-retired retry() retains closed rank-0 holder while same-target initTemp/initTarget are not yet safeToClean', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p2d01-live-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tracker = createIndexWorkerLeaseTracker();
  const staged = stageDbFixture(root, tracker, 'live.db', { holderPhase: 'closed' });

  // Before retire(), holder is safeToClean (phase='closed'), while initTemp/initTarget have phase='bound' (safeToClean=false).
  // retry() must NOT release maintenance.lock while incomplete cold-init files for the same target remain tracked!
  tracker.retry();
  assert.ok(fs.existsSync(staged.holder), 'closed maintenance.lock must not release before initTemp/initTarget are retired/cleaned');
  assert.ok(fs.existsSync(staged.temp));
  assert.ok(fs.existsSync(staged.target));

  // Once worker retires, all three clean up in rank order.
  tracker.retire();
  if (process.platform !== 'linux') {
    assert.equal(tracker.pending, 3);
    for (const file of Object.values(staged)) assert.ok(fs.existsSync(file));
    return;
  }
  assert.equal(tracker.pending, 0);
  for (const file of Object.values(staged)) {
    assert.equal(fs.existsSync(file), false);
  }
});
