// Canonical projection of externally observed effects, never an implementation event API.
// Keep every attempted derived operation (including failures) and repeated effects.
// Each label denotes one verified observation defined by §§10,12,13, not a product assertion.
import assert from 'node:assert/strict';

export const scenarios = new Map();
function row(id, sequence) {
  assert.ok(!scenarios.has(id), id);
  scenarios.set(id, sequence.trim().split(/\s+/));
}
const gate = 'raw protections physical objects';
const lease = 'intent serialize recheck grant unlock';
const release = 'close cleanup-R1 serialize verify-token remove-own unlock';
const owner = 'serialize reserve unlock drain revalidate';
const finish = 'serialize verify-owner release-barrier unlock';
const publish = 'link-exclusive unlink-temp init-open commit validate close publish-v4-no-replace reread-match';
const handoff = 'serialize grant verify-owner release-barrier unlock revalidate reopen-once';
const retire = 'stop invalidate quiesce close';
const convert = retire + ' serialize verify-binding verify-lease reserve surrender-own unlock';
const consume = lease + ' completed-match probe-R open-R';
const entries = {
  'E1.http': 'indexed-hit', 'E1.sessions': 'indexed-hit', 'E2.probe': 'verified',
  'E3.status': 'metadata-only', 'E4.drop': 'invalidate remove-data remove-marker-if-present',
  'E4.rebuild': 'invalidate remove-data', 'E5.reindex': 'invalidate remove-data',
  'E6.heal': 'corruption-confirmed', 'E7.reload': 'signature reuse-check',
  'E8.create': 'init', 'E9.marker': 'verified', 'M1.vacuum': 'vacuum',
  'M2.prevalidate': 'schema', 'M3.cleanup': 'cleanup', 'M7.search': 'indexed-hit',
  'M7.serve': 'indexed-hit cached-health', 'M7.doctor': 'json',
  'source.detail': 'lookupCandidatePaths', 'source.capabilities': 'capabilities',
  'source.truncated': 'isSessionTruncated', stats: 'persisted-count-time',
};
const refusal = 'T1a T1b T1c T1d T1e T1f T1g T1h T1i T1j T1k T1l T1m T1n T1o T1p T1q T1r root1757 unknown-fs W1 W2 W3 W4 W5 W6';
for (const [entry, action] of Object.entries(entries)) {
  const maintenance = /^(E4|E5|M1|M2)/.test(entry);
  const outcome = maintenance ? 'exit3' : entry === 'E3.status' ? 'disabled exit0'
    : entry === 'M7.doctor' ? 'warning exit0' : entry === 'M3.cleanup' ? 'retain'
    : ['source.capabilities', 'source.truncated', 'stats', 'E2.probe', 'E9.marker'].includes(entry)
      ? 'unavailable' : 'scan-hit';
  for (const location of ['default', 'custom']) {
    const id = entry + '/' + location;
    for (const fault of refusal.split(' ')) {
      // A wide, owned default leaf may tighten on initialization. T1a/b are custom cases.
      if (location === 'default' && ['T1a', 'T1b'].includes(fault)) continue;
      row(id + '/' + fault, 'enter refuse-' + fault + ' unchanged ' + outcome);
    }
    let use = 'marker ' + consume + ' ' + action + ' ' + release;
    if (maintenance) {
      const replacement = entry === 'E4.rebuild' || entry === 'E5.reindex';
      use = 'marker ' + owner + ' completed-match owner-probe close ' +
        (entry === 'M1.vacuum' ? 'owner-open vacuum close' : entry === 'M2.prevalidate' ? '' :
          action + (replacement ? ' ' + publish : '')) + ' ' + finish + ' exit0';
    }
    if (entry === 'E2.probe') use = 'marker ' + lease + ' completed-match probe-R verified ' + release;
    if (entry === 'E3.status') use = 'marker metadata-only exit0';
    if (entry === 'M3.cleanup') use = 'serialize verify-token remove-own unlock';
    if (entry === 'E8.create') use = 'absent ' + owner + ' ' + publish + ' ' + handoff;
    if (entry === 'E7.reload') use = 'marker signature isAvailable prime reuse-check reuse';
    if (entry === 'E6.heal') use = 'marker ' + consume + ' corruption-confirmed ' + convert +
      ' drain revalidate invalidate remove-data ' + publish + ' ' + handoff;
    row(id + '/admit', 'enter ' + gate + ' ' + use);
  }
}
for (const via of ['options', 'cli', 'env', 'file']) for (const caller of ['main', 'worker', 'reload']) {
  for (const bad of ['empty', 'memory', 'relative', 'dot', 'link-dotdot', 'home-link-dotdot',
    'trailing', 'target-dot', 'link17', 'final-link', 'protected-inode', 'protected-sidecar', 'unknown-protection'])
    row([via, caller, bad].join('/'), 'raw-intact refuse unchanged scan-hit');
  row(via + '/' + caller + '/off', 'disabled scan-hit');
  row(via + '/' + caller + '/home', 'raw-intact substitute-prefix ' + gate + ' marker ' + consume + ' indexed-hit');
}
for (const object of ['main', 'wal', 'shm', 'journal', 'marker', 'lease-dir', 'holder']) {
  for (const defect of ['foreign', 'wrong-type', 'symlink', 'wide', 'special', 'stat-error',
    ...(object === 'lease-dir' ? [] : ['hardlink'])])
    row(object + '/' + defect, 'metadata refuse unchanged scan-hit');
}
for (const defect of ['duplicate-key', 'unknown-key', 'over-bound', 'wrong-base', 'number-id',
  'rounded-id', 'leading-zero', 'stale-inode', 'incomplete', 'bad-magic', 'read-error', 'malformed'])
  row('marker/' + defect, gate + ' bounded-read refuse unchanged scan-hit');
