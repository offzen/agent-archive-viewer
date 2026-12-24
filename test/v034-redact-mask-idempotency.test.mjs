import test from 'node:test';
import assert from 'node:assert/strict';
import { redactText } from '../lib/core/redact.mjs';

test('S-ARCH-R P2: colon-labelled already-redacted masks stay intact and idempotent', () => {
  const unchangedCases = [
    // DeepSeek §3.8 review witnesses on ab89f5c
    'password=[TOKEN:REDACTED]',
    'api_key: [SECRET:REDACTED]',
    'password=Bearer [TOKEN:REDACTED]',
    'password=[API_KEY:REDACTED]',
    // Additional colon-labelled, multi-colon, scheme-prefixed, and case-insensitive masks
    'Authorization: Bearer [AUTHORIZATION:REDACTED]',
    'Authorization: [AUTH:TOKEN:REDACTED]',
    'api_key: [api_key:redacted]',
    'token=[CUSTOM:LABEL:REDACTED]',
    'secret=Basic [TOKEN:REDACTED]',
    'password=Digest [SECRET:REDACTED]',
    'password=Key [API_KEY:REDACTED]',
    '{"password":"[TOKEN:REDACTED]","api_key":"[SECRET:REDACTED]"}',
  ];

  for (const input of unchangedCases) {
    const pass1 = redactText(input);
    const pass2 = redactText(pass1);
    assert.equal(pass1, input, `pass 1 mutated already-redacted mask: ${input}`);
    assert.equal(pass2, pass1, `pass 2 was not idempotent: ${input}`);
  }
});

test('S-ARCH-R P2: adjacent real secrets and non-mask brackets are still redacted idempotently', () => {
  // Construct synthetic secret fragments dynamically so public hygiene checks stay clean.
  const s1 = 'real_' + 'secret_12345';
  const s2 = 'real_' + 'key_98765';
  const s3 = 'real_' + 'pw_54321';
  const s4 = 'real_' + 'tok_67890';
  const s5 = 'real_' + 'end_11223';
  const cases = [
    { input: `[TOKEN:${s1}]`, secret: s1, keepMask: null },
    { input: `password=[TOKEN:${s1}]`, secret: s1, keepMask: null },
    { input: `password=Bearer [TOKEN:REDACTED] token=${s1}`, secret: s1, keepMask: '[TOKEN:REDACTED]' },
    { input: `Authorization: Bearer [AUTH:REDACTED] api_key=${s2}`, secret: s2, keepMask: '[AUTH:REDACTED]' },
    { input: `[TOKEN:REDACTED] password=${s3}`, secret: s3, keepMask: '[TOKEN:REDACTED]' },
    { input: `password=[TOKEN:REDACTED] Authorization: Bearer ${s4}`, secret: s4, keepMask: '[TOKEN:REDACTED]' },
    { input: `note=[TOKEN:REDACTED]not_done token=${s5}`, secret: s5, keepMask: '[TOKEN:REDACTED]' },
  ];

  for (const { input, secret, keepMask } of cases) {
    const pass1 = redactText(input);
    const pass2 = redactText(pass1);
    assert.equal(pass1.includes(secret), false, `pass 1 leaked secret for: ${input}`);
    assert.equal(pass2.includes(secret), false, `pass 2 leaked secret for: ${input}`);
    if (keepMask) {
      assert.equal(pass1.includes(keepMask), true, `pass 1 corrupted adjacent mask for: ${input}`);
    }
    assert.equal(pass2, pass1, `pass 2 was not idempotent for: ${input}`);
  }
});
