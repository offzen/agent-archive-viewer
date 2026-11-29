#!/usr/bin/env node
/**
 * dsh-recall — Standalone, zero-dependency helper to restore a cold-archived pure-v4 DSH
 * session from <DSH_ROOT>/cold-vault back into active <DSH_ROOT>/state/.dsh, preserving
 * original mtime and pinning it so rolling hot-window lifecycle won't re-archive it.
 *
 * Hardening invariants:
 * - Exclusive lockfile serializes concurrent recall updates (`pinned-sessions.json` & `workspace.json`).
 * - Fail-closed JSON read on `pinned-sessions.json` & `workspace.json` (never wipes existing pins on parse error).
 * - `systemctl stop` is paired with `try / finally { systemctl start }` so DSH never stays stopped on error.
 * - `hdr.cwd` validation blocks system directories, symlink ancestor escapes, traversal, and foreign OS root pollution,
 *   and skips `workspace.json` registration whenever `hdr.cwd` is unsafe.
 *
 * Usage:
 *   dsh-recall <session-id> [--dsh-root <dir>] [--service <unit>] [--restart] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const rawArgs = process.argv.slice(2);
if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
  console.log(`Usage: dsh-recall <session-id> [--dsh-root <dir>] [--service <unit>] [--restart] [--json]

Environment:
  DSH_ROOT          Base directory containing state/.dsh and cold-vault (required unless --dsh-root is passed)
  DSH_SERVICE_NAME  Optional systemd unit to restart when --restart is specified`);
  process.exit(0);
}

let dshRootArg = '';
let serviceArg = '';
let wantRestart = false;
let wantJson = false;
let rawSid = '';

for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === '--dsh-root') dshRootArg = rawArgs[++i] || '';
  else if (a === '--service') serviceArg = rawArgs[++i] || '';
  else if (a === '--restart') wantRestart = true;
  else if (a === '--json') wantJson = true;
  else if (!a.startsWith('-') && !rawSid) rawSid = a;
}

const DSH_ROOT = path.resolve(dshRootArg || process.env.DSH_ROOT || '');
const DSH_SERVICE_NAME = serviceArg || process.env.DSH_SERVICE_NAME || '';

function fail(msg, code = 1) {
  if (wantJson) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error(`[dsh-recall] ${msg}`);
  process.exit(code);
}

if (!dshRootArg && !process.env.DSH_ROOT) {
  fail('DSH_ROOT is required (pass --dsh-root <dir> or set DSH_ROOT env var).', 2);
}
if (!rawSid || !/^(session-)?[0-9a-fA-F-]{8,64}$/.test(rawSid)) {
  fail('Usage: dsh-recall <session-id> [--dsh-root <dir>] [--service <unit>] [--restart] [--json]', 2);
}
if (DSH_SERVICE_NAME && !/^[A-Za-z0-9_.@-]+(\.service)?$/.test(DSH_SERVICE_NAME)) {
  fail(`Invalid systemd service name: ${DSH_SERVICE_NAME}`, 2);
}

const STATE_DSH = path.join(DSH_ROOT, 'state/.dsh');
const HOT_SESSIONS = path.join(STATE_DSH, 'sessions');
const HOT_PC = path.join(STATE_DSH, 'storages/session_projcache/sessions');
const WS_JSON = path.join(STATE_DSH, 'storages/workspace.json');
const PIN_FILE = path.join(STATE_DSH, 'pinned-sessions.json');
const LOCK_FILE = path.join(STATE_DSH, '.dsh-recall.lock');
const COLD_SESSIONS = path.join(DSH_ROOT, 'cold-vault/sessions');
const COLD_PC = path.join(DSH_ROOT, 'cold-vault/projcache');

const normTarget = rawSid.replace(/^session-/, '').toLowerCase();

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function withRecallLock(fn, timeoutMs = 15000) {
  fs.mkdirSync(STATE_DSH, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let acquiredToken = '';

  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx', 0o600);
      acquiredToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, token: acquiredToken, ts: Date.now() }));
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(LOCK_FILE);
        const raw = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        const ageMs = Date.now() - st.mtimeMs;
        const holderPid = Number(raw?.pid);
        if (!isPidAlive(holderPid) && ageMs > 150) {
          fs.unlinkSync(LOCK_FILE);
          continue;
        }
      } catch {
        try {
          if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > 5000) fs.unlinkSync(LOCK_FILE);
        } catch {}
      }
      sleepSync(35);
    }
  }

  if (!acquiredToken) {
    throw new Error(`Timed out acquiring recall lock (${LOCK_FILE})`);
  }

  try {
    return fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      if (cur?.token === acquiredToken) fs.unlinkSync(LOCK_FILE);
    } catch {}
  }
}

const BLOCKED_POSIX_PREFIXES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/run',
  '/var/log',
  '/var/run',
  '/var/lib',
  '/var/db',
  '/var/spool',
  '/var/backups',
  '/private/etc',
  '/private/var/log',
  '/private/var/run',
  '/private/var/db',
  '/System',
];

function isBlockedSystemPath(p) {
  const slashNorm = String(p || '').replace(/\\/g, '/');
  if (slashNorm === '/' || /^[A-Za-z]:\/?$/.test(slashNorm)) return true;
  if (/(?:^|\/)\.(?:ssh|gnupg|aws|kube|docker|config\/systemd)(?:\/|$)/i.test(slashNorm)) return true;
  for (const bp of BLOCKED_POSIX_PREFIXES) {
    if (slashNorm === bp || slashNorm.startsWith(bp + '/')) return true;
  }
  if (/^[A-Za-z]:\/(?:Windows|Program Files|Program Files \(x86\)|ProgramData)(?:\/|$)/i.test(slashNorm)) {
    return true;
  }
  return false;
}

function deepestExistingRealAncestor(targetPath) {
  let cur = targetPath;
  while (cur) {
    if (fs.existsSync(cur)) {
      try {
        const realAnc = (fs.realpathSync.native || fs.realpathSync)(cur);
        const relRest = path.relative(cur, targetPath);
        return relRest ? path.join(realAnc, relRest) : realAnc;
      } catch {
        return cur;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return targetPath;
}

function ensureRecalledCwdSafe(rawCwd) {
  if (!rawCwd || typeof rawCwd !== 'string') return false;
  if (rawCwd.includes('\0')) return false;
  const slashRaw = rawCwd.replace(/\\/g, '/');
  if (!path.isAbsolute(rawCwd) && !slashRaw.startsWith('/')) return false;
  const segments = rawCwd.split(/[\\/]+/);
  if (segments.includes('..')) return false;
  if (isBlockedSystemPath(rawCwd)) return false;

  // Avoid creating foreign POSIX paths on Windows or macOS `/Users/...` on Linux root `/`
  if (process.platform === 'win32' && slashRaw.startsWith('/')) return false;
  if (process.platform === 'linux' && slashRaw.startsWith('/Users/') && !fs.existsSync('/Users')) {
    return false;
  }

  const resolved = path.resolve(rawCwd);
  if (isBlockedSystemPath(resolved)) return false;
  const realProjected = deepestExistingRealAncestor(resolved);
  if (isBlockedSystemPath(realProjected)) return false;

  try {
    if (fs.existsSync(resolved)) {
      return fs.statSync(resolved).isDirectory();
    }
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

function deterministicUuidV5(name) {
  const ns = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
  const hash = crypto.createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function findSessionInRoot(rootDir) {
  if (!fs.existsSync(rootDir)) return null;
  const prefixMatches = [];
  for (const ws of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue;
    const wsPath = path.join(rootDir, ws.name);
    for (const sd of fs.readdirSync(wsPath, { withFileTypes: true })) {
      if (!sd.isDirectory()) continue;
      const norm = sd.name.replace(/^session-/, '').toLowerCase();
      if (norm === normTarget || norm.startsWith(normTarget)) {
        const fp = path.join(wsPath, sd.name, 'session.v4.jsonl.zstd');
        if (!fs.existsSync(fp)) continue;
        const entry = { ws: ws.name, sidDir: sd.name, normSid: norm, filePath: fp };
        if (norm === normTarget) return entry;
        prefixMatches.push(entry);
      }
    }
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Ambiguous session prefix "${rawSid}" matched ${prefixMatches.length} sessions; specify a longer ID.`);
  }
  return prefixMatches[0] || null;
}

function readHeader(zstdPath) {
  const raw = execFileSync('zstd', ['-dc', '--', zstdPath], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const idx = raw.indexOf('\n');
  const firstLine = idx >= 0 ? raw.slice(0, idx) : raw;
  return JSON.parse(firstLine.trim());
}

function addPin(sessionId, normSid) {
  fs.mkdirSync(path.dirname(PIN_FILE), { recursive: true, mode: 0o700 });
  let pins = [];
  if (fs.existsSync(PIN_FILE)) {
    const raw = fs.readFileSync(PIN_FILE, 'utf8').trim();
    if (raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Refusing to overwrite corrupt pinned-sessions.json (${err.message})`);
      }
      if (!Array.isArray(parsed)) {
        throw new Error('Refusing to overwrite non-array pinned-sessions.json');
      }
      pins = parsed;
    }
  }
  const set = new Set(pins);
  if (sessionId) set.add(sessionId);
  if (normSid) set.add(normSid);
  const tmp = `${PIN_FILE}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify([...set].sort(), null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, PIN_FILE);
}

function isSubagentHeader(header) {
  return Boolean(
    header?.parentSession ||
    header?.parentSessionId ||
    header?.identity?.parentSessionId ||
    header?.identity?.parentSession ||
    header?.origin === 'subagent' ||
    header?.identity?.origin === 'subagent',
  );
}

function ensureInWorkspaceJson(header) {
  if (!fs.existsSync(WS_JSON)) return;
  if (isSubagentHeader(header)) return;
  const ws = JSON.parse(fs.readFileSync(WS_JSON, 'utf8'));
  if (!ws || typeof ws !== 'object' || Array.isArray(ws)) {
    throw new Error('Invalid workspace.json root structure');
  }
  ws.global = ws.global || { workspaceIds: [], pinnedSessionIds: [], archivedSessionIds: [] };
  ws.tables = ws.tables || { workspaces: {} };
  const tables = ws.tables.workspaces;
  let targetWid = null;
  for (const [wid, rec] of Object.entries(tables)) {
    if (rec.path === header.cwd) {
      targetWid = wid;
      break;
    }
  }
  if (!targetWid) {
    targetWid = deterministicUuidV5(`dsh-ws:${header.cwd}`);
    tables[targetWid] = {
      path: header.cwd,
      title: path.basename(header.cwd || '') || 'root',
      sessionIds: [header.id],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (!ws.global.workspaceIds.includes(targetWid)) {
      ws.global.workspaceIds.push(targetWid);
    }
  } else {
    const list = tables[targetWid].sessionIds || [];
    if (!list.includes(header.id)) list.unshift(header.id);
    tables[targetWid].sessionIds = list;
    tables[targetWid].updatedAt = new Date().toISOString();
  }
  const pinned = new Set(ws.global.pinnedSessionIds || []);
  pinned.add(header.id);
  ws.global.pinnedSessionIds = [...pinned];
  ws.global.archivedSessionIds = (ws.global.archivedSessionIds || []).filter(x => x !== header.id);
  const tmp = `${WS_JSON}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(ws, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, WS_JSON);
}

function updateWorkspaceWithServiceGuard(hdr, cwdSafe) {
  if (!cwdSafe) return false;
  if (wantRestart && DSH_SERVICE_NAME) {
    let serviceStopped = false;
    const emergencyStart = sig => {
      if (serviceStopped) {
        serviceStopped = false;
        try { execFileSync('systemctl', ['start', DSH_SERVICE_NAME]); } catch {}
      }
      process.exit(sig === 'SIGINT' ? 130 : 143);
    };
    process.on('SIGTERM', emergencyStart);
    process.on('SIGINT', emergencyStart);
    let bodyErr = null;
    let startErr = null;
    try {
      execFileSync('systemctl', ['stop', DSH_SERVICE_NAME]);
      serviceStopped = true;
      ensureInWorkspaceJson(hdr);
    } catch (bErr) {
      bodyErr = bErr;
    } finally {
      process.off('SIGTERM', emergencyStart);
      process.off('SIGINT', emergencyStart);
      if (serviceStopped) {
        serviceStopped = false;
        try {
          execFileSync('systemctl', ['start', DSH_SERVICE_NAME]);
        } catch (sErr) {
          startErr = sErr;
        }
      }
    }
    if (bodyErr && startErr) {
      throw new Error(`${bodyErr.message}; additionally failed to restart ${DSH_SERVICE_NAME}: ${startErr.message}`);
    }
    if (bodyErr) throw bodyErr;
    if (startErr) throw startErr;
    return true;
  }
  ensureInWorkspaceJson(hdr);
  return false;
}

try {
  const result = withRecallLock(() => {
    const alreadyHot = findSessionInRoot(HOT_SESSIONS);
    if (alreadyHot) {
      const hdr = readHeader(alreadyHot.filePath);
      const cwdSafe = ensureRecalledCwdSafe(hdr.cwd);
      addPin(hdr.id, alreadyHot.normSid);
      const restarted = updateWorkspaceWithServiceGuard(hdr, cwdSafe);
      return {
        ok: true,
        status: 'already_hot',
        sessionId: hdr.id,
        normSid: alreadyHot.normSid,
        cwd: hdr.cwd,
        cwdValid: cwdSafe,
        restarted,
      };
    }

    const foundCold = findSessionInRoot(COLD_SESSIONS);
    if (!foundCold) {
      throw new Error(`Session matching "${rawSid}" not found in hot tier or cold-vault.`);
    }

    const hdr = readHeader(foundCold.filePath);
    const cwdSafe = ensureRecalledCwdSafe(hdr.cwd);

    const dstDir = path.join(HOT_SESSIONS, foundCold.ws, foundCold.sidDir);
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    const dstFp = path.join(dstDir, 'session.v4.jsonl.zstd');
    const tmpFp = `${dstFp}.tmp-${process.pid}-${Date.now()}`;
    const coldSt = fs.statSync(foundCold.filePath);
    fs.copyFileSync(foundCold.filePath, tmpFp);
    fs.chmodSync(tmpFp, 0o600);
    fs.utimesSync(tmpFp, coldSt.atime, coldSt.mtime);
    fs.renameSync(tmpFp, dstFp);

    fs.mkdirSync(HOT_PC, { recursive: true, mode: 0o700 });
    for (const cand of [`${foundCold.sidDir}.json`, `session-${foundCold.normSid}.json`, `${foundCold.normSid}.json`]) {
      const srcPc = path.join(COLD_PC, cand);
      const dstPc = path.join(HOT_PC, cand);
      if (fs.existsSync(srcPc) && !fs.existsSync(dstPc)) {
        const pcSt = fs.statSync(srcPc);
        fs.copyFileSync(srcPc, dstPc);
        fs.chmodSync(dstPc, 0o600);
        fs.utimesSync(dstPc, pcSt.atime, pcSt.mtime);
      }
    }

    addPin(hdr.id, foundCold.normSid);
    const restarted = updateWorkspaceWithServiceGuard(hdr, cwdSafe);

    return {
      ok: true,
      status: 'recalled',
      sessionId: hdr.id,
      normSid: foundCold.normSid,
      cwd: hdr.cwd,
      cwdValid: cwdSafe,
      restarted,
    };
  });

  if (wantJson) console.log(JSON.stringify(result));
  else if (result.status === 'already_hot') {
    console.log(`[dsh-recall] Session ${result.sessionId} (${result.cwd}) is already in hot tier and pinned.`);
  } else {
    console.log(`[dsh-recall] Restored ${result.sessionId} (cwd=${result.cwd}) into hot tier and pinned.`);
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err), 1);
}
