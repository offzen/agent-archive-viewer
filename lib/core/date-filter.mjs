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

const MAX_EPOCH_MS = 8.64e15;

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
  if (typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs) && Math.abs(item.updatedAtMs) <= MAX_EPOCH_MS) {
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

/**
 * Resolves the first valid positive date candidate into an ISO-8601 string without throwing `RangeError`.
 * Safely skips `NaN`, out-of-range numbers, empty/invalid strings, `0` (unset birthtime), and non-primitives.
 * @param {...unknown} candidates
 * @returns {string}
 */
export function safeIsoDate(...candidates) {
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    if (raw instanceof Date) {
      if (Number.isFinite(raw.getTime())) return raw.toISOString();
      continue;
    }
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw) || raw <= 0) continue;
      const d = new Date(raw);
      if (Number.isFinite(d.getTime())) return d.toISOString();
      continue;
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!s) continue;
      if (/^-?\d+(?:\.\d+)?$/.test(s)) {
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0) continue;
        const d = new Date(n);
        if (Number.isFinite(d.getTime())) return d.toISOString();
        continue;
      }
      const d = new Date(s);
      if (Number.isFinite(d.getTime())) return d.toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Resolves the first valid finite timestamp candidate (including `0` and pre-1970 epoch ms)
 * within ECMAScript Date range (`|ms| <= 8.64e15`) into integer epoch milliseconds.
 * @param {...unknown} candidates
 * @returns {number}
 */
export function safeEpochMs(...candidates) {
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === '') continue;
    if (raw instanceof Date) {
      const t = raw.getTime();
      if (Number.isFinite(t)) return Math.round(t);
      continue;
    }
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) continue;
      const rounded = Math.round(raw);
      if (Math.abs(rounded) <= MAX_EPOCH_MS) return rounded;
      continue;
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (!s) continue;
      const ms = /^-?\d+(?:\.\d+)?$/.test(s) ? Number(s) : Date.parse(s);
      if (!Number.isFinite(ms)) continue;
      const rounded = Math.round(ms);
      if (Math.abs(rounded) <= MAX_EPOCH_MS) return rounded;
    }
  }
  return Date.now();
}
