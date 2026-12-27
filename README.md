# agent-archive-viewer

[![License](https://img.shields.io/badge/License-Apache--2.0-C21325)](LICENSE)
[![CI](https://github.com/offzen/agent-archive-viewer/actions/workflows/ci.yml/badge.svg)](https://github.com/offzen/agent-archive-viewer/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/Version-v0.3.7-blue)](CHANGELOG.md)
[![Node](https://img.shields.io/badge/Node-%3E%3D22.16.0-success)](package.json)
[![Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen)](package.json)

Zero-dependency, local-first Web workbench and CLI for browsing and full-text searching **AI coding agent session archives**, reading linked **workspace Markdown, code, Diff & image files** side-by-side, with an **optional MCP repository & hybrid search add-on**.

## Key Features

- **Zero npm Runtime Dependencies**: Pure Node.js `>=22.16.0` ESM (unflagged built-in `node:sqlite` with FTS5, `node:http`, `node:test`), 100% offline front-end assets (GFM, syntax highlighting `highlight.js 11.12.0`, `DOMPurify 3.5.0`, lazy Mermaid `11.4.1`).
- **Self-Contained Multi-Source Session Adapters & Built-in SQLite FTS5**:
  - **T3 Code** (`statev2.sqlite` read-only with FTS5 trigram + CJK/regex fallback, live `⚡ Active Tasks` monitor & in-flight run banner, `SETTLED` badge & `Hide settled` filter, `lastMessageAt` conversational ordering, exact `scanCap + 1` truncation detection, `t3-context://` attachment resolution, `t3-thread://` cross-thread navigation).
  - **DeepSeek Harness (DSH)** (hot + cold `.v4.jsonl.zstd` multi-frame decoding via `zstd -dc` with structured missing-`zstd` `503` & `>64 MiB` `413` guards, read-only `session-query.sqlite` FTS5 full-text search, optional `cold-catalog.sqlite`, and standalone `bin/dsh-recall.mjs`).
  - **Markdown, Claude Code, Codex CLI, Gemini CLI, Aider & OpenCode** (read-only local transcript adapters backed by a micro-batched incremental SQLite FTS5 `trigram` local cache `~/.cache/agent-archive-viewer/search-index.sqlite` with automatic corrupt-cache self-healing and direct scan fallback when the cache is unavailable, Codex bootstrap header stripping, and `archive-viewer index` CLI maintenance).
  - **Cross-Source Search, Pagination, Date-Range Filters & Local Bookmarks** (`🌐 All Sources` unified search, server-side `limit`/`offset` pagination, browser-local timestamp rendering with UTC hover tooltips, DST-safe `Today / 7d / 30d / Custom` browser-timezone date filters, browser-persisted `⭐ Starred` bookmarks, session outline, in-session find, and redacted Markdown export with frontmatter/timestamp toggles).
- **Split Workspace Markdown, Code, Diff & Image Viewer (`ViewerKit`)**:
  - Clickable `file://`, absolute, and relative `.md`/code links inside transcripts and documents;
  - Multi-tab drawer, drag-to-resize split view, in-file search & line jump, word wrap, Diff/Patch line coloring, safe inline Image/SVG preview (with sandboxed SVG CSP), keyboard shortcuts (`/` / `Ctrl+K` / `Ctrl+Shift+F` / `[` / `F1` / `?`), light/dark theme, EN/ZH toggle, built-in offline User Guide (`📖 Help`), and one-click external IDE launch.
- **Security by Default**:
  - Loopback-only (`127.0.0.1`) by default; non-loopback binds (including Docker `HOST=0.0.0.0`) require `--auth-token` / `ARCHIVE_VIEWER_TOKEN` (`timingSafeEqual` + `HttpOnly; SameSite=Strict` cookies with automatic `Secure` over HTTPS);
  - Strict `Content-Security-Policy` (`script-src 'self'`), Host-header DNS rebinding guard on loopback, CSRF/Origin guard on `POST`, `realpath` root sandbox, broad-root guard (never exposes `/` or `$HOME`), synchronized client/server path-aware sensitive denylist (blocks `*.local.json`, `.mcp.json`, `claude_desktop_config.json`, `.kube/config`, `.aws/credentials`, `.docker/config.json`, `.ssh/*`, `service-account*.json`, `.env*`, `.npmrc`, `.git-credentials`, `*.tfvars`, shell histories, and SSH/TLS keys; allows safe `.env.example` / `*.sample` templates), and unified linear-time secret redaction across transcripts, titles, JSON/YAML configs, Markdown exports, and MCP tool responses.

## Changes in v0.3.7

- Refresh catalogs in the background, reuse summaries and isolate unavailable sources. Filter by workspace before pagination.
- Open `owner/repo:path` in a split view from a session. The configured repository must match uniquely and the resolved file must stay inside it.
- Jump directly to linked T3 and DSH sessions from `t3-thread://` (including `mcp:launch:` and `delegated-task:` IDs), `dsh-session://`, `dsh://session/`, `/?src=<t3|dsh>&sid=<id>` and bare `session-<uuid>` links; unconfigured sources or failed opens show a toast and copy the ID.
- Use the keyboard to switch overflow sources, fold long conversations and copy native resume commands. Favorites are in the sidebar and MCP actions are next to search.
- Improve Markdown export and metadata handling, distinguish workspaces without a working directory, and retry MCP connections. Public release preflight verifies main ancestry before CI lookup.

## Changes in v0.3.6

- Hardens `lib/core/redact.mjs` idempotency on same-line unclosed quoted secrets overlapping later quoted or scheme-prefixed keys, with new boundary regression tests (`test/v036-redact-boundaries.test.mjs`).
- Binds the public `release` job in `.github/workflows/release.yml` to the `public-release` GitHub Environment, splits private RC packaging into `package-rc`, and checks same-SHA `main` CI results in `preflight` to avoid duplicate macOS runner queueing.
- Note: `v0.3.4` and `v0.3.5` remain occupied, unpublished immutable tags (no public GitHub Release was published for either).

## Changes in v0.3.5

- Fixes the `release.yml` preflight annotated-tag verification after `actions/checkout@v4` overwrites local tag refs with peeled commits. Ships the exact same runtime, security, and documentation changes as `v0.3.4` below (the `v0.3.4` tag remains immutable without a published release).

## Changes in v0.3.4

- **Upgrade & Index Policy**: Legacy `v0.3.3` derived index caches (v3 marker) are preserved on disk and refused for in-place reuse or maintenance (`rebuild`/`reindex`/`drop`/`vacuum`); switch to a clean admitted `indexDbPath` to re-enable derived FTS5 (otherwise searches fall back to direct file scan). `index status` is zero-write metadata-only (`statistics unavailable`; check `doctor` or `/api/health` for live counts). On Linux, `indexDbPath` must be absolute (no `.`/`..`), ancestors must lack `0o022` write bits (a user-owned `0775` `~/.cache` is refused; `0755` passes), and the leaf directory must be `0700` (only the exact default `~/.cache/agent-archive-viewer` may be tightened on `init`/`rebuild`). `walkIndexPath` verifies filesystem types starting at `/` across all ancestors against 7 supported local Linux filesystems: `ext2/3/4` (`0xef53`), `xfs` (`0x58465342`), `btrfs` (`0x9123683e`), `tmpfs` (`0x01021994`), `f2fs` (`0xf2f52010`), `zfs` (`0x2fc12fc1`), and `bcachefs` (`0xca451a4e`). Under Docker `overlay2` (`0x794c7630`), `/` fails admission so local derived FTS defaults to scan-only fallback — even if an `ext4` volume is mounted at `/home/node/.cache/agent-archive-viewer`. macOS and Windows keep local derived FTS disabled and use scan fallback.
- **Maintenance & Diagnostics**: `index rebuild|reindex|drop|vacuum` hold an exclusive maintenance lock and exit with code `3` on policy or maintenance refusal. `/api/health` reports `localIndex.mode`, `trust`, `statisticsAvailable`, and `workers` without SQLite work on the request thread.
- **Worker-Isolated Regex & Timeouts**: HTTP file-source searches run user regex queries in the worker pool with a 5 s execution deadline (separate from the 30 s ordinary job timeout; CLI `search` calls adapters directly without the worker pool), a separate `16`-job regex queue cap (preserving `64` queue slots for ordinary searches), static nested-repeat and short-literal-run probe guards (up to `1024` chars), a 32,768 UTF-16 code-unit per-field cap (`regexFieldCapped` over HTTP `/api/search` and `/api/sources/:id/sessions`; not currently forwarded in CLI JSON), and `cancelGraceMs` (5 s default). In dual-worker mode, startup pre-warms the ordinary `search` worker only; `regex` spawns on demand.
- **Workspace Tag-Bar Resizer**: Drag or use keyboard shortcuts (`ArrowUp`/`ArrowDown` ±16 px, `Shift` ±48 px, `Home`/`End`, double-click or `Enter`/`Space` to reset) on the `.group-resizer` handle below the workspace tag bar (`localStorage` persisted, default max height `184px`).
- **Reliability & Safety**: Preserve inline indexing progress when an HTTP search expires or disconnects; omit the incomplete final line from truncated text previews; keep HTTP requests responsive while the DSH recall hook runs; bound DSH CJK substring scans to 10,000 rows (`truncated` when capped); omit `created_at`/`updated_at`/`exported_at` when timestamps are disabled.

## Changes in v0.3.3

- The Running panel shows tasks for the selected real source and hides when none match. All Sources, Starred, Add-on, and MCP keep the global panel. Polling and source badge counts are unchanged.
- DSH groups sessions by workspace rather than storage tier. Sessions keep `HOT`/`COLD` badges; legacy `group=hot|cold` filters still work. A missing `cwd` gets an opaque workspace label.
- Eligible nonempty HTTP searches of file-backed sources run on two reusable workers, with up to 64 waiting jobs, a per-job deadline, and client-disconnect cancellation. The reader's `indexTruncated` badge means an index field was capped at 524,288 UTF-16 code units after redaction; it does not shorten the reader content.
- The workspace picker prefers explicit `workspaceRoots`, deduplicates canonical paths, omits auto-discovered strict ancestors of explicit roots, and marks recognized auto-discovered worktrees with `(worktree)`.
- Markdown summaries can probe up to 65,536 bytes for extended frontmatter. T3 message headers prefer a valid `updatedAt`, falling back to `createdAt`.

## Quick Start (Standalone Core)

Requirements: **Node.js `>=22.16.0`** with built-in SQLite FTS5 (no `npm install` needed; if local SQLite FTS5 is unavailable, the 6 file-backed sources — `markdown`, `claude`, `codex`, `gemini`, `aider`, and `opencode` — automatically fall back to direct file scan; install `zstd` CLI only if reading DSH `.v4.jsonl.zstd` archives).

```bash
git clone https://github.com/offzen/agent-archive-viewer.git
cd agent-archive-viewer

# Auto-discover local sources (~/.t3, ~/.claude, ~/.codex, ~/.gemini, OpenCode) and listen on 127.0.0.1:3080
node bin/archive-viewer.mjs

# Generate a starter config (0600) and run with --config so live 🔄 hot-reload tracks config edits
# (changing listener host/port requires a process restart)
node bin/archive-viewer.mjs init --out ./archive-viewer.local.json
node bin/archive-viewer.mjs --config ./archive-viewer.local.json

# Run diagnostics (--strict exits 1 on unhealthy checks), index maintenance & CLI full-text search
node bin/archive-viewer.mjs doctor --config ./archive-viewer.local.json --strict
node bin/archive-viewer.mjs index status --config ./archive-viewer.local.json --json
node bin/archive-viewer.mjs search "hybrid search" --config ./archive-viewer.local.json --json
```

Running on a remote dev server? Keep the default `127.0.0.1:3080` bind and forward over SSH (`ssh -N -L 3080:127.0.0.1:3080 my-dev-host`), or run in Docker with mandatory token authentication:

```bash
docker build -t agent-archive-viewer .
docker run --rm -p 127.0.0.1:3080:3080 -e ARCHIVE_VIEWER_TOKEN="replace-with-strong-token" \
  -v "$HOME/.claude/projects:/data/claude:ro" agent-archive-viewer --no-auto-discover --claude-dir /data/claude
```

## 🔌 Optional Companion Add-on: Repository & Hybrid Search (MCP)

`agent-archive-viewer` works **100% standalone** with zero external MCP servers. When you want cross-repo Git/Forgejo bare-mirror search, Chinese Jieba tokenization, or Hybrid Vector RRF diagnostics, attach [`gitea-search-mcp`](https://github.com/offzen/gitea-search-mcp) (or any protocol-neutral read-only search MCP over native `stdio` or Streamable HTTP/SSE):

| Capability | Core Standalone | Core + `gitea-search-mcp` Add-on |
| :--- | :---: | :---: |
| Local T3 / DSH / Claude / Codex / Gemini / Aider / OpenCode / Markdown full-text search | ✅ Built-in (native T3/DSH indexes; derived FTS5 cache and direct scan fallback for file-backed sources) | ✅ |
| Split workspace code / Markdown / Diff / Image reader & IDE deep links | ✅ Built-in | ✅ |
| Multi-repo Git / Forgejo bare-mirror `git grep` across all branches | — | ✅ |
| Chinese `Jieba` + SQLite FTS5 & Cold Session Archive repository search | — | ✅ |
| 3-Way Lexical vs Semantic Vector vs Hybrid RRF Matrix & JSON-RPC Inspector | — | ✅ |

```bash
# 1. Scan if Cursor / Claude Desktop / local ~/gitea-search-mcp is already installed on your machine
node bin/archive-viewer.mjs mcp scan

# 2. Verify JSON-RPC handshake and link into your config in one command (native stdio)
node bin/archive-viewer.mjs mcp link ~/gitea-search-mcp --mirror-root /srv/gitea-mirror --owners my-org --config ./archive-viewer.local.json

# Or paste standard Claude / Cursor { "mcpServers": { ... } } JSON into ./archive-viewer.local.json;
# when launched with --config ./archive-viewer.local.json, click 🔄 in the UI to hot-reload without restarting!
```

## Documentation & Verification

- **[User Guide — Getting Started, Web UI Tour & FAQ](docs/USER-GUIDE.md)** (Built-in Web `📖 Help` / `F1`)
- **[Configuration, CLI, Adapter Matrix & API Reference](docs/MANUAL.md)**
- **[Security Policy](SECURITY.md)** · **[Contributing](CONTRIBUTING.md)** · **[Changelog](CHANGELOG.md)** · **[Third-Party Notices](THIRD_PARTY_NOTICES.md)**
- Maintainer Docs: **[Testing & Simulation QA Guide](https://github.com/offzen/agent-archive-viewer/blob/main/docs/dev/TESTING.md)** · **[Release & Provenance Guide](https://github.com/offzen/agent-archive-viewer/blob/main/docs/dev/RELEASE.md)**

```bash
# Static hygiene + vendor SHA-256 + unit/doc-contract tests + full 8-source E2E + tarball check
npm run check:all
```

## License

Apache-2.0 — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
