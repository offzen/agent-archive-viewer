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

export const KNOWN_SOURCE_IDS = Object.freeze([
  't3',
  'dsh',
  'markdown',
  'claude',
  'codex',
  'gemini',
  'aider',
  'opencode',
]);
const KNOWN_SOURCE_SET = new Set(KNOWN_SOURCE_IDS);

function splitList(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map(v => String(v).trim()).filter(Boolean);
  return String(val)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

/**
 * Normalizes and validates a source-filter list case-insensitively against `KNOWN_SOURCE_IDS`.
 * Never echoes unrecognized raw values so environment secrets cannot leak into stderr or JSON.
 * @param {unknown} raw
 * @param {string} [sourceLabel='ARCHIVE_VIEWER_ONLY']
 * @param {{ allowEmpty?: boolean }} [opts]
 * @returns {string[]}
 */
export function normalizeSourceFilterList(raw, sourceLabel = 'ARCHIVE_VIEWER_ONLY', { allowEmpty = true } = {}) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return [];
    const err = new Error(`Missing source ID for ${sourceLabel}. Valid sources: ${KNOWN_SOURCE_IDS.join(', ')}`);
    err.exitCode = 2;
    throw err;
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    if (allowEmpty) return [];
    const err = new Error(`Missing source ID for ${sourceLabel}. Valid sources: ${KNOWN_SOURCE_IDS.join(', ')}`);
    err.exitCode = 2;
    throw err;
  }
  if (Array.isArray(raw) && raw.length === 0 && allowEmpty) {
    return [];
  }
  const parts = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map(s => String(s ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    const err = new Error(`Missing source ID for ${sourceLabel}. Valid sources: ${KNOWN_SOURCE_IDS.join(', ')}`);
    err.exitCode = 2;
    throw err;
  }
  const unknownCount = parts.filter(p => !KNOWN_SOURCE_SET.has(p)).length;
  if (unknownCount > 0) {
    const err = new Error(
      `Unknown source ID(s) in ${sourceLabel} (${unknownCount} unrecognized). Valid sources: ${KNOWN_SOURCE_IDS.join(', ')}`,
    );
    err.exitCode = 2;
    throw err;
  }
  return [...new Set(parts)];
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

function parseEnvJsonArray(raw, envName) {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const err = new Error(`Invalid ${envName}: expected a valid JSON array`);
    err.exitCode = 2;
    throw err;
  }
  if (!Array.isArray(parsed)) {
    const err = new Error(`Invalid ${envName}: expected a JSON array`);
    err.exitCode = 2;
    throw err;
  }
  return parsed;
}

