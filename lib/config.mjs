/**
 * Configuration loader with zero private defaults, `mcpServers` compatibility,
 * and optional local SQLite FTS5 search index configuration.
 * Precedence: Programmatic options > CLI flags > Env vars > JSON config > Safe auto-discovery.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeListenHost } from './core/security.mjs';
import { extractMcpFromConfigObject } from './mcp/onboarding.mjs';

export function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function splitList(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(v => String(v).trim()).filter(Boolean);
  return String(val)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

export function discoverDefaultSources() {
  const home = os.homedir();
  const discovered = {
    t3Db: '',
    dshRoot: '',
    mdDirs: [],
    claudeDir: '',
    codexDir: '',
    geminiDir: '',
    opencodeDir: '',
  };

  const candT3 = path.join(home, '.t3', 'userdata', 'statev2.sqlite');
  if (fs.existsSync(candT3)) discovered.t3Db = candT3;

  const candClaude = path.join(home, '.claude', 'projects');
  if (fs.existsSync(candClaude)) discovered.claudeDir = candClaude;

  const candCodex = path.join(home, '.codex', 'sessions');
  if (fs.existsSync(candCodex)) discovered.codexDir = candCodex;

  const candGemini = path.join(home, '.gemini', 'tmp');
  if (fs.existsSync(candGemini)) discovered.geminiDir = candGemini;

  const candOpenCode = path.join(home, '.local', 'share', 'opencode', 'storage', 'session');
  if (fs.existsSync(candOpenCode)) discovered.opencodeDir = candOpenCode;

  return discovered;
}

export function loadConfigFile(configPath) {
  if (!configPath) return {};
  const resolved = path.resolve(expandHome(configPath));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  return JSON.parse(raw);
}

function resolvePortValue(...candidates) {
  for (const raw of candidates) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'string' && raw.trim() === '') continue;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      throw new Error(`Invalid port "${raw}" (expected an integer between 0 and 65535)`);
    }
    return n;
  }
  return 3080;
}

/**
 * Resolves full runtime configuration across options > CLI > env > config file > auto-discovery.
 * @param {{ cli?: object, env?: Record<string, string>, options?: object }} [inputs]
 */
