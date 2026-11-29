/**
 * Streamable HTTP / SSE JSON-RPC 2.0 MCP Client Bridge.
 * Supports both `application/json` and `text/event-stream` (SSE) MCP server responses,
 * tracks `Mcp-Session-Id`, and shares profile auto-detection & read-only allowlist
 * enforcement with `McpStdioBridge` via `McpBridgeBase`.
 */

import { performance } from 'node:perf_hooks';
import { MCP_CLIENT_INFO, McpBridgeBase } from './base-bridge.mjs';
import { McpStdioBridge } from './bridge.mjs';

/**
 * Parses SSE `data:` JSON-RPC frames from a `text/event-stream` HTTP body.
 * @param {string} rawText
 */
export function parseSseJsonRpc(rawText) {
  const messages = [];
  const blocks = String(rawText || '').split(/\r?\n\r?\n/);
  for (const blk of blocks) {
    const dataLines = blk
      .split(/\r?\n/)
      .filter(l => l.startsWith('data:'))
      .map(l => l.slice(5).trim())
      .filter(Boolean);
    if (!dataLines.length) continue;
    const payload = dataLines.join('\n');
    try {
      messages.push(JSON.parse(payload));
    } catch {}
  }
  return messages;
}

export class McpHttpBridge extends McpBridgeBase {
  constructor({ url = '', headers = null, profile = 'auto', customProfile = null } = {}) {
    const cleanUrl = String(url || '').trim();
    super({
      transport: 'http',
      profile,
      customProfile,
      hintTarget: cleanUrl,
    });
    this.url = cleanUrl;
    this.headers = headers && typeof headers === 'object' ? { ...headers } : {};
    this.sessionId = null;
  }

  isConfigured() {
    return /^https?:\/\/.+/i.test(this.url);
  }

  async _postJsonRpc(payload, timeoutMs = 25000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const t0 = performance.now();
    try {
      const reqHeaders = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...this.headers,
      };
      if (this.sessionId) reqHeaders['Mcp-Session-Id'] = this.sessionId;
      const res = await fetch(this.url, {
        method: 'POST',
        headers: reqHeaders,
        body: JSON.stringify(payload),
        redirect: Object.keys(this.headers).length > 0 ? 'error' : 'follow',
        signal: controller.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;

      const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
      if (res.status === 202 || res.status === 204) {
        return { result: null, elapsedMs, requestPayload: payload, rawResponse: null };
      }
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 404 || res.status === 410) {
          this.ready = false;
          this.sessionId = null;
        }
        const httpErr = new Error(`MCP HTTP ${res.status}: ${text.slice(0, 240)}`);
        this.lastError = httpErr.message;
        throw httpErr;
      }
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      let msg;
      if (ctype.includes('text/event-stream')) {
        const events = parseSseJsonRpc(text);
        msg = events.find(e => Object.hasOwn(e, 'id') && e.id === payload.id) || events[events.length - 1];
      } else {
        msg = JSON.parse(text || '{}');
      }
      if (!msg) throw new Error('Empty JSON-RPC response from HTTP MCP endpoint');
      if (msg.error) {
        const rpcErr = new Error(msg.error.message || JSON.stringify(msg.error));
        rpcErr.rpcCode = msg.error.code;
        throw rpcErr;
      }
      return { result: msg.result, elapsedMs, requestPayload: payload, rawResponse: msg };
    } catch (err) {
      if (err?.rpcCode === undefined && !String(err?.message || '').startsWith('MCP HTTP ')) {
        this.ready = false;
      }
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  _sendRpc(method, params, timeoutMs = 25000) {
    const id = this.nextId++;
    return this._postJsonRpc({ jsonrpc: '2.0', id, method, params }, timeoutMs);
  }

  async ensureConnected() {
    if (this.ready) return;
    if (this.connecting) return this.connecting;
    if (!this.isConfigured()) {
      const err = new Error(`MCP HTTP URL not configured or invalid: ${this.url || '(empty)'}`);
      this.lastError = err.message;
      throw err;
    }

    this.connecting = (async () => {
      try {
        const initRes = await this._postJsonRpc(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: MCP_CLIENT_INFO,
            },
          },
          12000,
        );
        if (!initRes.result || typeof initRes.result !== 'object') {
          throw new Error('MCP HTTP initialize rejected: missing result');
        }
        this.serverInfo = initRes.result.serverInfo || null;
        await this._postJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, 4000).catch(() => {});
        await this._discoverTools(initRes.result.capabilities);
        this.ready = true;
        this.lastError = null;
      } catch (err) {
        this.ready = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.connecting = null;
      }
    })();

    return this.connecting;
  }

  close() {
    this.ready = false;
    this.sessionId = null;
  }
}

/**
 * Factory creating either an HTTP/SSE or stdio MCP client bridge.
 * @param {object} [mcpConfig]
 */
export function createMcpBridge(mcpConfig = {}) {
  const transport = (mcpConfig.transport || (mcpConfig.url ? 'http' : 'stdio')).toLowerCase();
  if (transport === 'http' || transport === 'sse') {
    return new McpHttpBridge({
      url: mcpConfig.url,
      headers: mcpConfig.headers,
      profile: mcpConfig.profile,
      customProfile: mcpConfig.customProfile,
    });
  }
  return new McpStdioBridge({
    command: mcpConfig.command,
    args: mcpConfig.args,
    env: mcpConfig.env,
    profile: mcpConfig.profile,
    customProfile: mcpConfig.customProfile,
  });
}
