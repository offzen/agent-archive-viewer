import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { createDshAdapter } from '../lib/sources/dsh-adapter.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function findZstd() {
  for (const cand of ['zstd', '/usr/bin/zstd', '/usr/local/bin/zstd']) {
    try {
      execFileSync(cand, ['--version'], { stdio: 'ignore' });
      return cand;
    } catch {}
  }
  return null;
}

function writeDshSession(root, tier, wsDirName, sid, { cwd = null, title = 'DSH Session', ts = '2026-12-04T10:00:00.000Z', zstdBin = 'zstd', writeCache = true } = {}) {
  const sessDir = tier === 'hot'
    ? path.join(root, 'state/.dsh/sessions', wsDirName, `session-${sid}`)
    : path.join(root, 'cold-vault/sessions', wsDirName, `session-${sid}`);
  const pcRoot = tier === 'hot'
    ? path.join(root, 'state/.dsh/storages/session_projcache/sessions')
    : path.join(root, 'cold-vault/projcache');

  fs.mkdirSync(sessDir, { recursive: true });
  fs.mkdirSync(pcRoot, { recursive: true });

  const jsonlPath = path.join(sessDir, 'session.v4.jsonl');
  const zstPath = path.join(sessDir, 'session.v4.jsonl.zstd');
  const lines = [
    JSON.stringify({ type: 'session_meta', payload: { id: sid, ...(cwd ? { cwd } : {}), createdAt: ts } }),
    JSON.stringify({ type: 'user_message', payload: { text: `User prompt for ${title}`, timestamp: ts } }),
  ].join('\n') + '\n';
  fs.writeFileSync(jsonlPath, lines, 'utf8');
  execFileSync(zstdBin, ['-q', '-f', jsonlPath, '-o', zstPath]);
  fs.unlinkSync(jsonlPath);

  fs.utimesSync(zstPath, new Date(ts), new Date(ts));
  if (!writeCache) return;
  const meta = { title, createdAt: ts };
  if (cwd !== null) meta.cwd = cwd;
  fs.writeFileSync(path.join(pcRoot, `session-${sid}.json`), JSON.stringify(meta), 'utf8');
}

