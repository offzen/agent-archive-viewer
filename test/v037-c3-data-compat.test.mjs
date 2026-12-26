// v0.3.7 C3 contract (AUD-034-07, AUD-034-09, AUD-034-10):
// - AUD-034-07: `--no-frontmatter` / `includeFrontmatter: false` export roundtrip re-indexes cleanly
//   (1-turn & multi-turn transcripts keep turn roles without synthetic preamble leak; non-export
//   generic Markdown documents with a single `## user` heading stay `document`; MANUAL.md documents contract).
// - AUD-034-09: DSH missing-cwd workspace keys isolate hot vs cold tiers (same slug does not merge across tiers)
//   while same-tier missing-cwd sessions in the same workspace dir stay grouped, legacy `group=hot|cold`
//   and Starred bookmarks (`source + id`) keep resolving.
// - AUD-034-10: Markdown catalog summary scans YAML frontmatter beyond 64 KiB up to a bounded 512 KiB cap,
//   and records explicit sanitized `recentErrors` diagnostics when frontmatter exceeds the cap or is unclosed.
// Written by primary model; protected path.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { renderSessionMarkdown } from '../lib/core/export.mjs';
import { createMarkdownAdapter, splitTranscriptMessages } from '../lib/sources/markdown-adapter.mjs';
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

function writeDshSession(
  root,
  tier,
  wsDirName,
  sid,
  { cwd = null, title = 'DSH Session', ts = '2026-12-04T10:00:00.000Z', zstdBin = 'zstd', writeCache = true } = {},
) {
  const sessDir =
    tier === 'hot'
      ? path.join(root, 'state/.dsh/sessions', wsDirName, `session-${sid}`)
      : path.join(root, 'cold-vault/sessions', wsDirName, `session-${sid}`);
  const pcRoot =
    tier === 'hot'
      ? path.join(root, 'state/.dsh/storages/session_projcache/sessions')
      : path.join(root, 'cold-vault/projcache');

  fs.mkdirSync(sessDir, { recursive: true });
  fs.mkdirSync(pcRoot, { recursive: true });

  const jsonlPath = path.join(sessDir, 'session.v4.jsonl');
  const zstPath = path.join(sessDir, 'session.v4.jsonl.zstd');
  const lines =
    [
      JSON.stringify({ type: 'session_meta', payload: { id: sid, ...(cwd ? { cwd } : {}), createdAt: ts } }),
      JSON.stringify({ type: 'user_message', payload: { text: `Prompt for ${title}`, timestamp: ts } }),
    ].join('\x0a') + '\x0a';
  fs.writeFileSync(jsonlPath, lines, 'utf8');
  execFileSync(zstdBin, ['-q', '-f', jsonlPath, '-o', zstPath]);
  fs.unlinkSync(jsonlPath);
  fs.utimesSync(zstPath, new Date(ts), new Date(ts));

  if (!writeCache) return;
  const meta = { title, createdAt: ts };
  if (cwd !== null) meta.cwd = cwd;
  fs.writeFileSync(path.join(pcRoot, `session-${sid}.json`), JSON.stringify(meta), 'utf8');
}

