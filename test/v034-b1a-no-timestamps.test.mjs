// v0.3.4 B1a contract (AUD-034-06): `--no-timestamps` / `timestamps=0` exports
// carry no time values, including frontmatter. Written by the primary model; protected path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderSessionMarkdown } from '../lib/core/export.mjs';
import { splitTranscriptMessages } from '../lib/sources/markdown-adapter.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

const BIN = fileURLToPath(new URL('../bin/archive-viewer.mjs', import.meta.url));

const detail = {
  source: 't3',
  id: 'b1a-session-0001',
  title: 'B1a Session',
  group: 'g',
  workspace: '/work/b1a',
  createdAt: '2026-11-30T10:00:00Z',
  updatedAt: '2026-11-30T10:15:00Z',
  messages: [
    { role: 'user', createdAt: '2026-11-30T10:05:00Z', text: 'B1aUserCanary' },
    { role: 'assistant', createdAt: '2026-11-30T10:10:00Z', text: 'B1aAssistantCanary' },
  ],
};

const TIME_KEYS = /^(created_at|updated_at|exported_at)\s*:/m;
const ANY_TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\bUTC\b/;

function frontmatterOf(md) {
  const m = md.match(/^---\n([\s\S]*?)\n---\n/);
  return m ? m[1] : null;
}

function assertNoTimes(md, label) {
  const fm = frontmatterOf(md);
  assert.ok(fm !== null, `${label}: frontmatter must still be present`);
  assert.doesNotMatch(fm, TIME_KEYS, `${label}: frontmatter must not carry time keys`);
  assert.doesNotMatch(md, ANY_TIME, `${label}: output must not contain any time value`);
  assert.match(fm, /^source: "/m, `${label}: source kept`);
  assert.match(fm, /^session_id: "/m, `${label}: session_id kept for re-index recognition`);
  assert.match(fm, /^message_count: \d+$/m, `${label}: message_count kept`);
  assert.match(md, /B1aUserCanary/);
  assert.match(md, /B1aAssistantCanary/);
}

test('B1a.1: renderer omits created_at / updated_at / exported_at and is deterministic without timestamps', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-01T00:00:00Z') });
  const first = renderSessionMarkdown(detail, { includeTimestamps: false });
  t.mock.timers.tick(3_600_000);
  const second = renderSessionMarkdown(detail, { includeTimestamps: false });
  assertNoTimes(first, 'unit');
  assert.equal(first, second, 'timestamp-free export must not depend on the export time');

  const withTimes = renderSessionMarkdown(detail);
  const fm = frontmatterOf(withTimes);
  assert.match(fm, /^created_at: "2026-11-30T10:00:00Z"$/m, 'default keeps created_at');
  assert.match(fm, /^updated_at: "2026-11-30T10:15:00Z"$/m, 'default keeps updated_at');
  assert.match(fm, /^exported_at: "2030-01-01T01:00:00Z"$/m, 'default keeps exported_at');

  const bare = renderSessionMarkdown(detail, { includeTimestamps: false, includeFrontmatter: false });
  assert.doesNotMatch(bare, /^---\n/);
  assert.doesNotMatch(bare, ANY_TIME);
});

test('B1a.2: a timestamp-free export is still recognized as an exported transcript on re-index', () => {
  const md = renderSessionMarkdown(detail, { includeTimestamps: false });
  const fm = frontmatterOf(md);
  const meta = Object.fromEntries(fm.split('\n').map(l => {
    const i = l.indexOf(':');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^"|"$/g, '')];
  }));
  const body = md.slice(md.indexOf('\n---\n') + 5);
  const msgs = splitTranscriptMessages(body, meta);
  assert.deepEqual(msgs.map(m => m.role), ['user', 'assistant'], 'banner must not become a preamble message');
});

test('B1a.3: HTTP export.md?timestamps=0 and CLI export --no-timestamps write no time values', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-b1a-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const archive = path.join(tmp, 'archive');
  fs.mkdirSync(archive);
  fs.writeFileSync(
    path.join(archive, 'session.md'),
    '---\ncreated_at: "2026-11-30T10:00:00Z"\nupdated_at: "2026-11-30T10:15:00Z"\n---\n# B1a\n\n## user (2026-11-30T10:05:00Z)\nB1aUserCanary\n\n## assistant (2026-11-30T10:10:00Z)\nB1aAssistantCanary\n',
  );
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    onlySources: ['markdown'],
    indexDbPath: path.join(tmp, 'index.sqlite'),
    sources: { markdown: { dirs: [archive] } },
  }));

  const ctx = createArchiveViewerServer({ eagerConnect: false, configPath: cfgPath });
  await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
  let sid;
  try {
    const base = `http://127.0.0.1:${ctx.server.address().port}`;
    const list = await fetch(`${base}/api/sources/markdown/sessions?limit=5`).then(r => r.json());
    assert.equal(list.ok, true);
    sid = list.items[0].id;
    const res = await fetch(`${base}/api/sources/markdown/sessions/${encodeURIComponent(sid)}/export.md?timestamps=0`);
    assert.equal(res.status, 200);
    assertNoTimes(await res.text(), 'http');
  } finally {
    await new Promise(r => ctx.server.close(r));
  }

  const out = path.join(tmp, 'out.md');
  const run = spawnSync(process.execPath, [BIN, 'export', 'markdown', sid, '-o', out, '--no-timestamps', '--config', cfgPath], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(run.status, 0, `cli export failed: ${run.stderr}`);
  assertNoTimes(fs.readFileSync(out, 'utf8'), 'cli');
});
