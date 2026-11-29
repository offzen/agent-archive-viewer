# Changelog

All notable changes to `agent-archive-viewer` are documented in this file.

## [0.3.1] - 2026-11-29

Reliability & observability patch release fixing silent FTS5-missing search degradation, adding structured CLI JSON search output, and exposing live index/source diagnostics in the Web UI.

### Fixed
- **SQLite FTS5 / Read-Only Index Fallback, Concurrency & Upgrade Safety (`lib/core/local-index.mjs`, `lib/sources/file-source-core.mjs`, `lib/sources/*.mjs`)**:
  - `localIndex.searchSource()` now returns `null` and marks `stats().available = false` with sanitized `degradedReason` when SQLite/FTS5 initialization, sync, or query execution fails (propagating `indexFallback: true` to HTTP/UI search responses), instead of silently returning `0` hits claiming `engine: 'local-fts5'`;
  - `localIndex.syncSource()` now resolves live `fts_rowid`, `mtime_ms`, and `size_bytes` strictly inside `BEGIN IMMEDIATE` (removing stale pre-lock rowid fallbacks so concurrent server/CLI syncs cannot delete reused FTS rows) and cleanly rebuilds pre-v3 legacy rows on upgrade so UTF-16 surrogate-pair truncated records are never misclassified;
  - All 6 file-backed adapters (`markdown`, `claude`, `codex`, `gemini`, `aider`, `opencode`) genuinely fall back to direct file scan (`engine: 'scan'`) when the local index is unavailable, isolate per-source index scopes, normalize Windows drive-root (`C:\`) and UNC share containment without double separators, and guard all timestamp conversions via `safeIsoDate` so malformed OpenCode/agent timestamps never abort startup or CLI search;
  - Malformed or schema-mismatched Claude, Codex, Gemini, OpenCode, and Aider session files with zero valid turns are skipped cleanly with `skippedCount` and redacted `recentErrors` retained in `/api/health` and `doctor` even when `0` valid sessions remain.
- **Strict Role/Source Validation, Regex Exclusion Reporting, Redaction & MCP Client Version (`bin/archive-viewer.mjs`, `lib/config.mjs`, `lib/server.mjs`, `public/app.js`, `lib/mcp/base-bridge.mjs`)**:
  - Strictly validate `--role` (CLI) and `/api/search?role=` (HTTP `400`) to `user` or `assistant`, normalize `ARCHIVE_VIEWER_ONLY` / `--only` / `--source` case-insensitively without echoing unrecognized raw values, and surface regex-unsupported sources (`engine: 'unsupported'`, `excludedSources`) explicitly in both CLI (`search` text/JSON, exiting `1` when all active sources are excluded) and cross-source Web UI;
  - Redact all CLI search hit fields (`id`, `title`, `group`, `snippet`, `relPath`, timestamps) and local-index error summaries, and dynamically sync `MCP_CLIENT_INFO.version` from `package.json`.
- **Windows 8.3 Short-Path Canonicalization & Mermaid v11 / Firefox SVG Rendering (`lib/sources/*.mjs`, `bin/*.mjs`, `public/file-viewer.*`, `docs/*.md`, `scripts/check-static-invariants.mjs`)**:
  - Canonicalize `walkSourceFiles` roots (skipping missing roots cleanly) and replace all remaining bare `fs.realpathSync()` calls across `lib/`, `bin/`, and `test/` with `resolveCanonicalPath()` / `fs.realpathSync.native` (locked by L1 static invariant `INV-06`), preventing Windows 8.3 short-path (`RUNNER~1` vs `runneradmin`) mismatches and replacing fixed MCP startup sleeps in tests with `/api/health` polling;
  - Eliminate Mermaid v11 subgraph-ID edge clipping and Firefox SVG `foreignObject`/viewBox clipping in built-in documentation diagrams, fix CSS `<p>` margin leaks inside `.vk-mermaid-wrap`, and add clean fallback rendering when `mermaid.min.js` fails to load.

### Added
- **Runtime FTS5 Probe & Startup Diagnostics (`bin/archive-viewer.mjs`, `lib/core/local-index.mjs`)**:
  - `archive-viewer doctor` now explicitly probes `node:sqlite` + FTS5 (`sqliteFts5: { ok, sqlite, fts5, error }`) and reports `localIndex.available`, `fts5Supported`, `indexedDocs`, `lastSyncAt`, and `degradedReason`;
  - `archive-viewer serve` logs an explicit startup warning whenever SQLite FTS5 or the local index is unavailable and notes the automatic file-scan fallback.
- **Machine-Readable CLI Search (`bin/archive-viewer.mjs`)**:
  - `archive-viewer search <query> --json` now emits structured JSON (`{ ok, query, totalHits, truncated, hasErrors, excludedSources, errors, results }`, including `totalHits: 0` on zero matches and explicit exit codes `0` / `1` / `2`);
  - Default human-readable text mode prints concise zero-match and regex-exclusion notices to `stderr` while keeping `stdout` clean for pipelines.
- **Web UI Index & Source Status Diagnostics (`lib/server.mjs`, `public/`)**:
  - Upgraded `/api/health` with `sqliteFts5`, `localIndex` availability/last-sync/degraded reason, and per-source `skippedCount` & redacted `recentErrors`;
  - Made the top-bar status badge clickable to open a bilingual **Index & Source Diagnostics** modal, and added contextual zero-hit diagnostic hints (active filters, index fallback, skipped malformed files).

## [0.3.0] - 2026-11-29

Initial public release of `agent-archive-viewer` — a zero-dependency, local-first Web workbench and CLI for searching and reading AI coding agent session archives alongside linked workspace files.

### Added
- **Zero-Dependency Standalone Runtime & Offline SPA (`bin/archive-viewer.mjs`, `lib/server.mjs`, `public/`)**:
  - Built strictly on unflagged Node.js `>=22.16.0` standard library APIs (`node:sqlite` with FTS5, `node:http`, `node:crypto`, `node:zlib`, `node:test`) with zero runtime npm packages and `<45 MiB` typical RSS;
  - 100% offline front-end assets (`marked`, `DOMPurify`, `highlight.js`, lazy `mermaid`) pinned via SHA-256 verification (`npm run test:vendor`), with EN/ZH bilingual UI, light/dark themes, keyboard shortcuts, and built-in offline documentation reader (`F1` / `GET /api/docs/manual?doc=guide|manual|readme`).
- **8 Read-Only Session Source Adapters & Built-in SQLite FTS5 Indexing (`lib/sources/*.mjs`, `lib/core/local-index.mjs`)**:
  - Native read-only SQLite FTS5 adapters for **T3 Code** (`statev2.sqlite`, `t3-context://` attachments, `t3-thread://` cross-thread links) and **DeepSeek Harness (DSH)** (multi-frame `.v4.jsonl.zstd` decoding via `zstd -dc`, `session-query.sqlite` FTS5, `cold-catalog.sqlite`, and standalone `bin/dsh-recall.mjs`);
  - Incremental `node:sqlite` FTS5 `trigram` local cache (`~/.cache/agent-archive-viewer/search-index.sqlite`, `0600` permissions, BM25 ranking + short-CJK/regex fallback) for **Markdown**, **Claude Code**, **Codex CLI**, **Gemini CLI**, **Aider**, and **OpenCode** session archives;
  - Cross-source unified search (`🌐 All Sources`), inclusive date-range pushdown (`Today / 7d / 30d / Custom`), role & safe-regex filtering, browser-local `⭐ Starred` bookmarks, prompt/heading outline, in-session find, and deterministic redacted Markdown export.
- **Split Workspace File Workbench (`public/file-viewer.js`, `lib/core/fs-browser.mjs`)**:
  - Side-by-side multi-tab drawer triggered from `file://`, absolute, or relative transcript paths (with `:line` jump), supporting 60+ syntax-highlighted languages, rendered Markdown + Mermaid, `.diff`/`.patch` hunk coloring, safe inline raster/sandboxed-SVG image preview, quick file open (`Ctrl/Cmd+K`), and one-click external IDE launch (VS Code, Cursor, Windsurf, Antigravity, Remote-SSH).
- **Optional Protocol-Neutral MCP Search Add-on (`lib/mcp/*.mjs`)**:
  - Works 100% standalone by default; optionally attaches [`gitea-search-mcp`](https://github.com/offzen/gitea-search-mcp) or any read-only search MCP over native `stdio` or Streamable HTTP/SSE;
  - Direct compatibility with pasted Claude Desktop / Cursor `{ "mcpServers": { ... } }` configs, read-only host MCP candidate scanner (`mcp scan`), 1-command handshake linker (`mcp link` with trusted `.venv` auto-wiring), live config hot-reload (`POST /api/admin/reload`), 3-Way Lexical/Vector/Hybrid RRF comparison matrix, and allowlisted JSON-RPC 2.0 inspector.
- **Defense-in-Depth Security & Cross-Platform QA Pipeline (`lib/core/security.mjs`, `lib/core/redact.mjs`, `scripts/`)**:
  - Loopback-only (`127.0.0.1`) default bind, mandatory `timingSafeEqual` token authentication on non-loopback/Docker binds, `Host`-header DNS rebinding guard, `POST` CSRF check, strict CSP (`script-src 'self'`), `realpath` root containment, broad-root guard, isomorphic client/server path-aware credential file denylist, and 20-rule linear-time ($O(n)$) secret redaction;
  - Non-root `Dockerfile`, L1 static invariants & commit-history hygiene gates, 8-source hermetic E2E simulation suite, cross-platform Linux / macOS / Windows CI workflows, and Sigstore-attested GitHub Release pipeline.
