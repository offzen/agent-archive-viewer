/**
 * Protocol-neutral MCP Search Tool Profiles, argument mappers,
 * auto-detection from `tools/list`, and strict read-only allowlisting.
 */

export const DEFAULT_ARG_MAP = {
  queryParam: 'query',
  limitParam: 'max_results',
  docRepoParam: 'repo',
  docPathParam: 'path',
  docUriParam: 'uri',
  docOffsetParam: 'offset',
  docLimitParam: 'limit',
};

export const BUILTIN_PROFILES = {
  'generic-search': {
    id: 'generic-search',
    label: 'Generic Search MCP',
    capabilities: { hybrid: false, semantic: false, docs: true, code: false, workspace: false },
    map: {
      hybrid: null,
      semantic: null,
      docs: 'search_docs',
      code: null,
      workspace: null,
      read: 'read_file',
      repos: null,
    },
    extraArgs: {},
    argMap: { ...DEFAULT_ARG_MAP },
  },
  'gitea-search-v2': {
    id: 'gitea-search-v2',
    label: 'gitea-search-mcp v2.0 (FTS5 + git-grep)',
    capabilities: { hybrid: false, semantic: false, docs: true, code: true, workspace: false },
    map: {
      hybrid: null,
      semantic: null,
      docs: 'search_docs',
      code: 'search_code',
      workspace: null,
      read: 'read_file',
      repos: 'list_repositories',
    },
    extraArgs: {},
    argMap: { ...DEFAULT_ARG_MAP },
  },
  'gitea-search-v2.1': {
    id: 'gitea-search-v2.1',
    label: 'gitea-search-mcp v2.1 (FTS5 + Vector RRF)',
    capabilities: { hybrid: true, semantic: true, docs: true, code: true, workspace: false },
    map: {
      hybrid: 'search_docs',
      semantic: 'search_docs',
      docs: 'search_docs',
      code: 'search_code',
      workspace: null,
      read: 'read_file',
      repos: 'list_repositories',
    },
    extraArgs: {
      hybrid: { mode: 'hybrid' },
      semantic: { mode: 'semantic' },
      docs: { mode: 'lexical' },
    },
    argMap: { ...DEFAULT_ARG_MAP },
  },
};

export const DEFAULT_READONLY_TOOLS = [
  'search',
  'search_docs',
  'search_code',
  'hybrid_search',
  'semantic_search',
  'vector_search',
  'read_file',
  'read_doc',
  'read_document',
  'get_document',
  'list_repositories',
  'list_repos',
  'list_documents',
  'search_gitea_docs',
  'search_gitea',
  'read_gitea_file',
  'list_gitea_repos',
];

const MUTATING_TOOL_RE = /(?:^|_|-)(delete|remove|drop|destroy|write|edit|create|insert|update|patch|put|post|push|sync|commit|merge|exec|execute|run|kill|restart|chmod|chown)(?:$|_|-)/i;

export function isSafeReadOnlyToolName(name) {
  const s = String(name || '').trim();
  if (!s || MUTATING_TOOL_RE.test(s)) return false;
  return /^(search|query|find|grep|read|get|list|fetch)(?:$|_|-)/i.test(s);
}

function inferSearchArgMap(toolDef) {
  const props = toolDef?.inputSchema?.properties;
  if (!props || typeof props !== 'object') return {};
  const out = {};
  for (const cand of ['query', 'q', 'pattern', 'text', 'search_query']) {
    if (Object.hasOwn(props, cand)) {
      out.queryParam = cand;
      break;
    }
  }
  for (const cand of ['max_results', 'limit', 'top_k', 'topK', 'k', 'count']) {
    if (Object.hasOwn(props, cand)) {
      out.limitParam = cand;
      break;
    }
  }
  return out;
}

function inferReadArgMap(toolDef) {
  const props = toolDef?.inputSchema?.properties;
  if (!props || typeof props !== 'object') return {};
  const out = {};
  const hasRepo = Object.hasOwn(props, 'repo') || Object.hasOwn(props, 'repository');
  if (Object.hasOwn(props, 'repository') && !Object.hasOwn(props, 'repo')) out.docRepoParam = 'repository';
  for (const cand of ['path', 'file_path', 'filepath', 'file']) {
    if (Object.hasOwn(props, cand)) {
      out.docPathParam = cand;
      break;
    }
  }
  if (!hasRepo) {
    for (const cand of ['uri', 'url', 'id', 'doc_id']) {
      if (Object.hasOwn(props, cand)) {
        out.docUriParam = cand;
        out.preferUriRead = true;
        break;
      }
    }
  }
  return out;
}

