import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeAdapter, createCodexAdapter } from '../lib/sources/claude-codex-adapter.mjs';

for (const [factory, prefix] of [[createClaudeAdapter, 'claude --resume'], [createCodexAdapter, 'codex resume']]) {
  test(prefix + ' requires native metadata even if the filename is a UUID', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const uuid = '01912345-1234-7123-8123-123456789abc';
    for (const id of [uuid, undefined, '--help', 'bad;echo']) {
      const rows = factory === createClaudeAdapter
        ? [{ sessionId: id, type: 'user', message: { role: 'user', content: 'hello' } }]
        : [{ type: 'session_meta', payload: { id } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: 'hello' } }];
      fs.writeFileSync(path.join(dir, uuid + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
      const detail = factory({ dir }).getSessionDetail(id ?? uuid);
      assert.ok(detail);
      assert.equal(detail.resumeCommand, id === uuid ? prefix + ' ' + uuid : undefined);
    }
  });
}
