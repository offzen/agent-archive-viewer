/**
 * Persistent stdio JSON-RPC 2.0 MCP client bridge with latency telemetry,
 * protocol-neutral tool-profile auto-detection, and strict read-only allowlisting.
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { MCP_CLIENT_INFO, McpBridgeBase } from './base-bridge.mjs';

export class McpStdioBridge extends McpBridgeBase {
  constructor({
    command = '',
    args = [],
    env = null,
    profile = 'auto',
    customProfile = null,
    autoReconnect = true,
    reconnectDelaysMs = [3000, 10000, 30000, 60000],
    maxReconnectAttempts = 12,
    slowProbeIntervalMs = 0,
    handshakeTimeoutMs = 12000,
  } = {}) {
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
    this.autoReconnect = Boolean(autoReconnect);
    this.reconnectDelaysMs = Array.isArray(reconnectDelaysMs) && reconnectDelaysMs.length
      ? reconnectDelaysMs.map(n => Math.max(10, Number(n) || 3000))
      : [3000, 10000, 30000, 60000];
    this.maxReconnectAttempts = Number.isFinite(maxReconnectAttempts)
      ? Math.max(0, Math.trunc(maxReconnectAttempts))
      : 12;
    this.slowProbeIntervalMs = Number.isFinite(slowProbeIntervalMs)
      ? Math.max(0, Math.trunc(slowProbeIntervalMs))
      : 0;
    const minHandshakeMs = process.platform === 'win32' ? 250 : 20;
    this.handshakeTimeoutMs = Math.max(minHandshakeMs, Number(handshakeTimeoutMs) || 12000);
    this._closing = false;
    this._everReady = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._slowProbeTimer = null;
    this._pendingHandshake = null;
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

  _clearReconnectTimers() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._slowProbeTimer) {
      clearTimeout(this._slowProbeTimer);
      this._slowProbeTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this._closing || !this.autoReconnect) return;
    if (this.ready || this.connecting || this._reconnectTimer || this._slowProbeTimer) return;
    const isSlowProbe = this._reconnectAttempt >= this.maxReconnectAttempts;
    if (isSlowProbe && this.slowProbeIntervalMs <= 0) return;
    const delay = isSlowProbe
      ? this.slowProbeIntervalMs
      : this.reconnectDelaysMs[Math.min(this._reconnectAttempt, this.reconnectDelaysMs.length - 1)];
    if (!isSlowProbe) this._reconnectAttempt += 1;
    const timer = setTimeout(() => {
      if (isSlowProbe) this._slowProbeTimer = null;
      else this._reconnectTimer = null;
      if (this._closing || this.ready || this.connecting) return;
      this.ensureConnected({ _fromReconnect: true }).catch(err => {
        if (err?.noReconnect || err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.rpcCode !== undefined) {
          return;
        }
        if (!this._closing && this.autoReconnect && !this.ready && !this.connecting) {
          this._scheduleReconnect();
        }
      });
    }, delay);
    timer.unref?.();
    if (isSlowProbe) this._slowProbeTimer = timer;
    else this._reconnectTimer = timer;
  }

  async ensureConnected({ _fromReconnect = false } = {}) {
    if (this.ready && this.child && !this.child.killed) return;
    if (this.connecting) return this.connecting;
    this._clearReconnectTimers();
    if (!_fromReconnect && !this.ready && !this.connecting && this._reconnectAttempt >= this.maxReconnectAttempts) {
      this._reconnectAttempt = 0;
    }
    if (!this.isConfigured()) {
      const err = new Error(`MCP bridge executable not configured or not found: ${this.command || '(empty)'}`);
      err.noReconnect = true;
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

      let handshakeSettled = false;
      const timeoutLabel = this.handshakeTimeoutMs >= 1000
        ? `${Math.round((this.handshakeTimeoutMs / 1000) * 10) / 10}s`
        : `${this.handshakeTimeoutMs}ms`;
      const initTimer = setTimeout(() => {
        const err = new Error(`MCP initialize timeout (${timeoutLabel})`);
        this._teardown(err);
        this._scheduleReconnect();
      }, this.handshakeTimeoutMs);
      initTimer.unref?.();

      const settleHandshake = (err, ok = false) => {
        if (handshakeSettled) return;
        handshakeSettled = true;
        clearTimeout(initTimer);
        if (this._pendingHandshake && this._pendingHandshake.timer === initTimer) {
          this._pendingHandshake = null;
        }
        if (ok) resolve();
        else reject(err);
      };
      this._pendingHandshake = { timer: initTimer, cancel: err => settleHandshake(err, false) };

      let initReceived = false;

      child.on('error', err => {
        if (this.child !== child) return;
        if (err?.code === 'ENOENT' || err?.code === 'EACCES') {
          err.noReconnect = true;
        }
        this._teardown(err);
        settleHandshake(err, false);
        if (!err?.noReconnect) {
          this._scheduleReconnect();
        }
      });

      child.on('close', code => {
        if (this.child !== child) return;
        const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().split('\n').pop()}` : '';
        const err = new Error(`MCP bridge exited (code=${code})${detail}`);
        this._teardown(err);
        settleHandshake(err, false);
        this._scheduleReconnect();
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
              err.noReconnect = true;
              this._teardown(err);
              settleHandshake(err, false);
              continue;
            }
            this.serverInfo = msg.result.serverInfo || null;
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            this._discoverTools(msg.result.capabilities).then(
              () => {
                if (this.child !== child) {
                  settleHandshake(new Error(this.lastError || 'MCP bridge closed during handshake'), false);
                  return;
                }
                this._everReady = true;
                this._reconnectAttempt = 0;
                this._clearReconnectTimers();
                this.ready = true;
                this.connecting = null;
                this.lastError = null;
                settleHandshake(null, true);
              },
              err => {
                if (this.child !== child) {
                  settleHandshake(err, false);
                  return;
                }
                if (err?.rpcCode !== undefined) {
                  err.noReconnect = true;
                }
                this._teardown(err);
                settleHandshake(err, false);
                if (!err?.noReconnect) {
                  this._scheduleReconnect();
                }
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
    const effectiveErr = err || new Error('MCP bridge torn down');
    this.ready = false;
    this.connecting = null;
    if (err) this.lastError = err.message;
    if (this._pendingHandshake) {
      const ph = this._pendingHandshake;
      this._pendingHandshake = null;
      clearTimeout(ph.timer);
      ph.cancel(effectiveErr);
    }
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
    this._closing = true;
    this._clearReconnectTimers();
    this._teardown(new Error('Bridge closed'));
  }
}