export function resolveConfig({ cli = {}, env = process.env, options = {} } = {}) {
  const configPath = options.configPath || cli.config || env.ARCHIVE_VIEWER_CONFIG || '';
  const fileCfg = configPath ? loadConfigFile(configPath) : {};

  const disableAuto = Boolean(
    options.disableAutoDiscovery ??
    cli.noAutoDiscover ??
    fileCfg.disableAutoDiscovery ??
    (env.ARCHIVE_VIEWER_NO_AUTODISCOVER === '1')
  );
  const auto = disableAuto
    ? { t3Db: '', dshRoot: '', mdDirs: [], claudeDir: '', codexDir: '', geminiDir: '', opencodeDir: '' }
    : discoverDefaultSources();

  const host = normalizeListenHost(options.host || cli.host || env.HOST || fileCfg.host || '127.0.0.1') || '127.0.0.1';
  const port = resolvePortValue(options.port, cli.port, env.PORT, fileCfg.port);
  const sshHost = options.sshHost || cli.sshHost || env.VIEWER_SSH_HOST || fileCfg.sshHost || os.hostname();
  const hasExplicitAuthToken =
    options.authToken !== undefined ||
    cli.authToken !== undefined ||
    env.ARCHIVE_VIEWER_TOKEN !== undefined ||
    Object.hasOwn(fileCfg, 'authToken');
  const authToken = String(options.authToken ?? cli.authToken ?? env.ARCHIVE_VIEWER_TOKEN ?? fileCfg.authToken ?? '');
  const allowInsecureLan = Boolean(
    options.allowInsecureLan ?? cli.allowInsecureLan ?? fileCfg.allowInsecureLan ?? (env.ARCHIVE_VIEWER_ALLOW_INSECURE_LAN === '1')
  );
  const maxFileBytes = Number(
    options.maxFileBytes ?? env.VIEWER_MAX_FILE_BYTES ?? fileCfg.maxFileBytes ?? (2 * 1024 * 1024)
  );
  const maxImageBytes = Number(
    options.maxImageBytes ?? env.VIEWER_MAX_IMAGE_BYTES ?? fileCfg.maxImageBytes ?? (10 * 1024 * 1024)
  );

  // Local derived SQLite FTS5 index (enabled by default in normal user sessions; disabled in hermetic noAutoDiscover mode unless indexDbPath is explicitly provided)
  const explicitIndexDb = expandHome(
    options.indexDbPath ?? cli.indexDb ?? env.ARCHIVE_VIEWER_INDEX_DB ?? fileCfg.indexDbPath ?? ''
  );
  const disableLocalIndex = Boolean(
    options.localIndex === false ||
    cli.noLocalIndex ||
    fileCfg.localIndex === false ||
    env.ARCHIVE_VIEWER_NO_LOCAL_INDEX === '1'
  );
  const defaultIndexDb = !disableAuto && !disableLocalIndex
    ? path.join(os.homedir(), '.cache', 'agent-archive-viewer', 'search-index.sqlite')
    : '';
  const indexDbPath = disableLocalIndex ? '' : (explicitIndexDb || defaultIndexDb);

  const fileSources = fileCfg.sources || {};
  const t3Db = expandHome(
    options.t3Db ?? cli.t3Db ?? env.T3_STATE_DB ?? fileSources.t3?.dbPath ?? auto.t3Db
  );
  const dshRoot = expandHome(
    options.dshRoot ?? cli.dshRoot ?? env.DSH_ROOT ?? fileSources.dsh?.root ?? auto.dshRoot
  );
  const dshRecallCmd = expandHome(
    options.dshRecallCmd ?? cli.dshRecallCmd ?? env.RECALL_BIN ?? fileSources.dsh?.recallCmd ?? ''
  );
  const dshServiceName = options.dshServiceName ?? env.DSH_SERVICE_NAME ?? fileSources.dsh?.serviceName ?? '';
  const claudeDir = expandHome(
    options.claudeDir ?? cli.claudeDir ?? env.CLAUDE_PROJECTS_DIR ?? fileSources.claude?.dir ?? auto.claudeDir
  );
  const codexDir = expandHome(
    options.codexDir ?? cli.codexDir ?? env.CODEX_SESSIONS_DIR ?? fileSources.codex?.dir ?? auto.codexDir
  );
  const geminiDir = expandHome(
    options.geminiDir ?? cli.geminiDir ?? env.GEMINI_SESSIONS_DIR ?? fileSources.gemini?.dir ?? auto.geminiDir
  );
  const opencodeDir = expandHome(
    options.opencodeDir ?? cli.opencodeDir ?? env.OPENCODE_SESSIONS_DIR ?? fileSources.opencode?.dir ?? auto.opencodeDir
  );

  const aiderDirs = [
    ...splitList(fileSources.aider?.dirs || fileSources.aider?.dir),
    ...splitList(env.AIDER_DIRS),
    ...splitList(cli.aiderDirs),
    ...splitList(options.aiderDirs),
  ].map(expandHome);

  const mdDirs = [
    ...splitList(fileSources.markdown?.dirs || fileSources.markdown?.dir),
    ...splitList(env.ARCHIVE_MD_DIRS),
    ...splitList(cli.mdDirs),
    ...splitList(options.mdDirs),
  ].map(expandHome);

  const extraRoots = [
    ...(Array.isArray(fileCfg.workspaceRoots) ? fileCfg.workspaceRoots : []),
    ...splitList(env.VIEWER_FILE_ROOTS),
    ...splitList(cli.roots),
    ...(Array.isArray(options.workspaceRoots) ? options.workspaceRoots : []),
  ].map(r => (typeof r === 'string' ? { path: expandHome(r), kind: 'configured' } : { ...r, path: expandHome(r.path) }));

  const onlySources = splitList(options.onlySources || cli.only || env.ARCHIVE_VIEWER_ONLY);

  // Supports both native `mcp: { ... }` and pasted Claude/Cursor `mcpServers: { ... }`
  const fileMcp = extractMcpFromConfigObject(fileCfg);
  const optMcp = options.mcp ? extractMcpFromConfigObject({ mcp: options.mcp, mcpServers: options.mcpServers }) : extractMcpFromConfigObject({ mcpServers: options.mcpServers });
  const mcpArgsFromEnv = env.MCP_ARGS_JSON ? JSON.parse(env.MCP_ARGS_JSON) : undefined;
  const mcpHeadersFromEnv = env.MCP_HEADERS_JSON ? JSON.parse(env.MCP_HEADERS_JSON) : undefined;
  const cliMcpArgs = Array.isArray(cli.mcpArgs) && cli.mcpArgs.length > 0 ? cli.mcpArgs : undefined;
  const mcpUrl = String(optMcp.url ?? cli.mcpUrl ?? env.MCP_URL ?? fileMcp.url ?? '').trim();
  const rawMcpArgs = optMcp.args ?? cliMcpArgs ?? mcpArgsFromEnv ?? fileMcp.args ?? [];
  const mcp = {
    transport: optMcp.transport ?? fileMcp.transport ?? (mcpUrl ? 'http' : 'stdio'),
    url: mcpUrl,
    headers: { ...(fileMcp.headers || {}), ...(mcpHeadersFromEnv || {}), ...(cli.mcpHeaders || {}), ...(optMcp.headers || {}) },
    command: expandHome(optMcp.command ?? cli.mcpCmd ?? env.MCP_CMD ?? env.MCP_BIN ?? fileMcp.command ?? ''),
    args: Array.isArray(rawMcpArgs) ? rawMcpArgs.map(a => expandHome(String(a))) : [],
    profile: optMcp.profile ?? cli.mcpProfile ?? env.MCP_PROFILE ?? fileMcp.profile ?? 'auto',
    customProfile: optMcp.customProfile ?? fileMcp.customProfile ?? null,
    sessionRepo: optMcp.sessionRepo ?? fileMcp.sessionRepo ?? '',
    env: optMcp.env ?? fileMcp.env ?? null,
  };

  return {
    configPath,
    disableAutoDiscovery: disableAuto,
    indexDbPath,
    host,
    port,
    sshHost,
    authToken,
    hasExplicitAuthToken,
    allowInsecureLan,
    maxFileBytes,
    maxImageBytes,
    onlySources,
    workspaceRoots: extraRoots,
    sources: {
      t3: { dbPath: t3Db || '', includeBrain: fileSources.t3?.includeBrain !== false },
      dsh: { root: dshRoot || '', recallCmd: dshRecallCmd || '', serviceName: dshServiceName || '' },
      markdown: { dirs: [...new Set(mdDirs)] },
      claude: { dir: claudeDir || '' },
      codex: { dir: codexDir || '' },
      gemini: { dir: geminiDir || '' },
      aider: { dirs: [...new Set(aiderDirs)] },
      opencode: { dir: opencodeDir || '' },
    },
    mcp,
  };
}
