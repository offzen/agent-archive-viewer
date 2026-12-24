// v0.3.4 Order 3 CLI maintenance contract; authored by the primary model.
import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createArchiveViewerServer } from '../lib/server.mjs';

const BIN = fileURLToPath(new URL('../bin/archive-viewer.mjs', import.meta.url));
const OBSERVER = fileURLToPath(new URL('./helpers/s3-observe.cjs', import.meta.url));
const CORE = new URL('../lib/core/local-index.mjs', import.meta.url).href;
const test = process.platform === 'linux' && process.geteuid() === 0 ? nodeTest : nodeTest.skip;

function fixture(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-s3-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  fs.chmodSync(home, 0o700);
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions, { mode: 0o700 });
  fs.writeFileSync(path.join(sessions, 's.md'), '# Slice3\n\n## user\nOrder3Canary\n\n## assistant\nok\n');
  const dbPath = options.dbPath || path.join(home, 'cache', 'nested', 'index.sqlite');
  const cfgPath = path.join(home, 'config.json');
  const config = {
    disableAutoDiscovery: true,
    onlySources: ['markdown'],
    indexDbPath: dbPath,
    sources: { markdown: { dirs: [sessions] } },
  };
  if (options.protectedPaths) config.protectedPaths = options.protectedPaths;
  fs.writeFileSync(cfgPath, JSON.stringify(config), { mode: 0o600 });
  return { home, sessions, dbPath, cfgPath };
}

function cli(f, action, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN, 'index', action, '--config', f.cfgPath, '--index-db', f.dbPath, '--json'], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, HOME: f.home, ...extraEnv },
  });
}

function observedCli(f, action, extraEnv = {}) {
  const run = spawnSync(process.execPath, ['--require', OBSERVER, BIN, 'index', action, '--config', f.cfgPath, '--index-db', f.dbPath, '--json'], {
    encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, HOME: f.home, ...extraEnv },
  });
  run.events = (run.output?.[3] || Buffer.alloc(0)).toString('utf8').trim().split('\n').filter(Boolean);
  return run;
}

function assertOwnerBracketsFileOpen(run) {
  let owner = false, opened = 0, count = 0;
  for (const event of run.events) {
    if (event === 'owner-acquire') { assert.equal(owner, false); owner = true; }
    if (event === 'sqlite-file-open') { assert.equal(owner, true, run.events.join(' -> ')); opened++; count++; }
    if (event === 'sqlite-file-close') { assert.equal(owner, true); assert.ok(opened > 0); opened--; }
    if (event === 'owner-release') { assert.equal(owner, true); assert.equal(opened, 0); owner = false; }
  }
  assert.equal(owner, false);
  assert.equal(opened, 0);
  assert.ok(count > 0);
  assert.equal(run.events.includes('use-lease-create'), false);
}

function parsed(run) {
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

function library(f, body) {
  return spawnSync(process.execPath, ['--input-type=module', '-e',
    'import fs from "node:fs"; import path from "node:path"; import { spawnSync } from "node:child_process";' +
    'const core = await import(' + JSON.stringify(CORE) + ');' +
    'const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));' +
    'const raw = config.indexDbPath; const options = {purpose:"maintenance", operation:"rebuild", config, protectedPaths:[]};' + body,
    f.cfgPath, BIN], { encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: f.home } });
}

function snapshot(root) {
  const rows = [];
  const visit = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p, { bigint: true });
      rows.push([path.relative(root, p), st.mode.toString(), st.uid.toString(), st.dev.toString(), st.ino.toString(), st.size.toString(), st.mtimeNs.toString(), st.ctimeNs.toString(), st.isDirectory() ? 'dir' : 'file', st.isSymbolicLink() ? fs.readlinkSync(p) : '']);
      if (st.isDirectory()) visit(p);
    }
  };
  visit(root);
  return rows;
}

function familySnapshot(dbPath) {
  return [dbPath, dbPath + '-wal', dbPath + '-shm', dbPath + '-journal', dbPath + '.aav-cache-meta'].map(p => {
    try {
      const st = fs.lstatSync(p, { bigint: true });
      return [path.basename(p), st.mode.toString(), st.uid.toString(), st.dev.toString(), st.ino.toString(), fs.readFileSync(p).toString('base64')];
    } catch (error) {
      if (error.code === 'ENOENT') return [path.basename(p), null];
      throw error;
    }
  });
}

function publicationSnapshot(dbPath) {
  return [dbPath, dbPath + '.aav-cache-meta'].map(p => {
    try {
      const st = fs.lstatSync(p, { bigint: true });
      return [path.basename(p), st.dev.toString(), st.ino.toString(), st.mode.toString(), fs.readFileSync(p).toString('base64')];
    } catch (error) {
      if (error.code === 'ENOENT') return [path.basename(p), null];
      throw error;
    }
  });
}

