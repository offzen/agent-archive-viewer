// v0.3.6 AUD-034-24: redact.mjs boundary regression tests
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactText, redactTextWithOffset } from '../lib/core/redact.mjs';

function makeSecret(tag) {
  return `syn_${tag}_val_987654`;
}

test('AUD-034-24.1: nested escaped quotes with odd/even backslash runs', () => {
  const s1 = makeSecret('esc1');
  const s2 = makeSecret('esc2');
  const s3 = makeSecret('esc3');
  const s4 = makeSecret('esc4');
  const s5 = makeSecret('esc5');
  const s6 = makeSecret('esc6');
  const s7 = makeSecret('esc7');

  // Level 0 (plain JSON): \" (1) continues, \\" (2) closes, \\\" (3) continues, \\\\" (4) closes
  const l0Cases = [
    {
      label: 'L0 single escaped quote',
      input: `{"password": "ab\\"${s1}"}`,
      secret: s1,
      expectValidJson: true,
    },
    {
      label: 'L0 double backslash before closing quote (even)',
      input: `{"password": "ab${s2}\\\\"}`,
      secret: s2,
      expectValidJson: true,
    },
    {
      label: 'L0 triple backslash before inner quote (odd)',
      input: `{"password": "ab\\\\\\"${s3}"}`,
      secret: s3,
      expectValidJson: true,
    },
    {
      label: 'L0 quad backslash before closing quote (even)',
      input: `{"password": "ab${s4}\\\\\\\\"}`,
      secret: s4,
      expectValidJson: true,
    },
    {
      label: 'L0 double backslash closes before sibling key',
      input: `{"api_key": "${s5}\\\\", "password": "${s6}"}`,
      secret: s5,
      secret2: s6,
      expectValidJson: true,
    },
  ];

  for (const c of l0Cases) {
    const out1 = redactText(c.input);
    const out2 = redactText(out1);
    assert.equal(out1.includes(c.secret), false, `${c.label}: pass 1 leaked secret`);
    if (c.secret2) {
      assert.equal(out1.includes(c.secret2), false, `${c.label}: pass 1 leaked second secret`);
    }
    if (c.expectValidJson) {
      assert.doesNotThrow(() => JSON.parse(out1), `${c.label}: broke JSON syntax: ${out1}`);
    }
    assert.equal(out2, out1, `${c.label}: not idempotent`);
  }

  // Level 1 (JSON-in-JSON): escaped key \"api_key\": \"...\" with inner \\\" (3 backslashes) and trailing \\\\\" (5 backslashes)
  const innerObj = JSON.stringify({
    api_key: `pre"${s1}`,
    password: `${s2}\\`,
    token: `x\\"${s3}`,
  });
  const doubleJson = JSON.stringify({ payload: innerObj });
  const outDouble1 = redactText(doubleJson);
  const outDouble2 = redactText(outDouble1);
  for (const [label, val] of [['api_key', s1], ['password', s2], ['token', s3]]) {
    assert.equal(outDouble1.includes(val), false, `JSON-in-JSON leaked ${label}: ${outDouble1}`);
  }
  assert.doesNotThrow(() => JSON.parse(outDouble1), `JSON-in-JSON outer JSON corrupted: ${outDouble1}`);
  const parsedOuter = JSON.parse(outDouble1);
  assert.doesNotThrow(() => JSON.parse(parsedOuter.payload), `JSON-in-JSON inner JSON corrupted: ${parsedOuter.payload}`);
  assert.equal(outDouble2, outDouble1, 'JSON-in-JSON output must be idempotent');

  // Level 2 (JSON-in-JSON-in-JSON): 3-level nested stringification
  const tripleJson = JSON.stringify({
    wrap: JSON.stringify({
      inner: JSON.stringify({ api_key: `tri"${s7}` }),
    }),
  });
  const outTriple1 = redactText(tripleJson);
  const outTriple2 = redactText(outTriple1);
  assert.equal(outTriple1.includes(s7), false, `3-level JSON leaked secret: ${outTriple1}`);
  assert.doesNotThrow(() => JSON.parse(outTriple1), `3-level JSON outer corrupted: ${outTriple1}`);
  assert.equal(outTriple2, outTriple1, '3-level JSON must be idempotent');

  // Escaped JSON with single-quote alternate value and Authorization scheme
  const altQuoted = `{\\"api_key\\": '${s4}', \\"Authorization\\": \\"Bearer ${s5}\\"}`;
  const outAlt1 = redactText(altQuoted);
  const outAlt2 = redactText(outAlt1);
  assert.equal(outAlt1.includes(s4), false, `alt-quoted leaked secret: ${outAlt1}`);
  assert.equal(outAlt1.includes(s5), false, `escaped Authorization leaked secret: ${outAlt1}`);
  assert.equal(outAlt2, outAlt1, 'alt-quoted output must be idempotent');
});