row('holder/read-error', 'metadata checked-read error retain block-maintenance');
row('lease-dir/read-error', 'metadata enumerate-error retain block-maintenance');
for (const source of ['detail', 'capabilities', 'truncated'])
  row('source/' + source + '/reuse', 'rewalk protected-change refuse ' + retire + ' retain fallback');
for (const state of ['missing-marker', 'orphan-wal', 'orphan-shm', 'orphan-journal', 'unresolved'])
  row('partial/' + state, gate + ' retain unchanged scan-hit');
for (const variant of ['T2a', 'T2d', 'T2e', 'T2f', 'link16', 'root1777', 'ancestor-setgid'])
  row(variant, gate + ' marker ' + consume + ' indexed-hit');
row('T2b', gate + ' marker chmod700 lstat700 ' + consume + ' indexed-hit');
row('T2c', 'prefix mkdir700 lstat700 mkdir700 lstat700 ' + owner + ' ' + publish + ' ' + handoff);
row('sticky/missing', 'prefix mkdir700 lstat700 statfs ' + owner + ' ' + publish + ' ' + handoff);
row('sticky/race', 'prefix EEXIST restart competitor-refused unchanged scan-hit');
row('mkdir/wrong', 'prefix mkdir700 lstat-fail report-residue scan-hit');
row('tighten/later-failure', gate + ' absent chmod700 lstat700 failure retain700 scan-hit');
for (const code of ['EPERM', 'ENOTSUP'])
  row('T1s/' + code, gate + ' absent ' + owner + ' temp ' + code + ' remove-own-temp ' + finish + ' scan-hit');
for (const command of ['drop', 'vacuum', 'rebuild', 'reindex']) {
  row(command + '/missing', gate + ' absent ' + (command === 'drop' ? 'exit0' : command === 'vacuum'
    ? 'exit3' : owner + ' ' + publish + ' ' + finish + ' exit0'));
  row(command + '/partial', gate + ' retain exit3');
  row(command + '/busy', gate + ' marker serialize reserve unlock timeout ' + finish + ' unchanged-data exit3');
  row(command + '/failure', gate + ' marker ' + owner + ' owner-probe error close ' + finish + ' exit1');
}
for (const helper of ['M4.directory', 'M5.path', 'M5.forged', 'M5.stale', 'M5.wrong-purpose'])
  row(helper, 'no-access unchanged');
