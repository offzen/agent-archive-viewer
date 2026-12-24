import test from 'node:test';
import assert from 'node:assert/strict';
import { createArchiveViewerServer } from '../lib/server.mjs';

async function withServer(options, fn) {
  const { server, registry } = createArchiveViewerServer({ host: '127.0.0.1', port: 0, noAutoDiscover: true, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await fn(`http://127.0.0.1:${server.address().port}`, registry); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test('v034 unified health never calls injected stats and preserves worker schema', async () => {
  let statsCalls = 0;
  await withServer({ localIndex: { stats() { statsCalls += 1; throw new Error('stats must not run'); } } }, async base => {
    const body = await (await fetch(`${base}/api/health`)).json();
    assert.equal(body.localIndex.healthUnknown, true);
    assert.equal(body.localIndex.available, false);
    assert.equal(body.localIndex.mode, 'disabled');
    assert.equal(body.localIndex.trust, 'unverified');
    assert.equal(body.localIndex.statisticsAvailable, false);
    assert.ok(body.localIndex.workers);
    assert.deepEqual(body.localIndex.sources, {});
  });
  assert.equal(statsCalls, 0);
});

test('v034 unified health does not execute injected stats or peekStats getters', async () => {
  let statsGetterCalls = 0;
  let peekStatsGetterCalls = 0;
  const localIndex = {};
  Object.defineProperty(localIndex, 'stats', { enumerable: true, get() { statsGetterCalls += 1; return () => ({ available: true }); } });
  Object.defineProperty(localIndex, 'peekStats', { enumerable: true, get() { peekStatsGetterCalls += 1; return () => ({ available: true }); } });
  await withServer({ localIndex }, async base => {
    const body = await (await fetch(`${base}/api/health`)).json();
    assert.equal(body.localIndex.healthUnknown, true);
    assert.equal(body.localIndex.available, false);
  });
  assert.equal(statsGetterCalls, 0);
  assert.equal(peekStatsGetterCalls, 0);
});

test('v034 unified health projects injected peekStats through a safe descriptor allowlist', async () => {
  const stats = {
    opened: true, available: true, indexedDocs: 4, fts5Supported: true,
    lastSyncAt: '2026-12-15T10:00:00.000Z',
    degradedReason: '/private/home/token=SECRET_SHOULD_NOT_ESCAPE',
    sources: { markdown: { synced: 2, deleted: 0, skipped: 1, total: 3, lastSyncAt: '2026-12-15T10:00:00.000Z', recentErrors: ['raw secret'] }, evil: { recentErrors: ['escape'] } },
    unknown: 'omit', toJSON() { throw new Error('toJSON must not run'); },
  };
  await withServer({ localIndex: { peekStats: () => stats, stats() { throw new Error('stats must not run'); } } }, async base => {
    const text = await (await fetch(`${base}/api/health`)).text();
    const body = JSON.parse(text);
    assert.equal(body.localIndex.mode, 'enabled');
    assert.equal(body.localIndex.trust, 'verified');
    assert.equal(body.localIndex.indexedDocs, 4);
    assert.equal(body.localIndex.degradedReason, 'Local index unavailable');
    assert.deepEqual(body.localIndex.sources, { markdown: { synced: 2, deleted: 0, skipped: 1, total: 3, lastSyncAt: '2026-12-15T10:00:00.000Z', recentErrors: ['Index entry could not be processed'] } });
    for (const forbidden of ['SECRET_SHOULD_NOT_ESCAPE', '/private/home', 'raw secret', 'escape', 'evil', 'omit']) assert.equal(text.includes(forbidden), false, `leaked ${forbidden}`);
  });
});

test('v034 unified search projects injected diagnostics after async resolution', async () => {
  const secret = 'ASYNC_DIAGNOSTIC_SECRET';
  await withServer({ localIndex: { peekStats: () => ({ available: false, degradedReason: secret }), syncSource: () => ({ available: false }) } }, async (base, registry) => {
    registry.adapters.set('custom', { id: 'custom', label: 'Custom', capabilities: {}, async searchSessions() { await new Promise(resolve => setTimeout(resolve, 1)); return { items: [], total: 0, indexFallback: 1, degradedReason: secret, toJSON() { return { degradedReason: `${secret}-serializer` }; } }; } });
    const text = await (await fetch(`${base}/api/search?q=probe`)).text();
    const body = JSON.parse(text);
    const result = body.results.find(item => item.source === 'custom');
    assert.equal(result.indexFallback, true);
    assert.equal(result.degradedReason, 'Local index reports degraded status');
    assert.equal(text.includes(secret), false);
    assert.equal(text.includes(`${secret}-serializer`), false);
  });
});
