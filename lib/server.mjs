/**
 * Unified HTTP Server for Agent Archive Viewer.
 * Serves multi-source session archives, cross-source search, local SQLite FTS5 indexing,
 * date-range filters, read-only workspace files (Markdown/Code/Diff/Images/SVG),
 * Markdown exports, optional protocol-neutral MCP search add-on (stdio + HTTP/SSE),
 * config hot-reload, and zero-build SPA.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { resolveConfig } from './config.mjs';
import { filterByDateRange } from './core/date-filter.mjs';
import { buildAllowedRoots, listDirectory, readFileSafe, readRawMediaSafe } from './core/fs-browser.mjs';
import { renderSessionMarkdown } from './core/export.mjs';
import { createLocalSearchIndex, probeSqliteFts5 } from './core/local-index.mjs';
import { compileUserRegex } from './core/query-utils.mjs';
import { redactText } from './core/redact.mjs';
import { assertBindPolicy, checkAuth, checkHostHeader, checkPostCsrf, isLoopbackHost, securityHeaders, timingSafeEquals } from './core/security.mjs';
import { createSourceRegistry } from './sources/index.mjs';
import { createMcpBridge } from './mcp/http-bridge.mjs';
import { buildMcpReadArgs, buildMcpSearchArgs } from './mcp/profiles.mjs';
import { buildComparisonMatrix, extractMcpToolError, parseMcpToolResult } from './mcp/compare.mjs';
import { discoverHostMcpCandidates, sanitizeCandidatesForApi } from './mcp/onboarding.mjs';

export { filterByDateRange };

const PUBLIC_DIR = path.resolve(fileURLToPath(new URL('../public', import.meta.url)));
const DOCS_MAP = {
  guide: path.resolve(fileURLToPath(new URL('../docs/USER-GUIDE.md', import.meta.url))),
  manual: path.resolve(fileURLToPath(new URL('../docs/MANUAL.md', import.meta.url))),
  readme: path.resolve(fileURLToPath(new URL('../README.md', import.meta.url))),
};
const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(
    status,
    securityHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    }),
  );
  res.end(body);
}

async function readJsonBody(req, maxBytes = 32768) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = chunks.length > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8') : '';
  try {
    return JSON.parse(raw || '{}');
  } catch {
    const err = new Error('Malformed JSON request body');
    err.statusCode = 400;
    throw err;
  }
}

function decodeUriPart(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    const err = new Error('Malformed percent-encoding in URL');
    err.statusCode = 400;
    throw err;
  }
}

function isHttpsRequest(req) {
  if (req.socket?.encrypted) return true;
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return fwd === 'https';
}

function sanitizeDownloadToken(raw, fallback = 'item') {
  const clean = String(raw || '').replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^_+|_+$/g, '');
  return clean || fallback;
}

export function createArchiveViewerServer(options = {}) {
  let config = options._resolvedConfig || resolveConfig({ options });
  const configInputs = options._configInputs || { options };

  assertBindPolicy({
    host: config.host,
    authToken: config.authToken,
    allowInsecureLan: config.allowInsecureLan,
  });

  const loopbackOnly = isLoopbackHost(config.host);
  const sqliteFts5 = probeSqliteFts5();
  const ownsLocalIndex = options.localIndex === undefined;
  let localIndex = options.localIndex !== undefined
    ? options.localIndex
    : (config.indexDbPath ? createLocalSearchIndex({ dbPath: config.indexDbPath }) : null);
  let indexDbSig = config.indexDbPath || '';

  let registry = createSourceRegistry(config, { localIndex });
  let mcp = options.mcpBridge || createMcpBridge(config.mcp);
  let mcpSig = JSON.stringify(config.mcp || {});
  let onboardingCache = { ts: 0, items: [] };

  if (options.eagerConnect !== false && mcp.isConfigured()) {
    mcp.ensureConnected().catch(() => {});
  }

  function getRoots() {
    return buildAllowedRoots([...registry.getAllWorkspaceRoots(), ...config.workspaceRoots]);
  }

  function getSanitizedOnboardingCandidates(force = false) {
    if (config.disableAutoDiscovery || mcp.isConfigured()) return [];
    const now = Date.now();
    if (!force && now - onboardingCache.ts < 15000) return onboardingCache.items;
    const items = sanitizeCandidatesForApi(discoverHostMcpCandidates());
    onboardingCache = { ts: now, items };
    return items;
  }

  function buildHealthPayload() {
    const prof = mcp.getProfile();
    const idxStats = localIndex && typeof localIndex.stats === 'function' ? localIndex.stats() : null;
    return {
      ok: true,
      version: PKG.version,
      defaultHost: config.sshHost,
      authEnabled: Boolean(config.authToken),
      sqliteFts5,
      localIndex: {
        enabled: Boolean(localIndex),
        available: Boolean(idxStats?.available),
        fts5Supported: idxStats ? idxStats.fts5Supported : sqliteFts5.fts5,
        indexedDocs: idxStats?.indexedDocs || 0,
        lastSyncAt: idxStats?.lastSyncAt || null,
        degradedReason: idxStats?.degradedReason || (!sqliteFts5.ok ? sqliteFts5.error : null),
        sources: idxStats?.sources || {},
      },
      sources: registry.healthAll(),
      mcp: {
        configured: mcp.isConfigured(),
        ready: mcp.ready,
        transport: mcp.transport || 'stdio',
        profile: prof.id,
        profileLabel: prof.label,
        capabilities: prof.capabilities,
        toolsListSupported: mcp.toolsListSupported,
        discoveredTools: mcp.discoveredTools.map(t => t.name),
        allowedTools: [...mcp.allowedTools],
        lastError: mcp.lastError ? redactText(String(mcp.lastError)) : null,
        onboardingCandidatesCount: getSanitizedOnboardingCandidates().length,
      },
    };
  }

  async function reloadRuntime() {
    const prevAuth = config.authToken;
    const prevHost = config.host;
    const prevPort = config.port;
    const nextCfg = resolveConfig(configInputs);
    const effectiveAuth = nextCfg.hasExplicitAuthToken ? nextCfg.authToken : prevAuth;
    assertBindPolicy({
      host: prevHost,
      authToken: effectiveAuth,
      allowInsecureLan: nextCfg.allowInsecureLan,
    });
    config = {
      ...nextCfg,
      host: prevHost,
      port: prevPort,
      authToken: effectiveAuth,
    };

    const indexDegraded = Boolean(localIndex && typeof localIndex.isAvailable === 'function' && !localIndex.isAvailable());
    if (ownsLocalIndex && ((config.indexDbPath || '') !== indexDbSig || indexDegraded)) {
      if (localIndex) localIndex.close();
      localIndex = config.indexDbPath ? createLocalSearchIndex({ dbPath: config.indexDbPath }) : null;
      indexDbSig = config.indexDbPath || '';
    }

    registry = createSourceRegistry(config, { localIndex });
    registry.invalidateAll();
    onboardingCache = { ts: 0, items: [] };

    const nextMcpSig = JSON.stringify(config.mcp || {});
    if (!options.mcpBridge && nextMcpSig !== mcpSig) {
      try { mcp.close(); } catch {}
      mcp = createMcpBridge(config.mcp);
      mcpSig = nextMcpSig;
    }
    if (options.eagerConnect !== false && mcp.isConfigured() && !mcp.ready) {
      await mcp.ensureConnected().catch(() => {});
    }
    return buildHealthPayload();
  }

  async function runMcpModeSearch(mode, q, scope, maxResults) {
    await mcp.ensureConnected();
    const { toolName } = mcp.resolveModeCall(mode);
    if (!toolName) {
      const err = new Error(`Search mode "${mode}" is not supported by active MCP profile (${mcp.detectedProfile})`);
      err.statusCode = 400;
      throw err;
    }
    const prof = mcp.getProfile();
    const toolArgs = buildMcpSearchArgs(prof, {
      mode,
      q,
      maxResults: Math.max(1, Math.min(20, Number(maxResults) || 20)),
      scope,
      sessionRepo: config.mcp.sessionRepo || '',
    });
    const trace = await mcp.callToolWithTrace(toolName, toolArgs);
    const parsed = parseMcpToolResult(trace.result, { allowMarkdownFallback: true });
    if (parsed.isError) {
      const err = new Error(`MCP tool "${toolName}" returned error: ${parsed.error}`);
      err.statusCode = 502;
      throw err;
    }
    const dsh = registry.get('dsh');
    const hits = parsed.hits.map(h => {
      if (dsh && h.sidPrefix) {
        const loc = dsh.lookupById(h.sidPrefix);
        if (loc) {
          return { ...h, normSid: loc.normSid, title: loc.title, tier: loc.tier, cwd: loc.cwd };
        }
      }
      return h;
    });
    return {
      toolName,
      toolArgs,
      elapsedMs: trace.elapsedMs,
      requestPayload: trace.requestPayload,
      rawText: parsed.rawText,
      hits,
    };
  }

  function serveStatic(res, relPath) {
    const clean = relPath.replace(/^\/+/, '');
    const full = path.resolve(PUBLIC_DIR, clean);
    if (!full.startsWith(PUBLIC_DIR + path.sep) && full !== PUBLIC_DIR) {
      return sendJson(res, 404, { ok: false, error: 'Asset not found' });
    }
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      return sendJson(res, 404, { ok: false, error: 'Asset not found' });
    }
    const ext = path.extname(full).toLowerCase();
    const isVendor = clean.startsWith('vendor/');
    const data = fs.readFileSync(full);
    res.writeHead(
      200,
      securityHeaders({
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': isVendor ? 'public, max-age=3600' : 'no-cache',
      }),
    );
    res.end(data);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hostCheck = checkHostHeader(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
      if (!hostCheck.ok) {
        return sendJson(res, 403, { ok: false, error: hostCheck.error });
      }
      let u;
      try {
        u = new URL(req.url || '/', 'http://localhost');
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      }
      const pathname = u.pathname;

      if (req.method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, version: PKG.version });
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        return serveStatic(res, 'index.html');
      }
      if (req.method === 'GET' && pathname.startsWith('/assets/')) {
        return serveStatic(res, decodeUriPart(pathname.slice('/assets/'.length)));
      }

      if (req.method === 'POST' && pathname === '/api/auth/login') {
        const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
        if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
        const body = await readJsonBody(req);
        if (!config.authToken || (typeof body.token === 'string' && timingSafeEquals(body.token, config.authToken))) {
          const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
          return sendJson(
            res,
            200,
            { ok: true },
            config.authToken
              ? { 'Set-Cookie': `aav_token=${encodeURIComponent(config.authToken)}; Path=/; HttpOnly; SameSite=Strict${secureAttr}` }
              : {},
          );
        }
        return sendJson(res, 401, { ok: false, error: 'Invalid access token' });
      }

      if (pathname.startsWith('/api/') && !checkAuth(req, config.authToken)) {
        return sendJson(res, 401, { ok: false, authRequired: true, error: 'Authentication required' });
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, buildHealthPayload());
      }

      if (req.method === 'GET' && pathname === '/api/mcp/onboarding') {
        const candidates = getSanitizedOnboardingCandidates(true);
        const cfgFile = config.configPath || './archive-viewer.local.json';
        return sendJson(res, 200, {
          ok: true,
          configured: mcp.isConfigured(),
          ready: mcp.ready,
          configFile: cfgFile,
          candidates,
          commands: {
            scan: 'archive-viewer mcp scan',
            linkAuto: `archive-viewer mcp link --config ${cfgFile}`,
            linkDir: `archive-viewer mcp link ~/gitea-search-mcp --mirror-root /srv/gitea-mirror --owners my-org --config ${cfgFile}`,
            quickstartDemo: [
              'git clone https://github.com/offzen/gitea-search-mcp.git ~/gitea-search-mcp',
              "cd ~/gitea-search-mcp && npm ci --no-audit --no-fund && python3 -m venv .venv && .venv/bin/pip install '.[fts]'",
              'bash scripts/quickstart-local.sh /tmp/gitea-search-mcp-demo',
              `archive-viewer mcp link ~/gitea-search-mcp --mirror-root /tmp/gitea-search-mcp-demo --owners local --config ${cfgFile}`,
            ].join('\n'),
          },
        });
      }

      if (req.method === 'GET' && pathname === '/api/docs/manual') {
        const docKey = (u.searchParams.get('doc') || 'manual').trim().toLowerCase();
        const docPath = DOCS_MAP[docKey];
        if (!docPath || !fs.existsSync(docPath)) {
          return sendJson(res, 404, { ok: false, error: `Unknown documentation page: ${docKey}` });
        }
        const markdown = fs.readFileSync(docPath, 'utf8');
        const docFileMap = {
          guide: 'docs/USER-GUIDE.md',
          manual: 'docs/MANUAL.md',
          readme: 'README.md',
        };
        return sendJson(res, 200, {
          ok: true,
          doc: docKey,
          file: docFileMap[docKey] || 'docs/MANUAL.md',
          version: PKG.version,
          markdown,
        });
      }

      if (req.method === 'POST' && pathname === '/api/admin/reload') {
        const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
        if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
        const health = await reloadRuntime();
        return sendJson(res, 200, { ...health, reloaded: true, rootsCount: getRoots().length });
      }

      if (req.method === 'GET' && pathname === '/api/sources') {
        return sendJson(res, 200, {
          ok: true,
          sources: registry.list().map(s => ({
            id: s.id,
            label: s.label,
            capabilities: s.capabilities,
          })),
        });
      }

      // Cross-source unified search API
      if (req.method === 'GET' && pathname === '/api/search') {
        const q = (u.searchParams.get('q') || '').trim();
        const role = (u.searchParams.get('role') || '').trim().toLowerCase();
        if (role && role !== 'user' && role !== 'assistant') {
          return sendJson(res, 400, { ok: false, error: 'Invalid role filter (expected user or assistant)' });
        }
        const regex = ['1', 'true', 'yes'].includes(u.searchParams.get('regex') || '');
        if (regex && q) {
          compileUserRegex(q, 'i');
        }
        const since = (u.searchParams.get('since') || '').trim();
        const until = (u.searchParams.get('until') || '').trim();
        const perSourceLimit = Math.max(1, Math.min(100, Number(u.searchParams.get('limit') || '30')));

        const adapters = registry.list();
        const results = await Promise.all(
          adapters.map(async adapter => {
            if (q && regex && adapter.capabilities?.regex === false) {
              return {
                source: adapter.id,
                label: adapter.label,
                engine: 'unsupported',
                truncated: false,
                metadataOnly: false,
                count: 0,
                items: [],
              };
            }
            try {
              const resData = q
                ? await adapter.searchSessions({ q, role, regex, since, until, limit: perSourceLimit })
                : await adapter.listSessions({ since, until, limit: perSourceLimit });
              const filtered = filterByDateRange(resData.items || [], since, until).slice(0, perSourceLimit);
              return {
                source: adapter.id,
                label: adapter.label,
                engine: resData.engine || 'scan',
                truncated: Boolean(resData.truncated),
                metadataOnly: Boolean(resData.metadataOnly),
                ...(resData.indexFallback ? { indexFallback: true } : {}),
                ...(resData.degradedReason ? { degradedReason: resData.degradedReason } : {}),
                count: filtered.length,
                items: filtered,
              };
            } catch (err) {
              return {
                source: adapter.id,
                label: adapter.label,
                engine: 'error',
                count: 0,
                items: [],
                error: redactText(err instanceof Error ? err.message : String(err)),
              };
            }
          }),
        );
        const totalHits = results.reduce((acc, r) => acc + r.count, 0);
        const errors = results
          .filter(r => r.error)
          .map(r => ({ source: r.source, label: r.label, error: r.error }));
        const truncated = results.some(r => r.truncated);
        const indexFallback = results.some(r => r.indexFallback);
        const degradedReason = results.find(r => r.degradedReason)?.degradedReason || null;
        return sendJson(res, 200, {
          ok: true,
          query: q,
          totalHits,
          truncated,
          ...(indexFallback ? { indexFallback: true, ...(degradedReason ? { degradedReason } : {}) } : {}),
          hasErrors: errors.length > 0,
          errors,
          results,
        });
      }

      // Workspace file browser API
      if (req.method === 'GET' && pathname === '/api/fs/roots') {
        return sendJson(res, 200, {
          ok: true,
          defaultHost: config.sshHost,
          roots: getRoots(),
        });
      }

      if (req.method === 'GET' && pathname === '/api/fs/tree') {
        const target = (u.searchParams.get('path') || '').trim();
        const filter = (u.searchParams.get('filter') || '').trim();
        return sendJson(res, 200, listDirectory(target, getRoots(), filter));
      }

      if (req.method === 'GET' && pathname === '/api/fs/file') {
        const target = (u.searchParams.get('path') || '').trim();
        return sendJson(res, 200, readFileSafe(target, getRoots(), { maxFileBytes: config.maxFileBytes }));
      }

      if (req.method === 'GET' && pathname === '/api/fs/raw') {
        const target = (u.searchParams.get('path') || '').trim();
        const media = readRawMediaSafe(target, getRoots(), { maxImageBytes: config.maxImageBytes });
        const headers = securityHeaders({
          'Content-Type': media.mime,
          'Content-Length': String(media.buffer.length),
          'Cache-Control': 'private, max-age=60',
        });
        if (media.ext === '.svg') {
          headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
        }
        res.writeHead(200, headers);
        return res.end(media.buffer);
      }

      // Unified Session Source API: /api/sources/:sourceId/...
      const srcMatch = pathname.match(/^\/api\/sources\/([^/]+)\/(.+)$/);
      if (srcMatch) {
        const sourceId = decodeUriPart(srcMatch[1]);
        const rest = srcMatch[2];
        const adapter = registry.get(sourceId);
        if (!adapter) return sendJson(res, 404, { ok: false, error: `Unknown or unavailable source: ${sourceId}` });

        if (req.method === 'GET' && rest === 'groups') {
          return sendJson(res, 200, { ok: true, items: await adapter.listGroups() });
        }

        if (req.method === 'GET' && rest === 'sessions') {
          const q = (u.searchParams.get('q') || '').trim();
          const group = (u.searchParams.get('group') || '').trim();
          const role = (u.searchParams.get('role') || '').trim();
          const regex = ['1', 'true', 'yes'].includes(u.searchParams.get('regex') || '');
          if (regex && q) {
            compileUserRegex(q, 'i');
          }
          const since = (u.searchParams.get('since') || '').trim();
          const until = (u.searchParams.get('until') || '').trim();
          const limit = Math.max(1, Math.min(500, Number(u.searchParams.get('limit') || '100') || 100));
          const data = q
            ? await adapter.searchSessions({ q, group, role, regex, since, until, limit })
            : await adapter.listSessions({ group, since, until, limit });
          const filteredItems = filterByDateRange(data.items || [], since, until).slice(0, limit);
          return sendJson(res, 200, { ok: true, ...data, truncated: Boolean(data.truncated), items: filteredItems });
        }

        if (req.method === 'POST' && rest === 'recall') {
          const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
          if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
          if (typeof adapter.recallSession !== 'function') {
            return sendJson(res, 400, { ok: false, error: `Source "${sourceId}" does not support recall` });
          }
          const body = await readJsonBody(req);
          const out = await adapter.recallSession(body.id || body.sid, { restart: Boolean(body.restart) });
          return sendJson(res, 200, out);
        }

        if (req.method === 'GET' && rest.startsWith('sessions/')) {
          const sub = decodeUriPart(rest.slice('sessions/'.length));
          if (sub.endsWith('/export.md')) {
            const sid = sub.slice(0, -'/export.md'.length);
            const detail = await adapter.getSessionDetail(sid);
            if (!detail) return sendJson(res, 404, { ok: false, error: 'Session not found' });
            const md = renderSessionMarkdown(detail, { redact: true });
            const datePrefix = String(detail.createdAt || 'session').slice(0, 10).replace(/[^0-9-]/g, '') || 'session';
            const fname = `${sanitizeDownloadToken(sourceId, 'source')}_${datePrefix}_${sanitizeDownloadToken(sid.slice(0, 8), 'session')}.md`;
            res.writeHead(
              200,
              securityHeaders({
                'Content-Type': 'text/markdown; charset=utf-8',
                'Content-Disposition': `attachment; filename="${fname}"`,
                'Cache-Control': 'no-store',
              }),
            );
            return res.end(md);
          }

          const detail = await adapter.getSessionDetail(sub);
          if (!detail) return sendJson(res, 404, { ok: false, error: 'Session not found' });
          return sendJson(res, 200, { ok: true, ...detail });
        }
      }

      // MCP Search Inspector API
      if (req.method === 'GET' && pathname === '/api/mcp/search') {
        const q = (u.searchParams.get('q') || '').trim();
        const mode = u.searchParams.get('mode') || 'hybrid';
        const scope = u.searchParams.get('scope') || 'curated';
        const maxResults = u.searchParams.get('max_results') || '20';
        if (!q) return sendJson(res, 400, { ok: false, error: 'Missing query' });
        const out = await runMcpModeSearch(mode, q, scope, maxResults);
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (req.method === 'GET' && pathname === '/api/mcp/compare') {
        const q = (u.searchParams.get('q') || '').trim();
        const scope = u.searchParams.get('scope') || 'curated';
        const maxResults = u.searchParams.get('max_results') || '15';
        if (!q) return sendJson(res, 400, { ok: false, error: 'Missing query' });
        const [docsOut, semOut, hybOut] = await Promise.all([
          runMcpModeSearch('docs', q, scope, maxResults),
          runMcpModeSearch('semantic', q, scope, maxResults),
          runMcpModeSearch('hybrid', q, scope, maxResults),
        ]);
        const rows = buildComparisonMatrix({
          docs: docsOut.hits,
          semantic: semOut.hits,
          hybrid: hybOut.hits,
        });
        return sendJson(res, 200, {
          ok: true,
          query: q,
          scope,
          timings: { docs: docsOut.elapsedMs, semantic: semOut.elapsedMs, hybrid: hybOut.elapsedMs },
          counts: { docs: docsOut.hits.length, semantic: semOut.hits.length, hybrid: hybOut.hits.length },
          rows,
        });
      }

      if (req.method === 'GET' && pathname === '/api/mcp/doc') {
        const repo = u.searchParams.get('repo') || '';
        const docPath = u.searchParams.get('path') || '';
        const uri = u.searchParams.get('uri') || '';
        const sid = (u.searchParams.get('sid') || '').trim().toLowerCase();
        if ((!repo || !docPath) && !uri) {
          return sendJson(res, 400, { ok: false, error: 'Missing repo/path or uri' });
        }
        try {
          await mcp.ensureConnected();
          const { toolName } = mcp.resolveModeCall('read');
          if (!toolName) throw new Error('Active MCP profile does not expose a document read tool');
          const prof = mcp.getProfile();
          const readArgs = buildMcpReadArgs(prof, { repo, path: docPath, uri, offset: 0, limit: 800 });
          const r1 = await mcp.callTool(toolName, readArgs);
          const toolErr = extractMcpToolError(r1);
          if (toolErr !== null) {
            const err = new Error(`MCP read tool "${toolName}" failed: ${redactText(toolErr)}`);
            err.statusCode = 502;
            throw err;
          }
          const blocks = Array.isArray(r1?.content) ? r1.content : [];
          const txt = blocks
            .map(b => (typeof b?.text === 'string' ? b.text : typeof b?.resource?.text === 'string' ? b.resource.text : ''))
            .filter(Boolean)
            .join('\n\n');
          if (!txt) {
            const err = new Error('Empty document');
            err.statusCode = 404;
            throw err;
          }
          return sendJson(res, 200, { ok: true, markdown: redactText(txt) });
        } catch (err) {
          const dsh = registry.get('dsh');
          if (dsh && sid) {
            const detail = dsh.getSessionDetail(sid);
            if (detail) return sendJson(res, 200, { ok: true, markdown: renderSessionMarkdown(detail, { redact: true }) });
          }
          throw err;
        }
      }

      if (req.method === 'POST' && pathname === '/api/mcp/call') {
        const csrf = checkPostCsrf(req, { loopbackOnly, authEnabled: Boolean(config.authToken) });
        if (!csrf.ok) return sendJson(res, 403, { ok: false, error: csrf.error });
        const parsed = await readJsonBody(req);
        const name = String(parsed.name || '').trim();
        if (!name) return sendJson(res, 400, { ok: false, error: 'Missing tool name' });
        if (
          parsed.arguments !== undefined &&
          parsed.arguments !== null &&
          (typeof parsed.arguments !== 'object' || Array.isArray(parsed.arguments))
        ) {
          return sendJson(res, 400, { ok: false, error: 'Invalid tool arguments (expected JSON object)' });
        }
        const toolArgs = parsed.arguments || {};
        const pathOnly = toolArgs.files_only === true || toolArgs.mode === 'path';
        const trace = await mcp.callToolWithTrace(name, toolArgs);
        const out = parseMcpToolResult(trace.result, { allowMarkdownFallback: true, pathOnly });
        if (out.isError) {
          return sendJson(res, 502, {
            ok: false,
            isError: true,
            error: out.error,
            toolName: name,
            elapsedMs: trace.elapsedMs,
            requestPayload: trace.requestPayload,
            rawText: out.rawText,
            hits: [],
          });
        }
        return sendJson(res, 200, {
          ok: true,
          toolName: name,
          elapsedMs: trace.elapsedMs,
          requestPayload: trace.requestPayload,
          rawText: out.rawText,
          hits: out.hits,
        });
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      const payload = { ok: false, error: redactText(err instanceof Error ? err.message : String(err)) };
      if (err?.isDir) {
        payload.isDir = true;
        payload.path = err.dirPath || '';
      }
      return sendJson(res, status, payload);
    }
  });

  const origClose = server.close.bind(server);
  server.close = cb => {
    mcp.close();
    if (ownsLocalIndex && localIndex) localIndex.close();
    server.closeAllConnections?.();
    return origClose(cb);
  };

  server.on('close', () => {
    mcp.close();
    if (ownsLocalIndex && localIndex) localIndex.close();
  });

  return {
    server,
    get config() { return config; },
    get registry() { return registry; },
    get mcp() { return mcp; },
    get localIndex() { return localIndex; },
    host: config.host,
    port: config.port,
    reloadRuntime,
  };
}
