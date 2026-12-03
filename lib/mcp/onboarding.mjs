/**
 * MCP Add-on Onboarding, `mcpServers` config compatibility,
 * host MCP client auto-discovery, cross-platform launch normalization,
 * and live JSON-RPC handshake diagnostics.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText } from '../core/redact.mjs';
import { createMcpBridge } from './http-bridge.mjs';

function expandHomeLocal(p, homeDir = os.homedir()) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homeDir, p.slice(2));
  return p;
}

export function isTrustedLocalVenvCli(repoRoot, venvCli, platform = process.platform, homeDir = os.homedir()) {
  try {
    const rootLst = fs.lstatSync(repoRoot);
    if (!rootLst.isDirectory()) return false;
    const venvDir = path.join(repoRoot, '.venv');
    const binDir = path.dirname(venvCli);
    const dirChain = [venvDir, binDir];
    const statsToCheck = [rootLst];
    for (const d of dirChain) {
      const lst = fs.lstatSync(d);
      if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
      statsToCheck.push(lst);
    }
    const cliLst = fs.lstatSync(venvCli);
    if (cliLst.isSymbolicLink() || !cliLst.isFile()) return false;
    statsToCheck.push(cliLst);

    const realRoot = (fs.realpathSync.native || fs.realpathSync)(repoRoot);
    const realCli = (fs.realpathSync.native || fs.realpathSync)(venvCli);
    if (platform !== 'win32') {
      const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;
      for (const st of statsToCheck) {
        if ((st.mode & 0o022) !== 0) return false;
        if (myUid >= 0 && st.uid !== 0 && st.uid !== myUid) return false;
      }
      if (!realCli.startsWith(realRoot + path.sep)) return false;
    } else {
      // Normalize separators so cross-platform win32 checks work identically on POSIX and Windows
      const canonWin = p => {
        let resolved;
        try {
          resolved = (fs.realpathSync.native || fs.realpathSync)(p);
        } catch {
          resolved = path.resolve(p);
        }
        return String(resolved).replace(/\//g, '\\').toLowerCase();
      };
      const normRoot = canonWin(realRoot);
      const normCli = canonWin(realCli);
      if (!normCli.startsWith(normRoot + '\\')) return false;
      // Reject world-shared Windows trees outside the current user's profile
      const homeNorm = homeDir ? canonWin(homeDir) : '';
      const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
      const sysDrive = (process.env.SystemDrive || path.parse(sysRoot).root || 'C:').replace(/[\\/]+$/, '');
      const sharedPrefixes = [
        process.env.PUBLIC || `${sysDrive}\\Users\\Public`,
        `${sysDrive}\\Temp`,
        path.join(sysRoot, 'Temp'),
        os.tmpdir(),
      ]
        .filter(Boolean)
        .map(canonWin);
      if (
        (!homeNorm || !normRoot.startsWith(homeNorm + '\\')) &&
        sharedPrefixes.some(p => normRoot === p || normRoot.startsWith(p + '\\'))
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform stdio launch normalizer (handles directory targets, `.js`/`.mjs` scripts,
 * and extensionless Node bin scripts such as `bin/mcp-server` on Windows/POSIX).
 */
