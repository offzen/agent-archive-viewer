/**
 * Persistent stdio JSON-RPC 2.0 MCP client bridge with latency telemetry,
 * protocol-neutral tool-profile auto-detection, and strict read-only allowlisting.
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { MCP_CLIENT_INFO, McpBridgeBase } from './base-bridge.mjs';

export class McpStdioBridge extends McpBridgeBase {
  constructor({ command = '', args = [], env = null, profile = 'auto', customProfile = null } = {}) {
    const argList = Array.isArray(args) ? args : [];
    super({
      transport: 'stdio',
      profile,
      customProfile,
      hintTarget: `${command} ${argList.join(' ')}`,
    });
    this.command = command;
    this.args = argList;
    const baseEnv = { ...process.env };
    delete baseEnv.ARCHIVE_VIEWER_TOKEN;
    this.env = env ? { ...baseEnv, ...env } : baseEnv;
    this.stderrTail = '';
    this.child = null;
    this.pending = new Map();
    this.buf = '';
  }

  isConfigured() {
    if (!this.command) return false;
    if (this.command.includes('/') || this.command.includes('\\')) return fs.existsSync(this.command);
    return true;
  }

  _isTransportLost() {
    return !this.child || this.child.killed || this.child.exitCode !== null;
  }

  async ensureConnected() {
    if (this.ready && this.child && !this.child.killed) return;
    if (this.connecting) return this.connecting;
    if (!this.isConfigured()) {
      const err = new Error(`MCP bridge executable not configured or not found: ${this.command || '(empty)'}`);
      this.lastError = err.message;
      throw err;
    }

    this.connecting = new Promise((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.env,
      });
      this.child = child;
      this.ready = false;
      this.buf = '';
      this.stderrTail = '';

      child.stderr.setEncoding('utf8').on('data', chunk => {
        this.stderrTail = (this.stderrTail + chunk).slice(-600);
      });

      const initTimer = setTimeout(() => {
        const err = new Error('MCP initialize timeout (12s)');
        this._teardown(err);
        reject(err);
      }, 12000);

      let initReceived = false;

      child.on('error', err => {
        if (this.child !== child) return;
        clearTimeout(initTimer);
        this._teardown(err);
        reject(err);
      });

      child.on('close', code => {
        if (this.child !== child) return;
        clearTimeout(initTimer);
        const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().split('\n').pop()}` : '';
        const err = new Error(`MCP bridge exited (code=${code})${detail}`);
        this._teardown(err);
        reject(err);
      });

      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (this.child !== child) return;
        this.buf += chunk;
        let idx;
        while ((idx = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }

          if (msg.id === 1 && !initReceived) {
            initReceived = true;
            clearTimeout(initTimer);
            if (msg.error || !msg.result || typeof msg.result !== 'object') {
              const reason = msg.error
                ? (msg.error.message || JSON.stringify(msg.error))
                : 'Invalid initialize response (missing result)';
              const err = new Error(`MCP initialize rejected: ${reason}`);
              this._teardown(err);
              reject(err);
              continue;
            }
            this.serverInfo = msg.result.serverInfo || null;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            this._discoverTools(msg.result.capabilities).then(
              () => {
                if (this.child !== child) {
                  reject(new Error(this.lastError || 'MCP bridge closed during handshake'));
                  return;
                }
                this.ready = true;
                this.connecting = null;
                this.lastError = null;
                resolve();
              },
              err => {
                this._teardown(err);
                reject(err);
              },
            );
            continue;
          }
          if (Object.hasOwn(msg, 'id') && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            const elapsedMs = Math.round((performance.now() - p.t0) * 10) / 10;
            if (msg.error) {
              const rpcErr = new Error(msg.error.message || JSON.stringify(msg.error));
              rpcErr.rpcCode = msg.error.code;
              p.reject(rpcErr);
            } else {
              p.resolve({ result: msg.result, elapsedMs, rawResponse: msg });
            }
          }
        }
      });

      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: MCP_CLIENT_INFO,
          },
        }) + '\n',
      );
    });

    return this.connecting;
  }

  _sendRpc(method, params, timeoutMs = 25000) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    const t0 = performance.now();
    return new Promise((resolve, reject) => {
      if (!this.child || !this.child.stdin || this.child.killed) {
        reject(new Error('MCP stdio process is not running'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, t0 });
      this.child.stdin.write(JSON.stringify(payload) + '\n');
    }).then(res => ({ ...res, requestPayload: payload }));
  }

  _teardown(err) {
    this.ready = false;
    this.connecting = null;
    if (err) this.lastError = err.message;
    const proc = this.child;
    this.child = null;
    if (proc) {
      try { proc.stdin?.destroy(); } catch {}
      try { proc.stdout?.destroy(); } catch {}
      try { proc.stderr?.destroy(); } catch {}
      try { proc.unref?.(); } catch {}
      try { proc.kill(); } catch {}
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  close() {
    this._teardown(new Error('Bridge closed'));
  }
}
