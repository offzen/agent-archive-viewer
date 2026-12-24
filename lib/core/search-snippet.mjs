import { redactText, redactTextWithOffset } from './redact.mjs';

export function redactSearchText(raw, matchIndex) {
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (matchIndex === undefined) return { text: redactText(flat), offset: 0 };

  const prefix = raw.slice(0, matchIndex).replace(/\s+/g, ' ').trimStart();
  return redactTextWithOffset(flat, Math.min(prefix.length, flat.length));
}

export function cropSearchSnippet(text, offset, leading = 80, width = 220) {
  const start = Math.max(0, offset - leading);
  const end = Math.min(text.length, start + width);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}
