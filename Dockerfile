FROM node:24-slim

# /home/node/.cache/agent-archive-viewer (0700) enables local derived FTS only when the
# container root (/) and every ancestor directory pass walkIndexPath admission policy
# (supported Linux filesystems: ext2/3/4, xfs, btrfs, tmpfs, f2fs, zfs, bcachefs).
# Under Docker overlay2 (0x794c7630), searches default to scan-only even with an ext4 mount here.
RUN apt-get update && apt-get install -y --no-install-recommends zstd ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /home/node/.cache/agent-archive-viewer \
    && chmod 0700 /home/node/.cache/agent-archive-viewer \
    && chown -R node:node /home/node/.cache

WORKDIR /app
COPY package.json LICENSE THIRD_PARTY_NOTICES.md README.md CHANGELOG.md ./
COPY docs/USER-GUIDE.md docs/MANUAL.md ./docs/
COPY bin ./bin
COPY lib ./lib
COPY public ./public
RUN chmod -R a+rX /app && chmod a+x /app/bin/*.mjs

USER node
ENV HOST=0.0.0.0
ENV PORT=3080
EXPOSE 3080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "--input-type=module", "-e", "import fs from 'node:fs'; import { parseCli } from '/app/bin/archive-viewer.mjs'; import { resolveConfig } from '/app/lib/config.mjs'; let port = Number(process.env.PORT) || 3080; let host = '127.0.0.1'; try { const entries = []; for (const d of fs.readdirSync('/proc')) { if (!/^\\d+$/.test(d)) continue; const pid = Number(d); if (pid <= 0 || pid === process.pid) continue; try { const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'); if (!raw) continue; const argv = raw.split('\\0'); if (argv.at(-1) === '') argv.pop(); const binIdx = argv.findIndex(a => /(?:^|\\/)archive-viewer\\.mjs$/.test(a)); if (binIdx >= 0) entries.push({ pid, argv, binIdx, isNode: /(?:^|\\/)node$/.test(argv[0] || '') }); } catch {} } entries.sort((a, b) => Number(b.isNode) - Number(a.isNode) || a.pid - b.pid); if (entries.length > 0) { const { pid, argv, binIdx } = entries[0]; let procEnv = process.env; try { const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8'); if (envRaw) { procEnv = {}; for (const item of envRaw.split('\\0')) { const eq = item.indexOf('='); if (eq > 0) procEnv[item.slice(0, eq)] = item.slice(eq + 1); } } } catch {} const cli = parseCli(argv.slice(binIdx + 1)); const cfg = resolveConfig({ cli, env: procEnv, options: { disableAutoDiscovery: true, localIndex: false } }); if (cfg.host && cfg.host !== '0.0.0.0' && cfg.host !== '::') host = cfg.host.includes(':') && !cfg.host.startsWith('[') ? `[${cfg.host}]` : cfg.host; if (cfg.port > 0) { port = cfg.port; } else if (cfg.port === 0) { port = 0; const inodes = new Set(); try { for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) { try { const m = /^socket:\\[(\\d+)\\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); if (m) inodes.add(m[1]); } catch {} } } catch {} for (const nf of [`/proc/${pid}/net/tcp`, `/proc/${pid}/net/tcp6`]) { try { for (const ln of fs.readFileSync(nf, 'utf8').split('\\n').slice(1)) { const c = ln.trim().split(/\\s+/); if (c[3] === '0A' && inodes.has(c[9])) { port = parseInt(c[1].split(':')[1], 16); if (port > 0) break; } } } catch {} if (port > 0) break; } if (port <= 0) process.exit(1); } } } catch {} fetch(`http://${host}:${port}/healthz`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1));"]

ENTRYPOINT ["node", "/app/bin/archive-viewer.mjs"]