function setIndexConfig(f, dbPath, protectedPaths) {
  const config = JSON.parse(fs.readFileSync(f.cfgPath, 'utf8'));
  config.indexDbPath = dbPath;
  if (protectedPaths !== undefined) config.protectedPaths = protectedPaths;
  fs.writeFileSync(f.cfgPath, JSON.stringify(config), { mode: 0o600 });
  f.dbPath = dbPath;
}

function corruptMain(dbPath) {
  const before = fs.statSync(dbPath, { bigint: true });
  const fd = fs.openSync(dbPath, 'r+');
  try { fs.writeSync(fd, Buffer.alloc(100, 0x58), 0, 100, 0); } finally { fs.closeSync(fd); }
  const after = fs.statSync(dbPath, { bigint: true });
  assert.equal(after.dev, before.dev);
  assert.equal(after.ino, before.ino);
}

function addForeignSchema(dbPath) {
  const db = new DatabaseSync(dbPath);
  try { db.exec('CREATE TABLE foreign_order3_probe (value TEXT NOT NULL)'); }
  finally { db.close(); }
}

function assertObservedOwnerBracket(run) {
  assertOwnerBracketsFileOpen(run);
}

test('Order 3 E4: drop of a fully absent family is a no-op without creating its parent or lease tree', t => {
  const f = fixture(t);
  const before = snapshot(f.home);
  const run = observedCli(f, 'drop');
  const out = parsed(run);
  assert.equal(out.ok, true);
  assert.equal(run.events.includes('owner-acquire'), false);
  assert.equal(out.action, 'drop');
  assert.equal(out.removed, false);
  assert.deepEqual(snapshot(f.home), before);
  assert.equal(fs.existsSync(path.dirname(f.dbPath)), false);
});

test('Order 3 E4: drop of an absent family in an existing trusted private directory is an idempotent no-op', t => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.dbPath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(f.dbPath), 0o700);
  const before = snapshot(f.home);
  const run = observedCli(f, 'drop');
  const out = parsed(run);
  assert.equal(out.ok, true);
  assert.equal(run.events.includes('owner-acquire'), false);
  assert.equal(out.action, 'drop');
  assert.equal(out.removed, false);
  assert.deepEqual(snapshot(f.home), before);
});

test('Order 3 E4/E5: cold rebuild admits and creates checked private parents, then vacuum uses exclusive tenure', t => {
  const f = fixture(t);
  const buildRun = observedCli(f, 'rebuild');
  const build = parsed(buildRun);
  assertObservedOwnerBracket(buildRun);
  assert.equal(build.ok, true);
  assert.equal(build.action, 'rebuild');
  assert.equal(fs.existsSync(f.dbPath), true);
  assert.equal(fs.statSync(path.dirname(f.dbPath)).mode & 0o777, 0o700);
  const vacuumRun = observedCli(f, 'vacuum');
  const vacuum = parsed(vacuumRun);
  assertOwnerBracketsFileOpen(vacuumRun);
  assert.equal(vacuum.ok, true);
  assert.equal(vacuum.action, 'vacuum');
  assert.equal(fs.existsSync(f.dbPath), true);
});

test('Order 3 M1: vacuum of a missing target refuses with exit 3 and creates no directory or lease', t => {
  const f = fixture(t);
  const before = snapshot(f.home);
  const run = cli(f, 'vacuum');
  assert.equal(run.status, 3, run.stderr || run.stdout);
  assert.deepEqual(snapshot(f.home), before);
  assert.equal(fs.existsSync(path.dirname(f.dbPath)), false);
});

test('Order 3 E5: rebuild alone tightens an eligible owned 0755 default index directory', t => {
  const f = fixture(t);
  const dir = path.join(f.home, '.cache', 'agent-archive-viewer');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  setIndexConfig(f, path.join(dir, 'search-index.sqlite'));
  const run = observedCli(f, 'rebuild');
  parsed(run);
  assert.ok(run.events.indexOf('directory-tighten') > run.events.indexOf('owner-acquire'), run.events.join(' -> '));
  assert.ok(run.events.indexOf('owner-acquire') >= 0);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(f.dbPath), true);
});

test('Order 3 M2: rebuild admission alone never creates or tightens directories', t => {
  for (const wide of [false, true]) {
    const f = fixture(t);
    if (wide) {
      const dir = path.join(f.home, '.cache', 'agent-archive-viewer');
      fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
      fs.chmodSync(dir, 0o755);
      setIndexConfig(f, path.join(dir, 'search-index.sqlite'));
    }
    const before = snapshot(f.home);
    assert.equal(parsed(library(f, 'console.log(JSON.stringify(core.admitIndexPath(raw, options)));')).ok, true);
    assert.deepEqual(snapshot(f.home), before);
  }
});

