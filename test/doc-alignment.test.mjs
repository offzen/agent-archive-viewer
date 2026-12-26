import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../lib/config.mjs';
import { MCP_CLIENT_INFO } from '../lib/mcp/base-bridge.mjs';
import { extractMcpFromConfigObject, normalizeMcpLaunchTarget } from '../lib/mcp/onboarding.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

test('Documentation-Alignment Gate: version, Node baseline, C3 doc separation, CLI flags, env vars, API routes, links, and examples stay 100% in sync', () => {
  const pkg = JSON.parse(readRepoFile('package.json'));
  const readme = readRepoFile('README.md');
  const userGuide = readRepoFile('docs/USER-GUIDE.md');
  const manual = readRepoFile('docs/MANUAL.md');
  const testing = readRepoFile('docs/dev/TESTING.md');
  const releaseDoc = readRepoFile('docs/dev/RELEASE.md');
  const contributing = readRepoFile('CONTRIBUTING.md');
  const changelog = readRepoFile('CHANGELOG.md');
  const notices = readRepoFile('THIRD_PARTY_NOTICES.md');
  const license = readRepoFile('LICENSE');
  const indexHtml = readRepoFile('public/index.html');
  const cliSrc = readRepoFile('bin/archive-viewer.mjs');
  const cfgSrc = readRepoFile('lib/config.mjs');
  const recallSrc = readRepoFile('bin/dsh-recall.mjs');

  // 1. Version, Node >=22.16.0 engine baseline, full Apache-2.0 license, and favicon alignment
  assert.equal(pkg.engines?.node, '>=22.16.0', 'package.json engines.node must declare >=22.16.0 (unflagged node:sqlite + FTS5)');
  assert.ok(pkg.repository?.url, 'package.json must declare repository.url');
  assert.ok(pkg.homepage, 'package.json must declare homepage');
  assert.ok(pkg.bugs?.url, 'package.json must declare bugs.url');
  assert.ok(changelog.includes(`## [${pkg.version}]`), `CHANGELOG.md missing heading for v${pkg.version}`);
  assert.equal(MCP_CLIENT_INFO.version, pkg.version, `MCP_CLIENT_INFO.version must match package.json (${pkg.version})`);
  assert.ok(userGuide.includes(`v${pkg.version}`), `docs/USER-GUIDE.md missing version v${pkg.version}`);
  assert.ok(userGuide.includes('--json'), 'docs/USER-GUIDE.md must document CLI search --json');
  assert.ok(userGuide.includes('索引与数据源状态'), 'docs/USER-GUIDE.md must document the Index & Source Diagnostics modal');
  assert.ok(userGuide.includes('当前浏览器本地时间'), 'docs/USER-GUIDE.md must document browser-local timestamp rendering');
  assert.ok(readme.includes('browser-local timestamp'), 'README.md must document browser-local timestamp rendering');
  assert.ok(manual.includes('按浏览器本地时区渲染'), 'docs/MANUAL.md must document Web SPA browser-local time vs UTC export');
  assert.ok(userGuide.includes('>=22.16.0'), 'docs/USER-GUIDE.md must state Node.js >=22.16.0');
  assert.ok(manual.includes(`v${pkg.version}`), `docs/MANUAL.md missing version v${pkg.version}`);
  assert.ok(manual.includes('>=22.16.0'), 'docs/MANUAL.md must state Node.js >=22.16.0');
  assert.ok(testing.includes(`v${pkg.version}`), `docs/dev/TESTING.md missing version v${pkg.version}`);
  assert.ok(testing.includes('>=22.16.0'), 'docs/dev/TESTING.md must state Node.js >=22.16.0');
  assert.ok(releaseDoc.includes('>=22.16.0'), 'docs/dev/RELEASE.md must state Node.js >=22.16.0');
  assert.ok(readme.includes(`Version-v${pkg.version}-`), `README.md badge missing version v${pkg.version}`);
  assert.ok(readme.includes('>=22.16.0'), 'README.md must state Node.js >=22.16.0');
  assert.ok(license.includes('TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION'), 'LICENSE must contain full Apache-2.0 terms');
  assert.ok(notices.includes('11.4.1'), 'THIRD_PARTY_NOTICES.md must specify exact Mermaid version');
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'icon.svg')), 'public/icon.svg must exist for web/tarball/Docker');
  assert.ok(indexHtml.includes('/assets/icon.svg'), 'public/index.html must link /assets/icon.svg favicon');
  assert.ok(indexHtml.includes('btnHelpGuide'), 'public/index.html must expose btnHelpGuide for docs/USER-GUIDE.md');

  // 2. C3 User vs Maintainer Documentation Separation Invariant
  assert.equal(fs.existsSync(path.join(ROOT, 'docs', 'TESTING.md')), false, 'TESTING.md must live under docs/dev/TESTING.md, not user-bundled docs/');
  assert.ok(pkg.files.includes('docs/*.md'), 'package.json#files must bundle user docs (docs/*.md)');
  assert.ok(!pkg.files.some(f => /^docs\/(?:\*\*|dev\b)/.test(f)), 'package.json#files must exclude docs/dev/*');
  assert.ok(!pkg.files.includes('assets/*.svg'), 'package.json#files must not list untracked assets/*.svg');

  // 3. Every CLI subcommand & flag in bin/archive-viewer.mjs must appear in BOTH printHelp() AND docs/MANUAL.md
  const helpBlock = cliSrc.slice(cliSrc.indexOf('function printHelp()'), cliSrc.indexOf('function expandEqualsFlags'));
  const discoveredCliFlags = [...new Set([...cliSrc.matchAll(/['"](--[a-z0-9-]+)['"]/g)].map(m => m[1]))].filter(f => f !== '--');
  const requiredCliTokens = [
    'serve',
    'init',
    'search',
    'export',
    'doctor',
    'index',
    'index status',
    'index rebuild',
    'index vacuum',
    'index drop',
    'mcp scan',
    'mcp link',
    'mcp probe',
    ...discoveredCliFlags,
  ];
  for (const tok of requiredCliTokens) {
    if (tok.startsWith('--')) {
      assert.ok(helpBlock.includes(tok), `archive-viewer --help missing CLI flag: ${tok}`);
    }
    assert.ok(manual.includes(tok), `docs/MANUAL.md missing documentation for CLI token: ${tok}`);
  }

  // 4. Every environment variable read by lib/config.mjs & bin/dsh-recall.mjs must be documented in docs/MANUAL.md
  const discoveredEnvVars = [
    ...new Set([
      ...[...cfgSrc.matchAll(/\benv\.([A-Z0-9_]+)\b/g)].map(m => m[1]),
      ...[...recallSrc.matchAll(/\benv\.([A-Z0-9_]+)\b/g)].map(m => m[1]),
    ]),
  ];
  for (const envName of discoveredEnvVars) {
    assert.ok(manual.includes(envName), `docs/MANUAL.md missing environment variable documentation: ${envName}`);
  }

  // 5. Every HTTP API endpoint in lib/server.mjs must be documented in docs/MANUAL.md
  const requiredApiRoutes = [
    '/healthz',
    '/api/auth/login',
    '/api/health',
    '/api/active-tasks',
    '/api/mcp/onboarding',
    '/api/docs/manual',
    '/api/admin/reload',
    '/api/sources',
    '/api/sources/:id/groups',
    '/api/sources/:id/sessions',
    '/api/sources/:id/sessions/:sid',
    '/api/sources/:id/sessions/:sid/export.md',
    '/api/sources/:id/recall',
    '/api/search',
    '/api/fs/roots',
    '/api/fs/tree',
    '/api/fs/file',
    '/api/fs/raw',
    '/api/mcp/search',
    '/api/mcp/compare',
    '/api/mcp/doc',
    '/api/mcp/call',
  ];
  for (const route of requiredApiRoutes) {
    assert.ok(manual.includes(route), `docs/MANUAL.md missing API route documentation: ${route}`);
  }

  // 6. Cross-links in README.md, governance docs, release workflow, and zero broken relative Markdown links
  assert.ok(readme.includes('docs/USER-GUIDE.md'), 'README.md must link docs/USER-GUIDE.md');
  assert.ok(readme.includes('docs/MANUAL.md'), 'README.md must link docs/MANUAL.md');
  assert.ok(readme.includes('docs/dev/TESTING.md'), 'README.md must reference docs/dev/TESTING.md');
  assert.ok(readme.includes('docs/dev/RELEASE.md'), 'README.md must reference docs/dev/RELEASE.md');
  assert.ok(readme.includes('SECURITY.md'), 'README.md must link SECURITY.md');
  assert.ok(readme.includes('CONTRIBUTING.md'), 'README.md must link CONTRIBUTING.md');
  assert.ok(contributing.includes('docs/dev/TESTING.md'), 'CONTRIBUTING.md must link docs/dev/TESTING.md');
  assert.ok(contributing.includes('docs/dev/RELEASE.md'), 'CONTRIBUTING.md must link docs/dev/RELEASE.md');
  assert.ok(fs.existsSync(path.join(ROOT, 'SECURITY.md')), 'SECURITY.md must exist');
  assert.ok(fs.existsSync(path.join(ROOT, 'CONTRIBUTING.md')), 'CONTRIBUTING.md must exist');
  assert.ok(fs.existsSync(path.join(ROOT, '.dockerignore')), '.dockerignore must exist');

  const mdRelPaths = [
    'README.md',
    'CHANGELOG.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'THIRD_PARTY_NOTICES.md',
    'docs/USER-GUIDE.md',
    'docs/MANUAL.md',
    'docs/dev/TESTING.md',
    'docs/dev/RELEASE.md',
  ];
  for (const relMd of mdRelPaths) {
    const absMd = path.join(ROOT, relMd);
    const mdTxt = fs.readFileSync(absMd, 'utf8');
    const relLinks = [...mdTxt.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
      .map(m => m[1])
      .filter(u => !/^(?:https?:|mailto:|#)/i.test(u));
    for (const targetRel of relLinks) {
      const targetAbs = path.resolve(path.dirname(absMd), targetRel);
      assert.ok(fs.existsSync(targetAbs), `Broken relative Markdown link in ${relMd}: ${targetRel}`);
    }
  }

  const releaseYml = readRepoFile('.github/workflows/release.yml');
  assert.ok(releaseYml.includes('node scripts/check-hygiene.mjs --require-history'), 'release.yml must enforce --require-history hygiene gate');
  assert.ok(releaseYml.includes('uses: ./.github/workflows/ci.yml'), 'release.yml must reuse ci.yml');
  assert.ok(releaseYml.includes('github.event.repository.private == false'), 'release.yml must gate public release/attestation on private == false');

  const exDefault = JSON.parse(readRepoFile('examples/archive-viewer.json'));
  assert.equal(exDefault.mcp.command, '', 'Default starter example must keep mcp.command empty (standalone by default)');
  const exGs = JSON.parse(readRepoFile('examples/mcp-gitea-search.json'));
  const exClaude = JSON.parse(readRepoFile('examples/mcp-claude-compat.json'));
  assert.ok(!exClaude.mcpServers['gitea-search'].args.some(a => a.startsWith('~')), 'Claude/Cursor example must not rely on unexpanded ~ in args');
  assert.ok(!exGs.mcp.args.some(a => a.startsWith('~')), 'Native MCP example must use portable explicit path placeholder');

  // 7. Onboarding quickstartDemo parity across backend & SPA
  const serverSrc = readRepoFile('lib/server.mjs');
  const appSrc = readRepoFile('public/app.js');
  for (const [label, src] of [['lib/server.mjs', serverSrc], ['public/app.js', appSrc]]) {
    assert.ok(
      src.includes('--mirror-root /tmp/gitea-search-mcp-demo --owners local'),
      `${label} quickstartDemo must pass --mirror-root /tmp/gitea-search-mcp-demo --owners local`,
    );
    assert.ok(
      !src.includes('/tmp/gitea-search-mcp-demo/mirrors'),
      `${label} must not reference non-existent /tmp/gitea-search-mcp-demo/mirrors`,
    );
  }

  // 8. Finding #9: v0.3.1 CLI JSON schema, exit codes (0/1/2), /api/health diagnostics, and /api/search contracts in MANUAL.md
  const requiredManualContracts = [
    '"ok"',
    '"query"',
    '"totalHits"',
    '"truncated"',
    '"hasErrors"',
    '"excludedSources"',
    '"errors"',
    '"results"',
    '**`0`**',
    '**`1`**',
    '**`2`**',
    'sqliteFts5',
    'localIndex',
    'available',
    'fts5Supported',
    'indexedDocs',
    'lastSyncAt',
    'degradedReason',
    'skippedCount',
    'recentErrors',
    'HTTP `400`',
    'engine: "unsupported"',
    'indexFallback: true',
  ];
  for (const token of requiredManualContracts) {
    assert.ok(manual.includes(token), `docs/MANUAL.md missing response/exit-code contract token: ${token}`);
  }
  const sec34 = manual.slice(manual.indexOf('### 3.4 CLI `search --json`'));
  const jsonFenceMatch = sec34.match(/```json\r?\n([\s\S]*?)\r?\n\s*```/);
  assert.ok(jsonFenceMatch, 'docs/MANUAL.md section 3.4 must include a JSON example block');
  const manualSearchEx = JSON.parse(jsonFenceMatch[1]);
  const manualMdRes = manualSearchEx.results.find(r => r.source === 'markdown');
  assert.equal(manualMdRes?.engine, 'regex', 'Mixed --regex MANUAL.md example must use engine: "regex" for markdown');
  for (const r of manualSearchEx.results) {
    assert.equal(r.count, r.items.length, `MANUAL.md example count must equal items.length for ${r.source}`);
  }
  assert.equal(
    manualSearchEx.totalHits,
    manualSearchEx.results.reduce((sum, r) => sum + r.count, 0),
    'MANUAL.md example totalHits must equal sum of result counts',
  );
});

test('Documentation-Alignment Live Contract Check: CLI search --json exit codes (0/1/2), /api/health shapes, and /api/search validation match MANUAL.md', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-doc-contract-'));
  const mdDir = path.join(tmp, 'md');
  const gemDir = path.join(tmp, 'gemini');
  const dshHotDir = path.join(tmp, 'dsh', 'state', '.dsh', 'sessions');
  const idxDb = path.join(tmp, 'idx.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.mkdirSync(gemDir, { recursive: true });
  fs.mkdirSync(dshHotDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'contract.md'), '# Contract Doc\n\nDocContractToken123 verified.\n', 'utf8');
  fs.writeFileSync(path.join(gemDir, 'session-broken.json'), '{broken-json', 'utf8');

  const cliBin = path.join(ROOT, 'bin', 'archive-viewer.mjs');
  let srv = null;
  try {
    // 1. CLI search --json exit 0 schema
    const okRun = spawnSync(
      process.execPath,
      [cliBin, 'search', 'DocContractToken123', '--md-dir', mdDir, '--dsh-root', path.join(tmp, 'dsh'), '--regex', '--index-db', idxDb, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0);
    const okJson = JSON.parse(okRun.stdout);
    assert.deepEqual(
      Object.keys(okJson).sort(),
      ['errors', 'excludedSources', 'hasErrors', 'ok', 'query', 'results', 'totalHits', 'truncated'],
    );
    assert.equal(okJson.ok, true);
    assert.deepEqual(okJson.excludedSources, ['dsh']);
    const mdRes = okJson.results.find(r => r.source === 'markdown');
    assert.ok(mdRes, 'Live CLI --regex output must include markdown result');
    assert.equal(mdRes.engine, 'regex');
    assert.equal(mdRes.count, 1);
    for (const r of okJson.results) {
      assert.equal(r.count, r.items.length, `Live CLI count must equal items.length for ${r.source}`);
    }
    assert.equal(okJson.totalHits, okJson.results.reduce((sum, r) => sum + r.count, 0));

    // 2. CLI search --json exit 1 when all active sources are excluded by --regex
    const exclRun = spawnSync(
      process.execPath,
      [cliBin, 'search', 'DocContractToken123', '--dsh-root', path.join(tmp, 'dsh'), '--regex', '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(exclRun.status, 1);
    const exclJson = JSON.parse(exclRun.stdout);
    assert.equal(exclJson.ok, false);
    assert.equal(exclJson.hasErrors, true);
    assert.deepEqual(exclJson.excludedSources, ['dsh']);

    // 3. CLI search --json exit 2 on usage/validation error
    const usageRun = spawnSync(
      process.execPath,
      [cliBin, 'search', 'DocContractToken123', '--role', 'system', '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(usageRun.status, 2);
    const usageJson = JSON.parse(usageRun.stdout);
    assert.equal(usageJson.ok, false);
    assert.match(usageJson.error, /Invalid --role/);

    // 4. HTTP /api/health & /api/search documented contracts
    const created = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      mdDirs: [mdDir],
      geminiDir: gemDir,
      dshRoot: path.join(tmp, 'dsh'),
      indexDbPath: idxDb,
    });
    srv = created.server;
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${srv.address().port}`;

    // A cold health snapshot may still be pending. Group reads await the catalog.
    assert.equal((await fetch(`${base}/api/sources/gemini/groups`)).status, 200);
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(typeof health.sqliteFts5?.ok, 'boolean');
    assert.equal(typeof health.sqliteFts5?.sqlite, 'boolean');
    assert.equal(typeof health.sqliteFts5?.fts5, 'boolean');
    assert.equal('error' in health.sqliteFts5, true);
    for (const k of ['enabled', 'available', 'fts5Supported', 'indexedDocs', 'lastSyncAt', 'degradedReason', 'sources']) {
      assert.equal(k in health.localIndex, true, `/api/health localIndex missing key: ${k}`);
    }
    assert.equal('dbPath' in health.localIndex, false);
    const gemHealth = health.sources.find(s => s.id === 'gemini');
    assert.ok(gemHealth, 'Explicitly configured Gemini dir with malformed files must appear in /api/health');
    assert.equal(gemHealth.count, 0);
    assert.equal(gemHealth.skippedCount, 1);
    assert.equal(Array.isArray(gemHealth.recentErrors) && gemHealth.recentErrors.length === 1, true);

    const badRoleRes = await fetch(`${base}/api/search?q=DocContractToken123&role=system`);
    assert.equal(badRoleRes.status, 400);
    const badRoleBody = await badRoleRes.json();
    assert.equal(badRoleBody.ok, false);

    const rxSearch = await (await fetch(`${base}/api/search?q=DocContractToken123&regex=1`)).json();
    assert.equal(rxSearch.ok, true);
    assert.equal(rxSearch.results.find(r => r.source === 'dsh')?.engine, 'unsupported');

    // Verify OPS-02 locked HTTP routes (/api/active-tasks & /api/sources/:id/*) and CLI index status --json at runtime
    const activeRes = await fetch(`${base}/api/active-tasks`);
    assert.equal(activeRes.status, 200);
    assert.equal((await activeRes.json()).ok, true);
    const mdGroupsRes = await fetch(`${base}/api/sources/markdown/groups`);
    assert.equal(mdGroupsRes.status, 200);
    assert.equal((await mdGroupsRes.json()).ok, true);
    const mdSessRes = await fetch(`${base}/api/sources/markdown/sessions?limit=5`);
    assert.equal(mdSessRes.status, 200);
    const mdSessJson = await mdSessRes.json();
    assert.equal(mdSessJson.ok, true);
    assert.ok(mdSessJson.items.length >= 1);
    const sid0 = encodeURIComponent(mdSessJson.items[0].id);
    assert.equal((await fetch(`${base}/api/sources/markdown/sessions/${sid0}`)).status, 200);
    assert.equal((await fetch(`${base}/api/sources/markdown/sessions/${sid0}/export.md`)).status, 200);
    const idxRun = spawnSync(
      process.execPath,
      [cliBin, 'index', 'status', '--index-db', idxDb, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(idxRun.status, 0, idxRun.stderr);
    assert.equal(JSON.parse(idxRun.stdout).ok, true);
  } finally {
    if (srv) await new Promise(resolve => srv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('Config & MCP Onboarding: native mcp.args, CLI --mcp-arg, and MCP path env vars expand leading ~ consistently', () => {
  const fakeHome = path.join(os.tmpdir(), 'aav-tilde-home');
  const extracted = extractMcpFromConfigObject(
    {
      mcp: {
        command: '~/bin/node',
        args: ['~/gitea-search-mcp/bin/mcp-server', '--flag'],
        env: {
          GITEA_MIRROR_ROOT: '~/gitea-mirror',
          GITEA_SEARCH_CLI: '~/gitea-search-mcp/.venv/bin/gts',
          GITEA_OWNERS: 'my-org',
        },
      },
    },
    { homeDir: fakeHome },
  );
  assert.equal(extracted.command, path.join(fakeHome, 'bin', 'node'));
  assert.deepEqual(extracted.args, [path.join(fakeHome, 'gitea-search-mcp', 'bin', 'mcp-server'), '--flag']);
  assert.equal(extracted.env.GITEA_MIRROR_ROOT, path.join(fakeHome, 'gitea-mirror'));
  assert.equal(extracted.env.GITEA_SEARCH_CLI, path.join(fakeHome, 'gitea-search-mcp', '.venv', 'bin', 'gts'));
  assert.equal(extracted.env.GITEA_OWNERS, 'my-org');

  const resolvedCli = resolveConfig({
    cli: { noAutoDiscover: true, mcpCmd: 'node', mcpArgs: ['~/srv/mcp.mjs'] },
    env: {},
  });
  assert.deepEqual(resolvedCli.mcp.args, [path.join(os.homedir(), 'srv', 'mcp.mjs')]);

  const normLaunch = normalizeMcpLaunchTarget(
    'echo',
    ['~/posix-arg/server.js', '~\\win-arg\\server.js', '--plain'],
    { homeDir: fakeHome },
  );
  assert.deepEqual(normLaunch.args, [
    path.join(fakeHome, 'posix-arg/server.js'),
    path.join(fakeHome, 'win-arg\\server.js'),
    '--plain',
  ]);

  const linkTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-mcplink-tilde-'));
  try {
    const outCfg = path.join(linkTmp, 'linked.local.json');
    execFileSync(
      process.execPath,
      [
        path.join(ROOT, 'bin', 'archive-viewer.mjs'),
        'mcp',
        'link',
        'echo',
        '--mcp-arg',
        '~/alpha/entry.js',
        '--mcp-arg',
        '~\\beta\\entry.js',
        '--no-probe',
        '--no-auto-discover',
        '--config',
        outCfg,
      ],
      { env: { ...process.env, HOME: linkTmp, USERPROFILE: linkTmp }, stdio: 'pipe' },
    );
    const saved = JSON.parse(fs.readFileSync(outCfg, 'utf8'));
    assert.deepEqual(saved.mcp.args, [
      path.join(linkTmp, 'alpha/entry.js'),
      path.join(linkTmp, 'beta\\entry.js'),
    ]);
  } finally {
    fs.rmSync(linkTmp, { recursive: true, force: true });
  }
});

test('Public release checks main ancestry before CI lookup and documents required reviewers', () => {
  const flow = readRepoFile('.github/workflows/release.yml');
  const fetchMain = flow.indexOf('git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main');
  const guard = flow.indexOf('git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main');
  assert.ok(fetchMain >= 0 && guard > fetchMain && guard < flow.indexOf('runsResp = ghApiJson('));
  assert.ok(readRepoFile('docs/dev/RELEASE.md').includes('required_reviewers'));
  for (const file of ['README.md', 'docs/MANUAL.md', 'docs/USER-GUIDE.md']) {
    assert.ok(readRepoFile(file).includes('owner/repo:path'), file);
  }
});