test('C3.1 (AUD-034-07): includeFrontmatter: false exports roundtrip cleanly across 1-turn and multi-turn sessions and MANUAL.md documents the contract', () => {
  const tmp = makeTempDir('aav-c3-nofm-');
  try {
    const singleTurn = {
      source: 't3',
      id: 'c3-single-0001',
      title: 'Single Turn Export',
      group: 'ops',
      workspace: '/work/ops',
      createdAt: '2026-12-10T08:00:00Z',
      updatedAt: '2026-12-10T08:05:00Z',
      messages: [{ role: 'user', createdAt: '2026-12-10T08:01:00Z', text: 'Only one user prompt here.' }],
    };

    const multiTurn = {
      source: 'claude',
      id: 'c3-multi-0002',
      title: 'Multi Turn Export',
      group: 'core',
      workspace: '/work/core',
      createdAt: '2026-12-10T09:00:00Z',
      updatedAt: '2026-12-10T09:10:00Z',
      messages: [
        { role: 'user', createdAt: '2026-12-10T09:01:00Z', text: 'First turn question.' },
        { role: 'assistant', createdAt: '2026-12-10T09:02:00Z', text: 'Second turn answer.' },
      ],
    };

    let idx = 0;
    for (const includeTimestamps of [true, false]) {
      const mdSingle = renderSessionMarkdown(singleTurn, { includeFrontmatter: false, includeTimestamps });
      const mdMulti = renderSessionMarkdown(multiTurn, { includeFrontmatter: false, includeTimestamps });
      assert.doesNotMatch(mdSingle, /^---/);
      assert.doesNotMatch(mdMulti, /^---/);

      const singleFile = path.join(tmp, `single-${idx}.md`);
      const multiFile = path.join(tmp, `multi-${idx}.md`);
      fs.writeFileSync(singleFile, mdSingle, 'utf8');
      fs.writeFileSync(multiFile, mdMulti, 'utf8');
      idx++;
    }

    // Generic non-exported Markdown document with a single `## user` section must remain a single `document`
    const genericGuide = [
      '# Team Onboarding Notes',
      '',
      '> Owner: Platform Team',
      '',
      '## user',
      '',
      'How users authenticate against the gateway.',
      '',
    ].join('\x0a');
    const guideMsgs = splitTranscriptMessages(genericGuide);
    assert.equal(guideMsgs.length, 1);
    assert.equal(guideMsgs[0].role, 'document', 'non-exported single-heading Markdown must remain role=document');

    const adapter = createMarkdownAdapter({ dirs: [tmp], ttlMs: 0 });
    const listed = adapter.listSessions().items;
    assert.equal(listed.length, 4);

    for (const item of listed) {
      const detail = adapter.getSessionDetail(item.id);
      assert.ok(detail, `detail must resolve for ${item.relPath}`);
      if (item.relPath.startsWith('single-')) {
        assert.equal(detail.title, 'Single Turn Export');
        assert.equal(detail.messages.length, 1, `${item.relPath} must re-import as 1 user turn, not document/preamble`);
        assert.equal(detail.messages[0].role, 'user');
        assert.equal(detail.messages[0].text, 'Only one user prompt here.');
      } else {
        assert.equal(detail.title, 'Multi Turn Export');
        assert.equal(detail.messages.length, 2, `${item.relPath} must re-import as 2 turns with synthetic banner stripped`);
        assert.deepEqual(
          detail.messages.map(m => ({ role: m.role, text: m.text })),
          [
            { role: 'user', text: 'First turn question.' },
            { role: 'assistant', text: 'Second turn answer.' },
          ],
        );
      }
    }

    const manual = fs.readFileSync(new URL('../docs/MANUAL.md', import.meta.url), 'utf8');
    assert.match(
      manual,
      /--no-frontmatter[\s\S]{0,240}(?:再导入|重新导入|再索引|Source:.*Session ID:)/,
      'docs/MANUAL.md must document --no-frontmatter re-import banner/metadata boundary contract',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C3.2 (AUD-034-09): DSH missing-cwd workspace keys isolate hot vs cold tiers without merging same-named slugs while preserving bookmarks and legacy tier filters', () => {
  const zstdBin = findZstd();
  assert.ok(zstdBin, 'zstd binary is required for C3.2 DSH test');
  const tmp = makeTempDir('aav-c3-dsh-');
  try {
    const sharedSlug = '--work-shared-no-cwd--';
    // Hot tier: 2 sessions in sharedSlug without cwd -> must share hot group
    writeDshSession(tmp, 'hot', sharedSlug, 'aaaaaaaa-1111-4111-8111-111111111111', {
      title: 'Hot Missing CWD 1',
      ts: '2026-12-10T10:05:00.000Z',
      zstdBin,
    });
    writeDshSession(tmp, 'hot', sharedSlug, 'aaaaaaaa-2222-4222-8222-222222222222', {
      title: 'Hot Missing CWD 2',
      ts: '2026-12-10T10:04:00.000Z',
      writeCache: false,
      zstdBin,
    });
    // Cold tier: 1 session in identical slug without cwd -> must NOT collide with hot tier group
    writeDshSession(tmp, 'cold', sharedSlug, 'bbbbbbbb-3333-4333-8333-333333333333', {
      title: 'Cold Missing CWD 3',
      ts: '2026-12-10T10:03:00.000Z',
      zstdBin,
    });
    // Distinct missing-cwd slug in hot tier -> must also have its own group
    writeDshSession(tmp, 'hot', '--work-other-no-cwd--', 'cccccccc-4444-4444-8444-444444444444', {
      title: 'Hot Other Missing CWD',
      ts: '2026-12-10T10:02:00.000Z',
      zstdBin,
    });

    const dsh = createDshAdapter({ root: tmp, zstdBin, catalogTtlMs: 0 });
    const allItems = dsh.listSessions({ limit: 50 }).items;
    assert.equal(allItems.length, 4);

    const hot1 = allItems.find(x => x.id === 'aaaaaaaa-1111-4111-8111-111111111111');
    const hot2 = allItems.find(x => x.id === 'aaaaaaaa-2222-4222-8222-222222222222');
    const cold3 = allItems.find(x => x.id === 'bbbbbbbb-3333-4333-8333-333333333333');
    const hotOther = allItems.find(x => x.id === 'cccccccc-4444-4444-8444-444444444444');

    assert.equal(hot1.groupId, hot2.groupId, 'same-tier same-slug missing-cwd sessions must stay in one group');
    assert.notEqual(hot1.groupId, cold3.groupId, 'hot and cold missing-cwd sessions with same slug must NOT share groupId');
    assert.notEqual(hot1.group, cold3.group, 'visible labels for hot vs cold missing-cwd groups must not collide');
    assert.notEqual(hot1.groupId, hotOther.groupId, 'different missing-cwd workspace dirs in same tier must not share groupId');

    const groups = dsh.listGroups();
    assert.equal(groups.length, 3);
    assert.equal(groups.reduce((acc, g) => acc + g.count, 0), 4);

    assert.deepEqual(
      dsh.listSessions({ group: hot1.groupId }).items.map(i => i.id),
      ['aaaaaaaa-1111-4111-8111-111111111111', 'aaaaaaaa-2222-4222-8222-222222222222'],
    );
    assert.deepEqual(
      dsh.listSessions({ group: cold3.groupId }).items.map(i => i.id),
      ['bbbbbbbb-3333-4333-8333-333333333333'],
    );

    // Legacy tier filters and bookmark (source + id + stale group label) resolution remain intact
    assert.equal(dsh.listSessions({ group: 'hot' }).total, 3);
    assert.equal(dsh.listSessions({ group: 'cold' }).total, 1);
    const legacyBookmark = {
      source: 'dsh',
      id: cold3.id,
      group: 'DSH Workspace #legacy000000',
    };
    const openedFromBookmark = dsh.getSessionDetail(legacyBookmark.id);
    assert.ok(openedFromBookmark, 'legacy bookmark must still open session by id after groupId derivation update');
    assert.equal(openedFromBookmark.title, 'Cold Missing CWD 3');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('C3.3 (AUD-034-10): Markdown summary boundedly scans >64 KiB frontmatter up to cap and emits diagnostics on oversized or unclosed frontmatter', () => {
  const tmp = makeTempDir('aav-c3-mdfm-');
  try {
    // 1. Valid 140 KiB frontmatter (> 64 KiB old limit, < 512 KiB bounded cap)
    const bigBlob = 'x'.repeat(140 * 1024);
    const valid140k = [
      '---',
      `notes: "${bigBlob}"`,
      'title: "Large 140KiB Frontmatter Session"',
      'project: "LargeFmProj"',
      'created_at: 2026-11-10',
      'updated_at: 2026-11-12',
      '---',
      '',
      '## user',
      'Hello after 140 KiB frontmatter.',
      '',
    ].join('\x0a');
    fs.writeFileSync(path.join(tmp, 'valid-140k.md'), valid140k, 'utf8');

    // 2. Oversized frontmatter (> 512 KiB cap, e.g. 600 KiB before closing ---) -> bounded read stops at cap + records diagnostic
    const hugeBlob = 'y'.repeat(600 * 1024);
    const oversized600k = [
      '---',
      `notes: "${hugeBlob}"`,
      'title: "Should Not Unboundedly Scan 600KiB In Summary"',
      'project: "HugeProj"',
      '---',
      '',
      '## user',
      'Body after 600 KiB.',
      '',
    ].join('\x0a');
    fs.writeFileSync(path.join(tmp, 'oversized-600k.md'), oversized600k, 'utf8');

    // 3. Unclosed frontmatter (starts with `---` and reaches EOF at 80 KiB without closing `---`) -> records diagnostic
    const unclosed80k = [
      '---',
      `notes: "${'z'.repeat(80 * 1024)}"`,
      'title: "Unclosed Frontmatter"',
      '',
      '## user',
      'Never closed YAML block.',
    ].join('\x0a');
    fs.writeFileSync(path.join(tmp, 'unclosed-80k.md'), unclosed80k, 'utf8');

    const md = createMarkdownAdapter({ dirs: [tmp], ttlMs: 0 });
    const items = md.listSessions().items;
    assert.equal(items.length, 3, 'all 3 files under 4 MiB remain listed');

    const item140k = items.find(i => i.relPath === 'valid-140k.md');
    assert.ok(item140k);
    assert.equal(item140k.title, 'Large 140KiB Frontmatter Session');
    assert.equal(item140k.group, 'LargeFmProj');
    assert.equal(item140k.createdAt, '2026-11-10');
    assert.equal(item140k.updatedAt, '2026-11-12');

    const item600k = items.find(i => i.relPath === 'oversized-600k.md');
    assert.ok(item600k);
    assert.notEqual(
      item600k.title,
      'Should Not Unboundedly Scan 600KiB In Summary',
      'summary probe must remain bounded and not read beyond the frontmatter probe cap',
    );

    const h = md.health();
    assert.equal(h.ok, true);
    assert.ok(Array.isArray(h.recentErrors) && h.recentErrors.length >= 2, `expected diagnostics in recentErrors, got: ${JSON.stringify(h)}`);
    assert.ok(
      h.recentErrors.some(e => e.includes('oversized-600k.md') && /frontmatter/i.test(e)),
      `expected oversized frontmatter diagnostic in recentErrors: ${JSON.stringify(h.recentErrors)}`,
    );
    assert.ok(
      h.recentErrors.some(e => e.includes('unclosed-80k.md') && /frontmatter/i.test(e)),
      `expected unclosed frontmatter diagnostic in recentErrors: ${JSON.stringify(h.recentErrors)}`,
    );
    for (const errLine of h.recentErrors) {
      assert.equal(errLine.includes(tmp), false, `diagnostic must not leak raw host directory path: ${errLine}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
