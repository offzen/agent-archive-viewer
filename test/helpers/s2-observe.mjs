// Isolated synchronous entry observer. Keep native syscall evidence separate.
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
const sqlite = createRequire(import.meta.url)('node:sqlite');

let onOpen;
sqlite.DatabaseSync = new Proxy(sqlite.DatabaseSync, {
  construct(target, args) {
    return onOpen ? onOpen(target, args) : Reflect.construct(target, args);
  },
});
syncBuiltinESMExports();

export function observe(t, db, fault, pause = () => {}) {
  const marker = db + '.aav-cache-meta', dir = db + '.aav-leases', lock = dir + '/maintenance.lock';
  const events = [];
  let injected = false, linked = false, committed = false;
  function record(op) {
    const owner = fs.existsSync(lock);
    const leases = fs.existsSync(dir) ? list(dir).filter(p => p.endsWith('.lease')) : [];
    events.push({ op, owner, leases, complete: fs.existsSync(marker) });
    pause(op);
    if (fault === op && !injected) {
      injected = true;
      throw Object.assign(new Error('fixture IO failure'), { code: 'EIO', errcode: 10 });
    }
  }
  const list = fs.readdirSync;
  let draining = false;
  t.mock.method(fs, 'readdirSync', (p, ...args) => {
    if (p === dir && !draining && fs.existsSync(lock)) {
      draining = true;
      pause('drain');
    }
    return list(p, ...args);
  });
  const family = [db, db + '-wal', db + '-shm', db + '-journal'];
  for (const method of ['openSync', 'linkSync', 'unlinkSync', 'renameSync', 'readFileSync', 'writeFileSync']) {
    const original = fs[method];
    t.mock.method(fs, method, function (p, ...args) {
      if (method === 'linkSync') {
        if (args[0] === db) record('link');
        if (args[0] === marker) record('publish');
      } else if (method === 'unlinkSync') {
        if (p === db) record('remove');
        else if (p === marker) record('invalidate');
        else if (p === lock) record('release');
        else if (p === linked) record('untemp');
        else if (String(p).endsWith('.lease')) record('surrender');
      } else if (family.includes(p)) record('raw');
      else if (p === marker && method === 'openSync') record('read-marker');
      else if (method === 'openSync' && String(p).endsWith('.lease')) record('lease');
      const value = original(p, ...args);
      if (method === 'linkSync' && args[0] === db) linked = p;
      return value;
    });
  }
  syncBuiltinESMExports();
  onOpen = (target, args) => {
    if (args[0] === ':memory:') return Reflect.construct(target, args);
    record(args[0] !== db ? 'other' : args[1]?.readOnly ? 'probe' : linked && !fs.existsSync(marker) ? 'init' : 'use');
    const connection = Reflect.construct(target, args);
    for (const name of ['exec', 'prepare', 'close']) {
      const original = connection[name];
      connection[name] = function (...params) {
        const commit = name === 'exec' && /\bCOMMIT\b/i.test(params[0]);
        if (commit) record('commit');
        if (committed && name === 'prepare') record('validate');
        if (name === 'close') record('close');
        const result = original.apply(connection, params);
        if (commit) committed = true;
        if (name === 'close') record('closed');
        return result;
      };
    }
    return connection;
  };
  t.after(() => { onOpen = null; t.mock.restoreAll(); syncBuiltinESMExports(); });
  return events;
}
