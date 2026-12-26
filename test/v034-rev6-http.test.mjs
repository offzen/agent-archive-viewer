import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArchiveViewerServer } from '../lib/server.mjs';

for (const first of ['search', 'sessions']) test('Rev6 HTTP first ' + first + ' and T3 repair/retirement',
  { skip: process.platform !== 'linux' && 'requires verified Linux fixture filesystem' }, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rev6-http-'));
    const dir = path.join(home, 'private');
    const docs = path.join(home, 'docs');
    const configPath = path.join(home, 'config.json');
    const indexDbPath = path.join(dir, 'secret-name.sqlite');
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o755);
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'seed.md'), '# One\n\nRev6SearchToken793\n');
    fs.writeFileSync(configPath, JSON.stringify({
      host: '127.0.0.1', port: 0, disableAutoDiscovery: true, workspaceRoots: [],
      indexDbPath, sources: { markdown: { dirs: [docs] } },
    }));
    const ctx = createArchiveViewerServer({ configPath, eagerConnect: false });
    t.after(async () => {
      await new Promise(resolve => ctx.server.close(resolve));
      fs.rmSync(home, { recursive: true, force: true });
    });
    await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
    t.diagnostic('Rev6 loopback port ' + ctx.server.address().port);
    async function get(route) {
      const r = await fetch('http://127.0.0.1:' + ctx.server.address().port + '/api/' + route,
        { signal: AbortSignal.timeout(3000) });
      assert.equal(r.status, 200);
      return r.json();
    }
    for (const phase of ['initial', 'repair', 'retire']) {
      const active = phase === 'repair';
      if (phase !== 'initial') {
        fs.chmodSync(dir, active ? 0o700 : 0o755);
        await ctx.reloadRuntime();
      }
      for (const route of first === 'search' ? ['search', 'sessions'] : ['sessions', 'search']) {
        const cross = route === 'search';
        const body = await get((cross ? 'search' : 'sources/markdown/sessions') + '?q=Rev6SearchToken793');
        const result = cross ? body.results.find(x => x.source === 'markdown') : body;
        assert.equal(cross ? result.count : result.total, 1);
        assert.equal(result.engine, active ? 'local-fts5' : 'scan');
      }
      if (phase === 'initial') assert.deepEqual(fs.readdirSync(dir), []);
      const { localIndex: s } = await get('health');
      assert.equal(s.enabled, true);
      assert.equal(s.available, active);
      assert.equal(s.mode, active ? 'enabled' : 'disabled');
      assert.equal(s.trust, active ? 'verified' : 'unverified');
      assert.equal(typeof s.statisticsAvailable, 'boolean');
      assert.ok(s.workers && s.sources);
      const encoded = JSON.stringify(s);
      assert.ok(!encoded.includes(home));
      assert.doesNotMatch(encoded, /secret-name\.sqlite|"(path|component|fix|dbPath)":/);
    }
  });
