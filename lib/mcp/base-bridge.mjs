/**
 * Shared protocol-neutral MCP Client Session Base (`McpBridgeBase`).
 * Centralizes profile registry initialization, `tools/list` auto-detection,
 * mode-to-tool resolution, and read-only allowlist enforcement across
 * both `McpStdioBridge` and `McpHttpBridge`.
 */

import fs from 'node:fs';
import { buildProfileRegistry, detectProfileFromTools } from './profiles.mjs';

const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '0.3.2';
  } catch {
    return '0.3.2';
  }
})();

export const MCP_CLIENT_INFO = { name: 'agent-archive-viewer', version: PKG_VERSION };

export class McpBridgeBase {
  constructor({ transport = 'stdio', profile = 'auto', customProfile = null, hintTarget = '' } = {}) {
    this.transport = transport;
    this.requestedProfile = profile || 'auto';

    const { profiles, allowlist } = buildProfileRegistry(customProfile);
    this.profiles = profiles;
    this.allowedTools = allowlist;
    this.customProfileId = customProfile ? String(customProfile.id || 'custom').trim() : null;

    if (this.requestedProfile !== 'auto' && this.profiles[this.requestedProfile]) {
      this.detectedProfile = this.requestedProfile;
    } else if (this.customProfileId) {
      this.detectedProfile = this.customProfileId;
    } else if (/gitea-search/i.test(String(hintTarget || ''))) {
      this.detectedProfile = 'gitea-search-v2';
    } else {
      this.detectedProfile = 'generic-search';
    }

    this.discoveredTools = [];
    this.toolsListSupported = null;
    this.serverInfo = null;
    this.lastError = null;
    this.ready = false;
    this.connecting = null;
    this.nextId = 10;
  }

  getProfile() {
    return this.profiles[this.detectedProfile] || this.profiles['generic-search'];
  }

  resolveModeCall(mode) {
    const prof = this.getProfile();
    const toolName = prof.map[mode] || (mode === 'hybrid' ? prof.map.docs : null);
    const extraArgs = prof.extraArgs?.[mode] ? { ...prof.extraArgs[mode] } : {};
    return { toolName, extraArgs };
  }

  _isTransportLost() {
    return false;
  }

  async _discoverTools(initCapabilities = null) {
    try {
      const { result } = await this._sendRpc('tools/list', {}, 6000);
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      this.discoveredTools = tools;
      this.toolsListSupported = true;
      const detected = detectProfileFromTools({
        tools,
        profiles: this.profiles,
        allowlist: this.allowedTools,
        requestedProfile: this.requestedProfile,
        customProfileId: this.customProfileId,
        serverInfo: this.serverInfo,
      });
      if (detected) this.detectedProfile = detected;
    } catch (err) {
      if (this._isTransportLost()) {
        throw err;
      }
      if (initCapabilities && Object.hasOwn(initCapabilities, 'tools') && err?.rpcCode !== -32601) {
        const wrapped = new Error(`MCP tools/list failed: ${err instanceof Error ? err.message : String(err)}`);
        if (err?.rpcCode !== undefined) wrapped.rpcCode = err.rpcCode;
        throw wrapped;
      }
      this.toolsListSupported = false;
    }
  }

  async callToolWithTrace(name, args = {}, timeoutMs = 25000) {
    if (!this.allowedTools.has(name) && typeof this.isConfigured === 'function' && this.isConfigured() && !this.ready) {
      await this.ensureConnected();
    }
    if (!this.allowedTools.has(name)) {
      const err = new Error(`Tool "${name}" is not in the read-only search allowlist`);
      err.statusCode = 403;
      throw err;
    }
    await this.ensureConnected();
    return this._sendRpc('tools/call', { name, arguments: args }, timeoutMs);
  }

  async callTool(name, args = {}, timeoutMs = 25000) {
    const { result } = await this.callToolWithTrace(name, args, timeoutMs);
    return result;
  }
}
