import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderSessionMarkdown } from '../lib/core/export.mjs';

describe('renderSessionMarkdown export options contract', () => {
  const sampleDetail = {
    source: 't3',
    id: 'test-session-1234',
    title: 'Test Session with api_key="secret-key-abcdef-123456"',
    group: 'governance',
    workspace: '/root/work/proj',
    createdAt: '2026-11-30T10:00:00Z',
    updatedAt: '2026-11-30T11:00:00Z',
    messages: [
      {
        role: 'user',
        createdAt: '2026-11-30T10:05:00Z',
        text: 'Please check auth_token: "secret-token-xyz-12345678"',
      },
      {
        role: 'assistant',
        createdAt: '2026-11-30T10:10:00Z',
        text: 'Here is your response.',
      },
    ],
  };

  it('preserves default behavior: frontmatter and timestamps included', () => {
    const md = renderSessionMarkdown(sampleDetail);
    assert.match(md, /^---\nsource: "t3"/, 'must start with frontmatter block by default');
    assert.match(md, /exported_at: "/, 'must include exported_at in frontmatter');
    assert.match(md, /# Test Session/, 'must include title heading');
    assert.match(md, /> Time: `2026-11-30T10:00:00Z` ~ `2026-11-30T11:00:00Z`/, 'must include time summary line');
    assert.match(md, /## \*\*user\*\* \(2026-11-30 10:05:00 UTC\)/, 'must include message timestamps');
    assert.match(md, /## \*\*assistant\*\* \(2026-11-30 10:10:00 UTC\)/, 'must include assistant timestamps');
  });

  it('supports includeFrontmatter: false to omit YAML frontmatter block', () => {
    const md = renderSessionMarkdown(sampleDetail, { includeFrontmatter: false });
    assert.doesNotMatch(md, /^---/, 'must not start with YAML frontmatter delimiter');
    assert.match(md, /^# Test Session/, 'must start with main title heading');
    assert.match(md, /> Source: `t3` · Session ID: `test-session-1234`/, 'must keep body block quote');
    assert.match(md, /## \*\*user\*\* \(2026-11-30 10:05:00 UTC\)/, 'must retain message timestamps');
  });

  it('supports includeTimestamps: false to omit timestamps from messages and header', () => {
    const md = renderSessionMarkdown(sampleDetail, { includeTimestamps: false });
    assert.match(md, /^---\nsource: "t3"/, 'must still have frontmatter by default');
    assert.doesNotMatch(md, /> Time: `2026-11-30T10:00:00Z`/, 'must omit time summary line when includeTimestamps is false');
    assert.match(md, /## \*\*user\*\*\n/, 'message header must omit timestamp parentheses');
    assert.doesNotMatch(md, /## \*\*user\*\* \(/, 'must not have timestamp in user header');
    assert.match(md, /## \*\*assistant\*\*\n/, 'assistant header must omit timestamp parentheses');
  });

  it('supports combined { includeFrontmatter: false, includeTimestamps: false }', () => {
    const md = renderSessionMarkdown(sampleDetail, {
      includeFrontmatter: false,
      includeTimestamps: false,
    });
    assert.doesNotMatch(md, /^---/, 'must not have frontmatter');
    assert.match(md, /^# Test Session/, 'must start with title');
    assert.doesNotMatch(md, /> Time:/, 'must not have time line');
    assert.match(md, /## \*\*user\*\*\n\nPlease check/, 'clean role heading without timestamp');
  });

  it('guarantees deterministic redaction across all option combinations', () => {
    for (const includeFrontmatter of [true, false]) {
      for (const includeTimestamps of [true, false]) {
        const md = renderSessionMarkdown(sampleDetail, {
          redact: true,
          includeFrontmatter,
          includeTimestamps,
        });
        assert.doesNotMatch(
          md,
          /secret-key-abcdef-123456/,
          `token must be redacted in title (frontmatter=${includeFrontmatter}, timestamps=${includeTimestamps})`,
        );
        assert.doesNotMatch(
          md,
          /secret-token-xyz-12345678/,
          `token must be redacted in message text (frontmatter=${includeFrontmatter}, timestamps=${includeTimestamps})`,
        );
        assert.match(md, /\[REDACTED\]/, 'must have redaction markers');
      }
    }
  });
});