test('BUG-15: DSH workspace grouping handles same basename, hyphens, missing cwd, hot/cold tiers, pagination, redaction, and legacy group=hot|cold', () => {
  const zstdBin = findZstd();
  if (!zstdBin) {
    throw new Error('zstd binary is required for BUG-15 test');
  }
  const tmp = makeTempDir('aav-bug15-');
  try {
    // 1. Same basename ("my-app") under two different paths (also tests hyphens!)
    writeDshSession(tmp, 'hot', '--work-alpha-my-app--', '11111111-1111-4111-8111-111111111111', {
      cwd: '/work/alpha/my-app',
      title: 'Alpha MyApp Hot',
      ts: '2026-12-04T10:05:00.000Z',
      zstdBin,
    });
    writeDshSession(tmp, 'cold', '--work-beta-my-app--', '22222222-2222-4222-8222-222222222222', {
      cwd: '/work/beta/my-app',
      title: 'Beta MyApp Cold',
      ts: '2026-12-04T10:04:00.000Z',
      zstdBin,
    });
    // Second session in alpha/my-app (cold) to test pagination within a workspace group + hot/cold badges
    writeDshSession(tmp, 'cold', '--work-alpha-my-app--', '33333333-3333-4333-8333-333333333333', {
      cwd: '/work/alpha/my-app/',
      title: 'Alpha MyApp Cold 2',
      ts: '2026-12-04T10:03:00.000Z',
      zstdBin,
    });

    // Missing cwd, both with a partial cache record and with no record at all.
    const encodedSecret = 'token~003Dfixture-only-value';
    const missingSlug = `--work-no-cwd-${encodedSecret}--`;
    writeDshSession(tmp, 'hot', missingSlug, '44444444-4444-4444-8444-444444444444', {
      title: 'Missing CWD Session',
      ts: '2026-12-04T10:02:00.000Z',
      zstdBin,
    });
    writeDshSession(tmp, 'cold', missingSlug, '66666666-6666-4666-8666-666666666666', {
      writeCache: false,
      zstdBin,
    });

    // The secret is in the displayed basename, not just an ancestor.
    const fakeSecret = 'sk-proj-' + 'ABCDEFGHIJKLMNOPQRSTUVWX1234567890';
    writeDshSession(tmp, 'hot', '--work-secret--', '55555555-5555-4555-8555-555555555555', {
      cwd: `/work/${fakeSecret}`,
      title: 'Secret Path Workspace',
      ts: '2026-12-04T10:01:00.000Z',
      zstdBin,
    });

    const dsh = createDshAdapter({ root: tmp, zstdBin });
    const groups = dsh.listGroups();

    // Must NOT just be ['hot', 'cold']
    assert.ok(groups.length >= 4, `Expected >=4 workspace groups, got ${groups.length}: ${JSON.stringify(groups)}`);
    assert.equal(groups.some(g => g.id === 'hot' || g.id === 'cold'), false, 'listGroups() must return workspace groups, not hot/cold tiers');

    const totalCount = groups.reduce((acc, g) => acc + g.count, 0);
    assert.equal(totalCount, 6, 'Group counts must include sessions without a cache record');
    assert.equal(new Set(groups.map(g => g.label)).size, groups.length);

    // Same basename (/work/alpha/my-app vs /work/beta/my-app) must have distinct group IDs and disambiguated labels
    const alphaList = dsh.listSessions({ limit: 50 }).items;
    const alphaItem = alphaList.find(i => i.id === '11111111-1111-4111-8111-111111111111');
    const betaItem = alphaList.find(i => i.id === '22222222-2222-4222-8222-222222222222');
    const missingCwdItem = alphaList.find(i => i.id === '44444444-4444-4444-8444-444444444444');
    const missingCwdColdItem = alphaList.find(i => i.id === '66666666-6666-4666-8666-666666666666');
    const secretItem = alphaList.find(i => i.id === '55555555-5555-4555-8555-555555555555');

    assert.ok(alphaItem && betaItem && missingCwdItem && missingCwdColdItem && secretItem);
    assert.equal(alphaItem.tier, 'hot', 'HOT badge tier preserved');
    assert.equal(betaItem.tier, 'cold', 'COLD badge tier preserved');
    assert.notEqual(alphaItem.group, betaItem.group, 'Same basename different paths must have disambiguated visible group labels');
    assert.match(alphaItem.group, /my-app/, 'Hyphenated basename must be preserved');
    assert.doesNotMatch(secretItem.group, new RegExp(fakeSecret), 'Visible group label must be redacted');
    for (const g of groups) {
      assert.doesNotMatch(g.label, new RegExp(fakeSecret), 'Group list label must be redacted');
      assert.doesNotMatch(g.id, new RegExp(fakeSecret), 'Group id must not leak secret');
    }

    assert.doesNotMatch(missingCwdItem.group, /fixture-only-value|~003D|no-cwd/);
    assert.doesNotMatch(missingCwdColdItem.group, /fixture-only-value|~003D|no-cwd/);
    const missingGroup = groups.find(g => g.label === missingCwdItem.group);
    const missingColdGroup = groups.find(g => g.label === missingCwdColdItem.group);
    assert.match(missingGroup.id, /^ws:[0-9a-f]{12}$/);
    assert.match(missingColdGroup.id, /^ws:[0-9a-f]{12}$/);
    assert.notEqual(missingGroup.id, missingColdGroup.id, 'AUD-034-09: hot and cold missing-cwd namespaces must not share a workspace groupId');
    assert.deepEqual(dsh.listSessions({ group: missingGroup.id }).items.map(i => i.id), [
      '44444444-4444-4444-8444-444444444444',
    ]);
    assert.deepEqual(dsh.listSessions({ group: missingColdGroup.id }).items.map(i => i.id), [
      '66666666-6666-4666-8666-666666666666',
    ]);

    // Group count consistency across listSessions and searchSessions + pagination
    const alphaGroup = groups.find(g => g.label === alphaItem.group);
    assert.ok(alphaGroup, 'Expected alpha/my-app group with count 2');
    const p1 = dsh.listSessions({ group: alphaGroup.id, limit: 1, offset: 0 });
    const p2 = dsh.listSessions({ group: alphaGroup.id, limit: 1, offset: 1 });
    assert.equal(p1.total, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.items.length, 1);
    assert.equal(p2.total, 2);
    assert.equal(p2.hasMore, false);
    assert.equal(p2.items.length, 1);
    assert.notEqual(p1.items[0].id, p2.items[0].id);
    assert.equal(p2.items[0].workspace, '/work/alpha/my-app/');

    const unfilteredSearch = dsh.searchSessions({ q: 'MyApp' });
    assert.equal(unfilteredSearch.total, 3);
    assert.ok(unfilteredSearch.items.some(it => it.id === betaItem.id));
    const searchInGroup = dsh.searchSessions({ q: 'MyApp', group: alphaGroup.id, limit: 10, offset: 0 });
    assert.equal(searchInGroup.total, 2);
    assert.deepEqual(searchInGroup.items.map(it => it.id), [p1.items[0].id, p2.items[0].id]);
    assert.equal(dsh.listSessions({ group: alphaGroup.label }).total, 0);
    assert.equal(dsh.searchSessions({ q: 'MyApp', group: alphaGroup.label }).total, 0);

    // Legacy compatibility: group=hot / group=cold must continue to filter by tier
    const legacyHot = dsh.listSessions({ group: 'hot', limit: 50 });
    assert.equal(legacyHot.total, 3);
    assert.ok(legacyHot.items.every(it => it.tier === 'hot'));

    const legacyCold = dsh.searchSessions({ q: 'MyApp', group: 'cold', limit: 50 });
    assert.equal(legacyCold.total, 2);
    assert.ok(legacyCold.items.every(it => it.tier === 'cold'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