test('Order 3 E4: absent drop admissions cannot be used to create a lock or directory', t => {
  const f = fixture(t);
  const before = snapshot(f.home);
  const out = parsed(library(f,
    'const a = core.admitIndexPath(raw, {...options, operation:"drop"});' +
    'let code = null; try { const h = core.acquireIndexMaintenanceLock(a); h.release(); } catch(e) { code = e.code; }' +
    'console.log(JSON.stringify({admitted:a.ok, absent:a.absent, code}));'));
  assert.deepEqual(out, { admitted: true, absent: true, code: 'EINDEXDIRPOLICY' });
  assert.deepEqual(snapshot(f.home), before);
});

test('Order 3 M2: busy rebuild leaves the default directory at 0755 and the publication intact', t => {
  const f = fixture(t);
  const dir = path.join(f.home, '.cache', 'agent-archive-viewer');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  setIndexConfig(f, path.join(dir, 'search-index.sqlite'));
  parsed(cli(f, 'rebuild'));
  const before = publicationSnapshot(f.dbPath);
  const out = parsed(library(f,
    'const h = core.acquireIndexMaintenanceLock(core.admitIndexPath(raw, options));' +
    'fs.chmodSync(path.dirname(raw), 0o755);' +
    'try { const r = spawnSync(process.execPath, [process.argv[2], "index", "rebuild", "--config", process.argv[1], "--json"], {encoding:"utf8",timeout:30000});' +
    'console.log(JSON.stringify({status:r.status, mode:fs.statSync(path.dirname(raw)).mode & 0o777, output:r.stdout+r.stderr})); }' +
    'finally { fs.chmodSync(path.dirname(raw), 0o700); h.release(); }'));
  assert.equal(out.status, 3, out.output);
  assert.match(out.output, /busy|in use/i);
  assert.equal(out.mode, 0o755);
  assert.deepEqual(publicationSnapshot(f.dbPath), before);
  assert.equal(fs.existsSync(f.dbPath + '.aav-leases/maintenance.lock'), false);
});

test('Order 3 M2: foreign-schema refusal does not tighten a default 0755 directory', t => {
  const f = fixture(t);
  const dir = path.join(f.home, '.cache', 'agent-archive-viewer');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  setIndexConfig(f, path.join(dir, 'search-index.sqlite'));
  parsed(cli(f, 'rebuild'));
  addForeignSchema(f.dbPath);
  fs.chmodSync(dir, 0o755);
  const before = publicationSnapshot(f.dbPath);
  const run = observedCli(f, 'rebuild');
  assert.equal(run.status, 3, run.stderr || run.stdout);
  assert.match(run.stderr + run.stdout, /foreign SQLite database/i);
  assertOwnerBracketsFileOpen(run);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  assert.deepEqual(publicationSnapshot(f.dbPath), before);
  assert.equal(fs.existsSync(f.dbPath + '.aav-leases/maintenance.lock'), false);
});

test('Order 3 E5: a competing mkdir or alias after admission is never tightened or used', t => {
  for (const kind of ['custom', 'default', 'alias']) {
    const symlink = kind === 'alias';
    const f = fixture(t);
    if (kind === 'default') setIndexConfig(f, path.join(f.home, '.cache', 'agent-archive-viewer', 'search-index.sqlite'));
    const out = parsed(library(f,
      'const a = core.admitIndexPath(raw, options);' +
      'fs.mkdirSync(path.dirname(path.dirname(raw)), {recursive:true,mode:0o700});' +
      (symlink ? 'const other = path.join(process.env.HOME,"other"); fs.mkdirSync(other,{mode:0o700}); fs.symlinkSync(other,path.dirname(raw));' :
        'fs.mkdirSync(path.dirname(raw),{mode:0o755}); fs.chmodSync(path.dirname(raw),0o755);') +
      'let code=null; try { const h=core.acquireIndexMaintenanceLock(a); h.release(); } catch(e) { code=e.code; }' +
      'console.log(JSON.stringify({admitted:a.ok,code,mode:fs.statSync(path.dirname(raw)).mode & 0o777, exists:fs.existsSync(raw),isLink:fs.lstatSync(path.dirname(raw)).isSymbolicLink(), entries:fs.readdirSync(path.dirname(raw))}));'));
    assert.equal(out.admitted, true);
    assert.equal(out.code, 'EINDEXDIRPOLICY');
    assert.equal(out.exists, false);
    assert.equal(out.mode, symlink ? 0o700 : 0o755);
    assert.equal(out.isLink, symlink);
    assert.deepEqual(out.entries, []);
  }
});

