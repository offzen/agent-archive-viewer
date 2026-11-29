/**
 * Deterministic redacted Markdown exporter for normalized session objects.
 */

import { redactText } from './redact.mjs';

/**
 * Renders a normalized session detail object into deterministic Markdown with YAML frontmatter.
 * @param {object} detail
 * @param {{ redact?: boolean }} [opts]
 * @returns {string}
 */
export function renderSessionMarkdown(detail, { redact = true } = {}) {
  const apply = val => (redact ? redactText(String(val || '')) : String(val || ''));
  const exportedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const rawTitle = apply(detail.title || '(untitled)') || '(untitled)';
  const safeFmTitle = rawTitle.replace(/[\r\n]+/g, ' ').replace(/"/g, "'");
  const safeGroup = apply(detail.group || '').replace(/[\r\n]+/g, ' ').replace(/"/g, "'");
  const safeWorkspace = apply(detail.workspace || '').replace(/[\r\n]+/g, ' ').replace(/"/g, "'");
  const messages = Array.isArray(detail.messages) ? detail.messages : [];

  const lines = [
    '---',
    `source: "${String(detail.source || 'unknown').replace(/"/g, "'")}"`,
    `session_id: "${String(detail.id || '').replace(/"/g, "'")}"`,
    `group: "${safeGroup}"`,
    `title: "${safeFmTitle}"`,
    `workspace: "${safeWorkspace}"`,
    `created_at: "${detail.createdAt || ''}"`,
    `updated_at: "${detail.updatedAt || ''}"`,
    `message_count: ${messages.length}`,
    `exported_at: "${exportedAt}"`,
    '---',
    '',
    `# ${rawTitle}`,
    '',
    `> Source: \`${detail.source || 'unknown'}\` · Session ID: \`${detail.id || ''}\``,
    safeWorkspace ? `> Workspace: \`${safeWorkspace}\`` : null,
    `> Time: \`${detail.createdAt || '-'}\` ~ \`${detail.updatedAt || '-'}\` (${messages.length} messages)`,
    '',
    '---',
    '',
  ].filter(l => l !== null);

  for (const m of messages) {
    const ts = String(m.createdAt || '').replace('T', ' ').replace('Z', ' UTC');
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