for (const actor of ['main', 'worker']) {
  for (const reason of ['T3a', 'protected-change', 'same-inode-drift', 'R1-to-R2']) {
    row(actor + '/' + reason + '/lazy', 'enter rewalk refuse invalidate scan-hit');
    row(actor + '/' + reason + '/live', 'enter rewalk refuse ' + retire +
      ' pending-R1 ignore-stale scan-hit repair-R1 old-and-current-protections serialize verify-token remove-own unlock');
  }
  row(actor + '/T3b', 'repair rewalk cleanup-R1 ' + gate + ' marker ' + consume + ' indexed-hit');
  for (const event of ['shutdown', 'finally', 'retire', 'normal-exit', 'error', 'retry', 'terminal']) {
    const tail = event === 'retry' ? ' rewalk ' + gate + ' marker ' + consume :
      event === 'terminal' ? ' wait-explicit' : '';
    row(actor + '/' + event, 'stop invalidate quiesce ' + release + tail);
    row(actor + '/' + event + '/unsafe', retire + ' pending-R1 retain');
    row(actor + '/' + event + '/close-failure', 'stop invalidate quiesce close-error fence retain block-maintenance');
  }
  for (const phase of ['intent', 'grant', 'use', 'owner']) {
    row(actor + '/lost/' + phase, 'record-' + phase + ' teardown-proven rewalk serialize exact-generation exact-identity remove-own unlock');
    row(actor + '/uncertain/' + phase, 'record-' + phase + ' teardown-unknown retain block-maintenance');
  }
}
for (const reason of ['successor', 'mixed-protocol', 'unknown-liveness', 'unknown-incarnation',
  'changed-directory', 'token-mismatch', 'live-same-pid', 'terminate-rejected', 'holder-inode-changed'])
  row('cleanup/' + reason, 'pending rewalk serialize retain unlock');
row('cleanup/gone', 'teardown-proven rewalk serialize absent unlock done');
row('cleanup/race', 'serialize dead-incarnation verify-token reclaim install-winner unlock serialize loser-retain unlock');
for (const kind of ['cold', 'heal']) {
  const start = kind === 'heal' ? 'lease corruption-confirmed ' : 'lease absence-confirmed ';
  const transition = start + convert;
  const action = kind === 'heal' ? 'invalidate remove-data ' : '';
  for (const peers of ['empty', 'peer-release']) row(kind + '/' + peers,
    transition + ' ' + peers + ' drain revalidate ' + action + publish + ' ' + handoff + ' indexed-hit');
  row(kind + '/loser', start + retire + ' serialize other-owner verify-lease surrender-own unlock scan-hit');
  row(kind + '/conversion-fault', start + retire + ' serialize reserve fault verify-owner unwind unlock retain-lease scan-hit');
  for (const fault of ['timeout', 'changed-binding', 'lost-protection', 'lost-trust', 'identity-change'])
    row(kind + '/' + fault, transition + (fault === 'timeout' ? ' timeout ' : ' drain ' + fault + ' ') +
      (fault === 'lost-trust' || fault === 'lost-protection' ? 'pending-owner' : finish) + ' unchanged-data scan-hit');
  row(kind + '/failed-reopen', transition + ' drain revalidate ' + action + publish + ' ' + handoff +
    ' error ' + release + ' scan-hit independent-retry rewalk ' + consume);
}
for (const reason of ['BUSY', 'permission', 'IO', 'foreign-schema', 'no-proof', 'unknown-exclusion'])
  row('heal/refuse/' + reason, 'identify-' + reason + ' unchanged-data scan-hit');