test('Order 3 M2: a live cold publisher is reported busy before partial-publication classification', t => {
  const f = fixture(t);
  const out = parsed(library(f,
    'const h=core.acquireIndexMaintenanceLock(core.admitIndexPath(raw,options));' +
    'fs.writeFileSync(raw,"pending",{mode:0o600});' +
    'try { const r=spawnSync(process.execPath,[process.argv[2],"index","rebuild","--config",process.argv[1],"--json"],{encoding:"utf8",timeout:30000});' +
    'console.log(JSON.stringify({status:r.status,output:r.stdout+r.stderr,main:fs.readFileSync(raw,"utf8"),marker:fs.existsSync(raw+".aav-cache-meta")})); }' +
    'finally { fs.unlinkSync(raw); h.release(); }'));
  assert.equal(out.status, 3, out.output);
  assert.match(out.output, /busy|in use/i);
  assert.equal(out.main, 'pending');
  assert.equal(out.marker, false);
});

test('Order 3 owner capabilities: generic, copied, stale, wrong-operation and changed protections fail closed', t => {
  const f = fixture(t);
  parsed(cli(f, 'rebuild'));
  const before = publicationSnapshot(f.dbPath);
  const out = parsed(library(f,
    'const denied=[]; function check(fn){ try {fn();denied.push(false);} catch(e){denied.push(e.code==="EINDEXDIRPOLICY");} }' +
    'for (const operation of [undefined,"drop","rebuild"]) {' +
    'const h=core.acquireIndexMaintenanceLock(core.admitIndexPath(raw,{...options,operation}));' +
    'const remove=(owner,extra={})=>core.removeDerivedIndexFiles(raw,{config,protectedPaths:[],owner,...extra});' +
    'const open=(owner,extra={})=>core.createLocalSearchIndex({dbPath:raw,config,protectedPaths:[],maintenanceOwner:owner,...extra});' +
    'check(()=>remove({...h}));check(()=>open({...h}));' +
    'check(()=>remove(h,{protectedPaths:["/other"]}));check(()=>open(h,{protectedPaths:["/other"]}));' +
    'check(()=>core.removeDerivedIndexFiles(raw+"-other",{config,owner:h}));check(()=>open(h,{dbPath:raw+"-other"}));' +
    'if(!operation){check(()=>remove(h));check(()=>open(h));} if(operation==="drop") check(()=>open(h));' +
    'h.release();check(()=>remove(h));check(()=>open(h)); } console.log(JSON.stringify(denied));'));
  assert.ok(out.length >= 27);
  assert.equal(out.every(Boolean), true, JSON.stringify(out));
  assert.deepEqual(publicationSnapshot(f.dbPath), before);
});

test('Order 3 owner lifecycle: release while open retains exclusion and close leaves explicit ownership', t => {
  const f = fixture(t);
  parsed(cli(f, 'rebuild'));
  const out = parsed(library(f,
    'const h=core.acquireIndexMaintenanceLock(core.admitIndexPath(raw,{...options,operation:"vacuum"}));' +
    'const idx=core.createLocalSearchIndex({dbPath:raw,config,protectedPaths:[],maintenanceOwner:h});' +
    'const available=idx.isAvailable();try{h.release();}catch{} const whileOpen=fs.existsSync(raw+".aav-leases/maintenance.lock");' +
    'idx.close();const afterClose=fs.existsSync(raw+".aav-leases/maintenance.lock");h.release();' +
    'console.log(JSON.stringify({available,whileOpen,afterClose,afterRelease:fs.existsSync(raw+".aav-leases/maintenance.lock")}));'));
  assert.deepEqual(out, {available:true,whileOpen:true,afterClose:true,afterRelease:false});
});

test('Order 3 E4/M1: complete wide default targets refuse drop and vacuum without mutation', t => {
  for (const action of ['drop','vacuum']) {
    const f=fixture(t); const dir=path.join(f.home,'.cache','agent-archive-viewer');
    fs.mkdirSync(dir,{recursive:true,mode:0o700}); setIndexConfig(f,path.join(dir,'search-index.sqlite'));
    parsed(cli(f,'rebuild')); fs.chmodSync(dir,0o755); const before=snapshot(f.home);
    const run=observedCli(f,action); assert.equal(run.status,3,run.stderr||run.stdout);
    assert.match(run.stdout+run.stderr,/private-directory-required/);
    assert.equal(run.events.includes('owner-acquire'),false); assert.deepEqual(snapshot(f.home),before);
  }
});

