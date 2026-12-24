import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';

// Bounded checks on the baseline module. Review the complete classified inventory
// separately when production helpers move. This intentionally does not parse JS.
function boundary(source) {
  const lines = source.split('\n').map(s => s.trim()).filter(s => !s.startsWith('//') && !s.startsWith('*'));
  const derived = lines.filter(s => /new\s+DatabaseSync\s*\(/.test(s) && !/DatabaseSync\(\s*['"]:memory:['"]/.test(s));
  assert.equal(derived.length, 1, 'one derived constructor');
  for (const line of lines) {
    assert.doesNotMatch(line, /process\.getuid\s*\(|\bpinFd\b|export function ensurePrivateIndexDir/);
    assert.doesNotMatch(line, /fs\.(?:promises\.)?(?:open|readFile|writeFile|createReadStream|createWriteStream)(?:Sync)?\(\s*(?:absTarget|effectiveDbPath|dbPath|walPath|shmPath|journalPath)\b/);
  }
}
test('bounded static controls distinguish checked control files from target access', () => {
  const stub = "new DatabaseSync(dbPath);\nnew DatabaseSync(':memory:');\nfs.readFileSync(marker);\nfs.openSync(holder);\nfs.writeFileSync(temp);\nprocess.geteuid();";
  boundary(stub);
  for (const call of ['new DatabaseSync(other)', 'process.getuid()', 'fs.openSync(dbPath)',
    'fs.promises.open(walPath)', 'fs.createReadStream(shmPath)', 'fs.writeFileSync(journalPath)',
    'fs.readFile(absTarget)', 'fs.createWriteStream(effectiveDbPath)'])
    assert.throws(() => boundary(stub + '\n' + call), { code: 'ERR_ASSERTION' });
});
test('A-L2 and M4/M6 real local-index boundary', () => {
  boundary(fs.readFileSync(new URL('../lib/core/local-index.mjs', import.meta.url), 'utf8'));
});
