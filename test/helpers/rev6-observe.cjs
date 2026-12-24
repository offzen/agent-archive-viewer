// Preload in isolated CLI children. Log attempts before dispatch, including failed opens.
const fs = require('node:fs');
const sqlite = require('node:sqlite');
const { syncBuiltinESMExports } = require('node:module');
const { REV6_DIR: dir, REV6_FAULT: fault } = process.env;
function emit(event) { fs.writeSync(3, event + '\n'); }
sqlite.DatabaseSync = new Proxy(sqlite.DatabaseSync, {
  construct(target, args) {
    emit(args[0] === ':memory:' ? 'memory' : 'file');
    if (fault === 'fts' && args[0] === ':memory:') throw new Error('test capability failure');
    return Reflect.construct(target, args);
  },
});
for (const name of ['open', 'readFile', 'writeFile', 'appendFile', 'truncate', 'chmod', 'chown',
  'mkdir', 'unlink', 'rm', 'rmdir', 'rename', 'link', 'symlink', 'copyFile', 'createReadStream',
  'createWriteStream', 'lstat', 'stat']) {
  for (const [api, key] of [[fs, name + 'Sync'], [fs, name], [fs.promises, name]]) {
    const original = api[key];
    if (!original) continue;
    api[key] = function (...args) {
      const paths = args.slice(0, ['rename', 'link', 'symlink', 'copyFile'].includes(name) ? 2 : 1);
      const path = paths.map(String).find(p => p === dir || p.startsWith(dir + '/'));
      if (path) {
        const marker = path === dir + '/index.sqlite.aav-cache-meta';
        const metadata = name === 'lstat' || name === 'stat';
        const flags = name === 'open' ? args[1] : name === 'createReadStream' ? args[1]?.flags : args[1]?.flag;
        const reading = ['readFile', 'open', 'createReadStream'].includes(name) &&
          (flags === undefined || typeof flags === 'function' || ['r', 'rs', 'sr'].includes(flags) ||
            (typeof flags === 'number' && !(flags & (3 | fs.constants.O_CREAT | fs.constants.O_TRUNC))));
        if (!metadata) emit(marker && reading ? 'marker' : name);
        if ((metadata && fault === 'stat' && path === dir + '/index.sqlite') ||
            (marker && reading && fault === 'read')) {
          emit('fault');
          const error = Object.assign(new Error('metadata unavailable'), { code: 'EIO' });
          if (api === fs.promises) return Promise.reject(error);
          if (typeof args.at(-1) === 'function') return process.nextTick(args.at(-1), error);
          if (name === 'createReadStream') {
            const stream = new (require('node:stream').Readable)({ read() {} });
            return stream.destroy(error);
          }
          throw error;
        }
      }
      return original.apply(this, args);
    };
  }
}
syncBuiltinESMExports();
