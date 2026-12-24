/**
 * Deterministic redacted Markdown exporter for normalized session objects.
 */

import { redactText } from './redact.mjs';

/**
 * Renders a normalized session detail object into deterministic Markdown with optional YAML frontmatter and timestamps.
 * With `includeTimestamps: false` no time value is written anywhere, frontmatter included.
 * @param {object} detail
 * @param {{ redact?: boolean, includeFrontmatter?: boolean, includeTimestamps?: boolean }} [opts]
 * @returns {string}
 */
export function renderSessionMarkdown(detail, opts = {}) {
  const {
    redact = true,
    includeFrontmatter = true,
    includeTimestamps = true,
  } = opts || {};
  const apply = val => (redact ? redactText(String(val || '')) : String(val || ''));
  const sanitizeYamlScalar = val => {
    const firstPass = apply(val)
      .replace(/[\r\n\t\u0085\u2028\u2029]+/g, ' ')
      .replace(
        /[\u0000-\u001F\u007F-\u009F\uFEFF\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
        '',
      )
      .replace(/\\/g, '/')
      .replace(/"/g, "'");
    return redact ? redactText(firstPass) : firstPass;
  };
  const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rawTitle = apply(detail.title || '(untitled)') || '(untitled)';
  const strippedHeading = rawTitle
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, ' ')
    .replace(
      /[\u0000-\u001F\u007F-\u009F\uFEFF\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      '',
    )
    .trim();
  const cleanHeadingTitle = (redact ? redactText(strippedHeading) : strippedHeading).trim() || '(untitled)';
  const safeSource = sanitizeYamlScalar(detail.source || 'unknown');
  const safeSessionId = sanitizeYamlScalar(detail.id || '');
  const safeFmTitle = sanitizeYamlScalar(detail.title || '(untitled)') || '(untitled)';
  const safeGroup = sanitizeYamlScalar(detail.group || '');
  const safeWorkspace = sanitizeYamlScalar(detail.workspace || '');
  const safeCreatedAt = sanitizeYamlScalar(detail.createdAt || '');
  const safeUpdatedAt = sanitizeYamlScalar(detail.updatedAt || '');
  const messages = Array.isArray(detail.messages) ? detail.messages : [];

  const frontmatterLines = includeFrontmatter
    ? [
        '---',
        `source: "${safeSource}"`,
        `session_id: "${safeSessionId}"`,
        `group: "${safeGroup}"`,
        `title: "${safeFmTitle}"`,
        `workspace: "${safeWorkspace}"`,
        includeTimestamps ? `created_at: "${safeCreatedAt}"` : null,
        includeTimestamps ? `updated_at: "${safeUpdatedAt}"` : null,
        `message_count: ${messages.length}`,
        includeTimestamps ? `exported_at: "${exportedAt}"` : null,
        '---',
        '',
      ].filter(l => l !== null)
    : [];

  const lines = [
    ...frontmatterLines,
    `# ${cleanHeadingTitle}`,
    '',
    `> Source: \`${safeSource}\` · Session ID: \`${safeSessionId}\``,
    safeWorkspace ? `> Workspace: \`${safeWorkspace}\`` : null,
    includeTimestamps
      ? `> Time: \`${safeCreatedAt || '-'}\` ~ \`${safeUpdatedAt || '-'}\` (${messages.length} messages)`
      : null,
    '',
    '---',
    '',
  ].filter(l => l !== null);

  for (const m of messages) {
    const ts = includeTimestamps
      ? String(m.createdAt || '').replace('T', ' ').replace('Z', ' UTC')
      : '';
    const body = apply(m.text || '');
    if (m.role === 'document') {
      lines.push(body.trim());
    } else {
      lines.push(`## **${m.role || 'assistant'}**${ts ? ` (${ts})` : ''}`);
      lines.push('');
      lines.push(body.trim());
    }
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}