test('AUD-034-24.2: unclosed quotes do not swallow following secrets or trigger quadratic backtracking', () => {
  const sFollow1 = makeSecret('follow1');
  const sFollow2 = makeSecret('follow2');
  const sFollow3 = makeSecret('follow3');
  const sFollow4 = makeSecret('follow4');

  // Unclosed quote followed on the NEXT line by another secret
  const multiLine = [
    `api_key="unclosed_first_line`,
    `password="${sFollow1}"`,
    `token='${sFollow2}'`,
    `Authorization: Bearer ${sFollow3}`,
  ].join('\n');
  const outMl1 = redactText(multiLine);
  const outMl2 = redactText(outMl1);
  assert.equal(outMl1.includes(sFollow1), false, `newline unclosed quote swallowed password: ${outMl1}`);
  assert.equal(outMl1.includes(sFollow2), false, `newline unclosed quote swallowed token: ${outMl1}`);
  assert.equal(outMl1.includes(sFollow3), false, `newline unclosed quote swallowed Authorization: ${outMl1}`);
  assert.equal(outMl2, outMl1, 'multiline unclosed quote not idempotent');

  // Unclosed quote followed on the SAME line by another quoted key=value (direct, single-quoted, and scheme-prefixed)
  const sameLineCases = [
    [`password="unclosed_part, api_key="${sFollow4}"`, sFollow4, 'same-line double-quoted unclosed'],
    [`password='unclosed_part, api_key='${sFollow4}'`, sFollow4, 'same-line single-quoted unclosed'],
    [`password="unclosed_part, api_key=Bearer "${sFollow4}"`, sFollow4, 'same-line scheme-prefixed unclosed'],
    [`api_key="x, password="${sFollow1}", token="${sFollow2}"`, sFollow1, 'same-line chained unclosed + trailing key'],
  ];
  for (const [input, secret, label] of sameLineCases) {
    const out1 = redactText(input);
    const out2 = redactText(out1);
    assert.equal(out1.includes(secret), false, `${label} leaked trailing secret: ${out1}`);
    assert.equal(out2, out1, `${label} not idempotent\n  pass1: ${out1}\n  pass2: ${out2}`);
  }

  // Escaped JSON with unclosed quote followed by another escaped key on next line
  const escUnclosed = [
    `{\\"api_key\\": \\"unclosed_esc`,
    `{\\"password\\": \\"${sFollow1}\\"}`,
  ].join('\n');
  const outEu1 = redactText(escUnclosed);
  const outEu2 = redactText(outEu1);
  assert.equal(outEu1.includes(sFollow1), false, `escaped unclosed quote swallowed next line: ${outEu1}`);
  assert.equal(outEu2, outEu1, 'escaped unclosed quote not idempotent');

  // Same-line unclosed quote followed by bare key and CLI flag
  const mixedUnclosed = `api_key="open_val token=${sFollow2} --password ${sFollow3}`;
  const outMu1 = redactText(mixedUnclosed);
  const outMu2 = redactText(outMu1);
  assert.equal(outMu1.includes(sFollow2), false, `unclosed quote swallowed bare token: ${outMu1}`);
  assert.equal(outMu1.includes(sFollow3), false, `unclosed quote swallowed CLI password: ${outMu1}`);
  assert.equal(outMu2, outMu1, 'mixed unclosed quote not idempotent');

  // Unclosed quote with long trailing backslash/quote storm stays strictly O(n)
  const storms = [
    ['unclosed_dq_backslash_storm', 'api_key="' + '\\"'.repeat(50000)],
    ['unclosed_sq_backslash_storm', "password='" + "\\'".repeat(50000)],
    ['unclosed_escaped_json_storm', '\\"api_key\\": \\"' + '\\\\\\"'.repeat(25000)],
    ['unclosed_nested_auth_storm', '"Authorization": "Bearer ' + '\\"'.repeat(50000)],
    ['repeated_unclosed_keys', 'api_key="' .repeat(5000) + 'end'],
    ['repeated_unclosed_escaped', '\\"api_key\\": \\"'.repeat(3000) + 'end'],
  ];
  // Warm up JIT once
  redactText('api_key="warmup\\"');
  for (const [label, vec] of storms) {
    let bestMs = Infinity;
    for (let i = 0; i < 2; i += 1) {
      const t0 = performance.now();
      const out = redactText(vec);
      bestMs = Math.min(bestMs, performance.now() - t0);
      assert.equal(typeof out, 'string');
    }
    assert.ok(bestMs < 500, `Linear-time budget exceeded on ${label}: ${bestMs.toFixed(2)}ms (limit < 500ms)`);
  }
});

