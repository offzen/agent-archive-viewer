import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { resolveCanonicalPath } from '../lib/core/fs-browser.mjs';

test('workspace filter joins sources by full path before paging, including indexed search', async t => {
  const dir = resolveCanonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-')));
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir);
  const mdDirs = ['one', 'two'].map((name, i) => {
    const cwd = path.join(dir, name, 'project');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'note.md'), '# workspaceprobe ' + name);
    const file = path.join(codexDir, name + '.jsonl');
    fs.writeFileSync(file, [
      { type: 'session_meta', payload: { id: name, cwd } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'workspaceprobe ' + name } },
    ].map(row => JSON.stringify(row)).join('\n'));
    fs.utimesSync(file, 1700000000, 1700000000 + i);
    return cwd;
  });
  const { server } = createArchiveViewerServer({ disableAutoDiscovery: true, codexDir, mdDirs,
    indexDbPath: path.join(dir, 'index.sqlite'), eagerConnect: false });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const query = async params => (await fetch('http://127.0.0.1:' + server.address().port + '/api/search?' + params)).json();
  const all = await query('limit=1&workspaces=1');
  assert.equal(all.workspaces?.length, 2);
  assert.notEqual(all.workspaces[0].id, all.workspaces[1].id);
  const selected = all.workspaces.find(w => w.label === mdDirs[0]);
  assert.ok(selected);
  for (const q of ['', 'workspaceprobe']) {
    const data = await query('limit=1&workspace=' + selected.id + '&q=' + q);
    assert.equal(data.totalHits, 2);
    assert.deepEqual(data.results.map(r => r.total), [1, 1]);
    assert.equal(data.results.find(r => r.source === 'codex').items[0].id, 'one');
  }
  assert.equal((await query('workspace=missing')).totalHits, 0);
  assert.equal((await query('')).totalHits, 4);
});