export function buildProfileRegistry(customProfile = null) {
  const profiles = structuredClone(BUILTIN_PROFILES);
  const allowlist = new Set(DEFAULT_READONLY_TOOLS);

  if (customProfile && typeof customProfile === 'object') {
    const id = String(customProfile.id || 'custom').trim();
    const map = customProfile.map || {};
    profiles[id] = {
      id,
      label: customProfile.label || `Custom MCP Profile (${id})`,
      capabilities: {
        hybrid: Boolean(customProfile.capabilities?.hybrid ?? map.hybrid),
        semantic: Boolean(customProfile.capabilities?.semantic ?? map.semantic),
        docs: Boolean(customProfile.capabilities?.docs ?? map.docs),
        code: Boolean(customProfile.capabilities?.code ?? map.code),
        workspace: Boolean(customProfile.capabilities?.workspace ?? map.workspace),
      },
      map: {
        hybrid: map.hybrid || null,
        semantic: map.semantic || null,
        docs: map.docs || null,
        code: map.code || null,
        workspace: map.workspace || null,
        read: map.read || null,
        repos: map.repos || null,
      },
      extraArgs: customProfile.extraArgs || {},
      scopeFlags: customProfile.scopeFlags || {},
      argMap: { ...DEFAULT_ARG_MAP, ...(customProfile.argMap || {}) },
    };
    for (const toolName of Object.values(map)) {
      if (typeof toolName === 'string' && toolName) allowlist.add(toolName);
    }
    if (Array.isArray(customProfile.allowlist)) {
      for (const t of customProfile.allowlist) {
        if (typeof t === 'string' && t) allowlist.add(t);
      }
    }
  }

  return { profiles, allowlist };
}

export function detectProfileFromTools({
  tools = [],
  profiles,
  allowlist,
  requestedProfile = 'auto',
  customProfileId = null,
  serverInfo = null,
} = {}) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const byName = new Map(tools.map(t => [t.name, t]));

  if (requestedProfile !== 'auto' && profiles[requestedProfile]) {
    return requestedProfile;
  }

  if (customProfileId && profiles[customProfileId]) {
    const customTools = Object.values(profiles[customProfileId].map).filter(Boolean);
    if (customTools.some(t => byName.has(t))) {
      return customProfileId;
    }
  }

  // Official companion add-on: gitea-search-mcp v2.0 / v2.1 (and legacy alias)
  const searchDocs = byName.get('search_docs');
  if (searchDocs && (byName.has('search_code') || byName.has('list_repositories') || /gitea/i.test(serverInfo?.name || ''))) {
    const hasMode = Boolean(searchDocs.inputSchema?.properties?.mode);
    return hasMode ? 'gitea-search-v2.1' : 'gitea-search-v2';
  }
  if (byName.has('search_gitea_docs')) {
    profiles['gitea-search-v2'] = {
      ...profiles['gitea-search-v2'],
      map: {
        hybrid: null,
        semantic: null,
        docs: 'search_gitea_docs',
        code: byName.has('search_gitea') ? 'search_gitea' : null,
        workspace: null,
        read: byName.has('read_gitea_file') ? 'read_gitea_file' : null,
        repos: byName.has('list_gitea_repos') ? 'list_gitea_repos' : null,
      },
    };
    return 'gitea-search-v2';
  }

  // Generic protocol-neutral search MCP server adaptation
  const findTool = candidates => candidates.find(c => byName.has(c)) || null;
  const docsTool =
    findTool(['search_docs', 'search', 'query_docs', 'query', 'find_docs']) ||
    tools.find(t => isSafeReadOnlyToolName(t.name) && /search|query|find/i.test(t.name) && !/code|grep/i.test(t.name))?.name ||
    null;
  const hybridTool = findTool(['hybrid_search', 'search_hybrid']);
  const semanticTool = findTool(['semantic_search', 'vector_search', 'search_semantic']);
  const codeTool =
    findTool(['search_code', 'code_search', 'grep']) ||
    tools.find(t => isSafeReadOnlyToolName(t.name) && /code|grep/i.test(t.name))?.name ||
    null;
  const readTool =
    findTool(['read_file', 'read_doc', 'read_document', 'get_document', 'get_file']) ||
    tools.find(t => isSafeReadOnlyToolName(t.name) && /^(read|get)_/i.test(t.name))?.name ||
    null;
  const reposTool = findTool(['list_repositories', 'list_repos', 'list_documents', 'list_collections']);

  const extraArgs = {};
  let effectiveHybrid = hybridTool;
  let effectiveSemantic = semanticTool;
  if (docsTool && byName.get(docsTool)?.inputSchema?.properties?.mode) {
    if (!effectiveHybrid) {
      effectiveHybrid = docsTool;
      extraArgs.hybrid = { mode: 'hybrid' };
    }
    if (!effectiveSemantic) {
      effectiveSemantic = docsTool;
      extraArgs.semantic = { mode: 'semantic' };
    }
    extraArgs.docs = { mode: 'lexical' };
  }

  const primarySearchDef = byName.get(docsTool || effectiveHybrid || effectiveSemantic || codeTool);
  const readDef = byName.get(readTool);
  const mergedArgMap = {
    ...DEFAULT_ARG_MAP,
    ...inferSearchArgMap(primarySearchDef),
    ...inferReadArgMap(readDef),
  };

  for (const tName of [docsTool, effectiveHybrid, effectiveSemantic, codeTool, readTool, reposTool]) {
    if (tName && isSafeReadOnlyToolName(tName) && allowlist) allowlist.add(tName);
  }

  const srvName = serverInfo?.name ? `Generic MCP (${serverInfo.name})` : 'Generic Search MCP';
  profiles['generic-search'] = {
    id: 'generic-search',
    label: srvName,
    capabilities: {
      hybrid: Boolean(effectiveHybrid),
      semantic: Boolean(effectiveSemantic),
      docs: Boolean(docsTool),
      code: Boolean(codeTool),
      workspace: false,
    },
    map: {
      hybrid: effectiveHybrid || null,
      semantic: effectiveSemantic || null,
      docs: docsTool || codeTool || null,
      code: codeTool || null,
      workspace: null,
      read: readTool || null,
      repos: reposTool || null,
    },
    extraArgs,
    argMap: mergedArgMap,
  };

  return 'generic-search';
}

