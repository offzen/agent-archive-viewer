# Changelog

All notable changes to `agent-archive-viewer` are documented in this file.

## [0.3.3] - 2026-12-05

### Fixed

- Run eligible file-backed HTTP searches in a bounded worker pool and cancel searches when clients disconnect. The reader shows when an indexed field was capped while keeping the full transcript available.
- Group DSH sessions by workspace while keeping storage badges and legacy tier filters.
- Scope Running tasks to the selected source and keep the global panel on aggregate and integration views.
- Prefer explicitly configured workspace roots and deduplicate resolved paths.
- Show T3 message completion timestamps when available and recognize extended Markdown frontmatter.

## [0.3.2] - 2026-12-03

Feature, stabilization, and security-hardening release adding session pagination, `archive-viewer index` cache maintenance & self-healing, live T3 active-task observability, `SETTLED` session filtering, Codex CLI bootstrap header stripping, DST-safe browser-local timestamp rendering, and hardened adapter/query/deployment guards.

### Added
- **Session Pagination & Derived SQLite FTS5 Maintenance (`bin/archive-viewer.mjs`, `lib/core/local-index.mjs`, `lib/server.mjs`, `public/app.js`)**:
  - Server-side `limit` / `offset` pagination (`total`, `hasMore`, deterministic secondary tie-break ordering) across `/api/sources/:id/sessions` and `/api/search`, paired with Web UI `Load more` pagination and cross-source `View more in source →` drill-down;
  - New `archive-viewer index <status|rebuild|vacuum|drop>` (`reindex` alias) CLI subcommands with strict `.aav-cache-meta` + inode ownership guards that refuse to touch source databases (`statev2.sqlite`, `session-query.sqlite`, `cold-catalog.sqlite`), micro-batched (`100` docs/tx) sync with `PRAGMA wal_checkpoint(TRUNCATE)`, automatic corrupt-cache self-healing (`lastRecovery` in `/api/health`), `doctor --strict`, and `HEAD` probe support on `/`, `/index.html`, `/assets/*`, `/healthz`, and `/api/health`.
- **Read-Only Active Task Monitor & Markdown Export Toggles (`lib/sources/t3-adapter.mjs`, `lib/core/export.mjs`, `lib/server.mjs`, `public/`)**:
  - `GET /api/active-tasks` endpoint, collapsible sidebar `⚡ Active Tasks` panel with adaptive `4s / 12s` polling (paused when hidden), live `#activeRunBanner` step trail, and redacted streaming draft preview for active T3 runs;
  - Optional `--no-frontmatter` and `--no-timestamps` flags on `archive-viewer export`, matching `?frontmatter=` / `?timestamps=` query toggles on `GET /api/sources/:id/sessions/:sid/export.md` and Web UI export menu checkboxes.
- **T3 `SETTLED` Filter, `lastMessageAt` Ordering, Codex Title Stripping & MCP Status Sync (`lib/sources/t3-adapter.mjs`, `lib/sources/claude-codex-adapter.mjs`, `lib/mcp/*.mjs`, `public/`)**:
  - Project T3 `settled`, `settledAt`, and real conversational `lastMessageAt` (`settledOverride` precedence), sort and date-filter session lists by `lastMessageAt DESC`, render `SETTLED` badges, and add server-backed `Hide settled` (`exclude_settled=1`) filtering across `/api/sources/:id/groups`, `/api/sources/:id/sessions`, and `/api/search`;
  - Strip injected `# AGENTS.md instructions`, `<INSTRUCTIONS>`, `<environment_context>`, `<permissions instructions>`, and `<collaboration_mode>` bootstrap blocks from Codex CLI titles with automatic `extractor_version:codex` derived-index refresh;
  - Distinguish `MCP Ready` / `MCP Standby` / `MCP Disconnected` in the top-bar badge with bounded standby rechecks (`1.5s / 3s / 6s`), post-RPC health sync, `#aavStatusMcpSec` diagnostics, deduplicated modal warnings, bounded `McpStdioBridge` auto-reconnect, and `AsyncLocalStorage`-scoped HTTP `400/401/403/404/410` session re-handshake recovery.
- **Browser-Local Timestamps & DST-Safe Local-Day Filters (`lib/core/date-filter.mjs`, `lib/sources/markdown-adapter.mjs`, `public/app.js`)**:
  - Render Web UI session cards, prompt outlines, reader headers, message timestamps, settled notices, and diagnostic sync times in the browser's local timezone with dual `UTC±HH:MM` + raw `UTC` hover tooltips, while keeping Markdown exports timezone-neutral;
  - Push closed browser-local day bounds (`00:00:00.000` through `nextDayStart - 1ms` with explicit `±HH:MM` offsets, safe across `23:59` DST transitions) to `Today / 7d / 30d / Custom` filters, and preserve bare `YYYY-MM-DD` Markdown frontmatter dates without negative-offset day shifts.
- **Container `HEALTHCHECK`, Systemd Sandboxing & Repository Templates (`Dockerfile`, `examples/archive-viewer.service`, `.github/`)**:
  - Add `/healthz` `HEALTHCHECK` to `Dockerfile`, enable `ProtectSystem=strict`, `ProtectHome=read-only`, `PrivateTmp=yes`, and `CacheDirectory=agent-archive-viewer` (`0700`) in `examples/archive-viewer.service`, and add `.github` Issue and Pull Request templates.

### Fixed
- **DSH v4 `zstd` Decode Guards & Host-Path Redaction (`lib/sources/dsh-adapter.mjs`, `lib/server.mjs`)**:
  - Map missing `zstd` binaries (`ENOENT`) to `HTTP 503` (`DSH_ZSTD_UNAVAILABLE`), decompressed archives exceeding `64 MiB` (`ENOBUFS` / `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) to `HTTP 413` (`DSH_ARCHIVE_TOO_LARGE`), and corrupt or signal-terminated streams to `HTTP 500` (`DSH_ZSTD_DECODE_FAILED`) with raw host file paths stripped and `redactText()` applied.
- **Strict Environment JSON & HTTP/CLI Query Validation (`lib/config.mjs`, `lib/server.mjs`, `bin/archive-viewer.mjs`)**:
  - Validate `MCP_ARGS_JSON` as a JSON array and `MCP_HEADERS_JSON` as a plain JSON object (filtering `__proto__` / `constructor` / `prototype`), reject invalid `since` / `until` dates with CLI exit code `2` or `HTTP 400`, and enforce `scope` (`curated|sessions|all`), `mode` (`hybrid|semantic|docs|code|workspace`), and integer `max_results` (`1..50`, forwarded up to `50` without `20`-cap clamping) on `/api/mcp/search` and `/api/mcp/compare`.
- **T3 Search Scan-Cap Boundary Accuracy & Unscanned Match Notice (`lib/sources/t3-adapter.mjs`, `lib/server.mjs`, `public/app.js`, `public/i18n.js`)**:
  - Probe `scanCap + 1` rows across T3 `fts5`, `like-scan`, and `regex` search branches so exact `rows === scanCap` results no longer report false `truncated: true`, while capped results expose `totalIsLowerBound: true`, `unscannedMatches: true` on the final scanned page, and a `.aav-scan-cap-note` footer banner in the Web UI (even when MCP is configured).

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
