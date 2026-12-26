import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpStdioBridge } from '../lib/mcp/bridge.mjs';
import { createMcpBridge } from '../lib/mcp/http-bridge.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

function makeFlakyBridgeScript(tmp) {
  const script = path.join(tmp, 'flaky-mcp.mjs');
  fs.writeFileSync(
    script,
    `
import fs from 'node:fs';
import readline from 'node:readline';

const [countFile, modeFile] = process.argv.slice(2);
const n = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0) + 1;
fs.writeFileSync(countFile, String(n), 'utf8');
const modes = fs.readFileSync(modeFile, 'utf8').trim().split(',');
const mode = modes[Math.min(n - 1, modes.length - 1)] || 'ok';

if (mode === 'exit255') {
  process.stderr.write('ssh: connect to host 198.51.100.1 port 7021: Connection timed out\\n');
  process.exit(255);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'flaky-test', version: '1.0' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'search_docs', inputSchema: { type: 'object' } }] },
    }) + '\\n');
  }
});
`,
    'utf8',
  );
  return script;
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return false;
}

test('createMcpBridge defaults slowProbeIntervalMs to 300_000, preserves maxReconnectAttempts=12, and allows disabling with 0', () => {
  const bDefault = createMcpBridge({ command: 'echo' });
  assert.equal(bDefault.maxReconnectAttempts, 12);
  assert.equal(bDefault.slowProbeIntervalMs, 300_000);
  const bDisabled = createMcpBridge({ command: 'echo', slowProbeIntervalMs: 0 });
  assert.equal(bDisabled.maxReconnectAttempts, 12);
  assert.equal(bDisabled.slowProbeIntervalMs, 0);
  bDefault.close();
  bDisabled.close();
});

test('McpStdioBridge slowProbeIntervalMs recovers after maxReconnectAttempts is exhausted', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-slow-probe-'));
  const script = makeFlakyBridgeScript(tmp);
  const countFile = path.join(tmp, 'count.txt');
  const modeFile = path.join(tmp, 'mode.txt');
  // Spawn #1 initial (fail), #2 fast retry #1 (fail), #3 slow probe #1 (fail), #4 slow probe #2 (ok)
  fs.writeFileSync(modeFile, 'exit255,exit255,exit255,ok', 'utf8');

  const bridge = new McpStdioBridge({
    command: process.execPath,
    args: [script, countFile, modeFile],
    autoReconnect: true,
    maxReconnectAttempts: 1,
    reconnectDelaysMs: [25],
    slowProbeIntervalMs: 80,
  });

  try {
    await assert.rejects(() => bridge.ensureConnected(), /MCP bridge exited \(code=255\)/);
    assert.equal(await waitFor(() => bridge.ready), true, 'slow probe must reconnect after fast retries exhaust');
    assert.equal(bridge.lastError, null);
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 4);
  } finally {
    bridge.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('McpStdioBridge halts after maxReconnectAttempts when slowProbeIntervalMs is 0', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-slow-probe-off-'));
  const script = makeFlakyBridgeScript(tmp);
  const countFile = path.join(tmp, 'count.txt');
  const modeFile = path.join(tmp, 'mode.txt');
  fs.writeFileSync(modeFile, 'exit255,exit255,ok', 'utf8');

  const bridge = new McpStdioBridge({
    command: process.execPath,
    args: [script, countFile, modeFile],
    autoReconnect: true,
    maxReconnectAttempts: 1,
    reconnectDelaysMs: [20],
    slowProbeIntervalMs: 0,
  });

  try {
    await assert.rejects(() => bridge.ensureConnected(), /MCP bridge exited/);
    // Child startup is not bounded by the reconnect delay on loaded runners.
    assert.ok(await waitFor(() => !bridge.connecting && !bridge.child &&
      Number(fs.readFileSync(countFile, 'utf8')) === 2), 'second child must exit');
    assert.equal(bridge._reconnectTimer, null);
    assert.equal(bridge._slowProbeTimer, null);
    assert.equal(bridge.ready, false);
    assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 2);
  } finally {
    bridge.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('POST /api/mcp/reconnect enforces CSRF and handles unconfigured/error/recovery states', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-reconnect-api-'));
  const script = makeFlakyBridgeScript(tmp);
  const countFile = path.join(tmp, 'count.txt');
  const modeFile = path.join(tmp, 'mode.txt');
  fs.writeFileSync(modeFile, 'exit255,ok', 'utf8');

  const mcpBridge = new McpStdioBridge({
    command: process.execPath,
    args: [script, countFile, modeFile],
    autoReconnect: false,
  });

  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    noLocalIndex: true,
    disableAutoDiscovery: true,
    eagerConnect: false,
    sources: {},
    workspaceRoots: [],
    mcpBridge,
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const uncfg = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    noLocalIndex: true,
    disableAutoDiscovery: true,
    eagerConnect: false,
    sources: {},
    workspaceRoots: [],
    mcp: {},
  });
  await new Promise(resolve => uncfg.server.listen(0, '127.0.0.1', resolve));
  const uncfgUrl = `http://127.0.0.1:${uncfg.server.address().port}`;

  try {
    // Missing CSRF header -> 403
    const r403 = await fetch(`${baseUrl}/api/mcp/reconnect`, { method: 'POST' });
    assert.equal(r403.status, 403);

    // Unconfigured -> 400
    const r400 = await fetch(`${uncfgUrl}/api/mcp/reconnect`, {
      method: 'POST',
      headers: { 'X-Archive-Viewer-CSRF': '1' },
    });
    assert.equal(r400.status, 400);
    const j400 = await r400.json();
    assert.equal(j400.ok, false);
    assert.equal(j400.mcp.configured, false);

    // First attempt exits 255 -> 502 with mcp state
    const r502 = await fetch(`${baseUrl}/api/mcp/reconnect`, {
      method: 'POST',
      headers: { 'X-Archive-Viewer-CSRF': '1' },
    });
    assert.equal(r502.status, 502);
    const j502 = await r502.json();
    assert.equal(j502.ok, false);
    assert.equal(j502.mcp.ready, false);
    assert.match(j502.error, /code=255/);

    // Second attempt succeeds -> 200 ready:true lastError:null
    const r200 = await fetch(`${baseUrl}/api/mcp/reconnect`, {
      method: 'POST',
      headers: { 'X-Archive-Viewer-CSRF': '1' },
    });
    assert.equal(r200.status, 200);
    const j200 = await r200.json();
    assert.equal(j200.ok, true);
    assert.equal(j200.mcp.ready, true);
    assert.equal(j200.mcp.lastError, null);
    assert.deepEqual(j200.mcp.discoveredTools, ['search_docs']);
  } finally {
    mcpBridge.close();
    server.close();
    uncfg.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
