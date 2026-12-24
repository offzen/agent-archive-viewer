import test from 'node:test';
import assert from 'node:assert/strict';
import { scenarios, verifyTrace } from './helpers/rev6-matrix.mjs';

const digest = 'a'.repeat(64);
function check(id, events, extra = {}) {
  verifyTrace(id, { events, sourceBefore: digest, sourceAfter: digest,
    treeBefore: digest, treeAfter: digest, ...extra });
}
function rejects(fn) { assert.throws(fn, { code: 'ERR_ASSERTION' }); }

// Independent examples. No application switches or fixture shortcuts in real entry tests.
const controls = {
  'E1.http/custom/T1a': 'enter refuse-T1a unchanged scan-hit',
  'M1.vacuum/custom/T1h': 'enter refuse-T1h unchanged exit3',
  'worker/T3a/live': 'enter rewalk refuse stop invalidate quiesce close pending-R1 ignore-stale scan-hit repair-R1 old-and-current-protections serialize verify-token remove-own unlock',
  'worker/error/close-failure': 'stop invalidate quiesce close-error fence retain block-maintenance',
  'heal/timeout': 'lease corruption-confirmed stop invalidate quiesce close serialize verify-binding verify-lease reserve surrender-own unlock timeout serialize verify-owner release-barrier unlock unchanged-data scan-hit',
  'publish/reread-match': 'serialize reserve unlock drain revalidate link-exclusive unlink-temp init-open commit validate close publish-v4-no-replace fail-reread-match verify-new invalidate remove-own-main serialize verify-owner release-barrier unlock scan-hit',
  'B/clean/0700': 'signed-writer observed-clean raw protections physical objects bounded-read refuse-legacy unchanged scan-hit',
  'B/interrupted/0755': 'signed-writer observed-interrupted raw protections physical objects bounded-read refuse-legacy unchanged scan-hit',
  'A-L1/E6-abort/main': 'peer-transaction identity-main held-before held-during held-after peer-close acquired',
  'A-L1/E6-abort/shm': 'peer-transaction identity-shm held-before held-during held-after peer-close acquired',
};
for (const [id, text] of Object.entries(controls)) test('stub and forbidden effects ' + id, () => {
  const events = text.split(' ');
  check(id, events);
  for (const event of ['raw-open', 'probe-R', 'unlink', 'chmod700', 'accept-stale', 'reuse-v3'])
    rejects(() => check(id, events.toSpliced(1, 0, event)));
  rejects(() => check(id, events, { sourceAfter: 'b'.repeat(64) }));
  if (events.includes('unchanged')) rejects(() => check(id, events, { treeAfter: 'b'.repeat(64) }));
});

test('trace matcher rejects omissions, wrong order and unknown entries', () => {
  rejects(() => check('unknown', []));
  for (const [id, events] of scenarios) {
    check(id, [...events]);
    rejects(() => check(id, events.slice(1)));
    if (events.length > 1) rejects(() => check(id, events.toReversed()));
  }
});

test('wrong conversion, premature publication and independent lock loss', () => {
  for (const [id, before, wrong] of [
    ['heal/timeout', 'reserve surrender-own', 'surrender-own reserve'],
    ['publish/reread-match', 'close publish-v4-no-replace', 'publish-v4-no-replace close'],
    ['worker/T3a/live', 'pending-R1', 'cleanup-R2'],
    ['A-L1/E6-abort/main', 'held-during', 'acquired'],
    ['A-L1/E6-abort/shm', 'held-during', 'acquired'],
  ]) rejects(() => check(id, controls[id].replace(before, wrong).split(' ')));
});

// Typed inventory of reviewed call sites, not a parser or proof of unobserved aliases.
function classify(target, op) {
  const allowed = {
    main: ['lstat', 'sqlite-wrapper'], sidecar: ['lstat'], marker: ['checked-read', 'exclusive-publish'],
    holder: ['checked-read', 'exclusive-create', 'verified-unlink'], temp: ['private-create', 'exclusive-link'],
    identity: ['geteuid'], memory: ['sqlite'],
  };
  assert.ok(allowed[target]?.includes(op), target + '/' + op);
}
test('A-L2a/b/c operation classes and M6', () => {
  for (const target of ['main', 'sidecar']) {
    classify(target, 'lstat');
    for (const op of ['sqlite', 'pinFd', 'open', 'readFile', 'writeFile', 'promises.open',
      'promises.readFile', 'createReadStream', 'createWriteStream']) rejects(() => classify(target, op));
  }
  classify('main', 'sqlite-wrapper');
  classify('memory', 'sqlite');
  classify('marker', 'checked-read');
  classify('holder', 'exclusive-create');
  classify('temp', 'exclusive-link');
  classify('identity', 'geteuid');
  rejects(() => classify('identity', 'getuid'));
});

function health(snapshot, forbidden) {
  assert.equal(typeof snapshot.enabled, 'boolean');
  assert.equal(typeof snapshot.available, 'boolean');
  assert.equal(typeof snapshot.statisticsAvailable, 'boolean');
  assert.equal(typeof snapshot.fts5Supported, 'boolean');
  assert.equal(snapshot.mode, snapshot.available ? 'enabled' : 'disabled');
  assert.ok(['verified', 'unverified'].includes(snapshot.trust));
  if (snapshot.available) assert.ok(snapshot.enabled && snapshot.trust === 'verified');
  if (snapshot.workers.degraded > 0) assert.equal(snapshot.available, false);
  assert.ok(Number.isInteger(snapshot.indexedDocs));
  assert.ok(snapshot.lastSyncAt === null || typeof snapshot.lastSyncAt === 'string');
  assert.ok(snapshot.sources && snapshot.workers);
  function visit(o) {
    if (typeof o === 'string') {
      for (const token of forbidden) assert.ok(!o.includes(token), 'private diagnostic');
    } else if (o && typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        assert.ok(!['component', 'fix', 'dbPath', 'path'].includes(k));
        visit(k);
        visit(v);
      }
    }
  }
  visit(snapshot);
}
test('cached health rejects stale availability and nested diagnostics', () => {
  const hidden = ['/fixture', 'index.sqlite', 'private-error'];
  const snapshot = { enabled: true, available: false, mode: 'disabled', trust: 'unverified',
    statisticsAvailable: false, indexedDocs: 0, lastSyncAt: null, fts5Supported: true,
    workers: { degraded: 1 }, sources: {}, degradedReason: 'path-not-trusted' };
  health(snapshot, hidden);
  for (const bad of [{ fix: null }, { component: 'x' }, { workers: { degraded: 1, reason: hidden[0] } },
    { lastRecovery: [{ reason: hidden[1] }] }, { degradedReason: hidden[2] },
    { available: true, mode: 'enabled', trust: 'verified' }])
    rejects(() => health({ ...snapshot, ...bad }, hidden));
});
