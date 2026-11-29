# Contributing to agent-archive-viewer

Thank you for your interest in contributing to `agent-archive-viewer`!

## Design Constraints

1. **Zero Runtime npm Dependencies**: Core runtime (`bin/`, `lib/`) must rely strictly on built-in Node.js `>=22.16.0` APIs (`node:sqlite` with FTS5, `node:http`, `node:crypto`, `node:zlib`, `node:test`).
2. **100% Offline Frontend**: Browser assets in `public/` use no bundler and make zero external CDN requests; third-party libraries in `public/vendor/` are SHA-256 pinned in `scripts/verify-vendor.mjs`.
3. **Security & Isomorphic Parity**: Client/server sensitive-path denylists (`public/file-viewer.js` and `lib/core/fs-browser.mjs`) and documentation contracts (`test/doc-alignment.test.mjs`) are mechanically verified on every commit.

## Verification Before Submitting a PR

Requirements:
- Node.js `>=22.16.0` (tested on `22.16.0` and `24.x`)
- `zstd` CLI (for multi-frame `.v4.jsonl.zstd` fixture tests)

Run the full 5-stage local gate before opening a pull request:

```bash
npm run check:all
```

This runs public-tree hygiene (`scripts/check-hygiene.mjs`), static security invariants (`scripts/check-static-invariants.mjs`), vendor SHA-256 verification (`scripts/verify-vendor.mjs`), unit & documentation-contract tests (`node --test`), the 8-source black-box simulation E2E (`scripts/run-functional-e2e.mjs`), and isolated `npm pack` tarball verification.

See [docs/dev/TESTING.md](docs/dev/TESTING.md) for simulation sandbox details and [docs/dev/RELEASE.md](docs/dev/RELEASE.md) for the maintainer release & provenance workflow.
