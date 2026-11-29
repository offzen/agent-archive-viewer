/**
 * Shared date-range parsing and filtering helpers for session adapters and HTTP routes.
 * Aligns bare YYYY-MM-DD bounds to local calendar day boundaries (00:00:00.000 ~ 23:59:59.999).
 */

/**
 * Parses an ISO date or bare `YYYY-MM-DD` string into epoch milliseconds.
 * @param {string} raw
 * @param {boolean} [isEnd=false]
 * @returns {number | null}
 */
export function parseDateBound(raw, isEnd = false) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const dt = new Date(`${s}T${isEnd ? '23:59:59.999' : '00:00:00.000'}`);
    return Number.isNaN(dt.getTime()) ? null : dt.getTime();
  }
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt.getTime();
}

/**
 * Parses inclusive `[since, until]` bounds into `{ minMs, maxMs, active }`.
 * @param {string} [since='']
 * @param {string} [until='']
 * @returns {{ minMs: number | null, maxMs: number | null, active: boolean }}
 */
export function parseDateBounds(since = '', until = '') {
  const minMs = parseDateBound(since, false);
  const maxMs = parseDateBound(until, true);
  return {
    minMs,
    maxMs,
    active: minMs !== null || maxMs !== null,
  };
}

/**
 * Extracts a numeric epoch timestamp from a session summary object.
 * @param {Record<string, unknown>} item
 * @returns {number}
 */
export function itemTimestampMs(item) {
  if (!item || typeof item !== 'object') return Number.NaN;
  const raw = item.updatedAt || item.createdAt || '';
  if (raw) {
    const parsed = Date.parse(String(raw));
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs) && item.updatedAtMs > 0) {
    return item.updatedAtMs;
  }
  return Number.NaN;
}

/**
 * Checks whether `item` falls inside `bounds`.
 * @param {Record<string, unknown>} item
 * @param {{ minMs: number | null, maxMs: number | null, active: boolean }} bounds
 * @returns {boolean}
 */
export function matchesDateBounds(item, bounds) {
  if (!bounds || !bounds.active) return true;
  const ts = itemTimestampMs(item);
  if (Number.isNaN(ts)) return false;
  if (bounds.minMs !== null && ts < bounds.minMs) return false;
  if (bounds.maxMs !== null && ts > bounds.maxMs) return false;
  return true;
}

/**
 * Filters an array of session items by `[since, until]` bounds.
 * @template T
 * @param {T[]} items
 * @param {string} [since='']
 * @param {string} [until='']
 * @returns {T[]}
 */
export function filterByDateRange(items, since = '', until = '') {
  const bounds = parseDateBounds(since, until);
  if (!bounds.active) return items;
  return (items || []).filter(it => matchesDateBounds(it, bounds));
}