test('Order 3 E5: existing default data is probed under owner before tightening and reindex publishes searchable data', t => {
  for (const corrupt of [false,true]) {
    const f=fixture(t);const dir=path.join(f.home,'.cache','agent-archive-viewer');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});setIndexConfig(f,path.join(dir,'search-index.sqlite'));
    parsed(cli(f,'rebuild'));if(corrupt)corruptMain(f.dbPath);fs.chmodSync(dir,0o755);
    const run=observedCli(f,'reindex');const out=parsed(run);assert.equal(out.action,'reindex');
    assertOwnerBracketsFileOpen(run);const tighten=run.events.indexOf('directory-tighten');
    assert.ok(run.events.indexOf('sqlite-file-open')<tighten && tighten<run.events.indexOf('marker-remove'),run.events.join(' -> '));
    const marker=JSON.parse(fs.readFileSync(f.dbPath+'.aav-cache-meta','utf8'));assert.equal(marker.completed,true);
    assert.equal(marker.ino,String(fs.statSync(f.dbPath,{bigint:true}).ino));
    const result=parsed(library(f,'const idx=core.createLocalSearchIndex({dbPath:raw,config});const s=idx.stats();idx.close();console.log(JSON.stringify(s));'));
    assert.ok(result.indexedDocs>0);for(const key of ['mode','trust','statisticsAvailable','component','fix'])assert.equal(key in result,false);
  }
});

test('Order 3 M2: partial and legacy families are retained for every maintenance alias', t => {
  for(const kind of ['legacy','main-only','marker-only','wal-only']) for(const action of ['drop','rebuild','reindex','vacuum']) {
    const f=fixture(t);parsed(cli(f,'rebuild'));
    const marker=f.dbPath+'.aav-cache-meta';
    if(kind==='legacy'){const meta=JSON.parse(fs.readFileSync(marker,'utf8'));meta.magic='agent-archive-viewer-derived-index-v3';fs.writeFileSync(marker,JSON.stringify(meta),{mode:0o600});}
    if(kind==='main-only')fs.unlinkSync(marker);
    if(kind==='marker-only')fs.unlinkSync(f.dbPath);
    if(kind==='wal-only'){fs.unlinkSync(marker);fs.unlinkSync(f.dbPath);fs.writeFileSync(f.dbPath+'-wal','orphan',{mode:0o600});}
    const before=snapshot(f.home);const run=observedCli(f,action);
    assert.equal(run.status,3,kind+':'+action+':'+run.stdout+run.stderr);
    assert.equal(run.events.includes('owner-acquire'),false);assert.deepEqual(snapshot(f.home),before);
  }
});

test('Order 3 status: text exposes unavailable statistics and metadata errors exit 1', t => {
  const f=fixture(t);parsed(cli(f,'rebuild'));
  const run=spawnSync(process.execPath,[BIN,'index','status','--config',f.cfgPath],{encoding:'utf8',timeout:30000,env:{...process.env,HOME:f.home}});
  assert.equal(run.status,0);assert.match(run.stdout,/statistics unavailable/);
  const error=spawnSync(process.execPath,['--require',OBSERVER,BIN,'index','status','--config',f.cfgPath],{encoding:'utf8',timeout:30000,env:{...process.env,HOME:f.home,S3_METADATA_ERROR_PATH:f.dbPath}});
  assert.equal(error.status,1,error.stdout+error.stderr);assert.match(error.stdout,/exists=unknown/);assert.match(error.stdout,/metadata-error/);
});

test('Order 3 M1: vacuum preserves an existing empty directory, rejects active use and releases after failed open', t => {
  const f=fixture(t);fs.mkdirSync(path.dirname(f.dbPath),{recursive:true,mode:0o700});const before=snapshot(f.home);
  const missing=cli(f,'vacuum');assert.equal(missing.status,3,missing.stdout+missing.stderr);assert.deepEqual(snapshot(f.home),before);
  parsed(cli(f,'rebuild'));const publication=publicationSnapshot(f.dbPath);
  const out=parsed(library(f,
    'const idx=core.createLocalSearchIndex({dbPath:raw,config});const available=idx.isAvailable();' +
    'try{const r=spawnSync(process.execPath,[process.argv[2],"index","vacuum","--config",process.argv[1],"--json"],{encoding:"utf8",timeout:30000});' +
    'console.log(JSON.stringify({available,status:r.status,output:r.stdout+r.stderr,lock:fs.existsSync(raw+".aav-leases/maintenance.lock")}));}finally{idx.close();}'));
  assert.equal(out.available,true);assert.equal(out.status,3,out.output);assert.match(out.output,/busy|in use/i);assert.equal(out.lock,false);
  const failed=observedCli(f,'vacuum',{S3_FAIL_FILE_OPEN:'1'});assert.equal(failed.status,1,failed.stdout+failed.stderr);
  assert.equal(fs.existsSync(f.dbPath+'.aav-leases/maintenance.lock'),false);assert.deepEqual(publicationSnapshot(f.dbPath),publication);
});

