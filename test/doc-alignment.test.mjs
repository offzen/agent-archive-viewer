import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../lib/config.mjs';
import { extractMcpFromConfigObject, normalizeMcpLaunchTarget } from '../lib/mcp/onboarding.mjs';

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
  assert.ok(userGuide.includes(`v${pkg.version}`), `docs/USER-GUIDE.md missing version v${pkg.version}`);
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
    '/api/mcp/onboarding',
    '/api/docs/manual',
    '/api/admin/reload',
    '/api/sources',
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
