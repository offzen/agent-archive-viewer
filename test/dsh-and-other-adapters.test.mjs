import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDshAdapter } from '../lib/sources/dsh-adapter.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { createClaudeAdapter, createCodexAdapter } from '../lib/sources/claude-codex-adapter.mjs';

function writeMultiFrameZstd(outPath, frame1, frame2) {
  const b1 = execFileSync('zstd', ['-q', '-c'], { input: frame1 });
  const b2 = execFileSync('zstd', ['-q', '-c'], { input: frame2 });
  fs.writeFileSync(outPath, Buffer.concat([b1, b2]));
}

test('DSH Adapter: decodes concatenated multi-frame .v4.jsonl.zstd without truncation', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-dsh-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const sessDir = path.join(tmp, 'cold-vault/sessions/--srv-app--', `session-${sid}`);
  fs.mkdirSync(sessDir, { recursive: true });

  const f1 = JSON.stringify({ version: 4, id: `session-${sid}`, cwd: '/srv/app' }) + '\n';
  const f2 = [
    JSON.stringify({ type: 'user_message', data: { role: 'user', text: 'Check multi-frame zstd decoding' } }),
    JSON.stringify({ type: 'agent_message', data: { role: 'assistant', text: 'Both zstd frames decoded cleanly.' } }),
  ].join('\n') + '\n';
  writeMultiFrameZstd(path.join(sessDir, 'session.v4.jsonl.zstd'), f1, f2);

  const pcDir = path.join(tmp, 'cold-vault/projcache');
  fs.mkdirSync(pcDir, { recursive: true });
  fs.writeFileSync(path.join(pcDir, `session-${sid}.json`), JSON.stringify({ title: 'Multi-Frame Zstd Test', cwd: '/srv/app' }));

  const adapter = createDshAdapter({ root: tmp, catalogTtlMs: 0 });
  assert.equal(adapter.isAvailable(), true);
  assert.equal(adapter.health().coldCount, 1);

  const detail = adapter.getSessionDetail(sid);
  assert.equal(detail.title, 'Multi-Frame Zstd Test');
  assert.equal(detail.messages.length, 2);
  assert.match(detail.messages[1].text, /Both zstd frames decoded cleanly/);
});

test('Markdown, Claude Code, and Codex CLI Adapters: list, search, and detail', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-multi-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Markdown archive directory
  const mdDir = path.join(tmp, 'notes');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(
    path.join(mdDir, '2026-11-26-postmortem.md'),
    '---\ntitle: "TLS Renewal Notes"\nproject: "infra"\n---\n\n# TLS Renewal Notes\n\nDNS-01 token verified.\n',
  );
  const mdAdapter = createMarkdownAdapter({ dirs: [mdDir] });
  assert.equal(mdAdapter.health().count, 1);
  const mdHit = mdAdapter.searchSessions({ q: 'DNS-01' });
  assert.equal(mdHit.items.length, 1);
  assert.equal(mdHit.items[0].title, 'TLS Renewal Notes');
  const mdDetail = mdAdapter.getSessionDetail(mdHit.items[0].id);
  assert.match(mdDetail.messages[0].text, /DNS-01 token verified/);

  // 2. Claude Code JSONL
  const claudeDir = path.join(tmp, 'claude/proj-a');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'cc-12345678.jsonl'),
    [
      JSON.stringify({ type: 'user', sessionId: 'cc-12345678', cwd: mdDir, timestamp: '2026-11-26T01:00:00Z', message: { role: 'user', content: 'Audit nginx config' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'cc-12345678', timestamp: '2026-11-26T01:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Nginx config looks healthy.' }] } }),
    ].join('\n') + '\n',
  );
  const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude') });
  assert.equal(claude.health().count, 1);
  assert.equal(claude.getSessionDetail('cc-12345678').messages.length, 2);

  // 3. Codex CLI JSONL (must skip developer instructions and keep user + assistant)
  const codexDir = path.join(tmp, 'codex/2026/11/26');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'rollout-demo.jsonl'),
    [
      JSON.stringify({ timestamp: '2026-11-26T09:00:00Z', type: 'session_meta', payload: { session_id: 'cx-87654321', cwd: mdDir } }),
      JSON.stringify({ timestamp: '2026-11-26T09:00:01Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'SYSTEM INSTRUCTIONS' }] } }),
      JSON.stringify({ timestamp: '2026-11-26T09:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix unit test flake' }] } }),
      JSON.stringify({ timestamp: '2026-11-26T09:00:05Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed race condition in timer.' }] } }),
    ].join('\n') + '\n',
  );
  const codex = createCodexAdapter({ dir: path.join(tmp, 'codex') });
  assert.equal(codex.health().count, 1);
  const cxDetail = codex.getSessionDetail('cx-87654321');
  assert.equal(cxDetail.messages.length, 2);
  assert.equal(cxDetail.messages[0].role, 'user');
  assert.match(cxDetail.messages[1].text, /Fixed race condition/);
});