test('Order 3 M2: raw dot segments, untrusted aliases and foreign ownership refuse before mutation', t => {
  for(const kind of ['dotdot','dot','target-link','foreign-dir','foreign-file']) for(const action of ['drop','rebuild','vacuum']) {
    const f=fixture(t);parsed(cli(f,'rebuild'));
    if(kind==='dotdot')setIndexConfig(f,path.dirname(f.dbPath)+'/../nested/index.sqlite');
    if(kind==='dot')setIndexConfig(f,path.dirname(f.dbPath)+'/./index.sqlite');
    if(kind==='target-link'){const real=f.dbPath+'.real';fs.renameSync(f.dbPath,real);fs.symlinkSync(real,f.dbPath);}
    if(kind==='foreign-dir')fs.chownSync(path.dirname(f.dbPath),65534,65534);
    if(kind==='foreign-file')fs.chownSync(f.dbPath,65534,65534);
    const before=snapshot(f.home);const run=observedCli(f,action);assert.equal(run.status,3,kind+':'+action+':'+run.stdout+run.stderr);
    assert.equal(run.events.includes('owner-acquire'),false);assert.deepEqual(snapshot(f.home),before);
  }
});

test('Order 3 E4/M1: drop and vacuum refuse a wide default directory without tightening it', t => {
  for (const action of ['drop', 'vacuum']) {
    const f = fixture(t);
    const dir = path.join(f.home, '.cache', 'agent-archive-viewer');
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.chmodSync(dir, 0o755);
    setIndexConfig(f, path.join(dir, 'search-index.sqlite'));
    const before = snapshot(f.home);
    const run = cli(f, action);
    assert.equal(run.status, 3, action + ': ' + (run.stderr || run.stdout));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
    assert.deepEqual(snapshot(f.home), before);
  }
});

test('Order 3 E5: rebuild refuses a custom 0755 directory without tightening or mutation', t => {
  const f = fixture(t);
  const dir = path.join(f.home, 'custom-cache');
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  setIndexConfig(f, path.join(dir, 'index.sqlite'));
  const before = snapshot(f.home);
  const run = cli(f, 'rebuild');
  assert.equal(run.status, 3, run.stderr || run.stdout);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  assert.deepEqual(snapshot(f.home), before);
});

test('Order 3 M2: protected configured path refuses destructive CLI work before any mutation', t => {
  const f = fixture(t);
  const protectedDir = path.join(f.home, 'protected');
  fs.mkdirSync(protectedDir, { mode: 0o700 });
  f.dbPath = path.join(protectedDir, 'index.sqlite');
  const config = JSON.parse(fs.readFileSync(f.cfgPath, 'utf8'));
  config.indexDbPath = f.dbPath;
  config.protectedPaths = [f.dbPath];
  fs.writeFileSync(f.cfgPath, JSON.stringify(config), { mode: 0o600 });
  // Keep a dedicated asserted protected set in the fixture config and test every destructive entry.
  const before = snapshot(f.home);
  for (const action of ['drop', 'rebuild', 'vacuum']) {
    const run = cli(f, action);
    assert.equal(run.status, 3, action + ': ' + (run.stderr || run.stdout));
    assert.match(run.stderr + run.stdout, /Refusing/i);
    assert.deepEqual(snapshot(f.home), before, action + ' mutated the protected fixture');
  }
});

test('Order 3 M7: protectedPaths survives file config across CLI search and doctor', t => {
  const f = fixture(t);
  const protectedDir = path.join(f.home, 'protected');
  fs.mkdirSync(protectedDir, { mode: 0o700 });
  const dbPath = path.join(protectedDir, 'index.sqlite');
  setIndexConfig(f, dbPath);
  parsed(cli(f, 'rebuild'));
  setIndexConfig(f, dbPath, [dbPath]);
  const before = snapshot(f.home);
  const search = spawnSync(process.execPath, [BIN, 'search', 'Order3Canary', '--config', f.cfgPath, '--json'], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: f.home },
  });
  assert.equal(search.status, 0, search.stderr || search.stdout);
  assert.match(search.stdout, /Order3Canary/);
  assert.equal(fs.existsSync(dbPath), true);
  const status = spawnSync(process.execPath, [BIN, 'index', 'status', '--config', f.cfgPath, '--index-db', dbPath, '--json'], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: f.home },
  });
  assert.equal(status.status, 0, status.stderr || status.stdout);
  const statusJson = JSON.parse(status.stdout);
  assert.match(statusJson.degradedReason, /^Refusing protected-source/);
  assert.equal(statusJson.mode, 'disabled');
  assert.equal(statusJson.trust, 'unverified');
  assert.equal(statusJson.statisticsAvailable, false);
  assert.equal(fs.existsSync(dbPath), true);
  const doctor = spawnSync(process.execPath, [BIN, 'doctor', '--config', f.cfgPath], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: f.home },
  });
  assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
  const local = JSON.parse(doctor.stdout).localIndex;
  assert.match(local.degradedReason, /^Refusing protected-source/);
  assert.equal(local.mode, 'disabled');
  assert.equal(local.trust, 'unverified');
  assert.equal(local.statisticsAvailable, false);
  assert.equal(typeof local.component, 'string');
  assert.ok(local.fix === null || typeof local.fix === 'string');
  assert.deepEqual(snapshot(f.home), before);
});

