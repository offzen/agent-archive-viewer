import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildAuthorizationRoots, resolveCanonicalPath } from '../lib/core/fs-browser.mjs';
import { createCodexAdapter } from '../lib/sources/claude-codex-adapter.mjs';

function fixture(t) {
  const dir = resolveCanonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), 'reuse-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('repeated roots share one stat per request and retain configured label', t => {
  const dir = fixture(t);
  const candidates = [{ path: dir, kind: 'session' }, { path: dir, label: 'chosen' }, dir];
  const stat = t.mock.method(fs, 'statSync');
  assert.equal(buildAuthorizationRoots(candidates)[0].label, 'chosen');
  assert.equal(stat.mock.callCount(), 1);
  fs.rmdirSync(dir);
  assert.deepEqual(buildAuthorizationRoots(candidates), []);
});

test('unchanged summaries avoid reads, invalidate, replace and delete match full scans', t => {
  const dir = fixture(t);
  const file = path.join(dir, 'sample.jsonl');
  function write(fp, content) {
    fs.writeFileSync(fp, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content } }));
    fs.utimesSync(fp, 1700000000, 1700000000);
  }
  write(file, 'first');
  const source = () => createCodexAdapter({ dir, ttlMs: 0 });
  const a = source();
  const read = t.mock.method(fs, 'readFileSync');
  const first = a.listSessions();
  assert.equal(first.items.length, 1);
  assert.deepEqual(a.listSessions(), first);
  const reads = () => read.mock.calls.filter(c => c.arguments[0] === file).length;
  assert.equal(reads(), 1);
  a.invalidateCache();
  assert.deepEqual(a.listSessions(), first);
  assert.equal(reads(), 2);
  write(file + '.new', 'other');
  fs.renameSync(file + '.new', file);
  const next = a.listSessions();
  assert.notDeepEqual(next.items, first.items);
  assert.deepEqual(next, source().listSessions());
  fs.unlinkSync(file);
  assert.deepEqual(a.listSessions(), source().listSessions());
});