export function normalizeMcpLaunchTarget(
  target,
  extraArgs = [],
  { homeDir = os.homedir(), platform = process.platform } = {},
) {
  const raw = expandHomeLocal(String(target || '').trim(), homeDir);
  const normExtraArgs = Array.isArray(extraArgs)
    ? extraArgs.map(a => expandHomeLocal(String(a), homeDir))
    : [];
  if (!raw) return { command: '', args: normExtraArgs };

  let resolved = raw;
  let repoRoot = '';
  if (raw.includes('/') || raw.includes('\\') || raw.startsWith('.')) {
    resolved = path.resolve(raw);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      repoRoot = resolved;
      const candidates = [
        path.join(resolved, 'bin', 'mcp-server'),
        path.join(resolved, 'bin', 'gitea-search-mcp'),
        path.join(resolved, 'dist', 'index.js'),
        path.join(resolved, 'src', 'index.js'),
        path.join(resolved, 'index.mjs'),
        path.join(resolved, 'index.js'),
      ];
      const found = candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
      if (!found) {
        throw new Error(`No MCP server entrypoint (e.g. bin/mcp-server) found inside directory: ${resolved}`);
      }
      resolved = found;
    } else if (path.basename(path.dirname(resolved)).toLowerCase() === 'bin') {
      repoRoot = path.dirname(path.dirname(resolved));
    }
  }

  let inferredEnv = undefined;
  if (repoRoot && fs.existsSync(repoRoot)) {
    const venvCli = platform === 'win32'
      ? path.join(repoRoot, '.venv', 'Scripts', 'gts.exe')
      : path.join(repoRoot, '.venv', 'bin', 'gts');
    if (isTrustedLocalVenvCli(repoRoot, venvCli, platform, homeDir)) {
      inferredEnv = { GITEA_SEARCH_CLI: venvCli };
    }
  }

  const ext = path.extname(resolved).toLowerCase();
  const base = path.basename(resolved).toLowerCase();
  const isNodeScript =
    ext === '.js' ||
    ext === '.mjs' ||
    ext === '.cjs' ||
    base === 'mcp-server' ||
    base === 'mcp-server-gitea-search' ||
    (() => {
      try {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const fd = fs.openSync(resolved, 'r');
          const buf = Buffer.alloc(64);
          fs.readSync(fd, buf, 0, 64, 0);
          fs.closeSync(fd);
          return /^#!.*\bnode\b/i.test(buf.toString('utf8'));
        }
      } catch {}
      return false;
    })();

  if (isNodeScript) {
    return {
      command: process.execPath,
      args: [resolved, ...normExtraArgs],
      ...(inferredEnv ? { env: inferredEnv } : {}),
    };
  }
  return {
    command: resolved,
    args: normExtraArgs,
    ...(inferredEnv ? { env: inferredEnv } : {}),
  };
}

/**
 * Extracts a normalized viewer `mcp` config block from either:
 * 1) `{ mcp: { command, args, url, ... } }`
 * 2) `{ mcpServers: { "gitea-search": { command, args, env, url, headers } } }` (Claude/Cursor format)
 * 3) `{ mcp: { mcpServers: { ... } } }`
 */
const TILDE_ENV_KEYS = new Set(['GITEA_MIRROR_ROOT', 'GITEA_SEARCH_CLI', 'GITEA_VENV_PATH', 'GITQ_VENV_PATH']);

function expandMcpEnvPaths(envObj, homeDir = os.homedir()) {
  if (!envObj || typeof envObj !== 'object') return null;
  const out = { ...envObj };
  for (const k of TILDE_ENV_KEYS) {
    if (typeof out[k] === 'string') {
      out[k] = expandHomeLocal(out[k], homeDir);
    }
  }
  return out;
}

export function extractMcpFromConfigObject(fileCfg = {}, { homeDir = os.homedir() } = {}) {
  if (!fileCfg || typeof fileCfg !== 'object') return {};
  const rawMcp = fileCfg.mcp && typeof fileCfg.mcp === 'object' ? fileCfg.mcp : {};
  const normalizeDirectMcp = obj => {
    const copy = { ...obj };
    if (typeof copy.command === 'string') copy.command = expandHomeLocal(copy.command, homeDir);
    if (Array.isArray(copy.args)) copy.args = copy.args.map(a => expandHomeLocal(String(a), homeDir));
    if (copy.env && typeof copy.env === 'object') copy.env = expandMcpEnvPaths(copy.env, homeDir);
    return copy;
  };
  const serversMap =
    (rawMcp.mcpServers && typeof rawMcp.mcpServers === 'object' && rawMcp.mcpServers) ||
    (fileCfg.mcpServers && typeof fileCfg.mcpServers === 'object' && fileCfg.mcpServers) ||
    null;

  if (!serversMap) return normalizeDirectMcp(rawMcp);

  const entries = Object.entries(serversMap).filter(([, v]) => v && typeof v === 'object');
  if (entries.length === 0) return normalizeDirectMcp(rawMcp);

  // Prefer gitea-search / search-named server if multiple entries exist in pasted mcpServers
  const preferred =
    entries.find(([k]) => /^gitea-search/i.test(k)) ||
    entries.find(([k]) => /search|rag|docs|archive/i.test(k)) ||
    entries[0];

  const [serverName, spec] = preferred;
  const rawUrl = String(spec.url || spec.serverUrl || '').trim();
  const merged = {
    serverName,
    transport: spec.transport || (rawUrl ? 'http' : 'stdio'),
    url: rawUrl,
    headers: spec.headers && typeof spec.headers === 'object' ? { ...spec.headers } : {},
    command: expandHomeLocal(spec.command || '', homeDir),
    args: Array.isArray(spec.args) ? spec.args.map(a => expandHomeLocal(String(a), homeDir)) : [],
    env: spec.env && typeof spec.env === 'object' ? expandMcpEnvPaths(spec.env, homeDir) : null,
    profile: rawMcp.profile || spec.profile || 'auto',
    customProfile: rawMcp.customProfile || spec.customProfile || null,
    sessionRepo: rawMcp.sessionRepo || spec.sessionRepo || '',
  };
  const overrides = normalizeDirectMcp(
    Object.fromEntries(Object.entries(rawMcp).filter(([k, v]) => k !== 'mcpServers' && v !== undefined)),
  );
  return { ...merged, ...overrides };
}