test('Order 3 M7: t3 and dsh file-config identities protect CLI search, doctor, status, and serve', async t => {
  for (const source of ['t3', 'dsh']) {
    const f = fixture(t);
    const protectedDir = path.join(f.home, 'protected');
    fs.mkdirSync(protectedDir, { mode: 0o700 });
    const dbPath = path.join(protectedDir, 'index.sqlite');
    setIndexConfig(f, dbPath);
    parsed(cli(f, 'rebuild'));
    const config = JSON.parse(fs.readFileSync(f.cfgPath, 'utf8'));
    config.sources[source] = source === 't3' ? { dbPath } : { root: protectedDir };
    fs.writeFileSync(f.cfgPath, JSON.stringify(config), { mode: 0o600 });
    const before = snapshot(f.home);
    const search = spawnSync(process.execPath, [BIN, 'search', 'Order3Canary', '--config', f.cfgPath, '--json'], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: f.home },
    });
    assert.equal(search.status, 0, source + ': ' + (search.stderr || search.stdout));
    assert.match(search.stdout, /Order3Canary/);
    const status = spawnSync(process.execPath, [BIN, 'index', 'status', '--config', f.cfgPath, '--index-db', dbPath, '--json'], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: f.home },
    });
    assert.equal(status.status, 0, status.stderr || status.stdout);
    assert.equal(JSON.parse(status.stdout).trust, 'unverified');
    assert.match(JSON.parse(status.stdout).degradedReason, /^Refusing protected-source/);
    const doctor = spawnSync(process.execPath, [BIN, 'doctor', '--config', f.cfgPath], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: f.home },
    });
    assert.equal(doctor.status, 0, doctor.stderr || doctor.stdout);
    assert.equal(JSON.parse(doctor.stdout).localIndex.mode, 'disabled');
    assert.match(JSON.parse(doctor.stdout).localIndex.degradedReason, /^Refusing protected-source/);
    const app = createArchiveViewerServer({ configPath: f.cfgPath, host: '127.0.0.1', port: 0 });
    await new Promise((resolve, reject) => app.server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
    const address = app.server.address();
    const response = await fetch('http://127.0.0.1:' + address.port + '/api/search?q=Order3Canary');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Order3Canary/);
    await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
    assert.equal(fs.existsSync(dbPath), true);
    assert.deepEqual(snapshot(f.home), before);
  }
});

test('Order 3 M7: invalid configured protectedPaths fails closed and serve scans without opening the index', async t => {
  const f = fixture(t);
  const protectedDir = path.join(f.home, 'protected');
  fs.mkdirSync(protectedDir, { mode: 0o700 });
  const dbPath = path.join(protectedDir, 'index.sqlite');
  setIndexConfig(f, dbPath);
  parsed(cli(f, 'rebuild'));
  setIndexConfig(f, dbPath, [{}]);
  for (const args of [['index','status','--json'],['doctor']]) {
    const run = spawnSync(process.execPath, [BIN, ...args, '--config', f.cfgPath], {encoding:'utf8',timeout:30000,env:{...process.env,HOME:f.home}});
    const out = parsed(run);
    assert.match((out.localIndex || out).degradedReason, /^Refusing unknown-protection/);
  }
  const before = snapshot(f.home);
  const app = createArchiveViewerServer({ configPath: f.cfgPath, host: '127.0.0.1', port: 0 });
  t.after(() => { try { app.server.close(); } catch {} });
  await new Promise((resolve, reject) => app.server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
  const address = app.server.address();
  const response = await fetch('http://127.0.0.1:' + address.port + '/api/search?q=Order3Canary');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Order3Canary/);
  assert.equal(fs.existsSync(dbPath), true);
  await new Promise((resolve, reject) => app.server.close(error => error ? reject(error) : resolve()));
  assert.deepEqual(snapshot(f.home), before);
});

