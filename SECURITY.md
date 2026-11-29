# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `0.3.x` | ✅ |
| `< 0.3.0` | — |

## Security Architecture Summary

`agent-archive-viewer` is designed as a **read-only, loopback-first (`127.0.0.1`)** local workbench:

- **Network & Browser Isolation**: Non-loopback binds (`0.0.0.0`, `::`, LAN IPs) refuse to start unless `--auth-token` / `ARCHIVE_VIEWER_TOKEN` is configured (`timingSafeEqual` + `HttpOnly; SameSite=Strict` cookies). Unauthenticated loopback listeners enforce `Host`-header DNS rebinding checks and `POST` CSRF/Origin guards, with strict `Content-Security-Policy` (`script-src 'self'`, sandboxed SVG preview).
- **Filesystem Containment & Denylist**: Workspace browsing resolves `fs.realpathSync` against explicit roots, rejects broad system/home roots (`/`, `$HOME`, `/etc`, `/var`), and enforces an isomorphic client/server path-aware credential denylist (`.env*` except `.env.example`, SSH/TLS private keys, `.kube/config`, `.aws/credentials`, `.docker/config.json`, `.mcp.json`, `*.local.json`, `*.tfstate`, shell histories).
- **Linear-Time Secret Redaction**: Transcripts, titles, workspace text previews, local SQLite FTS5 cache entries, Markdown exports, and MCP responses pass through deterministic $O(n)$ secret redaction before leaving the server.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for undisclosed security vulnerabilities (such as sandbox escapes, authentication bypasses, XSS/CSRF vectors, or secret-redaction bypasses).

Instead, report vulnerabilities privately via [GitHub Private Vulnerability Reporting](https://github.com/offzen/agent-archive-viewer/security/advisories/new) with a minimal reproduction.