function getClientConfigPaths(homeDir) {
  const list = [
    { label: 'Cursor (~/.cursor/mcp.json)', file: path.join(homeDir, '.cursor', 'mcp.json') },
    { label: 'Claude Code (~/.claude.json)', file: path.join(homeDir, '.claude.json') },
    { label: 'Claude Desktop (Linux)', file: path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json') },
    { label: 'Claude Desktop (macOS)', file: path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json') },
    { label: 'Windsurf (~/.codeium/windsurf/mcp_config.json)', file: path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json') },
  ];
  if (process.env.APPDATA) {
    list.push({ label: 'Claude Desktop (Windows)', file: path.join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json') });
  }
  return list;
}

function isLikelySearchServer(name, spec) {
  const hay = `${name} ${spec?.command || ''} ${(spec?.args || []).join(' ')} ${spec?.url || ''}`.toLowerCase();
  return /gitea-search|gts|search|rag|knowledge|docs|qdrant|zoekt|sourcegraph/.test(hay);
}

function summarizeSpec(mcpSpec) {
  if (mcpSpec.url) {
    try {
      const u = new URL(mcpSpec.url);
      return redactText(`${u.protocol}//${u.host}${u.pathname}`);
    } catch {
      return redactText(String(mcpSpec.url).replace(/\/\/[^@/]+@/, '//***@').split('?')[0]);
    }
  }
  const cmd = path.basename(mcpSpec.command || '');
  const firstArg = mcpSpec.args?.[0] || '';
  return redactText(firstArg ? `${cmd} ${firstArg}` : cmd);
}

/**
 * Read-only scan for existing MCP search installations on the host machine
 * (client `mcpServers` configs + common local clone locations).
 * Never exposes environment secret values in `publicSummary`.
 */
export function discoverHostMcpCandidates({
  homeDir = os.homedir(),
  extraDirs = [],
  includeOpt = true,
} = {}) {
  const candidates = [];
  const seenKeys = new Set();

  for (const { label, file } of getClientConfigPaths(homeDir)) {
    if (!fs.existsSync(file)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const servers = parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null;
    if (!servers) continue;
    for (const [name, spec] of Object.entries(servers)) {
      if (!spec || typeof spec !== 'object') continue;
      if (!isLikelySearchServer(name, spec)) continue;
      const mcp = extractMcpFromConfigObject({ mcpServers: { [name]: spec } }, { homeDir });
      if (!mcp.command && !mcp.url) continue;
      const dedupeKey = `${mcp.url || ''}|${mcp.command || ''}|${(mcp.args || []).join(' ')}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      candidates.push({
        id: `client:${name}`,
        kind: 'client-config',
        serverName: name,
        sourceLabel: label,
        sourcePath: file,
        displayCommand: summarizeSpec(mcp),
        hasEnvKeys: mcp.env ? Object.keys(mcp.env) : [],
        mcpConfig: mcp,
      });
    }
  }

  const dirProbes = [
    path.join(homeDir, 'gitea-search-mcp'),
    path.join(homeDir, 'projects', 'gitea-search-mcp'),
    path.join(homeDir, 'src', 'gitea-search-mcp'),
    ...(includeOpt ? ['/opt/gitea-search-mcp', '/usr/local/share/gitea-search-mcp'] : []),
    ...extraDirs.map(d => expandHomeLocal(d, homeDir)),
  ];

  for (const dir of dirProbes) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      const norm = normalizeMcpLaunchTarget(dir, [], { homeDir });
      const dedupeKey = `|${norm.command}|${norm.args.join(' ')}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      candidates.push({
        id: `dir:${path.basename(dir)}`,
        kind: 'local-dir',
        serverName: 'gitea-search-mcp',
        sourceLabel: `Local repository (${dir})`,
        sourcePath: dir,
        displayCommand: summarizeSpec(norm),
        hasEnvKeys: norm.env ? Object.keys(norm.env) : [],
        mcpConfig: {
          transport: 'stdio',
          command: norm.command,
          args: norm.args,
          profile: 'auto',
          ...(norm.env ? { env: norm.env } : {}),
        },
      });
    } catch {}
  }

  return candidates;
}

export function sanitizeCandidatesForApi(candidates = []) {
  return candidates.map(c => ({
    id: c.id,
    kind: c.kind,
    serverName: c.serverName,
    sourceLabel: c.sourceLabel,
    displayCommand: c.displayCommand,
    envKeys: c.hasEnvKeys || [],
  }));
}

export function diagnoseMcpError(errMessage = '') {
  const msg = String(errMessage || '');
  if (/jieba|DEPENDENCY_MISSING|No module named/i.test(msg)) {
    return "Missing Python FTS dependency ('jieba'). Run: python3 -m venv .venv && .venv/bin/pip install '.[fts]' inside your gitea-search-mcp directory, then re-run `archive-viewer mcp link`.";
  }
  if (/not configured or not found|ENOENT/i.test(msg)) {
    return 'MCP server executable or script path does not exist. Verify the directory path or run `archive-viewer mcp scan`.';
  }
  if (/ECONNREFUSED|fetch failed/i.test(msg)) {
    return 'Cannot reach HTTP MCP endpoint. Check that the remote MCP server is running and the URL/port is reachable.';
  }
  if (/initialize rejected|tools\/list failed/i.test(msg)) {
    return 'MCP server rejected the JSON-RPC handshake or tool discovery. Verify protocol compatibility and required server environment variables.';
  }
  if (/timeout/i.test(msg)) {
    return 'MCP initialize timed out (12s). Ensure the target command speaks JSON-RPC 2.0 over stdio without interactive prompts.';
  }
  return 'Check MCP command, arguments, and environment variables (e.g. GITEA_MIRROR_ROOT), then run `archive-viewer doctor --probe-mcp`.';
}

export async function probeMcpConnection(mcpConfig, { timeoutMs = 10000 } = {}) {
  const bridge = createMcpBridge(mcpConfig);
  if (!bridge.isConfigured()) {
    return {
      ok: false,
      configured: false,
      error: 'MCP is not configured (empty command and URL)',
      remediation: 'Run `archive-viewer mcp scan` or `archive-viewer mcp link <path-to-gitea-search-mcp>`.',
    };
  }
  const timer = setTimeout(() => bridge.close(), timeoutMs);
  try {
    await bridge.ensureConnected();
    const prof = bridge.getProfile();
    return {
      ok: true,
      configured: true,
      transport: bridge.transport || 'stdio',
      profile: prof.id,
      profileLabel: prof.label,
      serverInfo: bridge.serverInfo,
      capabilities: prof.capabilities,
      toolsListSupported: bridge.toolsListSupported,
      discoveredTools: bridge.discoveredTools.map(t => t.name),
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      configured: true,
      transport: bridge.transport || 'stdio',
      error,
      remediation: diagnoseMcpError(error),
    };
  } finally {
    clearTimeout(timer);
    bridge.close();
  }
}
