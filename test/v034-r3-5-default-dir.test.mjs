// v0.3.4 R3.5 contract. Refines R3.1 for the default cache directory only:
//   R3.5.1 when the index lives directly in the default cache directory
//          (~/.cache/agent-archive-viewer), that directory is a real directory (not a
//          symlink) owned by the current user, and its mode is wider than 0700, it is
//          tightened to 0700 (confirmed by a fresh stat) and the index opens.
//   R3.5.2 a symlinked default directory is refused and its target is not changed.
//   R3.5.3 a default directory owned by another user is refused and not changed (root only).
//   R3.5.4 a custom index directory is still refused (R3.1) and the reason gives the fix
//          command `chmod 700 <dir>`.
import test from 'node:test';
const linuxIndexTest = (name, ...args) => test(name, { skip: process.platform !== 'linux' }, ...args);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const LOCAL_INDEX_URL = new URL('../lib/core/local-index.mjs', import.meta.url).href;
const BASE_CONFIG = { disableAutoDiscovery: true, workspaceRoots: [], sources: {} };
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return dir;
}

// Opens dbPath in a child whose HOME is `home`, so os.homedir() names the default cache dir.
function openInChild(home, dbPath) {
  const src = `
    const m = await import(${JSON.stringify(LOCAL_INDEX_URL)});
    const idx = m.createLocalSearchIndex({ dbPath: ${JSON.stringify(dbPath)}, config: ${JSON.stringify(BASE_CONFIG)}, protectedPaths: [] });
    const available = idx.isAvailable();
    const reason = idx.stats().degradedReason;
    idx.close();
    process.stdout.write('RESULT ' + JSON.stringify({ available, reason }) + '\\n');
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', src], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', code => {
      const line = out.split('\n').find(l => l.startsWith('RESULT '));
      if (code !== 0 || !line) return reject(new Error(`child failed (${code}): ${out}${err}`));
      resolve(JSON.parse(line.slice(7)));
    });
  });
}

const mode = p => fs.statSync(p).mode & 0o777;

linuxIndexTest('R3.5.1: a too-open default cache directory owned by the user is tightened to 0700', async t => {
  const home = tmpDir(t, 'aav-r3-5-1-');
  const dotCache = path.join(home, '.cache');
  const cacheDir = path.join(dotCache, 'agent-archive-viewer');
  fs.mkdirSync(dotCache, { mode: 0o700 });
  fs.mkdirSync(cacheDir);
  fs.chmodSync(cacheDir, 0o755);
  const res = await openInChild(home, path.join(cacheDir, 'index.db'));
  assert.equal(res.available, true, `default directory must be tightened and open: ${res.reason}`);
  assert.equal(mode(cacheDir), 0o700, 'default directory is now 0700');
});

linuxIndexTest('R3.5.2: a symlinked default cache directory is refused and its target left unchanged', async t => {
  const home = tmpDir(t, 'aav-r3-5-2-');
  const real = path.join(home, 'elsewhere');
  fs.mkdirSync(real);
  fs.chmodSync(real, 0o755);
  fs.mkdirSync(path.join(home, '.cache'), { mode: 0o700 });
  fs.symlinkSync(real, path.join(home, '.cache', 'agent-archive-viewer'));
  const res = await openInChild(home, path.join(home, '.cache', 'agent-archive-viewer', 'index.db'));
  assert.equal(res.available, false, 'a symlinked default directory must be refused');
  assert.match(String(res.reason), /^Refusing\b/);
  assert.equal(mode(real), 0o755, 'the symlink target must not be chmodded');
  assert.equal(fs.existsSync(path.join(real, 'index.db')), false);
});

test('R3.5.3: a default cache directory owned by another user is refused and left unchanged', {
  skip: process.platform !== 'linux' ? 'linux only' : (!isRoot ? 'needs root to chown' : false),
}, async t => {
  const home = tmpDir(t, 'aav-r3-5-3-');
  const dotCache = path.join(home, '.cache');
  const cacheDir = path.join(dotCache, 'agent-archive-viewer');
  fs.mkdirSync(dotCache, { mode: 0o700 });
  fs.mkdirSync(cacheDir);
  fs.chmodSync(cacheDir, 0o755);
  fs.chownSync(cacheDir, 65534, 65534);
  const res = await openInChild(home, path.join(cacheDir, 'index.db'));
  assert.equal(res.available, false);
  assert.match(String(res.reason), /^Refusing\b.*\b(owner|owned)/i);
  assert.equal(mode(cacheDir), 0o755, 'a foreign-owned directory must not be chmodded');
});

linuxIndexTest('R3.5.4: a custom index directory is still refused and the reason gives the chmod fix', async t => {
  const home = tmpDir(t, 'aav-r3-5-4-');
  const custom = path.join(home, 'custom-idx');
  fs.mkdirSync(custom);
  fs.chmodSync(custom, 0o755);
  const res = await openInChild(home, path.join(custom, 'index.db'));
  assert.equal(res.available, false, 'custom directories are never tightened automatically');
  assert.match(String(res.reason), /^Refusing\b.*private index directory.*0700/i);
  assert.equal(String(res.reason).includes(custom), false, 'refusal must not expose the canonical directory path');
  assert.equal(mode(custom), 0o755, 'custom directory left unchanged');
});
