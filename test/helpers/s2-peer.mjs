import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
const [dbPath, entry] = process.argv.slice(2);
function stop(stage) {
  fs.writeSync(1, stage + '\n');
  assert.equal(fs.readSync(0, Buffer.alloc(1)), 1);
}
const peer = new DatabaseSync(dbPath);
peer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=3; BEGIN');
peer.prepare('SELECT count(*) FROM sqlite_master').get();
stop('before');
if (entry.startsWith('raw')) {
  fs.closeSync(fs.openSync(dbPath + (entry === 'raw-main' ? '' : '-shm'), 'r'));
  stop('during');
} else {
  let paused = false, injected = false, destructive = false;
  function barrier() {
    if (!paused) stop('during');
    paused = true;
  }
  const metadata = ['E3', 'E7'].includes(entry);
  const heal = entry.startsWith('E6');
  const stat = fs.lstatSync, unlink = fs.unlinkSync;
  fs.lstatSync = function (file, ...args) {
    if (metadata && file === dbPath) barrier();
    return stat(file, ...args);
  };
  if (heal) {
    fs.writeFileSync(dbPath + '.aav-leases/unknown.lease', '{}', { mode: 0o600 });
    fs.unlinkSync = function (file) {
      if (file === dbPath || file === dbPath + '.aav-cache-meta') {
        destructive = true;
        throw new Error('destructive attempt');
      }
      return unlink(file);
    };
  }
  const prepare = DatabaseSync.prototype.prepare, close = DatabaseSync.prototype.close;
  DatabaseSync.prototype.prepare = function (...args) {
    if (this.location() === dbPath && !metadata) {
      if (entry !== 'E6-abort') barrier();
      if (heal) {
        injected = true;
        throw Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
      }
    }
    return prepare.apply(this, args);
  };
  DatabaseSync.prototype.close = function () {
    if (injected && entry === 'E6-abort') barrier();
    return close.call(this);
  };
  syncBuiltinESMExports();
  const api = await import('../../lib/core/local-index.mjs');
  if (entry === 'E2') assert.equal(api.validateDerivedIndexDbPath(dbPath), dbPath);
  else if (entry === 'E3') assert.equal(api.inspectDerivedIndexStatus(dbPath).trust, 'verified');
  else {
    const index = api.createLocalSearchIndex({ dbPath });
    if (entry === 'E7') assert.equal(index.canReuse({ dbPath }), true);
    else assert.equal(index.isAvailable(), !heal);
    index.close();
  }
  assert.equal(injected, heal);
  assert.ok(paused && !destructive);
}
stop('after');
peer.close();
stop('closed');
