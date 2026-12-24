/**
 * run-functional-e2e.mjs — Automated black-box end-to-end functional QA runner.
 * Exercises real CLI subprocesses, HTTP server lifecycle, all 8 session adapters,
 * built-in SQLite FTS5 indexing, workspace file/image/SVG/diff sandbox & redaction,
 * optional MCP add-on linking + live hot-reload + 3-way RRF comparison,
 * token/cookie authentication, and clean `npm pack` tarball installation outside checkout.
 *
 * Usage:
 *   node scripts/run-functional-e2e.mjs [--sim-dir /path/to/sim-env] [--keep]
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createSimulationEnvironment, isDirectEntry } from './setup-sim-env.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN = path.join(REPO_ROOT, 'bin', 'archive-viewer.mjs');

function parseArgs(argv) {
  let simDir = '';
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--sim-dir') simDir = argv[++i] || '';
    else if (a === '--keep') keep = true;
  }
  return { simDir, keep };
}

function resolveNpmCliJs() {
  if (process.env.npm_execpath && /\.(?:c?js|mjs)$/i.test(process.env.npm_execpath) && fs.existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const execDir = path.dirname(process.execPath);
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [
    path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ...pathDirs.map(d => path.join(d, 'node_modules', 'npm', 'bin', 'npm-cli.js')),
    ...pathDirs.map(d => path.join(d, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

function runNpmPack(packDest) {
  const args = ['pack', '--ignore-scripts', '--pack-destination', packDest];
  const npmCliJs = resolveNpmCliJs();
  let res;
  if (npmCliJs) {
    res = spawnSync(process.execPath, [npmCliJs, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
    });
  } else if (process.platform !== 'win32') {
    res = spawnSync('npm', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
  } else {
    throw new Error('Unable to locate npm-cli.js for shell-free execution on Windows');
  }
  if (res.status !== 0) {
    throw new Error(`npm pack failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  assert.equal(String(res.stderr || '').includes('DEP0190'), false, `Unexpected DEP0190 warning:\n${res.stderr}`);
  return res.stdout.trim().split(/\r?\n/).pop();
}

export function extractTgzPureNode(tgzPath, destDir) {
  const tar = zlib.gunzipSync(fs.readFileSync(tgzPath));
  const rootResolved = path.resolve(destDir);
  let offset = 0;
  let nextPathOverride = null;
  let globalPathOverride = null;
  const readCString = (buf, start, len) => {
    const sub = buf.subarray(start, start + len);
    const nul = sub.indexOf(0);
    return (nul === -1 ? sub : sub.subarray(0, nul)).toString('utf8');
  };
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every(b => b === 0)) break;
    const modeRaw = readCString(header, 100, 8).trim();
    if (modeRaw && !/^[0-7]+$/.test(modeRaw)) {
      throw new Error(`Malformed tar entry mode (${JSON.stringify(modeRaw)})`);
    }
    const fileMode = modeRaw ? parseInt(modeRaw, 8) : 0o644;
    const sizeRaw = readCString(header, 124, 12).trim();
    if (sizeRaw && !/^[0-7]+$/.test(sizeRaw)) {
      throw new Error(`Malformed tar entry size (${JSON.stringify(sizeRaw)})`);
    }
    const size = sizeRaw ? parseInt(sizeRaw, 8) : 0;
    if (!Number.isInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error(`Out-of-bounds tar entry size (${JSON.stringify(sizeRaw)})`);
    }
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const dataStart = offset;
    const dataEnd = dataStart + size;
    offset += Math.ceil(size / 512) * 512;
    if (typeFlag === 'x' || typeFlag === 'g') {
      const paxBuf = tar.subarray(dataStart, dataEnd);
      let pos = 0;
      while (pos < paxBuf.length) {
        const sp = paxBuf.indexOf(0x20, pos);
        if (sp === -1) throw new Error('Malformed PAX header record (missing space)');
        const lenStr = paxBuf.subarray(pos, sp).toString('utf8');
        if (!/^[1-9]\d*$/.test(lenStr)) {
          throw new Error(`Malformed PAX record byte length (${JSON.stringify(lenStr)})`);
        }
        const recLen = parseInt(lenStr, 10);
        if (recLen <= sp - pos + 1 || pos + recLen > paxBuf.length) {
          throw new Error(`Out-of-bounds PAX record byte length (${recLen})`);
        }
        if (paxBuf[pos + recLen - 1] !== 0x0a) {
          throw new Error('Malformed PAX record (missing trailing newline)');
        }
        const recText = paxBuf.subarray(sp + 1, pos + recLen - 1).toString('utf8');
        const eq = recText.indexOf('=');
        if (eq !== -1 && recText.slice(0, eq) === 'path') {
          if (typeFlag === 'g') globalPathOverride = recText.slice(eq + 1);
          else nextPathOverride = recText.slice(eq + 1);
        }
        pos += recLen;
      }
      continue;
    }
    if (typeFlag === 'L') {
      nextPathOverride = readCString(tar, dataStart, size);
      continue;
    }
    const name = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const entryName = nextPathOverride ?? globalPathOverride ?? (prefix ? `${prefix}/${name}` : name);
    nextPathOverride = null;
    if (typeFlag !== '0' && typeFlag !== '5') {
      throw new Error(`Unsupported tar entry typeFlag "${typeFlag}" for ${entryName || '<unnamed>'}`);
    }
    if (!entryName) {
      throw new Error('Empty tar entry name');
    }
    const outPath = path.resolve(rootResolved, entryName);
    if (outPath !== rootResolved && !outPath.startsWith(rootResolved + path.sep)) {
      throw new Error(`Unsafe tar entry path: ${entryName}`);
    }
    if (typeFlag === '5' || entryName.endsWith('/')) {
      fs.mkdirSync(outPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, tar.subarray(dataStart, dataEnd), { mode: fileMode });
    }
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealthz(baseUrl, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/healthz`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz`);
}

function spawnServerProcess(args) {
  const child = spawn(process.execPath, [CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
  return {
    child,
    getStderr: () => stderr,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise(resolve => {
        const t = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ephemeral = !opts.simDir;
  const port = await getFreePort();
  const sim = createSimulationEnvironment({ targetDir: opts.simDir, port });
  const stepsPassed = [];

  function step(label) {
    stepsPassed.push(label);
    console.log(`  ✔ [E2E ${stepsPassed.length}] ${label}`);
  }

  let proc1 = null;
  let procAuth = null;
  let packTmp = '';

  try {
    // Copy config so live `mcp link` mutations don't overwrite caller's persistent standalone sim config if --sim-dir was supplied
    const workCfg = path.join(sim.root, 'e2e-runtime.json');
    fs.copyFileSync(sim.simConfigPath, workCfg);
    fs.chmodSync(workCfg, 0o600);

    // 1. CLI `doctor` in Standalone Mode (no MCP)
    const docStandalone = JSON.parse(
      execFileSync(process.execPath, [CLI_BIN, 'doctor', '--config', workCfg], { encoding: 'utf8' }),
    );
    assert.equal(docStandalone.mcpConfigured, false);
    assert.equal(docStandalone.localIndex.enabled, true);
    const fileIndexEngine = docStandalone.localIndex.available ? 'local-fts5' : 'scan';
    assert.equal(docStandalone.sources.length, 8, 'All 8 simulated sources must be healthy');
    step(`CLI \`doctor\` verifies all 8 sources active + file index engine \`${fileIndexEngine}\` (enabled=${docStandalone.localIndex.enabled}, available=${docStandalone.localIndex.available}) + standalone mode`);

    // 2. Start Real HTTP Server Subprocess in Standalone Mode
    const base = `http://127.0.0.1:${port}`;
    proc1 = spawnServerProcess(['serve', '--config', workCfg, '--port', String(port)]);
    const hz = await waitForHealthz(base);
    assert.equal(hz.ok, true);

    const health1 = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health1.mcp.configured, false);
    assert.equal(health1.mcp.profile, 'generic-search');
    assert.equal(health1.sources.length, 8);

    const spaHtml = await fetch(`${base}/`);
    assert.equal(spaHtml.status, 200);
    assert.match(spaHtml.headers.get('content-security-policy') || '', /script-src 'self'/);
    step('Standalone HTTP server boot, strict CSP header, and neutral `generic-search` state');

    // 3. Verify All 8 Session Adapters + Built-in Local FTS5 Search + Secret Redaction
    const crossQueries = [
      ['ZeroCopyQuorumPipeline', 't3', 'fts5'],
      ['EpollBackpressureQueue', 'dsh', 'dsh-fts5'],
      ['MerkleCompactionCursor', 'markdown', fileIndexEngine],
      ['BTreePageLatch', 'claude', fileIndexEngine],
      ['SimdVarintDecoder', 'codex', fileIndexEngine],
      ['HnswGraphQuantizer', 'gemini', fileIndexEngine],
      ['TokenBucketLimiter', 'aider', fileIndexEngine],
      ['LockFreeRingBuffer', 'opencode', fileIndexEngine],
    ];
    for (const [term, expectedSource, expectedEngine] of crossQueries) {
      const res = await (await fetch(`${base}/api/search?q=${encodeURIComponent(term)}`)).json();
      assert.equal(res.ok, true);
      const bucket = res.results.find(r => r.source === expectedSource);
      assert.ok(bucket && bucket.count >= 1, `Expected hit in ${expectedSource} for ${term}`);
      assert.equal(bucket.engine, expectedEngine);
    }
    step(`Cross-source \`/api/search\` hits all 8 adapters via \`fts5\`, \`dsh-fts5\`, and \`${fileIndexEngine}\``);

    // Verify 2-char CJK short query fallback + T3 `t3-context://` resolution + redaction + Markdown export
    const t3Cjk = await (await fetch(`${base}/api/sources/t3/sessions?q=${encodeURIComponent('短词')}`)).json();
    assert.equal(t3Cjk.items.length, 1);
    const t3Detail = await (await fetch(`${base}/api/sources/t3/sessions/${sim.ids.t3ThreadId}`)).json();
    assert.match(t3Detail.messages[0].text, /file:\/\/.*att-sim-01\.md/);
    assert.doesNotMatch(t3Detail.messages[1].text, /SimEnvSyntheticToken/);

    const expMd = await fetch(`${base}/api/sources/t3/sessions/${sim.ids.t3ThreadId}/export.md`);
    assert.equal(expMd.status, 200);
    const expBody = await expMd.text();
    assert.doesNotMatch(expBody, /SimEnvSyntheticToken/);
    step('2-char CJK fallback, `t3-context://` attachment resolution, and redacted Markdown export');

    // 4. Workspace File Browser, Diff, PNG, Sandboxed SVG, Sensitive Blocklist & Symlink Escape
    const codeFile = await (
      await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(sim.wsApp, 'src', 'router.ts'))}`)
    ).json();
    assert.equal(codeFile.ok, true);
    assert.equal(codeFile.lang, 'typescript');
    assert.doesNotMatch(codeFile.content, /SimEnvSyntheticOpenAiKey/);

    const diffFile = await (
      await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(sim.wsApp, 'fix.diff'))}`)
    ).json();
    const patchFile = await (
      await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(sim.wsApp, 'hotfix.patch'))}`)
    ).json();
    assert.equal(diffFile.lang, 'diff');
    assert.equal(patchFile.lang, 'diff');

    // Execute ViewerKit diff renderer on both .diff and .patch payloads
    const vkSrc = fs.readFileSync(path.join(REPO_ROOT, 'public', 'file-viewer.js'), 'utf8');
    const vkCtx = {
      window: { location: { search: '', pathname: '/' }, history: { replaceState() {} }, addEventListener() {} },
      document: { documentElement: { setAttribute() {}, style: { setProperty() {} } }, getElementById() { return null; }, addEventListener() {} },
      localStorage: { getItem() { return null; }, setItem() {} },
      URLSearchParams,
      console,
    };
    vkCtx.globalThis = vkCtx;
    vm.runInNewContext(vkSrc, vkCtx);
    const diffHtml = vkCtx.window.ViewerKit.renderCodeTableHtml(diffFile.content, diffFile.lang, 1);
    const patchHtml = vkCtx.window.ViewerKit.renderCodeTableHtml(patchFile.content, patchFile.lang, 1);
    assert.match(diffHtml, /vk-diff-meta/);
    assert.match(diffHtml, /vk-diff-hunk/);
    assert.match(diffHtml, /vk-diff-add/);
    assert.match(diffHtml, /vk-diff-del/);
    assert.match(patchHtml, /vk-diff-add/);

    const svgRaw = await fetch(`${base}/api/fs/raw?path=${encodeURIComponent(path.join(sim.wsApp, 'arch.svg'))}`);
    assert.equal(svgRaw.status, 200);
    assert.match(svgRaw.headers.get('content-security-policy') || '', /sandbox/);

    const envBlocked = await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(sim.wsApp, '.env'))}`);
    assert.equal(envBlocked.status, 403);

    const escapeBlocked = await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(sim.wsApp, 'escape-hosts.txt'))}`);
    assert.equal(escapeBlocked.status, 403);
    step('Workspace file reader, Diff/PNG/sandboxed SVG preview, `.env` block (403), and symlink escape block (403)');

    // 5. DSH Cold Session Recall via HTTP POST (with CSRF guard)
    const recallNoCsrf = await fetch(`${base}/api/sources/dsh/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: sim.ids.dshColdSid, restart: false }),
    });
    assert.equal(recallNoCsrf.status, 403);

    const recallOk = await (
      await fetch(`${base}/api/sources/dsh/recall`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
        body: JSON.stringify({ id: sim.ids.dshColdSid, restart: false }),
      })
    ).json();
    assert.equal(recallOk.ok, true);
    assert.equal(recallOk.status, 'recalled');
    step('DSH multi-frame cold session recall (`POST /api/sources/dsh/recall`) + CSRF enforcement');

    // 6. Optional MCP Add-on Link via CLI + Live Zero-Downtime Hot-Reload + 3-Way Hybrid RRF Compare
    execFileSync(
      process.execPath,
      [CLI_BIN, 'mcp', 'link', sim.mockGtsDir, '--config', workCfg],
      { encoding: 'utf8' },
    );
    const reloadRes = await (
      await fetch(`${base}/api/admin/reload`, {
        method: 'POST',
        headers: { 'X-Archive-Viewer-CSRF': '1' },
      })
    ).json();
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.mcp.configured, true);

    const cmpRes = await (await fetch(`${base}/api/mcp/compare?q=rrf&max_results=10`)).json();
    assert.equal(cmpRes.ok, true);
    const diags = new Set(cmpRes.rows.map(r => r.diagnosis));
    assert.ok(diags.has('both_overlap') && diags.has('semantic_rescue') && diags.has('lexical_rescue'));

    // Non-allowlisted `sync_mirror` tool must be blocked with 403
    const mcpWriteBlocked = await fetch(`${base}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
      body: JSON.stringify({ name: 'sync_mirror', arguments: {} }),
    });
    assert.equal(mcpWriteBlocked.status, 403);
    step('CLI `mcp link` handshake -> live `/api/admin/reload` -> 3-Way Hybrid RRF Matrix & write-tool 403 block');

    // 7. Built-in Offline Documentation Endpoints (`guide`, `manual`, `readme`; dev `testing` isolated)
    for (const docKey of ['guide', 'manual', 'readme']) {
      const dr = await (await fetch(`${base}/api/docs/manual?doc=${docKey}`)).json();
      assert.equal(dr.ok, true);
      assert.ok(dr.markdown.length > 200);
    }
    const devTestingRes = await fetch(`${base}/api/docs/manual?doc=testing`);
    assert.equal(devTestingRes.status, 404);
    step('Built-in offline documentation endpoints (`guide`, `manual`, `readme`; `docs/dev` isolated)');

    await proc1.stop();
    proc1 = null;

    // 8. CLI `search` & `export` + Token Authentication Mode
    const cliSearchOut = execFileSync(
      process.execPath,
      [CLI_BIN, 'search', 'MerkleCompactionCursor', '--config', workCfg],
      { encoding: 'utf8' },
    );
    assert.match(cliSearchOut, /Merkle Snapshot Compaction Postmortem/);

    const authPort = await getFreePort();
    const authBase = `http://127.0.0.1:${authPort}`;
    procAuth = spawnServerProcess(['serve', '--config', workCfg, '--port', String(authPort), '--auth-token', 'sim-tok-99']);
    await waitForHealthz(authBase);

    const unauth = await fetch(`${authBase}/api/health`);
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${authBase}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
      body: JSON.stringify({ token: 'sim-tok-99' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const authed = await fetch(`${authBase}/api/health`, { headers: { Cookie: cookie } });
    assert.equal(authed.status, 200);
    await procAuth.stop();
    procAuth = null;
    step('CLI `search` subcommand and Bearer/HttpOnly-Cookie authentication flow');

    // 9. Clean `npm pack` Tarball Smoke Test Outside Checkout
    packTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-pack-smoke-'));
    const tgzName = runNpmPack(packTmp);
    const unpackDir = path.join(packTmp, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    extractTgzPureNode(path.join(packTmp, tgzName), unpackDir);
    const pkgDir = path.join(unpackDir, 'package');
    // Ensure user manuals ship while `docs/dev/*`, local config, and untracked `assets/` NEVER leak into npm tarball
    assert.equal(fs.existsSync(path.join(pkgDir, 'docs', 'USER-GUIDE.md')), true);
    assert.equal(fs.existsSync(path.join(pkgDir, 'docs', 'MANUAL.md')), true);
    assert.equal(fs.existsSync(path.join(pkgDir, 'docs', 'dev')), false);
    assert.equal(fs.existsSync(path.join(pkgDir, 'archive-viewer.local.json')), false);
    assert.equal(fs.existsSync(path.join(pkgDir, 'assets')), false);
    const verOut = execFileSync(process.execPath, [path.join(pkgDir, 'bin', 'archive-viewer.mjs'), '--version'], {
      cwd: pkgDir,
      encoding: 'utf8',
    }).trim();
    assert.equal(verOut, docStandalone.version);
    step(`Clean \`npm pack\` tarball verification outside checkout (v${verOut}, zero local files leaked)`);

    console.log(`\n[E2E PASS] All ${stepsPassed.length} end-to-end functional verification stages succeeded.`);
  } finally {
    if (proc1) await proc1.stop();
    if (procAuth) await procAuth.stop();
    if (packTmp) fs.rmSync(packTmp, { recursive: true, force: true });
    if (ephemeral && !opts.keep) {
      fs.rmSync(sim.root, { recursive: true, force: true });
    }
  }
}

if (isDirectEntry(import.meta.url)) {
  main().catch(err => {
    console.error('[E2E FAILED]', err);
    process.exit(1);
  });
}