test('AUD-034-24.3: overlapping keys, multiple keys per line, and mixed JSON + CLI args', () => {
  const s1 = makeSecret('ov1');
  const s2 = makeSecret('ov2');
  const s3 = makeSecret('ov3');
  const s4 = makeSecret('ov4');
  const s5 = makeSecret('ov5');

  const cases = [
    {
      label: 'chained bare keys',
      input: `api_key=password=${s1}`,
      secrets: [s1],
    },
    {
      label: 'api_key overlapping Authorization header',
      input: `api_key=Authorization: Bearer ${s2}`,
      secrets: [s2],
    },
    {
      label: 'quoted Authorization containing key word',
      input: `"Authorization": "Bearer ${s1}", "Proxy-Authorization": "Basic ${s2}"`,
      secrets: [s1, s2],
      expectValidJsonWrap: true,
    },
    {
      label: 'JSON + CLI flags + env vars mixed on one line',
      input: `curl -H "Authorization: Bearer ${s1}" --api-key ${s2} --token=${s3} -d '{"client_secret":"${s4}","access_token":"${s5}"}'`,
      secrets: [s1, s2, s3, s4, s5],
    },
    {
      label: 'multiple keys sharing line with backslashes and quotes',
      input: `{"api_key":"a\\"${s1}","token":"${s2}\\\\","password":"b\\\\\\"${s3}"} --password ${s4} secret=${s5}`,
      secrets: [s1, s2, s3, s4, s5],
    },
    {
      label: 'key name inside secret value of prior quoted key',
      input: `api_key="prefix password=${s1}" token="${s2}"`,
      secrets: [s1, s2],
    },
    {
      label: 'escaped quote key followed immediately by plain CLI flag',
      input: `{\\"api_key\\": \\"${s1}\\"} --secret ${s2} --api-key=${s3}`,
      secrets: [s1, s2, s3],
    },
    {
      label: 'overlapping plain and quoted Authorization spellings',
      input: `Authorization: Bearer ${s1}; "Authorization": "Token ${s2}"`,
      secrets: [s1, s2],
    },
  ];

  for (const c of cases) {
    const out1 = redactText(c.input);
    const out2 = redactText(out1);
    for (const sec of c.secrets) {
      assert.equal(out1.includes(sec), false, `${c.label}: pass 1 leaked secret (${sec}) in: ${out1}`);
      assert.equal(out2.includes(sec), false, `${c.label}: pass 2 leaked secret (${sec}) in: ${out2}`);
    }
    if (c.expectValidJsonWrap) {
      assert.doesNotThrow(() => JSON.parse(`{${out1}}`), `${c.label}: broke JSON object syntax: ${out1}`);
    }
    assert.equal(out2, out1, `${c.label}: not idempotent\n  pass1: ${out1}\n  pass2: ${out2}`);
  }
});

test('AUD-034-24.4: large-input idempotency and linear scaling across mixed patterns', () => {
  const secretToken = makeSecret('bulk');
  const unit = `{"api_key":"a\\"${secretToken}","password":"b\\\\"} --token ${secretToken} api_key=${secretToken} Authorization: Bearer ${secretToken}\n`;

  const smallInput = unit.repeat(500);
  const largeInput = unit.repeat(5000); // 10x larger (~625 KB)

  // Warmup
  redactText(unit.repeat(100));

  // The test runner isolates files in separate processes. Measure CPU work
  // for scaling and elapsed time independently for the shared-runner budget.
  function measure(input) {
    const start = performance.now();
    const cpu = process.cpuUsage();
    const out = redactText(input);
    const { user, system } = process.cpuUsage(cpu);
    return { cpuMs: (user + system) / 1000, wallMs: performance.now() - start, out };
  }

  const pairs = Array.from({ length: 5 }, () => {
    const small = measure(smallInput);
    const large = measure(largeInput);
    return { small, large, ratio: large.cpuMs / Math.max(small.cpuMs, 1) };
  });
  const { small, large, ratio } = pairs.sort((a, b) => a.ratio - b.ratio)[2];
  const outSmall = small.out;
  const outLarge = large.out;
  const largeMs = Math.min(...pairs.map(pair => pair.large.wallMs));
  assert.equal(outSmall.includes(secretToken), false, 'small bulk leaked secret');
  assert.equal(outLarge.includes(secretToken), false, 'large bulk leaked secret');
  assert.equal(redactText(outSmall), outSmall, 'small bulk not idempotent');
  assert.equal(redactText(outLarge), outLarge, 'large bulk not idempotent');

  // Shared-runner ceiling + anti-quadratic ratio check (10x input should stay well below 25x time)
  assert.ok(largeMs < 1500, `large bulk (~${largeInput.length} chars) too slow: ${largeMs.toFixed(2)}ms`);

  assert.ok(ratio < 25, `super-linear scaling detected: small CPU=${small.cpuMs.toFixed(2)}ms, large CPU=${large.cpuMs.toFixed(2)}ms, ratio=${ratio.toFixed(1)}x`);

  // Offset mapper stays in bounds and consistent with redactText
  const marker = 'MARKER_END';
  const offsetInput = `${unit.repeat(10)}${marker}`;
  const markerIdx = offsetInput.indexOf(marker);
  const mapped = redactTextWithOffset(offsetInput, markerIdx);
  assert.equal(mapped.text, redactText(offsetInput));
  assert.equal(mapped.text.slice(mapped.offset, mapped.offset + marker.length), marker);
});