function parseEnvJsonObject(raw, envName) {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const err = new Error(`Invalid ${envName}: expected a valid plain JSON object`);
    err.exitCode = 2;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error(`Invalid ${envName}: expected a plain JSON object`);
    err.exitCode = 2;
    throw err;
  }
  return Object.fromEntries(
    Object.entries(parsed).filter(([k]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype'),
  );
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
    options.noAutoDiscover ??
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
  const disableLocalIndex = Boolean(
    options.localIndex === false ||
    cli.noLocalIndex ||
    fileCfg.localIndex === false ||
    env.ARCHIVE_VIEWER_NO_LOCAL_INDEX === '1'
  );
  const defaultIndexDb = !disableAuto && !disableLocalIndex
    ? path.join(os.homedir(), '.cache', 'agent-archive-viewer', 'search-index.sqlite')
    : '';
  // Preserve the suffix verbatim until the physical index path walk (including . and ..).
  const rawIndex = disableLocalIndex ? '' :
    options.indexDbPath ?? cli.indexDb ?? env.ARCHIVE_VIEWER_INDEX_DB ?? fileCfg.indexDbPath ?? defaultIndexDb;
  const indexDbPath = typeof rawIndex === 'string' && (rawIndex.startsWith('~/') || rawIndex.startsWith('~\\'))
    ? os.homedir() + path.sep + rawIndex.slice(2)
    : rawIndex === '~' ? os.homedir() : rawIndex;

  const fileSources = fileCfg.sources || {};
  const hasExplicitT3 = Boolean(
    options.t3Db !== undefined ||
    cli.t3Db !== undefined ||
    env.T3_STATE_DB !== undefined ||
    fileSources.t3?.dbPath,
  );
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
  const hasExplicitClaude = Boolean(
    options.claudeDir !== undefined ||
    cli.claudeDir !== undefined ||
    env.CLAUDE_PROJECTS_DIR !== undefined ||
    fileSources.claude?.dir,
  );
  const claudeDir = expandHome(
    options.claudeDir ?? cli.claudeDir ?? env.CLAUDE_PROJECTS_DIR ?? fileSources.claude?.dir ?? auto.claudeDir
  );
  const hasExplicitCodex = Boolean(
    options.codexDir !== undefined ||
    cli.codexDir !== undefined ||
    env.CODEX_SESSIONS_DIR !== undefined ||
    fileSources.codex?.dir,
  );
  const codexDir = expandHome(
    options.codexDir ?? cli.codexDir ?? env.CODEX_SESSIONS_DIR ?? fileSources.codex?.dir ?? auto.codexDir
  );
  const hasExplicitGemini = Boolean(
    options.geminiDir !== undefined ||
    cli.geminiDir !== undefined ||
    env.GEMINI_SESSIONS_DIR !== undefined ||
    fileSources.gemini?.dir,
  );
  const hasExplicitOpenCode = Boolean(
    options.opencodeDir !== undefined ||
    cli.opencodeDir !== undefined ||
    env.OPENCODE_SESSIONS_DIR !== undefined ||
    fileSources.opencode?.dir,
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

  const hasEnvOnly =
    env.ARCHIVE_VIEWER_ONLY !== undefined &&
    env.ARCHIVE_VIEWER_ONLY !== null &&
    String(env.ARCHIVE_VIEWER_ONLY).trim() !== '';
  const hasFileOnly =
    fileCfg.onlySources !== undefined &&
    fileCfg.onlySources !== null &&
    !(Array.isArray(fileCfg.onlySources) && fileCfg.onlySources.length === 0) &&
    !(typeof fileCfg.onlySources === 'string' && fileCfg.onlySources.trim() === '');

  const onlyInput = options.onlySources !== undefined
    ? { val: options.onlySources, label: 'onlySources', allowEmpty: true }
    : cli.only !== undefined
      ? { val: cli.only, label: cli.onlyFlag || '--source/--only', allowEmpty: false }
      : hasEnvOnly
        ? { val: env.ARCHIVE_VIEWER_ONLY, label: 'ARCHIVE_VIEWER_ONLY', allowEmpty: false }
        : hasFileOnly
          ? { val: fileCfg.onlySources, label: 'onlySources', allowEmpty: false }
          : null;
  const onlySources = onlyInput
    ? normalizeSourceFilterList(onlyInput.val, onlyInput.label, {
        allowEmpty: onlyInput.allowEmpty,
      })
    : [];

  // Supports both native `mcp: { ... }` and pasted Claude/Cursor `mcpServers: { ... }`
  const fileMcp = extractMcpFromConfigObject(fileCfg);
  const optMcp = options.mcp ? extractMcpFromConfigObject({ mcp: options.mcp, mcpServers: options.mcpServers }) : extractMcpFromConfigObject({ mcpServers: options.mcpServers });
  const mcpArgsFromEnv = parseEnvJsonArray(env.MCP_ARGS_JSON, 'MCP_ARGS_JSON');
  const mcpHeadersFromEnv = parseEnvJsonObject(env.MCP_HEADERS_JSON, 'MCP_HEADERS_JSON');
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
    // Keep raw trust inputs intact so every entry can fail closed consistently.
    protectedPaths: fileCfg.protectedPaths,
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
      t3: {
        dbPath: t3Db || '',
        includeBrain: fileSources.t3?.includeBrain !== false,
        autoDiscovered: Boolean(t3Db && !hasExplicitT3),
      },
      dsh: { root: dshRoot || '', recallCmd: dshRecallCmd || '', serviceName: dshServiceName || '' },
      markdown: { dirs: [...new Set(mdDirs)] },
      claude: { dir: claudeDir || '', autoDiscovered: Boolean(claudeDir && !hasExplicitClaude) },
      codex: { dir: codexDir || '', autoDiscovered: Boolean(codexDir && !hasExplicitCodex) },
      gemini: { dir: geminiDir || '', autoDiscovered: Boolean(geminiDir && !hasExplicitGemini) },
      aider: { dirs: [...new Set(aiderDirs)] },
      opencode: { dir: opencodeDir || '', autoDiscovered: Boolean(opencodeDir && !hasExplicitOpenCode) },
    },
    mcp,
  };
}
