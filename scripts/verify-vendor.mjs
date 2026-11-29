#!/usr/bin/env node
/**
 * Verifies SHA-256 checksums of bundled offline vendor assets under public/vendor/.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VENDOR_DIR = path.resolve(fileURLToPath(new URL('../public/vendor', import.meta.url)));

const EXPECTED = {
  'github-dark.min.css': '9f208d022102b1d0c7aebfecd8e42ca7997d5de636649d2b31ea63093d809019',
  'github.min.css': '3a9a5def8b9c311e5ae43abde85c63133185eed4f0d9f67fea4b00a8308cf066',
  'highlight.min.js': '8ab71eb09c51f501e5e25157d9cff100e46cc29bcbfc744d0b746d451fca7f53',
  'marked.min.js': '934e3e36e9e2da0afb1a6e75075bb0f09af05293a844e84a7477ef40911c349a',
  'mermaid.min.js': 'a43bc1afd446f9c4cc66ac5dd45d02e8d65e26fc5344ec0ef787f88d6ddb6f9e',
  'purify.min.js': 'f69a46022ab1f53e969c8ebbca98172c8995785a9b3be72ea4a12d25b1a1bf67',
};

let ok = true;
for (const [file, want] of Object.entries(EXPECTED)) {
  const fp = path.join(VENDOR_DIR, file);
  if (!fs.existsSync(fp)) {
    console.error(`[vendor] MISSING: ${file}`);
    ok = false;
    continue;
  }
  const got = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
  if (got !== want) {
    console.error(`[vendor] MISMATCH ${file}: expected ${want}, got ${got}`);
    ok = false;
  }
}

if (!ok) process.exit(1);
console.log(`[vendor] OK — verified ${Object.keys(EXPECTED).length} offline vendor assets.`);
