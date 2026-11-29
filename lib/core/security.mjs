/**
 * HTTP security helpers: loopback enforcement, optional token auth,
 * CSRF/Origin verification, and strict Content-Security-Policy headers.
 */

import crypto from 'node:crypto';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1']);

/**
 * Strips surrounding IPv6 brackets (`[::1]` -> `::1`) for `net.Server.listen`.
 * @param {string} host
 * @returns {string}
 */
export function normalizeListenHost(host) {
  const s = String(host || '').trim();
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Formats a host address for HTTP URLs (`::1` -> `[::1]`).
 * @param {string} host
 * @returns {string}
 */
export function formatUrlHost(host) {
  const clean = normalizeListenHost(host) || '127.0.0.1';
  if (clean.includes(':')) {
    const noZone = clean.split('%')[0];
    return `[${noZone}]`;
  }
  return clean;
}

/**
 * Returns true if `host` resolves strictly to a loopback interface literal.
 * @param {string} host
 * @returns {boolean}
 */
export function isLoopbackHost(host) {
  const raw = String(host || '').trim().toLowerCase();
  return LOOPBACK_HOSTS.has(raw) || LOOPBACK_HOSTS.has(normalizeListenHost(raw));
}

/**
 * Enforces mandatory authentication or explicit `--allow-insecure-lan` when binding non-loopback hosts.
 * @param {{ host: string, authToken?: string, allowInsecureLan?: boolean }} opts
 */
export function assertBindPolicy({ host, authToken, allowInsecureLan }) {
  if (!isLoopbackHost(host) && !authToken && !allowInsecureLan) {
    throw new Error(
      `Refusing to bind non-loopback address "${host}" without authentication. ` +
      `Pass --auth-token <secret> (or ARCHIVE_VIEWER_TOKEN), or explicitly pass --allow-insecure-lan.`
    );
  }
}

export const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Builds standard HTTP hardening headers merged with `extra`.
 * @param {Record<string, string>} [extra]
 * @returns {Record<string, string>}
 */
export function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': CSP_HEADER,
    ...extra,
  };
}

/**
 * Constant-time UTF-8 string comparison using `crypto.timingSafeEqual`.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

/**
 * Verifies Bearer header, `X-Archive-Viewer-Token`, or `aav_token` cookie against `authToken`.
 * @param {import('node:http').IncomingMessage} req
 * @param {string} authToken
 * @returns {boolean}
 */
export function checkAuth(req, authToken) {
  if (!authToken) return true;
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    if (timingSafeEquals(authHeader.slice(7).trim(), authToken)) return true;
  }
  const tokenHeader = req.headers['x-archive-viewer-token'];
  if (tokenHeader && timingSafeEquals(tokenHeader, authToken)) return true;
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.aav_token && timingSafeEquals(cookies.aav_token, authToken)) return true;
  return false;
}

/**
 * Extracts the host part (without `:port`) from an HTTP `Host` header authority.
 * @param {string} hostHeader
 * @returns {string}
 */
export function extractAuthorityHost(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx < 0) return '';
    const rest = raw.slice(closeIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return '';
    return raw.slice(0, closeIdx + 1);
  }
  const colonIdx = raw.indexOf(':');
  if (colonIdx >= 0) {
    if (!/^:\d+$/.test(raw.slice(colonIdx))) return '';
    return raw.slice(0, colonIdx);
  }
  return raw;
}

/**
 * Blocks DNS rebinding attacks against unauthenticated loopback instances by requiring
 * the HTTP `Host` header to be a literal loopback authority (`127.0.0.1`, `localhost`, `[::1]`).
 * @param {import('node:http').IncomingMessage} req
 * @param {{ loopbackOnly?: boolean, authEnabled?: boolean }} [opts]
 * @returns {{ ok: boolean, error?: string }}
 */
export function checkHostHeader(req, { loopbackOnly = true, authEnabled = false } = {}) {
  if (!loopbackOnly || authEnabled) return { ok: true };
  const hostOnly = extractAuthorityHost(req.headers.host || '');
  if (!hostOnly || !isLoopbackHost(hostOnly)) {
    return {
      ok: false,
      error: 'Forbidden Host header on unauthenticated loopback server (DNS rebinding guard)',
    };
  }
  return { ok: true };
}

/**
 * Verifies custom CSRF header and `Origin` header alignment on state-changing POST requests.
 * @param {import('node:http').IncomingMessage} req
 * @param {{ loopbackOnly?: boolean, authEnabled?: boolean }} [opts]
 * @returns {{ ok: boolean, error?: string }}
 */
export function checkPostCsrf(req, { loopbackOnly = true, authEnabled = false } = {}) {
  const csrf = req.headers['x-archive-viewer-csrf'] || req.headers['x-dsh-archive-csrf'];
  if (csrf !== '1') {
    return { ok: false, error: 'CSRF check failed (missing X-Archive-Viewer-CSRF: 1)' };
  }
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      return { ok: false, error: 'Malformed Origin header' };
    }
    const hostHeader = String(req.headers.host || '').trim();
    const isLoopbackOrigin = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin);
    const matchesHostHeader = Boolean(hostHeader && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase());
    if (loopbackOnly) {
      if (!authEnabled) {
        if (!isLoopbackOrigin) {
          return { ok: false, error: 'Origin rejected on unauthenticated loopback server' };
        }
      } else if (!isLoopbackOrigin && !matchesHostHeader) {
        return { ok: false, error: 'Origin rejected (must match loopback or Host header)' };
      }
    } else if (hostHeader && !matchesHostHeader) {
      return { ok: false, error: 'Origin does not match Host' };
    }
  }
  return { ok: true };
}
