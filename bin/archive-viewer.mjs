#!/usr/bin/env node
/**
 * Unified CLI for Agent Archive Viewer.
 * Subcommands: serve (default), init, search, export, doctor, index (status | rebuild | vacuum | drop), mcp (scan | link | probe).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  KNOWN_SOURCE_IDS,
  discoverDefaultSources,
  expandHome,
  resolveConfig,
} from '../lib/config.mjs';
import { parseDateBound } from '../lib/core/date-filter.mjs';
import { renderSessionMarkdown } from '../lib/core/export.mjs';
import { resolveCanonicalPath } from '../lib/core/fs-browser.mjs';
import { compileUserRegex } from '../lib/core/query-utils.mjs';
import { redactText } from '../lib/core/redact.mjs';
import { formatUrlHost } from '../lib/core/security.mjs';
import {
  discoverHostMcpCandidates,
  normalizeMcpLaunchTarget,
  probeMcpConnection,
} from '../lib/mcp/onboarding.mjs';

const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

async function ensureNodeSqliteAndLoadCore(wantJson = false) {
  try {
    await import('node:sqlite');
  } catch {
    const msg =
      `Built-in module "node:sqlite" is unavailable in Node.js ${process.version}. ` +
      'Please upgrade to Node.js >=22.16.0 (Node 22 LTS or 24 LTS) to run agent-archive-viewer.';
    if (wantJson) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      console.error(`[agent-archive-viewer] ${msg}`);
    }
    process.exit(1);
  }
  const [localIndexMod, sourcesMod, serverMod] = await Promise.all([
    import('../lib/core/local-index.mjs'),
    import('../lib/sources/index.mjs'),
    import('../lib/server.mjs'),
  ]);
  return { ...localIndexMod, ...sourcesMod, ...serverMod };
}

function writePrivateFile(filePath, content) {
  const target = path.resolve(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, target);
  try { fs.chmodSync(target, 0o600); } catch {}
  return target;
}

function buildDefaultSourcesBlock(auto) {
  return {
    t3: { dbPath: auto.t3Db || '', includeBrain: true },
    dsh: { root: auto.dshRoot || '', recallCmd: '' },
    markdown: { dirs: [] },
    claude: { dir: auto.claudeDir || '' },
    codex: { dir: auto.codexDir || '' },
    gemini: { dir: auto.geminiDir || '' },
    aider: { dirs: [] },
    opencode: { dir: auto.opencodeDir || '' },
  };
}

function printHelp() {
  console.log(`agent-archive-viewer v${PKG.version}
Zero-dependency local-first archive workbench for AI coding agent sessions, workspace files & optional MCP search.

Usage:
  archive-viewer [serve] [options]
  archive-viewer init [--out archive-viewer.local.json] [--with-mcp]
  archive-viewer search <query> [--source t3|dsh|markdown|claude|codex|gemini|aider|opencode] [--role user|assistant] [--regex] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--limit 20] [--json]
  archive-viewer export <source> <session-id> [-o out.md] [--no-frontmatter] [--no-timestamps]
  archive-viewer doctor [--config path] [--probe-mcp] [--strict]
  archive-viewer index <status|rebuild|vacuum|drop> [--config path] [--index-db path] [--json]
  archive-viewer mcp scan [--json]
  archive-viewer mcp link [dir-or-cmd] [--mirror-root dir] [--owners org1,org2] [--no-probe] [--config archive-viewer.local.json]
  archive-viewer mcp probe [--config path]

Options:
  --config <path>          Path to archive-viewer.json (supports native or Claude/Cursor mcpServers format)
  --host <addr>            Listen address (default: 127.0.0.1)
  --port <num>             Listen port (default: 3080)
  --ssh-host <alias>       Default SSH host alias for external Remote-SSH IDE links
  --only, --source <list>  Comma-separated sources to enable (e.g. t3,dsh,markdown)
  --role <role>            Filter CLI search by message role (user | assistant)
  --regex                  Enable safe regular expression matching in CLI search
  --since <YYYY-MM-DD>     Filter CLI search by inclusive start date/ISO timestamp
  --until <YYYY-MM-DD>     Filter CLI search by inclusive end date/ISO timestamp
  --limit <num>            Maximum CLI search results per source (default: 20)
  -o, --out <path>         Output file path for init / export / mcp link (written as 0600)
  --no-frontmatter         Omit YAML frontmatter block in export output
  --no-timestamps          Omit session/message timestamps in export output
  --t3-db <path>           Path to T3 Code statev2.sqlite
  --dsh-root <path>        Path to DSH root (state/.dsh + cold-vault)
  --dsh-recall <path>      Optional path to dsh-recall script
  --md-dir <path>          Add a Markdown archive directory (repeatable)
  --claude-dir <path>      Path to Claude Code projects dir (~/.claude/projects)
  --codex-dir <path>       Path to Codex CLI sessions dir (~/.codex/sessions)
  --gemini-dir <path>      Path to Gemini CLI chats dir (~/.gemini/tmp)
  --aider-dir <path>       Add a directory scanned for .aider.chat.history.md (repeatable)
  --opencode-dir <path>    Path to OpenCode session storage dir
  --root <path>            Allow an extra read-only workspace root (repeatable)
  --index-db <path>        Path to local SQLite FTS5 cache DB (also used by index subcommands; reindex aliases rebuild)
  --no-local-index         Disable local derived SQLite FTS5 index
  --mcp-cmd <cmd>          Optional read-only stdio MCP server command
  --mcp-arg <arg>          Append argument for --mcp-cmd (repeatable)
  --mcp-url <url>          Optional read-only Streamable HTTP/SSE MCP server URL
  --mcp-header <K:V>       Optional HTTP header for --mcp-url (repeatable)
  --mcp-profile <name>     auto | generic-search | gitea-search-v2 | gitea-search-v2.1 | <custom>
  --mirror-root <dir>      Set GITEA_MIRROR_ROOT during mcp link
  --owners <list>          Set GITEA_OWNERS comma-separated allowlist during mcp link
  --probe-mcp              Run live MCP handshake probe during doctor (exits 1 if probe fails)
  --strict                 Exit 1 in doctor if SQLite FTS5, local index, or any source check is unhealthy
  --no-probe               Skip live MCP handshake check during mcp link
  --with-mcp               Import first detected host MCP candidate during init
  --json                   Emit machine-readable JSON output (search, index, mcp scan)
  --auth-token <token>     Enable Bearer/Cookie auth (required for non-loopback bind)
  --allow-insecure-lan     Explicitly allow non-loopback bind without auth token
  --no-auto-discover       Disable automatic home-directory source discovery
  -v, --version            Show version
  -h, --help               Show this help
`);
}

function expandEqualsFlags(rawArgv) {
  const out = [];
  for (let i = 0; i < rawArgv.length; i++) {
    const a = rawArgv[i];
    if (a === '--') {
      out.push(...rawArgv.slice(i));
      break;
    }
    if (a.startsWith('--') && a.includes('=')) {
      const eq = a.indexOf('=');
      out.push(a.slice(0, eq), a.slice(eq + 1));
    } else {
      out.push(a);
    }
  }
  return out;
}

const KNOWN_SOURCE_SET = new Set(KNOWN_SOURCE_IDS);

function projectCliSearchHit(hit) {
  return {
    id: redactText(String(hit.id || '')),
    source: String(hit.source || ''),
    title: redactText(String(hit.title || '')),
    group: redactText(String(hit.group || '')),
    ...(hit.workspace ? { workspace: redactText(String(hit.workspace)) } : {}),
    ...(hit.provider ? { provider: String(hit.provider) } : {}),
    ...(hit.role ? { role: String(hit.role) } : {}),
    ...(hit.snippet !== undefined ? { snippet: redactText(String(hit.snippet || '')) } : {}),
    ...(hit.relPath !== undefined ? { relPath: redactText(String(hit.relPath || '')) } : {}),
    ...(hit.sizeKB !== undefined ? { sizeKB: hit.sizeKB } : {}),
    ...(hit.messageCount !== undefined ? { messageCount: hit.messageCount } : {}),
    ...(hit.createdAt ? { createdAt: redactText(String(hit.createdAt)) } : {}),
    ...(hit.updatedAt ? { updatedAt: redactText(String(hit.updatedAt)) } : {}),
  };
}

export function parseCli(rawArgv) {
  const argv = expandEqualsFlags(rawArgv);
  const cli = { mdDirs: [], aiderDirs: [], roots: [], mcpArgs: [], mcpHeaders: {}, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      cli.positional.push(...argv.slice(i + 1));
      break;
    }
    const requireVal = flag => {
      if (i + 1 >= argv.length) throw new CliUsageError(`Missing value for option ${flag}`);
      const val = argv[++i];
      if (val === undefined || val === '') throw new CliUsageError(`Empty value for option ${flag}`);
      return val;
    };
    if (a === '-h' || a === '--help') cli.help = true;
    else if (a === '-v' || a === '--version') cli.version = true;
    else if (a === '--config') cli.config = requireVal(a);
    else if (a === '--host') cli.host = requireVal(a);
    else if (a === '--ssh-host') cli.sshHost = requireVal(a);
    else if (a === '--port') {
      const raw = requireVal(a);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new CliUsageError(`Invalid --port "${raw}" (expected integer 0-65535)`);
      }
      cli.port = n;
    } else if (a === '--only' || a === '--source') {
      cli.only = requireVal(a);
      cli.onlyFlag = a;
    } else if (a === '--role') {
      const roleVal = requireVal(a).trim().toLowerCase();
      if (roleVal !== 'user' && roleVal !== 'assistant') {
        throw new CliUsageError(`Invalid --role "${roleVal}" (expected user or assistant)`);
      }
      cli.role = roleVal;
    }
    else if (a === '--regex') cli.regex = true;
    else if (a === '--t3-db') cli.t3Db = requireVal(a);
    else if (a === '--dsh-root') cli.dshRoot = requireVal(a);
    else if (a === '--dsh-recall') cli.dshRecallCmd = requireVal(a);
    else if (a === '--md-dir') cli.mdDirs.push(requireVal(a));
    else if (a === '--claude-dir') cli.claudeDir = requireVal(a);
    else if (a === '--codex-dir') cli.codexDir = requireVal(a);
    else if (a === '--gemini-dir') cli.geminiDir = requireVal(a);
    else if (a === '--aider-dir') cli.aiderDirs.push(requireVal(a));
    else if (a === '--opencode-dir') cli.opencodeDir = requireVal(a);
    else if (a === '--root') cli.roots.push(requireVal(a));
    else if (a === '--index-db') cli.indexDb = requireVal(a);
    else if (a === '--no-local-index') cli.noLocalIndex = true;
    else if (a === '--mcp-cmd') cli.mcpCmd = requireVal(a);
    else if (a === '--mcp-arg') cli.mcpArgs.push(requireVal(a));
    else if (a === '--mcp-url') cli.mcpUrl = requireVal(a);
    else if (a === '--mcp-header') {
      const kv = requireVal(a);
      const idx = kv.indexOf(':');
      if (idx <= 0) throw new CliUsageError(`Invalid --mcp-header "${kv}" (expected Header:Value)`);
      cli.mcpHeaders[kv.slice(0, idx).trim()] = kv.slice(idx + 1).trim();
    } else if (a === '--mcp-profile') cli.mcpProfile = requireVal(a);
    else if (a === '--mirror-root') cli.mirrorRoot = requireVal(a);
    else if (a === '--owners') cli.owners = requireVal(a);
    else if (a === '--probe-mcp') cli.probeMcp = true;
    else if (a === '--strict') cli.strict = true;
    else if (a === '--no-probe') cli.noProbe = true;
    else if (a === '--with-mcp') cli.withMcp = true;
    else if (a === '--json') cli.json = true;
    else if (a === '--auth-token') cli.authToken = requireVal(a);
    else if (a === '--allow-insecure-lan') cli.allowInsecureLan = true;
    else if (a === '--no-auto-discover') cli.noAutoDiscover = true;
    else if (a === '--no-frontmatter') cli.noFrontmatter = true;
    else if (a === '--no-timestamps') cli.noTimestamps = true;
    else if (a === '--out' || a === '-o') cli.out = requireVal(a);
    else if (a === '--limit') {
      const raw = requireVal(a);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new CliUsageError(`Invalid --limit "${raw}" (expected positive integer)`);
      }
      cli.limit = n;
    } else if (a === '--since') {
      const raw = requireVal(a).trim();
      if (parseDateBound(raw, false) === null) {
        throw new CliUsageError('Invalid --since date parameter (expected YYYY-MM-DD or ISO-8601 timestamp)');
      }
      cli.since = raw;
    } else if (a === '--until') {
      const raw = requireVal(a).trim();
      if (parseDateBound(raw, true) === null) {
        throw new CliUsageError('Invalid --until date parameter (expected YYYY-MM-DD or ISO-8601 timestamp)');
      }
      cli.until = raw;
    }
    else if (a.startsWith('-')) {
      throw new CliUsageError(`Unknown option: ${a} (pass --help for supported flags)`);
    } else {
      cli.positional.push(a);
    }
  }
  return cli;
}

function handleIndexCommand(cli, core) {
  const rawAction = String(cli.positional[0] || '').trim().toLowerCase();
  if (!rawAction || cli.positional.length > 1 || !['status', 'rebuild', 'reindex', 'vacuum', 'drop'].includes(rawAction)) {
    throw new CliUsageError(
      'Usage: archive-viewer index <status|rebuild|vacuum|drop> [--config path] [--index-db path] [--json]',
    );
  }
  const action = rawAction === 'reindex' ? 'rebuild' : rawAction;
  const config = resolveConfig({ cli });

  if (action === 'status') {
    const statusPayload = core.inspectDerivedIndexStatus(config.indexDbPath, { config, protectedPaths: config.protectedPaths ?? [] });
    if (!statusPayload.ok) process.exitCode = 1;
    if (cli.json) {
      console.log(JSON.stringify(statusPayload, null, 2));
    } else {
      console.log(`[index status] dbPath=${statusPayload.dbPath || '(disabled)'}`);
      const shown = value => value == null ? 'unknown' : value;
      console.log('  exists=' + shown(statusPayload.exists) + ' dbBytes=' + shown(statusPayload.dbBytes) + ' walBytes=' + shown(statusPayload.walBytes) + ' shmBytes=' + shown(statusPayload.shmBytes));
      console.log('  indexedDocs=statistics unavailable fts5Supported=' + statusPayload.fts5Supported);
      console.log('  lastSyncAt=statistics unavailable degradedReason=' + (statusPayload.degradedReason || 'none'));
    }
    return;
  }

  if (!config.indexDbPath) {
    throw new Error('Derived SQLite index path is unset or disabled. Pass --index-db <path> or configure indexDbPath.');
  }

  const operationName = action === 'reindex' ? 'rebuild' : action;
  const admission = core.admitIndexPath(config.indexDbPath, {
    purpose: 'maintenance', operation: operationName, config, protectedPaths: config.protectedPaths ?? [],
  });
  if (!admission.ok) throw Object.assign(new Error(admission.reason || 'Refusing index path'), { code: 'EINDEXDIRPOLICY', exitCode: 3 });
  const absDb = admission.path;
  if (action === 'drop' && admission.absent) {
    const out = { ok: true, action: 'drop', dbPath: absDb, removed: false, removedFiles: [] };
    if (cli.json) console.log(JSON.stringify(out, null, 2));
    else console.log('[index drop] Already absent (no-op)');
    return;
  }
  const maintenanceLock = core.acquireIndexMaintenanceLock(admission);

  const statFileBytes = fp => {
    try {
      const st = fs.lstatSync(fp);
      return st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  };

  // drop / rebuild unlink the index files: hold the cross-process maintenance lock, which refuses
  // while any other process (a running server, worker or CLI search) holds the index open (AUD-034-08).
  try {
    runIndexAction(action, rawAction, cli, core, config, absDb, statFileBytes, maintenanceLock);
  } finally {
    maintenanceLock?.release();
  }
}

function runIndexAction(action, rawAction, cli, core, config, absDb, statFileBytes, maintenanceLock) {
  if (action === 'drop') {
    const { removedFiles } = core.removeDerivedIndexFiles(absDb, { config, protectedPaths: config.protectedPaths ?? [], owner: maintenanceLock, removeMarker: true });
    const out = {
      ok: true,
      action: 'drop',
      dbPath: absDb,
      removed: removedFiles.length > 0,
      removedFiles,
    };
    if (cli.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`[index drop] ${removedFiles.length ? `Removed ${removedFiles.join(', ')}` : 'Already absent (no-op)'}`);
    }
    return;
  }

  if (action === 'vacuum') {
    const beforeBytes = statFileBytes(absDb);
    const localIndex = core.createLocalSearchIndex({ dbPath: absDb, config, protectedPaths: config.protectedPaths ?? [], maintenanceOwner: maintenanceLock });
    let afterStats;
    let vac;
    try {
      vac = localIndex.vacuum();
      if (!vac.ok) {
        throw new Error(vac.error || 'VACUUM failed');
      }
      afterStats = localIndex.stats();
      if (!afterStats?.available || afterStats?.degradedReason) {
        throw new Error(afterStats?.degradedReason || 'Derived SQLite index unavailable after VACUUM');
      }
    } finally {
      localIndex.close();
    }
    const dbBytes = statFileBytes(absDb);
    const walBytes = statFileBytes(`${absDb}-wal`);
    const checkpointBusy = Boolean(vac?.checkpointBusy);
    const walTruncated = Boolean(vac?.walTruncated && walBytes === 0);
    const out = {
      ok: true,
      action: 'vacuum',
      dbPath: absDb,
      beforeBytes,
      dbBytes,
      walBytes,
      checkpointBusy,
      walTruncated,
      indexedDocs: afterStats?.indexedDocs || 0,
    };
    if (cli.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      const busyNote = checkpointBusy ? ', checkpointBusy=true' : '';
      console.log(`[index vacuum] ${absDb} (${beforeBytes} -> ${dbBytes} bytes, walBytes=${walBytes}${busyNote}, indexedDocs=${out.indexedDocs})`);
    }
    return;
  }

  if (action === 'rebuild') {
    core.removeDerivedIndexFiles(absDb, { config, protectedPaths: config.protectedPaths ?? [], owner: maintenanceLock, removeMarker: true });
    const localIndex = core.createLocalSearchIndex({ dbPath: absDb, config, protectedPaths: config.protectedPaths ?? [], maintenanceOwner: maintenanceLock });
    const syncedSources = {};
    let finalStats = null;
    let cpResult = null;
    try {
      const initStats = localIndex.stats();
      if (!localIndex.isAvailable() || initStats.degradedReason) {
        throw new Error(initStats.degradedReason || 'Derived SQLite index unavailable');
      }
      const registry = core.createSourceRegistry(config, { localIndex });
      for (const adapter of registry.list()) {
        if (typeof adapter.syncIndex === 'function') {
          const sr = adapter.syncIndex();
          if (!sr || sr.available === false) {
            throw new Error(
              sr?.reason ||
                localIndex.stats()?.degradedReason ||
                `Index sync failed for source "${adapter.id}"`,
            );
          }
          syncedSources[adapter.id] = {
            synced: sr.synced || 0,
            deleted: sr.deleted || 0,
            skipped: sr.skipped || 0,
            total: sr.total || 0,
          };
        }
      }
      cpResult = localIndex.checkpoint('TRUNCATE');
      if (cpResult.error) {
        throw new Error(`WAL checkpoint failed: ${cpResult.error}`);
      }
      finalStats = localIndex.stats();
      if (!finalStats?.available || finalStats?.degradedReason) {
        throw new Error(finalStats?.degradedReason || 'Derived SQLite index unavailable after rebuild');
      }
    } finally {
      localIndex.close();
    }
    const dbBytes = statFileBytes(absDb);
    const walBytes = statFileBytes(`${absDb}-wal`);
    const checkpointBusy = Boolean(cpResult?.busy);
    const walTruncated = Boolean(cpResult?.walTruncated && walBytes === 0);
    const out = {
      ok: true,
      action: rawAction,
      dbPath: absDb,
      dbBytes,
      walBytes,
      checkpointBusy,
      walTruncated,
      ...(cpResult?.warning ? { warning: cpResult.warning } : {}),
      indexedDocs: finalStats?.indexedDocs || 0,
      fts5Supported: Boolean(finalStats?.fts5Supported),
      lastSyncAt: finalStats?.lastSyncAt || null,
      degradedReason: finalStats?.degradedReason || null,
      sources: syncedSources,
    };
    if (cli.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      const busyNote = checkpointBusy ? ', checkpointBusy=true (WAL truncation deferred by active reader)' : '';
      console.log(
        `[index ${rawAction}] Rebuilt ${absDb} (indexedDocs=${out.indexedDocs}, dbBytes=${dbBytes}, walBytes=${walBytes}${busyNote})`,
      );
    }
  }
}

async function handleMcpCommand(cli) {
  const action = (cli.positional[0] || 'scan').toLowerCase();

  if (action === 'scan') {
    const found = discoverHostMcpCandidates();
    if (cli.json) {
      console.log(JSON.stringify({ ok: true, count: found.length, candidates: found.map(c => ({
        id: c.id,
        kind: c.kind,
        serverName: c.serverName,
        sourceLabel: c.sourceLabel,
        displayCommand: c.displayCommand,
        hasEnvKeys: c.hasEnvKeys,
      })) }, null, 2));
      return;
    }
    if (found.length === 0) {
      console.log('[mcp scan] No existing MCP search server detected on this host.');
      console.log('To install the optional gitea-search-mcp add-on:');
      console.log('  git clone https://github.com/offzen/gitea-search-mcp.git ~/gitea-search-mcp');
      console.log("  cd ~/gitea-search-mcp && npm ci --no-audit --no-fund && python3 -m venv .venv && .venv/bin/pip install '.[fts]'");
      console.log('  archive-viewer mcp link ~/gitea-search-mcp --config ./archive-viewer.local.json');
      return;
    }
    console.log(`[mcp scan] Detected ${found.length} MCP candidate(s):`);
    for (const c of found) {
      console.log(`  - [${c.id}] ${c.sourceLabel} -> ${c.displayCommand}`);
    }
    console.log('\nLink automatically with:');
    console.log('  archive-viewer mcp link --config ./archive-viewer.local.json');
    return;
  }

  if (action === 'probe' || action === 'status' || action === 'test') {
    const config = resolveConfig({ cli });
    const res = await probeMcpConnection(config.mcp);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }

  if (action === 'link' || action === 'use') {
    const targetArg = cli.positional[1] || '';
    const outPath = path.resolve(expandHome(cli.config || cli.out || './archive-viewer.local.json'));
    let existingCfg = {};
    if (fs.existsSync(outPath)) {
      existingCfg = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    } else {
      const auto = discoverDefaultSources();
      existingCfg = {
        host: '127.0.0.1',
        port: 3080,
        sources: buildDefaultSourcesBlock(auto),
        workspaceRoots: [],
      };
    }

    let nextMcp = null;
    if (cli.mcpUrl) {
      nextMcp = {
        transport: 'http',
        url: cli.mcpUrl,
        headers: Object.keys(cli.mcpHeaders).length ? cli.mcpHeaders : undefined,
        profile: cli.mcpProfile || 'auto',
      };
    } else if (targetArg) {
      const norm = normalizeMcpLaunchTarget(targetArg, cli.mcpArgs);
      const envObj = { ...(norm.env || {}) };
      if (cli.mirrorRoot) envObj.GITEA_MIRROR_ROOT = path.resolve(expandHome(cli.mirrorRoot));
      if (cli.owners) envObj.GITEA_OWNERS = cli.owners;
      nextMcp = {
        transport: 'stdio',
        command: norm.command,
        args: norm.args,
        profile: cli.mcpProfile || 'auto',
        ...(Object.keys(envObj).length ? { env: envObj } : {}),
      };
    } else {
      const found = discoverHostMcpCandidates();
      if (found.length === 0) {
        console.error('[mcp link] No target path provided and no existing host MCP candidate detected.');
        console.error('Usage: archive-viewer mcp link <path-to-gitea-search-mcp> [--mirror-root /path] [--config ./archive-viewer.local.json]');
        process.exit(2);
      }
      nextMcp = { ...found[0].mcpConfig };
      if (cli.mirrorRoot || cli.owners) {
        nextMcp.env = { ...(nextMcp.env || {}) };
        if (cli.mirrorRoot) nextMcp.env.GITEA_MIRROR_ROOT = path.resolve(expandHome(cli.mirrorRoot));
        if (cli.owners) nextMcp.env.GITEA_OWNERS = cli.owners;
      }
      console.log(`[mcp link] Selected detected candidate: ${found[0].sourceLabel}`);
    }

    if (!cli.noProbe) {
      const probe = await probeMcpConnection(nextMcp);
      if (!probe.ok) {
        console.error(`[mcp link] Handshake check failed: ${probe.error}`);
        console.error(`Hint: ${probe.remediation}`);
        process.exit(1);
      }
      console.log(`[mcp link] Verified MCP (${probe.profileLabel}) — tools: ${probe.discoveredTools.join(', ') || '(guarded)'}`);
    }

    delete existingCfg.mcpServers;
    existingCfg.mcp = nextMcp;
    writePrivateFile(outPath, JSON.stringify(existingCfg, null, 2) + '\n');
    console.log(`[mcp link] Saved MCP add-on config to ${outPath}`);
    console.log('If Agent Archive Viewer is already running with --config, click 🔄 in the top bar to hot-reload.');
    return;
  }

  console.error(`Unknown mcp subcommand: ${action}. Expected: scan | link | probe`);
  process.exit(2);
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (cli.help) { printHelp(); return; }
  if (cli.version) { console.log(PKG.version); return; }

  const core = await ensureNodeSqliteAndLoadCore(Boolean(cli.json));

  const sub = ['serve', 'init', 'search', 'export', 'doctor', 'mcp', 'index'].includes(cli.positional[0])
    ? cli.positional.shift()
    : 'serve';

  if (sub === 'mcp') {
    await handleMcpCommand(cli);
    return;
  }

  if (sub === 'index') {
    handleIndexCommand(cli, core);
    return;
  }

  if (sub === 'init') {
    const auto = discoverDefaultSources();
    let mcpBlock = { command: '', args: [], profile: 'auto' };
    if (cli.withMcp) {
      const found = discoverHostMcpCandidates();
      if (found.length > 0) mcpBlock = found[0].mcpConfig;
    }
    const sample = {
      host: '127.0.0.1',
      port: 3080,
      sources: buildDefaultSourcesBlock(auto),
      workspaceRoots: [],
      mcp: mcpBlock,
    };
    const json = JSON.stringify(sample, null, 2) + '\n';
    if (cli.out) {
      const target = writePrivateFile(cli.out, json);
      console.log(`Wrote starter config to ${target}`);
    } else {
      process.stdout.write(json);
    }
    return;
  }

  const config = resolveConfig({ cli });

  if (sub === 'doctor') {
    const fts5Probe = core.probeSqliteFts5();
    const localIndex = config.indexDbPath ? core.createLocalSearchIndex({ dbPath: config.indexDbPath, config, protectedPaths: config.protectedPaths ?? [] }) : null;
    const indexStats = localIndex ? localIndex.stats() : null;
    const indexStatus = core.inspectDerivedIndexStatus(config.indexDbPath, { config, protectedPaths: config.protectedPaths ?? [] });
    const registry = core.createSourceRegistry(config, { localIndex });
    let zstdVer = 'unavailable';
    try { zstdVer = execFileSync('zstd', ['--version'], { encoding: 'utf8' }).trim(); } catch {}
    const mcpConfigured = Boolean(config.mcp.command || config.mcp.url);
    const report = {
      version: PKG.version,
      node: process.version,
      sqliteFts5: fts5Probe,
      zstd: zstdVer,
      host: config.host,
      port: config.port,
      authEnabled: Boolean(config.authToken),
      localIndex: {
        enabled: Boolean(localIndex),
        available: Boolean(indexStats?.available),
        fts5Supported: fts5Probe.fts5,
        dbPath: config.indexDbPath ? '<configured-index>' : null,
        indexedDocs: indexStats?.indexedDocs || 0,
        lastSyncAt: indexStats?.lastSyncAt || null,
        degradedReason: indexStats?.degradedReason || indexStatus.degradedReason || (!fts5Probe.ok ? fts5Probe.error : null),
        mode: indexStats?.available ? 'enabled' : indexStatus.mode,
        trust: indexStats?.available ? 'verified' : indexStatus.trust,
        statisticsAvailable: Boolean(indexStats?.available),
        component: indexStatus.component,
        fix: indexStatus.fix,
      },
      sources: registry.healthAll(),
      mcpConfigured,
      mcpTransport: mcpConfigured ? (config.mcp.url ? 'http' : 'stdio') : null,
    };
    if (cli.probeMcp) {
      report.mcpProbe = await probeMcpConnection(config.mcp);
      if (!report.mcpProbe?.ok) {
        process.exitCode = 1;
      }
    }
    if (cli.strict) {
      const dshNeedsZstd = Boolean(
        config.sources?.dsh?.root && report.sources.some(s => s.id === 'dsh' && s.available),
      );
      const strictFailed =
        !fts5Probe.ok ||
        !fts5Probe.fts5 ||
        (report.localIndex.enabled && !report.localIndex.available) ||
        report.sources.length === 0 ||
        report.sources.some(s => !s.ok || !s.available) ||
        (dshNeedsZstd && zstdVer === 'unavailable') ||
        Boolean(report.mcpProbe && !report.mcpProbe.ok);
      if (strictFailed) {
        process.exitCode = 1;
      }
    }
    if (localIndex) localIndex.close();
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (sub === 'search') {
    const query = cli.positional.join(' ').trim();
    if (!query) {
      throw new CliUsageError('Usage: archive-viewer search <query> [--source id] [--role user|assistant] [--regex] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--json]');
    }
    if (cli.regex) {
      try {
        compileUserRegex(query, 'i');
      } catch (rxErr) {
        throw new CliUsageError(rxErr instanceof Error ? rxErr.message : String(rxErr));
      }
    }
    const localIndex = config.indexDbPath ? core.createLocalSearchIndex({ dbPath: config.indexDbPath, config, protectedPaths: config.protectedPaths ?? [] }) : null;
    try {
      const registry = core.createSourceRegistry(config, { localIndex });
      const adapters = registry.list();
      const results = [];
      const errors = [];
      const excludedSources = [];
      let totalHits = 0;
      let failures = 0;

      if (config.onlySources.length > 0) {
        for (const reqId of config.onlySources) {
          if (!registry.get(reqId)) {
            const msg = `Requested source unavailable or not configured: ${reqId}`;
            errors.push({ source: reqId, error: msg });
            if (!cli.json) {
              console.error(`[agent-archive-viewer] ${msg}`);
            }
          }
        }
        if (adapters.length === 0) {
          if (cli.json) {
            console.log(JSON.stringify({
              ok: false,
              query: redactText(query),
              totalHits: 0,
              truncated: false,
              hasErrors: true,
              excludedSources: [],
              errors,
              results: [],
            }, null, 2));
          }
          process.exitCode = 1;
          return;
        }
      }

      for (const adapter of adapters) {
        if (cli.regex && adapter.capabilities?.regex === false) {
          excludedSources.push(adapter.id);
          results.push({
            source: adapter.id,
            label: adapter.label,
            engine: 'unsupported',
            truncated: false,
            metadataOnly: false,
            count: 0,
            items: [],
          });
          continue;
        }
        try {
          const res = await adapter.searchSessions({
            q: query,
            role: cli.role || '',
            regex: Boolean(cli.regex),
            since: cli.since || '',
            until: cli.until || '',
            limit: cli.limit || 20,
          });
          const rawItems = Array.isArray(res.items) ? res.items : [];
          const items = rawItems.map(projectCliSearchHit);
          totalHits += items.length;
          results.push({
            source: adapter.id,
            label: adapter.label,
            engine: res.engine || 'scan',
            truncated: Boolean(res.truncated),
            metadataOnly: Boolean(res.metadataOnly),
            total: typeof res.total === 'number' ? res.total : items.length,
            hasMore: res.hasMore === true,
            ...(res.totalIsLowerBound || res.truncated ? { totalIsLowerBound: true } : {}),
            unscannedMatches: Boolean(res.unscannedMatches || (res.truncated && !res.hasMore)),
            ...(res.indexFallback ? { indexFallback: true } : {}),
            ...(res.degradedReason ? { degradedReason: res.degradedReason } : {}),
            count: items.length,
            items,
          });
          if (!cli.json) {
            for (const hit of items) {
              console.log(`[${adapter.id}] ${hit.id} | ${hit.title} | ${hit.snippet || ''}`);
            }
          }
        } catch (err) {
          failures++;
          const msg = redactText(err instanceof Error ? err.message : String(err));
          errors.push({ source: adapter.id, label: adapter.label, error: msg });
          results.push({
            source: adapter.id,
            label: adapter.label,
            engine: 'error',
            truncated: false,
            metadataOnly: false,
            count: 0,
            items: [],
            error: msg,
          });
          if (!cli.json) {
            console.error(`[${adapter.id}] error: ${msg}`);
          }
        }
      }

      const searchedCount = adapters.length - excludedSources.length;
      const allExcludedByRegex = adapters.length > 0 && searchedCount === 0 && excludedSources.length > 0;
      if (allExcludedByRegex) {
        const msg = `Regex search (--regex) is not supported by active source(s): ${excludedSources.join(', ')}`;
        for (const exId of excludedSources) {
          const ad = registry.get(exId);
          errors.push({
            source: exId,
            ...(ad?.label ? { label: ad.label } : {}),
            error: `Source "${exId}" does not support --regex search`,
          });
        }
        if (!cli.json) {
          console.error(`[agent-archive-viewer] ${msg}`);
        }
      } else if (!cli.json && excludedSources.length > 0) {
        console.error(`[agent-archive-viewer] Skipped --regex on unsupported source(s): ${excludedSources.join(', ')}`);
      }

      const allFailed = allExcludedByRegex || (searchedCount > 0 && failures === searchedCount);
      if (cli.json) {
        console.log(JSON.stringify({
          ok: !allFailed,
          query: redactText(query),
          totalHits,
          truncated: results.some(r => r.truncated),
          hasErrors: errors.length > 0,
          excludedSources,
          errors,
          results,
        }, null, 2));
      } else if (allExcludedByRegex) {
        // Explicit unsupported-regex notice already emitted above
      } else if (totalHits === 0 && searchedCount > 0 && failures < searchedCount) {
        const exclSuffix = excludedSources.length > 0 ? ` (skipped unsupported: ${excludedSources.join(', ')})` : '';
        console.error(`[agent-archive-viewer] No matches for "${redactText(query)}" across ${searchedCount} source(s)${exclSuffix}.`);
      } else if (adapters.length === 0) {
        console.error('[agent-archive-viewer] No archive sources available to search.');
      }
      if (allFailed) {
        process.exitCode = 1;
      }
    } finally {
      if (localIndex) localIndex.close();
    }
    return;
  }

  if (sub === 'export') {
    const [rawSourceId, sid] = cli.positional;
    if (!rawSourceId || !sid) {
      throw new CliUsageError('Usage: archive-viewer export <source> <session-id> [-o out.md]');
    }
    const sourceId = String(rawSourceId).trim().toLowerCase();
    if (!KNOWN_SOURCE_SET.has(sourceId)) {
      throw new CliUsageError(
        `Unknown source ID in export (1 unrecognized). Valid sources: ${KNOWN_SOURCE_IDS.join(', ')}`,
      );
    }
    const registry = core.createSourceRegistry(config);
    const adapter = registry.get(sourceId);
    if (!adapter) { console.error(`Source not available: ${sourceId}`); process.exit(1); }
    const detail = await adapter.getSessionDetail(sid);
    if (!detail) { console.error(`Session not found: ${sid}`); process.exit(1); }
    const md = renderSessionMarkdown(detail, {
      redact: true,
      includeFrontmatter: !cli.noFrontmatter,
      includeTimestamps: !cli.noTimestamps,
    });
    if (cli.out) {
      const target = writePrivateFile(cli.out, md);
      console.log(`Exported to ${target}`);
    } else {
      process.stdout.write(md);
    }
    return;
  }

  if (cli.positional.length > 0) {
    throw new CliUsageError(`Unknown subcommand "${cli.positional[0]}". Expected: serve | init | search | export | doctor | index | mcp`);
  }

  const { server, host, port, registry, localIndex } = core.createArchiveViewerServer({
    _resolvedConfig: config,
    _configInputs: { cli, env: process.env },
  });
  server.listen(port, host, () => {
    const boundPort = server.address()?.port ?? port;
    const active = registry.list().map(s => s.id).join(', ') || 'none';
    const fts5Probe = core.probeSqliteFts5();
    const st = localIndex && typeof localIndex.stats === 'function' ? localIndex.stats() : null;
    const fts5State = !localIndex
      ? 'disabled'
      : (!fts5Probe.ok || (st && !st.available))
        ? 'degraded'
        : 'on';
    console.log(
      `[agent-archive-viewer] listening on http://${formatUrlHost(host)}:${boundPort} (sources: ${active}) (fts5: ${fts5State})`,
    );
    if (!fts5Probe.ok) {
      console.warn(
        `[agent-archive-viewer] WARN: SQLite FTS5 unavailable (${fts5Probe.error}). ` +
          'The 6 file-backed sources automatically fall back to direct file scan (slower on large archives); upgrade to Node.js >=22.16.0 with FTS5 for full-text indexing.',
      );
    } else if (st && !st.available && st.degradedReason) {
      console.warn(
        `[agent-archive-viewer] WARN: Local SQLite index degraded (${st.degradedReason}). ` +
          'The 6 file-backed sources will fall back to direct file scan.',
      );
    }
  });
}

const isMain = process.argv[1] && (() => {
  try {
    return resolveCanonicalPath(process.argv[1]) === resolveCanonicalPath(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isMain) {
  main().catch(err => {
    const safeMsg = redactText(err instanceof Error ? err.message : String(err));
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ ok: false, error: safeMsg }, null, 2));
    } else {
      console.error(`[agent-archive-viewer] ${safeMsg}`);
    }
    process.exitCode = err?.exitCode || (['EINDEXDIRPOLICY', 'EINDEXMAINT'].includes(err?.code) ? 3 : 1);
  });
}
