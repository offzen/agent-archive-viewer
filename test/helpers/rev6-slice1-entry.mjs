// Child entry for private fixture trees. All events are attempts, never inferred outcomes.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolveConfig } from '../../lib/config.mjs';
const { op, db, options, env, config, protectedPaths, faultDir, fault } = JSON.parse(process.argv[2]);
const emit = s => fs.writeSync(3, s + '\n');
for (const name of ['statfsSync', 'lstatSync', 'mkdirSync', 'linkSync', 'fchmodSync']) {
  const original = fs[name];
  fs[name] = function (p, ...args) {
    if (name === 'statfsSync' && p === faultDir) {
      emit('fs-fault');
      if (fault === 'io') throw Object.assign(new Error('statfs'), { code: 'EIO' });
      return { type: 0x6969 };
    }
    if (name === 'lstatSync' && p === '/' && fault === 'uid') {
      emit('uid-fault');
      return Object.assign(original(p, ...args), { uid: args[0]?.bigint ? 65534n : 65534 });
    }
    if (name === 'mkdirSync') emit('mkdir:' + p + ':' + Boolean(args[0]?.recursive));
    if (name === 'fchmodSync') emit('fchmod');
    if (name === 'linkSync' && args[0] === db && fault === 'link') {
      emit('link-fault');
      throw Object.assign(new Error('link'), { code: 'EPERM' });
    }
    return original(p, ...args);
  };
}
syncBuiltinESMExports();
const mod = await import('../../lib/core/local-index.mjs');
const params = { config, protectedPaths };
let result;
if (op === 'config') result = { path: resolveConfig({ options, env }).indexDbPath };
if (op === 'exports') result = { exposed: 'ensurePrivateIndexDir' in mod };
if (op === 'status') result = mod.inspectDerivedIndexStatus(db, params);
if (op === 'init') {
  const index = mod.createLocalSearchIndex({ dbPath: db, ...params });
  try { result = { available: index.isAvailable(), reason: index.stats().degradedReason }; }
  finally { index.close(); }
}
if (op === 'admit') result = typeof mod.admitIndexPath === 'function'
  ? mod.admitIndexPath(db, { ...params, purpose: 'status' }) : { missingEntry: true };
console.log(JSON.stringify(result));