test('Order 3 M7: doctor JSON reports Rev6 status fields for a verified index and explicit off', t => {
  const f = fixture(t);
  parsed(cli(f, 'rebuild'));
  const active = spawnSync(process.execPath, [BIN, 'doctor', '--config', f.cfgPath], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: f.home },
  });
  assert.equal(active.status, 0, active.stderr || active.stdout);
  const activeIndex = JSON.parse(active.stdout).localIndex;
  assert.equal(activeIndex.mode, 'enabled');
  assert.equal(activeIndex.trust, 'verified');
  assert.equal(activeIndex.statisticsAvailable, true);
  for (const key of ['component', 'fix']) assert.ok(activeIndex[key] === null || typeof activeIndex[key] === 'string');

  const off = fixture(t);
  const config = JSON.parse(fs.readFileSync(off.cfgPath, 'utf8'));
  config.localIndex = false;
  fs.writeFileSync(off.cfgPath, JSON.stringify(config), { mode: 0o600 });
  const disabled = spawnSync(process.execPath, [BIN, 'doctor', '--config', off.cfgPath], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: off.home },
  });
  assert.equal(disabled.status, 0, disabled.stderr || disabled.stdout);
  const disabledIndex = JSON.parse(disabled.stdout).localIndex;
  assert.equal(disabledIndex.mode, 'disabled');
  assert.equal(disabledIndex.trust, 'unverified');
  assert.equal(disabledIndex.statisticsAvailable, false);
  assert.equal(disabledIndex.degradedReason, 'disabled-by-config');
  for (const key of ['component', 'fix']) assert.ok(disabledIndex[key] === null || typeof disabledIndex[key] === 'string');
  assert.equal(fs.existsSync(off.dbPath), false);
});

test('Order 3 M2/E4: admitted owned corrupt-v4 data can be dropped without a pre-owner schema probe', t => {
  const f = fixture(t);
  parsed(cli(f, 'rebuild'));
  corruptMain(f.dbPath);
  const run = observedCli(f, 'drop');
  const out = parsed(run);
  assert.equal(out.action, 'drop');
  assertOwnerBracketsFileOpen(run);
  assert.ok(run.events.indexOf('marker-remove') >= 0 && run.events.indexOf('marker-remove') < run.events.indexOf('main-remove'));
  assert.equal(fs.existsSync(f.dbPath), false);
});

test('Order 3 M2/E5: corrupt-v4 rebuild probes only under owner tenure and publishes a fresh index', t => {
  const f = fixture(t);
  parsed(cli(f, 'rebuild'));
  corruptMain(f.dbPath);
  const beforeInode = fs.statSync(f.dbPath, { bigint: true }).ino;
  // Hold a read-only VFS inode reference across rebuild (keeping st.nlink === 1n
  // to preserve single-link privateFile invariants) so ext4 cannot immediately
  // recycle the unlinked inode number for the newly published replacement file.
  const pinFd = fs.openSync(f.dbPath, 'r');
  try {
    const run = observedCli(f, 'rebuild');
    const out = parsed(run);
    assert.equal(out.ok, true);
    assertOwnerBracketsFileOpen(run);
    assert.ok(run.events.indexOf('marker-remove') >= 0 && run.events.indexOf('marker-remove') < run.events.indexOf('main-remove'));
    assert.notEqual(fs.statSync(f.dbPath, { bigint: true }).ino, beforeInode);
  } finally {
    fs.closeSync(pinFd);
  }
});

test('Order 3 M2: foreign-schema target is retained on drop, rebuild, and vacuum refusal', t => {
  for (const action of ['drop', 'rebuild', 'vacuum']) {
    const f = fixture(t);
    parsed(cli(f, 'rebuild'));
    addForeignSchema(f.dbPath);
    const before = publicationSnapshot(f.dbPath);
    const run = observedCli(f, action);
    assert.equal(run.status, 3, action + ': ' + (run.stderr || run.stdout));
    assert.match(run.stderr + run.stdout, /foreign SQLite database/i);
    assertOwnerBracketsFileOpen(run);
    assert.deepEqual(publicationSnapshot(f.dbPath), before);
  }
});

test('Order 3 M1: vacuum failure on corrupt-v4 data closes and releases without healing or resetting', t => {
  const f = fixture(t);
  parsed(cli(f, 'rebuild'));
  corruptMain(f.dbPath);
  const before = publicationSnapshot(f.dbPath);
  const run = observedCli(f, 'vacuum');
  assert.equal(run.status, 1, run.stderr || run.stdout);
  assertOwnerBracketsFileOpen(run);
  assert.deepEqual(publicationSnapshot(f.dbPath), before);
});

test('Order 3 E4/E5: failed SQLite file-open releases maintenance so a fresh rebuild can retry', t => {
  const f = fixture(t);
  const failed = observedCli(f, 'rebuild', { S3_FAIL_FILE_OPEN: '1' });
  assert.equal(failed.status, 1, failed.stderr || failed.stdout);
  const lock = failed.events.indexOf('owner-acquire');
  const open = failed.events.indexOf('sqlite-file-open');
  const release = failed.events.lastIndexOf('owner-release');
  assert.ok(lock >= 0 && open > lock && release > open, failed.events.join(' -> '));
  assert.equal(fs.existsSync(f.dbPath + '.aav-leases/maintenance.lock'), false);
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.equal(fs.existsSync(f.dbPath + '.aav-cache-meta'), false);
  const retry = parsed(cli(f, 'rebuild'));
  assert.equal(retry.ok, true);
  assert.equal(fs.existsSync(f.dbPath), true);
});