export function buildMcpSearchArgs(prof, { mode, q, maxResults = 20, scope = 'curated', sessionRepo = '' } = {}) {
  const argMap = { ...DEFAULT_ARG_MAP, ...(prof?.argMap || {}) };
  const extraArgs = prof?.extraArgs?.[mode] ? { ...prof.extraArgs[mode] } : {};
  const clampedMax = Math.max(1, Math.min(50, Number(maxResults) || 20));
  const toolArgs = { ...extraArgs, [argMap.queryParam || 'query']: q };
  if (argMap.limitParam !== null && argMap.limitParam !== false) {
    toolArgs[argMap.limitParam || 'max_results'] = clampedMax;
  }
  if (scope === 'sessions') {
    if (mode === 'code' && sessionRepo) {
      toolArgs[argMap.docRepoParam || 'repo'] = sessionRepo;
    } else if (prof?.scopeFlags?.sessions && mode !== 'workspace') {
      Object.assign(toolArgs, prof.scopeFlags.sessions);
    }
  } else if (scope === 'all') {
    if (prof?.scopeFlags?.all && ['docs', 'semantic', 'hybrid'].includes(mode)) {
      Object.assign(toolArgs, prof.scopeFlags.all);
    }
  }
  return toolArgs;
}

export function buildMcpReadArgs(prof, { repo = '', path: docPath = '', uri = '', offset = 0, limit = 800 } = {}) {
  const argMap = { ...DEFAULT_ARG_MAP, ...(prof?.argMap || {}) };
  if (argMap.preferUriRead || (uri && (!repo || repo === 'mcp'))) {
    return { [argMap.docUriParam || 'uri']: uri || docPath };
  }
  const out = {};
  if (repo && repo !== 'mcp' && argMap.docRepoParam) {
    out[argMap.docRepoParam] = repo;
  }
  out[argMap.docPathParam || 'path'] = docPath || uri;
  if (argMap.docOffsetParam) out[argMap.docOffsetParam] = offset;
  if (argMap.docLimitParam) out[argMap.docLimitParam] = limit;
  return out;
}
