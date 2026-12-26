import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createArchiveViewerServer } from '../lib/server.mjs';

test('repository references require one configured canonical owner/repo and stay inside it', async () => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'repo-ref-'));
  function repo(name) {
    const root = path.join(dir, name);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'notes.md'), '# ' + name);
    return root;
  }
  const main = repo('org/project');
  const other = repo('else/project');
  const roots = [main, other, repo('one/team/tool'), repo('two/team/tool')];
  fs.writeFileSync(path.join(main, '.env'), 'fixture');
  fs.symlinkSync(other, path.join(main, 'link'), 'junction');
  const { server } = createArchiveViewerServer({ disableAutoDiscovery: true, eagerConnect: false,
    workspaceRoots: roots, mdDirs: [repo('discovered/data')], indexDbPath: path.join(dir, 'index.sqlite') });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const get = async ref => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/fs/file?ref=${encodeURIComponent(ref)}`);
      return [r.status, await r.json()];
    };
    const [status, file] = await get('org/project:notes.md');
    assert.equal(status, 200);
    assert.equal(file.content, '# org/project');
    assert.equal(file.path, (fs.realpathSync.native || fs.realpathSync)(path.join(main, 'notes.md')));
    for (const [ref, expected] of [
      ['team/tool:notes.md', 409], ['discovered/data:notes.md', 404], ['unknown/project:notes.md', 404],
      ['org/project:missing', 404], ['org/project:link/notes.md', 403], ['org/project:.env', 403],
      ['org/project:../project/notes.md', 400], ['org/project:/notes.md', 400], ['org/project:C:\\notes.md', 400],
    ]) {
      const [code, body] = await get(ref);
      assert.equal(code, expected, ref);
      assert.equal(body.ok, false);
      assert.ok(body.error && !body.error.includes(dir));
      assert.equal(body.content, undefined);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
