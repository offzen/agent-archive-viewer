// Order 3 child observer: prove maintenance ownership brackets file SQLite opens and close.
const fs = require('node:fs');
const sqlite = require('node:sqlite');
const { syncBuiltinESMExports } = require('node:module');

function emit(event) {
  try { fs.writeSync(3, event + '\n'); } catch {}
}

const openSync = fs.openSync;
fs.openSync = function (target, ...args) {
  const result = openSync.call(this, target, ...args);
  if (String(target).endsWith('/maintenance.lock') && args[0] === 'wx') emit('owner-acquire');
  if (String(target).endsWith('.lease') && args[0] === 'wx') emit('use-lease-create');
  return result;
};

const fchmodSync = fs.fchmodSync;
fs.fchmodSync = function (fd, mode, ...args) {
  const before = fs.fstatSync(fd);
  const result = fchmodSync.call(this, fd, mode, ...args);
  if (before.isDirectory() && (before.mode & 0o777) !== 0o700 && mode === 0o700) emit('directory-tighten');
  return result;
};

const chmodSync = fs.chmodSync;
fs.chmodSync = function (target, mode, ...args) {
  const before = fs.lstatSync(target);
  const result = chmodSync.call(this, target, mode, ...args);
  if (before.isDirectory() && (before.mode & 0o777) !== 0o700 && mode === 0o700) emit('directory-tighten');
  return result;
};

const lstatSync = fs.lstatSync;
fs.lstatSync = function (target, ...args) {
  if (String(target) === process.env.S3_METADATA_ERROR_PATH) throw Object.assign(new Error('injected metadata EIO'), {code:'EIO',path:String(target)});
  return lstatSync.call(this, target, ...args);
};

const unlinkSync = fs.unlinkSync;
fs.unlinkSync = function (target, ...args) {
  const result = unlinkSync.call(this, target, ...args);
  if (String(target).endsWith('/maintenance.lock')) emit('owner-release');
  if (String(target).endsWith('.aav-cache-meta')) emit('marker-remove');
  if (String(target).endsWith('.sqlite')) emit('main-remove');
  return result;
};

const DatabaseSync = sqlite.DatabaseSync;
const files = new WeakSet();
sqlite.DatabaseSync = new Proxy(DatabaseSync, {
  construct(target, args) {
    emit(args[0] === ':memory:' ? 'sqlite-memory-open' : 'sqlite-file-open');
    if (args[0] !== ':memory:' && process.env.S3_FAIL_FILE_OPEN === '1') {
      throw Object.assign(new Error('injected SQLite file-open failure'), { code: 'SQLITE_CANTOPEN' });
    }
    const connection = Reflect.construct(target, args);
    if (args[0] !== ':memory:') files.add(connection);
    return connection;
  },
});

const close = DatabaseSync.prototype.close;
DatabaseSync.prototype.close = function (...args) {
  const result = close.apply(this, args);
  emit(files.has(this) ? 'sqlite-file-close' : 'sqlite-memory-close');
  files.delete(this);
  return result;
};

syncBuiltinESMExports();