for (const phase of ['drain', 'action', 'commit', 'close', 'rollback', 'handoff'])
  for (const peer of ['same-pid-worker', 'external'])
    row('barrier/' + phase + '/' + peer, 'owner pause-' + phase + ' deny-grant deny-open resume');
for (const point of ['link-exclusive', 'unlink-temp', 'init-open', 'commit', 'validate', 'close',
  'publish-v4-no-replace', 'reread-match']) {
  const steps = publish.split(' ');
  const n = steps.indexOf(point);
  const prefix = owner + ' ' + steps.slice(0, n).join(' ') + ' fail-' + point + ' ';
  const close = n > 2 && n <= 4 ? 'close ' : '';
  const rollback = n === 0 ? 'remove-own-temp' : n === 7 ? 'invalidate remove-own-main' :
    n === 1 ? 'remove-own-temp remove-own-main' : 'remove-own-main';
  row('publish/' + point, prefix + (point === 'close' ? 'fence retain block-maintenance' :
    close + 'verify-new ' + rollback + ' ' + finish) + ' scan-hit');
  if (n > 0) row('unsafe/' + point, prefix + close + 'retain report-residue scan-hit');
}
row('handoff/failed', owner + ' ' + publish + ' lease-error preserve-v4 ' + finish + ' scan-hit');
for (const actor of ['main', 'worker']) {
  row('restart/' + actor + '/residue', 'reclaim rewalk incomplete retain scan-hit');
  row('restart/' + actor + '/empty', 'reclaim rewalk absent ' + owner + ' ' + publish + ' ' + handoff);
}
for (const entry of ['E1', 'E2', 'E3', 'E7', 'E6-abort', 'E6-identify'])
  for (const layer of ['main', 'shm']) row('A-L1/' + entry + '/' + layer,
    'peer-transaction identity-' + layer + ' held-before held-during held-after peer-close acquired');
for (const stage of ['first', 'worker-failure', 'reload', 'recovery'])
  row('health/' + stage, 'refresh cached-only public-codes');
row('worker/replaced', 'register-old terminate-proven register-new rewalk serialize exact-old remove-old preserve-new unlock ignore-stale');
row('maintenance/retry', 'failed-recovery close verify-token release-own rewalk reserve drain revalidate action close release-own');
row('B/status-wide', 'observed-0755 refuse-path unchanged exit0');
row('B/status-private', 'observed-0700 bounded-read refuse-legacy unchanged exit0');
row('B/unsafe-ancestor', 'root0775 refuse unchanged scan-hit');
row('B/unsafe-object', 'metadata refuse unchanged scan-hit');
row('peekStats', 'cached-only');
row('doctor/strict', 'configured scan-only json exit1');
row('doctor/off', 'disabled json exit0');
for (const state of ['clean', 'interrupted']) for (const mode of ['0700', '0755'])
  row('B/' + state + '/' + mode, 'signed-writer observed-' + state + ' ' + gate +
    ' bounded-read refuse-legacy unchanged scan-hit');
row('B/switch', 'independent-clean-path space-time scan-hit verified-v4 row-query-parity unchanged-source unchanged-old quiesce switch readmit main-indexed worker-indexed');
for (const when of ['before', 'after']) row('B/failure-' + when, 'failure-' + when + ' restore-scan unchanged-old report-residue');

export function verifyTrace(id, observed) {
  assert.ok(scenarios.has(id), 'unknown scenario');
  assert.deepEqual(observed.events, scenarios.get(id), id);
  assert.equal(observed.sourceBefore, observed.sourceAfter, 'source changed');
  assert.match(observed.sourceBefore, /^[a-f0-9]{64}$/);
  if (observed.events.includes('unchanged')) {
    assert.match(observed.treeBefore, /^[a-f0-9]{64}$/);
    assert.equal(observed.treeBefore, observed.treeAfter, 'tree changed');
  }
}
