/**
 * ViewerKit — Shared offline Markdown/Code Viewer, Split Drawer, File Tabs,
 * In-File Search & Line Jump, Word Wrap, Font/Width Controls, Lazy Mermaid Diagrams,
 * URL Deep Link Sync, Theme & Sidebar Controllers, Cross-Platform Root-Aware Link Classifier,
 * and External Editor Launcher for Agent Archive Viewer.
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'viewer_editor_prefs_v1';
  const THEME_KEY = 'viewer_theme_v1';
  const SIDEBAR_KEY = 'viewer_sidebar_collapsed_v1';
  const FONT_KEY = 'viewer_font_size_v1';
  const WIDTH_KEY = 'viewer_reading_width_v1';
  const WRAP_KEY = 'viewer_code_wrap_v1';
  const TABS_KEY = 'viewer_recent_tabs_v1';
  const DRAWER_W_KEY = 'viewer_drawer_width_v1';
  const MAX_TABS = 8;
  const MAX_HLJS_EXPLICIT_CHARS = 256 * 1024;
  const MAX_HLJS_AUTO_CHARS = 64 * 1024;

  const FALLBACK_I18N = {
    vkCustomPreset: 'Custom URI Template',
    vkMermaidLoading: 'Rendering Mermaid diagram…',
    vkMermaidFallback: 'Mermaid fallback: {err}',
    vkCopyCode: 'Copy',
    vkCopiedCode: 'Copied',
    vkOpenInViewerTitle: 'Open {path}:{line} in split file viewer',
    vkServicePathTitle: 'System/non-allowlisted path: {path} — click to copy path',
    vkOpenThreadTitle: 'Open session {id} in Archive Viewer',
    vkCopiedThread: 'Copied Thread ID: {id}',
    vkCopyThreadFailed: 'Clipboard unavailable; Thread ID: {id}',
    vkSessionSourceMissing: 'Source {source} is not configured; copied ID: {id}',
    vkSessionSourceMissingNoCopy: 'Source {source} is not configured; copy ID manually: {id}',
    vkSessionOpenFailed: 'Failed to open {source} session ({err}); copied ID: {id}',
    vkSessionOpenFailedNoCopy: 'Failed to open {source} session ({err}); copy ID manually: {id}',
    vkCopiedServicePath: 'System/non-allowlisted path copied: {path}',
    vkLines: '{n} lines',
    vkTruncated: 'Truncated (>2 MB)',
    vkPreview: 'Preview',
    vkCode: 'Source',
    vkImage: 'Image',
    vkGrid: '🏁 Grid',
    vkGridTitle: 'Toggle checkerboard background',
    vkFit: '🔍 Fit',
    vkZoom1x: '🔍 1:1',
    vkZoomTitle: 'Toggle 1:1 vs fit to pane',
    vkFind: '🔍 Find',
    vkFindTitle: 'Find in file / jump to line (Ctrl+F)',
    vkWrap: '↩ Wrap',
    vkWrapTitle: 'Toggle word wrap',
    vkCopyPath: 'Copy Path',
    vkCopyPathTitle: 'Copy absolute file path',
    vkCopyCli: 'CLI',
    vkCopyCliTitle: 'Copy local terminal open command',
    vkFindInFilePlaceholder: 'Find inside file…',
    vkJumpLinePlaceholder: 'Jump to line…',
    vkJumpBtn: 'Go',
    vkPrevHitTitle: 'Previous match (Shift+Enter)',
    vkNextHitTitle: 'Next match (Enter)',
    vkCloseFindTitle: 'Close find',
    loading: 'Loading…',
    vkBinaryTitle: '📦 Binary file preview unavailable',
    vkBinarySub: 'File size {size}. Open in your external editor or terminal above.',
    vkToc: 'Contents',
    vkCopiedPath: 'Copied path: {path}',
    vkCopiedCli: 'Copied command: {cmd}',
    vkCloseTabTitle: 'Close tab',
    vkSplitView: '◫ Split',
    vkMaxView: '⛶ Full',
    vkSplitTitle: 'Restore split view',
    vkMaxTitle: 'Maximize file pane',
    vkCloseDrawerTitle: 'Close file drawer',
    vkReadingFile: 'Loading file…',
    vkIsDirTitle: '📁 Target path is a directory',
    vkBrowseDirBtn: '📁 Browse directory in sidebar file tree',
    vkCopyDirBtn: 'Copy Directory Path',
    vkCopiedDir: 'Copied directory path: {path}',
    vkOpenFileFailed: 'Failed to open file: {err}',
    vkSelectRootTitle: 'Select workspace root',
    vkRefreshDirTitle: 'Refresh directory tree',
    vkFilterFilesPlaceholder: 'Filter files by name…',
    vkLoadingWs: 'Loading workspaces…',
    vkNoWorkspaces: '(No workspaces available)',
    vkNoLocalWs: 'No local workspace directories detected',
    vkEmptyDir: '(Empty directory / no matching files)',
    vkSettingsTitle: '⚙️ External Editor Settings',
    vkSettingsDefaultLabel: 'Default External Editor',
    vkSettingsSshLabel: 'SSH Host Alias (from ~/.ssh/config)',
    vkSettingsSshHint: 'Used to build Remote-SSH URIs (e.g. vscode://vscode-remote/ssh-remote+my-dev-host/path:1:1).',
    vkSettingsWebLabel: 'Web IDE Base URL (optional, e.g. code-server)',
    vkSettingsWebPlaceholder: 'e.g. http://127.0.0.1:8080…',
    vkSettingsWebHint: 'Adds a one-click Web IDE button when configured.',
    vkSettingsCustomLabel: 'Custom URI Template',
    vkSettingsCustomHint: 'Placeholders: {host}, {path}, {rawPath}, {dir}, {line}',
    vkCancel: 'Cancel',
    vkSave: 'Save',
    toggleSidebar: '◧ Hide Sidebar',
    expandSidebar: '◧ Show Sidebar',
    toggleSidebarTitle: 'Collapse main sidebar (Shortcut [ or ])',
    expandSidebarTitle: 'Expand main sidebar (Shortcut [ or ])',
    themeToDark: 'Switch to dark theme',
    themeToLight: 'Switch to light theme',
    widthNarrowTitle: 'Current: Centered reading width (960px)',
    widthFullTitle: 'Current: Full width',
    editorCfgTitle: 'External editor settings',
    editorSaved: 'External editor preferences saved',
  };

  function vt(key, vars = {}) {
    if (global.AppI18n && typeof global.AppI18n.t === 'function') {
      return global.AppI18n.t(key, vars);
    }
    let str = FALLBACK_I18N[key] || key;
    for (const [k, v] of Object.entries(vars)) {
      str = str.replaceAll(`{${k}}`, String(v));
    }
    return str;
  }

  let vkFetch = (url, opts) => global.fetch(url, opts);

  function configure(opts = {}) {
    if (typeof opts.fetchFn === 'function') {
      vkFetch = opts.fetchFn;
    }
  }

  /**
   * Single-quotes a string safely for POSIX shells (`'foo'\''bar'`).
   */
  function shellQuote(val) {
    return `'${String(val ?? '').replace(/'/g, "'\\''")}'`;
  }

  function safeHostArg(host) {
    const clean = String(host || 'localhost').trim();
    return /^[A-Za-z0-9_.-]+$/.test(clean) ? clean : shellQuote(clean);
  }

  const SAFE_EDITOR_URI_RE = /^(?:https?|vscode|vscode-insiders|cursor|antigravity|windsurf|vscodium|jetbrains-gateway|zed|subl|idea):/i;

  function sanitizeEditorUri(uri) {
    const s = String(uri || '').trim();
    if (!s) return '';
    return SAFE_EDITOR_URI_RE.test(s) ? s : '';
  }

  const EDITOR_PRESETS = {
    vscode: {
      label: () => 'VS Code',
      uri: (host, fp, line) => `vscode://vscode-remote/ssh-remote+${encodeURIComponent(host)}${encodePath(fp)}:${line || 1}:1`,
      cli: (host, fp, line) => `code --remote ssh-remote+${safeHostArg(host)} --goto ${shellQuote(`${fp}:${line || 1}`)}`,
    },
    cursor: {
      label: () => 'Cursor',
      uri: (host, fp, line) => `cursor://vscode-remote/ssh-remote+${encodeURIComponent(host)}${encodePath(fp)}:${line || 1}:1`,
      cli: (host, fp, line) => `cursor --remote ssh-remote+${safeHostArg(host)} --goto ${shellQuote(`${fp}:${line || 1}`)}`,
    },
    antigravity: {
      label: () => 'Antigravity',
      uri: (host, fp, line) => `antigravity://vscode-remote/ssh-remote+${encodeURIComponent(host)}${encodePath(fp)}:${line || 1}:1`,
      cli: (host, fp, line) => `antigravity --remote ssh-remote+${safeHostArg(host)} --goto ${shellQuote(`${fp}:${line || 1}`)}`,
    },
    windsurf: {
      label: () => 'Windsurf',
      uri: (host, fp, line) => `windsurf://vscode-remote/ssh-remote+${encodeURIComponent(host)}${encodePath(fp)}:${line || 1}:1`,
      cli: (host, fp, line) => `windsurf --remote ssh-remote+${safeHostArg(host)} --goto ${shellQuote(`${fp}:${line || 1}`)}`,
    },
    vscodium: {
      label: () => 'VSCodium',
      uri: (host, fp, line) => `vscodium://vscode-remote/ssh-remote+${encodeURIComponent(host)}${encodePath(fp)}:${line || 1}:1`,
      cli: (host, fp, line) => `codium --remote ssh-remote+${safeHostArg(host)} --goto ${shellQuote(`${fp}:${line || 1}`)}`,
    },
    jetbrains: {
      label: () => 'JetBrains Gateway',
      uri: (host, fp) => `jetbrains-gateway://connect#type=ssh&host=${encodeURIComponent(host)}&projectPath=${encodeURIComponent(dirname(fp))}`,
      cli: (host, fp) => `ssh ${safeHostArg(host)} ${shellQuote(`ls -la -- ${shellQuote(fp)}`)}`,
    },
    web: {
      label: () => 'Web IDE (code-server)',
      uri: (_host, fp, line, prefs) => buildWebIdeUrl(prefs.webBaseUrl, fp, line),
      cli: (host, fp, line) => `ssh -t ${safeHostArg(host)} ${shellQuote(`\${EDITOR:-vim} +${Number(line) || 1} -- ${shellQuote(fp)}`)}`,
    },
    custom: {
      label: () => vt('vkCustomPreset'),
      uri: (host, fp, line, prefs) => applyTemplate(prefs.customTemplate || '', host, fp, line),
      cli: (host, fp, line) => `ssh -t ${safeHostArg(host)} ${shellQuote(`\${EDITOR:-vim} +${Number(line) || 1} -- ${shellQuote(fp)}`)}`,
    },
  };

  // Must stay strictly synchronized with `isSensitivePath` in `lib/core/fs-browser.mjs` (enforced by static invariant gate)
  const SAFE_TEMPLATE_SUFFIX_RE = /\.(?:example|sample|template|tpl|dist|schema\.json)$/i;
  const SENSITIVE_EXT_RE = /\.(?:key|pem|p12|pfx|jks|kdbx|ppk|ovpn|token|secret|credentials|tfvars|tfstate|admin-token|sync-token)$|\.tfstate\.backup$/i;
  const SENSITIVE_KEY_NAME_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub|\.[A-Za-z0-9_.-]+)?$|^(?:[A-Za-z0-9_.-]*[._-])?(?:vault|admin|sync|auth)[_-]token$|^\.(?:bash|zsh|sh|ash|fish|psql|mysql|sqlite|node_repl|python)_history$/i;
  const SENSITIVE_REL_PATH_RE = /(?:^|\/)(?:\.kube\/config|\.aws\/(?:credentials|config)|\.docker\/config\.json|\.ssh\/[^/]+)$/i;
  const SENSITIVE_NAME_RE = /(^\.env(?:\.[\s\S]+|rc)?$|\.(?:key|pem|p12|pfx|jks|kdbx|ppk|ovpn|token|secret|credentials|tfvars|tfstate|admin-token|sync-token)$|\.tfstate\.backup$|^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub|\.[A-Za-z0-9_.-]+)?$|^(?:[A-Za-z0-9_.-]*[._-])?(?:vault|admin|sync|auth)[_-]token$|^\.(?:bash|zsh|sh|ash|fish|psql|mysql|sqlite|node_repl|python)_history$|\.local\.json$|^(?:archive-viewer\.sim\.json|\.mcp\.json|mcp\.json|mcp_config\.json|claude_desktop_config\.json|\.claude\.json)$|^service[-_]?account[\s\S]*\.json$|^(?:infisical\.(?:json|token)|admin-credentials\.txt|auth\.json|credentials\.json|settings\.json|statev2\.sqlite(?:-wal|-shm)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|\.htpasswd|\.dockercfg|kubeconfig|shadow)$)/i;
  const SERVICE_PATH_RE = /(\.(service|timer|socket|mount|target|path|slice|scope)$|^\/etc\/systemd\/|^\/var\/log\/|^\/proc\/|^\/sys\/)/i;

  function normalizeWinBasename(base) {
    const noAds = base.includes(':') ? base.split(':')[0] : base;
    return noAds.replace(/[. ]+$/g, '') || base;
  }

  function isSensitiveNormalizedView(view) {
    const clean = view.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) return false;
    const slashIdx = clean.lastIndexOf('/');
    const rawBase = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
    if (!rawBase) return false;
    const base = normalizeWinBasename(rawBase);
    if (SENSITIVE_EXT_RE.test(base) || SENSITIVE_KEY_NAME_RE.test(base)) return true;
    if (SENSITIVE_REL_PATH_RE.test(clean)) return true;
    if (SAFE_TEMPLATE_SUFFIX_RE.test(base)) return false;
    return SENSITIVE_NAME_RE.test(base);
  }

  function isSensitivePath(filePath) {
    if (!filePath || typeof filePath !== 'string') return false;
    const trimmedCtrl = filePath.replace(/[\r\n\0]+$/g, '');
    if (!trimmedCtrl) return false;
    const candidates = [trimmedCtrl];
    if (/[\r\n\0]/.test(trimmedCtrl)) {
      candidates.push(trimmedCtrl.replace(/[\r\n\0]+/g, '-'));
      for (const part of trimmedCtrl.split(/[\r\n\0]+/)) {
        if (part) candidates.push(part);
      }
    }
    for (const cand of candidates) {
      const slashNorm = cand.replace(/\\/g, '/');
      if (isSensitiveNormalizedView(slashNorm)) return true;
      if (cand.includes('\\')) {
        if (isSensitiveNormalizedView(cand)) return true;
        const trimmedBackslash = cand.replace(/\\+$/, '');
        if (trimmedBackslash && isSensitiveNormalizedView(trimmedBackslash)) return true;
      }
    }
    return false;
  }

  const CODE_EXTS = new Set([
    '.py', '.pyi', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
    '.vue', '.svelte', '.astro', '.go', '.rs', '.sh', '.bash', '.zsh', '.fish',
    '.ps1', '.bat', '.cmd', '.awk', '.sed', '.c', '.h', '.cpp', '.cc', '.hpp',
    '.java', '.kt', '.kts', '.scala', '.swift', '.dart', '.cs', '.rb', '.php',
    '.lua', '.pl', '.r', '.jl', '.zig', '.nim', '.ex', '.exs', '.erl', '.clj',
    '.hs', '.sol', '.sql', '.graphql', '.gql', '.proto', '.prisma',
  ]);
  const CONFIG_EXTS = new Set([
    '.json', '.jsonc', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg',
    '.properties', '.service', '.timer', '.socket', '.mount', '.tf', '.hcl', '.nix',
    '.nginx', '.nft', '.rules', '.cmake', '.gradle', '.groovy', '.mk', '.diff', '.patch',
    '.html', '.htm', '.xml', '.svg', '.css', '.scss', '.sass', '.less',
  ]);

  let defaultHostCache = 'localhost';
  let allowedRootsCache = [];
  let rootsLoaded = false;
  let mermaidPromise = null;
  let mermaidIdSeq = 0;

  function esc(s) {
    return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function basename(p) {
    const s = String(p || '').replace(/[\\/]+$/, '');
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function dirname(p) {
    const s = String(p || '');
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return idx > 0 ? s.slice(0, idx) : '/';
  }

  function encodePath(p) {
    return String(p || '').replace(/\\/g, '/').split('/').map(seg => encodeURIComponent(seg)).join('/');
  }

  function buildWebIdeUrl(baseUrl, fp, line) {
    const base = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) return '';
    return `${base}/?folder=${encodeURIComponent(dirname(fp))}&file=${encodeURIComponent(fp)}${line ? `&line=${line}` : ''}`;
  }

  function applyTemplate(tpl, host, fp, line) {
    const built = String(tpl || '')
      .replace(/\{host\}/g, encodeURIComponent(host || ''))
      .replace(/\{path\}/g, encodePath(fp || ''))
      .replace(/\{rawPath\}/g, fp || '')
      .replace(/\{dir\}/g, encodePath(dirname(fp || '')))
      .replace(/\{line\}/g, String(line || 1));
    return sanitizeEditorUri(built);
  }

  function bindActivateKey(el, fn) {
    el.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        fn(ev);
      }
    });
  }

  /* ---------------- URL Deep Link Helpers ---------------- */

  function getUrlParams() {
    return new URLSearchParams(global.location.search);
  }

  function syncUrlParams(patch) {
    try {
      const qs = new URLSearchParams(global.location.search);
      for (const [k, v] of Object.entries(patch || {})) {
        if (v === null || v === undefined || v === '') qs.delete(k);
        else qs.set(k, String(v));
      }
      const next = qs.toString();
      const target = global.location.pathname + (next ? '?' + next : '');
      global.history.replaceState(null, '', target);
    } catch {}
  }

  /* ---------------- Theme, Sidebar, Font Size, Reading Width ---------------- */

  function getTheme() {
    try {
      const t = localStorage.getItem(THEME_KEY);
      if (t === 'light' || t === 'dark') return t;
    } catch {}
    return 'dark';
  }

  function applyTheme(theme, toggleBtn) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    const hlLink = document.getElementById('hljsTheme');
    if (hlLink) {
      hlLink.setAttribute('href', next === 'light' ? '/assets/vendor/github.min.css' : '/assets/vendor/github-dark.min.css');
    }
    if (toggleBtn) {
      toggleBtn.textContent = next === 'light' ? '🌙' : '☀️';
      const tip = next === 'light' ? vt('themeToDark') : vt('themeToLight');
      toggleBtn.title = tip;
      toggleBtn.setAttribute('aria-label', tip);
    }
    try { localStorage.setItem(THEME_KEY, next); } catch {}
    if (document.body) renderMermaidIn(document.body);
    return next;
  }

  function initThemeToggle(toggleBtn) {
    applyTheme(getTheme(), toggleBtn);
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        applyTheme(getTheme() === 'light' ? 'dark' : 'light', toggleBtn);
      });
    }
    return {
      refreshLabels: () => applyTheme(getTheme(), toggleBtn),
    };
  }

  /**
   * Initializes sidebar collapse toggle.
   * NOTE: Does NOT attach a competing `document` `[` keydown listener when `bindShortcut` is false
   * (default false when `app.js` owns global keyboard shortcuts), preventing double-toggle cancellation.
   */
  function initSidebarToggle({ button, layoutEl, collapsedClass = 'sidebar-collapsed', bindShortcut = false }) {
    let collapsed = false;
    try { collapsed = localStorage.getItem(SIDEBAR_KEY) === '1'; } catch {}

    function sync() {
      if (layoutEl) layoutEl.classList.toggle(collapsedClass, collapsed);
      if (button) {
        const label = collapsed ? vt('expandSidebar') : vt('toggleSidebar');
        const tip = collapsed ? vt('expandSidebarTitle') : vt('toggleSidebarTitle');
        button.textContent = label;
        button.title = tip;
        button.setAttribute('aria-label', tip);
        button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      }
      try { localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0'); } catch {}
    }

    sync();
    if (button) {
      button.addEventListener('click', () => { collapsed = !collapsed; sync(); });
    }
    if (bindShortcut) {
      document.addEventListener('keydown', ev => {
        const tag = (ev.target && ev.target.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
        if (ev.key === '[' || ev.key === ']') {
          ev.preventDefault();
          collapsed = !collapsed;
          sync();
        }
      });
    }
    return {
      isCollapsed: () => collapsed,
      toggle: () => { collapsed = !collapsed; sync(); },
      refreshLabels: sync,
    };
  }

  function initReaderControls({ fontDownBtn, fontUpBtn, widthBtn }) {
    let fontSize = 14;
    let widthMode = 'full';
    try {
      const fs = Number(localStorage.getItem(FONT_KEY));
      if (fs >= 12 && fs <= 18) fontSize = fs;
      const wm = localStorage.getItem(WIDTH_KEY);
      if (wm === 'narrow' || wm === 'full') widthMode = wm;
    } catch {}

    function applyFont() {
      document.documentElement.style.setProperty('--vk-font-size', fontSize + 'px');
      try { localStorage.setItem(FONT_KEY, String(fontSize)); } catch {}
    }
    function applyWidth() {
      document.documentElement.setAttribute('data-reading-width', widthMode);
      if (widthBtn) {
        widthBtn.textContent = '↔';
        widthBtn.classList.toggle('active', widthMode === 'narrow');
        const tip = widthMode === 'narrow' ? vt('widthNarrowTitle') : vt('widthFullTitle');
        widthBtn.title = tip;
        widthBtn.setAttribute('aria-label', tip);
      }
      try { localStorage.setItem(WIDTH_KEY, widthMode); } catch {}
    }

    applyFont();
    applyWidth();
    fontDownBtn?.addEventListener('click', () => { fontSize = Math.max(12, fontSize - 1); applyFont(); });
    fontUpBtn?.addEventListener('click', () => { fontSize = Math.min(18, fontSize + 1); applyFont(); });
    widthBtn?.addEventListener('click', () => { widthMode = widthMode === 'narrow' ? 'full' : 'narrow'; applyWidth(); });
    return { refreshLabels: applyWidth };
  }

  /* ---------------- Lazy Mermaid Loader & Renderer ---------------- */

  function ensureMermaidLoaded() {
    if (global.mermaid) return Promise.resolve(global.mermaid);
    if (mermaidPromise) return mermaidPromise;
    mermaidPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/assets/vendor/mermaid.min.js';
      s.onload = () => resolve(global.mermaid);
      s.onerror = () => {
        mermaidPromise = null;
        reject(new Error('Failed to load mermaid.min.js'));
      };
      document.head.appendChild(s);
    });
    return mermaidPromise;
  }

  function renderMermaidFallback(el, src, err) {
    const msg = vt('vkMermaidFallback', { err: err?.message || 'syntax error' });
    el.innerHTML = `<pre style="text-align:left;margin:0"><code>${esc(src)}</code></pre><div style="font-size:11px;color:var(--muted);margin-top:6px">${esc(msg)}</div>`;
  }

  async function renderMermaidIn(rootEl) {
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return;
    const nodes = rootEl.querySelectorAll('.vk-mermaid-wrap[data-mermaid-src]');
    if (!nodes.length) return;
    let m;
    try {
      m = await ensureMermaidLoaded();
    } catch (err) {
      for (const el of nodes) {
        const src = el.getAttribute('data-mermaid-src') || '';
        if (src.trim()) renderMermaidFallback(el, src, err);
      }
      return;
    }
    if (!m) return;
    const isDark = getTheme() !== 'light';
    try {
      m.initialize({
        startOnLoad: false,
        theme: isDark ? 'dark' : 'default',
        securityLevel: 'strict',
        flowchart: {
          useMaxWidth: true,
          diagramPadding: 16,
        },
      });
    } catch {}
    for (const el of nodes) {
      const src = el.getAttribute('data-mermaid-src') || '';
      if (!src.trim()) continue;
      const id = 'vk-mmd-' + (++mermaidIdSeq);
      try {
        const res = await m.render(id, src);
        el.innerHTML = res.svg || '';
      } catch (err) {
        document.getElementById('d' + id)?.remove();
        renderMermaidFallback(el, src, err);
      }
    }
  }

  /* ---------------- Roots Preload & Cross-Platform Path Classification ---------------- */

  async function preloadRoots() {
    try {
      const r = await vkFetch('/api/fs/roots');
      const j = await r.json();
      if (j && j.ok) {
        if (j.defaultHost) defaultHostCache = j.defaultHost;
        allowedRootsCache = (j.roots || []).map(rt => rt.path);
        rootsLoaded = true;
      }
    } catch {}
    return allowedRootsCache;
  }

  function normDriveCase(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^([a-z]):\//, (_m, d) => `${d.toUpperCase()}:/`);
  }

  function isWithinRootPrefix(absPath, rootPath) {
    const normTarget = normDriveCase(absPath);
    const normRoot = normDriveCase(rootPath).replace(/\/+$/, '');
    if (!normRoot) return false;
    return normTarget === normRoot || normTarget.startsWith(normRoot + '/');
  }

  function isPathBrowsable(absPath) {
    if (!absPath || !isAbsoluteFsPath(absPath)) return false;
    if (isSensitivePath(absPath)) return false;
    if (SERVICE_PATH_RE.test(absPath)) return false;
    if (!rootsLoaded) return true;
    return allowedRootsCache.some(r => isWithinRootPrefix(absPath, r));
  }

  function getPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          editor: parsed.editor || 'vscode',
          sshHost: parsed.sshHost || defaultHostCache,
          webBaseUrl: parsed.webBaseUrl || '',
          customTemplate: parsed.customTemplate || 'vscode://vscode-remote/ssh-remote+{host}{path}:{line}:1',
        };
      }
    } catch {}
    return {
      editor: 'vscode',
      sshHost: defaultHostCache,
      webBaseUrl: '',
      customTemplate: 'vscode://vscode-remote/ssh-remote+{host}{path}:{line}:1',
    };
  }

  function savePrefs(prefs) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs)); } catch {}
  }

  function getEditorAction(fp, line) {
    const prefs = getPrefs();
    const preset = EDITOR_PRESETS[prefs.editor] || EDITOR_PRESETS.vscode;
    const rawUrl = preset.uri(prefs.sshHost || defaultHostCache, fp, line || 1, prefs);
    const url = sanitizeEditorUri(rawUrl);
    const cli = preset.cli(prefs.sshHost || defaultHostCache, fp, line || 1, prefs);
    const webUrl = prefs.webBaseUrl ? sanitizeEditorUri(buildWebIdeUrl(prefs.webBaseUrl, fp, line || 1)) : '';
    const label = typeof preset.label === 'function' ? preset.label() : preset.label;
    return { label, url, cli, webUrl, prefs };
  }

  function openSettingsModal(onSave) {
    const existing = document.getElementById('vkSettingsModal');
    if (existing) existing.remove();
    const prevFocus = document.activeElement;
    const prefs = getPrefs();
    const wrap = document.createElement('div');
    wrap.id = 'vkSettingsModal';
    wrap.className = 'vk-modal-backdrop';
    wrap.innerHTML = `
      <div class="vk-modal" role="dialog" aria-modal="true" aria-label="${esc(vt('vkSettingsTitle'))}">
        <h3>${esc(vt('vkSettingsTitle'))}</h3>
        <div class="vk-field">
          <label for="vkEditorSel">${esc(vt('vkSettingsDefaultLabel'))}</label>
          <select id="vkEditorSel">
            ${Object.entries(EDITOR_PRESETS).map(([k, v]) => {
              const lbl = typeof v.label === 'function' ? v.label() : v.label;
              return `<option value="${k}" ${prefs.editor === k ? 'selected' : ''}>${esc(lbl)}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="vk-field">
          <label for="vkHostInp">${esc(vt('vkSettingsSshLabel'))}</label>
          <input id="vkHostInp" type="text" autocomplete="off" spellcheck="false" value="${esc(prefs.sshHost)}" placeholder="e.g. my-dev-host…" />
          <div class="vk-hint">${esc(vt('vkSettingsSshHint'))}</div>
        </div>
        <div class="vk-field">
          <label for="vkWebInp">${esc(vt('vkSettingsWebLabel'))}</label>
          <input id="vkWebInp" type="url" autocomplete="off" spellcheck="false" value="${esc(prefs.webBaseUrl)}" placeholder="${esc(vt('vkSettingsWebPlaceholder'))}" />
          <div class="vk-hint">${esc(vt('vkSettingsWebHint'))}</div>
        </div>
        <div class="vk-field" id="vkCustomWrap" style="display:${prefs.editor === 'custom' ? 'block' : 'none'}">
          <label for="vkTplInp">${esc(vt('vkSettingsCustomLabel'))}</label>
          <input id="vkTplInp" type="text" autocomplete="off" spellcheck="false" value="${esc(prefs.customTemplate)}" />
          <div class="vk-hint">${esc(vt('vkSettingsCustomHint'))}</div>
        </div>
        <div class="vk-modal-foot">
          <button class="vk-btn" id="vkCancelBtn" type="button">${esc(vt('vkCancel'))}</button>
          <button class="vk-btn primary" id="vkSaveBtn" type="button">${esc(vt('vkSave'))}</button>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);
    const close = () => {
      wrap.remove();
      prevFocus?.focus?.();
    };
    const sel = wrap.querySelector('#vkEditorSel');
    const customWrap = wrap.querySelector('#vkCustomWrap');
    sel.onchange = () => { customWrap.style.display = sel.value === 'custom' ? 'block' : 'none'; };
    wrap.onclick = ev => { if (ev.target === wrap) close(); };
    wrap.addEventListener('keydown', ev => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } });
    wrap.querySelector('#vkCancelBtn').onclick = close;
    wrap.querySelector('#vkSaveBtn').onclick = () => {
      const next = {
        editor: sel.value,
        sshHost: wrap.querySelector('#vkHostInp').value.trim() || defaultHostCache,
        webBaseUrl: wrap.querySelector('#vkWebInp').value.trim(),
        customTemplate: wrap.querySelector('#vkTplInp').value.trim(),
      };
      savePrefs(next);
      close();
      if (typeof onSave === 'function') onSave(next);
    };
    sel?.focus?.();
  }

  /* ---------------- Markdown & Code Rendering ---------------- */

  function slugifyHeading(text, used) {
    let base = String(text || '').toLowerCase().trim()
      .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'section';
    let slug = base;
    let n = 2;
    while (used.has(slug)) { slug = `${base}-${n++}`; }
    used.add(slug);
    return slug;
  }

  function isAbsoluteFsPath(p) {
    const s = String(p || '');
    return s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s);
  }

  function normalizeFsPath(p) {
    const unified = String(p || '').replace(/\\/g, '/');
    const winDrive = unified.match(/^([A-Za-z]:)(\/.*)?$/);
    const prefix = winDrive ? winDrive[1] : '';
    const rest = winDrive ? (winDrive[2] || '/') : unified;
    const parts = rest.split('/');
    const stack = [];
    for (const seg of parts) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (stack.length) stack.pop();
      } else {
        stack.push(seg);
      }
    }
    return `${prefix}/${stack.join('/')}`;
  }

  const RECOGNIZED_ABS_FS_RE = /^(?:\/(?:root|opt|data|etc|srv|home|Users|Volumes|private|Library|var|usr|tmp|mnt|media|nix|app|workspace|workspaces)\/|[A-Za-z]:\/)/;

  /**
   * Parses `file://`, absolute POSIX/macOS/Windows paths, and relative workspace links into `{ path, line }`.
   */
  function parseFileHref(href, baseDir) {
    if (!href) return null;
    let raw = String(href).trim();
    if (!raw || raw.startsWith('#')) return null;

    let isAbsolute = false;
    let fromFileScheme = false;
    if (/^file:\/\//i.test(raw)) {
      fromFileScheme = true;
      raw = raw.slice(7);
      if (/^localhost\//i.test(raw)) raw = raw.slice(9);
      try { raw = decodeURIComponent(raw); } catch {}
      if (/^\/[A-Za-z]:[\\/]/.test(raw)) raw = raw.slice(1);
      isAbsolute = isAbsoluteFsPath(raw);
    } else if (raw.startsWith('/')) {
      if (raw.startsWith('//')) return null;
      try { raw = decodeURIComponent(raw); } catch {}
      isAbsolute = true;
    } else if (/^[A-Za-z]:[\\/]/.test(raw)) {
      try { raw = decodeURIComponent(raw); } catch {}
      isAbsolute = true;
    } else if (baseDir && isAbsoluteFsPath(baseDir) && /^[^/:\\]+\.[A-Za-z0-9]{1,10}:\d+(?::\d+)?$/.test(raw)) {
      try { raw = decodeURIComponent(raw); } catch {}
      isAbsolute = false;
    } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      return null;
    } else if (baseDir && isAbsoluteFsPath(baseDir)) {
      try { raw = decodeURIComponent(raw); } catch {}
      isAbsolute = false;
    } else {
      return null;
    }

    let line = 1;
    let pathPart = raw;
    const qIdx = pathPart.indexOf('?');
    if (qIdx >= 0) pathPart = pathPart.slice(0, qIdx);

    const hashMatch = pathPart.match(/#L(\d+)(?:-L?\d+)?$/i);
    if (hashMatch) {
      line = Number(hashMatch[1]) || 1;
      pathPart = pathPart.slice(0, hashMatch.index);
    } else {
      const anyHash = pathPart.indexOf('#');
      if (anyHash >= 0) pathPart = pathPart.slice(0, anyHash);
      // Capture trailing `:42` or `:42:5` in linear time while preserving Windows drive prefix (`C:/...`)
      const colonMatch = pathPart.match(/^([A-Za-z]:[^:]+|[^:]+):(\d+)(?::\d+)?$/);
      if (colonMatch) {
        pathPart = colonMatch[1];
        line = Number(colonMatch[2]) || 1;
      }
    }

    if (!pathPart) return null;
    if (!isAbsolute) {
      pathPart = normalizeFsPath(String(baseDir).replace(/[\\/]+$/, '') + '/' + pathPart);
    } else {
      pathPart = normalizeFsPath(pathPart);
    }

    // Relative links resolved against a known workspace `baseDir` and explicit `file://` URLs are always valid file refs;
    // bare absolute links must match standard Linux/macOS/Windows roots or an active workspace root.
    const matchesAllowedRoot = rootsLoaded && allowedRootsCache.some(r => isWithinRootPrefix(pathPart, r));
    if (isAbsolute && !fromFileScheme && !matchesAllowedRoot && !RECOGNIZED_ABS_FS_RE.test(pathPart)) {
      return null;
    }
    return { path: pathPart, line };
  }

  const DSH_SESSION_ID_RE = /^(session-)?[0-9a-fA-F-]{8,64}$/;
  const T3_SESSION_ID_RE = /^[A-Za-z0-9._:-]+$/;
  const T3_MAX_ID_LEN = 256;

  function safeDecodeSessionId(raw) {
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }

  function isValidT3SessionId(id) {
    if (!id || id.length > T3_MAX_ID_LEN) return false;
    if (/[\x00-\x1f\x7f\s/\\]/.test(id)) return false;
    if (id === '.' || id.includes('..')) return false;
    return T3_SESSION_ID_RE.test(id);
  }

  function parseSessionLink(href) {
    if (!href || typeof href !== 'string') return null;
    const raw = href.trim();
    if (!raw) return null;

    const t3Match = raw.match(/^t3-thread:\/\/v\d+\/[^/]+\/([^/?#]+)(?:[?#].*)?$/i);
    if (t3Match) {
      const id = safeDecodeSessionId(t3Match[1]);
      return isValidT3SessionId(id) ? { source: 't3', id } : null;
    }

    const dshMatch = raw.match(/^(?:dsh-session:\/\/|dsh:\/\/session\/)([^/?#]+)(?:[?#].*)?$/i);
    if (dshMatch) {
      const id = safeDecodeSessionId(dshMatch[1]);
      return id && DSH_SESSION_ID_RE.test(id) ? { source: 'dsh', id } : null;
    }

    if (raw.startsWith('/?') || raw.startsWith('./?')) {
      const qStart = raw.indexOf('?') + 1;
      const hashIdx = raw.indexOf('#', qStart);
      const query = hashIdx >= 0 ? raw.slice(qStart, hashIdx) : raw.slice(qStart);
      const qs = new URLSearchParams(query);
      const src = (qs.get('src') || '').trim().toLowerCase();
      const sid = (qs.get('sid') || '').trim();
      if (src === 't3' && isValidT3SessionId(sid)) return { source: 't3', id: sid };
      if (src === 'dsh' && DSH_SESSION_ID_RE.test(sid)) return { source: 'dsh', id: sid };
      return null;
    }

    return null;
  }

  function parseThreadHref(href) {
    const parsed = parseSessionLink(href);
    return parsed && parsed.source === 't3' ? parsed.id : null;
  }

  function isValidSessionTarget(source, id) {
    if (source === 't3') return isValidT3SessionId(id);
    if (source === 'dsh') return Boolean(id && DSH_SESSION_ID_RE.test(id));
    return false;
  }

  function safeCopyText(text) {
    const val = String(text ?? '');
    if (!val || !navigator?.clipboard?.writeText) return Promise.resolve(false);
    try {
      return Promise.resolve(navigator.clipboard.writeText(val)).then(() => true, () => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  function decorateSessionAnchor(a, parsed) {
    a.classList.add('vk-thread-link');
    a.setAttribute('data-vk-thread-id', parsed.id);
    a.setAttribute('data-vk-session-source', parsed.source);
    a.setAttribute('href', '#');
    a.setAttribute('title', vt('vkOpenThreadTitle', { id: parsed.id }));
  }

  function decoratePathAnchor(a, parsed) {
    const browsable = isPathBrowsable(parsed.path);
    a.setAttribute('data-vk-path', parsed.path);
    a.setAttribute('data-vk-line', String(parsed.line));
    a.setAttribute('href', '#');
    if (browsable) {
      a.classList.add('vk-file-link');
      a.setAttribute('data-vk-kind', 'code');
      a.setAttribute('title', vt('vkOpenInViewerTitle', { path: parsed.path, line: parsed.line }));
    } else {
      a.classList.add('vk-service-link');
      a.setAttribute('data-vk-kind', 'service');
      a.setAttribute('title', vt('vkServicePathTitle', { path: parsed.path }));
    }
  }

  const SAFE_URI_REGEXP = /^(?:(?:(?:f|ht)tps?|file|t3-thread|t3-context|dsh-session|dsh|mailto|tel|callto|sms|cid|xmpp):|[A-Za-z]:[\\/]|[^/:\\]+\.[A-Za-z0-9]{1,10}:\d+|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

  function isSafeClientRegex(pattern) {
    const s = String(pattern || '');
    if (s.length > 256) return false;
    const noEsc = s.replace(/\\\\/g, 'xx');
    if (/\\[1-9]\s*(?:[+*?]|\{\d+,?\d*\})/.test(noEsc)) return false;
    if (/\([^()]*[+*?|][^()]*\)\s*(?:[+*]|\{\d*,?\d*\})/.test(noEsc.replace(/\\[\s\S]/g, 'x'))) return false;
    return true;
  }

  function renderMarkdownHtml(md, opts = {}) {
    const raw = String(md || '');
    const baseDir = opts.baseDir || '';
    let htmlStr = '';
    if (global.marked && typeof global.marked.parse === 'function') {
      htmlStr = global.marked.parse(raw, { gfm: true, breaks: Boolean(opts.breaks) });
    } else {
      htmlStr = '<pre>' + esc(raw) + '</pre>';
    }
    if (global.DOMPurify && typeof global.DOMPurify.sanitize === 'function') {
      htmlStr = global.DOMPurify.sanitize(htmlStr, {
        ALLOWED_URI_REGEXP: SAFE_URI_REGEXP,
        ADD_ATTR: ['target', 'data-vk-path', 'data-vk-line', 'data-vk-kind', 'data-vk-thread-id', 'data-vk-session-source', 'data-mermaid-src'],
      });
    }
    const tmp = document.createElement('div');
    tmp.innerHTML = htmlStr;

    // 1. Convert ```mermaid fenced blocks to lazy Mermaid containers, highlight other code blocks
    tmp.querySelectorAll('pre > code').forEach(codeEl => {
      const pre = codeEl.parentElement;
      if (codeEl.classList.contains('language-mermaid')) {
        const src = codeEl.textContent || '';
        const box = document.createElement('div');
        box.className = 'vk-mermaid-wrap';
        box.setAttribute('data-mermaid-src', src);
        box.textContent = vt('vkMermaidLoading');
        pre?.replaceWith(box);
        return;
      }
      if (global.hljs && (codeEl.textContent || '').length <= MAX_HLJS_EXPLICIT_CHARS) {
        try { global.hljs.highlightElement(codeEl); } catch {}
      }
      if (pre && !pre.querySelector('.vk-code-copy')) {
        const btn = document.createElement('button');
        btn.className = 'vk-code-copy';
        btn.type = 'button';
        btn.textContent = vt('vkCopyCode');
        btn.setAttribute('data-vk-copy', '1');
        pre.appendChild(btn);
      }
    });

    // 2. Build TOC & assign heading IDs
    const headings = [];
    const usedIds = new Set();
    tmp.querySelectorAll('h1, h2, h3').forEach(h => {
      const level = Number(h.tagName.slice(1));
      const text = h.textContent.trim();
      const id = slugifyHeading(text, usedIds);
      h.id = id;
      headings.push({ level, text, id });
    });

    // 3. Strip untrusted session routing attrs & classify links
    tmp.querySelectorAll('[data-vk-thread-id], [data-vk-session-source]').forEach(el => {
      el.removeAttribute('data-vk-thread-id');
      el.removeAttribute('data-vk-session-source');
    });
    tmp.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href') || '';
      const sessionLink = parseSessionLink(href);
      if (sessionLink) {
        decorateSessionAnchor(a, sessionLink);
        return;
      }
      if (/^(?:t3-thread|dsh-session|dsh):/i.test(href.trim())) {
        a.removeAttribute('href');
        return;
      }
      const parsed = parseFileHref(href, baseDir);
      if (parsed) {
        decoratePathAnchor(a, parsed);
      } else if (/^https?:\/\//i.test(href)) {
        a.classList.add('vk-web-link');
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    });

    // 4. Auto-linkify bare absolute paths (Linux + macOS + file://)
    linkifyTextNodes(tmp, opts.repositoryRefs);

    // 5. Optional search highlight
    if (opts.highlightQuery) {
      applySearchHighlight(tmp, opts.highlightQuery, Boolean(opts.isRegex));
    }

    return { html: tmp.innerHTML, headings };
  }

  const BARE_SESSION_HINT_RE = /(?:t3-thread:\/\/v\d+\/|session-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/i;
  const BARE_PATH_HINT_RE = /(?:file:\/\/|\/(?:root|opt|data|etc|srv|home|Users|Volumes|private|var\/www|usr\/local\/bin)\/)/;
  const BARE_PREFIX_SRC = /(?:^|[\s(`"'\[：:（(「『【、，。;])/.source;
  const BARE_T3_SRC = BARE_PREFIX_SRC + /([tT]3-[tT][hH][rR][eE][aA][dD]:\/\/[vV]\d+\/[^/\s<>)"'\]、，。；：]+\/[^\s<>)"'\]、，。；：]+)/.source;
  const BARE_DSH_SRC = BARE_PREFIX_SRC + /(session-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?=$|[\s)\]}"'.,;!?：:；、，。])/.source;
  const BARE_PATH_BODY_SRC = /((?:file:\/\/)?\/(?:root|opt|data|etc|srv|home|Users|Volumes|private|var\/www|usr\/local\/bin)\/[A-Za-z0-9._/@+-]+(?::\d+(?::\d+)?)?(?:#L\d+(?:-L?\d+)?)?)/.source;
  const BARE_PATH_RE = new RegExp(BARE_PREFIX_SRC + BARE_PATH_BODY_SRC, 'g');
  const BARE_REPO_REF_SRC = BARE_PREFIX_SRC + /([\w.-]+\/[\w.-]+:[\w.@+-]+(?:\/[\w.@+-]+)*)/.source;

  const LINKIFY_BASE_RE = new RegExp([BARE_T3_SRC, BARE_DSH_SRC, BARE_PATH_RE.source].join('|'), 'g');
  const LINKIFY_WITH_REPO_RE = new RegExp([BARE_T3_SRC, BARE_DSH_SRC, BARE_PATH_RE.source, BARE_REPO_REF_SRC].join('|'), 'g');

  function linkifyTextNodes(rootEl, repositoryRefs) {
    if (typeof document?.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return;
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) {
      const p = n.parentElement;
      if (!p || p.closest('a, pre, script, style, button, .vk-mermaid-wrap')) continue;
      const val = n.nodeValue;
      if (val && (BARE_SESSION_HINT_RE.test(val) || BARE_PATH_HINT_RE.test(val) || (repositoryRefs && val.includes(':')))) {
        nodes.push(n);
      }
    }
    for (const node of nodes) {
      const text = node.nodeValue;
      const pattern = repositoryRefs ? LINKIFY_WITH_REPO_RE : LINKIFY_BASE_RE;
      let lastIdx = 0;
      const frag = document.createDocumentFragment();
      let changed = false;
      for (const m of text.matchAll(pattern)) {
        const full = m[0];
        const bareT3 = m[1];
        const bareDsh = m[2];
        const barePath = m[3];
        const repoRef = m[4];
        const token = bareT3 || bareDsh || barePath || repoRef;
        if (!token) continue;
        const prefixLen = full.length - token.length;
        const start = m.index + prefixLen;
        const cleaned = token.replace(/[.,;!?)]+$/, '');
        let sessionLink = null;
        let parsed = null;
        if (bareT3) {
          sessionLink = parseSessionLink(cleaned);
          if (!sessionLink) continue;
        } else if (bareDsh) {
          sessionLink = { source: 'dsh', id: cleaned };
        } else if (!repoRef) {
          parsed = parseFileHref(cleaned);
          if (!parsed) continue;
        }
        changed = true;
        if (start > lastIdx) frag.appendChild(document.createTextNode(text.slice(lastIdx, start)));
        const a = document.createElement('a');
        if (sessionLink) {
          decorateSessionAnchor(a, sessionLink);
        } else if (repoRef) {
          a.href = '#';
          a.classList.add('vk-file-link');
          a.dataset.vkRef = cleaned;
        } else {
          decoratePathAnchor(a, parsed);
        }
        a.textContent = cleaned;
        frag.appendChild(a);
        lastIdx = start + cleaned.length;
      }
      if (changed) {
        if (lastIdx < text.length) frag.appendChild(document.createTextNode(text.slice(lastIdx)));
        node.parentNode.replaceChild(frag, node);
      }
    }
  }

  function applySearchHighlight(rootEl, q, isRegex) {
    if (typeof document?.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return;
    let rx;
    try {
      if (isRegex && !isSafeClientRegex(q)) return;
      rx = isRegex
        ? new RegExp(q, 'gi')
        : new RegExp(q.trim().split(/\s+/).filter(Boolean).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
    } catch { return; }
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) {
      const p = n.parentElement;
      if (!p || p.closest('pre, script, style, button, mark, .vk-mermaid-wrap')) continue;
      if (n.nodeValue && rx.test(n.nodeValue)) nodes.push(n);
      rx.lastIndex = 0;
    }
    for (const node of nodes) {
      const text = node.nodeValue;
      rx.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = rx.exec(text))) {
        if (!m[0]) { rx.lastIndex++; continue; }
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mk = document.createElement('mark');
        mk.textContent = m[0];
        frag.appendChild(mk);
        last = m.index + m[0].length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
  }

  function renderCodeTableHtml(content, lang, highlightLine) {
    const rawContent = String(content || '');
    const srcLines = rawContent.split('\n');
    let highlighted = '';
    if (global.hljs) {
      try {
        if (lang && global.hljs.getLanguage(lang) && rawContent.length <= MAX_HLJS_EXPLICIT_CHARS) {
          highlighted = global.hljs.highlight(rawContent, { language: lang, ignoreIllegals: true }).value;
        } else if (!lang && rawContent.length <= MAX_HLJS_AUTO_CHARS) {
          highlighted = global.hljs.highlightAuto(rawContent).value;
        } else {
          highlighted = esc(rawContent);
        }
      } catch {
        highlighted = esc(rawContent);
      }
    } else {
      highlighted = esc(rawContent);
    }
    const rawLines = highlighted.split('\n');
    const openStack = [];
    const rows = rawLines.map((lineHtml, idx) => {
      const ln = idx + 1;
      const prefix = openStack.join('');
      const tagRe = /<\/?span(?:\s+[^>]*)?>/g;
      let m;
      while ((m = tagRe.exec(lineHtml))) {
        if (m[0].startsWith('</')) openStack.pop();
        else openStack.push(m[0]);
      }
      const suffix = '</span>'.repeat(openStack.length);
      const clsList = [];
      if (Number(highlightLine) === ln) clsList.push('vk-hl');
      if (lang === 'diff') {
        const rawLine = (srcLines[idx] || '').replace(/\r$/, '');
        if (/^(diff |index |---\s|\+\+\+\s)/.test(rawLine)) clsList.push('vk-diff-meta');
        else if (rawLine.startsWith('@@')) clsList.push('vk-diff-hunk');
        else if (rawLine.startsWith('+')) clsList.push('vk-diff-add');
        else if (rawLine.startsWith('-')) clsList.push('vk-diff-del');
      }
      const cls = clsList.length ? ` class="${clsList.join(' ')}"` : '';
      return `<tr id="vk-L${ln}" data-ln="${ln}"${cls}><td class="vk-code-ln" data-ln="${ln}">${ln}</td><td class="vk-code-src">${prefix}${lineHtml || ' '}${suffix}</td></tr>`;
    }).join('');
    return `<table class="vk-code-table"><tbody>${rows}</tbody></table>`;
  }

  function bindContainerInteractions(container, onOpenFile, onToast, opts = {}) {
    if (!container || container.dataset.vkBound === '1') return;
    container.dataset.vkBound = '1';
    container.addEventListener('click', ev => {
      const copyBtn = ev.target.closest('button[data-vk-copy]');
      if (copyBtn) {
        const code = copyBtn.parentElement?.querySelector('code');
        if (code && navigator.clipboard) {
          navigator.clipboard.writeText(code.textContent || '');
          copyBtn.textContent = vt('vkCopiedCode');
          setTimeout(() => { copyBtn.textContent = vt('vkCopyCode'); }, 1500);
        }
        return;
      }
      const threadLink = ev.target.closest('a.vk-thread-link');
      if (threadLink) {
        ev.preventDefault();
        const tid = threadLink.getAttribute('data-vk-thread-id');
        const source = (threadLink.getAttribute('data-vk-session-source') || 't3').trim().toLowerCase();
        if (tid && isValidSessionTarget(source, tid)) {
          if (typeof opts.onOpenThread === 'function') {
            opts.onOpenThread(tid, source);
          } else {
            safeCopyText(tid).then(copied => onToast?.(vt(copied ? 'vkCopiedThread' : 'vkCopyThreadFailed', { id: tid })));
          }
        }
        return;
      }
      const svcLink = ev.target.closest('a.vk-service-link');
      if (svcLink) {
        ev.preventDefault();
        const fp = svcLink.getAttribute('data-vk-path');
        if (fp) {
          navigator.clipboard?.writeText(fp);
          onToast?.(vt('vkCopiedServicePath', { path: fp }));
        }
        return;
      }
      const fileLink = ev.target.closest('a.vk-file-link');
      if (fileLink) {
        ev.preventDefault();
        const ref = fileLink.getAttribute('data-vk-ref');
        if (ref) return opts.onOpenReference?.(ref);
        const fp = fileLink.getAttribute('data-vk-path');
        const ln = Number(fileLink.getAttribute('data-vk-line') || '1') || 1;
        if (fp && typeof onOpenFile === 'function') onOpenFile(fp, ln);
        return;
      }
    });
  }

  /* ---------------- In-File Find Helper ---------------- */

  function clearFindMarks(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll('mark.vk-find-hit').forEach(mk => {
      mk.replaceWith(document.createTextNode(mk.textContent || ''));
    });
    rootEl.normalize();
  }

  function runInFileFind(rootEl, query) {
    clearFindMarks(rootEl);
    const q = String(query || '').trim();
    if (!q || !rootEl) return [];
    if (typeof document?.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return [];
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let n;
    while ((n = walker.nextNode())) {
      const p = n.parentElement;
      if (!p || p.closest('script, style, button, .vk-code-ln, .vk-mermaid-wrap')) continue;
      if (n.nodeValue && rx.test(n.nodeValue)) nodes.push(n);
      rx.lastIndex = 0;
    }
    const hits = [];
    for (const node of nodes) {
      const text = node.nodeValue;
      rx.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let last = 0;
      let m;
      while ((m = rx.exec(text))) {
        if (!m[0]) { rx.lastIndex++; continue; }
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const mk = document.createElement('mark');
        mk.className = 'vk-find-hit';
        mk.textContent = m[0];
        frag.appendChild(mk);
        hits.push(mk);
        last = m.index + m[0].length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
    return hits;
  }

  /* ---------------- File Viewer Renderer (with Find, Line Jump, Wrap, Mermaid) ---------------- */

  function fmtSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function fileIcon(entry) {
    if (entry.isDir) return '📁';
    if (entry.sensitive) return '🔒';
    const ext = (entry.ext || '').toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svg'].includes(ext)) return '🖼️';
    if (ext === '.md' || ext === '.markdown' || ext === '.mdx') return '📝';
    if (CODE_EXTS.has(ext)) return '💻';
    if (CONFIG_EXTS.has(ext)) return '⚙️';
    return '📄';
  }

  function renderFileDocument({ container, fileData, line = 1, mode = null, onOpenFile, onOpenThread, onLineChange, onToast }) {
    let activeLine = Number(line) || 1;
    let viewMode = mode || (fileData.isImage ? 'image' : fileData.isMarkdown ? 'preview' : 'code');
    let showFind = false;
    let wrapCode = false;
    let imgChecker = true;
    let imgZoom = false;
    try { wrapCode = localStorage.getItem(WRAP_KEY) === '1'; } catch {}
    let findHits = [];
    let findIdx = -1;

    function selectLine(ln, scroll = true) {
      const target = Math.max(1, Math.min(fileData.lineCount || 999999, Number(ln) || 1));
      activeLine = target;
      container.querySelectorAll('tr.vk-hl').forEach(tr => tr.classList.remove('vk-hl'));
      const row = container.querySelector(`#vk-L${target}`);
      if (row) {
        row.classList.add('vk-hl');
        if (scroll) row.scrollIntoView({ block: 'center' });
      }
      const nextEd = getEditorAction(fileData.path, activeLine);
      const openBtn = container.querySelector('#vkOpenExtBtn');
      if (openBtn && nextEd.url) openBtn.setAttribute('href', nextEd.url);
      const pathEl = container.querySelector('.vk-file-path');
      if (pathEl) pathEl.textContent = `${fileData.path}${activeLine > 1 ? ':' + activeLine : ''}`;
      onLineChange?.(activeLine);
    }

    function draw() {
      const ed = getEditorAction(fileData.path, activeLine);
      const isMd = Boolean(fileData.isMarkdown);
      const isImg = Boolean(fileData.isImage);
      const isCodeView = !(isMd && viewMode === 'preview') && !(isImg && viewMode === 'image');
      const headerHtml = `
        <div class="vk-file-head">
          <div style="min-width:0;flex:1">
            <div class="vk-file-path">${esc(fileData.path)}${activeLine > 1 ? ':' + activeLine : ''}</div>
            <div class="vk-file-meta">
              <span>${esc(fileData.mime || fileData.lang || fileData.ext || 'text')}</span>
              <span>${fmtSize(fileData.size || 0)}</span>
              ${fileData.lineCount ? `<span>${esc(vt('vkLines', { n: fileData.lineCount }))}</span>` : ''}
              <span id="vkImgDims"></span>
              ${fileData.truncated ? `<span style="color:#f59e0b">${esc(vt('vkTruncated'))}</span>` : ''}
            </div>
          </div>
          <div class="vk-file-actions">
            ${isMd ? `<button type="button" class="vk-btn ${viewMode === 'preview' ? 'active' : ''}" id="vkModePreview">${esc(vt('vkPreview'))}</button>
                      <button type="button" class="vk-btn ${viewMode === 'code' ? 'active' : ''}" id="vkModeCode">${esc(vt('vkCode'))}</button>` : ''}
            ${isImg && !fileData.binary ? `<button type="button" class="vk-btn ${viewMode === 'image' ? 'active' : ''}" id="vkModeImage">${esc(vt('vkImage'))}</button>
                                           <button type="button" class="vk-btn ${viewMode === 'code' ? 'active' : ''}" id="vkModeCode">${esc(vt('vkCode'))}</button>` : ''}
            ${isImg && viewMode === 'image' ? `<button type="button" class="vk-btn ${imgChecker ? 'active' : ''}" id="vkImgBgBtn" title="${esc(vt('vkGridTitle'))}">${esc(vt('vkGrid'))}</button>
                                               <button type="button" class="vk-btn ${imgZoom ? 'active' : ''}" id="vkImgZoomBtn" title="${esc(vt('vkZoomTitle'))}">${esc(imgZoom ? vt('vkFit') : vt('vkZoom1x'))}</button>` : ''}
            ${!fileData.binary && !(isImg && viewMode === 'image') ? `<button type="button" class="vk-btn ${showFind ? 'active' : ''}" id="vkFindToggle" title="${esc(vt('vkFindTitle'))}">${esc(vt('vkFind'))}</button>` : ''}
            ${isCodeView && !fileData.binary ? `<button type="button" class="vk-btn ${wrapCode ? 'active' : ''}" id="vkWrapToggle" title="${esc(vt('vkWrapTitle'))}">${esc(vt('vkWrap'))}</button>` : ''}
            ${ed.url ? `<a class="vk-btn primary" id="vkOpenExtBtn" href="${esc(ed.url)}" ${ed.prefs.editor === 'web' ? 'target="_blank" rel="noopener noreferrer"' : ''}>↗ ${esc(ed.label)}</a>` : ''}
            ${ed.webUrl && ed.prefs.editor !== 'web' ? `<a class="vk-btn" href="${esc(ed.webUrl)}" target="_blank" rel="noopener noreferrer">🌐 Web IDE</a>` : ''}
            <button type="button" class="vk-btn" id="vkCopyPathBtn" title="${esc(vt('vkCopyPathTitle'))}">${esc(vt('vkCopyPath'))}</button>
            <button type="button" class="vk-btn" id="vkCopyCliBtn" title="${esc(vt('vkCopyCliTitle'))}">${esc(vt('vkCopyCli'))}</button>
            <button type="button" class="vk-btn" id="vkEditorCfgBtn" title="${esc(vt('editorCfgTitle'))}" aria-label="${esc(vt('editorCfgTitle'))}">⚙️</button>
          </div>
        </div>
        <div class="vk-find-bar ${showFind ? '' : 'vk-hidden'}" id="vkFindBar">
          <input id="vkFindInp" type="text" autocomplete="off" spellcheck="false" aria-label="${esc(vt('vkFindInFilePlaceholder'))}" placeholder="${esc(vt('vkFindInFilePlaceholder'))}" style="flex:1;min-width:140px" />
          <span class="vk-find-count" id="vkFindCount" aria-live="polite">0 / 0</span>
          <button type="button" class="vk-btn" id="vkFindPrev" title="${esc(vt('vkPrevHitTitle'))}" aria-label="${esc(vt('vkPrevHitTitle'))}">↑</button>
          <button type="button" class="vk-btn" id="vkFindNext" title="${esc(vt('vkNextHitTitle'))}" aria-label="${esc(vt('vkNextHitTitle'))}">↓</button>
          ${isCodeView ? `<input id="vkJumpLineInp" type="number" min="1" max="${fileData.lineCount || 999999}" aria-label="${esc(vt('vkJumpLinePlaceholder'))}" placeholder="${esc(vt('vkJumpLinePlaceholder'))}" style="width:104px" />
                          <button type="button" class="vk-btn" id="vkJumpLineBtn">${esc(vt('vkJumpBtn'))}</button>` : ''}
          <button type="button" class="vk-btn" id="vkFindClose" title="${esc(vt('vkCloseFindTitle'))}" aria-label="${esc(vt('vkCloseFindTitle'))}">✕</button>
        </div>
      `;

      let bodyHtml = '';
      if (isImg && viewMode === 'image') {
        const rawUrl = '/api/fs/raw?path=' + encodeURIComponent(fileData.path);
        bodyHtml = `<div class="vk-img-stage ${imgChecker ? 'checker' : ''} ${imgZoom ? 'zoom' : ''}">
          <img id="vkPreviewImg" src="${esc(rawUrl)}" alt="${esc(fileData.name || 'image')}" loading="lazy" />
        </div>`;
      } else if (fileData.binary) {
        bodyHtml = `<div style="padding:36px;text-align:center;color:var(--muted)">
          <div style="font-size:15px;margin-bottom:8px">${esc(vt('vkBinaryTitle'))}</div>
          <div>${esc(vt('vkBinarySub', { size: fmtSize(fileData.size || 0) }))}</div>
        </div>`;
      } else if (isMd && viewMode === 'preview') {
        const rendered = renderMarkdownHtml(fileData.content || '', {
          breaks: false,
          baseDir: dirname(fileData.path),
        });
        const tocHtml = rendered.headings.length >= 3
          ? `<nav class="vk-toc" aria-label="${esc(vt('vkToc'))}"><div class="vk-toc-title">${esc(vt('vkToc'))}</div>${
              rendered.headings.map(h => `<a class="lvl-${h.level}" href="#${esc(h.id)}">${esc(h.text)}</a>`).join('')
            }</nav>`
          : '';
        bodyHtml = `<div style="padding:18px 22px"><div class="vk-doc-wrap vk-readable-center"><article class="vk-md">${rendered.html}</article>${tocHtml}</div></div>`;
      } else {
        bodyHtml = `<div class="${wrapCode ? 'vk-wrap' : ''}" style="padding:12px 16px;overflow-x:auto">${renderCodeTableHtml(fileData.content || '', fileData.lang, activeLine)}</div>`;
      }

      container.innerHTML = headerHtml + `<div class="vk-file-scroll" id="vkFileScroll" style="flex:1;overflow-y:auto;min-height:0">${bodyHtml}</div>`;
      bindContainerInteractions(container, onOpenFile, onToast, { onOpenThread });
      const scrollEl = container.querySelector('#vkFileScroll');
      if (isMd && viewMode === 'preview') renderMermaidIn(scrollEl);

      container.querySelector('#vkModePreview')?.addEventListener('click', () => { viewMode = 'preview'; draw(); });
      container.querySelector('#vkModeImage')?.addEventListener('click', () => { viewMode = 'image'; draw(); });
      container.querySelector('#vkModeCode')?.addEventListener('click', () => { viewMode = 'code'; draw(); });
      container.querySelector('#vkImgBgBtn')?.addEventListener('click', () => { imgChecker = !imgChecker; draw(); });
      container.querySelector('#vkImgZoomBtn')?.addEventListener('click', () => { imgZoom = !imgZoom; draw(); });
      const imgEl = container.querySelector('#vkPreviewImg');
      if (imgEl) {
        imgEl.addEventListener('load', () => {
          const dims = container.querySelector('#vkImgDims');
          if (dims && imgEl.naturalWidth) dims.textContent = `${imgEl.naturalWidth} × ${imgEl.naturalHeight}`;
        });
      }
      container.querySelector('#vkWrapToggle')?.addEventListener('click', () => {
        wrapCode = !wrapCode;
        try { localStorage.setItem(WRAP_KEY, wrapCode ? '1' : '0'); } catch {}
        draw();
      });

      const findBar = container.querySelector('#vkFindBar');
      const findInp = container.querySelector('#vkFindInp');
      const findCount = container.querySelector('#vkFindCount');

      function focusHit(delta) {
        if (!findHits.length) return;
        findHits.forEach(h => h.classList.remove('vk-find-cur'));
        findIdx = (findIdx + delta + findHits.length) % findHits.length;
        const cur = findHits[findIdx];
        cur.classList.add('vk-find-cur');
        cur.scrollIntoView({ block: 'center' });
        if (findCount) findCount.textContent = `${findIdx + 1} / ${findHits.length}`;
      }

      function doFind() {
        findHits = runInFileFind(scrollEl, findInp?.value || '');
        findIdx = -1;
        if (findCount) findCount.textContent = findHits.length ? `1 / ${findHits.length}` : '0 / 0';
        if (findHits.length) focusHit(1);
      }

      container.querySelector('#vkFindToggle')?.addEventListener('click', () => {
        showFind = !showFind;
        findBar?.classList.toggle('vk-hidden', !showFind);
        container.querySelector('#vkFindToggle')?.classList.toggle('active', showFind);
        if (showFind) findInp?.focus();
        else clearFindMarks(scrollEl);
      });
      container.querySelector('#vkFindClose')?.addEventListener('click', () => {
        showFind = false;
        findBar?.classList.add('vk-hidden');
        container.querySelector('#vkFindToggle')?.classList.remove('active');
        clearFindMarks(scrollEl);
      });
      findInp?.addEventListener('input', doFind);
      findInp?.addEventListener('keydown', ev => {
        if (ev.key === 'Enter') { ev.preventDefault(); focusHit(ev.shiftKey ? -1 : 1); }
        else if (ev.key === 'Escape') container.querySelector('#vkFindClose')?.click();
      });
      container.querySelector('#vkFindNext')?.addEventListener('click', () => focusHit(1));
      container.querySelector('#vkFindPrev')?.addEventListener('click', () => focusHit(-1));

      const jumpInp = container.querySelector('#vkJumpLineInp');
      const doJump = () => {
        const n = Number(jumpInp?.value);
        if (n >= 1) selectLine(n, true);
      };
      container.querySelector('#vkJumpLineBtn')?.addEventListener('click', doJump);
      jumpInp?.addEventListener('keydown', ev => { if (ev.key === 'Enter') doJump(); });

      container.querySelector('#vkCopyPathBtn')?.addEventListener('click', () => {
        const txt = activeLine > 1 ? `${fileData.path}:${activeLine}` : fileData.path;
        navigator.clipboard?.writeText(txt);
        onToast?.(vt('vkCopiedPath', { path: txt }));
      });
      container.querySelector('#vkCopyCliBtn')?.addEventListener('click', () => {
        navigator.clipboard?.writeText(ed.cli);
        onToast?.(vt('vkCopiedCli', { cmd: ed.cli }));
      });
      container.querySelector('#vkEditorCfgBtn')?.addEventListener('click', () => {
        openSettingsModal(() => { draw(); onToast?.(vt('editorSaved')); });
      });

      container.querySelectorAll('.vk-code-ln').forEach(td => {
        td.addEventListener('click', () => selectLine(Number(td.dataset.ln) || 1, false));
      });

      if (activeLine > 1 && isCodeView) {
        const targetRow = container.querySelector(`#vk-L${activeLine}`);
        if (targetRow) setTimeout(() => targetRow.scrollIntoView({ block: 'center' }), 30);
      }
    }

    draw();

    return {
      redraw: draw,
      openFind() {
        showFind = true;
        container.querySelector('#vkFindBar')?.classList.remove('vk-hidden');
        container.querySelector('#vkFindToggle')?.classList.add('active');
        const inp = container.querySelector('#vkFindInp');
        if (inp) { inp.focus(); inp.select(); }
      },
    };
  }

  /* ---------------- Split Drawer + Multi-Tab File Workbench ---------------- */

  function createFileWorkbench({ splitHostEl, drawerEl, resizerEl, onFileActivated, onOpenThread, onBrowseDir, onToast }) {
    let tabs = [];
    let activePath = '';
    let isOpen = false;
    let isMaximized = false;
    let currentDocHandle = null;
    let openReqSeq = 0;

    try {
      const saved = JSON.parse(localStorage.getItem(TABS_KEY) || '[]');
      if (Array.isArray(saved)) tabs = saved.filter(t => t && t.path).slice(0, MAX_TABS);
      const dw = localStorage.getItem(DRAWER_W_KEY);
      if (dw && drawerEl) drawerEl.style.width = dw;
    } catch {}

    drawerEl.innerHTML = `
      <div class="vk-tabs" id="vkTabsBar" role="tablist"></div>
      <div id="vkDrawerBody" style="display:flex;flex-direction:column;flex:1;min-height:0"></div>
    `;
    const tabsBar = drawerEl.querySelector('#vkTabsBar');
    const drawerBody = drawerEl.querySelector('#vkDrawerBody');

    function persistTabs() {
      try {
        localStorage.setItem(TABS_KEY, JSON.stringify(tabs.map(t => ({ path: t.path, line: t.line || 1 }))));
      } catch {}
    }

    function updateVisibility() {
      drawerEl.classList.toggle('vk-hidden', !isOpen);
      resizerEl.classList.toggle('vk-hidden', !isOpen || isMaximized);
      splitHostEl.classList.toggle('vk-drawer-max', isOpen && isMaximized);
    }

    function renderTabs() {
      const tabsHtml = tabs.map(t => `
        <div class="vk-tab ${t.path === activePath ? 'active' : ''}" role="tab" tabindex="0" aria-selected="${t.path === activePath ? 'true' : 'false'}" data-path="${esc(t.path)}" title="${esc(t.path)}">
          <span class="vk-tab-name">${esc(basename(t.path))}</span>
          <button type="button" class="vk-tab-close" data-close="${esc(t.path)}" title="${esc(vt('vkCloseTabTitle'))}" aria-label="${esc(vt('vkCloseTabTitle'))}">×</button>
        </div>
      `).join('');
      const maxTip = isMaximized ? vt('vkSplitTitle') : vt('vkMaxTitle');
      const closeTip = vt('vkCloseDrawerTitle');
      tabsBar.innerHTML = tabsHtml +
        `<div class="vk-tabs-spacer"></div>` +
        `<div class="vk-tabs-ctrl">
          <button type="button" class="vk-btn" id="vkDrawerMaxBtn" title="${esc(maxTip)}" aria-label="${esc(maxTip)}">${esc(isMaximized ? vt('vkSplitView') : vt('vkMaxView'))}</button>
          <button type="button" class="vk-btn" id="vkDrawerCloseBtn" title="${esc(closeTip)}" aria-label="${esc(closeTip)}">✕</button>
        </div>`;

      tabsBar.querySelectorAll('.vk-tab').forEach(el => {
        const activate = ev => {
          if (ev.target?.closest?.('.vk-tab-close')) return;
          const p = el.dataset.path;
          const tab = tabs.find(t => t.path === p);
          if (tab) openFile(tab.path, { line: tab.line || 1, split: !isMaximized });
        };
        el.addEventListener('click', activate);
        bindActivateKey(el, activate);
      });
      tabsBar.querySelectorAll('.vk-tab-close').forEach(btn => {
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          closeTab(btn.dataset.close);
        });
      });
      tabsBar.querySelector('#vkDrawerMaxBtn')?.addEventListener('click', () => {
        isMaximized = !isMaximized;
        updateVisibility();
        renderTabs();
      });
      tabsBar.querySelector('#vkDrawerCloseBtn')?.addEventListener('click', () => closeDrawer());
    }

    function closeTab(fp) {
      tabs = tabs.filter(t => t.path !== fp);
      persistTabs();
      if (activePath === fp) {
        if (tabs.length) {
          const next = tabs[tabs.length - 1];
          openFile(next.path, { line: next.line || 1, split: !isMaximized });
        } else {
          closeDrawer();
        }
      } else {
        renderTabs();
      }
    }

    function closeDrawer() {
      openReqSeq++;
      isOpen = false;
      isMaximized = false;
      activePath = '';
      currentDocHandle = null;
      updateVisibility();
      syncUrlParams({ file: null, line: null });
    }

    async function openFile(filePath, opts = {}) {
      const reqId = ++openReqSeq;
      let resolved;
      if (opts.reference) {
        try {
          const response = await vkFetch('/api/fs/file?ref=' + encodeURIComponent(opts.reference));
          resolved = await response.json();
          if (reqId !== openReqSeq) return;
          if (!resolved.ok) throw new Error(resolved.error || 'Invalid repository reference');
          filePath = resolved.path;
        } catch (err) {
          if (reqId === openReqSeq && !err?.isAuth) onToast?.(vt('vkOpenFileFailed', { err: err.message }));
          return;
        }
      }
      const line = Number(opts.line) || 1;
      const split = opts.split !== false;
      isOpen = true;
      isMaximized = !split;
      activePath = filePath;

      const existingIdx = tabs.findIndex(t => t.path === filePath);
      if (existingIdx >= 0) {
        tabs[existingIdx].line = line;
      } else {
        tabs.push({ path: filePath, line });
        if (tabs.length > MAX_TABS) tabs.shift();
      }
      persistTabs();
      updateVisibility();
      renderTabs();
      syncUrlParams({ file: filePath, line: line > 1 ? line : null });

      drawerBody.innerHTML = `<div class="empty">${esc(vt('vkReadingFile'))}</div>`;
      try {
        const data = resolved || await (await vkFetch('/api/fs/file?path=' + encodeURIComponent(filePath))).json();
        if (reqId !== openReqSeq) return;
        if (!data.ok) {
          if (data.isDir) {
            const dirPath = data.path || filePath;
            drawerBody.innerHTML = `<div class="empty">
              <div style="font-size:15px;margin-bottom:10px">${esc(vt('vkIsDirTitle'))}</div>
              <div style="font-family:ui-monospace,monospace;font-size:12.5px;margin-bottom:14px;word-break:break-all">${esc(dirPath)}</div>
              <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">
                ${typeof onBrowseDir === 'function' ? `<button type="button" class="vk-btn primary" id="vkBrowseDirBtn">${esc(vt('vkBrowseDirBtn'))}</button>` : ''}
                <button type="button" class="vk-btn" id="vkCopyDirBtn">${esc(vt('vkCopyDirBtn'))}</button>
              </div>
            </div>`;
            drawerBody.querySelector('#vkBrowseDirBtn')?.addEventListener('click', () => onBrowseDir(dirPath));
            drawerBody.querySelector('#vkCopyDirBtn')?.addEventListener('click', () => {
              navigator.clipboard?.writeText(dirPath);
              onToast?.(vt('vkCopiedDir', { path: dirPath }));
            });
            return;
          }
          throw new Error(data.error || 'Failed to read file');
        }
        activePath = data.path;
        const tab = tabs.find(t => t.path === filePath || t.path === data.path);
        if (tab) tab.path = data.path;
        persistTabs();
        renderTabs();
        onFileActivated?.(data.path);
        currentDocHandle = renderFileDocument({
          container: drawerBody,
          fileData: data,
          line,
          onOpenFile: (fp, ln) => openFile(fp, { line: ln, split: !isMaximized }),
          onOpenThread,
          onLineChange: ln => {
            const cur = tabs.find(t => t.path === data.path);
            if (cur) { cur.line = ln; persistTabs(); }
            syncUrlParams({ file: data.path, line: ln > 1 ? ln : null });
          },
          onToast,
        });
      } catch (err) {
        if (reqId !== openReqSeq || err?.isAuth) return;
        drawerBody.innerHTML = `<div class="empty" style="color:#f85149">${esc(vt('vkOpenFileFailed', { err: err.message }))}</div>`;
      }
    }

    // Drag-to-resize splitter
    let dragging = false;
    resizerEl.addEventListener('mousedown', ev => {
      ev.preventDefault();
      dragging = true;
      resizerEl.classList.add('dragging');
      document.body.style.cursor = 'col-resize';
    });
    global.addEventListener('mousemove', ev => {
      if (!dragging) return;
      const rect = splitHostEl.getBoundingClientRect();
      const pct = Math.max(24, Math.min(80, ((rect.right - ev.clientX) / rect.width) * 100));
      drawerEl.style.width = pct.toFixed(1) + '%';
    });
    global.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      resizerEl.classList.remove('dragging');
      document.body.style.cursor = '';
      try { localStorage.setItem(DRAWER_W_KEY, drawerEl.style.width); } catch {}
    });

    // Ctrl+F opens in-file find when file drawer is active
    document.addEventListener('keydown', ev => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.key.toLowerCase() === 'f' && isOpen && currentDocHandle) {
        ev.preventDefault();
        currentDocHandle.openFind();
      }
    });

    updateVisibility();
    return {
      openFile,
      closeDrawer,
      isOpen: () => isOpen,
      refreshLabels() {
        if (isOpen) {
          renderTabs();
          currentDocHandle?.redraw?.();
        }
      },
    };
  }

  /* ---------------- File Explorer Tree Widget ---------------- */

  function createFileBrowser({ container, onSelectFile, onToast }) {
    let roots = [];
    let currentRoot = '';
    let activeFilePath = '';
    let filterText = '';
    let treeReqSeq = 0;
    const expanded = new Set();

    container.innerHTML = `
      <div class="vk-fs-bar">
        <div class="vk-fs-row">
          <select id="vkRootSel" title="${esc(vt('vkSelectRootTitle'))}" aria-label="${esc(vt('vkSelectRootTitle'))}"></select>
          <button type="button" class="vk-btn" id="vkFsRefresh" title="${esc(vt('vkRefreshDirTitle'))}" aria-label="${esc(vt('vkRefreshDirTitle'))}" style="padding:5px 8px">↻</button>
          <button type="button" class="vk-btn" id="vkFsCfg" title="${esc(vt('editorCfgTitle'))}" aria-label="${esc(vt('editorCfgTitle'))}" style="padding:5px 8px">⚙️</button>
        </div>
        <div class="vk-fs-row">
          <input id="vkFsFilter" type="text" autocomplete="off" spellcheck="false" aria-label="${esc(vt('vkFilterFilesPlaceholder'))}" placeholder="${esc(vt('vkFilterFilesPlaceholder'))}" />
        </div>
      </div>
      <div class="vk-tree" id="vkFsTree" role="tree"><div style="padding:24px;text-align:center;color:var(--muted)">${esc(vt('vkLoadingWs'))}</div></div>
    `;

    const rootSel = container.querySelector('#vkRootSel');
    const filterInp = container.querySelector('#vkFsFilter');
    const treeBox = container.querySelector('#vkFsTree');

    function syncStaticLabels() {
      rootSel.title = vt('vkSelectRootTitle');
      rootSel.setAttribute('aria-label', vt('vkSelectRootTitle'));
      const refBtn = container.querySelector('#vkFsRefresh');
      if (refBtn) {
        refBtn.title = vt('vkRefreshDirTitle');
        refBtn.setAttribute('aria-label', vt('vkRefreshDirTitle'));
      }
      const cfgBtn = container.querySelector('#vkFsCfg');
      if (cfgBtn) {
        cfgBtn.title = vt('editorCfgTitle');
        cfgBtn.setAttribute('aria-label', vt('editorCfgTitle'));
      }
      filterInp.placeholder = vt('vkFilterFilesPlaceholder');
      filterInp.setAttribute('aria-label', vt('vkFilterFilesPlaceholder'));
    }

    let rootsReqSeq = 0;
    async function loadRoots(preferredRoot) {
      const mySeq = ++rootsReqSeq;
      const r = await vkFetch('/api/fs/roots');
      const j = await r.json();
      if (mySeq !== rootsReqSeq) return;
      if (!j.ok) throw new Error(j.error || 'Failed to load workspace roots');
      if (j.defaultHost) defaultHostCache = j.defaultHost;
      roots = j.roots || [];
      allowedRootsCache = roots.map(rt => rt.path);
      rootsLoaded = true;
      rootSel.innerHTML = roots.length
        ? roots.map(rt => `<option value="${esc(rt.path)}">${esc(rt.label)} — ${esc(rt.path)}</option>`).join('')
        : `<option value="">${esc(vt('vkNoWorkspaces'))}</option>`;
      function findBestRoot(p) {
        if (!p) return null;
        let best = null;
        for (const rt of roots) {
          if (isWithinRootPrefix(p, rt.path)) {
            if (!best || rt.path.length > best.path.length) best = rt;
          }
        }
        return best;
      }
      const prefMatch = findBestRoot(preferredRoot);
      if (prefMatch) {
        currentRoot = prefMatch.path;
      } else if (!currentRoot || !roots.some(rt => rt.path === currentRoot)) {
        currentRoot = roots[0]?.path || '';
      }
      rootSel.value = currentRoot;
      if (currentRoot) await refreshTree();
      else treeBox.innerHTML = `<div style="padding:24px;text-align:center;color:var(--muted)">${esc(vt('vkNoLocalWs'))}</div>`;
    }

    async function fetchDir(dirPath, filter) {
      const qs = new URLSearchParams({ path: dirPath });
      if (filter) qs.set('filter', filter);
      const r = await vkFetch('/api/fs/tree?' + qs.toString());
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'Failed to read directory');
      return j.entries || [];
    }

    async function renderEntries(parentEl, dirPath, filter, seqGuard = null, isStale = null) {
      const staleNow = () =>
        (seqGuard !== null && seqGuard !== treeReqSeq) || (typeof isStale === 'function' && isStale());
      parentEl.innerHTML = `<div style="padding:6px 12px;color:var(--muted);font-size:12px">${esc(vt('loading'))}</div>`;
      try {
        const entries = await fetchDir(dirPath, filter);
        if (staleNow()) return false;
        if (!entries.length) {
          parentEl.innerHTML = `<div style="padding:10px 12px;color:var(--muted);font-size:12px">${esc(vt('vkEmptyDir'))}</div>`;
          return true;
        }
        parentEl.innerHTML = '';
        for (const ent of entries) {
          const row = document.createElement('div');
          row.classList.add('vk-node');
          if (ent.path === activeFilePath) row.classList.add('active');
          if (ent.sensitive) row.classList.add('sensitive');
          row.setAttribute('role', 'treeitem');
          row.setAttribute('tabindex', '0');
          row.dataset.path = ent.path;
          row.title = ent.path;
          const display = filter ? ent.relPath || ent.name : ent.name;
          row.innerHTML = `
            <span class="vk-node-ico" aria-hidden="true">${ent.isDir ? (expanded.has(ent.path) ? '📂' : '📁') : fileIcon(ent)}</span>
            <span class="vk-node-name">${esc(display)}</span>
            ${!ent.isDir ? `<span class="vk-node-meta">${fmtSize(ent.size || 0)}</span>` : ''}
          `;
          parentEl.appendChild(row);

          if (ent.isDir && !filter) {
            let nodeLoadSeq = 0;
            const childBox = document.createElement('div');
            childBox.classList.add('vk-children');
            childBox.setAttribute('role', 'group');
            childBox.style.display = expanded.has(ent.path) ? 'block' : 'none';
            parentEl.appendChild(childBox);
            if (expanded.has(ent.path)) {
              const initNodeSeq = ++nodeLoadSeq;
              renderEntries(
                childBox,
                ent.path,
                '',
                seqGuard,
                () => initNodeSeq !== nodeLoadSeq || !expanded.has(ent.path),
              ).then(ok => {
                if (
                  ok &&
                  initNodeSeq === nodeLoadSeq &&
                  expanded.has(ent.path) &&
                  (seqGuard === null || seqGuard === treeReqSeq)
                ) {
                  childBox.dataset.loaded = '1';
                }
              });
            }
            const toggleDir = async () => {
              if (expanded.has(ent.path)) {
                nodeLoadSeq++;
                expanded.delete(ent.path);
                childBox.style.display = 'none';
                row.querySelector('.vk-node-ico').textContent = '📁';
              } else {
                expanded.add(ent.path);
                childBox.style.display = 'block';
                row.querySelector('.vk-node-ico').textContent = '📂';
                if (!childBox.dataset.loaded) {
                  const guardSeq = treeReqSeq;
                  const myNodeSeq = ++nodeLoadSeq;
                  const ok = await renderEntries(
                    childBox,
                    ent.path,
                    '',
                    guardSeq,
                    () => myNodeSeq !== nodeLoadSeq || !expanded.has(ent.path),
                  );
                  if (myNodeSeq !== nodeLoadSeq || guardSeq !== treeReqSeq || !expanded.has(ent.path)) {
                    return;
                  }
                  if (ok) {
                    childBox.dataset.loaded = '1';
                  } else {
                    delete childBox.dataset.loaded;
                  }
                }
              }
            };
            row.onclick = toggleDir;
            bindActivateKey(row, toggleDir);
          } else if (!ent.isDir) {
            const pickFile = () => {
              activeFilePath = ent.path;
              treeBox.querySelectorAll('.vk-node.active').forEach(el => el.classList.remove('active'));
              row.classList.add('active');
              onSelectFile(ent.path, 1);
            };
            row.onclick = pickFile;
            bindActivateKey(row, pickFile);
          }
        }
        return true;
      } catch (e) {
        if (staleNow()) return false;
        if (e?.isAuth) return false;
        parentEl.innerHTML = `<div style="padding:10px 12px;color:#ef4444;font-size:12px">${esc(e.message)}</div>`;
        return false;
      }
    }

    async function refreshTree() {
      if (!currentRoot) return;
      const seq = ++treeReqSeq;
      await renderEntries(treeBox, currentRoot, filterText, seq);
    }

    rootSel.onchange = () => { currentRoot = rootSel.value; expanded.clear(); refreshTree(); };
    container.querySelector('#vkFsRefresh').onclick = () => refreshTree();
    container.querySelector('#vkFsCfg').onclick = () => openSettingsModal(() => onToast?.(vt('editorSaved')));

    let timer = null;
    filterInp.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        filterText = filterInp.value.trim();
        refreshTree();
      }, 220);
    });

    return {
      loadRoots,
      refreshTree,
      refreshLabels: syncStaticLabels,
      setActivePath(p) {
        activeFilePath = p;
        treeBox.querySelectorAll('.vk-node').forEach(el => {
          el.classList.toggle('active', el.dataset.path === p);
        });
      },
      selectRootForPath(p) {
        const match = roots.find(rt => isWithinRootPrefix(p, rt.path));
        if (match && match.path !== currentRoot) {
          currentRoot = match.path;
          rootSel.value = currentRoot;
          refreshTree();
        }
      },
    };
  }

  global.ViewerKit = {
    configure,
    esc,
    shellQuote,
    SENSITIVE_NAME_RE,
    isSensitivePath,
    SAFE_URI_REGEXP,
    SAFE_EDITOR_URI_RE,
    parseFileHref,
    parseSessionLink,
    parseThreadHref,
    getUrlParams,
    syncUrlParams,
    getTheme,
    applyTheme,
    initThemeToggle,
    initSidebarToggle,
    initReaderControls,
    renderMermaidIn,
    preloadRoots,
    isPathBrowsable,
    getPrefs,
    savePrefs,
    getEditorAction,
    openSettingsModal,
    renderMarkdownHtml,
    renderCodeTableHtml,
    clearFindMarks,
    runInFileFind,
    bindContainerInteractions,
    renderFileDocument,
    createFileWorkbench,
    createFileBrowser,
  };
})(window);
